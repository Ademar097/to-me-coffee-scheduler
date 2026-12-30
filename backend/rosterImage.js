// LINE 用的週班表圖片：一列一位員工、一欄一天，同一天有多段班就往下排，不會互相蓋住。
// 字體刻意放大，手機上不用再放大就看得清楚。
const { createCanvas } = require('@napi-rs/canvas');

const FONT_FAMILY = '"Microsoft JhengHei", "PingFang TC", "Noto Sans TC", "Noto Sans CJK TC", sans-serif';
const WIDTH = 920;
const MARGIN = 16;
const NAME_WIDTH = 118;
const DAY_WIDTH = (WIDTH - MARGIN * 2 - NAME_WIDTH) / 7;
const TITLE_HEIGHT = 92;
const HEADER_HEIGHT = 46;
const GROUP_HEIGHT = 34;
const LEGEND_HEIGHT = 56;
const CELL_PADDING = 5;
const TIME_BLOCK_HEIGHT = 62;
const WORD_BLOCK_HEIGHT = 40;
const ROW_MIN_HEIGHT = WORD_BLOCK_HEIGHT + CELL_PADDING * 2;

const BLOCK_STYLES = {
  shift: { label: '正式班次', fill: '#ea580c', text: '#ffffff' },
  confirmed: { label: '確定上班', fill: '#2563eb', text: '#ffffff' },
  available: { label: '可上班', fill: '#ecfdf5', text: '#065f46', border: '#059669' },
  leave: { label: '請假', fill: '#cbd5e1', text: '#334155' }
};

const font = (size, weight = 'normal') => `${weight} ${size}px ${FONT_FAMILY}`;

// 後端存檔時會把 & < > 轉成實體，畫圖前還原成原本的字
function plainText(value) {
  return String(value || '')
    .replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, '>').replace(/&lt;/g, '<').replace(/&amp;/g, '&');
}

// 太長就先縮小字體，還是放不下才截斷
function drawFittedText(ctx, text, x, y, maxWidth, size, weight) {
  let shown = text;
  let current = size;
  ctx.font = font(current, weight);
  while (current > 15 && ctx.measureText(shown).width > maxWidth) {
    current -= 1;
    ctx.font = font(current, weight);
  }
  while (shown.length > 1 && ctx.measureText(shown).width > maxWidth) shown = `${shown.replace(/…$/, '').slice(0, -1)}…`;
  ctx.fillText(shown, x, y);
}

function drawBox(ctx, x, y, width, height, radius, fill, border) {
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (border) {
    ctx.strokeStyle = border;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

const blockHeight = item => (item.type === 'leave' ? WORD_BLOCK_HEIGHT : TIME_BLOCK_HEIGHT);
const cellHeight = items => items.reduce((sum, item) => sum + blockHeight(item) + CELL_PADDING, CELL_PADDING);
const rowHeight = row => Math.max(ROW_MIN_HEIGHT, ...row.days.map(cellHeight));

function drawCell(ctx, items, x, y, height) {
  const centerX = x + DAY_WIDTH / 2;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  if (items.length === 0) {
    ctx.fillStyle = '#94a3b8';
    ctx.font = font(20);
    ctx.fillText('休', centerX, y + height / 2);
    return;
  }
  let top = y + CELL_PADDING;
  for (const item of items) {
    const style = BLOCK_STYLES[item.type];
    const h = blockHeight(item);
    drawBox(ctx, x + 4, top, DAY_WIDTH - 8, h, 8, style.fill, style.border);
    ctx.fillStyle = style.text;
    if (item.type === 'leave') {
      ctx.font = font(21, 'bold');
      ctx.fillText('請假', centerX, top + h / 2);
    } else {
      ctx.font = font(24, 'bold');
      ctx.fillText(`${item.start} –`, centerX, top + h / 2 - 14);
      ctx.fillText(item.end, centerX, top + h / 2 + 14);
    }
    top += h + CELL_PADDING;
  }
}

/**
 * title：店名；range：日期範圍；updated：更新時間
 * dates：[{ label, isWeekend, isToday }] 七天
 * groups：[{ name, rows: [{ name, days: [七天，每天是 [{ type, start, end }]] }] }]
 */
function drawRosterImage({ title, range, updated, dates, groups }) {
  const shownGroups = groups.filter(g => g.rows.length > 0);
  const showGroupNames = shownGroups.length > 1;
  const bodyHeight = shownGroups.reduce(
    (sum, g) => sum + (showGroupNames ? GROUP_HEIGHT : 0) + g.rows.reduce((h, row) => h + rowHeight(row), 0), 0
  );
  const height = TITLE_HEIGHT + HEADER_HEIGHT + Math.max(bodyHeight, ROW_MIN_HEIGHT) + LEGEND_HEIGHT;
  const canvas = createCanvas(WIDTH, height);
  const ctx = canvas.getContext('2d');
  const dayX = index => MARGIN + NAME_WIDTH + index * DAY_WIDTH;

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, WIDTH, height);

  // 標題
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'left';
  ctx.fillStyle = '#0f172a';
  drawFittedText(ctx, `${plainText(title)} 週班表`, MARGIN, 32, WIDTH - MARGIN * 2 - 170, 30, 'bold');
  ctx.fillStyle = '#475569';
  ctx.font = font(22);
  ctx.fillText(range, MARGIN, 68);
  ctx.textAlign = 'right';
  ctx.font = font(17);
  ctx.fillText(updated, WIDTH - MARGIN, 34);

  // 日期列
  let y = TITLE_HEIGHT;
  ctx.fillStyle = '#e2e8f0';
  ctx.fillRect(MARGIN, y, WIDTH - MARGIN * 2, HEADER_HEIGHT);
  ctx.textAlign = 'center';
  dates.forEach((d, i) => {
    if (d.isToday) {
      ctx.fillStyle = '#1e293b';
      ctx.fillRect(dayX(i), y, DAY_WIDTH, HEADER_HEIGHT);
    }
    ctx.fillStyle = d.isToday ? '#ffffff' : (d.isWeekend ? '#b91c1c' : '#1e293b');
    drawFittedText(ctx, d.label, dayX(i) + DAY_WIDTH / 2, y + HEADER_HEIGHT / 2, DAY_WIDTH - 6, 20, 'bold');
  });
  y += HEADER_HEIGHT;

  if (shownGroups.length === 0) {
    ctx.fillStyle = '#64748b';
    ctx.font = font(20);
    ctx.fillText('目前沒有要顯示在班表上的員工', WIDTH / 2, y + ROW_MIN_HEIGHT / 2);
  }

  // 每位員工一列
  for (const group of shownGroups) {
    if (showGroupNames) {
      ctx.fillStyle = '#f1f5f9';
      ctx.fillRect(MARGIN, y, WIDTH - MARGIN * 2, GROUP_HEIGHT);
      ctx.fillStyle = '#334155';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      ctx.font = font(18, 'bold');
      ctx.fillText(group.name, MARGIN + 10, y + GROUP_HEIGHT / 2);
      y += GROUP_HEIGHT;
    }
    for (const row of group.rows) {
      const h = rowHeight(row);
      ctx.fillStyle = '#0f172a';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'middle';
      drawFittedText(ctx, plainText(row.name), MARGIN + 8, y + h / 2, NAME_WIDTH - 14, 24, 'bold');
      row.days.forEach((items, i) => drawCell(ctx, items, dayX(i), y, h));
      y += h;
      ctx.strokeStyle = '#cbd5e1';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(MARGIN, y - 0.5);
      ctx.lineTo(WIDTH - MARGIN, y - 0.5);
      ctx.stroke();
    }
  }

  // 顏色說明
  let legendX = MARGIN;
  const legendY = height - LEGEND_HEIGHT / 2;
  ctx.textAlign = 'left';
  ctx.textBaseline = 'middle';
  ctx.font = font(18);
  for (const style of Object.values(BLOCK_STYLES)) {
    drawBox(ctx, legendX, legendY - 10, 28, 20, 5, style.fill, style.border);
    ctx.fillStyle = '#334155';
    ctx.fillText(style.label, legendX + 36, legendY);
    legendX += 36 + ctx.measureText(style.label).width + 26;
  }

  return canvas.toBuffer('image/png');
}

module.exports = { drawRosterImage };
