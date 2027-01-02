# To me coffee 智慧餐飲排班系統（桌面版 × Web × LINE Bot）

專為獨立咖啡廳與中小型餐飲門市打造的**本地優先（Local-First）智慧排班系統**。整合 Electron 桌面應用、SQLite 本地持久化、FullCalendar 多視圖排班、本地 Qwen2.5／外部 AI 自然語言報班解析、LINE Bot 雙向綁定、Cloudflare Tunnel 一鍵外網穿透、細項權限控管（RBAC）與企業級資安防護。

---

## 核心亮點

- **完整餐飲排班工作流**
  - 主管專屬「週表總覽（一人一列 × 七日）」與月／日／清單多視圖動態排班。
  - **純 24 小時制日期與起迄時間選擇器**（支援跨日班次、快捷時長 `+4h/+5h/+6h/+8h`）與**可原地編輯／排序之快捷班別範本**。
  - 班次重疊防呆、可上班時間一鍵轉正班、復原操作、包場註記與 **SSE 即時雙向同步**。
  - **兩頭班**：同一天可以排兩段。週表上有班的格子按「＋」（手機點日期，再按名單上的「＋ 加一段」）。
  - 員工登記「確定上班」（藍色）但還沒排成班次的時段，也會計入時數、人力、薪資與匯出的班表；跟班次重疊的不重複算。
- **員工申請與缺人預警**
  - 支援**請假／找人代班（需同仁先同意再送主管審核）／改時間**完整審核流程。
  - 可依每週各時段自訂人力目標，自動計算並標示**週缺人警告**。
- **預估薪資試算表**
  - 正職（月薪／依比例計算）與 PT（時薪）分開統計，支援個別薪資覆蓋與**台灣法定最低工資檢核提醒**。
- **LINE 週班表匯出與雲端唯讀分享**
  - 一鍵匯出高對比週班表 **PNG 圖片** 與 **LINE 群組純文字**。
  - 支援發布班表快照至本機發布庫／Webhook／雲端，並產生 **14 天效期 HMAC 簽章唯讀分享連結**。
- **AI 語意報班 × LINE Bot 整合**
  - 內建規則混合解析引擎，並可無縫串接**本地 Qwen2.5（零雲端訂閱費）**、Ollama、Gemini 或 OpenAI 相容模型，將口語訊息解析為結構化班次並經確認後寫入。
  - 聽得懂兩頭班：「1/5 兩頭班 10:30-14:30 17:00-21:00」；只說「兩頭班」會問兩段時間，同一天分兩句報會問是兩段都要，還是只要後面那段。
  - 支援**一次性綁定碼**綁定員工 LINE 帳號，並強制驗證 LINE 官方 `X-Line-Signature`（HMAC-SHA256）。
- **內建 Cloudflare Tunnel 外網控制台**
  - 免設定路由器或固定 IP，一鍵啟動外網 HTTPS 穿透並自動產生員工掃碼 **QR Code**，可選擇自動同步更新 LINE Webhook Endpoint。

---

## 角色與細項權限控管（RBAC）

系統區分 **系統管理員（`admin`）**、**主管（`manager`）** 與 **一般員工（`employee`）** 三層角色，並由後端 Middleware 與前端介面雙重強制執行：

- **`admin`（系統管理員）**：固定擁有全部 8 項權限，獨佔「新增／編輯／刪除主管與管理員」、「修改角色」、「設定主管細項權限」、「本機模型安裝器」與「自訂本機模型目錄」，並內建防呆禁止刪除自己或降級最後一位管理員。
- **`manager`（主管）**：可由 Admin 於新增／編輯帳號時**逐項自由勾選 8 項細項權限**（改動後重整自動同步生效），且即使開啟員工管理權限，也僅能異動一般員工帳號，無法越權提權：

| 權限鍵值 | 功能名稱 | 預設值（主管） | 涵蓋範圍 |
|---|---|---|---|
| `manageShifts` | 📅 排班與班次調整 | 開啟 | 新增／編輯／刪除班次、包場與轉換可上班時間 |
| `approveRequests` | ✅ 審核請假與代班 | 開啟 | 核准或駁回請假、代班與調時申請 |
| `manageDemands` | 🎯 人力需求目標 | 開啟 | 設定各時段目標人數與週缺人警告 |
| `viewPayroll` | 💰 預估薪資試算 | 開啟 | 檢視薪資試算表與調整門市預設薪資 |
| `manageEmployees` | 👥 員工名單管理 | 開啟 | 新增／編輯／排序／刪除一般員工帳號 |
| `exportRoster` | 📋 匯出與發布班表 | 開啟 | 匯出 LINE 圖片／文字與發布班表快照 |
| `manageTunnel` | 🌐 外網連線控制 | 關閉 | 啟動／停止 Cloudflare Tunnel 與網址通知 |
| `manageSystem` | ⚙️ 系統與 AI 設定 | 關閉 | 調整 AI 模型、LINE Bot 金鑰與外部 Webhook |

---

## 資安防護設計

- **身分驗證與密碼儲存**：密碼採 `scrypt` 隨機鹽值雜湊與常數時間比對；Token 採 **HMAC-SHA256 簽章（`tome_v1.`）**，登出即寫入具過期時間（TTL）之註銷清冊防止憑證重放。
- **反暴力破解與防 IP 偽造**：僅於 loopback 經由具 `CF-Ray` 的 Cloudflare Tunnel 轉發時採信 `CF-Connecting-IP`；登入限流同時鎖定「來源 IP」與「目標帳號」雙維度。
- **敏感金鑰靜態加密**：LINE Channel Token／Secret 與 AI API Key 以 **AES-256-GCM** 加密儲存於 SQLite，不明文落地。
- **嚴格白名單與防注入**：
  - 靜態檔案採嚴格白名單路由（不暴露後端程式與設定檔）。
  - CORS 僅允許本機、區網介面與目前啟用中之 Tunnel 網域，拒絕惡意跨站來源；`isLocalRequest` 同步阻擋跨站來源以預設密碼登入。
  - Electron 外開連結採協定白名單（僅放行 `http:` / `https:`）；所有出站 Webhook／AI 網址均經 **SSRF 驗證與 DNS Pinning**（阻擋私網與雲端 Metadata）。
  - `ai_local_dir` 與本機模型安裝器限本機 `admin` 並禁止 UNC 網路路徑，防止遠端 RCE。
  - 前端外部 CDN 腳本全數鎖定 **SHA-384 SRI**，全站套用 CSP（含 `frame-ancestors 'self'`、`object-src 'none'`、`form-action 'self'`），SSE 即時連線限制單一 IP 併發上限，唯讀班表採 HMAC 簽章連結存取。

---

## 系統架構與目錄結構

| 層級 | 技術棧 |
|---|---|
| 桌面應用 | Electron `45` + `electron-builder`（Windows NSIS／Portable、Linux AppImage／deb） |
| 前端介面 | 原生 HTML5 / CSS3 / Vanilla JS、FullCalendar `6.1.10`、`html2canvas` |
| 後端服務 | Node.js、Express `4`、`better-sqlite3`、`@napi-rs/canvas`、`qrcode` |
| 外網與 AI | Cloudflare Tunnel（`cloudflared`）、本地 Qwen2.5（llama.cpp）／Ollama／Gemini／OpenAI 相容 API、LINE Messaging API |

```text
.
├── index.html                  # 主應用介面、排班日曆、權限管理與各功能彈窗
├── app.js                      # 人力需求、薪資試算、外網控制台、AI 狀態與即時同步 (SSE)
├── styles.css                  # 深淺色主題、響應式佈局、24h 時間選擇器與權限面板樣式
├── electron/
│   ├── main.js                 # Electron 主程序（自動啟停後端、系統匣、安全外開連結）
│   ├── preload.js              # 隔離預載腳本
│   └── launch.js               # 開發啟動輔助腳本
├── backend/
│   ├── server.js               # Express REST API、RBAC、資安中介層、Webhook 與 SSE
│   ├── db.js                   # SQLite Schema、交易寫入、發布紀錄與每日自動備份
│   ├── shiftParser.js          # 自然語言口語報班解析器
│   ├── shiftRules.js           # 班次衝突檢核與請假／代班／調時狀態機
│   ├── aiEngine.js             # 本地 Qwen2.5 與外部 AI 推論統一介面
│   ├── localModelInstaller.js  # 本地 GGUF 模型下載與安裝管理
│   ├── tunnelManager.js        # Cloudflare Tunnel 子程序控制與自動接管
│   ├── rosterImage.js          # 伺服器端高對比週班表 PNG 繪製
│   └── lineBinding.js          # 一次性 LINE 綁定碼產生與驗證
├── scripts/                    # 打包輔助腳本（Windows / Linux）
├── build/                      # 桌面版應用程式圖示
└── bin/                        # 放置 cloudflared 執行檔之目錄（打包用）
```

---

## 快速開始

### 環境需求
- Node.js `18+`（建議 Node.js `20+`）
- （選填）如需內建外網穿透，請下載 `cloudflared` 放入 `bin/`（詳見 [bin/README.md](bin/README.md)）

### 安裝依賴
```bash
# 1. 安裝桌面端依賴
npm install

# 2. 安裝後端依賴
cd backend
npm install
cd ..
```

### 啟動方式
- **啟動 Electron 桌面版**：
  ```bash
  npm start
  ```
- **僅啟動 Web 後端開發模式**（預設監聽 `http://localhost:3000`）：
  ```bash
  cd backend
  npm start
  ```

> **首次登入說明**：系統首次啟動會自動建立預設管理員帳號 `Admin` / 密碼 `Admin`。基於資安規範，預設密碼**僅允許於安裝系統的本機電腦登入**，且登入後會強制要求立即變更為至少 8 碼的新密碼。

### 打包桌面安裝檔
```bash
# Windows（產出 NSIS 安裝檔與 Portable 免安裝版於 dist/）
npm run dist:win

# Linux（產出 AppImage 與 deb 於 dist/）
npm run dist:linux
```
Windows 開發環境亦可直接雙擊根目錄的 `重新打包並安裝.bat` 一鍵建置並安裝。
