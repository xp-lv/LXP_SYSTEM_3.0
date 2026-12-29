/* 切片 5：实时通道与阅读器页控制器（K-56）
   - T-99 / F-30 / F-33：两种 transport 的信封白名单、字段黑名单、64KB 上限、storage 兜底
   - T-109：编号 computeNoteOrder 两端一致
   - T-115：阅读器竖屏 CSS 与静态页约束
   - T-106（组件部分）：pdf-reader badge/hover/onAnchorClick/goToAnchor
   - T-117：阅读器鉴权头、XSS 文本化与参数校验
   - T-100：阅读器只读（所有请求仅 GET）与连接状态机
   - T-104（阅读器侧）/ T-105（阅读器侧）：选区→selection-ready/open-canvas；view-state 节流
   - T-120：通道完全不可用时降级，不进安全状态
   全部用一次性假 DOM / 假 fetch / 假总线与可控时钟，不碰真实存储与网络。 */
import fs from 'node:fs';
import {
  tick, drain, deferred, mkRes, makeLocalStorage, makePaper, makeSummaryNote,
  makeAnchoredNote, makeScheduler, makeControlledClock, makeFakeBus,
  makeFakeStorageBus, withFakeBrowser,
} from './helpers-paper-ui.mjs';
import * as live from '../src/paper-live-channel.js';
import * as readerPage from '../src/reader-page.js';

function must(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function deep(x) { return JSON.parse(JSON.stringify(x)); }
function walkEls(node, out) {
  const arr = out || [];
  if (!node) return arr;
  const children = Array.isArray(node._children)
    ? node._children
    : (node.childNodes ? Array.prototype.slice.call(node.childNodes) : []);
  for (const c of children) {
    if (!c) continue;
    arr.push(c);
    walkEls(c, arr);
  }
  return arr;
}
function findByClass(root, cls) {
  return walkEls(root, []).filter(el => String(el.className || '').split(/\s+/).includes(cls));
}
function findByTag(root, tag) {
  const up = String(tag).toUpperCase();
  return walkEls(root, []).filter(el => String(el.tagName || '').toUpperCase() === up);
}
function textOf(root) {
  const parts = [];
  const self = String(root.textContent || '');
  if (self) parts.push(self);
  for (const el of walkEls(root, [])) {
    if (typeof el.textContent === 'string' && el.textContent) parts.push(el.textContent);
    if (typeof el.title === 'string' && el.title) parts.push(el.title);
  }
  return parts.join('\n');
}
function makeReadyPaper(id, title) {
  const p = makePaper(id, title);
  p.pdfStatus = 'ready';
  p.pdf = { id: 'sha256:' + 'a'.repeat(64), filename: 'demo.pdf', size: 1234, pages: 3 };
  return p;
}
function makeFakeChannel(opts) {
  const o = opts || {};
  const id = o.instanceId || 'inst_reader0001';
  const transport = o.transport || 'broadcast';
  const ch = {
    sent: [],
    started: false,
    closed: false,
    closeCount: 0,
    context: null,
    handlers: null,
    getState() { return { instanceId: id, transport: transport, online: false }; },
    setContext(ctx) { ch.context = ctx; return true; },
    start(h) { ch.started = true; ch.handlers = h || {}; },
    send() {
      const args = Array.prototype.slice.call(arguments);
      ch.sent.push(args);
      return transport !== 'none';
    },
    close() { ch.closed = true; ch.closeCount++; },
    emit(msg) {
      if (ch.handlers && typeof ch.handlers.onMessage === 'function') return ch.handlers.onMessage(msg);
      return false;
    },
  };
  return ch;
}
function makeFakePdfFactory(opts) {
  const o = opts || {};
  const state = {
    opts: [],
    anchors: [],
    goToAnchor: [],
    goToPage: [],
    clearSelection: 0,
    destroyed: 0,
    visible: o.visible || [],
    zoom: { scale: 1.5, mode: 'fit', calls: { zoomIn: 0, zoomOut: 0, fitWidth: 0, setZoom: 0 } },
  };
  function factory(config) {
    state.opts.push(config);
    const api = {
      setAnchors(list) { state.anchors = Array.isArray(list) ? list.slice() : []; },
      goToAnchor(a) { state.goToAnchor.push(a); return true; },
      goToPage(p) { state.goToPage.push(p); },
      getVisibleAnchors() {
        return typeof state.visible === 'function' ? state.visible() : state.visible.slice();
      },
      clearSelection() { state.clearSelection++; },
      destroy() { state.destroyed++; },
    };
    if (o.zoom) {
      api.zoomIn = function () {
        state.zoom.calls.zoomIn++;
        state.zoom.mode = 'manual';
        state.zoom.scale = Math.min(4, state.zoom.scale * 1.25);
        return true;
      };
      api.zoomOut = function () {
        state.zoom.calls.zoomOut++;
        state.zoom.mode = 'manual';
        state.zoom.scale = Math.max(0.25, state.zoom.scale / 1.25);
        return true;
      };
      api.fitWidth = function () {
        state.zoom.calls.fitWidth++;
        state.zoom.mode = 'fit';
        state.zoom.scale = 1.5;
        return true;
      };
      api.setZoom = function (z) {
        state.zoom.calls.setZoom++;
        state.zoom.mode = 'manual';
        state.zoom.scale = Number(z) || 1;
        return true;
      };
      api.getZoom = function () { return state.zoom.scale; };
      api.getZoomMode = function () { return state.zoom.mode; };
      api.isFitWidth = function () { return state.zoom.mode === 'fit'; };
    }
    return api;
  }
  factory.state = state;
  return factory;
}
async function waitFor(fn, label) {
  for (let i = 0; i < 160; i++) {
    if (fn()) return;
    await tick();
  }
  throw new Error('等待超时：' + (label || ''));
}
function stripCssComments(s) {
  return String(s).replace(/\/\*[\s\S]*?\*\//g, '');
}
function cssRuleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(escaped + '\\s*\\{([^}]*)\\}').exec(css);
  return m ? m[1] : null;
}
function cssProp(body, name) {
  const m = new RegExp('(?:^|;)\\s*' + name + '\\s*:\\s*([^;]+)', 'i').exec(body || '');
  return m ? m[1].trim() : null;
}

/* ── 实时通道契约环境（broadcast / storage / bc-throws） ── */
function makeTransportEnv(mode) {
  const clock = makeControlledClock(1000);
  const bus = makeFakeBus();
  const storageBus = makeFakeStorageBus();
  const writtenKeys = [];
  const injectWrittenKeys = [];
  function wrapClient(client, sink) {
    const ls = client.localStorage;
    const origSet = ls.setItem;
    const origRemove = ls.removeItem;
    ls.setItem = function (k, v) {
      (sink || writtenKeys).push(String(k));
      return origSet.call(ls, k, v);
    };
    ls.removeItem = function (k) { return origRemove.call(ls, k); };
    return client;
  }
  const effectiveTransport = mode === 'broadcast' ? 'broadcast' : 'storage';
  let injectBc = null;
  let injectClient = null;
  let injectSeq = 0;
  function makeClientWithBus() {
    return wrapClient(storageBus.makeClient(), writtenKeys);
  }
  function makeChannel(instanceId, extra) {
    const e = extra || {};
    const opts = {
      instanceId: instanceId,
      paperId: e.paperId === undefined ? 'p_a' : e.paperId,
      now: clock.now,
      setTimeout: clock.setTimeout,
      clearTimeout: clock.clearTimeout,
    };
    if (e.role !== undefined) opts.role = e.role;
    if (mode === 'broadcast') {
      opts.BroadcastChannel = bus.BroadcastChannel;
    } else {
      if (mode === 'bc-throws') {
        class ThrowingBC { constructor() { throw new Error('BroadcastChannel unavailable'); } }
        opts.BroadcastChannel = ThrowingBC;
      } else {
        opts.BroadcastChannel = null;
      }
      const c = makeClientWithBus();
      opts.localStorage = c.localStorage;
      opts.addEventListener = c.addEventListener;
      opts.removeEventListener = c.removeEventListener;
    }
    return live.createLiveChannel(opts);
  }
  function inject(msg) {
    if (effectiveTransport === 'broadcast') {
      if (!injectBc) injectBc = new bus.BroadcastChannel(live.LIVE_CHANNEL_NAME);
      injectBc.postMessage(msg);
      return;
    }
    if (!injectClient) injectClient = wrapClient(storageBus.makeClient(), injectWrittenKeys);
    const value = typeof msg === 'string' ? msg : JSON.stringify(msg);
    const key = live.LIVE_STORAGE_KEY_PREFIX + 'inst_injector0001.' + (++injectSeq);
    injectClient.localStorage.setItem(key, value);
    injectClient.localStorage.removeItem(key);
  }
  function injectRawKey(key, value) {
    if (!injectClient) injectClient = wrapClient(storageBus.makeClient(), injectWrittenKeys);
    injectClient.localStorage.setItem(key, value);
    injectClient.localStorage.removeItem(key);
  }
  function cleanup() {
    try { if (injectBc) injectBc.close(); } catch (_) {}
  }
  return {
    mode: mode,
    clock: clock,
    bus: bus,
    storageBus: storageBus,
    writtenKeys: writtenKeys,
    injectWrittenKeys: injectWrittenKeys,
    effectiveTransport: effectiveTransport,
    makeChannel: makeChannel,
    inject: inject,
    injectRawKey: injectRawKey,
    cleanup: cleanup,
  };
}

function makeBadMessages() {
  const base = {
    v: 1, from: 'inst_injector0001', to: null, paperId: 'p_a',
    type: 'ping', seq: 1, payload: { role: 'reader' },
  };
  const bads = [
    Object.assign({}, base, { v: 99 }),
    Object.assign({}, base, { type: 'evil', payload: {} }),
    Object.assign({}, base, { to: 'inst_other0001' }),
    Object.assign({}, base, { to: undefined }),
    Object.assign({}, base, { from: 'bad_from' }),
    Object.assign({}, base, { paperId: 'bad' }),
    Object.assign({}, base, { paperId: 'p_other' }),
    Object.assign({}, base, { seq: 0 }),
    Object.assign({}, base, { payload: { role: 'reader', body: 'x' } }),
    Object.assign({}, base, { payload: { role: 'reader', baseUpdatedAt: 'T0' } }),
    Object.assign({}, base, { payload: { role: 'reader', content: 'x' } }),
    Object.assign({}, base, { payload: { role: 'reader', baseContentHash: 'h' } }),
    Object.assign({}, base, { payload: {} }),
    Object.assign({}, base, { payload: { role: 'unknown' } }),
    Object.assign({}, base, { payload: null }),
    Object.assign({}, base, { payload: [] }),
    Object.assign({}, base, { payload: 'x' }),
    Object.assign({}, base, { type: 'reader-hello', payload: { page: 0 } }),
    Object.assign({}, base, { type: 'open-canvas', payload: { readerInstanceId: 'inst_other0001', focusNoteId: null } }),
    Object.assign({}, base, { type: 'open-canvas', payload: { readerInstanceId: base.from } }),
    Object.assign({}, base, { type: 'canvas-open', payload: { canvasInstanceId: base.from, visible: 'yes' } }),
    Object.assign({}, base, { type: 'canvas-open', payload: { canvasInstanceId: 'inst_other0001', visible: true } }),
    Object.assign({}, base, { type: 'canvas-closed', payload: { reason: 'other' } }),
    Object.assign({}, base, { type: 'view-state', payload: { page: 1, visibleNoteIds: new Array(501).fill('pn_1') } }),
    Object.assign({}, base, { type: 'view-state', payload: { page: 1, visibleNoteIds: ['bad-id'] } }),
    Object.assign({}, base, { type: 'selection-ready', payload: { anchor: { page: 1, quote: 'x'.repeat(1001) } } }),
    Object.assign({}, base, { type: 'selection-ready', payload: { anchor: { page: 1, rects: [[0.1, 0.2, 0.3]] } } }),
    Object.assign({}, base, { type: 'selection-ready', payload: { anchor: { page: 1, body: 'x' } } }),
    Object.assign({}, base, { type: 'goto-anchor', payload: { noteId: 'pn_1', page: 1, extra: 1 } }),
    Object.assign({}, base, { type: 'goto-anchor', payload: { noteId: 'pn_1', page: 1, quote: 'x'.repeat(1001) } }),
    Object.assign({}, base, { type: 'hover-anchor', payload: { noteId: 'pn_1', on: 'true' } }),
    Object.assign({}, base, { type: 'notes-changed', payload: {} }),
    Object.assign({}, base, { type: 'selection-ready', payload: { anchor: { page: 1, rects: new Array(8000).fill([0.1, 0.2, 0.3, 0.4]) } } }),
  ];
  return bads;
}

async function runCoreContract(env, opts) {
  const o = opts || {};
  const legal = o.legal !== false;
  const expectedTransport = env.effectiveTransport;
  const chA = env.makeChannel('inst_reader0001');
  const chB = env.makeChannel('inst_canvas0001');
  const gotA = [];
  const gotB = [];
  try {
    must(chA.getState().transport === expectedTransport, 'A transport 应为 ' + expectedTransport + '，实得 ' + chA.getState().transport);
    must(chB.getState().transport === expectedTransport, 'B transport 应为 ' + expectedTransport);
    must(chA.getState().instanceId === 'inst_reader0001', 'instanceId 应保持注入值');
    must(chA.getState().online === false, '初始 online 应为 false');
    chA.start({ onMessage: function (m) { gotA.push(m); } });
    chA.start({ onMessage: function () { throw new Error('重复 start 不应重置 handler'); } });
    chB.start({ onMessage: function (m) { gotB.push(m); } });

    /* 1) 恶意/畸形注入：全部丢弃，online 保持 false */
    const bads = makeBadMessages();
    for (const b of bads) env.inject(b);
    if (env.effectiveTransport === 'storage') {
      env.inject('{not json');
      env.injectRawKey('lxp.other.key', JSON.stringify({
        v: 1, from: 'inst_injector0001', to: null, paperId: 'p_a',
        type: 'ping', seq: 9999, payload: { role: 'reader' },
      }));
    }
    must(gotA.length === 0 && gotB.length === 0, '非法消息不应送达（A=' + gotA.length + ' B=' + gotB.length + '）');
    must(chA.getState().online === false && chB.getState().online === false, '非法消息不应更新 lastPeerAt / online');

    const nextSeq = { A: 0, B: 0 };
    const legalMsgs = [
      { from: 'A', type: 'ping', to: null, payload: { role: 'reader' }, expect: 'B' },
      { from: 'A', type: 'bye', to: null, payload: { role: 'reader' }, expect: 'B' },
      { from: 'A', type: 'reader-hello', to: null, payload: { page: 3 }, expect: 'B' },
      { from: 'A', type: 'open-canvas', to: null, payload: { readerInstanceId: 'inst_reader0001', focusNoteId: 'pn_n1' }, expect: 'B' },
      { from: 'B', type: 'canvas-open', to: 'inst_reader0001', payload: { canvasInstanceId: 'inst_canvas0001', visible: true }, expect: 'A' },
      { from: 'B', type: 'canvas-closed', to: 'inst_reader0001', payload: { reason: 'user-close' }, expect: 'A' },
      { from: 'A', type: 'view-state', to: null, payload: { page: 2, visibleNoteIds: ['pn_1', 'pn_2'] }, expect: 'B' },
      { from: 'A', type: 'selection-ready', to: null, payload: { anchor: { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'hello' } }, expect: 'B' },
      { from: 'A', type: 'selection-ready', to: null, payload: { anchor: { page: 1 } }, expect: 'B' },
      { from: 'B', type: 'goto-anchor', to: null, payload: { noteId: 'pn_1', page: 2 }, expect: 'A' },
      { from: 'B', type: 'goto-anchor', to: 'inst_reader0001', payload: { noteId: 'pn_1', page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q' }, expect: 'A' },
      { from: 'B', type: 'hover-anchor', to: 'inst_reader0001', payload: { noteId: 'pn_1', on: true }, expect: 'A' },
      { from: 'B', type: 'hover-anchor', to: null, payload: { noteId: null, on: false }, expect: 'A' },
      { from: 'A', type: 'notes-changed', to: null, payload: { noteId: 'pn_2' }, expect: 'B' },
      { from: 'A', type: 'notes-changed', to: null, payload: { noteId: null }, expect: 'B' },
    ];
    if (legal) {
      /* 2) 11 种合法消息：送达回调且字段不变、seq 自 1 递增 */
      const seenTypes = {};
      for (const spec of legalMsgs) {
        const sender = spec.from === 'A' ? chA : chB;
        const target = spec.expect === 'A' ? gotA : gotB;
        const other = spec.expect === 'A' ? gotB : gotA;
        const beforeTarget = target.length;
        const beforeOther = other.length;
        const beforeSender = sender === chA ? gotA.length : gotB.length;
        const seq = ++nextSeq[spec.from];
        const ok = sender.send(spec.type, 'p_a', spec.to, spec.payload);
        must(ok === true, '合法 send 应返回 true：' + spec.type);
        must(target.length === beforeTarget + 1, '接收回调应收到 ' + spec.type + '（期望 ' + spec.expect + '）');
        must(other.length === beforeOther, '非目标实例不应收到 ' + spec.type);
        const got = target[target.length - 1];
        must(got.v === 1, 'v 应为 1');
        must(got.from === (spec.from === 'A' ? 'inst_reader0001' : 'inst_canvas0001'), 'from 应保持');
        must(got.to === spec.to, 'to 应保持：' + spec.type);
        must(got.paperId === 'p_a', 'paperId 应保持');
        must(got.type === spec.type, 'type 应保持');
        must(got.seq === seq, spec.type + ' seq 应为 ' + seq + ' 实得 ' + got.seq);
        must(JSON.stringify(got.payload) === JSON.stringify(spec.payload), spec.type + ' payload 应保持不变');
        seenTypes[got.type] = true;
        void beforeSender;
      }
      live.LIVE_MESSAGE_TYPES.forEach(function (t) {
        must(seenTypes[t] === true, '未覆盖合法消息类型：' + t);
      });
      must(gotA.length > 0 && gotB.length > 0, '两端都应收到过消息');
      must(chA.getState().online === true && chB.getState().online === true, '收到合法同篇消息后 online 应为 true');

      /* 3) 过期/非法消息不改 lastPeerAt：先推进 10s，再注入非法；16s 后应判离线 */
      env.clock.advance(10000);
      must(chA.getState().online === true && chB.getState().online === true, '15s 内仍在线');
      env.inject(Object.assign({}, makeBadMessages()[0], { payload: { role: 'reader' } }));
      env.inject(Object.assign({}, makeBadMessages()[3]));
      must(chA.getState().online === true && chB.getState().online === true, '非法消息不改 lastPeerAt');
      env.clock.advance(6000);
      must(chA.getState().online === false && chB.getState().online === false, '超过 15s 无合法消息应离线');

      /* 4) 同发送实例重复 seq 忽略 */
      const gotABefore = gotA.length, gotBBefore = gotB.length;
      const dupMsg = {
        v: 1, from: 'inst_injector0001', to: null, paperId: 'p_a',
        type: 'ping', seq: 77, payload: { role: 'reader' },
      };
      env.inject(dupMsg);
      must(gotA.length === gotABefore + 1 && gotB.length === gotBBefore + 1, '唯一 seq 的合法消息应送达');
      env.inject(dupMsg);
      must(gotA.length === gotABefore + 1 && gotB.length === gotBBefore + 1, '重复 seq 应被忽略');
    }

    /* 5) send 自检：非法 patch 返回 false 不抛、不发送 */
    const beforeA = gotA.length, beforeB = gotB.length;
    const badSends = [
      chA.send('evil', 'p_a', null, {}),
      chA.send('ping', 'bad', null, { role: 'reader' }),
      chA.send('ping', 'p_a', null, { role: 'reader', body: 'x' }),
      chA.send('ping', 'p_a', null, { role: 'reader', baseUpdatedAt: 'T0' }),
      chA.send('open-canvas', 'p_a', null, { readerInstanceId: 'inst_other0001', focusNoteId: null }),
      chA.send('view-state', 'p_a', null, { page: 1, visibleNoteIds: ['bad'] }),
      chA.send('selection-ready', 'p_a', null, { anchor: { page: 1, rects: [[1, 2, 3]] } }),
      chA.send('hover-anchor', 'p_a', null, { noteId: 'pn_1', on: 'yes' }),
      chA.send('goto-anchor', 'p_a', null, { noteId: 'pn_1', page: 1, quote: 'x'.repeat(1001) }),
      chA.send('selection-ready', 'p_a', null, { anchor: { page: 1, rects: new Array(8000).fill([0.1, 0.2, 0.3, 0.4]) } }),
      chA.send('ping', 'p_a', null, null),
    ];
    badSends.forEach(function (r, i) { must(r === false, '非法 send #' + i + ' 应返回 false'); });
    must(gotA.length === beforeA && gotB.length === beforeB, '非法 send 不应送达');

    /* 6) to 为他人：语法合法但接收方忽略；to 定向到自己可送达 */
    must(chA.send('ping', 'p_a', 'inst_other0001', { role: 'reader' }) === true, '定向他人的合法信封 send 返回 true');
    must(gotA.length === beforeA && gotB.length === beforeB, 'to 非本实例应被忽略');
    must(chA.send('ping', 'p_a', 'inst_canvas0001', { role: 'reader' }) === true, '定向 B 的合法信封返回 true');
    must(gotB.length === beforeB + 1, '定向到 B 应送达');
    const directed = gotB[gotB.length - 1];
    must(directed.to === 'inst_canvas0001', '定向消息 to 应保持');

    /* 7) paperId 为空时用 ctx.paperId；view-state.visibleNoteIds 超 500 截断且不改入参 */
    const beforeOm = gotB.length;
    must(chA.send('ping', null, null, { role: 'reader' }) === true, '省略 paperId 应使用 ctx.paperId');
    must(gotB.length === beforeOm + 1 && gotB[gotB.length - 1].paperId === 'p_a', 'ctx.paperId 应填入信封');
    const manyIds = [];
    for (let i = 0; i < 600; i++) manyIds.push('pn_' + i);
    const beforeTrunc = gotB.length;
    must(chA.send('view-state', 'p_a', null, { page: 4, visibleNoteIds: manyIds }) === true, '超 500 的 view-state 应截断后发送');
    must(gotB.length === beforeTrunc + 1, '截断后的 view-state 应送达');
    const trunc = gotB[gotB.length - 1];
    must(trunc.payload.visibleNoteIds.length === live.LIVE_MAX_VISIBLE_IDS, 'visibleNoteIds 应截断到 500');
    must(manyIds.length === 600, '原入参数组不应被修改');
  } finally {
    chA.close();
    chA.close();
    chB.close();
  }
  must(env.clock.pending() === 0, 'close 后不应残留通道定时器');
  if (env.effectiveTransport === 'storage') {
    must(Object.keys(env.storageBus.dump()).length === 0, 'storage 临时键写后即删，dump 应为空');
    must(env.writtenKeys.length > 0, 'storage 路径应有通道写入记录');
    env.writtenKeys.forEach(function (k) {
      must(k.indexOf(live.LIVE_STORAGE_KEY_PREFIX) === 0, '通道只允许写 lxp.plr.live. 前缀键，实得 ' + k);
    });
  }
}

export async function run(T) {
  const { ta, eq } = T;

  await ta('T-99 实时通道信封与传输一致性（BroadcastChannel + storage 两套 transport）', async () => {
    for (const mode of ['broadcast', 'storage']) {
      const env = makeTransportEnv(mode);
      try {
        await runCoreContract(env, { legal: true });
        /* setContext：paperId 固定后不可改，role 可补设；心跳 ping 5s */
        const clock = env.clock;
        const c1 = env.makeChannel('inst_ctx0001', { paperId: null });
        const c2 = env.makeChannel('inst_ctx0002', { paperId: null });
        const got1 = [], got2 = [];
        try {
          must(c1.setContext({ paperId: 'p_a', role: 'reader' }) === true, '首次 setContext 应成功');
          must(c1.setContext({ paperId: 'p_b', role: 'reader' }) === false, 'paperId 固定后改不同值应失败');
          must(c1.setContext({ role: 'canvas' }) === true, 'role 可补设');
          must(c1.setContext({ role: 'reader' }) === true, 'role 可再设回阅读器');
          must(c1.setContext({ paperId: 'bad' }) === false, '非法 paperId 应拒绝');
          must(c1.setContext({ role: 'other' }) === false, '非法 role 应拒绝');
          c1.start({ onMessage: function (m) { got1.push(m); } });
          c2.setContext({ paperId: 'p_a', role: 'canvas' });
          c2.start({ onMessage: function (m) { got2.push(m); } });
          must(clock.pending() >= 2, '启动心跳后应有两个通道定时器');
          /* 省略 paperId 的 send 用的是固定的 p_a */
          const before2 = got2.length;
          must(c1.send('ping', null, null, { role: 'canvas' }) === true, '固定 paperId 后省略 paperId 可发送');
          must(got2.length === before2 + 1 && got2[got2.length - 1].paperId === 'p_a', '发送应带固定的 p_a');
          got1.length = 0; got2.length = 0;
          clock.advance(live.LIVE_HEARTBEAT_MS);
          must(got1.some(function (m) { return m.type === 'ping' && m.payload.role === 'canvas'; }), '心跳应发送 ping(role=canvas)');
          must(got2.some(function (m) { return m.type === 'ping' && m.payload.role === 'reader'; }), '心跳应发送 ping(role=reader)');
          must(c1.getState().online === true && c2.getState().online === true, '收到心跳后两端在线');
        } finally {
          c1.close();
          c2.close();
        }
        must(clock.pending() === 0, '关闭后心跳定时器应清空');
      } finally {
        env.cleanup();
      }
    }
  });

  await ta('F-30 BroadcastChannel 缺失/构造抛错自动退到 storage，契约行为一致', async () => {
    /* 显式注入 null（等价于全局 undefined）已在 T-99 storage 跑过；这里验证构造抛错同样回退 storage */
    const env = makeTransportEnv('bc-throws');
    try {
      const ch = env.makeChannel('inst_probe0001');
      must(ch.getState().transport === 'storage', '构造抛错应退到 storage，实得 ' + ch.getState().transport);
      ch.close();
      await runCoreContract(env, { legal: true });
    } finally {
      env.cleanup();
    }
    /* 构造器省略但全局 BroadcastChannel 缺失（临时移除）也应退到 storage */
    const saved = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel');
    try {
      Object.defineProperty(globalThis, 'BroadcastChannel', { value: undefined, configurable: true, writable: true });
      const bus = makeFakeStorageBus();
      const c = bus.makeClient();
      const clock = makeControlledClock(0);
      const ch = live.createLiveChannel({
        instanceId: 'inst_probe0002',
        paperId: 'p_a',
        localStorage: c.localStorage,
        addEventListener: c.addEventListener,
        removeEventListener: c.removeEventListener,
        now: clock.now,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
      });
      must(ch.getState().transport === 'storage', '全局无 BroadcastChannel 时应退到 storage');
      ch.close();
      must(Object.keys(bus.dump()).length === 0, '探针键应已删除');
    } finally {
      if (saved) Object.defineProperty(globalThis, 'BroadcastChannel', saved);
      else delete globalThis.BroadcastChannel;
    }
  });

  await ta('F-33 恶意/畸形实时消息两种 transport 全部丢弃：零 fetch、零未捕获异常、storage 只写前缀键且清空', async () => {
    const realFetch = globalThis.fetch;
    let fetchCalls = 0;
    globalThis.fetch = function () { fetchCalls++; return Promise.reject(new Error('通道模块不得 fetch')); };
    try {
      for (const mode of ['broadcast', 'storage']) {
        const env = makeTransportEnv(mode);
        try {
          await runCoreContract(env, { legal: false });
        } finally {
          env.cleanup();
        }
      }
    } finally {
      if (realFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = realFetch;
    }
    eq(fetchCalls, 0, '实时通道不应调用 fetch');
    /* validateLiveMessage 纯函数：畸形输入永抛不出 */
    const weird = [null, undefined, 1, 'not json', [], {}, { v: 1, from: 'x', to: null, paperId: 'p_a', type: 'ping', seq: 1, payload: { role: 'reader' } }];
    weird.forEach(function (w) {
      const r = live.validateLiveMessage(w, 'inst_reader0001');
      must(r && r.ok === false, '畸形输入应返回 ok:false');
    });
  });

  await ta('T-109 编号 computeNoteOrder 两端一致：稳定排序、软删排除、summary 排最后、纸团与 badge 同号', async () => {
    function mk(id, page, y, createdAt, extra) {
      const e = extra || {};
      const n = makeAnchoredNote('p_ord', id, 'body-' + id,
        e.anchor !== undefined ? e.anchor : { page: page, rects: [[0.1, y, 0.5, y + 0.1]], quote: 'q-' + id });
      if (e.anchor !== undefined) n.anchor = e.anchor;
      n.createdAt = createdAt;
      if (e.type) n.type = e.type;
      if (e.deletedAt) n.deletedAt = e.deletedAt;
      return n;
    }
    const notes = [
      mk('pn_a', 1, 0.32, '2026-01-01T00:00:00Z'),
      mk('pn_b', 1, 0.10, '2026-01-02T00:00:00Z'),
      mk('pn_c', 1, 0.32, '2026-01-02T00:00:00Z'),
      mk('pn_d', 1, 0.32, '2026-01-03T00:00:00Z'),
      mk('pn_e', 1, 0.32, '2026-01-03T00:00:00Z'),
      mk('pn_f', 2, 0.50, '2026-01-01T00:00:00Z'),
      mk('pn_g', 3, 0.50, '2026-01-01T00:00:00Z'),
      mk('pn_noanchor', null, 0, '2026-01-01T00:00:00Z', { anchor: null }),
      mk('pn_summary', null, 0, '2026-01-09T00:00:00Z', { type: 'paper-summary', anchor: null }),
      mk('pn_del', 1, 0, '2026-01-01T00:00:00Z', { deletedAt: '2026-01-05T00:00:00Z' }),
    ];
    const expected = ['pn_b', 'pn_a', 'pn_c', 'pn_d', 'pn_e', 'pn_f', 'pn_g', 'pn_noanchor', 'pn_summary'];
    const snapshot = deep(notes);
    const n = notes.length;
    for (let i = 0; i < 20; i++) {
      let arr = notes.slice();
      if (i % 2 === 1) arr.reverse();
      const shift = (i * 7) % n;
      arr = arr.slice(shift).concat(arr.slice(0, shift));
      const order = live.computeNoteOrder(arr);
      eq(order.ids, expected, '第 ' + i + ' 次打乱后顺序应一致');
      expected.forEach(function (id, idx) {
        eq(order.byId.get(id), idx + 1, 'byId ' + id);
      });
      eq(order.byId.has('pn_del'), false, '软删笔记不应编号');
      must(order.byId instanceof Map, 'byId 必须是 Map');
    }
    eq(notes, snapshot, 'computeNoteOrder 不应修改入参');
    /* 非对象/空数组安全 */
    const mixed = live.computeNoteOrder([null, 5, 'x', undefined, notes[0]]);
    eq(mixed.ids, ['pn_a']);

    /* 阅读器纸团文本、setAnchors badge 与纯函数编号一致 */
    await withFakeBrowser(async (b) => {
      const root = b.doc.createElement('div');
      const printNotes = [
        mk('pn_1', 2, 0.4, '2026-01-02T00:00:00Z'),
        mk('pn_2', 1, 0.1, '2026-01-01T00:00:00Z'),
        mk('pn_3', 1, 0.2, '2026-01-03T00:00:00Z'),
        mk('pn_sum', null, 0, '2026-01-04T00:00:00Z', { type: 'paper-summary', anchor: null }),
        mk('pn_gone', 1, 0.05, '2026-01-01T00:00:00Z', { deletedAt: '2026-01-05T00:00:00Z' }),
      ];
      const paper = makeReadyPaper('p_ord', '编号测试');
      const calls = [];
      const fetchImpl = function (url, init) {
        calls.push(init && init.method);
        if (/\/notes$/.test(url)) return Promise.resolve(mkRes({ notes: printNotes }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const clock = makeControlledClock(0);
      const ch = makeFakeChannel();
      const pdf = makeFakePdfFactory();
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_ord', win: b.win, doc: b.doc, fetchImpl: fetchImpl,
        channel: ch, pdfFactory: pdf, toastFn: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain();
        eq(ctl.getState().order.ids, ['pn_2', 'pn_3', 'pn_1', 'pn_sum']);
        eq(ctl.getState().order.byId.pn_2, 1);
        eq(ctl.getState().order.byId.pn_3, 2);
        eq(ctl.getState().order.byId.pn_1, 3);
        eq(ctl.getState().order.byId.pn_sum, 4);
        const balls = findByClass(root, 'rdr-ball');
        eq(balls.length, 3, '纸团栏只列有锚点且未软删的笔记');
        const labels = balls.map(function (btn) {
          const spans = (btn._children || []).filter(function (c) { return String(c.className || '').indexOf('rdr-ball-dot') < 0; });
          return spans.length ? spans[spans.length - 1].textContent : '';
        });
        eq(labels, ['#1', '#2', '#3'], '纸团文本应为 #1..#3');
        const anchors = pdf.state.anchors;
        eq(anchors.length, 3, 'setAnchors 应只含有锚点的笔记');
        eq(anchors.map(function (a) { return a.id + ':' + a.badge; }),
          ['pn_2:#1', 'pn_3:#2', 'pn_1:#3'], 'setAnchors 的 badge 应与编号一致');
        must(calls.every(function (m) { return m === 'GET'; }), '只读 GET');
      } finally {
        ctl.destroy();
      }
    });
  });

  await ta('T-115 阅读器竖屏布局 CSS 契约与 reader.html / 路由静态约束', async () => {
    const css = stripCssComments(fs.readFileSync(new URL('../src/reader-window.css', import.meta.url), 'utf8'));
    const rootBody = cssRuleBody(css, '.rdr-root');
    must(!!rootBody, '缺少 .rdr-root');
    must(/display\s*:\s*flex/.test(rootBody), '.rdr-root 需 display:flex');
    must(/flex-direction\s*:\s*column/.test(rootBody), '.rdr-root 需 flex-direction:column');
    must(/overflow\s*:\s*hidden/.test(rootBody), '.rdr-root 需 overflow:hidden');
    const headBody = cssRuleBody(css, '.rdr-head');
    must(!!headBody && /flex\s*:\s*0\s+0\s+auto/.test(headBody), '.rdr-head 需 flex:0 0 auto');
    const bodyBody = cssRuleBody(css, '.rdr-body');
    must(!!bodyBody && /flex\s*:\s*1/.test(bodyBody) && /display\s*:\s*flex/.test(bodyBody), '.rdr-body 需 flex:1 且 display:flex');
    const pdfBody = cssRuleBody(css, '.rdr-pdf');
    must(!!pdfBody && /flex\s*:\s*1/.test(pdfBody) && /min-width\s*:\s*0/.test(pdfBody), '.rdr-pdf 需 flex:1 且 min-width:0');
    const ballsBody = cssRuleBody(css, '.rdr-balls');
    must(!!ballsBody && /width\s*:\s*56px/.test(ballsBody), '.rdr-balls 需 width:56px');
    must(/@media\s*\(\s*max-width\s*:\s*480px\s*\)/.test(css), '缺少 max-width:480px 媒体查询');
    const mediaIdx = css.search(/@media\s*\(\s*max-width\s*:\s*480px\s*\)/);
    const mediaRest = css.slice(mediaIdx);
    const narrowBalls = cssRuleBody(mediaRest, '.rdr-balls');
    must(!!narrowBalls && /width\s*:\s*44px/.test(narrowBalls), '≤480px 时 .rdr-balls 需 width:44px');
    must(/\.rdr-ball\.active/.test(css) && /\.rdr-ball\.area-active/.test(css), '纸团 active/area-active 样式缺失');
    must(/\[hidden\]\s*\{[^}]*display\s*:\s*none/.test(css), '缺少 [hidden]{display:none} 兜底');

    const html = fs.readFileSync(new URL('../reader.html', import.meta.url), 'utf8');
    must(html.indexOf('href="/app/src/tokens.css"') >= 0, 'reader.html 应链 tokens.css');
    must(html.indexOf('href="/app/src/paper-library.css"') >= 0, 'reader.html 应链 paper-library.css');
    must(html.indexOf('href="/app/src/reader-window.css"') >= 0, 'reader.html 应链 reader-window.css');
    must(html.indexOf('src="/app/src/reader-page.js"') >= 0, 'reader.html 应外置加载 reader-page.js');
    must(!/<style\b/i.test(html), 'reader.html 不得有 <style> 块');
    must(!/\sstyle\s*=/i.test(html), 'reader.html 不得有 style="…" 属性');
    must(!/importmap/i.test(html), 'reader.html 不得含 importmap');
    const scripts = html.match(/<script\b[^>]*>[\s\S]*?<\/script>/gi) || [];
    eq(scripts.length, 1, 'reader.html 应恰好一个外置 script');
    must(/<script[^>]*type="module"[^>]*src="\/app\/src\/reader-page\.js"[^>]*><\/script>/.test(scripts[0]),
      '唯一 script 必须是 type=module 外置 src');
    must(!/<script\b[^>]*>[\s\S]*?\S[\s\S]*?<\/script>/i.test(html.replace(scripts[0], '')),
      '不得有内联脚本代码');
    const server = fs.readFileSync(new URL('../server.js', import.meta.url), 'utf8');
    must(/app\.get\(\['\/reader',\s*'\/reader\/'\][\s\S]{0,200}reader\.html/.test(server), 'server.js 路由应 sendFile reader.html');
    const docker = fs.readFileSync(new URL('../../deploy/Dockerfile', import.meta.url), 'utf8');
    must(docker.indexOf('COPY --from=builder /build/reader.html ./reader.html') >= 0,
      'deploy/Dockerfile runtime 阶段应复制 reader.html');
  });

  await ta('T-106 组件：pdf-reader 锚点 badge/hover/onAnchorClick（页级标签、徽标、几何委托）', async () => {
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js');
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      const clicked = [];
      const fakePdfjs = {
        GlobalWorkerOptions: {},
        getDocument() {
          const page = {
            getViewport(o) { const s = o && o.scale ? o.scale : 1; return { width: 400 * s, height: 600 * s }; },
            render() { return { promise: Promise.resolve(), cancel() {} }; },
            streamTextContent: null,
          };
          return {
            promise: Promise.resolve({
              numPages: 3,
              getPage() { return Promise.resolve(page); },
              destroy() {},
            }),
            destroy() {},
          };
        },
      };
      const reader = mod.createPdfReader({
        container: container,
        url: '/api/paper-library/pdfs/sha256:' + 'e'.repeat(64),
        headers: {},
        pdfjsLib: fakePdfjs,
        onAnchorClick: function (item) { clicked.push(item); },
      });
      try {
        const scrollEl = container._children.find(c => c.className === 'plr-pdf-scroll');
        must(!!scrollEl, '缺滚动容器');
        await waitFor(() => {
          const bs = scrollEl._children.filter(c => c.className === 'plr-page-box');
          return bs.length === 3 && bs[0].dataset.rendered === '1';
        }, '3 页壳');
        const boxes = scrollEl._children.filter(c => c.className === 'plr-page-box');
        scrollEl.getBoundingClientRect = function () { return { left: 0, top: 0, right: 400, bottom: 500, width: 400, height: 500 }; };
        boxes[0].getBoundingClientRect = function () { return { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 }; };
        boxes[1].getBoundingClientRect = function () { return { left: 0, top: 620, right: 400, bottom: 1220, width: 400, height: 600 }; };
        boxes[2].getBoundingClientRect = function () { return { left: 0, top: 1240, right: 400, bottom: 1840, width: 400, height: 600 }; };
        const a1 = {
          id: 'pn_1', page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], active: true, hover: true,
          title: 't1', label: '第 1 页', badge: '#1',
        };
        const a2 = {
          id: 'pn_2', page: 2, rects: [], active: false, hover: false,
          title: 't2', label: '第 2 页', badge: '#2',
        };
        reader.setAnchors([a1, a2]);
        const layer1 = boxes[0].querySelector('.plr-anchor-layer');
        const rectEls = layer1._children.filter(c => /plr-anchor-rect/.test(c.className));
        eq(rectEls.length, 1, '页 1 应渲染一个锚点 rect');
        const rectEl = rectEls[0];
        must(/plr-anchor-hover/.test(rectEl.className), 'hover:true 应加 plr-anchor-hover');
        must(/active/.test(rectEl.className), 'active:true 应加 active');
        must(rectEl.classList.contains('plr-anchor-hover'), 'classList 同步 hover');
        must(!('pointerEvents' in rectEl.style) && !/pointer-events/.test(rectEl.style.cssText || ''), 'rect 不应内联 pointer-events');
        const badgesInBox = boxes[0]._children.filter(c => /plr-anchor-badge/.test(c.className));
        eq(badgesInBox.length, 1, '页 1 应有 1 个编号标签');
        const badge = badgesInBox[0];
        eq(badge.tagName, 'SPAN', '编号标签应为 span');
        eq(badge.textContent, '#1');
        must(/plr-anchor-badge/.test(badge.className), 'badge class');
        must(layer1._children.indexOf(badge) < 0, 'badge 不得在 .plr-anchor-layer 内');
        must(Math.abs(parseFloat(badge.style.left) - 50) < 0.5, 'badge left=第一个 rect 右上角 x');
        must(Math.abs(parseFloat(badge.style.top) - 10) < 0.5, 'badge top=第一个 rect 上沿 y');
        eq(badge.__lxpNoteId, 'pn_1');
        const layer2 = boxes[1].querySelector('.plr-anchor-layer');
        const tagEl = layer2._children.find(c => /plr-anchor-page/.test(c.className));
        must(!!tagEl, '页级锚点应渲染 .plr-anchor-page');
        must(/plr-anchor-clickable/.test(tagEl.className), 'onAnchorClick 存在时页级标签应可点击');
        eq(tagEl.textContent, '#2 · 第 2 页', '页级标签含编号与 label');

        /* 徽标与页级标签点击 */
        let stopped = 0;
        const ev = { stopPropagation: function () { stopped++; }, preventDefault: function () {} };
        const badgeClick = badge._listeners.get('click');
        must(Array.isArray(badgeClick) && badgeClick.length === 1, 'badge 应绑 click');
        badgeClick[0](ev);
        eq(clicked.length, 1);
        eq(clicked[0].id, 'pn_1');
        must(stopped >= 1, 'badge 点击应 stopPropagation');
        const tagClick = tagEl._listeners.get('click');
        must(Array.isArray(tagClick) && tagClick.length === 1, '页级标签应绑 click');
        tagClick[0](ev);
        eq(clicked.length, 2);
        eq(clicked[1].id, 'pn_2');

        /* scrollEl 几何委托：命中 rect → 回调一次；位移 >4px 或非折叠选区不触发 */
        const pd = scrollEl._listeners.get('pointerdown') || [];
        const ck = scrollEl._listeners.get('click') || [];
        must(pd.length === 1 && ck.length === 1, 'scrollEl 应注册 pointerdown/click 委托');
        const eHit = { clientX: 120, clientY: 90, stopPropagation: function () {}, preventDefault: function () {} };
        pd[0](eHit);
        ck[0]({ clientX: 120, clientY: 90, stopPropagation: function () {} });
        eq(clicked.length, 3, '几何命中应回调一次');
        eq(clicked[2].id, 'pn_1');
        /* 拖动 >4px */
        pd[0]({ clientX: 120, clientY: 90, stopPropagation: function () {} });
        ck[0]({ clientX: 130, clientY: 90, stopPropagation: function () {} });
        eq(clicked.length, 3, '位移 >4px 不应触发点击');
        /* 非折叠选区 */
        b.win.getSelection = function () { return { isCollapsed: false, rangeCount: 1, toString: function () { return 'sel'; } }; };
        pd[0]({ clientX: 120, clientY: 90, stopPropagation: function () {} });
        ck[0]({ clientX: 120, clientY: 90, stopPropagation: function () {} });
        eq(clicked.length, 3, '存在选区时不应触发');
        b.win.getSelection = function () { return null; };

        /* 重绘：hover 取消、旧 badge 移除且不重复 */
        reader.setAnchors([Object.assign({}, a1, { hover: false }), a2]);
        const layer1b = boxes[0].querySelector('.plr-anchor-layer');
        const rectB = layer1b._children.find(c => /plr-anchor-rect/.test(c.className));
        must(!/plr-anchor-hover/.test(rectB.className), 'hover:false 应移除 hover 类');
        const badgesB = boxes[0]._children.filter(c => /plr-anchor-badge/.test(c.className));
        eq(badgesB.length, 1, '重绘后仍只应有一个 badge');

        /* 未传 onAnchorClick：不生成 clickable、不注册 scrollEl 委托，旧行为不变 */
        const container2 = b.doc.createElement('div');
        container2.clientWidth = 424;
        const reader2 = mod.createPdfReader({
          container: container2,
          url: '/api/paper-library/pdfs/sha256:' + 'd'.repeat(64),
          headers: {},
          pdfjsLib: fakePdfjs,
        });
        try {
          const scroll2 = container2._children.find(c => c.className === 'plr-pdf-scroll');
          await waitFor(() => {
            const bs = scroll2._children.filter(c => c.className === 'plr-page-box');
            return bs.length === 3 && bs[0].dataset.rendered === '1';
          }, 'reader2 3 页壳');
          const boxes2 = scroll2._children.filter(c => c.className === 'plr-page-box');
          reader2.setAnchors([a1, a2]);
          const tag2 = boxes2[1].querySelector('.plr-anchor-layer')._children.find(c => /plr-anchor-page/.test(c.className));
          must(!/plr-anchor-clickable/.test(tag2.className), '未传 onAnchorClick 不应加 clickable');
          must(!(scroll2._listeners.get('click') || []).length, '未传 onAnchorClick 不应注册委托');
        } finally {
          reader2.destroy();
        }
      } finally {
        reader.destroy();
      }
    });
  });

  await ta('T-106 组件：goToAnchor 滚动+闪烁（无 id 临时覆盖 rect、pending rects、降级/销毁返回 false）', async () => {
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js');
      const fakeDoc3 = {
        numPages: 3,
        getPage() {
          return Promise.resolve({
            getViewport(o) { const s = o && o.scale ? o.scale : 1; return { width: 400 * s, height: 600 * s }; },
            render() { return { promise: Promise.resolve(), cancel() {} }; },
            streamTextContent: null,
          });
        },
        destroy() {},
      };
      const fakePdfjs = {
        GlobalWorkerOptions: {},
        getDocument() { return { promise: Promise.resolve(fakeDoc3), destroy() {} }; },
      };
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      const reader = mod.createPdfReader({
        container: container,
        url: '/api/paper-library/pdfs/sha256:' + 'c'.repeat(64),
        headers: {},
        pdfjsLib: fakePdfjs,
        onAnchorClick: function () {},
      });
      try {
        const scrollEl = container._children.find(c => c.className === 'plr-pdf-scroll');
        await waitFor(() => {
          const bs = scrollEl._children.filter(c => c.className === 'plr-page-box');
          return bs.length === 3 && bs[0].dataset.rendered === '1';
        }, '3 页壳');
        const boxes = scrollEl._children.filter(c => c.className === 'plr-page-box');
        scrollEl.getBoundingClientRect = function () { return { left: 0, top: 0, right: 400, bottom: 500, width: 400, height: 500 }; };
        scrollEl.scrollTop = 0;
        boxes[0].getBoundingClientRect = function () { return { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 }; };
        boxes[1].getBoundingClientRect = function () { return { left: 0, top: 620, right: 400, bottom: 1220, width: 400, height: 600 }; };
        boxes[2].getBoundingClientRect = function () { return { left: 0, top: 1240, right: 400, bottom: 1840, width: 400, height: 600 }; };
        must(reader.getPageCount() === 3, '页数应为 3');

        /* 抓取 1.2s 闪烁定时器，避免真实等待 */
        let flashTimerFn = null;
        const realST = globalThis.setTimeout, realCT = globalThis.clearTimeout;
        function captureFlashTimer(fn) {
          flashTimerFn = null;
          globalThis.setTimeout = function (cb, ms) {
            if (ms === 1200) { flashTimerFn = cb; return 9001; }
            return realST(cb, ms);
          };
          globalThis.clearTimeout = function (id) {
            if (id === 9001) { flashTimerFn = null; return; }
            return realCT(id);
          };
          try { return fn(); } finally {
            globalThis.setTimeout = realST;
            globalThis.clearTimeout = realCT;
          }
        }
        /* a) 无 id + rects：滚动到 rect 中部，页内出现临时 .plr-anchor-rect.plr-anchor-flash */
        const ok = captureFlashTimer(function () {
          return reader.goToAnchor({ page: 2, rects: [[0.1, 0.5, 0.9, 0.53]] });
        });
        eq(ok, true, 'goToAnchor 应返回 true');
        eq(reader.getCurrentPage(), 2, '应翻到第 2 页');
        must(Math.abs(Number(scrollEl.scrollTop) - 679) < 0.01, 'scrollTop 应到 rect 中部（期望 679，实得 ' + scrollEl.scrollTop + '）');
        const layer2 = boxes[1].querySelector('.plr-anchor-layer');
        let tempEls = layer2._children.filter(c => /plr-anchor-flash/.test(c.className));
        must(tempEls.length >= 1, '无 id 时应有临时闪烁覆盖元素');
        must(/plr-anchor-rect/.test(tempEls[0].className), '临时覆盖元素应为 .plr-anchor-rect');
        must(Math.abs(parseFloat(tempEls[0].style.top) - 50) < 0.5, '临时 rect 应按 rects 定位');
        await drain(4);
        tempEls = layer2._children.filter(c => /plr-anchor-flash/.test(c.className));
        must(tempEls.length >= 1, '页面渲染完成后闪烁仍应保留');
        must(typeof flashTimerFn === 'function', '应排 1200ms 闪烁定时器');
        if (flashTimerFn) flashTimerFn();
        tempEls = layer2._children.filter(c => /plr-anchor-flash/.test(c.className));
        eq(tempEls.length, 0, '1.2s 后临时闪烁应移除');

        /* b) 带 id：给已有锚点元素加 plr-anchor-flash */
        reader.setAnchors([{ id: 'pn_1', page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], active: false, title: 't', label: '第 1 页' }]);
        const rect1 = boxes[0].querySelector('.plr-anchor-layer')._children.find(c => /plr-anchor-rect/.test(c.className));
        const ok2 = captureFlashTimer(function () {
          return reader.goToAnchor({ id: 'pn_1', page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] });
        });
        eq(ok2, true);
        must(rect1.classList.contains('plr-anchor-flash') && /plr-anchor-flash/.test(rect1.className),
          '带 id 的 goToAnchor 应给锚点元素加闪烁类');
        if (flashTimerFn) flashTimerFn();
        must(!rect1.classList.contains('plr-anchor-flash'), '闪烁结束后应移除类');
        /* 非法入参不抛返回 false */
        eq(reader.goToAnchor(null), false);
        eq(reader.goToAnchor({ page: 0 }), false);
        eq(reader.goToAnchor({ page: 99 }), false);
        eq(reader.goToAnchor({ page: 'x' }), false);
        /* 销毁：移除 scrollEl 委托、清 pending、再调返回 false */
        const clickBefore = (scrollEl._listeners.get('click') || []).length;
        reader.destroy();
        eq(clickBefore, 1);
        eq((scrollEl._listeners.get('click') || []).length, 0, 'destroy 应移除 click 委托');
        eq((scrollEl._listeners.get('pointerdown') || []).length, 0, 'destroy 应移除 pointerdown 委托');
        eq(reader.goToAnchor({ page: 1 }), false, '销毁后 goToAnchor 返回 false');
      } finally {
        reader.destroy();
      }

      /* c) 页面壳尚未建好时 goToAnchor：先返回 true，建页后按完整 rects 定位并闪烁 */
      const docDefer = deferred();
      let pendingReader = null;
      const container3 = b.doc.createElement('div');
      container3.clientWidth = 424;
      const pendingPdfjs = {
        GlobalWorkerOptions: {},
        getDocument() { return { promise: docDefer.promise, destroy() {} }; },
      };
      try {
        pendingReader = mod.createPdfReader({
          container: container3,
          url: '/api/paper-library/pdfs/sha256:' + 'b'.repeat(64),
          headers: {},
          pdfjsLib: pendingPdfjs,
        });
        await tick();
        const okPending = pendingReader.goToAnchor({ page: 3, rects: [[0.1, 0.5, 0.9, 0.53]] });
        eq(okPending, true, '页面尚未建立时 goToAnchor 返回 true');
        docDefer.resolve({
          numPages: 3,
          getPage() {
            return Promise.resolve({
              getViewport(o) { const s = o && o.scale ? o.scale : 1; return { width: 400 * s, height: 600 * s }; },
              render() { return { promise: Promise.resolve(), cancel() {} }; },
              streamTextContent: null,
            });
          },
          destroy() {},
        });
        const scroll3 = container3._children.find(c => c.className === 'plr-pdf-scroll');
        await waitFor(() => {
          const bs = scroll3._children.filter(c => c.className === 'plr-page-box');
          return bs.length === 3;
        }, 'pending 3 页壳');
        const boxes3 = scroll3._children.filter(c => c.className === 'plr-page-box');
        eq(pendingReader.getCurrentPage(), 3, 'pending 目标应落到第 3 页');
        const layer3 = boxes3[2].querySelector('.plr-anchor-layer');
        const temps3 = layer3._children.filter(c => /plr-anchor-flash/.test(c.className));
        must(temps3.length >= 1, '建页后应补上闪烁临时元素');
        must(Math.abs(parseFloat(temps3[0].style.top) - 50) < 0.5, 'pending 需保留完整 rects（top=50%）');
        must(Math.abs(parseFloat(temps3[0].style.left) - 10) < 0.5, 'pending 需保留完整 rects（left=10%）');
      } finally {
        if (pendingReader) pendingReader.destroy();
      }

      /* d) unavailable / fallback 路径：不抛；unavailable 返回 false，fallback 翻页返回 true */
      const unContainer = b.doc.createElement('div');
      unContainer.clientWidth = 424;
      const unPdfjs = {
        GlobalWorkerOptions: {},
        getDocument() {
          const e = new Error('Missing PDF');
          e.name = 'MissingPDFException';
          return { promise: Promise.reject(e), destroy() {} };
        },
      };
      const unReader = mod.createPdfReader({
        container: unContainer, url: '/api/paper-library/pdfs/sha256:' + 'f'.repeat(64),
        headers: {}, pdfjsLib: unPdfjs,
      });
      try {
        await waitFor(() => unReader.isUnavailable(), 'unavailable');
        eq(unReader.goToAnchor({ page: 1 }), false, 'unavailable 时 goToAnchor 返回 false');
      } finally {
        unReader.destroy();
      }
      const fbContainer = b.doc.createElement('div');
      fbContainer.clientWidth = 424;
      const fbPdfjs = {
        GlobalWorkerOptions: {},
        getDocument() { return { promise: Promise.reject(new Error('boom')), destroy() {} }; },
      };
      const fbReader = mod.createPdfReader({
        container: fbContainer, url: '/api/paper-library/pdfs/sha256:' + '9'.repeat(64),
        headers: {}, pdfjsLib: fbPdfjs,
      });
      try {
        await waitFor(() => fbReader.isFallback(), 'fallback');
        let okFb = false;
        try { okFb = fbReader.goToAnchor({ page: 2 }); } catch (e) { throw new Error('fallback goToAnchor 不应抛：' + e.message); }
        eq(okFb, true, 'fallback 时 goToAnchor 翻页返回 true');
      } finally {
        fbReader.destroy();
      }
    });
  });

  await ta('T-106 组件：锚点 CSS 规则（badge/clickable/hover）存在且不给 .plr-anchor-rect 加 pointer-events', async () => {
    const css = stripCssComments(fs.readFileSync(new URL('../src/paper-library.css', import.meta.url), 'utf8'));
    const badge = cssRuleBody(css, '.plr-anchor-badge');
    must(!!badge, 'paper-library.css 缺少 .plr-anchor-badge');
    eq(cssProp(badge, 'position'), 'absolute');
    eq(cssProp(badge, 'pointer-events'), 'auto');
    eq(cssProp(badge, 'z-index'), '4');
    const clickable = cssRuleBody(css, '.plr-anchor-page.plr-anchor-clickable');
    must(!!clickable, '缺少 .plr-anchor-page.plr-anchor-clickable');
    eq(cssProp(clickable, 'pointer-events'), 'auto');
    const hover = cssRuleBody(css, '.plr-anchor-rect.plr-anchor-hover,.plr-anchor-page.plr-anchor-hover');
    must(!!hover, '缺少 hover 规则');
    must(/box-shadow/.test(hover), 'hover 规则需加粗描边');
    const rectBase = cssRuleBody(css, '.plr-anchor-rect');
    must(!!rectBase && !/pointer-events\s*:\s*auto/.test(rectBase), '.plr-anchor-rect 基规则不得设 pointer-events:auto');
    const layerBase = cssRuleBody(css, '.plr-anchor-layer');
    must(!!layerBase && /pointer-events\s*:\s*none/.test(layerBase), '.plr-anchor-layer 仍应 pointer-events:none');
  });

  await ta('T-117 阅读器鉴权头、XSS 转义与参数校验（DOM 桩）', async () => {
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      b.storage.setItem('lxp_token', 'tok123');
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const calls = [];
      const paper = makeReadyPaper('p_x', '<script>window.__x=1</script>X');
      const note = makeAnchoredNote('p_x', 'pn_1', 'body', {
        page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: '<img src=x onerror="window.__x=1">',
      });
      const fetchImpl = function (url, init) {
        calls.push({
          url: String(url), method: init && init.method, headers: init && init.headers,
          credentials: init && init.credentials, cache: init && init.cache,
        });
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [note] }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const ch = makeFakeChannel();
      const pdf = makeFakePdfFactory();
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_x', win: b.win, doc: b.doc, fetchImpl: fetchImpl,
        channel: ch, pdfFactory: pdf, toastFn: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain();
        eq(ctl.getState().pageState, 'reading');
        eq(calls.length, 2, '应只发论文 + 笔记两次 GET');
        calls.forEach(function (c) {
          eq(c.method, 'GET');
          eq(c.headers && c.headers.Authorization, 'Bearer tok123', '所有请求应带 Bearer');
          eq(c.credentials, 'same-origin');
          eq(c.cache, 'no-store');
          must(/^\/api\/paper-library\/papers\/p_x(\/notes)?$/.test(c.url), '不应请求布局/关系/写接口：' + c.url);
        });
        must(pdf.state.opts.length === 1 && pdf.state.opts[0].headers.Authorization === 'Bearer tok123',
          'PDF 流 headers 也应带 Bearer');
        const els = walkEls(root, []);
        must(!els.some(function (e) { return e.tagName === 'SCRIPT' || e.tagName === 'IMG'; }),
          'DOM 不得出现 SCRIPT/IMG 注入节点');
        const allText = textOf(root);
        must(allText.indexOf('<script>window.__x=1</script>X') >= 0, '标题应按纯文本出现在 DOM');
        must(allText.indexOf('<img src=x onerror="window.__x=1">') >= 0, 'quote 应按纯文本出现');
        must(pdf.state.anchors.some(function (a) {
          return a.id === 'pn_1' && String(a.title || '').indexOf('<img src=x onerror="window.__x=1">') >= 0;
        }), 'setAnchors 锚点标题应含纯文本 quote');
      } finally {
        ctl.destroy();
      }

      /* 未配置 token：不带假 Authorization */
      b.storage.removeItem('lxp_token');
      const calls2 = [];
      const root2 = b.doc.createElement('div');
      const ch2 = makeFakeChannel();
      const pdf2 = makeFakePdfFactory();
      const fetch2 = function (url, init) {
        calls2.push({ url: String(url), method: init && init.method, headers: init && init.headers });
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [] }));
        return Promise.resolve(mkRes({ paper: makeReadyPaper('p_y', 'No Token') }));
      };
      const ctl2 = readerPage.createReaderPageController({
        root: root2, search: '?paper=p_y', win: b.win, doc: b.doc, fetchImpl: fetch2,
        channel: ch2, pdfFactory: pdf2, toastFn: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl2.start();
        await drain();
        eq(calls2.length, 2);
        calls2.forEach(function (c) {
          must(!c.headers || !Object.prototype.hasOwnProperty.call(c.headers, 'Authorization'),
            '未配置 token 不应加 Authorization 头');
        });
        must(!pdf2.state.opts[0].headers || !Object.prototype.hasOwnProperty.call(pdf2.state.opts[0].headers, 'Authorization'),
          '未配置 token 时 PDF headers 也不应加 Authorization');
      } finally {
        ctl2.destroy();
      }

      /* 非法/空 paper 参数：不发任何请求、不建通道、显示参数非法与返回链接 */
      const badSearches = [
        '?paper=' + encodeURIComponent('p_x"><script>'),
        '?paper=',
        '',
        '?paper=' + encodeURIComponent('x_1'),
      ];
      for (const search of badSearches) {
        const calls3 = [];
        const root3 = b.doc.createElement('div');
        const ch3 = makeFakeChannel();
        const pdf3 = makeFakePdfFactory();
        const ctl3 = readerPage.createReaderPageController({
          root: root3, search: search, win: b.win, doc: b.doc,
          fetchImpl: function (url, init) { calls3.push({ url: url, method: init && init.method }); return Promise.resolve(mkRes({})); },
          channel: ch3, pdfFactory: pdf3, toastFn: function () {},
          now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        });
        try {
          await ctl3.start();
          await drain();
          eq(ctl3.getState().pageState, 'unavailable', '参数非法 search=' + search);
          must(textOf(root3).indexOf('参数非法') >= 0, '应显示参数非法');
          eq(calls3.length, 0, '参数非法不得发任何请求');
          eq(ch3.started, false, '参数非法不得启动通道');
          eq(ch3.sent.length, 0, '参数非法不得发消息');
          eq(pdf3.state.opts.length, 0, '参数非法不得创建 pdfReader');
          const links = findByTag(root3, 'A');
          must(links.some(function (a) {
            const href = a.href || (a.getAttribute && a.getAttribute('href'));
            return href === '/app/' && String(a.textContent || '').indexOf('返回 LXP') >= 0;
          }), '应有返回 LXP 链接 /app/');
        } finally {
          ctl3.destroy();
        }
      }
    });
  });

  await ta('T-100 阅读器只读（切片 6 收窄，DOM 桩）：真源接口仅 GET、非 GET 仅限 /api/paper-library/context/，11 类消息 / 选区 / 笔记重拉 / 断连重连', async () => {
    const src = fs.readFileSync(new URL('../src/reader-page.js', import.meta.url), 'utf8');
    must(!/from\s+['"]\.\/paper-library\.js['"]/.test(src), 'reader-page.js 不得 import paper-library.js');
    must(!/method\s*:\s*['"](POST|PATCH|PUT|DELETE)['"]/i.test(src), 'reader-page.js 不得出现写请求方法');
    must(!/\/layout\b|\/links\b|paper-library\/.*layout|paper-library\/.*links/.test(src),
      'reader-page.js 不得访问布局/关系接口');
    must(!/setItem\s*\(/.test(src), 'reader-page.js 不得写 localStorage/sessionStorage');
    must(!/\bPOST\b|\bPATCH\b|\bPUT\b|\bDELETE\b/.test(src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')),
      'reader-page.js 源码不出现写方法');
    /* 切片 6（K-65 修订）：非 GET 写请求统一收口在 reader-ai-context.js，且只能指向 context 内存槽 */
    const ctxSrc = fs.readFileSync(new URL('../src/reader-ai-context.js', import.meta.url), 'utf8');
    must(ctxSrc.includes('/context/selection') && ctxSrc.includes('/context/page') &&
      ctxSrc.includes('/context/questions'), 'reader-ai-context.js 应含选区/页码/提问三个 context 端点');
    must((ctxSrc.match(/method\s*:\s*['"]POST['"]/g) || []).length === 1,
      'reader-ai-context.js 的写方法字面量应只出现一次（统一 postJson）');
    must(!/method\s*:\s*['"](GET|PATCH|PUT|DELETE)['"]/.test(ctxSrc),
      'reader-ai-context.js 只应使用 POST，不出现其他 method 字面量');
    must(!/\/papers\b|\/notes\b|\/layout\b|\/links\b|\/pdfs\b/.test(ctxSrc),
      'reader-ai-context.js 不得包含论文/笔记/布局/关系/PDF 路径');

    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(1000);
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const paper = makeReadyPaper('p_ro', 'Read Only Paper');
      const n1 = makeAnchoredNote('p_ro', 'pn_1', 'b1', { page: 2, rects: [[0.1, 0.4, 0.5, 0.5]], quote: 'q1' });
      const n2 = makeAnchoredNote('p_ro', 'pn_2', 'b2', { page: 2, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q2' });
      const n3 = makeAnchoredNote('p_ro', 'pn_3', 'b3', { page: 3, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q3' });
      let notesList = [n1, n2];
      const calls = [];
      const fetchImpl = function (url, init) {
        calls.push({ url: String(url), method: init && init.method, headers: init && init.headers });
        if (/\/papers\/p_ro\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: notesList.slice() }));
        if (/\/papers\/p_ro$/.test(String(url))) return Promise.resolve(mkRes({ paper: paper }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const ch = makeFakeChannel();
      const pdf = makeFakePdfFactory({ visible: function () { return ['pn_1', 'bad-id', 'pn_2']; } });
      const toasts = [];
      const opens = [];
      b.win.open = function () { opens.push(Array.prototype.slice.call(arguments)); return {}; };
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_ro', win: b.win, doc: b.doc, fetchImpl: fetchImpl,
        channel: ch, pdfFactory: pdf, toastFn: function (m, k) { toasts.push({ m: m, k: k }); },
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      let seq = 0;
      function msg(type, payload, extra) {
        return Object.assign({
          v: 1, from: 'inst_canvas0001', to: 'inst_reader0001', paperId: 'p_ro',
          type: type, seq: ++seq, payload: payload,
        }, extra || {});
      }
      function sentTypes() { return ch.sent.map(function (a) { return a[0]; }); }
      function lastSent(type) {
        for (let i = ch.sent.length - 1; i >= 0; i--) if (ch.sent[i][0] === type) return ch.sent[i];
        return null;
      }
      try {
        await ctl.start();
        await drain();
        eq(ctl.getState().pageState, 'reading');
        eq(calls.length, 2);
        calls.forEach(function (c) { eq(c.method, 'GET'); });
        must(pdf.state.opts.length === 1, 'pdfFactory 应被调用一次');
        const pdfOpts = pdf.state.opts[0];
        must(typeof pdfOpts.onSelection === 'function' && typeof pdfOpts.onAnchorClick === 'function' &&
          typeof pdfOpts.onPageChange === 'function' && typeof pdfOpts.onViewChange === 'function',
          'pdf opts 回调应齐全');
        eq(pdfOpts.url, '/api/paper-library/pdfs/' + encodeURIComponent(paper.pdf.id));
        eq(ch.sent[0][0], 'reader-hello', '启动后应先发 reader-hello');
        eq(ch.sent[0].length, 4, 'send 固定 4 参');
        eq(ch.sent[0][2], null);
        eq(ch.sent[0][3], { page: 1 });

        /* 选区（idle）：浮条 → 先 selection-ready 再 open-canvas，进入 opening */
        pdfOpts.onSelection({ page: 2, pageLabel: '2', rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'selected text' });
        must(ctl.getState().pendingSelection === true, '选区待发');
        const selBar = findByClass(root, 'rdr-sel-bar')[0];
        must(!!selBar && selBar.hidden === false, '选区浮条应显示');
        const beforeSel = ch.sent.length;
        selBar.onclick();
        const afterSel = ch.sent.slice(beforeSel);
        eq(afterSel.length, 2, 'idle 点浮条应发 selection-ready + open-canvas');
        eq(afterSel[0][0], 'selection-ready');
        eq(afterSel[0][1], 'p_ro');
        eq(afterSel[0][2], null);
        eq(afterSel[0][3], { anchor: { page: 2, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'selected text' } });
        eq(afterSel[1][0], 'open-canvas');
        eq(afterSel[1][2], null);
        eq(afterSel[1][3], { readerInstanceId: 'inst_reader0001', focusNoteId: null });
        must(pdf.state.clearSelection === 1, '点浮条应清选区');
        eq(ctl.getState().canvasLink, 'opening');
        must(selBar.hidden === true, '点浮条后应隐藏浮条');
        must(clock.delays().indexOf(1000) >= 0, 'opening 应排 1s 重试');

        /* canvas-open 定向 → linked，停重试 */
        ch.emit(msg('canvas-open', { canvasInstanceId: 'inst_canvas0001', visible: true }));
        eq(ctl.getState().canvasLink, 'linked');
        eq(ctl.getState().boundCanvasId, 'inst_canvas0001');
        eq(ctl.getState().buttonText, '笔记（已打开）');
        must(clock.delays().indexOf(1000) < 0, 'linked 后应清重试定时器');

        /* 其余消息类型：open-canvas / reader-hello / view-state / selection-ready 忽略；未知类型忽略 */
        const sentBeforeIgnored = ch.sent.length;
        ch.emit(msg('open-canvas', { readerInstanceId: 'inst_other0001', focusNoteId: null }, { from: 'inst_other0001', to: null }));
        ch.emit(msg('reader-hello', { page: 2 }, { from: 'inst_reader0002', to: null }));
        ch.emit(msg('view-state', { page: 9, visibleNoteIds: [] }, { to: null }));
        ch.emit(msg('selection-ready', { anchor: { page: 1, quote: 'x', rects: [] } }, { to: null }));
        ch.emit(msg('unknown-type', {}, { to: null }));
        eq(ch.sent.length, sentBeforeIgnored, '忽略类消息不应引发外发');
        eq(ctl.getState().currentPage, 1, 'view-state 不应改阅读器当前页');

        /* ping / bye(reader) / goto-anchor / hover-anchor */
        ch.emit(msg('ping', { role: 'canvas' }, { to: null }));
        ch.emit(msg('bye', { role: 'reader' }, { from: 'inst_reader0002', to: null }));
        ch.emit(msg('goto-anchor', { noteId: 'pn_1', page: 2, rects: [[0.1, 0.4, 0.5, 0.5]], quote: 'q1' }));
        eq(pdf.state.goToAnchor.length, 1, 'goto-anchor 应调 goToAnchor');
        eq(pdf.state.goToAnchor[0].id, 'pn_1');
        eq(pdf.state.goToAnchor[0].page, 2);
        ch.emit(msg('hover-anchor', { noteId: 'pn_1', on: true }));
        eq(ctl.getState().hoverNoteId, 'pn_1');
        let anchorPn1 = pdf.state.anchors.find(function (a) { return a.id === 'pn_1'; });
        must(anchorPn1 && anchorPn1.hover === true, 'hover-anchor 应让对应锚点 hover:true');
        ch.emit(msg('hover-anchor', { noteId: 'pn_1', on: false }));
        eq(ctl.getState().hoverNoteId, null);
        anchorPn1 = pdf.state.anchors.find(function (a) { return a.id === 'pn_1'; });
        must(anchorPn1 && anchorPn1.hover === false);

        /* notes-changed：只重拉 GET /notes，回显新编号，绝不外发 notes-changed */
        notesList = [n1, n2, n3];
        const callsBeforeReload = calls.length;
        ch.emit(msg('notes-changed', { noteId: 'pn_3' }, { to: null }));
        await drain();
        eq(calls.length, callsBeforeReload + 1, 'notes-changed 应触发一次 GET /notes');
        must(/\/papers\/p_ro\/notes$/.test(calls[calls.length - 1].url));
        eq(calls[calls.length - 1].method, 'GET');
        eq(ctl.getState().order.ids, ['pn_2', 'pn_1', 'pn_3']);
        must(pdf.state.anchors.some(function (a) { return a.id === 'pn_3' && a.badge === '#3'; }),
          '重拉后新笔记应带 badge #3');
        must(sentTypes().indexOf('notes-changed') < 0, '阅读器绝不出站 notes-changed');

        /* 翻页/视图变化：view-state 100ms 尾沿节流合并 */
        const vCountBefore = sentTypes().filter(function (t) { return t === 'view-state'; }).length;
        pdfOpts.onPageChange(2);
        eq(ctl.getState().currentPage, 2);
        pdfOpts.onViewChange();
        pdfOpts.onViewChange();
        clock.advance(50);
        eq(sentTypes().filter(function (t) { return t === 'view-state'; }).length, vCountBefore, '50ms 内不应发');
        clock.advance(50);
        const vs = ch.sent.filter(function (a) { return a[0] === 'view-state'; });
        eq(vs.length, vCountBefore + 1, '100ms 后应合并为一条 view-state');
        eq(vs[vs.length - 1].length, 4, 'view-state send 4 参');
        eq(vs[vs.length - 1][1], 'p_ro');
        eq(vs[vs.length - 1][2], 'inst_canvas0001', 'view-state 应定向 boundCanvasId');
        eq(vs[vs.length - 1][3], { page: 2, visibleNoteIds: ['pn_1', 'pn_2'] }, '可见 id 应过滤非法 id');
        const balls = findByClass(root, 'rdr-ball');
        const ballPn1 = balls.find(function (btn) { return btn.dataset && btn.dataset.note === 'pn_1'; });
        const ballPn3 = balls.find(function (btn) { return btn.dataset && btn.dataset.note === 'pn_3'; });
        must(ballPn1 && (ballPn1.classList.contains('active') || /(^| )active( |$)/.test(ballPn1.className)), '第 2 页纸团应 active');
        must(ballPn1 && ballPn1.classList.contains('area-active'), '可见纸团应 area-active');
        must(ballPn3 && !ballPn3.classList.contains('active'), '非当前页纸团不应 active');

        /* 已 linked 点浮条：只发 selection-ready，不再触发 open-canvas */
        const sentBeforeLinkedSel = ch.sent.length;
        pdfOpts.onSelection({ page: 2, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'second' });
        const selBar2 = findByClass(root, 'rdr-sel-bar')[0];
        selBar2.onclick();
        const linkedSel = ch.sent.slice(sentBeforeLinkedSel);
        eq(linkedSel.length, 1, 'linked 状态点浮条只发 selection-ready');
        eq(linkedSel[0][0], 'selection-ready');
        /* onSelectionReject：清选区 + toast */
        pdfOpts.onSelection({ page: 2, rects: [], quote: 'x' });
        pdfOpts.onSelectionReject({ code: 'cross_page', message: '选区跨页：请在同一页内选择文字' });
        eq(ctl.getState().pendingSelection, false);
        must(toasts.some(function (t) { return t.m.indexOf('跨页') >= 0; }), '跨页选区应提示');

        /* 点纸团：本地 goToAnchor + open-canvas(focusNoteId)（linked） */
        const ballPn3Click = findByClass(root, 'rdr-ball').find(function (btn) { return btn.dataset && btn.dataset.note === 'pn_3'; });
        const goBefore = pdf.state.goToAnchor.length;
        const sentBeforeBall = ch.sent.length;
        ballPn3Click.onclick();
        eq(pdf.state.goToAnchor.length, goBefore + 1, '点纸团本地调 goToAnchor');
        eq(pdf.state.goToAnchor[goBefore].id, 'pn_3');
        eq(ch.sent.length, sentBeforeBall + 1);
        eq(ch.sent[sentBeforeBall][0], 'open-canvas');
        eq(ch.sent[sentBeforeBall][3], { readerInstanceId: 'inst_reader0001', focusNoteId: 'pn_3' });

        /* onAnchorClick → open-canvas(focusNoteId) 或 opening */
        pdfOpts.onAnchorClick({ id: 'pn_1' });
        const lastOC = lastSent('open-canvas');
        eq(lastOC[3].focusNoteId, 'pn_1');

        /* canvas-closed → idle */
        ch.emit(msg('canvas-closed', { reason: 'user-close' }));
        eq(ctl.getState().canvasLink, 'idle');
        eq(ctl.getState().boundCanvasId, null);
        eq(ctl.getState().buttonText, '＋笔记');
        must(clock.delays().indexOf(15000) < 0, 'canvas-closed 应清对端超时定时器');

        /* 点「笔记」：idle → opening；连点幂等重发且不重置计时；1s 后只调一次 win.open */
        ctl.onNoteButton();
        eq(ctl.getState().canvasLink, 'opening');
        const openBefore = lastSent('open-canvas');
        eq(openBefore[3], { readerInstanceId: 'inst_reader0001', focusNoteId: null });
        const oneSecTimers = clock.delays().filter(function (d) { return d === 1000; }).length;
        ctl.onNoteButton();
        eq(ch.sent.filter(function (a) { return a[0] === 'open-canvas'; }).length > 0, true);
        eq(clock.delays().filter(function (d) { return d === 1000; }).length, oneSecTimers, 'opening 再点不重置计时');
        clock.advance(1000);
        eq(opens.length, 1, '第一次 1s 无应答应调 win.open 一次');
        eq(opens[0], ['/app/', 'lxp-main']);
        must(lastSent('open-canvas')[3].focusNoteId === null, 'opening 重发沿用 focusNoteId');
        /* canvas-open 停止重试 */
        ch.emit(msg('canvas-open', { canvasInstanceId: 'inst_canvas0001', visible: true }));
        eq(ctl.getState().canvasLink, 'linked');
        must(clock.delays().indexOf(1000) < 0, 'linked 后重试定时器应清');
        /* 已 linked 再点「笔记」：发 open-canvas(focus null) 幂等聚焦，不排重试 */
        ctl.onNoteButton();
        eq(lastSent('open-canvas')[3], { readerInstanceId: 'inst_reader0001', focusNoteId: null });
        must(clock.delays().indexOf(1000) < 0, 'linked 点笔记不排重试');

        /* bye(role=canvas) → peerLost（按钮可重点）→ canvas-open 重连 */
        ch.emit(msg('bye', { role: 'canvas' }, { to: null }));
        eq(ctl.getState().canvasLink, 'peerLost');
        must(ctl.getState().buttonText.indexOf('断开') >= 0, 'peerLost 按钮应提示断开');
        ch.emit(msg('canvas-open', { canvasInstanceId: 'inst_canvas0001', visible: true }));
        eq(ctl.getState().canvasLink, 'linked');
        /* 心跳超时 15s → peerLost */
        clock.advance(14900);
        eq(ctl.getState().canvasLink, 'linked', '15s 内仍应 linked');
        clock.advance(200);
        eq(ctl.getState().canvasLink, 'peerLost', '超过 15s 无对端消息应 peerLost');
        ch.emit(msg('ping', { role: 'canvas' }, { to: null }));
        eq(ctl.getState().canvasLink, 'linked', '收到同篇合法对端消息应恢复 linked');

        /* pagehide：尽力发 bye(reader) → destroy 清理 */
        b.emitWin('pagehide', {});
        await drain();
        const bye = lastSent('bye');
        must(!!bye, 'pagehide 应尽力发 bye');
        eq(bye[1], 'p_ro');
        eq(bye[2], null);
        eq(bye[3], { role: 'reader' });
        eq(ctl.getState().canvasLink, 'linked');
        eq(ch.closed, true, 'destroy 应关闭通道');
        eq(ch.closeCount, 1);
        eq(pdf.state.destroyed, 1, 'destroy 应销毁 pdfReader');
        eq((root._children || []).length, 0, 'destroy 应清空自建 DOM');
        eq(clock.pending(), 0, 'destroy 后不应残留控制器定时器');
        ctl.destroy();
        eq(pdf.state.destroyed, 1, 'destroy 幂等');
        /* 切片 6（K-65 修订）：非 GET 只允许发往 /api/paper-library/context/ 内存槽；真源接口全 GET */
        const nonGet = calls.filter(function (c) { return c.method && c.method !== 'GET'; });
        nonGet.forEach(function (c) {
          must(String(c.url).startsWith('/api/paper-library/context/'),
            '阅读器非 GET 只允许 /context/ 内存槽：' + c.url);
        });
        must(nonGet.length >= 1, '应至少有一次上下文内存槽上报（选区或页码）');
        must(calls.filter(function (c) { return c.method === 'GET'; }).every(function (c) {
          return !/\/api\/paper-library\/(layout|links)(\/|$)/.test(String(c.url));
        }), '真源布局/关系接口不得被访问');
        must(!calls.some(function (c) { return c.url.indexOf('/api/safe') >= 0; }), '不得调用 /api/safe');
        must(sentTypes().indexOf('notes-changed') < 0, '阅读器不发出 notes-changed');
      } finally {
        ctl.destroy();
      }
    });
  });

  await ta('T-104 阅读器侧：选区 → selection-ready(to:null) 先于 open-canvas；notes-changed 重拉 get 仅 GET', async () => {
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const root = b.doc.createElement('div');
      const paper = makeReadyPaper('p_a', 'Paper A');
      const n1 = makeAnchoredNote('p_a', 'pn_1', 'b1', { page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'quote text' });
      let notes = [];
      const calls = [];
      const fetchImpl = function (url, init) {
        calls.push({ url: String(url), method: init && init.method });
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: notes.slice() }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const pdf = makeFakePdfFactory();
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_a', win: b.win, doc: b.doc, fetchImpl: fetchImpl,
        BroadcastChannel: bus.BroadcastChannel,
        instanceId: 'inst_reader0001',
        pdfFactory: pdf, toastFn: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      const sim = live.createLiveChannel({
        role: 'canvas', paperId: 'p_a', instanceId: 'inst_canvas0001',
        BroadcastChannel: bus.BroadcastChannel,
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      const simGot = [];
      sim.start({ onMessage: function (m) { simGot.push(m); } });
      try {
        await ctl.start();
        await drain();
        const st0 = ctl.getState();
        eq(st0.pageState, 'reading');
        eq(st0.transport, 'broadcast');
        eq(st0.selfId, 'inst_reader0001');
        calls.forEach(function (c) { eq(c.method, 'GET'); });
        must(simGot.some(function (m) { return m.type === 'reader-hello' && m.from === 'inst_reader0001'; }),
          '阅读器启动应广播 reader-hello');
        simGot.length = 0;

        const pdfOpts = pdf.state.opts[0];
        pdfOpts.onSelection({ page: 2, pageLabel: '2', rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'quote text' });
        const selBar = findByClass(root, 'rdr-sel-bar')[0];
        selBar.onclick();
        const types = simGot.map(function (m) { return m.type; });
        eq(types, ['selection-ready', 'open-canvas'], '总线应依次看到 selection-ready、open-canvas');
        const selMsg = simGot[0];
        eq(selMsg.paperId, 'p_a');
        eq(selMsg.to, null, 'selection-ready 一律 to:null');
        eq(selMsg.payload, { anchor: { page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'quote text' } });
        eq(simGot[1].payload, { readerInstanceId: 'inst_reader0001', focusNoteId: null });
        eq(ctl.getState().canvasLink, 'opening');

        /* 画布应答 → linked */
        sim.send('canvas-open', 'p_a', 'inst_reader0001', { canvasInstanceId: 'inst_canvas0001', visible: true });
        eq(ctl.getState().canvasLink, 'linked');
        eq(ctl.getState().boundCanvasId, 'inst_canvas0001');

        /* 笔记更新通知：阅读器重拉一次 GET /notes，setAnchors badge #1，不回发 notes-changed */
        simGot.length = 0;
        const noteCallsBefore = calls.filter(function (c) { return /\/notes$/.test(c.url); }).length;
        notes = [n1];
        sim.send('notes-changed', 'p_a', null, { noteId: 'pn_1' });
        await drain();
        const noteCallsAfter = calls.filter(function (c) { return /\/notes$/.test(c.url); }).length;
        eq(noteCallsAfter, noteCallsBefore + 1, '应只重拉一次 GET /notes');
        eq(ctl.getState().order.ids, ['pn_1']);
        must(pdf.state.anchors.length === 1 && pdf.state.anchors[0].id === 'pn_1' && pdf.state.anchors[0].badge === '#1',
          '重拉后应 setAnchors 新项 badge #1');
        await drain();
        const readerOut = bus.log.filter(function (e) { return e.data && e.data.from === 'inst_reader0001'; });
        must(!readerOut.some(function (e) { return e.data.type === 'notes-changed'; }),
          '阅读器绝不回发 notes-changed');
        must(!simGot.some(function (m) { return m.type === 'notes-changed'; }), '对端不应收到 notes-changed 回声');
        calls.forEach(function (c) { eq(c.method, 'GET'); });

        /* 已 linked 再点浮条：只发 selection-ready */
        simGot.length = 0;
        pdfOpts.onSelection({ page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q2' });
        findByClass(root, 'rdr-sel-bar')[0].onclick();
        eq(simGot.map(function (m) { return m.type; }), ['selection-ready']);
      } finally {
        ctl.destroy();
        sim.close();
      }
      eq(clock.pending(), 0, '销毁控制器与画布模拟端后应无残留定时器');
    });
  });

  await ta('T-105 阅读器侧：view-state 100ms 节流、page/visibleNoteIds 白名单与纸团 active/area-active', async () => {
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const root = b.doc.createElement('div');
      const paper = makeReadyPaper('p_v', 'Paper V');
      const n1 = makeAnchoredNote('p_v', 'pn_1', 'b1', { page: 5, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q1' });
      const n2 = makeAnchoredNote('p_v', 'pn_2', 'b2', { page: 6, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q2' });
      const n3 = makeAnchoredNote('p_v', 'pn_3', 'b3', { page: 5, rects: [[0.1, 0.4, 0.5, 0.5]], quote: 'q3' });
      const fetchImpl = function (url, init) {
        if (init && init.method !== 'GET') throw new Error('只允许 GET');
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [n1, n2, n3] }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const pdf = makeFakePdfFactory({ visible: function () { return ['pn_1', 'pn_3', 'bad-id', 'pn_2']; } });
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_v', win: b.win, doc: b.doc, fetchImpl: fetchImpl,
        BroadcastChannel: bus.BroadcastChannel,
        instanceId: 'inst_reader0001',
        pdfFactory: pdf, toastFn: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      const sim = live.createLiveChannel({
        role: 'canvas', paperId: 'p_v', instanceId: 'inst_canvas0001',
        BroadcastChannel: bus.BroadcastChannel,
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      const simGot = [];
      sim.start({ onMessage: function (m) { simGot.push(m); } });
      try {
        await ctl.start();
        await drain();
        const pdfOpts = pdf.state.opts[0];
        simGot.length = 0;
        /* 未绑定：to 应为 null */
        pdfOpts.onPageChange(1);
        clock.advance(100);
        const vs0 = simGot.filter(function (m) { return m.type === 'view-state'; });
        eq(vs0.length, 1, '绑定前也应发 view-state（to:null）');
        eq(vs0[0].to, null);
        eq(vs0[0].payload.page, 1);
        simGot.length = 0;

        sim.send('canvas-open', 'p_v', 'inst_reader0001', { canvasInstanceId: 'inst_canvas0001', visible: true });
        eq(ctl.getState().canvasLink, 'linked');
        simGot.length = 0;
        pdfOpts.onPageChange(5);
        pdfOpts.onViewChange();
        pdfOpts.onViewChange();
        clock.advance(50);
        eq(simGot.filter(function (m) { return m.type === 'view-state'; }).length, 0, '节流窗口内不应发送');
        clock.advance(50);
        const vs = simGot.filter(function (m) { return m.type === 'view-state'; });
        eq(vs.length, 1, '100ms 内多次翻页/视图变化应合并为一条');
        eq(vs[0].to, 'inst_canvas0001', '应定向 boundCanvasId');
        eq(vs[0].paperId, 'p_v');
        eq(vs[0].payload, { page: 5, visibleNoteIds: ['pn_1', 'pn_3', 'pn_2'] }, '非法 note id 应被过滤');
        eq(ctl.getState().currentPage, 5);
        const balls = findByClass(root, 'rdr-ball');
        function ballOf(id) { return balls.find(function (btn) { return btn.dataset && btn.dataset.note === id; }); }
        const b1 = ballOf('pn_1'), b2 = ballOf('pn_2'), b3 = ballOf('pn_3');
        must(b1.classList.contains('active') && b1.classList.contains('area-active'), 'pn_1 应 active + area-active');
        must(b3.classList.contains('active') && b3.classList.contains('area-active'), 'pn_3 应 active + area-active');
        must(!b2.classList.contains('active') && !b2.classList.contains('area-active'), 'pn_2 非当前页不应 active');
        const anc1 = pdf.state.anchors.find(function (a) { return a.id === 'pn_1'; });
        const anc2 = pdf.state.anchors.find(function (a) { return a.id === 'pn_2'; });
        must(anc1.active === true && anc2.active === false, 'setAnchors active 应随当前页');

        /* 阅读器收到 view-state 不处理、不回发 */
        simGot.length = 0;
        sim.send('view-state', 'p_v', 'inst_reader0001', { page: 9, visibleNoteIds: ['pn_2'] });
        eq(ctl.getState().currentPage, 5, '阅读器忽略 view-state');
        const readerOut = bus.log.filter(function (e) { return e.data && e.data.from === 'inst_reader0001'; });
        must(!readerOut.some(function (e) { return e.data.type === 'goto-anchor'; }), '不得因 view-state 发 goto-anchor');
        must(!simGot.some(function (m) { return m.type === 'goto-anchor'; }), '阅读器不发 goto-anchor');
      } finally {
        ctl.destroy();
        sim.close();
      }
      eq(clock.pending(), 0);
    });
  });

  await ta('T-120 实时通道完全不可用时的降级（通道 + 阅读器侧）：transport none、不抛、提示一次、不进 safe', async () => {
    const clock = makeControlledClock(0);
    const badStorage = makeLocalStorage({ fail: function () { return true; } });
    class ThrowingBC { constructor() { throw new Error('no BC'); } }
    let ch1 = null, ch2 = null;
    try {
      ch1 = live.createLiveChannel({
        role: 'reader', paperId: 'p_a', instanceId: 'inst_reader0001',
        BroadcastChannel: null, localStorage: badStorage,
        addEventListener: function () {}, removeEventListener: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      eq(ch1.getState().transport, 'none');
      eq(ch1.getState().online, false);
      let sent = null;
      try { sent = ch1.send('ping', 'p_a', null, { role: 'reader' }); } catch (_) { throw new Error('send 不应抛'); }
      eq(sent, false, 'transport none 时 send 返回 false');
      ch1.setContext({ paperId: 'p_a', role: 'reader' });
      ch1.start({ onMessage: function () {} });
      ch1.close();
      ch1.close();
      eq(clock.pending(), 0, 'transport none 不排心跳定时器');
      ch2 = live.createLiveChannel({
        role: 'canvas', paperId: 'p_a', instanceId: 'inst_canvas0001',
        BroadcastChannel: ThrowingBC, localStorage: badStorage,
        addEventListener: function () {}, removeEventListener: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      eq(ch2.getState().transport, 'none');
      eq(ch2.send('ping', 'p_a', null, { role: 'canvas' }), false);
      ch2.start({});
      ch2.close();
    } finally {
      if (ch1) ch1.close();
      if (ch2) ch2.close();
    }
    eq(clock.pending(), 0);

    await withFakeBrowser(async (b) => {
      const clock2 = makeControlledClock(0);
      const root = b.doc.createElement('div');
      const badLs = makeLocalStorage({ fail: function () { return true; } });
      const paper = makeReadyPaper('p_none', 'No Link');
      const note = makeAnchoredNote('p_none', 'pn_1', 'b', { page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q' });
      const calls = [];
      const toasts = [];
      const opens = [];
      const fetchImpl = function (url, init) {
        calls.push({ url: String(url), method: init && init.method });
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [note] }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const pdf = makeFakePdfFactory({ visible: function () { return ['pn_1']; } });
      b.win.open = function () { opens.push(Array.prototype.slice.call(arguments)); return {}; };
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_none', win: b.win, doc: b.doc, fetchImpl: fetchImpl,
        BroadcastChannel: null, localStorage: badLs,
        addEventListener: function () {}, removeEventListener: function () {},
        instanceId: 'inst_reader0001',
        pdfFactory: pdf, toastFn: function (m, k) { toasts.push({ m: m, k: k }); },
        now: clock2.now, setTimeout: clock2.setTimeout, clearTimeout: clock2.clearTimeout,
      });
      try {
        await ctl.start();
        await drain();
        const st = ctl.getState();
        eq(st.pageState, 'reading', '联动不可用仍应正常阅读');
        eq(st.transport, 'none');
        eq(st.livelinkAvailable, false);
        must(st.statusText.indexOf('联动不可用') >= 0, '状态灯应显示联动不可用：' + st.statusText);
        must(st.buttonText.indexOf('联动不可用') >= 0, '按钮应显示实时联动不可用：' + st.buttonText);
        calls.forEach(function (c) { eq(c.method, 'GET'); });
        must(calls.length === 2, '只应发论文 + 笔记两次 GET');
        must(!calls.some(function (c) { return c.url.indexOf('/api/safe') >= 0; }), '不得调用 /api/safe');
        must(pdf.state.anchors.length === 1 && pdf.state.anchors[0].id === 'pn_1' && pdf.state.anchors[0].badge === '#1',
          '笔记高亮 setAnchors 照常');
        eq(clock2.pending(), 0, '无 controller 定时器');
        pdf.state.opts[0].onPageChange(2);
        eq(ctl.getState().currentPage, 2);
        const balls = findByClass(root, 'rdr-ball');
        eq(balls.length, 1);
        must(balls[0].classList.contains('active'), '本地翻页纸团高亮正常');
        must(clock2.pending() === 0, 'onPageChange 不应排 view-state 定时器');
        ctl.onNoteButton();
        eq(toasts.length, 1, 'onNoteButton 应提示一次');
        must(toasts[0].m.indexOf('当前环境不支持跨窗口联动') >= 0, '提示文案');
        eq(toasts[0].k, 'warn');
        eq(opens.length, 0, '不调 window.open');
        eq(clock2.pending(), 0, '不排重试定时器');
        eq(ctl.getState().canvasLink, 'idle', '不进入 opening');
        ctl.destroy();
        eq(pdf.state.destroyed, 1);
        eq(clock2.pending(), 0);
      } finally {
        ctl.destroy();
      }
    });
  });

  /* ================= T-121（独立复核修复） ================= */
  await ta('T-121 PDF 就绪前越界 goToPage/goToAnchor 夹紧到末页，不降级 fallback 且渲染正常', async () => {
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js');
      function fakeDoc3() {
        return {
          numPages: 3,
          getPage() {
            return Promise.resolve({
              getViewport(o) { const s = o && o.scale ? o.scale : 1; return { width: 400 * s, height: 600 * s }; },
              render() { return { promise: Promise.resolve(), cancel() {} }; },
              streamTextContent: null,
            });
          },
          destroy() {},
        };
      }
      async function assertPage3Ready(reader, container, state) {
        const scrollEl = container._children.find(c => c.className === 'plr-pdf-scroll');
        must(!!scrollEl, '应创建滚动容器');
        await waitFor(() => {
          const bs = scrollEl._children.filter(c => c.className === 'plr-page-box');
          return bs.length === 3 && bs[2].dataset.rendered === '1';
        }, '末页应完成渲染');
        eq(!!state.ready, true, '应回调 onReady');
        eq(state.ready.fallback, false, 'onReady 不得是降级');
        eq(state.ready.numPages, 3, '页数应为 3');
        eq(state.fallbackCalls, 0, '不得进入降级 fallback');
        eq(reader.isFallback(), false, 'isFallback 应为 false');
        eq(reader.isUnavailable(), false, 'isUnavailable 应为 false');
        eq(reader.getPageCount(), 3, '页数应为 3');
        eq(reader.getCurrentPage(), 3, '越界目标应夹紧到第 3 页');
        const boxes = scrollEl._children.filter(c => c.className === 'plr-page-box');
        must(!boxes.some(box => /plr-page-error/.test(box.className)), '不得出现渲染失败页');
        must(typeof reader.getAnchorPoint({ page: 3, rects: [[0.1, 0.2, 0.5, 0.3]] }) === 'object',
          '非降级渲染后锚点定位仍可用');
      }

      /* a) 加载窗口内 goToPage(99)：建页时夹紧并按第 3 页渲染，不抛 TypeError 降级 */
      {
        const docDefer = deferred();
        const pdfjs = { GlobalWorkerOptions: {}, getDocument() { return { promise: docDefer.promise, destroy() {} }; } };
        const container = b.doc.createElement('div');
        container.clientWidth = 424;
        const state = { fallbackCalls: 0, ready: null };
        const reader = mod.createPdfReader({
          container: container,
          url: '/api/paper-library/pdfs/sha256:' + '1'.repeat(64),
          headers: {},
          pdfjsLib: pdfjs,
          onFallback() { state.fallbackCalls++; },
          onReady(info) { state.ready = info; },
        });
        try {
          await tick();
          reader.goToPage(99);
          docDefer.resolve(fakeDoc3());
          await assertPage3Ready(reader, container, state);
        } finally {
          reader.destroy();
          await drain(4);
        }
      }

      /* b) 加载窗口内 goToAnchor({page:99})：同样夹紧；越界闪烁目标不得落到任何页上 */
      {
        const docDefer = deferred();
        const pdfjs = { GlobalWorkerOptions: {}, getDocument() { return { promise: docDefer.promise, destroy() {} }; } };
        const container = b.doc.createElement('div');
        container.clientWidth = 424;
        const state = { fallbackCalls: 0, ready: null };
        const reader = mod.createPdfReader({
          container: container,
          url: '/api/paper-library/pdfs/sha256:' + '2'.repeat(64),
          headers: {},
          pdfjsLib: pdfjs,
          onFallback() { state.fallbackCalls++; },
          onReady(info) { state.ready = info; },
        });
        try {
          await tick();
          const ok = reader.goToAnchor({ id: 'pn_1', noteId: 'pn_1', page: 99, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q' });
          eq(ok, true, '页数未知时 goToAnchor 先记下待定位目标');
          docDefer.resolve(fakeDoc3());
          await assertPage3Ready(reader, container, state);
          const scrollEl = container._children.find(c => c.className === 'plr-pdf-scroll');
          const boxes = scrollEl._children.filter(c => c.className === 'plr-page-box');
          const flashEls = [];
          boxes.forEach(box => {
            const layer = box.querySelector('.plr-anchor-layer');
            (layer._children || []).forEach(el => { if (/plr-anchor-flash/.test(el.className)) flashEls.push(el); });
          });
          eq(flashEls.length, 0, '越界页号的 pending 闪烁不得落到任何页');
          eq(reader.goToAnchor({ page: 99 }), false, '就绪后越界 goToAnchor 仍返回 false');
        } finally {
          reader.destroy();
          await drain(4);
        }
      }
    });
  });

  /* ================= T-125（D-48 验收修复：独立阅读器缩放/适应宽度） ================= */
  await ta('T-125 阅读器顶栏缩放/适应宽度控件与快捷键（DOM 桩）：按钮、比例显示、快捷键、只读 GET、销毁清理', async () => {
    const css = stripCssComments(fs.readFileSync(new URL('../src/reader-window.css', import.meta.url), 'utf8'));
    const zoomWrapBody = cssRuleBody(css, '.rdr-zoom');
    must(!!zoomWrapBody && /display\s*:\s*inline-flex/.test(zoomWrapBody), '.rdr-zoom 需 inline-flex 容器');
    const zoomBtnBody = cssRuleBody(css, '.rdr-zoom-btn');
    must(!!zoomBtnBody && /cursor\s*:\s*pointer/.test(zoomBtnBody), '.rdr-zoom-btn 需可点击样式');
    must(/\.rdr-zoom-fit\.active\s*\{/.test(css), '缺少适应宽度激活态样式');
    must(/\.rdr-zoom-label\s*\{/.test(css), '缺少缩放比例标签样式');

    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(1000);
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const paper = makeReadyPaper('p_zoom', 'Zoom Paper');
      const calls = [];
      const fetchImpl = function (url, init) {
        calls.push({ url: String(url), method: init && init.method });
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [] }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const ch = makeFakeChannel();
      const pdf = makeFakePdfFactory({ zoom: true });
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_zoom', win: b.win, doc: b.doc, fetchImpl: fetchImpl,
        channel: ch, pdfFactory: pdf, toastFn: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain();
        eq(calls.length, 2, '启动只发论文 + 笔记两次 GET');
        calls.forEach(function (c) { eq(c.method, 'GET', '只读 GET'); });
        eq(pdf.state.opts.length, 1, 'pdfFactory 应被调用一次');
        eq(pdf.state.opts[0].fitOnResize, true, '阅读器应开启 fitOnResize（resize 重新适应宽度）');

        const head = findByClass(root, 'rdr-head')[0];
        must(!!head, '缺 .rdr-head');
        const zoomOutBtn = findByClass(root, 'rdr-zoom-out')[0];
        const fitBtn = findByClass(root, 'rdr-zoom-fit')[0];
        const zoomInBtn = findByClass(root, 'rdr-zoom-in')[0];
        must(!!zoomOutBtn && !!fitBtn && !!zoomInBtn, '顶栏应有 - / 适应宽度 / + 三个缩放控件');
        must(textOf(head).indexOf('适应宽度') >= 0, '顶栏应显示「适应宽度」');
        eq(zoomOutBtn.textContent, '-', '缩小按钮文案');
        eq(fitBtn.textContent, '适应宽度', '适应宽度按钮文案');
        eq(zoomInBtn.textContent, '+', '放大按钮文案');
        eq(zoomOutBtn.getAttribute('aria-label'), '缩小', '缩小按钮 aria-label');
        eq(fitBtn.getAttribute('aria-label'), '适应宽度', '适应宽度按钮 aria-label');
        eq(zoomInBtn.getAttribute('aria-label'), '放大', '放大按钮 aria-label');
        must(zoomOutBtn.title.indexOf('缩小') >= 0 && fitBtn.title.indexOf('适应宽度') >= 0 &&
          zoomInBtn.title.indexOf('放大') >= 0, '按钮 title 应含中文提示');
        const label = findByClass(root, 'rdr-zoom-label')[0];
        must(!!label, '缺缩放比例显示');
        eq(label.textContent, '150%', '初始适应宽度比例显示');
        must(fitBtn.classList.contains('active') && fitBtn.getAttribute('aria-pressed') === 'true',
          '适应宽度模式按钮应为激活态');

        /* 按钮：+ / - / 适应宽度 */
        zoomInBtn.onclick();
        eq(pdf.state.zoom.calls.zoomIn, 1, '点 + 应调 zoomIn');
        must(ctl.getState().zoom > 1.5, '缩放值应增大');
        eq(ctl.getState().zoomMode, 'manual', '手动缩放模式');
        eq(label.textContent, '188%', '放大到 1.875 应显示 188%');
        must(!fitBtn.classList.contains('active'), '手动缩放后适应宽度按钮应取消激活');
        zoomOutBtn.onclick();
        eq(pdf.state.zoom.calls.zoomOut, 1, '点 - 应调 zoomOut');
        eq(label.textContent, '150%', '缩小回 1.5 显示 150%');
        fitBtn.onclick();
        eq(pdf.state.zoom.calls.fitWidth, 1, '点适应宽度应调 fitWidth');
        eq(ctl.getState().zoomMode, 'fit');
        must(fitBtn.classList.contains('active') && fitBtn.getAttribute('aria-pressed') === 'true',
          '适应宽度后按钮应恢复激活态');

        /* 快捷键：Ctrl/⌘ + + / = / - / 0；阻止浏览器默认缩放 */
        const keys = [
          [{ key: '+', ctrlKey: true }, 'zoomIn'],
          [{ key: '=', metaKey: true }, 'zoomIn'],
          [{ key: '-', ctrlKey: true }, 'zoomOut'],
          [{ key: '0', ctrlKey: true }, 'fitWidth'],
          [{ key: '0', metaKey: true }, 'fitWidth'],
        ];
        for (const [ev, action] of keys) {
          const before = pdf.state.zoom.calls[action];
          let prevented = 0;
          b.emitWin('keydown', Object.assign({ preventDefault: function () { prevented++; } }, ev));
          eq(pdf.state.zoom.calls[action], before + 1, '快捷键应触发 ' + action + '：' + JSON.stringify(ev));
          eq(prevented, 1, '快捷键应 preventDefault：' + JSON.stringify(ev));
        }
        const snapshot = JSON.parse(JSON.stringify(pdf.state.zoom.calls));
        let preventedPlain = 0;
        const plainEv = { preventDefault: function () { preventedPlain++; } };
        b.emitWin('keydown', Object.assign({ key: '+' }, plainEv));
        b.emitWin('keydown', Object.assign({ key: 'a', ctrlKey: true }, plainEv));
        b.emitWin('keydown', Object.assign({ key: '+', ctrlKey: true, altKey: true }, plainEv));
        eq(pdf.state.zoom.calls, snapshot, '非 Ctrl/⌘ 或带 Alt 不应触发缩放');
        eq(preventedPlain, 0, '未处理的按键不应 preventDefault');
        calls.forEach(function (c) { eq(c.method, 'GET', '缩放/快捷键不应发写请求'); });
        eq(calls.length, 2, '缩放/快捷键不应产生额外请求');

        /* 销毁后移除按键监听，不再拦截/缩放 */
        ctl.destroy();
        const afterDestroy = JSON.parse(JSON.stringify(pdf.state.zoom.calls));
        let preventedDestroyed = 0;
        b.emitWin('keydown', { key: '+', ctrlKey: true, preventDefault: function () { preventedDestroyed++; } });
        eq(pdf.state.zoom.calls, afterDestroy, '销毁后快捷键不应再触发');
        eq(preventedDestroyed, 0, '销毁后不应再拦截按键');
      } finally {
        ctl.destroy();
      }
    });

    /* pdfFactory 未提供缩放 API 时，点击控件不抛异常、不发请求（向后兼容假工厂） */
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(2000);
      const root = b.doc.createElement('div');
      const paper = makeReadyPaper('p_zoom2', 'Zoom Fallback');
      const calls = [];
      const fetchImpl = function (url, init) {
        calls.push(init && init.method);
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [] }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const pdf = makeFakePdfFactory();
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_zoom2', win: b.win, doc: b.doc, fetchImpl: fetchImpl,
        channel: makeFakeChannel(), pdfFactory: pdf, toastFn: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain();
        const zoomInBtn = findByClass(root, 'rdr-zoom-in')[0];
        const zoomOutBtn = findByClass(root, 'rdr-zoom-out')[0];
        const fitBtn = findByClass(root, 'rdr-zoom-fit')[0];
        must(!!zoomInBtn && !!zoomOutBtn && !!fitBtn, '控件仍应渲染');
        zoomInBtn.onclick();
        zoomOutBtn.onclick();
        fitBtn.onclick();
        eq(calls.length, 2, '无缩放 API 时点击不发额外请求');
        must(calls.every(function (m) { return m === 'GET'; }), '仍只发 GET');
      } finally {
        ctl.destroy();
      }
    });
  });

  /* ================= T-126（D-48 验收修复：PDF 缩放重渲染与 resize 重新适应） ================= */
  await ta('T-126 pdf-reader 缩放/适应宽度与 resize 重新适应（DOM 桩）：重渲染、锚点保留、钳制、embedded 默认不变', async () => {
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?zoom-t126=' + Date.now());
      function makeFakePdfjs() {
        const fakePage = {
          getViewport(o) { const s = o && o.scale ? o.scale : 1; return { width: 400 * s, height: 600 * s }; },
          render() { return { promise: Promise.resolve(), cancel() {} }; },
          streamTextContent: null,
        };
        const fakeDoc = {
          numPages: 3,
          getPage() { return Promise.resolve(fakePage); },
          destroy() {},
        };
        return {
          GlobalWorkerOptions: {},
          getDocument() { return { promise: Promise.resolve(fakeDoc), destroy() {} }; },
        };
      }
      function boxesOf(container) {
        const scrollEl = container._children.find(c => c.className === 'plr-pdf-scroll');
        if (!scrollEl) return { scrollEl: null, boxes: [] };
        return { scrollEl: scrollEl, boxes: scrollEl._children.filter(c => c.className === 'plr-page-box') };
      }
      async function waitBoxes(container, n, width) {
        await waitFor(function () {
          const got = boxesOf(container);
          return got.boxes.length === n && got.boxes[0].dataset.rendered === '1' &&
            Math.abs(parseFloat(got.boxes[0].style.width) - width) < 0.01;
        }, '页宽 ' + width);
      }

      const container = b.doc.createElement('div');
      container.clientWidth = 424; /* available = 400，原始页宽 400 → 初始 scale = 1 */
      const reader = mod.createPdfReader({
        container: container,
        url: '/api/paper-library/pdfs/sha256:' + '8'.repeat(64),
        headers: {},
        pdfjsLib: makeFakePdfjs(),
        fitOnResize: true,
      });
      try {
        await waitBoxes(container, 3, 400);
        eq(reader.getZoom(), 1, '初始适应宽度 scale=1');
        eq(reader.getZoomMode(), 'fit', '初始应为适应宽度模式');
        eq(reader.isFitWidth(), true, 'isFitWidth 初始 true');
        let first = boxesOf(container).boxes[0];
        eq(parseFloat(first.style.height), 600, '初始页高');
        reader.setAnchors([
          { id: 'pn_1', page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], active: true, title: 'q', label: '第 1 页', badge: '#1' },
        ]);
        eq(first.querySelector('.plr-anchor-layer')._children.filter(c => /plr-anchor-rect/.test(c.className)).length, 1,
          '初始锚点应渲染');

        /* 放大 1.25 倍 → 页盒 500×750，重渲染且锚点保留 */
        eq(reader.zoomIn(), true, 'zoomIn 返回 true');
        eq(reader.getZoomMode(), 'manual', '手动缩放模式');
        eq(reader.isFitWidth(), false, '手动缩放后 isFitWidth false');
        await waitBoxes(container, 3, 500);
        eq(reader.getZoom(), 1.25, 'zoomIn 后 scale=1.25');
        let cur = boxesOf(container).boxes[0];
        eq(parseFloat(cur.style.width), 500, '放大后页宽 500');
        eq(parseFloat(cur.style.height), 750, '放大后页高 750');
        must(!/plr-page-error/.test(cur.className), '放大后不得出现渲染失败页');
        must(cur.dataset.rendered === '1', '放大后目标页应重新渲染');
        eq(cur.querySelector('.plr-anchor-layer')._children.filter(c => /plr-anchor-rect/.test(c.className)).length, 1,
          '重建后锚点应保留');

        /* 手动缩放后 resize 不自动改比例 */
        container.clientWidth = 224;
        b.emitWin('resize');
        await drain();
        await waitFor(function () { return boxesOf(container).boxes.length === 3; }, 'resize 后页壳仍在');
        eq(reader.getZoom(), 1.25, '手动缩放后 resize 不应自动改比例');
        eq(parseFloat(boxesOf(container).boxes[0].style.width), 500, '手动缩放后 resize 后页宽保持不变');

        /* 缩小回 1（仍为 manual） */
        eq(reader.zoomOut(), true, 'zoomOut 返回 true');
        await waitBoxes(container, 3, 400);
        eq(reader.getZoom(), 1, 'zoomOut 后 scale=1');
        eq(reader.isFitWidth(), false, '手动缩小后仍是 manual');

        /* 适应宽度：容器 224 → available 200 / 400 = 0.5 → 页宽 200、页高 300 */
        eq(reader.fitWidth(), true, 'fitWidth 返回 true');
        eq(reader.isFitWidth(), true, 'fitWidth 后应为 fit 模式');
        await waitBoxes(container, 3, 200);
        eq(reader.getZoom(), 0.5, '适应宽度按容器重算 scale');
        eq(parseFloat(boxesOf(container).boxes[0].style.height), 300, '适应宽度页高随比例');

        /* fit 模式下 resize 自动重新适应：容器 224 → 424，页宽回到 400 */
        container.clientWidth = 424;
        b.emitWin('resize');
        await waitBoxes(container, 3, 400);
        eq(reader.getZoom(), 1, 'fit 模式 resize 应重新适应宽度');
        eq(reader.getZoomMode(), 'fit', 'resize 重新适应后仍为 fit 模式');
      } finally {
        reader.destroy();
        await drain(2);
      }
      eq(reader.zoomIn(), false, '销毁后 zoomIn 返回 false');
      eq(reader.zoomOut(), false, '销毁后 zoomOut 返回 false');
      eq(reader.fitWidth(), false, '销毁后 fitWidth 返回 false');

      /* 默认 embedded（未传 fitOnResize）：fit 初始、resize 不重建不改页宽；setZoom 钳制 [0.25, 4] */
      const c2 = b.doc.createElement('div');
      c2.clientWidth = 424;
      const r2 = mod.createPdfReader({
        container: c2,
        url: '/api/paper-library/pdfs/sha256:' + '7'.repeat(64),
        headers: {},
        pdfjsLib: makeFakePdfjs(),
      });
      try {
        await waitBoxes(c2, 3, 400);
        c2.clientWidth = 224;
        b.emitWin('resize');
        await drain();
        await tick();
        eq(boxesOf(c2).boxes.length, 3, 'embedded resize 后页壳仍在');
        eq(parseFloat(boxesOf(c2).boxes[0].style.width), 400, '未传 fitOnResize 时 resize 不改页宽（embedded 行为不变）');
        eq(r2.getZoom(), 1, '未传 fitOnResize 时 resize 不改比例');
        c2.clientWidth = 424;

        eq(r2.setZoom(99), true, 'setZoom 99 返回 true');
        await waitBoxes(c2, 3, 1600);
        eq(r2.getZoom(), 4, 'setZoom 上限钳制到 4');
        eq(r2.setZoom(0.001), true, 'setZoom 0.001 返回 true');
        await waitBoxes(c2, 3, 100);
        eq(r2.getZoom(), 0.25, 'setZoom 下限钳制到 0.25');
        eq(r2.setZoom('bad'), false, '非法 setZoom 返回 false');
        eq(r2.setZoom(0), false, '非正 setZoom 返回 false');
        eq(r2.getZoom(), 0.25, '非法 setZoom 不改比例');
      } finally {
        r2.destroy();
        await drain(2);
      }
    });
  });
}
