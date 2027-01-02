# To me coffee 智慧餐飲排班系統（桌面版 × Web × LINE Bot）

> 專為獨立咖啡廳與中小型餐飲門市打造的**本地優先（Local-First）智慧排班系統**。整合 Electron 桌面應用、SQLite 本地持久化、FullCalendar 多視圖響應式排班、本地 Qwen2.5／外部 AI 自然語言報班、LINE Bot 雙向綁定、Cloudflare Tunnel 外網穿透、Admin 8 項細項權限控管（RBAC）與全棧資安防護。

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?logo=node.js&logoColor=white)](#環境需求)
[![Electron](https://img.shields.io/badge/Electron-45.3-47848F?logo=electron&logoColor=white)](#技術架構與目錄結構)
[![SQLite](https://img.shields.io/badge/SQLite-WAL%20Mode-003B57?logo=sqlite&logoColor=white)](#系統拓撲圖)
[![Dependabot](https://img.shields.io/badge/Dependabot%20Alerts-0-brightgreen?logo=dependabot&logoColor=white)](#資安與合規防護設計)

## 目錄

1. [核心功能亮點](#核心功能亮點)
2. [系統拓撲圖](#系統拓撲圖)
3. [技術架構與目錄結構](#技術架構與目錄結構)
4. [角色與細項權限控管（RBAC）](#角色與細項權限控管rbac)
5. [資安與合規防護設計](#資安與合規防護設計)
6. [完整部署流程與部署指令](#完整部署流程與部署指令)
7. [核心 API 端點總覽](#核心-api-端點總覽)
8. [常見排錯 FAQ](#常見排錯-faq)

---

## 核心功能亮點

- **全響應式多視圖排班（桌機＋手機＋原生桌面端）**
  - 主管專屬「週表總覽（一人一列 × 七日）」與月／日／清單多視圖動態切換；手機端自動轉為觸控友善週表與滑動選單。
  - **純 24 小時制日期與起迄時間選擇器**（支援跨日班次、快捷時長 `+4h/+5h/+6h/+8h`）與**可原地編輯／上下排序之快捷班別範本**。
  - **兩頭班完整支援**：同一天可排多段不重疊班次（週表格子點「＋」，手機點日期後點「＋ 加一段」），工時、人力、預估薪資與匯出班表皆精準累加。
  - 班次重疊防呆、可上班時間一鍵轉正班、復原操作、包場註記，以及 **SSE（Server-Sent Events）即時雙向同步**（新增員工或調班後全裝置免重整同步）。
- **員工申請流程與缺人預警**
  - 支援**請假／找人代班（需同仁先同意再送主管審核）／改時間**狀態機審核流程。
  - 可依每週各時段自訂人力目標，自動計算並標示**週缺人警告**。
- **預估薪資試算表（含法規檢核）**
  - 正職（月薪／依比例計算）與 PT（時薪）分開統計，支援個別員工薪資覆蓋，並內建**台灣法定最低工資自動檢核提醒**。
- **LINE 週班表匯出與唯讀簽章分享**
  - 一鍵匯出高對比週班表 **PNG 圖片** 與 **LINE 群組純文字**。
  - 支援發布班表快照至本機發布庫／Make.com Webhook／雲端同步端點，並產生 **14 天效期 HMAC 簽章唯讀分享連結**。
- **AI 自然語言報班 × LINE Bot 整合**
  - 內建規則混合解析引擎，並可彈性切換**本地 Qwen2.5（零雲端訂閱費）**、Ollama、Google Gemini 或 OpenAI 相容模型，將口語訊息解析為結構化班次並經二次確認後寫入。
  - 支援口語兩頭班解析（例：`1/5 兩頭班 10:30-14:30 17:00-21:00`）與跨年日期防呆；採**一次性綁定碼**完成 LINE 身分驗證。
- **內建 Cloudflare Tunnel 外網控制台**
  - 免設定路由器或固定 IP，一鍵啟動外網 HTTPS 穿透、自動產生員工掃碼 **QR Code**，內建 **Cloudflare DNS 全球生效偵測**（未生效前顯示黃燈提醒、生效後自動轉綠燈並同步 LINE Webhook），並支援進階 **Cloudflare Named Tunnel（固定網域）**。

---

## 系統拓撲圖

```mermaid
flowchart LR
  subgraph Clients["使用者端（響應式 Web 與原生桌面端）"]
    Desktop["Electron 桌面端 (店長/本機主控台)"]
    Phone["員工/主管手機瀏覽器 (掃碼登入/畫休/查班)"]
    LineApp["LINE App (口語報班/綁定/通知)"]
  end

  subgraph Edge["外網安全接入層"]
    CFEdge["Cloudflare Edge Network (HTTPS TLS)"]
    CFTunnel["cloudflared 本地加密通道 (Quick Tunnel / Named Tunnel)"]
    LineAPI["LINE Messaging API (HMAC-SHA256 簽章)"]
  end

  subgraph Core["本地核心伺服器 (Node.js + Express :3000)"]
    SecLayer["資安中介層 (嚴格 CORS / CSP / 靜態白名單 / 雙桶限流 / SSRF DNS Pinning)"]
    RBAC["RBAC 權限引擎 (Admin 8 項細項權限驗證 + HMAC Token)"]
    BizAPI["排班/申請/薪資/匯出 REST API + SSE 即時推播"]
    Parser["自然語言排班引擎 (shiftParser + shiftRules + aiEngine)"]
  end

  subgraph DataAndAI["本地持久化與 AI / 外部整合"]
    SQLite["SQLite WAL 資料庫 (tome.db + AES-256-GCM 加密金鑰 + 每日自動備份)"]
    LocalAI["本地 Qwen2.5 llama-server / Ollama (127.0.0.1)"]
    CloudAI["選配雲端 AI (Gemini / OpenAI) 與 Make Webhook"]
  end

  Desktop -->|"http://127.0.0.1:3000"| SecLayer
  Phone -->|"HTTPS 公開網址"| CFEdge
  LineApp -->|"Webhook 事件"| LineAPI
  LineAPI -->|"X-Line-Signature"| CFEdge
  CFEdge <-->|"HTTP/2 出站加密通道"| CFTunnel
  CFTunnel -->|"http://127.0.0.1:3000"| SecLayer

  SecLayer --> RBAC
  RBAC --> BizAPI
  BizAPI <--> Parser
  BizAPI <--> SQLite
  Parser <--> LocalAI
  Parser -.->|"SSRF 白名單驗證"| CloudAI
  BizAPI -.->|"14 天簽章班表連結 / Webhook"| CloudAI
```

---

## 技術架構與目錄結構

| 層級 | 技術棧與關鍵套件 |
|---|---|
| 桌面應用殼層 | Electron `45.3` + `electron-builder` `26.18`（Windows NSIS／Portable、Linux AppImage／deb） |
| 前端響應式介面 | 原生 HTML5 / CSS3 / Vanilla JS、FullCalendar `6.1.10`、`html2canvas`（CDN 全數鎖定 SHA-384 SRI） |
| 後端服務層 | Node.js `18+`、Express `4.22`、`better-sqlite3`（WAL 模式）、`@napi-rs/canvas`、`qrcode` |
| 外網穿透與通訊 | Cloudflare Tunnel（`cloudflared`，支援 Quick Tunnel 與 Named Tunnel）、SSE 即時同步、LINE Messaging API |
| AI 解析引擎 | 自研規則解析器（`shiftParser.js`）＋ 本地 Qwen2.5（llama.cpp）／Ollama／Gemini／OpenAI 相容介面 |

```text
.
├── index.html                  # 主應用介面、響應式排班日曆、權限管理與各功能彈窗
├── app.js                      # 人力需求、薪資試算、外網控制台、AI 狀態與即時同步 (SSE)
├── styles.css                  # 深淺色主題、響應式佈局、24h 時間選擇器與權限面板樣式
├── electron/
│   ├── main.js                 # Electron 主程序（自動啟停後端、系統匣、安全外開連結白名單）
│   ├── preload.js              # Context-Isolated 預載腳本
│   └── launch.js               # 開發模式啟動輔助腳本
├── backend/
│   ├── server.js               # Express REST API、RBAC、資安中介層、Webhook 與 SSE
│   ├── db.js                   # SQLite Schema、交易寫入、發布紀錄與每日自動備份
│   ├── shiftParser.js          # 自然語言口語報班與兩頭班解析器
│   ├── shiftRules.js           # 班次衝突檢核與請假／代班／調時狀態機
│   ├── aiEngine.js             # 本地 Qwen2.5 與外部 AI 推論統一介面
│   ├── localModelInstaller.js  # 本地 GGUF 模型下載與安裝管理（限本機 Admin）
│   ├── tunnelManager.js        # Cloudflare Tunnel 子程序控制、DNS 生效偵測與 Named Tunnel 支援
│   ├── rosterImage.js          # 伺服器端高對比週班表 PNG 繪製
│   └── lineBinding.js          # 一次性 LINE 綁定碼產生與驗證
├── docs/
│   └── 專案說明書.md            # 完整期末專案說明書（部署流程、拓撲圖、合規與排錯）
├── scripts/                    # 跨平台打包輔助腳本（Windows / Linux）
├── build/                      # 桌面版應用程式圖示
└── bin/                        # 放置 cloudflared 執行檔之目錄（打包用，見 bin/README.md）
```

---

## 角色與細項權限控管（RBAC）

系統區分 **系統管理員（`admin`）**、**主管（`manager`）** 與 **一般員工（`employee`）** 三層角色，並由後端 API Middleware 與前端介面雙重強制驗證：

- **`admin`（系統管理員）**：固定擁有全部 8 項權限，獨佔「新增／編輯／刪除主管與管理員」、「修改角色」、「設定主管細項權限」、「本機模型安裝器」與「自訂本機模型目錄」，並內建防呆禁止刪除自己或降級最後一位管理員。
- **`manager`（主管）**：可由 Admin 於新增／編輯帳號時**逐項自由勾選 8 項細項權限**（改動後重整透過 `/api/me` 自動同步生效）；即使開啟員工名單管理，也僅能管理一般員工帳號，無法對管理員／主管異動或提權。

| 權限鍵值 | 功能名稱 | 主管預設值 | 涵蓋範圍 |
|---|---|---|---|
| `manageShifts` | 📅 排班與班次調整 | 開啟 | 新增／編輯／刪除班次、兩頭班、包場與轉換可上班時間 |
| `approveRequests` | ✅ 審核請假與代班 | 開啟 | 核准或駁回請假、代班與調時申請 |
| `manageDemands` | 🎯 人力需求目標 | 開啟 | 設定各時段目標人數與週缺人警告 |
| `viewPayroll` | 💰 預估薪資試算 | 開啟 | 檢視薪資試算表與調整門市預設薪資 |
| `manageEmployees` | 👥 員工名單管理 | 開啟 | 新增／編輯／排序／刪除一般員工帳號 |
| `exportRoster` | 📋 匯出與發布班表 | 開啟 | 匯出 LINE 圖片／文字與發布班表快照 |
| `manageTunnel` | 🌐 外網連線控制 | 關閉 | 啟動／停止 Cloudflare Tunnel 與網址通知 |
| `manageSystem` | ⚙️ 系統與 AI 設定 | 關閉 | 調整 AI 模型、LINE Bot 金鑰、Named Tunnel 與外部 Webhook |

---

## 資安與合規防護設計

| 防護面向 | 實作機制 |
|---|---|
| **身分驗證與密碼雜湊** | `scrypt` 隨機鹽值雜湊 + `crypto.timingSafeEqual` 常數時間比對；HMAC-SHA256 簽章憑證（`tome_v1.`）；登出寫入具 TTL 之註銷清冊防止重放。 |
| **防暴力破解與反 IP 偽造** | 僅在 loopback 經由具 `CF-Ray` 的 Cloudflare Tunnel 轉發時採信 `CF-Connecting-IP`；登入失敗採 **IP + 帳號雙桶限流鎖定**。 |
| **敏感資料靜態加密** | LINE Channel Token／Secret、AI API Key、Cloudflare Named Tunnel Token 均以 **AES-256-GCM** 加密存入 SQLite，API 永不回傳明文，子程序 Token 僅透過環境變數傳遞並於日誌自動遮罩。 |
| **網路與邊界防護** | 嚴格靜態檔案白名單；嚴格 CORS 白名單（僅允許本機、區網、啟用中之 Tunnel 網域與經 Cloudflare 轉發的同源請求）；跨站阻擋預設密碼登入；出站 Webhook／AI URL 全經 **SSRF 檢核與 DNS Pinning**；Electron 外開連結限定 `http:` / `https:`；`ai_local_dir` 與本機模型安裝器限本機 Admin 並禁止 UNC 路徑。 |
| **前端供應鏈與資源保護** | 外部 CDN 腳本全數鎖定 **SHA-384 SRI**；全站套用 CSP（`frame-ancestors 'self'; object-src 'none'; base-uri 'self'; form-action 'self'`）；SSE 限制單 IP 最多 6 條併發連線；唯讀班表採 14 天效期 HMAC 簽章連結。 |
| **相依套件與法規合規** | 根目錄與 `backend/` 皆通過 `npm audit` **0 弱點**、GitHub Dependabot **0 警示**；內建台灣法定最低工資檢核；資料預設儲存於門市本機（Local-First），落實個資最小化與每日自動備份。 |

---

## 完整部署流程與部署指令

### 步驟 1：環境需求
- **Node.js**：`18.x` 或 `20.x` LTS 以上（內建 `crypto.randomUUID()`）
- **作業系統**：Windows 10/11（x64）或 Linux（Ubuntu/Debian x64）
- **外網工具（選配）**：如需啟用外網公開網址，請至 [Cloudflare `cloudflared` Releases](https://github.com/cloudflare/cloudflared/releases) 下載對應平台執行檔放至 `bin/cloudflared.exe`（Windows）或 `bin/cloudflared`（Linux）。

### 步驟 2：取得程式碼與安裝依賴
```bash
# 1. 下載專案
git clone https://github.com/Ademar097/to-me-coffee-scheduler.git
cd to-me-coffee-scheduler

# 2. 安裝桌面端與打包工具依賴
npm install

# 3. 安裝後端執行期依賴（Express、better-sqlite3、@napi-rs/canvas 等）
cd backend
npm install
cd ..

# 4. 驗證原生 SQLite 模組與套件安全狀態
npm run verify:native
npm audit
npm --prefix backend audit
```

### 步驟 3：啟動系統（擇一）
```bash
# 方式 A：啟動完整 Electron 桌面應用程式（自動於背景啟動後端，預設 Port 3000）
npm start

# 方式 B：僅啟動 Web / API 後端伺服器（適合伺服器或純瀏覽器測試）
cd backend
npm start
# 啟動後開啟 http://localhost:3000
```

> **首次登入與初始化**：系統首次啟動會自動建立 SQLite 資料庫與預設管理員帳號 `Admin` / 密碼 `Admin`。基於資安規範，預設密碼**僅允許於安裝系統的本機電腦登入**，登入後會強制變更為至少 8 碼的強密碼。

### 步驟 4：對外公開網址部署（Cloudflare Tunnel）

系統內建兩種外網公開模式，免設定路由器 Port Forwarding、免申請固定 IP：

- **模式 A｜快速臨時公開（Quick Tunnel，免 Cloudflare 帳號，適合 Demo／短期展示）**
  1. 以 Admin 登入後，點擊上方 **「🌐 外網未開」**（或左側選單「外網與設定」）→ 點擊 **「🚀 一鍵開啟外網連線」**。
  2. 等待狀態由 **「🟡 通道已建立，正在等待 Cloudflare DNS 生效中…」** 自動轉為 **「🟢 外網穿透已連線（DNS 已生效）」**。
  3. 即可直接分享該 `https://*.trycloudflare.com` 公開網址或下載員工掃碼 QR Code；評分或展示結束後點擊 **「🛑 關閉外網連線」** 即可下線。
- **模式 B｜正式營運固定網域（Named Tunnel，零 DNS 延遲、網址永久固定）**
  1. 至 [Cloudflare Zero Trust](https://one.dash.cloudflare.com/) → **Networks → Tunnels** 建立 Tunnel，新增 Public Hostname 指向 `http://127.0.0.1:3000` 並複製 Tunnel Token。
  2. 於系統內進入 **外網連線控制台 → ⚙️ 系統設定**，在「Cloudflare Named Tunnel 固定網域」填入公開網域與 Token（系統自動以 AES-256-GCM 加密儲存）並儲存。
  3. 回到外網頁籤點擊啟動，即以固定 HTTPS 網址上線（可同步勾選「開啟軟體時自動背景開啟外網」）。

### 步驟 5：打包可安裝桌面檔（選配）
```bash
# Windows（產出 dist/ToMeCoffee-Setup-1.0.0.exe 與 Portable 免安裝版）
npm run dist:win

# 僅打包 Windows NSIS 安裝檔
npm run dist:win-nsis

# Linux（產出 AppImage 與 deb）
npm run dist:linux
```
Windows 開發環境亦可直接雙擊根目錄的 `重新打包並安裝.bat`，自動保留舊版備份、建置新版並開啟安裝精靈。

---

## 核心 API 端點總覽

所有受保護端點均需於 Header 攜帶 `Authorization: Bearer <tome_v1_token>`：

| 分類 | 端點 | 權限需求 | 說明 |
|---|---|---|---|
| 認證 | `POST /api/login`、`POST /api/me/password`、`POST /api/logout`、`GET /api/me` | 公開 / 已登入 | 登入換發 HMAC Token、修改密碼、註銷憑證與同步最新權限 |
| 員工 | `GET /api/users`、`POST/PUT/DELETE /api/users/:id`、`POST /api/users/reorder` | `manageEmployees`（管理員／主管限 `admin`） | 員工名單、薪資、LINE 綁定與主管細項權限管理 |
| 排班 | `GET/POST/PUT/DELETE /api/shifts`、`GET/POST/PUT/DELETE /api/availabilities` | `manageShifts` / 員工本人 | 班次、兩頭班、可上班時間轉換與衝突檢核 |
| 申請 | `GET/POST /api/requests`、`POST /api/requests/:id/(respond\|approve\|reject\|cancel)` | 員工本人 / `approveRequests` | 請假、代班（同仁先同意）與改時間審核 |
| 營運 | `GET/POST /api/shift-demands`、`GET/POST /api/payroll-config` | `manageDemands` / `viewPayroll` | 缺人目標設定與預估薪資試算設定 |
| 班表發布 | `POST /api/roster/publish-cloud`、`GET /api/public/published-roster` | `exportRoster` / 14 天 HMAC 簽章 | 發布班表快照與唯讀班表分享頁 |
| 外網與系統 | `GET/POST /api/tunnel/(status\|start\|stop\|notify)`、`GET/POST /api/system-settings` | `manageTunnel` / `manageSystem` | 外網通道控制、QR Code、LINE Bot／AI／Named Tunnel 設定 |
| 即時同步 | `GET /api/sync/stream`、`POST /api/webhook/line-ai` | 已登入（單 IP 上限 6 條） / LINE 簽章 | SSE 即時畫面同步與 LINE AI 小幫手 Webhook |

---

## 常見排錯 FAQ

### Q1：外網顯示已開啟，但手機打開 `trycloudflare.com` 卻出現「找不到網站（NXDOMAIN）」？
- **原因**：免費 Cloudflare Quick Tunnel 偶爾會有 1～4 分鐘的 DNS 發布延遲；若在生效前先用手機開啟過，手機或電信商可能會短暫快取「找不到網站」。
- **解法**：
  1. 在「外網連線控制台」等待狀態從 **🟡 DNS 生效中...** 自動轉成 **🟢 外網穿透已連線（DNS 已生效）** 後再掃碼。
  2. 若手機已快取舊結果，請開關一次**飛航模式**或改用無痕視窗重整。
  3. 若超過 6 分鐘仍顯示 DNS 延遲，點擊 **「🔄 換新網址」** 重取，或改用設定中的 **Cloudflare Named Tunnel 固定網域** 徹底根治。

### Q2：用外網連結無法以預設帳密 `Admin / Admin` 登入？
- **原因**：這是刻意的資安防呆設計。未改過的預設密碼僅允許在安裝排班系統的**本機電腦**登入，防止剛裝好就被外網掃描入侵。
- **解法**：請先在本機電腦開啟 `http://localhost:3000`（或桌面程式）登入 `Admin` 並完成強制改密碼，之後就能從任意外網裝置安全登入。

### Q3：遇到 `403 Forbidden: 拒絕未授權的跨站來源請求`？
- **原因**：系統啟用嚴格 CORS 白名單，僅放行本機、區網與目前啟用中的 Cloudflare Tunnel 網域。
- **解法**：請確認是透過外網控制台顯示的最新 HTTPS 網址開啟；若使用自訂固定網域，請確認已在 **⚙️ 系統設定** 填妥 `cf_tunnel_hostname`。

### Q4：主管登入後看不到「預估薪資表」、「外網與設定」或「員工名單管理」？
- **原因**：系統採 Admin 細項權限控制（`manager` 預設關閉「外網連線控制」與「系統與 AI 設定」，其餘項目也可由 Admin 自由調整）。
- **解法**：請使用 `admin` 帳號進入 **員工帳號與名單管理 → 點擊該主管的「編輯／權限」** 勾選所需權限並儲存；主管端重新整理頁面即自動生效。

### Q5：LINE 小幫手沒有回應訊息？
- **排查步驟**：
  1. 確認已在 **⚙️ 系統設定** 同時填妥 **LINE Channel Access Token** 與 **Channel Secret**（未填 Secret 時基於安全會強制停用 Webhook 回應）。
  2. 確認外網連線已轉為 **🟢 DNS 已生效**，並點擊 **「🚀 立即發送最新連結至 LINE / Webhook」**，檢查 LINE Developers 後台的 Webhook URL 與「Use webhook」是否開啟。
  3. 確認員工已透過左側選單 **「📱 我的 LINE 綁定」** 取得一次性綁定碼並在 LINE 輸入完成綁定。

### Q6：啟動時報錯 `better-sqlite3` 原生模組載入失敗或 ABI 不符？
- **原因**：Node.js 與 Electron 的原生模組編譯版本（ABI）不同，或 `backend/node_modules` 未完整安裝。
- **解法**：
  ```bash
  cd backend
  npm install
  cd ..
  npm run verify:native
  ```
  並確認安裝 Electron 桌面版時使用的是 Node.js 18/20 LTS 與專案 `package.json` 對應的 `electron-builder` 流程。

### Q7：Port `3000` 被其他程式佔用怎麼辦？
- **解法**：桌面版 `electron/main.js` 會自動於 `3000–3014` 區間尋找可用連接埠並自動同步給內建 Cloudflare Tunnel；若為純後端開發模式，可透過環境變數指定連接埠：
  ```powershell
  $env:PORT = 3005; node backend/server.js
  ```

### Q8：重新整理或多人同時操作時，班表沒有更新或出現 `429 Too Many Requests`？
- **原因**：單一來源 IP 同時開啟超過 **6 個**即時同步（SSE）分頁會觸發防連線耗盡保護（`429`）；登入連續輸入錯誤 8 次也會觸發 5 分鐘防暴力破解鎖定。
- **解法**：關閉多餘重複分頁後重新整理即可恢復即時同步；若為密碼輸錯鎖定，請等待 5 分鐘後以正確密碼登入（或請 Admin 協助重設密碼）。
