/* scrollbars.js · 自绘悬浮滚动条
   ZCode 内置浏览器/部分 Chromium 使用 overlay 滚动条，::-webkit-scrollbar 与
   scrollbar-color 都会被忽略，所以这里隐藏原生条，用固定定位的 6px thumb 覆盖在
   宿主右侧：悬停/滚动时淡入，空闲淡出，可拖动，点击轨道跳转。
   只接管纵向滚动容器；周/月视图刻意隐藏的横向轨道不在注册表内。 */

const HOSTS = '.tp-body,#execZone,#backlogPanel,#treeSel,#obPanel,#obBody,#worldSearchList,#helpPop,.pl-tree-menu,.mc-tasks,.pl-wrap,.calScroll';
const SKIP = '#viewPlan .mc-tasks,#viewPlan #plMonthTrack';
const FADE_MS = 900;          /* 与 --lx-sb-fade 保持一致 */

const states = new Set();
let observer = null;
let scanTimer = 0;
let placeRaf = 0;

function clamp01(v) { return v < 0 ? 0 : v > 1 ? 1 : v; }

function isScrollable(el) {
  const cs = getComputedStyle(el);
  return cs.overflowY === 'auto' || cs.overflowY === 'scroll' ||
    cs.overflowX === 'auto' || cs.overflowX === 'scroll';
}

/* 把 fixed 覆盖层贴到宿主右侧；宿主隐藏/移出视口时收起 */
function place(st) {
  const el = st.el, sb = st.sb;
  if (!el.isConnected) { sb.style.display = 'none'; return false; }
  const r = el.getBoundingClientRect();
  if (r.width <= 0 || r.height <= 0 || r.bottom <= 0 || r.top >= innerHeight ||
      r.right <= 0 || r.left >= innerWidth) {
    sb.style.display = 'none';
    return false;
  }
  const top = Math.max(0, r.top) + 2;
  const bottom = Math.min(innerHeight, r.bottom) - 2;
  const h = bottom - top;
  if (h < 24) { sb.style.display = 'none'; return false; }
  sb.style.display = '';
  sb.style.top = top + 'px';
  sb.style.left = Math.max(0, r.right - 12) + 'px';
  sb.style.height = h + 'px';
  return true;
}

function update(st) {
  if (!place(st)) return;
  const el = st.el, sb = st.sb, thumb = st.thumb;
  const sh = el.scrollHeight, ch = el.clientHeight;
  if (sh <= ch + 1) { sb.style.display = 'none'; return; }
  const trackH = sb.offsetHeight;
  if (trackH < 24) { sb.style.display = 'none'; return; }
  const h = Math.max(24, Math.round(trackH * ch / sh));
  const maxTop = Math.max(0, trackH - h);
  const top = maxTop * (el.scrollTop / Math.max(1, sh - ch));
  thumb.style.height = h + 'px';
  thumb.style.top = Math.round(top) + 'px';
}

function schedule(st) {
  if (st.raf) return;
  st.raf = requestAnimationFrame(function () { st.raf = 0; update(st); });
}

function scheduleHide(st) {
  clearTimeout(st.hideTimer);
  st.hideTimer = setTimeout(function () {
    if (!st.hostHover && !st.sbHover && !st.dragging) st.sb.classList.remove('on');
  }, FADE_MS);
}

function show(st) {
  st.sb.classList.add('on');
  clearTimeout(st.hideTimer);
  scheduleHide(st);
}

function setHover(st) {
  const on = st.hostHover || st.sbHover || st.dragging;
  st.sb.classList.toggle('hover', on);
  if (on) { clearTimeout(st.hideTimer); schedule(st); }
  else scheduleHide(st);
}

function trackJump(st, e) {
  const el = st.el, sb = st.sb, thumb = st.thumb;
  const r = sb.getBoundingClientRect();
  const h = thumb.offsetHeight;
  const y = e.clientY - r.top - h / 2;
  const maxTop = Math.max(1, r.height - h);
  el.scrollTop = clamp01(y / maxTop) * (el.scrollHeight - el.clientHeight);
}

function detach(st) {
  if (!st) return;
  st.ro.disconnect();
  if (st.raf) cancelAnimationFrame(st.raf);
  clearTimeout(st.hideTimer);
  st.sb.remove();
  st.el.classList.remove('lx-scroll-host');
  if (st.el.__lxSb === st) delete st.el.__lxSb;
  states.delete(st);
}

function attach(el) {
  const old = el.__lxSb;
  if (old && old.sb.isConnected) { update(old); return; }
  if (old) detach(old);

  el.classList.add('lx-scroll-host');
  const sb = document.createElement('div');
  sb.className = 'lx-sb';
  sb.setAttribute('aria-hidden', 'true');
  const thumb = document.createElement('div');
  thumb.className = 'lx-sb-thumb';
  sb.appendChild(thumb);
  document.body.appendChild(sb);

  const st = {
    el: el, sb: sb, thumb: thumb,
    hostHover: false, sbHover: false, dragging: false,
    drag: null, hideTimer: 0, raf: 0, ro: null,
  };
  el.__lxSb = st;
  states.add(st);

  st.ro = new ResizeObserver(function () { schedule(st); });
  st.ro.observe(el);

  el.addEventListener('scroll', function () { schedule(st); show(st); }, { passive: true });
  /* 展开/收起等 CSS 高度变化不产生 childList，按点击后延迟补一次测量 */
  el.addEventListener('click', function () {
    schedule(st);
    setTimeout(function () { schedule(st); }, 240);
  }, { passive: true });
  el.addEventListener('pointerenter', function () { st.hostHover = true; setHover(st); }, { passive: true });
  el.addEventListener('pointerleave', function () {
    st.hostHover = false;
    setTimeout(function () { setHover(st); }, 90);   /* 给移入 thumb 留出过渡 */
  }, { passive: true });
  el.addEventListener('focusin', function () { st.sb.classList.add('on'); schedule(st); });
  el.addEventListener('focusout', function () { scheduleHide(st); });

  sb.addEventListener('pointerenter', function () { st.sbHover = true; setHover(st); });
  sb.addEventListener('pointerleave', function () { st.sbHover = false; setHover(st); });
  sb.addEventListener('pointerdown', function (e) {
    if (e.target === thumb) return;
    e.preventDefault();
    e.stopPropagation();
    trackJump(st, e);
    show(st);
  });

  thumb.addEventListener('pointerdown', function (e) {
    e.preventDefault();
    e.stopPropagation();
    const sh = el.scrollHeight, ch = el.clientHeight;
    if (sh <= ch + 1) return;
    st.dragging = true;
    st.drag = {
      y: e.clientY,
      top: el.scrollTop,
      range: Math.max(1, sh - ch),
      track: Math.max(1, sb.offsetHeight - thumb.offsetHeight),
    };
    thumb.classList.add('drag');
    sb.classList.add('on');
    clearTimeout(st.hideTimer);
    try { thumb.setPointerCapture(e.pointerId); } catch (_) {}
    setHover(st);
  });
  thumb.addEventListener('pointermove', function (e) {
    if (!st.drag) return;
    const d = e.clientY - st.drag.y;
    el.scrollTop = st.drag.top + d * st.drag.range / st.drag.track;
  });
  function endDrag(e) {
    if (!st.drag) return;
    st.drag = null;
    st.dragging = false;
    thumb.classList.remove('drag');
    try { thumb.releasePointerCapture(e.pointerId); } catch (_) {}
    setHover(st);
  }
  thumb.addEventListener('pointerup', endDrag);
  thumb.addEventListener('pointercancel', endDrag);
  thumb.addEventListener('lostpointercapture', endDrag);

  update(st);
}

function scan() {
  scanTimer = 0;
  for (const st of Array.from(states)) {
    if (!st.el.isConnected || !isScrollable(st.el)) { detach(st); continue; }
    update(st);
  }
  document.querySelectorAll(HOSTS).forEach(function (el) {
    if (el.matches(SKIP) || !isScrollable(el)) return;
    if (el.__lxSb && el.__lxSb.sb.isConnected) return;
    attach(el);
  });
}

function scheduleScan() {
  if (scanTimer) return;
  scanTimer = setTimeout(function () { scan(); }, 120);
}

function schedulePlaceAll() {
  if (placeRaf) return;
  placeRaf = requestAnimationFrame(function () {
    placeRaf = 0;
    for (const st of states) place(st);
  });
}

export function initScrollbars() {
  if (observer) return;
  observer = new MutationObserver(scheduleScan);
  observer.observe(document.body, { childList: true, subtree: true });
  /* 点击/视图切换后补扫：display 切换不一定产生 childList */
  document.addEventListener('click', scheduleScan, true);
  window.addEventListener('resize', function () { scheduleScan(); schedulePlaceAll(); }, { passive: true });
  window.addEventListener('scroll', schedulePlaceAll, { passive: true, capture: true });
  scan();
}
