/* 切片 5：双窗口集成与画布 canvas-remote（K-57 / WP-13）
   填 T-97、T-98、T-101..T-108、T-110..T-114、T-116、T-118、T-119，以及 F-31/F-32/F-34/F-35
   与 T-100/T-109/T-120 的画布侧补充断言。全部用一次性临时目录、假总线/假 DOM/假 fetch，不碰真实数据。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  tick, drain, deferred, mkRes, makeLocalStorage, makePaper, makeSummaryNote,
  makeAnchoredNote, makeScheduler, makeControlledClock, makeFakeBus,
  makeFakeStorageBus, withFakeBrowser,
} from './helpers-paper-ui.mjs';
import * as live from '../src/paper-live-channel.js';
import * as readerPage from '../src/reader-page.js';
import * as math from '../src/paper-canvas-math.js';
import { createApp } from '../server.js';
import { listenOnFetchSafePort } from './suite-server.mjs';

let importSeq = 0;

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
function hasClass(el, cls) {
  if (!el) return false;
  if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains(cls)) return true;
  return (' ' + String(el.className || '') + ' ').indexOf(' ' + cls + ' ') >= 0;
}
function findByClass(root, cls) {
  return walkEls(root, []).filter(el => hasClass(el, cls));
}
function textOf(root) {
  const parts = [];
  if (!root) return '';
  if (typeof root.textContent === 'string' && root.textContent) parts.push(root.textContent);
  for (const el of walkEls(root, [])) {
    if (typeof el.textContent === 'string' && el.textContent) parts.push(el.textContent);
    if (typeof el.title === 'string' && el.title) parts.push(el.title);
  }
  return parts.join('\n');
}
function toastTexts(b) {
  const out = [];
  for (const el of b.body._children || []) {
    if (String(el.className || '') === 'toast-wrap') out.push(textOf(el));
  }
  return out;
}
function findOverlay(b, cls) {
  return (b.body._children || []).find(c => hasClass(c, cls));
}
function overlaysOf(b, cls) {
  return (b.body._children || []).filter(c => hasClass(c, cls));
}
function makeReadyPaper(id, title) {
  const p = makePaper(id, title);
  p.pdfStatus = 'ready';
  p.pdf = { id: 'sha256:' + 'a'.repeat(64), filename: 'demo.pdf', size: 1234, pages: 3 };
  return p;
}
function makeBall(doc, noteId) {
  const el = doc.createElement('button');
  el.className = 'plr-ball';
  el.dataset.note = noteId;
  return el;
}
async function waitFor(fn, label) {
  for (let i = 0; i < 240; i++) {
    if (fn()) return;
    await tick();
  }
  throw new Error('等待超时：' + (label || ''));
}

function makePdf(pageCount, marker) {
  const objs = {};
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  const kids = [];
  let next = 4;
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  for (let i = 0; i < pageCount; i++) {
    const contentId = next++;
    const pageId = next++;
    const text = 'BT /F1 12 Tf 72 720 Td (Page ' + (i + 1) + ' ' + (marker || 'dual') + ') Tj ET';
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

async function startServer(T) {
  const dataDir = T.tmp('dual-data');
  const paperLibraryRoot = T.tmp('dual-plib');
  const { app } = createApp({ dataDir, token: 't', paperLibraryRoot });
  const srv = await listenOnFetchSafePort(app);
  return {
    base: 'http://127.0.0.1:' + srv.address().port,
    root: paperLibraryRoot,
    dataDir,
    close: () => new Promise(r => { if (srv.closeAllConnections) srv.closeAllConnections(); srv.close(r); }),
  };
}

/* 内存假文献库 HTTP：同时供画布（global fetch）与阅读器（fetchImpl）使用 */
function makeFakeLibrary() {
  const papers = new Map();
  const notes = new Map();
  const layouts = new Map();
  const calls = [];
  const puts = [];
  const posts = [];
  const patches = [];
  let noteSeq = 0;
  let revSeq = 0;
  let patchFail = null;

  function addPaper(paper, noteList, layout) {
    papers.set(paper.id, paper);
    notes.set(paper.id, (noteList || []).slice());
    const lay = layout ? deep(layout) : {
      schema: 'paper-layout/1', paper: paper.id,
      canvas: { x: 0, y: 0, zoom: 1 }, notes: {},
      updatedAt: '2026-12-23T00:00:00.000Z',
    };
    layouts.set(paper.id, lay);
    return paper;
  }
  function findNote(nid) {
    for (const [pid, list] of notes) {
      const n = list.find(x => x.id === nid);
      if (n) return { pid: pid, note: n };
    }
    return null;
  }
  function fetchImpl(url, init) {
    const u = String(url);
    const pathOnly = u.split('?')[0];
    const method = String((init && init.method) || 'GET').toUpperCase();
    let body = null;
    if (init && typeof init.body === 'string') {
      try { body = JSON.parse(init.body); } catch (_) { body = init.body; }
    }
    calls.push({ method: method, url: u, path: pathOnly, body: body });
    let m;
    if (method === 'GET' && pathOnly === '/api/paper-library/papers') {
      return Promise.resolve(mkRes({ papers: deep(Array.from(papers.values())), total: papers.size }));
    }
    if (method === 'GET' && (m = /^\/api\/paper-library\/papers\/([^/]+)$/.exec(pathOnly))) {
      const pid = decodeURIComponent(m[1]);
      const p = papers.get(pid);
      if (!p) return Promise.resolve(mkRes({ error: 'not found' }, 404));
      return Promise.resolve(mkRes({ paper: deep(p), notes: deep(notes.get(pid) || []), layout: deep(layouts.get(pid)) }));
    }
    if (method === 'GET' && (m = /^\/api\/paper-library\/papers\/([^/]+)\/layout$/.exec(pathOnly))) {
      const pid = decodeURIComponent(m[1]);
      return Promise.resolve(mkRes({ layout: deep(layouts.get(pid)) }));
    }
    if (method === 'PUT' && (m = /^\/api\/paper-library\/papers\/([^/]+)\/layout$/.exec(pathOnly))) {
      const pid = decodeURIComponent(m[1]);
      puts.push({ pid: pid, body: deep(body), url: u });
      const saved = {
        schema: 'paper-layout/1', paper: pid,
        canvas: body.canvas, notes: body.notes,
        updatedAt: '2026-12-23T00:00:0' + (++revSeq) + '.000Z',
      };
      layouts.set(pid, saved);
      return Promise.resolve(mkRes({ layout: deep(saved) }));
    }
    if (method === 'GET' && (m = /^\/api\/paper-library\/papers\/([^/]+)\/notes$/.exec(pathOnly))) {
      const pid = decodeURIComponent(m[1]);
      return Promise.resolve(mkRes({ notes: deep(notes.get(pid) || []) }));
    }
    if (method === 'POST' && (m = /^\/api\/paper-library\/papers\/([^/]+)\/notes$/.exec(pathOnly))) {
      const pid = decodeURIComponent(m[1]);
      posts.push({ pid: pid, body: deep(body), url: u });
      const made = (body && body.type === 'paper-summary')
        ? makeSummaryNote(pid, 'pn_srv' + (++noteSeq), (body && body.body) || '')
        : makeAnchoredNote(pid, 'pn_srv' + (++noteSeq), (body && body.body) || '',
          (body && body.anchor) || { page: 1, rects: [], quote: '' });
      if (body && Array.isArray(body.tags)) made.tags = body.tags.slice();
      notes.get(pid).push(made);
      return Promise.resolve(mkRes({ note: deep(made) }, 201));
    }
    if ((m = /^\/api\/paper-library\/notes\/([^/]+)$/.exec(pathOnly))) {
      const nid = decodeURIComponent(m[1]);
      const found = findNote(nid);
      if (method === 'GET') {
        if (!found) return Promise.resolve(mkRes({ error: 'not found' }, 404));
        return Promise.resolve(mkRes({ note: deep(found.note) }));
      }
      if (method === 'PATCH') {
        patches.push({ nid: nid, body: deep(body), url: u });
        if (patchFail) {
          const failRes = patchFail(nid, body);
          if (failRes) return Promise.resolve(failRes);
        }
        if (!found) return Promise.resolve(mkRes({ error: 'not found' }, 404));
        const n = found.note;
        if (body && body.body != null) n.body = body.body;
        if (body && Array.isArray(body.tags)) n.tags = body.tags.slice();
        if (body && body.anchor != null) n.anchor = deep(body.anchor);
        n.updatedAt = '2026-12-23T00:00:0' + (++revSeq) + '.000Z';
        n.contentHash = 'sha256:test-' + n.id + '-v' + revSeq;
        return Promise.resolve(mkRes({ note: deep(n) }));
      }
      if (method === 'DELETE') {
        if (!found) return Promise.resolve(mkRes({ error: 'not found' }, 404));
        notes.set(found.pid, notes.get(found.pid).filter(x => x.id !== nid));
        return Promise.resolve(mkRes({ note: deep(found.note) }));
      }
    }
    if (method === 'GET' && /\/links$/.test(pathOnly)) {
      return Promise.resolve(mkRes({ links: [], updatedAt: null, dangling: [], corrupt: false }));
    }
    return Promise.resolve(mkRes({ error: 'not found' }, 404));
  }
  return {
    fetch: fetchImpl,
    papers: papers,
    notes: notes,
    layouts: layouts,
    calls: calls,
    puts: puts,
    posts: posts,
    patches: patches,
    addPaper: addPaper,
    findNote: findNote,
    setPatchFail: function (fn) { patchFail = fn; },
  };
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
  };
  function factory(config) {
    state.opts.push(config);
    return {
      setAnchors(list) { state.anchors = Array.isArray(list) ? list.slice() : []; },
      goToAnchor(a) { state.goToAnchor.push(a); return true; },
      goToPage(p) { state.goToPage.push(p); },
      getVisibleAnchors() {
        return typeof state.visible === 'function' ? state.visible() : state.visible.slice();
      },
      clearSelection() { state.clearSelection++; },
      destroy() { state.destroyed++; },
    };
  }
  factory.state = state;
  return factory;
}

function installBridge(mod, bus, clock, extra) {
  return mod.installReaderBridge(Object.assign({
    BroadcastChannel: bus.BroadcastChannel,
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  }, extra || {}));
}

function makeRawChannel(bus, clock, instanceId) {
  const ch = live.createLiveChannel({
    instanceId: instanceId,
    BroadcastChannel: bus.BroadcastChannel,
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  });
  const inbox = [];
  ch.start({ onMessage: function (msg) { inbox.push(msg); } });
  return {
    ch: ch,
    inbox: inbox,
    send: function (type, paperId, to, payload) { return ch.send(type, paperId, to, payload); },
    close: function () { ch.close(); },
  };
}

function makeReaderLite(b, o) {
  const root = b.doc.createElement('div');
  b.body.appendChild(root);
  const pdf = makeFakePdfFactory();
  const toasts = [];
  const opens = [];
  if (!o.noWinOpen) {
    b.win.open = function () { opens.push(Array.prototype.slice.call(arguments)); return {}; };
  }
  const cfg = {
    root: root,
    search: '?paper=' + encodeURIComponent(o.paperId),
    win: b.win, doc: b.doc,
    fetchImpl: o.fetchImpl,
    pdfFactory: pdf,
    toastFn: function (m, k) { toasts.push({ m: m, k: k }); },
    now: o.clock.now, setTimeout: o.clock.setTimeout, clearTimeout: o.clock.clearTimeout,
  };
  if (o.channel) cfg.channel = o.channel;
  else {
    cfg.BroadcastChannel = o.bus.BroadcastChannel;
    if (o.instanceId) cfg.instanceId = o.instanceId;
  }
  const ctl = readerPage.createReaderPageController(cfg);
  return { ctl: ctl, root: root, pdf: pdf, toasts: toasts, opens: opens };
}

function busData(bus) {
  return bus.log.map(e => e.data);
}

function findDialog(readerEl) {
  const host = readerEl.querySelector('#plrDialogs');
  const mask = host._children.find(c => hasClass(c, 'plr-dlg-mask'));
  if (!mask) return null;
  const dlg = mask._children[0];
  const find = tag => dlg._children.find(c => String(c.tagName || '').toUpperCase() === String(tag).toUpperCase());
  const ta = find('textarea');
  const row = dlg._children.find(c => hasClass(c, 'plb-row'));
  const ok = row && row._children[0];
  const cancel = row && row._children[1];
  const title = find('h4');
  const info = dlg._children.find(c => hasClass(c, 'plr-dlg-anchor'));
  const msg = dlg._children.find(c => hasClass(c, 'plr-dlg-msg'));
  const tagsIn = find('input');
  return { host: host, mask: mask, dlg: dlg, title: title, info: info, ta: ta, msg: msg, tagsIn: tagsIn, ok: ok, cancel: cancel };
}

export async function run(T) {
  const { ta, eq } = T;

  /* ================= T-97 ================= */
  await ta('T-97 /reader 页面下发与 CSP 约束（隔离 server + reader.html/入口/Dockerfile 静态）', async () => {
    const s = await startServer(T);
    try {
      for (const p of ['/reader', '/reader/']) {
        const r = await fetch(s.base + p);
        eq(r.status, 200, p + ' 状态');
        must(/text\/html/.test(r.headers.get('content-type') || ''), p + ' content-type 应为 html');
        const csp = r.headers.get('content-security-policy') || '';
        must(csp.includes("default-src 'self'"), p + ' CSP 缺 default-src');
        must(/script-src 'self'/.test(csp), p + ' CSP 缺 script-src');
        const body = await r.text();
        must(body.includes('<script type="module" src="/app/src/reader-page.js"></script>'), p + ' 缺阅读器外置脚本');
        must(!/<style\b/i.test(body), p + ' 不得有 <style>');
        must(!/\sstyle\s*=/i.test(body), p + ' 不得有 style 属性');
      }
      const readerHtml = fs.readFileSync(new URL('../reader.html', import.meta.url), 'utf8');
      const scripts = [...readerHtml.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
      eq(scripts.length, 1, 'reader.html 应恰好一个外置 script');
      must(/\bsrc="\/app\/src\/reader-page\.js"/.test(scripts[0][1]), 'script 必须外置到 /app/src/reader-page.js');
      eq(scripts[0][2].trim(), '', '不得含内联脚本代码');
      must(!/<style\b/i.test(readerHtml), 'reader.html 不得有 <style>');
      must(!/\sstyle\s*=/i.test(readerHtml), 'reader.html 不得有 style 属性');
      must(!/importmap/i.test(readerHtml), 'reader.html 不得有 importmap');
      const links = [...readerHtml.matchAll(/<link\b[^>]*href="([^"]+)"[^>]*>/g)].map(x => x[1]);
      must(links.length >= 3 && links.every(h => h.startsWith('/app/src/')), '样式只引 /app/src/*.css');
      for (const css of ['tokens.css', 'paper-library.css', 'reader-window.css']) {
        must(links.some(h => h.endsWith(css)), 'reader.html 缺样式 ' + css);
      }
      const g = await fetch(s.base + '/app/data/data.json');
      must(g.status === 404 || g.status === 403, '/app/data/data.json 不可静态拿到：status=' + g.status);
      const indexHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
      must(!indexHtml.includes('reader-page.js'), 'index.html 不应随 /reader 改动');
      const im = /<script\b[^>]*type="importmap"[^>]*>([\s\S]*?)<\/script>/.exec(indexHtml);
      must(!!im, 'index.html 缺 importmap');
      const hash = crypto.createHash('sha256').update(im[1], 'utf8').digest('base64');
      const appRes = await fetch(s.base + '/app/');
      const appCsp = appRes.headers.get('content-security-policy') || '';
      must(appCsp.includes("'sha256-" + hash + "'"), 'CSP importmap 哈希与当前 index.html 不一致');
      must(/script-src 'self'/.test(appCsp), 'index CSP 缺 script-src');
      const df = fs.readFileSync(new URL('../../deploy/Dockerfile', import.meta.url), 'utf8');
      const rtIdx = df.lastIndexOf('FROM node:22-alpine');
      must(rtIdx > 0, 'Dockerfile 缺 runtime FROM node:22-alpine');
      const runtime = df.slice(rtIdx);
      must(runtime.includes('COPY --from=builder /build/reader.html ./reader.html'),
        'Dockerfile runtime 缺 COPY reader.html');
    } finally { await s.close(); }
  });

  /* ================= T-98 ================= */
  await ta('T-98 文献库入口打开新窗口阅读器、不单独开画布（DOM 桩）', async () => {
    const indexHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const navs = [...indexHtml.matchAll(/<button\b[^>]*data-nav="([^"]+)"/g)].map(m => m[1]);
    eq(navs, ['world', 'plan', 'month', 'week', 'today', 'library'], '顶层导航列表');
    must(!/data-nav="canvas"/.test(indexHtml) && !/打开画布/.test(indexHtml), 'UI 不得有单独打开画布入口');

    const lib = makeFakeLibrary();
    const pdfPaper = makeReadyPaper('p_pdf', 'PDF Paper');
    const urlPaper = makePaper('p_url', 'URL Paper');
    const noteY = makeAnchoredNote('p_pdf', 'pn_y', 'note y', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q' });
    lib.addPaper(pdfPaper, [noteY]);
    lib.addPaper(urlPaper, [makeSummaryNote('p_url', 'pn_u', 'url note')]);

    await withFakeBrowser(async (b) => {
      /* 2026-12-27 切片 9 契约修订（0A D-71） */
      /* 2026-12-27 切片 9 DC9-1 按论文复用窗口，0A D-71 留痕 */
      const opens = [];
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
      b.win.open = function (url, target) { opens.push([url, target]); return rw; };
      const mod = await import('../src/paper-library.js?dual-t98=' + (++importSeq));
      mod.openLibrary();
      const libEl = b.body._children.find(c => c.className === 'plb-overlay');
      must(!!libEl, '文献库浮层未创建');
      const list = libEl.querySelector('#plbList');
      const side = libEl.querySelector('#plbSide');
      function mkItem(id) {
        return { dataset: { id: id }, classList: { add() {}, remove() {} }, onclick: null };
      }
      const btnPdf = mkItem('p_pdf');
      const btnUrl = mkItem('p_url');
      let noteBtns = [];
      const noteBtnPdf = { dataset: { nid: 'pn_y' }, onclick: null };
      const noteBtnUrl = { dataset: { nid: 'pn_u' }, onclick: null };
      list.querySelectorAll = function (sel) { return sel === '.plb-item' ? [btnPdf, btnUrl] : []; };
      side.querySelectorAll = function (sel) { return sel === '.plb-note-item' ? noteBtns : []; };
      await waitFor(() => typeof btnPdf.onclick === 'function' && typeof btnUrl.onclick === 'function' && /PDF Paper/.test(list._html || ''), '列表渲染');
      try {
        /* 2026-12-27 切片 9 契约修订（0A D-71）：首次探测并导航，后两次复用只 focus / 设 hash */
        noteBtns = [noteBtnPdf];
        btnPdf.onclick();
        eq(opens.length, 1, '首次点击 PDF 标题应探测命名窗口');
        eq(opens[0], ['', 'lxp-reader-p_pdf']);
        eq(rw.replaced, ['/reader?paper=p_pdf'], '探测到空白窗口后 location.replace 到阅读器地址');
        await waitFor(() => /打开阅读/.test(side._html || '') && /pn_y/.test(side._html || ''), 'PDF 侧栏渲染');
        must(typeof side.querySelector('#plbOpen').onclick === 'function', '侧栏缺 #plbOpen');
        side.querySelector('#plbOpen').onclick();
        eq(opens.length, 1, '#plbOpen 复用同篇窗口不再 open');
        eq(rw.focuses, 1, '#plbOpen 复用时 focus 一次');
        eq(rw.replaced.length, 1, '#plbOpen 复用时不重复 replace');
        must(typeof noteBtnPdf.onclick === 'function', '侧栏笔记直达未绑定');
        noteBtnPdf.onclick();
        eq(opens.length, 1, '侧栏笔记直达复用同篇窗口不再 open');
        eq(rw.location.hash, '#note=pn_y&r=1', '侧栏笔记直达经 hash 定位笔记');
        eq(rw.replaced.length, 1, '侧栏笔记直达复用时不重复 replace');
        eq(rw.focuses, 2, '侧栏笔记直达复用时 focus 一次');
        await drain(4);
        must(overlaysOf(b, 'plr-overlay').length === 0, 'PDF 入口不得弹出画布浮层');

        /* URL-only：保持原行为（内嵌阅读器，不开新窗口） */
        noteBtns = [noteBtnUrl];
        btnUrl.onclick();
        await waitFor(() => /打开（仅网址）/.test(side._html || '') && /pn_u/.test(side._html || ''), 'URL 侧栏渲染');
        eq(opens.length, 1, 'URL-only 点标题不调 window.open');
        side.querySelector('#plbOpen').onclick();
        await waitFor(() => overlaysOf(b, 'plr-overlay').length === 1, 'URL-only 内嵌阅读器打开');
        must(findOverlay(b, 'plr-overlay').className === 'plr-overlay', '内嵌阅读器 className 保持精确 plr-overlay');
        eq(opens.length, 1, 'URL-only #plbOpen 不调 window.open');
        await mod.closeReader();
        await drain(3);
        noteBtnUrl.onclick();
        await waitFor(() => overlaysOf(b, 'plr-overlay').length === 1, 'URL-only 侧栏直达内嵌打开');
        eq(opens.length, 1, 'URL-only 侧栏直达不调 window.open');
        await mod.closeReader();
        await drain(3);

        /* 弹窗被拦截：记忆窗口已被用户关闭（closed=true），探测 open 返回 null → toast 提示一次，不出浮层 */
        rw.closed = true;
        b.win.open = function () { return null; };
        btnPdf.onclick();
        await waitFor(() => toastTexts(b).some(t => t.includes('浏览器拦截了新窗口')), '拦截提示 toast');
        await drain(4);
        eq(overlaysOf(b, 'plr-overlay').length, 0, '弹窗被拦截不得出画布浮层');
        libEl.querySelector('#plbClose').onclick();
        await drain(2);
      } finally {
        try { await mod.closeReader(); } catch (_) {}
        try { if (b.body._children.some(c => c.className === 'plb-overlay')) libEl.querySelector('#plbClose').onclick(); } catch (_) {}
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-101 ================= */
  await ta('T-101 LXP 已开时点「笔记」打开画布并绑定（含首次加载失败复位与幂等）', async () => {
    const lib = makeFakeLibrary();
    const paper = makeReadyPaper('p_x', 'Paper X');
    const note = makeAnchoredNote('p_x', 'pn_1', 'body 1', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
    lib.addPaper(paper, [note]);
    let failFirst = true;
    const fetchImpl = function (url, init) {
      const u = String(url).split('?')[0];
      const method = String((init && init.method) || 'GET').toUpperCase();
      if (failFirst && method === 'GET' && u === '/api/paper-library/papers/p_x') {
        failFirst = false;
        return Promise.resolve(mkRes({ error: 'boom' }, 500));
      }
      return lib.fetch(url, init);
    };
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t101=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const r = makeReaderLite(b, {
        paperId: 'p_x', fetchImpl: function (u, i) { return lib.fetch(u, i); },
        clock: clock, bus: bus, instanceId: 'inst_reader101a',
      });
      globalThis.fetch = fetchImpl;
      const ctl = r.ctl;
      try {
        await ctl.start();
        await drain();
        const selfId = ctl.getState().selfId;
        eq(selfId, 'inst_reader101a');
        bus.reset();
        /* 首次点击：open-canvas → 画布打开但加载失败（500）→ 打开上下文复位、不发 canvas-open */
        ctl.onNoteButton();
        await waitFor(() => mod.getReaderMode() === 'canvas-remote' && bridge.getState().opening === false &&
          mod.getRemoteState() === null, '首次加载失败后复位');
        await drain(3);
        const ov1 = findOverlay(b, 'plr-overlay');
        must(!!ov1, '加载失败后浮层仍在（错误提示）');
        must(/打开论文失败/.test(ov1.querySelector('#plrPdf')._html || ''), '远端加载失败应显示错误条');
        eq(bridge.getBoundPaperId(), null, '失败后绑定应为 null');
        eq(busData(bus).filter(d => d.type === 'canvas-open').length, 0, '失败时不得发 canvas-open');
        /* 再点「笔记」（仍在 opening）→ 重发 open-canvas → 重新打开并绑定 */
        ctl.onNoteButton();
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.boundReaderId === selfId && ctl.getState().canvasLink === 'linked';
        }, '重新打开并绑定');
        await drain(4);
        eq(overlaysOf(b, 'plr-overlay').length, 1, '只应有一个画布浮层');
        eq(ctl.getState().canvasLink, 'linked');
        eq(ctl.getState().buttonText, '笔记（已打开）');
        eq(r.opens.length, 0, 'LXP 已开时不得调用 window.open');
        const st1 = mod.getRemoteState();
        eq(st1.paperId, 'p_x');
        eq(st1.readerReachable, true);
        eq(bridge.getBoundPaperId(), 'p_x');
        const opens1 = busData(bus).filter(d => d.type === 'canvas-open');
        eq(opens1.length, 1, '应只回一条 canvas-open');
        eq(opens1[0].to, selfId);
        eq(opens1[0].from, st1.canvasInstanceId);
        eq(opens1[0].paperId, 'p_x');
        eq(opens1[0].payload, { canvasInstanceId: st1.canvasInstanceId, visible: true });
        /* 已打开再点「笔记」：幂等重发，不叠第二个浮层，再多一条 canvas-open */
        ctl.onNoteButton();
        await drain(4);
        eq(overlaysOf(b, 'plr-overlay').length, 1, '重复点击不得叠第二个浮层');
        eq(ctl.getState().canvasLink, 'linked');
        eq(busData(bus).filter(d => d.type === 'canvas-open').length, 2, '重复点击后再回一条 canvas-open');
      } finally {
        try { ctl.destroy(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0, '清理后不应残留控制器/通道定时器');
      }
    }, { fetch: fetchImpl });
  });

  /* ================= T-102（F-34） ================= */
  await ta('T-102（F-34）LXP 未开时的拉起、重试与超时；上线后立即停重试（可控时钟）', async () => {
    const lib = makeFakeLibrary();
    lib.addPaper(makeReadyPaper('p_x', 'Paper X'), []);
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const r1 = makeReaderLite(b, {
        paperId: 'p_x', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader102a',
      });
      const ctl = r1.ctl;
      const countOpen = () => busData(bus).filter(d => d.type === 'open-canvas' && d.paperId === 'p_x').length;
      try {
        await ctl.start();
        await drain();
        bus.reset();
        ctl.onNoteButton();
        eq(countOpen(), 1, 't=0 应立即发一次 open-canvas');
        clock.advance(900);
        await drain();
        eq(r1.opens.length, 0, '0.9s 内不得调用 window.open');
        eq(countOpen(), 1);
        clock.advance(200);
        await drain();                       /* 1.1s */
        eq(r1.opens.length, 1, '1s 后调用一次 window.open');
        eq(r1.opens[0], ['/app/', 'lxp-main'], 'window.open 路径与目标名');
        eq(countOpen(), 2, '1s 重发一次 open-canvas');
        clock.advance(3900);
        await drain();                       /* 5s */
        eq(countOpen(), 6, '0..5s 每秒一次 open-canvas（共 6 次）');
        eq(r1.opens.length, 1, 'window.open 全程只调一次');
        clock.advance(5100);
        await drain();                       /* 10.1s */
        eq(countOpen(), 10, '10s 后停止重发（0..9s 共 10 次）');
        eq(r1.opens.length, 1);
        eq(ctl.getState().canvasLink, 'idle', '超时回 idle');
        eq(ctl.getState().buttonText, '＋笔记');
        eq(r1.toasts.filter(t => t.m.indexOf('没有响应') >= 0).length, 1, '超时提示恰好一次');
        eq(r1.toasts.length, 1);
        clock.advance(6000);
        await drain();                       /* 16s */
        eq(countOpen(), 10, '16s 无新 open-canvas');
        eq(r1.opens.length, 1);
        eq(r1.toasts.length, 1);

        /* 第二组：2.5s 时画布上线应答 → 立即停重试、进入 linked、不再 window.open */
        const r2 = makeReaderLite(b, {
          paperId: 'p_x', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader102b',
        });
        await r2.ctl.start();
        await drain();
        bus.reset();
        const opensBefore = r2.opens.length;
        r2.ctl.onNoteButton();
        clock.advance(2500);
        await drain();
        eq(countOpen(), 3, '2.5s 内应在 t=0/1/2 各发一次');
        eq(r2.opens.length, opensBefore + 1, '1s 时调用一次 window.open');
        const self2 = r2.ctl.getState().selfId;
        r2.ctl.handleMessage({
          v: 1, from: 'inst_canvas102a', to: self2, paperId: 'p_x', type: 'canvas-open', seq: 1,
          payload: { canvasInstanceId: 'inst_canvas102a', visible: true },
        });
        eq(r2.ctl.getState().canvasLink, 'linked');
        eq(r2.ctl.getState().buttonText, '笔记（已打开）');
        clock.advance(5000);
        await drain();
        eq(countOpen(), 3, 'linked 后停止重发 open-canvas');
        eq(r2.opens.length, opensBefore + 1, '全程只调一次 window.open');
        r2.ctl.destroy();
      } finally {
        try { ctl.destroy(); } catch (_) {}
        await drain(3);
        eq(clock.pending(), 0, '清理后无定时器残留');
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-103 ================= */
  await ta('T-103 画布只能由阅读器唤起、在 LXP 关闭、可再开（含加载中关闭复位）', async () => {
    {
      const lib = makeFakeLibrary();
      const note = makeAnchoredNote('p_x', 'pn_1', 'body', { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q1' });
      lib.addPaper(makeReadyPaper('p_x', 'Paper X'), [note]);
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const bus = makeFakeBus();
        const mod = await import('../src/paper-library.js?dual-t103a=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        const r = makeReaderLite(b, {
          paperId: 'p_x', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader103a',
        });
        try {
          await r.ctl.start();
          await drain();
          const selfId = r.ctl.getState().selfId;
          bus.reset();
          r.ctl.onNoteButton();
          await waitFor(() => {
            const st = mod.getRemoteState();
            return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
          }, '画布打开并绑定');
          await drain(3);
          const ov = findOverlay(b, 'plr-overlay');
          must(!!ov, '画布浮层应存在');
          const oldCanvasId = mod.getRemoteState().canvasInstanceId;
          ov.querySelector('#plrExpandAll').onclick();   /* 展开本页笔记 → 布局待保存 */
          ov.querySelector('#plrClose').onclick();
          await waitFor(() => lib.puts.length >= 1, '关闭时冲刷布局 PUT');
          await drain(4);
          eq(overlaysOf(b, 'plr-overlay').length, 0, '关闭后浮层移除');
          eq(mod.getReaderMode(), 'closed');
          eq(mod.getRemoteState(), null);
          const closed = busData(bus).filter(d => d.from === oldCanvasId && d.type === 'canvas-closed');
          eq(closed.length, 1, '应发恰好一次 canvas-closed');
          eq(closed[0].to, selfId, 'canvas-closed 定向绑定阅读器');
          eq(closed[0].payload, { reason: 'user-close' });
          eq(closed[0].paperId, 'p_x');
          eq(r.ctl.getState().canvasLink, 'idle', '阅读器回 idle');
          eq(r.ctl.getState().buttonText, '＋笔记');
          eq(r.ctl.getState().pageState, 'reading', '阅读器窗口仍活着');
          must(r.root._children.length > 0, '阅读器 DOM 仍在');
          const saved = lib.puts[lib.puts.length - 1];
          must(saved.body && saved.body.notes && saved.body.notes.pn_1 && saved.body.notes.pn_1.open === true,
            '关闭冲刷应保存展开的布局');
          /* 再点「笔记」：新画布实例重新打开并绑定 */
          r.ctl.onNoteButton();
          await waitFor(() => {
            const st = mod.getRemoteState();
            return !!st && st.boundReaderId === selfId;
          }, '重新打开并绑定');
          await drain(3);
          const st2 = mod.getRemoteState();
          must(st2.canvasInstanceId !== oldCanvasId, '重开应是新画布实例');
          eq(r.ctl.getState().canvasLink, 'linked');
          eq(r.ctl.getState().boundCanvasId, st2.canvasInstanceId);
          eq(overlaysOf(b, 'plr-overlay').length, 1);
        } finally {
          try { r.ctl.destroy(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: lib.fetch });
    }
    /* 加载中关闭：pendingRemoteOpen 与桥接 opening 复位；之后能重新打开且不误绑旧 readerId */
    {
      const lib = makeFakeLibrary();
      lib.addPaper(makeReadyPaper('p_slow', 'Slow Paper'), []);
      const gate = deferred();
      let gated = true;
      const canvasFetch = function (url, init) {
        const u = String(url).split('?')[0];
        const method = String((init && init.method) || 'GET').toUpperCase();
        if (gated && method === 'GET' && u === '/api/paper-library/papers/p_slow') {
          gated = false;
          return gate.promise.then(() => lib.fetch(url, init));
        }
        return lib.fetch(url, init);
      };
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const bus = makeFakeBus();
        const mod = await import('../src/paper-library.js?dual-t103b=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        const r = makeReaderLite(b, {
          paperId: 'p_slow', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader103b',
        });
        globalThis.fetch = canvasFetch;
        try {
          await r.ctl.start();
          await drain();
          const selfId = r.ctl.getState().selfId;
          bus.reset();
          r.ctl.onNoteButton();
          await waitFor(() => !!findOverlay(b, 'plr-overlay') && bridge.getState().opening === true, '加载中浮层与 opening');
          eq(mod.getReaderMode(), 'canvas-remote');
          eq(mod.getRemoteState(), null, '加载中尚无远端会话');
          findOverlay(b, 'plr-overlay').querySelector('#plrClose').onclick();
          await waitFor(() => overlaysOf(b, 'plr-overlay').length === 0, '加载中关闭移除浮层');
          eq(bridge.getState().opening, false, '关闭后桥接 opening 复位');
          eq(bridge.getState().pendingPaperId, null);
          eq(mod.getRemoteState(), null);
          eq(mod.getReaderMode(), 'closed');
          gate.resolve();
          await drain(6);
          eq(overlaysOf(b, 'plr-overlay').length, 0, '迟到的加载响应不得重开浮层');
          eq(busData(bus).filter(d => d.type === 'canvas-open').length, 0);
          /* 仍在 opening 的阅读器重发 open-canvas → 重新打开并绑定当前 reader */
          r.ctl.onNoteButton();
          await waitFor(() => {
            const st = mod.getRemoteState();
            return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
          }, '重新打开并绑定');
          await drain(4);
          eq(overlaysOf(b, 'plr-overlay').length, 1);
          const st = mod.getRemoteState();
          eq(st.paperId, 'p_slow');
          eq(st.boundReaderId, selfId);
          eq(r.ctl.getState().boundCanvasId, st.canvasInstanceId);
        } finally {
          try { r.ctl.destroy(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: canvasFetch });
    }
  });

  /* ================= T-104 ================= */
  await ta('T-104 选区经通道在画布建锚点笔记并同步回 PDF（真服务端 + 假总线；含 T-100 画布侧）（T-100 切片 6 收窄）', async () => {
    const s = await startServer(T);
    const origFetch = globalThis.fetch;
    try {
      const created = await (await origFetch(s.base + '/api/paper-library/papers', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: 'Dual Paper' }),
      })).json();
      const pid = created.paper.id;
      const pdfBuf = makePdf(2, 'dual');
      const up = await origFetch(s.base + '/api/paper-library/papers/' + pid + '/pdf?filename=dual.pdf', {
        method: 'POST', headers: { 'Content-Type': 'application/pdf' }, body: pdfBuf,
      });
      must(up.status === 201 || up.status === 200, '上传 PDF 失败 status=' + up.status);
      const upData = await up.json();
      must(upData.paper && upData.paper.pdfStatus === 'ready', 'PDF 应就绪');

      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const readerCalls = [];
      const postStatuses = [];
      const baseFetch = function (url, init) {
        const u = String(url);
        const full = /^https?:\/\//.test(u) ? u : s.base + u;
        return origFetch(full, init);
      };
      const canvasFetch = function (url, init) {
        const method = String((init && init.method) || 'GET').toUpperCase();
        const u = String(url);
        const p = baseFetch(url, init);
        if (method === 'POST' && /\/notes$/.test(u.split('?')[0])) {
          return p.then(r => { postStatuses.push(r.status); return r; });
        }
        return p;
      };
      const readerFetch = function (url, init) {
        readerCalls.push({ url: String(url), method: String((init && init.method) || 'GET').toUpperCase() });
        return baseFetch(url, init);
      };

      await withFakeBrowser(async (b) => {
        const mod = await import('../src/paper-library.js?dual-t104=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        globalThis.fetch = canvasFetch;
        const r = makeReaderLite(b, {
          paperId: pid, fetchImpl: readerFetch, clock: clock, bus: bus, instanceId: 'inst_reader104a',
        });
        try {
          await r.ctl.start();
          await drain();
          eq(r.ctl.getState().pageState, 'reading');
          must(r.pdf.state.opts.length === 1, '阅读器假 pdfFactory 应被调用一次');
          const pdfOpts = r.pdf.state.opts[0];
          const selfId = r.ctl.getState().selfId;
          const notesGetCount = () => readerCalls.filter(c => /\/papers\/[^/]+\/notes$/.test(c.url.split('?')[0])).length;
          eq(notesGetCount(), 1, '启动后读一次笔记');
          bus.reset();
          /* 模拟选区 → 点浮条：先 selection-ready 再 open-canvas */
          pdfOpts.onSelection({ page: 1, pageLabel: '1', rects: [[0.1, 0.2, 0.8, 0.25]], quote: 'selected quote' });
          const selBar = findByClass(r.root, 'rdr-sel-bar')[0];
          must(!!selBar && selBar.hidden === false, '选区浮条应显示');
          selBar.onclick();
          const sentAfterSel = busData(bus).filter(d => d.from === selfId);
          eq(sentAfterSel.map(d => d.type).slice(-2), ['selection-ready', 'open-canvas'], '先发 selection-ready 再 open-canvas');
          eq(sentAfterSel[sentAfterSel.length - 2].to, null, 'selection-ready 走广播');
          await waitFor(() => {
            const el = findOverlay(b, 'plr-overlay');
            const st = mod.getRemoteState();
            return !!el && !!st && st.boundReaderId === selfId && !!findDialog(el);
          }, '画布打开并弹出选区表单');
          await drain(2);
          const ov = findOverlay(b, 'plr-overlay');
          const dlg = findDialog(ov);
          must(!!dlg && !!dlg.ta && !!dlg.ok, '应弹出新建笔记对话框');
          must(/第 1 页/.test(dlg.title.textContent || ''), '对话框标题应含页码：' + (dlg.title && dlg.title.textContent));
          must(/selected quote/.test(dlg.info.textContent || ''), '对话框应预填引文');
          eq(postStatuses.length, 0, '只弹表单不得直接写 POST（T-100 画布侧）');
          dlg.ta.value = 'anchor note body';
          dlg.ok.onclick();
          await waitFor(() => !findDialog(ov), '保存后对话框关闭');
          await waitFor(() => postStatuses.length >= 1, 'POST 笔记');
          await drain(6);
          eq(postStatuses[0], 201, '首次保存应 201');
          /* 真服务端落盘 .md 带 anchor */
          const notesDir = path.join(s.root, 'papers', pid, 'notes');
          const mdFiles = fs.readdirSync(notesDir).filter(f => f.endsWith('.md'));
          eq(mdFiles.length, 1, '笔记 .md 应落盘一份');
          const md = fs.readFileSync(path.join(notesDir, mdFiles[0]), 'utf8');
          must(/anchor:\s*\n\s*page: 1/.test(md), '.md front matter 缺 anchor.page');
          must(/selected quote/.test(md), '.md 缺 quote');
          must(/anchor note body/.test(md), '.md 缺正文');
          /* 画布发恰好 1 次 notes-changed；阅读器重拉一次并更新 badge */
          const nc = busData(bus).filter(d => d.type === 'notes-changed');
          eq(nc.length, 1, '画布应发恰好一次 notes-changed');
          eq(nc[0].to, null);
          eq(nc[0].paperId, pid);
          await waitFor(() => notesGetCount() >= 2, '阅读器收到 notes-changed 后重拉笔记');
          await drain(4);
          eq(notesGetCount(), 2, '阅读器应恰好重拉一次');
          const anchorNew = r.pdf.state.anchors.find(a => a.badge === '#1');
          must(!!anchorNew, '阅读器 setAnchors 应含新笔记 badge #1：' + JSON.stringify(r.pdf.state.anchors));
          eq(anchorNew.page, 1);
          must(/selected quote/.test(String(anchorNew.title || '')), '新锚点 title 含 quote');
          eq(busData(bus).filter(d => d.type === 'notes-changed').length, 1, '重拉后不得再生 notes-changed');
          /* 伪造越界 selection-ready（page=999）→ 服务端 422 不落盘；缺字段被通道拒绝 */
          const fakeCh = makeRawChannel(bus, clock, 'inst_reader104b');
          try {
            const okOut = fakeCh.send('selection-ready', pid, null, { anchor: { page: 999, rects: [[0.1, 0.1, 0.2, 0.2]], quote: 'out of range' } });
            must(okOut === true, '信封合法的越界选区应到画布');
            await waitFor(() => !!findDialog(ov), '伪造选区弹表单');
            const dlg2 = findDialog(ov);
            dlg2.ta.value = 'should not persist';
            dlg2.ok.onclick();
            await waitFor(() => {
              const cur = findDialog(ov);
              return !!cur && !!cur.msg && /保存失败/.test(cur.msg.textContent || '');
            }, '422 保存失败提示');
            eq(postStatuses.length, 2, '伪造选区也走了一次 POST');
            eq(postStatuses[1], 422, '服务端应 422 拒绝越界锚点');
            const mdFiles2 = fs.readdirSync(notesDir).filter(f => f.endsWith('.md'));
            eq(mdFiles2.length, 1, '422 不得落盘新笔记');
            const badSend = fakeCh.send('selection-ready', pid, null, { anchor: { quote: 'no page' } });
            eq(badSend, false, '缺字段 selection-ready 应被通道拒绝');
            const dlg3 = findDialog(ov);
            if (dlg3 && dlg3.cancel) dlg3.cancel.onclick();
          } finally { fakeCh.close(); }
          /* 阅读器只读（切片 6 收窄）：真源接口全 GET，非 GET 只允许 /context/ 内存槽 */
          const nonGet = readerCalls.filter(c => c.method && c.method !== 'GET');
          nonGet.forEach(c => {
            must(String(c.url).startsWith('/api/paper-library/context/'),
              '阅读器非 GET 只允许 /context/ 内存槽：' + c.url);
          });
          must(readerCalls.filter(c => c.method === 'GET').every(c => {
            return !/\/api\/paper-library\/(layout|links)(\/|$)/.test(String(c.url));
          }), '真源布局/关系接口不得被访问');
        } finally {
          try { r.ctl.destroy(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: canvasFetch });
    } finally {
      if (origFetch === undefined) delete globalThis.fetch; else globalThis.fetch = origFetch;
      await s.close();
    }
  });

  /* ================= T-105 ================= */
  await ta('T-105 view-state 驱动画布当前页与纸团/区域高亮，不向外发任何消息', async () => {
    const lib = makeFakeLibrary();
    lib.addPaper(makeReadyPaper('p_a', 'Paper A'), [
      makeAnchoredNote('p_a', 'pn_a1', 'a1', { page: 5, rects: [[0.1, 0.2, 0.4, 0.25]], quote: 'qa1' }),
      makeAnchoredNote('p_a', 'pn_a2', 'a2', { page: 5, rects: [[0.1, 0.6, 0.4, 0.65]], quote: 'qa2' }),
      makeAnchoredNote('p_a', 'pn_a3', 'a3', { page: 2, rects: [[0.1, 0.2, 0.4, 0.25]], quote: 'qa3' }),
    ]);
    lib.addPaper(makeReadyPaper('p_b', 'Paper B'), [
      makeAnchoredNote('p_b', 'pn_b1', 'b1', { page: 2, rects: [[0.1, 0.2, 0.4, 0.25]], quote: 'qb' }),
    ]);
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t105=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const r1 = makeRawChannel(bus, clock, 'inst_reader105a');
      const r2 = makeRawChannel(bus, clock, 'inst_reader105b');
      try {
        r1.send('open-canvas', 'p_a', null, { readerInstanceId: 'inst_reader105a', focusNoteId: null });
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.boundReaderId === 'inst_reader105a';
        }, '画布 A 打开并绑定 R1');
        await drain(3);
        const ov = findOverlay(b, 'plr-overlay');
        must(!!ov, '画布浮层');
        const canvasId = mod.getRemoteState().canvasInstanceId;
        const balls = [makeBall(b.doc, 'pn_a1'), makeBall(b.doc, 'pn_a2'), makeBall(b.doc, 'pn_a3')];
        ov.querySelectorAll = function (sel) { return sel === '.plr-ball' ? balls : []; };
        ov.querySelector('#plrBalls').querySelectorAll = function (sel) { return sel === '.plr-ball' ? balls : []; };
        bus.reset();
        /* R1 定向 view-state：page 5，只有 pn_a1 可见 */
        r1.send('view-state', 'p_a', canvasId, { page: 5, visibleNoteIds: ['pn_a1'] });
        await drain(2);
        eq(mod.getRemoteState().currentPage, 5);
        eq(mod.getRemoteState().visibleNoteIds, ['pn_a1']);
        must(hasClass(balls[0], 'active') && hasClass(balls[0], 'area-active'), 'pn_a1 应 active+area-active');
        must(hasClass(balls[1], 'active') && !hasClass(balls[1], 'area-active'), 'pn_a2 同页但不 area-active');
        must(!hasClass(balls[2], 'active'), 'pn_a3 非当前页不 active');
        /* R2 广播 view-state 被忽略 */
        r2.send('view-state', 'p_a', null, { page: 99, visibleNoteIds: [] });
        await drain(2);
        eq(mod.getRemoteState().currentPage, 5);
        must(hasClass(balls[0], 'active'), 'R2 广播不应改高亮');
        /* 另一篇 paperId 的 view-state 被忽略 */
        r1.send('view-state', 'p_b', null, { page: 7, visibleNoteIds: [] });
        await drain(2);
        eq(mod.getRemoteState().currentPage, 5);
        must(hasClass(balls[0], 'active'), '别篇消息不应改画布 A');
        /* 画布对这些消息零外发（防环） */
        eq(busData(bus).filter(d => d.from === canvasId).length, 0, 'view-state 不得引发画布外发');
      } finally {
        r1.close();
        r2.close();
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-106 ================= */
  await ta('T-106 画布点击编号徽标/引文发 goto-anchor → 阅读器定位一次；未连接不报错', async () => {
    {
      const lib = makeFakeLibrary();
      lib.addPaper(makeReadyPaper('p_a', 'Paper A'), [
        makeAnchoredNote('p_a', 'pn_1', 'n1', { page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' }),
        makeAnchoredNote('p_a', 'pn_2', 'n2', { page: 3, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q2' }),
      ]);
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const bus = makeFakeBus();
        const mod = await import('../src/paper-library.js?dual-t106a=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        const r = makeReaderLite(b, {
          paperId: 'p_a', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader106a',
        });
        try {
          await r.ctl.start();
          await drain();
          const selfId = r.ctl.getState().selfId;
          bus.reset();
          r.ctl.onNoteButton();
          await waitFor(() => {
            const st = mod.getRemoteState();
            return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
          }, 'linked');
          await drain(3);
          const pdfOpts = r.pdf.state.opts[0];
          /* 阅读器点 PDF 高亮 → open-canvas focusNoteId → 画布展开便利贴 */
          pdfOpts.onAnchorClick({ id: 'pn_1' });
          const ov = findOverlay(b, 'plr-overlay');
          await waitFor(() => ov.querySelector('#plrStickyLayer')._children.some(c => c.dataset.note === 'pn_1'), '便签展开');
          await drain(2);
          const card = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
          bus.reset();
          /* 点便利贴头部 #n 徽标 → goto-anchor */
          const badge = card.querySelector('[data-act="goto"]');
          must(!!badge && typeof badge.onclick === 'function', '便利贴应渲染可点击 #n 徽标');
          badge.onclick({ stopPropagation() {} });
          await drain(2);
          let gos = busData(bus).filter(d => d.type === 'goto-anchor');
          eq(gos.length, 1, '点击徽标应发一条 goto-anchor');
          const canvasId = mod.getRemoteState().canvasInstanceId;
          eq(gos[0].from, canvasId);
          eq(gos[0].to, selfId, 'goto-anchor 定向绑定阅读器');
          eq(gos[0].paperId, 'p_a');
          eq(gos[0].payload, { noteId: 'pn_1', page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
          eq(r.pdf.state.goToAnchor.length, 1, '阅读器 goToAnchor 应被调一次');
          eq(r.pdf.state.goToAnchor[0].id, 'pn_1');
          eq(r.pdf.state.goToAnchor[0].page, 2);
          /* 点引文 → 再发一条 goto-anchor */
          const quoteEl = card.querySelector('.plr-sticky-quote');
          must(!!quoteEl && typeof quoteEl.onclick === 'function', '引文应可点击定位');
          quoteEl.onclick({ stopPropagation() {} });
          await drain(2);
          gos = busData(bus).filter(d => d.type === 'goto-anchor');
          eq(gos.length, 2, '点击引文再发一条 goto-anchor');
          eq(r.pdf.state.goToAnchor.length, 2, '阅读器再次定位一次');
          /* to 指向别的实例：阅读器忽略 */
          const other = makeRawChannel(bus, clock, 'inst_other1060');
          try {
            const ok = other.send('goto-anchor', 'p_a', 'inst_other9999', { noteId: 'pn_1', page: 2, rects: [], quote: '' });
            must(ok === true, '定向他人的消息可发出');
            await drain(2);
            eq(r.pdf.state.goToAnchor.length, 2, 'to 非本实例的 goto-anchor 应被忽略');
          } finally { other.close(); }
        } finally {
          try { r.ctl.destroy(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: lib.fetch });
    }
    {
      const lib = makeFakeLibrary();
      const note = makeAnchoredNote('p_u', 'pn_u1', 'n', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'qu' });
      lib.addPaper(makeReadyPaper('p_u', 'Unbound Paper'), [note], {
        schema: 'paper-layout/1', paper: 'p_u', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_u1: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } }, updatedAt: '2026-12-23T00:00:00.000Z',
      });
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const bus = makeFakeBus();
        const mod = await import('../src/paper-library.js?dual-t106b=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        try {
          mod.openReader('p_u', null, { mode: 'canvas-remote' });
          await waitFor(() => {
            const ov = findOverlay(b, 'plr-overlay');
            return !!ov && ov.querySelector('#plrStickyLayer')._children.length === 1;
          }, '未绑定画布加载');
          await drain(3);
          const ov = findOverlay(b, 'plr-overlay');
          const card = ov.querySelector('#plrStickyLayer')._children[0];
          const toastsBefore = toastTexts(b).length;
          bus.reset();
          card.querySelector('[data-act="goto"]').onclick({ stopPropagation() {} });
          card.querySelector('.plr-sticky-quote').onclick({ stopPropagation() {} });
          await drain(2);
          eq(toastTexts(b).length, toastsBefore, '未连接阅读器点击不得弹错误 toast');
          const gos = busData(bus).filter(d => d.type === 'goto-anchor');
          eq(gos.length, 2, '未绑定阅读器时仍按 to:null 广播发送');
          must(gos.every(d => d.to === null && d.paperId === 'p_u'), '未绑定时 goto-anchor to 应为 null');
        } finally {
          try { await mod.closeReader(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: lib.fetch });
    }
  });

  /* ================= T-107 ================= */
  await ta('T-107 点 PDF 高亮框在画布展开并置顶对应便利贴；focusNoteId 缺失提示但仍回 canvas-open', async () => {
    const lib = makeFakeLibrary();
    const n1 = makeAnchoredNote('p_f', 'pn_1', 'one', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
    const n2 = makeAnchoredNote('p_f', 'pn_2', 'two', { page: 1, rects: [[0.1, 0.5, 0.5, 0.6]], quote: 'q2' });
    lib.addPaper(makeReadyPaper('p_f', 'Focus Paper'), [n1, n2], {
      schema: 'paper-layout/1', paper: 'p_f', canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_2: { x: 2, y: 1, w: 10, h: 6, z: 5, open: true } }, updatedAt: '2026-12-23T00:00:00.000Z',
    });
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t107=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const r = makeReaderLite(b, {
        paperId: 'p_f', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader107a',
      });
      try {
        await r.ctl.start();
        await drain();
        const selfId = r.ctl.getState().selfId;
        bus.reset();
        r.ctl.onNoteButton();
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
        }, 'linked');
        await drain(3);
        const ov = findOverlay(b, 'plr-overlay');
        const pdfOpts = r.pdf.state.opts[0];
        /* 画布未开该便签时：reader onAnchorClick(pn_1) → open-canvas focusNoteId → 展开并置顶 */
        pdfOpts.onAnchorClick({ id: 'pn_1' });
        await waitFor(() => ov.querySelector('#plrStickyLayer')._children.some(c => c.dataset.note === 'pn_1'), 'pn_1 展开');
        const oc = busData(bus).filter(d => d.type === 'open-canvas');
        eq(oc[oc.length - 1].payload.focusNoteId, 'pn_1');
        ov.querySelector('#plrSaveLayout').onclick();
        await waitFor(() => lib.puts.length >= 1, '保存布局 1');
        let notes = lib.puts[lib.puts.length - 1].body.notes;
        eq(notes.pn_1.open, true, 'pn_1 应展开');
        eq(notes.pn_1.z, Math.max.apply(null, Object.keys(notes).map(k => notes[k].z)), 'pn_1 应置顶（z 最大）');
        /* 画布已开同篇再触发：仍只有一个浮层，pn_2 置顶 */
        const z1 = notes.pn_1.z;
        pdfOpts.onAnchorClick({ id: 'pn_2' });
        await waitFor(() => {
          const c = ov.querySelector('#plrStickyLayer')._children.find(x => x.dataset.note === 'pn_2');
          return !!c && Number(c.style.zIndex) > z1;
        }, 'pn_2 置顶');
        eq(overlaysOf(b, 'plr-overlay').length, 1, '同篇再触发不叠第二个浮层');
        ov.querySelector('#plrSaveLayout').onclick();
        await waitFor(() => lib.puts.length >= 2, '保存布局 2');
        notes = lib.puts[lib.puts.length - 1].body.notes;
        eq(notes.pn_2.open, true);
        must(notes.pn_2.z > notes.pn_1.z, 'pn_2 应比 pn_1 更靠上');
        /* focusNoteId 不存在：提示一次、不展开，但仍回 canvas-open */
        const cardsBefore = ov.querySelector('#plrStickyLayer')._children.length;
        const canvasId = mod.getRemoteState().canvasInstanceId;
        const coBefore = busData(bus).filter(d => d.type === 'canvas-open' && d.from === canvasId).length;
        pdfOpts.onAnchorClick({ id: 'pn_missing' });
        await waitFor(() => toastTexts(b).some(t => t.includes('该笔记已删除')), '缺失笔记提示');
        await waitFor(() => busData(bus).filter(d => d.type === 'canvas-open' && d.from === canvasId).length === coBefore + 1, '仍回 canvas-open');
        eq(ov.querySelector('#plrStickyLayer')._children.length, cardsBefore, '缺失 focusNoteId 不应展开');
        eq(r.ctl.getState().canvasLink, 'linked');
      } finally {
        try { r.ctl.destroy(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-108 ================= */
  await ta('T-108 悬停互亮 hover-anchor：mouseenter/leave 发消息并更新阅读器 hover；未连接不报错', async () => {
    {
      const lib = makeFakeLibrary();
      lib.addPaper(makeReadyPaper('p_h', 'Hover Paper'), [
        makeAnchoredNote('p_h', 'pn_1', 'one', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' }),
        makeAnchoredNote('p_h', 'pn_2', 'two', { page: 1, rects: [[0.1, 0.5, 0.5, 0.6]], quote: 'q2' }),
      ], {
        schema: 'paper-layout/1', paper: 'p_h', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_1: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true },
          pn_2: { x: 14, y: 1, w: 10, h: 6, z: 2, open: true },
        },
        updatedAt: '2026-12-23T00:00:00.000Z',
      });
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const bus = makeFakeBus();
        const mod = await import('../src/paper-library.js?dual-t108a=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        const r = makeReaderLite(b, {
          paperId: 'p_h', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader108a',
        });
        try {
          await r.ctl.start();
          await drain();
          const selfId = r.ctl.getState().selfId;
          bus.reset();
          r.ctl.onNoteButton();
          await waitFor(() => {
            const st = mod.getRemoteState();
            return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
          }, 'linked');
          await drain(3);
          const ov = findOverlay(b, 'plr-overlay');
          const card1 = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
          must(!!card1, 'pn_1 卡片');
          const enter = card1._listeners.get('mouseenter');
          const leave = card1._listeners.get('mouseleave');
          must(Array.isArray(enter) && enter.length === 1 && Array.isArray(leave) && leave.length === 1,
            '便利贴应绑 mouseenter/mouseleave');
          bus.reset();
          enter[0]();
          await drain(2);
          let hov = busData(bus).filter(d => d.type === 'hover-anchor');
          eq(hov.length, 1, 'mouseenter 应发 hover-anchor');
          eq(hov[0].from, mod.getRemoteState().canvasInstanceId);
          eq(hov[0].to, selfId);
          eq(hov[0].paperId, 'p_h');
          eq(hov[0].payload, { noteId: 'pn_1', on: true });
          eq(r.ctl.getState().hoverNoteId, 'pn_1');
          let a1 = r.pdf.state.anchors.find(a => a.id === 'pn_1');
          let a2 = r.pdf.state.anchors.find(a => a.id === 'pn_2');
          must(a1 && a1.hover === true, '阅读器 pn_1 hover 应为 true');
          must(a2 && a2.hover === false, '其余锚点 hover 应为 false');
          leave[0]();
          await drain(2);
          hov = busData(bus).filter(d => d.type === 'hover-anchor');
          eq(hov.length, 2, 'mouseleave 再发 hover-anchor');
          eq(hov[1].payload, { noteId: null, on: false });
          eq(r.ctl.getState().hoverNoteId, null);
          a1 = r.pdf.state.anchors.find(a => a.id === 'pn_1');
          must(a1 && a1.hover === false, 'mouseleave 后 hover 应为 false');
        } finally {
          try { r.ctl.destroy(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: lib.fetch });
    }
    {
      const lib = makeFakeLibrary();
      lib.addPaper(makeReadyPaper('p_u', 'Unbound Hover'), [
        makeAnchoredNote('p_u', 'pn_u1', 'n', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'qu' }),
      ], {
        schema: 'paper-layout/1', paper: 'p_u', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_u1: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } }, updatedAt: '2026-12-23T00:00:00.000Z',
      });
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const bus = makeFakeBus();
        const mod = await import('../src/paper-library.js?dual-t108b=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        try {
          mod.openReader('p_u', null, { mode: 'canvas-remote' });
          await waitFor(() => {
            const ov = findOverlay(b, 'plr-overlay');
            return !!ov && ov.querySelector('#plrStickyLayer')._children.length === 1;
          }, '未绑定画布加载');
          await drain(3);
          const ov = findOverlay(b, 'plr-overlay');
          const card = ov.querySelector('#plrStickyLayer')._children[0];
          const enter = card._listeners.get('mouseenter');
          const leave = card._listeners.get('mouseleave');
          const toastsBefore = toastTexts(b).length;
          bus.reset();
          enter[0]();
          leave[0]();
          await drain(2);
          eq(toastTexts(b).length, toastsBefore, '未连接阅读器悬停不得弹错误 toast');
          const hov = busData(bus).filter(d => d.type === 'hover-anchor');
          eq(hov.length, 2, '未绑定时仍按 to:null 广播发送');
          eq(hov[0].to, null);
          eq(hov[0].payload, { noteId: 'pn_u1', on: true });
          eq(hov[1].to, null);
          eq(hov[1].payload, { noteId: null, on: false });
        } finally {
          try { await mod.closeReader(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: lib.fetch });
    }
  });

  /* ================= T-109（画布侧） ================= */
  await ta('T-109 画布侧：便利贴徽标、纸团与阅读器 setAnchors 三处编号一致', async () => {
    const lib = makeFakeLibrary();
    const notes = [
      makeAnchoredNote('p_n', 'pn_a', 'A', { page: 2, rects: [[0.1, 0.3, 0.4, 0.35]], quote: 'qa' }),
      makeAnchoredNote('p_n', 'pn_b', 'B', { page: 1, rects: [[0.1, 0.4, 0.4, 0.45]], quote: 'qb' }),
      makeAnchoredNote('p_n', 'pn_c', 'C', { page: 1, rects: [[0.1, 0.1, 0.4, 0.15]], quote: 'qc' }),
      makeSummaryNote('p_n', 'pn_sum', 'S'),
    ];
    lib.addPaper(makeReadyPaper('p_n', 'Num Paper'), notes, {
      schema: 'paper-layout/1', paper: 'p_n', canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        pn_a: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true },
        pn_b: { x: 2, y: 8, w: 10, h: 6, z: 2, open: true },
        pn_c: { x: 14, y: 1, w: 10, h: 6, z: 3, open: true },
      },
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t109=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const r = makeReaderLite(b, {
        paperId: 'p_n', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader109a',
      });
      try {
        await r.ctl.start();
        await drain();
        const selfId = r.ctl.getState().selfId;
        r.ctl.onNoteButton();
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.boundReaderId === selfId;
        }, 'linked');
        await drain(4);
        const expected = live.computeNoteOrder(notes);
        eq(expected.ids, ['pn_c', 'pn_b', 'pn_a', 'pn_sum'], '编号顺序');
        /* 画布便利贴头部徽标 */
        const ov = findOverlay(b, 'plr-overlay');
        const cards = ov.querySelector('#plrStickyLayer')._children;
        eq(cards.length, 3, '展开的 3 张便签');
        for (const c of cards) {
          const id = c.dataset.note;
          const num = expected.byId.get(id);
          must(new RegExp('data-act="goto"[^>]*>#' + num + '<').test(c._html || ''),
            '便利贴徽标应为 #' + num + '：' + String(c._html || '').slice(0, 200));
        }
        /* 画布纸团文本与顺序 */
        const ballsHtml = ov.querySelector('#plrBalls')._html || '';
        const ballOrder = [...ballsHtml.matchAll(/data-note="([^"]+)"/g)].map(m => m[1]);
        eq(ballOrder, expected.ids, '纸团顺序与编号顺序一致');
        must(ballsHtml.includes('>#1<') && ballsHtml.includes('>#4<'), '纸团文本应显示 #n');
        /* 阅读器 setAnchors badge */
        const badgeMap = {};
        r.pdf.state.anchors.forEach(a => { badgeMap[a.id] = a.badge; });
        eq(badgeMap.pn_c, '#1');
        eq(badgeMap.pn_b, '#2');
        eq(badgeMap.pn_a, '#3');
      } finally {
        try { r.ctl.destroy(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-110（F-35） ================= */
  await ta('T-110（F-35）notes-changed 重拉不回环：本地保存发一次、在途合并、编辑中草稿不重建', async () => {
    const lib = makeFakeLibrary();
    const n1 = makeAnchoredNote('p_x', 'pn_1', 'body one', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
    lib.addPaper(makeReadyPaper('p_x', 'Sync Paper'), [n1], {
      schema: 'paper-layout/1', paper: 'p_x', canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_1: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } },
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    let holdReaderNotes = null;
    let readerActive = 0;
    let readerMaxActive = 0;
    const readerCalls = [];
    const canvasCalls = [];
    const readerFetch = function (url, init) {
      const method = String((init && init.method) || 'GET').toUpperCase();
      const u = String(url);
      readerCalls.push({ method: method, url: u });
      if (method === 'GET' && /\/papers\/p_x\/notes$/.test(u.split('?')[0])) {
        if (holdReaderNotes) {
          const d = holdReaderNotes;
          holdReaderNotes = null;
          readerActive++;
          readerMaxActive = Math.max(readerMaxActive, readerActive);
          return d.promise.then(r => { readerActive--; return r; });
        }
        readerActive++;
        readerMaxActive = Math.max(readerMaxActive, readerActive);
        return lib.fetch(url, init).then(r => { readerActive--; return r; });
      }
      return lib.fetch(url, init);
    };
    const canvasFetch = function (url, init) {
      const method = String((init && init.method) || 'GET').toUpperCase();
      const u = String(url);
      canvasCalls.push({ method: method, url: u });
      return lib.fetch(url, init);
    };
    const rNotes = () => readerCalls.filter(c => c.method === 'GET' && /\/papers\/p_x\/notes$/.test(c.url.split('?')[0])).length;
    const cNotes = () => canvasCalls.filter(c => c.method === 'GET' && /\/papers\/p_x\/notes$/.test(c.url.split('?')[0])).length;

    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t110=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const r = makeReaderLite(b, {
        paperId: 'p_x', fetchImpl: readerFetch, clock: clock, bus: bus, instanceId: 'inst_reader110a',
      });
      globalThis.fetch = canvasFetch;
      try {
        await r.ctl.start();
        await drain();
        const selfId = r.ctl.getState().selfId;
        bus.reset();
        r.ctl.onNoteButton();
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
        }, 'linked');
        await drain(4);
        const ov = findOverlay(b, 'plr-overlay');
        eq(rNotes(), 1, '启动读一次笔记');
        /* 画布本地保存成功（openNoteDialog）→ 1 次 notes-changed；阅读器 1 次 GET 重拉 */
        ov.querySelector('#plrAdd').onclick();
        await waitFor(() => !!findDialog(ov), '新建对话框');
        const dlg = findDialog(ov);
        dlg.ta.value = 'new body from canvas';
        dlg.ok.onclick();
        await waitFor(() => lib.posts.length >= 1, '本地保存 POST');
        await waitFor(() => busData(bus).filter(d => d.type === 'notes-changed').length >= 1, 'notes-changed 广播');
        await waitFor(() => rNotes() >= 2, '阅读器重拉');
        await drain(8);
        eq(busData(bus).filter(d => d.type === 'notes-changed').length, 1, '画布发恰好一次 notes-changed');
        eq(rNotes(), 2, '阅读器恰好一次 GET 重拉');
        eq(busData(bus).filter(d => d.type === 'notes-changed').length, 1, '重拉后不产生回环');
        const serverNotesAfterSave = lib.notes.get('p_x').slice();
        eq(serverNotesAfterSave.length, 2);
        eq(r.ctl.getState().notesCount, 2);
        /* 清空计数后直接注入一条 notes-changed → 阅读器重拉一次、无出站 */
        const rBeforeInj = rNotes();
        bus.reset();
        const inj1 = makeRawChannel(bus, clock, 'inst_inj110a0');
        try {
          eq(inj1.send('notes-changed', 'p_x', null, { noteId: null }), true);
          await waitFor(() => rNotes() >= rBeforeInj + 1, '注入后阅读器重拉');
          await drain(4);
          eq(rNotes(), rBeforeInj + 1, '注入一条应只重拉一次');
          eq(busData(bus).filter(d => d.type === 'notes-changed' && d.from !== 'inst_inj110a0').length, 0, '不得回发 notes-changed');
        } finally { inj1.close(); }
        /* 连续 30 条 notes-changed：阅读器在途合并；画布同理 + 编辑中草稿不重建 */
        const n3 = makeAnchoredNote('p_x', 'pn_3', 'body three', { page: 1, rects: [[0.1, 0.7, 0.5, 0.8]], quote: 'q3' });
        const updatedNotes = serverNotesAfterSave.concat([n3]);
        lib.notes.set('p_x', updatedNotes.slice());
        const cardBefore = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
        must(!!cardBefore, 'pn_1 卡片存在');
        cardBefore.querySelector('[data-act="edit"]').onclick();
        const editorEl = cardBefore.querySelector('.plr-sticky-body')._children[0];
        editorEl._children[0].value = 'draft body kept';
        const rBefore30 = rNotes();
        const cBefore30 = cNotes();
        bus.reset();
        readerMaxActive = 0;
        const hold = deferred();
        holdReaderNotes = hold;
        const inj2 = makeRawChannel(bus, clock, 'inst_inj110b0');
        try {
          for (let i = 0; i < 30; i++) {
            must(inj2.send('notes-changed', 'p_x', null, { noteId: null }) === true, '第 ' + i + ' 条注入应成功');
          }
          await tick();
          await tick();
          eq(rNotes(), rBefore30 + 1, '在途期间阅读器只发起 1 次 GET');
          must(readerMaxActive <= 1, '阅读器并发在途应 ≤1：' + readerMaxActive);
          hold.resolve(mkRes({ notes: updatedNotes.slice() }));
          await drain(12);
          eq(rNotes(), rBefore30 + 2, '补拉一次后总 2 次（1 在途 + 1 补拉）');
          must(readerMaxActive <= 1, '补拉仍不并发：' + readerMaxActive);
          eq(r.ctl.getState().notesCount, 3, '最终阅读器数据一致');
          eq(r.ctl.getState().order.ids, live.computeNoteOrder(updatedNotes).ids);
          const cDelta = cNotes() - cBefore30;
          must(cDelta >= 1 && cDelta <= 2, '画布 30 条应合并为 ≤2 次重拉，实际 ' + cDelta);
          eq(busData(bus).filter(d => d.type === 'notes-changed' && d.from !== 'inst_inj110b0').length, 0,
            '注入 30 条不得引发任何回环 notes-changed');
          /* 编辑中草稿 DOM 不被重建 */
          const cardAfter = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
          must(cardAfter === cardBefore, '编辑中便利贴卡片引用应保持不变');
          eq(cardBefore.querySelector('.plr-sticky-body')._children[0]._children[0].value, 'draft body kept');
        } finally { inj2.close(); }
      } finally {
        try { r.ctl.destroy(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: canvasFetch, confirm: () => true });
  });

  /* ================= T-111（F-31） ================= */
  await ta('T-111（F-31）通道断连各自本地模式、不进 safe、画布照写服务端；主动 bye 立即离线', async () => {
    {
      const lib = makeFakeLibrary();
      const n1 = makeAnchoredNote('p_x', 'pn_1', 'old body', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
      const n2 = makeAnchoredNote('p_x', 'pn_2', 'page two', { page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q2' });
      lib.addPaper(makeReadyPaper('p_x', 'Offline Paper'), [n1, n2], {
        schema: 'paper-layout/1', paper: 'p_x', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_1: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } },
        updatedAt: '2026-12-23T00:00:00.000Z',
      });
      const writeStatuses = [];
      const canvasFetch = function (url, init) {
        const method = String((init && init.method) || 'GET').toUpperCase();
        const u = String(url);
        const p = lib.fetch(url, init);
        if (method !== 'GET') {
          return p.then(r => { writeStatuses.push({ method: method, url: u.split('?')[0], status: r.status }); return r; });
        }
        return p;
      };
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const bus = makeFakeBus();
        const mod = await import('../src/paper-library.js?dual-t111a=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        const r = makeReaderLite(b, {
          paperId: 'p_x', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader111a',
        });
        globalThis.fetch = canvasFetch;
        try {
          await r.ctl.start();
          await drain();
          const selfId = r.ctl.getState().selfId;
          r.ctl.onNoteButton();
          await waitFor(() => {
            const st = mod.getRemoteState();
            return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
          }, 'linked');
          await drain(4);
          eq(mod.getRemoteState().readerReachable, true);
          eq(r.ctl.getState().canvasLink, 'linked');
          const toastsBefore = toastTexts(b).length;
          /* 断网/进程失联（无 bye） */
          bus.partition();
          clock.advance(14900);
          await drain();
          eq(mod.getRemoteState().readerReachable, true, '15s 前不判离线（画布）');
          eq(r.ctl.getState().canvasLink, 'linked', '15s 前不判离线（阅读器）');
          eq(toastTexts(b).length, toastsBefore, '离线不得弹错误提示');
          clock.advance(200);
          await drain();                     /* 15.1s */
          eq(mod.getRemoteState().readerReachable, false, '超 15s 画布标记未连接');
          must(/\u25cb阅读器未连接/.test(findOverlay(b, 'plr-overlay').querySelector('#plrPdf')._html || ''),
            '状态条应显示 ○阅读器未连接');
          eq(r.ctl.getState().canvasLink, 'peerLost', '阅读器进 peerLost');
          must(r.ctl.getState().buttonText.indexOf('阅读器连线已断开') >= 0, '按钮应提示重连');
          eq(mod.getSafeState().safe, false, '画布不进 safe');
          must(lib.calls.every(c => !/\/safe\b/.test(c.path)), '不得调用 /safe');
          /* 画布离线仍可编辑保存 PATCH 与布局 PUT */
          const ov = findOverlay(b, 'plr-overlay');
          const card = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
          card.querySelector('[data-act="edit"]').onclick();
          const editorEl = card.querySelector('.plr-sticky-body')._children[0];
          editorEl._children[0].value = 'offline edit body';
          editorEl._children[2]._children[0].onclick();
          await waitFor(() => lib.patches.length >= 1, '离线 PATCH 笔记');
          await drain(6);
          eq(lib.patches[0].body.body, 'offline edit body');
          const patchStatus = writeStatuses.find(x => x.method === 'PATCH' && /\/notes\//.test(x.url));
          must(patchStatus && patchStatus.status === 200, '离线 PATCH 应成功 200');
          ov.querySelector('#plrExpandAll').onclick();
          ov.querySelector('#plrSaveLayout').onclick();
          await waitFor(() => lib.puts.length >= 1, '离线 PUT 布局');
          await drain(4);
          const putStatus = writeStatuses.find(x => x.method === 'PUT' && /\/layout$/.test(x.url));
          must(putStatus && putStatus.status === 200, '离线 PUT 布局应成功 200');
          must(lib.puts[lib.puts.length - 1].body.notes.pn_1, '布局 PUT 应含笔记条目');
          /* 阅读器本地翻页与纸团高亮照常 */
          const pdfOpts = r.pdf.state.opts[0];
          pdfOpts.onPageChange(2);
          eq(r.ctl.getState().currentPage, 2);
          const rBalls = findByClass(r.root, 'rdr-ball');
          const b2 = rBalls.find(x => x.dataset && x.dataset.note === 'pn_2');
          const b1 = rBalls.find(x => x.dataset && x.dataset.note === 'pn_1');
          must(b2 && hasClass(b2, 'active'), '阅读器第 2 页纸团应 active');
          must(b1 && !hasClass(b1, 'active'), '第 1 页纸团不应 active');
          eq(r.ctl.getState().statusText, '○未连接画布');
        } finally {
          try { r.ctl.destroy(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: canvasFetch });
    }
    /* 主动 bye（pagehide）：画布立即未连接、不等 15s；阅读器无异常 */
    {
      const lib = makeFakeLibrary();
      lib.addPaper(makeReadyPaper('p_bye', 'Bye Paper'), []);
      await withFakeBrowser(async (b) => {
        const clock = makeControlledClock(0);
        const bus = makeFakeBus();
        const mod = await import('../src/paper-library.js?dual-t111b=' + (++importSeq));
        const bridge = installBridge(mod, bus, clock);
        const r = makeReaderLite(b, {
          paperId: 'p_bye', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader111b',
        });
        try {
          await r.ctl.start();
          await drain();
          const selfId = r.ctl.getState().selfId;
          r.ctl.onNoteButton();
          await waitFor(() => {
            const st = mod.getRemoteState();
            return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
          }, 'linked');
          await drain(4);
          eq(mod.getRemoteState().readerReachable, true);
          const toastsBefore = toastTexts(b).length;
          b.emitWin('pagehide', {});
          await drain(2);
          eq(mod.getRemoteState().readerReachable, false, '收到 bye 应立即标未连接');
          must(/\u25cb阅读器未连接/.test(findOverlay(b, 'plr-overlay').querySelector('#plrPdf')._html || ''),
            '状态条立即变 ○阅读器未连接');
          eq(r.ctl.getState().pageState, 'reading', 'bye 后阅读器状态不抛错');
          eq(toastTexts(b).length, toastsBefore, 'bye 不弹错误提示');
          eq(mod.getReaderMode(), 'canvas-remote', '画布不因 bye 关闭');
          clock.advance(20000);
          await drain();
          eq(mod.getRemoteState().readerReachable, false);
          eq(toastTexts(b).length, toastsBefore, '离线期间无报错弹窗循环');
        } finally {
          try { r.ctl.destroy(); } catch (_) {}
          try { bridge.destroy(); } catch (_) {}
          await drain(4);
          eq(clock.pending(), 0);
        }
      }, { fetch: lib.fetch });
    }
  });

  /* ================= T-112 ================= */
  await ta('T-112 断开后重连恢复同步且不主动打断阅读器当前页；重连后 409 走既有冲突流程', async () => {
    const lib = makeFakeLibrary();
    const n1 = makeAnchoredNote('p_r', 'pn_1', 'reconnect body', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
    lib.addPaper(makeReadyPaper('p_r', 'Reconnect Paper'), [n1], {
      schema: 'paper-layout/1', paper: 'p_r', canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_1: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } },
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const readerCh = live.createLiveChannel({
        instanceId: 'inst_reader112a', BroadcastChannel: bus.BroadcastChannel,
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      const mod = await import('../src/paper-library.js?dual-t112=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const r = makeReaderLite(b, { paperId: 'p_r', fetchImpl: lib.fetch, clock: clock, bus: bus, channel: readerCh });
      try {
        await r.ctl.start();
        await drain();
        const selfId = r.ctl.getState().selfId;
        eq(selfId, 'inst_reader112a');
        r.ctl.onNoteButton();
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.boundReaderId === selfId && r.ctl.getState().canvasLink === 'linked';
        }, 'linked');
        await drain(4);
        const pdfOpts = r.pdf.state.opts[0];
        pdfOpts.onPageChange(7);
        eq(r.ctl.getState().currentPage, 7);
        /* 断连 */
        bus.partition();
        clock.advance(15100);
        await drain();
        eq(mod.getRemoteState().readerReachable, false);
        eq(r.ctl.getState().canvasLink, 'peerLost');
        /* 恢复投递：阅读器发 reader-hello {page:7} */
        bus.unpartition();
        bus.reset();
        eq(readerCh.send('reader-hello', 'p_r', null, { page: 7 }), true, 'reader-hello 应发出');
        await waitFor(() => mod.getRemoteState().readerReachable === true && r.ctl.getState().canvasLink === 'linked', '重连成功');
        await drain(3);
        const st = mod.getRemoteState();
        eq(st.boundReaderId, selfId);
        eq(st.readerReachable, true);
        eq(r.ctl.getState().buttonText, '笔记（已打开）');
        eq(r.ctl.getState().statusText, '●画布已连接');
        eq(r.ctl.getState().currentPage, 7, '阅读器页码保持 7');
        const co = busData(bus).filter(d => d.type === 'canvas-open');
        eq(co.length, 1, '重连应回一次 canvas-open');
        eq(co[0].to, selfId);
        eq(co[0].payload.visible, true);
        eq(busData(bus).filter(d => d.type === 'goto-anchor').length, 0, '重连不得发 goto-anchor');
        /* 重连后首次保存遇 409：走既有冲突流程、不自动重发覆盖 */
        lib.setPatchFail(function () {
          return mkRes({ error: '笔记已在其他窗口被修改', code: 'updated_at_mismatch', serverVersion: { updatedAt: 'T_conflict' } }, 409);
        });
        const ov = findOverlay(b, 'plr-overlay');
        const card = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
        card.querySelector('[data-act="edit"]').onclick();
        const editorEl = card.querySelector('.plr-sticky-body')._children[0];
        editorEl._children[0].value = 'conflict draft';
        editorEl._children[2]._children[0].onclick();
        await waitFor(() => lib.patches.length >= 1, '首次保存 PATCH');
        await waitFor(() => {
          const msgEl = editorEl._children[3];
          return msgEl._children.some(c => hasClass(c, 'plr-editor-conflict'));
        }, '409 冲突面板');
        await drain(6);
        eq(lib.patches.length, 1, '409 后不得自动重发 PATCH');
        const wrap = editorEl._children[3]._children.find(c => hasClass(c, 'plr-editor-conflict'));
        must(/冲突/.test(textOf(wrap)), '冲突面板应提示冲突');
      } finally {
        try { r.ctl.destroy(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch, confirm: () => true });
  });

  /* ================= T-113（F-32） ================= */
  await ta('T-113（F-32）多篇与多阅读器防串台：B 消息不改 A；R2 显式 open-canvas 切换绑定', async () => {
    const lib = makeFakeLibrary();
    lib.addPaper(makeReadyPaper('p_a', 'Paper A'), [
      makeAnchoredNote('p_a', 'pn_a1', 'a1', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'qa1' }),
      makeAnchoredNote('p_a', 'pn_a2', 'a2', { page: 3, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'qa2' }),
    ]);
    lib.addPaper(makeReadyPaper('p_b', 'Paper B'), [
      makeAnchoredNote('p_b', 'pn_b1', 'b1', { page: 2, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'qb' }),
    ]);
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t113=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const r1 = makeReaderLite(b, {
        paperId: 'p_a', fetchImpl: lib.fetch, clock: clock, bus: bus, instanceId: 'inst_reader113a',
      });
      const r1Raw = makeRawChannel(bus, clock, 'inst_reader113a');
      const r2 = makeRawChannel(bus, clock, 'inst_reader113b');
      const bCh = makeRawChannel(bus, clock, 'inst_paperB1130');
      try {
        await r1.ctl.start();
        await drain();
        const r1Id = r1.ctl.getState().selfId;
        r1.ctl.onNoteButton();
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.boundReaderId === r1Id && r1.ctl.getState().canvasLink === 'linked';
        }, 'R1 linked');
        await drain(4);
        const ov = findOverlay(b, 'plr-overlay');
        const balls = [makeBall(b.doc, 'pn_a1'), makeBall(b.doc, 'pn_a2')];
        ov.querySelectorAll = function (sel) { return sel === '.plr-ball' ? balls : []; };
        ov.querySelector('#plrBalls').querySelectorAll = function (sel) { return sel === '.plr-ball' ? balls : []; };
        const canvasId = mod.getRemoteState().canvasInstanceId;
        bus.reset();
        r1Raw.send('view-state', 'p_a', canvasId, { page: 3, visibleNoteIds: ['pn_a2'] });
        await drain(2);
        eq(mod.getRemoteState().currentPage, 3);
        must(hasClass(balls[1], 'active') && hasClass(balls[1], 'area-active'));
        bus.reset();
        /* 论文 B 的各类非打开消息不得改 A 画布 */
        bCh.send('view-state', 'p_b', null, { page: 9, visibleNoteIds: ['pn_b1'] });
        bCh.send('hover-anchor', 'p_b', null, { noteId: 'pn_b1', on: true });
        bCh.send('goto-anchor', 'p_b', null, { noteId: 'pn_b1', page: 2, rects: [], quote: '' });
        bCh.send('ping', 'p_b', null, { role: 'reader' });
        bCh.send('bye', 'p_b', null, { role: 'reader' });
        bCh.send('reader-hello', 'p_b', null, { page: 4 });
        await drain(3);
        eq(mod.getRemoteState().currentPage, 3, 'B 的消息不得改 A 页码');
        eq(mod.getRemoteState().boundReaderId, r1Id, 'B 的消息不得改 A 绑定');
        eq(mod.getRemoteState().readerReachable, true);
        must(hasClass(balls[1], 'active') && !hasClass(balls[0], 'active'), 'B 的消息不得改 A 纸团高亮');
        eq(r1.ctl.getState().canvasLink, 'linked');
        /* R2 广播 view-state 被忽略 */
        r2.send('view-state', 'p_a', null, { page: 99, visibleNoteIds: [] });
        await drain(2);
        eq(mod.getRemoteState().currentPage, 3);
        /* R2 显式 open-canvas（同篇）→ 先 closed(switch) 再 open */
        bus.reset();
        must(r2.send('open-canvas', 'p_a', null, { readerInstanceId: 'inst_reader113b', focusNoteId: null }) === true);
        await waitFor(() => mod.getRemoteState().boundReaderId === 'inst_reader113b', '切换绑定到 R2');
        await drain(3);
        const fromCanvas = busData(bus).filter(d => d.from === canvasId);
        eq(fromCanvas.map(d => d.type), ['canvas-closed', 'canvas-open'], '出站顺序：先 closed 后 open');
        eq(fromCanvas[0].to, r1Id, 'canvas-closed 定向 R1');
        eq(fromCanvas[0].payload, { reason: 'switch' });
        eq(fromCanvas[0].paperId, 'p_a');
        eq(fromCanvas[1].to, 'inst_reader113b', 'canvas-open 定向 R2');
        eq(fromCanvas[1].paperId, 'p_a');
        eq(fromCanvas[1].payload, { canvasInstanceId: canvasId, visible: true });
        eq(r1.ctl.getState().canvasLink, 'idle', 'R1 收到 switch 后回 idle');
        eq(r1.ctl.getState().buttonText, '＋笔记');
      } finally {
        r1Raw.close();
        r2.close();
        bCh.close();
        try { r1.ctl.destroy(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-114 ================= */
  await ta('T-114 canvas-remote 不建本地 pdf.js、显示远端状态条，关闭清理', async () => {
    const lib = makeFakeLibrary();
    lib.addPaper(makeReadyPaper('p_pdf', 'Remote Paper'), []);
    const rafCbs = [];
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const opens = [];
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
      b.win.open = function (url, target) { opens.push([url, target]); return rw; };
      const mod = await import('../src/paper-library.js?dual-t114=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      try {
        eq(mod.openReader('p_pdf', null, { mode: 'canvas-remote' }), true, 'openReader 返回 true');
        eq(mod.getReaderMode(), 'canvas-remote');
        await waitFor(() => {
          const ov = findOverlay(b, 'plr-overlay');
          return !!ov && /plr-remote-bar/.test(ov.querySelector('#plrPdf')._html || '');
        }, '远端状态条渲染');
        await drain(4);
        /* 冲刷一次 RAF：远端 drawArrows 早退，不得画跨窗曲线（#plrArrows 置空） */
        while (rafCbs.length) {
          const fn = rafCbs.shift();
          try { fn(); } catch (_) {}
        }
        const ov = findOverlay(b, 'plr-overlay');
        eq(ov.className, 'plr-overlay plr-remote', '远端 className');
        eq(ov.dataset.mode, 'canvas-remote');
        eq(ov.querySelector('#plrArrows')._html || '', '', '远端不得画跨窗锚定曲线');
        const urls = lib.calls.map(c => c.url);
        must(urls.every(u => !u.includes('/api/paper-library/pdfs/')), '远端模式不得请求 PDF 流');
        const html = ov.querySelector('#plrPdf')._html || '';
        must(/plr-remote-bar/.test(html), '缺 .plr-remote-bar');
        must(/Remote Paper/.test(html), '状态条应显示论文标题');
        must(/阅读器未连接/.test(html), '状态条应显示 ○阅读器未连接');
        must(/重新打开阅读器窗口/.test(html), '应有重新打开阅读器窗口按钮');
        must(!/plr-pdf-status/.test(html), '不应有本地 pdf 状态');
        must(!/plr-page-box/.test(ov._html || ''), '远端模板不得含本地页面盒');
        const reopen = ov.querySelector('#plrPdf').querySelector('#plrReopenReader');
        must(!!reopen && typeof reopen.onclick === 'function', '状态条重开按钮应可点');
        reopen.onclick();
        eq(opens[0], ['', 'lxp-reader-p_pdf']);
        eq(rw.replaced, ['/reader?paper=p_pdf'], '状态条重开探测后导航到阅读器地址');
        ov.querySelector('#plrClose').onclick();
        await waitFor(() => overlaysOf(b, 'plr-overlay').length === 0, '关闭移除浮层');
        await drain(3);
        eq(mod.getReaderMode(), 'closed');
        eq(mod.getRemoteState(), null);
        /* 源码级：renderPdf 仍是唯一含 createPdfReader 的函数调用 */
        const src = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
        const renderPdfBody = /function renderPdf\(\) \{[\s\S]*?\n\}/.exec(src);
        must(!!renderPdfBody && /createPdfReader\(/.test(renderPdfBody[0]), 'renderPdf 应含 createPdfReader 调用');
        const occurrences = (src.match(/\bcreatePdfReader\b/g) || []).length;
        eq(occurrences, 2, 'createPdfReader 只应出现在 import 与 renderPdf 调用（2 处）');
      } finally {
        try { await mod.closeReader(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch, requestAnimationFrame: function (fn) { rafCbs.push(fn); return rafCbs.length; } });
  });

  /* ================= T-116 ================= */
  await ta('T-116 canvas-remote 默认尺寸 10×6 与槽位参数化；旧默认 6×5（7/6）不变', async () => {
    eq(math.findFreeSlot([], { w: math.DEFAULT_STICKY.w, h: math.DEFAULT_STICKY.h }), { x: 2, y: 1 });
    eq(math.findFreeSlot([], { w: 10, h: 6, colPitch: 11, rowPitch: 7 }), { x: 2, y: 1 });
    function overlaps(a, b) {
      return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    }
    function fill(opts, n) {
      const occupied = [];
      const out = [];
      for (let i = 0; i < n; i++) {
        const s = math.findFreeSlot(occupied, opts);
        const rect = { x: s.x, y: s.y, w: opts.w, h: opts.h };
        out.push(rect);
        occupied.push(rect);
      }
      return out;
    }
    const oldSlots = fill({ w: 6, h: 5 }, 12);
    for (let i = 0; i < oldSlots.length; i++) {
      eq(oldSlots[i], { x: 2 + (i % 3) * 7, y: 1 + Math.floor(i / 3) * 6, w: 6, h: 5 }, '旧槽位 ' + i);
      for (let j = 0; j < i; j++) must(!overlaps(oldSlots[i], oldSlots[j]), '旧槽位重叠');
    }
    const newSlots = fill({ w: 10, h: 6, colPitch: 11, rowPitch: 7 }, 12);
    for (let i = 0; i < newSlots.length; i++) {
      eq(newSlots[i], { x: 2 + (i % 3) * 11, y: 1 + Math.floor(i / 3) * 7, w: 10, h: 6 }, '新槽位 ' + i);
      for (let j = 0; j < i; j++) must(!overlaps(newSlots[i], newSlots[j]), '新槽位重叠');
    }
    eq(math.DEFAULT_STICKY, { w: 6, h: 5 }, '默认常量不得被改');
    /* DOM 桩：远端 12 张展开 + 保存的 PUT 条目 10×6、槽位同纯函数 */
    const lib = makeFakeLibrary();
    const notes = [];
    for (let i = 0; i < 12; i++) {
      notes.push(makeAnchoredNote('p_lay', 'pn_' + i, 'body ' + i,
        { page: 1, rects: [[0.1, 0.01 * i, 0.4, 0.05]], quote: 'q' + i }));
    }
    lib.addPaper(makeReadyPaper('p_lay', 'Layout Paper'), notes);
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t116=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      try {
        mod.openReader('p_lay', null, { mode: 'canvas-remote' });
        await waitFor(() => {
          const ov = findOverlay(b, 'plr-overlay');
          return !!ov && /Layout Paper/.test(ov.querySelector('#plrTitle').textContent || '');
        }, '画布加载');
        await drain(3);
        const ov = findOverlay(b, 'plr-overlay');
        ov.querySelector('#plrExpandAll').onclick();
        await drain(2);
        const cards = ov.querySelector('#plrStickyLayer')._children;
        eq(cards.length, 12, '应展开 12 张便利贴');
        for (const c of cards) {
          eq(c.style.width, '240px', '便利贴宽度应为 10 格');
          eq(c.style.height, '144px', '便利贴高度应为 6 格');
        }
        ov.querySelector('#plrSaveLayout').onclick();
        await waitFor(() => lib.puts.length >= 1, '保存布局');
        await drain(3);
        const savedNotes = lib.puts[lib.puts.length - 1].body.notes;
        const ids = Object.keys(savedNotes);
        eq(ids.length, 12);
        const rects = ids.map(id => ({ x: savedNotes[id].x, y: savedNotes[id].y, w: savedNotes[id].w, h: savedNotes[id].h }));
        for (const r of rects) {
          eq(r.w, 10, 'w 应为 10');
          eq(r.h, 6, 'h 应为 6');
        }
        for (let i = 0; i < rects.length; i++) {
          for (let j = 0; j < i; j++) must(!overlaps(rects[i], rects[j]), '远端布局条目不得重叠');
        }
        eq(rects.map(r => r.x + ',' + r.y).sort(), newSlots.map(s => s.x + ',' + s.y).sort(),
          '12 格槽位应与 10×6/11/7 纯函数结果一致');
      } finally {
        try { await mod.closeReader(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-118 ================= */
  await ta('T-118 另一篇论文的 open-canvas 与未保存草稿保护（confirm false 留 A / true 切 B）', async () => {
    const lib = makeFakeLibrary();
    lib.addPaper(makeReadyPaper('p_a', 'Paper A'), [
      makeAnchoredNote('p_a', 'pn_a', 'alpha body', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'qa' }),
    ], {
      schema: 'paper-layout/1', paper: 'p_a', canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_a: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } },
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    lib.addPaper(makeReadyPaper('p_b', 'Paper B'), [
      makeAnchoredNote('p_b', 'pn_b', 'beta body', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'qb' }),
    ]);
    let confirmCalls = 0;
    let confirmAnswer = false;
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t118=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const rA = makeRawChannel(bus, clock, 'inst_reader118a');
      const rB = makeRawChannel(bus, clock, 'inst_reader118b');
      try {
        rA.send('open-canvas', 'p_a', null, { readerInstanceId: 'inst_reader118a', focusNoteId: null });
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.paperId === 'p_a' && st.boundReaderId === 'inst_reader118a';
        }, 'A 画布打开');
        await drain(4);
        const ovA = findOverlay(b, 'plr-overlay');
        const card = ovA.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_a');
        must(!!card, 'A 便利贴存在');
        card.querySelector('[data-act="edit"]').onclick();
        const editorEl = card.querySelector('.plr-sticky-body')._children[0];
        editorEl._children[0].value = 'draft A unsaved';
        const oldCanvasId = mod.getRemoteState().canvasInstanceId;
        bus.reset();
        /* confirm=false：保留 A 与草稿，不给 B 发 canvas-open，不残留 opening */
        confirmAnswer = false;
        rB.send('open-canvas', 'p_b', null, { readerInstanceId: 'inst_reader118b', focusNoteId: null });
        await drain(4);
        eq(confirmCalls, 1, '应弹一次草稿确认');
        const stA = mod.getRemoteState();
        must(!!stA && stA.paperId === 'p_a', '取消后画布仍是 A');
        eq(stA.boundReaderId, 'inst_reader118a');
        eq(overlaysOf(b, 'plr-overlay').length, 1, '取消后仍只有一个浮层');
        must(ovA.querySelector('#plrStickyLayer')._children.includes(card), '草稿卡片 DOM 仍在');
        eq(card.querySelector('.plr-sticky-body')._children[0]._children[0].value, 'draft A unsaved');
        eq(bridge.getState().opening, false, '取消后桥接 opening 不得残留');
        eq(bridge.getState().pendingPaperId, null);
        eq(busData(bus).filter(d => d.type === 'canvas-open').length, 0, '取消时不给 B 发 canvas-open');
        eq(busData(bus).filter(d => d.type === 'canvas-closed').length, 0, '取消时不关闭 A');
        /* confirm=true：先关 A（定向 canvas-closed switch）再打开 B 并给 B 回 canvas-open */
        confirmAnswer = true;
        rB.send('open-canvas', 'p_b', null, { readerInstanceId: 'inst_reader118b', focusNoteId: null });
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.paperId === 'p_b' && st.boundReaderId === 'inst_reader118b';
        }, '切换到 B');
        await drain(4);
        eq(confirmCalls, 2);
        eq(overlaysOf(b, 'plr-overlay').length, 1, '切换后只保留 B 浮层');
        const stB = mod.getRemoteState();
        must(stB.canvasInstanceId !== oldCanvasId, 'B 画布是新实例');
        const data = busData(bus);
        const closedIdx = data.findIndex(d => d.type === 'canvas-closed');
        const openIdx = data.findIndex(d => d.type === 'canvas-open');
        must(closedIdx >= 0 && openIdx >= 0 && closedIdx < openIdx, '顺序应先 canvas-closed 再 canvas-open');
        eq(data[closedIdx].from, oldCanvasId);
        eq(data[closedIdx].to, 'inst_reader118a');
        eq(data[closedIdx].payload, { reason: 'switch' });
        eq(data[closedIdx].paperId, 'p_a');
        eq(data[openIdx].from, stB.canvasInstanceId);
        eq(data[openIdx].to, 'inst_reader118b');
        eq(data[openIdx].payload, { canvasInstanceId: stB.canvasInstanceId, visible: true });
        eq(data[openIdx].paperId, 'p_b');
        const ovB = findOverlay(b, 'plr-overlay');
        eq(ovB.querySelector('#plrTitle').textContent, 'Paper B');
        must(/Paper B/.test(ovB.querySelector('#plrPdf')._html || ''), 'B 状态条标题');
      } finally {
        confirmAnswer = true;
        rA.close();
        rB.close();
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch, confirm: function () { confirmCalls++; return confirmAnswer; } });
  });

  /* ================= T-119 ================= */
  await ta('T-119 旧 openReader 默认模式兼容与桥接幂等', async () => {
    const libA = makeFakeLibrary();
    libA.addPaper(makePaper('p_emb', 'Embedded Paper'), [
      makeAnchoredNote('p_emb', 'pn_1', 'note one', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q' }),
    ]);
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/paper-library.js?dual-t119a=' + (++importSeq));
      try {
        eq(mod.openReader('p_emb', 'pn_1'), true);
        eq(mod.getReaderMode(), 'embedded');
        await waitFor(() => {
          const ov = findOverlay(b, 'plr-overlay');
          return !!ov && /Embedded Paper/.test(ov.querySelector('#plrTitle').textContent || '');
        }, '默认内嵌加载');
        const ov = findOverlay(b, 'plr-overlay');
        eq(ov.className, 'plr-overlay', '嵌入模式 className 必须精确 plr-overlay');
        eq(ov.dataset.mode, 'embedded');
        must(!/plrRemoteMode|plrRemoteState|plr-remote/.test(ov._html || ''), '嵌入模板不得含远端节点');
        const html = ov._html || '';
        must(html.indexOf('id="plrBalls"') > html.indexOf('id="plrCanvas"'), '嵌入模式纸团栏仍在 #plrCanvas 内');
        must(/plr-nopdf/.test(ov.querySelector('#plrPdf')._html || ''), '嵌入模式应走 renderPdf（无 PDF 提示）');
        await mod.closeReader();
        await drain(3);
        eq(mod.openReader('p_emb', 'pn_1', { mode: 'embedded' }), true);
        eq(mod.getReaderMode(), 'embedded');
        await waitFor(() => {
          const ov2 = findOverlay(b, 'plr-overlay');
          return !!ov2 && /Embedded Paper/.test(ov2.querySelector('#plrTitle').textContent || '');
        }, '显式 embedded 加载');
        eq(findOverlay(b, 'plr-overlay').className, 'plr-overlay');
        await mod.closeReader();
        await drain(3);
      } finally { try { await mod.closeReader(); } catch (_) {} }
    }, { fetch: libA.fetch });

    const libB = makeFakeLibrary();
    libB.addPaper(makeReadyPaper('p_b', 'Bridge Paper'), []);
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t119b=' + (++importSeq));
      const b1 = installBridge(mod, bus, clock);
      eq(bus.created(), 1, '桥接只创建一个通道');
      const b2 = installBridge(mod, bus, clock);
      const b3 = installBridge(mod, bus, clock);
      must(b1 === b2 && b2 === b3, '重复 installReaderBridge 应返回同一个 API 对象');
      eq(bus.created(), 1, '重复调用不得多建通道');
      const rCh = makeRawChannel(bus, clock, 'inst_reader119a');
      try {
        bus.reset();
        must(rCh.send('open-canvas', 'p_b', null, { readerInstanceId: 'inst_reader119a', focusNoteId: null }) === true);
        await waitFor(() => {
          const st = mod.getRemoteState();
          return !!st && st.boundReaderId === 'inst_reader119a';
        }, '桥接打开画布');
        await drain(4);
        eq(overlaysOf(b, 'plr-overlay').length, 1, '一条 open-canvas 只出现一个浮层');
        const co = busData(bus).filter(d => d.type === 'canvas-open');
        eq(co.length, 1, '只回一条 canvas-open 应答');
        eq(co[0].to, 'inst_reader119a');
      } finally { rCh.close(); }
      b1.destroy();
      b1.destroy();
      await drain(4);
      eq(mod.getReaderMode(), 'closed', 'destroy 后画布关闭');
      eq(bus.created(), 0, 'destroy 后无残留通道');
      eq(clock.pending(), 0, 'destroy 后无残留定时器');
    }, { fetch: libB.fetch });
  });

  /* ================= T-120（画布侧） ================= */
  await ta('T-120 实时通道完全不可用时的降级（画布侧）：状态条联动不可用、仍可编辑保存、关闭无抛', async () => {
    const throwingStorage = makeLocalStorage({ fail: () => true });
    const lib = makeFakeLibrary();
    const n1 = makeAnchoredNote('p_x', 'pn_1', 'degraded body', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
    lib.addPaper(makeReadyPaper('p_x', 'Degraded Paper'), [n1], {
      schema: 'paper-layout/1', paper: 'p_x', canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_1: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true } },
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const mod = await import('../src/paper-library.js?dual-t120=' + (++importSeq));
      const bridge = mod.installReaderBridge({
        BroadcastChannel: null,
        localStorage: throwingStorage,
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        mod.openReader('p_x', null, { mode: 'canvas-remote' });
        await waitFor(() => {
          const ov = findOverlay(b, 'plr-overlay');
          return !!ov && /plr-remote-bar/.test(ov.querySelector('#plrPdf')._html || '');
        }, '远端画布加载');
        await drain(3);
        const ov = findOverlay(b, 'plr-overlay');
        eq(mod.getRemoteState().transport, 'none');
        must(/联动不可用/.test(ov.querySelector('#plrPdf')._html || ''), '状态条应显示联动不可用');
        eq(mod.getSafeState().safe, false, '不进 safe');
        const card = ov.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
        card.querySelector('[data-act="edit"]').onclick();
        const editorEl = card.querySelector('.plr-sticky-body')._children[0];
        editorEl._children[0].value = 'degraded edit saved';
        editorEl._children[2]._children[0].onclick();
        await waitFor(() => lib.patches.length >= 1, '降级下 PATCH 保存');
        await drain(4);
        eq(lib.patches[0].body.body, 'degraded edit saved');
        eq(mod.getSafeState().safe, false);
        ov.querySelector('#plrClose').onclick();
        await waitFor(() => overlaysOf(b, 'plr-overlay').length === 0, '关闭移除');
        await drain(3);
        eq(mod.getReaderMode(), 'closed');
        eq(mod.getRemoteState(), null);
      } finally {
        try { bridge.destroy(); } catch (_) {}
        await drain(3);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-122（独立复核修复） ================= */
  await ta('T-122 实时 open-canvas/focusNoteId 只改本地视图，不触发任何写请求（布局 PUT=0）', async () => {
    const lib = makeFakeLibrary();
    const n1 = makeAnchoredNote('p_f', 'pn_1', 'one', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
    const n2 = makeAnchoredNote('p_f', 'pn_2', 'two', { page: 1, rects: [[0.1, 0.5, 0.5, 0.6]], quote: 'q2' });
    lib.addPaper(makeReadyPaper('p_f', 'Focus Paper'), [n1, n2], {
      schema: 'paper-layout/1', paper: 'p_f', canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_2: { x: 2, y: 1, w: 10, h: 6, z: 5, open: true } },
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t122=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const raw = makeRawChannel(bus, clock, 'inst_t122reader1');
      /* 只统计本篇 p_f 的写请求：其他用例可能遗留真实定时器打到全局 fetch，与本测试论文无关。
         必须按完整论文段精确匹配，不能用前缀（随机 p_<uuid> 也可能以 p_f 开头）。 */
      const pFBase = '/api/paper-library/papers/p_f';
      const pFWriteCalls = () => lib.calls.filter(c => c.method !== 'GET' &&
        (c.path === pFBase || c.path.indexOf(pFBase + '/') === 0));
      const pFPuts = () => lib.puts.filter(x => x.pid === 'p_f');
      try {
        /* 1) 画布未开：open-canvas 带 focusNoteId → 打开并展开置顶（loadReader 焦点分支） */
        must(raw.send('open-canvas', 'p_f', null, { readerInstanceId: 'inst_t122reader1', focusNoteId: 'pn_1' }) === true);
        await waitFor(() => {
          const st = mod.getRemoteState();
          const ov = findOverlay(b, 'plr-overlay');
          return !!st && st.boundReaderId === 'inst_t122reader1' && !!ov &&
            ov.querySelector('#plrStickyLayer')._children.some(c => c.dataset.note === 'pn_1');
        }, 'open-canvas focus pn_1');
        await drain(4);
        const ov = findOverlay(b, 'plr-overlay');
        /* 2) 画布已开同篇：再带 focusNoteId=pn_2 聚焦置顶（focusStickyOnRemote 分支） */
        must(raw.send('open-canvas', 'p_f', null, { readerInstanceId: 'inst_t122reader1', focusNoteId: 'pn_2' }) === true);
        await waitFor(() => {
          const cards = ov.querySelector('#plrStickyLayer')._children;
          const c1 = cards.find(c => c.dataset.note === 'pn_1');
          const c2 = cards.find(c => c.dataset.note === 'pn_2');
          return !!c1 && !!c2 && Number(c2.style.zIndex) > Number(c1.style.zIndex);
        }, 'same paper focus pn_2');
        await drain(4);
        eq(pFWriteCalls().length, 0, '实时 open-canvas/focusNoteId 后立即不得有非 GET 请求');
        /* 等过布局防抖窗口（500ms）：仍然不得自动 PUT 布局 */
        await new Promise(r => setTimeout(r, 650));
        await drain(4);
        eq(pFPuts().length, 0, '防抖窗口后不得自动 PUT 布局');
        eq(pFWriteCalls().length, 0,
          '实时消息全程不得触发任何 PATCH/PUT/POST/DELETE：' +
          JSON.stringify(pFWriteCalls().map(c => c.method + ' ' + c.path)));
        /* 3) 用户手动点「保存布局」仍正常写（未把写能力关掉） */
        ov.querySelector('#plrSaveLayout').onclick();
        await waitFor(() => pFPuts().length >= 1, '手动保存布局');
        await drain(6);
        const savedNotes = pFPuts()[pFPuts().length - 1].body.notes;
        eq(savedNotes.pn_1.open, true, '手动保存应包含展开的 pn_1');
        eq(savedNotes.pn_2.open, true, '手动保存应包含展开的 pn_2');
        must(Number(savedNotes.pn_2.z) > Number(savedNotes.pn_1.z), 'pn_2 应置顶');
        /* 4) 无额外布局改动时关闭不追加 PUT */
        const putsBeforeClose = pFPuts().length;
        ov.querySelector('#plrClose').onclick();
        await waitFor(() => overlaysOf(b, 'plr-overlay').length === 0, '关闭画布');
        await drain(6);
        eq(pFPuts().length, putsBeforeClose, '关闭不得额外 PUT 布局');
      } finally {
        raw.close();
        try { await mod.closeReader(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch });
  });

  /* ================= T-123（独立复核修复） ================= */
  await ta('T-123 notes-changed 编辑中保留当前编辑器并刷新非编辑便利贴，编辑结束后补画', async () => {
    const lib = makeFakeLibrary();
    const n1 = makeAnchoredNote('p_e', 'pn_1', 'body one', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
    const n2 = makeAnchoredNote('p_e', 'pn_2', 'body two', { page: 1, rects: [[0.1, 0.6, 0.5, 0.7]], quote: 'q2' });
    lib.addPaper(makeReadyPaper('p_e', 'Edit Paper'), [n1, n2], {
      schema: 'paper-layout/1', paper: 'p_e', canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        pn_1: { x: 2, y: 1, w: 10, h: 6, z: 1, open: true },
        pn_2: { x: 14, y: 1, w: 10, h: 6, z: 2, open: true },
        pn_3: { x: 26, y: 1, w: 10, h: 6, z: 3, open: true },
      },
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t123=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const raw = makeRawChannel(bus, clock, 'inst_t123reader1');
      try {
        raw.send('open-canvas', 'p_e', null, { readerInstanceId: 'inst_t123reader1', focusNoteId: null });
        await waitFor(() => {
          const st = mod.getRemoteState();
          const ov = findOverlay(b, 'plr-overlay');
          return !!st && st.boundReaderId === 'inst_t123reader1' && !!ov &&
            ov.querySelector('#plrStickyLayer')._children.length === 2;
        }, '画布打开');
        await drain(4);
        const ov = findOverlay(b, 'plr-overlay');
        const layer = ov.querySelector('#plrStickyLayer');
        const card1Before = layer._children.find(c => c.dataset.note === 'pn_1');
        const card2Before = layer._children.find(c => c.dataset.note === 'pn_2');
        must(!!card1Before && !!card2Before, '初始两张卡片');
        /* 编辑 pn_1 并输入草稿（pn_3 还没有对应笔记，布局已预留槽位） */
        card1Before.querySelector('[data-act="edit"]').onclick();
        const editorEl = card1Before.querySelector('.plr-sticky-body')._children[0];
        editorEl._children[0].value = 'draft kept';
        /* 远端新增 pn_3（排最前）并修改 pn_1/pn_2 正文，推 notes-changed */
        const n3 = makeAnchoredNote('p_e', 'pn_3', 'body three', { page: 1, rects: [[0.05, 0.05, 0.5, 0.1]], quote: 'q3' });
        n1.body = 'body one SERVER';
        n2.body = 'body two CHANGED';
        lib.notes.set('p_e', [n1, n2, n3]);
        must(raw.send('notes-changed', 'p_e', null, { noteId: null }) === true);
        await waitFor(() => {
          const cards = layer._children;
          const c2 = cards.find(c => c.dataset.note === 'pn_2');
          return cards.some(c => c.dataset.note === 'pn_3') &&
            !!c2 && /CHANGED/.test(c2._html || '') &&
            /#3<\/button>/.test(c2._html || '');
        }, '非编辑便利贴与新笔记刷新');
        await drain(4);
        eq(lib.puts.filter(x => x.pid === 'p_e').length, 0, 'notes-changed 不得产生布局 PUT');
        eq(lib.posts.length + lib.patches.length, 0, 'notes-changed 不得产生笔记写请求');
        const pEBase = '/api/paper-library/papers/p_e';
        eq(lib.calls.filter(c => c.method !== 'GET' &&
          (c.path === pEBase || c.path.indexOf(pEBase + '/') === 0)).length, 0,
          'notes-changed 对本篇不得产生非 GET 请求');
        /* 编辑中的 pn_1：DOM 与草稿保留，不被重画 */
        must(layer._children.find(c => c.dataset.note === 'pn_1') === card1Before, '编辑中的卡片引用应保持不变');
        eq(card1Before.querySelector('.plr-sticky-body')._children[0]._children[0].value, 'draft kept', '草稿应保留');
        /* 非编辑卡片 pn_2 重画且正文/编号更新；新增 pn_3 卡片出现且排 #1 */
        const card2After = layer._children.find(c => c.dataset.note === 'pn_2');
        must(card2After !== card2Before, '非编辑便利贴应被重画');
        must(/body two CHANGED/.test(card2After._html || ''), 'pn_2 正文应更新为服务端新内容');
        const card3After = layer._children.find(c => c.dataset.note === 'pn_3');
        must(!!card3After, '新增笔记 pn_3 应生成卡片');
        must(/body three/.test(card3After._html || ''), 'pn_3 正文');
        must(/#1<\/button>/.test(card3After._html || ''), 'pn_3 应为 #1');
        const balls = ov.querySelector('#plrBalls');
        eq((balls._html.match(/data-note=/g) || []).length, 3, '纸团应有 3 条');
        /* 取消编辑（确认丢弃草稿）→ 微任务补画：pn_1 卡片重建成新编号 #2 与服务端正文 */
        const bar = editorEl._children[2];
        const cancelBtn = bar._children.find(x => x && typeof x.getAttribute === 'function' &&
          x.getAttribute('data-act') === 'cancel');
        must(!!cancelBtn, '编辑器应有取消按钮');
        cancelBtn.onclick();
        await drain(6);
        const card1AfterCancel = layer._children.find(c => c.dataset.note === 'pn_1');
        must(!!card1AfterCancel, '取消后 pn_1 卡片仍在');
        must(card1AfterCancel !== card1Before, '编辑结束后应补画 pn_1 卡片');
        must(/body one SERVER/.test(card1AfterCancel._html || ''), '补画后应显示服务端最新正文');
        must(/#2<\/button>/.test(card1AfterCancel._html || ''), '补画后 pn_1 徽标应更新为 #2');
        must(!!layer._children.find(c => c.dataset.note === 'pn_2'), 'pn_2 仍在');
        must(!!layer._children.find(c => c.dataset.note === 'pn_3'), 'pn_3 仍在');
      } finally {
        raw.close();
        try { await mod.closeReader(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch, confirm: () => true });
  });

  /* ================= T-124（独立复核修复） ================= */
  await ta('T-124 实时 focusNoteId 标脏但不自动 PUT：直接关闭冲刷布局与本地恢复，重开保留展开/置顶', async () => {
    const lib = makeFakeLibrary();
    const n1 = makeAnchoredNote('p_g', 'pn_1', 'one', { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: 'q1' });
    const n2 = makeAnchoredNote('p_g', 'pn_2', 'two', { page: 1, rects: [[0.1, 0.6, 0.5, 0.7]], quote: 'q2' });
    lib.addPaper(makeReadyPaper('p_g', 'Dirty Focus Paper'), [n1, n2], {
      schema: 'paper-layout/1', paper: 'p_g', canvas: { x: 0, y: 0, zoom: 1 }, notes: {},
      updatedAt: '2026-12-23T00:00:00.000Z',
    });
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(0);
      const bus = makeFakeBus();
      const mod = await import('../src/paper-library.js?dual-t124=' + (++importSeq));
      const bridge = installBridge(mod, bus, clock);
      const raw = makeRawChannel(bus, clock, 'inst_t124reader1');
      const pGPuts = () => lib.puts.filter(x => x.pid === 'p_g');
      const recKey = 'lxp.plr.recover.p_g';
      try {
        /* 1) 画布未开：open-canvas 带 focusNoteId=pn_1（loadReader 焦点分支） */
        must(raw.send('open-canvas', 'p_g', null, { readerInstanceId: 'inst_t124reader1', focusNoteId: 'pn_1' }) === true);
        await waitFor(() => {
          const st = mod.getRemoteState();
          const ov = findOverlay(b, 'plr-overlay');
          return !!st && st.boundReaderId === 'inst_t124reader1' && !!ov &&
            ov.querySelector('#plrStickyLayer')._children.some(c => c.dataset.note === 'pn_1');
        }, 'open focus pn_1');
        await drain(4);
        const ov = findOverlay(b, 'plr-overlay');
        /* 2) 同篇已开再 focus pn_2（focusStickyOnRemote 分支） */
        must(raw.send('open-canvas', 'p_g', null, { readerInstanceId: 'inst_t124reader1', focusNoteId: 'pn_2' }) === true);
        await waitFor(() => {
          const cards = ov.querySelector('#plrStickyLayer')._children;
          const c1 = cards.find(c => c.dataset.note === 'pn_1');
          const c2 = cards.find(c => c.dataset.note === 'pn_2');
          return !!c1 && !!c2 && Number(c2.style.zIndex) > Number(c1.style.zIndex);
        }, 'same paper focus pn_2');
        await drain(4);
        eq(pGPuts().length, 0, '实时 focus 后不得立即 PUT');
        /* 等过布局防抖 500ms + 本地恢复节流 1000ms：不得自动 PUT，但本地恢复快照应写入 */
        await new Promise(r => setTimeout(r, 1100));
        await drain(4);
        eq(pGPuts().length, 0, '实时 focus 只标脏，不得触发防抖布局 PUT');
        const recRaw = b.storage.getItem(recKey);
        must(!!recRaw, '实时 focus 标脏后应写本地恢复快照');
        const rec = JSON.parse(recRaw);
        must(!!(rec && rec.notes && rec.notes.pn_1 && rec.notes.pn_2), '恢复快照应含 pn_1/pn_2 布局条目');
        eq(rec.notes.pn_1.open, true, '恢复快照 pn_1 应展开');
        eq(rec.notes.pn_2.open, true, '恢复快照 pn_2 应展开');
        must(Number(rec.notes.pn_2.z) > Number(rec.notes.pn_1.z), '恢复快照 pn_2 应置顶');
        /* 3) 不点「保存布局」直接关画布：关闭冲刷布局 PUT，成功后清恢复快照 */
        ov.querySelector('#plrClose').onclick();
        await waitFor(() => overlaysOf(b, 'plr-overlay').length === 0, '关闭画布');
        await waitFor(() => pGPuts().length >= 1, '关闭冲刷布局');
        await drain(6);
        eq(pGPuts().length, 1, '关闭应恰好冲刷一次布局 PUT');
        const savedNotes = pGPuts()[0].body.notes;
        eq(savedNotes.pn_1.open, true, '关闭保存 pn_1 应展开');
        eq(savedNotes.pn_2.open, true, '关闭保存 pn_2 应展开');
        must(Number(savedNotes.pn_2.z) > Number(savedNotes.pn_1.z), '关闭保存 pn_2 应仍置顶');
        eq(b.storage.getItem(recKey), null, '布局关闭保存成功后应清掉本地恢复快照');
        /* 4) 重开（无 focus）：从服务端读回 pn_1/pn_2 均展开且置顶顺序保留；重开不再 PUT */
        must(raw.send('open-canvas', 'p_g', null, { readerInstanceId: 'inst_t124reader1', focusNoteId: null }) === true);
        await waitFor(() => {
          const st = mod.getRemoteState();
          const ov2 = findOverlay(b, 'plr-overlay');
          return !!st && st.boundReaderId === 'inst_t124reader1' && !!ov2 &&
            ov2.querySelector('#plrStickyLayer')._children.length === 2;
        }, '重开无 focus');
        await drain(4);
        const ov2 = findOverlay(b, 'plr-overlay');
        const cards2 = ov2.querySelector('#plrStickyLayer')._children;
        const r1 = cards2.find(c => c.dataset.note === 'pn_1');
        const r2 = cards2.find(c => c.dataset.note === 'pn_2');
        must(!!r1 && !!r2, '重开后 pn_1/pn_2 卡片都应展开');
        must(Number(r2.style.zIndex) > Number(r1.style.zIndex), '重开后置顶顺序应保留');
        eq(pGPuts().length, 1, '重开只读不 PUT');
      } finally {
        raw.close();
        try { await mod.closeReader(); } catch (_) {}
        try { bridge.destroy(); } catch (_) {}
        await drain(4);
        eq(clock.pending(), 0);
      }
    }, { fetch: lib.fetch });
  });
}
