/* 切片 7 自动化测试套件（K-101 / D-70）：阅读入口装饰、独立缩放、选区工具条与联通高亮
   T-215..T-230 共 16 条，每条恰好一个 ta 块。
   隔离铁律：所有 HTTP 用例只用 T.tmp() 与 127.0.0.1 随机端口；纯几何/DOM 桩在内存运行；
   不触碰真实 paper-library/、app/data/、真实 Zotero 或 8081 服务。 */
import fs from 'node:fs';
import path from 'node:path';
import {
  makeTestPdf,
  startIsolatedServer,
  waitFor,
} from './helpers-paper-mig.mjs';
import {
  withFakeBrowser, makeControlledClock, mkRes, makePaper, makeAnchoredNote, drain, tick,
} from './helpers-paper-ui.mjs';
import { walkEls, findByClass } from './helpers-paper-slice6.mjs';
import * as attachmentsStore from '../attachments-store.js';
import {
  decorateAttachmentRecord,
} from '../attachments-store.js';
import {
  computeAnchorBounds,
  buildAnchorOutlinePath,
} from '../src/paper-anchor-shape.js';
import {
  computeSelectionToolbarPos,
  extractRangeClientRects,
  pageRectsToClientRects,
} from '../src/pdf-reader.js';
import * as readerPage from '../src/reader-page.js';
import * as liveChannel from '../src/paper-live-channel.js';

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
  const r = await fetch(base + pathname, init);
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  return { status: r.status, headers: r.headers, text: text, body: body };
}

async function createPaperHttp(base, data) {
  const r = await req(base, '/api/paper-library/papers', { method: 'POST', json: data });
  must(r.status === 201 && r.body && r.body.paper,
    'createPaper 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function uploadPdfHttp(base, paperId, pdfBuf) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/pdf', {
    method: 'POST', raw: pdfBuf, contentType: 'application/pdf',
  });
  must(r.status === 201 && r.body && r.body.paper,
    'uploadPdf 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function addAttachmentHttp(base, body) {
  const r = await req(base, '/api/agent/attachments', { method: 'POST', json: body });
  must(r.status === 200 && r.body && r.body.ok && r.body.attachment,
    'addAttachment 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.attachment;
}
async function uploadFileHttp(base, taskId, name, buf, mime) {
  const r = await req(base, '/api/agent/files?taskId=' + encodeURIComponent(taskId) +
    '&name=' + encodeURIComponent(name), {
    method: 'POST', raw: buf, contentType: mime || 'application/octet-stream',
  });
  must(r.status === 200 && r.body && r.body.ok && r.body.attachment,
    'uploadFile 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.attachment;
}

function slice7TaskDataDir(T) {
  const dir = T.tmp('slice7-data');
  const DOC = {
    schema: 3, savedAt: 1, domains: [{ id: 1, name: 'd', color: '#fff' }],
    active: { domainId: 1, treeId: 1 },
    trees: [{ id: 1, title: 'goal', children: [{ id: 11, title: '任务 11', leaf: true, hours: 1 }] }],
    island: { treeSlots: [] }, temps: [],
  };
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
  return dir;
}

/* ---------- CSS 静态解析 ---------- */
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

/* ---------- 假 PDF.js / PDF 几何 DOM 桩 ---------- */
function makeFakePdfjs(opts) {
  const o = opts || {};
  const n = o.numPages || 1;
  const pw = o.width || 400;
  const ph = o.height || 600;
  function makeDoc() {
    const fakePage = {
      getViewport(v) {
        const s = v && v.scale ? v.scale : 1;
        return { width: pw * s, height: ph * s };
      },
      render() { return { promise: Promise.resolve(), cancel() {} }; },
      streamTextContent: null,
    };
    return {
      numPages: n,
      getPage() { return Promise.resolve(fakePage); },
      destroy() {},
    };
  }
  return {
    GlobalWorkerOptions: {},
    getDocument() { return { promise: Promise.resolve(makeDoc()), destroy() {} }; },
  };
}

/* 可控 rAF 队列：测试里显式 flush 模拟一帧，用于验证 Ctrl+wheel 的帧内合并（G-16-M3） */
function makeRafHarness() {
  let seq = 0;
  let queue = [];
  return {
    raf(fn) {
      const id = ++seq;
      queue.push({ id: id, fn: fn });
      return id;
    },
    caf(id) {
      const i = queue.findIndex(function (it) { return it.id === id; });
      if (i >= 0) queue.splice(i, 1);
    },
    pending() { return queue.length; },
    flush() {
      const q = queue;
      queue = [];
      for (const it of q) {
        if (typeof it.fn === 'function') it.fn();
      }
    },
  };
}

function boxesOf(container) {
  const scrollEl = container._children.find(c => c.className === 'plr-pdf-scroll');
  if (!scrollEl) return { scrollEl: null, boxes: [] };
  return {
    scrollEl: scrollEl,
    boxes: scrollEl._children.filter(c => c.className === 'plr-page-box'),
  };
}
async function waitBoxesNear(container, expectedScale, expectedBaseWidth) {
  const baseW = expectedBaseWidth || 400;
  await waitFor(function () {
    const got = boxesOf(container);
    if (!got.boxes.length) return false;
    if (got.boxes[0].dataset.rendered !== '1') return false;
    const w = parseFloat(got.boxes[0].style.width);
    return Number.isFinite(w) && Math.abs(w - baseW * expectedScale) < 0.75;
  }, 3000);
  return boxesOf(container);
}

/* 给 DOM 桩的 element 增加页面/滚动容器几何（与真实布局一致：页盒随 scrollLeft/Top 平移）；
   同时记录 addEventListener 的 options 供非被动 wheel 断言。 */
function patchPdfDom(b, opts) {
  const o = opts || {};
  const vw = o.vw || 800;
  const vh = o.vh || 600;
  const records = [];
  const origCreate = b.doc.createElement.bind(b.doc);
  b.doc.createElement = function (tag) {
    const el = origCreate(tag);
    const origAdd = el.addEventListener.bind(el);
    const origRemove = el.removeEventListener.bind(el);
    if (el.scrollLeft === undefined) el.scrollLeft = 0;
    if (el.scrollTop === undefined) el.scrollTop = 0;
    el.addEventListener = function (type, fn, options) {
      records.push({ el: el, type: type, fn: fn, options: options });
      return origAdd(type, fn, options);
    };
    el.removeEventListener = function (type, fn, options) {
      const i = records.findIndex(r => r.el === el && r.type === type && r.fn === fn);
      if (i >= 0) records.splice(i, 1);
      return origRemove(type, fn, options);
    };
    el.getBoundingClientRect = function () {
      const cls = String(this.className || '');
      if (/(^| )plr-pdf-scroll( |$)/.test(cls)) {
        return { left: 0, top: 0, right: vw, bottom: vh, width: vw, height: vh };
      }
      if (/(^| )plr-page-box( |$)/.test(cls)) {
        const w = parseFloat(this.style.width) || 0;
        const h = parseFloat(this.style.height) || 0;
        const sc = this.parent;
        const sl = sc ? (Number(sc.scrollLeft) || 0) : 0;
        const st = sc ? (Number(sc.scrollTop) || 0) : 0;
        return { left: -sl, top: -st, right: -sl + w, bottom: -st + h, width: w, height: h };
      }
      return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
    };
    return el;
  };
  return { records: records };
}

// 路径解析：取数字 / 分子路径
function pathNumbers(d) {
  const out = [];
  const re = /-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi;
  let m;
  while ((m = re.exec(String(d)))) out.push(Number(m[0]));
  return out;
}
function subpathsOf(d) {
  return String(d).split(/(?=M\s)/).map(s => s.trim()).filter(Boolean);
}
function pathPairs(d) {
  const nums = pathNumbers(d);
  const pairs = [];
  for (let i = 0; i + 1 < nums.length; i += 2) pairs.push([nums[i], nums[i + 1]]);
  return pairs;
}

/* ---------- 其它 DOM 桩辅助 ---------- */
function makeReadyPaper(id, title) {
  const p = makePaper(id, title);
  p.pdfStatus = 'ready';
  p.pdf = { id: 'sha256:' + 'a'.repeat(64), filename: 'demo.pdf', size: 1234, pages: 3 };
  return p;
}
function makeFakeRangeSelection(rects) {
  return {
    rangeCount: 1,
    getRangeAt: function () {
      return { getClientRects: function () { return rects; } };
    },
  };
}
function makeIdleChannel() {
  return {
    getState() { return { instanceId: 'inst_slice7aaa0001', transport: 'none' }; },
    setContext() { return true; },
    start() {},
    send() { return false; },
    close() {},
  };
}
async function openReaderInFakeDyn(b, paperId, title, fetchImpl) {
  globalThis.fetch = fetchImpl;
  const mod = await import('../src/paper-library.js?slice7-t223=' + Date.now());
  mod.openReader(paperId);
  let el = null;
  for (let i = 0; i < 80 && !el; i++) {
    await tick();
    el = b.dom.body._children.find(c => /plr-overlay/.test(c.className || ''));
    if (el && el.querySelector('#plrTitle').textContent !== title) el = null;
  }
  must(!!el, '阅读器未加载：' + paperId + ' / ' + title);
  return { mod: mod, el: el };
}

export async function run(T) {
  const { ta } = T;

  /* ================= T-215 ================= */
  await ta('T-215 附件装饰：sourceId 与规范化 DOI 匹配优先级及 paperId 字段（单元 + HTTP）', async () => {
    const lib = [
      { id: 'p_a', title: 'A', sourceId: 'zotero:KEYA', doi: '10.1000/ABC', pdfStatus: 'ready',
        pdf: { id: 'sha256:' + '1'.repeat(64) }, deletedAt: null },
      { id: 'p_b', title: 'B', sourceId: 'zotero:KEYB', doi: '10.1000/abc', pdfStatus: 'ready',
        pdf: { id: 'sha256:' + '2'.repeat(64) }, deletedAt: null },
      { id: 'p_c', title: 'C', sourceId: null, doi: '10.1000/xyz', pdfStatus: 'ready',
        pdf: { id: 'sha256:' + '3'.repeat(64) }, deletedAt: null },
      { id: 'p_d', title: 'D', sourceId: 'zotero:KEYD', doi: '10.1000/def', pdfStatus: 'ready',
        pdf: { id: 'sha256:' + '4'.repeat(64) }, deletedAt: null },
    ];
    const rec = {
      taskId: '11',
      papers: [
        { id: 'a1', kind: 'paper', zoteroKey: 'KEYA', title: 'by sourceId',
          zoteroOpen: 'zotero://select/library/items/KEYA', attachmentKey: null },
        { id: 'a2', kind: 'paper', zoteroKey: 'OTHER2', doi: 'https://doi.org/10.1000/ABC', title: 'by DOI https',
          zoteroOpen: 'zotero://select/library/items/OTHER2' },
        { id: 'a3', kind: 'paper', zoteroKey: 'OTHER3', doi: 'DOI:10.1000/XYZ', title: 'by DOI prefix',
          zoteroOpen: 'zotero://select/library/items/OTHER3' },
        { id: 'a4', kind: 'paper', zoteroKey: 'KEYA', paperId: 'p_c', title: 'explicit paperId wins',
          zoteroOpen: 'zotero://open-pdf/library/items/ATTACHKEY' },
      ],
      files: [],
      links: [],
    };
    const out = decorateAttachmentRecord(rec, lib);
    eq(out.papers[0].paperId, 'p_a', 'sourceId="zotero:<key>" 应匹配');
    eq(out.papers[0].readerUrl, '/reader?paper=p_a', 'sourceId 命中且 ready 应给 readerUrl');
    eq(out.papers[0].zoteroOpen, rec.papers[0].zoteroOpen, '必须保留原 zoteroOpen');
    eq(out.papers[1].paperId, 'p_a', 'DOI https 前缀 + 大小写归一后匹配');
    eq(out.papers[1].readerUrl, '/reader?paper=p_a');
    eq(out.papers[2].paperId, 'p_c', 'doi: 前缀归一后匹配');
    eq(out.papers[2].readerUrl, '/reader?paper=p_c');
    eq(out.papers[3].paperId, 'p_c', '显式 paperId 最优先于 zoteroKey');
    eq(out.papers[3].zoteroOpen, 'zotero://open-pdf/library/items/ATTACHKEY', '原 zoteroOpen 保留');
    eq(rec.papers[0].paperId, undefined, '装饰不得 mutate 入参记录');
    eq(rec.papers[1].readerUrl, undefined, '装饰不得 mutate 入参记录');

    let srv = null;
    try {
      srv = await startIsolatedServer(T, { dataDir: slice7TaskDataDir(T) });
      const pdfA = makeTestPdf(1, { marker: 't215a' });
      const pA0 = await createPaperHttp(srv.base, { title: 'Paper A 215', sourceId: 'zotero:KEYA' });
      const pA = await uploadPdfHttp(srv.base, pA0.id, pdfA);
      eq(pA.pdfStatus, 'ready', '上传后论文应 ready');
      const pdfB = makeTestPdf(1, { marker: 't215b' });
      const pB0 = await createPaperHttp(srv.base, { title: 'Paper B 215', doi: '10.1000/XYZ' });
      const pB = await uploadPdfHttp(srv.base, pB0.id, pdfB);
      eq(pB.pdfStatus, 'ready', '上传后论文应 ready');

      const a1 = await addAttachmentHttp(srv.base, {
        taskId: '11', kind: 'paper', zoteroKey: 'KEYA', title: 'SourceId Attach',
        attachmentKey: 'ATTKEY',
      });
      const a2 = await addAttachmentHttp(srv.base, {
        taskId: '11', kind: 'paper', zoteroKey: 'NO-DOI-MATCH', title: 'Doi Attach',
        doi: 'https://doi.org/10.1000/xyz',
      });
      const a3 = await addAttachmentHttp(srv.base, {
        taskId: '11', kind: 'paper', zoteroKey: 'KEYA3', title: 'Explicit Attach',
        doi: '10.1000/ABC', paperId: pB.id,
      });
      const got = await req(srv.base, '/api/attachments?taskId=11');
      eq(got.status, 200, 'GET /api/attachments 应 200：' + got.text);
      const byId = {};
      (got.body.papers || []).forEach(function (p) { byId[p.id] = p; });
      eq(byId[a1.id].paperId, pA.id, 'HTTP：sourceId 匹配 paperId');
      eq(byId[a1.id].readerUrl, '/reader?paper=' + pA.id, 'HTTP：readerUrl 正确');
      eq(byId[a1.id].zoteroOpen, 'zotero://open-pdf/library/items/ATTKEY', 'HTTP：原 zoteroOpen 保留');
      eq(byId[a2.id].paperId, pB.id, 'HTTP：DOI 归一后匹配');
      eq(byId[a2.id].readerUrl, '/reader?paper=' + pB.id);
      eq(byId[a3.id].paperId, pB.id, 'HTTP：显式 paperId 最优先（优先于同 DOI 匹配）');
      eq(byId[a3.id].readerUrl, '/reader?paper=' + pB.id);
      eq(byId[a3.id].zoteroKey, 'KEYA3', 'paper 原字段保留');

      /* 另两条同构 GET 路由也返回装饰后的同一结构 */
      for (const pathname of ['/api/attachments/11', '/api/agent/tasks/11/attachments']) {
        const rr = await req(srv.base, pathname);
        eq(rr.status, 200, pathname + ' 应 200');
        const hit = (rr.body.papers || []).find(p => p.id === a1.id);
        must(!!hit && hit.readerUrl === '/reader?paper=' + pA.id, pathname + ' 应同样装饰');
      }
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-216 ================= */
  await ta('T-216 附件装饰：URL-only/非 ready/软删不给 readerUrl，库根异常 200 容错与 PDF sha256 命中（单元 + HTTP）', async () => {
    const hexA = 'a'.repeat(64), hexB = 'b'.repeat(64), hexC = 'c'.repeat(64), hexD = 'd'.repeat(64);
    const lib = [
      { id: 'p_ready', pdfStatus: 'ready', pdf: { id: 'sha256:' + hexA }, sourceId: 'zotero:R', deletedAt: null },
      { id: 'p_ready2', pdfStatus: 'ready', pdf: { id: 'sha256:' + hexD }, sourceId: 'zotero:R2', deletedAt: null },
      { id: 'p_nopdf', pdfStatus: 'none', pdf: null, sourceId: 'zotero:N', deletedAt: null },
      { id: 'p_pending', pdfStatus: 'pending', pdf: null, sourceId: 'zotero:P', deletedAt: null },
      { id: 'p_deleted', pdfStatus: 'ready', pdf: { id: 'sha256:' + hexB }, sourceId: 'zotero:D',
        deletedAt: '2026-12-26T00:00:00.000Z' },
      { id: 'p_deleted2', pdfStatus: 'ready', pdf: { id: 'sha256:' + hexC }, sourceId: 'zotero:D2',
        deleted: true, deletedAt: null },
    ];
    const rec = {
      papers: [
        { id: 'p1', zoteroKey: 'R', zoteroOpen: 'zotero://select/library/items/R' },
        { id: 'p2', zoteroKey: 'N', zoteroOpen: 'zotero://select/library/items/N' },
        { id: 'p3', zoteroKey: 'P', zoteroOpen: 'zotero://select/library/items/P' },
        { id: 'p4', zoteroKey: 'D', zoteroOpen: 'zotero://select/library/items/D' },
        { id: 'p5', zoteroKey: 'D2', zoteroOpen: 'zotero://select/library/items/D2' },
      ],
      files: [
        { id: 'f1', name: 'good.pdf', mime: 'application/pdf', sha256: hexA },
        { id: 'f2', name: 'deleted.pdf', mime: 'application/pdf', fileId: hexB },
        { id: 'f3', name: 'nonpdf.txt', mime: 'text/plain', sha256: hexD },
        { id: 'f4', name: 'dir.pdf', isDir: true, mime: 'application/pdf', sha256: hexA },
        { id: 'f5', name: 'miss.pdf', mime: 'application/pdf', sha256: 'f'.repeat(64) },
      ],
      links: [
        { id: 'l1', url: '/reader?paper=p_ready', title: 'reader link' },
        { id: 'l2', url: 'http://127.0.0.1:8081/api/paper-library/pdfs/sha256%3A' + hexA, title: 'abs stream' },
        { id: 'l3', url: '/api/paper-library/pdfs/sha256:' + hexD, title: 'rel stream' },
        { id: 'l4', url: '/api/agent/paper-library/pdfs/sha256%3A' + hexB, title: 'deleted stream' },
        { id: 'l5', url: 'https://doi.org/10.1/x', title: 'external' },
        { id: 'l6', url: '/api/paper-library/pdfs/not-a-sha', title: 'bad id' },
      ],
    };
    const out = decorateAttachmentRecord(rec, lib);
    eq(out.papers[0].paperId, 'p_ready');
    eq(out.papers[0].readerUrl, '/reader?paper=p_ready');
    eq(out.papers[0].zoteroOpen, rec.papers[0].zoteroOpen);
    eq(out.papers[1].paperId, 'p_nopdf', 'URL-only 可匹配 paperId');
    eq(out.papers[1].readerUrl, null, 'URL-only 不得给 readerUrl');
    eq(out.papers[2].paperId, 'p_pending');
    eq(out.papers[2].readerUrl, null, 'pdfStatus 非 ready 不得给 readerUrl');
    eq(out.papers[3].paperId, null, '已软删论文不参与匹配');
    eq(out.papers[3].readerUrl, null);
    eq(out.papers[4].paperId, null, 'deleted=true 不参与匹配');
    eq(out.papers[4].readerUrl, null);
    const fb = {};
    out.files.forEach(f => { fb[f.id] = f; });
    eq(fb.f1.paperId, 'p_ready', 'PDF sha256 命中活跃 ready 论文 pdf.id');
    eq(fb.f1.readerUrl, '/reader?paper=p_ready');
    eq(fb.f2.readerUrl, null, '软删论文 PDF 不匹配');
    eq(fb.f2.paperId, undefined, '未匹配 files 不写 paperId');
    eq(fb.f3.readerUrl, null, '非 PDF 文件不匹配');
    eq(fb.f3.paperId, undefined);
    eq(fb.f4.readerUrl, null, '目录不给 readerUrl');
    eq(fb.f5.readerUrl, null, 'sha256 未命中 readerUrl:null');
    const lb = {}; out.links.forEach(l => { lb[l.id] = l; });
    eq(lb.l1.url, rec.links[0].url, '链接 url 原样保留');
    eq(lb.l1.readerUrl, null, '本就指向 /reader 的链接不重复装饰');
    eq(lb.l1.paperId, undefined);
    eq(lb.l2.readerUrl, '/reader?paper=p_ready', '2026-12-27 补：绝对地址的文献库 PDF 流链接按 pdfId 命中');
    eq(lb.l2.paperId, 'p_ready');
    eq(lb.l2.url, rec.links[1].url, '装饰不改写链接 url');
    eq(lb.l3.readerUrl, '/reader?paper=p_ready2', '相对路径且冒号未编码也能命中');
    eq(lb.l4.readerUrl, null, '软删论文的 PDF 流链接不给 readerUrl');
    eq(lb.l4.paperId, undefined);
    eq(lb.l5.readerUrl, null, '外部网址不装饰');
    eq(lb.l5.paperId, undefined);
    eq(lb.l6.readerUrl, null, '非法 pdfId 不装饰');
    eq(lb.l6.paperId, undefined);

    /* 纯函数容错：坏入参不抛 */
    let threw = null, bad = null;
    try { bad = decorateAttachmentRecord(rec, null); } catch (e) { threw = e; }
    must(!threw && bad && Array.isArray(bad.papers), 'libPapers=null 应安全回退');
    eq(bad.papers[0].readerUrl, null, 'null 文献库时 readerUrl:null');
    eq(bad.papers[0].paperId, null);
    eq(bad.papers[0].zoteroOpen, rec.papers[0].zoteroOpen, '回退时保留原字段');
    must(decorateAttachmentRecord(null, lib) === null, '记录为 null 应返回 null 不抛');
    threw = null;
    try { bad = decorateAttachmentRecord({ papers: 'bad', files: 1, links: null }, lib); } catch (e) { threw = e; }
    must(!threw && bad, '畸形记录结构不应抛');

    let srv = null;
    try {
      srv = await startIsolatedServer(T, { dataDir: slice7TaskDataDir(T) });
      const pUrl = await createPaperHttp(srv.base, { title: 'URL only 216', sourceId: 'zotero:URL216' });
      const pdfBytes = makeTestPdf(1, { marker: 't216p' });
      const pPdf0 = await createPaperHttp(srv.base, { title: 'Ready PDF 216', sourceId: 'zotero:PDF216' });
      const pPdf = await uploadPdfHttp(srv.base, pPdf0.id, pdfBytes);
      const pDel0 = await createPaperHttp(srv.base, { title: 'Deleted 216', sourceId: 'zotero:DEL216' });
      const pDelUp = await uploadPdfHttp(srv.base, pDel0.id, makeTestPdf(1, { marker: 't216del' }));
      const pPend0 = await createPaperHttp(srv.base, { title: 'Pending 216', sourceId: 'zotero:PEND216' });

      const addUrl = await addAttachmentHttp(srv.base, {
        taskId: '11', kind: 'paper', zoteroKey: 'URL216', title: 'URL Attach',
      });
      const addPdf = await addAttachmentHttp(srv.base, {
        taskId: '11', kind: 'paper', zoteroKey: 'PDF216', title: 'PDF Attach',
      });
      const addDel = await addAttachmentHttp(srv.base, {
        taskId: '11', kind: 'paper', zoteroKey: 'DEL216', title: 'Deleted Attach',
      });
      const addPend = await addAttachmentHttp(srv.base, {
        taskId: '11', kind: 'paper', zoteroKey: 'PEND216', title: 'Pending Attach',
      });
      const delRes = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(pDel0.id), {
        method: 'DELETE', json: { baseUpdatedAt: pDelUp.updatedAt },
      });
      must(delRes.status === 200, '软删论文应 200：' + delRes.status + ' ' + delRes.text);

      /* 把 pending 论文的 paper.json 改为 pdfStatus='pending'（临时库根内） */
      const pendFile = path.join(srv.root, 'papers', pPend0.id, 'paper.json');
      const pendDoc = JSON.parse(fs.readFileSync(pendFile, 'utf8'));
      pendDoc.pdfStatus = 'pending';
      pendDoc.pdf = null;
      fs.writeFileSync(pendFile, JSON.stringify(pendDoc, null, 2) + '\n');

      const fPdf = await uploadFileHttp(srv.base, '11', 'paper.pdf', pdfBytes, 'application/pdf');
      const fTxt = await uploadFileHttp(srv.base, '11', 'readme.txt', Buffer.from('hello'), 'text/plain');
      const fOther = await uploadFileHttp(srv.base, '11', 'other.pdf', makeTestPdf(1, { marker: 't216other' }), 'application/pdf');

      const got = await req(srv.base, '/api/attachments?taskId=11');
      eq(got.status, 200, 'GET attachments 200：' + got.text);
      const papers = {}; got.body.papers.forEach(p => { papers[p.id] = p; });
      const files = {}; got.body.files.forEach(f => { files[f.id] = f; });
      eq(papers[addUrl.id].paperId, pUrl.id);
      eq(papers[addUrl.id].readerUrl, null, 'HTTP URL-only readerUrl:null');
      eq(papers[addPdf.id].readerUrl, '/reader?paper=' + pPdf.id);
      eq(papers[addDel.id].paperId, null, 'HTTP 软删论文不匹配');
      eq(papers[addDel.id].readerUrl, null);
      eq(papers[addPend.id].paperId, pPend0.id, '待处理论文仍可匹配 paperId');
      eq(papers[addPend.id].readerUrl, null, '非 ready 论文 readerUrl:null');
      eq(files[fPdf.id].paperId, pPdf.id, 'HTTP 上传 PDF 文件按 sha256 命中论文');
      eq(files[fPdf.id].readerUrl, '/reader?paper=' + pPdf.id);
      eq(files[fTxt.id].readerUrl, null, 'HTTP 非 PDF 文件 readerUrl:null');
      eq(files[fOther.id].readerUrl, null, 'HTTP 未命中 PDF readerUrl:null');

      /* 2026-12-27 补：链接型附件指向文献库 PDF 文件流时同样装饰 readerUrl（url 不变） */
      const streamAbs = srv.base + '/api/paper-library/pdfs/' + encodeURIComponent(pPdf.pdf.id);
      const addLinkHit = await addAttachmentHttp(srv.base, { taskId: '11', kind: 'link', url: streamAbs, title: 'stream abs' });
      const addLinkRel = await addAttachmentHttp(srv.base, {
        taskId: '11', kind: 'link', url: '/api/paper-library/pdfs/' + encodeURIComponent(pPdf.pdf.id), title: 'stream rel',
      });
      const addLinkExt = await addAttachmentHttp(srv.base, { taskId: '11', kind: 'link', url: 'https://example.org/x', title: 'external' });
      const gotLinks = await req(srv.base, '/api/attachments?taskId=11');
      const links = {}; (gotLinks.body.links || []).forEach(l => { links[l.id] = l; });
      eq(links[addLinkHit.id].readerUrl, '/reader?paper=' + pPdf.id, 'HTTP 文献库 PDF 流链接装饰 readerUrl');
      eq(links[addLinkHit.id].paperId, pPdf.id);
      eq(links[addLinkHit.id].url, streamAbs, 'HTTP 装饰不改写链接 url');
      eq(links[addLinkRel.id].readerUrl, '/reader?paper=' + pPdf.id, 'HTTP 相对路径链接同样装饰');
      eq(links[addLinkExt.id].readerUrl, null, 'HTTP 外部链接 readerUrl:null');

      /* 库根缺失：仍 200，记录未装饰（readerUrl:null）且原字段保留 */
      fs.rmSync(srv.root, { recursive: true, force: true });
      const gone = await req(srv.base, '/api/attachments?taskId=11');
      eq(gone.status, 200, '库根缺失应仍 200：' + gone.text);
      const gp = gone.body.papers.find(p => p.id === addPdf.id);
      must(!!gp && gp.readerUrl === null && gp.paperId === null, '库根缺失时返回未装饰记录（readerUrl:null）');
      eq(gp.zoteroKey, 'PDF216', '未装饰记录原字段保留');
      eq(gp.zoteroOpen, papers[addPdf.id].zoteroOpen, 'zoteroOpen 保留');

      /* 库根读异常（papers 路径不可 readdir）：仍 200 不 500 */
      fs.mkdirSync(srv.root, { recursive: true });
      fs.writeFileSync(path.join(srv.root, 'papers'), 'not a dir');
      const broken = await req(srv.base, '/api/attachments?taskId=11');
      eq(broken.status, 200, '库扫描异常应仍 200：' + broken.text);
      const bp = broken.body.papers.find(p => p.id === addUrl.id);
      must(!!bp && bp.readerUrl === null && bp.paperId === null, '扫描异常时回退未装饰记录');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-217 ================= */
  await ta('T-217 附件写入契约：addPaper/patchAttachment 可选 paperId 校验与去重、原字段语义不变（单元）', async () => {
    const dir = T.tmp('slice7-attach');
    const DOC = {
      schema: 3, savedAt: 1, domains: [{ id: 1, name: 'd', color: '#fff' }],
      active: { domainId: 1, treeId: 1 },
      trees: [{ id: 1, title: 'goal', children: [{ id: 11, title: 'task', leaf: true, hours: 1 }] }],
      island: { treeSlots: [] }, temps: [],
    };
    const GOOD = { schema: 1, version: 1, updatedAt: 1, tasks: { '11': { papers: [], files: [], links: [] } } };
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    attachmentsStore.configure({ dataDir: dir, secret: 'x' });

    const r1 = await attachmentsStore.addPaper('11', {
      zoteroKey: 'KEY1', title: 'P1', authors: 'A', year: 2020, venue: 'V',
      doi: '10.1/x', url: 'https://e.org', status: 'reading', note: 'n', paperId: 'p_abc-1',
    });
    eq(r1.paperId, 'p_abc-1', '合法 paperId 应持久化');
    eq(r1.zoteroKey, 'KEY1');
    eq(r1.title, 'P1');
    eq(r1.status, 'reading');
    eq(r1.note, 'n');
    must(typeof r1.zoteroOpen === 'string' && r1.zoteroOpen.indexOf('KEY1') >= 0, 'zoteroOpen 仍生成');

    /* 按 zoteroKey 去重：命中已有项时无 paperId 不覆盖，带合法 paperId 补写 */
    const r2 = await attachmentsStore.addPaper('11', { zoteroKey: 'KEY1', title: 'P1 updated' });
    eq(r2.id, r1.id, 'zoteroKey 去重应命中同一记录');
    eq(r2.paperId, 'p_abc-1', '缺省 paperId 不应清除已有值');
    eq(r2.title, 'P1 updated', '其它允许字段照常更新');
    eq(attachmentsStore.taskAttachments('11').papers.length, 1, '去重不得新增记录');
    const r3 = await attachmentsStore.addPaper('11', { zoteroKey: 'KEY1', paperId: 'p_new-2' });
    eq(r3.id, r1.id);
    eq(r3.paperId, 'p_new-2', '去重命中时补写新 paperId');

    /* zoteroKey 必填语义不变 */
    for (const badData of [{ title: 'no key' }, { zoteroKey: '' }, { zoteroKey: '   ' }]) {
      let e = null;
      try { await attachmentsStore.addPaper('11', badData); } catch (x) { e = x; }
      must(e && e.status === 400, '缺 zoteroKey 应 400：' + JSON.stringify(badData));
    }
    /* 非法非空 paperId 400 且不写入 */
    for (const badPid of ['not-prefixed', 'p_bad space', 'p_bad/slash', 'p_bad?x', 123, {}, []]) {
      let e = null;
      try {
        await attachmentsStore.addPaper('11', { zoteroKey: 'KEY2', title: 'bad', paperId: badPid });
      } catch (x) { e = x; }
      must(e && e.status === 400, '非法 paperId 应 400：' + JSON.stringify(badPid));
    }
    eq(attachmentsStore.taskAttachments('11').papers.length, 1, '非法写入不得留下记录');

    /* patchAttachment：支持改/清 paperId，原允许字段语义不变 */
    let patched = await attachmentsStore.patchAttachment('11', r1.id, {
      title: 'Renamed', status: 'read', paperId: 'p_patch-3',
    });
    eq(patched.paperId, 'p_patch-3');
    eq(patched.title, 'Renamed');
    eq(patched.status, 'read');
    let e = null;
    try { await attachmentsStore.patchAttachment('11', r1.id, { paperId: 'bad pid' }); } catch (x) { e = x; }
    must(e && e.status === 400, 'patch 非法 paperId 应 400');
    let hit = attachmentsStore.taskAttachments('11').papers.find(p => p.id === r1.id);
    eq(hit.paperId, 'p_patch-3', '非法 patch 不得改坏原 paperId');
    eq(hit.title, 'Renamed', '非法 patch 不得改坏其它字段');
    patched = await attachmentsStore.patchAttachment('11', r1.id, { paperId: null });
    eq(patched.paperId, undefined, 'patch paperId:null 清除');
    hit = attachmentsStore.taskAttachments('11').papers.find(p => p.id === r1.id);
    eq(hit.paperId, undefined, '清除后记录不再有 paperId');
    patched = await attachmentsStore.patchAttachment('11', r1.id, {});
    eq(patched.title, 'Renamed', '空 patch 不破坏原字段');
    patched = await attachmentsStore.patchAttachment('11', r1.id, { paperId: undefined });
    eq(patched.title, 'Renamed', 'paperId:undefined 作为未提供处理');
    must(!('paperId' in patched), '未提供 paperId 不凭空写入');
  });

  /* ================= T-218 ================= */
  await ta('T-218 前端统一 attachmentOpenTarget 与详情栏/附件弹窗链接渲染（DOM 桩）', async () => {
    await withFakeBrowser(async (b) => {
      b.doc.querySelectorAll = function () { return []; };
      const cacheBust = '?slice7-t218=' + Date.now();
      const att = await import('../src/attachments.js' + cacheBust);
      const gov = await import('../src/gov-ui.js' + cacheBust);
      const insp = await import('../src/inspector.js' + cacheBust);

      /* 纯函数 attachmentOpenTarget */
      let t = att.attachmentOpenTarget({ readerUrl: '/reader?paper=p_1', zoteroOpen: 'zotero://select/library/items/K' }, 'paper');
      eq(t.href, '/reader?paper=p_1');
      eq(t.isReader, true);
      eq(t.external, false);
      must(/LXP|阅读器/.test(t.label) && /LXP|阅读器/.test(t.title), '阅读器文案应含「LXP」或「阅读器」');
      t = att.attachmentOpenTarget({ readerUrl: '/reader?paper=p_file' }, 'file');
      eq(t.href, '/reader?paper=p_file');
      eq(t.isReader, true);
      must(/LXP|阅读器/.test(t.label), '文件阅读器文案应含阅读器');
      t = att.attachmentOpenTarget({ readerUrl: '/reader?paper=p', zoteroOpen: 'zotero://x' }, 'paper');
      eq(t.href, '/reader?paper=p', '有合法 readerUrl 应优先');
      t = att.attachmentOpenTarget({ readerUrl: 'https://evil.example/x', zoteroOpen: 'zotero://select/library/items/K' }, 'paper');
      eq(t.href, 'zotero://select/library/items/K', '非法 readerUrl 必须回退 zoteroOpen');
      eq(t.isReader, false);
      eq(t.label, '在 Zotero 中打开', '回退 Zotero 文案明确');
      eq(t.external, true);
      t = att.attachmentOpenTarget({ readerUrl: '/reader?paper=', zoteroOpen: 'zotero://x' }, 'paper');
      eq(t.href, 'zotero://x', '空 paper 参数不视为合法阅读器链接');
      t = att.attachmentOpenTarget({ readerUrl: '/reader?paper=p_1', zoteroOpen: 'zotero://x' }, 'file');
      eq(t.href, '/reader?paper=p_1', 'file 也优先合法 readerUrl');
      t = att.attachmentOpenTarget({ downloadUrl: '/api/files/f1?exp=1&sig=s' }, 'file');
      eq(t.href, '/api/files/f1?exp=1&sig=s');
      eq(t.label, '下载');
      eq(t.external, false);
      t = att.attachmentOpenTarget({}, 'paper');
      eq(t, null, '无任何可用链接应返回 null（纯文本，不渲染死链）');
      t = att.attachmentOpenTarget({ downloadUrl: '' }, 'file');
      eq(t, null);
      /* 2026-12-27 补：链接型附件（kind='link'）优先 readerUrl，否则回退原 url */
      t = att.attachmentOpenTarget({ readerUrl: '/reader?paper=p_link', url: 'http://127.0.0.1:8081/api/paper-library/pdfs/sha256%3Aaa' }, 'link');
      eq(t.href, '/reader?paper=p_link', '链接型附件优先合法 readerUrl');
      eq(t.isReader, true);
      eq(t.kind, 'link');
      must(/LXP|阅读器/.test(t.title), '链接命中阅读器时提示文案含阅读器');
      t = att.attachmentOpenTarget({ readerUrl: null, url: 'https://example.org' }, 'link');
      eq(t.href, 'https://example.org', '无 readerUrl 的链接回退原 url');
      eq(t.isReader, false);
      eq(t.external, true);
      t = att.attachmentOpenTarget({ readerUrl: 'javascript:alert(1)', url: 'https://example.org' }, 'link');
      eq(t.href, 'https://example.org', '非法 readerUrl 的链接回退原 url');
      eq(att.attachmentOpenTarget({ readerUrl: null, url: '' }, 'link'), null, '空 url 链接返回 null');

      /* 详情栏渲染 */
      const data = {
        taskId: '11',
        papers: [
          { id: 'a1', zoteroKey: 'KEY1', title: 'Reader Paper', authors: 'Ann', year: 2024, venue: 'Venue',
            doi: '10.1/x', status: 'reading', readerUrl: '/reader?paper=p_reader',
            zoteroOpen: 'zotero://select/library/items/KEY1' },
          { id: 'a2', zoteroKey: 'KEY2', title: 'Fallback Paper', status: 'unread',
            readerUrl: null, zoteroOpen: 'zotero://select/library/items/KEY2' },
          { id: 'a3', title: 'No Link Paper', readerUrl: null, zoteroOpen: '' },
        ],
        files: [
          { id: 'f1', name: 'deliverable.pdf', kind: 'file', storage: 'copy', size: 2048,
            readerUrl: '/reader?paper=p_file', downloadUrl: '/api/files/f1?exp=1&sig=s' },
          { id: 'f2', name: 'notes.txt', kind: 'file', storage: 'copy', size: 10,
            readerUrl: null, downloadUrl: '/api/files/f2?exp=1&sig=s' },
        ],
        links: [
          { id: 'l1', url: 'https://example.org' },
          { id: 'l2', url: 'http://127.0.0.1:8081/api/paper-library/pdfs/sha256%3Aaa', title: 'Lib PDF Link', readerUrl: '/reader?paper=p_link' },
          { id: 'l3', url: '', title: 'Dead Link', readerUrl: null },
        ],
      };
      const html = insp.attachmentsHTML({ id: '11', zone: null }, data);
      must(html.indexOf('href="/reader?paper=p_link"') >= 0, '2026-12-27 补：详情栏文献库 PDF 流链接应渲染 readerUrl');
      must(html.indexOf('href="http://127.0.0.1:8081/api/paper-library/pdfs/sha256%3Aaa"') < 0, '已命中文献库的链接不得再渲染 PDF 流地址');
      must(html.indexOf('href="https://example.org"') >= 0, '普通外部链接仍渲染原 url');
      must(/<span>Dead Link<\/span>/.test(html), '空 url 链接渲染纯文本，不渲染死链');
      must(html.indexOf('href="/reader?paper=p_reader"') >= 0, '详情栏论文应渲染 readerUrl');
      must(html.indexOf('target="_blank" rel="noopener"') >= 0, '详情栏链接应 target=_blank + rel=noopener');
      must(html.indexOf('在 LXP 阅读器中打开') >= 0, '详情栏阅读器文案应含「LXP」/「阅读器」');
      must(html.indexOf('href="zotero://select/library/items/KEY2"') >= 0, '无 readerUrl 论文应回退 zoteroOpen');
      must(html.indexOf('在 Zotero 中打开') >= 0, 'Zotero 回退文案应为「在 Zotero 中打开」');
      must(html.indexOf('href="/reader?paper=p_file"') >= 0, 'PDF 文件应渲染 readerUrl');
      must(html.indexOf('href="/api/files/f2?exp=1&amp;sig=s"') >= 0, '非 PDF 文件回退 downloadUrl（HTML 转义 &）');
      const anchors = html.match(/<a\b[^>]*>/g) || [];
      anchors.forEach(function (a) {
        if (/href="(?:zotero:|https?:|\/reader\?|\/api\/files\/)/.test(a)) {
          must(/target="_blank"/.test(a), '外链/下载链接缺 target=_blank：' + a);
          must(/rel="noopener"/.test(a), '链接缺 rel=noopener：' + a);
        }
      });
      /* 无可用链接的论文不渲染死链（仅纯文本 span） */
      must(html.indexOf('<span class="pi-ptitle">No Link Paper</span>') >= 0, '无链接论文应渲染纯文本');

      /* 附件弹窗 govPapersDialog DOM 桩 */
      const taskId = 't218_task_' + Date.now();
      const fetchMock = function (url) {
        const u = String(url);
        if (u.indexOf('/api/attachments?taskId=' + encodeURIComponent(taskId)) === 0)
          return Promise.resolve(mkRes(Object.assign({ taskId: taskId }, data)));
        if (u.indexOf('/api/attachments/summary') === 0)
          return Promise.resolve(mkRes({ tasks: {} }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      globalThis.fetch = fetchMock;
      await gov.govPapersDialog({ id: taskId, title: '附件对话测试任务' });
      await drain(4);
      const ov = b.body._children.find(c => c.className === 'gv-ov');
      must(!!ov, 'govPapersDialog 应创建 .gv-ov 对话框');
      const ovHtml = String(ov._html || '');
      must(ovHtml.indexOf('href="/reader?paper=p_reader"') >= 0, '弹窗论文应渲染 readerUrl');
      must(ovHtml.indexOf('在 LXP 阅读器中打开') >= 0, '弹窗阅读器文案应含「LXP」/「阅读器」');
      must(ovHtml.indexOf('href="zotero://select/library/items/KEY2"') >= 0, '弹窗 fallback 论文回退 zoteroOpen');
      must(ovHtml.indexOf('在 Zotero 中打开') >= 0, '弹窗 Zotero 回退文案应为「在 Zotero 中打开」');
      must(ovHtml.indexOf('href="/reader?paper=p_file"') >= 0, '弹窗文件应渲染 readerUrl');
      must(ovHtml.indexOf('href="/reader?paper=p_link"') >= 0, '2026-12-27 补：弹窗文献库 PDF 流链接应渲染 readerUrl');
      must(ovHtml.indexOf('/api/paper-library/pdfs/') < 0, '弹窗不得再渲染已命中文献库的 PDF 流地址');
      must(ovHtml.indexOf('由 Zotero 打开') < 0, '弹窗底部不得再写死「由 Zotero 打开」');
      must(ovHtml.indexOf('来自 LXP 附件库') >= 0, '弹窗说明应改为 LXP 附件库');
      const ovAnchors = ovHtml.match(/<a\b[^>]*>/g) || [];
      ovAnchors.forEach(function (a) {
        if (/href="(?:zotero:|https?:|\/reader\?|\/api\/files\/)/.test(a)) {
          must(/target="_blank"/.test(a), '弹窗链接缺 target=_blank：' + a);
          must(/rel="noopener"/.test(a), '弹窗链接缺 rel=noopener：' + a);
        }
      });
    });
  });

  /* ================= T-219 ================= */
  await ta('T-219 选区工具条纯定位：末行右下端点优先与 hostRect 相对坐标换算（纯函数）', async () => {
    const rects = [
      { left: 10, top: 10, right: 100, bottom: 30, width: 90, height: 20 },
      { left: 20, top: 80, right: 180, bottom: 100, width: 160, height: 20 },
    ];
    const pos = computeSelectionToolbarPos(rects, 1024, 768, 200, 30);
    eq(pos.placement, 'below');
    near(pos.left, 180 - 200 * 0.35, 1e-9, 'left 应按末行 right - 0.35*barW');
    near(pos.top, 100 + 8, 1e-9, 'top 应在末行 bottom+8，而非 union 左上');
    must(pos.left > 10 + 8 + 50 && pos.top > 30, '不得退回首行/并集左上');
    /* 末行带 width/height 字段（无 right/bottom）也能算 */
    const pos2 = computeSelectionToolbarPos([
      { left: 10, top: 20, width: 50, height: 10 },
      { left: 100, top: 50, width: 80, height: 20 },
    ], 1024, 768, 200, 30);
    near(pos2.left, 180 - 200 * 0.35, 1e-9);
    near(pos2.top, 70 + 8, 1e-9);
    /* hostRect 偏移：输出相对 host 的 left/top */
    const host = { left: 50, top: 30, width: 800, height: 600 };
    const pos3 = computeSelectionToolbarPos(rects, 1024, 768, 200, 30, host);
    near(pos3.left, pos.left - 50, 1e-9, 'hostRect.left 应从 left 扣除');
    near(pos3.top, pos.top - 30, 1e-9, 'hostRect.top 应从 top 扣除');
    /* 非法中间 rect 跳过，取最后一个有效 rect */
    const pos4 = computeSelectionToolbarPos([
      { left: 1, top: 2, right: 101, bottom: 22 },
      { left: NaN, top: 3, right: 10, bottom: 20 },
      { left: 300, top: 400, right: 320, bottom: 420 },
      { left: 0, top: 0, right: 0, bottom: 0 },
    ], 1024, 768, 100, 20);
    near(pos4.left, 320 - 100 * 0.35, 1e-9, '最后一个有效 rect 应为 300..320');
    near(pos4.top, 420 + 8, 1e-9);
    eq(pos4.placement, 'below');
  });

  /* ================= T-220 ================= */
  await ta('T-220 选区工具条边界翻转与钳制、DOM 桩缺方法容错（纯函数）', async () => {
    /* 超右界左移：left+barW <= vw-8 */
    const right = computeSelectionToolbarPos(
      [{ left: 800, top: 100, right: 1000, bottom: 120 }], 1024, 768, 300, 30);
    near(right.left, 1024 - 300 - 8, 1e-9, '超右界应钳到 vw-barW-8');
    must(right.left + 300 <= 1024 - 8 + 1e-9, 'left+barW 应 <= vw-8');
    eq(right.placement, 'below');

    /* 超下界翻到末行上方：vy = last.top - barH - 8 */
    const bottom = computeSelectionToolbarPos(
      [{ left: 100, top: 360, right: 220, bottom: 380 }], 1024, 400, 120, 40);
    eq(bottom.placement, 'above');
    near(bottom.top, 360 - 40 - 8, 1e-9, '超下界应翻到末行上方');
    near(bottom.left, 220 - 120 * 0.35, 1e-9);

    /* 上方也放不下时 top 钳到 8 */
    const tinyV = computeSelectionToolbarPos(
      [{ left: 10, top: 20, right: 60, bottom: 50 }], 1024, 60, 100, 40);
    eq(tinyV.placement, 'above');
    near(tinyV.top, 8, 1e-9, '翻上后 top 至少 8');

    /* 极端小屏：左右/上下均钳在安全范围，不出 NaN */
    const tiny = computeSelectionToolbarPos(
      [{ left: 10, top: 10, right: 90, bottom: 40 }], 100, 60, 300, 40);
    must(!!tiny, '小屏仍应返回可用的钳制结果');
    near(tiny.left, 8, 1e-9, '小屏 left 钳到 8');
    must(tiny.left >= 8 && tiny.left <= Math.max(8, 100 - 300 - 8), '小屏 left 钳制范围');
    near(tiny.top, 8, 1e-9, '小屏 top 钳到 8');
    must(Number.isFinite(tiny.left) && Number.isFinite(tiny.top), '结果必须有限');

    /* 空/缺字段/NaN/非法非数组输入返回 null 不抛错 */
    const badInputs = [
      [null, 1024, 768, 100, 30],
      [[], 1024, 768, 100, 30],
      [[{ left: NaN, top: 1, right: 2, bottom: 3 }], 1024, 768, 100, 30],
      [[{ left: 1, top: 1 }], 1024, 768, 100, 30],
      [[{ left: 1, top: 1, width: 0, height: 0 }], 1024, 768, 100, 30],
      [[{ left: 'x', top: 1, right: 2, bottom: 3 }], 1024, 768, 100, 30],
      [[{ left: 1, top: 1, right: 100, bottom: 30 }], 0, 768, 100, 30],
      [[{ left: 1, top: 1, right: 100, bottom: 30 }], 1024, -1, 100, 30],
      [[{ left: 1, top: 1, right: 100, bottom: 30 }], NaN, 768, 100, 30],
      [[{ left: 1, top: 1, right: 100, bottom: 30 }], 1024, 768, NaN, 30],
      [{ not: 'array' }, 1024, 768, 100, 30],
    ];
    badInputs.forEach(function (args, i) {
      let out = 'NOT_RETURNED';
      try { out = computeSelectionToolbarPos.apply(null, args); } catch (e) {
        throw new Error('非法输入不应抛错 #' + i + '：' + e.message);
      }
      eq(out, null, '非法输入应返回 null #' + i);
    });

    /* DOM 桩缺方法/空选区容错 */
    eqj(extractRangeClientRects(null), [], 'range=null 应返回 []');
    eqj(extractRangeClientRects({}), [], '缺 getClientRects 方法应返回 []');
    eqj(extractRangeClientRects({ getClientRects() { throw new Error('no dom'); } }), [], 'getClientRects 抛错应降级 []');
    eqj(extractRangeClientRects({ getClientRects() { return null; } }), [], 'clientRects=null 返回 []');
    eqj(extractRangeClientRects({ getClientRects() { return [{ left: NaN, top: 0, right: 1, bottom: 1 }]; } }),
      [], 'NaN 字段应被过滤');
    eqj(extractRangeClientRects({ getClientRects() { return [{ left: 10, top: 20, width: 30, height: 10 }]; } }),
      [{ left: 10, top: 20, right: 40, bottom: 30, width: 30, height: 10 }],
      '缺 right/bottom 由 width/height 推算');
    eqj(pageRectsToClientRects(null, { left: 0, top: 0, width: 100, height: 200 }), [],
      'rects=null 返回 []');
    eqj(pageRectsToClientRects([[0.1, 0.2, 0.5, 0.4]], { left: 0, top: 0, width: 0, height: 0 }), [],
      '零尺寸 pageRect 返回 []');
  });

  /* ================= T-221 ================= */
  await ta('T-221 /reader 选区工具条跟随定位：CSS 非固定钉底、JS 写 left/top、清空隐藏、提问按钮冻结快照（DOM 桩）', async () => {
    const css = stripCssComments(fs.readFileSync(new URL('../src/reader-window.css', import.meta.url), 'utf8'));
    const selBody = cssRuleBody(css, '.rdr-sel-bar');
    const askBody = cssRuleBody(css, '.rdr-ask-btn');
    must(!!selBody && /position\s*:\s*absolute/.test(selBody), '.rdr-sel-bar 应为 absolute 跟随定位');
    must(!!askBody && /position\s*:\s*absolute/.test(askBody), '.rdr-ask-btn 应为 absolute 跟随定位');
    must(!/(?:^|;)\s*bottom\s*:\s*(?:16px|56px)\b/.test(selBody), '.rdr-sel-bar 不得固定 bottom:16px/56px');
    must(!/(?:^|;)\s*left\s*:\s*50%/.test(selBody), '.rdr-sel-bar 不得固定 left:50%');
    must(!/(?:^|;)\s*bottom\s*:\s*(?:16px|56px)\b/.test(askBody), '.rdr-ask-btn 不得固定 bottom:16px/56px');
    must(!/(?:^|;)\s*left\s*:\s*50%/.test(askBody), '.rdr-ask-btn 不得固定 left:50%');

    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(1000);
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const paper = makeReadyPaper('p_s7sel', 'Toolbar Paper 221');
      const calls = [];
      const fetchImpl = function (url, init) {
        const method = (init && init.method) || 'GET';
        let body = null;
        if (init && typeof init.body === 'string') {
          try { body = JSON.parse(init.body); } catch (_) { body = null; }
        }
        calls.push({ url: String(url), method: method, body: body });
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [] }));
        if (String(url).indexOf('/api/paper-library/context/questions') === 0 && method === 'POST')
          return Promise.resolve(mkRes({ ok: true }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const pdfState = { opts: [], destroyed: 0 };
      function pdfFactory(cfg) {
        pdfState.opts.push(cfg);
        return {
          setAnchors() {}, goToAnchor() { return true; }, goToPage() {},
          getVisibleAnchors() { return []; }, clearSelection() {},
          destroy() { pdfState.destroyed++; },
        };
      }
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=' + paper.id, win: b.win, doc: b.doc,
        fetchImpl: fetchImpl, channel: makeIdleChannel(), pdfFactory: pdfFactory,
        toastFn: function () {}, now: clock.now,
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain(8);
        eq(ctl.getState().pageState, 'reading', '应进入 reading');
        const pdfOpts = pdfState.opts[0];
        must(!!pdfOpts && typeof pdfOpts.onSelection === 'function', 'pdfFactory 应收到回调');
        const selBar = findByClass(root, 'rdr-sel-bar')[0];
        const askBtn = findByClass(root, 'rdr-ask-btn')[0];
        must(!!selBar && !!askBtn, '缺 .rdr-sel-bar / .rdr-ask-btn');
        eq(selBar.hidden, true, '初始工具条应隐藏');

        const rects = [
          { left: 100, top: 100, right: 220, bottom: 120, width: 120, height: 20 },
          { left: 100, top: 200, right: 300, bottom: 220, width: 200, height: 20 },
        ];
        b.win.getSelection = function () { return makeFakeRangeSelection(rects); };
        const sel = {
          page: 2, pageLabel: '2', rects: [[0.1, 0.2, 0.8, 0.25]],
          quote: '选区原文 221', selectedText: '选区原文 221', contextBefore: '前文', contextAfter: '后文',
        };
        pdfOpts.onSelection(sel);
        eq(selBar.hidden, false, '选中文字后工具条应显示');
        eq(askBtn.hidden, false, '选中文字后提问按钮应显示');
        eq(selBar.style.left, '188px', '工具条 left 应写入相对定位值（300-320*0.35=188）');
        eq(selBar.style.top, '228px', '工具条 top 应写入末行 bottom+8=228');
        must(askBtn.style.left && askBtn.style.top, '提问按钮应写 left/top 跟随');

        /* 清空选区 → 隐藏 */
        b.win.getSelection = function () { return null; };
        pdfOpts.onSelection(null);
        eq(selBar.hidden, true, '清空选区后工具条应隐藏');
        eq(askBtn.hidden, true, '清空选区后提问按钮应隐藏');

        /* 选区后点提问：冻结快照打开面板；空选区回调不误关 */
        b.win.getSelection = function () { return makeFakeRangeSelection(rects); };
        pdfOpts.onSelection(sel);
        askBtn.onclick();
        const askPanel = findByClass(root, 'rdr-ask-panel')[0];
        must(!!askPanel && askPanel.hidden === false, '点提问后面板应显示');
        eq(ctl.getState().panelOpen, true, 'panelOpen 应为 true');
        b.win.getSelection = function () { return null; };
        pdfOpts.onSelection(null);
        eq(ctl.getState().panelOpen, true, 'onSelection(null) 不得关闭提问面板');
        eq(askPanel.hidden, false, '面板 DOM 仍应可见');
        eq(selBar.hidden, true, '空选区只隐藏跟随工具条');
        /* 空选区回调后发送：仍携带打开面板时冻结的选区原文（panelSnapshot 未清） */
        const askSend = findByClass(root, 'rdr-ask-send')[0];
        must(!!askSend && typeof askSend.onclick === 'function', '缺 .rdr-ask-send');
        askSend.onclick();
        await waitFor(function () {
          return calls.some(c => c.method === 'POST' && c.url.indexOf('/api/paper-library/context/questions') === 0);
        }, 1500);
        const qCall = calls.find(c => c.method === 'POST' &&
          c.url.indexOf('/api/paper-library/context/questions') === 0);
        must(!!qCall, '应发出 POST /context/questions');
        must(!!qCall.body && !!qCall.body.snapshot && !!qCall.body.snapshot.anchor,
          '发送体应带冻结 snapshot.anchor');
        eq(qCall.body.snapshot.anchor.quote, '选区原文 221', '冻结快照 quote 不得被空选区清掉');
        eq(qCall.body.snapshot.anchor.page, 2, '冻结快照 page 不变');
        await drain(8);
        eq(ctl.getState().panelOpen, false, '发送成功后按原状态机收起面板');
        calls.forEach(function (c) {
          must(c.method === 'GET' || c.url.indexOf('/api/paper-library/context/') === 0,
            '阅读器非 GET 仅允许 context 内存槽');
        });
      } finally {
        ctl.destroy();
      }
      eq(clock.pending(), 0, 'destroy 后假时钟无残留定时器');
    });
  });

  /* ================= T-222 ================= */
  await ta('T-222 /reader 提问面板贴工具条弹出、边缘翻转且打开期间空选区不误关（DOM 桩）', async () => {
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(2000);
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const paper = makeReadyPaper('p_s7ask', 'Ask Panel Paper 222');
      const calls = [];
      const fetchImpl = function (url, init) {
        const method = (init && init.method) || 'GET';
        let body = null;
        if (init && typeof init.body === 'string') {
          try { body = JSON.parse(init.body); } catch (_) { body = null; }
        }
        calls.push({ url: String(url), method: method, body: body });
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [] }));
        if (String(url).indexOf('/api/paper-library/context/questions') === 0 && method === 'POST')
          return Promise.resolve(mkRes({ ok: true }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const pdfState = { opts: [] };
      function pdfFactory(cfg) {
        pdfState.opts.push(cfg);
        return {
          setAnchors() {}, goToAnchor() { return true; }, goToPage() {},
          getVisibleAnchors() { return []; }, clearSelection() {}, destroy() {},
        };
      }
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=' + paper.id, win: b.win, doc: b.doc,
        fetchImpl: fetchImpl, channel: makeIdleChannel(), pdfFactory: pdfFactory,
        toastFn: function () {}, now: clock.now,
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain(8);
        const pdfOpts = pdfState.opts[0];
        const selBar = findByClass(root, 'rdr-sel-bar')[0];
        const askBtn = findByClass(root, 'rdr-ask-btn')[0];
        const askPanel = findByClass(root, 'rdr-ask-panel')[0];
        must(!!selBar && !!askBtn && !!askPanel, '缺工具条/提问按钮/面板元素');

        /* 正常位置：面板在工具条/提问按钮下方，处于视口内 */
        const midRects = [
          { left: 100, top: 100, right: 220, bottom: 120 },
          { left: 100, top: 200, right: 300, bottom: 220 },
        ];
        b.win.getSelection = function () { return makeFakeRangeSelection(midRects); };
        const selMid = {
          page: 1, pageLabel: '1', rects: [[0.1, 0.2, 0.7, 0.3]],
          quote: '中部选区 222', selectedText: '中部选区 222', contextBefore: '', contextAfter: '',
        };
        pdfOpts.onSelection(selMid);
        askBtn.onclick();
        eq(ctl.getState().panelOpen, true);
        eq(askPanel.hidden, false, '面板应可见');
        const selTop = parseFloat(selBar.style.top);
        const askLeft = parseFloat(askBtn.style.left);
        const askTop = parseFloat(askBtn.style.top);
        const panelLeft = parseFloat(askPanel.style.left);
        const panelTop = parseFloat(askPanel.style.top);
        must(Number.isFinite(selTop) && Number.isFinite(panelLeft) && Number.isFinite(panelTop), '面板/工具条应写数值 left/top');
        near(selTop, 228, 1e-9, '工具条在末行下方');
        near(panelTop, askTop + 30 + 8, 1e-9, '面板应在提问按钮下方 8px 弹出');
        must(panelTop > askTop && panelTop > selTop, '面板应位于工具条下方');
        must(panelLeft >= 8 && panelLeft + 320 <= 1024 - 8 + 1e-9, '面板 left 在视口内');
        must(panelTop >= 8 && panelTop + 180 <= 768 - 8 + 1e-9, '面板 top 在视口内');
        near(askLeft, 188 + 320 + 8, 1e-9, '提问按钮跟随工具条右侧');

        b.win.getSelection = function () { return null; };
        pdfOpts.onSelection(null);
        eq(ctl.getState().panelOpen, true, 'onSelection(null) 不关闭面板');
        eq(askPanel.hidden, false, '面板仍可见');
        eq(askPanel.style.left, panelLeft + 'px', '面板位置固定在打开时锚点');
        eq(askPanel.style.top, panelTop + 'px', '面板位置固定在打开时锚点');
        /* 空选区回调后发送：冻结快照仍在，面板保持打开直到发送成功才收起 */
        const askSend = findByClass(root, 'rdr-ask-send')[0];
        must(!!askSend && typeof askSend.onclick === 'function', '缺 .rdr-ask-send');
        askSend.onclick();
        await waitFor(function () {
          return calls.some(c => c.method === 'POST' && c.url.indexOf('/api/paper-library/context/questions') === 0);
        }, 1500);
        const qCall = calls.find(c => c.method === 'POST' &&
          c.url.indexOf('/api/paper-library/context/questions') === 0);
        must(!!qCall && qCall.body && qCall.body.snapshot && qCall.body.snapshot.anchor,
          '发送体应带冻结 snapshot.anchor');
        eq(qCall.body.snapshot.anchor.quote, '中部选区 222', '冻结快照 quote 不得被空选区清掉');
        eq(qCall.body.snapshot.anchor.page, 1, '冻结快照 page 不变');
        await drain(8);
        eq(ctl.getState().panelOpen, false, '发送成功后按原状态机收起');

        /* 近右下角：工具条翻到末行上方，面板也翻到按钮上方且钳在视口内 */
        const lowRects = [
          { left: 800, top: 720, right: 1000, bottom: 740, width: 200, height: 20 },
        ];
        b.win.getSelection = function () { return makeFakeRangeSelection(lowRects); };
        const selLow = {
          page: 2, pageLabel: '2', rects: [[0.2, 0.3, 0.7, 0.4]],
          quote: '底部选区 222', selectedText: '底部选区 222', contextBefore: '', contextAfter: '',
        };
        pdfOpts.onSelection(selLow);
        near(parseFloat(selBar.style.top), 720 - 32 - 8, 1e-9, '近下界工具条应翻到末行上方');
        askBtn.onclick();
        eq(askPanel.hidden, false, '翻转后仍应显示面板');
        const pLeft = parseFloat(askPanel.style.left);
        const pTop = parseFloat(askPanel.style.top);
        const bTop = parseFloat(askBtn.style.top);
        must(Number.isFinite(pLeft) && Number.isFinite(pTop), '翻转后应写数值位置');
        must(pLeft >= 8 && pLeft + 320 <= 1024 - 8 + 1e-9, '翻转后 left 钳在视口内');
        must(pTop >= 8 && pTop + 180 <= 768 - 8 + 1e-9, '翻转后 top 钳在视口内');
        must(pTop + 180 <= bTop + 1e-9 || pTop < bTop, '底部放不下时面板应翻到按钮上方');
      } finally {
        ctl.destroy();
      }
      eq(clock.pending(), 0, 'destroy 后假时钟无残留定时器');
    });
  });

  /* ================= T-223 ================= */
  await ta('T-223 嵌入浮层 #plrSelBtn 末行右下定位与改锚点文案、canvas-remote 隐藏规则保留（DOM 桩）', async () => {
    const css = stripCssComments(fs.readFileSync(new URL('../src/paper-library.css', import.meta.url), 'utf8'));
    must(/\.plr-overlay\.plr-remote[^{}]*\.plr-sel-btn[^{}]*\{[^}]*display\s*:\s*none/.test(css),
      'paper-library.css 必须保留 canvas-remote 下 .plr-sel-btn 隐藏规则');

    const pid = 'p_s7emb';
    const note = makeAnchoredNote(pid, 'pn_1', '原笔记正文', {
      page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: '原锚点引文',
    });
    const paper = makeReadyPaper(pid, 'Embedded Paper 223');
    const layout = {
      schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
      updatedAt: 'T_srv_223',
    };
    await withFakeBrowser(async (b) => {
      const calls = [];
      const fetchImpl = function (url, init) {
        const u = String(url), method = String((init && init.method) || 'GET').toUpperCase();
        calls.push({ url: u, method: method });
        if (u === '/api/paper-library/papers/' + pid && method === 'GET')
          return Promise.resolve(mkRes({
            paper: paper, notes: [note], layout: layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (u === '/api/paper-library/papers/' + pid + '/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        if (/\/notes$/.test(u)) return Promise.resolve(mkRes({ notes: [note] }));
        if (u.indexOf('/api/paper-library/pdfs/') === 0)
          return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob(['%PDF-1.4'])) });
        if (u.indexOf('/api/attachments/summary') === 0) return Promise.resolve(mkRes({ tasks: {} }));
        if (method === 'PUT')
          return Promise.resolve(mkRes({ layout: Object.assign({}, layout, { updatedAt: 'T2' }) }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const opened = await openReaderInFakeDyn(b, pid, paper.title, fetchImpl);
      const mod = opened.mod, el = opened.el;
      try {
        /* 等便利贴卡片渲染 */
        let layer = null, card = null;
        for (let i = 0; i < 80 && !card; i++) {
          await tick();
          layer = el.querySelector('#plrStickyLayer');
          if (layer && layer._children.length) card = layer._children[0];
        }
        must(!!card, '未渲染便利贴卡片');
        eq(card.className.split(/\s+/).includes('plr-sticky'), true, '卡片类名应为 .plr-sticky');
        eq(el.className.indexOf('plr-remote') < 0, true, '默认嵌入式阅读器不应带 plr-remote');

        /* 多行选区：按钮 top 接近末行 bottom+8，而不是并集 top-34 */
        const rects = [
          { left: 100, top: 100, right: 220, bottom: 120, width: 120, height: 20 },
          { left: 100, top: 300, right: 260, bottom: 320, width: 160, height: 20 },
        ];
        b.win.getSelection = function () { return makeFakeRangeSelection(rects); };
        const sel = {
          page: 1, pageLabel: '1', rects: [[0.1, 0.2, 0.6, 0.3]], quote: '嵌入选区 223', selectedText: '嵌入选区 223',
        };
        mod.handleSelection(sel);
        const btn = el.querySelector('#plrSelBtn');
        eq(btn.hidden, false, '选区后 #plrSelBtn 应显示');
        eq(btn.textContent, '＋ 锚定这条选区', '默认文案');
        near(parseFloat(btn.style.top), 320 + 8, 1e-9, '嵌入浮层按钮 top 应在末行 bottom+8');
        near(parseFloat(btn.style.left), 260 - 320 * 0.35, 1e-9, '嵌入浮层按钮 left 按末行右缘');
        must(Math.abs(parseFloat(btn.style.top) - (100 - 34)) > 50, '不应沿用并集 top-34 定位');

        /* 进入改锚点模式：点卡片编辑 → 编辑器「改锚点」按钮 */
        const editStub = card.querySelector('[data-act="edit"]');
        must(typeof editStub.onclick === 'function', '卡片缺编辑按钮回调');
        editStub.onclick();
        const bodyEl = card.querySelector('.plr-sticky-body');
        must(bodyEl._children.length >= 1, '编辑器未渲染到卡片');
        const editorEl = bodyEl._children[0];
        const reBtn = walkEls(editorEl).find(x => x.textContent === '改锚点' && typeof x.onclick === 'function');
        must(!!reBtn, '编辑器缺「改锚点」按钮');
        reBtn.onclick();
        mod.handleSelection(sel);
        eq(btn.textContent, '确认新锚点', '改锚点模式下按钮文案应为「确认新锚点」');
        eq(btn.hidden, false, '改锚点选区后按钮应显示');
        near(parseFloat(btn.style.top), 328, 1e-9, '改锚点模式仍按末行右下定位');
      } finally {
        await Promise.race([
          mod.closeReader(),
          new Promise(function (resolve) { setTimeout(resolve, 1500); }),
        ]);
        await drain(8);
      }
    });
  });

  /* ================= T-224 ================= */
  await ta('T-224 PDF Ctrl/Meta+wheel 被 preventDefault 且只改本阅读器 scale（DOM 桩）', async () => {
    const raf = makeRafHarness();
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?slice7-t224=' + Date.now());
      const net = patchPdfDom(b);
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      const reader = mod.createPdfReader({
        container: container,
        url: '/api/paper-library/pdfs/sha256:' + 'b'.repeat(64),
        headers: {},
        pdfjsLib: makeFakePdfjs(),
      });
      try {
        await waitBoxesNear(container, 1);
        raf.flush();
        const got = boxesOf(container);
        const scrollEl = got.scrollEl;
        const wheelRecs = net.records.filter(r => r.el === scrollEl && r.type === 'wheel');
        must(wheelRecs.length === 1, '应在 PDF 滚动容器注册 1 个 wheel 监听，实得 ' + wheelRecs.length);
        must(wheelRecs[0].options && wheelRecs[0].options.passive === false,
          'wheel 监听必须非被动 {passive:false}');
        const handlers = scrollEl._listeners.get('wheel') || [];
        must(handlers.length === 1, 'wheel handler 应存在');
        function fireWheel(ev) { handlers.slice().forEach(fn => fn(ev)); }

        /* Ctrl+wheel 向下滚轮：deltaY<0 放大；preventDefault + scale 按 exp(-deltaY*0.002) */
        const before = reader.getZoom();
        let prevented = 0;
        fireWheel({ ctrlKey: true, metaKey: false, deltaY: -100, clientX: 150, clientY: 200,
          preventDefault: function () { prevented++; } });
        eq(prevented, 1, 'Ctrl+wheel 必须 preventDefault');
        raf.flush(); /* G-16-M3：wheel 缩放由 rAF 帧合并调度，flush 一帧后生效 */
        const want1 = Math.max(0.25, Math.min(4, before * Math.exp(100 * 0.002)));
        near(reader.getZoom(), want1, 1e-6, 'Ctrl+wheel 应只按 exp(-deltaY*0.002) 改 scale');
        eq(reader.getZoomMode(), 'manual', '手动缩放应进入 manual 模式');
        await waitBoxesNear(container, want1);

        /* Meta+wheel 向上滚轮：deltaY>0 缩小 */
        const before2 = reader.getZoom();
        let prevented2 = 0;
        fireWheel({ ctrlKey: false, metaKey: true, deltaY: 120, clientX: 150, clientY: 200,
          preventDefault: function () { prevented2++; } });
        eq(prevented2, 1, 'Meta+wheel 必须 preventDefault');
        raf.flush();
        const want2 = Math.max(0.25, Math.min(4, before2 * Math.exp(-120 * 0.002)));
        near(reader.getZoom(), want2, 1e-6, 'Meta+wheel 方向/幅度按公式变化');
        await waitBoxesNear(container, want2);
        raf.flush(); /* 清掉重建后 updateView 排的 rAF，便于断言 wheel 调度计数 */

        /* 普通滚轮：不 preventDefault、不改 scale、不改模式 */
        const z3 = reader.getZoom(), m3 = reader.getZoomMode();
        let preventedPlain = 0;
        fireWheel({ ctrlKey: false, metaKey: false, deltaY: -200, clientX: 150, clientY: 200,
          preventDefault: function () { preventedPlain++; } });
        eq(preventedPlain, 0, '普通滚轮不得 preventDefault');
        eq(reader.getZoom(), z3, '普通滚轮不得改 scale');
        eq(reader.getZoomMode(), m3, '普通滚轮不得改 zoomMode');
        eq(raf.pending(), 0, '普通滚轮不得调度缩放帧');
        await drain(4);
        eq(reader.getZoom(), z3, '普通滚轮后 scale 仍不变');

        /* 待合并帧在 destroy 时取消：不留下悬空 rAF */
        fireWheel({ ctrlKey: true, metaKey: false, deltaY: -50, clientX: 150, clientY: 200,
          preventDefault: function () {} });
        eq(raf.pending(), 1, 'Ctrl+wheel 应调度 1 个 rAF 帧');
        reader.destroy();
        eq(raf.pending(), 0, 'destroy 应 cancelAnimationFrame 取消待合并 wheel 帧');
        eq((scrollEl._listeners.get('wheel') || []).length, 0, 'destroy 应移除 wheel 监听');
        eq(net.records.filter(r => r.el === scrollEl && r.type === 'wheel').length, 0,
          'destroy 应调用 removeEventListener 移除 wheel');
      } finally {
        try { reader.destroy(); } catch (_) {}
        await drain(4);
      }
    }, { requestAnimationFrame: raf.raf, cancelAnimationFrame: raf.caf });

    /* G-16-M3 回归：同一帧内 5 次 Ctrl+wheel 只合并为 1 次 applyScale/页壳重建，不得触发渲染取消风暴 */
    const raf2 = makeRafHarness();
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?slice7-t224c=' + Date.now());
      patchPdfDom(b);
      const renders = [];
      const renderLog = [];
      const pdfjs = {
        GlobalWorkerOptions: {},
        getDocument() {
          const page = {
            getViewport(v) {
              const s = v && v.scale ? v.scale : 1;
              return { width: 400 * s, height: 600 * s };
            },
            render() {
              let resolveFn;
              const promise = new Promise(function (res) { resolveFn = res; });
              const rec = { n: renders.length + 1, resolved: false, canceled: false, resolve: resolveFn };
              renders.push(rec);
              renderLog.push('start#' + rec.n);
              return {
                promise: promise,
                cancel() {
                  if (!rec.resolved) { rec.canceled = true; renderLog.push('cancel#' + rec.n); }
                },
              };
            },
            streamTextContent: null,
          };
          const doc = {
            numPages: 3,
            getPage() { return Promise.resolve(page); },
            destroy() {},
          };
          return { promise: Promise.resolve(doc), destroy() {} };
        },
      };
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      const reader = mod.createPdfReader({
        container: container, url: '/api/paper-library/pdfs/sha256:' + 'f'.repeat(64),
        headers: {}, pdfjsLib: pdfjs,
      });
      try {
        await waitFor(function () { return renders.length >= 1; }, 3000);
        renders[0].resolved = true;
        renders[0].resolve();
        await waitFor(function () {
          const got = boxesOf(container);
          return got.boxes.length === 3 && got.boxes[0].dataset.rendered === '1';
        }, 3000);
        raf2.flush();
        const scrollEl = boxesOf(container).scrollEl;
        const handlers = scrollEl._listeners.get('wheel') || [];
        must(handlers.length === 1, 'wheel handler 应存在');
        const startsBefore = renders.length;
        const z0 = reader.getZoom();
        const dys = [-20, -30, -40, -10, -50];
        dys.forEach(function (dy) {
          handlers.slice().forEach(fn => fn({
            ctrlKey: true, metaKey: false, deltaY: dy, clientX: 200, clientY: 300,
            preventDefault: function () {},
          }));
        });
        eq(renders.length, startsBefore, '同帧多次 wheel 不得同步重建页壳');
        eq(raf2.pending(), 1, '同帧多次 wheel 只应调度 1 个 rAF');
        eq(reader.getZoom(), z0, '帧未到前不得逐个应用 wheel scale');
        raf2.flush();
        await drain(6);
        eq(renders.length, startsBefore + 1, '每帧至多 1 次 applyScale（5 次 wheel 只重建 1 次）');
        const expected = dys.reduce(function (z, dy) {
          return Math.min(4, Math.max(0.25, z * Math.exp(-dy * 0.002)));
        }, z0);
        near(reader.getZoom(), expected, 1e-6, '合并后 scale 应累积全部 deltaY 并钳制');
        eq(reader.getZoomMode(), 'manual', 'wheel 合并缩放应进入 manual 模式');
        renders[startsBefore].resolved = true;
        renders[startsBefore].resolve();
        await waitFor(function () {
          const got = boxesOf(container);
          return got.boxes.length === 3 && got.boxes[0].dataset.rendered === '1' &&
            Math.abs(parseFloat(got.boxes[0].style.width) - 400 * expected) < 0.75;
        }, 3000);
        eq(renderLog.filter(s => s.indexOf('cancel#') === 0).length, 0,
          '同帧合并后不得出现多次渲染取消');
      } finally {
        try { reader.destroy(); } catch (_) {}
        await drain(4);
      }
    }, { requestAnimationFrame: raf2.raf, cancelAnimationFrame: raf2.caf });
  });

  /* ================= T-225 ================= */
  await ta('T-225 PDF 缩放跨窗口隔离与存储/实时协议不污染（DOM 桩 + 静态）', async () => {
    const raf = makeRafHarness();
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?slice7-t225=' + Date.now());
      patchPdfDom(b);
      const pdfjs = makeFakePdfjs();
      const cA = b.doc.createElement('div'); cA.clientWidth = 424;
      const cB = b.doc.createElement('div'); cB.clientWidth = 424;
      const A = mod.createPdfReader({
        container: cA, url: '/api/paper-library/pdfs/sha256:' + 'c'.repeat(64),
        headers: {}, pdfjsLib: pdfjs,
      });
      const B = mod.createPdfReader({
        container: cB, url: '/api/paper-library/pdfs/sha256:' + 'c'.repeat(64),
        headers: {}, pdfjsLib: pdfjs,
      });
      try {
        await waitBoxesNear(cA, 1);
        await waitBoxesNear(cB, 1);
        eq(A.getZoom(), 1, 'A 初始 fit scale=1');
        eq(A.getZoomMode(), 'fit');
        eq(B.getZoom(), 1, 'B 初始 fit scale=1');
        eq(B.getZoomMode(), 'fit');

        const scrollA = boxesOf(cA).scrollEl;
        const handlersA = scrollA._listeners.get('wheel') || [];
        handlersA.slice().forEach(fn => fn({
          ctrlKey: true, deltaY: -200, clientX: 160, clientY: 220,
          preventDefault: function () {},
        }));
        raf.flush(); /* wheel 缩放按 rAF 帧合并，flush 一帧后生效 */
        const wantA = Math.exp(200 * 0.002);
        await waitBoxesNear(cA, wantA);
        near(A.getZoom(), wantA, 1e-6, 'A Ctrl+wheel 应缩放');
        eq(A.getZoomMode(), 'manual');
        eq(B.getZoom(), 1, 'A 缩放不得影响 B.getZoom()');
        eq(B.getZoomMode(), 'fit', 'A 缩放不得影响 B.getZoomMode()');

        /* Ctrl+0 → fitWidth（reader-page 键盘映射与 T-125 一致）；只复位 A */
        eq(A.fitWidth(), true, 'A fitWidth 返回 true');
        eq(A.getZoom(), 1, 'A Ctrl+0/fitWidth 应回到适应宽度 scale=1');
        eq(A.getZoomMode(), 'fit');
        eq(B.getZoom(), 1, 'A Ctrl+0 不得影响 B.getZoom()');
        eq(B.getZoomMode(), 'fit', 'A Ctrl+0 不得影响 B.getZoomMode()');
        await waitBoxesNear(cA, 1);

        /* A 放大后 B 仍不变 */
        eq(A.zoomIn(), true);
        await waitBoxesNear(cA, 1.25);
        eq(A.getZoom(), 1.25);
        eq(B.getZoom(), 1, 'A zoomIn 后 B.getZoom 仍为 1');
        eq(B.getZoomMode(), 'fit');

        /* B 自己缩放不影响 A */
        eq(B.zoomOut(), true);
        await waitBoxesNear(cB, 0.8);
        near(B.getZoom(), 0.8, 1e-6, 'B 应独立缩放');
        eq(B.getZoomMode(), 'manual');
        eq(A.getZoom(), 1.25, 'B 缩放不得影响 A.getZoom()');
        eq(A.getZoomMode(), 'manual');
      } finally {
        try { A.destroy(); } catch (_) {}
        try { B.destroy(); } catch (_) {}
        await drain(4);
      }
    }, { requestAnimationFrame: raf.raf, cancelAnimationFrame: raf.caf });

    const src = fs.readFileSync(new URL('../src/pdf-reader.js', import.meta.url), 'utf8');
    must(!/localStorage/.test(src), 'pdf-reader.js 源码不得出现 localStorage');
    must(!/setItem\s*\(/.test(src), 'pdf-reader.js 源码不得出现 setItem(');
    eq(liveChannel.LIVE_MESSAGE_TYPES.length, 11, '实时白名单仍为 11 种消息');
    eqj(liveChannel.LIVE_MESSAGE_TYPES, [
      'ping', 'bye', 'reader-hello', 'open-canvas', 'canvas-open', 'canvas-closed',
      'view-state', 'selection-ready', 'goto-anchor', 'hover-anchor', 'notes-changed',
    ], '实时白名单消息种类不得污染');
  });

  /* ================= T-226 ================= */
  await ta('T-226 光标锚点缩放在重建后保持光标下点位置，缺几何时安全退化（DOM 桩）', async () => {
    const raf = makeRafHarness();
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?slice7-t226=' + Date.now());
      patchPdfDom(b);
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      const reader = mod.createPdfReader({
        container: container, url: '/api/paper-library/pdfs/sha256:' + 'd'.repeat(64),
        headers: {}, pdfjsLib: makeFakePdfjs(),
      });
      try {
        await waitBoxesNear(container, 1);
        const scrollEl = boxesOf(container).scrollEl;
        scrollEl.scrollLeft = 0; scrollEl.scrollTop = 0;
        const cx = 200, cy = 300;
        const handlers = scrollEl._listeners.get('wheel') || [];
        handlers.slice().forEach(fn => fn({
          ctrlKey: true, deltaY: -200, clientX: cx, clientY: cy,
          preventDefault: function () {},
        }));
        raf.flush(); /* wheel 缩放按 rAF 帧合并，flush 一帧后生效 */
        const expected = Math.exp(0.4);
        await waitBoxesNear(container, expected);
        near(reader.getZoom(), expected, 1e-6, '缩放 scale 应按 Ctrl+wheel 变化');
        const got = boxesOf(container);
        const box = got.boxes[0];
        const w = parseFloat(box.style.width), h = parseFloat(box.style.height);
        near(w, 400 * expected, 0.75, '页盒宽应按新 scale 更新');
        near(h, 600 * expected, 0.75, '页盒高应按新 scale 更新');
        /* 光标原在 400x600 页盒的 (200,300) → 归一化 (0.5,0.5)；
           重建后 scroll 补偿应让该点回到光标视口位置 */
        const br = box.getBoundingClientRect();
        const sr = got.scrollEl.getBoundingClientRect();
        const px = (br.left - sr.left) + 0.5 * br.width;
        const py = (br.top - sr.top) + 0.5 * br.height;
        near(px, cx, 0.75, '光标下归一化点 x 应回到 cursor');
        near(py, cy, 0.75, '光标下归一化点 y 应回到 cursor');
        must(scrollEl.scrollLeft > 0 && scrollEl.scrollTop > 0, 'scrollLeft/Top 应有补偿滚动');
      } finally {
        try { reader.destroy(); } catch (_) {}
        await drain(4);
      }
    }, { requestAnimationFrame: raf.raf, cancelAnimationFrame: raf.caf });

    /* F-71：缺几何（rect 宽高 0）时跳过坐标补偿，仅更新 scale，不得把 NaN 写进 scroll */
    const raf2 = makeRafHarness();
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?slice7-t226b=' + Date.now());
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      const reader = mod.createPdfReader({
        container: container, url: '/api/paper-library/pdfs/sha256:' + 'e'.repeat(64),
        headers: {}, pdfjsLib: makeFakePdfjs(),
      });
      try {
        await waitFor(function () {
          const got = boxesOf(container);
          return got.boxes.length === 1 && got.boxes[0].dataset.rendered === '1';
        }, 3000);
        const scrollEl = boxesOf(container).scrollEl;
        scrollEl.scrollLeft = 0; scrollEl.scrollTop = 0;
        eq(reader.setZoom(2), true, '缺几何时 setZoom 仍应更新 scale');
        await waitFor(function () {
          const got = boxesOf(container);
          return got.boxes.length === 1 && Math.abs(parseFloat(got.boxes[0].style.width) - 800) < 0.75;
        }, 3000);
        eq(reader.getZoom(), 2, '缺几何时 scale=2 生效');
        must(!Number.isNaN(scrollEl.scrollLeft) && !Number.isNaN(scrollEl.scrollTop),
          '零几何下 scrollLeft/Top 不得为 NaN');
        const handlers = scrollEl._listeners.get('wheel') || [];
        handlers.slice().forEach(fn => fn({
          ctrlKey: true, deltaY: -100, clientX: 0, clientY: 0,
          preventDefault: function () {},
        }));
        raf2.flush();
        await drain(6);
        must(Number.isFinite(Number(scrollEl.scrollLeft)) && Number.isFinite(Number(scrollEl.scrollTop)),
          '缺几何 wheel 后 scrollLeft/Top 仍应是有限数');
        must(!Number.isNaN(reader.getZoom()), '缺几何 wheel 不得产生 NaN scale');
      } finally {
        try { reader.destroy(); } catch (_) {}
        await drain(4);
      }
    }, { requestAnimationFrame: raf2.raf, cancelAnimationFrame: raf2.caf });
  });

  /* ================= T-227 ================= */
  await ta('T-227 联通轮廓纯几何：嵌套/相邻 rect 归并输出有限归一 path，空输入返回空串（纯函数）', async () => {
    const rects = [];
    for (let i = 0; i < 5; i++) rects.push([0.1 + i * 0.01, 0.2 + i * 0.01, 0.6 - i * 0.01, 0.4 - i * 0.01]);
    for (let i = 0; i < 15; i++) {
      const x = 0.1 + i * 0.025;
      rects.push([x, 0.5, x + 0.03, 0.57]);
    }
    eq(rects.length, 20, '夹具应为 20 个 rect');
    const d = buildAnchorOutlinePath(rects);
    must(typeof d === 'string' && d.length > 0, '20 个嵌套/相邻 rect 应生成非空 path');
    const nums = pathNumbers(d);
    must(nums.length > 0, 'path 应含数值坐标');
    nums.forEach(function (n) {
      must(Number.isFinite(n), 'path 数值必须有限：' + n);
      must(n >= -1e-4 && n <= 1 + 1e-4, 'path 数值应在 [0,1] 归一范围（带极小容差）：' + n);
    });
    const subs = subpathsOf(d);
    must(subs.length >= 1, '子路径数应 >=1');
    /* 2026-12-27 切片 9 DC9-5 契约修订（0A D-73）：全连通收紧子路径上界为 1 */
    must(subs.length < 20 && subs.length <= 1, '子路径数上界应收紧为 1：' + subs.length);
    eq((d.match(/Z/g) || []).length, subs.length, '每个子路径应以 Z 闭合');
    eq((d.match(/M\s/g) || []).length, subs.length, '每个子路径应以 M 开头');
    /* 边界函数返回原始并集包围盒 */
    const b = computeAnchorBounds(rects);
    eqj(b.map(v => +v.toFixed(6)), [0.1, 0.2, 0.6, 0.57], 'computeAnchorBounds 应返回并集包围盒');
    /* 空输入 */
    eq(buildAnchorOutlinePath([]), '', '空数组应返回空串');
    eq(buildAnchorOutlinePath(null), '', 'null 应返回空串');
    eq(buildAnchorOutlinePath(undefined), '', 'undefined 应返回空串');
    eq(buildAnchorOutlinePath({}), '', '非数组应返回空串');
    eq(computeAnchorBounds([]), null, 'computeAnchorBounds 空输入返回 null');
    eq(computeAnchorBounds(null), null, 'computeAnchorBounds null 返回 null');
  });

  /* ================= T-228 ================= */
  await ta('T-228 联通轮廓纯几何：不相交分离块不拉假桥、坏 rect 过滤/钳制不抛错（纯函数）', async () => {
    /* 2026-12-27 切片 9 DC9-5 契约修订（0A D-73）：maxGap 内成桥连 1 块，超 maxGap 保持 2 块 */
    const d = buildAnchorOutlinePath([[0.05, 0.1, 0.2, 0.2], [0.4, 0.1, 0.55, 0.2]]);
    must(typeof d === 'string' && d.length > 0, 'maxGap 内两块应生成 path');
    const subsNear = subpathsOf(d);
    eq(subsNear.length, 1, '相距 0.2（≤ maxGap 0.6）的两块连成 1 个子路径：' + d);

    /* 2026-12-28 切片 12 DC12-3 契约修订（0A D-76）：默认单锚全连通为 1 块，显式 maxGapRatio 仍可分离 */
    const dFar = buildAnchorOutlinePath([[0.05, 0.1, 0.2, 0.2], [0.9, 0.1, 1, 0.2]]);
    must(typeof dFar === 'string' && dFar.length > 0, '超 maxGap 两块应生成 path');
    const subs = subpathsOf(dFar);
    eq(subs.length, 1, '默认全连通输出 1 个 M…Z 子路径（0A D-76）：' + dFar);
    const pairs = pathPairs(dFar);
    must(pairs.length >= 3, '整体轮廓应有足够轮廓点');
    pairs.forEach(function (p) {
      must(p[0] >= 0.04 && p[0] <= 1, '默认全连通轮廓 x 应在两块覆盖范围内：' + p[0]);
      must(p[1] >= 0.09 && p[1] <= 0.21, '默认全连通轮廓 y 应在两块覆盖范围内：' + p[1]);
    });
    must(pairs.some(p => p[0] < 0.25) && pairs.some(p => p[0] > 0.89), '两块应保留在同一 path 且含两端区域点');
    /* 两个仅小间隙相触（≤0.004）的碎片会被归并成一个连通块 */
    const mergedD = buildAnchorOutlinePath([[0.1, 0.1, 0.2, 0.2], [0.203, 0.1, 0.3, 0.2]]);
    eq(subpathsOf(mergedD).length, 1, '间距 0.003 且 y 重叠充分的相邻块应归并为 1 块');

    /* 坏 rect 过滤/钳制：不抛错，输出有限归一坐标 */
    const weird = [
      [0, 0],
      [-0.2, 0.1, 1.2, 0.9],
      [0.5, 0.5, 0.2, 0.8],
      [NaN, 0, 1, 1],
      [Infinity, 0.1, 0.4, 0.5],
      ['x', 0, 1, 1],
      null,
      {},
      [0.2, 0.2, 0.2, 0.5],
      [0.1, 0.1, 0.3, 0.3],
    ];
    let out = 'NOT_RETURNED', err = null;
    try { out = buildAnchorOutlinePath(weird); } catch (e) { err = e; }
    must(!err, '含 [0,0]/越界/零面积/NaN 的输入不得抛错：' + (err && err.message));
    must(typeof out === 'string', '输出应为字符串');
    pathNumbers(out).forEach(function (n) {
      must(Number.isFinite(n) && n >= -1e-4 && n <= 1 + 1e-4, '坏输入钳制后坐标应在 [0,1]：' + n);
    });
    /* 全是非法 rect：返回空串，不生成 NaN 属性 */
    eq(buildAnchorOutlinePath([null, [0, 0], [NaN, 0, 1, 1], [0.2, 0.2, 0.2, 0.4]]), '',
      '无有效 rect 应返回空串');
    let b = null, berr = null;
    try { b = computeAnchorBounds(weird); } catch (e) { berr = e; }
    must(!berr && Array.isArray(b) && b.every(Number.isFinite), 'computeAnchorBounds 应过滤后有限');
    eqj(computeAnchorBounds([[0.5, 0.5, 0.2, 0.8]]), [0.2, 0.5, 0.5, 0.8],
      '反向坐标 rect 应归一成 x1<x2,y1<y2');
    eq(computeAnchorBounds([null, [0, 0], [NaN, 0, 1, 1]]), null, '全非法 rect 返回 null');
  });

  /* ================= T-229 ================= */
  await ta('T-229 高亮渲染一锚点一外层 .plr-anchor-rect 与单 path、角标唯一与 CSS 无边框可点角标（DOM 桩 + CSS）', async () => {
    const cssLib = stripCssComments(fs.readFileSync(new URL('../src/paper-library.css', import.meta.url), 'utf8'));
    const cssReader = stripCssComments(fs.readFileSync(new URL('../src/reader-window.css', import.meta.url), 'utf8'));
    for (const [name, css] of [['paper-library.css', cssLib], ['reader-window.css', cssReader]]) {
      const rectBase = cssRuleBody(css, '.plr-anchor-rect');
      must(!!rectBase, name + ' 缺 .plr-anchor-rect 规则');
      eq(cssProp(rectBase, 'pointer-events'), 'none', name + ' .plr-anchor-rect 应 pointer-events:none');
      must(/(?:^|;)\s*border\s*:\s*0\b/.test(rectBase), name + ' .plr-anchor-rect 不应有叠加边框');
      const badge = cssRuleBody(css, '.plr-anchor-badge');
      must(!!badge && /pointer-events\s*:\s*auto/.test(badge), name + ' .plr-anchor-badge 应可点击');
      const pathRule = cssRuleBody(css, '.plr-anchor-path');
      must(!!pathRule && /vector-effect\s*:\s*non-scaling-stroke/.test(pathRule),
        name + ' .plr-anchor-path 应 vector-effect:non-scaling-stroke');
      must(!!cssRuleBody(css, '.plr-anchor-rect.active .plr-anchor-path'), name + ' 缺 active path 配色');
      must(!!cssRuleBody(css, '.plr-anchor-rect.plr-anchor-hover .plr-anchor-path'), name + ' 缺 hover path 配色');
    }
    const layerBase = cssRuleBody(cssLib, '.plr-anchor-layer');
    must(!!layerBase && /pointer-events\s*:\s*none/.test(layerBase), '.plr-anchor-layer 应 pointer-events:none');

    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?slice7-t229=' + Date.now());
      patchPdfDom(b);
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      container.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
      const reader = mod.createPdfReader({
        container: container, url: '/api/paper-library/pdfs/sha256:' + 'f'.repeat(64),
        headers: {}, pdfjsLib: makeFakePdfjs(),
      });
      try {
        await waitBoxesNear(container, 1);
        const rects = [];
        for (let row = 0; row < 3; row++) {
          for (let col = 0; col < 4; col++) {
            const x = 0.1 + col * 0.065;
            const y = 0.2 + row * 0.055;
            rects.push([x, y, x + 0.07, y + 0.06]);
          }
        }
        eq(rects.length, 12, '夹具应含 12 个 rects');
        reader.setAnchors([{
          id: 'pn_many', page: 1, rects: rects, active: true, title: 'multi rect',
          badge: '#3', label: '第 1 页',
        }]);
        const box = boxesOf(container).boxes[0];
        const layer = box.querySelector('.plr-anchor-layer');
        const outers = layer._children.filter(c => /plr-anchor-rect/.test(c.className || ''));
        eq(outers.length, 1, '同一锚点 12 个 rects 只应生成 1 个外层 .plr-anchor-rect');
        const outer = outers[0];
        must(outer.className.split(/\s+/).includes('active'), 'active 锚点外层应带 active 类');
        must(outer.className.split(/\s+/).includes('plr-anchor-rect'), '外层类名保留 plr-anchor-rect');
        const svgs = outer._children.filter(c => /plr-anchor-svg/.test(c.className || ''));
        eq(svgs.length, 1, '外层应只含 1 个 .plr-anchor-svg');
        const svg = svgs[0];
        const paths = svg._children.filter(c => /plr-anchor-path/.test(c.className || ''));
        eq(paths.length, 1, 'SVG 应含且仅含 1 个 <path>');
        const d = paths[0].getAttribute('d');
        must(typeof d === 'string' && d.length > 0 && /M\s/.test(d) && /Z/.test(d),
          'path d 应为非空闭合子路径：' + d);
        eq(paths[0].getAttribute('vector-effect'), 'non-scaling-stroke', 'path 应 non-scaling-stroke');
        must(typeof svg.getAttribute('viewBox') === 'string' && svg.getAttribute('preserveAspectRatio') === 'none',
          'SVG 应设 viewBox/preserveAspectRatio=none 映射包围盒');
        /* 外层定位取包围盒百分比 */
        const bd = computeAnchorBounds(rects);
        near(parseFloat(outer.style.left), bd[0] * 100, 1e-6, '外层 left 应等于包围盒 x1%');
        near(parseFloat(outer.style.top), bd[1] * 100, 1e-6, '外层 top 应等于包围盒 y1%');
        near(parseFloat(outer.style.width), (bd[2] - bd[0]) * 100, 1e-6, '外层 width 应等于包围盒宽%');
        near(parseFloat(outer.style.height), (bd[3] - bd[1]) * 100, 1e-6, '外层 height 应等于包围盒高%');
        /* 页内 #n 角标只 1 个，且挂 id/data-note-id */
        const badges = walkEls(box).filter(el => /(^| )plr-anchor-badge( |$)/.test(el.className || ''));
        eq(badges.length, 1, '页内应只生成 1 个 .plr-anchor-badge 角标');
        eq(badges[0].textContent, '#3', '角标文本应为 #3');
        eq(badges[0].__lxpNoteId, 'pn_many', '角标应绑定 note id');
        /* 再次 setAnchors 仍只有 1 个角标（旧角标清理） */
        reader.setAnchors([{
          id: 'pn_many', page: 1, rects: rects, active: false, title: 'multi rect', badge: '#3',
        }]);
        const badges2 = walkEls(box).filter(el => /(^| )plr-anchor-badge( |$)/.test(el.className || ''));
        eq(badges2.length, 1, '重渲染后页内仍应只有 1 个角标');
        const layer2 = box.querySelector('.plr-anchor-layer');
        eq(layer2._children.filter(c => /plr-anchor-rect/.test(c.className || '')).length, 1,
          '重渲染后仍只有 1 个外层 .plr-anchor-rect');
      } finally {
        try { reader.destroy(); } catch (_) {}
        await drain(4);
      }
    });
  });

  /* ================= T-230 ================= */
  await ta('T-230 高亮交互兼容：命中回调同 id、hover 变色、主 rect 右侧中点与缩放重建轮廓保持（DOM 桩）', async () => {
    const cssLib = stripCssComments(fs.readFileSync(new URL('../src/paper-library.css', import.meta.url), 'utf8'));
    const cssReader = stripCssComments(fs.readFileSync(new URL('../src/reader-window.css', import.meta.url), 'utf8'));
    for (const [name, css] of [['paper-library.css', cssLib], ['reader-window.css', cssReader]]) {
      const hover = cssRuleBody(css, '.plr-anchor-rect.plr-anchor-hover .plr-anchor-path');
      must(!!hover && /fill\s*:/.test(hover) && /stroke\s*:/.test(hover),
        name + ' hover 规则应改变 path fill/stroke 颜色');
      const flash = cssRuleBody(css, '.plr-anchor-rect.plr-anchor-flash .plr-anchor-path');
      must(!!flash && /fill\s*:/.test(flash) && /stroke\s*:/.test(flash),
        name + ' flash 规则应改变 path fill/stroke 颜色');
    }

    await withFakeBrowser(async (b) => {
      const mod = await import('../src/pdf-reader.js?slice7-t230=' + Date.now());
      patchPdfDom(b);
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      container.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
      const clicked = [];
      const reader = mod.createPdfReader({
        container: container, url: '/api/paper-library/pdfs/sha256:' + '9'.repeat(64),
        headers: {}, pdfjsLib: makeFakePdfjs(),
        onAnchorClick: function (a) { clicked.push(a); },
      });
      try {
        await waitBoxesNear(container, 1);
        const anchor = {
          id: 'pn_hit', page: 1, rects: [[0.1, 0.1, 0.5, 0.2], [0.2, 0.5, 0.8, 0.6]],
          active: true, title: 'hit anchor', badge: '#1', label: '第 1 页',
        };
        reader.setAnchors([anchor]);
        const got = boxesOf(container);
        const box = got.boxes[0];
        const scrollEl = got.scrollEl;
        /* 点击 rect 内点 (0.3, 0.15) → (120, 90) 应命中并回调同一 id */
        const clickHandlers = scrollEl._listeners.get('click') || [];
        must(clickHandlers.length >= 1, 'scrollEl 应注册锚点点击委托');
        clickHandlers.slice().forEach(fn => fn({
          clientX: 120, clientY: 90, stopPropagation() {}, preventDefault() {},
        }));
        eq(clicked.length, 1, '点击 rect 内点应回调 onAnchorClick 一次');
        eq(clicked[0] && clicked[0].id, 'pn_hit', '应回调同一 anchor id');
        /* 点击 rect 外不命中 */
        clickHandlers.slice().forEach(fn => fn({
          clientX: 380, clientY: 560, stopPropagation() {}, preventDefault() {},
        }));
        eq(clicked.length, 1, '点击 rect 外不得再次命中');

        /* hover 标志渲染到外层类，path 配色由 CSS 改变 */
        reader.setAnchors([Object.assign({}, anchor, { hover: true, active: false })]);
        const layerH = box.querySelector('.plr-anchor-layer');
        const outerH = layerH._children.find(c => /plr-anchor-rect/.test(c.className || ''));
        must(!!outerH && outerH.className.split(/\s+/).includes('plr-anchor-hover'),
          'hover 锚点外层应带 plr-anchor-hover 类');
        const pathH = outerH._children.find(c => /plr-anchor-svg/.test(c.className || ''))
          ._children.find(c => /plr-anchor-path/.test(c.className || ''));
        must(!!pathH && /M\s/.test(pathH.getAttribute('d') || ''), 'hover 状态仍渲染 path');

        /* getAnchorPoint：主 rect（第一个）右侧中点 */
        const pt = reader.getAnchorPoint({ page: 1, rects: anchor.rects });
        must(!!pt, 'getAnchorPoint 应返回点');
        near(pt.x, 400 * 0.5, 1e-6, '主 rect 右侧中点 x=width*x2');
        near(pt.y, 600 * ((0.1 + 0.2) / 2), 1e-6, '主 rect 右侧中点 y=height*(y1+y3)/2');
        eq(pt.visible, true, '页内点应 visible');

        /* 模拟缩放重建：新页盒上轮廓仍存在（单外层 + 单 path + 非空 d） */
        eq(reader.setZoom(1.5), true, 'setZoom 应成功');
        await waitBoxesNear(container, 1.5);
        const box2 = boxesOf(container).boxes[0];
        const layer2 = box2.querySelector('.plr-anchor-layer');
        const outers2 = layer2._children.filter(c => /plr-anchor-rect/.test(c.className || ''));
        eq(outers2.length, 1, '缩放重建后仍只应 1 个外层 .plr-anchor-rect');
        const svg2 = outers2[0]._children.find(c => /plr-anchor-svg/.test(c.className || ''));
        must(!!svg2, '缩放重建后缺 .plr-anchor-svg');
        const paths2 = svg2._children.filter(c => /plr-anchor-path/.test(c.className || ''));
        eq(paths2.length, 1, '缩放重建后仍应 1 条 path');
        must(/M\s/.test(paths2[0].getAttribute('d') || ''), '缩放重建后 path d 仍非空');
      } finally {
        try { reader.destroy(); } catch (_) {}
        await drain(4);
      }
    });
  });
}
