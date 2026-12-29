/**
 * paper-events.js · 切片 4 路由联动所需的 SSE 事件中心（最小兼容实现）
 * ------------------------------------------------------------
 * 工作区基线没有切片 6 已交付的 app/paper-events.js；为让切片 4 的成功写路由在写后发布
 * paper-changed / pdf-changed 等事件（并供 T-196 SSE 订阅验证），按切片 6 契约 §二 提供
 * createEventHub 同签名实现：单 seq 计数器、环形补发缓冲、Last-Event-ID 补发、resync 帧、
 * heartbeat .unref() 与 close 清理。后续切片 6 落地时以同名同签名替换即可。
 */
export const EVENT_TYPES = [
  'note-created', 'note-updated', 'note-deleted', 'note-restored',
  'paper-changed', 'layout-changed', 'links-changed', 'pdf-changed',
];

const PAPER_ID_RE = /^p_[A-Za-z0-9-]+$/;
const NOTE_ID_RE = /^pn_[A-Za-z0-9-]+$/;
const ACTORS = new Set(['user', 'zcode', 'system']);

function invalidEvent(message, code) {
  const e = new Error(message);
  e.status = 422;
  e.code = code || 'invalid_event';
  return e;
}

export function createEventHub(opts = {}) {
  const o = opts || {};
  const bufferSize = Math.max(1, Number(o.bufferSize) > 0 ? Math.floor(Number(o.bufferSize)) : 200);
  const heartbeatMs = o.heartbeatMs != null ? Number(o.heartbeatMs) : 20000;
  const nowIso = typeof o.now === 'function' ? o.now : function () { return new Date().toISOString(); };
  let seq = 0;
  const ring = [];
  const clients = new Map();
  let clientSeq = 0;
  let closed = false;
  let heartbeat = null;

  function writeFrame(res, text) {
    if (!res || res.writableEnded || res.destroyed) return false;
    try {
      res.write(text);
      return true;
    } catch (_) {
      return false;
    }
  }
  function dropClient(id) {
    const c = clients.get(id);
    if (!c) return;
    clients.delete(id);
  }
  function tickHeartbeat() {
    if (closed) return;
    const frame = ': ping ' + nowIso() + '\n\n';
    for (const [id, c] of [...clients]) {
      if (!writeFrame(c.res, frame)) dropClient(id);
    }
  }
  if (heartbeatMs > 0) {
    heartbeat = setInterval(tickHeartbeat, heartbeatMs);
    if (heartbeat && typeof heartbeat.unref === 'function') heartbeat.unref();
  }

  function publish(type, fields) {
    if (closed) return 0;
    if (EVENT_TYPES.indexOf(type) < 0) throw invalidEvent('事件类型不在白名单：' + String(type), 'invalid_event_type');
    const f = fields && typeof fields === 'object' ? fields : {};
    if (typeof f.paperId !== 'string' || !PAPER_ID_RE.test(f.paperId))
      throw invalidEvent('事件缺少合法 paperId', 'invalid_event_paper');
    seq += 1;
    const payload = {
      v: 1,
      seq,
      type,
      paperId: f.paperId,
      ...(typeof f.noteId === 'string' && NOTE_ID_RE.test(f.noteId) ? { noteId: f.noteId } : {}),
      actor: ACTORS.has(f.actor) ? f.actor : 'user',
      at: nowIso(),
    };
    const frame = 'id: ' + seq + '\nevent: change\ndata: ' + JSON.stringify(payload) + '\n\n';
    ring.push({ seq, frame });
    while (ring.length > bufferSize) ring.shift();
    for (const [id, c] of [...clients]) {
      if (!writeFrame(c.res, frame)) dropClient(id);
    }
    return seq;
  }

  function subscribe(req, res) {
    if (closed) {
      try { res.status(503).json({ error: 'sse_closed' }); } catch (_) {}
      return null;
    }
    try {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      if (typeof res.flushHeaders === 'function') res.flushHeaders();
    } catch (_) {}
    res.write('retry: 2000\n: connected\n\n');
    const rawLast = req && req.headers ? req.headers['last-event-id'] : undefined;
    let lastId = 0;
    if (rawLast != null && /^\d+$/.test(String(rawLast).trim())) lastId = Number(String(rawLast).trim());
    if (lastId > 0 && ring.length && ring[0].seq > lastId + 1) {
      const resync = { v: 1, seq, type: 'resync', reason: 'buffer_overflow', at: nowIso() };
      res.write('event: resync\ndata: ' + JSON.stringify(resync) + '\n\n');
    }
    for (const ent of ring) {
      if (ent.seq > lastId) res.write(ent.frame);
    }
    const id = ++clientSeq;
    clients.set(id, { res });
    const cleanup = function () {
      dropClient(id);
      try { if (!res.writableEnded) res.end(); } catch (_) {}
    };
    try {
      if (req && typeof req.on === 'function') {
        req.on('close', cleanup);
        req.on('aborted', cleanup);
        req.on('error', cleanup);
      }
      if (res && typeof res.on === 'function') {
        res.on('close', cleanup);
        res.on('error', cleanup);
      }
    } catch (_) {}
    return id;
  }

  function stats() {
    return { clients: clients.size, latestSeq: seq, buffered: ring.length };
  }

  function close() {
    if (closed) return;
    closed = true;
    if (heartbeat) { clearInterval(heartbeat); heartbeat = null; }
    for (const [, c] of [...clients]) {
      try { if (!c.res.writableEnded) c.res.end(); } catch (_) {}
    }
    clients.clear();
  }

  return {
    publish,
    subscribe,
    tickHeartbeat,
    stats,
    close,
  };
}
