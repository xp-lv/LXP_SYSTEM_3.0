/**
 * paper-live-channel.js · 切片 5 双窗口实时通道（纯消息层）
 * ------------------------------------------------------------
 * 只传白名单视图事件与界面命令，绝不传笔记正文 / base 覆盖写（C-15、G-15）。
 * 优先 BroadcastChannel；不可用时退到 localStorage 的 storage 事件（键写后即删）。
 * 模块内不依赖 DOM、不访问网络，任何构造/发送/接收异常都不外抛。
 */
export const LIVE_CHANNEL_NAME = 'lxp-paper-live-v1';
export const LIVE_MESSAGE_TYPES = Object.freeze([
  'ping', 'bye', 'reader-hello', 'open-canvas', 'canvas-open', 'canvas-closed',
  'view-state', 'selection-ready', 'goto-anchor', 'hover-anchor', 'notes-changed',
]);
export const LIVE_HEARTBEAT_MS = 5000;
export const LIVE_OFFLINE_MS = 15000;
export const LIVE_VIEW_STATE_THROTTLE_MS = 100;
export const LIVE_MAX_MESSAGE_BYTES = 64 * 1024;
export const LIVE_MAX_VISIBLE_IDS = 500;
export const LIVE_STORAGE_KEY_PREFIX = 'lxp.plr.live.';
export const LXP_MAIN_WINDOW_NAME = 'lxp-main';
export const LXP_MAIN_WINDOW_PATH = '/app/';
export const READER_PAGE_PATH = '/reader';

const INSTANCE_ID_RE = /^inst_[A-Za-z0-9]{8,32}$/;
const PAPER_ID_RE = /^p_[A-Za-z0-9-]+$/;
const NOTE_ID_RE = /^pn_[A-Za-z0-9-]+$/;
const LIVE_FORBIDDEN_PAYLOAD_KEYS = ['body', 'content', 'baseContentHash', 'baseUpdatedAt'];
const LIVE_PAYLOAD_KEYS = {
  'ping': ['role'],
  'bye': ['role'],
  'reader-hello': ['page'],
  'open-canvas': ['readerInstanceId', 'focusNoteId'],
  'canvas-open': ['canvasInstanceId', 'visible'],
  'canvas-closed': ['reason'],
  'view-state': ['page', 'visibleNoteIds', 'markerYs'],
  'selection-ready': ['anchor'],
  'goto-anchor': ['noteId', 'page', 'rects', 'quote'],
  'hover-anchor': ['noteId', 'on'],
  'notes-changed': ['noteId'],
};
const ANCHOR_KEYS = ['page', 'rects', 'quote'];
const TYPE_SET = new Set(LIVE_MESSAGE_TYPES);
const FORBIDDEN_SET = new Set(LIVE_FORBIDDEN_PAYLOAD_KEYS);
const PAYLOAD_KEY_SETS = {};
LIVE_MESSAGE_TYPES.forEach(function (t) {
  PAYLOAD_KEY_SETS[t] = new Set(LIVE_PAYLOAD_KEYS[t] || []);
});

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function isValidInstanceId(v) {
  return typeof v === 'string' && INSTANCE_ID_RE.test(v);
}
function isValidPaperId(v) {
  return typeof v === 'string' && PAPER_ID_RE.test(v);
}
function isValidNoteId(v) {
  return typeof v === 'string' && NOTE_ID_RE.test(v);
}
function isValidRect(r) {
  if (!Array.isArray(r) || r.length !== 4) return false;
  for (var i = 0; i < 4; i++) {
    if (typeof r[i] !== 'number' || !Number.isFinite(r[i])) return false;
  }
  return true;
}
function isValidRects(v) {
  if (!Array.isArray(v)) return false;
  for (var i = 0; i < v.length; i++) {
    if (!isValidRect(v[i])) return false;
  }
  return true;
}
function isValidQuote(v) {
  return typeof v === 'string' && v.length <= 1000;
}
function utf8Bytes(s) {
  var str = String(s);
  try {
    if (typeof TextEncoder === 'function') return new TextEncoder().encode(str).length;
  } catch (_) {}
  try {
    return encodeURIComponent(str).replace(/%[0-9A-F]{2}/g, 'x').length;
  } catch (_) {
    return str.length * 2;
  }
}
function randomAlnum(len) {
  var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  var out = '';
  try {
    var c = typeof globalThis !== 'undefined' ? globalThis.crypto : null;
    if (c && typeof c.getRandomValues === 'function') {
      var buf = new Uint8Array(len);
      c.getRandomValues(buf);
      for (var i = 0; i < len; i++) out += chars.charAt(buf[i] % chars.length);
      return out;
    }
  } catch (_) {}
  for (var j = 0; j < len; j++) out += chars.charAt(Math.floor(Math.random() * chars.length));
  return out;
}
function genInstanceId() {
  return 'inst_' + randomAlnum(16);
}

/* 两端共用的笔记编号：先按页码、再按首 rect 的 y、再 createdAt、再 id，完全确定。 */
export function computeNoteOrder(notes) {
  var list = [];
  if (Array.isArray(notes)) {
    for (var i = 0; i < notes.length; i++) {
      var n = notes[i];
      if (!n || typeof n !== 'object') continue;
      if (n.deletedAt) continue;
      list.push(n);
    }
  }
  function pageKey(n) {
    if (n.type === 'paper-summary' || !n.anchor || !Number.isFinite(Number(n.anchor.page))) return Infinity;
    return Number(n.anchor.page);
  }
  function yKey(n) {
    var rects = n.anchor && n.anchor.rects;
    if (Array.isArray(rects) && rects.length && Array.isArray(rects[0])) {
      return Number(rects[0][1]) || 0;
    }
    return 0;
  }
  list.sort(function (a, b) {
    var pa = pageKey(a), pb = pageKey(b);
    if (pa !== pb) return pa < pb ? -1 : 1;
    var ya = yKey(a), yb = yKey(b);
    if (ya !== yb) return ya < yb ? -1 : 1;
    var ca = String(a.createdAt || ''), cb = String(b.createdAt || '');
    if (ca !== cb) return ca < cb ? -1 : 1;
    var ia = String(a.id || ''), ib = String(b.id || '');
    if (ia !== ib) return ia < ib ? -1 : 1;
    return 0;
  });
  var byId = new Map();
  var ids = [];
  for (var k = 0; k < list.length; k++) {
    var id = list[k].id;
    ids.push(id);
    byId.set(id, k + 1);
  }
  return { byId: byId, ids: ids };
}

/* 信封 + payload 白名单校验；纯函数，绝不抛。
   selfInstanceId 为空/null 表示发送自检（不按本实例过滤 to）；接收时传本实例 id。 */
export function validateLiveMessage(raw, selfInstanceId) {
  try {
    var msg = raw;
    if (typeof msg === 'string') {
      try { msg = JSON.parse(msg); } catch (_) { return { ok: false, reason: 'json' }; }
    }
    if (!isPlainObject(msg)) return { ok: false, reason: 'shape' };
    if (msg.v !== 1) return { ok: false, reason: 'v' };
    if (!isValidInstanceId(msg.from)) return { ok: false, reason: 'from' };
    if (!(msg.to === null || isValidInstanceId(msg.to))) return { ok: false, reason: 'to' };
    if (selfInstanceId && typeof selfInstanceId === 'string' && msg.to !== null && msg.to !== selfInstanceId) {
      return { ok: false, reason: 'to_other' };
    }
    if (!isValidPaperId(msg.paperId)) return { ok: false, reason: 'paperId' };
    if (typeof msg.type !== 'string' || !TYPE_SET.has(msg.type)) return { ok: false, reason: 'type' };
    if (!Number.isInteger(msg.seq) || msg.seq < 1) return { ok: false, reason: 'seq' };
    if (!isPlainObject(msg.payload)) return { ok: false, reason: 'payload' };
    var p = msg.payload;
    var keys = Object.keys(p);
    for (var i = 0; i < keys.length; i++) {
      if (FORBIDDEN_SET.has(keys[i])) return { ok: false, reason: 'forbidden_key' };
    }
    var allowed = PAYLOAD_KEY_SETS[msg.type];
    for (var j = 0; j < keys.length; j++) {
      if (!allowed.has(keys[j])) return { ok: false, reason: 'extra_key' };
    }
    switch (msg.type) {
      case 'ping':
      case 'bye':
        if (!(p.role === 'reader' || p.role === 'canvas')) return { ok: false, reason: 'role' };
        return { ok: true, message: msg };
      case 'reader-hello':
        if (!(Number.isInteger(p.page) && p.page >= 1)) return { ok: false, reason: 'page' };
        return { ok: true, message: msg };
      case 'open-canvas':
        if (!isValidInstanceId(p.readerInstanceId) || p.readerInstanceId !== msg.from) return { ok: false, reason: 'readerInstanceId' };
        if (!(p.focusNoteId === null || isValidNoteId(p.focusNoteId))) return { ok: false, reason: 'focusNoteId' };
        return { ok: true, message: msg };
      case 'canvas-open':
        if (!isValidInstanceId(p.canvasInstanceId) || p.canvasInstanceId !== msg.from) return { ok: false, reason: 'canvasInstanceId' };
        if (typeof p.visible !== 'boolean') return { ok: false, reason: 'visible' };
        return { ok: true, message: msg };
      case 'canvas-closed':
        if (!(p.reason === 'user-close' || p.reason === 'switch')) return { ok: false, reason: 'reason' };
        return { ok: true, message: msg };
      case 'view-state':
        if (!(Number.isInteger(p.page) && p.page >= 1)) return { ok: false, reason: 'page' };
        if (!Array.isArray(p.visibleNoteIds) || p.visibleNoteIds.length > LIVE_MAX_VISIBLE_IDS) {
          return { ok: false, reason: 'visibleNoteIds' };
        }
        for (var v = 0; v < p.visibleNoteIds.length; v++) {
          if (!isValidNoteId(p.visibleNoteIds[v])) return { ok: false, reason: 'visibleNoteIds' };
        }
        /* 0A D-77 补丁：可选 markerYs（编号角标在 PDF 视口中的纵向比例，与 visibleNoteIds 同序一一对应）；不传时完全走旧行为 */
        if (p.markerYs !== undefined) {
          if (!Array.isArray(p.markerYs) || p.markerYs.length !== p.visibleNoteIds.length) {
            return { ok: false, reason: 'markerYs' };
          }
          for (var m = 0; m < p.markerYs.length; m++) {
            var mv = p.markerYs[m];
            if (typeof mv !== 'number' || !isFinite(mv) || mv < -2 || mv > 3) {
              return { ok: false, reason: 'markerYs' };
            }
          }
        }
        return { ok: true, message: msg };
      case 'selection-ready': {
        if (!isPlainObject(p.anchor)) return { ok: false, reason: 'anchor' };
        var akeys = Object.keys(p.anchor);
        for (var ak = 0; ak < akeys.length; ak++) {
          if (ANCHOR_KEYS.indexOf(akeys[ak]) < 0) return { ok: false, reason: 'anchor_key' };
        }
        if (!(Number.isInteger(p.anchor.page) && p.anchor.page >= 1)) return { ok: false, reason: 'anchor_page' };
        if (hasOwn(p.anchor, 'rects') && !isValidRects(p.anchor.rects)) return { ok: false, reason: 'anchor_rects' };
        if (hasOwn(p.anchor, 'quote') && !isValidQuote(p.anchor.quote)) return { ok: false, reason: 'anchor_quote' };
        return { ok: true, message: msg };
      }
      case 'goto-anchor':
        if (!isValidNoteId(p.noteId)) return { ok: false, reason: 'noteId' };
        if (!(Number.isInteger(p.page) && p.page >= 1)) return { ok: false, reason: 'page' };
        if (hasOwn(p, 'rects') && !isValidRects(p.rects)) return { ok: false, reason: 'rects' };
        if (hasOwn(p, 'quote') && !isValidQuote(p.quote)) return { ok: false, reason: 'quote' };
        return { ok: true, message: msg };
      case 'hover-anchor':
        if (!(p.noteId === null || isValidNoteId(p.noteId))) return { ok: false, reason: 'noteId' };
        if (typeof p.on !== 'boolean') return { ok: false, reason: 'on' };
        return { ok: true, message: msg };
      case 'notes-changed':
        if (!(p.noteId === null || isValidNoteId(p.noteId))) return { ok: false, reason: 'noteId' };
        return { ok: true, message: msg };
      default:
        return { ok: false, reason: 'type' };
    }
  } catch (_) {
    return { ok: false, reason: 'exception' };
  }
}

export function createLiveChannel(opts) {
  var o = opts || {};
  var instanceId = (typeof o.instanceId === 'string' && isValidInstanceId(o.instanceId))
    ? o.instanceId : genInstanceId();
  var ctx = {
    paperId: isValidPaperId(o.paperId) ? o.paperId : null,
    role: (o.role === 'reader' || o.role === 'canvas') ? o.role : null,
  };

  var nowFn = typeof o.now === 'function' ? o.now : function () { return Date.now(); };
  var setT = typeof o.setTimeout === 'function' ? o.setTimeout : function (fn, ms) { return setTimeout(fn, ms); };
  var clearT = typeof o.clearTimeout === 'function' ? o.clearTimeout : function (id) { clearTimeout(id); };
  var heartbeatMs = Number(o.heartbeatMs) > 0 ? Number(o.heartbeatMs) : LIVE_HEARTBEAT_MS;
  var offlineMs = Number(o.offlineMs) > 0 ? Number(o.offlineMs) : LIVE_OFFLINE_MS;

  function resolveAdd() {
    try {
      if (hasOwn(o, 'addEventListener')) return typeof o.addEventListener === 'function' ? o.addEventListener : null;
      if (typeof globalThis.addEventListener === 'function') return globalThis.addEventListener.bind(globalThis);
    } catch (_) {}
    return null;
  }
  function resolveRemove() {
    try {
      if (hasOwn(o, 'removeEventListener')) return typeof o.removeEventListener === 'function' ? o.removeEventListener : null;
      if (typeof globalThis.removeEventListener === 'function') return globalThis.removeEventListener.bind(globalThis);
    } catch (_) {}
    return null;
  }
  var addEv = resolveAdd();
  var removeEv = resolveRemove();

  var bc = null;
  var transport = 'none';
  var ls = null;
  var BC = null;
  try {
    if (hasOwn(o, 'BroadcastChannel')) BC = o.BroadcastChannel;
    else BC = typeof BroadcastChannel === 'function' ? BroadcastChannel : null;
  } catch (_) { BC = null; }
  if (typeof BC === 'function') {
    try {
      bc = new BC(LIVE_CHANNEL_NAME);
      transport = 'broadcast';
    } catch (_) {
      bc = null;
    }
  }
  if (transport === 'none') {
    try {
      if (hasOwn(o, 'localStorage')) ls = o.localStorage;
      else ls = globalThis.localStorage;
    } catch (_) { ls = null; }
    if (ls && typeof ls.setItem === 'function' && typeof ls.getItem === 'function' &&
        typeof ls.removeItem === 'function' && typeof addEv === 'function') {
      var probeKey = LIVE_STORAGE_KEY_PREFIX + '__probe__';
      try {
        ls.setItem(probeKey, '1');
        ls.removeItem(probeKey);
        transport = 'storage';
      } catch (_) {
        try { ls.removeItem(probeKey); } catch (__) {}
        ls = null;
      }
    } else {
      ls = null;
    }
  }

  var seq = 0;
  var started = false;
  var closed = false;
  var handlers = null;
  var lastPeerAt = null;
  var seenMaxSeq = Object.create(null);
  var heartbeatTimer = null;
  var lastOnline = false;
  var bcListener = null;
  var bcViaAdd = false;
  var storageListener = null;

  function isOnline() {
    return transport !== 'none' && lastPeerAt != null && (nowFn() - lastPeerAt) <= offlineMs;
  }
  function notifyOnline() {
    var online = isOnline();
    if (online !== lastOnline) {
      lastOnline = online;
      if (handlers && typeof handlers.onPeerChange === 'function') {
        try { handlers.onPeerChange(online, { lastPeerAt: lastPeerAt }); } catch (_) {}
      }
    }
  }

  function heartbeatTick() {
    heartbeatTimer = null;
    if (closed) return;
    if (ctx.role && ctx.paperId) {
      send('ping', ctx.paperId, null, { role: ctx.role });
      notifyOnline();
      if (!closed && ctx.role && ctx.paperId && heartbeatTimer == null) {
        heartbeatTimer = setT(heartbeatTick, heartbeatMs);
      }
    }
  }
  function ensureHeartbeat() {
    if (closed || !started || transport === 'none' || !ctx.paperId || !ctx.role) return;
    if (heartbeatTimer != null) return;
    heartbeatTimer = setT(heartbeatTick, heartbeatMs);
  }

  function send(type, paperId, to, payload) {
    try {
      if (closed) return false;
      var pid = (paperId == null || paperId === '') ? ctx.paperId : paperId;
      var outPayload = payload;
      if (type === 'view-state' && isPlainObject(payload) &&
          Array.isArray(payload.visibleNoteIds) && payload.visibleNoteIds.length > LIVE_MAX_VISIBLE_IDS) {
        outPayload = {};
        var pkeys = Object.keys(payload);
        for (var i = 0; i < pkeys.length; i++) outPayload[pkeys[i]] = payload[pkeys[i]];
        outPayload.visibleNoteIds = payload.visibleNoteIds.slice(0, LIVE_MAX_VISIBLE_IDS);
        if (Array.isArray(payload.markerYs)) outPayload.markerYs = payload.markerYs.slice(0, outPayload.visibleNoteIds.length);
      }
      var msg = {
        v: 1,
        from: instanceId,
        to: to == null ? null : to,
        paperId: pid,
        type: type,
        seq: ++seq,
        payload: outPayload,
      };
      var checked = validateLiveMessage(msg, null);
      if (!checked.ok) return false;
      var json;
      try { json = JSON.stringify(msg); } catch (_) { return false; }
      if (typeof json !== 'string' || utf8Bytes(json) > LIVE_MAX_MESSAGE_BYTES) return false;
      if (transport === 'broadcast') {
        if (!bc) return false;
        try { bc.postMessage(msg); } catch (_) { return false; }
        return true;
      }
      if (transport === 'storage') {
        if (!ls) return false;
        var key = LIVE_STORAGE_KEY_PREFIX + instanceId + '.' + seq;
        try { ls.setItem(key, json); } catch (_) { return false; }
        try { ls.removeItem(key); } catch (_) {}
        return true;
      }
      return false;
    } catch (_) {
      return false;
    }
  }

  function deliver(raw) {
    if (closed || !started) return;
    try {
      var data = raw;
      if (typeof data === 'string') {
        if (utf8Bytes(data) > LIVE_MAX_MESSAGE_BYTES) return;
        try { data = JSON.parse(data); } catch (_) { return; }
      } else if (data && typeof data === 'object') {
        var serialized;
        try { serialized = JSON.stringify(data); } catch (_) { return; }
        if (typeof serialized !== 'string' || utf8Bytes(serialized) > LIVE_MAX_MESSAGE_BYTES) return;
      }
      var res = validateLiveMessage(data, instanceId);
      if (!res.ok) return;
      var msg = res.message;
      if (msg.from === instanceId) return;
      if (ctx.paperId != null && msg.paperId !== ctx.paperId) return;
      var max = seenMaxSeq[msg.from];
      if (max != null && msg.seq <= max) return;
      seenMaxSeq[msg.from] = msg.seq;
      lastPeerAt = nowFn();
      notifyOnline();
      if (handlers && typeof handlers.onMessage === 'function') {
        try { handlers.onMessage(msg); } catch (_) {}
      }
    } catch (_) {}
  }

  function onBc(ev) {
    try { deliver(ev && ev.data); } catch (_) {}
  }
  function onStorage(ev) {
    try {
      if (!ev || typeof ev.key !== 'string') return;
      if (ev.key.indexOf(LIVE_STORAGE_KEY_PREFIX) !== 0) return;
      if (!ev.newValue || typeof ev.newValue !== 'string') return;
      if (ev.newValue.length > LIVE_MAX_MESSAGE_BYTES * 2) return;
      deliver(ev.newValue);
    } catch (_) {}
  }

  function start(h) {
    if (started || closed) return;
    started = true;
    handlers = {
      onMessage: h && typeof h.onMessage === 'function' ? h.onMessage : null,
      onPeerChange: h && typeof h.onPeerChange === 'function' ? h.onPeerChange : null,
    };
    if (transport === 'broadcast' && bc) {
      bcListener = onBc;
      try {
        if (typeof bc.addEventListener === 'function') {
          bc.addEventListener('message', onBc);
          bcViaAdd = true;
        } else {
          bc.onmessage = onBc;
          bcViaAdd = false;
        }
      } catch (_) {}
    } else if (transport === 'storage' && addEv) {
      storageListener = onStorage;
      try { addEv('storage', onStorage); } catch (_) {}
    }
    ensureHeartbeat();
  }

  function close() {
    if (closed) return;
    closed = true;
    handlers = null;
    if (heartbeatTimer != null) {
      try { clearT(heartbeatTimer); } catch (_) {}
      heartbeatTimer = null;
    }
    if (transport === 'broadcast' && bc) {
      try {
        if (bcViaAdd && typeof bc.removeEventListener === 'function') bc.removeEventListener('message', bcListener);
        else if (bc.onmessage === bcListener) bc.onmessage = null;
      } catch (_) {}
      try { if (typeof bc.close === 'function') bc.close(); } catch (_) {}
      bc = null;
    }
    if (transport === 'storage' && storageListener && removeEv) {
      try { removeEv('storage', storageListener); } catch (_) {}
      storageListener = null;
    }
  }

  function setContext(next) {
    try {
      if (!next || typeof next !== 'object') return false;
      var hasP = hasOwn(next, 'paperId');
      var hasR = hasOwn(next, 'role');
      var p = next.paperId;
      var r = next.role;
      if (hasP) {
        if (!(p === null || isValidPaperId(p))) return false;
        if (ctx.paperId != null && p !== ctx.paperId) return false;
      }
      if (hasR) {
        if (!(r === null || r === 'reader' || r === 'canvas')) return false;
      }
      if (hasP) ctx.paperId = p;
      if (hasR) ctx.role = r;
      if (started && ctx.paperId && ctx.role) ensureHeartbeat();
      return true;
    } catch (_) {
      return false;
    }
  }

  function getState() {
    return { instanceId: instanceId, transport: transport, online: isOnline() };
  }

  return {
    send: send,
    setContext: setContext,
    start: start,
    close: close,
    getState: getState,
  };
}
