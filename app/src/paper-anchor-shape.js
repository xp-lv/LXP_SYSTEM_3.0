/**
 * paper-anchor-shape.js · 切片 7（D-65 / C-08 / M05）→ 切片 9 全连通（D-73 / DC9-5）
 * ------------------------------------------------------------
 * 纯几何模块（零 DOM / 零 Node）：精确并集分量 + 行芯 + 连接条 + 网格并集追踪，
 * 对「原始矩形 ∪ 连接条」求并集正交轮廓并输出圆角 SVG path d（多子路径 M…Z 拼在一条 path 里）。
 * 不修改入参 rects；所有坐标在原矩形包围盒内且在 [0,1] 页归一化空间。
 */

var QUANT = 1e5;
var MIN_SIZE = 1e-4;
var CORNER_RATIO = 0.18;
var EPS = 2e-4;

function clamp01(v) { return Math.max(0, Math.min(1, v)); }
function round5(v) { return Math.round(v * QUANT) / QUANT; }
function overlapLen(a1, a2, b1, b2) { return Math.min(a2, b2) - Math.max(a1, b1); }
function axisGap(a1, a2, b1, b2) { return Math.max(0, Math.max(a1, b1) - Math.min(a2, b2)); }

/* 输入清洗：只接受长度 4 的有限数字数组；顺序归一并钳到 [0,1]，过小丢弃 */
function cleanRect(raw) {
  if (!Array.isArray(raw) || raw.length !== 4) return null;
  var v = [];
  for (var i = 0; i < 4; i++) {
    var n = Number(raw[i]);
    if (!Number.isFinite(n)) return null;
    v.push(n);
  }
  var x1 = clamp01(Math.min(v[0], v[2]));
  var x2 = clamp01(Math.max(v[0], v[2]));
  var y1 = clamp01(Math.min(v[1], v[3]));
  var y2 = clamp01(Math.max(v[1], v[3]));
  if (x2 - x1 < MIN_SIZE || y2 - y1 < MIN_SIZE) return null;
  return [x1, y1, x2, y2];
}

function cleanRects(rects) {
  var out = [];
  if (!Array.isArray(rects)) return out;
  for (var i = 0; i < rects.length; i++) {
    var r = cleanRect(rects[i]);
    if (r) out.push(r);
  }
  return out;
}

function medianOf(values) {
  if (!values.length) return 0;
  var s = values.slice().sort(function (a, b) { return a - b; });
  var m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

/* DC9-5 第 2 条：桥接端点取每个矩形的真实边界（含微间隙块各自的外缘），不压成组包围盒，
   以免 reachRight 落到行芯外兄弟块的右缘、或组内微间隙漏桥；微间隙由 4a/4b 连接条直接弥合 */
function findExactComponents(rects) {
  var comps = [];
  for (var i = 0; i < rects.length; i++) {
    var r = rects[i];
    comps.push({ x1: r[0], y1: r[1], x2: r[2], y2: r[3] });
  }
  comps.sort(function (a, b) { return a.x1 - b.x1 || a.x2 - b.x2; });
  return comps;
}

/* DC9-5 第 3 条：[y1,y2] 量化 1e-5 按宽度加权选行芯；重叠 ≥ 较矮者一半的候选直接丢弃、不扩张已选行芯；
   返回按权重从大到小排列的行芯（区间保持各自众数区间） */
function buildRowCores(rects) {
  var byKey = new Map();
  for (var i = 0; i < rects.length; i++) {
    var r = rects[i];
    var y1 = round5(r[1]), y2 = round5(r[3]);
    var key = y1.toFixed(5) + ',' + y2.toFixed(5);
    var item = byKey.get(key);
    if (!item) { item = { y1: y1, y2: y2, weight: 0 }; byKey.set(key, item); }
    item.weight += (r[2] - r[0]);
  }
  var cands = Array.from(byKey.values());
  cands.sort(function (a, b) {
    return b.weight - a.weight || (b.y2 - b.y1) - (a.y2 - a.y1) || a.y1 - b.y1;
  });
  var cores = [];
  for (var c = 0; c < cands.length; c++) {
    var cand = cands[c];
    var ch = cand.y2 - cand.y1;
    var drop = false;
    for (var k = 0; k < cores.length; k++) {
      var core = cores[k];
      var kh = core.y2 - core.y1;
      var ov = overlapLen(cand.y1, cand.y2, core.y1, core.y2);
      if (ov >= 0.5 * Math.min(ch, kh) - 1e-9) { drop = true; break; }
    }
    if (!drop) cores.push({ y1: cand.y1, y2: cand.y2, weight: cand.weight });
  }
  return cores;
}

function compIntersectsCore(comp, core) {
  return overlapLen(comp.y1, comp.y2, core.y1, core.y2) > 1e-9;
}

function compGapY(c1, c2) {
  return axisGap(c1.y1, c1.y2, c2.y1, c2.y2);
}
function compGapX(c1, c2) {
  return axisGap(c1.x1, c1.x2, c2.x1, c2.x2);
}

function buildBridges(cleaned, bounds, o) {
  var heights = [];
  for (var i = 0; i < cleaned.length; i++) heights.push(cleaned[i][3] - cleaned[i][1]);
  var medH = medianOf(heights);
  if (!(medH > 0)) medH = 0.02;
  o = o || {};
  var maxGapRatio = Number(o.maxGapRatio);
  if (!Number.isFinite(maxGapRatio) || maxGapRatio < 0) maxGapRatio = 6;
  var minNeckRatio = Number(o.minNeckRatio);
  if (!Number.isFinite(minNeckRatio) || minNeckRatio < 0) minNeckRatio = 0.25;
  var maxGap = maxGapRatio * medH;
  var tmin = minNeckRatio * medH;

  var comps = findExactComponents(cleaned);
  var allCores = buildRowCores(cleaned);
  var bridges = [];
  if (!allCores.length) return bridges;

  for (var k0 = 0; k0 < allCores.length; k0++) {
    allCores[k0].comps = [];
    allCores[k0].ownComps = [];
    allCores[k0].floating = [];
  }

  /* 每个分量只归一个行芯：按行芯权重从大到小取第一个相交的；都不相交的归纵向间隙最小者作悬空块 */
  for (var m0 = 0; m0 < comps.length; m0++) {
    var comp = comps[m0];
    var owner = null;
    for (var r0 = 0; r0 < allCores.length; r0++) {
      if (compIntersectsCore(comp, allCores[r0])) { owner = allCores[r0]; break; }
    }
    if (owner) {
      owner.comps.push(comp);
      owner.ownComps.push(comp);
    } else {
      var bestCore = null, bestDist = Infinity;
      for (var r1 = 0; r1 < allCores.length; r1++) {
        var cCore = allCores[r1];
        var vd = axisGap(comp.y1, comp.y2, cCore.y1, cCore.y2);
        if (vd < bestDist - 1e-12) { bestDist = vd; bestCore = cCore; }
      }
      if (bestCore) {
        bestCore.comps.push(comp);
        bestCore.floating.push(comp);
      }
    }
  }

  /* 没有任何分量的行芯丢弃；其余保持非空 */
  var cores = allCores.filter(function (c) { return c.comps.length > 0; });
  if (!cores.length) return bridges;

  function addRect(x1, y1, x2, y2) {
    var loX = Math.max(bounds[0], Math.min(x1, x2));
    var hiX = Math.min(bounds[2], Math.max(x1, x2));
    var loY = Math.max(bounds[1], Math.min(y1, y2));
    var hiY = Math.min(bounds[3], Math.max(y1, y2));
    loX = round5(loX); hiX = round5(hiX);
    loY = round5(loY); hiY = round5(hiY);
    if (hiX - loX > 1e-7 && hiY - loY > 1e-7) bridges.push([loX, loY, hiX, hiY]);
  }

  /* 两分量间竖条：x 取重叠区（窄于 tmin 时以重叠中心加宽），y 覆盖间隙并两端各多 ε */
  function addVerticalStrip(a, b) {
    var ox1 = Math.max(a.x1, b.x1), ox2 = Math.min(a.x2, b.x2);
    if (ox2 <= ox1) return false;
    var cx = (ox1 + ox2) / 2;
    var half = Math.max(ox2 - ox1, tmin) / 2;
    var sx1 = cx - half, sx2 = cx + half;
    var sy1, sy2;
    if (a.y2 <= b.y1) { sy1 = a.y2 - EPS; sy2 = b.y1 + EPS; }
    else if (b.y2 <= a.y1) { sy1 = b.y2 - EPS; sy2 = a.y1 + EPS; }
    else { sy1 = Math.min(a.y1, b.y1); sy2 = Math.max(a.y2, b.y2); }
    addRect(sx1, sy1, sx2, sy2);
    return true;
  }

  /* 无 x 重叠时的 L 形条：横臂从 a（悬空块）靠 b 一侧边缘画到 b 的 x 中线，竖臂在 b 的 x 中线从 a 纵中线到 b 纵中线，臂厚 0.5×较矮者高度 */
  function addLBridge(a, b) {
    var ah = a.y2 - a.y1, bh = b.y2 - b.y1;
    var arm = 0.5 * Math.min(ah, bh);
    if (!(arm > 0)) arm = MIN_SIZE;
    var ay = (a.y1 + a.y2) / 2;
    var by = (b.y1 + b.y2) / 2;
    var bx = (b.x1 + b.x2) / 2;
    var dir = bx >= (a.x1 + a.x2) / 2 ? 1 : -1;
    var edgeA = dir > 0 ? a.x2 : a.x1;
    var sx1 = edgeA - dir * EPS;
    var sx2 = bx + dir * EPS;
    addRect(Math.min(sx1, sx2), ay - arm / 2, Math.max(sx1, sx2), ay + arm / 2);
    addRect(bx - arm / 2, Math.min(ay, by) - EPS, bx + arm / 2, Math.max(ay, by) + EPS);
    return true;
  }

  /* 4a：同一行芯内与行芯相交的自有分量按 x 排序，间隙 ≤ maxGap 补横条（用目前最右缘 reachRight，高度取行芯自身区间） */
  for (var ci = 0; ci < cores.length; ci++) {
    var core = cores[ci];
    var list = core.ownComps.slice();
    list.sort(function (a, b) { return a.x1 - b.x1 || a.x2 - b.x2; });
    var reachRight = null;
    for (var k = 0; k < list.length; k++) {
      var c = list[k];
      if (reachRight === null) { reachRight = c.x2; continue; }
      var xGap = c.x1 - reachRight;
      if (xGap > 1e-9 && xGap <= maxGap + 1e-9) {
        addRect(reachRight - EPS, core.y1, c.x1 + EPS, core.y2);
      }
      if (c.x2 > reachRight) reachRight = c.x2;
    }
  }

  /* 4b：悬空块（不与任何行芯相交的分量）在所属行芯里找 x 重叠最大的分量补竖条，否则补 L 形条 */
  for (var di = 0; di < cores.length; di++) {
    var fCore = cores[di];
    for (var fi = 0; fi < fCore.floating.length; fi++) {
      var d = fCore.floating[fi];
      var pool = fCore.ownComps.length ? fCore.ownComps : fCore.comps;
      var bestComp = null, bestOv = -1, bestScore = Infinity;
      for (var p = 0; p < pool.length; p++) {
        var cand = pool[p];
        if (cand === d) continue;
        var xOv = overlapLen(d.x1, d.x2, cand.x1, cand.x2);
        var gx = compGapX(d, cand), gy = compGapY(d, cand);
        var score = Math.max(gx, gy);
        if (xOv > bestOv + 1e-12 || (Math.abs(xOv - bestOv) <= 1e-12 && score < bestScore)) {
          bestOv = xOv; bestComp = cand; bestScore = score;
        }
      }
      if (!bestComp) continue;
      if (Math.max(compGapX(d, bestComp), compGapY(d, bestComp)) > maxGap + 1e-9) continue;
      if (bestOv > 0) addVerticalStrip(d, bestComp);
      else addLBridge(d, bestComp);
    }
  }

  /* 4c：相邻两个有分量的行芯（按 y 排序相邻）之间补竖条或 L 形条 */
  var yCores = cores.slice().sort(function (a, b) { return a.y1 - b.y1 || a.y2 - b.y2; });
  for (var i = 0; i + 1 < yCores.length; i++) {
    var poolA = yCores[i].comps;
    var poolB = yCores[i + 1].comps;
    if (!poolA.length || !poolB.length) continue;
    var bestX = null, bestXGap = Infinity;
    var bestAny = null, bestAnyScore = Infinity;
    for (var a = 0; a < poolA.length; a++) {
      for (var b = 0; b < poolB.length; b++) {
        var ca = poolA[a], cb = poolB[b];
        if (ca === cb) continue;
        var xo = overlapLen(ca.x1, ca.x2, cb.x1, cb.x2);
        var gx = compGapX(ca, cb), gy = compGapY(ca, cb);
        if (xo > 0 && gy < bestXGap - 1e-12) { bestXGap = gy; bestX = [ca, cb]; }
        var sc = Math.max(gx, gy);
        if (sc < bestAnyScore - 1e-12) { bestAnyScore = sc; bestAny = [ca, cb]; }
      }
    }
    if (bestX) {
      if (bestXGap <= maxGap + 1e-9) addVerticalStrip(bestX[0], bestX[1]);
    } else if (bestAny) {
      if (bestAnyScore <= maxGap + 1e-9) addLBridge(bestAny[0], bestAny[1]);
    }
  }

  /* MST-F3: when opts.maxGapRatio not explicitly given, connect remaining exact-union components via MST bridges */
  var explicitMaxGap = o.maxGapRatio !== undefined && o.maxGapRatio !== null && Number.isFinite(Number(o.maxGapRatio)) && Number(o.maxGapRatio) >= 0;
  if (!explicitMaxGap) {
    var allInit = cleaned.concat(bridges);
    var items = allInit.map(function(r){ return { x1: r[0], y1: r[1], x2: r[2], y2: r[3] }; });
    var parents = items.map(function(_, i) { return i; });
    function findRoot(i) { while (parents[i] !== i) { parents[i] = parents[parents[i]]; i = parents[i]; } return i; }
    for (var ci = 0; ci < items.length; ci++) {
      for (var cj = ci + 1; cj < items.length; cj++) {
        var ra = items[ci], rb = items[cj];
        if (ra.x2 >= rb.x1 - 1e-7 && rb.x2 >= ra.x1 - 1e-7 && ra.y2 >= rb.y1 - 1e-7 && rb.y2 >= ra.y1 - 1e-7) parents[findRoot(ci)] = findRoot(cj);
      }
    }
    var rootMap = new Map(), groups = [];
    for (var ck = 0; ck < items.length; ck++) {
      var rt = findRoot(ck);
      if (!rootMap.has(rt)) { var g = { rects: [] }; rootMap.set(rt, g); groups.push(g); }
      rootMap.get(rt).rects.push(items[ck]);
    }
    function compDist(A, B) {
      var bestD = Infinity, bestPair = null, bestGx = Infinity, bestGy = Infinity;
      for (var i = 0; i < A.rects.length; i++) for (var j = 0; j < B.rects.length; j++) {
        var x = A.rects[i], y = B.rects[j];
        var gx = axisGap(x.x1, x.x2, y.x1, y.x2), gy = axisGap(x.y1, x.y2, x.y1 === x.y1 ? y.y1 : 0, 0);
        gy = axisGap(x.y1, x.y2, y.y1, y.y2);
        var d = Math.max(gx, gy) * 10 + gx + gy;
        if (d < bestD - 1e-12) { bestD = d; bestPair = [x, y]; bestGx = gx; bestGy = gy; }
      }
      return { d: bestD, pair: bestPair };
    }
    function drawDoglegPair(a, b) {
      var yOv = overlapLen(a.y1, a.y2, b.y1, b.y2), gy = compGapY(a, b);
      if (yOv > 0 || gy <= 0.002) {
        var leftR = (a.x1 + a.x2) / 2 <= (b.x1 + b.x2) / 2 ? a : b;
        var rightR = leftR === a ? b : a;
        var hy1, hy2;
        if (yOv > 0) { hy1 = Math.max(a.y1, b.y1); hy2 = Math.min(a.y2, b.y2); }
        else { var midY = (Math.max(a.y1, b.y1) + Math.min(a.y2, b.y2)) / 2; hy1 = midY - tmin / 2; hy2 = midY + tmin / 2; }
        addRect(leftR.x2 - EPS, hy1, rightR.x1 + EPS, hy2);
        return;
      }
      var xOv = overlapLen(a.x1, a.x2, b.x1, b.x2);
      if (compGapX(a, b) <= 0.002 && xOv > 0) { addVerticalStrip(a, b); return; }
      var leftD = (a.x1 + a.x2) / 2 <= (b.x1 + b.x2) / 2 ? a : b;
      var rightD = leftD === a ? b : a;
      var bx = (leftD.x2 + rightD.x1) / 2;
      var ay = (leftD.y1 + leftD.y2) / 2, by = (rightD.y1 + rightD.y2) / 2;
      var arm = Math.max(tmin, 0.5 * Math.min(a.y2 - a.y1, b.y2 - b.y1));
      addRect(leftD.x2 - EPS, ay - arm / 2, bx + EPS, ay + arm / 2);
      addRect(bx - arm / 2, Math.min(ay, by) - EPS, bx + arm / 2, Math.max(ay, by) + EPS);
      addRect(bx - EPS, by - arm / 2, rightD.x1 + EPS, by + arm / 2);
    }
    if (groups.length > 1) {
      var inTree = groups.map(function() { return false; });
      var bestEdge = groups.map(function() { return { d: Infinity, pair: null }; });
      inTree[0] = true;
      // proper Prim initialization from tree node 0
      for (var v = 0; v < groups.length; v++) if (v !== 0) bestEdge[v] = compDist(groups[0], groups[v]);
      for (var step = 1; step < groups.length; step++) {
        var pick = -1, bestD = Infinity;
        for (var u = 0; u < groups.length; u++) if (!inTree[u] && bestEdge[u].d < bestD) { bestD = bestEdge[u].d; pick = u; }
        if (pick < 0) break;
        inTree[pick] = true;
        if (bestEdge[pick].pair) drawDoglegPair(bestEdge[pick].pair[0], bestEdge[pick].pair[1]);
        for (var w = 0; w < groups.length; w++) if (!inTree[w]) {
          var ed = compDist(groups[pick], groups[w]);
          if (ed.d < bestEdge[w].d - 1e-12) bestEdge[w] = ed;
        }
      }
    }
  }

  return bridges;
}

function pruneCollinear(pts) {
  if (!pts || pts.length < 3) return pts ? pts.slice() : [];
  var dedup = [];
  for (var i = 0; i < pts.length; i++) {
    var p = pts[i];
    var prev = dedup.length ? dedup[dedup.length - 1] : null;
    if (!prev || p[0] !== prev[0] || p[1] !== prev[1]) dedup.push([p[0], p[1]]);
  }
  if (dedup.length > 1) {
    var f0 = dedup[0], l0 = dedup[dedup.length - 1];
    if (f0[0] === l0[0] && f0[1] === l0[1]) dedup.pop();
  }
  var out = [];
  function isStraight(a, b, c) {
    var d1x = b[0] - a[0], d1y = b[1] - a[1];
    var d2x = c[0] - b[0], d2y = c[1] - b[1];
    var cross = d1x * d2y - d1y * d2x;
    var dot = d1x * d2x + d1y * d2y;
    return cross === 0 && dot > 0;
  }
  for (var j = 0; j < dedup.length; j++) {
    out.push(dedup[j]);
    while (out.length >= 3 && isStraight(out[out.length - 3], out[out.length - 2], out[out.length - 1])) {
      out.splice(out.length - 2, 1);
    }
  }
  var guard = 0;
  while (out.length >= 3 && guard < dedup.length + 4) {
    guard++;
    var n = out.length;
    if (isStraight(out[n - 2], out[n - 1], out[0])) { out.splice(n - 1, 1); continue; }
    if (isStraight(out[n - 1], out[0], out[1])) { out.splice(0, 1); continue; }
    break;
  }
  return out;
}

function edgeDirection(e) {
  var dx = e.x2 - e.x1, dy = e.y2 - e.y1;
  if (dx > 0) return 0;   /* right */
  if (dy > 0) return 1;   /* down */
  if (dx < 0) return 2;   /* left */
  return 3;               /* up */
}

function pickNextEdge(edges, adj, curEdge, startX, startY) {
  if (curEdge.x2 === startX && curEdge.y2 === startY) return null;
  var key = curEdge.x2 + ',' + curEdge.y2;
  var cands = adj.get(key) || [];
  var curDir = edgeDirection(curEdge);
  var pref = [curDir, (curDir + 1) % 4, (curDir + 3) % 4, (curDir + 2) % 4];
  for (var p = 0; p < pref.length; p++) {
    for (var i = 0; i < cands.length; i++) {
      var ce = edges[cands[i]];
      if (!ce || ce.used) continue;
      if (edgeDirection(ce) === pref[p]) return ce;
    }
  }
  return null;
}

/* 环有向面积（屏幕坐标顺时针为正）：只保留外轮廓，剔除桥接产生的内部空洞小环，保证实心色带 */
function loopArea(loop) {
  var s = 0;
  for (var i = 0; i < loop.length; i++) {
    var a = loop[i], b = loop[(i + 1) % loop.length];
    s += a[0] * b[1] - b[0] * a[1];
  }
  return s / 2;
}

function traceLoops(edges, adj, xs, ys) {
  var loops = [];
  for (var ei = 0; ei < edges.length; ei++) {
    if (edges[ei].used) continue;
    var startX = edges[ei].x1, startY = edges[ei].y1;
    var cur = edges[ei];
    var gridPts = [];
    while (cur && !cur.used) {
      cur.used = true;
      gridPts.push([cur.x1, cur.y1]);
      cur = pickNextEdge(edges, adj, cur, startX, startY);
    }
    if (gridPts.length < 3) continue;
    var pruned = pruneCollinear(gridPts);
    if (pruned.length < 3) continue;
    var corners = [];
    for (var k = 0; k < pruned.length; k++) {
      var gx = pruned[k][0], gy = pruned[k][1];
      if (gx < 0 || gx >= xs.length || gy < 0 || gy >= ys.length) continue;
      corners.push([xs[gx], ys[gy]]);
    }
    if (corners.length >= 3) loops.push(corners);
  }
  return loops;
}

function buildRoundedPath(corners, ratio, bounds) {
  var n = corners.length;
  if (n < 3) return '';
  var pts = [];
  for (var i = 0; i < n; i++) {
    var p = corners[i];
    var a = corners[(i - 1 + n) % n];
    var b = corners[(i + 1) % n];
    var ax = a[0] - p[0], ay = a[1] - p[1];
    var bx = b[0] - p[0], by = b[1] - p[1];
    var lenA = Math.hypot(ax, ay);
    var lenB = Math.hypot(bx, by);
    if (!(lenA > 0) || !(lenB > 0)) {
      pts.push({ entry: p, corner: p, exit: p });
      continue;
    }
    var r = Math.min(lenA, lenB) * ratio;
    if (!(r > 0)) r = 0;
    var ux = ax / lenA, uy = ay / lenA;
    var vx = bx / lenB, vy = by / lenB;
    pts.push({
      entry: [p[0] + ux * r, p[1] + uy * r],
      corner: p,
      exit: [p[0] + vx * r, p[1] + vy * r],
    });
  }
  function fx(v) {
    var num = Number(clamp01(v).toFixed(5));
    if (bounds && num < bounds[0]) num = bounds[0];
    if (bounds && num > bounds[2]) num = Math.min(bounds[2], num);
    if (Object.is(num, -0)) num = 0;
    return String(num);
  }
  function fy(v) {
    var num = Number(clamp01(v).toFixed(5));
    if (bounds && num < bounds[1]) num = bounds[1];
    if (bounds && num > bounds[3]) num = Math.min(bounds[3], num);
    if (Object.is(num, -0)) num = 0;
    return String(num);
  }
  var parts = ['M ' + fx(pts[0].entry[0]) + ' ' + fy(pts[0].entry[1])];
  for (var k = 0; k < n; k++) {
    if (k > 0) parts.push('L ' + fx(pts[k].entry[0]) + ' ' + fy(pts[k].entry[1]));
    parts.push('Q ' + fx(pts[k].corner[0]) + ' ' + fy(pts[k].corner[1]) +
      ' ' + fx(pts[k].exit[0]) + ' ' + fy(pts[k].exit[1]));
  }
  parts.push('Z');
  return parts.join(' ');
}

export function buildAnchorOutlinePath(rects, opts) {
  try {
    var cleaned = cleanRects(rects);
    if (!cleaned.length) return '';
    var o = opts && typeof opts === 'object' ? opts : {};
    var ratio = Number(o.cornerRatio);
    if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 0.5) ratio = CORNER_RATIO;

    var bounds = computeAnchorBounds(cleaned);
    if (!bounds) return '';
    var bridges = buildBridges(cleaned, bounds, o);
    var all = cleaned.concat(bridges);

    var xsSet = new Set();
    var ysSet = new Set();
    var qrects = [];
    for (var i = 0; i < all.length; i++) {
      var m = all[i];
      var x1 = round5(Math.max(bounds[0], m[0]));
      var y1 = round5(Math.max(bounds[1], m[1]));
      var x2 = round5(Math.min(bounds[2], m[2]));
      var y2 = round5(Math.min(bounds[3], m[3]));
      if (x2 - x1 < 1e-9 || y2 - y1 < 1e-9) continue;
      qrects.push([x1, y1, x2, y2]);
      xsSet.add(x1); xsSet.add(x2);
      ysSet.add(y1); ysSet.add(y2);
    }
    if (!qrects.length) return '';
    var xs = Array.from(xsSet).sort(function (a, b) { return a - b; });
    var ys = Array.from(ysSet).sort(function (a, b) { return a - b; });
    var xIdx = new Map();
    var yIdx = new Map();
    for (var xi = 0; xi < xs.length; xi++) xIdx.set(xs[xi], xi);
    for (var yi = 0; yi < ys.length; yi++) yIdx.set(ys[yi], yi);
    var nx = xs.length, ny = ys.length;
    if (nx < 2 || ny < 2) return '';
    /* 一维 Uint8Array 网格 + 活跃格索引：只扫描被矩形覆盖的格子，不随空网格面积膨胀 */
    var stride = ny - 1;
    var grid = new Uint8Array((nx - 1) * stride);
    var active = [];
    for (var q = 0; q < qrects.length; q++) {
      var r = qrects[q];
      var ix1 = xIdx.get(r[0]), ix2 = xIdx.get(r[2]);
      var iy1 = yIdx.get(r[1]), iy2 = yIdx.get(r[3]);
      if (ix1 == null || ix2 == null || iy1 == null || iy2 == null) continue;
      for (var gx = ix1; gx < ix2; gx++) {
        var base = gx * stride;
        for (var gy = iy1; gy < iy2; gy++) {
          var gi = base + gy;
          if (!grid[gi]) { grid[gi] = 1; active.push(gi); }
        }
      }
    }
    var edges = [];
    function addEdge(x1, y1, x2, y2) {
      if (x1 === x2 && y1 === y2) return;
      edges.push({ x1: x1, y1: y1, x2: x2, y2: y2, used: false });
    }
    for (var a = 0; a < active.length; a++) {
      var gi = active[a];
      var ix = (gi / stride) | 0, iy = gi - ix * stride;
      if (iy === 0 || !grid[gi - 1]) addEdge(ix, iy, ix + 1, iy);
      if (ix === nx - 2 || !grid[gi + stride]) addEdge(ix + 1, iy, ix + 1, iy + 1);
      if (iy === ny - 2 || !grid[gi + 1]) addEdge(ix + 1, iy + 1, ix, iy + 1);
      if (ix === 0 || !grid[gi - stride]) addEdge(ix, iy + 1, ix, iy);
    }
    if (!edges.length) return '';
    var adj = new Map();
    for (var e = 0; e < edges.length; e++) {
      var key = edges[e].x1 + ',' + edges[e].y1;
      var arr = adj.get(key);
      if (!arr) { arr = []; adj.set(key, arr); }
      arr.push(e);
    }
    var loops = traceLoops(edges, adj, xs, ys).filter(function (loop) { return loopArea(loop) > 0; });
    var parts = [];
    for (var li = 0; li < loops.length; li++) {
      var d = buildRoundedPath(loops[li], ratio, bounds);
      if (d) parts.push(d);
    }
    return parts.join(' ');
  } catch (_) {
    return '';
  }
}

export function computeAnchorBounds(rects) {
  try {
    var cleaned = cleanRects(rects);
    if (!cleaned.length) return null;
    var x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
    for (var i = 0; i < cleaned.length; i++) {
      var r = cleaned[i];
      if (r[0] < x1) x1 = r[0];
      if (r[1] < y1) y1 = r[1];
      if (r[2] > x2) x2 = r[2];
      if (r[3] > y2) y2 = r[3];
    }
    if (![x1, y1, x2, y2].every(Number.isFinite) || !(x2 > x1) || !(y2 > y1)) return null;
    return [x1, y1, x2, y2];
  } catch (_) {
    return null;
  }
}
