const { spawn, execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const http = require('http');

const TRYCLOUDFLARE_REGEX = /https:\/\/[a-zA-Z0-9-]+\.trycloudflare\.com/i;
const QUICKTUNNEL_PORTS = [20241, 20242, 20243, 20244, 20245];

class TunnelManager {
  constructor(options = {}) {
    this.port = options.port || process.env.PORT || 3000;
    this.onUrlChange = typeof options.onUrlChange === 'function' ? options.onUrlChange : null;
    this.onStatusChange = typeof options.onStatusChange === 'function' ? options.onStatusChange : null;

    this.child = null;
    this.status = 'disconnected'; // 'disconnected' | 'starting' | 'connected' | 'error'
    this.mode = 'none'; // 'none' | 'managed' | 'adopted'
    this.publicUrl = null;
    this.pid = null;
    this.startedAt = null;
    this.lastError = null;
    this.logs = [];
    this.lastNotifyResult = null;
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
    // to me/bin/cloudflared(.exe)
    candidates.push(path.join(__dirname, '..', 'bin', binName));
    // to me/cloudflared(.exe)
    candidates.push(path.join(__dirname, '..', binName));
    // d:\tome sr\cloudflared(.exe)
    candidates.push(path.join(__dirname, '..', '..', binName));
    // backend/bin/cloudflared(.exe)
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
    const clean = String(line || '').trim();
    if (!clean) return;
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
   * 初始化時同步檢查是否已有現存隧道
   */
  async syncExistingState() {
    const existing = await this.probeExistingQuickTunnel();
    if (existing && existing.url) {
      const prevUrl = this.publicUrl;
      this.publicUrl = existing.url;
      this.status = 'connected';
      if (!this.child) {
        this.mode = 'adopted';
        this.pid = await this.findRunningCloudflaredPid();
      }
      if (!this.startedAt) {
        this.startedAt = new Date().toISOString();
      }
      this.lastError = null;
      if (prevUrl !== this.publicUrl && this.onUrlChange) {
        try { this.onUrlChange(this.publicUrl, this.getStatusSnapshot()); } catch (e) {}
      }
      return this.getStatusSnapshot();
    } else if (this.mode === 'adopted') {
      // 原本接管的外部 cloudflared 已關閉
      this.status = 'disconnected';
      this.mode = 'none';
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
    return {
      ok: true,
      status: this.status,
      mode: this.mode,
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
   * 啟動 Cloudflare Quick Tunnel
   * @param {Object} opts - { forceRestart: boolean, timeoutMs: number }
   */
  async startTunnel(opts = {}) {
    const forceRestart = Boolean(opts.forceRestart);
    const timeoutMs = Number(opts.timeoutMs) || 22000;

    if (forceRestart) {
      await this.stopTunnel();
    } else {
      // 若已在連線中（無論是 managed 或外部已開啟的 cloudflared），直接回傳現有網址
      const currentSnap = await this.syncExistingState();
      if (currentSnap.status === 'connected' && currentSnap.publicUrl) {
        return currentSnap;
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

    // 確認 Linux 下具備執行權限
    if (process.platform !== 'win32' && isPathFile) {
      try { fs.chmodSync(binPath, 0o755); } catch (e) {}
    }

    this.status = 'starting';
    this.mode = 'managed';
    this.publicUrl = null;
    this.lastError = null;
    this._appendLog(`Starting cloudflared tunnel -> http://localhost:${this.port}`);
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

        this.publicUrl = capturedUrl.replace(/\/+$/, '');
        this.status = 'connected';
        this.startedAt = new Date().toISOString();
        this.lastError = null;
        this._appendLog(`Tunnel ready: ${this.publicUrl}`);
        this._emitStatusChange();

        if (this.onUrlChange) {
          Promise.resolve(this.onUrlChange(this.publicUrl, this.getStatusSnapshot())).catch(() => {});
        }
        resolve(this.getStatusSnapshot());
      };

      const finishError = (errMsg) => {
        if (settled) return;
        settled = true;
        clearInterval(pollTimer);
        clearTimeout(timeoutTimer);

        this.status = 'error';
        this.lastError = errMsg;
        this._appendLog(`Tunnel error: ${errMsg}`);
        this._emitStatusChange();
        reject(new Error(errMsg));
      };

      try {
        const args = ['tunnel', '--protocol', 'http2', '--url', `http://localhost:${this.port}`];
        const child = spawn(binPath, args, {
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });

        this.child = child;
        this.pid = child.pid || null;

        const handleChunk = (chunk) => {
          const text = chunk.toString('utf8');
          const lines = text.split(/\r?\n/);
          for (const line of lines) {
            if (!line.trim()) continue;
            this._appendLog(line);
            const match = line.match(TRYCLOUDFLARE_REGEX);
            if (match && match[0]) {
              finishSuccess(match[0]);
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
            if (!settled) {
              finishError(`cloudflared 異常退出 (code=${code}, signal=${signal})`);
            } else {
              this.status = 'disconnected';
              this.mode = 'none';
              this.publicUrl = null;
              this.startedAt = null;
              this._appendLog(`cloudflared stopped (code=${code}, signal=${signal})`);
              this._emitStatusChange();
            }
          }
        });

        // 同步輪詢本機 metrics /quicktunnel 作為雙重加速偵測
        pollTimer = setInterval(async () => {
          if (settled) return;
          const probed = await this.probeExistingQuickTunnel();
          if (probed && probed.url) {
            finishSuccess(probed.url);
          }
        }, 700);

        timeoutTimer = setTimeout(() => {
          finishError(`啟動 Cloudflare Tunnel 逾時 (${Math.round(timeoutMs / 1000)} 秒)，請檢查網路連線`);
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
    if (opts && opts.onlyIfManaged && this.mode !== 'managed' && !this.child) {
      return this.getStatusSnapshot();
    }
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
  TRYCLOUDFLARE_REGEX
};
