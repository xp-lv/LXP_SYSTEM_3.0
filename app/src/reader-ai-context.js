/**
 * reader-ai-context.js · 切片 6 阅读器侧选区快照构造与上下文上报器（纯逻辑，无 DOM 顶层副作用）
 * ------------------------------------------------------------
 * 全内存状态，不持久化；唯一的非 GET HTTP 请求都集中在本模块的 postJson，
 * 目标固定为同源 `/api/paper-library/context/*` 内存槽（不改论文/笔记/布局/关系真源）。
 * 提问走单请求携带冻结快照，避免与选区上报竞态。
 */
function codePoints(s) {
  return Array.from(String(s == null ? '' : s));
}

export function buildSnapshotFromSelection(input) {
  var i = (input && typeof input === 'object') ? input : {};
  var srcQuote = i.quoteFull != null
    ? String(i.quoteFull)
    : (i.selectedText != null ? String(i.selectedText) : '');
  var anchorQuote = codePoints(srcQuote).slice(0, 1000).join('');
  var full = i.selectedText != null ? String(i.selectedText) : srcQuote;
  var fullCode = codePoints(full);
  var selText = fullCode.length > 8000 ? fullCode.slice(0, 8000).join('') : full;
  var truncated = fullCode.length > 8000 || i.truncated === true;
  var rects = [];
  if (Array.isArray(i.rangeOrRects)) {
    rects = i.rangeOrRects.map(function (r) { return Array.isArray(r) ? r.slice() : r; });
  } else if (i.rangeOrRects && Array.isArray(i.rangeOrRects.rects)) {
    rects = i.rangeOrRects.rects.map(function (r) { return Array.isArray(r) ? r.slice() : r; });
  }
  var before = codePoints(i.contextBefore == null ? '' : i.contextBefore).slice(-1000).join('');
  var after = codePoints(i.contextAfter == null ? '' : i.contextAfter).slice(0, 1000).join('');
  var pageNum = Number(i.page);
  var out = {
    paperId: i.paperId,
    anchor: {
      page: pageNum,
      rects: rects,
      quote: anchorQuote,
    },
    quote: anchorQuote,
    selectedText: selText,
    contextBefore: before,
    contextAfter: after,
    currentPage: pageNum || 1,
    truncated: truncated,
  };
  if (i.pageLabel != null && i.pageLabel !== '') {
    out.anchor.pageLabel = String(i.pageLabel);
  }
  if (i.pdfId !== undefined) {
    out.pdfId = i.pdfId == null ? null : String(i.pdfId);
  }
  if (i.section != null && i.section !== '') {
    out.section = codePoints(i.section).slice(0, 200).join('');
  }
  return out;
}

export function createSelectionReporter(opts) {
  var o = (opts && typeof opts === 'object') ? opts : {};
  var apiBase = (typeof o.apiBase === 'string' && o.apiBase)
    ? o.apiBase.replace(/\/+$/, '') : '/api/paper-library';
  var fetchImpl = (typeof o.fetchImpl === 'function')
    ? o.fetchImpl
    : (typeof fetch === 'function' ? function (url, init) { return fetch(url, init); } : null);
  var paperId = o.paperId;
  var getPdfId = typeof o.getPdfId === 'function' ? o.getPdfId : function () { return null; };
  var headersFn = typeof o.headersFn === 'function' ? o.headersFn : function () { return {}; };
  var now = typeof o.now === 'function' ? o.now : function () { return Date.now(); };
  var setT = typeof o.setTimeoutImpl === 'function'
    ? o.setTimeoutImpl : function (fn, ms) { return setTimeout(fn, ms); };
  var clearT = typeof o.clearTimeoutImpl === 'function'
    ? o.clearTimeoutImpl : function (id) { clearTimeout(id); };
  var rawThrottle = Number(o.throttlePageMs);
  var throttlePageMs = (isFinite(rawThrottle) && rawThrottle >= 0) ? rawThrottle : 1000;

  var lastSnapshotKey = null;
  var lastUploadedAt = 0;
  var inflightEntry = null;
  var queuedEntry = null;
  var currentDraftSnapshot = null;
  var lastError = null;
  var questionState = 'idle';
  var lastSubmittedAt = 0;
  var questionResetTimer = null;
  var lastPagePostAt = null;
  var pendingPage = null;
  var pageTimer = null;
  var lastPagePostError = null;
  var disposed = false;

  function postJson(path, payload) {
    return Promise.resolve().then(function () {
      if (typeof fetchImpl !== 'function') throw new Error('fetch unavailable');
      var headers = Object.assign({ 'Content-Type': 'application/json' }, headersFn() || {});
      return fetchImpl(apiBase + path, {
        method: 'POST',
        headers: headers,
        credentials: 'same-origin',
        cache: 'no-store',
        body: JSON.stringify(payload),
      });
    }).then(function (res) {
      if (!res) throw new Error('无响应');
      var parse = (typeof res.json === 'function') ? res.json() : Promise.resolve(null);
      return Promise.resolve(parse).catch(function () { return null; }).then(function (data) {
        if (!res.ok) {
          var msg = (data && (data.message || data.error || data.code)) || ('HTTP ' + res.status);
          var e = new Error(String(msg));
          e.status = res.status;
          e.code = data && (data.code || data.error);
          throw e;
        }
        return data;
      });
    });
  }

  function keyOf(snap) {
    return JSON.stringify([
      snap && snap.paperId,
      snap && snap.pdfId,
      snap && snap.anchor && snap.anchor.page,
      snap && snap.anchor && snap.anchor.rects,
      snap && snap.anchor && snap.anchor.quote,
    ]);
  }

  function startEntry(entry) {
    var key = keyOf(entry.snap);
    entry.promise = postJson('/context/selection', entry.snap).then(function () {
      lastSnapshotKey = key;
      lastUploadedAt = now();
      lastError = null;
      return true;
    }, function (e) {
      lastError = (e && e.message) || 'upload_failed';
      lastSnapshotKey = null;
      return false;
    }).then(function (ok) {
      entry.waiters.forEach(function (r) { try { r(ok); } catch (_) {} });
      return ok;
    });
    entry.promise.then(function () {
      if (inflightEntry === entry) inflightEntry = null;
      var next = queuedEntry;
      queuedEntry = null;
      if (next && !disposed) {
        inflightEntry = next;
        startEntry(next);
      }
    }, function () {
      if (inflightEntry === entry) inflightEntry = null;
      var next = queuedEntry;
      queuedEntry = null;
      if (next && !disposed) {
        inflightEntry = next;
        startEntry(next);
      }
    });
    return entry.promise;
  }

  function reportSelection(snap) {
    if (disposed || !snap || typeof snap !== 'object') return Promise.resolve(false);
    var resolvedPdfId = snap.pdfId != null
      ? snap.pdfId
      : (typeof getPdfId === 'function' ? getPdfId() : null);
    var snapshot = Object.assign({}, snap, {
      paperId: snap.paperId || paperId,
      pdfId: resolvedPdfId,
    });
    var key = keyOf(snapshot);
    if (key === lastSnapshotKey && lastError == null && !queuedEntry && !inflightEntry) {
      return Promise.resolve(true);
    }
    currentDraftSnapshot = snapshot;
    if (inflightEntry) {
      if (!queuedEntry) queuedEntry = { snap: snapshot, promise: null, waiters: [] };
      else queuedEntry.snap = snapshot;
      return new Promise(function (resolve) {
        queuedEntry.waiters.push(resolve);
      });
    }
    var entry = { snap: snapshot, promise: null, waiters: [] };
    inflightEntry = entry;
    return startEntry(entry);
  }

  function postPage(num) {
    lastPagePostAt = now();
    postJson('/context/page', { paperId: paperId, currentPage: num }).catch(function (e) {
      lastPagePostError = (e && e.message) || 'page_failed';
    });
  }

  function reportPage(page) {
    if (disposed) return;
    var num = Math.floor(Number(page) || 0);
    if (num < 1) return;
    var t = now();
    if (lastPagePostAt == null || t - lastPagePostAt >= throttlePageMs) {
      postPage(num);
      return;
    }
    pendingPage = num;
    if (pageTimer == null) {
      var delay = Math.max(0, throttlePageMs - (t - lastPagePostAt));
      pageTimer = setT(function () {
        pageTimer = null;
        var p = pendingPage;
        pendingPage = null;
        if (p != null && !disposed) postPage(p);
      }, delay);
    }
  }

  function submitQuestion(questionText, snap) {
    if (disposed) return Promise.resolve({ ok: false, error: 'disposed' });
    if (questionState === 'sending') return Promise.resolve({ ok: false, error: 'sending' });
    var snapshot = snap || currentDraftSnapshot;
    if (!snapshot) return Promise.resolve({ ok: false, error: 'no_snapshot' });
    var q = questionText == null ? '' : String(questionText).trim();
    if (codePoints(q).length > 500) {
      lastError = '问题过长（≤500 字符）';
      return Promise.resolve({ ok: false, error: lastError });
    }
    var question = q === '' ? null : q;
    questionState = 'sending';
    return postJson('/context/questions', { question: question, snapshot: snapshot }).then(function (body) {
      if (disposed) return { ok: false, error: 'disposed' };
      var questionId = (body && body.question && body.question.questionId) ||
        (body && body.questionId) || null;
      questionState = 'sent';
      lastSubmittedAt = now();
      lastError = null;
      currentDraftSnapshot = snapshot;
      if (questionResetTimer != null) {
        try { clearT(questionResetTimer); } catch (_) {}
        questionResetTimer = null;
      }
      questionResetTimer = setT(function () {
        questionResetTimer = null;
        if (!disposed && questionState === 'sent') questionState = 'idle';
      }, 5000);
      return { ok: true, questionId: questionId };
    }, function (e) {
      questionState = 'error';
      lastError = (e && e.message) || 'question_failed';
      return { ok: false, error: lastError };
    });
  }

  function getState() {
    return {
      lastError: lastError,
      questionState: questionState,
      lastSubmittedAt: lastSubmittedAt,
      lastPagePostError: lastPagePostError,
      inflightSelection: !!inflightEntry,
      pendingPage: pendingPage,
    };
  }

  function dispose() {
    disposed = true;
    if (pageTimer != null) {
      try { clearT(pageTimer); } catch (_) {}
      pageTimer = null;
    }
    if (questionResetTimer != null) {
      try { clearT(questionResetTimer); } catch (_) {}
      questionResetTimer = null;
    }
    var dropped = queuedEntry;
    queuedEntry = null;
    if (dropped && Array.isArray(dropped.waiters)) {
      dropped.waiters.forEach(function (r) { try { r(false); } catch (_) {} });
    }
    pendingPage = null;
  }

  return {
    reportSelection: reportSelection,
    reportPage: reportPage,
    submitQuestion: submitQuestion,
    getState: getState,
    dispose: dispose,
  };
}
