const { app, BrowserWindow, Menu, Tray, dialog, shell, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const net = require('net');
const http = require('http');

let mainWindow = null;
let tray = null;
let serverModule = null;
let activePort = 3000;
let shutdownPromise = null;
let isShutdownCompleted = false;

// 避免同時開啟多個排班系統實例造成埠號與 SQLite 鎖定衝突
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  app.quit();
  process.exit(0);
}

app.on('second-instance', () => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  }
});

function checkPortFree(port) {
  return new Promise((resolve) => {
    const tester = net.createServer();
    tester.once('error', () => resolve(false));
    tester.once('listening', () => {
      tester.close(() => resolve(true));
    });
    tester.listen(port, '0.0.0.0');
  });
}

function getEphemeralPort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '0.0.0.0', () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 3000;
      srv.close(() => resolve(port));
    });
  });
}

async function resolveAvailablePort(preferredPort = 3000) {
  const candidates = [];
  for (let p = preferredPort; p < preferredPort + 15; p += 1) {
    candidates.push(p);
  }
  for (const p of candidates) {
    // eslint-disable-next-line no-await-in-loop
    if (await checkPortFree(p)) {
      return p;
    }
  }
  return getEphemeralPort();
}

function waitForBackendReady(port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const req = http.get(
        { host: '127.0.0.1', port, path: '/api/sync/state', timeout: 1500 },
        (res) => {
          res.resume();
          if (res.statusCode && res.statusCode < 500) {
            resolve();
          } else if (Date.now() < deadline) {
            setTimeout(attempt, 120);
          } else {
            reject(new Error(`後端服務回傳異常狀態碼: ${res.statusCode}`));
          }
        }
      );
      req.on('error', () => {
        if (Date.now() < deadline) {
          setTimeout(attempt, 120);
        } else {
          reject(new Error('等待內建 Express 後端啟動逾時'));
        }
      });
      req.on('timeout', () => {
        req.destroy();
      });
    };
    attempt();
  });
}

function resolveResourceIconPath(preferIco = true) {
  const fileOrder = preferIco && process.platform === 'win32'
    ? ['icon.ico', 'icon.png']
    : ['icon.png', 'icon.ico'];

  const searchDirs = [
    process.resourcesPath ? path.join(process.resourcesPath, 'build') : null,
    path.join(__dirname, '..', 'build')
  ].filter(Boolean);

  for (const dir of searchDirs) {
    for (const file of fileOrder) {
      const candidate = path.join(dir, file);
      if (fs.existsSync(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function isLocalAppUrl(targetUrl, port) {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol === 'about:' || parsed.protocol === 'data:' || parsed.protocol === 'blob:') {
      return true;
    }
    if (parsed.protocol !== 'http:') return false;
    const localHosts = new Set(['127.0.0.1', 'localhost']);
    return localHosts.has(parsed.hostname) && String(parsed.port || '80') === String(port);
  } catch (e) {
    return false;
  }
}

// 嚴格限定只有 http/https 外部網址可交給系統預設瀏覽器，徹底封鎖 file://、smb://、ms-msdt: 等協定攻擊
function openSafeExternalUrl(targetUrl) {
  try {
    const parsed = new URL(targetUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      console.warn('🚨 [Electron 資安攔截] 拒絕開啟非 http/https 外部協定:', parsed.protocol);
      return;
    }
    shell.openExternal(parsed.toString()).catch(() => {});
  } catch (e) {}
}

function createApplicationMenu(port) {
  const userDataDir = process.env.TOME_USER_DATA_DIR || app.getPath('userData');
  const template = [
    {
      label: '檔案',
      submenu: [
        {
          label: '在外部瀏覽器開啟控制台',
          click: () => {
            shell.openExternal(`http://localhost:${port}`);
          }
        },
        {
          label: '開啟資料儲存資料夾 (SQLite)',
          click: () => {
            shell.openPath(userDataDir);
          }
        },
        { type: 'separator' },
        {
          label: '結束 To me coffee 排班系統',
          accelerator: 'CmdOrCtrl+Q',
          click: () => {
            app.quit();
          }
        }
      ]
    },
    {
      label: '檢視',
      submenu: [
        { label: '重新整理', role: 'reload' },
        { label: '強制重新整理', role: 'forceReload' },
        { type: 'separator' },
        { label: '放大', role: 'zoomIn' },
        { label: '縮小', role: 'zoomOut' },
        { label: '重設縮放', role: 'resetZoom' },
        { type: 'separator' },
        { label: '全螢幕切換', role: 'togglefullscreen' },
        { label: '開發者工具', accelerator: 'F12', role: 'toggleDevTools' }
      ]
    }
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function createSystemTray(port) {
  const iconPath = resolveResourceIconPath(true);
  if (!iconPath) return;
  try {
    const image = nativeImage.createFromPath(iconPath);
    if (image.isEmpty()) return;
    tray = new Tray(image);
    tray.setToolTip(`To me coffee 餐飲排班系統 (Port ${port})`);
    tray.setContextMenu(
      Menu.buildFromTemplate([
        {
          label: '顯示排班系統主視窗',
          click: () => {
            if (mainWindow && !mainWindow.isDestroyed()) {
              if (mainWindow.isMinimized()) mainWindow.restore();
              mainWindow.show();
              mainWindow.focus();
            }
          }
        },
        {
          label: '在瀏覽器開啟本機頁面',
          click: () => shell.openExternal(`http://localhost:${port}`)
        },
        { type: 'separator' },
        {
          label: '安全結束並關閉伺服器',
          click: () => app.quit()
        }
      ])
    );
    tray.on('double-click', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
      }
    });
  } catch (e) {
    console.warn('⚠️ 無法建立系統匣圖示:', e.message);
  }
}

function createMainWindow(port) {
  const iconPath = resolveResourceIconPath(true);
  mainWindow = new BrowserWindow({
    width: 1380,
    height: 880,
    minWidth: 980,
    minHeight: 660,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: '#0f172a',
    title: 'To me coffee 餐飲排班系統',
    ...(iconPath ? { icon: iconPath } : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.once('ready-to-show', () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      console.log('🪟 [Electron] 主視窗已載入並顯示');
    }
  });

  // 安全保底：若特定顯卡驅動導致 ready-to-show 延遲，確保視窗仍會正常顯示
  const showFallbackTimer = setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
      mainWindow.show();
      console.log('🪟 [Electron] 主視窗已透過保底計時器顯示');
    }
  }, 4000);
  if (typeof showFallbackTimer.unref === 'function') showFallbackTimer.unref();

  // 外部連結（如 trycloudflare.com 員工網址、LINE/Make 說明）改由系統預設瀏覽器開啟（僅限 http/https）
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (!isLocalAppUrl(url, port)) {
      openSafeExternalUrl(url);
      return { action: 'deny' };
    }
    return { action: 'allow' };
  });

  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isLocalAppUrl(url, port)) {
      event.preventDefault();
      openSafeExternalUrl(url);
    }
  });

  mainWindow.on('closed', () => {
    clearTimeout(showFallbackTimer);
    mainWindow = null;
  });

  mainWindow.loadURL(`http://127.0.0.1:${port}`);
}

async function performGracefulShutdown(reason = 'app-quit') {
  if (isShutdownCompleted) return;
  if (!shutdownPromise) {
    shutdownPromise = (async () => {
      console.log(`🛑 [Electron] 開始執行安全退出清理 (${reason})...`);
      try {
        if (tray) {
          tray.destroy();
          tray = null;
        }
      } catch (e) {}

      if (serverModule && typeof serverModule.stopServer === 'function') {
        try {
          // 強制清理所有受管或關聯的 cloudflared / Express / SSE / SQLite 資源，避免殘留孤兒程序
          await serverModule.stopServer({ forceStopAdoptedTunnel: false });
        } catch (err) {
          console.error('❌ [Electron] 關閉後端伺服器失敗:', err);
        }
      }
      isShutdownCompleted = true;
      console.log('✅ [Electron] 後端伺服器與子程序已完全清理');
    })();
  }
  return shutdownPromise;
}

async function bootstrap() {
  await app.whenReady();

  // 核心：必須在 require('../backend/server') 前指定 userData 目錄，確保 SQLite 更新不遺失
  if (!process.env.TOME_USER_DATA_DIR) {
    process.env.TOME_USER_DATA_DIR = app.getPath('userData');
  }
  fs.mkdirSync(process.env.TOME_USER_DATA_DIR, { recursive: true });

  const preferredPort = Number(process.env.TOME_PORT || process.env.PORT || 3000);
  activePort = await resolveAvailablePort(preferredPort);
  process.env.PORT = String(activePort);

  console.log(`☕ [Electron] To me coffee 啟動中... Port=${activePort}, UserData=${process.env.TOME_USER_DATA_DIR}`);

  try {
    // 延後載入後端模組，確保 TOME_USER_DATA_DIR 與 PORT 已就緒
    // eslint-disable-next-line global-require
    serverModule = require('../backend/server');
    await serverModule.startServer({ port: activePort });
    await waitForBackendReady(activePort);
  } catch (err) {
    console.error('❌ [Electron] 內建伺服器啟動失敗:', err);
    dialog.showErrorBox(
      'To me coffee 排班系統啟動失敗',
      `無法啟動本機資料庫與伺服器：\n${err.message || err}\n\n請確認系統資料目錄讀寫權限或聯絡管理員。`
    );
    await performGracefulShutdown('startup-error');
    app.exit(1);
    return;
  }

  createApplicationMenu(activePort);
  createMainWindow(activePort);
  createSystemTray(activePort);

  if (process.argv.includes('--dev')) {
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

app.on('window-all-closed', () => {
  performGracefulShutdown('window-all-closed').finally(() => {
    app.quit();
  });
});

app.on('before-quit', (event) => {
  if (!isShutdownCompleted) {
    event.preventDefault();
    performGracefulShutdown('before-quit').finally(() => {
      app.quit();
    });
  }
});

['SIGINT', 'SIGTERM'].forEach((signal) => {
  process.on(signal, () => {
    performGracefulShutdown(signal).finally(() => {
      app.exit(0);
    });
  });
});

bootstrap().catch(async (err) => {
  console.error('❌ [Electron] Bootstrap fatal error:', err);
  await performGracefulShutdown('bootstrap-crash');
  app.exit(1);
});
