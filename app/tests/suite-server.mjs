/* 服务端 HTTP 级测试（app/server.js 的 createApp）——每个用例在 127.0.0.1 的随机端口
   起一个独立实例，数据目录是一次性临时目录。run(T) 由 run.mjs 调用。 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createApp } from '../server.js';

const TOKEN = 'test-token';
const DOC = { schema: 3, savedAt: 1, domains: [{ id: 1, name: 'd', color: '#fff' }], active: { domainId: 1, treeId: 1 },
  trees: [{ id: 1, title: 'goal', children: [{ id: 11, title: 'E1 task', leaf: true, hours: 1 }] }], island: { treeSlots: [] }, temps: [] };
const GOOD = { schema: 1, version: 3, updatedAt: 1, tasks: { '11': { papers: [], files: [], links: [] } } };

/* WHATWG Fetch 的 bad port 列表（undici 直接拒绝，如 6000/6566/6665-6669/6697/10080）。
   测试用 listen(0) 随机端口，偶发分到这些端口时所有 fetch 都报 TypeError: fetch failed
   （重试同一端口无效）。拿到这种端口就关掉重听一个。 */
const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79, 87, 95,
  101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137, 139, 143, 161, 179,
  389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532, 540, 548, 554, 556, 563, 587, 601,
  636, 989, 990, 993, 995, 1719, 1720, 1723, 2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566,
  6665, 6666, 6667, 6668, 6669, 6679, 6697, 10080,
]);
export function isFetchBlockedPort(port) { return FETCH_BLOCKED_PORTS.has(Number(port)); }
export async function listenOnFetchSafePort(app, host) {
  const h = host || '127.0.0.1';
  for (let i = 0; i < 24; i++) {
    const srv = await new Promise((resolve, reject) => {
      const s = app.listen(0, h, () => resolve(s));
      s.once('error', reject);
    });
    if (!isFetchBlockedPort(srv.address().port)) return srv;
    await new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });
  }
  throw new Error('无法取得 fetch 可用端口（连续分到 Fetch bad port）');
}

async function startServer(T, seed, appOpts) {
  const dataDir = T.tmp('server');
  if (seed) seed(dataDir);
  /* 测试一律用一次性文献库根，不碰仓库真实 paper-library/ */
  const paperLibraryRoot = T.tmp('plib-server');
  const { app } = createApp(Object.assign({ dataDir, token: TOKEN, paperLibraryRoot }, appOpts || {}));
  const srv = await listenOnFetchSafePort(app);
  const base = 'http://127.0.0.1:' + srv.address().port;
  const close = () => new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });
  return { base, dataDir, close };
}
const doc = title => ({ schema: 3, trees: [{ id: 1, title, children: [] }], domains: [{ id: 1, name: 'd' }], island: { treeSlots: [] } });
const j = r => r.json();
const put = (base, data, baseVersion) => fetch(base + '/api/data', {
  method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ data, baseVersion: baseVersion === undefined ? null : baseVersion }),
});
/* 任意方法 / 请求头的原始 HTTP 请求（fetch 不允许改 Host、Sec-Fetch-* 等头） */
function raw(base, pathname, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const body = o.body != null ? (typeof o.body === 'string' ? o.body : JSON.stringify(o.body)) : null;
    const headers = Object.assign({}, o.headers || {}, body != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {});
    const req = http.request({ host: u.hostname, port: u.port, path: pathname, method: o.method || 'GET', headers }, res => {
      let b = ''; res.setEncoding('utf8'); res.on('data', c => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}
/* 自定义 Host 头的请求——用来模拟非回环来源的访问 */
function withHost(base, pathname, host, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const req = http.request({ host: u.hostname, port: u.port, path: pathname, headers: Object.assign({ Host: host }, headers || {}) }, res => {
      let b = ''; res.setEncoding('utf8'); res.on('data', c => { b += c; }); res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject); req.end();
  });
}
async function quiet(fn) {
  const orig = console.error; console.error = () => {};
  try { return await fn(); } finally { console.error = orig; }
}

export function createRetryFetch(origFetch) {
  return function (input, init) {
    let attempt = 0;
    const call = () => origFetch(input, init);
    const retryable = (e) => e && e.name === 'TypeError' && /fetch failed/i.test(String(e.message || ''));
    const once = () => call().catch(function (e) {
      if (!retryable(e) || attempt >= 2) throw e;
      attempt++;
      return new Promise(function (r) { setTimeout(r, 10 * attempt); }).then(call);
    });
    return once().catch(function (e) {
      if (!retryable(e) || attempt >= 2) throw e;
      attempt++;
      return new Promise(function (r) { setTimeout(r, 25 * attempt); }).then(call);
    });
  };
}

async function runInner(T) {
  const { ta, eq } = T;

  await ta('测试门禁：传输层 fetch failed 最多重试 2 次，业务错误不重试', async () => {
    let flakyCalls = 0;
    const flaky = createRetryFetch(function () {
      flakyCalls++;
      if (flakyCalls === 1) return Promise.reject(new TypeError('fetch failed'));
      return Promise.resolve('ok');
    });
    eq(await flaky('http://example.invalid/'), 'ok');
    eq(flakyCalls, 2);
    let bizCalls = 0;
    const biz = createRetryFetch(function () {
      bizCalls++;
      return Promise.reject(Object.assign(new Error('boom'), { status: 500 }));
    });
    let caught = null;
    try { await biz('http://example.invalid/'); } catch (e) { caught = e; }
    if (!caught || caught.status !== 500) throw new Error('业务错误不应被重试吞掉');
    eq(bizCalls, 1);
    let hardCalls = 0;
    const hard = createRetryFetch(function () {
      hardCalls++;
      return Promise.reject(new TypeError('fetch failed'));
    });
    let hardErr = null;
    try { await hard('http://example.invalid/'); } catch (e) { hardErr = e; }
    if (!hardErr) throw new Error('连续传输失败应最终抛出');
    eq(hardCalls, 3);
  });

  await ta('#8 服务端：只在还没有任何数据时接受无版本写入；之后必须带版本号', async () => {
    const s = await startServer(T);
    try {
      eq((await put(s.base, doc('v1'))).status, 200);                 /* 空库：首次写入 */
      eq((await put(s.base, doc('v2'))).status, 409);                 /* 已有数据 + 空 baseVersion → 拒绝 */
      const v = (await j(await fetch(s.base + '/api/data'))).savedAt;
      eq((await put(s.base, doc('v2'), v)).status, 200);              /* 带真实版本 → 接受 */
      eq((await j(await fetch(s.base + '/api/data'))).data.trees[0].title, 'v2');
    } finally { await s.close(); }
  });

  await ta('服务端：基于过期版本的写入被拒（409）并带回当前版本号；坏 schema 400', async () => {
    const s = await startServer(T);
    try {
      const v1 = (await j(await put(s.base, doc('a')))).savedAt;
      const v2 = (await j(await put(s.base, doc('b'), v1))).savedAt;
      const stale = await fetch(s.base + '/api/data', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: doc('stale'), baseVersion: v1 }) });
      eq(stale.status, 409);
      eq((await j(stale)).serverVersion, v2);
      eq((await j(await fetch(s.base + '/api/data'))).data.trees[0].title, 'b');
      const bad = await fetch(s.base + '/api/data', { method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ data: { schema: 9 }, baseVersion: v2 }) });
      eq(bad.status, 400);
    } finally { await s.close(); }
  });

  await ta('/api/meta：轮询不必重新解析整份文件，但文件被外部替换后版本号跟着更新', async () => {
    const s = await startServer(T);
    try {
      const v = (await j(await put(s.base, doc('a')))).savedAt;
      eq(await j(await fetch(s.base + '/api/meta')), { savedAt: v, metaVersion: 0 });
      const file = path.join(s.dataDir, 'data.json');
      fs.writeFileSync(file, JSON.stringify(Object.assign(doc('replaced'), { savedAt: v + 5000 })));
      const later = new Date(Date.now() + 3000);
      fs.utimesSync(file, later, later);                              /* 保证 (mtime,size) 与缓存不同 */
      eq((await j(await fetch(s.base + '/api/meta'))).savedAt, v + 5000);
    } finally { await s.close(); }
  });

  await ta('agent API：按编号找任务、raw 上传、签名下载；篡改签名 403', async () => {
    const s = await startServer(T, dir => {
      fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
      fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    });
    try {
      const found = await j(await fetch(s.base + '/api/agent/tasks?q=A.1'));
      eq(found.count, 1); eq(found.tasks[0].id, 11); eq(found.tasks[0].num, 'A.1');
      eq((await j(await fetch(s.base + '/api/agent/tasks?q=1.1'))).tasks[0].id, 11);      /* 旧全数字写法 */
      const up = await fetch(s.base + '/api/agent/files?taskId=11&name=a.txt', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'hello' });
      eq(up.status, 200);
      const url = new URL((await j(up)).attachment.downloadUrl, s.base);
      eq((await j(await fetch(s.base + '/api/meta'))).metaVersion, 4);                    /* 清单版本随写入递增 */
      const dl = await fetch(url);
      eq(dl.status, 200); eq(await dl.text(), 'hello');
      eq(String(dl.headers.get('content-type') || '').split(';')[0], 'text/plain');
      const tampered = await fetch(s.base + url.pathname + '?exp=' + url.searchParams.get('exp') + '&sig=' + '0'.repeat(64));
      eq(tampered.status, 403);
      const list = await j(await fetch(s.base + '/api/attachments?taskId=11'));
      eq(list.counts, { papers: 0, files: 1, links: 0 });
    } finally { await s.close(); }
  });

  await ta('agent API：任务笔记端点（固定路径、创建幂等、app 读取）', async () => {
    const deliv = T.tmp('delivNotes');
    const s = await startServer(T, dir => {
      fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
      fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    }, { deliverablesRoot: deliv });
    try {
      const first = await j(await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: 11 }),
      }));
      eq(first.created, true); eq(first.relPath, 'notes/11.md');
      const file = path.join(deliv, 'notes', '11.md');
      if (!fs.existsSync(file)) throw new Error('笔记文件未落盘');
      const second = await j(await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: 11 }),
      }));
      eq(second.created, false);
      const read = await j(await fetch(s.base + '/api/notes?taskId=11'));
      if (!read.text.includes('# E1 task') || !read.text.includes('A.1')) throw new Error('读取内容不对：' + read.text);
      eq(read.relPath, 'notes/11.md');
      eq(read.absPath, file);
      fs.writeFileSync(file, '# 手写正文\n');
      eq((await j(await fetch(s.base + '/api/notes?taskId=11'))).text, '# 手写正文\n');
      eq((await fetch(s.base + '/api/notes?taskId=999')).status, 404);
      const att = await j(await fetch(s.base + '/api/attachments?taskId=11'));
      eq(att.files.filter(f => f.isNote).length, 1);
    } finally { await s.close(); }
  });

  await ta('agent API：任务笔记拒绝 schema2 恶意任务 id 路径穿越；data.json 读取错误 503 不泄露路径', async () => {
    const deliv = T.tmp('delivNoteEvil');
    const evilDoc = {
      schema: 2, savedAt: 1, domains: [{ id: 1, name: 'd' }], active: { domainId: 1, treeId: 1 },
      trees: [{ id: 1, title: 'goal', children: [
        { id: '../../escaped-by-taskid', title: 'Evil task', leaf: true },
        { id: '../sibling-note', title: 'Sibling task', leaf: true },
        { id: '11', title: 'E1 task', leaf: true },
      ] }],
      island: { treeSlots: [] }, temps: [],
    };
    const s = await startServer(T, dir => {
      fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(evilDoc));
      fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify({ schema: 1, version: 1, updatedAt: 1, tasks: {} }));
    }, { deliverablesRoot: deliv });
    try {
      const escapedTarget = path.join(deliv, '..', 'escaped-by-taskid.md');
      const evil1 = await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: '../../escaped-by-taskid' }),
      });
      eq(evil1.status, 400);
      if (fs.existsSync(escapedTarget)) throw new Error('恶意 taskId 写出了 DELIVERABLES_ROOT');
      const siblingFile = path.join(deliv, 'sibling-note.md');
      fs.writeFileSync(siblingFile, '# SIBLING SECRET\n');
      const evil2 = await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: '../sibling-note' }),
      });
      eq(evil2.status, 400);
      const readEvil = await fetch(s.base + '/api/notes?taskId=' + encodeURIComponent('../sibling-note'));
      eq(readEvil.status, 400);
      if (/SIBLING SECRET/.test(await readEvil.text())) throw new Error('越界读到了根内 .md');
      /* data.json 底层读失败：503 错误不含绝对路径/内容 */
      fs.writeFileSync(path.join(s.dataDir, 'data.json'), JSON.stringify(evilDoc) + ' ');
      const origRead = fs.readFileSync;
      const origErr = console.error;
      let readRes, postRes;
      try {
        console.error = function () {};
        fs.readFileSync = function (file) {
          if (String(file) === path.join(s.dataDir, 'data.json')) {
            const e = new Error("EACCES: permission denied, open 'F:\\\\secret\\\\lxp\\\\app\\\\data\\\\.data.json'");
            e.code = 'EACCES';
            throw e;
          }
          return origRead.apply(fs, arguments);
        };
        readRes = await fetch(s.base + '/api/notes?taskId=11');
        postRes = await fetch(s.base + '/api/agent/notes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: 11 }),
        });
      } finally { fs.readFileSync = origRead; console.error = origErr; }
      eq(readRes.status, 503);
      const readBody = await readRes.json();
      if (/secret|F:|plib/.test(readBody.error || ''))
        throw new Error('GET /api/notes 错误泄露路径：' + readBody.error);
      eq(postRes.status, 503);
      const postBody = await postRes.json();
      if (/secret|F:|plib/.test(postBody.error || ''))
        throw new Error('POST /api/agent/notes 错误泄露路径：' + postBody.error);
      const ok = await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 11 }),
      });
      eq(ok.status, 200);
      eq((await ok.json()).relPath, 'notes/11.md');
    } finally { await s.close(); }
  });

  await ta('agent API：任务笔记拒绝 schema2 非数字 id；notes 读写底层 fs 错误不泄露绝对路径', async () => {
    const deliv = T.tmp('delivNoteSanitize');
    const doc = {
      schema: 2, savedAt: 1, domains: [{ id: 1, name: 'd' }], active: { domainId: 1, treeId: 1 },
      trees: [{ id: 1, title: 'goal', children: [
        { id: 'evil-task', title: 'Evil string id', leaf: true },
        { id: '11', title: 'E1 task', leaf: true },
      ] }],
      island: { treeSlots: [] }, temps: [],
    };
    const s = await startServer(T, dir => {
      fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(doc));
      fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify({ schema: 1, version: 1, updatedAt: 1, tasks: {} }));
    }, { deliverablesRoot: deliv });
    try {
      const badPost = await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 'evil-task' }),
      });
      eq(badPost.status, 400);
      const badGet = await fetch(s.base + '/api/notes?taskId=evil-task');
      eq(badGet.status, 400);
      if (fs.existsSync(path.join(deliv, 'notes', 'evil-task.md')))
        throw new Error('非数字任务 id 写出了笔记文件');
      /* 回显绝对路径的 taskId 不得把路径带回错误消息 */
      const absTaskId = 'F:\\secret\\Note_storage\\notes\\x.md';
      const absPost = await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: absTaskId }),
      });
      eq(absPost.status, 400);
      const absPostText = await absPost.text();
      if (/secret|F:|Note_storage/.test(absPostText)) throw new Error('POST 错误回显了绝对路径：' + absPostText);
      const absGet = await fetch(s.base + '/api/notes?taskId=' + encodeURIComponent(absTaskId));
      eq(absGet.status, 400);
      const absGetText = await absGet.text();
      if (/secret|F:|Note_storage/.test(absGetText)) throw new Error('GET 错误回显了绝对路径：' + absGetText);
      /* 写笔记底层 fs 失败：500 且错误原因不含绝对路径/文件名 */
      const origWrite = fs.writeFileSync;
      const origErr = console.error;
      let postFail;
      try {
        console.error = function () {};
        fs.writeFileSync = function (file, data, opts) {
          if (String(file).replace(/\\/g, '/').endsWith('/notes/11.md')) {
            const e = new Error("EACCES: permission denied, open 'F:\\\\secret\\\\Note_storage\\\\notes\\\\11.md'");
            e.code = 'EACCES';
            throw e;
          }
          return origWrite.apply(fs, arguments);
        };
        postFail = await fetch(s.base + '/api/agent/notes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ taskId: 11 }),
        });
      } finally { fs.writeFileSync = origWrite; console.error = origErr; }
      eq(postFail.status, 500);
      const pfBody = await postFail.json();
      if (/secret|F:|Note_storage|11\.md/.test(pfBody.error || ''))
        throw new Error('POST /api/agent/notes 写失败错误泄露路径：' + pfBody.error);
      /* 正常创建后再注入读失败：500 且不含绝对路径 */
      const ok = await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 11 }),
      });
      eq(ok.status, 200);
      eq((await ok.json()).relPath, 'notes/11.md');
      const origRead = fs.readFileSync;
      let readFail;
      try {
        console.error = function () {};
        fs.readFileSync = function (file) {
          if (String(file).replace(/\\/g, '/').endsWith('/notes/11.md')) {
            const e = new Error("EACCES: permission denied, open 'F:\\\\secret\\\\Note_storage\\\\notes\\\\11.md'");
            e.code = 'EACCES';
            throw e;
          }
          return origRead.apply(fs, arguments);
        };
        readFail = await fetch(s.base + '/api/notes?taskId=11');
      } finally { fs.readFileSync = origRead; console.error = origErr; }
      eq(readFail.status, 500);
      const rfBody = await readFail.json();
      if (/secret|F:|Note_storage|11\.md/.test(rfBody.error || ''))
        throw new Error('GET /api/notes 读失败错误泄露路径：' + rfBody.error);
    } finally { await s.close(); }
  });

  await ta('agent API：attachments.json 不可读时 health/notes 503 不泄露绝对路径', async () => {
    const deliv = T.tmp('delivManifestErr');
    const origRead = fs.readFileSync;
    const origErr = console.error;
    let s = null;
    try {
      console.error = function () {};
      fs.readFileSync = function (file) {
        if (String(file).endsWith('attachments.json')) {
          const e = new Error("EACCES: permission denied, open 'F:\\\\secret\\\\lxp\\\\attachments.json'");
          e.code = 'EACCES';
          throw e;
        }
        return origRead.apply(fs, arguments);
      };
      s = await startServer(T, dir => {
        fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
        fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
      }, { deliverablesRoot: deliv });
      const health = await j(await fetch(s.base + '/api/agent/health'));
      eq(health.ok, false);
      if (!health.manifestError) throw new Error('缺 manifestError');
      if (/secret|F:|attachments\.json/.test(health.manifestError || ''))
        throw new Error('health manifestError 泄露路径：' + health.manifestError);
      const post = await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 11 }),
      });
      eq(post.status, 503);
      const body = await post.json();
      if (/secret|F:|attachments\.json/.test(body.error || ''))
        throw new Error('notes 503 泄露路径：' + body.error);
      if (fs.existsSync(path.join(deliv, 'notes', '11.md')))
        throw new Error('清单不可读时仍落盘了笔记');
    } finally {
      fs.readFileSync = origRead;
      console.error = origErr;
      if (s) await s.close();
    }
  });

  await ta('#6 经 HTTP：清单损坏时 health 报 ok:false + 原因，读接口 503 JSON，写接口 503，原文件不动', async () => quiet(async () => {
    const corrupt = JSON.stringify(GOOD).slice(0, 30);
    const s = await startServer(T, dir => {
      fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
      fs.writeFileSync(path.join(dir, 'attachments.json'), corrupt);
    });
    try {
      const h = await j(await fetch(s.base + '/api/agent/health'));
      eq(h.ok, false);
      if (!h.manifestError) throw new Error('health 未给出 manifestError');
      const sum = await fetch(s.base + '/api/attachments/summary');
      eq(sum.status, 503);
      if (!/^application\/json/.test(sum.headers.get('content-type') || '')) throw new Error('读接口错误应为 JSON');
      const one = await fetch(s.base + '/api/attachments?taskId=11');
      eq(one.status, 503);
      const post = await fetch(s.base + '/api/agent/attachments', { method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ taskId: 11, kind: 'link', url: 'https://example.com' }) });
      eq(post.status, 503);
      const up = await fetch(s.base + '/api/agent/files?taskId=11&name=a.txt', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: 'x' });
      eq(up.status, 503);
      eq(fs.readFileSync(path.join(s.dataDir, 'attachments.json'), 'utf8'), corrupt);
    } finally { await s.close(); }
  }));

  await ta('鉴权：回环免令牌；非回环 Host 必须带正确令牌', async () => {
    const s = await startServer(T);
    try {
      eq((await fetch(s.base + '/api/data')).status, 200);
      eq((await withHost(s.base, '/api/data', 'lxpsystem.example')).status, 401);
      eq((await withHost(s.base, '/api/data', 'lxpsystem.example', { Authorization: 'Bearer wrong' })).status, 401);
      eq((await withHost(s.base, '/api/data', 'lxpsystem.example', { Authorization: 'Bearer ' + TOKEN })).status, 200);
      eq((await withHost(s.base, '/api/agent/tasks?q=A', 'lxpsystem.example')).status, 401);
    } finally { await s.close(); }
  });

  await ta('#9 内容安全策略：每个响应都带 CSP，脚本只许同源；createApp({csp:false}) 可关闭', async () => {
    const s = await startServer(T);
    try {
      for (const p of ['/app/', '/app/src/main.js', '/app/src/boot-guard.js', '/app/vendor/three.min.js', '/api/health', '/api/data']) {
        const r = await fetch(s.base + p);
        const csp = r.headers.get('content-security-policy') || '';
        if (!/default-src 'self'/.test(csp)) throw new Error(p + ' 缺 default-src：' + csp);
        /* script-src 只许 'self' 加若干内容哈希（importmap）；不允许 unsafe-inline / unsafe-eval / 其它来源 */
        if (!/(^|;)\s*script-src 'self'( 'sha256-[A-Za-z0-9+/=]+')*\s*(;|$)/.test(csp)) throw new Error(p + ' 的 script-src 不是严格的同源：' + csp);
        if (!/object-src 'none'/.test(csp) || !/frame-ancestors 'self'/.test(csp)) throw new Error(p + ' 缺少基线指令：' + csp);
      }
      /* 页面里唯一的内联脚本是 importmap：CSP 必须恰好放行"当前 index.html 里那段内容"的哈希 */
      const html = await (await fetch(s.base + '/app/')).text();
      const csp = (await fetch(s.base + '/app/')).headers.get('content-security-policy') || '';
      const inline = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].filter(x => !/\bsrc=/.test(x[1]) && x[2].trim());
      eq(inline.length, 1);
      if (!/type="importmap"/.test(inline[0][1])) throw new Error('内联脚本只允许是 importmap');
      const { createHash } = await import('node:crypto');
      const want = "'sha256-" + createHash('sha256').update(inline[0][2], 'utf8').digest('base64') + "'";
      if (!csp.includes(want)) throw new Error('CSP 没有放行 index.html 当前的 importmap 哈希 ' + want);
      eq(/script-src[^;]*unsafe-inline/.test(csp), false);
    } finally { await s.close(); }
    const off = await startServer(T, null, { csp: false });
    try {
      const r = await fetch(off.base + '/app/');
      if (r.headers.get('content-security-policy')) throw new Error('csp:false 时不应带 CSP');
    } finally { await off.close(); }
  });

  await ta('服务端：自描述清单可读；未知路径统一 404 且不泄露路径', async () => {
    const s = await startServer(T);
    try {
      const desc = await j(await fetch(s.base + '/api/agent'));
      eq(Array.isArray(desc.endpoints) && desc.endpoints.length >= 10, true);
      const nf = await fetch(s.base + '/app/../../app/data/data.json');
      eq(nf.status, 404);
      if (/trees|schema/.test(await nf.text())) throw new Error('404 响应里出现了数据内容');
    } finally { await s.close(); }
  });

  await ta('#13 版本号单调前进：同一毫秒内再次写入、时钟回拨，都不会停在旧版本或倒退', async () => {
    const s = await startServer(T);
    const realNow = Date.now;
    try {
      Date.now = () => 1700000000000;                               /* 冻结「现在」 */
      const a = await (await put(s.base, doc('a'))).json();
      const b = await (await put(s.base, doc('b'), a.savedAt)).json();
      if (!(b.savedAt > a.savedAt)) throw new Error('同一毫秒内版本没有前进：' + a.savedAt + ' → ' + b.savedAt);
      Date.now = () => 1600000000000;                               /* 时钟回拨三年多 */
      const c = await (await put(s.base, doc('c'), b.savedAt)).json();
      if (!(c.savedAt > b.savedAt)) throw new Error('时钟回拨后版本倒退了：' + b.savedAt + ' → ' + c.savedAt);
      const d = await (await put(s.base, doc('d'), c.savedAt)).json();
      if (!(d.savedAt > c.savedAt)) throw new Error('回拨期间版本没有前进：' + c.savedAt + ' → ' + d.savedAt);
    } finally { Date.now = realNow; await s.close(); }
  });

  await ta('#13 整包写入做结构性校验：重复 id / 缺 id 拒收（400），空标题这类数据质量问题照常接收', async () => {
    const s = await startServer(T);
    try {
      const dup = doc('dup'); dup.trees[0].children = [{ id: 7, title: 'x', leaf: true }, { id: 7, title: 'y', leaf: true }];
      const r1 = await put(s.base, dup);
      eq(r1.status, 400);
      const j1 = await r1.json();
      eq(j1.error, 'invalid_document');
      if (!j1.issues.some(x => /id 重复/.test(x))) throw new Error('未报告重复 id');
      const noId = doc('noid'); noId.trees[0].children = [{ title: 'no id here' }];
      eq((await put(s.base, noId)).status, 400);
      const blank = doc('blank'); blank.trees[0].children = [{ id: 8, title: '', leaf: true }];
      eq((await put(s.base, blank)).status, 200);                  /* 服务端此前只看 schema 数字；现在坏档进不来，小瑕疵不卡同步 */
      eq((await j(await fetch(s.base + '/api/data'))).data.trees[0].children[0].title, '');
    } finally { await s.close(); }
  });

function dayStamp(n) { return new Date(Date.UTC(2026, 0, 1) + n * 86400000).toISOString().slice(0, 10); }
  await ta('#18 备份落到独立的 BACKUP_DIR，并按时间分级保留', async () => {
    const outside = T.tmp('backup-outside');
    /* 预置 45 天、每天 3 份的旧备份（2026-01-01 起） */
    for (let d = 0; d < 45; d++) for (let k = 0; k < 3; k++)
      fs.writeFileSync(path.join(outside, 'data-' + dayStamp(d) + 'T0' + k + '-00-00-000Z.json'), '{}');
    const s = await startServer(T, null, { backupDir: outside });
    try {
      const a = await (await put(s.base, doc('a'))).json();
      await put(s.base, doc('b'), a.savedAt);                      /* 第二次写入才会产生旧档备份并触发清理 */
      const files = fs.readdirSync(outside).filter(f => /^data-/.test(f)).sort();
      const fresh = files.filter(f => f > 'data-2026-03');         /* 这次写入产生的新备份 */
      if (!fresh.length) throw new Error('新备份没有落到 BACKUP_DIR');
      if (fs.existsSync(path.join(s.dataDir, 'backup', fresh[0]))) throw new Error('备份仍写到了数据目录里');
      /* 最近 20 份一个不少；最近 40 天内每天都还有备份；45 天前那一周也还留一份 */
      const all = files.slice();
      for (const f of all.slice(-20)) if (!fs.existsSync(path.join(outside, f))) throw new Error('最近 20 份被删：' + f);
      /* 每天留一份的窗口（最近 20 份 ≈ 一周 + 30 天）之内：每天都有备份；之外：每一周都还有备份 */
      for (let d = 12; d < 45; d++) {
        if (!files.some(f => f.indexOf(dayStamp(d) + 'T') > 0)) throw new Error(dayStamp(d) + ' 一份备份都没剩');
      }
      const weekOf = f => { const t = Date.parse(f.slice(5, 15) + 'T00:00:00Z'); const dow = (new Date(t).getUTCDay() + 6) % 7; return new Date(t - dow * 86400000).toISOString().slice(0, 10); };
      const weeks = new Set();
      for (let d = 0; d < 45; d++) weeks.add(weekOf('data-' + dayStamp(d) + 'T00-00-000Z.json'));
      const keptWeeks = new Set(files.map(weekOf));
      for (const w of weeks) if (!keptWeeks.has(w)) throw new Error('整周备份都没剩：' + w);
      if (files.length >= 136) throw new Error('分级清理没有生效：' + files.length + ' 份');
    } finally { await s.close(); }
  });

  await ta('#19 回环免令牌只对本机页面 / 本机脚本成立：带跨站来源头的请求即使来自 127.0.0.1 也要令牌', async () => {
    const s = await startServer(T);
    try {
      eq((await raw(s.base, '/api/data')).status, 200);                                         /* 本机脚本：不带来源头 */
      eq((await raw(s.base, '/api/data', { headers: { Origin: 'https://evil.example' } })).status, 401);
      eq((await raw(s.base, '/api/data', { headers: { 'Sec-Fetch-Site': 'cross-site' } })).status, 401);
      eq((await raw(s.base, '/api/data', { headers: { Origin: 'http://127.0.0.1:8081', 'Sec-Fetch-Site': 'same-origin' } })).status, 200);   /* 本机页面 */
      eq((await raw(s.base, '/api/data', { headers: { Origin: 'http://localhost:5173', 'Sec-Fetch-Site': 'same-site' } })).status, 200);      /* 本机另一个端口 */
      eq((await raw(s.base, '/api/data', { headers: { Origin: 'https://evil.example', Authorization: 'Bearer ' + TOKEN } })).status, 200);     /* 令牌对了，来源不限 */
    } finally { await s.close(); }
  });

  await ta('#19 只读令牌（READ_TOKEN）：GET 可用，写接口 403；错令牌 401', async () => {
    const s = await startServer(T, dir => fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC)), { readToken: 'ro-token' });
    try {
      const H = { Host: 'lxpsystem.example', Authorization: 'Bearer ro-token' };                    /* 走需要令牌的路径 */
      eq((await withHost(s.base, '/api/data', 'lxpsystem.example', { Authorization: 'Bearer ro-token' })).status, 200);
      const post = await raw(s.base, '/api/agent/attachments', { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, H),
        body: { taskId: 11, kind: 'link', url: 'https://example.com' } });
      eq(post.status, 403);
      eq(JSON.parse(post.body).error, 'read_only_token');
      eq((await withHost(s.base, '/api/data', 'lxpsystem.example', { Authorization: 'Bearer nope' })).status, 401);
    } finally { await s.close(); }
  });

  await ta('远程/只读令牌：GET /api/notes 与 /api/agent/health 不返回服务器绝对路径（本机保留）', async () => {
    const deliv = T.tmp('delivRemoteRedact');
    const s = await startServer(T, dir => {
      fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
      fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    }, { deliverablesRoot: deliv, readToken: 'ro-token' });
    try {
      const created = await j(await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: 11 }),
      }));
      const file = path.join(deliv, 'notes', '11.md');
      eq(created.absPath, file);
      const localRead = await j(await fetch(s.base + '/api/notes?taskId=11'));
      eq(localRead.absPath, file);
      const localHealth = await j(await fetch(s.base + '/api/agent/health'));
      eq(localHealth.filesDir, path.join(s.dataDir, 'files'));
      eq(localHealth.deliverablesRoot, path.resolve(deliv));
      eq(localHealth.manifestFile, path.join(s.dataDir, 'attachments.json'));
      /* 远程 READ_TOKEN：GET /api/notes 不返回 absPath */
      const remoteReadRes = await withHost(s.base, '/api/notes?taskId=11', 'lxpsystem.example', {
        Authorization: 'Bearer ro-token',
      });
      eq(remoteReadRes.status, 200);
      const remoteRead = JSON.parse(remoteReadRes.body);
      if ('absPath' in remoteRead) throw new Error('远程只读令牌 GET /api/notes 仍返回 absPath');
      if (remoteReadRes.body.includes(deliv)) throw new Error('远程只读令牌 GET /api/notes 泄露绝对路径');
      eq(remoteRead.relPath, 'notes/11.md');
      if (!remoteRead.text.includes('# E1 task')) throw new Error('远程只读令牌读取笔记正文不对');
      /* 远程 READ_TOKEN：/api/agent/health 不返回目录/清单绝对路径 */
      const remoteHealthRes = await withHost(s.base, '/api/agent/health', 'lxpsystem.example', {
        Authorization: 'Bearer ro-token',
      });
      eq(remoteHealthRes.status, 200);
      const remoteHealth = JSON.parse(remoteHealthRes.body);
      for (const k of ['filesDir', 'deliverablesRoot', 'manifestFile']) {
        if (k in remoteHealth) throw new Error('远程只读令牌 health 仍返回 ' + k);
      }
      if (remoteHealthRes.body.includes(deliv) || remoteHealthRes.body.includes(s.dataDir))
        throw new Error('远程只读令牌 health 泄露绝对路径');
      eq(remoteHealth.ok, true);
      /* 本机带 READ_TOKEN 也按只读令牌隐藏路径 */
      const localRo = await j(await fetch(s.base + '/api/notes?taskId=11', {
        headers: { Authorization: 'Bearer ro-token' },
      }));
      if ('absPath' in localRo) throw new Error('READ_TOKEN 调用仍返回 absPath');
      /* 远程完整 TOKEN 同样不返回绝对路径（G-09 远程不返回绝对路径） */
      const remoteFullRes = await withHost(s.base, '/api/notes?taskId=11', 'lxpsystem.example', {
        Authorization: 'Bearer ' + TOKEN,
      });
      eq(remoteFullRes.status, 200);
      if ('absPath' in JSON.parse(remoteFullRes.body))
        throw new Error('远程完整令牌 GET /api/notes 仍返回 absPath');
      const remoteFullHealth = await withHost(s.base, '/api/agent/health', 'lxpsystem.example', {
        Authorization: 'Bearer ' + TOKEN,
      });
      eq(remoteFullHealth.status, 200);
      if ('filesDir' in JSON.parse(remoteFullHealth.body))
        throw new Error('远程完整令牌 health 仍返回 filesDir');
      /* 远程完整 TOKEN POST /api/agent/notes 同样不返回 absPath */
      const remotePost = await raw(s.base, '/api/agent/notes', {
        method: 'POST',
        headers: { Host: 'lxpsystem.example', Authorization: 'Bearer ' + TOKEN },
        body: { taskId: 11 },
      });
      eq(remotePost.status, 200);
      const remotePostBody = JSON.parse(remotePost.body);
      if ('absPath' in remotePostBody) throw new Error('远程 POST /api/agent/notes 仍返回 absPath');
      if (remotePost.body.includes(deliv)) throw new Error('远程 POST /api/agent/notes 泄露绝对路径');
      eq(remotePostBody.relPath, 'notes/11.md');
      /* 本机 POST 保留 absPath 供 app/ZCODE 使用 */
      const localPost = await j(await fetch(s.base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: 11 }),
      }));
      eq(localPost.absPath, file);
    } finally { await s.close(); }
  });

  await ta('#18 健康检查反映真实状态：附件清单不可读 → ok:false（状态码仍 200，且不泄露服务器路径）', async () => quiet(async () => {
    const s = await startServer(T, dir => {
      fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
      fs.writeFileSync(path.join(dir, 'attachments.json'), '{broken');
    });
    try {
      const r = await fetch(s.base + '/api/health');
      eq(r.status, 200);
      const h = await r.json();
      eq([h.ok, h.dataDirWritable, h.manifestReadable], [false, true, false]);
      if (JSON.stringify(h).indexOf(s.dataDir) >= 0) throw new Error('健康检查泄露了服务器路径');
      const good = await startServer(T);
      try { const g = await (await fetch(good.base + '/api/health')).json(); eq([g.ok, g.dataDirWritable, g.manifestReadable], [true, true, true]); }
      finally { await good.close(); }
    } finally { await s.close(); }
  }));
}

/* 门禁稳定性：本机回环随机端口上偶发 undici 连接层 TypeError: fetch failed（非应用响应）；
   只对传输层失败做短延迟重试，避免 suite-server 首个 fetch 偶发把 run.mjs 的退出码打成 1。 */
export async function run(T) {
  const origFetch = globalThis.fetch;
  if (typeof origFetch === 'function') globalThis.fetch = createRetryFetch(origFetch);
  try {
    await runInner(T);
  } finally {
    if (origFetch === undefined) delete globalThis.fetch;
    else globalThis.fetch = origFetch;
  }
}
