/**
 * paper-selection-augment.js · 切片 12（DC12-3 / IC12-3）
 * ------------------------------------------------------------
 * 选区公式字形补全纯函数（零 DOM / 零 Node）：按页内 .textLayer span 框补入
 * 被 Range 选区漏掉的公式符号框（如积分号与上下限）。不改入参，唯一导出 augmentSelectionRects。
 */
function xOverlapRatio(r, intervals) {
  let overlap = 0;
  for (let i = 0; i < intervals.length; i++) {
    const iv = intervals[i];
    const a = Math.max(r[0], iv[0]);
    const b = Math.min(r[2], iv[1]);
    if (b > a) overlap += b - a;
  }
  return overlap / (r[2] - r[0]);
}

export function augmentSelectionRects(rawRects, spanBoxes, opts = {}) {
  const out = rawRects.map((r) => r.slice());
  if (!out.length) return out;
  const padX = opts.padX != null ? opts.padX : 0.004;
  const bandPadRatio = opts.bandPadRatio != null ? opts.bandPadRatio : 0.5;
  const hs = out.map((r) => r[3] - r[1]).sort((a, b) => a - b);
  const medH = hs.length % 2 ? hs[hs.length >> 1] : (hs[hs.length / 2 - 1] + hs[hs.length / 2]) / 2;
  /* 选区矩形按垂直中心归入各自文本行：多行折返选区只在该行自己的横向范围内补全，禁用全局 x 包络 */
  const sorted = out.map((r) => ({ r, cy: (r[1] + r[3]) / 2 })).sort((a, b) => a.cy - b.cy);
  const lineGap = medH > 0 ? medH * 0.5 : 0.001;
  const lines = [];
  let cur = null;
  let lastCy = null;
  for (const item of sorted) {
    if (!cur || Math.abs(item.cy - lastCy) > lineGap) {
      cur = { rects: [], x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity };
      lines.push(cur);
    }
    const r = item.r;
    cur.rects.push(r);
    if (r[0] < cur.x1) cur.x1 = r[0];
    if (r[1] < cur.y1) cur.y1 = r[1];
    if (r[2] > cur.x2) cur.x2 = r[2];
    if (r[3] > cur.y2) cur.y2 = r[3];
    lastCy = item.cy;
  }
  for (const ln of lines) {
    const xs = ln.rects.map((r) => [r[0], r[2]]).sort((a, b) => a[0] - b[0]);
    const merged = [];
    for (const iv of xs) {
      const last = merged[merged.length - 1];
      if (last && iv[0] <= last[1]) {
        if (iv[1] > last[1]) last[1] = iv[1];
      } else {
        merged.push([iv[0], iv[1]]);
      }
    }
    ln.xIntervals = merged;
  }
  for (const sp of spanBoxes || []) {
    if (!sp || typeof sp.text !== 'string' || !sp.text.trim()) continue;
    const r = sp.rect || sp.box;
    if (!Array.isArray(r) || r.length !== 4) continue;
    const w = r[2] - r[0], h = r[3] - r[1];
    if (w < 0.0005 || h < 0.001 || w > 0.95 || h > 0.12) continue;
    const cx = (r[0] + r[2]) / 2;
    let belongs = false;
    for (const ln of lines) {
      if (!(cx >= ln.x1 - padX && cx <= ln.x2 + padX)) continue;
      if (r[0] < ln.x1 - padX || r[2] > ln.x2 + padX) continue;
      /* 只补入选区内部横向间隙里的漏框字形；与已选文字横向重叠的 span 不整框并入（避免邻行/半选 span 扩框） */
      if (xOverlapRatio(r, ln.xIntervals) > 0.15) continue;
      const by1 = ln.y1 - bandPadRatio * medH, by2 = ln.y2 + bandPadRatio * medH;
      if (Math.min(r[3], by2) - Math.max(r[1], by1) <= 1e-9) continue;
      belongs = true;
      break;
    }
    if (!belongs) continue;
    const area = w * h;
    let covered = false;
    for (const o of out) {
      const ox = Math.max(0, Math.min(r[2], o[2]) - Math.max(r[0], o[0]));
      const oy = Math.max(0, Math.min(r[3], o[3]) - Math.max(r[1], o[1]));
      if ((ox * oy) / area >= 0.85) { covered = true; break; }
    }
    if (!covered) out.push([r[0], r[1], r[2], r[3]]);
  }
  out.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
  const dedup = [];
  for (const r of out) {
    if (!dedup.some((d) => Math.abs(d[0] - r[0]) < 1e-4 && Math.abs(d[1] - r[1]) < 1e-4 && Math.abs(d[2] - r[2]) < 1e-4 && Math.abs(d[3] - r[3]) < 1e-4)) dedup.push(r);
  }
  return dedup;
}
