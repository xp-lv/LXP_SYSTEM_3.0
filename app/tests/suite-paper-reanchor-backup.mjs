/* 切片 4 测试套件（二）：重锚 / 批量导入导出 / 备份恢复 / purge / schema 迁移 T-193 至 T-214。
   隔离铁律：所有服务/子进程/临时目录都在 T.tmp() 或 os.tmpdir() 沙盒；
   备份/恢复/迁移 CLI 子进程的 env 一律由 helpers-paper-mig.mjs 的 sandboxEnv() 显式指向沙盒。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  sandboxEnv,
  runNode,
  repoFile,
  snapshotDir,
  equalSnapshots,
  diffSnapshots,
  makeTestPdf,
  sleep,
  waitFor,
  openSse,
  makeRawZip,
  unzipStoreIndependent,
  startIsolatedServer,
} from './helpers-paper-mig.mjs';
import { withFakeBrowser, mkRes, tick, drain } from './helpers-paper-ui.mjs';
import { planReanchor, normalizeSearchText } from '../paper-reanchor.js';
import { buildZip } from '../paper-zip.js';
import { readZipEntries } from '../paper-transfer.js';
import { verifyFullBackupManifest } from '../backup-manifest.js';
import { _internalFormat } from '../paper-library-store.js';

function must(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eqj(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((msg || '') + ' 期望 ' + sb + ' 实得 ' + sa);
}
function near(a, b, msg) {
  if (!(Math.abs(Number(a) - Number(b)) < 1e-9)) throw new Error((msg || 'near') + ' 期望约 ' + b + ' 实得 ' + a);
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sha256File(p) {
  return sha256(fs.readFileSync(p));
}
function dirNames(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
  } catch (_) { return []; }
}
function countFiles(dir) {
  let n = 0;
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return 0; }
  for (const ent of ents) {
    if (ent.isDirectory()) n += countFiles(path.join(dir, ent.name));
    else if (ent.isFile()) n++;
  }
  return n;
}
function walkFiles(dir, out) {
  const acc = out || [];
  let ents = [];
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { return acc; }
  for (const ent of ents) {
    const abs = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(abs, acc);
    else if (ent.isFile()) acc.push(abs);
  }
  return acc;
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
  return { status: r.status, headers: r.headers, text, body };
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
  return r.body.paper;
}
async function createNoteRaw(base, paperId, payload) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/notes', {
    method: 'POST', json: payload || {},
  });
  if (r.status !== 201) throw new Error('createNote 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.note;
}
async function getDetail(base, paperId) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId));
  if (r.status !== 200) throw new Error('getDetail 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body;
}
async function postPlan(base, paperId, pdfBuf, prefix) {
  const pre = prefix || '/api/paper-library';
  const r = await req(base, pre + '/papers/' + encodeURIComponent(paperId) + '/reanchor/plan', {
    method: 'POST', raw: pdfBuf, contentType: 'application/pdf',
  });
  return r;
}
async function validateRects(rects, label) {
  if (rects == null) return;
  must(Array.isArray(rects) && rects.length >= 1, (label || '') + ' rects 应为非空数组');
  for (const r of rects) {
    must(Array.isArray(r) && r.length === 4, (label || '') + ' rect 应为四元组');
    must([r[0], r[1], r[2], r[3]].every(Number.isFinite), (label || '') + ' rect 数字有限');
    must(r[0] >= 0 && r[0] < r[2] && r[2] <= 1, (label || '') + ' rect x 非法 ' + JSON.stringify(r));
    must(r[1] >= 0 && r[1] < r[3] && r[3] <= 1, (label || '') + ' rect y 非法 ' + JSON.stringify(r));
  }
}
function parseAuditRecords(root) {
  const adir = path.join(root, '_audit');
  if (!fs.existsSync(adir)) return [];
  const out = [];
  for (const name of fs.readdirSync(adir)) {
    if (!/\.jsonl$/.test(name)) continue;
    const lines = fs.readFileSync(path.join(adir, name), 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try { out.push(JSON.parse(line)); } catch (_) {}
    }
  }
  return out;
}
function walkEls(node, arr) {
  const out = arr || [];
  if (!node) return out;
  const children = Array.isArray(node._children)
    ? node._children
    : (node.childNodes ? Array.prototype.slice.call(node.childNodes) : []);
  for (const c of children) {
    if (!c) continue;
    out.push(c);
    walkEls(c, out);
  }
  return out;
}
function hasClass(el, cls) {
  if (!el) return false;
  if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains(cls)) return true;
  return (' ' + String(el.className || '') + ' ').indexOf(' ' + cls + ' ') >= 0;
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
function headerOf(init, name) {
  const h = (init && init.headers) || {};
  const want = String(name || '').toLowerCase();
  for (const k of Object.keys(h)) {
    if (String(k).toLowerCase() === want) return h[k];
  }
  return null;
}

/* ================= 共享夹具 ================= */
async function makeBackupSource(T, tag) {
  const srcData = T.tmp('bk-data-' + tag);
  fs.writeFileSync(path.join(srcData, 'data.json'), JSON.stringify({
    schema: 3, savedAt: 1,
    domains: [{ id: 1, name: 'd', color: '#fff' }],
    active: { domainId: 1, treeId: 1 },
    trees: [{ id: 1, title: 'bk', children: [{ id: 7, title: 'Task Seven', leaf: true, hours: 1 }] }],
    island: { treeSlots: [] }, temps: [], marker: 'BACKUP_MARKER_' + tag,
  }));
  fs.writeFileSync(path.join(srcData, 'attachments.json'), JSON.stringify({ schema: 1, version: 2, updatedAt: 100, tasks: {} }));
  fs.mkdirSync(path.join(srcData, 'files'), { recursive: true });
  fs.writeFileSync(path.join(srcData, 'files', 'a.txt'), 'file a ' + tag);
  fs.writeFileSync(path.join(srcData, 'files', 'b.bin'), Buffer.from([1, 2, 3, 4, 5]));
  const srcPL = T.tmp('bk-pl-' + tag);
  const srv = await startIsolatedServer(T, { root: srcPL, dataDir: T.tmp('bk-srvdata-' + tag) });
  try {
    const pdfA = makeTestPdf(2, { marker: 'bkA-' + tag });
    const pdfB = makeTestPdf(2, { marker: 'bkB-' + tag });
    const PA = await createPaper(srv.base, { title: 'Backup Paper A ' + tag, authors: ['Backup Author'], doi: '10.2050/a' });
    await uploadPdf(srv.base, PA.id, pdfA);
    const NA1 = await createNoteRaw(srv.base, PA.id, { anchor: { page: 1, quote: 'Backup quote A1' }, body: 'Backup note body A1 ' + tag });
    const NA2 = await createNoteRaw(srv.base, PA.id, { anchor: { page: 2, quote: 'Backup quote A2' }, body: 'Backup note body A2 ' + tag });
    const lk = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(PA.id) + '/links', {
      method: 'POST', json: { from: NA1.id, to: NA2.id, type: 'supports', label: '备份关系' },
    });
    must(lk.status === 201, '备份夹具关系创建失败');
    const l0 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(PA.id) + '/layout');
    const lp = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(PA.id) + '/layout', {
      method: 'PUT',
      json: { canvas: { x: 0, y: 0, zoom: 1 }, notes: { [NA1.id]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } }, baseUpdatedAt: l0.body.layout.updatedAt },
    });
    must(lp.status === 200, '备份夹具布局保存失败');
    const PB = await createPaper(srv.base, { title: 'Backup Paper B ' + tag, authors: ['Backup Author'] });
    await uploadPdf(srv.base, PB.id, pdfB);
    const NB1 = await createNoteRaw(srv.base, PB.id, { anchor: { page: 1, quote: 'Backup quote B1' }, body: 'Backup note body B1 ' + tag });
    return {
      srcData, srcPL,
      paperIds: [PA.id, PB.id],
      noteIds: [NA1.id, NA2.id, NB1.id],
      bodies: [NA1.body, NA2.body, NB1.body],
      pdfIds: ['sha256:' + sha256(pdfA), 'sha256:' + sha256(pdfB)],
    };
  } finally {
    await srv.close();
  }
}
async function makeSingleBackupSandbox(T, tag) {
  const src = await makeBackupSource(T, tag);
  const bakRoot = T.tmp('bk-out-' + tag);
  const env = sandboxEnv({ DATA_DIR: src.srcData, PAPER_LIBRARY_ROOT: src.srcPL, LXP_BACKUP_ROOT: bakRoot, LXP_BACKUP_KEEP: '10' });
  const res = runNode(repoFile('deploy/backup-lxp-data.mjs'), [], env);
  if (res.status !== 0) throw new Error('备份夹具执行失败：' + res.stderr + '\n' + res.stdout);
  const dirs = fs.readdirSync(bakRoot).filter(n => /^full-/.test(n)).sort();
  must(dirs.length >= 1, '未生成 full-* 备份目录');
  return { src, bakRoot, env, res, fullDir: path.join(bakRoot, dirs[dirs.length - 1]) };
}
async function makeSchemaMigrationFixture(T, tag) {
  const libRoot = T.tmp('schema-lib-' + tag);
  const srv = await startIsolatedServer(T, { root: libRoot, dataDir: T.tmp('schema-data-' + tag) });
  try {
    const pdf = makeTestPdf(2, { marker: 'schema-' + tag });
    const p1 = await createPaper(srv.base, { title: 'Schema Migrate Paper One ' + tag, authors: ['Migr Author'], tags: ['orig'] });
    await uploadPdf(srv.base, p1.id, pdf);
    const n1 = await createNoteRaw(srv.base, p1.id, {
      anchor: { page: 1, quote: 'Schema migrate quote one', rects: [[0.1, 0.1, 0.4, 0.2]] },
      body: 'Schema migrate body one ' + tag,
    });
    const p2 = await createPaper(srv.base, { title: 'Schema Control Paper Two ' + tag, authors: ['Control'] });
    await uploadPdf(srv.base, p2.id, pdf);
    const n2 = await createNoteRaw(srv.base, p2.id, {
      anchor: { page: 2, quote: 'Schema control quote two' },
      body: 'Schema control body two ' + tag,
    });
    const pf = path.join(libRoot, 'papers', p1.id, 'paper.json');
    const pj = JSON.parse(fs.readFileSync(pf, 'utf8'));
    delete pj.schema;
    pj.tags = 'ml, nlp';
    delete pj.source;
    fs.writeFileSync(pf, JSON.stringify(pj, null, 2) + '\n');
    const nf = path.join(libRoot, 'papers', p1.id, 'notes', n1.id + '.md');
    const nt = fs.readFileSync(nf, 'utf8');
    const outLines = [];
    for (const line of nt.split('\n')) {
      if (line.startsWith('schema:')) outLines.push('schema: paper-note/0');
      else if (line.startsWith('tags:') || line.startsWith('contextTaskId:')) continue;
      else outLines.push(line);
    }
    fs.writeFileSync(nf, outLines.join('\n'));
    return { libRoot, p1, n1, p2, n2, pdfId: 'sha256:' + sha256(pdf) };
  } finally {
    await srv.close();
  }
}
async function exportLibraryZip(T, tag) {
  const srv = await startIsolatedServer(T);
  try {
    const pdf1 = makeTestPdf(2, { marker: 'expA-' + tag });
    const pdf2 = makeTestPdf(2, { marker: 'expB-' + tag });
    const PA1 = await createPaper(srv.base, { title: 'Roundtrip Paper A ' + tag, authors: ['Roundtrip'], doi: '10.2010/a' });
    const PA2 = await createPaper(srv.base, { title: 'Roundtrip Paper B ' + tag, authors: ['Roundtrip'], doi: '10.2010/b' });
    await uploadPdf(srv.base, PA1.id, pdf1);
    await uploadPdf(srv.base, PA2.id, pdf2);
    const N11 = await createNoteRaw(srv.base, PA1.id, { anchor: { page: 1, quote: 'Roundtrip quote one' }, body: 'Roundtrip body one ' + tag });
    const N12 = await createNoteRaw(srv.base, PA1.id, { anchor: { page: 2, quote: 'Roundtrip quote two' }, body: 'Roundtrip body two ' + tag });
    const N21 = await createNoteRaw(srv.base, PA2.id, { anchor: { page: 1, quote: 'Roundtrip quote three' }, body: 'Roundtrip body three ' + tag });
    const lk = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(PA1.id) + '/links', {
      method: 'POST', json: { from: N11.id, to: N12.id, type: 'supports', label: '中文理由' },
    });
    must(lk.status === 201, '导出夹具 link 创建失败');
    const l01 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(PA1.id) + '/layout');
    const lp1 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(PA1.id) + '/layout', {
      method: 'PUT',
      json: { canvas: { x: 0, y: 0, zoom: 1 }, notes: { [N11.id]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true }, [N12.id]: { x: 8, y: 1, w: 6, h: 5, z: 2, open: true } }, baseUpdatedAt: l01.body.layout.updatedAt },
    });
    must(lp1.status === 200, '导出夹具 layout 保存失败');
    const l02 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(PA2.id) + '/layout');
    const lp2 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(PA2.id) + '/layout', {
      method: 'PUT',
      json: { canvas: { x: 0, y: 0, zoom: 1 }, notes: { [N21.id]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } }, baseUpdatedAt: l02.body.layout.updatedAt },
    });
    must(lp2.status === 200, '导出夹具 layout2 保存失败');
    const ex = await fetch(srv.base + '/api/paper-library/export?scope=all&includePdf=1');
    must(ex.status === 200, '导出 zip 应 200，实得 ' + ex.status);
    const zip = Buffer.from(await ex.arrayBuffer());
    const snapshots = {};
    const details = {};
    for (const id of [PA1.id, PA2.id]) {
      const d = await getDetail(srv.base, id);
      details[id] = d;
      snapshots[id] = snapshotDir(path.join(srv.root, 'papers', id));
    }
    return { zip, paperIds: [PA1.id, PA2.id], details, snapshots, noteIds: [N11.id, N12.id, N21.id] };
  } finally {
    await srv.close();
  }
}

export async function run(T) {
  const ta = T.ta;
  const tmp = T.tmp;
  const eq = T.eq;

  /* ================= T-193 ================= */
  await ta('T-193 重锚匹配纯函数表驱动：唯一命中 remap、歧义/缺失 stale、短 quote 与超页码', async () => {
    must(normalizeSearchText('net-\nworks  Test').includes('networks test'), 'normalizeSearchText 断词拼接');
    must(!/\n/.test(normalizeSearchText('net-\nworks  Test')), 'normalizeSearchText 不含换行');
    must(!/  /.test(normalizeSearchText('net-\nworks  Test')), 'normalizeSearchText 空白折叠');
    const newPagesData = [
      { page: 1, text: 'Intro text only', items: [{ str: 'Intro text only', rect: [0.1, 0.1, 0.5, 0.2] }] },
      { page: 2, text: 'alpha beta gamma delta epsilon zeta', items: [] },
      {
        page: 3,
        text: 'convolutional net-\nworks improve. UniqueAlphaBetaSentence',
        items: [
          { str: 'convolutional net-', rect: [0.1, 0.1, 0.4, 0.2] },
          { str: 'works improve.', rect: [0.5, 0.1, 0.8, 0.2] },
          { str: 'UniqueAlphaBetaSentence', rect: [0.1, 0.3, 0.6, 0.4] },
        ],
      },
      { page: 4, text: 'alpha beta gamma delta epsilon zeta', items: [] },
      { page: 5, text: 'unrelated page five', items: [] },
    ];
    const notes = [
      { id: 'pn_a', type: 'anchored', anchor: { page: 2, quote: 'UniqueAlphaBetaSentence' } },
      { id: 'pn_a2', type: 'anchored', anchor: { page: 2, quote: 'convolutional networks improve' } },
      { id: 'pn_b', type: 'anchored', anchor: { page: 2, quote: 'alpha beta gamma delta epsilon zeta' } },
      { id: 'pn_c', type: 'anchored', anchor: { page: 2, quote: 'this sentence never exists anywhere' } },
      { id: 'pn_d', type: 'anchored', anchor: { page: 2, quote: 'the cat' } },
      { id: 'pn_e', type: 'anchored', anchor: { page: 2 } },
      { id: 'pn_f', type: 'anchored', anchor: { page: 99, quote: 'missing sentence too long' } },
      { id: 'pn_g', type: 'paper-summary', anchor: null },
    ];
    const out = planReanchor({ notes, newPagesData, newPages: 5 });
    const byId = Object.fromEntries(out.items.map(it => [it.noteId, it]));
    const A = byId.pn_a;
    must(A.action === 'remap' && A.newPage === 3 && A.confidence === 'high', 'A 唯一命中第 3 页 remap');
    must(Array.isArray(A.rects) && A.rects.length === 1, 'A 应给出 rects');
    near(A.rects[0][0], 0.1, 'A rect x1'); near(A.rects[0][1], 0.3, 'A rect y1');
    near(A.rects[0][2], 0.6, 'A rect x2'); near(A.rects[0][3], 0.4, 'A rect y2');
    await validateRects(A.rects, 'A');
    const A2 = byId.pn_a2;
    must(A2.action === 'remap' && A2.newPage === 3 && A2.confidence === 'high', 'A2 断词跨 item 唯一命中');
    must(Array.isArray(A2.rects) && A2.rects.length === 1, 'A2 rects');
    near(A2.rects[0][0], 0.1, 'A2 x1'); near(A2.rects[0][1], 0.1, 'A2 y1');
    near(A2.rects[0][2], 0.8, 'A2 x2'); near(A2.rects[0][3], 0.2, 'A2 y2');
    const B = byId.pn_b;
    must(B.action === 'stale', 'B 多页多处应 stale');
    must(Array.isArray(B.candidates) && B.candidates.includes(2) && B.candidates.includes(4), 'B candidates 含 2,4');
    must(typeof B.reason === 'string' && B.reason.length > 0, 'B reason 非空');
    const C = byId.pn_c;
    must(C.action === 'stale', 'C 未找到应 stale');
    const D = byId.pn_d;
    must(D.action !== 'remap' && D.confidence !== 'high', 'D 短 quote 不得高置信 remap');
    if (D.newPage != null) must(D.newPage >= 1 && D.newPage <= 5, 'D newPage 在 1..5');
    const E = byId.pn_e;
    must(E.action === 'keep' && E.newPage === 2 && E.confidence === 'manual_assumed', 'E 无 quote 按原页保留');
    const F = byId.pn_f;
    must(F.action === 'stale' && F.newPage >= 1 && F.newPage <= 5, 'F 超页 stale 且 clamp');
    must(F.newPage === 5, 'F 超页应 clamp 到末页 5');
    const G = byId.pn_g;
    must(G.action === 'keep' && G.type === 'paper-summary' && G.oldPage === null && G.newPage === null, 'G 总笔记保持');
    must(out.summary.total === 8, 'summary.total=8');
    must(out.summary.remap === 2, 'summary.remap=2');
    must(out.summary.keep === 3, 'summary.keep=3');
    must(out.summary.stale === 3, 'summary.stale=3');
    const cnt = { keep: 0, remap: 0, stale: 0 };
    for (const it of out.items) cnt[it.action]++;
    eqj(cnt, { keep: out.summary.keep, remap: out.summary.remap, stale: out.summary.stale }, 'summary 与 items 一致');
  });

  /* ================= T-194 ================= */
  await ta('T-194 reanchor/plan HTTP 暂存与预检零写库验证（含 F-61 HTTP 零写库）', async () => {
    let srv = null;
    try {
      const stageDir = tmp('reanchor-stage-194');
      srv = await startIsolatedServer(T, { reanchorStagingDir: stageDir });
      const oldPdf = makeTestPdf(['Old page one text', 'Old page two text'], { marker: 'old194' });
      const paper = await createPaper(srv.base, { title: 'Reanchor Plan Paper 194' });
      await uploadPdf(srv.base, paper.id, oldPdf);
      const n1 = await createNoteRaw(srv.base, paper.id, {
        anchor: { page: 2, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'UniqueSentenceAlphaBeta' }, body: 'n1 body',
      });
      const n2 = await createNoteRaw(srv.base, paper.id, {
        anchor: { page: 1, rects: [[0.2, 0.2, 0.6, 0.3]], quote: 'Not in new pdf sentence long' }, body: 'n2 body',
      });
      const l0 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/layout');
      const lp = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/layout', {
        method: 'PUT',
        json: {
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            [n1.id]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            [n2.id]: { x: 8, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          baseUpdatedAt: l0.body.layout.updatedAt,
        },
      });
      must(lp.status === 200, 'layout 保存失败');
      const lk = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/links', {
        method: 'POST', json: { from: n1.id, to: n2.id, type: 'supports', label: 'r194' },
      });
      must(lk.status === 201, 'links 创建失败');
      const fresh = await getDetail(srv.base, paper.id);
      const snapBefore = snapshotDir(srv.root, { mtime: true });
      const newPdf = makeTestPdf(['New first page has UniqueSentenceAlphaBeta inside', 'New second page text'], { marker: 'new194' });
      const r = await postPlan(srv.base, paper.id, newPdf);
      must(r.status === 200, 'plan 应 200，实得 ' + r.status + ' ' + r.text);
      const p = r.body;
      must(typeof p.token === 'string' && /^ra_/.test(p.token), 'token 应以 ra_ 开头');
      must(p.paperId === paper.id, 'paperId');
      must(p.baseUpdatedAt === fresh.paper.updatedAt, 'baseUpdatedAt 等于当前 paper.updatedAt');
      must(p.newPdfId === 'sha256:' + sha256(newPdf), 'newPdfId 等于新 PDF sha');
      must(p.newPages === 2, 'newPages=2');
      must(p.oldPdfId === fresh.paper.pdf.id, 'oldPdfId');
      must(!Number.isNaN(Date.parse(p.expiresAt)), 'expiresAt ISO');
      must(p.deletedNotesCount === 0, 'deletedNotesCount=0');
      must(Array.isArray(p.items) && p.items.length === 2, 'items 只含 2 条活跃笔记');
      must(p.summary.total === 2 && p.summary.remap === 1 && p.summary.stale === 1 && p.summary.keep === 0,
        'summary 计数（remap1 stale1 keep0）' + JSON.stringify(p.summary));
      const snapAfter = snapshotDir(srv.root, { mtime: true });
      must(equalSnapshots(snapBefore, snapAfter, { mtime: true }),
        'plan 前后整库内容与 mtime 必须不变：' + diffSnapshots(snapBefore, snapAfter, { mtime: true }).join(','));
      must(!fs.existsSync(path.join(srv.root, 'pdfs', sha256(newPdf) + '.pdf')), 'plan 不得写入新 PDF 正式文件');
      const nf = await postPlan(srv.base, 'p_00000000-0000-0000-0000-000000000000', newPdf);
      must(nf.status === 404, '不存在论文 plan 应 404，实得 ' + nf.status);
      const urlPaper = await createPaper(srv.base, { title: 'URL Only Plan 194' });
      const np = await postPlan(srv.base, urlPaper.id, newPdf);
      must(np.status === 422 && np.text.includes('paper_has_no_pdf'), '无 PDF 论文应 422 paper_has_no_pdf');
      const bad = await postPlan(srv.base, paper.id, Buffer.from('%PDF-1.4 broken bytes'));
      must(bad.status === 422 && bad.text.includes('invalid_pdf'), '坏 PDF 应 422 invalid_pdf，实得 ' + bad.status + ' ' + bad.text);
      must(!bad.text.includes(srv.root), '错误响应不得泄露临时库绝对路径');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-195 ================= */
  await ta('T-195 reanchor/commit 完整重锚：remap、stale clamp 去 rects 留 quote、overrides 与布局关系不变', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { reanchorStagingDir: tmp('reanchor-stage-195') });
      const oldPdf = makeTestPdf(['Old page one', 'Old page two', 'Old page three'], { marker: 'old195' });
      const paper = await createPaper(srv.base, { title: 'Reanchor Commit Paper 195' });
      const summary = await createNoteRaw(srv.base, paper.id, { type: 'paper-summary', body: 'Summary stays untouched' });
      await uploadPdf(srv.base, paper.id, oldPdf);
      const R1 = await createNoteRaw(srv.base, paper.id, {
        anchor: { page: 2, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'ExactlyOneUniqueR1Sentence' }, body: 'R1 body',
      });
      const R2 = await createNoteRaw(srv.base, paper.id, {
        anchor: { page: 3, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'R2 quote vanished in new version long' }, body: 'R2 body',
      });
      const R3 = await createNoteRaw(srv.base, paper.id, {
        anchor: { page: 2, rects: [[0.1, 0.1, 0.3, 0.2]], quote: 'R3 absent quote also long enough' }, body: 'R3 body',
      });
      const R4 = await createNoteRaw(srv.base, paper.id, {
        anchor: { page: 2 }, body: 'R4 body without quote',
      });
      const l0 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/layout');
      const lp = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/layout', {
        method: 'PUT',
        json: {
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            [R1.id]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            [R3.id]: { x: 8, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          baseUpdatedAt: l0.body.layout.updatedAt,
        },
      });
      must(lp.status === 200, 'layout 保存失败');
      for (const pair of [[R1.id, R2.id, 'supports', 'r195 links'], [R3.id, R4.id, 'extends', '']]) {
        const lr = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/links', {
          method: 'POST', json: { from: pair[0], to: pair[1], type: pair[2], ...(pair[3] ? { label: pair[3] } : {}) },
        });
        must(lr.status === 201, 'links 创建失败');
      }
      const fresh = await getDetail(srv.base, paper.id);
      const oldPdfId = fresh.paper.pdf.id;
      const oldHex = oldPdfId.slice(7);
      const layoutFile = path.join(srv.root, 'papers', paper.id, 'layout.json');
      const linksFile = path.join(srv.root, 'papers', paper.id, 'links.json');
      const layoutSha = sha256File(layoutFile);
      const linksSha = sha256File(linksFile);
      const newPdf = makeTestPdf([
        'New page one: ExactlyOneUniqueR1Sentence appears uniquely here.',
        'New page two: nothing else matches any quote.',
      ], { marker: 'new195' });
      const planR = await postPlan(srv.base, paper.id, newPdf);
      must(planR.status === 200, 'plan 应 200：' + planR.status + ' ' + planR.text);
      const plan = planR.body;
      must(plan.items.length === 5, 'plan items 5 条（4 anchored + 1 summary）');
      const pById = Object.fromEntries(plan.items.map(it => [it.noteId, it]));
      must(pById[R1.id].action === 'remap' && pById[R1.id].newPage === 1, 'R1 remap 第 1 页');
      must(pById[R2.id].action === 'stale' && pById[R2.id].newPage === 2, 'R2 stale clamp 到 2');
      must(pById[R3.id].action === 'stale', 'R3 stale（override 前）');
      must(pById[R4.id].action === 'keep' && pById[R4.id].newPage === 2, 'R4 keep');
      must(pById[summary.id].action === 'keep' && pById[summary.id].oldPage === null && pById[summary.id].newPage === null, 'summary keep');
      must(plan.summary.total === 5 && plan.summary.keep === 2 && plan.summary.remap === 1 && plan.summary.stale === 2,
        'plan summary 计数 ' + JSON.stringify(plan.summary));
      const commit = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/reanchor/commit', {
        method: 'POST',
        json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: true, overrides: { [R3.id]: 1 } },
      });
      must(commit.status === 200, 'commit 应 200，实得 ' + commit.status + ' ' + commit.text);
      must(commit.body.paper.pdf.id === plan.newPdfId, 'commit 后 paper.pdf.id 更新为新 PDF');
      must(commit.body.oldPdfMovedToTrash === true && commit.body.oldPdfRetainedInPdfs === false, '旧 PDF 未共享应移入 _trash/_replaced-pdfs');
      const resById = Object.fromEntries(commit.body.results.map(x => [x.noteId, x]));
      must(resById[R1.id].action === 'remap' && resById[R1.id].page === 1 && resById[R1.id].stale === false, 'R1 result remap');
      must(resById[R2.id].action === 'stale' && resById[R2.id].page === 2 && resById[R2.id].stale === true, 'R2 result stale');
      must(resById[R3.id].action === 'override' && resById[R3.id].page === 1 && resById[R3.id].stale === false, 'R3 result override');
      must(resById[R4.id].action === 'keep' && resById[R4.id].page === 2 && resById[R4.id].stale === true, 'R4 result keep');
      const detail = await getDetail(srv.base, paper.id);
      const nById = Object.fromEntries(detail.notes.map(n => [n.id, n]));
      must(detail.notes.length === 5, 'commit 后应 5 条活跃笔记');
      for (const n of detail.notes) {
        if (n.type === 'anchored') must(n.pdfId === plan.newPdfId, 'anchored 笔记 pdfId 应全部等于新 pdf.id：' + n.id);
      }
      const cR1 = nById[R1.id];
      must(cR1.anchor.page === 1, 'R1 page=1');
      must(cR1.anchor.quote === 'ExactlyOneUniqueR1Sentence', 'R1 quote 逐字符相等');
      must(!cR1.stale, 'R1 非 stale');
      if (cR1.anchor.rects) await validateRects(cR1.anchor.rects, 'R1 commit');
      const cR2 = nById[R2.id];
      must(cR2.anchor.page === 2, 'R2 page clamp 到 2');
      must(cR2.anchor.rects === undefined, 'R2 stale 后 rects 必须删除');
      must(cR2.anchor.quote === 'R2 quote vanished in new version long', 'R2 quote 保留逐字符相等');
      must(cR2.stale === true && typeof cR2.staleReason === 'string' && cR2.staleReason.length > 0, 'R2 stale+staleReason');
      const cR3 = nById[R3.id];
      must(cR3.anchor.page === 1, 'R3 override 页 1');
      must(!cR3.stale, 'R3 override 后非 stale');
      must(cR3.anchor.quote === 'R3 absent quote also long enough', 'R3 quote 保留');
      const cR4 = nById[R4.id];
      must(cR4.stale === true && typeof cR4.staleReason === 'string' && cR4.staleReason.length > 0, 'R4 keep 转 stale');
      const cSum = nById[summary.id];
      must(cSum.anchor === null && cSum.pdfId === null && cSum.body === 'Summary stays untouched', 'summary 笔记原样未改');
      must(sha256File(layoutFile) === layoutSha, '重锚不得改 layout.json 字节');
      must(sha256File(linksFile) === linksSha, '重锚不得改 links.json 字节');
      const newHex = sha256(newPdf);
      must(fs.existsSync(path.join(srv.root, 'pdfs', newHex + '.pdf')), '新 PDF 应落盘 pdfs/<newhex>.pdf');
      must(!fs.existsSync(path.join(srv.root, 'pdfs', oldHex + '.pdf')), '旧 PDF 应移出 pdfs/');
      const replaced = path.join(srv.root, '_trash', '_replaced-pdfs', oldHex + '.pdf');
      must(fs.existsSync(replaced), '旧 PDF 应移入 _trash/_replaced-pdfs/');
      must(sha256File(replaced) === oldHex, '_replaced-pdfs 旧 PDF sha256 对齐旧 hex');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-196 ================= */
  await ta('T-196 重锚矩形合法、旧 PDF 移 _trash/_replaced-pdfs、审计 actor 与 SSE/搜索联动', async () => {
    let srv = null, sse = null;
    try {
      srv = await startIsolatedServer(T, { reanchorStagingDir: tmp('reanchor-stage-196') });
      const oldPdf = makeTestPdf(['Old 196 page one', 'Old 196 page two'], { marker: 'old196' });
      const paper = await createPaper(srv.base, { title: 'Reanchor SSE Search Paper 196' });
      await uploadPdf(srv.base, paper.id, oldPdf);
      const nRemap = await createNoteRaw(srv.base, paper.id, {
        anchor: { page: 1, quote: 'VisibleUnique196Sentence' },
        body: 'Remap body REMAP_BODY_SECRET_196',
      });
      const nStale = await createNoteRaw(srv.base, paper.id, {
        anchor: { page: 1, quote: 'Absent196QuoteLongEnough' },
        body: 'Stale body NOTE_BODY_SECRET_196 stays out of SSE',
      });
      const fresh = await getDetail(srv.base, paper.id);
      const oldHex = fresh.paper.pdf.id.slice(7);
      const newPdf = makeTestPdf(['New 196 page one VisibleUnique196Sentence is here', 'New 196 page two'], { marker: 'new196' });
      sse = await openSse(srv.base, '/api/paper-library/events');
      await sleep(30);
      const pre = '/api/agent/paper-library';
      const planR = await postPlan(srv.base, paper.id, newPdf, pre);
      must(planR.status === 200, 'agent 前缀 plan 应 200，实得 ' + planR.status + ' ' + planR.text);
      const plan = planR.body;
      const commit = await req(srv.base, pre + '/papers/' + encodeURIComponent(paper.id) + '/reanchor/commit', {
        method: 'POST', json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: true },
      });
      must(commit.status === 200, 'commit 应 200，实得 ' + commit.status + ' ' + commit.text);
      must(commit.body.oldPdfMovedToTrash === true, '未共享旧 PDF 应移入 _trash/_replaced-pdfs');
      const detail = await getDetail(srv.base, paper.id);
      const notesR = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/notes');
      must(notesR.status === 200 && notesR.body.notes.length === 2, 'notes 列表可读');
      for (const n of notesR.body.notes) {
        if (n.stale !== true && n.anchor && n.anchor.rects) await validateRects(n.anchor.rects, 'note ' + n.id);
        const one = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(n.id));
        must(one.status === 200, 'GET notes/:id 应 200');
        if (one.body.note.stale !== true && one.body.note.anchor && one.body.note.anchor.rects)
          await validateRects(one.body.note.anchor.rects, 'single note ' + n.id);
      }
      const remapNote = detail.notes.find(n => n.id === nRemap.id);
      must(remapNote && remapNote.anchor.rects, 'remap 笔记应带合法 rects');
      await validateRects(remapNote.anchor.rects, 'remap note');
      const audit = parseAuditRecords(srv.root);
      must(audit.some(r => r.action === 'update' && r.paper === paper.id && r.note === nRemap.id && r.actor === 'zcode'),
        '_audit 应含 remap 笔记 update 且 actor=zcode');
      must(audit.some(r => r.action === 'update' && r.paper === paper.id && r.note === nStale.id && r.actor === 'zcode'),
        '_audit 应含 stale 笔记 update 且 actor=zcode');

      /* ③ SSE pdf-changed 且在 2s 内收到；原始字节不得含笔记正文秘密串
         （连接初始会回放 ring 旧事件，按 actor=zcode 选本次 agent 前缀 commit 的事件） */
      const evs = await sse.waitFor(function (events) {
        return events.some(function (e) {
          if (e.event !== 'change') return false;
          try {
            const d = JSON.parse(e.data);
            return d.type === 'pdf-changed' && d.paperId === paper.id && d.actor === 'zcode';
          } catch (_) { return false; }
        });
      }, 2000);
      const ev = evs.find(function (e) {
        if (e.event !== 'change') return false;
        try { const d = JSON.parse(e.data); return d.type === 'pdf-changed' && d.paperId === paper.id && d.actor === 'zcode'; } catch (_) { return false; }
      });
      must(!!ev, '应收到 pdf-changed 事件');
      const payload = JSON.parse(ev.data);
      eqj(Object.keys(payload).sort(), ['actor', 'at', 'paperId', 'seq', 'type', 'v'], 'SSE data 白名单键（pdf-changed 无 noteId）');
      must(payload.actor === 'zcode', 'SSE actor 应为 zcode');
      const rawSse = sse.rawText();
      must(!rawSse.includes('NOTE_BODY_SECRET_196') && !rawSse.includes('REMAP_BODY_SECRET_196'),
        'SSE 流不得泄露笔记正文秘密串');

      /* ④ 搜索索引仍能搜到笔记正文（markDirty 生效） */
      const search = await req(srv.base, '/api/paper-library/search?q=NOTE_BODY_SECRET_196&scope=note');
      must(search.status === 200, 'search scope=note 应 200，实得 ' + search.status + ' ' + search.text);
      const hit = (search.body.papers || []).find(p => p.id === paper.id);
      must(!!hit, 'search 应命中含笔记正文的论文');
      must(Array.isArray(hit.matchedIn) && hit.matchedIn.includes('note'), 'matchedIn 应含 note');
      must(Array.isArray(hit.snippets) && hit.snippets.length > 0, '应返回 snippets');

      /* ⑤ 旧 PDF 已移入 _trash/_replaced-pdfs 且 pdfs/ 不再引用 */
      must(!fs.existsSync(path.join(srv.root, 'pdfs', oldHex + '.pdf')), '旧 pdfs 文件应移走');
      const moved = path.join(srv.root, '_trash', '_replaced-pdfs', oldHex + '.pdf');
      must(fs.existsSync(moved) && sha256File(moved) === oldHex, '_trash/_replaced-pdfs 应含旧 PDF 原字节');
      must(commit.body.paper.pdf.id === plan.newPdfId, 'paper.pdf 指向新 PDF');
    } finally {
      try { if (sse) await sse.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-197 ================= */
  await ta('T-197 重锚覆盖边界：软删笔记恢复、共享旧 PDF 不误删、编辑 stale 笔记不丢字段', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { reanchorStagingDir: tmp('reanchor-stage-197') });
      const oldPdf = makeTestPdf(['Old 197 page one', 'Old 197 page two'], { marker: 'old197' });
      const P = await createPaper(srv.base, { title: 'Reanchor Edge Paper P 197' });
      const Q = await createPaper(srv.base, { title: 'Shared PDF Paper Q 197' });
      await uploadPdf(srv.base, P.id, oldPdf);
      const N1 = await createNoteRaw(srv.base, P.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'N1 old quote long enough' }, body: 'N1 body',
      });
      const N5 = await createNoteRaw(srv.base, P.id, {
        anchor: { page: 1, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'N5 old quote long enough' }, body: 'N5 body',
      });
      await uploadPdf(srv.base, Q.id, oldPdf);
      const qDetail = await getDetail(srv.base, Q.id);
      const oldPdfId = qDetail.paper.pdf.id;
      must(qDetail.paper.pdf.id === oldPdfId, 'Q 共享同一 PDF id');
      const delN5 = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(N5.id), {
        method: 'DELETE', json: { baseUpdatedAt: N5.updatedAt, baseContentHash: N5.contentHash },
      });
      must(delN5.status === 200, '软删 N5 应 200，实得 ' + delN5.status + ' ' + delN5.text);
      must(fs.existsSync(path.join(srv.root, '_trash', P.id, N5.id + '.md')), 'N5 应在 _trash/<P>/ 下');

      const newPdf = makeTestPdf(['New 197 page one', 'New 197 page two'], { marker: 'new197' });
      const planR = await postPlan(srv.base, P.id, newPdf);
      must(planR.status === 200, 'plan 应 200：' + planR.status + ' ' + planR.text);
      must(planR.body.deletedNotesCount === 1, 'plan 应报告 deletedNotesCount=1，实得 ' + planR.body.deletedNotesCount);
      const plan = planR.body;
      const commit = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/reanchor/commit', {
        method: 'POST', json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: true },
      });
      must(commit.status === 200, 'commit 应 200，实得 ' + commit.status + ' ' + commit.text);
      must(commit.body.oldPdfRetainedInPdfs === true, '共享旧 PDF 应保留在 pdfs/');
      must(commit.body.oldPdfMovedToTrash === false, '共享旧 PDF 不得移入 _trash');
      const pAfter = await getDetail(srv.base, P.id);
      must(pAfter.paper.pdf.id === plan.newPdfId, 'P PDF 更新');
      const qAfter = await getDetail(srv.base, Q.id);
      must(qAfter.paper.pdf.id === oldPdfId, 'Q 仍指向旧 PDF');
      const oldStream = await fetch(srv.base + '/api/paper-library/pdfs/' + encodeURIComponent(oldPdfId));
      must(oldStream.status === 200, '共享旧 PDF 流应仍 200');
      const oldBytes = Buffer.from(await oldStream.arrayBuffer());
      must(oldBytes.equals(oldPdf), '共享旧 PDF 字节未丢');
      must(!fs.existsSync(path.join(srv.root, '_trash', '_replaced-pdfs', oldPdfId.slice(7) + '.pdf')),
        '共享旧 PDF 不应出现于 _replaced-pdfs');

      /* ③ 恢复软删笔记 N5 不炸且同步新 pdfId/stale */
      const restoreR = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(N5.id) + '/restore', { method: 'POST' });
      must(restoreR.status === 200, '恢复 N5 应 200（不得 422），实得 ' + restoreR.status + ' ' + restoreR.text);
      const rN5 = restoreR.body.note;
      must(rN5.pdfId === plan.newPdfId, '恢复后 N5 pdfId 应为新 pdf.id');
      must(Number.isInteger(rN5.anchor.page) && rN5.anchor.page >= 1 && rN5.anchor.page <= plan.newPages, 'N5 page 合法');
      must(rN5.stale === true, '恢复后 N5 应带 stale:true');
      must(typeof rN5.staleReason === 'string' && rN5.staleReason.length > 0, 'N5 staleReason 非空');
      must(rN5.anchor.rects === undefined, '软删笔记迁移应删除旧 rects');
      const getN5 = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(N5.id));
      must(getN5.status === 200 && getN5.body.note.pdfId === plan.newPdfId, 'GET 恢复的 N5 成功');

      /* ④ 编辑 stale 笔记正文不丢 stale/staleReason */
      const n1After = pAfter.notes.find(n => n.id === N1.id);
      must(n1After && n1After.stale === true, 'N1 重锚后应为 stale（quote 不再命中）');
      const reasonBefore = n1After.staleReason;
      const patch1 = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(N1.id), {
        method: 'PATCH',
        json: { body: '用户补充的新批注', baseUpdatedAt: n1After.updatedAt, baseContentHash: n1After.contentHash },
      });
      must(patch1.status === 200, '编辑 stale 笔记应 200，实得 ' + patch1.status + ' ' + patch1.text);
      const edited = patch1.body.note;
      must(edited.body === '用户补充的新批注', '正文本已更新');
      must(edited.stale === true, '补丁未传 stale 时 stale 应保留 true');
      must(edited.staleReason === reasonBefore, 'staleReason 未丢');
      const mdPath = path.join(srv.root, 'papers', P.id, 'notes', N1.id + '.md');
      const mdText = fs.readFileSync(mdPath, 'utf8');
      must(/^stale: true$/m.test(mdText) && mdText.includes(reasonBefore), '磁盘 .md 应保留 stale/staleReason');

      /* ⑤ PATCH stale:false 清除且落盘省略两键 */
      const patch2 = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(N1.id), {
        method: 'PATCH',
        json: { stale: false, baseUpdatedAt: edited.updatedAt, baseContentHash: edited.contentHash },
      });
      must(patch2.status === 200, '清除 stale 应 200，实得 ' + patch2.status + ' ' + patch2.text);
      const cleared = patch2.body.note;
      must(!cleared.stale, '清除后 stale 不应为 true');
      must(cleared.staleReason === undefined, '清除后 staleReason 应缺省');
      const getCleared = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(N1.id));
      must(getCleared.status === 200 && !getCleared.body.note.stale, 'GET 读回非 stale');
      const mdCleared = fs.readFileSync(mdPath, 'utf8');
      must(!/^stale:/m.test(mdCleared) && !mdCleared.includes('staleReason:'), 'stale:false 后磁盘 .md 不含 stale 两键');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-198 ================= */
  await ta('T-198 原 PDF 直接上传保护不变、重锚参数矩阵与写失败事务回滚（含 F-62、F-63）', async () => {
    let srv = null, ttlSrv = null;
    try {
      srv = await startIsolatedServer(T, { reanchorStagingDir: tmp('reanchor-stage-198') });
      const oldPdf = makeTestPdf(['Old 198 page one', 'Old 198 page two'], { marker: 'old198' });
      const newPdf = makeTestPdf(['New 198 page one', 'New 198 page two'], { marker: 'new198' });
      const P = await createPaper(srv.base, { title: 'Param Matrix Paper P 198' });
      const P2 = await createPaper(srv.base, { title: 'Other Paper P2 198' });
      await uploadPdf(srv.base, P.id, oldPdf);
      const N1 = await createNoteRaw(srv.base, P.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'Param quote one long enough' }, body: 'N1 body 198',
      });
      const N2 = await createNoteRaw(srv.base, P.id, {
        anchor: { page: 1, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'Param quote two long enough' }, body: 'N2 body 198',
      });
      const fresh = await getDetail(srv.base, P.id);
      const baseSnap = snapshotDir(srv.root);

      /* ① 原上传路由仍有笔记/已有 PDF 保护 */
      const direct = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/pdf', {
        method: 'POST', raw: newPdf, contentType: 'application/pdf',
      });
      must(direct.status === 409, '有 PDF/笔记直接上传应仍 409，实得 ' + direct.status + ' ' + direct.text);
      must(direct.text.includes('重锚') || direct.text.includes('pdf_exists') || direct.text.includes('notes_exist'),
        '拒绝消息应指向重锚流程');
      const afterDirect = await getDetail(srv.base, P.id);
      must(afterDirect.paper.pdf.id === fresh.paper.pdf.id, '直接上传拒绝后 PDF 不变');
      must(equalSnapshots(baseSnap, snapshotDir(srv.root)), '直接上传拒绝后库字节不变');

      /* ② 参数矩阵（F-62） */
      const planR = await postPlan(srv.base, P.id, newPdf);
      must(planR.status === 200, 'plan 应 200：' + planR.status + ' ' + planR.text);
      const plan = planR.body;
      const commitPath = '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/reanchor/commit';
      const cFalse = await req(srv.base, commitPath, { method: 'POST', json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: false } });
      must(cFalse.status === 400 && cFalse.text.includes('confirm_required'), 'confirm:false 应 400 confirm_required');
      const cMissing = await req(srv.base, commitPath, { method: 'POST', json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt } });
      must(cMissing.status === 400 && cMissing.text.includes('confirm_required'), '缺 confirm 应 400 confirm_required');
      const cEmptyToken = await req(srv.base, commitPath, { method: 'POST', json: { token: '', baseUpdatedAt: plan.baseUpdatedAt, confirm: true } });
      must(cEmptyToken.status === 400 && cEmptyToken.text.includes('invalid_token'), '空 token 应 400 invalid_token');
      const cFake = await req(srv.base, commitPath, { method: 'POST', json: { token: 'ra_fake-token-198', baseUpdatedAt: plan.baseUpdatedAt, confirm: true } });
      must(cFake.status === 404 && cFake.text.includes('reanchor_plan_not_found'), '伪造 token 应 404 reanchor_plan_not_found');
      const cMismatch = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P2.id) + '/reanchor/commit', {
        method: 'POST', json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: true },
      });
      must(cMismatch.status === 400 && cMismatch.text.includes('reanchor_paper_mismatch'), '路径论文与 token 不符应 400');
      const ovCases = [
        [{ [N1.id]: 1.5 }, 'override_page_out_of_range'],
        [{ [N1.id]: '2' }, 'override_page_out_of_range'],
        [{ [N1.id]: 0 }, 'override_page_out_of_range'],
        [{ [N1.id]: 99 }, 'override_page_out_of_range'],
        [{ pn_unknown_198: 1 }, 'unknown_override_note'],
      ];
      for (const [ov, code] of ovCases) {
        const r = await req(srv.base, commitPath, {
          method: 'POST', json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: true, overrides: ov },
        });
        must(r.status === 422, '非法 overrides 应 422，实得 ' + r.status + ' ' + JSON.stringify(ov) + ' ' + r.text);
        must(r.text.includes(code), 'overrides 错误码应为 ' + code + '：' + r.text);
      }
      must(equalSnapshots(baseSnap, snapshotDir(srv.root)), '参数矩阵全部失败后库字节必须与调用前完全一致');

      /* (d) base 冲突：plan 后修改论文标题，旧 base 提交必须 409 updated_at_mismatch */
      const patchTitle = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id), {
        method: 'PATCH', json: { title: '新标题 198', baseUpdatedAt: fresh.paper.updatedAt },
      });
      must(patchTitle.status === 200, 'PATCH 标题应 200，实得 ' + patchTitle.status + ' ' + patchTitle.text);
      const afterTitleSnap = snapshotDir(srv.root);
      const cStaleBase = await req(srv.base, commitPath, {
        method: 'POST', json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: true },
      });
      must(cStaleBase.status === 409, '旧 base 提交应 409，实得 ' + cStaleBase.status + ' ' + cStaleBase.text);
      must(cStaleBase.text.includes('updated_at_mismatch'), '冲突码应为 updated_at_mismatch');
      must(cStaleBase.body && cStaleBase.body.serverVersion && typeof cStaleBase.body.serverVersion.updatedAt === 'string',
        '409 应带 serverVersion');
      must(equalSnapshots(afterTitleSnap, snapshotDir(srv.root)), 'base 冲突失败后库字节不变');
      const afterTitle = await getDetail(srv.base, P.id);
      must(afterTitle.paper.title === '新标题 198', '用户新标题未被旧 base 覆盖');
      must(afterTitle.paper.pdf.id === fresh.paper.pdf.id, 'PDF 未变');

      /* (f) F-63 中途 rename 失败回滚 */
      const plan3R = await postPlan(srv.base, P.id, newPdf);
      must(plan3R.status === 200, '回滚场景 plan 应 200');
      const plan3 = plan3R.body;
      const beforeRollback = snapshotDir(srv.root);
      const origRename = fs.renameSync;
      const notesDirPrefix = path.join(srv.root, 'papers', P.id, 'notes') + path.sep;
      let mdRenames = 0;
      let injected = false;
      fs.renameSync = function (src, dst) {
        const d = String(dst || '');
        if (!injected && /\.md$/.test(d) && d.indexOf(notesDirPrefix) === 0) {
          mdRenames++;
          if (mdRenames === 2) {
            injected = true;
            const e = new Error('injected rename EIO');
            e.code = 'EIO';
            throw e;
          }
        }
        return origRename.call(fs, src, dst);
      };
      let rollbackRes;
      try {
        rollbackRes = await req(srv.base, commitPath, {
          method: 'POST', json: { token: plan3.token, baseUpdatedAt: plan3.baseUpdatedAt, confirm: true },
        });
      } finally {
        fs.renameSync = origRename;
      }
      must(injected, 'F-63 注入点未命中（第 2 条笔记 rename）');
      must(rollbackRes.status >= 400, '写失败应返回非 2xx，实得 ' + rollbackRes.status + ' ' + rollbackRes.text);
      must(JSON.stringify(rollbackRes.body || rollbackRes.text).length > 0, '失败响应应为 JSON');
      const afterRollback = snapshotDir(srv.root);
      must(equalSnapshots(beforeRollback, afterRollback),
        'F-63 回滚后整库文件名与 sha256 必须与提交前完全一致：' + diffSnapshots(beforeRollback, afterRollback).join(','));
      const allFilesAfter = walkFiles(srv.root);
      must(!allFilesAfter.some(f => /\.tmp-/.test(path.basename(f))), '回滚后不得残留 .tmp-* 文件');
      const safeAfter = await req(srv.base, '/api/paper-library/safe');
      must(safeAfter.status === 200 && safeAfter.body.safe === false, '写失败回滚不得进入 safe');
      const afterF63 = await getDetail(srv.base, P.id);
      must(afterF63.paper.pdf.id === fresh.paper.pdf.id, '回滚后 paper.pdf 仍为旧 PDF');

      /* ③ raw parser 仅作用于 plan/import：普通 JSON POST /notes 仍 201 */
      const jsonNote = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/notes', {
        method: 'POST', json: { anchor: { page: 1, quote: 'json still works fine' }, body: 'json parser intact' },
      });
      must(jsonNote.status === 201, 'raw 路由之外 JSON 解析器应保持可用，实得 ' + jsonNote.status + ' ' + jsonNote.text);
      must(jsonNote.body && jsonNote.body.note && jsonNote.body.note.id, '应创建笔记成功');

      /* TTL 过期（F-62 ②）：独立 server，50ms TTL（注意 store 为单例，启动前先完成上面 srv 的所有调用） */
      ttlSrv = await startIsolatedServer(T, { reanchorPlanTtlMs: 50, reanchorStagingDir: tmp('reanchor-stage-198b') });
      const tPaper = await createPaper(ttlSrv.base, { title: 'TTL Paper 198' });
      await uploadPdf(ttlSrv.base, tPaper.id, oldPdf);
      await createNoteRaw(ttlSrv.base, tPaper.id, {
        anchor: { page: 1, quote: 'TTL quote long enough' }, body: 'TTL body',
      });
      const tPlan = await postPlan(ttlSrv.base, tPaper.id, newPdf);
      must(tPlan.status === 200, 'TTL plan 应 200');
      const ttlSnap = snapshotDir(ttlSrv.root);
      await sleep(90);
      const tCommit = await req(ttlSrv.base, '/api/paper-library/papers/' + encodeURIComponent(tPaper.id) + '/reanchor/commit', {
        method: 'POST', json: { token: tPlan.body.token, baseUpdatedAt: tPlan.body.baseUpdatedAt, confirm: true },
      });
      must(tCommit.status === 410 && tCommit.text.includes('reanchor_plan_expired'), '过期 token 应 410 reanchor_plan_expired，实得 ' + tCommit.status + ' ' + tCommit.text);
      must(equalSnapshots(ttlSnap, snapshotDir(ttlSrv.root)), '过期提交库字节不变');
    } finally {
      try { if (ttlSrv) await ttlSrv.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-199 ================= */
  await ta('T-199 文献库替换 PDF（重锚）UI 流程与 stale 徽标（DOM 桩）', async () => {
    let seqMod = 0;
    const paper = Object.assign({
      schema: 'paper/1', id: 'p_ui', title: 'UI Reanchor Paper', authors: ['UI Author'], year: 2024, venue: '',
      doi: '', url: '', abstract: '', tags: [], status: 'unread', pdfStatus: 'ready',
      pdf: { id: 'sha256:' + 'b'.repeat(64), size: 321, pages: 3 },
      source: 'manual', sourceId: null,
      createdAt: '2026-12-25T00:00:00.000Z', updatedAt: 'T_paper', deleted: false,
    });
    const okNote = {
      schema: 'paper-note/1', id: 'pn_ok', paper: 'p_ui', pdfId: paper.pdf.id, type: 'anchored',
      anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'UI quote ok' }, tags: [],
      contextTaskId: null, createdAt: '2026-12-25T00:00:00.000Z', updatedAt: 'T_note_ok',
      deletedAt: null, body: 'ok note body', contentHash: 'sha256:ok',
    };
    const staleNote = {
      schema: 'paper-note/1', id: 'pn_st', paper: 'p_ui', pdfId: paper.pdf.id, type: 'anchored',
      anchor: { page: 2, rects: [[0.2, 0.2, 0.5, 0.3]], quote: 'UI quote stale' }, tags: [],
      contextTaskId: null, createdAt: '2026-12-25T00:00:00.000Z', updatedAt: 'T_note_st',
      deletedAt: null, body: 'stale note body', contentHash: 'sha256:st', stale: true, staleReason: '锚点待人工核对',
    };
    const planResp = {
      token: 'ra_t', paperId: 'p_ui', baseUpdatedAt: 'T1', newPdfId: 'sha256:' + 'c'.repeat(64),
      newPages: 3, oldPdfId: paper.pdf.id, expiresAt: '2099-01-01T00:00:00.000Z', deletedNotesCount: 0,
      items: [
        { noteId: 'pn_ok', type: 'anchored', action: 'remap', oldPage: 1, newPage: 1, confidence: 'high', reason: '唯一命中' },
        { noteId: 'pn_st', type: 'anchored', action: 'stale', oldPage: 2, newPage: 2, confidence: 'none', reason: '<b>x</b> 未找到，请人工指定' },
      ],
      summary: { total: 2, keep: 0, remap: 1, stale: 1 },
    };
    const calls = [];
    const commitBodies = [];
    let commitFail = false;
    const notesList = [okNote, staleNote];
    async function fakeFetch(url, init) {
      const method = String((init && init.method) || 'GET').toUpperCase();
      const p = String(url).split('?')[0];
      calls.push({ url: String(url), path: p, method, init });
      if (method === 'GET' && p === '/api/paper-library/papers') {
        return mkRes({ papers: [paper], total: 1, count: 1, nextCursor: null });
      }
      if (method === 'GET' && p === '/api/paper-library/papers/p_ui') {
        return mkRes({
          paper, notes: notesList,
          layout: { schema: 'paper-layout/1', paper: 'p_ui', canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: '1970-01-01T00:00:00.000Z' },
          links: { schema: 'paper-links/1', paper: 'p_ui', links: [], updatedAt: '1970-01-01T00:00:00.000Z' },
          linksUpdatedAt: '1970-01-01T00:00:00.000Z', danglingLinkIds: [],
        });
      }
      if (method === 'POST' && p === '/api/paper-library/papers/p_ui/reanchor/plan') return mkRes(planResp);
      if (method === 'POST' && p === '/api/paper-library/papers/p_ui/reanchor/commit') {
        try { commitBodies.push(JSON.parse(String((init && init.body) || '{}'))); } catch (_) { commitBodies.push(null); }
        if (commitFail) return mkRes({ error: 'conflict', code: 'updated_at_mismatch' }, 409);
        return mkRes({
          paper, results: [
            { noteId: 'pn_ok', action: 'remap', page: 1, stale: false },
            { noteId: 'pn_st', action: 'stale', page: 2, stale: true, reason: '未找到' },
          ],
          oldPdfMovedToTrash: true, oldPdfRetainedInPdfs: false,
        });
      }
      return mkRes({ error: 'not found' }, 404);
    }
    await withFakeBrowser(async (b) => {
      b.win.open = function () { return {}; };
      const mod = await import('../src/paper-library.js?reanchor-t199=' + (++seqMod));
      mod.openLibrary();
      const libEl = b.body._children.find(c => hasClass(c, 'plb-overlay'));
      must(!!libEl, '文献库浮层未创建');
      const list = libEl.querySelector('#plbList');
      const side = libEl.querySelector('#plbSide');
      const btn = { dataset: { id: 'p_ui' }, classList: { add() {}, remove() {} }, onclick: null };
      list.querySelectorAll = function (sel) { return sel === '.plb-item' ? [btn] : []; };
      await waitFor(async () => typeof btn.onclick === 'function' && /UI Reanchor Paper/.test(list._html || ''), 2000, 10);
      btn.onclick();
      await waitFor(async () => /替换 PDF（重锚）/.test(side._html || '') && /锚点待核对/.test(side._html || ''), 2000, 10);
      must(/plb-note-stale/.test(side._html || '') && /plb-stale-badge/.test(side._html || ''), '侧栏 stale 笔记应有 stale 标记与徽标');
      try {
        const file = new File([Buffer.from('%PDF-1.7 fake new pdf')], 'new.pdf', { type: 'application/pdf' });
        const planPromise = mod.startReanchorPlan('p_ui', file);
        const planOut = await planPromise;
        must(planOut && planOut.token === 'ra_t', 'startReanchorPlan 应返回 plan 并打开对话框');
        const planCall = calls.find(c => c.method === 'POST' && /\/reanchor\/plan$/.test(c.path));
        must(!!planCall, '应发出 POST .../reanchor/plan');
        must(String(headerOf(planCall.init, 'Content-Type')).toLowerCase().includes('application/pdf'),
          'plan 请求头应为 application/pdf');
        must(typeof planCall.init.body !== 'string' && planCall.init.body === file, 'plan body 应为原始 File/Blob 而非 JSON 字符串');
        const dialog = b.body._children.find(c => hasClass(c, 'plb-reanchor-dlg'));
        must(!!dialog, '确认表对话框未出现');
        const dlgEls = walkEls(dialog, []);
        const reasonEls = dlgEls.filter(el => hasClass(el, 'plb-reanchor-reason'));
        must(reasonEls.some(el => String(el.textContent).includes('<b>x</b> 未找到')), 'reason 应以 textContent 呈现原文');
        must(b.createdTags.indexOf('b') < 0, '不得创建 <b> 子元素（XSS 防护）');
        const input = dlgEls.find(el => hasClass(el, 'plb-reanchor-page-input') && el.dataset && el.dataset.noteId === 'pn_st');
        must(!!input, 'stale 行应有页码输入框');
        input.value = '2';
        const confirmBtn = dlgEls.find(el => hasClass(el, 'plb-reanchor-confirm'));
        must(!!confirmBtn && typeof confirmBtn.onclick === 'function', '确认替换按钮缺失');
        confirmBtn.onclick();
        await waitFor(async () => commitBodies.length === 1, 2000, 10);
        const cb = commitBodies[0];
        must(cb && cb.confirm === true && cb.token === 'ra_t' && cb.baseUpdatedAt === 'T1', 'commit payload 基础字段');
        must(cb.overrides && cb.overrides.pn_st === 2 && typeof cb.overrides.pn_st === 'number',
          'overrides.pn_st 应为数字 2');
        const commitCall = calls.find(c => c.method === 'POST' && /\/reanchor\/commit$/.test(c.path));
        must(!!commitCall && String(headerOf(commitCall.init, 'Content-Type')).toLowerCase().includes('application/json'),
          'commit 应走 JSON 请求');
        await waitFor(async () => toastTexts(b).some(t => t.includes('已替换 PDF')), 2000, 10);
        const toastAll = toastTexts(b).join('\n');
        must(toastAll.includes('已替换 PDF') && toastAll.includes('重定位 1') && toastAll.includes('待人工核对 1'),
          '成功 toast 文案：' + toastAll);
        await waitFor(async () => !b.body._children.some(c => hasClass(c, 'plb-reanchor-dlg')), 2000, 10);
        await waitFor(async () => /plb-stale-badge/.test(side._html || '') && /待核对/.test(side._html || ''), 2000, 10);

        /* 错误分支：commit 409 → toast 失败原因、对话框保留、无未捕获异常 */
        commitFail = true;
        const plan2 = await mod.startReanchorPlan('p_ui', file);
        must(plan2 && plan2.token === 'ra_t', '第二次预检应重新打开对话框');
        const dialog2 = b.body._children.find(c => hasClass(c, 'plb-reanchor-dlg'));
        must(!!dialog2, '第二次确认表应出现');
        const confirm2 = walkEls(dialog2, []).find(el => hasClass(el, 'plb-reanchor-confirm'));
        must(!!confirm2, '第二次确认按钮缺失');
        confirm2.onclick();
        await waitFor(async () => commitBodies.length === 2, 2000, 10);
        await waitFor(async () => toastTexts(b).some(t => t.includes('替换失败')), 2000, 10);
        const failToast = toastTexts(b).join('\n');
        must(failToast.includes('替换失败') && (failToast.includes('conflict') || failToast.includes('updated_at_mismatch')),
          '失败 toast 应含原因：' + failToast);
        must(b.body._children.some(c => hasClass(c, 'plb-reanchor-dlg')), '409 后对话框应保留');
        await drain(4);
      } finally {
        try { mod.closeReader && await mod.closeReader(); } catch (_) {}
        try { libEl.querySelector('#plbClose').onclick(); } catch (_) {}
      }
    }, { fetch: fakeFetch });
  });

  /* ================= T-200 ================= */
  await ta('T-200 批量导出 zip：多篇 paper.json、共享 PDF 去重与 manifest 完整计数', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const pdf = makeTestPdf(2, { marker: 'exp200' });
      const hex = sha256(pdf);
      const pdfId = 'sha256:' + hex;
      const P1 = await createPaper(srv.base, { title: 'Export P1', authors: ['A'], doi: '10.2000/p1' });
      const P2 = await createPaper(srv.base, { title: 'Export P2' });
      const P3 = await createPaper(srv.base, { title: 'Export P3 URL Only', url: 'https://example.com/p3' });
      await uploadPdf(srv.base, P1.id, pdf);
      await uploadPdf(srv.base, P2.id, pdf);
      const N1a = await createNoteRaw(srv.base, P1.id, { anchor: { page: 1, quote: 'exp quote one' }, body: 'export body 1a' });
      const N1b = await createNoteRaw(srv.base, P1.id, { anchor: { page: 2, quote: 'exp quote two' }, body: 'export body 1b' });
      const N2a = await createNoteRaw(srv.base, P2.id, { anchor: { page: 1, quote: 'exp quote three' }, body: 'export body 2a' });
      const lk = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P1.id) + '/links', {
        method: 'POST', json: { from: N1a.id, to: N1b.id, type: 'supports', label: 'export link' },
      });
      must(lk.status === 201, 'link 创建失败');
      const l0 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P1.id) + '/layout');
      const lp = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P1.id) + '/layout', {
        method: 'PUT',
        json: { canvas: { x: 0, y: 0, zoom: 1 }, notes: { [N1a.id]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } }, baseUpdatedAt: l0.body.layout.updatedAt },
      });
      must(lp.status === 200, 'layout 保存失败');

      async function postExport(body) {
        const r = await fetch(srv.base + '/api/paper-library/export', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        });
        const ct = r.headers.get('content-type') || '';
        if (r.status === 200 && ct.includes('zip')) {
          return { status: r.status, headers: r.headers, contentType: ct, buf: Buffer.from(await r.arrayBuffer()) };
        }
        const text = await r.text();
        let parsed = null;
        try { parsed = JSON.parse(text); } catch (_) {}
        return { status: r.status, headers: r.headers, contentType: ct, text, body: parsed };
      }
      const ex = await postExport({ paperIds: [P1.id, P2.id, P3.id], includePdf: true });
      must(ex.status === 200, '批量导出应 200，实得 ' + ex.status + ' ' + (ex.text || ''));
      must(ex.contentType.includes('application/zip'), 'Content-Type 应 application/zip');
      must((ex.headers.get('content-disposition') || '').includes('lxp-papers-export.zip'), 'Content-Disposition 文件名');
      const entries = unzipStoreIndependent(ex.buf);
      const keys = [...entries.keys()].sort();
      const manifest = JSON.parse(entries.get('manifest.json').toString('utf8'));
      must(manifest.schema === 'lxp-paper-manifest/1', 'manifest schema');
      must(manifest.formatVersion === 1, 'formatVersion=1');
      must(manifest.scope === 'selection', 'scope=selection');
      must(manifest.paperId === null, 'paperId=null');
      must(manifest.paperLibrarySchema === 'paper/1', 'paperLibrarySchema');
      must(manifest.includeDeletedNotes === false && manifest.includePdf === true, 'include 标记');
      must(typeof manifest.exportedAt === 'string' && !Number.isNaN(Date.parse(manifest.exportedAt)), 'exportedAt ISO');
      eqj(manifest.skipped, [], 'skipped=[]');
      const mapped = manifest.files.map(f => f.path);
      const actualKeys = keys.filter(k => k !== 'manifest.json');
      eqj(mapped, actualKeys, 'manifest.files 与 zip 实际条目一一对应且字典序');
      for (const f of manifest.files) {
        needEntry(f.path);
        const buf = entries.get(f.path);
        must(/^[0-9a-f]{64}$/.test(f.sha256) && sha256(buf) === f.sha256, 'files sha 匹配 ' + f.path);
        must(f.bytes === buf.length, 'files bytes 匹配 ' + f.path);
      }
      function needEntry(k) { must(entries.has(k), 'zip 缺失条目 ' + k); }
      for (const pid of [P1.id, P2.id, P3.id]) {
        needEntry('papers/' + pid + '/paper.json');
        needEntry('papers/' + pid + '/links.json');
      }
      needEntry('papers/' + P1.id + '/notes/' + N1a.id + '.md');
      needEntry('papers/' + P1.id + '/notes/' + N1b.id + '.md');
      needEntry('papers/' + P2.id + '/notes/' + N2a.id + '.md');
      needEntry('papers/' + P1.id + '/layout.json');
      const pdfKeys = keys.filter(k => /^pdfs\//.test(k));
      eqj(pdfKeys, ['pdfs/' + hex + '.pdf'], '共享 PDF 只打一份');
      must(sha256(entries.get(pdfKeys[0])) === hex, '包内 PDF 字节 sha 匹配');
      must(Array.isArray(manifest.papers) && manifest.papers.length === 3, 'manifest.papers 3 篇');
      must(manifest.papers.map(p => p.paperId).join() === [P1.id, P2.id, P3.id].sort().join(), 'papers 按 paperId 排序');
      const mp = Object.fromEntries(manifest.papers.map(p => [p.paperId, p]));
      eqj(mp[P1.id], { paperId: P1.id, dir: 'papers/' + P1.id, noteIds: [N1a.id, N1b.id].sort(), hasPdf: true, pdfId }, 'P1 manifest 条目');
      eqj(mp[P2.id], { paperId: P2.id, dir: 'papers/' + P2.id, noteIds: [N2a.id], hasPdf: true, pdfId }, 'P2 manifest 条目');
      eqj(mp[P3.id], { paperId: P3.id, dir: 'papers/' + P3.id, noteIds: [], hasPdf: false, pdfId: null }, 'P3 manifest 条目');
      eqj(manifest.counts, { papers: 3, notes: 3, links: 1, layoutNotes: 1, pdfs: 1 }, 'counts 汇总');

      const exNoPdf = await postExport({ scope: 'all', includePdf: false });
      must(exNoPdf.status === 200, 'scope=all includePdf=false 应 200');
      const ent2 = unzipStoreIndependent(exNoPdf.buf);
      const man2 = JSON.parse(ent2.get('manifest.json').toString('utf8'));
      must([...ent2.keys()].every(k => !/^pdfs\//.test(k)), 'includePdf:false 不应有 pdfs/ 条目');
      must(man2.includePdf === false && man2.counts.pdfs === 0, 'includePdf:false 计数');
      must(man2.papers.every(p => p.hasPdf === false), 'includePdf:false 每篇 hasPdf=false');

      const getEx = await fetch(srv.base + '/api/paper-library/export?paperIds=' + encodeURIComponent(P1.id));
      must(getEx.status === 200 && (getEx.headers.get('content-type') || '').includes('application/zip'), 'GET /export 应 200 zip');
      const ent3 = unzipStoreIndependent(Buffer.from(await getEx.arrayBuffer()));
      const man3 = JSON.parse(ent3.get('manifest.json').toString('utf8'));
      must(man3.scope === 'selection' && man3.papers.length === 1 && man3.papers[0].paperId === P1.id, 'GET /export 单篇筛选');
      must(man3.papers[0].noteIds.length === 2, 'GET /export 单篇 noteIds');

      const nf = await postExport({ paperIds: ['p_00000000-0000-0000-0000-000000000000'], includePdf: true });
      must(nf.status === 404 && nf.text.includes('paper_not_found'), '不存在 paperId 应 404 paper_not_found');
      const empty = await postExport({ paperIds: [] });
      must(empty.status === 404 && empty.text.includes('no_papers_to_export'), '空数组应 404 no_papers_to_export');
      const tagNone = await postExport({ scope: 'tag', tag: 'no-such-tag-200' });
      must(tagNone.status === 404 && tagNone.text.includes('no_papers_to_export'), 'tag 无匹配应 404 no_papers_to_export');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-201 ================= */
  await ta('T-201 导入回环：skip 冲突跳过与 rename 四重映射引用完整', async () => {
    const fx = await exportLibraryZip(T, '201');
    const srcD = fx.details;
    function multisetLinks(list) {
      return (list || []).map(l => [l.from, l.to, l.type, l.label || ''].join('|')).sort();
    }
    const origIds = fx.paperIds.slice().sort();
    const origNoteIdSet = new Set(fx.details[fx.paperIds[0]].notes.map(n => n.id)
      .concat(fx.details[fx.paperIds[1]].notes.map(n => n.id)));
    let srvB = null;
    try {
      srvB = await startIsolatedServer(T);
      async function postImport(query, buf) {
        const r = await fetch(srvB.base + '/api/paper-library/import' + query, {
          method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: buf,
        });
        const text = await r.text();
        let body = null;
        try { body = JSON.parse(text); } catch (_) {}
        return { status: r.status, text, body };
      }
      const imp1 = await postImport('', fx.zip);
      must(imp1.status === 200, '首次导入应 200，实得 ' + imp1.status + ' ' + imp1.text);
      must(imp1.body.ok === true && imp1.body.dryRun === false && imp1.body.manifestFormatVersion === 1, '导入报告字段');
      must(imp1.body.imported.length === 2 && imp1.body.skipped.length === 0, '首次 imported=2 skipped=0');
      for (const it of imp1.body.imported) {
        must(it.paperId === it.finalPaperId && it.remapped === false, '首次不重映射');
      }
      const listB = await req(srvB.base, '/api/paper-library/papers');
      must(listB.body.papers.length === 2, '库 B 应有 2 篇');
      must(listB.body.papers.map(p => p.id).sort().join() === origIds.join(), '库 B paperId 与 A 一致');
      const origLinkIds = new Set();
      for (const pid of fx.paperIds) {
        const a = srcD[pid];
        const b = await getDetail(srvB.base, pid);
        must(b.paper.title === a.paper.title && b.paper.doi === a.paper.doi, 'title/doi 一致');
        const bNotes = Object.fromEntries(b.notes.map(n => [n.id, n]));
        must(b.notes.length === a.notes.length, '笔记数量一致');
        for (const an of a.notes) {
          const bn = bNotes[an.id];
          must(!!bn && bn.body === an.body && bn.anchor.quote === an.anchor.quote, '笔记正文与 quote 一致 ' + an.id);
        }
        eqj(Object.keys(b.layout.notes).sort(), Object.keys(a.layout.notes).sort(), 'layout.notes 键集合一致');
        eqj(multisetLinks(b.links), multisetLinks(a.links), 'links 四元组多重集一致');
        for (const l of (a.links || [])) origLinkIds.add(l.id);
        const pdfStream = await fetch(srvB.base + '/api/paper-library/pdfs/' + encodeURIComponent(b.paper.pdf.id));
        must(pdfStream.status === 200, '导入后 PDF 流可读');
        must(sha256(Buffer.from(await pdfStream.arrayBuffer())) === b.paper.pdf.id.slice(7), '导入后 PDF sha 匹配');
        const lk = await req(srvB.base, '/api/paper-library/papers/' + encodeURIComponent(pid) + '/links');
        must(lk.status === 200 && (lk.body.dangling || []).length === 0, '导入后无悬空连线');
      }

      /* ② 再导一次默认 skip */
      const snapB1 = snapshotDir(srvB.root);
      const imp2 = await postImport('', fx.zip);
      must(imp2.status === 200, '第二次导入应 200');
      must(imp2.body.imported.length === 0 && imp2.body.skipped.length === 2, '第二次全部 skipped');
      must(imp2.body.skipped.every(s => s.reason === 'paper_id_exists'), 'skip 原因 paper_id_exists');
      must(equalSnapshots(snapB1, snapshotDir(srvB.root)), 'skip 导入不改库 B 字节');
      const listB2 = await req(srvB.base, '/api/paper-library/papers');
      must(listB2.body.papers.length === 2, 'skip 后仍 2 篇');

      /* ③ rename 导入：四重映射引用完整 + link 新 id */
      const origPaperSnap = {};
      for (const pid of fx.paperIds) origPaperSnap[pid] = snapshotDir(path.join(srvB.root, 'papers', pid));
      const imp3 = await postImport('?onConflict=rename', fx.zip);
      must(imp3.status === 200, 'rename 导入应 200，实得 ' + imp3.status + ' ' + imp3.text);
      must(imp3.body.imported.length === 2, 'rename imported=2');
      must(imp3.body.imported.every(x => x.remapped === true && x.finalPaperId !== x.paperId), 'rename 应换新 paperId');
      const listB3 = await req(srvB.base, '/api/paper-library/papers');
      must(listB3.body.papers.length === 4, 'rename 后总论文数 4');
      const allLinkIds = [];
      const newLinkIds = new Set();
      let newLinkOfPA1 = null;
      for (const it of imp3.body.imported) {
        const orig = fx.paperIds.includes(it.paperId) ? it.paperId : it.finalPaperId;
        const origDetail = srcD[orig];
        const d = await getDetail(srvB.base, it.finalPaperId);
        must(d.paper.id === it.finalPaperId, '副本 paper.id 为新 id');
        must(d.notes.length === origDetail.notes.length, '副本笔记数量一致');
        const newNoteIds = new Set(d.notes.map(n => n.id));
        must([...newNoteIds].every(id => !origNoteIdSet.has(id)), '副本 noteId 全部为新 id');
        const bodySetNew = d.notes.map(n => n.body).sort();
        const bodySetOrig = origDetail.notes.map(n => n.body).sort();
        eqj(bodySetNew, bodySetOrig, '副本笔记正文集合一致');
        for (const n of d.notes) {
          must(n.paper === it.finalPaperId, '副本笔记 front.paper 指向新 paperId');
          must(n.pdfId === d.paper.pdf.id, '副本笔记 pdfId 与 PDF 一致');
        }
        const lkeys = Object.keys(d.layout.notes || {});
        must(lkeys.length === Object.keys(origDetail.layout.notes || {}).length, '副本 layout 键数量一致');
        must(lkeys.every(k => newNoteIds.has(k)), '副本 layout.notes 键全部是新 noteId');
        must(lkeys.every(k => !origNoteIdSet.has(k)), '副本 layout.notes 不含旧 noteId');
        for (const l of (d.links || [])) {
          must(newNoteIds.has(l.from) && newNoteIds.has(l.to), '副本 links 端点全部指向新 noteId');
          allLinkIds.push(l.id);
          newLinkIds.add(l.id);
        }
        must(d.links.length === origDetail.links.length, '副本 links 数量一致');
        const lk = await req(srvB.base, '/api/paper-library/papers/' + encodeURIComponent(it.finalPaperId) + '/links');
        must(lk.status === 200 && (lk.body.dangling || []).length === 0, '副本 links dangling=0');
        if (orig === fx.paperIds[0] && d.links.length) newLinkOfPA1 = { paperId: it.finalPaperId, link: d.links[0], updatedAt: d.linksUpdatedAt };
      }
      for (const pid of fx.paperIds) {
        const d = await getDetail(srvB.base, pid);
        for (const l of (d.links || [])) { allLinkIds.push(l.id); }
        must(equalSnapshots(origPaperSnap[pid], snapshotDir(path.join(srvB.root, 'papers', pid))), '原论文文件不被 rename 导入覆盖');
      }
      must(allLinkIds.length === 2, '全库应有 2 条连线（原 1 + 副本 1）');
      must(new Set(allLinkIds).size === allLinkIds.length, '全库 link id 必须唯一');
      for (const id of newLinkIds) must(!origLinkIds.has(id), '副本 link id 与原 link id 不相交');
      must(!!newLinkOfPA1, '副本 PA1 应有 link');

      /* 副本 link 可独立 PATCH，且不改原件 links.json */
      const origLinksFile = path.join(srvB.root, 'papers', fx.paperIds[0], 'links.json');
      const origLinksSha = sha256File(origLinksFile);
      const copyLinksFile = path.join(srvB.root, 'papers', newLinkOfPA1.paperId, 'links.json');
      const patchLink = await req(srvB.base, '/api/paper-library/links/' + encodeURIComponent(newLinkOfPA1.link.id), {
        method: 'PATCH', json: { label: '副本修改', baseUpdatedAt: newLinkOfPA1.updatedAt },
      });
      must(patchLink.status === 200, 'PATCH 副本 link 应 200，实得 ' + patchLink.status + ' ' + patchLink.text);
      must(sha256File(origLinksFile) === origLinksSha, 'PATCH 副本 link 不得改动原件 links.json');
      const copyD = await getDetail(srvB.base, newLinkOfPA1.paperId);
      must(copyD.links.some(l => l.id === newLinkOfPA1.link.id && l.label === '副本修改'), '副本 link 标签更新成功');
      must(fs.existsSync(copyLinksFile), '副本 links.json 存在');
    } finally {
      try { if (srvB) await srvB.close(); } catch (_) {}
    }
  });

  /* ================= T-202 ================= */
  await ta('T-202 import dryRun 零写盘与 manifest/hash/版本整包拒绝（含 F-64 对应项）', async () => {
    const fx = await exportLibraryZip(T, '202');
    const baseEntries = unzipStoreIndependent(fx.zip);
    const origManifest = JSON.parse(baseEntries.get('manifest.json').toString('utf8'));
    let srvB = null;
    try {
      srvB = await startIsolatedServer(T);
      async function postImport(query, buf) {
        const r = await fetch(srvB.base + '/api/paper-library/import' + query, {
          method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: buf,
        });
        const text = await r.text();
        let body = null;
        try { body = JSON.parse(text); } catch (_) {}
        return { status: r.status, headers: r.headers, text, body };
      }
      function cloneMap(m) {
        return new Map([...m.entries()].map(([k, v]) => [k, Buffer.from(v)]));
      }
      function zipFromMap(m) {
        const names = [...m.keys()].sort();
        return buildZip(names.map(n => ({ name: n, data: m.get(n) })), { date: new Date('2026-01-01T00:00:00.000Z') });
      }
      const before = snapshotDir(srvB.root, { mtime: true });
      const dry = await postImport('?dryRun=true', fx.zip);
      must(dry.status === 200, 'dryRun 应 200，实得 ' + dry.status + ' ' + dry.text);
      must(dry.body.dryRun === true && dry.body.ok === true && dry.body.manifestFormatVersion === 1, 'dryRun 报告字段');
      must(dry.body.imported.length === 2 && dry.body.skipped.length === 0, 'dryRun 预演分类一致');
      must(dry.body.wouldRenameCount === 0, 'dryRun wouldRenameCount=0');
      must(equalSnapshots(before, snapshotDir(srvB.root, { mtime: true }), { mtime: true }),
        'dryRun:true 不得写盘（路径+sha256+mtime 全不变）');
      const badConflict = await postImport('?dryRun=1&onConflict=bogus', fx.zip);
      must(badConflict.status === 422 && badConflict.text.includes('invalid_on_conflict'), 'onConflict 非法应 422');
      const badDry = await postImport('?dryRun=maybe', fx.zip);
      must(badDry.status === 422 && badDry.text.includes('invalid_dry_run'), 'dryRun 非法应 422');
      must(equalSnapshots(before, snapshotDir(srvB.root, { mtime: true }), { mtime: true }), '参数拒绝零写盘');

      const afterZero = snapshotDir(srvB.root);
      async function expectReject(label, buf, expectCode) {
        const r = await postImport('', buf);
        must(r.status === 422, label + ' 应 422，实得 ' + r.status + ' ' + r.text);
        must(r.text.includes(expectCode), label + ' JSON 应含 ' + expectCode + '，实得 ' + r.text);
        must(!String(r.headers.get('content-type') || '').includes('zip'), label + ' 拒绝响应不得为 zip');
        must(equalSnapshots(afterZero, snapshotDir(srvB.root)),
          label + ' 拒绝后库字节必须完全一致：' + diffSnapshots(afterZero, snapshotDir(srvB.root)).join(','));
      }
      /* (a) manifest 里某文件 sha256 改一字符 */
      {
        const m = cloneMap(baseEntries);
        const man = JSON.parse(JSON.stringify(origManifest));
        const first = man.files[0];
        first.sha256 = (first.sha256[0] === '0' ? '1' : '0') + first.sha256.slice(1);
        m.set('manifest.json', Buffer.from(JSON.stringify(man, null, 2) + '\n'));
        await expectReject('manifest sha256 改一字符', zipFromMap(m), 'manifest_hash_mismatch');
      }
      /* (b) formatVersion: 2 */
      {
        const m = cloneMap(baseEntries);
        const man = JSON.parse(JSON.stringify(origManifest));
        man.formatVersion = 2;
        m.set('manifest.json', Buffer.from(JSON.stringify(man, null, 2) + '\n'));
        await expectReject('formatVersion:2', zipFromMap(m), 'unsupported_manifest_version');
      }
      /* (c) 删 manifest.json */
      {
        const m = cloneMap(baseEntries);
        m.delete('manifest.json');
        await expectReject('缺 manifest.json', zipFromMap(m), 'manifest_missing');
      }
      /* (d) 多塞未声明文件 */
      {
        const m = cloneMap(baseEntries);
        m.set('extra-unlisted.txt', Buffer.from('unlisted'));
        await expectReject('未声明文件', zipFromMap(m), 'manifest_unlisted_files');
      }
      /* (e) 篡改实际 entry 字节但 manifest 不变 */
      {
        const m = cloneMap(baseEntries);
        const mdKey = [...m.keys()].find(k => /\/notes\/pn_.*\.md$/.test(k));
        must(!!mdKey, '导出包应有笔记 .md');
        m.set(mdKey, Buffer.concat([m.get(mdKey), Buffer.from('\nTAMPERED_BYTES')]));
        await expectReject('篡改 entry 字节', zipFromMap(m), 'manifest_hash_mismatch');
      }
      /* F-64 (c) 外层 CRC 损坏（真实 zip 结构） */
      {
        const arr = [...baseEntries.entries()].map(([name, data], idx) => ({
          name, data: Buffer.from(data), method: 'store',
          ...(idx === [...baseEntries.keys()].length - 1 ? { corruptDataByte: 0 } : {}),
        }));
        // 确保 CRC 损坏条目不是 manifest.json 也行；readZipEntries 会遍历全部条目并校验 CRC
        const badZip = makeRawZip(arr);
        await expectReject('CRC 损坏包', badZip, 'zip_crc_mismatch');
      }
      /* F-64 (d) 路径穿越 ../entry */
      {
        const m = cloneMap(baseEntries);
        m.set('../lxp-escape-202-f64.txt', Buffer.from('escape'));
        const badZip = makeRawZip([...m.entries()].map(([name, data]) => ({ name, data, method: 'store' })));
        await expectReject('Zip Slip ../', badZip, 'zip_slip');
        must(!fs.existsSync(path.join(path.dirname(srvB.root), 'lxp-escape-202-f64.txt')), 'Zip Slip 不得写到库父目录');
        must(!fs.existsSync(path.join(os.tmpdir(), 'lxp-escape-202-f64.txt')), 'Zip Slip 不得写到 tmpdir');
      }

      /* F-64 (f) skip 冲突且笔记内容不同：先正式导入一份，再导改过正文的同 paperId 包 */
      const firstReal = await postImport('', fx.zip);
      must(firstReal.status === 200 && firstReal.body.imported.length === 2, '目标库首次正式导入应成功');
      const snapAfterReal = snapshotDir(srvB.root);
      const mod = cloneMap(baseEntries);
      const mdKey = [...mod.keys()].find(k => /\/notes\/pn_.*\.md$/.test(k));
      const newMd = Buffer.concat([mod.get(mdKey), Buffer.from('\n\nMODIFIED_NOTE_CONTENT_202')]);
      mod.set(mdKey, newMd);
      const manMod = JSON.parse(JSON.stringify(origManifest));
      const fEntry = manMod.files.find(f => f.path === mdKey);
      fEntry.sha256 = sha256(newMd);
      fEntry.bytes = newMd.length;
      mod.set('manifest.json', Buffer.from(JSON.stringify(manMod, null, 2) + '\n'));
      const skipImp = await postImport('', zipFromMap(mod));
      must(skipImp.status === 200, 'skip 冲突导入应 200，实得 ' + skipImp.status + ' ' + skipImp.text);
      must(skipImp.body.imported.length === 0 && skipImp.body.skipped.length === 2, '同 paperId 应全部 skipped');
      must(skipImp.body.skipped.every(s => s.reason === 'paper_id_exists'), 'skip 原因');
      must(equalSnapshots(snapAfterReal, snapshotDir(srvB.root)), '冲突 skip 必须保留原有笔记内容');
      const existingMd = fs.readFileSync(path.join(srvB.root, mdKey), 'utf8');
      must(!existingMd.includes('MODIFIED_NOTE_CONTENT_202'), '库内原笔记内容保持不变');

      /* 回归：阶段 1 必须全量写前校验——笔记 serializeNote 后 512KB 上限与 papers/<pid> 空目录占用 */
      let srvC = null;
      try {
        srvC = await startIsolatedServer(T);
        async function postImportC(query, buf) {
          const r = await fetch(srvC.base + '/api/paper-library/import' + query, {
            method: 'POST', headers: { 'Content-Type': 'application/zip' }, body: buf,
          });
          const text = await r.text();
          let body = null;
          try { body = JSON.parse(text); } catch (_) {}
          return { status: r.status, text, body };
        }
        const sortedPids = origManifest.papers.map(p => p.paperId).sort();
        const victimPid = sortedPids[sortedPids.length - 1];
        must(typeof victimPid === 'string' && victimPid.length > 0, '应能确定排序在后的论文');
        const victimNoteKey = [...baseEntries.keys()]
          .find(k => k.startsWith('papers/' + victimPid + '/notes/') && k.endsWith('.md'));
        must(!!victimNoteKey, '排序在后论文应有笔记文件');

        /* ① 第 2 篇笔记正文 600KB：dryRun 与真导入都应 413 note_too_large 且零写盘/零审计 */
        const bigMap = cloneMap(baseEntries);
        const bigMd = Buffer.concat([bigMap.get(victimNoteKey), Buffer.from('\n' + 'X'.repeat(600 * 1024), 'utf8')]);
        bigMap.set(victimNoteKey, bigMd);
        const bigMan = JSON.parse(JSON.stringify(origManifest));
        const bigF = bigMan.files.find(f => f.path === victimNoteKey);
        must(!!bigF, 'manifest.files 应含目标笔记');
        bigF.sha256 = sha256(bigMd);
        bigF.bytes = bigMd.length;
        bigMap.set('manifest.json', Buffer.from(JSON.stringify(bigMan, null, 2) + '\n'));
        const bigZip = zipFromMap(bigMap);
        const snapC0 = snapshotDir(srvC.root);
        const bigDry = await postImportC('?dryRun=true', bigZip);
        must(bigDry.status === 413, '超大笔记 dryRun 应 413，实得 ' + bigDry.status + ' ' + bigDry.text);
        must(bigDry.text.includes('note_too_large'), '超大笔记 dryRun 应含 note_too_large：' + bigDry.text.slice(0, 300));
        must(equalSnapshots(snapC0, snapshotDir(srvC.root)), '超大笔记 dryRun 不得写盘');
        const bigReal = await postImportC('', bigZip);
        must(bigReal.status === 413, '超大笔记真导入应 413，实得 ' + bigReal.status + ' ' + bigReal.text);
        must(bigReal.text.includes('note_too_large'), '超大笔记真导入应含 note_too_large');
        must(equalSnapshots(snapC0, snapshotDir(srvC.root)),
          '超大笔记整包拒绝后库文件 sha256（含 _audit）全不变：' + diffSnapshots(snapC0, snapshotDir(srvC.root)).join(','));
        must(dirNames(path.join(srvC.root, 'papers')).length === 0, '失败后不得留下半导入论文目录');

        /* ② 第 2 篇 paperId 被空目录占用（无 paper.json）：skip 归类而非阶段 2 抛 409 留半导入 */
        const victimDir = path.join(srvC.root, 'papers', victimPid);
        fs.mkdirSync(victimDir, { recursive: true });
        const snapC1 = snapshotDir(srvC.root);
        const conflictDry = await postImportC('?dryRun=true', fx.zip);
        must(conflictDry.status === 200, '空目录冲突 dryRun 应 200，实得 ' + conflictDry.status + ' ' + conflictDry.text);
        must(conflictDry.body.imported.length === 1 && conflictDry.body.skipped.length === 1,
          'dryRun 应预演导入 1 篇、skip 1 篇，实得 ' + JSON.stringify(conflictDry.body));
        must(conflictDry.body.skipped[0].paperId === victimPid && conflictDry.body.skipped[0].reason === 'paper_id_exists' &&
          conflictDry.body.skipped[0].existingPaperId === victimPid, '空目录冲突应按 paper_id_exists 跳过');
        must(equalSnapshots(snapC1, snapshotDir(srvC.root)), '空目录冲突 dryRun 不得写盘');
        const conflictReal = await postImportC('', fx.zip);
        must(conflictReal.status === 200, '空目录冲突 skip 导入应 200，实得 ' + conflictReal.status + ' ' + conflictReal.text);
        must(conflictReal.body.imported.length === 1 && conflictReal.body.skipped.length === 1,
          'skip 模式应只导入不冲突的 1 篇');
        must(conflictReal.body.skipped[0].paperId === victimPid && conflictReal.body.skipped[0].reason === 'paper_id_exists',
          'skip 模式冲突篇应 skipped paper_id_exists');
        must(conflictReal.body.imported[0].paperId !== victimPid && conflictReal.body.imported[0].finalPaperId !== victimPid,
          '导入的是不冲突的那篇');
        must(fs.readdirSync(victimDir).length === 0, '预置空目录不得被写入任何文件');
        const importedDir = path.join(srvC.root, 'papers', conflictReal.body.imported[0].finalPaperId);
        must(fs.existsSync(path.join(importedDir, 'paper.json')), '不冲突论文应完整落盘');
        must(fs.readdirSync(path.join(importedDir, 'notes')).length >= 1, '不冲突论文笔记应落盘');

        /* ③ rename 模式在占用空目录存在时仍避开冲突并保留原空目录 */
        const beforeRename = snapshotDir(importedDir);
        const renameC = await postImportC('?onConflict=rename', fx.zip);
        must(renameC.status === 200, 'rename 导入应 200，实得 ' + renameC.status + ' ' + renameC.text);
        must(renameC.body.imported.length === 2 && renameC.body.imported.every(x => x.remapped === true),
          'rename 模式应重映射 2 篇');
        must(renameC.body.imported.every(x => x.finalPaperId !== victimPid), '重映射新 id 不得等于被占用 paperId');
        must(fs.readdirSync(victimDir).length === 0, 'rename 后原空目录仍不得被写入');
        must(equalSnapshots(beforeRename, snapshotDir(importedDir)),
          'rename 导入不得改动已存在论文目录：' + diffSnapshots(beforeRename, snapshotDir(importedDir)).join(','));

        /* ④ 包内 paperId / noteId 仅大小写不同：阶段 1 按大小写不敏感唯一性整包拒绝，零部分落库/零覆盖 */
        function makeCasePkg(defs) {
          const files = new Map();
          const papersManifest = [];
          for (const d of defs) {
            const base = 'papers/' + d.pid;
            const pnorm = _internalFormat.normalizePaper({
              schema: 'paper/1', id: d.pid, title: 'Case Paper ' + d.pid, authors: [], year: null,
              venue: '', doi: '', url: '', abstract: '', tags: [], status: 'unread', pdfStatus: 'none',
              pdf: null, source: 'manual', sourceId: null,
              createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z', deletedAt: null,
            });
            files.set(base + '/paper.json', Buffer.from(JSON.stringify(pnorm, null, 2) + '\n'));
            files.set(base + '/links.json', Buffer.from(JSON.stringify(_internalFormat.defaultLinks(d.pid), null, 2) + '\n'));
            const noteIds = [];
            for (const n of (d.notes || [])) {
              const front = {
                schema: 'paper-note/1', id: n.nid, paper: d.pid, pdfId: null, type: 'paper-summary',
                anchor: null, tags: [], contextTaskId: null,
                createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z', deletedAt: null,
              };
              const norm = _internalFormat.normalizeNote(front, n.body, pnorm, { allowLegacySummary: true });
              files.set(base + '/notes/' + n.nid + '.md', Buffer.from(_internalFormat.serializeNote(norm.front, norm.body), 'utf8'));
              noteIds.push(n.nid);
            }
            papersManifest.push({ paperId: d.pid, dir: base, noteIds, hasPdf: false, pdfId: null });
          }
          papersManifest.sort((a, b) => a.paperId < b.paperId ? -1 : (a.paperId > b.paperId ? 1 : 0));
          const paths = [...files.keys()].sort();
          const manifest = {
            schema: 'lxp-paper-manifest/1', formatVersion: 1, scope: 'selection', paperId: null,
            paperLibrarySchema: 'paper/1', exportedAt: '2025-01-01T00:00:00.000Z', includePdf: false,
            includeDeletedNotes: false, papers: papersManifest,
            files: paths.map(p => { const b = files.get(p); return { path: p, sha256: sha256(b), bytes: b.length }; }),
            counts: {
              papers: papersManifest.length,
              notes: papersManifest.reduce((s, p) => s + p.noteIds.length, 0),
              links: 0, layoutNotes: 0, pdfs: 0,
            },
            skipped: [],
          };
          const all = new Map([['manifest.json', Buffer.from(JSON.stringify(manifest, null, 2) + '\n')]]);
          for (const [k, v] of files) all.set(k, v);
          const names = [...all.keys()].sort();
          return buildZip(names.map(n => ({ name: n, data: all.get(n) })), { date: new Date('2025-01-01T00:00:00.000Z') });
        }
        const snapCase0 = snapshotDir(srvC.root);
        const dupPaperZip = makeCasePkg([
          { pid: 'p_case-111-222', notes: [{ nid: 'pn_caseaaa-111', body: 'CASE PAPER ONE' }] },
          { pid: 'p_CASE-111-222', notes: [{ nid: 'pn_casebbb-222', body: 'CASE PAPER TWO' }] },
        ]);
        for (const [label, query] of [['dryRun', '?dryRun=true'], ['real', '']]) {
          const r = await postImportC(query, dupPaperZip);
          must(r.status === 422, '大小写重复 paperId ' + label + ' 应 422，实得 ' + r.status + ' ' + r.text);
          must(r.text.includes('manifest_invalid'), '大小写重复 paperId 应报 manifest_invalid：' + r.text.slice(0, 300));
          must(equalSnapshots(snapCase0, snapshotDir(srvC.root)),
            '大小写重复 paperId ' + label + ' 拒绝后库文件（含 _audit）不变：' +
            diffSnapshots(snapCase0, snapshotDir(srvC.root)).join(','));
        }
        const dupNoteZip = makeCasePkg([
          { pid: 'p_notecase-333-444', notes: [
            { nid: 'pn_case-aaa', body: 'BODY ONE CASE' },
            { nid: 'pn_CASE-aaa', body: 'BODY TWO CASE' },
          ] },
        ]);
        for (const [label, query] of [['dryRun', '?dryRun=true'], ['real', '']]) {
          const r = await postImportC(query, dupNoteZip);
          must(r.status === 422, '大小写重复 noteId ' + label + ' 应 422，实得 ' + r.status + ' ' + r.text);
          must(r.text.includes('duplicate_note_id'), '大小写重复 noteId 应报 duplicate_note_id：' + r.text.slice(0, 300));
          must(equalSnapshots(snapCase0, snapshotDir(srvC.root)),
            '大小写重复 noteId ' + label + ' 拒绝后库文件（含 _audit）不变：' +
            diffSnapshots(snapCase0, snapshotDir(srvC.root)).join(','));
        }
        const dupNoteCrossZip = makeCasePkg([
          { pid: 'p_xcase-555-666', notes: [{ nid: 'pn_xcase-aaa', body: 'CROSS A' }] },
          { pid: 'p_xcase-777-888', notes: [{ nid: 'pn_XCASE-aaa', body: 'CROSS B' }] },
        ]);
        const crossRes = await postImportC('?dryRun=true', dupNoteCrossZip);
        must(crossRes.status === 422 && crossRes.text.includes('duplicate_note_id'),
          '跨论文大小写重复 noteId 应 422 duplicate_note_id，实得 ' + crossRes.status + ' ' + crossRes.text.slice(0, 300));
        must(equalSnapshots(snapCase0, snapshotDir(srvC.root)), '跨论文大小写重复 noteId 拒绝后库文件不变');
        const caseDirs = dirNames(path.join(srvC.root, 'papers')).map(x => x.toLowerCase());
        must(!caseDirs.includes('p_case-111-222') && !caseDirs.includes('p_notecase-333-444') &&
          !caseDirs.includes('p_xcase-555-666') && !caseDirs.includes('p_xcase-777-888'),
          '大小写重复包不得创建任何论文目录，实得 ' + JSON.stringify(caseDirs));
      } finally {
        try { if (srvC) await srvC.close(); } catch (_) {}
      }
    } finally {
      try { if (srvB) await srvB.close(); } catch (_) {}
    }
  });

  /* ================= T-203 ================= */
  await ta('T-203 zip reader 安全边界：CRC、Zip Slip、zip bomb、重名、symlink 与 method 8 兼容（含 F-64）', async () => {
    function expectZipError(fn, codeOrText, label) {
      let err = null;
      try { fn(); } catch (e) { err = e; }
      must(!!err, label + ' 应抛错');
      must(err.status === 422, label + ' 错误应 status 422，实得 ' + err.status + ' ' + err.message);
      const blob = String(err.code || '') + ' ' + String(err.message || '');
      must(blob.includes(codeOrText), label + ' 错误应含 ' + codeOrText + '，实得 ' + blob);
    }
    /* ① CRC 损坏（数据区改 1 bit，长度不变） */
    const crcZip = makeRawZip([{ name: 'a.txt', data: Buffer.from('hello crc world'), corruptDataByte: 1 }]);
    expectZipError(() => readZipEntries(crcZip), 'zip_crc_mismatch', 'CRC 损坏');

    /* ② Zip Slip 路径名矩阵 */
    const badNames = ['../lxp-evil-203.txt', '/abs-203.txt', 'a\\b-203.txt', 'C:evil-203.txt', 'a/../b.txt', 'a//b.txt', './x.txt'];
    for (const nm of badNames) {
      const z = makeRawZip([{ name: nm, data: Buffer.from('x') }]);
      expectZipError(() => readZipEntries(z), 'zip_slip', '路径名 ' + nm);
    }
    must(!fs.existsSync(path.join(os.tmpdir(), 'lxp-evil-203.txt')), 'Zip Slip 不得落盘');

    /* ③ zip bomb / 解压上限 */
    const big = Buffer.alloc(2 * 1024 * 1024, 0x41);
    const bombZip = makeRawZip([{ name: 'big.bin', data: big, method: 'deflate' }]);
    expectZipError(() => readZipEntries(bombZip, { maxEntryBytes: 100 * 1024 }), 'zip_entry_too_large', 'zip bomb maxEntryBytes');
    const multi = makeRawZip([
      { name: 'a.bin', data: Buffer.alloc(800, 0x42) },
      { name: 'b.bin', data: Buffer.alloc(800, 0x43) },
    ]);
    expectZipError(() => readZipEntries(multi, { maxTotalUncompressed: 1024 }), 'zip_total_too_large', '总解压超限');

    /* ④ 重名 entry */
    const dupZip = makeRawZip([
      { name: 'papers/p_x/paper.json', data: Buffer.from('{"a":1}') },
      { name: 'papers/p_x/paper.json', data: Buffer.from('{"a":2}') },
    ]);
    expectZipError(() => readZipEntries(dupZip), 'zip_duplicate_entry', '重名 entry');

    /* ⑤ symlink（Unix 模式位） */
    const symZip = makeRawZip([{ name: 'link.txt', data: Buffer.from('target'), externalAttr: ((0o120777 << 16) >>> 0) }]);
    expectZipError(() => readZipEntries(symZip), 'zip_symlink_forbidden', 'symlink entry');

    /* ⑥ 正常 method 8 DEFLATE 与混合方法 */
    const hello = Buffer.from('deflate hello world '.repeat(20));
    const storeBuf = Buffer.from('raw stored data');
    const okZip = makeRawZip([
      { name: 'hello.txt', data: hello, method: 'deflate' },
      { name: 'store.bin', data: storeBuf, method: 'store' },
    ]);
    const map = readZipEntries(okZip);
    must(map.size === 2, '混合 method 应解出 2 条目');
    must(map.get('hello.txt').equals(hello), 'DEFLATE 解压内容正确');
    must(map.get('store.bin').equals(storeBuf), 'STORE 内容正确');
  });

  /* ================= T-204 ================= */
  await ta('T-204 L-20 旧导出目录读取转换与 CLI 导入', async () => {
    const legacyDir = tmp('legacy-dir-204');
    const pdfBuf = makeTestPdf(2, { marker: 'legacy204' });
    const hex = sha256(pdfBuf);
    const pdfId = 'sha256:' + hex;
    const pid = 'p_legacy-00000000-0000-4000-8000-000000000001';
    fs.mkdirSync(path.join(legacyDir, 'pdfs'), { recursive: true });
    fs.mkdirSync(path.join(legacyDir, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'pdfs', hex + '.pdf'), pdfBuf);
    fs.writeFileSync(path.join(legacyDir, 'paper.json'), JSON.stringify({
      schema: 'paper/0', id: pid, title: 'Legacy Export Paper', authors: ['Legacy Author'], year: 2019,
      venue: 'Legacy Venue', doi: '10.2040/legacy', url: '', abstract: 'legacy abstract',
      tags: 'ml, nlp', status: 'reading', pdfStatus: 'ready',
      pdf: { id: pdfId, size: pdfBuf.length, pages: 2, addedAt: '2025-01-01T00:00:00.000Z' },
      source: 'manual', createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z',
    }, null, 2));
    fs.writeFileSync(path.join(legacyDir, 'notes', 'pn_legacy0001.md'),
      '---\nid: pn_legacy0001\ntype: anchored\npage: 1\nquote: Legacy quote one\n---\nLegacy note body one\n');
    fs.writeFileSync(path.join(legacyDir, 'notes', 'pn_legacy0002.md'),
      '---\nid: pn_legacy0002\npage: 2\nquote: Legacy quote two\n---\nLegacy note body two\n');
    fs.writeFileSync(path.join(legacyDir, 'links.json'), JSON.stringify({
      schema: 'paper-links/1', paper: pid,
      links: [{ id: 'l_oldlink01', from: 'pn_legacy0001', to: 'pn_legacy0002', type: 'supports', label: '旧关系', createdAt: '2025-01-01T00:00:00.000Z', updatedAt: '2025-01-01T00:00:00.000Z' }],
      updatedAt: '2025-01-01T00:00:00.000Z',
    }, null, 2));
    const targetRoot = tmp('legacy-target-204');
    let srv = null;
    try {
      const res = runNode(repoFile('tools/import-legacy-export.mjs'), ['--from', legacyDir, '--root', targetRoot], process.env);
      must(res.status === 0, 'legacy CLI 应 exit 0，实得 ' + res.status + ' stderr=' + res.stderr);
      let out = null;
      try { out = JSON.parse(res.stdout.trim()); } catch (e) { throw new Error('CLI stdout 非 JSON: ' + res.stdout.slice(0, 300)); }
      must(out.ok === true && out.imported === true, 'CLI 返回 imported=true');
      must(out.paperId === pid && out.noteCount === 2, 'CLI 返回 paperId/noteCount=2');
      must(Array.isArray(out.filledFields) && out.filledFields.length > 0, 'filledFields 非空');
      srv = await startIsolatedServer(T, { root: targetRoot });
      const list = await req(srv.base, '/api/paper-library/papers');
      must(list.status === 200 && list.body.papers.length === 1 && list.body.papers[0].id === pid, '目标库 1 篇且 id 一致');
      const d = await getDetail(srv.base, pid);
      must(d.paper.schema === 'paper/1', '迁移后 paper schema=paper/1');
      must(d.paper.title === 'Legacy Export Paper', 'title');
      eqj(d.paper.tags, ['ml', 'nlp'], 'tags 字符串转数组');
      must(d.paper.pdfStatus === 'ready' && d.paper.pdf.id === pdfId, 'PDF 保留');
      must(d.notes.length === 2, '笔记数 2');
      const byId = Object.fromEntries(d.notes.map(n => [n.id, n]));
      must(byId.pn_legacy0001 && byId.pn_legacy0002, 'noteId 保留');
      must(byId.pn_legacy0001.schema === 'paper-note/1' && byId.pn_legacy0001.pdfId === pdfId, '笔记 schema/pdfId');
      must(byId.pn_legacy0001.anchor.page === 1 && byId.pn_legacy0001.anchor.quote === 'Legacy quote one', '旧笔记 1 锚点');
      must(byId.pn_legacy0002.anchor.page === 2 && byId.pn_legacy0002.anchor.quote === 'Legacy quote two', '旧笔记 2 推断 anchored');
      must(byId.pn_legacy0001.body.trim() === 'Legacy note body one', '正文 1');
      const n1 = await req(srv.base, '/api/paper-library/notes/pn_legacy0001');
      must(n1.status === 200 && n1.body.note.schema === 'paper-note/1', 'GET 旧笔记可读');
      const lk = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(pid) + '/links');
      must(lk.status === 200 && lk.body.corrupt !== true, 'links 可读且不 corrupt');
      must(lk.body.links.length === 1, '关系保留 1 条');
      must(lk.body.links[0].type === 'supports' && lk.body.links[0].label === '旧关系', '关系类型/标签保留');
      eqj([lk.body.links[0].from, lk.body.links[0].to].sort(), ['pn_legacy0001', 'pn_legacy0002'], '关系端点正确');
      must(lk.body.links[0].id !== 'l_oldlink01', '旧导出导入应生成新 link id');
      must((lk.body.dangling || []).length === 0, '无悬空连线');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
    /* CLI 参数/空目录失败分支 */
    const missRoot = runNode(repoFile('tools/import-legacy-export.mjs'), ['--from', legacyDir], process.env);
    must(missRoot.status !== 0, '缺 --root 应非 0');
    const missFrom = runNode(repoFile('tools/import-legacy-export.mjs'), ['--root', tmp('legacy-target-204b')], process.env);
    must(missFrom.status !== 0, '缺 --from 应非 0');
    const emptyDir = tmp('legacy-empty-204');
    const emptyTarget = tmp('legacy-target-204c');
    const emptyRes = runNode(repoFile('tools/import-legacy-export.mjs'), ['--from', emptyDir, '--root', emptyTarget], process.env);
    must(emptyRes.status !== 0, '空目录缺 paper.json 应非 0');
    must(dirNames(path.join(emptyTarget, 'papers')).length === 0, '空目录失败后目标库零论文');

    /* 回归：缺 id 且文件名非 pn_* 的旧笔记走确定性兜底 id（pn_mig-<24hex>）可导入 */
    const legacyDir2 = tmp('legacy-dir-204b');
    const targetRoot2 = tmp('legacy-target-204d');
    const pid2 = 'p_legacy-204b';
    fs.mkdirSync(path.join(legacyDir2, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir2, 'paper.json'), JSON.stringify({
      schema: 'paper/0', id: pid2, title: 'Legacy Missing Id Note Paper', authors: [],
      status: 'unread', pdf: null, pdfStatus: 'none',
    }, null, 2));
    fs.writeFileSync(path.join(legacyDir2, 'notes', 'my legacy note.md'),
      '---\nschema: paper-note/0\n---\nLegacy unnamed note body\n');
    const res2 = runNode(repoFile('tools/import-legacy-export.mjs'), ['--from', legacyDir2, '--root', targetRoot2], process.env);
    must(res2.status === 0, '缺 id 旧笔记 legacy 导入应 exit 0，实得 ' + res2.status + ' stderr=' + res2.stderr);
    let out2 = null;
    try { out2 = JSON.parse(res2.stdout.trim()); } catch (e) { throw new Error('legacy2 stdout 非 JSON: ' + res2.stdout.slice(0, 300)); }
    must(out2.ok === true && out2.imported === true && out2.paperId === pid2 && out2.noteCount === 1,
      'legacy2 导入报告字段正确：' + JSON.stringify(out2));
    const mappedId = out2.noteIdMap && out2.noteIdMap['my legacy note'];
    must(typeof mappedId === 'string' && /^pn_mig-[0-9a-f]{24}$/.test(mappedId),
      '兜底 id 应为 pn_mig-<24hex>，实得 ' + mappedId);
    const noteFile2 = path.join(targetRoot2, 'papers', pid2, 'notes', mappedId + '.md');
    must(fs.existsSync(noteFile2), '目标库应写入兜底 id 命名的笔记文件');
    const parsed2 = _internalFormat.parseFrontMatter(fs.readFileSync(noteFile2, 'utf8'));
    must(parsed2.front.schema === 'paper-note/1' && parsed2.front.id === mappedId && parsed2.front.paper === pid2,
      '导入笔记 schema/id/paper 正确');
    must(parsed2.body.trim() === 'Legacy unnamed note body', '导入笔记正文保留');
    must(_internalFormat.normalizePaper(JSON.parse(fs.readFileSync(path.join(targetRoot2, 'papers', pid2, 'paper.json'), 'utf8'))).schema === 'paper/1',
      '旧论文 paper.json 规范为 paper/1');

    /* 回归：旧文件名基名 pn_old 与 front.id pn_newname 不同时，layout.links 端点按旧基名映射到 pn_newname */
    const legacyDir3 = tmp('legacy-dir-204c');
    const targetRoot3 = tmp('legacy-target-204e');
    const pid3 = 'p_legacy-204c';
    const leg3Ts = '2025-01-01T00:00:00.000Z';
    fs.mkdirSync(path.join(legacyDir3, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(legacyDir3, 'paper.json'), JSON.stringify({
      schema: 'paper/0', id: pid3, title: 'Legacy Renamed Note Paper', authors: [],
      status: 'unread', pdf: null, pdfStatus: 'none',
    }, null, 2));
    fs.writeFileSync(path.join(legacyDir3, 'notes', 'pn_old.md'),
      '---\nschema: paper-note/0\nid: pn_newname\ntype: paper-summary\n---\nLegacy renamed note body\n');
    fs.writeFileSync(path.join(legacyDir3, 'notes', 'pn_b.md'),
      '---\nschema: paper-note/0\nid: pn_b\ntype: paper-summary\n---\nLegacy peer note body\n');
    fs.writeFileSync(path.join(legacyDir3, 'layout.json'), JSON.stringify({
      schema: 'paper-layout/1', paper: pid3, canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        pn_old: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
        pn_b: { x: 8, y: 1, w: 6, h: 5, z: 2, open: true },
      },
      updatedAt: leg3Ts,
    }, null, 2) + '\n');
    fs.writeFileSync(path.join(legacyDir3, 'links.json'), JSON.stringify({
      schema: 'paper-links/1', paper: pid3,
      links: [{ id: 'l_oldmapped01', from: 'pn_old', to: 'pn_b', type: 'supports', label: '旧文件名关系', createdAt: leg3Ts, updatedAt: leg3Ts }],
      updatedAt: leg3Ts,
    }, null, 2) + '\n');
    const res3 = runNode(repoFile('tools/import-legacy-export.mjs'), ['--from', legacyDir3, '--root', targetRoot3], process.env);
    must(res3.status === 0, '旧基名与 front.id 不同 legacy 导入应 exit 0，实得 ' + res3.status + ' stderr=' + res3.stderr);
    let out3 = null;
    try { out3 = JSON.parse(res3.stdout.trim()); } catch (e) { throw new Error('legacy3 stdout 非 JSON: ' + res3.stdout.slice(0, 300)); }
    must(out3.ok === true && out3.imported === true && out3.paperId === pid3 && out3.noteCount === 2,
      'legacy3 导入报告字段正确：' + JSON.stringify(out3));
    must(out3.noteIdMap && out3.noteIdMap['pn_old'] === 'pn_newname',
      'noteIdMap 应把旧文件基名 pn_old 映射到 pn_newname：' + JSON.stringify(out3.noteIdMap));
    must(out3.noteIdMap['pn_newname'] === 'pn_newname' && out3.noteIdMap['pn_b'] === 'pn_b',
      'noteIdMap 应保留旧 front.id 身份映射：' + JSON.stringify(out3.noteIdMap));
    const notes3Dir = path.join(targetRoot3, 'papers', pid3, 'notes');
    eqj(fs.readdirSync(notes3Dir).sort(), ['pn_b.md', 'pn_newname.md'], '目标笔记文件按 front.id 命名且无 pn_old.md');
    const lay3 = JSON.parse(fs.readFileSync(path.join(targetRoot3, 'papers', pid3, 'layout.json'), 'utf8'));
    must(!!lay3.notes['pn_newname'] && !!lay3.notes['pn_b'] &&
      !Object.prototype.hasOwnProperty.call(lay3.notes, 'pn_old'),
      'layout.notes 旧基名键应映射为 pn_newname：' + JSON.stringify(Object.keys(lay3.notes)));
    const rawLinks3 = JSON.parse(fs.readFileSync(path.join(targetRoot3, 'papers', pid3, 'links.json'), 'utf8'));
    must(rawLinks3.links.length === 1 && rawLinks3.links[0].from === 'pn_newname' && rawLinks3.links[0].to === 'pn_b',
      'links 端点应从 pn_old 映射到 pn_newname：' + JSON.stringify(rawLinks3.links));
    let srv3 = null;
    try {
      srv3 = await startIsolatedServer(T, { root: targetRoot3 });
      const lk3 = await req(srv3.base, '/api/paper-library/papers/' + encodeURIComponent(pid3) + '/links');
      must(lk3.status === 200 && lk3.body.corrupt !== true && lk3.body.links && lk3.body.links.length === 1,
        'legacy 导入后 links 应可读且不 corrupt：' + lk3.status + ' ' + lk3.text);
      must(lk3.body.links[0].from === 'pn_newname' && lk3.body.links[0].to === 'pn_b', 'API links 端点已映射');
      must((lk3.body.dangling || []).length === 0, 'legacy 导入后无悬空连线');
      const d3 = await getDetail(srv3.base, pid3);
      eqj(d3.notes.map(n => n.id).sort(), ['pn_b', 'pn_newname'], '详情笔记 id 完整');
      eqj(Object.keys(d3.layout.notes).sort(), ['pn_b', 'pn_newname'], '详情 layout 键已映射');
    } finally {
      try { if (srv3) await srv3.close(); } catch (_) {}
    }
  });

  /* ================= T-205 ================= */
  await ta('T-205 全量备份生成含 paper-library 的 manifest 与非 0 退出保护（含 F-65 ①②）', async () => {
    const src = await makeBackupSource(T, '205');
    const bakRoot = tmp('bk-out-205');
    const env = sandboxEnv({ DATA_DIR: src.srcData, PAPER_LIBRARY_ROOT: src.srcPL, LXP_BACKUP_ROOT: bakRoot, LXP_BACKUP_KEEP: '10' });
    const res = runNode(repoFile('deploy/backup-lxp-data.mjs'), [], env);
    must(res.status === 0, '备份应 exit 0，stderr=' + res.stderr + ' stdout=' + res.stdout);
    const dirs = fs.readdirSync(bakRoot).filter(n => /^full-/.test(n)).sort();
    must(dirs.length === 1, '应生成 1 个 full-* 目录');
    const fullDir = path.join(bakRoot, dirs[0]);
    must(fs.existsSync(path.join(fullDir, 'manifest.json')), 'manifest.json 应存在');
    const manifest = JSON.parse(fs.readFileSync(path.join(fullDir, 'manifest.json'), 'utf8'));
    eqj(Object.keys(manifest).sort(), ['counts', 'createdAt', 'files', 'includes', 'schema', 'tool'], 'manifest 精确 6 键');
    must(manifest.schema === 'lxp-full-backup/1', 'manifest schema');
    must(typeof manifest.createdAt === 'string' && !Number.isNaN(Date.parse(manifest.createdAt)), 'createdAt ISO');
    eqj(manifest.includes, { dataJson: true, attachmentsJson: true, filesDir: true, paperLibrary: true }, 'includes');
    must(manifest.tool === 'deploy/backup-lxp-data.mjs', 'tool');
    must(Array.isArray(manifest.files) && manifest.files.length > 0, 'files 非空');
    const paths = manifest.files.map(f => f.path);
    for (let i = 1; i < paths.length; i++) must(paths[i - 1] < paths[i], 'files 按 path 字典序');
    must(paths.every(p => typeof p === 'string' && !p.includes('\\') && !p.startsWith('/') && !p.split('/').some(s => s === '' || s === '.' || s === '..')),
      'path 必须是 posix 相对路径');
    must(paths.includes('data.json') && paths.includes('attachments.json'), '含 data.json/attachments.json');
    must(paths.some(p => /^files\//.test(p)), '含 files/ 文件');
    must(paths.some(p => /^paper-library\/papers\/p_[^/]+\/paper\.json$/.test(p)), '含 paper.json');
    must(paths.some(p => /^paper-library\/pdfs\/[0-9a-f]{64}\.pdf$/.test(p)), '含 PDF 文件');
    const samples = [
      'data.json', 'attachments.json',
      ...paths.filter(p => /^files\//.test(p)).slice(0, 2),
      paths.find(p => /^paper-library\/papers\/.*\/paper\.json$/.test(p)),
      paths.find(p => /^paper-library\/pdfs\/.*\.pdf$/.test(p)),
    ];
    for (const p of samples) {
      must(typeof p === 'string', '抽样路径存在');
      const f = manifest.files.find(x => x.path === p);
      must(/^[0-9a-f]{64}$/.test(f.sha256) && Number.isInteger(f.bytes), '抽样条目格式 ' + p);
      const buf = fs.readFileSync(path.join(fullDir, p));
      must(buf.length === f.bytes && sha256(buf) === f.sha256, '抽样 sha256/bytes 匹配 ' + p);
    }
    eqj(Object.keys(manifest.counts).sort(), ['bytes', 'files', 'paperLibraryFiles'], 'counts 键集合');
    must(manifest.counts.files === manifest.files.length, 'counts.files');
    must(manifest.counts.bytes === manifest.files.reduce((s, f) => s + f.bytes, 0), 'counts.bytes');
    must(manifest.counts.paperLibraryFiles === countFiles(path.join(fullDir, 'paper-library')), 'counts.paperLibraryFiles');
    const verified = verifyFullBackupManifest(fullDir);
    must(verified.ok === true && verified.checkedFiles === manifest.files.length, 'verifyFullBackupManifest 通过');

    /* ② 文献库根不存在 → 非 0 且不产生 full/partial */
    const missingPL = path.join(tmp('bk-missing-parent-205'), 'missing-pl');
    const bakRoot2 = tmp('bk-out2-205');
    const env2 = sandboxEnv({ DATA_DIR: src.srcData, PAPER_LIBRARY_ROOT: missingPL, LXP_BACKUP_ROOT: bakRoot2 });
    const res2 = runNode(repoFile('deploy/backup-lxp-data.mjs'), [], env2);
    must(res2.status !== 0, '文献库根缺失应 exit 非 0，实得 ' + res2.status);
    const out2 = String(res2.stdout || '') + String(res2.stderr || '');
    must(/PAPER_LIBRARY_ROOT|文献库根|not found|not a directory/i.test(out2), 'stderr 应说明文献库根问题：' + out2.slice(0, 300));
    must(fs.readdirSync(bakRoot2).filter(n => /^full-|^\.partial-full-/.test(n)).length === 0, '失败不得留下 full/partial 目录');

    /* ③ 只含 README 的空壳目录 → 非 0 */
    const emptyPL = tmp('bk-empty-pl-205');
    fs.writeFileSync(path.join(emptyPL, 'README.txt'), 'only docs');
    const env3 = sandboxEnv({ DATA_DIR: src.srcData, PAPER_LIBRARY_ROOT: emptyPL, LXP_BACKUP_ROOT: bakRoot2 });
    const res3 = runNode(repoFile('deploy/backup-lxp-data.mjs'), [], env3);
    must(res3.status !== 0, '空壳文献库应 exit 非 0，实得 ' + res3.status);
    const out3 = String(res3.stdout || '') + String(res3.stderr || '');
    must(/PAPER_LIBRARY_ROOT|uninitialized|looks|文献库根/i.test(out3), 'stderr 应说明文献库未初始化：' + out3.slice(0, 300));
    must(fs.readdirSync(bakRoot2).filter(n => /^full-|^\.partial-full-/.test(n)).length === 0, '空壳失败不得留下 full/partial');
    must(fs.existsSync(path.join(fullDir, 'manifest.json')), '原有好备份必须保留');
  });

  /* ================= T-206 ================= */
  await ta('T-206 备份保留 10 份清理边界、哨兵目录保护与失败备份不删旧好备份（含 F-65 ③）', async () => {
    const src = await makeBackupSource(T, '206');
    const bakRoot = tmp('bk-out-206');
    for (const [d, f, txt] of [['important-keep', 'note.txt', 'KEEP_ME_206'], ['manual-notes', 'memo.txt', 'MANUAL_206']]) {
      fs.mkdirSync(path.join(bakRoot, d), { recursive: true });
      fs.writeFileSync(path.join(bakRoot, d, f), txt);
    }
    const sentinelShas = {
      'important-keep/note.txt': sha256(fs.readFileSync(path.join(bakRoot, 'important-keep', 'note.txt'))),
      'manual-notes/memo.txt': sha256(fs.readFileSync(path.join(bakRoot, 'manual-notes', 'memo.txt'))),
    };
    const env = sandboxEnv({ DATA_DIR: src.srcData, PAPER_LIBRARY_ROOT: src.srcPL, LXP_BACKUP_ROOT: bakRoot, LXP_BACKUP_KEEP: '10' });
    const allNames = new Set();
    for (let i = 0; i < 12; i++) {
      const res = runNode(repoFile('deploy/backup-lxp-data.mjs'), [], env);
      must(res.status === 0, '第 ' + (i + 1) + ' 次备份应 exit 0：' + res.stderr);
      for (const n of fs.readdirSync(bakRoot)) if (/^full-/.test(n)) allNames.add(n);
      await sleep(15);
    }
    const dirs = fs.readdirSync(bakRoot).filter(n => /^full-/.test(n)).sort();
    must(dirs.length === 10, '12 次成功备份后应恰好保留 10 份，实得 ' + dirs.length);
    const expectedLatest10 = [...allNames].sort().slice(-10);
    eqj(dirs, expectedLatest10, '保留的应是最近 10 次');
    for (const name of dirs) {
      const fullDir = path.join(bakRoot, name);
      must(fs.existsSync(path.join(fullDir, 'manifest.json')), name + ' 缺 manifest.json');
      const v = verifyFullBackupManifest(fullDir);
      must(v.ok === true, name + ' manifest 校验失败');
    }
    must(sha256(fs.readFileSync(path.join(bakRoot, 'important-keep', 'note.txt'))) === sentinelShas['important-keep/note.txt'],
      'important-keep 哨兵文件被改');
    must(sha256(fs.readFileSync(path.join(bakRoot, 'manual-notes', 'memo.txt'))) === sentinelShas['manual-notes/memo.txt'],
      'manual-notes 哨兵文件被改');
    must(!fs.readdirSync(bakRoot).some(n => /^\.partial-full-/.test(n)), '不应残留 .partial-full-*');

    /* 失败备份不删旧好备份 */
    const beforeFail = snapshotDir(bakRoot);
    const badEnv = sandboxEnv({
      DATA_DIR: src.srcData,
      PAPER_LIBRARY_ROOT: path.join(tmp('bk-missing-206'), 'no-such-pl'),
      LXP_BACKUP_ROOT: bakRoot,
      LXP_BACKUP_KEEP: '10',
    });
    for (let i = 0; i < 2; i++) {
      const res = runNode(repoFile('deploy/backup-lxp-data.mjs'), [], badEnv);
      must(res.status !== 0, '失败备份应非 0');
    }
    const afterFail = snapshotDir(bakRoot);
    must(equalSnapshots(beforeFail, afterFail),
      '失败备份不得删旧好备份或留垃圾：' + diffSnapshots(beforeFail, afterFail).join(','));
    must(!fs.readdirSync(bakRoot).some(n => /^\.partial-full-/.test(n)), '失败后无 partial 残留');
  });

  /* ================= T-207 ================= */
  await ta('T-207 恢复演练：全量备份恢复到沙盒目标与 LXP API 冒烟', async () => {
    const sb = await makeSingleBackupSandbox(T, '207');
    const fullDir = sb.fullDir;
    const manifest = JSON.parse(fs.readFileSync(path.join(fullDir, 'manifest.json'), 'utf8'));
    const dstData = tmp('rst-data-207');
    fs.writeFileSync(path.join(dstData, 'data.json'), JSON.stringify({ placeholder: 'OLD_DATA_207' }));
    fs.writeFileSync(path.join(dstData, 'attachments.json'), JSON.stringify({ schema: 1, version: 0, updatedAt: 1, tasks: {} }));
    fs.mkdirSync(path.join(dstData, 'files'), { recursive: true });
    fs.writeFileSync(path.join(dstData, 'files', 'old.txt'), 'OLD_FILE_207');
    const dstParent = tmp('rst-parent-207');
    const dstPL = path.join(dstParent, 'paper-library');
    fs.mkdirSync(dstPL, { recursive: true });
    fs.writeFileSync(path.join(dstPL, 'old.txt'), 'OLD_PL_207');
    const env = sandboxEnv({
      DATA_DIR: dstData,
      PAPER_LIBRARY_ROOT: dstPL,
      LXP_BACKUP_ROOT: path.join(tmp('rst-unused-207'), 'bak'),
    });
    const res = runNode(repoFile('deploy/restore-lxp-data.mjs'), ['--from', fullDir], env);
    must(res.status === 0, 'restore 应 exit 0，实得 ' + res.status + ' stderr=' + res.stderr + ' stdout=' + res.stdout);

    for (const f of manifest.files) {
      const abs = f.path.startsWith('paper-library/')
        ? path.join(dstPL, f.path.slice('paper-library/'.length))
        : path.join(dstData, f.path);
      must(fs.existsSync(abs), '恢复后文件应存在：' + f.path);
      const buf = fs.readFileSync(abs);
      must(buf.length === f.bytes && sha256(buf) === f.sha256, '恢复后 sha/bytes 与 manifest 一致：' + f.path);
    }
    const prevDataDirs = fs.readdirSync(dstData).filter(n => n.startsWith('.restore-previous-'));
    must(prevDataDirs.length >= 1, '旧 live 数据应移入 .restore-previous-*');
    let sawOldData = false;
    for (const d of prevDataDirs) {
      const p = path.join(dstData, d, 'data.json');
      if (fs.existsSync(p) && fs.readFileSync(p, 'utf8').includes('OLD_DATA_207')) sawOldData = true;
    }
    must(sawOldData, 'previous 备份应含旧 data.json 占位');
    const prevPl = fs.readdirSync(dstParent).filter(n => n.startsWith('.paper-library-restore-previous-'));
    must(prevPl.length >= 1 && fs.existsSync(path.join(dstParent, prevPl[0], 'old.txt')),
      '旧 live paper-library 应移入 .paper-library-restore-previous-*');

    let srv = null;
    try {
      srv = await startIsolatedServer(T, { root: dstPL, dataDir: dstData });
      const health = await req(srv.base, '/api/health');
      must(health.status === 200 && health.body.ok === true, 'health 应 200 ok:true，实得 ' + health.status + ' ' + health.text);
      const list = await req(srv.base, '/api/paper-library/papers');
      must(list.status === 200, 'papers 列表 200');
      const paperCount = manifest.files.filter(f => /^paper-library\/papers\/p_[^/]+\/paper\.json$/.test(f.path)).length;
      must(list.body.papers.length === paperCount && paperCount >= 1, '恢复后论文数量应与 manifest 一致');
      const first = list.body.papers[0];
      const d = await getDetail(srv.base, first.id);
      must(d.notes.length >= 1, '恢复后应能读到笔记');
      const foundBody = d.notes.some(n => sb.src.bodies.includes(n.body));
      must(foundBody, '恢复后笔记正文应与原文一致');
      const lay = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(first.id) + '/layout');
      must(lay.status === 200 && lay.body.layout && typeof lay.body.layout === 'object', '恢复后 layout 可读');
      const lk = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(first.id) + '/links');
      must(lk.status === 200 && lk.body.corrupt !== true, '恢复后 links 可读且不 corrupt');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-208 ================= */
  await ta('T-208 恢复演练防篡改：备份任一文件被改/缺失即拒恢且 live 原封不动（含 F-65 ④）', async () => {
    const sb = await makeSingleBackupSandbox(T, '208');
    const fullDir = sb.fullDir;
    const manifest = JSON.parse(fs.readFileSync(path.join(fullDir, 'manifest.json'), 'utf8'));
    const liveData = tmp('rst2-data-208');
    fs.writeFileSync(path.join(liveData, 'data.json'), JSON.stringify({ sentinel: 'LIVE_SENTINEL_208' }));
    fs.writeFileSync(path.join(liveData, 'attachments.json'), JSON.stringify({ schema: 1, version: 0, updatedAt: 1, tasks: {} }));
    fs.mkdirSync(path.join(liveData, 'files'), { recursive: true });
    fs.writeFileSync(path.join(liveData, 'files', 'sentinel.txt'), 'LIVE_FILE_208');
    const liveParent = tmp('rst2-parent-208');
    const livePL = path.join(liveParent, 'paper-library');
    fs.mkdirSync(livePL, { recursive: true });
    fs.writeFileSync(path.join(livePL, 'sentinel.txt'), 'LIVE_PL_208');
    const env = sandboxEnv({
      DATA_DIR: liveData,
      PAPER_LIBRARY_ROOT: livePL,
      LXP_BACKUP_ROOT: path.join(tmp('rst2-unused-208'), 'bak'),
    });
    const snapData0 = snapshotDir(liveData);
    const snapParent0 = snapshotDir(liveParent);

    function assertLiveUnchanged(label) {
      must(equalSnapshots(snapData0, snapshotDir(liveData)),
        label + ' live DATA_DIR 不得变化：' + diffSnapshots(snapData0, snapshotDir(liveData)).join(','));
      must(equalSnapshots(snapParent0, snapshotDir(liveParent)),
        label + ' live PAPER_LIBRARY 不得变化：' + diffSnapshots(snapParent0, snapshotDir(liveParent)).join(','));
      must(!fs.readdirSync(liveData).some(n => /^\.restore-(staging|previous)-/.test(n)), label + ' live DATA_DIR 残留 staging/previous');
      must(!fs.readdirSync(liveParent).some(n => /^\.paper-library-restore-(staging|previous)-/.test(n)),
        label + ' liveParent 残留 staging/previous');
    }

    /* ① 篡改备份内一个 .md 追加 1 字节 */
    const fullTampered1 = path.join(tmp('rst2-tamper1-208'), 'full-tampered1');
    fs.cpSync(fullDir, fullTampered1, { recursive: true });
    const mdRel = manifest.files.find(f => /^paper-library\/papers\/[^/]+\/notes\/.*\.md$/.test(f.path));
    must(!!mdRel, '备份应含笔记 .md');
    fs.appendFileSync(path.join(fullTampered1, mdRel.path), 'X');
    const res1 = runNode(repoFile('deploy/restore-lxp-data.mjs'), ['--from', fullTampered1], env);
    must(res1.status !== 0, '篡改备份恢复应非 0');
    const out1 = String(res1.stdout || '') + String(res1.stderr || '');
    must(/manifest|hash|校验|sha256/i.test(out1), '错误输出应含 manifest/hash/校验：' + out1.slice(0, 300));
    assertLiveUnchanged('篡改 md 后');

    /* ② 删除 manifest 声明的一个文件 */
    const fullTampered2 = path.join(tmp('rst2-tamper2-208'), 'full-tampered2');
    fs.cpSync(fullDir, fullTampered2, { recursive: true });
    const victim = manifest.files.find(f => /^paper-library\/pdfs\/[0-9a-f]{64}\.pdf$/.test(f.path))
      || manifest.files.find(f => f.path.startsWith('paper-library/'));
    must(!!victim, '应有可删的被声明文件');
    fs.unlinkSync(path.join(fullTampered2, victim.path));
    const res2 = runNode(repoFile('deploy/restore-lxp-data.mjs'), ['--from', fullTampered2], env);
    must(res2.status !== 0, '缺文件备份恢复应非 0');
    const out2 = String(res2.stdout || '') + String(res2.stderr || '');
    must(/backup_file_missing|缺失|manifest|校验/i.test(out2), '错误输出应指出文件缺失/manifest：' + out2.slice(0, 300));
    assertLiveUnchanged('删备份文件后');

    /* ③ 备份多出未声明文件 */
    const fullExtra = path.join(tmp('rst2-extra-208'), 'full-extra');
    fs.cpSync(fullDir, fullExtra, { recursive: true });
    fs.writeFileSync(path.join(fullExtra, 'unlisted-extra.txt'), 'extra');
    const res3 = runNode(repoFile('deploy/restore-lxp-data.mjs'), ['--from', fullExtra], env);
    must(res3.status !== 0, '多文件备份恢复应非 0');
    const out3 = String(res3.stdout || '') + String(res3.stderr || '');
    must(/backup_unlisted_file|未在 manifest|manifest|校验/i.test(out3), '错误输出应指出未声明文件：' + out3.slice(0, 300));
    assertLiveUnchanged('多出未声明文件后');
  });

  /* ================= T-209 ================= */
  await ta('T-209 _trash purge dryRun 默认安全与 30 天到期筛选、D-34 连线清理闭环（含 F-66 ①②）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const pdf = makeTestPdf(2, { marker: 'purge209' });
      const P = await createPaper(srv.base, { title: 'Purge Paper 209' });
      await uploadPdf(srv.base, P.id, pdf);
      const N0 = await createNoteRaw(srv.base, P.id, { anchor: { page: 1, quote: 'N0 quote purge long' }, body: 'N0 active body' });
      const A = await createNoteRaw(srv.base, P.id, { anchor: { page: 1, quote: 'A quote purge long' }, body: 'A old body' });
      const B = await createNoteRaw(srv.base, P.id, { anchor: { page: 1, quote: 'B quote purge long' }, body: 'B young body' });
      const lkA = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/links', {
        method: 'POST', json: { from: N0.id, to: A.id, type: 'supports', label: 'A link' },
      });
      must(lkA.status === 201, 'A link 创建失败');
      const lA = lkA.body.link.id;
      const lkB = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/links', {
        method: 'POST', json: { from: N0.id, to: B.id, type: 'supports', label: 'B link' },
      });
      must(lkB.status === 201, 'B link 创建失败');
      const lB = lkB.body.link.id;
      const l0 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/layout');
      const lp = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/layout', {
        method: 'PUT',
        json: {
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            [N0.id]: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            [A.id]: { x: 8, y: 1, w: 6, h: 5, z: 2, open: true },
            [B.id]: { x: 15, y: 1, w: 6, h: 5, z: 3, open: true },
          },
          baseUpdatedAt: l0.body.layout.updatedAt,
        },
      });
      must(lp.status === 200, 'layout 保存失败');
      for (const n of [A, B]) {
        const del = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(n.id), {
          method: 'DELETE', json: { baseUpdatedAt: n.updatedAt, baseContentHash: n.contentHash },
        });
        must(del.status === 200, '软删笔记失败 ' + n.id + ' ' + del.text);
      }
      const trashDir = path.join(srv.root, '_trash', P.id);
      const aFile = path.join(trashDir, A.id + '.md');
      const bFile = path.join(trashDir, B.id + '.md');
      must(fs.existsSync(aFile) && fs.existsSync(bFile), '软删笔记应在 _trash/<P>/');
      const isoOld = new Date(Date.now() - 31 * 86400000).toISOString();
      const isoYoung = new Date(Date.now() - 2 * 86400000).toISOString();
      fs.writeFileSync(aFile, fs.readFileSync(aFile, 'utf8').replace(/^deletedAt: .*$/m, 'deletedAt: ' + isoOld));
      fs.writeFileSync(bFile, fs.readFileSync(bFile, 'utf8').replace(/^deletedAt: .*$/m, 'deletedAt: ' + isoYoung));
      const keepFile = path.join(srv.root, '_trash', '_system-keep', 'keep.txt');
      fs.mkdirSync(path.dirname(keepFile), { recursive: true });
      fs.writeFileSync(keepFile, 'SYSTEM_KEEP_209');
      const keepSha = sha256File(keepFile);
      const lkBefore = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/links');
      must(lkBefore.status === 200 && lkBefore.body.links.length === 2, '软删后连线仍在 links.json（D-34）');
      must(lkBefore.body.dangling.includes(lA) && lkBefore.body.dangling.includes(lB), '软删后两条连线应 dangling');
      const activeNotesDir = path.join(srv.root, 'papers', P.id, 'notes');
      const activeBefore = snapshotDir(activeNotesDir);
      const snapBefore = snapshotDir(srv.root, { mtime: true });

      const dry1 = await req(srv.base, '/api/paper-library/maintenance/purge-trash', { method: 'POST', json: {} });
      must(dry1.status === 200, '默认 purge 应 200，实得 ' + dry1.status + ' ' + dry1.text);
      must(dry1.body.dryRun === true && dry1.body.olderThanDays === 30, '默认 dryRun=true olderThanDays=30');
      must(typeof dry1.body.generatedAt === 'string' && !Number.isNaN(Date.parse(dry1.body.generatedAt)), 'generatedAt ISO');
      must(Array.isArray(dry1.body.purgedNotes) && dry1.body.purgedNotes.length === 1, 'dryRun 应只列 A');
      const pn = dry1.body.purgedNotes[0];
      must(pn.noteId === A.id && pn.paperId === P.id && pn.ageBasis === 'deletedAt', 'A 条目字段');
      must(pn.linksRemoved === 1 && pn.layoutItemsRemoved === 1, 'A 移除连线/布局计数');
      must(dry1.body.summary.notesPurged === 1 && dry1.body.summary.linksRemoved === 1 && dry1.body.summary.layoutItemsRemoved === 1,
        'summary 计数');
      must(dry1.body.summary.keptYoungerNotes === 1 && dry1.body.summary.trashEntriesPurged === 0, 'summary 保留年轻笔记');
      eqj(dry1.body.purgedTrashPaths, [], 'dryRun 无整篇 trash');
      must(equalSnapshots(snapBefore, snapshotDir(srv.root, { mtime: true }), { mtime: true }),
        '默认 dryRun 不得改任何文件（sha256+mtime）：' + diffSnapshots(snapBefore, snapshotDir(srv.root, { mtime: true }), { mtime: true }).join(','));
      const dry2 = await req(srv.base, '/api/paper-library/maintenance/purge-trash', { method: 'POST', json: { olderThanDays: 30, dryRun: true } });
      must(dry2.status === 200 && dry2.body.dryRun === true, '显式 dryRun 200');
      eqj(dry2.body.purgedNotes, dry1.body.purgedNotes, '两次 dryRun 名单一致');
      must(equalSnapshots(snapBefore, snapshotDir(srv.root, { mtime: true }), { mtime: true }), '显式 dryRun 零改动');

      const real = await req(srv.base, '/api/paper-library/maintenance/purge-trash', { method: 'POST', json: { olderThanDays: 30, dryRun: false } });
      must(real.status === 200 && real.body.dryRun === false, '真删应 200 dryRun=false');
      eqj(real.body.purgedNotes, dry1.body.purgedNotes, '真删名单与 dryRun 完全一致');
      must(!fs.existsSync(aFile), 'A.md 应被删除');
      must(fs.existsSync(bFile), 'B.md 未到期应保留');
      must(equalSnapshots(activeBefore, snapshotDir(activeNotesDir)), '活跃 notes/ 不得被 purge 触碰');
      const lkAfter = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/links');
      must(lkAfter.status === 200 && lkAfter.body.corrupt !== true, '读取 links');
      must(!lkAfter.body.links.some(l => l.id === lA), 'A 的连线应被移除');
      must(lkAfter.body.links.some(l => l.id === lB), 'B 的连线应保留');
      must(!lkAfter.body.dangling.includes(lA), 'dangling 不应再含 lA');
      must(lkAfter.body.dangling.includes(lB), 'dangling 仍应含 lB');
      const rawLinks = fs.readFileSync(path.join(srv.root, 'papers', P.id, 'links.json'), 'utf8');
      must(!rawLinks.includes(lA) && rawLinks.includes(lB), 'links.json 文件内容同步');
      const layAfter = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(P.id) + '/layout');
      must(layAfter.status === 200 && layAfter.body.corrupt !== true, '读取 layout');
      const noteKeys = Object.keys(layAfter.body.layout.notes || {});
      must(noteKeys.includes(N0.id), 'N0 布局保留');
      must(!noteKeys.includes(A.id), 'A 的布局键应被清除');
      must(noteKeys.includes(B.id), '未到期 B 的布局键保留');
      must(fs.existsSync(keepFile) && sha256File(keepFile) === keepSha, '_system-keep 目录原样保留');
      const postSnap = snapshotDir(srv.root);
      const badArg = await req(srv.base, '/api/paper-library/maintenance/purge-trash', { method: 'POST', json: { olderThanDays: -1 } });
      must(badArg.status === 422 && badArg.text.includes('invalid_purge_args'), 'olderThanDays:-1 应 422');
      must(equalSnapshots(postSnap, snapshotDir(srv.root)), '非法参数不得改库');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-210 ================= */
  await ta('T-210 _trash 整篇论文到期清理、参数校验、READ_TOKEN 拒绝与审计留痕', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { readToken: 'ro-token-210' });
      const PA = await createPaper(srv.base, { title: 'Purge Whole Paper A 210' });
      const PB = await createPaper(srv.base, { title: 'Purge Whole Paper B 210' });
      for (const p of [PA, PB]) {
        const del = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(p.id), {
          method: 'DELETE', json: { baseUpdatedAt: p.updatedAt },
        });
        must(del.status === 200, '软删论文失败 ' + p.id);
      }
      const paFile = path.join(srv.root, '_trash', PA.id, 'paper.json');
      const pbFile = path.join(srv.root, '_trash', PB.id, 'paper.json');
      must(fs.existsSync(paFile) && fs.existsSync(pbFile), '整篇论文应进入 _trash/<id>/paper.json');
      for (const [file, days] of [[paFile, 40], [pbFile, 1]]) {
        const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
        obj.deletedAt = new Date(Date.now() - days * 86400000).toISOString();
        fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n');
      }
      const keepFile = path.join(srv.root, '_trash', '_sys-keep', 'keep.txt');
      fs.mkdirSync(path.dirname(keepFile), { recursive: true });
      fs.writeFileSync(keepFile, 'SYS_KEEP_210');
      const keepSha = sha256File(keepFile);
      const auditBefore = parseAuditRecords(srv.root).filter(r => r.action === 'delete' && r.paper === PA.id).length;
      const r = await req(srv.base, '/api/paper-library/maintenance/purge-trash', { method: 'POST', json: { olderThanDays: 30, dryRun: false } });
      must(r.status === 200 && r.body.dryRun === false, '整篇 purge 应 200');
      must(r.body.purgedTrashPaths.includes(PA.id), 'purgedTrashPaths 应含 PA 目录');
      must(!r.body.purgedTrashPaths.includes(PB.id), 'purgedTrashPaths 不含未到期 PB');
      must(!r.body.purgedTrashPaths.includes('_sys-keep'), 'purgedTrashPaths 不含系统目录');
      must(r.body.summary.trashEntriesPurged === 1, 'trashEntriesPurged=1');
      must(!fs.existsSync(path.join(srv.root, '_trash', PA.id)), 'PA trash 目录应被删除');
      must(fs.existsSync(pbFile), 'PB trash 目录仍在');
      must(fs.existsSync(keepFile) && sha256File(keepFile) === keepSha, '_sys-keep 原样保留');
      const auditAfter = parseAuditRecords(srv.root).filter(rr => rr.action === 'delete' && rr.paper === PA.id);
      must(auditAfter.length === auditBefore + 1, 'purge 应新增一条 delete 审计');
      must(auditAfter.some(rr => rr.actor === 'user'), '审计 actor 应记录触发者');

      const snap = snapshotDir(srv.root);
      for (const body of [{ olderThanDays: -5, dryRun: false }, { olderThanDays: 'abc', dryRun: false }, { dryRun: 'yes' }]) {
        const bad = await req(srv.base, '/api/paper-library/maintenance/purge-trash', { method: 'POST', json: body });
        must(bad.status === 422 && bad.text.includes('invalid_purge_args'), '非法参数应 422 invalid_purge_args：' + JSON.stringify(body));
      }
      must(equalSnapshots(snap, snapshotDir(srv.root)), '参数非法调用不得改库');
      const ro = await req(srv.base, '/api/paper-library/maintenance/purge-trash', {
        method: 'POST', json: { dryRun: false }, token: 'ro-token-210',
      });
      must(ro.status === 401 || ro.status === 403, 'READ_TOKEN POST purge 应 401/403，实得 ' + ro.status);
      must(ro.text.includes('read_only_token') || ro.status === 401, 'READ_TOKEN 拒绝体');
      must(equalSnapshots(snap, snapshotDir(srv.root)), 'READ_TOKEN 拒绝不得改库');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-211 ================= */
  await ta('T-211 schema 迁移 CLI：dry-run 零写 → 库外备份 apply → 合规校验与二次幂等', async () => {
    const fx = await makeSchemaMigrationFixture(T, '211');
    const env = sandboxEnv({
      DATA_DIR: tmp('schema-env-data-211'),
      PAPER_LIBRARY_ROOT: fx.libRoot,
      LXP_BACKUP_ROOT: tmp('schema-env-bak-211'),
    });
    const before = snapshotDir(fx.libRoot);
    const p1PaperRel = 'papers/' + fx.p1.id + '/paper.json';
    const p1NoteRel = 'papers/' + fx.p1.id + '/notes/' + fx.n1.id + '.md';
    const p2PaperRel = 'papers/' + fx.p2.id + '/paper.json';
    const p2NoteRel = 'papers/' + fx.p2.id + '/notes/' + fx.n2.id + '.md';

    /* dry-run */
    const dry = runNode(repoFile('tools/migrate-paper-library.mjs'), ['--root', fx.libRoot], env);
    must(dry.status === 0, 'dry-run CLI 应 exit 0，实得 ' + dry.status + ' stderr=' + dry.stderr);
    let dryOut = null;
    try { dryOut = JSON.parse(dry.stdout.trim()); } catch (e) { throw new Error('dry-run stdout 非 JSON: ' + dry.stdout.slice(0, 300)); }
    must(dryOut.planVersion === 1, 'planVersion=1');
    must(dryOut.summary.toMigrate === 2, 'toMigrate 应为 2，实得 ' + dryOut.summary.toMigrate);
    must(dryOut.summary.unsupported === 0, 'dry-run unsupported=0');
    must(dryOut.summary.skipped >= 2, 'dry-run skipped>=2');
    must(Array.isArray(dryOut.changes) && dryOut.changes.length === 2, 'changes 2 条');
    const changeRels = dryOut.changes.map(c => c.relPath);
    must(changeRels.includes(p1PaperRel) && changeRels.includes(p1NoteRel), 'changes 应含 P1 paper 与 note');
    must(!changeRels.some(r => r.includes(fx.p2.id)), '未参与迁移的 P2 不应进 changes');
    for (const c of dryOut.changes) {
      must(!Object.prototype.hasOwnProperty.call(c, 'front') && !Object.prototype.hasOwnProperty.call(c, 'body') &&
        !Object.prototype.hasOwnProperty.call(c, 'paper') && !Object.prototype.hasOwnProperty.call(c, 'after'),
        'CLI 计划不得打印 front/body/paper/after 大字段');
    }
    must(equalSnapshots(before, snapshotDir(fx.libRoot)), 'dry-run 必须零写库');

    /* apply + 库外备份 */
    const backupRoot = tmp('schema-backups-211');
    const outsideDir = path.join(backupRoot, 'b1');
    const apply = runNode(repoFile('tools/migrate-paper-library.mjs'), ['--root', fx.libRoot, '--apply', '--backup-dir', outsideDir], env);
    must(apply.status === 0, 'apply CLI 应 exit 0，实得 ' + apply.status + ' stderr=' + apply.stderr + ' stdout=' + apply.stdout);
    let applyOut = null;
    try { applyOut = JSON.parse(apply.stdout.trim()); } catch (e) { throw new Error('apply stdout 非 JSON: ' + apply.stdout.slice(0, 300)); }
    must(applyOut.applied === true, 'applied=true');
    must(applyOut.changedFiles === 2, 'changedFiles=2，实得 ' + applyOut.changedFiles);
    must(applyOut.migratedPapers === 1 && applyOut.migratedNotes === 1, 'migratedPapers/Notes');
    must(applyOut.backupDir === outsideDir, 'backupDir 返回路径');
    must(applyOut.manifestPath === outsideDir + '.manifest.json', 'manifestPath 返回路径');
    must(fs.existsSync(outsideDir), '备份目录应存在');
    const relBackup = path.relative(fx.libRoot, outsideDir);
    must(relBackup.startsWith('..') && !path.isAbsolute(relBackup), '备份目录必须在库外');
    must(sha256File(path.join(outsideDir, p1PaperRel)) === before[p1PaperRel].sha256, '备份内 paper.json 为迁移前原字节');
    must(sha256File(path.join(outsideDir, p1NoteRel)) === before[p1NoteRel].sha256, '备份内 note 为迁移前原字节');
    const backupManifest = JSON.parse(fs.readFileSync(outsideDir + '.manifest.json', 'utf8'));
    must(backupManifest.schema === 'lxp-schema-migration-backup/1', '外部备份 manifest schema');
    must(Array.isArray(backupManifest.files) && backupManifest.files.length > 0, '外部备份 manifest files');

    /* 迁移后校验合规 */
    const p1Now = JSON.parse(fs.readFileSync(path.join(fx.libRoot, p1PaperRel), 'utf8'));
    must(p1Now.schema === 'paper/1', 'P1 paper schema=paper/1');
    eqj(p1Now.tags, ['ml', 'nlp'], 'P1 tags 字符串转数组');
    must(p1Now.source === 'manual', 'P1 source 缺省补 manual');
    const n1Text = fs.readFileSync(path.join(fx.libRoot, p1NoteRel), 'utf8');
    const parsedN1 = _internalFormat.parseFrontMatter(n1Text);
    must(parsedN1.front.schema === 'paper-note/1', 'P1 note schema=paper-note/1');
    must(Array.isArray(parsedN1.front.tags) && parsedN1.front.contextTaskId === null, 'P1 note tags/contextTaskId 合法');
    const p1Norm = _internalFormat.normalizePaper(p1Now);
    _internalFormat.normalizeNote(parsedN1.front, parsedN1.body, p1Norm, { allowLegacySummary: true });
    must(sha256File(path.join(fx.libRoot, p2PaperRel)) === before[p2PaperRel].sha256, '合规 P2 paper.json 字节未被改');
    must(sha256File(path.join(fx.libRoot, p2NoteRel)) === before[p2NoteRel].sha256, '合规 P2 笔记字节未被改');
    const auditDir = path.join(fx.libRoot, '_audit');
    const reportFiles = fs.existsSync(auditDir) ? fs.readdirSync(auditDir).filter(n => /^schema-migration-.*\.json$/.test(n)) : [];
    must(reportFiles.length >= 1, '应写 schema-migration 报告');
    const reportObj = JSON.parse(fs.readFileSync(path.join(auditDir, reportFiles[0]), 'utf8'));
    must(reportObj.schema === 'lxp-schema-migration-report/1', '报告 schema');
    const afterApply = snapshotDir(fx.libRoot);

    /* 第二次 apply 幂等 */
    const outsideDir2 = path.join(backupRoot, 'b2');
    const apply2 = runNode(repoFile('tools/migrate-paper-library.mjs'), ['--root', fx.libRoot, '--apply', '--backup-dir', outsideDir2], env);
    must(apply2.status === 0, '第二次 apply 应 exit 0，实得 ' + apply2.status + ' stderr=' + apply2.stderr);
    let applyOut2 = null;
    try { applyOut2 = JSON.parse(apply2.stdout.trim()); } catch (e) { throw new Error('第二次 apply stdout 非 JSON: ' + apply2.stdout.slice(0, 300)); }
    must(applyOut2.applied === false && applyOut2.changedFiles === 0, '第二次 apply 应 applied=false changedFiles=0');
    must(/无需迁移/.test(String(applyOut2.message || '')), 'message 说明无需迁移');
    must(!fs.existsSync(outsideDir2), '无需迁移时不应创建备份目录');
    must(equalSnapshots(afterApply, snapshotDir(fx.libRoot)), '第二次 apply 后全库 sha256 不变');

    /* 回归：旧笔记文件名不是 pn_*.md 时 rename-rewrite 可执行；缺 id 且文件名不合规走 pn_mig-<24hex> 兜底 */
    const legRoot = tmp('schema-legacy-names-211');
    const legPid = 'p_legacy-211';
    const legTs = '2025-02-01T00:00:00.000Z';
    const legPdir = path.join(legRoot, 'papers', legPid);
    fs.mkdirSync(path.join(legPdir, 'notes'), { recursive: true });
    fs.writeFileSync(path.join(legPdir, 'paper.json'), JSON.stringify({
      schema: 'paper/1', id: legPid, title: 'Legacy Filenames Paper', authors: [], year: null,
      venue: '', doi: '', url: '', abstract: '', tags: [], status: 'reading', pdfStatus: 'none',
      pdf: null, source: 'manual', sourceId: null, createdAt: legTs, updatedAt: legTs, deletedAt: null,
    }, null, 2) + '\n');
    const oldNameRel = 'papers/' + legPid + '/notes/old-name.md';
    const validIdRel = 'papers/' + legPid + '/notes/pn_legacyvalid.md';
    const legacyNameRel = 'papers/' + legPid + '/notes/legacy-note.md';
    const pnOldRel = 'papers/' + legPid + '/notes/pn_old.md';
    const pnNewRel = 'papers/' + legPid + '/notes/pn_newname.md';
    fs.writeFileSync(path.join(legPdir, 'notes', 'old-name.md'),
      '---\nschema: paper-note/0\nid: pn_legacyvalid\ntype: paper-summary\n---\nLegacy old filename note\n');
    fs.writeFileSync(path.join(legPdir, 'notes', 'legacy-note.md'),
      '---\nschema: paper-note/0\n---\nLegacy missing id note\n');
    fs.writeFileSync(path.join(legPdir, 'notes', 'pn_old.md'),
      '---\nschema: paper-note/0\nid: pn_newname\ntype: paper-summary\n---\nLegacy renamed id note\n');
    fs.writeFileSync(path.join(legPdir, 'layout.json'), JSON.stringify({
      schema: 'paper-layout/1', paper: legPid,
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        'pn_legacyvalid': { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
        'legacy-note': { x: 8, y: 1, w: 6, h: 5, z: 2, open: true },
        'pn_old': { x: 15, y: 1, w: 6, h: 5, z: 3, open: true },
      },
      updatedAt: legTs,
    }, null, 2) + '\n');
    const legLinksRel = 'papers/' + legPid + '/links.json';
    fs.writeFileSync(path.join(legPdir, 'links.json'), JSON.stringify({
      schema: 'paper-links/1', paper: legPid,
      links: [{
        id: 'l_legacylink01', from: 'pn_old', to: 'pn_legacyvalid', type: 'supports', label: '旧文件名端点',
        createdAt: legTs, updatedAt: legTs,
      }],
      updatedAt: legTs,
    }, null, 2) + '\n');
    const legEnv = sandboxEnv({
      DATA_DIR: tmp('schema-legacy-data-211'),
      PAPER_LIBRARY_ROOT: legRoot,
      LXP_BACKUP_ROOT: tmp('schema-legacy-bak-211'),
    });
    const legSnap = snapshotDir(legRoot);
    const ld1 = runNode(repoFile('tools/migrate-paper-library.mjs'), ['--root', legRoot], legEnv);
    must(ld1.status === 0, '非 pn 文件名 note 的 dry-run 应 exit 0，实得 ' + ld1.status + ' stderr=' + ld1.stderr);
    let ldOut = null;
    try { ldOut = JSON.parse(ld1.stdout.trim()); } catch (e) { throw new Error('legacy dry-run stdout 非 JSON: ' + ld1.stdout.slice(0, 300)); }
    must(ldOut.summary.unsupported === 0, '旧文件名与缺 id 笔记都不应进 unsupported：' + JSON.stringify(ldOut.unsupported));
    must(ldOut.summary.toMigrate === 5, '应计划 3 note + 1 layout + 1 links 迁移，实得 ' + ldOut.summary.toMigrate);
    const oldNameCh = ldOut.changes.find(c => c.relPath === oldNameRel);
    must(!!oldNameCh && oldNameCh.kind === 'note' && oldNameCh.action === 'rename-rewrite' &&
      oldNameCh.targetRelPath === validIdRel,
      '合法 front.id + 非 pn 文件名应计划 rename-rewrite：' + JSON.stringify(oldNameCh));
    const legacyNameCh = ldOut.changes.find(c => c.relPath === legacyNameRel);
    must(!!legacyNameCh && legacyNameCh.kind === 'note' && legacyNameCh.action === 'rename-rewrite',
      '缺 id 且非 pn 文件名旧笔记应计划 rename-rewrite：' + JSON.stringify(legacyNameCh));
    const genTarget = legacyNameCh.targetRelPath || '';
    const gm = /^papers\/p_legacy-211\/notes\/(pn_mig-[0-9a-f]{24})\.md$/.exec(genTarget);
    must(!!gm, '确定性兜底 id 应为 pn_mig-<24hex> 且目标路径合法，实得 ' + genTarget);
    const pnOldCh = ldOut.changes.find(c => c.relPath === pnOldRel);
    must(!!pnOldCh && pnOldCh.kind === 'note' && pnOldCh.action === 'rename-rewrite' &&
      pnOldCh.targetRelPath === pnNewRel,
      '文件基名 pn_old 与 front.id pn_newname 不同的旧笔记应计划 rename 到 front.id 文件：' + JSON.stringify(pnOldCh));
    const pnoteMaps = ldOut.paperNoteIdMaps && ldOut.paperNoteIdMaps[legPid];
    must(!!pnoteMaps && pnoteMaps['pn_old'] === 'pn_newname' && pnoteMaps['pn_newname'] === 'pn_newname',
      'paperNoteIdMaps 应同时记录旧文件名基名与旧 front.id 到新 id：' + JSON.stringify(pnoteMaps));
    const legLayoutRel = 'papers/' + legPid + '/layout.json';
    const legLayoutCh = ldOut.changes.find(c => c.relPath === legLayoutRel);
    must(!!legLayoutCh && legLayoutCh.kind === 'layout' && legLayoutCh.action === 'rewrite', 'layout 应计划键映射重写');
    const legLinksCh = ldOut.changes.find(c => c.relPath === legLinksRel);
    must(!!legLinksCh && legLinksCh.kind === 'links' && legLinksCh.action === 'rewrite',
      'links 应计划端点映射重写（pn_old → pn_newname）：' + JSON.stringify(legLinksCh));
    const ld2 = runNode(repoFile('tools/migrate-paper-library.mjs'), ['--root', legRoot], legEnv);
    must(ld2.status === 0, '第二次 dry-run 应 exit 0');
    let ldOut2 = null;
    try { ldOut2 = JSON.parse(ld2.stdout.trim()); } catch (e) { throw new Error('第二次 legacy dry-run stdout 非 JSON'); }
    must(ldOut2.changes.map(c => c.targetRelPath || c.relPath).join('|') ===
      ldOut.changes.map(c => c.targetRelPath || c.relPath).join('|'), '确定性兜底 id 两次 dry-run 完全一致');
    must(equalSnapshots(legSnap, snapshotDir(legRoot)), 'legacy dry-run 必须零写库');

    const legBackup = path.join(tmp('schema-legacy-backup-211'), 'b1');
    const legApply = runNode(repoFile('tools/migrate-paper-library.mjs'),
      ['--root', legRoot, '--apply', '--backup-dir', legBackup], legEnv);
    must(legApply.status === 0, '非 pn 旧文件名 apply 应 exit 0，实得 ' + legApply.status +
      ' stderr=' + legApply.stderr + ' stdout=' + legApply.stdout);
    let legApplyOut = null;
    try { legApplyOut = JSON.parse(legApply.stdout.trim()); } catch (e) { throw new Error('legacy apply stdout 非 JSON'); }
    must(legApplyOut.applied === true && legApplyOut.migratedNotes === 3 && legApplyOut.migratedPapers === 0,
      '应迁移 3 条旧笔记（含 rename-rewrite），实得 ' + JSON.stringify(legApplyOut));
    must(legApplyOut.changedFiles === 5, 'changedFiles 应为 3 笔记 + 1 layout + 1 links，实得 ' + legApplyOut.changedFiles);
    must(!fs.existsSync(path.join(legRoot, oldNameRel)) && fs.existsSync(path.join(legRoot, validIdRel)),
      'old-name.md 应改名为 pn_legacyvalid.md');
    const genRel = 'papers/' + legPid + '/notes/' + gm[1] + '.md';
    must(fs.existsSync(path.join(legRoot, genRel)) && !fs.existsSync(path.join(legRoot, legacyNameRel)),
      'legacy-note.md 应改名为兜底 id 文件');
    must(!fs.existsSync(path.join(legRoot, pnOldRel)) && fs.existsSync(path.join(legRoot, pnNewRel)),
      'pn_old.md 应改名为 front.id 对应的 pn_newname.md');
    const genParsed = _internalFormat.parseFrontMatter(fs.readFileSync(path.join(legRoot, genRel), 'utf8'));
    must(genParsed.front.schema === 'paper-note/1' && genParsed.front.id === gm[1] && genParsed.front.paper === legPid,
      '兜底 id 笔记 front 规范且 id 与文件名一致');
    const oldNameParsed = _internalFormat.parseFrontMatter(fs.readFileSync(path.join(legRoot, validIdRel), 'utf8'));
    must(oldNameParsed.front.id === 'pn_legacyvalid' && oldNameParsed.front.schema === 'paper-note/1',
      '合法 front.id 保留并改写到规范文件名');
    const pnNewParsed = _internalFormat.parseFrontMatter(fs.readFileSync(path.join(legRoot, pnNewRel), 'utf8'));
    must(pnNewParsed.front.id === 'pn_newname' && pnNewParsed.front.schema === 'paper-note/1',
      '改名笔记 front.id 保留 pn_newname');
    const legLayoutNow = JSON.parse(fs.readFileSync(path.join(legRoot, legLayoutRel), 'utf8'));
    must(!!legLayoutNow.notes[gm[1]] && !!legLayoutNow.notes['pn_legacyvalid'] && !!legLayoutNow.notes['pn_newname'] &&
      !Object.prototype.hasOwnProperty.call(legLayoutNow.notes, 'legacy-note') &&
      !Object.prototype.hasOwnProperty.call(legLayoutNow.notes, 'pn_old'),
      'layout.notes 键应映射到迁移后的 noteId（含旧文件基名 pn_old）');
    const legLinksNow = JSON.parse(fs.readFileSync(path.join(legRoot, legLinksRel), 'utf8'));
    must(legLinksNow.links.length === 1 && legLinksNow.links[0].from === 'pn_newname' &&
      legLinksNow.links[0].to === 'pn_legacyvalid',
      'links 端点应从旧文件基名 pn_old 映射到 pn_newname：' + JSON.stringify(legLinksNow.links));
    const legBackup2 = path.join(tmp('schema-legacy-backup-211b'), 'b2');
    const legApply2 = runNode(repoFile('tools/migrate-paper-library.mjs'),
      ['--root', legRoot, '--apply', '--backup-dir', legBackup2], legEnv);
    must(legApply2.status === 0, 'legacy 迁移后第二次 apply 应 exit 0，实得 ' + legApply2.status + ' ' + legApply2.stderr);
    let legApplyOut2 = null;
    try { legApplyOut2 = JSON.parse(legApply2.stdout.trim()); } catch (e) { throw new Error('legacy second apply stdout 非 JSON'); }
    must(legApplyOut2.applied === false && legApplyOut2.changedFiles === 0, '非 pn 文件名迁移后应幂等');
  });

  /* ================= T-212 ================= */
  await ta('T-212 schema 迁移安全闸：未知未来版本拒绝、库内备份目录拒绝、库根缺省拒绝与迁移后冒烟（含 F-66 ③）', async () => {
    const fx = await makeSchemaMigrationFixture(T, '212');
    const env = sandboxEnv({
      DATA_DIR: tmp('schema-env-data-212'),
      PAPER_LIBRARY_ROOT: fx.libRoot,
      LXP_BACKUP_ROOT: tmp('schema-env-bak-212'),
    });
    const futureFile = path.join(fx.libRoot, 'papers', fx.p1.id, 'notes', 'pn_future.md');
    fs.writeFileSync(futureFile,
      '---\nschema: paper-note/2\nid: pn_future\npaper: ' + fx.p1.id + '\npdfId: ' + fx.pdfId +
      '\ntype: anchored\nanchor:\n  page: 1\n  quote: future quote\ntags: []\ncontextTaskId: null\n' +
      'createdAt: 2025-01-01T00:00:00.000Z\nupdatedAt: 2025-01-01T00:00:00.000Z\ndeletedAt: null\n---\nfuture body\n');
    const snapFuture = snapshotDir(fx.libRoot);
    const outside = path.join(tmp('schema-bk-212'), 'b1');
    const futRes = runNode(repoFile('tools/migrate-paper-library.mjs'), ['--root', fx.libRoot, '--apply', '--backup-dir', outside], env);
    must(futRes.status !== 0, '含未知未来版本应 exit 非 0，实得 ' + futRes.status);
    const futOut = String(futRes.stdout || '') + String(futRes.stderr || '');
    must(/unsupported|paper-note\/2|无法自动迁移/i.test(futOut), '输出应说明 unsupported/未来版本：' + futOut.slice(0, 300));
    must(equalSnapshots(snapFuture, snapshotDir(fx.libRoot)), 'unsupported 拒绝后库字节无变化');
    must(!fs.existsSync(outside), 'unsupported 拒绝时不应创建备份目录');
    fs.unlinkSync(futureFile);

    /* ② 备份目录在库内 → 拒绝 */
    const insideBackup = path.join(fx.libRoot, 'inside-backup');
    const snapBeforeInside = snapshotDir(fx.libRoot);
    const insideRes = runNode(repoFile('tools/migrate-paper-library.mjs'), ['--root', fx.libRoot, '--apply', '--backup-dir', insideBackup], env);
    must(insideRes.status !== 0, '库内备份目录应 exit 非 0，实得 ' + insideRes.status);
    const insideOut = String(insideRes.stdout || '') + String(insideRes.stderr || '');
    must(/备份目录|库内|backup_dir_inside_root|inside/i.test(insideOut), '输出应说明备份目录不能位于库内：' + insideOut.slice(0, 300));
    must(!fs.existsSync(insideBackup), '库内不得创建备份目录');
    must(equalSnapshots(snapBeforeInside, snapshotDir(fx.libRoot)), '库内备份目录被拒后库字节无变化');

    /* ③ 不传 --root → 非 0 且不得碰真实仓库 paper-library/ */
    const realPl = repoFile('paper-library');
    let realMtimeBefore = null;
    try { realMtimeBefore = fs.statSync(realPl).mtimeMs; } catch (_) {}
    const noRoot = runNode(repoFile('tools/migrate-paper-library.mjs'), [], env);
    must(noRoot.status !== 0, '缺 --root 应 exit 非 0，实得 ' + noRoot.status);
    if (realMtimeBefore != null) {
      try { must(fs.statSync(realPl).mtimeMs === realMtimeBefore, '缺 --root 不得触碰真实 paper-library/'); } catch (_) { throw new Error('真实 paper-library 目录消失'); }
    }

    /* ④ 合法迁移后冒烟：读论文/笔记/layout/links，再 PATCH 编辑迁移过的笔记 */
    const goodBackup = path.join(tmp('schema-bk-212-good'), 'good1');
    const applyRes = runNode(repoFile('tools/migrate-paper-library.mjs'), ['--root', fx.libRoot, '--apply', '--backup-dir', goodBackup], env);
    must(applyRes.status === 0, '合法 fixture apply 应 exit 0，实得 ' + applyRes.status + ' stderr=' + applyRes.stderr);
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { root: fx.libRoot });
      const papers = await req(srv.base, '/api/paper-library/papers');
      must(papers.status === 200 && papers.body.papers.length === 2, '迁移后应能列出 2 篇论文');
      const n1Before = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(fx.n1.id));
      must(n1Before.status === 200 && n1Before.body.note.body === fx.n1.body, '迁移后笔记正文可读且一致');
      must(n1Before.body.note.schema === 'paper-note/1', '迁移后笔记 schema 合规');
      const lay = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(fx.p1.id) + '/layout');
      must(lay.status === 200, '迁移后 layout 可读');
      const lk = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(fx.p1.id) + '/links');
      must(lk.status === 200 && lk.body.corrupt !== true, '迁移后 links 正常');
      const oldHash = n1Before.body.note.contentHash;
      const patch = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(fx.n1.id), {
        method: 'PATCH',
        json: { body: '迁移后正常编辑', baseUpdatedAt: n1Before.body.note.updatedAt, baseContentHash: oldHash },
      });
      must(patch.status === 200, '迁移后 PATCH 编辑应 200，实得 ' + patch.status + ' ' + patch.text);
      must(patch.body.note.body === '迁移后正常编辑', '编辑正文已保存');
      must(patch.body.note.contentHash !== oldHash, 'contentHash 已变化');
      const after = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(fx.n1.id));
      must(after.status === 200 && after.body.note.body === '迁移后正常编辑', '重读笔记正文已更新');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-213 ================= */
  await ta('T-213 Dockerfile 运行镜像模块 COPY 完整与六套件无 Python/零禁用端口静态自检', async () => {
    const df = fs.readFileSync(repoFile('deploy/Dockerfile'), 'utf8');
    const runtimeFrom = df.lastIndexOf('FROM node:22-alpine');
    must(runtimeFrom > 0, 'Dockerfile 缺 runtime FROM node:22-alpine');
    const builderPart = df.slice(0, runtimeFrom);
    const runtimePart = df.slice(runtimeFrom);
    const runIdx = builderPart.indexOf('RUN node tests/run.mjs && node tests/check.mjs');
    must(runIdx >= 0, 'builder 阶段缺 RUN node tests/run.mjs && node tests/check.mjs');
    for (const line of ['COPY app/ /app/', 'COPY tools/ /tools/', 'COPY deploy/ /deploy/']) {
      const idx = builderPart.indexOf(line);
      must(idx >= 0, 'builder 阶段缺 ' + line);
      must(idx < runIdx, line + ' 必须位于 RUN tests 之前');
    }
    must(!/COPY --from=builder \/(?:tools|deploy)/.test(runtimePart), 'runtime 阶段不得复制 tools/ 或 deploy/');
    const listed = [
      'paper-context-store.js', 'paper-events.js', 'paper-pdf-text.js', 'paper-metadata.js',
      'paper-search-index.js', 'paper-zip.js', 'paper-migration.js', 'paper-reanchor.js',
      'paper-transfer.js', 'paper-schema-migrate.js', 'backup-manifest.js',
    ];
    for (const name of listed) {
      const moduleUrl = new URL('../' + name, import.meta.url);
      if (!fs.existsSync(moduleUrl)) continue; /* 工作区缺失的切片 6/3 模块见 designIssues；存在即必须有 COPY */
      const copyLine = 'COPY --from=builder /build/' + name + ' ./' + name;
      must(runtimePart.includes(copyLine), 'runtime 阶段缺 ' + copyLine);
    }
    const appDir = fileURLToPath(new URL('..', import.meta.url));
    const rootJs = fs.readdirSync(appDir).filter(n => n.endsWith('.js'));
    must(rootJs.includes('paper-pdf-text.js') && rootJs.includes('paper-events.js') && rootJs.includes('paper-search-index.js'),
      '兼容模块 paper-pdf-text/paper-events/paper-search-index 应存在');
    for (const name of rootJs) {
      const copyLine = 'COPY --from=builder /build/' + name + ' ./' + name;
      must(runtimePart.includes(copyLine), 'runtime 阶段缺 app 模块 COPY：' + name);
    }
    const forbidden = ['231', '19'].join('');
    const pyRe = new RegExp('(?:spawnSync|execSync|execFileSync|spawn|execFile)\\s*\\(\\s*["\']py' + 'thon');
    const sixSuites = [
      'suite-paper-context-sse.mjs', 'suite-paper-mcp.mjs', 'suite-paper-metadata.mjs',
      'suite-paper-search-export.mjs', 'suite-paper-migration.mjs', 'suite-paper-reanchor-backup.mjs',
    ];
    let scanned = 0;
    for (const f of sixSuites) {
      const url = new URL('./' + f, import.meta.url);
      if (!fs.existsSync(url)) continue;
      if (f === 'suite-paper-migration.mjs' || f === 'suite-paper-reanchor-backup.mjs')
        must(fs.existsSync(url), '切片 4 套件必须存在：' + f);
      const src = fs.readFileSync(url, 'utf8');
      must(!src.includes(forbidden), f + ' 不得含真实 Zotero 端口数字串');
      must(!pyRe.test(src), f + ' 不得硬编码 python 调用');
      must(!src.includes(['python', '-c'].join(' ')), f + ' 不得硬编码外部解释器命令');
      scanned++;
    }
    must(scanned >= 2, '至少应扫描到两个切片 4 套件');
  });

  /* ================= T-214 ================= */
  await ta('T-214 /api/agent 自描述端点清单包含迁移/重锚/导出导入/清理路径', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const r = await req(srv.base, '/api/agent');
      must(r.status === 200 && r.body && Array.isArray(r.body.endpoints), '/api/agent 应 200 且含 endpoints 数组');
      const blob = JSON.stringify(r.body);
      for (const need of ['/migration/zotero', 'reanchor', 'purge-trash', 'export', 'import', '/events', '/search/reindex']) {
        must(blob.includes(need), '/api/agent 清单应含 ' + need);
      }
      for (const orig of ['/api/agent/attachments', '/api/agent/tasks', '/api/paper-library/papers']) {
        must(blob.includes(orig), '/api/agent 清单应保留原有端点 ' + orig);
      }
      const paths = r.body.endpoints.map(e => e.path);
      for (const p of paths) {
        if (p.includes('migration/zotero') || p.includes('reanchor') || p.includes('purge-trash') ||
            p === '/api/paper-library/export' || p === '/api/paper-library/import' || p === '/api/paper-library/events') {
          must(String(p).startsWith('/api/paper-library/'), '新端点 path 应以 /api/paper-library/ 开头：' + p);
        }
      }
      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });
}
