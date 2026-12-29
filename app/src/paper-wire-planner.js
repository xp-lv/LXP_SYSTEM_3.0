/**
 * paper-wire-planner.js · 统一画布布线规划纯函数（零 DOM）
 * ------------------------------------------------------------
 * 三准则：
 *  1. 最少拐角、最短路径：优先 0 拐角直线 → 1 拐角 L → 2 拐角 Z，兜底正交 Dijkstra 带方向状态以 bendPenalty 惩罚转弯；
 *  2. 连接点自由落在便利贴边框任意位置：端点在四边候选中按最优路径自由选取，精确落在边框坐标上；
 *  3. 线之间严格不交叉：同一批次统一规划，已画线段作为不可进入的硬障碍（膨胀细矩形），保证输出任意两线不交叉；
 *     极端无空间时宁可不返回该线（返回 null），绝不画一条交叉线。
 */

function normBox(b) {
  if (!b) return null;
  if (Array.isArray(b) && b.length >= 4) {
    var a0 = Number(b[0]), a1 = Number(b[1]), a2 = Number(b[2]), a3 = Number(b[3]);
    return [Math.min(a0, a2), Math.min(a1, a3), Math.max(a0, a2), Math.max(a1, a3)];
  }
  var l = Number(b.left != null ? b.left : b.x1), t = Number(b.top != null ? b.top : b.y1);
  var r = Number(b.right != null ? b.right : b.x2), d = Number(b.bottom != null ? b.bottom : b.y2);
  if (![l, t, r, d].every(Number.isFinite)) return null;
  return [Math.min(l, r), Math.min(t, d), Math.max(l, r), Math.max(t, d)];
}

function segEntersRect(x1, y1, x2, y2, b) {
  var dx = x2 - x1, dy = y2 - y1, t0 = 0, t1 = 1;
  var p = [-dx, dx, -dy, dy];
  var q = [x1 - b[0], b[2] - x1, y1 - b[1], b[3] - y1];
  for (var i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-9) { if (q[i] < 0) return false; }
    else {
      var r = q[i] / p[i];
      if (p[i] < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
      else { if (r < t0) return false; if (r < t1) t1 = r; }
    }
  }
  return t1 - t0 > 1e-5;
}

function cross(ox, oy, ax, ay, bx, by) { return (ax - ox) * (by - oy) - (ay - oy) * (bx - ox); }
function segStrictIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  var c1 = cross(ax, ay, bx, by, cx, cy), c2 = cross(ax, ay, bx, by, dx, dy);
  var c3 = cross(cx, cy, dx, dy, ax, ay), c4 = cross(cx, cy, dx, dy, bx, by);
  if (((c1 > 1e-6 && c2 < -1e-6) || (c1 < -1e-6 && c2 > 1e-6)) &&
      ((c3 > 1e-6 && c4 < -1e-6) || (c3 < -1e-6 && c4 > 1e-6))) return true;
  function onSeg(x, y, x1, y1, x2, y2) {
    return x >= Math.min(x1, x2) - 1e-6 && x <= Math.max(x1, x2) + 1e-6 &&
           y >= Math.min(y1, y2) - 1e-6 && y <= Math.max(y1, y2) + 1e-6;
  }
  if (Math.abs(c1) < 1e-6 && onSeg(cx, cy, ax, ay, bx, by)) return true;
  if (Math.abs(c2) < 1e-6 && onSeg(dx, dy, ax, ay, bx, by)) return true;
  if (Math.abs(c3) < 1e-6 && onSeg(ax, ay, cx, cy, dx, dy)) return true;
  if (Math.abs(c4) < 1e-6 && onSeg(bx, by, cx, cy, dx, dy)) return true;
  return false;
}
function pointSegDist(px, py, x1, y1, x2, y2) {
  var dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
  if (l2 < 1e-9) return Math.hypot(px - x1, py - y1);
  var u = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2));
  return Math.hypot(px - (x1 + u * dx), py - (y1 + u * dy));
}
function segSegDist(ax, ay, bx, by, cx, cy, dx, dy) {
  if (segStrictIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy), pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by), pointSegDist(dx, dy, ax, ay, bx, by)
  );
}

function segHitsDrawn(x1, y1, x2, y2, drawnSegs, minSep) {
  if (!drawnSegs.length) return false;
  var minX = Math.min(x1, x2) - minSep, maxX = Math.max(x1, x2) + minSep;
  var minY = Math.min(y1, y2) - minSep, maxY = Math.max(y1, y2) + minSep;
  for (var i = 0; i < drawnSegs.length; i++) {
    var s = drawnSegs[i];
    if (Math.max(s[0], s[2]) < minX || Math.min(s[0], s[2]) > maxX ||
        Math.max(s[1], s[3]) < minY || Math.min(s[1], s[3]) > maxY) continue;
    if (segSegDist(x1, y1, x2, y2, s[0], s[1], s[2], s[3]) < minSep - 1e-4) return true;
  }
  return false;
}
function segHitsObs(x1, y1, x2, y2, obsBoxes) {
  if (!obsBoxes.length) return false;
  var minX = Math.min(x1, x2), maxX = Math.max(x1, x2);
  var minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
  for (var i = 0; i < obsBoxes.length; i++) {
    var b = obsBoxes[i];
    if (maxX < b[0] || minX > b[2] || maxY < b[1] || minY > b[3]) continue;
    if (segEntersRect(x1, y1, x2, y2, b)) return true;
  }
  return false;
}
function pathLegal(pts, obsBoxes, drawnSegs, minSep) {
  for (var i = 0; i < pts.length - 1; i++) {
    var x1 = pts[i][0], y1 = pts[i][1], x2 = pts[i + 1][0], y2 = pts[i + 1][1];
    if (Math.hypot(x2 - x1, y2 - y1) < 1e-3) continue;
    if (segHitsObs(x1, y1, x2, y2, obsBoxes)) return false;
    if (segHitsDrawn(x1, y1, x2, y2, drawnSegs, minSep)) return false;
  }
  return true;
}

function simplify(pts) {
  var out = [];
  for (var i = 0; i < pts.length; i++) {
    var p = pts[i], last = out.length ? out[out.length - 1] : null;
    if (!last || Math.hypot(last[0] - p[0], last[1] - p[1]) > 1e-3) out.push([Number(p[0]), Number(p[1])]);
  }
  for (var s = out.length - 2; s >= 1; s--) {
    var a = out[s - 1], b = out[s], c = out[s + 1];
    if ((Math.abs(a[0] - b[0]) < 1e-3 && Math.abs(b[0] - c[0]) < 1e-3) ||
        (Math.abs(a[1] - b[1]) < 1e-3 && Math.abs(b[1] - c[1]) < 1e-3)) out.splice(s, 1);
  }
  return out;
}
function pathLength(pts) {
  var l = 0;
  for (var i = 0; i < pts.length - 1; i++) l += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  return l;
}
function longestSegMid(pts) {
  var bestL = -1, mx = (pts[0][0] + pts[pts.length - 1][0]) / 2, my = (pts[0][1] + pts[pts.length - 1][1]) / 2;
  for (var i = 0; i < pts.length - 1; i++) {
    var l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    if (l > bestL) { bestL = l; mx = (pts[i][0] + pts[i + 1][0]) / 2; my = (pts[i][1] + pts[i + 1][1]) / 2; }
  }
  return { x: mx, y: my };
}
function fmt1(n) { var v = Math.round(n * 10) / 10; return String(Object.is(v, -0) ? 0 : v); }
/* 拐角圆角弧线装饰：只在真实拐角处用二次贝塞尔 Q 切角过渡（半径随相邻边长自适应收缩），
   0 拐角直线保持纯 M-L 不添加任何弯曲；圆角向内切角最大偏移约 0.35*r（r=9 时约 3px），保持原不交叉布局 */
function roundedPolylineD(pts, radius) {
  var s = simplify(pts);
  if (!s.length) return '';
  if (s.length === 1) return 'M ' + fmt1(s[0][0]) + ' ' + fmt1(s[0][1]);
  var rMax = Number.isFinite(radius) ? Math.max(0, radius) : 9;
  if (rMax < 1 || s.length === 2) return pointsToStraightD(s);
  var parts = ['M ' + fmt1(s[0][0]) + ' ' + fmt1(s[0][1])];
  var curX = s[0][0], curY = s[0][1];
  for (var k = 1; k < s.length - 1; k++) {
    var prevP = s[k - 1], cur = s[k], nextP = s[k + 1];
    var l1 = Math.hypot(cur[0] - prevP[0], cur[1] - prevP[1]);
    var l2 = Math.hypot(nextP[0] - cur[0], nextP[1] - cur[1]);
    var rr = Math.min(rMax, l1 * 0.45, l2 * 0.45);
    if (rr < 1.2 || l1 < 1e-4 || l2 < 1e-4) {
      parts.push('L ' + fmt1(cur[0]) + ' ' + fmt1(cur[1]));
      curX = cur[0]; curY = cur[1];
      continue;
    }
    var p1x = cur[0] - (cur[0] - prevP[0]) / l1 * rr;
    var p1y = cur[1] - (cur[1] - prevP[1]) / l1 * rr;
    var p2x = cur[0] + (nextP[0] - cur[0]) / l2 * rr;
    var p2y = cur[1] + (nextP[1] - cur[1]) / l2 * rr;
    if (Math.hypot(p1x - curX, p1y - curY) > 1e-3) parts.push('L ' + fmt1(p1x) + ' ' + fmt1(p1y));
    parts.push('Q ' + fmt1(cur[0]) + ' ' + fmt1(cur[1]) + ' ' + fmt1(p2x) + ' ' + fmt1(p2y));
    curX = p2x; curY = p2y;
  }
  var lastP = s[s.length - 1];
  if (Math.hypot(lastP[0] - curX, lastP[1] - curY) > 1e-3) parts.push('L ' + fmt1(lastP[0]) + ' ' + fmt1(lastP[1]));
  return parts.join(' ');
}
function pointsToStraightD(s) {
  return s.map(function (p, i) { return (i === 0 ? 'M ' : 'L ') + fmt1(p[0]) + ' ' + fmt1(p[1]); }).join(' ');
}
export function polylineToRoundedD(pts, radius) {
  return roundedPolylineD(pts, radius);
}
function formatWire(id, pts, radius) {
  var s = simplify(pts);
  var r = Number.isFinite(radius) ? radius : 9;
  return {
    id: id, points: s, d: roundedPolylineD(s, r), mid: longestSegMid(s),
    segments: s.slice(0, -1).map(function (p, i) { return [p[0], p[1], s[i + 1][0], s[i + 1][1]]; }),
    bends: Math.max(0, s.length - 2),
  };
}

function borderCandidates(box, aimX, aimY) {
  if (!box) return [{ x: aimX, y: aimY, sx: aimX, sy: aimY, nx: 0, ny: 0, refD: 0 }];
  var x1 = box[0], y1 = box[1], x2 = box[2], y2 = box[3], w = x2 - x1, h = y2 - y1;
  var pts = [];
  function addP(x, y, nx, ny) {
    var sx = x + nx * 7, sy = y + ny * 7;
    if (segEntersRect(x, y, sx, sy, [x1 + 1, y1 + 1, x2 - 1, y2 - 1])) return;
    pts.push({ x: x, y: y, sx: sx, sy: sy, nx: nx, ny: ny, refD: Math.hypot(x - aimX, y - aimY) });
  }
  var frac = [0.12, 0.3, 0.5, 0.7, 0.88];
  for (var i = 0; i < frac.length; i++) {
    addP(x1, y1 + h * frac[i], -1, 0);
    addP(x2, y1 + h * frac[i], 1, 0);
    addP(x1 + w * frac[i], y1, 0, -1);
    addP(x1 + w * frac[i], y2, 0, 1);
  }
  var cy = Math.max(y1 + 8, Math.min(y2 - 8, aimY)), cx = Math.max(x1 + 8, Math.min(x2 - 8, aimX));
  addP(x1, cy, -1, 0); addP(x2, cy, 1, 0); addP(cx, y1, 0, -1); addP(cx, y2, 0, 1);
  var dedup = [];
  for (var j = 0; j < pts.length; j++) {
    var dup = false;
    for (var k = 0; k < dedup.length; k++) if (Math.hypot(pts[j].x - dedup[k].x, pts[j].y - dedup[k].y) < 3) { dup = true; break; }
    if (!dup) dedup.push(pts[j]);
  }
  dedup.sort(function (a, b) { return a.refD - b.refD; });
  return dedup.slice(0, 14);
}

/* 兜底正交路由：障碍（膨胀卡片 + 膨胀已画线矩形）硬不可穿；Hanan 网格 + 方向状态惩罚转弯 → 少弯且绝不交叉 */
function dijkstraWire(startPt, endPt, obsBoxes, bendPenalty, drawnBoxes) {
  var hardBoxes = obsBoxes.concat(drawnBoxes || []);
  var padOut = 40;
  var minBX = Infinity, minBY = Infinity, maxBX = -Infinity, maxBY = -Infinity;
  var xs = [startPt.x, endPt.x], ys = [startPt.y, endPt.y];
  for (var i = 0; i < hardBoxes.length; i++) {
    var b = hardBoxes[i];
    if (b[2] - b[0] <= 0.01 || b[3] - b[1] <= 0.01) continue;
    if (Math.min(startPt.x, endPt.x) - 450 > b[2] || Math.max(startPt.x, endPt.x) + 450 < b[0] ||
        Math.min(startPt.y, endPt.y) - 450 > b[3] || Math.max(startPt.y, endPt.y) + 450 < b[1]) continue;
    xs.push(b[0] - 3, b[2] + 3);
    ys.push(b[1] - 3, b[3] + 3);
    if (b[0] < minBX) minBX = b[0];
    if (b[2] > maxBX) maxBX = b[2];
    if (b[1] < minBY) minBY = b[1];
    if (b[3] > maxBY) maxBY = b[3];
  }
  if (isFinite(minBX)) {
    xs.push(minBX - padOut, maxBX + padOut);
    ys.push(minBY - padOut, maxBY + padOut);
  } else {
    xs.push(Math.min(startPt.x, endPt.x) - 60, Math.max(startPt.x, endPt.x) + 60);
    ys.push(Math.min(startPt.y, endPt.y) - 60, Math.max(startPt.y, endPt.y) + 60);
  }
  xs.sort(function (a, b) { return a - b; });
  ys.sort(function (a, b) { return a - b; });
  var ux = [], uy = [];
  for (var xi = 0; xi < xs.length && ux.length < 90; xi++) if (!ux.length || xs[xi] - ux[ux.length - 1] > 1) ux.push(xs[xi]);
  for (var yi = 0; yi < ys.length && uy.length < 90; yi++) if (!uy.length || ys[yi] - uy[uy.length - 1] > 1) uy.push(ys[yi]);
  function findNearest(arr, v) { var bi = 0, bd = Infinity; for (var k = 0; k < arr.length; k++) { var d = Math.abs(arr[k] - v); if (d < bd) { bd = d; bi = k; } } return bi; }
  /* 确保精确起止坐标就在网格坐标中（覆盖最近项，避免找近似索引跳点） */
  var siX = findNearest(ux, startPt.x); ux[siX] = startPt.x; ux.sort(function(a,b){return a-b;});
  var eiX = findNearest(ux, endPt.x); ux[eiX] = endPt.x; ux.sort(function(a,b){return a-b;});
  var siY = findNearest(uy, startPt.y); uy[siY] = startPt.y; uy.sort(function(a,b){return a-b;});
  var eiY = findNearest(uy, endPt.y); uy[eiY] = endPt.y; uy.sort(function(a,b){return a-b;});

  var nx = ux.length, ny = uy.length;
  var sId = findNearest(ux, startPt.x) * ny + findNearest(uy, startPt.y);
  var tId = findNearest(ux, endPt.x) * ny + findNearest(uy, endPt.y);
  var dirs = [[1, 0], [0, 1], [-1, 0], [0, -1]];
  var total = nx * ny * 4;
  var dist = new Float64Array(total).fill(Infinity), prev = new Int32Array(total).fill(-1), done = new Uint8Array(total);
  var heapNode = [], heapCost = [];
  function push(n, c) {
    heapNode.push(n); heapCost.push(c);
    var i = heapNode.length - 1;
    while (i > 0) { var p = (i - 1) >> 1; if (heapCost[p] <= heapCost[i]) break;
      var tn = heapNode[p]; heapNode[p] = heapNode[i]; heapNode[i] = tn;
      var tc = heapCost[p]; heapCost[p] = heapCost[i]; heapCost[i] = tc; i = p; }
  }
  function pop() {
    if (!heapNode.length) return -1;
    var top = heapNode[0], lc = heapCost[heapCost.length - 1], ln = heapNode[heapNode.length - 1];
    heapNode.pop(); heapCost.pop();
    if (heapNode.length) {
      heapNode[0] = ln; heapCost[0] = lc;
      var i = 0, m = heapNode.length;
      while (true) { var l = i * 2 + 1, r = l + 1, sm = i;
        if (l < m && heapCost[l] < heapCost[sm]) sm = l;
        if (r < m && heapCost[r] < heapCost[sm]) sm = r;
        if (sm === i) break;
        var tn = heapNode[sm]; heapNode[sm] = heapNode[i]; heapNode[i] = tn;
        var tc = heapCost[sm]; heapCost[sm] = heapCost[i]; heapCost[i] = tc; i = sm; }
    }
    return top;
  }
  for (var d0 = 0; d0 < 4; d0++) { var st = sId * 4 + d0; dist[st] = 0; push(st, 0); }
  var found = -1;
  while (heapNode.length) {
    var cur = pop();
    if (cur < 0 || done[cur]) continue;
    done[cur] = 1;
    var stateIdx = cur >> 2, curDir = cur & 3;
    if (stateIdx === tId) { found = cur; break; }
    var cxI = (stateIdx / ny) | 0, cyI = stateIdx - cxI * ny;
    var ax = ux[cxI], ay = uy[cyI];
    for (var nd = 0; nd < 4; nd++) {
      var txI = cxI + dirs[nd][0], tyI = cyI + dirs[nd][1];
      if (txI < 0 || txI >= nx || tyI < 0 || tyI >= ny) continue;
      var bx = ux[txI], by = uy[tyI];
      if (segHitsObs(ax, ay, bx, by, hardBoxes)) continue;
      var stepCost = Math.abs(bx - ax) + Math.abs(by - ay) + (nd !== curDir ? bendPenalty : 0);
      var nState = (txI * ny + tyI) * 4 + nd;
      if (done[nState]) continue;
      var nc = dist[cur] + stepCost;
      if (nc < dist[nState] - 1e-9) { dist[nState] = nc; prev[nState] = cur; push(nState, nc); }
    }
  }
  if (found < 0) return null;
  var chain = [];
  var walk = found;
  while (walk >= 0) {
    var si = walk >> 2, cxI = (si / ny) | 0, cyI = si - cxI * ny;
    chain.push([ux[cxI], uy[cyI]]);
    walk = prev[walk];
  }
  chain.reverse();
  return chain;
}

export function planWires(requests, obstacles, opts) {
  var o = opts || {};
  var bendPenalty = Number.isFinite(o.bendPenalty) ? o.bendPenalty : 110;
  var minSepPx = Number.isFinite(o.minSepPx) ? o.minSepPx : 6;
  var pad = Number.isFinite(o.obsPad) ? o.obsPad : 3;
  var obsRaw = [];
  if (Array.isArray(obstacles)) {
    for (var i = 0; i < obstacles.length; i++) { var b = normBox(obstacles[i]); if (b) obsRaw.push(b); }
  }
  var obsBoxes = obsRaw.map(function (b) { return [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad]; });

  var reqs = Array.isArray(requests) ? requests : [];
  var order = [];
  for (var q = 0; q < reqs.length; q++) {
    var rr = reqs[q];
    if (!rr || !rr.from || !rr.to) continue;
    var pri = rr.kind === 'arrow' ? 0 : (rr.kind === 'ball' ? 1 : 2);
    order.push({ r: rr, idx: q, pri: pri, fy: rr.from.y, ty: rr.to.y,
      len: Math.hypot(rr.to.x - rr.from.x, rr.to.y - rr.from.y) });
  }
  /* 左侧平行流（主箭头按 PDF 锚点 y 升序、编号块线按编号块 y 升序）先铺好平行线束，
     卡片间关系线后补并按长度短优先，极大减少初始交叉与绕路 */
  order.sort(function (a, b) {
    if (a.pri !== b.pri) return a.pri - b.pri;
    if (a.pri < 2) return a.ty !== b.ty ? a.ty - b.ty : a.fy - b.fy;
    return a.len - b.len;
  });

  var out = new Array(reqs.length).fill(null);
  var drawnSegs = [];

  for (var oi = 0; oi < order.length; oi++) {
    var entry = order[oi], r = entry.r;
    var fromBox = normBox(r.fromBox), toBox = normBox(r.toBox);
    var ownBoxes = [];
    if (fromBox) ownBoxes.push(fromBox);
    if (toBox && (!fromBox || Math.abs(fromBox[0] - toBox[0]) > 0.5 || Math.abs(fromBox[1] - toBox[1]) > 0.5)) ownBoxes.push(toBox);
    var otherObs = [];
    for (var ob = 0; ob < obsBoxes.length; ob++) {
      var rb = obsRaw[ob], isOwn = false;
      for (var ow = 0; ow < ownBoxes.length; ow++) {
        var w = ownBoxes[ow];
        if (Math.abs(rb[0] - w[0]) < 1 && Math.abs(rb[1] - w[1]) < 1) { isOwn = true; break; }
      }
      if (!isOwn) otherObs.push(obsBoxes[ob]);
    }
    var ownInner = ownBoxes.filter(function (b) { return b[2] - b[0] > 8 && b[3] - b[1] > 8; }).map(function (b) { return [b[0] + 2, b[1] + 2, b[2] - 2, b[3] - 2]; });
    function legal(pts) {
      if (!pathLegal(pts, otherObs, drawnSegs, minSepPx)) return false;
      for (var k = 0; k < ownInner.length; k++) {
        for (var i = 0; i < pts.length - 1; i++) {
          if (segEntersRect(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], ownInner[k])) return false;
        }
      }
      return true;
    }
    var sc = borderCandidates(fromBox, r.to.x, r.to.y).slice(0, 10);
    var ec = borderCandidates(toBox, r.from.x, r.from.y).slice(0, 10);

    var bestPts = null, bestBends = Infinity, bestScore = Infinity;
    /* 级别 0：0 拐角纯直线（端点在边框任意位置选最短合法直线） */
    for (var a = 0; a < sc.length; a++) {
      for (var b = 0; b < ec.length; b++) {
        var raw0 = fromBox ? [[sc[a].x, sc[a].y], [sc[a].sx, sc[a].sy]] : [[sc[a].x, sc[a].y]];
        raw0.push([ec[b].sx, ec[b].sy]);
        if (toBox) raw0.push([ec[b].x, ec[b].y]);
        var p0 = simplify(raw0);
        if (p0.length - 2 !== 0) continue;
        var s0 = pathLength(p0);
        if (s0 >= bestScore) continue;
        if (legal(p0)) { bestScore = s0; bestPts = p0; bestBends = 0; }
      }
    }
    /* 级别 1：1 拐角 L 型 */
    if (bestBends > 1) {
      var best1 = Infinity;
      for (var a1 = 0; a1 < sc.length; a1++) {
        for (var b1 = 0; b1 < ec.length; b1++) {
          var s1 = sc[a1], e1 = ec[b1];
          for (var m = 0; m < 2; m++) {
            var mid = m === 0 ? [e1.sx, s1.sy] : [s1.sx, e1.sy];
            var raw1 = fromBox ? [[s1.x, s1.y], [s1.sx, s1.sy]] : [[s1.x, s1.y]];
            raw1.push(mid, [e1.sx, e1.sy]);
            if (toBox) raw1.push([e1.x, e1.y]);
            var p1 = simplify(raw1);
            if (p1.length - 2 !== 1) continue;
            var sc1 = pathLength(p1) + bendPenalty;
            if (sc1 >= best1) continue;
            if (legal(p1)) { best1 = sc1; bestPts = p1; bestBends = 1; bestScore = sc1; }
          }
        }
      }
    }
    /* 级别 2：2 拐角 Z 型中点/偏移通道 */
    if (bestBends > 2) {
      var best2 = Infinity;
      for (var a2 = 0; a2 < 5; a2++) {
        for (var b2 = 0; b2 < 5; b2++) {
          var s2 = sc[a2], e2 = ec[b2];
          var mxs = [(s2.sx + e2.sx) / 2, (s2.sx + e2.sx) / 2 + 16, (s2.sx + e2.sx) / 2 - 16];
          var mys = [(s2.sy + e2.sy) / 2, (s2.sy + e2.sy) / 2 + 16, (s2.sy + e2.sy) / 2 - 16];
          for (var mxI = 0; mxI < mxs.length; mxI++) {
            var mx = mxs[mxI];
            var rawX = fromBox ? [[s2.x, s2.y], [s2.sx, s2.sy]] : [[s2.x, s2.y]];
            rawX.push([mx, s2.sy], [mx, e2.sy], [e2.sx, e2.sy]);
            if (toBox) rawX.push([e2.x, e2.y]);
            var pX = simplify(rawX);
            if (pX.length - 2 !== 2) continue;
            var scX = pathLength(pX) + 2 * bendPenalty;
            if (scX < best2 && legal(pX)) { best2 = scX; bestPts = pX; bestBends = 2; bestScore = scX; }
          }
          for (var myI = 0; myI < mys.length; myI++) {
            var my = mys[myI];
            var rawY = fromBox ? [[s2.x, s2.y], [s2.sx, s2.sy]] : [[s2.x, s2.y]];
            rawY.push([s2.sx, my], [e2.sx, my], [e2.sx, e2.sy]);
            if (toBox) rawY.push([e2.x, e2.y]);
            var pY = simplify(rawY);
            if (pY.length - 2 !== 2) continue;
            var scY = pathLength(pY) + 2 * bendPenalty;
            if (scY < best2 && legal(pY)) { best2 = scY; bestPts = pY; bestBends = 2; bestScore = scY; }
          }
        }
      }
    }
    /* 级别 2.5：四向外圈包络快速绕行（上/下/左/右外圈正交走廊，优先选引桩净空最大的连接点，微秒级替代大部分 Dijkstra） */
    if (!bestPts) {
      function clearanceAt(c) {
        if (!drawnSegs.length) return 999;
        var m = 999;
        for (var q = 0; q < drawnSegs.length; q++) {
          var d = segSegDist(c.sx, c.sy, c.sx, c.sy, drawnSegs[q][0], drawnSegs[q][1], drawnSegs[q][2], drawnSegs[q][3]);
          if (d < m) m = d;
        }
        return m;
      }
      var scClear = sc.slice().sort(function (a, b) { return clearanceAt(b) - clearanceAt(a); }).slice(0, 5);
      var ecClear = ec.slice().sort(function (a, b) { return clearanceAt(b) - clearanceAt(a); }).slice(0, 5);
      var xMinAll = Infinity, xMaxAll = -Infinity, yMinAll = Infinity, yMaxAll = -Infinity;
      for (var bb = 0; bb < obsRaw.length; bb++) {
        if (obsRaw[bb][0] < xMinAll) xMinAll = obsRaw[bb][0];
        if (obsRaw[bb][2] > xMaxAll) xMaxAll = obsRaw[bb][2];
        if (obsRaw[bb][1] < yMinAll) yMinAll = obsRaw[bb][1];
        if (obsRaw[bb][3] > yMaxAll) yMaxAll = obsRaw[bb][3];
      }
      for (var dd = 0; dd < drawnSegs.length; dd++) {
        if (Math.min(drawnSegs[dd][0], drawnSegs[dd][2]) < xMinAll) xMinAll = Math.min(drawnSegs[dd][0], drawnSegs[dd][2]);
        if (Math.max(drawnSegs[dd][0], drawnSegs[dd][2]) > xMaxAll) xMaxAll = Math.max(drawnSegs[dd][0], drawnSegs[dd][2]);
        if (Math.min(drawnSegs[dd][1], drawnSegs[dd][3]) < yMinAll) yMinAll = Math.min(drawnSegs[dd][1], drawnSegs[dd][3]);
        if (Math.max(drawnSegs[dd][1], drawnSegs[dd][3]) > yMaxAll) yMaxAll = Math.max(drawnSegs[dd][1], drawnSegs[dd][3]);
      }
      var outerYs = [yMinAll - 36, yMaxAll + 36, yMinAll - 70, yMaxAll + 70];
      var outerXs = [xMinAll - 36, xMaxAll + 36, xMinAll - 70, xMaxAll + 70];
      var best25 = Infinity;
      for (var a25 = 0; a25 < scClear.length; a25++) {
        for (var b25 = 0; b25 < ecClear.length; b25++) {
          var s25 = scClear[a25], e25 = ecClear[b25];
          for (var oyI = 0; oyI < outerYs.length; oyI++) {
            var oy = outerYs[oyI];
            var rawO = fromBox ? [[s25.x, s25.y], [s25.sx, s25.sy]] : [[s25.x, s25.y]];
            rawO.push([s25.sx, oy], [e25.sx, oy], [e25.sx, e25.sy]);
            if (toBox) rawO.push([e25.x, e25.y]);
            var pO = simplify(rawO);
            var scO = (pO.length - 2) * bendPenalty + pathLength(pO);
            if (scO < best25 && legal(pO)) { best25 = scO; bestPts = pO; }
          }
          for (var oxI = 0; oxI < outerXs.length; oxI++) {
            var ox = outerXs[oxI];
            var rawO2 = fromBox ? [[s25.x, s25.y], [s25.sx, s25.sy]] : [[s25.x, s25.y]];
            rawO2.push([ox, s25.sy], [ox, e25.sy], [e25.sx, e25.sy]);
            if (toBox) rawO2.push([e25.x, e25.y]);
            var pO2 = simplify(rawO2);
            var scO2 = (pO2.length - 2) * bendPenalty + pathLength(pO2);
            if (scO2 < best25 && legal(pO2)) { best25 = scO2; bestPts = pO2; }
          }
        }
      }
    }
    /* 级别 3（兜底）：把「膨胀已画线段」作为硬障碍的正交 Dijkstra（方向状态惩罚拐角），确保找到的路径绝不交叉 */
    if (!bestPts) {
      var drawnBoxes = drawnSegs.map(function (s) {
        var half = minSepPx + 1;
        return [Math.min(s[0], s[2]) - half, Math.min(s[1], s[3]) - half, Math.max(s[0], s[2]) + half, Math.max(s[1], s[3]) + half];
      });
      var dObs = otherObs.concat(ownInner);
      var scByClear = sc.slice().sort(function(a,b){ var da=segHitsDrawn(a.sx,a.sy,a.sx,a.sy,drawnSegs,20)?1:0; var db=segHitsDrawn(b.sx,b.sy,b.sx,b.sy,drawnSegs,20)?1:0; return da-db; });
      var pairs = [];
      for (var pa = 0; pa < 3 && pa < sc.length; pa++) for (var pb = 0; pb < 3 && pb < ec.length; pb++) pairs.push([scByClear[pa], ec[pb]]);
      var bestDj = null, bestDjScore = Infinity;
      for (var pi = 0; pi < pairs.length; pi++) {
        var ss = pairs[pi][0], ee = pairs[pi][1];
        /* 注意：从起点引桩点到终点引桩点的路由，再把起点精确边框点与终点精确边框点拼入首尾 */
        var chain = dijkstraWire({ x: ss.sx, y: ss.sy }, { x: ee.sx, y: ee.sy }, dObs, bendPenalty, drawnBoxes);
        if (!chain || !chain.length) continue;
        var full = fromBox ? [[ss.x, ss.y]].concat(chain) : chain.slice();
        if (toBox) full.push([ee.x, ee.y]);
        full = simplify(full);
        if (!legal(full)) continue;
        var fScore = pathLength(full) + (full.length - 2) * bendPenalty;
        if (fScore < bestDjScore) { bestDjScore = fScore; bestDj = full; }
        if (bestDj && pi >= 1) break;
      }
      if (bestDj) bestPts = bestDj;
      /* 极端无空间时不画这条线（保持 out=null），绝不画一条交叉线 */
    }

    if (bestPts) {
      for (var di = 0; di < bestPts.length - 1; di++) {
        drawnSegs.push([bestPts[di][0], bestPts[di][1], bestPts[di + 1][0], bestPts[di + 1][1]]);
      }
      out[entry.idx] = formatWire(r.id, bestPts, o.radius != null ? o.radius : 9);
    }
  }
  return out;
}

/* 单线微秒级快速路由（供实时跟随线每帧调用，不跑全批规划与慢 Dijkstra）：
   - 两端各给若干边框候选连接点（带外法线 nx,ny），自由选最顺连接点；
   - 候选折线严格按「拐角少（0→1→2）→ 路径短」择优；
   - 硬约束：不穿 obstacles（非归属卡片膨胀框）与归属卡片内部，不与 drawnSegs 交叉且间距 ≥ minSepPx；
   - 输出带圆角弧线的 d 与实际选中的首尾边框点 fromPt/toPt（连接点圆点精确贴线端）；无合法解返回 null，绝不画穿卡/交叉线。 */
export function routeOneWireFast(opts) {
  var o = opts || {};
  var minSep = Number.isFinite(o.minSepPx) ? o.minSepPx : 5;
  var pad = Number.isFinite(o.obsPad) ? o.obsPad : 4;
  var bendPen = Number.isFinite(o.bendPenalty) ? o.bendPenalty : 95;
  var rad = Number.isFinite(o.radius) ? o.radius : 8;
  var rawObs = [];
  if (Array.isArray(o.obstacles)) {
    for (var i = 0; i < o.obstacles.length; i++) {
      var b = normBox(o.obstacles[i]);
      if (b && b[2] - b[0] > 1 && b[3] - b[1] > 1) rawObs.push(b);
    }
  }
  var obsBoxes = rawObs.map(function (b) { return [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad]; });
  var ownBoxes = [];
  if (Array.isArray(o.ownBoxes)) {
    for (var j = 0; j < o.ownBoxes.length; j++) { var ob = normBox(o.ownBoxes[j]); if (ob) ownBoxes.push(ob); }
  }
  var ownInner = ownBoxes.filter(function (b) { return b[2] - b[0] > 8 && b[3] - b[1] > 8; })
    .map(function (b) { return [b[0] + 2, b[1] + 2, b[2] - 2, b[3] - 2]; });
  var drawn = Array.isArray(o.drawnSegs) ? o.drawnSegs : [];
  var allowCrossWires = false;

  function legalObstaclesOnly(pts) {
    for (var i = 0; i < pts.length - 1; i++) {
      var x1 = pts[i][0], y1 = pts[i][1], x2 = pts[i + 1][0], y2 = pts[i + 1][1];
      if (Math.hypot(x2 - x1, y2 - y1) < 1e-3) continue;
      if (segHitsObs(x1, y1, x2, y2, obsBoxes)) return false;
      for (var k = 0; k < ownInner.length; k++) {
        if (segEntersRect(x1, y1, x2, y2, ownInner[k])) return false;
      }
    }
    return true;
  }
  function legal(pts) {
    if (pts.length < 2) return false;
    if (!legalObstaclesOnly(pts)) return false;
    if (!allowCrossWires) {
      for (var i = 0; i < pts.length - 1; i++) {
        if (segHitsDrawn(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], drawn, minSep)) return false;
      }
    }
    return true;
  }
  /* 候选端点若严格落在某障碍内部或归属卡片内部，永远不可能合法引出，提前剔除以免占用候选名额 */
  function pointBuried(p) {
    for (var i = 0; i < obsBoxes.length; i++) {
      var b = obsBoxes[i];
      if (p.x > b[0] + 0.5 && p.x < b[2] - 0.5 && p.y > b[1] + 0.5 && p.y < b[3] - 0.5) return true;
    }
    for (var k = 0; k < ownInner.length; k++) {
      var ob = ownInner[k];
      if (p.x > ob[0] + 0.5 && p.x < ob[2] - 0.5 && p.y > ob[1] + 0.5 && p.y < ob[3] - 0.5) return true;
    }
    return false;
  }

  var fcRaw = (Array.isArray(o.fromCandidates) && o.fromCandidates.length ? o.fromCandidates : [o.from]).filter(Boolean);
  var tcRaw = (Array.isArray(o.toCandidates) && o.toCandidates.length ? o.toCandidates : [o.to]).filter(Boolean);
  var fcClean = fcRaw.filter(function (p) { return !pointBuried(p); });
  var tcClean = tcRaw.filter(function (p) { return !pointBuried(p); });
  var fc = (fcClean.length ? fcClean : fcRaw).slice(0, 8);
  var tc = (tcClean.length ? tcClean : tcRaw).slice(0, 8);
  if (!fc.length || !tc.length) return null;

  var chanX = [], chanY = [];
  var pushC = function (arr, v) { for (var q = 0; q < arr.length; q++) if (Math.abs(arr[q] - v) < 4) return; if (arr.length < 16) arr.push(v); };
  for (var a = 0; a < fc.length; a++) {
    for (var b = 0; b < tc.length; b++) {
      var sx = fc[a].x, ex = tc[b].x, sy = fc[a].y, ey = tc[b].y;
      pushC(chanX, (sx + ex) / 2);
      pushC(chanX, (sx + ex) / 2 + 18);
      pushC(chanX, (sx + ex) / 2 - 18);
      pushC(chanX, ex + (tc[b].nx || 0) * 16);
      pushC(chanX, sx + (fc[a].nx || 0) * 16);
      pushC(chanY, (sy + ey) / 2);
      pushC(chanY, (sy + ey) / 2 + 18);
      pushC(chanY, (sy + ey) / 2 - 18);
      pushC(chanY, ey + (tc[b].ny || 0) * 16);
      pushC(chanY, sy + (fc[a].ny || 0) * 16);
    }
  }

  var bestPts = null, bestScore = Infinity, bestPair = null;
  function runSearch() {
    bestPts = null; bestScore = Infinity; bestPair = null;
    /* 0 拐角直连 */
    for (var fi = 0; fi < fc.length; fi++) {
      var s = fc[fi];
      for (var ti = 0; ti < tc.length; ti++) {
        var e = tc[ti];
        var p0 = simplify([[s.x, s.y], [e.x, e.y]]);
        var sc0 = pathLength(p0);
        if (sc0 < bestScore && legal(p0)) { bestScore = sc0; bestPts = p0; bestPair = [s, e]; }
        if (bestPts && bestScore < 60) break;
      }
      if (bestPts && bestScore < 60) break;
    }
    /* 1 拐角 L 型 */
    for (var fi1 = 0; bestScore >= bendPen && fi1 < fc.length; fi1++) {
      var s1 = fc[fi1];
      for (var ti1 = 0; ti1 < tc.length; ti1++) {
        var e1 = tc[ti1];
        for (var m = 0; m < 2; m++) {
          var mid = m === 0 ? [e1.x, s1.y] : [s1.x, e1.y];
          var p1 = simplify([[s1.x, s1.y], mid, [e1.x, e1.y]]);
          var b1 = p1.length - 2;
          if (b1 !== 1) continue;
          var sc1 = b1 * bendPen + pathLength(p1);
          if (sc1 < bestScore && legal(p1)) { bestScore = sc1; bestPts = p1; bestPair = [s1, e1]; }
        }
      }
    }
    /* 2~3 拐角走廊折线（法向引桩进走廊再进终点） */
    for (var fi2 = 0; fi2 < fc.length; fi2++) {
      var s2 = fc[fi2];
      for (var ti2 = 0; ti2 < tc.length; ti2++) {
        var e2 = tc[ti2];
        var stubS = { x: s2.x + (s2.nx || 0) * 10, y: s2.y + (s2.ny || 0) * 10 };
        var stubE = { x: e2.x + (e2.nx || 0) * 10, y: e2.y + (e2.ny || 0) * 10 };
        for (var cxI = 0; cxI < chanX.length; cxI++) {
          var cx = chanX[cxI];
          var rawX = [[s2.x, s2.y], [stubS.x, stubS.y], [cx, stubS.y], [cx, stubE.y], [stubE.x, stubE.y], [e2.x, e2.y]];
          var pX = simplify(rawX);
          var bX = pX.length - 2;
          if (bX > 3 || bX < 2) continue;
          var scX = bX * bendPen + pathLength(pX);
          if (scX < bestScore && legal(pX)) { bestScore = scX; bestPts = pX; bestPair = [s2, e2]; }
        }
        for (var cyI = 0; cyI < chanY.length; cyI++) {
          var cy = chanY[cyI];
          var rawY = [[s2.x, s2.y], [stubS.x, stubS.y], [stubS.x, cy], [stubE.x, cy], [stubE.x, stubE.y], [e2.x, e2.y]];
          var pY = simplify(rawY);
          var bY = pY.length - 2;
          if (bY > 3 || bY < 2) continue;
          var scY = bY * bendPen + pathLength(pY);
          if (scY < bestScore && legal(pY)) { bestScore = scY; bestPts = pY; bestPair = [s2, e2]; }
        }
      }
    }
    /* 外圈包络绕行兜底 */
    if (!bestPts) {
      var minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      var allB = obsBoxes.concat(allowCrossWires ? [] : drawn.map(function (s) {
        return [Math.min(s[0], s[2]) - 4, Math.min(s[1], s[3]) - 4, Math.max(s[0], s[2]) + 4, Math.max(s[1], s[3]) + 4];
      }));
      for (var bi = 0; bi < allB.length; bi++) {
        if (allB[bi][0] < minX) minX = allB[bi][0];
        if (allB[bi][2] > maxX) maxX = allB[bi][2];
        if (allB[bi][1] < minY) minY = allB[bi][1];
        if (allB[bi][3] > maxY) maxY = allB[bi][3];
      }
      if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 400; maxY = 400; }
      var oys = [minY - 32, maxY + 32, minY - 72, maxY + 72];
      var oxs = [minX - 32, maxX + 32, minX - 72, maxX + 72];
      var bestO = Infinity;
      for (var fi3 = 0; fi3 < Math.min(fc.length, 6); fi3++) {
        for (var ti3 = 0; ti3 < Math.min(tc.length, 6); ti3++) {
          var so = fc[fi3], eo = tc[ti3];
          var sSt = { x: so.x + (so.nx || 0) * 10, y: so.y + (so.ny || 0) * 10 };
          var eSt = { x: eo.x + (eo.nx || 0) * 10, y: eo.y + (eo.ny || 0) * 10 };
          for (var oi1 = 0; oi1 < oys.length; oi1++) {
            var oy1 = oys[oi1];
            var pO = simplify([[so.x, so.y], [sSt.x, sSt.y], [sSt.x, oy1], [eSt.x, oy1], [eSt.x, eSt.y], [eo.x, eo.y]]);
            var bO = pO.length - 2;
            var scO = bO * bendPen + pathLength(pO);
            if (scO < bestO && legal(pO)) { bestO = scO; bestPts = pO; bestPair = [so, eo]; }
          }
          for (var oxI1 = 0; oxI1 < oxs.length; oxI1++) {
            var ox1 = oxs[oxI1];
            var pO2 = simplify([[so.x, so.y], [sSt.x, sSt.y], [ox1, sSt.y], [ox1, eSt.y], [eSt.x, eSt.y], [eo.x, eo.y]]);
            var bO2 = pO2.length - 2;
            var scO2 = bO2 * bendPen + pathLength(pO2);
            if (scO2 < bestO && legal(pO2)) { bestO = scO2; bestPts = pO2; bestPair = [so, eo]; }
          }
        }
      }
    }
  }
  runSearch();
  /* 可选：仅放宽「不与其他线交叉」（绝不放宽卡片避障）的兜底，保证平移/拥挤时连线不消失也不穿卡 */
  if (!bestPts && o.allowWireCrossFallback) {
    allowCrossWires = true;
    runSearch();
  }
  if (!bestPts) return null;
  var sPts = simplify(bestPts);
  return {
    points: sPts,
    d: roundedPolylineD(sPts, rad),
    segments: sPts.slice(0, -1).map(function (p, i) { return [p[0], p[1], sPts[i + 1][0], sPts[i + 1][1]]; }),
    bends: Math.max(0, sPts.length - 2),
    fromPt: bestPair ? { x: bestPair[0].x, y: bestPair[0].y } : { x: sPts[0][0], y: sPts[0][1] },
    toPt: bestPair ? { x: bestPair[1].x, y: bestPair[1].y } : { x: sPts[sPts.length - 1][0], y: sPts[sPts.length - 1][1] },
  };
}
