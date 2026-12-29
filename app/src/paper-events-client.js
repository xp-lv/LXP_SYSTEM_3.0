/**
 * paper-events-client.js · 切片 6 论文库 SSE 订阅器（阅读器与画布共用）
 * ------------------------------------------------------------
 * - 只在调用方显式注入 EventSourceImpl（或调用方从浏览器 window 取到实现传入）时建立 SSE；
 *   未注入时直接走轮询兜底（不在模块内读全局实现，避免 Node 测试误连真实网络）。
 * - 收到本 paperId 的 change 帧后按 mergeMs（默认 150ms）合并成一次 onChange 回调；
 *   回调里只带事件信封与 id，不包含正文；收到 resync / 重连 onopen 触发 onResync 全量对齐。
 * - 连续 errorCountThreshold 次 onerror 且距上次成功事件超过 errorThresholdMs 时启动轮询兜底，
 *   任意成功 change/resync/onopen 都会清错误计时并停止轮询。
 * - 全内存状态，close() 清理全部监听与定时器，幂等。
 */
export function createPaperEventsClient(opts) {
  var o = (opts && typeof opts === 'object') ? opts : {};
  var paperId = o.paperId;
  var url = (typeof o.url === 'string' && o.url) ? o.url : '/api/paper-library/events';
  var onChange = typeof o.onChange === 'function' ? o.onChange : null;
  var onResync = typeof o.onResync === 'function' ? o.onResync : null;
  var rawMerge = Number(o.mergeMs);
  var mergeMs = (isFinite(rawMerge) && rawMerge >= 0) ? rawMerge : 150;
  var rawPoll = Number(o.pollMs);
  var pollMs = (isFinite(rawPoll) && rawPoll > 0) ? rawPoll : 15000;
  var rawErrorMs = Number(o.errorThresholdMs);
  var errorThresholdMs = (isFinite(rawErrorMs) && rawErrorMs > 0) ? rawErrorMs : 45000;
  var rawErrorCount = Number(o.errorCountThreshold);
  var errorCountThreshold = (isFinite(rawErrorCount) && rawErrorCount >= 1)
    ? Math.floor(rawErrorCount) : 3;
  var setT = typeof o.setTimeoutImpl === 'function'
    ? o.setTimeoutImpl : function (fn, ms) { return setTimeout(fn, ms); };
  var clearT = typeof o.clearTimeoutImpl === 'function'
    ? o.clearTimeoutImpl : function (id) { clearTimeout(id); };
  var setInt = typeof o.setIntervalImpl === 'function'
    ? o.setIntervalImpl : function (fn, ms) { return setInterval(fn, ms); };
  var clearInt = typeof o.clearIntervalImpl === 'function'
    ? o.clearIntervalImpl : function (id) { clearInterval(id); };
  var docRef = o.documentRef !== undefined
    ? o.documentRef : (typeof document !== 'undefined' ? document : null);
  var ES = typeof o.EventSourceImpl === 'function' ? o.EventSourceImpl : null;
  var now = typeof o.now === 'function' ? o.now : function () { return Date.now(); };

  var mode = 'sse';
  var lastSeq = null;
  var mergeTimer = null;
  var pollTimer = null;
  var errorTimer = null;
  var pendingEvents = [];
  var lastEventAt = null;
  var startedAt = now();
  var errorCount = 0;
  var openedOnce = false;
  var inflight = false;
  var es = null;
  var closed = false;

  function clearErrorTimer() {
    if (errorTimer != null) {
      try { clearT(errorTimer); } catch (_) {}
      errorTimer = null;
    }
  }
  function stopPoll() {
    if (pollTimer != null) {
      try { clearInt(pollTimer); } catch (_) {}
      pollTimer = null;
    }
    if (!closed) mode = 'sse';
  }
  function invoke(payload) {
    var r = null;
    try { r = onChange ? onChange(payload) : null; } catch (_) { r = null; }
    if (r && typeof r.then === 'function') {
      inflight = true;
      Promise.resolve(r).catch(function () {}).then(function () { inflight = false; });
    }
  }
  function tick() {
    if (closed) return;
    if (docRef && docRef.visibilityState === 'hidden') return;
    invoke({ type: 'poll', paperId: paperId, events: [], seq: lastSeq });
  }
  function startPoll() {
    if (closed || pollTimer != null) return;
    mode = 'poll';
    pollTimer = setInt(tick, pollMs);
  }
  function flush() {
    mergeTimer = null;
    if (closed || pendingEvents.length === 0) return;
    var events = pendingEvents.splice(0);
    var last = events[events.length - 1];
    invoke({
      type: last.type,
      paperId: paperId,
      noteId: last.noteId || null,
      actor: last.actor,
      seq: last.seq,
      events: events,
    });
  }

  if (ES) {
    try {
      es = new ES(url);
    } catch (_) {
      es = null;
      startPoll();
    }
  } else {
    startPoll();
  }

  if (es) {
    es.onopen = function () {
      if (closed) return;
      errorCount = 0;
      clearErrorTimer();
      lastEventAt = now();
      stopPoll();
      if (openedOnce) {
        try { if (onResync) onResync({ reason: 'reconnect' }); } catch (_) {}
      } else {
        openedOnce = true;
      }
    };
    if (typeof es.addEventListener === 'function') {
      es.addEventListener('change', function (ev) {
        if (closed) return;
        var data = null;
        try { data = JSON.parse(ev && ev.data); } catch (_) { return; }
        if (!data || data.paperId !== paperId) return;
        if (typeof data.seq === 'number' && (lastSeq == null || data.seq > lastSeq)) lastSeq = data.seq;
        lastEventAt = now();
        errorCount = 0;
        clearErrorTimer();
        stopPoll();
        pendingEvents.push(data);
        if (mergeTimer == null) mergeTimer = setT(flush, mergeMs);
      });
      es.addEventListener('resync', function (ev) {
        if (closed) return;
        lastEventAt = now();
        errorCount = 0;
        clearErrorTimer();
        stopPoll();
        pendingEvents.length = 0;
        try { if (onResync) onResync({ reason: 'buffer_overflow', raw: ev && ev.data }); } catch (_) {}
      });
    }
    es.onerror = function () {
      if (closed) return;
      errorCount++;
      if (errorCount < errorCountThreshold) return;
      var elapsed = function () {
        return now() - (lastEventAt != null ? lastEventAt : startedAt);
      };
      if (elapsed() >= errorThresholdMs) {
        startPoll();
      } else if (errorTimer == null) {
        errorTimer = setT(function () {
          errorTimer = null;
          if (closed || errorCount < errorCountThreshold) return;
          if (elapsed() >= errorThresholdMs) startPoll();
        }, Math.max(0, errorThresholdMs - elapsed()));
      }
    };
  }

  function _flushForTest() {
    if (mergeTimer != null) {
      try { clearT(mergeTimer); } catch (_) {}
      mergeTimer = null;
    }
    flush();
  }
  function getState() {
    return {
      mode: mode,
      lastSeq: lastSeq,
      pendingCount: pendingEvents.length,
      inflight: inflight,
      polling: !!pollTimer,
      errorCount: errorCount,
    };
  }
  function close() {
    if (closed) return;
    closed = true;
    mode = 'closed';
    if (mergeTimer != null) { try { clearT(mergeTimer); } catch (_) {} mergeTimer = null; }
    if (pollTimer != null) { try { clearInt(pollTimer); } catch (_) {} pollTimer = null; }
    if (errorTimer != null) { try { clearT(errorTimer); } catch (_) {} errorTimer = null; }
    if (es) {
      try { if (typeof es.close === 'function') es.close(); } catch (_) {}
      es = null;
    }
    pendingEvents.length = 0;
    inflight = false;
  }
  return {
    _flushForTest: _flushForTest,
    getState: getState,
    close: close,
  };
}
