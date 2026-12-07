/* 同步引擎（app/src/sync.js）——在 Node 里用桩浏览器环境 + 仿 server.js PUT 语义的假服务端驱动。
   这是此前完全没有测试覆盖的模块；下面每条都对应一个真实出过的缺陷。
   必须最后运行：它会临时接管 localStorage / document / window / fetch 等全局对象，结束时还原。 */
import fs from 'node:fs';

/* 每个用例要一份全新的模块实例（sync.js 的状态都在模块级）：用带查询串的 file:// URL 绕开模块缓存 */
const SYNC_URL = new URL('../src/sync.js', import.meta.url).href;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mkDoc = (title, savedAt) => ({ schema: 3, savedAt, domains: [{ id: 1, name: 'd', color: '#fff' }], active: { domainId: 1, treeId: 1 },
  island: { treeSlots: [] }, temps: [], trees: [{ id: 1, title: 'goal', children: [{ id: 2, title, leaf: true, hours: 1 }] }] });
const titleOf = d => d.trees[0].children[0].title;

let instanceSeq = 0;
function harness(initialLocal) {
  const mem = new Map(Object.entries(initialLocal || {}));
  const listeners = {};
  const doc = {
    activeElement: null, visibilityState: 'visible',
    querySelector: () => null, getElementById: () => null,
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    dispatch(type) { (listeners[type] || []).slice().forEach(fn => fn()); },
    createElement: () => ({ style: {}, children: [], appendChild(c) { this.children.push(c); }, remove() {}, insertAdjacentHTML() {} }),
    body: { appendChild() {}, insertAdjacentHTML() {} },
  };
  const url = new URL('http://127.0.0.1:8081/app/');
  globalThis.localStorage = { getItem: k => mem.has(k) ? mem.get(k) : null, setItem: (k, v) => mem.set(k, String(v)),
    removeItem: k => mem.delete(k), key: i => [...mem.keys()][i] ?? null, get length() { return mem.size } };
  globalThis.document = doc;
  globalThis.window = globalThis;
  globalThis.addEventListener = () => {};
  globalThis.history = { replaceState() {} };
  globalThis.location = { get href() { return url.href; }, get searchParams() { return url.searchParams; } };
  /* 假服务端：down = 连不上；putStatus = PUT 的响应码。GET/PUT 语义照 server.js */
  const S = { serverDoc: null, down: false, putStatus: 200, puts: [], gets: 0, seq: 5000 };
  globalThis.fetch = (u, o = {}) => {
    const method = (o.method || 'GET').toUpperCase();
    if (S.down) return Promise.reject(new TypeError('fetch failed'));
    if (method === 'GET') { S.gets++;
      /* S.metaVersion 未设置时这个属性是 undefined——等同不返回 metaVersion 的旧服务端 */
      if (u === '/api/meta') return Promise.resolve({ status: 200, ok: true, json: async () => ({ savedAt: S.serverDoc ? S.serverDoc.savedAt : null, metaVersion: S.metaVersion }) });
      /* 云端还没有数据时服务端返回 { data: null, savedAt: null }（见 server.js GET /api/data） */
      return Promise.resolve({ status: 200, ok: true, json: async () => ({ savedAt: S.serverDoc ? S.serverDoc.savedAt : null, data: S.serverDoc ? JSON.parse(JSON.stringify(S.serverDoc)) : null }) });
    }
    const body = JSON.parse(o.body); S.puts.push({ baseVersion: body.baseVersion, title: titleOf(body.data) });
    if (S.putStatus !== 200) return Promise.resolve({ status: S.putStatus, ok: false, json: async () => ({ error: 'x' }) });
    if (S.serverDoc && body.baseVersion != null && S.serverDoc.savedAt > body.baseVersion)
      return Promise.resolve({ status: 409, ok: false, json: async () => ({ error: 'conflict', serverVersion: S.serverDoc.savedAt }) });
    if (S.serverDoc && body.baseVersion == null)                      /* server.js：已有数据 + 空版本 → 409 */
      return Promise.resolve({ status: 409, ok: false, json: async () => ({ error: 'conflict', serverVersion: S.serverDoc.savedAt }) });
    body.data.savedAt = ++S.seq; S.serverDoc = body.data;
    return Promise.resolve({ status: 200, ok: true, json: async () => ({ ok: true, savedAt: body.data.savedAt }) });
  };
  return { S, doc, mem };
}

export async function run(T) {
  const { ta, eq } = T;
  const GLOBALS = ['localStorage', 'document', 'window', 'addEventListener', 'history', 'location', 'fetch', 'BroadcastChannel', 'setTimeout', 'setInterval'];
  const saved = Object.fromEntries(GLOBALS.map(k => [k, k in globalThis ? globalThis[k] : undefined]));
  /* 记录 sync.js 起的定时器，每个用例结束后清掉，避免上一个个例的重试/轮询串进下一个 */
  const timers = new Set();
  const realTimeout = globalThis.setTimeout, realInterval = globalThis.setInterval;
  globalThis.setTimeout = function (fn, ms, ...a) {
    const id = realTimeout.call(globalThis, (...x) => { timers.delete(id); fn(...x); }, ms, ...a);
    timers.add(id); return id;
  };
  globalThis.setInterval = function (fn, ms, ...a) {
    const id = realInterval.call(globalThis, fn, ms, ...a);
    timers.add(id); return id;
  };
  globalThis.BroadcastChannel = undefined;                 /* 多个用例在同一进程里，别让广播串台 */
  const load = () => import(SYNC_URL + '?instance=' + (++instanceSeq));
  const cleanup = () => { for (const id of timers) { clearTimeout(id); clearInterval(id); } timers.clear(); };
  /* 每个用例结束后立刻清掉它起的轮询/重试定时器——否则会串进下一个用例（上一个实例的
     pullNow/重试会用下一个用例的假服务端）。 */
  const tc = (name, fn) => ta(name, async () => { try { await fn(); } finally { cleanup(); } });
  const conflicts = h => [...h.mem.keys()].filter(k => k.startsWith('lxp_redesign.conflict.')).length;

  try {
    await tc('同步基线：本地变更经防抖推送，云端/本地存档/合并基准三者一致', async () => {
      const h = harness({ lxp_redesign: JSON.stringify(mkDoc('A', 1000)) }); h.S.serverDoc = mkDoc('A', 1000);
      const sync = await load(); const cur = mkDoc('A-edited-by-me', 0);
      sync.setDocApplier(() => true); sync.setDocExporter(() => cur);
      await sync.pullOnBoot();
      sync.pushOnChange();
      await sleep(900);
      eq(h.S.puts.length, 1);
      eq(titleOf(h.S.serverDoc), 'A-edited-by-me');
      eq(JSON.parse(h.mem.get('lxp_redesign')).trees[0].children[0].title, 'A-edited-by-me');
    });

    await tc('#8 推送在途中失败（服务重启/5xx）：自动退避重试直到送达，不需要新的本地编辑', async () => {
      const h = harness({ lxp_redesign: JSON.stringify(mkDoc('A', 1000)) }); h.S.serverDoc = mkDoc('A', 1000);
      const sync = await load(); const cur = mkDoc('A-edited-by-me', 0);
      sync.setDocApplier(() => true); sync.setDocExporter(() => cur);
      await sync.pullOnBoot();
      h.S.putStatus = 500;
      sync.pushOnChange();
      await sleep(700);
      eq(h.S.puts.length, 1);                                      /* 第一次推送失败 */
      eq(titleOf(h.S.serverDoc), 'A');                             /* 云端还是旧值 */
      h.S.putStatus = 200;                                         /* 服务恢复 */
      await sleep(2600);                                           /* 1s 退避后重试 */
      eq(h.S.puts.length, 2);
      eq(titleOf(h.S.serverDoc), 'A-edited-by-me');
    });

    await tc('#8 服务重启期间（全部请求连不上、退避已拉长）：服务一恢复，轮询立刻触发补推', async () => {
      const h = harness({ lxp_redesign: JSON.stringify(mkDoc('A', 1000)) }); h.S.serverDoc = mkDoc('A', 1000);
      const sync = await load(); const cur = mkDoc('A-edited-by-me', 0);
      sync.setDocApplier(() => true); sync.setDocExporter(() => cur);
      await sync.pullOnBoot();
      sync.startPeriodicPull();                 /* 轮询从启动起一直开着（真实应用如此） */
      h.S.down = true;                          /* t=0：服务停掉 */
      sync.pushOnChange();                      /* 编辑；之后的推送全部连不上 */
      await sleep(4000);                        /* t≈0.4/1.4/3.4s 三次失败 → 下一次退避重试排在 t≈7.4s */
      eq(h.S.puts.length, 0);
      eq(titleOf(h.S.serverDoc), 'A');
      h.S.down = false;                         /* t≈4.0s：服务恢复 */
      await sleep(2100);                        /* t≈6.1s：轮询（每秒一次）已发现恢复并补推——早于 7.4s */
      eq(h.S.puts.length, 1);
      eq(titleOf(h.S.serverDoc), 'A-edited-by-me');
      await sleep(2600);                        /* t≈8.7s：原定 7.4s 的那次退避重试不应再发 */
      eq(h.S.puts.length, 1);
    });

    await tc('#8 推送收到 401（令牌问题）时不重试：变更留在本地等下次启动', async () => {
      const h = harness({ lxp_redesign: JSON.stringify(mkDoc('A', 1000)) }); h.S.serverDoc = mkDoc('A', 1000);
      const sync = await load(); const cur = mkDoc('A-edited-by-me', 0);
      sync.setDocApplier(() => true); sync.setDocExporter(() => cur);
      await sync.pullOnBoot();
      h.S.putStatus = 401;
      sync.pushOnChange();
      await sleep(3500);
      eq(h.S.puts.length, 1);
      eq(titleOf(h.S.serverDoc), 'A');
    });

    await tc('#8 离线启动后版本未知：不带着空版本盲写；停下手里的输入后走三向合并并留下冲突记录', async () => {
      const local = mkDoc('A', 900);
      const h = harness({ lxp_redesign: JSON.stringify(local), 'lxp_redesign.base': JSON.stringify({ serverSavedAt: 900, doc: local }) });
      h.S.serverDoc = mkDoc('A-edited-on-my-phone', 2000);          /* 离线期间另一台设备推过 */
      h.S.down = true;
      const sync = await load(); const cur = mkDoc('A-edited-by-me', 0);
      sync.setDocApplier(() => true); sync.setDocExporter(() => cur);
      eq((await sync.pullOnBoot()).hasCloud, false);
      h.S.down = false;                                             /* 网络恢复，但用户正在输入 */
      h.doc.activeElement = { tagName: 'TEXTAREA' };
      sync.startPeriodicPull();                                     /* 实时轮询照常开着（真实应用里一直开着） */
      sync.pushOnChange();
      await sleep(1700);
      eq(h.S.puts.length, 0);                                       /* 没有任何一次推送——此前的缺陷在这里直接盖掉手机上的修改 */
      eq(titleOf(h.S.serverDoc), 'A-edited-on-my-phone');
      h.doc.activeElement = null;                                   /* 用户停下输入 */
      h.doc.dispatch('visibilitychange');
      await sleep(1300);
      if (!h.S.puts.length) throw new Error('停下输入后没有推送');
      eq(h.S.puts.every(p => p.baseVersion != null), true);         /* 每一次推送都带真实版本号 → 服务端冲突检查生效 */
      eq(conflicts(h), 1);                                          /* 手机的修改留在了冲突备份里 */
      eq(titleOf(h.S.serverDoc), 'A-edited-by-me');                 /* 文档约定的口径：同一字段双方都改，本地优先 */
    });

    await tc('#8 离线启动后版本未知、且离线期间云端没有变化：正常推送，不产生冲突', async () => {
      const local = mkDoc('A', 900);
      const h = harness({ lxp_redesign: JSON.stringify(local), 'lxp_redesign.base': JSON.stringify({ serverSavedAt: 900, doc: local }) });
      h.S.serverDoc = mkDoc('A', 900);
      h.S.down = true;
      const sync = await load(); const cur = mkDoc('A-edited-by-me', 0);
      sync.setDocApplier(() => true); sync.setDocExporter(() => cur);
      await sync.pullOnBoot();
      h.S.down = false;
      sync.pushOnChange();
      await sleep(1300);
      eq(h.S.puts.length, 1);
      eq(h.S.puts[0].baseVersion, 900);
      eq(conflicts(h), 0);
      eq(titleOf(h.S.serverDoc), 'A-edited-by-me');
    });

    await tc('离线启动后云端还没有任何数据：允许无版本写入（首次建库）', async () => {
      const h = harness({ lxp_redesign: JSON.stringify(mkDoc('A', 900)) });
      h.S.down = true;
      const sync = await load(); const cur = mkDoc('A', 0);
      sync.setDocApplier(() => true); sync.setDocExporter(() => cur);
      await sync.pullOnBoot();
      h.S.down = false; h.S.serverDoc = null;
      sync.pushOnChange();
      await sleep(1300);
      eq(h.S.puts.length, 1);
      eq(h.S.puts[0].baseVersion, null);
      eq(titleOf(h.S.serverDoc), 'A');
    });

    await tc('版本未知 + 完全离线：不盲写，等网络恢复后合并再送', async () => {
      const local = mkDoc('A', 1000);
      const h = harness({ lxp_redesign: JSON.stringify(local), 'lxp_redesign.base': JSON.stringify({ serverSavedAt: 1000, doc: local }) });
      h.S.serverDoc = mkDoc('A', 1000); h.S.down = true;
      const sync = await load(); const cur = mkDoc('A-edited-by-me', 0);
      sync.setDocApplier(() => true); sync.setDocExporter(() => cur);
      await sync.pullOnBoot();
      sync.pushOnChange();
      await sleep(1700);
      eq(h.S.puts.length, 0);
      h.S.down = false;
      await sleep(2600);
      eq(h.S.puts.length, 1);
      eq(h.S.puts[0].baseVersion, 1000);
      eq(titleOf(h.S.serverDoc), 'A-edited-by-me');
    });

    await tc('#13 轮询发现附件清单版本变化 → 发 attachments:version（每次变化发一次；服务端不带 metaVersion 时不发）', async () => {
      const h = harness({ lxp_redesign: JSON.stringify(mkDoc('A', 1000)) }); h.S.serverDoc = mkDoc('A', 1000);
      const sync = await load();
      sync.setDocApplier(() => true); sync.setDocExporter(() => mkDoc('A', 0));
      await sync.pullOnBoot();
      const {store} = await import(new URL('../src/store.js', import.meta.url).href);
      const seen = [];
      const off = store.on('attachments:version', function (v) { seen.push(v); });
      try {
        sync.startPeriodicPull();
        await sleep(1300);                                        // 旧服务端：没有 metaVersion → 什么都不发
        eq(seen, []);
        h.S.metaVersion = 2;                                     // 第一次见到版本号：只记下，不发（升级服务端不该误触发）
        await sleep(1300);
        eq(seen, []);
        h.S.metaVersion = 3;                                     // ZCODE 挂了东西
        await sleep(1300);
        eq(seen, [3]);
        await sleep(1200);                                       // 版本没再变：不重复发
        eq(seen, [3]);
        h.S.metaVersion = 4;
        await sleep(1300);
        eq(seen, [3, 4]);
      } finally { off(); }
    });
  } finally {
    cleanup();
    globalThis.setTimeout = realTimeout; globalThis.setInterval = realInterval;
    for (const k of GLOBALS) {
      if (k === 'setTimeout' || k === 'setInterval') continue;
      if (saved[k] === undefined) delete globalThis[k]; else globalThis[k] = saved[k];
    }
  }
}
