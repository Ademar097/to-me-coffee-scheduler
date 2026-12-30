#!/usr/bin/env bash
set -euo pipefail

# 在 Linux / WSL Ubuntu 環境一鍵建置 To me coffee .AppImage 與 .deb 安裝檔
# 使用獨立暫存目錄 /tmp/tome-linux-build 進行 npm 安裝與封裝，完全不影響 Windows 端 node_modules 與店家 tome.db

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
BUILD_DIR="/tmp/tome-linux-build"

# 避免 WSL 環境誤抓到 Windows 磁碟下的 node/npm (/mnt/c/Program Files/nodejs)
export PATH="/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"

echo "============================================================"
echo "  To me coffee 餐飲排班系統 — Linux (.AppImage / .deb) 打包腳本"
echo "============================================================"
echo "來源專案目錄: ${PROJECT_DIR}"
echo "Linux 建置工作區: ${BUILD_DIR}"

if ! command -v node >/dev/null 2>&1 || ! command -v npm >/dev/null 2>&1; then
  echo "❌ 尚未在 Linux/WSL 中安裝 Linux 原生 Node.js / npm (建議 Node 22+)。"
  echo "Ubuntu 請執行: sudo apt-get update && sudo apt-get install -y nodejs npm"
  exit 1
fi

if [ "$(node -p "process.platform")" != "linux" ]; then
  echo "❌ 目前抓到的 Node 並非 Linux 原生執行檔，請確認已安裝 Linux 版 nodejs / npm。"
  exit 1
fi

NODE_MAJOR="$(node -p "parseInt(process.versions.node.split('.')[0], 10)")"
echo "✅ Linux Node.js: $(node -v), npm: $(npm -v)"
if [ "${NODE_MAJOR}" -lt 22 ]; then
  echo "⚠️ 建議使用 Node.js >= 22（目前為 v$(node -v)），確保與 better-sqlite3@13 相容。"
fi

if [ ! -f "${PROJECT_DIR}/bin/cloudflared" ]; then
  echo "❌ 找不到 ${PROJECT_DIR}/bin/cloudflared，請先確認 Linux 版 cloudflared 已下載至 bin/cloudflared。"
  exit 1
fi

rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}"

echo "📦 [1/4] 複製乾淨原始碼至 Linux 檔案系統（排除 Windows node_modules、本地 DB 與機密檔案）..."
tar -C "${PROJECT_DIR}" \
  --exclude="node_modules" \
  --exclude="backend/node_modules" \
  --exclude="backend/data*.json" \
  --exclude="backend/tome.db*" \
  --exclude="backend/chat_history" \
  --exclude="qwen-local" \
  --exclude="dist" \
  --exclude="bin/cloudflared.exe" \
  -cf - . | tar -C "${BUILD_DIR}" -xf -

cd "${BUILD_DIR}"
chmod +x "${BUILD_DIR}/bin/cloudflared"

echo "📥 [2/4] 安裝 Linux x64 相依套件（Electron、electron-builder 與 N-API 預編譯原生模組）..."
npm install --no-audit --no-fund
# better-sqlite3@13 與 @napi-rs/canvas 皆內建 N-API 預編譯二進位檔，加上 --ignore-scripts 避免舊版 npm 誤觸發 node-gyp 編譯
npm --prefix backend install --omit=dev --ignore-scripts --no-audit --no-fund

# 若 Windows 產生的 package-lock.json 未收錄 Linux native optional dependency，重新解析安裝
if [ ! -d "backend/node_modules/@napi-rs/canvas-linux-x64-gnu" ]; then
  echo "⚙️ 重新解析 backend Linux 原生 @napi-rs/canvas 相依套件..."
  rm -rf backend/node_modules backend/package-lock.json
  npm --prefix backend install --omit=dev --ignore-scripts --no-audit --no-fund
fi

echo "🔍 驗證 Linux 原生模組預編譯檔..."
ls -lh backend/node_modules/better-sqlite3/prebuilds/linux-x64.node
ls -d backend/node_modules/@napi-rs/canvas-linux-x64-gnu

echo "🔨 [3/4] 開始打包 Linux AppImage 與 deb..."
npx electron-builder --linux AppImage deb

echo "🚚 [4/4] 將建置完成的 Linux 安裝檔匯出回 ${PROJECT_DIR}/dist ..."
mkdir -p "${PROJECT_DIR}/dist"
find "${BUILD_DIR}/dist" -maxdepth 1 -type f \( -name "*.AppImage" -o -name "*.deb" \) -exec cp -vf {} "${PROJECT_DIR}/dist/" \;

echo ""
echo "✅ Linux 打包完成！輸出檔案位於 ${PROJECT_DIR}/dist："
ls -lh "${PROJECT_DIR}/dist" | grep -E "\.(AppImage|deb)$" || true
