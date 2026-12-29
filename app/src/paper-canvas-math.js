/**
 * paper-canvas-math.js · 切片 2 画布纯函数（K-36 / K-37 / K-38）
 * ------------------------------------------------------------
 * 网格坐标换算 / 指针中心缩放 / 平移 / 适应内容 / 边界钳制 /
 * 贴齐参考线比较 / 默认槽位扫描 / 客户端布局规范化。
 * 零 DOM、零状态、零副作用；由 paper-library.js 与 suite-paper-canvas.mjs 引用。
 */

export const CELL = 24;
export const ZOOM_MIN = 0.25;
export const ZOOM_MAX = 4;
export const COORD_MIN = -20000;
export const COORD_MAX = 20000;
export const SIZE_MIN_W = 3;
export const SIZE_MIN_H = 2;
export const SIZE_MAX = 200;
export const Z_INDEX_MIN = 0;
export const Z_INDEX_MAX = 1e9;
export const DEFAULT_STICKY = { w: 6, h: 5 };
export const SLOT_COLS = 3;
export const SLOT_COL_PITCH = 7;
export const SLOT_ROW_PITCH = 6;
export const SLOT_ORIGIN = { x: 2, y: 1 };

var EPS = 1e-9;

function finiteOr(v, fallback) {
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}
function clampNum(v, lo, hi) {
  return v < lo ? lo : (v > hi ? hi : v);
}
/* 纯钳制：NaN/非数字回落 fallback，±Infinity 钳到端点 */
function clampWithFallback(v, fallback, lo, hi) {
  if (typeof v !== 'number' || Number.isNaN(v)) return clampNum(fallback, lo, hi);
  if (v === Infinity) return hi;
  if (v === -Infinity) return lo;
  return clampNum(v, lo, hi);
}
function isObject(v) {
  return !!v && typeof v === 'object';
}
function safeCell(cell) {
  var c = finiteOr(cell, CELL);
  return c > 0 ? c : CELL;
}
function viewParts(view) {
  var v = isObject(view) ? view : {};
  var zoom = finiteOr(v.zoom, 1);
  if (zoom <= 0) zoom = 1;
  return { x: finiteOr(v.x, 0), y: finiteOr(v.y, 0), zoom: zoom };
}

/* 放大倍率钳制：非有限值回到 1；范围 0.25–4（服务端接受 0.1–8，客户端显示/操作钳制） */
export function clampZoom(z) {
  if (typeof z !== 'number' || !Number.isFinite(z)) return 1;
  return clampNum(z, ZOOM_MIN, ZOOM_MAX);
}

/* 画布内 CSS 像素 -> 格坐标（可小数） */
export function pixelToGrid(point, view, cell) {
  var c = safeCell(cell);
  var v = viewParts(view);
  var p = isObject(point) ? point : {};
  var px = finiteOr(p.x, 0);
  var py = finiteOr(p.y, 0);
  var k = c * v.zoom;
  return { x: (px - v.x) / k, y: (py - v.y) / k };
}

/* 格坐标 -> 画布内 CSS 像素 */
export function gridToPixel(gx, gy, view, cell) {
  var c = safeCell(cell);
  var v = viewParts(view);
  var k = c * v.zoom;
  return { x: v.x + finiteOr(gx, 0) * k, y: v.y + finiteOr(gy, 0) * k };
}

/* 指针中心缩放：缩放前后指针下的格点不动；nextZoom 先 clampZoom */
export function zoomAtPoint(view, nextZoom, point) {
  var v = viewParts(view);
  var z = clampZoom(nextZoom);
  var p = isObject(point) ? point : {};
  var px = finiteOr(p.x, 0);
  var py = finiteOr(p.y, 0);
  var gx = (px - v.x) / (CELL * v.zoom);
  var gy = (py - v.y) / (CELL * v.zoom);
  return {
    x: px - gx * CELL * z,
    y: py - gy * CELL * z,
    zoom: z,
  };
}

/* 平移：平移量是画布内 CSS 像素；zoom 原样保留 */
export function panBy(view, dx, dy) {
  var v = viewParts(view);
  return {
    x: v.x + finiteOr(dx, 0),
    y: v.y + finiteOr(dy, 0),
    zoom: v.zoom,
  };
}

/* 适应内容：openRects 为展开且存在的便利贴（格坐标矩形）；居中并按客户端 0.25–4 钳制 */
export function fitContent(openRects, viewport, opts) {
  var o = isObject(opts) ? opts : {};
  var padding = finiteOr(o.padding, 24);
  if (padding < 0) padding = 0;
  var c = safeCell(o.cell);
  var rects = Array.isArray(openRects) ? openRects.filter(function (r) {
    return isObject(r) && Number.isFinite(r.x) && Number.isFinite(r.y) &&
      Number.isFinite(r.w) && Number.isFinite(r.h) && r.w > 0 && r.h > 0;
  }) : [];
  if (!rects.length) return { x: 0, y: 0, zoom: 1 };
  var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
  rects.forEach(function (r) {
    if (r.x < minX) minX = r.x;
    if (r.y < minY) minY = r.y;
    if (r.x + r.w > maxX) maxX = r.x + r.w;
    if (r.y + r.h > maxY) maxY = r.y + r.h;
  });
  var vp = isObject(viewport) ? viewport : {};
  var vw = Math.max(0, finiteOr(vp.width, 0));
  var vh = Math.max(0, finiteOr(vp.height, 0));
  var gw = (maxX - minX) * c;
  var gh = (maxY - minY) * c;
  var availW = Math.max(0, vw - padding * 2);
  var availH = Math.max(0, vh - padding * 2);
  var zoom;
  if (gw > 0 && gh > 0) zoom = clampZoom(Math.min(availW / gw, availH / gh));
  else if (gw > 0) zoom = clampZoom(availW / gw);
  else if (gh > 0) zoom = clampZoom(availH / gh);
  else zoom = 1;
  var cx = (minX + maxX) / 2;
  var cy = (minY + maxY) / 2;
  return {
    x: vw / 2 - cx * c * zoom,
    y: vh / 2 - cy * c * zoom,
    zoom: zoom,
  };
}

/* 便利贴左上角坐标钳制：允许负值，范围 [-20000, 20000] 格 */
export function clampStickyPosition(x, y) {
  return {
    x: clampWithFallback(x, 0, COORD_MIN, COORD_MAX),
    y: clampWithFallback(y, 0, COORD_MIN, COORD_MAX),
  };
}

/* 便利贴尺寸钳制：w ∈ [3,200]，h ∈ [2,200]（客户端比服务端 1..200 更严） */
export function clampStickySize(w, h) {
  return {
    w: clampWithFallback(w, DEFAULT_STICKY.w, SIZE_MIN_W, SIZE_MAX),
    h: clampWithFallback(h, DEFAULT_STICKY.h, SIZE_MIN_H, SIZE_MAX),
  };
}

/* 单条布局条目规范化 + 钳制；键序固定 x,y,w,h,z,open */
export function clampStickyEntry(st) {
  var s = isObject(st) ? st : {};
  var x0 = typeof s.x === 'number' && Number.isFinite(s.x) ? s.x : SLOT_ORIGIN.x;
  var y0 = typeof s.y === 'number' && Number.isFinite(s.y) ? s.y : SLOT_ORIGIN.y;
  var pos = clampStickyPosition(x0, y0);
  var w0 = typeof s.w === 'number' && Number.isFinite(s.w) && s.w > 0 ? s.w : DEFAULT_STICKY.w;
  var h0 = typeof s.h === 'number' && Number.isFinite(s.h) && s.h > 0 ? s.h : DEFAULT_STICKY.h;
  var size = clampStickySize(w0, h0);
  var z0 = typeof s.z === 'number' && Number.isFinite(s.z) ? s.z : 1;
  return {
    x: pos.x,
    y: pos.y,
    w: size.w,
    h: size.h,
    z: clampNum(z0, Z_INDEX_MIN, Z_INDEX_MAX),
    open: !!s.open,
  };
}

/* 容错服务器布局；默认 canvas {0,0,1}、条目默认 {x:2,y:1,w:6,h:5,z:1,open:false} */
export function normalizeLayoutClient(l) {
  var out = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: null };
  if (!isObject(l)) return out;
  if (isObject(l.canvas)) {
    var cz = l.canvas.zoom;
    out.canvas = {
      x: finiteOr(l.canvas.x, 0),
      y: finiteOr(l.canvas.y, 0),
      zoom: typeof cz === 'number' && Number.isFinite(cz) && cz > 0 ? clampZoom(cz) : 1,
    };
  }
  if (isObject(l.notes)) {
    Object.keys(l.notes).forEach(function (id) {
      var s = l.notes[id];
      if (!isObject(s)) return;
      out.notes[id] = clampStickyEntry(s);
    });
  }
  out.updatedAt = l.updatedAt || null;
  return out;
}

function snapLinesX(r) {
  return [
    { v: r.x, edge: true },
    { v: r.x + r.w / 2, edge: false },
    { v: r.x + r.w, edge: true },
  ];
}
function snapLinesY(r) {
  return [
    { v: r.y, edge: true },
    { v: r.y + r.h / 2, edge: false },
    { v: r.y + r.h, edge: true },
  ];
}

/* 贴齐比较：仅移动吸附（resize 不调用）；阈值默认 1 格；结果保持整数格 */
export function snapStickyRect(rect, others, opts) {
  var r = isObject(rect) ? rect : {};
  var rx = finiteOr(r.x, 0);
  var ry = finiteOr(r.y, 0);
  var rw = finiteOr(r.w, DEFAULT_STICKY.w);
  var rh = finiteOr(r.h, DEFAULT_STICKY.h);
  var o = isObject(opts) ? opts : {};
  var threshold = finiteOr(o.threshold, 1);
  if (threshold < 0) threshold = 0;
  var list = Array.isArray(others) ? others.filter(function (x) {
    return isObject(x) && Number.isFinite(x.x) && Number.isFinite(x.y) &&
      Number.isFinite(x.w) && Number.isFinite(x.h);
  }) : [];
  var movingX = snapLinesX({ x: rx, w: rw });
  var movingY = snapLinesY({ y: ry, h: rh });

  function better(a, b) {
    if (!b) return true;
    if (Math.abs(a.ad - b.ad) > EPS) return a.ad < b.ad;
    if (a.prio !== b.prio) return a.prio < b.prio;
    if (a.oi !== b.oi) return a.oi < b.oi;
    if (a.mi !== b.mi) return a.mi < b.mi;
    return a.oli < b.oli;
  }
  function bestDelta(moving, otherLinesOf, base) {
    var best = null;
    for (var oi = 0; oi < list.length; oi++) {
      var ol = otherLinesOf(list[oi]);
      for (var oli = 0; oli < ol.length; oli++) {
        for (var mi = 0; mi < moving.length; mi++) {
          var delta = ol[oli].v - moving[mi].v;
          var ad = Math.abs(delta);
          if (!(ad <= threshold + EPS)) continue;
          var next = base + delta;
          if (Math.abs(next - Math.round(next)) > EPS) continue;
          var prio = (moving[mi].edge ? 0 : 1) + (ol[oli].edge ? 0 : 1);
          var cand = { delta: delta, ad: ad, prio: prio, oi: oi, mi: mi, oli: oli };
          if (better(cand, best)) best = cand;
        }
      }
    }
    return best ? best.delta : 0;
  }
  var dx = bestDelta(movingX, function (o2) { return snapLinesX(o2); }, rx);
  var dy = bestDelta(movingY, function (o2) { return snapLinesY(o2); }, ry);
  var nx = rx + dx;
  var ny = ry + dy;
  if (nx === 0) nx = 0;
  if (ny === 0) ny = 0;

  var vertical = [];
  var horizontal = [];
  function pushUnique(arr, v) {
    for (var i = 0; i < arr.length; i++) if (Math.abs(arr[i] - v) < EPS) return;
    arr.push(v);
  }
  var finalXs = [nx, nx + rw / 2, nx + rw];
  var finalYs = [ny, ny + rh / 2, ny + rh];
  for (var i = 0; i < list.length; i++) {
    var other = list[i];
    var oxs = [other.x, other.x + other.w / 2, other.x + other.w];
    var oys = [other.y, other.y + other.h / 2, other.y + other.h];
    for (var xi = 0; xi < oxs.length; xi++) {
      for (var mx = 0; mx < finalXs.length; mx++) {
        if (Math.abs(finalXs[mx] - oxs[xi]) < EPS) pushUnique(vertical, oxs[xi]);
      }
    }
    for (var yi = 0; yi < oys.length; yi++) {
      for (var my = 0; my < finalYs.length; my++) {
        if (Math.abs(finalYs[my] - oys[yi]) < EPS) pushUnique(horizontal, oys[yi]);
      }
    }
  }
  vertical.sort(function (a, b) { return a - b; });
  horizontal.sort(function (a, b) { return a - b; });
  return { x: nx, y: ny, guides: { vertical: vertical, horizontal: horizontal } };
}

/* 默认槽位扫描：行优先 (row=0.., col=0..cols-1)，返回第一个与 occupied 均不相交的槽位 */
export function findFreeSlot(occupied, opts) {
  var o = isObject(opts) ? opts : {};
  var w = finiteOr(o.w, DEFAULT_STICKY.w);
  var h = finiteOr(o.h, DEFAULT_STICKY.h);
  if (w <= 0) w = DEFAULT_STICKY.w;
  if (h <= 0) h = DEFAULT_STICKY.h;
  var cols = Math.floor(finiteOr(o.cols, SLOT_COLS));
  if (!(cols >= 1)) cols = 1;
  var colPitch = finiteOr(o.colPitch, SLOT_COL_PITCH);
  var rowPitch = finiteOr(o.rowPitch, SLOT_ROW_PITCH);
  var originX = finiteOr(o.originX, SLOT_ORIGIN.x);
  var originY = finiteOr(o.originY, SLOT_ORIGIN.y);
  var rawList;
  if (Array.isArray(occupied)) rawList = occupied;
  else if (isObject(occupied)) rawList = Object.keys(occupied).map(function (k) { return occupied[k]; });
  else rawList = [];
  var rects = [];
  for (var i = 0; i < rawList.length; i++) {
    var e = rawList[i];
    if (!isObject(e)) continue;
    var ex = finiteOr(e.x, 0);
    var ey = finiteOr(e.y, 0);
    var ew = finiteOr(e.w, DEFAULT_STICKY.w);
    var eh = finiteOr(e.h, DEFAULT_STICKY.h);
    if (!(ew > 0) || !(eh > 0)) continue;
    rects.push({ x: ex, y: ey, w: ew, h: eh });
  }
  function overlaps(x, y) {
    for (var k = 0; k < rects.length; k++) {
      var r = rects[k];
      if (x < r.x + r.w && x + w > r.x && y < r.y + r.h && y + h > r.y) return true;
    }
    return false;
  }
  for (var row = 0; row <= 1000000; row++) {
    var y = originY + row * rowPitch;
    for (var col = 0; col < cols; col++) {
      var x = originX + col * colPitch;
      if (!overlaps(x, y)) return { x: x, y: y };
    }
  }
  return { x: originX, y: originY };
}
