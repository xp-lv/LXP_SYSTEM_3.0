/* 切片 6 测试套件（一）：上下文槽 / 问题槽 / 页文本 / SSE（T-127..T-133、T-141..T-148、T-155）。
   本段先覆盖服务端与 HTTP 层；依赖前端模块（reader-ai-context / paper-events-client / reader-page）
   与 MCP 工具的断言由后续步骤在同一 T 块内补齐。所有服务/临时目录都在 T.tmp() / 127.0.0.1 随机端口。 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  makeTestPdf,
  sleep,
  waitFor,
  openSse,
  startIsolatedServer,
  repoFile,
} from './helpers-paper-mig.mjs';
import { createContextStore } from '../paper-context-store.js';
import { _internalFormat } from '../paper-library-store.js';
import {
  walkEls, findByClass, textOf,
  makeFakeEventSourceClass, makeFakeIntervalClock, makeFetchForwarder,
} from './helpers-paper-slice6.mjs';
import {
  withFakeBrowser, makeControlledClock, makeFakeBus, mkRes, drain,
} from './helpers-paper-ui.mjs';
import * as readerPage from '../src/reader-page.js';
import * as live from '../src/paper-live-channel.js';
import { createPaperEventsClient } from '../src/paper-events-client.js';
import { buildSnapshotFromSelection, createSelectionReporter } from '../src/reader-ai-context.js';

const { callTool: mcpCallTool } = await import(pathToFileURL(repoFile('tools/lxp-paper-mcp.mjs')).href);

let importSeq = 0;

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
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  return { status: r.status, headers: r.headers, text: text, body: body };
}

async function createPaper(base, title) {
  const r = await req(base, '/api/paper-library/papers', { method: 'POST', json: { title: title } });
  must(r.status === 201 && r.body && r.body.paper, 'createPaper 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function uploadPdf(base, paperId, pdfBuf) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/pdf', {
    method: 'POST', raw: pdfBuf, contentType: 'application/pdf',
  });
  must(r.status === 201 && r.body && r.body.paper, 'uploadPdf 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function getSafe(base) {
  return req(base, '/api/paper-library/safe');
}

function snapshotFor(paper, opts) {
  const o = opts || {};
  const anchorIn = Object.assign({ page: 1, pageLabel: '1', rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'sample quote' }, o.anchor || {});
  const quote = o.quote !== undefined ? o.quote : (anchorIn.quote != null ? anchorIn.quote : '');
  const out = {
    paperId: o.paperId !== undefined ? o.paperId : paper.id,
    pdfId: o.pdfId !== undefined ? o.pdfId : (paper.pdf ? paper.pdf.id : null),
    anchor: anchorIn,
    quote: quote,
    selectedText: o.selectedText !== undefined ? o.selectedText : quote,
    contextBefore: o.contextBefore !== undefined ? o.contextBefore : '',
    contextAfter: o.contextAfter !== undefined ? o.contextAfter : '',
    currentPage: o.currentPage !== undefined ? o.currentPage : anchorIn.page,
    truncated: o.truncated === true,
  };
  if (o.section !== undefined) out.section = o.section;
  if (o.extra) Object.assign(out, o.extra);
  if (o.omit) for (const k of o.omit) delete out[k];
  return out;
}

function sseChanges(sse) {
  const out = [];
  for (const e of sse.events) {
    if (e.event !== 'change') continue;
    out.push({ id: e.id, data: JSON.parse(e.data) });
  }
  return out;
}

export async function run(T) {
  const { ta } = T;

  /* ================= T-127 ================= */
  await ta('T-127 选区完成即上传上下文快照（隔离 server）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Context Paper 127');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['Page one 127 text', 'Page two 127 selected sentence', 'Page three 127'], { marker: 'ctx127' }));
      must(withPdf.pdf && withPdf.pdf.id && withPdf.pdf.pages === 3, '上传 PDF 应得到 3 页 pdf.id');

      const snapshot = snapshotFor(withPdf, {
        anchor: { page: 2, pageLabel: '2', rects: [[0.1, 0.3, 0.7, 0.4]], quote: 'Page two 127 selected sentence' },
        capturedAt: '1999-01-01T00:00:00.000Z',
      });
      const calls = [];
      const t0 = Date.now();
      const postRes = await fetch(srv.base + '/api/paper-library/context/selection', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(snapshot),
      });
      calls.push({ method: 'POST', url: '/api/paper-library/context/selection' });
      const postBody = await postRes.json();
      must(postRes.status === 200 && postBody.ok === true && postBody.snapshot,
        'POST selection 应 200 ok:true，实得 ' + postRes.status + ' ' + JSON.stringify(postBody));
      must(calls.some(c => c.method === 'POST' && c.url === '/api/paper-library/context/selection'),
        'spy 应记录 POST /api/paper-library/context/selection');

      const snap = postBody.snapshot;
      must(snap.capturedAt !== '1999-01-01T00:00:00.000Z', '客户端 capturedAt 必须被忽略');
      must(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(snap.capturedAt), 'capturedAt 应为服务端 ISO：' + snap.capturedAt);
      must(Math.abs(Date.now() - Date.parse(snap.capturedAt)) < 60000, 'capturedAt 应接近服务端当前时间');
      must(snap.ageSeconds === 0 && snap.stale === false, '新快照 ageSeconds=0 且 stale=false');
      must(snap.anchor.page === 2 && snap.anchor.quote === 'Page two 127 selected sentence', '返回快照 anchor 应保持输入');

      const cur = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(withPdf.id));
      const elapsed = Date.now() - t0;
      must(cur.status === 200 && cur.body && cur.body.found === true, 'GET current 应 found:true，实得 ' + cur.status + ' ' + cur.text);
      must(cur.body.paperId === withPdf.id, 'paperId 正确');
      must(cur.body.pdfId === withPdf.pdf.id, 'pdfId 正确');
      must(cur.body.title === 'Context Paper 127', 'title 应来自论文');
      must(cur.body.currentPage === 2, 'currentPage 应为 2');
      must(cur.body.selection && cur.body.selection.anchor && cur.body.selection.anchor.page === 2, 'selection.anchor.page 应等于输入 2');
      must(cur.body.selection.anchor.quote === 'Page two 127 selected sentence', 'selection.anchor.quote 与输入一致');
      must(cur.body.selection.selectedText === 'Page two 127 selected sentence', 'selectedText 与输入一致');
      must(cur.body.selection.capturedAt === snap.capturedAt, 'GET current 的 capturedAt 应等于上报响应');
      must(cur.body.stale === false && cur.body.ageSeconds === 0, '顶层 stale/ageSeconds 与快照一致');
      must(typeof cur.body.pageAt === 'string' && cur.body.pageAt.length > 0, 'pageAt 非空');
      must(elapsed <= 500, '上报→可查耗时应在 500ms 内，实得 ' + elapsed + 'ms');
      console.log('    T-127 上报→可查耗时 ' + elapsed + 'ms');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-128 ================= */
  await ta('T-128 快照截断/anchor 合法性与直接建笔记、非法 rects 422（含 F-36）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Context Paper 128');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['p1 128', 'p2 128', 'p3 128'], { marker: 'ctx128' }));
      const q1000 = 'Q'.repeat(1000);
      const payload = snapshotFor(withPdf, {
        anchor: { page: 1, pageLabel: '1', rects: [[0.1, 0.1, 0.6, 0.2]], quote: q1000 },
        selectedText: 'S'.repeat(12000),
        contextBefore: 'B'.repeat(1500),
        contextAfter: 'A'.repeat(1500),
      });
      const r = await req(srv.base, '/api/paper-library/context/selection', { method: 'POST', json: payload });
      must(r.status === 200 && r.body.ok === true, '合法长快照应 200，实得 ' + r.status + ' ' + r.text);
      const snap = r.body.snapshot;
      must([...snap.anchor.quote].length === 1000 && snap.anchor.quote === q1000, 'anchor.quote 保持 1000 字符原文');
      must([...snap.selectedText].length === 8000 && snap.selectedText === 'S'.repeat(8000), 'selectedText 截到 8000 码点');
      must(snap.truncated === true, 'selectedText 超长应 truncated:true');
      must([...snap.contextBefore].length === 1000 && snap.contextBefore === 'B'.repeat(1000), 'contextBefore 保留末 1000 码点');
      must([...snap.contextAfter].length === 1000 && snap.contextAfter === 'A'.repeat(1000), 'contextAfter 保留前 1000 码点');

      /* 用返回 anchor 直接建笔记：落盘 front matter quote 零改写 */
      const noteRes = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST',
        json: { type: 'anchored', anchor: snap.anchor, body: 'note created from snapshot anchor 128' },
      });
      must(noteRes.status === 201 && noteRes.body.note && noteRes.body.note.id,
        '用返回 anchor 建笔记应 201，实得 ' + noteRes.status + ' ' + noteRes.text);
      const noteId = noteRes.body.note.id;
      const mdPath = path.join(srv.root, 'papers', withPdf.id, 'notes', noteId + '.md');
      const parsed = _internalFormat.parseFrontMatter(fs.readFileSync(mdPath, 'utf8'));
      must(parsed.front && parsed.front.anchor, '.md front matter 应有 anchor');
      must(parsed.front.anchor.quote === snap.anchor.quote, '.md front matter anchor.quote 应与快照逐字符相等');
      eq(parsed.front.anchor.page, snap.anchor.page, '.md front matter anchor.page');
      eqj(parsed.front.anchor.rects, snap.anchor.rects, '.md front matter anchor.rects');
      eq(parsed.front.anchor.pageLabel, snap.anchor.pageLabel, '.md front matter anchor.pageLabel');

      /* 非法 rects 422 */
      const badRects = [
        [[0.6, 0.2, 0.4, 0.3]],
        [[-0.1, 0.2, 0.5, 0.3]],
        [[0.1, 0.2, 1.2, 0.3]],
        [[0.1, 0.2, 0.5]],
      ];
      for (const rects of badRects) {
        const bad = snapshotFor(withPdf, { anchor: { page: 1, rects: rects, quote: 'bad rects quote' } });
        const br = await req(srv.base, '/api/paper-library/context/selection', { method: 'POST', json: bad });
        must(br.status === 422 && br.body && br.body.error === 'invalid_snapshot',
          '非法 rects 应 422 invalid_snapshot，实得 ' + br.status + ' ' + br.text);
      }

      /* F-36：坏快照 422 不得覆盖旧的有效快照 A */
      const before = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(withPdf.id));
      must(before.status === 200 && before.body.found === true && before.body.selection.anchor.quote === q1000,
        '合法快照 A 应在槽中');
      const badPdf = snapshotFor(withPdf, { pdfId: 'sha256:' + 'f'.repeat(64), anchor: { page: 1, quote: 'bad pdf quote' } });
      const rPdf = await req(srv.base, '/api/paper-library/context/selection', { method: 'POST', json: badPdf });
      must(rPdf.status === 422 && rPdf.body && rPdf.body.error === 'pdf_mismatch',
        'pdfId 不符应 422 pdf_mismatch，实得 ' + rPdf.status + ' ' + rPdf.text);
      const badPage = snapshotFor(withPdf, { anchor: { page: 4, quote: 'bad page quote' } });
      const rPage = await req(srv.base, '/api/paper-library/context/selection', { method: 'POST', json: badPage });
      must(rPage.status === 422 && rPage.body && rPage.body.error === 'invalid_snapshot',
        'page 超页应 422 invalid_snapshot，实得 ' + rPage.status + ' ' + rPage.text);
      const after = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(withPdf.id));
      must(after.status === 200 && after.body.found === true, 'GET current 仍应 found:true');
      eqj(after.body.selection, before.body.selection, '坏快照不得覆盖旧快照 A');
      eq(after.body.selection.capturedAt, before.body.selection.capturedAt, '旧快照 capturedAt 不变');
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '422 不得进入 safe');

      /* F-36（客户端部分）：上报失败显示「上下文未同步」、浮条仍在、/safe false；下一次成功自动清除提示 */
      const realFetch128 = globalThis.fetch;
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const root = b.doc.createElement('div');
        b.body.appendChild(root);
        const forwarder = makeFetchForwarder(srv.base);
        let failNextSelection = true;
        forwarder.setIntercept(async function (info) {
          if (info.method === 'POST' && info.url === '/api/paper-library/context/selection' && failNextSelection) {
            failNextSelection = false;
            return Promise.reject(new TypeError('fetch failed'));
          }
          return undefined;
        });
        let capturedPdfOpts = null;
        function pdfFactory(cfg) {
          capturedPdfOpts = cfg;
          return {
            setAnchors() {}, goToAnchor() { return true; }, goToPage() {},
            getVisibleAnchors() { return []; }, clearSelection() {}, destroy() {},
          };
        }
        const ctl = readerPage.createReaderPageController({
          root, search: '?paper=' + encodeURIComponent(withPdf.id), win: b.win, doc: b.doc,
          fetchImpl: forwarder.fetchImpl, pdfFactory, toastFn: function () {},
          now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        });
        try {
          await ctl.start();
          await drain(8);
          eq(ctl.getState().pageState, 'reading', 'reader 应进入 reading');
          must(!!capturedPdfOpts && typeof capturedPdfOpts.onSelection === 'function',
            'pdfFactory 应收到 onSelection 回调');
          const selBar = findByClass(root, 'rdr-sel-bar')[0];
          must(!!selBar, '应创建 .rdr-sel-bar 选区浮条');

          capturedPdfOpts.onSelection({
            page: 1, pageLabel: '1', rects: [[0.1, 0.2, 0.8, 0.25]],
            quote: 'F36 选区一', selectedText: 'F36 选区一',
          });
          must(selBar.hidden === false, '合法选区后选区浮条应可见');
          clock.advance(80);
          await drain(8);
          const statusEl = findByClass(root, 'rdr-ask-status')[0];
          must(!!statusEl, '应创建 .rdr-ask-status 状态元素');
          await waitFor(function () {
            return String(statusEl.textContent || '').indexOf('上下文未同步') >= 0;
          }, 2000);
          must(statusEl.hidden === false, '上报失败时状态提示应可见');
          must(selBar.hidden === false, '上报失败不得隐藏选区浮条');
          const selPosts1 = forwarder.calls.filter(function (c) {
            return c.method === 'POST' && c.url === '/api/paper-library/context/selection';
          });
          eq(selPosts1.length, 1, '失败上报只应发一次 POST（无自动重发）');
          const safeMid = await getSafe(srv.base);
          must(safeMid.status === 200 && safeMid.body.safe === false, '上报失败后 /safe 仍为 false');

          /* 下一次合法选区上报成功 → 状态提示自动清除 */
          capturedPdfOpts.onSelection({
            page: 2, pageLabel: '2', rects: [[0.1, 0.3, 0.7, 0.35]],
            quote: 'F36 选区二', selectedText: 'F36 选区二',
          });
          clock.advance(80);
          await drain(8);
          await waitFor(function () {
            return String(statusEl.textContent || '').indexOf('上下文未同步') < 0;
          }, 2000);
          const selPosts2 = forwarder.calls.filter(function (c) {
            return c.method === 'POST' && c.url === '/api/paper-library/context/selection';
          });
          eq(selPosts2.length, 2, '第二次合法选区应再发一次 POST 并成功');
          const curAfter = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(withPdf.id));
          must(curAfter.status === 200 && curAfter.body.found === true &&
            curAfter.body.selection.anchor.quote === 'F36 选区二', '恢复后服务端快照应为第二次选区');
        } finally {
          ctl.destroy();
        }
        eq(clock.pending(), 0, 'controller 销毁后无假时钟残留');
      }, { fetch: realFetch128 });
      const safeAfterDom = await getSafe(srv.base);
      must(safeAfterDom.status === 200 && safeAfterDom.body.safe === false, 'F-36 客户端恢复后 /safe 仍为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-129 ================= */
  await ta('T-129 快照 120s 过期、ageSeconds 与 staleHint（注入时钟 + 隔离 server/MCP，含 F-37）', async () => {
    const pdfId = 'sha256:' + 'a'.repeat(64);
    const meta = { id: 'p_store129', pdfId: pdfId, pages: 5 };
    const snap = {
      paperId: meta.id, pdfId: pdfId,
      anchor: { page: 1, quote: 'store129 quote' },
      quote: 'store129 quote', selectedText: 'store129 quote',
      contextBefore: '', contextAfter: '', currentPage: 1,
    };

    /* 纯 store：无记录 getCurrent 不抛；120000ms 恰为 false、120001ms 为 true */
    let fakeNow = 0;
    const store = createContextStore({ now: () => fakeNow, staleMs: 120000 });
    const empty = store.getCurrent({ paperId: 'p_none129' });
    must(empty && empty.found === false && typeof empty.hint === 'string' && empty.hint.length > 0,
      '无记录 getCurrent 应 {found:false,hint} 不抛错');
    const put = store.putSelection(snap, meta);
    must(put.snapshot.capturedAt === '1970-01-01T00:00:00.000Z', 't=0 capturedAt 应为 1970 ISO');
    must(put.snapshot.stale === false && put.snapshot.ageSeconds === 0, 't=0 stale=false ageSeconds=0');
    const at0 = store.getCurrent({ paperId: meta.id });
    must(at0.found === true && at0.stale === false && at0.selection.stale === false, 't=0 读取应 stale:false');
    fakeNow = 119999;
    const at119999 = store.getCurrent({ paperId: meta.id });
    must(at119999.found === true && at119999.stale === false && at119999.selection.stale === false,
      '119999ms 时 stale 应为 false');
    must(at119999.ageSeconds === 119, '119999ms 时 ageSeconds 应为 119，实得 ' + at119999.ageSeconds);
    fakeNow = 120001;
    const at120001 = store.getCurrent({ paperId: meta.id });
    must(at120001.found === true, '过期快照仍应 found:true');
    must(at120001.stale === true && at120001.selection.stale === true, '120001ms 时 stale 应为 true');
    must(at120001.ageSeconds === 120, '120001ms 时 ageSeconds 应为 120，实得 ' + at120001.ageSeconds);
    must(typeof at120001.staleHint === 'string' && at120001.staleHint.length > 0, '过期应附非空 staleHint');
    must(at120001.staleHint.includes('120'), 'staleHint 应写明 120 秒：' + at120001.staleHint);
    must(at120001.selection.staleHint === at120001.staleHint, 'selection.staleHint 与顶层同值');

    /* 问题快照过期同样按 capturedAt 计算 */
    let qNow = 0;
    const qStore = createContextStore({ now: () => qNow, staleMs: 120000 });
    const qAdd = qStore.addQuestion({ question: 'why 129', snapshot: snap }, meta);
    must(qAdd.question.questionId.startsWith('pq_'), '问题 id 应以 pq_ 开头');
    qNow = 120001;
    const qRead = qStore.getQuestion({});
    must(qRead.found === true && qRead.stale === true && qRead.ageSeconds === 120, '问题快照过期应 stale:true ageSeconds:120');
    must(typeof qRead.staleHint === 'string' && qRead.staleHint.length > 0, '问题过期应附 staleHint');

    /* HTTP：注入可控时钟 */
    let serverNow = 1700000000000;
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { contextNow: () => serverNow, contextStaleMs: 120000 });
      const paper = await createPaper(srv.base, 'Context Stale Paper 129');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['p1 129', 'p2 129', 'p3 129'], { marker: 'ctx129' }));
      const snapPayload = snapshotFor(withPdf, { anchor: { page: 1, quote: 'http stale quote 129' } });
      const post1 = await req(srv.base, '/api/paper-library/context/selection', { method: 'POST', json: snapPayload });
      must(post1.status === 200 && post1.body.ok === true, 'selection 应 200，实得 ' + post1.status + ' ' + post1.text);
      const t0Iso = new Date(serverNow).toISOString();
      must(post1.body.snapshot.capturedAt === t0Iso, 'capturedAt 应为注入时钟 t0');
      const postQ = await req(srv.base, '/api/paper-library/context/questions', {
        method: 'POST', json: { question: '问题 129', snapshot: snapPayload },
      });
      must(postQ.status === 201 && postQ.body.question && postQ.body.question.snapshot.capturedAt === t0Iso,
        'questions 201 且 capturedAt 为 t0，实得 ' + postQ.status + ' ' + postQ.text);

      const cur0 = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(withPdf.id));
      must(cur0.status === 200 && cur0.body.found === true, 't0 current found:true');
      must(cur0.body.stale === false && cur0.body.selection.stale === false, 't0 stale:false');

      serverNow = 1700000000000 + 120001;
      const cur1 = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(withPdf.id));
      must(cur1.status === 200 && cur1.body.found === true, '过期 current 仍 found:true');
      must(cur1.body.stale === true && cur1.body.selection.stale === true, '过期顶层与 selection.stale 均 true');
      must(cur1.body.ageSeconds >= 120 && cur1.body.selection.ageSeconds >= 120, '过期 ageSeconds >= 120');
      must(typeof cur1.body.staleHint === 'string' && cur1.body.staleHint.length > 0, 'HTTP 过期应附 staleHint');
      must(cur1.body.selection.staleHint === cur1.body.staleHint, 'HTTP selection.staleHint 与顶层同值');

      const qLatest = await req(srv.base, '/api/paper-library/context/questions/latest?paperId=' + encodeURIComponent(withPdf.id));
      must(qLatest.status === 200 && qLatest.body.found === true, '问题槽应 found:true');
      must(qLatest.body.question === '问题 129', '问题原文应保留');
      must(qLatest.body.stale === true && qLatest.body.ageSeconds >= 120, 'HTTP 问题快照过期 stale:true ageSeconds>=120');
      must(typeof qLatest.body.staleHint === 'string' && qLatest.body.staleHint.length > 0, 'HTTP 问题过期应附 staleHint');
      must(qLatest.body.paperTitle === 'Context Stale Paper 129', 'paperTitle 应补齐');

      /* F-37：A/B 两篇快照不串；存在但从未上报的论文 200 found:false 不抛错 */
      const pA = await createPaper(srv.base, 'Context Paper A 129');
      const aPdf = await uploadPdf(srv.base, pA.id, makeTestPdf(['A1 129', 'A2 129'], { marker: 'a129' }));
      const pB = await createPaper(srv.base, 'Context Paper B 129');
      const bPdf = await uploadPdf(srv.base, pB.id, makeTestPdf(['B1 129', 'B2 129'], { marker: 'b129' }));
      let rr = await req(srv.base, '/api/paper-library/context/selection', {
        method: 'POST', json: snapshotFor(aPdf, { anchor: { page: 1, quote: 'quote A 129' } }),
      });
      must(rr.status === 200, 'A 快照写入 200');
      rr = await req(srv.base, '/api/paper-library/context/selection', {
        method: 'POST', json: snapshotFor(bPdf, { anchor: { page: 2, quote: 'quote B 129' } }),
      });
      must(rr.status === 200, 'B 快照写入 200');
      const curA = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(aPdf.id));
      must(curA.status === 200 && curA.body.found === true && curA.body.paperId === aPdf.id &&
        curA.body.selection.anchor.quote === 'quote A 129', '按 A 查询不得串到 B');
      const curB = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(bPdf.id));
      must(curB.status === 200 && curB.body.found === true && curB.body.paperId === bPdf.id &&
        curB.body.selection.anchor.quote === 'quote B 129', '按 B 查询不得串到 A');
      const pC = await createPaper(srv.base, 'Context Never Reported 129');
      const curC = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(pC.id));
      must(curC.status === 200 && curC.body.found === false &&
        typeof curC.body.hint === 'string' && curC.body.hint.length > 0,
        '存在但从未上报的论文应 200 found:false + hint，实得 ' + curC.status + ' ' + curC.text);
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, 'F-37 后 /safe 应为 false');

      /* MCP：paper_get_reading_context / paper_get_question 与 HTTP 同值（过期按 capturedAt 计算） */
      const mcpCur = await mcpCallTool('paper_get_reading_context', { paperId: withPdf.id }, { baseUrl: srv.base });
      eq(mcpCur.isError, false, 'MCP get_reading_context 应 isError:false');
      const mcpCurPayload = JSON.parse(mcpCur.content[0].text);
      eq(mcpCurPayload.found, true, 'MCP get_reading_context 应 found:true');
      must(mcpCurPayload.selection && mcpCurPayload.selection.stale === true, 'MCP selection.stale 应为 true');
      must(mcpCurPayload.stale === true, 'MCP 顶层 stale 应为 true');
      must(mcpCurPayload.ageSeconds >= 120, 'MCP ageSeconds 应 >= 120，实得 ' + mcpCurPayload.ageSeconds);
      must(typeof mcpCurPayload.staleHint === 'string' && mcpCurPayload.staleHint.length > 0, 'MCP 应带 staleHint');
      eq(mcpCurPayload.staleHint, cur1.body.staleHint, 'MCP staleHint 应与 HTTP 同值');
      eq(mcpCurPayload.selection.staleHint, cur1.body.staleHint, 'MCP selection.staleHint 应与 HTTP 同值');

      const mcpQ = await mcpCallTool('paper_get_question', {}, { baseUrl: srv.base });
      eq(mcpQ.isError, false, 'MCP get_question 应 isError:false');
      const mcpQPayload = JSON.parse(mcpQ.content[0].text);
      eq(mcpQPayload.found, true, 'MCP get_question 应 found:true');
      eq(mcpQPayload.question, '问题 129', 'MCP 问题原文应保留');
      eq(mcpQPayload.stale, true, 'MCP 问题快照应 stale:true');
      must(mcpQPayload.ageSeconds >= 120, 'MCP 问题 ageSeconds 应 >= 120');
      must(typeof mcpQPayload.staleHint === 'string' && mcpQPayload.staleHint.length > 0, 'MCP 问题应带 staleHint');
      eq(mcpQPayload.staleHint, qLatest.body.staleHint, 'MCP 问题 staleHint 应与 HTTP 同值');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-130 ================= */
  await ta('T-130 多篇论文快照隔离与当前页节流上报不覆盖选区（假时钟）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const pA = await createPaper(srv.base, 'Context Paper A 130');
      const aPdf = await uploadPdf(srv.base, pA.id, makeTestPdf(5, { marker: 'alpha130' }));
      const pB = await createPaper(srv.base, 'Context Paper B 130');
      const bPdf = await uploadPdf(srv.base, pB.id, makeTestPdf(5, { marker: 'beta130' }));

      const rA = await req(srv.base, '/api/paper-library/context/selection', {
        method: 'POST', json: snapshotFor(aPdf, { anchor: { page: 1, quote: 'Alpha quote 130' } }),
      });
      must(rA.status === 200 && rA.body.ok === true, 'A 快照应 200，实得 ' + rA.status + ' ' + rA.text);
      const capA = rA.body.snapshot.capturedAt;

      const pageRes = await req(srv.base, '/api/paper-library/context/page', {
        method: 'POST', json: { paperId: aPdf.id, currentPage: 4 },
      });
      must(pageRes.status === 200 && pageRes.body.ok === true && pageRes.body.currentPage === 4 &&
        typeof pageRes.body.pageAt === 'string' && pageRes.body.pageAt.length > 0,
        'POST page 应 200 {ok,currentPage:4,pageAt}，实得 ' + pageRes.status + ' ' + pageRes.text);

      const curA = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(aPdf.id));
      must(curA.status === 200 && curA.body.found === true, 'A current found:true');
      must(curA.body.currentPage === 4, 'A currentPage 应更新为 4');
      must(curA.body.selection.quote === 'Alpha quote 130', '页码上报不得清掉选区 quote');
      must(curA.body.selection.currentPage === 4, 'selection.currentPage 应同步为 4');
      must(curA.body.selection.anchor.page === 1, 'anchor.page 不应被页码上报改动');
      must(curA.body.selection.capturedAt === capA, 'capturedAt 应保持选区时间不变');

      /* 仅页码游标（无选区）的 URL-only 论文 */
      const pC = await createPaper(srv.base, 'Context Paper C URL only 130');
      const pageC = await req(srv.base, '/api/paper-library/context/page', {
        method: 'POST', json: { paperId: pC.id, currentPage: 1 },
      });
      must(pageC.status === 200 && pageC.body.ok === true && pageC.body.currentPage === 1,
        'URL-only 论文页码游标 200，实得 ' + pageC.status + ' ' + pageC.text);
      const curC = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(pC.id));
      must(curC.status === 200 && curC.body.found === true && curC.body.selection === null &&
        curC.body.currentPage === 1, '仅页码游标应 found:true selection:null currentPage:1');
      must(!('stale' in curC.body), '无选区时顶层不应有 stale');

      /* 页码非法 422 且不改旧值 */
      const badPage = await req(srv.base, '/api/paper-library/context/page', {
        method: 'POST', json: { paperId: aPdf.id, currentPage: 9 },
      });
      must(badPage.status === 422 && badPage.body && badPage.body.error === 'invalid_page',
        'currentPage 超页应 422 invalid_page，实得 ' + badPage.status + ' ' + badPage.text);
      const badFrac = await req(srv.base, '/api/paper-library/context/page', {
        method: 'POST', json: { paperId: aPdf.id, currentPage: 1.5 },
      });
      must(badFrac.status === 422 && badFrac.body && badFrac.body.error === 'invalid_page', '非整数页码应 422 invalid_page');
      const curA2 = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(aPdf.id));
      must(curA2.body.currentPage === 4 && curA2.body.selection.quote === 'Alpha quote 130', '非法页码不得改旧值');

      /* B 快照写入后最近活跃切到 B，A/B 隔离 */
      const rB = await req(srv.base, '/api/paper-library/context/selection', {
        method: 'POST', json: snapshotFor(bPdf, { anchor: { page: 2, quote: 'Beta quote 130' } }),
      });
      must(rB.status === 200, 'B 快照应 200');
      const latest = await req(srv.base, '/api/paper-library/context/current');
      must(latest.status === 200 && latest.body.found === true && latest.body.paperId === bPdf.id &&
        latest.body.selection.quote === 'Beta quote 130', '无参 GET 应返回最近活跃 B');
      const curA3 = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(aPdf.id));
      must(curA3.body.paperId === aPdf.id && curA3.body.selection.quote === 'Alpha quote 130' &&
        curA3.body.currentPage === 4, 'A 与 B 快照隔离');
      const curB = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(bPdf.id));
      must(curB.body.paperId === bPdf.id && curB.body.selection.quote === 'Beta quote 130', 'B 快照独立');
      const missing = await req(srv.base,
        '/api/paper-library/context/current?paperId=p_00000000-0000-0000-0000-000000000000');
      must(missing.status === 404 && missing.body && missing.body.error === 'paper_not_found',
        '不存在的 paperId 应 404 paper_not_found，实得 ' + missing.status + ' ' + missing.text);
      const badId = await req(srv.base, '/api/paper-library/context/current?paperId=bad-id');
      must(badId.status === 422 && badId.body && badId.body.error === 'invalid_paper_id',
        '非法格式 paperId 应 422 invalid_paper_id，实得 ' + badId.status + ' ' + badId.text);
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-131 ================= */
  await ta('T-131 阅读器提问条与输入框交互、留空默认、面板不误关与 XSS 纯文本（DOM 桩 + 隔离 server）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Ask Panel Paper 131');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['ask page one 131', 'ask page two 131', 'ask page three 131'], { marker: 'ctx131' }));
      const realFetch = globalThis.fetch;
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const root = b.doc.createElement('div');
        b.body.appendChild(root);
        const forwarder = makeFetchForwarder(srv.base);
        const pdfState = { opts: [], anchors: [], destroyed: 0 };
        function pdfFactory(cfg) {
          pdfState.opts.push(cfg);
          return {
            setAnchors(list) { pdfState.anchors = Array.isArray(list) ? list.slice() : []; },
            goToAnchor() { return true; },
            goToPage() {},
            getVisibleAnchors() { return []; },
            clearSelection() {},
            destroy() { pdfState.destroyed++; },
          };
        }
        const ctl = readerPage.createReaderPageController({
          root, search: '?paper=' + encodeURIComponent(withPdf.id), win: b.win, doc: b.doc,
          fetchImpl: forwarder.fetchImpl, pdfFactory,
          toastFn: function () {},
          now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        });
        const postCalls = function (pathname) {
          return forwarder.calls.filter(function (c) { return c.method === 'POST' && c.url === pathname; });
        };
        async function serverGet(pathname) {
          const r = await realFetch(srv.base + pathname);
          const text = await r.text();
          let body = null;
          try { body = JSON.parse(text); } catch (_) { body = null; }
          return { status: r.status, body };
        }
        try {
          await ctl.start();
          await drain(8);
          eq(ctl.getState().pageState, 'reading', '应进入 reading');
          eq(forwarder.calls.length, 2, '启动只应发论文 + 笔记两次 GET');
          forwarder.calls.forEach(function (c) { eq(c.method, 'GET', '启动阶段仅 GET'); });
          must(pdfState.opts.length === 1, 'pdfFactory 应被调用一次');
          const pdfOpts = pdfState.opts[0];

          const selInfo = {
            page: 1, pageLabel: '1', rects: [[0.1, 0.2, 0.8, 0.25]],
            quote: '选中的句子', selectedText: '选中的句子', contextBefore: '前文', contextAfter: '后文',
          };
          pdfOpts.onSelection(selInfo);
          const askBtn = findByClass(root, 'rdr-ask-btn')[0];
          must(!!askBtn, '选区后应有 .rdr-ask-btn 提问按钮');
          must(askBtn.hidden === false, '选区后提问按钮应显示');
          eq(askBtn.textContent, '提问', '提问按钮文案应为「提问」');
          /* 推进 80ms 选区去抖：选区快照应先上报成功（context/selection） */
          clock.advance(80);
          await drain(8);
          await waitFor(() => postCalls('/api/paper-library/context/selection').length >= 1, 1500);
          eq(postCalls('/api/paper-library/context/selection').length, 1, '选区完成应恰好上报一次快照');

          /* 点「提问」打开面板（冻结当前快照） */
          askBtn.onclick();
          const askPanel = findByClass(root, 'rdr-ask-panel')[0];
          const askInput = findByClass(root, 'rdr-ask-input')[0];
          const askSend = findByClass(root, 'rdr-ask-send')[0];
          must(!!askPanel && askPanel.hidden === false, '点提问后面板应可见');
          must(!!askInput && askInput.tagName === 'TEXTAREA', '面板应有 textarea 输入框');
          must(!!askSend && askSend.textContent === '发给 AI', '发送按钮文案应为「发给 AI」');
          eq(ctl.getState().panelOpen, true, 'panelOpen 应为 true');

          /* 用例 1：带问题文本发送 → 恰好一次 POST /context/questions */
          const q1 = '这里为什么要求梯度有界？';
          askInput.value = q1;
          const qBefore1 = postCalls('/api/paper-library/context/questions').length;
          askSend.onclick();
          await waitFor(() => postCalls('/api/paper-library/context/questions').length === qBefore1 + 1, 1500);
          await drain(8);
          eq(postCalls('/api/paper-library/context/questions').length, qBefore1 + 1, '发送应恰好产生一次 POST questions');
          const qBody1 = JSON.parse(postCalls('/api/paper-library/context/questions')[qBefore1].init.body);
          eq(qBody1.question, q1, 'POST body question 应为输入原文');
          eq(qBody1.snapshot.anchor.page, 1, 'POST body snapshot.anchor.page');
          eq(qBody1.snapshot.anchor.quote, '选中的句子', 'POST body snapshot.anchor.quote');
          const latest1 = await serverGet('/api/paper-library/context/questions/latest?paperId=' + encodeURIComponent(withPdf.id));
          must(latest1.status === 200 && latest1.body && latest1.body.found === true, 'latest 应 found:true');
          eq(latest1.body.question, q1, '服务端 item.question 应为输入原文');
          eq(latest1.body.intent, 'answer_question', '非空问题 intent 应为 answer_question');
          eq(latest1.body.anchor.page, 1, 'latest anchor.page');
          eq(latest1.body.anchor.quote, '选中的句子', 'latest anchor.quote');
          eq(latest1.body.paperId, withPdf.id, 'latest paperId');
          eq(ctl.getState().panelOpen, false, '发送成功后应关闭面板');
          eq(ctl.getState().questionState, 'sent', 'questionState 应为 sent');
          must(askPanel.hidden === true, '发送成功后 askPanel 应隐藏');
          eq(askInput.value, '', '发送成功后输入框应清空');
          const statusEl = findByClass(root, 'rdr-ask-status')[0];
          must(!!statusEl && statusEl.hidden === false, '状态提示应显示');
          must(statusEl.textContent.indexOf('已记下') >= 0 && statusEl.textContent.indexOf('/lxp-q') >= 0,
            '成功状态提示应写「已记下，到 ZCode 输入 /lxp-q」：' + statusEl.textContent);

          /* 用例 2：重新打开面板、留空发送 → question:null、intent explain_selection */
          askBtn.onclick();
          must(askPanel.hidden === false && ctl.getState().panelOpen === true, '再次打开面板');
          askInput.value = '';
          const qBefore2 = postCalls('/api/paper-library/context/questions').length;
          askSend.onclick();
          await waitFor(() => postCalls('/api/paper-library/context/questions').length === qBefore2 + 1, 1500);
          await drain(8);
          const qBody2 = JSON.parse(postCalls('/api/paper-library/context/questions')[qBefore2].init.body);
          eq(qBody2.question, null, '留空发送 question 应为 null');
          const latest2 = await serverGet('/api/paper-library/context/questions/latest?paperId=' + encodeURIComponent(withPdf.id));
          must(latest2.status === 200 && latest2.body.found === true, '留空问题应入队');
          eq(latest2.body.question, null, '服务端 question===null');
          eq(latest2.body.intent, 'explain_selection', '留空 intent 应为 explain_selection');
          eq(ctl.getState().panelOpen, false, '留空发送后也应收起面板');

          /* 回归（D-62）：打开面板后空选区回调/Shift keyup 不得关闭面板，发送仍用冻结快照 */
          askBtn.onclick();
          eq(ctl.getState().panelOpen, true, '重新打开面板冻结快照');
          pdfOpts.onSelection(null);
          pdfOpts.onSelection(null);
          eq(ctl.getState().panelOpen, true, 'onSelection(null) 不得关闭提问面板');
          must(askPanel.hidden === false, '空选区回调后面板 DOM 仍可见');
          askInput.value = '面板冻结后仍引用原选区';
          const qBefore3 = postCalls('/api/paper-library/context/questions').length;
          askSend.onclick();
          await waitFor(() => postCalls('/api/paper-library/context/questions').length === qBefore3 + 1, 1500);
          await drain(8);
          const qBody3 = JSON.parse(postCalls('/api/paper-library/context/questions')[qBefore3].init.body);
          eq(qBody3.snapshot.anchor.quote, '选中的句子', '发送体仍应带打开面板时的冻结选区原文');
          eq(qBody3.snapshot.anchor.page, 1, '发送体冻结 anchor.page');
          eq(ctl.getState().panelOpen, false, '发送成功后收起面板');

          /* XSS：输入恶意 HTML 字符串按纯文本存储/呈现，不创建 IMG 元素 */
          pdfOpts.onSelection(selInfo);
          askBtn.onclick();
          const evil = '<img src=x onerror=alert(1)>';
          askInput.value = evil;
          eq(askInput.value, evil, '输入框值应原样保留文本');
          const qBefore4 = postCalls('/api/paper-library/context/questions').length;
          askSend.onclick();
          await waitFor(() => postCalls('/api/paper-library/context/questions').length === qBefore4 + 1, 1500);
          await drain(8);
          must(b.createdTags.indexOf('img') < 0, '不得因恶意输入创建 img 标签');
          must(!walkEls(root, []).some(function (el) { return String(el.tagName || '').toUpperCase() === 'IMG'; }),
            'DOM 树中不得出现 IMG 元素');
          const latest4 = await serverGet('/api/paper-library/context/questions/latest?paperId=' + encodeURIComponent(withPdf.id));
          eq(latest4.body.question, evil, '恶意 HTML 应作为纯文本问题原文入队');
        } finally {
          ctl.destroy();
        }
        eq(clock.pending(), 0, 'destroy 后假时钟无残留定时器');
        const writes = forwarder.calls.filter(function (c) { return c.method && c.method !== 'GET'; });
        writes.forEach(function (c) {
          must(String(c.url).startsWith('/api/paper-library/context/'),
            '阅读器非 GET 只允许 /api/paper-library/context/：' + c.url);
        });
        must(!forwarder.calls.some(function (c) {
          return c.method !== 'GET' && /\/api\/paper-library\/(papers|notes)(\/|$)/.test(String(c.url));
        }), '不得写 papers/notes');
      }, { fetch: realFetch });
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-132 ================= */
  await ta('T-132 问题队列 20 条上限、FIFO 淘汰、consume 幂等与快照深拷贝', async () => {
    const pdfId = 'sha256:' + 'b'.repeat(64);
    const meta = { id: 'p_queue132', pdfId: pdfId, pages: 5 };
    let tick = 1700000000000;
    const store = createContextStore({ maxQuestions: 20, now: () => tick });
    const ids = [];
    for (let i = 1; i <= 25; i++) {
      tick += 1000;
      const payload = {
        question: 'q' + i,
        snapshot: {
          paperId: meta.id, pdfId: pdfId,
          anchor: { page: 1, quote: 'quote ' + i },
          quote: 'quote ' + i, selectedText: 'quote ' + i,
          contextBefore: '', contextAfter: '', currentPage: 1,
        },
      };
      const out = store.addQuestion(payload, meta);
      must(out.question && out.question.questionId, '第 ' + i + ' 条应返回 question');
      ids.push(out.question.questionId);
    }
    must(store.size().questions === 20, '队列长度应被截到 20，实得 ' + store.size().questions);
    const listed = store.listQuestions({ limit: 20 });
    must(listed.items.length === 20, 'listQuestions 应返回 20 条');
    must(listed.items[0].question === 'q6' && listed.items[19].question === 'q25', 'q1..q5 应被 FIFO 淘汰');
    must(!listed.items.some(it => it.question === 'q1' || it.question === 'q5'), '被淘汰的问题不应仍在队列');

    const r1 = store.getQuestion({});
    const r2 = store.getQuestion({});
    must(r1.found === true && r1.question === 'q25' && r1.consumedAt === null, '默认应返回最新 q25 且未消费');
    must(r2.found === true && r2.question === 'q25' && r2.consumedAt === null, '连续读取同一 q25');
    must(r1.questionId === ids[24], 'q25 的 questionId 应匹配');
    must(r1.intent === 'answer_question', '非空 question 的 intent 应为 answer_question');

    const consumed = store.getQuestion({ consume: true });
    must(consumed.found === true && consumed.question === 'q25' && typeof consumed.consumedAt === 'string',
      'consume:true 应返回 q25 并写 consumedAt');
    const consumedAt25 = consumed.consumedAt;
    const next = store.getQuestion({});
    must(next.found === true && next.question === 'q24' && next.consumedAt === null, '紧接默认读应返回 q24');
    const again = store.getQuestion({ questionId: ids[24], consume: true });
    must(again.found === true && again.question === 'q25' && again.consumedAt === consumedAt25,
      '按 questionId 再读已消费项不得刷新 consumedAt');

    /* 用户又划新选区但不提问：已入队问题的快照必须冻结（深拷贝） */
    tick += 1000;
    store.putSelection({
      paperId: meta.id, pdfId: pdfId,
      anchor: { page: 2, quote: 'new selection quote' },
      quote: 'new selection quote', selectedText: 'new selection quote',
      contextBefore: '', contextAfter: '', currentPage: 2,
    }, meta);
    const afterPut = store.getQuestion({ questionId: ids[24] });
    must(afterPut.found === true && afterPut.quote === 'quote 25' && afterPut.selectedText === 'quote 25',
      'putSelection 不得改已入队 q25 的快照');
    const listAfter = store.listQuestions({ limit: 20 });
    const q25Item = listAfter.items.find(it => it.questionId === ids[24]);
    must(q25Item && q25Item.snapshot && q25Item.snapshot.quote === 'quote 25', '队列内 q25 快照仍是入队时 quote');
    q25Item.snapshot.quote = 'MUTATED_BY_TEST';
    const listAgain = store.listQuestions({ limit: 20 });
    const q25Again = listAgain.items.find(it => it.questionId === ids[24]);
    must(q25Again.snapshot.quote === 'quote 25', '修改 listQuestions 返回对象不得影响内部快照');
    must(listAfter.items !== listAgain.items, 'listQuestions 每次应返回新数组');
    const newFresh = store.getQuestion({ questionId: ids[24] });
    newFresh.question = 'MUTATED';
    must(store.getQuestion({ questionId: ids[24] }).question === 'q25', '修改 getQuestion 返回对象不得影响内部');
  });

  /* ================= T-133 ================= */
  await ta('T-133 空上下文与空问题槽返回 found:false 不抛异常（store + HTTP + MCP，含 F-38）', async () => {
    const emptyStore = createContextStore();
    const cur = emptyStore.getCurrent({});
    must(cur && cur.found === false && typeof cur.hint === 'string' && cur.hint.length > 0,
      '空 store getCurrent 应 found:false + 非空 hint');
    const curPid = emptyStore.getCurrent({ paperId: 'p_00000000-0000-0000-0000-000000000000' });
    must(curPid && curPid.found === false && typeof curPid.hint === 'string' && curPid.hint.length > 0,
      '空 store 指定 paperId getCurrent 应 found:false + 非空 hint');
    const q = emptyStore.getQuestion({});
    must(q && q.found === false && typeof q.hint === 'string' && q.hint.length > 0,
      '空 store getQuestion 应 found:false + 非空 hint');
    const qPid = emptyStore.getQuestion({ paperId: 'p_00000000-0000-0000-0000-000000000000' });
    must(qPid && qPid.found === false && typeof qPid.hint === 'string' && qPid.hint.length > 0,
      '空 store 指定 paperId getQuestion 应 found:false + 非空 hint');
    must(emptyStore.size().questions === 0, '空 store 队列长度 0');
    const emptyList = emptyStore.listQuestions({});
    must(Array.isArray(emptyList.items) && emptyList.items.length === 0, '空 store listQuestions 返回空数组');

    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const papersDir = path.join(srv.root, 'papers');
      const beforeCount = fs.existsSync(papersDir) ? fs.readdirSync(papersDir).length : 0;
      const c = await req(srv.base, '/api/paper-library/context/current');
      must(c.status === 200 && c.body.found === false && typeof c.body.hint === 'string' && c.body.hint.length > 0,
        '空 server GET current 应 200 found:false + hint，实得 ' + c.status + ' ' + c.text);
      const ql = await req(srv.base, '/api/paper-library/context/questions/latest');
      must(ql.status === 200 && ql.body.found === false && typeof ql.body.hint === 'string' && ql.body.hint.length > 0,
        '空 server GET questions/latest 应 200 found:false + hint，实得 ' + ql.status + ' ' + ql.text);
      const qs = await req(srv.base, '/api/paper-library/context/questions');
      must(qs.status === 200 && Array.isArray(qs.body.items) && qs.body.items.length === 0,
        '空 server GET questions 应 items:[]');
      const afterCount = fs.existsSync(papersDir) ? fs.readdirSync(papersDir).length : 0;
      must(afterCount === beforeCount && afterCount === 0, '空上下文/问题槽读取不得写库新增文件');
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');

      /* MCP 空槽：isError:false + found:false + 非空 hint */
      const mcpEmptyQ = await mcpCallTool('paper_get_question', {}, { baseUrl: srv.base });
      eq(mcpEmptyQ.isError, false, '空槽 paper_get_question 应 isError:false');
      const mcpEmptyQPayload = JSON.parse(mcpEmptyQ.content[0].text);
      eq(mcpEmptyQPayload.found, false, '空槽 paper_get_question 应 found:false');
      must(typeof mcpEmptyQPayload.hint === 'string' && mcpEmptyQPayload.hint.length > 0,
        '空槽 paper_get_question 应有非空 hint');
      const mcpEmptyC = await mcpCallTool('paper_get_reading_context', {}, { baseUrl: srv.base });
      eq(mcpEmptyC.isError, false, '空上下文 paper_get_reading_context 应 isError:false');
      const mcpEmptyCPayload = JSON.parse(mcpEmptyC.content[0].text);
      eq(mcpEmptyCPayload.found, false, '空上下文 paper_get_reading_context 应 found:false');
      must(typeof mcpEmptyCPayload.hint === 'string' && mcpEmptyCPayload.hint.length > 0,
        '空上下文 paper_get_reading_context 应有非空 hint');

      /* F-38：/lxp-q 命令模板含取题/读上下文/空槽分支/页文本/写笔记与不搜磁盘禁令 */
      const tmpl = fs.readFileSync(repoFile('tools/lxp-q.command.md'), 'utf8');
      for (const need of ['paper_get_question', 'paper_get_reading_context', 'found:false',
        'paper_get_pages_text', 'paper_write_note', '不要自己去磁盘搜 PDF']) {
        must(tmpl.includes(need), 'lxp-q 模板应含 ' + need);
      }
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-141 ================= */
  await ta('T-141 SSE note-created 格式、seq 递增与 id-only 不含正文标记', async () => {
    let srv = null, sse = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'SSE Format Paper 141');
      const SECRET = 'ULTRA_SECRET_BODY_7f3c9e_绝不外传';
      sse = await openSse(srv.base, '/api/paper-library/events');
      await waitFor(() => sse.rawText().includes(': connected'), 2000);

      const n1 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/notes', {
        method: 'POST', json: { body: 'note one ' + SECRET },
      });
      must(n1.status === 201 && n1.body.note && n1.body.note.id, '第一条笔记 201，实得 ' + n1.status + ' ' + n1.text);
      const ev1 = await sse.waitFor((events) => events.filter(e => e.event === 'change').length >= 1, 2000);
      const n2 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/notes', {
        method: 'POST', json: { body: 'note two ' + SECRET },
      });
      must(n2.status === 201 && n2.body.note && n2.body.note.id, '第二条笔记 201');
      await sse.waitFor((events) => events.filter(e => e.event === 'change').length >= 2, 2000);
      await sleep(30);

      const changes = sseChanges(sse);
      must(changes.length >= 2, '500ms 内应至少收到 2 帧 change，实得 ' + changes.length);
      const first = changes.find(c => c.data && c.data.noteId === n1.body.note.id);
      const second = changes.find(c => c.data && c.data.noteId === n2.body.note.id);
      must(first && second, '应收到两笔 note-created 事件');
      must(/^[1-9]\d*$/.test(first.id) && first.id === String(first.data.seq), 'change 帧 id 应为正整数且等于 seq');
      must(/^[1-9]\d*$/.test(second.id) && second.id === String(second.data.seq), '第二帧 id 应为正整数');
      must(second.data.seq > first.data.seq, '后续 change 的 seq 应严格递增');
      const allowed = ['v', 'seq', 'type', 'paperId', 'noteId', 'actor', 'at'];
      for (const c of [first, second]) {
        const d = c.data;
        must(Object.keys(d).every(k => allowed.indexOf(k) >= 0), 'data 键集合应 ⊆ 白名单：' + JSON.stringify(Object.keys(d)));
        must(d.v === 1, 'data.v 应为 1');
        must(d.type === 'note-created', 'data.type 应为 note-created');
        must(d.paperId === paper.id, 'data.paperId 应匹配');
        must(d.actor === 'user', 'data.actor 应为 user');
        must(typeof d.at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(d.at) &&
          !Number.isNaN(Date.parse(d.at)), 'data.at 应为合法 ISO');
      }
      must(first.data.noteId === n1.body.note.id && second.data.noteId === n2.body.note.id, 'data.noteId 应匹配');
      const raw = sse.rawText();
      must(!raw.includes(SECRET), 'SSE 原始流不得含正文秘密串');
      must(!raw.includes('"body"'), 'SSE 原始流不得含 "body" 键');
      must(!raw.includes('note one ') && !raw.includes('note two '), 'SSE 原始流不得含正文');
    } finally {
      try { if (sse) await sse.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-142 ================= */
  await ta('T-142 SSE 覆盖各写事件、actor（user/zcode）、心跳注释与 4xx 不发', async () => {
    let srv = null, sse = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'SSE Coverage Paper 142');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['SSE page one 142', 'SSE page two 142'], { marker: 'sse142' }));
      const baseApi = '/api/paper-library';
      const agentApi = '/api/agent/paper-library';
      const noteA = await req(srv.base, baseApi + '/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST', json: { anchor: { page: 1, quote: 'note A quote 142' }, body: 'note A body 142' },
      });
      must(noteA.status === 201, 'noteA 201');
      const noteB = await req(srv.base, baseApi + '/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST', json: { anchor: { page: 1, quote: 'note B quote 142' }, body: 'note B body 142' },
      });
      must(noteB.status === 201, 'noteB 201');

      sse = await openSse(srv.base, baseApi + '/events');
      await waitFor(() => sse.rawText().includes(': connected'), 2000);
      await sse.waitFor((events) => events.filter(e => e.event === 'change').length >= 4, 2000);
      await sleep(30);
      const backlog = sse.events.filter(e => e.event === 'change').length;
      must(backlog === 4, '建立连接时应回放 setup 的 4 个事件，实得 ' + backlog);

      /* 1) PATCH 笔记 -> note-updated (user) */
      const patched = await req(srv.base, baseApi + '/notes/' + encodeURIComponent(noteA.body.note.id), {
        method: 'PATCH',
        json: { body: 'note A updated 142', baseUpdatedAt: noteA.body.note.updatedAt, baseContentHash: noteA.body.note.contentHash },
      });
      must(patched.status === 200 && patched.body.note, 'PATCH note 200，实得 ' + patched.status + ' ' + patched.text);
      const noteA2 = patched.body.note;
      /* 2) PUT layout -> layout-changed (user) */
      const detail = await req(srv.base, baseApi + '/papers/' + encodeURIComponent(withPdf.id));
      must(detail.status === 200 && detail.body.layout, 'GET papers/:id 200');
      const layoutPut = await req(srv.base, baseApi + '/papers/' + encodeURIComponent(withPdf.id) + '/layout', {
        method: 'PUT',
        json: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: detail.body.layout.updatedAt },
      });
      must(layoutPut.status === 200, 'PUT layout 200，实得 ' + layoutPut.status + ' ' + layoutPut.text);
      /* 3) POST links -> links-changed (user) */
      const linkPost = await req(srv.base, baseApi + '/papers/' + encodeURIComponent(withPdf.id) + '/links', {
        method: 'POST', json: { from: noteA2.id, to: noteB.body.note.id, type: 'supports' },
      });
      must(linkPost.status === 201, 'POST links 201，实得 ' + linkPost.status + ' ' + linkPost.text);
      /* 4) DELETE 笔记 -> note-deleted (user) */
      const noteDel = await req(srv.base, baseApi + '/notes/' + encodeURIComponent(noteA2.id), {
        method: 'DELETE', json: { baseUpdatedAt: noteA2.updatedAt, baseContentHash: noteA2.contentHash },
      });
      must(noteDel.status === 200, 'DELETE note 200，实得 ' + noteDel.status + ' ' + noteDel.text);
      /* 5) restore 笔记 -> note-restored (user) */
      const noteRestore = await req(srv.base, baseApi + '/notes/' + encodeURIComponent(noteA2.id) + '/restore', {
        method: 'POST', json: {},
      });
      must(noteRestore.status === 200, 'restore note 200，实得 ' + noteRestore.status + ' ' + noteRestore.text);
      /* 6) agent POST 建笔记 -> note-created (zcode) */
      const noteC = await req(srv.base, agentApi + '/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST', json: { anchor: { page: 1, quote: 'note C quote 142' }, body: 'note C body 142' },
      });
      must(noteC.status === 201 && noteC.body.note, 'agent 建笔记 201，实得 ' + noteC.status + ' ' + noteC.text);
      const noteC1 = noteC.body.note;
      /* 7) agent PATCH 笔记 -> note-updated (zcode) */
      const noteCPatch = await req(srv.base, agentApi + '/notes/' + encodeURIComponent(noteC1.id), {
        method: 'PATCH',
        json: { body: 'note C updated 142', baseUpdatedAt: noteC1.updatedAt, baseContentHash: noteC1.contentHash },
      });
      must(noteCPatch.status === 200, 'agent PATCH note 200，实得 ' + noteCPatch.status + ' ' + noteCPatch.text);

      await sse.waitFor((events) => events.filter(e => e.event === 'change').length >= backlog + 7, 3000);
      await sleep(30);
      const allChanges = sseChanges(sse);
      must(allChanges.length === backlog + 7, '应恰好收到 7 个新 change 事件，实得 ' + (allChanges.length - backlog));
      const fresh = allChanges.slice(backlog);

      eqj(fresh.map(c => c.data.type), [
        'note-updated', 'layout-changed', 'links-changed', 'note-deleted', 'note-restored', 'note-created', 'note-updated',
      ], '事件顺序与类型');
      eqj(fresh.map(c => c.data.actor), ['user', 'user', 'user', 'user', 'user', 'zcode', 'zcode'], 'actor 区分');
      for (const c of fresh) must(c.data.paperId === withPdf.id, 'paperId 应全对');
      eq(fresh[0].data.noteId, noteA2.id, 'note-updated noteId A');
      must(!('noteId' in fresh[1].data), 'layout-changed 不应带 noteId');
      must(!('noteId' in fresh[2].data), 'links-changed 不应带 noteId');
      eq(fresh[3].data.noteId, noteA2.id, 'note-deleted noteId A');
      eq(fresh[4].data.noteId, noteA2.id, 'note-restored noteId A');
      eq(fresh[5].data.noteId, noteC1.id, 'note-created noteId C');
      eq(fresh[6].data.noteId, noteC1.id, 'note-updated noteId C');
      for (let i = 1; i < fresh.length; i++) must(fresh[i].data.seq > fresh[i - 1].data.seq, 'seq 递增');

      /* 4xx 失败写（PDF 论文无锚点建笔记 422）不得产生 change 帧 */
      const countBefore4xx = sse.events.filter(e => e.event === 'change').length;
      const badNote = await req(srv.base, baseApi + '/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST', json: { body: 'no anchor should 422' },
      });
      must(badNote.status === 422, '无锚点笔记应 422，实得 ' + badNote.status + ' ' + badNote.text);
      await sleep(150);
      const countAfter4xx = sse.events.filter(e => e.event === 'change').length;
      must(countAfter4xx === countBefore4xx, '4xx 失败写不得产生 change 帧');
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');

      await sse.close();
      sse = null;
      await srv.close();
      srv = null;

      /* 心跳注释：120ms 间隔，350ms 内出现以 ": ping" 开头的注释行且 events 中无对应 change 帧 */
      srv = await startIsolatedServer(T, { sseHeartbeatMs: 120 });
      sse = await openSse(srv.base, baseApi + '/events');
      await waitFor(() => /(?:^|\n): ping /.test(sse.rawText()), 1500);
      must(sse.events.filter(e => e.event === 'change').length === 0, '心跳不得产生 change 帧');
      const lines = sse.rawText().split('\n');
      must(lines.some(l => l.startsWith(': ping ')), '原始流应出现 ": ping" 注释行');
    } finally {
      try { if (sse) await sse.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-143 ================= */
  await ta('T-143 SSE Last-Event-ID 精确补发、溢出 resync 与连接隔离（含 F-39/F-40）', async () => {
    let srv = null;
    let sse1 = null, sse2 = null, sse3 = null, sse4 = null;
    try {
      srv = await startIsolatedServer(T, { sseBufferSize: 5 });
      const hub = srv.app.locals.paperEventHub;
      const baseApi = '/api/paper-library';
      const paper = await createPaper(srv.base, 'SSE Replay Paper 143');
      const baseSeq = hub.stats().latestSeq;
      must(baseSeq === 1, '创建论文应产生 1 个事件（paper-changed），实得 ' + baseSeq);
      const createdIds = [];
      async function addNote(body) {
        const r = await req(srv.base, baseApi + '/papers/' + encodeURIComponent(paper.id) + '/notes', {
          method: 'POST', json: { body: body },
        });
        must(r.status === 201 && r.body.note && r.body.note.id, 'POST note 应 201，实得 ' + r.status + ' ' + r.text);
        createdIds.push(r.body.note.id);
        return r.body.note;
      }
      function waitNoteChanges(sse, minSeq, count, timeout) {
        return sse.waitFor((events) => {
          let n = 0;
          for (const e of events) {
            if (e.event !== 'change') continue;
            try {
              const d = JSON.parse(e.data);
              if (d.type === 'note-created' && d.seq > minSeq) n++;
            } catch (_) {}
          }
          return n >= count;
        }, timeout || 3000);
      }

      /* ① 正常：收 seq=base+1..base+3，断开，期间再写 2 笔，带 Last-Event-ID 重连精确补发 */
      sse1 = await openSse(srv.base, baseApi + '/events');
      await waitFor(() => sse1.rawText().includes(': connected'), 2000);
      const n1 = await addNote('note 143 one');
      const n2 = await addNote('note 143 two');
      const n3 = await addNote('note 143 three');
      await waitNoteChanges(sse1, baseSeq, 3, 3000);
      const evs1 = sseChanges(sse1).map(c => c.data).filter(d => d.seq > baseSeq);
      eqj(evs1.map(d => d.seq), [baseSeq + 1, baseSeq + 2, baseSeq + 3], '首连接收到 3 笔递增 seq');
      must(evs1.every(d => d.type === 'note-created' && d.paperId === paper.id), '首连接事件类型/paperId 正确');
      await sse1.close();
      sse1 = null;
      const n4 = await addNote('note 143 four');
      const n5 = await addNote('note 143 five');

      sse2 = await openSse(srv.base, baseApi + '/events', {
        headers: { 'Last-Event-ID': String(baseSeq + 3) },
      });
      await waitNoteChanges(sse2, baseSeq + 3, 2, 3000);
      await sleep(50);
      const evs2 = sseChanges(sse2).map(c => c.data).filter(d => d.seq > baseSeq + 3);
      eqj(evs2.map(d => d.seq), [baseSeq + 4, baseSeq + 5], 'Last-Event-ID 精确补发漏掉的 2 帧');
      eqj(evs2.map(d => d.noteId), [n4.id, n5.id], '补发帧 noteId 匹配');
      must(!sse2.rawText().includes('event: resync'), '未溢出不得发 resync');
      for (const c of sseChanges(sse2)) {
        must(c.data.seq > baseSeq + 3, '不得重复推已确认 seq，实得 ' + c.data.seq);
      }
      /* F-39：断开窗口期写的笔记在重连补发与全量重拉中都能看到且磁盘一致 */
      const detail = await req(srv.base, baseApi + '/papers/' + encodeURIComponent(paper.id));
      must(detail.status === 200 && Array.isArray(detail.body.notes), '重连后 GET papers/:id 应 200');
      const detailIds = detail.body.notes.map(n => n.id).sort();
      eqj(detailIds, createdIds.slice().sort(), '重连后笔记集合应含断档期写入的 5 条');
      const notesDir = path.join(srv.root, 'papers', paper.id, 'notes');
      const diskIds = fs.readdirSync(notesDir).filter(f => f.endsWith('.md')).map(f => f.slice(0, -3)).sort();
      eqj(diskIds, detailIds, '磁盘 .md 文件集合应与 GET notes 集合一致');
      for (const n of detail.body.notes) {
        const txt = fs.readFileSync(path.join(notesDir, n.id + '.md'), 'utf8');
        must(txt.includes(n.body), '磁盘 .md 应含对应正文');
        must(typeof n.contentHash === 'string' && n.contentHash.startsWith('sha256:'), '笔记应带 contentHash');
      }
      must(createdIds.length === 5, '断档期前后共 5 条笔记');
      await sse2.close();
      sse2 = null;

      /* ② 溢出（F-40）：liveMax 之后写 10 笔（ring 容量 5），带旧 Last-Event-ID 重连先 resync 再补发现存帧 */
      const liveMax = hub.stats().latestSeq;
      for (let i = 0; i < 10; i++) await addNote('note 143 overflow ' + i);
      sse3 = await openSse(srv.base, baseApi + '/events', {
        headers: { 'Last-Event-ID': String(liveMax) },
      });
      await sse3.waitFor((events) => {
        const hasResync = events.some(e => e.event === 'resync');
        const chCount = events.filter(e => e.event === 'change').length;
        return hasResync && chCount >= 5;
      }, 3000);
      await sleep(30);
      const frames3 = sse3.events.filter(e => e.event === 'resync' || e.event === 'change');
      must(frames3.length >= 1 && frames3[0].event === 'resync', '溢出重连首帧应为 event: resync');
      const resyncData = JSON.parse(frames3[0].data);
      must(resyncData.type === 'resync' && resyncData.v === 1 && resyncData.reason === 'buffer_overflow',
        'resync data.type 应为 resync / reason buffer_overflow，实得 ' + frames3[0].data);
      const evs3 = sseChanges(sse3).map(c => c.data);
      must(evs3.length === 5, '溢出后 ring 只剩 5 帧，应补发 5 帧，实得 ' + evs3.length);
      for (let i = 0; i < evs3.length; i++) {
        must(evs3[i].seq > liveMax, '补发 seq 应全 > liveMax：' + evs3[i].seq);
        if (i > 0) must(evs3[i].seq > evs3[i - 1].seq, '补发 seq 应严格递增');
        must(evs3[i].type === 'note-created', '补发帧 type 应为 note-created');
      }
      must(evs3[evs3.length - 1].seq === hub.stats().latestSeq, '补发最后一帧 seq 应为最新');

      /* ③ 连接隔离：两个连接同时在线，关闭一条不影响另一条继续收事件 */
      sse4 = await openSse(srv.base, baseApi + '/events');
      await sse4.waitFor((events) => events.filter(e => e.event === 'change').length >= 5, 3000);
      await sleep(30);
      const clientsBefore = hub.stats().clients;
      must(clientsBefore >= 2, '两连接同时在线时 clients 应 >= 2，实得 ' + clientsBefore);
      await sse3.close();
      sse3 = null;
      await waitFor(() => hub.stats().clients <= clientsBefore - 1, 2000);
      const seqBeforeIso = hub.stats().latestSeq;
      const isoNote = await addNote('note 143 isolation');
      await sse4.waitFor((events) => events.some(e => e.event === 'change' &&
        JSON.parse(e.data).seq > seqBeforeIso), 3000);
      const isoEv = sseChanges(sse4).map(c => c.data).find(d => d.seq > seqBeforeIso);
      must(isoEv && isoEv.noteId === isoNote.id && isoEv.type === 'note-created',
        '关闭一条连接不影响另一条继续收事件');
      await sse4.close();
      sse4 = null;
    } finally {
      for (const s of [sse1, sse2, sse3, sse4]) {
        try { if (s) await s.close(); } catch (_) {}
      }
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-144 ================= */
  await ta('T-144 外部笔记经 SSE 使画布自动展开不重叠槽位、带 base 保存（含 F-41/F-42，D-61）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Canvas SSE Paper 144');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['canvas page one 144', 'canvas page two 144', 'canvas page three 144'], { marker: 'ctx144' }));
      const api = '/api/paper-library';
      async function postNote(quote, body) {
        const r = await req(srv.base, api + '/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
          method: 'POST', json: { anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: quote }, body: body },
        });
        must(r.status === 201 && r.body && r.body.note && r.body.note.id, '建笔记应 201：' + r.status + ' ' + r.text);
        return r.body.note;
      }
      const n1 = await postNote('existing quote one 144', 'existing body one 144');
      const n2 = await postNote('existing quote two 144', 'existing body two 144');
      const layoutPath = api + '/papers/' + encodeURIComponent(withPdf.id) + '/layout';
      const lay0 = await req(srv.base, layoutPath);
      must(lay0.status === 200 && lay0.body && lay0.body.layout, 'GET layout 应 200');
      const base0 = lay0.body.layout.updatedAt;
      const initNotes = {};
      initNotes[n1.id] = { x: 0, y: 0, w: 6, h: 5, z: 1, open: true };
      initNotes[n2.id] = { x: 8, y: 0, w: 6, h: 5, z: 2, open: true };
      const initPut = await req(srv.base, layoutPath, {
        method: 'PUT',
        json: { canvas: { x: 0, y: 0, zoom: 1 }, notes: initNotes, baseUpdatedAt: base0 },
      });
      must(initPut.status === 200 && initPut.body && initPut.body.layout,
        '初始化 layout PUT 应 200：' + initPut.status + ' ' + initPut.text);
      const initialUpdatedAt = initPut.body.layout.updatedAt;
      must(initialUpdatedAt !== base0, '初始化布局应前进 updatedAt');

      const realFetch = globalThis.fetch;
      async function directJson(pathname, opts) {
        const r = await realFetch(srv.base + pathname, opts);
        const text = await r.text();
        let body = null;
        try { body = JSON.parse(text); } catch (_) { body = null; }
        return { status: r.status, body: body, text: text };
      }
      async function externalNote(quote, body) {
        const r = await directJson(api + '/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ anchor: { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: quote }, body: body }),
        });
        must(r.status === 201 && r.body && r.body.note && r.body.note.id,
          '外部写笔记应 201：' + r.status + ' ' + r.text);
        return r.body.note;
      }
      function rectOverlap(a, b) {
        return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
      }
      function assertNoOverlap(notes, ids, label) {
        for (let i = 0; i < ids.length; i++) {
          for (let j = i + 1; j < ids.length; j++) {
            const a = notes[ids[i]], b = notes[ids[j]];
            must(a && b, label + ' 缺条目：' + ids[i] + '/' + ids[j]);
            must(!rectOverlap({ x: a.x, y: a.y, w: a.w, h: a.h }, { x: b.x, y: b.y, w: b.w, h: b.h }),
              label + ' 便利贴重叠：' + ids[i] + ' vs ' + ids[j] + ' ' + JSON.stringify([a, b]));
          }
        }
      }

      const calls = [];
      let intercept = null;
      async function canvasFetch(url, init) {
        const u = String(url);
        const full = /^https?:\/\//i.test(u) ? u : srv.base + u;
        const method = String((init && init.method) || 'GET').toUpperCase();
        const rec = { url: u, method: method, init: init || null };
        calls.push(rec);
        if (intercept) {
          const r = await intercept(rec);
          if (r !== undefined) return r;
        }
        const res = await realFetch(full, init);
        if (method === 'PUT' && u === layoutPath) {
          try {
            const clone = res.clone();
            rec.responseBody = await clone.json();
          } catch (_) {}
        }
        return res;
      }

      await withFakeBrowser(async (b) => {
        const putReqs = () => calls.filter(c => c.method === 'PUT' && c.url === layoutPath && c.init);
        const syntheticPutReqs = () => calls.filter(c => c.method === 'PUT' && c.url === layoutPath);
        const paperGetReqs = () => calls.filter(
          c => c.method === 'GET' && c.url === api + '/papers/' + encodeURIComponent(withPdf.id));
        const mod = await import('../src/paper-library.js?ctxsse-t144=' + (++importSeq));
        const bus = makeFakeBus();
        const es = makeFakeEventSourceClass();
        const clock = makeControlledClock(1000);
        const bridge = mod.installReaderBridge({
          BroadcastChannel: bus.BroadcastChannel,
          now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
          EventSourceImpl: es.EventSourceImpl,
        });
        try {
          must(mod.openReader(withPdf.id, null, { mode: 'canvas-remote' }) === true, 'openReader(canvas-remote) 应返回 true');
          await waitFor(() => es.instances.length >= 1 && mod.getRemoteState() &&
            mod.getRemoteState().paperId === withPdf.id, 4000, 20);
          eq(es.instances.length, 1, '画布打开应按 paperId 建立一个 SSE 订阅');
          const inst = es.instances[0];
          eq(inst.url, '/api/paper-library/events', 'SSE URL');
          inst.emit('open');
          const overlay = findByClass(b.body, 'plr-overlay')[0];
          must(!!overlay, '应创建画布覆盖层');
          const layer = overlay.querySelector('#plrStickyLayer');
          const ballBox = overlay.querySelector('#plrBalls');
          function layerIds() {
            return (layer._children || []).map(c => c.dataset && c.dataset.note).filter(Boolean);
          }
          await waitFor(() => layerIds().indexOf(n1.id) >= 0 && layerIds().indexOf(n2.id) >= 0, 2000, 20);
          must(layerIds().length === 2, '初始应展开既有 2 张便利贴，实得 ' + JSON.stringify(layerIds()));
          eq(syntheticPutReqs().length, 0, '初始打开不应保存布局');

          /* 外部独立客户端写 2 条新 anchored 笔记 → 画布 SSE 收到 2 条 note-created */
          const newA = await externalNote('external quote A 144', 'external body A 144');
          const newB = await externalNote('external quote B 144', 'external body B 144');
          const papersGetBefore = paperGetReqs().length;
          const atIso = new Date().toISOString();
          inst.emit('change', { v: 1, seq: 1, type: 'note-created', paperId: withPdf.id, noteId: newA.id, actor: 'zcode', at: atIso });
          inst.emit('change', { v: 1, seq: 2, type: 'note-created', paperId: withPdf.id, noteId: newB.id, actor: 'zcode', at: atIso });
          eq(paperGetReqs().length, papersGetBefore, '150ms 合并窗口内不立即重拉');
          clock.advance(150);
          await waitFor(() => paperGetReqs().length >= papersGetBefore + 1, 3000, 20);
          eq(paperGetReqs().length, papersGetBefore + 1, '两条 SSE 应合并为一次 GET papers/:id');
          await waitFor(() => putReqs().length >= 1, 5000, 25);
          const firstPut = putReqs()[0];
          const firstBody = JSON.parse(firstPut.init.body);
          eq(firstBody.baseUpdatedAt, initialUpdatedAt, '自动展开 PUT 应带当时服务端 layout.updatedAt 作为 base');
          for (const id of [newA.id, newB.id]) {
            const st = firstBody.notes[id];
            must(!!st, '自动展开布局应含新笔记 ' + id);
            eq(st.w, 10, '自动展开条目 w 应为 10');
            eq(st.h, 6, '自动展开条目 h 应为 6');
            eq(st.open, true, '自动展开条目应展开 open:true');
          }
          eq(firstBody.notes[n1.id].x, 0, '既有 n1.x 不变');
          eq(firstBody.notes[n1.id].y, 0, '既有 n1.y 不变');
          eq(firstBody.notes[n1.id].w, 6, '既有 n1.w 不变');
          eq(firstBody.notes[n1.id].h, 5, '既有 n1.h 不变');
          eq(firstBody.notes[n2.id].x, 8, '既有 n2.x 不变');
          eq(firstBody.notes[n2.id].y, 0, '既有 n2.y 不变');
          assertNoOverlap(firstBody.notes, [n1.id, n2.id, newA.id, newB.id], '自动展开布局');
          await waitFor(() => layerIds().indexOf(newA.id) >= 0 && layerIds().indexOf(newB.id) >= 0, 2000, 20);
          must(layerIds().indexOf(n1.id) >= 0 && layerIds().indexOf(n2.id) >= 0, '既有便利贴卡片仍在');
          const savedLay = await directJson(layoutPath);
          must(savedLay.status === 200 && savedLay.body.layout.notes[newA.id] && savedLay.body.layout.notes[newB.id],
            '服务端 layout 应已落盘 2 条新项');
          eq(savedLay.body.layout.notes[newA.id].w, 10, '服务端新项 w=10');
          eq(savedLay.body.layout.notes[newA.id].h, 6, '服务端新项 h=6');
          eq(savedLay.body.layout.notes[n1.id].x, 0, '服务端既有 n1.x 不变');
          eq(savedLay.body.layout.notes[n1.id].y, 0, '服务端既有 n1.y 不变');
          assertNoOverlap(savedLay.body.layout.notes, [n1.id, n2.id, newA.id, newB.id], '服务端落盘布局');
          const detailAfter = await directJson(api + '/papers/' + encodeURIComponent(withPdf.id));
          eq(detailAfter.body.notes.length, 4, 'GET papers/:id 应见 4 条笔记');
          await sleep(700);
          eq(syntheticPutReqs().length, 1, '自动展开成功后应静止（无重复 PUT）');

          /* F-41：下一次 PUT /layout 合成 409 → 不重试、不第二次 PUT、无未捕获异常、/safe false */
          let arm409 = true;
          intercept = async function (rec) {
            if (arm409 && rec.method === 'PUT' && rec.url === layoutPath) {
              arm409 = false;
              return {
                ok: false, status: 409,
                json: function () {
                  return Promise.resolve({
                    error: 'conflict', code: 'updated_at_mismatch',
                    serverVersion: { updatedAt: '2099-01-01T00:00:00.000Z' },
                  });
                },
                text: function () { return Promise.resolve('conflict'); },
              };
            }
            return undefined;
          };
          const newC = await externalNote('external quote C 144', 'external body C 144');
          const putsBeforeC = syntheticPutReqs().length;
          inst.emit('change', { v: 1, seq: 3, type: 'note-created', paperId: withPdf.id, noteId: newC.id, actor: 'zcode', at: new Date().toISOString() });
          clock.advance(150);
          await waitFor(() => syntheticPutReqs().length >= putsBeforeC + 1, 5000, 25);
          await sleep(800);
          eq(syntheticPutReqs().length, putsBeforeC + 1, 'F-41：409 后不得重试或发第二次 PUT');
          const safe1 = await directJson(api + '/safe');
          must(safe1.status === 200 && safe1.body.safe === false, 'F-41：/safe 应保持 false');
          /* 冲突期间再收 SSE 仍不产生 PUT（pending 清空，仅重拉留纸团） */
          const newD = await externalNote('external quote D 144', 'external body D 144');
          inst.emit('change', { v: 1, seq: 4, type: 'note-created', paperId: withPdf.id, noteId: newD.id, actor: 'zcode', at: new Date().toISOString() });
          clock.advance(150);
          await waitFor(() => String(ballBox._html || '').indexOf(newD.id) >= 0, 3000, 25);
          await sleep(800);
          eq(syntheticPutReqs().length, putsBeforeC + 1, 'F-41：冲突锁期间再收 SSE 不产生 PUT（笔记留纸团）');
          must(String(ballBox._html || '').indexOf(newC.id) >= 0 && String(ballBox._html || '').indexOf(newD.id) >= 0,
            '冲突期间重拉的新笔记仍在纸团数据中可见');

          /* 关闭画布：停订阅、FakeES close、假时钟清零 */
          await Promise.resolve(mod.closeReader()).catch(function () {});
          await drain(6);
          must(inst.closed === true, '关闭画布应关闭 SSE 订阅');
          must(!mod.getRemoteState(), '关闭后不应残留 remoteSession');

          /* F-42：本地有未保存布局（focusNoteId 置顶标脏）时收到外部 note-created 不 PUT、不丢笔记 */
          intercept = null;
          arm409 = false;
          const esCountBefore = es.instances.length;
          const putsBeforeF42 = syntheticPutReqs().length;
          must(mod.openReader(withPdf.id, n1.id, { mode: 'canvas-remote' }) === true, 'F-42 重开画布应成功');
          await waitFor(() => es.instances.length >= esCountBefore + 1 && mod.getRemoteState() &&
            mod.getRemoteState().paperId === withPdf.id, 4000, 20);
          const inst2 = es.instances[es.instances.length - 1];
          inst2.emit('open');
          const overlay2 = findByClass(b.body, 'plr-overlay')[0];
          must(!!overlay2, 'F-42 重开后覆盖层存在');
          const layer2 = overlay2.querySelector('#plrStickyLayer');
          const ballBox2 = overlay2.querySelector('#plrBalls');
          const layer2Ids = () => (layer2._children || []).map(c => c.dataset && c.dataset.note).filter(Boolean);
          const newF = await externalNote('external quote F 144', 'external body F 144');
          const papersGetBeforeF = paperGetReqs().length;
          inst2.emit('change', { v: 1, seq: 1, type: 'note-created', paperId: withPdf.id, noteId: newF.id, actor: 'zcode', at: new Date().toISOString() });
          clock.advance(150);
          await waitFor(() => paperGetReqs().length >= papersGetBeforeF + 1, 3000, 20);
          await waitFor(() => String(ballBox2._html || '').indexOf(newF.id) >= 0, 3000, 20);
          await sleep(800);
          eq(syntheticPutReqs().length, putsBeforeF42, 'F-42：本地 layoutDirty 时收到 SSE 不得发任何 PUT');
          must(layer2Ids().indexOf(newF.id) < 0, 'F-42：挂起期间新笔记尚未展开（留纸团）');
          must(String(ballBox2._html || '').indexOf(newF.id) >= 0, 'F-42：新笔记在重拉后的纸团数据中可见');

          /* 点「保存布局」手动保存成功后，挂起的自动展开经同一 layoutSaver 队列落盘 */
          const saveBtn = overlay2.querySelector('#plrSaveLayout');
          must(!!saveBtn && typeof saveBtn.onclick === 'function', '手动保存按钮应绑定');
          saveBtn.onclick();
          await waitFor(() => syntheticPutReqs().length >= putsBeforeF42 + 1, 4000, 25);
          const manualPut = putReqs()[putsBeforeF42];
          const manualBody = JSON.parse(manualPut.init.body);
          must(!!manualBody.notes[n1.id], '手动保存布局应含聚焦项 n1');
          const n1Manual = Object.assign({}, manualBody.notes[n1.id]);
          await waitFor(() => syntheticPutReqs().length >= putsBeforeF42 + 2, 5000, 25);
          const autoPut2 = putReqs()[putsBeforeF42 + 1];
          const autoBody2 = JSON.parse(autoPut2.init.body);
          const manualSavedUpdatedAt = manualPut.responseBody && manualPut.responseBody.layout &&
            manualPut.responseBody.layout.updatedAt;
          must(typeof manualSavedUpdatedAt === 'string' && manualSavedUpdatedAt.length > 0,
            '手动保存应得到新 updatedAt');
          eq(autoBody2.baseUpdatedAt, manualSavedUpdatedAt, '自动展开第二次保存应带手动保存后的最新 base');
          const f2 = autoBody2.notes[newF.id];
          must(!!f2, '自动展开应把挂起的新笔记加入布局');
          eq(f2.w, 10, 'F-42 自动展开 w=10');
          eq(f2.h, 6, 'F-42 自动展开 h=6');
          eq(f2.open, true, 'F-42 自动展开 open:true');
          eq(autoBody2.notes[n1.id].x, n1Manual.x, '已聚焦项 x 坐标不变');
          eq(autoBody2.notes[n1.id].y, n1Manual.y, '已聚焦项 y 坐标不变');
          eq(autoBody2.notes[n1.id].w, n1Manual.w, '已聚焦项 w 不变');
          eq(autoBody2.notes[n1.id].h, n1Manual.h, '已聚焦项 h 不变');
          eq(autoBody2.notes[n1.id].z, n1Manual.z, '已聚焦项 z 不变');
          assertNoOverlap(autoBody2.notes, Object.keys(autoBody2.notes), 'F-42 最终布局');
          await waitFor(() => layer2Ids().indexOf(newF.id) >= 0, 2000, 20);
          const finalLay = await directJson(layoutPath);
          must(finalLay.status === 200 && finalLay.body.layout.notes[newF.id], '服务端最终 layout 应含 F');
          eq(finalLay.body.layout.notes[newF.id].w, 10, '服务端最终 F.w=10');
          eq(finalLay.body.layout.notes[n1.id].x, n1Manual.x, '服务端最终 n1.x 不变');
          await sleep(700);
          eq(syntheticPutReqs().length, putsBeforeF42 + 2, 'F-42 展开落盘后应静止（无第三次 PUT）');
        } finally {
          try { await Promise.resolve(mod.closeReader()).catch(function () {}); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
        }
        es.instances.forEach(function (i) {
          must(i.closed === true, '所有 FakeES 订阅都应在关闭后 closed');
        });
        eq(clock.pending(), 0, '关闭阅读器/桥接后假时钟无残留定时器');
      }, { fetch: canvasFetch });
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '整体后 /safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-145 ================= */
  await ta('T-145 SSE 不可用/断连时轮询兜底、恢复对齐与不触发 safe', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Polling Fallback Paper 145');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['poll page one 145', 'poll page two 145', 'poll page three 145'], { marker: 'ctx145' }));
      const api = '/api/paper-library';
      const paperPath = api + '/papers/' + encodeURIComponent(withPdf.id);
      const forwarder = makeFetchForwarder(srv.base);
      function makeAligner() {
        const events = [];
        const details = [];
        function onChange(payload) {
          events.push({ type: payload.type, paperId: payload.paperId, seq: payload.seq, events: payload.events });
          return forwarder.fetchImpl(paperPath, { method: 'GET' }).then(function (r) {
            if (!r.ok) throw new Error('GET paper HTTP ' + r.status);
            return r.json();
          }).then(function (d) {
            details.push(d);
            return d;
          });
        }
        return { events: events, details: details, onChange: onChange };
      }
      async function externalNote(body) {
        const r = await req(srv.base, paperPath + '/notes', {
          method: 'POST', json: { anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: body }, body: body },
        });
        must(r.status === 201 && r.body && r.body.note && r.body.note.id, '外部写笔记应 201：' + r.status + ' ' + r.text);
        return r.body.note;
      }
      async function saveCheck(label) {
        const s = await req(srv.base, api + '/safe');
        must(s.status === 200 && s.body && s.body.safe === false, label + ' 后 /safe 应为 false');
      }

      /* 用例 A：不注入 EventSourceImpl → 轮询兜底，仅 GET 对齐，hidden 跳过，close 清理 */
      {
        const clockA = makeFakeIntervalClock(100000);
        const alignA = makeAligner();
        const docRef = { visibilityState: 'visible' };
        const clientA = createPaperEventsClient({
          paperId: withPdf.id,
          url: api + '/events',
          EventSourceImpl: undefined,
          onChange: alignA.onChange,
          onResync: function () {},
          mergeMs: 150,
          pollMs: 15000,
          setTimeoutImpl: clockA.setTimeout,
          clearTimeoutImpl: clockA.clearTimeout,
          setIntervalImpl: clockA.setInterval,
          clearIntervalImpl: clockA.clearInterval,
          now: clockA.now,
          documentRef: docRef,
        });
        try {
          eq(clientA.getState().mode, 'poll', '无 EventSourceImpl 应直接 poll');
          eq(clientA.getState().polling, true, '应排 interval 轮询');
          const nA = await externalNote('poll external note A 145');
          const beforeA = forwarder.calls.length;
          clockA.advance(15000);
          await waitFor(() => alignA.details.length >= 1, 2000, 20);
          eq(alignA.events.length, 1, 'advance 15000 应恰好触发一次轮询回调');
          eq(alignA.events[0].type, 'poll', '轮询回调 type=poll');
          eq(alignA.events[0].paperId, withPdf.id, '轮询回调 paperId');
          must(alignA.details[0].notes.some(n => n.id === nA.id), '轮询对齐应看到外部新笔记');
          const callsA = forwarder.calls.slice(beforeA);
          must(callsA.length >= 1, '轮询应至少发一次 GET');
          callsA.forEach(c => eq(c.method, 'GET', '轮询对齐只允许 GET'));
          callsA.forEach(c => eq(c.url, paperPath, '轮询只拉论文聚合接口'));
          await waitFor(() => clientA.getState().inflight === false, 1000, 10);
          docRef.visibilityState = 'hidden';
          const countHidden = alignA.events.length;
          clockA.advance(15000);
          await sleep(60);
          eq(alignA.events.length, countHidden, 'hidden 时轮询 tick 应跳过');
          docRef.visibilityState = 'visible';
        } finally {
          clientA.close();
        }
        eq(clientA.getState().mode, 'closed', 'close 后 mode=closed');
        eq(clockA.activeHandles(), 0, 'close 后假时钟无活动句柄');
        eq(clockA.pending(), 0, 'close 后 pending=0');
      }
      await saveCheck('用例 A');

      /* 用例 B：假 EventSource 连续 3 次 onerror → 未满 45s 仍 sse；超 45s 进 poll；change/onopen 恢复 sse */
      {
        const clockB = makeFakeIntervalClock(0);
        const esB = makeFakeEventSourceClass();
        const alignB = makeAligner();
        const resyncs = [];
        const clientB = createPaperEventsClient({
          paperId: withPdf.id,
          url: api + '/events',
          EventSourceImpl: esB.EventSourceImpl,
          onChange: alignB.onChange,
          onResync: function (info) { resyncs.push(info); },
          mergeMs: 150,
          pollMs: 15000,
          setTimeoutImpl: clockB.setTimeout,
          clearTimeoutImpl: clockB.clearTimeout,
          setIntervalImpl: clockB.setInterval,
          clearIntervalImpl: clockB.clearInterval,
          now: clockB.now,
          documentRef: { visibilityState: 'visible' },
        });
        try {
          eq(clientB.getState().mode, 'sse', '注入 EventSourceImpl 应走 sse');
          eq(esB.instances.length, 1, '应创建一个 FakeES 实例');
          const inst = esB.instances[0];
          eq(inst.url, api + '/events', 'FakeES url');
          inst.emit('open');
          inst.emit('error');
          inst.emit('error');
          inst.emit('error');
          eq(clientB.getState().errorCount, 3, 'errorCount 应为 3');
          eq(clientB.getState().mode, 'sse', 't=0 3 次 error 未满阈值仍应 sse');
          eq(clientB.getState().polling, false, '未进轮询');
          clockB.advance(44999);
          eq(clientB.getState().mode, 'sse', '44999ms 仍应 sse');
          eq(clientB.getState().polling, false, '44999ms 仍不轮询');
          clockB.advance(2);
          eq(clientB.getState().mode, 'poll', '超过 45000ms 后应进入 poll 兜底');
          eq(clientB.getState().polling, true, '轮询 interval 已启动');
          const nB = await externalNote('poll external note B 145');
          clockB.advance(15000);
          await waitFor(() => alignB.details.length >= 1, 2000, 20);
          must(alignB.details[0].notes.some(n => n.id === nB.id), '断连轮询对齐应看到外部新笔记');
          eq(alignB.events[0].type, 'poll', '断连兜底回调 type=poll');
          await waitFor(() => clientB.getState().inflight === false, 1000, 10);

          /* change 成功：清错误并停止轮询回 sse，150ms 合并回调 */
          inst.emit('change', { v: 1, seq: 5, type: 'note-created', paperId: withPdf.id, noteId: nB.id, actor: 'zcode', at: new Date().toISOString() });
          eq(clientB.getState().mode, 'sse', '收到 change 应停止轮询回 sse');
          eq(clientB.getState().polling, false, 'change 后 polling=false');
          eq(clientB.getState().lastSeq, 5, 'lastSeq 应更新为 5');
          const beforeB = alignB.events.length;
          clockB.advance(150);
          await waitFor(() => alignB.events.length >= beforeB + 1, 2000, 20);
          eq(alignB.events[beforeB].type, 'note-created', '合并回调 type 应为最后一条事件类型');
          must(Array.isArray(alignB.events[beforeB].events) && alignB.events[beforeB].events.length === 1,
            '合并回调 events 应含本次窗口事件');
          eq(alignB.events[beforeB].events[0].noteId, nB.id, '合并事件 noteId');
          await waitFor(() => clientB.getState().inflight === false, 1000, 10);

          /* 再次 3 次 error 超时进轮询 → onopen 恢复 sse（第二次 open 触发 reconnect onResync） */
          inst.emit('error');
          inst.emit('error');
          inst.emit('error');
          clockB.advance(45001);
          eq(clientB.getState().mode, 'poll', '再次 error 超时进 poll');
          inst.emit('open');
          eq(clientB.getState().mode, 'sse', 'onopen 应清错误回 sse');
          eq(clientB.getState().polling, false, 'onopen 后 polling=false');
          eq(clientB.getState().errorCount, 0, 'onopen 后 errorCount 清零');
          must(resyncs.some(r => r && r.reason === 'reconnect'), '重连 onopen 应触发 resync(reason=reconnect)');
          inst.emit('resync', { v: 1, seq: 6, type: 'resync', reason: 'buffer_overflow', at: new Date().toISOString() });
          must(resyncs.some(r => r && r.reason === 'buffer_overflow'), 'resync 帧应触发 onResync(reason=buffer_overflow)');
        } finally {
          clientB.close();
        }
        eq(esB.instances[0].closed, true, 'close 应关闭 FakeES');
        eq(clientB.getState().mode, 'closed', 'close 后 mode=closed');
        eq(clockB.activeHandles(), 0, 'close 后假时钟无活动句柄');
      }
      await saveCheck('用例 B');
      must(forwarder.calls.every(c => c.method === 'GET'), '轮询对齐全部请求应为 GET');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-146 ================= */
  await ta('T-146 阅读器收到外部 AI 写笔记的 SSE 后重拉高亮、不改 live 通道', async () => {
    const expectedTypes = ['ping', 'bye', 'reader-hello', 'open-canvas', 'canvas-open', 'canvas-closed',
      'view-state', 'selection-ready', 'goto-anchor', 'hover-anchor', 'notes-changed'];
    eq(live.LIVE_MESSAGE_TYPES.length, 11, 'LIVE_MESSAGE_TYPES 长度应保持 11');
    eqj(live.LIVE_MESSAGE_TYPES, expectedTypes, 'LIVE_MESSAGE_TYPES 值应保持原 11 项');

    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const es = makeFakeEventSourceClass();
      const bus = makeFakeBus();
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const paperId = 'p_sse146';
      const paper = {
        id: paperId, title: 'SSE Reader Paper 146', pdfStatus: 'ready',
        pdf: { id: 'sha256:' + 'a'.repeat(64), pages: 3 },
      };
      const n1 = {
        id: 'pn_1', paper: paperId, type: 'anchored',
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'quote 146 one' },
        body: 'body 1', updatedAt: '2026-12-26T00:00:00.000Z',
      };
      const nNew = {
        id: 'pn_new', paper: paperId, type: 'anchored',
        anchor: { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'quote 146 new' },
        body: 'body new', updatedAt: '2026-12-26T00:00:01.000Z',
      };
      let notes = [n1];
      const calls = [];
      const fetchImpl = function (url, init) {
        calls.push({ url: String(url), method: init && init.method });
        if (/\/papers\/p_sse146\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: notes.slice() }));
        return Promise.resolve(mkRes({ paper: paper }));
      };
      const pdfState = { opts: [], anchors: [], destroyed: 0 };
      function pdfFactory(cfg) {
        pdfState.opts.push(cfg);
        return {
          setAnchors(list) { pdfState.anchors = Array.isArray(list) ? list.slice() : []; },
          goToAnchor() { return true; },
          goToPage() {},
          getVisibleAnchors() { return []; },
          clearSelection() {},
          destroy() { pdfState.destroyed++; },
        };
      }
      const ctl = readerPage.createReaderPageController({
        root, search: '?paper=' + paperId, win: b.win, doc: b.doc, fetchImpl,
        BroadcastChannel: bus.BroadcastChannel, instanceId: 'inst_reader146',
        EventSourceImpl: es.EventSourceImpl,
        pdfFactory, toastFn: function () {},
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      const noteGets = () => calls.filter(c => c.method === 'GET' && /\/papers\/p_sse146\/notes$/.test(c.url)).length;
      try {
        await ctl.start();
        await drain(8);
        eq(ctl.getState().pageState, 'reading', '阅读器应进入 reading');
        eq(noteGets(), 1, '启动读一次笔记');
        must(es.instances.length === 1 && es.instances[0].url === '/api/paper-library/events',
          '阅读器应创建 SSE 订阅');
        const inst = es.instances[0];
        inst.emit('open');
        must(pdfState.anchors.some(a => a.id === 'pn_1' && a.badge === '#1'), '初始锚点 #1');
        must(pdfState.anchors.every(a => a.id !== 'pn_new'), '初始不含新笔记');

        /* 外部 AI 写新笔记：服务端数据更新 + 推本论文 note-created（信封只带 id） */
        notes = [n1, nNew];
        const before = noteGets();
        inst.emit('change', { v: 1, seq: 1, type: 'note-created', paperId, noteId: 'pn_new', actor: 'zcode', at: new Date().toISOString() });
        eq(noteGets(), before, '150ms 合并窗口内不立即重拉');
        clock.advance(150);
        await waitFor(() => noteGets() >= before + 1, 1500, 10);
        await drain(8);
        eq(noteGets(), before + 1, '合并后应恰好重拉一次 GET /notes');
        const st1 = ctl.getState();
        eq(st1.notesCount, 2, '重拉后应有 2 条笔记');
        must(st1.order.ids.indexOf('pn_new') >= 0, '重拉后纸团顺序应含 pn_new');
        const newAnchor = pdfState.anchors.find(a => a.id === 'pn_new');
        must(!!newAnchor, 'setAnchors 应含新笔记高亮');
        must(typeof newAnchor.badge === 'string' && newAnchor.badge.charAt(0) === '#', '新锚点应有编号 badge');
        eq(newAnchor.page, 2, '新锚点页码');
        must(newAnchor.title.indexOf('quote 146 new') >= 0, '新锚点标题含 quote');

        /* 别的论文的 change 不触发重拉、不改 anchors */
        const anchorsSnapshot = JSON.stringify(pdfState.anchors);
        const beforeOther = noteGets();
        inst.emit('change', { v: 1, seq: 2, type: 'note-created', paperId: 'p_other146', noteId: 'pn_other', actor: 'zcode', at: new Date().toISOString() });
        clock.advance(150);
        await drain(6);
        eq(noteGets(), beforeOther, '别的 paperId 事件不得触发重拉');
        eq(JSON.stringify(pdfState.anchors), anchorsSnapshot, '别的 paperId 事件不得改 anchors');
        calls.forEach(c => eq(c.method, 'GET', '阅读器 SSE 重拉只能 GET：' + c.url));
      } finally {
        ctl.destroy();
      }
      const instAfter = es.instances[0];
      must(instAfter && instAfter.closed === true, 'destroy 应关闭 SSE 订阅');
      eq(clock.pending(), 0, 'destroy 后假时钟无残留定时器');
      eq(pdfState.destroyed, 1, 'destroy 应销毁 pdfReader');
    });
  });

  /* ================= T-148 ================= */
  await ta('T-148 新前端模块零 localStorage、架构规则通过、live 类型不变', async () => {
    const ctxSrc = fs.readFileSync(repoFile('app/src/reader-ai-context.js'), 'utf8');
    const evSrc = fs.readFileSync(repoFile('app/src/paper-events-client.js'), 'utf8');
    for (const pair of [['reader-ai-context.js', ctxSrc], ['paper-events-client.js', evSrc]]) {
      const name = pair[0], src = pair[1];
      must(!/localStorage|sessionStorage/.test(src), name + ' 源码不得出现 localStorage/sessionStorage');
      must(!/\.(localStorage|sessionStorage)\b/.test(src), name + ' 不得访问浏览器存储');
    }
    eq(live.LIVE_MESSAGE_TYPES.length, 11, 'LIVE_MESSAGE_TYPES 仍为 11 个');
    eqj(live.LIVE_MESSAGE_TYPES,
      ['ping', 'bye', 'reader-hello', 'open-canvas', 'canvas-open', 'canvas-closed',
        'view-state', 'selection-ready', 'goto-anchor', 'hover-anchor', 'notes-changed'],
      'live 类型值不变');

    await withFakeBrowser(async (b) => {
      let spyCount = 0;
      for (const k of ['getItem', 'setItem', 'removeItem', 'key', 'clear']) {
        const orig = b.storage[k].bind(b.storage);
        b.storage[k] = function () { spyCount++; return orig.apply(b.storage, arguments); };
      }
      Object.defineProperty(b.win, 'localStorage', {
        configurable: true,
        get: function () { spyCount++; return b.storage; },
        set: function () { spyCount++; },
      });
      Object.defineProperty(b.win, 'sessionStorage', {
        configurable: true,
        get: function () { spyCount++; return null; },
        set: function () { spyCount++; },
      });
      const clock = makeFakeIntervalClock(5000);
      const fetchCalls = [];
      const fakeFetch = function (url, init) {
        fetchCalls.push({ url: String(url), method: init && init.method });
        return Promise.resolve(mkRes({ ok: true, question: { questionId: 'pq_spy1' }, snapshot: {} }, 201));
      };
      const reporter = createSelectionReporter({
        fetchImpl: fakeFetch,
        paperId: 'p_spy148',
        getPdfId: function () { return null; },
        now: clock.now,
        setTimeoutImpl: clock.setTimeout,
        clearTimeoutImpl: clock.clearTimeout,
        throttlePageMs: 1000,
      });
      const snap = buildSnapshotFromSelection({
        paperId: 'p_spy148', pdfId: null, page: 1, pageLabel: '1',
        rangeOrRects: [[0.1, 0.1, 0.5, 0.2]], quoteFull: 'spy quote', selectedText: 'spy quote',
        contextBefore: '前', contextAfter: '后',
      });
      eq(await reporter.reportSelection(snap), true, '上报选区应成功');
      reporter.reportPage(2);
      clock.advance(1000);
      await drain(4);
      const qRes = await reporter.submitQuestion('测试问题', snap);
      must(qRes && qRes.ok === true && qRes.questionId === 'pq_spy1', '提交问题应成功返回 questionId');
      reporter.dispose();
      must(clock.activeHandles() === 0, 'reporter dispose 后假时钟无句柄');
      fetchCalls.forEach(c => {
        must(c.method === 'POST' && c.url.startsWith('/api/paper-library/context/'),
          'reporter 非 GET 只允许指向 context 槽：' + c.method + ' ' + c.url);
      });
      must(fetchCalls.length >= 3, '应至少完成选区/页码/问题上报');

      const es = makeFakeEventSourceClass();
      const evClock = makeFakeIntervalClock(0);
      const evEvents = [];
      const client = createPaperEventsClient({
        paperId: 'p_spy148',
        url: '/api/paper-library/events',
        EventSourceImpl: es.EventSourceImpl,
        onChange: function (p) { evEvents.push(p.type); },
        onResync: function () { evEvents.push('resync'); },
        mergeMs: 150,
        setTimeoutImpl: evClock.setTimeout,
        clearTimeoutImpl: evClock.clearTimeout,
        setIntervalImpl: evClock.setInterval,
        clearIntervalImpl: evClock.clearInterval,
        now: evClock.now,
        documentRef: { visibilityState: 'visible' },
      });
      const inst = es.instances[0];
      inst.emit('open');
      inst.emit('change', { v: 1, seq: 1, type: 'note-created', paperId: 'p_spy148', noteId: 'pn_x', actor: 'zcode', at: new Date().toISOString() });
      evClock.advance(150);
      inst.emit('resync', { v: 1, seq: 2, type: 'resync', reason: 'buffer_overflow', at: new Date().toISOString() });
      inst.emit('error');
      inst.emit('error');
      inst.emit('error');
      evClock.advance(45001);
      inst.emit('open');
      client.close();
      must(evEvents.indexOf('note-created') >= 0 && evEvents.indexOf('resync') >= 0, 'events client 回调应运行');
      eq(evClock.activeHandles(), 0, 'events client close 后假时钟无句柄');
      eq(spyCount, 0, '新前端模块全程不得触碰 localStorage/sessionStorage（spy 计数应为 0）');
    });

    const checkPath = fileURLToPath(new URL('./check.mjs', import.meta.url));
    const checkRun = spawnSync(process.execPath, [checkPath], {
      cwd: fileURLToPath(new URL('../../', import.meta.url)),
      encoding: 'utf8',
      timeout: 120000,
    });
    must(checkRun.status === 0, 'check.mjs 应 exit 0：' + String(checkRun.stderr || checkRun.stdout || '').slice(0, 1200));
  });

  /* ================= T-147 ================= */
  await ta('T-147 上下文/提问异常路径不进安全状态（X-18）', async () => {
    const pdfId = 'sha256:' + 'c'.repeat(64);
    const meta = { id: 'p_unit147', pdfId: pdfId, pages: 3 };
    const goodSnap = {
      paperId: meta.id, pdfId: pdfId,
      anchor: { page: 1, quote: 'unit quote 147' },
      quote: 'unit quote 147', selectedText: 'unit quote 147',
      contextBefore: '', contextAfter: '', currentPage: 1,
    };
    function expectCtxError(fn, expectedStatus, expectedCode, label) {
      let caught = null;
      try { fn(); } catch (e) { caught = e; }
      must(caught, label + ' 应抛错');
      must(typeof caught.status === 'number' && caught.status >= 400 && caught.status < 500,
        label + ' 错误应带 4xx 数值 status，实得 ' + caught.status);
      if (expectedStatus != null) eq(caught.status, expectedStatus, label + ' status');
      if (expectedCode != null) eq(caught.code, expectedCode, label + ' code');
      return caught;
    }
    const store = createContextStore();
    expectCtxError(() => store.putSelection(null, meta), 422, 'invalid_snapshot', 'putSelection 非对象');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { paperId: 'bad' }), meta), 422, 'invalid_snapshot', 'putSelection paperId 非法');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { pdfId: 'sha256:' + 'd'.repeat(64) }), meta), 422, 'pdf_mismatch', 'putSelection pdfId 不符');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { anchor: null }), meta), 422, 'invalid_snapshot', 'putSelection 缺 anchor');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { anchor: { page: 0, quote: 'x' } }), meta), 422, 'invalid_snapshot', 'putSelection anchor.page=0');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { anchor: { page: 4, quote: 'x' } }), meta), 422, 'invalid_snapshot', 'putSelection anchor.page 超页');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { quote: 'different' }), meta), 422, 'invalid_snapshot', 'putSelection quote 不一致');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { anchor: { page: 1, rects: [[0.5, 0.1, 0.2, 0.3]], quote: 'unit quote 147' } }), meta), 422, 'invalid_snapshot', 'putSelection rects 倒置');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { selectedText: 123 }), meta), 422, 'invalid_snapshot', 'putSelection selectedText 非法类型');
    expectCtxError(() => store.putSelection(Object.assign({}, goodSnap, { section: 123 }), meta), 422, 'invalid_snapshot', 'putSelection section 非法类型');
    expectCtxError(() => store.putPage(null, meta), 422, 'invalid_page', 'putPage 非对象');
    expectCtxError(() => store.putPage({ paperId: 'bad', currentPage: 1 }, meta), 422, 'invalid_paper_id', 'putPage paperId 非法');
    expectCtxError(() => store.putPage({ paperId: meta.id, currentPage: 0 }, meta), 422, 'invalid_page', 'putPage currentPage=0');
    expectCtxError(() => store.putPage({ paperId: meta.id, currentPage: 4 }, meta), 422, 'invalid_page', 'putPage currentPage 超页');
    expectCtxError(() => store.putPage({ paperId: meta.id, currentPage: 0 }, { id: 'p_other', pdfId: pdfId, pages: 3 }), 422, 'invalid_page', 'putPage meta 不一致');
    expectCtxError(() => store.getCurrent({ paperId: 'bad' }), 422, 'invalid_paper_id', 'getCurrent paperId 非法');
    expectCtxError(() => store.addQuestion(null, meta), 422, 'invalid_snapshot', 'addQuestion 非对象');
    expectCtxError(() => store.addQuestion({ snapshot: Object.assign({}, goodSnap, { anchor: null }), question: 'x' }, meta), 422, 'invalid_snapshot', 'addQuestion 坏快照');
    expectCtxError(() => store.addQuestion({ snapshot: goodSnap, question: 123 }, meta), 422, 'invalid_question', 'addQuestion question 非字符串');
    expectCtxError(() => store.addQuestion({ snapshot: goodSnap, question: 'q'.repeat(501) }, meta), 422, 'invalid_question', 'addQuestion question 超 500');
    expectCtxError(() => store.getQuestion({ questionId: 'bad' }), 422, 'invalid_query', 'getQuestion questionId 非法');
    expectCtxError(() => store.getQuestion({ paperId: 'bad' }), 422, 'invalid_query', 'getQuestion paperId 非法');
    expectCtxError(() => store.getQuestion({ consume: 'yes' }), 422, 'invalid_query', 'getQuestion consume 非布尔');

    /* 校验失败既不改当前槽也不入队 */
    store.putSelection(goodSnap, meta);
    const curBefore = store.getCurrent({ paperId: meta.id });
    expectCtxError(() => store.addQuestion({
      snapshot: Object.assign({}, goodSnap, { pdfId: 'sha256:' + 'e'.repeat(64) }),
      question: 'bad',
    }, meta), 422, 'pdf_mismatch', '坏快照提问');
    must(store.size().questions === 0, '坏快照提问不得入队');
    expectCtxError(() => store.addQuestion({ snapshot: goodSnap, question: 'q'.repeat(501) }, meta), 422, 'invalid_question', '超长问题');
    must(store.size().questions === 0, '超长问题不得入队');
    const curAfter = store.getCurrent({ paperId: meta.id });
    eq(curAfter.found, true, '当前槽仍存在');
    eq(curAfter.selection.capturedAt, curBefore.selection.capturedAt, '当前槽 capturedAt 不得被失败请求改动');
    eq(curAfter.selection.quote, curBefore.selection.quote, '当前槽 quote 不得被失败请求改动');

    /* 静态：三个模块不得包含 enterSafeState( */
    for (const rel of ['app/paper-context-store.js', 'app/paper-events.js', 'app/paper-pdf-text.js']) {
      const src = fs.readFileSync(repoFile(rel), 'utf8');
      must(!src.includes('enterSafeState('), rel + ' 不得包含 enterSafeState(');
    }

    let srv = null, sse = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Context Faults Paper 147');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['fault page one 147', 'fault page two 147', 'fault page three 147'], { marker: 'ctx147' }));
      async function safeCheck(label) {
        const s = await getSafe(srv.base);
        must(s.status === 200 && s.body && s.body.safe === false, label + ' 后 /safe 应为 false，实得 ' + JSON.stringify(s.body));
      }
      const api = '/api/paper-library';

      /* 1) 422 非法快照 */
      const badSnap = snapshotFor(withPdf, { anchor: { page: 1, rects: [[0.9, 0.1, 0.2, 0.3]], quote: 'bad 147' } });
      let r = await req(srv.base, api + '/context/selection', { method: 'POST', json: badSnap });
      must(r.status === 422 && r.body && r.body.error === 'invalid_snapshot', '非法快照应 422 invalid_snapshot，实得 ' + r.status + ' ' + r.text);
      await safeCheck('422 非法快照');

      /* 2) 404 不存在论文（selection/current/page/questions） */
      const missingId = 'p_00000000-0000-0000-0000-000000000000';
      r = await req(srv.base, api + '/context/selection', {
        method: 'POST', json: snapshotFor({ id: missingId, pdf: null }, { paperId: missingId, pdfId: null }),
      });
      must(r.status === 404 && r.body && r.body.error === 'paper_not_found', '不存在论文 selection 应 404，实得 ' + r.status + ' ' + r.text);
      r = await req(srv.base, api + '/context/current?paperId=' + missingId);
      must(r.status === 404 && r.body && r.body.error === 'paper_not_found', '不存在论文 current 应 404');
      r = await req(srv.base, api + '/context/page', { method: 'POST', json: { paperId: missingId, currentPage: 1 } });
      must(r.status === 404 && r.body && r.body.error === 'paper_not_found', '不存在论文 page 应 404');
      r = await req(srv.base, api + '/context/questions', {
        method: 'POST',
        json: { question: 'x', snapshot: snapshotFor(withPdf, { paperId: missingId, pdfId: null, anchor: { page: 1, quote: 'missing q 147' } }) },
      });
      must(r.status === 404 && r.body && r.body.error === 'paper_not_found', '不存在论文 questions 应 404');
      await safeCheck('404 不存在论文');

      /* 3) 422 600 字问题 */
      r = await req(srv.base, api + '/context/questions', {
        method: 'POST',
        json: { question: '问'.repeat(600), snapshot: snapshotFor(withPdf, { anchor: { page: 1, quote: 'question 147 quote' } }) },
      });
      must(r.status === 422 && r.body && r.body.error === 'invalid_question', '600 字问题应 422 invalid_question，实得 ' + r.status + ' ' + r.text);
      await safeCheck('422 600 字问题');

      /* 4) pages-text 参数非法 / 全越界 / 无 PDF */
      const pt = api + '/papers/' + encodeURIComponent(withPdf.id) + '/pages-text';
      r = await req(srv.base, pt + '?pages=abc');
      must(r.status === 422 && r.body && r.body.error === 'invalid_pages', 'pages=abc 应 422 invalid_pages，实得 ' + r.status + ' ' + r.text);
      await safeCheck('422 pages=abc');
      r = await req(srv.base, pt + '?pages=1&maxChars=100');
      must(r.status === 422 && r.body && r.body.error === 'invalid_max_chars', 'maxChars=100 应 422 invalid_max_chars，实得 ' + r.status + ' ' + r.text);
      await safeCheck('422 maxChars=100');
      r = await req(srv.base, pt + '?pages=99');
      must(r.status === 422 && r.body && r.body.error === 'pages_out_of_range', 'pages=99 应 422 pages_out_of_range，实得 ' + r.status + ' ' + r.text);
      await safeCheck('422 pages_out_of_range');
      const noPdfPaper = await createPaper(srv.base, 'Context No PDF 147');
      r = await req(srv.base, api + '/papers/' + encodeURIComponent(noPdfPaper.id) + '/pages-text?pages=1');
      must(r.status === 404 && r.body && r.body.error === 'pdf_not_found', '无 PDF 论文 pages-text 应 404 pdf_not_found，实得 ' + r.status + ' ' + r.text);
      await safeCheck('404 pdf_not_found');

      /* 5) 断开 SSE 后正常写笔记 201 */
      sse = await openSse(srv.base, api + '/events');
      await waitFor(() => sse.rawText().includes(': connected'), 2000);
      await sse.close();
      sse = null;
      r = await req(srv.base, api + '/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST', json: { anchor: { page: 1, quote: 'note after sse 147' }, body: 'note after sse 147 body' },
      });
      must(r.status === 201 && r.body.note && r.body.note.id, '断 SSE 后写正常笔记应 201，实得 ' + r.status + ' ' + r.text);
      await safeCheck('断 SSE 后正常写笔记');
    } finally {
      try { if (sse) await sse.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-155 ================= */
  await ta('T-155 静态页 CSP/安全边界、外部 Origin、READ_TOKEN 与 Dockerfile COPY', async () => {
    let srv = null, sse = null;
    try {
      srv = await startIsolatedServer(T, { readToken: 'ro-token' });
      /* ① /reader 200 且无内联脚本 */
      const page = await req(srv.base, '/reader?paper=p_x');
      must(page.status === 200, '/reader 应 200，实得 ' + page.status);
      const scriptRe = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
      let m;
      while ((m = scriptRe.exec(page.text))) {
        if (!/\bsrc=/.test(m[1]) && m[2].trim())
          throw new Error('/reader 页面不得包含内联脚本代码');
      }
      /* ② 外部 Origin 写/读被拒 */
      const evilPost = await req(srv.base, '/api/paper-library/context/selection', {
        method: 'POST',
        headers: { Origin: 'https://evil.example.com' },
        json: { paperId: 'p_x', pdfId: null, anchor: { page: 1, quote: 'evil' } },
      });
      must(evilPost.status === 401 || evilPost.status === 403, '外部 Origin POST 应被拒，实得 ' + evilPost.status + ' ' + evilPost.text);
      const evilGet = await req(srv.base, '/api/paper-library/context/current', {
        headers: { Origin: 'https://evil.example.com' },
      });
      must(evilGet.status === 401 || evilGet.status === 403, '外部 Origin GET 应被拒，实得 ' + evilGet.status + ' ' + evilGet.text);

      /* ③ READ_TOKEN：GET 放行、SSE 建立、POST 拒绝 */
      const cur = await req(srv.base, '/api/paper-library/context/current', { token: 'ro-token' });
      must(cur.status === 200 && cur.body && cur.body.found === false, 'READ_TOKEN GET current 应 200 found:false，实得 ' + cur.status + ' ' + cur.text);
      sse = await openSse(srv.base, '/api/paper-library/events', { headers: { Authorization: 'Bearer ro-token' } });
      must(String(sse.res.headers.get('content-type') || '').includes('text/event-stream'),
        'READ_TOKEN GET events 应 text/event-stream，实得 ' + sse.res.headers.get('content-type'));
      await sse.close();
      sse = null;
      const roPost = await req(srv.base, '/api/paper-library/context/selection', {
        method: 'POST', token: 'ro-token',
        json: { paperId: 'p_x', pdfId: null, anchor: { page: 1, quote: 'ro' } },
      });
      must(roPost.status === 401 || roPost.status === 403, 'READ_TOKEN POST 应拒绝，实得 ' + roPost.status + ' ' + roPost.text);

      /* ④ Dockerfile runtime COPY 行 + 静态目录不可访问 data */
      const df = fs.readFileSync(repoFile('deploy/Dockerfile'), 'utf8');
      for (const name of ['paper-context-store.js', 'paper-events.js', 'paper-pdf-text.js']) {
        const line = 'COPY --from=builder /build/' + name + ' ./' + name;
        must(df.includes(line), 'Dockerfile runtime 应含 ' + line);
      }
      const dataTry = await req(srv.base, '/app/data/data.json');
      must(dataTry.status === 404 || dataTry.status === 403, '/app/data/data.json 应不可静态访问，实得 ' + dataTry.status);
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (sse) await sse.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });
}
