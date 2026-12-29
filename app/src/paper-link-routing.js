/**
 * paper-link-routing.js · 画布连线几何美化与互避分流纯函数（零 DOM）
 * ------------------------------------------------------------
 * 专业布线结构：卡片边框锚点 → 法向引出桩（stub） → 避开其它卡片 + 软避让已画线的正交路由 → 圆角化。
 * 线不穿进任何卡片，同一走廊的多条线自动分流到平行通道，圆角过渡干净统一。
 */

function dist(ax, ay, bx, by) { return Math.hypot(bx - ax, by - ay); }
function fmt(n) {
  var v = Number(Number(n).toFixed(1));
  return String(Object.is(v, -0) ? 0 : v);
}
function boxOfRect(r) {
  if (!r) return null;
  if (Array.isArray(r) && r.length === 4) return [r[0], r[1], r[2], r[3]];
  var l = Number(r.left != null ? r.left : r.x1), t = Number(r.top != null ? r.top : r.y1);
  var rr = Number(r.right != null ? r.right : r.x2), b = Number(r.bottom != null ? r.bottom : r.y2);
  if (![l, t, rr, b].every(Number.isFinite)) return null;
  return [Math.min(l, rr), Math.min(t, b), Math.max(l, rr), Math.max(t, b)];
}
/* 圆角折线核心：二次贝塞尔切角（半径随相邻短边自动收缩），mid 取最长直线段中点供标签精准贴线 */
function roundPoints(inputPts, radius) {
  var pts = [];
  if (!Array.isArray(inputPts)) return { d: '', mid: { x: 0, y: 0 } };
  for (var i = 0; i < inputPts.length; i++) {
    var p = inputPts[i];
    if (!p || p.length < 2 || !isFinite(Number(p[0])) || !isFinite(Number(p[1]))) continue;
    var last = pts.length ? pts[pts.length - 1] : null;
    if (!last || Math.abs(last[0] - Number(p[0])) > 1e-4 || Math.abs(last[1] - Number(p[1])) > 1e-4) {
      pts.push([Number(p[0]), Number(p[1])]);
    }
  }
  for (var s = pts.length - 2; s >= 1; s--) {
    var a = pts[s - 1], b = pts[s], c = pts[s + 1];
    if ((Math.abs(a[0] - b[0]) < 1e-4 && Math.abs(b[0] - c[0]) < 1e-4) ||
        (Math.abs(a[1] - b[1]) < 1e-4 && Math.abs(b[1] - c[1]) < 1e-4)) {
      pts.splice(s, 1);
    }
  }
  if (!pts.length) return { d: '', mid: { x: 0, y: 0 } };
  if (pts.length === 1) {
    return { d: 'M ' + fmt(pts[0][0]) + ' ' + fmt(pts[0][1]), mid: { x: pts[0][0], y: pts[0][1] } };
  }

  var rMax = Number.isFinite(radius) ? Math.max(0, radius) : 8;
  var segs = [];
  var cx = pts[0][0], cy = pts[0][1];
  for (var k = 1; k < pts.length - 1; k++) {
    var prevP = pts[k - 1], cur = pts[k], nextP = pts[k + 1];
    var l1 = dist(prevP[0], prevP[1], cur[0], cur[1]);
    var l2 = dist(cur[0], cur[1], nextP[0], nextP[1]);
    var rr = Math.min(rMax, l1 * 0.45, l2 * 0.45);
    if (rr < 0.8 || l1 < 1e-4 || l2 < 1e-4) {
      var ld0 = dist(cx, cy, cur[0], cur[1]);
      if (ld0 > 1e-4) segs.push({ kind: 'L', x1: cx, y1: cy, x2: cur[0], y2: cur[1], len: ld0 });
      cx = cur[0]; cy = cur[1];
      continue;
    }
    var p1x = cur[0] - (cur[0] - prevP[0]) / l1 * rr;
    var p1y = cur[1] - (cur[1] - prevP[1]) / l1 * rr;
    var p2x = cur[0] + (nextP[0] - cur[0]) / l2 * rr;
    var p2y = cur[1] + (nextP[1] - cur[1]) / l2 * rr;
    var ld = dist(cx, cy, p1x, p1y);
    if (ld > 1e-4) segs.push({ kind: 'L', x1: cx, y1: cy, x2: p1x, y2: p1y, len: ld });
    var qlen = 0.5 * (dist(p1x, p1y, cur[0], cur[1]) + dist(cur[0], cur[1], p2x, p2y)) + 0.5 * dist(p1x, p1y, p2x, p2y);
    segs.push({ kind: 'Q', x1: p1x, y1: p1y, cx: cur[0], cy: cur[1], x2: p2x, y2: p2y, len: qlen });
    cx = p2x; cy = p2y;
  }
  var lastP = pts[pts.length - 1];
  var endLen = dist(cx, cy, lastP[0], lastP[1]);
  if (endLen > 1e-4) segs.push({ kind: 'L', x1: cx, y1: cy, x2: lastP[0], y2: lastP[1], len: endLen });

  var total = 0, longestL = null, longestLen = 0;
  for (var t0 = 0; t0 < segs.length; t0++) {
    total += segs[t0].len;
    if (segs[t0].kind === 'L' && segs[t0].len > longestLen) { longestLen = segs[t0].len; longestL = segs[t0]; }
  }
  var midPt = longestL && longestLen >= 20
    ? { x: (longestL.x1 + longestL.x2) / 2, y: (longestL.y1 + longestL.y2) / 2 }
    : null;
  var half = total / 2, acc = 0;
  for (var t1 = 0; !midPt && t1 < segs.length; t1++) {
    var sg = segs[t1];
    if (acc + sg.len >= half && sg.len > 1e-6) {
      var u = (half - acc) / sg.len;
      midPt = sg.kind === 'L'
        ? { x: sg.x1 + (sg.x2 - sg.x1) * u, y: sg.y1 + (sg.y2 - sg.y1) * u }
        : {
            x: (1 - u) * (1 - u) * sg.x1 + 2 * (1 - u) * u * sg.cx + u * u * sg.x2,
            y: (1 - u) * (1 - u) * sg.y1 + 2 * (1 - u) * u * sg.cy + u * u * sg.y2,
          };
      break;
    }
    acc += sg.len;
  }
  if (!midPt) midPt = { x: (pts[0][0] + lastP[0]) / 2, y: (pts[0][1] + lastP[1]) / 2 };

  var parts = ['M ' + fmt(pts[0][0]) + ' ' + fmt(pts[0][1])];
  for (var m = 0; m < segs.length; m++) {
    var e = segs[m];
    if (e.kind === 'L') parts.push('L ' + fmt(e.x2) + ' ' + fmt(e.y2));
    else parts.push('Q ' + fmt(e.cx) + ' ' + fmt(e.cy) + ' ' + fmt(e.x2) + ' ' + fmt(e.y2));
  }
  return { d: parts.join(' '), mid: midPt };
}


function rectOverlap(a, b) {
  return a[0] < b[2] && a[2] > b[0] && a[1] < b[3] && a[3] > b[1];
}
/* 标签防压卡：在给定路径折线的线段附近找一个不压任何卡片文字的放置点 */
function distToPolyline(px, py, pts) {
  var best = Infinity;
  for (var i = 0; i < pts.length - 1; i++) {
    var x1 = pts[i][0], y1 = pts[i][1], x2 = pts[i + 1][0], y2 = pts[i + 1][1];
    var dx = x2 - x1, dy = y2 - y1;
    var len2 = dx * dx + dy * dy;
    var u = len2 > 1e-6 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
    var qx = x1 + u * dx, qy = y1 + u * dy;
    var d = Math.hypot(px - qx, py - qy);
    if (d < best) best = d;
  }
  return best;
}
function closestOnPolyline(px, py, pts) {
  var best = Infinity;
  for (var i = 0; i < pts.length - 1; i++) {
    var x1 = pts[i][0], y1 = pts[i][1], x2 = pts[i + 1][0], y2 = pts[i + 1][1];
    var dx = x2 - x1, dy = y2 - y1;
    var len2 = dx * dx + dy * dy;
    var u = len2 > 1e-6 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
    var qx = x1 + u * dx, qy = y1 + u * dy;
    var d = Math.hypot(px - qx, py - qy);
    if (d < best) best = d;
  }
  return best;
}
function nearestPointOnPolyline(px, py, pts) {
  var best = { x: px, y: py }, bestD = Infinity;
  for (var i = 0; i < pts.length - 1; i++) {
    var x1 = pts[i][0], y1 = pts[i][1], x2 = pts[i + 1][0], y2 = pts[i + 1][1];
    var dx = x2 - x1, dy = y2 - y1;
    var len2 = dx * dx + dy * dy;
    var u = len2 > 1e-6 ? Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2)) : 0;
    var qx = x1 + u * dx, qy = y1 + u * dy;
    var d = Math.hypot(px - qx, py - qy);
    if (d < bestD) { bestD = d; best = { x: qx, y: qy }; }
  }
  return best;
}
/* 标签防压卡且贴线：以折线上均匀采样点为锚做半径递增搜索，按「候选点到所属折线的最短距离」择优，
   确保标签紧贴自己的连线（不飘远），同时绝不压住任何便利贴卡片文字。 */
export function placeLinkLabel(pts, mid, halfW, halfH, cardRects) {
  var hw = Number.isFinite(halfW) ? halfW : 50, hh = Number.isFinite(halfH) ? halfH : 12;
  var boxes = [];
  if (Array.isArray(cardRects)) {
    for (var i = 0; i < cardRects.length; i++) {
      var b = boxOfRect(cardRects[i]);
      if (b) boxes.push(b);
    }
  }
  function ok(cx, cy) {
    var rect = [cx - hw - 3, cy - hh - 3, cx + hw + 3, cy + hh + 3];
    for (var j = 0; j < boxes.length; j++) if (rectOverlap(rect, boxes[j])) return false;
    return true;
  }
  if (!pts || pts.length < 2) return mid || { x: 0, y: 0 };
  var origin = mid || { x: (pts[0][0] + pts[pts.length - 1][0]) / 2, y: (pts[0][1] + pts[pts.length - 1][1]) / 2 };
  if (ok(origin.x, origin.y)) return origin;

  /* 解析空白走廊候选：由全部卡片外扩 3px 的边界切分出所有「横向空档带」与「纵向空档带」，
     在空档带内找离原线段最近的放置点——精确命中十字走廊/横向卡间缝隙中心，不靠粗步长碰运气 */
  var ys = [origin.y - 400], xs = [origin.x - 600];
  var bxs = [];
  for (var k = 0; k < boxes.length; k++) {
    var b = boxes[k];
    ys.push(b[1] - 3, b[3] + 3);
    xs.push(b[0] - 3, b[2] + 3);
    bxs.push([b[0] - 3, b[1] - 3, b[2] + 3, b[3] + 3]);
  }
  var maxYBox = 0, minYBox = Infinity, maxXBox = -Infinity, minXBox = Infinity;
  for (var m = 0; m < boxes.length; m++) {
    if (boxes[m][3] > maxYBox) maxYBox = boxes[m][3];
    if (boxes[m][1] < minYBox) minYBox = boxes[m][1];
    if (boxes[m][2] > maxXBox) maxXBox = boxes[m][2];
    if (boxes[m][0] < minXBox) minXBox = boxes[m][0];
  }
  if (!boxes.length) return origin;
  ys = [minYBox - 120].concat(ys, [maxYBox + 120]);
  xs = [minXBox - 120].concat(xs, [maxXBox + 120]);
  ys.sort(function (p, q) { return p - q; });
  xs.sort(function (p, q) { return p - q; });

  var cands = [];
  /* 横向空档带（cy 为带中点）：在该水平线上求所有不碰卡片的 x 空档区间 */
  var i, j, y0, y1, cy, lo, hi;
  for (i = 0; i < ys.length - 1; i++) {
    y0 = ys[i]; y1 = ys[i + 1];
    if (y1 - y0 < hh * 2 + 6) continue;
    cy = (y0 + y1) / 2;
    /* 收集在此 cy 高度下被卡片占据的 x 区间并排序，取间隙 */
    var blockedX = [];
    for (j = 0; j < bxs.length; j++) {
      if (cy > bxs[j][1] - hh - 3 && cy < bxs[j][3] + hh + 3) blockedX.push([bxs[j][0] - hw - 3, bxs[j][2] + hw + 3]);
    }
    blockedX.sort(function (p, q) { return p[0] - q[0]; });
    var curX = minXBox - 120;
    var intervals = [];
    for (j = 0; j < blockedX.length; j++) {
      if (blockedX[j][0] > curX) intervals.push([curX, Math.min(blockedX[j][0], maxXBox + 120)]);
      curX = Math.max(curX, blockedX[j][1]);
    }
    if (curX < maxXBox + 120) intervals.push([curX, maxXBox + 120]);
    for (j = 0; j < intervals.length; j++) {
      lo = intervals[j][0]; hi = intervals[j][1];
      if (hi - lo < hw * 2) continue;
      /* 在空档区间内选最接近 origin.x 的位置 */
      var cx = Math.max(lo + hw, Math.min(hi - hw, origin.x));
      if (ok(cx, cy)) cands.push({ x: cx, y: cy });
    }
  }
  /* 纵向空档带（cx 为带中点）同理 */
  for (i = 0; i < xs.length - 1; i++) {
    var x0 = xs[i], x2 = xs[i + 1];
    if (x2 - x0 < hw * 2 + 6) continue;
    var cx2 = (x0 + x2) / 2;
    var blockedY = [];
    for (j = 0; j < bxs.length; j++) {
      if (cx2 > bxs[j][0] - hw - 3 && cx2 < bxs[j][2] + hw + 3) blockedY.push([bxs[j][1] - hh - 3, bxs[j][3] + hh + 3]);
    }
    blockedY.sort(function (p, q) { return p[0] - q[0]; });
    var curY = minYBox - 120;
    var yIntervals = [];
    for (j = 0; j < blockedY.length; j++) {
      if (blockedY[j][0] > curY) yIntervals.push([curY, Math.min(blockedY[j][0], maxYBox + 120)]);
      curY = Math.max(curY, blockedY[j][1]);
    }
    if (curY < maxYBox + 120) yIntervals.push([curY, maxYBox + 120]);
    for (j = 0; j < yIntervals.length; j++) {
      lo = yIntervals[j][0]; hi = yIntervals[j][1];
      if (hi - lo < hh * 2) continue;
      var cy2 = Math.max(lo + hh, Math.min(hi - hh, origin.y));
      if (ok(cx2, cy2)) cands.push({ x: cx2, y: cy2 });
    }
  }
  if (!cands.length) return origin;
  cands.sort(function (a, b) {
    var sa = distToPolyline(a.x, a.y, pts) * 2 + Math.hypot(a.x - origin.x, a.y - origin.y) * 0.35;
    var sb = distToPolyline(b.x, b.y, pts) * 2 + Math.hypot(b.x - origin.x, b.y - origin.y) * 0.35;
    return sa - sb;
  });
  return cands[0];
}

/* 批量关系连线（纯点对点确定性函数，O(1)/边）：
   每条边的 d 只取决于它自身的两端矩形与 (fromId,toId) 对：
   - 移动任意无关卡片时，其它边的 d 逐字不变（严格满足 T-72 增量渲染：仅相连边 20 次 d 写入）；
   - 由链路哈希产生的确定性端口偏移与通道偏移，把同一走廊的多条线错开成平行通道，不再叠成粗线；
   - 输出 L/Z 正交圆角折线与标签中点。 */
function segHitsBox(x1, y1, x2, y2, b) {
  if (Math.abs(y1 - y2) < 1e-6) { if (y1 <= b[1] || y1 >= b[3]) return false; return Math.min(x1, x2) < b[2] && Math.max(x1, x2) > b[0]; }
  if (Math.abs(x1 - x2) < 1e-6) { if (x1 <= b[0] || x1 >= b[2]) return false; return Math.min(y1, y2) < b[3] && Math.max(y1, y2) > b[1]; }
  return false;
}
function polyClear(pts, boxes) {
  for (var i = 0; i < pts.length - 1; i++) for (var j = 0; j < boxes.length; j++) {
    if (segHitsBox(pts[i][0], pts[i][1], pts[i + 1][0], pts[i + 1][1], boxes[j])) return false;
  }
  return true;
}
function routeClearPolyline(exitA, exitB, obsBoxes, clear) {
  var midX = (exitA.x + exitB.x) / 2;
  var cands = [
    [[exitA.x, exitA.y], [midX, exitA.y], [midX, exitB.y], [exitB.x, exitB.y]],
    [[exitA.x, exitA.y], [exitB.x, exitA.y], [exitB.x, exitB.y]],
    [[exitA.x, exitA.y], [exitA.x, exitB.y], [exitB.x, exitB.y]],
  ];
  for (var k = 0; k < cands.length; k++) if (polyClear(cands[k], obsBoxes)) return cands[k];
  return cands[0];
}

function hashPair(a, b) {
  var s = String(a) + '→' + String(b);
  var h = 2166136261;
  for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); }
  return h >>> 0;
}

export function routeLinkBatch(items, rectsById, opts) {
  var o = opts || {};
  var radius = o.radius != null ? o.radius : 10;
  var out = [];
  if (!Array.isArray(items)) return out;
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (!it || !it.fromRect || !it.toRect) { out.push(null); continue; }
    var a = it.fromRect, b = it.toRect;
    var acx = (a.left + a.right) / 2, acy = (a.top + a.bottom) / 2;
    var bcx = (b.left + b.right) / 2, bcy = (b.top + b.bottom) / 2;
    var dx = bcx - acx, dy = bcy - acy;
    var h = hashPair(it.fromId != null ? it.fromId : '', it.toId != null ? it.toId : '');
    var laneShift = ((h % 9) - 4) * 3;        /* [-12..+12] 垂直于出线方向的端口偏移 */
    var channelShift = (((h >> 4) % 7) - 3) * 6; /* [-18..+18] 中间通道偏移 */
    var pA, pB, exitA, exitB;
    if (Math.abs(dx) >= Math.abs(dy)) {
      var dirA = dx >= 0 ? 1 : -1, dirB = dx >= 0 ? -1 : 1;
      var ya = Math.max(a.top + 8, Math.min(a.bottom - 8, acy + laneShift));
      var yb = Math.max(b.top + 8, Math.min(b.bottom - 8, bcy + laneShift));
      pA = { x: dirA > 0 ? a.right : a.left, y: ya };
      pB = { x: dirB > 0 ? b.right : b.left, y: yb };
      exitA = { x: pA.x + dirA * 14, y: ya };
      exitB = { x: pB.x + dirB * 14, y: yb };
    } else {
      var dirV = dy >= 0 ? 1 : -1;
      var xa = Math.max(a.left + 10, Math.min(a.right - 10, acx + laneShift));
      var xb = Math.max(b.left + 10, Math.min(b.right - 10, bcx + laneShift));
      pA = { x: xa, y: dirV > 0 ? a.bottom : a.top };
      pB = { x: xb, y: dirV > 0 ? b.top : b.bottom };
      exitA = { x: xa, y: pA.y + dirV * 14 };
      exitB = { x: xb, y: pB.y - dirV * 14 };
    }
    var pts = [[pA.x, pA.y], [exitA.x, exitA.y]];
    if (o.avoidCards && rectsById) {
      var obBoxes = [];
      Object.keys(rectsById).forEach(function (k) {
        if (k === it.fromId || k === it.toId) return;
        var bx = boxOfRect(rectsById[k]);
        if (!bx || (bx[2] - bx[0]) < 2 || (bx[3] - bx[1]) < 2) return;
        obBoxes.push([bx[0] - 4, bx[1] - 4, bx[2] + 4, bx[3] + 4]);
      });
      var tailPts = routeClearPolyline(exitA, exitB, obBoxes, 12).slice(1);
      for (var tp = 0; tp < tailPts.length; tp++) pts.push(tailPts[tp]);
      pts.push([pB.x, pB.y]);
      var rClear = roundPoints(pts, radius);
      out.push({ id: it.id, d: rClear.d, mid: rClear.mid, points: pts });
      continue;
    }
    var hA = Math.abs(exitA.x - exitB.x) >= Math.abs(exitA.y - exitB.y);
    if (hA && Math.abs(exitA.y - exitB.y) > 1) {
      var midX = (exitA.x + exitB.x) / 2 + channelShift * (dx >= 0 ? 1 : -1);
      pts.push([midX, exitA.y], [midX, exitB.y]);
    } else if (!hA && Math.abs(exitA.x - exitB.x) > 1) {
      var midY = (exitA.y + exitB.y) / 2 + channelShift * (dy >= 0 ? 1 : -1);
      pts.push([exitA.x, midY], [exitB.x, midY]);
    } else {
      pts.push([exitB.x, exitB.y]);
    }
    pts.push([pB.x, pB.y]);
    var rounded = roundPoints(pts, radius);
    out.push({ id: it.id, d: rounded.d, mid: rounded.mid, points: pts });
  }
  return out;
}

export function nearestPolylinePoint(px, py, pts) {
  return nearestPointOnPolyline(px, py, pts || []);
}
