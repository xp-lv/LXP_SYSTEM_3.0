/**
 * pdf-reader.js · PDF.js 阅读器（切片 1）
 * ------------------------------------------------------------
 * 同源加载 /app/vendor/pdfjs/pdf.mjs 与 pdf.worker.mjs；
 * 渲染每页 canvas + 文本层（选区锚点），滚动跟踪当前页。
 * 不可用时降级：文件缺失显示不可用提示；Worker/渲染失败回退 iframe。
 *
 * createPdfReader(opts) →
 *   opts: { container, url, headers, onPageChange, onSelection, onSelectionReject,
 *           onViewChange, onReady, onFallback, onAnchorClick }
 *   onSelectionReject({code, message})：选区非法（如跨页）时提示；不生成锚点
 *   onAnchorClick(item)：点击锚点高亮框/编号标签/页级标签时回调该 setAnchors 项
 *   returns { destroy, goToPage, getCurrentPage, getPageCount, getAnchorPoint,
 *             setAnchors, scrollToAnchor, getVisibleAnchors, goToAnchor,
 *             clearSelection, getFormulaSelection, isFallback, isUnavailable,
 *             zoomIn, zoomOut, setZoom, fitWidth, getZoom, getZoomMode, isFitWidth }
 *   opts.fitOnResize === true：窗口尺寸变化时若处于「适应宽度」模式则重新贴合容器宽
 *   （默认关闭，embedded 模式行为不变；独立阅读器 /reader 传入开启）
 */
import {buildAnchorOutlinePath, computeAnchorBounds} from './paper-anchor-shape.js';
import {augmentSelectionRects} from './paper-selection-augment.js';
import {buildFormulaSelection} from './paper-formula-select.js';
import {hexToRgba} from './paper-note-colors.js';

var PDFJS_URL = '/app/vendor/pdfjs/pdf.mjs';
var WORKER_URL = '/app/vendor/pdfjs/pdf.worker.mjs';
var ZOOM_MIN = 0.25;
var ZOOM_MAX = 4;
var ZOOM_FACTOR = 1.25;
var SVG_NS = 'http://www.w3.org/2000/svg';

function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

/* 切片 7（K-98 / D-64）：选区工具条纯定位（零 DOM）。
   取最后一个有效 client rect 为末行，工具条放末行右下（bottom+8）；超右/下边界钳制或翻到上方。
   传入 hostRect 时返回相对 host 左上角的坐标（.rdr-body 内 position:absolute 用）。 */
function normalizeClientRect(r) {
  if (!r || typeof r !== 'object') return null;
  var left = Number(r.left), top = Number(r.top);
  if (!Number.isFinite(left) || !Number.isFinite(top)) return null;
  var right = r.right != null ? Number(r.right) : left + Number(r.width);
  var bottom = r.bottom != null ? Number(r.bottom) : top + Number(r.height);
  if (!Number.isFinite(right) || !Number.isFinite(bottom)) return null;
  var w = right - left, h = bottom - top;
  if (!(w >= 1) || !(h >= 1)) return null;
  return { left: left, top: top, right: right, bottom: bottom, width: w, height: h };
}

export function computeSelectionToolbarPos(clientRects, vw, vh, barW, barH, hostRect) {
  var vwN = Number(vw), vhN = Number(vh);
  if (!Number.isFinite(vwN) || !Number.isFinite(vhN) || vwN <= 0 || vhN <= 0) return null;
  var bw = Number(barW), bh = Number(barH);
  if (!Number.isFinite(bw) || !Number.isFinite(bh) || bw < 0 || bh < 0) return null;
  if (!Array.isArray(clientRects)) return null;
  var last = null;
  for (var i = 0; i < clientRects.length; i++) {
    var r = normalizeClientRect(clientRects[i]);
    if (r) last = r;
  }
  if (!last) return null;
  var vx = last.right - bw * 0.35;
  var vy = last.bottom + 8;
  vx = clamp(vx, 8, Math.max(8, vwN - bw - 8));
  var placement = 'below';
  if (vy + bh > vhN - 8) {
    vy = last.top - bh - 8;
    placement = 'above';
    if (vy < 8) vy = 8;
  }
  var hostLeft = 0, hostTop = 0;
  if (hostRect && typeof hostRect === 'object') {
    var hl = Number(hostRect.left), ht = Number(hostRect.top);
    if (Number.isFinite(hl) && Number.isFinite(ht)) { hostLeft = hl; hostTop = ht; }
  }
  return { left: vx - hostLeft, top: vy - hostTop, placement: placement };
}

/* 切片 7（K-98）：从 selection range 提取有效 client rects（缺方法/空选区返回 []） */
export function extractRangeClientRects(range) {
  var out = [];
  if (!range || typeof range !== 'object') return out;
  try {
    var list = null;
    if (typeof range.getClientRects === 'function') {
      try { list = range.getClientRects(); } catch (_) { list = null; }
    }
    if (list && typeof list.length === 'number') {
      for (var i = 0; i < list.length; i++) {
        var nr = normalizeClientRect(list[i]);
        if (nr) out.push(nr);
      }
    }
  } catch (_) {}
  if (!out.length && typeof range.getBoundingClientRect === 'function') {
    try {
      var nr2 = normalizeClientRect(range.getBoundingClientRect());
      if (nr2) out.push(nr2);
    } catch (_) {}
  }
  return out;
}

/* 切片 7（K-98）：归一化页内 rects 按页盒 client rect 换算为 client rects */
export function pageRectsToClientRects(rects, pageRect) {
  var out = [];
  if (!Array.isArray(rects) || !pageRect || typeof pageRect !== 'object') return out;
  var pl = Number(pageRect.left), pt = Number(pageRect.top);
  var pw = Number(pageRect.width), ph = Number(pageRect.height);
  if (!Number.isFinite(pl) || !Number.isFinite(pt) ||
      !Number.isFinite(pw) || !Number.isFinite(ph) || !(pw > 0) || !(ph > 0)) return out;
  for (var i = 0; i < rects.length; i++) {
    var r = rects[i];
    if (!Array.isArray(r) || r.length !== 4) continue;
    var n = [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3])];
    if (!n.every(Number.isFinite)) continue;
    var left = pl + Math.min(n[0], n[2]) * pw;
    var right = pl + Math.max(n[0], n[2]) * pw;
    var top = pt + Math.min(n[1], n[3]) * ph;
    var bottom = pt + Math.max(n[1], n[3]) * ph;
    if (!Number.isFinite(left) || !Number.isFinite(right) ||
        !Number.isFinite(top) || !Number.isFinite(bottom)) continue;
    if (right - left <= 0 || bottom - top <= 0) continue;
    out.push({ left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top });
  }
  return out;
}

function createSvgElement(tag) {
  try {
    if (typeof document !== 'undefined' && typeof document.createElementNS === 'function') {
      return document.createElementNS(SVG_NS, tag);
    }
  } catch (_) {}
  return document.createElement(tag);
}

function setSvgClass(el, cls) {
  if (!el) return;
  var s = String(cls || '');
  try { el.setAttribute('class', s); } catch (_) {}
  try { el.className = s; } catch (_) {}
  try {
    if (el.classList && typeof el.classList.add === 'function' && typeof el.classList.remove === 'function') {
      var want = s.split(/\s+/).filter(Boolean);
      var cur = typeof el.classList._set === 'function' ? el.classList._set() : [];
      for (var i = 0; i < cur.length; i++) if (want.indexOf(cur[i]) < 0) el.classList.remove(cur[i]);
      for (var j = 0; j < want.length; j++) el.classList.add(want[j]);
    }
  } catch (_) {}
}

function firstAnchorRect(rects) {
  if (!Array.isArray(rects)) return null;
  for (var i = 0; i < rects.length; i++) {
    var r = rects[i];
    if (!Array.isArray(r) || r.length !== 4) continue;
    var nums = [Number(r[0]), Number(r[1]), Number(r[2]), Number(r[3])];
    if (!nums.every(Number.isFinite)) continue;
    var x1 = clamp(Math.min(nums[0], nums[2]), 0, 1);
    var x2 = clamp(Math.max(nums[0], nums[2]), 0, 1);
    var y1 = clamp(Math.min(nums[1], nums[3]), 0, 1);
    var y2 = clamp(Math.max(nums[1], nums[3]), 0, 1);
    if (x2 - x1 < 1e-4 || y2 - y1 < 1e-4) continue;
    return [x1, y1, x2, y2];
  }
  return null;
}

function mergeLineRects(raw) {
  var sorted = raw.slice().sort(function (a, b) { return (a[1] - b[1]) || (a[0] - b[0]); });
  var out = [];
  for (var i = 0; i < sorted.length; i++) {
    var r = sorted[i];
    var merged = false;
    for (var j = 0; j < out.length; j++) {
      var o = out[j];
      var overlap = Math.min(o[3], r[3]) - Math.max(o[1], r[1]);
      var minH = Math.min(o[3] - o[1], r[3] - r[1]);
      if (minH > 0 && overlap / minH > 0.6 && r[0] - o[2] <= 0.015 && r[0] - o[2] >= -0.015) {
        o[0] = Math.min(o[0], r[0]);
        o[1] = Math.min(o[1], r[1]);
        o[2] = Math.max(o[2], r[2]);
        o[3] = Math.max(o[3], r[3]);
        merged = true;
        break;
      }
    }
    if (!merged) out.push(r.slice());
  }
  return out;
}

/* 切片 12（DC12-3）：采集当前页 .textLayer span 框并按页盒 br 归一化为 {text, rect}；
   DOM 桩缺 querySelectorAll / getBoundingClientRect 或零尺寸时安全跳过 */
function collectPageSpanBoxes(box, br) {
  var out = [];
  if (!box || typeof box.querySelectorAll !== 'function' || !br) return out;
  if (!(Number(br.width) > 0) || !(Number(br.height) > 0)) return out;
  var spans = null;
  try { spans = box.querySelectorAll('.textLayer span'); } catch (_) { spans = null; }
  if (!spans || typeof spans.length !== 'number') return out;
  var charOffset = 0;
  for (var i = 0; i < spans.length; i++) {
    var span = spans[i];
    var rawText = '';
    try { rawText = span && typeof span.textContent === 'string' ? span.textContent : ''; } catch (_) { rawText = ''; }
    var charStart = charOffset;
    var charEnd = charStart + rawText.length;
    charOffset = charEnd;
    if (!span || typeof span.getBoundingClientRect !== 'function') continue;
    var text = rawText;
    if (!text.trim()) continue;
    var cr = null;
    try { cr = span.getBoundingClientRect(); } catch (_) { cr = null; }
    if (!cr || cr.width < 0.5 || cr.height < 0.5) continue;
    try {
      if (cr.right <= br.left || cr.left >= br.right || cr.bottom <= br.top || cr.top >= br.bottom) continue;
      var x1 = clamp((Math.max(cr.left, br.left) - br.left) / br.width, 0, 1);
      var y1 = clamp((Math.max(cr.top, br.top) - br.top) / br.height, 0, 1);
      var x2 = clamp((Math.min(cr.right, br.right) - br.left) / br.width, 0, 1);
      var y2 = clamp((Math.min(cr.bottom, br.bottom) - br.top) / br.height, 0, 1);
      if (x2 - x1 <= 0 || y2 - y1 <= 0) continue;
      out.push({ text: text, rect: [+x1.toFixed(4), +y1.toFixed(4), +x2.toFixed(4), +y2.toFixed(4)], domIndex: i, charStart: charStart, charEnd: charEnd });
    } catch (_) {}
  }
  return out;
}

export function createPdfReader(opts) {
  var o = opts || {};
  var container = o.container;
  var destroyed = false;
  var loadingTask = null;
  var doc = null;
  var pdfjsLib = null;
  var numPages = 0;
  var scale = 1;
  var zoomMode = 'fit';          // 'fit' 适应宽度 | 'manual' 手动缩放
  var page1BaseWidth = 0;        // 第 1 页 scale=1 时的原始宽（算适应宽度用）
  var buildSeq = 0;              // 重建页壳序号：旧构建/旧渲染的回调不得写回新状态
  var currentPage = 1;
  var pendingGo = 0;
  var pages = [];
  var pageCache = {};
  var rendered = {};
  var rendering = {};
  var tasks = [];
  var textLayers = [];
  var observer = null;
  var raf = 0;
  var fallback = false;
  var unavailable = false;
  var anchors = [];
  var flashState = null;
  var flashTimer = null;
  var pendingFlashAnchor = null;
  var delegationEl = null;
  var downPos = null;
  var scrollEl = null;
  var statusEl = null;
  var frameEl = null;
  var blobUrl = null;
  var blobPromise = null;
  var pendingScaleAnchor = null;
  var cursorPos = null;
  var cursorEls = [];
  var wheelPending = null;       // 切片 7（G-16-M3）：同一帧内待合并的 wheel 缩放 {scale,x,y}
  var wheelRaf = 0;

  container.classList.add('plr-pdf-host');
  container.innerHTML = '';
  scrollEl = document.createElement('div');
  scrollEl.className = 'plr-pdf-scroll';
  container.appendChild(scrollEl);
  statusEl = document.createElement('div');
  statusEl.className = 'plr-pdf-status';
  statusEl.textContent = '正在加载 PDF…';
  container.appendChild(statusEl);

  function cleanupPage() {
    if (observer) { try { observer.disconnect(); } catch (e) {} observer = null; }
    for (var i = 0; i < tasks.length; i++) {
      try { tasks[i].cancel && tasks[i].cancel(); } catch (e) {}
    }
    tasks = [];
    for (var j = 0; j < textLayers.length; j++) {
      try { textLayers[j].cancel && textLayers[j].cancel(); } catch (e) {}
    }
    textLayers = [];
  }

  /* 降级（iframe / 直接打开）也走同源 fetch + Bearer：远程访问直接给 iframe.src / href=url
     不会带 Authorization，会 401。拿到 blob 后再给 iframe / 链接。 */
  function loadBlobUrl() {
    if (blobUrl) return Promise.resolve(blobUrl);
    if (blobPromise) return blobPromise;
    blobPromise = fetch(o.url, {
      method: 'GET',
      headers: o.headers || {},
      credentials: 'same-origin',
      cache: 'no-store',
    }).then(function (r) {
      if (!r.ok) {
        var e = new Error('HTTP ' + r.status);
        e.status = r.status;
        throw e;
      }
      return r.blob();
    }).then(function (b) {
      if (destroyed) throw new Error('destroyed');
      blobUrl = URL.createObjectURL(b);
      return blobUrl;
    }).catch(function (e) {
      blobPromise = null;
      throw e;
    });
    return blobPromise;
  }
  function revokeBlobUrl() {
    if (blobUrl) {
      try { URL.revokeObjectURL(blobUrl); } catch (e) {}
      blobUrl = null;
    }
    blobPromise = null;
  }

  function setCurrentPage(n, notify) {
    if (!n || n < 1) n = 1;
    if (numPages && n > numPages) n = numPages;
    var changed = n !== currentPage;
    currentPage = n;
    for (var i = 0; i < pages.length; i++) {
      pages[i].classList.toggle('current', i + 1 === n);
    }
    if ((notify || changed) && o.onPageChange) { try { o.onPageChange(n); } catch (e) {} }
  }

  function updateView() {
    if (destroyed) return;
    if (raf) return;
    raf = requestAnimationFrame(function () {
      raf = 0;
      if (!destroyed && o.onViewChange) { try { o.onViewChange(); } catch (e) {} }
    });
  }

  function pageAtScroll() {
    if (!scrollEl || !pages.length) return 1;
    var sr = scrollEl.getBoundingClientRect();
    if (!sr.height) return currentPage;
    var probe = sr.top + Math.min(sr.height * 0.35, 260);
    var cur = 1;
    for (var i = 0; i < pages.length; i++) {
      var r = pages[i].getBoundingClientRect();
      if (r.top <= probe) cur = i + 1;
      else break;
    }
    return clamp(cur, 1, numPages || pages.length);
  }

  function onScroll() {
    if (destroyed || fallback || unavailable) return;
    var p = pageAtScroll();
    if (p !== currentPage) {
      setCurrentPage(p, true);
      renderPage(p);
    }
    updateView();
  }

  function setElClass(el, cls) {
    if (!el) return;
    var wantStr = String(cls || '');
    if (String(el.className || '') !== wantStr) el.className = wantStr;
    try {
      if (el.classList && typeof el.classList._set === 'function') {
        var want = String(cls || '').split(/\s+/).filter(Boolean);
        var cur = el.classList._set();
        for (var i = 0; i < cur.length; i++) {
          if (want.indexOf(cur[i]) < 0) el.classList.remove(cur[i]);
        }
        for (var j = 0; j < want.length; j++) el.classList.add(want[j]);
      }
    } catch (_) {}
  }
  function addElClass(el, cls) {
    if (!el) return;
    var cur = String(el.className || '').split(/\s+/).filter(Boolean);
    if (cur.indexOf(cls) < 0) cur.push(cls);
    setElClass(el, cur.join(' '));
  }
  function removeElClass(el, cls) {
    if (!el) return;
    var cur = String(el.className || '').split(/\s+/).filter(Boolean);
    var idx = cur.indexOf(cls);
    if (idx >= 0) cur.splice(idx, 1);
    setElClass(el, cur.join(' '));
  }
  function applyElNoteId(el, id) {
    if (!el || id == null) return;
    el.__lxpNoteId = String(id);
    try { el.setAttribute('data-note-id', String(id)); } catch (_) {}
    if (el.dataset) el.dataset.noteId = String(id);
  }
  function clearAnchorBadges(box) {
    if (!box) return;
    if (Array.isArray(box.__lxpBadges)) {
      for (var i = 0; i < box.__lxpBadges.length; i++) {
        try { if (box.__lxpBadges[i].remove) box.__lxpBadges[i].remove(); } catch (_) {}
      }
    }
    box.__lxpBadges = [];
    try {
      if (typeof box.querySelectorAll === 'function') {
        var old = box.querySelectorAll('.plr-anchor-badge');
        for (var j = 0; j < old.length; j++) {
          try { if (old[j].remove) old[j].remove(); } catch (_) {}
        }
      }
    } catch (_) {}
  }
  function bindAnchorActivate(el, a) {
    if (!el || typeof el.addEventListener !== 'function') return;
    el.addEventListener('pointerdown', function (e) {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    });
    el.addEventListener('click', function (e) {
      if (destroyed) return;
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      try { if (typeof o.onAnchorClick === 'function') o.onAnchorClick(a); } catch (_) {}
    });
  }
  /* 差量渲染缓存：记录每页已渲染的几何签名与节点数；悬停/激活态变化只原地改 class，绝不删建编号角标 DOM */
  var anchorGeoByPage = Object.create(null);
  function pageAnchorGeoSig(pageNo) {
    var ids = [], extraJson = [], count = 0;
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      if (!a || a.page !== pageNo) continue;
      count++;
      ids.push(String(a.id || ''));
      extraJson.push([
        a.badge == null ? '' : String(a.badge),
        a.label == null ? '' : String(a.label),
        a.title == null ? '' : String(a.title),
        a.color || '',
        Array.isArray(a.rects) ? a.rects : [],
      ]);
    }
    return { sig: JSON.stringify(ids) + '|' + JSON.stringify(extraJson), count: count };
  }
  function renderAnchorsForPage(pageNo) {
    var box = pages[pageNo - 1];
    if (!box) return;
    clearAnchorBadges(box);
    var layer = box.querySelector('.plr-anchor-layer');
    if (!layer) return;
    layer.innerHTML = '';
    var clickable = typeof o.onAnchorClick === 'function';
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      if (!a || a.page !== pageNo) continue;
      var rects = Array.isArray(a.rects) ? a.rects : [];
      var extra = (a.hover ? ' plr-anchor-hover plr-note-hover' : '') + (a.active ? ' active' : '');
      var bounds = rects.length ? computeAnchorBounds(rects) : null;
      var outline = bounds ? buildAnchorOutlinePath(rects) : '';
      if (bounds && outline) {
        /* 切片 7（D-65）：一锚点只生成 1 个外层 div（包围盒定位、透明无边框）内嵌 1 个 SVG + 1 条 path；
           path 用全页归一化坐标画联通轮廓，viewBox 设成包围盒由 SVG 映射到正确页位置。 */
        var d = document.createElement('div');
        setElClass(d, 'plr-anchor-rect' + extra);
        var bx = bounds[0], by = bounds[1];
        var bw = bounds[2] - bounds[0], bh = bounds[3] - bounds[1];
        d.style.left = (bx * 100) + '%';
        d.style.top = (by * 100) + '%';
        d.style.width = (bw * 100) + '%';
        d.style.height = (bh * 100) + '%';
        if (a.title) d.title = a.title;
        applyElNoteId(d, a.id);
        var noteColor = (typeof a.color === 'string' && a.color) ? a.color : '';
        if (noteColor) setNoteColorVar(d, noteColor);
        var svg = createSvgElement('svg');
        setSvgClass(svg, 'plr-anchor-svg');
        var vb = function (v) {
          var n = Number(Number(v).toFixed(5));
          return String(Object.is(n, -0) ? 0 : n);
        };
        try {
          svg.setAttribute('viewBox', vb(bx) + ' ' + vb(by) + ' ' + vb(bw) + ' ' + vb(bh));
          svg.setAttribute('preserveAspectRatio', 'none');
          svg.setAttribute('aria-hidden', 'true');
          svg.setAttribute('focusable', 'false');
        } catch (_) {}
        var path = createSvgElement('path');
        setSvgClass(path, 'plr-anchor-path');
        try {
          path.setAttribute('d', outline);
          path.setAttribute('vector-effect', 'non-scaling-stroke');
          path.setAttribute('fill-rule', 'nonzero');
        } catch (_) {}
        if (noteColor) {
          var fillColor = hexToRgba(noteColor, 0.20);
          var strokeColor = hexToRgba(noteColor, 0.85);
          if (fillColor) {
            if (path.style) {
              try { path.style.fill = fillColor; } catch (_) {}
              try { path.style.stroke = strokeColor; } catch (_) {}
            }
            try { path.setAttribute('fill', fillColor); } catch (_) {}
            try { path.setAttribute('stroke', strokeColor); } catch (_) {}
            setNoteColorVar(path, noteColor);
          }
        }
        svg.appendChild(path);
        d.appendChild(svg);
        layer.appendChild(d);
        var first = firstAnchorRect(rects);
        if (first && a.badge != null && a.badge !== '') {
          var badge = document.createElement('span');
          setElClass(badge, 'plr-anchor-badge');
          badge.textContent = String(a.badge);
          badge.style.left = (first[2] * 100) + '%';
          badge.style.top = (first[1] * 100) + '%';
          if (a.title) badge.title = a.title;
          applyElNoteId(badge, a.id);
          if (clickable) bindAnchorActivate(badge, a);
          try { box.appendChild(badge); } catch (_) { layer.appendChild(badge); }
          if (!Array.isArray(box.__lxpBadges)) box.__lxpBadges = [];
          box.__lxpBadges.push(badge);
        }
      } else {
        var tag = document.createElement('div');
        setElClass(tag, 'plr-anchor-page' + extra + (clickable ? ' plr-anchor-clickable' : ''));
        tag.textContent = (a.badge != null && a.badge !== '')
          ? (String(a.badge) + ' · ' + (a.label || ('第 ' + pageNo + ' 页')))
          : (a.label || ('第 ' + pageNo + ' 页'));
        applyElNoteId(tag, a.id);
        if (clickable) bindAnchorActivate(tag, a);
        layer.appendChild(tag);
      }
    }
    anchorGeoByPage[pageNo] = pageAnchorGeoSig(pageNo);
  }

  function setNoteColorVar(el, color) {
    if (!el || !el.style || !color) return;
    try { if (typeof el.style.setProperty === 'function') el.style.setProperty('--note-color', color); } catch (_) {}
    try { el.style['--note-color'] = color; } catch (_) {}
  }

  function setAnchors(list) {
    var src = Array.isArray(list) ? list : [];
    var next = [];
    for (var i = 0; i < src.length; i++) {
      var a = src[i];
      if (!a || typeof a !== 'object') continue;
      var copy = {};
      for (var k in a) {
        if (Object.prototype.hasOwnProperty.call(a, k)) copy[k] = a[k];
      }
      if (typeof a.color === 'string' && a.color) copy.color = a.color;
      next.push(copy);
    }
    anchors = next;
    for (var n = 1; n <= pages.length; n++) {
      var box = pages[n - 1];
      var prev = anchorGeoByPage[n];
      var geo = pageAnchorGeoSig(n);
      var domCount = 0;
      if (box && typeof box.querySelectorAll === 'function') {
        try {
          domCount = box.querySelectorAll('.plr-anchor-rect').length + box.querySelectorAll('.plr-anchor-page').length;
        } catch (_) { domCount = prev ? prev.count : -1; }
      }
      if (prev && prev.sig === geo.sig && domCount === prev.count) {
        /* 几何与 DOM 结构完全未变：只原地同步悬停/激活 class（编号角标本身不碰），零删建零闪烁 */
        var byId = Object.create(null);
        for (var k = 0; k < anchors.length; k++) {
          var it = anchors[k];
          if (it && it.page === n) byId[String(it.id)] = it;
        }
        var clickable = typeof o.onAnchorClick === 'function';
        var rects = box.querySelectorAll('.plr-anchor-rect');
        for (var r1 = 0; r1 < rects.length; r1++) {
          var el1 = rects[r1];
          var nid1 = (el1.getAttribute && el1.getAttribute('data-note-id')) || (el1.dataset && el1.dataset.noteId) || '';
          var a1 = byId[nid1] || {};
          var want1 = 'plr-anchor-rect' + (a1.hover ? ' plr-anchor-hover plr-note-hover' : '') + (a1.active ? ' active' : '');
          if (String(el1.className || '') !== want1) setElClass(el1, want1);
        }
        var tags = box.querySelectorAll('.plr-anchor-page');
        for (var r2 = 0; r2 < tags.length; r2++) {
          var el2 = tags[r2];
          var nid2 = (el2.getAttribute && el2.getAttribute('data-note-id')) || (el2.dataset && el2.dataset.noteId) || '';
          var a2 = byId[nid2] || {};
          var want2 = 'plr-anchor-page' + (a2.hover ? ' plr-anchor-hover plr-note-hover' : '') + (a2.active ? ' active' : '') + (clickable ? ' plr-anchor-clickable' : '');
          if (String(el2.className || '') !== want2) setElClass(el2, want2);
        }
      } else {
        renderAnchorsForPage(n);
      }
    }
  }

  function hitAnchorAt(x, y) {
    if (destroyed || fallback || unavailable || !pages.length) return null;
    for (var pi = 0; pi < pages.length; pi++) {
      var box = pages[pi];
      if (!box || typeof box.getBoundingClientRect !== 'function') continue;
      var br = box.getBoundingClientRect();
      if (!br || !br.width || !br.height) continue;
      if (x < br.left || x > br.right || y < br.top || y > br.bottom) continue;
      var nx = (x - br.left) / br.width;
      var ny = (y - br.top) / br.height;
      var pageNo = pi + 1;
      var hit = null;
      for (var i = 0; i < anchors.length; i++) {
        var a = anchors[i];
        if (!a || a.page !== pageNo) continue;
        var rects = Array.isArray(a.rects) ? a.rects : [];
        for (var k = 0; k < rects.length; k++) {
          var r = rects[k];
          if (!Array.isArray(r) || r.length !== 4) continue;
          var tol = 0.005;
          if (nx >= Number(r[0]) - tol && nx <= Number(r[2]) + tol &&
              ny >= Number(r[1]) - tol && ny <= Number(r[3]) + tol) {
            hit = { anchor: a, page: pageNo };
            break;
          }
        }
      }
      if (hit) return hit;
    }
    return null;
  }
  function hasNonCollapsedSelection() {
    try {
      if (typeof window !== 'undefined' && typeof window.getSelection === 'function') {
        var sel = window.getSelection();
        if (sel && !sel.isCollapsed) return true;
        if (sel && typeof sel.rangeCount === 'number' && sel.rangeCount > 0 &&
            typeof sel.toString === 'function' && String(sel.toString())) return true;
      }
    } catch (_) {}
    return false;
  }
  function onAnchorPointerDown(e) {
    if (typeof o.onAnchorClick !== 'function' || destroyed || fallback || unavailable) return;
    if (!e) return;
    var x = Number(e.clientX), y = Number(e.clientY);
    var hit = hitAnchorAt(x, y);
    if (!hit) return;
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    downPos = { x: x, y: y };
  }
  function onAnchorClickDelegated(e) {
    if (typeof o.onAnchorClick !== 'function' || destroyed || fallback || unavailable) return;
    if (!e) return;
    var x = Number(e.clientX), y = Number(e.clientY);
    if (downPos && (Math.abs(x - downPos.x) > 4 || Math.abs(y - downPos.y) > 4)) {
      downPos = null;
      return;
    }
    downPos = null;
    if (hasNonCollapsedSelection()) return;
    var hit = hitAnchorAt(x, y);
    if (!hit) return;
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    try { o.onAnchorClick(hit.anchor); } catch (_) {}
  }
  function bindAnchorDelegation() {
    if (!scrollEl || delegationEl || typeof o.onAnchorClick !== 'function') return;
    try {
      scrollEl.addEventListener('pointerdown', onAnchorPointerDown);
      scrollEl.addEventListener('click', onAnchorClickDelegated);
      delegationEl = scrollEl;
    } catch (_) {}
  }
  function unbindAnchorDelegation() {
    if (!delegationEl) return;
    try { delegationEl.removeEventListener('pointerdown', onAnchorPointerDown); } catch (_) {}
    try { delegationEl.removeEventListener('click', onAnchorClickDelegated); } catch (_) {}
    delegationEl = null;
    downPos = null;
  }

  function pageBoxOf(node) {
    if (!node) return null;
    var el = (node.nodeType === 1 || typeof node.closest === 'function') ? node : (node.parentElement || null);
    var box = el && el.closest ? el.closest('.plr-page-box') : null;
    return box && container.contains(box) ? box : null;
  }
  var CROSS_PAGE = { crossPage: true };
  var lastRejectedCross = false;
  function notifySelectionRejected(code, message) {
    if (o.onSelectionReject) { try { o.onSelectionReject({ code: code, message: message }); } catch (e) {} }
    if (o.onSelection) { try { o.onSelection(null); } catch (e) {} }
  }
  /* 0A D-77 公式划词补丁：缓存最近一次有效单页选区上下文，供「整式」按钮在浏览器折叠选区后强扩使用 */
  var lastSelCtx = null;
  function rawRectsFromRange(range, br) {
    var raw = [];
    var rects = range.getClientRects();
    for (var i = 0; i < rects.length; i++) {
      var cr = rects[i];
      if (cr.width < 0.5 || cr.height < 0.5) continue;
      if (cr.right <= br.left || cr.left >= br.right || cr.bottom <= br.top || cr.top >= br.bottom) continue;
      var x1 = clamp((Math.max(cr.left, br.left) - br.left) / br.width, 0, 1);
      var y1 = clamp((Math.max(cr.top, br.top) - br.top) / br.height, 0, 1);
      var x2 = clamp((Math.min(cr.right, br.right) - br.left) / br.width, 0, 1);
      var y2 = clamp((Math.min(cr.bottom, br.bottom) - br.top) / br.height, 0, 1);
      if (x2 - x1 <= 0 || y2 - y1 <= 0) continue;
      raw.push([+x1.toFixed(4), +y1.toFixed(4), +x2.toFixed(4), +y2.toFixed(4)]);
    }
    return raw;
  }
  function buildCtxFromBoxRange(box, range, origSelectedText) {
    var br = box.getBoundingClientRect();
    if (!br.width || !br.height) return null;
    var raw = rawRectsFromRange(range, br);
    if (!raw.length) return null;
    var page = Number(box.dataset.page);
    if (!page) return null;
    var spanBoxes = [];
    try { spanBoxes = collectPageSpanBoxes(box, br); } catch (_) { spanBoxes = []; }
    var fullText = '';
    try {
      var textEl = box && typeof box.querySelector === 'function' ? box.querySelector('.textLayer') : null;
      fullText = (textEl && typeof textEl.textContent === 'string')
        ? textEl.textContent
        : (typeof box.textContent === 'string' ? box.textContent : '');
    } catch (_) { fullText = ''; }
    var selText = typeof origSelectedText === 'string' ? origSelectedText : '';
    var origQuote = selText.replace(/\s+/g, ' ').trim().slice(0, 1000);
    return {
      box: box, page: page, pageLabel: String(page), br: br,
      baseRects: mergeLineRects(raw), spanBoxes: spanBoxes, fullText: fullText,
      origSelectedText: selText, origQuote: origQuote,
    };
  }
  function makeInfoFromCtx(ctx, rects, selectedText, quote) {
    var contextBefore = '', contextAfter = '';
    try {
      if (ctx.fullText && selectedText) {
        var idx = ctx.fullText.indexOf(selectedText);
        if (idx >= 0) {
          contextBefore = ctx.fullText.slice(Math.max(0, idx - 800), idx);
          contextAfter = ctx.fullText.slice(idx + selectedText.length, idx + selectedText.length + 800);
        }
      }
    } catch (_) { contextBefore = ''; contextAfter = ''; }
    return {
      page: ctx.page,
      pageLabel: ctx.pageLabel,
      rects: rects,
      quote: quote,
      selectedText: selectedText,
      contextBefore: contextBefore,
      contextAfter: contextAfter,
    };
  }
  function defaultInfoFromCtx(ctx) {
    var finalRects = ctx.baseRects;
    try { finalRects = augmentSelectionRects(ctx.baseRects, ctx.spanBoxes); } catch (_) { finalRects = ctx.baseRects; }
    return makeInfoFromCtx(ctx, finalRects, ctx.origSelectedText, ctx.origQuote);
  }
  function formulaInfoFromCtx(ctx, mode) {
    var fr = null;
    try {
      fr = buildFormulaSelection(ctx.baseRects, ctx.spanBoxes, {
        mode: mode,
        pageAspect: ctx.br.width / ctx.br.height,
      });
    } catch (_) { fr = null; }
    if (!fr || !fr.rects || !fr.rects.length) return null;
    var selText = '';
    try {
      if (fr.charStart >= 0 && fr.charEnd > fr.charStart && ctx.fullText) {
        selText = ctx.fullText.slice(fr.charStart, fr.charEnd);
      }
    } catch (_) { selText = ''; }
    if (!selText.trim()) selText = ctx.origSelectedText;
    var q = String(selText || '').replace(/\s+/g, ' ').trim().slice(0, 1000);
    if (!q) return defaultInfoFromCtx(ctx);
    return makeInfoFromCtx(ctx, fr.rects, selText, q);
  }
  function readSelection(notifyReject) {
    if (fallback || unavailable || destroyed) return null;
    var sel = window.getSelection && window.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) { lastRejectedCross = false; return null; }
    var range = sel.getRangeAt(0);
    var box = pageBoxOf(range.startContainer);
    if (!box) { lastRejectedCross = false; return null; }
    /* 选区跨页（或终点落到页外）时不能静默生成 quote 与 page/rects 不匹配的锚点。 */
    var endBox = pageBoxOf(range.endContainer);
    if (endBox !== box) {
      /* 鼠标松开时总是提示；键盘连续扩展选区时同一段跨页选区只提示一次，避免重复 toast。 */
      if (notifyReject || !lastRejectedCross) {
        lastRejectedCross = true;
        notifySelectionRejected('cross_page', '选区跨页：请在同一页内选择文字');
      } else if (o.onSelection) {
        try { o.onSelection(null); } catch (e) {}
      }
      return CROSS_PAGE;
    }
    lastRejectedCross = false;
    var selectedText = '';
    try { selectedText = String(sel.toString() || '').trim(); } catch (_) { selectedText = ''; }
    if (!selectedText) return null;
    var ctx = buildCtxFromBoxRange(box, range, selectedText);
    if (!ctx) return null;
    lastSelCtx = ctx;
    /* 公式行自动吸附为完整公式块并同步 quote；非公式行/异常回退原补框与原 quote */
    try {
      var fInfo = formulaInfoFromCtx(ctx, 'auto');
      if (fInfo) return fInfo;
    } catch (_) {}
    return defaultInfoFromCtx(ctx);
  }
  function getFormulaSelection(opts) {
    if (fallback || unavailable || destroyed) return null;
    var ctx = null;
    try {
      var sel = window.getSelection && window.getSelection();
      if (sel && !sel.isCollapsed && sel.rangeCount) {
        var range = sel.getRangeAt(0);
        var box = pageBoxOf(range.startContainer);
        if (box && pageBoxOf(range.endContainer) === box) {
          var selectedText = String(sel.toString() || '').trim();
          ctx = buildCtxFromBoxRange(box, range, selectedText);
          if (ctx) lastSelCtx = ctx;
        }
      }
    } catch (_) { ctx = null; }
    if (!ctx && lastSelCtx) ctx = lastSelCtx;
    if (!ctx) return null;
    var info = null;
    try { info = formulaInfoFromCtx(ctx, 'force'); } catch (_) { info = null; }
    var outInfo = info || defaultInfoFromCtx(ctx);
    renderSelPreview(outInfo);
    return outInfo;
  }

  /* 0A D-77 选区实时预览层：划选松手/整式按钮后直接画出 LXP 计算出的规整轮廓（z-index 3 在原生选区色之上），
     让用户当下就看到干净的整块预览，而不是 pdf.js 给每个上下标 span 涂出的原生碎片选区色 */
  var selPreviewLayer = null;
  function ensureSelPreviewLayer(pageNo) {
    var box = pages[pageNo - 1];
    if (!box || typeof document === 'undefined') return null;
    var layer = null;
    if (typeof box.querySelector === 'function') layer = box.querySelector('.plr-sel-preview-layer');
    if (!layer) {
      layer = document.createElement('div');
      setElClass(layer, 'plr-sel-preview-layer');
      layer.style.position = 'absolute';
      layer.style.left = '0';
      layer.style.top = '0';
      layer.style.width = '100%';
      layer.style.height = '100%';
      layer.style.pointerEvents = 'none';
      layer.style.zIndex = '3';
      if (typeof box.appendChild === 'function') box.appendChild(layer);
    }
    return layer;
  }
  function clearSelPreview() {
    if (selPreviewLayer && typeof selPreviewLayer.remove === 'function') {
      try { selPreviewLayer.remove(); } catch (_) {}
    }
    selPreviewLayer = null;
  }
  function renderSelPreview(info) {
    clearSelPreview();
    if (!info || !Array.isArray(info.rects) || !info.rects.length) return;
    try {
      var layer = ensureSelPreviewLayer(info.page);
      if (!layer) return;
      var bounds = computeAnchorBounds(info.rects);
      if (!bounds) return;
      var bx = bounds[0], by = bounds[1], bw = bounds[2] - bx, bh = bounds[3] - by;
      if (!(bw > 0) || !(bh > 0)) return;
      var outline = buildAnchorOutlinePath(info.rects);
      if (!outline) return;
      var wrap = document.createElement('div');
      setElClass(wrap, 'plr-anchor-rect plr-sel-preview-rect active');
      wrap.style.left = (bx * 100) + '%';
      wrap.style.top = (by * 100) + '%';
      wrap.style.width = (bw * 100) + '%';
      wrap.style.height = (bh * 100) + '%';
      wrap.style.pointerEvents = 'none';
      var svg = createSvgElement('svg');
      setSvgClass(svg, 'plr-anchor-svg');
      var vb = function (v) { var n = Number(Number(v).toFixed(5)); return String(Object.is(n, -0) ? 0 : n); };
      svg.setAttribute('viewBox', vb(bx) + ' ' + vb(by) + ' ' + vb(bw) + ' ' + vb(bh));
      svg.setAttribute('preserveAspectRatio', 'none');
      svg.setAttribute('aria-hidden', 'true');
      var path = createSvgElement('path');
      setSvgClass(path, 'plr-anchor-path');
      path.setAttribute('d', outline);
      path.setAttribute('vector-effect', 'non-scaling-stroke');
      path.setAttribute('fill-rule', 'nonzero');
      svg.appendChild(path);
      wrap.appendChild(svg);
      layer.appendChild(wrap);
      selPreviewLayer = layer;
    } catch (_) { clearSelPreview(); }
  }
  function onMouseUp(e) {
    if (destroyed) return;
    if (e && e.target && e.target.closest && e.target.closest('.plr-sel-btn,.plr-dlg-mask,.rdr-formula-btn,.plr-formula-btn,.rdr-sel-bar,.rdr-ask-btn')) return;
    var info = readSelection(true);
    if (info === CROSS_PAGE) { clearSelPreview(); return; }
    renderSelPreview(info);
    if (o.onSelection) { try { o.onSelection(info); } catch (e) {} }
  }
  function onKeyUp(e) {
    if (destroyed) return;
    if (e && e.key && !(e.key === 'Shift' || e.key === 'ArrowLeft' || e.key === 'ArrowRight' || e.key === 'Control' || e.key === 'Meta')) return;
    var info = readSelection(false);
    if (info === CROSS_PAGE) {
      clearSelPreview();
      if (o.onSelection) { try { o.onSelection(null); } catch (e) {} }
      return;
    }
    if (info) renderSelPreview(info);
    if (info && o.onSelection) { try { o.onSelection(info); } catch (e) {} }
  }
  function onSelectionChangeForPreview() {
    try {
      if (fallback || unavailable || destroyed) return;
      var sel = window.getSelection && window.getSelection();
      if (!sel || sel.isCollapsed || !sel.rangeCount) clearSelPreview();
    } catch (_) {}
  }

  function clearSelection() {
    clearSelectionVisuals();
    lastSelCtx = null;
    if (o.onSelection) { try { o.onSelection(null); } catch (e) {} }
  }
  function clearSelectionVisuals() {
    clearSelPreview();
    try { if (window.getSelection) window.getSelection().removeAllRanges(); } catch (e) {}
  }

  function getPage(n) {
    if (pageCache[n]) return Promise.resolve(pageCache[n]);
    return doc.getPage(n).then(function (p) { pageCache[n] = p; return p; });
  }

  function renderPage(n) {
    if (destroyed || !doc) return Promise.resolve();
    n = Math.floor(Number(n) || 0);
    if (n < 1 || n > pages.length || rendered[n] || rendering[n]) return Promise.resolve();
    rendering[n] = true;
    var myBuild = buildSeq;
    var box = pages[n - 1];
    var loader = box.querySelector('.plr-page-loading');
    return getPage(n).then(function (page) {
      if (destroyed || myBuild !== buildSeq) return;
      var viewport = page.getViewport({ scale: scale });
      box.style.width = viewport.width + 'px';
      box.style.height = viewport.height + 'px';
      box.style.setProperty('--total-scale-factor', String(scale));
      var canvas = box.querySelector('canvas');
      var dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.max(1, Math.floor(viewport.width * dpr));
      canvas.height = Math.max(1, Math.floor(viewport.height * dpr));
      canvas.style.width = viewport.width + 'px';
      canvas.style.height = viewport.height + 'px';
      var ctx = canvas.getContext('2d');
      var renderTask = page.render({
        canvasContext: ctx,
        viewport: viewport,
        transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
      });
      tasks.push(renderTask);
      return renderTask.promise.then(function () {
        if (destroyed || myBuild !== buildSeq) return;
        return renderTextLayer(box, page, viewport);
      });
    }).then(function () {
      if (destroyed || myBuild !== buildSeq) return;
      rendered[n] = true;
      box.dataset.rendered = '1';
      if (loader) loader.remove();
      renderAnchorsForPage(n);
      if (flashState && flashState.page === n) applyFlashToBox(box, n);
      updateView();
    }).catch(function (e) {
      if (destroyed || myBuild !== buildSeq) return;
      if (e && e.name === 'RenderingCancelledException') return;
      var loaderEl = box.querySelector('.plr-page-loading');
      if (loaderEl) loaderEl.textContent = '第 ' + n + ' 页渲染失败（仅支持页级锚点）';
      box.classList.add('plr-page-error');
    }).then(function () {
      if (myBuild !== buildSeq) return;
      rendering[n] = false;
    });
  }

  function renderTextLayer(box, page, viewport) {
    var textDiv = box.querySelector('.textLayer');
    if (!textDiv) return Promise.resolve();
    textDiv.innerHTML = '';
    if (!pdfjsLib.TextLayer || !page.streamTextContent) {
      box.classList.add('no-text-layer');
      return Promise.resolve();
    }
    try {
      var layer = new pdfjsLib.TextLayer({
        textContentSource: page.streamTextContent({
          includeMarkedContent: true,
          disableNormalization: true,
        }),
        container: textDiv,
        viewport: viewport,
      });
      textLayers.push(layer);
      return layer.render().then(function () {
        var end = document.createElement('div');
        end.className = 'endOfContent';
        textDiv.appendChild(end);
      }).catch(function () {
        box.classList.add('no-text-layer');
      });
    } catch (e) {
      box.classList.add('no-text-layer');
      return Promise.resolve();
    }
  }

  function computeFitScale() {
    if (!page1BaseWidth) return scale;
    var available = Math.max(120, (container.clientWidth || 0) - 24);
    return clamp(available / page1BaseWidth, ZOOM_MIN, ZOOM_MAX);
  }

  function buildPages() {
    var seq = ++buildSeq;
    cleanupPage();
    scrollEl.innerHTML = '';
    pages = [];
    rendered = {};
    rendering = {};
    return getPage(1).then(function (p1) {
      if (destroyed || seq !== buildSeq) return;
      var base = p1.getViewport({ scale: 1 });
      page1BaseWidth = base.width || page1BaseWidth;
      if (zoomMode === 'fit') scale = computeFitScale();
      else scale = clamp(scale, ZOOM_MIN, ZOOM_MAX);
      for (var n = 1; n <= numPages; n++) {
        var box = document.createElement('div');
        box.className = 'plr-page-box';
        box.dataset.page = String(n);
        box.style.width = Math.round(base.width * scale) + 'px';
        box.style.height = Math.round(base.height * scale) + 'px';
        box.style.setProperty('--total-scale-factor', String(scale));
        box.style.setProperty('--scale-round-x', '1px');
        box.style.setProperty('--scale-round-y', '1px');
        var loader = document.createElement('div');
        loader.className = 'plr-page-loading';
        loader.textContent = String(n);
        var canvas = document.createElement('canvas');
        canvas.className = 'plr-page-canvas';
        var anchorLayer = document.createElement('div');
        anchorLayer.className = 'plr-anchor-layer';
        var textDiv = document.createElement('div');
        textDiv.className = 'textLayer';
        box.appendChild(loader);
        box.appendChild(canvas);
        box.appendChild(anchorLayer);
        box.appendChild(textDiv);
        scrollEl.appendChild(box);
        pages.push(box);
        renderAnchorsForPage(n);
      }
      /* 文档就绪前用户输入或外部 goto 可能排进越界页号：建页时统一夹紧到 [1, numPages]，
         否则 renderPage(pages[targetPage - 1]) 越界抛错会被 init catch 成降级 fallback */
      var targetPage = Math.max(1, Math.min(Math.floor(Number(pendingGo || currentPage || 1)) || 1, numPages));
      pendingGo = 0;
      setCurrentPage(targetPage, false);
      if (typeof IntersectionObserver === 'function') {
        observer = new IntersectionObserver(function (entries) {
          for (var i = 0; i < entries.length; i++) {
            if (entries[i].isIntersecting) {
              var n = Number(entries[i].target.dataset.page);
              if (n) renderPage(n);
            }
          }
        }, { root: scrollEl, rootMargin: '320px 0px' });
        for (var k = 0; k < pages.length; k++) observer.observe(pages[k]);
      }
      renderPage(targetPage);
      if (targetPage > 1) {
        var targetBox = pages[targetPage - 1];
        if (targetBox) {
          var top = targetBox.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
          scrollEl.scrollTop = Math.max(0, top - 8);
        }
      }
      applyPendingScaleAnchor();
      if (pendingFlashAnchor) {
        var pf = pendingFlashAnchor;
        pendingFlashAnchor = null;
        if (pf.page <= pages.length) {
          scrollToAnchor({ id: pf.id, page: pf.page, rects: pf.rects }, { flashMs: 1200, forceFlash: true });
        }
      }
      if (o.onReady) { try { o.onReady({ numPages: numPages, fallback: false }); } catch (e) {} }
      updateView();
    });
  }

  /* 缩放入口：改变 scale 后按新尺寸重建页壳并重渲染（锚点用百分比，自动随页盒缩放） */
  function notifyViewChange() {
    if (destroyed || !o.onViewChange) return;
    try { o.onViewChange(); } catch (e) {}
  }

  /* 切片 7（D-64 / C-16）：光标锚点独立缩放。
     记录光标在页盒内的归一化偏移 (u,v) 与视口点；重建页壳后用 scrollLeft/scrollTop
     把该页点送回光标处。缺几何（rect 0 宽/无目标页）返回 null，跳过补偿且不写 NaN。 */
  function captureScaleAnchor(clientX, clientY) {
    if (!Number.isFinite(clientX) || !Number.isFinite(clientY)) return null;
    if (!pages.length || !scrollEl) return null;
    for (var i = 0; i < pages.length; i++) {
      var box = pages[i];
      if (!box || typeof box.getBoundingClientRect !== 'function') continue;
      var br;
      try { br = box.getBoundingClientRect(); } catch (_) { continue; }
      if (!br || !(Number(br.width) > 0) || !(Number(br.height) > 0)) continue;
      if (clientX < br.left || clientX > br.right || clientY < br.top || clientY > br.bottom) continue;
      return {
        page: i + 1,
        u: clamp((clientX - br.left) / br.width, 0, 1),
        v: clamp((clientY - br.top) / br.height, 0, 1),
        clientX: clientX,
        clientY: clientY,
      };
    }
    return null;
  }
  function applyPendingScaleAnchor() {
    var anchor = pendingScaleAnchor;
    pendingScaleAnchor = null;
    if (!anchor || destroyed || !scrollEl || !pages.length) return;
    var box = pages[anchor.page - 1];
    if (!box || typeof box.getBoundingClientRect !== 'function' ||
        typeof scrollEl.getBoundingClientRect !== 'function') return;
    var br0;
    try { br0 = box.getBoundingClientRect(); } catch (_) { return; }
    if (!br0 || !(Number(br0.width) > 0) || !(Number(br0.height) > 0)) return;
    try { scrollEl.scrollLeft = 0; scrollEl.scrollTop = 0; } catch (_) {}
    var br, sr;
    try { br = box.getBoundingClientRect(); sr = scrollEl.getBoundingClientRect(); } catch (_) { return; }
    if (!br || !sr || !(Number(br.width) > 0) || !(Number(br.height) > 0)) return;
    var srLeft = Number(sr.left), srTop = Number(sr.top);
    if (!Number.isFinite(srLeft)) srLeft = 0;
    if (!Number.isFinite(srTop)) srTop = 0;
    var contentLeft = Number(br.left) - srLeft;
    var contentTop = Number(br.top) - srTop;
    var targetLeft = contentLeft + anchor.u * Number(br.width) - (anchor.clientX - srLeft);
    var targetTop = contentTop + anchor.v * Number(br.height) - (anchor.clientY - srTop);
    if (!Number.isFinite(contentLeft) || !Number.isFinite(contentTop) ||
        !Number.isFinite(targetLeft) || !Number.isFinite(targetTop)) return;
    try {
      scrollEl.scrollLeft = Math.max(0, targetLeft);
      scrollEl.scrollTop = Math.max(0, targetTop);
    } catch (_) {}
  }
  function applyScale(nextScale, nextMode, anchor) {
    if (destroyed || unavailable || fallback) return false;
    if (nextMode === 'fit' || nextMode === 'manual') zoomMode = nextMode;
    var s = (zoomMode === 'fit' && page1BaseWidth)
      ? computeFitScale()
      : clamp(Number(nextScale), ZOOM_MIN, ZOOM_MAX);
    if (!Number.isFinite(s)) return false;
    if (!pages.length) {
      scale = s;
      /* 页壳构建/重建进行中：保留锚点，等 buildPages 末尾按最新 scale 补偿 */
      pendingScaleAnchor = (anchor && anchor.page) ? anchor : null;
      notifyViewChange();
      return true;
    }
    if (Math.abs(s - scale) < 1e-6) { pendingScaleAnchor = null; updateView(); notifyViewChange(); return true; }
    scale = s;
    clearFlash();
    pendingGo = currentPage || 1;
    pendingScaleAnchor = (anchor && anchor.page) ? anchor : null;
    buildPages();
    updateView();
    notifyViewChange();
    return true;
  }
  function viewportCenterAnchor() {
    if (!scrollEl || typeof scrollEl.getBoundingClientRect !== 'function') return null;
    var sr;
    try { sr = scrollEl.getBoundingClientRect(); } catch (_) { return null; }
    if (!sr || !(Number(sr.width) > 0) || !(Number(sr.height) > 0)) return null;
    return captureScaleAnchor(Number(sr.left) + Number(sr.width) / 2,
      Number(sr.top) + Number(sr.height) / 2);
  }
  function applyScaleAtPoint(nextScale, clientX, clientY) {
    var anchor = captureScaleAnchor(Number(clientX), Number(clientY));
    return applyScale(nextScale, 'manual', anchor);
  }
  function zoomIn() {
    if (destroyed || unavailable || fallback || !pages.length) return false;
    return applyScale(scale * ZOOM_FACTOR, 'manual', viewportCenterAnchor());
  }
  function zoomOut() {
    if (destroyed || unavailable || fallback || !pages.length) return false;
    return applyScale(scale / ZOOM_FACTOR, 'manual', viewportCenterAnchor());
  }
  function setZoom(z) {
    if (destroyed || unavailable || fallback) return false;
    var num = Number(z);
    if (!Number.isFinite(num) || num <= 0) return false;
    return applyScale(num, 'manual', viewportCenterAnchor());
  }
  function fitWidth() {
    if (destroyed || unavailable || fallback) return false;
    return applyScale(computeFitScale(), 'fit');
  }

  /* 切片 7（C-16 / D-64 / F-70 / G-16-M3）：Ctrl/Meta+wheel 只缩本阅读器 scale 并拦截浏览器原生缩放；
     普通滚轮放行；同一帧内多次 wheel 合并为 1 次 applyScale（rAF 调度 + 光标锚点），
     目标 scale 逐个累积、锚点取最新光标位置，避免每格滚轮全量重建页壳并取消未完成渲染。 */
  function cursorFromEvent(e) {
    var x = e ? Number(e.clientX) : NaN;
    var y = e ? Number(e.clientY) : NaN;
    if (Number.isFinite(x) && Number.isFinite(y) && !(x === 0 && y === 0 && cursorPos)) {
      return { x: x, y: y };
    }
    if (cursorPos) return { x: cursorPos.x, y: cursorPos.y };
    if (Number.isFinite(x) && Number.isFinite(y)) return { x: x, y: y };
    return null;
  }
  function cancelWheelPending() {
    wheelPending = null;
    if (wheelRaf) {
      try { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(wheelRaf); } catch (_) {}
      wheelRaf = 0;
    }
  }
  function flushWheelPending() {
    wheelRaf = 0;
    var p = wheelPending;
    wheelPending = null;
    if (!p || destroyed) return;
    applyScaleAtPoint(p.scale, p.x, p.y);
  }
  function scheduleWheelFlush() {
    if (wheelRaf) return;
    if (typeof requestAnimationFrame === 'function') {
      try { wheelRaf = requestAnimationFrame(flushWheelPending); } catch (_) { wheelRaf = 0; }
      if (wheelRaf) return;
    }
    /* 无 rAF 环境退化为微任务，保证 scale 最终生效 */
    wheelRaf = 1;
    Promise.resolve().then(flushWheelPending);
  }
  function onWheel(e) {
    if (destroyed || !e) return;
    if (!(e.ctrlKey || e.metaKey)) return;
    if (typeof e.preventDefault === 'function') { try { e.preventDefault(); } catch (_) {} }
    if (unavailable || fallback) return;
    var dy = Number(e.deltaY);
    if (!Number.isFinite(dy)) dy = 0;
    var factor = Math.exp(-clamp(dy, -400, 400) * 0.002);
    var base = wheelPending ? wheelPending.scale : scale;
    var target = clamp(base * factor, ZOOM_MIN, ZOOM_MAX);
    if (!wheelPending) wheelPending = { scale: target, x: NaN, y: NaN };
    wheelPending.scale = target;
    var pt = cursorFromEvent(e);
    if (pt) { wheelPending.x = pt.x; wheelPending.y = pt.y; }
    scheduleWheelFlush();
  }
  function onCursorMove(e) {
    if (destroyed || !e) return;
    var x = Number(e.clientX), y = Number(e.clientY);
    if (Number.isFinite(x) && Number.isFinite(y)) cursorPos = { x: x, y: y };
  }
  function bindWheel() {
    if (!scrollEl || typeof scrollEl.addEventListener !== 'function') return;
    try { scrollEl.addEventListener('wheel', onWheel, { passive: false }); } catch (_) {}
  }
  function unbindWheel() {
    if (!scrollEl || typeof scrollEl.removeEventListener !== 'function') return;
    try { scrollEl.removeEventListener('wheel', onWheel); } catch (_) {}
  }
  function bindCursorTracking() {
    var els = [container, scrollEl];
    for (var i = 0; i < els.length; i++) {
      var el = els[i];
      if (!el || typeof el.addEventListener !== 'function') continue;
      try {
        el.addEventListener('pointermove', onCursorMove, { passive: true });
        el.addEventListener('mousemove', onCursorMove, { passive: true });
        cursorEls.push(el);
      } catch (_) {}
    }
  }
  function unbindCursorTracking() {
    for (var i = 0; i < cursorEls.length; i++) {
      var el = cursorEls[i];
      if (!el || typeof el.removeEventListener !== 'function') continue;
      try { el.removeEventListener('pointermove', onCursorMove); } catch (_) {}
      try { el.removeEventListener('mousemove', onCursorMove); } catch (_) {}
    }
    cursorEls = [];
    cursorPos = null;
  }

  function onWindowResize() {
    if (destroyed) return;
    updateView();
    if (!o.fitOnResize) return;
    if (zoomMode !== 'fit' || fallback || unavailable || !doc || !pages.length) return;
    var next = computeFitScale();
    if (!Number.isFinite(next) || Math.abs(next - scale) < 1e-6) return;
    applyScale(next, 'fit');
  }

  function showUnavailable(err) {
    unavailable = true;
    cancelWheelPending();
    unbindAnchorDelegation();
    unbindWheel();
    unbindCursorTracking();
    pendingScaleAnchor = null;
    if (scrollEl) { scrollEl.remove(); scrollEl = null; }
    if (statusEl) statusEl.remove();
    var box = document.createElement('div');
    box.className = 'plr-pdf-error';
    var title = document.createElement('div');
    title.className = 'plr-pdf-error-title';
    title.textContent = 'PDF 不可用（文件缺失或无法读取）';
    var detail = document.createElement('div');
    detail.className = 'plr-pdf-error-detail';
    detail.textContent = (err && err.message) ? err.message : '';
    var link = document.createElement('a');
    link.className = 'plb-link';
    link.textContent = '正在准备 PDF 文件…';
    box.appendChild(title);
    box.appendChild(detail);
    box.appendChild(link);
    container.appendChild(box);
    loadBlobUrl().then(function (url) {
      if (destroyed) return;
      link.href = url;
      link.target = '_blank';
      link.rel = 'noopener';
      link.textContent = '尝试直接打开 PDF 文件';
    }, function (e) {
      if (destroyed) return;
      link.remove();
      var fail = document.createElement('div');
      fail.className = 'plr-pdf-error-detail';
      fail.textContent = '无法带鉴权获取 PDF 文件：' + ((e && e.message) || '未知错误');
      box.appendChild(fail);
    });
    updateView();
  }

  function showFallback(notice) {
    fallback = true;
    cancelWheelPending();
    cleanupPage();
    unbindAnchorDelegation();
    unbindWheel();
    unbindCursorTracking();
    pendingScaleAnchor = null;
    if (scrollEl) { scrollEl.remove(); scrollEl = null; }
    if (statusEl) { statusEl.remove(); statusEl = null; }
    var note = document.createElement('div');
    note.className = 'plr-pdf-fallback-note';
    note.textContent = notice || 'PDF.js 不可用，已降级为浏览器内置查看（仅支持页级锚点）';
    container.appendChild(note);
    var loadingEl = document.createElement('div');
    loadingEl.className = 'plr-pdf-status';
    loadingEl.textContent = '正在加载降级阅读器…';
    frameEl = document.createElement('iframe');
    frameEl.className = 'plr-pdf-frame';
    frameEl.title = 'PDF';
    container.appendChild(loadingEl);
    container.appendChild(frameEl);
    if (o.onFallback) { try { o.onFallback(); } catch (e) {} }
    if (o.onReady) { try { o.onReady({ numPages: 0, fallback: true }); } catch (e) {} }
    updateView();
    loadBlobUrl().then(function (url) {
      if (destroyed || !frameEl) return;
      loadingEl.remove();
      frameEl.src = url + '#page=' + (currentPage || 1) + '&zoom=page-width';
    }, function (e) {
      if (destroyed) return;
      loadingEl.remove();
      if (frameEl) { frameEl.remove(); frameEl = null; }
      var fail = document.createElement('div');
      fail.className = 'plr-pdf-fallback-note';
      fail.textContent = 'PDF 降级加载失败（无法带鉴权获取 PDF）：' +
        ((e && e.message) || '未知错误') + '。仍可写页级/区域锚点，或重新打开重试。';
      container.appendChild(fail);
    });
  }

  function handleLoadError(err) {
    if (destroyed) return;
    var msg = String((err && err.message) || '');
    var isMissing = (err && (err.name === 'MissingPDFException' || err.name === 'UnexpectedResponseException' || err.status === 404)) ||
      /\b404\b/.test(msg) || /missing/i.test(msg);
    if (isMissing) showUnavailable(err);
    else showFallback('PDF.js 加载失败，已降级为浏览器内置查看（仅支持页级锚点）');
  }

  function init() {
    /* 浏览器走同源 import；测试可注入等价 pdf.js 模块以触发无文本层/Worker 失败降级路径 */
    var source = o.pdfjsLib ? Promise.resolve(o.pdfjsLib) : import(PDFJS_URL);
    return source.then(function (mod) {
      if (destroyed) return;
      pdfjsLib = mod;
      if (!pdfjsLib.getDocument) throw new Error('pdf.js 模块缺少 getDocument');
      if (pdfjsLib.GlobalWorkerOptions) pdfjsLib.GlobalWorkerOptions.workerSrc = WORKER_URL;
      var params = {
        url: o.url,
        cMapUrl: '/app/vendor/pdfjs/cmaps/',
        cMapPacked: true,
        standardFontDataUrl: '/app/vendor/pdfjs/standard_fonts/',
        wasmUrl: '/app/vendor/pdfjs/wasm/',
      };
      if (o.headers && Object.keys(o.headers).length) params.httpHeaders = o.headers;
      loadingTask = pdfjsLib.getDocument(params);
      return loadingTask.promise;
    }).then(function (d) {
      if (destroyed) { try { d.destroy(); } catch (e) {} return; }
      doc = d;
      numPages = d.numPages || 0;
      if (!numPages) {
        showUnavailable(new Error('PDF 没有页面'));
        return;
      }
      if (statusEl) statusEl.remove();
      return buildPages();
    }).catch(function (e) {
      if (destroyed) return;
      handleLoadError(e);
    });
  }

  scrollEl.addEventListener('scroll', onScroll, { passive: true });
  bindWheel();
  bindAnchorDelegation();
  bindCursorTracking();
  document.addEventListener('mouseup', onMouseUp);
  document.addEventListener('keyup', onKeyUp);
  document.addEventListener('selectionchange', onSelectionChangeForPreview);
  window.addEventListener('resize', onWindowResize, { passive: true });

  function goToPage(n) {
    n = Math.max(1, Math.floor(Number(n) || 1));
    if (numPages) n = Math.min(n, numPages);
    if (fallback) {
      setCurrentPage(n, true);
      if (frameEl && blobUrl) frameEl.src = blobUrl + '#page=' + n + '&zoom=page-width';
      return;
    }
    if (unavailable) return;
    if (!pages.length) { pendingGo = n; setCurrentPage(n, true); return; }
    var box = pages[n - 1];
    if (!box) return;
    var top = box.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop;
    scrollEl.scrollTop = Math.max(0, top - 8);
    renderPage(n);
    setCurrentPage(n, true);
    updateView();
  }

  function getAnchorPoint(anchor) {
    if (!anchor || !anchor.page) return null;
    if (unavailable) return null;
    if (fallback) {
      var cr0 = container.getBoundingClientRect();
      return { x: cr0.right - 10, y: cr0.top + cr0.height * 0.35, visible: true };
    }
    var box = pages[anchor.page - 1];
    if (!box) return null;
    var r = anchor.rects && anchor.rects[0];
    var fx = r ? r[2] : 0.92;
    var fy = r ? (r[1] + r[3]) / 2 : 0.08;
    var br = box.getBoundingClientRect();
    var cr = container.getBoundingClientRect();
    var x = br.left + br.width * clamp(fx, 0, 1);
    var y = br.top + br.height * clamp(fy, 0, 1);
    var visible = y >= cr.top + 4 && y <= cr.bottom - 4 && x >= cr.left && x <= cr.right;
    return {
      x: clamp(x, cr.left + 8, cr.right - 8),
      y: clamp(y, cr.top + 8, cr.bottom - 8),
      visible: visible,
    };
  }

  function anchorElsInBox(box, anchor) {
    if (!box || !anchor || anchor.id == null) return [];
    var layer = typeof box.querySelector === 'function' ? box.querySelector('.plr-anchor-layer') : null;
    if (!layer) return [];
    var all = [];
    if (typeof layer.querySelectorAll === 'function') {
      try { all = Array.prototype.slice.call(layer.querySelectorAll('.plr-anchor-rect,.plr-anchor-page')); } catch (e) { all = []; }
    }
    if (!all.length && layer._children) all = layer._children.slice();
    var want = String(anchor.id);
    var out = [];
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (!el) continue;
      var nid = el.__lxpNoteId;
      if (nid == null && typeof el.getAttribute === 'function') {
        try { nid = el.getAttribute('data-note-id'); } catch (e) {}
      }
      if (nid == null && el.dataset && el.dataset.noteId != null) nid = el.dataset.noteId;
      if (nid != null && String(nid) === want) out.push(el);
    }
    return out;
  }
  function removeFlashTemps() {
    if (!flashState || !Array.isArray(flashState.tempEls)) return;
    for (var i = 0; i < flashState.tempEls.length; i++) {
      try { if (flashState.tempEls[i] && flashState.tempEls[i].remove) flashState.tempEls[i].remove(); } catch (_) {}
    }
    flashState.tempEls = [];
  }
  function tempStillInLayer(t, layer) {
    if (!t || !layer) return false;
    try {
      if (Array.isArray(layer._children)) return layer._children.indexOf(t) >= 0;
      return t.parentNode === layer || t.parentElement === layer;
    } catch (_) { return false; }
  }
  function applyFlashToBox(box, pageNo) {
    if (!flashState || !box || flashState.page !== pageNo) return;
    if (Date.now() > flashState.until) { flashState = null; return; }
    var matched = false;
    if (flashState.noteId != null) {
      var els = anchorElsInBox(box, { id: flashState.noteId });
      for (var i = 0; i < els.length; i++) {
        if (!els[i]) continue;
        addElClass(els[i], 'plr-anchor-flash');
        matched = true;
      }
    }
    if (matched) return;
    /* 没有命中已有锚点元素（无 id，或元素尚未渲染）：用临时覆盖元素完成 1.2s 闪烁 */
    if (!Array.isArray(flashState.tempEls)) flashState.tempEls = [];
    var layer = typeof box.querySelector === 'function' ? box.querySelector('.plr-anchor-layer') : null;
    if (flashState.tempEls.length) {
      var anyAttached = false;
      for (var a = 0; a < flashState.tempEls.length; a++) {
        if (tempStillInLayer(flashState.tempEls[a], layer)) { anyAttached = true; break; }
      }
      if (anyAttached) return;
      flashState.tempEls = [];
    }
    if (!layer) return;
    var rects = Array.isArray(flashState.rects) ? flashState.rects : [];
    var made = [];
    if (rects.length) {
      for (var k = 0; k < rects.length; k++) {
        var r = rects[k];
        if (!Array.isArray(r) || r.length !== 4) continue;
        var d = document.createElement('div');
        setElClass(d, 'plr-anchor-rect plr-anchor-flash plr-anchor-flash-temp');
        d.style.left = (r[0] * 100) + '%';
        d.style.top = (r[1] * 100) + '%';
        d.style.width = ((r[2] - r[0]) * 100) + '%';
        d.style.height = ((r[3] - r[1]) * 100) + '%';
        try { layer.appendChild(d); made.push(d); } catch (_) {}
      }
    }
    if (!made.length) {
      var tag = document.createElement('div');
      setElClass(tag, 'plr-anchor-page plr-anchor-flash');
      tag.textContent = '第 ' + pageNo + ' 页';
      try { layer.appendChild(tag); made.push(tag); } catch (_) {}
    }
    flashState.tempEls = made;
  }
  function clearFlash() {
    if (flashTimer) { try { clearTimeout(flashTimer); } catch (e) {} flashTimer = null; }
    if (flashState) {
      var box = pages[flashState.page - 1];
      if (box) {
        var els = anchorElsInBox(box, { id: flashState.noteId });
        for (var i = 0; i < els.length; i++) {
          if (!els[i]) continue;
          removeElClass(els[i], 'plr-anchor-flash');
        }
      }
      removeFlashTemps();
      flashState = null;
    }
  }
  function scrollToAnchor(anchor, opts) {
    if (destroyed || fallback || unavailable) return false;
    if (!anchor || typeof anchor !== 'object') return false;
    var page = Math.floor(Number(anchor.page));
    if (!Number.isFinite(page) || page < 1) return false;
    if (numPages && page > numPages) return false;
    if (!pages.length || page > pages.length || !scrollEl) return false;
    var box = pages[page - 1];
    if (!box) return false;
    var o = opts || {};
    var flashMs = o.flashMs == null ? 1200 : Number(o.flashMs);
    if (!Number.isFinite(flashMs) || flashMs < 0) flashMs = 1200;
    var sr = scrollEl.getBoundingClientRect();
    var br = box.getBoundingClientRect();
    if (!sr) return false;
    var boxTop = br.top - sr.top + (scrollEl.scrollTop || 0);
    var rects = Array.isArray(anchor.rects) ? anchor.rects.slice() : [];
    var r = rects.length ? rects[0] : null;
    var targetTop;
    if (Array.isArray(r) && r.length === 4 && br.height && sr.height) {
      var cy = ((Number(r[1]) + Number(r[3])) / 2) * br.height;
      targetTop = boxTop + cy - sr.height / 2;
    } else {
      targetTop = boxTop - 8;
    }
    try { scrollEl.scrollTop = Math.max(0, targetTop); } catch (e) {}
    setCurrentPage(page, true);
    renderPage(page);
    clearFlash();
    if ((anchor.id != null || o.forceFlash) && flashMs > 0) {
      flashState = {
        noteId: anchor.id != null ? String(anchor.id) : null,
        page: page,
        rects: rects,
        until: Date.now() + flashMs,
        tempEls: [],
      };
      applyFlashToBox(box, page);
      flashTimer = setTimeout(function () {
        flashTimer = null;
        if (destroyed) return;
        clearFlash();
      }, flashMs);
    }
    return true;
  }
  function goToAnchor(anchor) {
    try {
      if (destroyed || unavailable) return false;
      if (!anchor || typeof anchor !== 'object') return false;
      var page = Math.floor(Number(anchor.page));
      if (!Number.isFinite(page) || page < 1) return false;
      if (numPages && page > numPages) return false;
      var idVal = anchor.id != null ? anchor.id : anchor.noteId;
      var mapId = idVal != null ? String(idVal) : null;
      var rects = Array.isArray(anchor.rects) ? anchor.rects.slice() : [];
      if (fallback) { goToPage(page); return true; }
      if (!pages.length) {
        goToPage(page);
        pendingFlashAnchor = { id: mapId, page: page, rects: rects };
        return true;
      }
      if (page > pages.length) return false;
      var ok = scrollToAnchor({ id: mapId, page: page, rects: rects }, { flashMs: 1200, forceFlash: true });
      return !!ok;
    } catch (_) {
      return false;
    }
  }
  function getVisibleAnchors() {
    if (destroyed || fallback || unavailable || !scrollEl || !anchors.length) return [];
    var sr;
    try { sr = scrollEl.getBoundingClientRect(); } catch (e) { return []; }
    if (!sr || !sr.height || !sr.width) return [];
    var out = [];
    var seen = {};
    for (var i = 0; i < anchors.length; i++) {
      var a = anchors[i];
      if (!a || a.id == null) continue;
      var idStr = String(a.id);
      if (seen[idStr]) continue;
      var box = pages[Math.floor(Number(a.page)) - 1];
      if (!box || typeof box.getBoundingClientRect !== 'function') continue;
      var br = box.getBoundingClientRect();
      if (!br || !br.width || !br.height) continue;
      var visible = false;
      var rects = Array.isArray(a.rects) ? a.rects : [];
      if (rects.length) {
        for (var k = 0; k < rects.length; k++) {
          var r = rects[k];
          if (!Array.isArray(r) || r.length !== 4) continue;
          var left = br.left + Number(r[0]) * br.width;
          var right = br.left + Number(r[2]) * br.width;
          var top = br.top + Number(r[1]) * br.height;
          var bottom = br.top + Number(r[3]) * br.height;
          if (right > sr.left && left < sr.right && bottom > sr.top && top < sr.bottom) {
            visible = true;
            break;
          }
        }
      } else {
        visible = br.bottom > sr.top && br.top < sr.bottom && br.right > sr.left && br.left < sr.right;
      }
      if (visible) { seen[idStr] = true; out.push(idStr); }
    }
    return out;
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearFlash();
    pendingFlashAnchor = null;
    pendingScaleAnchor = null;
    cancelWheelPending();
    unbindAnchorDelegation();
    unbindWheel();
    unbindCursorTracking();
    downPos = null;
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    document.removeEventListener('mouseup', onMouseUp);
    document.removeEventListener('keyup', onKeyUp);
    document.removeEventListener('selectionchange', onSelectionChangeForPreview);
    clearSelPreview();
    window.removeEventListener('resize', onWindowResize);
    if (scrollEl) { try { scrollEl.removeEventListener('scroll', onScroll); } catch (e) {} }
    cleanupPage();
    try { if (loadingTask && loadingTask.destroy) loadingTask.destroy(); } catch (e) {}
    try { if (doc && doc.destroy) doc.destroy(); } catch (e) {}
    revokeBlobUrl();
    if (frameEl) { try { frameEl.remove(); } catch (e) {} frameEl = null; }
  }

  init();

  return {
    destroy: destroy,
    goToPage: goToPage,
    getCurrentPage: function () { return currentPage; },
    getPageCount: function () { return numPages; },
    getAnchorPoint: getAnchorPoint,
    setAnchors: setAnchors,
    scrollToAnchor: scrollToAnchor,
    goToAnchor: goToAnchor,
    getVisibleAnchors: getVisibleAnchors,
    clearSelection: clearSelection,
    clearSelectionVisuals: clearSelectionVisuals,
    getFormulaSelection: getFormulaSelection,
    zoomIn: zoomIn,
    zoomOut: zoomOut,
    setZoom: setZoom,
    applyScaleAtPoint: applyScaleAtPoint,
    fitWidth: fitWidth,
    getZoom: function () { return scale; },
    getZoomMode: function () { return zoomMode; },
    isFitWidth: function () { return zoomMode === 'fit'; },
    isFallback: function () { return fallback; },
    isUnavailable: function () { return unavailable; },
  };
}
