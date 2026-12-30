// 重新打包 Windows 安裝檔，完成後直接打開安裝。
// 由專案資料夾的「重新打包並安裝.bat」執行。
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const readline = require('readline/promises');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const OLD_INSTALLERS = path.join(DIST, '舊版安裝檔');
const APP_PORTS = Array.from({ length: 15 }, (_, i) => 3000 + i); // 跟 electron/main.js 挑選連接埠的範圍一樣

function findInstallers() {
  if (!fs.existsSync(DIST)) return [];
  return fs.readdirSync(DIST).filter(name => /^ToMeCoffee-Setup-.+\.exe$/.test(name));
}

// 排班程式開著時，後端會回應 /api/ping
function isAppRunning() {
  const ping = async port => {
    const res = await fetch(`http://127.0.0.1:${port}/api/ping`, { signal: AbortSignal.timeout(1500) });
    const body = await res.json();
    if (body.ok !== true || !body.time) throw new Error('不是排班程式');
  };
  return Promise.any(APP_PORTS.map(ping)).then(() => true, () => false);
}

async function waitUntilAppClosed() {
  while (await isAppRunning()) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    await rl.question('排班程式還開著。請先關掉它，再按 Enter 繼續。');
    rl.close();
  }
}

// 先把上一版安裝檔移走：新版有問題時可以裝回去，打包失敗時也不會誤裝到舊版
function keepOldInstallers() {
  for (const name of findInstallers()) {
    const file = path.join(DIST, name);
    const day = fs.statSync(file).mtime.toLocaleDateString('sv-SE'); // 例：2026-12-29
    fs.mkdirSync(OLD_INSTALLERS, { recursive: true });
    fs.renameSync(file, path.join(OLD_INSTALLERS, `${path.parse(name).name}_${day}.exe`));
  }
}

function build() {
  const { status } = spawnSync('npm run dist:win', { cwd: ROOT, shell: true, stdio: 'inherit' });
  const [name] = findInstallers();
  if (status !== 0 || !name) {
    throw new Error('打包沒有成功，已經安裝的排班程式沒有變動。請把這個視窗的內容截圖傳給 Claude。');
  }
  return path.join(DIST, name);
}

// 跟按兩下安裝檔一樣
function openInstaller(file) {
  return new Promise((resolve, reject) => {
    const installer = spawn(file, { detached: true, stdio: 'ignore' });
    installer.once('spawn', () => {
      installer.unref();
      resolve();
    });
    installer.once('error', () => reject(new Error(`安裝檔已經做好，但沒辦法自動打開。請自己按兩下：${file}`)));
  });
}

async function main() {
  console.log('To me coffee 排班系統：重新打包並安裝\n');
  const required = [path.join(ROOT, 'node_modules', 'electron-builder'), path.join(ROOT, 'backend', 'node_modules')];
  if (!required.every(dir => fs.existsSync(dir))) {
    throw new Error('少了打包需要的套件。請在專案資料夾和 backend 資料夾各執行一次 npm install，再試一次。');
  }
  await waitUntilAppClosed();
  keepOldInstallers();
  console.log('開始打包，需要幾分鐘。請不要關掉這個視窗。\n');
  await openInstaller(build());
  console.log('\n完成！新版安裝程式已經打開，裝好後排班系統會自動啟動。這個視窗等一下會自己關閉。');
  setTimeout(() => {}, 8000); // 留幾秒讓人看得到結果
}

main().catch(err => {
  console.error(`\n沒有完成：${err.message}\n`);
  process.exitCode = 1; // .bat 會停住，讓人看得到原因
});
