/* 切片 9 验收测试套件（K-120）：T-255..T-274，每编号恰好一个 ta 块。
   隔离铁律：只用 T.tmp() 临时目录、假密钥（k-test-*）、假 fetchImpl、假 window/document/定时器；
   不读真实 ZCode 供应商配置，不连真实额度接口，不访问 8081，不碰真实 paper-library/ 与 app/data/。 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  READER_WINDOW_PREFIX,
  isPaperId,
  isNoteId,
  readerWindowName,
  buildReaderUrl,
  parseReaderHref,
  resolveReaderWindowAction,
  openReaderWindow,
  installReaderLinkDelegation,
} from '../src/reader-window.js';
import {
  QUOTA_ENDPOINTS,
  QUOTA_TIMEOUT_MS,
  QUOTA_CACHE_TTL_MS,
  QUOTA_MIN_INTERVAL_MS,
  QUOTA_USER_AGENT,
  candidateConfigBases,
  discoverPlanSources,
  normalizeBigmodelBody,
  normalizeKimiBody,
  normalizeOpencodeBody,
  createQuotaClient,
} from '../quota-provider.js';
import {
  QUOTA_STALE_MS,
  QUOTA_OPEN_POLL_MS,
  QUOTA_COLORS,
  quotaColor,
  ringSectors,
  formatResetTime,
  mountQuotaPanel,
} from '../src/quota-panel.js';
import { computeAnchorBounds, buildAnchorOutlinePath } from '../src/paper-anchor-shape.js';
import * as readerPage from '../src/reader-page.js';
import { createApp } from '../server.js';
import { listenOnFetchSafePort } from './suite-server.mjs';
import { waitFor } from './helpers-paper-mig.mjs';
import {
  withFakeBrowser, makeControlledClock, mkRes, makePaper, makeAnchoredNote, drain, tick,
} from './helpers-paper-ui.mjs';

function must(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + ' 期望 ' + JSON.stringify(b) + ' 实得 ' + JSON.stringify(a));
}
function eqj(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((msg || '') + ' 期望 ' + sb + ' 实得 ' + sa);
}
function near(a, b, tol, msg) {
  const t = tol == null ? 1e-6 : tol;
  if (!Number.isFinite(Number(a)) || Math.abs(Number(a) - b) > t)
    throw new Error((msg || '') + ' 期望 ' + b + '（±' + t + '）实得 ' + a);
}

function deferred() {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function writeJson(dir, name, data) {
  fs.writeFileSync(path.join(dir, name), typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
}

function makeProviderDir(T, prefix) {
  const dir = T.tmp('s9-quota-' + prefix);
  writeJson(dir, 'credentials.json', {
    'account-provider:coding-plan:bigmodel-coding-plan': 'k-test-bigmodel',
  });
  writeJson(dir, 'provider_config.json', {
    config: {
      providerConfigRules: {
        providerRules: [
          { providerId: 'kimi-code-cn', config: { access: { apiKey: 'k-test-kimi' } } },
        ],
      },
    },
  });
  return dir;
}

const BIGMODEL_OK_BODY = {
  level: 'pro',
  data: { level: 'pro', limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 20, nextResetTime: 1798675200000 }] },
};
const KIMI_OK_BODY = {
  usages: { limit_5h: { used_ratio: 0.25, reset_time: '2026-12-28T00:00:00Z' } },
};
const OPENCODE_OK_BODY = {
  usage: { rolling: { percent: 10, resetsAt: '2026-12-28T00:00:00Z', status: 'ok' } },
};
function okRes(body) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}
function statusRes(status, body) {
  return {
    ok: status >= 200 && status < 300, status,
    json: async () => body || {}, text: async () => JSON.stringify(body || {}),
  };
}

/* 假窗口句柄：href 可设可读（或抛错），记录 open/replace/focus/close/hash */
function makeFakeHandle(initHref) {
  const calls = { replace: [], focus: 0, close: 0 };
  const h = {
    closed: false,
    calls,
    _hash: '',
    location: {
      href: initHref === undefined ? 'about:blank' : initHref,
      origin: (() => { try { return new URL(initHref).origin; } catch (_) { return 'http://lxp.test'; } })(),
      hash: '',
      replace(u) { calls.replace.push(u); h.location.href = u; },
    },
    focus() { calls.focus += 1; },
    close() { calls.close += 1; h.closed = true; },
  };
  return h;
}

function makeFakeWin(openImpl) {
  const opens = [];
  return {
    opens,
    open(url, target) {
      opens.push([url, target]);
      return openImpl(url, target, opens.length);
    },
  };
}

function walkFake(root, out) {
  const list = out || [];
  if (!root) return list;
  list.push(root);
  const kids = root._children || root.childNodes || [];
  for (const k of kids) walkFake(k, list);
  return list;
}
function fakeText(node) {
  if (!node) return '';
  let s = node.textContent || '';
  const kids = node._children || [];
  for (const k of kids) s += fakeText(k);
  return s;
}

/* 面板假 DOM + 假定时器（无 localStorage、无 innerHTML 依赖） */
function makePanelDom() {
  const byId = new Map();
  const docListeners = new Map();
  const createdTags = [];

  function makeEl(tag) {
    const el = {
      tagName: String(tag).toUpperCase(),
      nodeName: String(tag).toUpperCase(),
      id: '',
      className: '',
      textContent: '',
      title: '',
      style: {},
      _attrs: new Map(),
      _children: [],
      _listeners: new Map(),
      parentNode: null,
      parent: null,
      isConnected: true,
      classList: {
        add(c) { if (!el.className.split(/\s+/).includes(c)) el.className = (el.className + ' ' + c).trim(); },
        remove(c) { el.className = el.className.split(/\s+/).filter(x => x && x !== c).join(' '); },
        contains(c) { return el.className.split(/\s+/).includes(c); },
      },
      setAttribute(k, v) {
        el._attrs.set(String(k), String(v));
        if (k === 'id') el.id = String(v);
      },
      getAttribute(k) {
        if (el._attrs.has(String(k))) return el._attrs.get(String(k));
        if (k === 'class') return el.className;
        return null;
      },
      appendChild(c) {
        el._children.push(c); c.parentNode = el; c.parent = el;
        return c;
      },
      removeChild(c) {
        const i = el._children.indexOf(c);
        if (i >= 0) el._children.splice(i, 1);
        c.parentNode = null; c.parent = null;
        return c;
      },
      replaceChildren(...nodes) {
        for (const c of el._children) { c.parentNode = null; c.parent = null; }
        el._children = [];
        for (const n of nodes) el.appendChild(n);
      },
      addEventListener(type, fn) {
        if (!el._listeners.has(type)) el._listeners.set(type, []);
        el._listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const arr = el._listeners.get(type) || [];
        const i = arr.indexOf(fn);
        if (i >= 0) arr.splice(i, 1);
      },
      contains(target) {
        let cur = target;
        while (cur) { if (cur === el) return true; cur = cur.parentNode; }
        return false;
      },
    };
    return el;
  }

  const body = makeEl('body');
  const tg = makeEl('button');
  tg.id = 'quotaToggle';
  byId.set('quotaToggle', tg);
  const panel = makeEl('div');
  panel.id = 'quotaPanel';
  panel.className = 'panel';
  byId.set('quotaPanel', panel);
  body.appendChild(tg);
  body.appendChild(panel);

  const doc = {
    body,
    createdTags,
    createElement(tag) { createdTags.push(String(tag).toLowerCase()); return makeEl(tag); },
    createElementNS(_ns, tag) { createdTags.push(String(tag).toLowerCase()); return makeEl(tag); },
    getElementById(id) {
      if (byId.has(id)) return byId.get(id);
      const hit = walkFake(body).find(e => e.id === id);
      return hit || null;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = docListeners.get(type) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
  };

  function fireEl(el, type, props) {
    const ev = Object.assign({
      type, target: el, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    }, props || {});
    const handlers = (el._listeners.get(type) || []).slice();
    for (const fn of handlers) fn(ev);
    return ev;
  }
  function fireDoc(type, props) {
    const ev = Object.assign({
      type, target: doc, defaultPrevented: false,
      preventDefault() { this.defaultPrevented = true; },
      stopPropagation() {},
    }, props || {});
    for (const fn of (docListeners.get(type) || []).slice()) fn(ev);
    return ev;
  }

  const timers = new Map();
  const timerCalls = { set: [], clear: [] };
  let timerSeq = 0;
  const fakeTimers = {
    timers,
    setInterval(fn, ms) { const id = ++timerSeq; timers.set(id, { fn, ms }); timerCalls.set.push({ id, ms }); return id; },
    clearInterval(id) { timers.delete(id); timerCalls.clear.push(id); },
  };

  return { doc, body, tg, panel, fireEl, fireDoc, fakeTimers };
}

function makeFakeStore() {
  const subs = new Map();
  return {
    on(ev, fn) {
      if (!subs.has(ev)) subs.set(ev, []);
      subs.get(ev).push(fn);
      return () => this.off(ev, fn);
    },
    off(ev, fn) {
      const arr = subs.get(ev) || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    emit(ev, payload) {
      for (const fn of (subs.get(ev) || []).slice()) fn(payload);
    },
  };
}

/* 假 PDF.js 与页几何（供 T-273 renderAnchorsForPage 经真实 createPdfReader 渲染） */
function makeFakePdfjs() {
  const fakePage = {
    getViewport(v) { const s = (v && v.scale) || 1; return { width: 400 * s, height: 600 * s }; },
    render() { return { promise: Promise.resolve(), cancel() {} }; },
    streamTextContent: null,
  };
  return {
    GlobalWorkerOptions: {},
    getDocument() { return { promise: Promise.resolve({ numPages: 1, getPage: () => Promise.resolve(fakePage), destroy() {} }), destroy() {} }; },
  };
}
function boxesOf(container) {
  const scrollEl = (container._children || []).find(c => c.className === 'plr-pdf-scroll');
  if (!scrollEl) return { scrollEl: null, boxes: [] };
  return { scrollEl, boxes: scrollEl._children.filter(c => c.className === 'plr-page-box') };
}
function patchPdfDom(b) {
  const origCreate = b.doc.createElement.bind(b.doc);
  b.doc.createElement = function (tag) {
    const el = origCreate(tag);
    if (el.scrollLeft === undefined) el.scrollLeft = 0;
    if (el.scrollTop === undefined) el.scrollTop = 0;
    el.getBoundingClientRect = function () {
      const cls = String(this.className || '');
      if (/(^| )plr-pdf-scroll( |$)/.test(cls)) return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
      if (/(^| )plr-page-box( |$)/.test(cls)) {
        const w = parseFloat(this.style.width) || 0, h = parseFloat(this.style.height) || 0;
        return { left: 0, top: 0, right: w, bottom: h, width: w, height: h };
      }
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    };
    return el;
  };
}

async function startQuotaApp(T, opts) {
  const o = opts || {};
  const dataDir = T.tmp('s9-data');
  const paperLibraryRoot = T.tmp('s9-plib');
  const appOpts = {
    dataDir,
    paperLibraryRoot,
    deliverablesRoot: path.join(dataDir, 'deliverables'),
    token: o.token !== undefined ? o.token : '',
  };
  if (o.readToken !== undefined) appOpts.readToken = o.readToken;
  if (o.quota !== undefined) appOpts.quota = o.quota;
  const { app } = createApp(appOpts);
  const srv = await listenOnFetchSafePort(app);
  const base = 'http://127.0.0.1:' + srv.address().port;
  let closed = false;
  return {
    app, srv, base,
    async close() {
      if (closed) return;
      closed = true;
      try { app.locals.cleanupReanchorPlans && app.locals.cleanupReanchorPlans(); } catch (_) {}
      try { app.locals.paperEventHub && app.locals.paperEventHub.close && app.locals.paperEventHub.close(); } catch (_) {}
      try { if (srv.closeAllConnections) srv.closeAllConnections(); } catch (_) {}
      await new Promise(r => srv.close(() => r()));
    },
  };
}

async function httpGet(url, headers) {
  const r = await fetch(url, { method: 'GET', headers: headers || {} });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: r.status, headers: r.headers, text, json };
}

/* 自定义 Host 头的 node:http 请求（与 suite-server.mjs / suite-paper-library.mjs 一致模拟非回环来源） */
function httpGetWithHost(base, pathname, host, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request({
      host: u.hostname, port: u.port, path: pathname, method: 'GET', agent: false,
      headers: Object.assign({ Host: host }, headers || {}),
    }, res => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', c => { body += c; });
      res.on('end', () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) {}
        resolve({ status: res.statusCode, text: body, json, headers: res.headers });
      });
    });
    req.on('error', reject);
    req.end();
  });
}

function makeIdleChannel() {
  return {
    getState() { return { instanceId: 'inst_s9reader0001', transport: 'none' }; },
    setContext() { return true; },
    start() {}, send() { return false; }, close() {},
  };
}

function makeReadyPaperWithPdf(id, title) {
  const p = makePaper(id, title);
  p.pdfStatus = 'ready';
  p.pdf = { id: 'sha256:' + 'b'.repeat(64), filename: 's9.pdf', size: 1024, pages: 3 };
  return p;
}

function subpathsOf(d) {
  return String(d).split(/(?=M\s)/).map(s => s.trim()).filter(Boolean);
}
function pathPairs(d) {
  const nums = String(d).match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi)?.map(Number) || [];
  const out = [];
  for (let i = 0; i + 1 < nums.length; i += 2) out.push([nums[i], nums[i + 1]]);
  return out;
}

/* 契约 DC9-5 第 9 条 GauGal 式 (5)–(6) 真实 20 矩形夹具 */
const RECTS_EQ6 = [
  [0.263, 0.3155, 0.2925, 0.3337],
  [0.2763, 0.3234, 0.2925, 0.3322],
  [0.2933, 0.3155, 0.3334, 0.3337],
  [0.2933, 0.317, 0.3334, 0.3311],
  [0.338, 0.302, 0.3554, 0.3217],
  [0.338, 0.3065, 0.3473, 0.3191],
  [0.3388, 0.3342, 0.3607, 0.3469],
  [0.3388, 0.3366, 0.3607, 0.3454],
  [0.3642, 0.3155, 0.4137, 0.3337],
  [0.3642, 0.3185, 0.4137, 0.3337],
  [0.4145, 0.3155, 0.4226, 0.3337],
  [0.4543, 0.3155, 0.5797, 0.3337],
  [0.4543, 0.3185, 0.4782, 0.3337],
  [0.481, 0.317, 0.5547, 0.3356],
  [0.5435, 0.3137, 0.6053, 0.3337],
  [0.5806, 0.317, 0.5887, 0.3302],
  [0.637, 0.3155, 0.7406, 0.3337],
  [0.637, 0.3185, 0.6923, 0.3337],
  [0.6951, 0.317, 0.7298, 0.3311],
  [0.8056, 0.3155, 0.8246, 0.3337],
];

export async function run(T) {
  const ta = T.ta;

  /* ================= T-255 ================= */
  await ta('T-255 reader-window 纯函数：命名、地址编码、同源解析与同篇判定表', async () => {
    eq(READER_WINDOW_PREFIX, 'lxp-reader-');
    eq(readerWindowName('p_a'), 'lxp-reader-p_a');
    must(isPaperId('p_a') && isPaperId('p_1-2'), '合法 paperId 应通过');
    must(!isPaperId('p_') && !isPaperId('x_a') && !isPaperId('p_a/b') && !isPaperId('p_a b') && !isPaperId(null) && !isPaperId('p_a_b'),
      '非法 paperId（含下划线）应拒绝');
    must(isNoteId('pn_a') && isNoteId('pn_1-2'), '合法 noteId 应通过');
    must(!isNoteId('p_a') && !isNoteId('pn_') && !isNoteId('') && !isNoteId('pn_a_b'), '非法 noteId（含下划线）应拒绝');

    eq(buildReaderUrl('p_a'), '/reader?paper=p_a');
    eq(buildReaderUrl('p_a', 'pn_y'), '/reader?paper=p_a&note=pn_y');
    eq(buildReaderUrl('p_a', 'bad-note'), '/reader?paper=p_a', '非法 noteId 不追加');
    eq(buildReaderUrl('p_a b', 'pn_y'), '/reader?paper=' + encodeURIComponent('p_a b') + '&note=pn_y',
      'paperId 经 encodeURIComponent 编码');

    const origin = 'http://lxp.test';
    eqj(parseReaderHref('/reader?paper=p_a&note=pn_b', origin), { paperId: 'p_a', noteId: 'pn_b' });
    eqj(parseReaderHref('http://lxp.test/reader/?paper=p_a&note=bad', origin), { paperId: 'p_a', noteId: null },
      '/reader/ 尾斜杠同源也认，非法 note 归 null');
    eq(parseReaderHref('http://other.test/reader?paper=p_a', origin), null, '异源拒绝');
    eq(parseReaderHref('/app/index.html?paper=p_a', origin), null, '非 /reader 路径拒绝');
    eq(parseReaderHref('/reader?paper=nope', origin), null, '非法 paper 参数拒绝');
    eq(parseReaderHref('', origin), null);
    eqj(parseReaderHref('/reader?paper=p_a'), { paperId: 'p_a', noteId: null }, '缺省 origin 回退本页/localhost');

    const wOrigin = { location: { origin } };
    const rows = [
      ['句柄未关闭 → reuse', 'p_a', { handle: { closed: false } }, null, 'reuse'],
      ['句柄已关闭且探测 null → blocked', 'p_a', { handle: { closed: true } }, { window: null }, 'blocked'],
      ['探测 null → blocked', 'p_a', null, { window: null, href: null, threw: false }, 'blocked'],
      ['读取抛错 → fallback', 'p_a', null, { window: wOrigin, href: null, threw: true }, 'fallback'],
      ['读不到 href（null） → fallback', 'p_a', null, { window: wOrigin, href: null, threw: false }, 'fallback'],
      ['读不到 href（空串） → fallback', 'p_a', null, { window: wOrigin, href: '', threw: false }, 'fallback'],
      ['about:blank → navigate', 'p_a', null, { window: wOrigin, href: 'about:blank' }, 'navigate'],
      ['同源本篇 /reader → reuse', 'p_a', null, { window: wOrigin, href: origin + '/reader?paper=p_a' }, 'reuse'],
      ['同源本篇 /reader/ → reuse', 'p_a', null, { window: wOrigin, href: origin + '/reader/?paper=p_a&note=pn_z' }, 'reuse'],
      ['同源其他路径 → fallback', 'p_a', null, { window: wOrigin, href: origin + '/app/' }, 'fallback'],
      ['同源 /reader 但是其他 paperId → fallback', 'p_a', null, { window: wOrigin, href: origin + '/reader?paper=p_other' }, 'fallback'],
      ['异源 /reader 同 paperId → fallback', 'p_a', null, { window: wOrigin, href: 'https://evil.test/reader?paper=p_a' }, 'fallback'],
      ['异源 /reader 且 probe.window 无 location → fallback（不以 href origin 当基准）', 'p_a', null, { window: {}, href: 'https://evil.test/reader?paper=p_a', threw: false }, 'fallback'],
      ['显式 probe.origin 为当前页 origin 时异源绝对地址 → fallback', 'p_a', null, { window: {}, origin, href: 'https://evil.test/reader?paper=p_a', threw: false }, 'fallback'],
      ['paperId 非法 → fallback', 'bad-id', null, { window: wOrigin, href: origin + '/reader?paper=p_a' }, 'fallback'],
      ['paperId 含下划线 → fallback', 'p_a_b', null, { window: wOrigin, href: origin + '/reader?paper=p_a_b' }, 'fallback'],
      ['paperId 非法优先于句柄记忆 → fallback', 'bad-id', { handle: { closed: false } }, null, 'fallback'],
    ];
    for (const [label, pid, mem, probe, want] of rows) {
      eq(resolveReaderWindowAction(pid, mem, probe), want, label);
    }
  });

  /* ================= T-256 ================= */
  await ta('T-256 openReaderWindow 新窗口探测导航序列与同篇复用聚焦', async () => {
    const win = makeFakeWin(() => {
      const w = makeFakeHandle('about:blank');
      return w;
    });
    const w1 = openReaderWindow('p_seq1', null, { win });
    must(w1 && w1.location.href === '/reader?paper=p_seq1', '首次应导航到本篇阅读器地址');
    eqj(win.opens, [['', 'lxp-reader-p_seq1']], '首次只 open("", 窗口名) 一次');
    eqj(w1.calls.replace, ['/reader?paper=p_seq1'], 'navigate 只调 location.replace');

    /* 第二次同篇：记忆句柄未关闭 → 不再 open，不导航，focus 恰好一次 */
    const w2 = openReaderWindow('p_seq1', null, { win });
    eq(w2, w1, '同篇复用返回同一句柄');
    eq(win.opens.length, 1, '复用不再调 window.open');
    eq(w1.calls.replace.length, 1, '复用不重复导航');
    eq(w1.calls.focus, 1, '第二次调用 focus 恰好一次');

    /* 另一个新窗口的探测新建空白页：带合法 note 地址追加 &note=pn_y */
    const win2 = makeFakeWin(() => makeFakeHandle('about:blank'));
    const w3 = openReaderWindow('p_seq2', 'pn_y', { win: win2 });
    eqj(win2.opens, [['', 'lxp-reader-p_seq2']]);
    eqj(w3.calls.replace, ['/reader?paper=p_seq2&note=pn_y'], '带 note 的新窗口 replace 地址含 &note=pn_y');

    /* fallback 路径地址同样带编码 note */
    const win3 = makeFakeWin((url, target) => target === '_blank' ? makeFakeHandle('about:blank') : { get location() { throw new Error('cross'); } });
    const w4 = openReaderWindow('p_seq3', 'pn_z', { win: win3 });
    must(!!w4, 'fallback 返回 open 结果');
    eqj(win3.opens, [['', 'lxp-reader-p_seq3'], ['/reader?paper=p_seq3&note=pn_z', '_blank']], 'fallback open(地址, _blank) 含 note');
  });

  /* ================= T-257 ================= */
  await ta('T-257 探测命中已开同篇窗口：聚焦不重载与 hash/goto 就地定位', async () => {
    /* 记忆为空，探测到本篇阅读器 → reuse：不 replace、不设 hash、focus 一次 */
    const wProbe = makeFakeHandle('http://lxp.test/reader?paper=p_probe');
    const win1 = makeFakeWin(() => wProbe);
    const r1 = openReaderWindow('p_probe', null, { win: win1 });
    eq(r1, wProbe);
    eq(wProbe.calls.replace.length, 0, '探测到本篇阅读器不 replace');
    eq(wProbe.location.hash, '', '不带笔记不设 hash');
    eq(wProbe.calls.focus, 1, 'focus 一次');

    /* 带 note 且无 goto：设 hash 为 #note=pn_y&r=1；已有 r=2 时为 r=3，不 replace */
    const wH1 = makeFakeHandle('http://lxp.test/reader?paper=p_h1');
    openReaderWindow('p_h1', 'pn_y', { win: makeFakeWin(() => wH1) });
    eq(wH1.location.hash, '#note=pn_y&r=1');
    eq(wH1.calls.replace.length, 0);
    eq(wH1.calls.focus, 1);

    const wH2 = makeFakeHandle('http://lxp.test/reader?paper=p_h2#note=pn_old&r=2');
    wH2.location.hash = '#note=pn_old&r=2';
    openReaderWindow('p_h2', 'pn_y', { win: makeFakeWin(() => wH2) });
    eq(wH2.location.hash, '#note=pn_y&r=3', '已有 r=2 时自增为 r=3');
    eq(wH2.calls.replace.length, 0, '设 hash 成功不 replace');

    /* goto 返回 true → 不设 hash，只 focus；goto 返回 false → 设 hash */
    const wG1 = makeFakeHandle('http://lxp.test/reader?paper=p_goto1');
    const gotoArgs = [];
    openReaderWindow('p_goto1', 'pn_y', {
      win: makeFakeWin(() => wG1),
      goto(pid, nid) { gotoArgs.push([pid, nid]); return true; },
    });
    eqj(gotoArgs, [['p_goto1', 'pn_y']]);
    eq(wG1.location.hash, '', 'goto true 不设 hash');
    eq(wG1.calls.replace.length, 0);
    eq(wG1.calls.focus, 1);

    const wG2 = makeFakeHandle('http://lxp.test/reader?paper=p_goto2');
    openReaderWindow('p_goto2', 'pn_y', {
      win: makeFakeWin(() => wG2),
      goto() { return false; },
    });
    eq(wG2.location.hash, '#note=pn_y&r=1', 'goto false 回退设 hash');

    /* 设 hash 抛错 → 回退整页导航到带 note 的地址 */
    const wThrow = makeFakeHandle('http://lxp.test/reader?paper=p_throw');
    Object.defineProperty(wThrow.location, 'hash', {
      get() { return ''; },
      set() { throw new Error('hash denied'); },
      configurable: true,
    });
    openReaderWindow('p_throw', 'pn_y', { win: makeFakeWin(() => wThrow) });
    eqj(wThrow.calls.replace, ['/reader?paper=p_throw&note=pn_y'], '设 hash 抛错回退 replace');

    /* F-91：记忆句柄已 closed → 丢弃后探测；找到本篇窗口则复用聚焦 */
    const wMem = makeFakeHandle('about:blank');
    const winShared = makeFakeWin(() => wMem);
    const first = openReaderWindow('p_closedmem', null, { win: winShared });
    eq(winShared.opens.length, 1);
    wMem.closed = true;
    const wExisting = makeFakeHandle('http://lxp.test/reader?paper=p_closedmem');
    winShared.open = (u, t) => { winShared.opens.push([u, t]); return wExisting; };
    const again = openReaderWindow('p_closedmem', null, { win: winShared });
    eq(again, wExisting, 'closed 句柄丢弃后经探测找回本篇已开窗口');
    eq(wExisting.calls.focus, 1);
    eq(wExisting.calls.replace.length, 0);
    must(first !== again);
  });

  /* ================= T-258 ================= */
  await ta('T-258 窗口回退与弹窗拦截/导航失败兜底（不碰别人窗口）', async () => {
    /* 异源窗口占用名字：读 location.href 抛错 → open(地址, '_blank')，不动异源窗口 */
    let crossTouched = 0;
    const crossWin = {
      get location() { crossTouched += 1; throw new Error('cross-origin denied'); },
      focus() { crossTouched += 100; },
      close() { crossTouched += 100; },
    };
    const fallbackRet = makeFakeHandle('about:blank');
    const winCross = makeFakeWin((url, target) => target === '_blank' ? fallbackRet : crossWin);
    const rCross = openReaderWindow('p_fbcross', null, { win: winCross });
    eq(rCross, fallbackRet);
    eq(crossTouched, 1, '只探测读了 1 次 location，不碰被占用窗口');
    eqj(winCross.opens, [['', 'lxp-reader-p_fbcross'], ['/reader?paper=p_fbcross', '_blank']]);

    /* 同源非本篇页面占用名字 → fallback，不导航不关闭 */
    const otherPage = makeFakeHandle('http://lxp.test/week');
    const winSameOther = makeFakeWin((url, target) => target === '_blank' ? makeFakeHandle('about:blank') : otherPage);
    openReaderWindow('p_fbsame', null, { win: winSameOther });
    eq(otherPage.calls.replace.length, 0, '同源异页不 replace');
    eq(otherPage.calls.close, 0, '同源异页不 close');
    eq(otherPage.calls.focus, 0, '同源异页不 focus');

    /* 探测 open 返回 null（被拦截）→ blocked 返回 null，不再调第二次 open */
    const winBlocked = makeFakeWin(() => null);
    eq(openReaderWindow('p_blk', null, { win: winBlocked }), null);
    eq(winBlocked.opens.length, 1, 'blocked 不追加 _blank 调用');

    /* fallback open 返回 null → 返回 null 不抛错 */
    const winFallbackNull = makeFakeWin((u, target) => target === '_blank' ? null : makeFakeHandle('http://lxp.test/other'));
    eq(openReaderWindow('p_fbnull', null, { win: winFallbackNull }), null);

    /* navigate replace 抛错 → 调用 close() 关闭自己新建的空白窗口并返回 null，不记句柄 */
    const badBlank = makeFakeHandle('about:blank');
    badBlank.location.replace = function () { throw new Error('replace failed'); };
    const winBadNav = makeFakeWin((url) => url === '' ? badBlank : fallbackRet);
    eq(openReaderWindow('p_badnav', null, { win: winBadNav }), null);
    eq(badBlank.calls.close, 1, 'replace 抛错应 close 自己新建的空白窗口');

    /* 没有 window.open → 返回 null；open 自身抛错也不外抛 */
    eq(openReaderWindow('p_nowopen', null, { win: {} }), null);
    eq(openReaderWindow('p_badopen', null, { win: { open() { throw new Error('boom'); } } }), null);

    /* 同源基准为调用方 win.origin：异源 /reader 即使 href 可读也不判 reuse、不碰异源句柄、不记记忆 */
    const evilHandle = {
      closed: false,
      touches: { replace: 0, hash: 0, focus: 0, close: 0 },
      location: {
        href: 'https://evil.test/reader?paper=p_orig',
        origin: 'https://evil.test',
        hash: '',
        replace() { evilHandle.touches.replace += 1; },
      },
      focus() { evilHandle.touches.focus += 1; },
      close() { evilHandle.touches.close += 1; },
    };
    Object.defineProperty(evilHandle.location, 'hash', {
      get() { return ''; },
      set() { evilHandle.touches.hash += 1; },
      configurable: true,
    });
    const crossBlankRet = makeFakeHandle('about:blank');
    const crossOpens = [];
    const winCrossReadable = {
      location: { origin: 'http://lxp.test' },
      open(u, t) {
        crossOpens.push([u, t]);
        return t === '_blank' ? crossBlankRet : evilHandle;
      },
    };
    const rCrossReadable = openReaderWindow('p_orig', 'pn_abc', { win: winCrossReadable });
    eq(rCrossReadable, crossBlankRet, '异源可读 href 占用名字时返回 _blank 句柄');
    eqj(crossOpens, [['', 'lxp-reader-p_orig'], ['/reader?paper=p_orig&note=pn_abc', '_blank']],
      '异源可读 href 回退 open(阅读器地址, _blank)');
    eqj(evilHandle.touches, { replace: 0, hash: 0, focus: 0, close: 0 }, '不碰异源占用窗口的导航/hash/focus/close');
    /* 未把异源句柄写入记忆：下一次仍走探测回退，而不是记忆 reuse */
    openReaderWindow('p_orig', null, { win: winCrossReadable });
    eq(crossOpens.length, 4, '异源回退不记记忆句柄');

    /* 非法 paperId（含下划线）不按名字开窗，直接 fallback open(地址, _blank)；非法 noteId 忽略 */
    const invalidIdBlank = makeFakeHandle('about:blank');
    const invalidOpens = [];
    const winInvalidId = {
      open(u, t) { invalidOpens.push([u, t]); return invalidIdBlank; },
    };
    const rInv = openReaderWindow('p_a_b', 'pn_c_d', { win: winInvalidId });
    eq(rInv, invalidIdBlank);
    eqj(invalidOpens, [['/reader?paper=p_a_b', '_blank']], '带下划线 paperId 直接 _blank 新标签页，不开命名探测窗');
    openReaderWindow('p_a_b', null, { win: winInvalidId });
    eq(invalidOpens.length, 2, '非法 paperId 每次均直接 _blank（无命名探测、不记记忆）');
    eqj(invalidOpens[1], ['/reader?paper=p_a_b', '_blank']);

    const underNoteHandle = makeFakeHandle('about:blank');
    const winUnderNote = makeFakeWin(() => underNoteHandle);
    openReaderWindow('p_oknote', 'pn_c_d', { win: winUnderNote });
    eqj(underNoteHandle.calls.replace, ['/reader?paper=p_oknote'], '带下划线 noteId 不追加到阅读器地址');
  });

  /* ================= T-259 ================= */
  await ta('T-259 /reader 链接捕获委托：条件过滤、拦截放行、单订阅与卸载', async () => {
    function makeFakeDoc() {
      const listeners = new Map();
      let addCalls = 0, removeCalls = 0, lastRemoved = null;
      const doc = {
        defaultView: { location: { origin: 'http://lxp.test' } },
        get addCalls() { return addCalls; },
        get removeCalls() { return removeCalls; },
        get lastRemoved() { return lastRemoved; },
        addEventListener(type, fn, cap) {
          addCalls += 1;
          if (!listeners.has(type)) listeners.set(type, []);
          listeners.get(type).push({ fn, cap });
        },
        removeEventListener(type, fn, cap) {
          removeCalls += 1;
          lastRemoved = { fn, cap };
          const arr = listeners.get(type) || [];
          const i = arr.findIndex(x => x.fn === fn && x.cap === cap);
          if (i >= 0) arr.splice(i, 1);
        },
        dispatchClick(ev) {
          const arr = (listeners.get('click') || []).slice();
          for (const item of arr) {
            if (item.cap !== true) throw new Error('必须在捕获阶段监听 click');
            item.fn(ev);
          }
        },
      };
      return doc;
    }
    function makeAnchor(href) {
      return { tagName: 'A', getAttribute: k => (k === 'href' ? href : null), parentNode: null };
    }
    function clickOn(target, extra) {
      return Object.assign({
        target, button: 0, defaultPrevented: false,
        ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
        prevented: 0,
        preventDefault() { this.prevented += 1; this.defaultPrevented = true; },
      }, extra || {});
    }

    const doc = makeFakeDoc();
    const openCalls = [];
    let openRet = { fakeWindow: true };
    const uninstall1 = installReaderLinkDelegation(doc, {
      goto: function fakeGoto() { return false; },
      open(pid, nid, opts) { openCalls.push([pid, nid, opts]); return openRet; },
    });
    eq(doc.addCalls, 1, '首次安装订阅一次 click');
    uninstall1();
    eq(doc.removeCalls, 1, '返回的卸载函数可注销监听');

    /* 重复安装同一 document 不重复订阅 */
    const doc2 = makeFakeDoc();
    const unA = installReaderLinkDelegation(doc2, { open: () => ({}) });
    const unB = installReaderLinkDelegation(doc2, { open: () => ({}) });
    eq(doc2.addCalls, 1, '同一 document 重复安装不重复订阅');
    unB();

    const fakeGotoFn = function fakeGoto() { return false; };
    const un = installReaderLinkDelegation(doc, {
      goto: fakeGotoFn,
      open(pid, nid, opts) { openCalls.push([pid, nid, opts]); return openRet; },
    });
    const a = makeAnchor('/reader?paper=p_x&note=pn_y');
    const innerSpan = { tagName: 'SPAN', parentNode: a };
    const ev1 = clickOn(innerSpan);
    doc.dispatchClick(ev1);
    eq(openCalls.length, 1, '普通左键点击内部子元素向上找到 A 并接管');
    eqj(openCalls[0].slice(0, 2), ['p_x', 'pn_y'], 'open 收到 (paperId, noteId)');
    eq(ev1.prevented, 1, 'open 非 null 调 preventDefault');
    eq(openCalls[0][2].goto, fakeGotoFn, 'goto 透传给 open');

    /* /reader/?paper= 前缀也接管 */
    doc.dispatchClick(clickOn(makeAnchor('/reader/?paper=p_x')));
    eq(openCalls.length, 2, '/reader/?paper= 前缀同样接管');

    /* 修饰键、中键、已阻止、非 /reader 链接一律不调 open 不阻止 */
    const negCases = [
      { ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true },
      { button: 1 }, { button: 2 }, { defaultPrevented: true },
    ];
    for (const props of negCases) {
      const ev = clickOn(makeAnchor('/reader?paper=p_x'), props);
      const before = openCalls.length;
      doc.dispatchClick(ev);
      eq(openCalls.length, before, '修饰键/非左键/已阻止不得调 open：' + JSON.stringify(props));
      eq(ev.prevented, 0, '不得 preventDefault');
    }
    for (const href of ['/other?paper=p_x', 'https://evil.test/reader?paper=p_x', '/reader?paper=bad%20id', '/reader?paper=']) {
      const ev = clickOn(makeAnchor(href));
      const before = openCalls.length;
      doc.dispatchClick(ev);
      eq(openCalls.length, before, '非目标链接不得调 open：' + href);
      eq(ev.prevented, 0);
    }

    /* open 返回 null → 不 preventDefault，让浏览器默认行为照常执行 */
    openRet = null;
    const beforeBlocked = openCalls.length;
    const evBlocked = clickOn(makeAnchor('/reader?paper=p_x&note=pn_y'));
    doc.dispatchClick(evBlocked);
    eq(openCalls.length, beforeBlocked + 1, 'open 返回 null 时仍调用了 open 尝试');
    eq(evBlocked.prevented, 0, 'open 返回 null 时不调用 preventDefault');

    /* 卸载后失效 */
    un();
    eq(doc.removeCalls, 2, '卸载移除监听');
    const beforeUn = openCalls.length;
    openRet = { ok: 1 };
    doc.dispatchClick(clickOn(makeAnchor('/reader?paper=p_x')));
    eq(openCalls.length, beforeUn, '卸载后点击不再接管');
  });

  /* ================= T-260 ================= */
  await ta('T-260 window.open 入口唯一、paper-library toast 恰好一次、main.js 接入一次', async () => {
    const srcDir = new URL('../src/', import.meta.url);
    const files = fs.readdirSync(srcDir).filter(f => f.endsWith('.js'));
    const hits = [];
    for (const f of files) {
      const src = fs.readFileSync(new URL('./' + f, srcDir), 'utf8');
      if (src.indexOf('window.open(') >= 0) hits.push(f);
    }
    must(hits.every(f => f === 'reader-window.js'), 'window.open( 只出现在 reader-window.js，实测：' + JSON.stringify(hits));
    const plbSrcCheck = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    must(plbSrcCheck.indexOf('window.open') < 0, 'paper-library.js 不再直接调用 window.open');
    must(fs.readFileSync(new URL('../src/reader-window.js', import.meta.url), 'utf8').indexOf('win.open(') >= 0,
      'reader-window.js 通过 win.open 统一开窗');

    const mainSrc = fs.readFileSync(new URL('../src/main.js', import.meta.url), 'utf8');
    must(mainSrc.indexOf('installReaderLinkDelegation(') >= 0, 'main.js 调用 installReaderLinkDelegation(');
    eq((mainSrc.match(/installReaderLinkDelegation\s*\(/g) || []).length, 1, 'main.js 只调用一次 installReaderLinkDelegation');
    must(mainSrc.indexOf('mountQuotaPanel(') >= 0, 'main.js 挂载 mountQuotaPanel');

    /* paper-library.js 的 openReaderWindow 被拦截返回 null 时 toast 恰好一次 */
    await withFakeBrowser(async (b) => {
      const paperLibrary = await import('../src/paper-library.js?slice9-t260=' + Date.now());
      b.win.open = function () { return null; };
      const plbBefore = b.body._children.filter(e => e.className === 'toast-wrap');
      eq(plbBefore.length, 0, '调用前无 toast-wrap');
      const ret = paperLibrary.openReaderWindow('p_toast_none', 'pn_toast1');
      eq(ret, null, 'openReaderWindow 被拦截时返回 null');
      const wraps = b.body._children.filter(e => e.className === 'toast-wrap');
      eq(wraps.length, 1, '只创建一个 toast-wrap');
      eq(wraps[0]._children.length, 1, '被拦截只 toast 恰好一次');
      const toastText = wraps[0]._children.map(c => fakeText(c)).join('');
      must(toastText.indexOf('浏览器拦截了新窗口') >= 0, 'toast 文案保持既有提示：' + toastText);
      eq(typeof paperLibrary.openReaderWindow, 'function', 'openReaderWindow 导出签名不变');
    });
  });

  /* ================= T-261 ================= */
  await ta('T-261 阅读器页 hashchange：就绪跳转+replaceState、未就绪补跳、容错与 T-100', async () => {
    /* 源码级 T-100 约束（去注释后无独立写方法单词、不写存储、不碰 layout/links） */
    let rSrc = fs.readFileSync(new URL('../src/reader-page.js', import.meta.url), 'utf8');
    must(!/from\s+['"]\.\/paper-library\.js['"]/.test(rSrc), '不得 import paper-library.js');
    const noComments = rSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
    must(!/\b(POST|PATCH|PUT|DELETE)\b/.test(noComments), '源码去注释后不出现独立写方法单词');
    must(!/setItem\s*\(/.test(noComments), '不得写 localStorage');
    must(!/\/(layout|links)\b/.test(noComments), '不得访问 /layout 或 /links');

    await withFakeBrowser(async (b) => {
      const paper = makeReadyPaperWithPdf('p_hashready', 'Hash Ready');
      const noteY = makeAnchoredNote(paper.id, 'pn_hashy', 'body y', { page: 2, rects: [[0.2, 0.3, 0.5, 0.35]], quote: 'qy' });
      const noteZ = makeAnchoredNote(paper.id, 'pn_hashz', 'body z', { page: 3, rects: [[0.1, 0.4, 0.4, 0.45]], quote: 'qz' });
      const notes = [noteY, noteZ];

      /* 子场景 1：阅读未就绪时 hashchange 记待办（后覆盖先），就绪后补跳一次并清空 */
      const paperGate = deferred();
      const getCalls = [];
      const goToCalls = [];
      const replaced = [];
      b.win.location = { hash: '', search: '?paper=' + paper.id };
      b.win.history = { replaceState(_s, _t, url) { replaced.push(url); } };
      const fetchImpl = function (url, init) {
        getCalls.push({ url: String(url), method: (init && init.method) || 'GET' });
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes }));
        return paperGate.promise.then(() => mkRes({ paper }));
      };
      const clock = makeControlledClock(5000);
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const ctl = readerPage.createReaderPageController({
        root, search: '?paper=' + paper.id, win: b.win, doc: b.doc,
        fetchImpl, channel: makeIdleChannel(),
        pdfFactory: () => ({
          setAnchors() {}, goToPage() {}, goToAnchor(a) { goToCalls.push(a); return true; },
          getVisibleAnchors() { return []; }, clearSelection() {}, destroy() {},
        }),
        toastFn() {}, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        const startP = ctl.start();
        await drain(4);
        eq(ctl.getState().pageState, 'booting', 'paper 未返回前处于 booting');
        b.win.location.hash = '#note=pn_hashz&r=1';
        b.emitWin('hashchange');
        b.win.location.hash = '#note=pn_hashy&r=2';
        b.emitWin('hashchange');
        eq(goToCalls.length, 0, '未就绪时不立即 goToAnchor');

        paperGate.resolve(true);
        await startP;
        await drain(10);
        eq(ctl.getState().pageState, 'reading', '进入 reading');
        eq(goToCalls.length, 1, '就绪后只补跳一次（后到的覆盖先到的）');
        eq(goToCalls[0].noteId, 'pn_hashy');
        eq(goToCalls[0].page, 2);
        eqj(goToCalls[0].rects, noteY.anchor.rects, 'goToAnchor 收到该笔记锚点 rects');
        eq(replaced[replaced.length - 1], '/reader?paper=p_hashready&note=pn_hashy', '跳转后 replaceState 带 note 地址');
        await drain(8);
        eq(goToCalls.length, 1, 'pendingHashNoteId 已清空不重复补跳');
        eq(getCalls.length, 2, '启动仍恰好 2 个请求');
        must(getCalls.every(c => c.method === 'GET'), '阅读器全部只发 GET');

        /* 子场景 2：阅读已就绪时 hashchange 立即跳转 */
        b.win.location.hash = '#note=pn_hashz&r=3';
        b.emitWin('hashchange');
        eq(goToCalls.length, 2, '就绪时立即跳转');
        eq(goToCalls[1].noteId, 'pn_hashz');
        eq(goToCalls[1].page, 3);
        eqj(goToCalls[1].rects, noteZ.anchor.rects);
        eq(replaced[replaced.length - 1], '/reader?paper=p_hashready&note=pn_hashz');

        /* 子场景 3：笔记 id 不在列表 / hash 不合法 → 忽略不抛错 */
        const badHashes = ['#note=pn_notexist', '#note=bad!id', '#foo=pn_hashy', '#note=', '#'];
        for (const h of badHashes) {
          b.win.location.hash = h;
          b.emitWin('hashchange');
        }
        eq(goToCalls.length, 2, '非法/不存在 note 不调 goToAnchor');
        eq(replaced.length, 2, '未跳转不 replaceState');
      } finally {
        ctl.destroy();
      }
      eq(clock.pending(), 0, 'destroy 后无残留定时器');

      /* 子场景 4：window.addEventListener 不存在 → 构造与销毁不抛错 */
      const bareWin = { location: { hash: '#note=pn_hashy' } };
      let ctl2 = null;
      ctl2 = readerPage.createReaderPageController({
        root: b.doc.createElement('div'), doc: b.doc, win: bareWin,
        search: '?paper=' + paper.id, fetchImpl: () => Promise.resolve(mkRes({ paper })),
        channel: makeIdleChannel(),
        pdfFactory: () => ({ setAnchors() {}, goToPage() {}, goToAnchor() {}, getVisibleAnchors() { return []; }, destroy() {} }),
        toastFn() {},
      });
      must(!!ctl2, '无 addEventListener 的 win 也能创建控制器');
      ctl2.destroy();

      /* 子场景 5：pageState 已为 reading 但首批笔记仍在请求中时收到 hash → 记待办不丢弃，笔记到达后补跳后到的 hash */
      const notesGate5 = deferred();
      const goToCalls5 = [];
      const replaced5 = [];
      b.win.location = { hash: '', search: '?paper=' + paper.id + '&note=pn_hashy' };
      b.win.history = { replaceState(_s, _t, url) { replaced5.push(url); } };
      const fetch5 = function (url) {
        if (/\/notes$/.test(String(url))) return notesGate5.promise.then(() => mkRes({ notes }));
        return Promise.resolve(mkRes({ paper }));
      };
      const clock5 = makeControlledClock(6000);
      const root5 = b.doc.createElement('div');
      b.body.appendChild(root5);
      const ctl5 = readerPage.createReaderPageController({
        root: root5, search: '?paper=' + paper.id + '&note=pn_hashy', win: b.win, doc: b.doc,
        fetchImpl: fetch5, channel: makeIdleChannel(),
        pdfFactory: () => ({
          setAnchors() {}, goToPage() {}, goToAnchor(a) { goToCalls5.push(a); return true; },
          getVisibleAnchors() { return []; }, clearSelection() {}, destroy() {},
        }),
        toastFn() {}, now: clock5.now, setTimeout: clock5.setTimeout, clearTimeout: clock5.clearTimeout,
      });
      try {
        const startP5 = ctl5.start();
        await drain(4);
        eq(ctl5.getState().pageState, 'reading', '首批笔记未返回时 pageState 已为 reading');
        eq(ctl5.getState().notesCount, 0, '首批笔记未返回时 state.notes 尚为空');
        b.win.location.hash = '#note=pn_hashz&r=5';
        b.emitWin('hashchange');
        eq(goToCalls5.length, 0, '笔记未加载前不拿空列表误判跳转');
        notesGate5.resolve(true);
        await startP5;
        await drain(10);
        must(goToCalls5.length >= 1, '笔记就绪后补跳待办 hash');
        eq(goToCalls5[goToCalls5.length - 1].noteId, 'pn_hashz', '笔记到达后最终补跳后到的 hash 笔记（不被空列表丢弃）');
        eq(replaced5[replaced5.length - 1], '/reader?paper=p_hashready&note=pn_hashz', '补跳后 replaceState 到后到的 note');
        const settled5 = goToCalls5.length;
        await drain(8);
        eq(goToCalls5.length, settled5, '补跳后 pendingHashNoteId 清空不重复跳');
      } finally {
        ctl5.destroy();
      }
      eq(clock5.pending(), 0, '子场景 5 destroy 后无残留定时器');

      /* 子场景 6：首批笔记请求失败时保留加载期记下的 pendingHashNoteId，点击重试成功后补跳 */
      const notesGate6 = deferred();
      const goToCalls6 = [];
      const replaced6 = [];
      let notesFail6 = true;
      b.win.location = { hash: '', search: '?paper=' + paper.id };
      b.win.history = { replaceState(_s, _t, url) { replaced6.push(url); } };
      const fetch6 = function (url) {
        if (/\/notes$/.test(String(url))) {
          if (notesFail6) return notesGate6.promise;
          return Promise.resolve(mkRes({ notes }));
        }
        return Promise.resolve(mkRes({ paper }));
      };
      const clock6 = makeControlledClock(7000);
      const root6 = b.doc.createElement('div');
      b.body.appendChild(root6);
      const ctl6 = readerPage.createReaderPageController({
        root: root6, search: '?paper=' + paper.id, win: b.win, doc: b.doc,
        fetchImpl: fetch6, channel: makeIdleChannel(),
        pdfFactory: () => ({
          setAnchors() {}, goToPage() {}, goToAnchor(a) { goToCalls6.push(a); return true; },
          getVisibleAnchors() { return []; }, clearSelection() {}, destroy() {},
        }),
        toastFn() {}, now: clock6.now, setTimeout: clock6.setTimeout, clearTimeout: clock6.clearTimeout,
      });
      try {
        const startP6 = ctl6.start();
        await drain(4);
        b.win.location.hash = '#note=pn_hashz&r=6';
        b.emitWin('hashchange');
        eq(goToCalls6.length, 0, '笔记未返回前不立即跳转');
        notesGate6.reject(new Error('notes load failed'));
        await startP6;
        await drain(8);
        eq(goToCalls6.length, 0, '首批笔记失败后仍不跳转');
        const retryBtn = walkFake(root6).find(el => el.className === 'rdr-retry');
        must(!!retryBtn, '首批笔记失败后显示重试按钮');
        notesFail6 = false;
        retryBtn.onclick();
        await drain(10);
        eq(goToCalls6.length, 1, '重试加载成功后补跳此前挂起的 hash 笔记一次');
        eq(goToCalls6[0].noteId, 'pn_hashz');
        eq(replaced6[replaced6.length - 1], '/reader?paper=p_hashready&note=pn_hashz', '重试补跳后 replaceState 到目标 note');
      } finally {
        ctl6.destroy();
      }
      eq(clock6.pending(), 0, '子场景 6 destroy 后无残留定时器');
    });
  });

  /* ================= T-262 ================= */
  await ta('T-262 密钥发现优先级/去重/enc 跳过、空配置与快照零密钥零路径泄露', async () => {
    const dir = T.tmp('s9-discover');
    writeJson(dir, 'credentials.json', {
      /* enc: 放在前面也要被跳过，取到后面的明文 bigmodel */
      'account-provider:coding-plan:bigmodel-enc': 'enc:should-be-skipped',
      'account-provider:coding-plan:bigmodel-main': 'k-test-bigmodel',
      'other-key': 'k-test-unrelated',
    });
    writeJson(dir, 'provider_config.json', {
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: 'kimi-code', config: { access: { apiKey: 'k-test-kimi-lowprio' } } },
            { providerId: 'kimi-code-cn', config: { access: { apiKey: 'k-test-kimi-cn' } } },
            { providerId: 'opencode-go-chat', config: { access: { apiKey: 'k-test-oc-shared' } } },
            { providerId: 'opencode-go-chat-dup', config: { access: { apiKey: 'k-test-oc-shared' } } },
            { providerId: 'opencode-go-other', config: { access: { apiKey: 'k-test-oc-2' } } },
            { providerId: 'opencode-go-enc', config: { access: { apiKey: 'enc:skip' } } },
            { providerId: 'qwen-coding-plan', config: { access: { apiKey: 'k-test-qwen-key' } } },
          ],
        },
      },
    });
    writeJson(dir, 'config.json', {
      provider: { 'builtin:zai-coding-plan': { options: { apiKey: 'k-test-zai-config' } } },
    });

    const sources = await discoverPlanSources({ configDirs: [dir], env: {}, homeDir: T.tmp('s9-home') });
    const ids = sources.map(s => s.id);
    eq(ids.filter(id => id === 'bigmodel').length, 1, '智谱最多一个 bigmodel 计划');
    const bm = sources.find(s => s.id === 'bigmodel');
    eq(bm.apiKey, 'k-test-bigmodel', 'credentials 明文优先且跳过 enc:，config.json zai 不重复建计划');
    eq(bm.host, QUOTA_ENDPOINTS.bigmodelHosts.bigmodel);
    const km = sources.find(s => s.id === 'kimi');
    eq(km.apiKey, 'k-test-kimi-cn', 'Kimi 按 kimi-code-cn > kimi-code 优先级取第一条');
    const oc = sources.filter(s => s.id.startsWith('opencode:'));
    eq(oc.length, 2, '相同密钥的 opencode-go-* 合并，不同密钥各一条');
    eq(oc[0].id, 'opencode:opencode-go-chat', '同密钥合并保留先出现的 id');
    eq(oc[0].apiKey, 'k-test-oc-shared');
    eq(oc[1].id, 'opencode:opencode-go-other');
    // 2026-12-27 切片 10 契约修订（0A D-74 / DC10-1）：去 Qwen，不再产生 qwen 或非 live 来源
    must(!sources.some(s => s.id === 'qwen' || s.kind !== 'live'), '去 Qwen 后来源全部 live 且无 qwen');

    /* config.json 兜底：credentials 无 bigmodel 明文时取 zai-coding-plan，host 为 api.z.ai */
    const dir2 = T.tmp('s9-discover-zai');
    writeJson(dir2, 'config.json', {
      provider: { 'builtin:zai-coding-plan': { options: { apiKey: 'k-test-zai-only' } } },
    });
    const s2 = await discoverPlanSources({ configDirs: [dir2], env: {}, homeDir: T.tmp('s9-home2') });
    eq(s2.length, 1);
    eq(s2[0].id, 'bigmodel');
    eq(s2[0].apiKey, 'k-test-zai-only');
    eq(s2[0].host, 'https://api.z.ai');

    /* candidateConfigBases：configDirs 非空原样返回；环境变量候选去重保序 */
    eqj(await candidateConfigBases({ configDirs: [dir, dir2] }), [dir, dir2]);
    const cb = await candidateConfigBases({
      configDirs: [], env: { ZCODE_DATA_BASE_DIR: '/tmp/zbase', ZCODE_PERSONAL_PROVIDER_CONFIG_FILE: '/tmp/pc/provider_config.json' },
      homeDir: '/tmp/home-none', readJsonFile: async () => { throw new Error('no setting.json'); },
    });
    eq(cb[0], path.dirname('/tmp/pc/provider_config.json'), 'ZCODE_PERSONAL_PROVIDER_CONFIG_FILE 所在目录最前');
    must(cb.includes(path.join('/tmp/zbase', '.zcode', 'v2')) && cb.includes(path.join('/tmp/zbase', 'v2')),
      'ZCODE_DATA_BASE_DIR 两候选：' + JSON.stringify(cb));

    /* 目录全空 → configFound:false、plans:[]；坏 JSON 文件只跳过不报错 */
    const emptyDir = T.tmp('s9-empty-cfg');
    const cEmpty = createQuotaClient({ configDirs: [emptyDir], env: {}, homeDir: T.tmp('s9-home3'), fetchImpl: () => { throw new Error('不应外呼'); } });
    const sEmpty = await cEmpty.snapshot({});
    eq(sEmpty.configFound, false);
    eqj(sEmpty.plans, []);

    const dirBad = T.tmp('s9-bad-json');
    writeJson(dirBad, 'provider_config.json', '{ broken json ');
    writeJson(dirBad, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bigmodel' });
    const cBad = createQuotaClient({
      configDirs: [dirBad], env: {}, homeDir: T.tmp('s9-home4'),
      fetchImpl: async () => okRes(BIGMODEL_OK_BODY),
    });
    const sBad = await cBad.snapshot({});
    eq(sBad.configFound, true, 'credentials.json 可读则 configFound 为 true');
    eq(sBad.plans.length, 1);
    eq(sBad.plans[0].error, null);

    /* 快照 JSON 不含任何假密钥子串、临时目录路径或本机用户目录 */
    const cFull = createQuotaClient({
      configDirs: [dir], env: {}, homeDir: T.tmp('s9-home5'),
      fetchImpl: async (url) => url.includes('bigmodel') ? okRes(BIGMODEL_OK_BODY) : url.includes('kimi') ? okRes(KIMI_OK_BODY) : okRes(OPENCODE_OK_BODY),
    });
    const snap = await cFull.snapshot({});
    const ser = JSON.stringify(snap);
    for (const needle of ['k-test-', 'enc:', dir, os.homedir()]) {
      must(ser.indexOf(needle) < 0, 'snapshot 不得泄露敏感串：' + needle);
    }
    // 2026-12-27 切片 10 契约修订（0A D-74 / DC10-1）：快照 plans 无 qwen 且全部 kind === 'live'
    must(!snap.plans.some(p => p.id === 'qwen'), '快照 plans 不出现 qwen');
    must(snap.plans.every(p => p.kind === 'live'), '快照 plans 全部 kind === live');
  });

  /* ================= T-263 ================= */
  await ta('T-263 智谱/Kimi/OpenCode 三家响应归一化、跳过缺字段与 tightestUsedPct', async () => {
    const ms = 1798675200000;
    const bm = normalizeBigmodelBody({
      data: {
        level: 'pro',
        limits: [
          { type: 'TOKENS_LIMIT', unit: 3, percentage: 12.34, nextResetTime: ms },
          { type: 'TOKENS_LIMIT', unit: 6, percentage: 80, nextResetTime: ms },
          { type: 'TOKENS_LIMIT', unit: 5, percentage: 5, nextResetTime: ms },
          { type: 'TIME_LIMIT', percentage: 40, remaining: 60, usage: 100, nextResetTime: ms },
          { type: 'TOKENS_LIMIT', unit: 3 }, /* 缺 percentage → 跳过 */
          { type: 'OTHER', percentage: 10 },
          null,
        ],
      },
    });
    eq(bm.level, 'PRO', 'level 大写');
    eq(bm.windows.length, 4, '缺字段与非限额行跳过');
    eqj([bm.windows[0].key, bm.windows[0].name], ['tokens_5h', '5 小时 Token']);
    eqj([bm.windows[1].key, bm.windows[1].name], ['tokens_weekly', '每周 Token']);
    eqj([bm.windows[2].key, bm.windows[2].name], ['tokens_5', 'Token(5)']);
    eqj([bm.windows[3].key, bm.windows[3].name], ['mcp', 'MCP 工具次数']);
    eq(bm.windows[3].detail, '60 / 100', 'TIME_LIMIT detail 为 remaining / usage');
    eq(bm.windows[0].usedPct, 12.3, '保留一位小数');
    eq(bm.windows[0].remainingPct, 87.7, 'remainingPct = 100 - usedPct');
    eq(bm.windows[0].resetsAt, new Date(ms).toISOString(), '毫秒重置时间转 ISO');
    eq(bm.windows[0].status, null);
    eq(normalizeBigmodelBody({ data: {} }).level, null);

    const kimi = normalizeKimiBody({
      usages: {
        limit_5h: { used_ratio: 0.1234, reset_time: '2026-12-28T00:00:00.000Z' },
        limit_7d: { used_ratio: 0.5, reset_time: '2026-12-29T00:00:00Z' },
        limit_month_code: { used_ratio: 0, reset_time: null },
        limit_month_total: { used_ratio: 0.955, reset_time: 'bad-time' },
        limit_missing: { used_ratio: 0.1 },
      },
      booster_wallet: { combinedMoneyLeft: { priceInCents: 12345 }, status: 'STATUS_ENABLED' },
    });
    eq(kimi.windows.length, 4, '四个窗口');
    eqj(kimi.windows.map(w => w.key), ['limit_5h', 'limit_7d', 'limit_month_code', 'limit_month_total']);
    eqj(kimi.windows.map(w => w.name), ['5 小时额度', '每周额度', '每月 Code 额度', '每月总额度']);
    eq(kimi.windows[0].usedPct, 12.3, 'used_ratio × 100 保留一位小数');
    eq(kimi.windows[1].usedPct, 50);
    eq(kimi.windows[2].usedPct, 0, '0 是合法已用比例');
    eq(kimi.windows[3].resetsAt, null, '非法 reset_time 归 null');
    eq(kimi.note, '加油包余额 ¥123.45（已启用超额自动抵扣）');
    const kimiNoBooster = normalizeKimiBody({
      usages: { limit_5h: { used_ratio: 0.2 } },
      booster_wallet: { combinedMoneyLeft: { priceInCents: 500 }, status: 'STATUS_DISABLED' },
    });
    eq(kimiNoBooster.note, '加油包余额 ¥5.00（未启用超额自动抵扣）');
    eq(normalizeKimiBody({ usages: { limit_5h: { reset_time: '2026-12-28T00:00:00Z' } } }).windows.length, 0, '缺 used_ratio 跳过');
    eq(normalizeKimiBody({}).note, null);

    const oc = normalizeOpencodeBody({
      usage: {
        rolling: { percent: 100, resetsAt: '2026-12-28T00:00:00Z', status: 'rate-limited' },
        weekly: { percent: 30, resetsAt: '2026-12-28T00:00:00Z', status: 'ok' },
        monthly: { percent: 50, status: 'ok' },
      },
    });
    eq(oc.windows.length, 3);
    eqj(oc.windows.map(w => w.key), ['rolling', 'weekly', 'monthly']);
    eqj(oc.windows.map(w => w.name), ['5 小时窗口', '每周额度', '每月额度']);
    eq(oc.windows[0].status, 'rate-limited', '非 ok status 原样保留');
    eq(oc.windows[1].status, null, 'status 为 ok 给 null');
    eq(oc.windows[2].resetsAt, null);
    eq(normalizeOpencodeBody({ usage: { rolling: { status: 'ok' } } }).windows.length, 0, '缺 percent 跳过');

    /* tightestUsedPct 取最大 usedPct，无窗口为 null（经 createQuotaClient 计划对象验证） */
    const dir = T.tmp('s9-tightest');
    writeJson(dir, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bigmodel' });
    const c1 = createQuotaClient({
      configDirs: [dir], env: {}, homeDir: T.tmp('s9-home6'),
      fetchImpl: async () => okRes({
        data: { level: 'pro', limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 12 }, { type: 'TOKENS_LIMIT', unit: 6, percentage: 77.77 }] },
      }),
    });
    const sn1 = await c1.snapshot({});
    eq(sn1.plans[0].tightestUsedPct, 77.8);
    eq(sn1.plans[0].label, '智谱 GLM Coding Plan (PRO)');
    const c2 = createQuotaClient({
      configDirs: [dir], env: {}, homeDir: T.tmp('s9-home6'),
      fetchImpl: async () => okRes({ data: { limits: [] } }),
    });
    const sn2 = await c2.snapshot({});
    eq(sn2.plans[0].tightestUsedPct, null, '无窗口 tightestUsedPct 为 null');
  });

  /* ================= T-264 ================= */
  await ta('T-264 并行外呼请求头/选项、四类错误码、计划隔离、回填与恢复清错', async () => {
    eq(QUOTA_TIMEOUT_MS, 12000);
    eq(QUOTA_USER_AGENT, 'lxp-quota/1');
    must(Object.isFrozen(QUOTA_ENDPOINTS), 'QUOTA_ENDPOINTS 冻结');

    const dir = T.tmp('s9-fetch');
    writeJson(dir, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bigmodel' });
    writeJson(dir, 'provider_config.json', {
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: 'kimi-code', config: { access: { apiKey: 'k-test-kimi' } } },
            { providerId: 'opencode-go-a', config: { access: { apiKey: 'k-test-oc-a' } } },
            { providerId: 'opencode-go-b', config: { access: { apiKey: 'k-test-oc-b' } } },
          ],
        },
      },
    });

    const keyByUrl = (url, init) => init.headers.Authorization.replace('Bearer ', '');
    let nowMs = Date.UTC(2026, 11, 27, 6, 40, 0);
    let round = 1;
    let active = 0, maxActive = 0;
    const calls = [];
    const behaviors = {
      round1: {
        'k-test-bigmodel': async () => okRes(BIGMODEL_OK_BODY),
        'k-test-kimi': async () => statusRes(401, { error: 'SENTINEL_BODY_401 k-test-kimi' }),
        'k-test-oc-a': async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token SENTINEL_BODY_JSON'); } }),
        'k-test-oc-b': async () => { throw Object.assign(new Error('aborted SENTINEL_BODY_ABORT'), { name: 'AbortError' }); },
      },
      round2: {
        'k-test-bigmodel': async () => okRes(BIGMODEL_OK_BODY),
        'k-test-kimi': async () => { throw new Error('ECONNRESET SENTINEL_BODY_NET'); },
        'k-test-oc-a': async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('bad SENTINEL_BODY_JSON2'); } }),
        'k-test-oc-b': async () => okRes(OPENCODE_OK_BODY),
      },
      round3: {
        'k-test-bigmodel': async () => statusRes(503, { msg: 'SENTINEL_BODY_503' }),
        'k-test-kimi': async () => statusRes(403, { msg: 'SENTINEL_BODY_403' }),
        'k-test-oc-a': async () => statusRes(429, { msg: 'SENTINEL_BODY_429' }),
        'k-test-oc-b': async () => okRes(OPENCODE_OK_BODY),
      },
      round4: {
        'k-test-bigmodel': async () => okRes(BIGMODEL_OK_BODY),
        'k-test-kimi': async () => okRes(KIMI_OK_BODY),
        'k-test-oc-a': async () => okRes(OPENCODE_OK_BODY),
        'k-test-oc-b': async () => okRes(OPENCODE_OK_BODY),
      },
    };
    const roundKey = () => 'round' + round;
    const fetchImpl = async (url, init) => {
      active += 1;
      if (active > maxActive) maxActive = active;
      calls.push({ url: String(url), init });
      try {
        await new Promise(r => setTimeout(r, 5));
        const key = keyByUrl(url, init);
        return await behaviors[roundKey()][key]();
      } finally {
        active -= 1;
      }
    };

    const client = createQuotaClient({ fetchImpl, configDirs: [dir], env: {}, homeDir: T.tmp('s9-home-f'), now: () => nowMs });
    const s1 = await client.snapshot({});
    eq(s1.refreshed, true);
    eq(maxActive, 4, '一轮内各计划并行发出（并发峰值 4）');
    eq(calls.length, 4);
    for (const c of calls) {
      must(c.url.startsWith('https://open.bigmodel.cn') || c.url.startsWith('https://api.kimi.com') || c.url.startsWith('https://opencode.ai'),
        '请求 URL 只取常量接口地址：' + c.url);
      must(!c.url.includes('k-test-'), 'URL 不含密钥');
      eq(c.init.headers.Authorization, 'Bearer ' + c.init.headers.Authorization.slice(7), 'Bearer 前缀格式');
      must(/^Bearer k-test-/.test(c.init.headers.Authorization), 'Authorization 头带假密钥');
      eq(c.init.headers.Accept, 'application/json');
      eq(c.init.headers['User-Agent'], 'lxp-quota/1');
      eq(c.init.redirect, 'manual');
      must(c.init.signal && typeof c.init.signal.aborted === 'boolean', '带 AbortSignal');
    }
    const p1 = Object.fromEntries(s1.plans.map(p => [p.id, p]));
    eq(p1['bigmodel'].error, null, '一个计划失败不影响其余计划（bigmodel 成功）');
    eq(p1['kimi'].error.code, 'http_401');
    eq(p1['opencode:opencode-go-a'].error.code, 'bad_json');
    eq(p1['opencode:opencode-go-b'].error.code, 'timeout');
    eqj(p1['kimi'].windows, [], '从未成功且失败 windows 为空数组');
    eq(p1['kimi'].asOf, null);

    /* 第二轮：kimi 网络错误回填上次成功（先在第 1.5 轮让 kimi 成功一次） */
    nowMs += 61000;
    round = 4; /* 先全部成功一轮，给 kimi 留下成功缓存 */
    const sOk = await client.snapshot({});
    const kimiGood = sOk.plans.find(p => p.id === 'kimi');
    eq(kimiGood.error, null);
    must(kimiGood.windows.length > 0, 'kimi 先有成功数据');
    const bigmodelGood = sOk.plans.find(p => p.id === 'bigmodel');
    eq(bigmodelGood.error, null, '上一轮失败后再成功 error 清空');

    nowMs += 61000;
    round = 2; /* kimi 网络错误；oc-a bad_json；oc-b 成功；bigmodel 成功 */
    const s2 = await client.snapshot({});
    const p2 = Object.fromEntries(s2.plans.map(p => [p.id, p]));
    eq(p2['kimi'].error.code, 'network', '网络错误归 network');
    eqj(p2['kimi'].windows, kimiGood.windows, '本次失败但以前成功过：windows 回填上次成功数据');
    eq(p2['kimi'].asOf, kimiGood.asOf, 'asOf 保持上次成功时间');
    eq(p2['opencode:opencode-go-a'].error.code, 'bad_json');
    eq(p2['opencode:opencode-go-b'].error, null);

    nowMs += 61000;
    round = 3; /* http_5xx / http_403 / http_429 */
    const s3 = await client.snapshot({});
    const p3 = Object.fromEntries(s3.plans.map(p => [p.id, p]));
    eq(p3['bigmodel'].error.code, 'http_5xx');
    eq(p3['kimi'].error.code, 'http_403');
    eq(p3['opencode:opencode-go-a'].error.code, 'http_429');
    must(p3['bigmodel'].windows.length > 0, 'bigmodel 503 也回填上次成功 windows');
    const ser3 = JSON.stringify(s3);
    must(ser3.indexOf('SENTINEL_BODY') < 0, '错误信息不得拼响应正文');
    must(ser3.indexOf('k-test-') < 0 && ser3.indexOf(dir) < 0, '快照不含密钥与目录路径');

    /* 真实超时定时器路径：timeoutMs 到点 abort → timeout */
    const cTimeout = createQuotaClient({
      fetchImpl: (_url, init) => new Promise((_res, rej) => {
        init.signal.addEventListener('abort', () => rej(Object.assign(new Error('signal aborted'), { name: 'AbortError' })));
      }),
      configDirs: [dir], env: {}, homeDir: T.tmp('s9-home-t'), timeoutMs: 30,
    });
    const st = await cTimeout.snapshot({});
    eq(st.plans.find(p => p.id === 'bigmodel').error.code, 'timeout', '注入 timeoutMs 超时触发 AbortController → timeout');

    /* F-96 正文挂起超时：响应头立即 200 但 json() 永不 settle（忽略 signal），仍须 timeout、回填旧数据且不卡死单飞 */
    const bodyDir = T.tmp('s9-body-stall');
    writeJson(bodyDir, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bigmodel' });
    writeJson(bodyDir, 'provider_config.json', {
      config: { providerConfigRules: { providerRules: [{ providerId: 'kimi-code', config: { access: { apiKey: 'k-test-kimi' } } }] } },
    });
    let stallBody = false;
    let stallFetches = 0;
    const cBodyStall = createQuotaClient({
      configDirs: [bodyDir], env: {}, homeDir: T.tmp('s9-home-bs'), timeoutMs: 60, cacheTtlMs: 0, minIntervalMs: 0,
      fetchImpl: (url) => {
        const isBm = String(url).indexOf('bigmodel') >= 0;
        if (isBm && stallBody) {
          stallFetches += 1;
          return Promise.resolve({ ok: true, status: 200, json: () => new Promise(() => {}), text: () => new Promise(() => {}) });
        }
        return Promise.resolve(okRes(isBm ? BIGMODEL_OK_BODY : KIMI_OK_BODY));
      },
    });
    async function withDeadline(promise, ms, label) {
      let t = null;
      try {
        return await Promise.race([
          promise,
          new Promise((_, rej) => { t = setTimeout(() => rej(new Error(label + ' 未在 ' + ms + 'ms 内返回')), ms); }),
        ]);
      } finally {
        if (t) clearTimeout(t);
      }
    }
    const preStall = await withDeadline(cBodyStall.snapshot({}), 2000, '预热轮');
    const bmPre = preStall.plans.find(p => p.id === 'bigmodel');
    must(bmPre.error === null && bmPre.windows.length > 0, '预热轮 bigmodel 成功留下上次成功数据');
    stallBody = true;
    const tStall0 = Date.now();
    const sStall = await withDeadline(cBodyStall.snapshot({ refresh: true }), 2000, '正文挂起轮');
    const stallElapsed = Date.now() - tStall0;
    must(stallElapsed < 1500, '正文挂起在超时阈值附近返回而非永久等待：' + stallElapsed + 'ms');
    eq(stallFetches, 1, '单轮内 bigmodel 只外呼一次');
    const bmStall = sStall.plans.find(p => p.id === 'bigmodel');
    const kimiStall = sStall.plans.find(p => p.id === 'kimi');
    eq(bmStall.error && bmStall.error.code, 'timeout', '正文挂起超时归 error.code = timeout');
    eqj(bmStall.windows, bmPre.windows, '正文挂起超时回填上次成功 windows');
    eq(bmStall.asOf, bmPre.asOf, '正文挂起超时 asOf 保留上次成功时间');
    eq(kimiStall.error, null, 'bigmodel 正文挂起不影响其余订阅');
    /* inflight 已释放：恢复上游后下一轮立即成功，不被永不完成的 promise 卡死 */
    stallBody = false;
    const sRecover = await withDeadline(cBodyStall.snapshot({ refresh: true }), 2000, '恢复轮');
    const bmRec = sRecover.plans.find(p => p.id === 'bigmodel');
    eq(bmRec.error, null, '正文挂起恢复后 error 清空');
    must(bmRec.asOf !== bmStall.asOf || sRecover.refreshed === true, '恢复轮重新发起外呼而非并入卡死 inflight');
  });

  /* ================= T-265 ================= */
  await ta('T-265 缓存 TTL、强制刷新最小间隔、时钟推进与三并发单飞', async () => {
    const dir = makeProviderDir(T, 'cache');
    let nowMs = Date.UTC(2026, 11, 27, 8, 0, 0);
    let fetchCount = 0;
    const gates = [];
    let holdNextRound = false;
    const fetchImpl = async (url) => {
      fetchCount += 1;
      if (holdNextRound) {
        const g = deferred();
        gates.push(g);
        await g.promise;
      }
      return okRes(url.includes('bigmodel') ? BIGMODEL_OK_BODY : KIMI_OK_BODY);
    };
    const client = createQuotaClient({ fetchImpl, configDirs: [dir], env: {}, homeDir: T.tmp('s9-home-c'), now: () => nowMs });
    eq(QUOTA_CACHE_TTL_MS, 60000);
    eq(QUOTA_MIN_INTERVAL_MS, 30000);

    /* 三个并发调用共用一轮：fetchCount 只加 2（bigmodel + kimi）且都 refreshed:true */
    holdNextRound = true;
    const p1 = client.snapshot({ refresh: true });
    const p2 = client.snapshot({});
    const p3 = client.snapshot({ refresh: true });
    await drain(10);
    await waitFor(() => gates.length === 2, 3000);
    eq(fetchCount, 2, '三个并发调用只外呼一轮（每计划一次）');
    for (const g of gates) g.resolve(true);
    const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
    holdNextRound = false;
    must(r1.refreshed && r2.refreshed && r3.refreshed, '并入进行中一轮的请求 refreshed:true');
    eq(fetchCount, 2);

    /* 60 秒内普通请求回缓存 refreshed:false，ageSeconds 按注入时钟递增 */
    nowMs += 12_000;
    const c1 = await client.snapshot({});
    eq(c1.refreshed, false);
    eq(c1.ageSeconds, 12);
    eq(fetchCount, 2, '60 秒内普通请求不再外呼');

    /* 30 秒内 refresh:true 仍回缓存 */
    nowMs += 17_999; /* 距 round1 开始 29.999 秒 */
    const c2 = await client.snapshot({ refresh: true });
    eq(c2.refreshed, false, '30 秒内 refresh:true 回缓存');
    eq(fetchCount, 2);

    /* 拨过 30 秒（仍 < 60 秒）refresh:true 重新外呼 */
    nowMs += 2_000; /* 31.999 秒 */
    const c3 = await client.snapshot({ refresh: true });
    eq(c3.refreshed, true, '拨过 30 秒后 refresh:true 重新外呼');
    eq(fetchCount, 4);

    /* 从新轮开始拨过 59 秒普通请求仍缓存，拨过 60 秒重新外呼 */
    nowMs += 59_000;
    const c4 = await client.snapshot({});
    eq(c4.refreshed, false);
    eq(fetchCount, 4);
    nowMs += 1_000; /* 恰好满 60 秒 */
    const c5 = await client.snapshot({});
    eq(c5.refreshed, true, '拨过 60 秒普通请求重新外呼');
    eq(fetchCount, 6);
  });

  /* ================= T-266 ================= */
  await ta('T-266 GET /api/quota 200 键集/no-store/refresh 参数与客户端整体异常 503', async () => {
    const dir = makeProviderDir(T, 'http266');
    let nowMs = Date.UTC(2026, 11, 27, 9, 0, 0);
    let netCalls = 0;
    const s = await startQuotaApp(T, {
      token: '',
      quota: {
        quotaConfigDirs: [dir], quotaEnv: {}, quotaHomeDir: T.tmp('s9-home-h266'),
        quotaNow: () => nowMs,
        quotaFetchImpl: async (url) => {
          netCalls += 1;
          return okRes(url.includes('bigmodel') ? BIGMODEL_OK_BODY : KIMI_OK_BODY);
        },
      },
    });
    try {
      eq(netCalls, 0, '创建应用与路由注册不触发外呼');
      const r1 = await httpGet(s.base + '/api/quota');
      eq(r1.status, 200);
      eq(r1.headers.get('cache-control'), 'no-store', '响应头 Cache-Control: no-store');
      eqj(Object.keys(r1.json).sort(), ['ageSeconds', 'configFound', 'fetchedAt', 'minIntervalMs', 'ok', 'plans', 'refreshed', 'staleAfterMs'].sort(),
        '200 出参恰好 8 个契约键');
      eq(r1.json.ok, true);
      eq(r1.json.refreshed, true);
      eq(r1.json.staleAfterMs, 60000);
      eq(r1.json.minIntervalMs, 30000);
      eq(netCalls, 2, '第一轮外呼两个 live 计划');

      const r2 = await httpGet(s.base + '/api/quota?refresh=1');
      eq(r2.json.refreshed, false, 'refresh=1 在 30 秒内回缓存');
      eq(netCalls, 2);

      nowMs += 31_000;
      const r3 = await httpGet(s.base + '/api/quota?refresh=true');
      eq(r3.json.refreshed, true, '拨过 30 秒 refresh=true 重新外呼');
      eq(netCalls, 4);

      nowMs += 10_000;
      const r4 = await httpGet(s.base + '/api/quota');
      eq(r4.json.refreshed, false, '普通请求 60 秒内回缓存');
      eq(r4.json.ageSeconds, 10);
      eq(netCalls, 4);

      must(r1.text.indexOf('k-test-') < 0 && r1.text.indexOf(dir) < 0 && r3.text.indexOf('k-test-') < 0,
        'HTTP 正文搜不到假密钥与临时目录路径');

      /* 客户端整体 reject → 503 quota_unavailable，不带细节 */
      s.app.locals.quotaClient = {
        snapshot: async () => { throw new Error('internal boom with k-test-bigmodel at ' + dir); },
      };
      const r5 = await httpGet(s.base + '/api/quota');
      eq(r5.status, 503);
      eqj(r5.json, { error: 'quota_unavailable', message: '订阅额度暂不可用' });
      must(r5.text.indexOf('k-test-') < 0 && r5.text.indexOf(dir) < 0 && r5.text.indexOf('boom') < 0, '503 不带内部细节');
    } finally {
      await s.close();
    }
  });

  /* ================= T-267 ================= */
  await ta('T-267 /api/quota 与 /api/attachments 同鉴权（回环免令牌/远端 READ_TOKEN/TOKEN）与 /api/agent 清单', async () => {
    const dir = makeProviderDir(T, 'auth');
    const makeQ = () => ({
      quotaConfigDirs: [dir], quotaEnv: {}, quotaHomeDir: T.tmp('s9-home-auth'),
      quotaFetchImpl: async (url) => okRes(url.includes('bigmodel') ? BIGMODEL_OK_BODY : KIMI_OK_BODY),
    });

    const openSrv = await startQuotaApp(T, { token: '', quota: makeQ() });
    try {
      eq((await httpGet(openSrv.base + '/api/quota')).status, 200, '无令牌配置时回环 200');
      eq((await httpGet(openSrv.base + '/api/attachments?taskId=1')).status, 200);
    } finally {
      await openSrv.close();
    }

    const authSrv = await startQuotaApp(T, { token: 's9-tok-full-9', readToken: 's9-tok-read-9', quota: makeQ() });
    try {
      const pairs = [
        ['无令牌', {}],
        ['READ_TOKEN', { Authorization: 'Bearer s9-tok-read-9' }],
        ['TOKEN', { Authorization: 'Bearer s9-tok-full-9' }],
      ];
      const expected = [401, 200, 200];
      for (let i = 0; i < pairs.length; i++) {
        const [label, extraH] = pairs[i];
        const rq = await httpGetWithHost(authSrv.base, '/api/quota', 'lxp-remote.example', extraH);
        const ra = await httpGetWithHost(authSrv.base, '/api/attachments?taskId=1', 'lxp-remote.example', extraH);
        eq(rq.status, expected[i], '远端模拟 /api/quota ' + label + ' 状态');
        eq(rq.status === 401, ra.status === 401, '/api/quota 与 /api/attachments 鉴权结果一致：' + label);
      }
      /* 本机带 READ_TOKEN 也按只读令牌处理但 GET 200 */
      eq((await httpGet(authSrv.base + '/api/quota', { Authorization: 'Bearer s9-tok-read-9' })).status, 200);

      const agent = await httpGet(authSrv.base + '/api/agent');
      eq(agent.status, 200);
      must(Array.isArray(agent.json.endpoints), '/api/agent 返回 endpoints 数组');
      const hit = agent.json.endpoints.find(e => e.path === '/api/quota');
      must(!!hit && hit.method === 'GET', 'GET /api/agent 清单含 /api/quota');
    } finally {
      await authSrv.close();
    }
  });

  /* ================= T-268 ================= */
  await ta('T-268 createApp quota 注入项逐项生效与惰性读配置/外呼', async () => {
    const dir = T.tmp('s9-inject');
    writeJson(dir, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bigmodel' });
    let fakeNetCalls = 0;
    let readCount = 0;
    const baseNow = Date.UTC(2026, 11, 27, 10, 0, 0);
    const fixedFetch = async (url) => {
      fakeNetCalls += 1;
      return okRes(BIGMODEL_OK_BODY);
    };
    const realRead = (p) => fs.promises.readFile(p, 'utf8').then(t => JSON.parse(t));

    const s = await startQuotaApp(T, {
      token: '',
      quota: {
        quotaConfigDirs: [dir],
        /* 故意给一个会命中别的目录的 env/homeDir，验证 quotaConfigDirs 覆盖后不做基目录探测 */
        quotaEnv: { ZCODE_DATA_BASE_DIR: T.tmp('s9-env-unused') },
        quotaHomeDir: T.tmp('s9-home-unused'),
        quotaFetchImpl: fixedFetch,
        quotaNow: () => baseNow,
        quotaTimeoutMs: 7777,
        quotaCacheTtlMs: 12345,
        quotaMinIntervalMs: 4321,
        quotaReadJsonFile: async (p) => { readCount += 1; return realRead(p); },
      },
    });
    try {
      must(s.app.locals.quotaClient && typeof s.app.locals.quotaClient.snapshot === 'function', '客户端实例挂 app.locals.quotaClient');
      eq(fakeNetCalls, 0);
      eq(readCount, 0, '创建应用后未读任何额度配置文件');

      /* 访问无关路由额度外呼与配置读取均为 0 */
      eq((await httpGet(s.base + '/api/agent/health')).status, 200);
      await httpGet(s.base + '/api/attachments?taskId=1');
      eq(fakeNetCalls, 0, '访问无关路由 quota fetchImpl 调用 0 次');
      eq(readCount, 0, '访问无关路由不读额度配置');

      const r = await httpGet(s.base + '/api/quota');
      eq(r.status, 200);
      must(fakeNetCalls > 0, '换了 quotaFetchImpl 后调的是假的 fetch');
      must(readCount > 0, '第一次 /api/quota 才读配置');
      eq(r.json.minIntervalMs, 4321, 'quotaMinIntervalMs 注入生效');
      eq(r.json.staleAfterMs, 12345, 'quotaCacheTtlMs 注入生效');
      eq(r.json.fetchedAt, new Date(baseNow).toISOString(), 'quotaNow 注入生效');
      eq(r.json.plans.length, 1, 'quotaConfigDirs 注入生效（忽略 quotaEnv 指向的空目录）');

      /* quotaTimeoutMs 注入生效：挂起请求按短超时 abort */
      const tDir = T.tmp('s9-inject-timeout');
      writeJson(tDir, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bigmodel' });
      let tNow = baseNow;
      const s2 = await startQuotaApp(T, {
        token: '',
        quota: {
          quotaConfigDirs: [tDir], quotaEnv: {}, quotaHomeDir: T.tmp('s9-home-t2'),
          quotaTimeoutMs: 25, quotaNow: () => tNow,
          quotaFetchImpl: (_u, init) => new Promise((_res, rej) => {
            init.signal.addEventListener('abort', () => rej(Object.assign(new Error('abort'), { name: 'AbortError' })));
          }),
        },
      });
      try {
        const rt = await httpGet(s2.base + '/api/quota');
        eq(rt.status, 200);
        eq(rt.json.plans[0].error.code, 'timeout', 'quotaTimeoutMs 覆盖后快速超时');
      } finally {
        await s2.close();
      }
    } finally {
      await s.close();
    }

    /* 不传 quota：路由仍注册且首次请求才调 snapshot；用桩替换客户端防止触碰真实配置 */
    const s3 = await startQuotaApp(T, { token: '' });
    try {
      must(s3.app.locals.quotaClient && typeof s3.app.locals.quotaClient.snapshot === 'function', '不传 quota 也创建客户端并注册路由');
      let snapCalls = 0;
      s3.app.locals.quotaClient = {
        async snapshot(opts) {
          snapCalls += 1;
          return {
            ok: true, fetchedAt: new Date(baseNow).toISOString(), ageSeconds: 0, staleAfterMs: 60000,
            refreshed: true, minIntervalMs: 30000, configFound: false, plans: [], _opts: opts,
          };
        },
      };
      eq(snapCalls, 0);
      eq((await httpGet(s3.base + '/api/agent/health')).status, 200);
      eq(snapCalls, 0, '无关路由不调用额度 snapshot');
      const r = await httpGet(s3.base + '/api/quota?refresh=1');
      eq(r.status, 200);
      eq(snapCalls, 1);
      eq(r.json._opts.refresh, true);
    } finally {
      await s3.close();
    }
  });

  /* ================= T-269 ================= */
  await ta('T-269 面板纯函数：quotaColor 阈值边界、ringSectors 分段/排除 link 与 formatResetTime', async () => {
    eqj(QUOTA_COLORS, { green: '#4CC38A', amber: '#E8B44A', orange: '#E8844A', red: '#E5484D', gray: '#5A6072' });
    must(Object.isFrozen(QUOTA_COLORS));
    const colorCases = [[50, 'green'], [49.9, 'amber'], [20, 'amber'], [19.9, 'orange'], [5, 'orange'], [4.9, 'red'], [null, 'gray']];
    for (const [input, want] of colorCases) eq(quotaColor(input), want, 'quotaColor(' + input + ')');

    eq(QUOTA_STALE_MS, 60000);
    eq(QUOTA_OPEN_POLL_MS, 300000);

    const live = (id, remPct, extra) => Object.assign({
      id, kind: 'live', windows: remPct == null ? [] : [{ key: 'w', usedPct: 100 - remPct, remainingPct: remPct }],
      tightestUsedPct: remPct == null ? null : 100 - remPct,
    }, extra || {});
    const plans = [
      live('p1', 80),
      { id: 'qwen', kind: 'link', link: 'https://example.test', windows: [] },
      live('p2', 40),
      live('p3', 10),
      live('p4', 2),
      live('p5', null, { windows: [], tightestUsedPct: null, error: { code: 'http_401', message: 'x' } }),
      live('p6', 30, { windows: [{ key: 'w', usedPct: 70, remainingPct: 30 }], error: { code: 'http_401', message: '旧数据' } }),
    ];
    const ring = ringSectors(plans);
    eq(ring.mode, 'ring');
    eq(ring.sectors.length, 6, '只统计 6 个 live 计划，不含 link');
    const circumference = 2 * Math.PI * 14;
    const expectedLen = (circumference - 6 * 6) / 6 / circumference;
    const gapFrac = 6 / circumference;
    near(ring.sectors[0].start, 0, 1e-9, '第一段 start 从 0（12 点方向）开始');
    for (let i = 0; i < ring.sectors.length; i++) {
      near(ring.sectors[i].length, expectedLen, 1e-9, '各段等长 (周长 - n×6)/n');
      near(ring.sectors[i].start, i * (expectedLen + gapFrac), 1e-9, '第 i 段 start 递推');
      if (i > 0) must(ring.sectors[i].start > ring.sectors[i - 1].start, 'start 严格递增');
    }
    eqj(ring.sectors.map(s => s.color), ['green', 'amber', 'orange', 'red', 'gray', 'amber'],
      '失败无旧数据 gray，失败有旧数据按旧数据着色');

    const empty = ringSectors([{ id: 'qwen', kind: 'link', windows: [] }]);
    eq(empty.mode, 'empty');
    eqj(empty.sectors, []);
    eqj(ringSectors([]), { mode: 'empty', sectors: [] });

    eq(formatResetTime(null), '—');
    eq(formatResetTime('not-a-date'), '—');
    eq(formatResetTime(''), '—');
    must(/^\d{2}-\d{2} \d{2}:\d{2}$/.test(formatResetTime('2026-12-28T04:05:00.000Z')), '有效 ISO 输出 MM-DD HH:mm');
  });

  /* ================= T-270 ================= */
  await ta('T-270 面板行为：挂载取数/开合/定时器/强制刷新/四种收起/容错保留与 XSS/空配置', async () => {
    const dom = makePanelDom();
    const store = makeFakeStore();
    let nowMs = Date.UTC(2026, 11, 27, 11, 0, 0);
    const fetches = [];
    let responder = () => ({
      ok: true, fetchedAt: new Date(nowMs).toISOString(), ageSeconds: 0, staleAfterMs: 60000,
      refreshed: true, minIntervalMs: 30000, configFound: true,
      plans: [{
        id: 'bigmodel', provider: '智谱 GLM Coding Plan', label: 'GLM 甲', kind: 'live',
        windows: [{ key: 'tokens_5h', name: '5 小时 Token', usedPct: 20, remainingPct: 80, resetsAt: '2026-12-28T00:00:00.000Z', status: null, detail: null }],
        tightestUsedPct: 20, error: null,
      }],
    });
    const fetchImpl = (url, init) => {
      fetches.push({ url: String(url), init });
      try {
        const body = responder();
        return Promise.resolve({ ok: true, status: 200, json: async () => body });
      } catch (e) {
        return Promise.reject(e);
      }
    };
    const handle = mountQuotaPanel({
      doc: dom.doc, fetchImpl, quotaUrl: '/api/quota', authHeaders: () => ({ Authorization: 'Bearer fake' }),
      store, now: () => nowMs, setInterval: dom.fakeTimers.setInterval, clearInterval: dom.fakeTimers.clearInterval,
    });
    try {
      await drain(8);
      eq(fetches.length, 1, '挂载时立即取一次');
      eq(fetches[0].url, '/api/quota', '普通取数不带 refresh=1');
      eq(dom.fakeTimers.timers.size, 0, '未展开时无定时器');

      /* 点击按钮展开：.show + aria-expanded=true + 注册 300000ms 定时器；数据新鲜不再取 */
      dom.fireEl(dom.tg, 'click');
      await drain(6);
      eq(dom.panel.className.split(/\s+/).includes('show'), true, '展开有 .show');
      eq(dom.tg.getAttribute('aria-expanded'), 'true');
      eq(fetches.length, 1, '数据未过期时打开不再取');
      eq(dom.fakeTimers.timers.size, 1, '打开后注册定时器');
      const timerEntry = Array.from(dom.fakeTimers.timers.values())[0];
      eq(timerEntry.ms, 300000, '定时器周期 300000ms');

      /* 打开期间定时器到点取一次（不带 refresh） */
      timerEntry.fn();
      await drain(8);
      eq(fetches.length, 2, '5 分钟定时器到点触发取数');
      eq(fetches[1].url, '/api/quota');

      /* 点击按钮收起 → 清定时器 */
      dom.fireEl(dom.tg, 'click');
      eq(dom.panel.className.split(/\s+/).includes('show'), false, '收起去掉 .show');
      eq(dom.tg.getAttribute('aria-expanded'), 'false');
      eq(dom.fakeTimers.timers.size, 0, '收起后没有任何定时器');

      /* 过期时打开会取 */
      nowMs += 61_000;
      handle.open();
      await drain(8);
      eq(fetches.length, 3, '数据过期时打开取一次');
      handle.close();
      eq(dom.fakeTimers.timers.size, 0);

      /* Esc 收起 */
      handle.open();
      eq(dom.fakeTimers.timers.size, 1);
      dom.fireDoc('keydown', { key: 'Escape' });
      eq(handle.state.open, false, 'Esc 收起');
      eq(dom.fakeTimers.timers.size, 0);

      /* 外部 pointerdown 收起，面板内 pointerdown 不收起 */
      handle.open();
      const insideNode = dom.panel._children[0] || dom.panel;
      dom.fireDoc('pointerdown', { target: insideNode });
      eq(handle.state.open, true, '面板内 pointerdown 不收起');
      const outside = dom.doc.createElement('div');
      dom.doc.body.appendChild(outside);
      dom.fireDoc('pointerdown', { target: outside });
      eq(handle.state.open, false, '外部 pointerdown 收起');
      eq(dom.fakeTimers.timers.size, 0);

      /* view:shown 事件收起 */
      handle.open();
      store.emit('view:shown', 'week');
      eq(handle.state.open, false, 'view:shown 收起');
      eq(dom.fakeTimers.timers.size, 0);

      /* 点击刷新带 ?refresh=1（open 状态保持） */
      handle.open();
      const refreshBtn = walkFake(dom.panel).find(e => e.className && e.className.indexOf('qp-refresh') >= 0);
      must(!!refreshBtn, '面板有刷新按钮');
      const beforeRefresh = fetches.length;
      dom.fireEl(refreshBtn, 'click');
      await drain(8);
      eq(fetches.length, beforeRefresh + 1, '点击刷新发起一次请求');
      eq(fetches[fetches.length - 1].url, '/api/quota?refresh=1', '点击刷新带 ?refresh=1');
      eq(handle.state.open, true, '刷新后面板仍保持展开');
      handle.close();

      /* 取数失败保留旧内容并提示更新失败 */
      const prevBodyText = fakeText(dom.panel);
      must(prevBodyText.indexOf('GLM 甲') >= 0, '先前成功渲染了 label');
      responder = () => { throw new Error('network down'); };
      await handle.refresh();
      await drain(6);
      const afterFailText = fakeText(dom.panel);
      must(afterFailText.indexOf('GLM 甲') >= 0, '取数失败保留旧内容');
      must(afterFailText.indexOf('更新失败') >= 0, '失败提示更新失败');

      /* 首次即失败无旧内容时显示更新失败与重试 */
      const dom2 = makePanelDom();
      const h2 = mountQuotaPanel({
        doc: dom2.doc, fetchImpl: () => Promise.reject(new Error('down first')), quotaUrl: '/api/quota',
        authHeaders: () => ({}), store: makeFakeStore(), now: () => nowMs,
        setInterval: dom2.fakeTimers.setInterval, clearInterval: dom2.fakeTimers.clearInterval,
      });
      await drain(8);
      const firstFailText = fakeText(dom2.panel);
      must(firstFailText.indexOf('更新失败') >= 0, '无旧内容失败显示更新失败');
      must(walkFake(dom2.panel).some(e => e.textContent === '重试'), '无旧内容失败显示重试按钮');
      h2.destroy();
      eq(dom2.fakeTimers.timers.size, 0);

      /* XSS：label 含 <img onerror> 不产生 img 元素，且按纯文本显示 */
      responder = () => ({
        ok: true, fetchedAt: new Date(nowMs).toISOString(), ageSeconds: 0, staleAfterMs: 60000,
        refreshed: true, minIntervalMs: 30000, configFound: true,
        plans: [{ id: 'xss', provider: 'evil', label: '<img src=x onerror="window.__s9pwn=1">', kind: 'live', windows: [] }],
      });
      await handle.refresh();
      await drain(4);
      must(!dom.doc.createdTags.includes('img'), 'createElement 从未创建 img');
      must(walkFake(dom.panel).every(e => e.tagName !== 'IMG'), '面板树内无 img 元素');
      must(fakeText(dom.panel).indexOf('<img src=x') >= 0, '恶意 label 以纯文本呈现');

      /* plans:[] 且 configFound:false → 未找到配置提示 */
      responder = () => ({
        ok: true, fetchedAt: new Date(nowMs).toISOString(), ageSeconds: 0, staleAfterMs: 60000,
        refreshed: true, minIntervalMs: 30000, configFound: false, plans: [],
      });
      await handle.refresh();
      must(fakeText(dom.panel).indexOf('未找到本机 ZCode 供应商配置') >= 0, '空配置显示未找到提示');
    } finally {
      handle.destroy();
    }
    eq(dom.fakeTimers.timers.size, 0, 'destroy 后无残留定时器');
  });

  /* ================= T-271 ================= */
  await ta('T-271 锚点轮廓全连通：单块/同行桥/20 矩形夹具/悬空/多行/对角与超阈值分离', async () => {
    const dSingle = buildAnchorOutlinePath([[0.1, 0.1, 0.3, 0.2]]);
    eq(subpathsOf(dSingle).length, 1, '单矩形输出 1 个子路径');

    /* 同一行间隙 ≤ maxGap：1 个子路径，间隙由行芯高度横条填满（上下边纵坐标等于行芯上下沿） */
    const rowA = [0.05, 0.1, 0.15, 0.2], rowB = [0.3, 0.1, 0.4, 0.2];
    const dRow = buildAnchorOutlinePath([rowA, rowB]);
    eq(subpathsOf(dRow).length, 1, '同一行间隙 ≤ maxGap 输出 1 个子路径');
    const rowPairs = pathPairs(dRow);
    must(rowPairs.some(p => p[1] === 0.1 && p[0] <= 0.15) && rowPairs.some(p => p[1] === 0.1 && p[0] >= 0.3),
      '行芯上边 y=0.1 横贯间隙');
    must(rowPairs.some(p => p[1] === 0.2 && p[0] <= 0.15) && rowPairs.some(p => p[1] === 0.2 && p[0] >= 0.3),
      '行芯下边 y=0.2 横贯间隙');

    /* GauGal 式 (5)–(6) 20 矩形夹具：恰好 1 个 M、保留上下标凸起与原始包围盒 */
    const d6 = buildAnchorOutlinePath(RECTS_EQ6);
    eq(RECTS_EQ6.length, 20, '夹具 20 个矩形');
    eq((d6.match(/M\s/g) || []).length, 1, '20 矩形夹具恰好 1 个 M：' + (d6.match(/M\s/g) || []).length);
    must(d6.includes('0.302'), '路径含 y=0.302（上标凸起）');
    must(d6.includes('0.3469'), '路径含 y=0.3469（下标凸起）');
    const pairs6 = pathPairs(d6);
    near(Math.min(...pairs6.map(p => p[0])), 0.263, 1e-9, 'x 最小 0.263');
    near(Math.max(...pairs6.map(p => p[0])), 0.8246, 1e-9, 'x 最大 0.8246');

    /* 紧几何（K-123 第 2 轮）：上标顶边只在 [0.338,0.3554]、下标底边只在 [0.3388,0.3607]，
       式 (6) 前间隙 x∈[0.7406,0.8056] 纵向范围恰为主行芯 [0.3155,0.3337]（无多余行芯高度连接条） */
    const topPts = pairs6.filter(p => Math.abs(p[1] - 0.302) < 1e-6);
    must(topPts.length >= 2 && topPts.every(p => p[0] >= 0.338 - 1e-6 && p[0] <= 0.3554 + 1e-6),
      '顶边 y=0.302 只出现在 x∈[0.338, 0.3554]：' + JSON.stringify(topPts));
    const botPts = pairs6.filter(p => Math.abs(p[1] - 0.3469) < 1e-6);
    must(botPts.length >= 2 && botPts.every(p => p[0] >= 0.3388 - 1e-6 && p[0] <= 0.3607 + 1e-6),
      '底边 y=0.3469 只出现在 x∈[0.3388, 0.3607]：' + JSON.stringify(botPts));
    const gapYs = [];
    for (let i = 1; i < 20; i++) {
      const sx = 0.7406 + (0.8056 - 0.7406) * (i / 20);
      const ys = [];
      for (let j = 0; j < pairs6.length; j++) {
        const [x1, y1] = pairs6[j], [x2, y2] = pairs6[(j + 1) % pairs6.length];
        if ((x1 <= sx && x2 > sx) || (x2 <= sx && x1 > sx)) ys.push(y1 + (y2 - y1) * ((sx - x1) / (x2 - x1)));
      }
      must(ys.length >= 2, '间隙采样线 x=' + sx + ' 与轮廓相交');
      gapYs.push(Math.min(...ys), Math.max(...ys));
    }
    near(Math.min(...gapYs), 0.3155, 1e-6, '式 (6) 前间隙纵向最小 y = 主行芯顶 0.3155');
    near(Math.max(...gapYs), 0.3337, 1e-6, '式 (6) 前间隙纵向最大 y = 主行芯底 0.3337');

    /* #quotaPanel 样式规则含 box-sizing:border-box（总宽不超出 320px） */
    const css = fs.readFileSync(new URL('../src/chrome.css', import.meta.url), 'utf8');
    const panelRule = css.match(/#quotaPanel\s*\{([^}]*)\}/);
    must(panelRule && /box-sizing\s*:\s*border-box/.test(panelRule[1]),
      '#quotaPanel 规则含 box-sizing:border-box');

    /* 悬空上下标（与行芯无交集、x 有重叠）经竖条连接仍 1 个子路径 */
    eq(subpathsOf(buildAnchorOutlinePath([[0.1, 0.2, 0.4, 0.3], [0.2, 0.05, 0.25, 0.1]])).length, 1,
      '悬空上标经竖条连接成 1 个子路径');

    /* 两行 x 有重叠的多行选择 1 个子路径 */
    eq(subpathsOf(buildAnchorOutlinePath([[0.1, 0.1, 0.4, 0.2], [0.1, 0.35, 0.4, 0.45]])).length, 1,
      '两行 x 重叠连成 1 个子路径');

    /* 对角分离（两轴都有间隙但 ≤ maxGap）经 L 形条 1 个子路径 */
    eq(subpathsOf(buildAnchorOutlinePath([[0.1, 0.1, 0.2, 0.2], [0.3, 0.3, 0.4, 0.4]])).length, 1,
      '对角分离经 L 形条连成 1 个子路径');

    /* 间隙 > maxGap 输出 2 个子路径 */
    // 2026-12-28 切片 12 DC12-3 契约修订（0A D-76）
    eq(subpathsOf(buildAnchorOutlinePath([[0.05, 0.1, 0.2, 0.2], [0.9, 0.1, 1, 0.2]])).length, 1,
      '间隙 0.7 默认全连通输出 1 个子路径（显式 maxGapRatio 仍可分离）');

    /* 空数组、null、非数组返回空串 */
    eq(buildAnchorOutlinePath([]), '');
    eq(buildAnchorOutlinePath(null), '');
    eq(buildAnchorOutlinePath('not-array'), '');
    eq(buildAnchorOutlinePath({ length: 1 }), '');

    /* 微间隙组内非行芯块不污染 reachRight：横桥须从行芯内真实右缘 0.27 连到 0.45，整体 1 个子路径且无悬空半桥 */
    const microOffset = [[0.01, 0.2, 0.27, 0.3], [0.14995, 0.3001, 0.4, 0.35], [0.45, 0.2, 0.5, 0.3]];
    const dMicro = buildAnchorOutlinePath(microOffset);
    eq(subpathsOf(dMicro).length, 1, '含行芯外微间隙兄弟块的近距三矩形连成 1 个子路径');
    const mp = pathPairs(dMicro);
    const bMicro = computeAnchorBounds(microOffset);
    for (const [x, y] of mp) {
      must(x >= bMicro[0] - 1e-6 && x <= bMicro[2] + 1e-6 && y >= bMicro[1] - 1e-6 && y <= bMicro[3] + 1e-6,
        '微间隙桥接坐标在原包围盒内：' + x + ',' + y);
    }
    /* x=0.42（0.4 右缘之后、0.45 之前的纯间隙）必须被行芯高度的横桥覆盖 */
    const sxGap = 0.42, ysGap = [];
    for (let j = 0; j < mp.length; j++) {
      const [x1, y1] = mp[j], [x2, y2] = mp[(j + 1) % mp.length];
      if ((x1 <= sxGap && x2 > sxGap) || (x2 <= sxGap && x1 > sxGap)) ysGap.push(y1 + (y2 - y1) * ((sxGap - x1) / (x2 - x1)));
    }
    must(ysGap.length >= 2, 'x=0.42 间隙采样线与横桥轮廓相交');
    near(Math.min(...ysGap), 0.2, 1e-6, 'x=0.42 横桥顶边等于行芯顶 0.2');
    near(Math.max(...ysGap), 0.3, 1e-6, 'x=0.42 横桥底边等于行芯底 0.3');

    /* 同行两块间隙单调性：gx 从 0 到 0.001（含 2e-4 阈值两侧）均连通为 1 个子路径 */
    for (const gx of [0, 0.00005, 0.0001, 0.00015, 0.0002, 0.00021, 0.001]) {
      const dGx = buildAnchorOutlinePath([[0.1, 0.1, 0.2, 0.2], [0.2 + gx, 0.1, 0.3 + gx, 0.2]]);
      eq(subpathsOf(dGx).length, 1, '同行两块间隙 gx=' + gx + ' 时连成 1 个子路径（不随间隙变小反而断开）');
    }
  });

  /* ================= T-272 ================= */
  await ta('T-272 阈值参数 opts 覆盖、入参不可变、包围盒不变量与 100 矩形性能', async () => {
    const far = [[0.05, 0.1, 0.2, 0.2], [0.9, 0.1, 1, 0.2]];
    // 2026-12-28 切片 12 DC12-3 契约修订（0A D-76）
    eq(subpathsOf(buildAnchorOutlinePath(far)).length, 1, '默认全连通为 1 子路径');
    eq(subpathsOf(buildAnchorOutlinePath(far, { maxGapRatio: 6 })).length, 2, '显式 maxGapRatio 6 保持 2 块');
    eq(subpathsOf(buildAnchorOutlinePath(far, { maxGapRatio: 20 })).length, 1, '调大 maxGapRatio 后 2 子路径变 1');

    /* minNeckRatio 控制窄重叠竖条颈宽：颈宽由 tmin = minNeckRatio × 高度中位数 决定 */
    const neckRects = [[0.1, 0.1, 0.3, 0.2], [0.28, 0.35, 0.48, 0.45]];
    const dNeckNarrow = buildAnchorOutlinePath(neckRects, { minNeckRatio: 0.1 });
    const dNeckWide = buildAnchorOutlinePath(neckRects, { minNeckRatio: 1.0 });
    must(dNeckNarrow !== dNeckWide, 'minNeckRatio 改变竖条颈宽轮廓');
    const pxNarrow = pathPairs(dNeckNarrow).map(p => p[0]), pxWide = pathPairs(dNeckWide).map(p => p[0]);
    must(pxNarrow.includes(0.28) && !pxNarrow.includes(0.24) && pxWide.includes(0.24) && pxWide.includes(0.34),
      '窄颈保持重叠宽 0.02（x=0.28），宽颈加宽到 0.1（x=0.24..0.34）');

    /* cornerRatio 生效：圆角比例变化改变 path 几何但保持连通与闭合 */
    const cornerRects = [[0.1, 0.1, 0.4, 0.2]];
    const dCornerSmall = buildAnchorOutlinePath(cornerRects, { cornerRatio: 0.05 });
    const dCornerBig = buildAnchorOutlinePath(cornerRects, { cornerRatio: 0.4 });
    must(dCornerSmall !== dCornerBig, 'cornerRatio 覆盖生效');
    eq(subpathsOf(dCornerSmall).length, 1);
    eq(subpathsOf(dCornerBig).length, 1);

    /* 不修改入参数组 */
    const inputCopy = JSON.parse(JSON.stringify(RECTS_EQ6));
    const beforeJson = JSON.stringify(inputCopy);
    buildAnchorOutlinePath(inputCopy, { maxGapRatio: 4, minNeckRatio: 0.3, cornerRatio: 0.1 });
    eq(JSON.stringify(inputCopy), beforeJson, 'buildAnchorOutlinePath 不修改入参 rects');

    /* 输出坐标全部在 [0,1] 且落在 computeAnchorBounds(rects) 之内（连接条不超出包围盒） */
    const samples = [RECTS_EQ6, far, neckRects, [[0.02, 0.02, 0.2, 0.1], [0.5, 0.6, 0.8, 0.7]]];
    for (const rs of samples) {
      const d = buildAnchorOutlinePath(rs);
      const b = computeAnchorBounds(rs);
      const pairs = pathPairs(d);
      must(pairs.length > 0);
      for (const [x, y] of pairs) {
        must(x >= 0 && x <= 1 && y >= 0 && y <= 1, '坐标在 [0,1]：' + x + ',' + y);
        must(x >= b[0] - 1e-6 && x <= b[2] + 1e-6 && y >= b[1] - 1e-6 && y <= b[3] + 1e-6,
          '坐标落在原矩形包围盒内：' + x + ',' + y + ' bounds=' + JSON.stringify(b));
      }
    }
    /* computeAnchorBounds 与连接条无关：同输入传 opts 或分开输入结果只反映原矩形 */
    eqj(computeAnchorBounds(RECTS_EQ6), [0.263, 0.302, 0.8246, 0.3469]);

    /* 固定种子 100 个随机矩形单次调用 < 50ms（先预热一次 JIT） */
    let seed = 20261227;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const make100 = () => Array.from({ length: 100 }, () => {
      const x = rnd() * 0.8, y = rnd() * 0.85;
      return [x, y, x + 0.05 + rnd() * 0.1, y + 0.01 + rnd() * 0.03];
    });
    const warm = make100();
    buildAnchorOutlinePath(warm);
    const rects100 = make100();
    const t0 = performance.now();
    const d100 = buildAnchorOutlinePath(rects100);
    const dt = performance.now() - t0;
    must(typeof d100 === 'string' && d100.length > 0 && dt < 50, '100 个随机矩形单次调用 < 50ms，实测 ' + dt.toFixed(2) + 'ms');
  });

  /* ================= T-273 ================= */
  await ta('T-273 renderAnchorsForPage 每个锚点只有 1 外层+1 SVG+1 path 且外层等于包围盒', async () => {
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?slice9-t273=' + Date.now());
      patchPdfDom(b);
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      container.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
      const reader = mod.createPdfReader({
        container, url: '/api/paper-library/pdfs/sha256:' + 'c'.repeat(64),
        headers: {}, pdfjsLib: makeFakePdfjs(),
      });
      try {
        await waitFor(() => {
          const got = boxesOf(container);
          return got.boxes.length > 0 && got.boxes[0].dataset.rendered === '1';
        }, 3000);
        const nearRects = [[0.05, 0.1, 0.2, 0.2], [0.4, 0.1, 0.55, 0.2]]; /* 间隙 0.2 ≤ maxGap */
        const farRects = [[0.05, 0.3, 0.2, 0.4], [0.85, 0.3, 0.95, 0.4]]; /* 相距很远 */

        /* 2026-12-28 切片 12 DC12-3 契约修订（0A D-76）：渲染层默认全连通，farRects 期望 M 数由 2 改 1 */
        for (const [label, rects, wantM] of [['间隙≤maxGap', nearRects, 1], ['相距很远', farRects, 1]]) {
          reader.setAnchors([{
            id: 'pn_s9one', page: 1, rects, active: false, title: label, badge: '#1', label: '第 1 页',
          }]);
          const box = boxesOf(container).boxes[0];
          const layer = box.querySelector('.plr-anchor-layer');
          const outers = layer._children.filter(c => /(^| )plr-anchor-rect( |$)/.test(c.className || ''));
          eq(outers.length, 1, label + '：只产出 1 个 .plr-anchor-rect');
          const outer = outers[0];
          const svgs = outer._children.filter(c => (c.tagName || '').toLowerCase() === 'svg');
          eq(svgs.length, 1, '外层内只含 1 个 <svg>');
          const paths = walkFake(svgs[0]).filter(c => (c.tagName || '').toLowerCase() === 'path');
          eq(paths.length, 1, '只含 1 条 <path>');
          const d = paths[0].getAttribute('d');
          eq((d.match(/M\s/g) || []).length, wantM, label + '：d 子路径 M 数符合预期');

          const bounds = computeAnchorBounds(rects);
          near(parseFloat(outer.style.left), bounds[0] * 100, 1e-6, '外层 left = 包围盒 x1%');
          near(parseFloat(outer.style.top), bounds[1] * 100, 1e-6, '外层 top = 包围盒 y1%');
          near(parseFloat(outer.style.width), (bounds[2] - bounds[0]) * 100, 1e-6, '外层 width = 包围盒宽%');
          near(parseFloat(outer.style.height), (bounds[3] - bounds[1]) * 100, 1e-6, '外层 height = 包围盒高%');
        }
      } finally {
        try { reader.destroy(); } catch (_) {}
        await drain(4);
      }
    });
  });

  /* ================= T-274 ================= */
  await ta('T-274 slice7 契约修订留痕与既有断言（闭合/坐标/空输入/DOM 容错）保持', async () => {
    const s7 = fs.readFileSync(new URL('./suite-paper-slice7.mjs', import.meta.url), 'utf8');
    const mark = '2026-12-27 切片 9 DC9-5 契约修订（0A D-73）';
    eq(s7.split(mark).length - 1, 2, '两处修订各有一条留痕注释');

    /* 第一处：20 重叠矩形夹具子路径上界收紧为 1，且紧挨留痕注释 */
    const tightRe = new RegExp(mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[^\\n]*\\n\\s*must\\(subs\\.length < 20 && subs\\.length <= 1');
    must(tightRe.test(s7), '20 重叠矩形子路径上界收紧为 <= 1 且带留痕注释');

    /* 第二处：相距 0.2 连成 1 个子路径；相距 0.7 输出 2 个，带留痕注释 */
    const bridgeRe = new RegExp(mark.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '[\\s\\S]*?\\[\\[0\\.05, 0\\.1, 0\\.2, 0\\.2\\], \\[0\\.4, 0\\.1, 0\\.55, 0\\.2\\]\\][\\s\\S]*?eq\\(subsNear\\.length, 1');
    must(bridgeRe.test(s7), '相距 0.2 断言改为 1 个子路径并带留痕');
    must(/2026-12-28 切片 12[\s\S]{0,400}?const dFar = buildAnchorOutlinePath\(\[\[0\.05, 0\.1, 0\.2, 0\.2\], \[0\.9, 0\.1, 1, 0\.2\]\]\);[\s\S]{0,200}?eq\(subs\.length, 1/.test(s7),
      '2026-12-28 切片 12：相距 0.7 断言改为默认全连通 1 个子路径');

    /* 源码确认其余断言（Z/M 闭合、包围盒、空输入、坏 rect 容错）仍在 */
    for (const needle of [
      "eq((d.match(/Z/g) || []).length, subs.length",
      "eqj(b.map(v => +v.toFixed(6)), [0.1, 0.2, 0.6, 0.57]",
      "eq(buildAnchorOutlinePath([]), ''",
      "eq(buildAnchorOutlinePath(null), ''",
      "eq(buildAnchorOutlinePath({}), ''",
      "含 [0,0]/越界/零面积/NaN 的输入不得抛错",
      '高亮渲染一锚点一外层 .plr-anchor-rect',
    ]) {
      must(s7.indexOf(needle) >= 0, '既有断言保留：' + needle);
    }

    /* 行为复核：与 slice7 修订后断言语义一致 */
    const d1 = buildAnchorOutlinePath([[0.05, 0.1, 0.2, 0.2], [0.4, 0.1, 0.55, 0.2]]);
    eq(subpathsOf(d1).length, 1, '相距 0.2 实测连成 1 个子路径');
    const d2 = buildAnchorOutlinePath([[0.05, 0.1, 0.2, 0.2], [0.9, 0.1, 1, 0.2]]);
    /* 2026-12-28 切片 12 DC12-3 契约修订（0A D-76） */
    eq(subpathsOf(d2).length, 1, '相距 0.7 默认全连通输出 1 个子路径');

    /* 核对登记表中另外两处旧断言修订（D-71）与留痕注释一致，URL-only 不开窗断言保留 */
    const dw = fs.readFileSync(new URL('./suite-paper-dual-window.mjs', import.meta.url), 'utf8');
    const se = fs.readFileSync(new URL('./suite-paper-search-export.mjs', import.meta.url), 'utf8');
    must(dw.indexOf('2026-12-27 切片 9 DC9-1 按论文复用窗口，0A D-71 留痕') >= 0, 'dual-window 有 D-71 留痕注释');
    must(se.indexOf('2026-12-27 切片 9 DC9-1 按论文复用窗口，0A D-71 留痕') >= 0, 'search-export 有 D-71 留痕注释');
    must(dw.indexOf("eq(opens[0], ['', 'lxp-reader-p_pdf']);") >= 0, 'dual-window 探测目标名断言');
    must(dw.indexOf("eq(opens.length, 1, 'URL-only") >= 0, 'URL-only opens.length 不变断言保留');
    must(se.indexOf("eqj(opened[0], ['', 'lxp-reader-p_xss-169']") >= 0, 'search-export 探测目标名断言');
  });
}
