/**
 * reader-window.js · 切片 9 按论文复用阅读器窗口（DC9-1 / IC9-1，0A D-71）
 * 纯函数命名/地址/同篇判定 + 记忆句柄与探测动作 + /reader 链接捕获委托。
 * 不写共享存储，不写任何服务端数据。
 */
import { READER_PAGE_PATH } from './paper-live-channel.js';

export const READER_WINDOW_PREFIX = 'lxp-reader-';
/* 与阅读器页一致：前缀后仅允许字母数字/连字符，拒绝下划线、路径与空白字符 */
const PAPER_ID_RE = /^p_[A-Za-z0-9-]+$/;
const NOTE_ID_RE = /^pn_[A-Za-z0-9-]+$/;

/* 本页记忆句柄：paperId -> { handle, opener }（opener 不同不跨窗复用记忆） */
const memoryHandles = new Map();
/* 同一 document 只订阅一次链接委托 */
const delegationByDoc = new WeakMap();

export function readerWindowName(paperId) {
  return READER_WINDOW_PREFIX + String(paperId == null ? '' : paperId);
}

export function isPaperId(v) {
  return typeof v === 'string' && PAPER_ID_RE.test(v);
}

export function isNoteId(v) {
  return typeof v === 'string' && NOTE_ID_RE.test(v);
}

export function buildReaderUrl(paperId, noteId) {
  var url = READER_PAGE_PATH + '?paper=' + encodeURIComponent(paperId == null ? '' : String(paperId));
  if (isNoteId(noteId)) url += '&note=' + encodeURIComponent(noteId);
  return url;
}

export function parseReaderHref(href, origin) {
  if (typeof href !== 'string' || !href) return null;
  var baseHref = 'http://localhost/';
  if (typeof origin === 'string' && origin) {
    baseHref = origin;
  } else {
    try {
      if (typeof globalThis !== 'undefined' && globalThis.location) {
        baseHref = globalThis.location.origin || globalThis.location.href || baseHref;
      }
    } catch (_) {}
  }
  try {
    var base = new URL(baseHref, 'http://localhost/');
    var u = new URL(href, base.href);
    if (u.origin !== base.origin) return null;
    if (u.pathname !== READER_PAGE_PATH && u.pathname !== READER_PAGE_PATH + '/') return null;
    var paperId = u.searchParams.get('paper');
    if (!isPaperId(paperId)) return null;
    var noteId = u.searchParams.get('note');
    return { paperId: paperId, noteId: isNoteId(noteId) ? noteId : null };
  } catch (_) {
    return null;
  }
}

/* 纯函数判定表：按 DC9-1 第 3 条顺序命中即停 */
export function resolveReaderWindowAction(paperId, memory, probe) {
  if (!isPaperId(paperId)) return 'fallback';
  if (memory && memory.handle && memory.handle.closed !== true) return 'reuse';
  if (!probe || !probe.window) return 'blocked';
  if (probe.threw === true) return 'fallback';
  var href = probe.href;
  if (typeof href !== 'string' || !href) return 'fallback';
  if (href.indexOf('about:blank') === 0) return 'navigate';
  /* 同源基准取当前页/调用方 win 的 origin（probe.origin），绝不拿探测窗口或 href 自身的 origin 当基准 */
  var originHint = (typeof probe.origin === 'string' && probe.origin) ? probe.origin : null;
  if (!originHint) {
    try {
      if (typeof globalThis !== 'undefined' && globalThis.location) {
        originHint = globalThis.location.origin || globalThis.location.href;
      }
    } catch (_) {}
  }
  if (!originHint) {
    try { originHint = probe.window.location && probe.window.location.origin; } catch (_) {}
  }
  var parsed = parseReaderHref(href, originHint || 'http://localhost/');
  if (parsed && parsed.paperId === paperId) return 'reuse';
  return 'fallback';
}

function nextHashR(hash) {
  try {
    var raw = String(hash || '');
    if (raw.charAt(0) === '#') raw = raw.slice(1);
    if (!raw || typeof URLSearchParams !== 'function') return 1;
    var n = parseInt(new URLSearchParams(raw).get('r'), 10);
    return (isFinite(n) && n > 0) ? n + 1 : 1;
  } catch (_) {
    return 1;
  }
}

export function openReaderWindow(paperId, focusNoteId, opts) {
  var o = opts || {};
  try {
    var win = o.win || (typeof globalThis !== 'undefined' ? globalThis.window : null);
    if (!win || typeof win.open !== 'function') return null;
    var url = buildReaderUrl(paperId, focusNoteId);
    var note = isNoteId(focusNoteId) ? focusNoteId : null;

    var mem = memoryHandles.get(paperId);
    if (mem && (mem.opener !== win || !mem.handle || mem.handle.closed === true)) {
      memoryHandles.delete(paperId);
      mem = null;
    }

    var action = null;
    var probeWin = null;
    if (mem && mem.handle) {
      action = resolveReaderWindowAction(paperId, { handle: mem.handle }, null);
    } else if (!isPaperId(paperId)) {
      action = 'fallback';
    } else {
      var href = null;
      var threw = false;
      try { probeWin = win.open('', readerWindowName(paperId)); } catch (_) { probeWin = null; }
      if (probeWin) {
        try { href = probeWin.location.href; } catch (_) { threw = true; }
      }
      var callerOrigin = null;
      try { callerOrigin = (win.location && (win.location.origin || win.location.href)) || null; } catch (_) { callerOrigin = null; }
      action = resolveReaderWindowAction(paperId, null, { window: probeWin, href: href, threw: threw, origin: callerOrigin });
    }

    if (action === 'blocked') return null;
    if (action === 'fallback') {
      var fw = null;
      try { fw = win.open(url, '_blank'); } catch (_) { fw = null; }
      return fw || null;
    }

    var w = (mem && mem.handle) ? mem.handle : probeWin;
    if (!w) return null;
    if (action === 'navigate') {
      try {
        w.location.replace(url);
      } catch (_) {
        try { if (typeof w.close === 'function') w.close(); } catch (__) {}
        return null;
      }
      memoryHandles.set(paperId, { handle: w, opener: win });
      return w;
    }

    /* reuse：不另开窗口；带笔记先 goto，失败再设 hash，设 hash 抛错再 replace */
    memoryHandles.set(paperId, { handle: w, opener: win });
    if (note) {
      var done = false;
      if (typeof o.goto === 'function') {
        try { done = o.goto(paperId, note) === true; } catch (_) { done = false; }
      }
      if (!done) {
        var curHash = '';
        try { curHash = w.location.hash || ''; } catch (_) {}
        try {
          w.location.hash = '#note=' + encodeURIComponent(note) + '&r=' + nextHashR(curHash);
        } catch (_) {
          try { w.location.replace(url); } catch (__) {}
        }
      }
    }
    try { if (typeof w.focus === 'function') w.focus(); } catch (_) {}
    return w;
  } catch (_) {
    return null;
  }
}

export function installReaderLinkDelegation(doc, opts) {
  var o = opts || {};
  if (!doc || typeof doc.addEventListener !== 'function') return function () {};
  var prev = delegationByDoc.get(doc);
  if (prev) return prev.uninstall;
  var openFn = typeof o.open === 'function' ? o.open : openReaderWindow;

  function onClick(ev) {
    try {
      if (!ev || ev.defaultPrevented || ev.button !== 0) return;
      if (ev.ctrlKey || ev.metaKey || ev.shiftKey || ev.altKey) return;
      var el = ev.target;
      while (el) {
        var tag = el.tagName || el.nodeName;
        if (tag && String(tag).toUpperCase() === 'A') break;
        if (el === doc) { el = null; break; }
        el = el.parentNode || el.parentElement || null;
      }
      if (!el) return;
      var rawHref = typeof el.getAttribute === 'function' ? el.getAttribute('href') : null;
      if (rawHref == null && typeof el.href === 'string') rawHref = el.href;
      if (typeof rawHref !== 'string') return;
      if (rawHref.indexOf('/reader?paper=') !== 0 && rawHref.indexOf('/reader/?paper=') !== 0) return;
      var origin = null;
      try { origin = (doc.defaultView && doc.defaultView.location && doc.defaultView.location.origin) || null; } catch (_) {}
      var parsed = parseReaderHref(rawHref, origin || undefined);
      if (!parsed || !isPaperId(parsed.paperId)) return;
      var w = openFn(parsed.paperId, parsed.noteId, { goto: o.goto });
      if (w != null && typeof ev.preventDefault === 'function') ev.preventDefault();
    } catch (_) {}
  }

  var rec = {
    uninstall: function () {
      if (delegationByDoc.get(doc) !== rec) return;
      delegationByDoc.delete(doc);
      try { doc.removeEventListener('click', onClick, true); } catch (_) {}
    },
  };
  try {
    doc.addEventListener('click', onClick, true);
  } catch (_) {
    return function () {};
  }
  delegationByDoc.set(doc, rec);
  return rec.uninstall;
}
