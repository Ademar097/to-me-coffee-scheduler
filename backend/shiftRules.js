// 班次與申請的規則：哪些班算要上班、時段有沒有重疊、請假／代班／改時間怎麼審核。
// 這裡的函式只修改傳進來的 data，存檔由呼叫端負責（見 server.js 的 mutateData）。
const { randomUUID: uuidv4 } = require('crypto');
const { formatDateLabel } = require('./shiftParser');

const MAX_SHIFT_MS = 24 * 3600 * 1000;
const TAIWAN_OFFSET_MS = 8 * 3600 * 1000;
const REASON_MAX_LENGTH = 200;
const REQUEST_TYPES = ['leave', 'swap', 'change'];
// 還沒處理完的申請：pending_peer 等代班的人同意，pending 等主管審核
const OPEN_REQUEST_STATUSES = ['pending_peer', 'pending'];
// 沒有正式班次時的「那天不能上班」，只記日期
const GENERAL_LEAVE = 'general_leave';

// 要直接告訴使用者的錯誤（server.js 會原樣回覆 message）
class RuleError extends Error {
  constructor(message, status = 409) {
    super(message);
    this.name = 'RuleError';
    this.status = status;
  }
}

const inTaiwan = iso => new Date(new Date(iso).getTime() + TAIWAN_OFFSET_MS).toISOString();
const taiwanDate = iso => inTaiwan(iso).slice(0, 10);
const taiwanTime = iso => inTaiwan(iso).slice(11, 16);
const describeTime = (start, end) => `${formatDateLabel(taiwanDate(start))} ${taiwanTime(start)}-${taiwanTime(end)}`;

const isOnLeave = shift => shift.status === 'leave';
// 真的要到班的正式班次（不含已取消與已核准請假的）
const isWorkingShift = shift => shift.status !== 'canceled' && shift.status !== 'leave';
const isOpenRequest = request => OPEN_REQUEST_STATUSES.includes(request.status);

function timesOverlap(a, b) {
  return Date.parse(a.start) < Date.parse(b.end) && Date.parse(a.end) > Date.parse(b.start);
}

// 「確定上班」只要沒跟那個人的正式班次重疊就算會來上班：兩頭班常常一段已經排成班次、另一段還是員工登記的。
// 有重疊的不算，那是排班前登記的同一段時間；shifts 只要傳可能重疊的那幾天
function countsAsWork(availability, shifts) {
  return Boolean(availability.confirmed) && !shifts.some(s =>
    s.employeeId === availability.employeeId && s.status !== 'canceled' && timesOverlap(s, availability)
  );
}

function nameOf(data, userId) {
  const user = data.users.find(u => u.id === userId);
  return user ? user.name : '員工';
}

// 檢查時間並統一成 ISO 格式
function parseShiftTimes(start, end) {
  const startMs = typeof start === 'string' ? Date.parse(start) : NaN;
  const endMs = typeof end === 'string' ? Date.parse(end) : NaN;
  if (Number.isNaN(startMs) || Number.isNaN(endMs)) throw new RuleError('開始或結束時間的格式不正確', 400);
  if (endMs <= startMs) throw new RuleError('結束時間要晚於開始時間', 400);
  if (endMs - startMs > MAX_SHIFT_MS) throw new RuleError('一個班次不能超過 24 小時', 400);
  return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
}

// 同一個人在這段時間已經有的紀錄（含已核准請假的）。exceptIds 是正在修改或會被取代的那幾筆
function findShiftConflict(data, employeeId, time, exceptIds = []) {
  return data.shifts.find(s =>
    s.employeeId === employeeId && s.status !== 'canceled' && !exceptIds.includes(s.id) && timesOverlap(s, time)
  ) || null;
}

function describeConflict(data, conflict) {
  const who = nameOf(data, conflict.employeeId);
  const when = describeTime(conflict.start, conflict.end);
  return isOnLeave(conflict)
    ? `${who} ${when} 已核准請假。要排班請先點那筆請假紀錄，按「恢復上班」或刪除`
    : `${who} 這個時段已經有班：${when}`;
}

function assertNoConflict(data, employeeId, time, exceptIds = []) {
  const conflict = findShiftConflict(data, employeeId, time, exceptIds);
  if (conflict) throw new RuleError(describeConflict(data, conflict));
}

function closeRequestsOfShift(data, shiftId, note, exceptId = null) {
  for (const r of data.requests) {
    if (r.shiftId !== shiftId || r.id === exceptId || !isOpenRequest(r)) continue;
    Object.assign(r, { status: 'canceled', closeNote: note, resolvedAt: new Date().toISOString() });
  }
}

// 這個人在這段時間不會到班了，原本登記的可上班時間一併拿掉
function dropAvailabilities(data, employeeId, matches) {
  data.availabilities = data.availabilities.filter(a => a.employeeId !== employeeId || !matches(a));
}

function markShiftOnLeave(data, shift) {
  shift.status = 'leave';
  dropAvailabilities(data, shift.employeeId, a => timesOverlap(a, shift));
}

function findRequest(data, id) {
  const request = data.requests.find(r => r.id === id);
  if (!request) throw new RuleError('找不到這筆申請', 404);
  return request;
}

function createShiftRequest(data, actor, body, staff) {
  const { type, shiftId, toEmployee, newStart, newEnd } = body;
  if (!REQUEST_TYPES.includes(type)) throw new RuleError('不支援這種申請', 400);
  const shift = data.shifts.find(s => s.id === shiftId && s.status !== 'canceled');
  if (!shift) throw new RuleError('找不到這個班次，請重新整理後再試', 404);
  if (shift.employeeId !== actor.id) throw new RuleError('只能申請自己的班次', 403);
  if (isOnLeave(shift)) throw new RuleError('這個班次已經核准請假，不用再申請');
  if (data.requests.some(r => r.shiftId === shift.id && isOpenRequest(r))) {
    throw new RuleError('這個班次已經有一筆申請在處理，要改的話請先取消原本的申請');
  }
  const reason = String(body.reason || '').trim().slice(0, REASON_MAX_LENGTH);
  if (!reason) throw new RuleError('請填寫原因', 400);

  const request = {
    id: uuidv4(), type, shiftId: shift.id, date: taiwanDate(shift.start), shiftStart: shift.start, shiftEnd: shift.end,
    fromEmployee: actor.id, toEmployee: null, reason, status: 'pending', managerId: null, createdAt: new Date().toISOString()
  };
  if (type === 'swap') {
    const cover = staff.find(u => u.id === toEmployee);
    if (!cover || cover.id === actor.id) throw new RuleError('請選擇代班的人', 400);
    assertNoConflict(data, cover.id, shift);
    Object.assign(request, { toEmployee: cover.id, status: 'pending_peer' });
  }
  if (type === 'change') {
    const next = parseShiftTimes(newStart, newEnd);
    if (Date.parse(next.start) === Date.parse(shift.start) && Date.parse(next.end) === Date.parse(shift.end)) {
      throw new RuleError('新的時間跟原本一樣', 400);
    }
    assertNoConflict(data, actor.id, next, [shift.id]);
    Object.assign(request, { newStart: next.start, newEnd: next.end });
  }
  data.requests.push(request);
  return request;
}

// LINE 或 AI 送出的請假申請。已經有一筆在等審核或核准過的，就不再重複建立
function addLeaveRequest(data, { employeeId, shift = null, date, reason }) {
  const shiftId = shift ? shift.id : GENERAL_LEAVE;
  const existing = data.requests.find(r =>
    r.type === 'leave' && r.fromEmployee === employeeId && r.shiftId === shiftId &&
    (shift ? isOpenRequest(r) : r.date === date && (isOpenRequest(r) || r.status === 'approved'))
  );
  if (existing) return { request: existing, created: false };
  const request = {
    id: uuidv4(), type: 'leave', shiftId, date, ...(shift ? { shiftStart: shift.start, shiftEnd: shift.end } : {}),
    fromEmployee: employeeId, toEmployee: null, reason, status: 'pending', managerId: null, createdAt: new Date().toISOString()
  };
  data.requests.push(request);
  return { request, created: true };
}

function requireShiftOfRequest(data, request) {
  const shift = data.shifts.find(s => s.id === request.shiftId && s.status !== 'canceled');
  if (!shift) throw new RuleError('這個班次已經被刪除，無法繼續，請改按「駁回」或取消申請');
  if (shift.employeeId !== request.fromEmployee) {
    throw new RuleError(`這個班次現在已經不是 ${nameOf(data, request.fromEmployee)} 的，請改按「駁回」或取消申請`);
  }
  return shift;
}

// 被邀請代班的人回覆：同意就送主管審核，婉拒就結束
function respondToCoverRequest(data, request, actor, accept) {
  if (request.type !== 'swap' || request.toEmployee !== actor.id) throw new RuleError('只有被邀請代班的人可以回覆', 403);
  if (request.status !== 'pending_peer') throw new RuleError('這筆申請已經處理過了');
  if (accept) {
    const shift = requireShiftOfRequest(data, request);
    if (isOnLeave(shift)) throw new RuleError('這個班次已經改成請假，不用代班了');
    assertNoConflict(data, actor.id, shift);
  }
  const now = new Date().toISOString();
  Object.assign(request, accept
    ? { status: 'pending', peerRespondedAt: now }
    : { status: 'declined', peerRespondedAt: now, resolvedAt: now });
  return request;
}

// 核准時才真的改班表；改之前再檢查一次，因為送出之後班表可能已經變了
function approveRequest(data, request, managerId) {
  if (request.status === 'pending_peer') throw new RuleError('代班的人還沒同意，要等對方同意後才能核准');
  if (request.status !== 'pending') throw new RuleError('這筆申請已經處理過了');

  if (request.type === 'leave' && request.shiftId === GENERAL_LEAVE) {
    // 申請時那天還沒有班；如果之後排了班，核准時一起標成請假
    const isThatDay = item => taiwanDate(item.start) === request.date;
    for (const s of data.shifts) {
      if (s.employeeId !== request.fromEmployee || !isWorkingShift(s) || !isThatDay(s)) continue;
      markShiftOnLeave(data, s);
      closeRequestsOfShift(data, s.id, '那天已核准請假', request.id);
    }
    dropAvailabilities(data, request.fromEmployee, isThatDay);
  } else {
    const shift = requireShiftOfRequest(data, request);
    if (request.type === 'leave') {
      markShiftOnLeave(data, shift);
    } else {
      if (isOnLeave(shift)) throw new RuleError('這個班次已經改成請假，請改按「駁回」');
      if (request.type === 'swap') {
        if (!data.users.some(u => u.id === request.toEmployee)) throw new RuleError('找不到代班的人，請改按「駁回」');
        assertNoConflict(data, request.toEmployee, shift);
        dropAvailabilities(data, request.fromEmployee, a => timesOverlap(a, shift));
        shift.employeeId = request.toEmployee;
        delete shift.title; // 舊資料的標題寫著原本的人
      } else {
        const next = parseShiftTimes(request.newStart, request.newEnd);
        assertNoConflict(data, request.fromEmployee, next, [shift.id]);
        Object.assign(shift, next);
      }
    }
    closeRequestsOfShift(data, shift.id, '同一個班次的另一筆申請已核准', request.id);
  }
  return Object.assign(request, { status: 'approved', managerId, resolvedAt: new Date().toISOString() });
}

function rejectRequest(request, managerId) {
  if (!isOpenRequest(request)) throw new RuleError('這筆申請已經處理過了');
  return Object.assign(request, { status: 'rejected', managerId, resolvedAt: new Date().toISOString() });
}

function cancelRequest(request, actor) {
  if (request.fromEmployee !== actor.id) throw new RuleError('只能取消自己的申請', 403);
  if (!isOpenRequest(request)) throw new RuleError('這筆申請已經處理過了，不能取消');
  return Object.assign(request, { status: 'canceled', resolvedAt: new Date().toISOString() });
}

// 主管直接把班次標成請假，或把請假改回上班
function setShiftStatus(data, shift, status, managerId) {
  if (status === 'leave') {
    markShiftOnLeave(data, shift);
    const asked = data.requests.find(r => r.shiftId === shift.id && r.type === 'leave' && r.status === 'pending');
    if (asked) Object.assign(asked, { status: 'approved', managerId, resolvedAt: new Date().toISOString() });
    closeRequestsOfShift(data, shift.id, '主管已把這個班次標成請假');
  } else if (status === 'active') {
    assertNoConflict(data, shift.employeeId, shift, [shift.id]);
    shift.status = 'active';
  } else {
    throw new RuleError('不支援這種班次狀態', 400);
  }
}

// 給畫面用的申請內容：附上姓名與班次時段。處理中的顯示目前的時段，處理完的顯示申請當時的時段
function describeRequest(data, request) {
  const shift = data.shifts.find(s => s.id === request.shiftId) || null;
  const current = shift && (isOpenRequest(request) || !request.shiftStart);
  return {
    ...request,
    fromName: nameOf(data, request.fromEmployee),
    toName: request.toEmployee ? nameOf(data, request.toEmployee) : null,
    start: current ? shift.start : (request.shiftStart || null),
    end: current ? shift.end : (request.shiftEnd || null)
  };
}

// 舊版留下的申請，啟動時整理成新的規則。回傳有沒有改到、以及補標了幾筆請假
function normalizeOldRequests(data) {
  let changed = false;
  let leaveMarked = 0;
  for (const r of data.requests) {
    // 舊版的換班沒有問過對方，改成先等對方同意
    if (r.type === 'swap' && r.status === 'pending' && !r.peerRespondedAt) {
      r.status = 'pending_peer';
      changed = true;
    }
    // 最舊的整天請假只把日期寫在原因裡，補成欄位，主管才看得到是哪一天
    if (r.shiftId === GENERAL_LEAVE && !r.date) {
      const written = /\d{4}-\d{2}-\d{2}/.exec(r.reason || '');
      if (written) {
        r.date = written[0];
        changed = true;
      }
    }
    // 舊版核准請假後班次還留著，補標成請假。處理過就記下來，主管之後恢復上班才不會又被改回去
    if (r.type === 'leave' && r.status === 'approved' && !r.resolvedAt) {
      const shift = data.shifts.find(s => s.id === r.shiftId);
      if (shift && isWorkingShift(shift) && shift.employeeId === r.fromEmployee) {
        shift.status = 'leave';
        leaveMarked++;
      }
      r.resolvedAt = new Date().toISOString();
      changed = true;
    }
  }
  return { changed, leaveMarked };
}

module.exports = {
  RuleError,
  taiwanDate,
  taiwanTime,
  isOnLeave,
  isWorkingShift,
  countsAsWork,
  parseShiftTimes,
  findShiftConflict,
  describeConflict,
  assertNoConflict,
  closeRequestsOfShift,
  findRequest,
  createShiftRequest,
  addLeaveRequest,
  respondToCoverRequest,
  approveRequest,
  rejectRequest,
  cancelRequest,
  setShiftStatus,
  describeRequest,
  normalizeOldRequests
};
