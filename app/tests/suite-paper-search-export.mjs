/* 切片 3 测试套件（二）：搜索索引 / 单篇导出 / 权限 T-167..T-177、T-181、T-184。
   隔离铁律：服务监听 127.0.0.1 随机端口，全部写入在 T.tmp() 临时目录；ZIP 校验只用测试独立实现
   （helpers-paper-mig.mjs 的 unzipStoreIndependent / independentCrc32，不 import 生产 crc32）；
   本文件源码不出现真实 Zotero 端口数字串、不出现外部解释器调用。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  startIsolatedServer,
  makeTestPdf,
  unzipStoreIndependent,
  independentCrc32,
  repoFile,
  runNode,
  sleep,
} from './helpers-paper-mig.mjs';
import { withFakeBrowser, mkRes, deferred, drain, makePaper } from './helpers-paper-ui.mjs';
import {
  assertApiError, makeFetchMock, crossrefResponse, makeAtomXml, makePdfResponse,
} from './suite-paper-metadata.mjs';
import { _internalFormat } from '../paper-library-store.js';
import { buildZip } from '../paper-zip.js';

let domImportSeq = 0;

function must(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eqj(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((msg || '') + ' 期望 ' + sb + ' 实得 ' + sa);
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + ' 期望 ' + JSON.stringify(b) + ' 实得 ' + JSON.stringify(a));
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function dirNames(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
  } catch (_) { return []; }
}
function sortedIds(papers) {
  return (papers || []).map(function (p) { return p.id; }).sort();
}
async function waitUntil(pred, label, timeoutMs) {
  const end = Date.now() + (timeoutMs || 5000);
  let lastErr = null;
  while (Date.now() < end) {
    try { const v = await pred(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(25);
  }
  if (lastErr) throw lastErr;
  throw new Error('waitFor 超时（' + (label || '') + '）');
}

async function req(base, pathname, opts) {
  const o = opts || {};
  const init = { method: o.method || 'GET', headers: Object.assign({}, o.headers || {}) };
  if (o.json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(o.json);
  }
  if (o.raw !== undefined) {
    if (o.contentType) init.headers['Content-Type'] = o.contentType;
    init.body = o.raw;
  }
  if (o.token) init.headers.Authorization = 'Bearer ' + o.token;
  const r = await fetch(base + pathname, init);
  const buf = Buffer.from(await r.arrayBuffer());
  const text = buf.toString('utf8');
  let body = null;
  try { body = JSON.parse(text); } catch (_) {}
  return { status: r.status, headers: r.headers, buf, text, body };
}
async function createPaper(base, data) {
  const r = await req(base, '/api/paper-library/papers', { method: 'POST', json: data || {} });
  if (r.status !== 201) throw new Error('createPaper 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function uploadPdf(base, paperId, pdfBuf) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/pdf', {
    method: 'POST', raw: pdfBuf, contentType: 'application/pdf',
  });
  if (r.status !== 201) throw new Error('uploadPdf 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body;
}
async function createNoteRaw(base, paperId, payload) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/notes', {
    method: 'POST', json: payload || {},
  });
  if (r.status !== 201) throw new Error('createNote 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.note;
}

function inspectZipIndependent(buf) {
  const map = unzipStoreIndependent(buf);
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  must(eocd >= 0, '缺 EOCD 签名');
  const totalEntries = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  eq(cdOff + cdSize, eocd, '中央目录范围应恰好到 EOCD');
  const names = [];
  let pos = cdOff;
  for (let i = 0; i < totalEntries; i++) {
    must(pos + 46 <= eocd, '中央目录越界');
    must(buf.readUInt32LE(pos) === 0x02014b50, '中央目录签名非法');
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    must(buf.readUInt32LE(localOff) === 0x04034b50, '本地头签名非法：' + name);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    must(buf.subarray(localOff + 30, localOff + 30 + lNameLen).toString('utf8') === name,
      '本地头与中央目录文件名不一致：' + name);
    const lCrc = buf.readUInt32LE(localOff + 14);
    const lCompSize = buf.readUInt32LE(localOff + 18);
    const lUncompSize = buf.readUInt32LE(localOff + 22);
    must(lCrc === crc && lCompSize === compSize && lUncompSize === uncompSize,
      '本地头与中央目录 CRC/大小不一致：' + name);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const data = buf.subarray(dataStart, dataStart + compSize);
    eq(data.length, compSize, '压缩数据长度越界：' + name);
    eq(data.length, uncompSize, 'STORE 未压缩长度应一致：' + name);
    eq(independentCrc32(data), crc >>> 0, 'CRC32 重算不匹配：' + name);
    must(!name.split('/').includes('..') && !name.startsWith('/') && !name.includes('\\'),
      '条目名不得含 Zip Slip 片段：' + name);
    must(map.has(name), '独立解包应含条目：' + name);
    names.push(name);
  }
  eq(pos, eocd, '中央目录末尾应等于 EOCD 起点');
  eq(names.length, map.size, '中央目录项数应等于解包条目数');
  return { names, map };
}

export async function run(T) {
  const ta = T.ta;
  const tmp = T.tmp;

  /* ================= T-167 ================= */
  await ta('T-167 状态/PDF 状态/多标签/关键词组合筛选与分页兼容', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const p1 = await createPaper(srv.base, { title: 'Filter Alpha', tags: ['ml', 'ntk'] });
      const p2 = await createPaper(srv.base, { title: 'Filter Beta', status: 'reading', tags: ['ml'] });
      const p3 = await createPaper(srv.base, { title: 'Filter Gamma', status: 'read', tags: ['physics'] });
      await uploadPdf(srv.base, p3.id, makeTestPdf(1, { marker: '167a' }));
      const p4 = await createPaper(srv.base, { title: 'Filter Delta', status: 'skipped', tags: ['ml', 'ntk'] });
      await uploadPdf(srv.base, p4.id, makeTestPdf(1, { marker: '167b' }));
      const p5 = await createPaper(srv.base, { title: 'Keyword UniqueWord', status: 'reading', tags: ['ml'] });

      const rStatus = await req(srv.base, '/api/paper-library/papers?status=reading');
      must(rStatus.status === 200, 'papers?status 应 200');
      eqj(sortedIds(rStatus.body.papers), sortedIds([p2, p5]), 'status=reading 命中');

      const rReadReady = await req(srv.base, '/api/paper-library/search?status=read&pdfStatus=ready');
      must(rReadReady.status === 200, 'search 空 q 过滤应 200');
      eqj(sortedIds(rReadReady.body.papers), [p3.id], 'status=read&pdfStatus=ready 命中');
      must(typeof rReadReady.body.total === 'number' && rReadReady.body.total === 1, '空 q /search 应含 total');
      for (const p of rReadReady.body.papers) {
        must(!Object.prototype.hasOwnProperty.call(p, 'matchedIn'), '空 q /search 元素不应含 matchedIn');
        must(!Object.prototype.hasOwnProperty.call(p, 'snippets'), '空 q /search 元素不应含 snippets');
      }

      const rKw = await req(srv.base, '/api/paper-library/search?q=UniqueWord&status=reading');
      must(rKw.status === 200, '关键词+状态应 200');
      eqj(sortedIds(rKw.body.papers), [p5.id], 'UniqueWord + status=reading 命中');
      must(Array.isArray(rKw.body.papers[0].matchedIn) && rKw.body.papers[0].matchedIn.includes('title'),
        '非空 q 命中应含 matchedIn:title');

      const rTagA = await req(srv.base, '/api/paper-library/search?tag=ml&tag=ntk');
      const rTagB = await req(srv.base, '/api/paper-library/search?tag=ml,ntk');
      must(rTagA.status === 200 && rTagB.status === 200, '多标签搜索应 200');
      eqj(sortedIds(rTagA.body.papers), sortedIds([p1, p4]), 'tag=ml&tag=ntk AND 命中');
      eqj(sortedIds(rTagB.body.papers), sortedIds([p1, p4]), 'tag=ml,ntk 与重复参数同结果');

      const rAll = await req(srv.base, '/api/paper-library/search');
      must(rAll.status === 200 && Array.isArray(rAll.body.papers), '空 q /search 应返回 papers 数组');
      must(rAll.body.total === 5, '空 q /search total 应为 5，实得 ' + rAll.body.total);
      for (const p of rAll.body.papers) {
        must(!Object.prototype.hasOwnProperty.call(p, 'matchedIn') &&
          !Object.prototype.hasOwnProperty.call(p, 'snippets'), '空 q /search 不应附加 matchedIn/snippets');
      }

      // 分页：limit=2，空 cursor 首页 + nextCursor 逐页收集
      const seen = new Set();
      let cursor = '';
      let pages = 0;
      while (pages < 5) {
        const url = '/api/paper-library/papers?limit=2' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '&cursor=');
        const r = await req(srv.base, url);
        must(r.status === 200, '分页请求应 200，实得 ' + r.status + ' ' + r.text);
        must(r.body.total === 5, '分页 total 应为 5');
        must(Array.isArray(r.body.papers) && r.body.papers.length <= 2, '每页最多 2 条');
        for (const p of r.body.papers) {
          must(!seen.has(p.id), '分页不应重复：' + p.id);
          seen.add(p.id);
        }
        pages++;
        if (!r.body.nextCursor) break;
        cursor = r.body.nextCursor;
      }
      eq(seen.size, 5, '分页应覆盖全部 5 篇');
      must(pages === 3, '5 篇 limit=2 应 3 页，实得 ' + pages);

      await assertApiError(await req(srv.base, '/api/paper-library/search?q=UniqueWord&scope=bad'),
        422, 'invalid_scope');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-168 ================= */
  await ta('T-168 笔记正文搜索、片段定位字段与 scope 三种模式', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const p1 = await createPaper(srv.base, { title: 'MetaOnlyWord Paper', url: 'https://example.org/168/p1' });
      const p2 = await createPaper(srv.base, { title: 'Note Kernel Paper' });
      await uploadPdf(srv.base, p2.id, makeTestPdf(1, { marker: '168' }));
      const n1 = await createNoteRaw(srv.base, p2.id, {
        anchor: { page: 1, quote: 'kernel quote' },
        body: 'We use ScatteringKernel here and <script>alert(1)</script>',
      });
      const p3 = await createPaper(srv.base, { title: 'Unrelated Paper', url: 'https://example.org/168/p3' });

      const rAll = await req(srv.base, '/api/paper-library/search?q=ScatteringKernel&scope=all');
      must(rAll.status === 200 && rAll.body && Array.isArray(rAll.body.papers), 'scope=all 应 200');
      const hitAll = rAll.body.papers.find(function (p) { return p.id === p2.id; });
      must(!!hitAll, 'scope=all 应命中 P2');
      must(Array.isArray(hitAll.matchedIn) && hitAll.matchedIn.includes('note'), 'matchedIn 应含 note');
      must(Array.isArray(hitAll.snippets) && hitAll.snippets.length >= 1, '应有 snippets');
      const ns = hitAll.snippets.find(function (s) { return s.noteId === n1.id; });
      must(ns && typeof ns.text === 'string' && ns.text.includes('ScatteringKernel'), 'note snippet 应含关键词');
      must(Array.from(ns.text).length <= 160, 'snippet 长度应 ≤160，实得 ' + Array.from(ns.text).length);
      must(!rAll.body.papers.some(function (p) { return p.id === p1.id || p.id === p3.id; }),
        '不应命中无关论文 P1/P3');

      const rNote = await req(srv.base, '/api/paper-library/search?q=ScatteringKernel&scope=note');
      must(rNote.status === 200, 'scope=note 应 200');
      const hitNote = rNote.body.papers.find(function (p) { return p.id === p2.id; });
      must(!!hitNote && hitNote.matchedIn.includes('note') &&
        hitNote.snippets.some(function (s) { return s.noteId === n1.id; }), 'scope=note 应命中 P2 笔记');

      const rMeta = await req(srv.base, '/api/paper-library/search?q=ScatteringKernel&scope=meta');
      must(rMeta.status === 200 && !rMeta.body.papers.some(function (p) { return p.id === p2.id; }),
        'scope=meta 不应因笔记正文命中 P2');

      const rMAll = await req(srv.base, '/api/paper-library/search?q=MetaOnlyWord');
      must(rMAll.status === 200, 'MetaOnlyWord 默认 scope 应 200');
      const hitMeta = rMAll.body.papers.find(function (p) { return p.id === p1.id; });
      must(!!hitMeta, 'meta/all 应命中 P1 标题');
      must(hitMeta.matchedIn.includes('title') && hitMeta.snippets.length >= 1, '标题命中应 matchedIn:title 且有 snippet');

      const rMNote = await req(srv.base, '/api/paper-library/search?q=MetaOnlyWord&scope=note');
      must(rMNote.status === 200 && !rMNote.body.papers.some(function (p) { return p.id === p1.id; }),
        'scope=note 不应命中仅标题含词的 P1');

      const parsed = JSON.parse(rAll.text);
      must(Array.isArray(parsed.papers) && parsed.total === parsed.papers.length, '响应应为可解析 JSON');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-169 ================= */
  await ta('T-169 软删内容不泄露到搜索与前端 textContent 渲染', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const pA = await createPaper(srv.base, { title: 'Leak Note Paper', url: 'https://example.org/169/a' });
      const nDel = await createNoteRaw(srv.base, pA.id, { body: 'DeletedSecretWord hidden text' });
      const nXss = await createNoteRaw(srv.base, pA.id, {
        body: '<img src=x onerror="window.__xss=1">UniqueImgWord',
      });
      let r = await req(srv.base, '/api/paper-library/search?q=DeletedSecretWord&scope=note');
      must(r.status === 200 && r.body.papers.some(function (p) { return p.id === pA.id; }), '软删前应命中');
      let hit = r.body.papers.find(function (p) { return p.id === pA.id; });
      must(hit.snippets.some(function (x) { return x.noteId === nDel.id && String(x.text).includes('DeletedSecretWord'); }),
        '软删前 snippet 应含 DeletedSecretWord');
      const del = await req(srv.base, '/api/paper-library/notes/' + nDel.id, {
        method: 'DELETE', json: { baseUpdatedAt: nDel.updatedAt },
      });
      must(del.status === 200, 'DELETE 笔记应 200，实得 ' + del.status + ' ' + del.text);
      r = await req(srv.base, '/api/paper-library/search?q=DeletedSecretWord&scope=note');
      must(r.status === 200, '软删后搜索应 200');
      must(!r.body.papers.some(function (p) { return p.id === pA.id; }), '软删笔记正文不应被搜到');
      if (r.body.papers.length) {
        must(!r.body.papers.some(function (p) {
          return (p.snippets || []).some(function (x) { return String(x.text).includes('DeletedSecretWord'); });
        }), '软删笔记不得出现在 snippets');
      }
      const restore = await req(srv.base, '/api/paper-library/notes/' + nDel.id + '/restore', { method: 'POST' });
      must(restore.status === 200, '恢复笔记应 200，实得 ' + restore.status + ' ' + restore.text);
      r = await req(srv.base, '/api/paper-library/search?q=DeletedSecretWord&scope=note');
      must(r.status === 200 && r.body.papers.some(function (p) { return p.id === pA.id; }), '恢复笔记后应重新命中');

      const pB = await createPaper(srv.base, { title: 'PaperSecretWord hidden title', url: 'https://example.org/169/b' });
      let rb = await req(srv.base, '/api/paper-library/search?q=PaperSecretWord');
      must(rb.status === 200 && rb.body.papers.some(function (p) { return p.id === pB.id; }), '软删前应命中整篇论文');
      const delP = await req(srv.base, '/api/paper-library/papers/' + pB.id, {
        method: 'DELETE', json: { baseUpdatedAt: pB.updatedAt },
      });
      must(delP.status === 200, '软删论文应 200');
      rb = await req(srv.base, '/api/paper-library/search?q=PaperSecretWord');
      must(rb.status === 200 && !rb.body.papers.some(function (p) { return p.id === pB.id; }),
        '软删整篇不应再被搜到');

      const rx = await req(srv.base, '/api/paper-library/search?q=UniqueImgWord&scope=note');
      must(rx.status === 200 && rx.body.papers.some(function (p) { return p.id === pA.id; }), '活跃笔记应命中');
      const hx = rx.body.papers.find(function (p) { return p.id === pA.id; });
      const snx = hx.snippets.find(function (x) { return x.noteId === nXss.id; });
      must(snx && typeof snx.text === 'string' && snx.text.includes('UniqueImgWord') && snx.text.includes('<img'),
        '服务端 snippet 应原样返回字面文本供前端 textContent 渲染');
      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
    /* 浏览器桩：片段节点只用 textContent 渲染，字面 <img> 不解析不执行 */
    const xssSnip = '<img src=x onerror="window.__xss=1">UniqueImgWord';
    const fetches = [];
    function fetchImpl(url, init) {
      const u = String(url);
      fetches.push({ url: u, method: String(init && init.method || 'GET').toUpperCase() });
      const pathname = u.split('?')[0];
      if (pathname === '/api/paper-library/search') {
        return Promise.resolve(mkRes({
          papers: [{
            id: 'p_xss-169', title: 'XSS Snippet Paper', status: 'unread', pdfStatus: 'ready', tags: [],
            snippets: [{ noteId: 'pn_xss-169', field: 'note', text: xssSnip }],
          }],
          total: 1,
        }));
      }
      if (pathname === '/api/paper-library/papers') {
        return Promise.resolve(mkRes({ papers: [], total: 0 }));
      }
      return Promise.resolve(mkRes({ error: 'not found' }, 404));
    }
    await withFakeBrowser(async function (b) {
      const slot = b.doc.createElement('div');
      slot.dataset.paperId = 'p_xss-169';
      const mod = await import('../src/paper-library.js?dom169=' + (++domImportSeq));
      mod.openLibrary();
      const libEl = b.body._children.find(function (c) { return c.className === 'plb-overlay'; });
      must(!!libEl, '文献库浮层未创建');
      const list = libEl.querySelector('#plbList');
      const searchInput = libEl.querySelector('#plbSearch');
      list.querySelectorAll = function (sel) {
        if (sel === '.plb-snippets') return [slot];
        return [];
      };
      searchInput.value = 'UniqueImgWord';
      searchInput.oninput();
      await waitUntil(function () {
        return fetches.some(function (f) { return f.url.indexOf('/api/paper-library/search') === 0; });
      }, '防抖后应发 /search 请求');
      must(fetches.some(function (f) { return f.url.indexOf('/api/paper-library/search?q=UniqueImgWord') === 0; }),
        '搜索请求应带 q=UniqueImgWord：' + JSON.stringify(fetches.map(function (f) { return f.url; })));
      await waitUntil(function () {
        return (slot._children || []).some(function (c) { return c.className === 'plb-snippet'; });
      }, 'snippets 槽应渲染 .plb-snippet 节点');
      const node = slot._children.find(function (c) { return c.className === 'plb-snippet'; });
      must(node.textContent.indexOf('<img') >= 0, '片段节点 textContent 应含字面 <img');
      must(node.textContent.indexOf('UniqueImgWord') >= 0, '片段节点 textContent 应含匹配词');
      eq(node.dataset.noteId, 'pn_xss-169', '片段节点应带 data-note-id');
      eq(slot.querySelectorAll('img,script').length, 0, '槽内不得出现 img/script 元素');
      must(b.win.__xss === undefined, '不得执行注入脚本');
      must(b.createdTags.every(function (t) {
        const tl = String(t).toLowerCase();
        return tl !== 'img' && tl !== 'script';
      }), 'createdTags 不应含 img/script：' + JSON.stringify(b.createdTags));
      const opened = [];
      /* 2026-12-27 切片 9 契约修订（0A D-71） */
      /* 2026-12-27 切片 9 DC9-1 按论文复用窗口，0A D-71 留痕 */
      const rw = {
        closed: false,
        focuses: 0,
        replaced: [],
        location: {
          href: 'about:blank',
          hash: '',
          replace(u) { rw.replaced.push(u); rw.location.href = u; },
        },
        focus() { rw.focuses += 1; },
        close() { rw.closed = true; },
      };
      b.win.open = function (url, target) { opened.push([url, target]); return rw; };
      node.onclick({ stopPropagation: function () {} });
      eq(opened.length, 1, '点击带 noteId 片段应先按窗口名探测');
      /* 2026-12-27 切片 9 契约修订（0A D-71）：夹具 id 同步改为符合 /^p_[A-Za-z0-9-]+$/ 的 p_xss-169 / pn_xss-169 */
      eqj(opened[0], ['', 'lxp-reader-p_xss-169'], '探测目标名为 lxp-reader-<paperId>');
      eqj(rw.replaced, ['/reader?paper=p_xss-169&note=pn_xss-169'], '片段点击 location.replace 到 /reader?paper=&note=');
    }, { fetch: fetchImpl });
    const plSrc = fs.readFileSync(repoFile('app/src/paper-library.js'), 'utf8');
    const bi = plSrc.indexOf('function buildSnippetNode');
    must(bi >= 0, 'paper-library.js 应有 buildSnippetNode');
    const bj = plSrc.indexOf('\nfunction renderSnippetSlots', bi);
    must(bj > bi, 'buildSnippetNode 后应紧跟 renderSnippetSlots');
    const bodySrc = plSrc.slice(bi, bj);
    must(bodySrc.indexOf('innerHTML') < 0, 'buildSnippetNode 函数体不得使用 innerHTML');
  });

  /* ================= T-170 ================= */
  await ta('T-170 多词 AND 与 matchedIn 归类准确性', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const pa = await createPaper(srv.base, { title: 'Paper One', url: 'https://example.org/170/a' });
      const pb = await createPaper(srv.base, { title: 'Paper Two', url: 'https://example.org/170/b' });
      const pc = await createPaper(srv.base, { title: 'Paper Three', url: 'https://example.org/170/c' });
      const pd = await createPaper(srv.base, { title: 'Paper Four' });
      await uploadPdf(srv.base, pd.id, makeTestPdf(1, { marker: '170' }));
      await createNoteRaw(srv.base, pa.id, { body: 'alpha only here' });
      await createNoteRaw(srv.base, pb.id, { body: 'beta only here' });
      await createNoteRaw(srv.base, pc.id, { body: 'alpha and beta together' });
      const nd = await createNoteRaw(srv.base, pd.id, {
        anchor: { page: 1, quote: 'gamma delta' },
        body: 'payload only',
      });
      let r = await req(srv.base, '/api/paper-library/search?q=' + encodeURIComponent('alpha beta'));
      must(r.status === 200, 'alpha beta 搜索应 200');
      eq(r.body.papers.length, 1, 'alpha beta 应仅命中 1 篇');
      eq(r.body.papers[0].id, pc.id, 'alpha beta 应命中 P_C');
      must(r.body.papers[0].matchedIn.includes('note'), 'P_C matchedIn 应含 note');
      r = await req(srv.base, '/api/paper-library/search?q=gamma&scope=note');
      must(r.status === 200, 'gamma 搜索应 200');
      eq(r.body.papers.length, 1, 'gamma 应仅命中 P_D');
      eq(r.body.papers[0].id, pd.id, 'gamma 应命中 P_D');
      must(r.body.papers[0].matchedIn.includes('note'), 'gamma matchedIn 应含 note');
      must(r.body.papers[0].snippets.some(function (s) {
        return s.noteId === nd.id && String(s.text).includes('gamma');
      }), 'gamma snippet 应来自锚点 quote');
      r = await req(srv.base, '/api/paper-library/search?q=' + encodeURIComponent('alpha gamma'));
      must(r.status === 200, 'alpha gamma 搜索应 200');
      eq(r.body.papers.length, 0, 'alpha gamma 不得跨篇跨笔记拼接命中');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-171 ================= */
  await ta('T-171 写后索引增量同步：新建/改正文/软删/恢复立即反映到搜索', async () => {
    let srv = null, srv2 = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, { title: 'Incremental Index Paper', url: 'https://example.org/171' });
      let r = await req(srv.base, '/api/paper-library/search?q=FreshToken1');
      must(r.status === 200 && r.body.papers.length === 0, '初始不应命中 FreshToken1');
      const c = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/notes', {
        method: 'POST', json: { body: 'first FreshToken1 text' },
      });
      must(c.status === 201, '新建笔记应 201，实得 ' + c.status + ' ' + c.text);
      const noteId = c.body.note.id;
      r = await req(srv.base, '/api/paper-library/search?q=FreshToken1');
      must(r.status === 200 && r.body.papers.some(function (p) { return p.id === paper.id; }),
        '新建笔记后应立即命中 FreshToken1');
      must(r.body.papers.find(function (p) { return p.id === paper.id; }).snippets
        .some(function (s) { return String(s.text).includes('FreshToken1'); }), '新建后 snippet 应含词');
      const p = await req(srv.base, '/api/paper-library/notes/' + noteId, {
        method: 'PATCH',
        json: {
          body: 'second FreshToken2 text',
          baseUpdatedAt: c.body.note.updatedAt,
          baseContentHash: c.body.note.contentHash,
        },
      });
      must(p.status === 200, 'PATCH 笔记应 200，实得 ' + p.status + ' ' + p.text);
      const updatedNote = p.body.note;
      r = await req(srv.base, '/api/paper-library/search?q=FreshToken1');
      must(r.status === 200 && !r.body.papers.some(function (x) { return x.id === paper.id; }),
        '改正文后旧词不应命中');
      r = await req(srv.base, '/api/paper-library/search?q=FreshToken2');
      must(r.status === 200 && r.body.papers.some(function (x) { return x.id === paper.id; }),
        '改正文后新词应命中');
      const d = await req(srv.base, '/api/paper-library/notes/' + noteId, {
        method: 'DELETE', json: { baseUpdatedAt: updatedNote.updatedAt },
      });
      must(d.status === 200, '软删笔记应 200');
      r = await req(srv.base, '/api/paper-library/search?q=FreshToken2');
      must(r.status === 200 && r.body.papers.length === 0, '软删后不应命中 FreshToken2');
      const rs = await req(srv.base, '/api/paper-library/notes/' + noteId + '/restore', { method: 'POST' });
      must(rs.status === 200, '恢复笔记应 200');
      r = await req(srv.base, '/api/paper-library/search?q=FreshToken2');
      must(r.status === 200 && r.body.papers.some(function (x) { return x.id === paper.id; }),
        '恢复后应重新命中 FreshToken2');
      const root = srv.root;
      await srv.close();
      srv = null;
      srv2 = await startIsolatedServer(T, { root: root, dataDir: tmp('mig-data-171b') });
      r = await req(srv2.base, '/api/paper-library/search?q=FreshToken2');
      must(r.status === 200 && r.body.papers.some(function (x) { return x.id === paper.id; }),
        '同一 root 新起服务首次查询应命中（惰性首建）');
      /* 回归：绕过 API 原地改写既有 .md（notes/ 目录 mtime 不变）也应自动刷新索引 */
      const notePath = path.join(srv2.root, 'papers', paper.id, 'notes', noteId + '.md');
      const beforeRaw = fs.readFileSync(notePath, 'utf8');
      must(beforeRaw.includes('second FreshToken2 text'), '夹具笔记文件应含旧正文');
      const beforeStat = fs.statSync(notePath);
      const rewritten = beforeRaw.replace('second FreshToken2 text', 'externally rewritten FreshToken3 text');
      must(rewritten !== beforeRaw, '夹具应实际改写正文');
      fs.writeFileSync(notePath, rewritten);
      const afterStat = fs.statSync(notePath);
      must(afterStat.size !== beforeStat.size || afterStat.mtimeMs !== beforeStat.mtimeMs,
        '外部原地改写应改变文件 size 或 mtime');
      r = await req(srv2.base, '/api/paper-library/search?q=FreshToken2');
      must(r.status === 200 && !r.body.papers.some(function (x) { return x.id === paper.id; }),
        '外部原地改写后旧词不应再命中（不调用 reindex）');
      r = await req(srv2.base, '/api/paper-library/search?q=FreshToken3');
      must(r.status === 200 && r.body.papers.some(function (x) { return x.id === paper.id; }),
        '外部原地改写后新词应立即命中（不调用 reindex）');
      const delRaw = fs.readFileSync(notePath, 'utf8');
      must(/\ndeletedAt: null(\r?\n)/.test(delRaw), '夹具笔记 front matter 应含 deletedAt: null');
      fs.writeFileSync(notePath,
        delRaw.replace(/\ndeletedAt: null(\r?\n)/, '\ndeletedAt: 2026-12-26T00:00:00.000Z$1'));
      r = await req(srv2.base, '/api/paper-library/search?q=FreshToken3');
      must(r.status === 200 && !r.body.papers.some(function (x) { return x.id === paper.id; }),
        '外部把 front matter 改成软删后笔记不应再被搜到（不调用 reindex）');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
      try { if (srv2) await srv2.close(); } catch (_) {}
    }
  });

  /* ================= T-172 ================= */
  await ta('T-172 POST /search/reindex 返回统计与坏笔记容错、不隔离文件', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { readToken: 'ro-172' });
      const papers = [];
      for (let i = 0; i < 3; i++) {
        papers.push(await createPaper(srv.base, { title: 'Reindex Paper ' + i, url: 'https://example.org/172/' + i }));
      }
      const plan = [3, 2, 2];
      let normalCount = 0;
      for (let i = 0; i < 3; i++) {
        for (let j = 0; j < plan[i]; j++) {
          normalCount++;
          await createNoteRaw(srv.base, papers[i].id, { body: 'NormalToken172 searchable note ' + i + ' ' + j });
        }
      }
      eq(normalCount, 7, '夹具应 7 条正常笔记');
      const badPath = path.join(srv.root, 'papers', papers[0].id, 'notes', 'pn_bad.md');
      const badBytes = Buffer.from('---\n: broken front matter\nBadFrontMatterSecret172\n', 'utf8');
      fs.writeFileSync(badPath, badBytes);
      const r1 = await req(srv.base, '/api/paper-library/search/reindex', { method: 'POST', json: {} });
      must(r1.status === 200, 'reindex 应 200，实得 ' + r1.status + ' ' + r1.text);
      must(r1.body && r1.body.ok === true, 'reindex ok 应为 true');
      eq(r1.body.indexedPapers, 3, 'indexedPapers 应为 3');
      eq(r1.body.indexedNotes, 7, 'indexedNotes 应为 7');
      must(Array.isArray(r1.body.errors) && r1.body.errors.length >= 1, 'errors 应非空');
      const er = r1.body.errors.find(function (x) {
        return x && typeof x.paperId === 'string' && typeof x.reason === 'string';
      });
      must(!!er, 'errors 项应含 paperId 与字符串 reason');
      must(Number.isFinite(r1.body.durationMs) && r1.body.durationMs >= 0, 'durationMs 应为非负有限数');
      const r2 = await req(srv.base, '/api/paper-library/search/reindex', {
        method: 'POST', raw: '', contentType: 'application/json',
      });
      must(r2.status === 200 && r2.body && r2.body.ok === true && r2.body.indexedNotes === 7,
        '空 body reindex 也应 200 且统计一致，实得 ' + r2.status + ' ' + r2.text);
      must(fs.existsSync(badPath), '坏笔记文件应仍在原路径');
      must(fs.readFileSync(badPath).equals(badBytes), '坏笔记字节不得变化');
      const qdir = path.join(srv.root, '_quarantine');
      const qFiles = fs.existsSync(qdir) ? fs.readdirSync(qdir) : [];
      eq(qFiles.length, 0, '_quarantine 不应新增文件');
      const rs = await req(srv.base, '/api/paper-library/search?q=NormalToken172');
      must(rs.status === 200 && rs.body.papers.length === 3, '正常词应命中 3 篇，实得 ' + rs.body.papers.length);
      const rb = await req(srv.base, '/api/paper-library/search?q=BadFrontMatterSecret172');
      must(rb.status === 200 && rb.body.papers.length === 0, '坏笔记文字不得进入索引');
      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
      const roPost = await req(srv.base, '/api/paper-library/search/reindex', {
        method: 'POST', json: {}, token: 'ro-172',
      });
      must(roPost.status === 401 || roPost.status === 403,
        'READ_TOKEN POST reindex 应 401/403，实得 ' + roPost.status);
      const roGet = await req(srv.base, '/api/paper-library/search?q=NormalToken172', { token: 'ro-172' });
      must(roGet.status === 200 && roGet.body.papers.length === 3, 'READ_TOKEN GET search 应 200');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-173 ================= */
  await ta('T-173 搜索索引规模与延迟基准（500 篇 × 20 笔记）', async () => {
    const root = tmp('perf-173-root');
    const papersDir = path.join(root, 'papers');
    fs.mkdirSync(papersDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const filler = 'corpus text lorem ipsum dolor sit amet consectetur adipiscing elit sed do eiusmod tempor incididunt ut labore et dolore magna aliqua ';
    const markers = [];
    let noteTotal = 0;
    for (let i = 0; i < 500; i++) {
      const pid = 'p_173-' + String(i).padStart(4, '0');
      const pdir = path.join(papersDir, pid);
      const ndir = path.join(pdir, 'notes');
      fs.mkdirSync(ndir, { recursive: true });
      const paper = {
        schema: 'paper/1',
        id: pid,
        title: 'Perf Paper ' + i,
        authors: ['Perf Author ' + (i % 10)],
        year: 2000 + (i % 25),
        venue: 'Perf Venue',
        doi: '',
        url: 'https://example.org/perf/' + i,
        abstract: 'abstract alpha beta gamma ' + i,
        tags: ['perf', 'group' + (i % 5)],
        status: 'unread',
        pdfStatus: 'none',
        pdf: null,
        source: 'manual',
        sourceId: null,
        createdAt: nowIso,
        updatedAt: new Date(Date.parse(nowIso) + i).toISOString(),
        deletedAt: null,
      };
      fs.writeFileSync(path.join(pdir, 'paper.json'), JSON.stringify(paper, null, 2) + '\n');
      for (let j = 0; j < 20; j++) {
        const nid = 'pn_173-' + String(i).padStart(4, '0') + '-' + String(j).padStart(2, '0');
        const marker = 'PerfToken' + String(i).padStart(4, '0') + 'N' + String(j).padStart(2, '0');
        markers.push(marker);
        const body = (filler + ' ' + filler).slice(0, 200) + ' ' + marker;
        const front = {
          schema: 'paper-note/1',
          id: nid,
          paper: pid,
          pdfId: null,
          type: 'paper-summary',
          anchor: null,
          tags: [],
          contextTaskId: null,
          createdAt: nowIso,
          updatedAt: nowIso,
          deletedAt: null,
        };
        fs.writeFileSync(path.join(ndir, nid + '.md'), _internalFormat.serializeNote(front, body));
        noteTotal++;
      }
    }
    eq(noteTotal, 10000, '夹具应 10000 条笔记');
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { root: root });
      const r = await req(srv.base, '/api/paper-library/search/reindex', { method: 'POST', json: {} });
      must(r.status === 200 && r.body && r.body.ok === true, 'reindex 应 200 ok');
      eq(r.body.indexedPapers, 500, 'indexedPapers 应为 500');
      eq(r.body.indexedNotes, 10000, 'indexedNotes 应为 10000');
      const reindexMs = r.body.durationMs;
      const durations = [];
      let seed = 173173;
      function nextRand() {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        return seed / 0x7fffffff;
      }
      for (let i = 0; i < 50; i++) {
        const q = i % 2 === 0
          ? markers[Math.floor(nextRand() * markers.length)]
          : filler.split(' ')[1 + Math.floor(nextRand() * 10)];
        const t0 = performance.now();
        const res = await fetch(srv.base + '/api/paper-library/search?q=' + encodeURIComponent(q));
        await res.arrayBuffer();
        const dt = performance.now() - t0;
        must(res.status === 200, '基准查询应 200，实得 ' + res.status);
        durations.push(dt);
      }
      const sorted = durations.slice().sort(function (a, b) { return a - b; });
      const p50 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.5) - 1)];
      const p95 = sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)];
      const evidence = {
        at: new Date().toISOString(),
        papers: 500,
        notes: 10000,
        reindexMs: reindexMs,
        queries: 50,
        p50Ms: Number(p50.toFixed(2)),
        p95Ms: Number(p95.toFixed(2)),
        thresholdMs: 300,
        passed: p95 <= 300,
        durationsMs: durations.map(function (d) { return Number(d.toFixed(2)); }),
      };
      const evDir = tmp('perf-evidence');
      const evPath = path.join(evDir, 't173-search-perf.json');
      fs.writeFileSync(evPath, JSON.stringify(evidence, null, 2) + '\n');
      console.log('  [T-173] reindex=' + reindexMs + 'ms p50=' + p50.toFixed(1) + 'ms p95=' + p95.toFixed(1) + 'ms evidence=' + evPath);
      must(p95 <= 300, '搜索 p95 应 ≤300ms，实测 p95=' + p95.toFixed(1) + 'ms（p50=' + p50.toFixed(1) + 'ms）');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-174 ================= */
  await ta('T-174 单篇导出 zip HTTP 头、URL-only 与错误路径', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const pPdf = await createPaper(srv.base, { title: 'Export PDF Paper', url: 'https://example.org/174/pdf' });
      await uploadPdf(srv.base, pPdf.id, makeTestPdf(2, { marker: '174' }));
      const r1 = await req(srv.base, '/api/paper-library/papers/' + pPdf.id + '/export');
      must(r1.status === 200, '默认导出应 200，实得 ' + r1.status + ' ' + r1.text);
      const ct1 = String(r1.headers.get('content-type') || '').toLowerCase().split(';')[0].trim();
      eq(ct1, 'application/zip', 'content-type 应为 application/zip');
      const cd = String(r1.headers.get('content-disposition') || '');
      must(cd.includes('attachment') && cd.includes(pPdf.id), 'Content-Disposition 应含 attachment 与 paperId，实得 ' + cd);
      must(r1.buf.length >= 2 && r1.buf[0] === 0x50 && r1.buf[1] === 0x4b, 'zip 应以 PK 开头');
      const r1b = await req(srv.base, '/api/paper-library/papers/' + pPdf.id + '/export?includePdf=1');
      must(r1b.status === 200 && r1b.buf[0] === 0x50 && r1b.buf[1] === 0x4b, 'includePdf=1 应 200 zip');
      const r2 = await req(srv.base, '/api/paper-library/papers/' + pPdf.id + '/export?includePdf=0');
      must(r2.status === 200, 'includePdf=0 应 200');
      const map2 = unzipStoreIndependent(r2.buf);
      must([...map2.keys()].every(function (k) { return !k.startsWith('pdfs/'); }),
        'includePdf=0 不应含 pdfs/ 条目');
      const pUrl = await createPaper(srv.base, { title: 'URL Only Export', url: 'https://example.org/174/url' });
      const r3 = await req(srv.base, '/api/paper-library/papers/' + pUrl.id + '/export?includePdf=1');
      must(r3.status === 200, 'URL-only 导出应 200');
      const map3 = unzipStoreIndependent(r3.buf);
      must(map3.has('manifest.json') && map3.has('papers/' + pUrl.id + '/paper.json'),
        'URL-only 导出应含 manifest 与 paper.json');
      must([...map3.keys()].every(function (k) { return !k.startsWith('pdfs/'); }),
        'URL-only 导出不应含 pdfs/');
      const r404 = await req(srv.base,
        '/api/paper-library/papers/p_00000000-0000-0000-0000-000000000000/export');
      must(r404.status === 404, '不存在论文应 404，实得 ' + r404.status);
      must(r404.body && typeof r404.body.error === 'string', '404 应为 JSON');
      const rBad = await req(srv.base, '/api/paper-library/papers/' + pPdf.id + '/export?includePdf=maybe');
      await assertApiError(rBad, 422, 'invalid_include_pdf');
      const ctBad = String(rBad.headers.get('content-type') || '').toLowerCase();
      must(!ctBad.includes('application/zip'), '非法参数响应非 zip，实得 ' + ctBad);
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-175 ================= */
  await ta('T-175 zip 含 paper.json、笔记、layout、links 与悬空关系原样', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, { title: 'Export Links Layout Paper' });
      await uploadPdf(srv.base, paper.id, makeTestPdf(1, { marker: '175' }));
      const n1 = await createNoteRaw(srv.base, paper.id, { anchor: { page: 1, quote: 'q1' }, body: 'note one body' });
      const n2 = await createNoteRaw(srv.base, paper.id, { anchor: { page: 1, quote: 'q2' }, body: 'note two body' });
      const n3 = await createNoteRaw(srv.base, paper.id, { anchor: { page: 1, quote: 'q3' }, body: 'note three body' });
      const l1 = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/links', {
        method: 'POST', json: { from: n1.id, to: n2.id, type: 'supports', label: 'L1' },
      });
      must(l1.status === 201, 'L1 应 201，实得 ' + l1.status + ' ' + l1.text);
      const l2 = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/links', {
        method: 'POST', json: { from: n2.id, to: n3.id, type: 'cites', label: 'L2' },
      });
      must(l2.status === 201, 'L2 应 201，实得 ' + l2.status + ' ' + l2.text);
      const lp = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/layout', {
        method: 'PUT',
        json: {
          schema: 'paper-layout/1',
          paper: paper.id,
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: { [n1.id]: { x: 10, y: 20, w: 120, h: 80, z: 1, open: true } },
          baseUpdatedAt: '1970-01-01T00:00:00.000Z',
        },
      });
      must(lp.status === 200, '保存布局应 200，实得 ' + lp.status + ' ' + lp.text);
      const del = await req(srv.base, '/api/paper-library/notes/' + n3.id, {
        method: 'DELETE', json: { baseUpdatedAt: n3.updatedAt },
      });
      must(del.status === 200, '软删 N3 应 200');
      const r = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/export?includePdf=1');
      must(r.status === 200, '导出应 200');
      const map = unzipStoreIndependent(r.buf);
      const rel = 'papers/' + paper.id;
      must(map.has('manifest.json'), '应有 manifest.json');
      must(map.has(rel + '/paper.json'), '应有 paper.json');
      must(map.has(rel + '/links.json'), '应有 links.json');
      must(map.has(rel + '/layout.json'), '应有 layout.json');
      const noteEntries = [...map.keys()].filter(function (k) { return k.startsWith(rel + '/notes/'); }).sort();
      eq(noteEntries.length, 2, '应仅含 2 条活跃笔记');
      must(noteEntries.some(function (k) { return k.endsWith('/' + n1.id + '.md'); }) &&
        noteEntries.some(function (k) { return k.endsWith('/' + n2.id + '.md'); }), '应含 N1/N2');
      must(!noteEntries.some(function (k) { return k.includes(n3.id); }), '不应含软删 N3');
      const linksInZip = map.get(rel + '/links.json');
      const diskLinks = fs.readFileSync(path.join(srv.root, 'papers', paper.id, 'links.json'));
      must(linksInZip.equals(diskLinks), 'zip 内 links.json 应与磁盘字节相同');
      const parsedLinks = JSON.parse(linksInZip.toString('utf8'));
      eq(parsedLinks.links.length, 2, 'links.json 应含 2 条关系（含悬空 L2）');
      const diskPaper = fs.readFileSync(path.join(srv.root, 'papers', paper.id, 'paper.json'));
      must(map.get(rel + '/paper.json').equals(diskPaper), 'zip 内 paper.json 应与磁盘字节相同');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-176 ================= */
  await ta('T-176 zip CRC32 与 manifest sha256 逐文件核对', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, { title: 'Export CRC Paper' });
      const up = await uploadPdf(srv.base, paper.id, makeTestPdf(2, { marker: '176' }));
      const pdfId = up.pdf.id;
      const hex = pdfId.slice(7);
      const r = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/export');
      must(r.status === 200 && r.buf[0] === 0x50 && r.buf[1] === 0x4b, '导出应 200 zip');
      const inspected = inspectZipIndependent(r.buf);
      const map = inspected.map;
      const names = inspected.names;
      const manifest = JSON.parse(map.get('manifest.json').toString('utf8'));
      must(manifest && Array.isArray(manifest.files), 'manifest.files 应为数组');
      const filesMap = new Map(manifest.files.map(function (f) { return [f.path, f]; }));
      for (const f of manifest.files) {
        must(typeof f.path === 'string' && typeof f.sha256 === 'string' && typeof f.bytes === 'number',
          'manifest 项字段完整');
        must(map.has(f.path), 'manifest.files 路径应存在于 zip：' + f.path);
        const b = map.get(f.path);
        eq(f.bytes, b.length, 'manifest bytes 不符：' + f.path);
        must(/^[a-f0-9]{64}$/.test(f.sha256) && f.sha256 === sha256(b), 'manifest sha256 不符：' + f.path);
      }
      const pdfEntry = 'pdfs/' + hex + '.pdf';
      must(map.has(pdfEntry), 'zip 应含 PDF 条目 ' + pdfEntry);
      must(filesMap.get(pdfEntry) && filesMap.get(pdfEntry).sha256 === hex,
        'PDF 条目 sha256 应等于 paper.pdf.id 后半段');
      for (const name of names) {
        if (name === 'manifest.json') continue;
        must(filesMap.has(name), 'zip 条目应列入 manifest.files：' + name);
      }
      // F-54：篡改磁盘 PDF 末字节后导出 422 pdf_hash_mismatch，且不产 zip、不改写篡改后字节
      const pdfPath = path.join(srv.root, 'pdfs', hex + '.pdf');
      const orig = fs.readFileSync(pdfPath);
      const tampered = Buffer.from(orig);
      tampered[tampered.length - 1] ^= 0x01;
      fs.writeFileSync(pdfPath, tampered);
      const afterTamper = fs.readFileSync(pdfPath);
      const rt = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/export');
      await assertApiError(rt, 422, 'pdf_hash_mismatch');
      const ctT = String(rt.headers.get('content-type') || '').toLowerCase();
      must(!ctT.includes('application/zip'), 'hash 不符响应应为 JSON 非 zip，实得 ' + ctT);
      must(!(rt.buf.length >= 2 && rt.buf[0] === 0x50 && rt.buf[1] === 0x4b),
        'hash 不符响应不应以 PK 开头');
      must(fs.readFileSync(pdfPath).equals(afterTamper), '篡改后的 PDF 字节在导出前后不得被改写');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-177 ================= */
  await ta('T-177 导出 zip 路径白名单与 Zip Slip 防护', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, { title: 'Export Path Paper' });
      await uploadPdf(srv.base, paper.id, makeTestPdf(1, { marker: '177' }));
      const n = await createNoteRaw(srv.base, paper.id, { anchor: { page: 1, quote: 'q177' }, body: 'note body 177' });
      const lp = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/layout', {
        method: 'PUT',
        json: {
          schema: 'paper-layout/1',
          paper: paper.id,
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: { [n.id]: { x: 0, y: 0, w: 10, h: 10, z: 0, open: false } },
          baseUpdatedAt: '1970-01-01T00:00:00.000Z',
        },
      });
      must(lp.status === 200, 'layout 保存应 200');
      const r = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/export');
      must(r.status === 200, '导出应 200');
      const inspected = inspectZipIndependent(r.buf);
      const re = /^(manifest\.json|papers\/p_[A-Za-z0-9-]+\/(paper\.json|layout\.json|links\.json|notes\/pn_[A-Za-z0-9-]+\.md)|pdfs\/[a-f0-9]{64}\.pdf)$/;
      must(inspected.names.length >= 5, '导出应含多个条目');
      for (const name of inspected.names) {
        must(re.test(name), 'entry 名不在白名单：' + name);
        must(!name.includes('..') && !name.startsWith('/') && !name.includes('\\'),
          'entry 名含非法路径片段：' + name);
      }
      const badNames = ['../evil.txt', 'papers/../../x.json', '/abs/path.json', 'a\\b.txt', 'C:/win.ini', ''];
      for (const bad of badNames) {
        let threw = null;
        let res;
        try { res = buildZip([{ name: bad, data: Buffer.from('x') }]); } catch (e) { threw = e; }
        must(!!threw, 'buildZip 应拒绝非法名：' + JSON.stringify(bad));
        must(threw.status === 422 && threw.code === 'zip_slip',
          '非法名应 422 zip_slip：' + JSON.stringify(bad) + ' 实得 ' + threw.status + '/' + threw.code);
        must(res === undefined, '拒绝时不应返回 Buffer');
      }
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-178 ================= */
  await ta('T-178 文献库按 DOI/arXiv 添加表单、状态修改与导出 UI 逻辑（DOM 桩）', async () => {
    const fetchLog = [];
    const pendingSearch = {};
    const postFetchQueue = [];
    let paperState = makePaper('p_ui_178', 'UI Paper 178');
    paperState.pdfStatus = 'none';
    const exportBlob = new Blob([Buffer.from('PK\x03\x04ui178zip', 'latin1')]);
    function toastTextOf(b) {
      const wraps = (b.body._children || []).filter(function (c) { return c.className === 'toast-wrap'; });
      if (!wraps.length) return '';
      const last = wraps[wraps.length - 1];
      const kids = last._children || [];
      if (!kids.length) return '';
      const t = kids[kids.length - 1];
      let txt = '';
      (t._children || []).forEach(function (c) { txt += String(c.textContent == null ? '' : c.textContent); });
      return txt;
    }
    function fetchImpl(url, init) {
      const rec = {
        url: String(url),
        method: String(init && init.method || 'GET').toUpperCase(),
        headers: (init && init.headers) || null,
        body: init && init.body != null ? String(init.body) : '',
      };
      fetchLog.push(rec);
      const pathname = rec.url.split('?')[0];
      if (rec.method === 'POST' && pathname === '/api/paper-library/fetch') {
        const next = postFetchQueue.shift();
        if (!next) return Promise.reject(new Error('unexpected POST /fetch'));
        return typeof next === 'function' ? next(rec) : next;
      }
      if (rec.method === 'PATCH' && pathname === '/api/paper-library/papers/' + paperState.id) {
        const b = JSON.parse(rec.body || '{}');
        paperState = Object.assign({}, paperState, {
          status: b.status || paperState.status,
          updatedAt: '2026-12-26T01:00:00.000Z',
        });
        return Promise.resolve(mkRes({ paper: paperState }));
      }
      if (rec.method === 'GET' && pathname === '/api/paper-library/papers/' + paperState.id + '/export') {
        return Promise.resolve({
          ok: true,
          status: 200,
          blob: function () { return Promise.resolve(exportBlob); },
          json: function () { return Promise.resolve({}); },
        });
      }
      if (rec.method === 'GET' && pathname === '/api/paper-library/papers/' + paperState.id) {
        return Promise.resolve(mkRes({ paper: paperState, notes: [] }));
      }
      if (rec.method === 'GET' && pathname === '/api/paper-library/papers') {
        return Promise.resolve(mkRes({ papers: [paperState], total: 1 }));
      }
      if (rec.method === 'GET' && pathname === '/api/paper-library/search') {
        const q = new URL(rec.url, 'http://127.0.0.1').searchParams.get('q') || '';
        if (q === 'first' || q === 'second') {
          const d = deferred();
          pendingSearch[q] = { d: d, rec: rec };
          return d.promise;
        }
        return Promise.resolve(mkRes({ papers: [], total: 0 }));
      }
      return Promise.resolve(mkRes({ error: 'not found' }, 404));
    }
    function postFetchCalls() {
      return fetchLog.filter(function (r) {
        return r.method === 'POST' && r.url.split('?')[0] === '/api/paper-library/fetch';
      });
    }
    await withFakeBrowser(async function (b) {
      const mod = await import('../src/paper-library.js?ui178=' + (++domImportSeq));
      mod.openLibrary();
      const libEl = b.body._children.find(function (c) { return c.className === 'plb-overlay'; });
      must(!!libEl, '文献库浮层未创建');
      const input = libEl.querySelector('#plbFetchInput');
      const pdfBox = libEl.querySelector('#plbFetchPdf');
      const btn = libEl.querySelector('#plbFetchBtn');
      const list = libEl.querySelector('#plbList');
      const side = libEl.querySelector('#plbSide');
      const searchInput = libEl.querySelector('#plbSearch');
      must(typeof btn.onclick === 'function', '添加按钮应绑定 onclick');
      const itemEl = { dataset: { id: paperState.id }, classList: { add() {}, remove() {} }, onclick: null };
      const exportEl = { dataset: { exportId: paperState.id }, onclick: null };
      list.querySelectorAll = function (sel) {
        if (sel === '.plb-item') return [itemEl];
        if (sel === '.plb-export-link') return [exportEl];
        return [];
      };
      await waitUntil(function () {
        return list._html.indexOf('plb-export-link') >= 0 &&
          typeof exportEl.onclick === 'function' && typeof itemEl.onclick === 'function';
      }, '初始列表应渲染并绑定导出/条目点击');

      /* 前端预判：空 / 非法输入不发请求，不清空输入框 */
      input.value = '   ';
      await btn.onclick();
      eq(postFetchCalls().length, 0, '空输入不应发 POST /fetch');
      must(toastTextOf(b).indexOf('请输入 DOI 或 arXiv') >= 0, '空输入应提示格式：' + toastTextOf(b));
      input.value = 'not a doi or arxiv';
      await btn.onclick();
      eq(postFetchCalls().length, 0, '非法输入不应发 POST /fetch');
      eq(input.value, 'not a doi or arxiv', '非法输入应保留输入框文字');
      must(toastTextOf(b).indexOf('有效的 DOI 或 arXiv') >= 0, '非法输入应提示有效格式：' + toastTextOf(b));

      /* ① arXiv URL + 勾选 PDF → POST /fetch body 含原串与 pdf:true */
      input.value = 'https://arxiv.org/abs/1706.03762';
      pdfBox.checked = true;
      postFetchQueue.push(Promise.resolve(mkRes({
        paper: paperState, created: true, pdfAttached: true,
      }, 201)));
      await btn.onclick();
      eq(postFetchCalls().length, 1, '① 点击添加应发 1 次 POST /fetch');
      const body1 = JSON.parse(postFetchCalls()[0].body);
      eq(body1.arxiv, 'https://arxiv.org/abs/1706.03762', '① body.arxiv 应为原始输入串');
      eq(body1.pdf, true, '① body.pdf 应为 true');
      must(body1.doi === undefined, '① body 不应带 doi');
      eq(input.value, '', '① 成功后应清空输入框');
      must(toastTextOf(b).indexOf('已添加到文献库') >= 0, '① 成功应 toast 已添加：' + toastTextOf(b));

      /* ② 提交中：按钮禁用、再次点击不重复发请求 */
      const gate = deferred();
      postFetchQueue.push(gate.promise);
      input.value = '2303.11366';
      pdfBox.checked = false;
      const firstClick = btn.onclick();
      await waitUntil(function () { return btn.disabled === true; }, '② 提交期间按钮应禁用');
      eq(postFetchCalls().length, 2, '② 首次点击应发第 2 次 POST /fetch');
      eq(JSON.parse(postFetchCalls()[1].body).arxiv, '2303.11366', '② body.arxiv 应为新输入');
      eq(JSON.parse(postFetchCalls()[1].body).pdf, false, '② body.pdf 应随复选框为 false');
      btn.onclick();
      await drain(4);
      eq(postFetchCalls().length, 2, '② 提交期间再次点击不得重复发请求');
      gate.resolve(mkRes({ paper: paperState, created: false, deduped: true, pdfAttached: false }, 200));
      await firstClick;
      await waitUntil(function () { return btn.disabled === false && btn.textContent === '添加'; }, '② 完成后按钮恢复');
      must(toastTextOf(b).indexOf('已在库里') >= 0, '② 去重应 toast 已在库里：' + toastTextOf(b));

      /* ③ 409 paper_in_trash / 422 invalid_doi：toast 原因、保留输入框文字、恢复按钮 */
      input.value = '10.1234/abc';
      pdfBox.checked = false;
      postFetchQueue.push(Promise.resolve(mkRes({
        error: 'paper_in_trash', message: '该论文在回收站中，请先恢复或手动处理',
      }, 409)));
      await btn.onclick();
      eq(postFetchCalls().length, 3, '③ 409 应发第 3 次 POST /fetch');
      eq(JSON.parse(postFetchCalls()[2].body).doi, '10.1234/abc', '③ 应走 doi 分支');
      must(toastTextOf(b).indexOf('paper_in_trash') >= 0, '③ 409 应 toast paper_in_trash：' + toastTextOf(b));
      eq(input.value, '10.1234/abc', '③ 409 失败后输入框文字应保留');
      must(btn.disabled === false && btn.textContent === '添加', '③ 409 后按钮应恢复');
      postFetchQueue.push(Promise.resolve(mkRes({ error: 'invalid_doi', code: 'invalid_doi' }, 422)));
      await btn.onclick();
      eq(postFetchCalls().length, 4, '③ 422 应发第 4 次 POST /fetch');
      must(toastTextOf(b).indexOf('invalid_doi') >= 0, '③ 422 应 toast invalid_doi：' + toastTextOf(b));
      eq(input.value, '10.1234/abc', '③ 422 失败后输入框文字应保留');
      must(btn.disabled === false && btn.textContent === '添加', '③ 422 后按钮应恢复');

      /* ④ 导出链接：href 指向单篇导出，点击 fetch blob + auth headers（不直读 localStorage） */
      eq(typeof exportEl.onclick, 'function', '④ 导出链接应绑定 onclick');
      must(list._html.indexOf('class="plb-export-link"') >= 0, '④ 列表应渲染 .plb-export-link');
      must(list._html.indexOf('href="/api/paper-library/papers/' + paperState.id + '/export?includePdf=1"') >= 0,
        '④ 导出 href 应指向单篇导出并带 includePdf=1：' + list._html);
      b.storage.setItem('lxp_token', 'ui178-token');
      const anchors = [];
      const origCreateElement = b.doc.createElement;
      b.doc.createElement = function (tag) {
        const el = origCreateElement.call(b.doc, tag);
        if (String(tag).toLowerCase() === 'a') {
          el.click = function () { anchors.push({ href: el.href, download: el.download }); };
        }
        return el;
      };
      let prevented = false;
      exportEl.onclick({ preventDefault: function () { prevented = true; } });
      await waitUntil(function () { return anchors.length === 1; }, '④ 导出应创建并点击下载链');
      must(prevented, '④ 导出点击应 preventDefault');
      const expReq = fetchLog.find(function (r) {
        return r.method === 'GET' && r.url.indexOf('/api/paper-library/papers/' + paperState.id + '/export') === 0;
      });
      must(!!expReq, '④ 应请求单篇导出 URL');
      eq(expReq.url, '/api/paper-library/papers/' + paperState.id + '/export?includePdf=1', '④ 导出 URL 应带 includePdf=1');
      const authH = expReq.headers && (expReq.headers.Authorization || expReq.headers.authorization);
      eq(authH, 'Bearer ui178-token', '④ 导出请求应带 auth headers');
      must(String(anchors[0].href).indexOf('blob:') === 0, '④ 导出链应使用 blob URL');
      eq(anchors[0].download, 'lxp-paper-' + paperState.id + '.zip', '④ 下载文件名');

      /* ⑤ 侧栏状态修改：PATCH body 含 status:read 与 baseUpdatedAt */
      itemEl.onclick();
      await waitUntil(function () {
        return side._html.indexOf('plbPaperStatus') >= 0 &&
          typeof side.querySelector('#plbPaperStatus').onchange === 'function';
      }, '⑤ 侧栏应渲染状态选择并绑定 onchange');
      const statusSel = side.querySelector('#plbPaperStatus');
      const beforeUpdatedAt = paperState.updatedAt;
      statusSel.value = 'read';
      statusSel.onchange();
      await waitUntil(function () {
        return fetchLog.some(function (r) {
          return r.method === 'PATCH' && r.url === '/api/paper-library/papers/' + paperState.id;
        });
      }, '⑤ 状态修改应发 PATCH');
      await drain(4);
      const patchReq = fetchLog.find(function (r) {
        return r.method === 'PATCH' && r.url === '/api/paper-library/papers/' + paperState.id;
      });
      const patchBody = JSON.parse(patchReq.body);
      eq(patchBody.status, 'read', '⑤ PATCH body 应含 status:read');
      eq(patchBody.baseUpdatedAt, beforeUpdatedAt, '⑤ PATCH body 应带 baseUpdatedAt');

      /* ⑥ F-55：搜索防抖 250ms；旧响应（S1）后到不得覆盖新响应（S2） */
      searchInput.value = 'first';
      searchInput.oninput();
      await waitUntil(function () { return !!pendingSearch.first; }, '⑥ 防抖后应发第一次搜索请求');
      must(pendingSearch.first.rec.url.indexOf('/api/paper-library/search') === 0, '⑥ 搜索应走 /search 路由');
      must(pendingSearch.first.rec.url.indexOf('q=first') >= 0, '⑥ 搜索 URL 应带 q=first');
      searchInput.value = 'second';
      searchInput.oninput();
      await waitUntil(function () { return !!pendingSearch.second; }, '⑥ 防抖后应发第二次搜索请求');
      pendingSearch.second.d.resolve(mkRes({ papers: [makePaper('p_list_b', 'List B Paper')], total: 1 }));
      await waitUntil(function () { return /List B Paper/.test(list._html || ''); }, '⑥ S2 响应应先渲染列表 B');
      pendingSearch.first.d.resolve(mkRes({ papers: [makePaper('p_list_a', 'List A Paper')], total: 1 }));
      await sleep(30);
      await drain(4);
      must(/List B Paper/.test(list._html || ''), '⑥ 旧响应 S1 不得覆盖新列表 B');
      must(!/List A Paper/.test(list._html || ''), '⑥ 列表不应被旧响应 A 覆盖');
    }, { fetch: fetchImpl });
  });

  /* ================= T-181 ================= */
  await ta('T-181 既有套件全绿与 paper.json schema 不变', async () => {
    /* 2026-12-28 切片 12 DC12-1 契约修订（0A D-76）：schema 增 concept 与可选 color，更新 sha256 pin */
    /* 2026-12-26 切片 7/8 契约修订（D-70）：paper-note.schema.json 按 DC8-1 增可选字段 extraAnchors/summary，重算 sha256 pin */
    const expected = {
      'paper.schema.json': '58ec38798406090981d2750fa5ec090763ba31710b24a81d02d0289747ac43c6',
      'paper-note.schema.json': '4ddfdef706a8edea87086caa635b54f48fc578c908959f0a8ee24863e094957f',
      'paper-layout.schema.json': '0865a90996c125434bdfb91df99d23a6374f549bfa03945876b00e4376dc7a55',
      'paper-links.schema.json': 'b40dabf9aaeca5e16197d18432b0c87af645882caa9f6169deba71bd2c1c15ab',
    };
    for (const [file, want] of Object.entries(expected)) {
      const buf = fs.readFileSync(repoFile('app/schemas/' + file));
      eq(sha256(buf), want, file + ' sha256 应与基线一致');
    }
    const chk = runNode(repoFile('app/tests/check.mjs'), [], process.env);
    must(chk.status === 0, 'check.mjs 应退出 0，实得 ' + chk.status + '：' +
      String(chk.stdout || '') + String(chk.stderr || ''));
  });

  /* ================= T-183 ================= */
  await ta('T-183 添加 arXiv/DOI、正文片段与导出端到端（自动部分）', async () => {
    const mock = makeFetchMock(function (url) {
      if (url.indexOf('https://export.arxiv.org/api/query') === 0) {
        return Promise.resolve(new Response(
          makeAtomXml({ arxivId: '2303.11366', title: 'E2E arXiv Paper' }),
          { status: 200, headers: { 'Content-Type': 'application/atom+xml' } }));
      }
      if (url === 'https://arxiv.org/pdf/2303.11366') {
        return Promise.resolve(makePdfResponse(1, { marker: 'e2e183' }));
      }
      if (url.indexOf('https://api.crossref.org/works/') === 0) {
        return Promise.resolve(crossrefResponse({ DOI: '10.1234/e2e183', title: ['E2E DOI Paper'] }));
      }
      return null;
    });
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { metadataFetchImpl: mock.fetchImpl });
      /* 1) arXiv + pdf:true 建论文并写入列表 */
      const f = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { arxiv: 'https://arxiv.org/abs/2303.11366', pdf: true },
      });
      must(f.status === 201 && f.body && f.body.created === true,
        'POST /fetch arXiv 应 201 created：' + f.status + ' ' + f.text);
      eq(f.body.paper.title, 'E2E arXiv Paper', '标题应来自 arXiv Atom');
      eq(f.body.pdfAttached, true, 'pdf:true 应附加 PDF');
      const pid = f.body.paper.id;
      const list = await req(srv.base, '/api/paper-library/papers');
      must(list.status === 200 && list.body.papers.some(function (p) {
        return p.id === pid && p.title === 'E2E arXiv Paper';
      }), 'GET /papers 应包含新论文');
      /* 2) DOI 建论文 */
      const fd = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { doi: '10.1234/e2e183' },
      });
      must(fd.status === 201 && fd.body && fd.body.created === true,
        'POST /fetch DOI 应 201 created：' + fd.status + ' ' + fd.text);
      eq(fd.body.paper.doi, '10.1234/e2e183', 'DOI 应规范化小写');
      /* 3) 锚点笔记正文搜索命中并返回带 noteId 的 snippet */
      const nc = await req(srv.base, '/api/paper-library/papers/' + pid + '/notes', {
        method: 'POST',
        json: { anchor: { page: 1, quote: 'E2E anchor quote' }, body: 'note mentions E2ePhraseToken inside body' },
      });
      must(nc.status === 201, '创建锚点笔记应 201：' + nc.status + ' ' + nc.text);
      const noteId = nc.body.note.id;
      const s = await req(srv.base, '/api/paper-library/search?q=E2ePhraseToken');
      must(s.status === 200 && s.body.papers.some(function (p) { return p.id === pid; }),
        '搜索应命中新论文：' + s.status + ' ' + s.text);
      const hit = s.body.papers.find(function (p) { return p.id === pid; });
      const sn = (hit.snippets || []).find(function (x) { return x.noteId === noteId; });
      must(!!sn && String(sn.text).indexOf('E2ePhraseToken') >= 0,
        'snippets 应带 noteId 与含词文本：' + JSON.stringify(hit.snippets));
      /* 4) 单篇导出 zip 头与独立解包 */
      const ex = await req(srv.base, '/api/paper-library/papers/' + pid + '/export');
      must(ex.status === 200 && ex.buf.length > 4 && ex.buf[0] === 0x50 && ex.buf[1] === 0x4b,
        '导出应 200 且 PK 头');
      must(String(ex.headers.get('content-type') || '').toLowerCase().indexOf('application/zip') >= 0,
        '导出 Content-Type 应为 zip');
      const un = unzipStoreIndependent(ex.buf);
      const names = Array.from(un.keys());
      must(names.indexOf('papers/' + pid + '/paper.json') >= 0, '导出应含 paper.json');
      must(names.indexOf('papers/' + pid + '/links.json') >= 0, '导出应含 links.json');
      must(names.indexOf('manifest.json') >= 0, '导出应含 manifest.json');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-184 ================= */
  await ta('T-184 权限（READ_TOKEN 只读）与安全状态隔离', async () => {
    const mock = makeFetchMock(function () { return null; });
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { readToken: 'ro-184', metadataFetchImpl: mock.fetchImpl });
      const paper = await createPaper(srv.base, { title: 'Read Token Paper', url: 'https://example.org/184' });
      await uploadPdf(srv.base, paper.id, makeTestPdf(1, { marker: '184' }));
      const activeBefore = dirNames(path.join(srv.root, 'papers')).length;
      // ① READ_TOKEN GET 放行
      const s1 = await req(srv.base, '/api/paper-library/search?q=Read', { token: 'ro-184' });
      must(s1.status === 200 && Array.isArray(s1.body.papers), 'READ_TOKEN GET search 应 200');
      const e1 = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/export', { token: 'ro-184' });
      must(e1.status === 200 && e1.buf.length >= 2 && e1.buf[0] === 0x50 && e1.buf[1] === 0x4b,
        'READ_TOKEN GET export 应 200 zip');
      // ② READ_TOKEN POST 被拒
      const f1 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { doi: '10.1234/abc' }, token: 'ro-184',
      });
      must(f1.status === 401 || f1.status === 403, 'READ_TOKEN POST fetch 应 401/403，实得 ' + f1.status);
      must(f1.text.includes('read_only') || f1.status === 401, '拒绝应含只读提示：' + f1.text);
      const r1 = await req(srv.base, '/api/paper-library/search/reindex', {
        method: 'POST', json: {}, token: 'ro-184',
      });
      must(r1.status === 401 || r1.status === 403, 'READ_TOKEN POST reindex 应 401/403，实得 ' + r1.status);
      eq(mock.calls.length, 0, 'READ_TOKEN 写请求不得抓外网');
      eq(dirNames(path.join(srv.root, 'papers')).length, activeBefore, '论文目录不应增加');
      let safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 应 false');
      // ③ 坏 layout.json → 导出 422 layout_corrupt
      const pdir = path.join(srv.root, 'papers', paper.id);
      const layoutPath = path.join(pdir, 'layout.json');
      fs.writeFileSync(layoutPath, '{broken layout');
      const e3 = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/export', { token: 'ro-184' });
      await assertApiError(e3, 422, 'layout_corrupt');
      must(!String(e3.headers.get('content-type') || '').toLowerCase().includes('application/zip'),
        'layout 损坏导出非 zip');
      safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, 'layout 损坏不应进入 safe');
      // ④ 坏 links.json → 导出 422 links_corrupt
      try { fs.unlinkSync(layoutPath); } catch (_) {}
      const linksPath = path.join(pdir, 'links.json');
      fs.writeFileSync(linksPath, '{broken links');
      const e4 = await req(srv.base, '/api/paper-library/papers/' + paper.id + '/export', { token: 'ro-184' });
      await assertApiError(e4, 422, 'links_corrupt');
      must(!String(e4.headers.get('content-type') || '').toLowerCase().includes('application/zip'),
        'links 损坏导出非 zip');
      safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 最终应 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });
}
