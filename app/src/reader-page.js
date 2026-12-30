/**
 * reader-page.js · 切片 5 独立阅读器页控制器
 * ------------------------------------------------------------
 * 只发 GET 请求（读论文、读笔记；PDF 流由 pdf-reader 经 GET 发出）。
 * 不新建/修改/删除笔记与布局：笔记写入口只在画布侧，经用户保存或 AI API 发生。
 * 双窗口联动的界面命令与视图事件只走 paper-live-channel.js 白名单消息。
 */
import {createPdfReader, computeSelectionToolbarPos, extractRangeClientRects, pageRectsToClientRects} from './pdf-reader.js';
import {toast} from './toast.js';
import {
  createLiveChannel,
  computeNoteOrder,
  LIVE_MAX_VISIBLE_IDS,
  LIVE_VIEW_STATE_THROTTLE_MS,
  LIVE_OFFLINE_MS,
  LXP_MAIN_WINDOW_NAME,
  LXP_MAIN_WINDOW_PATH,
  READER_PAGE_PATH,
} from './paper-live-channel.js';
import {buildSnapshotFromSelection, createSelectionReporter} from './reader-ai-context.js';
import {createPaperEventsClient} from './paper-events-client.js';
import {noteAnchors, regionCount} from './paper-note-anchors.js';
import {NOTE_PALETTE, normalizeNoteColor, assignNoteColors, hexToRgba} from './paper-note-colors.js';
import {computeMarginMarkerLayout, computeHoverTargetAt} from './paper-margin-layout.js';

export const READER_LAUNCH_RETRY_MS = 1000;
export const READER_LAUNCH_TIMEOUT_MS = 10000;
const NOTES_RELOAD_RETRY_MS = 300;

const PAPER_PARAM_RE = /^p_[A-Za-z0-9-]+$/;
const NOTE_PARAM_RE = /^pn_[A-Za-z0-9-]+$/;
const NOTE_ID_RE = /^pn_[A-Za-z0-9-]+$/;

function isValidNoteId(v) {
  return typeof v === 'string' && NOTE_ID_RE.test(v);
}

/* 远程访问时与 sync.js 的 getToken() 同键（localStorage['lxp_token']）带上 Bearer；
   未配置令牌时不加假头（本机回环免令牌）。EventSource 无法带 Authorization 头，另用同键令牌拼 ?token=。 */
function readerToken(lsOverride) {
  try {
    var ls = lsOverride || (typeof globalThis !== 'undefined' ? globalThis.localStorage : null);
    var token = ls && typeof ls.getItem === 'function' ? ls.getItem('lxp_token') : null;
    return token ? token : '';
  } catch (_) { return ''; }
}

function readerHeaders(lsOverride) {
  var h = {};
  var token = readerToken(lsOverride);
  if (token) h.Authorization = 'Bearer ' + token;
  return h;
}

function parseSearch(search) {
  var s = String(search || '');
  if (s.charAt(0) === '?') s = s.slice(1);
  if (!s) return { paper: null, note: null };
  try {
    if (typeof URLSearchParams === 'function') {
      var p = new URLSearchParams(s);
      return { paper: p.get('paper'), note: p.get('note') };
    }
  } catch (_) {}
  var out = { paper: null, note: null };
  var parts = s.split('&');
  for (var i = 0; i < parts.length; i++) {
    if (!parts[i]) continue;
    var eq = parts[i].indexOf('=');
    var k = eq >= 0 ? parts[i].slice(0, eq) : parts[i];
    var v = eq >= 0 ? parts[i].slice(eq + 1) : '';
    try { k = decodeURIComponent(k.replace(/\+/g, ' ')); } catch (_) {}
    try { v = decodeURIComponent(v.replace(/\+/g, ' ')); } catch (_) {}
    if (k === 'paper') out.paper = v;
    else if (k === 'note') out.note = v;
  }
  return out;
}

function setElClass(el, cls) {
  if (!el) return;
  el.className = String(cls || '');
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
function toggleClass(el, cls, on) {
  if (!el) return;
  var want = !!on;
  try {
    if (el.classList && typeof el.classList.toggle === 'function') el.classList.toggle(cls, want);
  } catch (_) {}
  var cur = String(el.className || '').split(/\s+/).filter(Boolean);
  var idx = cur.indexOf(cls);
  if (want && idx < 0) cur.push(cls);
  if (!want && idx >= 0) cur.splice(idx, 1);
  var nextStr = cur.join(' ');
  if (String(el.className || '') !== nextStr) el.className = nextStr;
}
function clearChildren(el) {
  if (!el) return;
  try {
    if (Array.isArray(el._children)) {
      while (el._children.length) {
        var child = el._children[el._children.length - 1];
        if (typeof el.removeChild === 'function') el.removeChild(child);
        else el._children.pop();
      }
    }
    if (typeof el.innerHTML === 'string' || 'innerHTML' in el) el.innerHTML = '';
  } catch (_) {}
}
function collectElsByClass(root, cls) {
  var out = [];
  if (!root) return out;
  try {
    if (typeof root.querySelectorAll === 'function') {
      var list = root.querySelectorAll('.' + cls);
      if (list && typeof list.length === 'number') {
        for (var i = 0; i < list.length; i++) if (list[i]) out.push(list[i]);
      }
    }
  } catch (_) {}
  if (out.length) return out;
  var stack = [root];
  var guard = 0;
  while (stack.length && guard++ < 20000) {
    var node = stack.pop();
    var kids = node && node._children;
    if (!Array.isArray(kids)) continue;
    for (var j = kids.length - 1; j >= 0; j--) {
      var c = kids[j];
      if (!c) continue;
      var tokens = String(c.className || '').split(/\s+/);
      if (tokens.indexOf(cls) >= 0) out.push(c);
      stack.push(c);
    }
  }
  return out;
}
function anchorElNoteId(el) {
  if (!el) return null;
  if (el.__lxpNoteId != null) return String(el.__lxpNoteId);
  try {
    if (typeof el.getAttribute === 'function') {
      var v = el.getAttribute('data-note-id');
      if (v != null) return String(v);
    }
  } catch (_) {}
  if (el.dataset) {
    if (el.dataset.noteId != null) return String(el.dataset.noteId);
    if (el.dataset.note != null) return String(el.dataset.note);
  }
  return null;
}
function anchorElPage(el) {
  var node = el;
  var depth = 0;
  while (node && depth++ < 10) {
    if (node.dataset && node.dataset.page != null && node.dataset.page !== '') return String(node.dataset.page);
    try {
      if (typeof node.getAttribute === 'function') {
        var v = node.getAttribute('data-page');
        if (v != null && v !== '') return String(v);
      }
    } catch (_) {}
    node = node.parent || node.parentNode || node.parentElement || null;
  }
  return null;
}
function colorVarSet(el, color) {
  if (!el || !el.style || !color) return;
  try { if (typeof el.style.setProperty === 'function') el.style.setProperty('--note-color', color); } catch (_) {}
  try { el.style['--note-color'] = color; } catch (_) {}
}
function colorApply(el, color) {
  if (!el || !color) return;
  colorVarSet(el, color);
  if (el.style) {
    try { el.style.borderColor = color; } catch (_) {}
    /* 0A D-77：编号块整块底色与笔记/划词色一致 */
    try { el.style.background = hexToRgba(color, 0.5); } catch (_) {}
    try { el.style.backgroundColor = hexToRgba(color, 0.5); } catch (_) {}
  }
}

export function createReaderPageController(opts) {
  var o = opts || {};
  var winArg = o.win || (typeof window !== 'undefined' ? window : globalThis);
  var cfg = {
    root: o.root || (typeof document !== 'undefined' ? document.getElementById('readerApp') : null),
    win: winArg,
    doc: null,
    search: typeof o.search === 'string'
      ? o.search
      : ((winArg && winArg.location && winArg.location.search) || ''),
    fetchImpl: typeof o.fetchImpl === 'function'
      ? o.fetchImpl
      : ((winArg && typeof winArg.fetch === 'function')
        ? winArg.fetch.bind(winArg)
        : (typeof fetch === 'function' ? fetch : null)),
    headersFn: typeof o.headersFn === 'function'
      ? o.headersFn
      : function () { return readerHeaders(o.localStorage); },
    pdfFactory: typeof o.pdfFactory === 'function' ? o.pdfFactory : createPdfReader,
    toastFn: typeof o.toastFn === 'function' ? o.toastFn : toast,
    channel: o.channel || null,
    instanceId: typeof o.instanceId === 'string' ? o.instanceId : null,
    transportOpts: {},
    now: typeof o.now === 'function' ? o.now : function () { return Date.now(); },
    setT: typeof o.setTimeout === 'function' ? o.setTimeout : function (fn, ms) { return setTimeout(fn, ms); },
    clearT: typeof o.clearTimeout === 'function' ? o.clearTimeout : function (id) { clearTimeout(id); },
    EventSourceImpl: typeof o.EventSourceImpl === 'function' ? o.EventSourceImpl : null,
    enableEventsPolling: o.enableEventsPolling === true,
    selectionDebounceMs: (typeof o.selectionDebounceMs === 'number' &&
      Number.isFinite(o.selectionDebounceMs) && o.selectionDebounceMs >= 0) ? o.selectionDebounceMs : 80,
  };
  cfg.doc = o.doc || (cfg.root && cfg.root.ownerDocument) ||
    (cfg.win && cfg.win.document) || (typeof document !== 'undefined' ? document : null);
  ['BroadcastChannel', 'localStorage', 'addEventListener', 'removeEventListener'].forEach(function (k) {
    if (Object.prototype.hasOwnProperty.call(o, k)) cfg.transportOpts[k] = o[k];
  });

  var state = {
    pageState: 'booting',
    canvasLink: 'idle',
    livelinkAvailable: true,
    paperId: null,
    noteParam: null,
    paper: null,
    notes: [],
    order: { byId: new Map(), ids: [] },
    noteColors: new Map(),
    conceptsOpen: false,
    currentPage: 1,
    pdfReader: null,
    channel: null,
    selfId: '',
    transport: 'none',
    boundCanvasId: null,
    lastPeerAt: 0,
    readerReachable: false,
    hoverNoteId: null,
    pendingSelection: null,
    pendingView: false,
    attempts: 0,
    openingFocusNoteId: null,
    launchStartedAt: 0,
    launchedLxp: false,
    timeoutToasted: false,
    notesReload: { inFlight: false, rerun: false, pendingBroadcast: false, retries: 0, lastNoteId: null },
    paperMetaReload: { inFlight: false, rerun: false },
    selectionReporter: null,
    eventsClient: null,
    lastSelectionInfo: null,
    lastDraftSnapshot: null,
    selectionDebounceTimer: null,
    panelOpen: false,
    panelSnapshot: null,
    askSending: false,
    destroyed: false,
  };

  var els = null;
  var retryTimer = null;
  var peerDeadlineTimer = null;
  var viewThrottleTimer = null;
  var notesRetryTimer = null;
  var pagehideBound = false;
  var hashchangeBound = false;
  var pendingHashNoteId = null;
  var initialNotesReady = false;
  var keydownBound = false;
  var startPromise = null;
  var toolbarFollowBound = false;
  var selectionFollowBound = false;
  var scrollFollowBound = false;
  var pdfScrollBound = false;
  var marginSyncBound = false;
  var marginSyncRaf = 0;
  var marginSyncTimer = null;
  var marginSyncScheduled = false;
  var marginListeners = [];
  /* 悬停命中几何缓存：{ pdfEl, boxes:[{id,x1,y1,x2,y2}] }（相对 pdfEl 坐标，不存元素引用）；
     滚动/缩放/换页/锚点重建等布局变化经 scheduleMarginSync 置空，下次 pointermove 同步重建 */
  var hoverGeomCache = null;
  var MARKER_HEIGHT_PX = 30;
  var MARKER_GAP_PX = 4;
  /* 为右下角常显的 .rdr-concepts-toggle 预留安全区（bottom:8px + 高约 23px + 约 9px 间距） */
  var MARKER_BOTTOM_INSET_PX = 40;
  var followScrollEl = null;
  var toolbarPos = null;
  var panelPos = null;
  var lastSelectionClientRects = null;
  var SEL_BAR_FALLBACK_W = 320;
  var SEL_BAR_FALLBACK_H = 32;
  var ASK_BTN_FALLBACK_W = 64;
  var ASK_BTN_FALLBACK_H = 30;
  var ASK_PANEL_FALLBACK_W = 320;
  var ASK_PANEL_FALLBACK_H = 180;
  var EDGE_PAD = 8;
  var ASK_GAP = 8;

  function nowFn() { return cfg.now(); }
  function clearTimer(id) {
    if (id != null) {
      try { cfg.clearT(id); } catch (_) {}
    }
  }
  function notesUrl() {
    return '/api/paper-library/papers/' + encodeURIComponent(state.paperId) + '/notes';
  }
  function apiGet(path) {
    var headers = {};
    try { headers = cfg.headersFn() || {}; } catch (_) { headers = {}; }
    return Promise.resolve().then(function () {
      if (typeof cfg.fetchImpl !== 'function') throw new Error('fetch unavailable');
      return cfg.fetchImpl(path, {
        method: 'GET',
        headers: headers,
        credentials: 'same-origin',
        cache: 'no-store',
      });
    }).then(function (r) {
      if (!r) throw new Error('无响应');
      var parse = (typeof r.json === 'function') ? r.json() : Promise.resolve({});
      return Promise.resolve(parse).catch(function () { return {}; }).then(function (d) {
        if (!r.ok) {
          var e = new Error((d && d.error) || ('HTTP ' + r.status));
          e.status = r.status;
          e.code = d && d.code;
          throw e;
        }
        return d || {};
      });
    });
  }

  function findNote(id) {
    for (var i = 0; i < state.notes.length; i++) {
      var n = state.notes[i];
      if (n && n.id === id) return n;
    }
    return null;
  }

  function createSvgElInDoc(tag) {
    var doc = cfg.doc;
    if (!doc) return null;
    try {
      if (typeof doc.createElementNS === 'function') return doc.createElementNS('http://www.w3.org/2000/svg', tag);
    } catch (_) {}
    try { return doc.createElement(tag); } catch (_) { return null; }
  }
  function readRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      var r = el.getBoundingClientRect();
      if (!r) return null;
      var left = Number(r.left), top = Number(r.top);
      var right = r.right != null ? Number(r.right) : left + Number(r.width);
      var bottom = r.bottom != null ? Number(r.bottom) : top + Number(r.height);
      if (!Number.isFinite(left) || !Number.isFinite(top) ||
          !Number.isFinite(right) || !Number.isFinite(bottom)) return null;
      return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
    } catch (_) { return null; }
  }
  function collectAnchorEls() {
    var out = collectElsByClass(cfg.root, 'plr-anchor-rect');
    if (!out.length && els && els.pdfEl && els.pdfEl !== cfg.root) {
      out = collectElsByClass(els.pdfEl, 'plr-anchor-rect');
    }
    return out;
  }
  function noteColorOf(id) {
    var c = '';
    try {
      if (state.noteColors && typeof state.noteColors.get === 'function') c = state.noteColors.get(id) || '';
    } catch (_) { c = ''; }
    if (!c) {
      var n = findNote(id);
      if (n) c = normalizeNoteColor(n.color);
    }
    return normalizeNoteColor(c);
  }
  function syncHoverDomClasses() {
    if (!els) return;
    var hoverId = state.hoverNoteId;
    if (els.ballRefs && typeof els.ballRefs.forEach === 'function') {
      els.ballRefs.forEach(function (ref, id) {
        if (ref && ref.btn) toggleClass(ref.btn, 'plr-note-hover', !!hoverId && id === hoverId);
      });
    }
    var anchors = collectAnchorEls();
    for (var i = 0; i < anchors.length; i++) {
      var el = anchors[i];
      var nid = anchorElNoteId(el);
      var on = !!hoverId && nid === hoverId;
      toggleClass(el, 'plr-note-hover', on);
      toggleClass(el, 'plr-anchor-hover', on);
    }
    var items = collectElsByClass(els.conceptsPanelEl, 'rdr-concept-item');
    for (var j = 0; j < items.length; j++) {
      var it = items[j];
      var cid = null;
      if (it && it.dataset) cid = it.dataset.note != null ? String(it.dataset.note) : (it.dataset.noteId != null ? String(it.dataset.noteId) : null);
      toggleClass(it, 'plr-note-hover', !!hoverId && cid === hoverId);
    }
  }
  function setHoverNoteId(nextId) {
    var next = nextId || null;
    if (state.hoverNoteId === next) return;
    state.hoverNoteId = next;
    syncHoverDomClasses();
  }
  function onPdfPointerMove(e) {
    if (state.destroyed || !els || !els.pdfEl) return;
    var x = Number(e && e.clientX);
    var y = Number(e && e.clientY);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    var pdfRect = readRect(els.pdfEl);
    var ox = pdfRect ? pdfRect.left : 0;
    var oy = pdfRect ? pdfRect.top : 0;
    var cache = hoverGeomCache;
    if (!cache || cache.pdfEl !== els.pdfEl) {
      var anchors = collectAnchorEls();
      var boxes = [];
      for (var i = 0; i < anchors.length; i++) {
        var el = anchors[i];
        var id = anchorElNoteId(el);
        if (!id) continue;
        var r = readRect(el);
        if (!r || !(r.width > 0) || !(r.height > 0)) continue;
        boxes.push({ id: id, x1: r.left - ox, y1: r.top - oy, x2: r.right - ox, y2: r.bottom - oy });
      }
      /* 空结果也缓存为空数组，避免空锚点列表每次都重建 */
      cache = { pdfEl: els.pdfEl, boxes: boxes };
      hoverGeomCache = cache;
    }
    var hit = computeHoverTargetAt(cache.boxes, x - ox, y - oy);
    setHoverNoteId(hit);
  }
  function onPdfPointerLeave() {
    if (state.destroyed) return;
    setHoverNoteId(null);
  }
  function bindMarginEvent(target, type, fn, capture, passive) {
    if (!target || typeof target.addEventListener !== 'function') return;
    try {
      if (passive) target.addEventListener(type, fn, { passive: true, capture: !!capture });
      else if (capture) target.addEventListener(type, fn, true);
      else target.addEventListener(type, fn);
    } catch (_) {
      try { target.addEventListener(type, fn); } catch (_) { return; }
    }
    marginListeners.push({ target: target, type: type, fn: fn, capture: !!capture });
  }
  function unbindMarginListeners() {
    for (var i = 0; i < marginListeners.length; i++) {
      var b = marginListeners[i];
      if (!b || !b.target || typeof b.target.removeEventListener !== 'function') continue;
      try {
        if (b.capture) b.target.removeEventListener(b.type, b.fn, true);
        else b.target.removeEventListener(b.type, b.fn);
      } catch (_) {}
    }
    marginListeners = [];
    marginSyncBound = false;
    hoverGeomCache = null;
  }
  function onMarginScroll() {
    if (state.destroyed) return;
    scheduleMarginSync();
    scheduleViewState();
  }
  function onMarginResize() {
    if (state.destroyed) return;
    scheduleMarginSync();
  }
  function bindMarginListeners() {
    if (marginSyncBound || !els) return;
    marginSyncBound = true;
    bindMarginEvent(els.pdfEl, 'scroll', onMarginScroll, true, true);
    var innerScrollers = collectElsByClass(els.pdfEl, 'plr-pdf-scroll');
    for (var scI = 0; scI < innerScrollers.length; scI++) bindMarginEvent(innerScrollers[scI], 'scroll', onMarginScroll, false, true);
    bindMarginEvent(els.pdfEl, 'pointermove', onPdfPointerMove, false, true);
    bindMarginEvent(els.pdfEl, 'pointerleave', onPdfPointerLeave, false, false);
    bindMarginEvent(els.pdfEl, 'mouseleave', onPdfPointerLeave, false, false);
    bindMarginEvent(cfg.win, 'resize', onMarginResize, false, true);
  }
  function rafCall(fn) {
    try {
      if (cfg.win && typeof cfg.win.requestAnimationFrame === 'function') return cfg.win.requestAnimationFrame(fn);
    } catch (_) {}
    try {
      if (typeof globalThis !== 'undefined' && typeof globalThis.requestAnimationFrame === 'function') {
        return globalThis.requestAnimationFrame(fn);
      }
    } catch (_) {}
    return null;
  }
  function rafCancel(id) {
    try {
      if (cfg.win && typeof cfg.win.cancelAnimationFrame === 'function') { cfg.win.cancelAnimationFrame(id); return; }
    } catch (_) {}
    try {
      if (typeof globalThis !== 'undefined' && typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(id);
      }
    } catch (_) {}
  }
  function scheduleMarginSync() {
    /* 先于早退清空悬停几何缓存：即使本轮同步已排队，布局变化后首次 pointermove 也会同步重建 */
    hoverGeomCache = null;
    if (state.destroyed || marginSyncScheduled) return;
    marginSyncScheduled = true;
    var run = function () {
      marginSyncScheduled = false;
      marginSyncRaf = 0;
      marginSyncTimer = null;
      if (state.destroyed) return;
      try { syncMarginMarkers(); } catch (_) {}
    };
    var rid = rafCall(run);
    if (rid != null) {
      marginSyncRaf = rid;
    } else {
      try { marginSyncTimer = cfg.setT(run, 0); } catch (_) { marginSyncScheduled = false; }
    }
  }
  function cancelMarginSync() {
    if (marginSyncRaf) {
      rafCancel(marginSyncRaf);
      marginSyncRaf = 0;
    }
    if (marginSyncTimer != null) {
      clearTimer(marginSyncTimer);
      marginSyncTimer = null;
    }
    marginSyncScheduled = false;
  }
  function pdfVisibleViewportRect() {
    if (!els || !els.pdfEl) return null;
    var sc = collectElsByClass(els.pdfEl, 'plr-pdf-scroll')[0];
    if (sc) {
      var sr = readRect(sc);
      if (sr && sr.height > 0 && sr.width > 0) return sr;
    }
    return readRect(els.pdfEl);
  }
  /* 0A D-77：当前 PDF 视口里实际出现的编号角标（.plr-anchor-badge）统一采集：
     /reader 右侧编号块与 view-state.visibleNoteIds 共用同一份 ID 列表，保证两侧数量一致 */
  function collectPdfVisibleBadges() {
    var vp = pdfVisibleViewportRect();
    var badgeEls = els && els.pdfEl ? collectElsByClass(els.pdfEl, 'plr-anchor-badge') : [];
    var centerByNote = new Map();
    var ids = [];
    var ratios = [];
    if (!vp || !(vp.height > 0)) return { hasBadges: badgeEls.length > 0, ids: ids, ratios: ratios, centerByNote: centerByNote };
    for (var i = 0; i < badgeEls.length; i++) {
      var be = badgeEls[i];
      if (!be) continue;
      var br = readRect(be);
      if (!br || !(br.width > 0) || !(br.height > 0)) continue;
      if (!(br.bottom > vp.top && br.top < vp.bottom && br.right > vp.left && br.left < vp.right)) continue;
      var bid = null;
      if (be.dataset) bid = be.dataset.noteId != null ? String(be.dataset.noteId) : (be.dataset.note != null ? String(be.dataset.note) : null);
      if (!bid && typeof be.getAttribute === 'function') bid = be.getAttribute('data-note-id');
      if (bid && !centerByNote.has(bid)) {
        centerByNote.set(bid, (br.top + br.bottom) / 2);
        ids.push(bid);
        ratios.push((br.top + br.bottom) / 2 - vp.top);
      }
    }
    /* 转成视口内比例 0..1：跨窗口/不同栏高都按同一相对位置上下同步移动 */
    var normRatios = ratios.map(function (offY) { return offY / vp.height; });
    return { hasBadges: badgeEls.length > 0, ids: ids, ratios: normRatios, centerByNote: centerByNote };
  }
  function syncMarginMarkers(vbInfoArg) {
    if (state.destroyed || !els || !els.ballsEl || !els.pdfEl || !els.bodyEl) return null;
    var railEl = els.ballsEl;
    var railRect = readRect(railEl);
    var vpRect = pdfVisibleViewportRect();
    if (!railRect || !(railRect.height > 0) || !vpRect || !(vpRect.height > 0)) return null;
    var bodyRect = readRect(els.bodyEl) || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    /* 0A D-77：编号块数量与分布严格对齐当前 PDF 视口内出现的编号角标（与 view-state 同源） */
    var vbInfo = vbInfoArg || collectPdfVisibleBadges();
    var hasBadgeDom = vbInfo.hasBadges;
    var byNote = new Map();
    if (!hasBadgeDom) {
      var anchorEls = collectAnchorEls();
      for (var i = 0; i < anchorEls.length; i++) {
        var el = anchorEls[i];
        var nid = anchorElNoteId(el);
        if (!nid) continue;
        var arr = byNote.get(nid);
        if (!arr) { arr = []; byNote.set(nid, arr); }
        arr.push(el);
      }
    }
    var badgeCenterByNote = new Map();
    for (var ri = 0; ri < vbInfo.ids.length; ri++) {
      badgeCenterByNote.set(vbInfo.ids[ri], (vbInfo.ratios[ri] || 0) * railRect.height);
    }
    var curPage = String(state.currentPage);
    var items = [];
    var ids = [];
    if (els.ballRefs && typeof els.ballRefs.forEach === 'function') {
      els.ballRefs.forEach(function (_ref, id) { ids.push(id); });
    }
    for (var k = 0; k < ids.length; k++) {
      var noteId = ids[k];
      if (hasBadgeDom) {
        var hasBadge = badgeCenterByNote.has(noteId);
        items.push({ id: noteId, centerYPx: hasBadge ? badgeCenterByNote.get(noteId) : 0, visible: hasBadge });
        continue;
      }
      var list = byNote.get(noteId) || [];
      var chosen = null;
      for (var a = 0; a < list.length; a++) {
        if (anchorElPage(list[a]) === curPage) { chosen = list[a]; break; }
      }
      if (!chosen && list.length) chosen = list[0];
      var box = chosen ? readRect(chosen) : null;
      var vis = false;
      var cy = 0;
      if (box && box.width > 0 && box.height > 0) {
        cy = (box.top + box.bottom) / 2 - railRect.top;
        vis = (box.bottom > vpRect.top + 1 && box.top < vpRect.bottom - 1 &&
               box.right > vpRect.left && box.left < vpRect.right);
      }
      items.push({ id: noteId, centerYPx: cy, visible: vis });
    }
    var layout = computeMarginMarkerLayout(items, {
      /* 为右下角常显的 .rdr-concepts-toggle 预留安全区，避免最底编号块被按钮遮挡 */
      railHeightPx: Math.max(0, railRect.height - MARKER_BOTTOM_INSET_PX),
      markerHeightPx: MARKER_HEIGHT_PX,
      gapPx: MARKER_GAP_PX,
    });
    var markerById = new Map();
    for (var m = 0; m < layout.markers.length; m++) markerById.set(layout.markers[m].id, layout.markers[m]);
    if (els.ballRefs && typeof els.ballRefs.forEach === 'function') {
      els.ballRefs.forEach(function (ref, id) {
        var mk = markerById.get(id);
        if (!mk || !ref || !ref.btn) return;
        if (mk.visible && ref.btn.style) {
          var wantTop = mk.topPx + 'px';
          if (ref.btn.style.top !== wantTop) {
            try { ref.btn.style.top = wantTop; } catch (_) {}
          }
        }
        var wantHidden = !mk.visible;
        if (ref.btn.hidden !== wantHidden) ref.btn.hidden = wantHidden;
      });
    }
    return layout;
  }
  function conceptLabel(n, num) {
    var text = '';
    if (n && typeof n.body === 'string') {
      var m = /^\s*#\s+(.+?)\s*$/m.exec(n.body);
      if (m && m[1]) text = m[1];
    }
    if (!text && n && typeof n.summary === 'string') text = n.summary.trim();
    if (!text && num != null) text = '#' + num;
    if (!text) text = '概念';
    return text.slice(0, 20);
  }
  function renderConcepts() {
    if (!els || !els.conceptsPanelEl || !cfg.doc) return;
    clearChildren(els.conceptsPanelEl);
    var concepts = [];
    for (var i = 0; i < state.notes.length; i++) {
      var n = state.notes[i];
      if (!n || n.type !== 'concept' || n.deletedAt) continue;
      concepts.push(n);
    }
    if (!concepts.length) {
      var empty = cfg.doc.createElement('div');
      setElClass(empty, 'rdr-concepts-empty');
      empty.textContent = '暂无概念笔记';
      els.conceptsPanelEl.appendChild(empty);
      return;
    }
    for (var j = 0; j < concepts.length; j++) {
      var c = concepts[j];
      var item = cfg.doc.createElement('button');
      setElClass(item, 'rdr-concept-item');
      item.type = 'button';
      if (item.dataset) item.dataset.note = c.id;
      try { if (typeof item.setAttribute === 'function') item.setAttribute('data-note', String(c.id)); } catch (_) {}
      var dot = cfg.doc.createElement('span');
      setElClass(dot, 'rdr-concept-dot');
      var manual = normalizeNoteColor(c.color);
      var color = manual || noteColorOf(c.id) || NOTE_PALETTE[j % NOTE_PALETTE.length];
      if (dot.style) { try { dot.style.background = color; } catch (_) {} }
      colorVarSet(dot, color);
      var num = state.order && state.order.byId ? state.order.byId.get(c.id) : null;
      var label = cfg.doc.createElement('span');
      setElClass(label, 'rdr-concept-label');
      label.textContent = conceptLabel(c, num);
      item.appendChild(dot);
      item.appendChild(label);
      colorVarSet(item, color);
      toggleClass(item, 'plr-note-hover', state.hoverNoteId === c.id);
      (function (cid) {
        item.onclick = function () { if (!state.destroyed) requestOpenCanvasForNote(cid); };
      })(c.id);
      els.conceptsPanelEl.appendChild(item);
    }
  }
  function toggleConceptsPanel() {
    if (!els || !els.conceptsPanelEl) return;
    var open = !state.conceptsOpen;
    state.conceptsOpen = open;
    els.conceptsPanelEl.hidden = !open;
    if (els.conceptsToggleEl) {
      toggleClass(els.conceptsToggleEl, 'active', open);
      try {
        if (typeof els.conceptsToggleEl.setAttribute === 'function') {
          els.conceptsToggleEl.setAttribute('aria-expanded', open ? 'true' : 'false');
        }
      } catch (_) {}
    }
    if (open) renderConcepts();
  }

  function buttonText() {
    if (!state.livelinkAvailable) return '＋笔记（实时联动不可用）';
    if (state.canvasLink === 'linked') return '笔记（已打开）';
    if (state.canvasLink === 'opening') return '正在打开画布…';
    if (state.canvasLink === 'peerLost') return '＋笔记（阅读器连线已断开，点此重连）';
    return '＋笔记';
  }
  function buttonTitle() {
    if (!state.livelinkAvailable) return '实时联动不可用';
    if (state.canvasLink === 'linked') return '画布已打开';
    if (state.canvasLink === 'opening') return '正在打开画布…';
    if (state.canvasLink === 'peerLost') return '阅读器连线已断开，点此重连';
    return '在 LXP 中打开这篇论文的画布';
  }
  function statusText() {
    if (!state.livelinkAvailable) return '○实时联动不可用（不影响阅读）';
    if (state.canvasLink === 'linked') return '●画布已连接';
    return '○未连接画布';
  }
  function renderButtonAndLight() {
    if (!els) return;
    if (els.noteBtn) {
      els.noteBtn.textContent = buttonText();
      els.noteBtn.title = buttonTitle();
      try { if (els.noteBtn.setAttribute) els.noteBtn.setAttribute('title', buttonTitle()); } catch (_) {}
    }
    if (els.linkStateEl) els.linkStateEl.textContent = statusText();
  }

  function getPdfZoom() {
    try {
      if (state.pdfReader && typeof state.pdfReader.getZoom === 'function') {
        var z = Number(state.pdfReader.getZoom());
        if (Number.isFinite(z) && z > 0) return z;
      }
    } catch (_) {}
    return null;
  }
  function isPdfFit() {
    try {
      if (state.pdfReader && typeof state.pdfReader.isFitWidth === 'function') return !!state.pdfReader.isFitWidth();
    } catch (_) {}
    return false;
  }
  function updateZoomUi() {
    if (!els) return;
    var z = getPdfZoom();
    if (els.zoomLabelEl) els.zoomLabelEl.textContent = z == null ? '' : (Math.round(z * 100) + '%');
    var fit = isPdfFit();
    if (els.fitBtn) {
      toggleClass(els.fitBtn, 'active', fit);
      try { if (els.fitBtn.setAttribute) els.fitBtn.setAttribute('aria-pressed', fit ? 'true' : 'false'); } catch (_) {}
    }
  }
  function onZoomButton(action) {
    if (state.destroyed) return false;
    if (state.pageState !== 'reading' || !state.pdfReader) return false;
    var fn = state.pdfReader[action];
    if (typeof fn !== 'function') return false;
    var ok = false;
    try { ok = fn.call(state.pdfReader); } catch (_) { ok = false; }
    updateZoomUi();
    scheduleMarginSync();
    return !!ok;
  }
  function onZoomKeydown(e) {
    if (state.destroyed || !e) return;
    if (state.pageState !== 'reading') return;
    if (!(e.ctrlKey || e.metaKey) || e.altKey) return;
    var k = String(e.key == null ? '' : e.key);
    var action = null;
    if (k === '+' || k === '=' || k === 'Add') action = 'zoomIn';
    else if (k === '-' || k === '_' || k === 'Subtract') action = 'zoomOut';
    else if (k === '0') action = 'fitWidth';
    if (!action) return;
    if (typeof e.preventDefault === 'function') { try { e.preventDefault(); } catch (_) {} }
    onZoomButton(action);
  }
  function bindZoomKeys() {
    if (keydownBound) return;
    if (!cfg.win || typeof cfg.win.addEventListener !== 'function') return;
    try { cfg.win.addEventListener('keydown', onZoomKeydown); keydownBound = true; } catch (_) {}
  }
  function unbindZoomKeys() {
    if (!keydownBound) return;
    try {
      if (cfg.win && typeof cfg.win.removeEventListener === 'function') cfg.win.removeEventListener('keydown', onZoomKeydown);
    } catch (_) {}
    keydownBound = false;
  }

  /* 切片 7（K-98 / D-64）：选区工具条跟随定位（相对 .rdr-body）与提问面板贴工具条弹出 */
  function clampValue(v, a, b) {
    if (!Number.isFinite(v)) return a;
    return Math.max(a, Math.min(b, v));
  }
  function viewportDims() {
    var w = Number(cfg.win && cfg.win.innerWidth);
    var h = Number(cfg.win && cfg.win.innerHeight);
    if (!Number.isFinite(w) || w <= 0) w = 1024;
    if (!Number.isFinite(h) || h <= 0) h = 768;
    return { w: w, h: h };
  }
  function rectOfEl(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try { return el.getBoundingClientRect(); } catch (_) { return null; }
  }
  function hostRectForToolbar() {
    var br = els && els.bodyEl ? rectOfEl(els.bodyEl) : null;
    var vp = viewportDims();
    var l = br && Number.isFinite(Number(br.left)) ? Number(br.left) : 0;
    var t = br && Number.isFinite(Number(br.top)) ? Number(br.top) : 0;
    return {
      left: l,
      top: t,
      width: br && Number(br.width) > 0 ? Number(br.width) : vp.w,
      height: br && Number(br.height) > 0 ? Number(br.height) : vp.h,
    };
  }
  function measureElSize(el, fallbackW, fallbackH) {
    var ow = el && Number(el.offsetWidth);
    var oh = el && Number(el.offsetHeight);
    var r = rectOfEl(el);
    var w = (Number.isFinite(ow) && ow > 0) ? ow
      : (r && Number(r.width) > 0 ? Number(r.width) : fallbackW);
    var h = (Number.isFinite(oh) && oh > 0) ? oh
      : (r && Number(r.height) > 0 ? Number(r.height) : fallbackH);
    return { width: w, height: h };
  }
  function getCurrentSelectionRange() {
    try {
      var w = cfg.win;
      var sel = w && typeof w.getSelection === 'function' ? w.getSelection() : null;
      if (sel && typeof sel.rangeCount === 'number' && sel.rangeCount > 0 &&
          typeof sel.getRangeAt === 'function') return sel.getRangeAt(0);
    } catch (_) {}
    return null;
  }
  function findPageBoxFor(page) {
    if (!els || !els.pdfEl) return null;
    var box = null;
    try {
      if (typeof els.pdfEl.querySelectorAll === 'function') {
        var list = els.pdfEl.querySelectorAll('.plr-page-box');
        for (var i = 0; i < list.length; i++) {
          if (list[i] && list[i].dataset && String(list[i].dataset.page) === String(page)) {
            box = list[i];
            break;
          }
        }
      }
    } catch (_) {}
    if (!box && typeof els.pdfEl.querySelector === 'function') {
      try { box = els.pdfEl.querySelector('.plr-page-box[data-page="' + page + '"]'); } catch (_) { box = null; }
    }
    return box;
  }
  function selectionRectsFor(sel, rangeOverride) {
    var range = rangeOverride || getCurrentSelectionRange();
    var rects = extractRangeClientRects(range);
    if (rects && rects.length) return rects;
    if (!sel || !els || !els.pdfEl) return [];
    var page = Number(sel.page);
    if (!Number.isFinite(page) || page < 1) return [];
    var box = findPageBoxFor(page);
    var br = rectOfEl(box);
    if (!br) return [];
    var out = pageRectsToClientRects(sel.rects, br);
    return out && out.length ? out : [];
  }
  function hideToolbar() {
    if (els) {
      if (els.selBarEl) els.selBarEl.hidden = true;
      if (els.askBtn) els.askBtn.hidden = true;
      if (els.formulaBtnEl) els.formulaBtnEl.hidden = true;
    }
    toolbarPos = null;
    lastSelectionClientRects = null;
  }
  function positionToolbarFor(sel) {
    if (!els || !els.selBarEl) return null;
    var vp = viewportDims();
    var host = hostRectForToolbar();
    var rects = selectionRectsFor(sel);
    if ((!rects || !rects.length) && lastSelectionClientRects && lastSelectionClientRects.length) {
      rects = lastSelectionClientRects;
    }
    if (!rects || !rects.length) return null;
    var selSize = measureElSize(els.selBarEl, SEL_BAR_FALLBACK_W, SEL_BAR_FALLBACK_H);
    var askSize = els.askBtn ? measureElSize(els.askBtn, ASK_BTN_FALLBACK_W, ASK_BTN_FALLBACK_H)
      : { width: 0, height: 0 };
    var posVp = computeSelectionToolbarPos(rects, vp.w, vp.h, selSize.width, selSize.height, null);
    if (!posVp) return null;
    var selLeft = posVp.left, selTop = posVp.top;
    els.selBarEl.style.left = (selLeft - host.left) + 'px';
    els.selBarEl.style.top = (selTop - host.top) + 'px';
    var askLeft = selLeft + selSize.width + ASK_GAP;
    var askTop = selTop;
    if (askLeft + askSize.width > vp.w - EDGE_PAD) {
      if (selLeft - ASK_GAP - askSize.width >= EDGE_PAD) {
        askLeft = selLeft - ASK_GAP - askSize.width;
      } else {
        askLeft = clampValue(selLeft, EDGE_PAD, Math.max(EDGE_PAD, vp.w - askSize.width - EDGE_PAD));
        askTop = selTop - askSize.height - ASK_GAP >= EDGE_PAD
          ? selTop - askSize.height - ASK_GAP
          : selTop + selSize.height + ASK_GAP;
      }
    }
    askTop = clampValue(askTop, EDGE_PAD, Math.max(EDGE_PAD, vp.h - askSize.height - EDGE_PAD));
    if (els.askBtn) {
      els.askBtn.style.left = (askLeft - host.left) + 'px';
      els.askBtn.style.top = (askTop - host.top) + 'px';
    }
    if (els.formulaBtnEl) {
      var fSize = measureElSize(els.formulaBtnEl, 64, 32);
      var fLeft = selLeft - fSize.width - ASK_GAP;
      var fTop = selTop;
      if (fLeft < EDGE_PAD) {
        fLeft = askLeft + askSize.width + ASK_GAP;
        if (fLeft + fSize.width > vp.w - EDGE_PAD) {
          fLeft = clampValue(selLeft, EDGE_PAD, Math.max(EDGE_PAD, vp.w - fSize.width - EDGE_PAD));
          fTop = askTop - fSize.height - ASK_GAP >= EDGE_PAD
            ? askTop - fSize.height - ASK_GAP
            : selTop + selSize.height + ASK_GAP;
        }
      }
      fLeft = clampValue(fLeft, EDGE_PAD, Math.max(EDGE_PAD, vp.w - fSize.width - EDGE_PAD));
      fTop = clampValue(fTop, EDGE_PAD, Math.max(EDGE_PAD, vp.h - fSize.height - EDGE_PAD));
      els.formulaBtnEl.style.left = (fLeft - host.left) + 'px';
      els.formulaBtnEl.style.top = (fTop - host.top) + 'px';
    }
    toolbarPos = {
      left: selLeft - host.left,
      top: selTop - host.top,
      selW: selSize.width,
      selH: selSize.height,
      askLeft: askLeft - host.left,
      askTop: askTop - host.top,
      askW: askSize.width,
      askH: askSize.height,
      placement: posVp.placement,
    };
    lastSelectionClientRects = rects.slice();
    return toolbarPos;
  }
  function positionAskPanel() {
    if (!els || !els.askPanel) return;
    var vp = viewportDims();
    var host = hostRectForToolbar();
    var size = measureElSize(els.askPanel, ASK_PANEL_FALLBACK_W, ASK_PANEL_FALLBACK_H);
    var pw = size.width, ph = size.height;
    var tp = toolbarPos;
    var askLeftAbs = host.left + (tp ? tp.askLeft : EDGE_PAD);
    var askTopAbs = host.top + (tp ? tp.askTop : EDGE_PAD);
    var askH = tp ? tp.askH : ASK_BTN_FALLBACK_H;
    var leftAbs = clampValue(askLeftAbs, EDGE_PAD, Math.max(EDGE_PAD, vp.w - pw - EDGE_PAD));
    var topAbs = askTopAbs + askH + ASK_GAP;
    var placement = 'below';
    if (topAbs + ph > vp.h - EDGE_PAD) {
      topAbs = askTopAbs - ph - ASK_GAP;
      placement = 'above';
      if (topAbs < EDGE_PAD) topAbs = EDGE_PAD;
    }
    topAbs = clampValue(topAbs, EDGE_PAD, Math.max(EDGE_PAD, vp.h - ph - EDGE_PAD));
    panelPos = { left: leftAbs - host.left, top: topAbs - host.top, width: pw, height: ph, placement: placement };
    els.askPanel.style.left = panelPos.left + 'px';
    els.askPanel.style.top = panelPos.top + 'px';
  }
  function clampPanelToViewport() {
    if (!els || !els.askPanel || !panelPos || els.askPanel.hidden) return;
    var vp = viewportDims();
    var host = hostRectForToolbar();
    var leftAbs = clampValue(host.left + panelPos.left, 8, Math.max(8, vp.w - panelPos.width - 8));
    var topAbs = clampValue(host.top + panelPos.top, 8, Math.max(8, vp.h - panelPos.height - 8));
    panelPos.left = leftAbs - host.left;
    panelPos.top = topAbs - host.top;
    els.askPanel.style.left = panelPos.left + 'px';
    els.askPanel.style.top = panelPos.top + 'px';
  }
  function followToolbarFromLiveSelection() {
    if (state.destroyed || state.pageState !== 'reading' || !els) return;
    if (els.selBarEl && !els.selBarEl.hidden) {
      var rects = selectionRectsFor(state.lastSelectionInfo);
      if (rects && rects.length) {
        var vp = viewportDims();
        var anyInside = false;
        for (var i = 0; i < rects.length; i++) {
          var r = rects[i];
          if (r.right > 0 && r.left < vp.w && r.bottom > 0 && r.top < vp.h) { anyInside = true; break; }
        }
        if (!anyInside) hideToolbar();
        else positionToolbarFor(state.lastSelectionInfo);
      }
    }
  }
  function onToolbarViewportChange() {
    if (state.destroyed || state.pageState !== 'reading' || !els) return;
    followToolbarFromLiveSelection();
    if (state.panelOpen) clampPanelToViewport();
  }
  function onToolbarSelectionChange() {
    followToolbarFromLiveSelection();
  }
  function onToolbarScroll() {
    followToolbarFromLiveSelection();
  }
  function bindToolbarFollow() {
    if (cfg.win && typeof cfg.win.addEventListener === 'function' && !toolbarFollowBound) {
      try { cfg.win.addEventListener('resize', onToolbarViewportChange); toolbarFollowBound = true; } catch (_) {}
    }
    if (cfg.doc && typeof cfg.doc.addEventListener === 'function') {
      if (!selectionFollowBound) {
        try { cfg.doc.addEventListener('selectionchange', onToolbarSelectionChange); selectionFollowBound = true; } catch (_) {}
      }
      if (!scrollFollowBound) {
        try { cfg.doc.addEventListener('scroll', onToolbarScroll, true); scrollFollowBound = true; } catch (_) {}
      }
    }
    if (els && els.pdfEl && typeof els.pdfEl.addEventListener === 'function' && !pdfScrollBound) {
      try {
        els.pdfEl.addEventListener('scroll', onToolbarScroll, true);
        followScrollEl = els.pdfEl;
        pdfScrollBound = true;
      } catch (_) {}
    }
  }
  function unbindToolbarFollow() {
    if (toolbarFollowBound && cfg.win && typeof cfg.win.removeEventListener === 'function') {
      try { cfg.win.removeEventListener('resize', onToolbarViewportChange); } catch (_) {}
    }
    toolbarFollowBound = false;
    if (selectionFollowBound && cfg.doc && typeof cfg.doc.removeEventListener === 'function') {
      try { cfg.doc.removeEventListener('selectionchange', onToolbarSelectionChange); } catch (_) {}
    }
    selectionFollowBound = false;
    if (scrollFollowBound && cfg.doc && typeof cfg.doc.removeEventListener === 'function') {
      try { cfg.doc.removeEventListener('scroll', onToolbarScroll, true); } catch (_) {}
    }
    scrollFollowBound = false;
    if (pdfScrollBound && followScrollEl && typeof followScrollEl.removeEventListener === 'function') {
      try { followScrollEl.removeEventListener('scroll', onToolbarScroll, true); } catch (_) {}
    }
    pdfScrollBound = false;
    followScrollEl = null;
  }
  function ensureShell() {
    if (els || !cfg.doc || !cfg.root) return;
    var doc = cfg.doc;
    var app = doc.createElement('div');
    setElClass(app, 'rdr-root');
    var head = doc.createElement('div');
    setElClass(head, 'rdr-head');
    var title = doc.createElement('div');
    setElClass(title, 'rdr-title');
    title.textContent = 'LXP 阅读器';
    var linkState = doc.createElement('span');
    setElClass(linkState, 'rdr-link-state');
    linkState.textContent = '○未连接画布';
    var pageWrap = doc.createElement('span');
    setElClass(pageWrap, 'rdr-page');
    var pageInput = doc.createElement('input');
    setElClass(pageInput, 'rdr-page-input');
    pageInput.type = 'text';
    pageInput.value = '1';
    pageInput.title = '页码';
    var goBtn = doc.createElement('button');
    setElClass(goBtn, 'rdr-go');
    goBtn.type = 'button';
    goBtn.textContent = '跳转';
    var zoomWrap = doc.createElement('span');
    setElClass(zoomWrap, 'rdr-zoom');
    var zoomOutBtn = doc.createElement('button');
    setElClass(zoomOutBtn, 'rdr-zoom-btn rdr-zoom-out');
    zoomOutBtn.type = 'button';
    zoomOutBtn.textContent = '-';
    zoomOutBtn.title = '缩小（Ctrl + -）';
    try { if (zoomOutBtn.setAttribute) zoomOutBtn.setAttribute('aria-label', '缩小'); } catch (_) {}
    var fitBtn = doc.createElement('button');
    setElClass(fitBtn, 'rdr-zoom-btn rdr-zoom-fit');
    fitBtn.type = 'button';
    fitBtn.textContent = '适应宽度';
    fitBtn.title = '适应宽度（Ctrl + 0）';
    try { if (fitBtn.setAttribute) fitBtn.setAttribute('aria-label', '适应宽度'); } catch (_) {}
    var zoomInBtn = doc.createElement('button');
    setElClass(zoomInBtn, 'rdr-zoom-btn rdr-zoom-in');
    zoomInBtn.type = 'button';
    zoomInBtn.textContent = '+';
    zoomInBtn.title = '放大（Ctrl + +）';
    try { if (zoomInBtn.setAttribute) zoomInBtn.setAttribute('aria-label', '放大'); } catch (_) {}
    var zoomLabel = doc.createElement('span');
    setElClass(zoomLabel, 'rdr-zoom-label');
    zoomLabel.textContent = '';
    zoomWrap.appendChild(zoomOutBtn);
    zoomWrap.appendChild(fitBtn);
    zoomWrap.appendChild(zoomInBtn);
    zoomWrap.appendChild(zoomLabel);
    var noteBtn = doc.createElement('button');
    setElClass(noteBtn, 'rdr-note-btn');
    noteBtn.type = 'button';
    noteBtn.textContent = buttonText();
    pageWrap.appendChild(pageInput);
    pageWrap.appendChild(goBtn);
    head.appendChild(title);
    head.appendChild(linkState);
    head.appendChild(zoomWrap);
    head.appendChild(pageWrap);
    head.appendChild(noteBtn);

    var body = doc.createElement('div');
    setElClass(body, 'rdr-body');
    var pdf = doc.createElement('div');
    setElClass(pdf, 'rdr-pdf');
    var balls = doc.createElement('div');
    setElClass(balls, 'rdr-balls');
    var selBar = doc.createElement('button');
    setElClass(selBar, 'rdr-sel-bar');
    selBar.type = 'button';
    selBar.textContent = '＋ 用这段建笔记';
    selBar.hidden = true;
    var notice = doc.createElement('div');
    setElClass(notice, 'rdr-notice');
    notice.hidden = true;
    var conceptsToggle = doc.createElement('button');
    setElClass(conceptsToggle, 'rdr-concepts-toggle');
    conceptsToggle.type = 'button';
    conceptsToggle.textContent = '概念';
    conceptsToggle.title = '概念笔记';
    try { if (conceptsToggle.setAttribute) conceptsToggle.setAttribute('aria-expanded', 'false'); } catch (_) {}
    var conceptsPanel = doc.createElement('div');
    setElClass(conceptsPanel, 'rdr-concepts-panel');
    conceptsPanel.hidden = true;
    body.appendChild(pdf);
    body.appendChild(balls);
    body.appendChild(selBar);
    body.appendChild(notice);
    /* 切片 6（0A D-62）：提问按钮 / 提问面板 / 状态提示（纯 DOM 节点 + 外置类，无内联样式） */
    var askBtn = doc.createElement('button');
    setElClass(askBtn, 'rdr-ask-btn');
    askBtn.type = 'button';
    askBtn.textContent = '提问';
    askBtn.hidden = true;
    var askPanel = doc.createElement('div');
    setElClass(askPanel, 'rdr-ask-panel');
    askPanel.hidden = true;
    var askInput = doc.createElement('textarea');
    setElClass(askInput, 'rdr-ask-input');
    askInput.placeholder = '想问这段什么？（可留空，默认讲解）';
    askInput.maxLength = 500;
    var askActions = doc.createElement('div');
    setElClass(askActions, 'rdr-ask-actions');
    var askSend = doc.createElement('button');
    setElClass(askSend, 'rdr-ask-send');
    askSend.type = 'button';
    askSend.textContent = '发给 AI';
    var askClose = doc.createElement('button');
    setElClass(askClose, 'rdr-ask-close');
    askClose.type = 'button';
    askClose.textContent = '×';
    askActions.appendChild(askSend);
    askActions.appendChild(askClose);
    askPanel.appendChild(askInput);
    askPanel.appendChild(askActions);
    var askStatus = doc.createElement('div');
    setElClass(askStatus, 'rdr-ask-status');
    askStatus.hidden = true;
    body.appendChild(askBtn);
    body.appendChild(askPanel);
    body.appendChild(askStatus);
    var formulaBtn = doc.createElement('button');
    setElClass(formulaBtn, 'rdr-formula-btn');
    formulaBtn.type = 'button';
    formulaBtn.textContent = '整式';
    formulaBtn.title = '把当前选区扩成完整公式（含上下标、积分号与上下限）';
    formulaBtn.hidden = true;
    body.appendChild(formulaBtn);
    body.appendChild(conceptsToggle);
    body.appendChild(conceptsPanel);
    app.appendChild(head);
    app.appendChild(body);
    clearChildren(cfg.root);
    cfg.root.appendChild(app);
    els = {
      appEl: app,
      headEl: head,
      titleEl: title,
      linkStateEl: linkState,
      pageInput: pageInput,
      goBtn: goBtn,
      zoomWrapEl: zoomWrap,
      zoomOutBtn: zoomOutBtn,
      fitBtn: fitBtn,
      zoomInBtn: zoomInBtn,
      zoomLabelEl: zoomLabel,
      noteBtn: noteBtn,
      bodyEl: body,
      pdfEl: pdf,
      ballsEl: balls,
      selBarEl: selBar,
      noticeEl: notice,
      askBtn: askBtn,
      askPanel: askPanel,
      askInput: askInput,
      askSend: askSend,
      askClose: askClose,
      askStatus: askStatus,
      formulaBtnEl: formulaBtn,
      conceptsToggleEl: conceptsToggle,
      conceptsPanelEl: conceptsPanel,
      ballRefs: new Map(),
    };
    noteBtn.onclick = function () { onNoteButton(); };
    selBar.onclick = function () { onSelectionBarClick(); };
    goBtn.onclick = function () { gotoPageFromInput(); };
    zoomOutBtn.onclick = function () { onZoomButton('zoomOut'); };
    fitBtn.onclick = function () { onZoomButton('fitWidth'); };
    zoomInBtn.onclick = function () { onZoomButton('zoomIn'); };
    askBtn.onclick = function () { openAskPanel(); };
    formulaBtn.onclick = function () { onFormulaBtnClick(); };
    if (typeof formulaBtn.addEventListener === 'function') {
      formulaBtn.addEventListener('pointerdown', function (e) {
        if (e && typeof e.preventDefault === 'function') e.preventDefault();
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      });
    }
    askSend.onclick = function () { sendQuestionFromUi(); };
    askClose.onclick = function () { closeAskPanel(); };
    conceptsToggle.onclick = function () { toggleConceptsPanel(); };
    if (pageInput && typeof pageInput.addEventListener === 'function') {
      pageInput.addEventListener('keydown', function (e) {
        if (e && e.key === 'Enter') gotoPageFromInput();
      });
    }
    bindZoomKeys();
    renderButtonAndLight();
    updateZoomUi();
    bindToolbarFollow();
    bindMarginListeners();
  }

  function renderUnavailableView(message, viewOpts) {
    var vo = viewOpts || {};
    if (!cfg.doc || !cfg.root) return;
    clearChildren(cfg.root);
    els = null;
    unbindToolbarFollow();
    unbindMarginListeners();
    hoverGeomCache = null;
    cancelMarginSync();
    toolbarPos = null;
    panelPos = null;
    var app = cfg.doc.createElement('div');
    setElClass(app, 'rdr-root');
    var box = cfg.doc.createElement('div');
    setElClass(box, 'rdr-unavailable');
    var title = cfg.doc.createElement('div');
    setElClass(title, 'rdr-unavailable-title');
    title.textContent = vo.title || 'LXP 阅读器';
    var msg = cfg.doc.createElement('div');
    setElClass(msg, 'rdr-unavailable-msg');
    msg.textContent = String(message == null ? '' : message);
    box.appendChild(title);
    box.appendChild(msg);
    if (vo.withRetry) {
      var retry = cfg.doc.createElement('button');
      setElClass(retry, 'rdr-retry');
      retry.type = 'button';
      retry.textContent = '重试';
      retry.onclick = function () {
        if (state.destroyed) return;
        start();
      };
      box.appendChild(retry);
    }
    if (vo.showBack) {
      var a = cfg.doc.createElement('a');
      setElClass(a, 'rdr-back');
      a.textContent = '返回 LXP';
      a.href = '/app/';
      try { if (a.setAttribute) a.setAttribute('href', '/app/'); } catch (_) {}
      box.appendChild(a);
    }
    app.appendChild(box);
    cfg.root.appendChild(app);
  }

  function showNotice(message, retryFn) {
    if (!els || !els.noticeEl || !cfg.doc) return;
    clearChildren(els.noticeEl);
    var txt = cfg.doc.createElement('span');
    txt.textContent = String(message == null ? '' : message);
    els.noticeEl.appendChild(txt);
    if (typeof retryFn === 'function') {
      var btn = cfg.doc.createElement('button');
      setElClass(btn, 'rdr-retry');
      btn.type = 'button';
      btn.textContent = '重试';
      btn.onclick = function () { if (!state.destroyed) retryFn(); };
      els.noticeEl.appendChild(btn);
    }
    els.noticeEl.hidden = false;
  }
  function hideNotice() {
    if (!els || !els.noticeEl) return;
    clearChildren(els.noticeEl);
    els.noticeEl.hidden = true;
  }

  function renderBalls() {
    if (!els || !els.ballsEl || !cfg.doc) return;
    clearChildren(els.ballsEl);
    els.ballRefs.clear();
    var order = state.order;
    var placed = 0;
    for (var i = 0; i < order.ids.length; i++) {
      var id = order.ids[i];
      var n = findNote(id);
      if (!n || n.type === 'paper-summary' || n.type === 'concept' || !n.anchor) continue;
      var page = Number(n.anchor.page);
      if (!Number.isFinite(page)) continue;
      var num = order.byId.get(id);
      var quote = typeof n.anchor.quote === 'string' ? n.anchor.quote : '';
      var btn = cfg.doc.createElement('button');
      setElClass(btn, 'rdr-ball');
      btn.type = 'button';
      if (btn.style) { try { btn.style.top = (4 + placed * 34) + 'px'; } catch (_) {} }
      if (btn.dataset) btn.dataset.note = id;
      try { if (btn.setAttribute) btn.setAttribute('data-note', String(id)); } catch (_) {}
      var titleText = '第 ' + page + ' 页 · #' + num;
      var rc = regionCount(n);
      if (rc > 1) titleText += '（共 ' + rc + ' 处）';
      if (quote) titleText += ' · ' + quote.slice(0, 60);
      btn.title = titleText;
      try { if (btn.setAttribute) btn.setAttribute('title', titleText); } catch (_) {}
      var dot = cfg.doc.createElement('span');
      setElClass(dot, 'rdr-ball-dot');
      var label = cfg.doc.createElement('span');
      label.textContent = '#' + num;
      btn.appendChild(dot);
      btn.appendChild(label);
      var col = noteColorOf(id);
      if (col) {
        colorApply(btn, col);
        if (btn.style) { try { btn.style.color = '#f8fafc'; } catch (_) {} }
        if (dot && dot.style) { try { dot.style.background = col; } catch (_) {} }
        colorVarSet(dot, col);
      }
      toggleClass(btn, 'plr-note-hover', state.hoverNoteId === id);
      (function (noteId) {
        btn.onclick = function () { onBallClick(noteId); };
        var onEnter = function () { if (!state.destroyed) setHoverNoteId(noteId); };
        var onLeave = function () { if (!state.destroyed && state.hoverNoteId === noteId) setHoverNoteId(null); };
        try { btn.onmouseenter = onEnter; } catch (_) {}
        try { btn.onmouseleave = onLeave; } catch (_) {}
        if (typeof btn.addEventListener === 'function') {
          try { btn.addEventListener('mouseenter', onEnter); } catch (_) {}
          try { btn.addEventListener('mouseleave', onLeave); } catch (_) {}
        }
      })(id);
      els.ballsEl.appendChild(btn);
      els.ballRefs.set(id, { btn: btn, dot: dot, label: label });
      placed++;
    }
    updateBallClasses();
  }

  function updateBallClasses() {
    if (!els) return;
    var visibleIds = [];
    try {
      if (state.pdfReader && typeof state.pdfReader.getVisibleAnchors === 'function') {
        var vis = state.pdfReader.getVisibleAnchors();
        if (Array.isArray(vis)) visibleIds = vis;
      }
    } catch (_) { visibleIds = []; }
    els.ballRefs.forEach(function (ref, id) {
      var n = findNote(id);
      var page = n && n.anchor ? Number(n.anchor.page) : NaN;
      var active = page === state.currentPage;
      var areaActive = active && visibleIds.indexOf(id) >= 0;
      toggleClass(ref.btn, 'active', active);
      toggleClass(ref.btn, 'area-active', areaActive);
    });
  }

  function applyAnchors() {
    if (!state.pdfReader || typeof state.pdfReader.setAnchors !== 'function') return;
    var list = [];
    var order = state.order;
    for (var i = 0; i < order.ids.length; i++) {
      var id = order.ids[i];
      var n = findNote(id);
      if (!n || n.type === 'paper-summary' || n.type === 'concept' || !n.anchor) continue;
      var anchors = noteAnchors(n);
      if (!anchors.length) continue;
      var noteColor = noteColorOf(n.id);
      for (var ai = 0; ai < anchors.length; ai++) {
        var a = anchors[ai];
        var page = Number(a.page);
        if (!Number.isFinite(page) || page < 1) continue;
        var quote = typeof a.quote === 'string' ? a.quote : '';
        var isMain = ai === 0;
        list.push({
          id: n.id,
          page: page,
          rects: Array.isArray(a.rects) ? a.rects : [],
          active: page === state.currentPage,
          title: quote || ('第 ' + page + ' 页'),
          label: isMain ? ('第 ' + page + ' 页') : ('附加锚点 第' + page + ' 页'),
          badge: isMain ? ('#' + order.byId.get(n.id)) : '',
          hover: state.hoverNoteId === n.id,
          color: noteColor,
        });
      }
    }
    try { state.pdfReader.setAnchors(list); } catch (_) {}
    syncHoverDomClasses();
    scheduleMarginSync();
  }

  function applyNotes(notes) {
    state.notes = Array.isArray(notes) ? notes : [];
    state.order = computeNoteOrder(state.notes);
    state.noteColors = assignNoteColors(state.notes);
    renderBalls();
    renderConcepts();
    applyAnchors();
    scheduleMarginSync();
  }

  function sendMessage(type, to, payload) {
    if (!state.channel || typeof state.channel.send !== 'function') return false;
    if (!state.paperId) return false;
    try {
      return !!state.channel.send(type, state.paperId, to == null ? null : to, payload);
    } catch (_) {
      return false;
    }
  }
  function sendOpenCanvas(focusNoteId) {
    var fid = focusNoteId === undefined ? (state.openingFocusNoteId || null) : focusNoteId;
    return sendMessage('open-canvas', null, {
      readerInstanceId: state.selfId || null,
      focusNoteId: fid || null,
    });
  }
  function scheduleViewState() {
    if (state.destroyed || !state.livelinkAvailable || !state.channel) return;
    state.pendingView = true;
    if (viewThrottleTimer != null) return;
    viewThrottleTimer = cfg.setT(function () {
      viewThrottleTimer = null;
      if (state.destroyed || !state.pendingView) return;
      state.pendingView = false;
      var visible = [];
      var vb = collectPdfVisibleBadges();
      if (vb.hasBadges) {
        visible = vb.ids.slice();
      } else {
        try {
          if (state.pdfReader && typeof state.pdfReader.getVisibleAnchors === 'function') {
            var vis = state.pdfReader.getVisibleAnchors();
            if (Array.isArray(vis)) visible = vis;
          }
        } catch (_) { visible = []; }
      }
      var filteredIds = [];
      var filteredRatios = [];
      for (var vi = 0; vi < visible.length && filteredIds.length < LIVE_MAX_VISIBLE_IDS; vi++) {
        if (!isValidNoteId(visible[vi])) continue;
        filteredIds.push(visible[vi]);
        if (vb.ratios && typeof vb.ratios[vi] === 'number') filteredRatios.push(vb.ratios[vi]);
      }
      var vsPayload = {
        page: state.currentPage,
        visibleNoteIds: filteredIds,
      };
      /* 仅真实有编号角标且比例齐全时附带 markerYs（无角标的假桩/T-105 不带此键，payload 形状不变） */
      if (vb.hasBadges && vb.ratios && filteredRatios.length === filteredIds.length && filteredIds.length > 0) {
        vsPayload.markerYs = filteredRatios;
      }
      sendMessage('view-state', state.boundCanvasId || null, vsPayload);
      try { syncMarginMarkers(vb); } catch (_) {}
    }, LIVE_VIEW_STATE_THROTTLE_MS);
  }

  function setAskStatus(text, visible) {
    if (!els || !els.askStatus) return;
    els.askStatus.textContent = String(text == null ? '' : text);
    els.askStatus.hidden = !visible;
  }
  function clearSelectionDebounce() {
    if (state.selectionDebounceTimer != null) {
      clearTimer(state.selectionDebounceTimer);
      state.selectionDebounceTimer = null;
    }
  }
  function buildDraftSnapshot(sel) {
    var pid = (state.paper && state.paper.pdf) ? state.paper.pdf.id : null;
    try {
      return buildSnapshotFromSelection({
        paperId: state.paperId,
        pdfId: pid,
        page: sel.page,
        pageLabel: sel.pageLabel,
        rangeOrRects: sel.rects,
        quoteFull: sel.quote,
        selectedText: sel.selectedText != null ? sel.selectedText : sel.quote,
        contextBefore: sel.contextBefore,
        contextAfter: sel.contextAfter,
        section: sel.section,
      });
    } catch (_) {
      return null;
    }
  }
  function openAskPanel() {
    if (state.destroyed || state.pageState !== 'reading') return;
    if (!state.lastDraftSnapshot) {
      setAskStatus('请先在 PDF 中划选一段文字', true);
      return;
    }
    state.panelOpen = true;
    state.panelSnapshot = JSON.parse(JSON.stringify(state.lastDraftSnapshot));
    if (els && els.askPanel) {
      els.askPanel.hidden = false;
      positionAskPanel();
    }
    setAskStatus('', false);
    try {
      if (els && els.askInput && typeof els.askInput.focus === 'function') els.askInput.focus();
    } catch (_) {}
  }
  function closeAskPanel() {
    state.panelOpen = false;
    state.panelSnapshot = null;
    panelPos = null;
    if (els && els.askPanel) els.askPanel.hidden = true;
  }
  function sendQuestionFromUi() {
    if (state.destroyed || state.askSending || !state.panelOpen ||
        !state.panelSnapshot || !state.selectionReporter) return;
    var raw = els && els.askInput ? String(els.askInput.value || '') : '';
    state.askSending = true;
    clearSelectionDebounce();
    state.selectionReporter.submitQuestion(raw, state.panelSnapshot).then(function (res) {
      state.askSending = false;
      if (state.destroyed) return;
      if (res && res.ok) {
        closeAskPanel();
        if (els && els.askInput) els.askInput.value = '';
        setAskStatus('已记下，到 ZCode 输入 /lxp-q', true);
      } else {
        setAskStatus('发送失败：' + ((res && res.error) || '请重试'), true);
      }
    }, function (e) {
      state.askSending = false;
      if (!state.destroyed) setAskStatus('发送失败：' + ((e && e.message) || '请重试'), true);
    });
  }

  function onPageChange(p) {
    if (state.destroyed) return;
    var num = Math.max(1, Math.floor(Number(p) || 1));
    state.currentPage = num;
    if (els && els.pageInput) els.pageInput.value = String(num);
    updateBallClasses();
    applyAnchors();
    scheduleViewState();
    scheduleMarginSync();
    if (state.selectionReporter && !state.destroyed) {
      try { state.selectionReporter.reportPage(num); } catch (_) {}
    }
  }
  function onViewChange() {
    if (state.destroyed) return;
    updateZoomUi();
    updateBallClasses();
    if (els && els.selBarEl && !els.selBarEl.hidden) positionToolbarFor(state.lastSelectionInfo);
    if (state.panelOpen) clampPanelToViewport();
    scheduleViewState();
    scheduleMarginSync();
  }
  function onSelection(sel) {
    if (state.destroyed) return;
    if (!sel || !Number.isFinite(Number(sel.page)) || Number(sel.page) < 1) {
      state.pendingSelection = null;
      hideToolbar();
      /* 0A D-62：空选区回调不关已打开的提问面板，不清冻结快照 */
      return;
    }
    state.pendingSelection = {
      page: Number(sel.page),
      rects: Array.isArray(sel.rects) ? sel.rects : [],
      quote: typeof sel.quote === 'string' ? sel.quote : '',
    };
    state.lastSelectionInfo = sel;
    state.lastDraftSnapshot = buildDraftSnapshot(sel);
    if (els && els.selBarEl) els.selBarEl.hidden = false;
    if (els && els.askBtn) els.askBtn.hidden = false;
    if (els && els.formulaBtnEl) {
      els.formulaBtnEl.hidden = false;
      if (els.formulaBtnEl.textContent !== '已整式') els.formulaBtnEl.textContent = '整式';
    }
    positionToolbarFor(sel);
    clearSelectionDebounce();
    state.selectionDebounceTimer = cfg.setT(function () {
      state.selectionDebounceTimer = null;
      if (state.destroyed || !state.lastDraftSnapshot || !state.selectionReporter) return;
      var snap = state.lastDraftSnapshot;
      Promise.resolve().then(function () {
        return state.selectionReporter.reportSelection(snap);
      }).then(function (ok) {
        if (state.destroyed) return;
        if (!ok) {
          setAskStatus('上下文未同步（可重试）', true);
        } else if (els && els.askStatus &&
                   /上下文未同步/.test(String(els.askStatus.textContent || ''))) {
          setAskStatus('', false);
        }
      }, function () {});
    }, cfg.selectionDebounceMs);
  }
  function onFormulaBtnClick() {
    if (state.destroyed) return;
    if (!state.pdfReader || typeof state.pdfReader.getFormulaSelection !== 'function') return;
    var refined = null;
    try { refined = state.pdfReader.getFormulaSelection({ force: true }); } catch (_) { refined = null; }
    if (!refined || !Number.isFinite(Number(refined.page)) || Number(refined.page) < 1) return;
    onSelection(refined);
    if (els && els.formulaBtnEl && !els.formulaBtnEl.hidden) els.formulaBtnEl.textContent = '已整式';
  }
  function onSelectionReject(err) {
    if (state.destroyed) return;
    state.pendingSelection = null;
    hideToolbar();
    clearSelectionDebounce();
    state.lastSelectionInfo = null;
    state.lastDraftSnapshot = null;
    cfg.toastFn((err && err.message) || '选区跨页：请在同一页内选择文字', 'warn');
  }
  function onSelectionBarClick() {
    if (state.destroyed) return;
    if (!state.pendingSelection) return;
    var anchor = null;
    try { anchor = JSON.parse(JSON.stringify(state.pendingSelection)); } catch (_) { anchor = null; }
    state.pendingSelection = null;
    hideToolbar();
    try {
      if (state.pdfReader && typeof state.pdfReader.clearSelection === 'function') state.pdfReader.clearSelection();
    } catch (_) {}
    if (!anchor) return;
    sendMessage('selection-ready', null, { anchor: anchor });
    if (state.canvasLink !== 'linked') beginOpening(null);
  }
  function onFallback() {}
  function onAnchorClick(item) {
    var nid = item && item.id;
    if (!nid) return;
    requestOpenCanvasForNote(nid);
  }

  function onBallClick(noteId) {
    if (state.destroyed) return;
    var n = findNote(noteId);
    if (!n || !n.anchor) return;
    if (state.pdfReader && typeof state.pdfReader.goToAnchor === 'function') {
      try {
        state.pdfReader.goToAnchor({
          id: n.id, noteId: n.id, page: n.anchor.page,
          rects: n.anchor.rects, quote: n.anchor.quote,
        });
      } catch (_) {}
    }
    requestOpenCanvasForNote(noteId);
  }
  function requestOpenCanvasForNote(noteId) {
    if (state.destroyed || !state.livelinkAvailable) return;
    if (state.pageState !== 'reading' || !state.paperId) return;
    if (state.canvasLink === 'linked') {
      sendOpenCanvas(noteId);
      return;
    }
    beginOpening(noteId);
  }
  function gotoPageFromInput() {
    if (!els || !els.pageInput) return;
    var n = parseInt(els.pageInput.value, 10);
    if (!Number.isFinite(n) || n < 1) return;
    if (state.pdfReader && typeof state.pdfReader.goToPage === 'function') {
      try { state.pdfReader.goToPage(n); } catch (_) {}
    }
  }

  function clearRetryTimer() {
    if (retryTimer != null) { clearTimer(retryTimer); retryTimer = null; }
  }
  function clearPeerDeadline() {
    if (peerDeadlineTimer != null) { clearTimer(peerDeadlineTimer); peerDeadlineTimer = null; }
  }
  function peerDeadlineTick() {
    peerDeadlineTimer = null;
    if (state.destroyed || state.canvasLink !== 'linked') return;
    var elapsed = nowFn() - state.lastPeerAt;
    if (elapsed >= LIVE_OFFLINE_MS) {
      state.canvasLink = 'peerLost';
      state.readerReachable = false;
      renderButtonAndLight();
      return;
    }
    var remain = LIVE_OFFLINE_MS - elapsed;
    if (remain < 0) remain = 0;
    peerDeadlineTimer = cfg.setT(peerDeadlineTick, remain);
  }
  function resetPeerDeadline() {
    clearPeerDeadline();
    if (state.destroyed || state.canvasLink !== 'linked') return;
    peerDeadlineTimer = cfg.setT(peerDeadlineTick, LIVE_OFFLINE_MS);
  }

  function beginOpening(focusNoteId) {
    if (state.destroyed || !state.livelinkAvailable) return;
    if (state.pageState !== 'reading' || !state.paperId) return;
    clearRetryTimer();
    state.canvasLink = 'opening';
    state.boundCanvasId = null;
    state.attempts = 0;
    state.launchStartedAt = nowFn();
    state.launchedLxp = false;
    state.timeoutToasted = false;
    state.openingFocusNoteId = focusNoteId || null;
    sendOpenCanvas(state.openingFocusNoteId);
    retryTimer = cfg.setT(stepRetry, READER_LAUNCH_RETRY_MS);
    renderButtonAndLight();
  }
  function stepRetry() {
    retryTimer = null;
    if (state.destroyed || state.canvasLink !== 'opening') return;
    var elapsed = nowFn() - state.launchStartedAt;
    if (elapsed >= READER_LAUNCH_TIMEOUT_MS) {
      state.canvasLink = 'idle';
      if (!state.timeoutToasted) {
        state.timeoutToasted = true;
        cfg.toastFn('LXP 窗口没有响应：请确认浏览器里已打开 LXP 页面后再点一次笔记', 'warn');
      }
      renderButtonAndLight();
      return;
    }
    if (!state.launchedLxp) {
      state.launchedLxp = true;
      try {
        if (cfg.win && typeof cfg.win.open === 'function') {
          cfg.win.open(LXP_MAIN_WINDOW_PATH, LXP_MAIN_WINDOW_NAME);
        }
      } catch (_) {}
    }
    state.attempts++;
    sendOpenCanvas();
    retryTimer = cfg.setT(stepRetry, READER_LAUNCH_RETRY_MS);
  }
  function onNoteButton() {
    if (state.destroyed) return;
    if (!state.livelinkAvailable) {
      cfg.toastFn('当前环境不支持跨窗口联动，请在 LXP 里自行打开', 'warn');
      return;
    }
    if (state.pageState !== 'reading' || !state.paperId) return;
    if (state.canvasLink === 'linked') {
      sendOpenCanvas(null);
      return;
    }
    if (state.canvasLink === 'opening') {
      sendOpenCanvas();
      return;
    }
    beginOpening(null);
  }

  function handleMessage(msg) {
    try {
      if (!msg || msg.paperId !== state.paperId) return false;
      if (msg.from === state.selfId) return false;
      if (msg.to !== null && msg.to !== state.selfId) return false;
      var payload = (msg.payload && typeof msg.payload === 'object') ? msg.payload : {};
      var acted = false;
      if (msg.type !== 'canvas-closed' && msg.type !== 'bye' &&
          (state.canvasLink === 'linked' || state.canvasLink === 'peerLost') &&
          (msg.from === state.boundCanvasId ||
            (msg.type === 'ping' && payload.role === 'canvas' && msg.to === null))) {
        state.lastPeerAt = nowFn();
        state.readerReachable = true;
        resetPeerDeadline();
        if (state.canvasLink === 'peerLost') {
          state.canvasLink = 'linked';
          renderButtonAndLight();
          acted = true;
        }
      }
      switch (msg.type) {
        case 'canvas-open':
          if (msg.to === state.selfId && payload.visible === true) {
            state.boundCanvasId = payload.canvasInstanceId;
            state.canvasLink = 'linked';
            clearRetryTimer();
            state.lastPeerAt = nowFn();
            state.readerReachable = true;
            resetPeerDeadline();
            renderButtonAndLight();
            /* 0A D-77 补丁：画布打开/重连即同步当前视口编号块位置，不必等用户首次滚动 */
            try { scheduleViewState(); } catch (_) {}
            return true;
          }
          return acted;
        case 'canvas-closed':
          if (msg.to === state.selfId || msg.to === null) {
            state.boundCanvasId = null;
            clearRetryTimer();
            clearPeerDeadline();
            state.canvasLink = 'idle';
            state.readerReachable = false;
            renderButtonAndLight();
            return true;
          }
          return acted;
        case 'goto-anchor':
          if (msg.to === state.selfId || msg.to === null) {
            if (state.pageState === 'reading' && state.pdfReader &&
                typeof state.pdfReader.goToAnchor === 'function') {
              try {
                state.pdfReader.goToAnchor({
                  id: payload.noteId,
                  noteId: payload.noteId,
                  page: payload.page,
                  rects: payload.rects,
                  quote: payload.quote,
                });
                return true;
              } catch (_) {}
            }
          }
          return acted;
        case 'hover-anchor':
          if (msg.to === state.selfId || msg.to === null) {
            state.hoverNoteId = payload.on ? (payload.noteId || null) : null;
            applyAnchors();
            return true;
          }
          return acted;
        case 'notes-changed':
          refreshNotesFromServer({ broadcast: false });
          return true;
        case 'bye':
          if (payload.role === 'canvas') {
            if (state.canvasLink === 'linked') {
              state.canvasLink = 'peerLost';
              clearPeerDeadline();
              state.readerReachable = false;
              renderButtonAndLight();
              return true;
            }
          }
          return acted;
        case 'ping':
        case 'open-canvas':
        case 'reader-hello':
        case 'view-state':
        case 'selection-ready':
          return acted;
        default:
          return acted;
      }
    } catch (e) {
      try { if (typeof console !== 'undefined' && console.error) console.error('[reader-page]', e); } catch (_) {}
      return false;
    }
  }

  function clearNotesRetry() {
    if (notesRetryTimer != null) { clearTimer(notesRetryTimer); notesRetryTimer = null; }
  }
  function runNotesReload() {
    notesRetryTimer = null;
    if (state.destroyed) { state.notesReload.inFlight = false; return; }
    apiGet(notesUrl()).then(function (d) {
      if (state.destroyed) return;
      state.notesReload.inFlight = false;
      state.notesReload.retries = 0;
      var list = Array.isArray(d) ? d : (d && Array.isArray(d.notes) ? d.notes : []);
      applyNotes(list);
      hideNotice();
      if (state.notesReload.rerun) {
        state.notesReload.rerun = false;
        refreshNotesFromServer({ broadcast: false });
      }
    }).catch(function (e) {
      if (state.destroyed) return;
      if (state.notesReload.retries < 2) {
        state.notesReload.retries++;
        notesRetryTimer = cfg.setT(runNotesReload, NOTES_RELOAD_RETRY_MS);
      } else {
        state.notesReload.inFlight = false;
        state.notesReload.retries = 0;
        cfg.toastFn('笔记读取失败：' + ((e && e.message) || '请重试'), 'warn');
        if (state.notesReload.rerun) {
          state.notesReload.rerun = false;
          refreshNotesFromServer({ broadcast: false });
        }
      }
    });
  }
  function refreshNotesFromServer(opts2) {
    if (state.destroyed) return;
    var o2 = opts2 || {};
    if (o2.broadcast === true) {
      sendMessage('notes-changed', null, { noteId: state.notesReload.lastNoteId || null });
    }
    if (state.notesReload.inFlight) {
      state.notesReload.rerun = true;
      return;
    }
    state.notesReload.inFlight = true;
    runNotesReload();
  }
  /* 论文元数据刷新（重锚换 PDF / 改标题等）：只 GET /papers/:id，不重启阅读器、不动画布绑定。
     in-flight 与 rerun 合并，失败静默忽略不阻断笔记刷新 */
  function runPaperMetaReload() {
    if (state.destroyed) { state.paperMetaReload.inFlight = false; return; }
    var pid = state.paperId;
    apiGet('/api/paper-library/papers/' + encodeURIComponent(pid)).then(function (d) {
      if (state.destroyed) { state.paperMetaReload.inFlight = false; return; }
      state.paperMetaReload.inFlight = false;
      if (state.paperId === pid) {
        var paper = (d && d.paper) ? d.paper : d;
        if (paper && typeof paper === 'object' && paper.id === state.paperId) applyRefreshedPaperMeta(paper);
      }
      if (state.paperMetaReload.rerun) {
        state.paperMetaReload.rerun = false;
        refreshPaperMeta();
      }
    }).catch(function () {
      if (state.destroyed) { state.paperMetaReload.inFlight = false; return; }
      state.paperMetaReload.inFlight = false;
      if (state.paperMetaReload.rerun) {
        state.paperMetaReload.rerun = false;
        refreshPaperMeta();
      }
    });
  }
  function refreshPaperMeta() {
    if (state.destroyed || !state.paperId) return;
    if (state.paperMetaReload.inFlight) {
      state.paperMetaReload.rerun = true;
      return;
    }
    state.paperMetaReload.inFlight = true;
    runPaperMetaReload();
  }
  function applyRefreshedPaperMeta(paper) {
    var oldPdfId = (state.paper && state.paper.pdf) ? state.paper.pdf.id : null;
    var newPdfId = paper.pdf ? paper.pdf.id : null;
    state.paper = paper;
    if (els && els.titleEl) {
      var nextTitle = paper.title == null ? '' : String(paper.title);
      if (els.titleEl.textContent !== nextTitle) els.titleEl.textContent = nextTitle;
    }
    if (newPdfId === oldPdfId) return;
    /* 重锚已换 PDF：清掉旧 PDF 的选区/提问快照，销毁旧阅读器并按新 PDF 重挂（不走 doStart，保画布绑定） */
    state.pendingSelection = null;
    state.lastSelectionInfo = null;
    state.lastDraftSnapshot = null;
    clearSelectionDebounce();
    hideToolbar();
    closeAskPanel();
    if (state.pdfReader && typeof state.pdfReader.destroy === 'function') {
      try { state.pdfReader.destroy(); } catch (_) {}
    }
    state.pdfReader = null;
    if (paper.pdfStatus !== 'ready' || !paper.pdf) {
      state.pageState = 'unavailable';
      renderUnavailableView('这篇论文没有 PDF', { title: paper.title || 'LXP 阅读器', showBack: true });
      return;
    }
    if (!els) ensureShell();
    if (!els) return;
    state.pageState = 'reading';
    if (els.titleEl) els.titleEl.textContent = paper.title == null ? '' : String(paper.title);
    if (els.pageInput) els.pageInput.value = '1';
    state.currentPage = 1;
    mountPdfReader(paper);
    updateBallClasses();
    applyAnchors();
    scheduleMarginSync();
  }
  function retryInitialNotes() {
    if (state.destroyed) return;
    hideNotice();
    apiGet(notesUrl()).then(function (d) {
      if (state.destroyed) return;
      state.notesReload.retries = 0;
      var list = Array.isArray(d) ? d : (d && Array.isArray(d.notes) ? d.notes : []);
      applyNotes(list);
      initialNotesReady = true;
      hideNotice();
      jumpToDirectNote();
      flushPendingHashNote();
    }).catch(function () {
      if (state.destroyed) return;
      showNotice('笔记暂时无法加载', retryInitialNotes);
    });
  }

  function ensureChannel() {
    if (state.channel) return;
    var ch = cfg.channel;
    if (!ch) {
      var chOpts = { role: 'reader', paperId: state.paperId };
      if (cfg.instanceId) chOpts.instanceId = cfg.instanceId;
      Object.keys(cfg.transportOpts).forEach(function (k) {
        if (cfg.transportOpts[k] !== undefined) chOpts[k] = cfg.transportOpts[k];
      });
      chOpts.now = cfg.now;
      chOpts.setTimeout = cfg.setT;
      chOpts.clearTimeout = cfg.clearT;
      try { ch = createLiveChannel(chOpts); } catch (_) { ch = null; }
    }
    state.channel = ch;
    if (!ch) {
      state.livelinkAvailable = false;
      state.transport = 'none';
      renderButtonAndLight();
      return;
    }
    var cs = {};
    try { cs = typeof ch.getState === 'function' ? ch.getState() : {}; } catch (_) { cs = {}; }
    state.selfId = (cs && cs.instanceId) ? String(cs.instanceId) : (cfg.instanceId || '');
    var tr = cs && cs.transport;
    state.transport = (tr === 'broadcast' || tr === 'storage' || tr === 'none')
      ? tr : (cfg.channel ? 'broadcast' : 'none');
    state.livelinkAvailable = state.transport !== 'none';
    if (state.livelinkAvailable) {
      try {
        if (typeof ch.setContext === 'function') {
          ch.setContext({ paperId: state.paperId, role: 'reader' });
        }
      } catch (_) {}
      try {
        if (typeof ch.start === 'function') {
          ch.start({
            onMessage: function (msg) {
              try { handleMessage(msg); } catch (e) {
                try { if (typeof console !== 'undefined' && console.error) console.error('[reader-page]', e); } catch (_) {}
              }
            },
          });
        }
      } catch (_) {}
      sendMessage('reader-hello', null, { page: state.currentPage });
    }
    renderButtonAndLight();
  }

  /* 与 jumpToDirectNote 共用的 goToAnchor 跳转路径，返回是否完成调用 */
  function jumpToNoteAnchor(n) {
    if (!n || !n.anchor || !Number.isFinite(Number(n.anchor.page))) return false;
    if (!state.pdfReader || typeof state.pdfReader.goToAnchor !== 'function') return false;
    var page = Number(n.anchor.page);
    try {
      if (typeof state.pdfReader.goToPage === 'function') state.pdfReader.goToPage(page);
    } catch (_) {}
    try {
      state.pdfReader.goToAnchor({
        id: n.id, noteId: n.id, page: page,
        rects: n.anchor.rects, quote: n.anchor.quote,
      });
      return true;
    } catch (_) { return false; }
  }

  function jumpToDirectNote() {
    if (!state.noteParam) return;
    var n = findNote(state.noteParam);
    if (!n || !n.anchor || !Number.isFinite(Number(n.anchor.page))) {
      state.noteParam = null;
      return;
    }
    jumpToNoteAnchor(n);
  }

  function replaceReaderNoteUrl(noteId) {
    var h = (cfg.win && cfg.win.history) ||
      (typeof globalThis !== 'undefined' ? globalThis.history : null);
    if (!h || typeof h.replaceState !== 'function' || !state.paperId) return;
    try {
      h.replaceState(null, '', READER_PAGE_PATH + '?paper=' + encodeURIComponent(state.paperId) +
        '&note=' + encodeURIComponent(noteId));
    } catch (_) {}
  }

  /* 切片 9 DC9-1 第 6 条：hashchange 只认合法 note，未就绪记待办，就绪补跳一次 */
  function onHashChange() {
    if (state.destroyed) return;
    try {
      var raw = (cfg.win && cfg.win.location && cfg.win.location.hash) || '';
      if (!raw) return;
      raw = String(raw);
      if (raw.charAt(0) === '#') raw = raw.slice(1);
      var noteId = parseSearch(raw).note;
      if (!isValidNoteId(noteId)) return;
      if (state.pageState === 'reading' && state.pdfReader &&
          typeof state.pdfReader.goToAnchor === 'function' && initialNotesReady) {
        var n = findNote(noteId);
        if (!n) return;
        if (jumpToNoteAnchor(n)) replaceReaderNoteUrl(noteId);
        return;
      }
      pendingHashNoteId = noteId;
    } catch (_) {}
  }

  function flushPendingHashNote() {
    if (!pendingHashNoteId || state.destroyed) return;
    if (state.pageState !== 'reading' || !state.pdfReader ||
        typeof state.pdfReader.goToAnchor !== 'function' || !initialNotesReady) return;
    var noteId = pendingHashNoteId;
    pendingHashNoteId = null;
    try {
      var n = findNote(noteId);
      if (n && jumpToNoteAnchor(n)) replaceReaderNoteUrl(noteId);
    } catch (_) {}
  }

  function onPagehide() {
    try { sendMessage('bye', null, { role: 'reader' }); } catch (_) {}
    destroy();
  }

  function mountPdfReader(paper) {
    var pdfHeaders = {};
    try { pdfHeaders = cfg.headersFn() || {}; } catch (_) { pdfHeaders = {}; }
    try {
      state.pdfReader = cfg.pdfFactory({
        container: els.pdfEl,
        url: '/api/paper-library/pdfs/' + encodeURIComponent(paper.pdf.id),
        headers: pdfHeaders,
        fitOnResize: true,
        onPageChange: onPageChange,
        onSelection: onSelection,
        onSelectionReject: onSelectionReject,
        onViewChange: onViewChange,
        onReady: function () { if (!state.destroyed) scheduleMarginSync(); },
        onFallback: onFallback,
        onAnchorClick: onAnchorClick,
      });
    } catch (_) {
      state.pdfReader = null;
      showNotice('PDF 无法加载', null);
    }
    updateZoomUi();
  }

  async function doStart() {
    var params = parseSearch(cfg.search);
    var paperId = params.paper;
    var noteId = params.note;
    if (typeof paperId !== 'string' || !PAPER_PARAM_RE.test(paperId)) {
      state.pageState = 'unavailable';
      state.paperId = null;
      state.noteParam = null;
      renderUnavailableView('参数非法：缺少或无效的论文参数', { title: 'LXP 阅读器', showBack: true });
      return;
    }
    state.paperId = paperId;
    state.noteParam = (typeof noteId === 'string' && NOTE_PARAM_RE.test(noteId)) ? noteId : null;
    state.pageState = 'booting';
    state.notes = [];
    state.noteColors = new Map();
    state.conceptsOpen = false;
    initialNotesReady = false;
    state.order = { byId: new Map(), ids: [] };
    state.currentPage = 1;
    state.hoverNoteId = null;
    state.pendingSelection = null;
    state.canvasLink = 'idle';
    state.boundCanvasId = null;
    state.paperMetaReload.inFlight = false;
    state.paperMetaReload.rerun = false;
    clearSelectionDebounce();
    if (state.eventsClient) {
      try { state.eventsClient.close(); } catch (_) {}
      state.eventsClient = null;
    }
    if (state.selectionReporter) {
      try { state.selectionReporter.dispose(); } catch (_) {}
      state.selectionReporter = null;
    }
    state.lastSelectionInfo = null;
    state.lastDraftSnapshot = null;
    state.panelOpen = false;
    state.panelSnapshot = null;
    state.askSending = false;
    toolbarPos = null;
    panelPos = null;
    ensureShell();
    if (els) {
      els.titleEl.textContent = '正在加载…';
      els.pageInput.value = '1';
      els.askPanel.hidden = true;
      els.askBtn.hidden = true;
      els.askStatus.hidden = true;
      els.askStatus.textContent = '';
      if (els.conceptsPanelEl) els.conceptsPanelEl.hidden = true;
      renderButtonAndLight();
    }
    var d = null;
    try {
      d = await apiGet('/api/paper-library/papers/' + encodeURIComponent(paperId));
    } catch (e) {
      if (state.destroyed) return;
      state.pageState = 'unavailable';
      var status = e && e.status;
      if (status === 401) {
        renderUnavailableView('需要令牌（请在 LXP 中配置令牌后重新打开）', { title: 'LXP 阅读器', showBack: true });
      } else if (status === 404) {
        renderUnavailableView('论文不存在', { title: 'LXP 阅读器', showBack: true });
      } else {
        renderUnavailableView('打开论文失败：' + ((e && e.message) || '请重试'),
          { title: 'LXP 阅读器', showBack: true, withRetry: true });
      }
      return;
    }
    if (state.destroyed) return;
    var paper = (d && d.paper) ? d.paper : d;
    if (!paper || typeof paper !== 'object') {
      state.pageState = 'unavailable';
      renderUnavailableView('打开论文失败：论文数据无效', { title: 'LXP 阅读器', showBack: true, withRetry: true });
      return;
    }
    state.paper = paper;
    if (!paper.pdf || paper.pdfStatus !== 'ready') {
      state.pageState = 'unavailable';
      renderUnavailableView('这篇论文没有 PDF', { title: paper.title || 'LXP 阅读器', showBack: true });
      return;
    }
    state.pageState = 'reading';
    if (!els) ensureShell();
    if (els) {
      els.titleEl.textContent = (paper.title == null ? '' : String(paper.title));
      els.pageInput.value = String(state.currentPage);
      renderButtonAndLight();
    }
    state.selectionReporter = createSelectionReporter({
      fetchImpl: cfg.fetchImpl,
      apiBase: '/api/paper-library',
      paperId: state.paperId,
      getPdfId: function () { return state.paper && state.paper.pdf ? state.paper.pdf.id : null; },
      headersFn: cfg.headersFn,
      now: cfg.now,
      setTimeoutImpl: cfg.setT,
      clearTimeoutImpl: cfg.clearT,
      throttlePageMs: 1000,
    });
    mountPdfReader(paper);
    var notesData = null;
    var notesErr = null;
    try {
      notesData = await apiGet(notesUrl());
    } catch (e) {
      notesErr = e;
    }
    if (state.destroyed) return;
    if (notesErr) {
      state.notes = [];
      state.order = computeNoteOrder([]);
      renderBalls();
      applyAnchors();
      showNotice('笔记暂时无法加载', retryInitialNotes);
    } else {
      var list = Array.isArray(notesData) ? notesData
        : (notesData && Array.isArray(notesData.notes) ? notesData.notes : []);
      applyNotes(list);
      initialNotesReady = true;
      hideNotice();
      jumpToDirectNote();
      flushPendingHashNote();
    }
    ensureChannel();
    var ESImpl = cfg.EventSourceImpl ||
      (cfg.win && typeof cfg.win.EventSource === 'function' ? cfg.win.EventSource : null);
    if (ESImpl || cfg.enableEventsPolling) {
      var sseToken = readerToken(o.localStorage);
      state.eventsClient = createPaperEventsClient({
        paperId: state.paperId,
        url: '/api/paper-library/events' + (sseToken ? '?token=' + encodeURIComponent(sseToken) : ''),
        EventSourceImpl: ESImpl || undefined,
        mergeMs: 150,
        pollMs: 15000,
        setTimeoutImpl: cfg.setT,
        clearTimeoutImpl: cfg.clearT,
        now: cfg.now,
        documentRef: cfg.doc || null,
        onChange: function (payload) {
          if (state.destroyed) return;
          /* 纯布局（layout-changed）或关系线（links-changed）变更不改变笔记与 PDF 角标，
             忽略这类 SSE（尤其是画布拖动自动保存布局产生的回声），避免重拉 /notes 并全量重建编号块与角标 */
          var evs = payload && Array.isArray(payload.events) ? payload.events : null;
          if (evs && evs.length) {
            var onlyLayoutLinks = true;
            for (var ei = 0; ei < evs.length; ei++) {
              var tp = evs[ei] && evs[ei].type;
              if (tp !== 'layout-changed' && tp !== 'links-changed') { onlyLayoutLinks = false; break; }
            }
            if (onlyLayoutLinks) return;
          } else if (payload && (payload.type === 'layout-changed' || payload.type === 'links-changed')) {
            return;
          }
          /* 重锚换 PDF / 论文元数据变更并行刷新 state.paper；笔记事件与空轮询帧只重拉笔记 */
          var metaChanged = false;
          if (evs && evs.length) {
            for (var mi = 0; mi < evs.length; mi++) {
              var mtp = evs[mi] && evs[mi].type;
              if (mtp === 'pdf-changed' || mtp === 'paper-changed') { metaChanged = true; break; }
            }
          } else if (payload && (payload.type === 'pdf-changed' || payload.type === 'paper-changed')) {
            metaChanged = true;
          }
          if (metaChanged) refreshPaperMeta();
          refreshNotesFromServer({ broadcast: false });
        },
        onResync: function () {
          if (state.destroyed) return;
          refreshPaperMeta();
          refreshNotesFromServer({ broadcast: false });
        },
      });
    }
    if (!pagehideBound && cfg.win && typeof cfg.win.addEventListener === 'function') {
      try {
        cfg.win.addEventListener('pagehide', onPagehide);
        pagehideBound = true;
      } catch (_) {}
    }
  }

  function start() {
    if (state.destroyed) return Promise.resolve();
    if (state.pageState === 'reading') return Promise.resolve();
    if (startPromise) return startPromise;
    var p = doStart().catch(function (e) {
      try { if (typeof console !== 'undefined' && console.error) console.error('[reader-page]', e); } catch (_) {}
    });
    startPromise = p;
    p.then(function () { if (startPromise === p) startPromise = null; });
    return p;
  }

  function destroy() {
    if (state.destroyed) return;
    state.destroyed = true;
    clearRetryTimer();
    clearPeerDeadline();
    if (viewThrottleTimer != null) { clearTimer(viewThrottleTimer); viewThrottleTimer = null; }
    clearNotesRetry();
    unbindZoomKeys();
    unbindToolbarFollow();
    unbindMarginListeners();
    hoverGeomCache = null;
    cancelMarginSync();
    toolbarPos = null;
    panelPos = null;
    clearSelectionDebounce();
    if (state.eventsClient) {
      try { state.eventsClient.close(); } catch (_) {}
      state.eventsClient = null;
    }
    if (state.selectionReporter) {
      try { state.selectionReporter.dispose(); } catch (_) {}
      state.selectionReporter = null;
    }
    closeAskPanel();
    state.lastDraftSnapshot = null;
    state.lastSelectionInfo = null;
    state.askSending = false;
    if (pagehideBound) {
      try { if (cfg.win && typeof cfg.win.removeEventListener === 'function') cfg.win.removeEventListener('pagehide', onPagehide); } catch (_) {}
      pagehideBound = false;
    }
    if (hashchangeBound) {
      try { if (cfg.win && typeof cfg.win.removeEventListener === 'function') cfg.win.removeEventListener('hashchange', onHashChange); } catch (_) {}
      hashchangeBound = false;
    }
    pendingHashNoteId = null;
    if (state.pdfReader && typeof state.pdfReader.destroy === 'function') {
      try { state.pdfReader.destroy(); } catch (_) {}
    }
    state.pdfReader = null;
    if (state.channel && typeof state.channel.close === 'function') {
      try { state.channel.close(); } catch (_) {}
    }
    if (cfg.root) {
      try { clearChildren(cfg.root); } catch (_) {}
    }
    if (els) {
      if (els.ballRefs) els.ballRefs.clear();
      els = null;
    }
    state.pendingSelection = null;
    state.pendingView = false;
  }

  function getState() {
    var byIdObj = {};
    state.order.byId.forEach(function (v, k) { byIdObj[k] = v; });
    var zoomMode = null;
    try {
      if (state.pdfReader && typeof state.pdfReader.getZoomMode === 'function') zoomMode = state.pdfReader.getZoomMode();
    } catch (_) {}
    return {
      pageState: state.pageState,
      canvasLink: state.canvasLink,
      livelinkAvailable: state.livelinkAvailable,
      transport: state.transport,
      paperId: state.paperId,
      currentPage: state.currentPage,
      boundCanvasId: state.boundCanvasId,
      hoverNoteId: state.hoverNoteId,
      order: { ids: state.order.ids.slice(), byId: byIdObj },
      notesCount: state.notes.length,
      buttonText: buttonText(),
      statusText: statusText(),
      pendingSelection: !!state.pendingSelection,
      selfId: state.selfId,
      zoom: getPdfZoom(),
      zoomMode: zoomMode,
      panelOpen: !!state.panelOpen,
      questionState: state.selectionReporter ? state.selectionReporter.getState().questionState : 'idle',
    };
  }

  if (cfg.win && typeof cfg.win.addEventListener === 'function') {
    try {
      cfg.win.addEventListener('hashchange', onHashChange);
      hashchangeBound = true;
    } catch (_) {}
  }

  return {
    start: start,
    destroy: destroy,
    getState: getState,
    onNoteButton: onNoteButton,
    handleMessage: handleMessage,
    syncMarginMarkers: syncMarginMarkers,
  };
}

/* 模块末尾自动启动：只认 /reader 与 /reader/ 两个页面路径，Node 测试导入时无副作用 */
try {
  if (typeof window !== 'undefined' && window.location &&
      (window.location.pathname === READER_PAGE_PATH || window.location.pathname === READER_PAGE_PATH + '/')) {
    var bootRoot = typeof document !== 'undefined' ? document.getElementById('readerApp') : null;
    if (bootRoot) {
      createReaderPageController({ root: bootRoot, enableEventsPolling: true }).start().catch(function (e) {
        try { if (typeof console !== 'undefined' && console.error) console.error('[reader-page]', e); } catch (_) {}
      });
    }
  }
} catch (_) {}
