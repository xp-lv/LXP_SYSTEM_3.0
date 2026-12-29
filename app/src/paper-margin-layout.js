/* 切片 12（DC12-2 / IC12-2）：右侧标记排版、贝塞尔连线与悬停命中的纯函数（零 DOM 依赖） */

function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

function roundTenth(v) { return Math.round(v * 10) / 10; }

/* 将输入项排布到右侧栏纵向像素：
   - visible !== false 的项按 (centerYPx, id) 升序；
   - 期望顶 = clamp(centerY - H/2, 4, max(4, railH - H - 4))；
   - 顺序防重叠微调，末尾越界时从后往前回推压缩；
   - visible === false 的项返回 topPx:0, visible:false。 */
export function computeMarginMarkerLayout(inputItems, opts) {
  var o = opts || {};
  var railH = Number(o.railHeightPx);
  if (!Number.isFinite(railH) || railH < 0) railH = 0;
  var H = Number(o.markerHeightPx);
  if (!Number.isFinite(H) || H <= 0) H = 30;
  var gap = Number(o.gapPx);
  if (!Number.isFinite(gap) || gap < 0) gap = 4;
  var minTop = 4;
  var maxTop = Math.max(minTop, railH - H - 4);

  var items = Array.isArray(inputItems) ? inputItems : [];
  var vis = [];
  var hidden = [];
  for (var i = 0; i < items.length; i++) {
    var it = items[i];
    if (!it || typeof it !== 'object') continue;
    var id = it.id;
    if (it.visible === false) {
      hidden.push({ id: id, topPx: 0, visible: false });
    } else {
      var cy = Number(it.centerYPx);
      if (!Number.isFinite(cy)) cy = 0;
      vis.push({ id: id, cy: cy });
    }
  }
  vis.sort(function (a, b) {
    if (a.cy !== b.cy) return a.cy - b.cy;
    var sa = String(a.id), sb = String(b.id);
    if (sa < sb) return -1;
    if (sa > sb) return 1;
    return 0;
  });
  var orderIds = vis.map(function (v) { return v.id; });
  var tops = [];
  var prevBottom = -Infinity;
  for (var j = 0; j < vis.length; j++) {
    var want = clamp(vis[j].cy - H / 2, minTop, maxTop);
    var top = (j === 0) ? want : Math.max(want, prevBottom + gap);
    tops.push(top);
    prevBottom = top + H;
  }
  if (tops.length && tops[tops.length - 1] > maxTop) {
    var cap = maxTop;
    for (var k = tops.length - 1; k >= 0; k--) {
      if (tops[k] > cap) tops[k] = cap;
      if (tops[k] < minTop) tops[k] = minTop;
      cap = tops[k] - H - gap;
    }
  }
  var markers = [];
  for (var m = 0; m < vis.length; m++) {
    markers.push({ id: vis[m].id, topPx: roundTenth(tops[m]), visible: true });
  }
  for (var h = 0; h < hidden.length; h++) markers.push(hidden[h]);
  return { markers: markers, orderIds: orderIds };
}

/* 避障正交折线路由（0A D-77 纯函数）：
   - source / target 支持点 {x,y} 或外框 {x1,y1,x2,y2}（外框模式下自动在各边生成多个候选端点，避开狭窄卡缝）；
   - obstacles 为需避开的其它便利贴外框列表（不含目标便利贴本身），线段与每个障碍矩形距离 ≥ clearancePx（默认 24px = 1 格）。
   - 算法：障碍按 clearancePx 膨胀 → 收集起止候选点坐标、膨胀障碍边坐标与外圈绕行边界构成 Hanan 网格 →
     多源多目标二叉堆 Dijkstra（每步只走不进入任何膨胀障碍内部的横/竖相邻格边）→ 一次求得既连通又满足 ≥1 格间距的最短正交折线。
   - 返回 { points: [[x,y],...]（精确浮点点列）, d: 'M x y L ...'（正交折线 SVG 路径） }；不改入参。 */
export function computeAvoidingLinkPath(source, target, obstacles, opts) {
  var o = opts || {};
  var clear = Number(o.clearancePx);
  if (!Number.isFinite(clear) || clear < 0) clear = 24;
  function toBox(v, fbX, fbY) {
    if (Array.isArray(v) && v.length === 4) {
      var ax = Number(v[0]), ay = Number(v[1]), bx = Number(v[2]), by = Number(v[3]);
      if ([ax, ay, bx, by].every(Number.isFinite)) return { x1: Math.min(ax, bx), y1: Math.min(ay, by), x2: Math.max(ax, bx), y2: Math.max(ay, by) };
    }
    if (v && typeof v === 'object') {
      if (v.x1 != null && v.y1 != null && v.x2 != null && v.y2 != null) {
        var x1 = Number(v.x1), y1 = Number(v.y1), x2 = Number(v.x2), y2 = Number(v.y2);
        if ([x1, y1, x2, y2].every(Number.isFinite)) return { x1: Math.min(x1, x2), y1: Math.min(y1, y2), x2: Math.max(x1, x2), y2: Math.max(y1, y2) };
      }
      var x = Number(v.x), y = Number(v.y);
      if (Number.isFinite(x) && Number.isFinite(y)) return { x1: x, y1: y, x2: x, y2: y };
    }
    return { x1: fbX, y1: fbY, x2: fbX, y2: fbY };
  }
  var sb = toBox(source, 0, 0);
  var tb = toBox(target, sb.x2, sb.y1);
  var sw = sb.x2 - sb.x1, sh = sb.y2 - sb.y1;
  var tw = tb.x2 - tb.x1, th = tb.y2 - tb.y1;

  var boxes = [];
  if (Array.isArray(obstacles)) {
    for (var i = 0; i < obstacles.length; i++) {
      var b = toBox(obstacles[i], NaN, NaN);
      if (!Number.isFinite(b.x1) || !Number.isFinite(b.y1)) continue;
      var bw = b.x2 - b.x1, bh = b.y2 - b.y1;
      if (bw <= 1e-6 || bh <= 1e-6) continue;
      boxes.push({ x1: b.x1 - clear, y1: b.y1 - clear, x2: b.x2 + clear, y2: b.y2 + clear });
    }
  }

  /* 可选软线避让（默认关闭）：已画好的正交线段列表 [[x1,y1,x2,y2],...]，
     让后续线在网格中拥有偏移 laneGapPx 的平行通道并对重叠边加收惩罚，避免多条线完全重合 */
  var softSegs = [];
  var laneGap = Number(o.laneGapPx);
  if (!Number.isFinite(laneGap) || laneGap < 4) laneGap = 16;
  var softPen = Number(o.softPenalty);
  if (!Number.isFinite(softPen) || softPen < 0) softPen = 10;
  if (Array.isArray(o.softSegments)) {
    for (var ss = 0; ss < o.softSegments.length; ss++) {
      var sg = o.softSegments[ss];
      if (Array.isArray(sg) && sg.length >= 4 &&
          [sg[0], sg[1], sg[2], sg[3]].every(function (v) { return Number.isFinite(Number(v)); })) {
        softSegs.push([Number(sg[0]), Number(sg[1]), Number(sg[2]), Number(sg[3])]);
      }
    }
  }
  function softOverlapLen(ax, ay, bx, by) {
    var total = 0;
    for (var k = 0; k < softSegs.length; k++) {
      var s = softSegs[k];
      if (ay === by && s[1] === s[3] && Math.abs(ay - s[1]) < 1e-4) {
        var l = Math.min(Math.max(ax, bx), Math.max(s[0], s[2])) - Math.max(Math.min(ax, bx), Math.min(s[0], s[2]));
        if (l > 0) total += l;
      } else if (ax === bx && s[0] === s[2] && Math.abs(ax - s[0]) < 1e-4) {
        var lv = Math.min(Math.max(ay, by), Math.max(s[1], s[3])) - Math.max(Math.min(ay, by), Math.min(s[1], s[3]));
        if (lv > 0) total += lv;
      }
    }
    return total;
  }

  function inInterior(px, py, pad) {
    var eps = 1e-6 + (pad || 0);
    for (var j = 0; j < boxes.length; j++) {
      var b = boxes[j];
      if (px > b.x1 - eps && px < b.x2 + eps && py > b.y1 - eps && py < b.y2 + eps) return true;
    }
    return false;
  }

  // 源侧候选点：优先靠目标一侧的边，再加其它边若干点，均不落在任何膨胀障碍内部
  var starts = [];
  var sxMid = (sb.x1 + sb.x2) / 2, syMid = (sb.y1 + sb.y2) / 2;
  var candS = [];
  if (sw > 1e-6 || sh > 1e-6) {
    var yFr = [0.5, 0.2, 0.8], xFr = [0.5, 0.2, 0.8];
    for (var k = 0; k < 3; k++) {
      candS.push({ x: sb.x2, y: sb.y1 + sh * yFr[k], d: Math.abs(sb.x2 - (tb.x1 + tb.x2) / 2) });
      candS.push({ x: sb.x1, y: sb.y1 + sh * yFr[k], d: Math.abs(sb.x1 - (tb.x1 + tb.x2) / 2) + 1 });
      candS.push({ x: sb.x1 + sw * xFr[k], y: sb.y1, d: Math.abs(sb.y1 - syMid) + 5 });
      candS.push({ x: sb.x1 + sw * xFr[k], y: sb.y2, d: Math.abs(sb.y2 - syMid) + 5 });
    }
    candS.sort(function (a, b) { return a.d - b.d; });
  } else {
    candS.push({ x: sxMid, y: syMid, d: 0 });
  }
  for (var cs = 0; cs < candS.length; cs++) {
    var sp = candS[cs];
    if (!inInterior(sp.x, sp.y, 0)) starts.push(sp);
  }
  if (!starts.length) starts.push({ x: sxMid, y: syMid });

  // 目标侧候选端点：上下左右四边各 3 点（都恰在目标便利贴边界上）
  var goals = [];
  if (tw > 1e-6 || th > 1e-6) {
    var fr = [0.5, 0.2, 0.8];
    for (var q = 0; q < 3; q++) {
      goals.push({ x: tb.x1, y: tb.y1 + th * fr[q] });
      goals.push({ x: tb.x2, y: tb.y1 + th * fr[q] });
      goals.push({ x: tb.x1 + tw * fr[q], y: tb.y1 });
      goals.push({ x: tb.x1 + tw * fr[q], y: tb.y2 });
    }
  } else {
    goals.push({ x: tb.x1, y: tb.y1 });
  }
  // 优先选不靠障碍禁区的目标点先加入（Dijkstra 弹出顺序按真实距离决定，去重坐标即可）
  var goalSetPts = [];
  for (var gi = 0; gi < goals.length; gi++) {
    var gp = goals[gi];
    var dup = false;
    for (var gj = 0; gj < goalSetPts.length; gj++) {
      if (Math.abs(goalSetPts[gj].x - gp.x) < 1e-6 && Math.abs(goalSetPts[gj].y - gp.y) < 1e-6) { dup = true; break; }
    }
    var inSq = false;
    for (var bz = 0; bz < boxes.length; bz++) {
      var bb = boxes[bz];
      if (gp.x > bb.x1 + 1e-6 && gp.x < bb.x2 - 1e-6 && gp.y > bb.y1 + 1e-6 && gp.y < bb.y2 + 1e-6) { inSq = true; break; }
    }
    if (!dup && !inSq) goalSetPts.push(gp);
  }

  function stepOk(ax, ay, bx, by) {
    for (var j = 0; j < boxes.length; j++) {
      var b = boxes[j];
      if (ay === by) {
        if (ay <= b.y1 + 1e-7 || ay >= b.y2 - 1e-7) continue;
        if (Math.min(ax, bx) < b.x2 - 1e-7 && Math.max(ax, bx) > b.x1 + 1e-7) return false;
      } else if (ax === bx) {
        if (ax <= b.x1 + 1e-7 || ax >= b.x2 - 1e-7) continue;
        if (Math.min(ay, by) < b.y2 - 1e-7 && Math.max(ay, by) > b.y1 + 1e-7) return false;
      } else {
        return false;
      }
    }
    return true;
  }

  function formatResult(pts) {
    var outPts = [];
    for (var k = 0; k < pts.length; k++) {
      var p = [pts[k][0], pts[k][1]];
      var prev = outPts.length ? outPts[outPts.length - 1] : null;
      if (!prev || prev[0] !== p[0] || prev[1] !== p[1]) outPts.push(p);
    }
    var simp = [];
    for (var m = 0; m < outPts.length; m++) {
      simp.push(outPts[m]);
      while (simp.length >= 3) {
        var a = simp[simp.length - 3], b = simp[simp.length - 2], c = simp[simp.length - 1];
        if ((a[0] === b[0] && b[0] === c[0]) || (a[1] === b[1] && b[1] === c[1])) simp.splice(simp.length - 2, 1);
        else break;
      }
    }
    var parts = [];
    for (var qi = 0; qi < simp.length; qi++) {
      var fx = Number(simp[qi][0].toFixed(1)), fy = Number(simp[qi][1].toFixed(1));
      parts.push((qi === 0 ? 'M ' : 'L ') + fx + ' ' + fy);
    }
    return { points: simp, d: parts.join(' ') };
  }

  var xsRaw = [], ysRaw = [];
  for (var a = 0; a < starts.length; a++) { xsRaw.push(starts[a].x); ysRaw.push(starts[a].y); }
  for (var b = 0; b < goalSetPts.length; b++) { xsRaw.push(goalSetPts[b].x); ysRaw.push(goalSetPts[b].y); }
  var minOX = Infinity, minOY = Infinity, maxOX = -Infinity, maxOY = -Infinity;
  for (var g = 0; g < boxes.length; g++) {
    xsRaw.push(boxes[g].x1, boxes[g].x2);
    ysRaw.push(boxes[g].y1, boxes[g].y2);
    if (boxes[g].x1 < minOX) minOX = boxes[g].x1;
    if (boxes[g].x2 > maxOX) maxOX = boxes[g].x2;
    if (boxes[g].y1 < minOY) minOY = boxes[g].y1;
    if (boxes[g].y2 > maxOY) maxOY = boxes[g].y2;
  }
  if (isFinite(minOX)) {
    var ring = clear * 2 + 8;
    xsRaw.push(minOX - ring, maxOX + ring);
    ysRaw.push(minOY - ring, maxOY + ring);
  }
  /* 软线平行偏移通道：对已有线段的坐标两侧各补 laneGapPx 的候选网格线 */
  for (var so = 0; so < softSegs.length; so++) {
    var sg2 = softSegs[so];
    xsRaw.push(sg2[0] - laneGap, sg2[0] + laneGap);
    ysRaw.push(sg2[1] - laneGap, sg2[1] + laneGap);
  }
  xsRaw.sort(function (x, y) { return x - y; });
  ysRaw.sort(function (x, y) { return x - y; });
  var xs = [], ys = [];
  for (var xi = 0; xi < xsRaw.length; xi++) if (!xs.length || Math.abs(xsRaw[xi] - xs[xs.length - 1]) > 1e-5) xs.push(xsRaw[xi]);
  for (var yi = 0; yi < ysRaw.length; yi++) if (!ys.length || Math.abs(ysRaw[yi] - ys[ys.length - 1]) > 1e-5) ys.push(ysRaw[yi]);

  function findX(x) { for (var i = 0; i < xs.length; i++) if (Math.abs(xs[i] - x) < 1e-5) return i; return 0; }
  function findY(y) { for (var j = 0; j < ys.length; j++) if (Math.abs(ys[j] - y) < 1e-5) return j; return 0; }

  var nx = xs.length, ny = ys.length, total = nx * ny;
  var startIds = [];
  for (var s0 = 0; s0 < starts.length; s0++) {
    var sIdx = findX(starts[s0].x) * ny + findY(starts[s0].y);
    if (startIds.indexOf(sIdx) < 0) startIds.push(sIdx);
  }
  var isGoal = new Uint8Array(total);
  for (var g0 = 0; g0 < goalSetPts.length; g0++) isGoal[findX(goalSetPts[g0].x) * ny + findY(goalSetPts[g0].y)] = 1;

  var dist = new Float64Array(total), prev = new Int32Array(total), done = new Uint8Array(total);
  for (var d0 = 0; d0 < total; d0++) { dist[d0] = Infinity; prev[d0] = -1; }

  var heapN = [], heapP = [];
  function hPush(node, cost) {
    var i = heapN.length; heapN.push(node); heapP.push(cost);
    while (i > 0) {
      var p = (i - 1) >> 1;
      if (heapP[p] <= heapP[i]) break;
      var tn = heapN[p]; heapN[p] = heapN[i]; heapN[i] = tn;
      var tp = heapP[p]; heapP[p] = heapP[i]; heapP[i] = tp;
      i = p;
    }
  }
  function hPop() {
    if (!heapN.length) return -1;
    var topN = heapN[0], lastN = heapN.pop(), lastP = heapP.pop();
    if (heapN.length) {
      heapN[0] = lastN; heapP[0] = lastP;
      var i = 0, n = heapN.length;
      while (true) {
        var l = i * 2 + 1, r = l + 1, m = i;
        if (l < n && heapP[l] < heapP[m]) m = l;
        if (r < n && heapP[r] < heapP[m]) m = r;
        if (m === i) break;
        var tn = heapN[m]; heapN[m] = heapN[i]; heapN[i] = tn;
        var tp = heapP[m]; heapP[m] = heapP[i]; heapP[i] = tp;
        i = m;
      }
    }
    return topN;
  }

  for (var st = 0; st < startIds.length; st++) { dist[startIds[st]] = 0; hPush(startIds[st], 0); }
  var foundGoal = -1;
  while (heapN.length) {
    var cur = hPop();
    if (cur < 0 || done[cur]) continue;
    done[cur] = 1;
    if (isGoal[cur]) { foundGoal = cur; break; }
    var cx = (cur / ny) | 0, cy = cur - cx * ny;
    var ax = xs[cx], ay = ys[cy];
    var nb = [];
    if (cx + 1 < nx) nb.push([cx + 1, cy]);
    if (cx - 1 >= 0) nb.push([cx - 1, cy]);
    if (cy + 1 < ny) nb.push([cx, cy + 1]);
    if (cy - 1 >= 0) nb.push([cx, cy - 1]);
    for (var ni = 0; ni < nb.length; ni++) {
      var tx2 = nb[ni][0], ty2 = nb[ni][1];
      if (!stepOk(ax, ay, xs[tx2], ys[ty2])) continue;
      var idx = tx2 * ny + ty2;
      if (done[idx]) continue;
      var stepLen = Math.abs(xs[tx2] - ax) + Math.abs(ys[ty2] - ay);
      var nd = dist[cur] + stepLen + (softSegs.length ? softOverlapLen(ax, ay, xs[tx2], ys[ty2]) * softPen : 0);
      if (nd < dist[idx] - 1e-9) {
        dist[idx] = nd; prev[idx] = cur; hPush(idx, nd);
      }
    }
  }

  if (foundGoal < 0) {
    return formatResult([[starts[0].x, starts[0].y], [goalSetPts[0].x, starts[0].y], [goalSetPts[0].x, goalSetPts[0].y]]);
  }
  var chain = [];
  var walk = foundGoal;
  while (walk >= 0) {
    var wx = (walk / ny) | 0, wy = walk - wx * ny;
    chain.push([xs[wx], ys[wy]]);
    if (prev[walk] < 0) break;
    walk = prev[walk];
  }
  chain.reverse();
  return formatResult(chain);
}

/* 数学命中：返回包含点 (xPx, yPx)（边界含等号）的最小面积 box id，同面积按传入顺序先者，无命中 null */
export function computeHoverTargetAt(boxes, xPx, yPx) {
  if (!Array.isArray(boxes)) return null;
  var px = Number(xPx), py = Number(yPx);
  if (!Number.isFinite(px) || !Number.isFinite(py)) return null;
  var bestId = null;
  var bestArea = Infinity;
  for (var i = 0; i < boxes.length; i++) {
    var b = boxes[i];
    if (!b || typeof b !== 'object') continue;
    var x1 = Math.min(Number(b.x1), Number(b.x2));
    var x2 = Math.max(Number(b.x1), Number(b.x2));
    var y1 = Math.min(Number(b.y1), Number(b.y2));
    var y2 = Math.max(Number(b.y1), Number(b.y2));
    if (!Number.isFinite(x1) || !Number.isFinite(x2) || !Number.isFinite(y1) || !Number.isFinite(y2)) continue;
    if (px < x1 || px > x2 || py < y1 || py > y2) continue;
    var area = (x2 - x1) * (y2 - y1);
    if (area < bestArea) {
      bestArea = area;
      bestId = b.id;
    }
  }
  return bestId;
}
