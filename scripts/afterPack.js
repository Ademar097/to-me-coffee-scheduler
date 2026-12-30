const fs = require('fs');
const path = require('path');

/**
 * electron-builder afterPack hook:
 * 確保 Linux 打包後的 resources/bin/cloudflared 具備 0755 可執行權限（避免從 NTFS/Windows 掛載複製時遺失 +x 權限）
 */
exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'linux') {
    return;
  }
  const cloudflaredPath = path.join(context.appOutDir, 'resources', 'bin', 'cloudflared');
  if (fs.existsSync(cloudflaredPath)) {
    fs.chmodSync(cloudflaredPath, 0o755);
    console.log(`[afterPack] Set executable mode (0755) on ${cloudflaredPath}`);
  } else {
    console.warn(`[afterPack] Warning: Linux cloudflared binary not found at ${cloudflaredPath}`);
  }
};
