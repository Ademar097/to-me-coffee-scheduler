/**
 * 口語報班解析器：把「我下週一三五 10:30-18:30 可以上班」這類句子轉成明確的日期、時間與狀態。
 *
 * 原則：
 *  - 日期一律以台灣時間計算；沒寫年份而日期已過，會往後推到下一年
 *  - 先判斷「不能上班」，再判斷「可以上班」
 *  - 看不懂或缺資料就回問，不用今天或預設值代替
 *  - 這裡只負責看懂句子，不讀寫資料庫
 */

const DAY_MS = 86400000;
const TW_OFFSET_MS = 8 * 3600000;
const DEFAULT_START = '10:30';
const DEFAULT_END = '18:30';
const MAX_ENTRIES = 31;
const RECENT_PAST_DAYS = 90; // 沒寫年份、且在這個天數內剛過去的日期，視為寫錯而不是明年
const FAR_FUTURE_DAYS = 200;
const LATE_NIGHT_HOURS = 5; // 半夜 0 點到 5 點前說「明天」，可能是指睡醒後的今天
const WEEKDAY_NAMES = ['日', '一', '二', '三', '四', '五', '六'];

const pad = n => String(n).padStart(2, '0');

// ---------------------------------------------------------------------------
// 日期工具（以「第幾天」的整數計算，避免受電腦時區影響）
// ---------------------------------------------------------------------------
function todaySerial(now = Date.now()) {
  return Math.floor((Number(now) + TW_OFFSET_MS) / DAY_MS);
}

function ymdToSerial(y, m, d) {
  if (!(y >= 2000 && y <= 2100 && m >= 1 && m <= 12 && d >= 1 && d <= 31)) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return Math.round(dt.getTime() / DAY_MS);
}

function serialToParts(serial) {
  const dt = new Date(serial * DAY_MS);
  return { y: dt.getUTCFullYear(), m: dt.getUTCMonth() + 1, d: dt.getUTCDate(), dow: dt.getUTCDay() };
}

function serialToDateStr(serial) {
  const { y, m, d } = serialToParts(serial);
  return `${y}-${pad(m)}-${pad(d)}`;
}

function dateStrToSerial(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  return m ? ymdToSerial(Number(m[1]), Number(m[2]), Number(m[3])) : null;
}

function formatDateLabel(dateStr) {
  const serial = dateStrToSerial(dateStr);
  if (serial === null) return String(dateStr || '');
  const { y, m, d, dow } = serialToParts(serial);
  return `${y}/${m}/${d}（${WEEKDAY_NAMES[dow]}）`;
}

function exampleDate(now) {
  const { m, d } = serialToParts(todaySerial(now) + 3);
  return `${m}/${d}`;
}

// ---------------------------------------------------------------------------
// 文字正規化
// ---------------------------------------------------------------------------
const SIMPLIFIED_MAP = {
  '周': '週', '礼': '禮', '号': '號', '点': '點', '两': '兩', '请': '請', '确': '確', '换': '換', '没': '沒',
  '办': '辦', '无': '無', '删': '刪', '时': '時', '后': '後', '个': '個', '这': '這', '会': '會', '来': '來',
  '头': '頭', '双': '雙', '报': '報', '调': '調', '间': '間', '帮': '幫', '辞': '辭', '补': '補', '划': '劃', '画': '畫', '开': '開'
};

const CN_DIGITS = { '〇': 0, '零': 0, '一': 1, '二': 2, '兩': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };

function cnNumber(str) {
  let s = String(str).replace(/廿/g, '二十').replace(/卅/g, '三十');
  if (!s.includes('十')) {
    let n = 0;
    for (const ch of s) {
      if (CN_DIGITS[ch] === undefined) return null;
      n = n * 10 + CN_DIGITS[ch];
    }
    return n;
  }
  const [tens, ones] = s.split('十');
  const t = tens === '' ? 1 : CN_DIGITS[tens];
  const o = ones === '' || ones === undefined ? 0 : CN_DIGITS[ones];
  return (t === undefined || o === undefined) ? null : t * 10 + o;
}

function decodeEntities(str) {
  return String(str || '')
    .replace(/&#x27;|&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, '>')
    .replace(/&lt;/g, '<')
    .replace(/&amp;/g, '&');
}

function toTraditional(str) {
  return String(str || '').replace(/[\u4e00-\u9fff]/g, ch => SIMPLIFIED_MAP[ch] || ch);
}

function normalizeName(name) {
  return toTraditional(decodeEntities(name).normalize('NFKC')).trim().toLowerCase();
}

const PERIOD = '凌晨|清晨|早上|上午|中午|下午|傍晚|晚上|早|晚|am|pm';
const RANGE_MARK = '(?:-+|~+|至|到|to)';
const JOIN = `\\s*(?:開始|起|上班|上)?\\s*${RANGE_MARK}\\s*`;
const HOUR = '\\d{1,2}(?:\\s*:\\s*\\d{2}|\\.(?:5|00|0|15|30|45)(?!\\d))?';
const BEFORE_JOIN = `(?=${JOIN}(?:${PERIOD})?\\s*\\d)`;

const ANY_HOUR = `(?:${HOUR}|\\d{3,4})[.。]?`;

// 手機上常把「點」打成小數點（9.到14.），或只寫兩個時間（9點 14點、9點上班14點下班），先整理成一般的寫法
const TIME_FIXES = [
  // 10-14/17-21、10-14/晚上5到9：斜線只是隔開兩段時間
  [`(?<![\\d/月.:])(${ANY_HOUR}${JOIN}(?:${PERIOD})?\\s*${ANY_HOUR})\\s*/\\s*(?=(?:${PERIOD})?\\s*${ANY_HOUR}${JOIN}(?:${PERIOD})?\\s*\\d)`, '$1 '],
  [`(?<![\\d/.:])(\\d{1,2})\\s*半${BEFORE_JOIN}`, '$1:30'],
  [`(${RANGE_MARK}\\s*(?:${PERIOD})?\\s*\\d{1,2})\\s*半(?![天小個])`, '$1:30'],
  [`(?<![\\d/.:])(${HOUR})\\s*[.。:]${BEFORE_JOIN}`, '$1'],
  [`(${RANGE_MARK}\\s*(?:${PERIOD})?\\s*${HOUR})\\s*[.。:](?!\\d(?!\\d?\\s*[/月]\\s*\\d))`, '$1 '],
  [`(?<!${RANGE_MARK}\\s*(?:${PERIOD})?\\s*)(?<![\\d:.])(\\d{1,2}:\\d{2})(?:\\s*(?:開始上班|開始|起|上班|上|來)\\s*[,、]?\\s*|\\s+)((?:${PERIOD})?\\s*\\d{1,2}:\\d{2})(?!\\s*(?:${RANGE_MARK}|開始|起|以後|之後|\\d{1,2}:))`, '$1-$2'],
  [`(?<!\\d|${RANGE_MARK}\\s*)([01]\\d|2[0-4])(00|15|30|45)\\s+([01]\\d|2[0-4])(00|15|30|45)(?!\\d|\\s*${RANGE_MARK})`, '$1:$2-$3:$4'],
].map(([re, to]) => [new RegExp(re, 'gi'), to]);

// 「1/2：9-14」「1/2、3：10-18」「亮亮：休」的冒號只是分隔；「1/5，9:00-14:00」的冒號才是幾點幾分
const TIME_AFTER_COLON = '(?:\\D|\\d(?!\\d)|\\d{1,2}\\s*[:.。點半]|\\d{4}|(?:0[5-9]|1\\d|2[0-4])\\s*[-~到至]\\s*\\d{1,2}(?!\\d|\\s*[:點]))';
const DATE_LIST = '(?:[/月]\\s*\\d{1,2}|(?<![\\d:])\\d{1,2}[.-]\\d{1,2}|(?<!\\d)(?:0[1-9]|1[0-2])[0-3]\\d)(?:\\s*[、,和跟及~至到-]\\s*(?:\\d{1,2}\\s*[/月]\\s*)?\\d{1,2})*';
const LABEL_COLON_RE = new RegExp(`(?<=[^\\d\\s])[ \\t]*:[ \\t]*|(?<=${DATE_LIST})[ \\t]*:[ \\t]*(?=${TIME_AFTER_COLON})`, 'g');

// 「可不可以」「行不行」「要不要」換成一般的問句（可以…嗎），不然「不可以」「不行」會被單獨讀出來
const YES_NO_QUESTIONS = [['可不可以|行不行|能不能|可不可|方不方便|好不好', '可以'], ['要不要', '要'], ['有沒有', '有'], ['會不會', '會'], ['需不需要', '需要'], ['用不用', '用']]
  .map(([words, plain]) => [new RegExp(`(?:${words})([^,，。!！?？;；\\n]*?)嗎?(?=\\s*(?:[,，。!！?？;；\\n]|$))`, 'g'), `${plain}$1嗎`]);

const OTHER_DAYS_RE = /(?:其他|其它|其餘|剩下)的?(?:天|日子|日期|時間|時段)?\s*(?:我|就|都|也)*\s*(?:不行|不可以|不能上班|不能|沒空|沒辦法|要休息|休息|休|請假|可以上班|可以|ok)/gi;

function normalizeText(raw) {
  let t = toTraditional(decodeEntities(raw).normalize('NFKC')).replace(OTHER_DAYS_RE, ',');
  t = t.replace(/[^\S\n]+/g, ' ').replace(/ ?\n[\n ]*/g, '\n'); // 連續的空白只留一個
  for (const [re, to] of YES_NO_QUESTIONS) t = t.replace(re, to);
  t = t.replace(/[〜∼˜]/g, '~').replace(/[–—―−]/g, '-');
  // 國字數字 → 阿拉伯數字（只處理緊接著「月、號、日、點」的情況）
  const cn = '[〇零一二兩三四五六七八九十廿卅]{1,3}';
  t = t.replace(/[元正]月(?=\s*[\d一二三四五六七八九十廿])/g, '1月');
  t = t.replace(new RegExp(`(?<![個幾])(${cn})(?=\\s*月)`, 'g'), (m, n) => cnNumber(n) ?? m);
  t = t.replace(new RegExp(`(?<![週拜期一二三四五六日天、,])(?!六日)(${cn})(?=\\s*[號日])`, 'g'), (m, n) => cnNumber(n) ?? m);
  t = t.replace(new RegExp(`(?<=[月、,和跟及]\\s*)(${cn})(?=\\s*[號日])`, 'g'), (m, n) => cnNumber(n) ?? m);
  // 「1/1九點」「禮拜四九點」：日期跟時間黏在一起時先隔開
  t = t.replace(new RegExp(`(?<=\\d|[週拜期][一二三四五六日天](?:[、,和跟及]?[一二三四五六日天])*)(?=${cn}\\s*(?:點|${RANGE_MARK}))`, 'gi'), ' ');
  t = t.replace(new RegExp(`(?<![早晚快慢多少有差])(${cn})(?=\\s*點)`, 'g'), (m, n) => cnNumber(n) ?? m);
  // 「九到兩點」「九到十四」：其中一個大於 7 才當成時間，「一到五」是星期
  t = t.replace(new RegExp(`(?<![週拜期初第一二三四五六七八九十])(${cn})(\\s*${RANGE_MARK}\\s*(?:${PERIOD})?\\s*)(${cn}|\\d{1,2})(?![一二三四五六七八九十\\d])`, 'gi'), (m, a, join, b) => {
    const [x, y] = [cnNumber(a), /\d/.test(b) ? Number(b) : cnNumber(b)];
    return x !== null && y !== null && x <= 24 && Math.max(x, y) > 7 ? `${x}${join}${y}` : m;
  });
  t = t.replace(new RegExp(`(點\\s*)(${cn})(\\s*分)?`, 'g'), (m, a, n) => {
    const v = cnNumber(n);
    return v !== null && v < 60 ? `${a}${pad(v)}` : m;
  });
  // 幾點幾分 → HH:mm
  t = t.replace(/(\d{1,2})\s*點\s*半/g, '$1:30');
  t = t.replace(/(\d{1,2})\s*點(?:(?=\s*\d{1,2}\s*分)\s*|)(\d{1,2})(?!\d|\s*[點月號/])(?:\s*分)?/g, (m, h, mi) => `${h}:${pad(mi)}`);
  t = t.replace(/(\d{1,2})\s*點(?:整|鐘)?/g, '$1:00');
  t = t.replace(/(\d{1,2})\s*時(?!間|段|候|薪|數)(?:\s*(\d{1,2})\s*分)?/g, (m, h, mi) => `${h}:${pad(mi || 0)}`);
  t = t.replace(LABEL_COLON_RE, ' ');
  t = t.replace(/([/月]\s*\d{1,2})\.(?=\d{1,2}\s*[/月])/g, '$1、'); // 1/2.1/3
  return TIME_FIXES.reduce((out, [re, to]) => out.replace(re, to), t);
}

// ---------------------------------------------------------------------------
// 時間
// ---------------------------------------------------------------------------
const CLOCK = '(\\d{1,2})(?:\\s*:\\s*(\\d{2})|\\.(5|00|0|15|30|45))?';
// 後面接這些字的數字是數量，不是時間
const UNITS = '元(?![旦月])|[號日月/度杯塊個人歲%成折倍趴樓次罐瓶箱盒袋顆題頁位名秒]|包(?!場)|天(?!天)|公斤|公升|小時|分鐘|cc|ml|kg';
const TIME_RANGE_RE = new RegExp(
  `(${PERIOD})?\\s*${CLOCK}\\s*(am|pm)?${JOIN}(${PERIOD})?\\s*${CLOCK}\\s*(am|pm)?(?![\\d:]|\\.\\d)(?!\\s*(?:${UNITS}))`, 'iy'
);
const STRAY_NUMBER_RE = new RegExp(`(?<!\\d)\\d{1,2}(?!\\d|\\s*(?:${UNITS}))|\\d\\s*[/:~-]\\s*\\d`);
const TIME_RANGE_COMPACT_RE = /([01]?\d|2[0-4])(00|15|30|45)\s*(?:-+|~+|至|到)\s*([01]?\d|2[0-4])(00|15|30|45)(?!\d)/y;
const OPEN_TIME_RE = new RegExp(
  `(?:${PERIOD})?\\s*(?:\\d{1,2}\\s*:\\s*\\d{2}|\\d{1,2}(?=\\s*(?:am|pm)))\\s*(?:am|pm)?\\s*(?:以後|之後|過後|後|開始|起|以前|之前|前|為止)?`, 'iy'
);
const PERIOD_ONLY_RE = /早上|上午|中午|下午|傍晚|晚上|早班|午班|中班|晚班|半天/y;
const ALL_DAY_RE = /一整天|整天|全天|全日|整日/y;
// 兩頭班：一天上兩段，中間空班（「兩頭跑」是另一個意思）
const SPLIT_RE = /(?:分成?|[上跑排做])?(?:[兩二2雙]頭班|兩頭(?!跑|燒|忙)|[兩二2]段式?班|兩段(?:式|時間|時段)?|兩個時段|分段班)/y;
// 兩段中間的空檔。「休息」也可能是請假，要寫成「中間休息」或夾在兩段時間中間，才當成空檔
const BREAK_RE = /(中間|中午|下午)?(?:會|有)?(?:空班|空檔|(休息))(?:時間)?/y;

function decimalToMinutes(dec) {
  if (dec === undefined) return 0;
  if (dec === '5') return 30;
  if (dec === '0') return 0;
  return Number(dec);
}

function applyPeriod(hour, period) {
  const p = String(period || '').toLowerCase();
  if (/^(下午|傍晚|晚上|晚|pm)$/.test(p)) return hour < 12 ? hour + 12 : hour;
  if (p === '中午') return hour >= 1 && hour <= 4 ? hour + 12 : hour;
  if ((p === '凌晨' || p === 'am') && hour === 12) return 0;
  return hour;
}

// 把兩個時間換成 24 小時制；「10-6」視為 10:00-18:00、「2-6」視為 14:00-18:00
function resolveRange({ p1, h1, m1, p2, h2, m2 }) {
  const isPm = p => /^(下午|傍晚|晚上|晚|pm)$/i.test(String(p || ''));
  let start = applyPeriod(h1, p1) * 60 + m1;
  let end = applyPeriod(h2, p2) * 60 + m2;
  if (!p1 && !p2 && h1 >= 1 && h1 <= 5 && h2 <= 12) {
    start += 720;
    if (h2 < 12) end += 720;
  } else if (!p2 && isPm(p1) && h2 < 12 && end + 720 > start) {
    end += 720;
  } else if (!p2 && end <= start && h1 <= 12 && h2 < 12 && end + 720 > start) {
    end += 720;
  }
  if (m1 > 59 || m2 > 59 || start < 0 || end > 1440 || end <= start) return null;
  const fmt = min => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
  return { start: fmt(start), end: fmt(end) };
}

// ---------------------------------------------------------------------------
// 狀態用語（順序就是判斷順序：先看不能，再看可以）
// ---------------------------------------------------------------------------
const WORK = '(?:來\\s*|去\\s*)?(?:上班|到班|排班|上(?![網線課傳架一二三四五六日天週個]))';
const CLAUSE_END = '(?:\\s*(?:$|[,，、。.!;；\\n)]|喔|哦|啦|了|耶|欸|唷|呦|吧|嗎|QQ|抱歉|不好意思|謝)|\\s+(?:\\d|[今明後大下這本]|週|禮拜|星期))';
const LETTER_START = '(?:(?<![a-z\\d])|(?<=[/月.~、-]\\s*\\d{1,2}))'; // 1/5 X、1/5x；但 2x、box 不算
const STATUS_PATTERNS = [
  { re: /不想\s*(?:來|去)?\s*上班?/y, ignore: true },
  { re: /(?:不|未|不太|無法|不能|沒辦法|沒有辦法|還沒有?)確定|不一定|還不知道|不知道|看情況|再看看/y, unsure: true },
  { re: /(?:病|事|生理|喪|婚|產|公)假|的假(?!日)|請\s*(?:一天|半天|個|特休|事|病|喪|生理)?\s*假|休假|排休|畫休|劃休|補休|特休|想休息?|要休息?|休息一天/y, status: 'leave', strong: true },
  { re: new RegExp(`不\\s*(?:可以|可|能|行|方便|克|用|要|會|能夠)?\\s*${WORK}`, 'y'), status: 'leave', strong: true },
  { re: new RegExp(`(?:無法|沒辦法|沒有辦法|沒法|不克|不能夠)\\s*(?:${WORK}|來|排)`, 'y'), status: 'leave', strong: true },
  { re: new RegExp(`(?:不能|不可以|不行|不會|無法|沒辦法|沒有辦法|沒法)\\s*(?:過)?(?:去|來|到)(?=${CLAUSE_END})`, 'y'), status: 'leave', strong: true },
  { re: /沒空|沒有空|沒時間|沒有時間|上不了班?|來不了|(?:別|不要|不用|不)排我?|不(?:去|來)了|去不了|(?:無法|不能|不克|沒辦法|不便)\s*(?:配合|前往|出席|支援)/y, status: 'leave', strong: true },
  { re: new RegExp(`(?:不可以|不能|不可|不要|不方便|無法|沒辦法|沒有辦法|有事|放假|不去|(?<!午)休息?)(?=${CLAUSE_END}|\\d)`, 'y'), status: 'leave' }, // 不能1/5上班
  { re: new RegExp(`(?:${LETTER_START}(?:off|x|ng|no|not\\s*ok)|✕|✗|×|❌|🙅)(?=${CLAUSE_END})`, 'iy'), status: 'leave' },
  { re: /不行(?!嗎)/y, status: 'leave' },
  { re: /取消|刪除|刪掉|刪|移除|拿掉/y, status: 'leave', isDelete: true },
  { re: /排?正式(?:班次|班|排班|上班)?|排?正班|排班次|橘色|橘班/y, status: 'shift', strong: true },
  { re: new RegExp(`(?:一定|確定)\\s*(?:可以|可|能|要|會)?\\s*(?:${WORK})?|藍色|藍班`, 'y'), status: 'confirmed', strong: true },
  { re: new RegExp(`(?:可以|可|能|想|要|會)\\s*${WORK}|有空|報班|排班|登記|綠色|綠班`, 'y'), status: 'available', strong: true },
  { re: /可以|[都也]行|沒問題|ok|yes|\+1(?!\d|\s*[/月號])|✓|✔|✅|⭕|🙆|🙋|👌|👍|🆗|上班|排|上(?=\s*\d{1,2}(?::\d{2})?\s*[-~到至])/iy, status: 'available' },
  { re: new RegExp(`(?:行|能)(?=${CLAUSE_END})|可(?=[\\s\\d]|${CLAUSE_END})|(?:${LETTER_START}[vo]|[○◯〇])(?=${CLAUSE_END})`, 'iy'), status: 'available' }
];

// 緊接在「可以」「上班」前面的否定（不太、沒有要、很難、不要幫我…）：意思要反過來。「沒課可以上班」的「沒」不是在否定上班
const NEGATED_RE = /(?:不|沒|沒有|無|很難|難以|別|勿)(?:太|大|怎麼|是|有|要|想|會|能夠?|可以?|幫|替|給|我|再|辦法|用|必|得|那麼|很)*$|(?:不|沒)\s+$/;
const FILLER_RE = /我的意思是|中間|不好意思|小幫手|這幾天|這些天|謝謝|感謝|麻煩|哈囉|早安|午安|晚安|抱歉|幫我|幫忙|一下|時間|時段|日期|店長|全部|那天|當天|這天|應該|可能|開始|以後|之後|另外|還有|以及|然後|一起|下班|結束|離開|左右|之間|(?:最多|最早|最晚|最快|只能|只有|才能|才可以)到?|配合|支援|到(?:打烊|關店)|改成|改為|改到|會(?!議)|\ud83c[\udffb-\udfff]|[\u200d\ufe0f♀♂]|[我的都也跟和與及是有在喔哦噢啦了耶欸唷呦呀啊吧請您你妳好嗨那班先再還要想幫替給把等從就來去走只才改:;,.!~&+\-、。，！；：（）()「」『』【】\[\]"'\s]/g;

const STATUS_RANK = { leave: 4, shift: 3, confirmed: 2, available: 1 };

// ---------------------------------------------------------------------------
// 日期用語
// ---------------------------------------------------------------------------
const RELATIVE_DAYS = [
  [/大後天/y, 3], [/後天/y, 2], [/明天|明日|明早|明晚/y, 1], [/今天|今日|今晚|今早/y, 0], [/昨天|昨日/y, -1], [/大前天|前天/y, -2]
];
const WEEK_PREFIX = '(下下個?|下個?|這個?|本|上個?)?\\s*(?:週|禮拜|星期)';
const WEEKDAY_CHARS = '[二三四五六日天](?![點個])|一(?![起定樣直點些個]|下(?!午))';
const WEEKDAY_NUMBER = '[1-7](?![\\d:/.點個])';
const WEEKDAY_RE = new RegExp(`${WEEK_PREFIX}(?:\\s*((?:${WEEKDAY_CHARS})(?:\\s*[、,和跟及]?\\s*(?:${WEEKDAY_CHARS}))*)|(${WEEKDAY_NUMBER}(?:\\s*[、,和跟及]\\s*${WEEKDAY_NUMBER}(?!\\s*[-~到至ap]))*))`, 'y');
const WEEKDAY_NEXT_RE = new RegExp(`^(?:${WEEKDAY_CHARS}|${WEEKDAY_NUMBER})`);
const WEEKEND_RE = new RegExp(`${WEEK_PREFIX}末`, 'y');
const WEEKDAYS_RE = new RegExp(`${WEEK_PREFIX}\\s*(?:平日|的?平日)`, 'y');
const WHOLE_WEEK_RE = new RegExp(`(下下個?|下個?|這個?|本)\\s*(?:週|禮拜|星期)`, 'y');

const RANGE_JOIN_RE = /\s*(?:-+|~+|至|到)\s*/y;
const LIST_JOIN_RE = /\s*[、,和跟及&+]\s*/y;

function weekPrefixOffset(prefix) {
  const p = String(prefix || '').replace('個', '');
  if (p === '下下') return 2;
  if (p === '下') return 1;
  if (p === '上') return -1;
  if (p === '這' || p === '本') return 0;
  return null; // 沒寫哪一週
}

const HOLIDAYS = { '元旦': [1, 1], '跨年': [12, 31], '跨年夜': [12, 31], '聖誕節': [12, 25], '耶誕節': [12, 25], '平安夜': [12, 24] };
const HOLIDAY_RE = /(元旦|跨年夜?|聖誕節|耶誕節|平安夜)(?!\s*(?:之?後|之?前|連假|那(?!天)|隔|過|完))/y;
// 需要對照行事曆才知道是哪一天的說法；句子裡沒有明確寫出幾月幾號時，不能只憑「禮拜三」就決定
const VAGUE_DATE_RE = /跨年|元旦|聖誕|耶誕|過年|除夕|初[一二三四五六七八九十]|春節|寒假|暑假|連假|開學|期末|期中|月底|月初|月中|年底|年初|(?:之後|以後|之前|後面|前面)那|隔[天週]|第[一二三四1-4]個|\d月(?!\s*\d)|[下這本]個?月(?!\s*\d)|隨時/;

const MMDD_RE = new RegExp(`(0[1-9]|1[0-2])([0-3]\\d)(?!\\d|\\s*(?:[-~至到:.]|${UNITS}))(?:(?<!00|15|30|45)|(?=\\s*\\d{1,2}(?::\\d{2})?\\s*[-~到至]))`, 'y');

class DateReader {
  constructor(now) {
    this.today = todaySerial(now);
    this.todayParts = serialToParts(this.today);
    // 一週從星期一開始
    this.monday = this.today - ((this.todayParts.dow + 6) % 7);
    this.lateNight = ((Number(now) + TW_OFFSET_MS) % DAY_MS) / 3600000 < LATE_NIGHT_HOURS;
  }

  ok(serial, extra = {}) {
    return { serial, ...extra };
  }

  invalid(raw) {
    return { serial: null, problem: 'invalid', raw };
  }

  // 沒寫年份：剛過去的視為寫錯（1 月初說「12/31」是去年剛過的那天），其他用接下來最近的那一天
  monthDay(m, d, raw) {
    const inYears = (...years) => years.map(y => ymdToSerial(y, m, d)).filter(serial => serial !== null);
    const { y } = this.todayParts;
    const justPassed = inYears(y, y - 1).find(serial => serial < this.today && this.today - serial <= RECENT_PAST_DAYS);
    if (justPassed !== undefined) return this.ok(justPassed, { problem: 'past', raw });
    const next = inYears(y, y + 1).find(serial => serial >= this.today);
    return next === undefined ? this.invalid(raw) : this.ok(next);
  }

  dayOfMonth(d, raw, monthOffset = null) {
    let { y, m } = this.todayParts;
    const offset = monthOffset === null ? (d < this.todayParts.d ? 1 : 0) : monthOffset;
    m += offset;
    while (m > 12) { m -= 12; y += 1; }
    const serial = ymdToSerial(y, m, d);
    if (serial === null) return this.invalid(raw);
    return serial < this.today ? this.ok(serial, { problem: 'past', raw }) : this.ok(serial);
  }

  weekday(prefix, dowChar, raw) {
    const map = { '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '日': 7, '天': 7 };
    const dow = map[dowChar] || Number(dowChar);
    const offset = weekPrefixOffset(prefix);
    let serial;
    if (offset === null) {
      // 只說「禮拜五」：取下一個禮拜五（今天剛好是禮拜五時，今天會說「今天」）
      serial = this.monday + dow - 1;
      if (serial === this.today && this.lateNight) return this.ok(serial + 7, { relative: true, alt: serial, word: raw });
      if (serial <= this.today) serial += 7;
    } else {
      serial = this.monday + offset * 7 + dow - 1;
    }
    return serial < this.today ? this.ok(serial, { problem: 'past', raw, relative: true }) : this.ok(serial, { relative: true });
  }

  // 從 pos 開始讀一個日期用語，讀不到回傳 null
  read(text, pos) {
    const hit = this.readDate(text, pos);
    if (!hit || !hit.items || hit.items.some(d => d.relative && !d.dayWord)) return hit;
    const end = this.checkWeekday(text, hit.end, hit.items);
    return { ...hit, end };
  }

  // 「1/5（二）」「1/5 星期二」後面的星期只是註記；跟日期對不起來就要回問
  checkWeekday(text, end, items) {
    const re = /\s*(?:\(\s*(?:週|星期|禮拜)?\s*([一二三四五六日天])\s*\)|(?:週|星期|禮拜)\s*([一二三四五六日天])(?![一二三四五六日天、起]))/y;
    re.lastIndex = end;
    const m = re.exec(text);
    if (!m) return end;
    const said = (m[1] || m[2]).replace('天', '日');
    const last = items[items.length - 1];
    const matches = serial => WEEKDAY_NAMES[serialToParts(serial).dow] === said;
    if (last.serial !== null && !last.problem) {
      if (matches(last.serial)) last.alt = undefined;
      else if (last.alt !== undefined && matches(last.alt)) Object.assign(last, { serial: last.alt, alt: undefined });
      else Object.assign(last, { problem: 'weekday', said });
    }
    return end + m[0].length;
  }

  readDate(text, pos) {
    let m;
    const at = re => { re.lastIndex = pos; return re.exec(text); };

    if ((m = at(/(20\d{2})\s*[/\-.年]\s*(\d{1,2})\s*[/\-.月]\s*(\d{1,2})(?:\s*[號日]|(?!\d))/y))) {
      const serial = ymdToSerial(Number(m[1]), Number(m[2]), Number(m[3]));
      const item = serial === null ? this.invalid(m[0].trim()) : this.ok(serial, { explicitYear: true });
      if (serial !== null && serial < this.today) Object.assign(item, { problem: 'past', raw: m[0].trim() });
      return { items: [item], end: pos + m[0].length, month: Number(m[2]), year: Number(m[1]) };
    }
    if ((m = at(/(1[01]\d)\s*[/年]\s*(\d{1,2})\s*[/月]\s*(\d{1,2})(?:\s*[號日]|(?!\d))/y))) {
      const y = Number(m[1]) + 1911;
      const serial = ymdToSerial(y, Number(m[2]), Number(m[3]));
      const item = serial === null ? this.invalid(m[0].trim()) : this.ok(serial, { explicitYear: true });
      if (serial !== null && serial < this.today) Object.assign(item, { problem: 'past', raw: m[0].trim() });
      return { items: [item], end: pos + m[0].length, month: Number(m[2]), year: y };
    }
    if ((m = at(/(\d{1,2})\s*[/月]\s*(\d{1,2})(?:\s*[號日]|(?![\d:]))/y))) {
      const month = Number(m[1]);
      return { items: [this.monthDay(month, Number(m[2]), m[0].trim())], end: pos + m[0].length, month };
    }
    // 12.30 這種寫法（不是時間區間時才會走到這裡）
    if ((m = at(/(\d{1,2})\.(\d{1,2})(?![\d:.]|\s*(?:-|~|至|到|小時|元|塊|度|%))/y))) {
      const month = Number(m[1]);
      if (month >= 1 && month <= 12 && Number(m[2]) >= 1 && Number(m[2]) <= 31) {
        return { items: [this.monthDay(month, Number(m[2]), m[0])], end: pos + m[0].length, month };
      }
    }
    // 1231、0105 這種寫法；1030 也可能是 10:30，後面有另外寫時間才當成日期
    if ((m = at(MMDD_RE)) && Number(m[2]) >= 1 && Number(m[2]) <= 31) {
      const month = Number(m[1]);
      return { items: [this.monthDay(month, Number(m[2]), m[0])], end: pos + m[0].length, month };
    }
    // 12-30 這種寫法：第二個數字不可能是時間，才當成日期
    if ((m = at(/(\d{1,2})-(\d{1,2})(?![\d:.\-/])/y)) && Number(m[1]) >= 1 && Number(m[1]) <= 12 && Number(m[2]) > 24 && Number(m[2]) <= 31) {
      const month = Number(m[1]);
      return { items: [this.monthDay(month, Number(m[2]), m[0])], end: pos + m[0].length, month };
    }
    if ((m = at(/(下下個月|下個月|下月|這個月|本月|這月)\s*(\d{1,2})(?:\s*[號日]|(?![\d:]))/y))) {
      const offset = m[1].startsWith('下下') ? 2 : (m[1].startsWith('下') ? 1 : 0);
      return { items: [this.dayOfMonth(Number(m[2]), m[0].trim(), offset)], end: pos + m[0].length, monthOffset: offset };
    }
    // 5、6、8 號
    if ((m = at(/(\d{1,2})((?:\s*[、,和跟及]\s*\d{1,2})+)\s*[號日]/y))) {
      const days = [m[1], ...m[2].match(/\d{1,2}/g)].map(Number);
      return { items: days.map(d => this.dayOfMonth(d, `${d}號`)), end: pos + m[0].length };
    }
    // 5-8 號
    if ((m = at(/(\d{1,2})\s*(?:-+|~+|至|到)\s*(\d{1,2})\s*[號日]/y))) {
      const a = this.dayOfMonth(Number(m[1]), `${m[1]}號`);
      const b = this.dayOfMonth(Number(m[2]), `${m[2]}號`);
      return { items: this.expand(a, b, m[0].trim()), end: pos + m[0].length };
    }
    if ((m = at(/(\d{1,2})-(\d{1,2})(?![\d:.\-/])/y)) && Number(m[1]) > 12 && Number(m[2]) > 24 && Number(m[2]) <= 31 && Number(m[1]) < Number(m[2])) {
      return { items: this.expand(this.dayOfMonth(Number(m[1]), m[0]), this.dayOfMonth(Number(m[2]), m[0]), m[0]), end: pos + m[0].length };
    }
    if ((m = at(/(\d{1,2})((?:\s*[、,]\s*\d{1,2})+)(?!\s*[\d:.\-~/月點個人元塊杯%])/y))) {
      const days = [m[1], ...m[2].match(/\d{1,2}/g)].map(Number);
      if (days.every(d => d >= 1 && d <= 31)) {
        return { items: days.map(d => this.dayOfMonth(d, `${d}號`)), end: pos + m[0].length };
      }
    }
    if ((m = at(/(\d{1,2})\s*[號日]/y))) {
      return { items: [this.dayOfMonth(Number(m[1]), m[0].trim())], end: pos + m[0].length };
    }
    if ((m = at(HOLIDAY_RE))) {
      return { items: [this.monthDay(...HOLIDAYS[m[1]], m[1])], end: pos + m[0].length };
    }
    for (const [re, delta] of RELATIVE_DAYS) {
      if ((m = at(re))) {
        const item = this.ok(this.today + delta, { relative: true, dayWord: true });
        if (delta < 0) Object.assign(item, { problem: 'past', raw: m[0] });
        else if (delta > 0 && this.lateNight) Object.assign(item, { alt: item.serial - 1, word: m[0] });
        return { items: [item], end: pos + m[0].length };
      }
    }
    if ((m = at(WEEKEND_RE))) {
      return { items: ['六', '日'].map(c => this.weekday(m[1] || (this.todayParts.dow === 6 ? '' : '這'), c, m[0])).filter(i => i.problem !== 'past' || m[1]), end: pos + m[0].length };
    }
    if ((m = at(WEEKDAYS_RE)) && m[1]) {
      return { items: ['一', '二', '三', '四', '五'].map(c => this.weekday(m[1], c, m[0])).filter(i => i.problem !== 'past'), end: pos + m[0].length };
    }
    if ((m = at(WEEKDAY_RE))) {
      const chars = (m[2] || m[3]).match(/[一二三四五六日天1-7]/g);
      return {
        items: chars.map(c => this.weekday(m[1], c, `${m[1] || ''}週${c}`)),
        end: pos + m[0].length,
        weekPrefix: m[1] || null
      };
    }
    if ((m = at(WHOLE_WEEK_RE))) {
      return { wholeWeek: weekPrefixOffset(m[1]), raw: m[0], end: pos + m[0].length };
    }
    return null;
  }

  // 日期區間展開成每一天
  expand(a, b, raw) {
    if (!a || !b || a.serial === null || b.serial === null) return [this.invalid(raw)];
    if (a.problem) return [a];
    if (b.serial < a.serial || b.serial - a.serial > MAX_ENTRIES) return [this.invalid(raw)];
    const out = [];
    for (let s = a.serial; s <= b.serial; s += 1) out.push(this.ok(s, { relative: Boolean(a.relative || b.relative) }));
    return out;
  }

  // 讀一個日期，並一併處理後面的「～1/8」「、6、8」
  readPhrase(text, pos) {
    const first = this.read(text, pos);
    if (!first || first.wholeWeek !== undefined) return first;
    const items = [...first.items];
    let end = first.end;

    // 區間：1/5～1/8、1/5-8、週一到週五
    RANGE_JOIN_RE.lastIndex = end;
    const join = RANGE_JOIN_RE.exec(text);
    if (join && items.length >= 1) {
      const next = end + join[0].length;
      let last = null;
      let lastEnd = next;
      const second = this.read(text, next);
      if (second && second.items && second.items.length === 1) {
        last = second.items[0];
        lastEnd = second.end;
        // 「下週一到週五」：後面沒寫哪一週時，跟前面同一週
        if (first.weekPrefix !== undefined && second.weekPrefix === null) {
          const { dow } = serialToParts(last.serial);
          const base = items[items.length - 1].serial;
          const baseDow = (serialToParts(base).dow + 6) % 7;
          last = this.ok(base - baseDow + ((dow + 6) % 7), { relative: true });
        }
      } else if (first.weekPrefix !== undefined && WEEKDAY_NEXT_RE.test(text.slice(next))) {
        const base = items[items.length - 1].serial;
        const dow = /\d/.test(text[next]) ? Number(text[next]) - 1 : '一二三四五六日'.indexOf(text[next].replace('天', '日'));
        last = this.ok(base - ((serialToParts(base).dow + 6) % 7) + dow, { relative: true });
        lastEnd = next + 1;
      } else if (first.month) {
        const bare = /(\d{1,2})(?:\s*[號日]|(?!\d|\s*[:/.]|\s*(?:am|pm)))/iy;
        bare.lastIndex = next;
        const b = bare.exec(text);
        if (b && Number(b[1]) >= 1 && Number(b[1]) <= 31) {
          const base = serialToParts(items[items.length - 1].serial ?? this.today);
          const serial = ymdToSerial(base.y, first.month, Number(b[1]));
          last = serial === null ? this.invalid(b[0]) : this.ok(serial);
          lastEnd = next + b[0].length;
        }
      }
      if (last) {
        const from = items.pop();
        const raw = text.slice(pos, lastEnd).trim();
        const span = (from.serial !== null && last.serial !== null) ? this.expand(from, last, raw) : [this.invalid(raw)];
        return { items: [...items, ...span], end: lastEnd };
      }
    }

    // 清單：1/5、6、8（後面的數字沿用同一個月）
    if (first.month) {
      for (;;) {
        LIST_JOIN_RE.lastIndex = end;
        const sep = LIST_JOIN_RE.exec(text);
        if (!sep) break;
        const bare = /(\d{1,2})(?:\s*[號日]|(?!\d|\s*(?:[:/.\-~]|月|點|至|到|am|pm|個|小時|人)))/iy;
        bare.lastIndex = end + sep[0].length;
        const b = bare.exec(text);
        if (!b || Number(b[1]) < 1 || Number(b[1]) > 31) break;
        items.push(first.year
          ? this.explicitDay(first.year, first.month, Number(b[1]))
          : this.monthDay(first.month, Number(b[1]), `${first.month}/${b[1]}`));
        end = this.checkWeekday(text, end + sep[0].length + b[0].length, items);
      }
    }
    return { items, end };
  }

  explicitDay(y, m, d) {
    const serial = ymdToSerial(y, m, d);
    if (serial === null) return this.invalid(`${y}/${m}/${d}`);
    return serial < this.today
      ? this.ok(serial, { explicitYear: true, problem: 'past', raw: `${y}/${m}/${d}` })
      : this.ok(serial, { explicitYear: true });
  }
}

// ---------------------------------------------------------------------------
// 人名
// ---------------------------------------------------------------------------
function buildPeopleIndex(staff) {
  const list = [];
  for (const u of (staff || [])) {
    const names = [u.name, ...String(u.lineAlias || '').split(/[,，、/／|]+/)];
    for (const raw of names) {
      const key = normalizeName(raw);
      if (!key || key === 'admin') continue;
      list.push({ key, user: u, latin: /^[\x20-\x7e]+$/.test(key) });
    }
  }
  // 名字長的先比對，避免「小明」搶走「小明明」
  return list.sort((a, b) => b.key.length - a.key.length);
}

function readPerson(lower, pos, people) {
  for (const p of people) {
    if (!lower.startsWith(p.key, pos)) continue;
    const prev = lower[pos - 1] || '';
    const next = lower[pos + p.key.length] || '';
    if (p.latin) {
      if (/[a-z0-9]/.test(prev) || /[a-z0-9]/.test(next)) continue;
    } else if (p.key.length === 1 && !/[幫替給把]/.test(prev)) {
      continue; // 單一個字的名字太容易誤判，只接受「幫○」這種寫法
    }
    return p;
  }
  return null;
}

// 「明天 12/31」「週三 1/6」：緊接著的兩種寫法指同一天時，只算明確寫出日期的那個；不是同一天就回傳 null
function sameDay(a, b) {
  if (!a || a.problem || b.problem || Boolean(a.relative) === Boolean(b.relative)) return null;
  const [vague, exact] = a.relative ? [a, b] : [b, a];
  const same = vague.dayWord
    ? [vague.serial, vague.alt].includes(exact.serial)
    : serialToParts(vague.serial).dow === serialToParts(exact.serial).dow;
  return same ? exact : null;
}

// ---------------------------------------------------------------------------
// 斷句
// ---------------------------------------------------------------------------
function newSegment(inheritedPeople) {
  const people = inheritedPeople || [];
  return { people, peopleInherited: people.length > 0, dates: [], times: [], status: null, isDelete: false, split: false, leftover: '', closed: false };
}

// 說了兩頭班，但那個人那天還沒湊滿兩段
const lacksHalf = (seg, segments) => seg.split && seg.status !== 'leave' && segments
  .filter(s => s.status !== 'leave' && s.dates.some(d => seg.dates.some(x => x.serial === d.serial)))
  .filter(s => s.people.length === 0 || seg.people.length === 0 || s.people.some(p => seg.people.some(x => x.id === p.id)))
  .flatMap(s => s.times).length < 2;

function addStatus(seg, status, isDelete) {
  if (seg.status && (seg.status === 'leave') !== (status === 'leave')) seg.mixed = true;
  if (!seg.status) seg.statusFirst = seg.times.length === 0;
  if (!seg.status || STATUS_RANK[status] > STATUS_RANK[seg.status]) Object.assign(seg, { status, isDelete });
  else if (status === 'leave' && !isDelete) seg.isDelete = false;
}

// 一天排好幾個人（10-14 亮亮，17-21 怡辰／正式班 亮亮跟怡辰 10-14，小安 17-21）：每段時間算在寫在一起的那幾個人身上。
// run 是同一天的幾段，trail 是依序讀到的時間 T、人名 P、狀態 S、空班 G；不是整齊的「時間＋名字」或「名字＋時間」就照原樣
function regroupByPeople(run, trail) {
  const tokens = trail.filter(t => run.includes(t.seg));
  const order = tokens.map(t => t.kind).join('');
  const timesFirst = /^S*(?:T+S*P+S*)+$/.test(order), namesFirst = /^S*(?:P+S*T+S*)+$/.test(order);
  if ((!timesFirst && !namesFirst) || tokens.filter(t => t.kind === 'P').length < 2 || run.some(s => s.doubtful || s.mixed)) return run;
  const [head, rest] = timesFirst ? ['T', 'people'] : ['P', 'times'];
  const groups = [];
  for (const { kind, value } of tokens) {
    if (groups.length === 0 || (kind === head && groups[groups.length - 1][rest].length > 0)) {
      groups.push({ ...newSegment(null), dates: [...run[0].dates], closed: true });
    }
    const group = groups[groups.length - 1];
    if (kind === 'T') group.times.push(value);
    else if (kind === 'P') group.people = [...group.people.filter(u => u.id !== value.id), value];
    else if (value === 'split') group.split = true;
    else addStatus(group, value.status, value.isDelete);
  }
  groups[0].leftover = run.map(s => s.leftover).join('');
  return groups;
}

// 同一段時間說了兩次只算一次
const uniqueTimes = times => times.filter((t, i) => times.findIndex(x => x.start === t.start && x.end === t.end) === i);

const isInside = (gap, whole) => Boolean(gap && whole) && whole.start < gap.start && gap.end < whole.end;

// 讀「空班」「中間休息」這種空檔；不是在講空檔就回傳 null
function readBreak(text, pos, seg) {
  BREAK_RE.lastIndex = pos;
  const m = BREAK_RE.exec(text);
  if (!m) return null;
  const rest = text.slice(pos + m[0].length);
  TIME_RANGE_RE.lastIndex = /^[\s,、]*/.exec(rest)[0].length;
  const timeFollows = TIME_RANGE_RE.test(rest);
  const count = seg.times.length;
  const between = (count > 0 && timeFollows) || isInside(seg.times[count - 1], seg.times[count - 2]);
  const isBreak = m[2] ? between || (m[1] === '中間' && (count > 0 || seg.split)) || (m[1] && count > 1) : count > 0 || timeFollows;
  if (!isBreak) return null;
  // 「10-14 休息，17-21 可以上班」：前面那段是要上班，還是要休息？
  const doubtful = Boolean(m[2]) && m[1] !== '中間' && between && !seg.split && /[可能行]|上班|確定|ok/i.test(rest);
  return { length: m[0].length, at: count, timeFollows, doubtful };
}

// 「10-21 空班 14-17」：從整段時間扣掉空檔，變成 10-14 和 17-21。「10-14 空班 17-21」本來就是兩段，不用動
function cutOutBreak(times, { at, timeFollows }) {
  const next = timeFollows ? times[at] : null;
  const [whole, gap] = isInside(times[at - 1], times[at - 2]) ? [at - 2, at - 1] : [at - 1, at];
  if (isInside(times[gap], times[whole]) && (gap < at || next)) {
    const [from, to] = [times[whole], times[gap]];
    return [...times.slice(0, whole), { start: from.start, end: to.start }, { start: to.end, end: from.end }, ...times.slice(gap + 1)];
  }
  return at === 0 && next ? times.slice(1) : times; // 「空班 14-17」：這段不是要上班
}

function analyze(text, { now = Date.now(), staff = [] } = {}) {
  const clean = normalizeText(text);
  const lower = clean.toLowerCase();
  const people = buildPeopleIndex(staff);
  const reader = new DateReader(now);

  const flags = {
    clean, hasDate: false, hasTime: false, hasStrong: false, hasWeak: false, unsure: false, allDay: false,
    openTime: false, periodHint: null, wholeWeek: null, split: false, append: /也(?:可以|可|行|能|是|要)|另外|再加|加開/.test(clean)
  };
  let lastDateEnd = -1;
  let runStart = 0; // 從這裡到目前位置，都是還沒看懂的字
  let lastPeriod = null; // 最近讀到的「下午」「晚上」，後面緊接著時間時要套用
  const periodBefore = at => (lastPeriod && /^[\s,的話是我可以都]*$/.test(clean.slice(lastPeriod.end, at)) ? lastPeriod.word : undefined);
  let segments = [];
  let seg = newSegment(null);
  const trail = [];
  const note = (kind, value) => trail.push({ kind, value, seg });
  let leftover = '';
  let pos = 0;

  // 人名寫在日期前面（亮亮 1/5…）或後面（1/5 亮亮…），以整句第一次出現的順序為準
  let personFirst = null;
  const closeIfNeeded = () => {
    if (seg.dates.length > 0) {
      const sameDates = seg.dates;
      segments.push(seg);
      seg = { ...newSegment(personFirst ? seg.people : null), sameDates };
    }
  };
  // 「亮亮 1/5 10-14，怡辰 17-21」：怡辰沒有再說日期，就是同一天
  const adoptDates = () => {
    if (seg.dates.length === 0 && seg.sameDates && !seg.peopleInherited && (seg.times.length > 0 || seg.status)) seg.dates = [...seg.sameDates];
  };

  while (pos < clean.length) {
    const person = readPerson(lower, pos, people);
    if (person) {
      if (personFirst === null) personFirst = true;
      const { dates, datesAtName } = seg;
      if (personFirst) {
        adoptDates();
        closeIfNeeded();
      } else if (dates.length > 0 && seg.people.length > 0 && (seg.times.length > 0 || seg.status)) {
        segments.push(seg);
        seg = { ...newSegment(null), dates: [...dates], sameDay: true, closed: true };
      } else if (datesAtName > 0 && dates.length > datesAtName) {
        // 「1/5 亮亮、1/6 怡辰 10-18」：日期各是各的，時間一起用
        segments.push({ ...seg, dates: dates.slice(0, datesAtName), sharesTime: true });
        seg = { ...newSegment(null), dates: dates.slice(datesAtName) };
      }
      // 「亮亮和怡辰 1/5」兩個人一起；沿用上一段的人名則以新寫的為準
      if (seg.peopleInherited) { seg.people = []; seg.peopleInherited = false; }
      if (!seg.people.some(u => u.id === person.user.id)) seg.people = [...seg.people, person.user];
      seg.datesAtName = seg.dates.length;
      note('P', person.user);
      pos += person.key.length;
      continue;
    }

    SPLIT_RE.lastIndex = pos;
    const split = SPLIT_RE.exec(clean);
    const gap = split ? null : readBreak(clean, pos, seg);
    if (split || gap) {
      if (split && NEGATED_RE.test(clean.slice(runStart, pos))) seg.doubtful = true; // 「不要兩頭班」
      if (gap) seg.gap = gap;
      if (gap && gap.doubtful) seg.doubtful = true;
      seg.split = flags.split = true;
      note(gap ? 'G' : 'S', 'split');
      seg.closed = seg.dates.length > 0;
      pos += split ? split[0].length : gap.length;
      runStart = pos;
      continue;
    }

    // 不可以從一串數字的中間開始讀（但「1/5下午2點」的「下」可以接在數字後面）
    const midNumber = /\d/.test(clean[pos]) && /\d[:.]?$/.test(clean.slice(Math.max(0, pos - 2), pos));

    // 時間區間要比日期先看，避免「10-18」被當成 10 月 18 日
    TIME_RANGE_RE.lastIndex = pos;
    const tm = TIME_RANGE_RE.exec(clean);
    const isDashDate = tm && !tm[1] && !tm[3] && !tm[4] && !tm[5] && !tm[6] && !tm[8] && !tm[9] && !tm[10] && Number(tm[7]) > 24;
    const startsWithYear = /^20\d{2}\s*[/\-.年]/.test(clean.slice(pos));
    if (tm && !isDashDate && !startsWithYear && !midNumber) {
      const range = resolveRange({
        p1: tm[1] || tm[5] || (tm[6] || tm[10] ? undefined : periodBefore(pos)), h1: Number(tm[2]), m1: tm[3] !== undefined ? Number(tm[3]) : decimalToMinutes(tm[4]),
        p2: tm[6] || tm[10], h2: Number(tm[7]), m2: tm[8] !== undefined ? Number(tm[8]) : decimalToMinutes(tm[9])
      });
      flags.hasTime = true;
      if (range) {
        // 「10-14 不行，15-19 可以」：同一天的下一段時間
        if (seg.dates.length > 0 && seg.times.length > 0 && seg.status) {
          const { dates, doubtful } = seg;
          segments.push(seg);
          seg = newSegment(segments[segments.length - 1].people);
          Object.assign(seg, { dates: [...dates], doubtful, continues: true, sameDay: true });
        }
        seg.times.push(range);
        note('T', range);
        seg.closed = seg.dates.length > 0;
      } else {
        flags.openTime = true;
      }
      pos += tm[0].length;
      runStart = pos;
      continue;
    }
    TIME_RANGE_COMPACT_RE.lastIndex = pos;
    const cm = TIME_RANGE_COMPACT_RE.exec(clean);
    if (cm && !startsWithYear && !midNumber) {
      const range = resolveRange({ h1: Number(cm[1]), m1: Number(cm[2]), h2: Number(cm[3]), m2: Number(cm[4]) });
      if (range) {
        flags.hasTime = true;
        seg.times.push(range);
        note('T', range);
        seg.closed = seg.dates.length > 0;
        pos += cm[0].length;
        continue;
      }
    }

    // 「12/31 9,14」：日期後面空一格的一串數字，可能是日也可能是時間，不能猜
    const stray = seg.dates.length > 0 && !midNumber && /[\d)）天日號]\s*$/.test(clean.slice(0, pos))
      ? /^\d{1,2}(?:\s*[、,]\s*\d{1,2})+(?!\s*[號日\d/月])/.exec(clean.slice(pos))
      : null;
    if (stray) {
      leftover += stray[0];
      seg.leftover += stray[0];
      pos += stray[0].length;
      continue;
    }

    const phrase = /[\d今明昨前後大下這本上週禮星元跨聖耶平]/.test(clean[pos]) && !midNumber
      ? reader.readPhrase(clean, pos)
      : null;
    if (phrase) {
      flags.hasDate = true;
      if (personFirst === null) personFirst = false;
      if (seg.dates.length > 0 && seg.closed) closeIfNeeded();
      if (phrase.wholeWeek !== undefined) {
        flags.wholeWeek = { offset: phrase.wholeWeek, raw: phrase.raw };
        if (/都|每天|天天|整週|整個禮拜|整個星期|全部/.test(clean)) {
          const from = Math.max(reader.monday + phrase.wholeWeek * 7, reader.today);
          const to = reader.monday + phrase.wholeWeek * 7 + 6;
          for (let s = from; s <= to; s += 1) seg.dates.push(reader.ok(s));
          flags.wholeWeek = null;
        }
      } else {
        const same = phrase.items.length === 1 && /^[\s(（]*$/.test(clean.slice(lastDateEnd, pos)) && lastDateEnd >= 0
          ? sameDay(seg.dates[seg.dates.length - 1], phrase.items[0])
          : null;
        if (same) seg.dates.splice(-1, 1, same);
        else seg.dates.push(...phrase.items);
        lastDateEnd = phrase.end;
      }
      if ((phrase.items || []).some(d => !d.relative)) flags.hasExactDate = true;
      if (/^\s*(?:開始|起(?!床)|以後|之後|以前|之前)/.test(clean.slice(phrase.end))) flags.openDate = true;
      if (/早|晚/.test(clean.slice(pos, phrase.end))) {
        flags.periodHint = flags.periodHint || clean.slice(pos, phrase.end);
        if (/晚/.test(clean.slice(pos, phrase.end))) lastPeriod = { word: '晚上', end: phrase.end };
      }
      pos = phrase.end;
      runStart = pos;
      continue;
    }

    if (clean.startsWith('六日', pos)) {
      // 前面已經寫了日期時只是註記（1/2、1/3 六日），單獨寫才是指這個週末
      if (seg.dates.length === 0) {
        flags.hasDate = true;
        seg.dates.push(...['六', '日'].map(c => reader.weekday('', c, '六日')));
      }
      pos += 2;
      continue;
    }

    const change = seg.times.length > 0 ? /^(?:改成|改為|改到|換成|改)/.exec(clean.slice(pos)) : null;
    if (change) {
      seg.times = [];
      pos += change[0].length;
      continue;
    }

    ALL_DAY_RE.lastIndex = pos;
    const ad = ALL_DAY_RE.exec(clean);
    if (ad) {
      seg.times.push({ start: DEFAULT_START, end: DEFAULT_END, allDay: true });
      flags.allDay = true;
      seg.closed = seg.dates.length > 0;
      pos += ad[0].length;
      continue;
    }
    OPEN_TIME_RE.lastIndex = pos;
    const ot = OPEN_TIME_RE.exec(clean);
    if (ot && !midNumber) {
      flags.openTime = true;
      pos += ot[0].length;
      continue;
    }
    PERIOD_ONLY_RE.lastIndex = pos;
    const po = PERIOD_ONLY_RE.exec(clean);
    if (po) {
      flags.periodHint = flags.periodHint || po[0];
      pos += po[0].length;
      if (/下午|傍晚|晚上|晚班/.test(po[0])) lastPeriod = { word: po[0].replace('晚班', '晚上'), end: pos };
      continue;
    }

    let matched = null;
    for (const pat of STATUS_PATTERNS) {
      pat.re.lastIndex = pos;
      const sm = pat.re.exec(clean);
      if (sm && sm[0]) { matched = { pat, len: sm[0].length }; break; }
    }
    if (matched) {
      const { pat, len } = matched;
      const before = clean.slice(runStart, pos);
      const negation = NEGATED_RE.exec(before);
      const negated = Boolean(negation);
      if (negated) {
        leftover = leftover.slice(0, -negation[0].length);
        seg.leftover = seg.leftover.slice(0, -negation[0].length);
      }
      if (pat.unsure) flags.unsure = true;
      else if (pat.ignore) seg.doubtful = true;
      else {
        // 「不是不行」「沒有要請假」：否定的否定，不能猜
        if (negated && pat.status === 'leave') seg.doubtful = true;
        // 「原本不行，現在可以了」：以後面的為準
        if (seg.status && /現在|後來|改成|變成/.test(before) && /原本|本來|之前|剛剛/.test(clean.slice(0, pos))) {
          Object.assign(seg, { status: null, isDelete: false, mixed: false });
        }
        const status = negated ? 'leave' : pat.status;
        const isDelete = Boolean(pat.isDelete) && !negated;
        if (pat.strong) flags.hasStrong = true; else flags.hasWeak = true;
        if (status === 'leave' && !isDelete) flags.hasLeave = true;
        seg.closed = seg.dates.length > 0;
        addStatus(seg, status, isDelete);
        note('S', { status, isDelete });
      }
      pos += len;
      runStart = pos;
      continue;
    }

    // 標點、數字、日期之後重新算起
    if (/[,，、。.!;；\n\d]/.test(clean[pos])) runStart = pos + 1;
    leftover += clean[pos];
    seg.leftover += clean[pos];
    pos += 1;
  }
  adoptDates();
  segments.push(seg);
  let runs = [];
  for (const s of segments) (s.sameDay ? runs[runs.length - 1] : runs[runs.push([]) - 1]).push(s);
  runs = runs.map(run => (run[0].dates.length > 0 ? regroupByPeople(run, trail) : run));
  for (let i = 0; i < runs.length - 1; i += 1) {
    const [last, next] = [runs[i][runs[i].length - 1], runs[i + 1][0]];
    if (last.sharesTime) Object.assign(last, { times: [...next.times], split: next.split });
    // 「1/5 亮亮 10-14 怡辰 1/6 17-21」：名字後面接著新的日期，就是那一天的
    if (last.sameDay && last.times.length === 0 && !last.status && next.people.length === 0) next.people = runs[i].pop().people;
  }
  segments = runs.flat();
  // 「可以上兩頭班 10-14 17-21」：同一天的第二段沒有另外說可不可以，就跟前一段一起看；說了兩頭班的話，兩段是同一件事
  for (let i = segments.length - 1; i > 0; i -= 1) {
    const [before, after] = [segments[i - 1], segments[i]];
    const isSplit = before.split || after.split;
    if (!after.continues || [before.status, after.status].includes('leave')) continue;
    if (after.status && after.status !== before.status && !(isSplit && before.statusFirst)) continue; // 「10-14 確定，17-21 可以」各說各的
    Object.assign(before, {
      times: uniqueTimes([...before.times, ...after.times]), leftover: before.leftover + after.leftover, split: isSplit,
      status: STATUS_RANK[after.status] > STATUS_RANK[before.status] ? after.status : before.status,
      people: before.people.length > 0 ? before.people : after.people, // 名字寫在最後面：「1/5 可以 10-14 17-21 幫怡辰」
      doubtful: before.doubtful || after.doubtful,
      gap: before.gap || (after.gap && { ...after.gap, at: after.gap.at + before.times.length })
    });
    segments.splice(i, 1);
  }
  // 剩下的數字很可能是沒看懂的時間，另外記下來
  const tidy = str => (STRAY_NUMBER_RE.test(str) ? str.replace(/[\d/]/g, '') : str).replace(FILLER_RE, '');
  for (const s of segments) {
    s.strayNumber = STRAY_NUMBER_RE.test(s.leftover);
    s.leftover = tidy(s.leftover);
    s.hasOwnStatus = Boolean(s.status);
    if (s.gap) s.times = cutOutBreak(s.times, s.gap);
    // 「兩頭班不行」是整天不行，還是只是不排兩頭班？要問清楚，明講請假的才算請假
    if (s.split && s.status === 'leave' && !/請假|休假|排休|取消|刪/.test(clean)) s.doubtful = true;
  }
  if (!flags.hasDate && /還有|然後|加上|^\s*加/.test(clean)) flags.append = true; // 接著上一句說「還有 17-21」
  flags.strayNumber = STRAY_NUMBER_RE.test(leftover);
  flags.jammed = /\d\s*[/:~到至-]\s*\d/.test(leftover);
  flags.leftover = tidy(leftover);

  // 句尾才寫的狀態往前套用（1/5 10-18、1/6 11-19 可以上班）；句首的狀態往後套用（請假 1/5、1/6）
  const withDates = segments.filter(s => s.dates.length > 0);
  const detached = segments.find(s => s.dates.length === 0 && (s.status || s.times.length > 0 || s.people.length > 0 || s.split));
  for (let i = withDates.length - 1; i >= 0; i -= 1) {
    // 有寫時間、沒寫狀態的那幾天是要來上班，不能被後面的「1/7 休」影響
    const next = withDates[i + 1];
    if (!withDates[i].status && next && !(next.status === 'leave' && withDates[i].times.length > 0)) {
      withDates[i].status = withDates[i + 1].status;
      withDates[i].isDelete = withDates[i + 1].isDelete;
    }
    if (withDates[i].people.length === 0 && withDates[i + 1]) withDates[i].people = withDates[i + 1].people;
  }
  for (let i = 0; i < withDates.length; i += 1) {
    const s = withDates[i];
    if (!s.status && withDates[i - 1] && !(withDates[i - 1].status === 'leave' && s.times.length > 0)) { s.status = withDates[i - 1].status; s.isDelete = withDates[i - 1].isDelete; }
    if (!s.status && detached) { s.status = detached.status; s.isDelete = detached.isDelete; }
    if (s.people.length === 0) s.people = (withDates[i - 1] && withDates[i - 1].people) || (detached && detached.people) || [];
  }
  return { segments: withDates, detached: detached || null, flags, reader };
}

// ---------------------------------------------------------------------------
// 判斷這句話是不是在報班
// ---------------------------------------------------------------------------
const OTHER_TOPIC_RE = /幫我查|查一下|搜尋|上網|爬文|爬網|爬外網|爬蟲|外網|新聞|天氣|氣溫|下雨|颱風|匯率|股價|我的意思是|我是說|我是問/;
const CLEAR_REPORT_RE = /可上班|可以上班|確定上班|排正班|正式班|報班|請假|排休|不能上班|不可以上班/;
const ASKING_RE = /要上班嗎|有班嗎|有排班嗎|誰.{0,8}上班|幾點(?:上|下)班|什麼時候|哪(?:一|幾)?天|有沒有|是不是/;
const QUESTION_END_RE = /(?:嗎|呢|ㄇ|\?)[\s?!~]*$/;
const REQUEST_RE = /幫我|幫忙|麻煩|請幫|登記/;
const ASK_LEAVE_RE = /請假|排休|畫休|劃休|休假|[病事]假|(?:讓我|想|要|可以).{0,8}休|可以不(?:要|去|來)?(?:上班|排)/;
// 只說了那天有什麼事，沒說能不能上班：問清楚
const REASON_RE = /有課|上課|考試|醫生|看診|回診|感冒|生病|發燒|不舒服|出國|旅[行遊]|喜酒|婚禮|喪事|搬家|面試|有約|實習|教召/;
const SMALL_TALK_RE = /聊天|你是誰|你叫什麼|你好嗎|好累|累死|好忙|忙死|好睏|想睡|好煩|好餓|好冷|好熱|無聊|笑話|哈哈|再說|再聊|[天點]見|拜拜|掰掰/;

const ROSTER_QUERY_RE = new RegExp([
  '(?:查|看|給我|傳|想知道).{0,12}班表', '^.{0,12}班表(?:呢|是什麼|給我|(?:出來|好|排好|更新|公布)了嗎?)?$', '^我?(?:今|明|後)天我?幾點$', '(?:我|週|禮拜|星期|[天日號\\d])的班$',
  '(?:有|沒有|什麼|哪些|幾個)排?班[嗎呢]?$', '有排?班(?![車長機]).{0,6}嗎$', '(?:要|有|會|用|必|需要|可以|能)(?:來|去)?上班嗎',
  '(?:是|有|要|會)(?:上|排)?兩頭班嗎$', '幾點(?:要|去|來)?(?:上班|到班|的班|下班)', '什麼時[候後].{0,4}上班', '哪[幾一]?天.{0,3}(?:上班|有班|的班)', '上(?:班)?(?:哪)?幾天'
].join('|'));
const EVERYONE_QUERY_RE = /誰.{0,8}(?:上班|有班|的班|兩頭班|休假?|請假)|(?:還?有誰|誰在|有哪些人)(?:店裡|班)?$/;

// 看出是要查誰、查哪幾天的班表；不是在查班表就回傳 null
function readRosterQuery({ segments, detached, flags, reader }) {
  if (flags.unsure) return null;
  const text = flags.clean.replace(/[\s?!。.~]+/g, '').replace(/(?:謝謝|感謝|一下|啊|呀|喔)+$/, '');
  const everyone = EVERYONE_QUERY_RE.test(text);
  if (!everyone && (flags.hasTime || !ROSTER_QUERY_RE.test(text))) return null;
  // 「取消明天的班」是要刪除，不是查詢；「明天不用上班嗎」是查詢
  if ([...segments, detached].some(s => s && s.status === 'leave') && !/上班嗎$/.test(text)) return null;
  // 半夜說的「明天」兩天都列出來
  const serials = segments.flatMap(s => s.dates).flatMap(d => [d.alt, d.serial]).filter(v => v !== undefined && v !== null);
  const days = [...new Set(serials)].sort((a, b) => a - b).slice(0, 7);
  const weekOffset = flags.wholeWeek ? flags.wholeWeek.offset : (/上個?(?:週|禮拜|星期)/.test(text) ? -1 : 0);
  if (everyone && days.length === 0 && !flags.wholeWeek && weekOffset === 0) days.push(reader.today);
  return { everyone, days: days.map(serialToDateStr), weekOffset };
}

function looksLikeSchedule(raw, flags) {
  const text = flags.clean;
  if (/https?:\/\/\S+/i.test(raw)) return false;
  if (OTHER_TOPIC_RE.test(text) && !CLEAR_REPORT_RE.test(text)) return false;
  if (ASKING_RE.test(text) || /誰/.test(text)) return false;
  if (flags.split) {
    // 「1/5 兩頭班」「我要上兩頭班」都要接著問時間；「昨天兩頭班好累」只是在聊天
    if (SMALL_TALK_RE.test(text) && !flags.hasTime) return false;
    return flags.hasDate || flags.hasTime ? flags.leftover.length <= 6 : flags.leftover.length <= 1 && text.trim().length <= 14;
  }
  const asking = QUESTION_END_RE.test(text.trim()) && !REQUEST_RE.test(text) && !flags.unsure;
  if (asking && !(flags.hasDate && (flags.hasTime || ASK_LEAVE_RE.test(text)))) return false;
  if (SMALL_TALK_RE.test(text) && !(flags.hasDate && (flags.hasStrong || flags.hasTime))) return false;
  if (flags.hasTime && flags.hasStrong) return true;
  if (flags.hasDate && /[早午中晚]班/.test(text) && flags.leftover.length <= 1) return true;
  if (flags.hasTime && flags.hasDate) return flags.hasWeak || flags.leftover.length <= 4;
  if (/每[天日週]|每個?(?:禮拜|星期)|天天|平日/.test(text) && (flags.hasTime || flags.hasWeak || flags.hasStrong) && flags.leftover.length <= 3) return true;
  if (flags.hasTime) return flags.leftover.length <= (flags.hasWeak ? 1 : 0); // 只說了時間，要再問是哪一天
  if (flags.hasDate && REASON_RE.test(text) && flags.leftover.length <= 8) return true;
  // 只有日期、或日期加上看不懂的時間：往下走，再問清楚
  if (flags.hasDate && !flags.hasStrong && !flags.hasWeak) return flags.leftover.length === 0 && (flags.hasExactDate || flags.strayNumber || flags.allDay || flags.openTime);
  if (flags.hasDate && flags.hasStrong) return true;
  if (flags.hasDate && flags.hasWeak) {
    return flags.openTime || flags.leftover.length <= (flags.hasExactDate && flags.hasLeave ? 8 : 1);
  }
  if (flags.hasStrong && text.trim().length <= 24 && (VAGUE_DATE_RE.test(text) || /平日/.test(text))) return true;
  // 日期和時間黏在一起（12/319-14），整句都是數字
  if (flags.jammed && flags.leftover.length === 0) return true;
  // 只有「我想請假」「我可以上班」這種短句，還沒說哪一天
  return flags.hasStrong && flags.leftover.length <= 1 && text.trim().length <= 16;
}

// 有日期又有時間，但看不懂是不是要報班：直接說沒有登記，不要讓 AI 接話，免得對方以為已經報好了
function isNearMiss(raw, { segments, flags }) {
  const text = flags.clean;
  if (!(flags.hasTime || flags.openTime || flags.strayNumber) || /https?:\/\/\S+/i.test(raw)) return false;
  if ([OTHER_TOPIC_RE, ASKING_RE, SMALL_TALK_RE, /誰|什麼|怎麼|多少/].some(re => re.test(text)) || QUESTION_END_RE.test(text.trim())) return false;
  if (!segments.some(s => s.dates.some(d => !d.problem))) return false;
  return flags.hasExactDate || /上班|到班|的班|才能|只能|會到|店裡/.test(text);
}

const nearMissText = now => `我看不懂這句是不是要報班，沒有登記。\n要報班請這樣說：「${exampleDate(now)} 9:00-14:00 可以上班」；請假請說「${exampleDate(now)} 請假」。`;

// 這裡辦不到的事，直接說明要去哪裡辦
function findUnsupported(raw, flags, now) {
  const text = flags.clean;
  if (/https?:\/\/\S+/i.test(raw) || OTHER_TOPIC_RE.test(text) || SMALL_TALK_RE.test(text)) return null;
  if (!flags.hasDate && text.trim().length > 20) return null;
  if (/換班|調班|代班|頂班|代替|頂替|[跟和找].{1,8}換(?:一下)?(?:嗎|吧|喔)?[\s?!。]*$/.test(text)) {
    return '找人代班請到排班網頁，點自己的班次後選「找人代班」。對方同意、主管核准後才會生效。';
  }
  if (/(?:取消|撤回|收回).{0,14}(?:請假|休假|排休)|不(?:用)?請假|不休假|銷假/.test(text)) {
    return '要取消請假申請，請到排班網頁左上角選單的「申請管理」，按「取消申請」。';
  }
  const day = exampleDate(now);
  if (/\d\s*[號日]?(?:的班|的)?\s*[改換](?:成|到|為|去)\s*\d{1,2}\s*[/月號日]/.test(text)) {
    return `要換日期請分成兩句：先說「取消」加上原本的日期，再說新的，例如「${day} 10:30-18:30 可以上班」。`;
  }
  if (/[改換調]一?下?(?:上班)?時間/.test(text) && !flags.hasTime) {
    return `請直接告訴我日期和新的時間，例如「${day} 11:00-19:00 可以上班」。主管已經排好的正式班次，請到排班網頁點那個班，選「改時間」送申請。`;
  }
  if (/遲到|早退|早走|(?<![今明昨夜傍])晚[一點些]*到|會晚\d|提早(?:走|下班|離開)|早[一點些]+(?:走|下班)/.test(text) && !flags.hasTime) {
    return '晚到或早退我沒辦法幫你轉達，請直接跟店長說。';
  }
  return null;
}

// ---------------------------------------------------------------------------
// 組成結果
// ---------------------------------------------------------------------------
function ask(missing, message, extra = {}) {
  return { kind: 'incomplete', missing, message, entries: [], ...extra };
}

function finalize(segments, detached, flags, opts) {
  const { now, speaker, allowPast = false, forceStatus = null } = opts;
  const example = exampleDate(now);
  const carry = { segments, detached };
  const statusHint = [...segments, detached].map(s => s && s.status).find(Boolean) || null;

  if (/每(?:個)?(?:週|禮拜|星期)|每天|天天/.test(flags.clean) && segments.length === 0) {
    return ask('date', `目前不能一次登記「每天」或「每週固定」的時間，請直接列出日期，例如「${example} 10:30-18:30 可以上班」。`, { carry });
  }
  if (/每(?:個)?(?:週|禮拜|星期)/.test(flags.clean)) {
    return ask('date', `目前不能一次登記「每週固定」的時間，請直接列出每一天的日期，例如「${example}、${exampleDate(Number(now) + 7 * DAY_MS)} 可以上班」。`, { carry });
  }
  if (/除了|除外|以外|不包含|不含/.test(flags.clean)) {
    return ask('date', `請直接列出要登記的每一天，不要用「除了」，例如「下週一三五 10:30-18:30 可以上班」。`, { carry });
  }
  if (flags.unsure) {
    return ask('unsure', '有還不確定的日子，我先不登記。請只告訴我已經確定的日期和時間。');
  }

  if (segments.length === 0) {
    if (flags.wholeWeek) {
      return ask('date', `請告訴我${flags.wholeWeek.raw}是哪幾天，例如「${flags.wholeWeek.raw}一三五 10:30-18:30 可以上班」。`, { carry });
    }
    if (flags.split && !(detached && detached.times.length > 1)) {
      return ask('date', `請告訴我是哪一天、哪兩段時間，例如「${example} 10:30-14:30 17:00-21:00」。`, { carry, statusHint });
    }
    if (flags.jammed) return ask('date', `日期或時間我沒看懂，日期和時間中間請空一格，例如「${example} 9:00-14:00 可以上班」。`, { statusHint });
    // 句子裡有規則看不懂的說法（例如「跨年那天」）才值得請 AI 猜，單純漏寫日期就直接回問
    return ask('date', `請告訴我是哪一天，例如「${example} 10:30-18:30 可以上班」或「下週三請假」。`, {
      carry, statusHint, canGuess: flags.leftover.length > 0
    });
  }

  if (flags.openDate) {
    return ask('date', `請把每一天的日期列出來，例如「${example}-${exampleDate(Number(now) + 4 * DAY_MS)} 10:30-18:30 可以上班」。`, { carry: { segments: [], detached: { ...segments[0], dates: [] } } });
  }
  if (VAGUE_DATE_RE.test(flags.clean) && segments.some(s => s.dates.some(d => d.relative))) {
    return ask('date', `請直接寫出是幾月幾號，例如「${example} 10:30-18:30 可以上班」，我才不會記錯天。`, {
      carry: { segments: [], detached: { ...segments[0], dates: [] } }, statusHint, canGuess: true
    });
  }

  // 日期檢查
  for (const seg of segments) {
    for (const d of seg.dates) {
      if (d.problem === 'invalid') {
        return ask('date', `「${d.raw}」不是有效的日期，請再確認一次，例如「${example} 10:30-18:30 可以上班」。`, { carry: { segments: [], detached: seg } });
      }
      if (d.problem === 'weekday') {
        const label = formatDateLabel(serialToDateStr(d.serial));
        return ask('date', `${label}不是星期${d.said}，請再確認一次日期。`, { carry: { segments: [], detached: { ...seg, dates: [] } } });
      }
      if (d.problem === 'past' && !(allowPast && d.explicitYear)) {
        return ask('date', `${formatDateLabel(serialToDateStr(d.serial))}已經過了，沒有登記。請再確認日期，例如「${example} 10:30-18:30 可以上班」。`, { carry: { segments: [], detached: seg } });
      }
    }
  }

  const labelOf = seg => [...new Set(seg.dates.map(d => formatDateLabel(serialToDateStr(d.serial))))].join('、');
  // 說了兩頭班卻沒寫滿兩段：不能套用預設時間，也不能只登記一段
  const half = segments.find(s => !s.doubtful && lacksHalf(s, segments));
  if (half) {
    const [known] = half.times.filter(t => Number(t.end.slice(0, 2)) - Number(t.start.slice(0, 2)) <= 6); // 「10-21 兩頭班」是頭尾時間
    const other = known && known.start >= '14:00' ? '10:30-14:30' : '17:00-21:00';
    return ask('split', known
      ? `${labelOf(half)} 兩頭班除了 ${known.start}-${known.end}，另一段是幾點到幾點？例如「${other}」。`
      : `${labelOf(half)} 兩頭班是哪兩段時間？請一起寫，例如「10:30-14:30 17:00-21:00」。`, { carry, statusHint });
  }

  // 有一段看不出是可以還是不行（例如「1/7 要回診」），不能直接套用前後段的狀態
  const unread = segments.find(s => s.strayNumber && s.times.length === 0 && s.status !== 'leave' && (s.hasOwnStatus || !s.leftover));
  if (unread) {
    // 句子裡還有看不懂的數字，多半就是時間；不能當成沒寫時間、直接套用預設
    const { m, d } = serialToParts(unread.dates[0].serial);
    return ask('time', `${labelOf(unread)} 的時間我沒看懂，請寫成像「${m}/${d} 9:00-14:00 可以上班」這樣。`, { carry: { ...carry, timeUnclear: true }, statusHint });
  }
  const unclear = segments.find(s => s.doubtful || (!s.hasOwnStatus && s.leftover && (s.times.length === 0 || !segments.some(x => x.hasOwnStatus))) ||
    (!s.status && s.times.length === 0 && !flags.openTime && !flags.periodHint)); // 只寫了日期
  if (unclear && !forceStatus) {
    const { m, d } = serialToParts(unclear.dates[0].serial);
    return ask('status', `${labelOf(unclear)} 是可以上班還是不能上班？請寫清楚，例如「${m}/${d} 可以上班」或「${m}/${d} 不行」。`, { carry });
  }
  const dayKeys = s => s.dates.flatMap(d => (s.people.length > 0 ? s.people : [{ id: '' }]).map(u => `${u.id}|${d.serial}`));
  const offDays = new Set(segments.filter(s => s.status === 'leave' && s.times.length === 0).flatMap(dayKeys));
  const conflict = segments.find(s => s.status !== 'leave' && dayKeys(s).some(k => offDays.has(k)));
  if (conflict) return ask('status', `${labelOf(conflict)} 同時寫了可以和不行，請再說一次。`);

  const today = todaySerial(now);
  const byKey = new Map();
  const needTime = [];
  let lastTimes = null;
  for (const seg of segments) {
    const status = (forceStatus && seg.status !== 'leave') ? forceStatus : (seg.status || (detached && detached.status) || 'available');
    let times = seg.times.length > 0 ? seg.times : ((detached && detached.times.length > 0) ? detached.times : []);
    if ((status !== 'leave' || seg.mixed) && seg.times.length === 0 && (flags.openTime || flags.periodHint)) {
      needTime.push(seg);
      continue;
    }
    // 「1/5 11:30-19:30，1/6 也可以」：後面沒寫時間就沿用前一段
    const inheritedTime = Boolean(seg.inheritedTime) || (status !== 'leave' && times.length === 0 && Boolean(lastTimes));
    if (times.length === 0 && inheritedTime) times = lastTimes;
    if (status !== 'leave' && times.length > 0) lastTimes = times;
    if (status === 'leave' && !seg.isDelete && times.some(t => !t.allDay)) {
      if (segments.some(s => s !== seg && s.status && s.status !== 'leave' && s.dates.some(d => seg.dates.some(x => x.serial === d.serial)))) continue;
      return ask('partial_leave', '目前只能整天請假。如果只是改時段，請直接說可以上班的時間，例如「' + example + ' 14:00-18:30 可以上班」。');
    }
    const people = seg.people.length > 0 ? seg.people : [speaker || null];
    for (const [d, person] of seg.dates.flatMap(d => people.map(p => [d, p]))) {
      const date = serialToDateStr(d.serial);
      const key = `${person ? person.id : ''}|${date}`;
      // 「10-14 確定，17-21 可以」：時間不重疊、狀態不同，分成兩筆
      const first = byKey.get(key);
      const apart = first && first.hasExplicitTime && times.every(t => first.times.every(x => t.end <= x.start || t.start >= x.end));
      const slot = apart && times.length > 0 && !['leave', status].includes(first.status) && status !== 'leave' ? `${key}|${status}` : key;
      const prev = byKey.get(slot);
      const entry = {
        employeeId: person ? person.id : null,
        employeeName: person ? person.name : '',
        date,
        status,
        isDelete: status === 'leave' && Boolean(seg.isDelete),
        hasExplicitTime: times.length > 0,
        inheritedTime,
        times: status === 'leave' ? [] : (times.length > 0 ? times.map(t => ({ start: t.start, end: t.end })) : [{ start: DEFAULT_START, end: DEFAULT_END }]),
        append: flags.append && times.length > 0,
        isPast: d.serial < today,
        isFar: d.serial - today > FAR_FUTURE_DAYS
      };
      if (!prev || (prev.status === 'leave' && status !== 'leave')) byKey.set(slot, slot === key ? entry : { ...entry, append: true });
      else if (status !== 'leave' && times.length > 0) {
        prev.times = uniqueTimes([...prev.times, ...entry.times]);
        if (!prev.hasExplicitTime) { prev.times = entry.times; prev.hasExplicitTime = true; }
      }
    }
  }
  if (needTime.length > 0) {
    const label = labelOf({ dates: needTime.flatMap(s => s.dates) });
    const { m, d } = serialToParts(needTime[0].dates[0].serial);
    return ask('time', `請補上 ${label} 的開始和結束時間，例如「${m}/${d} 14:00-18:30 可以上班」。`, {
      carry: { ...carry, timeUnclear: true }, statusHint, canGuess: true
    });
  }

  const entries = [...byKey.values()].sort((a, b) => a.date.localeCompare(b.date));
  for (const e of entries) {
    e.times.sort((a, b) => a.start.localeCompare(b.start));
    const day = entries.filter(x => x.date === e.date && x.employeeId === e.employeeId).flatMap(x => x.times).sort((a, b) => a.start.localeCompare(b.start));
    if (day.some((t, i) => i > 0 && t.start < day[i - 1].end)) {
      return ask('time', `${formatDateLabel(e.date)} 的兩段時間重疊了，請再確認一次。`, { carry });
    }
  }
  if (entries.length === 0) return ask('date', `請告訴我是哪一天，例如「${example} 10:30-18:30 可以上班」。`, { carry });
  if (entries.length > MAX_ENTRIES) return ask('date', `一次最多登記 ${MAX_ENTRIES} 天，請分幾次告訴我。`);
  if (entries.some(e => !e.employeeId)) {
    return ask('person', '請告訴我要幫哪一位登記，例如「幫亮亮排 ' + example + ' 10:30-18:30 可以上班」。', { carry });
  }
  return { kind: 'schedule', entries, carry };
}

// 半夜說的「明天」有兩種意思：兩種都組出來，讓本人選
function resolve(segments, detached, flags, opts) {
  const result = finalize(segments, detached, flags, opts);
  const vague = segments.flatMap(s => s.dates).find(d => d.alt !== undefined);
  if (result.kind !== 'schedule' || !vague) return result;
  const sooner = segments.map(s => ({ ...s, dates: s.dates.map(d => (d.alt === undefined ? d : { serial: d.alt, relative: true })) }));
  const later = segments.map(s => ({ ...s, dates: s.dates.map(d => ({ ...d, alt: undefined })) }));
  const options = [finalize(sooner, detached, flags, opts), finalize(later, detached, flags, opts)];
  return options.every(o => o.kind === 'schedule') ? { ...result, vagueWord: vague.word, options } : result;
}

/**
 * @param {string} text 使用者說的話
 * @param {object} opts
 *   now       現在時間（毫秒），測試用
 *   staff     可辨識的員工 [{ id, name, lineAlias }]
 *   speaker   說話的人 { id, name }；主管沒指定人名時可為 null
 *   allowPast 是否允許寫完整年份的過去日期（主管補登用）
 *   context   上一句的內容（result.carry），加上 state：
 *             detail 還在等補資料、choose 等選日期、confirm 等確認、applied 已經登記完、rejected 剛說不對
 *             fragmentsOnly 只接「只有日期」「只有時間」這種片段（網頁輸入框每次都是整句重打）
 *   forceStatus 使用者在畫面上指定的類型（available / confirmed / shift）
 *
 * 看懂時 kind 是 schedule，entries 是要登記的內容；其他欄位：
 *   replaces  這句是在修正上一句，不是另外報一天；fromContext 有沿用上一句的內容；correcting 有明講「改成」「不對」
 *   options   半夜說的「明天」有兩種可能，各自的 entries
 */
function parseShiftMessage(text, opts = {}) {
  const now = opts.now || Date.now();
  const raw = String(text || '').trim().slice(0, 1000);
  const base = { kind: 'chat', entries: [], text: raw };
  if (!raw) return base;

  const parsed = analyze(raw, { now, staff: opts.staff });
  const { segments, detached, flags } = parsed;
  const correcting = CORRECTION_RE.test(flags.clean);
  const isLink = /https?:\/\/\S+/i.test(raw);

  const query = isLink ? null : readRosterQuery(parsed);
  if (query) return { ...base, kind: 'query', ...query, employee: findMentionedPerson(raw, opts.staff) || opts.speaker || null };

  const unsupported = findUnsupported(raw, flags, now);
  if (unsupported) return { ...base, kind: 'unsupported', message: unsupported };

  const merged = opts.context && !isLink ? mergeWithContext(opts.context, parsed) : null;
  if (merged) {
    const result = resolve(merged.segments, merged.detached, { ...flags, ...merged.flags, hasDate: true }, { ...opts, now });
    return { ...result, text: raw, replaces: merged.replaces, fromContext: true, correcting };
  }
  if (!looksLikeSchedule(raw, flags)) return isNearMiss(raw, parsed) ? { ...base, kind: 'incomplete', missing: 'unclear', message: nearMissText(now) } : base;
  return { ...resolve(segments, detached, flags, { ...opts, now }), text: raw, replaces: Boolean(opts.context) && correcting, correcting };
}

function findMentionedPerson(text, staff) {
  const lower = normalizeText(text).toLowerCase();
  const people = buildPeopleIndex(staff);
  for (let i = 0; i < lower.length; i += 1) {
    const hit = readPerson(lower, i, people);
    if (hit) return hit.user;
  }
  return null;
}

const CORRECTION_RE = /不對|才對|不是|搞錯|打錯|寫錯|說錯|錯了?|更正|改成|改為|改到|改|我是說|我說/;

// 同一天再說一段時間：跟前面沒重疊就加上去，有重疊就換掉；一次說兩段時以新的為準
function joinTimes(times, said) {
  if (said.length !== 1) return said;
  const [next] = said;
  return [...times.filter(t => t.start >= next.end || t.end <= next.start), next].sort((a, b) => a.start.localeCompare(b.start));
}

// 接著上一句說：只說了日期、時間、狀態或人名的其中幾樣時，沒說到的沿用上一句；不是在接話就回傳 null
function mergeWithContext(context, { segments, detached, flags }) {
  const before = context.segments || [];
  const prev = before[0] || context.detached;
  if (!prev) return null;
  const { state, fragmentsOnly } = context;
  if (fragmentsOnly && flags.hasStrong) return null;
  const correcting = CORRECTION_RE.test(flags.clean);
  const extra = flags.leftover.replace(new RegExp(CORRECTION_RE, 'g'), '');
  const offTopic = [ASKING_RE, OTHER_TOPIC_RE, SMALL_TALK_RE].some(re => re.test(flags.clean.replace(CORRECTION_RE, '')));
  const lastTimes = [context.detached, ...before].filter(s => s && s.times.length > 0).pop();
  const halves = before.filter(s => lacksHalf(s, before));
  const hasStatus = flags.hasStrong || flags.hasWeak;
  const vagueTime = Boolean(flags.openTime || flags.periodHint);
  if (offTopic) return null;

  if (segments.length > 0) {
    // 這句有寫日期：只有日期、或上一句還沒說完、或在修正上一句，才沿用上一句
    const dateOnly = !hasStatus && !vagueTime && segments.every(s => s.times.length === 0);
    if (dateOnly ? (extra.length > 1 || flags.strayNumber || QUESTION_END_RE.test(flags.clean.trim())) : !looksLikeSchedule('', flags)) return null;
    const newSentence = state === 'choose' ? segments.some(s => s.times.length > 0) : state !== 'detail';
    if (newSentence && !dateOnly && !correcting && !flags.append) return null;
    return {
      detached: null,
      flags: { openTime: vagueTime },
      replaces: !flags.append && (dateOnly || correcting),
      segments: segments.map(s => {
        const said = s.status ? s : (detached && detached.status ? detached : null);
        const status = said ? said.status : prev.status;
        const half = halves.find(h => h.dates.some(d => s.dates.some(x => x.serial === d.serial)));
        const newTimes = s.times.length > 0 ? s.times : ((detached && detached.times.length > 0) ? detached.times : null);
        const times = newTimes && half ? joinTimes(half.times, newTimes) : newTimes;
        // 「1/8 兩頭班」只有上一句也寫滿兩段時才沿用
        const inherit = !times && status !== 'leave' && !vagueTime && !s.strayNumber && lastTimes && (!s.split || lastTimes.times.length > 1);
        return {
          ...s, status, times: times || (inherit ? lastTimes.times : []), leftover: dateOnly ? '' : s.leftover,
          inheritedTime: Boolean(inherit) && !dateOnly,
          split: s.split || (state === 'detail' && Boolean(prev.split)),
          isDelete: said ? said.isDelete : prev.isDelete,
          people: s.people.length > 0 ? s.people : prev.people
        };
      })
    };
  }

  // 這句沒寫日期：沿用上一句的日期
  const said = detached || { times: [], people: [], status: null };
  const status = hasStatus ? said.status : null;
  if (extra.length > 1 || (flags.strayNumber && said.times.length === 0)) return null;
  const addsHalf = said.split && before.some(s => s.times.length === 1); // 報了一段之後才說「兩頭班」
  if (said.times.length === 0 && !status && said.people.length === 0 && !vagueTime && !addsHalf) return null;
  if (said.times.length === 0 && QUESTION_END_RE.test(flags.clean.trim())) return null;
  if (state === 'applied' && !correcting) {
    // 已經登記完：只接「改時間」或跟原本不同的狀態，「好」「可以」只是在回應
    if (said.times.length > 0 ? flags.hasStrong : !(flags.hasStrong && status !== prev.status)) return null;
  }
  const patchTimes = s => {
    if (status === 'leave' || vagueTime) return [];
    if (said.times.length === 0) return s.times;
    // 兩頭班：還缺一段就補上去；已經有兩段時，只換掉時間重疊的那一段。跟其中一段一模一樣，就是只要那段
    const joined = joinTimes(s.times, said.times);
    const [next] = said.times;
    const repeats = s.times.some(t => t.start === next.start && t.end === next.end);
    const clash = s.times.some((t, i) => s.times.some((x, j) => j > i && t.start < x.end && t.end > x.start)); // 前面說的兩段本來就互相重疊
    const fixesOne = s.times.length > 1 && joined.length === s.times.length && !repeats && !clash;
    return halves.includes(s) || fixesOne ? joined : said.times;
  };
  const patch = s => ({
    ...s, leftover: '', strayNumber: false, doubtful: false, hasOwnStatus: true,
    status: status || s.status,
    isDelete: status ? said.isDelete : s.isDelete,
    people: said.people.length > 0 ? said.people : s.people,
    times: patchTimes(s),
    split: status !== 'leave' && (Boolean(said.split) || halves.includes(s) || (s === prev && before.length === 0 && Boolean(s.split)))
  });
  // 上一句有的天可以、有的天請假時，改時間只改要上班的那幾天
  const mixed = before.some(s => s.status === 'leave') && before.some(s => s.status !== 'leave');
  const applies = s => (halves.length > 0 && said.times.length > 0 ? halves.includes(s) : !(mixed && s.status === 'leave' && status !== 'leave'));
  const stillVague = Boolean(context.timeUnclear) && said.times.length === 0 && status !== 'leave';
  return {
    segments: before.map(s => (applies(s) ? patch(s) : s)),
    detached: context.detached ? patch(context.detached) : (before.length > 0 ? null : patch(prev)),
    flags: { openTime: vagueTime || stillVague },
    replaces: !flags.append
  };
}

module.exports = {
  parseShiftMessage,
  findMentionedPerson,
  formatDateLabel,
  dateStrToSerial,
  serialToDateStr,
  todaySerial,
  DEFAULT_START,
  DEFAULT_END
};
