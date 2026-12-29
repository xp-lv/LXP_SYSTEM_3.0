/**
 * paper-layout-save.js · 文献库布局自动保存控制器（切片 1 S11 / I-06）
 * ------------------------------------------------------------
 * 纯逻辑（不碰 DOM）：防抖、in-flight 合并、写失败重试上限 3（仅网络/5xx）、
 * 409 冲突不自动重试、关闭阅读器时冲刷最后快照、按论文排队避免重开竞态。
 * 测试可直接注入 put / 定时器 / wait 做行为级回归。
 */
export var LAYOUT_MAX_RETRIES = 3;
export var LAYOUT_PUT_TIMEOUT_MS = 5000;

export function isLayoutRetryableError(e) {
  if (!e) return true;
  if (e.status === 409) return false;
  if (!e.status) return true;
  return e.status >= 500;
}
export function layoutRetryDelay(attempt) {
  var n = Math.max(1, Number(attempt) || 1);
  return Math.min(4000, 500 * Math.pow(2, n - 1));
}
function layoutMatchesSnapshot(layout, snapshot) {
  if (!layout || !snapshot || !layout.canvas || !snapshot.canvas) return false;
  function same(a, b) { return typeof a === 'number' && typeof b === 'number' && Number.isFinite(a) && a === b; }
  var lc = layout.canvas, sc = snapshot.canvas;
  if (!same(lc.x, sc.x) || !same(lc.y, sc.y) || !same(lc.zoom, sc.zoom)) return false;
  var ln = layout.notes || {}, sn = snapshot.notes || {};
  var lk = Object.keys(ln).sort(), sk = Object.keys(sn).sort();
  if (lk.length !== sk.length) return false;
  for (var i = 0; i < lk.length; i++) {
    if (lk[i] !== sk[i]) return false;
    var a = ln[lk[i]], b = sn[sk[i]];
    if (!a || !b) return false;
    if (!same(a.x, b.x) || !same(a.y, b.y) || !same(a.w, b.w) || !same(a.h, b.h) ||
        !same(a.z, b.z) || (!!a.open) !== (!!b.open)) return false;
  }
  return true;
}

export function createLayoutSaver(deps) {
  var d = deps || {};
  if (typeof d.put !== 'function') throw new Error('layout saver requires put');
  var put = d.put;
  var setT = typeof d.setTimeout === 'function' ? d.setTimeout
    : function (fn, ms) { return setTimeout(fn, ms); };
  var clearT = typeof d.clearTimeout === 'function' ? d.clearTimeout
    : function (id) { clearTimeout(id); };
  var wait = typeof d.wait === 'function' ? d.wait
    : function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };
  var fetchLayout = typeof d.fetchLayout === 'function' ? d.fetchLayout
    : (typeof d.get === 'function' ? d.get : null);
  var maxRetries = d.maxRetries == null ? LAYOUT_MAX_RETRIES : d.maxRetries;
  var isBlocked = typeof d.isBlocked === 'function' ? d.isBlocked : null;
  var states = new WeakMap();
  var inFlight = Object.create(null);   /* paperId -> { ctx, promise } */

  function stateOf(ctx) {
    var st = states.get(ctx);
    if (!st) {
      st = { timer: null, retryTimer: null, retryCount: 0, dirty: false, conflict: null, closed: false };
      states.set(ctx, st);
    }
    return st;
  }
  function blocked(ctx) {
    if (!isBlocked) return false;
    try { return !!isBlocked(ctx); } catch (e) { return false; }
  }
  function active(ctx) {
    var st = stateOf(ctx);
    if (st.closed) return false;
    return typeof ctx.isActive === 'function' ? !!ctx.isActive() : true;
  }
  function onState(text, cls, ctx) {
    if (typeof d.onState === 'function') d.onState(text, cls || '', ctx || null);
  }
  function onToast(text, kind, ms, ctx) {
    if (typeof d.onToast === 'function') d.onToast(text, kind || 'warn', ms == null ? 3200 : ms, ctx || null);
  }
  function runAttempt(ctx, snapshot, baseUpdatedAt) {
    var payload = {
      canvas: snapshot.canvas,
      notes: snapshot.notes,
      baseUpdatedAt: baseUpdatedAt,
    };
    return Promise.resolve().then(function () {
      return put(ctx.paperId, payload);
    }).catch(function (e) {
      /* 超时是「服务端到底写没写」的歧义态：直接带旧 base 重试会把服务端自己刚写的结果
         当成 409 冲突（关闭冲刷时甚至误报「未覆盖」）。先读一次服务端布局再决定：
         版本没变 → 原样重试；内容就是本次快照 → 视为成功；内容不同 → 409 冲突。 */
      if (!e || !e.timeout || typeof fetchLayout !== 'function') throw e;
      return Promise.resolve().then(function () {
        return fetchLayout(ctx.paperId);
      }).then(function (resp) {
        var server = resp && resp.layout ? resp.layout : resp;
        if (!server || typeof server.updatedAt !== 'string') throw e;
        if (server.updatedAt === baseUpdatedAt) throw e;
        if (layoutMatchesSnapshot(server, snapshot)) return { layout: server };
        var conflict = new Error('conflict');
        conflict.status = 409;
        conflict.code = 'updated_at_mismatch';
        conflict.serverVersion = { updatedAt: server.updatedAt };
        throw conflict;
      }, function () { throw e; });
    }).then(function (resp) {
      if (!resp || !resp.layout || typeof resp.layout.updatedAt !== 'string')
        throw new Error('布局响应不完整');
      ctx.layoutRef.updatedAt = resp.layout.updatedAt;
      if (resp.layout.canvas) ctx.layoutRef.canvas = resp.layout.canvas;
      return resp.layout;
    });
  }
  function armNormalRetry(ctx, forceOverwrite, delay) {
    var st = stateOf(ctx);
    if (st.retryTimer) clearT(st.retryTimer);
    st.retryTimer = setT(function () {
      st.retryTimer = null;
      if (!active(ctx)) return;
      if (inFlight[ctx.paperId]) {
        armNormalRetry(ctx, forceOverwrite, 500);
        return;
      }
      var base = st.conflict && forceOverwrite ? st.conflict.updatedAt : ctx.layoutRef.updatedAt;
      var snapshot = ctx.snapshot();
      st.dirty = false;
      startNormalAttempt(ctx, snapshot, base, forceOverwrite);
    }, Math.max(0, delay || 0));
  }
  function notifyError(ctx, e) {
    if (typeof d.onError === 'function') {
      try { d.onError(ctx, e); } catch (_) {}
    }
  }
  function normalError(ctx, e, forceOverwrite) {
    var st = stateOf(ctx);
    if (!active(ctx)) return;
    if (blocked(ctx)) {
      st.dirty = true;
      onState('安全状态：已停止写入', 'warn', ctx);
      notifyError(ctx, e);
      return;
    }
    if (e && e.status === 409) {
      if (st.retryTimer) { clearT(st.retryTimer); st.retryTimer = null; }
      if (st.timer) { clearT(st.timer); st.timer = null; }
      st.conflict = e.serverVersion || { updatedAt: null };
      st.dirty = true;
      onState('布局冲突', 'warn', ctx);
      onToast('布局已被其他窗口修改：本地布局保留，点「保存布局」可覆盖', 'warn', 3200, ctx);
      notifyError(ctx, e);
      return;
    }
    if (isLayoutRetryableError(e) && st.retryCount < maxRetries) {
      st.retryCount++;
      st.dirty = true;
      onState('保存失败，重试中…', 'warn', ctx);
      armNormalRetry(ctx, forceOverwrite, layoutRetryDelay(st.retryCount));
      notifyError(ctx, e);
      return;
    }
    st.dirty = true;
    onState('保存失败', 'warn', ctx);
    onToast('布局保存失败：' + ((e && e.message) || '未知错误'), 'warn', 3200, ctx);
    notifyError(ctx, e);
  }
  function startNormalAttempt(ctx, snapshot, baseUpdatedAt, forceOverwrite) {
    var st = stateOf(ctx);
    var handle = { ctx: ctx, paperId: ctx.paperId, session: ctx.session, promise: null };
    inFlight[ctx.paperId] = handle;
    var p = runAttempt(ctx, snapshot, baseUpdatedAt).then(function (layout) {
      if (inFlight[ctx.paperId] === handle) delete inFlight[ctx.paperId];
      st.retryCount = 0;
      st.conflict = null;
      if (active(ctx)) {
        onState('布局已保存', '', ctx);
        if (st.dirty) schedule(ctx, 0);
      }
      if (typeof d.onSaved === 'function') {
        try { d.onSaved(ctx, snapshot); } catch (e) {}
      }
      return layout;
    }, function (e) {
      if (inFlight[ctx.paperId] === handle) delete inFlight[ctx.paperId];
      normalError(ctx, e, forceOverwrite);
      return null;
    });
    handle.promise = p;
    return p;
  }
  function schedule(ctx, delay) {
    var st = stateOf(ctx);
    if (st.closed) return;
    st.dirty = true;
    if (blocked(ctx)) { onState('安全状态：已停止写入', 'warn', ctx); return; }
    /* 409 冲突后不再自动重试（也不拿旧 base 反复撞 409）：保留本地布局等用户手动覆盖/重载。 */
    if (st.conflict) return;
    if (st.retryTimer) { clearT(st.retryTimer); st.retryTimer = null; }
    st.retryCount = 0;
    if (st.timer) clearT(st.timer);
    st.timer = setT(function () {
      st.timer = null;
      saveNow(ctx, false);
    }, delay == null ? 500 : Math.max(0, delay));
  }
  function saveNow(ctx, forceOverwrite) {
    var st = stateOf(ctx);
    if (st.closed) return Promise.resolve(null);
    if (blocked(ctx)) {
      st.dirty = true;
      onState('安全状态：已停止写入', 'warn', ctx);
      return Promise.resolve(null);
    }
    if (st.timer) { clearT(st.timer); st.timer = null; }
    if (st.retryTimer) { clearT(st.retryTimer); st.retryTimer = null; }
    if (st.conflict && !forceOverwrite) { st.dirty = true; return Promise.resolve(null); }
    var cur = inFlight[ctx.paperId];
    if (cur) {
      st.dirty = true;
      if (cur.ctx === ctx) return cur.promise;
      return cur.promise.then(function () {
        if (stateOf(ctx).closed) return null;
        return saveNow(ctx, forceOverwrite);
      });
    }
    var base = st.conflict && forceOverwrite ? st.conflict.updatedAt : ctx.layoutRef.updatedAt;
    var snapshot = ctx.snapshot();
    st.dirty = false;
    return startNormalAttempt(ctx, snapshot, base, forceOverwrite);
  }
  function resetForManual(ctx) {
    var st = stateOf(ctx);
    if (st.timer) { clearT(st.timer); st.timer = null; }
    if (st.retryTimer) { clearT(st.retryTimer); st.retryTimer = null; }
    st.retryCount = 0;
    st.dirty = true;
  }
  function getConflict(ctx) { return stateOf(ctx).conflict; }
  function flushAttempt(ctx, snapshot, attempt, handle) {
    var st = stateOf(ctx);
    return runAttempt(ctx, snapshot, ctx.layoutRef.updatedAt).then(function (layout) {
      if (inFlight[ctx.paperId] === handle) delete inFlight[ctx.paperId];
      st.retryCount = 0;
      if (typeof d.onSaved === 'function') {
        try { d.onSaved(ctx, snapshot); } catch (e) {}
      }
      return layout;
    }, function (e) {
      if (blocked(ctx)) {
        if (inFlight[ctx.paperId] === handle) delete inFlight[ctx.paperId];
        return null;
      }
      if (e && e.status === 409) {
        if (inFlight[ctx.paperId] === handle) delete inFlight[ctx.paperId];
        onToast('布局已被其他窗口修改：关闭时未覆盖服务端版本', 'warn', 3200, ctx);
        return null;
      }
      if (isLayoutRetryableError(e) && attempt < maxRetries) {
        return wait(layoutRetryDelay(attempt + 1)).then(function () {
          return flushAttempt(ctx, snapshot, attempt + 1, handle);
        });
      }
      if (inFlight[ctx.paperId] === handle) delete inFlight[ctx.paperId];
      onToast('布局保存失败（关闭时自动保存）：' + ((e && e.message) || '未知错误'), 'warn', 3200, ctx);
      return null;
    });
  }
  function close(ctx, snapshot) {
    var st = stateOf(ctx);
    if (st.closed) return Promise.resolve(null);
    var hadTimer = !!st.timer;
    if (st.timer) { clearT(st.timer); st.timer = null; }
    if (st.retryTimer) { clearT(st.retryTimer); st.retryTimer = null; }
    var cur = inFlight[ctx.paperId];
    var hadInFlight = !!(cur && cur.ctx === ctx);
    st.closed = true;
    if (blocked(ctx)) { st.dirty = true; return Promise.resolve(null); }
    if (!snapshot && (st.dirty || hadTimer || hadInFlight)) snapshot = ctx.snapshot();
    if (st.conflict || !snapshot) return Promise.resolve(null);
    var handle = { ctx: ctx, paperId: ctx.paperId, session: ctx.session, promise: null };
    var waitOld = cur && cur !== handle ? cur.promise.catch(function () {}) : Promise.resolve();
    inFlight[ctx.paperId] = handle;
    st.retryCount = 0;
    handle.promise = waitOld.then(function () {
      return flushAttempt(ctx, snapshot, 0, handle);
    });
    return handle.promise;
  }
  function waitForPaper(paperId) {
    var cur = inFlight[paperId];
    return cur ? cur.promise.catch(function () {}) : Promise.resolve();
  }
  /* 关闭阅读器前暂停自动保存/重试定时器：等连线冲刷完成后再由 close 发布局（切片 2 顺序保证） */
  function pause(ctx) {
    var st = stateOf(ctx);
    if (st.timer) { clearT(st.timer); st.timer = null; }
    if (st.retryTimer) { clearT(st.retryTimer); st.retryTimer = null; }
  }
  return {
    schedule: schedule,
    saveNow: saveNow,
    resetForManual: resetForManual,
    getConflict: getConflict,
    close: close,
    pause: pause,
    waitForPaper: waitForPaper,
  };
}
