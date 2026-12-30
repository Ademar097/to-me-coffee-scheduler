const path = require('path');
const fs = require('fs');
const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

const LOCAL_MODEL_CATALOG = [
  {
    id: 'qwen2.5-3b',
    name: 'Qwen2.5-3B-Instruct（標準版 · 推薦）',
    filename: 'qwen2.5-3b-instruct-q4_k_m.gguf',
    sizeLabel: '約 2.0 GB',
    expectedBytes: 2104932768,
    url: 'https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf',
    desc: '繁體中文理解與自然聊天表現最佳（建議 8GB+ 記憶體或有顯卡的電腦）'
  },
  {
    id: 'qwen2.5-1.5b',
    name: 'Qwen2.5-1.5B-Instruct（輕量版 · 文書機首選）',
    filename: 'qwen2.5-1.5b-instruct-q4_k_m.gguf',
    sizeLabel: '約 1.1 GB',
    expectedBytes: 1117320736,
    url: 'https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf',
    desc: '體積較小、下載與回應更快，沒有獨立顯卡的老電腦／筆電也順暢'
  }
];

const FALLBACK_LLAMA_TAG = 'b12444';
const FALLBACK_LLAMA_ASSETS = {
  'win-vulkan-x64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-win-vulkan-x64.zip`,
  'win-cpu-x64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-win-cpu-x64.zip`,
  'win-vulkan-arm64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-win-vulkan-arm64.zip`,
  'win-cpu-arm64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-win-cpu-arm64.zip`,
  'ubuntu-vulkan-x64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-ubuntu-vulkan-x64.tar.gz`,
  'ubuntu-x64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-ubuntu-x64.tar.gz`,
  'ubuntu-vulkan-arm64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-ubuntu-vulkan-arm64.tar.gz`,
  'ubuntu-arm64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-ubuntu-arm64.tar.gz`,
  'macos-arm64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-macos-arm64.tar.gz`,
  'macos-x64': `https://github.com/ggml-org/llama.cpp/releases/download/${FALLBACK_LLAMA_TAG}/llama-${FALLBACK_LLAMA_TAG}-bin-macos-x64.tar.gz`
};

function hasVulkanRuntime() {
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    return fs.existsSync(path.join(sysRoot, 'System32', 'vulkan-1.dll'));
  }
  if (process.platform === 'linux') {
    return (
      fs.existsSync('/usr/lib/x86_64-linux-gnu/libvulkan.so.1') ||
      fs.existsSync('/usr/lib/aarch64-linux-gnu/libvulkan.so.1') ||
      fs.existsSync('/usr/lib/libvulkan.so.1')
    );
  }
  return false;
}

function getDesiredAssetSuffix() {
  const arch = process.arch === 'arm64' ? 'arm64' : 'x64';
  const vulkan = hasVulkanRuntime();
  if (process.platform === 'win32') {
    return vulkan ? `win-vulkan-${arch}` : `win-cpu-${arch}`;
  }
  if (process.platform === 'linux') {
    return vulkan ? `ubuntu-vulkan-${arch}` : `ubuntu-${arch}`;
  }
  if (process.platform === 'darwin') {
    return `macos-${arch}`;
  }
  return `win-cpu-${arch}`;
}

async function resolveLlamaServerDownload(signal) {
  const key = getDesiredAssetSuffix();
  const isZip = key.startsWith('win-');
  const expectedExt = isZip ? '.zip' : '.tar.gz';

  try {
    const resp = await fetch('https://api.github.com/repos/ggml-org/llama.cpp/releases?per_page=10', {
      signal,
      headers: {
        'User-Agent': 'to-me-coffee-scheduler',
        Accept: 'application/vnd.github+json'
      }
    });
    if (resp.ok) {
      const releases = await resp.json();
      if (Array.isArray(releases)) {
        for (const rel of releases) {
          const assets = Array.isArray(rel.assets) ? rel.assets : [];
          const hit = assets.find((a) => a.name && a.name.endsWith(`-bin-${key}${expectedExt}`));
          if (hit && hit.browser_download_url) {
            return {
              tag: rel.tag_name || FALLBACK_LLAMA_TAG,
              variant: key,
              filename: hit.name,
              url: hit.browser_download_url,
              size: Number(hit.size) || 0
            };
          }
        }
      }
    }
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
  }

  const fallbackUrl = FALLBACK_LLAMA_ASSETS[key] || FALLBACK_LLAMA_ASSETS['win-cpu-x64'];
  return {
    tag: FALLBACK_LLAMA_TAG,
    variant: key,
    filename: path.basename(fallbackUrl),
    url: fallbackUrl,
    size: 0
  };
}

function findServerDirectoryRecursive(dir, serverBinName, depth = 0) {
  if (depth > 4 || !fs.existsSync(dir)) return null;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  if (entries.some((e) => e.isFile() && e.name === serverBinName)) {
    return dir;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const hit = findServerDirectoryRecursive(path.join(dir, entry.name), serverBinName, depth + 1);
      if (hit) return hit;
    }
  }
  return null;
}

function shouldKeepRuntimeFile(name, serverBinName) {
  if (name === serverBinName) return true;
  if (/\.(dll|so(\.\d+)*|dylib)$/i.test(name)) return true;
  if (/^license/i.test(name)) return true;
  return false;
}

async function extractRuntimeArchive(archivePath, targetDir) {
  const serverBinName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  const stageDir = path.join(targetDir, `_extract_${Date.now()}`);
  fs.mkdirSync(stageDir, { recursive: true });

  try {
    if (process.platform === 'win32') {
      const tarExe = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
      let extracted = false;
      if (fs.existsSync(tarExe)) {
        try {
          await execFileAsync(tarExe, ['-xf', archivePath, '-C', stageDir], { timeout: 60000 });
          extracted = true;
        } catch (e) {}
      }
      if (!extracted) {
        const psCmd = `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${stageDir.replace(/'/g, "''")}' -Force`;
        await execFileAsync('powershell', ['-NoProfile', '-Command', psCmd], { timeout: 90000 });
      }
    } else {
      await execFileAsync('tar', ['-xzf', archivePath, '-C', stageDir], { timeout: 60000 });
    }

    const binFolder = findServerDirectoryRecursive(stageDir, serverBinName);
    if (!binFolder) {
      throw new Error(`解壓縮後的執行套件內找不到 ${serverBinName}`);
    }

    const entries = fs.readdirSync(binFolder, { withFileTypes: true });
    for (const entry of entries) {
      const srcPath = path.join(binFolder, entry.name);
      const dstPath = path.join(targetDir, entry.name);
      if (entry.isFile() && shouldKeepRuntimeFile(entry.name, serverBinName)) {
        fs.copyFileSync(srcPath, dstPath);
        if (process.platform !== 'win32' && (entry.name === serverBinName || /\.so/i.test(entry.name))) {
          try { fs.chmodSync(dstPath, 0o755); } catch (e) {}
        }
      } else if (entry.isSymbolicLink() && shouldKeepRuntimeFile(entry.name, serverBinName)) {
        // Linux .so symlinks: copy real resolved target so runtime never breaks across copies
        try {
          const realTarget = fs.realpathSync(srcPath);
          if (fs.statSync(realTarget).isFile()) {
            fs.copyFileSync(realTarget, dstPath);
            try { fs.chmodSync(dstPath, 0o755); } catch (e) {}
          }
        } catch (e) {}
      }
    }
  } finally {
    try { fs.rmSync(stageDir, { recursive: true, force: true }); } catch (e) {}
  }
}

function createLocalModelInstaller({ aiEngine, onCompleted, onProgress }) {
  const targetDir = aiEngine.preferredUserDataQwenDir;
  let activeAbortController = null;
  let state = {
    status: 'idle', // 'idle' | 'downloading_runtime' | 'extracting_runtime' | 'downloading_model' | 'starting_engine' | 'completed' | 'error' | 'canceled'
    modelId: null,
    modelName: null,
    stageLabel: '',
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    speedMBps: 0,
    runtimeVariant: getDesiredAssetSuffix(),
    targetDir,
    error: null,
    updatedAt: null
  };

  function updateState(patch) {
    state = { ...state, ...patch, updatedAt: new Date().toISOString() };
    if (typeof onProgress === 'function') {
      try { onProgress(getState()); } catch (e) {}
    }
  }

  function getState() {
    const localInfo = aiEngine.resolveLocalQwenInstall();
    const installedModelIds = LOCAL_MODEL_CATALOG
      .filter((m) => {
        const p = path.join(targetDir, m.filename);
        try {
          return fs.existsSync(p) && fs.statSync(p).size >= Math.floor(m.expectedBytes * 0.9);
        } catch (e) {
          return false;
        }
      })
      .map((m) => m.id);

    return {
      ...state,
      targetDir,
      hasRuntimeBinary: fs.existsSync(path.join(targetDir, process.platform === 'win32' ? 'llama-server.exe' : 'llama-server')),
      installedModelIds,
      activeLocalDir: localInfo.dir,
      activeLocalModelFile: localInfo.modelFile
    };
  }

  function isBusy() {
    return ['downloading_runtime', 'extracting_runtime', 'downloading_model', 'starting_engine'].includes(state.status);
  }

  async function downloadFileWithProgress(url, destPath, fallbackTotalBytes, stageStatus, stageLabel, signal) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    const partPath = `${destPath}.part`;
    let existingBytes = 0;
    if (fs.existsSync(partPath)) {
      try { existingBytes = fs.statSync(partPath).size; } catch (e) { existingBytes = 0; }
    }

    const headers = { 'User-Agent': 'to-me-coffee-scheduler' };
    if (existingBytes > 0) {
      headers.Range = `bytes=${existingBytes}-`;
    }

    const resp = await fetch(url, { headers, redirect: 'follow', signal });
    if (!resp.ok && resp.status !== 206) {
      if (resp.status === 416 && existingBytes > 0) {
        try { fs.unlinkSync(partPath); } catch (e) {}
        return downloadFileWithProgress(url, destPath, fallbackTotalBytes, stageStatus, stageLabel, signal);
      }
      throw new Error(`下載失敗 (HTTP ${resp.status})`);
    }

    const isResume = resp.status === 206 && existingBytes > 0;
    const contentLen = Number(resp.headers.get('content-length') || 0);
    const totalBytes = isResume
      ? existingBytes + contentLen
      : (contentLen || fallbackTotalBytes || 0);

    let downloaded = isResume ? existingBytes : 0;
    let lastReportAt = Date.now();
    let lastReportBytes = downloaded;

    updateState({
      status: stageStatus,
      stageLabel,
      downloadedBytes: downloaded,
      totalBytes,
      percent: totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 0,
      speedMBps: 0
    });

    const outStream = fs.createWriteStream(partPath, { flags: isResume ? 'a' : 'w' });
    try {
      const reader = resp.body.getReader();
      // eslint-disable-next-line no-constant-condition
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && value.length > 0) {
          const canContinue = outStream.write(value);
          if (!canContinue) {
            await new Promise((resolve) => outStream.once('drain', resolve));
          }
          downloaded += value.length;
          const now = Date.now();
          if (now - lastReportAt >= 300) {
            const dt = (now - lastReportAt) / 1000;
            const speedMBps = dt > 0 ? Number((((downloaded - lastReportBytes) / (1024 * 1024)) / dt).toFixed(2)) : 0;
            const pct = totalBytes > 0 ? Math.min(99, Math.round((downloaded / totalBytes) * 100)) : 0;
            updateState({
              downloadedBytes: downloaded,
              totalBytes,
              percent: pct,
              speedMBps
            });
            lastReportAt = now;
            lastReportBytes = downloaded;
          }
        }
      }
      await new Promise((resolve, reject) => {
        outStream.on('error', reject);
        outStream.end(resolve);
      });
    } catch (err) {
      try { outStream.destroy(); } catch (e) {}
      throw err;
    }

    if (fs.existsSync(destPath)) {
      try { fs.unlinkSync(destPath); } catch (e) {}
    }
    fs.renameSync(partPath, destPath);
    updateState({ downloadedBytes: downloaded, totalBytes: downloaded || totalBytes, percent: 100, speedMBps: 0 });
  }

  async function startInstall(modelId = 'qwen2.5-3b') {
    if (isBusy()) {
      throw new Error('目前已有本地 AI 下載安裝任務正在執行中，請稍候');
    }
    const modelSpec = LOCAL_MODEL_CATALOG.find((m) => m.id === modelId) || LOCAL_MODEL_CATALOG[0];
    activeAbortController = new AbortController();
    const { signal } = activeAbortController;

    updateState({
      status: 'downloading_runtime',
      modelId: modelSpec.id,
      modelName: modelSpec.name,
      stageLabel: '步驟 1/3：準備本地推論執行引擎 (llama-server)...',
      percent: 0,
      downloadedBytes: 0,
      totalBytes: 0,
      speedMBps: 0,
      error: null
    });

    const serverBinName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
    const serverBinPath = path.join(targetDir, serverBinName);
    const modelDestPath = path.join(targetDir, modelSpec.filename);

    (async () => {
      try {
        fs.mkdirSync(targetDir, { recursive: true });

        // 1. 下載並解壓對應平台的 llama-server 執行環境（若尚未存在）
        if (!fs.existsSync(serverBinPath)) {
          const asset = await resolveLlamaServerDownload(signal);
          const archivePath = path.join(targetDir, asset.filename);
          await downloadFileWithProgress(
            asset.url,
            archivePath,
            asset.size || 35 * 1024 * 1024,
            'downloading_runtime',
            `步驟 1/3：下載推論引擎 (${asset.variant} · ${asset.tag})`,
            signal
          );
          updateState({
            status: 'extracting_runtime',
            stageLabel: '步驟 1/3：正在解壓縮推論引擎執行檔...',
            percent: 100,
            speedMBps: 0
          });
          await extractRuntimeArchive(archivePath, targetDir);
          try { fs.unlinkSync(archivePath); } catch (e) {}
        }

        // 2. 下載選定的 GGUF 模型檔（若已完整存在則直接跳過）
        const modelAlreadyComplete = (() => {
          try {
            return fs.existsSync(modelDestPath) && fs.statSync(modelDestPath).size >= Math.floor(modelSpec.expectedBytes * 0.9);
          } catch (e) {
            return false;
          }
        })();

        if (!modelAlreadyComplete) {
          await downloadFileWithProgress(
            modelSpec.url,
            modelDestPath,
            modelSpec.expectedBytes,
            'downloading_model',
            `步驟 2/3：下載 ${modelSpec.name} (${modelSpec.sizeLabel})`,
            signal
          );
        }

        // 3. 自動停止舊程序並拉起最新安裝的本地模型
        updateState({
          status: 'starting_engine',
          stageLabel: '步驟 3/3：正在啟動本地 AI 並檢查健康狀態...',
          percent: 100,
          speedMBps: 0
        });

        aiEngine.stopManagedQwen();
        await aiEngine.ensureLocalQwenRunning(targetDir, modelSpec.filename);

        let online = false;
        for (let i = 0; i < 24; i += 1) {
          if (signal.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' });
          // eslint-disable-next-line no-await-in-loop
          online = await aiEngine.checkQwenHealth({ force: true });
          if (online) break;
          // eslint-disable-next-line no-await-in-loop
          await new Promise((r) => setTimeout(r, 600));
        }

        if (typeof onCompleted === 'function') {
          await onCompleted(modelSpec, targetDir, online);
        }

        updateState({
          status: 'completed',
          stageLabel: online
            ? `✅ ${modelSpec.name} 已安裝並啟動上線！`
            : `✅ ${modelSpec.name} 已下載完成（啟動中，可稍後點測試 AI 連線確認）`,
          percent: 100,
          speedMBps: 0,
          error: null
        });
      } catch (err) {
        const isCanceled = err && (err.name === 'AbortError' || signal.aborted);
        if (isCanceled) {
          // 取消時清掉未完成暫存檔避免殘留佔空間
          try {
            const files = fs.readdirSync(targetDir);
            files.filter((f) => f.endsWith('.part')).forEach((f) => fs.unlinkSync(path.join(targetDir, f)));
          } catch (e) {}
          updateState({
            status: 'canceled',
            stageLabel: '已取消本地 AI 下載',
            speedMBps: 0,
            error: null
          });
        } else {
          updateState({
            status: 'error',
            stageLabel: `❌ 安裝失敗：${err.message}`,
            speedMBps: 0,
            error: err.message || '下載或解壓失敗'
          });
        }
      } finally {
        activeAbortController = null;
      }
    })();

    return getState();
  }

  function cancelInstall() {
    if (activeAbortController && isBusy()) {
      activeAbortController.abort();
      return { ok: true, canceled: true, installState: getState() };
    }
    return { ok: true, canceled: false, installState: getState() };
  }

  return {
    LOCAL_MODEL_CATALOG,
    getState,
    startInstall,
    cancelInstall
  };
}

module.exports = {
  createLocalModelInstaller,
  LOCAL_MODEL_CATALOG
};
