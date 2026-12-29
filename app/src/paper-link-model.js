/**
 * paper-link-model.js · 便利贴关系连线的纯数据模型（切片 2 S12/S13）
 * ------------------------------------------------------------
 * 零 DOM、零副作用：给定便利贴矩形/画布视图与连线列表，计算：
 *   - 便利贴在画布视口中的矩形（stickyRect）
 *   - 连线两端位于两条相对边上的锚点、贝塞尔控制点、SVG path、中点
 *   - 指针落点命中与落点合法性（自己/空白/已删/已收起）
 *   - 重复连线判定
 *   - 一端收起/对端删除时的隐藏关系徽标计数
 *   - 可见连线的渲染模型（SVG 渲染与单测共用）
 *   - 连续慢帧的性能降级判定
 * 颜色只用于界面区分，不入文件（DP-07）。
 */
export const LINK_TYPES = ['supports', 'refutes', 'extends', 'depends', 'cites'];
export const LINK_LABEL_MAX = 200;
export const LINK_TYPE_META = {
  supports: { label: '支持', color: '#4CC38A' },   /* 绿 */
  refutes: { label: '反驳', color: '#E06C75' },    /* 红 */
  extends: { label: '延伸', color: '#6FA8DC' },    /* 蓝 */
  depends: { label: '依赖', color: '#D9A13E' },    /* 橙 */
  cites: { label: '引用', color: '#9AA3B2' },      /* 灰 */
};

function clampNum(n, a, b) {
  return Math.max(a, Math.min(b, n));
}

function numOr(n, fallback) {
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

function normRect(r) {
  if (!r || typeof r !== 'object') {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  var left = numOr(r.left, numOr(r.x, 0));
  var top = numOr(r.top, numOr(r.y, 0));
  var width = numOr(r.width, numOr(r.w, numOr(r.right, left) - left));
  var height = numOr(r.height, numOr(r.h, numOr(r.bottom, top) - top));
  if (width < 0) width = 0;
  if (height < 0) height = 0;
  return { left: left, top: top, right: left + width, bottom: top + height, width: width, height: height };
}

function fmtCoord(n) {
  var v = Number.isFinite(n) ? Math.round(n * 100) / 100 : 0;
  if (Object.is(v, -0)) v = 0;
  return String(v);
}

function toExpandedSet(expandedIds) {
  if (expandedIds instanceof Set) return expandedIds;
  if (Array.isArray(expandedIds)) return new Set(expandedIds);
  if (expandedIds && typeof expandedIds === 'object') {
    var out = new Set();
    Object.keys(expandedIds).forEach(function (k) { if (expandedIds[k]) out.add(k); });
    return out;
  }
  return new Set();
}

/* 格坐标便利贴 -> 画布视口坐标矩形（相对 #plrCanvas 左上角） */
export function stickyRect(st, view, cell) {
  var c = cell == null ? 24 : cell;
  var v = view || {};
  var x = numOr(v.x, 0);
  var y = numOr(v.y, 0);
  var zoom = numOr(v.zoom, 1);
  if (zoom <= 0) zoom = 1;
  var s = st || {};
  var left = x + numOr(s.x, 0) * c * zoom;
  var top = y + numOr(s.y, 0) * c * zoom;
  var width = Math.max(0, numOr(s.w, 0)) * c * zoom;
  var height = Math.max(0, numOr(s.h, 0)) * c * zoom;
  return { left: left, top: top, right: left + width, bottom: top + height, width: width, height: height };
}

/* 从 from 边框到 to 边框的锚点与控制点：按中心偏移选择水平/垂直相对边，
   锚点落在相对边上（另一坐标取中心并钳在边内），控制点沿边法线拉出。 */
export function linkEndpoints(fromRect, toRect) {
  var a = normRect(fromRect);
  var b = normRect(toRect);
  var acx = (a.left + a.right) / 2;
  var acy = (a.top + a.bottom) / 2;
  var bcx = (b.left + b.right) / 2;
  var bcy = (b.top + b.bottom) / 2;
  var dx = bcx - acx;
  var dy = bcy - acy;
  if (Math.abs(dy) > Math.abs(dx)) {
    var down = dy >= 0;
    var vy1 = down ? a.bottom : a.top;
    var vy2 = down ? b.top : b.bottom;
    var vx1 = clampNum(acx, a.left, a.right);
    var vx2 = clampNum(bcx, b.left, b.right);
    var vbend = Math.max(24, Math.abs(vy2 - vy1) * 0.4);
    var vdir = down ? 1 : -1;
    return {
      x1: vx1, y1: vy1, x2: vx2, y2: vy2,
      c1x: vx1, c1y: vy1 + vdir * vbend,
      c2x: vx2, c2y: vy2 - vdir * vbend,
    };
  }
  var rightward = dx >= 0;
  var hx1 = rightward ? a.right : a.left;
  var hx2 = rightward ? b.left : b.right;
  var hy1 = clampNum(acy, a.top, a.bottom);
  var hy2 = clampNum(bcy, b.top, b.bottom);
  var hbend = Math.max(24, Math.abs(hx2 - hx1) * 0.4);
  var hdir = rightward ? 1 : -1;
  return {
    x1: hx1, y1: hy1, x2: hx2, y2: hy2,
    c1x: hx1 + hdir * hbend, c1y: hy1,
    c2x: hx2 - hdir * hbend, c2y: hy2,
  };
}

function pathDFromEndpoints(g) {
  return 'M' + fmtCoord(g.x1) + ' ' + fmtCoord(g.y1) +
    ' C' + fmtCoord(g.c1x) + ' ' + fmtCoord(g.c1y) + ' ' +
    fmtCoord(g.c2x) + ' ' + fmtCoord(g.c2y) + ' ' +
    fmtCoord(g.x2) + ' ' + fmtCoord(g.y2);
}

function midpointFromEndpoints(g) {
  /* 三次贝塞尔 t=0.5：0.125 P0 + 0.375 P1 + 0.375 P2 + 0.125 P3 */
  return {
    x: 0.125 * g.x1 + 0.375 * g.c1x + 0.375 * g.c2x + 0.125 * g.x2,
    y: 0.125 * g.y1 + 0.375 * g.c1y + 0.375 * g.c2y + 0.125 * g.y2,
  };
}

export function linkPathD(fromRect, toRect) {
  return pathDFromEndpoints(linkEndpoints(fromRect, toRect));
}

export function linkMidpoint(fromRect, toRect) {
  return midpointFromEndpoints(linkEndpoints(fromRect, toRect));
}

/* 指针命中当前展开的便利贴（重叠取 z 最大）；未命中返回 null */
export function hitTestSticky(point, stickies, view, cell) {
  if (!point || !Array.isArray(stickies)) return null;
  var px = point.x;
  var py = point.y;
  if (typeof px !== 'number' || typeof py !== 'number' || !Number.isFinite(px) || !Number.isFinite(py)) return null;
  var bestId = null;
  var bestZ = -Infinity;
  for (var i = 0; i < stickies.length; i++) {
    var st = stickies[i];
    if (!st) continue;
    var noteId = st.noteId != null ? st.noteId : st.id;
    if (noteId == null) continue;
    if (st.open === false) continue;
    var rect = stickyRect(st, view, cell);
    if (px < rect.left || px > rect.right || py < rect.top || py > rect.bottom) continue;
    var z = numOr(st.z, 0);
    if (z > bestZ) { bestZ = z; bestId = noteId; }
  }
  return bestId;
}

/* 落点合法性：先空白，再已删（missing），再自己，再已收起（closed），其余合法 */
export function validateDropTarget(input) {
  var inp = input || {};
  var toId = inp.toId;
  if (toId == null || toId === '') return { ok: false, code: 'blank' };
  var notes = Array.isArray(inp.notes) ? inp.notes : [];
  var exists = false;
  for (var i = 0; i < notes.length; i++) {
    if (notes[i] && notes[i].id === toId) { exists = true; break; }
  }
  if (!exists) return { ok: false, code: 'missing' };
  if (inp.fromId === toId) return { ok: false, code: 'self' };
  var stickies = inp.stickies;
  var stickyList = Array.isArray(stickies) ? stickies
    : (stickies && typeof stickies === 'object'
      ? Object.keys(stickies).map(function (k) {
        var val = stickies[k];
        if (val && typeof val === 'object') return val.noteId != null ? val : Object.assign({ noteId: k }, val);
        return { noteId: k, open: !!val };
      })
      : []);
  var open = false;
  for (var j = 0; j < stickyList.length; j++) {
    var s = stickyList[j];
    if (!s) continue;
    var sid = typeof s === 'string' ? s : (s.noteId != null ? s.noteId : s.id);
    if (sid !== toId) continue;
    if (typeof s === 'string') { open = true; break; }
    if (s.open !== false) { open = true; break; }
  }
  if (!open) return { ok: false, code: 'closed' };
  return { ok: true };
}

/* (from,to,type) 完全相同视为重复；方向相反是另一条 */
export function findDuplicateLink(links, input) {
  if (!Array.isArray(links)) return null;
  var inp = input || {};
  for (var i = 0; i < links.length; i++) {
    var l = links[i];
    if (!l) continue;
    if (l.from === inp.from && l.to === inp.to && l.type === inp.type) return l;
  }
  return null;
}

/* 已展开便利贴上被隐藏的关系（另一端收起/已删/悬空）：按 noteId 计数并列出对端 */
export function hiddenLinkBadges(links, expandedIds) {
  var expanded = toExpandedSet(expandedIds);
  var out = {};
  if (!Array.isArray(links)) return out;
  function add(noteId, link, otherId) {
    var entry = out[noteId];
    if (!entry) entry = out[noteId] = { count: 0, items: [] };
    entry.items.push({ linkId: link.id, otherId: otherId });
    entry.count = entry.items.length;
  }
  for (var i = 0; i < links.length; i++) {
    var l = links[i];
    if (!l) continue;
    var fe = expanded.has(l.from);
    var te = expanded.has(l.to);
    if (fe && !te) add(l.from, l, l.to);
    else if (te && !fe) add(l.to, l, l.from);
  }
  return out;
}

/* 可见连线渲染模型：两端都存在（rectsById）且都展开才画；同时返回隐藏徽标 */
export function buildLinkRenderModel(input) {
  var inp = input || {};
  var links = Array.isArray(inp.links) ? inp.links : [];
  var rectsById = inp.rectsById && typeof inp.rectsById === 'object' ? inp.rectsById : {};
  var expanded = toExpandedSet(inp.expandedIds);
  var selectedId = inp.selectedId || null;
  var out = [];
  for (var i = 0; i < links.length; i++) {
    var l = links[i];
    if (!l || l.from === l.to) continue;
    if (!expanded.has(l.from) || !expanded.has(l.to)) continue;
    var fromRect = rectsById[l.from];
    var toRect = rectsById[l.to];
    if (!fromRect || !toRect) continue;
    /* 一次求端点，同时得到路径与中点（300 条连线时每帧少算一半） */
    var endpoints = linkEndpoints(fromRect, toRect);
    out.push({
      id: l.id,
      from: l.from,
      to: l.to,
      type: l.type,
      label: typeof l.label === 'string' ? l.label : '',
      pending: !!l.pending,
      unsaved: !!l.unsaved,
      deleted: !!l.deleted,
      d: pathDFromEndpoints(endpoints),
      mid: midpointFromEndpoints(endpoints),
      selected: !!selectedId && l.id === selectedId,
    });
  }
  return { links: out, badges: hiddenLinkBadges(links, expanded) };
}

/* 性能降级判定：连续 badFrames 帧 frameMs > maxFrameMs 即降级；一帧达标清零；reset 恢复 */
export function createFrameMonitor(opts) {
  var o = opts || {};
  var badFrames = numOr(o.badFrames, 30);
  var maxFrameMs = numOr(o.maxFrameMs, 20);
  if (badFrames < 1) badFrames = 1;
  var bad = 0;
  var degraded = false;
  return {
    push: function (frameMs) {
      if (degraded) return true;
      if (typeof frameMs === 'number' && Number.isFinite(frameMs) && frameMs > maxFrameMs) bad++;
      else bad = 0;
      if (bad >= badFrames) degraded = true;
      return degraded;
    },
    reset: function () { bad = 0; degraded = false; },
    isDegraded: function () { return degraded; },
  };
}
