/**
 * paper-links-save.js · 关系逐条保存队列（切片 2 S13 / D-43 / T-95 / T-96）
 * ------------------------------------------------------------
 * 纯逻辑（依赖注入 API / 定时器 / wait），不碰 DOM / localStorage。
 *
 * 关系保存器里只有一个队列。快照里的 unsavedLinks 就是队列里没完成的笔：
 *   - 一笔操作：{kind, ref, request, before, attempts, state, waitsFor}
 *   - 六种状态（五种留在队列里 + 完成移出）：
 *       queued / inflight / uncertain / conflict / paused / 完成并移出
 *   - 改与删发出前先检查目标与 before 是否一致；不一致进 conflict 等用户决定。
 *   - 结果不明（超时/无状态码/5xx）进 uncertain，不重发；一次成功读到关系后按对账表判断。
 *   - 请求确定没发出（离线等）才退避重试；attempts 到上限转 paused，等用户重试。
 *   - 恢复时只重放新建；待存的改与删进 manualLinks 清单，不自动重放。
 *
 * 每个状态迁移对应「2-运行控制模型.md · 待存连线队列」的迁移表与对账表，T-95 逐行覆盖。
 */
import { findDuplicateLink } from './paper-link-model.js';

export const LINK_MAX_RETRIES = 3;
export const LINK_WRITE_TIMEOUT_MS = 10000;
export const LINK_READ_TIMEOUT_MS = 5000;
export const UNDO_DELETE_WINDOW_MS = 5000;

/** 状态：只有这六种（done 表示已完成并移出队列） */
const OP_STATES = ['queued', 'inflight', 'uncertain', 'conflict', 'paused'];

export function linkRetryDelay(attempt) {
  var n = Math.max(1, Number(attempt) || 1);
  return Math.min(4000, 500 * Math.pow(2, n - 1));
}

export function isLinkRetryableError(e) {
  if (!e) return true;
  if (e.code === 'safe_state') return false;
  if (e.status == null) return true;
  if (e.status >= 500) return e.code !== 'safe_state';
  return false;
}

/* ================= 快照解析（新格式 + 旧格式尽力解析） ================= */

function trimLabel(v) { return v == null ? '' : String(v).trim(); }
function labelEq(a, b) { return trimLabel(a) === trimLabel(b); }

function normCreateRequest(req) {
  if (!req || typeof req !== 'object') return null;
  if (typeof req.from !== 'string' || !req.from) return null;
  if (typeof req.to !== 'string' || !req.to) return null;
  if (typeof req.type !== 'string' || !req.type) return null;
  return {
    from: req.from, to: req.to, type: req.type,
    label: req.label == null ? '' : String(req.label),
  };
}

function normUpdateRequest(req) {
  if (!req || typeof req !== 'object') return null;
  var out = {};
  if (typeof req.type === 'string' && req.type) out.type = req.type;
  if (Object.prototype.hasOwnProperty.call(req, 'label') && req.label !== undefined)
    out.label = req.label == null ? '' : String(req.label);
  if (!Object.keys(out).length) return null;
  return out;
}

function normBefore(b) {
  if (!b || typeof b !== 'object') return null;
  if (typeof b.type !== 'string' || typeof b.label !== 'string') return null;
  return { type: b.type, label: b.label };
}

function sanitizeLinkContext(l) {
  if (!l || typeof l !== 'object') return null;
  if (typeof l.id !== 'string' || !l.id) return null;
  return {
    id: l.id,
    from: typeof l.from === 'string' ? l.from : '',
    to: typeof l.to === 'string' ? l.to : '',
    type: typeof l.type === 'string' ? l.type : '',
    label: typeof l.label === 'string' ? l.label : '',
  };
}

function safeRawCopy(raw) {
  if (raw == null) return raw;
  if (typeof raw !== 'object') return raw;
  try { return JSON.parse(JSON.stringify(raw)); } catch (_) { return String(raw); }
}

function classifyRecoveryEntry(raw, allowCreate) {
  if (raw == null || typeof raw !== 'object') {
    return { manual: { kind: 'unknown', raw: safeRawCopy(raw) } };
  }
  var kind = raw.kind || raw.op;
  if (kind === 'create') {
    var creq = normCreateRequest(raw.request || raw.payload);
    if (!creq) return { manual: { kind: 'unknown', raw: safeRawCopy(raw) } };
    var cref = raw.ref != null ? raw.ref : raw.linkId;
    if (!allowCreate) {
      return { manual: { kind: 'create', ref: cref == null ? null : String(cref), request: creq, before: null, link: null } };
    }
    return {
      create: {
        kind: 'create',
        ref: cref == null ? '' : String(cref),
        request: creq,
      },
    };
  }
  if (kind === 'update') {
    var refU = raw.ref != null ? raw.ref : raw.linkId;
    if (refU == null || refU === '') return { manual: { kind: 'unknown', raw: safeRawCopy(raw) } };
    var reqU = normUpdateRequest(raw.request || raw.patch);
    var beforeU = normBefore(raw.before);
    if (!reqU && !beforeU) return { manual: { kind: 'unknown', raw: safeRawCopy(raw) } };
    return {
      manual: {
        kind: 'update', ref: String(refU),
        request: reqU, before: beforeU,
        link: sanitizeLinkContext(raw.link),
      },
    };
  }
  if (kind === 'delete') {
    var refD = raw.ref != null ? raw.ref : raw.linkId;
    if (refD == null || refD === '') return { manual: { kind: 'unknown', raw: safeRawCopy(raw) } };
    return {
      manual: {
        kind: 'delete', ref: String(refD),
        request: null, before: normBefore(raw.before),
        link: sanitizeLinkContext(raw.link),
      },
    };
  }
  return { manual: { kind: 'unknown', raw: safeRawCopy(raw) } };
}

function manualKey(entry) {
  if (!entry || typeof entry !== 'object') return 'x:' + String(entry);
  if (entry.kind === 'unknown') {
    try { return 'u:' + JSON.stringify(entry.raw); } catch (_) { return 'u:' + String(entry.raw); }
  }
  try {
    return JSON.stringify({
      k: entry.kind, r: entry.ref, q: entry.request || null, b: entry.before || null,
    });
  } catch (_) { return String(entry.kind) + ':' + String(entry.ref); }
}

/**
 * 读快照里的待存连线：
 *   - 新格式 unsavedLinks（队列形状）里的新建可重放；改与删进 manualLinks。
 *   - 旧格式 pendingLinks 按「只有新建可重放」尽力解析：新建进 creates，
 *     改/删与解析不了的都进 manualLinks，不抛异常。
 *   - 已有 manualLinks 合并去重。
 * 返回 { creates: [{kind:'create', ref, request}], manualLinks: [...] }
 */
export function parseRecoveryLinks(snapshot) {
  var snap = snapshot && typeof snapshot === 'object' && !Array.isArray(snapshot) ? snapshot : {};
  var creates = [];
  var manualLinks = [];
  var seenManual = Object.create(null);
  var seenCreate = Object.create(null);

  function pushManual(entry) {
    if (!entry) return;
    var k = manualKey(entry);
    if (seenManual[k]) return;
    seenManual[k] = true;
    manualLinks.push(entry);
  }
  function consumeList(list, allowCreate) {
    if (!Array.isArray(list)) return;
    for (var i = 0; i < list.length; i++) {
      var out = classifyRecoveryEntry(list[i], allowCreate);
      if (out.create) {
        var c = out.create;
        var ck = JSON.stringify([c.request.from, c.request.to, c.request.type, c.request.label]);
        if (!seenCreate[ck]) {
          seenCreate[ck] = true;
          creates.push({ kind: 'create', ref: c.ref, request: c.request });
        }
      } else if (out.manual) {
        pushManual(out.manual);
      }
    }
  }

  /* manualLinks 已存在：只作清单，不重放 */
  if (Array.isArray(snap.manualLinks)) consumeList(snap.manualLinks, false);
  if (Array.isArray(snap.unsavedLinks)) consumeList(snap.unsavedLinks, true);
  if (Array.isArray(snap.pendingLinks)) consumeList(snap.pendingLinks, true);
  return { creates: creates, manualLinks: manualLinks };
}

/* ================= 保存器 ================= */

export function createLinkSaver(deps) {
  var d = deps || {};
  var maxRetries = d.maxRetries == null ? LINK_MAX_RETRIES : Math.max(0, Math.floor(Number(d.maxRetries) || 0));
  var maxSends = maxRetries + 1;
  var now = typeof d.now === 'function' ? d.now : function () { return Date.now(); };
  var setT = typeof d.setTimeout === 'function' ? d.setTimeout
    : function (fn, ms) { return setTimeout(fn, ms); };
  var clearT = typeof d.clearTimeout === 'function' ? d.clearTimeout
    : function (id) { clearTimeout(id); };
  var wait = typeof d.wait === 'function' ? d.wait
    : function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

  var sessionId = 0;
  var destroyed = false;
  var restoreGeneration = 0;
  var restoreInFlight = 0;
  /* 服务端视图的写/读序号：读响应只有在发起后没有本客户端成功写入、且没有更新发起的读时才能覆盖视图 */
  var viewEpoch = 0;
  var readIssueSeq = 0;
  var uidSeq = 0;
  var tmpSeq = 0;

  /* 服务端视图：最近一次读到的（或本客户端成功写入后的）服务端样子 */
  var server = {
    paperId: null,
    links: [],
    updatedAt: null,
    dangling: [],
    corrupt: false,
  };
  /* 待存队列（顺序即发起顺序） */
  var queue = [];

  var pumping = null;
  var pumpAgain = false;
  var currentSink = null;
  var lastDeleted = null;
  var undoTimer = null;

  function blocked() {
    if (typeof d.isBlocked !== 'function') return false;
    try { return !!d.isBlocked(); } catch (_) { return false; }
  }
  function stripped(l) {
    if (!l || typeof l !== 'object') return l;
    var out = {};
    Object.keys(l).forEach(function (k) { out[k] = l[k]; });
    delete out.pending;
    delete out.unsaved;
    delete out.paused;
    delete out.conflict;
    delete out.uncertain;
    delete out.deleted;
    return out;
  }
  function cloneLink(l) {
    if (!l || typeof l !== 'object') return l;
    var out = {};
    Object.keys(l).forEach(function (k) { out[k] = l[k]; });
    return out;
  }
  function cloneRequest(req) {
    if (!req || typeof req !== 'object') return req;
    var out = {};
    Object.keys(req).forEach(function (k) { out[k] = req[k]; });
    return out;
  }
  function isoOf(ms) {
    try { return new Date(ms).toISOString(); } catch (_) { return ''; }
  }
  function findInLinks(list, id) {
    if (!Array.isArray(list)) return null;
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === id) return list[i];
    }
    return null;
  }
  function refInUse(ref) {
    if (findInLinks(server.links, ref)) return true;
    for (var i = 0; i < queue.length; i++) {
      var o = queue[i];
      if (!o) continue;
      if (o.ref === ref || o.waitsFor === ref) return true;
    }
    return false;
  }
  function makeTempRef() {
    var ref;
    do {
      tmpSeq++;
      ref = 'tmp_' + tmpSeq;
    } while (refInUse(ref));
    return ref;
  }
  function makeOp(kind, ref, request, before) {
    uidSeq++;
    return {
      uid: 'op_' + uidSeq,
      kind: kind,
      ref: ref,
      request: request ? cloneRequest(request) : null,
      before: before ? { type: before.type, label: before.label } : null,
      attempts: 0,
      state: 'queued',
      waitsFor: null,
      autoRetried: false,
      retryDelayMs: 0,
      createdAt: isoOf(now()),
      link: null,
      waiters: [],
      stopResult: null,
      finalResult: null,
      sessionId: sessionId,
    };
  }

  function emitChange() {
    if (destroyed) return;
    if (typeof d.onChange === 'function') {
      try { d.onChange(getState()); } catch (_) {}
    }
  }
  function toast(text, kind, ms) {
    if (destroyed) return;
    if (typeof d.onToast === 'function') {
      try { d.onToast(text, kind || 'warn', ms == null ? 3200 : ms); } catch (_) {}
    }
  }
  function serializeOp(op) {
    return {
      kind: op.kind,
      ref: op.ref,
      request: op.request ? cloneRequest(op.request) : null,
      before: op.before ? { type: op.before.type, label: op.before.label } : null,
      attempts: op.attempts,
      state: op.state,
      waitsFor: op.waitsFor || null,
    };
  }
  function publicOp(op) {
    var out = serializeOp(op);
    out.uid = op.uid;
    return out;
  }
  function deliver(op, result) {
    if (!op) return result;
    var ws = op.waiters || [];
    op.waiters = [];
    for (var i = 0; i < ws.length; i++) {
      try { ws[i](result); } catch (_) {}
    }
    if (currentSink && op._lastSink !== currentSink) {
      op._lastSink = currentSink;
      currentSink.push({ op: publicOp(op), result: result });
    }
    return result;
  }
  function removeOp(op) {
    var i = queue.indexOf(op);
    if (i >= 0) queue.splice(i, 1);
    return i;
  }
  function linkForOp(op) {
    if (!op) return null;
    var local = buildLocalView().links;
    if (op.kind === 'create') {
      var t = findInLinks(local, op.ref);
      return t ? cloneLink(t) : null;
    }
    if (op.kind === 'update') {
      var u = findInLinks(local, op.ref);
      if (u) return cloneLink(u);
      return op.link ? cloneLink(op.link) : (op.before ? Object.assign({ id: op.ref }, op.before) : null);
    }
    return op.link ? cloneLink(op.link) : (op.before ? Object.assign({ id: op.ref }, op.before) : null);
  }

  /* ---------- 撤销删除 ---------- */
  function clearUndo() {
    if (undoTimer != null) {
      try { clearT(undoTimer); } catch (_) {}
      undoTimer = null;
    }
    lastDeleted = null;
  }
  function setUndo(link) {
    clearUndo();
    if (!link) return;
    var rec = { link: cloneLink(link), expiresAt: now() + UNDO_DELETE_WINDOW_MS };
    lastDeleted = rec;
    undoTimer = setT(function () {
      undoTimer = null;
      if (lastDeleted === rec) lastDeleted = null;
    }, UNDO_DELETE_WINDOW_MS);
  }
  function canUndoDelete() {
    if (!lastDeleted) return false;
    if (now() > lastDeleted.expiresAt) { clearUndo(); return false; }
    return true;
  }

  /* ---------- 本地视图：server 视图叠加队列效果 ---------- */
  function buildLocalView() {
    var list = server.links.map(stripped).map(cloneLink);
    var pendingDeletes = [];
    function findLocal(id) {
      for (var i = 0; i < list.length; i++) if (list[i] && list[i].id === id) return list[i];
      return null;
    }
    function mark(l, op) {
      if (!l) return;
      l.pending = true;
      l.unsaved = true;
      if (op.state === 'paused') l.paused = true;
      else if (op.state === 'conflict') l.conflict = true;
      else if (op.state === 'uncertain') l.uncertain = true;
    }
    for (var qi = 0; qi < queue.length; qi++) {
      var op = queue[qi];
      if (!op) continue;
      if (op.kind === 'create') {
        var tmp = {
          id: op.ref,
          from: op.request.from,
          to: op.request.to,
          type: op.request.type,
          label: op.request.label,
          createdAt: op.createdAt || '',
          updatedAt: op.createdAt || '',
        };
        mark(tmp, op);
        list.push(tmp);
      } else if (op.kind === 'update') {
        var target = findLocal(op.ref);
        if (!target) continue;
        if (op.state !== 'conflict' && op.request) {
          if (op.request.type !== undefined) target.type = op.request.type;
          if (op.request.label !== undefined) target.label = op.request.label;
        }
        mark(target, op);
      } else if (op.kind === 'delete') {
        if (op.state === 'conflict') {
          var conflictTarget = findLocal(op.ref);
          if (conflictTarget) mark(conflictTarget, op);
          continue;
        }
        var idx = -1;
        for (var di = 0; di < list.length; di++) {
          if (list[di] && list[di].id === op.ref) { idx = di; break; }
        }
        if (idx >= 0) list.splice(idx, 1);
        var ghost = op.link ? cloneLink(op.link) : {
          id: op.ref,
          from: '',
          to: '',
          type: op.before ? op.before.type : '',
          label: op.before ? op.before.label : '',
        };
        ghost.id = op.ref;
        ghost.pending = true;
        ghost.unsaved = true;
        ghost.deleted = true;
        if (op.state === 'paused') ghost.paused = true;
        else if (op.state === 'uncertain') ghost.uncertain = true;
        pendingDeletes.push(ghost);
      }
    }
    return { links: list, pendingDeletes: pendingDeletes };
  }

  function getConflicts() {
    var out = [];
    for (var i = 0; i < queue.length; i++) {
      var op = queue[i];
      if (!op || op.state !== 'conflict') continue;
      var target = findInLinks(server.links, op.ref);
      out.push({
        id: op.uid,
        kind: op.kind,
        ref: op.ref,
        request: op.request ? cloneRequest(op.request) : null,
        before: op.before ? { type: op.before.type, label: op.before.label } : null,
        current: target ? { type: target.type, label: target.label } : null,
        link: sanitizeLinkContext(op.link || target),
        message: '连线已在其他窗口被修改',
      });
    }
    return out;
  }
  function getPaused() {
    var out = [];
    for (var i = 0; i < queue.length; i++) {
      var op = queue[i];
      if (!op || op.state !== 'paused') continue;
      out.push({
        id: op.uid,
        kind: op.kind,
        ref: op.ref,
        request: op.request ? cloneRequest(op.request) : null,
        before: op.before ? { type: op.before.type, label: op.before.label } : null,
        attempts: op.attempts,
        link: sanitizeLinkContext(op.link || findInLinks(server.links, op.ref)),
        message: '连线保存已暂停，等待重试',
      });
    }
    return out;
  }

  function getState() {
    var view = buildLocalView();
    return {
      paperId: server.paperId,
      links: view.links.map(cloneLink),
      updatedAt: server.updatedAt,
      dangling: server.dangling.slice(),
      corrupt: server.corrupt,
      pendingDeletes: view.pendingDeletes,
      conflicts: getConflicts(),
      paused: getPaused(),
    };
  }

  /* ---------- 服务端视图维护 ---------- */
  function applyServerLink(link) {
    if (!link || typeof link !== 'object' || typeof link.id !== 'string') return;
    viewEpoch++;
    var clean = stripped(cloneLink(link));
    var i = -1;
    for (var k = 0; k < server.links.length; k++) {
      if (server.links[k] && server.links[k].id === clean.id) { i = k; break; }
    }
    if (i >= 0) server.links[i] = clean;
    else server.links.push(clean);
  }
  function removeServerLink(id) {
    for (var i = 0; i < server.links.length; i++) {
      if (server.links[i] && server.links[i].id === id) {
        server.links.splice(i, 1);
        viewEpoch++;
        return true;
      }
    }
    return false;
  }
  function setServerUpdatedAt(v) {
    if (v !== undefined && v !== null) { server.updatedAt = v; viewEpoch++; }
  }

  function sameAppearance(link, before) {
    if (!link || !before) return false;
    return link.type === before.type && labelEq(link.label, before.label);
  }
  function preSendCheck(op) {
    if (!op || op.kind === 'create') return 'ok';
    var target = findInLinks(server.links, op.ref);
    if (!target) return 'gone';
    if (!op.before) return 'conflict';
    if (sameAppearance(target, op.before)) return 'ok';
    return 'conflict';
  }

  function findCreateOpForRef(tempId) {
    for (var i = 0; i < queue.length; i++) {
      var o = queue[i];
      if (o && o.kind === 'create' && o.ref === tempId) return o;
    }
    return null;
  }

  /* 后续笔的目标换成真实 id，并按顺序修正 before（create 落定） */
  function remapFollowUps(createOp, link) {
    var tempRef = createOp.ref;
    var cur = { type: link.type, label: link.label };
    for (var i = 0; i < queue.length; i++) {
      var o = queue[i];
      if (!o || o === createOp) continue;
      if (o.waitsFor !== tempRef && !((o.kind === 'update' || o.kind === 'delete') && o.ref === tempRef)) continue;
      o.ref = link.id;
      o.waitsFor = null;
      if (o.kind === 'update' || o.kind === 'delete') {
        if (cur) o.before = { type: cur.type, label: cur.label };
        var ctx = o.link ? cloneLink(o.link) : {};
        ctx.id = link.id;
        ctx.from = link.from;
        ctx.to = link.to;
        if (cur) { ctx.type = cur.type; ctx.label = cur.label; }
        ctx.updatedAt = link.updatedAt;
        o.link = ctx;
        if (o.kind === 'update' && o.request && cur) {
          if (o.request.type !== undefined) cur.type = o.request.type;
          if (o.request.label !== undefined) cur.label = o.request.label;
        }
      }
    }
  }

  /* 同一连线后续排队的笔：本客户端成功写入后，before 跟随自己的写入推进 */
  function advanceLaterOps(op, updatedLink, startIdx) {
    if (!updatedLink) return;
    var idx = startIdx != null ? startIdx : queue.indexOf(op);
    var cur = { type: updatedLink.type, label: updatedLink.label };
    for (var i = Math.max(0, idx) ; i < queue.length; i++) {
      if (queue[i] === op) continue;
      var o = queue[i];
      if (!o || o.kind === 'create') continue;
      if (o.ref !== updatedLink.id) continue;
      if (o.state === 'conflict') continue;
      o.before = { type: cur.type, label: cur.label };
      if (o.link) {
        o.link.id = updatedLink.id;
        o.link.type = cur.type;
        o.link.label = cur.label;
        o.link.updatedAt = updatedLink.updatedAt;
      }
      if (o.kind === 'update' && o.request) {
        if (o.request.type !== undefined) cur.type = o.request.type;
        if (o.request.label !== undefined) cur.label = o.request.label;
      }
    }
  }

  /* 丢弃等待某笔 create 的后续笔（create 被明确拒绝/取消时） */
  function dropFollowUps(createOp, code, message) {
    var tempRef = createOp.ref;
    var victims = queue.filter(function (o) {
      return o && o !== createOp &&
        (o.waitsFor === tempRef || ((o.kind === 'update' || o.kind === 'delete') && o.ref === tempRef));
    });
    for (var i = 0; i < victims.length; i++) {
      var v = victims[i];
      removeOp(v);
      var res = { ok: false, status: 'rejected', code: code || 'create_failed', message: message || '连线未创建成功' };
      v.stopResult = res;
      v.finalResult = res;
      deliver(v, res);
    }
  }

  /* create 确认没写入时：后续的改并回 create 的 request；后续的删取消这笔 create */
  function foldFollowUpsIntoCreate(createOp) {
    var tempRef = createOp.ref;
    var deps = queue.filter(function (o) {
      return o && o !== createOp &&
        (o.waitsFor === tempRef || ((o.kind === 'update' || o.kind === 'delete') && o.ref === tempRef));
    });
    var hasDelete = deps.some(function (o) { return o.kind === 'delete'; });
    if (hasDelete) {
      for (var i = 0; i < deps.length; i++) {
        var dOp = deps[i];
        removeOp(dOp);
        var r = { ok: false, status: 'cancelled', code: 'create_cancelled', message: '连线已取消' };
        dOp.stopResult = r;
        dOp.finalResult = r;
        deliver(dOp, r);
      }
      removeOp(createOp);
      var rc = { ok: false, status: 'cancelled', code: 'create_cancelled', message: '连线已取消' };
      createOp.stopResult = rc;
      createOp.finalResult = rc;
      deliver(createOp, rc);
      return false;
    }
    for (var k = 0; k < deps.length; k++) {
      var dep = deps[k];
      if (dep.kind === 'update' && dep.request) {
        if (dep.request.type !== undefined) createOp.request.type = dep.request.type;
        if (dep.request.label !== undefined) createOp.request.label = dep.request.label;
      }
      removeOp(dep);
      if (dep.waiters && dep.waiters.length) {
        for (var w = 0; w < dep.waiters.length; w++) createOp.waiters.push(dep.waiters[w]);
        dep.waiters = [];
      }
      dep.stopResult = { ok: true, status: 'merged', message: '已并入连线创建' };
    }
    return true;
  }

  /* 结果不明后确认未写入 / 请求没发出去：attempts 小于上限回 queued 退避，否则 paused */
  function requeueOrPause(op, reasonCode) {
    if (op.attempts >= maxSends) {
      op.state = 'paused';
      op.retryDelayMs = 0;
      var res = {
        ok: false, status: 'unsaved', code: reasonCode || 'uncertain',
        message: '连线保存失败，已标记为未保存，请重试', link: linkForOp(op),
      };
      op.stopResult = res;
      toast('连线保存失败，已标记为未保存，请重试', 'warn', 3600);
      deliver(op, res);
      emitChange();
      return false;
    }
    op.state = 'queued';
    op.stopResult = null;
    op.retryDelayMs = linkRetryDelay(op.attempts);
    emitChange();
    return true;
  }

  /* 较新的同连线操作成功/完成：被它的 request 覆盖完的较早 paused/queued 同连线旧笔移出队列；
     还有未被覆盖字段的旧笔保留下来（保留剩余字段、before 推进到本客户端刚写入的样子）等用户重试；
     较新的是删除时同连线的其余旧笔都作废。uncertain / conflict 不动：前者必须等成功读关系对账，后者等用户决定。 */
  function supersedeEarlierSameLinkOps(op, completedLink) {
    var idx = queue.indexOf(op);
    if (idx < 0) return;
    var completedIsDelete = op.kind === 'delete';
    var completedReq = op.request && typeof op.request === 'object' ? op.request : {};
    function dropPrev(prev) {
      removeOp(prev);
      var r = { ok: false, status: 'superseded', message: '已被较新的连线操作覆盖' };
      prev.stopResult = r;
      prev.finalResult = r;
      deliver(prev, r);
    }
    for (var i = idx - 1; i >= 0; i--) {
      var prev = queue[i];
      if (!prev || prev === op || prev.kind === 'create') continue;
      if (prev.ref !== op.ref) continue;
      if (prev.state === 'uncertain' || prev.state === 'conflict' || prev.state === 'inflight') continue;
      if (completedIsDelete) { dropPrev(prev); continue; }
      if (prev.kind !== 'update' || !prev.request) continue;
      var remaining = {};
      var hasRemaining = false;
      Object.keys(prev.request).forEach(function (k) {
        if (Object.prototype.hasOwnProperty.call(completedReq, k)) return;
        remaining[k] = prev.request[k];
        hasRemaining = true;
      });
      if (!hasRemaining) { dropPrev(prev); continue; }
      prev.request = remaining;
      if (completedLink) {
        prev.before = { type: completedLink.type, label: completedLink.label };
        if (prev.link) {
          prev.link.id = completedLink.id;
          prev.link.from = completedLink.from;
          prev.link.to = completedLink.to;
          prev.link.type = completedLink.type;
          prev.link.label = completedLink.label;
          prev.link.updatedAt = completedLink.updatedAt;
        }
      }
    }
  }
  /* ---------- 成功完成 ---------- */
  function completeCreate(op, link, opts) {
    var clean = stripped(cloneLink(link));
    applyServerLink(clean);
    if (opts && opts.updatedAt !== undefined) setServerUpdatedAt(opts.updatedAt);
    removeOp(op);
    remapFollowUps(op, clean);
    if (opts && opts.toast) toast(opts.toast, 'warn', 3400);
    var res = {
      ok: true, status: 'saved', link: cloneLink(clean),
      updatedAt: server.updatedAt,
    };
    if (opts && opts.duplicate) res.duplicate = true;
    op.stopResult = res;
    op.finalResult = res;
    deliver(op, res);
    emitChange();
    return res;
  }
  function completeUpdate(op, link, updatedAt) {
    var clean = stripped(cloneLink(link));
    applyServerLink(clean);
    if (updatedAt !== undefined && updatedAt !== null) setServerUpdatedAt(updatedAt);
    supersedeEarlierSameLinkOps(op, clean);
    var oldIdx = queue.indexOf(op);
    removeOp(op);
    advanceLaterOps(op, clean, oldIdx);
    var res = { ok: true, status: 'saved', link: cloneLink(clean), updatedAt: server.updatedAt };
    op.stopResult = res;
    op.finalResult = res;
    deliver(op, res);
    emitChange();
    return res;
  }
  function completeDelete(op, removedLink, updatedAt) {
    removeServerLink(op.ref);
    if (updatedAt !== undefined && updatedAt !== null) setServerUpdatedAt(updatedAt);
    supersedeEarlierSameLinkOps(op, null);
    removeOp(op);
    var removed = removedLink ? stripped(cloneLink(removedLink))
      : (op.link ? stripped(cloneLink(op.link)) : Object.assign({ id: op.ref }, op.before || {}));
    if (removed && removed.id == null) removed.id = op.ref;
    setUndo(removed);
    var res = {
      ok: true, status: 'saved', deleted: true, link: cloneLink(removed),
      updatedAt: server.updatedAt,
    };
    op.stopResult = res;
    op.finalResult = res;
    deliver(op, res);
    emitChange();
    return res;
  }

  /* ---------- 对账表（uncertain 的笔在一次成功读到关系之后逐条判断） ---------- */
  function reconcileCreate(op) {
    var payload = op.request;
    var found = null;
    for (var i = 0; i < server.links.length; i++) {
      var l = server.links[i];
      if (l && l.from === payload.from && l.to === payload.to && l.type === payload.type) { found = l; break; }
    }
    if (found) {
      var exact = labelEq(found.label, payload.label);
      completeCreate(op, found, {
        duplicate: !exact,
        toast: exact ? null : '已存在相同的关系连线，已采纳服务端那条',
      });
      return;
    }
    /* 没写入：把等待它的后续笔并回 create，然后 queued / paused */
    var alive = foldFollowUpsIntoCreate(op);
    if (!alive) {
      emitChange();
      return;
    }
    requeueOrPause(op, 'uncertain');
  }
  function reconcileUpdate(op) {
    var target = findInLinks(server.links, op.ref);
    if (!target) {
      /* 已被删除：作废，提示；本地移除（由队列推导） */
      removeOp(op);
      toast('连线已被删除', 'warn', 3600);
      var resGone = {
        ok: false, status: 'rejected', code: 'link_deleted', message: '连线已被删除',
        existingLinkId: op.ref,
      };
      op.stopResult = resGone;
      op.finalResult = resGone;
      deliver(op, resGone);
      return;
    }
    var req = op.request || {};
    var before = op.before || { type: target.type, label: target.label };
    var wantType = req.type !== undefined ? req.type : before.type;
    var wantLabel = req.label !== undefined ? req.label : before.label;
    if (target.type === wantType && labelEq(target.label, wantLabel)) {
      /* 已写入：完成 */
      supersedeEarlierSameLinkOps(op, target);
      var oldIdx = queue.indexOf(op);
      removeOp(op);
      advanceLaterOps(op, target, oldIdx);
      var resDone = { ok: true, status: 'saved', link: cloneLink(target), updatedAt: server.updatedAt };
      op.stopResult = resDone;
      op.finalResult = resDone;
      deliver(op, resDone);
      return;
    }
    if (sameAppearance(target, before)) {
      /* 没写入：回 queued（到上限则 paused） */
      requeueOrPause(op, 'uncertain');
      return;
    }
    /* 被别人改过：conflict */
    op.state = 'conflict';
    var resC = {
      ok: false, status: 'conflict', code: 'updated_at_mismatch',
      message: '连线已在其他窗口被修改', existingLinkId: op.ref,
    };
    op.stopResult = resC;
    toast('连线已在其他窗口被修改', 'warn', 3600);
    deliver(op, resC);
  }
  function reconcileDelete(op) {
    var target = findInLinks(server.links, op.ref);
    if (!target) {
      /* 已删除：完成 */
      supersedeEarlierSameLinkOps(op, null);
      removeOp(op);
      var removed = op.link ? stripped(cloneLink(op.link)) : Object.assign({ id: op.ref }, op.before || {});
      if (removed && removed.id == null) removed.id = op.ref;
      setUndo(removed);
      var resDone = {
        ok: true, status: 'saved', deleted: true, link: cloneLink(removed),
        updatedAt: server.updatedAt,
      };
      op.stopResult = resDone;
      op.finalResult = resDone;
      deliver(op, resDone);
      return;
    }
    if (sameAppearance(target, op.before)) {
      /* 没删除：回 queued（到上限则 paused） */
      requeueOrPause(op, 'uncertain');
      return;
    }
    /* 被别人改过：conflict；本地把连线放回（由队列推导） */
    op.state = 'conflict';
    var resC = {
      ok: false, status: 'conflict', code: 'updated_at_mismatch',
      message: '连线已在其他窗口被修改', existingLinkId: op.ref,
    };
    op.stopResult = resC;
    toast('连线已在其他窗口被修改', 'warn', 3600);
    deliver(op, resC);
  }
  function reconcileUncertain() {
    var list = queue.filter(function (o) { return o && o.state === 'uncertain'; });
    if (!list.length) return;
    for (var i = 0; i < list.length; i++) {
      var op = list[i];
      if (queue.indexOf(op) < 0 || op.state !== 'uncertain') continue;
      if (op.kind === 'create') reconcileCreate(op);
      else if (op.kind === 'update') reconcileUpdate(op);
      else reconcileDelete(op);
    }
    emitChange();
  }

  /* ---------- 读取关系（成功读一次即对 uncertain 对账） ---------- */
  function performRead(guardOpts) {
    if (destroyed) return Promise.resolve(false);
    if (typeof d.fetchLinks !== 'function') return Promise.resolve(false);
    var gen = sessionId;
    var pid = server.paperId;
    var startEpoch = viewEpoch;
    var readSeq = ++readIssueSeq;
    var restoreGen = guardOpts && guardOpts.restoreGen !== undefined ? guardOpts.restoreGen : null;
    return Promise.resolve().then(function () {
      return d.fetchLinks(pid);
    }).then(function (fetched) {
      if (destroyed || gen !== sessionId) return false;
      if (restoreGen !== null && restoreGen !== restoreGeneration) return false;
      /* 发起读之后本客户端已成功写入，或已发起更新的读：这份响应可能比已知的服务端视图旧，丢弃 */
      if (viewEpoch !== startEpoch) return false;
      if (readSeq !== readIssueSeq) return false;
      if (!fetched || typeof fetched !== 'object') return false;
      if (fetched.corrupt) {
        server.corrupt = true;
        emitChange();
        return false;
      }
      if (!Array.isArray(fetched.links)) return false;
      server.links = fetched.links.map(stripped).map(cloneLink);
      if (fetched.updatedAt !== undefined) server.updatedAt = fetched.updatedAt;
      server.dangling = Array.isArray(fetched.dangling) ? fetched.dangling.slice() : [];
      server.corrupt = false;
      reconcileUncertain();
      emitChange();
      return true;
    }, function () {
      return false;
    });
  }

  /* ---------- 错误分类 ---------- */
  function definitelyNotSent(e) {
    if (!e) return false;
    if (e.offline === true || e.notSent === true) return true;
    if (e.timeout === true) return false;
    try {
      if (typeof navigator !== 'undefined' && navigator && navigator.onLine === false) return true;
    } catch (_) {}
    return false;
  }
  function isAmbiguousError(e) {
    if (!e) return false;
    if (e.code === 'safe_state') return false;
    if (definitelyNotSent(e)) return false;
    if (e.timeout === true) return true;
    if (e.status == null || e.status === 0) return true;
    if (typeof e.status === 'number' && e.status >= 500) return true;
    return false;
  }

  /* ---------- 单笔执行 ---------- */
  async function handle2xx(op, resp) {
    if (op.kind === 'create') {
      if (!resp || !resp.link || typeof resp.link !== 'object' || typeof resp.link.id !== 'string') {
        return handleDefinitiveReject(op, { message: '创建关系响应不完整' });
      }
      return completeCreate(op, resp.link, { updatedAt: resp.updatedAt });
    }
    if (op.kind === 'update') {
      if (!resp || !resp.link || typeof resp.link !== 'object' || typeof resp.link.id !== 'string') {
        return handleDefinitiveReject(op, { message: '更新关系响应不完整' });
      }
      return completeUpdate(op, resp.link, resp.updatedAt);
    }
    var removed = resp && resp.link && typeof resp.link === 'object' ? resp.link : op.link;
    return completeDelete(op, removed, resp && resp.updatedAt);
  }

  function handleDefinitiveReject(op, e) {
    var status = e && typeof e.status === 'number' ? e.status : null;
    var code = e && e.code;
    if (code === 'links_corrupt') server.corrupt = true;
    if (status === 404 && (op.kind === 'update' || op.kind === 'delete')) removeServerLink(op.ref);
    var hadCreate = op.kind === 'create';
    removeOp(op);
    if (hadCreate) dropFollowUps(op, 'create_failed', '连线未创建成功');
    var msg;
    if (code === 'links_corrupt') msg = (e && e.message) || '关系文件已损坏';
    else if (status === 404 && op.kind !== 'create') msg = '连线已被删除';
    else msg = (e && e.message) || '连线保存失败';
    toast(msg, 'warn', 3600);
    var res = {
      ok: false,
      status: code === 'links_corrupt' ? 'corrupt' : 'rejected',
      code: code,
      message: msg,
      existingLinkId: op.kind === 'create' ? undefined : op.ref,
    };
    op.stopResult = res;
    op.finalResult = res;
    deliver(op, res);
    emitChange();
    return res;
  }

  async function handleSendError(op, e) {
    var status = e && typeof e.status === 'number' ? e.status : null;
    var code = e && e.code;

    /* safe_state：明确拒绝、不重试；停到 paused 等用户重试 */
    if (code === 'safe_state') {
      op.state = 'paused';
      op.retryDelayMs = 0;
      var resB = {
        ok: false, status: 'blocked', code: 'safe_state',
        message: '安全状态：已停止写入', link: linkForOp(op),
      };
      op.stopResult = resB;
      toast('安全状态：已停止写入', 'warn', 3200);
      deliver(op, resB);
      emitChange();
      return { result: resB };
    }

    if (status === 409) {
      if (op.kind === 'create') {
        return { result: handleDefinitiveReject(op, e) };
      }
      if (op.autoRetried) {
        op.state = 'conflict';
        op.retryDelayMs = 0;
        var resC = {
          ok: false, status: 'conflict', code: code || 'updated_at_mismatch',
          message: '连线已在其他窗口被修改', existingLinkId: op.ref,
        };
        op.stopResult = resC;
        toast('连线已在其他窗口被修改', 'warn', 3600);
        deliver(op, resC);
        emitChange();
        return { result: resC };
      }
      /* 409：转为 queued，重读一次关系，再重做发送前检查 */
      op.state = 'queued';
      op.retryDelayMs = 0;
      emitChange();
      var readOk = await performRead();
      if (destroyed || op.sessionId !== sessionId) return { result: { ok: false, status: 'expired', message: '会话已切换' } };
      if (queue.indexOf(op) < 0) return { result: op.finalResult || { ok: true, status: 'saved', link: null } };
      if (!readOk) {
        op.state = 'paused';
        var resRF = {
          ok: false, status: 'unsaved', code: 'conflict_reread_failed',
          message: '关系冲突重取失败', link: linkForOp(op),
        };
        op.stopResult = resRF;
        toast('关系冲突重取失败', 'warn', 3600);
        deliver(op, resRF);
        emitChange();
        return { result: resRF };
      }
      var chk = preSendCheck(op);
      if (chk === 'gone') {
        removeOp(op);
        toast('连线已被删除', 'warn', 3600);
        var resG = {
          ok: false, status: 'rejected', code: 'link_deleted',
          message: '连线已被删除', existingLinkId: op.ref,
        };
        op.stopResult = resG;
        op.finalResult = resG;
        deliver(op, resG);
        emitChange();
        return { result: resG };
      }
      if (chk === 'conflict') {
        op.state = 'conflict';
        var resCk = {
          ok: false, status: 'conflict', code: code || 'updated_at_mismatch',
          message: '连线已在其他窗口被修改', existingLinkId: op.ref,
        };
        op.stopResult = resCk;
        toast('连线已在其他窗口被修改', 'warn', 3600);
        deliver(op, resCk);
        emitChange();
        return { result: resCk };
      }
      if (op.attempts >= maxSends) {
        op.state = 'paused';
        var resP = {
          ok: false, status: 'unsaved', code: code || 'updated_at_mismatch',
          message: '连线保存失败，已标记为未保存，请重试', link: linkForOp(op),
        };
        op.stopResult = resP;
        toast('连线保存失败，已标记为未保存，请重试', 'warn', 3600);
        deliver(op, resP);
        emitChange();
        return { result: resP };
      }
      op.autoRetried = true;
      op.state = 'queued';
      emitChange();
      return { retry: true };
    }

    /* 422 且是重复（create）：重读关系，采纳服务端那条同起点、同终点、同类型的连线 */
    if (status === 422 && op.kind === 'create' && (code === 'link_duplicate' || code === 'duplicate')) {
      var readDup = await performRead();
      if (destroyed || op.sessionId !== sessionId) return { result: { ok: false, status: 'expired', message: '会话已切换' } };
      if (queue.indexOf(op) < 0) return { result: op.finalResult || { ok: false, status: 'rejected' } };
      if (!readDup) {
        op.state = 'paused';
        var resDP = {
          ok: false, status: 'unsaved', code: 'link_duplicate',
          message: '已存在相同的关系连线，等待读取服务端连线', link: linkForOp(op),
        };
        op.stopResult = resDP;
        toast('已存在相同的关系连线', 'warn', 3200);
        deliver(op, resDP);
        emitChange();
        return { result: resDP };
      }
      var payload = op.request;
      var found = null;
      for (var i = 0; i < server.links.length; i++) {
        var cand = server.links[i];
        if (cand && cand.from === payload.from && cand.to === payload.to && cand.type === payload.type) {
          found = cand;
          break;
        }
      }
      if (!found) {
        return { result: handleDefinitiveReject(op, e) };
      }
      var resAdopt = completeCreate(op, found, {
        duplicate: true, updatedAt: server.updatedAt,
        toast: '已存在相同的关系连线，已采纳服务端那条',
      });
      return { result: resAdopt };
    }

    /* 其他 4xx：移出队列，回滚本地那一笔，提示 */
    if (status != null && status >= 400 && status < 500) {
      return { result: handleDefinitiveReject(op, e) };
    }

    /* 请求确定没发出去（离线等）：退避重发，到上限 paused */
    if (definitelyNotSent(e)) {
      if (op.attempts >= maxSends) {
        op.state = 'paused';
        op.retryDelayMs = 0;
        var resPause = {
          ok: false, status: 'unsaved', code: code,
          message: (e && e.message) || '网络错误', link: linkForOp(op),
        };
        op.stopResult = resPause;
        toast('连线保存失败，已标记为未保存，请重试', 'warn', 3600);
        deliver(op, resPause);
        emitChange();
        return { result: resPause };
      }
      op.state = 'queued';
      op.retryDelayMs = linkRetryDelay(op.attempts);
      emitChange();
      return { retry: true };
    }

    /* 超时、无状态码、5xx：结果不明，转 uncertain，不重发；先试一次读关系对账 */
    if (isAmbiguousError(e)) {
      op.state = 'uncertain';
      op.retryDelayMs = 0;
      emitChange();
      var readAmb = await performRead();
      if (destroyed || op.sessionId !== sessionId) return { result: { ok: false, status: 'expired', message: '会话已切换' } };
      if (queue.indexOf(op) < 0) return { result: op.finalResult || { ok: true, status: 'saved', link: null } };
      if (op.state === 'queued' && readAmb) {
        /* 对账确认未写入：回到 queued，带退避继续 */
        return { retry: true };
      }
      if (op.state === 'uncertain') {
        var resU = {
          ok: false, status: 'unsaved', code: 'uncertain',
          message: '关系对账读取失败，连线待对账', link: linkForOp(op),
        };
        op.stopResult = resU;
        deliver(op, resU);
        emitChange();
        return { result: resU };
      }
      if (op.state === 'paused' || op.state === 'conflict') {
        return { result: op.stopResult || { ok: false, status: op.state } };
      }
      return { result: op.stopResult || { ok: false, status: 'unsaved', message: '连线待对账' } };
    }

    /* 其余未枚举错误：当作明确拒绝回滚，避免卡死队列 */
    return { result: handleDefinitiveReject(op, e) };
  }

  async function runOp(op) {
    while (!destroyed && op.sessionId === sessionId && queue.indexOf(op) >= 0) {
      if (op.state === 'paused' || op.state === 'conflict' || op.state === 'uncertain') {
        return op.stopResult || { ok: false, status: 'unsaved', code: op.state, message: '连线未保存', link: linkForOp(op) };
      }
      if (op.state !== 'queued') return op.stopResult || { ok: false, status: 'expired', message: '会话已切换' };
      if (op.waitsFor) {
        var depOp = findCreateOpForRef(op.waitsFor);
        if (depOp && queue.indexOf(depOp) >= 0) {
          return { ok: false, status: 'unsaved', code: 'pending_create', message: '连线尚未创建成功', link: linkForOp(op) };
        }
        op.waitsFor = null;
        if (String(op.ref).indexOf('tmp_') === 0) {
          removeOp(op);
          var resNoTarget = { ok: false, status: 'rejected', code: 'not_found', message: '连线不存在' };
          op.stopResult = resNoTarget;
          op.finalResult = resNoTarget;
          deliver(op, resNoTarget);
          emitChange();
          return resNoTarget;
        }
      }
      if (op.retryDelayMs) {
        var delay = op.retryDelayMs;
        op.retryDelayMs = 0;
        await wait(delay);
        if (destroyed || op.sessionId !== sessionId || queue.indexOf(op) < 0) {
          return op.stopResult || { ok: false, status: 'expired', message: '会话已切换' };
        }
        if (op.state !== 'queued') continue;
      }
      if (op.kind !== 'create') {
        var chk = preSendCheck(op);
        if (chk === 'gone') {
          removeOp(op);
          toast('连线已被删除', 'warn', 3600);
          var resGone = {
            ok: false, status: 'rejected', code: 'link_deleted',
            message: '连线已被删除', existingLinkId: op.ref,
          };
          op.stopResult = resGone;
          op.finalResult = resGone;
          deliver(op, resGone);
          emitChange();
          return resGone;
        }
        if (chk === 'conflict') {
          op.state = 'conflict';
          var resConf = {
            ok: false, status: 'conflict', code: 'updated_at_mismatch',
            message: '连线已在其他窗口被修改', existingLinkId: op.ref,
          };
          op.stopResult = resConf;
          toast('连线已在其他窗口被修改', 'warn', 3600);
          deliver(op, resConf);
          emitChange();
          return resConf;
        }
      }
      if (blocked()) {
        op.state = 'paused';
        var resBlocked = {
          ok: false, status: 'blocked', code: 'safe_state',
          message: '安全状态：已停止写入', link: linkForOp(op),
        };
        op.stopResult = resBlocked;
        toast('安全状态：已停止写入', 'warn', 3200);
        deliver(op, resBlocked);
        emitChange();
        return resBlocked;
      }
      if (server.corrupt) {
        op.state = 'paused';
        var resCorrupt = {
          ok: false, status: 'corrupt', code: 'links_corrupt',
          message: '关系文件已损坏，请先隔离并重置', link: linkForOp(op),
        };
        op.stopResult = resCorrupt;
        toast('关系文件已损坏，请先隔离并重置', 'warn', 3200);
        deliver(op, resCorrupt);
        emitChange();
        return resCorrupt;
      }

      op.attempts++;
      op.state = 'inflight';
      emitChange();
      var resp = null;
      var err = null;
      try {
        if (op.kind === 'create') {
          if (typeof d.createLink !== 'function') throw new Error('createLink 未注入');
          resp = await d.createLink(server.paperId, cloneRequest(op.request));
        } else if (op.kind === 'update') {
          if (typeof d.updateLink !== 'function') throw new Error('updateLink 未注入');
          var body = cloneRequest(op.request);
          body.baseUpdatedAt = server.updatedAt;
          resp = await d.updateLink(op.ref, body);
        } else {
          if (typeof d.deleteLink !== 'function') throw new Error('deleteLink 未注入');
          resp = await d.deleteLink(op.ref, { baseUpdatedAt: server.updatedAt });
        }
      } catch (e) {
        err = e;
      }
      if (destroyed || op.sessionId !== sessionId) {
        return { ok: false, status: 'expired', message: '会话已切换' };
      }
      if (queue.indexOf(op) < 0) return op.finalResult || { ok: false, status: 'expired', message: '会话已切换' };
      if (!err) return handle2xx(op, resp);
      var outcome = await handleSendError(op, err);
      if (outcome && outcome.retry) continue;
      if (outcome && Object.prototype.hasOwnProperty.call(outcome, 'result')) return outcome.result;
      return op.stopResult || { ok: false, status: 'unsaved', message: '连线未保存' };
    }
    return op.stopResult || { ok: false, status: 'expired', message: '会话已切换' };
  }

  function pickNextSendable() {
    for (var i = 0; i < queue.length; i++) {
      var op = queue[i];
      if (!op || op.state !== 'queued') continue;
      if (op.waitsFor) {
        var dep = findCreateOpForRef(op.waitsFor);
        /* 它等的 create 还没落定：等着；跳过它看下一笔 */
        if (dep && queue.indexOf(dep) >= 0) continue;
        op.waitsFor = null;
        if (String(op.ref).indexOf('tmp_') === 0) {
          removeOp(op);
          i--;
          var rg = { ok: false, status: 'rejected', code: 'not_found', message: '连线不存在' };
          op.stopResult = rg;
          op.finalResult = rg;
          deliver(op, rg);
          emitChange();
          continue;
        }
      }
      return op;
    }
    return null;
  }

  function resolveBlockedQueuedWaiters() {
    var any = false;
    for (var i = 0; i < queue.length; i++) {
      var op = queue[i];
      if (!op || op.state !== 'queued') continue;
      if (!op.waiters || !op.waiters.length) continue;
      if (!op.waitsFor) continue;
      var dep = findCreateOpForRef(op.waitsFor);
      if (dep && (dep.state === 'queued' || dep.state === 'inflight')) continue;
      deliver(op, {
        ok: false, status: 'unsaved', code: 'pending_create',
        message: '连线尚未创建成功', link: linkForOp(op),
      });
      any = true;
    }
    return any;
  }

  async function pumpLoop() {
    while (!destroyed) {
      var next = pickNextSendable();
      if (!next) {
        resolveBlockedQueuedWaiters();
        return;
      }
      try {
        await runOp(next);
      } catch (e) {
        if (next.state === 'inflight' || next.state === 'queued') {
          next.state = 'uncertain';
          next.stopResult = {
            ok: false, status: 'unsaved', code: 'uncertain',
            message: '关系对账读取失败，连线待对账', link: linkForOp(next),
          };
          deliver(next, next.stopResult);
          emitChange();
        }
      }
      if (destroyed) return;
    }
  }

  function schedulePump() {
    if (destroyed) return;
    if (pumping) { pumpAgain = true; return; }
    pumpAgain = false;
    pumping = Promise.resolve().then(pumpLoop).then(function () {
      pumping = null;
      if (pumpAgain && !destroyed) { pumpAgain = false; schedulePump(); }
    }, function () {
      pumping = null;
      if (pumpAgain && !destroyed) { pumpAgain = false; schedulePump(); }
    });
  }
  function whenIdle() {
    if (pumping) return pumping.then(whenIdle);
    if (pumpAgain && !destroyed) { pumpAgain = false; schedulePump(); return whenIdle(); }
    return Promise.resolve();
  }

  /* ---------- 对外：装载 / 状态 ---------- */
  function load(paperId, data) {
    sessionId++;
    restoreGeneration++;
    restoreInFlight = 0;
    /* 清队列；未完成的 promise 收到 expired */
    var oldQueue = queue.slice();
    queue = [];
    for (var i = 0; i < oldQueue.length; i++) {
      var op = oldQueue[i];
      if (op) {
        var exp = { ok: false, status: 'expired', message: '会话已切换' };
        op.stopResult = exp;
        op.finalResult = exp;
        deliver(op, exp);
      }
    }
    clearUndo();
    var links = data && Array.isArray(data.links) ? data.links : [];
    server = {
      paperId: paperId == null ? null : String(paperId),
      links: links.map(stripped).map(cloneLink),
      updatedAt: data && data.updatedAt !== undefined ? data.updatedAt : null,
      dangling: data && Array.isArray(data.dangling) ? data.dangling.slice() : [],
      corrupt: !!(data && data.corrupt),
    };
    emitChange();
  }

  function getPendingRecovery() {
    return queue.map(serializeOp);
  }

  /* ---------- 对外：新建 / 改 / 删 ---------- */
  function queueAndPump(op) {
    var p = new Promise(function (resolve) { op.waiters.push(resolve); });
    queue.push(op);
    emitChange();
    schedulePump();
    return p;
  }

  function create(input) {
    if (blocked()) return Promise.resolve(blockedResult());
    if (server.corrupt) return Promise.resolve(corruptResult());
    var payload = {
      from: input && input.from, to: input && input.to,
      type: input && input.type, label: input && input.label == null ? '' : String(input.label),
    };
    var dup = findDuplicateLink(buildLocalView().links, payload);
    if (dup) {
      return Promise.resolve({
        ok: false, status: 'duplicate', existingLinkId: dup.id,
        message: '已存在相同的关系连线',
      });
    }
    var tmpRef = makeTempRef();
    var req = { from: payload.from, to: payload.to, type: payload.type, label: payload.label };
    var op = makeOp('create', tmpRef, req, null);
    return queueAndPump(op);
  }

  function update(linkId, patch) {
    if (blocked()) return Promise.resolve(blockedResult());
    if (server.corrupt) return Promise.resolve(corruptResult());
    var id = linkId == null ? '' : String(linkId);
    var localView = buildLocalView();
    var targetLocal = findInLinks(localView.links, id);
    if (!targetLocal) {
      return Promise.resolve({ ok: false, status: 'rejected', code: 'not_found', message: '连线不存在' });
    }
    var clean = {};
    var inp = patch || {};
    if (Object.prototype.hasOwnProperty.call(inp, 'type') && inp.type !== undefined) clean.type = inp.type;
    if (Object.prototype.hasOwnProperty.call(inp, 'label') && inp.label !== undefined)
      clean.label = inp.label == null ? '' : String(inp.label);

    /* 对尚未建成的临时连线：create 还在 queued 就并进它的 request */
    if (String(id).indexOf('tmp_') === 0) {
      var createOp = findCreateOpForRef(id);
      if (createOp) {
        if (createOp.state === 'queued') {
          if (clean.type !== undefined) createOp.request.type = clean.type;
          if (clean.label !== undefined) createOp.request.label = clean.label;
          emitChange();
          schedulePump();
          var pMerge = new Promise(function (resolve) { createOp.waiters.push(resolve); });
          return pMerge;
        }
        var beforeTemp = { type: targetLocal.type, label: targetLocal.label };
        var opU = makeOp('update', id, clean, beforeTemp);
        opU.waitsFor = id;
        opU.link = sanitizeLinkContext(targetLocal);
        return queueAndPump(opU);
      }
    }

    var serverTarget = findInLinks(server.links, id);
    var before = serverTarget
      ? { type: serverTarget.type, label: serverTarget.label }
      : { type: targetLocal.type, label: targetLocal.label };
    var opU2 = makeOp('update', id, clean, before);
    opU2.link = sanitizeLinkContext(targetLocal);
    return queueAndPump(opU2);
  }

  function remove(linkId) {
    if (blocked()) return Promise.resolve(blockedResult());
    if (server.corrupt) return Promise.resolve(corruptResult());
    var id = linkId == null ? '' : String(linkId);
    var localView = buildLocalView();
    var targetLocal = findInLinks(localView.links, id);
    if (!targetLocal) {
      return Promise.resolve({ ok: false, status: 'rejected', code: 'not_found', message: '连线不存在' });
    }
    if (String(id).indexOf('tmp_') === 0) {
      var createOp = findCreateOpForRef(id);
      if (createOp) {
        if (createOp.state === 'queued') {
          /* 对它再删除：create 移出队列（服务端从未有过），本地同步移除 */
          removeOp(createOp);
          var resDel = { ok: true, status: 'saved', deleted: true, link: cloneLink(targetLocal), updatedAt: server.updatedAt };
          var cancelRes = { ok: false, status: 'cancelled', code: 'create_cancelled', message: '连线已取消' };
          createOp.stopResult = cancelRes;
          createOp.finalResult = cancelRes;
          deliver(createOp, cancelRes);
          emitChange();
          return Promise.resolve(resDel);
        }
        var beforeTmp = { type: targetLocal.type, label: targetLocal.label };
        var opD = makeOp('delete', id, null, beforeTmp);
        opD.waitsFor = id;
        opD.link = sanitizeLinkContext(targetLocal);
        return queueAndPump(opD);
      }
    }
    var serverTarget = findInLinks(server.links, id);
    var beforeD = serverTarget
      ? { type: serverTarget.type, label: serverTarget.label }
      : { type: targetLocal.type, label: targetLocal.label };
    var opD2 = makeOp('delete', id, null, beforeD);
    opD2.link = sanitizeLinkContext(targetLocal);
    return queueAndPump(opD2);
  }

  function blockedResult() {
    return { ok: false, status: 'blocked', code: 'safe_state', message: '安全状态：已停止写入' };
  }
  function corruptResult() {
    return { ok: false, status: 'corrupt', code: 'links_corrupt', message: '关系文件已损坏，请先隔离并重置' };
  }

  /* ---------- 对外：恢复快照（同步并入新建，再读一次关系并冲刷） ---------- */
  function restorePending(rawLinks) {
    var parsed;
    if (Array.isArray(rawLinks)) parsed = parseRecoveryLinks({ unsavedLinks: rawLinks });
    else parsed = parseRecoveryLinks(rawLinks);
    var nowOps = [];
    for (var i = 0; i < parsed.creates.length; i++) {
      var c = parsed.creates[i];
      if (!c || !c.request) continue;
      /* 本地/已知服务端视图已有同 (from,to,type)：视为已保存，不重复发 POST */
      if (findDuplicateLink(buildLocalView().links, c.request)) continue;
      var tmpRef = makeTempRef();
      var op = makeOp('create', tmpRef, c.request, null);
      op.attempts = 0;
      op.state = 'queued';
      op.waitsFor = null;
      op.retryDelayMs = 0;
      queue.push(op);
      nowOps.push(op);
    }
    emitChange();
    var manual = parsed.manualLinks || [];
    var gen = sessionId;
    var myRestoreGen = restoreGeneration;
    restoreInFlight++;
    return Promise.resolve().then(function () {
      if (destroyed || gen !== sessionId) return null;
      if (typeof d.fetchLinks === 'function') return performRead({ restoreGen: myRestoreGen });
      return null;
    }).then(function () {
      if (destroyed || gen !== sessionId || myRestoreGen !== restoreGeneration) return null;
      schedulePump();
      return whenIdle();
    }).then(function () {
      if (gen === sessionId) restoreInFlight = Math.max(0, restoreInFlight - 1);
      return { remaining: queue.length, manualLinks: manual };
    }, function () {
      if (gen === sessionId) restoreInFlight = Math.max(0, restoreInFlight - 1);
      return { remaining: queue.length, manualLinks: manual };
    });
  }

  /* ---------- 对外：重试 / 冲刷 ---------- */
  function retryUnsaved() {
    if (destroyed) return Promise.resolve({ remaining: 0, results: [] });
    var sink = [];
    var prevSink = currentSink;
    currentSink = sink;
    function finish() {
      if (currentSink === sink) currentSink = prevSink;
      resolveBlockedQueuedWaiters();
      return { remaining: queue.length, results: sink };
    }
    return whenIdle().then(function () {
      if (destroyed) return null;
      for (var i = 0; i < queue.length; i++) {
        var op = queue[i];
        if (!op || op.state !== 'paused') continue;
        op.state = 'queued';
        op.attempts = 0;
        op.autoRetried = false;
        op.retryDelayMs = 0;
        op.stopResult = null;
      }
      emitChange();
      var hasUncertain = queue.some(function (o) { return o && o.state === 'uncertain'; });
      if (hasUncertain && typeof d.fetchLinks === 'function') return performRead();
      return null;
    }).then(function () {
      if (destroyed) return null;
      schedulePump();
      return whenIdle();
    }).then(function () {
      return finish();
    }, function () {
      return finish();
    });
  }

  function flush() {
    if (destroyed) return Promise.resolve({ remaining: 0, results: [] });
    var sink = [];
    var prevSink = currentSink;
    currentSink = sink;
    function finish() {
      if (currentSink === sink) currentSink = prevSink;
      resolveBlockedQueuedWaiters();
      return { remaining: queue.length, results: sink };
    }
    return whenIdle().then(function () {
      if (destroyed) return null;
      var hasUncertain = queue.some(function (o) { return o && o.state === 'uncertain'; });
      if (hasUncertain && typeof d.fetchLinks === 'function') return performRead();
      return null;
    }).then(function () {
      if (destroyed) return null;
      schedulePump();
      return whenIdle();
    }).then(function () {
      return finish();
    }, function () {
      return finish();
    });
  }

  function refreshLinks() {
    if (destroyed) return Promise.resolve({ ok: false, remaining: queue.length });
    return performRead().then(function (ok) {
      return { ok: ok, remaining: queue.length };
    });
  }

  /* ---------- 对外：撤销删除 ---------- */
  function undoDelete() {
    if (!canUndoDelete()) {
      return Promise.resolve({ ok: false, status: 'expired', message: '撤销窗口已过期' });
    }
    var link = lastDeleted.link;
    clearUndo();
    return create({ from: link.from, to: link.to, type: link.type, label: link.label });
  }

  /* ---------- 对外：冲突决定 ---------- */
  function resolveConflict(id, choice) {
    if (destroyed) return Promise.resolve({ ok: false, status: 'expired', message: '会话已切换' });
    var op = null;
    for (var i = 0; i < queue.length; i++) {
      if (queue[i] && queue[i].uid === id) { op = queue[i]; break; }
    }
    if (!op || op.state !== 'conflict') {
      return Promise.resolve({ ok: false, status: 'rejected', code: 'not_found', message: '冲突项不存在' });
    }
    if (choice === 'server') {
      removeOp(op);
      var resS = { ok: true, status: 'resolved', choice: 'server', link: null };
      op.stopResult = resS;
      op.finalResult = resS;
      deliver(op, resS);
      emitChange();
      return Promise.resolve(resS);
    }
    if (choice === 'mine') {
      var target = findInLinks(server.links, op.ref);
      if (!target) {
        removeOp(op);
        var resG = {
          ok: false, status: 'rejected', code: 'link_deleted',
          message: '连线已被删除', existingLinkId: op.ref,
        };
        op.stopResult = resG;
        op.finalResult = resG;
        deliver(op, resG);
        emitChange();
        return Promise.resolve(resG);
      }
      op.before = { type: target.type, label: target.label };
      if (op.link) {
        op.link.type = target.type;
        op.link.label = target.label;
        op.link.id = target.id;
      }
      op.state = 'queued';
      op.attempts = 0;
      op.autoRetried = false;
      op.retryDelayMs = 0;
      op.stopResult = null;
      var p = new Promise(function (resolve) { op.waiters.push(resolve); });
      emitChange();
      schedulePump();
      return p;
    }
    return Promise.resolve({ ok: false, status: 'rejected', code: 'bad_choice', message: '未知选择' });
  }

  /* ---------- 生命周期 ---------- */
  function destroy() {
    destroyed = true;
    sessionId++;
    restoreGeneration++;
    restoreInFlight = 0;
    clearUndo();
    for (var i = 0; i < queue.length; i++) {
      var op = queue[i];
      if (!op) continue;
      var exp = { ok: false, status: 'expired', message: '会话已切换' };
      op.stopResult = exp;
      deliver(op, exp);
    }
  }
  function cancelRestore() {
    restoreGeneration++;
    restoreInFlight = 0;
  }
  function close() {
    return flush();
  }

  /* 初始化返回对象 */
  return {
    load: load,
    getState: getState,
    getPaperId: function () { return server.paperId; },
    hasPending: function () { return queue.length > 0; },
    getPendingCount: function () { return queue.length; },
    isRestoring: function () { return restoreInFlight > 0; },
    cancelRestore: cancelRestore,
    isBlocked: blocked,
    getPendingRecovery: getPendingRecovery,
    restorePending: restorePending,
    create: create,
    update: update,
    remove: remove,
    canUndoDelete: canUndoDelete,
    undoDelete: undoDelete,
    retryUnsaved: retryUnsaved,
    flush: flush,
    close: close,
    refreshLinks: refreshLinks,
    getConflicts: getConflicts,
    getPaused: getPaused,
    resolveConflict: resolveConflict,
    destroy: destroy,
  };
}
