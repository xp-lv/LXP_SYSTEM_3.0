/* 切片 10 验收测试套件（K-127）：T-275..T-284，每编号恰好一个 ta 块。
   隔离铁律：只用 T.tmp() 临时目录、vela_ctrl_test_… 假密钥、假 env、假 fetchImpl、假 window/document/定时器；
   不读 ~/.lxp、真实 ZCode 配置与真实密钥目录，不连真实额度接口，不访问 8081/23119。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  QUOTA_ENDPOINTS,
  QUOTA_CACHE_TTL_MS,
  discoverPlanSources,
  normalizeOpenDesignPreflight,
  normalizeOpenDesignWallet,
  createQuotaClient,
} from '../quota-provider.js';
import { referenceRemaining, mountQuotaPanel } from '../src/quota-panel.js';
import { createApp } from '../server.js';
import { listenOnFetchSafePort } from './suite-server.mjs';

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
const drain = () => new Promise(r => setTimeout(r, 0));
const DAY_MS = 24 * 3600 * 1000;

function writeJson(dir, name, data) {
  fs.writeFileSync(path.join(dir, name), typeof data === 'string' ? data : JSON.stringify(data), 'utf8');
}

function okRes(body) {
  return { ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) };
}
function statusRes(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}
function badJsonRes() {
  return {
    ok: true,
    status: 200,
    json: async () => { throw new SyntaxError('Unexpected token < in JSON'); },
    text: async () => '<html>not json</html>',
  };
}
function headerValue(headers, name) {
  if (!headers) return undefined;
  const lower = String(name).toLowerCase();
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === lower) return headers[k];
  }
  return undefined;
}

const OD_KEY = 'vela_ctrl_test_0123456789abcdef';
const WS_ID = 'ws-test-1';

/* IC10-3 契约夹具（工作区 id 用 ws-test-1） */
const OD_PREFLIGHT_OK = {
  schemaVersion: 1,
  workspaceId: 'ws-test-1',
  workspaceMemberId: 'wm-test-1',
  balanceUsd: '1.1000',
  codingPlan: {
    tier: 'go',
    eligible: true,
    windows: [
      {
        policyId: 'pol_5h', durationSeconds: 18000, resetMode: 'anchored_recurring',
        usedCredits: '4872', limitCredits: '50000', remainingCredits: '45128',
        windowStart: '2026-12-27T11:38:50.000Z', resetsAt: '2026-12-27T16:38:50.000Z',
      },
      {
        policyId: 'pol_7d', durationSeconds: 604800, resetMode: 'anchored_recurring',
        usedCredits: '148153', limitCredits: '150000', remainingCredits: '1847',
        windowStart: '2026-12-26T10:38:50.000Z', resetsAt: '2027-01-02T10:38:50.000Z',
      },
    ],
  },
};
const OD_WALLET_OK = {
  balanceUsd: '1.1000', billingScopeVersion: 2, workspaceId: 'ws-test-1', workspaceMemberId: 'wm-test-1',
};

const BIGMODEL_FULL = {
  data: {
    level: 'pro',
    limits: [
      { type: 'TOKENS_LIMIT', unit: 3, percentage: 25, nextResetTime: 1798675200000 },
      { type: 'TOKENS_LIMIT', unit: 6, percentage: 40, nextResetTime: 1798675200000 },
      { type: 'TIME_LIMIT', percentage: 15, nextResetTime: 1798675200000, usage: 100, remaining: 85 },
      { type: 'TOKENS_LIMIT', unit: 5, percentage: 30, nextResetTime: 1798675200000 },
    ],
  },
};
const KIMI_FULL = {
  usages: {
    limit_5h: { used_ratio: 0.2, reset_time: '2026-12-28T00:00:00Z' },
    limit_7d: { used_ratio: 0.3, reset_time: '2027-01-03T00:00:00Z' },
    limit_month_code: { used_ratio: 0.4, reset_time: '2027-01-20T00:00:00Z' },
    limit_month_total: { used_ratio: 0.5, reset_time: '2027-01-20T00:00:00Z' },
  },
};
const OPENCODE_FULL = {
  usage: {
    rolling: { percent: 10, resetsAt: '2026-12-27T18:00:00Z', status: 'ok' },
    weekly: { percent: 20, resetsAt: '2027-01-03T00:00:00Z', status: 'ok' },
    monthly: { percent: 30, resetsAt: '2027-01-20T00:00:00Z', status: 'ok' },
  },
};

function makeOdRouter(state) {
  const calls = [];
  const fn = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init });
    if (u.startsWith('https://open.bigmodel.cn') || u.startsWith('https://api.z.ai')) {
      return state.bigmodel ? (state.bigmodelRes || okRes(BIGMODEL_FULL)) : statusRes(500, {});
    }
    if (u === QUOTA_ENDPOINTS.kimi) return state.kimi ? okRes(KIMI_FULL) : statusRes(500, {});
    if (u === QUOTA_ENDPOINTS.opencode) return state.opencode ? okRes(OPENCODE_FULL) : statusRes(500, {});
    if (u.startsWith(QUOTA_ENDPOINTS.opendesignHost + QUOTA_ENDPOINTS.opendesignBasePath)) {
      if (u.endsWith('/workspaces/current')) return state.wsCurrent || okRes({ activeWorkspaceId: WS_ID });
      if (u.endsWith('/billing/preflight')) {
        if (state.preflightThrow) throw new Error('simulated preflight network error');
        return state.preflightRes || okRes(OD_PREFLIGHT_OK);
      }
      if (u.endsWith('/wallet/balance')) return state.walletRes || okRes(OD_WALLET_OK);
    }
    throw new Error('测试禁止访问未预期的地址：' + u);
  };
  return { state, fn, calls };
}

async function startLocalQuotaApp(T, quotaOpts) {
  const dataDir = T.tmp('s10-data');
  const appOpts = {
    dataDir,
    paperLibraryRoot: T.tmp('s10-plib'),
    deliverablesRoot: path.join(dataDir, 'deliverables'),
    token: '',
    quota: quotaOpts,
  };
  const { app } = createApp(appOpts);
  const srv = await listenOnFetchSafePort(app);
  const base = 'http://127.0.0.1:' + srv.address().port;
  let closed = false;
  return {
    app,
    base,
    async close() {
      if (closed) return;
      closed = true;
      try { if (app.locals.cleanupReanchorPlans) app.locals.cleanupReanchorPlans(); } catch (_) {}
      try { if (app.locals.paperEventHub && app.locals.paperEventHub.close) app.locals.paperEventHub.close(); } catch (_) {}
      try { if (srv.closeAllConnections) srv.closeAllConnections(); } catch (_) {}
      await new Promise(r => srv.close(() => r()));
    },
  };
}

async function httpGetJson(url) {
  const r = await fetch(url, { method: 'GET' });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: r.status, headers: r.headers, text, json };
}

/* 面板假 DOM 与假定时器（沿用切片 9 T-270 的桩写法） */
function walkFake(root, out) {
  const list = out || [];
  if (!root) return list;
  list.push(root);
  const kids = root._children || [];
  for (const k of kids) walkFake(k, list);
  return list;
}
function fakeText(node) {
  if (!node) return '';
  let s = node.textContent || '';
  for (const k of (node._children || [])) s += fakeText(k);
  return s;
}
function hasClass(node, cls) {
  return String((node && node.className) || '').split(/\s+/).includes(cls);
}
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
      classList: {
        add(c) { if (!el.className.split(/\s+/).includes(c)) el.className = (el.className + ' ' + c).trim(); },
        remove(c) { el.className = el.className.split(/\s+/).filter(x => x && x !== c).join(' '); },
        contains(c) { return el.className.split(/\s+/).includes(c); },
      },
      setAttribute(k, v) { el._attrs.set(String(k), String(v)); if (k === 'id') el.id = String(v); },
      getAttribute(k) {
        if (el._attrs.has(String(k))) return el._attrs.get(String(k));
        if (k === 'class') return el.className;
        return null;
      },
      appendChild(c) { el._children.push(c); c.parentNode = el; return c; },
      removeChild(c) {
        const i = el._children.indexOf(c);
        if (i >= 0) el._children.splice(i, 1);
        c.parentNode = null;
        return c;
      },
      replaceChildren(...nodes) {
        for (const c of el._children) c.parentNode = null;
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
      return walkFake(body).find(e => e.id === id) || null;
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

  const timers = new Map();
  let timerSeq = 0;
  const fakeTimers = {
    timers,
    setInterval(fn, ms) { const id = ++timerSeq; timers.set(id, { fn, ms }); return id; },
    clearInterval(id) { timers.delete(id); },
  };

  return { doc, body, tg, panel, fakeTimers };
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

function findWindowRow(panel, name) {
  return walkFake(panel).find(el => hasClass(el, 'qp-row') && fakeText(el).indexOf(name) >= 0) || null;
}

export async function run(T) {
  const ta = T.ta;

  /* ================= T-275 ================= */
  await ta('T-275 去 Qwen：来源与快照全部 live、无 qwenConsole 与 linkPlan', async () => {
    const dir = T.tmp('s10-no-qwen');
    writeJson(dir, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bm-275' });
    writeJson(dir, 'provider_config.json', {
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: 'qwen-coding-plan', config: { access: { apiKey: 'k-test-qwen-275' } } },
            { providerId: 'kimi-code-cn', config: { access: { apiKey: 'k-test-kimi-275' } } },
          ],
        },
      },
    });
    const homeDir = T.tmp('s10-home-275');
    const srcNoOd = await discoverPlanSources({ configDirs: [dir], env: {}, homeDir });
    must(!srcNoOd.some(s => s.id === 'qwen' || s.kind !== 'live'), '无控制密钥时来源不含 qwen 或 link');
    const sources = await discoverPlanSources({
      configDirs: [dir],
      env: { OPENDESIGN_CONTROL_KEY: OD_KEY, OPENDESIGN_WORKSPACE_ID: WS_ID },
      homeDir,
    });
    must(sources.length >= 3, '智谱/Kimi/OpenDesign 来源均被发现');
    must(!sources.some(s => s.id === 'qwen' || s.kind !== 'live'), 'sources 全部 live 且无 qwen');

    eq(QUOTA_ENDPOINTS.qwenConsole, undefined, 'QUOTA_ENDPOINTS 不再有 qwenConsole');
    eq(QUOTA_ENDPOINTS.opendesignHost, 'https://amr-api.open-design.ai');
    eq(QUOTA_ENDPOINTS.opendesignBasePath, '/api/v1');
    must(Object.isFrozen(QUOTA_ENDPOINTS), 'QUOTA_ENDPOINTS 仍冻结');

    const router = makeOdRouter({});
    const client = createQuotaClient({ configDirs: [dir], env: { OPENDESIGN_CONTROL_KEY: OD_KEY, OPENDESIGN_WORKSPACE_ID: WS_ID }, homeDir, fetchImpl: router.fn });
    const snap = await client.snapshot({});
    must(snap.plans.length >= 3, '快照返回计划');
    must(!snap.plans.some(p => p.id === 'qwen'), 'snapshot().plans 无 qwen');
    must(snap.plans.every(p => p.kind === 'live'), 'snapshot().plans 全部 kind === live');
    eq(Object.keys(snap).length, 8, '快照顶层仍为 8 键');
    for (const c of router.calls) {
      must(!c.url.startsWith(QUOTA_ENDPOINTS.opendesignHost) || c.url.includes(encodeURIComponent(WS_ID)),
        'OpenDesign 请求只打向已指定工作区');
    }
  });

  /* ================= T-276 ================= */
  await ta('T-276 既有三家窗口新增 period/windowStart 且原数值与失败回填不变', async () => {
    const dir = T.tmp('s10-periods');
    writeJson(dir, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bm-276' });
    writeJson(dir, 'provider_config.json', {
      config: {
        providerConfigRules: {
          providerRules: [
            { providerId: 'kimi-code-cn', config: { access: { apiKey: 'k-test-kimi-276' } } },
            { providerId: 'opencode-go-main', config: { access: { apiKey: 'k-test-oc-276' } } },
          ],
        },
      },
    });
    const homeDir = T.tmp('s10-home-276');
    let nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
    const state = { bigmodel: true, kimi: true, opencode: true };
    const router = makeOdRouter(state);
    const client = createQuotaClient({
      configDirs: [dir], env: {}, homeDir, fetchImpl: router.fn, now: () => nowMs,
    });
    const s1 = await client.snapshot({});
    const bm = s1.plans.find(p => p.id === 'bigmodel');
    const km = s1.plans.find(p => p.id === 'kimi');
    const oc = s1.plans.find(p => p.id.startsWith('opencode:'));
    must(bm && km && oc, '三家计划齐全');

    eqj(bm.windows.map(w => w.key), ['tokens_5h', 'tokens_weekly', 'mcp', 'tokens_5']);
    eqj(bm.windows.map(w => w.period), ['h5', 'week', null, null], '智谱 period 映射正确（mcp 与 tokens_<n> 为 null）');
    eqj(bm.windows.map(w => w.windowStart), [null, null, null, null]);
    eqj(bm.windows.map(w => w.name), ['5 小时 Token', '每周 Token', 'MCP 工具次数', 'Token(5)']);
    eqj(bm.windows.map(w => [w.usedPct, w.remainingPct]), [[25, 75], [40, 60], [15, 85], [30, 70]]);

    eqj(km.windows.map(w => w.key), ['limit_5h', 'limit_7d', 'limit_month_code', 'limit_month_total']);
    eqj(km.windows.map(w => w.period), ['h5', 'week', 'month', 'month'], 'Kimi 四窗口 period 映射');
    eqj(km.windows.map(w => w.windowStart), [null, null, null, null]);
    eqj(km.windows.map(w => [w.usedPct, w.remainingPct]), [[20, 80], [30, 70], [40, 60], [50, 50]]);

    eqj(oc.windows.map(w => w.key), ['rolling', 'weekly', 'monthly']);
    eqj(oc.windows.map(w => w.period), ['h5', 'week', 'month'], 'OpenCode 三窗口 period 映射');
    eqj(oc.windows.map(w => w.windowStart), [null, null, null]);
    eqj(oc.windows.map(w => [w.usedPct, w.remainingPct]), [[10, 90], [20, 80], [30, 70]]);

    const winKeys = ['detail', 'key', 'name', 'period', 'remainingPct', 'resetsAt', 'status', 'usedPct', 'windowStart'];
    for (const w of [...bm.windows, ...km.windows, ...oc.windows]) {
      eqj(Object.keys(w).sort(), winKeys, '窗口恰好为原 7 键加 period/windowStart');
    }

    /* 失败回填：上一轮 lastGood 的 period/windowStart 与原字段保留 */
    const shared = makeOdRouter({ bigmodel: true, kimi: true, opencode: true });
    const cShared = createQuotaClient({ configDirs: [dir], env: {}, homeDir, fetchImpl: shared.fn, now: () => nowMs });
    const baseSnap = await cShared.snapshot({});
    const beforeMap = {};
    for (const p of baseSnap.plans) beforeMap[p.id] = p.windows.map(w => Object.assign({}, w));
    nowMs += QUOTA_CACHE_TTL_MS + 5000;
    shared.state.bigmodel = false;
    shared.state.kimi = false;
    shared.state.opencode = false;
    const failSnap = await cShared.snapshot({});
    for (const p of failSnap.plans) {
      must(p.error !== null, '失败后计划带 error');
      const prevWins = beforeMap[p.id];
      eq(p.windows.length, prevWins.length, p.id + ' 失败回填窗口数量一致');
      for (let i = 0; i < p.windows.length; i++) {
        const w = p.windows[i], b = prevWins[i];
        eq(w.period, b.period, '回填窗口保留 period');
        eq(w.windowStart, b.windowStart, '回填窗口保留 windowStart');
        eq(w.key, b.key, '回填窗口保留 key');
        eq(w.name, b.name, '回填窗口保留 name');
        eq(w.usedPct, b.usedPct, '回填窗口保留 usedPct');
        eq(w.remainingPct, b.remainingPct, '回填窗口保留 remainingPct');
      }
    }
  });

  /* ================= T-277 ================= */
  await ta('T-277 OpenDesign 控制密钥发现边界、工作区解析与 wsCache 复用', async () => {
    const cfgDir = T.tmp('s10-od-cfg');
    writeJson(cfgDir, 'provider_config.json', {
      config: {
        providerConfigRules: {
          providerRules: [
            /* 推理 Key 即便长得像 vela_ctrl_ 也绝不当作控制密钥 */
            { providerId: 'new-provider', config: { access: { apiKey: 'vela_ctrl_reasoningkey_should_never_be_used' } } },
          ],
        },
      },
    });
    const homeDir = T.tmp('s10-home-277');

    /* 1. 无 OPENDESIGN_CONTROL_KEY / 形态非法 → 无 opendesign 来源、零 OpenDesign 外呼 */
    const badEnvs = [
      {},
      { OPENDESIGN_CONTROL_KEY: '' },
      { OPENDESIGN_CONTROL_KEY: 'abc' },
      { OPENDESIGN_CONTROL_KEY: 'vela_ctrl_a b' },
      { OPENDESIGN_CONTROL_KEY: 'vela_ctrl_short' },
    ];
    for (const env of badEnvs) {
      const s = await discoverPlanSources({ configDirs: [cfgDir], env, homeDir });
      must(!s.some(x => x.id === 'opendesign'), '非法/缺失控制密钥不生成 opendesign 来源：' + JSON.stringify(env));
    }
    const noOdRouter = makeOdRouter({});
    const noOdClient = createQuotaClient({ configDirs: [cfgDir], env: {}, homeDir, fetchImpl: noOdRouter.fn });
    const noOdSnap = await noOdClient.snapshot({});
    eq(noOdSnap.configFound, true, '有 provider_config.json 时 configFound 不受 OpenDesign 影响');
    must(!noOdSnap.plans.some(p => p.id === 'opendesign'));
    eq(noOdRouter.calls.length, 0, '无控制密钥时不发任何请求');

    /* 合法 env 项字段形状 */
    const odSrc = (await discoverPlanSources({
      configDirs: [], env: { OPENDESIGN_CONTROL_KEY: OD_KEY, OPENDESIGN_WORKSPACE_ID: '  ws-test-1  ' }, homeDir,
    }));
    eq(odSrc.length, 1);
    eqj(Object.keys(odSrc[0]).sort(), ['controlKey', 'id', 'kind', 'provider', 'workspaceId']);
    eq(odSrc[0].controlKey, OD_KEY);
    eq(odSrc[0].workspaceId, WS_ID);
    const badWsSrc = await discoverPlanSources({
      configDirs: [], env: { OPENDESIGN_CONTROL_KEY: OD_KEY, OPENDESIGN_WORKSPACE_ID: 'bad ws id' }, homeDir,
    });
    eq(badWsSrc[0].workspaceId, '', '非法 OPENDESIGN_WORKSPACE_ID 归一为空串触发解析');

    /* 2. 无 workspaceId → 先 workspaces/current（无工作区头）再 preflight/wallet；TTL 后复用 wsCache */
    let nowMs = Date.UTC(2026, 11, 27, 12, 0, 0);
    const r1 = makeOdRouter({});
    const c1 = createQuotaClient({
      configDirs: [T.tmp('s10-empty-cfg-1')], env: { OPENDESIGN_CONTROL_KEY: OD_KEY }, homeDir,
      fetchImpl: r1.fn, now: () => nowMs,
    });
    const snap1 = await c1.snapshot({});
    /* DC10-1.4：configFound false 但 plans 非空仍正常给出 OpenDesign */
    eq(snap1.configFound, false, '仅 OpenDesign 时 configFound 仍表示 ZCode 配置是否读到');
    eq(snap1.plans.length, 1);
    const odPlan1 = snap1.plans[0];
    eq(odPlan1.id, 'opendesign');
    eq(odPlan1.error, null);
    const curCalls1 = r1.calls.filter(c => c.url.endsWith('/workspaces/current'));
    eq(curCalls1.length, 1, '首次解析调用一次 workspaces/current');
    eq(curCalls1[0].url, QUOTA_ENDPOINTS.opendesignHost + QUOTA_ENDPOINTS.opendesignBasePath + '/workspaces/current');
    eq(headerValue(curCalls1[0].init.headers, 'x-vela-workspace-id'), undefined, 'workspaces/current 不带 x-vela-workspace-id');
    eq(headerValue(curCalls1[0].init.headers, 'Authorization'), 'Bearer ' + OD_KEY);
    eq(r1.calls[0].url, curCalls1[0].url, 'workspaces/current 先于 preflight/wallet');
    const preCalls1 = r1.calls.filter(c => c.url.endsWith('/billing/preflight'));
    eq(preCalls1.length, 1);
    must(preCalls1[0].url.includes('/workspaces/' + WS_ID + '/'), 'preflight 打向解析出的工作区');
    eq(headerValue(preCalls1[0].init.headers, 'x-vela-workspace-id'), WS_ID);

    nowMs += QUOTA_CACHE_TTL_MS + 5000;
    const snap1b = await c1.snapshot({});
    eq(snap1b.plans[0].error, null);
    eq(r1.calls.filter(c => c.url.endsWith('/workspaces/current')).length, 1, 'TTL 后复用 wsCache 不再请求 workspaces/current');
    eq(r1.calls.filter(c => c.url.endsWith('/billing/preflight')).length, 2, 'TTL 后重新拉 preflight');
    const ser1 = JSON.stringify(snap1b);
    must(!ser1.includes('resolvedAt'), 'wsCache 不进入快照');

    /* 3. 配了合法 OPENDESIGN_WORKSPACE_ID → 完全不调 workspaces/current */
    const r2 = makeOdRouter({});
    const c2 = createQuotaClient({
      configDirs: [T.tmp('s10-empty-cfg-2')],
      env: { OPENDESIGN_CONTROL_KEY: OD_KEY, OPENDESIGN_WORKSPACE_ID: WS_ID },
      homeDir, fetchImpl: r2.fn,
    });
    await c2.snapshot({});
    eq(r2.calls.filter(c => c.url.endsWith('/workspaces/current')).length, 0, '已配工作区 id 时不调 workspaces/current');
    eq(r2.calls.length, 2, '只发 preflight 与 wallet 两个请求');

    /* 4. workspaces/current 200 无合法 id → workspace_unresolved 且不发 preflight/wallet */
    const r3 = makeOdRouter({ wsCurrent: okRes({ activeWorkspaceId: 'bad ws', workspaceId: 123 }) });
    const c3 = createQuotaClient({
      configDirs: [T.tmp('s10-empty-cfg-3')], env: { OPENDESIGN_CONTROL_KEY: OD_KEY }, homeDir, fetchImpl: r3.fn,
    });
    const s3 = await c3.snapshot({});
    eq(s3.plans[0].error && s3.plans[0].error.code, 'workspace_unresolved');
    eq(r3.calls.filter(c => !c.url.endsWith('/workspaces/current')).length, 0, '工作区解析失败不发 preflight/wallet');

    /* 5. workspaces/current 401 → http_401，不发 preflight/wallet */
    const r4 = makeOdRouter({ wsCurrent: statusRes(401, {}) });
    const c4 = createQuotaClient({
      configDirs: [T.tmp('s10-empty-cfg-4')], env: { OPENDESIGN_CONTROL_KEY: OD_KEY }, homeDir, fetchImpl: r4.fn,
    });
    const s4 = await c4.snapshot({});
    eq(s4.plans[0].error && s4.plans[0].error.code, 'http_401');
    eq(r4.calls.length, 1, '401 后不再发其他 OpenDesign 请求');

    /* 6. 其余订阅不受 OpenDesign 工作区解析失败影响 */
    const dirWithBm = T.tmp('s10-od-bm-cfg');
    writeJson(dirWithBm, 'credentials.json', { 'account-provider:coding-plan:bigmodel': 'k-test-bm-277' });
    const r5 = makeOdRouter({ bigmodel: true, wsCurrent: statusRes(403, {}) });
    const c5 = createQuotaClient({
      configDirs: [dirWithBm], env: { OPENDESIGN_CONTROL_KEY: OD_KEY }, homeDir, fetchImpl: r5.fn,
    });
    const s5 = await c5.snapshot({});
    const bm5 = s5.plans.find(p => p.id === 'bigmodel');
    must(bm5 && bm5.error === null, 'OpenDesign 失败不影响智谱计划');
  });

  /* ================= T-278 ================= */
  await ta('T-278 OpenDesign 归一化、未知窗口跳过、钱包独立降级与余额显示', async () => {
    const pre = normalizeOpenDesignPreflight(OD_PREFLIGHT_OK, WS_ID);
    must(pre.ok === true, 'preflight 夹具解析成功');
    eq(pre.level, 'GO');
    eq(pre.eligible, true);
    eq(pre.balanceFallback, '1.1000');
    eq(pre.workspaceMemberId, 'wm-test-1');
    eq(pre.windows.length, 2);
    const [w0, w1] = pre.windows;
    eqj([w0.key, w0.name, w0.period, w0.usedPct, w0.remainingPct], ['h5', '5 小时额度', 'h5', 9.7, 90.3]);
    eqj([w1.key, w1.name, w1.period, w1.usedPct, w1.remainingPct], ['week', '每周额度', 'week', 98.8, 1.2]);
    eq(w0.windowStart, '2026-12-27T11:38:50.000Z');
    eq(w0.resetsAt, '2026-12-27T16:38:50.000Z');
    eq(w1.windowStart, '2026-12-26T10:38:50.000Z');
    eq(w1.resetsAt, '2027-01-02T10:38:50.000Z');
    must('windowStart' in w0 && 'period' in w0 && w0.status === null && w0.detail === null);

    const wal = normalizeOpenDesignWallet(OD_WALLET_OK, WS_ID);
    eqj(wal, { ok: true, balanceUsd: '1.1000', workspaceMemberId: 'wm-test-1' });

    /* 客户端组装：label/tightestUsedPct/note */
    const runOd = async (state) => {
      const r = makeOdRouter(state);
      const c = createQuotaClient({
        configDirs: [T.tmp('s10-od-unit-empty')],
        env: { OPENDESIGN_CONTROL_KEY: OD_KEY, OPENDESIGN_WORKSPACE_ID: WS_ID },
        homeDir: T.tmp('s10-od-unit-home'),
        fetchImpl: r.fn,
      });
      const s = await c.snapshot({});
      return s.plans.find(p => p.id === 'opendesign');
    };

    const okPlan = await runOd({});
    eq(okPlan.label, 'OpenDesign (GO)');
    eq(okPlan.provider, 'OpenDesign');
    eq(okPlan.id, 'opendesign');
    eq(okPlan.kind, 'live');
    eq(okPlan.tightestUsedPct, 98.8);
    eq(okPlan.note, '钱包余额 $1.10');
    eq(okPlan.error, null);

    /* 未知 durationSeconds、limitCredits 为 0 或非法值、非法 usedCredits */
    const customWin = Object.assign({}, OD_PREFLIGHT_OK, {
      codingPlan: {
        tier: 'pro', eligible: true,
        windows: [
          OD_PREFLIGHT_OK.codingPlan.windows[0],
          { durationSeconds: 600, usedCredits: '10', limitCredits: '100', resetsAt: '2026-12-27T20:00:00.000Z' },
          { durationSeconds: 3600, usedCredits: '5', limitCredits: '0' },
          { durationSeconds: 3600, usedCredits: '5', limitCredits: 'abc' },
          { durationSeconds: 3600, usedCredits: 'xyz', limitCredits: '100' },
          { durationSeconds: 0, usedCredits: '5', limitCredits: '100' },
          'not-an-object',
        ],
      },
    });
    const cw = normalizeOpenDesignPreflight(customWin, WS_ID);
    eq(cw.ok, true);
    eq(cw.windows.length, 2, '非法窗口与 0 上限行被跳过');
    eq(cw.windows[1].key, 'window_600');
    eq(cw.windows[1].name, '600 秒窗口');
    eq(cw.windows[1].period, null);
    eq(cw.windows[1].windowStart, null);

    /* 钱包 500 → 不标 error，preflight 余额兜底；非 JSON 同样降级 */
    const walletFail = await runOd({ walletRes: statusRes(500, {}) });
    eq(walletFail.error, null);
    eq(walletFail.windows.length, 2);
    eq(walletFail.note, '钱包余额 $1.10（来自 preflight 兜底）');
    const walletBadJson = await runOd({ walletRes: badJsonRes() });
    eq(walletBadJson.error, null);
    eq(walletBadJson.note, '钱包余额 $1.10（来自 preflight 兜底）');

    /* 成员 id 不一致 → wallet 视为不可用回退兜底 */
    const memberMismatch = await runOd({
      walletRes: okRes(Object.assign({}, OD_WALLET_OK, { workspaceMemberId: 'wm-other-member' })),
    });
    eq(memberMismatch.error, null);
    eq(memberMismatch.note, '钱包余额 $1.10（来自 preflight 兜底）');

    /* eligible:false 且 windows:[] → 无生效套餐 + 钱包余额 */
    const ineligible = await runOd({
      preflightRes: okRes(Object.assign({}, OD_PREFLIGHT_OK, {
        codingPlan: { tier: 'go', eligible: false, windows: [] },
      })),
    });
    must(ineligible.note && ineligible.note.includes('无生效套餐'), 'note 含无生效套餐');
    eq(ineligible.note.indexOf('无生效套餐'), ineligible.note.lastIndexOf('无生效套餐'), '无生效套餐只出现一次');
    must(ineligible.note.includes('钱包余额 $1.10'), '钱包有效时同时含余额');
    eq(ineligible.windows.length, 0);
    eq(ineligible.error, null);

    /* 工作区不一致：纯函数 {ok:false}；客户端 error.code bad_json，wallet 成功时 note 保留余额 */
    const wrongWsBody = Object.assign({}, OD_PREFLIGHT_OK, { workspaceId: 'ws-other' });
    eqj(normalizeOpenDesignPreflight(wrongWsBody, WS_ID), { ok: false });
    const cpWrongWs = Object.assign({}, OD_PREFLIGHT_OK, {
      codingPlan: Object.assign({}, OD_PREFLIGHT_OK.codingPlan, { workspaceId: 'ws-cp-other' }),
    });
    eqj(normalizeOpenDesignPreflight(cpWrongWs, WS_ID), { ok: false });
    const wrongWsPlan = await runOd({ preflightRes: okRes(wrongWsBody) });
    must(wrongWsPlan.error !== null && wrongWsPlan.error.code === 'bad_json', '工作区不一致整计划给 bad_json');
    must(wrongWsPlan.note && wrongWsPlan.note.includes('钱包余额 $1.10'), 'preflight 身份不符但 wallet 成功时保留余额 note');
    eq(wrongWsPlan.windows.length, 0, '从未成功时失败窗口为空');

    /* preflight 失败但 wallet 成功 → error 非空且保留 wallet 余额 */
    const pre500WalletOk = await runOd({ preflightRes: statusRes(500, {}) });
    must(pre500WalletOk.error !== null, 'preflight 失败带 error');
    eq(pre500WalletOk.error.code, 'http_5xx');
    must(pre500WalletOk.note && pre500WalletOk.note.includes('$1.10'), 'note 含 wallet 余额');

    /* preflight 404 / 非 JSON / 网络错 */
    eq((await runOd({ preflightRes: statusRes(404, {}) })).error.code, 'http_other', '404 映射 http_other');
    eq((await runOd({ preflightRes: badJsonRes() })).error.code, 'bad_json', '非 JSON 映射 bad_json');

    /* preflight 网络抛错 → network 且从未成功时 windows 为空 */
    const netErrPlan = await runOd({ preflightThrow: true });
    eq(netErrPlan.error.code, 'network');

      /* preflight 失败回填上次成功窗口（2 个）：同一客户端内推进时钟触发二次拉取 */
    let backNow = Date.UTC(2026, 11, 27, 12, 0, 0);
    const rBack2 = makeOdRouter({});
    const cBack2 = createQuotaClient({
      configDirs: [T.tmp('s10-od-back-cfg3')],
      env: { OPENDESIGN_CONTROL_KEY: OD_KEY, OPENDESIGN_WORKSPACE_ID: WS_ID },
      homeDir: T.tmp('s10-od-back-home3'), fetchImpl: rBack2.fn, now: () => backNow,
    });
    const sb0 = await cBack2.snapshot({});
    eq(sb0.plans[0].windows.length, 2);
    rBack2.state.preflightRes = statusRes(404, {});
    rBack2.state.walletRes = statusRes(500, {});
    backNow += QUOTA_CACHE_TTL_MS + 5000;
    const sb1 = await cBack2.snapshot({});
    must(sb1.plans[0].error && sb1.plans[0].error.code === 'http_other', 'preflight 404 回填轮 error http_other');
    eq(sb1.plans[0].windows.length, 2, 'preflight 404 但 wallet 也失败时回填上次 2 个窗口');

    /* 余额 0 显示 $0.00 */
    const zeroWallet = await runOd({ walletRes: okRes(Object.assign({}, OD_WALLET_OK, { balanceUsd: '0' })) });
    eq(zeroWallet.note, '钱包余额 $0.00');
    const zeroFallback = await runOd({
      preflightRes: okRes(Object.assign({}, OD_PREFLIGHT_OK, { balanceUsd: '0' })),
      walletRes: statusRes(503, {}),
    });
    eq(zeroFallback.note, '钱包余额 $0.00（来自 preflight 兜底）');

    /* wallet 纯函数其它边界 */
    eqj(normalizeOpenDesignWallet(Object.assign({}, OD_WALLET_OK, { workspaceId: 'ws-other' }), WS_ID), { ok: false });
    eqj(normalizeOpenDesignWallet(Object.assign({}, OD_WALLET_OK, { balanceUsd: 'abc' }), WS_ID), { ok: false });
    eqj(normalizeOpenDesignWallet(Object.assign({}, OD_WALLET_OK, { balanceUsd: 1.1 }), WS_ID), { ok: false });
    eqj(normalizeOpenDesignPreflight(null, WS_ID), { ok: false });
    eqj(normalizeOpenDesignPreflight({}, WS_ID), { ok: false });
  });

  /* ================= T-279 ================= */
  await ta('T-279 OpenDesign 请求头、固定域名 URL 与 401/403 专属文案及窗口回填', async () => {
    const key = 'vela_ctrl_test_abcdef123456';
    let nowMs = Date.UTC(2026, 11, 27, 13, 0, 0);
    let preStatus = 200;
    let walletStatus = 200;
    const seen = [];
    const fakeFetch = async (url, init) => {
      const u = String(url);
      seen.push({ url: u, init });
      if (u.endsWith('/billing/preflight')) {
        return preStatus === 200 ? okRes(OD_PREFLIGHT_OK) : statusRes(preStatus, {});
      }
      if (u.endsWith('/wallet/balance')) {
        return walletStatus === 200 ? okRes(OD_WALLET_OK) : statusRes(walletStatus, {});
      }
      throw new Error('未预期的请求：' + u);
    };
    const client = createQuotaClient({
      configDirs: [T.tmp('s10-hdr-cfg')],
      env: { OPENDESIGN_CONTROL_KEY: key, OPENDESIGN_WORKSPACE_ID: WS_ID },
      homeDir: T.tmp('s10-hdr-home'),
      fetchImpl: fakeFetch,
      now: () => nowMs,
    });
    const expectedPrefix = QUOTA_ENDPOINTS.opendesignHost + QUOTA_ENDPOINTS.opendesignBasePath + '/workspaces/';

    const s1 = await client.snapshot({});
    eq(s1.plans[0].error, null);
    must(seen.length >= 2, '发出 preflight 与 wallet');
    for (const c of seen) {
      must(c.url.startsWith(expectedPrefix), 'URL 以固定 host/base/workspaces/ 开头：' + c.url);
      must(c.url.endsWith('/billing/preflight') || c.url.endsWith('/wallet/balance'), 'URL 以 billing/preflight 或 wallet/balance 结尾');
      must(c.url.includes('/workspaces/' + WS_ID + '/'), 'URL 含 encode 后工作区 id');
      must(!c.init || c.init.method === undefined || c.init.method === 'GET', '只发 GET');
      eq(c.init.redirect, 'manual');
      must(c.init.signal && typeof c.init.signal.aborted === 'boolean', '带 AbortSignal');
      eq(headerValue(c.init.headers, 'Authorization'), 'Bearer ' + key);
      eq(headerValue(c.init.headers, 'x-vela-workspace-id'), WS_ID);
      for (const hk of Object.keys(c.init.headers || {})) {
        must(hk.toLowerCase() !== 'cookie', '绝不设置 Cookie 头');
      }
    }

    /* preflight 401 / 403 专属文案（wallet 也失败避免部分降级备注干扰） */
    preStatus = 401; walletStatus = 500;
    nowMs += QUOTA_CACHE_TTL_MS + 5000;
    const s401 = await client.snapshot({});
    const p401 = s401.plans[0];
    eq(p401.error && p401.error.code, 'http_401');
    eq(p401.error.message, '控制密钥无效或已过期，请重新授权');

    preStatus = 403;
    nowMs += QUOTA_CACHE_TTL_MS + 5000;
    const s403 = await client.snapshot({});
    eq(s403.plans[0].error && s403.plans[0].error.code, 'http_403');
    eq(s403.plans[0].error.message, '控制密钥无权读取该工作区额度');

    /* 上一轮成功后下一轮 401：windows 回填上次成功的 2 个窗口且保留 period/windowStart */
    preStatus = 200; walletStatus = 200;
    nowMs += QUOTA_CACHE_TTL_MS + 5000;
    const sOk = await client.snapshot({});
    eq(sOk.plans[0].windows.length, 2);
    eq(sOk.plans[0].windows[0].windowStart, '2026-12-27T11:38:50.000Z');
    preStatus = 401; walletStatus = 500;
    nowMs += QUOTA_CACHE_TTL_MS + 5000;
    const sRefill = await client.snapshot({});
    eq(sRefill.plans[0].error.code, 'http_401');
    eq(sRefill.plans[0].windows.length, 2, '401 后回填上次成功的 2 个窗口');
    eq(sRefill.plans[0].windows[0].windowStart, '2026-12-27T11:38:50.000Z');
    eq(sRefill.plans[0].windows[1].usedPct, 98.8);
    must(JSON.stringify(sRefill).indexOf(key) < 0, '错误快照不泄露控制密钥');
  });

  /* ================= T-280 ================= */
  await ta('T-280 控制面密钥不进快照/HTTP 正文/控制台输出/本机路径与额外键', async () => {
    const secret = 'vela_ctrl_test_secret_0123456789abcdef';
    const logs = [];
    const orig = { log: console.log, warn: console.warn, error: console.error };
    console.log = (...a) => { logs.push(a.map(String).join(' ')); };
    console.warn = (...a) => { logs.push(a.map(String).join(' ')); };
    console.error = (...a) => { logs.push(a.map(String).join(' ')); };
    try {
      const state401 = { flag: false };
      const fakeFetch = async (url) => {
        const u = String(url);
        if (u.endsWith('/billing/preflight')) return state401.flag ? statusRes(401, { detail: 'bad key ' + secret }) : okRes(OD_PREFLIGHT_OK);
        if (u.endsWith('/wallet/balance')) return statusRes(401, { detail: secret });
        throw new Error('unexpected ' + u);
      };
      const mkClient = () => createQuotaClient({
        configDirs: [T.tmp('s10-leak-cfg')],
        env: { OPENDESIGN_CONTROL_KEY: secret, OPENDESIGN_WORKSPACE_ID: WS_ID },
        homeDir: T.tmp('s10-leak-home'),
        fetchImpl: fakeFetch,
      });

      const collectKeys = (node, out) => {
        if (!node || typeof node !== 'object') return out;
        if (Array.isArray(node)) { for (const v of node) collectKeys(v, out); return out; }
        for (const k of Object.keys(node)) { out.push(k); collectKeys(node[k], out); }
        return out;
      };
      const assertClean = (text, label) => {
        must(text.indexOf(secret) < 0, label + ' 不含控制密钥');
        must(text.indexOf('vela_ctrl_') < 0, label + ' 不含 vela_ctrl_ 前缀');
        must(text.indexOf(os.homedir()) < 0, label + ' 不含 os.homedir()');
        must(text.indexOf('.lxp') < 0, label + ' 不含 .lxp 路径片段');
      };

      const okSnap = await mkClient().snapshot({});
      assertClean(JSON.stringify(okSnap), '成功轮 snapshot');
      state401.flag = true;
      const failSnap = await mkClient().snapshot({});
      assertClean(JSON.stringify(failSnap), '401 轮 snapshot');
      for (const k of collectKeys(okSnap.plans, []).concat(collectKeys(failSnap.plans, []))) {
        must(k !== 'controlKey' && k !== 'apiKey' && k.toLowerCase() !== 'controlkey' && k.toLowerCase() !== 'apikey',
          '计划中不含 controlKey/apiKey 键：' + k);
      }

      /* HTTP /api/quota 正文同样零泄露 */
      state401.flag = false;
      const srv = await startLocalQuotaApp(T, {
        quotaConfigDirs: [T.tmp('s10-leak-http-cfg')],
        quotaHomeDir: T.tmp('s10-leak-http-home'),
        quotaEnv: { OPENDESIGN_CONTROL_KEY: secret, OPENDESIGN_WORKSPACE_ID: WS_ID },
        quotaFetchImpl: fakeFetch,
      });
      try {
        const rOk = await httpGetJson(srv.base + '/api/quota');
        eq(rOk.status, 200);
        assertClean(rOk.text, 'HTTP 成功响应');
        state401.flag = true;
        const r401 = await httpGetJson(srv.base + '/api/quota?refresh=1');
        assertClean(r401.text, 'HTTP 401 响应');
      } finally {
        await srv.close();
      }

      for (const line of logs) {
        must(line.indexOf(secret) < 0 && line.indexOf('vela_ctrl_') < 0, 'console 输出不泄露控制密钥');
      }
    } finally {
      console.log = orig.log;
      console.warn = orig.warn;
      console.error = orig.error;
    }
  });

  /* ================= T-281 ================= */
  await ta('T-281 HTTP 端到端：智谱+OpenDesign 混合、9 键窗口、30 秒最小间隔缓存共用', async () => {
    const cfgDir = T.tmp('s10-e2e-cfg');
    writeJson(cfgDir, 'credentials.json', { 'account-provider:coding-plan:bigmodel-coding-plan': 'k-test-bm-e2e' });
    writeJson(cfgDir, 'provider_config.json', {
      config: {
        providerConfigRules: {
          providerRules: [{ providerId: 'qwen-coding-plan', config: { access: { apiKey: 'k-test-qwen-e2e' } } }],
        },
      },
    });
    const fakeCalls = [];
    let nowMs = Date.UTC(2026, 11, 27, 14, 0, 0);
    const fakeFetch = async (url, init) => {
      const u = String(url);
      fakeCalls.push(u);
      if (u.startsWith(QUOTA_ENDPOINTS.bigmodelHosts.bigmodel) || u.startsWith(QUOTA_ENDPOINTS.bigmodelHosts.zai)) {
        return okRes(BIGMODEL_FULL);
      }
      if (u.endsWith('/billing/preflight')) return okRes(OD_PREFLIGHT_OK);
      if (u.endsWith('/wallet/balance')) return okRes(OD_WALLET_OK);
      throw new Error('未预期外呼：' + u + ' ' + JSON.stringify(init && init.method));
    };
    const srv = await startLocalQuotaApp(T, {
      quotaFetchImpl: fakeFetch,
      quotaConfigDirs: [cfgDir],
      quotaHomeDir: T.tmp('s10-e2e-home'),
      quotaEnv: { OPENDESIGN_CONTROL_KEY: OD_KEY, OPENDESIGN_WORKSPACE_ID: WS_ID },
      quotaNow: () => nowMs,
    });
    try {
      const r1 = await httpGetJson(srv.base + '/api/quota');
      eq(r1.status, 200);
      eq(r1.headers.get('cache-control'), 'no-store');
      eqj(Object.keys(r1.json).sort(), ['ageSeconds', 'configFound', 'fetchedAt', 'minIntervalMs', 'ok', 'plans', 'refreshed', 'staleAfterMs']);
      eq(r1.json.ok, true);
      eq(r1.json.configFound, true);
      const ids = r1.json.plans.map(p => p.id);
      must(ids.includes('bigmodel') && ids.includes('opendesign'), 'plans 同时含 bigmodel 与 opendesign：' + JSON.stringify(ids));
      must(!ids.includes('qwen'), 'plans 不含 qwen');
      for (const p of r1.json.plans) {
        eq(p.kind, 'live');
        for (const w of p.windows) {
          must('period' in w && 'windowStart' in w, '每个窗口带 period 与 windowStart 键');
          must(w.period === null || ['h5', 'week', 'month'].includes(w.period), 'period 值合法');
          must(w.windowStart === null || typeof w.windowStart === 'string', 'windowStart 类型合法');
        }
      }
      const countAfterFirst = fakeCalls.length;
      must(countAfterFirst >= 3, '第一轮完成智谱+OpenDesign 外呼');

      nowMs += 10_000; /* 距首次外呼 10 秒（< 30 秒最小间隔） */
      const r2 = await httpGetJson(srv.base + '/api/quota?refresh=1');
      eq(r2.status, 200);
      eq(r2.json.refreshed, false, '30 秒内 refresh=1 返回缓存 refreshed:false');
      eq(fakeCalls.length, countAfterFirst, '30 秒内 refresh=1 假 fetch 调用次数不增加');
      must(r1.text.indexOf('k-test-bm-e2e') < 0 && r1.text.indexOf(OD_KEY) < 0, 'HTTP 正文不含任何密钥');
    } finally {
      await srv.close();
    }
  });

  /* ================= T-282 ================= */
  await ta('T-282 referenceRemaining 纯函数：周/月窗口、起点优先、边界与不画情形', async () => {
    const now = Date.parse('2027-03-05T10:00:00.000Z');
    const mkWeek = remDays => ({ period: 'week', windowStart: null, resetsAt: new Date(now + remDays * DAY_MS).toISOString() });

    eq(referenceRemaining(mkWeek(3.5), now), 50, '周窗剩 3.5 天 → 50');
    eq(referenceRemaining(mkWeek(1.75), now), 25, '周窗剩 1.75 天 → 25');
    eq(referenceRemaining(mkWeek(8), now), 100, '周窗剩 8 天（早于起点）→ 封顶 100');
    eq(referenceRemaining(mkWeek(-0.01), now), 0, '已过 resetsAt → 0');
    eq(referenceRemaining(mkWeek(0), now), 0, '恰好等于 resetsAt → 0');
    const wkReset = Date.parse(mkWeek(7).resetsAt);
    eq(referenceRemaining({ period: 'week', windowStart: null, resetsAt: new Date(wkReset).toISOString() }, wkReset - 7 * DAY_MS), 100, '恰好整周前 → 100');

    /* 有 windowStart 优先起止差：起点在 now 前 2 天、重置在 now 后 5 天（总长 7 天、剩 5 天）→ 71.4 */
    const withStart = {
      period: 'week',
      windowStart: new Date(now - 2 * DAY_MS).toISOString(),
      resetsAt: new Date(now + 5 * DAY_MS).toISOString(),
    };
    eq(referenceRemaining(withStart, now), 71.4, '起止差优先：5/7 → 71.4');

    /* 月窗无 windowStart：日历月回推 */
    eq(referenceRemaining({ period: 'month', windowStart: null, resetsAt: '2027-03-20T10:00:00.000Z' }, Date.parse('2027-03-05T10:00:00.000Z')),
      53.6, '3/20 重置往前一个月 2/20（28 天），3/5 剩 15 天 → 15/28=53.6');
    eq(referenceRemaining({ period: 'month', windowStart: null, resetsAt: '2027-03-31T00:00:00.000Z' }, Date.parse('2027-03-16T00:00:00.000Z')),
      48.4, '3/31 重置起点回推 2/28（31 天），3/16 剩 15 天 → 15/31=48.4');

    /* 不画情形 */
    const valid = mkWeek(3.5);
    const nullCases = [
      { period: 'h5', resetsAt: valid.resetsAt, windowStart: null },
      { period: null, resetsAt: valid.resetsAt, windowStart: null },
      { resetsAt: valid.resetsAt, windowStart: null },
      { period: 'week', resetsAt: null, windowStart: null },
      { period: 'week', resetsAt: 'bad', windowStart: null },
      { period: 'week', resetsAt: valid.resetsAt, windowStart: valid.resetsAt },
      { period: 'week', resetsAt: valid.resetsAt, windowStart: new Date(Date.parse(valid.resetsAt) + 1000).toISOString() },
      null,
      'not-object',
    ];
    for (const c of nullCases) eq(referenceRemaining(c, now), null, '不可算情形返回 null：' + JSON.stringify(c));
    eq(referenceRemaining(valid, NaN), null, 'nowMs 非有限数返回 null');

    /* 不看 usedPct/remainingPct */
    const rA = referenceRemaining(Object.assign({}, valid, { remainingPct: 0, usedPct: 100 }), now);
    const rB = referenceRemaining(Object.assign({}, valid, { remainingPct: 99, usedPct: 1 }), now);
    eq(rA, rB, '同窗口不同用量参考值相同');
    eq(rA, 50);

    /* IC10-3 真实感夹具期望 */
    const icRef = referenceRemaining(preWeekFixture(), Date.parse('2026-12-27T13:35:33.895Z'));
    must(icRef !== null && Math.abs(icRef - 84) < 0.15, 'IC10-3 每周窗参考约 84，实得 ' + icRef);
  });

  /* ================= T-283 ================= */
  await ta('T-283 面板参考线渲染：刻度位置/三档文案色类/不画情形/时间推进重算', async () => {
    const dom = makePanelDom();
    let nowMs = Date.parse('2026-12-27T00:00:00.000Z');
    const t0 = nowMs;
    let wins = [
      { key: 'wk', name: '周窗甲', usedPct: 40, remainingPct: 60, period: 'week', windowStart: null, resetsAt: new Date(t0 + 3.5 * DAY_MS).toISOString(), status: null, detail: null },
      { key: 'mo', name: '月窗乙', usedPct: 38, remainingPct: 62, period: 'month', windowStart: new Date(t0 - 6 * DAY_MS).toISOString(), resetsAt: new Date(t0 + 14 * DAY_MS).toISOString(), status: null, detail: null },
      { key: 'h5', name: '五小时丙', usedPct: 20, remainingPct: 80, period: 'h5', windowStart: null, resetsAt: new Date(t0 + 2 * 3600 * 1000).toISOString(), status: null, detail: null },
      { key: 'wk2', name: '无重置周丁', usedPct: 20, remainingPct: 80, period: 'week', windowStart: null, resetsAt: null, status: null, detail: null },
    ];
    const fetchImpl = async () => ({
      ok: true, status: 200,
      json: async () => ({
        ok: true, fetchedAt: new Date(nowMs).toISOString(), ageSeconds: 0, staleAfterMs: 60000,
        refreshed: true, minIntervalMs: 30000, configFound: true,
        plans: [{ id: 'opendesign', provider: 'OpenDesign', label: 'OpenDesign (GO)', kind: 'live', windows: wins, tightestUsedPct: 40, error: null, note: '钱包余额 $1.10' }],
      }),
    });
    const handle = mountQuotaPanel({
      doc: dom.doc, fetchImpl, quotaUrl: '/api/quota', authHeaders: () => ({}),
      store: makeFakeStore(), now: () => nowMs,
      setInterval: dom.fakeTimers.setInterval, clearInterval: dom.fakeTimers.clearInterval,
    });
    try {
      await handle.refresh();
      await drain();
      handle.open();
      await drain(4);
      must(fakeText(dom.panel).indexOf('未找到本机 ZCode 供应商配置') < 0, 'plans 非空不出现空态提示');

      const partsOf = (name) => {
        const row = findWindowRow(dom.panel, name);
        must(!!row, '找到窗口行：' + name);
        const bar = walkFake(row).find(e => hasClass(e, 'bar'));
        const planBox = row.parentNode || dom.panel;
        const rowsInBox = walkFake(planBox).filter(e => hasClass(e, 'qp-row'));
        const subsInBox = walkFake(planBox).filter(e => hasClass(e, 'qp-sub'));
        const sub = subsInBox[rowsInBox.indexOf(row)] || walkFake(row).find(e => hasClass(e, 'qp-sub'));
        must(!!bar && !!sub, '行内有 .bar 与对应 .qp-sub：' + name);
        const ticks = walkFake(bar).filter(e => hasClass(e, 'qp-ref'));
        const texts = walkFake(sub).filter(e => hasClass(e, 'qp-ref-text'));
        return { row, bar, sub, ticks, texts, text: fakeText(sub) };
      };

      /* 周窗：ref=50，剩余 60 → 领先 10 个点 */
      const wk = partsOf('周窗甲');
      eq(wk.ticks.length, 1, '周窗画 1 个 .qp-ref');
      eq(wk.ticks[0].style.left, '50%', 'left = 100 - 50 = 50%');
      eqj(Object.keys(wk.ticks[0].style), ['left'], '刻度内联样式只写 left');
      eq(wk.ticks[0].textContent, '', '刻度无文本');
      must(String(wk.ticks[0].title || wk.ticks[0].getAttribute('title')).includes('此刻应剩 50%'), 'title 写清应剩百分比');
      eq(wk.texts.length, 1, '周窗 1 个 .qp-ref-text');
      must(wk.text.includes('参考 50%') && wk.text.includes('领先 10 个点'), '周窗文案含参考与领先：' + wk.text);
      must(hasClass(wk.texts[0], 'qp-ref-good') || walkFake(wk.texts[0]).some(n => hasClass(n, 'qp-ref-good')), '领先带 qp-ref-good');

      /* 月窗：len 20 天 rem 14 天 → ref=70，剩余 62 → 落后 8 个点（qp-ref-mid） */
      const mo = partsOf('月窗乙');
      eq(mo.ticks.length, 1, '月窗画 .qp-ref');
      eq(mo.ticks[0].style.left, '30%');
      must(mo.text.includes('参考 70%') && mo.text.includes('落后 8 个点'), '月窗文案正确：' + mo.text);
      must(mo.texts[0] && hasClass(mo.texts[0], 'qp-ref-mid'), '落后 ≤15 点带 qp-ref-mid');

      /* 5 小时窗与 resetsAt:null 周窗不画 */
      const h5 = partsOf('五小时丙');
      eq(h5.ticks.length, 0, '5 小时窗不画 .qp-ref');
      must(!h5.text.includes('参考'), '5 小时窗 .qp-sub 不含「参考」');
      const wkNull = partsOf('无重置周丁');
      eq(wkNull.ticks.length, 0, 'resetsAt:null 不画 .qp-ref');
      must(!wkNull.text.includes('参考'), 'resetsAt:null 不出现「参考」字样');

      /* 落后 20 点 → qp-ref-warn；±0.5 内 → 接近参考；小数点保留一位 */
      wins = wins.map((w, i) => i === 0 ? Object.assign({}, w, { remainingPct: 30 }) : w);
      await handle.refresh();
      const wkWarn = partsOf('周窗甲');
      must(wkWarn.text.includes('落后 20 个点'), '落后 20 点文案：' + wkWarn.text);
      must(hasClass(wkWarn.texts[0], 'qp-ref-warn'), '带 qp-ref-warn');

      wins = wins.map((w, i) => i === 0 ? Object.assign({}, w, { remainingPct: 50.3 }) : w);
      await handle.refresh();
      const wkNear = partsOf('周窗甲');
      must(wkNear.text.includes('接近参考'), '±0.5 内显示接近参考：' + wkNear.text);
      must(!hasClass(wkNear.texts[0], 'qp-ref-good') && !hasClass(wkNear.texts[0], 'qp-ref-mid') && !hasClass(wkNear.texts[0], 'qp-ref-warn'),
        '接近参考不带三档告警色类');

      wins = wins.map((w, i) => i === 0 ? Object.assign({}, w, { remainingPct: 62.4 }) : w);
      await handle.refresh();
      must(partsOf('周窗甲').text.includes('领先 12.4 个点'), '小数差值保留一位且整数去 .0');

      /* 时间推进 1.75 天再刷新 → 参考 50 变 25，left 变 75% */
      wins = wins.map((w, i) => i === 0 ? Object.assign({}, w, { remainingPct: 60 }) : w);
      nowMs += 1.75 * DAY_MS;
      await handle.refresh();
      await drain();
      const wkMoved = partsOf('周窗甲');
      eq(wkMoved.ticks.length, 1);
      eq(wkMoved.ticks[0].style.left, '75%', '时间推进后刻度移到 75%');
      must(wkMoved.text.includes('参考 25%') && !wkMoved.text.includes('参考 50%'), '文本随时间更新为参考 25%：' + wkMoved.text);
    } finally {
      handle.destroy();
    }
    eq(dom.fakeTimers.timers.size, 0, 'destroy 后无残留定时器');
  });

  /* ================= T-284 ================= */
  await ta('T-284 源码核对：T-262 修订留痕、provider 去 Qwen 残留、chrome.css 参考线样式', async () => {
    const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const slice9Src = fs.readFileSync(path.join(root, 'app', 'tests', 'suite-slice9-reader-quota.mjs'), 'utf8');
    must(!slice9Src.includes('qwenConsole'), 'slice9 套件不再出现 qwenConsole');
    must(!/sources\.find\([^\n]*id\s*===\s*'qwen'/.test(slice9Src), 'slice9 不再 find id === qwen 存在断言');
    must(!/plans\.find\([^\n]*id\s*===\s*'qwen'/.test(slice9Src), 'slice9 不再从 plans find qwen 断言存在');
    const t262Start = slice9Src.indexOf("'T-262 ");
    const t263Start = slice9Src.indexOf("'T-263 ");
    must(t262Start > 0 && t263Start > t262Start, '定位 T-262 块');
    const t262Body = slice9Src.slice(t262Start, t263Start);
    must(t262Body.includes('2026-12-27 切片 10') && t262Body.includes('0A D-74'), 'T-262 修订处含切片 10 D-74 留痕注释');
    must(t262Body.includes("!sources.some(s => s.id === 'qwen' || s.kind !== 'live')"), 'T-262 第一处修订断言符合登记表');
    must(t262Body.includes("!snap.plans.some(p => p.id === 'qwen')") && t262Body.includes("snap.plans.every(p => p.kind === 'live')"),
      'T-262 第二处修订断言符合登记表');
    must(t262Body.includes("'qwen-coding-plan'"), 'T-262 保留 qwen-coding-plan 假供应商作反例输入');

    const providerSrc = fs.readFileSync(path.join(root, 'app', 'quota-provider.js'), 'utf8');
    must(!providerSrc.includes('qwenConsole'), 'quota-provider.js 不含 qwenConsole');
    must(!providerSrc.includes('linkPlan'), 'quota-provider.js 不含 linkPlan');

    const cssSrc = fs.readFileSync(path.join(root, 'app', 'src', 'chrome.css'), 'utf8');
    const ruleBody = (re, label) => {
      const m = cssSrc.match(re);
      must(m && m[1] !== undefined, 'chrome.css 存在规则：' + label);
      return m[1];
    };
    const barBody = ruleBody(/#quotaPanel\s+\.qp-row\s+\.bar\s*\{([^}]*)\}/, '.qp-row .bar');
    must(/position\s*:\s*relative/.test(barBody), '.qp-row .bar 含 position:relative');
    ruleBody(/#quotaPanel\s+\.qp-ref\s*\{([^}]*)\}/, '.qp-ref');
    ruleBody(/#quotaPanel\s+\.qp-ref-good\s*\{([^}]*)\}/, '.qp-ref-good');
    ruleBody(/#quotaPanel\s+\.qp-ref-mid\s*\{([^}]*)\}/, '.qp-ref-mid');
    ruleBody(/#quotaPanel\s+\.qp-ref-warn\s*\{([^}]*)\}/, '.qp-ref-warn');
  });
}

function preWeekFixture() {
  return {
    period: 'week',
    windowStart: '2026-12-26T10:38:50.000Z',
    resetsAt: '2027-01-02T10:38:50.000Z',
  };
}
