/* 通用行内编辑（2026-12-04）：从 planner 的 inline 抽出来的一小份，今日页改名先用它。
   用法：inlineEdit(el, cur, done, {className, width})——清空 el、塞输入框、聚焦全选；
   Enter/失焦提交（空值回原值）、Esc 取消；事件 stopPropagation，避免触发卡片的点击/拖动。 */
export function inlineEdit(el, cur, done, opts) {
  opts = opts || {};
  var i = document.createElement('input');
  i.className = opts.className || 'pl-input';
  i.value = cur;
  if (opts.width) i.style.width = opts.width;
  el.textContent = '';
  el.appendChild(i);
  i.focus();
  if (opts.caretEnd) { try { i.setSelectionRange(cur.length, cur.length); } catch (e) {} }
  else i.select();
  var fin = false;
  /* 提交要抢在页面其它 pointerdown 之前：点别处/重渲染时输入框可能被直接移除，
     那时 blur 不一定来，改名就丢了（用户：改名的成功率不高，2026-12-04）。 */
  var finish = function (v) {
    if (fin) return;
    fin = true;
    document.removeEventListener('pointerdown', outside, true);
    if (opts.onClose) { try { opts.onClose(); } catch (e) {} }
    done(v);
  };
  var outside = function (e) {
    if (e.target === i || (i.contains && i.contains(e.target))) return;
    finish(i.value.trim() || cur);
  };
  i.onblur = function () { finish(i.value.trim() || cur); };
  if (opts.onInput) i.oninput = function () { opts.onInput(i.value); };
  i.onclick = function (e) { e.stopPropagation(); };
  i.onpointerdown = function (e) { e.stopPropagation(); };
  i.onkeydown = function (e) {
    if (e.key === 'Enter' || e.key === 'Tab') finish(i.value.trim() || cur);
    if (e.key === 'Escape') finish(cur);
    e.stopPropagation();
  };
  document.addEventListener('pointerdown', outside, true);
}
