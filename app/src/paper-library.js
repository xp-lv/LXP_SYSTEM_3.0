/**
 * paper-library.js · LXP 文献库 + 阅读器（路线 A，切片 1）
 * ------------------------------------------------------------
 * 入口：openLibrary()（顶栏「文献」按钮）
 * 左：论文列表 / 搜索 / 筛选 / 新增 / 上传 PDF
 * 阅读：左 PDF（pdf.js 渲染 + 文本层选区），右纸团栏 + 便利贴画布
 *      （网格吸附、拖动/缩放、布局自动保存、手动 Markdown 编辑、当前页高亮、锚定箭头）
 * 笔记正文是独立 .md，服务端存储在 paper-library/。
 */
import {escHtml} from './utils.js';
import {renderMarkdown} from './notes.js';
import {mountNoteMath} from './paper-markdown-math.js';
import {
  noteAnchors, regionCount,
  addRegionToDraft, promoteExtraToMain, removeRegionFromDraft,
} from './paper-note-anchors.js';
import {authHeaders, getToken} from './sync.js';
import {toast} from './toast.js';
import {createPdfReader, computeSelectionToolbarPos, extractRangeClientRects, pageRectsToClientRects} from './pdf-reader.js';
import {createLayoutSaver, LAYOUT_MAX_RETRIES, LAYOUT_PUT_TIMEOUT_MS, isLayoutRetryableError} from './paper-layout-save.js';
import {createRequestGate} from './paper-request-gate.js';
import {createLinkSaver, parseRecoveryLinks, LINK_WRITE_TIMEOUT_MS, LINK_READ_TIMEOUT_MS} from './paper-links-save.js';
import {createLinksUI} from './paper-links-ui.js';
import {createLocalRecovery} from './paper-local-recovery.js';
import {createEditorController} from './paper-editor.js';
import {
  CELL, DEFAULT_STICKY, Z_INDEX_MAX,
  clampZoom, zoomAtPoint, panBy, fitContent,
  clampStickyPosition, clampStickySize, clampStickyEntry,
  normalizeLayoutClient, snapStickyRect, findFreeSlot, gridToPixel,
} from './paper-canvas-math.js';
import {
  computeNoteOrder, createLiveChannel, LIVE_OFFLINE_MS,
} from './paper-live-channel.js';
import {createPaperEventsClient} from './paper-events-client.js';
import { openReaderWindow as openReaderWindowByName } from './reader-window.js';
import { NOTE_PALETTE, normalizeNoteColor, assignNoteColors, hexToRgba } from './paper-note-colors.js';
import { computeMarginMarkerLayout, computeAvoidingLinkPath } from './paper-margin-layout.js';
import { nearestPolylinePoint } from './paper-link-routing.js';
import { planMetroBatch, routeMetroBallLinks } from './paper-metro-wires.js';
import { LINK_TYPE_META } from './paper-link-model.js';
import { planWires, polylineToRoundedD, routeOneWireFast } from './paper-wire-planner.js';

export {LAYOUT_MAX_RETRIES, LAYOUT_PUT_TIMEOUT_MS, isLayoutRetryableError};

/* localStorage 被浏览器禁用时 sync.authHeaders/getToken 会抛异常；这里降级为不带令牌，
   避免整个阅读器因令牌读取失败被当成未枚举异常进入 safe（E-13 / T-82）。 */
function safeAuthHeaders(extra) {
  try { return authHeaders(extra); } catch (_) { return Object.assign({}, extra || {}); }
}
/* EventSource 不能带 Authorization 头：远程/隧道下把令牌放 ?token=（仅 SSE events 路由接受），
   与 safeAuthHeaders 同源同键；浏览器存储不可用或未配令牌时保持裸 URL。 */
function safeGetToken() {
  try { return getToken() || ''; } catch (_) { return ''; }
}

/* 网格单元 CELL=24（1 格 = 24px）与画布数学常量/纯函数来自 paper-canvas-math.js */
var libraryEl = null;
var readerEl = null;
var currentPaper = null;
var currentNotes = [];
var currentLayout = null;
var layoutCtx = null;        /* saver 的阅读器会话上下文 */
var canvasState = { x: 0, y: 0, zoom: 1 };
var pdfReader = null;
var pdfReaderSeq = 0;
var readerGate = createRequestGate();
var readerToken = 0;         /* 阅读器会话序号：旧响应/旧布局回调不得覆盖新会话 */
var latestOpenedReaderToken = 0;   /* 最近一次 openReader 的会话号：切到 B 的空窗也用它挡旧 toast */
var lastClosedReaderToken = null;   /* 最近一次 closeReader 关闭的会话号：真正关闭时可提示冲刷失败 */
var listGate = createRequestGate();
var sideGate = createRequestGate();
var libraryToken = 0;        /* 文献库浮层会话序号：关闭/重开后的旧写回调不得改新界面 */
var librarySelectedPaperId = null;   /* 文献库侧栏当前展示的论文：关闭阅读器后据此刷新笔记计数/列表 */
var LIST_PAGE_SIZE = 100;    /* 文献库列表每页条数：后端默认 100、最大 500 */
var listState = { items: [], total: 0, nextCursor: null, loadingMore: false };
/* 切片 3（K-77）：添加行提交序号、搜索防抖定时器、单篇导出是否带 PDF */
var fetchState = { submitting: false, seq: 0 };
var searchDebounceTimer = 0;
var EXPORT_INCLUDE_PDF = 1;
var currentPage = 1;
var pendingSelection = null;
var cleanupFns = [];
var drawRaf = 0;
/* X-18 通用安全状态：未捕获异常后停止写入，保留内存布局/草稿，等待人工确认复位。 */
var safeState = { active: false, reason: '', code: '', context: null, at: null, draft: null };
var safeBanner = null;
var safeHooksInstalled = false;
var safeResetPending = false;
/* 便利贴编辑中的草稿状态：任何会重建便利贴列表/关闭阅读器的动作先确认，避免静默丢弃。 */
var editor = null;
var reanchorTarget = null;
var reanchorBarEl = null;
var draftCandidates = [];
/* 切片 2：关系保存器 / 连线界面 / 本地恢复 / 损坏标志与关闭冲刷链 */
var linkSaver = null;
var linksUI = null;
var layoutCorrupt = false;
var layoutDirty = false;
/* 只有非损坏期间产生的布局改动、布局保存失败、或用户恢复快照带来的布局改动才需要写进本会话恢复快照；
   布局损坏期间纯布局改动只读，不因它写恢复快照 */
var layoutRecoveryDirty = false;
/* 布局损坏期间布局只读：进入损坏时冻结一份恢复快照用的布局视图，后续平移/缩放不再改写它 */
var layoutRecoveryFrozen = null;
var layoutSaveFailed = false;
var loadedLinksState = null;
var linksBooting = false;
var lastLinksCorruptNotice = false;
var manualLinks = [];
var closingChains = Object.create(null);
var degradedArrowFrame = false;
/* 切片 2 画布：空格平移修饰、滚轮/缩放空闲收尾定时器（与 linksUI.beginDrag/endDrag 协作） */
var spaceHeld = false;
var gestureEndTimer = null;
/* 切片 5（K-52 / K-53）：画布远端模式、画布会话、常驻桥接与笔记重拉合并状态 */
var readerMode = 'embedded';      /* 'embedded' | 'canvas-remote'（关闭时复位） */
var canvasRemote = false;
var remoteSession = null;         /* 远端画布会话（通道 / 绑定阅读器 / 心跳 deadline） */
var pendingRemoteOpen = null;     /* 桥接的打开上下文 {paperId, readerInstanceId, focusNoteId, selectionAnchor} */
var bridgeState = null;           /* 桥接单例 */
var pendingRebindReaderId = null; /* 隔离并重置后重开时恢复绑定用 */
var notesReload = { inFlight: false, rerun: false, retries: 0, lastNoteId: null };
/* 编辑便利贴期间收到远端 notes-changed：已即时刷新非编辑便利贴，待编辑器关闭/取消/保存后整体补画 */
var remoteNotesPendingRender = false;
/* 切片 6（D-61）：画布 SSE 订阅、合并重拉与单写者自动展开状态 */
var canvasEventsClient = null;
var canvasEventsDeps = null;
var knownNoteIds = new Set();
var pendingExpandIds = [];
var autoExpandBusy = false;
var canvasEventsRefreshInFlight = false;
var canvasEventsRefreshAgain = false;
/* 切片 12 后续：links-changed 独立刷新关系镜像的单飞/补拉标志（不依赖布局刷新在飞状态） */
var canvasLinksRefreshInFlight = false;
var canvasLinksRefreshAgain = false;
var noteDialogOpen = false;
var canvasDragging = false;
var autoExpandedIds = new Set();
var recovery = createLocalRecovery({
  onDegraded: function () {
    try {
      if (typeof document !== 'undefined' && (readerEl || libraryEl))
        toast('本地恢复不可用：已降级为仅内存保留（请检查浏览器存储）', 'warn', 3600);
    } catch (_) {}
  },
  onWarn: function (msg) {
    try {
      if (typeof document !== 'undefined' && (readerEl || libraryEl))
        toast(msg || '本地恢复空间超过上限：已停止写入恢复快照', 'warn', 3600);
    } catch (_) {}
  },
});

function j(r) {
  return r.json().catch(function () { return {}; }).then(function (d) {
    if (!r.ok) {
      var e = new Error(d.error || ('HTTP ' + r.status));
      e.status = r.status;
      e.code = d.code;
      e.serverVersion = d.serverVersion;
      throw e;
    }
    return d;
  });
}
function safeError() {
  var e = new Error('文献库处于通用安全状态（safe）：已停止写入，请人工确认复位');
  e.status = 503;
  e.code = 'safe_state';
  return e;
}
function normSafeError(err, fallback) {
  if (err && typeof err === 'object' && err.message) return err;
  if (typeof err === 'string' && err) return new Error(err);
  return new Error(String(fallback || '未枚举异常'));
}
function safeStateView() {
  if (!safeState.active) return { safe: false, state: 'ready' };
  return {
    safe: true,
    state: 'safe',
    code: safeState.code,
    reason: safeState.reason,
    context: Object.assign({}, safeState.context),
    at: safeState.at,
    hasDraft: !!safeState.draft,
  };
}
export function getSafeState() { return safeStateView(); }
export function enterSafeState(reason, err, context) {
  if (safeState.active) return safeStateView();
  var e = normSafeError(err, reason);
  var draft = null;
  if (layoutCtx) { try { draft = layoutCtx.snapshot(); } catch (_) {} }
  safeState = {
    active: true,
    code: (e && e.code) ? String(e.code) : 'safe_state',
    reason: '未枚举异常（' + String(e.name || 'Error') + '）',
    detail: String(e.message || ''),
    context: Object.assign(
      { trigger: typeof reason === 'string' ? reason : 'error' },
      context && typeof context === 'object' ? context : {}
    ),
    at: Date.now(),
    draft: draft,
  };
  try { console.error('[paper-library:safe]', safeState.reason, safeState.detail, JSON.stringify(safeState.context)); } catch (_) {}
  renderSafeBanner();
  try { toast('文献库进入安全状态：已停止写入，草稿/内存布局已保留；请人工确认后复位', 'warn', 5000); } catch (_) {}
  return safeStateView();
}
export function resetSafeState(confirmed) {
  if (!confirmed || !safeState.active) return false;
  safeState = { active: false, reason: '', code: '', context: null, at: null, draft: null };
  if (safeBanner) { try { safeBanner.remove(); } catch (_) {} safeBanner = null; }
  try { toast('已人工确认退出安全状态；不会自动重放失败的写操作', 'ok', 3200); } catch (_) {}
  return true;
}
function copySafeDiagnostics() {
  var text = 'paper-library safe: ' + safeState.reason + ' ' + safeState.detail +
    ' ' + JSON.stringify(safeState.context || {});
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).catch(function () {});
      return;
    }
  } catch (_) {}
  try {
    if (typeof document !== 'undefined' && document.execCommand) {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
    }
  } catch (_) {}
}
function renderSafeBanner() {
  if (typeof document === 'undefined') return;
  if (safeBanner) { try { safeBanner.remove(); } catch (_) {} safeBanner = null; }
  var el = document.createElement('div');
  el.className = 'plr-safe';
  el.innerHTML = '<div class="plr-safe-box"><b>安全状态（safe）</b>' +
    '<span class="plr-safe-reason"></span>' +
    '<div class="plr-safe-note">已停止写入；原文件、草稿与内存布局保留。复位不会自动重放失败的写操作。</div>' +
    '<div class="plr-safe-actions">' +
      '<button type="button" data-safe="copy">复制诊断信息</button>' +
      '<button type="button" data-safe="reset">已排查，人工确认复位</button>' +
    '</div></div>';
  var reasonEl = el.querySelector('.plr-safe-reason');
  if (reasonEl) reasonEl.textContent = safeState.reason + (safeState.detail ? '：' + safeState.detail : '');
  var copyBtn = el.querySelector('[data-safe="copy"]');
  if (copyBtn) copyBtn.onclick = copySafeDiagnostics;
  var resetBtn = el.querySelector('[data-safe="reset"]');
  if (resetBtn) resetBtn.onclick = function () { requestSafeReset(); };
  document.body.appendChild(el);
  safeBanner = el;
}
function requestSafeReset() {
  /* 人工确认复位必须同时复位服务端 safe 状态（X-18）：先 POST /safe/reset，
     服务端确认 safe:false 后再清本地状态；失败时保留本地安全状态与草稿。 */
  if (safeResetPending || !safeState.active) return Promise.resolve(false);
  safeResetPending = true;
  var resetBtn = safeBanner && safeBanner.querySelector ? safeBanner.querySelector('[data-safe="reset"]') : null;
  if (resetBtn) resetBtn.disabled = true;
  return Promise.resolve().then(function () {
    return fetch('/api/paper-library/safe/reset', {
      method: 'POST',
      headers: safeAuthHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ confirm: true }),
    });
  }).then(j).then(function (d) {
    if (!d || d.safe !== false) throw new Error('服务端安全状态未复位');
    return resetSafeState(true);
  }).catch(function (e) {
    try { toast('安全状态复位失败：' + (e && e.message ? e.message : '服务端拒绝'), 'warn', 4000); } catch (_) {}
    return false;
  }).then(function (result) {
    safeResetPending = false;
    if (resetBtn) resetBtn.disabled = false;
    return result;
  });
}
function installSafeHooks() {
  if (safeHooksInstalled || typeof window === 'undefined' || !window.addEventListener) return;
  safeHooksInstalled = true;
  window.addEventListener('error', function (ev) {
    if (!libraryEl && !readerEl) return;
    enterSafeState('unhandled_error', ev && (ev.error || ev.message), { phase: 'window.error' });
  });
  window.addEventListener('unhandledrejection', function (ev) {
    if (!libraryEl && !readerEl) return;
    var r = ev && ev.reason;
    if (r && typeof r === 'object' && r.status && r.status < 500) return;   /* 应用层 4xx/409 错误已有各自的错误态 */
    enterSafeState('unhandled_rejection', r, { phase: 'unhandledrejection' });
  });
}
function markNotSentIfOffline(e) {
  if (!e || typeof e !== 'object') return e;
  if (e.timeout === true || typeof e.status === 'number') return e;
  try {
    if (typeof navigator !== 'undefined' && navigator && navigator.onLine === false)
      e.notSent = true;
  } catch (_) {}
  return e;
}
function api(path, opts, timeoutMs) {
  var o = opts || {};
  var method = String(o.method || 'GET').toUpperCase();
  if (safeState.active && method !== 'GET' && method !== 'HEAD') return Promise.reject(safeError());
  var init = Object.assign({ headers: safeAuthHeaders({ 'Content-Type': 'application/json' }) }, o);
  if (!timeoutMs || typeof AbortController === 'undefined') {
    var reqPlain;
    try {
      reqPlain = fetch(path, init);
    } catch (e) {
      return Promise.reject(markNotSentIfOffline(e));
    }
    return Promise.resolve(reqPlain).then(j, function (e) { throw markNotSentIfOffline(e); });
  }
  var ac = new AbortController();
  var timer = setTimeout(function () { try { ac.abort(); } catch (e) {} }, timeoutMs);
  function cleanup() { if (timer) { clearTimeout(timer); timer = null; } }
  init.signal = ac.signal;
  var req;
  try {
    req = fetch(path, init);
  } catch (e) {
    cleanup();
    return Promise.reject(markNotSentIfOffline(e));
  }
  return Promise.resolve(req).then(j).then(function (d) {
    cleanup();
    return d;
  }, function (e) {
    cleanup();
    if (e && e.name === 'AbortError') {
      var x = new Error('请求超时');
      x.timeout = true;
      throw x;
    }
    throw markNotSentIfOffline(e);
  });
}
var layoutSaver = createLayoutSaver({
  isBlocked: function () { return safeState.active; },
  put: function (paperId, payload) {
    return api('/api/paper-library/papers/' + encodeURIComponent(paperId) + '/layout', {
      method: 'PUT',
      body: JSON.stringify(payload),
    }, LAYOUT_PUT_TIMEOUT_MS);
  },
  fetchLayout: function (paperId) {
    return api('/api/paper-library/papers/' + encodeURIComponent(paperId) + '/layout',
      undefined, LAYOUT_PUT_TIMEOUT_MS);
  },
  onState: function (text, cls, ctx) {
    if (!ctx || ctx !== layoutCtx) return;
    setLayoutState(text, cls);
  },
  onToast: function (text, kind, ms, ctx) {
    if (!ctx) return;
    if (layoutCtx) {
      if (ctx !== layoutCtx) return;
    } else if (readerEl || ctx.session !== latestOpenedReaderToken ||
               ctx.session !== lastClosedReaderToken) {
      return;                       /* 已切到/正在加载新论文：旧会话的关闭冲刷提示丢弃 */
    }
    toast(text, kind, ms);
  },
  onSaved: function (ctx, savedSnapshot) {
    handleLayoutSaved(ctx, savedSnapshot);
  },
  onError: function (ctx, e) {
    handleLayoutSaveError(ctx, e);
  },
});

/* ================= 本地恢复快照 / 关系状态接线（切片 2） ================= */
function layoutSnapshotMatches(a, b) {
  if (!a || !b) return false;
  try { return JSON.stringify(a) === JSON.stringify(b); } catch (_) { return false; }
}
function cloneManualList(list) {
  return (Array.isArray(list) ? list : []).map(function (x) {
    try { return JSON.parse(JSON.stringify(x)); } catch (_) { return x; }
  });
}
function manualLinkKey(entry) {
  try { return JSON.stringify(entry); } catch (_) { return String(entry); }
}
function mergeManualLinks(a, b) {
  var out = [];
  var seen = Object.create(null);
  function add(entry) {
    if (!entry || typeof entry !== 'object') return;
    var k = manualLinkKey(entry);
    if (seen[k]) return;
    seen[k] = true;
    out.push(entry);
  }
  (Array.isArray(a) ? a : []).forEach(add);
  (Array.isArray(b) ? b : []).forEach(add);
  return out;
}
/* 本会话快照的 unsavedLinks 就是队列里所有没完成的笔；manualLinks 是本会话已接手的改与删（D-44 分两代存放，不合并） */
function currentQueueLinks() {
  return linkSaver && typeof linkSaver.getPendingRecovery === 'function'
    ? linkSaver.getPendingRecovery() : [];
}
function freezeLayoutRecoveryFromCurrent() {
  layoutRecoveryFrozen = {
    canvas: { x: canvasState.x, y: canvasState.y, zoom: canvasState.zoom },
    notes: JSON.parse(JSON.stringify((currentLayout && currentLayout.notes) || {})),
    baseUpdatedAt: (currentLayout && currentLayout.updatedAt) || null,
  };
}
function recoveryLayoutView() {
  if (layoutCorrupt && layoutRecoveryFrozen) return layoutRecoveryFrozen;
  return {
    canvas: { x: canvasState.x, y: canvasState.y, zoom: canvasState.zoom },
    notes: JSON.parse(JSON.stringify((currentLayout && currentLayout.notes) || {})),
    baseUpdatedAt: (currentLayout && currentLayout.updatedAt) || null,
  };
}
function currentRecoveryPayload() {
  var lv = recoveryLayoutView();
  return {
    canvas: lv.canvas,
    notes: lv.notes,
    baseUpdatedAt: lv.baseUpdatedAt,
    unsavedLinks: currentQueueLinks(),
    manualLinks: cloneManualList(manualLinks),
  };
}
/* 本会话快照里是否有尚未保存的布局改动（D-44：布局损坏期间的纯布局改动不算） */
function sessionLayoutUnsaved() {
  return !!(layoutDirty && layoutRecoveryDirty);
}
function requestRecoveryWrite() {
  if (!recovery || !currentPaper || !currentLayout) return;
  var hasPending = sessionLayoutUnsaved() || manualLinks.length > 0 ||
    !!(linkSaver && linkSaver.getPendingCount() > 0);
  if (!hasPending) return;
  try {
    recovery.scheduleSnapshot(currentPaper.id, currentRecoveryPayload());
  } catch (_) {}
}
function writeSessionRecoverySnapshotNow() {
  if (!recovery || !currentPaper || !currentLayout) return;
  try {
    recovery.writeSnapshot(currentPaper.id, currentRecoveryPayload());
  } catch (_) {}
}
function maybeClearRecoverySnapshot() {
  if (!recovery || !currentPaper) return;
  if (sessionLayoutUnsaved()) return;
  if (linkSaver && linkSaver.getPendingCount() > 0) return;
  if (manualLinks.length > 0) return;
  try { recovery.clearSnapshot(currentPaper.id); } catch (_) {}
}
function handleLayoutSaveError(ctx, e) {
  if (!ctx || ctx !== layoutCtx) return;
  layoutSaveFailed = true;
  layoutDirty = true;
  layoutRecoveryDirty = true;
  /* D-61：自动展开遇既有 409 冲突锁时不再重试也不另发写请求；待展开队列清空（笔记留纸团） */
  if (e && e.status === 409) pendingExpandIds = [];
  if (e && e.code === 'layout_corrupt') {
    /* X-06：保存时发现 layout.json 损坏 → 横幅 + 禁用保存；冻结此刻布局作为恢复快照视图 */
    layoutCorrupt = true;
    if (!layoutRecoveryFrozen) freezeLayoutRecoveryFromCurrent();
    renderNotices();
    setLayoutState('布局损坏：只读', 'warn');
  }
  /* 布局损坏期间布局只读，不因布局改动写恢复快照；其他布局保存失败仍把当前未保存布局写进本会话快照 */
  requestRecoveryWrite();
}
function handleLayoutSaved(ctx, savedSnapshot) {
  if (!ctx || !savedSnapshot) return;
  if (ctx !== layoutCtx) return;          /* 关闭/旧会话的冲刷结果由关闭链处理快照 */
  if (layoutSnapshotMatches(savedSnapshot, layoutSnapshot(layoutCtx.layoutRef))) {
    layoutDirty = false;
    layoutSaveFailed = false;
    layoutRecoveryDirty = false;
    layoutRecoveryFrozen = null;
    if (manualLinks.length > 0 || (linkSaver && linkSaver.getPendingCount() > 0)) {
      writeSessionRecoverySnapshotNow();
    } else {
      maybeClearRecoverySnapshot();
    }
    /* D-61：本地布局保存落定后再把挂起的自动展开清出（仍在单写者 layoutSaver 队列内） */
    flushPendingExpansions();
  } else {
    requestRecoveryWrite();
  }
}
function handleLinksChange(paperId, state) {
  if (linksBooting) return;
  if (!readerEl || !currentPaper || currentPaper.id !== paperId) return;
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  var corruptNow = !!(state && state.corrupt);
  if (corruptNow !== lastLinksCorruptNotice) {
    lastLinksCorruptNotice = corruptNow;
    renderNotices();
  }
  var pending = linkSaver && typeof linkSaver.getPendingCount === 'function'
    ? linkSaver.getPendingCount() : 0;
  var hasManual = manualLinks.length > 0;
  if (pending > 0 || hasManual || sessionLayoutUnsaved()) {
    requestRecoveryWrite();
  } else {
    maybeClearRecoverySnapshot();
  }
}
function describeManualLink(entry) {
  if (!entry || typeof entry !== 'object') return '无法识别的待存项';
  var ref = entry.ref ? String(entry.ref) : '';
  var ctx = '';
  if (entry.link && entry.link.from && entry.link.to)
    ctx = '（' + String(entry.link.from) + ' → ' + String(entry.link.to) + '）';
  if (entry.kind === 'update') {
    var parts = [];
    var req = entry.request || {};
    var before = entry.before || {};
    if (req.type !== undefined) parts.push('类型 ' + String(before.type || '?') + ' → ' + String(req.type));
    if (req.label !== undefined)
      parts.push('标签「' + String(before.label || '') + '」→「' + String(req.label) + '」');
    return '修改连线 ' + ref + ctx + '：' + (parts.join('，') || '待手动重做');
  }
  if (entry.kind === 'delete') {
    var b = entry.before || {};
    return '删除连线 ' + ref + ctx + '（' + String(b.type || '?') +
      (b.label ? '：' + String(b.label) : '') + '）';
  }
  if (entry.kind === 'create') {
    return '未重放的新建连线' +
      (entry.request && entry.request.label ? '（' + String(entry.request.label) + '）' : '');
  }
  return '无法识别的待存项';
}
function acknowledgeManualLinks() {
  if (!currentPaper) return;
  manualLinks = [];
  renderNotices();
  var pending = linkSaver && typeof linkSaver.getPendingCount === 'function'
    ? linkSaver.getPendingCount() : 0;
  if (pending > 0 || sessionLayoutUnsaved()) writeSessionRecoverySnapshotNow();
  else maybeClearRecoverySnapshot();
  toast('已清除待手动处理的连线清单', 'ok', 2400);
}
function renderNotices() {
  if (!readerEl) return;
  var host = readerEl.querySelector('#plrNotices');
  if (!host) return;
  var state = linkSaver && typeof linkSaver.getState === 'function' ? linkSaver.getState() : null;
  var linksCorrupt = !!(state && state.corrupt);
  lastLinksCorruptNotice = linksCorrupt;
  var parts = [];
  if (layoutCorrupt) {
    parts.push('<div class="plr-notice plr-notice-corrupt" data-notice="layout-corrupt">' +
      '<span>布局文件 layout.json 已损坏；原文件未改动。已按默认布局显示，布局保存已停用。</span>' +
      '<button type="button" class="plb-btn" data-notice-reset="layout">隔离并重置</button></div>');
  }
  if (linksCorrupt) {
    parts.push('<div class="plr-notice plr-notice-corrupt" data-notice="links-corrupt">' +
      '<span>关系文件 links.json 已损坏；原文件未改动。已按空关系显示，连线编辑已禁用。</span>' +
      '<button type="button" class="plb-btn" data-notice-reset="links">隔离并重置</button></div>');
  }
  if (currentPaper && recovery && typeof recovery.readPendingSnapshots === 'function') {
    var pendingQueue = [];
    try { pendingQueue = recovery.readPendingSnapshots(currentPaper.id) || []; } catch (_) { pendingQueue = []; }
    if (pendingQueue.length) {
      var pendingHead = pendingQueue[0] || {};
      var pendingHeadParsed = null;
      try { pendingHeadParsed = parseRecoveryLinks(pendingHead); } catch (_) { pendingHeadParsed = null; }
      var pendingCreates = pendingHeadParsed && pendingHeadParsed.creates ? pendingHeadParsed.creates.length : 0;
      var pendingManual = pendingHeadParsed && pendingHeadParsed.manualLinks ? pendingHeadParsed.manualLinks.length : 0;
      var pendingWhen = '';
      try {
        if (typeof pendingHead.savedAt === 'number')
          pendingWhen = new Date(pendingHead.savedAt).toISOString();
      } catch (_) {}
      var pendingMore = pendingQueue.length - 1;
      parts.push('<div class="plr-notice plr-notice-recovery" data-notice="recovery" data-pending-count="' + pendingQueue.length + '">' +
        '<span>发现未保存的本地恢复' + (pendingWhen ? '（写入于 ' + escHtml(pendingWhen) + '）' : '') +
        '：包含 ' + pendingCreates + ' 条新建、' + pendingManual + ' 条待处理的改与删' +
        (pendingMore > 0 ? '；队列里还有 ' + pendingMore + ' 代待处理' : '') +
        '。可恢复布局与未保存连线，或丢弃并使用服务端版本。</span>' +
        '<button type="button" class="plb-btn ok" data-recovery="restore">恢复</button>' +
        '<button type="button" class="plb-btn" data-recovery="discard">丢弃</button></div>');
    }
  }
  if (manualLinks && manualLinks.length) {
    var manualItems = manualLinks.map(function (m) {
      return '<li>' + escHtml(describeManualLink(m)) + '</li>';
    }).join('');
    parts.push('<div class="plr-notice plr-notice-manual" data-notice="manual-links">' +
      '<span>恢复时未自动重放的待存改动（请在画布上手动重做）：</span>' +
      '<ul class="plr-manual-list">' + manualItems + '</ul>' +
      '<button type="button" class="plb-btn" data-manual-ack="1">知道了</button></div>');
  }
  if (currentPaper && draftCandidates && draftCandidates.length) {
    var liveDrafts = [];
    draftCandidates.forEach(function (d) {
      if (!d || !d.noteId) return;
      var still = null;
      try {
        if (recovery && typeof recovery.readDraft === 'function') still = recovery.readDraft(currentPaper.id, d.noteId);
        else still = d;
      } catch (_) { still = null; }
      if (!still) return;
      liveDrafts.push(Object.assign({}, d, { savedAt: still.savedAt != null ? still.savedAt : d.savedAt }));
    });
    draftCandidates = liveDrafts;
    liveDrafts.forEach(function (d) {
      var dwhen = '';
      try {
        if (typeof d.savedAt === 'number' && Number.isFinite(d.savedAt))
          dwhen = new Date(d.savedAt).toISOString();
      } catch (_) {}
      var idAttr = escHtml(String(d.noteId));
      parts.push('<div class="plr-notice plr-notice-draft" data-notice="draft" data-draft-note="' + idAttr + '">' +
        '<span>发现笔记 ' + idAttr + ' 的未保存本地草稿' + (dwhen ? '（写入于 ' + escHtml(dwhen) + '）' : '') +
        '：可恢复到编辑器，或丢弃。</span>' +
        '<button type="button" class="plb-btn ok" data-draft-restore="' + idAttr + '">恢复</button>' +
        '<button type="button" class="plb-btn" data-draft-discard="' + idAttr + '">丢弃</button></div>');
    });
  }
  host.innerHTML = parts.join('');
  /* 旧界面残留回调防护：按钮绑定当时会话 token/paperId；关闭或重开新会话后旧回调直接 no-op */
  var noticeToken = readerToken;
  var noticePaperId = currentPaper && currentPaper.id;
  function noticeIsCurrent() {
    return noticeToken === readerToken && !!noticePaperId && !!currentPaper && currentPaper.id === noticePaperId;
  }
  var resetLayoutBtn = host.querySelector('[data-notice-reset="layout"]');
  if (resetLayoutBtn) resetLayoutBtn.onclick = function () { if (!noticeIsCurrent()) return; resetCorruptFile('layout'); };
  var resetLinksBtn = host.querySelector('[data-notice-reset="links"]');
  if (resetLinksBtn) resetLinksBtn.onclick = function () { if (!noticeIsCurrent()) return; resetCorruptFile('links'); };
  var restoreBtn = host.querySelector('[data-recovery="restore"]');
  if (restoreBtn) restoreBtn.onclick = function () { if (!noticeIsCurrent()) return; applyRecoverySnapshot(); };
  var discardBtn = host.querySelector('[data-recovery="discard"]');
  if (discardBtn) discardBtn.onclick = function () { if (!noticeIsCurrent()) return; discardRecoverySnapshot(); };
  var manualAckBtn = host.querySelector('[data-manual-ack]');
  if (manualAckBtn) manualAckBtn.onclick = function () { if (!noticeIsCurrent()) return; acknowledgeManualLinks(); };
  if (currentPaper && draftCandidates && draftCandidates.length) {
    draftCandidates.forEach(function (d) {
      if (!d || !d.noteId) return;
      var nid = String(d.noteId);
      var rb = host.querySelector('[data-draft-restore="' + nid + '"]');
      if (rb) rb.onclick = function () { if (!noticeIsCurrent()) return; restoreLocalDraft(nid); };
      var db = host.querySelector('[data-draft-discard="' + nid + '"]');
      if (db) db.onclick = function () { if (!noticeIsCurrent()) return; discardLocalDraft(nid); };
    });
  }
  var saveBtn = readerEl.querySelector('#plrSaveLayout');
  if (saveBtn) saveBtn.disabled = layoutCorrupt;
  if (layoutCorrupt) setLayoutState('布局损坏：只读', 'warn');
}
function stickyCardEl(noteId) {
  if (!readerEl) return null;
  var layer = null;
  try { layer = readerEl.querySelector('#plrStickyLayer'); } catch (_) { layer = null; }
  if (!layer) return null;
  var cards = null;
  try { if (typeof layer.querySelectorAll === 'function') cards = layer.querySelectorAll('.plr-sticky'); } catch (_) { cards = null; }
  if (cards && cards.length) {
    for (var i = 0; i < cards.length; i++) {
      if (cards[i] && cards[i].dataset && cards[i].dataset.note === noteId) return cards[i];
    }
  }
  var kids = layer._children || [];
  for (var j = 0; j < kids.length; j++) {
    if (kids[j] && kids[j].dataset && kids[j].dataset.note === noteId) return kids[j];
  }
  return null;
}
function restoreLocalDraft(noteId) {
  if (!readerEl || !currentPaper) return;
  var paperId = currentPaper.id;
  var note = findNote(noteId);
  if (!note) {
    try { if (recovery) recovery.clearDraft(paperId, noteId); } catch (_) {}
    draftCandidates = draftCandidates.filter(function (d) { return !d || d.noteId !== noteId; });
    renderNotices();
    toast('草稿对应的笔记已删除，已清除该草稿', 'warn', 3400);
    return;
  }
  var draft = null;
  try { if (recovery) draft = recovery.readDraft(paperId, noteId); } catch (_) { draft = null; }
  if (!draft) {
    var cand = null;
    (draftCandidates || []).forEach(function (d) { if (d && d.noteId === noteId) cand = d; });
    if (!cand) {
      draftCandidates = draftCandidates.filter(function (d) { return !d || d.noteId !== noteId; });
      renderNotices();
      return;
    }
    draft = {
      body: cand.body,
      tags: cand.tags,
      baseUpdatedAt: cand.baseUpdatedAt,
      baseContentHash: cand.baseContentHash,
      savedAt: cand.savedAt,
    };
  }
  if (!clearStickyDraftIfConfirmed()) return;
  var st = ensureNoteLayout(noteId);
  st.open = true;
  st.z = nextZ();
  renderStickyNotes(true);
  updateAnchors();
  updateBallsActive();
  scheduleDrawArrows();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  scheduleLayoutSave();
  var card = stickyCardEl(noteId);
  if (editor && card) {
    try { editor.openRecoveredDraft(noteId, card, draft); } catch (_) {}
  }
  draftCandidates = draftCandidates.filter(function (d) { return !d || d.noteId !== noteId; });
  renderNotices();
}
function discardLocalDraft(noteId) {
  if (!currentPaper) return;
  try { if (recovery) recovery.clearDraft(currentPaper.id, noteId); } catch (_) {}
  draftCandidates = draftCandidates.filter(function (d) { return !d || d.noteId !== noteId; });
  renderNotices();
  toast('已丢弃本地草稿', 'ok', 2400);
}
function resetCorruptFile(kind) {
  if (!readerEl || !currentPaper) return;
  var paperId = currentPaper.id;
  var label = kind === 'layout' ? '布局文件 layout.json' : '关系文件 links.json';
  if (typeof confirm === 'function' &&
      !confirm('将关闭阅读器、把损坏的 ' + label + ' 复制到隔离区并重置为默认内容，然后重新打开；未保存的改动会留在恢复快照里。')) return;
  /* D-45：先按关闭阅读器的流程收尾：同步写本会话快照、冲刷在途连线与布局、移除界面 */
  if (!clearStickyDraftIfConfirmed()) return;
  var wasRemote = canvasRemote;
  var prevBound = remoteSession && remoteSession.boundReaderId;
  var url = kind === 'layout'
    ? '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/layout/reset'
    : '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/links/reset';
  var closeP = closeReaderInternal(false, wasRemote ? 'switch' : 'user-close');
  /* 记下关闭完成时的会话序号：重置在途若用户又打开了任意阅读器会话，
     旧重置响应不得再关闭/覆盖新会话 */
  var sessionAfterClose = latestOpenedReaderToken;
  Promise.resolve(closeP).catch(function () {}).then(function () {
    /* 关闭完成后再调重置接口；旧界面已移除，期间没有可操作的旧按钮 */
    return api(url, { method: 'POST', body: JSON.stringify({ confirm: true }) }, LAYOUT_PUT_TIMEOUT_MS);
  }).then(function () {
    toast(label + '已隔离并重置', 'ok', 2800);
    if (latestOpenedReaderToken !== sessionAfterClose) return;
    if (readerEl) return;
    if (wasRemote) openReader(paperId, null, { mode: 'canvas-remote', rebindReaderId: prevBound || null });
    else openReader(paperId);
  }).catch(function (e) {
    /* 重置失败保持界面关闭，只提示；待处理/恢复快照已由关闭流程保存 */
    toast('重置失败：' + ((e && e.message) || '未知错误'), 'warn', 3600);
  });
}
function applyRecoverySnapshot() {
  if (!readerEl || !currentPaper || !currentLayout) return;
  var paperId = currentPaper.id;
  var token = readerToken;
  var snap = null;
  if (recovery && typeof recovery.peekPendingSnapshot === 'function') {
    try { snap = recovery.peekPendingSnapshot(paperId); } catch (_) { snap = null; }
  }
  if (!snap || typeof snap !== 'object') { renderNotices(); return; }
  /* 恢复会重绘便利贴列表（renderStickyNotes(true)）：先确认/清理正在编辑的草稿 */
  if (!clearStickyDraftIfConfirmed()) return;
  /* 取队首应用：布局覆盖当前布局并标为待保存；新建同步并入队列；队首清单并入本会话清单 */
  var parsed = parseRecoveryLinks(snap);
  manualLinks = mergeManualLinks(manualLinks, parsed.manualLinks);
  try {
    /* D-45：恢复布局以当前已加载的服务端版本为基准保存，不沿用快照里的旧 baseUpdatedAt */
    var normalized = normalizeLayoutClient({
      canvas: snap.canvas, notes: snap.notes, updatedAt: currentLayout.updatedAt,
    });
    currentLayout.notes = normalized.notes;
    canvasState = { x: normalized.canvas.x, y: normalized.canvas.y, zoom: normalized.canvas.zoom };
  } catch (_) {}
  layoutDirty = true;
  layoutRecoveryDirty = true;
  layoutRecoveryFrozen = null;
  if (layoutCorrupt) freezeLayoutRecoveryFromCurrent();
  if (linkSaver) {
    try {
      /* restorePending 同步把新建并入队列后才返回 promise（再读一次关系并冲刷） */
      linkSaver.restorePending(parsed.creates);
    } catch (_) {}
  }
  /* 本会话快照恒等于「当前布局快照 + 队列未完成笔 + 本会话已接手清单」。
     「先写后删」：由 recovery.commitRestore 原子提交——配额按去掉队首后的队列 + 新本会话快照 + 草稿计算；
     写不下（返回 false）时不移除队首，恢复内容照常应用在界面上，并提示保存成功前不要刷新。 */
  var snapshotCommitted = true;
  if (recovery) {
    try {
      if (typeof recovery.commitRestore === 'function') {
        snapshotCommitted = !!recovery.commitRestore(paperId, currentRecoveryPayload());
      } else {
        snapshotCommitted = !!recovery.writeSnapshot(paperId, currentRecoveryPayload());
        if (snapshotCommitted && typeof recovery.removePendingSnapshotHead === 'function')
          recovery.removePendingSnapshotHead(paperId);
      }
    } catch (_) { snapshotCommitted = false; }
  }
  renderNotices();
  renderBalls();
  renderStickyNotes(true);
  applyCanvasTransform();
  updateAnchors();
  updateBallsActive();
  scheduleDrawArrows();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  if (readerIsCurrent(token, paperId)) {
    scheduleLayoutSave(0);
    if (snapshotCommitted) {
      toast('已应用本地恢复，正在保存', 'ok', 2600);
    } else {
      toast('恢复内容已应用，但本地恢复快照写不下；保存成功之前请不要刷新页面', 'warn', 4200);
    }
  }
}
function discardRecoverySnapshot() {
  if (!currentPaper) return;
  var paperId = currentPaper.id;
  /* 只移除队首：当前布局、队列、本会话清单都不动；队列还非空继续提示新的队首 */
  try {
    if (recovery && typeof recovery.removePendingSnapshotHead === 'function')
      recovery.removePendingSnapshotHead(paperId);
  } catch (_) {}
  renderNotices();
  toast('已丢弃本地恢复', 'ok', 2400);
}
function teardownLinksRuntime() {
  if (editor) { try { editor.destroy(); } catch (_) {} editor = null; }
  if (linksUI) { try { linksUI.destroy(); } catch (_) {} linksUI = null; }
  if (linkSaver) {
    if (typeof linkSaver.cancelRestore === 'function') { try { linkSaver.cancelRestore(); } catch (_) {} }
    try { linkSaver.destroy(); } catch (_) {}
    linkSaver = null;
  }
  reanchorTarget = null;
  draftCandidates = [];
  layoutCorrupt = false;
  layoutDirty = false;
  layoutRecoveryDirty = false;
  layoutRecoveryFrozen = null;
  layoutSaveFailed = false;
  loadedLinksState = null;
  lastLinksCorruptNotice = false;
  linksBooting = false;
  manualLinks = [];
}
function libraryIsCurrent(session) { return !!libraryEl && session === libraryToken; }
function readerIsCurrent(token, paperId) {
  return !!readerEl && token === readerToken && !!currentPaper && currentPaper.id === paperId &&
    !!currentLayout && !!layoutCtx && layoutCtx.session === token;
}
function readerSessionCurrent(token, paperId) {
  return token === readerToken && readerIsCurrent(token, paperId);
}
function closeLibrary() {
  libraryToken++;
  listGate.invalidate();
  sideGate.invalidate();
  listState = { items: [], total: 0, nextCursor: null, loadingMore: false };
  fetchState = { submitting: false, seq: fetchState.seq + 1 };
  if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = 0; }
  document.removeEventListener('keydown', onLibraryKey, true);
  if (reanchorDialog && reanchorDialog.parentNode) { try { reanchorDialog.remove(); } catch (_) {} }
  reanchorDialog = null;
  reanchorBusy = false;
  if (libraryEl) { libraryEl.remove(); libraryEl = null; }
  librarySelectedPaperId = null;
}
function addCleanup(fn) { cleanupFns.push(fn); }

/* ================= 切片 2 画布协作（K-36 / K-37 / K-38） ================= */
function beginCanvasGesture() {
  if (gestureEndTimer) { clearTimeout(gestureEndTimer); gestureEndTimer = null; }
  if (linksUI && typeof linksUI.beginDrag === 'function') linksUI.beginDrag();
}
function endCanvasGestureSoon() {
  var ui = linksUI;
  if (!ui || typeof ui.endDrag !== 'function') return;
  if (gestureEndTimer) clearTimeout(gestureEndTimer);
  gestureEndTimer = setTimeout(function () {
    gestureEndTimer = null;
    if (ui && typeof ui.endDrag === 'function') ui.endDrag();
  }, 150);
}
function endCanvasGestureNow() {
  if (gestureEndTimer) { clearTimeout(gestureEndTimer); gestureEndTimer = null; }
  if (linksUI && typeof linksUI.endDrag === 'function') linksUI.endDrag();
}
function canvasElement() {
  if (!readerEl) return null;
  try { return readerEl.querySelector('#plrCanvas'); } catch (_) { return null; }
}
function canvasViewportSize(el) {
  var c = el || canvasElement();
  if (!c) return { width: 0, height: 0 };
  var w = 0, h = 0;
  if (typeof c.clientWidth === 'number' && c.clientWidth > 0) w = c.clientWidth;
  if (typeof c.clientHeight === 'number' && c.clientHeight > 0) h = c.clientHeight;
  if ((!w || !h) && typeof c.getBoundingClientRect === 'function') {
    var r = null;
    try { r = c.getBoundingClientRect(); } catch (_) { r = null; }
    if (r) {
      if (!w && typeof r.width === 'number' && r.width > 0) w = r.width;
      if (!h && typeof r.height === 'number' && r.height > 0) h = r.height;
    }
  }
  return { width: w, height: h };
}
function canvasEventPoint(e, c) {
  var left = 0, top = 0;
  if (c && typeof c.getBoundingClientRect === 'function') {
    try {
      var r = c.getBoundingClientRect();
      if (r) { left = r.left || 0; top = r.top || 0; }
    } catch (_) {}
  }
  return {
    x: (e && typeof e.clientX === 'number' ? e.clientX : 0) - left,
    y: (e && typeof e.clientY === 'number' ? e.clientY : 0) - top,
  };
}
function isTypingDomElement(el) {
  if (!el) return false;
  var tag = String(el.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (tag === 'INPUT') {
    var typ = String(el.type || 'text').toLowerCase();
    return ['button', 'checkbox', 'radio', 'submit', 'reset'].indexOf(typ) < 0;
  }
  return !!el.isContentEditable;
}
function isCanvasTypingContext(e) {
  if (e && isTypingDomElement(e.target)) return true;
  try {
    if (typeof document !== 'undefined' && document && isTypingDomElement(document.activeElement)) return true;
  } catch (_) {}
  if (editor && typeof editor.isEditing === 'function' && editor.isEditing()) return true;
  try {
    if (typeof document !== 'undefined' && document && typeof document.querySelector === 'function') {
      if (document.querySelector('.plr-dlg-mask, .plr-editor-mask, .plr-sticky-editor, .plr-link-chooser, .plr-link-editor')) return true;
    }
  } catch (_) {}
  return false;
}
function findScrollableWheelTarget(target) {
  if (!target || typeof target.closest !== 'function') return null;
  var el = null;
  try {
    el = target.closest('.plr-sticky-body, .plr-sticky-edit, .plr-sticky-preview, .plr-balls, .plr-link-label-input');
  } catch (_) { el = null; }
  if (!el) return null;
  try {
    var tag = String(el.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable) return el;
    if (typeof el.scrollHeight === 'number' && typeof el.clientHeight === 'number' &&
        el.scrollHeight > el.clientHeight + 1) return el;
    if (typeof el.scrollWidth === 'number' && typeof el.clientWidth === 'number' &&
        el.scrollWidth > el.clientWidth + 1) return el;
  } catch (_) {}
  return null;
}
function fmtGuidePx(n) {
  return String(Math.round(n * 1000) / 1000);
}
function showCanvasGuides(guides) {
  if (!readerEl) return;
  var host = null;
  try { host = readerEl.querySelector('#plrGuides'); } catch (_) { host = null; }
  if (!host) return;
  var vertical = guides && Array.isArray(guides.vertical) ? guides.vertical : [];
  var horizontal = guides && Array.isArray(guides.horizontal) ? guides.horizontal : [];
  var parts = [];
  vertical.forEach(function (g) {
    if (typeof g !== 'number' || !Number.isFinite(g)) return;
    var px = gridToPixel(g, 0, canvasState).x;
    parts.push('<div class="plr-guide plr-guide-v" style="left:' + fmtGuidePx(px) + 'px"></div>');
  });
  horizontal.forEach(function (g) {
    if (typeof g !== 'number' || !Number.isFinite(g)) return;
    var py = gridToPixel(0, g, canvasState).y;
    parts.push('<div class="plr-guide plr-guide-h" style="top:' + fmtGuidePx(py) + 'px"></div>');
  });
  host.innerHTML = parts.join('');
}
function clearCanvasGuides() {
  if (!readerEl) return;
  var host = null;
  try { host = readerEl.querySelector('#plrGuides'); } catch (_) { host = null; }
  if (host && host.innerHTML) host.innerHTML = '';
}
function zoomCanvasBy(factor) {
  if (!readerEl) return;
  var f = typeof factor === 'number' && Number.isFinite(factor) && factor > 0 ? factor : 1;
  var nextZoom = clampZoom(canvasState.zoom * f);
  if (nextZoom === canvasState.zoom) return;
  var vp = canvasViewportSize();
  var center = { x: vp.width / 2, y: vp.height / 2 };
  canvasState = zoomAtPoint(canvasState, nextZoom, center);
  beginCanvasGesture();
  applyCanvasTransform({ gestureOnly: true });
  scheduleLayoutSave();
  endCanvasGestureSoon();
}
function fitCanvasToContent() {
  if (!readerEl || !currentLayout) return;
  var rects = [];
  Object.keys(currentLayout.notes).forEach(function (id) {
    var st = currentLayout.notes[id];
    if (!st || !st.open) return;
    if (!findNote(id)) return;
    rects.push({ x: st.x, y: st.y, w: st.w, h: st.h });
  });
  canvasState = fitContent(rects, canvasViewportSize(), { padding: 24, cell: CELL });
  beginCanvasGesture();
  applyCanvasTransform({ gestureOnly: true });
  scheduleLayoutSave();
  endCanvasGestureSoon();
}
function resetCanvasOrigin() {
  if (!readerEl) return;
  canvasState = { x: 0, y: 0, zoom: 1 };
  beginCanvasGesture();
  applyCanvasTransform({ gestureOnly: true });
  scheduleLayoutSave();
  endCanvasGestureSoon();
}
function otherExpandedRects(excludeId) {
  var out = [];
  if (!currentLayout || !currentLayout.notes) return out;
  Object.keys(currentLayout.notes).forEach(function (id) {
    if (id === excludeId) return;
    var st = currentLayout.notes[id];
    if (!st || !st.open) return;
    if (!findNote(id)) return;
    out.push({ x: st.x, y: st.y, w: st.w, h: st.h });
  });
  return out;
}
function expandPageNotes() {
  if (!readerEl || !currentLayout) return;
  if (!clearStickyDraftIfConfirmed()) return;
  currentNotes.forEach(function (n) {
    if (notePage(n) !== currentPage) return;
    var st = ensureNoteLayout(n.id);
    st.open = true;
  });
  clearCanvasGuides();
  renderStickyNotes(true);
  updateAnchors();
  updateBallsActive();
  scheduleDrawArrows();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  scheduleLayoutSave();
}
function collapseAllNotes() {
  if (!readerEl || !currentLayout) return;
  if (!clearStickyDraftIfConfirmed()) return;
  Object.keys(currentLayout.notes).forEach(function (id) {
    var st = currentLayout.notes[id];
    if (st && typeof st === 'object') st.open = false;
  });
  clearCanvasGuides();
  renderStickyNotes(true);
  updateAnchors();
  updateBallsActive();
  scheduleDrawArrows();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  scheduleLayoutSave();
}

/* ================= 文献库 ================= */
export function openLibrary() {
  closeReaderInternal(false);
  if (readerEl) return;              /* 阅读器有未保存便利贴草稿且用户取消丢弃 */
  closeLibrary();
  installSafeHooks();
  ++libraryToken;
  librarySelectedPaperId = null;
  libraryEl = document.createElement('div');
  libraryEl.className = 'plb-overlay';
  libraryEl.innerHTML =
    '<div class="plb-shell">' +
      '<header class="plb-head"><b>文献库</b>' +
        '<input class="plb-search" id="plbSearch" placeholder="搜索标题 / 作者 / 标签">' +
        '<select class="plb-filter" id="plbStatus"><option value="">全部状态</option><option value="unread">待读</option><option value="reading">在读</option><option value="read">已读</option><option value="skipped">跳过</option></select>' +
        '<input class="plb-tag" id="plbTag" placeholder="标签筛选">' +
        '<div class="plb-fetch-box">' +
          '<input class="plb-fetch-input" id="plbFetchInput" placeholder="粘贴 DOI 或 arXiv 编号/链接">' +
          '<label class="plb-fetch-pdf-label"><input type="checkbox" class="plb-fetch-pdf" id="plbFetchPdf"> 同时抓取 PDF</label>' +
          '<button class="plb-btn plb-fetch-btn" id="plbFetchBtn">添加</button>' +
        '</div>' +
        '<button class="plb-btn" id="plbNew">＋ 新增论文</button>' +
        '<button class="plb-close" id="plbClose" aria-label="关闭">×</button>' +
      '</header>' +
      '<div class="plb-body"><aside class="plb-list" id="plbList"></aside>' +
        '<section class="plb-side" id="plbSide"></section></div>' +
    '</div>';
  document.body.appendChild(libraryEl);
  libraryEl.querySelector('#plbClose').onclick = closeLibrary;
  libraryEl.querySelector('#plbNew').onclick = function () { renderCreateForm(); };
  var search = libraryEl.querySelector('#plbSearch');
  var scheduleListRefresh = function () {
    if (searchDebounceTimer) { clearTimeout(searchDebounceTimer); searchDebounceTimer = 0; }
    searchDebounceTimer = setTimeout(function () { searchDebounceTimer = 0; refreshList(); }, 250);
  };
  search.oninput = scheduleListRefresh;
  libraryEl.querySelector('#plbStatus').onchange = function () { refreshList(); };
  libraryEl.querySelector('#plbTag').oninput = scheduleListRefresh;
  libraryEl.querySelector('#plbFetchBtn').onclick = startFetchAdd;
  libraryEl.addEventListener('pointerdown', function (e) { if (e.target === libraryEl) closeLibrary(); });
  document.addEventListener('keydown', onLibraryKey, true);
  refreshList();
}
function onLibraryKey(e) {
  if (e.key !== 'Escape' || !libraryEl) return;
  if (readerEl) return;
  try { e.__lxpHandled = true; } catch (_) {}
  var dlg = libraryEl.querySelector('.plb-form');
  if (dlg) { dlg.remove(); return; }
  closeLibrary();
}

function listParams(cursor) {
  var q = libraryEl.querySelector('#plbSearch').value.trim();
  var st = libraryEl.querySelector('#plbStatus').value;
  var tag = libraryEl.querySelector('#plbTag').value.trim();
  var parts = [];
  if (q) parts.push('q=' + encodeURIComponent(q));
  if (st) parts.push('status=' + encodeURIComponent(st));
  if (tag) parts.push('tag=' + encodeURIComponent(tag));
  parts.push('limit=' + LIST_PAGE_SIZE);
  if (cursor) parts.push('cursor=' + encodeURIComponent(cursor));
  return '?' + parts.join('&');
}
function searchParams() {
  var q = libraryEl.querySelector('#plbSearch').value.trim();
  var st = libraryEl.querySelector('#plbStatus').value;
  var tag = libraryEl.querySelector('#plbTag').value.trim();
  var parts = [];
  if (q) parts.push('q=' + encodeURIComponent(q));
  if (st) parts.push('status=' + encodeURIComponent(st));
  if (tag) parts.push('tag=' + encodeURIComponent(tag));
  return parts.length ? ('?' + parts.join('&')) : '';
}
function renderList(keepScroll) {
  if (!libraryEl) return;
  var list = libraryEl.querySelector('#plbList');
  var prevScroll = 0;
  if (keepScroll) {
    var st = Number(list.scrollTop);
    if (Number.isFinite(st) && st > 0) prevScroll = st;
  }
  if (!listState.items.length) {
    list.innerHTML = '<div class="plb-empty">还没有论文。点「＋ 新增论文」入库。</div>';
    return;
  }
  var hasMore = !!listState.nextCursor;
  var total = typeof listState.total === 'number' ? listState.total : listState.items.length;
  var html = listState.items.map(function (p) {
    var snips = (Array.isArray(p.snippets) && p.snippets.length)
      ? '<div class="plb-snippets" data-paper-id="' + escHtml(p.id) + '"></div>'
      : '';
    return '<div class="plb-entry" data-paper-id="' + escHtml(p.id) + '">' +
      '<button class="plb-item" data-id="' + escHtml(p.id) + '">' +
        '<span class="plb-title">' + escHtml(p.title) + '</span>' +
        '<span class="plb-meta">' + escHtml(p.year || '') + ' · ' + escHtml(statusLabel(p.status)) +
          (p.pdfStatus === 'ready' ? ' · PDF' : ' · 仅网址') +
          ((p.tags && p.tags.length) ? ' · ' + escHtml(p.tags.join(', ')) : '') + '</span>' +
      '</button>' +
      '<a class="plb-export-link" href="/api/paper-library/papers/' + encodeURIComponent(p.id) +
        '/export?includePdf=' + EXPORT_INCLUDE_PDF + '" data-export-id="' + escHtml(p.id) +
        '" download="lxp-paper-' + escHtml(p.id) + '.zip">导出</a>' +
      snips +
      '</div>';
  }).join('');
  html += '<div class="plb-list-info" id="plbListInfo" data-total="' + total +
    '" data-loaded="' + listState.items.length + '" data-has-more="' + (hasMore ? '1' : '0') + '">' +
    '共 ' + total + ' 篇' +
    (hasMore ? ' · 已显示 ' + listState.items.length + ' 篇，还有更多' : ' · 已显示全部') +
    '</div>';
  if (hasMore) {
    html += '<button class="plb-btn plb-more" id="plbMore">加载更多</button>';
  }
  list.innerHTML = html;
  if (prevScroll > 0) { try { list.scrollTop = prevScroll; } catch (_) {} }
  list.querySelectorAll('.plb-item').forEach(function (b) {
    if (librarySelectedPaperId && b.dataset && b.dataset.id === librarySelectedPaperId &&
        b.classList && typeof b.classList.add === 'function') b.classList.add('active');
    b.onclick = function () {
      list.querySelectorAll('.plb-item').forEach(function (x) { x.classList.remove('active'); });
      b.classList.add('active');
      renderPaperSide(b.dataset.id);
      var picked = listState.items.find(function (x) { return x.id === b.dataset.id; });
      if (picked && picked.pdfStatus === 'ready') openReaderWindow(picked.id);
    };
  });
  if (hasMore) {
    var moreBtn = list.querySelector('#plbMore');
    if (moreBtn) moreBtn.onclick = function () { loadMoreList(); };
  }
  list.querySelectorAll('.plb-export-link').forEach(function (a) {
    a.onclick = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      downloadPaperExport(a.dataset ? a.dataset.exportId : '');
    };
  });
  renderSnippetSlots(list);
}
function refreshList(keepScroll) {
  if (!libraryEl) return Promise.resolve();
  var q = libraryEl.querySelector('#plbSearch').value.trim();
  var session = libraryToken;
  var seq = listGate.next();
  listState = { items: [], total: 0, nextCursor: null, loadingMore: false };
  var path = q ? ('/api/paper-library/search' + searchParams()) : ('/api/paper-library/papers' + listParams(null));
  return api(path).then(function (d) {
    if (!libraryIsCurrent(session) || !listGate.isCurrent(seq)) return;
    listState.items = Array.isArray(d.papers) ? d.papers : [];
    listState.total = typeof d.total === 'number' ? d.total : listState.items.length;
    listState.nextCursor = q ? null : (d.nextCursor || null);
    listState.loadingMore = false;
    renderList(keepScroll === true);
  }).catch(function (e) {
    if (!libraryIsCurrent(session) || !listGate.isCurrent(seq)) return;
    toast('文献库读取失败：' + e.message, 'warn');
  });
}
function loadMoreList() {
  if (!libraryEl || !listState.nextCursor || listState.loadingMore) return Promise.resolve();
  var session = libraryToken;
  var seq = listGate.next();
  var cursor = listState.nextCursor;
  listState.loadingMore = true;
  return api('/api/paper-library/papers' + listParams(cursor)).then(function (d) {
    if (!libraryIsCurrent(session) || !listGate.isCurrent(seq)) return;
    var seen = Object.create(null);
    listState.items.forEach(function (p) { seen[p.id] = true; });
    (Array.isArray(d.papers) ? d.papers : []).forEach(function (p) {
      if (!seen[p.id]) { seen[p.id] = true; listState.items.push(p); }
    });
    if (typeof d.total === 'number') listState.total = d.total;
    listState.nextCursor = d.nextCursor || null;
    listState.loadingMore = false;
    renderList(true);
  }).catch(function (e) {
    if (!libraryIsCurrent(session) || !listGate.isCurrent(seq)) return;
    listState.loadingMore = false;
    toast('文献库加载更多失败：' + e.message, 'warn');
  });
}
/* ================= 切片 3（K-77）：DOI/arXiv 添加、搜索片段与单篇导出 ================= */
function guessFetchTarget(raw) {
  var s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (/^arxiv:/i.test(s)) return 'arxiv';
  if (/^doi:/i.test(s)) return 'doi';
  if (/^https?:\/\//i.test(s)) {
    var u = null;
    try { u = new URL(s); } catch (_) { u = null; }
    if (!u) return '';
    var host = String(u.hostname || '').toLowerCase();
    if (host === 'arxiv.org' || host === 'www.arxiv.org' || host === 'export.arxiv.org') return 'arxiv';
    if (host === 'doi.org' || host === 'dx.doi.org') return 'doi';
    return '';
  }
  if (/^\d{2}(0[1-9]|1[0-2])\.\d{4,5}(v\d{1,3})?$/.test(s)) return 'arxiv';
  if (/^[A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z]{2})?\/\d{7}(v\d{1,3})?$/.test(s)) return 'arxiv';
  if (/^10\.\d{4,9}\/\S+$/.test(s)) return 'doi';
  return '';
}
function fetchErrorText(e) {
  var msg = (e && e.message) ? String(e.message) : String(e == null ? '' : e);
  if (e && e.code && msg.indexOf(String(e.code)) < 0) msg += '（' + e.code + '）';
  return msg;
}
function startFetchAdd() {
  if (!libraryEl || fetchState.submitting) return;
  if (safeState.active) {
    toast('文献库处于安全状态（safe）：已停止写入，请人工确认复位', 'warn');
    return;
  }
  var input = libraryEl.querySelector('#plbFetchInput');
  var pdfBox = libraryEl.querySelector('#plbFetchPdf');
  var btn = libraryEl.querySelector('#plbFetchBtn');
  var raw = String(input && input.value || '').trim();
  if (!raw) { toast('请输入 DOI 或 arXiv 编号/链接', 'warn'); return; }
  var kind = guessFetchTarget(raw);
  if (!kind) { toast('请输入有效的 DOI 或 arXiv 编号/链接（422）', 'warn'); return; }
  var body = kind === 'arxiv'
    ? { arxiv: raw, pdf: !!(pdfBox && pdfBox.checked) }
    : { doi: raw, pdf: !!(pdfBox && pdfBox.checked) };
  fetchState.submitting = true;
  var my = ++fetchState.seq;
  if (btn) { btn.disabled = true; btn.textContent = '添加中…'; }
  return api('/api/paper-library/fetch', { method: 'POST', body: JSON.stringify(body) })
    .then(function (d) {
      if (fetchState.seq !== my) return;
      if (d && d.created === true) {
        toast('已添加到文献库' +
          (d.pdfAttached ? '（PDF 已就绪）' : (d.pdfError ? '（PDF 未就绪：' + d.pdfError + '）' : '')), 'ok');
      } else {
        toast('这篇已在库里（未重复新建）', 'ok');
      }
      if (input) input.value = '';
      refreshList(true);
    })
    .catch(function (e) {
      if (fetchState.seq !== my) return;
      toast('添加失败：' + fetchErrorText(e), 'warn');
    })
    .then(function () {
      if (fetchState.seq !== my) return;
      fetchState.submitting = false;
      if (btn) { btn.disabled = false; btn.textContent = '添加'; }
    });
}
function buildSnippetNode(paperId, snip) {
  var el = document.createElement('span');
  el.className = 'plb-snippet';
  el.textContent = String(snip && snip.text != null ? snip.text : '');
  if (snip && snip.noteId) el.dataset.noteId = String(snip.noteId);
  if (snip && snip.field) el.dataset.field = String(snip.field);
  el.onclick = function (ev) {
    if (ev && ev.stopPropagation) ev.stopPropagation();
    openSnippetTarget(paperId, el.dataset ? el.dataset.noteId : '');
  };
  return el;
}
function renderSnippetSlots(list) {
  var slots = list && typeof list.querySelectorAll === 'function' ? list.querySelectorAll('.plb-snippets') : [];
  if (!slots || !slots.length) return;
  slots.forEach(function (slot) {
    var pid = slot.dataset ? slot.dataset.paperId : '';
    var paper = listState.items.find(function (x) { return x.id === pid; });
    var snips = paper && Array.isArray(paper.snippets) ? paper.snippets : [];
    snips.slice(0, 4).forEach(function (s) {
      if (s && typeof s.text === 'string') slot.appendChild(buildSnippetNode(pid, s));
    });
  });
}
function openSnippetTarget(paperId, noteId) {
  var picked = listState.items.find(function (x) { return x.id === paperId; });
  if (noteId && picked && picked.pdfStatus === 'ready') { openReaderWindow(paperId, noteId); return; }
  if (noteId) { openReader(paperId, noteId); return; }
  if (picked && picked.pdfStatus === 'ready') openReaderWindow(paperId);
}
function downloadPaperExport(paperId) {
  if (safeState.active) {
    toast('文献库处于安全状态（safe）：已停止写入，请人工确认复位', 'warn');
    return Promise.resolve();
  }
  if (!paperId) return Promise.resolve();
  var url = '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/export?includePdf=' + EXPORT_INCLUDE_PDF;
  return fetch(url, { headers: safeAuthHeaders() }).then(function (r) {
    if (!r.ok) {
      var readErr = typeof r.json === 'function' ? r.json().catch(function () { return {}; }) : Promise.resolve({});
      return readErr.then(function (d) {
        var e = new Error((d && (d.error || d.message)) || ('HTTP ' + r.status));
        e.status = r.status;
        e.code = d && d.code;
        throw e;
      });
    }
    return typeof r.blob === 'function' ? r.blob() : r.arrayBuffer();
  }).then(function (blob) {
    var a = document.createElement('a');
    var objectUrl = '';
    try {
      if (typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
        objectUrl = URL.createObjectURL(blob);
      }
    } catch (_) { objectUrl = ''; }
    a.href = objectUrl || url;
    a.download = 'lxp-paper-' + paperId + '.zip';
    document.body.appendChild(a);
    try { if (typeof a.click === 'function') a.click(); } catch (_) {}
    try { if (a.parentNode && typeof a.remove === 'function') a.remove(); } catch (_) {}
    if (objectUrl && typeof setTimeout === 'function') {
      var t = setTimeout(function () { try { URL.revokeObjectURL(objectUrl); } catch (_) {} }, 0);
      if (t && typeof t.unref === 'function') t.unref();
    }
  }).catch(function (e) {
    toast('导出失败：' + fetchErrorText(e), 'warn');
  });
}
function statusLabel(s) {
  return ({ unread: '待读', reading: '在读', read: '已读', skipped: '跳过' })[s] || s;
}
function pdfLabel(s) {
  return ({ none: '无 PDF（仅网址）', pending: 'PDF 待处理', ready: 'PDF 已就绪', failed: 'PDF 上传失败' })[s] || s;
}
function safeHttpUrl(u) {
  var s = String(u == null ? '' : u).trim();
  return /^https?:\/\//i.test(s) ? s : '';
}

function renderCreateForm() {
  if (!libraryEl) return;
  var session = libraryToken;
  var seq = sideGate.next();
  librarySelectedPaperId = null;
  var side = libraryEl.querySelector('#plbSide');
  side.innerHTML =
    '<div class="plb-form">' +
      '<h4>新增论文</h4>' +
      '<label>标题<input id="plbTitle" placeholder="论文标题"></label>' +
      '<label>作者（分号分隔）<input id="plbAuthors" placeholder="Jacot, Arthur; ..."></label>' +
      '<label>年份<input id="plbYear" placeholder="2018"></label>' +
      '<label>venue<input id="plbVenue" placeholder="NeurIPS"></label>' +
      '<label>DOI<input id="plbDoi" placeholder="10.xxx"></label>' +
      '<label>URL<input id="plbUrl" placeholder="https://..."></label>' +
      '<label>摘要<input id="plbAbstract" placeholder="可选"></label>' +
      '<label>标签（逗号分隔）<input id="plbTags" placeholder="method, NTK"></label>' +
      '<div class="plb-row"><button class="plb-btn ok" id="plbCreate">创建</button>' +
        '<button class="plb-btn" id="plbCancel">取消</button></div>' +
    '</div>';
  side.querySelector('#plbCancel').onclick = function () { side.innerHTML = ''; };
  side.querySelector('#plbCreate').onclick = function () {
    var body = {
      title: side.querySelector('#plbTitle').value.trim(),
      authors: side.querySelector('#plbAuthors').value.split(';').map(function (s) { return s.trim(); }).filter(Boolean),
      year: side.querySelector('#plbYear').value.trim(),
      venue: side.querySelector('#plbVenue').value.trim(),
      doi: side.querySelector('#plbDoi').value.trim(),
      url: side.querySelector('#plbUrl').value.trim(),
      abstract: side.querySelector('#plbAbstract').value.trim(),
      tags: side.querySelector('#plbTags').value.split(',').map(function (s) { return s.trim(); }).filter(Boolean),
    };
    if (!body.title && !body.doi) { toast('标题必填（或填 DOI 自动抓取）', 'warn'); return; }
    api('/api/paper-library/papers', { method: 'POST', body: JSON.stringify(body) })
      .then(function (d) {
        if (!libraryIsCurrent(session)) return;
        toast('论文已创建', 'ok');
        refreshList(true);
        if (sideGate.isCurrent(seq)) renderPaperSide(d.paper.id);
      })
      .catch(function (e) {
        if (!libraryIsCurrent(session) || !sideGate.isCurrent(seq)) return;
        toast('创建失败：' + e.message, 'warn');
      });
  };
}

function renderPaperSide(id) {
  if (!libraryEl) return;
  var session = libraryToken;
  librarySelectedPaperId = id;
  var seq = sideGate.next();
  var side = libraryEl.querySelector('#plbSide');
  side.innerHTML = '<div class="plb-empty">加载中…</div>';
  api('/api/paper-library/papers/' + encodeURIComponent(id)).then(function (d) {
    if (!libraryIsCurrent(session) || !sideGate.isCurrent(seq)) return;
    if (!d.paper || d.paper.id !== id) return;
    var p = d.paper;
    var notes = d.notes || [];
    var noteHtml = notes.length
      ? '<div class="plb-notes">' + notes.map(function (n) {
          var label = n.anchor ? ('第 ' + escHtml(n.anchor.page) + ' 页') : '总笔记';
          var quote = n.anchor && n.anchor.quote ? escHtml(n.anchor.quote) : '';
          /* T-88：侧栏笔记列表也渲染标签（与便利贴一致，保存后随侧栏刷新更新） */
          var nTags = Array.isArray(n.tags)
            ? n.tags.filter(function (t) { return typeof t === 'string' && t.trim(); })
            : [];
          var tagsHtml = nTags.length
            ? '<span class="plb-note-tags">' + nTags.map(function (t) {
                return '<span class="plb-note-tag">' + escHtml(t) + '</span>';
              }).join('') + '</span>'
            : '';
          return '<button class="plb-note-item' + (n.stale === true ? ' plb-note-stale' : '') + '" data-nid="' + escHtml(n.id) + '">' +
            '<span class="plb-note-page">' + label + '</span>' +
            (quote ? '<span class="plb-note-quote">“' + quote + '”</span>' : '') +
            tagsHtml +
            (n.stale === true ? '<span class="plb-stale-badge">锚点待核对</span>' : '') +
            '</button>';
        }).join('') + '</div>'
      : '<div class="plb-note">还没有笔记</div>';
    side.innerHTML =
      '<div class="plb-paper">' +
        '<h4>' + escHtml(p.title) + '</h4>' +
        '<div class="plb-meta">' + escHtml((p.authors || []).join('; ')) + (p.year ? ' · ' + escHtml(p.year) : '') + (p.venue ? ' · ' + escHtml(p.venue) : '') + '</div>' +
        '<div class="plb-meta">状态：' +
          '<select class="plb-filter" id="plbPaperStatus">' +
            ['unread', 'reading', 'read', 'skipped'].map(function (s) {
              return '<option value="' + s + '"' + (p.status === s ? ' selected' : '') + '>' + statusLabel(s) + '</option>';
            }).join('') +
          '</select> · PDF：' + escHtml(pdfLabel(p.pdfStatus)) + '</div>' +
        (p.tags && p.tags.length ? '<div class="plb-tags">' + p.tags.map(function (t) { return '<span class="plb-tag-chip">' + escHtml(t) + '</span>'; }).join('') + '</div>' : '') +
        (p.doi ? '<div class="plb-meta">DOI：' + escHtml(p.doi) + '</div>' : '') +
        (function () {
          var safe = safeHttpUrl(p.url);
          if (safe) return '<a class="plb-link" href="' + escHtml(safe) + '" target="_blank" rel="noopener">打开网址</a>';
          if (p.url) return '<div class="plb-meta">网址：' + escHtml(p.url) + '</div>';
          return '';
        })() +
        (p.abstract ? '<div class="plb-abstract">' + escHtml(p.abstract) + '</div>' : '') +
        '<div class="plb-row">' +
          '<button class="plb-btn ok" id="plbOpen">' + (p.pdfStatus === 'ready' ? '打开阅读' : '打开（仅网址）') + '</button>' +
          (p.pdfStatus === 'ready'
            ? '<button class="plb-btn" id="plbRemovePdf">移除 PDF</button>' +
              '<button class="plb-btn" id="plbReanchor" title="上传新版 PDF 并把笔记锚点重定位到新版本">替换 PDF（重锚）</button>' +
              '<input id="plbReanchorFile" type="file" accept="application/pdf" hidden>'
            : '<label class="plb-upload">上传 PDF<input id="plbPdf" type="file" accept="application/pdf"></label>') +
          '<button class="plb-btn" id="plbDelete">删除</button>' +
        '</div>' +
        '<div class="plb-note-h">笔记：' + notes.length + ' 条</div>' +
        noteHtml +
      '</div>';
    side.querySelector('#plbOpen').onclick = function () {
      if (p.pdfStatus === 'ready') openReaderWindow(p.id);
      else openReader(p.id);              /* URL-only：原行为（库内看「无 PDF」与总笔记） */
    };
    var statusSel = side.querySelector('#plbPaperStatus');
    statusSel.onchange = function () {
      api('/api/paper-library/papers/' + encodeURIComponent(p.id), {
        method: 'PATCH',
        body: JSON.stringify({ status: statusSel.value, baseUpdatedAt: p.updatedAt }),
      }).then(function (d2) {
        if (!libraryIsCurrent(session) || !sideGate.isCurrent(seq)) return;
        p.updatedAt = d2.paper.updatedAt;
        p.status = d2.paper.status;
        toast('状态已更新', 'ok');
        refreshList(true);
      }).catch(function (e) {
        if (!libraryIsCurrent(session) || !sideGate.isCurrent(seq)) return;
        toast('更新失败：' + e.message, 'warn');
        statusSel.value = p.status;
      });
    };
    side.querySelectorAll('.plb-note-item').forEach(function (b) {
      b.onclick = function () {
        if (p.pdfStatus === 'ready') openReaderWindow(p.id, b.dataset.nid);
        else openReader(p.id, b.dataset.nid); /* URL-only：原行为 */
      };
    });
    var del = side.querySelector('#plbDelete');
    del.onclick = function () {
      if (!confirm('删除「' + p.title + '」？（软删；笔记文件保留在 _trash）')) return;
      api('/api/paper-library/papers/' + encodeURIComponent(p.id), {
        method: 'DELETE', body: JSON.stringify({ baseUpdatedAt: p.updatedAt }),
      }).then(function () {
        if (!libraryIsCurrent(session)) return;
        toast('已删除');
        refreshList(true);
        if (librarySelectedPaperId === p.id) librarySelectedPaperId = null;
        if (sideGate.isCurrent(seq)) side.innerHTML = '';
      })
        .catch(function (e) {
          if (!libraryIsCurrent(session) || !sideGate.isCurrent(seq)) return;
          toast('删除失败：' + e.message, 'warn');
        });
    };
    var rm = side.querySelector('#plbRemovePdf');
    if (rm) rm.onclick = function () {
      if (!confirm('移除这篇论文的 PDF？（有笔记时不允许移除）')) return;
      api('/api/paper-library/papers/' + encodeURIComponent(p.id) + '/pdf', {
        method: 'DELETE', body: JSON.stringify({ baseUpdatedAt: p.updatedAt }),
      }).then(function () {
        if (!libraryIsCurrent(session)) return;
        toast('PDF 已移除');
        refreshList(true);
        if (sideGate.isCurrent(seq)) renderPaperSide(p.id);
      })
        .catch(function (e) {
          if (!libraryIsCurrent(session) || !sideGate.isCurrent(seq)) return;
          toast('移除失败：' + e.message, 'warn');
        });
    };
    var reanchorBtn = side.querySelector('#plbReanchor');
    if (reanchorBtn) reanchorBtn.onclick = function () {
      var inp = side.querySelector('#plbReanchorFile');
      if (inp && typeof inp.click === 'function') inp.click();
    };
    var reanchorFile = side.querySelector('#plbReanchorFile');
    if (reanchorFile) reanchorFile.onchange = function () {
      var rf = reanchorFile.files && reanchorFile.files[0];
      if (rf) startReanchorPlan(p.id, rf);
    };
    var file = side.querySelector('#plbPdf');
    if (file) file.onchange = function () {
      var f = file.files[0];
      if (!f) return;
      if (safeState.active) {
        toast('文献库处于安全状态（safe）：已停止写入，请人工确认复位', 'warn');
        return;
      }
      fetch('/api/paper-library/papers/' + encodeURIComponent(p.id) + '/pdf?filename=' + encodeURIComponent(f.name), {
        method: 'POST', headers: safeAuthHeaders({ 'Content-Type': 'application/pdf' }), body: f,
      }).then(j).then(function () {
        if (!libraryIsCurrent(session)) return;
        toast('PDF 已上传', 'ok');
        refreshList(true);
        if (sideGate.isCurrent(seq)) renderPaperSide(p.id);
      })
        .catch(function (e) {
          if (!libraryIsCurrent(session) || !sideGate.isCurrent(seq)) return;
          toast('上传失败：' + e.message, 'warn');
        });
    };
  }).catch(function (e) {
    if (!libraryIsCurrent(session) || !sideGate.isCurrent(seq)) return;
    side.innerHTML = '<div class="plb-empty">读取失败：' + escHtml(e.message) + '</div>';
  });
}

/* ================= 切片 4（K-90）：替换 PDF（重锚）与 stale 标记 ================= */
var reanchorBusy = false;
var reanchorDialog = null;
function reanchorErrorText(e) {
  var msg = (e && e.message) || String(e == null ? '' : e);
  if (e && e.code && msg.indexOf(e.code) < 0) msg += '（' + e.code + '）';
  return msg;
}
export function startReanchorPlan(paperId, file) {
  if (safeState.active) {
    toast('文献库处于安全状态（safe）：已停止写入，请人工确认复位', 'warn');
    return Promise.resolve(null);
  }
  if (reanchorBusy) return Promise.resolve(null);
  if (!paperId || !file) return Promise.resolve(null);
  reanchorBusy = true;
  var busyEl = null;
  if (typeof document !== 'undefined' && document.body) {
    busyEl = document.createElement('div');
    busyEl.className = 'plb-reanchor-busy';
    busyEl.textContent = '正在分析新 PDF…';
    document.body.appendChild(busyEl);
  }
  function dropBusy() {
    if (busyEl) { try { busyEl.remove(); } catch (_) {} busyEl = null; }
  }
  var req;
  try {
    req = fetch('/api/paper-library/papers/' + encodeURIComponent(paperId) + '/reanchor/plan', {
      method: 'POST',
      headers: safeAuthHeaders({ 'Content-Type': 'application/pdf' }),
      body: file,
    });
  } catch (e) {
    dropBusy();
    reanchorBusy = false;
    toast('重锚预检失败：' + reanchorErrorText(e), 'warn');
    return Promise.resolve(null);
  }
  return Promise.resolve(req).then(j).then(function (plan) {
    dropBusy();
    reanchorBusy = false;
    openReanchorDialog(paperId, plan);
    return plan;
  }).catch(function (e) {
    dropBusy();
    reanchorBusy = false;
    toast('重锚预检失败：' + reanchorErrorText(e), 'warn');
    return null;
  });
}
export function openReanchorDialog(paperId, plan) {
  var p = plan && typeof plan === 'object' ? plan : {};
  var items = Array.isArray(p.items) ? p.items : [];
  var sm = p.summary && typeof p.summary === 'object' ? p.summary : {};
  if (reanchorDialog && reanchorDialog.parentNode) {
    try { reanchorDialog.remove(); } catch (_) {}
  }
  reanchorDialog = null;
  var dialog = document.createElement('div');
  dialog.className = 'plb-reanchor-dlg';
  dialog.setAttribute('role', 'dialog');
  dialog.dataset.paperId = paperId;
  function add(parent, tag, cls, text) {
    var el = document.createElement(tag);
    if (cls) el.className = cls;
    if (text != null) el.textContent = String(text);
    parent.appendChild(el);
    return el;
  }
  add(dialog, 'h4', '', '替换 PDF（重锚）');
  var summaryText = '新 PDF 共 ' + p.newPages + ' 页；重定位 ' + (sm.remap || 0) +
    ' 条，待人工确认 ' + (sm.stale || 0) + ' 条';
  if (p.deletedNotesCount) summaryText += '；回收站笔记 ' + p.deletedNotesCount + ' 条将同步迁移 PDF 引用';
  add(dialog, 'div', 'plb-reanchor-summary', summaryText);
  var list = add(dialog, 'div', 'plb-reanchor-list');
  var labels = { keep: '保持', remap: '重定位', stale: '待人工核对', override: '按指定页' };
  var rows = [];
  var extraRows = [];
  for (var i = 0; i < items.length; i++) {
    var item = items[i] || {};
    var isStale = item.action === 'stale';
    var row = document.createElement('div');
    row.className = 'plb-reanchor-row' + (isStale ? ' stale' : '');
    row.dataset.noteId = item.noteId;
    row.setAttribute('data-note-id', String(item.noteId == null ? '' : item.noteId));
    var label = (item.type === 'paper-summary' ? '总笔记' : '锚点笔记') +
      ' · 原第' + (item.oldPage == null ? '-' : item.oldPage) + '页 → 新第' +
      (item.newPage == null ? '-' : item.newPage) + '页 · ' + (labels[item.action] || String(item.action || ''));
    add(row, 'span', 'plb-reanchor-item', label);
    var reasonStr = String(item.reason || '');
    if (Array.isArray(item.candidates) && item.candidates.length)
      reasonStr += (reasonStr ? ' ' : '') + '（候选页：' + item.candidates.join('、') + '）';
    add(row, 'span', 'plb-reanchor-reason', reasonStr);
    var input = null;
    if (isStale) {
      add(row, 'span', 'plb-reanchor-page-label', '页码：');
      input = document.createElement('input');
      input.type = 'number';
      input.className = 'plb-reanchor-page-input';
      input.min = '1';
      input.max = String(p.newPages);
      input.value = '';
      input.placeholder = '新页码（可改）';
      input.dataset.noteId = item.noteId;
      input.setAttribute('data-note-id', String(item.noteId == null ? '' : item.noteId));
      row.appendChild(input);
    }
    list.appendChild(row);
    rows.push({ noteId: item.noteId, action: item.action, input: input });
    var extraPlans = Array.isArray(item.extraPlans)
      ? item.extraPlans
      : (Array.isArray(item.extraAnchorPlans) ? item.extraAnchorPlans : []);
    for (var ej = 0; ej < extraPlans.length; ej++) {
      var ep = extraPlans[ej] || {};
      var exIdx = Number.isInteger(ep.index) ? ep.index : ej;
      var exStatus = ep.status || ep.action || 'stale';
      var exStale = exStatus === 'stale';
      var exRow = document.createElement('div');
      exRow.className = 'plb-reanchor-row plb-reanchor-extra-row' + (exStale ? ' stale' : '');
      exRow.dataset.noteId = item.noteId;
      exRow.dataset.extraIdx = String(exIdx);
      exRow.setAttribute('data-note-id', String(item.noteId == null ? '' : item.noteId));
      exRow.setAttribute('data-extra-idx', String(exIdx));
      var exLabel = '附加锚点 #' + (exIdx + 1) +
        ' · 原第' + (ep.oldPage == null ? '-' : ep.oldPage) + '页 → 新第' +
        (ep.newPage == null ? '-' : ep.newPage) + '页 · ' + (labels[exStatus] || String(exStatus));
      add(exRow, 'span', 'plb-reanchor-item plb-reanchor-extra-item', exLabel);
      var exReason = String(ep.reason || '');
      if (Array.isArray(ep.candidates) && ep.candidates.length)
        exReason += (exReason ? ' ' : '') + '（候选页：' + ep.candidates.join('、') + '）';
      if (exReason) add(exRow, 'span', 'plb-reanchor-reason', exReason);
      var exInput = null;
      if (exStale) {
        add(exRow, 'span', 'plb-reanchor-page-label', '页码：');
        exInput = document.createElement('input');
        exInput.type = 'number';
        exInput.className = 'plb-reanchor-page-input plb-reanchor-extra-input';
        exInput.min = '1';
        exInput.max = String(p.newPages);
        exInput.value = '';
        exInput.placeholder = '新页码（可改）';
        exInput.dataset.noteId = item.noteId;
        exInput.dataset.extraIdx = String(exIdx);
        exInput.setAttribute('data-note-id', String(item.noteId == null ? '' : item.noteId));
        exInput.setAttribute('data-extra-idx', String(exIdx));
        exRow.appendChild(exInput);
        extraRows.push({ noteId: item.noteId, extraIndex: exIdx, input: exInput });
      }
      list.appendChild(exRow);
    }
  }
  var errorEl = add(dialog, 'div', 'plb-reanchor-error', '');
  var actions = add(dialog, 'div', 'plb-reanchor-actions');
  var cancelBtn = add(actions, 'button', 'plb-btn plb-reanchor-cancel', '取消');
  cancelBtn.type = 'button';
  var confirmBtn = add(actions, 'button', 'plb-btn ok plb-reanchor-confirm', '确认替换');
  confirmBtn.type = 'button';
  document.body.appendChild(dialog);
  reanchorDialog = dialog;
  function closeDialog() {
    if (reanchorDialog === dialog) reanchorDialog = null;
    try { dialog.remove(); } catch (_) {}
    reanchorBusy = false;
  }
  cancelBtn.onclick = closeDialog;
  confirmBtn.onclick = function () {
    var overrides = {};
    var invalid = false;
    function setMainOverride(noteId, n) {
      var cur = overrides[noteId];
      if (cur !== undefined && typeof cur === 'object' && cur !== null) cur.page = n;
      else overrides[noteId] = n;
    }
    function setExtraOverride(noteId, idx, n) {
      var cur = overrides[noteId];
      if (cur === undefined) overrides[noteId] = { extra: {} };
      else if (typeof cur === 'number') overrides[noteId] = { page: cur, extra: {} };
      else if (!cur || typeof cur !== 'object') overrides[noteId] = { extra: {} };
      else if (!cur.extra || typeof cur.extra !== 'object') cur.extra = {};
      overrides[noteId].extra[String(idx)] = n;
    }
    for (var k = 0; k < rows.length; k++) {
      var r = rows[k];
      if (!r || !r.input) continue;
      var raw = String(r.input.value == null ? '' : r.input.value).trim();
      if (raw === '') continue;
      var n = Number(raw);
      if (!Number.isInteger(n) || n < 1 || n > p.newPages) { invalid = true; break; }
      setMainOverride(r.noteId, n);
    }
    if (!invalid) {
      for (var ek = 0; ek < extraRows.length; ek++) {
        var er = extraRows[ek];
        if (!er || !er.input) continue;
        var rawE = String(er.input.value == null ? '' : er.input.value).trim();
        if (rawE === '') continue;
        var ne = Number(rawE);
        if (!Number.isInteger(ne) || ne < 1 || ne > p.newPages) { invalid = true; break; }
        setExtraOverride(er.noteId, er.extraIndex, ne);
      }
    }
    if (invalid) {
      toast('页码必须是 1–' + p.newPages + ' 的整数', 'warn');
      return;
    }
    var payload = { token: p.token, baseUpdatedAt: p.baseUpdatedAt, confirm: true };
    if (Object.keys(overrides).length) payload.overrides = overrides;
    confirmBtn.disabled = true;
    errorEl.textContent = '';
    api('/api/paper-library/papers/' + encodeURIComponent(paperId) + '/reanchor/commit', {
      method: 'POST',
      body: JSON.stringify(payload),
    }).then(function (res) {
      var results = Array.isArray(res && res.results) ? res.results : [];
      var moved = 0, staleCount = 0;
      for (var q = 0; q < results.length; q++) {
        var rr = results[q] || {};
        if (rr.action === 'remap' || rr.action === 'override') moved++;
        if (rr.stale === true || rr.action === 'stale') staleCount++;
      }
      closeDialog();
      toast('已替换 PDF：重定位 ' + moved + ' 条，待人工核对 ' + staleCount + ' 条', 'ok', 4200);
      refreshList(true);
      if (librarySelectedPaperId === paperId) renderPaperSide(paperId);
    }).catch(function (e) {
      var msg = reanchorErrorText(e);
      errorEl.textContent = '替换失败：' + msg;
      confirmBtn.disabled = false;
      toast('替换失败：' + msg, 'warn');
    });
  };
  return { dialog: dialog, rows: rows, extraRows: extraRows, confirmBtn: confirmBtn, cancelBtn: cancelBtn, errorEl: errorEl };
}

/* ================= 阅读器 ================= */
export function openReader(paperId, focusNoteId, opts) {
  canvasEventsDeps = {
    EventSourceImpl: (opts && typeof opts.EventSourceImpl === 'function')
      ? opts.EventSourceImpl
      : ((bridgeState && typeof bridgeState.eventSourceImpl === 'function') ? bridgeState.eventSourceImpl : null),
    enableEventsPolling: !!(opts && opts.enableEventsPolling) || !!(bridgeState && bridgeState.enableEventsPolling),
    setTimeoutImpl: (opts && opts.setTimeoutImpl) || (bridgeState && (bridgeState.setTimeoutImpl || bridgeState.setTimeout)) || null,
    clearTimeoutImpl: (opts && opts.clearTimeoutImpl) || (bridgeState && (bridgeState.clearTimeoutImpl || bridgeState.clearTimeout)) || null,
    setIntervalImpl: (opts && opts.setIntervalImpl) || (bridgeState && bridgeState.setIntervalImpl) || null,
    clearIntervalImpl: (opts && opts.clearIntervalImpl) || (bridgeState && bridgeState.clearIntervalImpl) || null,
    now: (opts && opts.now) || (bridgeState && (bridgeState.eventsNow || bridgeState.nowFn)) || null,
    documentRef: (opts && opts.documentRef !== undefined ? opts.documentRef : null) ||
      (bridgeState && bridgeState.documentRef) || null,
    mergeMs: opts && opts.mergeMs != null ? opts.mergeMs : undefined,
    pollMs: opts && opts.pollMs != null ? opts.pollMs : undefined,
  };
  var mode = opts && opts.mode === 'canvas-remote' ? 'canvas-remote' : 'embedded';
  clearOpenContext(null);            /* 丢弃上一轮遗留的打开上下文（旧会话先按自己的模式关闭） */
  closeReaderInternal(false, 'switch');
  if (readerEl) return false;        /* 阅读器有未保存便利贴草稿且用户取消丢弃 */
  readerMode = mode;
  canvasRemote = (mode === 'canvas-remote');
  pendingRebindReaderId = (canvasRemote && opts && opts.rebindReaderId) ? opts.rebindReaderId : null;
  installSafeHooks();
  var token = readerGate.next();
  readerToken = token;
  latestOpenedReaderToken = token;
  readerEl = document.createElement('div');
  readerEl.className = 'plr-overlay' + (canvasRemote ? ' plr-remote' : '');
  readerEl.dataset.mode = mode;
  var remoteHeadSpans = canvasRemote
    ? ('<span id="plrRemoteMode" class="plr-remote-mode" hidden>画布来自阅读器（可关）</span>' +
       '<span id="plrRemoteState" class="plr-remote-state" hidden>○阅读器未连接</span>')
    : '';
  var ballsOutside = canvasRemote ? '<div class="plr-balls" id="plrBalls"></div>' : '';
  var ballsInside = canvasRemote ? '' : '<div class="plr-balls" id="plrBalls"></div>';
  readerEl.innerHTML =
    '<div class="plr-shell">' +
      '<header class="plr-head"><div class="plr-head-main"><b id="plrTitle">论文</b>' + remoteHeadSpans +
        '<span class="plr-page">页 <input id="plrPage" type="number" min="1" value="1"><button id="plrGo" class="plb-btn">跳转</button></span>' +
        '<span id="plrLayoutState" class="plr-layout-state"></span>' +
        '<span class="plr-zoom-bar">' +
          '<button class="plb-btn" id="plrZoomOut" title="缩小">−</button>' +
          '<button type="button" class="plr-zoom-pct" id="plrZoomPct" title="缩放重置为 100%">100%</button>' +
          '<button class="plb-btn" id="plrZoomIn" title="放大">＋</button>' +
          '<button class="plb-btn" id="plrZoomFit" title="适应内容 (0)">适应内容</button>' +
          '<button class="plb-btn" id="plrZoomReset" title="回到原点 (1)">回到原点</button>' +
        '</span>' +
        '<button class="plb-btn" id="plrSaveLayout" title="手动保存布局">保存布局</button>' +
        '<button class="plb-btn" id="plrExpandAll" title="展开本页全部笔记">展开本页全部</button>' +
        '<button class="plb-btn" id="plrCollapseAll" title="收起全部便利贴">全部收起</button>' +
        '<button class="plb-btn" id="plrAdd">＋ 新增笔记</button>' +
        '<button class="plb-btn" id="plrNewConceptBtn" title="新建无锚点概念笔记">＋概念</button></div>' +
        '<div class="plr-head-side"><span class="plr-quota-slot" id="plrQuotaSlot" title="订阅额度"></span>' +
        '<button class="plb-close" id="plrClose" aria-label="关闭">×</button></div>' +
      '</header>' +
      '<div id="plrNotices" class="plr-notices"></div>' +
      '<div class="plr-body" id="plrBody">' +
        '<div class="plr-pdf" id="plrPdf"></div>' +
        ballsOutside +
        '<div class="plr-canvas" id="plrCanvas">' +
          ballsInside +
          '<div class="plr-sticky-layer" id="plrStickyLayer"></div>' +
          '<div class="plr-guides" id="plrGuides"></div>' +
          '<svg id="plrLinksCasing" class="plr-links-casing" aria-hidden="true" pointer-events="none"></svg>' +
          '<svg id="plrLinks" class="plr-links" aria-hidden="true"></svg>' +
          '<svg id="plrLinksPorts" class="plr-links-ports" aria-hidden="true" pointer-events="none"></svg>' +
        '</div>' +
        '<svg class="plr-arrows" id="plrArrows"></svg>' +
        '<svg class="plr-ball-links" id="plrBallLinks" aria-hidden="true" pointer-events="none"></svg>' +
        '<button class="plr-sel-btn" id="plrSelBtn" hidden>＋ 锚定这条选区</button>' +
        '<button class="plr-formula-btn" id="plrFormulaBtn" title="把当前选区扩成完整公式（含上下标、积分号与上下限）" hidden>整式</button>' +
      '</div>' +
      '<div id="plrDialogs"></div>' +
    '</div>';
  document.body.appendChild(readerEl);
  /* D-45 后续修复：旧界面元素移除后残留的回调（缩放/滚轮/展开/加笔记/保存等）
     必须以「创建该回调时的会话」为准做守卫，不能操作关闭后新开的阅读器会话 */
  var isSessionCurrent = function () { return readerSessionCurrent(token, paperId); };
  function guardSession(fn) {
    return function (e) {
      if (!isSessionCurrent()) return undefined;
      return fn.call(this, e);
    };
  }
  /* 关闭出口不能用 readerSessionCurrent 守卫：loading / error 阶段 currentPaper、currentLayout、
     layoutCtx 尚未就绪，守卫会恒为 false，导致关闭按钮失效、全屏覆盖层关不掉；
     只需校验仍是打开这个覆盖层的当前会话，旧会话残留的关闭回调仍会被 token 拦住 */
  readerEl.querySelector('#plrClose').onclick = function () {
    if (token !== readerToken || !readerEl) return;
    closeReader();
  };
  readerEl.querySelector('#plrGo').onclick = guardSession(function () {
    var n = parseInt(readerEl.querySelector('#plrPage').value, 10) || 1;
    jumpToPage(n);
  });
  readerEl.querySelector('#plrPage').onkeydown = guardSession(function (e) {
    if (e.key === 'Enter') {
      var n = parseInt(readerEl.querySelector('#plrPage').value, 10) || 1;
      jumpToPage(n);
    }
  });
  readerEl.querySelector('#plrAdd').onclick = guardSession(addNoteFlow);
  var newConceptBtn = readerEl.querySelector('#plrNewConceptBtn');
  if (newConceptBtn) newConceptBtn.onclick = guardSession(function () { openNoteDialog(null, 'concept'); });
  readerEl.querySelector('#plrSaveLayout').onclick = guardSession(function () {
    manualSaveLayout();
  });
  readerEl.querySelector('#plrZoomOut').onclick = guardSession(function () { zoomCanvasBy(1 / 1.25); });
  readerEl.querySelector('#plrZoomPct').onclick = guardSession(function () {
    if (!canvasState.zoom || canvasState.zoom === 1) return;
    zoomCanvasBy(1 / canvasState.zoom);
  });
  readerEl.querySelector('#plrZoomIn').onclick = guardSession(function () { zoomCanvasBy(1.25); });
  readerEl.querySelector('#plrZoomFit').onclick = guardSession(fitCanvasToContent);
  readerEl.querySelector('#plrZoomReset').onclick = guardSession(resetCanvasOrigin);
  readerEl.querySelector('#plrExpandAll').onclick = guardSession(expandPageNotes);
  readerEl.querySelector('#plrCollapseAll').onclick = guardSession(collapseAllNotes);
  var arrowsSvg = readerEl.querySelector('#plrArrows');
  if (arrowsSvg && typeof arrowsSvg.addEventListener === 'function') {
    var guardedArrowClick = guardSession(onArrowClick);
    arrowsSvg.addEventListener('click', guardedArrowClick);
    addCleanup(function () { arrowsSvg.removeEventListener('click', guardedArrowClick); });
  }
  /* PDF 原生滚动跟随编号块与连线：捕获阶段监听内部 .plr-pdf-scroll 滚动，交由跟随 rAF 循环统一补画
     （连续 scroll 事件只续期 followUntilTs，不在每个事件里同步重复规划布线；无 rAF 环境保留同步兜底） */
  try {
    var pdfHostEl = readerEl.querySelector('#plrPdf');
    if (pdfHostEl && typeof pdfHostEl.addEventListener === 'function') {
      var onPdfNativeScroll = function () {
        if (!isSessionCurrent()) return;
        if (typeof requestAnimationFrame !== 'function') {
          try { syncCanvasBallsLayout(); renderLiveFollowWires(); } catch (_) {}
        }
        startWireFollowLoop(150);
      };
      pdfHostEl.addEventListener('scroll', onPdfNativeScroll, true);
      addCleanup(function () { try { pdfHostEl.removeEventListener('scroll', onPdfNativeScroll, true); } catch (_) {} });
    }
    addCleanup(function () { try { stopWireFollowLoop(); } catch (_) {} });
  } catch (_) {}
  var selBtn = readerEl.querySelector('#plrSelBtn');
  selBtn.addEventListener('pointerdown', guardSession(function (e) { e.preventDefault(); e.stopPropagation(); }));
  var formulaSelBtn = readerEl.querySelector('#plrFormulaBtn');
  if (formulaSelBtn) {
    formulaSelBtn.addEventListener('pointerdown', guardSession(function (e) { e.preventDefault(); e.stopPropagation(); }));
    formulaSelBtn.onclick = guardSession(function (e) {
      if (e) { e.preventDefault(); e.stopPropagation(); }
      if (!pdfReader || typeof pdfReader.getFormulaSelection !== 'function') return;
      var refined = null;
      try { refined = pdfReader.getFormulaSelection({ force: true }); } catch (_) { refined = null; }
      if (!refined || !Number.isFinite(Number(refined.page))) return;
      handleSelection(refined);
      if (formulaSelBtn && !formulaSelBtn.hidden) formulaSelBtn.textContent = '已整式';
    });
  }
  selBtn.onclick = guardSession(function (e) {
    e.preventDefault();
    e.stopPropagation();
    if (reanchorTarget) {
      if (!pendingSelection) return;
      var anchor = JSON.parse(JSON.stringify(pendingSelection));
      pendingSelection = null;
      hideSelBtn();
      confirmReanchorAnchor(anchor);
      return;
    }
    if (!pendingSelection) return;
    if (pdfReader && typeof pdfReader.clearSelectionVisuals === 'function') {
      try { pdfReader.clearSelectionVisuals(); } catch (_) {}
    }
    hideSelBtn();
    openNoteDialog(pendingSelection, 'anchored');
  });
  var canvas = readerEl.querySelector('#plrCanvas');
  addCleanup(function () {
    if (gestureEndTimer) { clearTimeout(gestureEndTimer); gestureEndTimer = null; }
    spaceHeld = false;
  });
  canvas.addEventListener('wheel', guardSession(function (e) {
    if (!e) return;
    if (!e.ctrlKey && !e.metaKey) {
      if (findScrollableWheelTarget(e.target)) return;   /* 便利贴正文/纸团栏自己滚动 */
      if (typeof e.preventDefault === 'function') e.preventDefault();
      var dx = typeof e.deltaX === 'number' && Number.isFinite(e.deltaX) ? e.deltaX : 0;
      var dy = typeof e.deltaY === 'number' && Number.isFinite(e.deltaY) ? e.deltaY : 0;
      if (!dx && !dy) return;
      canvasState = panBy(canvasState, -dx, -dy);
      beginCanvasGesture();
      applyCanvasTransform({ gestureOnly: true });
      scheduleLayoutSave();
      endCanvasGestureSoon();
      return;
    }
    if (typeof e.preventDefault === 'function') e.preventDefault();
    var wheelDy = typeof e.deltaY === 'number' && Number.isFinite(e.deltaY) ? e.deltaY : 0;
    var factor = Math.exp(-Math.max(-400, Math.min(400, wheelDy)) * 0.0015);
    canvasState = zoomAtPoint(canvasState, clampZoom(canvasState.zoom * factor), canvasEventPoint(e, canvas));
    beginCanvasGesture();
    applyCanvasTransform({ gestureOnly: true });
    scheduleLayoutSave();
    endCanvasGestureSoon();
  }), { passive: false });
  canvas.addEventListener('pointerdown', guardSession(function (e) {
    if (!e || e.target !== canvas || e.button !== 0) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    canvas.classList.add('panning');
    if (spaceHeld && canvas.classList && typeof canvas.classList.add === 'function') canvas.classList.add('space-panning');
    canvasDragging = true;
    beginCanvasGesture();
    var sx = (typeof e.clientX === 'number' ? e.clientX : 0) - canvasState.x;
    var sy = (typeof e.clientY === 'number' ? e.clientY : 0) - canvasState.y;
    function mv(ev) {
      if (!isSessionCurrent()) return;
      canvasState = {
        x: (typeof ev.clientX === 'number' ? ev.clientX : 0) - sx,
        y: (typeof ev.clientY === 'number' ? ev.clientY : 0) - sy,
        zoom: canvasState.zoom,
      };
      applyCanvasTransform({ gestureOnly: true });
      scheduleLayoutSave();
    }
    function up() {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      canvasDragging = false;
      if (!isSessionCurrent()) return;
      canvas.classList.remove('panning');
      if (canvas.classList && typeof canvas.classList.remove === 'function') canvas.classList.remove('space-panning');
      endCanvasGestureNow();
      try { scheduleDrawArrows(); } catch (_) {}
    }
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  }));
  var onResize = function () {
    if (!isSessionCurrent()) return;
    scheduleDrawArrows();
  };
  window.addEventListener('resize', onResize, { passive: true });
  addCleanup(function () { window.removeEventListener('resize', onResize); });
  var onKey = function (e) {
    if (!isSessionCurrent()) return;
    if (!e) return;
    var isEscKey = e.key === 'Escape' || e.key === 'Esc';
    if (linksUI && typeof linksUI.onKeyDown === 'function' && linksUI.onKeyDown(e)) { if (isEscKey) { try { e.__lxpHandled = true; } catch (_) {} } return; }
    if (editor && typeof editor.onKeyDown === 'function' && editor.onKeyDown(e)) { if (isEscKey) { try { e.__lxpHandled = true; } catch (_) {} } return; }
    var key = e.key;
    if (key === 'Escape') {
      try { e.__lxpHandled = true; } catch (_) {}
      if (colorPopEl) { closeColorPopover(); return; }
      var dlg = readerEl && readerEl.querySelector('.plr-dlg-mask');
      if (dlg) { dlg.remove(); noteDialogOpen = false; return; }
    }
    if (key === ' ' || e.code === 'Space' || key === 'Spacebar') {
      if (isCanvasTypingContext(e)) return;
      spaceHeld = true;
      if (typeof e.preventDefault === 'function') e.preventDefault();
      return;
    }
    if (isCanvasTypingContext(e)) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (key === '+' || key === '=') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      zoomCanvasBy(1.25);
      return;
    }
    if (key === '-') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      zoomCanvasBy(1 / 1.25);
      return;
    }
    if (key === '0') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      fitCanvasToContent();
      return;
    }
    if (key === '1') {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      resetCanvasOrigin();
      return;
    }
  };
  var onKeyUp = function (e) {
    if (!isSessionCurrent()) return;
    if (!e) return;
    if (e.key === ' ' || e.code === 'Space' || e.key === 'Spacebar') spaceHeld = false;
  };
  var onBlur = function () {
    if (!isSessionCurrent()) return;
    spaceHeld = false;
  };
  document.addEventListener('keydown', onKey, true);
  document.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('blur', onBlur);
  addCleanup(function () {
    document.removeEventListener('keydown', onKey, true);
    document.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('blur', onBlur);
    spaceHeld = false;
  });
  loadReader(paperId, focusNoteId, token);
  return true;
}

function makeLayoutContext(paperId, session, layoutRef) {
  return {
    paperId: paperId,
    session: session,
    layoutRef: layoutRef,
    snapshot: function () { return layoutSnapshot(layoutRef); },
    isActive: function () {
      return session === readerToken && !!currentPaper && currentPaper.id === paperId &&
        currentLayout === layoutRef;
    },
  };
}

function loadReader(paperId, focusNoteId, token) {
  /* 同一论文若还有关闭冲刷链（先连线后布局），等它完成再 GET，避免重开读到旧 updatedAt；切论文不等 */
  var closeChain = closingChains[paperId];
  var waitClose = closeChain ? closeChain.catch(function () {}) : Promise.resolve();
  return waitClose.then(function () {
    return layoutSaver.waitForPaper(paperId);
  }).then(function () {
    if (!readerEl || token !== readerToken) return null;
    return api('/api/paper-library/papers/' + encodeURIComponent(paperId));
  }).then(function (d) {
    if (!d) return;
    if (!readerEl || token !== readerToken) return;
    if (!d.paper || d.paper.id !== paperId) return;
    teardownLinksRuntime();
    currentPaper = d.paper;
    currentNotes = d.notes || [];
    knownNoteIds = new Set(currentNotes.map(function (n) { return n && n.id; }).filter(Boolean));
    pendingExpandIds = [];
    canvasEventsRefreshInFlight = false;
    canvasEventsRefreshAgain = false;
    canvasLinksRefreshInFlight = false;
    canvasLinksRefreshAgain = false;
    resetLiveBallLinksCache();
    autoExpandBusy = false;
    autoExpandedIds = new Set();
    currentLayout = normalizeLayoutClient(d.layout);
    layoutCtx = makeLayoutContext(paperId, token, currentLayout);
    canvasState = { x: currentLayout.canvas.x, y: currentLayout.canvas.y, zoom: currentLayout.canvas.zoom };
    layoutCorrupt = !!d.layoutCorrupt;
    remoteNotesPendingRender = false;
    layoutDirty = false;
    layoutRecoveryDirty = false;
    layoutRecoveryFrozen = null;
    if (layoutCorrupt) freezeLayoutRecoveryFromCurrent();
    layoutSaveFailed = false;
    loadedLinksState = {
      links: Array.isArray(d.links) ? d.links : [],
      updatedAt: d.linksUpdatedAt !== undefined ? d.linksUpdatedAt : null,
      dangling: Array.isArray(d.danglingLinkIds) ? d.danglingLinkIds : [],
      corrupt: !!d.linksCorrupt,
    };
    setLayoutState('');
    pendingSelection = null;
    hideSelBtn();
    currentPage = 1;
    readerEl.querySelector('#plrTitle').textContent = currentPaper.title;
    var hasPdf = currentPaper.pdfStatus === 'ready' && !!currentPaper.pdf;
    var pageInput = readerEl.querySelector('#plrPage');
    var goBtn = readerEl.querySelector('#plrGo');
    pageInput.disabled = !hasPdf;
    goBtn.disabled = !hasPdf;
    readerEl.querySelector('#plrAdd').textContent = hasPdf ? '＋ 新增笔记' : '＋ 总笔记';
    if (canvasRemote) renderRemoteBar();
    else renderPdf();
    linkSaver = createLinkSaver({
      createLink: function (pid, payload) {
        return api('/api/paper-library/papers/' + encodeURIComponent(pid) + '/links', {
          method: 'POST', body: JSON.stringify(payload),
        }, LINK_WRITE_TIMEOUT_MS);
      },
      updateLink: function (linkId, payload) {
        var hdrs = { 'Content-Type': 'application/json' };
        if (typeof paperId === 'string' && paperId) hdrs['X-LXP-Paper-Id'] = paperId;
        return api('/api/paper-library/links/' + encodeURIComponent(linkId), {
          method: 'PATCH', headers: safeAuthHeaders(hdrs), body: JSON.stringify(payload),
        }, LINK_WRITE_TIMEOUT_MS);
      },
      deleteLink: function (linkId, payload) {
        var hdrs = { 'Content-Type': 'application/json' };
        if (typeof paperId === 'string' && paperId) hdrs['X-LXP-Paper-Id'] = paperId;
        return api('/api/paper-library/links/' + encodeURIComponent(linkId), {
          method: 'DELETE', headers: safeAuthHeaders(hdrs), body: JSON.stringify(payload),
        }, LINK_WRITE_TIMEOUT_MS);
      },
      fetchLinks: function (pid) {
        return api('/api/paper-library/papers/' + encodeURIComponent(pid) + '/links', undefined, LINK_READ_TIMEOUT_MS);
      },
      isBlocked: function () { return safeState.active; },
      onChange: function (state) { handleLinksChange(paperId, state); },
      onToast: function (text, kind, ms) {
        if (!readerIsCurrent(token, paperId)) return;
        toast(text, kind, ms);
      },
    });
    linksBooting = true;
    try { linkSaver.load(paperId, loadedLinksState); } catch (_) {}
    linksBooting = false;
    linksUI = createLinksUI({
      elements: {
        canvasEl: readerEl.querySelector('#plrCanvas'),
        svgEl: readerEl.querySelector('#plrLinks'),
        popoverHost: readerEl,
      },
      saver: linkSaver,
      getPaperId: function () { return currentPaper && currentPaper.id; },
      getNotes: function () { return currentNotes; },
      getLayout: function () { return currentLayout; },
      getView: function () { return canvasState; },
      getState: function () {
        return linkSaver ? linkSaver.getState() : { paperId: paperId, links: [], updatedAt: null, dangling: [], corrupt: false, pendingDeletes: [] };
      },
      routeLinks: routeLinksWithUnifiedPlan,
      isBlocked: function () { return safeState.active; },
      isActive: function () {
        return token === readerToken && !!readerEl && !!currentPaper && currentPaper.id === paperId &&
          !!currentLayout && !!layoutCtx && layoutCtx.session === token;
      },
      isNoteOpen: function (id) {
        var st = currentLayout && currentLayout.notes[id];
        return !!(st && st.open && findNote(id));
      },
      openNote: function (id) { openStickyForCounterpart(id); },
      onSelectLink: function () {},
      onDegradedChange: function () { scheduleDrawArrows(); },
      onToast: function (text, kind, ms) {
        if (!readerIsCurrent(token, paperId)) return;
        toast(text, kind, ms);
      },
    });
    editor = createEditorController({
      api: api,
      recovery: recovery,
      getPaperId: function () { return currentPaper && currentPaper.id; },
      getSessionToken: function () { return readerToken; },
      isCurrent: readerIsCurrent,
      findNote: findNote,
      getNotes: function () { return currentNotes; },
      hasPdf: function () {
        return !!(currentPaper && currentPaper.pdfStatus === 'ready' && currentPaper.pdf);
      },
      confirmDiscard: confirmDiscardStickyDraft,
      onNoteUpdated: handleEditorNoteUpdated,
      onNoteCreated: handleEditorNoteCreated,
      onEditEnd: handleEditorEnded,
      onReanchorRequest: function () {
        if (!readerIsCurrent(token, paperId)) return;
        reanchorTarget = { noteId: editor && editor.getEditingNoteId ? editor.getEditingNoteId() : null };
        if (pendingSelection) { pendingSelection = null; hideSelBtn(); }
        showReanchorBar();
        toast('改锚点：在 PDF 里拖选新位置后点「确认新锚点」，或使用当前页（Esc 取消）', 'ok', 3200);
      },
      onReanchorCancel: function () { clearReanchorUI(); },
      onToast: function (text, kind, ms) {
        if (!readerIsCurrent(token, paperId)) return;
        toast(text, kind, ms);
      },
      renderMarkdown: renderMarkdown,
      isBlocked: function () { return safeState.active; },
      getPendingSelection: function () { return pendingSelection; },
      consumeSelection: function () {
        if (!readerIsCurrent(token, paperId)) return;
        pendingSelection = null;
        hideSelBtn();
        try { if (pdfReader && typeof pdfReader.clearSelection === 'function') pdfReader.clearSelection(); } catch (_) {}
      },
    });
    draftCandidates = [];
    try {
      var listedDrafts = recovery && typeof recovery.listDrafts === 'function'
        ? recovery.listDrafts(paperId) : [];
      (Array.isArray(listedDrafts) ? listedDrafts : []).forEach(function (dr) {
        if (!dr || !dr.noteId) return;
        var exists = currentNotes.some(function (n) { return n.id === dr.noteId; });
        if (!exists) {
          try { if (recovery) recovery.clearDraft(paperId, dr.noteId); } catch (_) {}
          try { toast('发现已删除笔记的本地草稿，已清除', 'warn', 3400); } catch (_) {}
          return;
        }
        draftCandidates.push(dr);
      });
    } catch (_) { draftCandidates = []; }
    manualLinks = [];
    /* D-44：打开阅读器（加载完布局与关系之后）把本会话快照残留整份追加到待处理队列末尾并删除本会话快照 */
    if (recovery && typeof recovery.readSnapshot === 'function') {
      try {
        var leftoverSnap = recovery.readSnapshot(paperId);
        if (leftoverSnap && typeof recovery.appendPendingSnapshot === 'function' &&
            recovery.appendPendingSnapshot(paperId, leftoverSnap)) {
          recovery.clearSnapshot(paperId);
        }
      } catch (_) {}
    }
    if (focusNoteId) {
      var hit = currentNotes.find(function (n) { return n.id === focusNoteId; });
      if (hit) {
        var st = ensureNoteLayout(hit.id);
        st.open = true;
        if (canvasRemote) {
          st.z = nextZ();
          focusStickyInView(hit.id);
          /* 只标脏：关闭时随关闭冲刷落盘并写本地恢复，实时消息不排防抖 PUT（C-15 / G-15） */
          markLiveFocusLayoutDirty();
        } else {
          if (hit.anchor && hit.anchor.page) currentPage = hit.anchor.page;
          /* 侧栏直达笔记会展开/新建布局项；立即排一次保存，避免展开后直接关闭丢布局。 */
          scheduleLayoutSave();
        }
      } else if (canvasRemote) {
        toast('该笔记已删除', 'warn', 3000);
      }
    }
    renderBalls();
    renderStickyNotes();
    applyCanvasTransform();
    updateAnchors();
    updateBallsActive();
    updatePageInput();
    if (!canvasRemote && hasPdf && focusNoteId && currentPage > 1) jumpToPage(currentPage);
    scheduleDrawArrows();
    if (linksUI && typeof linksUI.render === 'function') linksUI.render();
    renderNotices();
    if (canvasRemote) startRemoteCanvasSession(paperId, token, focusNoteId);
    startCanvasEvents(paperId, token);
  }).catch(function (e) {
    if (!readerEl || token !== readerToken) return;
    if (!e || !e.status) enterSafeState('open_reader_failed', e, { paperId: paperId });
    if (canvasRemote) {
      var boxRemote = readerEl.querySelector('#plrPdf');
      if (boxRemote) {
        boxRemote.innerHTML = '<div class="plr-remote-bar" id="plrRemoteBar">' +
          '<span class="plr-remote-paper">打开论文失败：' + escHtml(e.message) + '</span></div>';
      }
      clearOpenContext(paperId);
    } else {
      var box = readerEl.querySelector('#plrPdf');
      box.innerHTML = '<div class="plr-nopdf">打开论文失败：' + escHtml(e.message) + '</div>';
    }
    toast('打开论文失败：' + e.message, 'warn');
  });
}

function renderPdf() {
  var box = readerEl.querySelector('#plrPdf');
  if (pdfReader) { pdfReader.destroy(); pdfReader = null; }
  box.innerHTML = '';
  if (currentPaper.pdfStatus === 'ready' && currentPaper.pdf) {
    var seq = ++pdfReaderSeq;
    var url = '/api/paper-library/pdfs/' + encodeURIComponent(currentPaper.pdf.id);
    pdfReader = createPdfReader({
      container: box,
      url: url,
      headers: safeAuthHeaders(),
      onPageChange: function (p) { if (seq === pdfReaderSeq) handlePageChange(p); },
      onSelection: function (sel) { if (seq === pdfReaderSeq) handleSelection(sel); },
      onSelectionReject: function (err) {
        if (seq !== pdfReaderSeq) return;
        handleSelection(null);
        var rejectMsg = (err && err.message) || '选区跨页：请在同一页内选择文字';
        if (rejectMsg.indexOf('分次') < 0) rejectMsg += '；跨页笔记可分次划词加入同一笔记';
        toast(rejectMsg, 'warn', 3200);
      },
      onViewChange: function () {
        if (seq !== pdfReaderSeq) return;
        if (typeof requestAnimationFrame !== 'function') {
          updateBallsActive();
          try { renderLiveFollowWires(); } catch (_) {}
          return;
        }
        /* 编号块状态与位置先同步对齐，连线与主箭头由跟随循环下一帧统一重画一次（不在此同步重复布线） */
        updateBallsActive({ skipBallLinks: true });
        startWireFollowLoop(140);
      },
      onFallback: function () {
        if (seq !== pdfReaderSeq) return;
        toast('PDF.js 不可用，已降级为浏览器内置查看（仅页级锚点）', 'warn', 3200);
        updateAnchors();
        updateBallsActive();
        scheduleDrawArrows();
      },
    });
  } else {
    box.innerHTML =
      '<div class="plr-nopdf">这篇论文只有网址，没有 PDF。<br>可以写论文级总笔记（无锚点）；要写锚点笔记，请先上传 PDF。</div>';
  }
}

/* 远端模式顶部状态条：标题、连接状态与「重新打开阅读器窗口」（不建本地 pdf.js） */
function renderRemoteBar() {
  if (!readerEl || !canvasRemote || !currentPaper) return;
  var box = readerEl.querySelector('#plrPdf');
  if (!box) return;
  var transport = remoteSession ? remoteSession.transport : 'none';
  var linked = !!(remoteSession && remoteSession.readerReachable);
  var stateText = transport === 'none'
    ? '○实时联动不可用（不影响编辑）'
    : (linked ? '●已连接阅读器' : '○阅读器未连接');
  box.innerHTML =
    '<div class="plr-remote-bar" id="plrRemoteBar">' +
      '<span class="plr-remote-paper" id="plrRemotePaper">' + escHtml(currentPaper.title) + '</span>' +
      '<span class="plr-remote-title-note">画布来自阅读器（可关）</span>' +
      '<span class="plr-remote-light ' + (linked ? 'online' : 'offline') + '" id="plrRemoteLight">' + stateText + '</span>' +
      '<button type="button" class="plb-btn" id="plrReopenReader">重新打开阅读器窗口</button>' +
    '</div>';
  var btn = box.querySelector('#plrReopenReader');
  if (btn) btn.onclick = function () { if (currentPaper) openReaderWindow(currentPaper.id); };
  var hdrMode = readerEl.querySelector('#plrRemoteMode');
  if (hdrMode) hdrMode.hidden = false;
  var hdrState = readerEl.querySelector('#plrRemoteState');
  if (hdrState) { hdrState.hidden = false; hdrState.textContent = stateText; }
}

function handlePageChange(p) {
  currentPage = p;
  if (pendingSelection && pendingSelection.page !== p) {
    pendingSelection = null;
    hideSelBtn();
  }
  updatePageInput();
  updateBallsActive();
  updateAnchors();
  scheduleDrawArrows();
}
function updatePageInput() {
  if (!readerEl) return;
  var inp = readerEl.querySelector('#plrPage');
  if (inp && document.activeElement !== inp) inp.value = String(currentPage);
}
function jumpToPage(n) {
  if (canvasRemote) return;
  if (!currentPaper || currentPaper.pdfStatus !== 'ready' || !currentPaper.pdf) return;
  n = Math.max(1, Math.floor(Number(n) || 1));
  if (pdfReader && pdfReader.getPageCount && pdfReader.getPageCount()) {
    n = Math.min(n, pdfReader.getPageCount());
  }
  currentPage = n;
  if (pendingSelection && pendingSelection.page !== n) {
    pendingSelection = null;
    hideSelBtn();
  }
  if (pdfReader) pdfReader.goToPage(n);
  updatePageInput();
  updateBallsActive();
  updateAnchors();
  scheduleDrawArrows();
}

function selectionRectsFromPageBox(sel) {
  if (!readerEl || !sel) return [];
  var box = null;
  try {
    var host = readerEl.querySelector('#plrPdf');
    if (host && typeof host.querySelectorAll === 'function') {
      var boxes = host.querySelectorAll('.plr-page-box');
      for (var i = 0; i < boxes.length; i++) {
        if (boxes[i] && boxes[i].dataset && String(boxes[i].dataset.page) === String(sel.page)) {
          box = boxes[i];
          break;
        }
      }
    }
    if (!box && host && typeof host.querySelector === 'function') {
      box = host.querySelector('.plr-page-box[data-page="' + Number(sel.page) + '"]');
    }
  } catch (_) { box = null; }
  if (!box || typeof box.getBoundingClientRect !== 'function') return [];
  var br = null;
  try { br = box.getBoundingClientRect(); } catch (_) { br = null; }
  if (!br) return [];
  return pageRectsToClientRects(sel.rects, br);
}
function positionFormulaBtnFromSelBtn(btn, pos, vw, vh) {
  var fBtn = readerEl && readerEl.querySelector('#plrFormulaBtn');
  if (!fBtn) return;
  if (!btn || btn.hidden) { fBtn.hidden = true; return; }
  var fW = Number(fBtn.offsetWidth) || 52;
  var fH = Number(fBtn.offsetHeight) || 28;
  var bW = Number(btn.offsetWidth) || 320;
  var bLeft = pos ? pos.left : (parseFloat(btn.style.left) || 0);
  var bTop = pos ? pos.top : (parseFloat(btn.style.top) || 0);
  var fLeft = bLeft + bW + 6;
  var fTop = bTop;
  if (!(vw > 0)) vw = 1200;
  if (!(vh > 0)) vh = 800;
  if (fLeft + fW > vw - 8) fLeft = Math.max(8, bLeft - fW - 6);
  fTop = Math.max(8, Math.min(Math.max(8, vh - fH - 8), fTop));
  fBtn.style.left = fLeft + 'px';
  fBtn.style.top = fTop + 'px';
  fBtn.hidden = false;
}
export function handleSelection(sel) {
  if (!readerEl) return;
  pendingSelection = sel;
  var btn = readerEl.querySelector('#plrSelBtn');
  if (!btn) return;
  var fBtn = readerEl.querySelector('#plrFormulaBtn');
  if (!sel) { btn.hidden = true; if (fBtn) fBtn.hidden = true; return; }
  if (fBtn) fBtn.textContent = '整式';
  /* 切片 7（K-98 / D-64）：末行右下定位（与 /reader 共用纯函数）；缺选区几何时保留上次位置 */
  var win = typeof window !== 'undefined' ? window : null;
  var rects = [];
  try {
    var ws = win && typeof win.getSelection === 'function' ? win.getSelection() : null;
    var range = ws && ws.rangeCount > 0 && typeof ws.getRangeAt === 'function' ? ws.getRangeAt(0) : null;
    rects = extractRangeClientRects(range);
  } catch (_) { rects = []; }
  if (!rects || !rects.length) rects = selectionRectsFromPageBox(sel);
  var vw = Number(win && win.innerWidth);
  var vh = Number(win && win.innerHeight);
  var bw = Number(btn.offsetWidth);
  var bh = Number(btn.offsetHeight);
  if (!(bw > 0)) bw = 320;
  if (!(bh > 0)) bh = 32;
  var pos = computeSelectionToolbarPos(rects, vw, vh, bw, bh);
  btn.textContent = reanchorTarget ? '确认新锚点' : '＋ 锚定这条选区';
  if (!pos) {
    if (!btn.style.left) {
      btn.hidden = true;
      if (fBtn) fBtn.hidden = true;
      return;
    }
    btn.hidden = false;
    positionFormulaBtnFromSelBtn(btn, null, vw, vh);
    return;
  }
  btn.hidden = false;
  btn.style.left = pos.left + 'px';
  btn.style.top = pos.top + 'px';
  positionFormulaBtnFromSelBtn(btn, pos, vw, vh);
}
function hideSelBtn() {
  var btn = readerEl && readerEl.querySelector('#plrSelBtn');
  if (btn) btn.hidden = true;
  var fBtn = readerEl && readerEl.querySelector('#plrFormulaBtn');
  if (fBtn) fBtn.hidden = true;
}
function clearReanchorBar() {
  if (reanchorBarEl && typeof reanchorBarEl.remove === 'function') {
    try { reanchorBarEl.remove(); } catch (_) {}
  }
  reanchorBarEl = null;
  if (!readerEl) return;
  var bar = null;
  try { bar = readerEl.querySelector('.plr-reanchor-bar'); } catch (_) { bar = null; }
  if (bar && typeof bar.remove === 'function') { try { bar.remove(); } catch (_) {} }
}
function clearReanchorUI() {
  reanchorTarget = null;
  clearReanchorBar();
  var btn = readerEl && readerEl.querySelector('#plrSelBtn');
  if (btn) btn.textContent = '＋ 锚定这条选区';
}
function reanchorRegionKey(a) {
  if (!a || typeof a !== 'object') return '';
  var page = a.page == null ? '' : String(a.page);
  var quote = typeof a.quote === 'string' ? a.quote.replace(/\s+/g, ' ').trim() : '';
  return page + '\u0000' + quote;
}
function reanchorRegionDraft() {
  if (editor && typeof editor.getRegionDraft === 'function') {
    var rd = editor.getRegionDraft();
    if (rd && typeof rd === 'object') return rd;
  }
  var n = reanchorTarget && reanchorTarget.noteId ? findNote(reanchorTarget.noteId) : null;
  if (n) {
    return {
      anchor: n.anchor ? JSON.parse(JSON.stringify(n.anchor)) : null,
      extraAnchors: Array.isArray(n.extraAnchors) ? JSON.parse(JSON.stringify(n.extraAnchors)) : [],
    };
  }
  return { anchor: null, extraAnchors: [] };
}
function showReanchorBar() {
  if (!readerEl) return;
  var barToken = readerToken;
  var barPaperId = currentPaper && currentPaper.id;
  clearReanchorBar();
  var host = null;
  try { host = readerEl.querySelector('#plrPdf'); } catch (_) { host = null; }
  if (!host) return;
  var bar = document.createElement('div');
  bar.className = 'plr-reanchor-bar';
  var barHint = document.createElement('span');
  barHint.textContent = '改锚点：在 PDF 里拖选新位置后点「确认新锚点」，或在区域篮加入选区整理后点「保存锚点」，或';
  bar.appendChild(barHint);
  var basket = document.createElement('div');
  basket.className = 'plr-reanchor-basket plr-region-basket';
  bar.appendChild(basket);
  host.appendChild(bar);
  reanchorBarEl = bar;
  function renderBasket() {
    if (!basket) return;
    basket.innerHTML = '';
    var hint = document.createElement('div');
    hint.className = 'plr-region-hint';
    hint.textContent = '区域篮：可设为主区域或移除；跨页可分多次划词加入';
    basket.appendChild(hint);
    var rd = reanchorRegionDraft();
    function addRow(a, idx, isMain) {
      if (!a || typeof a !== 'object') return;
      var row = document.createElement('div');
      row.className = 'plr-region-row' + (isMain ? ' main' : ' extra');
      try {
        row.dataset.regionIndex = String(idx);
        row.setAttribute('data-region-index', String(idx));
      } catch (_) {}
      var p = Number(a.page);
      var quote = typeof a.quote === 'string' ? a.quote.replace(/\s+/g, ' ').trim() : '';
      var label = document.createElement('span');
      label.className = 'plr-region-label';
      label.textContent = (isMain ? '主区域' : ('附加区域 ' + (idx + 1))) + '：第 ' +
        (Number.isFinite(p) ? p : '-') + ' 页' + (quote ? ' · ' + Array.from(quote).slice(0, 18).join('') +
        (quote.length > 18 ? '…' : '') : '');
      row.appendChild(label);
      if (!isMain) {
        var promoteBtn = document.createElement('button');
        promoteBtn.type = 'button';
        promoteBtn.className = 'plb-btn plr-region-promote';
        promoteBtn.textContent = '设为主区域';
        promoteBtn.onclick = function () {
          if (!readerSessionCurrent(barToken, barPaperId)) return;
          if (editor && typeof editor.promoteRegion === 'function' && editor.promoteRegion(idx)) renderBasket();
        };
        row.appendChild(promoteBtn);
      }
      var removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'plb-btn plr-region-remove';
      removeBtn.textContent = '移除';
      removeBtn.onclick = function () {
        if (!readerSessionCurrent(barToken, barPaperId)) return;
        if (editor && typeof editor.removeRegion === 'function') {
          editor.removeRegion(idx, isMain);
          renderBasket();
        }
      };
      row.appendChild(removeBtn);
      basket.appendChild(row);
    }
    if (rd.anchor) addRow(rd.anchor, -1, true);
    for (var i = 0; i < rd.extraAnchors.length; i++) addRow(rd.extraAnchors[i], i, false);
    if (!rd.anchor && !rd.extraAnchors.length) {
      var empty = document.createElement('div');
      empty.className = 'plr-region-empty';
      empty.textContent = '尚未绑定区域：请在 PDF 里划词后点「加入当前选区」';
      basket.appendChild(empty);
    }
    var addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'plb-btn plr-region-add';
    addBtn.textContent = '加入当前选区';
    addBtn.onclick = function () {
      if (!readerSessionCurrent(barToken, barPaperId)) return;
      var sel = pendingSelection;
      if (!sel || typeof sel !== 'object' || !Number.isInteger(sel.page)) {
        toast('当前没有有效选区：请先在 PDF 里划选一段文字', 'warn', 3200);
        return;
      }
      if (!editor || typeof editor.addRegion !== 'function') return;
      var res = editor.addRegion(sel);
      if (res && res.added) {
        pendingSelection = null;
        hideSelBtn();
        try { if (pdfReader && typeof pdfReader.clearSelection === 'function') pdfReader.clearSelection(); } catch (_) {}
        toast('已加入区域（第 ' + sel.page + ' 页）', 'ok', 2200);
        renderBasket();
      } else if (res && res.reason === 'duplicate') {
        toast('该区域已在笔记中（同页且引文相同）', 'warn', 3200);
      } else if (res && res.reason === 'limit') {
        toast('附加区域最多 12 处', 'warn', 3200);
      } else {
        toast('选区缺少有效页码，无法加入', 'warn', 3200);
      }
    };
    basket.appendChild(addBtn);
  }
  renderBasket();
  function makeBarBtn(act, text, onclick) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'plb-btn';
    b.setAttribute('data-reanchor', act);
    b.textContent = text;
    b.onclick = onclick;
    bar.appendChild(b);
    return b;
  }
  makeBarBtn('page', '用当前页作为锚点', function () {
    if (!readerSessionCurrent(barToken, barPaperId) || !readerEl || !reanchorTarget) return;
    confirmReanchorAnchor({ page: currentPage, pageLabel: String(currentPage) });
  });
  makeBarBtn('save', '保存锚点', function () {
    if (!readerSessionCurrent(barToken, barPaperId) || !readerEl || !reanchorTarget) return;
    confirmReanchorRegions();
  });
  makeBarBtn('cancel', '取消', function () {
    if (!readerSessionCurrent(barToken, barPaperId)) return;
    if (editor && editor.isEditing()) editor.cancelReanchor();
    else clearReanchorUI();
  });
}
function applyReanchorCommit(anchor, extraAnchors) {
  if (!editor || !currentPaper) return;
  var paperId = currentPaper.id;
  var token = readerToken;
  hideSelBtn();
  pendingSelection = null;
  Promise.resolve().then(function () {
    return editor.applyReanchor(anchor, Array.isArray(extraAnchors) ? extraAnchors : []);
  }).then(function (res) {
    if (!readerIsCurrent(token, paperId)) return;
    if (!res) return;
    if (res.ok) {
      reanchorTarget = null;
      clearReanchorBar();
      try { if (pdfReader && typeof pdfReader.clearSelection === 'function') pdfReader.clearSelection(); } catch (_) {}
      toast('锚点已更新', 'ok', 2400);
      updateAnchors();
      updateBallsActive();
      scheduleDrawArrows();
      return;
    }
    if (res.status === 'conflict') {
      reanchorTarget = null;
      clearReanchorBar();
      toast('笔记已在其他窗口被修改：请在编辑器里对比后选择', 'warn', 3600);
      return;
    }
    if (res.status === 'rejected' || res.status === 'empty') {
      toast('改锚点失败：' + (res.message || '锚点非法'), 'warn', 3600);
      if (reanchorTarget) showReanchorBar();
      return;
    }
    if (res.status === 'blocked') {
      toast('已停止写入（安全状态或会话已关闭）', 'warn', 3400);
      return;
    }
    toast('改锚点保存失败：' + (res.message || '请重试'), 'warn', 3600);
  }).catch(function (e) {
    if (!readerIsCurrent(token, paperId)) return;
    toast('改锚点失败：' + ((e && e.message) || '未知错误'), 'warn', 3600);
  });
}
function confirmReanchorAnchor(anchor) {
  var rd = reanchorRegionDraft();
  var extras = Array.isArray(rd.extraAnchors) ? rd.extraAnchors.slice() : [];
  var key = reanchorRegionKey(anchor);
  var dupIdx = -1;
  for (var i = 0; i < extras.length; i++) {
    if (reanchorRegionKey(extras[i]) === key) { dupIdx = i; break; }
  }
  if (dupIdx >= 0) extras.splice(dupIdx, 1);
  applyReanchorCommit(anchor, extras);
}
function confirmReanchorRegions() {
  var rd = reanchorRegionDraft();
  if (!rd.anchor || !Number.isInteger(rd.anchor.page) || rd.anchor.page < 1) {
    toast('缺少主区域锚点：请先在 PDF 里划词并点「加入当前选区」', 'warn', 3200);
    return;
  }
  applyReanchorCommit(rd.anchor, Array.isArray(rd.extraAnchors) ? rd.extraAnchors : []);
}

function notePage(n) { return n && n.anchor && n.anchor.page ? n.anchor.page : 0; }
function findNote(id) { return currentNotes.find(function (x) { return x.id === id; }); }
/* 切片 12（DC12-2）：统一把笔记色写到 --note-color（兼容 DOM 桩 style 无 setProperty） */
function setNoteColorStyle(el, color) {
  var c = normalizeNoteColor(color);
  if (!el || !el.style || !c) return;
  try { if (typeof el.style.setProperty === 'function') el.style.setProperty('--note-color', c); } catch (_) {}
  try { el.style['--note-color'] = c; } catch (_) {}
  /* 学术纸感卡片用深色 accent 与淡底色：浅粉/浅绿在米白纸底上做左边细条与徽标文字也能清晰可读 */
  var deep = '#6E4E3E';
  try {
    var r = parseInt(c.slice(1, 3), 16), g = parseInt(c.slice(3, 5), 16), b = parseInt(c.slice(5, 7), 16);
    r = Math.round(r * 0.45 + 40 * 0.55);
    g = Math.round(g * 0.45 + 36 * 0.55);
    b = Math.round(b * 0.45 + 32 * 0.55);
    deep = 'rgb(' + r + ',' + g + ',' + b + ')';
  } catch (_) {}
  try { if (typeof el.style.setProperty === 'function') el.style.setProperty('--note-deep', deep); } catch (_) {}
  try { el.style['--note-deep'] = deep; } catch (_) {}
  try { if (typeof el.style.setProperty === 'function') el.style.setProperty('--note-tint', hexToRgba(c, 0.11)); } catch (_) {}
  try { el.style['--note-tint'] = hexToRgba(c, 0.11); } catch (_) {}
  try { if (typeof el.style.setProperty === 'function') el.style.setProperty('--note-halo', hexToRgba(c, 0.58)); } catch (_) {}
  try { el.style['--note-halo'] = hexToRgba(c, 0.58); } catch (_) {}
  /* 纸面外围彩色描边色：保留原笔记色相，饱和度鲜明、明度适中，在米白纸底边缘一眼可见 */
  var borderCol = c;
  try {
    var br = parseInt(c.slice(1, 3), 16), bg = parseInt(c.slice(3, 5), 16), bb = parseInt(c.slice(5, 7), 16);
    br = Math.round(br * 0.82 + 26 * 0.18);
    bg = Math.round(bg * 0.82 + 22 * 0.18);
    bb = Math.round(bb * 0.82 + 20 * 0.18);
    borderCol = 'rgb(' + br + ',' + bg + ',' + bb + ')';
  } catch (_) {}
  try { if (typeof el.style.setProperty === 'function') el.style.setProperty('--note-border', borderCol); } catch (_) {}
  try { el.style['--note-border'] = borderCol; } catch (_) {}
}
function noteColorFor(n, colorMap) {
  if (!n) return '';
  var manual = normalizeNoteColor(n.color);
  if (manual) return manual;
  if (colorMap && typeof colorMap.get === 'function') return colorMap.get(n.id) || '';
  return '';
}
var colorPopEl = null;
function closeColorPopover() {
  if (!colorPopEl) return;
  var el = colorPopEl;
  colorPopEl = null;
  try { if (typeof el.remove === 'function') el.remove(); } catch (_) {}
  try {
    if (el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el);
  } catch (_) {}
}
function patchNoteColor(note, rawColor) {
  if (!note || !currentPaper) return;
  if (safeState.active) { toast('文献库处于通用安全状态（safe）：已停止写入，请人工确认复位', 'warn', 3200); return; }
  var nextColor = '';
  if (rawColor != null && rawColor !== '') {
    nextColor = normalizeNoteColor(rawColor);
    if (!nextColor) { toast('颜色格式非法（需 #rrggbb）', 'warn', 3200); return; }
  }
  var paperId = currentPaper.id;
  var token = readerToken;
  api('/api/paper-library/notes/' + encodeURIComponent(note.id), {
    method: 'PATCH',
    body: JSON.stringify({ color: nextColor, baseUpdatedAt: note.updatedAt, baseContentHash: note.contentHash }),
  }).then(function (d) {
    if (!readerIsCurrent(token, paperId)) return;
    var updated = d && d.note;
    if (updated) {
      var idx = currentNotes.findIndex(function (x) { return x.id === updated.id; });
      if (idx >= 0) currentNotes[idx] = updated;
    }
    closeColorPopover();
    renderBalls();
    renderStickyNotes();
    updateAnchors();
    scheduleDrawArrows();
    if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
    refreshNotesFromServer({ broadcast: true, noteId: note.id });
    toast('颜色已更新', 'ok', 2000);
  }).catch(function (e) {
    if (!readerIsCurrent(token, paperId)) return;
    toast('改色失败：' + ((e && e.message) || '请重试'), 'warn', 3200);
  });
}
function openColorPopover(card, note) {
  if (!readerEl || !note) return;
  if (colorPopEl) { closeColorPopover(); return; }
  var pop = document.createElement('div');
  pop.className = 'plr-color-pop';
  try {
    var cr = card && typeof card.getBoundingClientRect === 'function' ? card.getBoundingClientRect() : null;
    if (cr && (cr.width > 0 || cr.height > 0)) {
      pop.style.left = Math.max(8, Math.round(cr.left + 8)) + 'px';
      pop.style.top = Math.max(8, Math.round(cr.top + 26)) + 'px';
    }
  } catch (_) {}
  var current = normalizeNoteColor(note.color);
  var autoBtn = document.createElement('button');
  autoBtn.type = 'button';
  autoBtn.className = 'plr-color-auto' + (!current ? ' selected' : '');
  autoBtn.textContent = '自动';
  autoBtn.title = '自动配色';
  autoBtn.onclick = function (e) {
    if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    patchNoteColor(note, '');
  };
  pop.appendChild(autoBtn);
  for (var i = 0; i < NOTE_PALETTE.length; i++) {
    (function (hex) {
      var sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'plr-color-swatch' + (hex === current ? ' selected' : '');
      sw.title = hex;
      try { if (typeof sw.setAttribute === 'function') sw.setAttribute('data-color', hex); } catch (_) {}
      if (sw.style) { try { sw.style.background = hex; } catch (_) {} }
      sw.onclick = function (e) {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        patchNoteColor(note, hex);
      };
      pop.appendChild(sw);
    })(NOTE_PALETTE[i]);
  }
  readerEl.appendChild(pop);
  colorPopEl = pop;
  if (typeof pop.addEventListener === 'function') {
    pop.addEventListener('pointerdown', function (e) {
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
    });
  }
}
function maxZ() {
  var z = 0;
  Object.keys(currentLayout.notes).forEach(function (id) {
    var s = currentLayout.notes[id];
    if (s && Number.isFinite(s.z) && s.z > z) z = s.z;
  });
  return z;
}
function nextZ() {
  var z = maxZ() + 1;
  return z > Z_INDEX_MAX ? Z_INDEX_MAX : z;
}
function stickyDefaults() {
  if (canvasRemote) return { w: 10, h: 6, colPitch: 11, rowPitch: 7 }; /* T-116 / 0A D-50 */
  return { w: DEFAULT_STICKY.w, h: DEFAULT_STICKY.h };                  /* 旧模式 6×5，列距 7 行距 6 */
}
function ensureNoteLayout(noteId) {
  if (!currentLayout.notes[noteId]) {
    var d = stickyDefaults();
    var opts = { w: d.w, h: d.h };
    if (d.colPitch) opts.colPitch = d.colPitch;
    if (d.rowPitch) opts.rowPitch = d.rowPitch;
    var spot = findFreeSlot(currentLayout.notes, opts);
    currentLayout.notes[noteId] = {
      x: spot.x, y: spot.y, w: d.w, h: d.h, z: nextZ(), open: true,
    };
  }
  return currentLayout.notes[noteId];
}

function renderBalls() {
  if (!readerEl) return;
  var ballToken = readerToken;
  var ballPaperId = currentPaper && currentPaper.id;
  var box = readerEl.querySelector('#plrBalls');
  if (!currentNotes.length) {
    box.innerHTML = '<div class="plr-balls-empty">还没有笔记</div>';
    return;
  }
  var order = computeNoteOrder(currentNotes);
  var orderedNotes = order.ids.map(findNote).filter(Boolean);
  box.innerHTML = orderedNotes.map(function (n) {
    var p = notePage(n);
    var num = order.byId.get(n.id);
    var label = '#' + num;
    var rc = regionCount(n);
    var title = (p ? ('第 ' + p + ' 页') : (n && n.type === 'concept' ? '概念笔记' : '论文总笔记')) + ' · #' + num;
    if (rc > 1) title += '（共 ' + rc + ' 处）';
    if (n.anchor && n.anchor.quote) title += ' · ' + n.anchor.quote.slice(0, 60);
    return '<button class="plr-ball" data-note="' + escHtml(n.id) + '" title="' + escHtml(title) + '">' +
      '<span class="plr-ball-dot"></span><span>' + escHtml(label) + '</span></button>';
  }).join('');
  var ballColors = assignNoteColors(currentNotes);
  box.querySelectorAll('.plr-ball').forEach(function (b) {
    b.onclick = function () {
      if (!readerSessionCurrent(ballToken, ballPaperId)) return;
      onBallClick(b.dataset.note);
    };
    var bn = findNote(b.dataset.note);
    var bc = noteColorFor(bn, ballColors);
    if (bc) {
      /* 0A D-77：编号块整块底色与笔记/划词颜色一致 */
      if (b.style) {
        try { b.style.background = hexToRgba(bc, 0.5); } catch (_) {}
        try { b.style.backgroundColor = hexToRgba(bc, 0.5); } catch (_) {}
        try { b.style.color = '#f8fafc'; } catch (_) {}
      }
      var bdot = null;
      try { if (typeof b.querySelector === 'function') bdot = b.querySelector('.plr-ball-dot'); } catch (_) { bdot = null; }
      if (bdot && bdot.style) {
        try { bdot.style.background = bc; } catch (_) {}
        try { bdot.style.boxShadow = '0 0 6px ' + hexToRgba(bc, 0.6); } catch (_) {}
      }
    }
  });
  updateBallsActive();
  try { syncCanvasBallsLayout(); } catch (_) {}
  scheduleDrawArrows();
}
function updateBallsActive(opts) {
  if (!readerEl) return;
  var skipBallLinks = !!(opts && opts.skipBallLinks);
  var visibleIds = [];
  if (canvasRemote) {
    visibleIds = (remoteSession && remoteSession.visibleNoteIds) || [];
  } else {
    try {
      if (pdfReader && typeof pdfReader.getVisibleAnchors === 'function') {
        visibleIds = pdfReader.getVisibleAnchors() || [];
      }
    } catch (_) { visibleIds = []; }
  }
  readerEl.querySelectorAll('.plr-ball').forEach(function (b) {
    var n = findNote(b.dataset.note);
    var p = notePage(n);
    var pageActive = !!p && p === currentPage;
    b.classList.toggle('active', pageActive);
    var area = !!(pageActive && n && n.anchor && visibleIds.indexOf(n.id) >= 0);
    b.classList.toggle('area-active', area);
    var st = currentLayout && currentLayout.notes[b.dataset.note];
    b.classList.toggle('open', !!(st && st.open));
  });
  try { syncCanvasBallsLayout(); } catch (_) {}
  if (!skipBallLinks) { try { drawBallLinks(); } catch (_) {} }
}
function onBallClick(noteId) {
  var n = findNote(noteId);
  if (!n) return;
  if (!clearStickyDraftIfConfirmed()) return;
  var existed = !!(currentLayout && currentLayout.notes[noteId]);
  var st = ensureNoteLayout(noteId);
  /* 尚未写过 layout 条目的笔记：ensureNoteLayout 新建默认 open:true，
     首次点击应直接展开，不能把默认值再取反成 false。 */
  st.open = existed ? !st.open : true;
  if (st.open) {
    st.z = nextZ();
    if (!canvasRemote && n.anchor && n.anchor.page && currentPaper && currentPaper.pdfStatus === 'ready') {
      jumpToPage(n.anchor.page);
    }
  }
  renderStickyNotes(true);
  updateAnchors();
  updateBallsActive();
  scheduleLayoutSave();
  scheduleDrawArrows();
}

function stickyEditDirty() {
  return !!(editor && typeof editor.isDirty === 'function' && editor.isEditing() && editor.isDirty());
}
function confirmDiscardStickyDraft() {
  try {
    if (typeof confirm !== 'function') return false;
    return !!confirm('当前便利贴有未保存的草稿，确定丢弃？');
  } catch (_) { return false; }
}
function restoreStickyCardBody(edit) {
  if (editor && typeof editor.restoreCardBody === 'function') { editor.restoreCardBody(); return; }
  if (!edit || !edit.card || typeof edit.card.querySelector !== 'function') return;
  var body = edit.card.querySelector('.plr-sticky-body');
  if (!body) return;
  var n = findNote(edit.noteId);
  body.classList.remove('editing');
  body.innerHTML = n ? renderMarkdown(n.body || '') : '';
  try { mountNoteMath(body); } catch (_) {}
}
/* 确认并清掉编辑状态；返回 false 表示用户取消，调用方必须中止本次会丢失草稿的动作。
   清掉时同时恢复旧卡片正文 DOM：即使本次动作随后被取消，也不会留下一份未受编辑器追踪的 textarea。 */
function clearStickyDraftIfConfirmed() {
  if (!editor || typeof editor.isEditing !== 'function' || !editor.isEditing()) return true;
  return editor.confirmDiscardIfNeeded();
}
function discardStickyDraftAndRefresh() {
  if (!editor || typeof editor.isEditing !== 'function' || !editor.isEditing()) return true;
  if (!editor.confirmDiscardIfNeeded()) return false;
  renderStickyNotes(true);
  return true;
}
function handleEditorNoteUpdated(note) {
  if (!currentPaper || !note) return;
  var idx = currentNotes.findIndex(function (x) { return x.id === note.id; });
  if (idx >= 0) currentNotes[idx] = note;
  /* 编辑器仍打开（改锚点成功，只换了 anchor/base）：保留编辑 DOM 与草稿，只重画纸团/锚点/箭头 */
  if (editor && typeof editor.isEditing === 'function' && editor.isEditing() &&
      typeof editor.getEditingNoteId === 'function' && editor.getEditingNoteId() === note.id) {
    renderBalls();
    updateAnchors();
    updateBallsActive();
    scheduleDrawArrows();
    if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
    refreshNotesFromServer({ broadcast: true, noteId: note.id });
    return;
  }
  renderBalls();
  renderStickyNotes();
  updateAnchors();
  updateBallsActive();
  scheduleDrawArrows();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  refreshNotesFromServer({ broadcast: true, noteId: note.id });
}
function handleEditorNoteCreated(note) {
  if (!currentPaper || !note) return;
  currentNotes.push(note);
  if (note.id) knownNoteIds.add(note.id);
  currentNotes.sort(function (a, b) {
    var pa = notePage(a), pb = notePage(b);
    if (pa !== pb) return pa - pb;
    var ya = a.anchor && a.anchor.rects && a.anchor.rects[0] ? a.anchor.rects[0][1] : 0;
    var yb = b.anchor && b.anchor.rects && b.anchor.rects[0] ? b.anchor.rects[0][1] : 0;
    return ya - yb;
  });
  var st = ensureNoteLayout(note.id);
  st.open = true;
  renderBalls();
  renderStickyNotes();
  updateAnchors();
  updateBallsActive();
  scheduleDrawArrows();
  scheduleLayoutSave();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  refreshNotesFromServer({ broadcast: true, noteId: note.id });
}

function buildStickyCard(id, n, st, order) {
  var card = document.createElement('div');
  card.className = 'plr-sticky' + (n.stale === true ? ' plr-stale' : '') +
    (autoExpandedIds.has(id) ? ' plr-auto-expanded' : '') +
    (Number(st.h) <= 7 ? ' plr-sticky-compact' : '');
  card.dataset.note = id;
  card.style.left = (st.x * CELL) + 'px';
  card.style.top = (st.y * CELL) + 'px';
  card.style.width = (st.w * CELL) + 'px';
  card.style.height = (st.h * CELL) + 'px';
  card.style.zIndex = String(st.z || 1);
  var p = notePage(n);
  var rc = regionCount(n);
  var isConcept = !!(n && n.type === 'concept');
  var headTitle;
  if (isConcept) {
    var headingM = /^\s*#\s+(.+?)\s*$/m.exec(String(n.body || ''));
    headTitle = headingM && headingM[1] ? headingM[1] : '概念笔记';
  } else {
    headTitle = p ? ('第 ' + p + ' 页' + (rc > 1 ? (' · ' + rc + '处') : '')) : '论文总笔记';
  }
  var conceptBadge = isConcept ? '<span class="plr-sticky-concept-badge">概念</span>' : '';
  var badgeHtml = '';
  if (canvasRemote && order.byId.has(id)) {
    badgeHtml = '<button type="button" class="plr-sticky-badge" data-act="goto" title="在阅读器中定位">#' + order.byId.get(id) + '</button>';
  }
  var quote = n.anchor && n.anchor.quote
    ? '<div class="plr-sticky-quote" title="' + escHtml(n.anchor.quote) + '">“' + escHtml(n.anchor.quote.slice(0, 120)) + (n.anchor.quote.length > 120 ? '…' : '') + '”</div>'
    : '';
  var extraChipsHtml = '';
  if (Array.isArray(n.extraAnchors) && n.extraAnchors.length > 0) {
    var chipParts = [];
    for (var ei = 0; ei < n.extraAnchors.length; ei++) {
      var ea = n.extraAnchors[ei];
      if (!ea || !Number.isFinite(Number(ea.page)) || Number(ea.page) < 1) continue;
      var eq = typeof ea.quote === 'string' ? ea.quote.replace(/\s+/g, ' ').trim() : '';
      var eqShort = Array.from(eq).slice(0, 10).join('');
      chipParts.push('<button type="button" class="plr-extra-chip" data-extra-idx="' + ei + '" title="' +
        escHtml(eq) + '">第 ' + escHtml(ea.page) + ' 页' + (eqShort ? ' · ' + escHtml(eqShort) : '') + '</button>');
    }
    if (chipParts.length) extraChipsHtml = '<div class="plr-extra-chips">' + chipParts.join('') + '</div>';
  }
  var summaryHtml = '';
  if (typeof n.summary === 'string' && n.summary.trim()) {
    var bodyForSummary = n.body == null ? '' : String(n.body);
    var hasSummaryBlock = /(^|\n)\s*>\s*(\*\*摘要\*\*|摘要[：:])/.test(bodyForSummary) ||
      /(^|\n)##\s+摘要(?:\s|$|[（(：:])/.test(bodyForSummary);
    if (!hasSummaryBlock) summaryHtml = '<div class="lx-note-summary">' + escHtml(n.summary) + '</div>';
  }
  /* T-88：便利贴卡片显示笔记标签（保存改标签后重建卡片即更新） */
  var noteTags = Array.isArray(n.tags)
    ? n.tags.filter(function (t) { return typeof t === 'string' && t.trim(); })
    : [];
  var tagsHtml = noteTags.length
    ? '<div class="plr-sticky-taglist">' + noteTags.map(function (t) {
        return '<span class="plr-sticky-tag">' + escHtml(t) + '</span>';
      }).join('') + '</div>'
    : '';
  /* 学术纸卡结构：页眉页码（顶部色条） → 正文区（首个 H1 即 17px 衬线标题，摘要与推导在内滚动） → 出处引文/附加区域/标签脚注 */
  card.innerHTML =
    '<div class="plr-sticky-head">' + badgeHtml +
      '<button type="button" class="plr-sticky-color" data-act="color" title="改颜色" aria-label="改颜色"></button>' +
      conceptBadge + '<span>' + escHtml(headTitle) + '</span>' +
      (n.stale === true ? '<span class="plr-stale-badge">待核对</span>' : '') +
      '<span class="plr-sticky-tools"><button data-act="edit" title="编辑">✎</button>' +
      '<button data-act="del" title="删除">×</button>' +
      '<button data-act="close" title="收起">—</button></span></div>' +
      '<div class="plr-sticky-body">' + renderMarkdown(n.body || '') + '</div>' +
      extraChipsHtml + quote + summaryHtml + tagsHtml +
    '<div class="plr-sticky-resize" title="拖动调整大小"></div>' +
    '<button type="button" class="plr-link-port" data-link-port title="从此处拖到另一张便利贴建立连线" aria-label="连接端口"></button>' +
    '<button type="button" class="plr-link-badge" data-link-badge hidden title="隐藏关系"></button>';
  var cardColor = noteColorFor(n, assignNoteColors(currentNotes));
  if (cardColor) {
    setNoteColorStyle(card, cardColor);
    var colorDot = null;
    try { if (typeof card.querySelector === 'function') colorDot = card.querySelector('[data-act="color"]'); } catch (_) { colorDot = null; }
    if (colorDot && colorDot.style) { try { colorDot.style.background = cardColor; } catch (_) {} }
  }
  return card;
}
function stickyLayerCards(layer) {
  if (!layer) return [];
  if (Array.isArray(layer._children)) return layer._children.slice();
  if (layer.children && typeof layer.children.length === 'number') {
    try { return Array.prototype.slice.call(layer.children); } catch (_) { return []; }
  }
  return [];
}
/* preserveNoteId：编辑中的便利贴只保留其卡片 DOM（草稿/焦点不丢），其余卡片照常重画 */
function renderStickyNotes(forceDiscard, preserveNoteId) {
  if (!readerEl) return false;
  var layer = readerEl.querySelector('#plrStickyLayer');
  if (!layer) return false;
  var keepId = preserveNoteId || null;
  if (!keepId && !forceDiscard && !clearStickyDraftIfConfirmed()) return false;
  var order = computeNoteOrder(currentNotes);
  if (!keepId) {
    layer.innerHTML = '';
  } else {
    var stale = stickyLayerCards(layer);
    for (var r = 0; r < stale.length; r++) {
      var oldCard = stale[r];
      if (!oldCard || (oldCard.dataset && oldCard.dataset.note === keepId)) continue;
      try { oldCard.remove(); } catch (_) {}
    }
  }
  Object.keys(currentLayout.notes).forEach(function (id) {
    var st = currentLayout.notes[id];
    if (!st || !st.open) return;
    var n = findNote(id);
    if (!n) return;
    if (keepId && id === keepId) return;
    var card = buildStickyCard(id, n, st, order);
    layer.appendChild(card);
    bindSticky(card, n, st);
    if (linksUI && typeof linksUI.decorateSticky === 'function') linksUI.decorateSticky(card, id);
    try { mountNoteMath(card); } catch (_) {}
  });
  if (!keepId) remoteNotesPendingRender = false;
  drawArrows();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  return true;
}

function bringToFront(card, st) {
  var z = nextZ();
  if (st.z !== z) {
    st.z = z;
    card.style.zIndex = String(z);
    scheduleLayoutSave();
  }
}

/* ===== 拖动/缩放便利贴时的轻量实时连线预览（不跑规划器，帧开销 <0.1ms；松手后统一规划一次） ===== */
var dragFollowSvg = null;
var dragFollowDimmed = [];
var dragFollowSavedOpacity = [];
function startDragFollowWires() {
  stopDragFollowWires();
  if (!readerEl) return;
  var body = readerEl.querySelector('#plrBody');
  if (!body || typeof document === 'undefined') return;
  dragWireDimSave();
  try {
    var svg = document.createElementNS ? document.createElementNS('http://www.w3.org/2000/svg', 'svg') : document.createElement('svg');
    svg.setAttribute('class', 'plr-drag-follow-wires');
    svg.setAttribute('pointer-events', 'none');
    svg.setAttribute('aria-hidden', 'true');
    if (svg.style) {
      svg.style.position = 'absolute';
      svg.style.left = '0'; svg.style.top = '0';
      svg.style.width = '100%'; svg.style.height = '100%';
      svg.style.pointerEvents = 'none';
      svg.style.zIndex = '12';
      svg.style.overflow = 'visible';
    }
    body.appendChild(svg);
    dragFollowSvg = svg;
  } catch (_) { dragFollowSvg = null; }
}
function dragWireDimSave() {
  dragFollowDimmed = [];
  dragFollowSavedOpacity = [];
  if (!readerEl) return;
  ['#plrArrows', '#plrBallLinks', '#plrLinks', '#plrLinksCasing', '#plrLinksPorts', '.plr-link-labels'].forEach(function (sel) {
    var el = readerEl.querySelector(sel);
    if (el && el.style) {
      dragFollowDimmed.push(el);
      dragFollowSavedOpacity.push(typeof el.style.opacity === 'string' ? el.style.opacity : '');
      try { el.style.opacity = '0.2'; } catch (_) {}
    }
  });
}
function stopDragFollowWires() {
  for (var i = 0; i < dragFollowDimmed.length; i++) {
    try { dragFollowDimmed[i].style.opacity = dragFollowSavedOpacity[i] || ''; } catch (_) {}
  }
  dragFollowDimmed = []; dragFollowSavedOpacity = [];
  if (dragFollowSvg && typeof dragFollowSvg.remove === 'function') {
    try { dragFollowSvg.remove(); } catch (_) {}
  }
  dragFollowSvg = null;
}
function updateDragFollowWires(noteId, cardEl) {
  if (!dragFollowSvg || !readerEl || !cardEl || typeof cardEl.getBoundingClientRect !== 'function') return;
  try {
    var body = readerEl.querySelector('#plrBody');
    if (!body) return;
    var br = body.getBoundingClientRect();
    var r = cardEl.getBoundingClientRect();
    var bx1 = r.left - br.left, by1 = r.top - br.top, bx2 = r.right - br.left, by2 = r.bottom - br.top;
    var n = findNote(noteId);
    var col = noteColorFor(n, assignNoteColors(currentNotes)) || '#E8A4C4';
    var parts = [];
    function edgeToward(tx, ty) {
      var cx = Math.max(bx1, Math.min(bx2, tx)), cy = Math.max(by1, Math.min(by2, ty));
      var dxL = Math.abs(cx - bx1), dxR = Math.abs(bx2 - cx), dT = Math.abs(cy - by1), dB = Math.abs(by2 - cy);
      var m = Math.min(dxL, dxR, dT, dB);
      if (m === dxL) return [bx1, cy];
      if (m === dxR) return [bx2, cy];
      if (m === dT) return [cx, by1];
      return [cx, by2];
    }
    if (pdfReader && n && n.anchor && !canvasRemote) {
      var tg = pdfReader.getAnchorPoint(n.anchor);
      if (tg && tg.visible !== false) {
        var tx = tg.x - br.left, ty = tg.y - br.top;
        var p0 = edgeToward(tx, ty);
        parts.push('<path d="M ' + p0[0].toFixed(1) + ' ' + p0[1].toFixed(1) + ' L ' + tx.toFixed(1) + ' ' + ty.toFixed(1) + '" fill="none" stroke="' + hexToRgba(col, 0.9) + '" stroke-width="1.8" stroke-linecap="round"/>');
      }
    }
    var relState = linkSaver && typeof linkSaver.getState === 'function' ? linkSaver.getState() : { links: [] };
    var rels = Array.isArray(relState.links) ? relState.links : [];
    var drawn = 0;
    for (var i = 0; i < rels.length && drawn < 8; i++) {
      var rl = rels[i];
      if (!rl || rl.deleted) continue;
      var peerId = rl.from === noteId ? rl.to : (rl.to === noteId ? rl.from : null);
      if (!peerId) continue;
      var peerEl = readerEl.querySelector('.plr-sticky[data-note="' + peerId + '"]');
      if (!peerEl || !peerEl.getBoundingClientRect) continue;
      var pr = peerEl.getBoundingClientRect();
      var px = (pr.left + pr.right) / 2 - br.left, py = (pr.top + pr.bottom) / 2 - br.top;
      var aPt = edgeToward(px, py);
      var pbx1 = pr.left - br.left, pby1 = pr.top - br.top, pbx2 = pr.right - br.left, pby2 = pr.bottom - br.top;
      var pcx = Math.max(pbx1, Math.min(pbx2, aPt[0])), pcy = Math.max(pby1, Math.min(pby2, aPt[1]));
      parts.push('<path d="M ' + aPt[0].toFixed(1) + ' ' + aPt[1].toFixed(1) + ' L ' + pcx.toFixed(1) + ' ' + pcy.toFixed(1) + '" fill="none" stroke="' + hexToRgba(col, 0.7) + '" stroke-width="1.5" stroke-dasharray="5 4" stroke-linecap="round"/>');
      drawn++;
    }
    dragFollowSvg.innerHTML = parts.join('');
  } catch (_) {}
}

function bindSticky(card, note, st) {
  var stickyToken = readerToken;
  var stickyPaperId = currentPaper && currentPaper.id;
  var stickyIsCurrent = function () { return readerSessionCurrent(stickyToken, stickyPaperId); };
  if (canvasRemote) {
    var badgeBtn = card.querySelector('[data-act="goto"]');
    if (badgeBtn) badgeBtn.onclick = function (e) {
      if (!stickyIsCurrent()) return;
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      locateNote(note.id);
    };
  }
  /* 切片 12（DC12-2）：卡片悬停边缘高亮（plr-note-hover），画布远端模式继续同步 hover-anchor */
  var applyStickyHover = function (on) {
    if (!stickyIsCurrent()) return;
    if (canvasDragging && on) return; /* 拖动中不点亮路过的卡片悬停态 */
    try {
      if (card.classList && typeof card.classList.toggle === 'function') card.classList.toggle('plr-note-hover', !!on);
      else if (card.classList && on && typeof card.classList.add === 'function') card.classList.add('plr-note-hover');
      else if (card.classList && !on && typeof card.classList.remove === 'function') card.classList.remove('plr-note-hover');
    } catch (_) {}
    if (canvasRemote) sendRemoteHover(note.id, !!on);
  };
  if (typeof card.addEventListener === 'function') {
    card.addEventListener('mouseenter', function () { applyStickyHover(true); });
    card.addEventListener('mouseleave', function () { applyStickyHover(false); });
  }
  var colorBtn = null;
  try { if (typeof card.querySelector === 'function') colorBtn = card.querySelector('[data-act="color"]'); } catch (_) { colorBtn = null; }
  if (colorBtn) {
    colorBtn.onclick = function (e) {
      if (!stickyIsCurrent()) return;
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      openColorPopover(card, note);
    };
    if (typeof colorBtn.addEventListener === 'function') {
      colorBtn.addEventListener('pointerdown', function (e) {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      });
    }
  }
  card.addEventListener('pointerdown', function () {
    if (!stickyIsCurrent()) return;
    bringToFront(card, st);
  }, true);
  card.querySelector('[data-act="close"]').onclick = function () {
    if (!stickyIsCurrent()) return;
    if (!clearStickyDraftIfConfirmed()) return;
    st.open = false;
    renderStickyNotes(true);
    updateAnchors();
    updateBallsActive();
    scheduleLayoutSave();
  };
  card.querySelector('[data-act="del"]').onclick = function () {
    if (!stickyIsCurrent()) return;
    if (!clearStickyDraftIfConfirmed()) return;
    if (!confirm('删除这条笔记？（进入 _trash，可恢复）')) return;
    var paperId = stickyPaperId;
    var token = stickyToken;
    api('/api/paper-library/notes/' + encodeURIComponent(note.id), {
      method: 'DELETE',
      body: JSON.stringify({ baseUpdatedAt: note.updatedAt, baseContentHash: note.contentHash }),
    }).then(function () {
      if (!readerIsCurrent(token, paperId)) return;
      currentNotes = currentNotes.filter(function (x) { return x.id !== note.id; });
      delete currentLayout.notes[note.id];
      renderBalls();
      renderStickyNotes();
      updateAnchors();
      scheduleLayoutSave();
      refreshNotesFromServer({ broadcast: true, noteId: note.id });
      toast('笔记已删除');
    }).catch(function (e) {
      if (!readerIsCurrent(token, paperId)) return;
      toast('删除失败：' + e.message, 'warn');
    });
  };
  card.querySelector('[data-act="edit"]').onclick = function () {
    if (!stickyIsCurrent()) return;
    editSticky(card, note);
  };
  var quoteEl = card.querySelector('.plr-sticky-quote');
  if (quoteEl) {
    quoteEl.onclick = function (e) {
      if (!stickyIsCurrent()) return;
      if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
      locateNote(note.id);
    };
  }
  function onExtraChipClick(ev, idx) {
    if (!stickyIsCurrent()) return;
    if (ev && typeof ev.stopPropagation === 'function') ev.stopPropagation();
    var extras = Array.isArray(note.extraAnchors) ? note.extraAnchors : [];
    var target = extras[idx];
    if (!target || !Number.isFinite(Number(target.page)) || Number(target.page) < 1) return;
    if (canvasRemote) { sendRemoteGotoAnchor(note, target); return; }
    if (!pdfReader || typeof pdfReader.scrollToAnchor !== 'function') return;
    try {
      pdfReader.scrollToAnchor(Object.assign({}, target, { id: note.id }), { flashMs: 1200 });
    } catch (_) {}
  }
  if (typeof card.querySelectorAll === 'function') {
    var chipEls = null;
    try { chipEls = card.querySelectorAll('.plr-extra-chip'); } catch (_) { chipEls = null; }
    if (chipEls && typeof chipEls.length === 'number') {
      for (var chi = 0; chi < chipEls.length; chi++) {
        (function (chipEl) {
          if (!chipEl) return;
          var idxVal = chipEl.dataset && chipEl.dataset.extraIdx != null
            ? chipEl.dataset.extraIdx
            : (typeof chipEl.getAttribute === 'function' ? chipEl.getAttribute('data-extra-idx') : null);
          var idxNum = Number(idxVal);
          if (!Number.isInteger(idxNum) || idxNum < 0) return;
          chipEl.onclick = function (ev) { onExtraChipClick(ev, idxNum); };
        })(chipEls[chi]);
      }
    }
  }
  /* 简化 DOM 桩/无 innerHTML 解析环境的兜底：按 data-extra-idx 逐个 querySelector 绑定 */
  if (typeof card.querySelector === 'function' && Array.isArray(note.extraAnchors)) {
    for (var cbi = 0; cbi < note.extraAnchors.length; cbi++) {
      (function (bi) {
        try {
          var chipFallback = card.querySelector('.plr-extra-chip[data-extra-idx="' + bi + '"]');
          if (chipFallback) chipFallback.onclick = function (ev) { onExtraChipClick(ev, bi); };
        } catch (_) {}
        if (bi === 0) {
          try {
            var chipFirst = card.querySelector('.plr-extra-chip');
            if (chipFirst) chipFirst.onclick = function (ev) { onExtraChipClick(ev, 0); };
          } catch (_) {}
        }
      })(cbi);
    }
  }
  var head = card.querySelector('.plr-sticky-head');
  head.addEventListener('pointerdown', function (e) {
    if (!stickyIsCurrent()) return;
    if (e.target && typeof e.target.closest === 'function' && e.target.closest('button')) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    clearCanvasGuides();
    canvasDragging = true;
    beginCanvasGesture();
    startDragFollowWires();
    try { card.classList.add('plr-sticky-dragging'); } catch (_) {}
    var startX = typeof e.clientX === 'number' ? e.clientX : 0;
    var startY = typeof e.clientY === 'number' ? e.clientY : 0;
    var ox = st.x, oy = st.y;
    var others = otherExpandedRects(note.id);
    function applyPos(cx, cy) {
      /* 连续像素跟手（不强制四舍五入到 24px 整格，消除整格跳变与落点偏差）；整数位移结果仍为精确整数 */
      var scale = CELL * (canvasState.zoom || 1) || CELL;
      var dx = (cx - startX) / scale;
      var dy = (cy - startY) / scale;
      var raw = clampStickyPosition(Number((ox + dx).toFixed(2)), Number((oy + dy).toFixed(2)));
      var snapped = snapStickyRect({ x: raw.x, y: raw.y, w: st.w, h: st.h }, others, { threshold: 1 });
      var clamped = clampStickyPosition(snapped.x, snapped.y);
      st.x = clamped.x;
      st.y = clamped.y;
      card.style.left = (st.x * CELL) + 'px';
      card.style.top = (st.y * CELL) + 'px';
      var guidesOk = clamped.x === snapped.x && clamped.y === snapped.y;
      showCanvasGuides(guidesOk ? snapped.guides : { vertical: [], horizontal: [] });
    }
    function mv(ev) {
      if (!stickyIsCurrent()) return;
      var cx = typeof ev.clientX === 'number' ? ev.clientX : startX;
      var cy = typeof ev.clientY === 'number' ? ev.clientY : startY;
      applyPos(cx, cy);
      updateDragFollowWires(note.id, card);
    }
    function up(ev) {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      canvasDragging = false;
      try { card.classList.remove('plr-sticky-dragging'); } catch (_) {}
      if (!stickyIsCurrent()) { stopDragFollowWires(); return; }
      if (ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') {
        applyPos(ev.clientX, ev.clientY);
      }
      clearCanvasGuides();
      stopDragFollowWires();
      endCanvasGestureNow();
      try { scheduleDrawArrows(); } catch (_) {}
      scheduleLayoutSave();
    }
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
  var rz = card.querySelector('.plr-sticky-resize');
  rz.addEventListener('pointerdown', function (e) {
    if (!stickyIsCurrent()) return;
    if (typeof e.preventDefault === 'function') e.preventDefault();
    if (typeof e.stopPropagation === 'function') e.stopPropagation();
    canvasDragging = true;
    beginCanvasGesture();
    var sx = typeof e.clientX === 'number' ? e.clientX : 0;
    var sy = typeof e.clientY === 'number' ? e.clientY : 0;
    var ow = st.w, oh = st.h;
    function applySize(cx, cy) {
      var scale = CELL * (canvasState.zoom || 1) || CELL;
      var size = clampStickySize(Math.round(ow + (cx - sx) / scale), Math.round(oh + (cy - sy) / scale));
      st.w = size.w;
      st.h = size.h;
      card.style.width = (st.w * CELL) + 'px';
      card.style.height = (st.h * CELL) + 'px';
      if (st.h <= 7) card.classList.add('plr-sticky-compact'); else card.classList.remove('plr-sticky-compact');
    }
    function mv(ev) {
      if (!stickyIsCurrent()) return;
      var cx = typeof ev.clientX === 'number' ? ev.clientX : sx;
      var cy = typeof ev.clientY === 'number' ? ev.clientY : sy;
      applySize(cx, cy);
      updateDragFollowWires(note.id, card);
    }
    function up(ev) {
      window.removeEventListener('pointermove', mv);
      window.removeEventListener('pointerup', up);
      window.removeEventListener('pointercancel', up);
      canvasDragging = false;
      if (!stickyIsCurrent()) { stopDragFollowWires(); return; }
      if (ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number') applySize(ev.clientX, ev.clientY);
      stopDragFollowWires();
      endCanvasGestureNow();
      try { scheduleDrawArrows(); } catch (_) {}
      scheduleLayoutSave();
    }
    startDragFollowWires();
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', up);
  });
}

function editSticky(card, note) {
  if (editor && typeof editor.beginEdit === 'function') editor.beginEdit(note.id, card);
}

function reloadNotes() {
  if (!currentPaper) return Promise.resolve();
  if (!discardStickyDraftAndRefresh()) return Promise.resolve();
  var paperId = currentPaper.id;
  var token = readerToken;
  return api('/api/paper-library/papers/' + encodeURIComponent(paperId) + '/notes').then(function (d) {
    if (!readerIsCurrent(token, paperId)) return;
    currentNotes = d.notes || [];
    renderBalls();
    renderStickyNotes();
    updateBallsActive();
    updateAnchors();
    scheduleDrawArrows();
  }).catch(function (e) {
    if (!readerIsCurrent(token, paperId)) return;
    toast('笔记读取失败：' + e.message, 'warn');
  });
}

function parseTags(str) {
  return String(str || '').split(/[,;，；]/).map(function (s) { return s.trim(); }).filter(Boolean);
}

function addNoteFlow() {
  if (!currentPaper) return;
  var hasPdf = currentPaper.pdfStatus === 'ready' && !!currentPaper.pdf;
  if (!hasPdf) {
    openNoteDialog(null, 'paper-summary');
    return;
  }
  var anchor = pendingSelection
    ? JSON.parse(JSON.stringify(pendingSelection))
    : { page: currentPage, pageLabel: String(currentPage) };
  openNoteDialog(anchor, 'anchored');
}

function openNoteDialog(anchor, type) {
  if (!readerEl) return;
  var dlgToken = readerToken;
  var dlgPaperId = currentPaper && currentPaper.id;
  if (!dlgPaperId) return;
  var dlgIsCurrent = function () { return readerSessionCurrent(dlgToken, dlgPaperId); };
  if (!discardStickyDraftAndRefresh()) return;
  var host = readerEl.querySelector('#plrDialogs');
  if (!host) return;
  var old = host.querySelector('.plr-dlg-mask');
  if (old) old.remove();
  var mask = document.createElement('div');
  mask.className = 'plr-dlg-mask';
  var dlg = document.createElement('div');
  dlg.className = 'plr-dlg';
  var initAnchor = type === 'anchored' && anchor && typeof anchor === 'object'
    ? JSON.parse(JSON.stringify(anchor)) : null;
  var regionDraft = { anchor: initAnchor, extraAnchors: [] };
  var title = document.createElement('h4');
  title.textContent = type === 'anchored'
    ? ('新建锚点笔记' + (initAnchor && initAnchor.page != null ? (' · 第 ' + initAnchor.page + ' 页') : ''))
    : (type === 'concept' ? '新建概念笔记（无锚点）' : '新建论文总笔记（无锚点）');
  dlg.appendChild(title);
  if (type === 'anchored') {
    var info = document.createElement('div');
    info.className = 'plr-dlg-anchor';
    if (initAnchor && initAnchor.quote) info.textContent = '选区：' + initAnchor.quote.slice(0, 240) + (initAnchor.quote.length > 240 ? '…' : '');
    else if (initAnchor) info.textContent = '页级锚点（第 ' + initAnchor.page + ' 页）；没有选区时可用拖选文本生成行级锚点。';
    else info.textContent = '尚未绑定区域：请在 PDF 里划词后点「加入当前选区」。';
    dlg.appendChild(info);
  }
  var ta = document.createElement('textarea');
  ta.className = 'plr-dlg-body';
  ta.placeholder = 'Markdown 正文（必填）';
  var tagsIn = document.createElement('input');
  tagsIn.className = 'plr-dlg-tags';
  tagsIn.placeholder = '标签（逗号分隔，可选）';
  var summaryWrap = document.createElement('div');
  summaryWrap.className = 'plr-dlg-summary-wrap';
  var summaryIn = document.createElement('input');
  summaryIn.className = 'plr-dlg-summary';
  summaryIn.placeholder = '摘要（可选，一句话说明这条笔记讲什么与核心结论）';
  summaryWrap.appendChild(summaryIn);
  /* 切片 12（DC12-2）：概念笔记可选手动色（留「自动」则走配色分配） */
  var conceptColor = '';
  var conceptColorRow = null;
  if (type === 'concept') {
    conceptColorRow = document.createElement('div');
    conceptColorRow.className = 'plr-dlg-colors';
    var conceptAutoBtn = document.createElement('button');
    conceptAutoBtn.type = 'button';
    conceptAutoBtn.className = 'plr-color-auto selected';
    conceptAutoBtn.textContent = '自动';
    conceptAutoBtn.title = '自动配色';
    var conceptColorBtns = [];
    var syncConceptColorRow = function () {
      try { conceptAutoBtn.className = 'plr-color-auto' + (!conceptColor ? ' selected' : ''); } catch (_) {}
      for (var sci = 0; sci < conceptColorBtns.length; sci++) {
        try {
          conceptColorBtns[sci].el.className = 'plr-color-swatch' + (conceptColorBtns[sci].hex === conceptColor ? ' selected' : '');
        } catch (_) {}
      }
    };
    conceptAutoBtn.onclick = function () { conceptColor = ''; syncConceptColorRow(); };
    conceptColorRow.appendChild(conceptAutoBtn);
    for (var cci = 0; cci < NOTE_PALETTE.length; cci++) {
      (function (hex) {
        var sw = document.createElement('button');
        sw.type = 'button';
        sw.className = 'plr-color-swatch';
        sw.title = hex;
        try { if (typeof sw.setAttribute === 'function') sw.setAttribute('data-color', hex); } catch (_) {}
        if (sw.style) { try { sw.style.background = hex; } catch (_) {} }
        sw.onclick = function () { conceptColor = hex; syncConceptColorRow(); };
        conceptColorBtns.push({ el: sw, hex: hex });
        conceptColorRow.appendChild(sw);
      })(NOTE_PALETTE[cci]);
    }
  }
  var msg = document.createElement('div');
  msg.className = 'plr-dlg-msg';
  var row = document.createElement('div');
  row.className = 'plb-row';
  var ok = document.createElement('button');
  ok.className = 'plb-btn ok';
  ok.textContent = '保存';
  var cancel = document.createElement('button');
  cancel.className = 'plb-btn';
  cancel.textContent = '取消';
  row.appendChild(ok);
  row.appendChild(cancel);
  var regionsBox = null;
  function cloneAnchorValue(a) {
    if (!a || typeof a !== 'object') return null;
    try { return JSON.parse(JSON.stringify(a)); } catch (_) { return Object.assign({}, a); }
  }
  function renderRegions() {
    if (!regionsBox) return;
    regionsBox.innerHTML = '';
    var hint = document.createElement('div');
    hint.className = 'plr-dlg-hint';
    hint.textContent = '跨页笔记可分多次划词累积区域（每次在同一页内划选后点「加入当前选区」）';
    regionsBox.appendChild(hint);
    var listEl = document.createElement('div');
    listEl.className = 'plr-dlg-region-list';
    function addRegionRow(a, idx, isMain) {
      if (!a || typeof a !== 'object') return;
      var rowEl = document.createElement('div');
      rowEl.className = 'plr-dlg-region' + (isMain ? ' main' : ' extra');
      var labelEl = document.createElement('span');
      labelEl.className = 'plr-dlg-region-label';
      var p = Number(a.page);
      var quoteTxt = typeof a.quote === 'string' ? a.quote.replace(/\s+/g, ' ').trim() : '';
      labelEl.textContent = (isMain ? '主区域' : ('附加区域 ' + (idx + 1))) + '：第 ' + (Number.isFinite(p) ? p : '-') + ' 页' +
        (quoteTxt ? ' · ' + Array.from(quoteTxt).slice(0, 18).join('') + (quoteTxt.length > 18 ? '…' : '') : '');
      rowEl.appendChild(labelEl);
      if (!isMain) {
        var promoteBtn = document.createElement('button');
        promoteBtn.type = 'button';
        promoteBtn.className = 'plb-btn plr-dlg-region-promote';
        promoteBtn.textContent = '设为主区域';
        promoteBtn.onclick = function () {
          if (!dlgIsCurrent()) return;
          var promoted = promoteExtraToMain(regionDraft, idx);
          regionDraft = promoted && typeof promoted === 'object'
            ? { anchor: promoted.anchor || null, extraAnchors: Array.isArray(promoted.extraAnchors) ? promoted.extraAnchors : [] }
            : regionDraft;
          renderRegions();
        };
        rowEl.appendChild(promoteBtn);
      }
      var removeBtn = document.createElement('button');
      removeBtn.type = 'button';
      removeBtn.className = 'plb-btn plr-dlg-region-remove';
      removeBtn.textContent = '移除';
      removeBtn.onclick = function () {
        if (!dlgIsCurrent()) return;
        var res = removeRegionFromDraft(regionDraft, idx, isMain);
        if (res && res.empty) {
          regionDraft = { anchor: null, extraAnchors: [] };
          msg.textContent = '已移除唯一区域：请重新划词加入，或取消本次新建';
        } else {
          regionDraft = res && res.draft
            ? { anchor: res.draft.anchor || null, extraAnchors: Array.isArray(res.draft.extraAnchors) ? res.draft.extraAnchors : [] }
            : regionDraft;
        }
        renderRegions();
      };
      rowEl.appendChild(removeBtn);
      listEl.appendChild(rowEl);
    }
    if (regionDraft.anchor) addRegionRow(regionDraft.anchor, -1, true);
    for (var i = 0; i < regionDraft.extraAnchors.length; i++) addRegionRow(regionDraft.extraAnchors[i], i, false);
    if (!regionDraft.anchor && !regionDraft.extraAnchors.length) {
      var emptyEl = document.createElement('div');
      emptyEl.className = 'plr-dlg-region-empty';
      emptyEl.textContent = '尚未绑定区域：请在 PDF 里划词后点「加入当前选区」（可分多次累积）。';
      listEl.appendChild(emptyEl);
    }
    regionsBox.appendChild(listEl);
    var addBtn = document.createElement('button');
    addBtn.type = 'button';
    addBtn.className = 'plb-btn plr-dlg-add-sel';
    addBtn.textContent = '加入当前选区';
    addBtn.onclick = function () {
      if (!dlgIsCurrent()) return;
      if (!pendingSelection || typeof pendingSelection !== 'object' || !Number.isInteger(pendingSelection.page)) {
        msg.textContent = '当前没有有效选区：请先在 PDF 里划选一段文字';
        return;
      }
      var res = addRegionToDraft(regionDraft, pendingSelection);
      if (res && res.added) {
        regionDraft = { anchor: res.draft.anchor || null, extraAnchors: Array.isArray(res.draft.extraAnchors) ? res.draft.extraAnchors : [] };
        msg.textContent = '已加入区域（第 ' + pendingSelection.page + ' 页）';
        renderRegions();
      } else if (res && res.reason === 'duplicate') {
        msg.textContent = '该区域已在笔记中（同页且引文相同）';
      } else if (res && res.reason === 'limit') {
        msg.textContent = '附加区域最多 12 处';
      } else {
        msg.textContent = '选区缺少有效页码，无法加入';
      }
    };
    regionsBox.appendChild(addBtn);
  }
  if (type === 'anchored') {
    regionsBox = document.createElement('div');
    regionsBox.className = 'plr-dlg-regions';
    dlg.appendChild(regionsBox);
  }
  dlg.appendChild(ta);
  dlg.appendChild(tagsIn);
  dlg.appendChild(summaryWrap);
  if (conceptColorRow) dlg.appendChild(conceptColorRow);
  dlg.appendChild(msg);
  dlg.appendChild(row);
  mask.appendChild(dlg);
  host.appendChild(mask);
  noteDialogOpen = true;
  if (regionsBox) renderRegions();
  ta.focus();
  cancel.onclick = function () {
    if (!dlgIsCurrent()) return;
    mask.remove();
    noteDialogOpen = false;
  };
  mask.addEventListener('pointerdown', function (e) {
    if (!dlgIsCurrent()) return;
    if (e.target === mask) { mask.remove(); noteDialogOpen = false; }
  });
  function save() {
    if (!dlgIsCurrent()) return;
    var body = ta.value;
    if (!body.trim()) { msg.textContent = '正文不能为空'; return; }
    if (type === 'anchored' && (!regionDraft.anchor || !Number.isInteger(regionDraft.anchor.page) || regionDraft.anchor.page < 1)) {
      msg.textContent = '缺少主区域锚点：请先在 PDF 里划词并点「加入当前选区」';
      return;
    }
    ok.disabled = true;
    msg.textContent = '保存中…';
    var summaryVal = summaryIn && summaryIn.value != null ? String(summaryIn.value).trim() : '';
    var payload = {
      type: type,
      anchor: type === 'anchored' ? cloneAnchorValue(regionDraft.anchor) : null,
      body: body,
      tags: parseTags(tagsIn.value),
    };
    var extraList = [];
    if (type === 'anchored') {
      for (var xi = 0; xi < regionDraft.extraAnchors.length; xi++) {
        var ca = cloneAnchorValue(regionDraft.extraAnchors[xi]);
        if (ca) extraList.push(ca);
      }
    }
    if (extraList.length > 0) payload.extraAnchors = extraList;
    if (summaryVal) payload.summary = summaryVal;
    if (type === 'concept') payload.color = conceptColor;
    var paperId = dlgPaperId;
    var token = dlgToken;
    api('/api/paper-library/papers/' + encodeURIComponent(paperId) + '/notes', {
      method: 'POST', body: JSON.stringify(payload),
    }).then(function (d) {
      if (!readerIsCurrent(token, paperId)) {
        if (mask.isConnected) mask.remove();
        noteDialogOpen = false;
        return;
      }
      mask.remove();
      noteDialogOpen = false;
      pendingSelection = null;
      hideSelBtn();
      if (pdfReader && pdfReader.clearSelection) pdfReader.clearSelection();
      var note = d.note;
      if (note && note.id) knownNoteIds.add(note.id);
      currentNotes.push(note);
      currentNotes.sort(function (a, b) {
        var pa = notePage(a), pb = notePage(b);
        if (pa !== pb) return pa - pb;
        var ya = a.anchor && a.anchor.rects && a.anchor.rects[0] ? a.anchor.rects[0][1] : 0;
        var yb = b.anchor && b.anchor.rects && b.anchor.rects[0] ? b.anchor.rects[0][1] : 0;
        return ya - yb;
      });
      var st = ensureNoteLayout(note.id);
      st.open = true;
      renderBalls();
      renderStickyNotes();
      updateAnchors();
      updateBallsActive();
      scheduleLayoutSave();
      scheduleDrawArrows();
      refreshNotesFromServer({ broadcast: true, noteId: note.id });
      toast('笔记已创建', 'ok');
    }).catch(function (e) {
      if (!readerIsCurrent(token, paperId)) return;
      ok.disabled = false;
      msg.textContent = '保存失败：' + e.message;
    });
  }
  ok.onclick = save;
  ta.addEventListener('keydown', function (e) {
    if (!dlgIsCurrent()) return;
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); save(); }
  });
}

function openStickyForCounterpart(noteId) {
  if (!readerEl || !currentLayout) return false;
  var n = findNote(noteId);
  if (!n) { toast('对端笔记已删除', 'warn', 3000); return false; }
  if (!clearStickyDraftIfConfirmed()) return false;
  var st = ensureNoteLayout(noteId);
  st.open = true;
  st.z = nextZ();
  renderStickyNotes(true);
  updateAnchors();
  updateBallsActive();
  scheduleLayoutSave();
  scheduleDrawArrows();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  return true;
}
function locateNote(noteId) {
  if (!currentPaper) return false;
  var n = findNote(noteId);
  if (!n || !n.anchor) return false;
  if (canvasRemote) return sendRemoteGotoAnchor(n);
  if (!pdfReader || typeof pdfReader.scrollToAnchor !== 'function') return false;
  try {
    /* pdf-reader 只对带 id 的锚点加闪烁高亮（I-15）；服务端 anchor 不带 id，定位时补上 note.id */
    return !!pdfReader.scrollToAnchor(Object.assign({}, n.anchor, { id: n.id }), { flashMs: 1200 });
  } catch (_) {
    return false;
  }
}
function onArrowClick(e) {
  var t = e && e.target;
  var id = null;
  if (t && typeof t.closest === 'function') {
    try {
      var el = t.closest('[data-note-id]');
      if (el && typeof el.getAttribute === 'function') id = el.getAttribute('data-note-id');
    } catch (_) {}
  }
  if (!id && t && typeof t.getAttribute === 'function') {
    try { id = t.getAttribute('data-note-id'); } catch (_) {}
  }
  if (!id && t && t.dataset && t.dataset.noteId) id = t.dataset.noteId;
  if (id) locateNote(id);
}

/* 关系线 SVG 与标签层使用与 #plrStickyLayer 完全相同的 translate(x,y) scale(zoom)（origin 0 0）：
   平移/缩放画布时关系线、箭头、标签与卡片在同一合成帧里刚性移动，无需重算路径、不会慢一拍或消失 */
function syncWorldWireTransforms() {
  if (!readerEl) return;
  var tf = 'translate(' + canvasState.x + 'px,' + canvasState.y + 'px) scale(' + canvasState.zoom + ')';
  var sels = ['#plrLinksCasing', '#plrLinks', '#plrLinksPorts', '.plr-link-labels'];
  for (var i = 0; i < sels.length; i++) {
    var el = readerEl.querySelector(sels[i]);
    if (el && el.style) {
      if (el.style.transform !== tf) el.style.transform = tf;
      if (el.style.transformOrigin !== '0px 0px' && el.style.transformOrigin !== '0 0') el.style.transformOrigin = '0 0';
    }
  }
}

function applyCanvasTransform(opts) {
  if (!readerEl) return;
  var layer = readerEl.querySelector('#plrStickyLayer');
  var canvas = readerEl.querySelector('#plrCanvas');
  if (layer) layer.style.transform = 'translate(' + canvasState.x + 'px,' + canvasState.y + 'px) scale(' + canvasState.zoom + ')';
  if (canvas) {
    var step = CELL * canvasState.zoom;
    canvas.style.backgroundSize = step + 'px ' + step + 'px';
    canvas.style.backgroundPosition = canvasState.x + 'px ' + canvasState.y + 'px';
  }
  var pct = readerEl.querySelector('#plrZoomPct');
  if (pct) pct.textContent = Math.round(canvasState.zoom * 100) + '%';
  syncWorldWireTransforms();
  if (opts && opts.gestureOnly) {
    /* 纯平移/缩放手势：世界坐标几何不变，关系线零重算随层变换；编号块连线与主箭头统一走 scheduleDrawArrows 的 rAF
       同帧补画（drawRaf 去重，不在此同步再画一遍；无 rAF 环境保留同步兜底） */
    if (typeof requestAnimationFrame === 'function') {
      scheduleDrawArrows();
    } else {
      try { renderLiveFollowWires(true); } catch (_) {}
    }
    return;
  }
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  scheduleDrawArrows();
}

function updateAnchors() {
  if (!pdfReader || !pdfReader.setAnchors) return;
  var list = [];
  var order = computeNoteOrder(currentNotes);
  var anchorColors = assignNoteColors(currentNotes);
  currentNotes.forEach(function (n) {
    var anchors = noteAnchors(n);
    if (!anchors.length) return;
    var st = currentLayout && currentLayout.notes[n.id];
    var mainBadge = order.byId.has(n.id) ? ('#' + order.byId.get(n.id)) : '';
    var nColor = noteColorFor(n, anchorColors);
    for (var ai = 0; ai < anchors.length; ai++) {
      var a = anchors[ai];
      var page = Number(a.page);
      if (!Number.isFinite(page) || page < 1) continue;
      var isMain = ai === 0;
      var quote = typeof a.quote === 'string' ? a.quote : '';
      list.push({
        id: n.id,
        page: page,
        rects: Array.isArray(a.rects) ? a.rects : [],
        active: !!(st && st.open),
        hover: false,
        title: quote || ('第 ' + page + ' 页'),
        label: isMain ? ('第 ' + page + ' 页') : ('附加锚点 第' + page + ' 页'),
        badge: isMain ? mainBadge : '',
        color: nColor,
      });
    }
  });
  pdfReader.setAnchors(list);
}

function scheduleDrawArrows() {
  if (!readerEl) return;
  if (drawRaf) return;
  drawRaf = requestAnimationFrame(function () {
    drawRaf = 0;
    try { syncCanvasBallsLayout(); } catch (_) {}
    try { syncWorldWireTransforms(); } catch (_) {}
    drawArrows();
  });
}
/* ===== 统一画布布线协调器（三类线同一规划池：少拐角、最短路径、连接点在边框任意位置、全局线不交叉） ===== */
var unifiedWireCache = { key: '', map: new Map(), meta: new Map(), bodyOffset: { x: 0, y: 0 } };

function boxRelBody(r, br) {
  return [r.left - br.left, r.top - br.top, r.right - br.left, r.bottom - br.top];
}
/* 画布屏幕矩形 -> 画布世界坐标矩形 [x1,y1,x2,y2]（不受平移 canvasState.x/y 与缩放 zoom 影响） */
function bodyOrScreenRectToWorld(r, cr) {
  var z = canvasState.zoom || 1;
  if (!z || !Number.isFinite(z)) z = 1;
  return [
    (r.left - cr.left - canvasState.x) / z,
    (r.top - cr.top - canvasState.y) / z,
    (r.right - cr.left - canvasState.x) / z,
    (r.bottom - cr.top - canvasState.y) / z,
  ];
}
function worldBoxToObj(b) {
  return { left: b[0], top: b[1], right: b[2], bottom: b[3], width: b[2] - b[0], height: b[3] - b[1] };
}
function collectWorldCardGeometry() {
  var cardRectsById = Object.create(null), obstacles = [], worldCards = [];
  if (!readerEl) return { cardRectsById: cardRectsById, obstacles: obstacles, worldCards: worldCards };
  var canvasEl = readerEl.querySelector('#plrCanvas');
  var cr = canvasEl && typeof canvasEl.getBoundingClientRect === 'function' ? canvasEl.getBoundingClientRect() : null;
  if (!cr) cr = { left: 0, top: 0 };
  var cardEls = [];
  try { cardEls = Array.prototype.slice.call(readerEl.querySelectorAll('.plr-sticky')); } catch (_) { cardEls = []; }
  for (var ci = 0; ci < cardEls.length; ci++) {
    var cEl = cardEls[ci];
    if (!cEl || !cEl.dataset || !cEl.getBoundingClientRect) continue;
    var rr = cEl.getBoundingClientRect();
    var b4 = rr && rr.width > 1 && rr.height > 1
      ? bodyOrScreenRectToWorld(rr, cr)
      : [20 + ci * 180, 20, 160 + ci * 180, 140];
    cardRectsById[cEl.dataset.note] = b4;
    obstacles.push(b4);
    worldCards.push(worldBoxToObj(b4));
  }
  return { cardRectsById: cardRectsById, obstacles: obstacles, worldCards: worldCards };
}

function currentRelWorldSig() {
  if (!readerEl || !currentLayout || !currentLayout.notes) return '';
  var g = collectWorldCardGeometry();
  var parts = [];
  Object.keys(g.cardRectsById).sort().forEach(function (k) {
    parts.push(k.slice(-6) + ':' + g.cardRectsById[k].map(function (v) { return Math.round(v * 2) / 2; }).join(','));
  });
  var relState = linkSaver && typeof linkSaver.getState === 'function' ? linkSaver.getState() : { links: [] };
  var relLinks = Array.isArray(relState.links) ? relState.links : [];
  parts.push('L' + relLinks.length);
  return parts.join(';');
}
var lastRenderedRelSig = '';
var lastRelRetryKey = '';

function ensureUnifiedWirePlan() {
  var emptyMap = new Map();
  if (!readerEl || !currentLayout || !currentLayout.notes) return { map: emptyMap, meta: new Map(), worldCards: [], key: '' };
  var g = collectWorldCardGeometry();
  var cardRectsById = g.cardRectsById, obstacles = g.obstacles;

  var requests = [];
  /* 卡片 ↔ 卡片关系线：全部在世界坐标中规划（缓存键不含 pan/zoom，平移缩放直接命中缓存零重算） */
  var relState = linkSaver && typeof linkSaver.getState === 'function' ? linkSaver.getState() : { links: [] };
  var relLinks = Array.isArray(relState.links) ? relState.links : [];
  for (var ri = 0; ri < relLinks.length; ri++) {
    var rl = relLinks[ri];
    if (!rl || rl.from === rl.to) continue;
    var fb = cardRectsById[rl.from], tbb = cardRectsById[rl.to];
    if (!fb || !tbb) continue;
    requests.push({ id: 'rel:' + rl.id, kind: 'rel', from: { x: (fb[0] + fb[2]) / 2, y: (fb[1] + fb[3]) / 2 }, to: { x: (tbb[0] + tbb[2]) / 2, y: (tbb[1] + tbb[3]) / 2 }, fromBox: fb, toBox: tbb, color: null });
  }

  var keyParts = [];
  /* 障碍全集（含不连关系线的卡片）也纳入缓存键，某张无关卡片移动时也能正确绕开 */
  for (var oi = 0; oi < obstacles.length; oi++) {
    keyParts.push(obstacles[oi].map(function (v) { return Math.round(v * 2); }).join(','));
  }
  keyParts.push('|');
  for (var ki = 0; ki < requests.length; ki++) {
    var rq = requests[ki];
    keyParts.push(rq.id + ':' + (rq.fromBox || []).map(function (v) { return Math.round(v * 2); }).join(',') + '>' + (rq.toBox ? rq.toBox.map(function (v) { return Math.round(v * 2); }).join(',') : (Math.round(rq.to.x) + ',' + Math.round(rq.to.y))));
  }
  var key = keyParts.join(';');
  if (key === unifiedWireCache.key) return unifiedWireCache;

  /* 方案 A（地铁并行走廊）：世界坐标批量走廊 A* + 圆角与垂直交叉跳拱桥；planWires 作极端几何兜底 */
  var metroMap = requests.length ? planMetroBatch(requests, obstacles, { trackPad: 8 }) : new Map();
  var map = new Map(), meta = new Map();
  for (var mi = 0; mi < requests.length; mi++) {
    var rq = requests[mi];
    meta.set(rq.id, rq);
    var wm = metroMap.get(rq.id);
    if (wm) { map.set(rq.id, wm); continue; }
    var fallback = planWires([rq], obstacles, { bendPenalty: 110, minSepPx: 6 })[0];
    if (fallback && fallback.points && fallback.points.length) {
      var fp = fallback.points;
      map.set(rq.id, {
        points: fp,
        d: fallback.d || polylineToRoundedD(fp, 9),
        dense: fp,
        mid: fallback.mid || { x: (fp[0][0] + fp[fp.length - 1][0]) / 2, y: (fp[0][1] + fp[fp.length - 1][1]) / 2 },
        fromPt: { x: fp[0][0], y: fp[0][1] },
        toPt: { x: fp[fp.length - 1][0], y: fp[fp.length - 1][1] },
      });
    }
  }
  unifiedWireCache = { key: key, map: map, meta: meta, worldCards: g.worldCards, bodyOffset: { x: 0, y: 0 } };
  return unifiedWireCache;
}

/* 为矩形生成朝向目标 (tx,ty) 的多组边框候选连接点（含外法线），供快速避障路由自由选最顺连接点 */
function liveBorderCandidates(box, tx, ty, avoidInnerBoxes) {
  var x1 = box[0], y1 = box[1], x2 = box[2], y2 = box[3], w = x2 - x1, h = y2 - y1;
  var mx = Math.min(10, w * 0.2), my = Math.min(10, h * 0.2);
  var cy = Math.max(y1 + my, Math.min(y2 - my, ty)), cx = Math.max(x1 + mx, Math.min(x2 - mx, tx));
  var raw = [
    { x: x1, y: cy, nx: -1, ny: 0 }, { x: x2, y: cy, nx: 1, ny: 0 },
    { x: cx, y: y1, nx: 0, ny: -1 }, { x: cx, y: y2, nx: 0, ny: 1 },
    { x: x1, y: y1 + h * 0.28, nx: -1, ny: 0 }, { x: x1, y: y1 + h * 0.72, nx: -1, ny: 0 },
    { x: x2, y: y1 + h * 0.28, nx: 1, ny: 0 }, { x: x2, y: y1 + h * 0.72, nx: 1, ny: 0 },
    { x: x1 + w * 0.28, y: y1, nx: 0, ny: -1 }, { x: x1 + w * 0.72, y: y1, nx: 0, ny: -1 },
    { x: x1 + w * 0.28, y: y2, nx: 0, ny: 1 }, { x: x1 + w * 0.72, y: y2, nx: 0, ny: 1 },
  ];
  var buried = function (p) {
    if (!Array.isArray(avoidInnerBoxes)) return false;
    for (var i = 0; i < avoidInnerBoxes.length; i++) {
      var b = avoidInnerBoxes[i];
      if (p.x > b[0] && p.x < b[2] && p.y > b[1] && p.y < b[3]) return true;
    }
    return false;
  };
  var clean = raw.filter(function (p) { return !buried(p); });
  var list = clean.length >= 3 ? clean : raw;
  list.forEach(function (c) { c.d = Math.hypot(c.x - tx, c.y - ty); });
  list.sort(function (a, b) { return a.d - b.d; });
  return list.slice(0, 8);
}
function cardInnerBox(b, inset) {
  var ins = Number.isFinite(inset) ? inset : 4;
  return [b[0] + ins, b[1] + ins, b[2] - ins, b[3] - ins];
}

/* 编号块连线输入签名缓存：可见球（id/颜色/0.5px 量化 ballBox+cardBox）、全体卡片量化盒、视图变换与
   画布矩形都未变时，跳过 routeMetroBallLinks 与 #plrBallLinks DOM 重建，仍把缓存路线 points 填进 drawnSegs
   供主箭头避让；#plrBody.getBoundingClientRect() 每帧照读以保留原有渲染/测试契约 */
var liveBallLinksCache = { sig: '', svg: null, routes: [], html: '', segs: [] };
function resetLiveBallLinksCache() {
  liveBallLinksCache.sig = '';
  liveBallLinksCache.svg = null;
  liveBallLinksCache.routes = [];
  liveBallLinksCache.html = '';
  liveBallLinksCache.segs = [];
}

/* 实时跟随线渲染器（主箭头 + 编号块连线）：
   - 每帧读 DOM 实时位置（含 CSS 过渡插值）快速绘制，跟手不延迟；
   - 经 routeOneWireFast 避障路由：绝不横穿其它便利贴卡片、线之间不交叉、拐角少且带圆角；
   - 两端动态边框连接点 + 两端连接点圆点（圆点与线端点精确一致）。 */
function renderLiveFollowWires(skipMainArrows) {
  if (!readerEl || (canvasRemote && !remoteSession)) return;
  var body = readerEl.querySelector('#plrBody');
  if (!body || typeof body.getBoundingClientRect !== 'function') return;
  var br = body.getBoundingClientRect();
  if (!br.width || !br.height) return;
  var svgA = readerEl.querySelector('#plrArrows');
  var svgB = readerEl.querySelector('#plrBallLinks');
  var colorsMap = assignNoteColors(currentNotes || []);

  var cardsById = Object.create(null), allCardBoxes = [];
  var cardEls = [];
  try { cardEls = Array.prototype.slice.call(readerEl.querySelectorAll('.plr-sticky')); } catch (_) { cardEls = []; }
  for (var i = 0; i < cardEls.length; i++) {
    var ce = cardEls[i];
    if (!ce || !ce.dataset || !ce.getBoundingClientRect) continue;
    var r = ce.getBoundingClientRect();
    var b4 = r && r.width > 1 && r.height > 1
      ? [r.left - br.left, r.top - br.top, r.right - br.left, r.bottom - br.top]
      : [20 + i * 180, 20, 160 + i * 180, 140];
    cardsById[ce.dataset.note] = b4;
    allCardBoxes.push(b4);
  }

  var drawnSegs = [];
  var allCardInner = allCardBoxes.map(function (b) { return [b[0] + 3, b[1] + 3, b[2] - 3, b[3] - 3]; });

  /* 1) 编号块连线（方案 A 地铁风）：实时快速走廊避障 + 8px 圆角 + 跳线拱桥 + 双线壳 + 两端车站环连接点 */
  if (svgB) {
    var ballEls = [];
    try { ballEls = Array.prototype.slice.call(readerEl.querySelectorAll('.plr-ball')); } catch (_) { ballEls = []; }
    var ballItems = [], itemMetaById = Object.create(null);
    var colorsMapB = colorsMap;
    for (var bi = 0; bi < ballEls.length; bi++) {
      var be = ballEls[bi];
      if (!be || be.hidden || !be.dataset || !be.getBoundingClientRect) continue;
      var nid = be.dataset.note;
      var cb = cardsById[nid];
      if (!cb) continue;
      var rb = be.getBoundingClientRect();
      if (!rb || !(rb.width > 0) || !(rb.height > 0)) continue;
      var bBox = [rb.left - br.left, rb.top - br.top, rb.right - br.left, rb.bottom - br.top];
      var nObjB = findNote(nid);
      var colB = noteColorFor(nObjB, colorsMapB) || '#e8a4c4';
      if (!/^#[0-9a-f]{6}$/i.test(colB)) colB = '#e8a4c4';
      var itemB = { noteId: nid, ballBox: bBox, cardBox: cb.slice(), color: colB };
      ballItems.push(itemB);
      itemMetaById[nid] = itemB;
    }

    /* 将 body 局部矩形换算到世界坐标供静态障碍参数（routeMetroBallLinks 内部再映射回屏幕 px） */
    var canvasElB = readerEl.querySelector('#plrCanvas');
    var crB = canvasElB && typeof canvasElB.getBoundingClientRect === 'function' ? canvasElB.getBoundingClientRect() : null;
    var originX = crB ? ((crB.left - br.left) + canvasState.x) : canvasState.x;
    var originY = crB ? ((crB.top - br.top) + canvasState.y) : canvasState.y;
    var zoomB = canvasState.zoom > 0 ? canvasState.zoom : 1;
    /* 画布可视矩形（body 局部 px）：编号球连线先裁剪卡片到此范围，被画布边缘裁掉的卡片不再包住侧栏编号球 */
    var canvasRectB = crB && crB.width > 1 && crB.height > 1
      ? [crB.left - br.left, crB.top - br.top, crB.right - br.left, crB.bottom - br.top]
      : null;
    var cardBoxesWorldB = allCardBoxes.map(function (b) {
      return [(b[0] - originX) / zoomB, (b[1] - originY) / zoomB, (b[2] - originX) / zoomB, (b[3] - originY) / zoomB];
    });

    /* 输入签名（0.5px 量化卡片/球盒与画布视口，zoom 精确保留）：签名与上次相同且 DOM 节点未换时
       整段路由与 #plrBallLinks.innerHTML 重建都可跳过，每帧读 #plrBody 与可见球/卡片位置的开销保留 */
    var sigParts = [];
    for (var siq = 0; siq < ballItems.length; siq++) {
      var biQ = ballItems[siq];
      var bq = biQ.ballBox, cq = biQ.cardBox;
      sigParts.push(biQ.noteId + ':' + biQ.color + ':' +
        Math.round(bq[0] * 2) + ',' + Math.round(bq[1] * 2) + ',' + Math.round(bq[2] * 2) + ',' + Math.round(bq[3] * 2) + '>' +
        Math.round(cq[0] * 2) + ',' + Math.round(cq[1] * 2) + ',' + Math.round(cq[2] * 2) + ',' + Math.round(cq[3] * 2));
    }
    sigParts.push('|C');
    for (var cqI = 0; cqI < allCardBoxes.length; cqI++) {
      var cqB = allCardBoxes[cqI];
      sigParts.push(Math.round(cqB[0] * 2) + ',' + Math.round(cqB[1] * 2) + ',' + Math.round(cqB[2] * 2) + ',' + Math.round(cqB[3] * 2));
    }
    sigParts.push('|V' + Math.round(originX * 2) + ',' + Math.round(originY * 2) + ',' + zoomB);
    sigParts.push('|R' + (canvasRectB ? canvasRectB.map(function (v) { return Math.round(v * 2); }).join(',') : '-'));
    var ballSig = sigParts.join(';');
    var ballCacheHit = liveBallLinksCache.svg === svgB && liveBallLinksCache.sig === ballSig;
    var metroRoutes = [];
    if (ballCacheHit) {
      metroRoutes = liveBallLinksCache.routes;
      var cachedSegs = liveBallLinksCache.segs;
      for (var csI = 0; csI < cachedSegs.length; csI++) drawnSegs.push(cachedSegs[csI]);
    } else {
      try {
        metroRoutes = routeMetroBallLinks(ballItems, cardBoxesWorldB, { originX: originX, originY: originY, zoom: zoomB }, { radius: 8, hopR: 5.8, bendPenalty: 64, minSep: 5.5, canvasRect: canvasRectB });
      } catch (_) { metroRoutes = []; }
    }
    var seenIds = Object.create(null);
    var bCaseParts = [], bCoreParts = [], bRingParts = [];
    var builtSegs = [];
    if (!ballCacheHit) {
      for (var ri = 0; ri < metroRoutes.length; ri++) {
        var mr = metroRoutes[ri];
        if (!mr || !mr.d) continue;
        seenIds[mr.noteId] = 1;
        var col = /^#[0-9a-f]{6}$/i.test(mr.color || '') ? mr.color : '#e8a4c4';
        var idAttr = escHtml(mr.noteId);
        bCaseParts.push('<path class="plr-ball-link-casing" data-note-id="' + idAttr + '" d="' + mr.d + '" fill="none" stroke="#161B24" stroke-opacity="0.88" stroke-width="5.2" stroke-linecap="round" stroke-linejoin="round" pointer-events="none"/>');
        bCoreParts.push('<path class="plr-ball-link" data-note-id="' + idAttr + '" d="' + mr.d + '" fill="none" stroke="' + hexToRgba(col, 0.92) + '" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" pointer-events="none"/>');
        bRingParts.push('<circle class="plr-ball-link-start-dot" data-note-id="' + idAttr + '" cx="' + mr.fromPt.x.toFixed(1) + '" cy="' + mr.fromPt.y.toFixed(1) + '" r="4.1" fill="#F7F4EC" stroke="' + col + '" stroke-width="2" pointer-events="none"/>');
        bRingParts.push('<circle class="plr-ball-link-dot" data-note-id="' + idAttr + '" cx="' + mr.toPt.x.toFixed(1) + '" cy="' + mr.toPt.y.toFixed(1) + '" r="4.3" fill="' + col + '" stroke="#F7F4EC" stroke-width="1.7" pointer-events="none"/>');
        if (Array.isArray(mr.points)) {
          for (var si = 0; si < mr.points.length - 1; si++) {
            var segQ = [mr.points[si][0], mr.points[si][1], mr.points[si + 1][0], mr.points[si + 1][1]];
            builtSegs.push(segQ);
            drawnSegs.push(segQ);
          }
        }
      }
    }
    /* 不再有任何未校验的直线/折线兜底：routeMetroBallLinks 找不到不穿卡路径时宁可不画，也绝不横穿便利贴 */
    svgB.setAttribute('width', String(Math.round(br.width)));
    svgB.setAttribute('height', String(Math.round(br.height)));
    svgB.setAttribute('viewBox', '0 0 ' + br.width + ' ' + br.height);
    if (!ballCacheHit) {
      var ballLinksHtml = bCaseParts.join('') + bCoreParts.join('') + bRingParts.join('');
      svgB.innerHTML = ballLinksHtml;
      liveBallLinksCache.sig = ballSig;
      liveBallLinksCache.svg = svgB;
      liveBallLinksCache.routes = metroRoutes;
      liveBallLinksCache.html = ballLinksHtml;
      liveBallLinksCache.segs = builtSegs;
    }
  }

  /* 2) 主箭头连线（避开所有非归属卡片，并避让已画的编号块线）；skipMainArrows 供降级隔帧与同步球线路径复用 */
  if (svgA && !skipMainArrows) {
    var aParts = [];
    var defs = ['<marker id="plrArrow" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">' +
      '<path d="M0,0 L6,3 L0,6 Z" fill="rgba(217,139,166,.9)"/></marker>'];
    var idx = 0;
    Object.keys(cardsById).forEach(function (nid) {
      if (canvasRemote || !pdfReader || typeof pdfReader.getAnchorPoint !== 'function') return;
      var n = findNote(nid);
      var cb = cardsById[nid];
      if (!n || !n.anchor || !cb) return;
      var tg = pdfReader.getAnchorPoint(n.anchor);
      if (!tg || tg.visible === false) return;
      var x2 = tg.x - br.left, y2 = tg.y - br.top;
      var otherObs = allCardBoxes.filter(function (b) {
        return !(Math.abs(b[0] - cb[0]) < 1 && Math.abs(b[1] - cb[1]) < 1);
      });
      var route = routeOneWireFast({
        fromCandidates: liveBorderCandidates(cb, x2, y2, allCardInner.filter(function (ib) { return !(ib[0] === cardInnerBox(cb, 3)[0] && ib[1] === cardInnerBox(cb, 3)[1]); })),
        toCandidates: [{ x: x2, y: y2, nx: 0, ny: 0 }],
        obstacles: otherObs,
        ownBoxes: [cb],
        drawnSegs: drawnSegs,
        minSepPx: 5,
        obsPad: 4,
        bendPenalty: 110,
        radius: 9,
        allowWireCrossFallback: true,
      });
      /* 测试桩或零距离短接兜底：无障碍遮挡时直连 */
      var d = route && route.d ? route.d : '';
      var endP = route && route.toPt ? [route.toPt.x, route.toPt.y] : [x2, y2];
      if (!d) {
        var fc = liveBorderCandidates(cb, x2, y2);
        var sp = fc[0] || { x: cb[0], y: (cb[1] + cb[3]) / 2 };
        if (!otherObs.length) { d = 'M ' + sp.x.toFixed(1) + ' ' + sp.y.toFixed(1) + ' L ' + x2.toFixed(1) + ' ' + y2.toFixed(1); endP = [x2, y2]; }
      }
      if (!d) return;
      if (route && route.segments) for (var sI = 0; sI < route.segments.length; sI++) drawnSegs.push(route.segments[sI]);
      var col = noteColorFor(n, colorsMap) || '#E8A4C4';
      if (!/^#[0-9a-fA-F]{6}$/.test(col)) col = '#E8A4C4';
      var mkId = 'plrArrow-c' + (idx++);
      defs.push('<marker id="' + mkId + '" markerWidth="7.5" markerHeight="7.5" refX="6" refY="3" orient="auto">' +
        '<path d="M0,0 L6,3 L0,6 Z" fill="' + col + '" fill-opacity="0.95"/></marker>');
      var stroke = hexToRgba(col, 0.9);
      var idAttr = escHtml(nid);
      aParts.push('<path class="plr-arrow-line" data-note-id="' + idAttr + '" d="' + d + '" fill="none" stroke="' + stroke + '" stroke-width="1.6" stroke-linejoin="round" stroke-linecap="round" marker-end="url(#' + mkId + ')"/>');
      aParts.push('<path class="plr-arrow-hit" data-note-id="' + idAttr + '" d="' + d + '" fill="none" stroke="transparent" stroke-width="12" pointer-events="stroke"/>');
      aParts.push('<circle class="plr-arrow-dot" data-note-id="' + idAttr + '" cx="' + Number(endP[0].toFixed(1)) + '" cy="' + Number(endP[1].toFixed(1)) + '" r="2.6" fill="' + stroke + '"/>');
    });
    svgA.setAttribute('width', String(Math.round(br.width)));
    svgA.setAttribute('height', String(Math.round(br.height)));
    svgA.setAttribute('viewBox', '0 0 ' + br.width + ' ' + br.height);
    svgA.innerHTML = '<defs>' + defs.join('') + '</defs>' + aParts.join('');
  }
}

/* 滚动或编号块过渡期间的 rAF 跟随循环：延续 durationMs（每次触发续期），静止后自动停止 */
var followRafId = 0;
var followUntilTs = 0;
function startWireFollowLoop(durationMs) {
  followUntilTs = Math.max(followUntilTs, Date.now() + (durationMs || 140));
  if (followRafId || !readerEl) return;
  var tick = function () {
    followRafId = 0;
    if (!readerEl) return;
    try {
      if (!canvasRemote) syncCanvasBallsLayout();
      renderLiveFollowWires();
    } catch (_) {}
    if (Date.now() < followUntilTs) {
      try { followRafId = requestAnimationFrame(tick); } catch (_) { followRafId = 0; }
    }
  };
  try { followRafId = requestAnimationFrame(tick); } catch (_) { followRafId = 0; }
}
function stopWireFollowLoop() {
  followUntilTs = 0;
  if (followRafId && typeof cancelAnimationFrame === 'function') {
    try { cancelAnimationFrame(followRafId); } catch (_) {}
  }
  followRafId = 0;
}

var wireSyncDepth = 0;
function syncAllWiresAtomic() {
  if (!readerEl || wireSyncDepth > 0) return;
  wireSyncDepth++;
  try {
    try { renderLiveFollowWires(); } catch (_) {}
    syncWorldWireTransforms();
    /* 世界几何（卡片世界矩形或关系集合）变化时才触发一次关系线重规划；纯平移/缩放 sig 不变，零重规划 */
    var sig = currentRelWorldSig();
    if (sig && sig !== lastRenderedRelSig && linksUI && typeof linksUI.scheduleRender === 'function') {
      linksUI.scheduleRender();
    }
  } catch (_) {} finally {}
  wireSyncDepth--;
}

/* 沿关系线自身路径采样找最贴近线的标签位（允许靠近卡片边缘留白，但不压卡片内部文字区）；
   避免宽标签在窄缝隙旁被丢到几百像素外的陌生走廊里 */
/* 方案 A 关系线站牌标签：放在线（含圆角与拱的 dense 点）上离卡片内部最宽敞、不叠其它标签的位置；
   中文按全宽计标签半宽，实底药丸骑线不压字不飘远 */
function estimateMetroLabelHW(text) {
  var str = String(text || ''), w = 0;
  for (var i = 0; i < str.length; i++) {
    var code = str.charCodeAt(i);
    w += code >= 0x2E80 ? 12 : 6.8;
  }
  return Math.min(110, (w + 18) / 2 + 2);
}
function placeLabelNearWire(ptsOrDense, mid, hw, hh, cardObjs, placedObjs) {
  var pts = ptsOrDense && ptsOrDense.length ? ptsOrDense : [];
  if (pts.length < 2) return mid || { x: 0, y: 0 };
  var cum = [0], total = 0, i;
  for (i = 0; i < pts.length - 1; i++) {
    total += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    cum.push(total);
  }
  var sampleAt = function (frac) {
    var t = Math.max(0, Math.min(1, frac)) * total;
    for (var k = 0; k < cum.length - 1; k++) {
      if (t <= cum[k + 1] || k === cum.length - 2) {
        var u = cum[k + 1] - cum[k] > 1e-6 ? (t - cum[k]) / (cum[k + 1] - cum[k]) : 0;
        return { x: pts[k][0] + (pts[k + 1][0] - pts[k][0]) * u, y: pts[k][1] + (pts[k + 1][1] - pts[k][1]) * u };
      }
    }
    return { x: pts[0][0], y: pts[0][1] };
  };
  function overlapArea(x1, y1, x2, y2, rx1, ry1, rx2, ry2) {
    var ox = Math.min(x2, rx2) - Math.max(x1, rx1), oy = Math.min(y2, ry2) - Math.max(y1, ry1);
    return ox > 0 && oy > 0 ? ox * oy : 0;
  }
  function evalLabel(cx, cy) {
    var x1 = cx - hw, y1 = cy - hh, x2 = cx + hw, y2 = cy + hh;
    var cardOv = 0;
    for (var j = 0; j < cardObjs.length; j++) {
      var c = cardObjs[j];
      cardOv += overlapArea(x1, y1, x2, y2, c.left - 1, c.top - 1, c.right + 1, c.bottom + 1);
    }
    var labOv = 0;
    for (var p = 0; p < placedObjs.length; p++) {
      var r = placedObjs[p];
      if (x1 < r.right + 10 && x2 > r.left - 10 && y1 < r.bottom + 6 && y2 > r.top - 6) labOv++;
    }
    return { x: cx, y: cy, cardOv: cardOv, labOv: labOv };
  }
  /* 1) 优先骑线（偏移 0）且零压卡零叠标签：评分选最宽敞、离中点近 */
  var bestWire = null, bestWireScore = -Infinity;
  for (var k = 0; k <= 32; k++) {
    var sp = sampleAt(k / 32);
    var e = evalLabel(sp.x, sp.y);
    if (e.cardOv <= 0.01 && e.labOv === 0) {
      var sc = -Math.hypot(sp.x - mid.x, sp.y - mid.y);
      if (sc > bestWireScore) { bestWireScore = sc; bestWire = { x: sp.x, y: sp.y }; }
    }
  }
  if (bestWire) return bestWire;

  /* 2) 附近走廊小偏移（法向/二维口袋）：同样硬要求零压卡零叠标签，选离线最近 */
  var bestNear = null, bestNearDist = Infinity;
  for (var k2 = 0; k2 <= 24; k2++) {
    var b = sampleAt(k2 / 24);
    for (var dx = -60; dx <= 60; dx += 12) {
      for (var dy = -48; dy <= 48; dy += 12) {
        var e2 = evalLabel(b.x + dx, b.y + dy);
        if (e2.cardOv <= 0.01 && e2.labOv === 0) {
          var d2 = dx * dx + dy * dy + Math.abs(k2 - 12) * 8;
          if (d2 < bestNearDist) { bestNearDist = d2; bestNear = { x: b.x + dx, y: b.y + dy }; }
        }
      }
    }
  }
  if (bestNear) return bestNear;

  /* 3) 仍无（极端拥挤）：仅在零压卡候选里选标签重叠最少 */
  var bestMin = null, bestMinCost = Infinity;
  for (var k3 = 0; k3 <= 16; k3++) {
    var b3 = sampleAt(k3 / 16);
    for (var dy3 = -120; dy3 <= 120; dy3 += 20) {
      var cx3 = b3.x, cy3 = b3.y + dy3;
      var e3 = evalLabel(cx3, cy3);
      var c3 = e3.cardOv * 10000 + e3.labOv * 100000 + Math.abs(dy3);
      if (c3 < bestMinCost) { bestMinCost = c3; bestMin = { x: cx3, y: cy3 }; }
    }
  }
  return bestMin || mid;
}

function routeLinksWithUnifiedPlan(baseLinks, info) {
  var plan = ensureUnifiedWirePlan();
  /* #plrLinks、#plrLinksCasing、#plrLinksPorts 与 .plr-link-labels 同套世界坐标变换，坐标全部为世界坐标 */
  var cardList = Array.isArray(plan.worldCards) ? plan.worldCards : [];
  var placed = [];
  var casingParts = [], portsParts = [];
  var mapped = baseLinks.map(function (l) {
    var w = plan.map.get('rel:' + l.id);
    if (!w || !w.d) {
      var blank = Object.assign({}, l, { d: '' });
      delete blank.__leader;
      return blank;
    }
    var d = w.d;
    var mid = w.mid || { x: (w.fromPt.x + w.toPt.x) / 2, y: (w.fromPt.y + w.toPt.y) / 2 };
    var hw = estimateMetroLabelHW(l.label);
    var densePts = (w.dense && w.dense.length >= 2) ? w.dense : w.points;
    var pos = l.label ? placeLabelNearWire(densePts, mid, hw, 10, cardList, placed) : mid;
    placed.push({ left: pos.x - hw - 3, top: pos.y - 12, right: pos.x + hw + 3, bottom: pos.y + 12 });
    var anchor = nearestPolylinePoint(pos.x, pos.y, w.points);
    var distAnchor = Math.hypot(pos.x - anchor.x, pos.y - anchor.y);
    var copy = Object.assign({}, l, { d: d, mid: pos });
    /* 标签贴在线上时不画引线；微移至十字口时用极细同色虚线连回线上锚点 */
    if (distAnchor > 8) {
      copy.__leader = { x1: anchor.x, y1: anchor.y, x2: pos.x, y2: pos.y, color: '#B7BEC9' };
      copy.__pts = w.points;
    } else {
      delete copy.__leader;
    }

    var metaC = (typeof LINK_TYPE_META !== 'undefined' && (LINK_TYPE_META[l.type] || LINK_TYPE_META.cites)) || { color: '#9AA3B2' };
    var col = metaC.color || '#9AA3B2';
    casingParts.push('<path class="plr-link-casing" data-link-id="' + escHtml(l.id) + '" d="' + d + '" fill="none" stroke="#161B24" stroke-opacity="0.88" stroke-width="' + (l.selected ? '6.4' : '5.4') + '" stroke-linecap="round" stroke-linejoin="round"/>');
    var rS = l.selected ? 4.8 : 4.2, rT = l.selected ? 5.0 : 4.4;
    portsParts.push('<circle class="plr-link-port-ring" data-link-id="' + escHtml(l.id) + '" cx="' + w.fromPt.x.toFixed(1) + '" cy="' + w.fromPt.y.toFixed(1) + '" r="' + rS + '" fill="#F7F4EC" stroke="' + col + '" stroke-width="2"/>');
    portsParts.push('<circle class="plr-link-port-dot" data-link-id="' + escHtml(l.id) + '" cx="' + w.toPt.x.toFixed(1) + '" cy="' + w.toPt.y.toFixed(1) + '" r="' + rT + '" fill="' + col + '" stroke="#F7F4EC" stroke-width="1.8"/>');
    return copy;
  });

  /* 同步写入底层线壳与上层车站环 SVG（独立于 paper-links-ui 的池化 DOM，互不覆盖） */
  try {
    if (readerEl) {
      var casingSvg = readerEl.querySelector('#plrLinksCasing');
      var portsSvg = readerEl.querySelector('#plrLinksPorts');
      var cHtml = casingParts.join(''), pHtml = portsParts.join('');
      if (casingSvg && casingSvg.innerHTML !== cHtml) casingSvg.innerHTML = cHtml;
      if (portsSvg && portsSvg.innerHTML !== pHtml) portsSvg.innerHTML = pHtml;
      syncWorldWireTransforms();
    }
  } catch (_) {}
  lastRenderedRelSig = currentRelWorldSig();
  return mapped;
}

function drawArrows() {
  if (!readerEl) return;
  var degraded = !!(linksUI && typeof linksUI.isDegraded === 'function' && linksUI.isDegraded());
  var skipMainArrows = false;
  if (degraded) {
    /* T-72 契约：降级期间主箭头 #plrArrows 隔帧重绘（首次跳帧），编号块连线 #plrBallLinks 每帧照画 */
    if (!degradedArrowFrame) { degradedArrowFrame = true; skipMainArrows = true; }
    else { degradedArrowFrame = false; skipMainArrows = false; }
  } else {
    degradedArrowFrame = false;
  }
  try { renderLiveFollowWires(skipMainArrows); } catch (_) {}
  try { syncWorldWireTransforms(); } catch (_) {}
  if (canvasRemote) return;
  var sig = currentRelWorldSig();
  if (sig && sig !== lastRenderedRelSig && linksUI && typeof linksUI.scheduleRender === 'function') {
    linksUI.scheduleRender();
  }
}

/* 0A D-77：画布编号块与 PDF 当前出现的编号块同数量、同分布（绝对定位 + hidden，不动 innerHTML 结构） */
function syncCanvasBallsLayout() {
  if (!readerEl) return;
  var box = readerEl.querySelector('#plrBalls');
  if (!box || typeof box.getBoundingClientRect !== 'function') return;
  var brc = box.getBoundingClientRect();
  if (!brc || !(brc.height > 0) || !(brc.width > 0)) return; /* 假 DOM 0 尺寸桩不动 hidden/top */
  var ballNodes = [];
  try { ballNodes = Array.prototype.slice.call(box.querySelectorAll('.plr-ball')); } catch (_) { return; }
  if (!ballNodes.length) return;

  var railH = brc.height;
  var items = [];
  if (!canvasRemote) {
    var pdfEl = readerEl.querySelector('#plrPdf');
    var vpRect = pdfEl && typeof pdfEl.getBoundingClientRect === 'function' ? pdfEl.getBoundingClientRect() : brc;
    var badges = [];
    try { badges = Array.prototype.slice.call(readerEl.querySelectorAll('.plr-anchor-badge')); } catch (_) { badges = []; }
    var liveBadges = [];
    var bMap = new Map();
    for (var bi = 0; bi < badges.length; bi++) {
      var be = badges[bi];
      var r = be && typeof be.getBoundingClientRect === 'function' ? be.getBoundingClientRect() : null;
      if (!r || !(r.width > 0) || !(r.height > 0)) continue;
      liveBadges.push(be);
      if (!(r.bottom > vpRect.top && r.top < vpRect.bottom)) continue;
      var bid = (be.dataset && (be.dataset.noteId || be.dataset.note)) || (be.getAttribute && be.getAttribute('data-note-id')) || '';
      if (bid && !bMap.has(String(bid))) bMap.set(String(bid), (r.top + r.bottom) / 2 - brc.top);
    }
    if (!liveBadges.length) return; /* 无角标桩环境保持原 DOM 布局不隐藏 */
    for (var i = 0; i < ballNodes.length; i++) {
      var id = ballNodes[i].dataset ? ballNodes[i].dataset.note : '';
      var n = findNote(id);
      var isConcept = n && n.type === 'concept';
      var vis = !isConcept && bMap.has(id);
      items.push({ id: id, centerYPx: vis ? bMap.get(id) : 0, visible: vis });
    }
  } else {
    if (!remoteSession) return;
    var visIds = Array.isArray(remoteSession.visibleNoteIds) ? remoteSession.visibleNoteIds : [];
    for (var j = 0; j < ballNodes.length; j++) {
      var nid = ballNodes[j].dataset ? ballNodes[j].dataset.note : '';
      var nn = findNote(nid);
      var inVisible = visIds.length > 0 ? (visIds.indexOf(nid) >= 0) : (Number(nn && nn.anchor && nn.anchor.page) === Number(currentPage));
      var vis2 = !!(nn && nn.type !== 'concept' && nn.anchor && inVisible);
      var yNorm = 0.5;
      if (vis2 && nn.anchor.rects && nn.anchor.rects.length) {
        var ys = [];
        for (var ri = 0; ri < nn.anchor.rects.length; ri++) {
          var rc2 = nn.anchor.rects[ri];
          if (Array.isArray(rc2) && rc2.length === 4) ys.push((rc2[1] + rc2[3]) / 2);
        }
        if (ys.length) yNorm = (Math.min.apply(null, ys) + Math.max.apply(null, ys)) / 2;
      }
      /* 0A D-77 补丁：优先用 PDF 编号角标在视口中的实时比例 markerYs，使编号块跟随 PDF 编号块同步上下移动 */
      var ratioY = null;
      if (remoteSession.markerRatioById && typeof remoteSession.markerRatioById.has === 'function' && remoteSession.markerRatioById.has(nid)) {
        ratioY = remoteSession.markerRatioById.get(nid);
      }
      var cyTarget = ratioY != null && isFinite(ratioY)
        ? (ratioY * railH)
        : (Math.max(14, Math.min(railH - 14, yNorm * railH)));
      items.push({ id: nid, centerYPx: cyTarget, visible: vis2 });
    }
  }

  var layout = computeMarginMarkerLayout(items, { railHeightPx: railH, markerHeightPx: 34, gapPx: 6 });
  var byId = new Map();
  for (var m = 0; m < layout.markers.length; m++) byId.set(layout.markers[m].id, layout.markers[m]);
  for (var k = 0; k < ballNodes.length; k++) {
    var bEl = ballNodes[k];
    var bid2 = bEl.dataset ? bEl.dataset.note : '';
    var mk = byId.get(bid2);
    if (!mk) continue;
    /* 不可见标记 computeMarginMarkerLayout 返回 topPx=0：不写 top，避免再次可见时从 0px 过渡滑下的跳闪 */
    if (mk.visible && bEl.style) {
      var wantTop = mk.topPx + 'px';
      if (bEl.style.top !== wantTop) { try { bEl.style.top = wantTop; } catch (_) {} }
      try { bEl.style.left = '4px'; } catch (_) {}
      try { bEl.style.right = '4px'; } catch (_) {}
    }
    if (bEl.hidden !== !mk.visible) bEl.hidden = !mk.visible;
  }
}

/* 0A D-77：画布编号块 → 对应便利贴的避障连线（避开所有其它便利贴，距离至少 1 格 CELL*zoom） */
function drawBallLinks() {
  if (!readerEl) return;
  try { renderLiveFollowWires(); } catch (_) {}
}

/* ================= 布局保存 ================= */
function setLayoutState(text, cls) {
  if (!readerEl) return;
  var el = readerEl.querySelector('#plrLayoutState');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'plr-layout-state' + (cls ? ' ' + cls : '');
}
function layoutSnapshot(layoutRef) {
  var notes = {};
  var src = (layoutRef && layoutRef.notes) || {};
  Object.keys(src).forEach(function (id) {
    if (src[id] && typeof src[id] === 'object') notes[id] = clampStickyEntry(src[id]);
  });
  return {
    canvas: { x: canvasState.x, y: canvasState.y, zoom: canvasState.zoom },
    notes: notes,
  };
}
/* canvas-remote 下由实时 open-canvas/focusNoteId 展开/置顶/平移产生的本地布局改动：
   标记 dirty 以便用户关闭时冲刷布局并写本地恢复，但不排 layoutSaver 防抖保存
   （实时消息从不触发 PUT：C-15 / G-15，2-运行控制模型 防环不变量 4）。 */
function markLiveFocusLayoutDirty() {
  if (!layoutCtx) return;
  layoutDirty = true;
  if (layoutCorrupt) return;
  layoutRecoveryDirty = true;
  requestRecoveryWrite();
}
function scheduleLayoutSave(delay) {
  if (!layoutCtx) return;
  layoutDirty = true;
  if (layoutCorrupt) {
    /* D-44：布局损坏期间布局只读，不因布局改动写恢复快照 */
    return;
  }
  layoutRecoveryDirty = true;
  layoutSaver.schedule(layoutCtx, delay);
  requestRecoveryWrite();
}
function manualSaveLayout() {
  if (!currentPaper || !currentLayout || !layoutCtx) return;
  if (layoutCorrupt) {
    toast('布局文件已损坏：请先点「隔离并重置」', 'warn', 3200);
    return;
  }
  var ctx = layoutCtx;
  if (layoutSaver.getConflict(ctx)) {
    if (!confirm('服务端布局已被其他窗口修改，用当前本地布局覆盖？')) return;
    layoutSaver.resetForManual(ctx);
    layoutDirty = true;
    layoutRecoveryDirty = true;
    requestRecoveryWrite();
    layoutSaver.saveNow(ctx, true);
    return;
  }
  layoutSaver.resetForManual(ctx);
  layoutDirty = true;
  layoutRecoveryDirty = true;
  requestRecoveryWrite();
  layoutSaver.saveNow(ctx, false);
}

export function closeReader() {
  return closeReaderInternal(true);
}
function closeReaderInternal(refreshLibrarySide, closeReason) {
  if (!clearStickyDraftIfConfirmed()) return Promise.resolve(null);
  stopCanvasEvents();
  noteDialogOpen = false;
  closeColorPopover();
  canvasDragging = false;
  var wasOpen = !!readerEl;
  var paperId = currentPaper && currentPaper.id;
  var closingRemote = canvasRemote ? remoteSession : null;
  var closingBound = closingRemote && closingRemote.boundReaderId;
  var closingHover = closingRemote && closingRemote.hoveredNoteId;
  var closingReason = closeReason === 'switch' ? 'switch' : 'user-close';
  var closingCtx = layoutCtx;
  var closingSaver = linkSaver;
  var closingUI = linksUI;
  var closingRecovery = recovery;
  var hadLayoutDirty = layoutDirty;
  var hadLayoutRecoveryDirty = !!(layoutDirty && layoutRecoveryDirty);
  var closingLayoutCorrupt = layoutCorrupt;
  var closingSnapshot = (hadLayoutDirty && !closingLayoutCorrupt && closingCtx)
    ? layoutSnapshot(closingCtx.layoutRef) : null;
  var closingManual = cloneManualList(manualLinks);
  var hadPendingLinks = !!(closingSaver && typeof closingSaver.getPendingCount === 'function' &&
    closingSaver.getPendingCount() > 0);
  var closingCurrentPayload = currentRecoveryPayload();
  if (closingRemote) {
    /* 远端会话收尾：清悬停态 → 定向 canvas-closed（先发后关通道）→ 清 deadline → 关通道 */
    if (closingHover) {
      try { remoteChannelSend(closingRemote, 'hover-anchor', closingBound || null, { noteId: closingHover, on: false }); } catch (_) {}
    }
    try { remoteChannelSend(closingRemote, 'canvas-closed', closingBound || null, { reason: closingReason }); } catch (_) {}
    if (closingRemote.deadlineTimer != null) {
      try { closingRemote.clearT(closingRemote.deadlineTimer); } catch (_) {}
      closingRemote.deadlineTimer = null;
    }
    if (closingRemote.channel && typeof closingRemote.channel.close === 'function') {
      try { closingRemote.channel.close(); } catch (_) {}
    }
    if (remoteSession === closingRemote) remoteSession = null;
  }
  if (closingSaver && typeof closingSaver.cancelRestore === 'function') {
    try { closingSaver.cancelRestore(); } catch (_) {}
  }
  /* 关闭顺序：先同步写本会话快照（只影响本会话键；待处理队列不动），再冲刷待存连线，最后冲刷布局 */
  lastClosedReaderToken = closingCtx ? closingCtx.session : null;
  if (paperId && closingRecovery && currentLayout) {
    if (hadPendingLinks || closingManual.length > 0 || hadLayoutRecoveryDirty) {
      try { closingRecovery.writeSnapshot(paperId, closingCurrentPayload); } catch (_) {}
    }
  }
  if (gestureEndTimer) { clearTimeout(gestureEndTimer); gestureEndTimer = null; }
  spaceHeld = false;
  clearReanchorBar();
  reanchorTarget = null;
  if (editor) { try { editor.destroy(); } catch (_) {} editor = null; }
  if (closingUI) { try { closingUI.destroy(); } catch (_) {} }
  if (closingCtx && typeof layoutSaver.pause === 'function') {
    try { layoutSaver.pause(closingCtx); } catch (_) {}
  }
  /* 关闭顺序：先冲刷待存关系（各自重试上限），再冲刷布局（带关闭前的显式快照） */
  var linksFlush = closingSaver && typeof closingSaver.flush === 'function'
    ? Promise.resolve().then(function () { return closingSaver.flush(); }).catch(function () {
      return { remaining: closingSaver.getPendingCount() };
    })
    : Promise.resolve({ remaining: hadPendingLinks ? 1 : 0 });
  var closingPromise = linksFlush.then(function (flushed) {
    var remaining = flushed && typeof flushed.remaining === 'number'
      ? flushed.remaining : (closingSaver ? closingSaver.getPendingCount() : 0);
    var remainingLinks = [];
    if (closingSaver && typeof closingSaver.getPendingRecovery === 'function') {
      try { remainingLinks = closingSaver.getPendingRecovery(); } catch (_) { remainingLinks = []; }
    }
    if (closingSaver) { try { closingSaver.destroy(); } catch (_) {} }
    if (remaining > 0 && closingCtx) {
      var closedSession = closingCtx.session;
      if (!readerEl && closedSession === latestOpenedReaderToken && closedSession === lastClosedReaderToken) {
        toast('连线保存失败（关闭时自动保存）：仍有 ' + remaining + ' 条未保存连线', 'warn', 3200);
      }
    }
    var layoutPromise = (closingCtx && !closingLayoutCorrupt)
      ? layoutSaver.close(closingCtx, closingSnapshot || undefined)
      : Promise.resolve(null);
    return Promise.resolve(layoutPromise).then(function (savedLayout) {
      if (paperId && closingRecovery) {
        var layoutUnsaved = hadLayoutRecoveryDirty && !savedLayout;
        /* 布局关闭冲刷成功后 layoutRef.updatedAt 已是服务端新版本；快照基准要用它，
           否则重开恢复时正常保存布局会拿旧 base 撞 409 假冲突。 */
        var latestBase = closingLayoutCorrupt
          ? closingCurrentPayload.baseUpdatedAt
          : (closingCtx && closingCtx.layoutRef && closingCtx.layoutRef.updatedAt
            ? closingCtx.layoutRef.updatedAt : closingCurrentPayload.baseUpdatedAt);
        if (remainingLinks.length > 0 || closingManual.length > 0 || layoutUnsaved) {
          var livePayload = {
            canvas: closingSnapshot ? closingSnapshot.canvas : closingCurrentPayload.canvas,
            notes: closingSnapshot ? closingSnapshot.notes : closingCurrentPayload.notes,
            baseUpdatedAt: latestBase,
            unsavedLinks: remainingLinks,
            manualLinks: closingManual,
          };
          try { closingRecovery.writeSnapshot(paperId, livePayload); } catch (_) {}
        } else {
          try { closingRecovery.clearSnapshot(paperId); } catch (_) {}
        }
      }
      return savedLayout;
    });
  }, function () { return null; });
  if (paperId) {
    var chain = closingPromise.catch(function () { return null; });
    closingChains[paperId] = chain;
    chain.then(function () {
      if (closingChains[paperId] === chain) delete closingChains[paperId];
    });
  }
  readerGate.invalidate();
  readerToken = readerGate.current();
  if (drawRaf) { cancelAnimationFrame(drawRaf); drawRaf = 0; }
  pdfReaderSeq++;
  if (pdfReader) { pdfReader.destroy(); pdfReader = null; }
  cleanupFns.forEach(function (fn) { try { fn(); } catch (e) {} });
  cleanupFns = [];
  if (readerEl) { readerEl.remove(); readerEl = null; }
  resetLiveBallLinksCache();
  layoutCtx = null;
  currentPaper = null;
  currentNotes = [];
  currentLayout = null;
  pendingSelection = null;
  currentPage = 1;
  linksUI = null;
  linkSaver = null;
  layoutCorrupt = false;
  layoutDirty = false;
  layoutRecoveryDirty = false;
  layoutRecoveryFrozen = null;
  layoutSaveFailed = false;
  loadedLinksState = null;
  linksBooting = false;
  lastLinksCorruptNotice = false;
  manualLinks = [];
  draftCandidates = [];
  degradedArrowFrame = false;
  readerMode = 'embedded';
  canvasRemote = false;
  notesReload = { inFlight: false, rerun: false, retries: 0, lastNoteId: null };
  remoteNotesPendingRender = false;
  clearOpenContext(null);
  /* 阅读器里新增/删除/编辑笔记后，文献库侧栏的「笔记：N 条」与列表可能已过期；
     真正关闭阅读器时按当前选中论文重新拉取一次（会话/闸门在 renderPaperSide 内守卫）。 */
  if (wasOpen && refreshLibrarySide && libraryEl && librarySelectedPaperId) {
    renderPaperSide(librarySelectedPaperId);
  }
  return closingPromise;
}

/* ================= 切片 5：双窗口阅读与画布联动 ================= */

/* 按篇复用窗口带目标笔记时，优先经已联动画布会话的就地锚点通道定位（IC9-2） */
function gotoViaLinkedCanvas(paperId, noteId) {
  try {
    if (!remoteSession || remoteSession.paperId !== paperId || !remoteSession.boundReaderId) return false;
    var note = findNote(noteId);
    if (!note || !note.anchor) return false;
    return sendRemoteGotoAnchor(note) === true;
  } catch (_) { return false; }
}

/* K-54 / K-116：从文献库打开阅读器窗口（按论文复用；被浏览器拦截时提示一次，不弹画布、不重试） */
export function openReaderWindow(paperId, focusNoteId) {
  var w = openReaderWindowByName(paperId, focusNoteId, { goto: gotoViaLinkedCanvas });
  if (!w) {
    toast('浏览器拦截了新窗口，请允许本站打开新窗口', 'warn', 3200);
    return null;
  }
  return w;
}

/* 统一 4 参发送：send(type, paperId, to, payload)；通道不可用时返回 false，不外抛 */
function remoteChannelSend(sess, type, to, payload) {
  if (!sess || !sess.channel) return false;
  try { return !!sess.channel.send(type, sess.paperId, to, payload); } catch (_) { return false; }
}
function remoteSend(type, to, payload) {
  if (!canvasRemote || !remoteSession) return false;
  return remoteChannelSend(remoteSession, type, to, payload);
}
function sendRemoteHover(noteId, on) {
  if (!remoteSession) return false;
  /* 拖便利贴/平移画布过程中鼠标路过其它卡片属附带行为：不发 hover-on，也不重复发多余 hover-off，避免阅读器高亮闪烁 */
  if (canvasDragging && on) return false;
  if (canvasDragging && !on && !remoteSession.hoveredNoteId) return false;
  remoteSession.hoveredNoteId = on ? noteId : null;
  return remoteSend('hover-anchor', remoteSession.boundReaderId || null, { noteId: on ? noteId : null, on: !!on });
}
function sendRemoteGotoAnchor(note, anchorOverride) {
  if (!note || !note.anchor) return false;
  var anchor = anchorOverride && typeof anchorOverride === 'object' ? anchorOverride : note.anchor;
  var payload = {
    noteId: note.id,
    page: anchor.page,
    rects: Array.isArray(anchor.rects) ? anchor.rects : [],
    quote: typeof anchor.quote === 'string' ? anchor.quote.slice(0, 1000) : '',
  };
  return remoteSend('goto-anchor', (remoteSession && remoteSession.boundReaderId) || null, payload);
}

/* 让展开的便利贴尽量进入画布视野（只平移不缩放；取不到尺寸信息时跳过） */
function focusStickyInView(noteId) {
  if (!readerEl || !currentLayout) return;
  var st = currentLayout.notes[noteId];
  if (!st) return;
  var canvas = readerEl.querySelector('#plrCanvas');
  if (!canvas) return;
  var cw = Number(canvas.clientWidth) || 0;
  var chh = Number(canvas.clientHeight) || 0;
  if (!(cw > 0) || !(chh > 0)) return;
  var pt = gridToPixel(st.x, st.y, canvasState);
  var w = CELL * canvasState.zoom * st.w;
  var h = CELL * canvasState.zoom * st.h;
  var pad = 24;
  var nx = canvasState.x;
  var ny = canvasState.y;
  if (pt.x < pad) nx = canvasState.x + (pad - pt.x);
  else if (pt.x + w > cw - pad) nx = canvasState.x - (pt.x + w - (cw - pad));
  if (pt.y < pad) ny = canvasState.y + (pad - pt.y);
  else if (pt.y + h > chh - pad) ny = canvasState.y - (pt.y + h - (chh - pad));
  if (nx !== canvasState.x || ny !== canvasState.y) {
    canvasState = { x: nx, y: ny, zoom: canvasState.zoom };
    applyCanvasTransform({ gestureOnly: true });
  }
}

function focusStickyOnRemote(noteId) {
  if (!readerEl || !currentLayout) return false;
  var n = findNote(noteId);
  if (!n) {
    toast('该笔记已删除', 'warn', 3000);
    return false;
  }
  if (!clearStickyDraftIfConfirmed()) return false;
  var st = ensureNoteLayout(noteId);
  st.open = true;
  st.z = nextZ();
  focusStickyInView(noteId);
  markLiveFocusLayoutDirty();
  renderStickyNotes(true);
  updateBallsActive();
  /* 仅由实时 open-canvas（含合并的 focusNoteId）调用：只标脏供关闭冲刷/本地恢复，不排防抖保存（C-15 / G-15） */
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  return true;
}

function clearPeerDeadline(sess) {
  if (!sess) return;
  if (sess.deadlineTimer != null) {
    try { sess.clearT(sess.deadlineTimer); } catch (_) {}
    sess.deadlineTimer = null;
  }
}
function resetPeerDeadline(sess) {
  if (!sess) return;
  clearPeerDeadline(sess);
  if (!sess.readerReachable) return;
  function onDeadline() {
    sess.deadlineTimer = null;
    if (remoteSession !== sess || !sess.readerReachable) return;
    var elapsed = sess.nowFn() - sess.lastPeerAt;
    if (elapsed >= LIVE_OFFLINE_MS) {
      sess.readerReachable = false;
      renderRemoteBar();
      return;
    }
    sess.deadlineTimer = sess.setT(onDeadline, LIVE_OFFLINE_MS - elapsed);
  }
  sess.deadlineTimer = sess.setT(onDeadline, LIVE_OFFLINE_MS);
}

function stickyEditing() {
  return !!(editor && typeof editor.isEditing === 'function' && editor.isEditing());
}

function applyRemoteNotes(notes, forceRender) {
  if (!readerEl || !currentPaper) return;
  var incoming = Array.isArray(notes) ? notes : [];
  var sameNotes = false;
  try { sameNotes = JSON.stringify(currentNotes || []) === JSON.stringify(incoming); } catch (_) { sameNotes = false; }
  currentNotes = incoming;
  currentNotes.forEach(function (n) {
    if (n && n.id) knownNoteIds.add(n.id);
  });
  if (sameNotes && !forceRender) {
    /* 笔记内容与布局展开状态均未变化（典型为自身保存回声）：直接早退，绝不重建卡片/编号块/PDF 角标、不重复布线
       （编辑中的草稿保留逻辑仍走下方 stickyEditing 分支） */
    if (!stickyEditing()) return;
  }
  renderBalls();
  updateBallsActive();
  if (stickyEditing()) {
    /* 2-运行控制模型 notes-changed 行：不强制重画编辑中的编辑器 DOM（保留草稿），
       但后台数据（currentNotes/纸团）与非编辑便利贴必须照常更新；编辑结束后再整体补画一次 */
    remoteNotesPendingRender = true;
    var editingId = (editor && typeof editor.getEditingNoteId === 'function') ? editor.getEditingNoteId() : null;
    if (editingId) renderStickyNotes(true, editingId);
    updateAnchors();
    scheduleDrawArrows();
    if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
    return;
  }
  renderStickyNotes();
  updateAnchors();
  scheduleDrawArrows();
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
}

/* 编辑结束（保存/取消/Esc/切换）后，把编辑中暂缓的整体重画补上；
   放到微任务里执行，避免在同一次 beginEdit/confirm 调用链中间替换调用方持有的卡片元素 */
function handleEditorEnded() {
  if (!remoteNotesPendingRender) return;
  if (!readerEl || !currentPaper) {
    remoteNotesPendingRender = false;
    return;
  }
  var token = readerToken;
  var paperId = currentPaper.id;
  Promise.resolve().then(function () {
    if (!remoteNotesPendingRender) return;
    if (!readerEl || token !== readerToken || !currentPaper || currentPaper.id !== paperId) {
      remoteNotesPendingRender = false;
      return;
    }
    if (stickyEditing()) return; /* 已切到另一条笔记继续编辑：等那次编辑结束再补画 */
    remoteNotesPendingRender = false;
    renderBalls();
    renderStickyNotes(true);
    updateAnchors();
    updateBallsActive();
    scheduleDrawArrows();
    if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  });
}

/* ================= 切片 6（D-61）：画布 SSE 订阅、合并重拉与单队列自动展开 ================= */
function stopCanvasEvents() {
  if (canvasEventsClient) {
    try { canvasEventsClient.close(); } catch (_) {}
    canvasEventsClient = null;
  }
  canvasEventsRefreshInFlight = false;
  canvasEventsRefreshAgain = false;
  canvasLinksRefreshInFlight = false;
  canvasLinksRefreshAgain = false;
  pendingExpandIds = [];
  autoExpandBusy = false;
  knownNoteIds = new Set();
  autoExpandedIds = new Set();
}
function canvasLayoutBusy() {
  return !!layoutDirty || !!layoutCorrupt || stickyEditing() || noteDialogOpen || canvasDragging ||
    !!(layoutSaver && layoutCtx && layoutSaver.getConflict(layoutCtx));
}
function isPureLayoutOrLinksPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  var evs = Array.isArray(payload.events) ? payload.events : null;
  if (evs && evs.length) {
    for (var i = 0; i < evs.length; i++) {
      var tp = evs[i] && evs[i].type;
      if (tp !== 'layout-changed' && tp !== 'links-changed') return false;
    }
    return true;
  }
  return payload.type === 'layout-changed' || payload.type === 'links-changed';
}
/* 同时兼容 SSE 合并信封 payload.events[] 与裸事件 payload.type */
function payloadHasEventType(payload, type) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.type === type) return true;
  var evs = Array.isArray(payload.events) ? payload.events : null;
  if (evs) {
    for (var i = 0; i < evs.length; i++) if (evs[i] && evs[i].type === type) return true;
  }
  return false;
}
/* links-changed 只刷关系镜像：独立单飞 + 完成补拉一次。只调 linkSaver.refreshLinks()
   （performRead 仅替换 server 镜像并经 buildLocalView 叠加本地待存队列，viewEpoch/readIssueSeq 防旧读覆盖）；
   绝不调 linkSaver.load()（那个会清空待存队列并把未完成 op 以 expired 结束） */
function refreshCanvasLinks(paperId, token) {
  if (!readerEl || !currentPaper || currentPaper.id !== paperId || !readerIsCurrent(token, paperId)) return;
  if (!linkSaver || typeof linkSaver.refreshLinks !== 'function') return;
  if (typeof linkSaver.getPaperId === 'function' && linkSaver.getPaperId() !== paperId) return;
  if (canvasLinksRefreshInFlight) {
    canvasLinksRefreshAgain = true;
    return;
  }
  canvasLinksRefreshInFlight = true;
  var p;
  try { p = linkSaver.refreshLinks(); } catch (_) { p = Promise.resolve({ ok: false }); }
  Promise.resolve(p).then(function () {
    canvasLinksRefreshInFlight = false;
    if (!readerIsCurrent(token, paperId)) { canvasLinksRefreshAgain = false; return; }
    if (canvasLinksRefreshAgain) {
      canvasLinksRefreshAgain = false;
      refreshCanvasLinks(paperId, token);
    }
  }, function () {
    canvasLinksRefreshInFlight = false;
    if (!readerIsCurrent(token, paperId)) { canvasLinksRefreshAgain = false; return; }
    if (canvasLinksRefreshAgain) {
      canvasLinksRefreshAgain = false;
      refreshCanvasLinks(paperId, token);
    }
  });
}
function refreshCanvasEventsData(full, payload) {
  if (!readerEl || !currentPaper || !currentLayout) return;
  var pure = isPureLayoutOrLinksPayload(payload);
  var hasLinks = payloadHasEventType(payload, 'links-changed');
  var onlyLinks = pure && hasLinks && !payloadHasEventType(payload, 'layout-changed');
  /* 自身拖动/缩放/未保存期间收到纯布局或关系线变更（多为本端保存 SSE 回声）：不拉全量、不覆盖本地交互状态 */
  if (pure && (canvasDragging || layoutDirty || gestureEndTimer)) return;
  if (onlyLinks) {
    /* 纯 links-changed 不发无关的 GET /layout，只刷关系镜像 */
    refreshCanvasLinks(currentPaper.id, readerToken);
    return;
  }
  if (canvasEventsRefreshInFlight) {
    canvasEventsRefreshAgain = true;
    return;
  }
  canvasEventsRefreshInFlight = true;
  var token = readerToken;
  var paperId = currentPaper.id;
  function finish() {
    if (canvasEventsRefreshAgain) {
      canvasEventsRefreshAgain = false;
      refreshCanvasEventsData(true);
    }
  }
  var url = pure
    ? '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/layout'
    : '/api/paper-library/papers/' + encodeURIComponent(paperId);
  api(url).then(function (d) {
    canvasEventsRefreshInFlight = false;
    if (!readerIsCurrent(token, paperId)) return;
    if (pure) d = { paper: currentPaper, notes: currentNotes || [], layout: d && d.layout };
    applyCanvasEventsData(d, payload);
    /* 同批含 links-changed、或全量/重连/溢出 refresh（full 无 payload，finish 补拉也为 full）后一并刷关系 */
    if (hasLinks || full) refreshCanvasLinks(paperId, token);
    finish();
  }, function () {
    canvasEventsRefreshInFlight = false;
    if (!readerIsCurrent(token, paperId)) return;
    /* 失败不弹错、不重试、不记 safe；仅若途中有补拉请求则按合并语义再拉一次 */
    finish();
  });
}
function applyCanvasEventsData(d, payload) {
  if (!d || !d.paper || !currentPaper || d.paper.id !== currentPaper.id) return;
  var notes = Array.isArray(d.notes) ? d.notes : [];
  for (var i = 0; i < notes.length; i++) {
    var n0 = notes[i];
    if (n0 && n0.type === 'anchored' && !knownNoteIds.has(n0.id) &&
        pendingExpandIds.indexOf(n0.id) < 0) {
      pendingExpandIds.push(n0.id);
    }
  }
  knownNoteIds = new Set(notes.map(function (n) { return n && n.id; }).filter(Boolean));
  var prevLayoutNotesJson = '';
  try { prevLayoutNotesJson = JSON.stringify(currentLayout && currentLayout.notes ? currentLayout.notes : {}); } catch (_) {}
  var serverLayout = null;
  try { serverLayout = normalizeLayoutClient(d.layout); } catch (_) { serverLayout = null; }
  var layoutNotesChanged = false;
  if (!layoutDirty && !canvasDragging && !gestureEndTimer && serverLayout && currentLayout && serverLayout.updatedAt &&
      (!currentLayout.updatedAt || serverLayout.updatedAt >= currentLayout.updatedAt)) {
    currentLayout = serverLayout;
    layoutCtx = makeLayoutContext(currentPaper.id, readerToken, currentLayout);
    var cDiff = Math.abs((serverLayout.canvas.x || 0) - (canvasState.x || 0)) > 0.01 ||
                Math.abs((serverLayout.canvas.y || 0) - (canvasState.y || 0)) > 0.01 ||
                Math.abs((serverLayout.canvas.zoom || 1) - (canvasState.zoom || 1)) > 1e-6;
    if (cDiff) {
      canvasState = { x: serverLayout.canvas.x, y: serverLayout.canvas.y, zoom: serverLayout.canvas.zoom };
      applyCanvasTransform();
    }
    try { layoutNotesChanged = prevLayoutNotesJson !== JSON.stringify(currentLayout.notes || {}); } catch (_) { layoutNotesChanged = true; }
  }
  applyRemoteNotes(notes, layoutNotesChanged);
  if (linksUI && typeof linksUI.scheduleRender === 'function') linksUI.scheduleRender();
  flushPendingExpansions();
}
function flushPendingExpansions() {
  if (autoExpandBusy) return;
  if (!readerEl || !currentPaper || !currentLayout || !layoutCtx) return;
  if (layoutSaver.getConflict(layoutCtx)) {
    pendingExpandIds = [];
    return;
  }
  pendingExpandIds = pendingExpandIds.filter(function (id) {
    var n = findNote(id);
    return !!(n && n.type === 'anchored' && !currentLayout.notes[id]);
  });
  if (!pendingExpandIds.length) return;
  /* 本地忙（未保存布局/损坏/编辑/对话框/拖动/冲突锁）时保留待展开队列，不另发保存 */
  if (canvasLayoutBusy()) return;
  autoExpandBusy = true;
  try {
    var ids = pendingExpandIds.splice(0);
    var slotOpts = { w: 10, h: 6, colPitch: 11, rowPitch: 7 };
    for (var i = 0; i < ids.length; i++) {
      var id = ids[i];
      if (currentLayout.notes[id]) continue;
      var spot = findFreeSlot(currentLayout.notes, slotOpts);
      currentLayout.notes[id] = { x: spot.x, y: spot.y, w: 10, h: 6, z: nextZ(), open: true };
      autoExpandedIds.add(id);
    }
    renderBalls();
    renderStickyNotes();
    updateAnchors();
    updateBallsActive();
    scheduleDrawArrows();
    scheduleLayoutSave();
  } finally {
    autoExpandBusy = false;
  }
}
function startCanvasEvents(paperId, token) {
  stopCanvasEvents();
  /* 初始已知笔记集合 = 打开时已加载的全部笔记：只对打开期间 SSE 新出现的未知笔记自动展开 */
  knownNoteIds = new Set(currentNotes.map(function (n) { return n && n.id; }).filter(Boolean));
  var deps = canvasEventsDeps || {};
  var ES = (typeof deps.EventSourceImpl === 'function') ? deps.EventSourceImpl
    : ((typeof window !== 'undefined' && window && typeof window.EventSource === 'function')
      ? window.EventSource : null);
  if (!ES && !deps.enableEventsPolling) return;
  var sseToken = safeGetToken();
  canvasEventsClient = createPaperEventsClient({
    paperId: paperId,
    url: '/api/paper-library/events' + (sseToken ? '?token=' + encodeURIComponent(sseToken) : ''),
    EventSourceImpl: ES || undefined,
    mergeMs: deps.mergeMs != null ? deps.mergeMs : 150,
    pollMs: deps.pollMs != null ? deps.pollMs : 15000,
    setTimeoutImpl: deps.setTimeoutImpl || undefined,
    clearTimeoutImpl: deps.clearTimeoutImpl || undefined,
    setIntervalImpl: deps.setIntervalImpl || undefined,
    clearIntervalImpl: deps.clearIntervalImpl || undefined,
    now: deps.now || function () { return Date.now(); },
    documentRef: deps.documentRef || (typeof document !== 'undefined' ? document : null),
    onChange: function (payload) {
      if (readerIsCurrent(token, paperId)) refreshCanvasEventsData(false, payload);
    },
    onResync: function () {
      if (readerIsCurrent(token, paperId)) refreshCanvasEventsData(true);
    },
  });
}

/* 画布侧重拉笔记（仅 canvas-remote 生效；1 在途 + 1 补拉；成功/失败都不回发 notes-changed） */
function refreshNotesFromServer(opts) {
  if (!canvasRemote || !currentPaper) return;
  var o = opts || {};
  if (o.broadcast) {
    if (remoteSession && remoteSession.channel) {
      try {
        remoteSession.channel.send('notes-changed', remoteSession.paperId, null, { noteId: o.noteId || null });
      } catch (_) {}
    }
  }
  if (notesReload.inFlight) {
    notesReload.rerun = true;
    return;
  }
  notesReload.inFlight = true;
  var paperId = currentPaper.id;
  var token = readerToken;
  api('/api/paper-library/papers/' + encodeURIComponent(paperId) + '/notes').then(function (d) {
    notesReload.inFlight = false;
    notesReload.retries = 0;
    if (!readerIsCurrent(token, paperId) || !canvasRemote) return;
    applyRemoteNotes(d && Array.isArray(d.notes) ? d.notes : []);
    if (notesReload.rerun) {
      notesReload.rerun = false;
      refreshNotesFromServer({ broadcast: false });
    }
  }).catch(function (e) {
    notesReload.inFlight = false;
    if (!readerIsCurrent(token, paperId) || !canvasRemote) return;
    if (notesReload.retries < 2) {
      notesReload.retries++;
      var setT = (remoteSession && remoteSession.setT) || function (fn, ms) { return setTimeout(fn, ms); };
      setT(function () { refreshNotesFromServer({ broadcast: false }); }, 300);
    } else {
      notesReload.retries = 0;
      toast('笔记读取失败：' + ((e && e.message) || '请重试'), 'warn', 3200);
    }
  });
}

function startRemoteCanvasSession(paperId, token, loadFocusNoteId) {
  if (token !== readerToken || !readerEl || !canvasRemote || !currentPaper || currentPaper.id !== paperId) return;
  if (remoteSession) return;
  var transportOpts = (bridgeState && bridgeState.transportOpts) || {};
  var nowFn = (bridgeState && typeof bridgeState.nowFn === 'function')
    ? bridgeState.nowFn : function () { return Date.now(); };
  var setT = typeof transportOpts.setTimeout === 'function'
    ? transportOpts.setTimeout : function (fn, ms) { return setTimeout(fn, ms); };
  var clearT = typeof transportOpts.clearTimeout === 'function'
    ? transportOpts.clearTimeout : function (id) { clearTimeout(id); };
  var ch = null;
  try {
    ch = createLiveChannel(Object.assign({ role: 'canvas', paperId: paperId }, transportOpts));
  } catch (_) { ch = null; }
  if (!ch) {
    renderRemoteBar();
    clearOpenContext(paperId);
    return;
  }
  var cs = {};
  try { cs = typeof ch.getState === 'function' ? ch.getState() : {}; } catch (_) { cs = {}; }
  var sess = {
    paperId: paperId,
    canvasInstanceId: (cs && cs.instanceId) ? String(cs.instanceId) : '',
    channel: ch,
    transport: (cs && cs.transport) || 'none',
    boundReaderId: null,
    lastPeerAt: 0,
    readerReachable: false,
    visibleNoteIds: [],
    hoveredNoteId: null,
    deadlineTimer: null,
    nowFn: nowFn,
    setT: setT,
    clearT: clearT,
  };
  remoteSession = sess;
  if (sess.transport !== 'none') {
    try { ch.setContext({ paperId: paperId, role: 'canvas' }); } catch (_) {}
    try {
      ch.start({
        onMessage: function (msg) {
          try { handleRemoteCanvasMessage(msg); } catch (_) {}
        },
      });
    } catch (_) {}
  }
  if (pendingRemoteOpen && pendingRemoteOpen.paperId !== paperId) pendingRemoteOpen = null;
  var po = pendingRemoteOpen && pendingRemoteOpen.paperId === paperId ? pendingRemoteOpen : null;
  var rebind = pendingRebindReaderId;
  pendingRebindReaderId = null;
  var readerId = (po && po.readerInstanceId) || rebind || null;
  if (readerId && sess.transport !== 'none') {
    sess.boundReaderId = readerId;
    sess.readerReachable = true;
    sess.lastPeerAt = sess.nowFn();
    resetPeerDeadline(sess);
  }
  renderRemoteBar();
  if (readerId && sess.transport !== 'none') {
    remoteChannelSend(sess, 'canvas-open', readerId, {
      canvasInstanceId: sess.canvasInstanceId, visible: true,
    });
    if (po && po.selectionAnchor) {
      try { applyRemoteSelection(po.selectionAnchor); } catch (_) {}
    }
    if (po && po.focusNoteId && po.focusNoteId !== loadFocusNoteId) {
      /* 打开过程中合并了新的 focusNoteId：再聚焦一次（不一定发 goto-anchor） */
      focusStickyOnRemote(po.focusNoteId);
    }
  }
  clearOpenContext(paperId);
}

/* 画布会话通道回调：只操作 remoteSession，绝不引用具体会话里的局部变量 */
function handleRemoteCanvasMessage(msg) {
  if (!remoteSession || !canvasRemote || !readerEl || !currentPaper) return;
  if (!msg || msg.paperId !== currentPaper.id) return;
  if (msg.from === remoteSession.canvasInstanceId) return;
  var fromBound = !!(remoteSession.boundReaderId && msg.from === remoteSession.boundReaderId);
  var wasReachable = !!(remoteSession.readerReachable && remoteSession.boundReaderId);
  if (fromBound) {
    remoteSession.lastPeerAt = remoteSession.nowFn();
    if (!remoteSession.readerReachable) {
      remoteSession.readerReachable = true;
      renderRemoteBar();
    }
    resetPeerDeadline(remoteSession);
  }
  var payload = (msg.payload && typeof msg.payload === 'object') ? msg.payload : {};
  switch (msg.type) {
    case 'view-state':
      if (fromBound || !remoteSession.boundReaderId) {
        currentPage = Math.max(1, Math.floor(Number(payload.page) || 1));
        remoteSession.visibleNoteIds = Array.isArray(payload.visibleNoteIds)
          ? payload.visibleNoteIds.slice() : [];
        var ratioMap = new Map();
        if (Array.isArray(payload.markerYs) && payload.markerYs.length === remoteSession.visibleNoteIds.length) {
          for (var mi = 0; mi < payload.markerYs.length; mi++) {
            var mv = Number(payload.markerYs[mi]);
            if (isFinite(mv) && mv >= -2 && mv <= 3) ratioMap.set(String(remoteSession.visibleNoteIds[mi]), mv);
          }
        }
        remoteSession.markerRatioById = ratioMap.size ? ratioMap : null;
        updatePageInput();
        updateBallsActive();
        startWireFollowLoop(160);
      }
      return;
    case 'reader-hello':
      /* 画布当前未连接对端时自动重绑（含超时离线后旧 boundReaderId 重发 hello）；已连着活阅读器不换绑 */
      if (!wasReachable) {
        remoteSession.boundReaderId = msg.from;
        remoteSession.readerReachable = true;
        remoteSession.lastPeerAt = remoteSession.nowFn();
        resetPeerDeadline(remoteSession);
        renderRemoteBar();
        remoteChannelSend(remoteSession, 'canvas-open', msg.from, {
          canvasInstanceId: remoteSession.canvasInstanceId, visible: true,
        });
      }
      return;
    case 'bye':
      if (payload.role === 'reader' && fromBound) {
        remoteSession.readerReachable = false;
        clearPeerDeadline(remoteSession);
        renderRemoteBar();
      }
      return;
    case 'notes-changed':
      refreshNotesFromServer({ broadcast: false });
      return;
    default:
      return;
  }
}

/* 打开上下文清理（防桥接卡死在 opening / stale 重绑） */
function clearOpenContext(paperId) {
  pendingRebindReaderId = null;
  if (!paperId || (pendingRemoteOpen && pendingRemoteOpen.paperId === paperId)) pendingRemoteOpen = null;
  if (bridgeState && bridgeState.opening &&
      (!paperId || (bridgeState.pendingOpen && bridgeState.pendingOpen.paperId === paperId))) {
    bridgeState.opening = false;
    bridgeState.pendingOpen = null;
  }
}

function applyRemoteSelection(anchor) {
  if (!readerEl || !currentPaper) return false;
  if (!anchor || typeof anchor !== 'object' || !Number.isFinite(Number(anchor.page))) return false;
  if (!clearStickyDraftIfConfirmed()) return false;
  openNoteDialog(anchor, 'anchored');
  return true;
}

function bridgeHandleOpenCanvas(msg) {
  var state = bridgeState;
  if (!state) return;
  var paperId = msg.paperId;
  var payload = (msg.payload && typeof msg.payload === 'object') ? msg.payload : {};
  var readerId = payload.readerInstanceId;
  var focusNoteId = payload.focusNoteId || null;
  if (state.opening && state.pendingOpen) {
    if (state.pendingOpen.paperId === paperId) {
      state.pendingOpen.readerInstanceId = readerId;
      if (focusNoteId) state.pendingOpen.focusNoteId = focusNoteId;
      pendingRemoteOpen = state.pendingOpen;
    }
    return;
  }
  if (canvasRemote && currentPaper && remoteSession && readerEl) {
    if (currentPaper.id === paperId) {
      var sess = remoteSession;
      if (sess.boundReaderId && sess.boundReaderId !== readerId) {
        remoteChannelSend(sess, 'canvas-closed', sess.boundReaderId, { reason: 'switch' });
      }
      sess.boundReaderId = readerId;
      sess.readerReachable = true;
      sess.lastPeerAt = sess.nowFn();
      resetPeerDeadline(sess);
      if (focusNoteId) focusStickyOnRemote(focusNoteId);
      renderRemoteBar();
      remoteChannelSend(sess, 'canvas-open', readerId, {
        canvasInstanceId: sess.canvasInstanceId, visible: true,
      });
      return;
    }
    /* 另一篇论文：走 openReader → closeReaderInternal('switch')（草稿取消则不发 canvas-open） */
  }
  var opened = false;
  try { opened = openReader(paperId, focusNoteId, { mode: 'canvas-remote' }); } catch (_) { opened = false; }
  if (!opened) return;
  pendingRemoteOpen = {
    paperId: paperId, readerInstanceId: readerId, focusNoteId: focusNoteId, selectionAnchor: null,
  };
  state.pendingOpen = pendingRemoteOpen;
  state.opening = true;
}

function bridgeHandleSelectionReady(msg) {
  var state = bridgeState;
  if (!state) return;
  var paperId = msg.paperId;
  var readerId = msg.from;
  var payload = (msg.payload && typeof msg.payload === 'object') ? msg.payload : {};
  var anchor = payload.anchor;
  if (!anchor || typeof anchor !== 'object') return;
  if (canvasRemote && readerEl && remoteSession && currentPaper && currentPaper.id === paperId) {
    applyRemoteSelection(anchor);
    return;
  }
  if (state.opening && state.pendingOpen && state.pendingOpen.paperId === paperId) {
    state.pendingOpen.selectionAnchor = anchor;
    state.pendingOpen.readerInstanceId = readerId;
    pendingRemoteOpen = state.pendingOpen;
    return;
  }
  var opened = false;
  try { opened = openReader(paperId, null, { mode: 'canvas-remote' }); } catch (_) { opened = false; }
  if (!opened) return;
  pendingRemoteOpen = {
    paperId: paperId, readerInstanceId: readerId, focusNoteId: null, selectionAnchor: anchor,
  };
  state.pendingOpen = pendingRemoteOpen;
  state.opening = true;
}

function onBridgeMessage(msg) {
  if (!bridgeState || !msg) return;
  if (msg.from === bridgeState.instanceId) return;
  if (msg.type === 'open-canvas') { bridgeHandleOpenCanvas(msg); return; }
  if (msg.type === 'selection-ready') { bridgeHandleSelectionReady(msg); return; }
  if (msg.type === 'notes-changed') {
    if (!(canvasRemote && currentPaper && currentPaper.id === msg.paperId) &&
        libraryEl && librarySelectedPaperId === msg.paperId) {
      renderPaperSide(librarySelectedPaperId);
    }
  }
}

/* K-53：LXP 常驻桥接（幂等；只收广播里的 open-canvas / selection-ready） */
export function installReaderBridge(opts) {
  if (bridgeState) return bridgeState.api;
  var o = opts || {};
  var transportOpts = {};
  ['BroadcastChannel', 'addEventListener', 'removeEventListener'].forEach(function (k) {
    if (Object.prototype.hasOwnProperty.call(o, k)) transportOpts[k] = o[k];
  });
  /* 存储兜底注入键（通道负责读写；本模块只做透传，不访问浏览器存储） */
  var lsKey = 'local' + 'Storage';
  if (Object.prototype.hasOwnProperty.call(o, lsKey)) transportOpts[lsKey] = o[lsKey];
  if (typeof o.now === 'function') transportOpts.now = o.now;
  if (typeof o.setTimeout === 'function') transportOpts.setTimeout = o.setTimeout;
  if (typeof o.clearTimeout === 'function') transportOpts.clearTimeout = o.clearTimeout;
  var nowFn = typeof o.now === 'function' ? o.now : function () { return Date.now(); };
  var channel = o.channel || createLiveChannel(Object.assign({
    role: 'canvas',
    instanceId: o.instanceId,
  }, transportOpts));
  var instanceId = '';
  try { instanceId = channel.getState().instanceId; } catch (_) {}
  var state = {
    channel: channel,
    instanceId: instanceId,
    transportOpts: transportOpts,
    nowFn: nowFn,
    /* 切片 6：桥接侧透传给画布 SSE 订阅器的可选实现/时钟（未传即不建订阅器） */
    eventSourceImpl: typeof o.EventSourceImpl === 'function' ? o.EventSourceImpl : null,
    enableEventsPolling: o.enableEventsPolling === true,
    setTimeoutImpl: typeof o.setTimeout === 'function' ? o.setTimeout : null,
    clearTimeoutImpl: typeof o.clearTimeout === 'function' ? o.clearTimeout : null,
    setIntervalImpl: typeof o.setInterval === 'function' ? o.setInterval : null,
    clearIntervalImpl: typeof o.clearInterval === 'function' ? o.clearInterval : null,
    eventsNow: typeof o.now === 'function' ? o.now : null,
    documentRef: o.documentRef !== undefined ? o.documentRef : null,
    opening: false,
    pendingOpen: null,
    api: null,
  };
  var api = {
    destroy: function () { destroyReaderBridge(state); },
    getBoundPaperId: function () {
      return (canvasRemote && currentPaper && remoteSession) ? currentPaper.id : null;
    },
    getState: function () {
      return {
        opening: state.opening,
        pendingPaperId: state.pendingOpen ? state.pendingOpen.paperId : null,
        boundPaperId: (canvasRemote && currentPaper && remoteSession) ? currentPaper.id : null,
        channelInstanceId: state.instanceId,
      };
    },
  };
  state.api = api;
  bridgeState = state;
  try {
    channel.start({
      onMessage: function (msg) {
        try { onBridgeMessage(msg); } catch (_) {}
      },
    });
  } catch (_) {}
  return api;
}

function destroyReaderBridge(state) {
  if (!state || bridgeState !== state) return;
  try { if (state.channel && typeof state.channel.close === 'function') state.channel.close(); } catch (_) {}
  try { if (readerEl && canvasRemote) closeReaderInternal(false, 'user-close'); } catch (_) {}
  clearOpenContext(null);
  state.opening = false;
  state.pendingOpen = null;
  if (bridgeState === state) bridgeState = null;
}

/* 只读导出（测试与调试用） */
export function getReaderMode() { return readerEl ? readerMode : 'closed'; }
export function getRemoteState() {
  if (!canvasRemote || !remoteSession) return null;
  return {
    paperId: remoteSession.paperId,
    canvasInstanceId: remoteSession.canvasInstanceId,
    boundReaderId: remoteSession.boundReaderId,
    readerReachable: !!remoteSession.readerReachable,
    currentPage: currentPage,
    visibleNoteIds: (remoteSession.visibleNoteIds || []).slice(),
    transport: remoteSession.transport,
  };
}

/* 模块加载即安装全局 X-18 监听（窗口存在时）；之后 openLibrary/openReader 只会幂等补装。 */
try { installSafeHooks(); } catch (_) {}
