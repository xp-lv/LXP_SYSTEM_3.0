/**
 * paper-editor.js · 单个手动编辑器控制器（切片 2 K-39 / K-40 / S14）
 * ------------------------------------------------------------
 * 同一时刻只有一个编辑器（D-37）。负责：
 *   - 便利贴卡片内编辑（textarea + 分栏/纯预览 + 工具栏 + 放大模态共享同一份 draft）
 *   - 快捷键（Ctrl/⌘+B/I/K/S、Tab/Shift+Tab、Esc）
 *   - 草稿上报（recovery.scheduleDraft / clearDraft）与恢复打开（不自动保存）
 *   - 保存重试（网络/5xx ≤3 次退避 500/1000/2000ms；4xx/safe_state 不重试）
 *   - 409 并排对比与三选一：用服务端版本 / 覆盖保存 / 另存为新笔记
 *   - 改标签（tags 随保存提交）与改锚点（只 PATCH anchor，保留草稿正文）
 * 不直接触碰 localStorage / fetch；全部经注入的 recovery / api。
 * 模块顶层不访问 document / window。
 */
import { renderMarkdown } from './notes.js';
import { mountNoteMath } from './paper-markdown-math.js';
import {
  LINK_MAX_RETRIES, LINK_WRITE_TIMEOUT_MS, LINK_READ_TIMEOUT_MS,
  linkRetryDelay, isLinkRetryableError,
} from './paper-links-save.js';
import {
  EDITOR_TOOLBAR, applyMarkdownAction, indentSelection, resolveEditorShortcut,
  buildPatchPayload, buildSaveAsPayload, lineDiff,
} from './paper-editor-ops.js';
import { escHtml } from './utils.js';
import { addRegionToDraft, promoteExtraToMain, removeRegionFromDraft } from './paper-note-anchors.js';

const PREVIEW_DEBOUNCE_MS = 200;
const CONFLICT_MAX_LINES = 2000;
const CONFLICT_CHUNK_ROWS = 100;
const CONFLICT_BULK_THRESHOLD = 200;

function cloneTags(tags) {
  if (!Array.isArray(tags)) return [];
  return tags.map(function (t) { return String(t); });
}

function parseTagsText(str) {
  return String(str == null ? '' : str)
    .split(/[,;，；]/)
    .map(function (s) { return s.trim(); })
    .filter(Boolean);
}

function normalizeTagsInput(tags) {
  if (Array.isArray(tags)) return tags.map(function (t) { return String(t); });
  if (typeof tags === 'string') return parseTagsText(tags);
  return [];
}

function cloneExtraAnchors(list) {
  if (!Array.isArray(list)) return [];
  try { return JSON.parse(JSON.stringify(list)); } catch (_) { return list.slice(); }
}

function cloneAnchorValue(a) {
  if (!a || typeof a !== 'object' || Array.isArray(a)) return null;
  try { return JSON.parse(JSON.stringify(a)); } catch (_) { return Object.assign({}, a); }
}

function regionQuoteText(a, limit) {
  var q = a && typeof a.quote === 'string' ? a.quote.replace(/\s+/g, ' ').trim() : '';
  if (!q) return '';
  var chars = Array.from(q);
  return chars.slice(0, limit || 18).join('') + (chars.length > (limit || 18) ? '…' : '');
}

function defaultConfirmDiscard() {
  try {
    if (typeof confirm !== 'function') return false;
    return !!confirm('当前便利贴有未保存的草稿，确定丢弃？');
  } catch (_) { return false; }
}

function safePrevent(e) {
  try { if (e && typeof e.preventDefault === 'function') e.preventDefault(); } catch (_) {}
}
function markHandled(e) {
  try { if (e) e.__plrEditorHandled = true; } catch (_) {}
}

export function createEditorController(deps) {
  var d = deps || {};
  var api = typeof d.api === 'function' ? d.api : function () { return Promise.reject(new Error('api 不可用')); };
  var recovery = d.recovery || null;
  var render = typeof d.renderMarkdown === 'function' ? d.renderMarkdown : renderMarkdown;
  var getPaperId = typeof d.getPaperId === 'function' ? d.getPaperId : function () { return null; };
  var getSessionToken = typeof d.getSessionToken === 'function' ? d.getSessionToken : function () { return 0; };
  var isCurrent = typeof d.isCurrent === 'function' ? d.isCurrent : function () { return true; };
  var findNote = typeof d.findNote === 'function' ? d.findNote : function () { return null; };
  var hasPdf = typeof d.hasPdf === 'function' ? d.hasPdf : function () { return false; };
  var confirmDiscard = typeof d.confirmDiscard === 'function' ? d.confirmDiscard : defaultConfirmDiscard;
  var onNoteUpdated = typeof d.onNoteUpdated === 'function' ? d.onNoteUpdated : function () {};
  var onNoteCreated = typeof d.onNoteCreated === 'function' ? d.onNoteCreated : function () {};
  /* 编辑结束（取消/Esc/保存/另存）通知：调用方可用它补画编辑期间暂缓刷新的卡片 */
  var onEditEnd = typeof d.onEditEnd === 'function' ? d.onEditEnd : function () {};
  var onReanchorRequest = typeof d.onReanchorRequest === 'function' ? d.onReanchorRequest : function () {};
  var onReanchorCancel = typeof d.onReanchorCancel === 'function' ? d.onReanchorCancel : function () {};
  var onToast = typeof d.onToast === 'function' ? d.onToast : function () {};
  var getPendingSelection = typeof d.getPendingSelection === 'function' ? d.getPendingSelection : function () { return null; };
  var consumeSelection = typeof d.consumeSelection === 'function' ? d.consumeSelection : function () {};
  var isBlocked = typeof d.isBlocked === 'function' ? d.isBlocked : function () { return false; };
  var waitFn = typeof d.wait === 'function' ? d.wait : function (ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  };
  var setT = typeof d.setTimeout === 'function' ? d.setTimeout
    : function (fn, ms) { return setTimeout(fn, ms); };
  var clearT = typeof d.clearTimeout === 'function' ? d.clearTimeout
    : function (id) { clearTimeout(id); };

  var state = null;
  var destroyed = false;
  var previewTimer = null;
  var saveFlight = null;

  /* ---------- 文本 / 标签读取、脏检查与草稿上报 ---------- */

  function currentBody(st) {
    if (!st) return '';
    if (st.expanded && st.expanded.ta) return st.expanded.ta.value == null ? '' : String(st.expanded.ta.value);
    return st.ta && st.ta.value != null ? String(st.ta.value) : (st.draft.body == null ? '' : String(st.draft.body));
  }

  function currentTags(st) {
    if (!st) return [];
    var input = st.tagsIn;
    if (st.expanded && st.expanded.tagsIn) input = st.expanded.tagsIn;
    if (input) return parseTagsText(input.value);
    return cloneTags(st.draft.tags);
  }

  function currentSummary(st) {
    if (!st) return '';
    var input = st.summaryIn;
    if (st.expanded && st.expanded.summaryIn) input = st.expanded.summaryIn;
    if (input && input.value != null) return String(input.value);
    return typeof st.draft.summary === 'string' ? st.draft.summary : '';
  }

  function syncDraftFromDom(st) {
    if (!st) return;
    st.draft.body = currentBody(st);
    st.draft.tags = currentTags(st);
    st.draft.summary = currentSummary(st);
  }

  function isDirtyState(st) {
    if (!st) return false;
    var body = currentBody(st);
    if (body !== st.original.body) return true;
    var tags = currentTags(st);
    if (JSON.stringify(tags) !== JSON.stringify(st.original.tags)) return true;
    if (currentSummary(st) !== String(st.original.summary || '')) return true;
    var extras = cloneExtraAnchors(st.draft.extraAnchors);
    var origExtras = cloneExtraAnchors(st.original.extraAnchors);
    if (JSON.stringify(extras) !== JSON.stringify(origExtras)) return true;
    if ((st.draft.color == null ? '' : String(st.draft.color)) !==
        String((st.original && st.original.color) || '')) return true;
    if (st.noteType === 'anchored') {
      var anchor = cloneAnchorValue(st.draft.anchor);
      var origAnchor = cloneAnchorValue(st.original.anchor);
      if (JSON.stringify(anchor) !== JSON.stringify(origAnchor)) return true;
    }
    return false;
  }

  function draftSnapshot(st) {
    var snap = {
      body: st.draft.body,
      tags: cloneTags(st.draft.tags),
      summary: st.draft.summary == null ? '' : String(st.draft.summary),
      extraAnchors: cloneExtraAnchors(st.draft.extraAnchors),
      baseUpdatedAt: st.draft.baseUpdatedAt,
      baseContentHash: st.draft.baseContentHash,
    };
    if (st.noteType === 'anchored' &&
        JSON.stringify(cloneAnchorValue(st.draft.anchor)) !== JSON.stringify(cloneAnchorValue(st.original.anchor))) {
      snap.anchor = cloneAnchorValue(st.draft.anchor);
    }
    if (shouldSendColor(st)) snap.color = st.draft.color == null ? '' : String(st.draft.color);
    return snap;
  }

  function shouldSendSummary(st) {
    return !!st.draft.summary || !!(st.original && st.original.summary);
  }
  function shouldSendExtraAnchors(st) {
    return (Array.isArray(st.draft.extraAnchors) && st.draft.extraAnchors.length > 0) ||
      !!(st.original && Array.isArray(st.original.extraAnchors) && st.original.extraAnchors.length > 0);
  }
  function shouldSendAnchor(st) {
    /* 切片 12（OC12-2）：type:'concept' 永不发送 anchor 字段（store 会拒绝非空 anchor） */
    if (st.noteType !== 'anchored') return false;
    return JSON.stringify(cloneAnchorValue(st.draft.anchor)) !==
      JSON.stringify(cloneAnchorValue(st.original && st.original.anchor));
  }
  function shouldSendColor(st) {
    var draftColor = st && st.draft && st.draft.color != null ? String(st.draft.color) : '';
    var origColor = st && st.original && st.original.color != null ? String(st.original.color) : '';
    return draftColor !== origColor;
  }
  function attachOptionalDraftFields(draft, st) {
    if (shouldSendSummary(st)) draft.summary = st.draft.summary == null ? '' : String(st.draft.summary);
    if (shouldSendExtraAnchors(st)) draft.extraAnchors = cloneExtraAnchors(st.draft.extraAnchors);
    if (shouldSendAnchor(st)) draft.anchor = cloneAnchorValue(st.draft.anchor);
    if (shouldSendColor(st)) draft.color = st.draft.color == null ? '' : String(st.draft.color);
    return draft;
  }

  function persistDraft(st) {
    if (!recovery || !st) return;
    var paperId = getPaperId();
    if (!paperId) return;
    try {
      if (isDirtyState(st)) {
        syncDraftFromDom(st);
        recovery.scheduleDraft(paperId, st.noteId, draftSnapshot(st));
      } else {
        recovery.clearDraft(paperId, st.noteId);
      }
    } catch (_) {}
  }

  function persistDraftNow(st) {
    if (!recovery || !st) return;
    var paperId = getPaperId();
    if (!paperId) return;
    try {
      syncDraftFromDom(st);
      if (!isDirtyState(st)) { recovery.clearDraft(paperId, st.noteId); return; }
      var snap = draftSnapshot(st);
      if (typeof recovery.writeDraft === 'function') recovery.writeDraft(paperId, st.noteId, snap);
      else recovery.scheduleDraft(paperId, st.noteId, snap);
    } catch (_) {}
  }

  function clearRecoveryDraft(st) {
    if (!recovery || !st) return;
    var paperId = getPaperId();
    if (!paperId) return;
    try { recovery.clearDraft(paperId, st.noteId); } catch (_) {}
  }

  function handleDraftChange(st) {
    if (!st || state !== st) return;
    syncDraftFromDom(st);
    persistDraft(st);
    schedulePreview(st);
  }

  /* ---------- 预览（200ms 防抖）与滚动同步 ---------- */

  function clearPreviewTimer() {
    if (previewTimer != null) {
      try { clearT(previewTimer); } catch (_) {}
      previewTimer = null;
    }
  }

  function renderPreviews(st) {
    if (!st) return;
    var body = currentBody(st);
    var html = '';
    try { html = render(body); } catch (_) { html = ''; }
    if (st.preview && (st.mode === 'split' || st.mode === 'preview')) {
      st.preview.innerHTML = html;
      try { mountNoteMath(st.preview); } catch (_) {}
    }
    if (st.expanded && st.expanded.preview) {
      st.expanded.preview.innerHTML = html;
      try { mountNoteMath(st.expanded.preview); } catch (_) {}
    }
  }

  function schedulePreview(st) {
    var target = st || state;
    if (!target) return;
    clearPreviewTimer();
    previewTimer = setT(function () {
      previewTimer = null;
      if (state !== target) return;
      renderPreviews(target);
    }, PREVIEW_DEBOUNCE_MS);
  }

  function syncScroll(src, dst) {
    if (!src || !dst) return;
    var sh = typeof src.scrollHeight === 'number' && Number.isFinite(src.scrollHeight) ? src.scrollHeight : 0;
    var ch = typeof src.clientHeight === 'number' && Number.isFinite(src.clientHeight) ? src.clientHeight : 0;
    var dsh = typeof dst.scrollHeight === 'number' && Number.isFinite(dst.scrollHeight) ? dst.scrollHeight : 0;
    var dch = typeof dst.clientHeight === 'number' && Number.isFinite(dst.clientHeight) ? dst.clientHeight : 0;
    var maxSrc = Math.max(1, sh - ch);
    var maxDst = Math.max(0, dsh - dch);
    var top = typeof src.scrollTop === 'number' && Number.isFinite(src.scrollTop) ? src.scrollTop : 0;
    dst.scrollTop = maxDst > 0 ? (top / maxSrc) * maxDst : 0;
  }

  /* ---------- 工具栏 / 模式切换 ---------- */

  function applyMode(st) {
    if (!st || !st.editorEl) return;
    try {
      if (st.editorEl.classList && typeof st.editorEl.classList.toggle === 'function')
        st.editorEl.classList.toggle('split', st.mode === 'split');
    } catch (_) {}
    if (st.ta) st.ta.hidden = st.mode === 'preview';
    if (st.preview) st.preview.hidden = st.mode === 'edit';
    if (st.buttons) {
      if (st.buttons.preview) st.buttons.preview.textContent = st.mode === 'preview' ? '编辑' : '预览';
      if (st.buttons.split) {
        st.buttons.split.textContent = st.mode === 'split' ? '退出分栏' : '分栏';
        try {
          if (st.buttons.split.classList && typeof st.buttons.split.classList.toggle === 'function')
            st.buttons.split.classList.toggle('active', st.mode === 'split');
        } catch (_) {}
      }
    }
    if (st.mode === 'split' || st.mode === 'preview') renderPreviews(st);
  }

  function applyTextResult(st, taEl, res) {
    if (!st || !taEl) return;
    taEl.value = res.value;
    try { taEl.selectionStart = res.selStart; taEl.selectionEnd = res.selEnd; } catch (_) {}
    if (st.expanded && st.expanded.ta) {
      if (taEl === st.expanded.ta) { if (st.ta) st.ta.value = res.value; }
      else st.expanded.ta.value = res.value;
    }
    st.draft.body = res.value;
    syncDraftFromDom(st);
    persistDraft(st);
    schedulePreview(st);
  }

  function applyToolbarAction(st, action, taEl) {
    if (!st || !taEl) return;
    var val = taEl.value == null ? '' : String(taEl.value);
    var s = typeof taEl.selectionStart === 'number' ? taEl.selectionStart : 0;
    var e = typeof taEl.selectionEnd === 'number' ? taEl.selectionEnd : s;
    var res = applyMarkdownAction(val, s, e, action);
    applyTextResult(st, taEl, res);
    try { if (typeof taEl.focus === 'function') taEl.focus(); } catch (_) {}
  }

  /* ---------- DOM 构建 ---------- */

  function makeButton(className, text, onclick, title, attrs) {
    var b = document.createElement('button');
    b.type = 'button';
    b.className = className;
    b.textContent = text;
    if (title) b.title = title;
    b.onclick = onclick;
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        try {
          if (typeof b.setAttribute === 'function') b.setAttribute(k, attrs[k]);
          else if (k.indexOf('data-') === 0) b.dataset[k.slice(5)] = attrs[k];
        } catch (_) {}
      });
    }
    return b;
  }

  function setMsg(st, text) {
    if (!st) return;
    if (st.msg) st.msg.textContent = text || '';
    if (st.expanded && st.expanded.msg) st.expanded.msg.textContent = text || '';
  }

  function setSaveDisabled(st, disabled) {
    if (!st) return;
    if (st.saveBtn) st.saveBtn.disabled = !!disabled;
    if (st.expanded && st.expanded.saveBtn) st.expanded.saveBtn.disabled = !!disabled;
  }

  /* ---------- 多区域锚点篮（切片 8 K-106 / F-84） ---------- */

  function regionDraftOf(st) {
    if (!st || !st.regionDraft) return { anchor: null, extraAnchors: [] };
    return {
      anchor: cloneAnchorValue(st.regionDraft.anchor),
      extraAnchors: cloneExtraAnchors(st.regionDraft.extraAnchors),
    };
  }

  function refreshRegionSaveState(st) {
    if (!st || st.saving || st.resolving) return;
    var missingMain = st.noteType === 'anchored' &&
      (!st.regionDraft || !st.regionDraft.anchor ||
        !Number.isInteger(st.regionDraft.anchor.page) || st.regionDraft.anchor.page < 1);
    setSaveDisabled(st, !!missingMain);
  }

  function applyRegionDraft(st, next) {
    if (!st) return;
    var d = next && typeof next === 'object' ? next : { anchor: null, extraAnchors: [] };
    st.regionDraft = {
      anchor: cloneAnchorValue(d.anchor),
      extraAnchors: cloneExtraAnchors(d.extraAnchors || []),
    };
    st.draft.anchor = cloneAnchorValue(st.regionDraft.anchor);
    st.draft.extraAnchors = cloneExtraAnchors(st.regionDraft.extraAnchors);
    refreshRegionSaveState(st);
  }

  function regionRowLabel(a, isMain, idx) {
    var p = Number(a && a.page);
    var quote = regionQuoteText(a, 18);
    return (isMain ? '主区域' : ('附加区域 ' + (idx + 1))) + '：第 ' +
      (Number.isFinite(p) ? p : '-') + ' 页' + (quote ? ' · ' + quote : '');
  }

  function renderRegionBasketInto(box, st) {
    if (!box) return;
    try { box.innerHTML = ''; } catch (_) {}
    if (!st || st.noteType !== 'anchored') return;
    var hint = document.createElement('div');
    hint.className = 'plr-region-hint';
    hint.textContent = '区域篮：可设为主区域或移除；跨页可分多次划词累积区域';
    box.appendChild(hint);
    var rd = st.regionDraft || { anchor: null, extraAnchors: [] };
    function addRow(a, idx, isMain) {
      if (!a || typeof a !== 'object') return;
      var row = document.createElement('div');
      row.className = 'plr-region-row' + (isMain ? ' main' : ' extra');
      try {
        row.dataset.regionIndex = String(idx);
        row.setAttribute('data-region-index', String(idx));
      } catch (_) {}
      var label = document.createElement('span');
      label.className = 'plr-region-label';
      label.textContent = regionRowLabel(a, isMain, idx);
      row.appendChild(label);
      if (!isMain) {
        row.appendChild(makeButton('plb-btn plr-region-promote', '设为主区域', function () {
          if (state !== st) return;
          promoteRegionAt(st, idx);
        }, '把该附加区域设为主区域', { 'data-region-action': 'promote', 'data-region-index': String(idx) }));
      }
      row.appendChild(makeButton('plb-btn plr-region-remove', '移除', function () {
        if (state !== st) return;
        removeRegionAt(st, idx, isMain);
      }, '从笔记区域篮移除该区域', { 'data-region-action': 'remove', 'data-region-index': String(idx) }));
      box.appendChild(row);
    }
    if (rd.anchor) addRow(rd.anchor, -1, true);
    for (var i = 0; i < rd.extraAnchors.length; i++) addRow(rd.extraAnchors[i], i, false);
    if (!rd.anchor && !rd.extraAnchors.length) {
      var empty = document.createElement('div');
      empty.className = 'plr-region-empty';
      empty.textContent = '尚未绑定区域：请在 PDF 里划词后点「加入当前选区」';
      box.appendChild(empty);
    }
    box.appendChild(makeButton('plb-btn plr-region-add', '加入当前选区', function () {
      if (state !== st) return;
      addRegionFromPending(st);
    }, '把 PDF 当前选区加入笔记区域篮'));
  }

  function renderRegionBaskets(st) {
    if (!st) return;
    if (st.basketEl) renderRegionBasketInto(st.basketEl, st);
    if (st.expanded && st.expanded.basketEl) renderRegionBasketInto(st.expanded.basketEl, st);
  }

  function createRegionBasket(st) {
    var box = document.createElement('div');
    box.className = 'plr-region-basket';
    renderRegionBasketInto(box, st);
    return box;
  }

  function addRegionForState(st, region, fromPending) {
    var res = addRegionToDraft(st.regionDraft, region);
    if (res && res.added) {
      applyRegionDraft(st, res.draft);
      setMsg(st, '已加入区域（第 ' + region.page + ' 页）');
      handleDraftChange(st);
      renderRegionBaskets(st);
      if (fromPending) { try { consumeSelection(); } catch (_) {} }
    } else if (res && res.reason === 'duplicate') {
      setMsg(st, '该区域已在笔记中（同页且引文相同）');
    } else if (res && res.reason === 'limit') {
      setMsg(st, '附加区域最多 12 处');
    } else {
      setMsg(st, '选区缺少有效页码，无法加入');
    }
    return res || { added: false, reason: 'invalid' };
  }

  function addRegionFromPending(st) {
    var sel = getPendingSelection();
    if (!sel || typeof sel !== 'object' || !Number.isInteger(sel.page)) {
      setMsg(st, '当前没有有效选区：请先在 PDF 里划选一段文字');
      return { added: false, reason: 'invalid' };
    }
    return addRegionForState(st, sel, true);
  }

  function promoteRegionAt(st, idx) {
    var before = st.regionDraft;
    var promoted = promoteExtraToMain(before, idx);
    if (!promoted || promoted === before || typeof promoted !== 'object') return false;
    applyRegionDraft(st, promoted);
    setMsg(st, '已设为主区域');
    handleDraftChange(st);
    renderRegionBaskets(st);
    return true;
  }

  function removeRegionAt(st, idx, isMain) {
    var res = removeRegionFromDraft(st.regionDraft, idx, isMain);
    if (res && res.empty) {
      applyRegionDraft(st, { anchor: null, extraAnchors: [] });
      setMsg(st, '已移除唯一区域：请点「加入当前选区」补充主区域，或取消本次编辑');
    } else if (res && res.draft) {
      applyRegionDraft(st, res.draft);
      setMsg(st, '已移除区域');
    }
    handleDraftChange(st);
    renderRegionBaskets(st);
    return res;
  }

  function setRegionDraftState(st, anchor, extraAnchors) {
    if (!st) return false;
    applyRegionDraft(st, { anchor: anchor, extraAnchors: extraAnchors || [] });
    handleDraftChange(st);
    renderRegionBaskets(st);
    return true;
  }

  function restoreStoredCardBody(st, noteOverride) {
    if (!st || !st.body) return;
    try {
      var note = noteOverride || findNote(st.noteId);
      if (st.body.classList && typeof st.body.classList.remove === 'function')
        st.body.classList.remove('editing');
      st.body.innerHTML = note ? render(note.body || '') : '';
      try { mountNoteMath(st.body); } catch (_) {}
    } catch (_) {}
  }

  function closeExpandedDom(st) {
    if (!st || !st.expanded) return;
    var exp = st.expanded;
    st.expanded = null;
    try { if (exp.mask && typeof exp.mask.remove === 'function') exp.mask.remove(); } catch (_) {}
  }

  /* 关闭当前编辑器（不再询问）。clearRecovery=false 用于 destroy；成功保存等传 true。 */
  function teardown(clearRecovery, noteOverride) {
    var st = state;
    if (!st) { clearPreviewTimer(); return; }
    state = null;
    clearPreviewTimer();
    if (st.reanchorPending) {
      st.reanchorPending = false;
      try { onReanchorCancel(); } catch (_) {}
    }
    closeExpandedDom(st);
    if (clearRecovery) clearRecoveryDraft(st);
    restoreStoredCardBody(st, noteOverride);
    try { onEditEnd(st.noteId, 'cancel'); } catch (_) {}
  }

  function confirmDiscardIfNeeded() {
    if (!state) return true;
    if (isDirtyState(state)) {
      var ok = false;
      try { ok = !!confirmDiscard(); } catch (_) { ok = false; }
      if (!ok) return false;
    }
    teardown(true);
    return true;
  }

  /* ---------- 冲突对比渲染 ---------- */

  function getConflictViewFor(st) {
    if (!st || !st.conflict || !st.conflict.serverNote) return null;
    var remote = st.conflict.serverNote.body == null ? '' : String(st.conflict.serverNote.body);
    var local = currentBody(st);
    /* 缓存同一对文本的对比结果：冲突面板重绘/错误提示不重复跑行级比较（T-87） */
    var cache = st.conflict._diffCache;
    if (cache && cache.remote === remote && cache.local === local) return cache.view;
    var diff = lineDiff(remote, local, { maxLines: CONFLICT_MAX_LINES });
    var view = { rows: diff.rows, truncated: diff.truncated };
    st.conflict._diffCache = { remote: remote, local: local, view: view };
    return view;
  }

  function conflictRowHtml(row) {
    var cls = 'plr-conflict-row' + (row.changed ? ' changed' : '');
    var cellCls = row.changed ? ' changed' : '';
    var attrs = ' data-changed="' + (row.changed ? '1' : '0') + '"';
    if (row.remoteNo != null) attrs += ' data-remote-no="' + row.remoteNo + '"';
    if (row.localNo != null) attrs += ' data-local-no="' + row.localNo + '"';
    return '<div class="' + cls + '"' + attrs + '>' +
      '<div class="plr-conflict-cell plr-conflict-remote' + cellCls + '">' +
      escHtml(row.remote == null ? '' : row.remote) + '</div>' +
      '<div class="plr-conflict-cell plr-conflict-local' + cellCls + '">' +
      escHtml(row.local == null ? '' : row.local) + '</div>' +
      '</div>';
  }

  /* 大对比：整段 HTML 一次写入，按 100 行一个 content-visibility:auto 块分块，
     让浏览器只布局视口附近的行（4000 行也不冻结界面，T-87） */
  function conflictRowsHtml(rows) {
    var out = [];
    for (var i = 0; i < rows.length; i += CONFLICT_CHUNK_ROWS) {
      var end = Math.min(rows.length, i + CONFLICT_CHUNK_ROWS);
      var chunk = [];
      for (var j = i; j < end; j++) chunk.push(conflictRowHtml(rows[j]));
      out.push('<div class="plr-conflict-chunk">' + chunk.join('') + '</div>');
    }
    return out.join('');
  }
  function getConflictRowsHtml(st, view) {
    if (!view) return '';
    var cache = st.conflict._rowsHtmlCache;
    if (cache && cache.view === view) return cache.html;
    var html = conflictRowsHtml(view.rows);
    st.conflict._rowsHtmlCache = { view: view, html: html };
    return html;
  }

  function renderConflictInto(host, st) {
    if (!host || !st || !st.conflict) return;
    host.innerHTML = '';
    var view = getConflictViewFor(st);
    var wrap = document.createElement('div');
    wrap.className = 'plr-editor-conflict';
    var title = document.createElement('div');
    title.className = 'plr-conflict-title';
    title.textContent = '冲突：笔记已在其他窗口被修改（左：服务端版本 · 右：本地草稿）';
    wrap.appendChild(title);
    if (view && view.truncated) {
      var tr = document.createElement('div');
      tr.className = 'plr-conflict-truncated';
      tr.textContent = '超过 ' + CONFLICT_MAX_LINES + ' 行：超出部分仅并排显示，不再标记差异';
      wrap.appendChild(tr);
    }
    var rowsHost = document.createElement('div');
    rowsHost.className = 'plr-conflict-rows';
    if (view) {
      if (view.rows.length > CONFLICT_BULK_THRESHOLD) {
        rowsHost.innerHTML = getConflictRowsHtml(st, view);
      } else {
        view.rows.forEach(function (row) {
          var r = document.createElement('div');
          r.className = 'plr-conflict-row' + (row.changed ? ' changed' : '');
          try {
            r.dataset.changed = row.changed ? '1' : '0';
            if (row.remoteNo != null) r.dataset.remoteNo = String(row.remoteNo);
            if (row.localNo != null) r.dataset.localNo = String(row.localNo);
          } catch (_) {}
          var left = document.createElement('div');
          left.className = 'plr-conflict-cell plr-conflict-remote' + (row.changed ? ' changed' : '');
          left.textContent = row.remote == null ? '' : row.remote;
          var right = document.createElement('div');
          right.className = 'plr-conflict-cell plr-conflict-local' + (row.changed ? ' changed' : '');
          right.textContent = row.local == null ? '' : row.local;
          r.appendChild(left);
          r.appendChild(right);
          rowsHost.appendChild(r);
        });
      }
    }
    wrap.appendChild(rowsHost);
    var actions = document.createElement('div');
    actions.className = 'plr-conflict-actions';
    [
      { action: 'use_server', label: '用服务端版本' },
      { action: 'overwrite', label: '覆盖保存' },
      { action: 'save_as_new', label: '另存为新笔记' },
    ].forEach(function (a) {
      var btn = makeButton('plr-sticky-btn plr-conflict-btn', a.label, function () {
        if (!state || state !== st) return;
        resolveConflict(a.action);
      }, a.label, { 'data-conflict': a.action });
      btn.disabled = !!st.resolving;
      actions.appendChild(btn);
    });
    wrap.appendChild(actions);
    if (st.conflictError) {
      var errEl = document.createElement('div');
      errEl.className = 'plr-conflict-error';
      errEl.textContent = st.conflictError;
      wrap.appendChild(errEl);
    }
    host.appendChild(wrap);
  }

  function renderConflict(st) {
    if (!st || !st.conflict) return;
    if (st.msg) renderConflictInto(st.msg, st);
    if (st.expanded && st.expanded.msg) renderConflictInto(st.expanded.msg, st);
  }

  function setConflictError(st, text) {
    if (!st) return;
    st.conflictError = text || '';
    if (state === st && st.conflict) renderConflict(st);
  }

  function enterConflict(st, serverNote, fetchError) {
    if (!st) return;
    st.saving = false;
    st.resolving = false;
    st.reanchorBusy = false;
    st.reanchorPending = false;
    st.conflictError = fetchError ? ('冲突：读取服务端版本失败（' + ((fetchError && fetchError.message) || '未知错误') + '）') : '';
    st.conflict = { serverNote: serverNote || null };
    setSaveDisabled(st, false);
    if (isDirtyState(st)) scheduleDraftNowSafe(st);
    renderConflict(st);
  }

  function buildFallbackServerNote(st, e) {
    var sv = (e && e.serverVersion) || {};
    var cur = findNote(st.noteId) || {};
    return {
      id: st.noteId,
      paper: getPaperId(),
      type: cur.type,
      anchor: cur.anchor != null ? cur.anchor : null,
      color: cur.color == null ? '' : String(cur.color),
      tags: Array.isArray(cur.tags) ? cloneTags(cur.tags) : cloneTags(st.original.tags),
      body: cur.body != null ? String(cur.body) : String(st.original.body || ''),
      updatedAt: sv.updatedAt || cur.updatedAt,
      contentHash: sv.contentHash || cur.contentHash,
    };
  }

  /* ---------- 保存与冲突处理 ---------- */

  function finishSaved(st, note, opts) {
    var o = opts || {};
    var ended = false;
    if (state === st) {
      state = null;
      clearPreviewTimer();
      if (st.reanchorPending) {
        st.reanchorPending = false;
        try { onReanchorCancel(); } catch (_) {}
      }
      closeExpandedDom(st);
      clearRecoveryDraft(st);
      restoreStoredCardBody(st, note);
      ended = true;
    }
    try { onNoteUpdated(note); } catch (_) {}
    if (ended) { try { onEditEnd(st.noteId, 'saved'); } catch (_) {} }
    if (o.toastText) { try { onToast(o.toastText, 'ok', 2200); } catch (_) {} }
  }

  function finishSavedForCreate(st, originalNote, createdNote) {
    var ended = false;
    if (state === st) {
      state = null;
      clearPreviewTimer();
      if (st.reanchorPending) {
        st.reanchorPending = false;
        try { onReanchorCancel(); } catch (_) {}
      }
      closeExpandedDom(st);
      clearRecoveryDraft(st);
      restoreStoredCardBody(st, originalNote);
      ended = true;
    }
    try { onNoteCreated(createdNote); } catch (_) {}
    if (ended) { try { onEditEnd(st.noteId, 'saved'); } catch (_) {} }
    try { onToast('已另存为新笔记', 'ok', 2400); } catch (_) {}
  }

  function retryRequest(doRequest) {
    var attempt = 0;
    function step() {
      var req;
      try { req = Promise.resolve(doRequest()); }
      catch (e) { req = Promise.reject(e); }
      return req.then(function (data) {
        return { ok: true, data: data };
      }, function (e) {
        if (attempt < LINK_MAX_RETRIES && !destroyed && isLinkRetryableError(e)) {
          attempt++;
          var delay = linkRetryDelay(attempt);
          return Promise.resolve().then(function () { return waitFn(delay); }).then(function () {
            if (destroyed) {
              return { ok: false, error: Object.assign(new Error('已销毁'), { __aborted: true }) };
            }
            return step();
          });
        }
        return { ok: false, error: e };
      });
    }
    return step();
  }

  function fetchConflictNote(st, paperId, token, e) {
    return Promise.resolve().then(function () {
      return api('/api/paper-library/notes/' + encodeURIComponent(st.noteId), undefined, LINK_READ_TIMEOUT_MS);
    }).then(function (data) {
      if (destroyed || !isCurrent(token, paperId) || state !== st)
        return { ok: false, status: 'blocked', message: '会话已失效' };
      var serverNote = data && data.note ? data.note : buildFallbackServerNote(st, e);
      enterConflict(st, serverNote);
      return {
        ok: false, status: 'conflict', serverNote: serverNote,
        code: e && e.code, message: '笔记已在其他窗口被修改',
      };
    }, function (err) {
      if (destroyed || !isCurrent(token, paperId) || state !== st)
        return { ok: false, status: 'blocked', message: '会话已失效' };
      var fallback = buildFallbackServerNote(st, e);
      enterConflict(st, fallback, err);
      return {
        ok: false, status: 'conflict', serverNote: fallback,
        code: e && e.code, message: '笔记已在其他窗口被修改',
      };
    });
  }

  function handleSaveError(st, e, paperId, token) {
    if (destroyed || !isCurrent(token, paperId) || state !== st)
      return { ok: false, status: 'blocked', message: '会话已失效' };
    st.saving = false;
    setSaveDisabled(st, false);
    if (e && e.code === 'safe_state') {
      setMsg(st, '已停止写入（安全状态）');
      return { ok: false, status: 'blocked', code: 'safe_state', message: (e && e.message) || '安全状态已停止写入' };
    }
    if (e && e.status === 409) return fetchConflictNote(st, paperId, token, e);
    if (e && typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
      var rmsg = (e && e.message) || '被服务端拒绝';
      setMsg(st, '保存失败：' + rmsg);
      if (isDirtyState(st)) persistDraftNow(st);
      return { ok: false, status: 'rejected', code: e && e.code, message: rmsg };
    }
    var umsg = (e && e.message) || '网络错误';
    setMsg(st, '保存失败（已保留草稿）：' + umsg);
    persistDraftNow(st);
    try { onToast('保存失败，草稿已保留：' + umsg, 'warn', 3600); } catch (_) {}
    return { ok: false, status: 'unsaved', message: umsg };
  }

  function save(opts) {
    if (saveFlight) return saveFlight;
    if (!state) return Promise.resolve({ ok: false, status: 'blocked', message: '没有打开的编辑器' });
    var st = state;
    if (st.conflict) {
      return Promise.resolve({
        ok: false, status: 'conflict',
        serverNote: st.conflict.serverNote, message: '笔记存在冲突，请先选择处理方式',
      });
    }
    if (st.saving) return Promise.resolve({ ok: false, status: 'blocked', message: '正在保存' });
    syncDraftFromDom(st);
    if (!st.draft.body || !String(st.draft.body).trim()) {
      setMsg(st, '正文不能为空');
      return Promise.resolve({ ok: false, status: 'empty', message: '正文不能为空' });
    }
    if (st.noteType === 'anchored' &&
        (!st.regionDraft || !st.regionDraft.anchor ||
          !Number.isInteger(st.regionDraft.anchor.page) || st.regionDraft.anchor.page < 1)) {
      setMsg(st, '缺少主区域锚点：请先在 PDF 里划词并点「加入当前选区」');
      return Promise.resolve({ ok: false, status: 'rejected', code: 'invalid_anchor', message: '缺少主区域锚点' });
    }
    if (isBlocked()) {
      setMsg(st, '已停止写入（安全状态）');
      return Promise.resolve({ ok: false, status: 'blocked', code: 'safe_state', message: '已停止写入（安全状态）' });
    }
    var paperId = getPaperId();
    var token = getSessionToken();
    var overrideBase = null;
    if (opts) {
      if (opts.base && typeof opts.base === 'object') overrideBase = opts.base;
      else if (opts.baseUpdatedAt != null || opts.baseContentHash != null) overrideBase = opts;
    }
    var base = overrideBase
      ? {
          baseUpdatedAt: overrideBase.baseUpdatedAt != null ? overrideBase.baseUpdatedAt : st.draft.baseUpdatedAt,
          baseContentHash: overrideBase.baseContentHash != null ? overrideBase.baseContentHash : st.draft.baseContentHash,
        }
      : { baseUpdatedAt: st.draft.baseUpdatedAt, baseContentHash: st.draft.baseContentHash };
    var patchDraft = attachOptionalDraftFields({ body: st.draft.body, tags: cloneTags(st.draft.tags) }, st);
    var payload = buildPatchPayload(patchDraft, base);
    st.saving = true;
    setMsg(st, '保存中…');
    setSaveDisabled(st, true);
    var run = retryRequest(function () {
      return api('/api/paper-library/notes/' + encodeURIComponent(st.noteId), {
        method: 'PATCH', body: JSON.stringify(payload),
      }, LINK_WRITE_TIMEOUT_MS);
    }).then(function (res) {
      if (!res.ok) return handleSaveError(st, res.error, paperId, token);
      if (destroyed || !isCurrent(token, paperId) || state !== st)
        return { ok: false, status: 'blocked', message: '会话已失效' };
      var data = res.data || {};
      var note = data.note;
      if (!note) {
        st.saving = false;
        setSaveDisabled(st, false);
        setMsg(st, '保存失败：响应缺少笔记');
        return { ok: false, status: 'unsaved', message: '响应缺少笔记' };
      }
      st.saving = false;
      finishSaved(st, note, { toastText: '笔记已保存' });
      return { ok: true, status: 'saved', note: note };
    }).catch(function (e) {
      if (state === st) {
        st.saving = false;
        try { setSaveDisabled(st, false); } catch (_) {}
      }
      return { ok: false, status: 'unsaved', message: (e && e.message) || '保存失败' };
    });
    saveFlight = run.then(function (r) {
      saveFlight = null;
      return r;
    }, function (e) {
      saveFlight = null;
      return { ok: false, status: 'unsaved', message: (e && e.message) || '保存失败' };
    });
    return saveFlight;
  }

  function resolveConflict(action) {
    if (!state) return Promise.resolve({ ok: false, status: 'blocked', message: '没有打开的编辑器' });
    var st = state;
    if (!st.conflict) return Promise.resolve({ ok: false, status: 'rejected', message: '没有冲突需要处理' });
    if (st.resolving) return Promise.resolve({ ok: false, status: 'blocked', message: '正在处理冲突' });
    if (isBlocked()) return Promise.resolve({ ok: false, status: 'blocked', code: 'safe_state', message: '已停止写入（安全状态）' });
    var paperId = getPaperId();
    var token = getSessionToken();
    syncDraftFromDom(st);

    if (action === 'use_server') {
      var sn = st.conflict.serverNote;
      if (!sn) return Promise.resolve({ ok: false, status: 'rejected', message: '服务端版本不可用' });
      finishSaved(st, sn, { toastText: '已采用服务端版本' });
      return Promise.resolve({ ok: true, status: 'saved', note: sn });
    }

    if (action === 'overwrite') {
      var serverNote = st.conflict.serverNote || {};
      if (!st.draft.body || !String(st.draft.body).trim()) {
        setConflictError(st, '正文不能为空');
        return Promise.resolve({ ok: false, status: 'empty', message: '正文不能为空' });
      }
      if (!serverNote.updatedAt || !serverNote.contentHash) {
        setConflictError(st, '服务端版本缺少基准，无法覆盖保存');
        return Promise.resolve({ ok: false, status: 'rejected', message: '服务端版本缺少基准' });
      }
      var overwriteDraft = attachOptionalDraftFields({ body: st.draft.body, tags: cloneTags(st.draft.tags) }, st);
      var payload = buildPatchPayload(
        overwriteDraft,
        { baseUpdatedAt: serverNote.updatedAt, baseContentHash: serverNote.contentHash }
      );
      st.resolving = true;
      setSaveDisabled(st, true);
      return retryRequest(function () {
        return api('/api/paper-library/notes/' + encodeURIComponent(st.noteId), {
          method: 'PATCH', body: JSON.stringify(payload),
        }, LINK_WRITE_TIMEOUT_MS);
      }).then(function (res) {
        if (destroyed || !isCurrent(token, paperId) || state !== st)
          return { ok: false, status: 'blocked', message: '会话已失效' };
        if (!res.ok) {
          var e = res.error;
          st.resolving = false;
          setSaveDisabled(st, false);
          if (e && e.code === 'safe_state')
            return { ok: false, status: 'blocked', code: 'safe_state', message: e.message || '安全状态已停止写入' };
          if (e && e.status === 409) {
            return Promise.resolve().then(function () {
              return api('/api/paper-library/notes/' + encodeURIComponent(st.noteId), undefined, LINK_READ_TIMEOUT_MS);
            }).then(function (data) {
              if (destroyed || !isCurrent(token, paperId) || state !== st)
                return { ok: false, status: 'blocked', message: '会话已失效' };
              if (data && data.note) { st.conflict = { serverNote: data.note }; st.conflictError = ''; renderConflict(st); }
              setConflictError(st, '再次冲突：服务端版本又变了，请重新选择');
              return {
                ok: false, status: 'conflict', serverNote: (st.conflict && st.conflict.serverNote) || null,
                code: e.code, message: '笔记已在其他窗口被修改',
              };
            }, function () {
              if (state === st) setConflictError(st, '再次冲突：覆盖保存未成功');
              return {
                ok: false, status: 'conflict', serverNote: (st.conflict && st.conflict.serverNote) || null,
                code: e.code, message: '笔记已在其他窗口被修改',
              };
            });
          }
          if (e && typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
            var rmsg = (e && e.message) || '被服务端拒绝';
            setConflictError(st, '覆盖保存失败：' + rmsg);
            return { ok: false, status: 'rejected', code: e && e.code, message: rmsg };
          }
          var umsg = (e && e.message) || '网络错误';
          scheduleDraftNowSafe(st);
          setConflictError(st, '覆盖保存失败（已保留草稿）：' + umsg);
          return { ok: false, status: 'unsaved', message: umsg };
        }
        var data2 = res.data || {};
        var note = data2.note;
        if (!note) {
          st.resolving = false;
          setSaveDisabled(st, false);
          setConflictError(st, '覆盖保存失败：响应缺少笔记');
          return { ok: false, status: 'unsaved', message: '响应缺少笔记' };
        }
        st.resolving = false;
        st.saving = false;
        finishSaved(st, note, { toastText: '已覆盖保存' });
        return { ok: true, status: 'saved', note: note };
      }).catch(function (e) {
        if (state === st) { st.resolving = false; try { setSaveDisabled(st, false); } catch (_) {} }
        return { ok: false, status: 'unsaved', message: (e && e.message) || '保存失败' };
      });
    }

    if (action === 'save_as_new') {
      var original = findNote(st.noteId);
      if (!original) {
        setConflictError(st, '原笔记已不存在，无法另存');
        return Promise.resolve({ ok: false, status: 'rejected', message: '原笔记已不存在' });
      }
      if (!st.draft.body || !String(st.draft.body).trim()) {
        setConflictError(st, '正文不能为空');
        return Promise.resolve({ ok: false, status: 'empty', message: '正文不能为空' });
      }
      var noteForSaveAs = Object.assign({}, original);
      if (st.noteType === 'anchored' && st.regionDraft && st.regionDraft.anchor)
        noteForSaveAs.anchor = cloneAnchorValue(st.regionDraft.anchor);
      if (typeof st.draft.summary === 'string' && st.draft.summary !== '') noteForSaveAs.summary = st.draft.summary;
      if (typeof st.draft.color === 'string') noteForSaveAs.color = st.draft.color;
      if (Array.isArray(st.draft.extraAnchors) && st.draft.extraAnchors.length > 0)
        noteForSaveAs.extraAnchors = cloneExtraAnchors(st.draft.extraAnchors);
      var saPayload = buildSaveAsPayload(noteForSaveAs, { body: st.draft.body, tags: cloneTags(st.draft.tags) });
      st.resolving = true;
      setSaveDisabled(st, true);
      return retryRequest(function () {
        return api('/api/paper-library/papers/' + encodeURIComponent(paperId) + '/notes', {
          method: 'POST', body: JSON.stringify(saPayload),
        }, LINK_WRITE_TIMEOUT_MS);
      }).then(function (res) {
        if (destroyed || !isCurrent(token, paperId) || state !== st)
          return { ok: false, status: 'blocked', message: '会话已失效' };
        st.resolving = false;
        setSaveDisabled(st, false);
        if (!res.ok) {
          var e = res.error;
          if (e && e.code === 'safe_state')
            return { ok: false, status: 'blocked', code: 'safe_state', message: e.message || '安全状态已停止写入' };
          if (e && typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
            var rmsg = (e && e.message) || '被服务端拒绝';
            setConflictError(st, '另存失败：' + rmsg);
            return { ok: false, status: 'rejected', code: e && e.code, message: rmsg };
          }
          var umsg = (e && e.message) || '网络错误';
          scheduleDraftNowSafe(st);
          setConflictError(st, '另存失败（已保留草稿）：' + umsg);
          return { ok: false, status: 'unsaved', message: umsg };
        }
        var data = res.data || {};
        var created = data.note;
        if (!created) {
          setConflictError(st, '另存失败：响应缺少笔记');
          return { ok: false, status: 'unsaved', message: '响应缺少笔记' };
        }
        finishSavedForCreate(st, original, created);
        return { ok: true, status: 'saved', note: created };
      }).catch(function (e) {
        if (state === st) { st.resolving = false; try { setSaveDisabled(st, false); } catch (_) {} }
        return { ok: false, status: 'unsaved', message: (e && e.message) || '另存失败' };
      });
    }

    return Promise.resolve({ ok: false, status: 'rejected', message: '未知的冲突处理动作：' + action });
  }

  function scheduleDraftNowSafe(st) {
    try { persistDraftNow(st); } catch (_) {}
  }

  /* ---------- 改标签 / 改锚点 ---------- */

  function setTags(tags) {
    var st = state;
    if (!st) return;
    var arr = normalizeTagsInput(tags);
    st.draft.tags = arr;
    var str = arr.join(', ');
    if (st.tagsIn) st.tagsIn.value = str;
    if (st.expanded && st.expanded.tagsIn) st.expanded.tagsIn.value = str;
    handleDraftChange(st);
  }

  function setSummary(text) {
    var st = state;
    if (!st) return;
    var str = text == null ? '' : String(text);
    st.draft.summary = str;
    if (st.summaryIn) st.summaryIn.value = str;
    if (st.expanded && st.expanded.summaryIn) st.expanded.summaryIn.value = str;
    handleDraftChange(st);
  }

  /* 切片 12（K-138）：编辑器手动换色（传 '' 清空回自动色）；保存 PATCH 仅在变化时带 color */
  function setColor(color) {
    var st = state;
    if (!st) return false;
    var str = color == null ? '' : String(color).trim().toLowerCase();
    if (str && !/^#[0-9a-f]{6}$/.test(str)) return false;
    st.draft.color = str;
    handleDraftChange(st);
    return true;
  }

  function setExtraAnchors(list) {
    var st = state;
    if (!st) return;
    st.draft.extraAnchors = cloneExtraAnchors(list);
    st.regionDraft = {
      anchor: cloneAnchorValue(st.regionDraft ? st.regionDraft.anchor : st.draft.anchor),
      extraAnchors: cloneExtraAnchors(list),
    };
    handleDraftChange(st);
    renderRegionBaskets(st);
  }

  function getRegionDraft() {
    if (!state) return null;
    return regionDraftOf(state);
  }

  function setRegionDraft(anchor, extraAnchors) {
    if (!state) return false;
    if (anchor != null && (typeof anchor !== 'object' || Array.isArray(anchor))) return false;
    return setRegionDraftState(state, anchor, extraAnchors || []);
  }

  function addRegion(region) {
    if (!state) return { added: false, reason: 'invalid' };
    return addRegionForState(state, region, false);
  }

  function promoteRegion(index) {
    return state ? promoteRegionAt(state, index) : false;
  }

  function removeRegion(index, isMain) {
    if (!state) return { draft: null, empty: true };
    return removeRegionAt(state, index, isMain);
  }

  function beginReanchor() {
    var st = state;
    if (!st) return;
    if (typeof hasPdf === 'function' && !hasPdf()) {
      setMsg(st, '这篇论文没有 PDF，无法改锚点');
      try { onToast('这篇论文没有 PDF，无法改锚点', 'warn', 3200); } catch (_) {}
      return;
    }
    st.reanchorPending = true;
    try { onReanchorRequest(); } catch (_) {}
  }

  function applyReanchor(anchor, extraAnchors) {
    if (!state) return Promise.resolve({ ok: false, status: 'blocked', message: '没有打开的编辑器' });
    var st = state;
    var paperId = getPaperId();
    var token = getSessionToken();
    if (isBlocked()) return Promise.resolve({ ok: false, status: 'blocked', code: 'safe_state', message: '已停止写入（安全状态）' });
    if (!anchor || typeof anchor !== 'object' || Array.isArray(anchor)) {
      setMsg(st, '改锚点失败：锚点不合法');
      return Promise.resolve({ ok: false, status: 'rejected', code: 'invalid_anchor', message: '锚点不合法' });
    }
    var hasExtrasParam = extraAnchors !== undefined && extraAnchors !== null;
    if (hasExtrasParam && !Array.isArray(extraAnchors)) {
      setMsg(st, '改锚点失败：附加区域格式不合法');
      return Promise.resolve({ ok: false, status: 'rejected', code: 'invalid_anchor', message: '附加区域格式不合法' });
    }
    var extraSnapshot = hasExtrasParam ? cloneExtraAnchors(extraAnchors) : null;
    syncDraftFromDom(st);
    var payload = {
      anchor: anchor,
      baseUpdatedAt: st.draft.baseUpdatedAt,
      baseContentHash: st.draft.baseContentHash,
    };
    if (hasExtrasParam) payload.extraAnchors = extraSnapshot;
    st.reanchorBusy = true;
    return retryRequest(function () {
      return api('/api/paper-library/notes/' + encodeURIComponent(st.noteId), {
        method: 'PATCH', body: JSON.stringify(payload),
      }, LINK_WRITE_TIMEOUT_MS);
    }).then(function (res) {
      if (destroyed || !isCurrent(token, paperId) || state !== st)
        return { ok: false, status: 'blocked', message: '会话已失效' };
      st.reanchorBusy = false;
      if (!res.ok) {
        var e = res.error;
        if (e && e.code === 'safe_state')
          return { ok: false, status: 'blocked', code: 'safe_state', message: e.message || '安全状态已停止写入' };
        if (e && e.status === 409) return fetchConflictNote(st, paperId, token, e);
        if (e && typeof e.status === 'number' && e.status >= 400 && e.status < 500) {
          var rmsg = (e && e.message) || '被服务端拒绝';
          setMsg(st, '改锚点失败：' + rmsg);
          try { onToast('改锚点失败：' + rmsg, 'warn', 3400); } catch (_) {}
          return { ok: false, status: 'rejected', code: e && e.code, message: rmsg };
        }
        var umsg = (e && e.message) || '网络错误';
        setMsg(st, '改锚点失败（已保留原锚点与草稿）：' + umsg);
        scheduleDraftNowSafe(st);
        return { ok: false, status: 'unsaved', message: umsg };
      }
      var data = res.data || {};
      var note = data.note;
      if (!note) {
        setMsg(st, '改锚点失败：响应缺少笔记');
        return { ok: false, status: 'unsaved', message: '响应缺少笔记' };
      }
      var savedAnchor = note.anchor !== undefined ? note.anchor : anchor;
      var savedExtras = hasExtrasParam
        ? (Array.isArray(note.extraAnchors) ? cloneExtraAnchors(note.extraAnchors) : extraSnapshot)
        : cloneExtraAnchors(st.draft.extraAnchors);
      st.draft.baseUpdatedAt = note.updatedAt;
      st.draft.baseContentHash = note.contentHash;
      st.draft.anchor = cloneAnchorValue(savedAnchor);
      st.draft.extraAnchors = cloneExtraAnchors(savedExtras);
      st.regionDraft = {
        anchor: cloneAnchorValue(savedAnchor),
        extraAnchors: cloneExtraAnchors(savedExtras),
      };
      if (st.original) {
        st.original.anchor = cloneAnchorValue(savedAnchor);
        if (hasExtrasParam) st.original.extraAnchors = cloneExtraAnchors(savedExtras);
      }
      st.reanchorPending = false;
      try { if (isDirtyState(st)) persistDraftNow(st); } catch (_) {}
      var cur = findNote(st.noteId);
      if (cur) {
        if (note.anchor !== undefined) cur.anchor = note.anchor;
        else cur.anchor = savedAnchor;
        if (hasExtrasParam || note.extraAnchors !== undefined)
          cur.extraAnchors = cloneExtraAnchors(savedExtras);
        if (note.updatedAt !== undefined) cur.updatedAt = note.updatedAt;
        if (note.contentHash !== undefined) cur.contentHash = note.contentHash;
      }
      renderRegionBaskets(st);
      setMsg(st, '锚点已更新');
      try { onNoteUpdated(note); } catch (_) {}
      try { onToast('锚点已更新', 'ok', 2200); } catch (_) {}
      return { ok: true, status: 'saved', note: note };
    }).catch(function (e) {
      if (state === st) st.reanchorBusy = false;
      return { ok: false, status: 'unsaved', message: (e && e.message) || '改锚点失败' };
    });
  }

  function cancelReanchor() {
    var st = state;
    if (st) st.reanchorPending = false;
    try { onReanchorCancel(); } catch (_) {}
  }

  /* ---------- 放大编辑模态（共享同一 draft） ---------- */

  function openExpanded() {
    var st = state;
    if (!st) return;
    if (st.expanded) { try { st.expanded.ta.focus(); } catch (_) {} return; }
    if (typeof document === 'undefined' || !document || typeof document.createElement !== 'function') return;
    syncDraftFromDom(st);
    var host = null;
    try {
      if (typeof document.getElementById === 'function') host = document.getElementById('plrDialogs');
      if (!host && typeof document.querySelector === 'function') host = document.querySelector('#plrDialogs');
      if (!host) host = document.body;
    } catch (_) { host = document.body; }
    if (!host || typeof host.appendChild !== 'function') return;
    var mask = document.createElement('div');
    mask.className = 'plr-editor-mask';
    var modal = document.createElement('div');
    modal.className = 'plr-editor-modal';
    var head = document.createElement('div');
    head.className = 'plr-editor-modal-head';
    var title = document.createElement('b');
    title.textContent = '编辑笔记（放大）';
    head.appendChild(title);
    head.appendChild(makeButton('plr-editor-close', '×', function () { closeExpanded(); }, '关闭并回到便利贴（草稿保留）'));
    modal.appendChild(head);
    var ta = document.createElement('textarea');
    ta.className = 'plr-editor-expanded-input';
    ta.value = currentBody(st);
    var preview = document.createElement('div');
    preview.className = 'plr-editor-expanded-preview';
    var bar = document.createElement('div');
    bar.className = 'plr-editor-expanded-bar';
    var saveBtn = makeButton('plr-sticky-save', '保存', function () { save(); });
    bar.appendChild(saveBtn);
    EDITOR_TOOLBAR.forEach(function (tool) {
      bar.appendChild(makeButton('plr-sticky-btn plr-sticky-tool', tool.label, function () {
        if (!state || state !== st || !st.expanded) return;
        applyToolbarAction(st, tool.action, st.expanded.ta);
      }, tool.key ? tool.label + ' (' + tool.key + ')' : tool.label, { 'data-action': tool.action }));
    });
    bar.appendChild(makeButton('plr-sticky-btn', '改锚点', function () { if (state === st) beginReanchor(); }, '改锚点', { 'data-act': 'reanchor' }));
    var tagsIn = document.createElement('input');
    tagsIn.className = 'plr-editor-expanded-tags';
    tagsIn.value = (st.draft.tags || []).join(', ');
    try { if (typeof tagsIn.setAttribute === 'function') tagsIn.setAttribute('placeholder', '标签（逗号分隔）'); } catch (_) {}
    bar.appendChild(tagsIn);
    var summaryIn = document.createElement('input');
    summaryIn.className = 'plr-editor-expanded-summary';
    summaryIn.value = st.draft.summary == null ? '' : String(st.draft.summary);
    try { if (typeof summaryIn.setAttribute === 'function') summaryIn.setAttribute('placeholder', '摘要（可选）'); } catch (_) {}
    bar.appendChild(summaryIn);
    bar.appendChild(makeButton('plr-sticky-btn', '取消', function () { cancelEditor(); }, '取消（丢弃草稿）', { 'data-act': 'cancel' }));
    var msg = document.createElement('div');
    msg.className = 'plr-editor-expanded-msg';
    modal.appendChild(ta);
    modal.appendChild(preview);
    modal.appendChild(bar);
    modal.appendChild(msg);
    var expBasket = null;
    if (st.noteType === 'anchored') {
      expBasket = createRegionBasket(st);
      modal.appendChild(expBasket);
    } else if (st.noteType === 'concept') {
      var expConceptHint = document.createElement('div');
      expConceptHint.className = 'plr-region-hint plr-concept-hint';
      expConceptHint.textContent = '概念笔记（无锚点）';
      modal.appendChild(expConceptHint);
    }
    mask.appendChild(modal);
    host.appendChild(mask);
    var exp = { mask: mask, modal: modal, ta: ta, preview: preview, bar: bar, msg: msg, tagsIn: tagsIn, summaryIn: summaryIn, saveBtn: saveBtn, basketEl: expBasket };
    st.expanded = exp;
    renderRegionBaskets(st);
    ta.addEventListener('input', function () {
      if (!state || state !== st) return;
      st.draft.body = ta.value;
      if (st.ta) st.ta.value = ta.value;
      handleDraftChange(st);
    });
    ta.addEventListener('keydown', function (e) {
      if (e && (e.ctrlKey || e.metaKey) && e.key === 'Enter') { safePrevent(e); save(); return; }
      onKeyDown(e);
    });
    ta.addEventListener('scroll', function () { syncScroll(ta, preview); });
    preview.addEventListener('scroll', function () { syncScroll(preview, ta); });
    tagsIn.addEventListener('input', function () {
      if (!state || state !== st) return;
      st.draft.tags = parseTagsText(tagsIn.value);
      if (st.tagsIn) st.tagsIn.value = tagsIn.value;
      handleDraftChange(st);
    });
    summaryIn.addEventListener('input', function () {
      if (!state || state !== st) return;
      st.draft.summary = summaryIn.value == null ? '' : String(summaryIn.value);
      if (st.summaryIn) st.summaryIn.value = summaryIn.value;
      handleDraftChange(st);
    });
    renderPreviews(st);
    if (st.conflict) renderConflict(st);
    else if (st.msg && st.msg.textContent) msg.textContent = st.msg.textContent;
    try { ta.focus(); } catch (_) {}
  }

  function closeExpanded() {
    var st = state;
    if (!st || !st.expanded) return;
    var exp = st.expanded;
    var val = exp.ta ? exp.ta.value : currentBody(st);
    if (st.ta) st.ta.value = val;
    st.draft.body = val;
    st.expanded = null;
    try { if (exp.mask && typeof exp.mask.remove === 'function') exp.mask.remove(); } catch (_) {}
    try { if (st.ta && typeof st.ta.focus === 'function') st.ta.focus(); } catch (_) {}
    renderPreviews(st);
  }

  /* ---------- 取消 / 快捷键 / 打开编辑器 ---------- */

  function cancelEditor() {
    var st = state;
    if (!st) return;
    if (isDirtyState(st)) {
      var ok = false;
      try { ok = !!confirmDiscard(); } catch (_) { ok = false; }
      if (!ok) return;
    }
    teardown(true);
  }

  function activeTextarea(st, e) {
    if (!st) return null;
    if (st.expanded && st.expanded.ta) {
      if (!e || !e.target || e.target === st.expanded.ta) return st.expanded.ta;
      if (e.target === st.ta) return st.ta;
      return st.expanded.ta;
    }
    return st.ta;
  }

  function onKeyDown(e) {
    if (!e) return false;
    if (e.__plrEditorHandled) return true;
    var action = resolveEditorShortcut(e.key, {
      ctrl: !!e.ctrlKey, meta: !!e.metaKey, shift: !!e.shiftKey, alt: !!e.altKey,
    }, { inInput: true, editorOpen: !!state });
    if (!action) return false;
    var st = state;
    if (!st) return false;
    if (action === 'escape') {
      markHandled(e); safePrevent(e);
      if (st.reanchorPending) { cancelReanchor(); return true; }
      if (st.expanded) { closeExpanded(); return true; }
      if (isDirtyState(st)) {
        var ok = false;
        try { ok = !!confirmDiscard(); } catch (_) { ok = false; }
        if (!ok) return true;
      }
      teardown(true);
      return true;
    }
    if (action === 'save') {
      markHandled(e); safePrevent(e);
      save();
      return true;
    }
    var taEl = activeTextarea(st, e);
    if (!taEl) return false;
    if (action === 'bold' || action === 'italic' || action === 'link') {
      markHandled(e); safePrevent(e);
      applyToolbarAction(st, action, taEl);
      return true;
    }
    if (action === 'indent' || action === 'outdent') {
      markHandled(e); safePrevent(e);
      var val = taEl.value == null ? '' : String(taEl.value);
      var s = typeof taEl.selectionStart === 'number' ? taEl.selectionStart : 0;
      var en = typeof taEl.selectionEnd === 'number' ? taEl.selectionEnd : s;
      var res = indentSelection(val, s, en, action === 'outdent');
      applyTextResult(st, taEl, res);
      return true;
    }
    return false;
  }

  function beginEditInternal(noteId, card, recoveredDraft) {
    if (destroyed) return false;
    var note = findNote(noteId);
    if (!note) return false;
    var bodyEl = card && typeof card.querySelector === 'function' ? card.querySelector('.plr-sticky-body') : null;
    if (!bodyEl) return false;
    if (state) {
      if (state.noteId === noteId && state.card === card && !recoveredDraft) {
        try { state.ta.focus(); } catch (_) {}
        return true;
      }
      if (!confirmDiscardIfNeeded()) return false;
    }
    var noteBody = note.body == null ? '' : String(note.body);
    var noteTags = Array.isArray(note.tags) ? note.tags.map(String) : [];
    var noteSummary = typeof note.summary === 'string' ? note.summary : '';
    var noteColor = note.color == null ? '' : String(note.color);
    var noteExtras = cloneExtraAnchors(note.extraAnchors);
    var noteType = note.type || (note.anchor ? 'anchored' : 'paper-summary');
    var noteAnchor = cloneAnchorValue(note.anchor);
    var original = {
      body: noteBody,
      tags: cloneTags(noteTags),
      summary: noteSummary,
      color: noteColor,
      extraAnchors: cloneExtraAnchors(noteExtras),
      anchor: cloneAnchorValue(noteAnchor),
    };
    var draftBody = noteBody;
    var draftTags = cloneTags(noteTags);
    var draftSummary = noteSummary;
    var draftColor = noteColor;
    var draftExtras = cloneExtraAnchors(noteExtras);
    var draftAnchor = cloneAnchorValue(noteAnchor);
    var baseUpdatedAt = note.updatedAt;
    var baseContentHash = note.contentHash;
    var recovered = recoveredDraft && typeof recoveredDraft === 'object' ? recoveredDraft : null;
    if (recovered) {
      if (recovered.body != null) draftBody = String(recovered.body);
      if (Array.isArray(recovered.tags)) draftTags = recovered.tags.map(String);
      if (typeof recovered.summary === 'string') draftSummary = recovered.summary;
      if (typeof recovered.color === 'string') draftColor = recovered.color;
      if (Array.isArray(recovered.extraAnchors)) draftExtras = cloneExtraAnchors(recovered.extraAnchors);
      if (noteType === 'anchored' && Object.prototype.hasOwnProperty.call(recovered, 'anchor')) {
        if (recovered.anchor === null) draftAnchor = null;
        else if (recovered.anchor && typeof recovered.anchor === 'object') draftAnchor = cloneAnchorValue(recovered.anchor);
      }
      if (typeof recovered.baseUpdatedAt === 'string' && recovered.baseUpdatedAt) baseUpdatedAt = recovered.baseUpdatedAt;
      if (typeof recovered.baseContentHash === 'string' && recovered.baseContentHash) baseContentHash = recovered.baseContentHash;
    }

    try { bodyEl.innerHTML = ''; } catch (_) {}
    try { if (bodyEl.classList && typeof bodyEl.classList.add === 'function') bodyEl.classList.add('editing'); } catch (_) {}
    var editorEl = document.createElement('div');
    editorEl.className = 'plr-sticky-editor';
    var ta = document.createElement('textarea');
    ta.className = 'plr-sticky-edit';
    ta.value = draftBody;
    try { if (typeof ta.setAttribute === 'function') ta.setAttribute('aria-label', '笔记正文'); } catch (_) {}
    var preview = document.createElement('div');
    preview.className = 'plr-sticky-preview';
    preview.hidden = true;
    var bar = document.createElement('div');
    bar.className = 'plr-sticky-editbar';
    var msg = document.createElement('div');
    msg.className = 'plr-sticky-msg';
    editorEl.appendChild(ta);
    editorEl.appendChild(preview);
    editorEl.appendChild(bar);
    editorEl.appendChild(msg);
    bodyEl.appendChild(editorEl);

    var st = {
      noteId: noteId,
      noteType: noteType,
      card: card,
      body: bodyEl,
      editorEl: editorEl,
      ta: ta,
      preview: preview,
      bar: bar,
      msg: msg,
      basketEl: null,
      tagsIn: null,
      summaryIn: null,
      buttons: {},
      original: original,
      regionDraft: {
        anchor: cloneAnchorValue(draftAnchor),
        extraAnchors: cloneExtraAnchors(draftExtras),
      },
      draft: {
        body: draftBody,
        tags: cloneTags(draftTags),
        summary: draftSummary,
        color: draftColor,
        anchor: cloneAnchorValue(draftAnchor),
        extraAnchors: cloneExtraAnchors(draftExtras),
        baseUpdatedAt: baseUpdatedAt,
        baseContentHash: baseContentHash,
      },
      mode: 'edit',
      conflict: null,
      conflictError: '',
      saving: false,
      resolving: false,
      reanchorPending: false,
      reanchorBusy: false,
      expanded: null,
    };

    var saveBtn = makeButton('plr-sticky-save', '保存', function () { save(); });
    st.saveBtn = saveBtn;
    bar.appendChild(saveBtn);
    EDITOR_TOOLBAR.forEach(function (tool) {
      var btn = makeButton('plr-sticky-btn plr-sticky-tool', tool.label, function () {
        if (state !== st) return;
        applyToolbarAction(st, tool.action, activeTextarea(st, null));
      }, tool.key ? tool.label + ' (' + tool.key + ')' : tool.label, { 'data-action': tool.action });
      bar.appendChild(btn);
    });
    var prevBtn = makeButton('plr-sticky-btn', '预览', function () {
      if (state !== st) return;
      st.mode = st.mode === 'preview' ? 'edit' : 'preview';
      applyMode(st);
    }, '纯预览切换', { 'data-act': 'preview' });
    var splitBtn = makeButton('plr-sticky-btn', '分栏', function () {
      if (state !== st) return;
      st.mode = st.mode === 'split' ? 'edit' : 'split';
      applyMode(st);
    }, '正文与预览并排', { 'data-act': 'split' });
    var expandBtn = makeButton('plr-sticky-btn', '放大', function () {
      if (state !== st) return;
      openExpanded();
    }, '放大编辑', { 'data-act': 'expand' });
    var reanchorBtn = makeButton('plr-sticky-btn', '改锚点', function () {
      if (state !== st) return;
      beginReanchor();
    }, '到 PDF 里选新位置作为锚点', { 'data-act': 'reanchor' });
    bar.appendChild(prevBtn);
    bar.appendChild(splitBtn);
    bar.appendChild(expandBtn);
    bar.appendChild(reanchorBtn);
    st.buttons = { preview: prevBtn, split: splitBtn, expand: expandBtn, reanchor: reanchorBtn };

    var tagsIn = document.createElement('input');
    tagsIn.className = 'plr-sticky-tags';
    tagsIn.value = (draftTags || []).join(', ');
    try { if (typeof tagsIn.setAttribute === 'function') tagsIn.setAttribute('placeholder', '标签（逗号分隔）'); } catch (_) {}
    st.tagsIn = tagsIn;
    bar.appendChild(tagsIn);
    var summaryIn = document.createElement('input');
    summaryIn.className = 'plr-sticky-summary';
    summaryIn.value = draftSummary;
    try { if (typeof summaryIn.setAttribute === 'function') summaryIn.setAttribute('placeholder', '摘要（可选）'); } catch (_) {}
    st.summaryIn = summaryIn;
    bar.appendChild(summaryIn);
    bar.appendChild(makeButton('plr-sticky-btn', '取消', function () {
      if (state !== st) return;
      cancelEditor();
    }, '取消（丢弃未保存草稿）', { 'data-act': 'cancel' }));
    if (noteType === 'anchored') {
      st.basketEl = createRegionBasket(st);
      bar.appendChild(st.basketEl);
    } else if (noteType === 'concept') {
      var conceptHint = document.createElement('div');
      conceptHint.className = 'plr-region-hint plr-concept-hint';
      conceptHint.textContent = '概念笔记（无锚点）';
      bar.appendChild(conceptHint);
    }

    ta.addEventListener('input', function () {
      if (state !== st) return;
      st.draft.body = ta.value;
      if (st.expanded && st.expanded.ta) st.expanded.ta.value = ta.value;
      handleDraftChange(st);
    });
    ta.addEventListener('keydown', function (e) {
      if (e && (e.ctrlKey || e.metaKey) && e.key === 'Enter') { safePrevent(e); save(); return; }
      onKeyDown(e);
    });
    ta.addEventListener('scroll', function () {
      if (st.mode === 'edit' || !st.preview) return;
      syncScroll(ta, st.preview);
    });
    preview.addEventListener('scroll', function () {
      if (st.mode === 'edit') return;
      syncScroll(preview, ta);
    });
    tagsIn.addEventListener('input', function () {
      if (state !== st) return;
      st.draft.tags = parseTagsText(tagsIn.value);
      if (st.expanded && st.expanded.tagsIn) st.expanded.tagsIn.value = tagsIn.value;
      handleDraftChange(st);
    });
    summaryIn.addEventListener('input', function () {
      if (state !== st) return;
      st.draft.summary = summaryIn.value == null ? '' : String(summaryIn.value);
      if (st.expanded && st.expanded.summaryIn) st.expanded.summaryIn.value = summaryIn.value;
      handleDraftChange(st);
    });

    state = st;
    applyMode(st);
    refreshRegionSaveState(st);
    renderRegionBaskets(st);
    if (recovered) {
      st.msg.textContent = '已从本地草稿恢复（尚未保存）';
    }
    try { ta.focus(); } catch (_) {}
    return true;
  }

  /* ---------- 对外方法 ---------- */

  function beginEdit(noteId, card) {
    return beginEditInternal(noteId, card, null);
  }

  function openRecoveredDraft(noteId, card, draft) {
    if (!findNote(noteId)) return false;
    return beginEditInternal(noteId, card, draft && typeof draft === 'object' ? draft : {});
  }

  function isEditing() { return !!state; }
  function getEditingNoteId() { return state ? state.noteId : null; }
  function isDirty() { return !!state && isDirtyState(state); }

  function getDraft() {
    if (!state) return null;
    syncDraftFromDom(state);
    var out = {
      body: state.draft.body,
      tags: cloneTags(state.draft.tags),
      baseUpdatedAt: state.draft.baseUpdatedAt,
      baseContentHash: state.draft.baseContentHash,
    };
    if (state.draft.summary || (state.original && state.original.summary)) {
      out.summary = state.draft.summary == null ? '' : String(state.draft.summary);
    }
    if (shouldSendColor(state)) out.color = state.draft.color == null ? '' : String(state.draft.color);
    var extras = cloneExtraAnchors(state.draft.extraAnchors);
    var origExtras = cloneExtraAnchors(state.original && state.original.extraAnchors);
    if (extras.length > 0 || origExtras.length > 0) out.extraAnchors = extras;
    return out;
  }

  function restoreCardBody() {
    if (!state) return;
    restoreStoredCardBody(state);
  }

  function getConflictView() {
    if (!state || !state.conflict) return null;
    syncDraftFromDom(state);
    return getConflictViewFor(state);
  }

  function destroy() {
    destroyed = true;
    clearPreviewTimer();
    var st = state;
    if (st) {
      state = null;
      if (st.reanchorPending) {
        st.reanchorPending = false;
        try { onReanchorCancel(); } catch (_) {}
      }
      closeExpandedDom(st);
      restoreStoredCardBody(st);
    }
  }

  return {
    beginEdit: beginEdit,
    openRecoveredDraft: openRecoveredDraft,
    isEditing: isEditing,
    getEditingNoteId: getEditingNoteId,
    isDirty: isDirty,
    getDraft: getDraft,
    confirmDiscardIfNeeded: confirmDiscardIfNeeded,
    restoreCardBody: restoreCardBody,
    save: save,
    resolveConflict: resolveConflict,
    getConflictView: getConflictView,
    setTags: setTags,
    setSummary: setSummary,
    setColor: setColor,
    setExtraAnchors: setExtraAnchors,
    getRegionDraft: getRegionDraft,
    setRegionDraft: setRegionDraft,
    addRegion: addRegion,
    promoteRegion: promoteRegion,
    removeRegion: removeRegion,
    beginReanchor: beginReanchor,
    applyReanchor: applyReanchor,
    cancelReanchor: cancelReanchor,
    openExpanded: openExpanded,
    closeExpanded: closeExpanded,
    onKeyDown: onKeyDown,
    schedulePreview: schedulePreview,
    destroy: destroy,
  };
}
