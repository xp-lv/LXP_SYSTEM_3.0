/**
 * quota-panel.js · 切片 9 订阅额度面板（DC9-4 / IC9-5 / OC9-2）
 * 字符串一律走 textContent（不拼 HTML 字符串）；display 写权归 applyChrome，展开靠 .show。
 */
import { authHeaders as syncAuthHeaders } from './sync.js';
import { store as defaultStore } from './store.js';

export const QUOTA_STALE_MS = 60000;
export const QUOTA_OPEN_POLL_MS = 300000;
export const QUOTA_COLORS = Object.freeze({
  green: '#4CC38A',
  amber: '#E8B44A',
  orange: '#E8844A',
  red: '#E5484D',
  gray: '#5A6072',
});

const RADIUS = 14;
const RING_CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const RING_GAP = 6;
const SVG_NS = 'http://www.w3.org/2000/svg';

export function quotaColor(remainingPct) {
  if (typeof remainingPct !== 'number' || !isFinite(remainingPct)) return 'gray';
  if (remainingPct >= 50) return 'green';
  if (remainingPct >= 20) return 'amber';
  if (remainingPct >= 5) return 'orange';
  return 'red';
}

function planRemainingPct(plan) {
  if (!plan || typeof plan !== 'object') return null;
  var min = null;
  var ws = Array.isArray(plan.windows) ? plan.windows : [];
  for (var i = 0; i < ws.length; i++) {
    var r = ws[i] && ws[i].remainingPct;
    if (typeof r === 'number' && isFinite(r)) min = min == null ? r : Math.min(min, r);
  }
  if (min != null) return min;
  if (typeof plan.tightestUsedPct === 'number' && isFinite(plan.tightestUsedPct)) {
    return Math.max(0, Math.min(100, 100 - plan.tightestUsedPct));
  }
  return null;
}

function planColor(plan) {
  return quotaColor(planRemainingPct(plan));
}

export function ringSectors(plans) {
  var list = Array.isArray(plans) ? plans : [];
  var live = [];
  for (var i = 0; i < list.length; i++) {
    if (list[i] && list[i].kind === 'live') live.push(list[i]);
  }
  var n = live.length;
  if (!n) return { mode: 'empty', sectors: [] };
  var gapFrac = RING_GAP / RING_CIRCUMFERENCE;
  var len = (1 - n * gapFrac) / n;
  var sectors = [];
  for (var j = 0; j < n; j++) {
    sectors.push({
      planId: live[j].id,
      color: planColor(live[j]),
      start: j * (len + gapFrac),
      length: len,
    });
  }
  return { mode: 'ring', sectors: sectors };
}

function pad2(n) {
  return (n < 10 ? '0' : '') + n;
}

function safeDate(iso) {
  if (iso == null || iso === '') return null;
  try {
    var d = new Date(iso);
    return isNaN(d.getTime()) ? null : d;
  } catch (_) { return null; }
}

export function formatResetTime(iso, now, locale) {
  var d = safeDate(iso);
  if (!d) return '—';
  return pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) + ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

/* DC10-2：UTC 回推上一个日历月（日超出目标月天数时取月末） */
function prevCalendarMonthMs(ms) {
  var d = new Date(ms);
  var y = d.getUTCFullYear();
  var m = d.getUTCMonth() - 1;
  if (m < 0) { m = 11; y -= 1; }
  var days = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  var day = Math.min(d.getUTCDate(), days);
  return Date.UTC(y, m, day, d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds(), d.getUTCMilliseconds());
}

/* DC10-2：匀速使用参考线「此刻应剩百分比」，只看时间字段 */
export function referenceRemaining(win, nowMs) {
  if (!win || typeof win !== 'object') return null;
  if (win.period !== 'week' && win.period !== 'month') return null;
  var rd = safeDate(win.resetsAt);
  if (!rd) return null;
  var resetMs = rd.getTime();
  var t = Number(nowMs);
  if (!isFinite(t)) return null;

  var lenMs;
  var ws = win.windowStart;
  var startMs = (typeof ws === 'string' && ws !== '') ? Date.parse(ws) : NaN;
  if (isFinite(startMs)) {
    lenMs = resetMs - startMs;
    if (!(lenMs > 0)) return null;
  } else if (win.period === 'week') {
    lenMs = 7 * 24 * 3600 * 1000;
  } else {
    lenMs = resetMs - prevCalendarMonthMs(resetMs);
  }

  var rem = resetMs - t;
  if (rem <= 0) return 0;
  if (rem >= lenMs) return 100;
  return Math.round((rem / lenMs) * 1000) / 10;
}

function fmtRefDelta(n) {
  return String(Math.round(n * 10) / 10);
}

function formatClock(iso, withSeconds) {
  var d = safeDate(iso);
  if (!d) d = new Date();
  return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) +
    (withSeconds ? ':' + pad2(d.getSeconds()) : '');
}

function defaultAuthHeaders() {
  try { return syncAuthHeaders() || {}; } catch (_) { return {}; }
}

function addClasses(el, names) {
  if (!el || !names) return;
  var parts = String(names).split(/\s+/).filter(Boolean);
  var cur = String(el.className || '').split(/\s+/).filter(Boolean);
  for (var i = 0; i < parts.length; i++) {
    try { if (el.classList) el.classList.add(parts[i]); } catch (_) {}
    if (cur.indexOf(parts[i]) < 0) cur.push(parts[i]);
  }
  try { el.className = cur.join(' '); } catch (_) {}
  setAttr(el, 'class', cur.join(' '));
}

function clearEl(el) {
  if (!el) return;
  try {
    if (typeof el.replaceChildren === 'function') { el.replaceChildren(); return; }
  } catch (_) {}
  try {
    if (typeof el.removeChild === 'function') {
      if (el.firstChild) {
        while (el.firstChild) el.removeChild(el.firstChild);
        return;
      }
      if (Array.isArray(el._children) && el._children.length) {
        var copy = el._children.slice();
        for (var i = 0; i < copy.length; i++) el.removeChild(copy[i]);
        if (el._children.length) el._children.length = 0;
        return;
      }
      if (Array.isArray(el.childNodes) && el.childNodes.length) {
        var cn = el.childNodes.slice();
        for (var j = 0; j < cn.length; j++) el.removeChild(cn[j]);
        return;
      }
    }
  } catch (_) {}
}

function setAttr(el, k, v) {
  try { if (el && typeof el.setAttribute === 'function') el.setAttribute(k, String(v)); } catch (_) {}
}

function setStyle(el, k, v) {
  try { if (el && el.style) el.style[k] = v; } catch (_) {}
}

function isInside(node, target) {
  if (!node || !target) return false;
  try { if (typeof node.contains === 'function' && node.contains(target)) return true; } catch (_) {}
  var cur = target;
  while (cur) {
    if (cur === node) return true;
    cur = cur.parentNode || cur.parent || cur.parentElement || null;
  }
  return false;
}

export function mountQuotaPanel(opts) {
  var o = opts || {};
  var doc = o.doc || (typeof document !== 'undefined' ? document : null);
  var fetchImpl = o.fetchImpl ||
    (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function'
      ? globalThis.fetch.bind(globalThis) : null);
  var quotaUrl = o.quotaUrl || '/api/quota';
  var headersFn = typeof o.authHeaders === 'function' ? o.authHeaders : defaultAuthHeaders;
  var storeRef = o.store || defaultStore;
  var nowFn = typeof o.now === 'function' ? o.now : function () { return Date.now(); };
  var setInt = typeof o.setInterval === 'function'
    ? o.setInterval : function (fn, ms) { return setInterval(fn, ms); };
  var clearInt = typeof o.clearInterval === 'function'
    ? o.clearInterval : function (id) { clearInterval(id); };

  function findOrMake(id, tag) {
    var el = doc && typeof doc.getElementById === 'function' ? doc.getElementById(id) : null;
    if (!el && doc && typeof doc.createElement === 'function') {
      el = doc.createElement(tag);
      try { el.id = id; } catch (_) {}
      try { setAttr(el, 'id', id); } catch (_) {}
      if (doc.body && typeof doc.body.appendChild === 'function') doc.body.appendChild(el);
    }
    return el;
  }

  var tg = doc ? findOrMake('quotaToggle', 'button') : null;
  var panel = doc ? findOrMake('quotaPanel', 'div') : null;
  var basePanelCls = (panel && panel.className) || 'panel';
  var baseTgCls = (tg && tg.className) || '';
  var cleanups = [];
  var pollTimer = null;
  var inFlight = null;
  var destroyed = false;

  var state = {
    open: false,
    loading: false,
    data: null,
    error: null,
    lastFetchAt: 0,
  };

  function el(tag, cls, text) {
    var node = doc.createElement(tag);
    if (cls) addClasses(node, cls);
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function append(parent, child) {
    if (parent && child && typeof parent.appendChild === 'function') parent.appendChild(child);
  }

  function makeSvgEl(tag) {
    if (doc && typeof doc.createElementNS === 'function') {
      try { return doc.createElementNS(SVG_NS, tag); } catch (_) {}
    }
    return doc.createElement(tag);
  }

  function on(elm, type, fn) {
    if (!elm) return;
    function wrapped(ev) {
      if (ev && typeof ev === 'object') {
        if (ev.__qpHandled) return;
        try { ev.__qpHandled = true; } catch (_) {}
      }
      fn(ev);
    }
    var usedListener = false;
    try {
      if (typeof elm.addEventListener === 'function') {
        elm.addEventListener(type, wrapped, false);
        usedListener = true;
      }
    } catch (_) {}
    if (type === 'click' || !usedListener) {
      try { elm['on' + type] = wrapped; } catch (_) {}
    }
    cleanups.push(function () {
      try { if (usedListener && elm.removeEventListener) elm.removeEventListener(type, wrapped, false); } catch (_) {}
      try { if (elm['on' + type] === wrapped) elm['on' + type] = null; } catch (_) {}
    });
  }

  function renderRing() {
    if (!tg || !doc || typeof doc.createElement !== 'function') return;
    clearEl(tg);
    var plans = state.data && Array.isArray(state.data.plans) ? state.data.plans : [];
    var info = ringSectors(plans);
    var svg = makeSvgEl('svg');
    setAttr(svg, 'viewBox', '0 0 36 36');
    setAttr(svg, 'width', '26');
    setAttr(svg, 'height', '26');
    setAttr(svg, 'aria-hidden', 'true');
    if (info.mode === 'empty') {
      var emptyCircle = makeSvgEl('circle');
      setAttr(emptyCircle, 'cx', '18');
      setAttr(emptyCircle, 'cy', '18');
      setAttr(emptyCircle, 'r', String(RADIUS));
      setAttr(emptyCircle, 'fill', 'none');
      setAttr(emptyCircle, 'stroke', QUOTA_COLORS.gray);
      setAttr(emptyCircle, 'stroke-width', '4');
      setAttr(emptyCircle, 'stroke-dasharray', '2 3');
      append(svg, emptyCircle);
    } else {
      for (var i = 0; i < info.sectors.length; i++) {
        var s = info.sectors[i];
        var segLen = s.length * RING_CIRCUMFERENCE;
        var c = makeSvgEl('circle');
        setAttr(c, 'cx', '18');
        setAttr(c, 'cy', '18');
        setAttr(c, 'r', String(RADIUS));
        setAttr(c, 'fill', 'none');
        setAttr(c, 'stroke', QUOTA_COLORS[s.color] || QUOTA_COLORS.gray);
        setAttr(c, 'stroke-width', '4');
        setAttr(c, 'stroke-dasharray', (Math.round(segLen * 1000) / 1000) + ' ' +
          (Math.round((RING_CIRCUMFERENCE - segLen) * 1000) / 1000));
        setAttr(c, 'stroke-dashoffset', String(Math.round(-s.start * RING_CIRCUMFERENCE * 1000) / 1000));
        setAttr(c, 'transform', 'rotate(-90 18 18)');
        append(svg, c);
      }
    }
    append(tg, svg);

    var lines = [];
    for (var j = 0; j < plans.length; j++) {
      var p = plans[j];
      if (!p || p.kind !== 'live') continue;
      var rem = planRemainingPct(p);
      var lbl = p.label || p.provider || String(p.id || '');
      var remTxt = rem == null ? '—' : String(Math.round(rem * 10) / 10);
      lines.push(lbl + ' · 剩余 ' + remTxt + '%');
    }
    var title = lines.length ? lines.join('\n') : '订阅额度';
    try { tg.title = title; } catch (_) {}
    setAttr(tg, 'title', title);
  }

  function setOpenDom(open) {
    if (panel) {
      var pcls = open ? (basePanelCls ? basePanelCls + ' show' : 'show') : basePanelCls;
      if (open) {
        try { if (panel.classList) panel.classList.add('show'); } catch (_) {}
      } else {
        try { if (panel.classList) panel.classList.remove('show'); } catch (_) {}
      }
      try { panel.className = pcls; } catch (_) {}
      setAttr(panel, 'class', pcls);
    }
    if (tg) {
      var tcls = open ? (baseTgCls ? baseTgCls + ' on' : 'on') : baseTgCls;
      if (open) {
        try { if (tg.classList) tg.classList.add('on'); } catch (_) {}
      } else {
        try { if (tg.classList) tg.classList.remove('on'); } catch (_) {}
      }
      try { tg.className = tcls; } catch (_) {}
      setAttr(tg, 'class', tcls);
      setAttr(tg, 'aria-expanded', open ? 'true' : 'false');
      try { tg.ariaExpanded = open ? 'true' : 'false'; } catch (_) {}
    }
  }

  function stopPoll() {
    if (pollTimer != null) {
      try { clearInt(pollTimer); } catch (_) {}
      pollTimer = null;
    }
  }

  function startPoll() {
    stopPoll();
    try {
      pollTimer = setInt(function () {
        if (!destroyed && state.open) refresh(false);
      }, QUOTA_OPEN_POLL_MS);
    } catch (_) { pollTimer = null; }
  }

  function renderPanel() {
    if (!panel || !doc || typeof doc.createElement !== 'function') return;
    clearEl(panel);

    var head = el('div', 'qp-head');
    append(head, el('span', '', '订阅额度'));
    var refreshBtn = el('button', 'qp-refresh', '↻');
    try { refreshBtn.id = 'qpRefresh'; } catch (_) {}
    setAttr(refreshBtn, 'id', 'qpRefresh');
    setAttr(refreshBtn, 'type', 'button');
    setAttr(refreshBtn, 'title', '强制刷新（30 秒内回缓存）');
    try { refreshBtn.title = '强制刷新（30 秒内回缓存）'; } catch (_) {}
    on(refreshBtn, 'click', function (ev) {
      if (ev && typeof ev.stopPropagation === 'function') { try { ev.stopPropagation(); } catch (_) {} }
      refresh(true);
    });
    append(head, refreshBtn);
    append(panel, head);

    var snap = state.data;
    if (!snap) {
      if (state.error) {
        append(panel, el('div', 'qp-empty', '更新失败'));
        var retryEmpty = el('button', 'qp-retry', '重试');
        on(retryEmpty, 'click', function () { refresh(true); });
        append(panel, retryEmpty);
      } else {
        append(panel, el('div', 'qp-empty', '正在加载…'));
      }
      return;
    }

    var plans = Array.isArray(snap.plans) ? snap.plans : [];
    if (!plans.length) {
      var emptyMsg = snap.configFound === false
        ? '未找到本机 ZCode 供应商配置（仅桌面本机部署可用）'
        : (state.error ? '更新失败' : '暂无订阅额度数据');
      append(panel, el('div', 'qp-empty', emptyMsg));
    }

    for (var i = 0; i < plans.length; i++) {
      var p = plans[i];
      if (!p || typeof p !== 'object') continue;
      if (p.kind === 'link' || (p.link && !Array.isArray(p.windows))) {
        var linkBox = el('div', 'qp-link');
        var left = el('span', 'qp-link-label');
        var dot0 = el('span', 'qp-dot');
        setStyle(dot0, 'background', QUOTA_COLORS.gray);
        append(left, dot0);
        append(left, el('span', '', p.label || p.provider || ''));
        append(linkBox, left);
        var href = typeof p.link === 'string' && /^https:\/\//i.test(p.link) ? p.link : '';
        if (href) {
          var a = el('a', 'qp-link-a', '打开控制台 ↗');
          setAttr(a, 'href', href);
          setAttr(a, 'target', '_blank');
          setAttr(a, 'rel', 'noopener noreferrer');
          try { a.href = href; } catch (_) {}
          append(linkBox, a);
        }
        append(panel, linkBox);
        continue;
      }

      var colorKey = planColor(p);
      var hex = QUOTA_COLORS[colorKey] || QUOTA_COLORS.gray;
      var box = el('div', 'qp-plan');
      if (p.error) addClasses(box, 'dim');
      if (p.error) setStyle(box, 'opacity', '.4');

      var nameRow = el('div', 'qp-name');
      var dot = el('span', 'qp-dot');
      setStyle(dot, 'background', hex);
      append(nameRow, dot);
      append(nameRow, el('span', 'qp-label', p.label || p.provider || ''));
      if (p.level && String(p.label || '').indexOf(String(p.level)) < 0) {
        append(nameRow, el('span', 'qp-level', p.level));
      }
      if (p.error && p.error.message) {
        var errSpan = el('span', 'qp-err', p.error.message);
        if (p.error) setStyle(errSpan, 'opacity', '1');
        append(nameRow, errSpan);
      }
      append(box, nameRow);

      var ws = Array.isArray(p.windows) ? p.windows : [];
      for (var k = 0; k < ws.length; k++) {
        var w = ws[k];
        if (!w || typeof w !== 'object') continue;
        var row = el('div', 'qp-row');
        append(row, el('span', 'nm', w.name || w.key || ''));
        var bar = el('span', 'bar');
        var fill = el('i', '');
        var used = typeof w.usedPct === 'number' && isFinite(w.usedPct)
          ? Math.max(0, Math.min(100, w.usedPct)) : 0;
        setStyle(fill, 'display', 'block');
        setStyle(fill, 'height', '100%');
        setStyle(fill, 'width', used + '%');
        setStyle(fill, 'background', QUOTA_COLORS[quotaColor(w.remainingPct)] || QUOTA_COLORS.gray);
        append(bar, fill);
        var refNow = nowFn();
        var ref = referenceRemaining(w, refNow);
        if (ref !== null) {
          var tick = el('span', 'qp-ref');
          setStyle(tick, 'left', (100 - ref) + '%');
          var tickTitle = '匀速使用参考：此刻应剩 ' + ref + '%';
          try { tick.title = tickTitle; } catch (_) {}
          setAttr(tick, 'title', tickTitle);
          append(bar, tick);
        }
        append(row, bar);

        var rst = el('span', 'rst');
        var remVal = typeof w.remainingPct === 'number' && isFinite(w.remainingPct) ? w.remainingPct : null;
        var remText = remVal == null ? '剩余 —' : '剩余 ' + (Math.round(remVal * 10) / 10) + '%';
        append(rst, el('span', '', remText));
        if (w.status) {
          append(rst, el('span', 'qp-tag', w.status === 'rate-limited' ? '限流' : String(w.status)));
        }
        append(row, rst);
        append(box, row);

        var subText = '重置 ' + formatResetTime(w.resetsAt, refNow, undefined) +
          (w.detail ? ' · ' + String(w.detail) : '');
        var sub = el('div', 'qp-sub');
        var subSpan = el('span', '', subText);
        if (ref !== null) {
          var refCls = 'qp-ref-text';
          var refText = ' · 参考 ' + ref + '%';
          if (remVal !== null) {
            var diff = Math.round((remVal - ref) * 10) / 10;
            var deltaText = '';
            if (Math.abs(diff) <= 0.5) {
              deltaText = '接近参考';
            } else if (diff > 0.5) {
              deltaText = '领先 ' + fmtRefDelta(diff) + ' 个点';
              refCls += ' qp-ref-good';
            } else if (diff >= -15) {
              deltaText = '落后 ' + fmtRefDelta(-diff) + ' 个点';
              refCls += ' qp-ref-mid';
            } else {
              deltaText = '落后 ' + fmtRefDelta(-diff) + ' 个点';
              refCls += ' qp-ref-warn';
            }
            refText += '（' + deltaText + '）';
          }
          append(subSpan, el('span', refCls, refText));
        }
        append(sub, subSpan);
        append(box, sub);
      }
      if (p.note) append(box, el('div', 'qp-note', p.note));
      append(panel, box);
    }

    var foot = el('div', 'qp-foot');
    var footText;
    if (state.error) {
      footText = '更新失败 · 显示 ' + formatClock(snap.fetchedAt, false) + ' 的数据';
    } else {
      footText = '更新于 ' + formatClock(snap.fetchedAt, true);
    }
    append(foot, el('span', '', footText));
    if (state.error) {
      var retryFoot = el('button', 'qp-retry', '重试');
      on(retryFoot, 'click', function () { refresh(true); });
      append(foot, retryFoot);
    }
    append(panel, foot);
  }

  function isStale() {
    if (!state.data) return true;
    var baseMs = 0;
    if (typeof state.data.ageSeconds === 'number' && isFinite(state.data.ageSeconds)) {
      baseMs = state.data.ageSeconds * 1000;
    }
    var elapsed = Math.max(0, nowFn() - state.lastFetchAt);
    var threshold = typeof state.data.staleAfterMs === 'number' && isFinite(state.data.staleAfterMs)
      ? state.data.staleAfterMs : QUOTA_STALE_MS;
    return (baseMs + elapsed) > Math.min(threshold, QUOTA_STALE_MS);
  }

  function safeHeaders() {
    try {
      var h = headersFn();
      return (h && typeof h === 'object') ? h : {};
    } catch (_) { return {}; }
  }

  function refresh(force) {
    if (destroyed) return Promise.resolve(state.data);
    if (inFlight) return inFlight;
    if (!fetchImpl) {
      state.error = new Error('fetch unavailable');
      renderRing();
      renderPanel();
      return Promise.resolve(null);
    }
    var wantForce = force !== false;
    var url = wantForce
      ? quotaUrl + (quotaUrl.indexOf('?') >= 0 ? '&' : '?') + 'refresh=1'
      : quotaUrl;
    state.loading = true;
    var p;
    try {
      p = Promise.resolve(fetchImpl(url, { method: 'GET', headers: safeHeaders() }));
    } catch (e) {
      p = Promise.reject(e);
    }
    inFlight = p.then(function (res) {
      if (res && typeof res.json === 'function') {
        if (res.ok === false || (typeof res.status === 'number' && res.status >= 400)) {
          throw new Error('quota http error');
        }
        return res.json();
      }
      return res;
    }).then(function (data) {
      inFlight = null;
      state.loading = false;
      if (destroyed) return data;
      if (!data || typeof data !== 'object') throw new Error('bad quota payload');
      state.data = data;
      state.error = null;
      state.lastFetchAt = nowFn();
      renderRing();
      renderPanel();
      return data;
    }).catch(function (err) {
      inFlight = null;
      state.loading = false;
      if (destroyed) return null;
      state.error = err || new Error('quota failed');
      renderRing();
      renderPanel();
      return state.data;
    });
    return inFlight;
  }

  function open() {
    if (destroyed || state.open) return;
    state.open = true;
    setOpenDom(true);
    if (isStale()) refresh(false);
    startPoll();
    renderPanel();
  }

  function close() {
    state.open = false;
    stopPoll();
    setOpenDom(false);
  }

  function toggle() {
    if (state.open) close();
    else open();
  }

  on(tg, 'click', function (ev) {
    if (ev && typeof ev.stopPropagation === 'function') { try { ev.stopPropagation(); } catch (_) {} }
    toggle();
  });
  on(panel, 'click', function (ev) {
    if (ev && typeof ev.stopPropagation === 'function') { try { ev.stopPropagation(); } catch (_) {} }
  });

  if (doc) {
    cleanups.push((function () {
      function onKey(ev) {
        if (ev && (ev.key === 'Escape' || ev.key === 'Esc')) close();
      }
      function onPointer(ev) {
        if (!state.open) return;
        var target = ev && ev.target;
        if (!isInside(panel, target) && !isInside(tg, target)) close();
      }
      try {
        if (typeof doc.addEventListener === 'function') {
          doc.addEventListener('keydown', onKey, false);
          doc.addEventListener('pointerdown', onPointer, false);
          return function () {
            try { doc.removeEventListener('keydown', onKey, false); } catch (_) {}
            try { doc.removeEventListener('pointerdown', onPointer, false); } catch (_) {}
          };
        }
      } catch (_) {}
      return function () {};
    })());
  }

  if (storeRef && typeof storeRef.on === 'function') {
    try {
      var onViewShown = function () { close(); };
      var unsub = storeRef.on('view:shown', onViewShown);
      if (typeof unsub === 'function') cleanups.push(unsub);
      else if (typeof storeRef.off === 'function') {
        cleanups.push(function () { try { storeRef.off('view:shown', onViewShown); } catch (_) {} });
      }
    } catch (_) {}
  }

  setOpenDom(false);
  renderRing();
  refresh(false);

  return {
    toggle: toggle,
    open: open,
    close: close,
    refresh: function () { return refresh(true); },
    state: state,
    destroy: function () {
      if (destroyed) return;
      close();
      destroyed = true;
      for (var i = 0; i < cleanups.length; i++) {
        try { cleanups[i](); } catch (_) {}
      }
      cleanups.length = 0;
    },
  };
}
