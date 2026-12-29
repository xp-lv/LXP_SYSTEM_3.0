import {state} from './state.js';
import {store} from './store.js';
import {escHtml} from './utils.js';
import {allTreeRoots, activateTreeById} from './world-api.js';
import {computeMenuPosition, searchWorldTasks, zoomPctOf} from './shell-menu-model.js';

/* shell-menus.js — 全系统外壳弹层与 L3 菜单的统一状态机（竖屏优先）
   设计约定：
   1. 跨页显隐只归 applyChrome（写外层 inline display）；弹层自身开合只切 .show class，
      按钮 .on / aria-expanded 在同一处同步，绝不写弹层自身 style.display。
   2. 单开互斥：打开任意弹层先关掉其它弹层（含额度面板 quotaCtl.close()）；点外、view:shown 收起。
   3. Esc 在 window 捕获阶段优先关弹层并 stopImmediatePropagation，杜绝冒泡到 interact.js 重置镜头；
      模态/文献库/阅读器开着时不抢 Esc，交给它们自己处理并打 __lxpHandled 标记。
   顶层只 import 纯模块，场景/相机等重依赖由 main.js 通过 deps 注入，方便 Node DOM 桩单测。 */

var MODAL_SELECTOR = '.plb-overlay,.plr-overlay,.gv-ov,.pt-np-ov,.lx-confirm-mask,#archiveConfirm';
var MENU_DEFS = [
  { key: 'tools', panelId: 'dock', toggleId: 'toolToggle', align: 'right', fallbackW: 252, fallbackH: 220 },
  { key: 'tree', panelId: 'treeSel', toggleId: 'treeSelBtn', align: 'left', fallbackW: 284, fallbackH: 260 },
  { key: 'ob', panelId: 'obPanel', boxId: 'outlineD', toggleId: 'obToggle', align: 'right', fallbackW: 316, fallbackH: 320 },
  { key: 'help', panelId: 'helpPop', toggleId: 'hintBtn', anchorId: 'worldSceneBtns', align: 'right', fallbackW: 392, fallbackH: 420 },
  { key: 'search', panelId: 'worldSearchPop', toggleId: 'worldSearchToggle', align: 'right', fallbackW: 344, fallbackH: 380 }
];

function closestNode(el, selector) {
  var cur = el;
  while (cur && cur.nodeType !== 9) {
    if (typeof cur.matches === 'function' && cur.matches(selector)) return cur;
    cur = cur.parentNode;
  }
  return null;
}

function isTypingTarget(el) {
  if (!el) return false;
  var tag = el.tagName || '';
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || !!el.isContentEditable;
}

function consumeKey(e) {
  if (typeof e.preventDefault === 'function') e.preventDefault();
  if (typeof e.stopImmediatePropagation === 'function') e.stopImmediatePropagation();
  else if (typeof e.stopPropagation === 'function') e.stopPropagation();
}

/* 自绘确认对话框（替代原生 confirm/alert）：Esc、点遮罩或取消关闭，确认只回调一次 */
export function openConfirmDialog(opts) {
  var o = opts || {};
  var doc = o.doc || (typeof document !== 'undefined' ? document : null);
  if (!doc || typeof doc.createElement !== 'function') { if (o.onOk) o.onOk(); return { close: function () {} }; }
  var mask = doc.createElement('div');
  mask.className = 'lx-confirm-mask';
  var card = doc.createElement('div');
  card.className = 'lx-confirm-card';
  card.setAttribute('role', 'dialog');
  card.setAttribute('aria-modal', 'true');
  var title = doc.createElement('div');
  title.className = 'lc-title';
  title.textContent = o.title || '请确认';
  var body = doc.createElement('div');
  body.className = 'lc-body';
  body.textContent = o.body || '';
  var btns = doc.createElement('div');
  btns.className = 'lc-btns';
  var cancel = doc.createElement('button');
  cancel.type = 'button';
  cancel.className = 'lc-cancel';
  cancel.textContent = o.cancelText || '取消';
  var ok = doc.createElement('button');
  ok.type = 'button';
  ok.className = 'lc-ok';
  ok.textContent = o.okText || '确认';
  btns.appendChild(cancel);
  btns.appendChild(ok);
  card.appendChild(title); card.appendChild(body); card.appendChild(btns);
  mask.appendChild(card);

  var done = false;
  function onKey(e) {
    if (e && (e.key === 'Escape' || e.key === 'Esc')) {
      if (e.preventDefault) e.preventDefault();
      if (e.stopPropagation) e.stopPropagation();
      try { e.__lxpHandled = true; } catch (_) {}
      close(false);
    }
  }
  function close(confirmed) {
    if (done) return;
    done = true;
    if (typeof doc.removeEventListener === 'function') doc.removeEventListener('keydown', onKey, true);
    if (mask.parentNode) mask.parentNode.removeChild(mask);
    else if (typeof mask.remove === 'function') mask.remove();
    if (confirmed && o.onOk) o.onOk();
  }
  cancel.onclick = function () { close(false); };
  ok.onclick = function () { close(true); };
  mask.addEventListener('pointerdown', function (e) { if (e.target === mask) close(false); });
  if (doc.body) doc.body.appendChild(mask);
  doc.addEventListener('keydown', onKey, true);
  try { ok.focus(); } catch (_) {}
  return { close: function () { close(false); } };
}

export function initShellMenus(deps) {
  var d = deps || {};
  var doc = d.doc || document;
  var win = d.win || window;
  var destroyed = false;
  var quotaCtl = d.quotaCtl || null;
  var unsubs = [];
  var open = {};

  var quotaToggleRef = doc && typeof doc.getElementById === 'function' ? doc.getElementById('quotaToggle') : null;
  var quotaPanelRef = doc && typeof doc.getElementById === 'function' ? doc.getElementById('quotaPanel') : null;
  function byId(id) {
    var el = doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
    if (!el && id === 'quotaToggle' && quotaToggleRef) return quotaToggleRef;
    if (!el && id === 'quotaPanel' && quotaPanelRef) return quotaPanelRef;
    return el;
  }
  function vpSize() {
    return {
      width: (win && win.innerWidth) || 1024,
      height: (win && win.innerHeight) || 768
    };
  }
  function listen(target, ev, fn, capture) {
    if (!target || typeof target.addEventListener !== 'function') return;
    target.addEventListener(ev, fn, !!capture);
    unsubs.push(function () {
      if (typeof target.removeEventListener === 'function') target.removeEventListener(ev, fn, !!capture);
    });
  }

  function isModalOpen() {
    if (doc && typeof doc.querySelector === 'function') {
      try { return !!doc.querySelector(MODAL_SELECTOR); } catch (_) { return false; }
    }
    return false;
  }

  function isQuotaOpen() {
    if (quotaCtl && quotaCtl.state) return !!quotaCtl.state.open;
    var p = byId('quotaPanel');
    return !!(p && p.classList && p.classList.contains('show'));
  }
  function closeQuota() {
    if (quotaCtl && typeof quotaCtl.close === 'function') { quotaCtl.close(); return; }
    var p = byId('quotaPanel');
    if (p && p.classList) p.classList.remove('show');
  }

  function getDef(key) {
    for (var i = 0; i < MENU_DEFS.length; i++) if (MENU_DEFS[i].key === key) return MENU_DEFS[i];
    return null;
  }

  function isOpen(key) {
    var def = getDef(key);
    if (!def) return false;
    if (open[key]) return true;
    var p = byId(def.panelId);
    return !!(p && p.classList && p.classList.contains('show'));
  }

  function positionMenu(key) {
    var def = getDef(key);
    if (!def) return;
    var panel = byId(def.panelId), toggle = byId(def.toggleId);
    if (!panel || !toggle || typeof toggle.getBoundingClientRect !== 'function') return;
    var anchor = def.anchorId && byId(def.anchorId) ? byId(def.anchorId) : toggle;
    var box = def.boxId ? byId(def.boxId) : panel;
    var targetEl = box || panel;
    if (!targetEl || typeof targetEl.getBoundingClientRect !== 'function') return;
    var pr = panel.getBoundingClientRect ? panel.getBoundingClientRect() : { width: 0, height: 0 };
    var w = panel.offsetWidth || pr.width || def.fallbackW;
    var h = panel.offsetHeight || pr.height || def.fallbackH;
    if (key === 'ob') {
      /* 外框定位用面板自身高度（未超出上限时 offsetHeight 即真实高度） */
      var mm = byId('minimap');
      if (mm && typeof mm.getBoundingClientRect === 'function') {
        var mr = mm.getBoundingClientRect();
        if (mr.height > 10 && mr.width > 10) {
          var bodyEl = byId('obBody');
          if (bodyEl && typeof bodyEl.style !== 'undefined') {
            var headH = (byId('obHead') && byId('obHead').offsetHeight || 76);
            var footH = (byId('obFoot') && byId('obFoot').offsetHeight || 26);
            var room = Math.floor(mr.top - 12 - (anchor.getBoundingClientRect().bottom + 6) - headH - footH - 18);
            bodyEl.style.maxHeight = Math.max(96, Math.min(430, room)) + 'px';
          }
          h = Math.min(h, Math.max(180, mr.top - 12 - (anchor.getBoundingClientRect().bottom + 6)));
        }
      }
    }
    var pos = computeMenuPosition(anchor.getBoundingClientRect(), { width: w, height: h }, vpSize(), { align: def.align, offset: 6 });
    targetEl.style.left = pos.left + 'px';
    targetEl.style.top = pos.top + 'px';
    targetEl.style.right = 'auto';
    targetEl.style.bottom = 'auto';
    if (def.boxId && targetEl !== panel) {
      panel.style.left = '0px'; panel.style.top = '0px'; panel.style.right = 'auto'; panel.style.bottom = 'auto';
    }
  }

  function positionQuota() {
    var panel = byId('quotaPanel'), toggle = byId('quotaToggle');
    if (!panel || !toggle || typeof toggle.getBoundingClientRect !== 'function') return;
    var pr = panel.getBoundingClientRect ? panel.getBoundingClientRect() : { width: 0, height: 0 };
    var w = panel.offsetWidth || pr.width || 320;
    var h = panel.offsetHeight || pr.height || 320;
    var pos = computeMenuPosition(toggle.getBoundingClientRect(), { width: w, height: h }, vpSize(), { align: 'right', offset: 8 });
    panel.style.left = pos.left + 'px';
    panel.style.top = pos.top + 'px';
    panel.style.right = 'auto';
  }

  function notifyScrollbars(panel) {
    try {
      if (typeof Event !== 'function') return;
      if (win && typeof win.dispatchEvent === 'function') win.dispatchEvent(new Event('scroll'));
      if (panel && typeof panel.dispatchEvent === 'function') panel.dispatchEvent(new Event('scroll'));
    } catch (_) {}
  }

  function applyMenuDom(key, on) {
    var def = getDef(key);
    if (!def) return;
    var panel = byId(def.panelId), toggle = byId(def.toggleId);
    if (panel && panel.classList) panel.classList.toggle('show', !!on);
    if (toggle) {
      if (toggle.classList) toggle.classList.toggle('on', !!on);
      if (typeof toggle.setAttribute === 'function') toggle.setAttribute('aria-expanded', on ? 'true' : 'false');
    }
    open[key] = !!on;
    if (!on) notifyScrollbars(null);
  }

  function setMenuOpen(key, on, opts) {
    var def = getDef(key);
    if (!def) return false;
    var target = !!on;
    if (isOpen(key) === target) {
      if (target && !(opts && opts.noPosition)) positionMenu(key);
      return target;
    }
    if (target) {
      /* 先关其它弹层与额度面板，保证屏幕上同时最多一个 L3 弹层 */
      for (var i = 0; i < MENU_DEFS.length; i++) {
        var k = MENU_DEFS[i].key;
        if (k !== key && isOpen(k)) applyMenuDom(k, false);
      }
      closeQuota();
    }
    applyMenuDom(key, target);
    if (target) {
      positionMenu(key);
      if (key === 'search') {
        renderSearch();
        var inp = byId('worldSearchInput');
        if (inp && typeof inp.focus === 'function') try { inp.focus(); } catch (_) {}
      }
    } else if (key === 'search' && opts && opts.restoreFocus) {
      var tg = byId(def.toggleId);
      if (tg && typeof tg.focus === 'function') try { tg.focus(); } catch (_) {}
    }
    if (target) notifyScrollbars(byId(def.panelId));
    return target;
  }

  function closeMenu(key) {
    if (getDef(key) && isOpen(key)) applyMenuDom(key, false);
  }

  function closeAllMenus(opts) {
    var exceptQuota = !!(opts && opts.except === 'quota');
    for (var i = 0; i < MENU_DEFS.length; i++) {
      var k = MENU_DEFS[i].key;
      if (isOpen(k)) applyMenuDom(k, false);
    }
    if (!exceptQuota && isQuotaOpen()) closeQuota();
  }

  function closeAllForEsc() {
    var any = false;
    for (var i = 0; i < MENU_DEFS.length; i++) {
      var k = MENU_DEFS[i].key;
      if (isOpen(k)) { applyMenuDom(k, false); any = true; if (k === 'search') open[k] = false; }
    }
    if (isQuotaOpen()) { closeQuota(); any = true; }
    if (any) notifyScrollbars();
    if (any) {
      var st = byId('worldSearchToggle');
      /* 若焦点在搜索弹层输入框里，关后归还焦点到搜索按钮，避免焦点落到 body 触发未知快捷键 */
      if (st && typeof st.focus === 'function' && doc.activeElement && doc.activeElement.id === 'worldSearchInput') {
        try { st.focus(); } catch (_) {}
      }
    }
    return any;
  }

  /* ---------- 世界任务搜索 ---------- */
  var searchResults = [], searchIdx = 0;
  function renderSearch() {
    var listEl = byId('worldSearchList'), inp = byId('worldSearchInput');
    if (!listEl || !inp) return;
    searchResults = searchWorldTasks(allTreeRoots(), inp.value, 25);
    if (searchIdx >= searchResults.length) searchIdx = Math.max(0, searchResults.length - 1);
    if (!searchResults.length) {
      listEl.innerHTML = '<div class="wsp-empty">没有匹配的任务 · 换个关键词试试</div>';
      return;
    }
    var html = '';
    for (var i = 0; i < searchResults.length; i++) {
      var it = searchResults[i], n = it.node;
      var meta = it.trail.length ? it.trail.join(' › ') : '顶层目标';
      var extra = [];
      if (Number.isFinite(n.H) && n.H > 0) extra.push(Math.round(n.H * 10) / 10 + 'h');
      if (Number.isFinite(n.pct)) extra.push(Math.round(n.pct * 100) + '%');
      if (extra.length) meta += (it.trail.length ? ' · ' : '') + extra.join(' · ');
      html += '<div class="wsp-item' + (i === searchIdx ? ' on' : '') + '" role="option" data-idx="' + i + '">' +
        '<div class="wsp-t">' + escHtml(n.title) + '</div>' +
        '<div class="wsp-p">' + escHtml(meta) + '</div></div>';
    }
    listEl.innerHTML = html;
  }

  function highlightSearch(idx) {
    var listEl = byId('worldSearchList');
    if (!listEl || !searchResults.length) return;
    searchIdx = (idx % searchResults.length + searchResults.length) % searchResults.length;
    var rows = listEl.querySelectorAll('.wsp-item');
    for (var i = 0; i < rows.length; i++) {
      if (rows[i].classList) rows[i].classList.toggle('on', i === searchIdx);
    }
  }

  function pickSearch(idx) {
    var item = searchResults[idx];
    if (!item || !item.node) return;
    setMenuOpen('search', false);
    var root = item.root;
    if (root && typeof d.getActiveTree === 'function') {
      var cur = d.getActiveTree();
      if (cur !== root && root.id != null) activateTreeById(root.id);
    }
    store.emit('world:locateNode', item.node);
  }

  /* ---------- 树选择按钮文案同步 ---------- */
  function syncTreeBtn() {
    var btn = byId('treeSelBtn');
    if (!btn) return;
    var t = typeof d.getActiveTree === 'function' ? d.getActiveTree() : null;
    var nameEl = btn.querySelector ? btn.querySelector('.tsb-name') : null;
    var pctEl = btn.querySelector ? btn.querySelector('.tsb-pct') : null;
    var title = t && t.title ? String(t.title) : '选择目标';
    if (nameEl && nameEl.textContent !== title) nameEl.textContent = title;
    var pct = t && Number.isFinite(t.pct) ? Math.round(t.pct * 100) + '%' : '';
    if (pctEl && pctEl.textContent !== pct) pctEl.textContent = pct;
    btn.title = t ? ('切换顶层目标（当前：' + title + '）') : '切换顶层目标 / 领域树';
  }

  /* ---------- 镜头缩放按钮与百分比 ---------- */
  function doZoom(dir) {
    if (typeof d.zoomStep === 'function') d.zoomStep(dir);
    updateZoomLabel(true);
  }
  var lastPctText = '';
  function updateZoomLabel(force) {
    var el = byId('camZoomPct');
    if (!el) return;
    var r = typeof d.getZoomRadius === 'function' ? d.getZoomRadius() : 1900;
    var base = typeof d.getHomeRadius === 'function' ? d.getHomeRadius() : 1900;
    var txt = zoomPctOf(r, base) + '%';
    if (force || txt !== lastPctText) { lastPctText = txt; el.textContent = txt; }
  }
  function tickZoomLabel() {
    if (destroyed) return;
    updateZoomLabel(false);
    if (win && typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(tickZoomLabel);
  }

  function triggerHome() {
    var hb = byId('btnHome');
    if (!hb) return;
    if (typeof hb.click === 'function') hb.click();
    else if (typeof hb.onclick === 'function') hb.onclick(null);
  }

  /* ---------- 绑定各弹层开关 ---------- */
  var tt = byId('toolToggle'), tsBtn = byId('treeSelBtn'), obBtn = byId('obToggle');
  var helpBtn = byId('hintBtn'), sBtn = byId('worldSearchToggle'), sClose = byId('worldSearchClose');

  listen(tt, 'click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); setMenuOpen('tools', !isOpen('tools')); });
  listen(tsBtn, 'click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); setMenuOpen('tree', !isOpen('tree')); });
  listen(obBtn, 'click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); setMenuOpen('ob', !isOpen('ob')); });
  listen(helpBtn, 'click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); setMenuOpen('help', !isOpen('help')); });
  listen(sBtn, 'click', function (e) { if (e && e.stopPropagation) e.stopPropagation(); setMenuOpen('search', !isOpen('search')); });
  listen(sClose, 'click', function () { setMenuOpen('search', false, { restoreFocus: true }); });

  /* 点菜单项后收起工具菜单（帮助项有自己的开关逻辑，只关 tools 不会误关刚打开的 help） */
  var dockEl = byId('dock');
  listen(dockEl, 'click', function (e) {
    if (closestNode(e && e.target, 'button')) closeMenu('tools');
  });

  var obFilter = byId('obFilter');
  listen(obFilter, 'input', function () { if (typeof d.refreshOutline === 'function') d.refreshOutline(); });
  listen(obFilter, 'keydown', function (e) {
    if (e && e.key === 'Enter') {
      if (e.preventDefault) e.preventDefault();
      var bodyEl = byId('obBody');
      var first = bodyEl && bodyEl.querySelector ? bodyEl.querySelector('.ob-main') : null;
      if (first && typeof first.click === 'function') first.click();
    }
  });

  var sInput = byId('worldSearchInput'), sList = byId('worldSearchList');
  listen(sInput, 'input', function () { searchIdx = 0; renderSearch(); });
  listen(sInput, 'keydown', function (e) {
    if (!e) return;
    if (e.key === 'ArrowDown') { if (e.preventDefault) e.preventDefault(); highlightSearch(searchIdx + 1); }
    else if (e.key === 'ArrowUp') { if (e.preventDefault) e.preventDefault(); highlightSearch(searchIdx - 1); }
    else if (e.key === 'Enter') { if (e.preventDefault) e.preventDefault(); pickSearch(searchIdx); }
  });
  listen(sList, 'click', function (e) {
    var row = closestNode(e && e.target, '.wsp-item');
    if (row && typeof row.getAttribute === 'function') pickSearch(parseInt(row.getAttribute('data-idx'), 10));
  });
  listen(sList, 'pointermove', function (e) {
    var row = closestNode(e && e.target, '.wsp-item');
    if (row && typeof row.getAttribute === 'function') {
      var idx = parseInt(row.getAttribute('data-idx'), 10);
      if (Number.isFinite(idx) && idx !== searchIdx) highlightSearch(idx);
    }
  });

  var zOut = byId('camZoomOut'), zIn = byId('camZoomIn'), zPct = byId('camZoomPct');
  listen(zOut, 'click', function () { doZoom(1); });
  listen(zIn, 'click', function () { doZoom(-1); });
  listen(zPct, 'click', function () { if (typeof d.resetPose === 'function') d.resetPose(); updateZoomLabel(true); });

  /* 额度面板：自身 click 先执行 toggle（mountQuotaPanel 更早绑定），随后本监听器互斥与定位 */
  listen(byId('quotaToggle'), 'click', function () {
    if (isQuotaOpen()) { closeAllMenus({ except: 'quota' }); positionQuota(); }
  });

  /* 统一外点收起：豁免各弹层面板与对应开关，以及自绘滚动条 */
  listen(doc, 'pointerdown', function (e) {
    if (!e) return;
    var target = e.target;
    if (target && target.closest && target.closest('.lx-sb')) return;
    if (isModalOpen()) return;
    for (var i = 0; i < MENU_DEFS.length; i++) {
      var def = MENU_DEFS[i];
      if (!isOpen(def.key)) continue;
      var panel = byId(def.panelId), toggle = byId(def.toggleId);
      if (panel && target && typeof panel.contains === 'function' && panel.contains(target)) continue;
      if (def.boxId) {
        var wrap = byId(def.boxId);
        if (wrap && target && typeof wrap.contains === 'function' && wrap.contains(target)) continue;
      }
      if (toggle && (toggle === target || (typeof toggle.contains === 'function' && toggle.contains(target)))) continue;
      /* 点在其它弹层开关上：交给那个开关自己的 click 处理切换 */
      var isOtherToggle = false;
      for (var j = 0; j < MENU_DEFS.length; j++) {
        var tj = byId(MENU_DEFS[j].toggleId);
        if (tj && target && (tj === target || (typeof tj.contains === 'function' && tj.contains(target)))) isOtherToggle = true;
      }
      if (isOtherToggle) continue;
      applyMenuDom(def.key, false);
    }
    if (isQuotaOpen() && quotaCtl && byId('quotaPanel')) {
      /* quota-panel.js 自己有 pointerdown 外点收起，这里不重复干预（保留其测试语义） */
    }
  }, true);

  /* Esc 分层 + 世界页快捷键：window 捕获阶段，先于 document 与 interact.js 的 window 冒泡处理 */
  listen(win, 'keydown', function (e) {
    if (!e || destroyed) return;
    var key = e.key;
    if (key === 'Escape' || key === 'Esc') {
      if (isModalOpen()) return;   /* 让模态/文献库/阅读器自己处理并打 __lxpHandled */
      if (closeAllForEsc()) consumeKey(e);
      return;
    }
    if (isModalOpen()) return;
    var isMod = !!(e.ctrlKey || e.metaKey);
    if (isMod && (key === 'k' || key === 'K')) {
      if (state.view !== 'world' || e.altKey) return;
      e.preventDefault(); e.stopImmediatePropagation();
      setMenuOpen('search', !isOpen('search'));
      return;
    }
    if (e.ctrlKey || e.metaKey || e.altKey || isTypingTarget(e.target)) return;
    if (state.view !== 'world') return;
    if (key === '/') { e.preventDefault(); setMenuOpen('search', true); }
    else if (key === '?') { e.preventDefault(); setMenuOpen('help', !isOpen('help')); }
    else if (key === '+' || key === '=') { e.preventDefault(); doZoom(-1); }
    else if (key === '-' || key === '_') { e.preventDefault(); doZoom(1); }
    else if (key === 'Home') { e.preventDefault(); triggerHome(); }
  }, true);

  listen(win, 'resize', function () {
    for (var i = 0; i < MENU_DEFS.length; i++) if (isOpen(MENU_DEFS[i].key)) positionMenu(MENU_DEFS[i].key);
    if (isQuotaOpen()) positionQuota();
  });

  /* 进入顶壳胶囊时标记鼠标不在 3D 画布上，避免悬停预览卡滞留 */
  ['brandCap', 'shellTools', 'worldContextBar'].forEach(function (id) {
    listen(byId(id), 'pointerenter', function () { if (state.pointer) state.pointer.on = false; });
  });

  var unsubView = store.on('view:shown', function () { closeAllMenus(); syncTreeBtn(); });
  var unsubToolsClose = store.on('tools:close', function () { closeAllMenus(); });
  var unsubAllClose = store.on('shell:menu-close-all', function () { closeAllMenus(); });
  var unsubOneClose = store.on('shell:menu-close', function (payload) {
    if (payload && payload.id) closeMenu(payload.id);
  });
  var unsubTree = store.on('tree:rebuilt', function () { syncTreeBtn(); });
  var unsubData = store.on('data', function () { syncTreeBtn(); });
  unsubs.push(unsubView, unsubToolsClose, unsubAllClose, unsubOneClose, unsubTree, unsubData);

  /* 文献库浮层开关态反映在「文献」按钮外描边上；笔记画布（.plr-overlay）打开时把同一枚额度环
     搬进顶栏 #plrQuotaSlot（画布右上角），关闭画布后原样搬回 #shellTools。
     节点搬动不丢 addEventListener 监听与 quota-panel 控制器状态，面板 z-index 临时抬到画布之上。 */
  function syncQuotaMount() {
    var qt = byId('quotaToggle'), qp = byId('quotaPanel'), st = byId('shellTools');
    if (!qt || !qp) return;
    var slot = null;
    if (doc && typeof doc.querySelector === 'function') {
      try { slot = doc.querySelector('#plrQuotaSlot'); } catch (_) { slot = null; }
    }
    if (slot) {
      if (qt.parentNode !== slot) {
        if (isQuotaOpen()) closeQuota();
        if (typeof slot.appendChild === 'function') slot.appendChild(qt);
      }
      if (doc.body && doc.body.classList) doc.body.classList.add('plr-quota-mode');
    } else if (st) {
      if (qt.parentNode !== st) {
        if (isQuotaOpen()) closeQuota();
        if (typeof st.appendChild === 'function') st.appendChild(qt);
      }
      if (doc.body && doc.body.classList) doc.body.classList.remove('plr-quota-mode');
    }
  }

  var libBtn = doc.querySelector ? doc.querySelector('[data-nav="library"]') : null;
  if (typeof win.MutationObserver === 'function' && doc.body) {
    var mo = new win.MutationObserver(function () {
      if (libBtn) {
        var openLib = !!(doc.querySelector && doc.querySelector('.plb-overlay'));
        if (libBtn.classList) libBtn.classList.toggle('lib-open', openLib);
        if (openLib) closeAllMenus();
      }
      syncQuotaMount();
    });
    mo.observe(doc.body, { childList: true });
    unsubs.push(function () { mo.disconnect(); });
  }
  syncQuotaMount();

  syncTreeBtn();
  updateZoomLabel(true);
  if (win && typeof win.requestAnimationFrame === 'function') win.requestAnimationFrame(tickZoomLabel);

  return {
    openMenu: function (key) { return setMenuOpen(key, true); },
    closeMenu: closeMenu,
    closeAll: closeAllMenus,
    isOpen: isOpen,
    positionAll: function () {
      for (var i = 0; i < MENU_DEFS.length; i++) if (isOpen(MENU_DEFS[i].key)) positionMenu(MENU_DEFS[i].key);
      if (isQuotaOpen()) positionQuota();
    },
    destroy: function () {
      destroyed = true;
      for (var i = 0; i < unsubs.length; i++) { try { unsubs[i](); } catch (_) {} }
      unsubs.length = 0;
      closeAllMenus();
    }
  };
}
