/* 文献库存储层 + HTTP（app/paper-library-store.js / server.js 路线 A）
   每个用例一个一次性 PAPER_LIBRARY_ROOT；不碰真实 paper-library/。 */
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import * as store from '../paper-library-store.js';
import { createRetryFetch, listenOnFetchSafePort } from './suite-server.mjs';

/* 生成最小合法 PDF（含 xref/startxref/%%EOF/页对象）；用于上传/页面缓存测试 */
function makePdf(pageCount = 1, marker = 'test') {
  const objs = {};
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const kids = [];
  let next = 4;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  for (let i = 0; i < pageCount; i++) {
    const contentId = next++;
    const pageId = next++;
    const text = 'BT /F1 12 Tf 72 720 Td (Page ' + (i + 1) + ' ' + marker + ') Tj ET';
    objs[contentId] = '<< /Length ' + Buffer.byteLength(text) + ' >>\nstream\n' + text + '\nendstream';
    objs[pageId] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 3 0 R >> >> /Contents ' + contentId + ' 0 R >>';
    kids.push(pageId + ' 0 R');
  }
  objs[2] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + pageCount + ' >>';
  const ids = Object.keys(objs).map(Number).sort((a, b) => a - b);
  const maxId = ids[ids.length - 1];
  let out = '%PDF-1.4\n';
  const offs = {};
  for (let id = 1; id <= maxId; id++) {
    offs[id] = Buffer.byteLength(out);
    out += id + ' 0 obj\n' + objs[id] + '\nendobj\n';
  }
  const xref = Buffer.byteLength(out);
  out += 'xref\n0 ' + (maxId + 1) + '\n0000000000 65535 f \n';
  for (let id = 1; id <= maxId; id++) out += String(offs[id]).padStart(10, '0') + ' 00000 n \n';
  out += 'trailer\n<< /Size ' + (maxId + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(out, 'latin1');
}

/* 任意对象构造最小 PDF（latin1 字节；对象 id 可稀疏） */
function makePdfObjects(objs) {
  const ids = Object.keys(objs).map(Number).sort((a, b) => a - b);
  const maxId = ids[ids.length - 1];
  let out = '%PDF-1.4\n';
  const offs = {};
  for (const id of ids) {
    offs[id] = Buffer.byteLength(out, 'latin1');
    out += id + ' 0 obj\n' + objs[id] + '\nendobj\n';
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += 'xref\n0 ' + (maxId + 1) + '\n0000000000 65535 f \n';
  for (let id = 1; id <= maxId; id++) {
    out += offs[id] != null
      ? String(offs[id]).padStart(10, '0') + ' 00000 n \n'
      : '0000000000 65535 f \n';
  }
  out += 'trailer\n<< /Size ' + (maxId + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(out, 'latin1');
}
/* 合法 PDF 1.5：rawObjs 是普通对象（可为 ObjStm 流），compressed 是 xref type2 登记的压缩对象；
   XRef 流对象 id = maxId+1，/W [1 3 1]，/Root 指向 rootId。 */
function makePdfWithXrefStreamObjects(rawObjs, compressed, rootId) {
  const raws = Array.isArray(rawObjs)
    ? rawObjs
    : Object.keys(rawObjs).map(function (id) { return { id: Number(id), body: rawObjs[id] }; });
  const comps = compressed || [];
  let maxId = 0;
  for (const o of raws) maxId = Math.max(maxId, Number(o.id));
  for (const c of comps) maxId = Math.max(maxId, Number(c.id));
  const xid = maxId + 1;
  let out = '%PDF-1.5\n';
  const off = {};
  for (const o of raws) {
    off[o.id] = Buffer.byteLength(out, 'latin1');
    out += o.id + ' 0 obj\n' + o.body + '\nendobj\n';
  }
  const xoff = Buffer.byteLength(out, 'latin1');
  const rawById = new Map(raws.map(function (o) { return [String(o.id), o]; }));
  const compById = new Map(comps.map(function (c) { return [String(c.id), c]; }));
  const rows = [];
  for (let id = 0; id <= xid; id++) {
    const sid = String(id);
    if (rawById.has(sid)) {
      const o = off[id];
      rows.push(1, (o >> 16) & 255, (o >> 8) & 255, o & 255, 0);
    } else if (compById.has(sid)) {
      const c = compById.get(sid);
      const os = Number(c.objStmId);
      rows.push(2, (os >> 16) & 255, (os >> 8) & 255, os & 255, c.index & 255);
    } else if (id === xid) {
      rows.push(1, (xoff >> 16) & 255, (xoff >> 8) & 255, xoff & 255, 0);
    } else {
      rows.push(0, 0, 0, 0, 0);
    }
  }
  const data = Buffer.from(rows);
  out += xid + ' 0 obj\n<< /Type /XRef /Root ' + (rootId || 1) + ' 0 R /Size ' + (xid + 1) +
    ' /W [1 3 1] /Length ' + data.length + ' >>\nstream\n' + data.toString('latin1') + '\nendstream\nendobj\n';
  out += 'startxref\n' + xoff + '\n%%EOF\n';
  return Buffer.from(out, 'latin1');
}
function makeObjStmPdf() {
  const header = '3 0 4 0 ';
  const body3 = '<< /Type /Pages /Kids [4 0 R] /Count 1 >>';
  const body4 = '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 300 400] >>';
  const content = Buffer.from(header + body3 + ' ' + body4, 'latin1');
  const z = zlib.deflateSync(content);
  const streamDict = '<< /Type /ObjStm /N 2 /First ' + header.length +
    ' /Filter /FlateDecode /Length ' + z.length + ' >>\nstream\n' + z.toString('latin1') + '\nendstream';
  return makePdfWithXrefStreamObjects(
    [
      { id: 1, body: '<< /Type /Catalog /Pages 3 0 R >>' },
      { id: 2, body: streamDict },
    ],
    [
      { id: 3, objStmId: 2, index: 0 },
      { id: 4, objStmId: 2, index: 1 },
    ], 1);
}
/* PDF 32000-2 §7.5.8.4 规范 hybrid-reference PDF：
   主经典 xref 节含完整可见页树（Catalog 1 / Pages 2 / Page 3），先前节把隐藏对象 4/5/6 标 free；
   更新节 `xref 0 0` + trailer /Prev + /XRefStm 指向 XRef 流（对象 6），
   XRef 流登记隐藏对象 4（ObjStm 5 内压缩 /Type /Outlines）及 5/6 自身。 */
function makeHybridReferencePdf(opts) {
  const o = opts || {};
  const parts = [];
  let len = 0;
  const offs = {};
  function add(text) { parts.push(text); len += Buffer.byteLength(text, 'latin1'); }
  function addObj(id, body) {
    offs[id] = len;
    add(id + ' 0 obj\n' + body + '\nendobj\n');
    return offs[id];
  }
  add('%PDF-1.5\n');
  addObj(1, '<< /Type /Catalog /Pages 2 0 R /Outlines 4 0 R >>');
  addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>');
  addObj(3, '<< /Type /Page /Parent 2 0 R >>');
  const mainX = len;
  add('xref\n0 7\n0000000000 65535 f \n' +
    [1, 2, 3].map(function (id) {
      return String(offs[id]).padStart(10, '0') + ' 00000 n \n';
    }).join('') +
    '0000000000 65535 f \n0000000000 65535 f \n0000000000 65535 f \n' +
    'trailer\n<< /Size 7 /Root 1 0 R >>\nstartxref\n' + mainX + '\n%%EOF\n');
  /* ObjStm 5：隐藏对象 4（可选 /Outlines；页树不藏进对象流） */
  const header = '4 0 ';
  const content = Buffer.from(header + '<< /Type /Outlines /Count 0 >>', 'latin1');
  let stmData = content;
  let stmDict = '<< /Type /ObjStm /N 1 /First ' + header.length;
  if (!o.uncompressedObjStm) {
    stmData = zlib.deflateSync(content);
    stmDict += o.filterArray ? ' /Filter [/FlateDecode]' : ' /Filter /FlateDecode';
  }
  stmDict += ' /Length ' + stmData.length + ' >>\nstream\n' +
    stmData.toString('latin1') + '\nendstream';
  const o5 = addObj(5, stmDict);
  const x6 = len;
  const raw = Buffer.from([
    2, (5 >> 16) & 255, (5 >> 8) & 255, 5 & 255, 0,          /* id 4: type2 ObjStm 5 idx 0 */
    1, (o5 >> 16) & 255, (o5 >> 8) & 255, o5 & 255, 0,        /* id 5: type1 ObjStm 5 */
    1, (x6 >> 16) & 255, (x6 >> 8) & 255, x6 & 255, 0,        /* id 6: type1 XRef 流自身 */
  ]);
  let streamData = raw;
  const dictParts = ['/Type /XRef', '/Root 1 0 R', '/Size 7', '/W [1 3 1]', '/Index [4 3]'];
  if (o.filter === 'asciihex') {
    streamData = Buffer.from(raw.toString('hex').replace(/(..)/g, '$1 ') + '>', 'latin1');
    dictParts.push('/Filter /ASCIIHexDecode');
  } else if (o.flate && o.predictor) {
    let prev = [0, 0, 0, 0, 0];
    const rows = [];
    for (let r = 0; r < 3; r++) {
      const cur = [...raw.subarray(r * 5, (r + 1) * 5)];
      rows.push(2);
      for (let j = 0; j < 5; j++) rows.push((cur[j] - prev[j] + 256) & 255);
      prev = cur;
    }
    streamData = zlib.deflateSync(Buffer.from(rows));
    dictParts.push('/Filter /FlateDecode /DecodeParms << /Columns 5 /Predictor 12 >>');
  } else if (o.flate) {
    streamData = zlib.deflateSync(raw);
    dictParts.push('/Filter /FlateDecode');
  }
  addObj(6, '<< ' + dictParts.join(' ') + ' /Length ' + streamData.length +
    ' >>\nstream\n' + streamData.toString('latin1') + '\nendstream');
  const upd = len;
  let table = o.withUpdateEntries
    ? 'xref\n0 1\n0000000000 65535 f \n2 2\n' +
      String(offs[2]).padStart(10, '0') + ' 00000 n \n' +
      String(offs[3]).padStart(10, '0') + ' 00000 n \n'
    : 'xref\n0 0\n';
  const xrefStmValue = o.xrefStm === 'ref' ? '6 0 R' : String(x6);
  table += 'trailer\n<< /Size 7 /Prev ' + mainX + ' /XRefStm ' + xrefStmValue +
    ' /Root 1 0 R >>\nstartxref\n' + upd + '\n%%EOF\n';
  add(table);
  return Buffer.from(parts.join(''), 'latin1');
}
function makeZipBombPdf() {
  const big = Buffer.alloc(6 * 1024 * 1024, 0x41);
  const z = zlib.deflateSync(big, { level: 9 });
  const streamDict = '<< /Type /ObjStm /N 0 /First 0 /Filter /FlateDecode /Length ' +
    z.length + ' >>\nstream\n' + z.toString('latin1') + '\nendstream';
  return makePdfObjects({
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: streamDict,
  });
}
/* 伪造 PDF：每个 stream 前塞大量不平衡 >>，旧回溯实现会 O(n^2) 扫描 */
function makeDictScanBombPdf(repeats) {
  const junk = ('>>>> '.repeat(40) + 'stream\nX\nendstream\n').repeat(repeats);
  const objs = {
    1: '<< /Type /Catalog /Pages 2 0 R >>',
    2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
  };
  let out = '%PDF-1.4\n';
  const offs = {};
  for (const id of ['1', '2', '3']) {
    offs[id] = Buffer.byteLength(out, 'latin1');
    out += id + ' 0 obj\n' + objs[id] + '\nendobj\n';
  }
  out += junk;
  const xref = Buffer.byteLength(out, 'latin1');
  out += 'xref\n0 4\n0000000000 65535 f \n' +
    ['1', '2', '3'].map(id => String(offs[id]).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(out, 'latin1');
}

/* 原始 HTTP 请求（允许改 Host / Sec-Fetch-*，fetch 不允许） */
function rawHttp(base, pathname, opts) {
  const o = opts || {};
  return new Promise((resolve, reject) => {
    const u = new URL(base);
    const body = o.body != null ? (typeof o.body === 'string' ? o.body : JSON.stringify(o.body)) : null;
    const headers = Object.assign({}, o.headers || {},
      body != null ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {});
    const req = http.request({ host: u.hostname, port: u.port, path: pathname, method: o.method || 'GET', headers }, res => {
      let b = '';
      res.setEncoding('utf8');
      res.on('data', c => { b += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: b }));
    });
    req.on('error', reject);
    if (body != null) req.write(body);
    req.end();
  });
}

function rejects(fn, status) {
  return Promise.resolve().then(fn).then(
    () => { throw new Error('应拒绝 ' + status + '，实际成功'); },
    e => { if (!status || e.status === status) return e; throw new Error('应拒绝 ' + status + '，实得 ' + (e.status || e.message)); }
  );
}

/* 用仓库自带 pdf.js 在 Node 中解析缓冲区（Node 24 缺 Uint8Array.toHex，测试内临时补齐）。 */
async function withPdfjs(fn) {
  const hadToHex = typeof Uint8Array.prototype.toHex === 'function';
  if (!hadToHex) {
    Object.defineProperty(Uint8Array.prototype, 'toHex', {
      value: function () { return Buffer.from(this).toString('hex'); },
      configurable: true,
    });
  }
  try {
    const pdfjs = await import(new URL('../vendor/pdfjs/pdf.mjs', import.meta.url).href);
    return await fn(pdfjs);
  } finally {
    if (!hadToHex) delete Uint8Array.prototype.toHex;
  }
}
function round2(n) { return Math.round(n * 100) / 100; }
async function pdfjsPageMeta(pdfjs, buf) {
  const task = pdfjs.getDocument({ data: new Uint8Array(buf), isEvalSupported: false, disableFontFace: true });
  try {
    const doc = await task.promise;
    const items = [];
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const vp = page.getViewport({ scale: 1, rotation: 0 });
      items.push({
        width: round2(vp.width),
        height: round2(vp.height),
        rotation: (((page.rotate || 0) % 360) + 360) % 360,
      });
      if (typeof page.cleanup === 'function') page.cleanup();
    }
    return { pages: doc.numPages, items: items };
  } finally {
    await task.destroy();
  }
}
/* 17 份真实 PDF 的 PyMuPDF 交叉基线（页数 / MediaBox 尺寸 / 旋转）；papers/ 不进 git，样本存在时才校验。 */
const REAL_PDF_EXPECT = {
  'A-MEM-2502.12110.pdf': { pages: 28, sizes: ['612x792'] },
  'Architectural-Convergence-2608.23953.pdf': { pages: 16, sizes: ['595.28x841.89'] },
  'Beyond-the-Model-2609.32459.pdf': { pages: 15, sizes: ['595.28x841.89'] },
  'CoALA-2309.02427.pdf': { pages: 32, sizes: ['612x792'] },
  'Generative-Agents-2304.03442.pdf': { pages: 22, sizes: ['612x792'] },
  'LATS-2310.04406.pdf': { pages: 23, sizes: ['612x792'] },
  'Mem0-2504.19413.pdf': { pages: 23, sizes: ['612x792'] },
  'MemGPT-2310.08560.pdf': { pages: 13, sizes: ['612x792'] },
  'MemSurvey-2404.13501.pdf': { pages: 39, sizes: ['612x792'] },
  'MetaGPT-2308.00352.pdf': { pages: 29, sizes: ['612x792'] },
  'ReAct-2210.03629.pdf': { pages: 33, sizes: ['612x792'] },
  'Reflexion-2303.11366.pdf': { pages: 19, sizes: ['612x792'] },
  'SWE-agent-2405.15793.pdf': { pages: 118, sizes: ['612x792'] },
  'TC-Sankaran2013-Rethinking-Goals-Methods.pdf': { pages: 14, sizes: ['595.2x841.8', '841.8x595.2'] },
  'Voyager-2305.16291.pdf': { pages: 42, sizes: ['612x792'] },
  '01_CoPE.pdf': { pages: 31, sizes: ['612x792'] },
  '07_TodoEvolve.pdf': { pages: 18, sizes: ['612x792'] },
};

async function start(T, root) {
  const { app } = createApp({ dataDir: T.tmp('plib'), token: 't', paperLibraryRoot: root });
  const srv = await listenOnFetchSafePort(app);
  return { base: 'http://127.0.0.1:' + srv.address().port, close: () => new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); }) };
}

/* 与本机回环随机端口同样的门禁稳定性包装：只重试传输层 fetch failed，业务响应原样返回。 */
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

async function runInner(T) {
  const { ta, eq } = T;

  await ta('文献库：论文 CRUD、列表、软删', async () => {
    const root = T.tmp('plib');
    store.configure({ root });
    const p = store.createPaper({ title: 'NTK', authors: ['Jacot'], year: 2018, tags: ['method'] });
    if (!p.id.startsWith('p_')) throw new Error('paper id 前缀不对');
    eq(store.listPapers({ q: 'ntk' }).length, 1);
    eq(store.getPaper(p.id).title, 'NTK');
    const u = store.updatePaper(p.id, { status: 'reading' }, { baseUpdatedAt: p.updatedAt });
    eq(u.status, 'reading');
    await rejects(() => store.updatePaper(p.id, { status: 'read' }, {}), 400);
    const d = store.deletePaper(p.id, { updatedAt: u.updatedAt });
    eq(d.deleted, true);
    eq(store.listPapers({}).length, 0);
  });

  await ta('文献库：PDF 上传、sha256、去重、单版本', async () => {
    const root = T.tmp('plib');
    store.configure({ root });
    const p = store.createPaper({ title: 'PDF paper' });
    const buf = makePdf(1, 'a');
    const withPdf = store.uploadPdf(p.id, buf, 'a.pdf');
    eq(withPdf.pdfStatus, 'ready');
    eq(withPdf.pdf.pages, 1);
    if (!/^sha256:[a-f0-9]{64}$/.test(withPdf.pdf.id)) throw new Error('pdfId 不是 sha256');
    const cacheFile = path.join(root, 'pdfs', withPdf.pdf.id.slice(7) + '.pages.json');
    if (!fs.existsSync(cacheFile)) throw new Error('缺 DP-03 pages.json');
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    eq(cache.pdfId, withPdf.pdf.id);
    eq(cache.pages, 1);
    eq(cache.items.length, 1);
    eq(cache.items[0].width, 612);
    eq(cache.items[0].height, 792);
    if (!cache.builtAt) throw new Error('pages.json 缺 builtAt');
    const st = store.pdfStat(withPdf.pdf.id);
    eq(st.size, buf.length);
    await rejects(() => store.uploadPdf(p.id, Buffer.from('other'), 'b.pdf'), 409);
    eq(store.listPapers({ pdfStatus: 'ready' }).length, 1);
  });

  await ta('文献库：PDF 论文必须有锚点笔记；URL-only 只允许总笔记', async () => {
    const root = T.tmp('plib');
    store.configure({ root });
    const pdfPaper = store.createPaper({ title: 'P' });
    store.uploadPdf(pdfPaper.id, makePdf(3, 'x'), 'x.pdf');
    await rejects(() => store.createNote(pdfPaper.id, { body: 'no anchor' }), 422);
    const n = store.createNote(pdfPaper.id, { anchor: { page: 3, rects: [[0.1, 0.2, 0.8, 0.3]], quote: 'q' }, body: 'ok' });
    eq(n.type, 'anchored');
    const urlPaper = store.createPaper({ title: 'U', url: 'https://example.com' });
    const s = store.createNote(urlPaper.id, { body: 'summary' });
    eq(s.type, 'paper-summary');
    eq(s.anchor, null);
    await rejects(() => store.createNote(urlPaper.id, { anchor: { page: 1 }, body: 'x' }), 422);
  });

  await ta('文献库：笔记更新/冲突/软删/恢复', async () => {
    const root = T.tmp('plib');
    store.configure({ root });
    const p = store.createPaper({ title: 'P' });
    const n = store.createNote(p.id, { body: 'v1' });
    const u = store.updateNote(n.id, { body: 'v2' }, { updatedAt: n.updatedAt, contentHash: n.contentHash });
    eq(u.body, 'v2');
    await rejects(() => store.updateNote(n.id, { body: 'bad' }, { updatedAt: n.updatedAt, contentHash: n.contentHash }), 409);
    const d = store.deleteNote(n.id, { updatedAt: u.updatedAt, contentHash: u.contentHash });
    eq(store.listNotes(p.id).length, 0);
    const r = store.restoreNote(n.id);
    eq(r.body, 'v2');
    eq(store.listNotes(p.id).length, 1);
  });

  await ta('文献库：布局保存/冲突', async () => {
    const root = T.tmp('plib');
    store.configure({ root });
    const p = store.createPaper({ title: 'P' });
    const l = store.getLayout(p.id);
    eq(l.notes && typeof l.notes, 'object');
    const saved = store.saveLayout(p.id, { canvas: { x: 1, y: 2, zoom: 1.5 }, notes: { a: { x: 1, y: 1, w: 4, h: 3, z: 1, open: true } } }, { updatedAt: l.updatedAt });
    eq(saved.canvas.zoom, 1.5);
    await rejects(() => store.saveLayout(p.id, { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }, { updatedAt: l.updatedAt }), 409);
  });

  await ta('文献库：完整性检查与坏文件', async () => {
    const root = T.tmp('plib');
    store.configure({ root });
    const p = store.createPaper({ title: 'P' });
    store.createNote(p.id, { body: 'ok' });
    const r = store.integrityCheck();
    eq(r.papers, 1);
    eq(r.notes, 1);
    const bad = path.join(root, 'papers', p.id, 'notes', 'bad.md');
    fs.writeFileSync(bad, 'not front matter');
    const r2 = store.integrityCheck();
    eq(r2.notes, 1); /* 坏文件跳过，不炸 */
  });

  await ta('文献库 HTTP：建论文/传 PDF/取 PDF/建笔记/布局/搜索', async () => {
    const root = T.tmp('plib-http');
    const s = await start(T, root);
    try {
      const created = await (await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'HTTP paper', authors: ['A'], year: 2020 }),
      })).json();
      const id = created.paper.id;
      const pdf = makePdf(2, 'http');
      const up = await fetch(s.base + '/api/paper-library/papers/' + id + '/pdf?filename=a.pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdf,
      });
      eq(up.status, 201);
      const paper = (await up.json()).paper;
      eq(paper.pdfStatus, 'ready');
      eq(paper.pdf.pages, 2);
      const got = await fetch(s.base + '/api/paper-library/pdfs/' + encodeURIComponent(paper.pdf.id));
      eq(got.status, 200);
      eq(got.headers.get('content-type'), 'application/pdf');
      eq(Buffer.from(await got.arrayBuffer()).toString(), pdf.toString());
      const range = await fetch(s.base + '/api/paper-library/pdfs/' + encodeURIComponent(paper.pdf.id), { headers: { Range: 'bytes=0-3' } });
      eq(range.status, 206);
      eq(range.headers.get('content-range').slice(0, 6), 'bytes ');
      const note = await (await fetch(s.base + '/api/paper-library/papers/' + id + '/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchor: { page: 2, rects: [[0, 0, 1, 1]], quote: 'q' }, body: 'hello' }),
      })).json();
      eq(note.note.anchor.page, 2);
      const layout0 = await (await fetch(s.base + '/api/paper-library/papers/' + id + '/layout')).json();
      const layoutNoBase = await fetch(s.base + '/api/paper-library/papers/' + id + '/layout', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }),
      });
      eq(layoutNoBase.status, 400);
      const layout = await fetch(s.base + '/api/paper-library/papers/' + id + '/layout', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: layout0.layout.updatedAt }),
      });
      eq(layout.status, 200);
      const search = await (await fetch(s.base + '/api/paper-library/search?q=http')).json();
      eq(search.papers.length, 1);
      const integrity = await (await fetch(s.base + '/api/paper-library/integrity')).json();
      eq(integrity.papers, 1);
    } finally { await s.close(); }
  });

  await ta('文献库：列表分页/筛选，PATCH/DELETE 支持 baseUpdatedAt', async () => {
    const root = T.tmp('plib-page');
    store.configure({ root });
    const a = store.createPaper({ title: 'Alpha', authors: ['Ann'], year: 2020, tags: ['nlp', 'nlp'] });
    eq(a.tags, ['nlp']);
    const b = store.createPaper({ title: 'Beta', status: 'reading', tags: ['cv'] });
    const c = store.createPaper({ title: 'Gamma', status: 'read', tags: ['nlp'] });
    eq(store.listPapers({}).length, 3);
    eq(store.listPapers({ status: 'reading' }).map(p => p.id), [b.id]);
    eq(store.listPapers({ tag: 'nlp' }).length, 2);
    const p1 = store.listPapersPage({ limit: 2 });
    eq(p1.total, 3);
    eq(p1.papers.length, 2);
    if (!p1.nextCursor) throw new Error('分页缺 nextCursor');
    const p2 = store.listPapersPage({ limit: 2, cursor: p1.nextCursor });
    eq(p2.papers.length, 1);
    const allIds = p1.papers.concat(p2.papers).map(p => p.id).sort();
    eq(allIds, [a.id, b.id, c.id].sort());
    await rejects(() => store.listPapersPage({ limit: 'x' }), 400);
    await rejects(() => store.listPapersPage({ cursor: '***' }), 400);
    await rejects(() => store.updatePaper(a.id, { title: 'NoBase' }, {}), 400);
    await rejects(() => store.updatePaper(a.id, { title: 'NoBase2' }), 400);
    await rejects(() => store.deletePaper(a.id, {}), 400);
    const u = store.updatePaper(a.id, { status: 'reading' }, { baseUpdatedAt: a.updatedAt });
    eq(u.status, 'reading');
    await rejects(() => store.updatePaper(a.id, { title: 'X' }, { baseUpdatedAt: a.updatedAt }), 409);
    await rejects(() => store.updatePaper(a.id, { title: '' }, { baseUpdatedAt: u.updatedAt }), 422);
    const d = store.deletePaper(a.id, { baseUpdatedAt: u.updatedAt });
    eq(d.deleted, true);
    await rejects(() => store.updatePaper(a.id, { title: 'Y' }, { baseUpdatedAt: u.updatedAt }), 404);
  });

  await ta('文献库：URL-only 总笔记 + 上传 PDF（D-29 保留旧总笔记，新增加锚点）', async () => {
    const root = T.tmp('plib-legacy');
    store.configure({ root });
    const p = store.createPaper({ title: 'URL only', url: 'https://example.org' });
    eq(p.pdfStatus, 'none');
    const s = store.createNote(p.id, { type: 'paper-summary', body: '总笔记 v1' });
    eq(s.pdfId, null);
    await rejects(() => store.createNote(p.id, { anchor: { page: 1 }, body: 'x' }), 422);
    /* 旧总笔记存在时允许首次上传 PDF（0A D-29） */
    const withPdf = store.uploadPdf(p.id, makePdf(1, 'legacy'), 'x.pdf');
    eq(withPdf.pdfStatus, 'ready');
    const notes = store.listNotes(p.id);
    eq(notes.length, 1);
    eq(notes[0].id, s.id);
    eq(notes[0].type, 'paper-summary');
    /* 旧总笔记保留可读/可改 */
    eq(store.getNote(s.id).body, '总笔记 v1');
    const su = store.updateNote(s.id, { body: '总笔记 v2' }, { baseUpdatedAt: s.updatedAt, baseContentHash: s.contentHash });
    eq(su.body, '总笔记 v2');
    eq(su.type, 'paper-summary');
    /* PDF 论文新增笔记必须有锚点：新总笔记拒绝，新锚点笔记通过 */
    await rejects(() => store.createNote(p.id, { type: 'paper-summary', body: '新总笔记' }), 422);
    let summaryErr = null;
    try { store.createNote(p.id, { type: 'paper-summary', body: '新总笔记' }); } catch (e) { summaryErr = e; }
    if (!summaryErr || summaryErr.status !== 422) throw new Error('PDF 论文新增总笔记应 422');
    if (!/必须有锚点|不允许新增 paper-summary/.test(summaryErr.message) || /pdfId/.test(summaryErr.message))
      throw new Error('PDF 论文新增总笔记文案误导：' + summaryErr.message);
    await rejects(() => store.createNote(p.id, { body: '无锚点' }), 422);
    const anchored = store.createNote(p.id, { anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: '锚点' });
    eq(anchored.type, 'anchored');
    eq(anchored.pdfId, withPdf.pdf.id);
    /* 已软删到 _trash 的锚点笔记也算笔记：移除 PDF 必须拒绝，避免 restore 422 */
    const p3 = store.createPaper({ title: 'trash notes' });
    const withPdf3 = store.uploadPdf(p3.id, makePdf(1, 'trashpdf'), 't.pdf');
    const n3 = store.createNote(p3.id, { anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'anchored' });
    const d3 = store.deleteNote(n3.id, { baseUpdatedAt: n3.updatedAt, baseContentHash: n3.contentHash });
    eq(!!d3.deletedAt, true);
    await rejects(() => store.removePdf(p3.id, { baseUpdatedAt: withPdf3.updatedAt }), 409);
    const restored = store.restoreNote(n3.id);
    eq(restored.anchor.page, 1);
    /* 旧文件里混入的 paper-summary + PDF 组合（历史遗留）仍可读/可改/可恢复；但禁止新增 */
    const pLegacy = store.createPaper({ title: 'legacy mix' });
    const withLegacyPdf = store.uploadPdf(pLegacy.id, makePdf(1, 'legacy'), 'l.pdf');
    const legacyId = 'pn_33333333-3333-4333-8333-333333333333';
    const legacySummary = '---\n' +
      'schema: paper-note/1\n' +
      'id: ' + legacyId + '\n' +
      'paper: ' + pLegacy.id + '\n' +
      'pdfId: null\n' +
      'type: paper-summary\n' +
      'anchor: null\n' +
      'tags: []\n' +
      'contextTaskId: null\n' +
      'createdAt: 2026-12-22T12:00:00.000Z\n' +
      'updatedAt: 2026-12-22T12:00:00.000Z\n' +
      'deletedAt: null\n' +
      '---\n\n旧总笔记\n';
    fs.mkdirSync(path.join(root, 'papers', pLegacy.id, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(root, 'papers', pLegacy.id, 'notes', legacyId + '.md'), legacySummary);
    const legacyRead = store.getNote(legacyId);
    eq(legacyRead.type, 'paper-summary');
    eq(legacyRead.pdfId, null);
    eq(store.listNotes(pLegacy.id).length, 1);
    const legacyUpd = store.updateNote(legacyId, { body: '旧总笔记可改' },
      { baseUpdatedAt: legacyRead.updatedAt, baseContentHash: legacyRead.contentHash });
    eq(legacyUpd.body, '旧总笔记可改');
    await rejects(() => store.createNote(pLegacy.id, { type: 'paper-summary', body: '新总笔记' }), 422);
    /* 旧 _trash 总笔记可恢复（保留），恢复后仍可读 */
    const trashLegacyId = 'pn_44444444-4444-4444-8444-444444444444';
    const trashLegacyDir = path.join(root, '_trash', pLegacy.id);
    fs.mkdirSync(trashLegacyDir, { recursive: true });
    const trashLegacy = legacySummary
      .replace(legacyId, trashLegacyId)
      .replace('deletedAt: null', 'deletedAt: 2026-12-22T12:01:00.000Z');
    fs.writeFileSync(path.join(trashLegacyDir, trashLegacyId + '.md'), trashLegacy);
    const restoredLegacy = store.restoreNote(trashLegacyId);
    eq(restoredLegacy.type, 'paper-summary');
    eq(restoredLegacy.deletedAt, null);
    eq(store.getNote(trashLegacyId).body.trim(), '旧总笔记');
    void withLegacyPdf;
    /* 无笔记论文可移除 PDF；移除后再上传同内容仍可复用 */
    const p2 = store.createPaper({ title: 'removable' });
    const withPdf2 = store.uploadPdf(p2.id, makePdf(1, 'r'), 'r.pdf');
    await rejects(() => store.removePdf(p2.id, {}), 400);
    const cleared = store.removePdf(p2.id, { baseUpdatedAt: withPdf2.updatedAt });
    eq(cleared.pdf, null);
    eq(cleared.pdfStatus, 'none');
  });

  await ta('文献库：PDF 损坏/空/超限拒绝、页面缓存、pdfStat 路径校验', async () => {
    const root = T.tmp('plib-pdf');
    store.configure({ root });
    const p = store.createPaper({ title: 'P' });
    await rejects(() => store.uploadPdf(p.id, Buffer.alloc(0), 'empty.pdf'), 400);
    await rejects(() => store.uploadPdf(p.id, Buffer.from('not a pdf'), 'bad.pdf'), 422);
    await rejects(() => store.uploadPdf(p.id, Buffer.from('%PDF-1.4 garbage-not-real-pdf'), 'garbage.pdf'), 422);
    const big = Buffer.alloc(100 * 1024 * 1024 + 1);
    await rejects(() => store.uploadPdf(p.id, big, 'big.pdf'), 413);
    await rejects(() => store.pdfStat('not-a-pdf'), 400);
    await rejects(() => store.pdfStat('sha256:../../etc/passwd'), 403);
    await rejects(() => store.pdfStat('sha256:' + 'a'.repeat(64)), 404);
    const okBuf = makePdf(2, 'body');
    const ok = store.uploadPdf(p.id, okBuf, 'ok.pdf');
    eq(ok.pdf.pages, 2);
    const st = store.pdfStat(ok.pdf.id);
    eq(st.size, okBuf.length);
    eq(st.id, ok.pdf.id);
    const cacheFile = path.join(root, 'pdfs', ok.pdf.id.slice(7) + '.pages.json');
    const cache = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    eq(cache.pages, 2);
    eq(cache.items.map(x => x.page), [1, 2]);
  });

  await ta('文献库：笔记 front matter 规范化/YAML 兼容/未知字段/锚点校验/512KB 上限', async () => {
    const root = T.tmp('plib-note');
    store.configure({ root });
    const p = store.createPaper({ title: 'P' });
    const withPdf = store.uploadPdf(p.id, makePdf(5, 'note'), 'p.pdf');
    const anchor = { page: 3, pageLabel: '3', rects: [[0.1, 0.2, 0.8, 0.3], [0.1, 0.4, 0.6, 0.5]], quote: 'We prove that.', section: '3.2 Convergence' };
    const n = store.createNote(p.id, { anchor, body: '# 证明思路\n\n正文', tags: ['method', 'NTK'] });
    const file = path.join(root, 'papers', p.id, 'notes', n.id + '.md');
    const raw = fs.readFileSync(file, 'utf8');
    if (!raw.includes('schema: paper-note/1')) throw new Error('front matter schema 未按 YAML 写出');
    if (!raw.includes('  page: 3')) throw new Error('anchor 未按块写出');
    if (!raw.includes('tags: [method, NTK]')) throw new Error('tags 写出格式不对');
    if (!raw.includes('\n---\n\n# 证明思路')) throw new Error('正文分隔不对');
    const back = store.getNote(n.id);
    eq(back.anchor.page, 3);
    eq(back.anchor.rects.length, 2);
    eq(back.anchor.quote, 'We prove that.');
    /* 设计示例里的 YAML 块风格也能读 */
    const manualId = 'pn_11111111-1111-4111-8111-111111111111';
    const manual = '---\n' +
      'schema: paper-note/1\n' +
      'id: ' + manualId + '\n' +
      'paper: ' + p.id + '\n' +
      'pdfId: ' + withPdf.pdf.id + '\n' +
      'type: anchored\n' +
      'anchor:\n' +
      '  page: 5\n' +
      '  pageLabel: "5"\n' +
      '  rects: [[0.12, 0.31, 0.88, 0.35]]\n' +
      '  quote: "We prove that the network converges..."\n' +
      '  section: "3.2 Convergence"\n' +
      'tags: [method, NTK]\n' +
      'contextTaskId: 7183384342167553\n' +
      'createdAt: 2026-12-22T12:00:00.000Z\n' +
      'updatedAt: 2026-12-22T12:05:00.000Z\n' +
      '---\n\n' +
      '# 证明思路\n\n这里只用了 ReLU。\n';
    fs.writeFileSync(path.join(root, 'papers', p.id, 'notes', manualId + '.md'), manual);
    const parsed = store.getNote(manualId);
    eq(parsed.anchor.pageLabel, '5');
    eq(parsed.anchor.section, '3.2 Convergence');
    eq(parsed.contextTaskId, 7183384342167553);
    eq(parsed.tags, ['method', 'NTK']);
    /* 非法锚点 */
    await rejects(() => store.createNote(p.id, { anchor: { page: 0 }, body: 'x' }), 422);
    await rejects(() => store.createNote(p.id, { anchor: { page: 1, rects: [[0, 0, 1.2, 0.5]] }, body: 'x' }), 422);
    await rejects(() => store.createNote(p.id, { anchor: { page: 1, rects: [[0, 0, 0, 0]] }, body: 'x' }), 422);
    await rejects(() => store.createNote(p.id, { anchor: { page: 1, quote: 'x'.repeat(1001) }, body: 'x' }), 422);
    await rejects(() => store.createNote(p.id, { anchor: { page: 1, bogus: 1 }, body: 'x' }), 422);
    await rejects(() => store.createNote(p.id, { type: 'paper-summary', body: 'x' }), 422);
    /* 未知字段拒收（原文件不动） */
    const badFile = path.join(root, 'papers', p.id, 'notes', 'pn_badfield.md');
    const badText = manual.replace(manualId, 'pn_badfield').replace('type: anchored', 'type: anchored\nbogus: 1');
    fs.writeFileSync(badFile, badText);
    await rejects(() => store.getNote('pn_badfield'), 422);
    eq(fs.readFileSync(badFile, 'utf8'), badText);
    /* 512KB 上限；写失败不落半成品，原笔记保持原样 */
    await rejects(() => store.createNote(p.id, { anchor: { page: 1 }, body: 'x'.repeat(600 * 1024) }), 413);
    const keep = store.createNote(p.id, { anchor: { page: 1 }, body: 'keep me' });
    await rejects(() => store.updateNote(keep.id, { body: 'y'.repeat(600 * 1024) }, { baseUpdatedAt: keep.updatedAt, baseContentHash: keep.contentHash }), 413);
    eq(store.getNote(keep.id).body, 'keep me');
    eq(store.getNote(keep.id).contentHash, keep.contentHash);
  });

  await ta('文献库：CRLF 正文规范化/hash 稳定/缺时间戳拒收/base 必填/笔记排序/索引派生', async () => {
    const root = T.tmp('plib-note2');
    store.configure({ root });
    const p = store.createPaper({ title: 'P' });
    const withPdf = store.uploadPdf(p.id, makePdf(3, 'crlf'), 'p.pdf');
    const n = store.createNote(p.id, { anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'line1\r\nline2' });
    eq(n.body, 'line1\nline2');
    const file = path.join(root, 'papers', p.id, 'notes', n.id + '.md');
    if (fs.readFileSync(file, 'utf8').includes('\r')) throw new Error('笔记落盘未规范化成 LF');
    const g1 = store.getNote(n.id);
    eq(g1.contentHash, n.contentHash);
    eq(g1.body, 'line1\nline2');
    await rejects(() => store.updateNote(n.id, { body: 'x' }, {}), 400);
    await rejects(() => store.updateNote(n.id, { body: 'x' }, { baseUpdatedAt: n.updatedAt }), 400);
    const u = store.updateNote(n.id, { body: 'a\r\nb' }, { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash });
    eq(u.body, 'a\nb');
    const g2 = store.getNote(n.id);
    eq(g2.body, 'a\nb');
    eq(g2.contentHash, u.contentHash);
    const u2 = store.updateNote(n.id, { body: 'c' }, { updatedAt: u.updatedAt, contentHash: u.contentHash });
    eq(u2.body, 'c');
    await rejects(() => store.deleteNote(n.id, {}), 400);
    /* 缺 createdAt/updatedAt 的手写笔记：拒收（不再每次读取用 now() 重算 hash） */
    const noTsId = 'pn_22222222-2222-4222-8222-222222222222';
    const noTs = '---\n' +
      'schema: paper-note/1\n' +
      'id: ' + noTsId + '\n' +
      'paper: ' + p.id + '\n' +
      'pdfId: ' + withPdf.pdf.id + '\n' +
      'type: anchored\n' +
      'anchor: {"page": 1}\n' +
      'tags: []\n' +
      'contextTaskId: null\n' +
      'deletedAt: null\n' +
      '---\n\n正文\n';
    fs.writeFileSync(path.join(root, 'papers', p.id, 'notes', noTsId + '.md'), noTs);
    await rejects(() => store.getNote(noTsId), 422);
    /* 笔记排序：page，再 rects[0][1] y */
    const nPage3 = store.createNote(p.id, { anchor: { page: 3, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'p3' });
    const nPage1Down = store.createNote(p.id, { anchor: { page: 1, rects: [[0.1, 0.6, 0.5, 0.7]] }, body: 'p1down' });
    const nPage1Up = store.createNote(p.id, { anchor: { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]] }, body: 'p1up' });
    const ordered = store.listNotes(p.id).map(x => x.id);
    const expectOrder = [n.id, nPage1Up.id, nPage1Down.id, nPage3.id];
    if (JSON.stringify(ordered) !== JSON.stringify(expectOrder)) throw new Error('笔记顺序不对：' + JSON.stringify(ordered));
    /* 索引派生（直接改 paper.json 后搜索立即读到=无过期缓存） */
    const pfile = path.join(root, 'papers', p.id, 'paper.json');
    const pj = JSON.parse(fs.readFileSync(pfile, 'utf8'));
    pj.title = 'Changed Title';
    fs.writeFileSync(pfile, JSON.stringify(pj));
    eq(store.listPapers({ q: 'Changed' }).length, 1);
    /* URL 协议校验 */
    await rejects(() => store.createPaper({ title: 'XSS', url: 'javascript:alert(1)' }), 422);
    const goodUrl = store.createPaper({ title: 'ok url', url: 'https://example.org/p' });
    await rejects(() => store.updatePaper(goodUrl.id, { url: 'javascript:alert(2)' }, { baseUpdatedAt: goodUrl.updatedAt }), 422);
  });

  await ta('文献库：笔记冲突响应/软删进 _trash/恢复/审计动作', async () => {
    const root = T.tmp('plib-trash');
    store.configure({ root });
    const p = store.createPaper({ title: 'P' });
    const withPdf = store.uploadPdf(p.id, makePdf(2, 'trash'), 'p.pdf');
    const n = store.createNote(p.id, { anchor: { page: 2, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'v1' });
    const u = store.updateNote(n.id, { body: 'v2' }, { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash });
    eq(u.body, 'v2');
    let conflict = null;
    try { store.updateNote(n.id, { body: 'v3' }, { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash }); }
    catch (e) { conflict = e; }
    if (!conflict || conflict.status !== 409) throw new Error('未返回 409');
    eq(conflict.code, 'content_hash_mismatch');
    eq(conflict.serverVersion.contentHash, u.contentHash);
    const d = store.deleteNote(n.id, { baseUpdatedAt: u.updatedAt, baseContentHash: u.contentHash });
    eq(!!d.deletedAt, true);
    const trashFile = path.join(root, '_trash', p.id, n.id + '.md');
    if (!fs.existsSync(trashFile)) throw new Error('软删笔记未进 _trash');
    if (!fs.readFileSync(trashFile, 'utf8').includes('deletedAt: 202')) throw new Error('软删未写 deletedAt');
    eq(store.listNotes(p.id).length, 0);
    eq(store.listNotes(p.id, { includeDeleted: true }).length, 1);
    await rejects(() => store.getNote(n.id), 404);
    const r = store.restoreNote(n.id);
    eq(r.deletedAt, null);
    eq(store.listNotes(p.id).length, 1);
    /* 审计：动作、paper/note/actor/hash 齐全 */
    const month = new Date().toISOString().slice(0, 7);
    const auditFile = path.join(root, '_audit', month + '.jsonl');
    const rows = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map(JSON.parse);
    const actions = new Set(rows.map(x => x.action));
    ['create', 'update', 'delete', 'restore'].forEach(a => { if (!actions.has(a)) throw new Error('审计缺动作 ' + a); });
    const noteDel = rows.find(x => x.action === 'delete' && x.note === n.id);
    if (!noteDel || noteDel.paper !== p.id || noteDel.actor !== 'user' || !noteDel.afterHash) throw new Error('审计字段不全');
    void withPdf;
  });

  await ta('文献库：布局损坏回退默认不覆盖，baseUpdatedAt 校验', async () => {
    const root = T.tmp('plib-layout');
    store.configure({ root });
    const p = store.createPaper({ title: 'P' });
    const l0 = store.getLayout(p.id);
    eq(l0.notes, {});
    const bad = '{ not json';
    const lf = path.join(root, 'papers', p.id, 'layout.json');
    fs.writeFileSync(lf, bad);
    const l1 = store.getLayout(p.id);
    eq(l1.notes, {});
    eq(l1.canvas, { x: 0, y: 0, zoom: 1 });
    eq(fs.readFileSync(lf, 'utf8'), bad);
    /* 切片 2 判据补充（T-50「有提示」）：读取带 corrupt 标志，HTTP 响应带 layoutCorrupt/corrupt */
    const readCorrupt = store.readLayout(p.id);
    eq(readCorrupt.corrupt, true);
    eq(readCorrupt.layout.notes, {});
    eq(readCorrupt.layout.canvas, { x: 0, y: 0, zoom: 1 });
    eq(fs.readFileSync(lf, 'utf8'), bad);
    {
      const { app } = createApp({
        dataDir: T.tmp('plib-layout-corrupt-data'), token: 't', paperLibraryRoot: root,
      });
      const srv = await listenOnFetchSafePort(app);
      const base = 'http://127.0.0.1:' + srv.address().port;
      try {
        const rPaper = await rawHttp(base, '/api/paper-library/papers/' + p.id);
        eq(rPaper.status, 200);
        const jPaper = JSON.parse(rPaper.body);
        eq(jPaper.layoutCorrupt, true);
        eq(jPaper.layout.notes, {});
        const rLayout = await rawHttp(base, '/api/paper-library/papers/' + p.id + '/layout');
        eq(rLayout.status, 200);
        const jLayout = JSON.parse(rLayout.body);
        eq(jLayout.corrupt, true);
        eq(jLayout.layout.notes, {});
        eq(fs.readFileSync(lf, 'utf8'), bad);
      } finally {
        await new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });
      }
    }
    await rejects(() => store.saveLayout(p.id, { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }), 400);
    await rejects(() => store.saveLayout(p.id, { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }, { baseUpdatedAt: l1.updatedAt }), 422);
    eq(fs.readFileSync(lf, 'utf8'), bad);
    fs.unlinkSync(lf);
    const saved = store.saveLayout(p.id, {
      canvas: { x: 3, y: 4, zoom: 1.25 },
      notes: { n1: { x: 1, y: 2, w: 4, h: 3, z: 1, open: true } },
      baseUpdatedAt: l0.updatedAt,
    }, { baseUpdatedAt: l0.updatedAt });
    eq(saved.canvas.zoom, 1.25);
    await rejects(() => store.saveLayout(p.id, { canvas: { x: 9, y: 9, zoom: 1 }, notes: {} }), 400);
    let conflict = null;
    try { store.saveLayout(p.id, { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }, { baseUpdatedAt: l0.updatedAt }); }
    catch (e) { conflict = e; }
    if (!conflict || conflict.status !== 409) throw new Error('布局冲突未 409');
    await rejects(() => store.saveLayout(p.id, { canvas: { x: 0, y: 0, zoom: 1 }, notes: { a: { x: 1, y: 1, w: 0, h: 2, z: 1, open: true } } }, { baseUpdatedAt: saved.updatedAt }), 422);
    /* 剩余临时文件在下次 configure 时清理（原子写/G-05） */
    const strayTmp = path.join(root, 'papers', p.id, 'layout.json.tmp-999-1');
    fs.writeFileSync(strayTmp, 'half');
    store.configure({ root });
    eq(fs.existsSync(strayTmp), false);
  });

  await ta('文献库：完整性检查隔离坏 paper/note、孤儿报告、缺失 PDF', async () => {
    const root = T.tmp('plib-integrity');
    store.configure({ root });
    const p1 = store.createPaper({ title: 'Good' });
    store.createNote(p1.id, { body: 'summary' });
    const badNotePath = path.join(root, 'papers', p1.id, 'notes', 'bad.md');
    fs.writeFileSync(badNotePath, 'not front matter');
    const p2 = store.createPaper({ title: 'BadPaper' });
    const p2file = path.join(root, 'papers', p2.id, 'paper.json');
    fs.writeFileSync(p2file, '{ broken');
    const p3 = store.createPaper({ title: 'Deleted' });
    const n3 = store.createNote(p3.id, { body: 'orphan note' });
    await rejects(() => store.deletePaper(p3.id, {}), 400);
    const del3 = store.deletePaper(p3.id, { baseUpdatedAt: p3.updatedAt });
    eq(del3.deleted, true);
    /* 删除论文：整篇（paper.json/notes）进 _trash，原位置消失、笔记不可读 */
    if (!fs.existsSync(path.join(root, '_trash', p3.id, 'paper.json'))) throw new Error('删除论文未进 _trash');
    if (!fs.existsSync(path.join(root, '_trash', p3.id, 'notes', n3.id + '.md'))) throw new Error('删除论文未把笔记带入 _trash');
    await rejects(() => store.getPaper(p3.id), 404);
    await rejects(() => store.listNotes(p3.id), 404);
    await rejects(() => store.getNote(n3.id), 404);
    await rejects(() => store.updatePaper(p3.id, { title: 'x' }, { baseUpdatedAt: p3.updatedAt }), 404);
    /* 真正的孤儿：有 notes 没有 paper.json */
    const orphanDir = path.join(root, 'papers', 'p_orphan', 'notes');
    fs.mkdirSync(orphanDir, { recursive: true });
    fs.writeFileSync(path.join(orphanDir, 'pn_orphan.md'), 'x');
    const p4 = store.createPaper({ title: 'MissingPdf' });
    const withPdf = store.uploadPdf(p4.id, makePdf(1, 'missing'), 'm.pdf');
    fs.unlinkSync(path.join(root, 'pdfs', withPdf.pdf.id.slice(7) + '.pdf'));
    const report = store.integrityCheck();
    if (!report.bad.some(b => b.paper === p1.id && b.what === 'note')) throw new Error('坏笔记未报告');
    if (!report.bad.some(b => b.paper === p2.id && b.what === 'paper')) throw new Error('坏 paper 未报告');
    if (!report.orphans.some(o => o.paper === 'p_orphan' && o.note === 'pn_orphan')) throw new Error('孤儿笔记未报告');
    if (report.orphans.some(o => o.paper === p3.id)) throw new Error('已删除论文的笔记不应报孤儿（已随论文进 _trash）');
    if (!report.bad.some(b => b.paper === p4.id && b.what === 'pdf')) throw new Error('缺失 PDF 未报告');
    if (!report.quarantined.some(q => q.file === 'bad.md')) throw new Error('坏笔记未隔离');
    const qdir = path.join(root, '_quarantine');
    if (!fs.readdirSync(qdir).length) throw new Error('_quarantine 为空');
    eq(fs.readFileSync(badNotePath, 'utf8'), 'not front matter');
    eq(fs.readFileSync(p2file, 'utf8'), '{ broken');
    await rejects(() => store.getPaper(p2.id), 422);
    await rejects(() => store.pdfStat(withPdf.pdf.id), 404);
    eq(store.listNotes(p4.id).length, 0);
  });

  await ta('文献库 HTTP：agent 路由 actor=zcode、删除 PDF、冲突信封、静态 pdf.js', async () => {
    const root = T.tmp('plib-http2');
    const s = await start(T, root);
    try {
      const created = await (await fetch(s.base + '/api/agent/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Agent paper', url: 'https://example.org/p' }),
      })).json();
      const id = created.paper.id;
      let html = await fetch(s.base + '/app/vendor/pdfjs/pdf.mjs');
      eq(html.status, 200);
      if (!/javascript/.test(html.headers.get('content-type') || '')) throw new Error('pdf.mjs MIME 不是 JS');
      const cspHeader = html.headers.get('content-security-policy') || '';
      if (!/worker-src 'self'/.test(cspHeader)) throw new Error('CSP 缺 worker-src');
      if (!/(^|;)\s*script-src 'self'( 'sha256-[A-Za-z0-9+/=]+')*\s*(;|$)/.test(cspHeader)) throw new Error('CSP script-src 不是严格的同源：' + cspHeader);
      const scriptDir = (cspHeader.split(';').find(x => /^\s*script-src\b/.test(x)) || '');
      if (/wasm-unsafe-eval|unsafe-inline|unsafe-eval/.test(scriptDir)) throw new Error('CSP script-src 不得放宽：' + cspHeader);
      const worker = await fetch(s.base + '/app/vendor/pdfjs/pdf.worker.mjs');
      eq(worker.status, 200);
      if (!/frame-src 'self' blob:/.test(cspHeader)) throw new Error('CSP 缺 frame-src blob:（降级 iframe 用）');
      /* URL-only 旧总笔记：允许上传 PDF（D-29）；旧总笔记保留可读，新总笔记必须拒绝 */
      const summary = await (await fetch(s.base + '/api/agent/paper-library/papers/' + id + '/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'paper-summary', body: 'agent note' }),
      })).json();
      eq(summary.note.type, 'paper-summary');
      const pdfBuf = makePdf(1, 'agent');
      const upLegacy = await fetch(s.base + '/api/agent/paper-library/papers/' + id + '/pdf?filename=a.pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdfBuf,
      });
      eq(upLegacy.status, 201);
      const upLegacyBody = await upLegacy.json();
      eq(upLegacyBody.paper.pdfStatus, 'ready');
      const oldSummary = await fetch(s.base + '/api/paper-library/notes/' + summary.note.id);
      eq(oldSummary.status, 200);
      eq((await oldSummary.json()).note.type, 'paper-summary');
      const newSummary = await fetch(s.base + '/api/agent/paper-library/papers/' + id + '/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'paper-summary', body: 'blocked' }),
      });
      eq(newSummary.status, 422);
      /* 新建无笔记论文再上传 PDF */
      const createdPdf = await (await fetch(s.base + '/api/agent/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Agent PDF paper' }),
      })).json();
      const id2 = createdPdf.paper.id;
      const up = await fetch(s.base + '/api/agent/paper-library/papers/' + id2 + '/pdf?filename=a.pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdfBuf,
      });
      eq(up.status, 201);
      const upBody = await up.json();
      if (!upBody.pdf || !upBody.pdf.id || !upBody.paper) throw new Error('上传响应缺 pdf/paper');
      const r416 = await fetch(s.base + '/api/paper-library/pdfs/' + encodeURIComponent(upBody.pdf.id), {
        headers: { Range: 'bytes=999999-' },
      });
      eq(r416.status, 416);
      /* 后缀范围大于文件大小：返回完整表示（RFC 9110），不是 416 */
      const suffixAll = await fetch(s.base + '/api/paper-library/pdfs/' + encodeURIComponent(upBody.pdf.id), {
        headers: { Range: 'bytes=-999999' },
      });
      eq(suffixAll.status, 206);
      eq(suffixAll.headers.get('content-range'), 'bytes 0-' + (pdfBuf.length - 1) + '/' + pdfBuf.length);
      eq(Buffer.from(await suffixAll.arrayBuffer()).equals(pdfBuf), true);
      const suffixTail = await fetch(s.base + '/api/paper-library/pdfs/' + encodeURIComponent(upBody.pdf.id), {
        headers: { Range: 'bytes=-4' },
      });
      eq(suffixTail.status, 206);
      eq(suffixTail.headers.get('content-range'),
        'bytes ' + (pdfBuf.length - 4) + '-' + (pdfBuf.length - 1) + '/' + pdfBuf.length);
      eq((await suffixTail.arrayBuffer()).byteLength, 4);
      /* 锚点笔记 + 冲突信封 */
      const n1 = await (await fetch(s.base + '/api/agent/paper-library/papers/' + id2 + '/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'anchored', anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q' }, body: 'v1' }),
      })).json();
      const delPdf = await fetch(s.base + '/api/agent/paper-library/papers/' + id2 + '/pdf', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUpdatedAt: upBody.paper.updatedAt }),
      });
      eq(delPdf.status, 409);
      /* 缺 base 的 HTTP 写一律拒绝（400） */
      eq((await fetch(s.base + '/api/paper-library/notes/' + n1.note.id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ body: 'no base' }),
      })).status, 400);
      eq((await fetch(s.base + '/api/paper-library/notes/' + n1.note.id, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      })).status, 400);
      eq((await fetch(s.base + '/api/paper-library/papers/' + id2, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ status: 'read' }),
      })).status, 400);
      eq((await fetch(s.base + '/api/paper-library/papers/' + id2 + '/layout', {
        method: 'PUT', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }),
      })).status, 400);
      const patched = await fetch(s.base + '/api/paper-library/notes/' + n1.note.id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'v2', baseUpdatedAt: n1.note.updatedAt, baseContentHash: n1.note.contentHash }),
      });
      eq(patched.status, 200);
      const p2 = await patched.json();
      const conflictRes = await fetch(s.base + '/api/paper-library/notes/' + n1.note.id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'v3', baseUpdatedAt: n1.note.updatedAt, baseContentHash: n1.note.contentHash }),
      });
      eq(conflictRes.status, 409);
      const conflictBody = await conflictRes.json();
      eq(conflictBody.code, 'content_hash_mismatch');
      if (!conflictBody.serverVersion || conflictBody.serverVersion.contentHash !== p2.note.contentHash)
        throw new Error('409 缺 serverVersion');
      /* 审计 actor=zcode */
      const month = new Date().toISOString().slice(0, 7);
      const rows = fs.readFileSync(path.join(root, '_audit', month + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
      if (!rows.some(r => r.action === 'create' && r.paper === id && r.actor === 'zcode')) throw new Error('缺 zcode 审计');
      if (!rows.some(r => r.action === 'create' && r.note === n1.note.id && r.actor === 'zcode')) throw new Error('缺 zcode 笔记审计');
      /* 删除 PDF 路由（无笔记论文） */
      const c2 = await (await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'No notes' }),
      })).json();
      const up2 = await (await fetch(s.base + '/api/paper-library/papers/' + c2.paper.id + '/pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdfBuf,
      })).json();
      const rm = await fetch(s.base + '/api/paper-library/papers/' + c2.paper.id + '/pdf', {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUpdatedAt: up2.paper.updatedAt }),
      });
      eq(rm.status, 200);
      eq((await rm.json()).paper.pdfStatus, 'none');
      /* 错误信封：坏 JSON / 缺 title */
      const badJson = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{bad',
      });
      eq(badJson.status, 400);
      eq((await badJson.json()).code, 'invalid_json');
      const noTitle = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}),
      });
      eq(noTitle.status, 400);
      const badDoi = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ doi: 'not-a-doi' }),
      });
      eq(badDoi.status, 400);
      /* 路径穿越/非法 id */
      const traverse = await fetch(s.base + '/api/paper-library/papers/..%2F..%2Fsecret');
      if (![400, 403, 404].includes(traverse.status)) throw new Error('路径穿越未拒绝：' + traverse.status);
      /* 自描述入口端点清单与已实现路由同步（含恢复/删除/笔记 CRUD） */
      const desc = await (await fetch(s.base + '/api/agent')).json();
      const eps = desc.endpoints || [];
      function assertEp(method, path) {
        const hit = eps.some(function (e) {
          const m = String(e.method || '').toUpperCase();
          return m.split('/').includes(method) && String(e.path) === path;
        });
        if (!hit) throw new Error('/api/agent 端点清单缺 ' + method + ' ' + path);
      }
      assertEp('DELETE', '/api/paper-library/papers/:id');
      assertEp('POST', '/api/paper-library/papers/:id/restore');
      assertEp('DELETE', '/api/paper-library/papers/:id/pdf');
      assertEp('GET', '/api/paper-library/papers/:id/notes?includeDeleted=');
      assertEp('GET', '/api/paper-library/notes/:id');
      assertEp('PATCH', '/api/paper-library/notes/:id');
      assertEp('DELETE', '/api/paper-library/notes/:id');
      assertEp('POST', '/api/paper-library/notes/:id/restore');
    } finally { await s.close(); }
  });

  await ta('文献库 HTTP：远程鉴权/READ_TOKEN/路径越界 403', async () => {
    const root = T.tmp('plib-auth');
    const { app } = createApp({
      dataDir: T.tmp('plib-auth-data'), token: 't', readToken: 'r', paperLibraryRoot: root,
    });
    const srv = await listenOnFetchSafePort(app);
    const base = 'http://127.0.0.1:' + srv.address().port;
    const close = () => new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });
    try {
      const headers = extra => Object.assign({ Host: 'lxpsystem.example' }, extra || {});
      eq((await rawHttp(base, '/api/paper-library/papers', { headers: headers() })).status, 401);
      eq((await rawHttp(base, '/api/paper-library/papers', { headers: headers({ Authorization: 'Bearer wrong' }) })).status, 401);
      eq((await rawHttp(base, '/api/paper-library/papers', { headers: headers({ Authorization: 'Bearer r' }) })).status, 200);
      eq((await rawHttp(base, '/api/paper-library/papers', {
        method: 'POST', headers: headers({ Authorization: 'Bearer r' }), body: { title: 'ro' },
      })).status, 403);
      const created = await rawHttp(base, '/api/paper-library/papers', {
        method: 'POST', headers: headers({ Authorization: 'Bearer t' }), body: { title: 'auth paper' },
      });
      eq(created.status, 201);
      const trav = await rawHttp(base, '/api/paper-library/papers/..%2F..%2Fsecret', {
        headers: headers({ Authorization: 'Bearer t' }),
      });
      eq(trav.status, 403);
    } finally { await close(); }
  });

  await ta('文献库 HTTP：READ_TOKEN GET integrity 只读报告，不写 _quarantine/_audit', async () => {
    const root = T.tmp('plib-ro-integrity');
    const badDir = path.join(root, 'papers', 'p_bad');
    fs.mkdirSync(badDir, { recursive: true });
    const badText = '{ broken';
    fs.writeFileSync(path.join(badDir, 'paper.json'), badText);
    const { app } = createApp({
      dataDir: T.tmp('plib-ro-data'), token: 't', readToken: 'r', paperLibraryRoot: root,
    });
    const srv = await listenOnFetchSafePort(app);
    const base = 'http://127.0.0.1:' + srv.address().port;
    const close = () => new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });
    try {
      const qdir = path.join(root, '_quarantine');
      const adir = path.join(root, '_audit');
      eq(fs.readdirSync(qdir), []);
      eq(fs.readdirSync(adir), []);
      const ro = await rawHttp(base, '/api/paper-library/integrity', {
        headers: { Host: 'lxpsystem.example', Authorization: 'Bearer r' },
      });
      eq(ro.status, 200);
      const roBody = JSON.parse(ro.body);
      if (!roBody.bad.some(x => x.paper === 'p_bad' && x.what === 'paper'))
        throw new Error('只读完整性报告缺坏 paper：' + ro.body);
      eq(roBody.quarantined, []);
      eq(fs.readdirSync(qdir), []);
      eq(fs.readdirSync(adir), []);
      eq(fs.readFileSync(path.join(badDir, 'paper.json'), 'utf8'), badText);
      /* 本机回环显式带 READ_TOKEN 时也按只读处理 */
      const localRo = await rawHttp(base, '/api/paper-library/integrity', {
        headers: { Authorization: 'Bearer r' },
      });
      eq(localRo.status, 200);
      const localBody = JSON.parse(localRo.body);
      if (!localBody.bad.some(x => x.paper === 'p_bad' && x.what === 'paper'))
        throw new Error('本机只读完整性报告缺坏 paper：' + localRo.body);
      eq(fs.readdirSync(qdir), []);
      eq(fs.readdirSync(adir), []);
      /* 完整令牌仍执行隔离与审计（确认不是把该功能一刀切关掉） */
      const full = await rawHttp(base, '/api/paper-library/integrity', {
        headers: { Host: 'lxpsystem.example', Authorization: 'Bearer t' },
      });
      eq(full.status, 200);
      const fullBody = JSON.parse(full.body);
      if (!fullBody.quarantined.some(q => q.paper === 'p_bad'))
        throw new Error('完整令牌完整性检查未隔离坏文件：' + full.body);
      if (!fs.readdirSync(qdir).length) throw new Error('完整令牌未写 _quarantine');
      if (!fs.readdirSync(adir).length) throw new Error('完整令牌未写 _audit');
    } finally { await close(); }
  });

  await ta('文献库：PDF 解析硬化（页数上限/Page 对象校验/流内容伪字典/对象流上限）', async () => {
    const root = T.tmp('plib-pdf-harden');
    store.configure({ root });
    const p = store.createPaper({ title: 'H' });
    /* /Count 巨大：拒绝，避免按 /Count 分配海量 items */
    const hugeCount = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [] /Count 1000000000 >>',
    });
    await rejects(() => store.uploadPdf(p.id, hugeCount, 'huge.pdf'), 422);
    /* 只有 /Pages Count 与 MediaBox、没有任何 /Type /Page 对象：拒绝（不能按 Count 兜底造页） */
    const noPageObjects = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [] /Count 1 /MediaBox [0 0 612 792] >>',
    });
    await rejects(() => store.uploadPdf(p.id, noPageObjects, 'nopages.pdf'), 422);
    /* 有真实 Page 对象但 /Count 巨大：仍拒绝 */
    const hugeCount2 = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 20000 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    });
    await rejects(() => store.uploadPdf(p.id, hugeCount2, 'huge2.pdf'), 422);
    /* Page 对象缺 /Parent 拒绝 */
    const badPage = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /MediaBox [0 0 612 792] >>',
    });
    await rejects(() => store.uploadPdf(p.id, badPage, 'badpage.pdf'), 422);
    /* 对象同时声明 Page/Pages 冲突拒绝 */
    const mixedType = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Type /Pages /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    });
    await rejects(() => store.uploadPdf(p.id, mixedType, 'mixed.pdf'), 422);
    /* 缺 MediaBox 拒绝（不再默认 612x792） */
    const noBox = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R >>',
    });
    await rejects(() => store.uploadPdf(p.id, noBox, 'nobox.pdf'), 422);
    /* 嵌套字典 / 字符串里的伪 Page 字典不算页面对象 */
    const nestedFake = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [] /Count 0 /Extra << /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> >>',
    });
    await rejects(() => store.uploadPdf(p.id, nestedFake, 'nested.pdf'), 422);
    const stringFake = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R /Title (<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>) >>',
      2: '<< /Type /Pages /Kids [] /Count 0 >>',
    });
    await rejects(() => store.uploadPdf(p.id, stringFake, 'string.pdf'), 422);
    /* 内容流里的伪 Page 字典不得计入页数或覆盖尺寸 */
    const fakeMarker = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>';
    const withFake = store.uploadPdf(p.id, makePdf(1, fakeMarker), 'fake.pdf');
    eq(withFake.pdf.pages, 1);
    const cacheFile = path.join(root, 'pdfs', withFake.pdf.id.slice(7) + '.pages.json');
    eq(JSON.parse(fs.readFileSync(cacheFile, 'utf8')).items[0].width, 612);
    /* 合法 ObjStm（压缩对象流）仍能解析 */
    const p2 = store.createPaper({ title: 'ObjStm' });
    const objStmOk = store.uploadPdf(p2.id, makeObjStmPdf(), 'objstm.pdf');
    eq(objStmOk.pdf.pages, 1);
    eq(JSON.parse(fs.readFileSync(path.join(root, 'pdfs', objStmOk.pdf.id.slice(7) + '.pages.json'), 'utf8')).items[0].width, 300);
    /* 压缩炸弹：maxOutputLength / 总量上限拒绝 */
    const p3 = store.createPaper({ title: 'Bomb' });
    const bombBefore = Date.now();
    await rejects(() => store.uploadPdf(p3.id, makeZipBombPdf(), 'bomb.pdf'), 422);
    if (Date.now() - bombBefore > 5000) throw new Error('压缩炸弹处理耗时过长');
    eq(store.getPaper(p3.id).pdfStatus, 'none');
  });

  await ta('文献库：流对象自身字典/CR-only stream 内容里的伪 Page 不计入页数', async () => {
    const root = T.tmp('plib-streamfake');
    store.configure({ root });
    const p1 = store.createPaper({ title: 'StreamDictFake' });
    const streamDictFake = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      4: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Length 0 >>\nstream\n\nendstream',
    });
    const up1 = store.uploadPdf(p1.id, streamDictFake, 'dictfake.pdf');
    eq(up1.pdf.pages, 1);
    const cache1 = JSON.parse(fs.readFileSync(path.join(root, 'pdfs', up1.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    eq(cache1.items.length, 1);
    eq(cache1.items[0].width, 612);

    const p2 = store.createPaper({ title: 'CrOnlyFake' });
    const fakePage = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>';
    const crStreamFake = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      4: '<< /Length ' + Buffer.byteLength(fakePage) + ' >>\nstream\r' + fakePage + '\nendstream',
    });
    const up2 = store.uploadPdf(p2.id, crStreamFake, 'crfake.pdf');
    eq(up2.pdf.pages, 1);
    const cache2 = JSON.parse(fs.readFileSync(path.join(root, 'pdfs', up2.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    eq(cache2.items.length, 1);
    eq(cache2.items[0].width, 612);
  });

  await ta('文献库：流内容含字面 endstream / stream 后空白时正确剥离（不误增页数）', async () => {
    const root = T.tmp('plib-stream-harden');
    store.configure({ root });
    const fakePage = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>';
    function streamPdf(streamKeyword, data) {
      return makePdfObjects({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
        4: '<< /Length ' + Buffer.byteLength(data, 'latin1') + ' >>\n' +
          streamKeyword + data + '\nendstream',
      });
    }
    function uploadExpectOnePage(title, buf) {
      const p = store.createPaper({ title });
      const up = store.uploadPdf(p.id, buf, title + '.pdf');
      eq(up.pdf.pages, 1);
      const cache = JSON.parse(fs.readFileSync(path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
      eq(cache.items.length, 1);
      eq(cache.items[0].width, 612);
    }
    /* 流内容里的字面 endstream 后跟伪 Page，真实 endstream 在末尾：必须按 /Length 跳过 */
    uploadExpectOnePage('InnerEndstream', streamPdf('stream\n', 'junk endstream ' + fakePage));
    /* stream 关键字后带空格 / 制表符再接 EOL */
    uploadExpectOnePage('StreamSpace', streamPdf('stream \n', fakePage));
    uploadExpectOnePage('StreamTab', streamPdf('stream\t\n', fakePage));
    /* 无直接 /Length 时也要跳过内层字面 endstream，按结构找到真正的 endstream */
    uploadExpectOnePage('NoLengthInnerEnd', makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      4: 'stream\njunk endstream ' + fakePage + '\nendstream',
    }));
    /* 对象流字典 stream 关键字后带空白仍能解压 ObjStm */
    const objStmBody = '3 0 4 0 ' +
      '<< /Type /Pages /Kids [4 0 R] /Count 1 >> ' +
      '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 300 400] >>';
    const z = zlib.deflateSync(Buffer.from(objStmBody, 'latin1'));
    const pObj = store.createPaper({ title: 'ObjStm space' });
    const objStmSpace = makePdfWithXrefStreamObjects(
      [
        { id: 1, body: '<< /Type /Catalog /Pages 3 0 R >>' },
        { id: 2, body: '<< /Type /ObjStm /N 2 /First 6 /Filter /FlateDecode /Length ' + z.length +
          ' >>\nstream \n' + z.toString('latin1') + '\nendstream' },
      ],
      [
        { id: 3, objStmId: 2, index: 0 },
        { id: 4, objStmId: 2, index: 1 },
      ], 1);
    const upObj = store.uploadPdf(pObj.id, objStmSpace, 'objstm-space.pdf');
    eq(upObj.pdf.pages, 1);
    const objCache = JSON.parse(fs.readFileSync(path.join(root, 'pdfs', upObj.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    eq(objCache.items[0].width, 300);
  });

  await ta('文献库：PDF 流内伪 Page 绕过关闭（注释/字符串字典/空字节 stream/伪 ObjStm）与 Page 校验', async () => {
    const root = T.tmp('plib-pdf-bypass');
    store.configure({ root });
    const base = {
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    };
    const fakePage = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>';
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    /* 流对象自身字典带 /Type /Page，但字典与 stream 之间有注释：仍须整段剥离，不计页数 */
    const commentBeforeStream = makePdfObjects(Object.assign({}, base, {
      4: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >> % comment before stream\nstream\nab\nendstream',
    }));
    const up1 = upload('CommentBeforeStream', commentBeforeStream);
    eq(up1.pdf.pages, 1);
    eq(pagesMeta(up1).items[0].width, 612);
    /* 流对象字典的字符串字段里含 >>：字典配对不能被字符串里的 >> 打乱 */
    const stringGtInDict = makePdfObjects(Object.assign({}, base, {
      4: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Title (a >> b) >>\nstream\nab\nendstream',
    }));
    eq(upload('StringGtInDict', stringGtInDict).pdf.pages, 1);
    /* stream 关键字后可带空字节等 PDF 水平空白：流内容里的伪 Page 不得计入 */
    const nulAfterStream = makePdfObjects(Object.assign({}, base, {
      4: '<< /Length 20 >>\nstream\x00\n' + fakePage + '\nendstream',
    }));
    eq(upload('NulAfterStream', nulAfterStream).pdf.pages, 1);
    /* 字典与 stream 之间用 NUL 分隔同样视为空白：流对象自身字典仍须剥离 */
    const nulBeforeStream = makePdfObjects(Object.assign({}, base, {
      4: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] >>\x00stream\nab\nendstream',
    }));
    eq(upload('NulBeforeStream', nulBeforeStream).pdf.pages, 1);
    /* 字面字符串里的 "stream\\n" 不能被当成流关键字而截掉后面的真实页面 */
    const streamInString = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R /Title (stream\n' + fakePage + ') >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    });
    const upStr = upload('StreamInString', streamInString);
    eq(upStr.pdf.pages, 1);
    eq(pagesMeta(upStr).items[0].width, 612);
    /* 对象流头部 objNum=0 非法：拒绝，不能靠伪对象流夹带伪 Page */
    const zBadObjStm = zlib.deflateSync(Buffer.from('0 0 ' + fakePage, 'latin1'));
    const badObjStm = makePdfObjects(Object.assign({}, base, {
      4: '<< /Type /ObjStm /N 1 /First 4 /Filter /FlateDecode /Length ' + zBadObjStm.length +
        ' >>\nstream\n' + zBadObjStm.toString('latin1') + '\nendstream',
    }));
    await rejects(() => upload('BadObjStm', badObjStm), 422);
    /* /N 0 的对象流不能夹带未声明对象（伪 Page） */
    const zEmptyObjStm = zlib.deflateSync(Buffer.from(fakePage, 'latin1'));
    const emptyObjStm = makePdfObjects(Object.assign({}, base, {
      4: '<< /Type /ObjStm /N 0 /First 0 /Filter /FlateDecode /Length ' + zEmptyObjStm.length +
        ' >>\nstream\n' + zEmptyObjStm.toString('latin1') + '\nendstream',
    }));
    await rejects(() => upload('EmptyObjStmFake', emptyObjStm), 422);
    /* /Parent 对象号必须 > 0 */
    const parentZero = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 0 0 R /MediaBox [0 0 612 792] >>',
    });
    await rejects(() => upload('ParentZero', parentZero), 422);
    /* Page 对象不能包含 /Kids（那是 /Pages 的字段） */
    const pageWithKids = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Kids [] /MediaBox [0 0 612 792] >>',
    });
    await rejects(() => upload('PageWithKids', pageWithKids), 422);
    /* MediaBox 只能来自 Page 自身或 /Pages 祖先；无关字典里的 MediaBox 不能兜底 */
    const fakeFallbackBox = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R /MediaBox [0 0 100 100] >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R >>',
    });
    await rejects(() => upload('FakeFallbackBox', fakeFallbackBox), 422);
    /* /Pages 祖先提供 MediaBox 的合法继承仍可通过 */
    const inheritedBox = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 400] >>',
      3: '<< /Type /Page /Parent 2 0 R >>',
    });
    const upInherit = upload('InheritedBox', inheritedBox);
    eq(upInherit.pdf.pages, 1);
    eq(pagesMeta(upInherit).items[0].width, 300);
    /* 无 /Length 流里先出现 endstream/endobj 后残留的裸伪 Page 或伪 obj：不算页面对象 */
    const bareResidual = makePdfObjects(Object.assign({}, base, {
      4: 'stream\nx endstream\nendobj\n' + fakePage + '\nendstream',
    }));
    eq(upload('BareResidualFake', bareResidual).pdf.pages, 1);
    const objResidual = makePdfObjects(Object.assign({}, base, {
      4: 'stream\nx endstream\nendobj\n5 0 obj\n' + fakePage + '\nendobj\nendstream',
    }));
    eq(upload('ObjResidualFake', objResidual).pdf.pages, 1);
    /* 未挂到 /Pages/Kids 的孤立 Page 对象不计入页数 */
    const unreferencedPage = makePdfObjects(Object.assign({}, base, { 4: fakePage }));
    eq(upload('UnreferencedFakePage', unreferencedPage).pdf.pages, 1);
  });

  await ta('文献库：PDF 页面树必须从 Catalog→/Pages 可达，MediaBox 只沿父链继承', async () => {
    const root = T.tmp('plib-pdf-tree');
    store.configure({ root });
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    /* 1 页真 PDF 追加孤立的 /Pages+/Page 树：不得抬高页数/改写尺寸 */
    const isolatedTree = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      4: '<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
      5: '<< /Type /Page /Parent 4 0 R /MediaBox [0 0 100 100] >>',
    });
    const upIso = upload('IsolatedPagesTree', isolatedTree);
    eq(upIso.pdf.pages, 1);
    eq(pagesMeta(upIso).items.length, 1);
    eq(pagesMeta(upIso).items[0].width, 612);
    eq(pagesMeta(upIso).items[0].height, 792);
    /* /Catalog 指向不存在的 /Pages 根：即使有孤立 Pages/Page 也必须拒绝 */
    const missingRootPages = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      4: '<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
      5: '<< /Type /Page /Parent 4 0 R /MediaBox [0 0 100 100] >>',
    });
    await rejects(() => upload('MissingRootPages', missingRootPages), 422);
    /* 没有 Catalog 的孤立 Pages 树同样拒绝 */
    const noCatalog = makePdfObjects({
      4: '<< /Type /Pages /Kids [5 0 R] /Count 1 >>',
      5: '<< /Type /Page /Parent 4 0 R /MediaBox [0 0 100 100] >>',
    });
    await rejects(() => upload('NoCatalogPages', noCatalog), 422);
    /* 真实 Page 与父 Pages 都没有 MediaBox：不能拿孤立 /Pages 的 MediaBox 当全局回退 */
    const isolatedBox = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R >>',
      4: '<< /Type /Pages /Kids [5 0 R] /Count 1 /MediaBox [0 0 100 200] >>',
      5: '<< /Type /Page /Parent 4 0 R >>',
    });
    await rejects(() => upload('IsolatedMediaBox', isolatedBox), 422);
    /* /Pages Kids 指向不存在的对象：拒绝 */
    const brokenKids = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    });
    await rejects(() => upload('BrokenKids', brokenKids), 422);
    /* 多层 /Pages 父链上的 MediaBox 仍可正常继承 */
    const nestedInherit = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Pages /Kids [4 0 R] /Count 1 /MediaBox [0 0 300 400] >>',
      4: '<< /Type /Page /Parent 3 0 R >>',
    });
    const upNested = upload('NestedInherit', nestedInherit);
    eq(upNested.pdf.pages, 1);
    eq(pagesMeta(upNested).items[0].width, 300);
    eq(pagesMeta(upNested).items[0].height, 400);
  });

  await ta('文献库：PDF 真实形态回归——二进制流后字典/XRef Predictor+Root/深层 Pages/重复对象 xref 过滤', async () => {
    const root = T.tmp('plib-pdf-realish');
    store.configure({ root });
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    /* 1) 二进制流内容包含括号/>>/伪 Page/未闭合字符串，后面还有流字典：扫描必须跳过流数据 */
    const junk = '('.repeat(20) + ' << /Type /Page /Parent 2 0 R /MediaBox [0 0 1 1] >> >> ' +
      'stream\n endstream (' + '\u0001\u0002\u00ff'.repeat(30);
    const binaryStreams = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
      4: '<< /Length ' + junk.length + ' >>\nstream\n' + junk + '\nendstream',
      5: '<< /Length 3 >>\nstream\nabc\nendstream',
    });
    const upBinary = upload('BinaryStreams', binaryStreams);
    eq(upBinary.pdf.pages, 1);
    eq(pagesMeta(upBinary).items[0].width, 612);
    /* 2) 在合法 1 页 PDF 后追加未登记 xref 的重复 Catalog 与伪造 Pages/Page：xref 指向的真实对象优先 */
    let dupPdf = '%PDF-1.4\n';
    const offs = {};
    const baseObjs = {
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    };
    for (const id of ['1', '2', '3']) {
      offs[id] = Buffer.byteLength(dupPdf, 'latin1');
      dupPdf += id + ' 0 obj\n' + baseObjs[id] + '\nendobj\n';
    }
    dupPdf += '4 0 obj\n<< /Type /Pages /Kids [5 0 R 6 0 R] /Count 2 >>\nendobj\n' +
      '5 0 obj\n<< /Type /Page /Parent 4 0 R /MediaBox [0 0 100 100] >>\nendobj\n' +
      '6 0 obj\n<< /Type /Page /Parent 4 0 R /MediaBox [0 0 100 100] >>\nendobj\n' +
      '1 0 obj\n<< /Type /Catalog /Pages 4 0 R >>\nendobj\n';
    const dupXref = Buffer.byteLength(dupPdf, 'latin1');
    dupPdf += 'xref\n0 4\n0000000000 65535 f \n';
    for (const id of ['1', '2', '3'])
      dupPdf += String(offs[id]).padStart(10, '0') + ' 00000 n \n';
    dupPdf += 'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + dupXref + '\n%%EOF\n';
    const upDup = upload('AppendedDuplicateObjects', Buffer.from(dupPdf, 'latin1'));
    eq(upDup.pdf.pages, 1);
    eq(pagesMeta(upDup).items[0].width, 612);
    eq(pagesMeta(upDup).items[0].height, 792);
    /* 3) 深层 /Pages 链（5000 层）：迭代遍历不能栈溢出进入 safe */
    const depth = 5000;
    const deepObjs = { 1: '<< /Type /Catalog /Pages 2 0 R >>' };
    for (let k = 0; k < depth; k++) {
      const id = 2 + k;
      const kid = id + 1;
      deepObjs[id] = '<< /Type /Pages /Kids [' + kid + ' 0 R] /Count 1' +
        (k === 0 ? ' /MediaBox [0 0 612 792]' : '') + ' >>';
    }
    deepObjs[2 + depth] = '<< /Type /Page /Parent ' + (1 + depth) + ' 0 R >>';
    const upDeep = upload('DeepPages', makePdfObjects(deepObjs));
    eq(upDeep.pdf.pages, 1);
    eq(pagesMeta(upDeep).items[0].width, 612);
    eq(store.getSafeState().safe, false);
    /* 4) xref-stream PDF（/Root 在 XRef 流字典、PNG Predictor 12、另有一个未引用 Catalog）：应正常解析 */
    function makeXrefStreamPdf(extraCatalog) {
      let out = '%PDF-1.5\n';
      const off = {};
      const addObj = function (id, body) {
        off[id] = Buffer.byteLength(out, 'latin1');
        out += id + ' 0 obj\n' + body + '\nendobj\n';
      };
      addObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
      addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>');
      addObj(3, '<< /Type /Page /Parent 2 0 R >>');
      if (extraCatalog) addObj(4, '<< /Type /Catalog /Pages 2 0 R >>');
      const xid = extraCatalog ? 5 : 4;
      const xoff = Buffer.byteLength(out, 'latin1');
      const entries = [];
      for (let id = 0; id <= xid; id++) {
        if (id >= 1 && id <= 3) {
          const o = off[id];
          entries.push([1, (o >> 16) & 255, (o >> 8) & 255, o & 255, 0]);
        } else if (id === xid) {
          entries.push([1, 0, 0, 0, 0]);
        } else {
          entries.push([0, 0, 0, 0, 0]);
        }
      }
      let prev = [0, 0, 0, 0, 0];
      const rows = [];
      for (const cur of entries) {
        const row = [2];   /* PNG Up predictor */
        for (let j = 0; j < 5; j++) row.push((cur[j] - prev[j] + 256) & 255);
        rows.push(row);
        prev = cur;
      }
      const comp = zlib.deflateSync(Buffer.from(rows.flat(), 'latin1'));
      out += xid + ' 0 obj\n<< /Type /XRef /Root 1 0 R /Size ' + (xid + 1) +
        ' /W [1 3 1] /Filter /FlateDecode /DecodeParms << /Columns 5 /Predictor 12 >> /Length ' +
        comp.length + ' >>\nstream\n' + comp.toString('latin1') + '\nendstream\nendobj\n';
      out += 'startxref\n' + xoff + '\n%%EOF\n';
      return Buffer.from(out, 'latin1');
    }
    const upXref = upload('XrefStreamExtraCatalog', makeXrefStreamPdf(true));
    eq(upXref.pdf.pages, 1);
    eq(pagesMeta(upXref).items[0].width, 612);
    const upXrefNoExtra = upload('XrefStream', makeXrefStreamPdf(false));
    eq(upXrefNoExtra.pdf.pages, 1);
    eq(store.getSafeState().safe, false);
  });

  await ta('文献库：PDF xref 精细校验——ObjStm 归属/增量更新/free 与未登记对象/混合 xref 新 Root', async () => {
    const root = T.tmp('plib-pdf-xref-strict');
    store.configure({ root });
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    function makeBuilder(header) {
      const parts = [header];
      let len = Buffer.byteLength(header, 'latin1');
      const offsets = {};
      return {
        get len() { return len; },
        offsets: offsets,
        addObj(id, body) {
          offsets[id] = len;
          const chunk = id + ' 0 obj\n' + body + '\nendobj\n';
          parts.push(chunk);
          len += Buffer.byteLength(chunk, 'latin1');
        },
        addText(txt) {
          parts.push(txt);
          len += Buffer.byteLength(txt, 'latin1');
        },
        finish() { return Buffer.from(parts.join(''), 'latin1'); },
      };
    }
    function objStmObj(items) {
      let pos = 0;
      const pairs = [];
      for (const it of items) {
        pairs.push(it.id + ' ' + pos);
        pos += Buffer.byteLength(it.body, 'latin1') + 1;
      }
      const header = pairs.join(' ') + ' ';
      const first = Buffer.byteLength(header, 'latin1');
      const content = Buffer.from(header + items.map(function (it) { return it.body; }).join(' '), 'latin1');
      const comp = zlib.deflateSync(content);
      return '<< /Type /ObjStm /N ' + items.length + ' /First ' + first +
        ' /Filter /FlateDecode /Length ' + comp.length + ' >>\nstream\n' +
        comp.toString('latin1') + '\nendstream';
    }
    function xrefStreamObj(rootId, entries, maxId) {
      const data = [];
      for (let id = 0; id <= maxId; id++) {
        const e = entries.get(String(id));
        if (e && e.type === 1) {
          data.push(1, (e.offset >> 16) & 255, (e.offset >> 8) & 255, e.offset & 255, 0);
        } else if (e && e.type === 2) {
          const sid = Number(e.objStmId);
          data.push(2, (sid >> 16) & 255, (sid >> 8) & 255, sid & 255, e.index & 255);
        } else {
          data.push(0, 0, 0, 0, 0);
        }
      }
      const buf = Buffer.from(data);
      return '<< /Type /XRef /Root ' + rootId + ' 0 R /Size ' + (maxId + 1) +
        ' /W [1 3 1] /Length ' + buf.length + ' >>\nstream\n' +
        buf.toString('latin1') + '\nendstream';
    }
    /* 1) 伪造 ObjStm10 与真实 ObjStm20 同名 obj1：xref 指明 obj1 属于 ObjStm20 → 只能按真实页树解析 */
    {
      const b = makeBuilder('%PDF-1.5\n');
      b.addObj(10, objStmObj([
        { id: 1, body: '<< /Type /Catalog /Pages 4 0 R >>' },
        { id: 4, body: '<< /Type /Pages /Kids [5 0 R 6 0 R] /Count 2 >>' },
        { id: 5, body: '<< /Type /Page /Parent 4 0 R /MediaBox [0 0 100 100] >>' },
        { id: 6, body: '<< /Type /Page /Parent 4 0 R /MediaBox [0 0 100 100] >>' },
      ]));
      b.addObj(20, objStmObj([
        { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
        { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>' },
      ]));
      const xoff = b.len;
      const entries = new Map();
      entries.set('1', { type: 2, objStmId: '20', index: 0 });
      entries.set('2', { type: 2, objStmId: '20', index: 1 });
      entries.set('3', { type: 2, objStmId: '20', index: 2 });
      entries.set('4', { type: 0 });
      entries.set('5', { type: 0 });
      entries.set('6', { type: 0 });
      entries.set('10', { type: 1, offset: b.offsets[10] });
      entries.set('20', { type: 1, offset: b.offsets[20] });
      entries.set('30', { type: 1, offset: xoff });
      b.addObj(30, xrefStreamObj(1, entries, 30));
      b.addText('startxref\n' + xoff + '\n%%EOF\n');
      const up = upload('FakeObjStmIdentity', b.finish());
      eq(up.pdf.pages, 1);
      eq(pagesMeta(up).items[0].width, 612);
      eq(pagesMeta(up).items[0].height, 792);
    }
    /* 2) free / 未登记对象被 Catalog 引用：都不得接受为页面 */
    {
      let pdf = '%PDF-1.4\n';
      const off = {};
      const bodies = {
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 100 100] >>',
        3: '<< /Type /Page /Parent 2 0 R >>',
      };
      for (const id of ['1', '2', '3']) {
        off[id] = Buffer.byteLength(pdf, 'latin1');
        pdf += id + ' 0 obj\n' + bodies[id] + '\nendobj\n';
      }
      const xoff = Buffer.byteLength(pdf, 'latin1');
      const freePdf = pdf + 'xref\n0 1\n0000000000 65535 f \n1 1\n' +
        String(off['1']).padStart(10, '0') + ' 00000 n \n2 2\n' +
        '0000000000 00000 f \n0000000000 00000 f \n' +
        'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + xoff + '\n%%EOF\n';
      await rejects(() => upload('FreeReferencedPages', Buffer.from(freePdf, 'latin1')), 422);
      const unregisteredPdf = pdf + 'xref\n0 1\n0000000000 65535 f \n1 1\n' +
        String(off['1']).padStart(10, '0') + ' 00000 n \n' +
        'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + xoff + '\n%%EOF\n';
      await rejects(() => upload('UnregisteredReferencedPages', Buffer.from(unregisteredPdf, 'latin1')), 422);
    }
    /* 3) 增量更新：新 XRef 流把 Pages 2 指向新 ObjStm10；旧 ObjStm5 同名旧副本不得覆盖 */
    {
      const b = makeBuilder('%PDF-1.5\n');
      b.addObj(5, objStmObj([
        { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>' },
        { id: 3, body: '<< /Type /Page /Parent 2 0 R >>' },
      ]));
      const x6 = b.len;
      const baseEntries = new Map();
      baseEntries.set('1', { type: 2, objStmId: '5', index: 0 });
      baseEntries.set('2', { type: 2, objStmId: '5', index: 1 });
      baseEntries.set('3', { type: 2, objStmId: '5', index: 2 });
      baseEntries.set('5', { type: 1, offset: b.offsets[5] });
      baseEntries.set('6', { type: 1, offset: x6 });
      b.addObj(6, xrefStreamObj(1, baseEntries, 6));
      b.addText('startxref\n' + x6 + '\n%%EOF\n');
      b.addObj(10, objStmObj([
        { id: 2, body: '<< /Type /Pages /Kids [3 0 R 11 0 R] /Count 2 /MediaBox [0 0 200 300] >>' },
        { id: 11, body: '<< /Type /Page /Parent 2 0 R >>' },
      ]));
      const x12 = b.len;
      const newEntries = new Map(baseEntries);
      newEntries.set('2', { type: 2, objStmId: '10', index: 0 });
      newEntries.set('10', { type: 1, offset: b.offsets[10] });
      newEntries.set('11', { type: 2, objStmId: '10', index: 1 });
      newEntries.set('12', { type: 1, offset: x12 });
      b.addObj(12, xrefStreamObj(1, newEntries, 12));
      b.addText('startxref\n' + x12 + '\n%%EOF\n');
      const up = upload('IncrementalObjStm', b.finish());
      eq(up.pdf.pages, 2);
      eq(pagesMeta(up).items.map(function (x) { return [x.width, x.height]; }), [[200, 300], [200, 300]]);
    }
    /* 4) 混合增量：旧 XRef 流 /Root 1 被后面的经典 xref+trailer /Root 10 覆盖 */
    {
      const b = makeBuilder('%PDF-1.5\n');
      b.addObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
      b.addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>');
      b.addObj(3, '<< /Type /Page /Parent 2 0 R >>');
      const x4 = b.len;
      const baseEntries = new Map();
      baseEntries.set('1', { type: 1, offset: b.offsets[1] });
      baseEntries.set('2', { type: 1, offset: b.offsets[2] });
      baseEntries.set('3', { type: 1, offset: b.offsets[3] });
      baseEntries.set('4', { type: 1, offset: x4 });
      b.addObj(4, xrefStreamObj(1, baseEntries, 4));
      b.addText('startxref\n' + x4 + '\n%%EOF\n');
      b.addObj(10, '<< /Type /Catalog /Pages 11 0 R >>');
      b.addObj(11, '<< /Type /Pages /Kids [12 0 R 13 0 R] /Count 2 /MediaBox [0 0 200 300] >>');
      b.addObj(12, '<< /Type /Page /Parent 11 0 R >>');
      b.addObj(13, '<< /Type /Page /Parent 11 0 R >>');
      const xoff = b.len;
      let table = 'xref\n0 1\n0000000000 65535 f \n10 4\n';
      for (const id of ['10', '11', '12', '13'])
        table += String(b.offsets[id]).padStart(10, '0') + ' 00000 n \n';
      table += 'trailer\n<< /Size 14 /Root 10 0 R /Prev ' + x4 + ' >>\nstartxref\n' + xoff + '\n%%EOF\n';
      b.addText(table);
      const up = upload('MixedXrefNewRoot', b.finish());
      eq(up.pdf.pages, 2);
      eq(pagesMeta(up).items.map(function (x) { return [x.width, x.height]; }), [[200, 300], [200, 300]]);
    }
    /* 5) classic xref + ObjStm 内未登记压缩对象（Catalog/Pages/Page 都不在 xref）：必须拒绝 */
    {
      const stm = objStmObj([
        { id: 9, body: '<< /Type /Catalog /Pages 11 0 R >>' },
        { id: 11, body: '<< /Type /Pages /Kids [12 0 R] /Count 1 /MediaBox [0 0 100 100] >>' },
        { id: 12, body: '<< /Type /Page /Parent 11 0 R >>' },
      ]);
      let pdf = '%PDF-1.5\n';
      pdf += '10 0 obj\n' + stm + '\nendobj\n';
      const off10 = Buffer.byteLength('%PDF-1.5\n', 'latin1');
      const xoff = Buffer.byteLength(pdf, 'latin1');
      pdf += 'xref\n0 1\n0000000000 65535 f \n10 1\n' +
        String(off10).padStart(10, '0') + ' 00000 n \n' +
        'trailer\n<< /Size 13 /Root 9 0 R >>\nstartxref\n' + xoff + '\n%%EOF\n';
      await rejects(() => upload('ClassicUnregisteredObjStm', Buffer.from(pdf, 'latin1')), 422);
    }
    /* 6) Hybrid-reference PDF（规范 7.5.8.4 结构）：主经典节可见页树；更新节 xref 0 0 + /Prev
          + /XRefStm 指向 XRef 流；兼容非规范对象引用写法 /XRefStm 6 0 R。 */
    {
      const up = upload('HybridXRefStmRefCompat', makeHybridReferencePdf({ xrefStm: 'ref', flate: true }));
      eq(up.pdf.pages, 1);
      eq(pagesMeta(up).items[0].width, 612);
      eq(pagesMeta(up).items[0].height, 792);
    }
    /* 6b) 反例：同一节经典表显式 free 的 Catalog/Pages/Page 不得被同节 XRefStm 覆盖
          （PDF 32000-2 §7.5.8.4：先查本节经典表条目；qpdf/PyMuPDF/pdf.js 均视为无效根） */
    {
      const b = makeBuilder('%PDF-1.5\n');
      b.addObj(5, objStmObj([
        { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>' },
        { id: 3, body: '<< /Type /Page /Parent 2 0 R >>' },
      ]));
      const x6 = b.len;
      const entries = new Map();
      entries.set('1', { type: 2, objStmId: '5', index: 0 });
      entries.set('2', { type: 2, objStmId: '5', index: 1 });
      entries.set('3', { type: 2, objStmId: '5', index: 2 });
      entries.set('5', { type: 1, offset: b.offsets[5] });
      entries.set('6', { type: 1, offset: x6 });
      b.addObj(6, xrefStreamObj(1, entries, 6));
      const xoff = b.len;
      let table = 'xref\n0 4\n' +
        '0000000000 65535 f \n0000000000 00000 f \n' +
        '0000000000 00000 f \n0000000000 00000 f \n' +
        '5 2\n' +
        String(b.offsets[5]).padStart(10, '0') + ' 00000 n \n' +
        String(b.offsets[6]).padStart(10, '0') + ' 00000 n \n' +
        'trailer\n<< /Size 7 /Root 1 0 R /XRefStm 6 0 R >>\nstartxref\n' + xoff + '\n%%EOF\n';
      b.addText(table);
      await rejects(() => upload('HybridClassicFreeBlocksXRefStm', b.finish()), 422);
    }
  });

  await ta('文献库：PDF xref 链——从 startxref 严格跟随 /Prev 与 /XRefStm，链外尾随 xref 段不生效', async () => {
    const root = T.tmp('plib-pdf-xref-chain');
    store.configure({ root });
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    /* 1) 经典 xref：startxref 指向真实 Catalog1→Pages2→Page3（612x792）；
          文件尾部（%%EOF 之后）追加未入链的伪造 Catalog/Pages/Page（123x456）+ xref/trailer。 */
    let classic = '%PDF-1.4\n';
    const off = {};
    const objs = {
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>',
    };
    for (const id of ['1', '2', '3']) {
      off[id] = Buffer.byteLength(classic, 'latin1');
      classic += id + ' 0 obj\n' + objs[id] + '\nendobj\n';
    }
    const realXref = Buffer.byteLength(classic, 'latin1');
    classic += 'xref\n0 4\n0000000000 65535 f \n' +
      ['1', '2', '3'].map(id => String(off[id]).padStart(10, '0') + ' 00000 n \n').join('') +
      'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n' + realXref + '\n%%EOF\n';
    let tail = '';
    const fakeOff = {};
    const fakes = {
      4: '<< /Type /Catalog /Pages 5 0 R >>',
      5: '<< /Type /Pages /Kids [6 0 R] /Count 1 >>',
      6: '<< /Type /Page /Parent 5 0 R /MediaBox [0 0 123 456] >>',
    };
    for (const id of ['4', '5', '6']) {
      fakeOff[id] = Buffer.byteLength(classic + tail, 'latin1');
      tail += id + ' 0 obj\n' + fakes[id] + '\nendobj\n';
    }
    tail += 'xref\n0 7\n0000000000 65535 f \n' +
      '0000000000 65535 f \n0000000000 65535 f \n0000000000 65535 f \n' +
      ['4', '5', '6'].map(id => String(fakeOff[id]).padStart(10, '0') + ' 00000 n \n').join('') +
      'trailer\n<< /Size 7 /Root 4 0 R >>\n';
    const upClassic = upload('TrailingClassicXrefIgnored', Buffer.from(classic + tail, 'latin1'));
    eq(upClassic.pdf.pages, 1);
    eq(pagesMeta(upClassic).items[0].width, 612);
    eq(pagesMeta(upClassic).items[0].height, 792);

    /* 2) XRef 流：startxref 指向真实 XRef 流；末尾追加未入链的伪造对象 + XRef 流（/Root 5） */
    const base = makePdfWithXrefStreamObjects([
      { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { id: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>' },
    ], [], 1);
    let extra = base.toString('latin1');
    const eOff = {};
    const eObjs = {
      5: '<< /Type /Catalog /Pages 6 0 R >>',
      6: '<< /Type /Pages /Kids [7 0 R] /Count 1 >>',
      7: '<< /Type /Page /Parent 6 0 R /MediaBox [0 0 123 456] >>',
    };
    for (const id of ['5', '6', '7']) {
      eOff[id] = Buffer.byteLength(extra, 'latin1');
      extra += id + ' 0 obj\n' + eObjs[id] + '\nendobj\n';
    }
    const eXoff = Buffer.byteLength(extra, 'latin1');
    const rows = [];
    for (let id = 0; id <= 8; id++) {
      if (id === 5 || id === 6 || id === 7) {
        const o = eOff[String(id)];
        rows.push(1, (o >> 16) & 255, (o >> 8) & 255, o & 255, 0);
      } else if (id === 8) {
        rows.push(1, (eXoff >> 16) & 255, (eXoff >> 8) & 255, eXoff & 255, 0);
      } else rows.push(0, 0, 0, 0, 0);
    }
    const rawX = Buffer.from(rows);
    extra += '8 0 obj\n<< /Type /XRef /Root 5 0 R /Size 9 /W [1 3 1] /Length ' +
      rawX.length + ' >>\nstream\n' + rawX.toString('latin1') + '\nendstream\nendobj\n';
    const upStreamTail = upload('TrailingXrefStreamIgnored', Buffer.from(extra, 'latin1'));
    eq(upStreamTail.pdf.pages, 1);
    eq(pagesMeta(upStreamTail).items[0].width, 612);
    eq(pagesMeta(upStreamTail).items[0].height, 792);

    /* 3) XRef 流 /Prev 链 + /Index：新 XRef 流只列变更条目（Pages 2 / Page 6 / 自身 7 0 obj），
          旧 Catalog 1 与旧 Page 3 必须沿 /Prev 从上一条 XRef 流取回。 */
    {
      const baseStr = makePdfWithXrefStreamObjects([
        { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
        { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>' },
        { id: 3, body: '<< /Type /Page /Parent 2 0 R >>' },
      ], [], 1).toString('latin1');
      const x4 = Number(/startxref\s+(\d+)/.exec(baseStr)[1]);
      let inc = baseStr;
      const iOff = {};
      const iObjs = {
        2: '<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 /MediaBox [0 0 612 792] >>',
        6: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 300] >>',
      };
      for (const id of ['2', '6']) {
        iOff[id] = Buffer.byteLength(inc, 'latin1');
        inc += id + ' 0 obj\n' + iObjs[id] + '\nendobj\n';
      }
      const x7 = Buffer.byteLength(inc, 'latin1');
      const rows = [];
      const put = function (id, off) {
        rows.push(1, (off >> 16) & 255, (off >> 8) & 255, off & 255, 0);
      };
      put(2, iOff['2']);
      put(6, iOff['6']);
      put(7, x7);
      const data = Buffer.from(rows);
      inc += '7 0 obj\n<< /Type /XRef /Root 1 0 R /Prev ' + x4 +
        ' /Size 8 /Index [2 1 6 2] /W [1 3 1] /Length ' + data.length +
        ' >>\nstream\n' + data.toString('latin1') + '\nendstream\nendobj\n' +
        'startxref\n' + x7 + '\n%%EOF\n';
      const up = upload('XrefStreamPrevChain', Buffer.from(inc, 'latin1'));
      eq(up.pdf.pages, 2);
      eq(pagesMeta(up).items.map(function (x) { return [x.width, x.height]; }),
        [[612, 792], [200, 300]]);
    }

    /* 4) /Prev 自环：拒绝（422），不能无限回溯 */
    let cycle = '%PDF-1.4\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n';
    const cycXoff = Buffer.byteLength(cycle, 'latin1');
    cycle += 'xref\n0 2\n0000000000 65535 f \n0000000009 00000 n \n' +
      'trailer\n<< /Size 2 /Root 1 0 R /Prev ' + cycXoff + ' >>\nstartxref\n' + cycXoff + '\n%%EOF\n';
    await rejects(() => upload('XrefPrevCycle', Buffer.from(cycle, 'latin1')), 422);
  });

  await ta('文献库：PDF XRef 流 type0/type1/type2 与 ObjStm 规范解析；Hybrid /XRefStm 字节偏移规范写法', async () => {
    const root = T.tmp('plib-pdf-xref-canonical');
    store.configure({ root });
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    function makeBuilder(header) {
      const parts = [header];
      let len = Buffer.byteLength(header, 'latin1');
      const offsets = {};
      return {
        get len() { return len; },
        offsets: offsets,
        addObj(id, body) {
          offsets[id] = len;
          const chunk = id + ' 0 obj\n' + body + '\nendobj\n';
          parts.push(chunk);
          len += Buffer.byteLength(chunk, 'latin1');
        },
        addText(txt) {
          parts.push(txt);
          len += Buffer.byteLength(txt, 'latin1');
        },
        finish() { return Buffer.from(parts.join(''), 'latin1'); },
      };
    }
    function objStmObj(items) {
      let pos = 0;
      const pairs = [];
      for (const it of items) {
        pairs.push(it.id + ' ' + pos);
        pos += Buffer.byteLength(it.body, 'latin1') + 1;
      }
      const header = pairs.join(' ') + ' ';
      const first = Buffer.byteLength(header, 'latin1');
      const content = Buffer.from(header + items.map(function (it) { return it.body; }).join(' '), 'latin1');
      const comp = zlib.deflateSync(content);
      return '<< /Type /ObjStm /N ' + items.length + ' /First ' + first +
        ' /Filter /FlateDecode /Length ' + comp.length + ' >>\nstream\n' +
        comp.toString('latin1') + '\nendstream';
    }
    function xrefStreamObj(rootId, entries, maxId) {
      const data = [];
      for (let id = 0; id <= maxId; id++) {
        const e = entries.get(String(id));
        if (e && e.type === 1) {
          data.push(1, (e.offset >> 16) & 255, (e.offset >> 8) & 255, e.offset & 255, 0);
        } else if (e && e.type === 2) {
          const sid = Number(e.objStmId);
          data.push(2, (sid >> 16) & 255, (sid >> 8) & 255, sid & 255, e.index & 255);
        } else {
          data.push(0, 0, 0, 0, 0);
        }
      }
      const buf = Buffer.from(data);
      return '<< /Type /XRef /Root ' + rootId + ' 0 R /Size ' + (maxId + 1) +
        ' /W [1 3 1] /Length ' + buf.length + ' >>\nstream\n' +
        buf.toString('latin1') + '\nendstream';
    }
    /* 1) Hybrid-reference PDF（PDF 32000-2 §7.5.8.4 规范结构）：
          主经典节含可见页树；更新节 xref 0 0 + /Prev + /XRefStm <字节偏移>
          指向 XRef 流，登记 ObjStm 内的隐藏对象及自身。 */
    {
      const variants = [
        ['HybridSpecPlain', {}],
        ['HybridSpecFlate', { flate: true }],
        ['HybridSpecFlatePredictor', { flate: true, predictor: true }],
        ['HybridSpecAsciiHex', { filter: 'asciihex' }],
        ['HybridSpecUncompressedObjStm', { uncompressedObjStm: true }],
        ['HybridSpecFilterArrayObjStm', { filterArray: true }],
        ['HybridSpecUpdateEntries', { withUpdateEntries: true, flate: true }],
      ];
      for (const [name, opts] of variants) {
        const up = upload(name, makeHybridReferencePdf(Object.assign({ xrefStm: 'offset' }, opts)));
        eq(up.pdf.pages, 1);
        eq(pagesMeta(up).items[0].width, 612);
        eq(pagesMeta(up).items[0].height, 792);
      }
      /* 同一节经典表条目优先于 XRefStm 条目（§7.5.8.4）：
         经典表 obj1→612x792 页树；XRefStm 也把 obj1 指向 ObjStm 内 100x200 页树 → 必须取经典表。 */
      const b = makeBuilder('%PDF-1.5\n');
      b.addObj(1, '<< /Type /Catalog /Pages 2 0 R >>');
      b.addObj(2, '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 612 792] >>');
      b.addObj(3, '<< /Type /Page /Parent 2 0 R >>');
      b.addObj(5, objStmObj([
        { id: 1, body: '<< /Type /Catalog /Pages 6 0 R >>' },
        { id: 6, body: '<< /Type /Pages /Kids [7 0 R] /Count 1 /MediaBox [0 0 100 200] >>' },
        { id: 7, body: '<< /Type /Page /Parent 6 0 R >>' },
      ]));
      const x8 = b.len;
      const entries = new Map();
      entries.set('1', { type: 2, objStmId: '5', index: 0 });
      entries.set('5', { type: 1, offset: b.offsets[5] });
      entries.set('6', { type: 2, objStmId: '5', index: 1 });
      entries.set('7', { type: 2, objStmId: '5', index: 2 });
      entries.set('8', { type: 1, offset: x8 });
      b.addObj(8, xrefStreamObj(1, entries, 8));
      const xoff = b.len;
      let table = 'xref\n0 4\n0000000000 65535 f \n' +
        String(b.offsets[1]).padStart(10, '0') + ' 00000 n \n' +
        String(b.offsets[2]).padStart(10, '0') + ' 00000 n \n' +
        String(b.offsets[3]).padStart(10, '0') + ' 00000 n \n' +
        '5 1\n' + String(b.offsets[5]).padStart(10, '0') + ' 00000 n \n' +
        '8 1\n' + String(b.offsets[8]).padStart(10, '0') + ' 00000 n \n' +
        'trailer\n<< /Size 9 /Root 1 0 R /XRefStm ' + b.offsets[8] +
        ' >>\nstartxref\n' + xoff + '\n%%EOF\n';
      b.addText(table);
      const upConflict = upload('HybridClassicPriorityOverXRefStm', b.finish());
      eq(upConflict.pdf.pages, 1);
      eq(pagesMeta(upConflict).items[0].width, 612);
      eq(pagesMeta(upConflict).items[0].height, 792);
    }
    /* 2) XRef 流显式含 type0 free / type1 未压缩 / type2 ObjStm 压缩条目 */
    {
      const b = makeBuilder('%PDF-1.5\n');
      b.addObj(1, '<< /Type /Catalog /Pages 3 0 R >>');
      b.addObj(2, objStmObj([
        { id: 3, body: '<< /Type /Pages /Kids [4 0 R] /Count 1 >>' },
        { id: 4, body: '<< /Type /Page /Parent 3 0 R /MediaBox [0 0 300 400] >>' },
      ]));
      /* 对象 9 实际存在于文件但 xref 标为 type0 free：不得进入对象表 */
      b.addObj(9, '<< /Type /Catalog /Pages 10 0 R >>');
      const x10 = b.len;
      const entries = new Map();
      entries.set('1', { type: 1, offset: b.offsets[1] });
      entries.set('2', { type: 1, offset: b.offsets[2] });
      entries.set('3', { type: 2, objStmId: '2', index: 0 });
      entries.set('4', { type: 2, objStmId: '2', index: 1 });
      entries.set('9', { type: 0 });
      entries.set('10', { type: 1, offset: x10 });
      b.addObj(10, xrefStreamObj(1, entries, 10));
      b.addText('startxref\n' + x10 + '\n%%EOF\n');
      const up = upload('XrefStreamType012', b.finish());
      eq(up.pdf.pages, 1);
      eq(pagesMeta(up).items[0].width, 300);
      eq(pagesMeta(up).items[0].height, 400);
    }
  });

  await ta('文献库：PDF 流过滤器——XRef 流 ASCIIHexDecode / ObjStm 无 Filter 与 /Filter 数组', async () => {
    const root = T.tmp('plib-pdf-filters');
    store.configure({ root });
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    function makeBuilder(header) {
      const parts = [header];
      let len = Buffer.byteLength(header, 'latin1');
      const offsets = {};
      return {
        get len() { return len; },
        offsets: offsets,
        addObj(id, body) {
          offsets[id] = len;
          const chunk = id + ' 0 obj\n' + body + '\nendobj\n';
          parts.push(chunk);
          len += Buffer.byteLength(chunk, 'latin1');
        },
        addText(txt) {
          parts.push(txt);
          len += Buffer.byteLength(txt, 'latin1');
        },
        finish() { return Buffer.from(parts.join(''), 'latin1'); },
      };
    }
    function objStmWithMode(items, mode) {
      let pos = 0;
      const pairs = [];
      for (const it of items) {
        pairs.push(it.id + ' ' + pos);
        pos += Buffer.byteLength(it.body, 'latin1') + 1;
      }
      const header = pairs.join(' ') + ' ';
      const first = Buffer.byteLength(header, 'latin1');
      const content = Buffer.from(header + items.map(function (it) { return it.body; }).join(' '), 'latin1');
      let data = content;
      let filter = '';
      if (mode === 'flate') {
        data = zlib.deflateSync(content);
        filter = ' /Filter /FlateDecode';
      } else if (mode === 'array') {
        data = zlib.deflateSync(content);
        filter = ' /Filter [/FlateDecode]';
      }
      return '<< /Type /ObjStm /N ' + items.length + ' /First ' + first + filter +
        ' /Length ' + data.length + ' >>\nstream\n' + data.toString('latin1') + '\nendstream';
    }
    function xrefStreamObj(rootId, entries, maxId, opts) {
      const data = [];
      for (let id = 0; id <= maxId; id++) {
        const e = entries.get(String(id));
        if (e && e.type === 1) {
          data.push(1, (e.offset >> 16) & 255, (e.offset >> 8) & 255, e.offset & 255, 0);
        } else if (e && e.type === 2) {
          const sid = Number(e.objStmId);
          data.push(2, (sid >> 16) & 255, (sid >> 8) & 255, sid & 255, e.index & 255);
        } else {
          data.push(0, 0, 0, 0, 0);
        }
      }
      let buf = Buffer.from(data);
      const dict = ['/Type /XRef', '/Root ' + rootId + ' 0 R', '/Size ' + (maxId + 1), '/W [1 3 1]'];
      if (opts && opts.asciihex) {
        buf = Buffer.from(buf.toString('hex').replace(/(..)/g, '$1 ') + '>', 'latin1');
        dict.push('/Filter /ASCIIHexDecode');
      }
      dict.push('/Length ' + buf.length);
      return '<< ' + dict.join(' ') + ' >>\nstream\n' + buf.toString('latin1') + '\nendstream';
    }
    function makeFilterPdf(objStmMode, xrefAsciiHex) {
      const b = makeBuilder('%PDF-1.5\n');
      b.addObj(1, '<< /Type /Catalog /Pages 3 0 R >>');
      b.addObj(2, objStmWithMode([
        { id: 3, body: '<< /Type /Pages /Kids [4 0 R] /Count 1 /MediaBox [0 0 300 400] >>' },
        { id: 4, body: '<< /Type /Page /Parent 3 0 R >>' },
      ], objStmMode));
      const x5 = b.len;
      const entries = new Map();
      entries.set('1', { type: 1, offset: b.offsets[1] });
      entries.set('2', { type: 1, offset: b.offsets[2] });
      entries.set('3', { type: 2, objStmId: '2', index: 0 });
      entries.set('4', { type: 2, objStmId: '2', index: 1 });
      entries.set('5', { type: 1, offset: x5 });
      b.addObj(5, xrefStreamObj(1, entries, 5, { asciihex: xrefAsciiHex }));
      b.addText('startxref\n' + x5 + '\n%%EOF\n');
      return b.finish();
    }
    const variants = [
      ['ObjStmUncompressed', 'none', false],
      ['XRefStreamAsciiHex', 'flate', true],
      ['ObjStmFilterArray', 'array', false],
    ];
    for (const [name, objStmMode, asciihex] of variants) {
      const up = upload(name, makeFilterPdf(objStmMode, asciihex));
      eq(up.pdf.pages, 1);
      eq(pagesMeta(up).items[0].width, 300);
      eq(pagesMeta(up).items[0].height, 400);
    }
  });

  await ta('文献库：页面 /Rotate 沿 /Pages 父链继承，Page 自身值优先（DP-03 items.rotation）', async () => {
    const root = T.tmp('plib-pdf-rotate');
    store.configure({ root });
    const p = store.createPaper({ title: 'Rotate inherit' });
    const buf = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 612 792] /Rotate 90 >>',
      3: '<< /Type /Page /Parent 2 0 R >>',
      4: '<< /Type /Page /Parent 2 0 R /Rotate 180 >>',
      5: '<< /Type /Pages /Kids [6 0 R] /Count 1 /Rotate 270 >>',
      6: '<< /Type /Page /Parent 5 0 R >>',
    });
    const up = store.uploadPdf(p.id, buf, 'rotate.pdf');
    eq(up.pdf.pages, 3);
    const meta = JSON.parse(fs.readFileSync(
      path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    eq(meta.items.map(function (x) { return x.rotation; }), [90, 180, 270]);
    eq(meta.items.map(function (x) { return [x.width, x.height]; }),
      [[612, 792], [612, 792], [612, 792]]);
  });

  await ta('文献库：间接 /MediaBox 与 /Rotate 解引用（Page/继承覆盖/引用链/元素引用/ObjStm/数字语法）', async () => {
    const root = T.tmp('plib-pdf-indirect');
    store.configure({ root });
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    /* a) Page 自身间接 /MediaBox 与 /Rotate；/Rotate 4 0 R + 4 0 obj 90 不得误取对象号 4 */
    const pageIndirect = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox 4 0 R /Rotate 5 0 R >>',
      4: '[0 0 300 400]',
      5: '90',
    });
    const upA = upload('IndirectPageAttrs', pageIndirect);
    eq(upA.pdf.pages, 1);
    eq(pagesMeta(upA).items, [{ page: 1, width: 300, height: 400, rotation: 90 }]);
    const rotate4Pdf = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 300 400] /Rotate 4 0 R >>',
      4: '90',
    });
    const upA2 = upload('RotateIndirectObject4', rotate4Pdf);
    eq(upA2.pdf.pages, 1);
    eq(pagesMeta(upA2).items, [{ page: 1, width: 300, height: 400, rotation: 90 }]);
    /* b) /Pages 父节点间接值继承；Page 自身直接值覆盖父级间接值 */
    const inherited = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 /MediaBox 5 0 R /Rotate 6 0 R >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << >> >>',
      4: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 123 456] /Rotate 180 >>',
      5: '[0 0 300 400]',
      6: '90',
    });
    const upB = upload('InheritedIndirectAttrs', inherited);
    eq(upB.pdf.pages, 2);
    eq(pagesMeta(upB).items, [
      { page: 1, width: 300, height: 400, rotation: 90 },
      { page: 2, width: 123, height: 456, rotation: 180 },
    ]);
    /* c) 引用链 5→6→7 与 8→9→10；负角度 -90→270、超 360 角度 450→90 */
    const chainAngles = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox 5 0 R /Rotate 8 0 R >>',
      4: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 300 400] /Rotate 11 0 R >>',
      5: '6 0 R',
      6: '7 0 R',
      7: '[-.5 -1.5 300.5 400]',
      8: '9 0 R',
      9: '10 0 R',
      10: '-90',
      11: '12 0 R',
      12: '450',
    });
    const upC = upload('ChainAndAngles', chainAngles);
    eq(upC.pdf.pages, 2);
    eq(pagesMeta(upC).items, [
      { page: 1, width: 301, height: 401.5, rotation: 270 },
      { page: 2, width: 300, height: 400, rotation: 90 },
    ]);
    /* d) MediaBox 数组元素为间接数字引用（含元素引用链 6→8） */
    const elemRefs = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [4 0 R 5 0 R 6 0 R 7 0 R] >>',
      4: '0',
      5: '0',
      6: '8 0 R',
      7: '400',
      8: '300',
    });
    const upD = upload('ElementNumberRefs', elemRefs);
    eq(upD.pdf.pages, 1);
    eq(pagesMeta(upD).items, [{ page: 1, width: 300, height: 400, rotation: 0 }]);
    /* 合法数字 token：-.5 / 12.，跳过 PDF 空白与 % 注释 */
    const numberForms = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox 4 0 R >>',
      4: '[-.5 % comment\n -1.5 12. 12.]',
    });
    const upNum = upload('NumberForms', numberForms);
    eq(pagesMeta(upNum).items, [{ page: 1, width: 12.5, height: 13.5, rotation: 0 }]);
    /* 直接字典中的字符串/十六进制串/嵌套字典内伪键必须跳过，不能干扰真实 /MediaBox、/Rotate */
    const stringsAndFakes = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Title (fake /MediaBox [1 1 2 2] /Rotate 180) ' +
        '/ID <2F4D65646961426f78> /Resources << /MediaBox [0 0 1 1] /Rotate 180 >> ' +
        '/MediaBox [0 0 300 400] /Rotate 90 >>',
    });
    const upStrings = upload('StringsAndNestedDictIgnored', stringsAndFakes);
    eq(pagesMeta(upStrings).items, [{ page: 1, width: 300, height: 400, rotation: 90 }]);
    /* e) 目标数组/整数位于 FlateDecode ObjStm（xref type2，objStmId/index 匹配） */
    const objStmMbBody = '[0 0 300 400]';
    const objStmRotBody = '90';
    const objStmHeader = '5 0 6 ' + (objStmMbBody.length + 1) + ' ';
    const objStmContent = Buffer.from(objStmHeader + objStmMbBody + ' ' + objStmRotBody, 'latin1');
    const objStmZ = zlib.deflateSync(objStmContent);
    const objStmStream = '<< /Type /ObjStm /N 2 /First ' + objStmHeader.length +
      ' /Filter /FlateDecode /Length ' + objStmZ.length + ' >>\nstream\n' +
      objStmZ.toString('latin1') + '\nendstream';
    const objStmIndirect = makePdfWithXrefStreamObjects([
      { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
      { id: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
      { id: 3, body: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox 5 0 R /Rotate 6 0 R >>' },
      { id: 4, body: objStmStream },
    ], [
      { id: 5, objStmId: 4, index: 0 },
      { id: 6, objStmId: 4, index: 1 },
    ], 1);
    const upE = upload('IndirectObjStmTargets', objStmIndirect);
    eq(upE.pdf.pages, 1);
    eq(pagesMeta(upE).items, [{ page: 1, width: 300, height: 400, rotation: 90 }]);
    /* g) 与 pdf.js 交叉核对页数、宽高与 rotation。
       pdf.js 不递归解析“间接对象值本身是引用”的链式目标，也不解析数组元素里的间接数字；
       这两类由上方精确断言与外部工具（PyMuPDF/pdfinfo/qpdf）核对覆盖。 */
    const crossFixtures = [
      ['IndirectPageAttrs', pageIndirect],
      ['RotateIndirectObject4', rotate4Pdf],
      ['InheritedIndirectAttrs', inherited],
      ['NumberForms', numberForms],
      ['StringsAndNestedDictIgnored', stringsAndFakes],
      ['IndirectObjStmTargets', objStmIndirect],
    ];
    await withPdfjs(async function (pdfjs) {
      for (const [name, buf] of crossFixtures) {
        const up = upload('CrossIndirect-' + name, buf);
        const meta = pagesMeta(up);
        const expected = await pdfjsPageMeta(pdfjs, buf);
        eq(meta.pages, expected.pages, name + ' 页数');
        eq(meta.items.length, expected.items.length, name + ' items 数量');
        for (let i = 0; i < expected.items.length; i++) {
          const a = meta.items[i], b = expected.items[i];
          if (Math.abs(a.width - b.width) > 0.01 || Math.abs(a.height - b.height) > 0.01)
            throw new Error(name + ' 第 ' + (i + 1) + ' 页 MediaBox 不一致：' +
              a.width + 'x' + a.height + ' vs pdf.js ' + b.width + 'x' + b.height);
          eq(a.rotation, b.rotation, name + ' 第 ' + (i + 1) + ' 页 Rotate');
        }
      }
    });
  });

  await ta('文献库：PDF 间接引用 fail-closed——环/缺失/free/未登记/尾随伪造/类型错误均 422 invalid_pdf 且不进入 safe', async () => {
    const root = T.tmp('plib-pdf-indirect-bad');
    store.configure({ root });
    function pdfWithPageAttrs(pageAttrs, extraObjs) {
      return makePdfObjects(Object.assign({
        1: '<< /Type /Catalog /Pages 2 0 R >>',
        2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        3: '<< /Type /Page /Parent 2 0 R /Resources << >> ' + pageAttrs + ' >>',
      }, extraObjs || {}));
    }
    function makePdfWithXrefState(objs, xrefState) {
      /* 对象体都写入文件，但 xrefState[id] === 'f' 时该行登记为 free */
      const ids = Object.keys(objs).map(Number).sort((a, b) => a - b);
      const maxId = ids[ids.length - 1];
      let out = '%PDF-1.4\n';
      const offs = {};
      for (const id of ids) {
        offs[id] = Buffer.byteLength(out, 'latin1');
        out += id + ' 0 obj\n' + objs[id] + '\nendobj\n';
      }
      const xref = Buffer.byteLength(out, 'latin1');
      out += 'xref\n0 ' + (maxId + 1) + '\n0000000000 65535 f \n';
      for (let id = 1; id <= maxId; id++) {
        out += xrefState && xrefState[id] === 'f'
          ? '0000000000 65535 f \n'
          : String(offs[id]).padStart(10, '0') + ' 00000 n \n';
      }
      out += 'trailer\n<< /Size ' + (maxId + 1) + ' /Root 1 0 R >>\nstartxref\n' +
        xref + '\n%%EOF\n';
      return Buffer.from(out, 'latin1');
    }
    function expectInvalid(name, buf) {
      const p = store.createPaper({ title: name });
      let caught = null;
      try { store.uploadPdf(p.id, buf, name + '.pdf'); }
      catch (e) { caught = e; }
      if (!caught) throw new Error(name + ' 应拒绝 422 却上传成功');
      if (caught.status !== 422 || caught.code !== 'invalid_pdf')
        throw new Error(name + ' 期望 422 invalid_pdf，实得 ' +
          (caught.status || '无 status') + ' ' + (caught.code || '') + ' ' + caught.message);
      eq(store.getSafeState().safe, false, name + ' 不应进入 safe');
      eq(store.getPaper(p.id).pdfStatus, 'none', name + ' pdfStatus');
    }
    /* 自环与 4→5→4 互环（MediaBox / Rotate 两条解析路径） */
    expectInvalid('SelfCycleMediaBox', pdfWithPageAttrs('/MediaBox 4 0 R', { 4: '4 0 R' }));
    expectInvalid('MutualCycleMediaBox', pdfWithPageAttrs('/MediaBox 4 0 R', {
      4: '5 0 R', 5: '4 0 R',
    }));
    expectInvalid('SelfCycleRotate', pdfWithPageAttrs('/MediaBox [0 0 300 400] /Rotate 4 0 R', {
      4: '4 0 R',
    }));
    expectInvalid('MutualCycleRotate', pdfWithPageAttrs('/MediaBox [0 0 300 400] /Rotate 4 0 R', {
      4: '5 0 R', 5: '4 0 R',
    }));
    /* 指向不存在/越界对象 */
    expectInvalid('MissingMediaBoxTarget', pdfWithPageAttrs('/MediaBox 9 0 R'));
    expectInvalid('MissingRotateTarget', pdfWithPageAttrs('/MediaBox [0 0 300 400] /Rotate 9 0 R'));
    /* 指向 xref free 对象（对象体在文件里但 xref 标 free） */
    expectInvalid('FreeMediaBoxTarget', makePdfWithXrefState({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox 4 0 R >>',
      4: '[0 0 300 400]',
    }, { 4: 'f' }));
    expectInvalid('FreeRotateTarget', makePdfWithXrefState({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /Resources << >> /MediaBox [0 0 300 400] /Rotate 4 0 R >>',
      4: '90',
    }, { 4: 'f' }));
    /* 文件尾部伪造 4 0 obj（未进任何 xref 段）：被引用时不得被采用，必须拒绝 */
    const tailForgedPdf = (function () {
      let out = pdfWithPageAttrs('/MediaBox 4 0 R').toString('latin1');
      out += '4 0 obj\n[0 0 300 400]\nendobj\n';
      return Buffer.from(out, 'latin1');
    })();
    expectInvalid('TailUnregisteredTarget', tailForgedPdf);
    /* 已登记真实对象 4 时，尾部同名伪造对象不得覆盖（xref 偏移匹配优先） */
    const tailOverridePdf = (function () {
      let out = pdfWithPageAttrs('/MediaBox 4 0 R', { 4: '[0 0 300 400]' }).toString('latin1');
      out += '4 0 obj\n[0 0 100 100]\nendobj\n';
      return Buffer.from(out, 'latin1');
    })();
    const pTail = store.createPaper({ title: 'TailForgedIgnored' });
    const upTail = store.uploadPdf(pTail.id, tailOverridePdf, 'tail-ignored.pdf');
    const tailMeta = JSON.parse(fs.readFileSync(
      path.join(root, 'pdfs', upTail.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    eq(tailMeta.items, [{ page: 1, width: 300, height: 400, rotation: 0 }]);
    /* 错误类型目标：字符串/字典/单个数字/3 元素数组/非数字数组/指数/小数旋转 */
    expectInvalid('RotateTargetString', pdfWithPageAttrs('/MediaBox [0 0 300 400] /Rotate 4 0 R', {
      4: '(90)',
    }));
    expectInvalid('RotateTargetHexString', pdfWithPageAttrs('/MediaBox [0 0 300 400] /Rotate 4 0 R', {
      4: '<3930>',
    }));
    expectInvalid('RotateTargetDict', pdfWithPageAttrs('/MediaBox [0 0 300 400] /Rotate 4 0 R', {
      4: '<< /Rotate 90 >>',
    }));
    expectInvalid('DirectRotateString', pdfWithPageAttrs('/MediaBox [0 0 300 400] /Rotate (90)'));
    expectInvalid('RotateDecimal', pdfWithPageAttrs('/MediaBox [0 0 300 400] /Rotate 90.5'));
    expectInvalid('MediaBoxTargetNumber', pdfWithPageAttrs('/MediaBox 4 0 R', { 4: '300' }));
    expectInvalid('MediaBoxTarget3Array', pdfWithPageAttrs('/MediaBox 4 0 R', { 4: '[0 0 300]' }));
    expectInvalid('MediaBoxTarget5Array', pdfWithPageAttrs('/MediaBox 4 0 R', { 4: '[0 0 300 400 500]' }));
    expectInvalid('MediaBoxTargetNonNumberArray', pdfWithPageAttrs('/MediaBox 4 0 R', {
      4: '[0 0 300 (400)]',
    }));
    expectInvalid('MediaBoxDirectNonNumber', pdfWithPageAttrs('/MediaBox [0 0 300 (400)]'));
    expectInvalid('MediaBoxDirectHexString', pdfWithPageAttrs('/MediaBox [0 0 300 <343030>]'));
    expectInvalid('MediaBoxExponent', pdfWithPageAttrs('/MediaBox [0 0 3e2 400]'));
    /* 直接 Page 字典中的字符串/十六进制串/嵌套字典必须按原始 token 校验，不能被清洗后静默忽略 */
    expectInvalid('DirectRotateStringThenInt', pdfWithPageAttrs(
      '/MediaBox [0 0 300 400] /Rotate (junk) 90'));
    expectInvalid('DirectRotateDictThenInt', pdfWithPageAttrs(
      '/MediaBox [0 0 300 400] /Rotate << >> 90'));
    expectInvalid('DirectRotateHexThenInt', pdfWithPageAttrs(
      '/MediaBox [0 0 300 400] /Rotate <3930> 90'));
    expectInvalid('DirectRotateExtraAfterInt', pdfWithPageAttrs(
      '/MediaBox [0 0 300 400] /Rotate 90 (junk)'));
    expectInvalid('DirectMediaBoxStringElem', pdfWithPageAttrs(
      '/MediaBox [0 0 300 (junk) 400]'));
    expectInvalid('DirectMediaBoxStringThenArray', pdfWithPageAttrs(
      '/MediaBox (junk) [0 0 300 400]'));
    expectInvalid('DirectMediaBoxDictElem', pdfWithPageAttrs(
      '/MediaBox [0 0 << >> 300 400]'));
    expectInvalid('DirectMediaBoxExtraAfterArray', pdfWithPageAttrs(
      '/MediaBox [0 0 300 400] (junk)'));
    /* /Pages 父节点直接值同样按原始 token 校验；畸形父级值不得被子页继承后静默接受 */
    expectInvalid('InheritedDirectMediaBoxStringElem', makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 (junk) 400] >>',
      3: '<< /Type /Page /Parent 2 0 R >>',
    }));
    expectInvalid('InheritedDirectRotateStringThenInt', makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 /MediaBox [0 0 300 400] /Rotate (junk) 90 >>',
      3: '<< /Type /Page /Parent 2 0 R >>',
    }));
    /* 引用链超过深度上限（32）：拒绝并保持 422 invalid_pdf */
    const deepObjs = {
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
      3: '<< /Type /Page /Parent 2 0 R /MediaBox 4 0 R >>',
    };
    for (let id = 4; id < 44; id++) deepObjs[id] = (id + 1) + ' 0 R';
    deepObjs[44] = '[0 0 300 400]';
    expectInvalid('DeepIndirectChain', makePdfObjects(deepObjs));
    /* HTTP 422 后 /safe 仍为 false */
    const s = await start(T, root);
    try {
      const created = await (await fetch(s.base + '/api/agent/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'HTTP invalid indirect pdf' }),
      })).json();
      const bad = pdfWithPageAttrs('/MediaBox 4 0 R', { 4: '4 0 R' });
      const res = await fetch(s.base + '/api/paper-library/papers/' + created.paper.id +
        '/pdf?filename=bad.pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: bad,
      });
      eq(res.status, 422);
      const body = await res.json();
      eq(body.code, 'invalid_pdf');
      /* 直接 Page 字典中夹带字符串的畸形 MediaBox：HTTP 也必须 422，不能 201 并写入推断尺寸 */
      const badDirect = pdfWithPageAttrs('/MediaBox [0 0 300 (junk) 400]');
      const res2 = await fetch(s.base + '/api/paper-library/papers/' + created.paper.id +
        '/pdf?filename=bad-direct.pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: badDirect,
      });
      eq(res2.status, 422);
      eq((await res2.json()).code, 'invalid_pdf');
      const safe = await (await fetch(s.base + '/api/paper-library/safe')).json();
      eq(safe.safe, false);
      eq(safe.state, 'ready');
      const got = await (await fetch(s.base + '/api/paper-library/papers/' + created.paper.id)).json();
      eq(got.paper.pdfStatus, 'none');
    } finally { await s.close(); }
  });

  await ta('文献库：生成夹具与 pdf.js 交叉验证——规范 hybrid/非 Flate 流/继承 Rotate/尾随伪造段', async () => {
    const root = T.tmp('plib-pdf-cross');
    store.configure({ root });
    function upload(name, buf) {
      const p = store.createPaper({ title: name });
      return store.uploadPdf(p.id, buf, name + '.pdf');
    }
    function pagesMeta(up) {
      return JSON.parse(fs.readFileSync(
        path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
    }
    const rotatePdf = makePdfObjects({
      1: '<< /Type /Catalog /Pages 2 0 R >>',
      2: '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 /MediaBox [0 0 612 792] /Rotate 90 >>',
      3: '<< /Type /Page /Parent 2 0 R >>',
      4: '<< /Type /Page /Parent 2 0 R /Rotate 180 >>',
      5: '<< /Type /Pages /Kids [6 0 R] /Count 1 /Rotate 270 >>',
      6: '<< /Type /Page /Parent 5 0 R >>',
    });
    const trailingPdf = (function () {
      let out = makePdf(1, 'cross').toString('latin1');
      const offs = {};
      const fakes = {
        10: '<< /Type /Catalog /Pages 11 0 R >>',
        11: '<< /Type /Pages /Kids [12 0 R] /Count 1 >>',
        12: '<< /Type /Page /Parent 11 0 R /MediaBox [0 0 123 456] >>',
      };
      for (const id of ['10', '11', '12']) {
        offs[id] = Buffer.byteLength(out, 'latin1');
        out += id + ' 0 obj\n' + fakes[id] + '\nendobj\n';
      }
      out += 'xref\n0 13\n0000000000 65535 f \n';
      for (let id = 1; id < 10; id++) out += '0000000000 65535 f \n';
      out += ['10', '11', '12'].map(function (id) {
        return String(offs[id]).padStart(10, '0') + ' 00000 n \n';
      }).join('') + 'trailer\n<< /Size 13 /Root 10 0 R >>\n';
      return Buffer.from(out, 'latin1');
    })();
    const fixtures = [
      ['HybridSpecPlain', makeHybridReferencePdf({ xrefStm: 'offset' })],
      ['HybridSpecFlatePredictor', makeHybridReferencePdf({ xrefStm: 'offset', flate: true, predictor: true })],
      ['HybridSpecAsciiHex', makeHybridReferencePdf({ xrefStm: 'offset', filter: 'asciihex' })],
      ['HybridSpecUncompressedObjStm', makeHybridReferencePdf({ xrefStm: 'offset', uncompressedObjStm: true })],
      ['HybridSpecFilterArray', makeHybridReferencePdf({ xrefStm: 'offset', filterArray: true })],
      ['InheritedRotate', rotatePdf],
      ['TrailingClassicNoStartxref', trailingPdf],
    ];
    await withPdfjs(async function (pdfjs) {
      for (const [name, buf] of fixtures) {
        const up = upload(name, buf);
        const meta = pagesMeta(up);
        const expected = await pdfjsPageMeta(pdfjs, buf);
        if (meta.pages !== expected.pages)
          throw new Error(name + ' 页数与 pdf.js 不一致：' + meta.pages + ' vs ' + expected.pages);
        if (meta.items.length !== expected.items.length)
          throw new Error(name + ' 页缓存 items 数量不一致');
        for (let i = 0; i < expected.items.length; i++) {
          const a = meta.items[i], b = expected.items[i];
          if (!a || Math.abs(a.width - b.width) > 0.01 || Math.abs(a.height - b.height) > 0.01)
            throw new Error(name + ' 第 ' + (i + 1) + ' 页 MediaBox 不一致：' +
              (a ? a.width + 'x' + a.height : 'missing') + ' vs ' + b.width + 'x' + b.height);
          if (a.rotation !== b.rotation)
            throw new Error(name + ' 第 ' + (i + 1) + ' 页 Rotate 不一致：' +
              a.rotation + ' vs ' + b.rotation);
        }
      }
    });
  });

  await ta('文献库：真实 PDF 页数/MediaBox/旋转与 pdf.js 及 PyMuPDF 基线一致（papers/ 下 17 份交叉验证）', async () => {
    const papersDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'papers');
    const pdfFiles = [];
    (function walk(dir) {
      if (!fs.existsSync(dir)) return;
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(fp);
        else if (ent.name.toLowerCase().endsWith('.pdf')) pdfFiles.push(fp);
      }
    })(papersDir);
    if (!pdfFiles.length) {
      console.log('  · papers/ 无 PDF 样本（运行时资料不进 git）：真实 PDF 交叉验证跳过；生成夹具交叉验证仍执行');
      return;
    }
    pdfFiles.sort();
    const root = T.tmp('plib-pdf-real');
    store.configure({ root });
    let checked = 0;
    await withPdfjs(async function (pdfjs) {
      for (const file of pdfFiles) {
        const base = path.basename(file);
        const buf = fs.readFileSync(file);
        const p = store.createPaper({ title: base });
        let up;
        try { up = store.uploadPdf(p.id, buf, base); }
        catch (e) {
          throw new Error('inspectPdf 解析失败 ' + base + '：' +
            (e.status || '') + ' ' + e.message);
        }
        const cache = JSON.parse(fs.readFileSync(
          path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pages.json'), 'utf8'));
        const expected = await pdfjsPageMeta(pdfjs, buf);
        if (cache.pages !== expected.pages)
          throw new Error(base + ' 页数不一致：inspectPdf=' + cache.pages +
            ' pdf.js=' + expected.pages);
        if (cache.items.length !== expected.pages)
          throw new Error(base + ' 页缓存 items 数量不一致');
        for (let pageNo = 1; pageNo <= expected.pages; pageNo++) {
          const item = cache.items[pageNo - 1];
          const exp = expected.items[pageNo - 1];
          if (!item || Math.abs(item.width - exp.width) > 0.01 || Math.abs(item.height - exp.height) > 0.01)
            throw new Error(base + ' 第 ' + pageNo + ' 页 MediaBox 不一致：inspectPdf=' +
              (item ? item.width + 'x' + item.height : 'missing') + ' pdf.js=' + exp.width + 'x' + exp.height);
          if (item.rotation !== exp.rotation)
            throw new Error(base + ' 第 ' + pageNo + ' 页 Rotate 不一致：inspectPdf=' +
              item.rotation + ' pdf.js=' + exp.rotation);
        }
        /* 与 PyMuPDF 采集的 17 份基线比对（页数、尺寸集合、旋转 0） */
        const manifest = REAL_PDF_EXPECT[base];
        if (manifest) {
          if (cache.pages !== manifest.pages)
            throw new Error(base + ' 页数与 PyMuPDF 基线不一致：' + cache.pages + ' vs ' + manifest.pages);
          const observed = new Set(cache.items.map(function (x) {
            return round2(x.width) + 'x' + round2(x.height);
          }));
          for (const s of manifest.sizes)
            if (!observed.has(s)) throw new Error(base + ' 缺少 PyMuPDF 基线尺寸 ' + s);
          for (const s of observed)
            if (manifest.sizes.indexOf(s) < 0) throw new Error(base + ' 出现基线外尺寸 ' + s);
          for (const item of cache.items)
            if (item.rotation !== 0) throw new Error(base + ' 基线旋转应为 0，实得 ' + item.rotation);
        }
        checked++;
      }
    });
    if (checked !== pdfFiles.length) throw new Error('真实 PDF 交叉验证未覆盖全部样本：' + checked + '/' + pdfFiles.length);
  });

  await ta('文献库：文档同步——任务笔记未配置 DELIVERABLES_ROOT 的 404/400，safe/reset 与分页说明', async () => {
    const doc = fs.readFileSync(new URL('../../AI-DOC/LXP-AGENT-API.md', import.meta.url), 'utf8');
    const m = /### 3\.11[\s\S]*?(?=### 3\.12)/.exec(doc);
    if (!m) throw new Error('文档缺 §3.11');
    const s311 = m[0];
    if (!/GET \/api\/notes/.test(s311) || !/404/.test(s311))
      throw new Error('§3.11 未写明 GET /api/notes 未配置 DELIVERABLES_ROOT 返回 404');
    if (!/POST \/api\/agent\/notes/.test(s311) || !/400/.test(s311))
      throw new Error('§3.11 未写明 POST /api/agent/notes 未配置 DELIVERABLES_ROOT 返回 400');
    if (/未配置 `DELIVERABLES_ROOT` → 400；/.test(s311))
      throw new Error('§3.11 仍保留旧的笼统 400 表述');
    if (!/POST \/api\/paper-library\/safe\/reset/.test(doc) || !/authHeaders/.test(doc) || !/\{confirm:true\}/.test(doc))
      throw new Error('文档缺客户端 safe/reset 说明（authHeaders + confirm:true）');
    if (!/limit=100/.test(doc) || !/nextCursor/.test(doc) || !/加载更多/.test(doc))
      throw new Error('文档缺文献库列表分页 UI 说明（limit/nextCursor/加载更多）');
  });

  await ta('文献库：既有 pdfs/<sha256>.pdf 损坏时上传重新校验/修复，integrityCheck 报 hash 不一致', async () => {
    const root = T.tmp('plib-pdf-recheck');
    store.configure({ root });
    const p = store.createPaper({ title: 'Corrupt existing' });
    const buf = makePdf(1, 'recheck');
    const up = store.uploadPdf(p.id, buf, 'a.pdf');
    const abs = path.join(root, 'pdfs', up.pdf.id.slice(7) + '.pdf');
    fs.writeFileSync(abs, Buffer.from('%PDF-1.4 tampered bytes'));
    const rep1 = store.integrityCheck();
    if (!rep1.bad.some(x => x.paper === p.id && x.what === 'pdf'))
      throw new Error('integrityCheck 未报告被篡改 PDF 的 hash 不一致');
    /* 另一篇论文上传同内容：既有内容寻址文件 hash 不符 → 拒绝且不生成引用；损坏文件被移除 */
    const p2 = store.createPaper({ title: 'Reject existing corrupt' });
    await rejects(() => store.uploadPdf(p2.id, buf, 'a.pdf'), 500);
    eq(store.getPaper(p2.id).pdfStatus, 'none');
    eq(store.getPaper(p2.id).pdf, null);
    eq(fs.existsSync(abs), false);
    /* 损坏文件移除后重试上传可重建并校验成功 */
    const up2 = store.uploadPdf(p2.id, buf, 'a.pdf');
    eq(up2.pdf.id, up.pdf.id);
    eq(fs.readFileSync(abs).equals(buf), true);
    const rep2 = store.integrityCheck();
    if (rep2.bad.some(x => x.what === 'pdf'))
      throw new Error('重建后 integrityCheck 仍报告 PDF 坏：' + JSON.stringify(rep2.bad));
  });

  await ta('文献库：restorePaper 合并冲突保留较新的 .paper 副本；restoreNote 清理空 _trash/<id>', async () => {
    const root = T.tmp('plib-restore-merge');
    store.configure({ root });
    const p = store.createPaper({ title: 'Restore conflict' });
    const l0 = store.getLayout(p.id);
    const liveLayout = store.saveLayout(p.id, {
      canvas: { x: 5, y: 6, zoom: 1 }, notes: {},
    }, { baseUpdatedAt: l0.updatedAt });
    eq(liveLayout.canvas, { x: 5, y: 6, zoom: 1 });
    const trashDir = path.join(root, '_trash', p.id);
    fs.mkdirSync(trashDir, { recursive: true });
    const oldLayout = {
      schema: 'paper-layout/1', paper: p.id,
      canvas: { x: 99, y: 99, zoom: 1 }, notes: {},
      updatedAt: '2026-12-01T00:00:00.000Z',
    };
    fs.writeFileSync(path.join(trashDir, 'layout.json'), JSON.stringify(oldLayout, null, 2) + '\n');
    store.deletePaper(p.id, { baseUpdatedAt: store.getPaper(p.id).updatedAt });
    if (!fs.readdirSync(trashDir).includes('layout.json.paper'))
      throw new Error('删除合并未生成 .paper 冲突副本');
    store.restorePaper(p.id);
    eq(store.getLayout(p.id).canvas, { x: 5, y: 6, zoom: 1 });
    if (fs.existsSync(trashDir)) {
      throw new Error('restorePaper 后 _trash/<id> 残留：' + fs.readdirSync(trashDir).join(','));
    }
    const p2 = store.createPaper({ title: 'Restore note cleanup' });
    const n = store.createNote(p2.id, { body: 'summary' });
    store.deleteNote(n.id, { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash });
    const td2 = path.join(root, '_trash', p2.id);
    if (!fs.existsSync(td2)) throw new Error('软删笔记未进 _trash/<id>');
    store.restoreNote(n.id);
    if (fs.existsSync(td2)) throw new Error('restoreNote 后空 _trash/<id> 目录未清理');
  });

  await ta('文献库：restorePaper 合并 notes/ 同名冲突按 .paper rank 覆盖保留较新正文（OLD/NEW）', async () => {
    const root = T.tmp('plib-restore-notes-merge');
    store.configure({ root });
    const p = store.createPaper({ title: 'Notes conflict OLD/NEW' });
    const n = store.createNote(p.id, { body: 'OLD body' });
    const liveNoteFile = path.join(root, 'papers', p.id, 'notes', n.id + '.md');
    const oldNoteText = fs.readFileSync(liveNoteFile, 'utf8');
    const u = store.updateNote(n.id, { body: 'NEW body' },
      { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash });
    const newNoteText = fs.readFileSync(liveNoteFile, 'utf8');
    /* old/live 同名笔记：旧正文先在 _trash/<paperId>/notes/，live 是更新后的正文 */
    const trashDir = path.join(root, '_trash', p.id);
    const trashNotes = path.join(trashDir, 'notes');
    fs.mkdirSync(trashNotes, { recursive: true });
    fs.writeFileSync(path.join(trashNotes, n.id + '.md'), oldNoteText);
    const before = store.getPaper(p.id);
    store.deletePaper(p.id, { baseUpdatedAt: before.updatedAt });
    /* 删除合并：旧正文留在原名，live 新正文写成 .md.paper 冲突副本 */
    if (!fs.readFileSync(path.join(trashNotes, n.id + '.md'), 'utf8').includes('OLD body'))
      throw new Error('删除合并后原名应保留旧正文');
    if (!fs.readFileSync(path.join(trashNotes, n.id + '.md.paper'), 'utf8').includes('NEW body'))
      throw new Error('删除合并后 live 新正文未写成 .md.paper');
    store.restorePaper(p.id);
    const liveNotesDir = path.join(root, 'papers', p.id, 'notes');
    eq(fs.readdirSync(liveNotesDir), [n.id + '.md']);
    const restored = store.getNote(n.id);
    eq(restored.body, 'NEW body');
    eq(restored.contentHash, u.contentHash);
    eq(store.listNotes(p.id).map(x => x.id), [n.id]);
    if (fs.existsSync(trashDir)) throw new Error('restorePaper 后 _trash/<id> 残留');

    /* 多级冲突：.paper.2 rank 最高，恢复时最后覆盖 .paper 与原名 */
    const p2 = store.createPaper({ title: 'Notes conflict rank2' });
    const n2 = store.createNote(p2.id, { body: 'BASE2' });
    const f2 = path.join(root, 'papers', p2.id, 'notes', n2.id + '.md');
    const base2Text = fs.readFileSync(f2, 'utf8');
    store.updateNote(n2.id, { body: 'NEW2' }, { baseUpdatedAt: n2.updatedAt, baseContentHash: n2.contentHash });
    const new2Text = fs.readFileSync(f2, 'utf8');
    const trashDir2 = path.join(root, '_trash', p2.id);
    const trashNotes2 = path.join(trashDir2, 'notes');
    fs.mkdirSync(trashNotes2, { recursive: true });
    fs.writeFileSync(path.join(trashNotes2, n2.id + '.md'), base2Text);
    const before2 = store.getPaper(p2.id);
    store.deletePaper(p2.id, { baseUpdatedAt: before2.updatedAt });
    fs.writeFileSync(path.join(trashNotes2, n2.id + '.md.paper.2'),
      new2Text.replace('NEW2', 'NEWEST2'));
    store.restorePaper(p2.id);
    eq(fs.readdirSync(path.join(root, 'papers', p2.id, 'notes')), [n2.id + '.md']);
    eq(store.getNote(n2.id).body, 'NEWEST2');
    if (fs.existsSync(trashDir2)) throw new Error('rank2 restorePaper 后 _trash/<id> 残留');
  });

  await ta('文献库：configure 清理崩溃残留目录并归位 .tmp-trash 备份（旧软删笔记仍可恢复）', async () => {
    const root = T.tmp('plib-crash-recover');
    store.configure({ root });
    const p = store.createPaper({ title: 'Crash recover' });
    const n = store.createNote(p.id, { body: 'soft deleted body' });
    store.deleteNote(n.id, { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash });
    const trashDir = path.join(root, '_trash', p.id);
    if (!fs.existsSync(path.join(trashDir, n.id + '.md'))) throw new Error('setup 缺软删笔记');
    /* 模拟合并删除崩溃窗口：_trash/<id> 已被 rename 成 .tmp-trash-<id>-<token> */
    const token = process.pid + '-' + Date.now() + '-abcdef';
    const backupDir = path.join(root, '.tmp-trash-' + p.id + '-' + token);
    fs.renameSync(trashDir, backupDir);
    const strayRestore = path.join(root, '.tmp-restore-p_dead-123', 'notes');
    fs.mkdirSync(strayRestore, { recursive: true });
    fs.writeFileSync(path.join(strayRestore, 'pn_a.md'), 'x');
    const strayDelete = path.join(root, '.tmp-delete-p_dead-456');
    fs.mkdirSync(strayDelete, { recursive: true });
    fs.writeFileSync(path.join(strayDelete, 'paper.json'), '{}');
    const strayDead = path.join(root, '.tmp-dead-p_dead-789');
    fs.mkdirSync(strayDead, { recursive: true });
    fs.writeFileSync(path.join(strayDead, 'note.md'), 'x');
    /* 含 paper.json 的旧备份按 paper.json.id 归位 */
    const orphanBackup = path.join(root, '.tmp-trash-p_y-456');
    fs.mkdirSync(orphanBackup, { recursive: true });
    fs.writeFileSync(path.join(orphanBackup, 'paper.json'), JSON.stringify({ schema: 'paper/1', id: 'p_y' }));
    store.configure({ root });
    eq(fs.readdirSync(root).filter(x => x.startsWith('.tmp-')), []);
    if (!fs.existsSync(path.join(trashDir, n.id + '.md'))) throw new Error('旧软删笔记未从 .tmp-trash 归位');
    if (!fs.existsSync(path.join(root, '_trash', 'p_y', 'paper.json'))) throw new Error('paper.json 可识别的旧备份未归位');
    /* 归位后正常 delete/restore 论文，再恢复软删笔记 */
    const before = store.getPaper(p.id);
    store.deletePaper(p.id, { baseUpdatedAt: before.updatedAt });
    store.restorePaper(p.id);
    const restored = store.restoreNote(n.id);
    eq(restored.body, 'soft deleted body');
  });

  await ta('文献库：崩溃残留 .tmp-* 写前恢复——备份合并进已有 _trash、未知 trash 隔离、dead 还原、嵌套临时文件清理', async () => {
    const root = T.tmp('plib-tmp-sweep');
    store.configure({ root });
    const p = store.createPaper({ title: 'Sweep target' });
    const nKeep = store.createNote(p.id, { body: 'keep in trash' });
    const nBackup = store.createNote(p.id, { body: 'only in backup' });
    store.deleteNote(nKeep.id, { baseUpdatedAt: nKeep.updatedAt, baseContentHash: nKeep.contentHash });
    store.deleteNote(nBackup.id, { baseUpdatedAt: nBackup.updatedAt, baseContentHash: nBackup.contentHash });
    const trashDir = path.join(root, '_trash', p.id);
    const token = process.pid + '-' + Date.now() + '-abcdef';
    /* 模拟：_trash/<id> 已含一条软删笔记，旧备份 .tmp-trash-* 里藏着另一条；发布成功后备份没来得及合并/清理 */
    const backupDir = path.join(root, '.tmp-trash-' + p.id + '-' + token);
    fs.mkdirSync(backupDir, { recursive: true });
    fs.renameSync(path.join(trashDir, nBackup.id + '.md'), path.join(backupDir, nBackup.id + '.md'));
    if (fs.existsSync(path.join(trashDir, nBackup.id + '.md'))) throw new Error('setup 备份笔记仍在 trash');
    /* 无法识别 paperId 的 .tmp-trash 不能被静默删除：应隔离到 _quarantine */
    const unknownTrash = path.join(root, '.tmp-trash-unknown-blob');
    fs.mkdirSync(unknownTrash, { recursive: true });
    fs.writeFileSync(path.join(unknownTrash, 'old-note.md'), 'OLD TRASH CONTENT');
    /* 可重建的 .tmp-delete 与嵌套 .tmp-* 文件：写前清理 */
    const strayDelete = path.join(root, '.tmp-delete-p_dead-1-2-abcdef');
    fs.mkdirSync(strayDelete, { recursive: true });
    fs.writeFileSync(path.join(strayDelete, 'paper.json'), '{}');
    const strayNested = path.join(root, 'papers', p.id, 'notes', 'x.md.tmp-1');
    fs.writeFileSync(strayNested, 'tmp');
    /* .tmp-dead 持有唯一 live 副本（live 与 _trash 都缺失）：应还原回 papers/<id> 而不是删掉 */
    const pDead = store.createPaper({ title: 'Dead rescue' });
    const liveDead = path.join(root, 'papers', pDead.id);
    const deadDir = path.join(root, '.tmp-dead-' + pDead.id + '-' + token);
    fs.cpSync(liveDead, deadDir, { recursive: true });
    fs.rmSync(liveDead, { recursive: true, force: true });
    if (fs.existsSync(path.join(root, '_trash', pDead.id))) throw new Error('setup pDead 不应有 _trash');
    /* 不重新 configure：下一次写操作之前必须完成恢复/清理 */
    const trigger = store.createPaper({ title: 'Write trigger' });
    eq(fs.readdirSync(root).filter(x => x.startsWith('.tmp-')), []);
    if (fs.existsSync(backupDir)) throw new Error('写前未清理 .tmp-trash 备份');
    if (!fs.existsSync(path.join(trashDir, nKeep.id + '.md'))) throw new Error('新 _trash 原有软删笔记丢失');
    if (!fs.existsSync(path.join(trashDir, nBackup.id + '.md')))
      throw new Error('旧备份里的软删笔记未合并进已有 _trash');
    eq(store.restoreNote(nBackup.id).body, 'only in backup');
    const qRoot = path.join(root, '_quarantine');
    let qFound = false;
    (function walkQuarantine(dir) {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const fp = path.join(dir, ent.name);
        if (ent.isDirectory()) walkQuarantine(fp);
        else if (fs.readFileSync(fp, 'utf8').includes('OLD TRASH CONTENT')) qFound = true;
      }
    })(qRoot);
    if (!qFound)
      throw new Error('无法识别 paperId 的 .tmp-trash 未隔离保存：' + JSON.stringify(fs.readdirSync(qRoot)));
    if (fs.existsSync(strayDelete)) throw new Error('.tmp-delete 残留未清理');
    if (fs.existsSync(strayNested)) throw new Error('嵌套 .tmp-* 文件未清理');
    eq(store.getPaper(pDead.id).title, 'Dead rescue');
    eq(store.getPaper(trigger.id).title, 'Write trigger');
  });

  await ta('文献库：隔离失败的 .tmp-trash/.tmp-dead 备份不得被 cleanupTmpFiles 静默删除', async () => {
    const root = T.tmp('plib-tmp-protect');
    store.configure({ root });
    const trashUnknown = path.join(root, '.tmp-trash-unknown-blob');
    fs.mkdirSync(trashUnknown, { recursive: true });
    fs.writeFileSync(path.join(trashUnknown, 'old-note.md'), 'OLD TRASH MUST SURVIVE');
    const deadUnknown = path.join(root, '.tmp-dead-unknown-blob');
    fs.mkdirSync(deadUnknown, { recursive: true });
    fs.writeFileSync(path.join(deadUnknown, 'paper.json'), '{"survive":true}');
    const strayDelete = path.join(root, '.tmp-delete-p_dead-1-2-abcdef');
    fs.mkdirSync(strayDelete, { recursive: true });
    /* 把 _quarantine 变成普通文件，令 quarantineTmpDir 必然失败 */
    const qPath = path.join(root, '_quarantine');
    fs.rmSync(qPath, { recursive: true, force: true });
    fs.writeFileSync(qPath, 'quarantine blocked');
    const p = store.createPaper({ title: 'Trigger after blocked quarantine' });
    eq(p.title, 'Trigger after blocked quarantine');
    if (!fs.existsSync(path.join(trashUnknown, 'old-note.md')))
      throw new Error('隔离失败的 .tmp-trash 备份被 cleanupTmpFiles 静默删除');
    eq(fs.readFileSync(path.join(trashUnknown, 'old-note.md'), 'utf8'), 'OLD TRASH MUST SURVIVE');
    if (!fs.existsSync(path.join(deadUnknown, 'paper.json')))
      throw new Error('隔离失败的 .tmp-dead 副本被 cleanupTmpFiles 静默删除');
    if (fs.existsSync(strayDelete)) throw new Error('可重建的 .tmp-delete 仍应被清理');
    /* 反复写操作也不应把受保护备份清掉 */
    store.createPaper({ title: 'Trigger 2' });
    if (!fs.existsSync(path.join(trashUnknown, 'old-note.md')))
      throw new Error('第二次写前清理删除了受保护的 .tmp-trash 备份');
  });

  await ta('文献库：通用安全状态 safe——未捕获异常后停止写入、保留原文件，人工确认复位不重放（X-18/T-44）', async () => {
    const root = T.tmp('plib-safe-store');
    store.configure({ root });
    const p = store.createPaper({ title: 'Safe base' });
    const n = store.createNote(p.id, { body: 'keep body' });
    const pfile = path.join(root, 'papers', p.id, 'paper.json');
    const nfile = path.join(root, 'papers', p.id, 'notes', n.id + '.md');
    const beforeP = fs.readFileSync(pfile, 'utf8');
    const beforeN = fs.readFileSync(nfile, 'utf8');
    eq(store.getSafeState().safe, false);
    const origStringify = JSON.stringify;
    const origErr = console.error;
    let thrown = null;
    try {
      console.error = function () {};
      JSON.stringify = function (v) {
        if (v && v.schema === 'paper/1' && v.title === 'SafeBoom') throw new TypeError('unexpected boom');
        return origStringify.apply(JSON, arguments);
      };
      try { store.createPaper({ title: 'SafeBoom' }); } catch (e) { thrown = e; }
    } finally {
      JSON.stringify = origStringify;
      console.error = origErr;
    }
    if (!thrown || thrown.status !== 500) throw new Error('未捕获异常应包装为 500，实得 ' + (thrown && thrown.status));
    const st = store.getSafeState();
    eq(st.safe, true);
    eq(st.state, 'safe');
    eq(st.code, 'safe_state');
    eq(st.context.action, 'createPaper');
    if (/unexpected boom|plib-safe-store|[A-Za-z]:\\\\/.test(st.reason || ''))
      throw new Error('安全状态对外原因泄露细节：' + st.reason);
    eq(fs.readFileSync(pfile, 'utf8'), beforeP);
    eq(fs.readFileSync(nfile, 'utf8'), beforeN);
    eq(store.listPapers({}).map(x => x.id), [p.id]);
    /* safe 期间读仍可用、写一律 503 safe_state */
    eq(store.getPaper(p.id).id, p.id);
    await rejects(() => store.updateNote(n.id, { body: 'blocked' },
      { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash }), 503);
    await rejects(() => store.createPaper({ title: 'Blocked' }), 503);
    await rejects(() => store.saveLayout(p.id, { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} },
      { baseUpdatedAt: '1970-01-01T00:00:00.000Z' }), 503);
    eq(fs.readFileSync(nfile, 'utf8'), beforeN);
    /* 人工确认复位：恢复写入，且不自动重放失败操作 */
    const reset = store.resetSafeState({ actor: 'test' });
    eq(reset.safe, false);
    eq(store.getSafeState().safe, false);
    eq(store.listPapers({}).map(x => x.id), [p.id]);
    const u = store.updateNote(n.id, { body: 'after reset' },
      { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash });
    eq(u.body, 'after reset');
  });

  await ta('文献库：机器可读 schema 被测试引用，note 组合规则与 store 一致', async () => {
    function readSchema(name) {
      return JSON.parse(fs.readFileSync(new URL('../schemas/' + name, import.meta.url), 'utf8'));
    }
    readSchema('paper.schema.json');
    readSchema('paper-layout.schema.json');
    readSchema('paper-links.schema.json');
    const noteSchema = readSchema('paper-note.schema.json');
    function typeOf(v) {
      if (v === null) return 'null';
      if (Array.isArray(v)) return 'array';
      if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
      return typeof v;
    }
    function typeOk(v, t) {
      const a = typeOf(v);
      if (t === 'number') return a === 'number' || a === 'integer';
      return a === t;
    }
    function validate(schema, value, path) {
      const errs = [];
      if (!schema || typeof schema !== 'object') return errs;
      if (schema.type) {
        const types = Array.isArray(schema.type) ? schema.type : [schema.type];
        if (!types.some(t => typeOk(value, t))) {
          errs.push(path + ' type');
          return errs;
        }
      }
      if (Object.prototype.hasOwnProperty.call(schema, 'const') &&
          JSON.stringify(value) !== JSON.stringify(schema.const)) errs.push(path + ' const');
      if (Array.isArray(schema.enum) &&
          !schema.enum.some(x => JSON.stringify(x) === JSON.stringify(value))) errs.push(path + ' enum');
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        if (Array.isArray(schema.required)) {
          for (const k of schema.required) if (!(k in value)) errs.push(path + ' missing ' + k);
        }
        if (schema.properties) {
          for (const k of Object.keys(schema.properties)) {
            if (k in value) errs.push.apply(errs, validate(schema.properties[k], value[k], path + '.' + k));
          }
        }
        if (schema.additionalProperties === false) {
          for (const k of Object.keys(value)) {
            if (!schema.properties || !(k in schema.properties)) errs.push(path + ' extra ' + k);
          }
        }
      }
      if (Array.isArray(value)) {
        if (typeof schema.minItems === 'number' && value.length < schema.minItems) errs.push(path + ' minItems');
        if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) errs.push(path + ' maxItems');
        if (schema.uniqueItems) {
          const seen = new Set(value.map(x => JSON.stringify(x)));
          if (seen.size !== value.length) errs.push(path + ' uniqueItems');
        }
        if (schema.items) {
          if (Array.isArray(schema.items)) {
            value.forEach((it, i) => {
              if (i < schema.items.length)
                errs.push.apply(errs, validate(schema.items[i], it, path + '[' + i + ']'));
            });
          } else {
            value.forEach((it, i) => errs.push.apply(errs, validate(schema.items, it, path + '[' + i + ']')));
          }
        }
      }
      if (typeof value === 'number') {
        if (typeof schema.minimum === 'number' && value < schema.minimum) errs.push(path + ' minimum');
        if (typeof schema.maximum === 'number' && value > schema.maximum) errs.push(path + ' maximum');
        if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum)
          errs.push(path + ' exclusiveMinimum');
      }
      if (typeof value === 'string') {
        if (typeof schema.minLength === 'number' && value.length < schema.minLength) errs.push(path + ' minLength');
        if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) errs.push(path + ' maxLength');
        if (schema.pattern && !new RegExp(schema.pattern).test(value)) errs.push(path + ' pattern');
      }
      if (Array.isArray(schema.oneOf)) {
        let hits = 0;
        for (const sub of schema.oneOf) if (validate(sub, value, path).length === 0) hits++;
        if (hits !== 1) errs.push(path + ' oneOf');
      }
      if (Array.isArray(schema.anyOf)) {
        if (!schema.anyOf.some(sub => validate(sub, value, path).length === 0)) errs.push(path + ' anyOf');
      }
      if (Array.isArray(schema.allOf)) {
        for (const sub of schema.allOf) errs.push.apply(errs, validate(sub, value, path));
      }
      if (schema.if) {
        const ok = validate(schema.if, value, path).length === 0;
        if (ok && schema.then) errs.push.apply(errs, validate(schema.then, value, path));
        else if (!ok && schema.else) errs.push.apply(errs, validate(schema.else, value, path));
      }
      return errs;
    }
    const sha = 'sha256:' + 'a'.repeat(64);
    const anchored = {
      schema: 'paper-note/1', id: 'pn_11111111-1111-4111-8111-111111111111',
      paper: 'p_11111111-1111-4111-8111-111111111111', pdfId: sha, type: 'anchored',
      anchor: { page: 1, pageLabel: '1', rects: [[0, 0, 1, 1]], quote: 'q' },
      tags: [], contextTaskId: null,
      createdAt: '2026-12-22T00:00:00.000Z', updatedAt: '2026-12-22T00:00:00.000Z', deletedAt: null,
    };
    eq(validate(noteSchema, anchored, 'note'), []);
    const summary = Object.assign({}, anchored, { type: 'paper-summary', pdfId: null, anchor: null });
    eq(validate(noteSchema, summary, 'note'), []);
    const missingAnchor = Object.assign({}, anchored);
    delete missingAnchor.anchor;
    if (validate(noteSchema, missingAnchor, 'note').length === 0)
      throw new Error('schema 未拒绝 anchored 缺 anchor');
    const nullAnchor = Object.assign({}, anchored, { anchor: null });
    if (validate(noteSchema, nullAnchor, 'note').length === 0)
      throw new Error('schema 未拒绝 anchored anchor=null');
    const summaryAnchor = Object.assign({}, summary, { anchor: { page: 1 } });
    if (validate(noteSchema, summaryAnchor, 'note').length === 0)
      throw new Error('schema 未拒绝 paper-summary 带 anchor');
    const summaryPdf = Object.assign({}, summary, { pdfId: sha });
    if (validate(noteSchema, summaryPdf, 'note').length === 0)
      throw new Error('schema 未拒绝 paper-summary 带 pdfId');
    /* 2026-12-26 切片 8 契约修订（D-70/7-核对）：schema 增可选字段 extraAnchors（≤12 项）与 summary（≤400），
       schema-store 一致性测试同步覆盖这两个字段与 store normalizeNote 行为 */
    if (!noteSchema.properties.extraAnchors || noteSchema.properties.extraAnchors.maxItems !== 12)
      throw new Error('schema extraAnchors 应为最多 12 项数组');
    if (!noteSchema.properties.summary || noteSchema.properties.summary.maxLength !== 400 ||
        noteSchema.properties.summary.type !== 'string')
      throw new Error('schema summary 应为 maxLength 400 的字符串');
    const validNew = Object.assign({}, anchored, {
      extraAnchors: [{ page: 2, rects: [[0.1, 0.1, 0.3, 0.2]], quote: 'extra' }],
      summary: '合规摘要',
    });
    eq(validate(noteSchema, validNew, 'note'), [], 'schema 应接受合法 extraAnchors/summary');
    const fakePaper = { id: anchored.paper, pdf: { id: sha, pages: 4 } };
    const normValid = store._internalFormat.normalizeNote(validNew, 'body', fakePaper, { allowLegacySummary: true });
    eq(normValid.front.extraAnchors.length, 1, 'store normalizeNote 与 schema 一致接受 extraAnchors');
    eq(normValid.front.summary, '合规摘要', 'store normalizeNote 与 schema 一致接受 summary');
    const missingNew = Object.assign({}, anchored);
    delete missingNew.extraAnchors;
    delete missingNew.summary;
    eq(validate(noteSchema, missingNew, 'note'), [],
      'schema 应允许缺省 extraAnchors/summary');
    const normDefault = store._internalFormat.normalizeNote(
      missingNew, 'body', fakePaper, { allowLegacySummary: true });
    eq(JSON.stringify(normDefault.front.extraAnchors), '[]', 'store 默认 extraAnchors=[]');
    eq(normDefault.front.summary, '', 'store 默认 summary=""');
    const bad13 = Array.from({ length: 13 }, (_, i) => ({ page: 1, quote: 'q' + i }));
    if (validate(noteSchema, Object.assign({}, anchored, { extraAnchors: bad13 }), 'note').length === 0)
      throw new Error('schema 未拒绝 13 项 extraAnchors');
    let storeErr = null;
    try {
      store._internalFormat.normalizeNote(Object.assign({}, anchored, { extraAnchors: bad13 }),
        'body', fakePaper, { allowLegacySummary: true });
    } catch (e) { storeErr = e; }
    if (!storeErr || storeErr.status !== 422) throw new Error('store 应与 schema 一致拒绝 13 项 extraAnchors');
    /* 规范化后的完整对象（含默认 extraAnchors/summary）仍通过 schema */
    eq(validate(noteSchema, Object.assign({}, anchored, {
      extraAnchors: normDefault.front.extraAnchors, summary: normDefault.front.summary,
    }), 'note'), [], 'normalizeNote 输出应通过 schema');
    const badSummary = '字'.repeat(401);
    if (validate(noteSchema, Object.assign({}, anchored, { summary: badSummary }), 'note').length === 0)
      throw new Error('schema 未拒绝 401 字 summary');
    storeErr = null;
    try {
      store._internalFormat.normalizeNote(Object.assign({}, anchored, { summary: badSummary }),
        'body', fakePaper, { allowLegacySummary: true });
    } catch (e) { storeErr = e; }
    if (!storeErr || storeErr.status !== 422) throw new Error('store 应与 schema 一致拒绝 401 字 summary');
    if (validate(noteSchema, Object.assign({}, anchored, { extraAnchors: { page: 1 } }), 'note').length === 0)
      throw new Error('schema 未拒绝非数组 extraAnchors');
  });

  await ta('文献库：伪造 PDF 大量不平衡 >>/stream 的字典扫描性能回归（线性化）', async () => {
    const root = T.tmp('plib-dict-perf');
    store.configure({ root });
    const p = store.createPaper({ title: 'Forged perf' });
    const forged = makeDictScanBombPdf(3000);
    if (forged.length < 600 * 1024) throw new Error('伪造样本不够大：' + forged.length);
    const before = Date.now();
    const out = store.uploadPdf(p.id, forged, 'forged.pdf');
    const elapsed = Date.now() - before;
    eq(out.pdfStatus, 'ready');
    eq(out.pdf.pages, 1);
    /* 线性实现约几十毫秒；旧的逐 stream 回溯在这份样本上会到秒级/更久 */
    if (elapsed > 1200) throw new Error('伪造 PDF 解析过慢：' + elapsed + 'ms');
  });

  await ta('文献库：论文恢复 store/API；restoreNote 论文已删给出 409 且不阻塞恢复', async () => {
    const root = T.tmp('plib-restore');
    store.configure({ root });
    const p = store.createPaper({ title: 'To delete' });
    const withPdf = store.uploadPdf(p.id, makePdf(2, 'restore'), 'r.pdf');
    const nLive = store.createNote(p.id, { anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'live' });
    const nDeleted = store.createNote(p.id, { anchor: { page: 2, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'deleted note' });
    const delNote = store.deleteNote(nDeleted.id, { baseUpdatedAt: nDeleted.updatedAt, baseContentHash: nDeleted.contentHash });
    eq(!!delNote.deletedAt, true);
    const del = store.deletePaper(p.id, { baseUpdatedAt: withPdf.updatedAt });
    eq(del.deleted, true);
    await rejects(() => store.getPaper(p.id), 404);
    await rejects(() => store.restorePaper('p_missing'), 404);
    /* 论文已删：活笔记/先前软删的笔记调用 restoreNote 都明确 409 paper_deleted */
    for (const nid of [nLive.id, nDeleted.id]) {
      let e = null;
      try { store.restoreNote(nid); } catch (x) { e = x; }
      if (!e || e.status !== 409 || e.code !== 'paper_deleted')
        throw new Error('restoreNote 论文已删未返回 409 paper_deleted：' + (e && (e.status + ' ' + e.message)));
    }
    const restored = store.restorePaper(p.id, { actor: 'zcode' });
    eq(restored.deleted, false);
    eq(restored.pdf.id, withPdf.pdf.id);
    eq(store.getPaper(p.id).id, p.id);
    eq(store.listNotes(p.id).map(n => n.id), [nLive.id]);
    eq(store.getNote(nLive.id).body, 'live');
    /* 恢复论文后，先前单条软删的笔记仍在 _trash/<paperId>/ 里，可恢复 */
    const rNote = store.restoreNote(nDeleted.id);
    eq(rNote.body, 'deleted note');
    eq(store.listNotes(p.id).length, 2);
    await rejects(() => store.restorePaper(p.id), 409);
    /* 审计有 restore 动作 */
    const month = new Date().toISOString().slice(0, 7);
    const rows = fs.readFileSync(path.join(root, '_audit', month + '.jsonl'), 'utf8').trim().split('\n').map(JSON.parse);
    if (!rows.some(r => r.action === 'restore' && r.paper === p.id)) throw new Error('缺论文恢复审计');
    /* HTTP 路由（agent 前缀，actor=zcode） */
    const s = await start(T, T.tmp('plib-restore-http'));
    try {
      const c = await (await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'HTTP restore' }),
      })).json();
      const cid = c.paper.id;
      await fetch(s.base + '/api/paper-library/papers/' + cid, {
        method: 'DELETE', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ baseUpdatedAt: c.paper.updatedAt }),
      });
      eq((await fetch(s.base + '/api/paper-library/papers/' + cid)).status, 404);
      const rr = await fetch(s.base + '/api/agent/paper-library/papers/' + cid + '/restore', { method: 'POST' });
      eq(rr.status, 200);
      const rbody = await rr.json();
      eq(rbody.paper.deleted, false);
      eq((await fetch(s.base + '/api/paper-library/papers/' + cid)).status, 200);
      eq((await fetch(s.base + '/api/paper-library/papers/' + cid + '/restore', { method: 'POST' })).status, 409);
    } finally { await s.close(); }
  });

  await ta('文献库：anchor.page 不得超过 PDF 页数（pages 已知时）', async () => {
    const root = T.tmp('plib-anchor-bound');
    store.configure({ root });
    const p = store.createPaper({ title: 'Bound' });
    const withPdf = store.uploadPdf(p.id, makePdf(2, 'bound'), 'b.pdf');
    await rejects(() => store.createNote(p.id, { anchor: { page: 3 }, body: 'over' }), 422);
    const ok = store.createNote(p.id, { anchor: { page: 2, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'ok' });
    await rejects(() => store.updateNote(ok.id, { anchor: { page: 3 } },
      { baseUpdatedAt: ok.updatedAt, baseContentHash: ok.contentHash }), 422);
    /* 手写文件超过页数：读取也拒绝 */
    const manualId = 'pn_55555555-5555-4555-8555-555555555555';
    const manual = '---\n' +
      'schema: paper-note/1\n' +
      'id: ' + manualId + '\n' +
      'paper: ' + p.id + '\n' +
      'pdfId: ' + withPdf.pdf.id + '\n' +
      'type: anchored\n' +
      'anchor:\n' +
      '  page: 3\n' +
      'tags: []\n' +
      'contextTaskId: null\n' +
      'createdAt: 2026-12-22T12:00:00.000Z\n' +
      'updatedAt: 2026-12-22T12:00:00.000Z\n' +
      'deletedAt: null\n' +
      '---\n\n正文\n';
    fs.writeFileSync(path.join(root, 'papers', p.id, 'notes', manualId + '.md'), manual);
    await rejects(() => store.getNote(manualId), 422);
    /* pdf.pages 为 null（schema 允许）时不能绕过页码上限：锚点笔记直接拒绝 */
    const pNull = store.createPaper({ title: 'Pages null' });
    store.uploadPdf(pNull.id, makePdf(1, 'pn'), 'pn.pdf');
    const pnFile = path.join(root, 'papers', pNull.id, 'paper.json');
    const pnJson = JSON.parse(fs.readFileSync(pnFile, 'utf8'));
    pnJson.pdf.pages = null;
    fs.writeFileSync(pnFile, JSON.stringify(pnJson));
    await rejects(() => store.createNote(pNull.id, { anchor: { page: 9999 }, body: 'over' }), 422);
  });

  await ta('文献库：错误消息不泄露绝对路径/文件内容片段', async () => {
    const root = T.tmp('plib-errors');
    store.configure({ root });
    const p = store.createPaper({ title: 'Err' });
    const pfile = path.join(root, 'papers', p.id, 'paper.json');
    const pj = JSON.parse(fs.readFileSync(pfile, 'utf8'));
    const secret = 'SECRET_CONTENT_FRAGMENT_98765';
    pj.title = secret;
    fs.writeFileSync(pfile, JSON.stringify(pj).slice(0, -5));
    let e = null;
    try { store.getPaper(p.id); } catch (x) { e = x; }
    if (!e || e.status !== 422) throw new Error('坏 paper.json 应 422');
    if (e.message.includes(secret) || e.message.includes(root) || /[A-Za-z]:\\/.test(e.message))
      throw new Error('paper.json 错误泄露路径/内容：' + e.message);
    /* front matter 非法行内容不泄露 */
    const p2 = store.createPaper({ title: 'Err2' });
    const n2 = store.createNote(p2.id, { body: 'ok' });
    const nfile = path.join(root, 'papers', p2.id, 'notes', n2.id + '.md');
    const nMarker = 'SECRET_FRONT_MATTER_LINE_MARKER';
    const raw = fs.readFileSync(nfile, 'utf8').replace('type: paper-summary', 'type: paper-summary\n' + nMarker);
    fs.writeFileSync(nfile, raw);
    let e2 = null;
    try { store.getNote(n2.id); } catch (x) { e2 = x; }
    if (!e2 || e2.status !== 422) throw new Error('坏 front matter 应 422');
    if (e2.message.includes(nMarker) || e2.message.includes(root))
      throw new Error('front matter 错误泄露内容/路径：' + e2.message);
    /* 原子写失败同样不带绝对路径 */
    const origWrite = fs.writeFileSync;
    let e3 = null;
    try {
      fs.writeFileSync = function () {
        const x = new Error("ENOSPC: no space left on device, open 'F:\\\\secret\\\\path\\\\paper.json.tmp'");
        x.code = 'ENOSPC';
        throw x;
      };
      try { store.createPaper({ title: 'FailWrite' }); } catch (x) { e3 = x; }
    } finally { fs.writeFileSync = origWrite; }
    if (!e3 || e3.status !== 500) throw new Error('写失败应 500');
    if (e3.message.includes('secret') || e3.message.includes(root) || e3.message.includes('paper.json.tmp'))
      throw new Error('写失败错误泄露路径：' + e3.message);
  });

  await ta('文献库 HTTP：DOI 抓取成功与 404/502/504/断网，可回退手工录入（T-02/T-03）', async () => {
    const root = T.tmp('plib-doi');
    const s = await start(T, root);
    const realFetch = globalThis.fetch;
    const calls = [];
    let mode = 'ok';
    globalThis.fetch = function (url, init) {
      const u = String(url);
      if (u.includes('api.crossref.org')) {
        calls.push({ url: u, init: init || {} });
        if (mode === 'ok') return Promise.resolve({
          ok: true, status: 200,
          json: function () {
            return Promise.resolve({ message: {
              title: ['DOI Paper Title'],
              author: [{ family: 'Doe', given: 'Jane' }, { family: 'Smith', given: '' }],
              'published-print': { 'date-parts': [[2021, 5]] },
              'container-title': ['Journal of Tests'],
              abstract: '<jats:p>Some abstract</jats:p>',
              URL: 'https://doi.org/10.1234/ok',
            }});
          },
        });
        if (mode === 'notfound') return Promise.resolve({ ok: false, status: 404, json: () => Promise.resolve({}) });
        if (mode === 'server500') return Promise.resolve({ ok: false, status: 500, json: () => Promise.resolve({}) });
        if (mode === 'network') return Promise.reject(new TypeError('fetch failed'));
        if (mode === 'timeout') {
          const e = new Error('aborted');
          e.name = 'AbortError';
          return Promise.reject(e);
        }
      }
      return realFetch(url, init);
    };
    try {
      const okRes = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doi: '10.1234/ok' }),
      });
      eq(okRes.status, 201);
      const okPaper = (await okRes.json()).paper;
      eq(okPaper.title, 'DOI Paper Title');
      eq(okPaper.authors, ['Doe, Jane', 'Smith']);
      eq(okPaper.year, 2021);
      eq(okPaper.venue, 'Journal of Tests');
      eq(okPaper.doi, '10.1234/ok');
      eq(okPaper.source, 'doi');
      eq(okPaper.url, 'https://doi.org/10.1234/ok');
      eq(okPaper.abstract, 'Some abstract');
      if (!calls.length || !/api\.crossref\.org\/works\/10\.1234%2Fok/.test(calls[0].url))
        throw new Error('未请求 Crossref：' + JSON.stringify(calls));
      mode = 'notfound';
      const nf = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doi: '10.1234/missing' }),
      });
      eq(nf.status, 404);
      if (!/未找到/.test((await nf.json()).error || '')) throw new Error('DOI 404 提示不对');
      mode = 'server500';
      const e502 = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doi: '10.1234/fail' }),
      });
      eq(e502.status, 502);
      mode = 'network';
      const eNet = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doi: '10.1234/net' }),
      });
      eq(eNet.status, 502);
      mode = 'timeout';
      const e504 = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doi: '10.1234/slow' }),
      });
      eq(e504.status, 504);
      if (!/超时/.test((await e504.json()).error || '')) throw new Error('DOI 504 提示不对');
      /* 抓取失败后仍可手工录入（带标题时不再依赖外网 DOI） */
      mode = 'network';
      const manual = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Manual fallback', doi: '10.1234/net' }),
      });
      eq(manual.status, 201);
      const mp = (await manual.json()).paper;
      eq(mp.title, 'Manual fallback');
      eq(mp.source, 'manual');
      const bad = await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ doi: 'not-a-doi' }),
      });
      eq(bad.status, 400);
    } finally {
      globalThis.fetch = realFetch;
      await s.close();
    }
  });

  await ta('文献库 HTTP：未捕获异常进入 safe、停止写入、人工确认复位不重放（X-18/T-44）', async () => {
    const root = T.tmp('plib-safe-http');
    const s = await start(T, root);
    try {
      const created = await (await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Before safe' }),
      })).json();
      const id = created.paper.id;
      const beforeList = await (await fetch(s.base + '/api/paper-library/papers')).json();
      const origStringify = JSON.stringify;
      const origErr = console.error;
      let boomRes;
      try {
        console.error = function () {};
        JSON.stringify = function (v) {
          if (v && v.schema === 'paper/1' && v.title === 'SafeHTTP') throw new TypeError('boom safe');
          return origStringify.apply(JSON, arguments);
        };
        boomRes = await fetch(s.base + '/api/paper-library/papers', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ title: 'SafeHTTP' }),
        });
      } finally {
        JSON.stringify = origStringify;
        console.error = origErr;
      }
      eq(boomRes.status, 500);
      const boomBody = await boomRes.json();
      if (/boom safe|plib-safe-http|[A-Za-z]:\\\\/.test(boomBody.error || ''))
        throw new Error('未捕获错误泄露细节：' + boomBody.error);
      const safe1 = await (await fetch(s.base + '/api/paper-library/safe')).json();
      eq(safe1.safe, true);
      eq(safe1.state, 'safe');
      eq(safe1.code, 'safe_state');
      eq(safe1.context.action, 'createPaper');
      if (/boom safe|plib-safe-http/.test(safe1.reason || ''))
        throw new Error('safe 状态原因泄露细节：' + safe1.reason);
      /* 读可用；写全部 503 safe_state，原论文不受影响 */
      eq((await fetch(s.base + '/api/paper-library/papers/' + id)).status, 200);
      const blockedWrite = await fetch(s.base + '/api/paper-library/papers/' + id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'reading', baseUpdatedAt: created.paper.updatedAt }),
      });
      eq(blockedWrite.status, 503);
      eq((await blockedWrite.json()).code, 'safe_state');
      const blockedNote = await fetch(s.base + '/api/agent/paper-library/papers/' + id + '/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body: 'nope' }),
      });
      eq(blockedNote.status, 503);
      eq((await blockedNote.json()).code, 'safe_state');
      /* 人工确认复位：缺 confirm 400；confirm:true 200；失败写入不自动重放 */
      eq((await fetch(s.base + '/api/paper-library/safe/reset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })).status, 400);
      const resetRes = await fetch(s.base + '/api/paper-library/safe/reset', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirm: true }),
      });
      eq(resetRes.status, 200);
      const resetBody = await resetRes.json();
      eq(resetBody.safe, false);
      eq(resetBody.state, 'ready');
      const afterList = await (await fetch(s.base + '/api/paper-library/papers')).json();
      eq(afterList.papers.length, beforeList.papers.length);
      const okPatch = await fetch(s.base + '/api/paper-library/papers/' + id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ status: 'reading', baseUpdatedAt: created.paper.updatedAt }),
      });
      eq(okPatch.status, 200);
    } finally { await s.close(); }
  });

  await ta('文献库 HTTP：PDF 流读盘失败走 error 监听（404/500，不崩进程）', async () => {
    const root = T.tmp('plib-stream-error');
    const s = await start(T, root);
    try {
      const c = await (await fetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'StreamErr' }),
      })).json();
      const up = await (await fetch(s.base + '/api/paper-library/papers/' + c.paper.id + '/pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: makePdf(1, 'se'),
      })).json();
      const pdfUrl = s.base + '/api/paper-library/pdfs/' + encodeURIComponent(up.pdf.id);
      const orig = fs.createReadStream;
      let calls = 0;
      fs.createReadStream = function () {
        calls++;
        const st = new Readable({ read() {} });
        process.nextTick(function () {
          const err = new Error("ENOENT: no such file or directory, open 'F:\\\\secret\\\\pdfs\\\\x.pdf'");
          err.code = 'ENOENT';
          st.destroy(err);
        });
        return st;
      };
      try {
        const r1 = await fetch(pdfUrl);
        if (![404, 500].includes(r1.status)) throw new Error('全量读盘失败状态不对：' + r1.status);
        const b1 = await r1.json();
        if (/secret|x\.pdf/.test(b1.error || '')) throw new Error('读盘失败泄露路径：' + b1.error);
        const r2 = await fetch(pdfUrl, { headers: { Range: 'bytes=0-3' } });
        if (![404, 500].includes(r2.status)) throw new Error('Range 读盘失败状态不对：' + r2.status);
        if (calls < 2) throw new Error('createReadStream 未被调用');
        /* 进程没被 error 打崩，后续请求仍正常 */
        eq((await fetch(s.base + '/api/health')).status, 200);
      } finally { fs.createReadStream = orig; }
      const okRes = await fetch(pdfUrl);
      eq(okRes.status, 200);
      eq(Buffer.from(await okRes.arrayBuffer()).length > 0, true);
      /* pdfStat 链路里的底层 fs 错误不把绝对路径返回给客户端 */
      const origReal = fs.realpathSync;
      fs.realpathSync = function () {
        const err = new Error("EACCES: permission denied, realpath 'F:\secret\paper-library'");
        err.code = 'EACCES';
        throw err;
      };
      let badStat;
      try {
        badStat = await fetch(pdfUrl);
      } finally { fs.realpathSync = origReal; }
      eq(badStat.status, 500);
      const badBody = await badStat.json();
      if (/secret|F:\|realpath/.test(badBody.error || '')) throw new Error('pdfStat 错误泄露路径：' + badBody.error);
    } finally { await s.close(); }
  });

  await ta('文献库：deletePaper/restorePaper 失败不落半成品，可重试', async () => {
    const root = T.tmp('plib-atomic');
    store.configure({ root });
    const p = store.createPaper({ title: 'Atomic' });
    const withPdf = store.uploadPdf(p.id, makePdf(1, 'atomic'), 'a.pdf');
    const liveDir = path.join(root, 'papers', p.id);
    const origRename = fs.renameSync;
    /* 1) deletePaper 移入 _trash 的 rename 失败：live 原样，不写 deletedAt */
    let renameCalls = 0;
    fs.renameSync = function (from, to) {
      if (!String(from).includes('.tmp-')) {
        renameCalls++;
        const e = new Error("EACCES: permission denied, rename '" + from + "'");
        e.code = 'EACCES';
        throw e;
      }
      return origRename(from, to);
    };
    let err1 = null;
    try { store.deletePaper(p.id, { baseUpdatedAt: withPdf.updatedAt }); } catch (e) { err1 = e; }
    finally { fs.renameSync = origRename; }
    if (!err1 || err1.status !== 500) throw new Error('delete 失败应 500');
    if (/secret|F:\\\\|rename/.test(err1.message)) throw new Error('delete 错误泄露路径：' + err1.message);
    if (renameCalls < 1) throw new Error('未触发 delete rename 注入');
    if (!fs.existsSync(path.join(liveDir, 'paper.json'))) throw new Error('delete 失败后 live 目录受损');
    eq(store.getPaper(p.id).deleted, false);
    eq(store.listPapers({}).some(x => x.id === p.id), true);
    /* 重试 delete 成功 */
    const del = store.deletePaper(p.id, { baseUpdatedAt: withPdf.updatedAt });
    eq(del.deleted, true);
    await rejects(() => store.getPaper(p.id), 404);
    /* 1b) _trash/<id> 已有单条软删笔记时的合并移动：中途失败会回滚已移动条目 */
    const pMerge = store.createPaper({ title: 'MergeRollback' });
    const nMerge = store.createNote(pMerge.id, { body: 'deleted note' });
    store.deleteNote(nMerge.id, { baseUpdatedAt: nMerge.updatedAt, baseContentHash: nMerge.contentHash });
    const pMergeInfo = store.getPaper(pMerge.id);
    let mergeCalls = 0;
    fs.renameSync = function (from, to) {
      if (!String(from).includes('.tmp-')) {
        mergeCalls++;
        if (mergeCalls === 2) {
          const e = new Error("EACCES: permission denied, rename '" + from + "'");
          e.code = 'EACCES';
          throw e;
        }
      }
      return origRename(from, to);
    };
    let errMerge = null;
    try { store.deletePaper(pMerge.id, { baseUpdatedAt: pMergeInfo.updatedAt }); } catch (e) { errMerge = e; }
    finally { fs.renameSync = origRename; }
    if (!errMerge || errMerge.status !== 500) throw new Error('合并移动失败应 500');
    if (!fs.existsSync(path.join(root, 'papers', pMerge.id, 'paper.json'))) throw new Error('合并移动失败后 live 目录缺文件');
    eq(store.getPaper(pMerge.id).deleted, false);
    if (!fs.existsSync(path.join(root, '_trash', pMerge.id, nMerge.id + '.md'))) throw new Error('合并移动失败后原有软删笔记丢失');
    eq(store.deletePaper(pMerge.id, { baseUpdatedAt: pMergeInfo.updatedAt }).deleted, true);
    /* 2) restorePaper 发布 rename 失败：不留空 liveDir，_trash 原条目仍在，重试可恢复 */
    let publishCalls = 0;
    fs.renameSync = function (from, to) {
      if (to === liveDir) {
        publishCalls++;
        const e = new Error("EACCES: permission denied, rename '" + from + "'");
        e.code = 'EACCES';
        throw e;
      }
      return origRename(from, to);
    };
    let err2 = null;
    try { store.restorePaper(p.id); } catch (e) { err2 = e; }
    finally { fs.renameSync = origRename; }
    if (!err2 || err2.status !== 500) throw new Error('restore 失败应 500');
    if (/secret|F:\\\\|rename/.test(err2.message)) throw new Error('restore 错误泄露路径：' + err2.message);
    if (publishCalls < 1) throw new Error('未触发 restore 发布 rename 注入');
    if (fs.existsSync(liveDir)) throw new Error('restore 失败后留下了 liveDir 空壳');
    if (!fs.existsSync(path.join(root, '_trash', p.id, 'paper.json'))) throw new Error('restore 失败后 trash 原条目丢失');
    eq(store.listPapers({}).length, 0);
    const restored = store.restorePaper(p.id);
    eq(restored.deleted, false);
    eq(store.getPaper(p.id).pdf.id, withPdf.pdf.id);
    eq(store.listPapers({}).length, 1);
    /* 3) restorePaper 搬运（cpSync）失败同样不污染 live，重试可恢复 */
    const del2 = store.deletePaper(p.id, { baseUpdatedAt: store.getPaper(p.id).updatedAt });
    eq(del2.deleted, true);
    const origCp = fs.cpSync;
    let cpCalls = 0;
    fs.cpSync = function () {
      cpCalls++;
      const e = new Error("EACCES: permission denied, copy 'F:\\\\secret'");
      e.code = 'EACCES';
      throw e;
    };
    let err3 = null;
    try { store.restorePaper(p.id); } catch (e) { err3 = e; }
    finally { fs.cpSync = origCp; }
    if (!err3 || err3.status !== 500) throw new Error('restore cp 失败应 500');
    if (cpCalls < 1) throw new Error('未触发 restore cp 注入');
    if (fs.existsSync(liveDir)) throw new Error('copy 失败后留下 liveDir');
    if (/secret|F:\\\\/.test(err3.message)) throw new Error('restore cp 错误泄露路径：' + err3.message);
    const restored2 = store.restorePaper(p.id);
    eq(restored2.deleted, false);
    eq(store.getPaper(p.id).id, p.id);
    eq(fs.readdirSync(root).filter(n => n.startsWith('.tmp-restore-')), []);
  });

  await ta('文献库：deletePaper/restorePaper 原子事务——各阶段 rename/写入失败回滚、无临时目录残留', async () => {
    const root = T.tmp('plib-tx');
    store.configure({ root });
    const tmpEntries = () => fs.readdirSync(root).filter(n => n.startsWith('.tmp-'));
    function patchRename(fn) {
      const orig = fs.renameSync;
      fs.renameSync = function (from, to) { return fn(String(from), String(to), orig, this, arguments); };
      return () => { fs.renameSync = orig; };
    }
    function patchWrite(fn) {
      const orig = fs.writeFileSync;
      fs.writeFileSync = function (file, data) {
        if (fn(String(file))) {
          const e = new Error("ENOSPC: no space left on device, open 'F:\\\\secret\\\\tmp'");
          e.code = 'ENOSPC';
          throw e;
        }
        return orig.apply(fs, arguments);
      };
      return () => { fs.writeFileSync = orig; };
    }
    async function newPaperWithTrashedNote(title) {
      const p = store.createPaper({ title });
      const live = store.createNote(p.id, { body: 'live note' });
      const dead = store.createNote(p.id, { body: 'trashed note' });
      store.deleteNote(dead.id, { baseUpdatedAt: dead.updatedAt, baseContentHash: dead.contentHash });
      return { p: store.getPaper(p.id), live, dead };
    }
    function assertLiveIntact(ctx, root) {
      const liveDir = path.join(root, 'papers', ctx.p.id);
      const trashDir = path.join(root, '_trash', ctx.p.id);
      if (!fs.existsSync(path.join(liveDir, 'paper.json'))) throw new Error('失败后 live paper.json 丢失');
      eq(store.getPaper(ctx.p.id).deleted, false);
      if (!fs.existsSync(path.join(trashDir, ctx.dead.id + '.md')))
        throw new Error('失败后原有软删笔记丢失');
      eq(tmpEntries(), []);
    }

    /* 1) 合并删除：rename dest -> backup 失败 → 什么都没动 */
    {
      const c = await newPaperWithTrashedNote('tx1');
      const trashDir = path.join(root, '_trash', c.p.id);
      let hits = 0;
      const restoreRename = patchRename((from, to, orig) => {
        if (from === trashDir && to.includes('.tmp-trash-')) {
          hits++;
          const e = new Error("EACCES: permission denied, rename '" + from + "'");
          e.code = 'EACCES';
          throw e;
        }
        return orig(from, to);
      });
      let err = null;
      try { store.deletePaper(c.p.id, { baseUpdatedAt: c.p.updatedAt }); }
      catch (e) { err = e; }
      finally { restoreRename(); }
      if (!err || err.status !== 500) throw new Error('场景1应 500，得 ' + (err && (err.status + ' ' + err.message)));
      if (/secret|F:\\\\|rename/i.test(err.message)) throw new Error('场景1错误消息泄露：' + err.message);
      eq(hits, 1);
      assertLiveIntact(c, root);
      const d = store.deletePaper(c.p.id, { baseUpdatedAt: c.p.updatedAt });
      eq(d.deleted, true);
      if (!fs.existsSync(path.join(root, '_trash', c.p.id, 'paper.json'))) throw new Error('重试删除未落盘');
      if (!fs.existsSync(path.join(root, '_trash', c.p.id, c.dead.id + '.md'))) throw new Error('合并后旧软删笔记丢失');
      const r = store.restorePaper(c.p.id);
      eq(r.deleted, false);
      eq(store.listNotes(c.p.id).map(n => n.id), [c.live.id]);
    }

    /* 2) 合并删除：新 staging -> _trash/<id> 发布失败 → backup 还原、staging 清理 */
    {
      const c = await newPaperWithTrashedNote('tx2');
      const trashDir = path.join(root, '_trash', c.p.id);
      let hits = 0;
      const restoreRename = patchRename((from, to, orig) => {
        if (from.includes('.tmp-delete-') && to === trashDir) {
          hits++;
          const e = new Error('EACCES rename');
          e.code = 'EACCES';
          throw e;
        }
        return orig(from, to);
      });
      let err = null;
      try { store.deletePaper(c.p.id, { baseUpdatedAt: c.p.updatedAt }); }
      catch (e) { err = e; }
      finally { restoreRename(); }
      if (!err || err.status !== 500) throw new Error('场景2应 500');
      eq(hits, 1);
      assertLiveIntact(c, root);
      const d = store.deletePaper(c.p.id, { baseUpdatedAt: c.p.updatedAt });
      eq(d.deleted, true);
      store.restorePaper(c.p.id);
      eq(store.listNotes(c.p.id).map(n => n.id), [c.live.id]);
    }

    /* 3) 合并删除：live -> dead 最后一步 rename 失败 → 新 trash 撤回、旧 trash 还原、live 不动 */
    {
      const c = await newPaperWithTrashedNote('tx3');
      const liveDir = path.join(root, 'papers', c.p.id);
      let hits = 0;
      const restoreRename = patchRename((from, to, orig) => {
        if (from === liveDir && to.includes('.tmp-dead-')) {
          hits++;
          const e = new Error('EACCES rename');
          e.code = 'EACCES';
          throw e;
        }
        return orig(from, to);
      });
      let err = null;
      try { store.deletePaper(c.p.id, { baseUpdatedAt: c.p.updatedAt }); }
      catch (e) { err = e; }
      finally { restoreRename(); }
      if (!err || err.status !== 500) throw new Error('场景3应 500');
      eq(hits, 1);
      assertLiveIntact(c, root);
      const d = store.deletePaper(c.p.id, { baseUpdatedAt: c.p.updatedAt });
      eq(d.deleted, true);
      store.restorePaper(c.p.id);
      eq(store.listNotes(c.p.id).map(n => n.id), [c.live.id]);
    }

    /* 4) 合并删除：staging 里写 deleted paper.json 失败 → 清理 staging，live/旧 trash 原样 */
    {
      const c = await newPaperWithTrashedNote('tx4');
      const unsave = patchWrite(file => file.includes('.tmp-delete-') && /paper\.json\.tmp-/.test(file));
      let err = null;
      try { store.deletePaper(c.p.id, { baseUpdatedAt: c.p.updatedAt }); }
      catch (e) { err = e; }
      finally { unsave(); }
      if (!err || err.status !== 500) throw new Error('场景4应 500');
      assertLiveIntact(c, root);
      eq(store.deletePaper(c.p.id, { baseUpdatedAt: c.p.updatedAt }).deleted, true);
    }

    /* 5) 简单删除：整目录 rename 后写 deleted paper.json 失败 → rename 回滚 */
    {
      const p = store.createPaper({ title: 'tx5' });
      const c = { p: store.getPaper(p.id) };
      const liveDir = path.join(root, 'papers', p.id);
      const unsave = patchWrite(file => file.includes(path.join('_trash', p.id)) && /paper\.json\.tmp-/.test(file));
      let err = null;
      try { store.deletePaper(p.id, { baseUpdatedAt: c.p.updatedAt }); }
      catch (e) { err = e; }
      finally { unsave(); }
      if (!err || err.status !== 500) throw new Error('场景5应 500');
      if (!fs.existsSync(path.join(liveDir, 'paper.json'))) throw new Error('简单删除回滚后 live 丢失');
      if (fs.existsSync(path.join(root, '_trash', p.id))) throw new Error('简单删除回滚后 _trash/<id> 残留');
      eq(tmpEntries(), []);
      eq(store.getPaper(p.id).deleted, false);
      eq(store.deletePaper(p.id, { baseUpdatedAt: c.p.updatedAt }).deleted, true);
    }

    /* 6) restorePaper：staging 写 paper.json 失败 → 清理 staging、trash 完整可重试 */
    {
      const p = store.createPaper({ title: 'tx6' });
      const pdf = store.uploadPdf(p.id, makePdf(1, 'tx6'), 'tx6.pdf');
      const note = store.createNote(p.id, { anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'tx6' });
      store.deletePaper(p.id, { baseUpdatedAt: pdf.updatedAt });
      const liveDir = path.join(root, 'papers', p.id);
      const unsave = patchWrite(file => file.includes('.tmp-restore-') && /paper\.json\.tmp-/.test(file));
      let err = null;
      try { store.restorePaper(p.id); }
      catch (e) { err = e; }
      finally { unsave(); }
      if (!err || err.status !== 500) throw new Error('场景6应 500');
      if (fs.existsSync(liveDir)) throw new Error('restore 写失败后留下 liveDir');
      if (!fs.existsSync(path.join(root, '_trash', p.id, 'paper.json'))) throw new Error('restore 写失败后 trash 丢失');
      eq(tmpEntries(), []);
      const r = store.restorePaper(p.id);
      eq(r.deleted, false);
      eq(r.pdf.id, pdf.pdf.id);
      eq(store.listNotes(p.id).map(n => n.id), [note.id]);
    }

    /* 7) restorePaper：发布 rename 失败 → live 不落空壳、trash 完整、staging 清理 */
    {
      const p = store.createPaper({ title: 'tx7' });
      const pdf = store.uploadPdf(p.id, makePdf(1, 'tx7'), 'tx7.pdf');
      const note = store.createNote(p.id, { anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] }, body: 'tx7' });
      store.deletePaper(p.id, { baseUpdatedAt: pdf.updatedAt });
      const liveDir = path.join(root, 'papers', p.id);
      let hits = 0;
      const restoreRename = patchRename((from, to, orig) => {
        if (to === liveDir) {
          hits++;
          const e = new Error('EACCES rename');
          e.code = 'EACCES';
          throw e;
        }
        return orig(from, to);
      });
      let err = null;
      try { store.restorePaper(p.id); }
      catch (e) { err = e; }
      finally { restoreRename(); }
      if (!err || err.status !== 500) throw new Error('场景7应 500');
      eq(hits, 1);
      if (fs.existsSync(liveDir)) throw new Error('restore rename 失败后留下 liveDir');
      if (!fs.existsSync(path.join(root, '_trash', p.id, 'paper.json'))) throw new Error('restore rename 失败后 trash 丢失');
      eq(tmpEntries(), []);
      const r = store.restorePaper(p.id);
      eq(r.pdf.id, pdf.pdf.id);
      eq(store.listNotes(p.id).map(n => n.id), [note.id]);
      eq(tmpEntries(), []);
    }
  });

  await ta('文献库：mkdir/realpath 底层错误走 fsErr，不泄露绝对路径', async () => {
    const root = T.tmp('plib-fserr');
    store.configure({ root });
    const p = store.createPaper({ title: 'Ok' });
    const origMkdir = fs.mkdirSync;
    let e1 = null;
    fs.mkdirSync = function () {
      const e = new Error("EACCES: permission denied, mkdir 'F:\\\\secret\\\\paper-library\\\\papers'");
      e.code = 'EACCES';
      throw e;
    };
    try { store.createPaper({ title: 'LeakMkdir' }); } catch (x) { e1 = x; }
    finally { fs.mkdirSync = origMkdir; }
    if (!e1 || e1.status !== 500) throw new Error('mkdir 失败应有 status 500');
    if (/secret|F:\\\\|mkdir/.test(e1.message)) throw new Error('mkdir 错误泄露路径：' + e1.message);
    const origReal = fs.realpathSync;
    let e2 = null;
    fs.realpathSync = function () {
      const e = new Error("EACCES: permission denied, realpath 'F:\\\\secret\\\\paper-library'");
      e.code = 'EACCES';
      throw e;
    };
    try { store.getPaper(p.id); } catch (x) { e2 = x; }
    finally { fs.realpathSync = origReal; }
    if (!e2 || e2.status !== 500) throw new Error('realpath 失败应有 status 500');
    if (/secret|F:\\\\|realpath/.test(e2.message)) throw new Error('realpath 错误泄露路径：' + e2.message);
    /* configure 时 mkdir 失败也是安全错误 */
    let e3 = null;
    fs.mkdirSync = function () {
      const e = new Error("ENOSPC: no space left on device, mkdir 'F:\\\\secret\\\\root'");
      e.code = 'ENOSPC';
      throw e;
    };
    try { store.configure({ root: path.join(root, 'new-root') }); } catch (x) { e3 = x; }
    finally { fs.mkdirSync = origMkdir; }
    if (!e3 || e3.status !== 500) throw new Error('configure mkdir 失败应有 status 500');
    if (/secret|F:\\\\/.test(e3.message)) throw new Error('configure 错误泄露路径：' + e3.message);
    store.configure({ root });
  });

  await ta('文献库 HTTP：任务笔记 create/read 底层 fs 错误不泄露路径', async () => {
    const dataDir = T.tmp('att-note-err-data');
    const deliv = T.tmp('att-note-err-deliv');
    const doc = {
      schema: 3, savedAt: 1,
      domains: [{ id: 1, name: 'd', color: '#fff' }],
      active: { domainId: 1, treeId: 1 },
      trees: [{ id: 1, title: 'goal', children: [
        { id: 11, title: 'E1 task', leaf: true, hours: 1 },
        { id: 12, title: 'E2 task', leaf: true, hours: 1 },
      ] }],
      island: { treeSlots: [] }, temps: [],
    };
    const att = { schema: 1, version: 3, updatedAt: 1, tasks: { '11': { papers: [], files: [], links: [] }, '12': { papers: [], files: [], links: [] } } };
    fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(doc));
    fs.writeFileSync(path.join(dataDir, 'attachments.json'), JSON.stringify(att));
    const { app } = createApp({
      dataDir, token: 't', deliverablesRoot: deliv, paperLibraryRoot: T.tmp('plib-att-err'),
    });
    const srv = await listenOnFetchSafePort(app);
    const base = 'http://127.0.0.1:' + srv.address().port;
    const close = () => new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });
    const origMkdir = fs.mkdirSync;
    const origRead = fs.readFileSync;
    const origWrite = fs.writeFileSync;
    try {
      /* createNote: notes 目录 mkdir 失败 */
      fs.mkdirSync = function () {
        const e = new Error("EACCES: permission denied, mkdir 'F:\\\\secret\\\\notes'");
        e.code = 'EACCES';
        throw e;
      };
      let r1;
      try {
        r1 = await fetch(base + '/api/agent/notes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: 11 }),
        });
      } finally { fs.mkdirSync = origMkdir; }
      eq(r1.status, 500);
      const b1 = await r1.json();
      if (/secret|F:\\\\|permission denied/.test(b1.error || '')) throw new Error('createNote 错误泄露路径：' + b1.error);
      /* 正常创建 11，然后写文件失败（12） */
      const ok1 = await fetch(base + '/api/agent/notes', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: 11 }),
      });
      eq(ok1.status, 200);
      fs.writeFileSync = function () {
        const e = new Error("EACCES: permission denied, open 'F:\\\\secret\\\\notes\\\\12.md'");
        e.code = 'EACCES';
        throw e;
      };
      let r2;
      try {
        r2 = await fetch(base + '/api/agent/notes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ taskId: 12 }),
        });
      } finally { fs.writeFileSync = origWrite; }
      eq(r2.status, 500);
      const b2 = await r2.json();
      if (/secret|F:\\\\|permission denied/.test(b2.error || '')) throw new Error('createNote 写失败泄露路径：' + b2.error);
      /* readNote: stat/read 失败 */
      fs.readFileSync = function (file) {
        if (String(file).includes(path.join('notes', '11.md'))) {
          const e = new Error("EACCES: permission denied, open 'F:\\\\secret\\\\notes\\\\11.md'");
          e.code = 'EACCES';
          throw e;
        }
        return origRead.apply(fs, arguments);
      };
      let r3;
      try {
        r3 = await fetch(base + '/api/notes?taskId=11');
      } finally { fs.readFileSync = origRead; }
      eq(r3.status, 500);
      const b3 = await r3.json();
      if (/secret|F:\\\\|permission denied/.test(b3.error || '')) throw new Error('readNote 错误泄露路径：' + b3.error);
    } finally {
      fs.mkdirSync = origMkdir;
      fs.readFileSync = origRead;
      fs.writeFileSync = origWrite;
      await close();
    }
  });

  await ta('文献库：前端请求闸门与布局保存控制器行为回归（in-flight/重试/409/关闭冲刷/超时）', async () => {
    const saverMod = await import('../src/paper-layout-save.js');
    const gateMod = await import('../src/paper-request-gate.js');
    const { createLayoutSaver, LAYOUT_MAX_RETRIES, LAYOUT_PUT_TIMEOUT_MS, isLayoutRetryableError } = saverMod;
    eq(LAYOUT_MAX_RETRIES, 3);
    eq(LAYOUT_PUT_TIMEOUT_MS, 5000);
    eq(isLayoutRetryableError({ status: 409 }), false);
    eq(isLayoutRetryableError({ status: 422 }), false);
    eq(isLayoutRetryableError({ status: 500 }), true);
    eq(isLayoutRetryableError(new Error('network')), true);

    const gate = gateMod.createRequestGate();
    const g1 = gate.next();
    const g2 = gate.next();
    eq(g1, 1); eq(g2, 2);
    eq(gate.isCurrent(g1), false);
    eq(gate.isCurrent(g2), true);
    gate.invalidate();
    eq(gate.isCurrent(g2), false);
    eq(gate.current(), 3);

    function makeScheduler() {
      let id = 0;
      const timers = new Map();
      return {
        setTimeout(fn, ms) { const k = ++id; timers.set(k, { fn: fn, ms: ms }); return k; },
        clearTimeout(k) { timers.delete(k); },
        pending() { return timers.size; },
        runNext() {
          if (!timers.size) throw new Error('没有待执行定时器');
          const it = timers.entries().next().value;
          timers.delete(it[0]);
          it[1].fn();
          return it[1].ms;
        },
      };
    }
    function deferred() {
      let resolve, reject;
      const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
      return { promise: promise, resolve: resolve, reject: reject };
    }
    function tick() { return new Promise(function (r) { setImmediate(r); }); }

    /* 1) in-flight 合并 + dirty 补发 */
    {
      const sched = makeScheduler();
      const puts = [];
      const states = [];
      const saver = createLayoutSaver({
        put(paperId, payload) {
          const d = deferred();
          puts.push({ paperId: paperId, payload: payload, d: d });
          return d.promise;
        },
        onState(t) { states.push(t); },
        onToast() {},
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: { a: { x: 1, y: 2, w: 3, h: 4, z: 1, open: true } }, updatedAt: 'T1' };
      const ctx = {
        paperId: 'p_if', session: 1, layoutRef: layoutRef,
        snapshot() { return { canvas: { x: 9, y: 8, zoom: 2 }, notes: JSON.parse(JSON.stringify(layoutRef.notes)) }; },
        isActive() { return true; },
      };
      const p1 = saver.saveNow(ctx, false);
      const p2 = saver.saveNow(ctx, false);
      await tick();
      eq(puts.length, 1);
      puts[0].d.resolve({ layout: { updatedAt: 'T2', canvas: { x: 9, y: 8, zoom: 2 } } });
      await p1; await p2;
      eq(layoutRef.updatedAt, 'T2');
      eq(sched.pending(), 1);
      sched.runNext();
      await tick();
      eq(puts.length, 2);
      eq(puts[1].payload.baseUpdatedAt, 'T2');
      eq(puts[1].payload.notes.a.x, 1);
      puts[1].d.resolve({ layout: { updatedAt: 'T3', canvas: { x: 9, y: 8, zoom: 2 } } });
      await tick();
      eq(layoutRef.updatedAt, 'T3');
      if (!states.includes('布局已保存')) throw new Error('缺保存成功状态');
    }

    /* 2) 写失败重试上限 3（共 4 次尝试）+ 退避 + 最终报错 */
    {
      const sched = makeScheduler();
      const states = [];
      const toasts = [];
      let attempts = 0;
      const saver = createLayoutSaver({
        put() {
          attempts++;
          const e = new Error('server down');
          e.status = 500;
          return Promise.reject(e);
        },
        onState(t) { states.push(t); },
        onToast(t) { toasts.push(t); },
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_retry', session: 2,
        layoutRef: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' },
        snapshot() { return { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }; },
        isActive() { return true; },
      };
      await saver.saveNow(ctx, false);
      await tick();
      eq(attempts, 1);
      const delays = [];
      for (let i = 0; i < 10 && sched.pending(); i++) {
        delays.push(sched.runNext());
        await tick();
      }
      eq(attempts, 4);
      eq(delays, [500, 1000, 2000]);
      eq(sched.pending(), 0);
      if (!states.includes('保存失败')) throw new Error('缺最终失败状态');
      if (!toasts.some(t => /布局保存失败/.test(t))) throw new Error('缺最终失败提示');
    }

    /* 3) 409 不自动重试；手动覆盖使用 serverVersion */
    {
      const sched = makeScheduler();
      const states = [];
      const toasts = [];
      let calls = 0;
      let lastPayload = null;
      let mode = 'conflict';
      const saver = createLayoutSaver({
        put(paperId, payload) {
          calls++;
          lastPayload = payload;
          if (mode === 'conflict') {
            const e = new Error('conflict');
            e.status = 409;
            e.code = 'content_hash_mismatch';
            e.serverVersion = { updatedAt: 'S2', contentHash: 'h2' };
            return Promise.reject(e);
          }
          return Promise.resolve({ layout: { updatedAt: 'S3', canvas: { x: 0, y: 0, zoom: 1 } } });
        },
        onState(t) { states.push(t); },
        onToast(t) { toasts.push(t); },
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_409', session: 3,
        layoutRef: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' },
        snapshot() { return { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }; },
        isActive() { return true; },
      };
      await saver.saveNow(ctx, false);
      await tick();
      eq(calls, 1);
      eq(sched.pending(), 0);
      eq(saver.getConflict(ctx).updatedAt, 'S2');
      if (!states.includes('布局冲突')) throw new Error('缺布局冲突状态');
      if (!toasts.some(t => /其他窗口/.test(t))) throw new Error('缺冲突提示');
      mode = 'ok';
      saver.resetForManual(ctx);
      await saver.saveNow(ctx, true);
      await tick();
      eq(calls, 2);
      eq(lastPayload.baseUpdatedAt, 'S2');
      eq(saver.getConflict(ctx), null);
    }

    /* 4) close 冲刷最后快照；flush 在途时 waitForPaper 等待（重开同论文不并发） */
    {
      const sched = makeScheduler();
      const puts = [];
      const saver = createLayoutSaver({
        put(paperId, payload) {
          const d = deferred();
          puts.push({ paperId: paperId, payload: payload, d: d });
          return d.promise;
        },
        onState() {},
        onToast() {},
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_close', session: 4,
        layoutRef: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' },
        snapshot() { return { canvas: { x: 4, y: 5, zoom: 1.5 }, notes: { n1: { x: 1, y: 1, w: 2, h: 2, z: 1, open: true } } }; },
        isActive() { return true; },
      };
      saver.schedule(ctx);
      eq(sched.pending(), 1);
      const closeP = saver.close(ctx);
      eq(sched.pending(), 0);
      await tick();
      eq(puts.length, 1);
      eq(puts[0].payload.canvas.x, 4);
      eq(puts[0].payload.notes.n1.open, true);
      let waited = false;
      const waitP = saver.waitForPaper('p_close').then(function () { waited = true; });
      await tick();
      eq(waited, false);
      puts[0].d.resolve({ layout: { updatedAt: 'T2', canvas: { x: 4, y: 5, zoom: 1.5 } } });
      await closeP; await waitP;
      eq(waited, true);
      eq(ctx.layoutRef.updatedAt, 'T2');
    }

    /* 5) close 冲刷失败不静默：重试 3 次并提示 */
    {
      const sched = makeScheduler();
      let attempts = 0;
      const toasts = [];
      const saver = createLayoutSaver({
        put() {
          attempts++;
          const e = new Error('down');
          e.status = 503;
          return Promise.reject(e);
        },
        onState() {},
        onToast(t) { toasts.push(t); },
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_close_fail', session: 5,
        layoutRef: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' },
        snapshot() { return { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }; },
        isActive() { return true; },
      };
      saver.schedule(ctx);
      await saver.close(ctx);
      await tick();
      eq(attempts, 4);
      if (!toasts.some(t => /关闭时自动保存/.test(t))) throw new Error('close flush 失败被静默丢弃');
      eq(sched.pending(), 0);
    }

    /* 6) 浏览器模块顶层可加载 + 源码关键接线回归 */
    const keys = ['location', 'localStorage', 'window', 'fetch'];
    const saved = {};
    for (const k of keys) saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
      ? { value: globalThis[k] } : null;
    try {
      globalThis.location = { href: 'http://127.0.0.1/' };
      globalThis.localStorage = {
        getItem() { return null; }, setItem() {}, removeItem() {}, key() { return null; }, clear() {}, length: 0,
      };
      globalThis.window = {};
      globalThis.fetch = function () {
        return Promise.resolve({ ok: false, status: 0, json: () => Promise.resolve(null), text: () => Promise.resolve('') });
      };
      const mod = await import('../src/paper-library.js?front-test=' + Date.now());
      eq(mod.LAYOUT_MAX_RETRIES, 3);
      eq(mod.LAYOUT_PUT_TIMEOUT_MS, 5000);
      eq(mod.isLayoutRetryableError({ status: 500 }), true);
    } finally {
      for (const k of keys) {
        if (saved[k]) globalThis[k] = saved[k].value;
        else delete globalThis[k];
      }
    }
    const plSrc = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    for (const marker of ['createLayoutSaver', 'createRequestGate', 'AbortController', 'LAYOUT_PUT_TIMEOUT_MS',
      'layoutSaver.close', 'layoutSaver.waitForPaper', 'listGate.isCurrent', 'sideGate.isCurrent', 'readerToken']) {
      if (!plSrc.includes(marker)) throw new Error('paper-library.js 缺回归标记：' + marker);
    }
    if (!/token !== readerToken/.test(plSrc) || !/currentLayout/.test(plSrc))
      throw new Error('阅读器回调缺会话/布局守卫');
    if (!/LAYOUT_PUT_TIMEOUT_MS/.test(plSrc) || !/AbortController/.test(plSrc))
      throw new Error('布局 PUT 缺 5s 超时（AbortController）');
    if (!/mask\.isConnected/.test(plSrc)) throw new Error('旧笔记对话框响应未做丢弃保护');
    const pdfSrc = fs.readFileSync(new URL('../src/pdf-reader.js', import.meta.url), 'utf8');
    if (!/URL\.createObjectURL/.test(pdfSrc) || !/headers: o\.headers \|\| \{\}/.test(pdfSrc))
      throw new Error('pdf-reader 降级未经鉴权 fetch→blob');
    if (/frameEl\.src\s*=\s*o\.url/.test(pdfSrc) || /link\.href\s*=\s*o\.url/.test(pdfSrc))
      throw new Error('pdf-reader 仍直接使用无鉴权 URL');
  });

  await ta('文献库：布局保存超时对账/关闭冲刷竞态/冲突不自动重发/回调带 ctx', async () => {
    const saverMod = await import('../src/paper-layout-save.js');
    const createLayoutSaver = saverMod.createLayoutSaver;
    function tick() { return new Promise(function (r) { setImmediate(r); }); }
    async function drain(n) { for (let i = 0; i < (n || 6); i++) await tick(); }
    function deferred() {
      let resolve, reject;
      const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
      return { promise: promise, resolve: resolve, reject: reject };
    }
    function makeScheduler() {
      let id = 0;
      const timers = new Map();
      return {
        setTimeout(fn, ms) { const k = ++id; timers.set(k, { fn: fn, ms: ms }); return k; },
        clearTimeout(k) { timers.delete(k); },
        pending() { return timers.size; },
        runNext() {
          if (!timers.size) throw new Error('没有待执行定时器');
          const it = timers.entries().next().value;
          timers.delete(it[0]);
          it[1].fn();
          return it[1].ms;
        },
      };
    }
    const snapA = {
      canvas: { x: 9, y: 8, zoom: 2 },
      notes: { a: { x: 1, y: 2, w: 3, h: 4, z: 1, open: true } },
    };
    const layoutOf = (canvas, notes, updatedAt) => ({
      schema: 'paper-layout/1', paper: 'p', canvas: canvas, notes: notes, updatedAt: updatedAt,
    });

    /* 1) PUT 超时但服务端其实已写入：GET 对账发现内容一致 → 视为成功，不重试、不报冲突 */
    {
      const sched = makeScheduler();
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' };
      let puts = 0, gets = 0;
      const stateCtx = [];
      const saver = createLayoutSaver({
        put() { puts++; const e = new Error('请求超时'); e.timeout = true; return Promise.reject(e); },
        fetchLayout(paperId) {
          gets++; eq(paperId, 'p_to1');
          return Promise.resolve({ layout: layoutOf(snapA.canvas, snapA.notes, 'T2') });
        },
        onState(t, cls, ctx) { stateCtx.push({ t: t, ctx: ctx }); },
        onToast() { throw new Error('超时已写入不应提示失败'); },
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_to1', session: 1, layoutRef: layoutRef,
        snapshot() { return JSON.parse(JSON.stringify(snapA)); },
        isActive() { return true; },
      };
      await saver.saveNow(ctx, false);
      await drain();
      eq(puts, 1); eq(gets, 1);
      eq(layoutRef.updatedAt, 'T2');
      eq(saver.getConflict(ctx), null);
      eq(sched.pending(), 0);
      if (!stateCtx.some(x => x.t === '布局已保存' && x.ctx === ctx))
        throw new Error('保存成功回调未带上下文');
    }

    /* 2) PUT 超时且服务端版本没变：按原 base 重试，最终成功 */
    {
      const sched = makeScheduler();
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' };
      const bases = [];
      let puts = 0;
      const saver = createLayoutSaver({
        put(paperId, payload) {
          puts++; bases.push(payload.baseUpdatedAt);
          if (puts === 1) { const e = new Error('timeout'); e.timeout = true; return Promise.reject(e); }
          return Promise.resolve({ layout: layoutOf(payload.canvas, payload.notes, 'T2') });
        },
        fetchLayout() { return Promise.resolve({ layout: layoutOf({ x: 0, y: 0, zoom: 1 }, {}, 'T1') }); },
        onState() {}, onToast() {},
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_to2', session: 2, layoutRef: layoutRef,
        snapshot() { return { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }; },
        isActive() { return true; },
      };
      await saver.saveNow(ctx, false);
      await drain();
      eq(puts, 1);
      eq(sched.pending(), 1);
      eq(sched.runNext(), 500);
      await drain();
      eq(puts, 2);
      eq(bases, ['T1', 'T1']);
      eq(layoutRef.updatedAt, 'T2');
      eq(sched.pending(), 0);
    }

    /* 3) PUT 超时且服务端已被别的窗口改成不同内容：报 409 冲突，不覆盖 */
    {
      const sched = makeScheduler();
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' };
      let puts = 0;
      const states = [], toasts = [];
      const saver = createLayoutSaver({
        put() { puts++; const e = new Error('timeout'); e.timeout = true; return Promise.reject(e); },
        fetchLayout() {
          return Promise.resolve({ layout: layoutOf({ x: 0, y: 0, zoom: 1 }, {}, 'S2') });
        },
        onState(t, cls, ctx) { states.push({ t: t, ctx: ctx }); },
        onToast(t, kind, ms, ctx) { toasts.push({ t: t, ctx: ctx }); },
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_to3', session: 3, layoutRef: layoutRef,
        snapshot() { return JSON.parse(JSON.stringify(snapA)); },
        isActive() { return true; },
      };
      await saver.saveNow(ctx, false);
      await drain();
      eq(puts, 1);
      eq(saver.getConflict(ctx).updatedAt, 'S2');
      eq(layoutRef.updatedAt, 'T1');
      eq(sched.pending(), 0);
      if (!states.some(x => x.t === '布局冲突' && x.ctx === ctx)) throw new Error('缺布局冲突状态/ctx');
      if (!toasts.some(x => /其他窗口/.test(x.t) && x.ctx === ctx)) throw new Error('缺冲突提示/ctx');
    }

    /* 4) 关闭冲刷超时但服务端已写入：对账成功，不误报「关闭时未覆盖」 */
    {
      const sched = makeScheduler();
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' };
      let puts = 0;
      const toasts = [];
      const saver = createLayoutSaver({
        put() { puts++; const e = new Error('timeout'); e.timeout = true; return Promise.reject(e); },
        fetchLayout() { return Promise.resolve({ layout: layoutOf(snapA.canvas, snapA.notes, 'T2') }); },
        onState() {},
        onToast(t) { toasts.push(t); },
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_to4', session: 4, layoutRef: layoutRef,
        snapshot() { return JSON.parse(JSON.stringify(snapA)); },
        isActive() { return true; },
      };
      await saver.close(ctx, JSON.parse(JSON.stringify(snapA)));
      await drain();
      eq(puts, 1);
      eq(layoutRef.updatedAt, 'T2');
      eq(toasts, []);
    }

    /* 5) 关闭冲刷超时且服务端确为别版本：不覆盖，提示关闭未覆盖 */
    {
      const sched = makeScheduler();
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' };
      let puts = 0;
      const toasts = [];
      const saver = createLayoutSaver({
        put() { puts++; const e = new Error('timeout'); e.timeout = true; return Promise.reject(e); },
        fetchLayout() { return Promise.resolve({ layout: layoutOf({ x: 0, y: 0, zoom: 1 }, {}, 'S2') }); },
        onState() {},
        onToast(t) { toasts.push(t); },
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_to5', session: 5, layoutRef: layoutRef,
        snapshot() { return JSON.parse(JSON.stringify(snapA)); },
        isActive() { return true; },
      };
      await saver.close(ctx, JSON.parse(JSON.stringify(snapA)));
      await drain();
      eq(puts, 1);
      eq(layoutRef.updatedAt, 'T1');
      if (!toasts.some(t => /关闭时未覆盖/.test(t))) throw new Error('缺关闭未覆盖提示');
    }

    /* 6) 关闭时已有普通保存 in-flight：等它完成，用最新 updatedAt 冲刷最后快照 */
    {
      const sched = makeScheduler();
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' };
      const puts = [];
      const snap1 = { canvas: { x: 1, y: 1, zoom: 1 }, notes: { n: { x: 1, y: 1, w: 2, h: 2, z: 1, open: true } } };
      const snap2 = { canvas: { x: 5, y: 6, zoom: 1.5 }, notes: { n: { x: 2, y: 2, w: 2, h: 2, z: 2, open: true } } };
      let current = snap1;
      const saver = createLayoutSaver({
        put(paperId, payload) {
          const d = deferred();
          puts.push({ payload: payload, d: d });
          return d.promise;
        },
        onState() {}, onToast() {},
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_flush', session: 6, layoutRef: layoutRef,
        snapshot() { return JSON.parse(JSON.stringify(current)); },
        isActive() { return true; },
      };
      const p1 = saver.saveNow(ctx, false);
      await drain(2);
      eq(puts.length, 1);
      eq(puts[0].payload.baseUpdatedAt, 'T1');
      current = snap2;
      const closeP = saver.close(ctx);
      await drain(2);
      eq(puts.length, 1);                         /* 旧请求还在途，冲刷不能抢跑 */
      puts[0].d.resolve({ layout: layoutOf(snap1.canvas, snap1.notes, 'T2') });
      await p1;
      await drain(3);
      eq(puts.length, 2);
      eq(puts[1].payload.baseUpdatedAt, 'T2');
      eq(puts[1].payload.canvas.x, 5);
      puts[1].d.resolve({ layout: layoutOf(snap2.canvas, snap2.notes, 'T3') });
      await closeP;
      eq(layoutRef.updatedAt, 'T3');
    }

    /* 7) 409 后 schedule 不再自动撞 409；手动覆盖带 serverVersion */
    {
      const sched = makeScheduler();
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' };
      let mode = 'conflict';
      const calls = [];
      const saver = createLayoutSaver({
        put(paperId, payload) {
          calls.push(payload);
          if (mode === 'conflict') {
            const e = new Error('conflict');
            e.status = 409;
            e.code = 'updated_at_mismatch';
            e.serverVersion = { updatedAt: 'S2' };
            return Promise.reject(e);
          }
          return Promise.resolve({ layout: layoutOf(payload.canvas, payload.notes, 'T3') });
        },
        onState() {}, onToast() {},
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_conf2', session: 7, layoutRef: layoutRef,
        snapshot() { return { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }; },
        isActive() { return true; },
      };
      await saver.saveNow(ctx, false);
      await drain();
      eq(calls.length, 1);
      eq(saver.getConflict(ctx).updatedAt, 'S2');
      saver.schedule(ctx);
      eq(sched.pending(), 0);
      eq(calls.length, 1);
      mode = 'ok';
      saver.resetForManual(ctx);
      await saver.saveNow(ctx, true);
      await drain();
      eq(calls.length, 2);
      eq(calls[1].baseUpdatedAt, 'S2');
      eq(saver.getConflict(ctx), null);
      eq(layoutRef.updatedAt, 'T3');
    }

    /* 8) in-flight 保存期间又有 500ms 防抖定时器，随后收到 409：定时器必须一起取消 */
    {
      const sched = makeScheduler();
      const layoutRef = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' };
      const first = deferred();
      let puts = 0;
      const toasts = [];
      const saver = createLayoutSaver({
        put() {
          puts++;
          if (puts === 1) return first.promise;
          return Promise.resolve({ layout: layoutOf({ x: 0, y: 0, zoom: 1 }, {}, 'T9') });
        },
        onState() {}, onToast(t) { toasts.push(t); },
        setTimeout: sched.setTimeout.bind(sched),
        clearTimeout: sched.clearTimeout.bind(sched),
        wait() { return Promise.resolve(); },
      });
      const ctx = {
        paperId: 'p_conf_timer', session: 8, layoutRef: layoutRef,
        snapshot() { return { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }; },
        isActive() { return true; },
      };
      const p = saver.saveNow(ctx, false);
      await drain(2);
      eq(puts, 1);
      saver.schedule(ctx);                        /* 在途期间用户又动了布局 */
      eq(sched.pending(), 1);
      const e = new Error('conflict');
      e.status = 409; e.code = 'updated_at_mismatch'; e.serverVersion = { updatedAt: 'S2' };
      first.reject(e);
      await p;
      await drain(4);
      eq(saver.getConflict(ctx).updatedAt, 'S2');
      eq(sched.pending(), 0);                     /* 409 分支清掉排队的防抖定时器 */
      eq(puts, 1);
      eq(toasts.length, 1);
      await saver.saveNow(ctx, false);            /* 冲突未解除时普通 saveNow 不再 PUT */
      await drain(2);
      eq(puts, 1);
    }

    /* 9) 切片 2 判据补充（T-40「重开可恢复」）：布局关闭冲刷失败后本地恢复快照存在且与关闭前布局一致 */
    {
      const uiHelpers = await import('./helpers-paper-ui.mjs');
      await uiHelpers.withFakeBrowser(async (browser) => {
        const paper = uiHelpers.makePaper('p_t40_recover', 'T40 recover');
        const note = uiHelpers.makeSummaryNote('p_t40_recover', 'pn_t40', 't40 recover note');
        const initialLayout = {
          schema: 'paper-layout/1', paper: 'p_t40_recover',
          canvas: { x: 5, y: 6, zoom: 1.25 },
          notes: { pn_t40: { x: 2, y: 3, w: 6, h: 5, z: 1, open: true } },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        const puts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_t40_recover' && method === 'GET')
            return Promise.resolve(uiHelpers.mkRes({ paper, notes: [note], layout: initialLayout }));
          if (url === '/api/paper-library/papers/p_t40_recover/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            puts.push(body);
            return Promise.resolve(uiHelpers.mkRes({ error: '布局文件损坏', code: 'layout_corrupt' }, 422));
          }
          return Promise.resolve(uiHelpers.mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?t40-recover=' + Date.now());
        mod.openReader('p_t40_recover', 'pn_t40');
        await uiHelpers.drain(20);
        const readerEl = browser.dom.body._children.find(c => c.className === 'plr-overlay');
        if (!readerEl || readerEl.querySelector('#plrTitle').textContent !== 'T40 recover')
          throw new Error('T-40 恢复用例阅读器未打开');
        /* 关闭冲刷：PUT 被拒（422 不重试）；关闭后恢复快照必须保留 */
        await mod.closeReader();
        await uiHelpers.drain(6);
        eq(puts.length, 1);
        eq(puts[0].baseUpdatedAt, '2026-12-23T00:00:00.000Z');
        eq(puts[0].canvas, { x: 5, y: 6, zoom: 1.25 });
        const raw = browser.storage.getItem('lxp.plr.recover.p_t40_recover');
        if (!raw) throw new Error('布局保存失败后未写本地恢复快照');
        const snap = JSON.parse(raw);
        eq(snap.canvas, { x: 5, y: 6, zoom: 1.25 });
        eq(snap.notes, { pn_t40: { x: 2, y: 3, w: 6, h: 5, z: 1, open: true } });
        eq(snap.baseUpdatedAt, '2026-12-23T00:00:00.000Z');
        eq(Array.isArray(snap.unsavedLinks), true);
        eq(Array.isArray(snap.manualLinks), true);
        if (typeof snap.savedAt !== 'number') throw new Error('恢复快照缺 savedAt');
        /* 读取接口可还原同一份布局（重开时提示恢复的依据） */
        const { createLocalRecovery } = await import('../src/paper-local-recovery.js');
        const rec = createLocalRecovery({ storage: browser.storage });
        const readBack = rec.readSnapshot('p_t40_recover');
        eq(readBack.canvas, snap.canvas);
        eq(readBack.notes, snap.notes);
      });
    }
  });

  await ta('文献库：布局保存控制器安全状态阻塞写入（isBlocked）', async () => {
    const { createLayoutSaver } = await import('../src/paper-layout-save.js');
    let blocked = true;
    let puts = 0;
    const states = [];
    const saver = createLayoutSaver({
      put() {
        puts++;
        return Promise.resolve({ layout: { updatedAt: 'T2', canvas: { x: 0, y: 0, zoom: 1 }, notes: {} } });
      },
      isBlocked() { return blocked; },
      onState(t) { states.push(t); },
      onToast() {},
      setTimeout() { return 1; },
      clearTimeout() {},
      wait() { return Promise.resolve(); },
    });
    const ctx = {
      paperId: 'p_block', session: 1,
      layoutRef: { canvas: { x: 1, y: 2, zoom: 1.5 }, notes: { n1: { x: 1, y: 1, w: 2, h: 2, z: 1, open: true } }, updatedAt: 'T1' },
      snapshot() { return { canvas: { x: 1, y: 2, zoom: 1.5 }, notes: { n1: { x: 1, y: 1, w: 2, h: 2, z: 1, open: true } } }; },
      isActive() { return true; },
    };
    saver.schedule(ctx);
    await saver.saveNow(ctx, false);
    eq(puts, 0);
    if (!states.includes('安全状态：已停止写入')) throw new Error('布局保存未报告安全状态阻塞');
    blocked = false;
    await saver.saveNow(ctx, false);
    eq(puts, 1);
    blocked = true;
    await saver.close(ctx);
    eq(puts, 1);
  });

  await ta('文献库：前端 DOM 桩可执行回归（focusNoteId 保存布局/关闭冲刷/旧会话回调隔离）', async () => {
    function tick() { return new Promise(function (r) { setImmediate(r); }); }
    async function drain(n) { for (let i = 0; i < (n || 6); i++) await tick(); }
    function deferred() {
      let resolve, reject;
      const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
      return { promise: promise, resolve: resolve, reject: reject };
    }
    function mkRes(data, status) {
      const code = status || 200;
      return {
        ok: code >= 200 && code < 300, status: code,
        json: function () { return Promise.resolve(data); },
        text: function () { return Promise.resolve(JSON.stringify(data)); },
      };
    }
    const GLOBAL_KEYS = ['document', 'window', 'location', 'localStorage', 'fetch',
      'requestAnimationFrame', 'cancelAnimationFrame'];
    function saveGlobals() {
      const saved = {};
      for (const k of GLOBAL_KEYS) {
        saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
          ? { has: true, value: globalThis[k] } : { has: false };
      }
      return saved;
    }
    function restoreGlobals(saved) {
      for (const k of GLOBAL_KEYS) {
        if (saved[k].has) globalThis[k] = saved[k].value;
        else delete globalThis[k];
      }
    }
    function installFakeBrowser() {
      function makeClassList() {
        const set = new Set();
        return {
          add(c) { set.add(c); }, remove(c) { set.delete(c); },
          toggle(c, force) {
            if (force === undefined) { if (set.has(c)) set.delete(c); else set.add(c); }
            else if (force) set.add(c); else set.delete(c);
            return set.has(c);
          },
          contains(c) { return set.has(c); },
        };
      }
      function makeElement(tag) {
        const el = {
          tagName: String(tag || 'div').toUpperCase(),
          className: '', id: '', style: { setProperty() {} }, dataset: {}, hidden: false, disabled: false,
          value: '', textContent: '', parent: null, parentNode: null, parentElement: null, isConnected: true,
          _html: '', _children: [], _listeners: new Map(), _stubs: new Map(),
          classList: makeClassList(),
          get innerHTML() { return this._html; },
          set innerHTML(v) { this._html = String(v); this._children = []; this._stubs = new Map(); },
          appendChild(child) {
            child.parent = this; child.parentNode = this; child.parentElement = this;
            child.isConnected = true; this._children.push(child); return child;
          },
          remove() {
            this.isConnected = false;
            if (this.parent) {
              const i = this.parent._children.indexOf(this);
              if (i >= 0) this.parent._children.splice(i, 1);
              this.parent = null;
            }
            this.parentNode = null;
            this.parentElement = null;
          },
          addEventListener(type, fn) {
            if (!this._listeners.has(type)) this._listeners.set(type, []);
            this._listeners.get(type).push(fn);
          },
          removeEventListener(type, fn) {
            const a = this._listeners.get(type);
            if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
          },
          querySelector(sel) {
            if (!this._stubs.has(sel)) this._stubs.set(sel, makeElement('stub'));
            return this._stubs.get(sel);
          },
          querySelectorAll() { return []; },
          setAttribute() {}, getAttribute() { return ''; },
          getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
          focus() {}, select() {}, closest() { return null; }, contains() { return false; },
          setProperty() {}, getContext() { return {}; },
        };
        return el;
      }
      const docListeners = new Map();
      const body = makeElement('body');
      const doc = {
        body: body, activeElement: null,
        createElement(tag) {
          const el = makeElement(tag);
          el.ownerDocument = doc;
          return el;
        },
        addEventListener(type, fn) {
          if (!docListeners.has(type)) docListeners.set(type, []);
          docListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          const a = docListeners.get(type);
          if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
        },
        getElementById() { return null; },
        querySelector() { return null; },
        execCommand() { return false; },
      };
      const winListeners = new Map();
      const win = {
        addEventListener(type, fn) {
          if (!winListeners.has(type)) winListeners.set(type, []);
          winListeners.get(type).push(fn);
        },
        removeEventListener(type, fn) {
          const a = winListeners.get(type);
          if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
        },
        innerWidth: 1024, innerHeight: 768,
        getSelection() { return null; },
      };
      const saved = saveGlobals();
      globalThis.document = doc;
      globalThis.window = win;
      globalThis.location = { href: 'http://127.0.0.1/' };
      globalThis.localStorage = {
        getItem() { return null; }, setItem() {}, removeItem() {},
        key() { return null; }, clear() {}, length: 0,
      };
      let rafSeq = 0;
      globalThis.requestAnimationFrame = function () { return ++rafSeq; };
      globalThis.cancelAnimationFrame = function () {};
      function emitWin(type, ev) {
        const a = (winListeners.get(type) || []).slice();
        for (const fn of a) fn(ev || {});
        return a.length;
      }
      function emitDoc(type, ev) {
        const a = (docListeners.get(type) || []).slice();
        for (const fn of a) fn(ev || {});
        return a.length;
      }
      return {
        dom: { document: doc, window: win, body: body },
        emitWin: emitWin, emitDoc: emitDoc,
        restore() { restoreGlobals(saved); },
      };
    }
    function makePaper(id, title) {
      return {
        schema: 'paper/1', id: id, title: title, authors: [], year: null, venue: '',
        doi: '', url: 'https://example.com', abstract: '', tags: [], status: 'unread',
        pdfStatus: 'none', pdf: null, source: 'manual', sourceId: null,
        createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z', deleted: false,
      };
    }
    function makeSummaryNote(paperId, id, body) {
      return {
        schema: 'paper-note/1', id: id, paper: paperId, pdfId: null, type: 'paper-summary',
        anchor: null, tags: [], contextTaskId: null,
        createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z',
        deletedAt: null, body: body, contentHash: 'sha256:test-' + id,
      };
    }
    function findOverlay(dom, cls) {
      return dom.body._children.find(function (c) { return c.className === cls; });
    }
    async function waitFor(fn, label) {
      for (let i = 0; i < 40; i++) {
        if (fn()) return;
        await tick();
      }
      throw new Error('等待超时：' + label);
    }

    /* 1) 侧栏 focusNoteId 展开笔记 → 立即关闭也必须把布局保存下去 */
    {
      const b = installFakeBrowser();
      try {
        const paper = makePaper('p_focus', 'Focus paper');
        const note = makeSummaryNote('p_focus', 'pn_focus', 'focus note');
        let serverLayout = {
          schema: 'paper-layout/1', paper: 'p_focus',
          canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: '1970-01-01T00:00:00.000Z',
        };
        const puts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_focus' && method === 'GET')
            return Promise.resolve(mkRes({ paper: paper, notes: [note], layout: serverLayout }));
          if (url === '/api/paper-library/papers/p_focus/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            puts.push(body);
            serverLayout = {
              schema: 'paper-layout/1', paper: 'p_focus',
              canvas: body.canvas, notes: body.notes, updatedAt: '2026-12-23T00:00:01.000Z',
            };
            return Promise.resolve(mkRes({ layout: serverLayout }));
          }
          if (url === '/api/paper-library/papers/p_focus/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: serverLayout }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-focus=' + Date.now());
        mod.openReader('p_focus', 'pn_focus');
        let readerEl = null;
        await waitFor(function () {
          readerEl = findOverlay(b.dom, 'plr-overlay');
          return readerEl && readerEl.querySelector('#plrTitle').textContent === 'Focus paper';
        }, 'reader loaded');
        /* 不点保存、不等 500ms 防抖：直接关闭必须冲刷布局 */
        await mod.closeReader();
        await drain(4);
        eq(puts.length, 1);
        eq(puts[0].baseUpdatedAt, '1970-01-01T00:00:00.000Z');
        eq(!!(puts[0].notes && puts[0].notes.pn_focus && puts[0].notes.pn_focus.open), true);
        eq(b.dom.body._children.some(function (c) { return c.className === 'toast-wrap'; }), false);
      } finally { b.restore(); }
    }

    /* 2) 旧阅读器的关闭冲刷 409 不得把提示/状态打到新会话 */
    {
      const b = installFakeBrowser();
      try {
        const paperA = makePaper('p_a', 'Paper A');
        const noteA = makeSummaryNote('p_a', 'pn_a', 'note a');
        const paperB = makePaper('p_b', 'Paper B');
        let putA = null;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_a' && method === 'GET')
            return Promise.resolve(mkRes({
              paper: paperA, notes: [noteA],
              layout: { schema: 'paper-layout/1', paper: 'p_a', canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0' },
            }));
          if (url === '/api/paper-library/papers/p_b' && method === 'GET')
            return Promise.resolve(mkRes({
              paper: paperB, notes: [],
              layout: { schema: 'paper-layout/1', paper: 'p_b', canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0' },
            }));
          if (url === '/api/paper-library/papers/p_a/layout' && method === 'PUT') {
            putA = deferred();
            return putA.promise;
          }
          if (url === '/api/paper-library/papers/p_a/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0' } }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-stale=' + Date.now());
        mod.openReader('p_a', 'pn_a');
        let aEl = null;
        await waitFor(function () {
          aEl = findOverlay(b.dom, 'plr-overlay');
          return aEl && aEl.querySelector('#plrTitle').textContent === 'Paper A';
        }, 'reader A loaded');
        mod.openReader('p_b');               /* 关闭 A（触发 A 的布局冲刷）并打开 B */
        let bEl = null;
        await waitFor(function () {
          bEl = findOverlay(b.dom, 'plr-overlay');
          return bEl && bEl.querySelector('#plrTitle').textContent === 'Paper B';
        }, 'reader B loaded');
        await waitFor(function () { return !!putA; }, 'A flush PUT started');
        const err = new Error('conflict');
        err.status = 409; err.code = 'updated_at_mismatch'; err.serverVersion = { updatedAt: 'S9' };
        putA.reject(err);
        await drain(8);
        if (b.dom.body._children.some(function (c) { return c.className === 'toast-wrap'; }))
          throw new Error('旧会话布局冲突提示污染了新会话');
        eq(bEl.querySelector('#plrLayoutState').textContent, '');
        await mod.closeReader();
        await drain(3);
      } finally { b.restore(); }
    }

    /* 2b) A→B 切换的空窗（closeReader 已清空 layoutCtx，B 的 GET 尚未返回）旧冲刷 409 也不得弹 toast */
    {
      const b = installFakeBrowser();
      try {
        const paperA = makePaper('p_a', 'Paper A');
        const noteA = makeSummaryNote('p_a', 'pn_a', 'note a');
        const paperB = makePaper('p_b', 'Paper B');
        let putA = null;
        const getB = deferred();
        let getBStarted = false;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_a' && method === 'GET')
            return Promise.resolve(mkRes({
              paper: paperA, notes: [noteA],
              layout: { schema: 'paper-layout/1', paper: 'p_a', canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0' },
            }));
          if (url === '/api/paper-library/papers/p_b' && method === 'GET') {
            getBStarted = true;
            return getB.promise;
          }
          if (url === '/api/paper-library/papers/p_a/layout' && method === 'PUT') {
            putA = deferred();
            return putA.promise;
          }
          if (url === '/api/paper-library/papers/p_a/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0' } }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-stale-window=' + Date.now());
        mod.openReader('p_a', 'pn_a');
        let aEl = null;
        await waitFor(function () {
          aEl = findOverlay(b.dom, 'plr-overlay');
          return aEl && aEl.querySelector('#plrTitle').textContent === 'Paper A';
        }, 'reader A loaded');
        mod.openReader('p_b');               /* A 关闭冲刷；B 的 GET 挂起，layoutCtx 为空窗 */
        await waitFor(function () { return getBStarted && !!putA; }, 'B loading window');
        const err = new Error('conflict');
        err.status = 409; err.code = 'updated_at_mismatch'; err.serverVersion = { updatedAt: 'S9' };
        putA.reject(err);
        await drain(8);
        if (b.dom.body._children.some(function (c) { return c.className === 'toast-wrap'; }))
          throw new Error('A→B 加载空窗内旧冲刷 toast 污染了新会话');
        getB.resolve(mkRes({
          paper: paperB, notes: [],
          layout: { schema: 'paper-layout/1', paper: 'p_b', canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0' },
        }));
        let bEl = null;
        await waitFor(function () {
          bEl = findOverlay(b.dom, 'plr-overlay');
          return bEl && bEl.querySelector('#plrTitle').textContent === 'Paper B';
        }, 'reader B loaded after window');
        if (b.dom.body._children.some(function (c) { return c.className === 'toast-wrap'; }))
          throw new Error('加载完成后旧冲刷 toast 仍弹出');
        await mod.closeReader();
        await drain(3);
      } finally { b.restore(); }
    }

    /* 3) 新建论文写回调在旧浮层会话关闭/重开后不污染新会话 */
    {
      const b = installFakeBrowser();
      try {
        let postDeferred = null;
        let listGets = 0;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url.split('?')[0] === '/api/paper-library/papers' && method === 'GET') {
            listGets++;
            return Promise.resolve(mkRes({ papers: [], total: 0, count: 0 }));
          }
          if (url === '/api/paper-library/papers' && method === 'POST') {
            postDeferred = deferred();
            return postDeferred.promise;
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-library=' + Date.now());
        mod.openLibrary();
        await waitFor(function () { return listGets >= 1 && !!findOverlay(b.dom, 'plb-overlay'); }, 'library 1');
        const lib1 = findOverlay(b.dom, 'plb-overlay');
        lib1.querySelector('#plbNew').onclick();
        const side1 = lib1.querySelector('#plbSide');
        side1.querySelector('#plbTitle').value = 'Stale create';
        side1.querySelector('#plbCreate').onclick();
        await waitFor(function () { return !!postDeferred; }, 'POST create started');
        /* 关闭旧浮层并重开新会话，再让旧 POST 返回 */
        lib1.querySelector('#plbClose').onclick();
        mod.openLibrary();
        await waitFor(function () { return listGets >= 2 && !!findOverlay(b.dom, 'plb-overlay'); }, 'library 2');
        const getsBefore = listGets;
        const toastBefore = b.dom.body._children.filter(function (c) { return c.className === 'toast-wrap'; }).length;
        postDeferred.resolve(mkRes({ paper: { id: 'p_new', title: 'Stale create' } }, 201));
        await drain(8);
        eq(listGets, getsBefore);            /* 旧会话成功回调不应触发新会话列表刷新 */
        eq(b.dom.body._children.filter(function (c) { return c.className === 'toast-wrap'; }).length, toastBefore);
        const lib2 = findOverlay(b.dom, 'plb-overlay');
        lib2.querySelector('#plbClose').onclick();
        await drain(2);
      } finally { b.restore(); }
    }

    /* 4) 笔记正文含 2 万个嵌套引用 '>'：阅读器不抛 RangeError、不显示「打开论文失败」 */
    {
      const b = installFakeBrowser();
      try {
        const paper = makePaper('p_quote', 'Quote paper');
        const note = makeSummaryNote('p_quote', 'pn_quote', '>'.repeat(20000) + ' deep quote');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_quote',
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: { pn_quote: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_quote' && method === 'GET')
            return Promise.resolve(mkRes({ paper: paper, notes: [note], layout: layout }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-quote=' + Date.now());
        mod.openReader('p_quote');
        let readerEl = null;
        await waitFor(function () {
          readerEl = findOverlay(b.dom, 'plr-overlay');
          if (!readerEl) return false;
          return readerEl.querySelector('#plrTitle').textContent === 'Quote paper' &&
            readerEl.querySelector('#plrStickyLayer')._children.length === 1;
        }, 'quote reader rendered');
        await drain(4);
        const pdfBox = readerEl.querySelector('#plrPdf');
        if (/打开论文失败/.test(pdfBox.innerHTML || ''))
          throw new Error('深度引用笔记导致阅读器报错：' + String(pdfBox.innerHTML).slice(0, 120));
        if (b.dom.body._children.some(function (c) { return c.className === 'toast-wrap'; }))
          throw new Error('深度引用笔记阅读器弹出了错误提示');
        const card = readerEl.querySelector('#plrStickyLayer')._children[0];
        if (!/<blockquote>/.test(card._html || '')) throw new Error('深度引用笔记未渲染出引用块');
        if (!/deep quote/.test(card._html || '')) throw new Error('深度引用笔记正文丢失');
        await mod.closeReader();
        await drain(3);
      } finally { b.restore(); }
    }

    /* 5) 没有 layout 条目的笔记首次点纸团：直接展开便利贴并保存 open:true；再点可正常收起/展开 */
    {
      const b = installFakeBrowser();
      try {
        const paper = makePaper('p_ball', 'Ball paper');
        const note = makeSummaryNote('p_ball', 'pn_ball', 'ball note');
        let serverLayout = {
          schema: 'paper-layout/1', paper: 'p_ball',
          canvas: { x: 0, y: 0, zoom: 1 }, notes: {},
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        const puts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_ball' && method === 'GET')
            return Promise.resolve(mkRes({ paper: paper, notes: [note], layout: serverLayout }));
          if (url === '/api/paper-library/papers/p_ball/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            puts.push(body);
            serverLayout = {
              schema: 'paper-layout/1', paper: 'p_ball',
              canvas: body.canvas, notes: body.notes,
              updatedAt: '2026-12-23T00:00:01.000Z',
            };
            return Promise.resolve(mkRes({ layout: serverLayout }));
          }
          if (url === '/api/paper-library/papers/p_ball/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: serverLayout }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-ball-open=' + Date.now());
        mod.openReader('p_ball');
        const readerEl = findOverlay(b.dom, 'plr-overlay');
        const layer = readerEl.querySelector('#plrStickyLayer');
        const ballsBox = readerEl.querySelector('#plrBalls');
        const ball = {
          dataset: { note: 'pn_ball' },
          onclick: null,
          classList: (function () {
            const set = new Set();
            return {
              add(c) { set.add(c); }, remove(c) { set.delete(c); },
              toggle(c, force) {
                if (force === undefined) { if (set.has(c)) set.delete(c); else set.add(c); }
                else if (force) set.add(c); else set.delete(c);
                return set.has(c);
              },
              contains(c) { return set.has(c); },
            };
          })(),
        };
        /* renderBalls 走 box.querySelectorAll 绑 onclick；updateBallsActive 走 readerEl.querySelectorAll */
        ballsBox.querySelectorAll = function (sel) { return sel === '.plr-ball' ? [ball] : []; };
        readerEl.querySelectorAll = function (sel) { return sel === '.plr-ball' ? [ball] : []; };
        await waitFor(function () {
          return readerEl.querySelector('#plrTitle').textContent === 'Ball paper' && !!ball.onclick;
        }, 'ball reader loaded');
        eq(layer._children.length, 0);
        ball.onclick();
        await drain(2);
        eq(layer._children.length, 1);
        eq(ball.classList.contains('open'), true);
        ball.onclick();
        await drain(2);
        eq(layer._children.length, 0);
        eq(ball.classList.contains('open'), false);
        ball.onclick();
        await drain(2);
        eq(layer._children.length, 1);
        eq(ball.classList.contains('open'), true);
        await mod.closeReader();
        await drain(4);
        eq(puts.length >= 1, true);
        const saved = puts[puts.length - 1];
        if (!saved.notes || !saved.notes.pn_ball || saved.notes.pn_ball.open !== true)
          throw new Error('首次点击纸团未保存 open:true：' + JSON.stringify(saved.notes));
      } finally { b.restore(); }
    }

    /* 6) 便利贴收起按钮：隐藏便利贴并保存 open:false */
    {
      const b = installFakeBrowser();
      try {
        const paper = makePaper('p_collapse', 'Collapse paper');
        const note = makeSummaryNote('p_collapse', 'pn_collapse', 'collapse note');
        let serverLayout = {
          schema: 'paper-layout/1', paper: 'p_collapse',
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: { pn_collapse: { x: 2, y: 1, w: 6, h: 5, z: 1, open: true } },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        const puts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_collapse' && method === 'GET')
            return Promise.resolve(mkRes({ paper: paper, notes: [note], layout: serverLayout }));
          if (url === '/api/paper-library/papers/p_collapse/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            puts.push(body);
            serverLayout = {
              schema: 'paper-layout/1', paper: 'p_collapse',
              canvas: body.canvas, notes: body.notes,
              updatedAt: '2026-12-23T00:00:01.000Z',
            };
            return Promise.resolve(mkRes({ layout: serverLayout }));
          }
          if (url === '/api/paper-library/papers/p_collapse/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: serverLayout }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-sticky-close=' + Date.now());
        mod.openReader('p_collapse');
        let readerEl = null;
        await waitFor(function () {
          readerEl = findOverlay(b.dom, 'plr-overlay');
          return !!readerEl && readerEl.querySelector('#plrTitle').textContent === 'Collapse paper' &&
            readerEl.querySelector('#plrStickyLayer')._children.length === 1;
        }, 'collapse reader loaded');
        const layer = readerEl.querySelector('#plrStickyLayer');
        const card = layer._children[0];
        const closeBtn = card.querySelector('[data-act="close"]');
        if (!closeBtn || typeof closeBtn.onclick !== 'function')
          throw new Error('便利贴缺收起按钮 handler');
        closeBtn.onclick();
        await drain(2);
        eq(layer._children.length, 0);
        await mod.closeReader();
        await drain(4);
        eq(puts.length >= 1, true);
        const saved = puts[puts.length - 1];
        if (!saved.notes || !saved.notes.pn_collapse || saved.notes.pn_collapse.open !== false)
          throw new Error('收起便利贴未保存 open:false：' + JSON.stringify(saved.notes));
      } finally { b.restore(); }
    }

    /* 7) X-18 客户端安全状态：未捕获异常进入 safe、停止布局写入、人工确认复位不重放 */
    {
      const b = installFakeBrowser();
      const origErr = console.error;
      try {
        console.error = function () {};
        const paper = makePaper('p_safe', 'Safe paper');
        const note = makeSummaryNote('p_safe', 'pn_safe', 'safe note');
        Object.defineProperty(note, 'body', { get: function () { throw new Error('render boom'); } });
        const layout = {
          schema: 'paper-layout/1', paper: 'p_safe',
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: { pn_safe: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        const puts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_safe' && method === 'GET')
            return Promise.resolve(mkRes({ paper: paper, notes: [note], layout: layout }));
          if (url === '/api/paper-library/papers/p_safe/layout' && method === 'PUT') {
            puts.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ layout: layout }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-safe=' + Date.now());
        eq(mod.getSafeState().safe, false);
        mod.openReader('p_safe');
        await waitFor(function () { return mod.getSafeState().safe === true; }, 'client safe entered');
        const st = mod.getSafeState();
        eq(st.state, 'safe');
        eq(st.code, 'safe_state');
        eq(st.hasDraft, true);
        if (!/未枚举异常/.test(st.reason || '')) throw new Error('safe 原因不对：' + st.reason);
        const banner = b.dom.body._children.find(function (c) { return c.className === 'plr-safe'; });
        if (!banner) throw new Error('安全状态未显示提示条');
        /* 复位前关闭阅读器不冲刷布局 PUT（停止写入） */
        await mod.closeReader();
        await drain(4);
        eq(puts.length, 0);
        eq(mod.resetSafeState(false), false);
        eq(mod.getSafeState().safe, true);
        eq(mod.resetSafeState(true), true);
        eq(mod.getSafeState().safe, false);
        await drain(2);
        if (b.dom.body._children.some(function (c) { return c.className === 'plr-safe'; }))
          throw new Error('复位后安全提示条未移除');
        eq(puts.length, 0);
      } finally {
        console.error = origErr;
        b.restore();
      }
    }

    /* 8) T-10 无文本层 PDF：标 no-text-layer；页级/区域锚点仍可渲染与定位 */
    {
      const b = installFakeBrowser();
      try {
        const { createPdfReader } = await import('../src/pdf-reader.js?dom-t10=' + Date.now());
        const container = b.dom.document.createElement('div');
        container.clientWidth = 800;
        const ready = [];
        let fallbackCalls = 0;
        const fakeDoc = {
          numPages: 2,
          getPage: function () {
            return Promise.resolve({
              getViewport: function (o) {
                const sc = o && o.scale ? o.scale : 1;
                return { width: 600 * sc, height: 800 * sc };
              },
              render: function () { return { promise: Promise.resolve(), cancel: function () {} }; },
              streamTextContent: null,
            });
          },
          destroy: function () {},
        };
        const fakePdfjs = {
          GlobalWorkerOptions: {},
          getDocument: function () { return { promise: Promise.resolve(fakeDoc), destroy: function () {} }; },
        };
        const reader = createPdfReader({
          container: container,
          url: '/api/paper-library/pdfs/sha256:' + 'a'.repeat(64),
          headers: {},
          pdfjsLib: fakePdfjs,
          onFallback: function () { fallbackCalls++; },
          onReady: function (info) { ready.push(info); },
        });
        const scrollEl = container._children.find(function (c) { return c.className === 'plr-pdf-scroll'; });
        if (!scrollEl) throw new Error('PDF 未创建滚动容器');
        await waitFor(function () {
          return !!scrollEl._children.find(function (c) {
            return c.className === 'plr-page-box' && c.dataset.rendered === '1';
          });
        }, 'no-text-layer page rendered');
        const boxes = scrollEl._children.filter(function (c) { return c.className === 'plr-page-box'; });
        eq(boxes.length, 2);
        eq(boxes[0].classList.contains('no-text-layer'), true);
        if (!ready.some(function (x) { return x && x.numPages === 2 && x.fallback === false; }))
          throw new Error('onReady 未报告 2 页非降级渲染：' + JSON.stringify(ready));
        eq(fallbackCalls, 0);
        eq(reader.isFallback(), false);
        reader.setAnchors([
          { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], active: true, title: 'q', label: '1' },
          { page: 1, rects: [], active: false, title: 'p', label: '1' },
        ]);
        const layer = boxes[0].querySelector('.plr-anchor-layer');
        const classes = layer._children.map(function (c) { return c.className; });
        if (!classes.some(function (c) { return /plr-anchor-rect active/.test(c); }))
          throw new Error('无文本层时区域锚点高亮未渲染：' + JSON.stringify(classes));
        if (!classes.some(function (c) { return /plr-anchor-page/.test(c); }))
          throw new Error('无文本层时页级锚点未渲染：' + JSON.stringify(classes));
        const pt = reader.getAnchorPoint({ page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] });
        if (!pt || typeof pt.x !== 'number' || typeof pt.y !== 'number')
          throw new Error('无文本层时锚点定位不可用：' + JSON.stringify(pt));
        reader.destroy();
        await drain(3);
      } finally { b.restore(); }
    }

    /* 9) T-11 Worker 失败：降级打开 PDF 文件（鉴权 fetch→blob），页级锚点仍可用 */
    {
      const b = installFakeBrowser();
      const hadCreate = Object.prototype.hasOwnProperty.call(URL, 'createObjectURL');
      const savedCreate = URL.createObjectURL;
      const hadRevoke = Object.prototype.hasOwnProperty.call(URL, 'revokeObjectURL');
      const savedRevoke = URL.revokeObjectURL;
      try {
        URL.createObjectURL = function () { return 'blob:lxp-test-pdf'; };
        URL.revokeObjectURL = function () {};
        const { createPdfReader } = await import('../src/pdf-reader.js?dom-t11=' + Date.now());
        const container = b.dom.document.createElement('div');
        container.clientWidth = 800;
        const fetches = [];
        globalThis.fetch = function (url, init) {
          fetches.push({ url: String(url), init: init || {} });
          return Promise.resolve({
            ok: true, status: 200,
            blob: function () { return Promise.resolve(new Blob(['%PDF-1.4'])); },
          });
        };
        let fallbackCalls = 0;
        const ready = [];
        const fakePdfjs = {
          GlobalWorkerOptions: {},
          getDocument: function () {
            return {
              promise: Promise.reject(new Error('Setting up fake worker failed')),
              destroy: function () {},
            };
          },
        };
        const url = '/api/paper-library/pdfs/sha256:' + 'b'.repeat(64);
        const reader = createPdfReader({
          container: container,
          url: url,
          headers: { Authorization: 'Bearer test-token' },
          pdfjsLib: fakePdfjs,
          onFallback: function () { fallbackCalls++; },
          onReady: function (info) { ready.push(info); },
        });
        await waitFor(function () {
          return fallbackCalls === 1 && reader.isFallback() &&
            container._children.some(function (c) {
              return c.tagName === 'IFRAME' && String(c.src || '').startsWith('blob:lxp-test-pdf');
            });
        }, 'worker failure fallback');
        if (!ready.some(function (x) { return x && x.fallback === true; }))
          throw new Error('Worker 失败未回调降级就绪：' + JSON.stringify(ready));
        eq(fetches.length, 1);
        eq(fetches[0].url, url);
        if (!fetches[0].init.headers || fetches[0].init.headers.Authorization !== 'Bearer test-token')
          throw new Error('降级 blob 拉取未带鉴权头');
        const pt = reader.getAnchorPoint({ page: 1 });
        if (!pt || typeof pt.x !== 'number') throw new Error('降级模式页级锚点不可用');
        reader.destroy();
        await drain(2);
      } finally {
        if (hadCreate) URL.createObjectURL = savedCreate; else delete URL.createObjectURL;
        if (hadRevoke) URL.revokeObjectURL = savedRevoke; else delete URL.revokeObjectURL;
        b.restore();
      }
    }

    /* 10) 跨页选区拒绝：不静默生成 quote 与 page/rects 不匹配的锚点，并提示 */
    {
      const b = installFakeBrowser();
      try {
        const { createPdfReader } = await import('../src/pdf-reader.js?dom-crosspage=' + Date.now());
        const container = b.dom.document.createElement('div');
        container.clientWidth = 800;
        const selections = [];
        const rejects = [];
        const fakeDoc = {
          numPages: 2,
          getPage: function () {
            return Promise.resolve({
              getViewport: function (o) {
                const sc = o && o.scale ? o.scale : 1;
                return { width: 600 * sc, height: 800 * sc };
              },
              render: function () { return { promise: Promise.resolve(), cancel: function () {} }; },
              streamTextContent: null,
            });
          },
          destroy: function () {},
        };
        const fakePdfjs = {
          GlobalWorkerOptions: {},
          getDocument: function () { return { promise: Promise.resolve(fakeDoc), destroy: function () {} }; },
        };
        const reader = createPdfReader({
          container: container,
          url: '/api/paper-library/pdfs/sha256:' + 'c'.repeat(64),
          headers: {},
          pdfjsLib: fakePdfjs,
          onSelection: function (s) { selections.push(s); },
          onSelectionReject: function (e) { rejects.push(e); },
        });
        const scrollEl = container._children.find(function (c) { return c.className === 'plr-pdf-scroll'; });
        await waitFor(function () {
          return !!scrollEl._children.find(function (c) {
            return c.className === 'plr-page-box' && c.dataset.rendered === '1';
          });
        }, 'crosspage pages rendered');
        const boxes = scrollEl._children.filter(function (c) { return c.className === 'plr-page-box'; });
        eq(boxes.length, 2);
        boxes[0].getBoundingClientRect = function () {
          return { left: 0, top: 0, right: 600, bottom: 800, width: 600, height: 800 };
        };
        boxes[1].getBoundingClientRect = function () {
          return { left: 0, top: 820, right: 600, bottom: 1620, width: 600, height: 800 };
        };
        container.contains = function (node) { return node === container || boxes.indexOf(node) >= 0; };
        const pageNode = function (box) {
          return { nodeType: 1, closest: function (sel) { return sel === '.plr-page-box' ? box : null; } };
        };
        const node1 = pageNode(boxes[0]);
        const node2 = pageNode(boxes[1]);
        const outside = { nodeType: 1, closest: function () { return null; } };
        window.getSelection = function () { return currentSel; };
        let currentSel = null;
        const page1Rect = { left: 10, top: 10, right: 100, bottom: 20, width: 90, height: 10 };
        function selectWith(startNode, endNode, text) {
          currentSel = {
            isCollapsed: false, rangeCount: 1,
            getRangeAt: function () {
              return {
                startContainer: startNode, endContainer: endNode,
                getClientRects: function () { return [page1Rect]; },
                getBoundingClientRect: function () { return page1Rect; },
              };
            },
            toString: function () { return text; },
          };
        }
        function fireMouseUp() {
          const n = b.emitDoc('mouseup', { target: { closest: function () { return null; } } });
          if (!n) throw new Error('pdf-reader 未注册 mouseup 监听');
        }
        /* 同页选区正常生成锚点 */
        selectWith(node1, node1, 'line one');
        fireMouseUp();
        eq(selections.length, 1);
        eq(selections[0].page, 1);
        eq(selections[0].quote, 'line one');
        if (!Array.isArray(selections[0].rects) || selections[0].rects.length !== 1)
          throw new Error('同页选区未生成 rects：' + JSON.stringify(selections[0]));
        eq(rejects.length, 0);
        /* 跨页选区：拒绝并提示，清空 pending selection，不生成 page/quote 不匹配锚点 */
        selectWith(node1, node2, 'cross page quote');
        fireMouseUp();
        eq(rejects.length, 1);
        eq(rejects[0].code, 'cross_page');
        if (!/跨页/.test(rejects[0].message || '')) throw new Error('跨页提示缺说明：' + rejects[0].message);
        eq(selections[selections.length - 1], null);
        /* 终点落到页外同样拒绝 */
        selectWith(node1, outside, 'outside page quote');
        fireMouseUp();
        eq(rejects.length, 2);
        eq(rejects[1].code, 'cross_page');
        eq(selections[selections.length - 1], null);
        reader.destroy();
        await drain(2);
      } finally { b.restore(); }
    }

    /* 11) 便利贴编辑中的未保存草稿：收起/删除/切换/关闭前确认，保存成功不丢稿 */
    {
      const b = installFakeBrowser();
      const hadConfirm = Object.prototype.hasOwnProperty.call(globalThis, 'confirm');
      const origConfirm = globalThis.confirm;
      let confirmAnswer = false, confirmCalls = 0;
      try {
        globalThis.confirm = function () { confirmCalls++; return confirmAnswer; };
        const paper = makePaper('p_sticky', 'Sticky paper');
        const noteA = makeSummaryNote('p_sticky', 'pn_a', 'alpha body');
        const noteB = makeSummaryNote('p_sticky', 'pn_b', 'beta body');
        let serverLayout = {
          schema: 'paper-layout/1', paper: 'p_sticky',
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_b: { x: 8, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        const patchBodies = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_sticky' && method === 'GET')
            return Promise.resolve(mkRes({ paper: paper, notes: [noteA, noteB], layout: serverLayout }));
          if (url === '/api/paper-library/notes/pn_a' && method === 'PATCH') {
            const body = JSON.parse(init.body);
            patchBodies.push(body);
            const updated = Object.assign({}, noteA, {
              body: body.body, updatedAt: '2026-12-23T00:00:02.000Z', contentHash: 'sha256:updated',
            });
            return Promise.resolve(mkRes({ note: updated }));
          }
          if (url === '/api/paper-library/papers/p_sticky/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            serverLayout = {
              schema: 'paper-layout/1', paper: 'p_sticky',
              canvas: body.canvas, notes: body.notes, updatedAt: '2026-12-23T00:00:01.000Z',
            };
            return Promise.resolve(mkRes({ layout: serverLayout }));
          }
          if (url === '/api/paper-library/papers/p_sticky/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: serverLayout }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-sticky-draft=' + Date.now());
        mod.openReader('p_sticky');
        let readerEl = null;
        await waitFor(function () {
          readerEl = findOverlay(b.dom, 'plr-overlay');
          return !!readerEl && readerEl.querySelector('#plrStickyLayer')._children.length === 2;
        }, 'sticky draft reader loaded');
        const layer = readerEl.querySelector('#plrStickyLayer');
        function cardOf(id) {
          return layer._children.find(function (c) { return c.dataset.note === id; });
        }
        const cardA = cardOf('pn_a');
        cardA.querySelector('[data-act="edit"]').onclick();
        const bodyA = cardA.querySelector('.plr-sticky-body');
        const editor = bodyA._children[0];
        const ta = editor._children[0];
        eq(ta.value, 'alpha body');
        ta.value = 'alpha draft';
        /* 再次点同一张的 ✎：保留当前草稿 */
        cardA.querySelector('[data-act="edit"]').onclick();
        eq(confirmCalls, 0);
        if (bodyA._children[0] !== editor) throw new Error('再次编辑丢弃了已有编辑器');
        eq(ta.value, 'alpha draft');
        /* 收起另一张便利贴：取消丢弃确认 → 不收起、草稿仍在 */
        cardOf('pn_b').querySelector('[data-act="close"]').onclick();
        eq(confirmCalls, 1);
        eq(layer._children.length, 2);
        if (bodyA._children[0] !== editor) throw new Error('收起另一条便利贴丢弃了草稿编辑器');
        eq(ta.value, 'alpha draft');
        /* 编辑另一张便利贴：取消丢弃确认 → 不切换 */
        cardOf('pn_b').querySelector('[data-act="edit"]').onclick();
        eq(confirmCalls, 2);
        if (bodyA._children[0] !== editor) throw new Error('切换编辑丢弃了当前草稿编辑器');
        /* 删除另一张便利贴：取消丢弃确认 → 不删除、草稿仍在 */
        cardOf('pn_b').querySelector('[data-act="del"]').onclick();
        eq(confirmCalls, 3);
        if (bodyA._children[0] !== editor) throw new Error('删除另一条便利贴丢弃了草稿编辑器');
        /* 关闭/切换阅读器：取消丢弃确认 → 阅读器保持打开、草稿保留 */
        await mod.closeReader();
        await drain(2);
        eq(confirmCalls, 4);
        if (!findOverlay(b.dom, 'plr-overlay')) throw new Error('取消丢弃草稿后阅读器仍被关闭');
        if (bodyA._children[0] !== editor) throw new Error('关闭阅读器取消丢弃后草稿编辑器丢失');
        mod.openReader('p_other');
        await drain(2);
        eq(confirmCalls, 5);
        if (!findOverlay(b.dom, 'plr-overlay')) throw new Error('切换论文取消丢弃后阅读器被关闭');
        if (bodyA._children[0] !== editor) throw new Error('切换论文取消丢弃后草稿编辑器丢失');
        /* 保存：正常保存不弹丢弃确认，保存成功后编辑器收起并刷新正文 */
        editor._children[2]._children[0].onclick();
        await waitFor(function () { return patchBodies.length === 1; }, 'sticky save PATCH');
        await drain(4);
        eq(confirmCalls, 5);
        eq(patchBodies[0].body, 'alpha draft');
        const newLayer = readerEl.querySelector('#plrStickyLayer');
        const newCardA = newLayer._children.find(function (c) { return c.dataset.note === 'pn_a'; });
        if (!newCardA) throw new Error('保存后便利贴未重建');
        if (!/alpha draft/.test(newCardA._html || '')) throw new Error('保存后正文未刷新：' + newCardA._html);
        /* 再次编辑后确认丢弃：关闭阅读器并移出浮层 */
        newCardA.querySelector('[data-act="edit"]').onclick();
        const body2 = newCardA.querySelector('.plr-sticky-body');
        const ta2 = body2._children[0]._children[0];
        ta2.value = 'draft to discard';
        confirmAnswer = true;
        await mod.closeReader();
        await drain(3);
        eq(confirmCalls, 6);
        if (findOverlay(b.dom, 'plr-overlay')) throw new Error('确认丢弃后阅读器未关闭');
      } finally {
        if (hadConfirm) globalThis.confirm = origConfirm; else delete globalThis.confirm;
        b.restore();
      }
    }

    /* 12) X-18 全局监听：window.error / unhandledrejection 进入 safe；应用层 409 rejection 不进入 */
    {
      const b = installFakeBrowser();
      const origErr = console.error;
      try {
        console.error = function () {};
        const paper = makePaper('p_globalsafe', 'Global safe');
        const note = makeSummaryNote('p_globalsafe', 'pn_g', 'global safe body');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_globalsafe',
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: { pn_g: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        const puts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_globalsafe' && method === 'GET')
            return Promise.resolve(mkRes({ paper: paper, notes: [note], layout: layout }));
          if (url === '/api/paper-library/papers/p_globalsafe/layout' && method === 'PUT') {
            puts.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ layout: layout }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-globalsafe=' + Date.now());
        mod.openReader('p_globalsafe');
        let readerEl = null;
        await waitFor(function () {
          readerEl = findOverlay(b.dom, 'plr-overlay');
          return !!readerEl && readerEl.querySelector('#plrTitle').textContent === 'Global safe';
        }, 'global safe reader loaded');
        const errCount = b.emitWin('error', {
          error: new Error('global boom F:\\\\secret\\\\x'), message: 'global boom',
        });
        if (!errCount) throw new Error('window.error 全局监听未安装');
        let st = mod.getSafeState();
        eq(st.safe, true);
        eq(st.state, 'safe');
        eq(st.code, 'safe_state');
        eq(st.context.phase, 'window.error');
        eq(st.context.trigger, 'unhandled_error');
        if (/global boom|secret|F:/.test(st.reason || '')) throw new Error('window.error safe 原因泄露细节：' + st.reason);
        eq(b.dom.body._children.filter(function (c) { return c.className === 'plr-safe'; }).length, 1);
        /* safe 后停止写入：手动保存布局不发 PUT */
        readerEl.querySelector('#plrSaveLayout').onclick();
        await drain(4);
        eq(puts.length, 0);
        eq(mod.resetSafeState(true), true);
        eq(mod.getSafeState().safe, false);
        /* unhandledrejection 进入 safe */
        const rejCount = b.emitWin('unhandledrejection', { reason: new Error('rejection boom F:\\\\secret') });
        if (!rejCount) throw new Error('unhandledrejection 全局监听未安装');
        st = mod.getSafeState();
        eq(st.safe, true);
        eq(st.state, 'safe');
        eq(st.context.phase, 'unhandledrejection');
        eq(st.context.trigger, 'unhandled_rejection');
        if (/rejection boom|secret|F:/.test(st.reason || '')) throw new Error('unhandledrejection safe 原因泄露细节：' + st.reason);
        eq(mod.resetSafeState(true), true);
        /* 应用层带 status 的 rejection（如 409 冲突）已有错误态，不进入 safe */
        b.emitWin('unhandledrejection', { reason: Object.assign(new Error('conflict'), { status: 409 }) });
        eq(mod.getSafeState().safe, false);
        await mod.closeReader();
        await drain(3);
      } finally {
        console.error = origErr;
        b.restore();
      }
    }

    /* 13) 关闭阅读器后文献库侧栏自动刷新笔记计数/列表（0→1→2，不依赖重新点列表项） */
    {
      const b = installFakeBrowser();
      try {
        const paper = makePaper('p_stale', 'Stale paper');
        const notes = [];
        let paperGets = 0;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url.split('?')[0] === '/api/paper-library/papers' && method === 'GET')
            return Promise.resolve(mkRes({ papers: [paper], total: 1, count: 1 }));
          if (url === '/api/paper-library/papers/p_stale' && method === 'GET') {
            paperGets++;
            return Promise.resolve(mkRes({ paper: paper, notes: notes.slice(), layout: null }));
          }
          if (url === '/api/paper-library/papers/p_stale/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0' } }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-sidebar-refresh=' + Date.now());
        mod.openLibrary();
        const lib = findOverlay(b.dom, 'plb-overlay');
        if (!lib) throw new Error('文献库浮层未创建');
        const list = lib.querySelector('#plbList');
        const side = lib.querySelector('#plbSide');
        const itemBtn = {
          dataset: { id: 'p_stale' },
          classList: { add: function () {}, remove: function () {} },
          onclick: null,
        };
        list.querySelectorAll = function (sel) { return sel === '.plb-item' ? [itemBtn] : []; };
        await waitFor(function () {
          return /Stale paper/.test(list._html || '') && typeof itemBtn.onclick === 'function';
        }, 'library list rendered');
        itemBtn.onclick();
        await waitFor(function () { return /笔记：0 条/.test(side._html || ''); }, 'sidebar initial 0 notes');
        if (!/还没有笔记/.test(side._html || '')) throw new Error('侧栏初始缺空笔记列表');
        const openReaderFromSide = function () {
          const btn = side.querySelector('#plbOpen');
          if (!btn || typeof btn.onclick !== 'function') throw new Error('侧栏缺打开阅读按钮');
          btn.onclick();
        };
        /* 第一次：阅读器里新增 1 条笔记后关闭（走 × 按钮真实路径） */
        openReaderFromSide();
        let readerEl = null;
        await waitFor(function () {
          readerEl = findOverlay(b.dom, 'plr-overlay');
          return !!readerEl && readerEl.querySelector('#plrTitle').textContent === 'Stale paper';
        }, 'reader opened 1');
        notes.push(makeSummaryNote('p_stale', 'pn_new1', 'new body 1'));
        readerEl.querySelector('#plrClose').onclick();
        await waitFor(function () { return /笔记：1 条/.test(side._html || ''); }, 'sidebar refresh to 1');
        if (!/data-nid="pn_new1"/.test(side._html || '')) throw new Error('关闭阅读器后侧栏缺新笔记条目');
        if (findOverlay(b.dom, 'plr-overlay')) throw new Error('关闭后阅读器浮层仍在');
        /* 第二次：再加 1 条后关闭（走导出的 closeReader） */
        openReaderFromSide();
        await waitFor(function () {
          readerEl = findOverlay(b.dom, 'plr-overlay');
          return !!readerEl && readerEl.querySelector('#plrTitle').textContent === 'Stale paper';
        }, 'reader opened 2');
        notes.push(makeSummaryNote('p_stale', 'pn_new2', 'new body 2'));
        await mod.closeReader();
        await waitFor(function () { return /笔记：2 条/.test(side._html || ''); }, 'sidebar refresh to 2');
        if (!/data-nid="pn_new1"/.test(side._html || '') || !/data-nid="pn_new2"/.test(side._html || ''))
          throw new Error('关闭阅读器后侧栏缺新笔记列表：' + side._html);
        if (paperGets < 5) throw new Error('关闭阅读器未重新拉取侧栏论文数据，paperGets=' + paperGets);
        /* 取消丢弃便利贴草稿导致关闭被中止时不应刷新/清掉侧栏 */
        const getsBefore = paperGets;
        await mod.closeReader();
        await drain(3);
        eq(paperGets, getsBefore);
      } finally { b.restore(); }
    }

    /* 14) 无改动编辑器切到另一张便利贴：旧编辑器 DOM 必须清掉，不留不受 stickyEdit 追踪的 textarea */
    {
      const b = installFakeBrowser();
      const hadConfirm = Object.prototype.hasOwnProperty.call(globalThis, 'confirm');
      const origConfirm = globalThis.confirm;
      let confirmCalls = 0;
      try {
        globalThis.confirm = function () { confirmCalls++; return false; };
        const paper = makePaper('p_clean', 'Clean switch paper');
        const noteA = makeSummaryNote('p_clean', 'pn_ca', 'alpha body');
        const noteB = makeSummaryNote('p_clean', 'pn_cb', 'beta body');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_clean',
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_ca: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_cb: { x: 8, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_clean' && method === 'GET')
            return Promise.resolve(mkRes({ paper: paper, notes: [noteA, noteB], layout: layout }));
          if (url === '/api/paper-library/papers/p_clean/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: layout }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-sticky-clean-switch=' + Date.now());
        mod.openReader('p_clean');
        let readerEl = null;
        await waitFor(function () {
          readerEl = findOverlay(b.dom, 'plr-overlay');
          return !!readerEl && readerEl.querySelector('#plrStickyLayer')._children.length === 2;
        }, 'clean switch reader loaded');
        const layer = readerEl.querySelector('#plrStickyLayer');
        const cardOf = function (id) {
          return layer._children.find(function (c) { return c.dataset.note === id; });
        };
        const cardA = cardOf('pn_ca');
        const cardB = cardOf('pn_cb');
        cardA.querySelector('[data-act="edit"]').onclick();
        const bodyA = cardA.querySelector('.plr-sticky-body');
        const editorA = bodyA._children[0];
        const taA = editorA._children[0];
        eq(taA.value, 'alpha body');
        if (!bodyA.classList.contains('editing')) throw new Error('打开编辑器未标记 editing');
        /* A 无改动 → 切到 B：不应确认，也不应留下 A 的旧 textarea */
        cardB.querySelector('[data-act="edit"]').onclick();
        const bodyB = cardB.querySelector('.plr-sticky-body');
        const editorB = bodyB._children[0];
        const taB = editorB._children[0];
        eq(confirmCalls, 0);
        eq(bodyA._children.length, 0);
        eq(bodyA.classList.contains('editing'), false);
        eq(bodyB._children.length, 1);
        eq(taB.value, 'beta body');
        /* 旧 textarea 引用即使被写入也不再挂在 DOM 上；再点旧卡片 ✎ 重建原始正文，不静默丢可见草稿 */
        taA.value = 'ghost input';
        if (bodyA._children.indexOf(editorA) >= 0) throw new Error('旧编辑器仍留在卡片 DOM');
        cardA.querySelector('[data-act="edit"]').onclick();
        eq(confirmCalls, 0);
        eq(bodyB._children.length, 0);
        eq(bodyB.classList.contains('editing'), false);
        eq(bodyA._children.length, 1);
        if (bodyA._children[0]._children[0].value !== 'alpha body')
          throw new Error('无改动切换后旧编辑器草稿污染了正文');
        /* 关闭阅读器时已无失联编辑器，正常关闭且不弹丢弃确认 */
        await mod.closeReader();
        await drain(3);
        eq(confirmCalls, 0);
        if (findOverlay(b.dom, 'plr-overlay')) throw new Error('无草稿时关闭阅读器失败');
      } finally {
        if (hadConfirm) globalThis.confirm = origConfirm; else delete globalThis.confirm;
        b.restore();
      }
    }

    /* 15) X-18 人工确认复位：先调服务端 POST /safe/reset（authHeaders + confirm），成功后才清本地状态 */
    {
      const b = installFakeBrowser();
      const origErr = console.error;
      try {
        console.error = function () {};
        globalThis.localStorage.getItem = function (k) { return k === 'lxp_token' ? 'tok-reset' : null; };
        const resetCalls = [];
        let failNext = true;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/safe/reset' && method === 'POST') {
            resetCalls.push({
              method: method,
              headers: init.headers || {},
              body: JSON.parse(init.body || '{}'),
            });
            if (failNext) return Promise.resolve(mkRes({ error: '磁盘错误', code: 'safe_state' }, 503));
            return Promise.resolve(mkRes({ ok: true, safe: false, state: 'ready' }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-safe-reset=' + Date.now());
        mod.enterSafeState('manual_test', new Error('boom safe reset'), { phase: 'test' });
        eq(mod.getSafeState().safe, true);
        let banner = b.dom.body._children.find(function (c) { return c.className === 'plr-safe'; });
        if (!banner) throw new Error('enterSafeState 未显示安全提示条');
        /* 服务端失败：请求带鉴权头与 confirm:true，本地保持 safe 且提示条不消失 */
        const resetBtn1 = banner.querySelector('[data-safe="reset"]');
        if (!resetBtn1 || typeof resetBtn1.onclick !== 'function')
          throw new Error('安全提示条缺复位按钮 handler');
        resetBtn1.onclick();
        await waitFor(function () { return resetCalls.length === 1; }, 'safe reset POST failure path');
        await drain(2);
        eq(resetCalls[0].method, 'POST');
        eq(resetCalls[0].headers.Authorization, 'Bearer tok-reset');
        if (!resetCalls[0].headers['Content-Type']) throw new Error('safe reset 缺 Content-Type');
        eq(resetCalls[0].body.confirm, true);
        eq(mod.getSafeState().safe, true);
        if (!b.dom.body._children.some(function (c) { return c.className === 'plr-safe'; }))
          throw new Error('服务端复位失败后本地提示条被错误移除');
        /* 服务端成功：清本地 safe 状态、移除提示条 */
        failNext = false;
        banner.querySelector('[data-safe="reset"]').onclick();
        await waitFor(function () {
          return resetCalls.length === 2 && mod.getSafeState().safe === false;
        }, 'safe reset POST success path');
        eq(mod.getSafeState().safe, false);
        await drain(2);
        if (b.dom.body._children.some(function (c) { return c.className === 'plr-safe'; }))
          throw new Error('服务端复位成功后提示条未移除');
      } finally {
        console.error = origErr;
        b.restore();
      }
    }

    /* 16) 文献库列表分页：请求带 limit=100，按 nextCursor 加载更多，显示总数/是否还有更多 */
    {
      const b = installFakeBrowser();
      try {
        const all = [];
        for (let i = 0; i < 250; i++) all.push(makePaper('p_page_' + i, 'Paginated paper ' + i));
        const reqs = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url.split('?')[0] === '/api/paper-library/papers' && method === 'GET') {
            const u = new URL(url, 'http://127.0.0.1');
            const limit = Number(u.searchParams.get('limit'));
            const cursor = u.searchParams.get('cursor');
            reqs.push({ limit: limit, cursor: cursor, q: u.searchParams.get('q') });
            let start = 0;
            if (cursor === 'cur-100') start = 100;
            else if (cursor === 'cur-200') start = 200;
            const page = all.slice(start, Math.min(all.length, start + limit));
            const nextStart = start + page.length;
            const body = { papers: page, total: all.length, count: page.length };
            if (nextStart < all.length) body.nextCursor = 'cur-' + nextStart;
            return Promise.resolve(mkRes(body));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?dom-pagination=' + Date.now());
        mod.openLibrary();
        const lib = findOverlay(b.dom, 'plb-overlay');
        const list = lib.querySelector('#plbList');
        await waitFor(function () {
          return reqs.length === 1 && /Paginated paper 99/.test(list._html || '');
        }, 'library first page');
        eq(reqs[0].limit, 100);
        eq(reqs[0].cursor, null);
        if (!/data-total="250"/.test(list._html) || !/data-has-more="1"/.test(list._html) ||
            !/共 250 篇/.test(list._html) || !/加载更多/.test(list._html))
          throw new Error('列表首屏未显示总数/还有更多/加载更多：' + list._html.slice(0, 400));
        let moreBtn = list.querySelector('#plbMore');
        if (!moreBtn || typeof moreBtn.onclick !== 'function')
          throw new Error('列表缺加载更多按钮 handler');
        moreBtn.onclick();
        await waitFor(function () {
          return reqs.length === 2 && /data-loaded="200"/.test(list._html || '');
        }, 'library second page');
        eq(reqs[1].limit, 100);
        eq(reqs[1].cursor, 'cur-100');
        if (!/data-total="250"/.test(list._html) || !/data-has-more="1"/.test(list._html) ||
            !/Paginated paper 0/.test(list._html) || !/Paginated paper 199/.test(list._html))
          throw new Error('加载第二页后列表未追加/计数不对');
        moreBtn = list.querySelector('#plbMore');
        if (!moreBtn || typeof moreBtn.onclick !== 'function')
          throw new Error('第二页后缺加载更多按钮 handler');
        moreBtn.onclick();
        await waitFor(function () {
          return reqs.length === 3 && /data-loaded="250"/.test(list._html || '');
        }, 'library third page');
        eq(reqs[2].limit, 100);
        eq(reqs[2].cursor, 'cur-200');
        if (!/data-has-more="0"/.test(list._html) || !/已显示全部/.test(list._html) ||
            /加载更多/.test(list._html) || /id="plbMore"/.test(list._html))
          throw new Error('最后一页仍显示还有更多/加载更多：' + list._html.slice(-300));
        eq((list._html.match(/class="plb-item"/g) || []).length, 250);
        if (!/Paginated paper 0/.test(list._html) || !/Paginated paper 249/.test(list._html))
          throw new Error('未加载全部 250 篇论文');
      } finally { b.restore(); }
    }
  });

  await ta('文献库：列表项高度覆盖全局 button 固定高度 + 纸团开合同步锚点高亮守卫', async () => {
    const css = fs.readFileSync(new URL('../src/paper-library.css', import.meta.url), 'utf8');
    const rule = /\.plb-item\s*\{([^}]*)\}/.exec(css);
    if (!rule) throw new Error('paper-library.css 缺少 .plb-item 规则');
    const heights = [...rule[1].matchAll(/(?:^|;)\s*height\s*:\s*([^;]+)/g)].map(x => x[1].trim());
    if (!heights.length || heights.some(h => h !== 'auto'))
      throw new Error('.plb-item 未用 height:auto 覆盖全局 button 固定高度：' + JSON.stringify(heights));
    const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const chromeIdx = html.indexOf('src/chrome.css');
    const plIdx = html.indexOf('src/paper-library.css');
    if (!(chromeIdx >= 0 && plIdx > chromeIdx))
      throw new Error('paper-library.css 必须晚于 chrome.css 加载');
    const plSrc = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    const onBall = /function onBallClick\(noteId\) \{[\s\S]*?\n\}/.exec(plSrc);
    if (!onBall || !/updateAnchors\(\)/.test(onBall[0]))
      throw new Error('onBallClick 未调用 updateAnchors（锚点高亮不随开合同步）');
    const closeBlock = /card\.querySelector\('\[data-act="close"\]'\)\.onclick = function \(\) \{[\s\S]*?\n  \};/.exec(plSrc);
    if (!closeBlock || !/updateAnchors\(\)/.test(closeBlock[0]))
      throw new Error('收起便利贴未调用 updateAnchors（锚点高亮不熄灭）');
  });

  await ta('文献库：Markdown 渲染性能——≤512KB 合法正文未闭合链接线性扫描不冻结', async () => {
    const keys = ['location', 'localStorage', 'window'];
    const saved = {};
    for (const k of keys) saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
      ? { value: globalThis[k] } : null;
    try {
      globalThis.location = { href: 'http://127.0.0.1/' };
      globalThis.localStorage = {
        getItem() { return null; }, setItem() {}, removeItem() {}, key() { return null; }, clear() {}, length: 0,
      };
      if (!globalThis.window) globalThis.window = {};
      const mod = await import('../src/notes.js?md-perf=' + Date.now());
      const root = T.tmp('plib-md-perf');
      store.configure({ root });
      const p = store.createPaper({ title: 'MD perf' });
      /* 合法笔记 ≤512KB：正文接近上限塞满未闭合 '['；旧链接正则会按每个 '[' 回扫到行尾 */
      const bracketBody = '['.repeat(500 * 1024);
      const n = store.createNote(p.id, { body: bracketBody });
      const t0 = Date.now();
      const htmlBracket = mod.renderMarkdown(store.getNote(n.id).body);
      const msBracket = Date.now() - t0;
      eq(htmlBracket, '<p>' + bracketBody + '</p>');
      if (msBracket > 1200) throw new Error('512KB 未闭合 [ 渲染过慢：' + msBracket + 'ms');
      /* '[a](b...' 填满 512KB：URL 段扫描也不能按每个 '[' 重扫行尾 */
      const urlBody = '[a](b'.repeat(Math.floor((512 * 1024) / 5));
      const t1 = Date.now();
      const htmlUrl = mod.renderMarkdown(urlBody);
      const msUrl = Date.now() - t1;
      if (!htmlUrl.startsWith('<p>[a](b')) throw new Error('未闭合链接文本被破坏：' + htmlUrl.slice(0, 30));
      if (htmlUrl.includes('<a ')) throw new Error('未闭合链接不应生成 <a>');
      if (msUrl > 1200) throw new Error('512KB 未闭合 [a](b 渲染过慢：' + msUrl + 'ms');
      /* 合法链接与危险协议处理保持不变 */
      const okHtml = mod.renderMarkdown('[ok](https://example.org/a) [bad](javascript:alert(1))');
      if (!okHtml.includes('<a href="https://example.org/a" target="_blank" rel="noopener">ok</a>'))
        throw new Error('合法链接渲染异常：' + okHtml);
      if (/href=["']javascript:/i.test(okHtml)) throw new Error('危险链接未被拒绝：' + okHtml);
    } finally {
      for (const k of keys) {
        if (saved[k]) globalThis[k] = saved[k].value;
        else delete globalThis[k];
      }
    }
  });

  await ta('文献库：Markdown 嵌套引用深度上限——2 万个 > 不抛 RangeError', async () => {
    const keys = ['location', 'localStorage', 'window'];
    const saved = {};
    for (const k of keys) saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
      ? { value: globalThis[k] } : null;
    try {
      globalThis.location = { href: 'http://127.0.0.1/' };
      globalThis.localStorage = {
        getItem() { return null; }, setItem() {}, removeItem() {}, key() { return null; }, clear() {}, length: 0,
      };
      if (!globalThis.window) globalThis.window = {};
      const mod = await import('../src/notes.js?md-quote=' + Date.now());
      const src = '>'.repeat(20000) + ' deep quote';
      const t0 = Date.now();
      let html;
      try { html = mod.renderMarkdown(src); }
      catch (e) { throw new Error('renderMarkdown 抛出 ' + (e && e.name) + '：' + (e && e.message)); }
      const elapsed = Date.now() - t0;
      if (elapsed > 1200) throw new Error('2 万个 > 渲染过慢：' + elapsed + 'ms');
      if (!/<blockquote>/.test(html)) throw new Error('引用未渲染为 blockquote');
      if (!/deep quote/.test(html)) throw new Error('引用正文丢失');
      eq((html.match(/<blockquote>/g) || []).length, 32, '嵌套深度应封顶');
      /* 2 万行独立 '>' 也不能触发栈溢出/内存爆炸 */
      const many = Array.from({ length: 20000 }, function () { return '>'; }).join('\n');
      let htmlMany;
      try { htmlMany = mod.renderMarkdown(many); }
      catch (e2) { throw new Error('多行引用抛出 ' + (e2 && e2.name) + '：' + (e2 && e2.message)); }
      if (!/<blockquote>/.test(htmlMany)) throw new Error('多行引用未渲染');
      /* 正常嵌套引用保持原样 */
      const nested = mod.renderMarkdown('> a\n> > b');
      if (!nested.includes('<blockquote><p>a</p><blockquote><p>b</p></blockquote></blockquote>'))
        throw new Error('正常嵌套引用渲染异常：' + nested);
    } finally {
      for (const k of keys) {
        if (saved[k]) globalThis[k] = saved[k].value;
        else delete globalThis[k];
      }
    }
  });

  await ta('文献库：Markdown 渲染转义 XSS（<script> / javascript: 链接）', async () => {
    const keys = ['location', 'localStorage', 'window'];
    const saved = {};
    for (const k of keys) saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
      ? { value: globalThis[k] } : null;
    try {
      globalThis.location = { href: 'http://127.0.0.1/' };
      globalThis.localStorage = {
        getItem() { return null; }, setItem() {}, removeItem() {}, key() { return null; }, clear() {}, length: 0,
      };
      if (!globalThis.window) globalThis.window = {};
      const mod = await import('../src/notes.js?xss-test=' + Date.now());
      const html = mod.renderMarkdown('<script>alert(1)</script>\n\n[x](javascript:alert(1)) [ok](https://example.org/a)');
      if (/<script/i.test(html)) throw new Error('Markdown 未转义 <script>: ' + html);
      if (/href=["']javascript:/i.test(html)) throw new Error('Markdown 输出了 javascript: 链接: ' + html);
      if (!html.includes('&lt;script&gt;')) throw new Error('缺少转义文本: ' + html);
      if (!html.includes('href="https://example.org/a"')) throw new Error('安全链接被误杀: ' + html);
    } finally {
      for (const k of keys) {
        if (saved[k]) globalThis[k] = saved[k].value;
        else delete globalThis[k];
      }
    }
  });

  /* ══════════ 切片 2 服务端：关系 / 布局 / 完整性（T-53..T-64、T-76、T-79、T-80、T-93、T-94） ══════════ */
  const plibCrypto = await import('node:crypto');
  function plibHashText(s) {
    return 'sha256:' + plibCrypto.createHash('sha256').update(String(s), 'utf8').digest('hex');
  }
  function plibAuditRows(root) {
    const month = new Date().toISOString().slice(0, 7);
    const file = path.join(root, '_audit', month + '.jsonl');
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
  }
  function plibReadSchema(name) {
    return JSON.parse(fs.readFileSync(new URL('../schemas/' + name, import.meta.url), 'utf8'));
  }
  function plibSchemaErrors(schema, value, p) {
    const errs = [];
    if (!schema || typeof schema !== 'object') return errs;
    function typeOf(v) {
      if (v === null) return 'null';
      if (Array.isArray(v)) return 'array';
      if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
      return typeof v;
    }
    function typeOk(v, t) {
      const a = typeOf(v);
      if (t === 'number') return a === 'number' || a === 'integer';
      return a === t;
    }
    if (schema.type) {
      const types = Array.isArray(schema.type) ? schema.type : [schema.type];
      if (!types.some(t => typeOk(value, t))) return [p + ' type'];
    }
    if (Object.prototype.hasOwnProperty.call(schema, 'const') &&
        JSON.stringify(value) !== JSON.stringify(schema.const)) errs.push(p + ' const');
    if (Array.isArray(schema.enum) &&
        !schema.enum.some(x => JSON.stringify(x) === JSON.stringify(value))) errs.push(p + ' enum');
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      if (Array.isArray(schema.required)) {
        for (const k of schema.required) if (!(k in value)) errs.push(p + ' missing ' + k);
      }
      if (schema.properties) {
        for (const k of Object.keys(schema.properties)) {
          if (k in value) errs.push.apply(errs, plibSchemaErrors(schema.properties[k], value[k], p + '.' + k));
        }
      }
      if (schema.additionalProperties === false) {
        for (const k of Object.keys(value)) {
          if (!schema.properties || !(k in schema.properties)) errs.push(p + ' extra ' + k);
        }
      } else if (schema.additionalProperties && typeof schema.additionalProperties === 'object') {
        for (const k of Object.keys(value)) {
          if (!schema.properties || !(k in schema.properties))
            errs.push.apply(errs, plibSchemaErrors(schema.additionalProperties, value[k], p + '.' + k));
        }
      }
    }
    if (Array.isArray(value) && schema.items) {
      value.forEach((it, i) => errs.push.apply(errs, plibSchemaErrors(schema.items, it, p + '[' + i + ']')));
    }
    if (typeof value === 'number') {
      if (typeof schema.minimum === 'number' && value < schema.minimum) errs.push(p + ' minimum');
      if (typeof schema.maximum === 'number' && value > schema.maximum) errs.push(p + ' maximum');
      if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum)
        errs.push(p + ' exclusiveMinimum');
    }
    if (typeof value === 'string' && schema.pattern && !new RegExp(schema.pattern).test(value))
      errs.push(p + ' pattern');
    return errs;
  }
  async function plibFetch(base, method, pathname, body) {
    const opts = { method: method };
    if (body !== undefined) {
      opts.headers = { 'Content-Type': 'application/json' };
      opts.body = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const r = await fetch(base + pathname, opts);
    let data = null;
    const text = await r.text();
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
    return { status: r.status, body: data, text };
  }
  function plibWriteJson(file, obj) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
  }

  await ta('T-53 创建关系：POST 201、links.json 落盘 schema paper-links/1、l_ 前缀、审计 create 带 link/afterHash、落盘文件通过 paper-links.schema.json', async () => {
    const root = T.tmp('plib-links-t53');
    store.configure({ root });
    const p = store.createPaper({ title: 'Links T53' });
    const a = store.createNote(p.id, { body: 'note a' });
    const b = store.createNote(p.id, { body: 'note b' });
    const s = await start(T, root);
    try {
      const detail0 = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id);
      eq(detail0.status, 200);
      eq(detail0.body.layoutCorrupt, false);
      eq(detail0.body.links, []);
      eq(detail0.body.linksUpdatedAt, '1970-01-01T00:00:00.000Z');
      eq(detail0.body.linksCorrupt, false);
      eq(detail0.body.danglingLinkIds, []);
      const created = await plibFetch(s.base, 'POST', '/api/paper-library/papers/' + p.id + '/links', {
        from: a.id, to: b.id, type: 'supports', label: '  同一假设下的两种推导  ',
      });
      eq(created.status, 201);
      const link = created.body.link;
      if (!link || !/^l_[A-Za-z0-9-]+$/.test(link.id)) throw new Error('关系 id 非 l_ 前缀：' + JSON.stringify(link));
      eq(link.from, a.id);
      eq(link.to, b.id);
      eq(link.type, 'supports');
      eq(link.label, '同一假设下的两种推导');
      eq(link.createdAt, link.updatedAt);
      eq(created.body.updatedAt, link.updatedAt);
      const file = path.join(root, 'papers', p.id, 'links.json');
      const raw = fs.readFileSync(file, 'utf8');
      const doc = JSON.parse(raw);
      eq(doc.schema, 'paper-links/1');
      eq(doc.paper, p.id);
      eq(doc.links.length, 1);
      eq(doc.links[0], link);
      eq(doc.updatedAt, link.updatedAt);
      if (!raw.endsWith('\n')) throw new Error('links.json 未以换行结尾');
      const schema = plibReadSchema('paper-links.schema.json');
      eq(plibSchemaErrors(schema, doc, 'links'), []);
      const norm = store.normalizeLinks(doc, p.id);
      eq(norm.links[0].id, link.id);
      const rows = plibAuditRows(root).filter(r => r.action === 'create' && r.link === link.id);
      eq(rows.length, 1);
      if (rows[0].paper !== p.id || rows[0].actor !== 'user') throw new Error('create 审计字段不全');
      if (!rows[0].afterHash || !String(rows[0].afterHash).startsWith('sha256:'))
        throw new Error('create 审计缺 afterHash 或格式不对');
      if ('beforeHash' in rows[0]) throw new Error('首次创建不应带 beforeHash');
      const list = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id + '/links');
      eq(list.status, 200);
      eq(list.body.corrupt, false);
      eq(list.body.dangling, []);
      eq(list.body.updatedAt, link.updatedAt);
      eq(list.body.links.length, 1);
      eq(list.body.links[0].id, link.id);
      const detail = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id);
      eq(detail.body.links.length, 1);
      eq(detail.body.linksUpdatedAt, link.updatedAt);
      eq(detail.body.linksCorrupt, false);
    } finally { await s.close(); }
  });

  await ta('T-54 关系校验：自环/端点不存在/端点已软删/跨论文/未知类型/重复/标签超长/多余字段/缺字段/坏 JSON 分别拒绝（缺字段与坏 JSON 400，其余 422；contract 定义了 code 的断言对应 code，多余字段与类型错 422 无 code）、原文件字节不变、/safe still false', async () => {
    const root = T.tmp('plib-links-t54');
    store.configure({ root });
    const p = store.createPaper({ title: 'Validate' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const d = store.createNote(p.id, { body: 'deleted' });
    store.deleteNote(d.id, { baseUpdatedAt: d.updatedAt, baseContentHash: d.contentHash });
    const p2 = store.createPaper({ title: 'Other' });
    const cross = store.createNote(p2.id, { body: 'cross' });
    const s = await start(T, root);
    try {
      const pathLinks = '/api/paper-library/papers/' + p.id + '/links';
      const base = await plibFetch(s.base, 'POST', pathLinks, {
        from: a.id, to: b.id, type: 'supports', label: 'base',
      });
      eq(base.status, 201);
      const linkId = base.body.link.id;
      const file = path.join(root, 'papers', p.id, 'links.json');
      const before = fs.readFileSync(file);
      async function expectReject(body, status, code) {
        const r = await plibFetch(s.base, 'POST', pathLinks, body);
        eq(r.status, status, JSON.stringify(body));
        if (code) eq(r.body && r.body.code, code, JSON.stringify(body));
        else if (r.body && r.body.code !== undefined)
          throw new Error('不应带 code：' + JSON.stringify(r.body) + ' for ' + JSON.stringify(body));
      }
      await expectReject({ from: a.id, to: a.id, type: 'cites' }, 422, 'link_self_loop');
      await expectReject({ from: a.id, to: 'pn_missing-note', type: 'cites' }, 422, 'link_endpoint_missing');
      await expectReject({ from: a.id, to: d.id, type: 'cites' }, 422, 'link_endpoint_missing');
      await expectReject({ from: a.id, to: cross.id, type: 'cites' }, 422, 'link_endpoint_missing');
      await expectReject({ from: a.id, to: b.id, type: 'likes' }, 422, 'link_type_invalid');
      await expectReject({ from: a.id, to: b.id, type: 'supports' }, 422, 'link_duplicate');
      await expectReject({ from: b.id, to: a.id, type: 'extends', label: '字'.repeat(201) }, 422, 'link_label_too_long');
      await expectReject({ from: b.id, to: a.id, type: 'extends', extra: 1 }, 422, null);
      await expectReject({ from: b.id, to: a.id, type: 'extends', label: 123 }, 422, null);
      await expectReject({ from: b.id, to: a.id, type: 'extends', label: null }, 422, null);
      await expectReject({ from: b.id, to: a.id }, 400, null);
      await expectReject({ to: b.id, type: 'cites' }, 400, null);
      await expectReject({ from: 123, to: b.id, type: 'cites' }, 422, 'link_endpoint_missing');
      await expectReject([], 422, null);
      await expectReject('{bad', 400, 'invalid_json');
      /* PATCH / DELETE 校验失败同样不动原文件 */
      const patchedBase = base.body.updatedAt;
      const patchBad = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + linkId, { label: 'x' });
      eq(patchBad.status, 400);
      eq(patchBad.body.code, 'missing_base_updated_at');
      const patchExtra = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + linkId,
        { type: 'cites', baseUpdatedAt: patchedBase, extra: 1 });
      eq(patchExtra.status, 422);
      if (patchExtra.body.code !== undefined) throw new Error('PATCH 多余字段不应带 code');
      const patchType = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + linkId,
        { type: 'bad', baseUpdatedAt: patchedBase });
      eq(patchType.status, 422);
      eq(patchType.body.code, 'link_type_invalid');
      const patchNone = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + linkId,
        { baseUpdatedAt: patchedBase });
      eq(patchNone.status, 400);
      const delNoBase = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + linkId, {});
      eq(delNoBase.status, 400);
      eq(delNoBase.body.code, 'missing_base_updated_at');
      if (!fs.readFileSync(file).equals(before)) throw new Error('被拒请求改动了 links.json');
      /* 机器可读 schema 与校验函数对同一批样本结论一致 */
      const schema = plibReadSchema('paper-links.schema.json');
      const goodDoc = JSON.parse(fs.readFileSync(file, 'utf8'));
      eq(plibSchemaErrors(schema, goodDoc, 'links'), []);
      function cloneDoc() { return JSON.parse(JSON.stringify(goodDoc)); }
      const badSamples = [];
      { const x = cloneDoc(); delete x.links[0].label; badSamples.push(x); }
      { const x = cloneDoc(); delete x.links[0].updatedAt; badSamples.push(x); }
      { const x = cloneDoc(); x.extra = true; badSamples.push(x); }
      { const x = cloneDoc(); x.links[0].extra = 1; badSamples.push(x); }
      { const x = cloneDoc(); x.links[0].id = 'x_bad'; badSamples.push(x); }
      { const x = cloneDoc(); x.links[0].type = 'likes'; badSamples.push(x); }
      for (const sample of badSamples) {
        if (plibSchemaErrors(schema, sample, 'links').length === 0)
          throw new Error('schema 未拒绝非法样本：' + JSON.stringify(sample));
        let rejected = false;
        try { store.normalizeLinks(sample, p.id); }
        catch (e) { rejected = !!(e && e.status === 422); }
        if (!rejected) throw new Error('normalizeLinks 未拒绝非法样本：' + JSON.stringify(sample));
      }
      const safe = await plibFetch(s.base, 'GET', '/api/paper-library/safe');
      eq(safe.status, 200);
      eq(safe.body.safe, false);
      eq(store.getSafeState().safe, false);
    } finally { await s.close(); }
  });

  await ta('T-55 关系上限：已有 2000 条再建一条与 1MB 写入上限均 422 link_limit_exceeded、已有全部可读、超限不写盘', async () => {
    const LINK_TYPES = ['supports', 'refutes', 'extends', 'depends', 'cites'];
    const TS = '2026-01-01T00:00:00.000Z';
    /* A：已有 2000 条 */
    const rootA = T.tmp('plib-links-t55a');
    store.configure({ root: rootA });
    const pA = store.createPaper({ title: 'Limit 2000' });
    const notesA = [];
    for (let i = 0; i < 21; i++) notesA.push(store.createNote(pA.id, { body: 'n' + i }).id);
    const entriesA = [];
    for (let i = 0; i < notesA.length && entriesA.length < 2000; i++) {
      for (let j = 0; j < notesA.length && entriesA.length < 2000; j++) {
        if (i === j) continue;
        for (const type of LINK_TYPES) {
          if (entriesA.length >= 2000) break;
          entriesA.push({
            id: 'l_t55-' + entriesA.length, from: notesA[i], to: notesA[j], type, label: '',
            createdAt: TS, updatedAt: TS,
          });
        }
      }
    }
    eq(entriesA.length, 2000);
    const usedTriplesA = new Set(entriesA.map(l => l.from + '\u0000' + l.to + '\u0000' + l.type));
    let candidateA = null;
    for (let i = 0; i < notesA.length && !candidateA; i++) {
      for (let j = 0; j < notesA.length && !candidateA; j++) {
        if (i === j) continue;
        for (const type of LINK_TYPES) {
          if (!usedTriplesA.has(notesA[i] + '\u0000' + notesA[j] + '\u0000' + type)) {
            candidateA = { from: notesA[i], to: notesA[j], type };
            break;
          }
        }
      }
    }
    if (!candidateA) throw new Error('未找到未占用三元组');
    const fileA = path.join(rootA, 'papers', pA.id, 'links.json');
    plibWriteJson(fileA, { schema: 'paper-links/1', paper: pA.id, links: entriesA, updatedAt: TS });
    const beforeA = fs.readFileSync(fileA);
    const sA = await start(T, rootA);
    try {
      const listA = await plibFetch(sA.base, 'GET', '/api/paper-library/papers/' + pA.id + '/links');
      eq(listA.status, 200);
      eq(listA.body.corrupt, false);
      eq(listA.body.links.length, 2000);
      eq(listA.body.dangling, []);
      const overA = await plibFetch(sA.base, 'POST', '/api/paper-library/papers/' + pA.id + '/links', candidateA);
      eq(overA.status, 422);
      eq(overA.body.code, 'link_limit_exceeded');
      if (!fs.readFileSync(fileA).equals(beforeA)) throw new Error('2000 条上限拒绝后文件被改动');
      let eDirect = null;
      try { store.createLink(pA.id, candidateA); } catch (e) { eDirect = e; }
      if (!eDirect || eDirect.status !== 422 || eDirect.code !== 'link_limit_exceeded')
        throw new Error('store.createLink 未按 2000 条上限拒绝');
    } finally { await sA.close(); }
    /* B：合法但序列化 >1MB（<2000 条） */
    const rootB = T.tmp('plib-links-t55b');
    store.configure({ root: rootB });
    const pB = store.createPaper({ title: 'Limit 1MB' });
    const notesB = [];
    for (let i = 0; i < 20; i++) notesB.push(store.createNote(pB.id, { body: 'm' + i }).id);
    const TS2 = '2026-02-01T00:00:00.000Z';
    const longLabel = '字'.repeat(200);
    const entriesB = [];
    for (let i = 0; i < notesB.length && entriesB.length < 1800; i++) {
      for (let j = 0; j < notesB.length && entriesB.length < 1800; j++) {
        if (i === j) continue;
        for (const type of LINK_TYPES) {
          if (entriesB.length >= 1800) break;
          entriesB.push({
            id: 'l_t55b-' + entriesB.length, from: notesB[i], to: notesB[j], type, label: longLabel,
            createdAt: TS2, updatedAt: TS2,
          });
        }
      }
    }
    eq(entriesB.length, 1800);
    const docB = { schema: 'paper-links/1', paper: pB.id, links: entriesB, updatedAt: TS2 };
    const textB = JSON.stringify(docB, null, 2) + '\n';
    if (Buffer.byteLength(textB, 'utf8') <= 1024 * 1024) throw new Error('1MB 样本未超过 1MB：' + Buffer.byteLength(textB, 'utf8'));
    const fileB = path.join(rootB, 'papers', pB.id, 'links.json');
    fs.writeFileSync(fileB, textB);
    const beforeB = fs.readFileSync(fileB);
    const usedTriplesB = new Set(entriesB.map(l => l.from + '\u0000' + l.to + '\u0000' + l.type));
    let candidateB = null;
    for (let i = 0; i < notesB.length && !candidateB; i++) {
      for (let j = 0; j < notesB.length && !candidateB; j++) {
        if (i === j) continue;
        for (const type of LINK_TYPES) {
          if (!usedTriplesB.has(notesB[i] + '\u0000' + notesB[j] + '\u0000' + type)) {
            candidateB = { from: notesB[i], to: notesB[j], type };
            break;
          }
        }
      }
    }
    if (!candidateB) throw new Error('1MB 样本未找到未占用三元组');
    const sB = await start(T, rootB);
    try {
      const listB = await plibFetch(sB.base, 'GET', '/api/paper-library/papers/' + pB.id + '/links');
      eq(listB.status, 200);
      eq(listB.body.corrupt, false);
      eq(listB.body.links.length, 1800);
      eq([...listB.body.links[0].label].length, 200);
      if (!fs.readFileSync(fileB).equals(beforeB)) throw new Error('读取 >1MB 合法文件改动了原文件');
      const overPost = await plibFetch(sB.base, 'POST', '/api/paper-library/papers/' + pB.id + '/links', candidateB);
      eq(overPost.status, 422);
      eq(overPost.body.code, 'link_limit_exceeded');
      if (!fs.readFileSync(fileB).equals(beforeB)) throw new Error('1MB 上限 POST 拒绝后文件被改动');
      const overPatch = await plibFetch(sB.base, 'PATCH', '/api/paper-library/links/' + entriesB[0].id,
        { label: '改', baseUpdatedAt: TS2 });
      eq(overPatch.status, 422);
      eq(overPatch.body.code, 'link_limit_exceeded');
      if (!fs.readFileSync(fileB).equals(beforeB)) throw new Error('1MB 上限 PATCH 拒绝后文件被改动');
      const again = await plibFetch(sB.base, 'GET', '/api/paper-library/papers/' + pB.id + '/links');
      eq(again.body.corrupt, false);
      eq(again.body.links.length, 1800);
    } finally { await sB.close(); }
  });

  await ta('T-56 改关系：PATCH 类型→再改标签 200、仅该条变化、link 与文件 updatedAt 单调递增、审计 update 两条', async () => {
    const root = T.tmp('plib-links-t56');
    store.configure({ root });
    const p = store.createPaper({ title: 'Update links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const c = store.createNote(p.id, { body: 'c' });
    const s = await start(T, root);
    try {
      const pathLinks = '/api/paper-library/papers/' + p.id + '/links';
      const c1 = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: b.id, type: 'supports', label: 'one' });
      eq(c1.status, 201);
      const l1 = c1.body.link;
      const c2 = await plibFetch(s.base, 'POST', pathLinks, { from: c.id, to: b.id, type: 'refutes', label: 'two' });
      eq(c2.status, 201);
      const l2 = c2.body.link;
      const file = path.join(root, 'papers', p.id, 'links.json');
      const doc0 = JSON.parse(fs.readFileSync(file, 'utf8'));
      const r1 = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + l1.id,
        { type: 'extends', baseUpdatedAt: doc0.updatedAt });
      eq(r1.status, 200);
      if (r1.body.link.id !== l1.id || r1.body.link.from !== a.id || r1.body.link.to !== b.id)
        throw new Error('PATCH 类型改动了不该改的字段');
      eq(r1.body.link.type, 'extends');
      eq(r1.body.link.label, 'one');
      eq(r1.body.link.createdAt, l1.createdAt);
      if (!(Date.parse(r1.body.link.updatedAt) > Date.parse(l1.updatedAt)))
        throw new Error('PATCH 后 link.updatedAt 未递增');
      eq(r1.body.updatedAt, r1.body.link.updatedAt);
      const doc1 = JSON.parse(fs.readFileSync(file, 'utf8'));
      eq(doc1.updatedAt, r1.body.updatedAt);
      eq(doc1.links[0], r1.body.link);
      eq(doc1.links[1], doc0.links[1]);
      if (!(Date.parse(doc1.updatedAt) > Date.parse(doc0.updatedAt)))
        throw new Error('PATCH 后文件 updatedAt 未递增');
      const label200 = '标'.repeat(200);
      const r2 = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + l1.id,
        { label: '  ' + label200 + '  ', baseUpdatedAt: r1.body.updatedAt });
      eq(r2.status, 200);
      eq(r2.body.link.label, label200);
      eq(r2.body.link.type, 'extends');
      eq(r2.body.link.createdAt, l1.createdAt);
      if (!(Date.parse(r2.body.link.updatedAt) > Date.parse(r1.body.link.updatedAt)))
        throw new Error('第二次 PATCH 后 link.updatedAt 未递增');
      eq(r2.body.updatedAt, r2.body.link.updatedAt);
      const doc2 = JSON.parse(fs.readFileSync(file, 'utf8'));
      eq(doc2.links[0], r2.body.link);
      eq(doc2.links[1], l2);
      eq(doc2.links[1], doc0.links[1]);
      if (!(Date.parse(doc2.updatedAt) > Date.parse(doc1.updatedAt)))
        throw new Error('第二次 PATCH 后文件 updatedAt 未递增');
      const rows = plibAuditRows(root).filter(r => r.link === l1.id);
      const creates = rows.filter(r => r.action === 'create');
      const updates = rows.filter(r => r.action === 'update');
      eq(creates.length, 1);
      eq(updates.length, 2);
      for (const u of updates) {
        if (u.paper !== p.id || u.actor !== 'user' || !u.beforeHash || !u.afterHash)
          throw new Error('update 审计字段不全');
        if (u.beforeHash === u.afterHash) throw new Error('update 审计前后 hash 相同');
      }
      const beforeFirstPatch = plibHashText(JSON.stringify(store.normalizeLinks(doc0, p.id)));
      if (updates[0].beforeHash !== beforeFirstPatch)
        throw new Error('update1.beforeHash 与 PATCH 前的文件不一致');
      if (updates[0].afterHash !== updates[1].beforeHash)
        throw new Error('update1.afterHash 与 update2.beforeHash 不衔接');
      const normFinal = store.normalizeLinks(doc2, p.id);
      if (updates[1].afterHash !== plibHashText(JSON.stringify(normFinal)))
        throw new Error('update2.afterHash 与最终文件不一致');
      /* 其它请求校验失败不写盘 */
      const beforeBytes = fs.readFileSync(file);
      const noBase = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + l1.id, { label: 'x' });
      eq(noBase.status, 400);
      eq(noBase.body.code, 'missing_base_updated_at');
      const noFields = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + l1.id,
        { baseUpdatedAt: r2.body.updatedAt });
      eq(noFields.status, 400);
      const extraField = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + l1.id,
        { label: 'x', baseUpdatedAt: r2.body.updatedAt, foo: 1 });
      eq(extraField.status, 422);
      const missingId = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/l_missing',
        { label: 'x', baseUpdatedAt: r2.body.updatedAt });
      eq(missingId.status, 404);
      if (!fs.readFileSync(file).equals(beforeBytes)) throw new Error('PATCH 校验失败改动了文件');
    } finally { await s.close(); }
  });

  await ta('T-57 关系写冲突：两客户端同 baseUpdatedAt 改同一条，后者 409 serverVersion.updatedAt、服务端保留先到、审计仅一条 update', async () => {
    const root = T.tmp('plib-links-t57');
    store.configure({ root });
    const p = store.createPaper({ title: 'Conflict links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const created = store.createLink(p.id, { from: a.id, to: b.id, type: 'supports', label: 'v0' });
    const linkId = created.link.id;
    const U0 = created.updatedAt;
    const s = await start(T, root);
    try {
      const first = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + linkId,
        { type: 'depends', label: 'first', baseUpdatedAt: U0 });
      eq(first.status, 200);
      const second = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + linkId,
        { label: 'second', baseUpdatedAt: U0 });
      eq(second.status, 409);
      eq(second.body.code, 'updated_at_mismatch');
      if (!second.body.serverVersion || second.body.serverVersion.updatedAt !== first.body.updatedAt)
        throw new Error('409 缺 serverVersion.updatedAt 或值不对：' + JSON.stringify(second.body));
      if (second.body.serverVersion.updatedAt === U0) throw new Error('serverVersion 仍是旧版本');
      const file = path.join(root, 'papers', p.id, 'links.json');
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      eq(doc.links[0].type, 'depends');
      eq(doc.links[0].label, 'first');
      eq(doc.updatedAt, first.body.updatedAt);
      const delStale = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + linkId,
        { baseUpdatedAt: U0 });
      eq(delStale.status, 409);
      eq(delStale.body.code, 'updated_at_mismatch');
      if (!delStale.body.serverVersion || delStale.body.serverVersion.updatedAt !== first.body.updatedAt)
        throw new Error('DELETE 409 缺 serverVersion.updatedAt');
      const rows = plibAuditRows(root).filter(r => r.link === linkId);
      eq(rows.filter(r => r.action === 'update').length, 1);
      eq(rows.filter(r => r.action === 'delete').length, 0);
      eq(JSON.parse(fs.readFileSync(file, 'utf8')).links.length, 1);
    } finally { await s.close(); }
  });

  await ta('T-59 删除关系：DELETE 200 {deleted:true,link}、条目移除、审计 delete', async () => {
    const root = T.tmp('plib-links-t59');
    store.configure({ root });
    const p = store.createPaper({ title: 'Delete links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const s = await start(T, root);
    try {
      const pathLinks = '/api/paper-library/papers/' + p.id + '/links';
      const c1 = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: b.id, type: 'supports', label: 'del' });
      eq(c1.status, 201);
      const l1 = c1.body.link;
      const c2 = await plibFetch(s.base, 'POST', pathLinks, { from: b.id, to: a.id, type: 'cites', label: 'keep' });
      eq(c2.status, 201);
      const l2 = c2.body.link;
      const list = await plibFetch(s.base, 'GET', pathLinks);
      eq(list.body.links.length, 2);
      const del = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + l1.id,
        { baseUpdatedAt: list.body.updatedAt });
      eq(del.status, 200);
      eq(del.body.deleted, true);
      eq(del.body.link, l1);
      if (!(Date.parse(del.body.updatedAt) > Date.parse(list.body.updatedAt)))
        throw new Error('删除后 updatedAt 未递增');
      const file = path.join(root, 'papers', p.id, 'links.json');
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      eq(doc.links.length, 1);
      eq(doc.links[0], l2);
      eq(doc.updatedAt, del.body.updatedAt);
      const rows = plibAuditRows(root).filter(r => r.action === 'delete' && r.link === l1.id);
      eq(rows.length, 1);
      if (rows[0].paper !== p.id || rows[0].actor !== 'user' || !rows[0].beforeHash || !rows[0].afterHash)
        throw new Error('delete 审计字段不全');
      if (rows[0].beforeHash === rows[0].afterHash) throw new Error('delete 审计前后 hash 相同');
      /* 缺 base 400；重复删除 404 */
      const beforeBytes = fs.readFileSync(file);
      const noBase = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + l2.id, {});
      eq(noBase.status, 400);
      eq(noBase.body.code, 'missing_base_updated_at');
      const again = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + l1.id,
        { baseUpdatedAt: del.body.updatedAt });
      eq(again.status, 404);
      if (!fs.readFileSync(file).equals(beforeBytes)) throw new Error('无效 DELETE 改动了文件');
      /* 撤销删除 = 重新 POST，得到新 id */
      const undo = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: b.id, type: 'supports', label: 'del' });
      eq(undo.status, 201);
      if (undo.body.link.id === l1.id) throw new Error('撤销重建应得到新 id');
      eq(undo.body.link.type, 'supports');
      eq(undo.body.link.label, 'del');
      eq(JSON.parse(fs.readFileSync(file, 'utf8')).links.length, 2);
    } finally { await s.close(); }
  });

  await ta('T-60 关系文件损坏：F-16/F-17 GET links 回 links:[]、updatedAt 基准、corrupt:true，原文件字节不变；POST/PATCH/DELETE 422 links_corrupt（PATCH/DELETE 用保留目标 id 的 F-17 坏文件）；integrity bad what:links + 隔离副本；/safe false', async () => {
    const root = T.tmp('plib-links-t60');
    store.configure({ root });
    const p = store.createPaper({ title: 'Corrupt links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const created = store.createLink(p.id, { from: a.id, to: b.id, type: 'supports', label: 'ok' });
    const link = created.link;
    const TS = created.updatedAt;
    const file = path.join(root, 'papers', p.id, 'links.json');
    const baseDoc = JSON.parse(fs.readFileSync(file, 'utf8'));
    const s = await start(T, root);
    try {
      const pathLinks = '/api/paper-library/papers/' + p.id + '/links';
      /* F-16 非法 JSON */
      const bad16 = '{ broken json\n';
      fs.writeFileSync(file, bad16);
      const g16 = await plibFetch(s.base, 'GET', pathLinks);
      eq(g16.status, 200);
      eq(g16.body.links, []);
      eq(g16.body.updatedAt, '1970-01-01T00:00:00.000Z');
      eq(g16.body.dangling, []);
      eq(g16.body.corrupt, true);
      eq(fs.readFileSync(file, 'utf8'), bad16);
      const detail16 = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id);
      eq(detail16.status, 200);
      eq(detail16.body.links, []);
      eq(detail16.body.linksUpdatedAt, '1970-01-01T00:00:00.000Z');
      eq(detail16.body.linksCorrupt, true);
      eq(detail16.body.danglingLinkIds, []);
      eq(detail16.body.layoutCorrupt, false);
      const post16 = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: b.id, type: 'cites' });
      eq(post16.status, 422);
      eq(post16.body.code, 'links_corrupt');
      eq(fs.readFileSync(file, 'utf8'), bad16);
      /* F-17 各类非法条目：整份视为损坏 */
      const badVariants = [];
      {
        const x = JSON.parse(JSON.stringify(baseDoc));
        x.links[0].to = x.links[0].from;
        badVariants.push(x);
      }
      {
        const x = JSON.parse(JSON.stringify(baseDoc));
        x.links[0].type = 'likes';
        badVariants.push(x);
      }
      {
        const x = JSON.parse(JSON.stringify(baseDoc));
        x.links[0].to = 'pn_ghost-endpoint';
        badVariants.push(x);
      }
      {
        const x = JSON.parse(JSON.stringify(baseDoc));
        x.links[0].extra = 1;
        badVariants.push(x);
      }
      {
        const x = JSON.parse(JSON.stringify(baseDoc));
        x.links.push(Object.assign({}, x.links[0], { id: 'l_dup-' + x.links[0].id.slice(2) }));
        badVariants.push(x);
      }
      for (const badDoc of badVariants) {
        const text = JSON.stringify(badDoc, null, 2) + '\n';
        fs.writeFileSync(file, text);
        const g = await plibFetch(s.base, 'GET', pathLinks);
        eq(g.status, 200);
        eq(g.body.links, []);
        eq(g.body.corrupt, true);
        eq(fs.readFileSync(file, 'utf8'), text);
      }
      /* F-17 保留目标 id：PATCH / DELETE 422 links_corrupt */
      const bad17 = JSON.stringify(Object.assign({}, baseDoc, {
        links: [Object.assign({}, link, { type: 'bogus' })],
      }), null, 2) + '\n';
      fs.writeFileSync(file, bad17);
      const bad17Buf = fs.readFileSync(file);
      const patchBad = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + link.id,
        { label: 'x', baseUpdatedAt: TS });
      eq(patchBad.status, 422);
      eq(patchBad.body.code, 'links_corrupt');
      if (!fs.readFileSync(file).equals(bad17Buf)) throw new Error('PATCH corrupt 改动了坏文件');
      const delBad = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + link.id,
        { baseUpdatedAt: TS });
      eq(delBad.status, 422);
      eq(delBad.body.code, 'links_corrupt');
      if (!fs.readFileSync(file).equals(bad17Buf)) throw new Error('DELETE corrupt 改动了坏文件');
      /* 普通损坏文件（原文不含目标 id）：PATCH / DELETE 仍是 422 links_corrupt，不是 404 */
      const plainBad = '{ broken json with no link id\n';
      fs.writeFileSync(file, plainBad);
      const plainBuf = fs.readFileSync(file);
      const patchPlain = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + link.id,
        { label: 'x', baseUpdatedAt: TS });
      eq(patchPlain.status, 422);
      eq(patchPlain.body.code, 'links_corrupt');
      const delPlain = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + link.id,
        { baseUpdatedAt: TS });
      eq(delPlain.status, 422);
      eq(delPlain.body.code, 'links_corrupt');
      if (!fs.readFileSync(file).equals(plainBuf)) throw new Error('普通损坏文件被 PATCH/DELETE 改动');
      /* F-17 坏条目且原文不含目标 id：同样 422 links_corrupt */
      const badOther = JSON.parse(JSON.stringify(baseDoc));
      badOther.links[0].id = 'l_other-not-target';
      badOther.links[0].type = 'bogus';
      const badOtherText = JSON.stringify(badOther, null, 2) + '\n';
      fs.writeFileSync(file, badOtherText);
      const patchOther = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + link.id,
        { label: 'x', baseUpdatedAt: TS });
      eq(patchOther.status, 422);
      eq(patchOther.body.code, 'links_corrupt');
      const delOther = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + link.id,
        { baseUpdatedAt: TS });
      eq(delOther.status, 422);
      eq(delOther.body.code, 'links_corrupt');
      eq(fs.readFileSync(file, 'utf8'), badOtherText);
      /* non-ISO 时间戳整份视为损坏（X-07） */
      const badTs = JSON.parse(JSON.stringify(baseDoc));
      badTs.updatedAt = 'not-a-date';
      fs.writeFileSync(file, JSON.stringify(badTs, null, 2) + '\n');
      const gTs = await plibFetch(s.base, 'GET', pathLinks);
      eq(gTs.status, 200);
      eq(gTs.body.links, []);
      eq(gTs.body.corrupt, true);
      const badItemTs = JSON.parse(JSON.stringify(baseDoc));
      badItemTs.links[0].createdAt = 'garbage';
      fs.writeFileSync(file, JSON.stringify(badItemTs, null, 2) + '\n');
      const gItemTs = await plibFetch(s.base, 'GET', pathLinks);
      eq(gItemTs.status, 200);
      eq(gItemTs.body.corrupt, true);
      /* 恢复保留目标 id 的 F-17 坏文件，供下面的损坏断言继续使用 */
      fs.writeFileSync(file, bad17);
      /* 完整性检查：bad what:links + 隔离副本，原文件不动 */
      const report = store.integrityCheck();
      if (!report.bad.some(x => x.paper === p.id && x.what === 'links'))
        throw new Error('integrity 未报告坏 links：' + JSON.stringify(report.bad));
      const q = report.quarantined.find(x => x.paper === p.id && x.file === 'links.json');
      if (!q || q.copy !== p.id + '__links.json') throw new Error('integrity 未隔离 links.json：' + JSON.stringify(report.quarantined));
      const qfile = path.join(root, '_quarantine', p.id + '__links.json');
      if (!fs.existsSync(qfile)) throw new Error('缺隔离副本');
      if (!fs.readFileSync(qfile).equals(bad17Buf)) throw new Error('隔离副本与原坏文件不一致');
      if (!fs.readFileSync(file).equals(bad17Buf)) throw new Error('integrity 改动了坏 links.json');
      const qAudit = plibAuditRows(root).filter(r => r.action === 'quarantine' && r.paper === p.id);
      if (!qAudit.length) throw new Error('缺 quarantine 审计');
      const safe = await plibFetch(s.base, 'GET', '/api/paper-library/safe');
      eq(safe.body.safe, false);
      eq(store.getSafeState().safe, false);
    } finally { await s.close(); }
  });

  await ta('T-61 关系文件重置：损坏时 POST links/reset {confirm:true} 200 空图、_quarantine/<paperId>__links.json 副本、审计 quarantine、随后可建连线；缺 confirm 400 confirm_required；正常文件 409 links_not_corrupt', async () => {
    const root = T.tmp('plib-links-t61');
    store.configure({ root });
    const p = store.createPaper({ title: 'Reset links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const file = path.join(root, 'papers', p.id, 'links.json');
    const badText = '{ broken links\n';
    fs.writeFileSync(file, badText);
    const s = await start(T, root);
    try {
      const pathReset = '/api/paper-library/papers/' + p.id + '/links/reset';
      const qdir = path.join(root, '_quarantine');
      const noConfirm = await plibFetch(s.base, 'POST', pathReset, {});
      eq(noConfirm.status, 400);
      eq(noConfirm.body.code, 'confirm_required');
      const strConfirm = await plibFetch(s.base, 'POST', pathReset, { confirm: 'true' });
      eq(strConfirm.status, 400);
      eq(strConfirm.body.code, 'confirm_required');
      eq(fs.readFileSync(file, 'utf8'), badText);
      eq(fs.readdirSync(qdir).filter(n => n.includes(p.id)), []);
      const reset = await plibFetch(s.base, 'POST', pathReset, { confirm: true });
      eq(reset.status, 200);
      eq(reset.body.links, []);
      eq(reset.body.updatedAt, '1970-01-01T00:00:00.000Z');
      const fresh = JSON.parse(fs.readFileSync(file, 'utf8'));
      eq(fresh, {
        schema: 'paper-links/1', paper: p.id, links: [], updatedAt: '1970-01-01T00:00:00.000Z',
      });
      const qfile = path.join(qdir, p.id + '__links.json');
      if (!fs.existsSync(qfile)) throw new Error('重置未生成隔离副本');
      eq(fs.readFileSync(qfile, 'utf8'), badText);
      const qRows = plibAuditRows(root).filter(r => r.action === 'quarantine' && r.paper === p.id);
      eq(qRows.length, 1);
      if (qRows[0].actor !== 'user') throw new Error('quarantine 审计 actor 不对');
      if (Object.keys(qRows[0]).sort().join(',') !== ['action', 'actor', 'at', 'paper'].sort().join(','))
        throw new Error('quarantine 审计字段不纯：' + JSON.stringify(qRows[0]));
      /* 重置后可建连线 */
      const created = await plibFetch(s.base, 'POST', '/api/paper-library/papers/' + p.id + '/links',
        { from: a.id, to: b.id, type: 'cites', label: 'after reset' });
      eq(created.status, 201);
      eq(created.body.link.type, 'cites');
      /* 正常文件 409 */
      const beforeBytes = fs.readFileSync(file);
      const normal = await plibFetch(s.base, 'POST', pathReset, { confirm: true });
      eq(normal.status, 409);
      eq(normal.body.code, 'links_not_corrupt');
      if (!fs.readFileSync(file).equals(beforeBytes)) throw new Error('正常文件 reset 改动了文件');
      eq(plibAuditRows(root).filter(r => r.action === 'quarantine' && r.paper === p.id).length, 1);
      eq(fs.readFileSync(qfile, 'utf8'), badText);
      /* 文件不存在同样 409 */
      const p2 = store.createPaper({ title: 'No links file' });
      const none = await plibFetch(s.base, 'POST', '/api/paper-library/papers/' + p2.id + '/links/reset', { confirm: true });
      eq(none.status, 409);
      eq(none.body.code, 'links_not_corrupt');
      if (fs.existsSync(path.join(qdir, p2.id + '__links.json'))) throw new Error('未损坏论文不应产生隔离副本');
    } finally { await s.close(); }
  });

  await ta('T-62 悬空关系：软删被引用笔记后 GET dangling 含 id 且文件字节不变；POST 到已删笔记 422 link_endpoint_missing；POST 到不存在/跨论文 noteId 422 link_endpoint_missing；restoreNote 后不在 dangling；integrity danglingLinks 的 {paper,link,missing}', async () => {
    const root = T.tmp('plib-links-t62');
    store.configure({ root });
    const p = store.createPaper({ title: 'Dangling links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const p2 = store.createPaper({ title: 'Other paper' });
    const cross = store.createNote(p2.id, { body: 'cross' });
    const created = store.createLink(p.id, { from: a.id, to: b.id, type: 'supports', label: 'dangle' });
    const link = created.link;
    const file = path.join(root, 'papers', p.id, 'links.json');
    const beforeBytes = fs.readFileSync(file);
    store.deleteNote(b.id, { baseUpdatedAt: b.updatedAt, baseContentHash: b.contentHash });
    const s = await start(T, root);
    try {
      const pathLinks = '/api/paper-library/papers/' + p.id + '/links';
      const list = await plibFetch(s.base, 'GET', pathLinks);
      eq(list.status, 200);
      eq(list.body.corrupt, false);
      eq(list.body.links.length, 1);
      eq(list.body.links[0].id, link.id);
      eq(list.body.dangling, [link.id]);
      eq(list.body.updatedAt, created.updatedAt);
      if (!fs.readFileSync(file).equals(beforeBytes)) throw new Error('GET 悬空关系改动了文件');
      const detail = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id);
      eq(detail.body.linksCorrupt, false);
      eq(detail.body.danglingLinkIds, [link.id]);
      eq(detail.body.links.length, 1);
      const toDeleted = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: b.id, type: 'cites' });
      eq(toDeleted.status, 422);
      eq(toDeleted.body.code, 'link_endpoint_missing');
      const toMissing = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: 'pn_not_exist', type: 'cites' });
      eq(toMissing.status, 422);
      eq(toMissing.body.code, 'link_endpoint_missing');
      const toCross = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: cross.id, type: 'cites' });
      eq(toCross.status, 422);
      eq(toCross.body.code, 'link_endpoint_missing');
      const badFormat = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: 'bad-note-id', type: 'cites' });
      eq(badFormat.status, 422);
      eq(badFormat.body.code, 'link_endpoint_missing');
      if (!fs.readFileSync(file).equals(beforeBytes)) throw new Error('被拒创建改动了悬空文件');
      const report = store.integrityCheck();
      eq(report.links, 1);
      eq(report.danglingLinks, [{ paper: p.id, link: link.id, missing: [b.id] }]);
      /* 恢复笔记后不再是悬空 */
      store.restoreNote(b.id);
      const list2 = await plibFetch(s.base, 'GET', pathLinks);
      eq(list2.status, 200);
      eq(list2.body.corrupt, false);
      eq(list2.body.dangling, []);
      eq(list2.body.links.length, 1);
      if (!fs.readFileSync(file).equals(beforeBytes)) throw new Error('恢复笔记关联关系改动了 links.json');
      eq(store.integrityCheck().danglingLinks, []);
    } finally { await s.close(); }
  });

  await ta('T-63 关系审计：create（首次无 beforeHash、已有文件时有）/update/delete 带 paper、link、actor、前/后 hash；quarantine 只带 paper、actor（无 link/hash）；monkeypatch fs.appendFileSync 抛错时主写入仍 201/200 且 console.warn', async () => {
    const root = T.tmp('plib-links-t63');
    store.configure({ root });
    const p = store.createPaper({ title: 'Audit links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const c = store.createNote(p.id, { body: 'c' });
    const file = path.join(root, 'papers', p.id, 'links.json');
    const s = await start(T, root);
    try {
      const pathLinks = '/api/paper-library/papers/' + p.id + '/links';
      const c1 = await plibFetch(s.base, 'POST', pathLinks, { from: a.id, to: b.id, type: 'supports', label: 'a' });
      eq(c1.status, 201);
      const l1 = c1.body.link;
      const doc1 = JSON.parse(fs.readFileSync(file, 'utf8'));
      const h1 = plibHashText(JSON.stringify(store.normalizeLinks(doc1, p.id)));
      let rows = plibAuditRows(root).filter(r => r.action === 'create' && r.link === l1.id);
      eq(rows.length, 1);
      if (rows[0].paper !== p.id || rows[0].actor !== 'user' || rows[0].afterHash !== h1)
        throw new Error('第一次 create 审计不对：' + JSON.stringify(rows[0]));
      if ('beforeHash' in rows[0]) throw new Error('首次 create 不应有 beforeHash');
      const c2 = await plibFetch(s.base, 'POST', '/api/agent/paper-library/papers/' + p.id + '/links',
        { from: b.id, to: a.id, type: 'refutes', label: '' });
      eq(c2.status, 201);
      const l2 = c2.body.link;
      const doc2 = JSON.parse(fs.readFileSync(file, 'utf8'));
      const h2 = plibHashText(JSON.stringify(store.normalizeLinks(doc2, p.id)));
      rows = plibAuditRows(root).filter(r => r.action === 'create' && r.link === l2.id);
      eq(rows.length, 1);
      if (rows[0].paper !== p.id || rows[0].actor !== 'zcode' || rows[0].beforeHash !== h1 || rows[0].afterHash !== h2)
        throw new Error('第二次 create 审计不对：' + JSON.stringify(rows[0]));
      const u1 = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + l1.id,
        { type: 'extends', baseUpdatedAt: doc2.updatedAt });
      eq(u1.status, 200);
      const doc3 = JSON.parse(fs.readFileSync(file, 'utf8'));
      const h3 = plibHashText(JSON.stringify(store.normalizeLinks(doc3, p.id)));
      rows = plibAuditRows(root).filter(r => r.action === 'update' && r.link === l1.id);
      eq(rows.length, 1);
      if (rows[0].paper !== p.id || rows[0].actor !== 'user' || rows[0].beforeHash !== h2 || rows[0].afterHash !== h3)
        throw new Error('update 审计不对：' + JSON.stringify(rows[0]));
      const d1 = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + l2.id,
        { baseUpdatedAt: doc3.updatedAt });
      eq(d1.status, 200);
      const doc4 = JSON.parse(fs.readFileSync(file, 'utf8'));
      const h4 = plibHashText(JSON.stringify(store.normalizeLinks(doc4, p.id)));
      rows = plibAuditRows(root).filter(r => r.action === 'delete' && r.link === l2.id);
      eq(rows.length, 1);
      if (rows[0].paper !== p.id || rows[0].actor !== 'user' || rows[0].beforeHash !== h3 || rows[0].afterHash !== h4)
        throw new Error('delete 审计不对：' + JSON.stringify(rows[0]));
      /* quarantine 审计只带 paper / actor（无 link/hash） */
      const p2 = store.createPaper({ title: 'Quarantine audit' });
      fs.writeFileSync(path.join(root, 'papers', p2.id, 'links.json'), '{ broken\n');
      const reset = store.resetLinks(p2.id, { actor: 'zcode' });
      eq(reset.links, []);
      rows = plibAuditRows(root).filter(r => r.action === 'quarantine' && r.paper === p2.id);
      eq(rows.length, 1);
      if (rows[0].actor !== 'zcode') throw new Error('quarantine 审计 actor 不对');
      if (Object.keys(rows[0]).sort().join(',') !== ['action', 'actor', 'at', 'paper'].sort().join(','))
        throw new Error('quarantine 审计含多余字段：' + JSON.stringify(rows[0]));
      /* 审计写失败不阻塞主写入，console.warn 告警 */
      const origAppend = fs.appendFileSync;
      const origWarn = console.warn;
      const warns = [];
      fs.appendFileSync = function () {
        const e = new Error('audit down');
        e.code = 'EACCES';
        throw e;
      };
      console.warn = function () { warns.push(Array.from(arguments).map(String).join(' ')); };
      try {
        const w1 = await plibFetch(s.base, 'POST', pathLinks, { from: b.id, to: c.id, type: 'cites', label: 'audit-fail' });
        eq(w1.status, 201);
        const w2 = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + w1.body.link.id,
          { label: 'audit-fail-2', baseUpdatedAt: w1.body.updatedAt });
        eq(w2.status, 200);
        if (!warns.some(w => w.includes('paper-library:audit')))
          throw new Error('审计写失败未 console.warn：' + JSON.stringify(warns));
      } finally {
        fs.appendFileSync = origAppend;
        console.warn = origWarn;
      }
      const doc5 = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!doc5.links.some(l => l.label === 'audit-fail-2')) throw new Error('审计失败影响了主写入');
    } finally { await s.close(); }
  });

  await ta('T-64 关系原子写：F-27 写入中断（注入 rename/mkdir 失败）原文件保持旧内容或新内容、无 tmp 残留、不落半成品、不进 safe', async () => {
    const root = T.tmp('plib-links-t64');
    store.configure({ root });
    const p = store.createPaper({ title: 'Atomic links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const l1 = store.createLink(p.id, { from: a.id, to: b.id, type: 'supports', label: 'base' });
    const file = path.join(root, 'papers', p.id, 'links.json');
    const dir = path.join(root, 'papers', p.id);
    const beforeBytes = fs.readFileSync(file);
    const s = await start(T, root);
    try {
      const origRename = fs.renameSync;
      let renameHits = 0;
      fs.renameSync = function (from, to) {
        if (String(to).endsWith('links.json')) {
          renameHits++;
          const e = new Error("EACCES: permission denied, rename '" + from + "'");
          e.code = 'EACCES';
          throw e;
        }
        return origRename(from, to);
      };
      let r1;
      try {
        r1 = await plibFetch(s.base, 'POST', '/api/paper-library/papers/' + p.id + '/links',
          { from: b.id, to: a.id, type: 'cites', label: 'new' });
      } finally { fs.renameSync = origRename; }
      if (renameHits < 1) throw new Error('未触发 rename 注入');
      eq(r1.status, 500);
      if (r1.body && r1.body.code === 'safe_state') throw new Error('原子写失败不应进入 safe');
      if (!fs.readFileSync(file).equals(beforeBytes)) throw new Error('rename 失败后原文件被改动');
      if (fs.readdirSync(dir).some(n => n.includes('.tmp-')))
        throw new Error('rename 失败后残留 tmp：' + fs.readdirSync(dir).join(','));
      eq(JSON.parse(fs.readFileSync(file, 'utf8')).links.length, 1);
      const safe1 = await plibFetch(s.base, 'GET', '/api/paper-library/safe');
      eq(safe1.body.safe, false);
      eq(store.getSafeState().safe, false);
      /* 恢复后重试成功，updatedAt 单调 */
      const ok = await plibFetch(s.base, 'POST', '/api/paper-library/papers/' + p.id + '/links',
        { from: b.id, to: a.id, type: 'cites', label: 'new' });
      eq(ok.status, 201);
      const docOk = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!(Date.parse(docOk.updatedAt) > Date.parse(l1.updatedAt))) throw new Error('重试后 updatedAt 未递增');
      /* mkdir 失败：同样不留半成品 */
      const bytesAfterOk = fs.readFileSync(file);
      const origMkdir = fs.mkdirSync;
      let mkdirHits = 0;
      fs.mkdirSync = function (d, opts) {
        if (String(d).endsWith(path.join('papers', p.id))) {
          mkdirHits++;
          const e = new Error('EACCES: permission denied, mkdir');
          e.code = 'EACCES';
          throw e;
        }
        return origMkdir(d, opts);
      };
      let r2;
      try {
        r2 = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + ok.body.link.id,
          { label: 'mkdir-fail', baseUpdatedAt: docOk.updatedAt });
      } finally { fs.mkdirSync = origMkdir; }
      if (mkdirHits < 1) throw new Error('未触发 mkdir 注入');
      eq(r2.status, 500);
      if (r2.body && r2.body.code === 'safe_state') throw new Error('mkdir 失败不应进入 safe');
      if (!fs.readFileSync(file).equals(bytesAfterOk)) throw new Error('mkdir 失败后原文件被改动');
      if (fs.readdirSync(dir).some(n => n.includes('.tmp-')))
        throw new Error('mkdir 失败后残留 tmp');
      const safe2 = await plibFetch(s.base, 'GET', '/api/paper-library/safe');
      eq(safe2.body.safe, false);
      /* 恢复后 PATCH 成功 */
      const ok2 = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + ok.body.link.id,
        { label: 'retry-ok', baseUpdatedAt: docOk.updatedAt });
      eq(ok2.status, 200);
      eq(ok2.body.link.label, 'retry-ok');
    } finally { await s.close(); }
  });

  await ta('T-76 布局负坐标与越界：保存负坐标 200、越界/非法尺寸 422 layout_out_of_range 且原文件不变', async () => {
    const root = T.tmp('plib-layout-t76');
    store.configure({ root });
    const p = store.createPaper({ title: 'Layout bounds' });
    const s = await start(T, root);
    try {
      const layoutApiPath = '/api/paper-library/papers/' + p.id + '/layout';
      const l0 = await plibFetch(s.base, 'GET', layoutApiPath);
      eq(l0.status, 200);
      eq(l0.body.corrupt, false);
      const saved = await plibFetch(s.base, 'PUT', layoutApiPath, {
        canvas: { x: -312.5, y: 48, zoom: 0.75 },
        notes: {
          pn_a: { x: -8, y: -3, w: 6, h: 5, z: 4, open: true },
          pn_b: { x: 2, y: 12, w: 8, h: 6, z: 5, open: false },
        },
        baseUpdatedAt: l0.body.layout.updatedAt,
      });
      eq(saved.status, 200);
      eq(saved.body.layout.canvas, { x: -312.5, y: 48, zoom: 0.75 });
      eq(saved.body.layout.notes.pn_a, { x: -8, y: -3, w: 6, h: 5, z: 4, open: true });
      eq(saved.body.layout.notes.pn_b, { x: 2, y: 12, w: 8, h: 6, z: 5, open: false });
      const got = await plibFetch(s.base, 'GET', layoutApiPath);
      eq(got.status, 200);
      eq(got.body.corrupt, false);
      eq(got.body.layout.notes.pn_a.x, -8);
      eq(got.body.layout.notes.pn_a.y, -3);
      const detail = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id);
      eq(detail.body.layoutCorrupt, false);
      eq(detail.body.layout.canvas.x, -312.5);
      const file = path.join(root, 'papers', p.id, 'layout.json');
      const savedBytes = fs.readFileSync(file);
      const curBase = saved.body.layout.updatedAt;
      const badBodies = [
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 20001, y: 0, w: 2, h: 2, z: 1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: -20001, y: 0, w: 2, h: 2, z: 1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 0, y: 20001, w: 2, h: 2, z: 1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 0, y: -20001, w: 2, h: 2, z: 1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 0.09 }, notes: {} },
        { canvas: { x: 0, y: 0, zoom: 8.01 }, notes: {} },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 0, y: 0, w: 0, h: 2, z: 1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 0, y: 0, w: 201, h: 2, z: 1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 0, y: 0, w: 2, h: 0, z: 1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 0, y: 0, w: 2, h: 201, z: 1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 0, y: 0, w: 2, h: 2, z: -1, open: true } } },
        { canvas: { x: 0, y: 0, zoom: 1 }, notes: { n: { x: 0, y: 0, w: 2, h: 2, z: 1000000001, open: true } } },
      ];
      for (const body of badBodies) {
        const r = await plibFetch(s.base, 'PUT', layoutApiPath, Object.assign({ baseUpdatedAt: curBase }, body));
        eq(r.status, 422, JSON.stringify(body));
        eq(r.body.code, 'layout_out_of_range', JSON.stringify(body));
        if (!fs.readFileSync(file).equals(savedBytes)) throw new Error('越界布局改动了原文件');
      }
      /* 边界值允许 */
      const boundary = await plibFetch(s.base, 'PUT', layoutApiPath, {
        canvas: { x: 0, y: 0, zoom: 0.1 },
        notes: { pn_b: { x: -20000, y: 20000, w: 1, h: 200, z: 1000000000, open: false } },
        baseUpdatedAt: curBase,
      });
      eq(boundary.status, 200);
      const zoom8 = await plibFetch(s.base, 'PUT', layoutApiPath, {
        canvas: { x: 0, y: 0, zoom: 8 },
        notes: {},
        baseUpdatedAt: boundary.body.layout.updatedAt,
      });
      eq(zoom8.status, 200);
      eq(zoom8.body.layout.canvas.zoom, 8);
    } finally { await s.close(); }
  });

  await ta('T-79 布局边界校验：越界坐标/超范围 zoom/非法尺寸/条目数>5000 各 422 layout_out_of_range 或 layout_too_many_notes、原文件不变；越界样本不通过 paper-layout.schema.json，合法样本两侧都通过', async () => {
    const root = T.tmp('plib-layout-t79');
    store.configure({ root });
    const p = store.createPaper({ title: 'Layout limits' });
    const file = path.join(root, 'papers', p.id, 'layout.json');
    const l0 = store.saveLayout(p.id, {
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_a: { x: 0, y: 0, w: 6, h: 5, z: 1, open: true } },
    }, { baseUpdatedAt: '1970-01-01T00:00:00.000Z' });
    const bytes0 = fs.readFileSync(file);
    const base = l0.updatedAt;
    function expectStoreReject(body, code) {
      let e = null;
      try { store.saveLayout(p.id, body, { baseUpdatedAt: base }); } catch (err) { e = err; }
      if (!e) throw new Error('应拒绝：' + JSON.stringify(body).slice(0, 120));
      if (e.status !== 422) throw new Error('应 422，实得 ' + e.status + '：' + e.message);
      if (code && e.code !== code) throw new Error('应 code=' + code + '，实得 ' + e.code + '：' + e.message);
      if (!fs.readFileSync(file).equals(bytes0)) throw new Error('失败写入改动了原文件');
      return e;
    }
    const mkNotes = st => ({ pn_x: Object.assign({ x: 0, y: 0, w: 6, h: 5, z: 1, open: true }, st) });
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ x: 20001 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ x: -20001 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ y: 20001 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ y: -20001 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ w: 0 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ w: 201 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ h: 0 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ h: 201 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ z: -1 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ z: 1000000001 }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 0.09 }, notes: {} }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 8.01 }, notes: {} }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 0 }, notes: {} }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: NaN, y: 0, zoom: 1 }, notes: {} }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: Infinity }, notes: {} }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ x: NaN }) }, 'layout_out_of_range');
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: mkNotes({ w: Infinity }) }, 'layout_out_of_range');
    let missingFieldErr = null;
    try {
      store.saveLayout(p.id, { canvas: { x: 0, y: 0, zoom: 1 }, notes: { pn_x: { x: 0, y: 0, w: 6, h: 5, open: true } } },
        { baseUpdatedAt: base });
    } catch (e) { missingFieldErr = e; }
    if (!missingFieldErr || missingFieldErr.status !== 422) throw new Error('缺字段应 422');
    if (!fs.readFileSync(file).equals(bytes0)) throw new Error('缺字段失败改动了原文件');
    /* 条目数 >5000 */
    const many = {};
    for (let i = 0; i < 5001; i++) many['n' + i] = { x: 0, y: 0, w: 1, h: 1, z: 0, open: false };
    expectStoreReject({ canvas: { x: 0, y: 0, zoom: 1 }, notes: many }, 'layout_too_many_notes');
    /* schema 对齐 */
    const schema = plibReadSchema('paper-layout.schema.json');
    const legal = {
      schema: 'paper-layout/1',
      paper: p.id,
      canvas: { x: -312.5, y: 48, zoom: 0.75 },
      notes: {
        pn_a: { x: -8, y: 3, w: 6, h: 5, z: 4, open: true },
        pn_b: { x: 2, y: 12, w: 8, h: 6, z: 5, open: false },
      },
      updatedAt: '2026-12-23T12:00:00.000Z',
    };
    eq(plibSchemaErrors(schema, legal, 'layout'), []);
    const legalBoundary = {
      schema: 'paper-layout/1', paper: p.id,
      canvas: { x: 0, y: 0, zoom: 0.1 },
      notes: { pn_b: { x: -20000, y: 20000, w: 1, h: 200, z: 1000000000, open: false } },
      updatedAt: '2026-12-23T12:00:00.000Z',
    };
    eq(plibSchemaErrors(schema, legalBoundary, 'layout'), []);
    /* 存储侧接受合法样本并落盘后仍通过 schema */
    const saved = store.saveLayout(p.id, { canvas: legal.canvas, notes: legal.notes }, { baseUpdatedAt: base });
    eq(saved.canvas.zoom, 0.75);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq(plibSchemaErrors(schema, onDisk, 'layout'), []);
    const badSamples = [
      Object.assign({}, legal, { canvas: { x: 0, y: 0, zoom: 0.09 } }),
      Object.assign({}, legal, { canvas: { x: 0, y: 0, zoom: 8.01 } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 20001, y: 0, w: 6, h: 5, z: 1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: -20001, y: 0, w: 6, h: 5, z: 1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 0, y: 20001, w: 6, h: 5, z: 1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 0, y: -20001, w: 6, h: 5, z: 1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 0, y: 0, w: 0, h: 5, z: 1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 0, y: 0, w: 201, h: 5, z: 1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 0, y: 0, w: 6, h: 0, z: 1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 0, y: 0, w: 6, h: 201, z: 1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 0, y: 0, w: 6, h: 5, z: -1, open: true } } }),
      Object.assign({}, legal, { notes: { pn_a: { x: 0, y: 0, w: 6, h: 5, z: 1000000001, open: true } } }),
    ];
    for (const sample of badSamples) {
      if (plibSchemaErrors(schema, sample, 'layout').length === 0)
        throw new Error('schema 未拒绝越界样本：' + JSON.stringify(sample));
    }
  });

  await ta('T-80 布局损坏提示与重置：F-24 readLayout/HTTP 回默认+corrupt/layoutCorrupt:true、写入 422 layout_corrupt、reset 200 默认布局+_quarantine/<paperId>__layout.json+审计 quarantine、随后可保存、正常文件 409 layout_not_corrupt、缺 confirm 400', async () => {
    const root = T.tmp('plib-layout-t80');
    store.configure({ root });
    const p = store.createPaper({ title: 'Corrupt layout' });
    const file = path.join(root, 'papers', p.id, 'layout.json');
    const badText = '{ broken layout\n';
    fs.writeFileSync(file, badText);
    const badBuf = fs.readFileSync(file);
    const s = await start(T, root);
    try {
      const rl = store.readLayout(p.id);
      eq(rl.corrupt, true);
      eq(rl.layout, {
        schema: 'paper-layout/1', paper: p.id,
        canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: '1970-01-01T00:00:00.000Z',
      });
      eq(store.getLayout(p.id).notes, {});
      const detail = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id);
      eq(detail.status, 200);
      eq(detail.body.layoutCorrupt, true);
      eq(detail.body.layout.canvas, { x: 0, y: 0, zoom: 1 });
      eq(detail.body.layout.notes, {});
      eq(detail.body.layout.updatedAt, '1970-01-01T00:00:00.000Z');
      eq(detail.body.links, []);
      eq(detail.body.linksCorrupt, false);
      const gl = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id + '/layout');
      eq(gl.status, 200);
      eq(gl.body.corrupt, true);
      eq(gl.body.layout.updatedAt, '1970-01-01T00:00:00.000Z');
      if (!fs.readFileSync(file).equals(badBuf)) throw new Error('读取损坏布局改动了原文件');
      const put = await plibFetch(s.base, 'PUT', '/api/paper-library/papers/' + p.id + '/layout', {
        canvas: { x: 1, y: 2, zoom: 1 }, notes: {}, baseUpdatedAt: '1970-01-01T00:00:00.000Z',
      });
      eq(put.status, 422);
      eq(put.body.code, 'layout_corrupt');
      if (!fs.readFileSync(file).equals(badBuf)) throw new Error('写入被拒后损坏布局被改动');
      const resetPath = '/api/paper-library/papers/' + p.id + '/layout/reset';
      const qdir = path.join(root, '_quarantine');
      const noConfirm = await plibFetch(s.base, 'POST', resetPath, {});
      eq(noConfirm.status, 400);
      eq(noConfirm.body.code, 'confirm_required');
      if (!fs.readFileSync(file).equals(badBuf)) throw new Error('缺 confirm 时改动了损坏布局');
      eq(fs.readdirSync(qdir).filter(n => n.includes(p.id)), []);
      const reset = await plibFetch(s.base, 'POST', resetPath, { confirm: true });
      eq(reset.status, 200);
      eq(reset.body.layout, {
        schema: 'paper-layout/1', paper: p.id,
        canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: '1970-01-01T00:00:00.000Z',
      });
      eq(JSON.parse(fs.readFileSync(file, 'utf8')), reset.body.layout);
      const qfile = path.join(qdir, p.id + '__layout.json');
      if (!fs.existsSync(qfile)) throw new Error('布局重置未生成隔离副本');
      if (!fs.readFileSync(qfile).equals(badBuf)) throw new Error('布局隔离副本与原坏文件不一致');
      const qRows = plibAuditRows(root).filter(r => r.action === 'quarantine' && r.paper === p.id);
      eq(qRows.length, 1);
      if (qRows[0].actor !== 'user') throw new Error('布局 quarantine 审计 actor 不对');
      if (Object.keys(qRows[0]).sort().join(',') !== ['action', 'actor', 'at', 'paper'].sort().join(','))
        throw new Error('布局 quarantine 审计字段不纯');
      /* 重置后可保存 */
      const save = await plibFetch(s.base, 'PUT', '/api/paper-library/papers/' + p.id + '/layout', {
        canvas: { x: 5, y: 6, zoom: 1.25 }, notes: {}, baseUpdatedAt: reset.body.layout.updatedAt,
      });
      eq(save.status, 200);
      const gl2 = await plibFetch(s.base, 'GET', '/api/paper-library/papers/' + p.id + '/layout');
      eq(gl2.body.corrupt, false);
      eq(gl2.body.layout.canvas, { x: 5, y: 6, zoom: 1.25 });
      /* 正常文件 409 */
      const beforeBytes = fs.readFileSync(file);
      const normal = await plibFetch(s.base, 'POST', resetPath, { confirm: true });
      eq(normal.status, 409);
      eq(normal.body.code, 'layout_not_corrupt');
      if (!fs.readFileSync(file).equals(beforeBytes)) throw new Error('正常布局 reset 改动了文件');
      eq(plibAuditRows(root).filter(r => r.action === 'quarantine' && r.paper === p.id).length, 1);
      /* 文件不存在同样 409 */
      const p2 = store.createPaper({ title: 'No layout file' });
      const none = await plibFetch(s.base, 'POST', '/api/paper-library/papers/' + p2.id + '/layout/reset', { confirm: true });
      eq(none.status, 409);
      eq(none.body.code, 'layout_not_corrupt');
      if (fs.existsSync(path.join(qdir, p2.id + '__layout.json'))) throw new Error('无布局论文不应产生隔离副本');
      const safe = await plibFetch(s.base, 'GET', '/api/paper-library/safe');
      eq(safe.body.safe, false);
    } finally { await s.close(); }
  });

  await ta('T-93 AI 写关系：远程 Host 无令牌 agent 别名 401/403；回环与带令牌 201 且审计 actor=zcode；非法关系同样 422 link_*', async () => {
    const root = T.tmp('plib-links-t93');
    store.configure({ root });
    const p = store.createPaper({ title: 'Agent links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const { app } = createApp({
      dataDir: T.tmp('plib-links-t93-data'), token: 't', readToken: 'r', paperLibraryRoot: root,
    });
    const srv = await listenOnFetchSafePort(app);
    const base = 'http://127.0.0.1:' + srv.address().port;
    const close = () => new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });
    try {
      const pathLinks = '/api/agent/paper-library/papers/' + p.id + '/links';
      const body = { from: a.id, to: b.id, type: 'supports', label: 'agent' };
      const remote = extra => Object.assign({ Host: 'lxpsystem.example' }, extra || {});
      eq((await rawHttp(base, pathLinks, { method: 'POST', headers: remote(), body })).status, 401);
      eq((await rawHttp(base, pathLinks, { method: 'POST', headers: remote({ Authorization: 'Bearer r' }), body })).status, 403);
      const withToken = await rawHttp(base, pathLinks, { method: 'POST', headers: remote({ Authorization: 'Bearer t' }), body });
      eq(withToken.status, 201);
      const createdToken = JSON.parse(withToken.body);
      if (!/^l_/.test(createdToken.link.id)) throw new Error('agent 建关系 id 前缀不对');
      const loop = await plibFetch(base, 'POST', pathLinks, { from: b.id, to: a.id, type: 'cites', label: 'loop' });
      eq(loop.status, 201);
      eq(loop.body.link.type, 'cites');
      const patched = await plibFetch(base, 'PATCH', '/api/agent/paper-library/links/' + loop.body.link.id,
        { label: 'agent-edit', baseUpdatedAt: loop.body.updatedAt });
      eq(patched.status, 200);
      eq(patched.body.link.label, 'agent-edit');
      let rows = plibAuditRows(root);
      const c1Rows = rows.filter(r => r.action === 'create' && r.link === createdToken.link.id);
      if (!c1Rows.length || c1Rows[0].actor !== 'zcode') throw new Error('带令牌 agent 写关系 actor 应为 zcode');
      const c2Rows = rows.filter(r => r.action === 'create' && r.link === loop.body.link.id);
      if (!c2Rows.length || c2Rows[0].actor !== 'zcode') throw new Error('回环 agent 写关系 actor 应为 zcode');
      const uRows = rows.filter(r => r.action === 'update' && r.link === loop.body.link.id);
      if (!uRows.length || uRows[0].actor !== 'zcode') throw new Error('agent 改关系 actor 应为 zcode');
      const badSelf = await plibFetch(base, 'POST', pathLinks, { from: a.id, to: a.id, type: 'cites' });
      eq(badSelf.status, 422);
      eq(badSelf.body.code, 'link_self_loop');
      const badType = await plibFetch(base, 'POST', pathLinks, { from: a.id, to: b.id, type: 'nope' });
      eq(badType.status, 422);
      eq(badType.body.code, 'link_type_invalid');
      const list = await plibFetch(base, 'GET', '/api/agent/paper-library/papers/' + p.id + '/links');
      eq(list.status, 200);
      eq(list.body.links.length, 2);
      /* 自描述清单含新路由 */
      const desc = await (await fetch(base + '/api/agent')).json();
      const eps = desc.endpoints || [];
      function assertEp(method, pth) {
        const hit = eps.some(function (e) {
          const m = String(e.method || '').toUpperCase();
          return m.split('/').includes(method) && String(e.path) === pth;
        });
        if (!hit) throw new Error('/api/agent 端点清单缺 ' + method + ' ' + pth);
      }
      assertEp('GET', '/api/paper-library/papers/:id');
      assertEp('GET', '/api/paper-library/papers/:id/links');
      assertEp('POST', '/api/paper-library/papers/:id/links');
      assertEp('PATCH', '/api/paper-library/links/:id');
      assertEp('DELETE', '/api/paper-library/links/:id');
      assertEp('POST', '/api/paper-library/papers/:id/layout/reset');
      assertEp('POST', '/api/paper-library/papers/:id/links/reset');
    } finally { await close(); }
  });

  await ta('T-94 完整性报告含关系：正常 links 数量正确；悬空 danglingLinks 列 {paper,link,missing}；损坏 links 进 bad 并隔离、原文件不动；readOnly 报告不写隔离/审计', async () => {
    const root = T.tmp('plib-integrity-t94');
    store.configure({ root });
    const pGood = store.createPaper({ title: 'Good links' });
    const ga = store.createNote(pGood.id, { body: 'ga' });
    const gb = store.createNote(pGood.id, { body: 'gb' });
    store.createLink(pGood.id, { from: ga.id, to: gb.id, type: 'supports', label: 'ok1' });
    store.createLink(pGood.id, { from: gb.id, to: ga.id, type: 'cites', label: 'ok2' });
    const pDangle = store.createPaper({ title: 'Dangling' });
    const da = store.createNote(pDangle.id, { body: 'da' });
    const db = store.createNote(pDangle.id, { body: 'db' });
    const dl = store.createLink(pDangle.id, { from: da.id, to: db.id, type: 'refutes', label: 'd' }).link;
    store.deleteNote(db.id, { baseUpdatedAt: db.updatedAt, baseContentHash: db.contentHash });
    const pBad = store.createPaper({ title: 'Bad links' });
    store.createNote(pBad.id, { body: 'e' });
    const badFile = path.join(root, 'papers', pBad.id, 'links.json');
    const badText = '{ broken links for t94\n';
    fs.writeFileSync(badFile, badText);
    const badBuf = fs.readFileSync(badFile);
    const qdir = path.join(root, '_quarantine');
    const report = store.integrityCheck();
    eq(report.links, 2);
    eq(report.danglingLinks, [{ paper: pDangle.id, link: dl.id, missing: [db.id] }]);
    const badEntry = report.bad.find(x => x.paper === pBad.id && x.what === 'links');
    if (!badEntry) throw new Error('integrity 未报告坏 links：' + JSON.stringify(report.bad));
    const q = report.quarantined.find(x => x.paper === pBad.id && x.file === 'links.json');
    if (!q || q.copy !== pBad.id + '__links.json') throw new Error('integrity 未隔离 links.json');
    const qfile = path.join(qdir, pBad.id + '__links.json');
    if (!fs.existsSync(qfile)) throw new Error('缺 links 隔离副本');
    if (!fs.readFileSync(qfile).equals(badBuf)) throw new Error('links 隔离副本内容不对');
    if (!fs.readFileSync(badFile).equals(badBuf)) throw new Error('integrity 改动了坏 links 原文件');
    if (!plibAuditRows(root).some(r => r.action === 'quarantine' && r.paper === pBad.id && r.actor === 'system'))
      throw new Error('integrity 隔离未写 audit');
    /* readOnly：新增一份坏文件，只报告不写隔离/审计 */
    const pRO = store.createPaper({ title: 'ReadOnly bad' });
    const roFile = path.join(root, 'papers', pRO.id, 'links.json');
    const roText = '{ broken ro links\n';
    fs.writeFileSync(roFile, roText);
    const roBuf = fs.readFileSync(roFile);
    const qBefore = fs.readdirSync(qdir).slice().sort();
    const auditBefore = plibAuditRows(root).length;
    const ro = store.integrityCheck({ readOnly: true });
    eq(ro.links, 2);
    if (!ro.bad.some(x => x.paper === pRO.id && x.what === 'links'))
      throw new Error('readOnly 报告缺坏 links：' + JSON.stringify(ro.bad));
    eq(ro.quarantined, []);
    eq(fs.readdirSync(qdir).slice().sort(), qBefore);
    eq(plibAuditRows(root).length, auditBefore);
    if (!fs.readFileSync(roFile).equals(roBuf)) throw new Error('readOnly 改动了坏 links 文件');
    if (fs.existsSync(path.join(qdir, pRO.id + '__links.json'))) throw new Error('readOnly 不应写隔离副本');
    /* HTTP + READ_TOKEN 同样只读 */
    const { app } = createApp({
      dataDir: T.tmp('plib-integrity-t94-data'), token: 't', readToken: 'r', paperLibraryRoot: root,
    });
    const srv = await listenOnFetchSafePort(app);
    const base = 'http://127.0.0.1:' + srv.address().port;
    const close = () => new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); });
    try {
      const res = await rawHttp(base, '/api/paper-library/integrity', {
        headers: { Host: 'lxpsystem.example', Authorization: 'Bearer r' },
      });
      eq(res.status, 200);
      const body = JSON.parse(res.body);
      eq(body.links, 2);
      if (!body.bad.some(x => x.paper === pRO.id && x.what === 'links'))
        throw new Error('HTTP 只读完整性报告缺坏 links');
      eq(body.quarantined, []);
      eq(fs.readdirSync(qdir).slice().sort(), qBefore);
      eq(plibAuditRows(root).length, auditBefore);
      if (!fs.readFileSync(roFile).equals(roBuf)) throw new Error('HTTP 只读完整性改动了坏 links 文件');
    } finally { await close(); }
  });

  await ta('T-60 损坏笔记不连带损坏合法 links.json：端点按文件名判定、GET 保留连线、可改、integrity 不报 links bad、正常文件 reset 409', async () => {
    const root = T.tmp('plib-links-corrupt-note');
    store.configure({ root });
    const p = store.createPaper({ title: 'Corrupt note vs valid links' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const created = store.createLink(p.id, { from: a.id, to: b.id, type: 'supports', label: 'valid' });
    const bFile = path.join(root, 'papers', p.id, 'notes', b.id + '.md');
    fs.writeFileSync(bFile, 'not a valid note file\n');
    const got = store.getLinks(p.id);
    eq(got.corrupt, false);
    eq(got.links.length, 1);
    eq(got.links[0].id, created.link.id);
    eq(got.dangling, []);
    /* 改标签仍可用（resolveLink 的端点集合也按文件名） */
    const upd = store.updateLink(created.link.id, { label: 'still editable' }, { baseUpdatedAt: created.updatedAt });
    eq(upd.link.label, 'still editable');
    /* 完整性：只报坏笔记，不把合法 links.json 记入 bad/隔离 */
    const report = store.integrityCheck();
    if (!report.bad.some(x => x.paper === p.id && x.what === 'note'))
      throw new Error('integrity 未报告坏笔记：' + JSON.stringify(report.bad));
    if (report.bad.some(x => x.paper === p.id && x.what === 'links'))
      throw new Error('合法 links.json 被误报损坏：' + JSON.stringify(report.bad));
    eq(report.links, 1);
    eq(report.danglingLinks, []);
    if (report.quarantined.some(x => x.paper === p.id && x.file === 'links.json'))
      throw new Error('合法 links.json 被误隔离：' + JSON.stringify(report.quarantined));
    if (fs.existsSync(path.join(root, '_quarantine', p.id + '__links.json')))
      throw new Error('不应产生 links.json 隔离副本');
    /* 正常 links.json 调 resetLinks 应 409 links_not_corrupt，不能清空有效连线 */
    let resetErr = null;
    try { store.resetLinks(p.id); } catch (e) { resetErr = e; }
    if (!resetErr) throw new Error('未损坏的 links.json 不应被 resetLinks 重置');
    eq(resetErr.status, 409);
    eq(resetErr.code, 'links_not_corrupt');
    eq(store.getLinks(p.id).links.length, 1);
    eq(store.getLinks(p.id).links[0].label, 'still editable');
  });

  await ta('T-79 布局写入必填与类型校验：notes 缺失/null/空串/数组 422、__proto__ 键 422、updatedAt 非 ISO 视同损坏且保存 422 layout_corrupt', async () => {
    const root = T.tmp('plib-layout-t79b');
    store.configure({ root });
    const p = store.createPaper({ title: 'Layout required fields' });
    const file = path.join(root, 'papers', p.id, 'layout.json');
    const canvas = { x: 0, y: 0, zoom: 1 };
    const l0 = store.saveLayout(p.id, {
      canvas, notes: { pn_a: { x: 0, y: 0, w: 6, h: 5, z: 1, open: true } },
    }, { baseUpdatedAt: '1970-01-01T00:00:00.000Z' });
    const bytes0 = fs.readFileSync(file);
    const base = l0.updatedAt;
    function rejectStore(body) {
      let e = null;
      try { store.saveLayout(p.id, body, { baseUpdatedAt: base }); } catch (err) { e = err; }
      if (!e) throw new Error('应拒绝：' + JSON.stringify(body));
      eq(e.status, 422);
      if (!fs.readFileSync(file).equals(bytes0)) throw new Error('拒绝改动了原文件');
      return e;
    }
    rejectStore({ canvas });
    rejectStore({ canvas, notes: null });
    rejectStore({ canvas, notes: '' });
    rejectStore({ canvas, notes: [] });
    rejectStore({ canvas, notes: 'abc' });
    const protoBody = JSON.parse(
      '{"canvas":{"x":0,"y":0,"zoom":1},"notes":{"__proto__":{"x":1,"y":2,"w":3,"h":4,"z":1,"open":true}}}'
    );
    const eProto = rejectStore(protoBody);
    if (!/非法/.test(eProto.message || '')) throw new Error('__proto__ 拒绝消息不对：' + eProto.message);
    /* HTTP PUT 同样 422（notes 不会被当成 {} 静默清空已有布局） */
    const s = await start(T, root);
    try {
      const url = '/api/paper-library/papers/' + p.id + '/layout';
      const badHttpBodies = [
        { canvas, baseUpdatedAt: base },
        { canvas, notes: null, baseUpdatedAt: base },
        { canvas, notes: '', baseUpdatedAt: base },
      ];
      protoBody.baseUpdatedAt = base;
      badHttpBodies.push(protoBody);
      for (const body of badHttpBodies) {
        const r = await plibFetch(s.base, 'PUT', url, body);
        eq(r.status, 422);
        if (!fs.readFileSync(file).equals(bytes0)) throw new Error('HTTP 422 改动了原文件：' + JSON.stringify(body).slice(0, 80));
      }
      const g = await plibFetch(s.base, 'GET', url);
      eq(g.status, 200);
      eq(g.body.corrupt, false);
      eq(g.body.layout.notes.pn_a.x, 0);
    } finally { await s.close(); }
    /* updatedAt 不可解析：读取视同损坏，写入 422 layout_corrupt，原文件不动 */
    const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
    doc.updatedAt = 'garbage';
    const badText = JSON.stringify(doc, null, 2) + '\n';
    fs.writeFileSync(file, badText);
    const rl = store.readLayout(p.id);
    eq(rl.corrupt, true);
    eq(rl.layout.notes, {});
    eq(rl.layout.updatedAt, '1970-01-01T00:00:00.000Z');
    let eTs = null;
    try { store.saveLayout(p.id, { canvas, notes: {} }, { baseUpdatedAt: base }); } catch (e) { eTs = e; }
    if (!eTs) throw new Error('坏 updatedAt 的布局应拒绝保存');
    eq(eTs.status, 422);
    eq(eTs.code, 'layout_corrupt');
    eq(fs.readFileSync(file, 'utf8'), badText);
  });

  await ta('T-88 改标签服务端校验：PATCH tags 数组 200 并 trim/去重，非数组 422 且原笔记不变', async () => {
    const root = T.tmp('plib-tags-t88');
    store.configure({ root });
    const p = store.createPaper({ title: 'Tags server' });
    const n = store.createNote(p.id, { body: 'tag body', tags: ['old'] });
    const file = path.join(root, 'papers', p.id, 'notes', n.id + '.md');
    const s = await start(T, root);
    try {
      const url = '/api/paper-library/notes/' + n.id;
      const ok = await plibFetch(s.base, 'PATCH', url, {
        body: 'tag body 2', tags: ['  alpha ', 'beta', 'alpha', ''],
        baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash,
      });
      eq(ok.status, 200);
      eq(ok.body.note.tags, ['alpha', 'beta']);
      eq(ok.body.note.body, 'tag body 2');
      const bytesOk = fs.readFileSync(file);
      const base2 = ok.body.note.updatedAt;
      const hash2 = ok.body.note.contentHash;
      for (const badTags of ['not-array', 123, { a: 1 }, null, [123, { x: 1 }], ['ok', null]]) {
        const r = await plibFetch(s.base, 'PATCH', url, {
          body: 'should not save', tags: badTags, baseUpdatedAt: base2, baseContentHash: hash2,
        });
        eq(r.status, 422);
        if (!/tags/.test(r.body.error || '')) throw new Error('422 未说明 tags：' + JSON.stringify(r.body));
        if (!fs.readFileSync(file).equals(bytesOk)) throw new Error('非法 tags 改动了原笔记：' + JSON.stringify(badTags));
      }
      const still = store.getNote(n.id);
      eq(still.body, 'tag body 2');
      eq(still.tags, ['alpha', 'beta']);
    } finally { await s.close(); }
  });

  await ta('T-62 软删端点识别：notes/ 下带 deletedAt 的笔记不算 active（createLink 422、getLinks dangling、integrity danglingLinks），_trash/<p>/notes 同样按已删', async () => {
    const root = T.tmp('plib-softdel-endpoint');
    store.configure({ root });
    const p = store.createPaper({ title: 'Soft deleted endpoints' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const created = store.createLink(p.id, { from: a.id, to: b.id, type: 'supports', label: 'ok' });
    const bFile = path.join(root, 'papers', p.id, 'notes', b.id + '.md');
    const bText = fs.readFileSync(bFile, 'utf8');
    if (!bText.includes('deletedAt: null')) throw new Error('测试夹具缺 deletedAt: null');
    /* 有效软删：front matter deletedAt 非空但文件仍留在 notes/ */
    fs.writeFileSync(bFile, bText.replace('deletedAt: null', 'deletedAt: 2026-12-22T12:01:00.000Z'));
    eq(store.listNotes(p.id).map(x => x.id), [a.id], '软删笔记不应出现在 listNotes');
    await rejects(() => store.getNote(b.id), 404);
    const linkBytes = fs.readFileSync(path.join(root, 'papers', p.id, 'links.json'), 'utf8');
    const gl = store.getLinks(p.id);
    eq(gl.corrupt, false);
    eq(gl.links.length, 1);
    eq(gl.dangling, [created.link.id], '软删端点应进 dangling');
    const c = await rejects(() => store.createLink(p.id, { from: a.id, to: b.id, type: 'refutes' }),
      422);
    eq(c.code, 'link_endpoint_missing');
    eq(fs.readFileSync(path.join(root, 'papers', p.id, 'links.json'), 'utf8'), linkBytes);
    const report = store.integrityCheck();
    eq(report.links, 1);
    if (report.bad.some(x => x.paper === p.id && x.what === 'links'))
      throw new Error('软删端点不应把 links.json 判损坏：' + JSON.stringify(report.bad));
    const dl = report.danglingLinks.find(x => x.paper === p.id && x.link === created.link.id);
    if (!dl) throw new Error('integrity danglingLinks 缺该悬空连线：' + JSON.stringify(report.danglingLinks));
    eq(dl.missing, [b.id]);
    /* 旧路径 _trash/<paperId>/notes/<id>.md 同样按已删（不是 active）；恢复论文/合并后可出现该布局 */
    const trashNotesDir = path.join(root, '_trash', p.id, 'notes');
    fs.mkdirSync(trashNotesDir, { recursive: true });
    fs.renameSync(bFile, path.join(trashNotesDir, b.id + '.md'));
    const gl2 = store.getLinks(p.id);
    eq(gl2.corrupt, false);
    eq(gl2.dangling, [created.link.id]);
    const c2 = await rejects(() => store.createLink(p.id, { from: a.id, to: b.id, type: 'extends' }),
      422);
    eq(c2.code, 'link_endpoint_missing');
  });

  await ta('T-79 布局首写 baseUpdatedAt 校验：无 layout.json 时错误/未来 base 409 updated_at_mismatch 不建文件，默认 1970 基准成功且 updatedAt 服务端当前时间单调', async () => {
    const root = T.tmp('plib-layout-firstbase');
    store.configure({ root });
    const p = store.createPaper({ title: 'First layout base' });
    const file = path.join(root, 'papers', p.id, 'layout.json');
    const body = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} };
    const eFuture = await rejects(() => store.saveLayout(p.id, body,
      { baseUpdatedAt: '2099-01-01T00:00:00.000Z' }), 409);
    eq(eFuture.code, 'updated_at_mismatch');
    eq(eFuture.serverVersion.updatedAt, '1970-01-01T00:00:00.000Z');
    if (fs.existsSync(file)) throw new Error('409 不应创建 layout.json');
    const eGarbage = await rejects(() => store.saveLayout(p.id, body,
      { baseUpdatedAt: 'garbage' }), 409);
    eq(eGarbage.code, 'updated_at_mismatch');
    eq(eGarbage.serverVersion.updatedAt, '1970-01-01T00:00:00.000Z');
    if (fs.existsSync(file)) throw new Error('非法 base 不应创建 layout.json');
    const nowMs = Date.now();
    const saved = store.saveLayout(p.id, body, { baseUpdatedAt: '1970-01-01T00:00:00.000Z' });
    if (saved.updatedAt === '2099-01-01T00:00:00.000Z') throw new Error('updatedAt 不应取客户端 base');
    const savedMs = Date.parse(saved.updatedAt);
    if (!Number.isFinite(savedMs) || savedMs < nowMs - 5000 || savedMs > nowMs + 5000)
      throw new Error('首写 updatedAt 应为服务端当前时间：' + saved.updatedAt);
    const saved2 = store.saveLayout(p.id, { canvas: { x: 1, y: 1, zoom: 1 }, notes: {} },
      { baseUpdatedAt: saved.updatedAt });
    if (!(Date.parse(saved2.updatedAt) > Date.parse(saved.updatedAt)))
      throw new Error('后续写入 updatedAt 应单调递增');
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    eq(onDisk.updatedAt, saved2.updatedAt);
  });

  await ta('T-60 links.json 底层读取失败（目录/不可读）：GET links corrupt:true、PATCH/DELETE 422 links_corrupt，原路径内容不变', async () => {
    const root = T.tmp('plib-links-readerr');
    store.configure({ root });
    const p = store.createPaper({ title: 'Links read error' });
    const a = store.createNote(p.id, { body: 'a' });
    const b = store.createNote(p.id, { body: 'b' });
    const created = store.createLink(p.id, { from: a.id, to: b.id, type: 'supports', label: 'ok' });
    const file = path.join(root, 'papers', p.id, 'links.json');
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    const gl = store.getLinks(p.id);
    eq(gl.corrupt, true);
    eq(gl.links, []);
    eq(gl.updatedAt, '1970-01-01T00:00:00.000Z');
    const base = created.updatedAt;
    const ePatch = await rejects(() => store.updateLink(created.link.id, { label: 'x' }, { baseUpdatedAt: base }), 422);
    eq(ePatch.code, 'links_corrupt');
    const eDel = await rejects(() => store.deleteLink(created.link.id, { baseUpdatedAt: base }), 422);
    eq(eDel.code, 'links_corrupt');
    if (!fs.statSync(file).isDirectory()) throw new Error('PATCH/DELETE 不应替换 links.json 目录');
    /* HTTP 同样 422 links_corrupt */
    const s = await start(T, root);
    try {
      const rp = await plibFetch(s.base, 'PATCH', '/api/paper-library/links/' + created.link.id,
        { label: 'x', baseUpdatedAt: base });
      eq(rp.status, 422);
      eq(rp.body.code, 'links_corrupt');
      const rd = await plibFetch(s.base, 'DELETE', '/api/paper-library/links/' + created.link.id,
        { baseUpdatedAt: base });
      eq(rd.status, 422);
      eq(rd.body.code, 'links_corrupt');
      if (!fs.statSync(file).isDirectory()) throw new Error('HTTP 写不应替换 links.json 目录');
    } finally { await s.close(); }
  });
}
