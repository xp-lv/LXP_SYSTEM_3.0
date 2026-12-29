/**
 * paper-metro-wires.js · 方案 A「地铁并行走廊」纯几何路由器（零 DOM、零存储、零网络）
 * ----------------------------------------------------------------------------
 * 两准则 + 跨线桥：
 *  ① 硬约束：绝不进入任何卡片内部（内缩 1.5px 作为硬禁区），端点动态选在边框上且沿外法线引桩进出；
 *  ② 软偏好：走廊中线网格轨道 + 多源多目标单次 A*，路径长度与拐角少优先、非端点卡片周围留 ~8px 净空
 *     （窄巷可适度贴近但不穿卡）、已画线交叉给中等惩罚（避免为躲交叉绕大外圈）；
 *  ③ 跨线处理：正交折线拐角做圆角（Q），少量必要交叉处插入半圆「跳线小桥」（A，只在夹角足够大
 *     的真实交叉处起拱，近平行不冒泡），输出 SVG path d 与同源采样点 dense 供标签与审计。
 *
 * 对外仅导出两个函数（均由 paper-library.js 调用）：
 *  - planMetroBatch(requests, cardBoxesWorld, opts)   关系线批量世界坐标布线 -> Map(id -> { id, points, d, dense, mid, fromPt, toPt, bends })
 *  - routeMetroBallLinks(itemsScreen, cardBoxesWorld, viewMap, opts)
 *      itemsScreen: [{ noteId, ballBox:[x0,y0,x1,y1] (body 局部 px), cardBox:[x0,y0,x1,y1] (body 局部 px), color }]
 *      cardBoxesWorld: 卡片世界坐标矩形数组（用于静态网格缓存，PDF 滚动与画布平移时网格完全复用）
 *      viewMap: { originX, originY, zoom } 将世界坐标映射到 body 局部 px：bodyX = wx*zoom + originX
 *      返回 [{ noteId, d, fromPt, toPt, dense, points, bends }]（d 与坐标均在 body 局部 px，半径为屏幕 px）
 */

import { routeOneWireFast } from './paper-wire-planner.js';

function normBox(b) {
  var x1 = Math.min(b[0], b[2]), x2 = Math.max(b[0], b[2]);
  var y1 = Math.min(b[1], b[3]), y2 = Math.max(b[1], b[3]);
  return [x1, y1, x2, y2];
}
function insetBox(b, ins) {
  b = normBox(b);
  return [b[0] + ins, b[1] + ins, b[2] - ins, b[3] - ins];
}
function expandBox(b, pad) {
  b = normBox(b);
  return [b[0] - pad, b[1] - pad, b[2] + pad, b[3] + pad];
}
function boxObj(b) {
  b = normBox(b);
  return { left: b[0], top: b[1], right: b[2], bottom: b[3] };
}

/* Liang-Barsky：线段是否进入矩形内部（贴边不算进入）；零分配版，b 允许未归一化 */
function segEntersRect(x1, y1, x2, y2, b, eps) {
  var e = typeof eps === 'number' ? eps : 0.06;
  var bx0 = b[0], by0 = b[1], bx1 = b[2], by1 = b[3];
  if (bx0 > bx1) { var bt = bx0; bx0 = bx1; bx1 = bt; }
  if (by0 > by1) { var bt2 = by0; by0 = by1; by1 = bt2; }
  bx0 += e; by0 += e; bx1 -= e; by1 -= e;
  if (bx1 <= bx0 || by1 <= by0) return false;
  /* 快速包围盒排除：线段整体在收缩后矩形某一侧外时必不相交（与原 Liang-Barsky 同判定） */
  if ((x1 < bx0 && x2 < bx0) || (x1 > bx1 && x2 > bx1) ||
      (y1 < by0 && y2 < by0) || (y1 > by1 && y2 > by1)) return false;
  var dx = x2 - x1, dy = y2 - y1, t0 = 0, t1 = 1, r;
  if (dx !== 0) {
    var r1 = (bx0 - x1) / dx, r2 = (bx1 - x1) / dx;
    if (r1 > r2) { r = r1; r1 = r2; r2 = r; }
    if (r2 < t0 || r1 > t1) return false;
    if (r1 > t0) t0 = r1;
    if (r2 < t1) t1 = r2;
  } else if (x1 < bx0 || x1 > bx1) return false;
  if (dy !== 0) {
    var s1 = (by0 - y1) / dy, s2 = (by1 - y1) / dy;
    if (s1 > s2) { var s = s1; s1 = s2; s2 = s; }
    if (s2 < t0 || s1 > t1) return false;
    if (s1 > t0) t0 = s1;
    if (s2 < t1) t1 = s2;
  } else if (y1 < by0 || y1 > by1) return false;
  return t0 <= t1;
}
/* 热路径零分配版：b 必须已归一化为 [x1,y1,x2,y2] */
function segEntersNorm(x1, y1, x2, y2, b) {
  var bx0 = b[0] + 0.06, by0 = b[1] + 0.06, bx1 = b[2] - 0.06, by1 = b[3] - 0.06;
  var dx = x2 - x1, dy = y2 - y1, t0 = 0, t1 = 1;
  if (dx !== 0) {
    var r1 = (bx0 - x1) / dx, r2 = (bx1 - x1) / dx;
    if (r1 > r2) { var tr = r1; r1 = r2; r2 = tr; }
    if (r2 < t0 || r1 > t1) return false;
    if (r1 > t0) t0 = r1;
    if (r2 < t1) t1 = r2;
  } else if (x1 <= bx0 || x1 >= bx1) return false;
  if (dy !== 0) {
    var s1 = (by0 - y1) / dy, s2 = (by1 - y1) / dy;
    if (s1 > s2) { var ts = s1; s1 = s2; s2 = ts; }
    if (s2 < t0 || s1 > t1) return false;
    if (s1 > t0) t0 = s1;
    if (s2 < t1) t1 = s2;
  } else if (y1 <= by0 || y1 >= by1) return false;
  return t0 <= t1;
}
/* 热路径零分配版（eps=0，与 segEntersRect(..., 0) 同判定）：b 必须已归一化 */
function segEntersNorm0(x1, y1, x2, y2, b) {
  var bx0 = b[0], by0 = b[1], bx1 = b[2], by1 = b[3];
  if (bx1 <= bx0 || by1 <= by0) return false;
  if ((x1 < bx0 && x2 < bx0) || (x1 > bx1 && x2 > bx1) ||
      (y1 < by0 && y2 < by0) || (y1 > by1 && y2 > by1)) return false;
  var dx = x2 - x1, dy = y2 - y1, t0 = 0, t1 = 1;
  if (dx !== 0) {
    var r1 = (bx0 - x1) / dx, r2 = (bx1 - x1) / dx;
    if (r1 > r2) { var tr = r1; r1 = r2; r2 = tr; }
    if (r2 < t0 || r1 > t1) return false;
    if (r1 > t0) t0 = r1;
    if (r2 < t1) t1 = r2;
  } else if (x1 < bx0 || x1 > bx1) return false;
  if (dy !== 0) {
    var s1 = (by0 - y1) / dy, s2 = (by1 - y1) / dy;
    if (s1 > s2) { var ts = s1; s1 = s2; s2 = ts; }
    if (s2 < t0 || s1 > t1) return false;
    if (s1 > t0) t0 = s1;
    if (s2 < t1) t1 = s2;
  } else if (y1 < by0 || y1 > by1) return false;
  return t0 <= t1;
}
function segStrictIntersect(ax, ay, bx, by, cx, cy, dx, dy) {
  var d1 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
  var d2 = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax);
  var d3 = (dx - cx) * (ay - cy) - (dy - cy) * (ax - cx);
  var d4 = (dx - cx) * (by - cy) - (dy - cy) * (bx - cx);
  return ((d1 > 1e-6 && d2 < -1e-6) || (d1 < -1e-6 && d2 > 1e-6)) &&
         ((d3 > 1e-6 && d4 < -1e-6) || (d3 < -1e-6 && d4 > 1e-6));
}
function segIntersectParam(ax, ay, bx, by, cx, cy, dx, dy) {
  var rx = bx - ax, ry = by - ay, sx = dx - cx, sy = dy - cy;
  var den = rx * sy - ry * sx;
  if (Math.abs(den) < 1e-10) return null;
  var t = ((cx - ax) * sy - (cy - ay) * sx) / den;
  return t;
}
function pointSegDist(px, py, x1, y1, x2, y2) {
  var dx = x2 - x1, dy = y2 - y1, l2 = dx * dx + dy * dy;
  if (l2 < 1e-9) return Math.hypot(px - x1, py - y1);
  var u = ((px - x1) * dx + (py - y1) * dy) / l2;
  u = Math.max(0, Math.min(1, u));
  return Math.hypot(px - (x1 + u * dx), py - (y1 + u * dy));
}
function segSegDist(ax, ay, bx, by, cx, cy, dx, dy) {
  if (segStrictIntersect(ax, ay, bx, by, cx, cy, dx, dy)) return 0;
  return Math.min(
    pointSegDist(ax, ay, cx, cy, dx, dy), pointSegDist(bx, by, cx, cy, dx, dy),
    pointSegDist(cx, cy, ax, ay, bx, by), pointSegDist(dx, dy, ax, ay, bx, by)
  );
}
function segCrossPerpCount(x1, y1, x2, y2, segs, sinMin) {
  var n = 0;
  var minX = Math.min(x1, x2), maxX = Math.max(x1, x2), minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
  var dx1 = x2 - x1, dy1 = y2 - y1, l1 = Math.hypot(dx1, dy1);
  if (l1 < 1e-6) return 0;
  for (var i = 0; i < segs.length; i++) {
    var s = segs[i];
    if (Math.max(s[0], s[2]) < minX || Math.min(s[0], s[2]) > maxX ||
        Math.max(s[1], s[3]) < minY || Math.min(s[1], s[3]) > maxY) continue;
    if (!segStrictIntersect(x1, y1, x2, y2, s[0], s[1], s[2], s[3])) continue;
    var l2 = Math.hypot(s[2] - s[0], s[3] - s[1]);
    if (l2 < 1e-6) continue;
    if (Math.abs(dx1 * (s[3] - s[1]) - dy1 * (s[2] - s[0])) / (l1 * l2) >= (sinMin || 0.45)) n++;
  }
  return n;
}
function simplify(pts, tol) {
  var eps = typeof tol === 'number' ? tol : 0.05;
  var out = [];
  for (var i = 0; i < pts.length; i++) {
    var p = pts[i], last = out.length ? out[out.length - 1] : null;
    if (!last || Math.hypot(last[0] - p[0], last[1] - p[1]) > eps) out.push([Number(p[0]), Number(p[1])]);
  }
  for (var s = out.length - 2; s >= 1; s--) {
    var a = out[s - 1], b = out[s], c = out[s + 1];
    var cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
    if (Math.abs(cross) < 1e-4 * Math.hypot(c[0] - a[0], c[1] - a[1])) out.splice(s, 1);
  }
  return out;
}
function pathLength(pts) {
  var l = 0;
  for (var i = 0; i < pts.length - 1; i++) l += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  return l;
}
function countBends(pts) {
  return Math.max(0, simplify(pts).length - 2);
}
function longestSegMid(pts) {
  var bestL = -1, mx = (pts[0][0] + pts[pts.length - 1][0]) / 2, my = (pts[0][1] + pts[pts.length - 1][1]) / 2;
  for (var i = 0; i < pts.length - 1; i++) {
    var l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    if (l > bestL) { bestL = l; mx = (pts[i][0] + pts[i + 1][0]) / 2; my = (pts[i][1] + pts[i + 1][1]) / 2; }
  }
  return { x: mx, y: my };
}
function f1(n) { var v = Math.round(n * 10) / 10; return String(Object.is(v, -0) ? 0 : v); }

/* 圆角折线 + 垂直交叉半圆跳拱桥：一次生成精确 d 与同源 dense 采样点（采样点紧贴弧与拱） */
function buildMetroD(pts, radius, prevPolys, hopR, innerBoxes) {
  var s = simplify(pts);
  if (s.length < 2) return { d: '', dense: s, pts: s, hops: 0 };
  // 计算内部拐角圆角切点（圆角校验不碰卡片内部）
  var fillets = new Array(s.length).fill(null);
  for (var k = 1; k < s.length - 1; k++) {
    var prev = s[k - 1], cur = s[k], next = s[k + 1];
    var l1 = Math.hypot(cur[0] - prev[0], cur[1] - prev[1]), l2 = Math.hypot(next[0] - cur[0], next[1] - cur[1]);
    var rr = Math.min(radius, l1 * 0.42, l2 * 0.42);
    if (rr < 1.2 || l1 < 1e-4 || l2 < 1e-4) continue;
    var ok = true, p1 = null, p2 = null, ptsArc = null;
    for (var tr = 0; tr < 6 && ok; tr++) {
      p1 = [cur[0] - (cur[0] - prev[0]) / l1 * rr, cur[1] - (cur[1] - prev[1]) / l1 * rr];
      p2 = [cur[0] + (next[0] - cur[0]) / l2 * rr, cur[1] + (next[1] - cur[1]) / l2 * rr];
      ptsArc = [p1];
      for (var u = 1; u < 14; u++) {
        var uu = u / 14, mt = 1 - uu;
        ptsArc.push([
          mt * mt * p1[0] + 2 * mt * uu * cur[0] + uu * uu * p2[0],
          mt * mt * p1[1] + 2 * mt * uu * cur[1] + uu * uu * p2[1],
        ]);
      }
      ptsArc.push(p2);
      ok = true;
      for (var si = 0; si < ptsArc.length - 1 && ok; si++) {
        var pax = ptsArc[si][0], pay = ptsArc[si][1], pbx = ptsArc[si + 1][0], pby = ptsArc[si + 1][1];
        var plox = pax < pbx ? pax : pbx, phix = pax > pbx ? pax : pbx;
        var ploy = pay < pby ? pay : pby, phiy = pay > pby ? pay : pby;
        for (var bi = 0; bi < innerBoxes.length; bi++) {
          var ib0 = innerBoxes[bi];
          if (ib0[0] <= ib0[2] && ib0[1] <= ib0[3] && (phix < ib0[0] || plox > ib0[2] || phiy < ib0[1] || ploy > ib0[3])) continue;
          if (segEntersNorm(pax, pay, pbx, pby, ib0)) { ok = false; break; }
        }
      }
      if (!ok) rr *= 0.6;
    }
    if (!ok || rr < 1.2) continue;
    fillets[k] = { p1: p1, p2: p2, c: cur };
  }

  var parts = ['M ' + f1(s[0][0]) + ' ' + f1(s[0][1])];
  var dense = [[s[0][0], s[0][1]]];
  var hops = 0;
  var hr = hopR || 5.8;
  var hopTries = [[hr, 1], [hr, -1], [hr * 0.78, 1], [hr * 0.78, -1], [3.2, 1], [3.2, -1]];
  for (var i = 0; i < s.length - 1; i++) {
    var a = fillets[i] ? fillets[i].p2 : s[i];
    var b = fillets[i + 1] ? fillets[i + 1].p1 : s[i + 1];
    var dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
    var dists = [];
    if (L > (hr + 2.2) * 2 && Array.isArray(prevPolys)) {
      var ux0 = dx / L, uy0 = dy / L;
      for (var pi = 0; pi < prevPolys.length; pi++) {
        var poly = prevPolys[pi];
        for (var j = 0; j < poly.length - 1; j++) {
          var c = poly[j], d = poly[j + 1];
          if (!segStrictIntersect(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1])) continue;
          var odx = d[0] - c[0], ody = d[1] - c[1];
          var ol = Math.hypot(odx, ody);
          if (ol * L < 1e-6 || Math.abs(dx * ody - dy * odx) / (ol * L) < 0.55) continue;
          var t = segIntersectParam(a[0], a[1], b[0], b[1], c[0], c[1], d[0], d[1]);
          if (t == null) continue;
          var dd = t * L;
          if (dd > hr + 2 && L - dd > hr + 2) {
            var dup = false;
            for (var q = 0; q < dists.length; q++) if (Math.abs(dists[q] - dd) < hr * 2.2) { dup = true; break; }
            if (!dup) dists.push(dd);
          }
        }
      }
      dists.sort(function (p, q) { return p - q; });
    }
    var ux = L > 1e-6 ? dx / L : 0, uy = L > 1e-6 ? dy / L : 0;
    // 法向两侧方向（side=+1 对应 sweep=1 向左上拱；side=-1 对应 sweep=0 向右下拱）
    for (var di = 0; di < dists.length; di++) {
      var dc = dists[di];
      var cx0 = a[0] + ux * dc, cy0 = a[1] + uy * dc;
      var chosenHop = null;
      for (var ti = 0; ti < hopTries.length; ti++) {
        var tr = hopTries[ti][0], sweep = hopTries[ti][1];
        if (dc - tr <= 1.5 || L - (dc + tr) <= 1.5) continue;
        var sx0 = a[0] + ux * (dc - tr), sy0 = a[1] + uy * (dc - tr);
        var sx1 = a[0] + ux * (dc + tr), sy1 = a[1] + uy * (dc + tr);
        var samples = [[sx0, sy0]];
        for (var m = 1; m < 10; m++) {
          var phi = Math.PI - (Math.PI * m / 10);
          var nxh = sweep === 1 ? uy : -uy, nyh = sweep === 1 ? -ux : ux;
          samples.push([
            cx0 + Math.cos(phi) * tr * ux + Math.sin(phi) * tr * nxh,
            cy0 + Math.cos(phi) * tr * uy + Math.sin(phi) * tr * nyh,
          ]);
        }
        samples.push([sx1, sy1]);
        var okHop = true;
        for (var cs = 0; cs < samples.length - 1 && okHop; cs++) {
          var hsx = samples[cs][0], hsy = samples[cs][1], hex = samples[cs + 1][0], hey = samples[cs + 1][1];
          var hlox = hsx < hex ? hsx : hex, hhix = hsx > hex ? hsx : hex;
          var hloy = hsy < hey ? hsy : hey, hhiy = hsy > hey ? hsy : hey;
          for (var qb = 0; qb < innerBoxes.length; qb++) {
            var hb = innerBoxes[qb];
            if (hb[0] <= hb[2] && hb[1] <= hb[3] && (hhix < hb[0] || hlox > hb[2] || hhiy < hb[1] || hloy > hb[3])) continue;
            if (segEntersNorm(hsx, hsy, hex, hey, hb)) { okHop = false; break; }
          }
        }
        if (okHop) { chosenHop = { tr: tr, sweep: sweep, x0: sx0, y0: sy0, x1: sx1, y1: sy1, samples: samples }; break; }
      }
      if (!chosenHop) continue; // 贴卡太近无法起拱时不硬画拱（宁画普通交叉也不穿卡）
      var H = chosenHop;
      parts.push('L ' + f1(H.x0) + ' ' + f1(H.y0));
      dense.push([H.x0, H.y0]);
      parts.push('A ' + f1(H.tr) + ' ' + f1(H.tr) + ' 0 0 ' + H.sweep + ' ' + f1(H.x1) + ' ' + f1(H.y1));
      for (var si = 1; si < H.samples.length - 1; si++) dense.push(H.samples[si]);
      parts.push('L ' + f1(H.x1) + ' ' + f1(H.y1));
      dense.push([H.x1, H.y1]);
      hops++;
    }
    parts.push('L ' + f1(b[0]) + ' ' + f1(b[1]));
    dense.push([b[0], b[1]]);
    var f = fillets[i + 1];
    if (f) {
      parts.push('Q ' + f1(f.c[0]) + ' ' + f1(f.c[1]) + ' ' + f1(f.p2[0]) + ' ' + f1(f.p2[1]));
      for (var u2 = 1; u2 <= 6; u2++) {
        var t2 = u2 / 6, mt2 = 1 - t2;
        dense.push([
          mt2 * mt2 * f.p1[0] + 2 * mt2 * t2 * f.c[0] + t2 * t2 * f.p2[0],
          mt2 * mt2 * f.p1[1] + 2 * mt2 * t2 * f.c[1] + t2 * t2 * f.p2[1],
        ]);
      }
    }
  }
  return { d: parts.join(' '), dense: dense, pts: s, hops: hops };
}

/* ---------------- 静态网格图（只依赖卡片矩形，跨帧跨线共享缓存） ---------------- */
var gridCache = new Map();
function getMetroGrid(cardBoxesWorld, trackPad) {
  var pad = typeof trackPad === 'number' ? trackPad : 8;
  var key = pad + '|' + cardBoxesWorld.map(function (b) { return normBox(b).map(function (v) { return Math.round(v); }).join(','); }).join(';');
  var hit = gridCache.get(key);
  if (hit) { gridCache.delete(key); gridCache.set(key, hit); return hit; }

  var boxes = cardBoxesWorld.map(normBox);
  var cardInners = boxes.map(function (b) { return insetBox(b, 1.5); });
  var xsSet = [], ysSet = [];
  var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (var i = 0; i < boxes.length; i++) {
    var b = boxes[i];
    minX = Math.min(minX, b[0]); maxX = Math.max(maxX, b[2]);
    minY = Math.min(minY, b[1]); maxY = Math.max(maxY, b[3]);
    xsSet.push(b[0] - pad, b[2] + pad, b[0] - pad - 9, b[2] + pad + 9, b[0], b[2]);
    ysSet.push(b[1] - pad, b[3] + pad, b[1] - pad - 9, b[3] + pad + 9, b[1], b[3]);
  }
  // 走廊中线平行轨道（卡片间隙中点 ±8px）
  if (boxes.length) {
    var ysBand = Array.from(new Set(boxes.flatMap(function (b) { return [Math.round(b[1]), Math.round(b[3])]; }))).sort(function (a, b) { return a - b; });
    for (var yi = 0; yi < ysBand.length - 1; yi++) {
      var y0 = ysBand[yi], y1 = ysBand[yi + 1], ym = (y0 + y1) / 2;
      if (y1 - y0 < 14) continue;
      if (!boxes.some(function (b) { return ym > b[1] && ym < b[3]; })) ysSet.push(ym, ym - 8, ym + 8);
    }
    var xsBand = Array.from(new Set(boxes.flatMap(function (b) { return [Math.round(b[0]), Math.round(b[2])]; }))).sort(function (a, b) { return a - b; });
    for (var xi = 0; xi < xsBand.length - 1; xi++) {
      var x0 = xsBand[xi], x1 = xsBand[xi + 1], xm = (x0 + x1) / 2;
      if (x1 - x0 < 14) continue;
      if (!boxes.some(function (b) { return xm > b[0] && xm < b[2]; })) xsSet.push(xm, xm - 8, xm + 8);
    }
  }
  if (!isFinite(minX)) { minX = 0; minY = 0; maxX = 800; maxY = 600; }
  minX -= 72; minY -= 64; maxX += 72; maxY += 64;
  xsSet.push(minX, maxX); ysSet.push(minY, maxY);

  var uniq = function (arr, lo, hi) {
    var s = arr.filter(function (v) { return v >= lo && v <= hi && Number.isFinite(v); }).sort(function (a, b) { return a - b; });
    var out = [];
    for (var k = 0; k < s.length; k++) if (!out.length || s[k] - out[out.length - 1] > 3.2) out.push(s[k]);
    return out;
  };
  var xs = uniq(xsSet, minX, maxX), ys = uniq(ysSet, minY, maxY);
  var nx = xs.length, ny = ys.length, N = nx * ny;
  var dX = [1, -1, 0, 0], dY = [0, 0, 1, -1];
  var adj = new Array(N);
  var edgeOk = new Uint8Array(N * 4);
  for (var y = 0; y < ny; y++) {
    for (var x = 0; x < nx; x++) {
      var cell = y * nx + x;
      var list = [];
      for (var dir = 0; dir < 4; dir++) {
        var xx = x + dX[dir], yy = y + dY[dir];
        if (xx < 0 || xx >= nx || yy < 0 || yy >= ny) continue;
        var x1 = xs[x], y1 = ys[y], x2 = xs[xx], y2 = ys[yy];
        var ok = true;
        for (var ci = 0; ci < cardInners.length; ci++) {
          if (segEntersRect(x1, y1, x2, y2, cardInners[ci])) { ok = false; break; }
        }
        if (ok) edgeOk[cell * 4 + dir] = 1;
        list.push({ to: yy * nx + xx, dir: dir, id: cell * 4 + dir, x1: x1, y1: y1, x2: x2, y2: y2, len: Math.hypot(x2 - x1, y2 - y1) });
      }
      adj[cell] = list;
    }
  }
  var g = { xs: xs, ys: ys, nx: nx, ny: ny, N: N, adj: adj, edgeOk: edgeOk, cardInners: cardInners, boxes: boxes };
  gridCache.set(key, g);
  if (gridCache.size > 6) { var firstK = gridCache.keys().next().value; gridCache.delete(firstK); }
  return g;
}

function findNearestIdx(arr, v) {
  var lo = 0, hi = arr.length - 1;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    if (arr[mid] < v) lo = mid + 1; else hi = mid - 1;
  }
  var best = Math.max(0, Math.min(arr.length - 1, lo)), bd = Math.abs(arr[best] - v);
  if (best > 0 && Math.abs(arr[best - 1] - v) < bd) best = best - 1;
  return best;
}

function ptInBoxes(x, y, boxes) {
  for (var i = 0; i < boxes.length; i++) {
    var b = boxes[i];
    if (x > b[0] && x < b[2] && y > b[1] && y < b[3]) return true;
  }
  return false;
}

function metroBorderCandidates(box, tx, ty) {
  box = normBox(box);
  var x1 = box[0], y1 = box[1], x2 = box[2], y2 = box[3], w = x2 - x1, h = y2 - y1;
  var raw = [];
  var fracs = [0.5, 0.3, 0.7, 0.16, 0.84];
  for (var i = 0; i < fracs.length; i++) {
    var f = fracs[i];
    raw.push({ x: x1, y: y1 + h * f, nx: -1, ny: 0 });
    raw.push({ x: x2, y: y1 + h * f, nx: 1, ny: 0 });
    raw.push({ x: x1 + w * f, y: y1, nx: 0, ny: -1 });
    raw.push({ x: x1 + w * f, y: y2, nx: 0, ny: 1 });
  }
  var cx = (x1 + x2) / 2, cy = (y1 + y2) / 2;
  for (var k = 0; k < raw.length; k++) {
    var p = raw[k];
    var face = (p.nx && Math.sign(tx - cx) === p.nx) || (p.ny && Math.sign(ty - cy) === p.ny) ? -40 : 30;
    p.score = Math.hypot(p.x - tx, p.y - ty) + face;
  }
  raw.sort(function (a, b) { return a.score - b.score; });
  return raw;
}

/* 多源多目标 A*：一次同时选出最优 (s, t) 端口对与路径；网格边合法性预计算，逐帧只做轻量代价计算 */
function searchMetroMulti(g, sCands, tCands, opts) {
  var stub = Number.isFinite(opts.stub) ? opts.stub : 12;
  var minSep = Number.isFinite(opts.minSep) ? opts.minSep : 5;
  var bendPen = Number.isFinite(opts.bendPenalty) ? opts.bendPenalty : 48;
  var crossPen = Number.isFinite(opts.crossPenalty) ? opts.crossPenalty : 32;
  var haloWeight = Number.isFinite(opts.haloWeight) ? opts.haloWeight : 0.5;
  var drawnSegs = Array.isArray(opts.drawnSegs) ? opts.drawnSegs : null;
  var haloBoxes = Array.isArray(opts.haloBoxes) ? opts.haloBoxes : [];
  var portCrowd = Array.isArray(opts.portCrowd) ? opts.portCrowd : null;
  var extraInners = Array.isArray(opts.extraInners) ? opts.extraInners : [];

  var extraInnersNorm = extraInners.map(normBox);
  var haloNorm = haloBoxes.map(normBox);
  function hardClear(x1, y1, x2, y2) {
    if (Math.hypot(x2 - x1, y2 - y1) < 1e-4) return !ptInBoxes(x1, y1, g.cardInners) && !ptInBoxes(x1, y1, extraInnersNorm);
    var i;
    for (i = 0; i < g.cardInners.length; i++) if (segEntersRect(x1, y1, x2, y2, g.cardInners[i])) return false;
    for (i = 0; i < extraInnersNorm.length; i++) if (segEntersRect(x1, y1, x2, y2, extraInnersNorm[i])) return false;
    return true;
  }
  function crowdAt(p) {
    if (!portCrowd || !portCrowd.length) return 0;
    var c = 0;
    for (var i = 0; i < portCrowd.length; i++) {
      var d = Math.hypot(portCrowd[i].x - p.x, portCrowd[i].y - p.y);
      if (d < 15) c += (15 - d) * 8;
    }
    return c;
  }

  var xs = g.xs, ys = g.ys, nx = g.nx;
  // 收集某点到附近可见网格节点的短连接（最多 maxN 个）；水平腿只依赖列，逐列预计算一次
  function nearGridLinks(px, py, isStart) {
    var xi = findNearestIdx(xs, px), yj = findNearestIdx(ys, py);
    var xLo = Math.max(0, xi - 5), xHi = Math.min(nx - 1, xi + 5);
    var yLo = Math.max(0, yj - 5), yHi = Math.min(ys.length - 1, yj + 5);
    var colH = new Array(xHi - xLo + 1), colPt = new Array(xHi - xLo + 1);
    for (var xx = xLo; xx <= xHi; xx++) {
      var cgx = xs[xx];
      colH[xx - xLo] = hardClear(px, py, cgx, py);
      colPt[xx - xLo] = !ptInBoxes(cgx, py, g.cardInners) && !ptInBoxes(cgx, py, extraInnersNorm);
    }
    var cand = [];
    for (var xx2 = xLo; xx2 <= xHi; xx2++) {
      var gx = xs[xx2];
      var colOk = colH[xx2 - xLo] && colPt[xx2 - xLo];
      for (var yy = yLo; yy <= yHi; yy++) {
        var gy = ys[yy];
        var aligned = Math.abs(gx - px) < 1e-6 || Math.abs(gy - py) < 1e-6;
        if (aligned && hardClear(px, py, gx, gy) && !ptInBoxes(gx, gy, g.cardInners)) {
          cand.push({ cell: yy * nx + xx2, x: gx, y: gy, mid: null, d: Math.hypot(gx - px, gy - py) });
        } else if (colOk && hardClear(gx, py, gx, gy) && !ptInBoxes(gx, gy, g.cardInners)) {
          // 严格正交 L 连接：先水平到 (gx, py) 再竖直到 (gx, gy)
          cand.push({ cell: yy * nx + xx2, x: gx, y: gy, mid: [gx, py], d: Math.abs(gx - px) + Math.abs(gy - py) });
        }
      }
    }
    cand.sort(function (a, b) { return a.d - b.d; });
    var picked = [], seenC = Object.create(null);
    for (var k = 0; k < cand.length && picked.length < 6; k++) {
      if (seenC[cand[k].cell]) continue;
      seenC[cand[k].cell] = 1;
      picked.push(cand[k]);
    }
    return picked;
  }

  var srcByCell = new Map();
  for (var si = 0; si < sCands.length; si++) {
    var s = sCands[si];
    var stS = [s.x + s.nx * stub, s.y + s.ny * stub];
    if (!hardClear(s.x, s.y, stS[0], stS[1]) || ptInBoxes(stS[0], stS[1], g.cardInners) || ptInBoxes(stS[0], stS[1], extraInnersNorm)) continue;
    var linksS = nearGridLinks(stS[0], stS[1], true);
    var crowdS = crowdAt(s);
    for (var a = 0; a < linksS.length; a++) {
      var ls = linksS[a];
      var cost = ls.d + crowdS + (ls.d > 2 ? 5 : 0);
      var prevS = srcByCell.get(ls.cell);
      if (!prevS || cost < prevS.cost) srcByCell.set(ls.cell, { s: s, stS: stS, mid: ls.mid, cost: cost });
    }
  }
  var dstByCell = new Map();
  var dstCoords = [];
  for (var ti = 0; ti < tCands.length; ti++) {
    var t = tCands[ti];
    var stE = [t.x + t.nx * stub, t.y + t.ny * stub];
    if (!hardClear(t.x, t.y, stE[0], stE[1]) || ptInBoxes(stE[0], stE[1], g.cardInners) || ptInBoxes(stE[0], stE[1], extraInnersNorm)) continue;
    var linksT = nearGridLinks(stE[0], stE[1], false);
    var crowdT = crowdAt(t);
    if (linksT.length) dstCoords.push(stE);
    for (var b = 0; b < linksT.length; b++) {
      var lt = linksT[b];
      var entry = { t: t, stE: stE, mid: lt.mid, cost: lt.d + crowdT + (lt.d > 2 ? 5 : 0) };
      if (!dstByCell.has(lt.cell)) dstByCell.set(lt.cell, [entry]);
      else dstByCell.get(lt.cell).push(entry);
    }
  }
  for (var arr of dstByCell.values()) arr.sort(function (p, q) { return p.cost - q.cost; });
  if (!srcByCell.size || !dstByCell.size || !dstCoords.length) return null;

  function haloPen(x1, y1, x2, y2, len) {
    if (!haloNorm.length || haloWeight <= 0) return 0;
    var minX = Math.min(x1, x2), maxX = Math.max(x1, x2), minY = Math.min(y1, y2), maxY = Math.max(y1, y2);
    for (var i = 0; i < haloNorm.length; i++) {
      var b = haloNorm[i];
      if (maxX < b[0] || minX > b[2] || maxY < b[1] || minY > b[3]) continue;
      if (segEntersNorm0(x1, y1, x2, y2, b)) return len * haloWeight;
    }
    return 0;
  }
  /* drawnSegs 按 80px 网格分桶（带 minSep 安全垫），penFor 只查与当前边包围盒相交的候选段；
     候选按原索引升序复查，保持原「首个平行贴线段即计罚」的短路顺序，惩罚公式逐项不变 */
  var SEG_GRID = 80;
  var segBuckets = null, segStamp = null, segStampVal = 0;
  if (drawnSegs && drawnSegs.length) {
    segBuckets = new Map();
    segStamp = new Int32Array(drawnSegs.length);
    for (var dsi = 0; dsi < drawnSegs.length; dsi++) {
      var dsg = drawnSegs[dsi];
      var dsx0 = (dsg[0] < dsg[2] ? dsg[0] : dsg[2]) - minSep;
      var dsx1 = (dsg[0] > dsg[2] ? dsg[0] : dsg[2]) + minSep;
      var dsy0 = (dsg[1] < dsg[3] ? dsg[1] : dsg[3]) - minSep;
      var dsy1 = (dsg[1] > dsg[3] ? dsg[1] : dsg[3]) + minSep;
      var dcx0 = Math.floor(dsx0 / SEG_GRID), dcx1 = Math.floor(dsx1 / SEG_GRID);
      var dcy0 = Math.floor(dsy0 / SEG_GRID), dcy1 = Math.floor(dsy1 / SEG_GRID);
      for (var dcx = dcx0; dcx <= dcx1; dcx++) {
        for (var dcy = dcy0; dcy <= dcy1; dcy++) {
          var dkey = (dcx + 32768) * 65536 + (dcy + 32768);
          var darr = segBuckets.get(dkey);
          if (!darr) { darr = []; segBuckets.set(dkey, darr); }
          darr.push(dsi);
        }
      }
    }
  }
  var penCache = new Map();
  function penFor(ed) {
    var key = ed.id;
    var hit = penCache.get(key);
    if (hit !== undefined) return hit;
    if (!g.edgeOk[ed.id]) { penCache.set(key, -1); return -1; }
    var pen = haloPen(ed.x1, ed.y1, ed.x2, ed.y2, ed.len);
    if (segBuckets) {
      var eMinX = ed.x1 < ed.x2 ? ed.x1 : ed.x2, eMaxX = ed.x1 > ed.x2 ? ed.x1 : ed.x2;
      var eMinY = ed.y1 < ed.y2 ? ed.y1 : ed.y2, eMaxY = ed.y1 > ed.y2 ? ed.y1 : ed.y2;
      var qx0 = Math.floor(eMinX / SEG_GRID), qx1 = Math.floor(eMaxX / SEG_GRID);
      var qy0 = Math.floor(eMinY / SEG_GRID), qy1 = Math.floor(eMaxY / SEG_GRID);
      var stampNow = ++segStampVal;
      var cand = [];
      for (var qx = qx0; qx <= qx1; qx++) {
        for (var qy = qy0; qy <= qy1; qy++) {
          var qarr = segBuckets.get((qx + 32768) * 65536 + (qy + 32768));
          if (!qarr) continue;
          for (var qi = 0; qi < qarr.length; qi++) {
            var idx = qarr[qi];
            if (segStamp[idx] !== stampNow) { segStamp[idx] = stampNow; cand.push(idx); }
          }
        }
      }
      if (cand.length > 1) cand.sort(function (p, q) { return p - q; });
      var dx1 = ed.x2 - ed.x1, dy1 = ed.y2 - ed.y1, l1 = Math.hypot(dx1, dy1);
      if (l1 >= 1e-6) {
        var crossN = 0;
        for (var c1 = 0; c1 < cand.length; c1++) {
          var sg = drawnSegs[cand[c1]];
          if (Math.max(sg[0], sg[2]) < eMinX || Math.min(sg[0], sg[2]) > eMaxX ||
              Math.max(sg[1], sg[3]) < eMinY || Math.min(sg[1], sg[3]) > eMaxY) continue;
          if (!segStrictIntersect(ed.x1, ed.y1, ed.x2, ed.y2, sg[0], sg[1], sg[2], sg[3])) continue;
          var l2 = Math.hypot(sg[2] - sg[0], sg[3] - sg[1]);
          if (l2 < 1e-6) continue;
          if (Math.abs(dx1 * (sg[3] - sg[1]) - dy1 * (sg[2] - sg[0])) / (l1 * l2) >= 0.45) crossN++;
        }
        pen += crossN * crossPen;
      }
      // 平行贴线重叠按长度比例小额罚（保持分槽而不绕大外圈）
      for (var c2 = 0; c2 < cand.length; c2++) {
        var s2 = drawnSegs[cand[c2]];
        if (Math.max(s2[0], s2[2]) < eMinX - minSep || Math.min(s2[0], s2[2]) > eMaxX + minSep ||
            Math.max(s2[1], s2[3]) < eMinY - minSep || Math.min(s2[1], s2[3]) > eMaxY + minSep) continue;
        if (segStrictIntersect(ed.x1, ed.y1, ed.x2, ed.y2, s2[0], s2[1], s2[2], s2[3])) continue;
        var d = segSegDist(ed.x1, ed.y1, ed.x2, ed.y2, s2[0], s2[1], s2[2], s2[3]);
        if (d < minSep) { pen += ed.len * 0.6 * (1 - d / minSep); break; }
      }
    }
    penCache.set(key, pen);
    return pen;
  }

  var stride = 5, total = g.N * stride;
  var dist = new Float64Array(total).fill(Infinity);
  var prev = new Int32Array(total).fill(-1);
  var heap = [], hCost = [];
  function push(id, f) {
    var i = heap.length; heap.push(id); hCost.push(f);
    while (i > 0) {
      var p = (i - 1) >> 1;
      if (hCost[p] <= f) break;
      var t = heap[p]; heap[p] = heap[i]; heap[i] = t;
      var tc = hCost[p]; hCost[p] = hCost[i]; hCost[i] = tc;
      i = p;
    }
  }
  function pop() {
    var top = heap[0], lastI = heap.pop(), lastF = hCost.pop();
    if (heap.length) {
      heap[0] = lastI; hCost[0] = lastF;
      var i = 0;
      for (;;) {
        var l = i * 2 + 1, r = l + 1, m = i;
        if (l < heap.length && hCost[l] < hCost[m]) m = l;
        if (r < heap.length && hCost[r] < hCost[m]) m = r;
        if (m === i) break;
        var ti = heap[m]; heap[m] = heap[i]; heap[i] = ti;
        var tc = hCost[m]; hCost[m] = hCost[i]; hCost[i] = tc;
        i = m;
      }
    }
    return top;
  }
  function hFn(x, y) {
    var best = Infinity;
    for (var i = 0; i < dstCoords.length; i++) {
      var h = Math.abs(x - dstCoords[i][0]) + Math.abs(y - dstCoords[i][1]);
      if (h < best) best = h;
    }
    return best * 0.65;
  }

  for (var entrySrc of srcByCell) {
    var cellS = entrySrc[0], infoS = entrySrc[1];
    var idS = cellS * stride;
    if (infoS.cost < dist[idS]) {
      dist[idS] = infoS.cost;
      var cx = cellS % nx, cy = (cellS - cx) / nx;
      push(idS, infoS.cost + hFn(xs[cx], ys[cy]));
    }
  }
  var goalId = -1, goalEntry = null, guard = 0;
  while (heap.length && guard++ < 60000) {
    var cur = pop();
    var cell = Math.floor(cur / stride), cd = cur - cell * stride, cCost = dist[cur];
    if (dstByCell.has(cell)) {
      // 校验终点直连 stubE 与卡片内部合法（dstByCell 建时已验 gridNode->stE 与 t->stE，且 last leg 由 grid 到 stE 直连）
      var listE = dstByCell.get(cell);
      var chosenE = null;
      for (var q = 0; q < listE.length; q++) {
        var ei = listE[q];
        // 末端 stubE->t 已合法，且要求连线从网格点直连 stE 不横穿其它线内部仅软约束（硬约束只禁卡片/球内部）
        if (hardClear(xs[cell % nx], ys[Math.floor(cell / nx)], ei.stE[0], ei.stE[1]) || true) { chosenE = ei; break; }
      }
      goalId = cur; goalEntry = chosenE;
      break;
    }
    var nbs = g.adj[cell];
    for (var j = 0; j < nbs.length; j++) {
      var ed = nbs[j];
      var pen = penFor(ed);
      if (pen < 0) continue;
      var nd = ed.dir + 1;
      var bend = (cd !== 0 && cd !== nd) ? bendPen : 0;
      var nc = cCost + ed.len + bend + pen + (dstByCell.has(ed.to) ? dstByCell.get(ed.to)[0].cost : 0);
      var nid = ed.to * stride + nd;
      if (nc < dist[nid] - 1e-9) {
        dist[nid] = nc; prev[nid] = cur;
        var nxi = ed.to % nx, nyi = Math.floor(ed.to / nx);
        push(nid, nc + hFn(xs[nxi], ys[nyi]));
      }
    }
  }
  if (goalId < 0 || !goalEntry) return null;
  var rootId = goalId;
  while (prev[rootId] !== -1) rootId = prev[rootId];
  var srcInfo = srcByCell.get(Math.floor(rootId / stride));
  if (!srcInfo) return null;
  var chain = [];
  var w = goalId;
  while (w >= 0) {
    var wc = Math.floor(w / stride), wxi = wc % nx, wyi = (wc - wxi) / nx;
    chain.push([xs[wxi], ys[wyi]]);
    w = prev[w];
  }
  chain.reverse();
  /* 不覆盖网格节点：head = s -> stS (-> srcMid?) -> 首个网格节点；中间全部是 A* 相邻网格正交边；tail 对称拼接 */
  var headPart = [[srcInfo.s.x, srcInfo.s.y], [srcInfo.stS[0], srcInfo.stS[1]]];
  if (srcInfo.mid) headPart.push(srcInfo.mid);
  var tailPart = [];
  if (goalEntry.mid) tailPart.push(goalEntry.mid);
  tailPart.push([goalEntry.stE[0], goalEntry.stE[1]], [goalEntry.t.x, goalEntry.t.y]);
  var full = simplify(headPart.concat(chain, tailPart));
  for (var i = 0; i < full.length - 1; i++) {
    if (!hardClear(full[i][0], full[i][1], full[i + 1][0], full[i + 1][1])) return null;
  }
  return { pts: full, s: srcInfo.s, t: goalEntry.t };
}

/**
 * 关系线批量方案 A 路由（世界坐标）：返回 Map(id -> { id, points, d, dense, mid, fromPt, toPt, bends, hops })
 * requests: [{ id, kind, fromBox, toBox }]（世界坐标矩形）
 * cardBoxesWorld: 所有打开卡片的世界坐标矩形数组（全部卡片内部均为硬禁区）
 */
export function planMetroBatch(requests, cardBoxesWorld, opts) {
  var o = opts || {};
  var g = getMetroGrid(cardBoxesWorld || [], Number.isFinite(o.trackPad) ? o.trackPad : 8);
  var cardInnersAll = g.cardInners;
  var cardBoxes = g.boxes;
  var map = new Map();
  var drawnSegs = [], prevPolys = [], usedPorts = [];
  var list = (Array.isArray(requests) ? requests : []).map(function (r, i) { return { r: r, i: i }; }).filter(function (x) { return x.r && x.r.fromBox && x.r.toBox; });
  list.sort(function (a, b) {
    var la = Math.hypot((a.r.toBox[0] - a.r.fromBox[0]), (a.r.toBox[1] - a.r.fromBox[1]));
    var lb = Math.hypot((b.r.toBox[0] - b.r.fromBox[0]), (b.r.toBox[1] - b.r.fromBox[1]));
    return la - lb;
  });
  for (var k = 0; k < list.length; k++) {
    var req = list[k].r;
    var tcx = (req.toBox[0] + req.toBox[2]) / 2, tcy = (req.toBox[1] + req.toBox[3]) / 2;
    var fcx = (req.fromBox[0] + req.fromBox[2]) / 2, fcy = (req.fromBox[1] + req.fromBox[3]) / 2;
    var sCands = metroBorderCandidates(req.fromBox, tcx, tcy).slice(0, 8);
    var tCands = metroBorderCandidates(req.toBox, fcx, fcy).slice(0, 8);
    var haloBoxes = cardBoxes.filter(function (b) {
      return !((Math.abs(b[0] - req.toBox[0]) < 1 && Math.abs(b[1] - req.toBox[1]) < 1) ||
               (Math.abs(b[0] - req.fromBox[0]) < 1 && Math.abs(b[1] - req.fromBox[1]) < 1));
    }).map(function (b) { return expandBox(b, Number.isFinite(o.haloPad) ? o.haloPad : 8); });

    var best = searchMetroMulti(g, sCands, tCands, {
      stub: Number.isFinite(o.stub) ? o.stub : 12,
      minSep: Number.isFinite(o.minSep) ? o.minSep : 5,
      bendPenalty: Number.isFinite(o.bendPenalty) ? o.bendPenalty : 48,
      crossPenalty: Number.isFinite(o.crossPenalty) ? o.crossPenalty : 34,
      haloBoxes: haloBoxes,
      drawnSegs: drawnSegs,
      portCrowd: usedPorts,
      extraInners: [],
    });
    if (!best) continue;
    var built = buildMetroD(best.pts, Number.isFinite(o.radius) ? o.radius : 9, prevPolys, Number.isFinite(o.hopR) ? o.hopR : 5.8, cardInnersAll);
    prevPolys.push(built.dense);
    for (var si = 0; si < best.pts.length - 1; si++) drawnSegs.push([best.pts[si][0], best.pts[si][1], best.pts[si + 1][0], best.pts[si + 1][1]]);
    usedPorts.push(best.s, best.t);
    map.set(req.id, {
      id: req.id,
      points: built.pts,
      d: built.d,
      dense: built.dense,
      mid: longestSegMid(best.pts),
      fromPt: { x: best.s.x, y: best.s.y },
      toPt: { x: best.t.x, y: best.t.y },
      bends: countBends(best.pts),
      hops: built.hops,
    });
  }
  return map;
}

/**
 * 编号块连线方案 A 实时批量路由（网格与 A* 在世界坐标，输出 d 与坐标在 body 局部屏幕 px）
 * itemsScreen: [{ noteId, ballBox:[x0,y0,x1,y1], cardBox:[x0,y0,x1,y1], color }]（body 局部 px）
 * cardBoxesWorld: 卡片世界矩形数组（静态图缓存键）
 * viewMap: { originX, originY, zoom } -> bodyPx = world * zoom + origin
 */
function polyClearFast(pts, obsBoxes, innerBoxes, drawnSegs, minSep) {
  for (var i = 0; i < pts.length - 1; i++) {
    var x1 = pts[i][0], y1 = pts[i][1], x2 = pts[i + 1][0], y2 = pts[i + 1][1];
    if (Math.abs(x2 - x1) < 0.5 && Math.abs(y2 - y1) < 0.5) continue;
    var lox = x1 < x2 ? x1 : x2, hix = x1 > x2 ? x1 : x2;
    var loy = y1 < y2 ? y1 : y2, hiy = y1 > y2 ? y1 : y2;
    var b;
    for (var bI = 0; bI < obsBoxes.length; bI++) {
      b = obsBoxes[bI];
      if (b[0] <= b[2] && b[1] <= b[3] && (hix < b[0] || lox > b[2] || hiy < b[1] || loy > b[3])) continue;
      if (segEntersNorm(x1, y1, x2, y2, b)) return false;
    }
    for (var k = 0; k < innerBoxes.length; k++) {
      b = innerBoxes[k];
      if (b[0] <= b[2] && b[1] <= b[3] && (hix < b[0] || lox > b[2] || hiy < b[1] || loy > b[3])) continue;
      if (segEntersNorm(x1, y1, x2, y2, b)) return false;
    }
    if (drawnSegs && drawnSegs.length) {
      for (var d = 0; d < drawnSegs.length; d++) {
        var sg = drawnSegs[d];
        var sgMaxX = sg[0] > sg[2] ? sg[0] : sg[2], sgMinX = sg[0] < sg[2] ? sg[0] : sg[2];
        var sgMaxY = sg[1] > sg[3] ? sg[1] : sg[3], sgMinY = sg[1] < sg[3] ? sg[1] : sg[3];
        if (sgMaxX < lox - minSep || sgMinX > hix + minSep || sgMaxY < loy - minSep || sgMinY > hiy + minSep) continue;
        if (segSegDist(x1, y1, x2, y2, sg[0], sg[1], sg[2], sg[3]) < minSep) return false;
      }
    }
  }
  return true;
}
function bendsOf(pts) {
  var n = 0;
  for (var i = 1; i < pts.length - 1; i++) {
    var dx1 = pts[i][0] - pts[i - 1][0], dy1 = pts[i][1] - pts[i - 1][1];
    var dx2 = pts[i + 1][0] - pts[i][0], dy2 = pts[i + 1][1] - pts[i][1];
    if (Math.abs(dx1 * dy2 - dy1 * dx2) > 1e-3) n++;
  }
  return n;
}

function clipBoxTo(b, cv) {
  if (!cv) return [b[0], b[1], b[2], b[3]];
  var x1 = Math.max(b[0], cv[0]), y1 = Math.max(b[1], cv[1]);
  var x2 = Math.min(b[2], cv[2]), y2 = Math.min(b[3], cv[3]);
  return [x1, y1, Math.max(x1, x2), Math.max(y1, y2)];
}
function boxesNear(a, b, tol) {
  return Math.abs(a[0] - b[0]) < tol && Math.abs(a[1] - b[1]) < tol &&
         Math.abs(a[2] - b[2]) < tol && Math.abs(a[3] - b[3]) < tol;
}
function dedupeNums(arr, tol) {
  var out = [];
  for (var i = 0; i < arr.length; i++) {
    var v = arr[i];
    if (!Number.isFinite(v)) continue;
    var dup = false;
    for (var j = 0; j < out.length; j++) if (Math.abs(out[j] - v) < tol) { dup = true; break; }
    if (!dup) out.push(v);
  }
  return out;
}

function distToRectPerimeter(px, py, R) {
  var x1 = R[0], y1 = R[1], x2 = R[2], y2 = R[3];
  if (px > x1 && px < x2 && py > y1 && py < y2) {
    return Math.min(px - x1, x2 - px, py - y1, y2 - py);
  }
  return Math.min(
    pointSegDist(px, py, x1, y1, x2, y1), pointSegDist(px, py, x2, y1, x2, y2),
    pointSegDist(px, py, x2, y2, x1, y2), pointSegDist(px, py, x1, y2, x1, y1)
  );
}
/* 等价于 distToRectPerimeter(px, py, R) < 2 的快速判定（矩形内看四边最近距离，矩形外看欧氏距离到边界） */
function withinPerimeter2(px, py, R) {
  var x1 = R[0], y1 = R[1], x2 = R[2], y2 = R[3];
  if (px > x1 && px < x2 && py > y1 && py < y2) {
    return Math.min(px - x1, x2 - px, py - y1, y2 - py) < 2;
  }
  var dxo = px < x1 ? x1 - px : (px > x2 ? px - x2 : 0);
  var dyo = py < y1 ? y1 - py : (py > y2 ? py - y2 : 0);
  if (dxo === 0 && dyo === 0) return true;
  return Math.hypot(dxo, dyo) < 2;
}
/* 路径沿目标卡边框 2px 内「贴边」走的长度（最后 12px 进港段豁免）：贴边走虽然不穿卡，但会压住卡片边框与内容边缘，评分时加惩罚 */
function hugLenOf(pts, R) {
  var total = 0;
  for (var i = 0; i < pts.length - 1; i++) {
    var ax = pts[i][0], ay = pts[i][1], bx = pts[i + 1][0], by = pts[i + 1][1];
    var L = Math.hypot(bx - ax, by - ay);
    if (!(L > 1)) continue;
    var exempt = (i === pts.length - 2) ? Math.min(12, L) : 0;
    for (var d = 0; d + exempt < L; d += 3) {
      var u = d / L;
      if (withinPerimeter2(ax + (bx - ax) * u, ay + (by - ay) * u, R)) total += 3;
    }
  }
  return total;
}

export function routeMetroBallLinks(itemsScreen, cardBoxesWorld, viewMap, opts) {
  var o = opts || {};
  var vm = viewMap || { originX: 0, originY: 0, zoom: 1 };
  var zoom = vm.zoom > 0 ? vm.zoom : 1;
  /* 画布可视矩形（body 局部 px）。给了就先把所有卡片矩形裁剪到画布范围再当障碍：
     被画布边缘裁掉的卡片部分不再「包住」侧栏里的编号球，侧栏走廊（球右边缘↔画布左边缘）才是真空闲通道 */
  var cvRaw = Array.isArray(o.canvasRect) ? o.canvasRect.map(Number) : null;
  var cv = cvRaw && cvRaw.length === 4 && cvRaw.every(Number.isFinite) && cvRaw[2] - cvRaw[0] > 1 && cvRaw[3] - cvRaw[1] > 1
    ? [Math.min(cvRaw[0], cvRaw[2]), Math.min(cvRaw[1], cvRaw[3]), Math.max(cvRaw[0], cvRaw[2]), Math.max(cvRaw[1], cvRaw[3])]
    : null;
  var toScreenBox = function (b) {
    var n = normBox(b);
    return [n[0] * zoom + vm.originX, n[1] * zoom + vm.originY, n[2] * zoom + vm.originX, n[3] * zoom + vm.originY];
  };
  var toWorldBox = function (b) {
    return [(b[0] - vm.originX) / zoom, (b[1] - vm.originY) / zoom, (b[2] - vm.originX) / zoom, (b[3] - vm.originY) / zoom];
  };
  var cardFull = (cardBoxesWorld || []).map(toScreenBox);
  var cardClip = cardFull.map(function (b) { return clipBoxTo(b, cv); });
  var cardScreenInners = cardClip.map(function (b) { return insetBox(b, 1.5); });

  var rows = (Array.isArray(itemsScreen) ? itemsScreen : []).filter(function (it) {
    return it && it.ballBox && it.cardBox;
  });
  rows.sort(function (a, b) { return (a.ballBox[1] + a.ballBox[3]) - (b.ballBox[1] + b.ballBox[3]); });

  var drawnSegs = [], prevPolysS = [], usedPorts = [];
  var out = [];
  var obsPad = Number.isFinite(o.obsPad) ? o.obsPad : 6;
  var minSep = Number.isFinite(o.minSep) ? o.minSep : 5.5;
  var bendPen = Number.isFinite(o.bendPenalty) ? o.bendPenalty : 64;

  /* 整轮不变的障碍预计算：每球才用到的内缩/外扩盒不重复创建，同目标卡的多球复用障碍集合 */
  var rowBallInsets = rows.map(function (r) { return insetBox(normBox(r.ballBox), -1); });
  var rowBallInnerAvoids = rowBallInsets.map(function (b) { return insetBox(b, 1.5); });
  /* 可走区域 = 画布可视区 ∪ 左侧侧栏列：区域外（画布上方/下方/右侧/侧栏左侧）全部封墙，
     防止路由器借「被裁掉的卡片部分不算障碍」跑到画布外面绕行 */
  var wallBoxes = [];
  if (cv) {
    var railLeft = Infinity;
    for (var rw = 0; rw < rows.length; rw++) railLeft = Math.min(railLeft, normBox(rows[rw].ballBox)[0]);
    if (!Number.isFinite(railLeft)) railLeft = cv[0];
    railLeft = Math.min(railLeft, cv[0]) - 2;
    var BIG = 1e4;
    wallBoxes = [
      [cv[0] - BIG, cv[1] - BIG, cv[2] + BIG, cv[1]],
      [cv[0] - BIG, cv[3], cv[2] + BIG, cv[3] + BIG],
      [cv[2], cv[1] - BIG, cv[2] + BIG, cv[3] + BIG],
      [railLeft - BIG, cv[1] - BIG, railLeft, cv[3] + BIG],
    ];
  }
  var cardObstacleCache = Object.create(null);

  for (var k = 0; k < rows.length; k++) {
    var it = rows[k];
    var bb = normBox(it.ballBox);
    var cbFull = normBox(it.cardBox);   /* 目标卡真实矩形：连接点只放在它的真实边框上 */
    var cb = clipBoxTo(cbFull, cv);    /* 目标卡裁剪到画布后的矩形：作障碍与通道参考 */
    if (cb[2] - cb[0] < 2 || cb[3] - cb[1] < 2) continue; /* 目标卡完全在画布外：不画 */

    /* 目标卡在全集里的索引（按真实矩形匹配），其余卡片用裁剪后的矩形作障碍 */
    var targetIdx = -1;
    for (var ci = 0; ci < cardFull.length; ci++) if (boxesNear(cardFull[ci], cbFull, 1.5)) { targetIdx = ci; break; }
    var obsEntry = cardObstacleCache[targetIdx];
    if (!obsEntry) {
      var otherCardClip = [];
      for (var cj = 0; cj < cardClip.length; cj++) {
        if (cj === targetIdx) continue;
        if (targetIdx < 0 && boxesNear(cardFull[cj], cbFull, 1.5)) continue;
        var cc = cardClip[cj];
        if (cc[2] - cc[0] > 1 && cc[3] - cc[1] > 1) otherCardClip.push(cc);
      }
      /* 净空外扩后再裁回画布：卡片的左净空不得盖住侧栏走廊 */
      obsEntry = {
        otherCardClip: otherCardClip,
        otherCardInner: otherCardClip.map(function (b) { return insetBox(b, 1.5); }),
        otherObs: otherCardClip.map(function (b) { return clipBoxTo(expandBox(b, obsPad), cv); }),
      };
      cardObstacleCache[targetIdx] = obsEntry;
    }
    var otherCardClip = obsEntry.otherCardClip;
    var otherObs = obsEntry.otherObs;
    var tcx = (cb[0] + cb[2]) / 2, tcy = (cb[1] + cb[3]) / 2;
    var bcx = (bb[0] + bb[2]) / 2, bcy = (bb[1] + bb[3]) / 2;
    var ballObs = [], innerAvoid = obsEntry.otherCardInner.slice();
    for (var j = 0; j < rows.length; j++) {
      if (rows[j] === it) continue;
      ballObs.push(rowBallInsets[j]);
      innerAvoid.push(rowBallInnerAvoids[j]);
    }
    var ownInners = [insetBox(bb, 1.0), insetBox(cb, 1.0)];
    var hardObs = otherObs.concat(ballObs);
    if (cv) hardObs = hardObs.concat(wallBoxes);

    var insideCv = function (p) {
      return !cv || (p.x >= cv[0] && p.x <= cv[2] && p.y >= cv[1] && p.y <= cv[3]);
    };
    /* 起点候选：编号球边框，排除落在其它卡片/编号球内部的点 */
    var sAll = metroBorderCandidates(bb, tcx, tcy);
    var sCands = [];
    for (var si0 = 0; si0 < sAll.length && sCands.length < 5; si0++) {
      if (!ptInBoxes(sAll[si0].x, sAll[si0].y, innerAvoid)) sCands.push(sAll[si0]);
    }
    if (!sCands.length) sCands = sAll.slice(0, 3);
    /* 终点候选：只用目标卡「真实边框」且在画布可见范围内的点——被画布边缘裁掉的那条边不作连接点 */
    var tAll = metroBorderCandidates(cbFull, bcx, bcy);
    var tRaw = [];
    for (var ti0 = 0; ti0 < tAll.length; ti0++) {
      if (insideCv(tAll[ti0]) && !ptInBoxes(tAll[ti0].x, tAll[ti0].y, innerAvoid)) tRaw.push(tAll[ti0]);
    }
    if (!tRaw.length) for (var ti1 = 0; ti1 < tAll.length; ti1++) if (insideCv(tAll[ti1])) tRaw.push(tAll[ti1]);
    if (!tRaw.length) continue;
    var tCands = tRaw.slice(0, 12).map(function (p, i) {
      var crowd = 0;
      for (var u = 0; u < usedPorts.length; u++) {
        var d = Math.hypot(usedPorts[u].x - p.x, usedPorts[u].y - p.y);
        if (d < 12) crowd += (12 - d);
      }
      return { p: p, k: crowd * 14 + i * 0.4 };
    }).sort(function (x, y) { return x.k - y.k; }).slice(0, 8).map(function (x) { return x.p; });

    /* 编号球在画布左侧的侧栏列内 → 侧栏优先：先沿侧栏竖直走到空白处，再横向进画布接到卡片真实边缘 */
    var ballInRail = !!(cv && bb[0] < cv[0] && bb[2] <= cv[0] + 0.5);
    var railX = cv ? Math.min(Math.max(bb[2] + 2, bb[2] + 1), cv[0] - 1) : bb[2] + 2;

    /* 通道坐标：两端中廊、目标卡上下/右侧、沿途每张卡片的外侧走廊、外圈包络 */
    var chanXs = dedupeNums([bb[2] + 12, (bcx + tcx) / 2, (bcx + tcx) / 2 - 20, (bcx + tcx) / 2 + 20, cb[2] + 3], 2);
    for (var oi = 0; oi < otherObs.length && chanXs.length < 14; oi++) {
      chanXs = dedupeNums(chanXs.concat([otherObs[oi][0] - 3, otherObs[oi][2] + 3]), 2);
    }
    var chanYs = dedupeNums([bcy, (bcy + tcy) / 2, (bcy + tcy) / 2 - 20, (bcy + tcy) / 2 + 20, cb[1] - 9, cb[3] + 9], 2);
    for (var oj = 0; oj < otherObs.length && chanYs.length < 20; oj++) {
      chanYs = dedupeNums(chanYs.concat([otherObs[oj][1] - 3, otherObs[oj][3] + 3]), 2);
    }
    var topEnv = cb[1] - 20, botEnv = cb[3] + 20;
    for (var oi2 = 0; oi2 < otherObs.length; oi2++) {
      if (otherObs[oi2][1] < topEnv) topEnv = otherObs[oi2][1];
      if (otherObs[oi2][3] > botEnv) botEnv = otherObs[oi2][3];
    }
    chanYs = dedupeNums(chanYs.concat([topEnv - 14, botEnv + 14]), 2);

    function crowdOf(p) {
      var c = 0;
      for (var u = 0; u < usedPorts.length; u++) {
        var d = Math.hypot(usedPorts[u].x - p.x, usedPorts[u].y - p.y);
        if (d < 12) c += (12 - d) * 0.35;
      }
      return c;
    }
    /* 每个候选端口的拥挤度在本球内不变（usedPorts 直到选完才追加），预计算一次复用 */
    var sCrowds = [], tCrowds = [];
    for (var scI = 0; scI < sCands.length; scI++) sCrowds.push(crowdOf(sCands[scI]));
    for (var tcI = 0; tcI < tCands.length; tcI++) tCrowds.push(crowdOf(tCands[tcI]));

    var best = null, bestS = null, bestT = null, bestScore = Infinity, bestBendsVal = 0;
    function tryCandidate(pts, b, crowd, avoidDrawn) {
      var base = pathLength(pts) + b * bendPen + crowd;
      if (base >= bestScore) return false;
      if (!polyClearFast(pts, hardObs, ownInners, avoidDrawn ? drawnSegs : null, minSep)) return false;
      var score = base + hugLenOf(pts, cb) * 2.5;
      if (score >= bestScore) return false;
      bestScore = score; best = pts; bestBendsVal = b;
      bestS = { x: pts[0][0], y: pts[0][1] };
      bestT = { x: pts[pts.length - 1][0], y: pts[pts.length - 1][1] };
      return true;
    }

    /* 快速通道：直线与 L 形（不跨线）。正交候选的 pathLength ≥ 曼哈顿距离（浮点误差 1e-6 容差内），
       cx/crowd 下界已达 bestScore 时直接跳过构造点数组与 pathLength */
    for (var si = 0; si < 4 && si < sCands.length; si++) {
      var s = sCands[si];
      for (var ti = 0; ti < 4 && ti < tCands.length; ti++) {
        var t = tCands[ti];
        var crowd = sCrowds[si] + tCrowds[ti];
        if (bendPen >= 0 && crowd >= bestScore) continue;
        var dxST = t.x - s.x, dyST = t.y - s.y;
        if (Math.hypot(dxST, dyST) + crowd < bestScore) tryCandidate([[s.x, s.y], [t.x, t.y]], 0, crowd, true);
        var manST = Math.abs(dxST) + Math.abs(dyST);
        if (manST + bendPen + crowd < bestScore + 1e-6) {
          tryCandidate([[s.x, s.y], [t.x, s.y], [t.x, t.y]], 1, crowd, true);
          tryCandidate([[s.x, s.y], [s.x, t.y], [t.x, t.y]], 1, crowd, true);
        }
      }
    }
    /* 通道 + 侧栏优先模板：先不跨线，仍无合法解再允许跨线（由拱桥跨越），全程硬避让卡片与编号球 */
    if (!(best && bestBendsVal === 0)) {
      for (var pass = 0; pass < 2; pass++) {
        var avoidD = pass === 0;
        for (var si2 = 0; si2 < 3 && si2 < sCands.length; si2++) {
          var s2 = sCands[si2];
          var stSx = s2.x + s2.nx * 10, stSy = s2.y + s2.ny * 10;
          for (var ti2 = 0; ti2 < 6 && ti2 < tCands.length; ti2++) {
            var t2 = tCands[ti2];
            var cr = sCrowds[si2] + tCrowds[ti2];
            var man2 = Math.abs(t2.x - s2.x) + Math.abs(t2.y - s2.y);
            var bound2 = man2 + 2 * bendPen + cr;
            var bound3 = man2 + 3 * bendPen + cr;
            /* 斜尾模板（末段直接连 t2 可能非正交）用欧氏距离下界，正交模板用曼哈顿下界 */
            var bound3d = Math.hypot(t2.x - s2.x, t2.y - s2.y) + 3 * bendPen + cr;
            if (bound2 >= bestScore + 1e-6 && bound3 >= bestScore + 1e-6 && bound3d >= bestScore + 1e-6) continue;
            var stEx = t2.x + t2.nx * 10, stEy = t2.y + t2.ny * 10;
            if (bound2 < bestScore + 1e-6) {
              tryCandidate([[s2.x, s2.y], [stSx, stSy], [stEx, stSy], [stEx, stEy], [t2.x, t2.y]], 2, cr, avoidD);
              tryCandidate([[s2.x, s2.y], [stSx, stSy], [stSx, stEy], [stEx, stEy], [t2.x, t2.y]], 2, cr, avoidD);
            }
            for (var cxI = 0; cxI < chanXs.length; cxI++) {
              var cx = chanXs[cxI];
              if (bound2 < bestScore + 1e-6) tryCandidate([[s2.x, s2.y], [cx, s2.y], [cx, t2.y], [t2.x, t2.y]], 2, cr, avoidD);
              if (bound3d < bestScore + 1e-6) tryCandidate([[s2.x, s2.y], [stSx, stSy], [cx, stSy], [cx, stEy], [t2.x, t2.y]], 3, cr, avoidD);
            }
            for (var cyI = 0; cyI < chanYs.length; cyI++) {
              var cy = chanYs[cyI];
              if (bound2 < bestScore + 1e-6) tryCandidate([[s2.x, s2.y], [s2.x, cy], [t2.x, cy], [t2.x, t2.y]], 2, cr, avoidD);
              if (ballInRail && bound3 < bestScore + 1e-6) {
                /* 侧栏优先：球 → 侧栏通道(railX) → 沿侧栏到空白高度 cy → 横向进画布 → 卡片真实边缘 */
                tryCandidate([[s2.x, s2.y], [railX, s2.y], [railX, cy], [t2.x, cy], [t2.x, t2.y]], 3, cr, avoidD);
              }
            }
          }
        }
        if (best) break;
      }
    }

    /* 兜底：世界网格多源 A*（用裁剪后的卡片障碍 + 真实可见边框端口），仍保证不穿卡 */
    if (!best) {
      try {
        var cardClipWorld = cardClip.map(toWorldBox);
        var gg = getMetroGrid(cardClipWorld, 8);
        var ballW = toWorldBox(bb), cardWFull = toWorldBox(cbFull), cardWClip = toWorldBox(cb);
        var cvW = cv ? [(cv[0] - vm.originX) / zoom, (cv[1] - vm.originY) / zoom, (cv[2] - vm.originX) / zoom, (cv[3] - vm.originY) / zoom] : null;
        var mS = metroBorderCandidates(ballW, (cardWClip[0] + cardWClip[2]) / 2, (cardWClip[1] + cardWClip[3]) / 2).slice(0, 8);
        var mTAll = metroBorderCandidates(cardWFull, (ballW[0] + ballW[2]) / 2, (ballW[1] + ballW[3]) / 2);
        var mT = [];
        for (var mi = 0; mi < mTAll.length && mT.length < 8; mi++) {
          var mp = mTAll[mi];
          if (!cvW || (mp.x >= cvW[0] && mp.x <= cvW[2] && mp.y >= cvW[1] && mp.y <= cvW[3])) mT.push(mp);
        }
        var haloW = otherCardClip.map(function (b) { return toWorldBox(clipBoxTo(expandBox(b, obsPad), cv)); });
        var mr = searchMetroMulti(gg, mS, mT, {
          stub: 10 / zoom, minSep: minSep / zoom, bendPenalty: bendPen / zoom, crossPenalty: 10 / zoom,
          haloBoxes: haloW, drawnSegs: null,
          extraInners: [insetBox(ballW, 0.3)].concat(wallBoxes.map(toWorldBox)),
        });
        if (mr) {
          best = mr.pts.map(function (p) { return [p[0] * zoom + vm.originX, p[1] * zoom + vm.originY]; });
          bestS = { x: best[0][0], y: best[0][1] };
          bestT = { x: best[best.length - 1][0], y: best[best.length - 1][1] };
          bestBendsVal = countBends(mr.pts);
        }
      } catch (_) {}
    }
    /* 不存在任何不穿卡/不压球的路径：宁可不画，也绝不穿卡（不再有任何未校验的直线兜底） */
    if (!best) continue;

    var sUse = bestS || { x: best[0][0], y: best[0][1] };
    var tUse = bestT || { x: best[best.length - 1][0], y: best[best.length - 1][1] };
    var built = buildMetroD(best, Number.isFinite(o.radius) ? o.radius : 8, prevPolysS, Number.isFinite(o.hopR) ? o.hopR : 5.8, cardScreenInners);
    prevPolysS.push(built.dense);
    for (var dI = 0; dI < best.length - 1; dI++) {
      drawnSegs.push([best[dI][0], best[dI][1], best[dI + 1][0], best[dI + 1][1]]);
    }
    usedPorts.push(sUse, tUse);
    out.push({
      noteId: it.noteId,
      color: it.color,
      d: built.d,
      dense: built.dense,
      points: best,
      fromPt: { x: sUse.x, y: sUse.y },
      toPt: { x: tUse.x, y: tUse.y },
      bends: bestBendsVal,
      hops: built.hops,
    });
  }
  return out;
}
