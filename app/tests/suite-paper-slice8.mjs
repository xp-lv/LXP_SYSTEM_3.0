/* 切片 8 自动化测试套件（K-112 / D-70）：多区域锚点、笔记规范、MCP 硬校验、KaTeX 与排版
   T-231..T-254 共 24 条，每条恰好一个 ta 块。
   隔离铁律：所有 HTTP / store / 导入导出用例只用 T.tmp() 与 127.0.0.1 随机端口；
   纯函数 / DOM 桩在内存运行；不触碰真实 paper-library/、app/data/、真实 Zotero 或 8081 服务。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  makeTestPdf,
  startIsolatedServer,
  sleep,
  waitFor,
  openSse,
  repoFile,
  runNode,
  snapshotDir,
  diffSnapshots,
  equalSnapshots,
} from './helpers-paper-mig.mjs';
import {
  withFakeBrowser,
  mkRes,
  makeLocalStorage,
  makePaper,
  makeAnchoredNote,
  makeScheduler,
  makeControlledClock,
  makeFakeBus,
  drain,
  tick,
} from './helpers-paper-ui.mjs';
import {
  walkEls,
  findByClass,
  spawnMcpChild,
  makeFakeEventSourceClass,
} from './helpers-paper-slice6.mjs';
import * as store from '../paper-library-store.js';
import { _internalFormat } from '../paper-library-store.js';
import { planReanchor, resolveCommitDecisions } from '../paper-reanchor.js';
import { assembleBatchZip, runImportZip, readZipEntries } from '../paper-transfer.js';
import { buildZip } from '../paper-zip.js';
import {
  validateAiNoteBody,
  NOTE_RULES_VERSION,
  NOTE_RULES_TEXT,
  NOTE_TEMPLATE,
} from '../src/paper-note-rules.js';
import {
  noteAnchors,
  regionCount,
  addRegionToDraft,
  promoteExtraToMain,
  removeRegionFromDraft,
} from '../src/paper-note-anchors.js';
import {
  katexRenderOptions,
  mountNoteMath,
  protectMarkdownMath,
} from '../src/paper-markdown-math.js';
import {
  EDITOR_TOOLBAR,
  applyMarkdownAction,
  buildPatchPayload,
} from '../src/paper-editor-ops.js';
import { computeNoteOrder, LIVE_MESSAGE_TYPES } from '../src/paper-live-channel.js';
import { createLayoutSaver } from '../src/paper-layout-save.js';
import { createLocalRecovery, DRAFT_KEY_PREFIX } from '../src/paper-local-recovery.js';
import * as readerPage from '../src/reader-page.js';
import * as liveChannel from '../src/paper-live-channel.js';

function must(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(a, b, msg) {
  if (JSON.stringify(a) !== JSON.stringify(b))
    throw new Error((msg || '') + ' 期望 ' + JSON.stringify(b) + ' 实得 ' + JSON.stringify(a));
}
function eqj(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((msg || '') + ' 期望 ' + sb + ' 实得 ' + sa);
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sha256File(p) {
  return sha256(fs.readFileSync(p));
}
async function expectThrow(fn, status, label) {
  let e = null;
  try { await fn(); } catch (x) { e = x; }
  if (!e) throw new Error((label || '') + ' 未抛出错误');
  if (status && e.status !== status)
    throw new Error((label || '') + ' 期望 status=' + status + ' 实得 ' + (e.status || 'none') + ' ' + e.message);
  return e;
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
  must(r.status === 201 && r.body && r.body.paper, 'createPaper 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function uploadPdfHttp(base, paperId, pdfBuf) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/pdf', {
    method: 'POST', raw: pdfBuf, contentType: 'application/pdf',
  });
  must(r.status === 201 && r.body && r.body.paper, 'uploadPdf 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function createNoteHttp(base, paperId, payload) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/notes', {
    method: 'POST', json: payload,
  });
  must(r.status === 201 && r.body && r.body.note, 'createNote 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.note;
}
async function getNoteHttp(base, noteId) {
  const r = await req(base, '/api/paper-library/notes/' + encodeURIComponent(noteId));
  must(r.status === 200 && r.body && r.body.note, 'getNote 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.note;
}

/* ---------- 合规笔记样例（切片 8 规则） ---------- */
/* 2026-12-28 用户修订：合规样例改为极简模板（无原文依据/符号约定固定小节），非挂载点随文标「式 (n)（第 X 页）」 */
function compliantNoteParts() {
  const summary = '高斯基展开导出三重耦合张量并给出推导边界。';
  const lines = [
    '# 高斯基展开与三重耦合张量关系',
    '',
    '> **摘要**：' + summary,
    '',
    '由式 (2)（第 2 页）展开系数，得到第 1 页式 (5) 的原式：',
    '$$',
    'B_{im}(a) = \\sum_{\\ell=1}^{N} a_{\\ell} T_{im\\ell}',
    '\\tag{5}',
    '$$',
    '本笔记自建中间式：',
    '$$',
    'x = y + z',
    '\\tag{N1}',
    '$$',
    '符号沿用论文约定，其中 $T_{im\\ell}$ 为离线预计算的三重积分耦合张量。',
  ];
  return { body: lines.join('\n'), summary: summary };
}

/* ---------- MCP 模块懒加载（import 不监听 stdin） ---------- */
let mcpModPromise = null;
function loadMcp() {
  if (!mcpModPromise) mcpModPromise = import(pathToFileURL(repoFile('tools/lxp-paper-mcp.mjs')).href);
  return mcpModPromise;
}
function toolPayload(res, label) {
  must(res && Array.isArray(res.content) && res.content[0] && res.content[0].type === 'text',
    (label || 'tool') + ' 应返回 content[0] 文本');
  return JSON.parse(res.content[0].text);
}
let notesSeq = 0;
async function withNotesModule(fn) {
  const keys = ['location', 'localStorage', 'window', 'fetch'];
  const saved = {};
  for (const k of keys) {
    saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
      ? { has: true, value: globalThis[k] } : { has: false };
  }
  try {
    globalThis.location = { href: 'http://127.0.0.1/' };
    globalThis.localStorage = {
      getItem() { return null; }, setItem() {}, removeItem() {}, key() { return null; }, clear() {}, length: 0,
    };
    if (!globalThis.window) globalThis.window = {};
    globalThis.fetch = function () {
      return Promise.resolve({ ok: false, status: 404, json: function () { return Promise.resolve({}); } });
    };
    const mod = await import('../src/notes.js?slice8-notes=' + (++notesSeq) + '=' + Date.now());
    return await fn(mod);
  } finally {
    for (const k of keys) {
      if (saved[k].has) globalThis[k] = saved[k].value;
      else delete globalThis[k];
    }
  }
}

/* ---------- 假 PDF.js 与几何 DOM 桩（供真实的 createPdfReader 在 Node 中渲染） ---------- */
function makeFakePdfjs(opts) {
  const o = opts || {};
  const n = o.numPages || 1;
  const pw = o.width || 400;
  const ph = o.height || 600;
  return {
    GlobalWorkerOptions: {},
    getDocument() {
      const fakePage = {
        getViewport(v) {
          const s = v && v.scale ? v.scale : 1;
          return { width: pw * s, height: ph * s };
        },
        render() { return { promise: Promise.resolve(), cancel() {} }; },
        streamTextContent: null,
      };
      return {
        promise: Promise.resolve({
          numPages: n,
          getPage() { return Promise.resolve(fakePage); },
          destroy() {},
        }),
        destroy() {},
      };
    },
  };
}
function patchPdfDom(b, opts) {
  const o = opts || {};
  const vw = o.vw || 800;
  const vh = o.vh || 600;
  const origCreate = b.doc.createElement.bind(b.doc);
  b.doc.createElement = function (tag) {
    const el = origCreate(tag);
    if (el.scrollLeft === undefined) el.scrollLeft = 0;
    if (el.scrollTop === undefined) el.scrollTop = 0;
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
}
function boxesOf(container) {
  const scrollEl = container._children.find(c => c.className === 'plr-pdf-scroll');
  if (!scrollEl) return { scrollEl: null, boxes: [] };
  return {
    scrollEl: scrollEl,
    boxes: scrollEl._children.filter(c => c.className === 'plr-page-box'),
  };
}
async function waitBoxes(container, count) {
  await waitFor(function () {
    const got = boxesOf(container);
    if (got.boxes.length !== count) return false;
    return got.boxes.every(b => b.dataset.rendered === '1');
  }, 4000, 20);
  return boxesOf(container);
}

/* 假 PDF factory（reader-page 控制器测试用） */
function makeFakePdfFactory(visible) {
  const state = { opts: [], anchors: [], goToAnchor: [], goToPage: [], visible: visible || [] };
  function factory(cfg) {
    state.opts.push(cfg);
    return {
      setAnchors(list) { state.anchors = Array.isArray(list) ? list.slice() : []; },
      goToAnchor(a) { state.goToAnchor.push(a); return true; },
      goToPage(p) { state.goToPage.push(p); },
      getVisibleAnchors() { return state.visible.slice(); },
      clearSelection() {},
      destroy() {},
    };
  }
  factory.state = state;
  return factory;
}
function makeIdleChannel() {
  return {
    getState() { return { instanceId: 'inst_slice8idle0001', transport: 'none' }; },
    setContext() { return true; },
    start() {},
    send() { return false; },
    close() {},
  };
}
function makeReadyPaper(id, title, pages) {
  const p = makePaper(id, title);
  p.pdfStatus = 'ready';
  p.pdf = { id: 'sha256:' + 'a'.repeat(64), filename: 'demo.pdf', size: 1234, pages: pages || 3 };
  return p;
}
function makeMultiNote(paperId, id, pages, options) {
  const o = options || {};
  const mainPage = o.mainPage || 1;
  const extras = [];
  for (let i = 1; i < pages.length; i++) {
    extras.push({
      page: pages[i],
      rects: [[0.1, 0.1 + i * 0.1, 0.5, 0.16 + i * 0.1]],
      quote: 'extra quote ' + (i + 1) + ' ' + id,
    });
  }
  const n = makeAnchoredNote(paperId, id, o.body || 'note body ' + id, {
    page: mainPage,
    rects: [[0.1, 0.1, 0.5, 0.16]],
    quote: 'main quote ' + id,
  });
  if (extras.length) n.extraAnchors = extras;
  if (o.summary !== undefined) n.summary = o.summary;
  return n;
}
function makeFakePaperFetch(paper, notes, layout) {
  const calls = [];
  const lay = Object.assign({
    schema: 'paper-layout/1', paper: paper.id,
    canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: '2026-12-26T00:00:00.000Z',
  }, layout || {});
  function fetchImpl(url, init) {
    const u = String(url);
    const method = String((init && init.method) || 'GET').toUpperCase();
    calls.push({ url: u, method: method, init: init || null });
    if (method === 'GET' && u === '/api/paper-library/papers/' + encodeURIComponent(paper.id)) {
      return Promise.resolve(mkRes({
        paper: paper,
        notes: notes,
        layout: lay,
        links: [],
        linksUpdatedAt: '1970-01-01T00:00:00.000Z',
        danglingLinkIds: [],
        linksCorrupt: false,
        layoutCorrupt: false,
      }));
    }
    if (method === 'GET' && u.endsWith('/layout') && u.indexOf('/papers/') >= 0) {
      return Promise.resolve(mkRes({ layout: lay }));
    }
    if (method === 'PUT' && u.endsWith('/layout') && u.indexOf('/papers/') >= 0) {
      return Promise.resolve(mkRes({ layout: lay }));
    }
    if (method === 'GET' && /\/api\/paper-library\/papers\/[^/]+\/notes$/.test(u)) {
      return Promise.resolve(mkRes({ notes: notes }));
    }
    if (method === 'GET' && u.indexOf('/api/paper-library/pdfs/') === 0) {
      return Promise.resolve(mkRes({}, 200));
    }
    if (method === 'GET' && u.indexOf('/api/attachments/summary') === 0) {
      return Promise.resolve(mkRes({ tasks: {}, version: 0 }));
    }
    return Promise.resolve(mkRes({ error: 'not found' }, 404));
  }
  fetchImpl.calls = calls;
  fetchImpl.layout = lay;
  return fetchImpl;
}
function findOverlay(b) {
  return b.body._children.find(c => /(^| )plr-overlay( |$)/.test(c.className || ''));
}

export async function run(T) {
  const { ta } = T;

  /* ================= T-231 ================= */
  await ta('T-231 多区域存储：extraAnchors 与 summary 规范化校验边界（单元）', async () => {
    const root = T.tmp('s8-231');
    store.configure({ root });
    const p0 = store.createPaper({ title: 'Multi anchor 231' });
    const p = store.uploadPdf(p0.id, makeTestPdf(5, { marker: 't231' }), 't231.pdf');
    const mainAnchor = { page: 2, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'main quote 231' };
    const extra0 = { page: 3, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'extra quote 231 A' };
    const extra1 = { page: 5, quote: 'extra quote 231 B' };
    const summaryOk = '这是一段足够长的摘要文本用于T231测试。';
    const created = store.createNote(p.id, {
      anchor: mainAnchor, extraAnchors: [extra0, extra1], summary: summaryOk,
      body: '# 笔记 231\n\n正文内容足够。',
    });
    eqj(created.extraAnchors, [extra0, extra1], '合法 extraAnchors 应规范化后原样返回');
    eq(created.summary, summaryOk, '合法 summary 应原样返回');
    const defaults = store.createNote(p.id, {
      anchor: { page: 1, quote: 'default quote 231' }, body: '正文默认值 231',
    });
    eqj(defaults.extraAnchors, [], '缺省 extraAnchors 应规范化为 []');
    eq(defaults.summary, '', '缺省 summary 应规范化为空串');

    /* 13 项 / page=0 / page>pages / 非数组 / 非整数 page */
    const extra13 = [];
    for (let i = 0; i < 13; i++) extra13.push({ page: (i % 5) + 1, quote: 'extra thirteen ' + i });
    let e = await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 1, quote: 'main for 13' }, extraAnchors: extra13, body: 'body 13',
    }), 422, '13 项 extraAnchors');
    must(/最多|12/.test(e.message), '13 项错误信息应说明上限：' + e.message);
    await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 1, quote: 'main for page0' }, extraAnchors: [{ page: 0, quote: 'q' }], body: 'b',
    }), 422, 'extraAnchors page=0');
    await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 1, quote: 'main for page6' }, extraAnchors: [{ page: 6, quote: 'q' }], body: 'b',
    }), 422, 'extraAnchors page 超过 PDF 页数');
    await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 1, quote: 'main invalid arr' }, extraAnchors: { page: 2 }, body: 'b',
    }), 422, 'extraAnchors 非数组');
    await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 1, quote: 'main invalid p' }, extraAnchors: [{ page: '2', quote: 'q' }], body: 'b',
    }), 422, 'extraAnchors page 非整数');

    /* summary 边界：401 字 / 非字符串 */
    const longSummary = '字'.repeat(401);
    await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 1, quote: 'main for long summary' }, summary: longSummary, body: 'b',
    }), 422, 'summary 401 字');
    for (const bad of [123, {}, [], true]) {
      await expectThrow(() => store.createNote(p.id, {
        anchor: { page: 1, quote: 'main for bad summary' }, summary: bad, body: 'b',
      }), 422, '非字符串 summary=' + JSON.stringify(bad));
    }

    /* 与主锚/附加锚重复：同页且规范化后 quote 相同（空白折叠）即拒绝 */
    e = await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 2, quote: 'duplicate quote 231' },
      extraAnchors: [{ page: 2, quote: '  duplicate   quote 231 ' }], body: 'b',
    }), 422, 'extraAnchors 与主锚重复');
    must(/主锚点重复/.test(e.message), '重复错误应明确指出与主锚点重复：' + e.message);
    e = await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 1, quote: 'main unique 231' },
      extraAnchors: [
        { page: 3, quote: 'same extra 231' },
        { page: 3, quote: 'same   extra 231' },
      ],
      body: 'b',
    }), 422, 'extraAnchors 彼此重复');
    must(/第 2 项|重复/.test(e.message), '重复错误应指出位置：' + e.message);

    /* 失败写不得留下半成品笔记 */
    const notes = store.listNotes(p.id);
    must(notes.every(n => n.id === created.id || n.id === defaults.id),
      '失败的 createNote 不得写入新文件');
  });

  /* ================= T-232 ================= */
  await ta('T-232 多区域序列化与解析往返稳定且 noteHash 覆盖新字段（单元）', async () => {
    const root = T.tmp('s8-232');
    store.configure({ root });
    const p0 = store.createPaper({ title: 'Serialize 232' });
    const p = store.uploadPdf(p0.id, makeTestPdf(4, { marker: 't232' }), 't232.pdf');
    const extras = [
      { page: 2, rects: [[0.1, 0.1, 0.3, 0.2]], quote: '双引号"与换行\n和中文232' },
      { page: 4, quote: 'second extra 232' },
    ];
    const summary = '含引号"与换行\n以及中文的摘要文本232';
    const body = '# 往返测试232\n\n正文第一行。\n\n公式 $x$。';
    const created = store.createNote(p.id, {
      anchor: { page: 1, rects: [[0.2, 0.2, 0.6, 0.3]], quote: '主锚点232' },
      extraAnchors: extras, summary: summary, body: body,
    });
    const paper = store.getPaper(p.id);
    const parsed = _internalFormat.parseFrontMatter(fs.readFileSync(
      path.join(root, 'papers', p.id, 'notes', created.id + '.md'), 'utf8'));
    const norm = _internalFormat.normalizeNote(parsed.front, parsed.body, paper, { allowLegacySummary: true });
    eqj(norm.front.extraAnchors, created.extraAnchors, '解析后 extraAnchors 应与创建结果一致');
    eq(norm.front.summary, summary, '解析后 summary 应含引号/换行/中文完整还原');
    eq(norm.front.extraAnchors[0].quote, extras[0].quote, 'quote 换行与引号应还原');
    eq('stale' in norm.front, false, 'stale 非 true 时规范化对象不得含 stale 键');

    const text = _internalFormat.serializeNote(norm.front, norm.body);
    const lines = text.split('\n');
    const extraLine = lines.find(l => l.startsWith('extraAnchors: '));
    must(!!extraLine, '非空 extraAnchors 应写出单行 extraAnchors: 行');
    eqj(JSON.parse(extraLine.slice('extraAnchors: '.length)), norm.front.extraAnchors,
      'extraAnchors 行应是可从 JSON.parse 还原的单行数组');
    const summaryLine = lines.find(l => l.startsWith('summary: '));
    must(!!summaryLine, '非空 summary 应写出 summary: 行');
    must(/^summary: "/.test(summaryLine), '含特殊字符的 summary 应加引号 JSON 转义：' + summaryLine);
    const orderExtra = lines.findIndex(l => l.startsWith('extraAnchors: '));
    const orderTags = lines.findIndex(l => l.startsWith('tags: '));
    const orderSummary = lines.findIndex(l => l.startsWith('summary: '));
    must(orderExtra > 0 && orderExtra < orderTags && orderTags < orderSummary,
      'front 字段顺序应为 anchor → extraAnchors → tags → summary');
    must(!/^stale:/m.test(text), '非 stale 笔记不得写出 stale 行');
    must(!/^staleReason:/m.test(text), '非 stale 笔记不得写出 staleReason 行');

    const parsed2 = _internalFormat.parseFrontMatter(text);
    const norm2 = _internalFormat.normalizeNote(parsed2.front, parsed2.body, paper, { allowLegacySummary: true });
    eqj(norm2.front, norm.front, 'serialize→parse→normalize 往返应 deepEqual');
    eq(norm2.body, norm.body, '往返正文应一致');

    /* 空字段省略行：默认笔记文件不含 extraAnchors/summary 行，重读 hash 不变 */
    const empty = store.createNote(p.id, {
      anchor: { page: 1, quote: '空字段笔记232' }, body: '默认字段232',
    });
    const emptyText = fs.readFileSync(path.join(root, 'papers', p.id, 'notes', empty.id + '.md'), 'utf8');
    must(!/^extraAnchors:/m.test(emptyText), '空 extraAnchors 应省略该行');
    must(!/^summary:/m.test(emptyText), '空 summary 应省略该行');
    const reloadedEmpty = store.getNote(empty.id);
    eq(reloadedEmpty.contentHash, empty.contentHash, '旧格式（无新字段）笔记重读 contentHash 应不变');

    /* noteHash 覆盖：修改任一 extra 项或 summary 都改变 contentHash */
    const u1 = store.updateNote(created.id, {
      extraAnchors: [
        { page: 2, rects: [[0.1, 0.1, 0.3, 0.2]], quote: '双引号"与换行\n和中文232-CHANGED' },
        extras[1],
      ],
    }, { baseUpdatedAt: created.updatedAt, baseContentHash: created.contentHash });
    must(u1.contentHash !== created.contentHash, '修改 extraAnchors 任一项应改变 contentHash');
    const u2 = store.updateNote(created.id, { summary: summary + '-CHANGED' },
      { baseUpdatedAt: u1.updatedAt, baseContentHash: u1.contentHash });
    must(u2.contentHash !== u1.contentHash, '修改 summary 应改变 contentHash');
    const u3 = store.updateNote(created.id, { extraAnchors: [extras[0]] },
      { baseUpdatedAt: u2.updatedAt, baseContentHash: u2.contentHash });
    must(u3.contentHash !== u2.contentHash, '删除一项 extraAnchors 应改变 contentHash');

    /* 修复回归（DC8-1 / F-78）：U+2028/U+2029 不得原样写入单行 front matter，
       否则 parseFrontMatter 的行正则会把它当行终止符导致读回 422。 */
    const U28 = String.fromCharCode(0x2028);
    const U29 = String.fromCharCode(0x2029);
    const uni = store.createNote(p.id, {
      anchor: { page: 1, quote: '主引文' + U28 + '续', section: '节' + U29 + '名' },
      extraAnchors: [{ page: 2, quote: '附加引文' + U28 + '续', section: '附加节' + U29 }],
      summary: '摘要' + U28 + '分段' + U29 + '结束',
      tags: ['标签' + U28 + '甲', '标签' + U29 + '乙'],
      body: '# Unicode 232\n\n正文含' + U28 + U29 + '不受影响。',
    });
    const uniGot = store.getNote(uni.id);
    eq(uniGot.summary, '摘要' + U28 + '分段' + U29 + '结束', 'U+2028/U+2029 summary 往返应完整');
    eq(uniGot.anchor.quote, '主引文' + U28 + '续', 'U+2028 anchor.quote 往返应完整');
    eq(uniGot.anchor.section, '节' + U29 + '名', 'U+2029 anchor.section 往返应完整');
    eq(uniGot.extraAnchors[0].quote, '附加引文' + U28 + '续', 'U+2028 extraAnchors.quote 往返应完整');
    eq(uniGot.extraAnchors[0].section, '附加节' + U29, 'U+2029 extraAnchors.section 往返应完整');
    eqj(uniGot.tags, ['标签' + U28 + '甲', '标签' + U29 + '乙'], 'tags 含 U+2028/U+2029 往返应完整');
    const uniListed = store.listNotes(p.id).find(n => n.id === uni.id);
    must(!!uniListed, '含 U+2028/U+2029 的笔记应能被 listNotes 读回而非静默消失');
    eq(uniListed.summary, uniGot.summary, 'listNotes 读回 summary 应一致');
    const uniPath = path.join(root, 'papers', p.id, 'notes', uni.id + '.md');
    const uniRaw = fs.readFileSync(uniPath, 'utf8');
    const uniHead = uniRaw.slice(0, uniRaw.indexOf('\n---\n'));
    must(!uniHead.includes(U28) && !uniHead.includes(U29),
      '官方序列化 front matter 不得原样写出 U+2028/U+2029 行终止符');
    must(uniHead.includes('\\u2028') && uniHead.includes('\\u2029'),
      'front matter 应以 JSON \\u2028/\\u2029 转义写出');
    const uniExtraLine = uniHead.split('\n').find(l => l.startsWith('extraAnchors: '));
    must(!!uniExtraLine, 'extraAnchors 行应保持单行');
    eqj(JSON.parse(uniExtraLine.slice('extraAnchors: '.length))[0].quote,
      '附加引文' + U28 + '续', 'extraAnchors 单行 JSON 应可解析还原');
    const uniReport = store.integrityCheck({ readOnly: true });
    must(!(uniReport.bad || []).some(x => x.what === 'note' && x.paper === p.id),
      '含 U+2028/U+2029 的合法笔记不应被完整性检查报坏');
    const uniUpd = store.updateNote(uni.id, { summary: '新摘要' + U29 + '更新' },
      { baseUpdatedAt: uniGot.updatedAt, baseContentHash: uniGot.contentHash });
    const uniUpdGot = store.getNote(uni.id);
    eq(uniUpdGot.summary, '新摘要' + U29 + '更新', 'PATCH 含 U+2029 summary 读回应完整');
    must(!!store.listNotes(p.id).find(n => n.id === uni.id), 'PATCH 后笔记仍应可被 listNotes 读回');
    must(uniUpd.contentHash !== uniGot.contentHash, 'summary 更新应改变 contentHash');
  });

  /* ================= T-233 ================= */
  await ta('T-233 手写 YAML 多行列表不支持、官方输出导入兼容且坏文件不静默丢（单元）', async () => {
    const root = T.tmp('s8-233');
    store.configure({ root });
    const p0 = store.createPaper({ title: 'YAML 233' });
    const p = store.uploadPdf(p0.id, makeTestPdf(4, { marker: 't233' }), 't233.pdf');
    const good = store.createNote(p.id, {
      anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'main quote 233' },
      extraAnchors: [{ page: 2, rects: [[0.2, 0.2, 0.6, 0.3]], quote: 'extra quote 233' }],
      summary: '官方序列化摘要233足够十五字以上',
      body: '# 233 笔记\n\n正文内容。',
    });

    /* 手写多行 YAML 列表：parseFrontMatter 明确 422，listNotes 跳过不崩，完整性报告 quarantine bad（只读报告） */
    const badId = 'pn_badhand233000000000000000000000';
    const badText = [
      '---',
      'schema: paper-note/1',
      'id: ' + badId,
      'paper: ' + p.id,
      'pdfId: ' + p.pdf.id,
      'type: anchored',
      'anchor:',
      '  page: 1',
      '  quote: 手写坏文件 233',
      'extraAnchors:',
      '  - page: 3',
      '    quote: 手写 YAML 列表',
      'tags: []',
      'contextTaskId: null',
      'createdAt: 2026-12-26T00:00:00.000Z',
      'updatedAt: 2026-12-26T00:00:00.000Z',
      'deletedAt: null',
      '---',
      '',
      '正文坏文件',
    ].join('\n');
    await expectThrow(() => _internalFormat.parseFrontMatter(badText), 422, '手写 extraAnchors YAML 列表');
    const badPath = path.join(root, 'papers', p.id, 'notes', badId + '.md');
    fs.writeFileSync(badPath, badText, 'utf8');
    let listed = null;
    try { listed = store.listNotes(p.id); } catch (e) {
      throw new Error('listNotes 遇坏文件不应崩溃：' + e.message);
    }
    eq(listed.map(n => n.id), [good.id], '坏笔记文件应被跳过而非静默丢失好笔记');
    const report = store.integrityCheck({ readOnly: true });
    must(Array.isArray(report.bad) && report.bad.some(x => x.what === 'note' && x.paper === p.id),
      '完整性检查应把坏笔记报告进 bad（不静默吞掉）');
    must(fs.existsSync(badPath), '只读完整性检查不得移动坏文件');

    /* 官方输出多锚文件落盘后经 listNotes/getNote 读回字段完整 */
    const goodFile = path.join(root, 'papers', p.id, 'notes', good.id + '.md');
    const raw = fs.readFileSync(goodFile, 'utf8');
    must(/^extraAnchors: \[/m.test(raw), '官方序列化应输出单行 JSON extraAnchors');
    must(/^summary: /m.test(raw), '官方序列化应输出 summary 行');
    const listedGood = store.listNotes(p.id).find(n => n.id === good.id);
    must(!!listedGood, 'listNotes 应读回官方多锚笔记');
    eqj(listedGood.extraAnchors, good.extraAnchors, 'listNotes 读回 extraAnchors 完整');
    eq(listedGood.summary, good.summary, 'listNotes 读回 summary 完整');
    const gotGood = store.getNote(good.id);
    eq(gotGood.extraAnchors.length, 1, 'getNote 读回附加锚数量');
    eq(gotGood.summary, good.summary, 'getNote 读回 summary');

    /* extraAnchors 内子锚 quote >1000 字 → 422 */
    await expectThrow(() => store.createNote(p.id, {
      anchor: { page: 1, quote: 'main long quote 233' },
      extraAnchors: [{ page: 2, quote: 'x'.repeat(1001) }],
      body: '长引文正文',
    }), 422, '子锚 quote > 1000 字');
  });

  /* ================= T-234 ================= */
  await ta('T-234 PATCH 更新 extraAnchors/summary 强制双 base 并触发 SSE 与搜索 dirty（HTTP）', async () => {
    let srv = null, sse = null;
    try {
      srv = await startIsolatedServer(T);
      const p0 = await createPaperHttp(srv.base, { title: 'Patch Multi 234' });
      const p = await uploadPdfHttp(srv.base, p0.id, makeTestPdf(3, { marker: 't234' }));
      const n = await createNoteHttp(srv.base, p.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'main quote 234' },
        body: '正文只写普通内容，不含关键词。',
      });
      const newExtra = { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: '附加区域含关键词 T234SwirlKeyword' };
      const newSummary = '更新后的摘要文本 T234SwirlKeyword 足够十五字';

      /* 缺双 base：400（沿用 assertBase 状态码） */
      let r = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(n.id), {
        method: 'PATCH', json: { summary: newSummary },
      });
      must(r.status === 400, 'PATCH 只传 summary 不带 base 应 400，实得 ' + r.status + ' ' + r.text);
      r = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(n.id), {
        method: 'PATCH', json: { extraAnchors: [newExtra], baseUpdatedAt: n.updatedAt },
      });
      must(r.status === 400, 'PATCH 只传 extraAnchors 缺 baseContentHash 应 400，实得 ' + r.status + ' ' + r.text);
      must(!r.text.includes(n.body), 'BASE 错误响应不得回显正文');
      const unchanged = await getNoteHttp(srv.base, n.id);
      eq(unchanged.contentHash, n.contentHash, '缺 base 被拒不改变笔记');
      eqj(unchanged.extraAnchors, [], '缺 base 被拒不写 extraAnchors');

      sse = await openSse(srv.base, '/api/paper-library/events');
      await sleep(30);
      const before = sse.events.length;
      r = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(n.id), {
        method: 'PATCH',
        json: {
          summary: newSummary, extraAnchors: [newExtra],
          baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash,
        },
      });
      eq(r.status, 200, '带正确双 base 的 PATCH 应 200：' + r.status + ' ' + r.text);
      const updated = r.body.note;
      must(updated.contentHash !== n.contentHash, '更新 extraAnchors/summary 后 contentHash 应变化');
      must(updated.updatedAt !== n.updatedAt, '更新后 updatedAt 应变化');
      eq(updated.summary, newSummary, 'summary 应更新');
      eqj(updated.extraAnchors, [newExtra], 'extraAnchors 应更新');

      /* SSE：id-only note-updated，data 不含正文与新字段内容（G-15） */
      const evs = await sse.waitFor(function (events) {
        return events.slice(before).some(function (e) {
          if (e.event !== 'change') return false;
          try {
            const d = JSON.parse(e.data);
            return d.type === 'note-updated' && d.paperId === p.id && d.noteId === n.id;
          } catch (_) { return false; }
        });
      }, 3000);
      const ev = evs.slice(before).find(function (e) {
        if (e.event !== 'change') return false;
        try {
          const d = JSON.parse(e.data);
          return d.type === 'note-updated' && d.paperId === p.id && d.noteId === n.id;
        } catch (_) { return false; }
      });
      const payload = JSON.parse(ev.data);
      eqj(Object.keys(payload).sort(), ['actor', 'at', 'noteId', 'paperId', 'seq', 'type', 'v'],
        'note-updated SSE data 白名单键');
      const rawNew = sse.rawText() + sse.events.map(e => e.data).join('\n');
      must(!rawNew.includes('T234SwirlKeyword'), 'SSE data 不得泄露 summary/extra quote 内容');
      must(!rawNew.includes('正文只写普通内容'), 'SSE data 不得泄露笔记正文');
      must(!rawNew.includes('extraAnchors'), 'SSE data 不得包含 extraAnchors 字段');

      /* 搜索索引 dirty：按附加 quote 关键词可命中，返回 matchedIn/snippets */
      const s = await req(srv.base,
        '/api/paper-library/search?q=T234SwirlKeyword&scope=all');
      eq(s.status, 200, 'search 应 200：' + s.status + ' ' + s.text);
      const hit = (s.body.papers || []).find(x => x.id === p.id);
      must(!!hit, '附加 quote 关键词应可搜到该论文：' + s.text);
      must(Array.isArray(hit.matchedIn) && hit.matchedIn.includes('note'), 'matchedIn 应含 note');
      must(Array.isArray(hit.snippets) && hit.snippets.length > 0, '应返回 snippets');
      must(hit.snippets.some(x => String(x.text || '').includes('T234SwirlKeyword')),
        'snippets 应含附加 quote 关键词');
    } finally {
      if (sse) { try { await sse.close(); } catch (_) {} }
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-235 ================= */
  await ta('T-235 导出/导入 zip 与 onConflict:"rename" 完整保留多区域与摘要，非法包预检 422 零落盘（集成）', async () => {
    const root1 = T.tmp('s8-235-src');
    store.configure({ root: root1 });
    const p0 = store.createPaper({ title: 'Export Multi 235' });
    const p = store.uploadPdf(p0.id, makeTestPdf(3, { marker: 't235' }), 't235.pdf');
    const n1 = store.createNote(p.id, {
      anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'main quote 235' },
      extraAnchors: [
        { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'extra one 235' },
        { page: 3, quote: 'extra two 235' },
      ],
      summary: '多区域导出摘要文本235足够十五字',
      body: '# 导出回环 235\n\n正文内容。',
    });
    const n2 = store.createNote(p.id, {
      anchor: { page: 2, rects: [[0.3, 0.3, 0.6, 0.4]], quote: 'main quote two 235' },
      body: '# 第二条笔记 235\n\n正文。',
    });
    const lay0 = store.readLayout(p.id);
    store.saveLayout(p.id, {
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        [n1.id]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
        [n2.id]: { x: 8, y: 1, w: 6, h: 5, z: 2, open: true },
      },
    }, { baseUpdatedAt: lay0.layout.updatedAt });
    store.createLink(p.id, { from: n1.id, to: n2.id, type: 'supports', label: 'r235' });

    const exported = assembleBatchZip(store, { paperIds: [p.id], includePdf: true });
    const manifest = exported.manifest;
    /* manifest 顶层与 papers 元信息键集合保持不变 */
    eqj(Object.keys(manifest).sort(), [
      'schema', 'formatVersion', 'scope', 'paperId', 'paperLibrarySchema', 'exportedAt',
      'includePdf', 'includeDeletedNotes', 'papers', 'files', 'counts', 'skipped',
    ].sort(), 'manifest 顶层 12 键集合不得改变');
    eq(manifest.formatVersion, 1, 'formatVersion=1');
    eq(manifest.schema, 'lxp-paper-manifest/1', 'manifest schema');
    eq(manifest.papers.length, 1, 'manifest.papers 1 篇');
    eqj(Object.keys(manifest.papers[0]).sort(), ['paperId', 'dir', 'noteIds', 'hasPdf', 'pdfId'].sort(),
      'manifest.papers 元信息键集合不得改变');

    /* 导入空库：规范化字段 deepEqual */
    const root2 = T.tmp('s8-235-dst');
    store.configure({ root: root2 });
    const imp1 = runImportZip(store, exported.buffer, { dryRun: false, onConflict: 'skip', actor: 'test' });
    must(imp1.ok === true && imp1.imported.length === 1, '首次导入应导入 1 篇');
    eq(imp1.imported[0].finalPaperId, p.id, '无冲突导入应保留 paperId');
    const got1 = store.getNote(n1.id);
    eq(got1.paper, p.id, '导入笔记 paperId 保持');
    eqj(got1.extraAnchors, n1.extraAnchors, '导入后 extraAnchors deepEqual');
    eq(got1.summary, n1.summary, '导入后 summary deepEqual');
    eq(got1.body, n1.body, '导入后 body 一致');
    eq(store.getPaper(p.id).pdf.id, p.pdf.id, '导入后 PDF id 一致');
    const noteFile1 = fs.readFileSync(path.join(root2, 'papers', p.id, 'notes', n1.id + '.md'), 'utf8');
    must(/^extraAnchors: \[/m.test(noteFile1) && /^summary: /m.test(noteFile1),
      '导入落盘 .md 应保留 extraAnchors/summary 行');

    /* onConflict:rename 第二遍：新 paperId/noteId 生效、字段原样保留、layout/links 重映射 */
    const imp2 = runImportZip(store, exported.buffer, { dryRun: false, onConflict: 'rename', actor: 'test' });
    must(imp2.ok === true && imp2.imported.length === 1, 'rename 导入应导入 1 篇');
    const newPid = imp2.imported[0].finalPaperId;
    must(newPid !== p.id && /^p_/.test(newPid), 'rename 应生成新 paperId：' + newPid);
    const newNotes = store.listNotes(newPid);
    eq(newNotes.length, 2, 'rename 导入应有 2 条新笔记');
    const newN1 = newNotes.find(x => x.summary === n1.summary);
    must(!!newN1, 'rename 后新笔记应保留 summary');
    must(newN1.id !== n1.id, 'rename 应生成新 noteId');
    eqj(newN1.extraAnchors, n1.extraAnchors, 'rename 后 extraAnchors 原样保留');
    eq(newN1.body, n1.body, 'rename 后 body 保留');
    const newN2 = newNotes.find(x => x.id !== newN1.id);
    const newLay = store.getLayout(newPid);
    const newLinks = store.getLinks(newPid);
    eq(newLinks.links.length, 1, 'rename 后 links 应保留 1 条');
    const remap = new Map();
    const oldById = new Map([[n1.id, newN1.id], [n2.id, newN2.id]]);
    eq(newLinks.links[0].from, oldById.get(n1.id), 'links.from 应映射到新 noteId');
    eq(newLinks.links[0].to, oldById.get(n2.id), 'links.to 应映射到新 noteId');
    must(!!newLay.notes[newN1.id] && !!newLay.notes[newN2.id], 'layout.notes 键应映射到新 noteId');
    must(!newLay.notes[n1.id] && !newLay.notes[n2.id], 'layout.notes 不应残留旧 noteId');
    void remap;

    /* 非法 extraAnchors 的包：整包预检 422 零落盘 */
    const entries = readZipEntries(exported.buffer);
    const notePath = 'papers/' + p.id + '/notes/' + n1.id + '.md';
    const parsed = _internalFormat.parseFrontMatter(entries.get(notePath).toString('utf8'));
    const badFront = JSON.parse(JSON.stringify(parsed.front));
    const many = [];
    for (let i = 0; i < 13; i++) many.push({ page: (i % 3) + 1, quote: 'bad extra ' + i });
    badFront.extraAnchors = many;
    const badText = _internalFormat.serializeNote(badFront, parsed.body);
    entries.set(notePath, Buffer.from(badText, 'utf8'));
    const badManifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
    const fc = badManifest.files.find(f => f.path === notePath);
    fc.sha256 = sha256(Buffer.from(badText, 'utf8'));
    fc.bytes = Buffer.byteLength(badText, 'utf8');
    entries.set('manifest.json', Buffer.from(JSON.stringify(badManifest, null, 2) + '\n', 'utf8'));
    const badZip = buildZip(Array.from(entries.entries()).map(([name, data]) => ({ name, data })),
      { date: new Date('2026-12-26T00:00:00.000Z') });
    const root3 = T.tmp('s8-235-bad');
    store.configure({ root: root3 });
    const snapBefore = snapshotDir(root3, { mtime: true });
    await expectThrow(() => runImportZip(store, badZip, { dryRun: false, onConflict: 'skip', actor: 'test' }),
      422, '非法 extraAnchors 包');
    const snapAfter = snapshotDir(root3, { mtime: true });
    must(equalSnapshots(snapBefore, snapAfter, { mtime: true }),
      '非法包预检失败必须零落盘：' + diffSnapshots(snapBefore, snapAfter, { mtime: true }).join(','));
    eq(store.listPapers({}).length, 0, '非法包不得留下论文');
  });

  /* ================= T-236 ================= */
  await ta('T-236 多区域重锚 plan：逐子锚匹配给出状态、页码与候选（纯函数 + 集成）', async () => {
    /* 纯函数：带 items 的唯一命中返回 rects，重复命中给出候选页 */
    const pagesData = [
      { page: 1, text: 'MainAlpha236Sentence lives here', items: [] },
      {
        page: 2,
        text: 'ExtraBeta236Sentence lives here',
        items: [{ str: 'ExtraBeta236Sentence lives here', rect: [0.1, 0.2, 0.7, 0.3] }],
      },
      { page: 3, text: 'DuplicateGamma236Sentence', items: [] },
      { page: 4, text: 'DuplicateGamma236Sentence again', items: [] },
    ];
    const unitNotes = [{
      id: 'pn_236u',
      type: 'anchored',
      anchor: { page: 2, quote: 'MainAlpha236Sentence' },
      extraAnchors: [
        { page: 2, quote: 'ExtraBeta236Sentence' },
        { page: 1, quote: 'DuplicateGamma236Sentence' },
        { page: 3, quote: 'MissingDelta236Sentence here' },
      ],
    }];
    const pu = planReanchor({ notes: unitNotes, newPagesData: pagesData, newPages: 4 });
    const uItem = pu.items.find(x => x.noteId === 'pn_236u');
    must(!!uItem && Array.isArray(uItem.extraPlans), 'plan 行应有 extraPlans 数组');
    eq(uItem.extraPlans.length, 3, 'extraPlans 应与 extraAnchors 一一对应');
    eq(uItem.extraPlans[0].index, 0, 'index=0');
    eq(uItem.extraPlans[0].status, 'remap', '唯一命中子锚应为 remap');
    eq(uItem.extraPlans[0].oldPage, 2, 'oldPage');
    eq(uItem.extraPlans[0].newPage, 2, 'newPage');
    must(Array.isArray(uItem.extraPlans[0].rects) && uItem.extraPlans[0].rects.length === 1,
      '唯一命中子锚应给出 rects');
    eq(uItem.extraPlans[1].status, 'stale', '多处命中子锚应为 stale');
    must(Array.isArray(uItem.extraPlans[1].candidates) &&
      uItem.extraPlans[1].candidates.includes(3) && uItem.extraPlans[1].candidates.includes(4),
      '候选页应含 3、4：' + JSON.stringify(uItem.extraPlans[1]));
    eq(uItem.extraPlans[2].status, 'stale', '缺失子锚应为 stale');
    eq(uItem.hasStaleExtra, true, 'hasStaleExtra=true');
    must(pu.items.length === 1 && pu.summary.total === 1, 'summary.total=1');

    /* 集成：HTTP plan 返回逐子锚状态 */
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { reanchorStagingDir: T.tmp('s8-236-stage') });
      const oldPdf = makeTestPdf(['Old 236 page 1', 'Old 236 page 2', 'Old 236 page 3', 'Old 236 page 4'], { marker: 'old236' });
      const p0 = await createPaperHttp(srv.base, { title: 'Reanchor Plan Multi 236' });
      const p = await uploadPdfHttp(srv.base, p0.id, oldPdf);
      const n = await createNoteHttp(srv.base, p.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'MainAlpha236Sentence' },
        extraAnchors: [
          { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'ExtraBeta236Sentence' },
          { page: 3, quote: 'RemovedGamma236Sentence' },
          { page: 4, quote: 'DuplicateDelta236Sentence' },
        ],
        body: '多区域重锚预检测试236',
      });
      const newPdf = makeTestPdf([
        'New 236 page one MainAlpha236Sentence appears uniquely here',
        'New 236 page two ExtraBeta236Sentence appears uniquely here DuplicateDelta236Sentence appears here',
        'New 236 page three DuplicateDelta236Sentence appears again',
        'New 236 page four filler text',
        'New 236 page five filler text',
      ], { marker: 'new236' });
      const r = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(p.id) + '/reanchor/plan', {
        method: 'POST', raw: newPdf, contentType: 'application/pdf',
      });
      eq(r.status, 200, 'plan 应 200：' + r.status + ' ' + r.text);
      const plan = r.body;
      const item = plan.items.find(x => x.noteId === n.id);
      must(!!item, 'plan items 应含目标笔记');
      must(item.status === 'remap' && item.newPage === 1, '主锚应 remap 到新第 1 页：' + JSON.stringify(item));
      must(Array.isArray(item.extraPlans) && item.extraPlans.length === 3, 'HTTP plan 应含 3 项 extraPlans');
      eq(item.extraPlans[0].status, 'remap', '附加锚 0 唯一命中应 remap');
      eq(item.extraPlans[0].oldPage, 2, '附加锚 0 oldPage=2');
      eq(item.extraPlans[0].newPage, 2, '附加锚 0 新页=2');
      must(Array.isArray(item.extraPlans[0].rects) && item.extraPlans[0].rects.length >= 1,
        '附加锚 0 唯一命中应带 rects：' + JSON.stringify(item.extraPlans[0]));
      eq(item.extraPlans[1].status, 'stale', '附加锚 1 缺失应 stale');
      eq(item.extraPlans[1].oldPage, 3, '附加锚 1 oldPage=3');
      eq(item.extraPlans[1].newPage, 3, '附加锚 1 stale newPage clamp 保留旧页 3');
      eq(item.extraPlans[2].status, 'stale', '附加锚 2 多处命中应 stale');
      must(Array.isArray(item.candidates || item.extraPlans[2].candidates),
        '多处命中应给出候选列表');
      const cand = item.extraPlans[2].candidates || item.candidates;
      must(cand.includes(2) && cand.includes(3), '候选页应含 2 与 3：' + JSON.stringify(cand));
      eq(item.hasStaleExtra, true, 'hasStaleExtra 应为 true');
    } finally {
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-237 ================= */
  await ta('T-237 多区域重锚 commit：子锚 remap/stale/override、stale 标记与子锚指纹不符拒绝零改动（集成）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { reanchorStagingDir: T.tmp('s8-237-stage') });
      const api = '/api/paper-library';
      /* ---------- A：无 override 的 commit（remap + 子锚 stale 保留 quote 去 rects clamp） ---------- */
      const oldA = makeTestPdf(['OldA 237 page 1', 'OldA 237 page 2', 'OldA 237 page 3', 'OldA 237 page 4'], { marker: 'oldA237' });
      const p0A = await createPaperHttp(srv.base, { title: 'Reanchor Commit A 237' });
      const pA = await uploadPdfHttp(srv.base, p0A.id, oldA);
      const nA = await createNoteHttp(srv.base, pA.id, {
        anchor: { page: 2, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'MainA237DeltaSentence' },
        extraAnchors: [
          { page: 3, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'KeepA237EpsilonSentence' },
          { page: 4, rects: [[0.3, 0.3, 0.6, 0.4]], quote: 'MissA237ZetaSentence' },
        ],
        body: 'A 笔记237',
      });
      const newA = makeTestPdf([
        'NewA 237 page one MainA237DeltaSentence appears uniquely here',
        'NewA 237 page two KeepA237EpsilonSentence appears uniquely here',
        'NewA 237 page three filler only',
      ], { marker: 'newA237' });
      const planAR = await req(srv.base, api + '/papers/' + encodeURIComponent(pA.id) + '/reanchor/plan', {
        method: 'POST', raw: newA, contentType: 'application/pdf',
      });
      eq(planAR.status, 200, 'A plan 应 200：' + planAR.status + ' ' + planAR.text);
      const planA = planAR.body;
      const itemA = planA.items.find(x => x.noteId === nA.id);
      must(itemA.extraPlans[0].status === 'remap' && itemA.extraPlans[0].newPage === 2,
        'A 子锚 0 应 remap 新第 2 页');
      must(itemA.extraPlans[1].status === 'stale' && itemA.extraPlans[1].newPage === 3,
        'A 子锚 1 应 stale 且 clamp 到第 3 页：' + JSON.stringify(itemA.extraPlans[1]));
      const commitAR = await req(srv.base, api + '/papers/' + encodeURIComponent(pA.id) + '/reanchor/commit', {
        method: 'POST', json: { token: planA.token, baseUpdatedAt: planA.baseUpdatedAt, confirm: true },
      });
      eq(commitAR.status, 200, 'A commit 应 200：' + commitAR.status + ' ' + commitAR.text);
      eq(commitAR.body.paper.pdf.id, planA.newPdfId, 'A paper.pdf.id 应更新为新 PDF');
      const cA = await getNoteHttp(srv.base, nA.id);
      eq(cA.pdfId, planA.newPdfId, 'A 笔记 pdfId 应更新');
      eq(cA.anchor.page, 1, 'A 主锚应 remap 到新第 1 页');
      must(Array.isArray(cA.anchor.rects) && cA.anchor.rects.length >= 1, 'A 主锚 rects 应更新');
      eq(cA.anchor.quote, 'MainA237DeltaSentence', 'A 主锚 quote 保留');
      eq(cA.extraAnchors.length, 2, 'A 未命中的子锚不得删除，仍应保留 2 项');
      eq(cA.extraAnchors[0].page, 2, 'A 子锚 0 应更新页码为 2');
      must(Array.isArray(cA.extraAnchors[0].rects) && cA.extraAnchors[0].rects.length >= 1,
        'A 子锚 0 应更新 rects');
      eq(cA.extraAnchors[0].quote, 'KeepA237EpsilonSentence', 'A 子锚 0 quote 保留');
      eq(cA.extraAnchors[1].page, 3, 'A 子锚 1 页码应 clamp 到新页数 3');
      eq('rects' in cA.extraAnchors[1], false, 'A 子锚 1 stale 后应删除 rects');
      eq(cA.extraAnchors[1].quote, 'MissA237ZetaSentence', 'A 子锚 1 stale 后应原样保留 quote');
      eq(cA.stale, true, 'A 存在 stale 子锚，笔记应标 stale:true');
      must(typeof cA.staleReason === 'string' && cA.staleReason.includes('附加锚点'),
        'A staleReason 应说明部分附加锚点待核对：' + cA.staleReason);

      /* ---------- B：override 子锚页码，全部命中则 stale 清除 ---------- */
      const oldB = makeTestPdf(['OldB page1', 'OldB page2', 'OldB page3'], { marker: 'oldB237' });
      const p0B = await createPaperHttp(srv.base, { title: 'Reanchor Commit B 237' });
      const pB = await uploadPdfHttp(srv.base, p0B.id, oldB);
      const nB = await createNoteHttp(srv.base, pB.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'MainB237AlphaSentence' },
        extraAnchors: [
          { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'OverlapB237BetaSentence' },
          { page: 3, rects: [[0.3, 0.3, 0.6, 0.4]], quote: 'UniqueB237GammaSentence' },
        ],
        body: 'B 笔记237',
      });
      const newB = makeTestPdf([
        'NewB 237 page one MainB237AlphaSentence and OverlapB237BetaSentence',
        'NewB 237 page two OverlapB237BetaSentence only',
        'NewB 237 page three UniqueB237GammaSentence here',
      ], { marker: 'newB237' });
      const planBR = await req(srv.base, api + '/papers/' + encodeURIComponent(pB.id) + '/reanchor/plan', {
        method: 'POST', raw: newB, contentType: 'application/pdf',
      });
      eq(planBR.status, 200, 'B plan 应 200：' + planBR.status + ' ' + planBR.text);
      const planB = planBR.body;
      const itemB = planB.items.find(x => x.noteId === nB.id);
      eq(itemB.extraPlans[0].status, 'stale', 'B 子锚 0 多处命中应 stale');
      must(Array.isArray(itemB.extraPlans[0].candidates) &&
        itemB.extraPlans[0].candidates.includes(1) && itemB.extraPlans[0].candidates.includes(2),
        'B 子锚 0 候选应含 1、2');
      eq(itemB.extraPlans[1].status, 'remap', 'B 子锚 1 应 remap');
      const commitBR = await req(srv.base, api + '/papers/' + encodeURIComponent(pB.id) + '/reanchor/commit', {
        method: 'POST',
        json: {
          token: planB.token, baseUpdatedAt: planB.baseUpdatedAt, confirm: true,
          overrides: { [nB.id]: { extra: { '0': 2 } } },
        },
      });
      eq(commitBR.status, 200, 'B commit 应 200：' + commitBR.status + ' ' + commitBR.text);
      const cB = await getNoteHttp(srv.base, nB.id);
      eq(cB.extraAnchors.length, 2, 'B 子锚数保持 2');
      eq(cB.extraAnchors[0].page, 2, 'B 子锚 0 按 override 页码落定');
      must(Array.isArray(cB.extraAnchors[0].rects) && cB.extraAnchors[0].rects.length >= 1,
        'B 子锚 0 override 指定页命中 quote 后应带 rects');
      eq(cB.extraAnchors[0].quote, 'OverlapB237BetaSentence', 'B 子锚 0 quote 保留');
      eq(cB.extraAnchors[1].page, 3, 'B 子锚 1 remap 到第 3 页');
      eq(cB.stale, undefined, 'B 全部命中后不应标 stale');
      eq('staleReason' in cB, false, 'B 不应有 staleReason');

      /* ---------- C：plan 后增删 extraAnchors → commit 指纹不符整事务拒绝且零改动 ---------- */
      const oldC = makeTestPdf(['OldC page1', 'OldC page2'], { marker: 'oldC237' });
      const p0C = await createPaperHttp(srv.base, { title: 'Reanchor Commit C 237' });
      const pC = await uploadPdfHttp(srv.base, p0C.id, oldC);
      const nC = await createNoteHttp(srv.base, pC.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'MainC237AlphaSentence' },
        extraAnchors: [{ page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'ExtraC237BetaSentence' }],
        body: 'C 笔记237',
      });
      const newC = makeTestPdf([
        'NewC 237 page one MainC237AlphaSentence here',
        'NewC 237 page two ExtraC237BetaSentence here',
      ], { marker: 'newC237' });
      const planCR = await req(srv.base, api + '/papers/' + encodeURIComponent(pC.id) + '/reanchor/plan', {
        method: 'POST', raw: newC, contentType: 'application/pdf',
      });
      eq(planCR.status, 200, 'C plan 应 200：' + planCR.status + ' ' + planCR.text);
      const planC = planCR.body;
      const beforePatch = await getNoteHttp(srv.base, nC.id);
      const patchR = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(nC.id), {
        method: 'PATCH',
        json: {
          extraAnchors: [
            ...beforePatch.extraAnchors,
            { page: 1, rects: [[0.5, 0.5, 0.8, 0.6]], quote: 'AddedC237GammaSentence' },
          ],
          baseUpdatedAt: beforePatch.updatedAt, baseContentHash: beforePatch.contentHash,
        },
      });
      eq(patchR.status, 200, 'C 外部修改 extraAnchors 应 200：' + patchR.status + ' ' + patchR.text);
      const snapBefore = snapshotDir(srv.root, { mtime: true });
      const commitCR = await req(srv.base, api + '/papers/' + encodeURIComponent(pC.id) + '/reanchor/commit', {
        method: 'POST', json: { token: planC.token, baseUpdatedAt: planC.baseUpdatedAt, confirm: true },
      });
      must(commitCR.status === 409 || commitCR.status === 422,
        'C 子锚数量指纹不符 commit 应拒绝 409/422，实得 ' + commitCR.status + ' ' + commitCR.text);
      must(/reanchor_notes_changed/.test(commitCR.text), '拒绝错误码应为 reanchor_notes_changed');
      const snapAfter = snapshotDir(srv.root, { mtime: true });
      must(equalSnapshots(snapBefore, snapAfter, { mtime: true }),
        'C 指纹不符拒绝后磁盘必须零改动：' + diffSnapshots(snapBefore, snapAfter, { mtime: true }).join(','));
      const pCNow = await req(srv.base, api + '/papers/' + encodeURIComponent(pC.id));
      eq(pCNow.body.paper.pdf.id, beforePatch.pdfId, 'C 论文 pdf.id 应保持旧值');
      eq(pCNow.body.notes[0].extraAnchors.length, 2, 'C 外部新增的 extraAnchors 应保持 2 项');
    } finally {
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-238 ================= */
  await ta('T-238 画布与阅读器多区域高亮展开：全区域同 id 高亮、角标唯一、主箭头 1 条（DOM 桩）', async () => {
    const p = makeReadyPaper('p_238', 'Multi Anchor 238', 3);
    const note = makeMultiNote(p.id, 'pn_238a', [1, 2, 3], { summary: '摘要238' });
    const note2 = makeMultiNote(p.id, 'pn_238b', [2, 1], {
      mainPage: 2, summary: '第二条238',
    });
    note2.extraAnchors = [{ page: 1, rects: [[0.2, 0.2, 0.4, 0.3]], quote: 'extra for b 238' }];
    eq(noteAnchors(note).length, 3, 'noteAnchors 应展开 1 主 + 2 附加');
    eq(regionCount(note), 3, 'regionCount=3');
    eq(noteAnchors({ type: 'paper-summary', anchor: null }).length, 0, '总笔记无区域');
    eq(noteAnchors({ anchor: { page: 1 }, extraAnchors: [{ page: 0 }, { page: 'bad' }, null] }).length, 1,
      '非法附加锚应在展开时过滤');

    /* 顺序只看主锚：pn_238b 主锚第 2 页，pn_238a 主锚第 1 页 → a 在 b 前（附加锚页码不影响） */
    const order = computeNoteOrder([note2, note]);
    eq(order.ids, ['pn_238a', 'pn_238b'], 'computeNoteOrder 应按主锚排序，不受附加锚页码影响');
    eq(order.byId.get('pn_238a'), 1, '#1 给主锚在前的笔记');
    eq(order.byId.get('pn_238b'), 2, '#2 给主锚在后的笔记');

    /* reader-page applyAnchors：3 项覆盖全部页、同 id、仅主区域带 badge */
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const pdf = makeFakePdfFactory();
      const fetchImpl = function (url) {
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [note, note2] }));
        if (String(url).indexOf('/api/paper-library/papers/') === 0)
          return Promise.resolve(mkRes({ paper: p, notes: [note, note2] }));
        return Promise.resolve(mkRes({}));
      };
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=' + p.id, win: b.win, doc: b.doc,
        fetchImpl: fetchImpl, channel: makeIdleChannel(), pdfFactory: pdf,
        toastFn: function () {}, now: clock.now,
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain(6);
        const aItems = pdf.state.anchors.filter(x => x.id === note.id);
        eq(aItems.length, 3, '多区域笔记应传 3 个锚点给 setAnchors');
        eqj(aItems.map(x => x.page), [1, 2, 3], '展开项应覆盖主锚与附加锚全部页');
        eq(aItems.filter(x => x.badge === '#1').length, 1, '带 badge 的项只有主区域 1 项');
        eq(aItems[0].badge, '#1', '主区域 badge 应为 #1');
        eq(aItems[1].badge, '', '附加区域 badge 应为空串');
        eq(aItems[2].badge, '', '附加区域 badge 应为空串');
        eq(aItems[1].label, '附加锚点 第2 页', '附加区域 label 应标注附加锚点');
        eq(pdf.state.anchors.filter(x => x.id === note2.id).length, 2, '第二条笔记应展开 2 项');
        /* hover 通过 id 同组作用于所有区域 */
        eq(aItems.every(x => x.hover === false), true, '初始 hover 应为 false');
      } finally {
        try { ctl.destroy(); } catch (_) {}
      }
    });

    /* paper-library：卡片头部区域数 + drawArrows 只为打开卡片画 1 条主锚路径 */
    const fetchImpl238 = makeFakePaperFetch(p, [note], {
      notes: { [note.id]: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } },
    });
    const rafQueue = [];
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/paper-library.js?slice8-t238=' + Date.now());
      try {
        mod.openReader(p.id);
        await waitFor(function () {
          const ov = findOverlay(b);
          if (!ov) return false;
          const layer = ov.querySelector('#plrStickyLayer');
          return layer._children.some(c => c.dataset && c.dataset.note === note.id);
        }, 3000, 20);
        const ov = findOverlay(b);
        const card = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === note.id);
        must(/第 1 页 · 3处/.test(card._html || ''), '卡片头部应显示主锚页与区域数「3处」：' + card._html);
        /* 等待 createPdfReader 异步降级后，画 1 条主箭头 */
        const bodyEl = ov.querySelector('#plrBody');
        bodyEl.getBoundingClientRect = function () {
          return { left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 };
        };
        const layer = ov.querySelector('#plrStickyLayer');
        ov.querySelectorAll = function (sel) {
          if (sel === '.plr-sticky') return layer._children.slice();
          return [];
        };
        const svg = ov.querySelector('#plrArrows');
        for (let i = 0; i < 30; i++) {
          await tick();
          if (rafQueue.length) {
            const fns = rafQueue.splice(0);
            for (const fn of fns) { try { fn(); } catch (_) {} }
          }
          if (/plr-arrow-line/.test(svg._html || '')) break;
          await sleep(10);
        }
        must(/plr-arrow-line/.test(svg._html || ''), 'drawArrows 应为打开卡片画箭头：' + svg._html);
        const lines = (svg._html.match(/class="plr-arrow-line"/g) || []);
        eq(lines.length, 1, '一张含 2 个附加锚的打开笔记只应画 1 条主箭头');
        must(svg._html.includes('data-note-id="' + note.id + '"'), '箭头应指向该笔记主锚 id');
        /* drawArrows 只调用一次主锚点：卡片多区域不额外画路径 */
        eq((svg._html.match(/plr-arrow-hit/g) || []).length, 1, '命中层也仅 1 条（一条箭头）');
      } finally {
        try { await mod.closeReader(); } catch (_) {}
        await drain(3);
      }
    }, {
      fetch: fetchImpl238,
      requestAnimationFrame: function (fn) { rafQueue.push(fn); return rafQueue.length; },
      cancelAnimationFrame: function () {},
    });
  });

  /* ================= T-239 ================= */
  await ta('T-239 纸团区域数与附加区域 chips 跳转、跨窗 goto-anchor/hover-anchor 白名单不破（DOM 桩）', async () => {
    const p = makeReadyPaper('p_239', 'Multi Anchor 239', 3);
    const note = makeMultiNote(p.id, 'pn_239a', [1, 2, 3], { summary: '摘要239' });
    note.extraAnchors[0].quote = '附加区域第一条239';
    note.extraAnchors[1].quote = '附加区域第二条239';
    eq(liveChannel.LIVE_MESSAGE_TYPES.length, 11, '实时消息仍 11 种');
    eqj(liveChannel.LIVE_MESSAGE_TYPES, [
      'ping', 'bye', 'reader-hello', 'open-canvas', 'canvas-open', 'canvas-closed',
      'view-state', 'selection-ready', 'goto-anchor', 'hover-anchor', 'notes-changed',
    ], '实时消息白名单不得改动');

    /* A) canvas-remote：卡片头部与 chips 点击发 goto-anchor（payload 键严格白名单） */
    const fetchImplA = makeFakePaperFetch(p, [note], {
      notes: { [note.id]: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } },
    });
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(1000);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?slice8-t239=' + Date.now());
      const bridge = mod.installReaderBridge({
        BroadcastChannel: bus.BroadcastChannel,
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        eq(mod.openReader(p.id, null, { mode: 'canvas-remote' }), true, 'canvas-remote 应打开');
        await waitFor(function () {
          const ov = findOverlay(b);
          if (!ov) return false;
          const layer = ov.querySelector('#plrStickyLayer');
          return layer._children.some(c => c.dataset && c.dataset.note === note.id);
        }, 3000, 20);
        const ov = findOverlay(b);
        const layer = ov.querySelector('#plrStickyLayer');
        const card = layer._children.find(c => c.dataset.note === note.id);
        must(/第 1 页 · 3处/.test(card._html || ''), '头部应显示「第 1 页 · 3处」');
        const chipsHtml = card._html || '';
        eq((chipsHtml.match(/class="plr-extra-chip"/g) || []).length, 2, '应为 2 个附加区域渲染 chips');
        must(/data-extra-idx="0"[^>]*>第 2 页/.test(chipsHtml), 'chip 0 应显示第 2 页：' + chipsHtml);
        must(/data-extra-idx="1"[^>]*>第 3 页/.test(chipsHtml), 'chip 1 应显示第 3 页');
        eq(walkEls(ov).filter(el => /plr-ball/.test(el.className || '')).length, 0,
          'canvas-remote 模式画布侧不建本地纸团');
        bus.reset();
        const chip0 = card.querySelector('.plr-extra-chip[data-extra-idx="0"]');
        must(!!chip0 && typeof chip0.onclick === 'function', 'chip 0 应绑定点击回调');
        chip0.onclick({ stopPropagation: function () {} });
        await drain(2);
        const gos = bus.log.map(x => x.data).filter(d => d && d.type === 'goto-anchor');
        eq(gos.length, 1, '点击 chip 应发 1 条 goto-anchor');
        const gMsg = gos[0];
        eq(gMsg.paperId, p.id, 'goto-anchor paperId');
        eq(gMsg.from, mod.getRemoteState().canvasInstanceId, 'goto-anchor from 应是画布实例');
        eqj(Object.keys(gMsg.payload).sort(), ['noteId', 'page', 'quote', 'rects'].sort(),
          'goto-anchor payload 键仅 noteId,page,rects,quote');
        eq(gMsg.payload.noteId, note.id, 'goto-anchor noteId 为该多区域笔记');
        eq(gMsg.payload.page, 2, 'chip 0 跳第 2 页（附加区域）');
        eqj(gMsg.payload.rects, note.extraAnchors[0].rects, 'chip 0 携带该附加区域 rects');
        eq(gMsg.payload.quote, note.extraAnchors[0].quote, 'chip 0 携带该附加区域 quote');
      } finally {
        try { bridge.destroy(); } catch (_) {}
        try { await mod.closeReader(); } catch (_) {}
        await drain(3);
      }
    }, { fetch: fetchImplA });

    /* B) 内嵌：chip 点击调用 pdfReader.scrollToAnchor 带该附加区域坐标；真实 pdf-reader 滚到第 3 页 */
    const libSrc = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    must(/pdfReader\.scrollToAnchor\(Object\.assign\(\{\}, target, \{ id: note\.id \}\), \{ flashMs: 1200 \}\)/.test(libSrc),
      '内嵌 chip 点击应调 pdfReader.scrollToAnchor(target + note.id, {flashMs:1200})');
    must(/var extras = Array\.isArray\(note\.extraAnchors\) \? note\.extraAnchors : \[\];/.test(libSrc),
      'chip 点击应按 data-extra-idx 取 note.extraAnchors 对应项');
    await withFakeBrowser(async (b) => {
      const pdfMod = await import('../src/pdf-reader.js?slice8-t239-scroll=' + Date.now());
      patchPdfDom(b);
      const container = b.doc.createElement('div');
      container.clientWidth = 424;
      container.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
      const realReader = pdfMod.createPdfReader({
        container: container, url: '/api/paper-library/pdfs/' + p.pdf.id,
        headers: {}, pdfjsLib: makeFakePdfjs({ numPages: 3 }),
      });
      try {
        await waitFor(function () {
          const got = boxesOf(container);
          return got.boxes.length === 3 && got.boxes[0].dataset.rendered === '1';
        }, 4000, 20);
        realReader.setAnchors([
          { id: note.id, page: 1, rects: note.anchor.rects, active: false, hover: false, label: '第 1 页', badge: '#1' },
          { id: note.id, page: 2, rects: note.extraAnchors[0].rects, active: false, hover: false, label: '附加锚点 第2 页', badge: '' },
          { id: note.id, page: 3, rects: note.extraAnchors[1].rects, active: false, hover: false, label: '附加锚点 第3 页', badge: '' },
        ]);
        const ok = realReader.scrollToAnchor(Object.assign({}, note.extraAnchors[1], { id: note.id }), { flashMs: 1200 });
        eq(ok, true, 'scrollToAnchor 到附加区域第 3 页应成功');
        eq(realReader.getCurrentPage(), 3, '阅读器当前页应切到第 3 页');
      } finally {
        try { realReader.destroy(); } catch (_) {}
        await drain(3);
      }
    });

    /* C) reader-page：多区域纸团标题含（共 N 处）；hover-anchor 使该笔记所有区域高亮 */
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(2000);
      const bus = makeFakeBus();
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const pdf = makeFakePdfFactory();
      const fetchImpl = function (url) {
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [note] }));
        return Promise.resolve(mkRes({ paper: p, notes: [note] }));
      };
      const cfg = {
        root: root, search: '?paper=' + p.id, win: b.win, doc: b.doc,
        fetchImpl: fetchImpl, pdfFactory: pdf,
        toastFn: function () {}, now: clock.now,
        setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        BroadcastChannel: bus.BroadcastChannel, instanceId: 'inst_reader8hover01',
      };
      const ctl = readerPage.createReaderPageController(cfg);
      let sender = null;
      try {
        await ctl.start();
        await drain(6);
        const selfId = ctl.getState().selfId;
        must(typeof selfId === 'string' && selfId.length > 0, '阅读器应有 selfId');
        const balls = findByClass(root, 'rdr-ball');
        eq(balls.length, 1, '多区域笔记在阅读器仍只有一个纸团');
        must(String(balls[0].title || '').includes('（共 3 处）'), '纸团 title 应含（共 3 处）：' + balls[0].title);
        eq(pdf.state.anchors.filter(x => x.id === note.id).length, 3, '初始应传 3 处锚点');
        sender = liveChannel.createLiveChannel({
          instanceId: 'inst_canvas8hover01',
          BroadcastChannel: bus.BroadcastChannel,
          now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        });
        sender.start({ onMessage: function () {} });
        eq(sender.send('hover-anchor', p.id, selfId, { noteId: note.id, on: true }), true, '应发送 hover-anchor');
        await drain(4);
        const hovered = pdf.state.anchors.filter(x => x.id === note.id);
        eq(hovered.length, 3, 'hover 后仍应有 3 处锚点');
        eq(hovered.every(x => x.hover === true), true, 'hover-anchor 应让该笔记所有区域同时高亮');
        eq(sender.send('hover-anchor', p.id, selfId, { noteId: note.id, on: false }), true, '应发送取消 hover');
        await drain(4);
        eq(pdf.state.anchors.every(x => x.hover === false), true, '取消 hover 后全部区域熄灭');
        /* goto-anchor 携带附加区域目标：落到第 3 页并闪该区域 */
        eq(sender.send('goto-anchor', p.id, selfId, {
          noteId: note.id, page: 3, rects: note.extraAnchors[1].rects, quote: note.extraAnchors[1].quote,
        }), true, '应发送 goto-anchor');
        await drain(4);
        eq(pdf.state.goToAnchor.length, 1, '阅读器应调用 goToAnchor 一次');
        eq(pdf.state.goToAnchor[0].page, 3, 'goto-anchor 应定位到附加区域第 3 页');
        eq(pdf.state.goToAnchor[0].noteId, note.id, 'goto-anchor 仍带同一 noteId');
      } finally {
        try { if (sender) sender.close(); } catch (_) {}
        try { ctl.destroy(); } catch (_) {}
        await drain(3);
      }
    });
  });

  /* ================= T-240 ================= */
  await ta('T-240 多区域累积器纯函数：去重、设为主区域、移除与跨页分次提示（纯函数）', async () => {
    const a1 = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: '区域一 quote' };
    const a2 = { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: '区域二 quote' };
    const a3 = { page: 3, rects: [[0.3, 0.3, 0.6, 0.4]], quote: '区域三 quote' };
    const empty = { anchor: null, extraAnchors: [] };
    let r = addRegionToDraft(empty, a1);
    eq(r.added, true, '空 draft 加入区域应成功');
    eq(r.draft.anchor.page, 1, '空 draft 首个区域应设为主锚');
    eqj(r.draft.extraAnchors, [], '首个区域不应进附加');
    eq(empty.anchor, null, '不可变更新：原 draft 不变');
    r = addRegionToDraft(r.draft, a2);
    eq(r.added, true, '第二个区域加入应成功');
    eq(r.draft.anchor.page, 1, '主锚不变');
    eq(r.draft.extraAnchors.length, 1, '第二个区域进入 extraAnchors');
    eq(r.draft.extraAnchors[0].page, 2, 'extra[0].page=2');

    /* 与主锚重复（空白规范化后相同）→ unchanged + duplicate */
    const dupMain = { page: 1, rects: [[0.9, 0.9, 0.95, 0.95]], quote: '  区域一   quote ' };
    const before = JSON.stringify(r.draft);
    const dupRes = addRegionToDraft(r.draft, dupMain);
    eq(dupRes.added, false, '与主锚重复应 added:false');
    eq(dupRes.reason, 'duplicate', 'reason 应为 duplicate');
    eq(JSON.stringify(dupRes.draft), before, '重复时 draft 应 unchanged');
    /* 与附加锚重复 */
    const dupExtra = { page: 2, quote: '区域二\t quote' };
    const dupRes2 = addRegionToDraft(r.draft, dupExtra);
    eq(dupRes2.added, false, '与附加锚重复应 added:false');
    eq(dupRes2.reason, 'duplicate');
    /* 非法页码 */
    const inv = addRegionToDraft(r.draft, { page: 0, quote: 'bad' });
    eq(inv.added, false, 'page=0 应 invalid');
    eq(inv.reason, 'invalid');
    eq(addRegionToDraft(r.draft, { page: 1.5, quote: 'bad' }).reason, 'invalid', '非整数页应 invalid');

    /* 13 个附加区域上限 */
    let full = { anchor: a1, extraAnchors: [] };
    for (let i = 0; i < 12; i++) {
      const rr = addRegionToDraft(full, { page: i + 2, quote: '区域上限 ' + i });
      eq(rr.added, true, '第 ' + (i + 1) + ' 个附加应可加入');
      full = rr.draft;
    }
    eq(full.extraAnchors.length, 12, '最多 12 个附加区域');
    const over = addRegionToDraft(full, { page: 99, quote: '超出上限' });
    eq(over.added, false, '第 13 个附加应被拒');
    eq(over.reason, 'limit', '超限 reason 应为 limit');
    eq(over.draft.extraAnchors.length, 12, '超限 draft 不变');

    /* 设为主区域：原主锚落入额外下标位置 */
    r = addRegionToDraft(r.draft, a3);
    eq(r.draft.extraAnchors.length, 2);
    const promoted = promoteExtraToMain(r.draft, 1);
    eq(promoted.anchor.page, 3, 'extra[1] 应升为主锚');
    eq(promoted.extraAnchors.length, 2, '附加数量不变');
    eq(promoted.extraAnchors[1].page, 1, '原主锚应落到被提升项的下标位置');
    eq(promoted.extraAnchors[0].page, 2, '其余附加顺序保持');
    eq(r.draft.anchor.page, 1, '不可变：原 draft 不变');
    eqj(promoteExtraToMain(r.draft, 99), r.draft, '越界 promote 应返回原 draft 不变');

    /* 移除附加 */
    const rmExtra = removeRegionFromDraft(r.draft, 0, false);
    eq(rmExtra.draft.anchor.page, 1, '移除附加不应换主锚');
    eq(rmExtra.draft.extraAnchors.length, 1, '移除一个附加后剩 1');
    eq(rmExtra.draft.extraAnchors[0].page, 3, '保留另一个附加');
    /* 移除主锚：extras 非空 → extra[0] 提为主锚，不允许主锚为 null */
    const rmMain = removeRegionFromDraft(r.draft, -1, true);
    eq(rmMain.draft.anchor.page, 2, '移除主锚后 extra[0] 应成为新主锚');
    eq(rmMain.draft.extraAnchors.length, 1, '被提升项移出附加');
    eq(rmMain.draft.extraAnchors[0].page, 3, '其余附加保留');
    must(rmMain.draft.anchor != null, 'anchored 笔记主锚不得为 null');
    /* 移除唯一区域：返回 empty 供调用方提示 */
    const onlyMain = { anchor: a1, extraAnchors: [] };
    const rmLast = removeRegionFromDraft(onlyMain, -1, true);
    eq(rmLast.draft, null, '无剩余区域应返回 draft:null');
    eq(rmLast.empty, true, '应标 empty:true');

    /* 跨页拒绝提示：保留原 message 但 UI 提示文案包含「分次」 */
    const pdfReaderSrc = fs.readFileSync(new URL('../src/pdf-reader.js', import.meta.url), 'utf8');
    const libSrc = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    must(/notifySelectionRejected\('cross_page'/.test(pdfReaderSrc), '跨页拒绝应保留 code cross_page');
    must(libSrc.includes('跨页笔记可分次划词加入同一笔记'), 'toast/对话框提示应补「可分次划词加入同一笔记」');
    must(libSrc.includes('跨页笔记可分多次划词累积区域'), '新建对话框静态提示应含「可分多次划词累积区域」');
  });

  /* ================= T-241 ================= */
  await ta('T-241 笔记规则纯模块：NR-01 至 NR-07 合规与违规判定矩阵（纯函数）', async () => {
    eq(NOTE_RULES_VERSION, 'LXP_NOTE_RULES_V1', '规则版本');
    for (const needle of ['\\tag{N1}', '\\tag{n}', '非挂载点', '摘要', 'extraAnchors', 'trust:false', '$$', 'NR-04']) {
      must(NOTE_RULES_TEXT.includes(needle), 'NOTE_RULES_TEXT 应含：' + needle);
    }
    for (const needle of ['# ', '> **摘要**：', '\\tag{N1}']) {
      must(NOTE_TEMPLATE.includes(needle), 'NOTE_TEMPLATE 应含：' + needle);
    }
    for (const forbidden of ['## 原文依据', '## 符号约定', '## 推导与说明']) {
      must(!NOTE_TEMPLATE.includes(forbidden), '极简推荐模板不应再含固定小节：' + forbidden);
    }
    const good = compliantNoteParts();
    const anchor = { page: 1, quote: '式 (5) 原文' };
    const baseRes = validateAiNoteBody({ body: good.body, summary: good.summary, anchor: anchor });
    eq(baseRes.ok, true, '合规样例应通过：' + JSON.stringify(baseRes.violations));
    eqj(baseRes.violations, [], '合规样例 violations 应为空');
    eq(baseRes.ruleVersion, 'LXP_NOTE_RULES_V1', 'ruleVersion');

    function hasRule(res, id) {
      const hits = res.violations.filter(v => v.ruleId === id);
      must(hits.length >= 1, '应命中 ' + id + '：' + JSON.stringify(res.violations));
      eq(hits.length, 1, '同一 ruleId 最多出现一次：' + JSON.stringify(res.violations));
      must(typeof hits[0].message === 'string' && hits[0].message.length > 0, id + ' message 非空');
      return hits[0];
    }
    /* NR-01 缺标题 / 占位标题 */
    let res = validateAiNoteBody({
      body: good.body.replace(/^# .*\n\n?/, ''), summary: good.summary, anchor: anchor,
    });
    eq(res.ok, false);
    hasRule(res, 'NR-01');
    res = validateAiNoteBody({
      body: '# 测试\n' + good.body.replace(/^# .*\n\n?/, ''), summary: good.summary, anchor: anchor,
    });
    hasRule(res, 'NR-01');
    /* NR-02 短摘要（且正文无摘要块） */
    res = validateAiNoteBody({
      body: good.body.replace(/^> \*\*摘要\*\*：.*\n\n?/m, ''),
      summary: '太短', anchor: anchor,
    });
    eq(res.ok, false);
    hasRule(res, 'NR-02');
    /* 有合规摘要块时 summary 缺省应通过 NR-02 */
    res = validateAiNoteBody({ body: good.body, anchor: anchor });
    eq(res.ok, true, '正文含 15 字以上摘要块时 summary 缺省应通过：' + JSON.stringify(res.violations));
    /* NR-02 回归：## 摘要 后紧跟首段（无空行）与 CRLF 均应通过，\s 不得吃掉换行 */
    const summaryNoBlank = [
      '# 标题足够长',
      '',
      '## 摘要',
      '这是一段足够长的摘要文字内容超过十五个字用于测试。',
      '',
      '## 原文依据',
      '- 主锚点：第 1 页，短引文说明足够长',
      '',
      '## 推导与说明',
      '正文',
    ].join('\n');
    res = validateAiNoteBody({ body: summaryNoBlank, anchor: anchor });
    eq(res.ok, true, '## 摘要 后无空行紧跟首段应通过 NR-02：' + JSON.stringify(res.violations));
    res = validateAiNoteBody({ body: summaryNoBlank.replace(/\n/g, '\r\n'), anchor: anchor });
    eq(res.ok, true, '## 摘要 后无空行 CRLF 版本应通过 NR-02：' + JSON.stringify(res.violations));
    /* NR-03 停用：无原文依据、无符号约定小节的极简正文直接通过且不产生 NR-03（2026-12-28 用户修订） */
    res = validateAiNoteBody({
      body: good.body, summary: good.summary, anchor: anchor,
    });
    eq(res.ok, true, '无原文依据/符号约定的极简正文应通过：' + JSON.stringify(res.violations));
    must(!res.violations.some(v => v.ruleId === 'NR-03'), 'NR-03 停用后不得产生 NR-03 违规');
    /* 旧格式兼容：仍带 ## 原文依据 / ## 符号约定 的历史笔记修改后照常通过 */
    res = validateAiNoteBody({
      body: good.body + '\n\n## 原文依据\n- 主锚点：第 1 页，式 (5)。\n\n## 符号约定\n\n| 符号 | 含义 |\n|---|---|\n| $a$ | 系数 |\n',
      summary: good.summary, anchor: anchor,
    });
    eq(res.ok, true, '保留旧原文依据/符号约定小节的笔记应向后兼容：' + JSON.stringify(res.violations));
    /* NR-04 公式块无式号 */
    res = validateAiNoteBody({
      body: good.body.replace('x = y + z\n\\tag{N1}', 'x = y + z'),
      summary: good.summary, anchor: anchor,
    });
    hasRule(res, 'NR-04');
    /* NR-04 非挂载点原式不在主锚 quote 且正文（公式块外）未随文引用「式 (7)」 */
    const bodyTag7 = good.body.replace('B_{im}(a) = \\sum_{\\ell=1}^{N} a_{\\ell} T_{im\\ell}\n\\tag{5}',
      'B_{im}(a) = \\sum_{\\ell=1}^{N} a_{\\ell} T_{im\\ell}\n\\tag{7}');
    res = validateAiNoteBody({
      body: bodyTag7, summary: good.summary, anchor: anchor,
    });
    const nr4 = hasRule(res, 'NR-04');
    must(/式 \(7\)/.test(nr4.message) && /随文|出处/.test(nr4.message) && !/原文依据/.test(nr4.message),
      '非挂载点原式提示应引导随文标出处而非原文依据：' + nr4.message);
    /* NR-04 随文补「式 (7)（第 X 页）」后无需原文依据小节即通过 */
    res = validateAiNoteBody({
      body: bodyTag7 + '\n\n补充对照见式 (7)（第 3 页）。', summary: good.summary, anchor: anchor,
    });
    eq(res.ok, true, '随文引用式 (7) 后应通过 NR-04：' + JSON.stringify(res.violations));
    /* NR-05 论文式号格式非法 / N 号跳号 / N 号重复 / 自建无 N 前缀混排 */
    for (const badTag of ['foo', '']) {
      res = validateAiNoteBody({
        body: good.body + '\n$$\na=b\n\\tag{' + badTag + '}\n$$',
        summary: good.summary, anchor: anchor,
      });
      hasRule(res, 'NR-05');
    }
    res = validateAiNoteBody({
      body: good.body.replace('\\tag{N1}', '\\tag{N3}'), summary: good.summary, anchor: anchor,
    });
    hasRule(res, 'NR-05');
    res = validateAiNoteBody({
      body: good.body.replace('x = y + z\n\\tag{N1}', 'x = y + z\n\\tag{N1}\n$$\nw=v\n\\tag{N1}'),
      summary: good.summary, anchor: anchor,
    });
    hasRule(res, 'NR-05');
    /* 同时存在 N1 又从论文式 \tag{2} 当自建：\tag{2} 是合法论文式，但 N 序列仍须连续；构造 N3 跳号 */
    res = validateAiNoteBody({
      body: good.body.replace('\\tag{N1}', '\\tag{2}\n$$\ny=w\n\\tag{N3}'),
      summary: good.summary, anchor: anchor,
    });
    hasRule(res, 'NR-05');
    /* NR-06 $$ 奇数 */
    res = validateAiNoteBody({
      body: good.body + '\n$$\n未闭合公式', summary: good.summary, anchor: anchor,
    });
    eq(res.ok, false);
    hasRule(res, 'NR-06');
    /* NR-06 aligned 不闭合 */
    res = validateAiNoteBody({
      body: good.body + '\n$$\n\\begin{aligned}\na &= b\n\\tag{N2}\n$$\n',
      summary: good.summary, anchor: anchor,
    });
    hasRule(res, 'NR-06');
    /* NR-07 extraAnchors 13 项 / summary 超长 / 非数组 */
    res = validateAiNoteBody({
      body: good.body, summary: good.summary, anchor: anchor,
      extraAnchors: Array.from({ length: 13 }, (_, i) => ({ page: 1, quote: 'q' + i })),
    });
    hasRule(res, 'NR-07');
    res = validateAiNoteBody({
      body: good.body, summary: '字'.repeat(401), anchor: anchor,
    });
    hasRule(res, 'NR-07');
    res = validateAiNoteBody({
      body: good.body, summary: good.summary, anchor: anchor, extraAnchors: 'bad',
    });
    hasRule(res, 'NR-07');
    /* 合规 extraAnchors 1 项 */
    res = validateAiNoteBody({
      body: good.body, summary: good.summary, anchor: anchor,
      extraAnchors: [{ page: 2, quote: '附加锚 quote' }],
    });
    eq(res.ok, true, '合规 extraAnchors 应通过：' + JSON.stringify(res.violations));
  });

  /* ================= T-242 ================= */
  await ta('T-242 MCP 只读新工具 paper_get_note_rules / paper_validate_note 零 HTTP 与 schema（MCP stdio）', async () => {
    /* 本地 mock HTTP：用于确认两个只读工具期间 0 请求 */
    let httpCount = 0;
    const mockSrv = http.createServer(function (req, res) {
      httpCount++;
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{}');
    });
    await new Promise(function (resolve, reject) {
      mockSrv.once('error', reject);
      mockSrv.listen(0, '127.0.0.1', resolve);
    });
    const mockBase = 'http://127.0.0.1:' + mockSrv.address().port;
    let child = null;
    try {
      child = spawnMcpChild({ LXP_BASE_URL: mockBase, LXP_TIMEOUT_MS: '1000' });
      const init = await child.request({
        jsonrpc: '2.0', id: 'init-242', method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      });
      eq(init.result.protocolVersion, '2025-03-26', 'initialize protocolVersion');
      child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await sleep(30);
      const list = await child.request({ jsonrpc: '2.0', id: 'list-242', method: 'tools/list' });
      const tools = list.result.tools;
      eq(tools.length, 9, 'tools/list 恰好 9 个工具');
      for (const t of tools) {
        eq(t.inputSchema.type, 'object', t.name + ' inputSchema.type');
        eq(t.inputSchema.additionalProperties, false, t.name + ' additionalProperties:false');
      }
      const byName = {};
      for (const t of tools) byName[t.name] = t;
      eqj(Object.keys(byName).sort(), [
        'paper_get_note_rules', 'paper_get_pages_text', 'paper_get_question', 'paper_get_reading_context',
        'paper_list_notes', 'paper_search_tasks', 'paper_update_note', 'paper_validate_note', 'paper_write_note',
      ].sort(), '9 个工具名称精确');
      eqj(byName.paper_get_note_rules.inputSchema.properties, {}, 'paper_get_note_rules 无参数');
      eqj(byName.paper_get_note_rules.inputSchema.required, [], 'paper_get_note_rules required=[]');
      eqj(byName.paper_validate_note.inputSchema.required, ['body'], 'paper_validate_note required=[body]');
      /* 2026-12-28 切片 12 DC12-4 契约修订（0A D-76）：validate 增 type，write/update 增可选 color */
      eqj(Object.keys(byName.paper_validate_note.inputSchema.properties).sort(),
        ['anchor', 'body', 'extraAnchors', 'summary', 'type'].sort(), 'paper_validate_note 属性集合');
      /* 写/改工具 schema 新键（7->9 工具、write/update 新增字段） */
      eqj(Object.keys(byName.paper_write_note.inputSchema.properties).sort(), [
        'anchor', 'body', 'color', 'contextTaskId', 'extraAnchors', 'mode', 'paperId', 'summary', 'tags', 'type',
      ].sort(), 'paper_write_note schema 属性集合');
      eqj(Object.keys(byName.paper_update_note.inputSchema.properties).sort(), [
        'anchor', 'baseContentHash', 'baseUpdatedAt', 'body', 'color', 'extraAnchors', 'noteId',
        'skipStructureCheck', 'summary', 'tags',
      ].sort(), 'paper_update_note schema 属性集合');

      const before = httpCount;
      const rulesRes = await child.request({
        jsonrpc: '2.0', id: 'rules-242', method: 'tools/call',
        params: { name: 'paper_get_note_rules', arguments: {} },
      });
      eq(rulesRes.result.isError, false, 'paper_get_note_rules 应成功');
      const rules = toolPayload(rulesRes.result, 'rules');
      eq(rules.ok, true, 'rules.ok');
      eq(rules.ruleVersion, 'LXP_NOTE_RULES_V1', 'ruleVersion');
      eq(rules.rules, NOTE_RULES_TEXT, 'rules 应逐字等于 NOTE_RULES_TEXT');
      eq(rules.template, NOTE_TEMPLATE, 'template 应逐字等于 NOTE_TEMPLATE');
      for (const needle of ['\\tag{N1}', '非挂载点', '摘要']) {
        must(rules.rules.includes(needle), 'rules 应含 ' + needle);
      }
      must(!rules.template.includes('## 原文依据') && !rules.template.includes('## 符号约定'),
        '下发的推荐模板不应含原文依据或符号约定小节');

      const sample = compliantNoteParts();
      const validateRes = await child.request({
        jsonrpc: '2.0', id: 'validate-242', method: 'tools/call',
        params: {
          name: 'paper_validate_note',
          arguments: { body: sample.body, summary: sample.summary, anchor: { page: 1, quote: 'q' } },
        },
      });
      eq(validateRes.result.isError, false, 'paper_validate_note 应成功');
      const gotVal = toolPayload(validateRes.result, 'validate');
      const wantVal = validateAiNoteBody({
        body: sample.body, summary: sample.summary, anchor: { page: 1, quote: 'q' },
      });
      eqj(gotVal, wantVal, 'paper_validate_note 应与 validateAiNoteBody 结果一致');
      eq(httpCount, before, '两个只读工具调用期间本地 mock HTTP 服务应收到 0 个请求');
      child.child.stdin.end();
      const exit = await child.waitExit(3000);
      must(exit && exit.code === 0, 'MCP 子进程 stdin 关闭后应 exit 0，实得 ' + JSON.stringify(exit));
      child = null;
    } finally {
      if (child) {
        try { child.child.stdin.end(); } catch (_) {}
        try { child.kill(); } catch (_) {}
      }
      await new Promise(function (resolve) { try { mockSrv.closeAllConnections && mockSrv.closeAllConnections(); } catch (_) {} mockSrv.close(function () { resolve(); }); });
    }
  });

  /* ================= T-243 ================= */
  await ta('T-243 MCP 写入硬校验：save 违规零 HTTP、draft 附 ruleCheck、合规 201 落库与审计（MCP + 临时服务）', async () => {
    const mod = await loadMcp();
    const WRITE_RULE = '只有用户在当前对话中明确要求保存、写入或修改笔记时才可调用本工具；回答提问后未经用户同意不得调用';
    const writeDef = mod.TOOL_DEFS.find(t => t.name === 'paper_write_note');
    must(!!writeDef && writeDef.description.includes(WRITE_RULE), 'paper_write_note description 应保留写库禁令原句');
    must(writeDef.description.includes('note_rule_violation'),
      'paper_write_note description 应说明预检失败返回 note_rule_violation');
    let srv = null, child = null;
    try {
      srv = await startIsolatedServer(T);
      const p0 = await createPaperHttp(srv.base, { title: 'MCP Write Hard Check 243' });
      const p = await uploadPdfHttp(srv.base, p0.id, makeTestPdf(3, { marker: 't243' }));
      const badBody = '测试1';
      const badAnchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'main quote 243' };

      /* 违规 save：本地预检拦截，零 HTTP（spy fetch 计数 0） */
      const calls = [];
      const spyFetch = function (url, init) {
        calls.push({ url: String(url), method: String((init && init.method) || 'GET') });
        return fetch(url, init);
      };
      const badSave = await mod.callTool('paper_write_note', {
        paperId: p.id, body: badBody, anchor: badAnchor, mode: 'save',
      }, { baseUrl: srv.base, fetchImpl: spyFetch });
      eq(badSave.isError, true, '不合规 save 应 isError:true');
      const badPayload = toolPayload(badSave, 'bad save');
      eq(badPayload.code, 'note_rule_violation', '错误码 note_rule_violation');
      must(Array.isArray(badPayload.violations) && badPayload.violations.length >= 1,
        '应带 violations 数组');
      must(badPayload.violations.some(v => v.ruleId === 'NR-01') ||
        badPayload.violations.some(v => v.ruleId === 'NR-02'), '违规应含结构规则 id');
      eq(calls.filter(c => c.method === 'POST').length, 0, 'save 违规预检不得发出任何 POST');
      eq(calls.length, 0, 'save 违规预检不得发出任何 HTTP 请求');

      /* 同 body draft：不拦截、persisted:false、带 ruleCheck */
      const draft = await mod.callTool('paper_write_note', {
        paperId: p.id, body: badBody, anchor: badAnchor, mode: 'draft',
      }, { baseUrl: srv.base, fetchImpl: spyFetch });
      eq(draft.isError, false, 'draft 不合规也不得 isError');
      const draftPayload = toolPayload(draft, 'draft');
      eq(draftPayload.persisted, false, 'draft 应 persisted:false');
      must(draftPayload.ruleCheck && draftPayload.ruleCheck.ok === false, 'draft 应附 ruleCheck.ok===false');
      must(Array.isArray(draftPayload.ruleCheck.violations) && draftPayload.ruleCheck.violations.length > 0,
        'draft ruleCheck 应带 violations');
      eq(calls.length, 0, 'draft 不得发出任何 HTTP 请求');
      /* 违规尝试之后服务端仍无笔记 */
      const notesBefore = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(p.id) + '/notes');
      eq(notesBefore.status, 200, 'notes 应可读');
      eq(notesBefore.body.notes.length, 0, '违规拦截不得落库任何笔记');
      const auditPath243 = path.join(srv.root, '_audit', new Date().toISOString().slice(0, 7) + '.jsonl');
      const auditBeforeCount = fs.existsSync(auditPath243)
        ? fs.readFileSync(auditPath243, 'utf8').trim().split('\n').filter(Boolean).length : 0;

      /* 合规 save（stdio 子进程）：带 extraAnchors + summary，201 落库、读回字段完整、审计 actor=zcode */
      const good = compliantNoteParts();
      const extra = { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'extra anchor quote 243' };
      const goodAnchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'main anchor quote 243' };
      child = spawnMcpChild({ LXP_BASE_URL: srv.base });
      const init = await child.request({
        jsonrpc: '2.0', id: 'init-243', method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      });
      eq(init.result.protocolVersion, '2025-03-26');
      child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      const saved = await child.request({
        jsonrpc: '2.0', id: 'save-243', method: 'tools/call',
        params: {
          name: 'paper_write_note',
          arguments: {
            paperId: p.id, body: good.body, summary: good.summary,
            anchor: goodAnchor, extraAnchors: [extra], tags: ['mcp243'], mode: 'save',
          },
        },
      }, 8000);
      eq(saved.result.isError, false, '合规 save 应成功：' + JSON.stringify(saved.result));
      const savedPayload = toolPayload(saved.result, 'saved');
      must(typeof savedPayload.noteId === 'string' && /^pn_/.test(savedPayload.noteId), 'save 应返回 noteId');
      const got = await getNoteHttp(srv.base, savedPayload.noteId);
      eq(got.summary, good.summary, '服务端读回 summary 完整');
      eqj(got.extraAnchors, [extra], '服务端读回 extraAnchors 完整');
      eq(got.body, good.body, '服务端读回 body 完整');
      eq(got.tags.join(','), 'mcp243', '服务端读回 tags');
      const auditLines = fs.readFileSync(auditPath243, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      must(auditLines.length === auditBeforeCount + 1, '违规尝试不得新增审计，合规 save 应新增 1 条审计');
      const row = auditLines[auditLines.length - 1];
      eq(row.action, 'create', '审计 action=create');
      eq(row.note, savedPayload.noteId, '审计 noteId 匹配');
      eq(row.actor, 'zcode', '审计 actor 必须为 zcode');
      child.child.stdin.end();
      const exit = await child.waitExit(3000);
      must(exit && exit.code === 0, 'MCP 子进程应 exit 0，实得 ' + JSON.stringify(exit));
      child = null;
    } finally {
      if (child) {
        try { child.child.stdin.end(); } catch (_) {}
        try { child.kill(); } catch (_) {}
      }
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-244 ================= */
  await ta('T-244 MCP paper_update_note：新字段透传、双 base、合并预检与 409 不重试，list_notes 摘要字段（MCP + 集成）', async () => {
    const mod = await loadMcp();
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const p0 = await createPaperHttp(srv.base, { title: 'MCP Update 244' });
      const p = await uploadPdfHttp(srv.base, p0.id, makeTestPdf(3, { marker: 't244' }));
      /* 旧式短批注（手动 HTTP 宽松允许） */
      const legacy = await createNoteHttp(srv.base, p.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'legacy quote 244' },
        body: '测试1',
      });

      /* 默认合并预检：给旧短批注改 summary，应被拦截且零 PATCH */
      const spy = { calls: [] };
      const spyFetch = function (url, init) {
        spy.calls.push({
          url: String(url), method: String((init && init.method) || 'GET').toUpperCase(),
          body: init && typeof init.body === 'string' ? init.body : null,
        });
        return fetch(url, init);
      };
      const blocked = await mod.callTool('paper_update_note', {
        noteId: legacy.id, summary: '新的摘要文字足够十五字以上用于244',
        baseUpdatedAt: legacy.updatedAt,
      }, { baseUrl: srv.base, fetchImpl: spyFetch });
      eq(blocked.isError, true, '旧笔记默认合并预检不合规应拦截');
      eq(toolPayload(blocked, 'blocked update').code, 'note_rule_violation', '预检错误码');
      eq(spy.calls.filter(c => c.method === 'PATCH').length, 0, '合并预检拦截不得发 PATCH');
      must(spy.calls.some(c => c.method === 'GET'), '合并预检应先 GET 当前笔记');

      /* skipStructureCheck:true 仅改 tags → 放行到 PATCH */
      spy.calls.length = 0;
      const skipped = await mod.callTool('paper_update_note', {
        noteId: legacy.id, tags: ['legacy-tag'], skipStructureCheck: true,
        baseUpdatedAt: legacy.updatedAt,
      }, { baseUrl: srv.base, fetchImpl: spyFetch });
      eq(skipped.isError, false, 'skipStructureCheck 只改 tags 应放行：' + skipped.content[0].text);
      const patchCalls = spy.calls.filter(c => c.method === 'PATCH');
      eq(patchCalls.length, 1, 'skipStructureCheck 应发出 1 次 PATCH');
      const legacyAfter = await getNoteHttp(srv.base, legacy.id);
      eq(legacyAfter.tags.join(','), 'legacy-tag', '旧笔记标签应更新');
      eq(legacyAfter.body, '测试1', '旧笔记正文保持原样');

      /* 合规笔记：传 summary/extraAnchors/anchor，不传 body，不传 baseContentHash → 自动 GET 取 hash 后 PATCH */
      const good = compliantNoteParts();
      const goodAnchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'good anchor quote 244' };
      const created = await createNoteHttp(srv.base, p.id, {
        anchor: goodAnchor, summary: good.summary, body: good.body,
      });
      const newSummary = '更新后的摘要内容足够十五字以上用于244测试';
      const newExtras = [
        { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'new extra quote 244' },
        { page: 3, quote: 'new extra second 244' },
      ];
      const newAnchor = { page: 2, rects: [[0.1, 0.4, 0.5, 0.5]], quote: 'updated anchor quote 244' };
      spy.calls.length = 0;
      const updated = await mod.callTool('paper_update_note', {
        noteId: created.id, summary: newSummary, extraAnchors: newExtras, anchor: newAnchor,
        baseUpdatedAt: created.updatedAt,
      }, { baseUrl: srv.base, fetchImpl: spyFetch });
      eq(updated.isError, false, '合规更新应成功：' + updated.content[0].text);
      const updPayload = toolPayload(updated, 'updated');
      must(typeof updPayload.contentHash === 'string' && updPayload.contentHash !== created.contentHash,
        '更新应返回新 contentHash');
      const updCalls = spy.calls;
      must(updCalls.some(c => c.method === 'GET' && c.url.endsWith('/api/agent/paper-library/notes/' + encodeURIComponent(created.id))),
        '未传 baseContentHash 时应 GET 当前笔记取 contentHash');
      const pCalls = updCalls.filter(c => c.method === 'PATCH');
      eq(pCalls.length, 1, '合规更新应发出 1 次 PATCH');
      const patchBody = JSON.parse(pCalls[0].body);
      eqj(Object.keys(patchBody).sort(), [
        'anchor', 'baseContentHash', 'baseUpdatedAt', 'extraAnchors', 'summary',
      ].sort(), 'PATCH body 应只含显式传入字段与双 base');
      eq(patchBody.summary, newSummary, 'PATCH 透传 summary');
      eqj(patchBody.extraAnchors, newExtras, 'PATCH 透传 extraAnchors');
      eqj(patchBody.anchor, newAnchor, 'PATCH 透传 anchor');
      eq(patchBody.baseUpdatedAt, created.updatedAt, 'PATCH 带 baseUpdatedAt');
      eq(patchBody.baseContentHash, created.contentHash, 'PATCH 带自动获取的 baseContentHash');
      const afterUpd = await getNoteHttp(srv.base, created.id);
      eq(afterUpd.summary, newSummary, '服务端 summary 已更新');
      eqj(afterUpd.extraAnchors, newExtras, '服务端 extraAnchors 已更新');
      eq(afterUpd.anchor.page, 2, '服务端 anchor 已更新');
      eq(afterUpd.body, good.body, '未传 body 时正文不变');

      /* paper_list_notes 新字段 summary / anchorCount / extraPages */
      const list = await mod.callTool('paper_list_notes', { paperId: p.id }, { baseUrl: srv.base });
      eq(list.isError, false, 'paper_list_notes 应成功');
      const lp = toolPayload(list, 'list');
      const lItem = lp.notes.find(x => x.noteId === created.id);
      must(!!lItem, 'list_notes 应含目标笔记');
      eq(lItem.summary, newSummary, 'list_notes 项应含 summary');
      eq(lItem.anchorCount, 3, 'anchorCount 应为 1 + 2');
      eqj(lItem.extraPages, [2, 3], 'extraPages 应为附加锚页码数组');

      /* 409 冲突：零自动重试并返回冲突提示 */
      const conflictNote = {
        id: 'pn_conflict244', paper: p.id, type: 'anchored', pdfId: p.pdf.id,
        anchor: goodAnchor, extraAnchors: [], summary: good.summary, body: good.body,
        tags: [], contextTaskId: null, updatedAt: '2026-12-26T00:00:00.000Z',
        createdAt: '2026-12-26T00:00:00.000Z', deletedAt: null, contentHash: 'sha256:cur',
      };
      const conflictCalls = [];
      const conflictFetch = async function (url, init) {
        const method = String((init && init.method) || 'GET').toUpperCase();
        conflictCalls.push({ url: String(url), method: method });
        if (method === 'GET') {
          return {
            ok: true, status: 200,
            text: function () { return Promise.resolve(JSON.stringify({ note: conflictNote })); },
          };
        }
        if (method === 'PATCH') {
          return {
            ok: false, status: 409,
            text: function () {
              return Promise.resolve(JSON.stringify({
                error: 'conflict', code: 'updated_at_mismatch',
                serverVersion: { updatedAt: 'T9', contentHash: 'H9' },
              }));
            },
          };
        }
        return { ok: false, status: 500, text: function () { return Promise.resolve('{}'); } };
      };
      const r409 = await mod.callTool('paper_update_note', {
        noteId: 'pn_conflict244', summary: newSummary, baseUpdatedAt: 'T1',
      }, { baseUrl: srv.base, fetchImpl: conflictFetch });
      eq(r409.isError, true, '409 应返回 isError:true');
      const p409 = toolPayload(r409, '409');
      eq(p409.status, 409, '409 应保留 status');
      must(typeof p409.hint === 'string' && /重新读取|409/.test(p409.hint), '409 hint 应提示重新读取');
      const patch409 = conflictCalls.filter(c => c.method === 'PATCH');
      eq(patch409.length, 1, '409 后不得自动重试 PATCH');
      await sleep(20);
      eq(conflictCalls.filter(c => c.method === 'PATCH').length, 1, '延迟后仍只能有 1 次 PATCH');
    } finally {
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-245 ================= */
  await ta('T-245 /lxp-q 命令模板与安装器：规范注入与「说了再存」硬约束保留（文件 + 子进程）', async () => {
    const templatePath = repoFile('tools/lxp-q.command.md');
    const template = fs.readFileSync(templatePath, 'utf8');
    const lines = template.replace(/\r\n/g, '\n').split('\n');
    eq(lines[0], '---', 'command frontmatter 首行 ---');
    let closeIdx = -1;
    for (let i = 1; i < lines.length; i++) if (lines[i] === '---') { closeIdx = i; break; }
    must(closeIdx > 1, 'frontmatter 应有闭合 ---');
    for (const line of lines.slice(1, closeIdx)) {
      must(!/^\s/.test(line), 'frontmatter 必须扁平非缩进：' + line);
      must(/^[a-z][a-z0-9-]*:\s*.+$/.test(line), 'frontmatter 行应为 key: value：' + line);
    }
    must(!lines.slice(1, closeIdx).some(l => /^allowed-tools\s*:/.test(l)), '不得含 allowed-tools');
    for (const needle of [
      'paper_get_note_rules', 'extraAnchors', '\\tag{N1}', '非挂载点', 'note_rule_violation',
      '$ARGUMENTS', 'consume:false', '严禁', '重开 ZCode 会话', '8081', '存下来',
    ]) {
      must(template.includes(needle), 'lxp-q 模板应含：' + needle);
    }
    must(template.includes('paper_write_note') && template.includes('paper_update_note'),
      '模板应列出写/改工具受阻规则');
    must(template.includes('未经用户同意') || template.includes('绝对约束'),
      '模板应保留未经同意严禁写库的绝对约束');

    /* 安装器：临时 --home、已有 config 必须备份、命令文件与模板一致、不碰仓库 .zcode/config.json */
    const home = T.tmp('s8-245-home');
    const cliDir = path.join(home, '.zcode', 'cli');
    fs.mkdirSync(cliDir, { recursive: true });
    const cfgPath = path.join(cliDir, 'config.json');
    const original = JSON.stringify({ hooks: { keep: 1 } }, null, 2) + '\n';
    fs.writeFileSync(cfgPath, original, 'utf8');
    const wsCfg = repoFile('.zcode/config.json');
    const wsExists = fs.existsSync(wsCfg);
    const wsBefore = wsExists ? sha256File(wsCfg) : null;
    const r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', home]);
    eq(r.status, 0, '安装器 --home 应 exit 0：' + r.stderr);
    const backups = fs.readdirSync(cliDir).filter(n => n.startsWith('config.json.bak-lxp-'));
    must(backups.length >= 1, '已存在 config 时安装器应生成备份');
    eq(fs.readFileSync(path.join(cliDir, backups[0]), 'utf8'), original, '备份内容应为原配置');
    const installedPath = path.join(home, '.zcode', 'commands', 'lxp-q.md');
    must(fs.existsSync(installedPath), '应写出 commands/lxp-q.md');
    eq(fs.readFileSync(installedPath, 'utf8'), template, '安装后的 lxp-q.md 应与仓库模板逐字一致');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    must(cfg.mcp && cfg.mcp.servers && cfg.mcp.servers['lxp-paper'], 'config 应含 lxp-paper MCP 条目');
    eqj(cfg.hooks, { keep: 1 }, '原有配置键应保留');
    if (wsExists) eq(sha256File(wsCfg), wsBefore, '不得改动仓库 .zcode/config.json');
    const envObj = cfg.mcp.servers['lxp-paper'].env || {};
    must(!Object.prototype.hasOwnProperty.call(envObj, 'LXP_TOKEN'), '未设令牌时 config 不应写 LXP_TOKEN');
    must(!/token/i.test(JSON.stringify(envObj)), 'config env 不应把明文 token 写入');
  });

  /* ================= T-246 ================= */
  await ta('T-246 本地 vendor KaTeX 同源可达、MIME/CSS/字体与 CSP/Docker 兼容（HTTP + 静态）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const js = await fetch(srv.base + '/app/vendor/katex/katex.mjs');
      eq(js.status, 200, 'katex.mjs 应 200');
      must(/javascript/.test(js.headers.get('content-type') || ''),
        'katex.mjs Content-Type 应含 javascript：' + js.headers.get('content-type'));
      const jsBuf = Buffer.from(await js.arrayBuffer());
      must(jsBuf.length > 10000, 'katex.mjs 应非空实质内容');
      const css = await fetch(srv.base + '/app/vendor/katex/katex.min.css');
      eq(css.status, 200, 'katex.min.css 应 200');
      const cssText = await css.text();
      const fontRefs = [...cssText.matchAll(/url\(([^)]+)\)/g)].map(m => m[1].replace(/^["']|["']$/g, '').trim())
        .filter(x => x && !x.startsWith('data:'));
      must(fontRefs.length > 0, 'katex.min.css 应引用字体文件');
      for (const ref of fontRefs) {
        must(ref.startsWith('fonts/'), '字体相对路径应位于 fonts/ 下：' + ref);
        const fr = await fetch(srv.base + '/app/vendor/katex/' + ref);
        eq(fr.status, 200, '字体 ' + ref + ' 应 200');
      }
      must(fontRefs.some(r => r.endsWith('.woff2')), '至少应有 woff2 字体引用');
      const csp = (await fetch(srv.base + '/app/')).headers.get('content-security-policy') || '';
      must(csp.includes("font-src 'self'"), 'CSP 应允许同源字体 font-src \'self\'');
      must(!/fonts\.googleapis|cdn\./i.test(cssText), 'CSS 不得引用外部 CDN');
      const indexHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
      must(indexHtml.includes('<link rel="stylesheet" href="/app/vendor/katex/katex.min.css">'),
        'index.html 应追加 katex.min.css link');
      must(indexHtml.includes('<link rel="stylesheet" href="/app/src/note-typography.css">'),
        'index.html 应追加 note-typography.css link');
      const readerHtml = fs.readFileSync(new URL('../reader.html', import.meta.url), 'utf8');
      must(!/katex|note-typography/i.test(readerHtml), 'reader.html 完全不动，不得引入 katex/note-typography');
      must(!/<style\b/i.test(readerHtml) && !/\sstyle\s*=/i.test(readerHtml), 'reader.html 不得有内联样式');
      const scripts = [...readerHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
      eq(scripts.length, 1, 'reader.html 仍恰好一个外置 script');
      eq(scripts[0][2].trim(), '', 'reader.html 不得有内联脚本');
      const links = [...readerHtml.matchAll(/<link\b[^>]*href="([^"]+)"[^>]*>/g)].map(m => m[1]);
      must(links.length >= 3 && links.every(h => h.startsWith('/app/src/')),
        'reader.html 样式链接仍只应 /app/src/*.css');
      const libCss = fs.readFileSync(new URL('../src/paper-library.css', import.meta.url), 'utf8');
      must(!/@import\b/.test(libCss), 'paper-library.css 不应加 @import');
      const df = fs.readFileSync(new URL('../../deploy/Dockerfile', import.meta.url), 'utf8');
      const rtIdx = df.lastIndexOf('FROM node:22-alpine');
      const runtime = df.slice(rtIdx);
      must(runtime.includes('COPY --from=builder /build/vendor ./vendor'), 'Dockerfile runtime 应含 vendor COPY');
      must(runtime.includes('COPY --from=builder /build/src ./src'), 'Dockerfile runtime 应含 src COPY');
      must(runtime.includes('COPY --from=builder /build/reader.html ./reader.html'), 'Dockerfile runtime 应含 reader.html COPY');
      must(!/pip\b|python/i.test(runtime), 'runtime 不依赖 python');
    } finally {
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-247 ================= */
  await ta('T-247 Markdown 数学先保护：renderMarkdown 公式 * / _ 不破坏 LaTeX 且占位转义安全（纯函数）', async () => {
    await withNotesModule(async (mod) => {
      const src = [
        '正文 $$a*b*c$$ 与行内 $x_i^* + y_1$ 以及 \\frac{a}{b} 公式。',
        '',
        '含 <script>alert(1)</script> 与 $<script>alert(2)</script>$ 文本。',
        '',
        '货币价格 $5 和 $10 不应被当作公式。',
        '',
        '```js',
        'const s = "$x$ a*b*c";',
        '```',
      ].join('\n');
      const html = mod.renderMarkdown(src);
      /* 公式里的 * 不应产生 <em>/<strong>（除公式外文本没有强调语法） */
      must(!/<em>/.test(html), '公式内 * 不应被渲染为 <em>：' + html);
      must(!/<strong>/.test(html), '公式内 * 不应被渲染为 <strong>：' + html);
      const mathCount = (html.match(/class="lx-math/g) || []).length;
      eq(mathCount, 3, '应只有 3 个数学占位（$$a*b*c$$、$x_i^* + y_1$、$<script>alert(2)</script>$；货币不匹配）');
      must(/class="lx-math lx-math-display" data-display="1"/.test(html),
        '独立公式应带 data-display="1" 的 .lx-math 占位：' + html);
      must(/class="lx-math" data-display="0"/.test(html), '行内公式应带 data-display="0"');
      const tex5 = /data-tex="a\*b\*c"/.test(html);
      must(tex5, 'display 占位 data-tex 应保留原始 a*b*c：' + html);
      must(/data-tex="x_i\^\* \+ y_1"/.test(html), '行内占位 data-tex 应保留 x_i^* + y_1');
      /* XSS：公式中的 <script> 必须转义为文本，不出现真实 script 节点 */
      must(!/<script/i.test(html), '数学占位不得生成 <script> 标签：' + html);
      must(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'), '普通文本中的 script 应转义');
      must(html.includes('&lt;script&gt;alert(2)&lt;/script&gt;'), '公式 tex 应 HTML 转义');
      must(html.includes('$5 和 $10'), '货币 $5/$10 不应被当公式，应保留普通文本');
      /* 代码块里的 $x$ 保持代码文本，不生成 lx-math */
      must(/<pre><code>const s = "\$x\$ a\*b\*c";<\/code><\/pre>/.test(html) ||
        /<pre><code>const s = "\$x\$ a\*b\*c";<\/code><\/pre>/.test(html.replace(/&quot;/g, '"')),
        '代码块应保持 code 文本：' + html);
      must(html.indexOf('lx-math') > 0 && html.indexOf('const s') > html.indexOf('lx-math'),
        '代码块应位于数学占位之后且内部无 lx-math');
      /* 反引号区间内 $x$ 不识别 */
      const inlineCode = mod.renderMarkdown('行内 `code $x$` 与 $y$');
      eq((inlineCode.match(/class="lx-math/g) || []).length, 1, '行内代码 $x$ 不应生成数学占位');
      must(inlineCode.includes('<code>code $x$</code>'), '行内代码应保持 <code> 原文');
      /* 不匹配的闭合 $ 保持文本，不崩溃 */
      const odd = mod.renderMarkdown('只有 $x 没有闭合');
      eq((odd.match(/class="lx-math/g) || []).length, 0, '未闭合 $ 应按普通文本处理');

      /* 修复回归（DC8-6 / F-89）：闭定界符搜索必须跳过行内代码/围栏区间 */
      const mixed = mod.renderMarkdown('$5 and `$x$`');
      eq((mixed.match(/class="lx-math/g) || []).length, 0,
        '货币 $5 与行内代码 $x$ 并存时不得把两者合并成公式占位：' + mixed);
      must(/<code>\$x\$<\/code>/.test(mixed), '行内代码 $x$ 应保持 code 原文：' + mixed);
      must(mixed.includes('$5 and'), '货币 $5 应保留普通文本：' + mixed);
      const ddCode = mod.renderMarkdown('$$a `$$` b$$');
      eq((ddCode.match(/class="lx-math/g) || []).length, 1,
        '$$...$$ 应整体成为一个展示公式占位：' + ddCode);
      must(ddCode.includes('data-tex="a `$$` b"'),
        '$$ 闭定界符不得在行内代码的 $$ 处提前闭合：' + ddCode);
      const braceCode = mod.renderMarkdown('\\[a `\\]` b\\]');
      eq((braceCode.match(/class="lx-math/g) || []).length, 1,
        '\\[...\\] 应整体成为一个展示公式占位');
      must(braceCode.includes('data-tex="a `\\]` b"'),
        '\\\\] 闭定界符不得在行内代码的 \\\\] 处提前闭合：' + braceCode);

      /* 修复回归（DC8-6）：扫描与占位恢复均为线性 O(n)，不得退化为平方级卡顿 */
      let t0 = Date.now();
      protectMarkdownMath('\\['.repeat(80000));
      let elapsed = Date.now() - t0;
      must(elapsed < 1500, '未闭合 \\\\[ 重复 80k 应线性完成，实得 ' + elapsed + 'ms');
      t0 = Date.now();
      protectMarkdownMath('\\('.repeat(80000));
      elapsed = Date.now() - t0;
      must(elapsed < 1500, '未闭合 \\\\( 重复 80k 应线性完成，实得 ' + elapsed + 'ms');
      t0 = Date.now();
      const denseMath = protectMarkdownMath('$a$ '.repeat(16000));
      const denseHtml = denseMath.restore('<p>' + denseMath.text + '</p>');
      elapsed = Date.now() - t0;
      must(elapsed < 2000, '16000 个公式占位恢复应线性完成，实得 ' + elapsed + 'ms');
      eq((denseHtml.match(/class="lx-math/g) || []).length, 16000, '16000 个公式占位应全部恢复');
    });
  });

  /* ================= T-248 ================= */
  await ta('T-248 KaTeX 真实编译：\\tag{5}/\\tag{N1}/aligned/中文 \\text 与 trust:false 安全（Node + vendor）', async () => {
    const katexMod = await import(new URL('../vendor/katex/katex.mjs', import.meta.url).href);
    const katex = katexMod.default || katexMod;
    must(typeof katex.renderToString === 'function', 'vendor KaTeX 应导出 renderToString');
    const optD = katexRenderOptions(true);
    eqj(optD, { displayMode: true, throwOnError: false, strict: 'ignore', trust: false },
      'katexRenderOptions(true) 安全参数');
    const optI = katexRenderOptions(false);
    eqj(optI, { displayMode: false, throwOnError: false, strict: 'ignore', trust: false },
      'katexRenderOptions(false) 安全参数');
    const cases = [
      { tex: 'x = 1 \\tag{5}', display: true, label: '论文原式 \\tag{5}' },
      { tex: 'y = 2 \\tag{N1}', display: true, label: '自建式 \\tag{N1}' },
      { tex: '\\begin{aligned}a &= b \\\\ c &= d\\end{aligned}', display: true, label: 'aligned' },
      { tex: '\\text{能量} = E', display: true, label: '中文 \\text' },
    ];
    for (const c of cases) {
      let html = '';
      try { html = katex.renderToString(c.tex, katexRenderOptions(c.display)); }
      catch (e) { throw new Error(c.label + ' 渲染不应抛错：' + e.message); }
      must(/class="katex"/.test(html) || /katex/.test(html), c.label + ' 应含 katex 类');
      if (c.label.includes('\\tag{5}')) must(html.includes('5'), '应渲染式号 5');
      if (c.label.includes('\\tag{N1}')) must(html.includes('N1'), '应渲染自建式号 N1');
      if (c.label === 'aligned') must(/aligned|mtable/.test(html), 'aligned 应渲染为多行结构');
      if (c.label === '中文 \\text') must(html.includes('能量'), '中文 \\text 应保留文本');
    }
    /* 非法式在 throwOnError:false 下返回 .katex-error HTML 不抛错 */
    let badHtml = '';
    try { badHtml = katex.renderToString('\\badcommand{', katexRenderOptions(true)); }
    catch (e) { throw new Error('非法式在 throwOnError:false 下不应抛错：' + e.message); }
    must(/katex-error/.test(badHtml), '非法式应返回 .katex-error HTML：' + badHtml.slice(0, 120));
    /* trust:false：\\href 不得产生 javascript: 链接 */
    const hrefHtml = katex.renderToString('\\href{javascript:alert(1)}{x}', katexRenderOptions(false));
    must(!/<a\s[^>]*href\s*=\s*["']javascript:/i.test(hrefHtml), 'trust:false 不得输出 javascript: 链接');
    must(!/<a\s[^>]*href=/i.test(hrefHtml), 'trust:false 不应生成 <a> 链接');
  });

  /* ================= T-249 ================= */
  await ta('T-249 Markdown 表格与跨笔记相对链接渲染、其他行内格式不回归（纯函数）', async () => {
    await withNotesModule(async (mod) => {
      const tableSrc = [
        '| 符号 | 含义 |',
        '|:---|---:|',
        '| $x_i$ | **粗体** |',
        '| $y$ | 普通 |',
      ].join('\n');
      const html = mod.renderMarkdown(tableSrc);
      must(/<div class="lx-table-wrap"><table class="lx-md-table">/.test(html), '表格应外包 .lx-table-wrap 并使用 .lx-md-table');
      must(/<\/table><\/div>/.test(html), '表格容器应闭合');
      eq((html.match(/<th\b/g) || []).length, 2, '表头应为 2 列');
      eq((html.match(/<td\b/g) || []).length, 4, '2 行 x 2 列应有 4 个 td');
      eq((html.match(/<tr\b/g) || []).length, 3, '1 表头行 + 2 数据行 = 3 tr');
      must(/class="lx-md-cell lx-md-align-left"/.test(html), '首列左对齐应带 lx-md-align-left');
      must(/class="lx-md-cell lx-md-align-right"/.test(html), '次列右对齐应带 lx-md-align-right');
      must(/class="lx-math[^"]*" data-display="0" data-tex="x_i"/.test(html), '单元格内 $x_i$ 应渲染数学占位');
      must(/<strong>粗体<\/strong>/.test(html), '单元格内 **粗体** 应渲染 strong');

      /* /reader? 相对链接合法，危险协议仍拒绝为纯文本 */
      const linkHtml = mod.renderMarkdown(
        '[跳转](/reader?paper=p_x&note=pn_y) [bad](javascript:alert(1)) [data](data:text/html,hi) [http](https://example.org/a)');
      must(/<a href="\/reader\?paper=p_x(?:&amp;|&)note=pn_y"[^>]*>跳转<\/a>/.test(linkHtml),
        '应渲染合法 /reader 相对链接：' + linkHtml);
      must(/<a href="https:\/\/example\.org\/a"[^>]*>http<\/a>/.test(linkHtml), '合法 https 链接应保留');
      must(!/href="javascript:/i.test(linkHtml), 'javascript: 链接必须拒绝');
      must(!/href="data:/i.test(linkHtml), 'data: 链接必须拒绝');
      must(linkHtml.includes('bad') && linkHtml.includes('data'), '被拒链接应保留链接文本');

      /* 原有格式不回归 */
      const fmt = mod.renderMarkdown('# 标题\n\n- 项1\n- 项2\n\n```\ncode\n```\n\n> 普通引用\n\n> **摘要**：这是一段足够长的摘要文本');
      must(/<h1>标题<\/h1>/.test(fmt), '标题 h1 保持');
      must(/<ul><li>项1<\/li><li>项2<\/li><\/ul>/.test(fmt), '无序列表保持');
      must(/<pre><code>code<\/code><\/pre>/.test(fmt), '代码块保持');
      must(/<blockquote><p>普通引用<\/p><\/blockquote>/.test(fmt), '普通引用仍为无类 blockquote');
      must(/<blockquote class="lx-note-summary">/.test(fmt), '摘要引用应输出 class="lx-note-summary"');
    });
  });

  /* ================= T-250 ================= */
  await ta('T-250 手动 HTTP 写入宽松（不带 summary/标题可 201）与旧笔记兼容，MCP 硬校验不影响 Web（HTTP）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const p0 = await createPaperHttp(srv.base, { title: 'Manual Loose 250' });
      const p = await uploadPdfHttp(srv.base, p0.id, makeTestPdf(2, { marker: 't250' }));
      const anchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: '随手划词 250' };
      /* 短正文、无标题、无 summary：手动 HTTP 仍应 201 */
      const r = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(p.id) + '/notes', {
        method: 'POST', json: { anchor: anchor, body: '随手批注' },
      });
      eq(r.status, 201, '手动 HTTP 宽松写入应 201：' + r.status + ' ' + r.text);
      const n = r.body.note;
      eq(n.summary, '', '未传 summary 时返回空串');
      eqj(n.extraAnchors, [], '未传 extraAnchors 时返回 []');
      const got = await getNoteHttp(srv.base, n.id);
      eq(got.summary, '', '读回 summary 为空串');
      eqj(got.extraAnchors, [], '读回 extraAnchors 为 []');

      /* 无 summary/extraAnchors 行的旧格式 .md 可被 listNotes 正常读出且 contentHash 稳定 */
      const noteFile = path.join(srv.root, 'papers', p.id, 'notes', n.id + '.md');
      const raw = fs.readFileSync(noteFile, 'utf8');
      must(!/^summary:/m.test(raw), '空 summary 不应写出 summary 行');
      must(!/^extraAnchors:/m.test(raw), '空 extraAnchors 不应写出 extraAnchors 行');
      const list = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(p.id) + '/notes');
      eq(list.status, 200, 'GET notes 应 200');
      const item = list.body.notes.find(x => x.id === n.id);
      must(!!item && item.contentHash === n.contentHash, 'listNotes 读出的 contentHash 应与写入一致');
      eq(item.summary, '', 'listNotes 旧笔记 summary 默认为空串');
      eqj(item.extraAnchors, [], 'listNotes 旧笔记 extraAnchors 默认 []');

      /* 改旧笔记 body 走 HTTP PATCH 仍 200 */
      const patch = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(n.id), {
        method: 'PATCH',
        json: {
          body: '随手批注改', baseUpdatedAt: got.updatedAt, baseContentHash: got.contentHash,
        },
      });
      eq(patch.status, 200, '手动 PATCH 旧格式笔记应 200：' + patch.status + ' ' + patch.text);
      eq(patch.body.note.body, '随手批注改', 'PATCH 后正文更新');
      eq(patch.body.note.summary, '', 'PATCH 未传 summary 时保持空串');
      eqj(patch.body.note.extraAnchors, [], 'PATCH 未传 extraAnchors 时保持 []');
    } finally {
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-251 ================= */
  await ta('T-251 搜索索引与完整性检查兼容 extraAnchors：附加 quote 可搜、manifest 结构不变、schema 一致（HTTP + 单元）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const p0 = await createPaperHttp(srv.base, { title: 'Search Extra 251' });
      const p = await uploadPdfHttp(srv.base, p0.id, makeTestPdf(2, { marker: 't251' }));
      const n = await createNoteHttp(srv.base, p.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: '普通主锚引文' },
        extraAnchors: [
          { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: '附加锚点含 SecretExtraWord251 关键词' },
        ],
        summary: '摘要251足够十五字以上用于测试',
        body: '正文不含任何特殊关键词。',
      });
      const s = await req(srv.base, '/api/paper-library/search?q=SecretExtraWord251&scope=all');
      eq(s.status, 200, 'search 应 200：' + s.status + ' ' + s.text);
      const hit = (s.body.papers || []).find(x => x.id === p.id);
      must(!!hit, '仅出现在附加锚点 quote 的关键词应可搜到论文');
      must(Array.isArray(hit.matchedIn) && hit.matchedIn.includes('note'), 'matchedIn 应含 note');
      must(Array.isArray(hit.snippets) && hit.snippets.length > 0, 'snippets 应非空');
      must(hit.snippets.some(x => String(x.text || '').includes('SecretExtraWord251')),
        'snippet 应含附加 quote 关键词');

      /* 完整性检查兼容 extraAnchors/summary */
      const integ = await req(srv.base, '/api/paper-library/integrity');
      eq(integ.status, 200, 'integrity 应 200');
      must(Array.isArray(integ.body.bad) && integ.body.bad.length === 0,
        '含多区域/摘要的合法笔记不应被完整性检查报坏：' + JSON.stringify(integ.body.bad));
      must(integ.body.notes >= 1, '完整性检查应计入该笔记');

      /* 批量导出与单篇导出 manifest: formatVersion:1 与键集合不变 */
      const batchRes = await fetch(srv.base + '/api/paper-library/export?scope=all&includePdf=1');
      eq(batchRes.status, 200, '批量导出 GET 应 200');
      const batchBuf = Buffer.from(await batchRes.arrayBuffer());
      const batchEntries = readZipEntries(batchBuf);
      const bMan = JSON.parse(batchEntries.get('manifest.json').toString('utf8'));
      eq(bMan.formatVersion, 1, '批量 manifest formatVersion=1');
      eqj(Object.keys(bMan).sort(), [
        'schema', 'formatVersion', 'scope', 'paperId', 'paperLibrarySchema', 'exportedAt',
        'includePdf', 'includeDeletedNotes', 'papers', 'files', 'counts', 'skipped',
      ].sort(), '批量 manifest 顶层键集合不变');
      eqj(Object.keys(bMan.papers[0]).sort(), ['paperId', 'dir', 'noteIds', 'hasPdf', 'pdfId'].sort(),
        '批量 manifest.papers 元信息键集合不变');
      const singleRes = await fetch(srv.base +
        '/api/paper-library/papers/' + encodeURIComponent(p.id) + '/export?includePdf=0');
      eq(singleRes.status, 200, '单篇导出应 200');
      const singleEntries = readZipEntries(Buffer.from(await singleRes.arrayBuffer()));
      const sMan = JSON.parse(singleEntries.get('manifest.json').toString('utf8'));
      eq(sMan.formatVersion, 1, '单篇 manifest formatVersion=1');
      for (const k of ['schema', 'formatVersion', 'scope', 'paperId', 'paperLibrarySchema', 'exportedAt',
        'includePdf', 'includeDeletedNotes', 'papers', 'files', 'counts', 'skipped']) {
        must(Object.prototype.hasOwnProperty.call(sMan, k), '单篇 manifest 缺原键：' + k);
      }

      /* schema 与 store 行为一致：normalizeNote 通过的值应通过 paper-note.schema.json，反之 422 */
      const noteSchema = JSON.parse(fs.readFileSync(new URL('../schemas/paper-note.schema.json', import.meta.url), 'utf8'));
      eq(noteSchema.properties.extraAnchors.maxItems, 12, 'schema extraAnchors maxItems=12');
      eq(noteSchema.properties.summary.maxLength, 400, 'schema summary maxLength=400');
      const paperObj = { id: p.id, pdf: { id: p.pdf.id, pages: 2 } };
      const baseFront = {
        schema: 'paper-note/1', id: 'pn_251check', paper: p.id, pdfId: p.pdf.id, type: 'anchored',
        anchor: { page: 1, quote: 'main' }, extraAnchors: [{ page: 2, quote: 'extra' }],
        summary: 's251', tags: [], contextTaskId: null,
        createdAt: '2026-12-26T00:00:00.000Z', updatedAt: '2026-12-26T00:00:00.000Z', deletedAt: null,
      };
      const norm251 = _internalFormat.normalizeNote(baseFront, 'body', paperObj, { allowLegacySummary: true });
      eq(norm251.front.extraAnchors.length, 1, 'store 接受合法 extraAnchors');
      eq(norm251.front.summary, 's251', 'store 接受合法 summary');
      const normNo = _internalFormat.normalizeNote(Object.assign({}, baseFront, {
        extraAnchors: undefined, summary: undefined,
      }), 'body', paperObj, { allowLegacySummary: true });
      eqj(normNo.front.extraAnchors, [], 'normalizeNote 默认 extraAnchors:[]');
      eq(normNo.front.summary, '', 'normalizeNote 默认 summary:""');
      for (const [badField, badVal] of [
        ['extraAnchors', Array.from({ length: 13 }, (_, i) => ({ page: 1, quote: 'q' + i }))],
        ['summary', 's'.repeat(401)],
      ]) {
        const badFront = Object.assign({}, baseFront, { [badField]: badVal });
        const e = await expectThrow(() => _internalFormat.normalizeNote(badFront, 'body', paperObj,
          { allowLegacySummary: true }), 422, 'schema/store 不合规 ' + badField);
        void e;
      }
      /* schema 字段形状与 store 规则对应 */
      must(noteSchema.additionalProperties === false, 'schema additionalProperties:false 保持');
      eq(noteSchema.properties.summary.type, 'string', 'schema summary type=string');
      eq(noteSchema.properties.extraAnchors.type, 'array', 'schema extraAnchors type=array');
      must(JSON.stringify(noteSchema.properties.extraAnchors.items).includes('"page"'),
        'schema extraAnchors items 应含 anchor page 规则');
    } finally {
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-252 ================= */
  await ta('T-252 编辑器工具栏模板/公式/符号表插入与预览实时调用 mountNoteMath（DOM 桩）', async () => {
    /* 工具栏新动作已注册 */
    for (const act of ['noteTemplate', 'mathInline', 'mathDisplayTag', 'symbolTable']) {
      must(EDITOR_TOOLBAR.some(x => x.action === act), 'EDITOR_TOOLBAR 应含 ' + act);
    }
    const tmpl = applyMarkdownAction('', 0, 0, 'noteTemplate');
    must(tmpl.value.startsWith('# '), '模板插入应以一级标题开头');
    eq(tmpl.value, NOTE_TEMPLATE, '模板动作应插入完整 NOTE_TEMPLATE');
    eq(tmpl.selStart, tmpl.value.indexOf('\n'), '光标应位于首个待填标题行后');
    eq(tmpl.selStart, tmpl.selEnd, '模板插入光标为折叠选区');
    const tmplMid = applyMarkdownAction('前文\n后文', 3, 3, 'noteTemplate');
    must(tmplMid.value.indexOf(NOTE_TEMPLATE, 3) === 3, '模板应在光标处插入');

    /* 行内公式：有选区包裹选区；无选区插 $x$ 并选中 x */
    const miSel = applyMarkdownAction('ab CD ef', 3, 5, 'mathInline');
    eq(miSel.value, 'ab $CD$ ef', '有选区包裹为 $选区$');
    eq(miSel.selStart, 7, '选区包裹后光标在末尾');
    eq(miSel.selEnd, 7);
    const miRaw = applyMarkdownAction('xy', 1, 1, 'mathInline');
    eq(miRaw.value, 'x$x$y', '无选区插入 $x$');
    eq(miRaw.selStart, 2, '无选区选中 x 起点');
    eq(miRaw.selEnd, 3, '无选区选中 x 终点');

    /* 独立公式：带 \tag{N1} 并把光标落在 N1 占位 */
    const mdSel = applyMarkdownAction('ab a^2 b', 3, 6, 'mathDisplayTag');
    must(mdSel.value.includes('$$\na^2\n\\tag{N1}\n$$'), '有选区应插入带 \\tag{N1} 的独立公式块');
    eq(mdSel.value.slice(mdSel.selStart, mdSel.selEnd), 'N1', '光标应选中 N1 占位');
    const mdEmpty = applyMarkdownAction('', 0, 0, 'mathDisplayTag');
    must(mdEmpty.value.includes('\\tag{N1}'), '无选区也应插入 \\tag{N1} 占位');
    eq(mdEmpty.value.slice(mdEmpty.selStart, mdEmpty.selEnd), '表达式', '无选区应选中表达式占位');

    /* 符号表：含 ## 符号约定 与标准表格 */
    const stSel = applyMarkdownAction('x y', 2, 3, 'symbolTable');
    must(stSel.value.includes('## 符号约定'), '符号表应含 ## 符号约定');
    must(stSel.value.includes('| 符号 | 含义 | 备注 |'), '符号表应含表头');
    must(stSel.value.includes('|---|---|---|'), '符号表应含分隔行');
    eq(stSel.value.slice(stSel.selStart, stSel.selEnd), '$y$', '有选区时选中 $y$ 单元格内容');
    const stEmpty = applyMarkdownAction('', 0, 0, 'symbolTable');
    eq(stEmpty.value.slice(stEmpty.selStart, stEmpty.selEnd), 'x', '无选区时选中 x 占位');

    /* mountNoteMath 注入 katex spy：调用 renderToString 一次、写入 innerHTML、幂等 */
    const created = [];
    const root = {
      querySelectorAll(sel) {
        if (sel === '.lx-math') return created;
        return [];
      },
    };
    const node = {
      _attrs: new Map(),
      className: 'lx-math',
      innerHTML: '',
      textContent: 'x',
      getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; },
      setAttribute(k, v) { this._attrs.set(k, String(v)); },
    };
    node.setAttribute('data-tex', 'x=1\\tag{5}');
    node.setAttribute('data-display', '1');
    created.push(node);
    let renderCalls = 0;
    let lastOpts = null;
    const katexSpy = {
      renderToString(tex, opts) {
        renderCalls++;
        lastOpts = opts;
        return '<span class="katex">' + tex + '</span>';
      },
    };
    await mountNoteMath(root, { katex: katexSpy });
    eq(renderCalls, 1, 'mountNoteMath 应调用 katex 一次');
    eq(lastOpts, { displayMode: true, throwOnError: false, strict: 'ignore', trust: false },
      'mountNoteMath 应使用固定安全参数');
    must(node.innerHTML.includes('class="katex"'), '渲染结果应写入 innerHTML');
    eq(node.getAttribute('data-math-done'), '1', '已渲染节点应标 data-math-done');
    /* 幂等：同一节点再次调用不重复渲染 */
    await mountNoteMath(root, { katex: katexSpy });
    eq(renderCalls, 1, '已带 data-math-done 的节点不得重复渲染');
    /* 再看浏览器预览路径：编辑器预览更新 innerHTML 后调用 mountNoteMath */
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const sched = makeScheduler();
      const storage = makeLocalStorage();
      const recovery = createLocalRecovery({
        storage: storage,
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      });
      const note = makeAnchoredNote('p_ed252', 'pn_ed252', '$x$', { page: 1, quote: 'q' });
      const editor = createEditorController({
        api: async () => { throw new Error('unexpected api'); },
        recovery: recovery,
        getPaperId: () => 'p_ed252', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true, onNoteUpdated: () => {}, onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      });
      const card = b.doc.createElement('div');
      card.className = 'plr-sticky';
      editor.beginEdit('pn_ed252', card);
      const bodyEl = card.querySelector('.plr-sticky-body');
      const editorEl = bodyEl._children[0];
      const ta = editorEl._children[0];
      const preview = editorEl._children[1];
      const bar = editorEl._children[2];
      const splitBtn = bar._children.find(c => c.textContent === '分栏');
      must(!!splitBtn, '编辑器工具栏应含「分栏」按钮');
      splitBtn.onclick();
      /* 让预览上的 querySelectorAll 返回一个数学占位节点，观察 mountNoteMath 调用效果 */
      const mathNode = {
        _attrs: new Map([['data-tex', 'x=1\\tag{5}'], ['data-display', '1']]),
        className: 'lx-math lx-math-display',
        innerHTML: '',
        getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; },
        setAttribute(k, v) { this._attrs.set(k, String(v)); },
      };
      let qsaCalls = 0;
      preview.querySelectorAll = function (sel) {
        if (sel === '.lx-math') { qsaCalls++; return [mathNode]; }
        return [];
      };
      ta.value = '公式 $x$';
      ta._listeners.get('input')[0]({ target: ta });
      /* 运行 200ms 预览防抖定时器 */
      let ranPreview = false;
      for (let i = 0; i < 10 && sched.pending(); i++) {
        const beforeHtml = preview.innerHTML;
        sched.runNext();
        if (preview.innerHTML !== beforeHtml && /lx-math/.test(preview.innerHTML)) { ranPreview = true; break; }
      }
      must(ranPreview || /lx-math/.test(preview.innerHTML),
        '预览 innerHTML 应更新为含 .lx-math 的 HTML：' + preview.innerHTML);
      await waitFor(function () { return mathNode.getAttribute('data-math-done') != null; }, 2000, 20);
      must(qsaCalls >= 1, '预览更新后应调用 mountNoteMath（querySelectorAll(.lx-math) 被调用）');
      /* Node 环境动态 import('/app/vendor/katex/katex.mjs') 不可用时会降级标 error 并置 data-math-done；
         注入 katex 时上面的独立用例已证明成功路径为 '1'。 */
      must(['1', 'error'].includes(mathNode.getAttribute('data-math-done')),
        '预览数学节点应被 mountNoteMath 处理并标 data-math-done：' + mathNode.getAttribute('data-math-done'));
      /* 幂等：再次触发预览刷新不会重复处理已有 data-math-done 的节点 */
      mathNode.innerHTML = 'SENTINEL';
      const beforeCalls = qsaCalls;
      ta.value = '公式 $x$ 再更新';
      ta._listeners.get('input')[0]({ target: ta });
      for (let i = 0; i < 6 && sched.pending(); i++) {
        sched.runNext();
        if (preview.innerHTML.includes('再更新')) break;
      }
      must(preview.innerHTML.includes('再更新'), '再次输入后预览应更新 innerHTML');
      await drain(3);
      must(qsaCalls > beforeCalls, '第二次预览更新仍应调用 mountNoteMath 检查节点');
      eq(mathNode.innerHTML, 'SENTINEL', '已渲染节点带 data-math-done 不得重复渲染');
      void beforeCalls;
      editor.destroy();
    });
  });

  /* ================= T-253 ================= */
  await ta('T-253 隔离端到端（片 8）：手动多区域 → 阅读器 3 处高亮 1 角标 → MCP 拦截/落库 → SSE 自动展开与 KaTeX/表格、审计 zcode（集成）', async () => {
    let srv = null, realSse = null, child = null;
    const realFetch = globalThis.fetch;
    try {
      srv = await startIsolatedServer(T);
      const p0 = await createPaperHttp(srv.base, { title: 'Slice8 E2E 253' });
      const p = await uploadPdfHttp(srv.base, p0.id, makeTestPdf(3, { marker: 't253' }));
      const manualAnchor = { page: 1, rects: [[0.1, 0.1, 0.45, 0.18]], quote: 'MainManual253Sentence' };
      const manualExtras = [
        { page: 2, rects: [[0.2, 0.2, 0.55, 0.28]], quote: 'ExtraManual253A Sentence' },
        { page: 3, rects: [[0.3, 0.3, 0.65, 0.38]], quote: 'ExtraManual253B Sentence' },
      ];
      const manual = await createNoteHttp(srv.base, p.id, {
        anchor: manualAnchor, extraAnchors: manualExtras, body: '手动多区域笔记253',
        summary: '手动多区域笔记摘要253足够十五字',
      });
      eq(manual.extraAnchors.length, 2, '手动创建笔记应含 2 个 extraAnchors');

      /* ① 阅读器对应页出现 3 处轮廓高亮但只有 1 个角标 */
      await withFakeBrowser(async (b) => {
        const root = b.doc.createElement('div');
        b.body.appendChild(root);
        const pdf = makeFakePdfFactory();
        const fetchImpl = function (url, init) {
          return realFetch(srv.base + String(url), init);
        };
        const clock = makeControlledClock(0);
        const ctl = readerPage.createReaderPageController({
          root: root, search: '?paper=' + p.id, win: b.win, doc: b.doc,
          fetchImpl: fetchImpl, channel: makeIdleChannel(), pdfFactory: pdf,
          toastFn: function () {}, now: clock.now,
          setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        });
        try {
          await ctl.start();
          await drain(8);
          eq(ctl.getState().pageState, 'reading', '阅读器应进入 reading');
          const items = pdf.state.anchors.filter(x => x.id === manual.id);
          eq(items.length, 3, '阅读器 setAnchors 应收到 3 处区域');
          eqj(items.map(x => x.page).sort((a, c) => a - c), [1, 2, 3], '3 处区域覆盖第 1/2/3 页');
          must(items.every(x => x.id === manual.id), '3 处高亮共享同一 noteId');
          eq(items.filter(x => x.badge && x.badge !== '').length, 1, '3 处高亮只应 1 个角标');
          eq(items.find(x => x.page === 1).badge, '#1', '角标只在主区域');
          /* 用真实 pdf-reader 渲染 3 页高亮：3 个外层 .plr-anchor-rect + 1 个 .plr-anchor-badge */
          const pdfMod = await import('../src/pdf-reader.js?slice8-t253-reader=' + Date.now());
          patchPdfDom(b);
          const container = b.doc.createElement('div');
          container.clientWidth = 424;
          container.getBoundingClientRect = () => ({ left: 0, top: 0, right: 800, bottom: 600, width: 800, height: 600 });
          const realReader = pdfMod.createPdfReader({
            container: container, url: '/api/paper-library/pdfs/' + p.pdf.id,
            headers: {}, pdfjsLib: makeFakePdfjs({ numPages: 3 }),
          });
          try {
            await waitFor(function () {
              const got = boxesOf(container);
              return got.boxes.length === 3 && got.boxes[0].dataset.rendered === '1';
            }, 4000, 20);
            const gotPdf = boxesOf(container);
            for (let pi = 2; pi <= 3; pi++) {
              realReader.goToPage(pi);
              await waitFor(function () {
                const bxs = boxesOf(container).boxes;
                return bxs.length === 3 && bxs[pi - 1] && bxs[pi - 1].dataset.rendered === '1';
              }, 4000, 20);
            }
            void gotPdf;
            realReader.setAnchors(pdf.state.anchors.filter(x => x.id === manual.id));
            const boxes = boxesOf(container).boxes;
            let outerCount = 0, badgeCount = 0;
            for (const box of boxes) {
              const layer = box.querySelector('.plr-anchor-layer');
              outerCount += (layer._children || []).filter(el => /(^| )plr-anchor-rect( |$)/.test(el.className || '')).length;
              badgeCount += walkEls(box).filter(el => /(^| )plr-anchor-badge( |$)/.test(el.className || '')).length;
            }
            eq(outerCount, 3, '3 页应各出现 1 处轮廓高亮（共 3 处）');
            eq(badgeCount, 1, '3 处高亮只应渲染 1 个角标');
          } finally {
            try { realReader.destroy(); } catch (_) {}
            await drain(3);
          }
        } finally {
          try { ctl.destroy(); } catch (_) {}
        }
      });

      /* ② MCP 违规拦截 + 合规保存 + SSE 自动展开 + 表格/KaTeX + 审计 */
      realSse = await openSse(srv.base, '/api/paper-library/events');
      await sleep(20);
      const beforeSse = realSse.events.length;

      await withFakeBrowser(async (b) => {
        const calls = [];
        const canvasFetch = function (url, init) {
          const u = String(url);
          const full = /^https?:\/\//i.test(u) ? u : srv.base + u;
          const method = String((init && init.method) || 'GET').toUpperCase();
          calls.push({ url: u, method: method, init: init || null });
          return realFetch(full, init);
        };
        globalThis.fetch = canvasFetch;
        const mod = await import('../src/paper-library.js?slice8-t253-canvas=' + Date.now());
        const bus = makeFakeBus();
        const clock = makeControlledClock(1000);
        const es = makeFakeEventSourceClass();
        const bridge = mod.installReaderBridge({
          BroadcastChannel: bus.BroadcastChannel,
          now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
          EventSourceImpl: es.EventSourceImpl,
        });
        try {
          eq(mod.openReader(p.id, null, { mode: 'canvas-remote' }), true, '画布应打开');
          await waitFor(() => es.instances.length >= 1 && mod.getRemoteState() &&
            mod.getRemoteState().paperId === p.id, 4000, 20);
          const inst = es.instances[0];
          inst.emit('open');
          const ov = await waitFor(function () { return findOverlay(b); }, 3000, 20);
          const layer = ov.querySelector('#plrStickyLayer');
          must(!!layer, '画布应有便利贴层');
          await sleep(30);

          /* MCP save 不合规：本地拦截，零落库 */
          const mcp = await loadMcp();
          const badCalls = [];
          const bad = await mcp.callTool('paper_write_note', {
            paperId: p.id, body: '测试1',
            anchor: { page: 1, rects: [[0.1, 0.1, 0.3, 0.2]], quote: 'bad quote 253' },
            mode: 'save',
          }, { baseUrl: srv.base, fetchImpl: function (url, init) {
            badCalls.push({ url: String(url), method: String((init && init.method) || 'GET') });
            return realFetch(url, init);
          } });
          eq(bad.isError, true, '不合规 MCP save 应本地拦截');
          eq(toolPayload(bad, 'bad253').code, 'note_rule_violation', '错误码 note_rule_violation');
          eq(badCalls.length, 0, '不合规 save 必须零 HTTP');

          /* 合规 MCP save（stdio 子进程）：201 落库，含 \tag{5}/\tag{N1} 与表格 */
          child = spawnMcpChild({ LXP_BASE_URL: srv.base });
          const initC = await child.request({
            jsonrpc: '2.0', id: 'init-253', method: 'initialize',
            params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
          });
          eq(initC.result.protocolVersion, '2025-03-26');
          child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          const parts = compliantNoteParts();
          /* 2026-12-28 用户修订：推荐模板不再默认带符号表，本用例单独附一张管道表格以验证卡片表格渲染 */
          const body253WithTable = parts.body + '\n\n| 符号 | 含义 |\n|---|---|\n| $T_{im\\ell}$ | 耦合张量 |\n';
          const saveRes = await child.request({
            jsonrpc: '2.0', id: 'save-253', method: 'tools/call',
            params: {
              name: 'paper_write_note',
              arguments: {
                paperId: p.id, body: body253WithTable, summary: parts.summary,
                anchor: { page: 1, rects: [[0.4, 0.4, 0.8, 0.5]], quote: 'MCP compliant quote 253' },
                tags: ['e2e253'], mode: 'save',
              },
            },
          }, 10000);
          eq(saveRes.result.isError, false, '合规 MCP save 应成功：' + JSON.stringify(saveRes.result));
          const savedPayload = toolPayload(saveRes.result, 'saved253');
          const noteId = savedPayload.noteId;
          must(typeof noteId === 'string' && /^pn_/.test(noteId), 'save 应返回 noteId');

          /* 真实 SSE note-created id-only */
          const evs = await realSse.waitFor(function (events) {
            return events.slice(beforeSse).some(function (e) {
              if (e.event !== 'change') return false;
              try {
                const d = JSON.parse(e.data);
                return d.type === 'note-created' && d.paperId === p.id && d.noteId === noteId;
              } catch (_) { return false; }
            });
          }, 3000);
          const ev = evs.slice(beforeSse).find(function (e) {
            if (e.event !== 'change') return false;
            try {
              const d = JSON.parse(e.data);
              return d.type === 'note-created' && d.paperId === p.id && d.noteId === noteId;
            } catch (_) { return false; }
          });
          const evPayload = JSON.parse(ev.data);
          eqj(Object.keys(evPayload).sort(), ['actor', 'at', 'noteId', 'paperId', 'seq', 'type', 'v'],
            'SSE note-created data 白名单键');
          must(!ev.data.includes('katex') && !ev.data.includes('高斯基'),
            'SSE data 不得包含笔记正文/摘要');

          /* 画布经 SSE 自动展开（新笔记入 layout、GET 重拉、渲染卡片） */
          const putsBefore = calls.filter(c => c.method === 'PUT' && /\/layout$/.test(c.url)).length;
          inst.emit('change', {
            v: 1, seq: 1, type: 'note-created', paperId: p.id, noteId: noteId,
            actor: 'zcode', at: new Date().toISOString(),
          });
          clock.advance(150);
          await waitFor(function () {
            return calls.filter(c => c.method === 'PUT' && /\/layout$/.test(c.url)).length > putsBefore;
          }, 5000, 25);
          await waitFor(function () {
            return layer._children.some(c => c.dataset && c.dataset.note === noteId);
          }, 3000, 20);
          const card = layer._children.find(c => c.dataset.note === noteId);
          must(!!card, 'SSE 自动展开应创建新笔记卡片');
          const html = card._html || '';
          must(/<table class="lx-md-table">/.test(html), '卡片应渲染 Markdown 表格：' + html);
          must(/class="lx-math/.test(html), '卡片应渲染数学占位 .lx-math：' + html);
          must(/\\tag\{5\}/.test(html) || /data-tex="[^"]*\\tag\{5\}/.test(html), '卡片公式应含 \\tag{5} 原文');
          eq(mod.getRemoteState().paperId, p.id, '画布仍绑定同篇论文');

          /* KaTeX 真实编译：用 vendor 模块挂载占位节点，产出 .katex 节点 */
          const katexMod = await import(new URL('../vendor/katex/katex.mjs', import.meta.url).href);
          const katex = katexMod.default || katexMod;
          const mNode = {
            _attrs: new Map([['data-tex', 'x = 1 \\tag{5}'], ['data-display', '1']]),
            className: 'lx-math lx-math-display',
            innerHTML: '',
            getAttribute(k) { return this._attrs.has(k) ? this._attrs.get(k) : null; },
            setAttribute(k, v) { this._attrs.set(k, String(v)); },
          };
          const mRoot = { querySelectorAll(sel) { return sel === '.lx-math' ? [mNode] : []; } };
          await mountNoteMath(mRoot, { katex: katex });
          must(/class="katex"/.test(mNode.innerHTML), 'KaTeX 编译应产出 .katex 节点');
          must(mNode.innerHTML.includes('5'), 'KaTeX 输出应含式号 5');
        } finally {
          try { if (typeof mod.closeReader === 'function') await mod.closeReader(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(3);
        }
      });

      /* 写审计 actor=zcode */
      const auditFile = path.join(srv.root, '_audit', new Date().toISOString().slice(0, 7) + '.jsonl');
      const rows = fs.readFileSync(auditFile, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l));
      const wrow = rows.filter(r => r.action === 'create' && r.paper === p.id && r.actor === 'zcode');
      eq(wrow.length, 1, '审计应恰有 1 条 zcode 创建的合规笔记');
      must(typeof wrow[0].note === 'string' && /^pn_/.test(wrow[0].note), '审计记录 noteId');

      if (child) {
        child.child.stdin.end();
        const exit = await child.waitExit(3000);
        must(exit && exit.code === 0, 'MCP 子进程应 exit 0，实得 ' + JSON.stringify(exit));
        child = null;
      }
    } finally {
      if (child) {
        try { child.child.stdin.end(); } catch (_) {}
        try { child.kill(); } catch (_) {}
      }
      if (realSse) { try { await realSse.close(); } catch (_) {} }
      if (srv) { try { await srv.close(); } catch (_) {} }
    }
  });

  /* ================= T-254 ================= */
  await ta('T-254 编辑器保存 extraAnchors/summary 草稿、失败恢复含新字段、409 不硬写，重锚 UI 子锚 override（DOM 桩）', async () => {
    /* A) 编辑器保存带 summary/extraAnchors + 双 base；失败后本地草稿恢复含新字段；409 不自动覆盖 */
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const sched = makeScheduler();
      const storage = makeLocalStorage();
      const recovery = createLocalRecovery({
        storage: storage, now: () => 100000,
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      });
      const paperId = 'p_ed254';
      let note = makeAnchoredNote(paperId, 'pn_ed254', 'server body 254', {
        page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q254',
      });
      note.summary = '';
      note.extraAnchors = [];
      const patches = [];
      let mode = 'success';
      const api = async (path, opts) => {
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        if (path === '/api/paper-library/notes/pn_ed254' && method === 'PATCH') {
          patches.push(body);
          if (mode === 'network') {
            const e = new Error('offline'); e.status = 503;
            throw e;
          }
          if (mode === '409') {
            const e = new Error('conflict');
            e.status = 409; e.code = 'updated_at_mismatch';
            e.serverVersion = { updatedAt: 'T_srv2', contentHash: 'H_srv2' };
            throw e;
          }
          const next = Object.assign({}, note, {
            body: body.body, tags: body.tags || note.tags,
            summary: body.summary !== undefined ? body.summary : note.summary,
            extraAnchors: body.extraAnchors !== undefined ? body.extraAnchors : note.extraAnchors,
            updatedAt: 'T_new', contentHash: 'H_new',
          });
          note = next;
          return { note: next };
        }
        if (path === '/api/paper-library/notes/pn_ed254' && method === 'GET') {
          return {
            note: Object.assign({}, note, {
              body: 'server newer body', updatedAt: 'T_srv2', contentHash: 'H_srv2',
            }),
          };
        }
        throw new Error('unexpected ' + method + ' ' + path);
      };
      const updated = [];
      const editor = createEditorController({
        api: api, recovery: recovery,
        getPaperId: () => paperId, getSessionToken: () => 1, isCurrent: () => true,
        findNote: id => (id === 'pn_ed254' ? note : null), getNotes: () => [note],
        hasPdf: () => true, confirmDiscard: () => true,
        onNoteUpdated: n => { updated.push(n); note = n; }, onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      });
      const card = b.doc.createElement('div');
      card.className = 'plr-sticky';
      editor.beginEdit('pn_ed254', card);
      const bodyEl = card.querySelector('.plr-sticky-body');
      const editorEl = bodyEl._children[0];
      const ta = editorEl._children[0];
      ta.value = 'draft body 254';
      ta._listeners.get('input')[0]({ target: ta });
      const summaryText = '草稿摘要254内容足够十五字以上说明主题';
      editor.setSummary(summaryText);
      const extraA = { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'extra A 254' };
      editor.setExtraAnchors([extraA]);
      eq(editor.getDraft().summary, summaryText, 'getDraft 应含 summary');
      eqj(editor.getDraft().extraAnchors, [extraA], 'getDraft 应含 extraAnchors');

      /* 成功保存：PATCH 携带 summary/extraAnchors 与双 base */
      const ok = await editor.save();
      eq(ok.status, 'saved', '保存应成功：' + JSON.stringify(ok));
      eq(patches.length, 1, '应发 1 次 PATCH');
      const pb = patches[0];
      eq(pb.body, 'draft body 254', 'PATCH body');
      eq(pb.summary, summaryText, 'PATCH 携带草稿 summary');
      eqj(pb.extraAnchors, [extraA], 'PATCH 携带草稿 extraAnchors');
      eq(pb.baseUpdatedAt, '2026-12-23T00:00:00.000Z', 'PATCH 携带 baseUpdatedAt');
      eq(pb.baseContentHash, 'sha256:test-pn_ed254', 'PATCH 携带 baseContentHash');
      eq(updated.length, 1, '保存成功回调 onNoteUpdated');

      /* 保存失败（503）：草稿恢复数据含 extraAnchors/summary */
      editor.beginEdit('pn_ed254', card);
      const ta2 = card.querySelector('.plr-sticky-body')._children[0]._children[0];
      ta2.value = 'draft fail 254';
      ta2._listeners.get('input')[0]({ target: ta2 });
      const extraB = { page: 3, rects: [[0.3, 0.3, 0.6, 0.4]], quote: 'extra B 254' };
      const summary2 = '失败保留摘要254内容足够十五字以上';
      editor.setSummary(summary2);
      editor.setExtraAnchors([extraB]);
      mode = 'network';
      const fail = await editor.save();
      eq(fail.status, 'unsaved', '503 保存失败应返回 unsaved：' + JSON.stringify(fail));
      const draftRaw = storage.getItem(DRAFT_KEY_PREFIX + paperId + '.pn_ed254');
      must(!!draftRaw, '保存失败后应写入本地草稿恢复数据');
      const draftSaved = JSON.parse(draftRaw);
      eq(draftSaved.body, 'draft fail 254', '恢复草稿含正文');
      eq(draftSaved.summary, summary2, '恢复草稿应含 summary');
      eqj(draftSaved.extraAnchors, [extraB], '恢复草稿应含 extraAnchors');
      eq(draftSaved.baseUpdatedAt, 'T_new', '恢复草稿含失败前的 baseUpdatedAt');
      editor.confirmDiscardIfNeeded();

      /* 409 冲突：不自动重试覆盖服务端新内容，进入冲突态 */
      mode = '409';
      const card2 = b.doc.createElement('div');
      card2.className = 'plr-sticky';
      editor.beginEdit('pn_ed254', card2);
      const ta3 = card2.querySelector('.plr-sticky-body')._children[0]._children[0];
      ta3.value = 'draft conflict 254';
      ta3._listeners.get('input')[0]({ target: ta3 });
      const patchesBefore = patches.length;
      const conflict = await editor.save();
      eq(conflict.status, 'conflict', '409 应返回 conflict：' + JSON.stringify(conflict));
      eq(patches.length, patchesBefore + 1, '409 不得自动重试 PATCH');
      must(!!editor.getConflictView(), '409 后应进入冲突对比态');
      await sleep(30);
      eq(patches.length, patchesBefore + 1, '延迟后仍不得自动覆盖 PATCH');
      editor.destroy();
    });

    /* B) layoutSaver 409：不自动重试覆盖 */
    {
      const sched = makeScheduler();
      let puts = 0;
      const saver = createLayoutSaver({
        put: async function () {
          puts++;
          const e = new Error('conflict');
          e.status = 409; e.code = 'updated_at_mismatch';
          e.serverVersion = { updatedAt: 'T9' };
          throw e;
        },
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      });
      const ctx = {
        paperId: 'p_lay254', session: 1,
        layoutRef: { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1' },
        snapshot: function () { return { canvas: { x: 0, y: 0, zoom: 1 }, notes: {} }; },
        isActive: function () { return true; },
      };
      await saver.saveNow(ctx, false);
      eq(puts, 1, '首次布局保存 PUT 1 次');
      must(!!saver.getConflict(ctx), '409 后应记录布局冲突');
      saver.schedule(ctx, 0);
      eq(sched.pending(), 0, '布局 409 后不得自动排重试定时器');
      eq(puts, 1, '布局 409 后不得自动重试覆盖');
    }

    /* C) 重锚界面：显示各附加锚点状态行，可对子项填 override 页码后提交 */
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/paper-library.js?slice8-t254-reanchor=' + Date.now());
      const commits = [];
      globalThis.fetch = function (url, init) {
        const u = String(url);
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (u.indexOf('/reanchor/commit') >= 0 && method === 'POST') {
          commits.push(JSON.parse(init.body));
          return Promise.resolve(mkRes({ results: [{ noteId: 'pn_re254', action: 'override', stale: false }] }, 200));
        }
        if (u === '/api/paper-library/papers' || u.indexOf('/api/paper-library/papers?') === 0) {
          return Promise.resolve(mkRes({ papers: [], total: 0 }));
        }
        if (/\/api\/paper-library\/papers\/[^/]+$/.test(u)) {
          return Promise.resolve(mkRes({ paper: { id: 'p_re254', title: 'Reanchor 254' }, notes: [], layout: null }));
        }
        return Promise.resolve(mkRes({}, 200));
      };
      const plan = {
        token: 'ra_test254', baseUpdatedAt: 'T0', newPages: 4,
        summary: { remap: 0, stale: 1 },
        items: [{
          noteId: 'pn_re254', type: 'anchored', action: 'remap', oldPage: 1, newPage: 1,
          reason: '主锚唯一命中',
          extraPlans: [
            { index: 0, oldPage: 2, newPage: 2, status: 'remap', quote: 'q0', reason: '唯一命中' },
            { index: 1, oldPage: 3, newPage: 3, status: 'stale', quote: 'q1', reason: '未找到', candidates: [1, 4] },
          ],
        }],
      };
      const ui = mod.openReanchorDialog('p_re254', plan);
      try {
        const all = walkEls(ui.dialog);
        const exRows = all.filter(el => /plb-reanchor-extra-row/.test(el.className || ''));
        eq(exRows.length, 2, '重锚界面应为每个附加锚点显示状态行');
        must(exRows[0]._children.some(c => /附加锚点 #1/.test(c.textContent) && /重定位/.test(c.textContent)),
          '子锚 0 状态行应显示「附加锚点 #1」与重定位');
        must(exRows[1]._children.some(c => /附加锚点 #2/.test(c.textContent) && /待人工核对/.test(c.textContent)),
          '子锚 1 状态行应显示「附加锚点 #2」与待人工核对');
        must(exRows[1]._children.some(c => /候选页：1、4/.test(c.textContent)), 'stale 子锚应显示候选页');
        eq(ui.extraRows.length, 1, '仅 stale 子锚有 override 页码输入');
        eq(ui.extraRows[0].extraIndex, 1, 'override 输入对应子锚 index 1');
        ui.extraRows[0].input.value = '4';
        ui.confirmBtn.onclick();
        await waitFor(() => commits.length === 1, 2000, 20);
        const body = commits[0];
        eq(body.token, 'ra_test254', 'commit 携带 token');
        eq(body.baseUpdatedAt, 'T0', 'commit 携带 baseUpdatedAt');
        eq(body.confirm, true, 'commit confirm:true');
        eqj(body.overrides, { pn_re254: { extra: { '1': 4 } } }, '子锚 override 应按新格式 extra 下标传页码');
      } finally {
        try { ui.dialog.remove(); } catch (_) {}
      }
    });

    /* D) 编辑器区域篮（修复回归 K-106 / F-84）：已有笔记可设主/移除/加入当前选区并随保存提交 */
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const sched = makeScheduler();
      const storage = makeLocalStorage();
      const recovery = createLocalRecovery({
        storage: storage, now: () => 120000,
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      });
      const paperId = 'p_ed254b';
      const noteId = 'pn_ed254b';
      let note = makeAnchoredNote(paperId, noteId, 'body 254b', {
        page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'main 254b',
      });
      note.extraAnchors = [{ page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'extra 254b' }];
      note.summary = '';
      let pending = { page: 3, rects: [[0.3, 0.3, 0.5, 0.4]], quote: 'pending 254b' };
      const patches = [];
      const api = async (path, opts) => {
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        if (path === '/api/paper-library/notes/' + noteId && method === 'PATCH') {
          patches.push(body);
          const next = Object.assign({}, note, {
            body: body.body, tags: body.tags || note.tags,
            summary: body.summary !== undefined ? body.summary : note.summary,
            anchor: body.anchor !== undefined ? body.anchor : note.anchor,
            extraAnchors: body.extraAnchors !== undefined ? body.extraAnchors : note.extraAnchors,
            updatedAt: 'T_new_b', contentHash: 'H_new_b',
          });
          note = next;
          return { note: next };
        }
        throw new Error('unexpected ' + method + ' ' + path);
      };
      const editor = createEditorController({
        api: api, recovery: recovery,
        getPaperId: () => paperId, getSessionToken: () => 1, isCurrent: () => true,
        findNote: id => (id === noteId ? note : null), getNotes: () => [note],
        hasPdf: () => true, confirmDiscard: () => true,
        onNoteUpdated: n => { note = n; }, onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
        getPendingSelection: () => pending,
        consumeSelection: () => { pending = null; },
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      });
      const card = b.doc.createElement('div');
      card.className = 'plr-sticky';
      editor.beginEdit(noteId, card);
      const editorEl = card.querySelector('.plr-sticky-body')._children[0];
      const basket = walkEls(editorEl).find(el => /plr-region-basket/.test(el.className || ''));
      must(!!basket, '编辑器应渲染多区域锚点篮');
      const rowCount = () => walkEls(basket).filter(el => /plr-region-row/.test(el.className || '')).length;
      eq(rowCount(), 2, '区域篮初始应显示主区域 + 1 个附加区域');
      const extraRow0 = walkEls(basket).find(el => /plr-region-row/.test(el.className || '') && /\bextra\b/.test(el.className || ''));
      must(!!extraRow0, '区域篮应渲染附加区域行');
      walkEls(extraRow0).find(el => /plr-region-promote/.test(el.className || '')).onclick();
      eq(editor.getRegionDraft().anchor.page, 2, '点「设为主区域」后 anchor.page 应为 2');
      eqj(editor.getRegionDraft().extraAnchors.map(a => a.page), [1], '原主锚应落入附加区域');
      const extraRowAfter = walkEls(basket).find(el => /plr-region-row/.test(el.className || '') && /\bextra\b/.test(el.className || ''));
      walkEls(extraRowAfter).find(el => /plr-region-remove/.test(el.className || '')).onclick();
      eq(editor.getRegionDraft().extraAnchors.length, 0, '点「移除」后附加区域应移除');
      eq(editor.getRegionDraft().anchor.page, 2, '移除附加区域不影响主区域');
      const addBtn = walkEls(basket).find(el => /plr-region-add/.test(el.className || ''));
      must(!!addBtn, '编辑器区域篮应有「加入当前选区」按钮');
      addBtn.onclick();
      eq(editor.getRegionDraft().extraAnchors.length, 1, '点「加入当前选区」应加入新附加区域');
      eq(editor.getRegionDraft().extraAnchors[0].page, 3, '新附加区域应为当前选区第 3 页');
      eq(pending, null, '加入后应消费当前选区（避免重复加入）');
      eq(rowCount(), 2, '整理后应显示 2 个区域行');
      const saved = await editor.save();
      eq(saved.status, 'saved', '区域整理后保存应成功：' + JSON.stringify(saved));
      eq(patches.length, 1, '应发 1 次 PATCH');
      eq(patches[0].anchor.page, 2, 'PATCH 应携带整理后的主锚');
      eqj(patches[0].extraAnchors.map(a => a.page), [3], 'PATCH 应携带整理后的 extraAnchors');

      /* 移除最后一个区域：禁用保存并提示；重新加入选区后恢复 */
      const card2 = b.doc.createElement('div');
      card2.className = 'plr-sticky';
      editor.beginEdit(noteId, card2);
      const editorEl2 = card2.querySelector('.plr-sticky-body')._children[0];
      const basket2 = walkEls(editorEl2).find(el => /plr-region-basket/.test(el.className || ''));
      const extraRow2 = walkEls(basket2).find(el => /plr-region-row/.test(el.className || '') && /\bextra\b/.test(el.className || ''));
      walkEls(extraRow2).find(el => /plr-region-remove/.test(el.className || '')).onclick();
      const mainRow2 = walkEls(basket2).find(el => /plr-region-row/.test(el.className || '') && /\bmain\b/.test(el.className || ''));
      walkEls(mainRow2).find(el => /plr-region-remove/.test(el.className || '')).onclick();
      eq(editor.getRegionDraft().anchor, null, '移除唯一区域后主锚应为 null');
      const saveBtn2 = editorEl2._children[2]._children[0];
      eq(saveBtn2.disabled, true, '缺少主区域时应禁用保存按钮');
      const beforeReject = patches.length;
      const rejected = await editor.save();
      eq(rejected.status, 'rejected', '缺少主区域时保存应被拒绝');
      must(/缺少主区域锚点/.test(rejected.message || ''), '应提示缺少主区域锚点：' + rejected.message);
      eq(patches.length, beforeReject, '缺少主区域时不得发 PATCH');
      pending = { page: 4, rects: [[0.4, 0.4, 0.6, 0.5]], quote: 'pending 4 254b' };
      walkEls(basket2).find(el => /plr-region-add/.test(el.className || '')).onclick();
      eq(editor.getRegionDraft().anchor.page, 4, '重新加入选区应成为新主锚');
      eq(saveBtn2.disabled, false, '重新有主区域后应恢复保存按钮');
      editor.destroy();
    });

    /* E) 改锚流程区域篮（修复回归 K-106 / F-84）：阅读器改锚栏可累积/设主/移除并带双 base 提交 */
    await withFakeBrowser(async (b) => {
      const pid = 'p_ra254';
      const nid = 'pn_ra254';
      let current = makeAnchoredNote(pid, nid, '# 改锚笔记 254', {
        page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: '原主锚 254',
      });
      current.extraAnchors = [{ page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: '附加 254 A' }];
      const paper = makeReadyPaper(pid, 'Reanchor Basket 254', 4);
      const layout = {
        schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 },
        notes: { [nid]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T_srv_254',
      };
      const patches = [];
      const fetchImpl = function (url, init) {
        const u = String(url), method = String((init && init.method) || 'GET').toUpperCase();
        if (method === 'GET' && u === '/api/paper-library/papers/' + pid)
          return Promise.resolve(mkRes({
            paper: paper, notes: [current], layout: layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (method === 'GET' && /\/api\/paper-library\/papers\/[^/]+\/links$/.test(u))
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        if (method === 'GET' && /\/api\/paper-library\/papers\/[^/]+\/notes$/.test(u))
          return Promise.resolve(mkRes({ notes: [current] }));
        if (method === 'PATCH' && u === '/api/paper-library/notes/' + nid) {
          const body = JSON.parse(init.body);
          patches.push(body);
          current = Object.assign({}, current, {
            anchor: body.anchor, extraAnchors: body.extraAnchors,
            updatedAt: 'T2_254', contentHash: 'H2_254',
          });
          return Promise.resolve(mkRes({ note: current }));
        }
        if (method === 'GET' && u.indexOf('/api/paper-library/pdfs/') === 0)
          return Promise.resolve({ ok: true, status: 200, blob: () => Promise.resolve(new Blob(['%PDF-1.4'])) });
        if (method === 'GET' && u.indexOf('/api/attachments/summary') === 0)
          return Promise.resolve(mkRes({ tasks: {} }));
        if (method === 'PUT')
          return Promise.resolve(mkRes({ layout: Object.assign({}, layout, { updatedAt: 'T3_254' }) }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      globalThis.fetch = fetchImpl;
      const mod = await import('../src/paper-library.js?slice8-t254-reanchor-basket=' + Date.now());
      try {
        mod.openReader(pid);
        await waitFor(function () {
          const ov = findOverlay(b);
          if (!ov) return false;
          const layer = ov.querySelector('#plrStickyLayer');
          return layer._children.some(c => c.dataset && c.dataset.note === nid);
        }, 3000, 20);
        const ov = findOverlay(b);
        const card = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset && c.dataset.note === nid);
        const editStub = card.querySelector('[data-act="edit"]');
        must(typeof editStub.onclick === 'function', '卡片缺编辑按钮回调');
        editStub.onclick();
        const bodyEl = card.querySelector('.plr-sticky-body');
        must(bodyEl._children.length >= 1, '编辑器未渲染到卡片');
        const editorEl = bodyEl._children[0];
        const edBasket = walkEls(editorEl).find(el => /plr-region-basket/.test(el.className || ''));
        must(!!edBasket, '编辑器应渲染区域篮');
        eq(walkEls(edBasket).filter(el => /plr-region-row/.test(el.className || '')).length, 2,
          '编辑器区域篮应显示已有主锚与附加锚');
        const reBtn = walkEls(editorEl).find(x => x.textContent === '改锚点' && typeof x.onclick === 'function');
        must(!!reBtn, '编辑器缺「改锚点」按钮');
        reBtn.onclick();
        const host = ov.querySelector('#plrPdf');
        const bar = host._children.find(c => /plr-reanchor-bar/.test(c.className || ''));
        must(!!bar, '改锚点栏应创建');
        const rbBasket = walkEls(bar).find(el => /plr-reanchor-basket/.test(el.className || ''));
        must(!!rbBasket, '改锚点栏应渲染区域篮');
        const rbRowCount = () => walkEls(rbBasket).filter(el => /plr-region-row/.test(el.className || '')).length;
        eq(rbRowCount(), 2, '改锚栏区域篮应显示主区域 + 1 个附加区域');
        mod.handleSelection({ page: 4, pageLabel: '4', rects: [[0.2, 0.2, 0.6, 0.3]], quote: '改锚新增选区 254' });
        walkEls(rbBasket).find(el => /plr-region-add/.test(el.className || '')).onclick();
        eq(rbRowCount(), 3, '改锚栏「加入当前选区」后应新增一行区域');
        const extraPromoteRow = walkEls(rbBasket).find(el => /plr-region-row/.test(el.className || '') && /\bextra\b/.test(el.className || ''));
        walkEls(extraPromoteRow).find(el => /plr-region-promote/.test(el.className || '')).onclick();
        const mainLabel = walkEls(rbBasket).find(el => /plr-region-row/.test(el.className || '') && /\bmain\b/.test(el.className || ''));
        must(walkEls(mainLabel).some(el => /plr-region-label/.test(el.className || '') && /第 2 页/.test(el.textContent || '')),
          '改锚栏设为主区域后主区域应显示第 2 页');
        const extraRows = walkEls(rbBasket).filter(el => /plr-region-row/.test(el.className || '') && /\bextra\b/.test(el.className || ''));
        const oldMainRow = extraRows.find(el => walkEls(el).some(x => /plr-region-label/.test(x.className || '') && /第 1 页/.test(x.textContent || '')));
        must(!!oldMainRow, '原主锚落入附加区域行');
        walkEls(oldMainRow).find(el => /plr-region-remove/.test(el.className || '')).onclick();
        eq(rbRowCount(), 2, '改锚栏移除附加区域后应剩 2 行');
        const saveBtn = walkEls(bar).find(el => el.textContent === '保存锚点' && typeof el.onclick === 'function');
        must(!!saveBtn, '改锚栏应有「保存锚点」按钮');
        saveBtn.onclick();
        await waitFor(() => patches.length === 1, 2000, 20);
        eq(patches[0].anchor.page, 2, '改锚提交主锚应为第 2 页');
        eqj(patches[0].extraAnchors.map(a => a.page), [4], '改锚提交额外区域应只剩第 4 页');
        eq(patches[0].baseUpdatedAt, '2026-12-23T00:00:00.000Z', '改锚提交应带 baseUpdatedAt');
        eq(patches[0].baseContentHash, 'sha256:test-pn_ra254', '改锚提交应带 baseContentHash');
      } finally {
        try { await mod.closeReader(); } catch (_) {}
        await drain(3);
      }
    });
  });
}
