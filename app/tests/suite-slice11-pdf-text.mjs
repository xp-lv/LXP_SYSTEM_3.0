/* 切片 11 验收测试套件（K-131）：T-285..T-294，每编号恰好一个字面 ta 块。
   隔离铁律：只用 T.tmp() 临时目录与 listen(0, '127.0.0.1') 随机回环端口；
   不读真实 paper-library/、app/data/、~/.zcode、~/.lxp，不碰 8081/23119；
   安装器一律 --home 传临时目录；stdio MCP 子进程关 stdin 走 EOF 优雅退出。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import { extractPdfPagesText } from '../paper-pdf-text.js';
import { validatePdfBuffer } from '../paper-library-store.js';
import { callTool, TOOL_DEFS } from '../../tools/lxp-paper-mcp.mjs';
import { makeTestPdf } from './helpers-paper-mig.mjs';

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
function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function repoFile(rel) {
  return fileURLToPath(new URL('../../' + rel, import.meta.url));
}
async function captureReject(fn) {
  try { await fn(); } catch (e) { return e; }
  throw new Error('预期 Promise reject，但实际 resolve');
}

/* IC11-3 契约夹具（逐字原样复制自已验证参考实现） */
function pdfEsc(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

export function makeObjStmPdf(pagesSpec) {
  const pages = Array.isArray(pagesSpec) && pagesSpec.length ? pagesSpec : ['ObjStm page one'];
  const objStmId = 4;
  let next = 5;
  const pageObjs = [];
  const contentStreams = [];
  for (const p of pages) {
    const lines = Array.isArray(p) ? p.map(String) : String(p).split('\n');
    const cId = next++;
    const pgId = next++;
    let stream = '';
    let y = 720;
    for (const line of lines) {
      if (line !== '') stream += 'BT /F1 12 Tf 72 ' + y + ' Td (' + pdfEsc(line) + ') Tj ET\n';
      y -= 16;
    }
    contentStreams.push({ id: cId, stream: Buffer.from(stream, 'latin1') });
    pageObjs.push({ id: pgId, cId });
  }
  const xrefId = next;
  const maxId = xrefId;

  const compObjs = [
    { id: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
    { id: 2, body: '<< /Type /Pages /Kids [' + pageObjs.map((p) => p.id + ' 0 R').join(' ') + '] /Count ' + pageObjs.length + ' >>' },
    { id: 3, body: '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>' },
    ...pageObjs.map((p) => ({
      id: p.id,
      body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ' + p.cId + ' 0 R >>',
    })),
  ];

  const headerParts = [];
  const bodyParts = [];
  let bodyOff = 0;
  for (const o of compObjs) {
    headerParts.push(String(o.id), String(bodyOff));
    bodyParts.push(o.body);
    bodyOff += Buffer.byteLength(o.body, 'latin1') + 1;
  }
  const header = headerParts.join(' ') + ' ';
  const rawObjStm = Buffer.from(header + bodyParts.join(' ') + ' ', 'latin1');
  const compressedObjStm = zlib.deflateSync(rawObjStm);

  const chunks = [];
  let pos = 0;
  function pushBuf(b) { chunks.push(b); pos += b.length; }
  function pushStr(s) { pushBuf(Buffer.from(s, 'latin1')); }

  pushStr('%PDF-1.5\n%\xE2\xE3\xCF\xD3\n');
  const offsets = new Map();
  const compIndexById = new Map(compObjs.map((o, i) => [o.id, i]));

  offsets.set(objStmId, pos);
  pushStr(objStmId + ' 0 obj\n<< /Type /ObjStm /N ' + compObjs.length + ' /First ' + Buffer.byteLength(header, 'latin1') + ' /Length ' + compressedObjStm.length + ' /Filter /FlateDecode >>\nstream\n');
  pushBuf(compressedObjStm);
  pushStr('\nendstream\nendobj\n');

  for (const c of contentStreams) {
    offsets.set(c.id, pos);
    pushStr(c.id + ' 0 obj\n<< /Length ' + c.stream.length + ' >>\nstream\n');
    pushBuf(c.stream);
    pushStr('endstream\nendobj\n');
  }

  const xrefOffset = pos;
  offsets.set(xrefId, xrefOffset);
  const xrefData = Buffer.alloc((maxId + 1) * 7, 0);
  function writeEntry(num, type, f2, f3) {
    const b = num * 7;
    xrefData[b] = type;
    xrefData.writeUInt32BE(f2 >>> 0, b + 1);
    xrefData.writeUInt16BE(f3 & 0xffff, b + 5);
  }
  writeEntry(0, 0, 0, 65535);
  for (let id = 1; id <= maxId; id++) {
    if (compIndexById.has(id)) writeEntry(id, 2, objStmId, compIndexById.get(id));
    else writeEntry(id, 1, offsets.get(id), 0);
  }
  const compXref = zlib.deflateSync(xrefData);
  pushStr(xrefId + ' 0 obj\n<< /Type /XRef /Size ' + (maxId + 1) + ' /Root 1 0 R /Index [0 ' + (maxId + 1) + '] /W [1 4 2] /Length ' + compXref.length + ' /Filter /FlateDecode >>\nstream\n');
  pushBuf(compXref);
  pushStr('\nendstream\nendobj\nstartxref\n' + xrefOffset + '\n%%EOF\n');
  return Buffer.concat(chunks);
}

/* 标准 xref 表 + 自定义内容流单页 PDF（复现右边缘 TJ 截断与跨行误配） */
function makeClassicXrefPdf(contentLines) {
  const streamBuf = Buffer.from(contentLines.join('\n') + '\n', 'latin1');
  const bodies = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [4 0 R] /Count 1 >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents 5 0 R >>',
  ];
  const chunks = [];
  const offsets = [0];
  let pos = 0;
  function push(b) {
    const buf = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1');
    chunks.push(buf);
    pos += buf.length;
  }
  push('%PDF-1.4\n');
  bodies.forEach((body, i) => {
    const id = i + 1;
    offsets[id] = pos;
    push(id + ' 0 obj\n' + body + '\nendobj\n');
  });
  offsets[5] = pos;
  push('5 0 obj\n<< /Length ' + streamBuf.length + ' >>\nstream\n');
  push(streamBuf);
  push('endstream\nendobj\n');
  const xrefOff = pos;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let id = 1; id <= 5; id++) xref += String(offsets[id]).padStart(10, '0') + ' 00000 n \n';
  push(xref);
  push('trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n' + xrefOff + '\n%%EOF\n');
  return Buffer.concat(chunks);
}

/* IC11-2 本地起隔离服务（支持注入 pdfTextExtractImpl） */
async function startCustomServer(T, extraOpts) {
  const dataDir = T.tmp('s11-data');
  const root = T.tmp('s11-plib');
  const deliverablesRoot = T.tmp('s11-deliv');
  const opts = Object.assign({
    dataDir,
    paperLibraryRoot: root,
    deliverablesRoot,
    reanchorStagingDir: T.tmp('s11-reanchor-stage'),
    token: 't',
  }, extraOpts || {});
  const { app } = createApp(opts);
  const srv = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  const base = 'http://127.0.0.1:' + srv.address().port;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { if (typeof app.locals.cleanupReanchorPlans === 'function') app.locals.cleanupReanchorPlans(); } catch (_) {}
    try {
      const hub = app.locals.paperEventHub;
      if (hub && typeof hub.close === 'function') hub.close();
    } catch (_) {}
    try { if (typeof srv.closeAllConnections === 'function') srv.closeAllConnections(); } catch (_) {}
    if (srv.listening) await new Promise(r => srv.close(() => r()));
  }
  return { base, srv, app, dataDir, root, deliverablesRoot, close };
}

async function req(base, pathname, opts) {
  const o = opts || {};
  const init = { method: o.method || 'GET', headers: { Authorization: 'Bearer t' } };
  if (o.json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(o.json);
  } else if (o.raw !== undefined) {
    init.headers['Content-Type'] = o.contentType || 'application/pdf';
    init.body = o.raw;
  }
  const r = await fetch(base + pathname, init);
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  return { status: r.status, headers: r.headers, text, body };
}

async function createPaperWithPdf(base, title, pdfBuf) {
  const r = await req(base, '/api/paper-library/papers', { method: 'POST', json: { title } });
  must(r.status === 201 && r.body && r.body.paper && r.body.paper.id, '建论文应 201：' + r.status + ' ' + r.text);
  const paperId = r.body.paper.id;
  const up = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/pdf', {
    method: 'POST', raw: pdfBuf, contentType: 'application/pdf',
  });
  must(up.status === 201 && up.body && up.body.paper && up.body.paper.pdf,
    '上传 PDF 应 201：' + up.status + ' ' + up.text);
  return up.body.paper;
}

function snapshotFor(paper, o) {
  const opts = o || {};
  const anchor = Object.assign({ page: 1, rects: [[0.1, 0.08, 0.5, 0.12]], quote: 'Gaussian kernel mapping alpha' }, opts.anchor || {});
  const quote = opts.quote !== undefined ? opts.quote : (anchor.quote || '');
  return {
    paperId: paper.id,
    pdfId: paper.pdf ? paper.pdf.id : null,
    anchor,
    quote,
    selectedText: opts.selectedText !== undefined ? opts.selectedText : quote,
    contextBefore: opts.contextBefore !== undefined ? opts.contextBefore : '',
    contextAfter: opts.contextAfter !== undefined ? opts.contextAfter : '',
    currentPage: opts.currentPage !== undefined ? opts.currentPage : anchor.page,
  };
}

export async function run(T) {
  const { ta } = T;

  /* ================= T-285 ================= */
  await ta('T-285 ObjStm+XRef PDF 端到端 /pages-text 与 includePages 真实提取', async () => {
    const buf = makeObjStmPdf([
      ['Gaussian kernel mapping alpha', 'second line of page one'],
      ['Beta scattering contrast eq 5', 'BetaScatteringUnique55'],
    ]);
    const latin = buf.toString('latin1');
    must(latin.includes('/ObjStm'), '裸字节应含 /ObjStm');
    must(!latin.includes('/Type /Page'), '裸字节不应含未压缩 /Type /Page');
    must(!/\d+\s+\d+\s+obj\s*<<\s*\/Type\s*\/Page\b/.test(latin), '裸字节不含 N G obj /Type /Page 对象头');
    eq(validatePdfBuffer(buf).pages, 2, 'validatePdfBuffer(buf).pages === 2');

    let srv = null;
    try {
      srv = await startCustomServer(T);
      const paper = await createPaperWithPdf(srv.base, 'Slice11 T285 ObjStm', buf);
      eq(paper.pdf.pages, 2, '上传返回 paper.pdf.pages=2');
      const pg = await req(srv.base, '/api/paper-library/context/page', {
        method: 'POST', json: { paperId: paper.id, currentPage: 2 },
      });
      eq(pg.status, 200, 'POST /context/page 应 200：' + pg.text);

      const r = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/pages-text?pages=1,2');
      eq(r.status, 200, '/pages-text 应 200：' + r.text);
      eq(r.headers.get('cache-control'), 'no-store', 'pages-text Cache-Control no-store');
      eqj(Object.keys(r.body).sort(), ['pages', 'paperId', 'pdfId', 'totalPages', 'warnings'], '/pages-text 恰 5 键');
      eq(r.body.totalPages, 2, 'totalPages=2');
      eq(r.body.paperId, paper.id, 'paperId 匹配');
      eqj(r.body.pages.map(x => x.page), [1, 2], '页码升序 [1,2]');
      for (const item of r.body.pages) {
        eqj(Object.keys(item).sort(), ['page', 'text', 'truncated'], 'pages 元素 {page,text,truncated}');
        eq(item.truncated, false, '短文本不截断');
      }
      must(r.body.pages[0].text.includes('Gaussian kernel mapping alpha') &&
        r.body.pages[0].text.includes('second line of page one'), '第 1 页含两行已知文本');
      must(r.body.pages[1].text.includes('Beta scattering contrast eq 5') &&
        r.body.pages[1].text.includes('BetaScatteringUnique55'), '第 2 页含 Beta 已知句与唯一词');

      const ra = await req(srv.base, '/api/agent/paper-library/papers/' + encodeURIComponent(paper.id) + '/pages-text?pages=2,1');
      eq(ra.status, 200, 'agent 前缀 /pages-text 同契约 200');
      eqj(ra.body.pages.map(x => x.page), [1, 2], 'agent 前缀乱序请求升序输出');

      const cur = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(paper.id) + '&includePages=1');
      eq(cur.status, 200, 'includePages=1 应 200');
      eq(cur.body.found, true, 'includePages found:true');
      must(typeof cur.body.pageText === 'string' && cur.body.pageText.includes('BetaScatteringUnique55'),
        'pageText 含当前页唯一词 BetaScatteringUnique55：' + cur.body.pageText);
      must(!('pageTextError' in cur.body), '成功路径不携带 pageTextError');

      const safe = await req(srv.base, '/api/paper-library/safe');
      eq(safe.status, 200, '/safe 200');
      eq(safe.body.safe, false, 'safe:false');
      eq(safe.body.state, 'ready', 'state:ready');
    } finally {
      if (srv) await srv.close();
    }
  });

  /* ================= T-286 ================= */
  await ta('T-286 多行转义括号多页 ObjStm 夹具的 rect 与 text/items 顺序对齐', async () => {
    const pagesSpec = [
      ['Gaussian (alpha) kernel mapping', 'second line with (parens)'],
      ['Beta scattering contrast eq 5', 'gamma delta epsilon zeta'],
      ['Third page unique marker Omega42', 'another (line) here'],
    ];
    const buf = makeObjStmPdf(pagesSpec);
    const out = await extractPdfPagesText(buf);
    eq(out.totalPages, pagesSpec.length, 'totalPages 等于页数 3');
    eqj(out.pages.map(p => p.page), [1, 2, 3], 'pages 页码严格升序');
    must(Array.isArray(out.warnings), '顶层 warnings 为数组');
    for (const pg of out.pages) {
      must(typeof pg.text === 'string' && pg.text.length > 0, '每页 text 非空');
      must(!('warning' in pg), '非空页不设 warning 键');
      must(Array.isArray(pg.items) && pg.items.length >= 2, '每页至少 2 个 item');
      for (const it of pg.items) {
        must(typeof it.str === 'string' && it.str.trim().length > 0, 'item.str 为非空白字符串');
        must(Array.isArray(it.rect) && it.rect.length === 4, 'item.rect 为 4 元数组');
        must(it.rect.every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1), 'rect 各值在 0..1');
        must(it.rect[2] > it.rect[0] && it.rect[3] > it.rect[1], 'rect 严格 x2>x1 且 y2>y1');
      }
      /* 与 paper-reanchor.js buildPageIndex 相同的顺序对齐规则 */
      const rawText = pg.text;
      let cursor = 0;
      for (let idx = 0; idx < pg.items.length; idx++) {
        const s = pg.items[idx].str;
        let pos = cursor;
        let ok = true;
        for (let k = 0; k < s.length; k++) {
          const ch = s[k];
          while (pos < rawText.length && rawText[pos] !== ch && /\s/.test(rawText[pos])) pos++;
          if (pos < rawText.length && rawText[pos] === ch) pos++;
          else { ok = false; break; }
        }
        must(ok, '第 ' + pg.page + ' 页第 ' + idx + ' 个 item 在 text 中顺序对齐失败：' + s);
        cursor = pos;
      }
    }
    must(out.pages[0].items[0].rect[1] < 0.25, '左上原点首行 y1 < 0.25：' + out.pages[0].items[0].rect[1]);
    must(out.pages[0].text.includes('(alpha)') && out.pages[0].text.includes('(parens)'), '转义括号解码还原');

    const blankOut = await extractPdfPagesText(makeObjStmPdf(['', ['Real text line on page two']]));
    eq(blankOut.totalPages, 2, '空页夹具 totalPages=2');
    eq(blankOut.pages[0].text, '', '空页 text 为空串');
    eq(blankOut.pages[0].warning, 'no_text', '空页带 warning:no_text');
    must(blankOut.warnings.includes('no_text:1'), '顶层 warnings 汇总 no_text:1');

    /* 回归：右边缘截断项不得被算子表 showText 跨行改写，items.str 与 text 严格来自 pdf.js */
    const edgePdf = makeClassicXrefPdf([
      'BT /F1 12 Tf 540 700 Td [(Alphabeta) -600 (Gamma) -600 (Delta)] TJ ET',
      'BT /F1 12 Tf 72 680 Td (Gamma radiation scattering coefficient) Tj ET',
    ]);
    eq(validatePdfBuffer(edgePdf).pages, 1, '右边缘 TJ 夹具 validatePdfBuffer 页数为 1');
    const edgeOut = await extractPdfPagesText(edgePdf);
    const edgePg = edgeOut.pages[0];
    eqj(edgePg.items.map(it => it.str),
      ['Alphabeta', 'Ga', 'Gamma radiation scattering coefficient'],
      'items.str 保持 pdf.js 原始分块不被后续 run 覆盖');
    eq(edgePg.text, 'Alphabeta Ga\nGamma radiation scattering coefficient',
      'text 严格由原始 items.str 按 hasEOL 拼接，无伪造跨行句');
    must(!edgePg.text.includes('Alphabeta Gamma radiation'), 'text 不含 PDF 中不存在的跨行句子');
    eq(edgePg.items[1].rect[2], 1, '贴右边缘项 x2 仍为 1');
    must(Math.abs(edgePg.items[1].rect[1] - edgePg.items[0].rect[1]) < 1e-6 &&
      edgePg.items[1].rect[3] < edgePg.items[2].rect[1],
      '右边缘项 rect 保持在第一行而非串到第二行坐标');

    const clipPdf = makeClassicXrefPdf([
      'BT /F1 12 Tf 560 700 Td [(Alphabeta) -600 (Gamma) -600 (Delta)] TJ ET',
    ]);
    const clipOut = await extractPdfPagesText(clipPdf);
    eqj(clipOut.pages[0].items.map(it => it.str), ['Alphabeta'],
      '页外被 pdf.js 剔除的 TJ 分块不从算子表塞回 items');
    eq(clipOut.pages[0].text, 'Alphabeta', 'TJ 截断页 text 不拼出页外字符或无空格串');
  });

  /* ================= T-287 ================= */
  await ta('T-287 异步签名、Buffer 不被 detach、坏输入分类与 opts 行为', async () => {
    const buf = makeObjStmPdf([
      ['Gaussian kernel mapping alpha beta gamma delta', 'second line page one'],
      ['Beta scattering contrast eq 5', 'epsilon zeta eta theta'],
    ]);
    const beforeLen = buf.byteLength;
    const beforeSha = sha256Hex(buf);
    const p = extractPdfPagesText(buf);
    must(p && typeof p.then === 'function', 'extractPdfPagesText 返回 Promise');
    const full = await p;
    eq(full.totalPages, 2, 'totalPages=2');
    eq(buf.byteLength, beforeLen, '解析后原 Buffer byteLength 不变（未 detach）');
    eq(sha256Hex(buf), beforeSha, '解析后原 Buffer sha256 不变（未改写）');

    const eEmpty = await captureReject(() => extractPdfPagesText(Buffer.alloc(0)));
    eq(eEmpty.status, 400, '空 Buffer status 400');
    eq(eEmpty.code, 'invalid_pdf', '空 Buffer code invalid_pdf');
    eq(eEmpty.message, 'PDF 内容为空', '空 Buffer 精确 message');
    const eNonBuf = await captureReject(() => extractPdfPagesText('not a buffer'));
    eq(eNonBuf.status, 400, '非 Buffer status 400');
    eq(eNonBuf.code, 'invalid_pdf', '非 Buffer code invalid_pdf');

    for (const bad of [Buffer.from('not a pdf'), buf.subarray(15)]) {
      const e = await captureReject(() => extractPdfPagesText(bad));
      eq(e.status, 422, '缺头 PDF status 422');
      eq(e.code, 'invalid_pdf', '缺头 PDF code invalid_pdf');
      eq(e.message, 'PDF 损坏：缺少 %PDF- 文件头', '缺头 PDF 精确 message');
    }
    const eTail = await captureReject(() => extractPdfPagesText(buf.subarray(0, buf.length - 32)));
    eq(eTail.status, 422, '缺尾 PDF status 422');
    eq(eTail.code, 'invalid_pdf', '缺尾 PDF code invalid_pdf');
    eq(eTail.message, 'PDF 损坏：缺少 %%EOF', '缺尾 PDF 精确 message');
    for (const e of [eEmpty, eNonBuf, eTail]) {
      must(typeof e.message === 'string' && e.message.length <= 200 && !/[\r\n]/.test(e.message), '错误 message 单行 ≤200');
    }

    const only2 = await extractPdfPagesText(buf, { pages: [2] });
    eq(only2.totalPages, 2, 'opts.pages 过滤后 totalPages 仍为总页数');
    eqj(only2.pages.map(x => x.page), [2], 'opts.pages=[2] 只返回第 2 页');
    const sorted = await extractPdfPagesText(buf, { pages: [2, 1] });
    eqj(sorted.pages.map(x => x.page), [1, 2], 'opts.pages 乱序输入仍升序输出');

    const capped = await extractPdfPagesText(buf, { maxCharsPerPage: 10 });
    eq(capped.totalPages, 2, 'maxCharsPerPage 不改 totalPages');
    for (const pg of capped.pages) {
      must(Array.from(pg.text).length <= 10, 'maxCharsPerPage:10 各页 text 码点数 ≤10');
      must(pg.items.length >= 2, 'items 不按 maxCharsPerPage 截断');
    }
    eq(buf.byteLength, beforeLen, '多次调用后原 Buffer 长度仍不变');
    eq(sha256Hex(buf), beforeSha, '多次调用后原 Buffer sha256 仍一致');
  });

  /* ================= T-288 ================= */
  await ta('T-288 /pages-text 与 includePages 错误透传不吞错、不进 safe', async () => {
    let failPlain = false;
    const fake = async () => {
      if (failPlain) throw new Error('裸异常模拟原因XYZ');
      throw Object.assign(new Error('PDF 页文本提取失败：模拟内容流损坏XYZ'), { status: 422, code: 'invalid_pdf' });
    };
    let srv = null;
    try {
      srv = await startCustomServer(T, { pdfTextExtractImpl: fake });
      const buf = makeObjStmPdf([['Gaussian kernel mapping alpha'], ['Beta scattering contrast eq 5']]);
      /* 上传路径走 validatePdfBuffer(inspectPdf)，不经 pdfTextExtractImpl，可直接注入后起服务上传 */
      const paper = await createPaperWithPdf(srv.base, 'Slice11 T288 inject fail', buf);
      const sel = await req(srv.base, '/api/paper-library/context/selection', {
        method: 'POST',
        json: snapshotFor(paper, {
          currentPage: 2,
          anchor: { page: 2, rects: [[0.1, 0.08, 0.5, 0.12]], quote: 'Beta scattering contrast eq 5' },
        }),
      });
      eq(sel.status, 200, 'POST 选区应 200：' + sel.text);

      const r = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/pages-text?pages=1');
      eq(r.status, 422, '/pages-text 提取失败应 422');
      eq(r.body.error, 'invalid_pdf', '/pages-text error=invalid_pdf');
      must(String(r.body.message || '').includes('模拟内容流损坏XYZ'), 'message 含具体原因：' + r.body.message);
      must(r.body.message !== 'PDF 解析失败', '不退化为笼统「PDF 解析失败」');

      const ra = await req(srv.base, '/api/agent/paper-library/papers/' + encodeURIComponent(paper.id) + '/pages-text?pages=1');
      eq(ra.status, 422, 'agent 前缀同样 422');
      eq(ra.body.error, 'invalid_pdf', 'agent 前缀 error=invalid_pdf');
      must(String(ra.body.message || '').includes('模拟内容流损坏XYZ'), 'agent 前缀 message 含具体原因');

      const cur = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(paper.id) + '&includePages=1');
      eq(cur.status, 200, 'includePages=1 失败仍 200');
      eq(cur.body.found, true, 'includePages 失败 found:true');
      must(!('pageText' in cur.body), '失败时无 pageText 键');
      must(cur.body.pageTextError && typeof cur.body.pageTextError === 'object', '附 pageTextError 对象');
      eq(cur.body.pageTextError.code, 'invalid_pdf', 'pageTextError.code=invalid_pdf');
      must(String(cur.body.pageTextError.message || '').includes('模拟内容流损坏XYZ'), 'pageTextError.message 含具体原因');
      must(cur.body.pageTextError.message.length <= 200, 'pageTextError.message ≤200');

      const curDefault = await req(srv.base, '/api/paper-library/context/current?includePages=1');
      eq(curDefault.status, 200, '不带 paperId 的 includePages=1 失败仍 200');
      must(!('pageText' in curDefault.body) && curDefault.body.pageTextError &&
        curDefault.body.pageTextError.code === 'invalid_pdf', '默认最近论文路径同样写 pageTextError');

      const curNo = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(paper.id));
      eq(curNo.status, 200, '无 includePages 应 200');
      must(!('pageTextError' in curNo.body), '不带 includePages 无 pageTextError');
      must(!('pageText' in curNo.body), '不带 includePages 无 pageText');

      const safe = await req(srv.base, '/api/paper-library/safe');
      eq(safe.status, 200, '/safe 200');
      eq(safe.body.safe, false, 'safe 保持 false');
      eq(safe.body.state, 'ready', 'state 保持 ready');

      /* 无 status 的普通异常规范为 422 invalid_pdf 并保留原因（失败缓存已清，同篇会重新触发 fake） */
      failPlain = true;
      const rPlain = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/pages-text?pages=1');
      eq(rPlain.status, 422, '无 status 异常规范为 422');
      eq(rPlain.body.error, 'invalid_pdf', '无 status 异常 code 默认 invalid_pdf');
      must(String(rPlain.body.message || '').includes('裸异常模拟原因XYZ'), '保留普通异常原因：' + rPlain.body.message);
      const safeAfter = await req(srv.base, '/api/paper-library/safe');
      eq(safeAfter.body.safe, false, '普通异常也不进 safe');
    } finally {
      if (srv) await srv.close();
    }

    /* 回归：非有限/非法数值 status（如 NaN）规范为 422，不触发 ERR_HTTP_INVALID_STATUS_CODE 与 unhandledRejection */
    let injectedStatus = NaN;
    const unhandled = [];
    const onUnhandled = (err) => { unhandled.push(err); };
    let srvBadStatus = null;
    process.on('unhandledRejection', onUnhandled);
    try {
      srvBadStatus = await startCustomServer(T, {
        pdfTextExtractImpl: async () => {
          throw Object.assign(new Error('nan-status-reason'), { status: injectedStatus });
        },
      });
      const badBuf = makeObjStmPdf([['Bad status fixture line']]);
      const paperBad = await createPaperWithPdf(srvBadStatus.base, 'T288 bad status', badBuf);
      const selBad = await req(srvBadStatus.base, '/api/paper-library/context/selection', {
        method: 'POST', json: snapshotFor(paperBad, { currentPage: 1 }),
      });
      eq(selBad.status, 200, '坏 status 服务写入选区 200');

      for (const st of [NaN, Infinity, -Infinity, -1, 0, 99, 1000.5]) {
        injectedStatus = st;
        const rPt = await fetch(srvBadStatus.base + '/api/paper-library/papers/' +
          encodeURIComponent(paperBad.id) + '/pages-text?pages=1', {
          headers: { Authorization: 'Bearer t' }, signal: AbortSignal.timeout(4000),
        });
        const bPt = await rPt.json();
        eq(rPt.status, 422, '非有限/非法 status(' + String(st) + ') 规范为 HTTP 422');
        eq(bPt.error, 'invalid_pdf', '非数值 status 错误 code 默认 invalid_pdf');
        must(String(bPt.message || '').includes('nan-status-reason'), '坏 status 仍透传具体原因');

        const rCur = await fetch(srvBadStatus.base + '/api/paper-library/context/current?paperId=' +
          encodeURIComponent(paperBad.id) + '&includePages=1', {
          headers: { Authorization: 'Bearer t' }, signal: AbortSignal.timeout(4000),
        });
        const bCur = await rCur.json();
        eq(rCur.status, 200, '坏 status 时 includePages=1 仍 200');
        must(!('pageText' in bCur) && bCur.pageTextError && bCur.pageTextError.code === 'invalid_pdf',
          '坏 status 时 includePages 写 pageTextError 且无 pageText');
      }
      /* 合法数值 status 仍按契约保留 */
      injectedStatus = 422;
      const r422 = await req(srvBadStatus.base, '/api/paper-library/papers/' +
        encodeURIComponent(paperBad.id) + '/pages-text?pages=1');
      eq(r422.status, 422, '合法数值 status 422 保留');

      await new Promise(r => setTimeout(r, 50));
      eq(unhandled.length, 0, '无 unhandledRejection：' + unhandled.map(e => e && e.message).join(';'));
      const safeBad = await req(srvBadStatus.base, '/api/paper-library/safe');
      eq(safeBad.body.safe, false, '坏 status 错误后 safe 仍为 false');
    } finally {
      process.off('unhandledRejection', onUnhandled);
      if (srvBadStatus) await srvBadStatus.close();
    }

    /* 独立子进程不挂 unhandledRejection 监听器：NaN status 下进程不崩溃、正常以 0 退出 */
    const childDir = T.tmp('s11-nan-child');
    const childScript = path.join(childDir, 'nan-child.mjs');
    const serverUrl = new URL('../server.js', import.meta.url).href;
    fs.writeFileSync(childScript, [
      "const { createApp } = await import(" + JSON.stringify(serverUrl) + ");",
      'const opts = JSON.parse(process.env.CHILD_OPTS);',
      'const { app } = createApp({',
      '  dataDir: opts.dataDir, paperLibraryRoot: opts.paperLibraryRoot,',
      '  deliverablesRoot: opts.deliverablesRoot, reanchorStagingDir: opts.reanchorStagingDir,',
      "  token: 't',",
      "  pdfTextExtractImpl: async () => { throw Object.assign(new Error('child-nan-reason'), { status: NaN }); },",
      '});',
      'const srv = await new Promise(r => { const s = app.listen(0, "127.0.0.1", () => r(s)); });',
      'const base = "http://127.0.0.1:" + srv.address().port;',
      'const headers = { Authorization: "Bearer t" };',
      'let ok = false;',
      'try {',
      '  const cr = await fetch(base + "/api/paper-library/papers", { method: "POST", headers: { ...headers, "Content-Type": "application/json" }, body: JSON.stringify({ title: "nan child" }) });',
      '  const paper = (await cr.json()).paper;',
      '  const pdfBuf = Buffer.from(opts.pdfBase64, "base64");',
      '  const up = await fetch(base + "/api/paper-library/papers/" + paper.id + "/pdf", { method: "POST", headers: { ...headers, "Content-Type": "application/pdf" }, body: pdfBuf });',
      '  if (up.status !== 201) throw new Error("upload failed: " + up.status);',
      '  const r = await fetch(base + "/api/paper-library/papers/" + paper.id + "/pages-text?pages=1", { headers, signal: AbortSignal.timeout(4000) });',
      '  const b = await r.json();',
      '  ok = r.status === 422 && b.error === "invalid_pdf" && String(b.message || "").includes("child-nan-reason");',
      '} finally {',
      '  try { app.locals.cleanupReanchorPlans?.(); } catch (_) {}',
      '  try { app.locals.paperEventHub?.close?.(); } catch (_) {}',
      '  try { srv.closeAllConnections?.(); } catch (_) {}',
      '  await new Promise(r => srv.close(() => r()));',
      '}',
      'if (!ok) process.exitCode = 1;',
      '',
    ].join('\n'), 'utf8');
    const childRes = await new Promise((resolve) => {
      const child = spawn(process.execPath, [childScript], {
        env: {
          ...process.env,
          CHILD_OPTS: JSON.stringify({
            dataDir: path.join(childDir, 'data'),
            paperLibraryRoot: path.join(childDir, 'plib'),
            deliverablesRoot: path.join(childDir, 'deliv'),
            reanchorStagingDir: path.join(childDir, 'stage'),
            pdfBase64: makeObjStmPdf([['Child nan status line']]).toString('base64'),
          }),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch (_) {}
        resolve({ code: -999, out, err: err + '\nchild timeout' });
      }, 15000);
      child.stdout.on('data', d => { out += d.toString(); });
      child.stderr.on('data', d => { err += d.toString(); });
      child.once('error', (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code: -998, out, err: String(e && e.message || e) });
      });
      child.once('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, out, err });
      });
    });
    eq(childRes.code, 0, '无 unhandledRejection 监听器的子进程遇 NaN status 正常退出 0：' + childRes.err);
  });

  /* ================= T-289 ================= */
  await ta('T-289 并发 Promise 单飞、失败清缓存与不同 pdfId 隔离', async () => {
    const timers = new Set();
    let calls = 0;
    let failNext = false;
    const fake = async () => {
      calls++;
      const thisCall = calls;
      const shouldFail = failNext;
      failNext = false;
      await new Promise(resolve => {
        const t = setTimeout(() => { timers.delete(t); resolve(); }, 30);
        timers.add(t);
      });
      if (shouldFail) {
        throw Object.assign(new Error('首次模拟提取失败Q'), { status: 422, code: 'invalid_pdf' });
      }
      return {
        totalPages: 2,
        pages: [
          { page: 1, text: 'fake page one call ' + thisCall, items: [] },
          { page: 2, text: 'fake page two call ' + thisCall, items: [] },
        ],
        warnings: [],
      };
    };
    let srv = null;
    try {
      srv = await startCustomServer(T, { pdfTextExtractImpl: fake });
      const paperA = await createPaperWithPdf(srv.base, 'T289 A', makeTestPdf(['Pdf A body'], { marker: 'm-A' }));
      const paperB = await createPaperWithPdf(srv.base, 'T289 B', makeTestPdf(['Pdf B body'], { marker: 'm-B' }));
      const paperC = await createPaperWithPdf(srv.base, 'T289 C', makeTestPdf(['Pdf C body'], { marker: 'm-C' }));
      must(paperA.pdf.id !== paperB.pdf.id && paperB.pdf.id !== paperC.pdf.id, '三篇 pdfId 互不相同');

      const pUrl = id => '/api/paper-library/papers/' + encodeURIComponent(id) + '/pages-text?pages=1';
      const rs = await Promise.all([
        req(srv.base, pUrl(paperA.id)),
        req(srv.base, pUrl(paperA.id)),
        req(srv.base, pUrl(paperA.id)),
      ]);
      for (const r of rs) {
        eq(r.status, 200, '并发 3 请求全部 200：' + r.text);
        must(r.body.pages[0].text.includes('fake page one'), '返回假提取器页文本');
      }
      eq(calls, 1, '同 pdfId 并发 3 请求单飞只调用提取器 1 次');

      const rb = await req(srv.base, pUrl(paperB.id));
      eq(rb.status, 200, '第二篇不同 pdfId 请求 200');
      eq(calls, 2, '不同 pdfId 隔离各自解析，calls=2');

      failNext = true;
      const c1 = await req(srv.base, pUrl(paperC.id));
      eq(c1.status, 422, '冷缓存论文首次失败 422');
      eq(c1.body.error, 'invalid_pdf', '首次失败 code=invalid_pdf');
      must(String(c1.body.message || '').includes('首次模拟提取失败Q'), '首次失败透传具体原因');
      eq(calls, 3, '首次失败调用计数 calls=3');

      const c2 = await req(srv.base, pUrl(paperC.id));
      eq(c2.status, 200, '失败后紧接着第二次请求 200（失败未常驻缓存）');
      must(c2.body.pages[0].text.includes('call 4'), '第二次拿到重新提取的成功结果');
      eq(calls, 4, '第二次请求重新触发提取 calls=4');

      const c3 = await req(srv.base, pUrl(paperC.id));
      eq(c3.status, 200, '成功结果被缓存，第三次请求 200');
      eq(calls, 4, '成功缓存命中不再调用提取器');

      const safe = await req(srv.base, '/api/paper-library/safe');
      eq(safe.body.safe, false, '失败后 /safe safe:false');
    } finally {
      for (const t of timers) clearTimeout(t);
      timers.clear();
      if (srv) await srv.close();
    }
  });

  /* ================= T-290 ================= */
  await ta('T-290 含 ObjStm 新 PDF 重锚预检与 commit override（Buffer 完整性回归）', async () => {
    let srv = null;
    try {
      srv = await startCustomServer(T);
      const oldPdf = makeTestPdf(['Gaussian kernel mapping alpha beta', 'old page two filler sentence'], { marker: 'old' });
      const paper = await createPaperWithPdf(srv.base, 'Slice11 T290 reanchor', oldPdf);
      const noteRes = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/notes', {
        method: 'POST',
        json: {
          type: 'anchored',
          anchor: { page: 1, rects: [[0.1, 0.08, 0.5, 0.12]], quote: 'Beta scattering contrast eq 5' },
          body: 'T290 anchored note body',
        },
      });
      must(noteRes.status === 201 && noteRes.body.note, '建 anchored 笔记 201：' + noteRes.text);
      const noteId = noteRes.body.note.id;

      const newPdf = makeObjStmPdf([
        ['Intro paragraph without the target sentence', 'More unrelated words on page one'],
        ['Beta scattering contrast eq 5', 'Trailing line on page two'],
      ]);
      const newSha = sha256Hex(newPdf);
      const planR = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/reanchor/plan', {
        method: 'POST', raw: newPdf, contentType: 'application/pdf',
      });
      must(planR.status === 200 && planR.body && planR.body.summary, 'reanchor/plan 200：' + planR.status + ' ' + planR.text);
      const plan = planR.body;
      eq(plan.newPages, 2, 'plan newPages=2（与 validatePdfBuffer/提取器页数一致）');
      eq(plan.summary.total, 1, 'plan summary.total=1');
      eq(plan.items.length, 1, 'plan items 长度 1');
      eq(plan.newPdfId, 'sha256:' + newSha, 'plan.newPdfId 为新 PDF sha256');
      eq(typeof plan.baseUpdatedAt, 'string', 'plan 返回 baseUpdatedAt');

      const overrides = { [noteId]: 2 };
      const commit = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/reanchor/commit', {
        method: 'POST',
        json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: true, overrides },
      });
      must(commit.status === 200 && commit.body.paper, 'reanchor/commit 200：' + commit.status + ' ' + commit.text);
      eq(commit.body.paper.pdf.id, plan.newPdfId, 'commit 后 paper.pdf.id 为新 PDF');
      const rItem = (commit.body.results || []).find(x => x.noteId === noteId);
      must(rItem && rItem.action === 'override' && rItem.page === 2, 'override 结果落第 2 页：' + JSON.stringify(rItem));

      const pdfAbs = path.join(srv.root, 'pdfs', newSha + '.pdf');
      const diskBuf = fs.readFileSync(pdfAbs);
      eq(diskBuf.byteLength, newPdf.byteLength, '库内新 PDF 字节长度与上传一致（未被 detach 截空）');
      eq(sha256Hex(diskBuf), newSha, '库内新 PDF sha256 与上传 newPdf 逐字节相等');
      must(diskBuf.equals(newPdf), '库内新 PDF 与上传 Buffer 逐字节相等');

      const detail = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id));
      eq(detail.status, 200, '读取论文详情 200');
      const savedNote = detail.body.notes.find(n => n.id === noteId);
      must(savedNote, '重锚后原笔记仍存在');
      eq(savedNote.body, 'T290 anchored note body', '笔记正文可读未变');
      eq(savedNote.anchor.quote, 'Beta scattering contrast eq 5', '笔记 quote 保留');
      eq(savedNote.anchor.page, 2, '笔记重锚到第 2 页');
      eq(savedNote.anchor.rects !== undefined && Array.isArray(savedNote.anchor.rects), true, '笔记带 rects');
      const safe = await req(srv.base, '/api/paper-library/safe');
      eq(safe.body.safe, false, '重锚后 safe:false');

      /* 回归：右边缘 TJ 不得伪造跨行高置信 remap、把错误坐标写库或让真实第二行误判多处重复 */
      const oldPdf2 = makeTestPdf(['Unrelated old anchor line one', 'Unrelated old anchor line two'], { marker: 'old-tj' });
      const paper2 = await createPaperWithPdf(srv.base, 'T290 right edge TJ reanchor', oldPdf2);
      async function addNote(quote) {
        const r = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper2.id) + '/notes', {
          method: 'POST',
          json: {
            type: 'anchored',
            anchor: { page: 1, rects: [[0.1, 0.5, 0.3, 0.52]], quote },
            body: 'note for ' + quote,
          },
        });
        must(r.status === 201 && r.body.note, '建重锚回归笔记 201：' + r.text);
        return r.body.note.id;
      }
      const crossId = await addNote('Alphabeta Gamma radiation');
      const realId = await addNote('Gamma radiation scattering');
      const edgePdf2 = makeClassicXrefPdf([
        'BT /F1 12 Tf 540 700 Td [(Alphabeta) -600 (Gamma) -600 (Delta)] TJ ET',
        'BT /F1 12 Tf 72 680 Td (Gamma radiation scattering coefficient) Tj ET',
      ]);
      const edgeExtract = await extractPdfPagesText(edgePdf2);
      const line1Bottom = edgeExtract.pages[0].items[0].rect[3];

      const plan2R = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper2.id) + '/reanchor/plan', {
        method: 'POST', raw: edgePdf2, contentType: 'application/pdf',
      });
      must(plan2R.status === 200 && plan2R.body, '右边缘重锚 plan 200：' + plan2R.status + ' ' + plan2R.text);
      const crossPlan = plan2R.body.items.find(x => x.noteId === crossId);
      const realPlan = plan2R.body.items.find(x => x.noteId === realId);
      must(crossPlan && crossPlan.action === 'stale' && crossPlan.confidence !== 'high',
        '不存在的跨行 quote 不得判 high remap：' + JSON.stringify(crossPlan));
      must(realPlan && realPlan.action === 'remap' && realPlan.confidence === 'high',
        '真实存在的第二行 quote 唯一命中 remap：' + JSON.stringify(realPlan));
      must(Array.isArray(realPlan.rects) && realPlan.rects.length > 0 &&
        realPlan.rects.every(r => r[1] > line1Bottom),
        '第二行 quote 映射 rect 落在第二行而非右边缘第一行：' + JSON.stringify(realPlan.rects));

      const commit2 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper2.id) + '/reanchor/commit', {
        method: 'POST',
        json: { token: plan2R.body.token, baseUpdatedAt: plan2R.body.baseUpdatedAt, confirm: true },
      });
      must(commit2.status === 200, '右边缘重锚 commit（无 overrides）200：' + commit2.status + ' ' + commit2.text);
      const detail2 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper2.id));
      eq(detail2.status, 200, '读取右边缘重锚后论文详情 200');
      const savedCross = detail2.body.notes.find(n => n.id === crossId);
      const savedReal = detail2.body.notes.find(n => n.id === realId);
      must(savedCross && savedCross.stale === true && !savedCross.anchor.rects,
        '跨行伪 quote 笔记不被错误 remap 写坐标，保持 stale：' + JSON.stringify(savedCross && savedCross.anchor));
      must(savedReal && !savedReal.stale && Array.isArray(savedReal.anchor.rects) &&
        savedReal.anchor.rects.every(r => r[1] > line1Bottom),
        '真实第二行笔记正常 remap 且坐标位于第二行：' + JSON.stringify(savedReal && savedReal.anchor));
    } finally {
      if (srv) await srv.close();
    }
  });

  /* ================= T-291 ================= */
  await ta('T-291 MCP hintFor 422 分流与 pageTextError 透传', async () => {
    let stubStatus = 200;
    let stubBody = {};
    const seenUrls = [];
    const fetchImpl = async (url) => {
      seenUrls.push(String(url));
      return new Response(JSON.stringify(stubBody), {
        status: stubStatus,
        headers: { 'content-type': 'application/json' },
      });
    };
    const deps = { baseUrl: 'http://127.0.0.1:59991/', fetchImpl };

    stubStatus = 422;
    stubBody = { error: 'invalid_pdf', message: 'PDF 页文本提取失败：具体原因A' };
    const r1 = await callTool('paper_get_pages_text', { paperId: 'p_test-1', pages: [1] }, deps);
    eq(r1.isError, true, 'invalid_pdf 应 isError:true');
    const p1 = r1.structuredContent || JSON.parse(r1.content[0].text);
    eq(p1.code, 'invalid_pdf', 'payload.code=invalid_pdf');
    eq(p1.status, 422, 'payload.status=422');
    must(String(p1.message).includes('具体原因A'), 'message 含服务端具体原因A：' + p1.message);
    must(p1.hint.includes('非选区问题') && p1.hint.includes('禁止重复调用'), 'hint 含「非选区问题」与「禁止重复调用」');
    must(!p1.hint.includes('重新划词') && !p1.hint.includes('锚点或参数不合法'), 'hint 不含「重新划词」与「锚点或参数不合法」');

    stubBody = { error: 'invalid_anchor', message: '锚点非法' };
    const r2 = await callTool('paper_get_pages_text', { paperId: 'p_test-1', pages: [1] }, deps);
    eq(r2.isError, true, 'invalid_anchor isError:true');
    const p2 = r2.structuredContent || JSON.parse(r2.content[0].text);
    must(p2.hint.includes('重新划词') && p2.hint.includes('不要自动改写 quote'), '其余 422 保持原 hint：' + p2.hint);

    for (const code of ['pages_out_of_range', 'invalid_pages']) {
      stubBody = { error: code, message: '页码全超出' };
      const r3 = await callTool('paper_get_pages_text', { paperId: 'p_test-1', pages: [99] }, deps);
      eq(r3.isError, true, code + ' isError:true');
      const p3 = r3.structuredContent || JSON.parse(r3.content[0].text);
      must(p3.hint.includes('页码') && !p3.hint.includes('重新划词') && !p3.hint.includes('锚点或参数不合法'),
        code + ' hint 含页码且不含重划：' + p3.hint);
    }

    stubStatus = 200;
    stubBody = {
      found: true, paperId: 'p_ok-1', title: 'T', pdfId: null, currentPage: 2, selection: null,
      pageTextError: { code: 'invalid_pdf', message: '整页提取失败B' },
    };
    const r4 = await callTool('paper_get_reading_context', { includePages: true }, deps);
    eq(r4.isError, false, 'pageTextError 透传 isError:false');
    must(seenUrls[seenUrls.length - 1].includes('includePages=1'), 'includePages:true 转为 includePages=1 查询');
    const p4 = r4.structuredContent || JSON.parse(r4.content[0].text);
    must(p4.pageTextError && p4.pageTextError.code === 'invalid_pdf' && p4.pageTextError.message === '整页提取失败B',
      'pageTextError code/message 正确透传：' + JSON.stringify(p4.pageTextError));

    stubBody = {
      found: true, paperId: 'p_ok-1', title: 'T', pdfId: null, currentPage: 2, selection: null, pageText: '正文XY',
    };
    const r5 = await callTool('paper_get_reading_context', { includePages: true }, deps);
    eq(r5.isError, false, '正常 pageText isError:false');
    const p5 = r5.structuredContent || JSON.parse(r5.content[0].text);
    eq(p5.pageText, '正文XY', 'pageText 原样返回');
    must(!('pageTextError' in p5), '有 pageText 时无 pageTextError 键');

    stubBody = {
      found: true, paperId: 'p_ok-1', title: 'T', pdfId: null, currentPage: 2, selection: null,
      pageTextError: { code: 'invalid_pdf', message: '不应透传' },
    };
    const r6 = await callTool('paper_get_reading_context', { includePages: false }, deps);
    const p6 = r6.structuredContent || JSON.parse(r6.content[0].text);
    must(!('pageTextError' in p6), 'includePages!==true 时不加 pageTextError');
  });

  /* ================= T-292 ================= */
  await ta('T-292 /lxp-q 模板、工具描述与安装器 --home 往返', async () => {
    const templatePath = repoFile('tools/lxp-q.command.md');
    const template = fs.readFileSync(templatePath, 'utf8');
    const norm = template.replace(/\r\n/g, '\n');
    const lines = norm.split('\n');
    eq(lines[0], '---', 'frontmatter 首行 ---');
    let closeIdx = -1;
    for (let i = 1; i < lines.length; i++) {
      if (lines[i] === '---') { closeIdx = i; break; }
    }
    must(closeIdx > 1, 'frontmatter 有闭合 ---');
    for (const line of lines.slice(1, closeIdx)) {
      must(!/^\s/.test(line), 'frontmatter 必须扁平非缩进：' + line);
      must(/^[a-z][a-z0-9-]*:\s*(.+)$/.test(line), 'frontmatter 行应为扁平 key: value：' + line);
    }
    must(lines.slice(1, closeIdx).some(l => l.startsWith('description:')), 'frontmatter 含 description');
    must(!lines.slice(1, closeIdx).some(l => /^allowed-tools\s*:/.test(l)), 'frontmatter 不得含 allowed-tools');

    const body = lines.slice(closeIdx + 1).join('\n');
    const needles = [
      'paper_get_question', 'paper_get_reading_context', 'paper_get_pages_text', 'found:false',
      'paper_write_note', 'paper_update_note', 'paper_search_tasks', 'paper_get_note_rules',
      '$ARGUMENTS', '/lxp-q', '120', 'stale === true', '不要自己去磁盘搜 PDF', '严禁', '存下来',
      'extraAnchors', '\\tag{N1}', '非挂载点', 'note_rule_violation', '重开 ZCode 会话', '8081',
      'consume:false',
    ];
    for (const n of needles) must(body.includes(n), '/lxp-q 模板正文保留关键词：' + n);
    must(body.includes('留空') || body.includes('默认讲解'), '模板说明留空默认讲解');
    must(body.includes('未经用户同意') || body.includes('绝对约束'), '模板保留未经同意禁写库约束');
    must(template.includes('invalid_pdf'), '/lxp-q 模板含 invalid_pdf');
    must(template.includes('pageTextError'), '/lxp-q 模板含 pageTextError');
    must(template.includes('不是选区问题'), '/lxp-q 模板含「不是选区问题」');
    must(template.includes('禁止重复调用') || template.includes('禁止让用户重新划'), '模板含禁重试/禁重划指令');

    eq(TOOL_DEFS.length, 9, 'TOOL_DEFS 恰 9 个工具');
    const byName = Object.fromEntries(TOOL_DEFS.map(t => [t.name, t]));
    for (const t of TOOL_DEFS) {
      must(t.inputSchema && t.inputSchema.additionalProperties === false,
        t.name + ' inputSchema.additionalProperties === false');
    }
    const ptTool = byName.paper_get_pages_text;
    const rcTool = byName.paper_get_reading_context;
    must(ptTool && rcTool, '存在 paper_get_pages_text 与 paper_get_reading_context');
    must(ptTool.description.includes('invalid_pdf'), 'paper_get_pages_text description 含 invalid_pdf');
    must(ptTool.description.includes('若返回 422 invalid_pdf，表示 PDF 页文本提取失败而非选区问题：不要重新划词、不要反复重试，改用已有选区快照讲解并向用户说明。'),
      'paper_get_pages_text description 追加契约句');
    must(ptTool.description.includes('pages') && ptTool.description.includes('maxChars'), 'pages 原触发词保留');
    must(rcTool.description.includes('pageTextError'), 'paper_get_reading_context description 含 pageTextError');
    must(rcTool.description.includes('若 includePages:true 时整页文本提取失败，会返回 pageTextError（非选区问题），此时直接用 selection 快照讲解，不要反复重试。'),
      'paper_get_reading_context description 追加契约句');
    eqj(Object.keys(rcTool.inputSchema.properties).sort(), ['includePages', 'paperId'], 'context schema properties 不变');
    eqj(Object.keys(ptTool.inputSchema.properties).sort(), ['maxChars', 'pages', 'paperId'], 'pages schema properties 不变');
    eqj(rcTool.inputSchema.required, [], 'context required 不变');
    eqj(ptTool.inputSchema.required, ['paperId', 'pages'], 'pages required 不变');

    const tmpHome = T.tmp('s11-292-home');
    const r = spawnSync(process.execPath, [repoFile('tools/install-lxp-mcp.mjs'), '--home', tmpHome], {
      encoding: 'utf8',
      timeout: 30000,
    });
    eq(r.status, 0, '安装器 --home 临时目录应 exit 0：' + r.stderr);
    const installedPath = path.join(tmpHome, '.zcode', 'commands', 'lxp-q.md');
    eq(fs.readFileSync(installedPath, 'utf8'), template, '安装出的 lxp-q.md 与仓库模板逐字相等');
    const cfgPath = path.join(tmpHome, '.zcode', 'cli', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const entry = cfg.mcp && cfg.mcp.servers && cfg.mcp.servers['lxp-paper'];
    must(entry && typeof entry === 'object', 'config.mcp.servers["lxp-paper"] 存在');
    eqj(Object.keys(entry).sort(), ['args', 'command', 'enabled', 'env', 'timeoutMs', 'type'], '严格 6 键');
    eq(entry.args[0], repoFile('tools/lxp-paper-mcp.mjs'), 'args[0] 指向本仓库 MCP 脚本绝对路径');
  });

  /* ================= T-293 ================= */
  await ta('T-293 静态与依赖/Docker 打包契约及坏内部结构 PDF 拒绝', async () => {
    const src = fs.readFileSync(repoFile('app/paper-pdf-text.js'), 'utf8');
    must(!src.includes('enterSafeState('), 'paper-pdf-text.js 不含 enterSafeState( 字面量');
    must(src.includes('pdfjs-dist/legacy/build/pdf.mjs'), 'paper-pdf-text.js 使用 pdfjs-dist legacy');
    must(!src.includes('readFileSync'), 'paper-pdf-text.js 不含 readFileSync');
    must(!src.includes('fetch('), 'paper-pdf-text.js 不含 fetch(');
    eq((src.match(/export\s+/g) || []).length, 1, 'export 符号恰 1 个');
    must(src.includes('export async function extractPdfPagesText(buffer, opts = {})'), '唯一导出为 extractPdfPagesText(buffer, opts = {})');
    must(!/from\s+['"](?:node:)?fs['"]/.test(src), '不 import fs');
    must(!/from\s+['"](?:node:)?zlib['"]/.test(src), '不 import zlib');

    const pkg = JSON.parse(fs.readFileSync(repoFile('app/package.json'), 'utf8'));
    eq(pkg.dependencies['pdfjs-dist'], '6.5.438', 'package.json pdfjs-dist 精确 6.5.438');
    eq(pkg.engines.node, '>=22.13.0', 'package.json engines.node >=22.13.0');
    const lock = JSON.parse(fs.readFileSync(repoFile('app/package-lock.json'), 'utf8'));
    eq(lock.packages[''].dependencies['pdfjs-dist'], '6.5.438', 'lock 根 pdfjs-dist 6.5.438');
    eq(lock.packages['node_modules/pdfjs-dist'].version, '6.5.438', 'lock node_modules/pdfjs-dist 版本 6.5.438');

    const reqFromApp = createRequire(path.join(repoFile('app/package.json')));
    const pdfMjs = reqFromApp.resolve('pdfjs-dist/legacy/build/pdf.mjs');
    must(fs.existsSync(pdfMjs), 'pdf.mjs 解析文件存在');
    const pkgRoot = path.resolve(path.dirname(pdfMjs), '..', '..');
    must(fs.existsSync(path.join(pkgRoot, 'cmaps')) && fs.statSync(path.join(pkgRoot, 'cmaps')).isDirectory(), 'cmaps 目录存在');
    must(fs.existsSync(path.join(pkgRoot, 'standard_fonts')) && fs.statSync(path.join(pkgRoot, 'standard_fonts')).isDirectory(), 'standard_fonts 目录存在');

    const dockerfile = fs.readFileSync(repoFile('deploy/Dockerfile'), 'utf8');
    must(dockerfile.includes('COPY --from=builder /build/paper-pdf-text.js ./paper-pdf-text.js'), 'Dockerfile 复制 paper-pdf-text.js');
    must(dockerfile.includes('npm ci --production'), 'Dockerfile 保留 npm ci --production');
    must(dockerfile.includes('COPY --from=builder /build/node_modules ./node_modules'), 'Dockerfile runtime 复制 node_modules');

    for (const badInternal of [
      Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer\n<< /Root 99 0 R >>\nstartxref\n999999\n%%EOF\n', 'latin1'),
      Buffer.from('%PDF-1.4\ngarbage broken bytes without valid objects\nstartxref\n5\n%%EOF\n', 'latin1'),
    ]) {
      const e1 = await captureReject(() => extractPdfPagesText(badInternal));
      eq(e1.status, 422, '内部结构损坏 PDF status 422');
      eq(e1.code, 'invalid_pdf', '内部结构损坏 code invalid_pdf');
      must(typeof e1.message === 'string' && e1.message.startsWith('PDF 页文本提取失败：') &&
        e1.message.length > 'PDF 页文本提取失败：'.length && e1.message.length <= 200,
        '内部结构损坏 message 带具体原因且 ≤200：' + e1.message);
      must(!e1.message.includes(process.cwd()) && !/[A-Za-z]:[\\/]/.test(e1.message), 'message 不含磁盘绝对路径');
    }
  });

  /* ================= T-294 ================= */
  await ta('T-294 隔离真 server 与真 stdio MCP 子进程全链路回归', async () => {
    let srv = null;
    let child = null;
    let rl = null;
    const pending = new Map();
    const stderrChunks = [];
    let exitInfo = null;
    let testErr = null;
    let cleanupErr = null;
    try {
      srv = await startCustomServer(T);
      const buf = makeObjStmPdf([
        ['Gaussian kernel mapping alpha', 'second line of page one'],
        ['Beta scattering contrast eq 5', 'BetaScatteringUnique55'],
      ]);
      const paper = await createPaperWithPdf(srv.base, 'Slice11 T294 e2e', buf);
      const quote = 'Beta scattering contrast eq 5';
      const qRes = await req(srv.base, '/api/paper-library/context/questions', {
        method: 'POST',
        json: {
          question: '这里的高斯核映射如何对应散射对比度？',
          snapshot: snapshotFor(paper, {
            currentPage: 2,
            anchor: { page: 2, rects: [[0.1, 0.08, 0.5, 0.12]], quote },
            quote,
            selectedText: quote,
            contextBefore: 'second line of page one',
            contextAfter: 'BetaScatteringUnique55',
          }),
        },
      });
      eq(qRes.status, 201, 'POST /context/questions 入队 201：' + qRes.text);

      const fakeHome = T.tmp('s11-294-home');
      child = spawn(process.execPath, [repoFile('tools/lxp-paper-mcp.mjs')], {
        env: {
          PATH: process.env.PATH || '',
          SystemRoot: process.env.SystemRoot || '',
          TEMP: process.env.TEMP || '',
          TMP: process.env.TMP || '',
          HOME: fakeHome,
          USERPROFILE: fakeHome,
          LXP_BASE_URL: srv.base,
          LXP_TOKEN: '',
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const exitPromise = new Promise(resolve => {
        child.on('exit', (code, signal) => {
          exitInfo = { code, signal };
          resolve(exitInfo);
        });
      });
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', c => stderrChunks.push(c));
      rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
      rl.on('line', line => {
        const s = String(line || '').trim();
        if (!s) return;
        let msg = null;
        try { msg = JSON.parse(s); } catch (_) { msg = null; }
        if (msg && msg.id !== undefined && msg.id !== null) {
          const p = pending.get(String(msg.id));
          if (p) {
            pending.delete(String(msg.id));
            clearTimeout(p.timer);
            p.resolve(msg);
          }
        }
      });
      let nextId = 0;
      const rpc = (method, params, timeoutMs) => {
        const id = ++nextId;
        const ms = timeoutMs || 25000;
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => {
            pending.delete(String(id));
            reject(new Error('MCP 子进程 RPC 超时 ' + method + ' stderr=' + stderrChunks.join('').slice(-500)));
          }, ms);
          pending.set(String(id), { resolve, timer });
          child.stdin.write(JSON.stringify(Object.assign({ jsonrpc: '2.0', id, method }, params !== undefined ? { params } : {})) + '\n');
        });
      };

      const initRes = await rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'lxp-s11-t294', version: '1.0.0' },
      });
      must(initRes && !initRes.error && initRes.result && initRes.result.serverInfo, 'initialize 成功返回 serverInfo');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const callRpcTool = async (idName, args) => {
        const resp = await rpc('tools/call', { name: idName, arguments: args });
        must(resp && !resp.error && resp.result, idName + ' JSON-RPC 无 error：' + JSON.stringify(resp && resp.error));
        const tool = resp.result;
        const payload = tool.structuredContent || JSON.parse(tool.content[0].text);
        return { tool, payload };
      };

      const t1 = await callRpcTool('paper_get_question', { consume: false });
      eq(t1.tool.isError, false, 'paper_get_question isError:false');
      eq(t1.payload.found, true, 'paper_get_question found:true');
      must(typeof t1.payload.quote === 'string' && t1.payload.quote.length > 0, 'paper_get_question quote 非空');
      eq(t1.payload.quote, quote, '返回 question 的 quote 与上报一致');
      eq(t1.payload.consumedAt, null, 'consume:false 未消费问题');

      const t2 = await callRpcTool('paper_get_reading_context', { includePages: true, paperId: paper.id });
      eq(t2.tool.isError, false, 'paper_get_reading_context isError:false');
      must(typeof t2.payload.pageText === 'string' && t2.payload.pageText.includes('BetaScatteringUnique55'),
        'reading_context pageText 含当前页已知词 BetaScatteringUnique55：' + t2.payload.pageText);
      must(!('pageTextError' in t2.payload), 'reading_context 成功无 pageTextError');

      const t3 = await callRpcTool('paper_get_pages_text', { paperId: paper.id, pages: [1, 2] });
      eq(t3.tool.isError, false, 'paper_get_pages_text isError:false');
      eq(t3.payload.totalPages, 2, 'MCP totalPages=2');
      eq(t3.payload.pages.length, 2, 'MCP pages.length=2');
      must(t3.payload.pages[0].text.includes('Gaussian kernel mapping alpha') &&
        t3.payload.pages[0].text.includes('second line of page one'), 'MCP 第 1 页文本正确');
      must(t3.payload.pages[1].text.includes('Beta scattering contrast eq 5') &&
        t3.payload.pages[1].text.includes('BetaScatteringUnique55'), 'MCP 第 2 页文本正确');

      /* 正常路径关闭 stdin，在 try 内先验证 5 秒内 exit 0 */
      child.stdin.end();
      const closedInfo = await Promise.race([
        exitPromise,
        new Promise(r => {
          const t = setTimeout(() => r(null), 5000);
          exitPromise.then(() => clearTimeout(t));
        }),
      ]);
      if (!closedInfo) {
        try { child.kill('SIGKILL'); } catch (_) {}
        await Promise.race([exitPromise, new Promise(r => setTimeout(r, 1000))]);
        throw new Error('MCP 子进程关闭 stdin 后未在 5 秒内以码 0 退出 stderr=' + stderrChunks.join('').slice(-800));
      }
      if (closedInfo.code !== 0) {
        throw new Error('MCP 子进程退出码非 0：' + closedInfo.code + ' stderr=' + stderrChunks.join('').slice(-800));
      }
      try { rl.close(); } catch (_) {}
      rl = null;
      child = null;
    } catch (e) {
      testErr = e;
    } finally {
      for (const [, p] of pending) clearTimeout(p.timer);
      pending.clear();
      if (rl) { try { rl.close(); } catch (_) {} }
      if (child) {
        try { child.stdin.end(); } catch (_) {}
        let info = exitInfo;
        if (!info) {
          info = await new Promise(resolve => {
            const t = setTimeout(() => resolve(null), 5000);
            const done = v => { clearTimeout(t); resolve(v); };
            child.once('exit', (code, signal) => done({ code, signal }));
          });
        }
        if (!info) {
          try { child.kill('SIGKILL'); } catch (_) {}
          cleanupErr = cleanupErr || new Error('MCP 子进程未能在 5 秒内退出');
        } else if (info.code !== 0) {
          cleanupErr = new Error('MCP 子进程退出码非 0：' + info.code + ' stderr=' + stderrChunks.join('').slice(-800));
        }
      }
      if (srv) {
        try { await srv.close(); } catch (e) { cleanupErr = cleanupErr || e; }
      }
    }
    if (testErr) throw testErr;
    if (cleanupErr) throw cleanupErr;
  });
}
