/**
 * LINE 一次性綁定碼
 *
 * 員工登入排班網頁後取得 6 位數字，再傳給 LINE 小幫手完成綁定。
 * 綁定碼只存在記憶體，10 分鐘內有效、用過就失效，程式重開後需重新取得。
 */
const crypto = require('crypto');

const CODE_TTL_MS = 10 * 60 * 1000;
const FAIL_WINDOW_MS = 10 * 60 * 1000;
const MAX_FAILS_PER_SENDER = 5;
const MAX_FAILS_TOTAL = 100;

function createLineBindCodes({ now = () => Date.now() } = {}) {
  const codes = new Map(); // 綁定碼 -> { userId, expiresAt }
  let fails = []; // 輸入錯誤的紀錄 { sender, at }

  function sweep() {
    const t = now();
    for (const [code, info] of codes) {
      if (info.expiresAt <= t) codes.delete(code);
    }
    fails = fails.filter(f => t - f.at < FAIL_WINDOW_MS);
  }

  function revoke(userId) {
    for (const [code, info] of codes) {
      if (info.userId === userId) codes.delete(code);
    }
  }

  // 每人同時只有一組有效，重新取得時舊的立刻失效
  function issue(userId) {
    sweep();
    revoke(userId);
    let code;
    do {
      code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    } while (codes.has(code));
    const expiresAt = now() + CODE_TTL_MS;
    codes.set(code, { userId, expiresAt });
    return { code, expiresAt };
  }

  function redeem(code, sender) {
    sweep();
    if (fails.length >= MAX_FAILS_TOTAL || fails.filter(f => f.sender === sender).length >= MAX_FAILS_PER_SENDER) {
      return { ok: false, reason: 'locked' };
    }
    const info = codes.get(String(code));
    if (!info) {
      fails.push({ sender, at: now() });
      return { ok: false, reason: 'invalid' };
    }
    codes.delete(String(code));
    return { ok: true, userId: info.userId };
  }

  return { issue, redeem, revoke, has: code => { sweep(); return codes.has(String(code)); } };
}

// 整句話就是 6 位數字才算綁定碼（可含空格、連字號，或前面加「綁定」）
function extractBindCode(text) {
  const m = /^(?:綁定碼?|bind)?\s*:?\s*(\d{3})[\s-]?(\d{3})$/i.exec(String(text || '').normalize('NFKC').trim());
  return m ? m[1] + m[2] : null;
}

module.exports = { createLineBindCodes, extractBindCode, CODE_TTL_MS };
