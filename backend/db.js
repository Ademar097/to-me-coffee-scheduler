const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

/**
 * 決定使用者持久化資料目錄：
 * - Electron 打包執行時由 main.js 傳入 TOME_USER_DATA_DIR = app.getPath('userData')，確保軟體升級/重裝不丟失資料
 * - 本機開發或直接執行 node server.js 時預設使用 backend/ 目錄
 */
function resolveStoragePaths() {
  const userDataDir = path.resolve(
    process.env.TOME_USER_DATA_DIR ||
    process.env.ELECTRON_USER_DATA ||
    __dirname
  );
  try {
    fs.mkdirSync(userDataDir, { recursive: true });
  } catch (e) {}

  const chatHistoryDir = path.join(userDataDir, 'chat_history');
  try {
    fs.mkdirSync(chatHistoryDir, { recursive: true });
  } catch (e) {}

  const dbPath = path.join(userDataDir, 'tome.db');
  const legacyJsonInUserData = path.join(userDataDir, 'data.json');
  const legacyJsonInAppDir = path.join(__dirname, 'data.json');
  const legacyJsonPath = fs.existsSync(legacyJsonInUserData)
    ? legacyJsonInUserData
    : (fs.existsSync(legacyJsonInAppDir) ? legacyJsonInAppDir : legacyJsonInUserData);
  const backupJsonPath = path.join(userDataDir, 'data.pre_sqlite_backup.json');
  const backupDir = path.join(userDataDir, 'backups');

  return {
    userDataDir,
    chatHistoryDir,
    dbPath,
    legacyJsonPath,
    backupJsonPath,
    backupDir
  };
}

const STORAGE_PATHS = resolveStoragePaths();

function buildDatabaseError(action, cause) {
  const err = new Error(
    `${action}：${cause && cause.message ? cause.message : cause}\n` +
    `資料庫檔案沒有被更動。\n` +
    `位置：${STORAGE_PATHS.dbPath}\n` +
    `可用的備份在：${STORAGE_PATHS.backupDir}`
  );
  err.code = 'DATABASE_UNAVAILABLE';
  err.cause = cause;
  return err;
}

function openDatabase() {
  try {
    const conn = new Database(STORAGE_PATHS.dbPath);
    // 啟用 WAL 模式提高併發效能與斷電耐受度；關閉 FK 強制以兼容歷史班次/匿名紀錄
    conn.pragma('journal_mode = WAL');
    conn.pragma('synchronous = NORMAL');
    conn.pragma('foreign_keys = OFF');
    conn.exec(SCHEMA_SQL);
    return conn;
  } catch (e) {
    throw buildDatabaseError('無法開啟資料庫', e);
  }
}

// SQLite Schema（已存在的資料表不會被更動）
const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    email TEXT,
    password TEXT,
    name TEXT,
    role TEXT DEFAULT 'employee',
    job_type TEXT DEFAULT 'pt',
    show_in_roster INTEGER DEFAULT 1,
    sort_order INTEGER DEFAULT 999,
    monthly_salary REAL,
    hourly_rate REAL,
    line_alias TEXT DEFAULT '',
    line_user_id TEXT,
    extra_json TEXT DEFAULT '{}',
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS shifts (
    id TEXT PRIMARY KEY,
    employee_id TEXT,
    start TEXT,
    end TEXT,
    confirmed INTEGER DEFAULT 0,
    status TEXT DEFAULT 'scheduled',
    note TEXT DEFAULT '',
    extra_json TEXT DEFAULT '{}',
    created_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_shifts_start ON shifts(start);
  CREATE INDEX IF NOT EXISTS idx_shifts_emp ON shifts(employee_id);

  CREATE TABLE IF NOT EXISTS availabilities (
    id TEXT PRIMARY KEY,
    employee_id TEXT,
    start TEXT,
    end TEXT,
    confirmed INTEGER DEFAULT 0,
    extra_json TEXT DEFAULT '{}',
    created_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_avail_start ON availabilities(start);
  CREATE INDEX IF NOT EXISTS idx_avail_emp ON availabilities(employee_id);

  CREATE TABLE IF NOT EXISTS requests (
    id TEXT PRIMARY KEY,
    type TEXT,
    shift_id TEXT,
    from_employee TEXT,
    to_employee TEXT,
    reason TEXT DEFAULT '',
    status TEXT DEFAULT 'pending',
    manager_id TEXT,
    extra_json TEXT DEFAULT '{}',
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS system_settings (
    key TEXT PRIMARY KEY,
    value TEXT,
    updated_at TEXT
  );

  CREATE TABLE IF NOT EXISTS published_rosters (
    id TEXT PRIMARY KEY,
    scope TEXT,
    range_label TEXT,
    start_date TEXT,
    end_date TEXT,
    published_by TEXT,
    cloud_status TEXT,
    cloud_url TEXT,
    payload_json TEXT,
    created_at TEXT
  );

  CREATE TABLE IF NOT EXISTS app_kv (
    key TEXT PRIMARY KEY,
    value_json TEXT,
    updated_at TEXT
  );
`;

const db = openDatabase();

function safeJsonParse(str, fallback) {
  if (!str || typeof str !== 'string') return fallback;
  try { return JSON.parse(str); } catch (e) { return fallback; }
}

function splitExtraFields(obj, knownKeys) {
  const extra = {};
  for (const [k, v] of Object.entries(obj || {})) {
    if (!knownKeys.has(k) && v !== undefined) {
      extra[k] = v;
    }
  }
  return Object.keys(extra).length > 0 ? JSON.stringify(extra) : '{}';
}

const USER_KNOWN_KEYS = new Set([
  'id', 'email', 'password', 'name', 'role', 'jobType', 'showInRoster',
  'order', 'monthlySalary', 'hourlyRate', 'lineAlias', 'lineUserId', 'createdAt'
]);
const SHIFT_KNOWN_KEYS = new Set([
  'id', 'employeeId', 'start', 'end', 'confirmed', 'status', 'note', 'createdAt'
]);
const AVAIL_KNOWN_KEYS = new Set([
  'id', 'employeeId', 'start', 'end', 'confirmed', 'createdAt'
]);
const REQ_KNOWN_KEYS = new Set([
  'id', 'type', 'shiftId', 'fromEmployee', 'toEmployee', 'reason', 'status', 'managerId', 'createdAt'
]);

const KV_KEYS = [
  'venueRentals',
  'inventoryAlerts',
  'consultations',
  'lineConfig',
  'shiftDemands',
  'securityConfig',
  'revokedTokens',
  'payrollConfig',
  'lineBindings'
];

// Prepared Statements
const stmts = {
  selectUsers: db.prepare('SELECT * FROM users ORDER BY sort_order ASC, rowid ASC'),
  selectUserById: db.prepare('SELECT * FROM users WHERE id = ?'),
  selectShifts: db.prepare('SELECT * FROM shifts ORDER BY start ASC, rowid ASC'),
  selectAvails: db.prepare('SELECT * FROM availabilities ORDER BY start ASC, rowid ASC'),
  selectReqs: db.prepare('SELECT * FROM requests ORDER BY created_at DESC, rowid DESC'),
  selectSysSettings: db.prepare('SELECT key, value, updated_at FROM system_settings'),
  selectAllKv: db.prepare('SELECT key, value_json FROM app_kv'),
  getKv: db.prepare('SELECT value_json FROM app_kv WHERE key = ?'),
  upsertKv: db.prepare(`
    INSERT INTO app_kv (key, value_json, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
  `),
  upsertSysSetting: db.prepare(`
    INSERT INTO system_settings (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `),

  insertPublishedRoster: db.prepare(`
    INSERT INTO published_rosters (
      id, scope, range_label, start_date, end_date, published_by, cloud_status, cloud_url, payload_json, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `),
  selectPublishedRosters: db.prepare(`
    SELECT id, scope, range_label, start_date, end_date, published_by, cloud_status, cloud_url, payload_json, created_at
    FROM published_rosters ORDER BY created_at DESC LIMIT ?
  `),
  selectLatestPublishedRoster: db.prepare(`
    SELECT id, scope, range_label, start_date, end_date, published_by, cloud_status, cloud_url, payload_json, created_at
    FROM published_rosters ORDER BY created_at DESC LIMIT 1
  `)
};

// ---------------------------------------------------------------------------
// 資料表定義：畫面用的物件 ↔ 資料庫欄位
// ---------------------------------------------------------------------------
const TABLES = {
  users: {
    table: 'users',
    columns: [
      'email', 'password', 'name', 'role', 'job_type', 'show_in_roster', 'sort_order',
      'monthly_salary', 'hourly_rate', 'line_alias', 'line_user_id', 'extra_json', 'created_at'
    ],
    toRow: (u, nowIso) => ({
      email: (u.email === undefined || u.email === null) ? null : String(u.email),
      password: (u.password === undefined || u.password === null) ? null : String(u.password),
      name: (u.name === undefined || u.name === null) ? '' : String(u.name),
      role: u.role || 'employee',
      job_type: u.jobType || ((u.role === 'admin' || u.role === 'manager') ? 'fulltime' : 'pt'),
      show_in_roster: u.showInRoster === false ? 0 : 1,
      sort_order: typeof u.order === 'number' ? u.order : 999,
      monthly_salary: (typeof u.monthlySalary === 'number' && !isNaN(u.monthlySalary)) ? u.monthlySalary : null,
      hourly_rate: (typeof u.hourlyRate === 'number' && !isNaN(u.hourlyRate)) ? u.hourlyRate : null,
      line_alias: u.lineAlias || '',
      line_user_id: u.lineUserId || null,
      extra_json: splitExtraFields(u, USER_KNOWN_KEYS),
      created_at: u.createdAt || nowIso
    })
  },
  shifts: {
    table: 'shifts',
    columns: ['employee_id', 'start', 'end', 'confirmed', 'status', 'note', 'extra_json', 'created_at'],
    toRow: (s, nowIso) => ({
      employee_id: s.employeeId || null,
      start: s.start || '',
      end: s.end || '',
      confirmed: s.confirmed ? 1 : 0,
      status: s.status || 'scheduled',
      note: s.note || '',
      extra_json: splitExtraFields(s, SHIFT_KNOWN_KEYS),
      created_at: s.createdAt || nowIso
    })
  },
  availabilities: {
    table: 'availabilities',
    columns: ['employee_id', 'start', 'end', 'confirmed', 'extra_json', 'created_at'],
    toRow: (a, nowIso) => ({
      employee_id: a.employeeId || null,
      start: a.start || '',
      end: a.end || '',
      confirmed: a.confirmed ? 1 : 0,
      extra_json: splitExtraFields(a, AVAIL_KNOWN_KEYS),
      created_at: a.createdAt || nowIso
    })
  },
  requests: {
    table: 'requests',
    columns: [
      'type', 'shift_id', 'from_employee', 'to_employee', 'reason', 'status', 'manager_id', 'extra_json', 'created_at'
    ],
    toRow: (r, nowIso) => ({
      type: r.type || 'leave',
      shift_id: r.shiftId || null,
      from_employee: r.fromEmployee || null,
      to_employee: r.toEmployee || null,
      reason: r.reason || '',
      status: r.status || 'pending',
      manager_id: r.managerId || null,
      extra_json: splitExtraFields(r, REQ_KNOWN_KEYS),
      created_at: r.createdAt || nowIso
    })
  }
};

for (const def of Object.values(TABLES)) {
  const cols = def.columns;
  def.insertStmt = db.prepare(
    `INSERT INTO ${def.table} (id, ${cols.join(', ')}) VALUES (@id, ${cols.map(c => '@' + c).join(', ')})`
  );
  def.updateStmt = db.prepare(
    `UPDATE ${def.table} SET ${cols.map(c => `${c} = @${c}`).join(', ')} WHERE id = @id`
  );
  def.deleteStmt = db.prepare(`DELETE FROM ${def.table} WHERE id = ?`);
}

function buildSystemSettingEntries(dataObj, nowIso, prevUpdatedAt) {
  const s = (dataObj && dataObj.systemSettings) || {};
  const lc = (dataObj && dataObj.lineConfig) || {};
  return {
    store_name: String(s.store_name || 'To me coffee'),
    make_webhook_url: String(s.make_webhook_url || ''),
    cloud_sync_url: String(s.cloud_sync_url || ''),
    firebase_config: String(s.firebase_config || ''),
    auto_start_tunnel: s.auto_start_tunnel ? 'true' : 'false',
    auto_update_line_webhook: s.auto_update_line_webhook === false ? 'false' : 'true',
    cf_tunnel_hostname: String(s.cf_tunnel_hostname || ''),
    cf_tunnel_token_enc: String(s.cf_tunnel_token_enc || ''),
    ai_provider: String(s.ai_provider || 'auto'),
    ai_api_base_url: String(s.ai_api_base_url || ''),
    ai_model: String(s.ai_model || ''),
    ai_local_dir: String(s.ai_local_dir || ''),
    ai_api_key_enc: String(s.ai_api_key_enc || ''),
    updatedAt: String(s.updatedAt || prevUpdatedAt || nowIso),
    // 同時將已 AES-256 加密的 LINE 金鑰映射進 system_settings 表便於集中管理
    line_channel_token_enc: String(lc.channelAccessToken || ''),
    line_channel_secret_enc: String(lc.channelSecret || ''),
    line_bot_name: String(lc.botName || ''),
    line_basic_id: String(lc.basicId || '')
  };
}

const KV_ARRAY_KEYS = new Set(['venueRentals', 'inventoryAlerts', 'consultations', 'revokedTokens']);

// app_kv 內容 → 程式看到的值（readDataSync 與「有沒有改動」的比對共用同一套規則）
function exposeKvValue(key, rawText) {
  const value = safeJsonParse(rawText, null);
  if (KV_ARRAY_KEYS.has(key)) return Array.isArray(value) ? value : [];
  if (key === 'lineBindings') return value || {};
  return value || undefined;
}

/**
 * 每次 readDataSync() 讀出的資料，都會記住「讀的當下」資料庫長什麼樣子。
 * 寫回時只處理這次真正新增、修改、刪除的那幾筆，
 * 所以就算這份資料讀出來之後隔了幾秒才寫回，也不會蓋掉別人在這段時間存的班。
 */
const readSnapshots = new WeakMap();

function syncTable(def, items, baseRows, nowIso, { allowDeleteAll = true, label = '' } = {}) {
  const baseById = new Map(baseRows.map(r => [String(r.id), r]));
  const nextRows = [];
  const seen = new Set();
  const inserts = [];
  const updates = [];

  for (const item of (Array.isArray(items) ? items : [])) {
    if (!item || !item.id) continue;
    const id = String(item.id);
    if (seen.has(id)) continue;
    seen.add(id);
    const row = { id, ...def.toRow(item, nowIso) };
    const before = baseById.get(id);
    if (!before) inserts.push(row);
    else if (def.columns.some(c => before[c] !== row[c])) updates.push(row);
    nextRows.push(row);
  }

  const deletes = [...baseById.keys()].filter(id => !seen.has(id));
  if (!allowDeleteAll && baseById.size > 0 && nextRows.length === 0) {
    throw new Error(`已拒絕寫入：這次動作會刪除全部${label}，資料沒有被更動`);
  }

  for (const row of inserts) def.insertStmt.run(row);
  // UPDATE 只會改到還存在的資料；如果別人剛好把它刪了，不會把它寫回來
  for (const row of updates) def.updateStmt.run(row);
  for (const id of deletes) def.deleteStmt.run(id);
  return nextRows;
}

const writeChangesTx = db.transaction((dataObj, base) => {
  const nowIso = new Date().toISOString();
  const next = {
    users: syncTable(TABLES.users, dataObj.users, base.users, nowIso, { allowDeleteAll: false, label: '帳號' }),
    shifts: syncTable(TABLES.shifts, dataObj.shifts, base.shifts, nowIso),
    availabilities: syncTable(TABLES.availabilities, dataObj.availabilities, base.availabilities, nowIso),
    requests: syncTable(TABLES.requests, dataObj.requests, base.requests, nowIso),
    sys: { ...base.sys },
    kv: { ...base.kv }
  };

  const entries = buildSystemSettingEntries(dataObj, nowIso, base.sys.updatedAt);
  for (const [k, v] of Object.entries(entries)) {
    if (base.sys[k] === v) continue;
    stmts.upsertSysSetting.run(k, v, nowIso);
    next.sys[k] = v;
  }

  for (const k of KV_KEYS) {
    if (dataObj[k] === undefined) continue;
    const after = JSON.stringify(dataObj[k]);
    if (after === JSON.stringify(exposeKvValue(k, base.kv[k]))) continue;
    stmts.upsertKv.run(k, after, nowIso);
    next.kv[k] = after;
  }
  return next;
});

const readAllRowsTx = db.transaction(() => ({
  users: stmts.selectUsers.all(),
  shifts: stmts.selectShifts.all(),
  availabilities: stmts.selectAvails.all(),
  requests: stmts.selectReqs.all(),
  sysRows: stmts.selectSysSettings.all(),
  kvRows: stmts.selectAllKv.all()
}));

function rowToUser(row) {
  if (!row) return null;
  const extra = safeJsonParse(row.extra_json, {});
  const obj = {
    ...extra,
    id: row.id,
    email: row.email,
    password: row.password,
    name: row.name,
    role: row.role,
    jobType: row.job_type,
    showInRoster: Boolean(row.show_in_roster),
    order: row.sort_order,
    createdAt: row.created_at
  };
  if (row.monthly_salary !== null && row.monthly_salary !== undefined) obj.monthlySalary = row.monthly_salary;
  if (row.hourly_rate !== null && row.hourly_rate !== undefined) obj.hourlyRate = row.hourly_rate;
  if (row.line_alias) obj.lineAlias = row.line_alias;
  if (row.line_user_id) obj.lineUserId = row.line_user_id;
  return obj;
}

function getUserByIdSync(id) {
  if (!id) return null;
  try {
    return rowToUser(stmts.selectUserById.get(String(id)));
  } catch (e) {
    throw buildDatabaseError('資料庫讀取失敗', e);
  }
}

function getKvSync(key) {
  try {
    const row = stmts.getKv.get(String(key));
    return exposeKvValue(key, row ? row.value_json : null);
  } catch (e) {
    throw buildDatabaseError('資料庫讀取失敗', e);
  }
}

// 讀取失敗一律往外拋錯。絕對不可以改成「回傳空資料」，否則下一次寫入就會把整個資料庫清空。
function readDataSync() {
  let raw;
  try {
    raw = readAllRowsTx();
  } catch (e) {
    throw buildDatabaseError('資料庫讀取失敗', e);
  }

  const users = raw.users.map(rowToUser);

  const shifts = raw.shifts.map(row => {
    const extra = safeJsonParse(row.extra_json, {});
    return {
      ...extra,
      id: row.id,
      employeeId: row.employee_id,
      start: row.start,
      end: row.end,
      confirmed: Boolean(row.confirmed),
      status: row.status,
      note: row.note || undefined,
      createdAt: row.created_at
    };
  });

  const availabilities = raw.availabilities.map(row => {
    const extra = safeJsonParse(row.extra_json, {});
    return {
      ...extra,
      id: row.id,
      employeeId: row.employee_id,
      start: row.start,
      end: row.end,
      confirmed: Boolean(row.confirmed),
      createdAt: row.created_at
    };
  });

  const requests = raw.requests.map(row => {
    const extra = safeJsonParse(row.extra_json, {});
    return {
      ...extra,
      id: row.id,
      type: row.type,
      shiftId: row.shift_id,
      fromEmployee: row.from_employee,
      toEmployee: row.to_employee,
      reason: row.reason || '',
      status: row.status,
      managerId: row.manager_id,
      createdAt: row.created_at
    };
  });

  const sysMap = {};
  for (const row of raw.sysRows) {
    sysMap[row.key] = row.value;
  }

  const kvRaw = {};
  for (const row of raw.kvRows) {
    kvRaw[row.key] = row.value_json;
  }

  const systemSettings = {
    store_name: sysMap.store_name || 'To me coffee',
    make_webhook_url: sysMap.make_webhook_url || '',
    cloud_sync_url: sysMap.cloud_sync_url || '',
    firebase_config: sysMap.firebase_config || '',
    auto_start_tunnel: sysMap.auto_start_tunnel === 'true',
    auto_update_line_webhook: sysMap.auto_update_line_webhook !== 'false',
    cf_tunnel_hostname: sysMap.cf_tunnel_hostname || '',
    cf_tunnel_token_enc: sysMap.cf_tunnel_token_enc || '',
    ai_provider: sysMap.ai_provider || 'auto',
    ai_api_base_url: sysMap.ai_api_base_url || '',
    ai_model: sysMap.ai_model || '',
    ai_local_dir: sysMap.ai_local_dir || '',
    ai_api_key_enc: sysMap.ai_api_key_enc || '',
    updatedAt: sysMap.updatedAt || null
  };

  const data = { users, shifts, availabilities, requests };
  for (const k of KV_KEYS) data[k] = exposeKvValue(k, kvRaw[k]);
  data.systemSettings = systemSettings;

  readSnapshots.set(data, {
    users: raw.users,
    shifts: raw.shifts,
    availabilities: raw.availabilities,
    requests: raw.requests,
    sys: sysMap,
    kv: kvRaw
  });
  return data;
}

// 只能寫回 readDataSync() 讀出來的那份資料；只寫入有改動的部分
function writeDataSync(dataObj) {
  const base = dataObj && readSnapshots.get(dataObj);
  if (!base) throw new Error('已拒絕寫入：這份資料不是從資料庫讀出來的');
  readSnapshots.set(dataObj, writeChangesTx(dataObj, base));
}

/**
 * 自動無痛遷移：若 SQLite 尚未遷移且偵測到 legacy data.json，自動匯入所有資料並建立備份
 */
function migrateLegacyJsonIfNeeded() {
  const migratedFlag = stmts.getKv.get('meta_migrated_from_json');
  const userCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM users').get();
  if (migratedFlag || (userCountRow && userCountRow.cnt > 0)) {
    return { migrated: false, reason: 'already_initialized' };
  }

  const legacyPath = STORAGE_PATHS.legacyJsonPath;
  if (!legacyPath || !fs.existsSync(legacyPath)) {
    return { migrated: false, reason: 'no_legacy_json' };
  }

  try {
    const rawText = fs.readFileSync(legacyPath, 'utf8');
    const parsed = JSON.parse(rawText);

    // 保留一次原始 data.json 備份，確保零風險回溯
    if (!fs.existsSync(STORAGE_PATHS.backupJsonPath)) {
      try { fs.writeFileSync(STORAGE_PATHS.backupJsonPath, rawText, 'utf8'); } catch (e) {}
    }

    const fresh = readDataSync();
    Object.assign(fresh, parsed);
    writeDataSync(fresh);
    stmts.upsertKv.run(
      'meta_migrated_from_json',
      JSON.stringify({ source: legacyPath, migratedAt: new Date().toISOString() }),
      new Date().toISOString()
    );
    console.log(
      `🗄️ [SQLite Migration] 已將 ${legacyPath} 無損遷移至 ${STORAGE_PATHS.dbPath} ` +
      `(員工 ${(parsed.users || []).length} 筆 / 班次 ${(parsed.shifts || []).length} 筆 / 可上班 ${(parsed.availabilities || []).length} 筆)`
    );
    return { migrated: true, dbPath: STORAGE_PATHS.dbPath };
  } catch (err) {
    // 有舊資料卻匯入失敗時不可以當成全新系統繼續，否則之後就不會再匯入
    throw new Error(`找到舊版資料 ${legacyPath}，但無法匯入：${err.message}\n請先修好或移走這個檔案，再重新啟動。`);
  }
}

// ---------------------------------------------------------------------------
// 自動備份：每天一份，放在使用者資料夾的 backups 內，保留最近 30 份
// ---------------------------------------------------------------------------
const DAILY_BACKUP_KEEP = 30;
const DAILY_BACKUP_PATTERN = /^tome_\d{4}-\d{2}-\d{2}\.db$/;
let lastBackupError = null;

function taiwanStamp(date = new Date()) {
  // 以台灣時間命名，格式 YYYY-MM-DD 與 HHMMSS
  const iso = new Date(date.getTime() + 8 * 3600 * 1000).toISOString();
  return { day: iso.slice(0, 10), time: iso.slice(11, 19).replace(/:/g, '') };
}

function hasAnyUser() {
  return db.prepare('SELECT COUNT(*) AS c FROM users').get().c > 0;
}

function writeBackupFile(fileName) {
  fs.mkdirSync(STORAGE_PATHS.backupDir, { recursive: true });
  const target = path.join(STORAGE_PATHS.backupDir, fileName);
  const tmp = `${target}.tmp`;
  fs.rmSync(tmp, { force: true });
  try {
    // VACUUM INTO 會產生一份完整、一致的資料庫檔，程式使用中也能安全執行
    db.prepare('VACUUM INTO ?').run(tmp);
    const check = new Database(tmp, { readonly: true, fileMustExist: true });
    try {
      const verdict = check.pragma('quick_check', { simple: true });
      if (verdict !== 'ok') throw new Error(`備份檔檢查沒有通過（${verdict}）`);
    } finally {
      check.close();
    }
    fs.renameSync(tmp, target);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return target;
}

function listDailyBackups() {
  try {
    return fs.readdirSync(STORAGE_PATHS.backupDir).filter(f => DAILY_BACKUP_PATTERN.test(f)).sort();
  } catch (e) {
    return [];
  }
}

// 今天還沒備份就備份一次；備份失敗不會影響排班，但會記下原因並顯示在系統設定
function ensureDailyBackup() {
  try {
    if (!hasAnyUser()) return { created: false, reason: 'empty' };
    const fileName = `tome_${taiwanStamp().day}.db`;
    if (fs.existsSync(path.join(STORAGE_PATHS.backupDir, fileName))) {
      return { created: false, reason: 'exists' };
    }
    const filePath = writeBackupFile(fileName);
    lastBackupError = null;
    for (const old of listDailyBackups().slice(0, -DAILY_BACKUP_KEEP)) {
      try { fs.rmSync(path.join(STORAGE_PATHS.backupDir, old), { force: true }); } catch (e) {}
    }
    console.log(`🛟 已完成今天的資料庫備份：${filePath}`);
    return { created: true, filePath };
  } catch (e) {
    lastBackupError = e.message;
    console.error('⚠️ 資料庫自動備份失敗：', e.message);
    return { created: false, reason: 'error', error: e.message };
  }
}

// 第一次用新版開啟舊資料庫時，先留一份更新前的備份（不會被每日輪替刪除）
function backupBeforeFirstUpdate() {
  const flagKey = 'meta_backup_before_2026_12_update';
  if (stmts.getKv.get(flagKey) || !hasAnyUser()) return;
  const { day, time } = taiwanStamp();
  try {
    const filePath = writeBackupFile(`tome_before-update_${day}_${time}.db`);
    stmts.upsertKv.run(flagKey, JSON.stringify({ filePath, createdAt: new Date().toISOString() }), new Date().toISOString());
    console.log(`🛟 更新前的資料庫已備份：${filePath}`);
  } catch (e) {
    lastBackupError = e.message;
    console.error('⚠️ 更新前備份失敗：', e.message);
  }
}

function getBackupInfo() {
  const daily = listDailyBackups();
  const latest = daily.length > 0 ? daily[daily.length - 1] : null;
  let latestAt = null;
  if (latest) {
    try { latestAt = fs.statSync(path.join(STORAGE_PATHS.backupDir, latest)).mtime.toISOString(); } catch (e) {}
  }
  return {
    dir: STORAGE_PATHS.backupDir,
    count: daily.length,
    keep: DAILY_BACKUP_KEEP,
    latestFile: latest,
    latestAt,
    lastError: lastBackupError
  };
}

try {
  backupBeforeFirstUpdate();
  migrateLegacyJsonIfNeeded();
} catch (e) {
  // 讀不到資料就停在這裡，不要讓後面的初始化誤以為是全新資料庫
  if (e.code === 'DATABASE_UNAVAILABLE' || !String(e.code || '').startsWith('SQLITE_')) throw e;
  throw buildDatabaseError('資料庫讀取失敗', e);
}

function savePublishedRosterRecord(rec) {
  stmts.insertPublishedRoster.run(
    String(rec.id),
    String(rec.scope || 'week'),
    String(rec.rangeLabel || ''),
    String(rec.startDate || ''),
    String(rec.endDate || ''),
    String(rec.publishedBy || ''),
    String(rec.cloudStatus || 'local_only'),
    rec.cloudUrl ? String(rec.cloudUrl) : '',
    JSON.stringify(rec.payload || {}),
    String(rec.createdAt || new Date().toISOString())
  );
  return rec;
}

function listPublishedRosterRecords(limit = 10) {
  return stmts.selectPublishedRosters.all(limit).map(row => ({
    id: row.id,
    scope: row.scope,
    rangeLabel: row.range_label,
    startDate: row.start_date,
    endDate: row.end_date,
    publishedBy: row.published_by,
    cloudStatus: row.cloud_status,
    cloudUrl: row.cloud_url || null,
    payload: safeJsonParse(row.payload_json, null),
    createdAt: row.created_at
  }));
}

function getLatestPublishedRosterRecord() {
  const row = stmts.selectLatestPublishedRoster.get();
  if (!row) return null;
  return {
    id: row.id,
    scope: row.scope,
    rangeLabel: row.range_label,
    startDate: row.start_date,
    endDate: row.end_date,
    publishedBy: row.published_by,
    cloudStatus: row.cloud_status,
    cloudUrl: row.cloud_url || null,
    payload: safeJsonParse(row.payload_json, null),
    createdAt: row.created_at
  };
}

function getDbInfo() {
  let fileSizeBytes = 0;
  try {
    fileSizeBytes = fs.statSync(STORAGE_PATHS.dbPath).size;
  } catch (e) {}
  return {
    engine: 'better-sqlite3',
    journalMode: db.pragma('journal_mode', { simple: true }),
    userDataDir: STORAGE_PATHS.userDataDir,
    dbPath: STORAGE_PATHS.dbPath,
    chatHistoryDir: STORAGE_PATHS.chatHistoryDir,
    fileSizeBytes,
    backup: getBackupInfo(),
    counts: {
      users: db.prepare('SELECT COUNT(*) AS c FROM users').get().c,
      shifts: db.prepare('SELECT COUNT(*) AS c FROM shifts').get().c,
      availabilities: db.prepare('SELECT COUNT(*) AS c FROM availabilities').get().c,
      requests: db.prepare('SELECT COUNT(*) AS c FROM requests').get().c,
      systemSettings: db.prepare('SELECT COUNT(*) AS c FROM system_settings').get().c,
      publishedRosters: db.prepare('SELECT COUNT(*) AS c FROM published_rosters').get().c
    }
  };
}

function closeDatabase() {
  try {
    db.pragma('wal_checkpoint(TRUNCATE)');
  } catch (e) {}
  try {
    db.close();
  } catch (e) {}
}

module.exports = {
  db,
  STORAGE_PATHS,
  readDataSync,
  writeDataSync,
  getUserByIdSync,
  getKvSync,
  savePublishedRosterRecord,
  listPublishedRosterRecords,
  getLatestPublishedRosterRecord,
  getDbInfo,
  ensureDailyBackup,
  closeDatabase
};
