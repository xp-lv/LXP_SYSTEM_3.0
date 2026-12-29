/* shell-menu-model.js — L0/L1/L3 外壳菜单与世界页弹层的纯模型（零 DOM、零场景依赖）
   供 shell-menus.js、tree.js 与单元测试共用。所有数值计算都不读 window/document。 */

/* 弹层相对触发按钮的锚点定位：优先下方，左右夹取在视口内，下方高度不够时翻到上方 */
export function computeMenuPosition(anchorRect, panelSize, viewport, opts) {
  var o = opts || {};
  var ar = anchorRect || { left: 0, top: 0, right: 0, bottom: 0 };
  var vw = (viewport && viewport.width > 0) ? viewport.width : 1024;
  var vh = (viewport && viewport.height > 0) ? viewport.height : 768;
  var edge = Number.isFinite(o.edge) ? o.edge : 8;
  var gap = Number.isFinite(o.offset) ? o.offset : 6;
  var pw = (panelSize && panelSize.width > 0) ? panelSize.width : 240;
  var ph = (panelSize && panelSize.height > 0) ? panelSize.height : 200;
  var maxW = Math.max(0, vw - edge * 2);
  if (pw > maxW) pw = maxW;
  if (ph > Math.max(0, vh - edge * 2)) ph = Math.max(0, vh - edge * 2);

  var left = o.align === 'right' ? (ar.right - pw) : ar.left;
  var maxLeft = Math.max(edge, vw - edge - pw);
  left = Math.max(edge, Math.min(left, maxLeft));

  var below = ar.bottom + gap;
  var above = ar.top - gap - ph;
  var top, placement;
  if (below + ph <= vh - edge || above < edge) {
    top = below;
    placement = 'bottom';
    var maxTop = Math.max(edge, vh - edge - ph);
    if (top > maxTop) top = maxTop;
    if (top < edge) top = edge;
  } else {
    top = above;
    placement = 'top';
  }
  return { left: Math.round(left), top: Math.round(top), placement: placement };
}

/* 跨活跃任务树按标题搜索：排除已删除/放弃节点，返回 {node, root, trail}（trail 为祖先标题链） */
export function searchWorldTasks(treeRoots, query, limit) {
  var cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 25;
  var q = String(query == null ? '' : query).trim().toLowerCase();
  var out = [];
  function skipped(n) { return !!(n && (n.deleted || n.deletedAt || n.abandoned)); }
  function walk(n, root, trail, depth) {
    if (!n || out.length >= cap || skipped(n)) return;
    var title = String(n.title || '');
    var isMatch = q ? title.toLowerCase().indexOf(q) >= 0 : depth <= 1;
    if (isMatch && title) out.push({ node: n, root: root, trail: trail.slice() });
    if (out.length >= cap) return;
    var nextTrail = trail.concat([title]);
    var kids = Array.isArray(n.children) ? n.children : [];
    for (var i = 0; i < kids.length; i++) walk(kids[i], root, nextTrail, depth + 1);
  }
  var roots = Array.isArray(treeRoots) ? treeRoots : [];
  for (var r = 0; r < roots.length && out.length < cap; r++) {
    var rt = roots[r];
    if (rt && !skipped(rt)) walk(rt, rt, [], 0);
  }
  return out;
}

var CAM_BASE_R = 1900, CAM_MIN_R = 150, CAM_MAX_R = 3600;

/* 缩放步进：dir > 0 拉远（缩小画面），dir < 0 拉近（放大画面） */
export function zoomStepRadius(currentR, dir) {
  var r = Number.isFinite(currentR) && currentR > 0 ? currentR : CAM_BASE_R;
  var next = dir > 0 ? r * 1.2 : (dir < 0 ? r / 1.2 : r);
  return Math.min(CAM_MAX_R, Math.max(CAM_MIN_R, next));
}

/* 相对初始机位距离的百分比读数（默认基准 1900，也可传视口贴合后的真实 homePose.r 使回正恒为 100%） */
export function zoomPctOf(currentR, baseR) {
  var base = Number.isFinite(baseR) && baseR > 0 ? baseR : CAM_BASE_R;
  var r = Number.isFinite(currentR) && currentR > 0 ? currentR : base;
  r = Math.min(CAM_MAX_R, Math.max(CAM_MIN_R, r));
  return Math.round(base / r * 100);
}

/* 小地图屏幕点反解世界 XZ：与 tree.js drawMap 的 cx=85, cy=88, s=78/640（170 内部分辨率）互逆 */
export function minimapPointToWorld(localX, localY, cssWidth, cssHeight) {
  var cw = cssWidth > 0 ? cssWidth : 170;
  var ch = cssHeight > 0 ? cssHeight : 170;
  var px = localX * (170 / cw), py = localY * (170 / ch);
  var s = 78 / 640;
  var wx = (px - 85) / s, wz = (py - 88) / s;
  var d = Math.hypot(wx, wz);
  if (d > 560) { wx = wx * 560 / d; wz = wz * 560 / d; }
  return { x: Math.round(wx * 10) / 10, z: Math.round(wz * 10) / 10 };
}
