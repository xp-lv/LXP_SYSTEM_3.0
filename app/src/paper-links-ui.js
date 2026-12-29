/**
 * paper-links-ui.js · 便利贴关系连线交互与渲染（切片 2 K-34 / K-35 / K-41）
 * ------------------------------------------------------------
 * 职责：
 *   - 每张展开便利贴挂「连接端口」与「隐藏关系徽标」；从端口拖出预览线（pointer capture）
 *   - 落点判定（自己/空白/已删/已收起 -> 取消并提示；合法 -> 类型选择条：五种类型 + 可选标签）
 *   - SVG 连线（两端相对边锚点 + 曲线 + 终点箭头 + 按类型着色）、HTML 纯文本标签（textContent 转义）
 *   - 点连线选中 -> 编辑条（改类型、改标签、删除；删除后可撤销 5s）
 *   - 隐藏关系徽标：点徽标展开对端（对端已删则提示）
 *   - 性能降级：连续 30 帧 >20ms 触发；降级期间不画连线标签，松手恢复并提示一次
 *   - 帧合并：scheduleRender 用 rAF，最多一个待执行帧
 * 所有用户内容（标签）只走 textContent，进 innerHTML 的只有数值几何与已校验 id/类型。
 */
import {
  LINK_TYPES, LINK_LABEL_MAX, LINK_TYPE_META,
  stickyRect, linkPathD, hitTestSticky, validateDropTarget, findDuplicateLink,
  hiddenLinkBadges, buildLinkRenderModel, createFrameMonitor,
} from './paper-link-model.js';
import { escHtml } from './utils.js';
import { routeLinkBatch, placeLinkLabel, nearestPolylinePoint } from './paper-link-routing.js';

var FALLBACK_CELL = 24;

export function createLabelElement(doc, label) {
  var d = doc || (typeof document !== 'undefined' ? document : null);
  if (!d || typeof d.createElement !== 'function') return null;
  var span = d.createElement('span');
  span.className = 'plr-link-label-text';
  span.textContent = label == null ? '' : String(label);
  return span;
}

function getDoc() {
  return (typeof document !== 'undefined' && document) ? document : null;
}
function getWin() {
  return (typeof window !== 'undefined' && window) ? window : null;
}

export function createLinksUI(deps) {
  var d = deps || {};
  var elements = d.elements || {};
  var canvasEl = elements.canvasEl || null;
  var svgEl = elements.svgEl || null;
  var popoverHost = elements.popoverHost || canvasEl || null;
  var saver = d.saver || null;

  var destroyed = false;
  var renderRaf = null;
  var renderRafTimeout = false;
  var selectedLinkId = null;
  var drag = null;
  var chooser = null;
  var editorBar = null;
  var labelsEl = null;
  var cards = new Map();
  var capturing = false;
  var monitor = createFrameMonitor({ badFrames: 30, maxFrameMs: 20 });
  var degraded = false;
  var dragRafId = null;
  var dragRafTimeout = false;
  var dragLastTs = null;
  var undoBar = null;
  var unsavedDeleteBar = null;
  var queueBar = null;
  var queueBarSig = '';
  var undoTimer = null;
  var svgClickHandler = null;
  var canvasClickHandler = null;
  var closeDragListeners = null;

  function isBlocked() {
    try { return typeof d.isBlocked === 'function' ? !!d.isBlocked() : false; } catch (_) { return false; }
  }
  function isActive() {
    try { return typeof d.isActive === 'function' ? !!d.isActive() : true; } catch (_) { return true; }
  }
  function getView() {
    var v = typeof d.getView === 'function' ? d.getView() : null;
    return v && typeof v === 'object' ? v : { x: 0, y: 0, zoom: 1 };
  }
  function getLayout() {
    return typeof d.getLayout === 'function' ? d.getLayout() : null;
  }
  function getNotes() {
    var list = typeof d.getNotes === 'function' ? d.getNotes() : [];
    return Array.isArray(list) ? list : [];
  }
  function getState() {
    if (typeof d.getState === 'function') {
      try { return d.getState() || { links: [], corrupt: false }; } catch (_) { return { links: [], corrupt: false }; }
    }
    if (saver && typeof saver.getState === 'function') {
      try { return saver.getState() || { links: [], corrupt: false }; } catch (_) { return { links: [], corrupt: false }; }
    }
    return { links: [], corrupt: false };
  }
  function toast(text, kind, ms) {
    if (destroyed) return;
    if (typeof d.onToast === 'function') {
      try { d.onToast(text, kind || 'warn', ms == null ? 3200 : ms); } catch (_) {}
    }
  }
  function nowMs() {
    if (typeof d.now === 'function') { try { return d.now(); } catch (_) {} }
    return Date.now();
  }
  function reqAnim(cb) {
    if (typeof d.requestAnimationFrame === 'function') return d.requestAnimationFrame(cb);
    var win = getWin();
    if (win && typeof win.requestAnimationFrame === 'function') return win.requestAnimationFrame(cb);
    if (typeof globalThis !== 'undefined' && typeof globalThis.requestAnimationFrame === 'function')
      return globalThis.requestAnimationFrame(cb);
    return setTimeout(function () { cb(nowMs()); }, 16);
  }
  function usesTimeoutRaf() {
    if (typeof d.requestAnimationFrame === 'function') return false;
    var win = getWin();
    if (win && typeof win.requestAnimationFrame === 'function') return false;
    if (typeof globalThis !== 'undefined' && typeof globalThis.requestAnimationFrame === 'function') return false;
    return true;
  }
  function cancelAnim(id, isTimeout) {
    if (id == null) return;
    if (typeof d.cancelAnimationFrame === 'function') { try { d.cancelAnimationFrame(id); return; } catch (_) {} }
    if (!isTimeout) {
      var win = getWin();
      if (win && typeof win.cancelAnimationFrame === 'function') { try { win.cancelAnimationFrame(id); return; } catch (_) {} }
      if (typeof globalThis !== 'undefined' && typeof globalThis.cancelAnimationFrame === 'function') {
        try { globalThis.cancelAnimationFrame(id); return; } catch (_) {}
      }
    }
    try { clearTimeout(id); } catch (_) {}
  }
  function canvasRect() {
    try {
      if (canvasEl && typeof canvasEl.getBoundingClientRect === 'function') {
        var r = canvasEl.getBoundingClientRect();
        if (r) return r;
      }
    } catch (_) {}
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  }
  function eventPoint(e) {
    var cr = canvasRect();
    var cx = e && typeof e.clientX === 'number' ? e.clientX : 0;
    var cy = e && typeof e.clientY === 'number' ? e.clientY : 0;
    return {
      x: cx - (cr.left || 0), y: cy - (cr.top || 0),
      clientX: cx, clientY: cy,
      inside: (cr.width || cr.height)
        ? (cx >= cr.left && cx <= cr.right && cy >= cr.top && cy <= cr.bottom)
        : true,
    };
  }
  function expandedAndRects() {
    var layout = getLayout();
    var view = getView();
    var notes = getNotes();
    var noteIds = new Set();
    notes.forEach(function (n) { if (n && n.id != null) noteIds.add(n.id); });
    var expanded = new Set();
    var rectsById = {};
    var stickies = [];
    if (layout && layout.notes && typeof layout.notes === 'object') {
      Object.keys(layout.notes).forEach(function (id) {
        var st = layout.notes[id];
        if (!st || !st.open) return;
        if (!noteIds.has(id)) return;
        expanded.add(id);
        rectsById[id] = stickyRect(st, view, FALLBACK_CELL);
        stickies.push({ noteId: id, x: st.x, y: st.y, w: st.w, h: st.h, z: st.z, open: true });
      });
    }
    return { expanded: expanded, rectsById: rectsById, stickies: stickies, layout: layout, view: view, notes: notes, noteIds: noteIds };
  }

  /* ---------- 类型选择条 ---------- */
  function closeChooser() {
    if (!chooser) return;
    var el = chooser.el;
    chooser = null;
    try { if (el && typeof el.remove === 'function') el.remove(); } catch (_) {}
  }
  function setChooserType(type) {
    if (!chooser) return;
    if (!LINK_TYPE_META[type]) return;
    chooser.type = type;
    LINK_TYPES.forEach(function (t) {
      var b = chooser.typeButtons && chooser.typeButtons[t];
      if (!b || !b.classList) return;
      try { b.classList.toggle('selected', t === type); } catch (_) {}
    });
  }
  function openChooser(fromId, toId, clientX, clientY) {
    closeChooser();
    var doc = getDoc();
    if (!doc) return;
    var el = doc.createElement('div');
    el.className = 'plr-link-chooser';
    if (el.setAttribute) {
      el.setAttribute('data-from', String(fromId));
      el.setAttribute('data-to', String(toId));
    }
    var title = doc.createElement('div');
    title.className = 'plr-link-chooser-title';
    title.textContent = '选择关系类型（起点 → 终点）';
    el.appendChild(title);
    var row = doc.createElement('div');
    row.className = 'plr-link-types';
    el.appendChild(row);
    var type = 'supports';
    var typeButtons = {};
    LINK_TYPES.forEach(function (t) {
      var meta = LINK_TYPE_META[t];
      var b = doc.createElement('button');
      b.type = 'button';
      b.className = 'plr-link-type' + (t === type ? ' selected' : '');
      if (b.setAttribute) b.setAttribute('data-type', t);
      b.textContent = meta.label;
      if (b.style) { b.style.borderColor = meta.color; b.style.color = meta.color; }
      b.onclick = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        if (ev && ev.stopPropagation) ev.stopPropagation();
        setChooserType(t);
      };
      typeButtons[t] = b;
      row.appendChild(b);
    });
    var input = doc.createElement('input');
    input.type = 'text';
    input.className = 'plr-link-label-input';
    input.maxLength = LINK_LABEL_MAX;
    input.placeholder = '标签（可选，纯文本，≤' + LINK_LABEL_MAX + ' 字符）';
    input.value = '';
    el.appendChild(input);
    var actions = doc.createElement('div');
    actions.className = 'plr-link-actions';
    var ok = doc.createElement('button');
    ok.type = 'button';
    ok.className = 'plr-link-ok';
    ok.textContent = '确定';
    ok.onclick = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      confirmChooser();
    };
    var cancel = doc.createElement('button');
    cancel.type = 'button';
    cancel.className = 'plr-link-cancel';
    cancel.textContent = '取消';
    cancel.onclick = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      closeChooser();
      scheduleRender();
    };
    actions.appendChild(ok);
    actions.appendChild(cancel);
    el.appendChild(actions);
    try {
      el.style.position = 'fixed';
      var win = getWin();
      var maxX = win && win.innerWidth ? win.innerWidth - 280 : 600;
      var maxY = win && win.innerHeight ? win.innerHeight - 150 : 400;
      el.style.left = Math.max(4, Math.min(maxX, (clientX || 0))) + 'px';
      el.style.top = Math.max(4, Math.min(maxY, (clientY || 0))) + 'px';
    } catch (_) {}
    if (popoverHost && typeof popoverHost.appendChild === 'function') popoverHost.appendChild(el);
    chooser = { fromId: fromId, toId: toId, type: type, el: el, input: input, typeButtons: typeButtons };
    try { if (input && typeof input.focus === 'function') input.focus(); } catch (_) {}
  }
  function handleCreateResult(res) {
    if (!res) return;
    if (res.status === 'duplicate' && res.existingLinkId) {
      setSelectedLink(res.existingLinkId);
      toast('已存在相同的关系连线，已选中该连线', 'warn', 2800);
    } else if (res.ok) {
      if (!res.duplicate) toast('连线已创建', 'ok', 2400);
    } else if (res.status === 'rejected' || res.status === 'corrupt') {
      toast('创建连线失败：' + (res.message || res.code || '未知错误'), 'warn', 3600);
    } else if (res.status === 'blocked') {
      toast('安全状态：已停止写入', 'warn', 3200);
    } else if (res.status === 'unsaved') {
      toast('连线保存失败，已标记为未保存', 'warn', 3600);
    }
    scheduleRender();
  }
  function confirmChooser() {
    if (!chooser) return;
    var c = chooser;
    var type = c.type;
    var label = c.input ? String(c.input.value || '').trim() : '';
    closeChooser();
    if (Array.from(label).length > LINK_LABEL_MAX) {
      toast('标签最多 ' + LINK_LABEL_MAX + ' 字符', 'warn', 3200);
      return;
    }
    if (isBlocked()) { toast('安全状态：已停止写入', 'warn', 3200); return; }
    var state = getState();
    if (state && state.corrupt) { toast('关系文件已损坏，请先隔离并重置', 'warn', 3200); return; }
    var dup = findDuplicateLink(Array.isArray(state.links) ? state.links : [], { from: c.fromId, to: c.toId, type: type });
    if (dup) {
      setSelectedLink(dup.id);
      toast('已存在相同的关系连线，已选中该连线', 'warn', 2800);
      return;
    }
    if (!saver || typeof saver.create !== 'function') return;
    Promise.resolve().then(function () {
      return saver.create({ from: c.fromId, to: c.toId, type: type, label: label });
    }).then(function (res) {
      if (!isActive()) return;
      handleCreateResult(res);
    }).catch(function (e) {
      if (!isActive()) return;
      toast('创建连线失败：' + ((e && e.message) || '未知错误'), 'warn', 3600);
      scheduleRender();
    });
  }

  /* ---------- 编辑条 ---------- */
  function closeEditorBar() {
    if (!editorBar) return;
    var el = editorBar.el;
    editorBar = null;
    try { if (el && typeof el.remove === 'function') el.remove(); } catch (_) {}
  }
  function positionEditorBar(bar, visible) {
    if (!bar || !bar.el || !visible || !visible.mid) return;
    var cr = canvasRect();
    var win = getWin();
    var x = (cr.left || 0) + visible.mid.x;
    var y = (cr.top || 0) + visible.mid.y + 16;
    var maxX = win && win.innerWidth ? win.innerWidth - 280 : 600;
    var maxY = win && win.innerHeight ? win.innerHeight - 180 : 400;
    try {
      bar.el.style.position = 'fixed';
      bar.el.style.left = Math.max(4, Math.min(maxX, x)) + 'px';
      bar.el.style.top = Math.max(4, Math.min(maxY, y)) + 'px';
    } catch (_) {}
  }
  function refreshEditorBar(bar, link) {
    if (!bar || !link) return;
    var linkType = LINK_TYPE_META[link.type] ? link.type : 'supports';
    bar.type = linkType;
    LINK_TYPES.forEach(function (t) {
      var b = bar.typeButtons && bar.typeButtons[t];
      if (!b || !b.classList) return;
      try { b.classList.toggle('selected', t === linkType); } catch (_) {}
    });
    var doc = getDoc();
    var focused = doc && doc.activeElement === bar.input;
    if (!focused && bar.input && bar.input.value !== (link.label || '')) bar.input.value = link.label || '';
  }
  function setEditorType(bar, type) {
    if (!bar || !LINK_TYPE_META[type]) return;
    bar.type = type;
    LINK_TYPES.forEach(function (t) {
      var b = bar.typeButtons && bar.typeButtons[t];
      if (!b || !b.classList) return;
      try { b.classList.toggle('selected', t === type); } catch (_) {}
    });
  }
  function createEditorBar(link, visible) {
    closeEditorBar();
    var doc = getDoc();
    if (!doc) return;
    var el = doc.createElement('div');
    el.className = 'plr-link-editor';
    if (el.setAttribute) el.setAttribute('data-link-id', String(link.id));
    var typeRow = doc.createElement('div');
    typeRow.className = 'plr-link-types';
    el.appendChild(typeRow);
    var currentType = LINK_TYPE_META[link.type] ? link.type : 'supports';
    var typeButtons = {};
    LINK_TYPES.forEach(function (t) {
      var meta = LINK_TYPE_META[t];
      var b = doc.createElement('button');
      b.type = 'button';
      b.className = 'plr-link-type' + (t === currentType ? ' selected' : '');
      if (b.setAttribute) b.setAttribute('data-type', t);
      b.textContent = meta.label;
      if (b.style) { b.style.borderColor = meta.color; b.style.color = meta.color; }
      b.onclick = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        setEditorType(editorBar, t);
      };
      typeButtons[t] = b;
      typeRow.appendChild(b);
    });
    var input = doc.createElement('input');
    input.type = 'text';
    input.className = 'plr-link-label-input';
    input.maxLength = LINK_LABEL_MAX;
    input.placeholder = '标签（纯文本，≤' + LINK_LABEL_MAX + ' 字符）';
    input.value = link.label || '';
    el.appendChild(input);
    var actions = doc.createElement('div');
    actions.className = 'plr-link-actions';
    var saveBtn = doc.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'plr-link-ok';
    saveBtn.textContent = '保存';
    saveBtn.onclick = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      confirmEditorSave();
    };
    var delBtn = doc.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'plr-link-del';
    delBtn.textContent = '删除';
    delBtn.onclick = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      deleteSelectedLink();
    };
    var cancelBtn = doc.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'plr-link-cancel';
    cancelBtn.textContent = '取消';
    cancelBtn.onclick = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      setSelectedLink(null);
    };
    actions.appendChild(saveBtn);
    actions.appendChild(delBtn);
    if (link.paused) {
      /* 重试用尽后的未保存连线（paused）：提供逐条重试入口（调 saver.retryUnsaved） */
      var retryBtn = doc.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'plr-link-retry';
      retryBtn.textContent = '重试保存';
      retryBtn.onclick = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        retrySelectedLink();
      };
      actions.appendChild(retryBtn);
    }
    actions.appendChild(cancelBtn);
    el.appendChild(actions);
    if (popoverHost && typeof popoverHost.appendChild === 'function') popoverHost.appendChild(el);
    editorBar = { linkId: link.id, el: el, input: input, type: currentType, typeButtons: typeButtons, paused: !!link.paused };
    positionEditorBar(editorBar, visible);
  }
  function syncEditorBar(model) {
    if (selectedLinkId == null) { closeEditorBar(); return; }
    var state = getState();
    var links = Array.isArray(state.links) ? state.links : [];
    var link = null;
    for (var i = 0; i < links.length; i++) {
      if (links[i] && links[i].id === selectedLinkId) { link = links[i]; break; }
    }
    if (!link) {
      selectedLinkId = null;
      closeEditorBar();
      try { if (typeof d.onSelectLink === 'function') d.onSelectLink(null); } catch (_) {}
      return;
    }
    var visible = null;
    for (var j = 0; j < model.links.length; j++) {
      if (model.links[j].id === selectedLinkId) { visible = model.links[j]; break; }
    }
    if (!visible) { closeEditorBar(); return; }
    if (!editorBar || editorBar.linkId !== link.id || !!editorBar.paused !== !!link.paused) {
      createEditorBar(link, visible);
    } else {
      positionEditorBar(editorBar, visible);
      var active = getDoc() && getDoc().activeElement === editorBar.input;
      if (!active) {
        var linkType = LINK_TYPE_META[link.type] ? link.type : 'supports';
        editorBar.type = linkType;
        if (editorBar.input && editorBar.input.value !== (link.label || '')) editorBar.input.value = link.label || '';
        LINK_TYPES.forEach(function (t) {
          var b = editorBar.typeButtons && editorBar.typeButtons[t];
          if (!b || !b.classList) return;
          try { b.classList.toggle('selected', t === linkType); } catch (_) {}
        });
      }
    }
  }
  function currentSelectedLink() {
    if (selectedLinkId == null) return null;
    var state = getState();
    var links = Array.isArray(state.links) ? state.links : [];
    for (var i = 0; i < links.length; i++) {
      if (links[i] && links[i].id === selectedLinkId) return links[i];
    }
    return null;
  }
  function confirmEditorSave() {
    if (!editorBar) return;
    var bar = editorBar;
    var link = currentSelectedLink();
    if (!link) { setSelectedLink(null); return; }
    if (isBlocked()) { toast('安全状态：已停止写入', 'warn', 3200); return; }
    var state = getState();
    if (state && state.corrupt) { toast('关系文件已损坏，请先隔离并重置', 'warn', 3200); return; }
    var newType = LINK_TYPE_META[bar.type] ? bar.type : link.type;
    var newLabel = bar.input ? String(bar.input.value || '').trim() : (link.label || '');
    if (Array.from(newLabel).length > LINK_LABEL_MAX) {
      toast('标签最多 ' + LINK_LABEL_MAX + ' 字符', 'warn', 3200);
      return;
    }
    var patch = {};
    if (newType !== link.type) patch.type = newType;
    if (newLabel !== (link.label || '')) patch.label = newLabel;
    if (!Object.keys(patch).length) { scheduleRender(); return; }
    if (!saver || typeof saver.update !== 'function') return;
    Promise.resolve().then(function () {
      return saver.update(link.id, patch);
    }).then(function (res) {
      if (!isActive()) return;
      handleUpdateResult(res);
    }).catch(function (e) {
      if (!isActive()) return;
      toast('保存连线失败：' + ((e && e.message) || '未知错误'), 'warn', 3600);
      scheduleRender();
    });
  }
  function handleUpdateResult(res) {
    if (!res) return;
    if (res.ok) toast('连线已更新', 'ok', 2400);
    else if (res.status === 'rejected' || res.status === 'corrupt')
      toast('保存连线失败：' + (res.message || res.code || '未知错误'), 'warn', 3600);
    else if (res.status === 'conflict') toast('连线已在其他窗口被修改', 'warn', 3600);
    else if (res.status === 'blocked') toast('安全状态：已停止写入', 'warn', 3200);
    else if (res.status === 'unsaved') toast('连线保存失败，已标记为未保存', 'warn', 3600);
    scheduleRender();
  }
  function retrySelectedLink() {
    if (!saver || typeof saver.retryUnsaved !== 'function') return;
    if (isBlocked()) { toast('安全状态：已停止写入', 'warn', 3200); return; }
    Promise.resolve().then(function () {
      return saver.retryUnsaved();
    }).then(function (res) {
      if (!isActive()) return;
      var remaining = res && typeof res.remaining === 'number'
        ? res.remaining
        : (saver && typeof saver.getPendingCount === 'function' ? saver.getPendingCount() : 0);
      var list = res && Array.isArray(res.results) ? res.results : null;
      var failures = list ? list.filter(function (x) {
        return !(x && x.result && x.result.ok);
      }) : [];
      if (remaining > 0) {
        toast('仍有 ' + remaining + ' 条连线未保存', 'warn', 3200);
      } else if (list && list.length === 0) {
        /* 没有可重试的未保存项：不误报成功 */
      } else if (list && failures.length) {
        /* 冲突/拒绝导致操作被回滚时不能说「已保存」；冲突提示由 saver 自己的 toast 给出 */
        var hasConflict = failures.some(function (x) { return x.result && x.result.status === 'conflict'; });
        if (!hasConflict) {
          var failMsg = (failures[0].result && failures[0].result.message) || '连线保存失败';
          toast('重试保存失败：' + failMsg, 'warn', 3600);
        }
      } else {
        toast('未保存连线已保存', 'ok', 2400);
      }
      scheduleRender();
    }).catch(function (e) {
      if (!isActive()) return;
      toast('重试保存失败：' + ((e && e.message) || '未知错误'), 'warn', 3600);
      scheduleRender();
    });
  }
  function deleteSelectedLink() {
    if (!editorBar) return;
    var link = currentSelectedLink();
    if (!link) { setSelectedLink(null); return; }
    if (typeof d.confirmDelete === 'function') {
      try { if (!d.confirmDelete(link)) return; } catch (_) { return; }
    }
    if (isBlocked()) { toast('安全状态：已停止写入', 'warn', 3200); return; }
    var state = getState();
    if (state && state.corrupt) { toast('关系文件已损坏，请先隔离并重置', 'warn', 3200); return; }
    if (!saver || typeof saver.remove !== 'function') return;
    Promise.resolve().then(function () {
      return saver.remove(link.id);
    }).then(function (res) {
      if (!isActive()) return;
      handleDeleteResult(res, link);
    }).catch(function (e) {
      if (!isActive()) return;
      toast('删除连线失败：' + ((e && e.message) || '未知错误'), 'warn', 3600);
      scheduleRender();
    });
  }
  function handleDeleteResult(res, link) {
    if (!res) return;
    if (res.ok) {
      selectedLinkId = null;
      closeEditorBar();
      try { if (typeof d.onSelectLink === 'function') d.onSelectLink(null); } catch (_) {}
      toast('连线已删除', 'ok', 2400);
      if (saver && typeof saver.canUndoDelete === 'function' && saver.canUndoDelete()) {
        showUndoBar(link);
      }
    } else if (res.status === 'rejected' || res.status === 'corrupt') {
      toast('删除连线失败：' + (res.message || res.code || '未知错误'), 'warn', 3600);
    } else if (res.status === 'conflict') {
      toast('连线已在其他窗口被修改', 'warn', 3600);
    } else if (res.status === 'blocked') {
      toast('安全状态：已停止写入', 'warn', 3200);
    } else if (res.status === 'unsaved') {
      toast('删除保存失败，已标记为未保存', 'warn', 3600);
    }
    scheduleRender();
  }
  function closeUndoBar() {
    if (undoTimer != null) {
      try { clearTimeout(undoTimer); } catch (_) {}
      undoTimer = null;
    }
    if (undoBar) {
      var el = undoBar;
      undoBar = null;
      try { if (el && typeof el.remove === 'function') el.remove(); } catch (_) {}
    }
  }
  function closeUnsavedDeleteBar() {
    if (!unsavedDeleteBar) return;
    var el = unsavedDeleteBar.el;
    unsavedDeleteBar = null;
    try { if (el && typeof el.remove === 'function') el.remove(); } catch (_) {}
  }
  /* 删除重试用尽后 state.links 已乐观移除该连线：在界面上显式标出「删除未保存」并提供重试入口 */
  function syncUnsavedDeleteBar(state) {
    var pending = state && Array.isArray(state.pendingDeletes) ? state.pendingDeletes : [];
    if (!pending.length) { closeUnsavedDeleteBar(); return; }
    var doc = getDoc();
    if (!doc || !popoverHost || typeof popoverHost.appendChild !== 'function') return;
    if (!unsavedDeleteBar) {
      var el = doc.createElement('div');
      el.className = 'plr-link-unsaved-bar';
      var text = doc.createElement('span');
      text.className = 'plr-link-unsaved-text';
      var btn = doc.createElement('button');
      btn.type = 'button';
      btn.className = 'plr-link-retry';
      btn.textContent = '重试保存';
      btn.onclick = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        retrySelectedLink();
      };
      el.appendChild(text);
      el.appendChild(btn);
      popoverHost.appendChild(el);
      unsavedDeleteBar = { el: el, text: text };
    }
    var bar = unsavedDeleteBar;
    if (bar.text) bar.text.textContent = '有 ' + pending.length + ' 条连线删除未保存';
    if (bar.el && bar.el.setAttribute) bar.el.setAttribute('data-count', String(pending.length));
  }
  function closeQueueBar() {
    if (!queueBar) return;
    var el = queueBar.el;
    queueBar = null;
    queueBarSig = '';
    try { if (el && typeof el.remove === 'function') el.remove(); } catch (_) {}
  }
  function describeConflictEntry(c) {
    var parts = [];
    parts.push('连线 ' + String(c.ref || ''));
    if (c.before && c.current) {
      parts.push('服务端 ' + String(c.before.type || '') + '/' + String(c.before.label || '') +
        ' → ' + String(c.current.type || '') + '/' + String(c.current.label || ''));
    }
    if (c.request) {
      var want = [];
      if (c.request.type !== undefined) want.push('类型→' + String(c.request.type));
      if (c.request.label !== undefined) want.push('标签→' + String(c.request.label || ''));
      if (want.length) parts.push('我的：' + want.join(' '));
    }
    parts.push('已被其他窗口修改');
    return parts.join(' ');
  }
  /* 冲突清单（用服务端的 / 用我的）与暂停清单（重试保存）：合并成一个可点的提示条 */
  function syncQueueBar(state) {
    var conflicts = state && Array.isArray(state.conflicts) ? state.conflicts : [];
    var paused = state && Array.isArray(state.paused) ? state.paused : [];
    if (!conflicts.length && !paused.length) { closeQueueBar(); return; }
    var doc = getDoc();
    if (!doc || !popoverHost || typeof popoverHost.appendChild !== 'function') return;
    var sig = JSON.stringify([
      conflicts.map(function (c) { return [c.id, c.kind, c.ref, c.request, c.before, c.current]; }),
      paused.map(function (p) { return [p.id, p.kind, p.ref, p.attempts]; }),
    ]);
    if (queueBar && queueBarSig === sig) return;
    closeQueueBar();
    var el = doc.createElement('div');
    el.className = 'plr-link-queue-bar';
    if (el.setAttribute) el.setAttribute('data-count', String(conflicts.length + paused.length));
    conflicts.forEach(function (c) {
      var row = doc.createElement('div');
      row.className = 'plr-link-conflict-item';
      if (row.setAttribute) row.setAttribute('data-op-id', String(c.id));
      var txt = doc.createElement('span');
      txt.className = 'plr-link-queue-text';
      txt.textContent = describeConflictEntry(c);
      row.appendChild(txt);
      var serverBtn = doc.createElement('button');
      serverBtn.type = 'button';
      serverBtn.className = 'plr-link-conflict-server';
      serverBtn.textContent = '用服务端的';
      serverBtn.onclick = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        if (!saver || typeof saver.resolveConflict !== 'function') return;
        Promise.resolve().then(function () {
          return saver.resolveConflict(c.id, 'server');
        }).then(function (res) {
          if (!isActive()) return;
          if (res && res.ok) toast('已采用服务端的连线', 'ok', 2400);
          else if (res && res.status === 'rejected') toast('冲突已不存在', 'warn', 2400);
          scheduleRender();
        }).catch(function () { scheduleRender(); });
      };
      var mineBtn = doc.createElement('button');
      mineBtn.type = 'button';
      mineBtn.className = 'plr-link-conflict-mine';
      mineBtn.textContent = '用我的';
      mineBtn.onclick = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        if (!saver || typeof saver.resolveConflict !== 'function') return;
        Promise.resolve().then(function () {
          return saver.resolveConflict(c.id, 'mine');
        }).then(function (res) {
          if (!isActive()) return;
          if (res && res.ok) toast('已采用本地修改', 'ok', 2400);
          else if (res && res.status === 'rejected') toast('连线保存失败：' + (res.message || res.code || '未知错误'), 'warn', 3200);
          scheduleRender();
        }).catch(function () { scheduleRender(); });
      };
      row.appendChild(serverBtn);
      row.appendChild(mineBtn);
      el.appendChild(row);
    });
    if (paused.length) {
      var prow = doc.createElement('div');
      prow.className = 'plr-link-paused-item';
      var ptxt = doc.createElement('span');
      ptxt.className = 'plr-link-queue-text';
      ptxt.textContent = '有 ' + paused.length + ' 条连线保存已暂停';
      prow.appendChild(ptxt);
      var retryBtn = doc.createElement('button');
      retryBtn.type = 'button';
      retryBtn.className = 'plr-link-retry';
      retryBtn.textContent = '重试保存';
      retryBtn.onclick = function (ev) {
        if (ev && ev.preventDefault) ev.preventDefault();
        retrySelectedLink();
      };
      prow.appendChild(retryBtn);
      el.appendChild(prow);
    }
    popoverHost.appendChild(el);
    queueBar = { el: el };
    queueBarSig = sig;
  }
  function showUndoBar(link) {
    closeUndoBar();
    var doc = getDoc();
    if (!doc) return;
    var el = doc.createElement('div');
    el.className = 'plr-link-undo';
    var text = doc.createElement('span');
    text.textContent = '已删除连线';
    var btn = doc.createElement('button');
    btn.type = 'button';
    btn.className = 'plr-link-undo-btn';
    btn.textContent = '撤销';
    btn.onclick = function (ev) {
      if (ev && ev.preventDefault) ev.preventDefault();
      handleUndoClick();
    };
    el.appendChild(text);
    el.appendChild(btn);
    if (popoverHost && typeof popoverHost.appendChild === 'function') popoverHost.appendChild(el);
    undoBar = el;
    undoTimer = setTimeout(function () { undoTimer = null; closeUndoBar(); }, 5000);
    void link;
  }
  function handleUndoClick() {
    closeUndoBar();
    if (!saver || typeof saver.undoDelete !== 'function') return;
    Promise.resolve().then(function () {
      return saver.undoDelete();
    }).then(function (res) {
      if (!isActive()) return;
      if (res && res.ok) toast('已撤销删除', 'ok', 2400);
      else if (res && res.status === 'expired') toast('撤销窗口已过期', 'warn', 2800);
      else if (res && res.status === 'duplicate') toast('已存在相同的关系连线', 'warn', 2800);
      else if (res && res.status === 'blocked') toast('安全状态：已停止写入', 'warn', 3200);
      else toast('撤销删除失败：' + ((res && (res.message || res.code)) || '未知错误'), 'warn', 3600);
      scheduleRender();
    }).catch(function (e) {
      if (!isActive()) return;
      toast('撤销删除失败：' + ((e && e.message) || '未知错误'), 'warn', 3600);
      scheduleRender();
    });
  }
  function setSelectedLink(linkId) {
    var next = linkId == null ? null : String(linkId);
    selectedLinkId = next;
    try { if (typeof d.onSelectLink === 'function') d.onSelectLink(selectedLinkId); } catch (_) {}
    if (selectedLinkId == null) closeEditorBar();
    scheduleRender();
  }

  /* ---------- 连线拖出 ---------- */
  function removeDragListeners() {
    if (!closeDragListeners) return;
    var pair = closeDragListeners;
    closeDragListeners = null;
    var win = pair.win;
    if (win && typeof win.removeEventListener === 'function') {
      try {
        win.removeEventListener('pointermove', pair.onMove);
        win.removeEventListener('pointerup', pair.onUp);
        win.removeEventListener('pointercancel', pair.onCancel);
      } catch (_) {}
    }
  }
  function releaseCapture(port, pointerId) {
    if (!port || pointerId == null) return;
    if (typeof port.releasePointerCapture === 'function') {
      try { port.releasePointerCapture(pointerId); } catch (_) {}
    }
  }
  function cancelDrag() {
    if (!drag) return;
    var cur = drag;
    drag = null;
    removeDragListeners();
    releaseCapture(cur.port, cur.pointerId);
    scheduleRender();
  }
  function onDragMove(ev) {
    if (!drag || destroyed) return;
    var pt = eventPoint(ev);
    drag.x2 = pt.x;
    drag.y2 = pt.y;
    drag.moved = true;
    scheduleRender();
  }
  function onDragUp(ev) {
    if (!drag || destroyed) return;
    var cur = drag;
    var pt = eventPoint(ev);
    drag = null;
    removeDragListeners();
    releaseCapture(cur.port, cur.pointerId);
    if (!isActive()) return;
    var info = expandedAndRects();
    var stickies = info.stickies;
    var toId = pt.inside ? hitTestSticky({ x: pt.x, y: pt.y }, stickies, info.view, FALLBACK_CELL) : null;
    var verdict = validateDropTarget({
      fromId: cur.fromId, toId: toId, notes: info.notes, stickies: stickies,
    });
    if (verdict.ok) {
      openChooser(cur.fromId, toId, pt.clientX, pt.clientY);
      scheduleRender();
      return;
    }
    if (verdict.code === 'self') toast('不能连到同一条笔记自己', 'warn', 2800);
    else if (verdict.code === 'missing') toast('对端笔记已删除，无法连线', 'warn', 3000);
    else if (verdict.code === 'closed') toast('对端笔记已收起，请先展开再连线', 'warn', 3000);
    else toast('请松开在另一张展开的便利贴上', 'warn', 2800);
    scheduleRender();
  }
  function onDragCancel() {
    cancelDrag();
  }
  function onPortPointerDown(e, noteId, port) {
    if (destroyed) return;
    if (e && e.button != null && e.button !== 0) return;
    var state = getState();
    if (state && state.corrupt) {
      toast('关系文件已损坏：连线入口已禁用，请先隔离并重置', 'warn', 3200);
      return;
    }
    if (isBlocked()) {
      toast('安全状态：已停止写入', 'warn', 3200);
      return;
    }
    if (e) {
      if (typeof e.preventDefault === 'function') e.preventDefault();
      if (typeof e.stopPropagation === 'function') e.stopPropagation();
    }
    if (drag) cancelDrag();
    var pid = e && e.pointerId != null ? e.pointerId : null;
    drag = { fromId: noteId, pointerId: pid, port: port || null, x2: null, y2: null, moved: false };
    if (port && pid != null && typeof port.setPointerCapture === 'function') {
      try { port.setPointerCapture(pid); } catch (_) {}
    }
    var win = getWin();
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('pointermove', onDragMove);
      win.addEventListener('pointerup', onDragUp);
      win.addEventListener('pointercancel', onDragCancel);
      closeDragListeners = { win: win, onMove: onDragMove, onUp: onDragUp, onCancel: onDragCancel };
    }
  }

  /* ---------- 隐藏关系徽标 ---------- */
  function openHiddenCounterparts(noteId) {
    if (!noteId || destroyed) return;
    var state = getState();
    var info = expandedAndRects();
    var badges = hiddenLinkBadges(Array.isArray(state.links) ? state.links : [], info.expanded);
    var entry = badges[noteId];
    if (!entry || !entry.items.length) { scheduleRender(); return; }
    var missing = 0;
    entry.items.forEach(function (item) {
      var otherId = item.otherId;
      if (info.noteIds.has(otherId)) {
        if (typeof d.openNote === 'function') {
          try { d.openNote(otherId); } catch (_) {}
        }
      } else {
        missing++;
      }
    });
    if (missing > 0) toast('对端笔记已删除，不展开', 'warn', 3200);
    scheduleRender();
  }

  /* ---------- 渲染 ---------- */
  /* 连线较多时复用 SVG 节点，只更新变化了的属性（T-72：300 条连线 ≤8ms/帧）。
     小规模仍走整段 innerHTML（保持既有 DOM 桩断言与最小实现）。 */
  var SVG_POOL_MIN = 64;
  var svgPoolActive = false;
  var svgDefsEl = null;
  var edgePool = new Map();
  var previewEl = null;
  var previewD = null;
  var labelPool = new Map();

  function detachNode(el) {
    if (!el) return;
    try {
      if (typeof el.remove === 'function') { el.remove(); return; }
      if (el.parentNode && typeof el.parentNode.removeChild === 'function') el.parentNode.removeChild(el);
    } catch (_) {}
  }
  function createSvgNode(tag) {
    var doc = getDoc();
    if (!doc) return null;
    var el = null;
    try {
      if (typeof doc.createElementNS === 'function') el = doc.createElementNS('http://www.w3.org/2000/svg', tag);
    } catch (_) {}
    if (!el && typeof doc.createElement === 'function') el = doc.createElement(tag);
    return el;
  }
  function setSvgAttrs(el, attrs) {
    if (!el || !el.setAttribute) return;
    for (var k in attrs) {
      if (!Object.prototype.hasOwnProperty.call(attrs, k)) continue;
      try { el.setAttribute(k, attrs[k]); } catch (_) {}
    }
  }
  function resetSvgPool() {
    svgPoolActive = false;
    svgDefsEl = null;
    edgePool.clear();
    previewEl = null;
    previewD = null;
  }
  function ensureSvgBase() {
    if (!svgEl) return false;
    if (svgDefsEl && svgDefsEl.parentNode === svgEl) return true;
    resetSvgPool();
    try { svgEl.innerHTML = ''; } catch (_) {}
    var defs = createSvgNode('defs');
    if (!defs) return false;
    LINK_TYPES.forEach(function (t) {
      var col = (LINK_TYPE_META[t] && LINK_TYPE_META[t].color) || '#9AA3B2';
      var marker = createSvgNode('marker');
      if (!marker) return;
      setSvgAttrs(marker, {
        id: 'plr-link-arrow-' + t, markerWidth: '8', markerHeight: '8',
        refX: '6', refY: '3', orient: 'auto',
      });
      var tip = createSvgNode('path');
      if (tip) setSvgAttrs(tip, { d: 'M0,0 L6,3 L0,6 Z', fill: col });
      try { if (tip) marker.appendChild(tip); defs.appendChild(marker); } catch (_) {}
    });
    try { svgEl.appendChild(defs); } catch (_) { return false; }
    svgDefsEl = defs;
    svgPoolActive = true;
    return true;
  }
  function renderSvgMarkup(model, info) {
    var defs = [];
    LINK_TYPES.forEach(function (t) {
      var col = (LINK_TYPE_META[t] && LINK_TYPE_META[t].color) || '#9AA3B2';
      defs.push('<marker id="plr-link-arrow-' + t + '" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">' +
        '<path d="M0,0 L6,3 L0,6 Z" fill="' + col + '"/></marker>');
    });
    var parts = [];
    model.links.forEach(function (l) {
      var meta = LINK_TYPE_META[l.type] || LINK_TYPE_META.cites;
      var markerType = LINK_TYPE_META[l.type] ? l.type : 'cites';
      var idAttr = escHtml(l.id);
      var cls = 'plr-link-edge' + (l.selected ? ' selected' : '') +
        (l.pending ? ' pending' : '') + (l.unsaved ? ' unsaved' : '') + (l.deleted ? ' deleted' : '');
      parts.push('<path class="' + cls + '" data-link-id="' + idAttr + '" d="' + l.d + '" fill="none" stroke="' +
        meta.color + '" stroke-width="' + (l.selected ? 2.6 : 1.8) + '" marker-end="url(#plr-link-arrow-' + markerType + ')"/>');
      parts.push('<path class="plr-link-hit" data-link-id="' + idAttr + '" d="' + l.d +
        '" fill="none" stroke="transparent" stroke-width="14" pointer-events="stroke"/>');
    });
    if (drag) {
      var srcRect = info.rectsById[drag.fromId];
      if (srcRect && typeof drag.x2 === 'number' && typeof drag.y2 === 'number') {
        var pointerRect = { left: drag.x2, top: drag.y2, right: drag.x2, bottom: drag.y2, width: 0, height: 0 };
        var dPrev = linkPathD(srcRect, pointerRect);
        parts.push('<path class="plr-link-preview" d="' + dPrev +
          '" fill="none" stroke="#F6C6DC" stroke-width="1.6" stroke-dasharray="5 4"/>');
      }
    }
    try {
      svgEl.innerHTML = '<defs>' + defs.join('') + '</defs>' + parts.join('');
    } catch (_) {}
  }
  function renderSvgIncremental(model, info) {
    if (!ensureSvgBase()) return;
    var links = model.links;
    var seen = Object.create(null);
    for (var i = 0; i < links.length; i++) {
      var l = links[i];
      seen[l.id] = true;
      var meta = LINK_TYPE_META[l.type] || LINK_TYPE_META.cites;
      var markerType = LINK_TYPE_META[l.type] ? l.type : 'cites';
      var cls = 'plr-link-edge' + (l.selected ? ' selected' : '') +
        (l.pending ? ' pending' : '') + (l.unsaved ? ' unsaved' : '') + (l.deleted ? ' deleted' : '');
      var strokeW = l.selected ? '2.6' : '1.8';
      var markerEnd = 'url(#plr-link-arrow-' + markerType + ')';
      var entry = edgePool.get(l.id);
      if (!entry) {
        var edge = createSvgNode('path');
        var hit = createSvgNode('path');
        if (!edge || !hit) continue;
        setSvgAttrs(edge, {
          class: cls, 'data-link-id': String(l.id), d: l.d, fill: 'none',
          stroke: meta.color, 'stroke-width': strokeW, 'marker-end': markerEnd,
        });
        setSvgAttrs(hit, {
          class: 'plr-link-hit', 'data-link-id': String(l.id), d: l.d,
          fill: 'none', stroke: 'transparent', 'stroke-width': '14', 'pointer-events': 'stroke',
        });
        try { svgEl.appendChild(edge); svgEl.appendChild(hit); } catch (_) {}
        entry = {
          edge: edge, hit: hit, d: l.d, cls: cls,
          stroke: meta.color, width: strokeW, marker: markerEnd,
        };
        edgePool.set(l.id, entry);
      } else {
        if (entry.d !== l.d) {
          setSvgAttrs(entry.edge, { d: l.d });
          setSvgAttrs(entry.hit, { d: l.d });
          entry.d = l.d;
        }
        if (entry.cls !== cls) { setSvgAttrs(entry.edge, { class: cls }); entry.cls = cls; }
        if (entry.stroke !== meta.color) { setSvgAttrs(entry.edge, { stroke: meta.color }); entry.stroke = meta.color; }
        if (entry.width !== strokeW) { setSvgAttrs(entry.edge, { 'stroke-width': strokeW }); entry.width = strokeW; }
        if (entry.marker !== markerEnd) { setSvgAttrs(entry.edge, { 'marker-end': markerEnd }); entry.marker = markerEnd; }
        if (entry.edge.parentNode !== svgEl || entry.hit.parentNode !== svgEl) {
          try { svgEl.appendChild(entry.edge); svgEl.appendChild(entry.hit); } catch (_) {}
        }
      }
    }
    edgePool.forEach(function (entry, id) {
      if (seen[id]) return;
      detachNode(entry.edge);
      detachNode(entry.hit);
      edgePool.delete(id);
    });
    var wantPreviewD = null;
    if (drag) {
      var srcRect = info.rectsById[drag.fromId];
      if (srcRect && typeof drag.x2 === 'number' && typeof drag.y2 === 'number') {
        var pointerRect = { left: drag.x2, top: drag.y2, right: drag.x2, bottom: drag.y2, width: 0, height: 0 };
        wantPreviewD = linkPathD(srcRect, pointerRect);
      }
    }
    if (wantPreviewD != null) {
      if (!previewEl) {
        previewEl = createSvgNode('path');
        if (previewEl) {
          setSvgAttrs(previewEl, {
            class: 'plr-link-preview', fill: 'none', stroke: '#F6C6DC',
            'stroke-width': '1.6', 'stroke-dasharray': '5 4', d: wantPreviewD,
          });
          previewD = wantPreviewD;
          try { svgEl.appendChild(previewEl); } catch (_) {}
        }
      } else {
        if (previewD !== wantPreviewD) {
          setSvgAttrs(previewEl, { d: wantPreviewD });
          previewD = wantPreviewD;
        }
        if (previewEl.parentNode !== svgEl) {
          try { svgEl.appendChild(previewEl); } catch (_) {}
        }
      }
    } else if (previewEl) {
      detachNode(previewEl);
      previewEl = null;
      previewD = null;
    }
  }
  function renderLabels(model) {
    var labels = ensureLabelsEl();
    if (!labels) return;
    if (degraded) {
      labelPool.forEach(function (entry) { detachNode(entry.wrap); });
      return;
    }
    var doc = getDoc();
    if (!doc) return;
    var links = model.links;
    var seen = Object.create(null);
    for (var i = 0; i < links.length; i++) {
      var l = links[i];
      if (!l.label && !l.unsaved) continue;
      seen[l.id] = true;
      var meta = LINK_TYPE_META[l.type] || LINK_TYPE_META.cites;
      var wantText = l.label == null ? '' : String(l.label);
      var wantUnsaved = !!l.unsaved;
      var wantTag = l.deleted ? '未保存（删除）' : '未保存';
      var entry = labelPool.get(l.id);
      if (!entry) {
        var wrap = doc.createElement('div');
        wrap.className = 'plr-link-label' + (wantUnsaved ? ' unsaved' : '');
        if (wrap.setAttribute) wrap.setAttribute('data-link-id', String(l.id));
        var span = createLabelElement(doc, wantText);
        if (span) wrap.appendChild(span);
        var tag = null;
        if (wantUnsaved) {
          tag = createLabelElement(doc, wantTag);
          if (tag) {
            tag.className = 'plr-link-unsaved';
            wrap.appendChild(tag);
          }
        }
        entry = {
          wrap: wrap, span: span, tag: tag, text: wantText,
          tagText: wantUnsaved ? wantTag : '', unsaved: wantUnsaved,
          left: null, top: null, color: null,
        };
        labelPool.set(l.id, entry);
        try { labels.appendChild(wrap); } catch (_) {}
      } else {
        if (entry.span && entry.text !== wantText) {
          entry.span.textContent = wantText;
          entry.text = wantText;
        }
        if (entry.unsaved !== wantUnsaved) {
          entry.wrap.className = 'plr-link-label' + (wantUnsaved ? ' unsaved' : '');
          entry.unsaved = wantUnsaved;
        }
        if (!wantUnsaved && entry.tag) {
          detachNode(entry.tag);
          entry.tag = null;
          entry.tagText = '';
        }
        if (wantUnsaved) {
          if (!entry.tag) {
            entry.tag = createLabelElement(doc, wantTag);
            if (entry.tag) {
              entry.tag.className = 'plr-link-unsaved';
              try { entry.wrap.appendChild(entry.tag); } catch (_) {}
            }
            entry.tagText = wantTag;
          } else if (entry.tagText !== wantTag) {
            entry.tag.textContent = wantTag;
            entry.tagText = wantTag;
          }
        }
        if (entry.wrap.parentNode !== labels) {
          try { labels.appendChild(entry.wrap); } catch (_) {}
        }
      }
      var mx = l.mid.x, my = l.mid.y;
      if (entry.left !== mx || entry.top !== my) {
        if (entry.wrap.style) {
          entry.wrap.style.left = mx + 'px';
          entry.wrap.style.top = my + 'px';
        }
        entry.left = mx;
        entry.top = my;
      }
      if (entry.color !== meta.color) {
        if (entry.wrap.style) entry.wrap.style.borderColor = meta.color;
        entry.color = meta.color;
      }
    }
    labelPool.forEach(function (entry, id) {
      if (seen[id]) return;
      detachNode(entry.wrap);
      labelPool.delete(id);
    });
  }
  function ensureLabelsEl() {
    if (labelsEl) return labelsEl;
    var doc = getDoc();
    if (!doc || !canvasEl) return null;
    labelsEl = doc.createElement('div');
    labelsEl.className = 'plr-link-labels';
    try { if (typeof canvasEl.appendChild === 'function') canvasEl.appendChild(labelsEl); } catch (_) {}
    return labelsEl;
  }
  var linkRouteCache = [];
  function applyRoutedLinkPaths(baseLinks, info) {
    if (!Array.isArray(baseLinks) || !baseLinks.length) return baseLinks;
    /* 外部统一布线钩子（paper-library 传入，保证三类线在同一规划池内互不交叉）；测试直接 createLinksUI 时无钩子走原逻辑 */
    if (typeof d.routeLinks === 'function') {
      try {
        var ext = d.routeLinks(baseLinks, info);
        if (Array.isArray(ext) && ext.length === baseLinks.length) return ext;
      } catch (_) {}
      return baseLinks;
    }
    try {
      var keyParts = [];
      for (var i = 0; i < baseLinks.length; i++) {
        var bl = baseLinks[i];
        var rf = info.rectsById[bl.from], rt = info.rectsById[bl.to];
        if (!rf || !rt) continue;
        keyParts.push((baseLinks.length <= 8 ? 'A' : 'L') + bl.id + ':' + Math.round(rf.left) + ',' + Math.round(rf.top) + ',' + Math.round(rf.right) + ',' + Math.round(rf.bottom) +
          '>' + Math.round(rt.left) + ',' + Math.round(rt.top) + ',' + Math.round(rt.right) + ',' + Math.round(rt.bottom));
      }
      var key = keyParts.join(';');
      for (var c = 0; c < linkRouteCache.length; c++) {
        if (linkRouteCache[c].key === key) {
          var cached = linkRouteCache[c].items;
          var outCached = baseLinks.map(function (l, idx) {
            var cl = cached[idx];
            return cl && cl.d ? Object.assign({}, l, { d: cl.d, mid: cl.mid || l.mid, __pts: cl.points }) : l;
          });
          return finalizeLabelPositions(outCached, info);
        }
      }
      var items = baseLinks.map(function (l) {
        return { id: l.id, fromId: l.from, toId: l.to, fromRect: info.rectsById[l.from], toRect: info.rectsById[l.to] };
      });
      var computed = routeLinkBatch(items, info.rectsById, { radius: 10, avoidCards: baseLinks.length <= 8 });
      linkRouteCache.push({ key: key, items: computed });
      if (linkRouteCache.length > 4) linkRouteCache.shift();
      var outNew = baseLinks.map(function (l, idx) {
        var cl = computed[idx];
        return cl && cl.d ? Object.assign({}, l, { d: cl.d, mid: cl.mid || l.mid, __pts: cl.points }) : l;
      });
      return finalizeLabelPositions(outNew, info);
    } catch (_) {
      return baseLinks;
    }
  }
  function finalizeLabelPositions(list, info) {
    if (!Array.isArray(list)) return list;
    var allCards = [];
    if (info && info.rectsById) Object.keys(info.rectsById).forEach(function (k) { allCards.push(info.rectsById[k]); });
    var placedLabels = [];
    return list.map(function (l) {
      if (!l || !l.__pts) return l;
      var txt = l.label || '';
      var hw = Math.min(88, Math.max(20, txt.length * 5.5 + 10));
      var pos = placeLinkLabel(l.__pts, l.mid, hw, 11, allCards.concat(placedLabels));
      placedLabels.push({ left: pos.x - hw - 6, top: pos.y - 15, right: pos.x + hw + 6, bottom: pos.y + 15 });
      var anchor = nearestPolylinePoint(pos.x, pos.y, l.__pts);
      var farAway = Math.hypot(pos.x - anchor.x, pos.y - anchor.y) > 38;
      var copy = Object.assign({}, l, { mid: pos, __leader: farAway ? { x1: anchor.x, y1: anchor.y, x2: pos.x, y2: pos.y, color: (LINK_TYPE_META[l.type] || LINK_TYPE_META.cites).color } : null });
      delete copy.__pts;
      return copy;
    });
  }
  var leaderGroupEl = null;
  function syncLabelLeaders(model) {
    try {
      if (!svgEl) return;
      var leaders = [];
      if (!degraded && model && Array.isArray(model.links)) {
        model.links.forEach(function (l) {
          if (l && l.__leader && l.id != null) {
            var lg = l.__leader;
            leaders.push('<path class="plr-link-leader" data-link-id="' + escHtml(String(l.id)) + '" d="M ' + Number(lg.x1.toFixed(1)) + ' ' + Number(lg.y1.toFixed(1)) + ' L ' + Number(lg.x2.toFixed(1)) + ' ' + Number(lg.y2.toFixed(1)) + '" fill="none" stroke="' + lg.color + '" stroke-width="1.2" stroke-dasharray="3 3" stroke-opacity="0.85" pointer-events="none"/>');
          }
        });
      }
      if (!leaders.length) {
        if (leaderGroupEl && leaderGroupEl.parentNode === svgEl && leaderGroupEl.remove) leaderGroupEl.remove();
        leaderGroupEl = null;
        return;
      }
      if (!leaderGroupEl || leaderGroupEl.parentNode !== svgEl) {
        leaderGroupEl = createSvgNode('g');
        if (!leaderGroupEl) return;
        try { leaderGroupEl.setAttribute('class', 'plr-link-leaders'); } catch (_) {}
        try { svgEl.appendChild(leaderGroupEl); } catch (_) {}
      }
      if (leaderGroupEl.innerHTML !== leaders.join('')) leaderGroupEl.innerHTML = leaders.join('');
    } catch (_) {}
  }
  function render() {
    if (destroyed) return;
    if (typeof d.isActive === 'function' && !isActive()) return;
    var state = getState();
    var info = expandedAndRects();
    var links = Array.isArray(state.links) ? state.links.slice() : [];
    if (Array.isArray(state.pendingDeletes)) {
      state.pendingDeletes.forEach(function (dl) {
        if (dl && dl.id != null) links.push(Object.assign({}, dl, { pending: true, unsaved: true, deleted: true }));
      });
    }
    var model = buildLinkRenderModel({
      links: links,
      rectsById: info.rectsById,
      expandedIds: info.expanded,
      selectedId: selectedLinkId,
    });
    /* 渲染层走线美化：避开其它便利贴、彼此软线分流与圆角正交折线；不改纯模型 buildLinkRenderModel 输出契约 */
    model = Object.assign({}, model, { links: applyRoutedLinkPaths(model.links, info) });
    var corrupt = !!state.corrupt;
    var blocked = isBlocked();

    /* 徽标 & 端口禁用（值未变时不写 DOM） */
    cards.forEach(function (card, noteId) {
      if (!info.expanded.has(noteId)) { cards.delete(noteId); return; }
      if (!card || typeof card.querySelector !== 'function') return;
      var badge = card.querySelector('.plr-link-badge');
      if (badge) {
        var entry = model.badges[noteId];
        var count = entry ? entry.count : 0;
        var wantHidden = count === 0;
        var countText = count > 0 ? String(count) : '';
        var countStr = String(count);
        var wantTitle = count > 0 ? ('隐藏关系 ' + count + ' 条，点击展开对端') : '隐藏关系';
        if (badge.hidden !== wantHidden) badge.hidden = wantHidden;
        if (badge.textContent !== countText) badge.textContent = countText;
        try {
          if (typeof badge.setAttribute === 'function') {
            if (typeof badge.getAttribute !== 'function' || badge.getAttribute('data-count') !== countStr)
              badge.setAttribute('data-count', countStr);
            if (typeof badge.getAttribute !== 'function' || badge.getAttribute('title') !== wantTitle)
              badge.setAttribute('title', wantTitle);
          }
        } catch (_) {}
        if (badge.dataset && badge.dataset.count !== countStr) badge.dataset.count = countStr;
      }
      var port = card.querySelector('.plr-link-port');
      if (port) {
        var disabled = corrupt || blocked;
        if (port.disabled !== disabled) port.disabled = disabled;
        try {
          if (port.classList) {
            var hasCls = typeof port.classList.contains === 'function'
              ? port.classList.contains('disabled') : false;
            if (hasCls !== disabled) port.classList.toggle('disabled', disabled);
          }
        } catch (_) {}
      }
    });

    /* SVG 连线 */
    if (svgEl) {
      if (model.links.length > SVG_POOL_MIN) {
        renderSvgIncremental(model, info);
      } else {
        if (svgPoolActive || svgDefsEl || edgePool.size) resetSvgPool();
        renderSvgMarkup(model, info);
      }
    }

    /* 标签（HTML 纯文本，不进 SVG innerHTML；降级时不画） */
    renderLabels(model);
    syncLabelLeaders(model);

    syncUnsavedDeleteBar(state);
    syncQueueBar(state);
    syncEditorBar(model);
  }
  function scheduleRender() {
    if (destroyed) return;
    if (renderRaf != null) return;
    renderRafTimeout = usesTimeoutRaf();
    renderRaf = reqAnim(function () {
      renderRaf = null;
      if (destroyed) return;
      if (typeof d.isActive === 'function' && !isActive()) return;
      render();
    });
  }

  /* ---------- 性能降级 ---------- */
  function beginDrag() {
    if (destroyed || capturing) return;
    capturing = true;
    monitor.reset();
    dragLastTs = null;
    var tick = function (ts) {
      if (!capturing || destroyed) { dragRafId = null; return; }
      var t = (typeof ts === 'number' && Number.isFinite(ts)) ? ts : nowMs();
      if (dragLastTs != null) {
        var dt = t - dragLastTs;
        if (monitor.push(dt) && !degraded) {
          degraded = true;
          try { if (typeof d.onDegradedChange === 'function') d.onDegradedChange(true); } catch (_) {}
          toast('便利贴较多，已简化显示', 'warn', 3000);
          render();
        }
      }
      dragLastTs = t;
      if (capturing && !destroyed) {
        dragRafTimeout = usesTimeoutRaf();
        dragRafId = reqAnim(tick);
      }
    };
    dragRafTimeout = usesTimeoutRaf();
    dragRafId = reqAnim(tick);
  }
  function endDrag() {
    if (!capturing) {
      if (degraded) {
        degraded = false;
        monitor.reset();
        try { if (typeof d.onDegradedChange === 'function') d.onDegradedChange(false); } catch (_) {}
        if (!destroyed) render();
      }
      return;
    }
    capturing = false;
    if (dragRafId != null) {
      cancelAnim(dragRafId, dragRafTimeout);
      dragRafId = null;
    }
    dragLastTs = null;
    monitor.reset();
    if (degraded) {
      degraded = false;
      try { if (typeof d.onDegradedChange === 'function') d.onDegradedChange(false); } catch (_) {}
      if (!destroyed) render();
    }
  }

  /* ---------- 装饰便利贴 ---------- */
  function decorateSticky(card, noteId) {
    if (!card || destroyed) return;
    cards.set(noteId, card);
    var doc = getDoc();
    var port = typeof card.querySelector === 'function' ? card.querySelector('.plr-link-port') : null;
    if (!port && doc) {
      port = doc.createElement('button');
      port.type = 'button';
      port.className = 'plr-link-port';
      port.setAttribute && port.setAttribute('data-link-port', '');
      try { card.appendChild(port); } catch (_) {}
    }
    if (port) {
      port.type = 'button';
      if (typeof port.setAttribute === 'function') {
        port.setAttribute('title', '从此处拖到另一张便利贴建立连线');
        if (!port.getAttribute || !port.getAttribute('data-link-port')) port.setAttribute('data-link-port', '');
      }
      port.onpointerdown = function (e) { onPortPointerDown(e, noteId, port); };
      port.onclick = function (e) { if (e && e.stopPropagation) e.stopPropagation(); };
      var st = getState();
      port.disabled = !!(st && st.corrupt) || isBlocked();
    }
    var badge = typeof card.querySelector === 'function' ? card.querySelector('.plr-link-badge') : null;
    if (!badge && doc) {
      badge = doc.createElement('button');
      badge.type = 'button';
      badge.className = 'plr-link-badge';
      badge.hidden = true;
      try { card.appendChild(badge); } catch (_) {}
    }
    if (badge) {
      badge.type = 'button';
      if (!badge.getAttribute || !badge.getAttribute('data-link-badge')) {
        if (typeof badge.setAttribute === 'function') badge.setAttribute('data-link-badge', '');
      }
      badge.onclick = function (e) {
        if (e && e.stopPropagation) e.stopPropagation();
        if (e && e.preventDefault) e.preventDefault();
        openHiddenCounterparts(noteId);
      };
      badge.onpointerdown = function (e) { if (e && e.stopPropagation) e.stopPropagation(); };
    }
  }

  function isTypingTarget(e) {
    var t = e && e.target;
    if (!t) return false;
    var tag = String(t.tagName || '').toUpperCase();
    if (tag === 'TEXTAREA' || tag === 'SELECT') return true;
    if (tag === 'INPUT') {
      var typ = String(t.type || 'text').toLowerCase();
      return ['button', 'checkbox', 'radio', 'submit', 'reset'].indexOf(typ) < 0;
    }
    return !!t.isContentEditable;
  }
  function isButtonTarget(e) {
    var t = e && e.target;
    var tag = t ? String(t.tagName || '').toUpperCase() : '';
    return tag === 'BUTTON';
  }
  /* ---------- 键盘 ---------- */
  function onKeyDown(e) {
    if (!e || destroyed) return false;
    var key = e.key;
    if (chooser) {
      if (key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        closeChooser();
        scheduleRender();
        return true;
      }
      if (key === 'Enter') {
        if (isButtonTarget(e)) return false;   /* 焦点在类型/取消按钮上时让按钮自己响应 */
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        confirmChooser();
        return true;
      }
      return false;
    }
    if (editorBar) {
      if (key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        setSelectedLink(null);
        return true;
      }
      if (key === 'Enter') {
        if (isButtonTarget(e)) return false;
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        confirmEditorSave();
        return true;
      }
      return false;
    }
    if (drag) {
      if (key === 'Escape') {
        if (typeof e.preventDefault === 'function') e.preventDefault();
        if (typeof e.stopPropagation === 'function') e.stopPropagation();
        cancelDrag();
        return true;
      }
      return false;
    }
    if (selectedLinkId != null && key === 'Escape') {
      if (isTypingTarget(e)) return false;     /* 编辑器/输入框内的 Esc 不抢 */
      if (typeof e.preventDefault === 'function') e.preventDefault();
      setSelectedLink(null);
      return true;
    }
    return false;
  }

  /* ---------- 事件绑定 ---------- */
  if (svgEl && typeof svgEl.addEventListener === 'function') {
    svgClickHandler = function (e) {
      if (destroyed || !isActive()) return;
      var t = e && e.target;
      var id = null;
      if (t && typeof t.closest === 'function') {
        try {
          var el = t.closest('[data-link-id]');
          if (el && typeof el.getAttribute === 'function') id = el.getAttribute('data-link-id');
        } catch (_) {}
      }
      if (!id && t && typeof t.getAttribute === 'function') {
        try { id = t.getAttribute('data-link-id'); } catch (_) {}
      }
      if (!id && t && t.dataset && t.dataset.linkId) id = t.dataset.linkId;
      if (id) {
        if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
        setSelectedLink(id);
      }
    };
    svgEl.addEventListener('click', svgClickHandler);
  }
  if (canvasEl && typeof canvasEl.addEventListener === 'function') {
    canvasClickHandler = function (e) {
      if (destroyed || !isActive()) return;
      if (e && e.target === canvasEl && selectedLinkId != null) setSelectedLink(null);
    };
    canvasEl.addEventListener('click', canvasClickHandler);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (renderRaf != null) { cancelAnim(renderRaf, renderRafTimeout); renderRaf = null; }
    if (dragRafId != null) { cancelAnim(dragRafId, dragRafTimeout); dragRafId = null; }
    capturing = false;
    if (drag) {
      var cur = drag;
      drag = null;
      removeDragListeners();
      releaseCapture(cur.port, cur.pointerId);
    }
    closeChooser();
    closeEditorBar();
    closeUndoBar();
    closeUnsavedDeleteBar();
    closeQueueBar();
    if (svgEl && typeof svgEl.removeEventListener === 'function' && svgClickHandler) {
      try { svgEl.removeEventListener('click', svgClickHandler); } catch (_) {}
    }
    if (canvasEl && typeof canvasEl.removeEventListener === 'function' && canvasClickHandler) {
      try { canvasEl.removeEventListener('click', canvasClickHandler); } catch (_) {}
    }
    svgClickHandler = null;
    canvasClickHandler = null;
    if (labelsEl) {
      try { if (typeof labelsEl.remove === 'function') labelsEl.remove(); } catch (_) {}
      labelsEl = null;
    }
    cards.clear();
    degraded = false;
    labelPool.clear();
    resetSvgPool();
    try { if (svgEl) svgEl.innerHTML = ''; } catch (_) {}
  }

  return {
    decorateSticky: decorateSticky,
    scheduleRender: scheduleRender,
    render: render,
    beginDrag: beginDrag,
    endDrag: endDrag,
    isDegraded: function () { return degraded; },
    getSelectedLinkId: function () { return selectedLinkId; },
    setSelectedLink: setSelectedLink,
    openHiddenCounterparts: openHiddenCounterparts,
    onKeyDown: onKeyDown,
    destroy: destroy,
  };
}
