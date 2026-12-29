/* archive-button.js · 世界树顶“归档”按钮
   规则：只有整棵树“结束”（所有叶子完成或已放弃）时才出现；
   不点就一直保留；点击后二次确认，确认才写入 orchard 并让树离场。
   这里只负责按钮/确认层的 DOM 与投影，不改变任务语义。 */

import THREE from './three.js';
import {camera} from './scene.js';
import {state} from './state.js';
import {store} from './store.js';
import {getTrees,getWorldIsland,getDomains,archiveTree} from './world.js';
import {treeLeaves,isTreeComplete} from './queries.js';
import {slotOf} from './slots.js';
import {getTreeWorldPos} from './island.js';
import {treeHeightOf} from './tree.js';
import {notify} from './notify.js';

const V = new THREE.Vector3();
let _inited = false;
let _root = null;
let _buttons = new Map();   /* tree.id(str) -> {tree, el} */
let _confirm = null;

function fmtTime(ms) {
  if (!ms) return '—';
  try { return new Date(ms).toLocaleString('zh-CN', { hour12: false }); }
  catch (e) { return '—'; }
}
function domainName(id) {
  const d = getDomains().find(function (x) { return x.id === id; });
  return d ? d.name : '—';
}
function statsOf(tree) {
  const ls = treeLeaves(tree);
  let hours = 0, doneHours = 0, last = 0;
  ls.forEach(function (l) {
    const h = l.hours || 0;
    hours += h;
    if (l.progress >= 1) doneHours += h;
    if (l.completedAt && l.completedAt > last) last = l.completedAt;
  });
  return { leaves: ls.length, done: ls.filter(function (l) { return l.progress >= 1; }).length, hours: hours, doneHours: doneHours, last: last };
}

function ensureRoot() {
  if (_root) return _root;
  _root = document.createElement('div');
  _root.id = 'archiveBtns';
  _root.setAttribute('aria-live', 'polite');
  document.body.appendChild(_root);
  return _root;
}

function refresh() {
  if (!_inited) return;
  const root = ensureRoot();
  const trees = getTrees();
  const alive = new Set(trees.map(function (t) { return String(t.id); }));

  _buttons.forEach(function (st, id) {
    if (!alive.has(id) || !isTreeComplete(st.tree)) {
      st.el.remove();
      _buttons.delete(id);
    }
  });

  trees.forEach(function (t) {
    if (!isTreeComplete(t)) return;
    const id = String(t.id);
    let st = _buttons.get(id);
    if (!st) {
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'arch-btn';
      el.dataset.treeId = id;
      el.textContent = '归档';
      el.title = '全部完成 · 归档此树';
      el.addEventListener('pointerdown', function (e) { e.preventDefault(); e.stopPropagation(); });
      el.addEventListener('click', function (e) {
        e.preventDefault();
        e.stopPropagation();
        openConfirm(t);
      });
      root.appendChild(el);
      st = { tree: t, el: el };
      _buttons.set(id, st);
    } else {
      st.tree = t;
    }
    st.el.title = '全部完成 · 归档「' + t.title + '」';
  });
}

function openConfirm(tree) {
  if (_confirm) return;
  if (!isTreeComplete(tree)) {
    refresh();
    notify.toast('「' + tree.title + '」已不再全部完成');
    return;
  }
  const s = statsOf(tree);
  const root = document.createElement('div');
  root.id = 'archiveConfirm';
  root.innerHTML =
    '<div class="ac-card" role="dialog" aria-modal="true" aria-labelledby="acTitle">' +
      '<div class="ac-title" id="acTitle">归档这棵目标树？</div>' +
      '<div class="ac-name"></div>' +
      '<div class="ac-rows">' +
        '<div><span>领域</span><b class="ac-dom"></b></div>' +
        '<div><span>完成</span><b class="ac-done"></b></div>' +
        '<div><span>最后完成</span><b class="ac-last"></b></div>' +
      '</div>' +
      '<div class="ac-note">归档后，这棵树会从世界岛和活跃规划中移除；完整任务、分配和画板数据会保留在归档记录中。归档树林浏览功能后续再做。</div>' +
      '<div class="ac-actions">' +
        '<button type="button" class="ac-cancel">取消</button>' +
        '<button type="button" class="ac-ok">归档此树</button>' +
      '</div>' +
    '</div>';
  document.body.appendChild(root);
  root.querySelector('.ac-name').textContent = tree.title;
  root.querySelector('.ac-dom').textContent = domainName(tree.domainId);
  root.querySelector('.ac-done').textContent = s.done + '/' + s.leaves + ' 项 · ' + Math.round(s.doneHours) + '/' + Math.round(s.hours) + 'h';
  root.querySelector('.ac-last').textContent = fmtTime(s.last);

  function close() {
    if (!_confirm) return;
    document.removeEventListener('keydown', onKey);
    root.remove();
    _confirm = null;
  }
  function onKey(e) {
    if (e.key === 'Escape') { try { e.__lxpHandled = true; } catch (_) {} close(); }
  }
  document.addEventListener('keydown', onKey);
  root.addEventListener('pointerdown', function (e) {
    if (e.target === root) close();
  });
  root.querySelector('.ac-cancel').onclick = close;
  root.querySelector('.ac-ok').onclick = function () {
    const ok = root.querySelector('.ac-ok');
    ok.disabled = true;
    const entry = archiveTree(tree);
    close();
    refresh();
    if (!entry) notify.toast('归档未执行：树已不再全部完成');
  };
  _confirm = { root: root, tree: tree, close: close };
  const cancel = root.querySelector('.ac-cancel');
  if (cancel) cancel.focus();
}

/* 主循环每帧都会调用 update()：位置和显隐没变的时候不碰 DOM（此前每帧给每棵树的按钮写三遍 style）。 */
function place(st, x, y) {
  const key = Math.round(x) + ',' + Math.round(y);
  if (st._shown && st._key === key) return;
  st._shown = true; st._key = key;
  st.el.style.display = 'flex';
  st.el.style.left = x + 'px';
  st.el.style.top = y + 'px';
}
function hide(st) { if (st._shown) { st._shown = false; st._key = null; st.el.style.display = 'none'; } }
function hideAll() {
  _buttons.forEach(hide);
}

function update() {
  if (!_inited) return;
  if (state.view !== 'world') { hideAll(); return; }
  const isl = getWorldIsland();
  if (!isl) { hideAll(); return; }
  const H = treeHeightOf();
  const w = innerWidth, h = innerHeight;
  _buttons.forEach(function (st) {
    const slot = slotOf(isl, st.tree);
    if (!slot) { hide(st); return; }
    const wp = getTreeWorldPos(isl, slot);
    V.set(wp.x, wp.y + H * 1.02, wp.z).project(camera);
    if (V.z < -1 || V.z > 1) { hide(st); return; }
    const x = (V.x * .5 + .5) * w;
    const y = (-V.y * .5 + .5) * h;
    if (x < -60 || x > w + 60 || y < -40 || y > h + 40) {
      hide(st);
      return;
    }
    place(st, x, y);
  });
}

export function initArchiveButtons() {
  if (_inited) return;
  ensureRoot();
  store.on('data', refresh);
  _inited = true;
  refresh();
}

export function refreshArchiveButtons() {
  if (!_inited) return;
  refresh();
}

export function updateArchiveButtons() {
  update();
}
