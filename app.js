/**
 * To me (To me coffee 小幫手) — 每週排班人力需求設定 & 缺人動態紅框警示模組 (app.js)
 * 升級功能：
 *  1. 24小時制直覺時間選擇器（徹底避免「下午 11:30 = 23:30」的誤判問題）
 *  2. 智慧工時覆蓋／前後接班合併演算法（如 11/5 哲熙 10:30-15:30 + 怡辰 15:30-19:30 自動合併為 1 席全段人力）
 *  3. 支援動態「新增 / 刪除 / 改名」班別時段（早班、午班、晚班...），表格欄位自動同步增減
 *  4. 支援動態「新增 / 刪除」快速套用範本（Presets），並持久化於後端與 LocalStorage
 */

(function () {
  // 要放進 HTML 的文字一律先跳脫（定義在 index.html）
  const safeText = window.safeText;
  const DEMAND_STORAGE_KEY = 'schedule_shift_demands_v1';

  const DEFAULT_DEMANDS = {
    enabled: true,
    calcMode: 'coverage', // 'coverage' (智慧工時覆蓋/接班合併) | 'headcount' (時段重疊人次)
    toleranceMin: 30,
    periods: [
      { id: 'morning', label: '🌅 早班', shortLabel: '早', start: '10:30', end: '11:30' },
      { id: 'afternoon', label: '☀️ 午班', shortLabel: '午', start: '11:30', end: '19:30' }
    ],
    // 1=週一 ... 6=週六, 0=週日
    days: {
      '1': { morning: 1, afternoon: 2 },
      '2': { morning: 1, afternoon: 2 },
      '3': { morning: 1, afternoon: 2 },
      '4': { morning: 1, afternoon: 2 },
      '5': { morning: 1, afternoon: 2 },
      '6': { morning: 1, afternoon: 2 },
      '0': { morning: 1, afternoon: 2 }
    },
    presets: [
      {
        id: 'tome_std',
        name: '☕ To me 標準 (早1/午2)',
        type: 'custom',
        periodTargets: { morning: 1, afternoon: 2, evening: 0 }
      },
      {
        id: 'lite',
        name: '🌱 精簡門市 (平日1/假日2)',
        type: 'uniform',
        weekday: 1,
        weekend: 2
      },
      {
        id: 'standard',
        name: '🏪 標準門市 (平日2/假日3)',
        type: 'uniform',
        weekday: 2,
        weekend: 3
      },
      {
        id: 'peak',
        name: '🔥 尖峰門市 (平日3/假日4)',
        type: 'uniform',
        weekday: 3,
        weekend: 4
      }
    ]
  };

  const DAY_ORDER = [
    { key: '1', name: '週一 (Mon)', short: '週一' },
    { key: '2', name: '週二 (Tue)', short: '週二' },
    { key: '3', name: '週三 (Wed)', short: '週三' },
    { key: '4', name: '週四 (Thu)', short: '週四' },
    { key: '5', name: '週五 (Fri)', short: '週五' },
    { key: '6', name: '週六 (Sat)', short: '週六', isWeekend: true },
    { key: '0', name: '週日 (Sun)', short: '週日', isWeekend: true }
  ];

  // 產生 24 小時制時間選項 (06:00 ~ 24:00, 每 30 分鐘一格)
  const TIME_OPTIONS_24H = [];
  for (let h = 6; h <= 23; h++) {
    for (const m of [0, 30]) {
      const hh = String(h).padStart(2, '0');
      const mm = String(m).padStart(2, '0');
      const val = `${hh}:${mm}`;
      let prefix = '早上';
      if (h === 11 && m === 30) prefix = '中午';
      else if (h === 12) prefix = '中午';
      else if (h >= 13 && h < 18) prefix = '下午';
      else if (h >= 18) prefix = '晚上';
      TIME_OPTIONS_24H.push({ value: val, text: `${val} (${prefix})` });
    }
  }
  TIME_OPTIONS_24H.push({ value: '23:59', text: '23:59 (午夜)' });

  /**
   * 自動清理與修復舊設定（特別是修復「下午 11:30 -> 23:30」造成的 start > end 錯誤）
   */
  function sanitizeDemands(raw) {
    if (!raw || typeof raw !== 'object') {
      return JSON.parse(JSON.stringify(DEFAULT_DEMANDS));
    }
    const copy = JSON.parse(JSON.stringify(raw));
    if (!Array.isArray(copy.periods) || copy.periods.length === 0) {
      copy.periods = JSON.parse(JSON.stringify(DEFAULT_DEMANDS.periods));
    }

    copy.periods.forEach((p, idx) => {
      if (!p.id) p.id = 'period_' + idx + '_' + Date.now().toString(36);
      if (!p.label) p.label = `時段 ${idx + 1}`;
      // 自動修復先前因 <input type="time"> 誤選「下午 11:30」而存成 23:30 的狀況
      if (p.start === '23:30' && timeToMinutes(p.end) <= timeToMinutes('23:30')) {
        p.start = '11:30';
      }
      if (p.end === '23:30' && p.start === '10:30') {
        p.end = '11:30';
      }
      p.shortLabel = deriveShortLabel(p.label, idx);
    });

    if (!copy.days || typeof copy.days !== 'object') {
      copy.days = JSON.parse(JSON.stringify(DEFAULT_DEMANDS.days));
    }
    DAY_ORDER.forEach(d => {
      if (!copy.days[d.key] || typeof copy.days[d.key] !== 'object') {
        copy.days[d.key] = {};
      }
      copy.periods.forEach(p => {
        if (copy.days[d.key][p.id] === undefined) {
          copy.days[d.key][p.id] = 1;
        }
      });
    });

    if (!Array.isArray(copy.presets) || copy.presets.length === 0) {
      copy.presets = JSON.parse(JSON.stringify(DEFAULT_DEMANDS.presets));
    }
    if (!copy.calcMode) copy.calcMode = 'coverage';
    if (typeof copy.toleranceMin !== 'number') copy.toleranceMin = 30;
    return copy;
  }

  function deriveShortLabel(label, idx) {
    const clean = String(label || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '').trim();
    return clean.slice(0, 1) || String(idx + 1);
  }

  let currentDemands = loadLocalDemands();
  let evalDebounceTimer = null;

  // Modal 編輯中的暫存狀態（支援即時新增/刪除時段與快速套用）
  let workingDemands = null;

  function loadLocalDemands() {
    try {
      const raw = localStorage.getItem(DEMAND_STORAGE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (parsed && parsed.days && Array.isArray(parsed.periods)) {
          return sanitizeDemands(parsed);
        }
      }
    } catch (e) {}
    return sanitizeDemands(DEFAULT_DEMANDS);
  }

  function saveLocalDemands(demands) {
    currentDemands = sanitizeDemands(demands);
    try {
      localStorage.setItem(DEMAND_STORAGE_KEY, JSON.stringify(currentDemands));
    } catch (e) {}
  }

  async function syncDemandsFromServer() {
    try {
      const token = sessionStorage.getItem('schedule_api_token') || localStorage.getItem('schedule_api_token');
      if (!token) return;
      const res = await fetch('/api/shift-demands', {
        headers: { 'Authorization': 'Bearer ' + token }
      });
      if (res.ok) {
        const data = await res.json();
        if (data && data.demands && data.demands.days) {
          saveLocalDemands(data.demands);
          scheduleEvaluateAlerts();
        }
      }
    } catch (e) {}
  }

  async function saveDemandsToServer(demands) {
    const sanitized = sanitizeDemands(demands);
    saveLocalDemands(sanitized);
    try {
      const token = sessionStorage.getItem('schedule_api_token') || localStorage.getItem('schedule_api_token');
      const headers = { 'Content-Type': 'application/json' };
      if (token) headers['Authorization'] = 'Bearer ' + token;
      await fetch('/api/shift-demands', {
        method: 'POST',
        headers,
        body: JSON.stringify({ demands: sanitized })
      });
    } catch (e) {
      console.warn('儲存人力需求至後端失敗，已保存於本地：', e);
    }
  }

  function timeToMinutes(hhmm) {
    if (!hhmm || typeof hhmm !== 'string') return 0;
    const [h, m] = hhmm.split(':').map(n => parseInt(n, 10) || 0);
    return h * 60 + m;
  }

  function minutesToHHMM(totalMin) {
    const clamped = Math.max(0, Math.min(24 * 60, Math.round(totalMin)));
    const h = Math.floor(clamped / 60);
    const m = clamped % 60;
    return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
  }

  function toLocalDateStr(d) {
    const dt = (d instanceof Date) ? d : new Date(d);
    const pad = n => String(n).padStart(2, '0');
    return `${dt.getFullYear()}-${pad(dt.getMonth() + 1)}-${pad(dt.getDate())}`;
  }

  /**
   * 計算特定時段 [pStartMin, pEndMin] 的有效人力：
   * - 模式 1 ('coverage' 智慧工時覆蓋／接班合併，預設)：
   *   以 10 分鐘為粒度掃描整個時段 [pStartMin, pEndMin] 的每一個時間切片：
   *   - 支援前後無縫接班（如 11/5 哲熙 10:30-15:30 + 怡辰 15:30-19:30 + 胤瑋 11:30-19:30，每個時間切片皆維持 2 人在班 -> 達標！）
   *   - 嚴格檢查遲到開店或提早打烊空窗（如 11/6 僅排 11:00~19:00，則早班 10:30-11:00 為 0 人、晚班 19:00-19:30 為 0 人 -> 自動抓出早班與晚班缺人！）
   * - 模式 2 ('headcount' 時段重疊人次)：
   *   只要員工班次與該時段重疊 >= 30 分鐘即算 1 人。
   */
  function countEffectiveStaffForPeriod(dayEvents, pStartMin, pEndMin, calcMode, reqCount) {
    const periodLen = pEndMin - pStartMin;
    if (periodLen <= 0) return { actualCount: 0, totalOverlapMin: 0, hasUnstaffedGap: false, gapRangeText: null, shortRanges: [] };

    const segments = [];
    const uniqueStaff = new Set();

    dayEvents.forEach(ev => {
      const sD = ev.start;
      const eD = ev.end || new Date(sD.getTime() + 4 * 3600000);
      const evStartMin = sD.getHours() * 60 + sD.getMinutes();
      let evEndMin = eD.getHours() * 60 + eD.getMinutes();
      if (evEndMin === 0 && eD > sD) evEndMin = 24 * 60;

      const overlapStart = Math.max(pStartMin, evStartMin);
      const overlapEnd = Math.min(pEndMin, evEndMin);
      const overlap = overlapEnd - overlapStart;

      if (overlap > 0) {
        const empKey = (ev.extendedProps && ev.extendedProps.employeeId) || ev.title || ev.id;
        if (overlap >= 25) uniqueStaff.add(empKey);
        segments.push({
          empKey,
          start: overlapStart,
          end: overlapEnd,
          duration: overlap
        });
      }
    });

    const totalOverlapMin = segments.reduce((acc, s) => acc + s.duration, 0);

    if (segments.length === 0) {
      return {
        actualCount: 0,
        totalOverlapMin: 0,
        hasUnstaffedGap: true,
        gapRangeText: `${minutesToHHMM(pStartMin)}-${minutesToHHMM(pEndMin)}`,
        shortRanges: []
      };
    }

    if (calcMode === 'headcount') {
      return {
        actualCount: uniqueStaff.size,
        totalOverlapMin,
        hasUnstaffedGap: false,
        gapRangeText: null,
        shortRanges: []
      };
    }

    // 'coverage' 嚴格時間切片覆蓋與接班合併檢查（每 10 分鐘一個切片）
    const step = 10;
    let minActiveStaff = Infinity;
    let firstShortStart = null;
    let lastShortEnd = null;
    let shortMinutes = 0;

    for (let t = pStartMin; t < pEndMin; t += step) {
      const sliceEnd = Math.min(pEndMin, t + step);
      const mid = (t + sliceEnd) / 2;
      const activeEmpSet = new Set();
      segments.forEach(s => {
        if (s.start <= mid && s.end >= mid) {
          activeEmpSet.add(s.empKey);
        }
      });
      const countHere = activeEmpSet.size;
      if (countHere < minActiveStaff) {
        minActiveStaff = countHere;
      }
      if (countHere < reqCount) {
        shortMinutes += (sliceEnd - t);
        if (firstShortStart === null) firstShortStart = t;
        lastShortEnd = sliceEnd;
      }
    }

    if (minActiveStaff === Infinity) minActiveStaff = 0;

    // 允許極短交接誤差（<= 10 分鐘），若缺口時間 >= 15 分鐘（例如 10:30~11:00 差 30 分鐘、19:00~19:30 差 30 分鐘）則判定為缺人
    const hasUnstaffedGap = shortMinutes >= 15;
    const effectiveActual = hasUnstaffedGap ? minActiveStaff : Math.max(minActiveStaff, reqCount);

    return {
      actualCount: effectiveActual,
      totalOverlapMin,
      hasUnstaffedGap,
      unstaffedMinutes: shortMinutes,
      gapRangeText: hasUnstaffedGap && firstShortStart !== null && lastShortEnd !== null
        ? `${minutesToHHMM(firstShortStart)}-${minutesToHHMM(lastShortEnd)}`
        : null,
      shortRanges: hasUnstaffedGap ? listShortRanges(segments, pStartMin, pEndMin, reqCount) : []
    };
  }

  // 同一個時段裡，每一段時間各缺幾人（缺一樣多的相鄰時間合併）；跟上面一樣不計 10 分鐘內的交接空檔
  function listShortRanges(segments, pStartMin, pEndMin, reqCount) {
    const cuts = [...new Set([pStartMin, pEndMin, ...segments.flatMap(s => [s.start, s.end])])].sort((a, b) => a - b);
    const ranges = [];
    for (let i = 1; i < cuts.length; i++) {
      const start = cuts[i - 1], end = cuts[i];
      const onDuty = new Set(segments.filter(s => s.start <= start && s.end >= end).map(s => s.empKey)).size;
      const short = reqCount - onDuty;
      const last = ranges[ranges.length - 1];
      if (last && last.end === start && last.short === short) last.end = end;
      else ranges.push({ start, end, short });
    }
    return ranges.filter(r => r.short > 0 && r.end - r.start >= 10);
  }

  /**
   * 計算特定日期 (YYYY-MM-DD) 各時段的「實際排班人數」與「目標人數缺口」
   */
  function evaluateStaffingForDate(dateStr, allCalendarEvents, demands) {
    const dt = new Date(`${dateStr}T00:00:00`);
    const dayOfWeek = String(dt.getDay()); // '0' ~ '6'
    const dayTargets = (demands.days && demands.days[dayOfWeek]) || {};
    const periods = demands.periods || DEFAULT_DEMANDS.periods;
    const calcMode = demands.calcMode || 'coverage';

    // 正式班次都算人力（請假的除外）；「確定上班」只要沒跟那個人的班次重疊也算，兩頭班才不會少算一段
    const eventsOfDay = (allCalendarEvents || []).filter(ev => ev.start && ev.extendedProps && toLocalDateStr(ev.start) === dateStr);
    const shiftsOfDay = eventsOfDay.filter(ev => ev.extendedProps.col === 'shifts');
    const overlapsShift = ev => shiftsOfDay.some(s => s.extendedProps.employeeId === ev.extendedProps.employeeId && s.start < ev.end && s.end > ev.start);
    const dayEvents = eventsOfDay.filter(ev => {
      const props = ev.extendedProps;
      if (props.col === 'shifts') return props.status !== 'leave';
      return props.col === 'availabilities' && props.confirmed === true && !overlapsShift(ev);
    });

    let totalRequired = 0;
    let totalActual = 0;
    let totalShortage = 0;
    const periodResults = [];

    periods.forEach((p, idx) => {
      const reqCount = Math.max(0, parseInt(dayTargets[p.id], 10) || 0);
      const pStartMin = timeToMinutes(p.start);
      const pEndMin = timeToMinutes(p.end);

      // 若該時段目標人數為 0，代表該時段不需排班，直接視為達標（不計缺人）
      if (reqCount === 0 || pEndMin <= pStartMin) {
        periodResults.push({
          id: p.id,
          label: p.label,
          shortLabel: p.shortLabel || deriveShortLabel(p.label, idx),
          start: p.start,
          end: p.end,
          required: reqCount,
          actual: 0,
          shortage: 0,
          isUnderstaffed: false
        });
        return;
      }

      const { actualCount, hasUnstaffedGap, gapRangeText, shortRanges } = countEffectiveStaffForPeriod(
        dayEvents,
        pStartMin,
        pEndMin,
        calcMode,
        reqCount
      );

      const shortage = Math.max(0, reqCount - actualCount);
      // 沒有人上班，或只算人次時，整個時段缺的人數都一樣
      if (shortage > 0 && shortRanges.length === 0) shortRanges.push({ start: pStartMin, end: pEndMin, short: shortage });

      totalRequired += reqCount;
      totalActual += actualCount;
      totalShortage += shortage;

      periodResults.push({
        id: p.id,
        label: p.label,
        shortLabel: p.shortLabel || deriveShortLabel(p.label, idx),
        start: p.start,
        end: p.end,
        required: reqCount,
        actual: actualCount,
        shortage,
        hasUnstaffedGap: Boolean(hasUnstaffedGap),
        gapRangeText: gapRangeText || null,
        shortRanges,
        isUnderstaffed: shortage > 0
      });
    });

    return {
      dateStr,
      dayOfWeek,
      totalRequired,
      totalActual,
      totalShortage,
      isUnderstaffed: totalShortage > 0,
      periods: periodResults
    };
  }

  function getCurrentStoredUser() {
    try {
      const raw = localStorage.getItem('schedule_current_user');
      return raw ? JSON.parse(raw) : null;
    } catch (e) {
      return null;
    }
  }

  function hasCurrentUserPerm(perm) {
    const u = getCurrentStoredUser();
    if (!u) return false;
    if (typeof window.hasUserPerm === 'function') return window.hasUserPerm(u, perm);
    return u.role === 'admin' || u.role === 'manager';
  }

  function isCurrentUserManager() {
    const u = getCurrentStoredUser();
    return Boolean(u && (u.role === 'admin' || u.role === 'manager'));
  }

  function scheduleEvaluateAlerts() {
    if (evalDebounceTimer) clearTimeout(evalDebounceTimer);
    evalDebounceTimer = setTimeout(evaluateAndRenderUnderstaffedAlerts, 60);
  }

  // 記錄「週缺人警告」各日明細是否展開；週表的日期下面已經有每天的缺人數，所以預設收合
  let weeklyAlertExpanded = false;
  window.toggleWeeklyAlertDetails = function () {
    weeklyAlertExpanded = !weeklyAlertExpanded;
    evaluateAndRenderUnderstaffedAlerts();
  };

  /**
   * 取得目前日曆檢視基準日所屬的「完整一週 7 天 (週一～週日)」YYYY-MM-DD 陣列，跟匯出班表、LINE 班表同一種算法
   */
  function getCurrentViewWeekDateStrings(cal) {
    const baseDate = (cal && typeof cal.getDate === 'function') ? new Date(cal.getDate()) : new Date();
    const monday = new Date(baseDate);
    monday.setDate(baseDate.getDate() - (baseDate.getDay() + 6) % 7); // 週一往前 0 天、週日往前 6 天
    monday.setHours(0, 0, 0, 0);

    const pad = n => String(n).padStart(2, '0');
    const result = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(monday);
      d.setDate(monday.getDate() + i);
      result.push(`${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`);
    }
    return result;
  }

  // 給週表用：每一天缺幾人、缺在哪個時段；items 是那一週的班次與可上班時間。沒開啟人力目標時回傳 null
  function getWeekStaffing(dateStrs, items) {
    if (!currentDemands.enabled) return null;
    const events = items.map(({ col, kind, employeeId, confirmed, start, end }) => ({
      start: new Date(start), end: new Date(end), extendedProps: { col, employeeId, confirmed, status: kind }
    }));
    return dateStrs.map(dateStr => {
      const result = evaluateStaffingForDate(dateStr, events, currentDemands);
      const short = result.periods.filter(p => p.shortage > 0);
      return {
        total: result.totalShortage,
        summary: short.map(p => `${p.shortLabel}缺${p.shortage}`).join('・'),
        lines: short.map(p => `${p.label}：` + p.shortRanges.map(r => `${minutesToHHMM(r.start)}-${minutesToHHMM(r.end)} 缺 ${r.short} 人`).join('、'))
      };
    });
  }

  // 人力目標、班表或檢視有變動時呼叫：更新缺人警告與週表
  function evaluateAndRenderUnderstaffedAlerts() {
    renderStaffingAlertBar();
    if (typeof window.renderWeekTable === 'function') window.renderWeekTable();
  }

  /**
   * 動態計算「🚨 週缺人警告」並渲染於日曆上方 (#staffingAlertBar)
   * ✅ 移除原本塞在日曆每個欄頭 (.fc-col-header-cell) 內導致擠在一起的長紅條文字
   * ✅ 統一改為上方清爽的「週缺人警告」面板（含本週早/午/晚各班別總缺額 + 7 日整齊網格）
   */
  function renderStaffingAlertBar() {
    const cal = window.calendar;
    const calRoot = document.getElementById('fc');
    const alertBar = document.getElementById('staffingAlertBar');
    const btnOpenDemand = document.getElementById('btnOpenDemandModal');

    // 1. 先清除舊的紅框、徽章與可能殘留的 br（不再往日曆欄頭塞長文字徽章，避免週視圖與手機 3 天視圖擠在一起）
    if (calRoot) {
      calRoot.querySelectorAll('.understaffed-warning').forEach(el => el.classList.remove('understaffed-warning'));
      calRoot.querySelectorAll('.fc-understaffed-badge, .fc-staffed-ok-badge').forEach(el => el.remove());
      calRoot.querySelectorAll('.fc-col-header-cell-cushion br').forEach(el => el.remove());
    }

    // 若無「人力需求」權限則徹底隱藏人力需求按鈕；無排班/人力需求權限則隱藏週缺人警告
    if (btnOpenDemand && !hasCurrentUserPerm('manageDemands')) {
      btnOpenDemand.style.setProperty('display', 'none', 'important');
    }
    if (!(hasCurrentUserPerm('manageShifts') || hasCurrentUserPerm('manageDemands'))) {
      if (alertBar) {
        alertBar.style.setProperty('display', 'none', 'important');
        alertBar.innerHTML = '';
      }
      return;
    }

    // 週表的日期下面已經寫了缺幾人；手機空間小，其他檢視也不再佔一塊
    const showBar = window.innerWidth > 768 && !(window.isWeekTableShown && window.isWeekTableShown());
    if (alertBar) alertBar.style.setProperty('display', showBar ? 'flex' : 'none', 'important');

    if (!cal || !calRoot || !showBar) return;
    if (!currentDemands.enabled) {
      if (alertBar) {
        alertBar.innerHTML = `
          <div class="staffing-bar-header">
            <div class="staffing-bar-summary">
              <span>🔕 週缺人警告已停用</span>
            </div>
            <div class="staffing-bar-actions">
              <button type="button" class="btn-small staffing-action-btn" onclick="openDemandConfigModal()">⚙️ 開啟人力設定</button>
            </div>
          </div>
        `;
      }
      return;
    }

    const allEvents = cal.getEvents();

    // 2. 固定以「當前檢視週的完整 7 天 (週一～週日)」計算【週缺人警告】，不論切到週、3天或單日視圖皆一致！
    const weekDates = getCurrentViewWeekDateStrings(cal);
    let understaffedDaysCount = 0;
    let totalShortageSum = 0;
    const periodWeeklyTotals = {}; // 統計本週早/午/晚各時段總缺額
    const dayEvaluations = [];

    weekDates.forEach(dateStr => {
      const evalRes = evaluateStaffingForDate(dateStr, allEvents, currentDemands);
      dayEvaluations.push(evalRes);

      if (evalRes.isUnderstaffed) {
        understaffedDaysCount++;
        totalShortageSum += evalRes.totalShortage;
      }

      evalRes.periods.forEach(p => {
        if (!periodWeeklyTotals[p.id]) {
          periodWeeklyTotals[p.id] = { label: p.label, shortLabel: p.shortLabel, shortage: 0 };
        }
        periodWeeklyTotals[p.id].shortage += p.shortage;
      });

      const shortageDetailText = evalRes.periods
        .filter(p => p.shortage > 0)
        .map(p => `${p.shortLabel}缺${p.shortage}`)
        .join(' · ');

      const activePeriods = evalRes.periods.filter(p => p.required > 0);
      const tooltipText = activePeriods
        .map(p => `${p.label}(${p.start}-${p.end}): 實到 ${p.actual} / 目標 ${p.required} 人${p.gapRangeText ? ` [⚠️ ${p.gapRangeText} 空窗]` : ''}`)
        .join('\n');

      // 日曆欄頭僅加上乾淨的 tooltip 與輕量頂部色條提示，不再塞入任何會擠壓排版的文字區塊！
      const headerCell = calRoot.querySelector(`.fc-col-header-cell[data-date="${dateStr}"]`);
      if (headerCell) {
        headerCell.title = evalRes.isUnderstaffed
          ? `${dateStr} 缺 ${evalRes.totalShortage} 人 (${shortageDetailText})\n${tooltipText}`
          : ( tooltipText || `${dateStr} 人力達標` );
        if (evalRes.isUnderstaffed) {
          headerCell.classList.add('understaffed-warning');
        }
      }
    });

    // 3. 渲染日曆上方的「🚨 週缺人警告」面板 (#staffingAlertBar)
    if (alertBar) {
      const dayNames = ['日', '一', '二', '三', '四', '五', '六'];
      const firstD = new Date(`${weekDates[0]}T00:00:00`);
      const lastD = new Date(`${weekDates[6]}T00:00:00`);
      const weekRangeLabel = `${firstD.getMonth() + 1}/${firstD.getDate()}～${lastD.getMonth() + 1}/${lastD.getDate()}`;

      // 彙整本週各班段總缺人數（如：早班共缺 6 · 午班共缺 13 · 晚班共缺 6）
      const periodBadgesHtml = Object.values(periodWeeklyTotals)
        .filter(pt => pt.shortage > 0)
        .map(pt => `<span class="weekly-period-chip">${safeText(pt.label)}缺 <strong>${pt.shortage}</strong></span>`)
        .join('');

      const summaryHtml = understaffedDaysCount > 0
        ? `<span class="weekly-warning-title">🚨 週缺人警告 <small>(${weekRangeLabel})</small></span>
           <span class="weekly-warning-stat">本週 <strong>${understaffedDaysCount}</strong> 天未達標 · 共缺 <strong>${totalShortageSum}</strong> 人次</span>
           <div class="weekly-period-chips">${periodBadgesHtml}</div>`
        : `<span style="color:var(--oklch-pass-green);font-weight:800;">✅ 本週人力達標 (${weekRangeLabel})：各時段排班皆已滿足目標！</span>`;

      const pillsHtml = dayEvaluations.map(ev => {
        const dObj = new Date(`${ev.dateStr}T00:00:00`);
        const md = `${dObj.getMonth() + 1}/${dObj.getDate()}`;
        const wk = `週${dayNames[dObj.getDay()]}`;
        const shortageParts = safeText(ev.periods.filter(p => p.shortage > 0).map(p => `${p.shortLabel}缺${p.shortage}`).join(' · '));
        if (ev.isUnderstaffed) {
          return `<button type="button" class="staffing-day-pill understaffed-warning" onclick="window.calendar && window.calendar.gotoDate('${ev.dateStr}')" title="點擊跳轉至 ${ev.dateStr}（${shortageParts}）">
            <div class="pill-top-row">
              <span class="pill-date">${md} (${dayNames[dObj.getDay()]})</span>
              <span class="pill-badge-danger">缺 ${ev.totalShortage} 人</span>
            </div>
            <div class="pill-sub-row">${shortageParts}</div>
          </button>`;
        }
        return `<button type="button" class="staffing-day-pill staffed-ok" onclick="window.calendar && window.calendar.gotoDate('${ev.dateStr}')" title="${ev.dateStr} (${wk}) 人力達標">
          <div class="pill-top-row">
            <span class="pill-date">${md} (${dayNames[dObj.getDay()]})</span>
            <span class="pill-badge-ok">✓ 達標</span>
          </div>
          <div class="pill-sub-row">人力充足</div>
        </button>`;
      }).join('');

      alertBar.innerHTML = `
        <div class="staffing-bar-header">
          <div class="staffing-bar-summary">${summaryHtml}</div>
          <div class="staffing-bar-actions">
            <button type="button" class="btn-small staffing-action-btn" onclick="window.toggleWeeklyAlertDetails()">
              ${weeklyAlertExpanded ? '🔼 收合各日' : '📅 展開各日 (' + understaffedDaysCount + '天缺)'}
            </button>
            <button type="button" class="btn-small staffing-action-btn" onclick="openDemandConfigModal()">⚙️ 設定目標人數</button>
          </div>
        </div>
        <div class="staffing-bar-days" style="display:${weeklyAlertExpanded ? 'grid' : 'none'};">${pillsHtml}</div>
      `;
    }
  }

  // ============================================================================
  // Modal 表單動態渲染與互動（支援新增/刪除時段、新增/刪除快速套用範本）
  // ============================================================================

  function build24hSelectHtml(className, dataIdx, currentValue) {
    const hasCurrent = TIME_OPTIONS_24H.some(o => o.value === currentValue);
    const list = hasCurrent
      ? TIME_OPTIONS_24H
      : [{ value: currentValue, text: `${currentValue}` }, ...TIME_OPTIONS_24H];

    const optsHtml = list.map(o => {
      const sel = o.value === currentValue ? 'selected' : '';
      return `<option value="${o.value}" ${sel}>${o.text}</option>`;
    }).join('');

    return `<select class="${className}" data-idx="${dataIdx}" style="margin:0;padding:6px 8px;font-size:12px;font-weight:700;flex:1;">${optsHtml}</select>`;
  }

  /**
   * 將目前 DOM 表格與時段輸入框的值同步回 workingDemands（避免增刪時段時遺失剛輸入的數字）
   */
  function syncDomInputsToWorkingDemands() {
    if (!workingDemands) return;

    const enabledCheck = document.getElementById('demandAlertEnabledCheck');
    if (enabledCheck) workingDemands.enabled = enabledCheck.checked;

    const calcSelect = document.getElementById('demandCalcModeSelect');
    if (calcSelect) workingDemands.calcMode = calcSelect.value || 'coverage';

    document.querySelectorAll('.demand-period-label').forEach(inp => {
      const idx = parseInt(inp.getAttribute('data-idx'), 10);
      if (workingDemands.periods[idx] && inp.value.trim()) {
        workingDemands.periods[idx].label = inp.value.trim();
        workingDemands.periods[idx].shortLabel = deriveShortLabel(inp.value.trim(), idx);
      }
    });

    document.querySelectorAll('.demand-period-start').forEach(sel => {
      const idx = parseInt(sel.getAttribute('data-idx'), 10);
      if (workingDemands.periods[idx] && sel.value) {
        workingDemands.periods[idx].start = sel.value;
      }
    });

    document.querySelectorAll('.demand-period-end').forEach(sel => {
      const idx = parseInt(sel.getAttribute('data-idx'), 10);
      if (workingDemands.periods[idx] && sel.value) {
        workingDemands.periods[idx].end = sel.value;
      }
    });

    document.querySelectorAll('.demand-num-input').forEach(inp => {
      const dayKey = inp.getAttribute('data-day');
      const periodId = inp.getAttribute('data-period');
      const val = Math.max(0, parseInt(inp.value, 10) || 0);
      if (!workingDemands.days[dayKey]) workingDemands.days[dayKey] = {};
      workingDemands.days[dayKey][periodId] = val;
    });
  }

  function renderDemandConfigForm() {
    if (!workingDemands) {
      workingDemands = sanitizeDemands(currentDemands);
    }

    const enabledCheck = document.getElementById('demandAlertEnabledCheck');
    if (enabledCheck) enabledCheck.checked = workingDemands.enabled !== false;

    const calcSelect = document.getElementById('demandCalcModeSelect');
    if (calcSelect) calcSelect.value = workingDemands.calcMode || 'coverage';

    // 1. 渲染快速套用範本列表 (#demandPresetsContainer)
    const presetsContainer = document.getElementById('demandPresetsContainer');
    if (presetsContainer) {
      if (!Array.isArray(workingDemands.presets) || workingDemands.presets.length === 0) {
        presetsContainer.innerHTML = `<span class="small muted">尚無快速套用範本，可點右上角「➕ 將目前表格存為新快速套用」新增！</span>`;
      } else {
        presetsContainer.innerHTML = workingDemands.presets.map((pr, idx) => `
          <div class="demand-preset-chip">
            <button type="button" class="demand-preset-apply-btn" onclick="applyDemandPresetByIndex(${idx})" title="點擊套用此範本">${safeText(pr.name)}</button>
            <button type="button" class="demand-preset-del-btn" onclick="deleteDemandPresetByIndex(${idx})" title="刪除此快速套用範本">✕</button>
          </div>
        `).join('');
      }
    }

    // 2. 渲染班別時段定義卡片 (#demandPeriodsContainer)
    const periodsContainer = document.getElementById('demandPeriodsContainer');
    if (periodsContainer) {
      const canDelete = workingDemands.periods.length > 1;
      periodsContainer.innerHTML = workingDemands.periods.map((p, idx) => `
        <div class="demand-period-card">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">
            <input
              type="text"
              class="demand-period-label"
              data-idx="${idx}"
              value="${safeText(p.label)}"
              placeholder="時段名稱 (如: 早班)"
              oninput="updatePeriodHeaderName(${idx}, this.value)"
              style="margin:0;padding:4px 8px;font-size:13px;font-weight:800;color:var(--primary);background:rgba(99,102,241,0.08);border:1px solid rgba(99,102,241,0.28);flex:1;"
            />
            ${canDelete ? `<button type="button" class="btn-small" style="width:auto !important;padding:4px 8px !important;min-height:26px !important;font-size:11px !important;background:rgba(239,68,68,0.14) !important;color:#f87171 !important;border-color:rgba(239,68,68,0.3) !important;" onclick="removeDemandPeriod(${idx})" title="刪除此時段">🗑️ 刪除</button>` : ''}
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            ${build24hSelectHtml('demand-period-start', idx, p.start)}
            <span style="font-weight:700;font-size:12px;">～</span>
            ${build24hSelectHtml('demand-period-end', idx, p.end)}
          </div>
        </div>
      `).join('');
    }

    // 3. 動態渲染表格表頭 (#demandConfigTableHeadRow)
    const headRow = document.getElementById('demandConfigTableHeadRow');
    if (headRow) {
      const periodHeaders = workingDemands.periods.map((p, idx) =>
        `<th id="demandTableHead_${idx}">${safeText(p.label)} 目標人數<div style="font-size:11px;font-weight:600;opacity:0.75;">(${p.start}～${p.end})</div></th>`
      ).join('');
      headRow.innerHTML = `<th style="text-align:left;padding-left:14px;">星期 / 時段</th>${periodHeaders}`;
    }

    // 4. 動態渲染週一至週日各時段目標人數 (#demandConfigTableBody)
    const tbody = document.getElementById('demandConfigTableBody');
    if (tbody) {
      tbody.innerHTML = DAY_ORDER.map(d => {
        const dayCfg = (workingDemands.days && workingDemands.days[d.key]) || {};
        const rowStyle = d.isWeekend ? 'background:rgba(239,68,68,0.06);' : '';
        const badgeStyle = d.isWeekend ? 'color:#f87171;font-weight:800;' : 'font-weight:700;';
        const cellsHtml = workingDemands.periods.map(p => {
          const val = dayCfg[p.id] ?? 1;
          return `
            <td>
              <input type="number" min="0" max="30" class="demand-num-input" data-day="${d.key}" data-period="${p.id}" value="${val}" />
            </td>
          `;
        }).join('');

        return `
          <tr style="${rowStyle}">
            <td style="${badgeStyle}text-align:left;padding-left:14px;">${d.name}</td>
            ${cellsHtml}
          </tr>
        `;
      }).join('');
    }
  }

  function updatePeriodHeaderName(idx, newLabel) {
    if (!workingDemands || !workingDemands.periods[idx]) return;
    workingDemands.periods[idx].label = newLabel.trim() || `時段 ${idx + 1}`;
    workingDemands.periods[idx].shortLabel = deriveShortLabel(workingDemands.periods[idx].label, idx);
    const th = document.getElementById(`demandTableHead_${idx}`);
    if (th) {
      const p = workingDemands.periods[idx];
      th.innerHTML = `${safeText(p.label)} 目標人數<div style="font-size:11px;font-weight:600;opacity:0.75;">(${p.start}～${p.end})</div>`;
    }
  }

  /**
   * ➕ 新增一個時段定義
   */
  function addDemandPeriod() {
    syncDomInputsToWorkingDemands();
    if (!workingDemands) workingDemands = sanitizeDemands(currentDemands);

    const nextIdx = workingDemands.periods.length + 1;
    const presetTemplates = [
      { label: '🌅 早班', start: '10:30', end: '11:30', defCount: 1 },
      { label: '☀️ 午班', start: '11:30', end: '19:30', defCount: 2 },
      { label: '🌙 晚班', start: '17:00', end: '21:00', defCount: 1 },
      { label: '🧹 打烊班', start: '19:30', end: '21:30', defCount: 1 }
    ];

    const usedLabels = new Set(workingDemands.periods.map(p => p.label));
    const candidate = presetTemplates.find(t => !usedLabels.has(t.label)) || {
      label: `🕒 時段 ${nextIdx}`,
      start: '14:00',
      end: '18:00',
      defCount: 1
    };

    const newId = 'period_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 5);
    workingDemands.periods.push({
      id: newId,
      label: candidate.label,
      shortLabel: deriveShortLabel(candidate.label, nextIdx - 1),
      start: candidate.start,
      end: candidate.end
    });

    DAY_ORDER.forEach(d => {
      if (!workingDemands.days[d.key]) workingDemands.days[d.key] = {};
      workingDemands.days[d.key][newId] = candidate.defCount;
    });

    renderDemandConfigForm();
  }

  /**
   * 🗑️ 刪除指定時段定義
   */
  function removeDemandPeriod(idx) {
    syncDomInputsToWorkingDemands();
    if (!workingDemands || workingDemands.periods.length <= 1) {
      alert('至少需保留 1 個班別時段！');
      return;
    }
    const target = workingDemands.periods[idx];
    workingDemands.periods.splice(idx, 1);
    DAY_ORDER.forEach(d => {
      if (workingDemands.days[d.key] && target) {
        delete workingDemands.days[d.key][target.id];
      }
    });
    renderDemandConfigForm();
  }

  /**
   * ⚡ 點擊套用某個快速套用範本
   */
  function applyDemandPresetByIndex(idx) {
    syncDomInputsToWorkingDemands();
    if (!workingDemands || !Array.isArray(workingDemands.presets)) return;
    const pr = workingDemands.presets[idx];
    if (!pr) return;

    // 若此範本存有完整的時段與每日快照，直接還原其時段與人數
    if (Array.isArray(pr.savedPeriods) && pr.savedPeriods.length > 0 && pr.savedDays) {
      workingDemands.periods = JSON.parse(JSON.stringify(pr.savedPeriods));
      workingDemands.days = JSON.parse(JSON.stringify(pr.savedDays));
      renderDemandConfigForm();
      return;
    }

    // 若此範本有針對各時段的目標人數 (periodTargets)
    if (pr.periodTargets && typeof pr.periodTargets === 'object') {
      DAY_ORDER.forEach(d => {
        if (!workingDemands.days[d.key]) workingDemands.days[d.key] = {};
        workingDemands.periods.forEach((p, pIdx) => {
          if (pr.periodTargets[p.id] !== undefined) {
            workingDemands.days[d.key][p.id] = pr.periodTargets[p.id];
          } else {
            workingDemands.days[d.key][p.id] = pIdx === 0 ? 1 : 2;
          }
        });
      });
      renderDemandConfigForm();
      return;
    }

    // 否則依平日 (weekday) / 假日 (weekend) 統一填入
    const wd = pr.weekday ?? 1;
    const we = pr.weekend ?? 2;
    DAY_ORDER.forEach(d => {
      const isWeekend = d.key === '0' || d.key === '6';
      if (!workingDemands.days[d.key]) workingDemands.days[d.key] = {};
      workingDemands.periods.forEach(p => {
        workingDemands.days[d.key][p.id] = isWeekend ? we : wd;
      });
    });
    renderDemandConfigForm();
  }

  /**
   * ➕ 將目前設定面板上的時段與週一～週日目標人數存為新的「快速套用範本」
   */
  function addNewDemandPresetFromCurrent() {
    syncDomInputsToWorkingDemands();
    if (!workingDemands) return;

    const summary = workingDemands.periods
      .map(p => {
        const monVal = (workingDemands.days['1'] && workingDemands.days['1'][p.id]) ?? 1;
        return `${p.shortLabel || p.label}${monVal}`;
      })
      .join('/');

    const defaultName = `⭐ 自訂班制 (${summary})`;
    const name = prompt('請輸入新「快速套用範本」的名稱：\n（系統會將目前的時段定義與週一至週日目標人數完整存入此按鈕）', defaultName);
    if (!name || !name.trim()) return;

    if (!Array.isArray(workingDemands.presets)) workingDemands.presets = [];
    workingDemands.presets.push({
      id: 'preset_' + Date.now().toString(36),
      name: name.trim(),
      type: 'snapshot',
      savedPeriods: JSON.parse(JSON.stringify(workingDemands.periods)),
      savedDays: JSON.parse(JSON.stringify(workingDemands.days))
    });

    renderDemandConfigForm();
    saveDemandsToServer(workingDemands);
  }

  /**
   * 🗑️ 刪除某個快速套用範本
   */
  function deleteDemandPresetByIndex(idx) {
    syncDomInputsToWorkingDemands();
    if (!workingDemands || !Array.isArray(workingDemands.presets)) return;
    workingDemands.presets.splice(idx, 1);
    renderDemandConfigForm();
    saveDemandsToServer(workingDemands);
  }

  function openDemandConfigModal() {
    if (!hasCurrentUserPerm('manageDemands')) {
      alert('⚠️ 權限不足：您的帳號尚未開啟「設定人力需求目標」權限，請洽系統管理員 (Admin)');
      return;
    }
    if (!isCurrentUserManager()) return;
    if (typeof closeNavDrawer === 'function') closeNavDrawer();
    workingDemands = sanitizeDemands(currentDemands);
    renderDemandConfigForm();
    const overlay = document.getElementById('demandConfigOverlay');
    if (overlay && typeof showModal === 'function') {
      showModal(overlay);
    } else if (overlay) {
      overlay.style.display = 'flex';
    }
  }

  function closeDemandConfigModal() {
    const overlay = document.getElementById('demandConfigOverlay');
    if (overlay && typeof hideModal === 'function') {
      hideModal(overlay);
    } else if (overlay) {
      overlay.style.display = 'none';
    }
  }

  async function saveDemandConfigFromUI() {
    syncDomInputsToWorkingDemands();
    if (!workingDemands) return;

    // 防呆檢查：確認每個時段的結束時間大於開始時間
    for (const p of workingDemands.periods) {
      if (timeToMinutes(p.end) <= timeToMinutes(p.start)) {
        alert(`⚠️ 時段「${p.label}」的結束時間 (${p.end}) 必須晚於開始時間 (${p.start})！請調整後再儲存。`);
        return;
      }
    }

    await saveDemandsToServer(workingDemands);
    scheduleEvaluateAlerts();
    closeDemandConfigModal();
    if (typeof alert === 'function') {
      alert('✅ 已儲存每週排班人力需求設定，並完成「週缺人警告」重新檢核！');
    }
  }

  // 匯出全域互動函式
  window.openDemandConfigModal = openDemandConfigModal;
  window.closeDemandConfigModal = closeDemandConfigModal;
  window.addDemandPeriod = addDemandPeriod;
  window.removeDemandPeriod = removeDemandPeriod;
  window.updatePeriodHeaderName = updatePeriodHeaderName;
  window.applyDemandPresetByIndex = applyDemandPresetByIndex;
  window.addNewDemandPresetFromCurrent = addNewDemandPresetFromCurrent;
  window.deleteDemandPresetByIndex = deleteDemandPresetByIndex;
  window.saveDemandConfigFromUI = saveDemandConfigFromUI;
  window.getWeekStaffing = getWeekStaffing;
  window.syncDemandsFromServer = syncDemandsFromServer;
  window.evaluateAndRenderUnderstaffedAlerts = scheduleEvaluateAlerts;

  // ==========================================================================
  // 💰 區間預估薪資試算系統 & Admin 薪資管理 (正職 / PT 分開統計)
  // ==========================================================================
  window.payrollConfigCache = {
    defaultMonthlySalary: 32000,
    defaultHourlyRate: 196, // 讀不到後端設定時才會用到
    fulltimeCalcMode: 'prorated',
    includeUnconfirmed: false,
    excludeSystemAccounts: true
  };

  let payrollWorkingUsers = [];
  let payrollShiftsCache = [];
  let payrollAvailsCache = [];
  let payrollExpandedUserIds = new Set();
  let minimumWages = []; // 最低工資表，由後端提供：[{ from, hourly, monthly }]

  const minimumWageOn = (dateStr) => minimumWages.filter((w) => w.from <= dateStr).pop();

  /**
   * 檢查薪資是否低於最低工資。kind 是 'hourly' 或 'monthly'，dateStr 是要適用的日期。
   * 沒問題時回傳空字串。
   */
  function describeMinimumWage(kind, amount, dateStr) {
    const label = kind === 'monthly' ? '最低月薪' : '最低時薪';
    const current = minimumWageOn(dateStr);
    const next = minimumWages.find((w) => w.from > dateStr);
    if (current && amount < current[kind]) {
      const upcoming = next ? `（${next.from} 起 ${next[kind].toLocaleString()} 元）` : '';
      return `低於${label} ${current[kind].toLocaleString()} 元${upcoming}`;
    }
    return next && amount < next[kind] ? `${next.from} 起${label}調為 ${next[kind].toLocaleString()} 元，屆時要調整` : '';
  }
  window.describeMinimumWage = describeMinimumWage;

  // 沒有儲存過預設時薪時，用計薪區間結束那天的最低時薪；
  // 這樣 1 月計算 12 月的薪水，不會套到 1 月起的新時薪。回傳是不是自動帶入的
  function fillDefaultHourlyRate(input, dateStr) {
    const wage = minimumWageOn(dateStr);
    if (!input || !wage || input.dataset.edited || window.payrollConfigCache.updatedAt) return false;
    input.value = wage.hourly;
    return true;
  }

  // 薪資試算表上方的提醒：沒有計入的時段、計入了但還沒排成班次的時段，以及低於最低工資的薪資（相同原因的人列在一起）
  function renderPayrollNotices(skippedList, unplannedList, wages, dateStr) {
    const box = document.getElementById('payrollNotice');
    if (!box) return;
    const groups = new Map();
    for (const { who, kind, amount } of wages) {
      const notice = describeMinimumWage(kind, amount, dateStr);
      if (notice) groups.set(notice, [...(groups.get(notice) || []), `${who} ${amount.toLocaleString()} 元`]);
    }
    const lines = [...groups].map(([notice, who]) => `${who.join('、')}：${notice}`);
    const firstFew = (list) => `${list.slice(0, 5).join('、')}${list.length > 5 ? `等 ${list.length} 段` : ''}`;
    if (unplannedList.length > 0) {
      lines.unshift(`${firstFew(unplannedList)} 已經計入薪資：員工登記「確定上班」，但還沒轉成班次。沒有來上班的話，請到班表刪掉這段`);
    }
    if (skippedList.length > 0) {
      lines.unshift(`${firstFew(skippedList)} 沒有計入薪資：員工登記過這段時間，但當天已經有其他正式班次。有上班的話，請把這段轉成班次`);
    }
    box.innerHTML = lines.map((line) => `<div>⚠️ ${safeText(line)}</div>`).join('');
    box.style.display = lines.length > 0 ? 'block' : 'none';
  }

  function getAuthHeadersForPayroll() {
    const token = sessionStorage.getItem('schedule_api_token') || localStorage.getItem('schedule_api_token') || '';
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers['Authorization'] = 'Bearer ' + token;
    return headers;
  }

  async function loadPayrollConfigIfNeeded(force = false) {
    if (!(hasCurrentUserPerm('viewPayroll') || hasCurrentUserPerm('manageEmployees'))) return window.payrollConfigCache;
    try {
      const res = await fetch('/api/payroll-config', { headers: getAuthHeadersForPayroll() });
      if (res.ok) {
        const data = await res.json();
        if (data && data.config) {
          window.payrollConfigCache = {
            ...window.payrollConfigCache,
            ...data.config
          };
        }
        if (data && Array.isArray(data.minimumWages)) minimumWages = data.minimumWages;
      }
    } catch (err) {
      console.warn('讀取門市預設薪資設定失敗，使用預設值:', err);
    }

    // 同步至左側 Admin 抽屜與預估薪資 Modal 欄位
    const drawerMonthly = document.getElementById('adminDefaultMonthlySalary');
    const drawerHourly = document.getElementById('adminDefaultHourlyRate');
    if (drawerMonthly) drawerMonthly.value = window.payrollConfigCache.defaultMonthlySalary;
    if (drawerHourly) drawerHourly.value = window.payrollConfigCache.defaultHourlyRate;

    const modalMonthly = document.getElementById('payrollDefaultMonthly');
    const modalHourly = document.getElementById('payrollDefaultHourly');
    const modalMode = document.getElementById('payrollFulltimeMode');
    const modalUnconf = document.getElementById('payrollIncludeUnconfirmed');
    if (modalMonthly) modalMonthly.value = window.payrollConfigCache.defaultMonthlySalary;
    if (modalHourly) {
      modalHourly.value = window.payrollConfigCache.defaultHourlyRate;
      delete modalHourly.dataset.edited;
    }
    if (modalMode && window.payrollConfigCache.fulltimeCalcMode) {
      modalMode.value = window.payrollConfigCache.fulltimeCalcMode;
    }
    if (modalUnconf) {
      modalUnconf.checked = Boolean(window.payrollConfigCache.includeUnconfirmed);
    }

    return window.payrollConfigCache;
  }

  async function saveAdminDefaultSalaryFromDrawer() {
    if (!hasCurrentUserPerm('viewPayroll')) {
      alert('⚠️ 權限不足：您的帳號尚未開啟「預估薪資試算」權限');
      return;
    }
    const drawerMonthly = document.getElementById('adminDefaultMonthlySalary');
    const drawerHourly = document.getElementById('adminDefaultHourlyRate');
    const defaultMonthlySalary = drawerMonthly ? Math.max(0, Number(drawerMonthly.value) || 0) : 32000;
    const defaultHourlyRate = drawerHourly ? Math.max(0, Number(drawerHourly.value) || 0) : window.payrollConfigCache.defaultHourlyRate;

    try {
      const res = await fetch('/api/payroll-config', {
        method: 'POST',
        headers: getAuthHeadersForPayroll(),
        body: JSON.stringify({
          config: {
            ...window.payrollConfigCache,
            defaultMonthlySalary,
            defaultHourlyRate
          }
        })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (data && data.config) {
        window.payrollConfigCache = { ...window.payrollConfigCache, ...data.config };
      }
      if (typeof renderAdminUsers === 'function') {
        await renderAdminUsers();
      }
      const today = toLocalDateStr(new Date());
      const notices = [
        ['正職預設月薪', describeMinimumWage('monthly', defaultMonthlySalary, today)],
        ['PT 預設時薪', describeMinimumWage('hourly', defaultHourlyRate, today)]
      ].filter(([, notice]) => notice).map(([who, notice]) => `\n⚠️ ${who}${notice}`).join('');
      alert(`✅ 已儲存門市預設薪資：\n🔵 正職預設月薪：NT$ ${defaultMonthlySalary.toLocaleString()} / 月\n🟢 PT 預設時薪：NT$ ${defaultHourlyRate.toLocaleString()} / hr${notices}`);
    } catch (err) {
      alert('儲存預設薪資失敗：' + err.message);
    }
  }

  function getReferenceCalendarYearMonth() {
    let refDate = new Date();
    if (typeof calendar !== 'undefined' && calendar && typeof calendar.getDate === 'function') {
      refDate = calendar.getDate();
    }
    return {
      year: refDate.getFullYear(),
      month: refDate.getMonth() + 1,
      refDate
    };
  }

  function setPayrollQuickRange(presetType) {
    const startInput = document.getElementById('payrollStartDate');
    const endInput = document.getElementById('payrollEndDate');
    if (!startInput || !endInput) return;

    const { year, month, refDate } = getReferenceCalendarYearMonth();
    const pad = (n) => String(n).padStart(2, '0');
    const lastDayOfMonth = new Date(year, month, 0).getDate();

    if (presetType === '1to20') {
      startInput.value = `${year}-${pad(month)}-01`;
      endInput.value = `${year}-${pad(month)}-20`;
    } else if (presetType === 'firstHalf') {
      startInput.value = `${year}-${pad(month)}-01`;
      endInput.value = `${year}-${pad(month)}-15`;
    } else if (presetType === 'secondHalf') {
      startInput.value = `${year}-${pad(month)}-16`;
      endInput.value = `${year}-${pad(month)}-${pad(lastDayOfMonth)}`;
    } else if (presetType === 'fullMonth') {
      startInput.value = `${year}-${pad(month)}-01`;
      endInput.value = `${year}-${pad(month)}-${pad(lastDayOfMonth)}`;
    } else if (presetType === 'lastMonth') {
      const prevDate = new Date(year, month - 2, 1);
      const pYear = prevDate.getFullYear();
      const pMonth = prevDate.getMonth() + 1;
      const pLastDay = new Date(pYear, pMonth, 0).getDate();
      startInput.value = `${pYear}-${pad(pMonth)}-01`;
      endInput.value = `${pYear}-${pad(pMonth)}-${pad(pLastDay)}`;
    } else if (presetType === 'thisWeek') {
      const d = new Date(refDate);
      const day = d.getDay();
      const diffToMon = day === 0 ? -6 : 1 - day;
      const mon = new Date(d);
      mon.setDate(d.getDate() + diffToMon);
      const sun = new Date(mon);
      sun.setDate(mon.getDate() + 6);
      startInput.value = toLocalDateStr(mon);
      endInput.value = toLocalDateStr(sun);
    }

    recalculateAndRenderPayroll();
  }

  async function openPayrollModal() {
    if (!hasCurrentUserPerm('viewPayroll')) {
      alert('⚠️ 權限不足：您的帳號尚未開啟「預估薪資表」權限，請洽系統管理員 (Admin)');
      return;
    }

    const overlay = document.getElementById('payrollModalOverlay');
    if (!overlay) return;

    await loadPayrollConfigIfNeeded(true);

    // 載入最新使用者、班次與可上班資料
    try {
      const [uRes, sRes, aRes] = await Promise.all([
        fetch('/api/users', { headers: getAuthHeadersForPayroll() }),
        fetch('/api/shifts', { headers: getAuthHeadersForPayroll() }),
        fetch('/api/availabilities', { headers: getAuthHeadersForPayroll() })
      ]);
      if (uRes.ok) payrollWorkingUsers = await uRes.json();
      if (sRes.ok) payrollShiftsCache = await sRes.json();
      if (aRes.ok) payrollAvailsCache = await aRes.json();
    } catch (err) {
      console.error('載入計薪班表資料失敗:', err);
    }

    const startInput = document.getElementById('payrollStartDate');
    const endInput = document.getElementById('payrollEndDate');
    if (startInput && endInput && (!startInput.value || !endInput.value)) {
      const { year, month } = getReferenceCalendarYearMonth();
      const pad = (n) => String(n).padStart(2, '0');
      startInput.value = `${year}-${pad(month)}-01`;
      endInput.value = `${year}-${pad(month)}-20`;
    }

    recalculateAndRenderPayroll();

    if (typeof showModal === 'function') {
      showModal(overlay);
    } else {
      overlay.style.display = 'flex';
    }
  }

  function closePayrollModal() {
    const overlay = document.getElementById('payrollModalOverlay');
    if (!overlay) return;
    if (typeof hideModal === 'function') {
      hideModal(overlay);
    } else {
      overlay.style.display = 'none';
    }
  }

  function formatHoursNumber(h) {
    const rounded = Math.round(h * 100) / 100;
    return Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1).replace(/\.0$/, '');
  }

  function formatShortTime(d) {
    const pad = (n) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  /**
   * 統計一位員工在區間內的工時：
   * - 正式班次都算；「確定上班」跟正式班次重疊的不再重複計算，沒重疊的（兩頭班的另一段）照算
   * - 還沒確定的「可上班」，當天有正式班次就不算
   * - 已核准請假的班次不計工時，另外統計請假時數
   * - 舊資料若有互相重疊的時段，重疊的部分只算一次
   */
  function collectEmployeeShiftsInRange(employeeId, rangeStartMs, rangeEndMs, includeUnconfirmed) {
    const dayOf = (item) => toLocalDateStr(new Date(item.start));
    const mine = (list) => list.filter((item) => item && item.employeeId === employeeId && item.status !== 'canceled');
    // 只取落在區間內的部分；時間格式錯誤或完全不在區間內就略過
    const clip = (item, label) => {
      const startMs = Math.max(new Date(item.start).getTime(), rangeStartMs);
      const endMs = Math.min(new Date(item.end).getTime(), rangeEndMs);
      return endMs > startMs ? [{ startMs, endMs, label }] : [];
    };
    const toRecord = ({ startMs, endMs, label }) => {
      const start = new Date(startMs), end = new Date(endMs);
      return { dateStr: toLocalDateStr(start), startStr: formatShortTime(start), endStr: formatShortTime(end), hours: (endMs - startMs) / 3600000, label };
    };

    const shifts = mine(payrollShiftsCache);
    const shiftDays = new Set(shifts.map(dayOf));
    const worked = shifts.filter((s) => s.status !== 'leave').flatMap((s) => clip(s, '正式班次'));
    const leaves = shifts.filter((s) => s.status === 'leave').flatMap((s) => clip(s, '請假')).map(toRecord);
    const skipped = [];   // 可能是漏排的班，沒有計入
    const unplanned = []; // 有計入，但還沒轉成正式班次；沒來上班的話主管要刪掉
    for (const a of mine(payrollAvailsCache)) {
      if (!a.confirmed && !includeUnconfirmed) continue;
      const label = a.confirmed ? '確定上班' : '可上班(未確認)';
      if (!shiftDays.has(dayOf(a))) {
        worked.push(...clip(a, label));
      } else if (!shifts.some((s) => new Date(s.start) < new Date(a.end) && new Date(s.end) > new Date(a.start))) {
        if (a.confirmed) worked.push(...clip(a, label));
        (a.confirmed ? unplanned : skipped).push(...clip(a, label).map(toRecord));
      }
    }

    worked.sort((x, y) => x.startMs - y.startMs || y.endMs - x.endMs);
    const records = [];
    let countedUntil = -Infinity;
    for (const w of worked) {
      const startMs = Math.max(w.startMs, countedUntil);
      if (startMs >= w.endMs) continue;
      records.push(toRecord({ ...w, startMs }));
      countedUntil = w.endMs;
    }

    // 月薪制扣薪用的請假時數，一天最多算 8 小時
    const leaveByDay = {};
    for (const r of leaves) leaveByDay[r.dateStr] = Math.min(8, (leaveByDay[r.dateStr] || 0) + r.hours);
    const totalHours = records.reduce((acc, r) => acc + r.hours, 0);

    return {
      records,
      leaves,
      skipped,
      unplanned,
      workedDays: new Set(records.map((r) => r.dateStr)).size,
      leaveDays: Object.keys(leaveByDay).length,
      leaveHours: Object.values(leaveByDay).reduce((acc, h) => acc + h, 0),
      totalHours: Math.round(totalHours * 100) / 100
    };
  }

  // 薪資明細裡的每日時段：計入的、請假的、沒有計入的
  function buildPayrollDetailChips(stats) {
    const chip = (icon, r, note, style = '') =>
      `<span class="payroll-shift-chip" style="${style}">${icon} ${r.dateStr.slice(5)} <strong>${r.startStr}~${r.endStr}</strong> (${note})</span>`;
    const chips = [
      ...stats.records.map((r) => chip('📅', r, `${formatHoursNumber(r.hours)}h`)),
      ...stats.leaves.map((r) => chip('🌴', r, '請假，不計薪', 'opacity:0.75;')),
      ...stats.skipped.map((r) => chip('⚠️', r, `${r.label}，當天已有正式班次，沒有計入`, 'border:1px dashed #f59e0b;'))
    ];
    return chips.length > 0 ? chips.join('') : '<span class="small muted">此區間內尚無排班紀錄</span>';
  }

  function updateWorkingUserSalary(userId, field, rawVal) {
    const u = payrollWorkingUsers.find((x) => x.id === userId);
    if (!u) return;
    const trimmed = String(rawVal || '').trim();
    if (trimmed === '') {
      u[field] = null;
    } else {
      const num = Math.max(0, Number(trimmed));
      u[field] = isNaN(num) ? null : num;
    }
    recalculateAndRenderPayroll();
  }

  function updateWorkingUserJobType(userId, newJobType) {
    const u = payrollWorkingUsers.find((x) => x.id === userId);
    if (!u) return;
    u.jobType = newJobType === 'fulltime' ? 'fulltime' : 'pt';
    recalculateAndRenderPayroll();
  }

  function togglePayrollShiftDetail(userId) {
    if (payrollExpandedUserIds.has(userId)) {
      payrollExpandedUserIds.delete(userId);
    } else {
      payrollExpandedUserIds.add(userId);
    }
    recalculateAndRenderPayroll();
  }

  function recalculateAndRenderPayroll() {
    const startInput = document.getElementById('payrollStartDate');
    const endInput = document.getElementById('payrollEndDate');
    const rangeBadge = document.getElementById('payrollRangeInfoBadge');
    const modeSelect = document.getElementById('payrollFulltimeMode');
    const defMonthlyInput = document.getElementById('payrollDefaultMonthly');
    const defHourlyInput = document.getElementById('payrollDefaultHourly');
    const includeUnconfCheck = document.getElementById('payrollIncludeUnconfirmed');

    if (!startInput || !endInput) return;

    let startStr = startInput.value;
    let endStr = endInput.value;
    if (!startStr || !endStr) return;

    if (startStr > endStr) {
      // 若開始日期晚於結束日期，自動交換
      const tmp = startStr;
      startStr = endStr;
      endStr = tmp;
      startInput.value = startStr;
      endInput.value = endStr;
    }

    const startD = new Date(startStr + 'T00:00:00');
    const endD = new Date(endStr + 'T23:59:59.999');
    const rangeStartMs = startD.getTime();
    const rangeEndMs = endD.getTime();

    const rangeDaysCount = Math.max(1, Math.round((new Date(endStr + 'T00:00:00') - startD) / 86400000) + 1);
    const daysInStartMonth = new Date(startD.getFullYear(), startD.getMonth() + 1, 0).getDate();

    if (rangeBadge) {
      rangeBadge.textContent = `共 ${rangeDaysCount} 天（當月 ${daysInStartMonth} 天）`;
    }

    const fulltimeMode = modeSelect ? modeSelect.value : 'prorated';
    const defaultMonthly = defMonthlyInput ? Math.max(0, Number(defMonthlyInput.value) || 0) : 32000;
    const isMinimumWageRate = fillDefaultHourlyRate(defHourlyInput, endStr);
    const defaultHourly = defHourlyInput ? Math.max(0, Number(defHourlyInput.value) || 0) : window.payrollConfigCache.defaultHourlyRate;
    const includeUnconfirmed = includeUnconfCheck ? includeUnconfCheck.checked : false;

    // 過濾掉系統管理員 Admin 與小幫手 bot，保留真實門市員工並依 order 排序
    const staffUsers = [...payrollWorkingUsers]
      .filter((u) => {
        const nameLower = String(u.name || '').toLowerCase();
        const emailLower = String(u.email || '').toLowerCase();
        if (emailLower === 'admin' || nameLower === 'admin') return false;
        if (emailLower === 'bot' || nameLower.includes('小幫手')) return false;
        return true;
      })
      .sort((a, b) => (a.order || 0) - (b.order || 0));

    const fulltimeUsers = [];
    const ptUsers = [];

    for (const u of staffUsers) {
      const jt = u.jobType || ((u.role === 'admin' || u.role === 'manager') ? 'fulltime' : 'pt');
      if (jt === 'fulltime') {
        fulltimeUsers.push(u);
      } else {
        ptUsers.push(u);
      }
    }

    const skippedList = [];   // 有登記但沒有計入的時段
    const unplannedList = []; // 有計入但還沒排成班次的時段
    const noteUnplanned = (u, stats) => {
      const describe = (r) => `${u.name} ${r.dateStr.slice(5).replace('-', '/')} ${r.startStr}~${r.endStr}`;
      skippedList.push(...stats.skipped.map(describe));
      unplannedList.push(...stats.unplanned.map(describe));
    };

    // 計算正職人員薪資
    let fulltimeSubtotalPay = 0;
    let fulltimeTotalHours = 0;
    let fulltimeTotalDays = 0;

    const fulltimeRowsHtml = [];
    for (const u of fulltimeUsers) {
      const stats = collectEmployeeShiftsInRange(u.id, rangeStartMs, rangeEndMs, includeUnconfirmed);
      noteUnplanned(u, stats);
      const effectiveMonthly = (typeof u.monthlySalary === 'number' && !isNaN(u.monthlySalary))
        ? u.monthlySalary
        : defaultMonthly;

      let estimatedPay = 0;
      let formulaDesc = '';
      if (fulltimeMode === 'full') {
        estimatedPay = Math.round(effectiveMonthly);
        formulaDesc = `固定月薪 $${effectiveMonthly.toLocaleString()}（不折算天數）`;
      } else if (fulltimeMode === 'workedDays') {
        estimatedPay = Math.round((effectiveMonthly / 30) * stats.workedDays);
        formulaDesc = `$${effectiveMonthly.toLocaleString()} ÷ 30天 × 出勤 ${stats.workedDays} 天`;
      } else {
        // prorated: 依區間天數比例折算
        if (rangeDaysCount === daysInStartMonth) {
          estimatedPay = Math.round(effectiveMonthly);
        } else {
          estimatedPay = Math.round(effectiveMonthly * (rangeDaysCount / daysInStartMonth));
        }
        formulaDesc = `$${effectiveMonthly.toLocaleString()} × (${rangeDaysCount}天 ÷ ${daysInStartMonth}天)`;
      }
      // 請假不計薪：月薪 ÷ 30 天 ÷ 8 小時 × 請假時數（依出勤天數計薪時，請假那天本來就沒有算）
      if (stats.leaveHours > 0 && fulltimeMode !== 'workedDays') {
        const deduction = Math.round((effectiveMonthly / 240) * stats.leaveHours);
        estimatedPay = Math.max(0, estimatedPay - deduction);
        formulaDesc += ` − 請假 ${formatHoursNumber(stats.leaveHours)} hr（月薪 ÷ 240 × 時數 = $${deduction.toLocaleString()}）`;
      }

      fulltimeSubtotalPay += estimatedPay;
      fulltimeTotalHours += stats.totalHours;
      fulltimeTotalDays += stats.workedDays;

      const isExpanded = payrollExpandedUserIds.has(u.id);
      fulltimeRowsHtml.push(`
        <tr>
          <td style="text-align:left;padding-left:12px;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong style="font-size:14px;">${safeText(u.name)}</strong>
              <select onchange="updateWorkingUserJobType('${u.id}', this.value)" style="width:auto !important;min-height:24px !important;padding:1px 6px !important;margin:0 !important;font-size:11px;border-radius:6px;background:rgba(59,130,246,0.15);color:#60a5fa;border:1px solid rgba(59,130,246,0.35);">
                <option value="fulltime" selected>🔵 正職</option>
                <option value="pt">🟢 改為 PT</option>
              </select>
            </div>
          </td>
          <td>
            <div style="display:flex;align-items:center;justify-content:center;gap:4px;">
              <span class="small muted">$</span>
              <input type="number" class="payroll-rate-input" min="0" step="500" value="${effectiveMonthly}" onchange="updateWorkingUserSalary('${u.id}', 'monthlySalary', this.value)" />
              <span class="small muted">/月</span>
            </div>
          </td>
          <td><strong>${stats.workedDays}</strong> 天${stats.leaveDays > 0 ? `<div class="small muted">請假 ${stats.leaveDays} 天</div>` : ''}</td>
          <td><strong>${formatHoursNumber(stats.totalHours)}</strong> hr</td>
          <td class="small muted">${formulaDesc}</td>
          <td style="text-align:right;padding-right:12px;font-size:15px;font-weight:900;color:#60a5fa;">
            NT$ ${estimatedPay.toLocaleString()}
          </td>
          <td>
            <button type="button" class="btn-small" onclick="togglePayrollShiftDetail('${u.id}')" style="width:auto !important;min-height:26px !important;padding:2px 8px !important;font-size:11px !important;">
              ${isExpanded ? '🔼 收起' : `📋 明細 (${stats.records.length + stats.leaves.length + stats.skipped.length})`}
            </button>
          </td>
        </tr>
      `);

      if (isExpanded) {
        const chipsHtml = buildPayrollDetailChips(stats);
        fulltimeRowsHtml.push(`
          <tr class="payroll-detail-row">
            <td colspan="7">
              <div style="font-size:12px;margin-bottom:4px;font-weight:700;color:#93c5fd;">📌 ${safeText(u.name)} 於 ${startStr} ~ ${endStr} 之排班明細（共 ${stats.records.length} 筆 / ${formatHoursNumber(stats.totalHours)} 小時）：</div>
              <div>${chipsHtml}</div>
            </td>
          </tr>
        `);
      }
    }

    if (fulltimeUsers.length === 0) {
      fulltimeRowsHtml.push(`<tr><td colspan="7" class="small muted" style="padding:16px;">目前無設定為「正職」之人員（可於員工列表或下方表格將職別切換為正職）</td></tr>`);
    } else {
      fulltimeRowsHtml.push(`
        <tr class="payroll-subtotal-row">
          <td style="text-align:left;padding-left:12px;color:#60a5fa;">🔵 正職小計（共 ${fulltimeUsers.length} 人）</td>
          <td>—</td>
          <td>共 ${fulltimeTotalDays} 人日</td>
          <td>共 ${formatHoursNumber(fulltimeTotalHours)} hr</td>
          <td class="small muted">正職區間預估薪資合計</td>
          <td style="text-align:right;padding-right:12px;font-size:16px;color:#60a5fa;">NT$ ${fulltimeSubtotalPay.toLocaleString()}</td>
          <td></td>
        </tr>
      `);
    }

    // 計算 PT 兼職人員薪資
    let ptSubtotalPay = 0;
    let ptTotalHours = 0;
    let ptTotalDays = 0;

    const ptRowsHtml = [];
    for (const u of ptUsers) {
      const stats = collectEmployeeShiftsInRange(u.id, rangeStartMs, rangeEndMs, includeUnconfirmed);
      noteUnplanned(u, stats);
      const effectiveHourly = (typeof u.hourlyRate === 'number' && !isNaN(u.hourlyRate))
        ? u.hourlyRate
        : defaultHourly;

      const estimatedPay = Math.round(stats.totalHours * effectiveHourly);
      const formulaDesc = `${formatHoursNumber(stats.totalHours)} hr × $${effectiveHourly.toLocaleString()}/hr`;

      ptSubtotalPay += estimatedPay;
      ptTotalHours += stats.totalHours;
      ptTotalDays += stats.workedDays;

      const isExpanded = payrollExpandedUserIds.has(u.id);
      ptRowsHtml.push(`
        <tr>
          <td style="text-align:left;padding-left:12px;">
            <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;">
              <strong style="font-size:14px;">${safeText(u.name)}</strong>
              <select onchange="updateWorkingUserJobType('${u.id}', this.value)" style="width:auto !important;min-height:24px !important;padding:1px 6px !important;margin:0 !important;font-size:11px;border-radius:6px;background:rgba(16,185,129,0.15);color:#34d399;border:1px solid rgba(16,185,129,0.35);">
                <option value="pt" selected>🟢 PT 兼職</option>
                <option value="fulltime">🔵 改為正職</option>
              </select>
            </div>
          </td>
          <td>
            <div style="display:flex;align-items:center;justify-content:center;gap:4px;">
              <span class="small muted">$</span>
              <input type="number" class="payroll-rate-input" min="0" step="5" value="${effectiveHourly}" onchange="updateWorkingUserSalary('${u.id}', 'hourlyRate', this.value)" />
              <span class="small muted">/hr</span>
            </div>
          </td>
          <td><strong>${stats.workedDays}</strong> 天${stats.leaveDays > 0 ? `<div class="small muted">請假 ${stats.leaveDays} 天</div>` : ''}</td>
          <td><strong>${formatHoursNumber(stats.totalHours)}</strong> hr</td>
          <td class="small muted">${formulaDesc}</td>
          <td style="text-align:right;padding-right:12px;font-size:15px;font-weight:900;color:#34d399;">
            NT$ ${estimatedPay.toLocaleString()}
          </td>
          <td>
            <button type="button" class="btn-small" onclick="togglePayrollShiftDetail('${u.id}')" style="width:auto !important;min-height:26px !important;padding:2px 8px !important;font-size:11px !important;">
              ${isExpanded ? '🔼 收起' : `📋 明細 (${stats.records.length + stats.leaves.length + stats.skipped.length})`}
            </button>
          </td>
        </tr>
      `);

      if (isExpanded) {
        const chipsHtml = buildPayrollDetailChips(stats);
        ptRowsHtml.push(`
          <tr class="payroll-detail-row">
            <td colspan="7">
              <div style="font-size:12px;margin-bottom:4px;font-weight:700;color:#6ee7b7;">📌 ${safeText(u.name)} 於 ${startStr} ~ ${endStr} 之排班明細（共 ${stats.records.length} 筆 / ${formatHoursNumber(stats.totalHours)} 小時）：</div>
              <div>${chipsHtml}</div>
            </td>
          </tr>
        `);
      }
    }

    if (ptUsers.length === 0) {
      ptRowsHtml.push(`<tr><td colspan="7" class="small muted" style="padding:16px;">目前無設定為「PT 兼職」之人員</td></tr>`);
    } else {
      ptRowsHtml.push(`
        <tr class="payroll-subtotal-row">
          <td style="text-align:left;padding-left:12px;color:#34d399;">🟢 PT 兼職小計（共 ${ptUsers.length} 人）</td>
          <td>—</td>
          <td>共 ${ptTotalDays} 人日</td>
          <td>共 ${formatHoursNumber(ptTotalHours)} hr</td>
          <td class="small muted">PT 區間預估薪資合計</td>
          <td style="text-align:right;padding-right:12px;font-size:16px;color:#34d399;">NT$ ${ptSubtotalPay.toLocaleString()}</td>
          <td></td>
        </tr>
      `);
    }

    const withOwnRate = (users, field) => users.filter((u) => typeof u[field] === 'number' && !isNaN(u[field]));
    renderPayrollNotices(skippedList, unplannedList, [
      ...(isMinimumWageRate ? [] : [{ who: 'PT 預設時薪', kind: 'hourly', amount: defaultHourly }]),
      ...withOwnRate(ptUsers, 'hourlyRate').map((u) => ({ who: `${u.name} 時薪`, kind: 'hourly', amount: u.hourlyRate })),
      { who: '正職預設月薪', kind: 'monthly', amount: defaultMonthly },
      ...withOwnRate(fulltimeUsers, 'monthlySalary').map((u) => ({ who: `${u.name} 月薪`, kind: 'monthly', amount: u.monthlySalary }))
    ], endStr);

    const ftBody = document.getElementById('payrollFulltimeTableBody');
    const ptBody = document.getElementById('payrollPtTableBody');
    if (ftBody) ftBody.innerHTML = fulltimeRowsHtml.join('');
    if (ptBody) ptBody.innerHTML = ptRowsHtml.join('');

    const ftBadge = document.getElementById('payrollFulltimeCountBadge');
    const ptBadge = document.getElementById('payrollPtCountBadge');
    if (ftBadge) ftBadge.textContent = `正職 ${fulltimeUsers.length} 人 ｜ 區間總工時 ${formatHoursNumber(fulltimeTotalHours)} hr`;
    if (ptBadge) ptBadge.textContent = `PT ${ptUsers.length} 人 ｜ 區間總工時 ${formatHoursNumber(ptTotalHours)} hr`;

    // 渲染三大總覽卡片
    const summaryEl = document.getElementById('payrollSummaryCards');
    const grandTotalPay = fulltimeSubtotalPay + ptSubtotalPay;
    const grandTotalHours = fulltimeTotalHours + ptTotalHours;
    if (summaryEl) {
      summaryEl.innerHTML = `
        <div class="payroll-summary-card card-fulltime">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-size:13px;font-weight:800;color:#60a5fa;">🔵 正職 (Full-time) 預估小計</span>
            <span class="tag" style="background:rgba(59,130,246,0.2);color:#93c5fd;font-size:11px;">${fulltimeUsers.length} 位正職</span>
          </div>
          <div class="payroll-summary-amount" style="color:#60a5fa;">NT$ ${fulltimeSubtotalPay.toLocaleString()}</div>
          <div class="small muted">區間排班：${fulltimeTotalDays} 人日 / 共 ${formatHoursNumber(fulltimeTotalHours)} 小時</div>
        </div>

        <div class="payroll-summary-card card-pt">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-size:13px;font-weight:800;color:#34d399;">🟢 PT 兼職 (Part-time) 預估小計</span>
            <span class="tag" style="background:rgba(16,185,129,0.2);color:#6ee7b7;font-size:11px;">${ptUsers.length} 位 PT</span>
          </div>
          <div class="payroll-summary-amount" style="color:#34d399;">NT$ ${ptSubtotalPay.toLocaleString()}</div>
          <div class="small muted">區間排班：${ptTotalDays} 人日 / 共 ${formatHoursNumber(ptTotalHours)} 小時</div>
        </div>

        <div class="payroll-summary-card card-total">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span style="font-size:13px;font-weight:800;color:#fbbf24;">💰 區間預估總薪資（正職 + PT）</span>
            <span class="tag" style="background:rgba(245,158,11,0.2);color:#fde68a;font-size:11px;">${startStr.slice(5)} ~ ${endStr.slice(5)} (${rangeDaysCount}天)</span>
          </div>
          <div class="payroll-summary-amount" style="color:#fbbf24;">NT$ ${grandTotalPay.toLocaleString()}</div>
          <div class="small muted">全店總排班工時：${formatHoursNumber(grandTotalHours)} 小時（正職與 PT 已分開計算）</div>
        </div>
      `;
    }
  }

  async function saveAllPayrollSettings() {
    if (!hasCurrentUserPerm('viewPayroll')) {
      alert('⚠️ 權限不足：您的帳號尚未開啟「預估薪資試算」權限');
      return;
    }

    const modeSelect = document.getElementById('payrollFulltimeMode');
    const defMonthlyInput = document.getElementById('payrollDefaultMonthly');
    const defHourlyInput = document.getElementById('payrollDefaultHourly');
    const includeUnconfCheck = document.getElementById('payrollIncludeUnconfirmed');

    const newConfig = {
      defaultMonthlySalary: defMonthlyInput ? Math.max(0, Number(defMonthlyInput.value) || 0) : 32000,
      defaultHourlyRate: defHourlyInput ? Math.max(0, Number(defHourlyInput.value) || 0) : window.payrollConfigCache.defaultHourlyRate,
      fulltimeCalcMode: modeSelect ? modeSelect.value : 'prorated',
      includeUnconfirmed: includeUnconfCheck ? includeUnconfCheck.checked : false,
      excludeSystemAccounts: true
    };

    const userSalaries = payrollWorkingUsers.map((u) => ({
      id: u.id,
      jobType: u.jobType || 'pt',
      monthlySalary: typeof u.monthlySalary === 'number' ? u.monthlySalary : null,
      hourlyRate: typeof u.hourlyRate === 'number' ? u.hourlyRate : null
    }));

    try {
      const res = await fetch('/api/payroll-config', {
        method: 'POST',
        headers: getAuthHeadersForPayroll(),
        body: JSON.stringify({
          config: newConfig,
          userSalaries
        })
      });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (data && data.config) {
        window.payrollConfigCache = { ...window.payrollConfigCache, ...data.config };
      }
      if (data && Array.isArray(data.users)) {
        payrollWorkingUsers = data.users;
      }

      // 同步左側 Admin 抽屜欄位與員工列表
      const drawerMonthly = document.getElementById('adminDefaultMonthlySalary');
      const drawerHourly = document.getElementById('adminDefaultHourlyRate');
      if (drawerMonthly) drawerMonthly.value = window.payrollConfigCache.defaultMonthlySalary;
      if (drawerHourly) drawerHourly.value = window.payrollConfigCache.defaultHourlyRate;
      if (typeof renderAdminUsers === 'function') {
        await renderAdminUsers();
      }

      recalculateAndRenderPayroll();
      alert('✅ 已成功儲存所有正職月薪、PT 時薪與區間計薪規則！');
    } catch (err) {
      alert('儲存薪資設定失敗：' + err.message);
    }
  }

  window.loadPayrollConfigIfNeeded = loadPayrollConfigIfNeeded;
  window.saveAdminDefaultSalaryFromDrawer = saveAdminDefaultSalaryFromDrawer;
  window.openPayrollModal = openPayrollModal;
  window.closePayrollModal = closePayrollModal;
  window.setPayrollQuickRange = setPayrollQuickRange;
  window.recalculateAndRenderPayroll = recalculateAndRenderPayroll;
  window.updateWorkingUserSalary = updateWorkingUserSalary;
  window.updateWorkingUserJobType = updateWorkingUserJobType;
  window.togglePayrollShiftDetail = togglePayrollShiftDetail;
  window.saveAllPayrollSettings = saveAllPayrollSettings;

  function initDemandAndAlertHooks() {
    const btnOpen = document.getElementById('btnOpenDemandModal');
    if (btnOpen) btnOpen.onclick = openDemandConfigModal;

    const btnClose = document.getElementById('demandConfigClose');
    if (btnClose) btnClose.onclick = closeDemandConfigModal;

    const btnCancel = document.getElementById('btnCancelDemandConfig');
    if (btnCancel) btnCancel.onclick = closeDemandConfigModal;

    const btnSave = document.getElementById('btnSaveDemandConfig');
    if (btnSave) btnSave.onclick = saveDemandConfigFromUI;

    const overlay = document.getElementById('demandConfigOverlay');
    if (overlay) {
      overlay.addEventListener('click', (e) => {
        if (e.target === overlay) closeDemandConfigModal();
      });
    }

    const payrollOverlay = document.getElementById('payrollModalOverlay');
    if (payrollOverlay) {
      payrollOverlay.addEventListener('click', (e) => {
        if (e.target === payrollOverlay) closePayrollModal();
      });
    }

    const tunnelOverlay = document.getElementById('tunnelSettingsOverlay');
    if (tunnelOverlay) {
      tunnelOverlay.addEventListener('click', (e) => {
        if (e.target === tunnelOverlay) closeTunnelSettingsModal();
      });
    }

    syncDemandsFromServer();
    scheduleEvaluateAlerts();
    refreshTunnelStatusUI();
    initRealtimeSyncEngine();
  }

  // ==========================================================================
  // 🌐 階段二：外網連線控制台 (Cloudflare Tunnel + QR Code) & ⚙️ 視覺化系統設定
  // ==========================================================================
  let latestTunnelSnapshot = null;
  let latestSystemSettings = null;
  let tunnelUptimeInterval = null;

  function formatDurationHMS(totalSec) {
    const s = Math.max(0, Math.floor(Number(totalSec) || 0));
    const hrs = Math.floor(s / 3600);
    const mins = Math.floor((s % 3600) / 60);
    const secs = s % 60;
    const pad = n => String(n).padStart(2, '0');
    return `${pad(hrs)}:${pad(mins)}:${pad(secs)}`;
  }

  function renderNotifyResultChips(notifyRes) {
    const container = document.getElementById('tunnelNotifySummary');
    if (!container) return;
    if (!notifyRes) {
      container.innerHTML = `<div class="tunnel-notify-chip"><span class="small muted">尚無推播紀錄，點擊右上方按鈕可立即推播</span></div>`;
      return;
    }

    const mkItem = (label, item) => {
      if (!item || !item.configured) {
        return `<div class="tunnel-notify-chip">
          <strong>${label}</strong>
          <span class="small muted">⚪ 尚未設定</span>
        </div>`;
      }
      if (item.ok) {
        return `<div class="tunnel-notify-chip ok">
          <strong>${label}</strong>
          <span style="color:#34d399;font-weight:700;">✅ 已同步 (${item.status || 200})</span>
        </div>`;
      }
      return `<div class="tunnel-notify-chip fail">
        <strong>${label}</strong>
        <span style="color:#f87171;font-weight:700;">❌ ${safeText(item.error || '同步失敗')}</span>
      </div>`;
    };

    container.innerHTML =
      mkItem('💬 LINE 官方後台', notifyRes.lineWebhookEndpoint) +
      mkItem('🔗 Make / Webhook', notifyRes.makeWebhook) +
      mkItem('☁️ 雲端資料庫', notifyRes.cloudSync);
  }

  function renderTunnelSnapshotToUI(snap) {
    if (!snap) return;
    latestTunnelSnapshot = snap;

    const status = snap.status || 'disconnected';
    const isDnsPending = status === 'connected' && snap.dnsReady === false;
    const isDnsTimeout = isDnsPending && snap.dnsStatus === 'timeout';
    const isFullyConnected = status === 'connected' && !isDnsPending;
    const hdrBtn = document.getElementById('btnOpenTunnelModal');
    if (hdrBtn) {
      hdrBtn.classList.remove('is-connected', 'is-starting', 'is-disconnected', 'is-error');
      const dot = hdrBtn.querySelector('.tunnel-dot');
      const txt = hdrBtn.querySelector('.tunnel-btn-text');
      if (dot) dot.classList.remove('is-connected', 'is-starting', 'is-disconnected', 'is-error');

      if (isFullyConnected) {
        hdrBtn.classList.add('is-connected');
        if (dot) dot.classList.add('is-connected');
        if (txt) txt.textContent = '外網已連線';
      } else if (isDnsPending) {
        hdrBtn.classList.add('is-starting');
        if (dot) dot.classList.add('is-starting');
        if (txt) txt.textContent = isDnsTimeout ? 'DNS 延遲中' : 'DNS 生效中...';
      } else if (status === 'starting') {
        hdrBtn.classList.add('is-starting');
        if (dot) dot.classList.add('is-starting');
        if (txt) txt.textContent = '連線中...';
      } else if (status === 'error') {
        hdrBtn.classList.add('is-error');
        if (dot) dot.classList.add('is-error');
        if (txt) txt.textContent = '外網異常';
      } else {
        hdrBtn.classList.add('is-disconnected');
        if (dot) dot.classList.add('is-disconnected');
        if (txt) txt.textContent = '外網未開';
      }
    }

    const card = document.getElementById('tunnelStatusCard');
    const cardDot = document.getElementById('tunnelCardDot');
    const cardStatusText = document.getElementById('tunnelCardStatusText');
    const cardMetaText = document.getElementById('tunnelCardMetaText');
    const btnStart = document.getElementById('btnTunnelStart');
    const btnRestart = document.getElementById('btnTunnelRestart');
    const btnStop = document.getElementById('btnTunnelStop');
    const connectedBox = document.getElementById('tunnelConnectedBox');
    const dnsPendingBanner = document.getElementById('tunnelDnsPendingBanner');
    const dnsPendingDesc = document.getElementById('tunnelDnsPendingDesc');

    if (card) {
      card.classList.remove('is-connected', 'is-error');
      if (isFullyConnected) card.classList.add('is-connected');
      else if (status === 'error') card.classList.add('is-error');
    }
    if (cardDot) {
      cardDot.classList.remove('is-connected', 'is-starting', 'is-disconnected', 'is-error');
      const dotState = isFullyConnected ? 'connected' : (status === 'starting' || isDnsPending) ? 'starting' : status === 'error' ? 'error' : 'disconnected';
      cardDot.classList.add(`is-${dotState}`);
    }

    if (cardStatusText) {
      if (isFullyConnected) cardStatusText.textContent = '🟢 外網穿透已連線（DNS 已生效，員工手機可直接掃碼連入）';
      else if (isDnsTimeout) cardStatusText.textContent = '🟠 通道已建立，但 Cloudflare DNS 尚未回應（建議點擊換新網址）';
      else if (isDnsPending) cardStatusText.textContent = '🟡 通道已建立，正在等待 Cloudflare DNS 生效中…';
      else if (status === 'starting') cardStatusText.textContent = '🟡 正在建立 Cloudflare 安全穿透隧道...';
      else if (status === 'error') cardStatusText.textContent = '🔴 外網穿透啟動失敗';
      else cardStatusText.textContent = '⚪ 外網未開啟（目前僅限店內電腦 / 同網域存取）';
    }

    if (cardMetaText) {
      if (status === 'connected') {
        const modeLabel = snap.tunnelKind === 'named'
          ? '固定網域 (Named Tunnel)'
          : (snap.mode === 'adopted' ? '已接管現有程序 (Quick)' : '系統內建託管 (Quick)');
        const dnsBadge = isFullyConnected
          ? '<span style="color:#34d399;font-weight:700;">DNS 已生效</span>'
          : (isDnsTimeout
            ? '<span style="color:#f97316;font-weight:700;">DNS 逾時未回應</span>'
            : '<span style="color:#f59e0b;font-weight:700;">等待 DNS 發布中…</span>');
        const sec = snap.startedAt ? Math.floor((Date.now() - new Date(snap.startedAt).getTime()) / 1000) : (snap.uptimeSec || 0);
        cardMetaText.innerHTML = `模式：<strong>${modeLabel}</strong> ｜ 狀態：${dnsBadge} ｜ PID：<code>${snap.pid || '-'}</code> ｜ 已運行：<code id="tunnelLiveUptime">${formatDurationHMS(sec)}</code>`;
      } else if (status === 'error') {
        cardMetaText.innerHTML = `<span style="color:#f87171;">❌ ${safeText(snap.lastError || '無法連接 Cloudflare 節點，請確認店內網路')}</span>`;
      } else if (status === 'starting') {
        cardMetaText.textContent = '⏳ 正在連接 Cloudflare Edge 節點並建立安全穿透，約需 2～5 秒...';
      } else {
        cardMetaText.textContent = '點擊右側「🚀 一鍵開啟外網連線」即可產生加密外網入口與員工掃碼 QR Code。';
      }
    }

    if (btnStart) {
      btnStart.style.display = (status === 'disconnected' || status === 'error') ? 'inline-flex' : 'none';
      btnStart.disabled = status === 'starting';
    }
    if (btnRestart) {
      btnRestart.style.display = status === 'connected' ? 'inline-flex' : 'none';
      btnRestart.textContent = snap.tunnelKind === 'named' ? '🔄 重新連線' : '🔄 換新網址';
    }
    if (btnStop) btnStop.style.display = (status === 'connected' || status === 'starting') ? 'inline-flex' : 'none';

    if (dnsPendingBanner) {
      dnsPendingBanner.style.display = isDnsPending ? 'block' : 'none';
      if (dnsPendingDesc) {
        dnsPendingDesc.innerHTML = isDnsTimeout
          ? 'Cloudflare DNS 超過 6 分鐘仍未解析到此網址（可能為免費 Quick Tunnel 暫時異常），建議點擊上方「🔄 換新網址」重取新網址，或改用固定網域 Named Tunnel。'
          : (snap.tunnelKind === 'named'
            ? '正在確認固定網域 DNS 解析狀態，請確認 Cloudflare Zero Trust 已建立對應 Public Hostname 指向 <code>http://127.0.0.1:3000</code>。'
            : '免費 <code>trycloudflare.com</code> 網址偶爾需 1～4 分鐘完成 DNS 發布；生效後會自動轉綠燈並同步推播至 LINE Webhook（建議等轉綠燈後再掃碼，避免手機快取「找不到網站」）。');
      }
    }

    if (connectedBox) {
      if (status === 'connected' && snap.publicUrl) {
        connectedBox.style.display = 'block';
        const pubInp = document.getElementById('tunnelPublicUrlInput');
        const whInp = document.getElementById('tunnelWebhookUrlInput');
        const openLinkBtn = document.getElementById('tunnelOpenLinkBtn');
        const qrImg = document.getElementById('tunnelQrImage');
        const qrPlaceholder = document.getElementById('tunnelQrPlaceholder');

        if (pubInp) pubInp.value = snap.publicUrl;
        if (whInp) whInp.value = snap.webhookUrl || `${snap.publicUrl}/api/webhook/line`;
        if (openLinkBtn) openLinkBtn.href = snap.publicUrl;

        if (qrImg && snap.qrDataUrl) {
          qrImg.src = snap.qrDataUrl;
          qrImg.style.display = 'block';
          if (qrPlaceholder) qrPlaceholder.style.display = 'none';
        } else if (qrImg) {
          qrImg.style.display = 'none';
          if (qrPlaceholder) qrPlaceholder.style.display = 'block';
        }

        renderNotifyResultChips(snap.lastNotifyResult);
      } else {
        connectedBox.style.display = 'none';
      }
    }

    const debugEl = document.getElementById('tunnelDebugInfo');
    if (debugEl) {
      debugEl.textContent = `執行檔路徑：${snap.binaryPath || 'cloudflared'}`;
    }
    const logsEl = document.getElementById('tunnelLogsPre');
    if (logsEl) {
      const lines = Array.isArray(snap.recentLogs) ? snap.recentLogs : [];
      logsEl.textContent = lines.length > 0 ? lines.join('\n') : '(尚無系統託管日誌，或目前正在接管外部既有 cloudflared 程序)';
    }
  }

  async function refreshTunnelStatusUI() {
    try {
      const headers = getAuthHeadersForPayroll();
      if (!headers.Authorization) return null;
      const res = await fetch('/api/tunnel/status?_t=' + Date.now(), { headers, cache: 'no-store' });
      if (!res.ok) return null;
      const snap = await res.json();
      renderTunnelSnapshotToUI(snap);
      return snap;
    } catch (e) {
      return null;
    }
  }

  async function loadDbInfoIntoSettingsTab() {
    const banner = document.getElementById('sqliteDbInfoBanner');
    const badge = document.getElementById('sqliteDbModeBadge');
    if (!banner) return;
    try {
      const res = await fetch('/api/system/db-info?_t=' + Date.now(), {
        headers: getAuthHeadersForPayroll(),
        cache: 'no-store'
      });
      if (!res.ok) return;
      const info = await res.json();
      if (badge) badge.textContent = `${info.engine || 'better-sqlite3'} (${String(info.journalMode || 'WAL').toUpperCase()})`;
      const sizeKb = ((Number(info.fileSizeBytes) || 0) / 1024).toFixed(1);
      const c = info.counts || {};
      banner.innerHTML =
        `📂 資料庫路徑：<code>${safeText(info.dbPath)}</code> (${sizeKb} KB)<br>` +
        `📊 已保存紀錄：員工 <strong>${c.users ?? 0}</strong> ｜ 正式班次 <strong>${c.shifts ?? 0}</strong> ｜ 可上班 <strong>${c.availabilities ?? 0}</strong> ｜ 系統設定 <strong>${c.systemSettings ?? 0}</strong> ｜ 雲端發布紀錄 <strong>${c.publishedRosters ?? 0}</strong>` +
        renderBackupLine(info.backup);
    } catch (e) {}
  }

  // 自動備份狀態：備份失敗要看得到，不能默默壞掉
  function renderBackupLine(backup) {
    if (!backup) return '';
    if (backup.lastError) {
      return `<br><span style="color:#f87171;font-weight:700;">⛔ 自動備份失敗：${safeText(backup.lastError)}</span>`;
    }
    if (!backup.latestAt) return '<br>🛟 自動備份：還沒有備份，有資料後一小時內會自動建立';
    const when = new Date(backup.latestAt).toLocaleString('zh-TW', { hour12: false });
    return `<br>🛟 自動備份：最近一次 <strong>${when}</strong>，共 ${backup.count} 份（每天一份，保留最近 ${backup.keep} 份）<br>📁 備份位置：<code>${safeText(backup.dir)}</code>`;
  }

  async function loadLatestPublishedStatusUI() {
    const txtEl = document.getElementById('cloudPublishStatusText');
    const previewLink = document.getElementById('publishedRosterPreviewLink');
    if (!txtEl) return;
    try {
      const res = await fetch('/api/roster/published?_t=' + Date.now(), {
        headers: getAuthHeadersForPayroll(),
        cache: 'no-store'
      });
      if (!res.ok) return;
      const data = await res.json();
      const latest = data && Array.isArray(data.records) ? data.records[0] : null;
      if (!latest) {
        txtEl.innerHTML = '☁️ 尚未發布最終班表，排班確認後可點擊右側按鈕一鍵發布上雲端';
        if (previewLink) {
          previewLink.href = '#';
          previewLink.style.display = 'none';
        }
        return;
      }
      if (previewLink) {
        previewLink.href = latest.sharePath || '/api/public/published-roster';
        previewLink.style.display = 'inline-flex';
      }
      const statusLabel = latest.cloudStatus === 'cloud_synced'
        ? '<span style="color:#34d399;font-weight:800;">✅ 已同步上雲端</span>'
        : (latest.cloudStatus === 'local_saved_no_cloud_url'
          ? '<span style="color:#60a5fa;font-weight:800;">💾 已存本機發布庫 (未填雲端網址)</span>'
          : '<span style="color:#fbbf24;font-weight:800;">⚠️ 本機已存，雲端同步失敗</span>');
      const timeStr = new Date(latest.createdAt).toLocaleString('zh-TW', { hour12: false });
      txtEl.innerHTML = `最近發布：<strong>${safeText(latest.rangeLabel)}</strong>（共 ${latest.totalShifts} 班）｜ ${statusLabel} ｜ 🕒 ${timeStr}`;
    } catch (e) {}
  }

  async function publishRosterToCloud(scope = 'week') {
    const btnWeek = document.getElementById('btnPublishCloudRoster');
    const btnMonth = document.getElementById('btnPublishMonthCloudRoster');
    const txtEl = document.getElementById('cloudPublishStatusText');

    let payload = { scope };
    if (scope === 'week' && typeof window.getExportWeekRange === 'function') {
      const wk = window.getExportWeekRange();
      payload = { scope: 'week', startDate: wk.startDate, endDate: wk.endDate, rangeLabel: wk.rangeLabel };
    } else if (scope === 'month') {
      const refDate = (window.calendar && window.calendar.getDate) ? window.calendar.getDate() : new Date();
      const y = refDate.getFullYear();
      const m = refDate.getMonth();
      const pad = n => String(n).padStart(2, '0');
      const startDate = `${y}-${pad(m + 1)}-01`;
      const lastDay = new Date(y, m + 1, 0).getDate();
      const endDate = `${y}-${pad(m + 1)}-${pad(lastDay)}`;
      payload = { scope: 'month', startDate, endDate, rangeLabel: `${y} 年 ${m + 1} 月整月 (${startDate} ～ ${endDate})` };
    }

    if (btnWeek) btnWeek.disabled = true;
    if (btnMonth) btnMonth.disabled = true;
    if (txtEl) txtEl.innerHTML = '⏳ 正在整理確定班表快照並同步至雲端...';

    try {
      const res = await fetch('/api/roster/publish-cloud', {
        method: 'POST',
        headers: getAuthHeadersForPayroll(),
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '發布班表失敗');

      await loadLatestPublishedStatusUI();
      if (hasCurrentUserPerm('manageSystem') || hasCurrentUserPerm('manageTunnel')) {
        await loadDbInfoIntoSettingsTab();
      }

      const pr = data.pushResults || {};
      const lines = [
        `✅ 已成功建立最終確認班表快照（區間：${data.record.rangeLabel}，共 ${data.record.totalShifts} 班次）！`,
        `• 本機 SQLite 發布庫：已保存`
      ];
      if (pr.cloud && pr.cloud.configured) {
        lines.push(`• 雲端資料庫：${pr.cloud.ok ? '✅ 同步成功 (' + pr.cloud.status + ')' : '❌ 失敗 (' + (pr.cloud.error || 'Error') + ')'}`);
      } else {
        lines.push(`• 雲端資料庫：⚪ 尚未設定 cloud_sync_url / firebase_config（可於「外網連線與系統設定 -> ⚙️ 系統設定」填寫）`);
      }
      if (pr.makeWebhook && pr.makeWebhook.configured) {
        lines.push(`• Make / LINE Webhook：${pr.makeWebhook.ok ? '✅ 已推播通知' : '❌ 失敗 (' + (pr.makeWebhook.error || 'Error') + ')'}`);
      }
      alert(lines.join('\n'));
    } catch (err) {
      await loadLatestPublishedStatusUI();
      alert(`❌ 發布最終班表失敗：${err.message}`);
    } finally {
      if (btnWeek) btnWeek.disabled = false;
      if (btnMonth) btnMonth.disabled = false;
    }
  }

  window.publishRosterToCloud = publishRosterToCloud;
  window.loadLatestPublishedStatusUI = loadLatestPublishedStatusUI;

  let aiInstallerPollTimer = null;

  function formatBytesMB(bytes) {
    const n = Number(bytes) || 0;
    return (n / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function selectDiscoveredLocalModel(provider, modelName) {
    const provEl = document.getElementById('sysSetAiProvider');
    const modEl = document.getElementById('sysSetAiModel');
    const urlEl = document.getElementById('sysSetAiApiBaseUrl');
    if (provEl) provEl.value = provider === 'lmStudio' ? 'openai_compatible' : 'ollama';
    if (modEl) modEl.value = modelName || '';
    if (urlEl) {
      urlEl.value = provider === 'lmStudio'
        ? 'http://127.0.0.1:1234/v1/chat/completions'
        : 'http://127.0.0.1:11434/v1/chat/completions';
    }
    if (typeof onAiProviderSelectChange === 'function') onAiProviderSelectChange();
  }

  function renderLocalModelInstallerUI(installState) {
    const box = document.getElementById('aiLocalOneClickBox');
    if (!box || !installState) return;
    const btnStart = document.getElementById('btnInstallLocalAiModel');
    const btnCancel = document.getElementById('btnCancelLocalAiInstall');
    const wrap = document.getElementById('aiInstallerProgressWrap');
    const stageEl = document.getElementById('aiInstallerStageText');
    const metaEl = document.getElementById('aiInstallerMetaText');
    const barEl = document.getElementById('aiInstallerProgressBar');
    const rtBadge = document.getElementById('aiInstallerRuntimeBadge');

    const busy = ['downloading_runtime', 'extracting_runtime', 'downloading_model', 'starting_engine'].includes(installState.status);
    if (btnStart) {
      btnStart.disabled = busy;
      btnStart.textContent = busy ? '⏳ 安裝進行中...' : '📥 一鍵下載並啟用';
    }
    if (btnCancel) btnCancel.style.display = busy ? 'inline-block' : 'none';
    if (rtBadge) {
      const installedIds = Array.isArray(installState.installedModelIds) ? installState.installedModelIds : [];
      if (busy) {
        rtBadge.textContent = `⏳ ${installState.percent || 0}%`;
        rtBadge.style.color = '#60a5fa';
      } else if (installedIds.length > 0 && installState.hasRuntimeBinary) {
        rtBadge.textContent = `✅ 已安裝：${installedIds.join(', ')}`;
        rtBadge.style.color = '#34d399';
      } else {
        rtBadge.textContent = `執行檔環境：${installState.runtimeVariant || '自動偵測'}`;
        rtBadge.style.color = 'var(--text-muted)';
      }
    }

    const showWrap = busy || installState.status === 'completed' || installState.status === 'error' || installState.status === 'canceled';
    if (wrap) wrap.style.display = showWrap ? 'block' : 'none';
    if (stageEl) {
      stageEl.textContent = installState.stageLabel || '準備中...';
      stageEl.style.color = installState.status === 'error'
        ? '#f87171'
        : (installState.status === 'completed' ? '#34d399' : '#e9d5ff');
    }
    if (barEl) barEl.style.width = `${Math.min(100, Math.max(0, Number(installState.percent) || 0))}%`;
    if (metaEl) {
      const tot = Number(installState.totalBytes) || 0;
      const dl = Number(installState.downloadedBytes) || 0;
      const spd = Number(installState.speedMBps) || 0;
      if (tot > 0 && busy) {
        metaEl.textContent = `${installState.percent || 0}% (${formatBytesMB(dl)} / ${formatBytesMB(tot)}${spd > 0 ? ` · ${spd} MB/s` : ''})`;
      } else {
        metaEl.textContent = `${installState.percent || 0}%`;
      }
    }

    if (busy) {
      if (!aiInstallerPollTimer) {
        aiInstallerPollTimer = setInterval(pollLocalAiInstallerStatus, 700);
      }
    } else if (aiInstallerPollTimer) {
      clearInterval(aiInstallerPollTimer);
      aiInstallerPollTimer = null;
    }
  }

  async function pollLocalAiInstallerStatus() {
    try {
      const res = await fetch('/api/ai/local-installer/status?_t=' + Date.now(), {
        headers: getAuthHeadersForPayroll(),
        cache: 'no-store'
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.installState) {
        renderLocalModelInstallerUI(data.installState);
        if (data.installState.status === 'completed') {
          await loadSystemSettingsIntoForm();
          if (typeof refreshAiStatusBadge === 'function') refreshAiStatusBadge();
        }
      }
    } catch (e) {}
  }

  async function startLocalAiModelInstall() {
    const modelId = document.getElementById('sysSetInstallerModelId')?.value || 'qwen2.5-3b';
    const btnStart = document.getElementById('btnInstallLocalAiModel');
    if (btnStart) { btnStart.disabled = true; btnStart.textContent = '⏳ 啟動下載...'; }
    try {
      const res = await fetch('/api/ai/local-installer/start', {
        method: 'POST',
        headers: getAuthHeadersForPayroll(),
        body: JSON.stringify({ modelId })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || '無法啟動下載安裝');
      }
      renderLocalModelInstallerUI(data.installState);
    } catch (err) {
      alert(`❌ 本地 AI 下載失敗：${err.message}`);
      if (btnStart) { btnStart.disabled = false; btnStart.textContent = '📥 一鍵下載並啟用'; }
    }
  }

  async function cancelLocalAiModelInstall() {
    try {
      const res = await fetch('/api/ai/local-installer/cancel', {
        method: 'POST',
        headers: getAuthHeadersForPayroll()
      });
      const data = await res.json();
      if (data && data.installState) renderLocalModelInstallerUI(data.installState);
    } catch (e) {}
  }

  function openSettingsToInstallAi() {
    const aiModal = document.getElementById('aiShiftModalOverlay');
    if (aiModal && typeof hideModal === 'function') hideModal(aiModal);
    openTunnelSettingsModal('settings').then(() => {
      const box = document.getElementById('aiLocalOneClickBox');
      if (box && typeof box.scrollIntoView === 'function') {
        box.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    });
  }

  function renderAiStatusInSettings(aiStatus, settings) {
    const badge = document.getElementById('sysSetAiStatusBadge');
    const hint = document.getElementById('sysSetAiLocalHint');
    const discBox = document.getElementById('sysSetDiscoveredModelsBox');
    if (badge && aiStatus) {
      if (aiStatus.readyForChat) {
        badge.style.background = 'rgba(16,185,129,0.16)';
        badge.style.color = '#34d399';
        badge.textContent = `🟢 已啟用：${aiStatus.activeLabel || aiStatus.activeEngine}`;
      } else {
        badge.style.background = 'rgba(245,158,11,0.16)';
        badge.style.color = '#fbbf24';
        badge.textContent = '🟡 僅規則排班引擎（未連線對話模型）';
      }
    }
    if (hint && aiStatus) {
      const hasKeyTag = settings && settings.has_ai_api_key ? ' · 🔐 已加密保存 API Key' : '';
      const localSummary = aiStatus.hasLocalModelFile
        ? `✅ 偵測到本地模型：<code>${safeText(aiStatus.localModelFile)}</code>${aiStatus.hasLocalServerBinary ? '（含啟動器）' : '（⚠️ 缺少 llama-server 執行檔）'}`
        : `📁 外掛本地模型建議存放目錄：<code>${safeText(aiStatus.preferredUserDataQwenDir || aiStatus.localModelDir)}</code>（免重裝即可沿用；或點下方直接一鍵下載）`;
      hint.innerHTML = `${localSummary}${hasKeyTag}`;
    }
    if (discBox && aiStatus && aiStatus.discoveredModels) {
      const ollamaList = Array.isArray(aiStatus.discoveredModels.ollama) ? aiStatus.discoveredModels.ollama : [];
      const lmList = Array.isArray(aiStatus.discoveredModels.lmStudio) ? aiStatus.discoveredModels.lmStudio : [];
      const chipEntries = [
        ...ollamaList.map((m) => ({ provider: 'ollama', model: String(m), label: `🦙 Ollama: ${m}` })),
        ...lmList.map((m) => ({ provider: 'lmStudio', model: String(m), label: `💻 LM Studio: ${m}` }))
      ];
      if (chipEntries.length > 0) {
        discBox.style.display = 'block';
        const wrap = document.createElement('div');
        wrap.style.cssText = 'display:flex;flex-wrap:wrap;gap:6px;margin-top:4px;';
        chipEntries.forEach(({ provider, model, label }) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'ai-chip';
          btn.textContent = label;
          btn.addEventListener('click', () => selectDiscoveredLocalModel(provider, model));
          wrap.appendChild(btn);
        });
        discBox.replaceChildren(document.createTextNode('🔍 已自動偵測到本機其它本地模型（點擊可帶入）：'), wrap);
      } else {
        discBox.style.display = 'none';
      }
    }
    if (aiStatus && aiStatus.installerState) {
      renderLocalModelInstallerUI(aiStatus.installerState);
    }
  }

  function onAiProviderSelectChange() {
    const provider = document.getElementById('sysSetAiProvider')?.value || 'auto';
    const modelInput = document.getElementById('sysSetAiModel');
    const urlInput = document.getElementById('sysSetAiApiBaseUrl');
    const placeholders = {
      auto: { model: '留空自動依實際引擎（如 gemini-2.5-flash / qwen2.5:3b）', url: '留空自動偵測，或填自訂端點網址' },
      local_qwen: { model: '留空自動偵測 .gguf 檔名（例如 Qwen2.5-3B-Instruct）', url: '預設 http://127.0.0.1:8080/v1/chat/completions' },
      ollama: { model: '例如：qwen2.5:3b 或 qwen2.5:7b', url: '預設 http://127.0.0.1:11434/v1/chat/completions' },
      gemini: { model: '例如：gemini-2.5-flash', url: '留空自動走 Google Gemini OpenAI 相容端點' },
      openai_compatible: { model: '例如：gpt-4o-mini / llama-3.3-70b-versatile', url: '例如：https://api.openai.com/v1/chat/completions' }
    };
    const p = placeholders[provider] || placeholders.auto;
    if (modelInput) modelInput.placeholder = p.model;
    if (urlInput) urlInput.placeholder = p.url;
  }

  async function testAiEngineConnection() {
    const btn = document.getElementById('btnTestAiEngine');
    const resEl = document.getElementById('sysSetAiTestResult');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 測試中...'; }
    if (resEl) resEl.innerHTML = '<span style="color:#60a5fa;">⏳ 正在發送測試請求至目前設定之 AI 引擎...</span>';
    try {
      const payload = {
        ai_provider: document.getElementById('sysSetAiProvider')?.value || 'auto',
        ai_model: document.getElementById('sysSetAiModel')?.value?.trim() || '',
        ai_api_key: document.getElementById('sysSetAiApiKey')?.value?.trim() || '',
        clear_ai_api_key: Boolean(document.getElementById('sysSetClearAiApiKey')?.checked),
        ai_api_base_url: document.getElementById('sysSetAiApiBaseUrl')?.value?.trim() || '',
        ai_local_dir: document.getElementById('sysSetAiLocalDir')?.value?.trim() || ''
      };
      const res = await fetch('/api/ai/test', {
        method: 'POST',
        headers: getAuthHeadersForPayroll(),
        body: JSON.stringify({ settings: payload })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || '測試連線失敗');
      }
      if (resEl) {
        resEl.innerHTML = `<span style="color:#34d399;font-weight:700;">✅ 測試成功！引擎：${safeText(data.label || data.provider)}（${data.latencyMs}ms）｜ 回應：「${safeText(data.reply)}」</span>`;
      }
    } catch (err) {
      if (resEl) {
        resEl.innerHTML = `<span style="color:#f87171;font-weight:700;">❌ ${safeText(err.message)}</span>`;
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🧪 測試 AI 連線'; }
    }
  }

  async function loadSystemSettingsIntoForm() {
    try {
      const res = await fetch('/api/system-settings?_t=' + Date.now(), {
        headers: getAuthHeadersForPayroll(),
        cache: 'no-store'
      });
      if (!res.ok) return;
      const data = await res.json();
      if (data && data.settings) {
        latestSystemSettings = data.settings;
        const s = data.settings;
        const setVal = (id, v) => { const el = document.getElementById(id); if (el) el.value = v || ''; };
        const setChk = (id, v) => { const el = document.getElementById(id); if (el) el.checked = Boolean(v); };

        setVal('sysSetStoreName', s.store_name || 'To me coffee');
        setVal('sysSetMakeWebhook', s.make_webhook_url || '');
        setVal('sysSetCloudSyncUrl', s.cloud_sync_url || '');
        setVal('sysSetFirebaseConfig', s.firebase_config || '');
        setVal('sysSetLineToken', '');
        setVal('sysSetLineSecret', '');
        setChk('sysSetAutoStartTunnel', s.auto_start_tunnel);
        setChk('sysSetAutoUpdateLine', s.auto_update_line_webhook !== false);
        setVal('sysSetCfTunnelHostname', s.cf_tunnel_hostname || '');
        setVal('sysSetCfTunnelToken', '');
        setChk('sysSetClearCfTunnelToken', false);

        const cfBadge = document.getElementById('sysSetCfTunnelBadge');
        if (cfBadge) {
          if (s.cf_tunnel_hostname && s.has_cf_tunnel_token) {
            cfBadge.style.background = 'rgba(16,185,129,0.16)';
            cfBadge.style.color = '#34d399';
            cfBadge.textContent = `🟢 已啟用固定網域：${s.cf_tunnel_hostname}`;
          } else if (s.cf_tunnel_hostname || s.has_cf_tunnel_token) {
            cfBadge.style.background = 'rgba(245,158,11,0.16)';
            cfBadge.style.color = '#f59e0b';
            cfBadge.textContent = '🟡 尚缺網域或 Token（需兩欄皆填才啟用固定網域）';
          } else {
            cfBadge.style.background = 'rgba(148,163,184,0.18)';
            cfBadge.style.color = 'var(--text-muted)';
            cfBadge.textContent = '⚪ 未設定（使用免費 trycloudflare.com）';
          }
        }

        setVal('sysSetAiProvider', s.ai_provider || 'auto');
        setVal('sysSetAiModel', s.ai_model || '');
        setVal('sysSetAiApiBaseUrl', s.ai_api_base_url || '');
        setVal('sysSetAiLocalDir', s.ai_local_dir || '');
        setVal('sysSetAiApiKey', '');
        setChk('sysSetClearAiApiKey', false);
        onAiProviderSelectChange();
        renderAiStatusInSettings(data.aiStatus, s);

        const storeTag = document.getElementById('tunnelModalStoreTag');
        if (storeTag) storeTag.textContent = `☕ ${s.store_name || 'To me coffee'}`;
        const qrCap = document.getElementById('tunnelQrStoreCaption');
        if (qrCap) qrCap.textContent = `☕ ${s.store_name || 'To me coffee'} 員工排班入口`;

        const lineBadge = document.getElementById('sysSetLineStatusBadge');
        if (lineBadge) {
          if (s.has_line_channel_token) {
            const botLabel = s.line_bot_name ? `${s.line_bot_name} (${s.line_basic_id || ''})` : '已設定';
            const ready = s.has_line_channel_secret;
            lineBadge.style.background = ready ? 'rgba(16,185,129,0.16)' : 'rgba(239,68,68,0.16)';
            lineBadge.style.color = ready ? '#34d399' : '#f87171';
            lineBadge.textContent = ready ? `🟢 已設定：${botLabel} · 已啟用簽章驗證` : `⛔ ${botLabel} · 還沒填 Channel Secret，小幫手停用中`;
          } else {
            lineBadge.style.background = 'rgba(148,163,184,0.18)';
            lineBadge.style.color = 'var(--text-muted)';
            lineBadge.textContent = '⚪ 尚未綁定 LINE Token';
          }
        }
      }
      if (data && data.tunnel) {
        renderTunnelSnapshotToUI(data.tunnel);
      }
    } catch (e) {
      console.warn('載入系統設定失敗：', e);
    }
  }

  function switchTunnelSettingsTab(tabName = 'tunnel') {
    const isSettings = tabName === 'settings';
    const tabTunnel = document.getElementById('tabBtnTunnel');
    const tabSettings = document.getElementById('tabBtnSettings');
    const panelTunnel = document.getElementById('tabPanelTunnel');
    const panelSettings = document.getElementById('tabPanelSettings');

    if (tabTunnel) tabTunnel.classList.toggle('active', !isSettings);
    if (tabSettings) tabSettings.classList.toggle('active', isSettings);
    if (panelTunnel) panelTunnel.style.display = isSettings ? 'none' : 'block';
    if (panelSettings) panelSettings.style.display = isSettings ? 'block' : 'none';
  }

  async function openTunnelSettingsModal(defaultTab = 'tunnel') {
    const canTunnel = hasCurrentUserPerm('manageTunnel');
    const canSystem = hasCurrentUserPerm('manageSystem');
    if (!canTunnel && !canSystem) {
      alert('⚠️ 權限不足：您的帳號尚未開啟「外網連線」或「系統設定」權限，請洽系統管理員 (Admin)');
      return;
    }
    if (typeof closeDrawer === 'function') closeDrawer();
    const overlay = document.getElementById('tunnelSettingsOverlay');
    if (!overlay) return;
    const tabTunnel = document.getElementById('tabBtnTunnel');
    const tabSettings = document.getElementById('tabBtnSettings');
    if (tabTunnel) tabTunnel.style.display = canTunnel ? '' : 'none';
    if (tabSettings) tabSettings.style.display = canSystem ? '' : 'none';
    const resolvedTab = (defaultTab === 'settings' && canSystem) ? 'settings' : (canTunnel ? 'tunnel' : 'settings');

    overlay.style.display = 'flex';
    void overlay.offsetWidth;
    overlay.classList.add('show');
    switchTunnelSettingsTab(resolvedTab);

    clearInterval(tunnelUptimeInterval);
    tunnelUptimeInterval = setInterval(() => {
      const upEl = document.getElementById('tunnelLiveUptime');
      if (upEl && latestTunnelSnapshot && latestTunnelSnapshot.status === 'connected' && latestTunnelSnapshot.startedAt) {
        const sec = Math.floor((Date.now() - new Date(latestTunnelSnapshot.startedAt).getTime()) / 1000);
        upEl.textContent = formatDurationHMS(sec);
      }
    }, 1000);

    await Promise.all([refreshTunnelStatusUI(), loadSystemSettingsIntoForm(), loadDbInfoIntoSettingsTab(), loadLatestPublishedStatusUI()]);
  }

  function closeTunnelSettingsModal() {
    clearInterval(tunnelUptimeInterval);
    tunnelUptimeInterval = null;
    clearInterval(aiInstallerPollTimer);
    aiInstallerPollTimer = null;
    const overlay = document.getElementById('tunnelSettingsOverlay');
    if (!overlay) return;
    overlay.classList.remove('show');
    setTimeout(() => { overlay.style.display = 'none'; }, 220);
  }

  async function startCloudflareTunnel(forceRestart = false) {
    const btnStart = document.getElementById('btnTunnelStart');
    const btnRestart = document.getElementById('btnTunnelRestart');
    const cardStatusText = document.getElementById('tunnelCardStatusText');
    const cardMetaText = document.getElementById('tunnelCardMetaText');
    if (btnStart) { btnStart.disabled = true; btnStart.textContent = '⏳ 啟動穿透中...'; }
    if (btnRestart) { btnRestart.disabled = true; }
    if (cardStatusText) cardStatusText.textContent = '🟡 正在向 Cloudflare 申請安全穿透網址...';
    if (cardMetaText) cardMetaText.textContent = '約需 2～6 秒，完成後將自動生成 QR Code 並同步至 LINE / Webhook...';

    try {
      const res = await fetch('/api/tunnel/start', {
        method: 'POST',
        headers: getAuthHeadersForPayroll(),
        body: JSON.stringify({ forceRestart: Boolean(forceRestart) })
      });
      const data = await res.json();
      if (!res.ok || !data.ok) {
        throw new Error(data.error || '啟動外網穿透失敗');
      }
      renderTunnelSnapshotToUI(data);
    } catch (err) {
      await refreshTunnelStatusUI();
      alert(`❌ 開啟外網連線失敗：${err.message}`);
    } finally {
      if (btnStart) { btnStart.disabled = false; btnStart.textContent = '🚀 一鍵開啟外網連線'; }
      if (btnRestart) { btnRestart.disabled = false; }
    }
  }

  async function stopCloudflareTunnel() {
    const ok = await showConfirm('確定要關閉外網穿透連線嗎？\n關閉後，店外員工手機與 LINE Webhook 將暫時無法連入，但店內電腦區網不受影響。');
    if (!ok) return;

    const btnStop = document.getElementById('btnTunnelStop');
    if (btnStop) { btnStop.disabled = true; btnStop.textContent = '⏳ 關閉中...'; }
    try {
      const res = await fetch('/api/tunnel/stop', {
        method: 'POST',
        headers: getAuthHeadersForPayroll()
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '關閉失敗');
      renderTunnelSnapshotToUI(data);
    } catch (err) {
      alert(`❌ 關閉外網連線失敗：${err.message}`);
    } finally {
      if (btnStop) { btnStop.disabled = false; btnStop.textContent = '🛑 關閉外網連線'; }
    }
  }

  async function notifyTunnelEndpoints() {
    const btn = document.getElementById('btnTunnelNotifyNow');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 同步發送中...'; }
    try {
      const res = await fetch('/api/tunnel/notify', {
        method: 'POST',
        headers: getAuthHeadersForPayroll()
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '發送失敗');
      if (latestTunnelSnapshot) {
        latestTunnelSnapshot.lastNotifyResult = data.notifyResult;
        renderNotifyResultChips(data.notifyResult);
      }
      alert('✅ 已觸發最新外網網址同步通知！請查看下方「自動網址同步與通知狀態」明細。');
    } catch (err) {
      alert(`❌ 同步發送失敗：${err.message}`);
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '🚀 立即發送最新連結至 LINE / Webhook'; }
    }
  }

  function copyTunnelUrl(inputId, label) {
    const inp = document.getElementById(inputId);
    if (!inp || !inp.value) return;
    navigator.clipboard.writeText(inp.value).then(() => {
      alert(`✅ 已複製${label}：\n${inp.value}`);
    }).catch(() => {
      inp.select();
      document.execCommand('copy');
      alert(`✅ 已複製${label}：\n${inp.value}`);
    });
  }

  function downloadTunnelQrCode() {
    if (!latestTunnelSnapshot || !latestTunnelSnapshot.qrDataUrl) {
      return alert('尚無可下載的 QR Code，請先開啟外網連線！');
    }
    const a = document.createElement('a');
    a.href = latestTunnelSnapshot.qrDataUrl;
    a.download = `ToMe-Coffee-員工排班QR-${new Date().toISOString().slice(0, 10)}.png`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  }

  async function saveSystemSettingsFromUI() {
    const btn = document.getElementById('btnSaveSystemSettings');
    const msgEl = document.getElementById('sysSettingsSaveMsg');
    if (btn) { btn.disabled = true; btn.textContent = '⏳ 儲存並同步中...'; }
    if (msgEl) msgEl.innerHTML = '<span style="color:#60a5fa;">⏳ 正在加密儲存設定並同步最新連線狀態...</span>';

    try {
      const payload = {
        store_name: document.getElementById('sysSetStoreName')?.value?.trim() || 'To me coffee',
        make_webhook_url: document.getElementById('sysSetMakeWebhook')?.value?.trim() || '',
        cloud_sync_url: document.getElementById('sysSetCloudSyncUrl')?.value?.trim() || '',
        firebase_config: document.getElementById('sysSetFirebaseConfig')?.value?.trim() || '',
        line_channel_token: document.getElementById('sysSetLineToken')?.value?.trim() || '',
        line_channel_secret: document.getElementById('sysSetLineSecret')?.value?.trim() || '',
        auto_start_tunnel: Boolean(document.getElementById('sysSetAutoStartTunnel')?.checked),
        auto_update_line_webhook: Boolean(document.getElementById('sysSetAutoUpdateLine')?.checked),
        cf_tunnel_hostname: document.getElementById('sysSetCfTunnelHostname')?.value?.trim() || '',
        cf_tunnel_token: document.getElementById('sysSetCfTunnelToken')?.value?.trim() || '',
        clear_cf_tunnel_token: Boolean(document.getElementById('sysSetClearCfTunnelToken')?.checked),
        ai_provider: document.getElementById('sysSetAiProvider')?.value || 'auto',
        ai_model: document.getElementById('sysSetAiModel')?.value?.trim() || '',
        ai_api_key: document.getElementById('sysSetAiApiKey')?.value?.trim() || '',
        clear_ai_api_key: Boolean(document.getElementById('sysSetClearAiApiKey')?.checked),
        ai_api_base_url: document.getElementById('sysSetAiApiBaseUrl')?.value?.trim() || '',
        ai_local_dir: document.getElementById('sysSetAiLocalDir')?.value?.trim() || ''
      };

      const res = await fetch('/api/system-settings', {
        method: 'POST',
        headers: getAuthHeadersForPayroll(),
        body: JSON.stringify({ settings: payload })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '儲存系統設定失敗');

      await loadSystemSettingsIntoForm();
      if (data.tunnel) renderTunnelSnapshotToUI(data.tunnel);
      if (data.aiStatus) renderAiStatusInSettings(data.aiStatus, data.settings);

      if (msgEl) {
        const syncedUrlNote = data.notifyResult ? '（已同步推播當前外網網址至外部服務）' : '';
        msgEl.innerHTML = `<span style="color:#34d399;font-weight:700;">✅ 系統設定已儲存並立即生效！${syncedUrlNote}</span>`;
      }
    } catch (err) {
      if (msgEl) {
        msgEl.innerHTML = `<span style="color:#f87171;font-weight:700;">❌ ${safeText(err.message)}</span>`;
      }
    } finally {
      if (btn) { btn.disabled = false; btn.textContent = '💾 儲存設定（並立即同步）'; }
    }
  }

  window.openTunnelSettingsModal = openTunnelSettingsModal;
  window.closeTunnelSettingsModal = closeTunnelSettingsModal;
  window.switchTunnelSettingsTab = switchTunnelSettingsTab;
  window.startCloudflareTunnel = startCloudflareTunnel;
  window.stopCloudflareTunnel = stopCloudflareTunnel;
  window.notifyTunnelEndpoints = notifyTunnelEndpoints;
  window.copyTunnelUrl = copyTunnelUrl;
  window.downloadTunnelQrCode = downloadTunnelQrCode;
  window.saveSystemSettingsFromUI = saveSystemSettingsFromUI;
  window.refreshTunnelStatusUI = refreshTunnelStatusUI;
  window.onAiProviderSelectChange = onAiProviderSelectChange;
  window.testAiEngineConnection = testAiEngineConnection;
  window.startLocalAiModelInstall = startLocalAiModelInstall;
  window.cancelLocalAiModelInstall = cancelLocalAiModelInstall;
  window.openSettingsToInstallAi = openSettingsToInstallAi;
  window.selectDiscoveredLocalModel = selectDiscoveredLocalModel;

  // ==========================================================================
  // ⚡ 全域雙軌即時同步引擎 (SSE 長連線秒級推播 + 背景輪詢 + 視窗喚醒同步)
  // 免按 F5 重新整理：LINE 報班/請假、跨裝置排班、人力需求、甚至樣式修改皆自動同步
  // ==========================================================================
  let knownDataVersion = 0;
  let knownCssVersion = 0;
  let knownCodeVersion = 0;
  let syncDebounceTimer = null;
  let badgeResetTimer = null;

  // 第一個字是圖示、後面是說明，分開放；手機標頭只顯示圖示
  function setSyncBadgeText(badge, stateText) {
    const [icon, ...words] = stateText.split(' ');
    const label = document.createElement('span');
    label.className = 'sync-label';
    label.textContent = words.join(' ');
    badge.replaceChildren(icon, label);
  }

  function updateSyncBadgeUI(stateText, isPulse = false) {
    const badge = document.getElementById('liveSyncBadge');
    if (!badge) return;
    setSyncBadgeText(badge, stateText);
    if (isPulse) {
      badge.classList.add('syncing-pulse');
      clearTimeout(badgeResetTimer);
      badgeResetTimer = setTimeout(() => {
        badge.classList.remove('syncing-pulse');
        setSyncBadgeText(badge, '🟢 即時同步');
      }, 2200);
    } else {
      badge.classList.remove('syncing-pulse');
    }
  }

  function hotReloadStylesheet() {
    const links = document.querySelectorAll('link[rel="stylesheet"]');
    links.forEach(link => {
      const href = link.getAttribute('href') || '';
      if (href.includes('styles.css')) {
        const baseHref = href.split('?')[0];
        link.setAttribute('href', `${baseHref}?v=${Date.now()}`);
      }
    });
    updateSyncBadgeUI('✨ 版面已自動更新', true);
    scheduleEvaluateAlerts();
  }

  function isUserTypingOrEditingModal() {
    const active = document.activeElement;
    if (active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.tagName === 'SELECT')) {
      return true;
    }
    const openModals = ['passwordModalOverlay', 'eventActionOverlay', 'aiShiftModalOverlay', 'deskFormOverlay', 'mobileForm', 'presetManagerOverlay', 'staffManagerOverlay', 'demandConfigOverlay', 'editUserModalOverlay', 'payrollModalOverlay', 'tunnelSettingsOverlay'];
    for (const id of openModals) {
      const el = document.getElementById(id);
      if (el && el.style.display && el.style.display !== 'none') return true;
    }
    return false;
  }

  async function performSilentDataRefresh() {
    updateSyncBadgeUI('⚡ 同步最新班表中...', true);
    try {
      const tasks = [];
      if (typeof window.loadEvents === 'function') {
        tasks.push(window.loadEvents({ silent: true }));
      }
      tasks.push(syncDemandsFromServer());
      if (typeof window.refreshLineBindingCard === 'function') {
        tasks.push(Promise.resolve(window.refreshLineBindingCard()).catch(() => {}));
      }
      if (typeof window.renderRequestsList === 'function') {
        tasks.push(Promise.resolve(window.renderRequestsList()).catch(() => {}));
      }
      if (hasCurrentUserPerm('manageEmployees') && typeof window.renderAdminUsers === 'function') {
        tasks.push(Promise.resolve(window.renderAdminUsers()).catch(() => {}));
      }
      const exportOverlay = document.getElementById('exportModalOverlay');
      if (exportOverlay && exportOverlay.style.display && exportOverlay.style.display !== 'none' && typeof window.renderRosterExport === 'function') {
        tasks.push(Promise.resolve(window.renderRosterExport()).catch(() => {}));
      }
      const payrollOverlay = document.getElementById('payrollModalOverlay');
      if (payrollOverlay && payrollOverlay.style.display && payrollOverlay.style.display !== 'none' && typeof window.recalculateAndRenderPayroll === 'function') {
        tasks.push(Promise.resolve(window.recalculateAndRenderPayroll()).catch(() => {}));
      }
      await Promise.all(tasks);
      scheduleEvaluateAlerts();
      updateSyncBadgeUI('✅ 已同步最新狀態', true);
    } catch (e) {
      console.warn('背景即時同步略過：', e);
    }
  }

  function handleIncomingSyncState(msg) {
    if (!msg) return;
    if (msg.type === 'sync_init') {
      if (msg.dataVersion) knownDataVersion = msg.dataVersion;
      if (msg.cssVersion) knownCssVersion = msg.cssVersion;
      if (msg.codeVersion) knownCodeVersion = msg.codeVersion;
      return;
    }

    if (msg.type === 'tunnel_status_updated' || msg.reason === 'tunnel_url_updated') {
      refreshTunnelStatusUI();
      if (msg.type === 'tunnel_status_updated') return;
    }

    // 1. 檢查 CSS 樣式是否更新（免重整直接熱替換）
    if (msg.cssVersion && knownCssVersion && msg.cssVersion > knownCssVersion) {
      knownCssVersion = msg.cssVersion;
      hotReloadStylesheet();
    } else if (msg.cssVersion && !knownCssVersion) {
      knownCssVersion = msg.cssVersion;
    }

    // 2. 檢查 JS / HTML 程式碼是否更新（若使用者未在輸入表單，自動無感刷新載入新程式）
    if (msg.codeVersion && knownCodeVersion && msg.codeVersion > knownCodeVersion) {
      knownCodeVersion = msg.codeVersion;
      if (!isUserTypingOrEditingModal()) {
        updateSyncBadgeUI('🔄 載入新版介面...', true);
        setTimeout(() => window.location.reload(), 250);
        return;
      }
    } else if (msg.codeVersion && !knownCodeVersion) {
      knownCodeVersion = msg.codeVersion;
    }

    // 3. 檢查班表 / 可上班 / 請假單 / 人力需求資料是否異動
    if (msg.dataVersion && knownDataVersion && msg.dataVersion > knownDataVersion) {
      knownDataVersion = msg.dataVersion;
      clearTimeout(syncDebounceTimer);
      syncDebounceTimer = setTimeout(() => {
        performSilentDataRefresh();
      }, 120);
    } else if (msg.dataVersion && !knownDataVersion) {
      knownDataVersion = msg.dataVersion;
    }
  }

  function initRealtimeSyncEngine() {
    // 通道 A：SSE 伺服器即時推播 (毫秒級反應)
    let es = null;
    function connectSSE() {
      if (typeof EventSource === 'undefined') return;
      try {
        if (es) {
          try { es.close(); } catch (e) {}
        }
        es = new EventSource('/api/sync/stream');
        es.onmessage = (ev) => {
          try {
            const data = JSON.parse(ev.data);
            handleIncomingSyncState(data);
          } catch (e) {}
        };
        es.onerror = () => {
          try { es.close(); } catch (e) {}
          setTimeout(connectSSE, 4000);
        };
      } catch (e) {}
    }
    connectSSE();

    // 通道 B：輕量版本號比對輪詢（每 3.5 秒保底檢核，處理手機待機或隧道切換）
    async function checkSyncStateFallback(forceRefreshOnWake = false) {
      if (document.hidden) return;
      try {
        const res = await fetch('/api/sync/state?_t=' + Date.now(), { cache: 'no-store' });
        if (!res.ok) return;
        const state = await res.json();
        if (!knownDataVersion) {
          knownDataVersion = state.dataVersion || 0;
          knownCssVersion = state.cssVersion || 0;
          knownCodeVersion = state.codeVersion || 0;
          if (forceRefreshOnWake) performSilentDataRefresh();
          return;
        }
        handleIncomingSyncState(state);
      } catch (e) {}
    }

    setInterval(() => checkSyncStateFallback(false), 3500);

    // 通道 C：當手機螢幕解鎖、切換分頁或視窗重新獲得焦點時，立即同步
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) {
        checkSyncStateFallback(true);
      }
    });
    window.addEventListener('focus', () => {
      checkSyncStateFallback(false);
    });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', initDemandAndAlertHooks);
  } else {
    initDemandAndAlertHooks();
  }
})();
