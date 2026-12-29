/* 切片 12（DC12-2 / IC12-2）：笔记配色纯函数（零 DOM / 零存储依赖） */

export const NOTE_PALETTE = [
  '#7eb6ff', '#5ad2c8', '#6ed598', '#e8c15a', '#b79cff', '#f28b82',
  '#f2a65a', '#67d4f5', '#d6a4f7', '#b5d96b', '#f38ba8', '#9be3de',
];

var HEX_COLOR_RE = /^#[0-9a-f]{6}$/;

/* 合法 #rrggbb（大小写不限）归一化为小写；非法或空返回 '' */
export function normalizeNoteColor(c) {
  if (typeof c !== 'string') return '';
  var v = c.trim().toLowerCase();
  return HEX_COLOR_RE.test(v) ? v : '';
}

/* 确定性分配：先按 note.id 升序排序，手动色先占位，再以调色板未占用色依次补齐 */
export function assignNoteColors(notes) {
  var out = new Map();
  if (!Array.isArray(notes)) return out;
  var list = [];
  for (var i = 0; i < notes.length; i++) {
    var n = notes[i];
    if (!n || typeof n.id !== 'string' || n.deletedAt) continue;
    list.push(n);
  }
  list.sort(function (a, b) {
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
  var used = new Set();
  var pending = [];
  for (var a = 0; a < list.length; a++) {
    var manual = normalizeNoteColor(list[a].color);
    if (manual) {
      out.set(list[a].id, manual);
      used.add(manual);
    } else {
      pending.push(list[a]);
    }
  }
  var overflow = 0;
  for (var b = 0; b < pending.length; b++) {
    var pick = '';
    for (var p = 0; p < NOTE_PALETTE.length; p++) {
      if (!used.has(NOTE_PALETTE[p])) { pick = NOTE_PALETTE[p]; break; }
    }
    if (!pick) pick = NOTE_PALETTE[overflow % NOTE_PALETTE.length];
    overflow++;
    used.add(pick);
    out.set(pending[b].id, pick);
  }
  return out;
}

/* #rrggbb + alpha(0..1) → 'rgba(r,g,b,a)'；非法 hex 返回 '' */
export function hexToRgba(hex, alpha) {
  var n = normalizeNoteColor(hex);
  if (!n) return '';
  var r = parseInt(n.slice(1, 3), 16);
  var g = parseInt(n.slice(3, 5), 16);
  var b = parseInt(n.slice(5, 7), 16);
  var a = Number(alpha);
  if (!Number.isFinite(a)) a = 1;
  if (a < 0) a = 0;
  if (a > 1) a = 1;
  a = Math.round(a * 1000) / 1000;
  return 'rgba(' + r + ',' + g + ',' + b + ',' + a + ')';
}
