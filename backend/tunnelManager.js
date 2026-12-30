const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');
const https = require('https');
const dns = require('dns').promises;

const TRYCLOUDFLARE_REGEX = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/i;
const QUICKTUNNEL_PORTS = [20241, 20242, 20243, 20244, 20245];
const DNS_POLL_INTERVAL_MS = 3000;
const DNS_MAX_WAIT_MS = 6 * 60 * 1000; // 最長追蹤 6 分鐘

function queryCloudflareDoH(hostname, rrType = 'A', timeoutMs = 3000) {
  return new Promise((resolve) => {
    const queryUrl = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(hostname)}&type=${encodeURIComponent(rrType)}`;
    const req = https.get(queryUrl, {
      timeout: timeoutMs,
      headers: { Accept: 'application/dns-json' }
    }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return resolve(false);
      }
      let raw = '';
      res.on('data', (chunk) => { raw += chunk; });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(raw);
          const ok = parsed && parsed.Status === 0 && Array.isArray(parsed.Answer) && parsed.Answer.some(a => a && a.data);
          resolve(Boolean(ok));
        } catch (e) {
          resolve(false);
        }
      });
    });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}

async function checkHostnameDnsReady(publicUrl) {
  let hostname = '';
  try {
    hostname = new URL(publicUrl).hostname.toLowerCase();
  } catch (e) {
    return false;
  }
  if (!hostname) return false;

  // 優先查詢 Cloudflare 權威 DoH（避免被本機負快取誤導，並能準確反映手機 4G/5G 與 LINE 端可見性）
  const dohA = await queryCloudflareDoH(hostname, 'A', 2800);
  if (dohA) return true;
  const dohAAAA = await queryCloudflareDoH(hostname, 'AAAA', 2500);
  if (dohAAAA) return true;

  // 若 DoH 暫時無法連線（例如受限企業網路），退回系統 DNS 解析確認
  try {
    const addrs = await dns.resolve4(hostname);
    if (Array.isArray(addrs) && addrs.length > 0) return true;
  } catch (e) {}
  try {
    const addrs6 = await dns.resolve6(hostname);
    if (Array.isArray(addrs6) && addrs6.length > 0) return true;
  } catch (e) {}
  return false;
}

class TunnelManager {
  constructor(options = {}) {
    this.port = options.port || process.env.PORT || 3000;
    this.onUrlChange = typeof options.onUrlChange === 'function' ? options.onUrlChange : null;
    this.onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : null;
    this.dnsProbeFn = typeof options.dnsProbeFn === 'function' ? options.dnsProbeFn : checkHostnameDnsReady;

    this.child = null;
    this.status = 'disconnected'; // 'disconnected' | 'starting' | 'connected' | 'error'
    this.mode = 'none'; // 'none' | 'managed' | 'adopted'
    this.tunnelKind = 'quick'; // 'quick' | 'named'
    this.publicUrl = null;
    this.pid = null;
    this.startedAt = null;
    this.lastError = null;
    this.logs = [];
    this.lastNotifyResult = null;

    this.dnsReady = false;
    this.dnsStatus = 'idle'; // 'idle' | 'checking' | 'ready' | 'timeout'
    this.dnsCheckedAt = null;
    this._dnsTimer = null;
    this._dnsSeq = 0;
    this._notifiedUrl = null;
    this._activeSecretToken = null;
    this._cleanupRegistered = false;

    this._registerProcessCleanup();
  }

  /**
   * 自動判斷作業系統並尋找 cloudflared 執行檔路徑
   * 支援：
   * 1. Electron 打包後 resourcesPath/bin/cloudflared(.exe)
   * 2. 專案目錄 to me/bin/cloudflared(.exe)
   * 3. 外層根目錄 d:\tome sr\cloudflared(.exe)
   * 4. 系統環境變數 PATH 中的 cloudflared
   */
  resolveBinaryPath() {
    const isWin = process.platform === 'win32';
    const binName = isWin ? 'cloudflared.exe' : 'cloudflared';

    const candidates = [];
    if (process.resourcesPath) {
      candidates.push(path.join(process.resourcesPath, 'bin', binName));
      candidates.push(path.join(process.resourcesPath, binName));
    }
    candidates.push(path.join(__dirname, '..', 'bin', binName));
    candidates.push(path.join(__dirname, '..', binName));
    candidates.push(path.join(__dirname, '..', '..', binName));
    candidates.push(path.join(__dirname, 'bin', binName));

    for (const candidate of candidates) {
      try {
        if (fs.existsSync(candidate)) {
          return candidate;
        }
      } catch (e) {}
    }
    return binName; // Fallback to system PATH
  }

  _appendLog(line) {
    let clean = String(line || '').trim();
    if (!clean) return;
    if (this._activeSecretToken && clean.includes(this._activeSecretToken)) {
      clean = clean.split(this._activeSecretToken).join('[REDACTED_TOKEN]');
    }
    const entry = `[${new Date().toISOString()}] ${clean}`;
    this.logs.push(entry);
    if (this.logs.length > 80) {
      this.logs.shift();
    }
  }

  _emitStatusChange() {
    if (this.onStatusChange) {
      try {
        this.onStatusChange(this.getStatusSnapshot());
      } catch (e) {}
    }
  }

  _stopDnsMonitor() {
    this._dnsSeq += 1;
    if (this._dnsTimer) {
      clearTimeout(this._dnsTimer);
      this._dnsTimer = null;
    }
  }

  _resetDnsState() {
    this._stopDnsMonitor();
    this.dnsReady = false;
    this.dnsStatus = 'idle';
    this.dnsCheckedAt = null;
  }

  _triggerUrlReadyNotify(url) {
    if (!url || !this.onUrlChange) return;
    if (this._notifiedUrl === url) return;
    this._notifiedUrl = url;
    Promise.resolve(this.onUrlChange(url, this.getStatusSnapshot())).catch(() => {});
  }

  /**
   * 通道建立後背景監控 Cloudflare DNS 發布進度，避免尚未生效前就誤亮綠燈或讓 LINE Webhook 驗證失敗
   */
  _startDnsMonitor(targetUrl) {
    this._stopDnsMonitor();
    if (!targetUrl) return;
    const seq = this._dnsSeq;
    const startedAtMs = Date.now();
    this.dnsReady = false;
    this.dnsStatus = 'checking';
    this.dnsCheckedAt = null;
    this._appendLog(`Checking Cloudflare DNS propagation for ${targetUrl}...`);
    this._emitStatusChange();

    const probeOnce = async () => {
      if (seq !== this._dnsSeq || this.status !== 'connected' || this.publicUrl !== targetUrl) return;
      let resolved = false;
      try {
        resolved = Boolean(await this.dnsProbeFn(targetUrl));
      } catch (e) {
        resolved = false;
      }
      if (seq !== this._dnsSeq || this.status !== 'connected' || this.publicUrl !== targetUrl) return;
      this.dnsCheckedAt = new Date().toISOString();

      if (resolved) {
        this.dnsReady = true;
        this.dnsStatus = 'ready';
        this._dnsTimer = null;
        this._appendLog(`DNS propagated and ready: ${targetUrl}`);
        this._emitStatusChange();
        this._triggerUrlReadyNotify(targetUrl);
        return;
      }

      if (Date.now() - startedAtMs >= DNS_MAX_WAIT_MS) {
        this.dnsStatus = 'timeout';
        this._dnsTimer = null;
        this._appendLog(`DNS propagation check timed out after ${Math.round(DNS_MAX_WAIT_MS / 1000)}s for ${targetUrl}`);
        this._emitStatusChange();
        return;
      }

      this._dnsTimer = setTimeout(probeOnce, DNS_POLL_INTERVAL_MS);
      if (typeof this._dnsTimer.unref === 'function') this._dnsTimer.unref();
    };

    probeOnce();
  }

  /**
   * 探測本機是否已有執行中的 cloudflared quicktunnel (127.0.0.1:20241~20245)
   */
  async probeExistingQuickTunnel() {
    for (const metricsPort of QUICKTUNNEL_PORTS) {
      try {
        const data = await new Promise((resolve, reject) => {
          const req = http.get(`http://127.0.0.1:${metricsPort}/quicktunnel`, { timeout: 800 }, (res) => {
            if (res.statusCode !== 200) {
              res.resume();
              return reject(new Error(`HTTP ${res.statusCode}`));
            }
            let raw = '';
            res.on('data', chunk => { raw += chunk; });
            res.on('end', () => resolve(raw));
          });
          req.on('error', reject);
          req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
        });
        const parsed = JSON.parse(data);
        if (parsed && parsed.hostname && parsed.hostname.includes('trycloudflare.com')) {
          const url = parsed.hostname.startsWith('http') ? parsed.hostname : `https://${parsed.hostname}`;
          return { url, metricsPort };
        }
      } catch (e) {}
    }
    return null;
  }

  /**
   * 查詢作業系統中現有的 cloudflared PID (Windows / Linux)
   */
  async findRunningCloudflaredPid() {
    if (this.child && this.child.pid) return this.child.pid;
    return new Promise((resolve) => {
      if (process.platform === 'win32') {
        execFile('tasklist', ['/FI', 'IMAGENAME eq cloudflared.exe', '/FO', 'CSV', '/NH'], { timeout: 2000 }, (err, stdout) => {
          if (err || !stdout) return resolve(null);
          const match = stdout.match(/"cloudflared\.exe","(\d+)"/i);
          resolve(match ? Number(match[1]) : null);
        });
      } else {
        execFile('pgrep', ['-f', 'cloudflared'], { timeout: 2000 }, (err, stdout) => {
          if (err || !stdout) return resolve(null);
          const firstPid = String(stdout).trim().split(/\s+/)[0];
          resolve(firstPid ? Number(firstPid) : null);
        });
      }
    });
  }

  /**
   * 初始化或輪詢時同步檢查目前隧道狀態
   */
  async syncExistingState() {
    // 若為系統託管的 Named Tunnel 且子程序仍活著，直接保留現狀並視需要複查 DNS
    if (this.mode === 'managed' && this.tunnelKind === 'named' && this.child && this.status === 'connected' && this.publicUrl) {
      if (!this.dnsReady && this.dnsStatus !== 'checking') {
        this._startDnsMonitor(this.publicUrl);
      }
      return this.getStatusSnapshot();
    }

    const existing = await this.probeExistingQuickTunnel();
    if (existing && existing.url) {
      const prevUrl = this.publicUrl;
      this.publicUrl = existing.url.replace(/\/+$/, '');
      this.status = 'connected';
      this.tunnelKind = 'quick';
      if (!this.child) {
        this.mode = 'adopted';
        this.pid = await this.findRunningCloudflaredPid();
      }
      if (!this.startedAt) {
        this.startedAt = new Date().toISOString();
      }
      this.lastError = null;
      if (prevUrl !== this.publicUrl || (!this.dnsReady && this.dnsStatus !== 'checking')) {
        this._startDnsMonitor(this.publicUrl);
      }
      return this.getStatusSnapshot();
    } else if (this.mode === 'adopted') {
      // 原本接管的外部 cloudflared 已關閉
      this._resetDnsState();
      this._notifiedUrl = null;
      this.status = 'disconnected';
      this.mode = 'none';
      this.tunnelKind = 'quick';
      this.publicUrl = null;
      this.pid = null;
      this.startedAt = null;
    }
    return this.getStatusSnapshot();
  }

  getStatusSnapshot() {
    const uptimeSec = (this.status === 'connected' && this.startedAt)
      ? Math.max(0, Math.floor((Date.now() - new Date(this.startedAt).getTime()) / 1000))
      : 0;
    const effectiveState = this.status === 'connected'
      ? (this.dnsReady ? 'connected' : 'dns_pending')
      : this.status;
    return {
      ok: true,
      status: this.status,
      effectiveState,
      dnsReady: Boolean(this.dnsReady),
      dnsStatus: this.dnsStatus,
      dnsCheckedAt: this.dnsCheckedAt || null,
      mode: this.mode,
      tunnelKind: this.tunnelKind,
      publicUrl: this.publicUrl || null,
      webhookUrl: this.publicUrl ? `${this.publicUrl}/api/webhook/line` : null,
      lineAiWebhookUrl: this.publicUrl ? `${this.publicUrl}/api/webhook/line-ai` : null,
      pid: this.pid || null,
      startedAt: this.startedAt || null,
      uptimeSec,
      binaryPath: this.resolveBinaryPath(),
      lastError: this.lastError || null,
      lastNotifyResult: this.lastNotifyResult || null,
      recentLogs: this.logs.slice(-15)
    };
  }

  /**
   * 啟動 Cloudflare Tunnel（支援免費 Quick Tunnel 與固定網域 Named Tunnel）
   * @param {Object} opts - { forceRestart?: boolean, timeoutMs?: number, namedTunnel?: { token: string, hostname: string } | null }
   */
  async startTunnel(opts = {}) {
    const forceRestart = Boolean(opts.forceRestart);
    const timeoutMs = Number(opts.timeoutMs) || 25000;
    const namedCfg = (opts.namedTunnel && opts.namedTunnel.token && opts.namedTunnel.hostname)
      ? {
          token: String(opts.namedTunnel.token).trim(),
          hostname: String(opts.namedTunnel.hostname).trim().replace(/\/+$/, '')
        }
      : null;

    if (forceRestart) {
      await this.stopTunnel();
    } else {
      const currentSnap = await this.syncExistingState();
      if (currentSnap.status === 'connected' && currentSnap.publicUrl) {
        // 若使用者剛改設了 Named Tunnel，但目前跑的是舊 Quick Tunnel，自動重啟切換過去
        const wantKind = namedCfg ? 'named' : 'quick';
        if (currentSnap.tunnelKind === wantKind && (!namedCfg || currentSnap.publicUrl === namedCfg.hostname)) {
          return currentSnap;
        }
        await this.stopTunnel();
      }
    }

    if (this.status === 'starting' && this._startingPromise) {
      return this._startingPromise;
    }

    const binPath = this.resolveBinaryPath();
    const isPathFile = binPath.includes(path.sep) || binPath.includes('/');
    if (isPathFile && !fs.existsSync(binPath)) {
      this.status = 'error';
      this.lastError = `找不到 cloudflared 執行檔：${binPath}`;
      this._emitStatusChange();
      throw new Error(this.lastError);
    }

    if (process.platform !== 'win32' && isPathFile) {
      try { fs.chmodSync(binPath, 0o755); } catch (e) {}
    }

    this._resetDnsState();
    this._notifiedUrl = null;
    this.status = 'starting';
    this.mode = 'managed';
    this.tunnelKind = namedCfg ? 'named' : 'quick';
    this.publicUrl = null;
    this.lastError = null;
    this._activeSecretToken = namedCfg ? namedCfg.token : null;

    if (namedCfg) {
      this._appendLog(`Starting Cloudflare Named Tunnel (fixed domain) -> ${namedCfg.hostname}`);
    } else {
      this._appendLog(`Starting cloudflared quick tunnel -> http://127.0.0.1:${this.port}`);
    }
    this._emitStatusChange();

    this._startingPromise = new Promise((resolve, reject) => {
      let settled = false;
      let pollTimer = null;
      let timeoutTimer = null;

      const finishSuccess = (capturedUrl) => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);

        this.publicUrl = String(capturedUrl || '').replace(/\/+$/, '');
        this.status = 'connected';
        this.startedAt = new Date().toISOString();
        this.lastError = null;
        this._appendLog(`Tunnel connected to Cloudflare edge: ${this.publicUrl}`);

        // 啟動背景 DNS 生效監控；DNS 真正生效後再亮綠燈並發送 LINE Webhook / Make 同步通知
        this._startDnsMonitor(this.publicUrl);
        resolve(this.getStatusSnapshot());
      };

      const finishError = (errMsg) => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);

        this._resetDnsState();
        this._activeSecretToken = null;
        this.status = 'error';
        this.lastError = errMsg;
        this._appendLog(`Tunnel error: ${errMsg}`);
        this._emitStatusChange();
        reject(new Error(errMsg));
      };

      try {
        // 使用 127.0.0.1 避免 Windows 上 localhost 解析為 IPv6 ::1 導致偶發逾時或 502
        const args = namedCfg
          ? ['tunnel', '--protocol', 'http2', 'run']
          : ['tunnel', '--protocol', 'http2', '--url', `http://127.0.0.1:${this.port}`];

        // Named Tunnel Token 僅透過子程序環境變數 TUNNEL_TOKEN 傳遞，不暴露在命令列參數與工作管理員中
        const spawnEnv = namedCfg
          ? { ...process.env, TUNNEL_TOKEN: namedCfg.token }
          : process.env;

        const child = spawn(binPath, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: spawnEnv
        });

        this.child = child;
        this.pid = child.pid || null;

        const handleChunk = (chunk) => {
          const text = chunk.toString('utf8');
          const lines = text.split(/\r?\n/);
          for (const line of lines) {
            if (!line.trim()) continue;
            this._appendLog(line);
            if (namedCfg) {
              if (/Registered tunnel connection/i.test(line)) {
                finishSuccess(namedCfg.hostname);
              }
            } else {
              const match = line.match(TRYCLOUDFLARE_REGEX);
              if (match && match[0]) {
                finishSuccess(match[0]);
              }
            }
          }
        };

        if (child.stdout) child.stdout.on('data', handleChunk);
        if (child.stderr) child.stderr.on('data', handleChunk);

        child.on('error', (err) => {
          this.child = null;
          this.pid = null;
          finishError(`無法啟動 cloudflared：${err.message}`);
        });

        child.on('exit', (code, signal) => {
          if (this.child === child) {
            this.child = null;
            this.pid = null;
            this._activeSecretToken = null;
            if (!settled) {
              finishError(`cloudflared 異常退出 (code=${code}, signal=${signal})`);
            } else {
              this._resetDnsState();
              this._notifiedUrl = null;
              this.status = 'disconnected';
              this.mode = 'none';
              this.tunnelKind = 'quick';
              this.publicUrl = null;
              this.startedAt = null;
              this._appendLog(`cloudflared stopped (code=${code}, signal=${signal})`);
              this._emitStatusChange();
            }
          }
        });

        if (!namedCfg) {
          // 同步輪詢本機 metrics /quicktunnel 作為雙重加速偵測
          pollTimer = setInterval(async () => {
            if (settled) return;
            const probed = await this.probeExistingQuickTunnel();
            if (probed && probed.url) {
              finishSuccess(probed.url);
            }
          }, 700);
        }

        timeoutTimer = setTimeout(() => {
          finishError(`啟動 Cloudflare Tunnel 逾時 (${Math.round(timeoutMs / 1000)} 秒)，請檢查網路連線或 Tunnel Token`);
        }, timeoutMs);
      } catch (err) {
        finishError(err.message || '啟動 cloudflared 失敗');
      }
    }).finally(() => {
      this._startingPromise = null;
    });

    return this._startingPromise;
  }

  /**
   * 停止 Cloudflare Tunnel 子程序（包含清理受管或接管的本機程序）
   */
  async stopTunnel(opts = {}) {
    this._stopDnsMonitor();
    if (opts && opts.onlyIfManaged && this.mode !== 'managed' && !this.child) {
      return this.getStatusSnapshot();
    }
    this._resetDnsState();
    this._notifiedUrl = null;
    this._activeSecretToken = null;

    const targetPid = (this.child && this.child.pid)
      ? this.child.pid
      : ((opts && opts.onlyIfManaged) ? null : await this.findRunningCloudflaredPid());

    if (this.child) {
      const c = this.child;
      this.child = null;
      try {
        c.kill('SIGTERM');
      } catch (e) {}
    }

    if (targetPid) {
      await new Promise((resolve) => {
        if (process.platform === 'win32') {
          execFile('taskkill', ['/PID', String(targetPid), '/T', '/F'], { timeout: 3000 }, () => resolve());
        } else {
          try { process.kill(targetPid, 'SIGKILL'); } catch (e) {}
          resolve();
        }
      });
    }

    this.status = 'disconnected';
    this.mode = 'none';
    this.tunnelKind = 'quick';
    this.publicUrl = null;
    this.pid = null;
    this.startedAt = null;
    this.lastError = null;
    this._appendLog('Tunnel stopped by user.');
    this._emitStatusChange();
    return this.getStatusSnapshot();
  }

  _registerProcessCleanup() {
    if (this._cleanupRegistered) return;
    this._cleanupRegistered = true;

    const cleanChildSync = () => {
      this._stopDnsMonitor();
      if (this.child && this.child.pid) {
        try {
          if (process.platform === 'win32') {
            spawn('taskkill', ['/PID', String(this.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          } else {
            this.child.kill('SIGKILL');
          }
        } catch (e) {}
        this.child = null;
      }
    };

    process.on('exit', cleanChildSync);
  }
}

module.exports = {
  TunnelManager,
  TRYCLOUDFLARE_REGEX,
  checkHostnameDnsReady
};
