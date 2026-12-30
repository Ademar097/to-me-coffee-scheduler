const path = require('path');
const fs = require('fs');
const { spawn, execSync } = require('child_process');

const AI_PROVIDER_PRESETS = {
  local_qwen: {
    id: 'local_qwen',
    label: '本地 Qwen2.5 (llama-server)',
    defaultUrl: process.env.LOCAL_LLM_URL || 'http://127.0.0.1:8080/v1/chat/completions',
    healthUrl: 'http://127.0.0.1:8080/health',
    defaultModel: 'Qwen2.5-3B-Instruct',
    requiresKey: false
  },
  ollama: {
    id: 'ollama',
    label: 'Ollama 本地／區網模型',
    defaultUrl: 'http://127.0.0.1:11434/v1/chat/completions',
    defaultModel: 'qwen2.5:3b',
    requiresKey: false
  },
  gemini: {
    id: 'gemini',
    label: 'Google Gemini API',
    defaultUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/chat/completions',
    defaultModel: 'gemini-2.5-flash',
    requiresKey: true
  },
  openai_compatible: {
    id: 'openai_compatible',
    label: 'OpenAI / 相容雲端 API',
    defaultUrl: 'https://api.openai.com/v1/chat/completions',
    defaultModel: 'gpt-4o-mini',
    requiresKey: true
  }
};

const VALID_AI_PROVIDERS = new Set(['auto', 'local_qwen', 'ollama', 'gemini', 'openai_compatible']);

function normalizeChatCompletionsUrl(rawUrl, fallbackUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return fallbackUrl || AI_PROVIDER_PRESETS.local_qwen.defaultUrl;
  const noTrail = trimmed.replace(/\/+$/, '');
  if (/\/chat\/completions$/i.test(noTrail)) return noTrail;
  if (/\/(v1|openai)$/i.test(noTrail)) return `${noTrail}/chat/completions`;
  return `${noTrail}/v1/chat/completions`;
}

function getModelLabelFromFilename(filename) {
  const m = filename && filename.match(/(\d+(?:\.\d+)?)b/i);
  return m ? `Qwen2.5-${m[1].toUpperCase()}B-Instruct` : 'Qwen2.5-Instruct';
}

function createAiEngine({ userDataDir }) {
  const preferredUserDataQwenDir = path.join(userDataDir, 'qwen-local');
  let managedQwenChild = null;
  let managedQwenPid = null;
  let cachedHealth = { ok: false, checkedAt: 0 };
  let cachedDiscovery = { data: { ollama: [], lmStudio: [] }, checkedAt: 0 };

  function getServerBinaryName() {
    return process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';
  }

  function getCandidateQwenDirs(customDir = '') {
    const cleanCustom = String(customDir || '').trim();
    const list = [];
    if (cleanCustom) list.push(path.resolve(cleanCustom));
    list.push(preferredUserDataQwenDir);
    if (process.resourcesPath) {
      list.push(path.join(process.resourcesPath, 'qwen-local'));
    }
    list.push(path.join(__dirname, '..', 'qwen-local'));
    return [...new Set(list)];
  }

  function detectLocalModelFile(qwenDir, preferredHint = '') {
    if (!qwenDir || !fs.existsSync(qwenDir)) return null;
    try {
      const files = fs.readdirSync(qwenDir).filter(f => /\.gguf$/i.test(f));
      if (files.length === 0) return null;
      const hint = String(preferredHint || '').trim().toLowerCase();
      if (hint) {
        const exact = files.find(f => f.toLowerCase() === hint);
        if (exact) return exact;
        const sizeHintMatch = hint.match(/(\d+(?:\.\d+)?)b/i);
        if (sizeHintMatch) {
          const matchedBySize = files.find(f => f.toLowerCase().includes(`${sizeHintMatch[1].toLowerCase()}b`));
          if (matchedBySize) return matchedBySize;
        }
      }
      const sizeOf = (f) => {
        const m = f.match(/(\d+(?:\.\d+)?)b/i);
        return m ? Number(m[1]) : 0;
      };
      files.sort((a, b) => sizeOf(b) - sizeOf(a));
      return files[0] || null;
    } catch (e) {
      return null;
    }
  }

  function resolveLocalQwenInstall(customDir = '', preferredHint = '') {
    const binName = getServerBinaryName();
    const candidates = getCandidateQwenDirs(customDir);
    for (const dir of candidates) {
      try {
        if (!fs.existsSync(dir)) continue;
        const modelFile = detectLocalModelFile(dir, preferredHint);
        const exePath = path.join(dir, binName);
        const hasBinary = fs.existsSync(exePath);
        if (modelFile || hasBinary) {
          return {
            dir,
            exePath,
            hasBinary,
            modelFile,
            modelPath: modelFile ? path.join(dir, modelFile) : null,
            modelLabel: getModelLabelFromFilename(modelFile)
          };
        }
      } catch (e) {}
    }
    const fallbackDir = fs.existsSync(preferredUserDataQwenDir)
      ? preferredUserDataQwenDir
      : path.join(__dirname, '..', 'qwen-local');
    return {
      dir: fallbackDir,
      exePath: path.join(fallbackDir, binName),
      hasBinary: false,
      modelFile: null,
      modelPath: null,
      modelLabel: 'Qwen2.5-Instruct'
    };
  }

  async function discoverExternalLocalModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && now - cachedDiscovery.checkedAt < 4000) {
      return cachedDiscovery.data;
    }
    if (process.env.TOME_DISABLE_LOCAL_DISCOVERY === '1') {
      return { ollama: [], lmStudio: [] };
    }
    const probeJson = async (url) => {
      try {
        const c = new AbortController();
        const t = setTimeout(() => c.abort(), 500);
        const r = await fetch(url, { signal: c.signal });
        clearTimeout(t);
        if (!r.ok) return null;
        return await r.json();
      } catch (e) {
        return null;
      }
    };

    const [ollamaRes, lmRes] = await Promise.all([
      probeJson('http://127.0.0.1:11434/api/tags'),
      probeJson('http://127.0.0.1:1234/v1/models')
    ]);

    const ollama = Array.isArray(ollamaRes?.models)
      ? ollamaRes.models
          .map(m => String(m?.name || m?.model || '').trim())
          .filter(n => n && !/embed/i.test(n))
      : [];
    const lmStudio = Array.isArray(lmRes?.data)
      ? lmRes.data
          .map(m => String(m?.id || '').trim())
          .filter(n => n && !/embed/i.test(n))
      : [];

    cachedDiscovery = { data: { ollama, lmStudio }, checkedAt: Date.now() };
    return cachedDiscovery.data;
  }

  async function checkQwenHealth({ force = false, customHealthUrl = '' } = {}) {
    const now = Date.now();
    if (!force && now - cachedHealth.checkedAt < 2500) {
      return cachedHealth.ok;
    }
    const healthUrl = customHealthUrl || AI_PROVIDER_PRESETS.local_qwen.healthUrl;
    try {
      const controller = new AbortController();
      const t = setTimeout(() => controller.abort(), 1100);
      const r = await fetch(healthUrl, { signal: controller.signal });
      clearTimeout(t);
      cachedHealth = { ok: Boolean(r.ok), checkedAt: Date.now() };
      return cachedHealth.ok;
    } catch (e) {
      cachedHealth = { ok: false, checkedAt: Date.now() };
      return false;
    }
  }

  async function ensureLocalQwenRunning(customDir = '', preferredHint = '') {
    const isUp = await checkQwenHealth({ force: true });
    const info = resolveLocalQwenInstall(customDir, preferredHint);
    if (isUp) {
      console.log(`✅ 本地端 Qwen2.5 推論伺服器已在執行中 (${AI_PROVIDER_PRESETS.local_qwen.healthUrl})`);
      return true;
    }
    if (!info.hasBinary || !info.modelPath || !fs.existsSync(info.modelPath)) {
      return false;
    }
    if (managedQwenChild && !managedQwenChild.killed) {
      return true;
    }
    try {
      if (process.platform !== 'win32') {
        try { fs.chmodSync(info.exePath, 0o755); } catch (e) {}
      }
      const env = { ...process.env };
      if (process.platform === 'linux') {
        env.LD_LIBRARY_PATH = env.LD_LIBRARY_PATH ? `${info.dir}:${env.LD_LIBRARY_PATH}` : info.dir;
      } else if (process.platform === 'darwin') {
        env.DYLD_LIBRARY_PATH = env.DYLD_LIBRARY_PATH ? `${info.dir}:${env.DYLD_LIBRARY_PATH}` : info.dir;
      }
      console.log(`🚀 正在自動啟動本地端 ${info.modelLabel} 推論伺服器... 模型檔：${info.modelFile}`);
      const child = spawn(info.exePath, [
        '-m', info.modelPath,
        '--alias', info.modelLabel,
        '--host', '127.0.0.1',
        '--port', '8080',
        '-ngl', '99',
        '-c', '4096'
      ], {
        cwd: info.dir,
        env,
        stdio: 'ignore',
        detached: process.platform !== 'win32'
      });
      managedQwenChild = child;
      managedQwenPid = child.pid || null;
      child.on('exit', () => {
        if (managedQwenChild === child) {
          managedQwenChild = null;
          managedQwenPid = null;
        }
      });
      if (typeof child.unref === 'function') child.unref();
      return true;
    } catch (err) {
      console.warn('⚠️ 無法自動啟動本地端 llama-server:', err.message);
      return false;
    }
  }

  function stopManagedQwen() {
    const pid = managedQwenPid;
    if (!pid) return;
    try {
      if (process.platform === 'win32') {
        execSync(`taskkill /PID ${pid} /T /F`, { stdio: 'ignore' });
      } else {
        try { process.kill(-pid, 'SIGTERM'); } catch (e) { process.kill(pid, 'SIGTERM'); }
      }
    } catch (e) {}
    managedQwenChild = null;
    managedQwenPid = null;
  }

  function inferExternalPresetFromKey(apiKey, rawUrl) {
    const urlStr = String(rawUrl || '').toLowerCase();
    if (urlStr.includes('generativelanguage.googleapis.com')) return 'gemini';
    if (urlStr.includes('11434')) return 'ollama';
    const key = String(apiKey || '').trim();
    if (key.startsWith('AIza')) return 'gemini';
    if (key) return 'openai_compatible';
    if (urlStr) return 'openai_compatible';
    return null;
  }

  function buildTargetConfig(providerId, settings = {}, decryptedApiKey = '', localInstall = null) {
    const rawUrl = String(settings.ai_api_base_url || '').trim();
    const rawModel = String(settings.ai_model || '').trim();
    const preset = AI_PROVIDER_PRESETS[providerId] || AI_PROVIDER_PRESETS.openai_compatible;
    const model = rawModel || (providerId === 'local_qwen' && localInstall ? localInstall.modelLabel : preset.defaultModel);
    const url = providerId === 'local_qwen'
      ? (rawUrl ? normalizeChatCompletionsUrl(rawUrl, preset.defaultUrl) : preset.defaultUrl)
      : normalizeChatCompletionsUrl(rawUrl, preset.defaultUrl);

    const apiKey = providerId === 'local_qwen' ? '' : String(decryptedApiKey || '').trim();
    const configured = providerId === 'local_qwen'
      ? true
      : (preset.requiresKey ? Boolean(apiKey || (rawUrl && /127\.0\.0\.1|localhost/.test(rawUrl))) : Boolean(url));

    return {
      provider: providerId,
      label: `${preset.label}${model ? ` (${model})` : ''}`,
      shortLabel: providerId === 'local_qwen'
        ? (localInstall ? localInstall.modelLabel : preset.defaultModel)
        : `${preset.label} · ${model}`,
      model,
      url,
      apiKey,
      isLocal: providerId === 'local_qwen' || providerId === 'ollama',
      configured
    };
  }

  async function resolveRuntimePlan(settings = {}, decryptedApiKey = '', { forceHealth = false } = {}) {
    const requestedProvider = VALID_AI_PROVIDERS.has(settings.ai_provider) ? settings.ai_provider : 'auto';
    const localInstall = resolveLocalQwenInstall(settings.ai_local_dir || '', settings.ai_model || '');
    const [qwenOnline, discovered] = await Promise.all([
      checkQwenHealth({ force: forceHealth }),
      discoverExternalLocalModels({ force: forceHealth })
    ]);

    const externalKind = (requestedProvider !== 'auto' && requestedProvider !== 'local_qwen')
      ? requestedProvider
      : inferExternalPresetFromKey(decryptedApiKey, settings.ai_api_base_url);

    const localTarget = buildTargetConfig('local_qwen', settings, '', localInstall);
    let externalTarget = externalKind ? buildTargetConfig(externalKind, settings, decryptedApiKey, localInstall) : null;

    // auto 模式若本機 8080 未啟動且未設定雲端 Key，自動偵測並串接電腦裡已裝好的 Ollama / LM Studio 模型
    let autoDiscoveredTarget = null;
    if (requestedProvider === 'auto' && (!externalTarget || !externalTarget.configured)) {
      if (discovered.ollama.length > 0) {
        const bestOllama = discovered.ollama.find(m => /qwen2\.5/i.test(m))
          || discovered.ollama.find(m => /qwen|gemma|llama|mistral/i.test(m))
          || discovered.ollama[0];
        autoDiscoveredTarget = buildTargetConfig('ollama', { ...settings, ai_model: settings.ai_model || bestOllama }, '', localInstall);
      } else if (discovered.lmStudio.length > 0) {
        autoDiscoveredTarget = {
          provider: 'openai_compatible',
          label: `LM Studio (${discovered.lmStudio[0]})`,
          shortLabel: `LM Studio · ${discovered.lmStudio[0]}`,
          model: discovered.lmStudio[0],
          url: 'http://127.0.0.1:1234/v1/chat/completions',
          apiKey: '',
          isLocal: true,
          configured: true
        };
      }
    }

    const candidates = [];
    if (requestedProvider === 'local_qwen') {
      candidates.push(localTarget);
    } else if (requestedProvider === 'ollama' || requestedProvider === 'gemini' || requestedProvider === 'openai_compatible') {
      candidates.push(externalTarget);
    } else {
      if (qwenOnline) {
        candidates.push(localTarget);
        if (externalTarget && externalTarget.configured) candidates.push(externalTarget);
        if (autoDiscoveredTarget) candidates.push(autoDiscoveredTarget);
      } else {
        if (externalTarget && externalTarget.configured) candidates.push(externalTarget);
        if (autoDiscoveredTarget) candidates.push(autoDiscoveredTarget);
        candidates.push(localTarget);
      }
    }

    const active = candidates[0] || localTarget;
    const isFallbackReady = Boolean((externalTarget && externalTarget.configured) || autoDiscoveredTarget);
    const readyForChat = requestedProvider === 'local_qwen'
      ? qwenOnline
      : (requestedProvider === 'auto' ? (qwenOnline || isFallbackReady) : Boolean(active && active.configured));

    return {
      requestedProvider,
      qwenOnline,
      localInstall,
      discovered,
      preferredUserDataQwenDir,
      active,
      candidates: candidates.filter(Boolean),
      readyForChat
    };
  }

  async function callTargetCompletion(target, { messages, temperature = 0.2, maxTokens = 300, timeoutMs = 20000 }) {
    if (!target || !target.url) {
      return { ok: false, error: '未設定有效的 AI 端點網址' };
    }
    const headers = { 'Content-Type': 'application/json' };
    if (target.apiKey) {
      headers.Authorization = `Bearer ${target.apiKey}`;
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const startMs = Date.now();
    try {
      const resp = await fetch(target.url, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model: target.model,
          temperature,
          max_tokens: maxTokens,
          messages
        })
      });
      clearTimeout(timer);
      const elapsedMs = Date.now() - startMs;
      const rawBody = await resp.text();
      let parsedJson = null;
      try { parsedJson = JSON.parse(rawBody); } catch (e) {}

      if (!resp.ok) {
        const apiErr = parsedJson?.error?.message || parsedJson?.message || `HTTP ${resp.status}`;
        return { ok: false, status: resp.status, elapsedMs, error: String(apiErr).slice(0, 220), target };
      }

      const content = String(parsedJson?.choices?.[0]?.message?.content || '').trim();
      if (!content) {
        return { ok: false, status: resp.status, elapsedMs, error: '模型回傳內容為空', target };
      }
      return { ok: true, content, elapsedMs, target };
    } catch (err) {
      clearTimeout(timer);
      const elapsedMs = Date.now() - startMs;
      const msg = err && err.name === 'AbortError' ? `連線逾時 (${timeoutMs}ms)` : (err?.message || '連線失敗');
      return { ok: false, elapsedMs, error: msg, target };
    }
  }

  async function callCompletion({ settings = {}, decryptedApiKey = '', messages, temperature = 0.2, maxTokens = 300, timeoutMs = 20000 }) {
    const plan = await resolveRuntimePlan(settings, decryptedApiKey);
    let lastFail = null;
    for (const target of plan.candidates) {
      if (target.provider !== 'local_qwen' && !target.configured) continue;
      if (target.provider === 'local_qwen' && plan.requestedProvider === 'auto' && !plan.qwenOnline && plan.candidates.length > 1) {
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const res = await callTargetCompletion(target, { messages, temperature, maxTokens, timeoutMs });
      if (res.ok) return { ...res, plan };
      lastFail = res;
    }
    return {
      ok: false,
      error: lastFail?.error || '尚無可用的本地或雲端 AI 模型',
      target: lastFail?.target || plan.active,
      plan
    };
  }

  return {
    AI_PROVIDER_PRESETS,
    VALID_AI_PROVIDERS,
    preferredUserDataQwenDir,
    resolveLocalQwenInstall,
    discoverExternalLocalModels,
    checkQwenHealth,
    ensureLocalQwenRunning,
    stopManagedQwen,
    resolveRuntimePlan,
    callCompletion
  };
}

module.exports = {
  createAiEngine,
  AI_PROVIDER_PRESETS,
  VALID_AI_PROVIDERS
};
