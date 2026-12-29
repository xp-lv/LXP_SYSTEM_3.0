/* 切片 4 测试套件（一）：Zotero 只读迁移 T-185 至 T-192。
   隔离铁律：只连接测试内 http.createServer 监听 127.0.0.1 随机端口的假 Zotero；
   本文件源码不出现真实 Zotero 端口数字串；所有写入路径在 T.tmp() / os.tmpdir() 下。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  startIsolatedServer,
  startFakeZotero,
  freeClosedPort,
  snapshotDir,
  equalSnapshots,
  diffSnapshots,
  makeTestPdf,
  waitFor,
} from './helpers-paper-mig.mjs';
import {
  extractZoteroFields,
  collectZoteroItems,
} from '../paper-migration.js';

function must(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eqj(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((msg || '') + ' 期望 ' + sb + ' 实得 ' + sa);
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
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
function dirNames(p) {
  try {
    return fs.readdirSync(p, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
  } catch (_) { return []; }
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
function zoteroArticle(key, extra) {
  return Object.assign({
    key,
    itemType: 'journalArticle',
    title: 'Item ' + key,
    date: '2020',
  }, extra || {});
}
function pdfChild(key, filename) {
  return { key, itemType: 'attachment', contentType: 'application/pdf', filename: filename || (key + '.pdf') };
}

export async function run(T) {
  const ta = T.ta;
  const tmp = T.tmp;
  const eq = T.eq;

  /* ================= T-185 ================= */
  await ta('T-185 Zotero Local API 只读采集分页、顶层 note 忽略与非 GET 零发生（含 F-56）', async () => {
    let fake = null, srv = null;
    try {
      const items = [];
      for (let i = 0; i < 100; i++) {
        if (i < 2) items.push({ key: 'TOPNOTE_' + i, itemType: 'note', note: 'top level note ' + i });
        else items.push(zoteroArticle('TOPITEM_' + String(i).padStart(3, '0'), { title: 'Top Item ' + i, date: '2020' }));
      }
      for (let i = 0; i < 5; i++) items.push(zoteroArticle('TOPITEM_' + String(100 + i).padStart(3, '0'), { title: 'Top Item ' + (100 + i), date: '2021' }));
      must(items.length === 105, '夹具应为 105 条顶层条目');
      fake = await startFakeZotero(function (reqObj, url) {
        if (url.pathname === '/api/users/0/items/top') {
          const start = Number(url.searchParams.get('start') || 0);
          const limit = Number(url.searchParams.get('limit') || 100);
          return { status: 200, body: items.slice(start, start + limit) };
        }
        if (/^\/api\/users\/0\/items\/[^/]+\/children$/.test(url.pathname))
          return { status: 200, body: [] };
        return { status: 404, body: { error: 'not found' } };
      });
      srv = await startIsolatedServer(T);
      const before = snapshotDir(srv.root);
      const r = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST',
        json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: true },
      });
      must(r.status === 200, '迁移 dryRun 应 200，实得 ' + r.status + ' ' + r.text);
      must(r.body && r.body.ok === true, '响应 ok 应为 true');
      must(r.body.dryRun === true && r.body.report && r.body.report.dryRun === true, 'dryRun 透传');
      must(r.body.report.stats.totalItems === 103, '有效候选应为 103，实得 ' + r.body.report.stats.totalItems);
      must(r.body.report.stats.wouldCreate === 103, 'wouldCreate 应为 103');
      must(r.body.report.items.length === 103, 'items 长度应为 103');
      const fakeTop = fake.requests.filter(x => x.path === '/api/users/0/items/top');
      must(fakeTop.length === 2, 'items/top 应请求 2 次，实得 ' + fakeTop.length);
      const starts = fakeTop.map(x => new URL(x.url, 'http://127.0.0.1').searchParams.get('start')).sort();
      eqj(starts, ['0', '100'], '两次分页 start');
      must(fake.requests.every(x => x.method === 'GET'), '发往假 Zotero 的请求必须全部为 GET');
      must(fake.nonGet.length === 0, '不得出现非 GET 请求');
      const after = snapshotDir(srv.root);
      must(equalSnapshots(before, after), 'dryRun:true 不得落库：' + diffSnapshots(before, after).join(','));
      must(dirNames(path.join(srv.root, 'papers')).length === 0, 'papers/ 下应 0 篇论文');
    } finally {
      try { if (fake) await fake.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-186 ================= */
  await ta('T-186 Zotero 字段映射三形态与 D-27 忽略子笔记批注（含 F-57）', async () => {
    let fake = null, srv = null;
    try {
      const pdfBuf = makeTestPdf(['Zotero migration page one', 'Second page'], { marker: 'zotero-map' });
      const childMap = {
        ABCD1234: [
          pdfChild('ATT00001', 'paper.pdf'),
          { key: 'NOTE0001', itemType: 'note', note: 'ZOTERO_CHILD_NOTE_SECRET child note text' },
          { key: 'ANNO0001', itemType: 'annotation', annotationText: 'ZOTERO_ANNOTATION_SECRET annotation text' },
          { key: 'ATT00002', itemType: 'attachment', contentType: 'text/html', filename: 'snapshot.html' },
        ],
      };
      fake = await startFakeZotero(function (reqObj, url) {
        if (url.pathname === '/api/users/0/items/top') {
          return {
            status: 200,
            body: [{
              key: 'ABCD1234',
              itemType: 'journalArticle',
              title: 'Deep Things',
              creators: [{ firstName: 'A', lastName: 'One' }, { name: 'Group' }],
              date: 'March 2018',
              publicationTitle: 'Nature',
              DOI: '10.1234/AB.C',
              url: 'https://example.org/deep',
              abstractNote: 'An abstract about deep things',
              tags: [{ tag: 'x' }, { tag: 'x' }],
              dateAdded: '2024-01-02 03:04:05',
            }],
          };
        }
        let m = /^\/api\/users\/0\/items\/([^/]+)\/children$/.exec(url.pathname);
        if (m) return { status: 200, body: childMap[m[1]] || [] };
        m = /^\/api\/users\/0\/items\/([^/]+)\/file$/.exec(url.pathname);
        if (m && m[1] === 'ATT00001') return { status: 200, body: pdfBuf, headers: { 'Content-Type': 'application/pdf' } };
        return { status: 404, body: { error: 'not found' } };
      });
      srv = await startIsolatedServer(T);
      const r = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST',
        json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false },
      });
      must(r.status === 200, '迁移应 200，实得 ' + r.status + ' ' + r.text);
      must(r.body.report.stats.created === 1, '应新建 1 篇');
      must(r.body.report.stats.linkedPdfs === 1, '应挂载 1 个 PDF');
      must(r.body.report.stats.ignoredChildren === 3, 'ignoredChildren 应为 3，实得 ' + r.body.report.stats.ignoredChildren);
      must(fake.requests.every(x => x.method === 'GET'), '全部请求为 GET');
      const list = await req(srv.base, '/api/paper-library/papers');
      must(list.status === 200 && list.body.papers.length === 1, '库内应 1 篇论文');
      const pid = list.body.papers[0].id;
      const detail = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(pid));
      const paper = detail.body.paper;
      must(paper.title === 'Deep Things', 'title 映射');
      eqj(paper.authors, ['A One', 'Group'], 'authors 映射');
      must(paper.year === 2018, 'year 提取 2018，实得 ' + paper.year);
      must(paper.venue === 'Nature', 'venue 映射');
      must(paper.doi === '10.1234/ab.c', 'doi 规范化小写，实得 ' + paper.doi);
      eqj(paper.tags, ['x'], 'tags 去重');
      must(paper.source === 'zotero', 'source=zotero');
      must(paper.sourceId === 'zotero:ABCD1234', 'sourceId=zotero:key');
      must(paper.pdfStatus === 'ready', 'PDF ready');
      must(paper.pdf && paper.pdf.id === 'sha256:' + sha256(pdfBuf), 'PDF sha 匹配');
      must(paper.pdf.pages === 2, 'PDF 2 页');
      const notes = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(pid) + '/notes');
      must(notes.status === 200 && notes.body.notes.length === 0, '迁移不得生成子笔记/批注');
      const allFiles = walkFiles(path.join(srv.root, 'papers'));
      for (const f of allFiles) {
        if (!/\.md$/.test(f)) continue;
        const txt = fs.readFileSync(f, 'utf8');
        must(!txt.includes('ZOTERO_CHILD_NOTE_SECRET') && !txt.includes('ZOTERO_ANNOTATION_SECRET'),
          '笔记文件不得含子笔记/批注秘密串');
      }

      /* ② CSL-JSON 与 BBT JSON 输入形态 */
      const cslRaw = {
        id: 'csl-item-1',
        type: 'article-journal',
        title: 'CSL Title Here',
        author: [{ family: 'Smith', given: 'Jane' }, { literal: 'CSL Group' }],
        DOI: '10.5555/ABC.D',
        issued: { 'date-parts': [[2021, 5]] },
        'container-title': 'Journal of CSL',
        abstract: 'CSL abstract',
        URL: 'https://example.org/csl',
        tags: ['alpha', 'beta'],
      };
      const csl = extractZoteroFields(cslRaw);
      must(csl.zoteroKey === 'csl-item-1', 'CSL key');
      must(csl.title === 'CSL Title Here', 'CSL title');
      eqj(csl.authors, ['Smith Jane', 'CSL Group'], 'CSL authors');
      must(csl.year === 2021, 'CSL year');
      must(csl.doi === '10.5555/abc.d', 'CSL doi 规范化');
      must(csl.venue === 'Journal of CSL', 'CSL venue');
      must(csl.url === 'https://example.org/csl', 'CSL url');
      eqj(csl.tags, ['alpha', 'beta'], 'CSL tags');
      const csl2 = extractZoteroFields(cslRaw);
      must(csl2.zoteroKey === csl.zoteroKey, 'CSL zoteroKey 稳定');
      const bbtRaw = {
        key: 'BBTKEY01',
        itemType: 'conferencePaper',
        title: 'BBT Title Here',
        creators: [{ firstName: 'B', lastName: 'Two' }, { name: 'BBT Group' }],
        date: '2019-06',
        DOI: '10.9999/BBT.X',
        publicationTitle: 'Proc of BBT',
      };
      const bbt = extractZoteroFields(bbtRaw);
      must(bbt.zoteroKey === 'BBTKEY01', 'BBT key');
      must(bbt.title === 'BBT Title Here', 'BBT title');
      eqj(bbt.authors, ['B Two', 'BBT Group'], 'BBT authors');
      must(bbt.year === 2019, 'BBT year');
      must(bbt.doi === '10.9999/bbt.x', 'BBT doi');
      must(bbt.venue === 'Proc of BBT', 'BBT venue');
      must(extractZoteroFields(bbtRaw).zoteroKey === bbt.zoteroKey, 'BBT zoteroKey 稳定');
      const anon = { title: 'No Key', itemType: 'journalArticle' };
      must(/^csl_[0-9a-f]{12}$/.test(extractZoteroFields(anon).zoteroKey), '缺 key 时稳定 hash 兜底');
      must(extractZoteroFields(anon).zoteroKey === extractZoteroFields(anon).zoteroKey, '兜底 key 可重复');
      const col = await collectZoteroItems({ type: 'inline', items: [bbtRaw, { key: 'N1', itemType: 'note', note: 'x' }] });
      must(col.items.length === 1 && col.ignoredTopLevel === 1, 'inline 顶层 note 被忽略');
      must(col.items[0].zoteroKey === 'BBTKEY01', 'inline 字段映射');
    } finally {
      try { if (fake) await fake.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-187 ================= */
  await ta('T-187 迁移幂等重跑与三级命中顺序（含 F-59、F-60）', async () => {
    /* 主场景：sourceId → doi → pdfSha256 */
    let fake = null, srv = null;
    try {
      const P1 = makeTestPdf(1, { marker: 'F187-P1' });
      const P2 = makeTestPdf(1, { marker: 'F187-P2' });
      const items = [
        zoteroArticle('K1', { title: 'K1 Title' }),
        zoteroArticle('K2', { title: 'K2 Title', DOI: '10.1000/a' }),
        zoteroArticle('K3', { title: 'K3 Title', DOI: '10.1000/b' }),
      ];
      const childMap = { K1: [pdfChild('A1')], K2: [pdfChild('A2')], K3: [pdfChild('A3')] };
      const fileMap = { A1: P1, A2: P2, A3: P1 };
      fake = await startFakeZotero(function (reqObj, url) {
        if (url.pathname === '/api/users/0/items/top') return { status: 200, body: items };
        let m = /^\/api\/users\/0\/items\/([^/]+)\/children$/.exec(url.pathname);
        if (m) return { status: 200, body: childMap[m[1]] || [] };
        m = /^\/api\/users\/0\/items\/([^/]+)\/file$/.exec(url.pathname);
        if (m && fileMap[m[1]]) return { status: 200, body: fileMap[m[1]], headers: { 'Content-Type': 'application/pdf' } };
        return { status: 404, body: { error: 'nf' } };
      });
      srv = await startIsolatedServer(T);
      const hp = await req(srv.base, '/api/paper-library/papers', {
        method: 'POST', json: { title: '手工保留标题', doi: '10.1000/a' },
      });
      must(hp.status === 201, '创建手工论文应 201');
      const H = hp.body.paper;
      const r1 = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false },
      });
      must(r1.status === 200, '第一次迁移应 200，实得 ' + r1.status + ' ' + r1.text);
      const rep1 = r1.body.report;
      must(rep1.stats.created === 1, '第一次应只新建 1 篇（K1），实得 ' + rep1.stats.created);
      must(rep1.stats.skippedExisting === 2, '第一次应命中 2 条，实得 ' + rep1.stats.skippedExisting);
      must(rep1.stats.matchedByDoi === 1, '应有 1 条按 doi 命中');
      must(rep1.stats.matchedByPdfSha === 1, '应有 1 条按 pdfSha256 命中');
      const byKey = Object.fromEntries(rep1.items.map(it => [it.zoteroKey, it]));
      must(byKey.K1.action === 'created', 'K1 created');
      must(byKey.K2.action === 'skippedExisting' && byKey.K2.matchedBy === 'doi' && byKey.K2.paperId === H.id,
        'K2 按 doi 命中 H');
      must(byKey.K3.action === 'skippedExisting' && byKey.K3.matchedBy === 'pdfSha256' && byKey.K3.paperId === byKey.K1.paperId,
        'K3 按 PDF sha 命中 K1');
      const list1 = await req(srv.base, '/api/paper-library/papers');
      must(list1.body.papers.length === 2, '库内共 2 篇论文（H + K1）');
      const h1 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(H.id));
      must(h1.body.paper.title === '手工保留标题', '命中不改用户标题');
      must(h1.body.paper.pdfStatus === 'ready' && h1.body.paper.pdf.id === 'sha256:' + sha256(P2),
        '命中 H 只补挂缺失 PDF P2');
      const snapPapers1 = snapshotDir(path.join(srv.root, 'papers'));
      const snapPdfs1 = snapshotDir(path.join(srv.root, 'pdfs'));
      const r2 = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false },
      });
      must(r2.status === 200, '第二次迁移应 200');
      must(r2.body.report.stats.created === 0, '重跑 created 应为 0');
      must(r2.body.report.stats.skippedExisting === 3, '重跑全部命中');
      must(r2.body.report.items.every(it => it.action === 'skippedExisting'), '重跑全部 skippedExisting');
      const snapPapers2 = snapshotDir(path.join(srv.root, 'papers'));
      const snapPdfs2 = snapshotDir(path.join(srv.root, 'pdfs'));
      must(equalSnapshots(snapPapers1, snapPapers2), '重跑后 papers 全文件 sha256 不变：' + diffSnapshots(snapPapers1, snapPapers2).join(','));
      must(equalSnapshots(snapPdfs1, snapPdfs2), '重跑后 pdfs 不变');
    } finally {
      try { if (fake) await fake.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
      fake = null; srv = null;
    }

    /* F-59：混合部分失败（B 的 /file 先 500，修复后重跑补传） */
    try {
      const PA = makeTestPdf(1, { marker: 'F59-A' });
      const PB = makeTestPdf(1, { marker: 'F59-B' });
      const PC = makeTestPdf(1, { marker: 'F59-C' });
      let bFail = true;
      const items = [zoteroArticle('F59A'), zoteroArticle('F59B'), zoteroArticle('F59C')];
      const childMap = { F59A: [pdfChild('A9')], F59B: [pdfChild('B9')], F59C: [pdfChild('C9')] };
      const fileMap = { A9: PA, C9: PC };
      fake = await startFakeZotero(function (reqObj, url) {
        if (url.pathname === '/api/users/0/items/top') return { status: 200, body: items };
        let m = /^\/api\/users\/0\/items\/([^/]+)\/children$/.exec(url.pathname);
        if (m) return { status: 200, body: childMap[m[1]] || [] };
        m = /^\/api\/users\/0\/items\/([^/]+)\/file$/.exec(url.pathname);
        if (m && m[1] === 'B9') {
          if (bFail) return { status: 500, body: { error: 'injected file failure' } };
          return { status: 200, body: PB, headers: { 'Content-Type': 'application/pdf' } };
        }
        if (m && fileMap[m[1]]) return { status: 200, body: fileMap[m[1]], headers: { 'Content-Type': 'application/pdf' } };
        return { status: 404, body: { error: 'nf' } };
      });
      srv = await startIsolatedServer(T);
      const r1 = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false },
      });
      must(r1.status === 200, '部分失败迁移整体仍应 200');
      const rep1 = r1.body.report;
      must(rep1.status === 'done', '批次 status 应为 done');
      must(rep1.stats.created === 3, '三条元数据都应保留（created=3），实得 ' + rep1.stats.created);
      must(rep1.stats.pdfFailed >= 1, 'pdfFailed 至少 1');
      const b1 = rep1.items.find(it => it.zoteroKey === 'F59B');
      must(b1 && b1.action === 'created', 'B 元数据保留为 created');
      must(!b1.pdfAttached && typeof b1.pdfError === 'string' && b1.pdfError.length > 0, 'B 应记录 pdfError 且未标 attached');
      bFail = false;
      const r2 = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false },
      });
      must(r2.status === 200);
      must(r2.body.report.stats.created === 0, '第二次 created=0');
      const b2 = r2.body.report.items.find(it => it.zoteroKey === 'F59B');
      must(b2 && b2.action === 'skippedExisting' && b2.pdfAttached === true, 'B 第二次补传 PDF 成功');
      const list = await req(srv.base, '/api/paper-library/papers');
      must(list.body.papers.length === 3, '总论文数仍为 3');
      const bPaper = (await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(b2.paperId))).body.paper;
      must(bPaper.pdfStatus === 'ready' && bPaper.pdf.id === 'sha256:' + sha256(PB), 'B 补挂 PDF 正确');
      must(fake.nonGet.length === 0, 'F-59 全程无写方法');
    } finally {
      try { if (fake) await fake.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
      fake = null; srv = null;
    }

    /* F-60：多 PDF 只取首个与同 DOI 命中不改用户标题/原 PDF */
    try {
      const pA1 = makeTestPdf(1, { marker: 'F60-A1' });
      const pA2 = makeTestPdf(1, { marker: 'F60-A2' });
      const pB = makeTestPdf(1, { marker: 'F60-B' });
      const pM = makeTestPdf(1, { marker: 'F60-M-USER' });
      const items = [
        zoteroArticle('F60A', { title: 'A Multi PDF', DOI: '10.6000/a' }),
        zoteroArticle('F60B', { title: 'Zotero B Title', DOI: '10.6000/b' }),
      ];
      const childMap = {
        F60A: [pdfChild('A61', 'a1.pdf'), pdfChild('A62', 'a2.pdf')],
        F60B: [pdfChild('B61', 'b1.pdf')],
      };
      const fileMap = { A61: pA1, A62: pA2, B61: pB };
      fake = await startFakeZotero(function (reqObj, url) {
        if (url.pathname === '/api/users/0/items/top') return { status: 200, body: items };
        let m = /^\/api\/users\/0\/items\/([^/]+)\/children$/.exec(url.pathname);
        if (m) return { status: 200, body: childMap[m[1]] || [] };
        m = /^\/api\/users\/0\/items\/([^/]+)\/file$/.exec(url.pathname);
        if (m && fileMap[m[1]]) return { status: 200, body: fileMap[m[1]], headers: { 'Content-Type': 'application/pdf' } };
        return { status: 404, body: { error: 'nf' } };
      });
      srv = await startIsolatedServer(T);
      const mp = await req(srv.base, '/api/paper-library/papers', {
        method: 'POST', json: { title: '用户手改标题', doi: '10.6000/b' },
      });
      must(mp.status === 201);
      const M = mp.body.paper;
      const up = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(M.id) + '/pdf', {
        method: 'POST', raw: pM, contentType: 'application/pdf',
      });
      must(up.status === 201, '预置 M 的 PDF 应成功，实得 ' + up.status + ' ' + up.text);
      const MpdfId = up.body.paper.pdf.id;
      const r1 = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false },
      });
      must(r1.status === 200);
      const rep1 = r1.body.report;
      must(rep1.stats.extraPdfsSkipped >= 1, '多出 PDF 应计入 extraPdfsSkipped');
      const a1 = rep1.items.find(it => it.zoteroKey === 'F60A');
      const b1 = rep1.items.find(it => it.zoteroKey === 'F60B');
      must(a1.action === 'created', 'A 新建且只挂首个 PDF');
      must(b1.action === 'skippedExisting' && b1.matchedBy === 'doi' && b1.paperId === M.id, 'B 同 DOI 命中 M');
      const aPaper = (await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(a1.paperId))).body.paper;
      must(aPaper.pdf.id === 'sha256:' + sha256(pA1), 'A 只挂第一个 PDF');
      const mAfter = (await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(M.id))).body.paper;
      must(mAfter.title === '用户手改标题', '命中不改用户手改标题');
      must(mAfter.pdf.id === MpdfId, '命中不改 M 原有 PDF');
      const snap1 = { papers: snapshotDir(path.join(srv.root, 'papers')), pdfs: snapshotDir(path.join(srv.root, 'pdfs')) };
      const r2 = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false },
      });
      must(r2.status === 200 && r2.body.report.stats.created === 0, '第二遍 created=0');
      const snap2 = { papers: snapshotDir(path.join(srv.root, 'papers')), pdfs: snapshotDir(path.join(srv.root, 'pdfs')) };
      must(equalSnapshots(snap1.papers, snap2.papers) && equalSnapshots(snap1.pdfs, snap2.pdfs),
        'F-60 重跑 .md/paper.json/pdf sha 集合不变');
    } finally {
      try { if (fake) await fake.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-188 ================= */
  await ta('T-188 迁移 PDF 内容寻址复制与关闭 Zotero 后仍可读（含 F-56 静态）', async () => {
    let fake = null, srv = null, srv2 = null;
    try {
      const pdfBuf = makeTestPdf(['Content addressed page one', 'Second content page'], { marker: 'F188' });
      const pdfHex = sha256(pdfBuf);
      fake = await startFakeZotero(function (reqObj, url) {
        if (url.pathname === '/api/users/0/items/top') {
          return { status: 200, body: [zoteroArticle('F188KEY', { title: 'Content Addressed Paper', DOI: '10.188/test' })] };
        }
        let m = /^\/api\/users\/0\/items\/([^/]+)\/children$/.exec(url.pathname);
        if (m) return { status: 200, body: m[1] === 'F188KEY' ? [pdfChild('F188ATT', 'paper.pdf')] : [] };
        m = /^\/api\/users\/0\/items\/([^/]+)\/file$/.exec(url.pathname);
        if (m && m[1] === 'F188ATT') return { status: 200, body: pdfBuf, headers: { 'Content-Type': 'application/pdf' } };
        return { status: 404, body: { error: 'nf' } };
      });
      srv = await startIsolatedServer(T);
      const mig = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false },
      });
      must(mig.status === 200);
      const pid = mig.body.report.items[0].paperId;
      const detail = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(pid));
      must(detail.status === 200);
      const paper = detail.body.paper;
      must(paper.pdf.id === 'sha256:' + pdfHex, 'paper.pdf.id 等于 PDF sha256');
      const blobPath = path.join(srv.root, 'pdfs', pdfHex + '.pdf');
      must(fs.existsSync(blobPath), 'pdfs/<hex>.pdf 应落盘');
      must(fs.readFileSync(blobPath).equals(pdfBuf), '落盘 PDF 字节与源一致');
      const paperJsonText = fs.readFileSync(path.join(srv.root, 'papers', pid, 'paper.json'), 'utf8');
      must(!paperJsonText.includes(fake.baseUrl) && !/\/items\/|\/api\/users\//.test(paperJsonText),
        'paper.json 不得含 Zotero 路径依赖');
      await fake.close();
      fake = null;
      const oldRoot = srv.root;
      const oldData = srv.dataDir;
      await srv.close();
      srv = null;
      srv2 = await startIsolatedServer(T, { root: oldRoot, dataDir: oldData });
      const pdfStream = await fetch(srv2.base + '/api/paper-library/pdfs/' + encodeURIComponent(paper.pdf.id));
      must(pdfStream.status === 200, '关闭 Zotero 后 PDF 流仍应 200，实得 ' + pdfStream.status);
      const streamBuf = Buffer.from(await pdfStream.arrayBuffer());
      must(streamBuf.equals(pdfBuf), 'PDF 流字节与原始一致');
      const meta2 = await req(srv2.base, '/api/paper-library/papers/' + encodeURIComponent(pid));
      must(meta2.status === 200 && meta2.body.paper.title === 'Content Addressed Paper', '关闭 Zotero 后元数据仍可读');

      /* F-56 静态：zoteroGet 字面量 GET、无写方法字面量、带 Zotero-Allowed-Request */
      const src = fs.readFileSync(new URL('../paper-migration.js', import.meta.url), 'utf8');
      const z = /async function zoteroGet\([\s\S]*?\n\}/.exec(src);
      must(!!z && /method:\s*'GET'/.test(z[0]), 'zoteroGet 必须写死 method: GET');
      must(!/['"](POST|PUT|PATCH|DELETE)['"]/.test(src), 'paper-migration.js 不得出现写方法字面量');
      must(/Zotero-Allowed-Request/.test(src), 'Zotero 请求头须含 Zotero-Allowed-Request');
    } finally {
      try { if (fake) await fake.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
      try { if (srv2) await srv2.close(); } catch (_) {}
    }
  });

  /* ================= T-189 ================= */
  await ta('T-189 多 PDF 只取首个与任务 zoteroKey 旧附件映射（含 F-60 多 PDF 部分）', async () => {
    let srv = null;
    try {
      const dataDir = tmp('mig-data-189');
      const DOC = {
        schema: 3, savedAt: 1,
        domains: [{ id: 1, name: 'd', color: '#fff' }],
        active: { domainId: 1, treeId: 1 },
        trees: [{ id: 1, title: 'goal', children: [
          { id: 11, title: 'Task Eleven', leaf: true, hours: 1 },
          { id: 12, title: 'Task Twelve', leaf: true, hours: 1 },
        ] }],
        island: { treeSlots: [] }, temps: [],
      };
      fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(DOC));
      const origDataRaw = fs.readFileSync(path.join(dataDir, 'data.json'));
      srv = await startIsolatedServer(T, { dataDir });
      const addOld = await req(srv.base, '/api/agent/attachments', {
        method: 'POST',
        json: { taskId: 11, kind: 'paper', zoteroKey: 'ZKEY1234', title: 'Old Zotero Paper' },
      });
      must(addOld.status === 200, '预置旧 Zotero 附件应成功，实得 ' + addOld.status + ' ' + addOld.text);
      const P1 = makeTestPdf(1, { marker: 'F189-P1' });
      const P2 = makeTestPdf(1, { marker: 'F189-P2' });
      const body = {
        source: {
          type: 'inline',
          items: [{
            key: 'ZKEY1234',
            itemType: 'journalArticle',
            title: 'Zotero Four',
            DOI: '10.7777/ZKEY',
            date: '2020',
            pdfBase64: P1.toString('base64'),
            pdfFilename: 'p1.pdf',
            attachments: [
              { key: 'att1', filename: 'p1.pdf', contentType: 'application/pdf' },
              { key: 'att2', filename: 'p2.pdf', contentType: 'application/pdf' },
            ],
          }],
        },
        dryRun: false,
        attachToTasks: true,
      };
      const r = await req(srv.base, '/api/paper-library/migration/zotero', { method: 'POST', json: body });
      must(r.status === 200, '迁移应 200，实得 ' + r.status + ' ' + r.text);
      const rep = r.body.report;
      must(rep.stats.created === 1, '应新建 1 篇');
      must(rep.items[0].action === 'created' && rep.items[0].paperId, '条目应 created');
      must(rep.stats.extraPdfsSkipped === 1, 'extraPdfsSkipped 应为 1，实得 ' + rep.stats.extraPdfsSkipped);
      must(rep.taskLinks.enabled === true, 'taskLinks.enabled 应为 true');
      must(rep.taskLinks.created >= 1, '应新增任务链接附件');
      const paperId = rep.items[0].paperId;
      const paper = (await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(paperId))).body.paper;
      must(paper.pdf && paper.pdf.id === 'sha256:' + sha256(P1), '论文只挂第一个 PDF');
      const libPapers = await req(srv.base, '/api/paper-library/papers');
      must(libPapers.body.papers.length === 1, '多 PDF 只生成一篇论文');
      const att1 = await req(srv.base, '/api/attachments?taskId=11');
      must(att1.status === 200, '读取任务附件失败');
      const papers = att1.body.papers || [];
      const links = att1.body.links || [];
      must(papers.some(p => p.zoteroKey === 'ZKEY1234'), '旧 paper 附件仍在且 zoteroKey 未变');
      const linkUrl = '/reader?paper=' + encodeURIComponent(paperId);
      must(links.some(l => l.kind === 'link' && l.url === linkUrl), '应新增指向文献库论文的 link 附件');
      must(links.length >= 1, 'links 数量应 >= 1');
      const beforeCounts = { papers: papers.length, links: links.length };
      const r2 = await req(srv.base, '/api/paper-library/migration/zotero', { method: 'POST', json: body });
      must(r2.status === 200);
      must(r2.body.report.taskLinks.created === 0, '重复迁移不得重复挂 link');
      must(r2.body.report.taskLinks.skipped >= 1, '重复迁移应记 skipped');
      const att2 = await req(srv.base, '/api/attachments?taskId=11');
      must((att2.body.papers || []).length === beforeCounts.papers, '重复迁移不增 paper 附件');
      must((att2.body.links || []).length === beforeCounts.links, '重复迁移不增 link 附件');
      const attJson = JSON.parse(fs.readFileSync(path.join(dataDir, 'attachments.json'), 'utf8'));
      must(attJson && attJson.schema === 1 && attJson.tasks && attJson.tasks['11'], 'attachments.json 为合法清单结构');
      must(fs.readFileSync(path.join(dataDir, 'data.json')).equals(origDataRaw), '迁移不得改 data.json 任务树');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-190 ================= */
  await ta('T-190 迁移 sync:false 后台、报告重启可查与顶层不可达零落库（含 F-58）', async () => {
    const cleanups = [];
    try {
      const items = [];
      for (let i = 0; i < 20; i++) items.push(zoteroArticle('F190_' + String(i).padStart(2, '0'), { title: 'Bg Item ' + i, date: '2022' }));
      const fake = await startFakeZotero(function (reqObj, url) {
        if (url.pathname === '/api/users/0/items/top') return { status: 200, body: items };
        if (/^\/api\/users\/0\/items\/[^/]+\/children$/.test(url.pathname)) return { status: 200, body: [] };
        return { status: 404, body: { error: 'nf' } };
      });
      cleanups.push(() => fake.close());
      let srv = await startIsolatedServer(T);
      cleanups.push(() => srv.close());
      const root = srv.root, dataDir = srv.dataDir;
      const r = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false, sync: false },
      });
      must(r.status === 202, 'sync:false 应立刻 202，实得 ' + r.status + ' ' + r.text);
      must(r.body && typeof r.body.migrationId === 'string' && /^pm_/.test(r.body.migrationId), '应返回 migrationId');
      must(r.body.status === 'running' || r.body.status === 'done', '状态应为 running（或已完成兼容）');
      const migrationId = r.body.migrationId;
      const done = await waitFor(async () => {
        const p = await req(srv.base, '/api/paper-library/migration/zotero/' + encodeURIComponent(migrationId));
        if (p.status !== 200) return null;
        return p.body && p.body.status === 'done' ? p.body : null;
      }, 5000, 30);
      must(done.report && done.report.stats.created === 20, '后台迁移应建 20 篇');
      const repFile = path.join(root, '_audit', 'migration-' + migrationId + '.json');
      must(fs.existsSync(repFile), '_audit/migration-<id>.json 应存在');
      const repJson = JSON.parse(fs.readFileSync(repFile, 'utf8'));
      must(repJson.status === 'done' && repJson.stats.created === 20, '报告文件内容正确');
      await srv.close();

      /* ② 重启后从 _audit 兜底读取 */
      const srv2 = await startIsolatedServer(T, { root, dataDir });
      cleanups.push(() => srv2.close());
      const p2 = await req(srv2.base, '/api/paper-library/migration/zotero/' + encodeURIComponent(migrationId));
      must(p2.status === 200, '重启后查报告应 200，实得 ' + p2.status + ' ' + p2.text);
      must(p2.body.status === 'done' && p2.body.persisted === true, '应从 _audit 持久化读取');
      must(p2.body.report && p2.body.report.stats.created === 20, '持久化报告 created=20');
      const missing = await req(srv2.base, '/api/paper-library/migration/zotero/pm_00000000-0000-0000-0000-000000000000');
      must(missing.status === 404, '不存在的合法 migrationId 应 404，实得 ' + missing.status);
      must(missing.text.includes('migration_not_found'), '404 应含 migration_not_found');

      /* ③ 不可达端口：502、零落库、不进 safe、失败报告可查 */
      const closedPort = await freeClosedPort();
      const papersBefore = snapshotDir(path.join(root, 'papers'));
      const bad = await req(srv2.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'local-api', baseUrl: 'http://127.0.0.1:' + closedPort }, dryRun: false },
      });
      must(bad.status === 502, '不可达源应返回 502，实得 ' + bad.status + ' ' + bad.text);
      must(bad.body && bad.body.ok === false && bad.body.error === 'migration_failed', '失败体 error=migration_failed');
      must(typeof bad.body.migrationId === 'string' && /^pm_/.test(bad.body.migrationId), '失败也带 migrationId');
      must(typeof bad.body.reason === 'string' && bad.body.reason.length > 0, '失败体带 reason');
      must(bad.body.report && bad.body.report.errorStatus === 502, 'report.errorStatus 应为 502');
      must(String(bad.body.code || '') === 'zotero_local_api_error' || String(bad.body.report.errorCode) === 'zotero_local_api_error',
        '错误码应保留 zotero_local_api_error');
      const papersAfter = snapshotDir(path.join(root, 'papers'));
      must(equalSnapshots(papersBefore, papersAfter), '顶层不可达零落库：' + diffSnapshots(papersBefore, papersAfter).join(','));
      const safe = await req(srv2.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '不可达失败不得进入 safe');
      const failedGet = await req(srv2.base, '/api/paper-library/migration/zotero/' + encodeURIComponent(bad.body.migrationId));
      must(failedGet.status === 200 && failedGet.body.status === 'failed', '失败任务可 GET 到 failed');
      must(failedGet.body.report && failedGet.body.report.errorStatus === 502, '失败任务 report.errorStatus=502');
      await srv2.close();
      const srv3 = await startIsolatedServer(T, { root, dataDir });
      cleanups.push(() => srv3.close());
      const failedGet3 = await req(srv3.base, '/api/paper-library/migration/zotero/' + encodeURIComponent(bad.body.migrationId));
      must(failedGet3.status === 200 && failedGet3.body.status === 'failed' && failedGet3.body.persisted === true,
        '重启后失败报告仍可查');
      must(failedGet3.body.report && failedGet3.body.report.errorStatus === 502, '重启后 errorStatus 保留');
      must(fake.nonGet.length === 0, '全程无写方法');
    } finally {
      for (const fn of cleanups.reverse()) { try { await fn(); } catch (_) {} }
    }
  });

  /* ================= T-191 ================= */
  await ta('T-191 export-json 文件源迁移与本地附件目录 PDF 读取（含 F-58 坏文件分支）', async () => {
    let srv = null;
    try {
      const expDir = tmp('mig-exp191');
      const pdfBuf = makeTestPdf(['Export JSON page one', 'Export JSON page two'], { marker: 'F191' });
      const pdfHex = sha256(pdfBuf);
      fs.mkdirSync(path.join(expDir, 'files', 'ATT1'), { recursive: true });
      fs.writeFileSync(path.join(expDir, 'files', 'ATT1', 'paper.pdf'), pdfBuf);
      const exportItems = [
        {
          key: 'EXPKEY01',
          itemType: 'journalArticle',
          title: 'Export One',
          DOI: '10.2222/EXP1',
          date: '2015',
          attachments: [{ key: 'ATT1', filename: 'paper.pdf', contentType: 'application/pdf' }],
        },
        {
          key: 'EXPKEY02',
          itemType: 'journalArticle',
          title: 'Export Two',
          DOI: '10.2222/EXP2',
          date: '2016',
        },
      ];
      const exportPath = path.join(expDir, 'export.json');
      fs.writeFileSync(exportPath, JSON.stringify(exportItems));
      srv = await startIsolatedServer(T);
      const before = snapshotDir(srv.root);
      const dry = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'export-json', path: exportPath }, dryRun: true },
      });
      must(dry.status === 200, 'export-json dryRun 应 200，实得 ' + dry.status + ' ' + dry.text);
      must(dry.body.report.stats.wouldCreate === 2, 'wouldCreate 应为 2');
      must(dry.body.report.stats.created === 0, 'dryRun created=0');
      const afterDry = snapshotDir(srv.root);
      must(equalSnapshots(before, afterDry), 'export-json dryRun 零写库');
      const real = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'export-json', path: exportPath }, dryRun: false },
      });
      must(real.status === 200, 'export-json 真迁移应 200，实得 ' + real.status + ' ' + real.text);
      must(real.body.report.stats.created === 2, '应新建 2 篇');
      const list = await req(srv.base, '/api/paper-library/papers');
      must(list.body.papers.length === 2, '库内应 2 篇');
      const one = list.body.papers.find(p => p.title === 'Export One');
      const two = list.body.papers.find(p => p.title === 'Export Two');
      must(one && two, '标题映射正确');
      must(one.source === 'zotero' && one.sourceId === 'zotero:EXPKEY01', 'source/sourceId 映射');
      must(one.doi === '10.2222/exp1', 'doi 规范化');
      must(one.pdfStatus === 'ready' && one.pdf.id === 'sha256:' + pdfHex, 'item1 挂上本地目录 PDF');
      must(one.pdf.pages === 2, 'PDF 页数正确');
      must(two.pdfStatus === 'none', 'item2 无 PDF');
      must(two.source === 'zotero' && two.sourceId === 'zotero:EXPKEY02', 'item2 字段映射');

      /* F-58 坏文件：不存在路径 → 422 zotero_export_unreadable */
      const papersBefore = snapshotDir(path.join(srv.root, 'papers'));
      const badPath = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST',
        json: { source: { type: 'export-json', path: path.join(expDir, 'not-exists.json') }, dryRun: false },
      });
      must(badPath.status === 422, '不存在导出文件应 422，实得 ' + badPath.status + ' ' + badPath.text);
      must(badPath.text.includes('zotero_export_unreadable'), '错误码 zotero_export_unreadable');
      must(badPath.body && badPath.body.report && badPath.body.report.errorStatus === 422, 'report.errorStatus=422');
      const badJsonFile = path.join(expDir, 'bad.json');
      fs.writeFileSync(badJsonFile, '{ this is not json');
      const badJson = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST',
        json: { source: { type: 'export-json', path: badJsonFile }, dryRun: false },
      });
      must(badJson.status === 422, '坏 JSON 导出文件应 422，实得 ' + badJson.status + ' ' + badJson.text);
      must(badJson.text.includes('zotero_export_invalid_json'), '错误码 zotero_export_invalid_json');
      must(badJson.body && badJson.body.report && badJson.body.report.errorCode === 'zotero_export_invalid_json',
        'report.errorCode 保留');
      const papersAfter = snapshotDir(path.join(srv.root, 'papers'));
      must(equalSnapshots(papersBefore, papersAfter), '坏文件分支零新建论文');
      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.body.safe === false, '4xx 采集失败不得进 safe');

      /* 回归：export-json 的 filename/key 为 ../ 时不得逃出导出目录读本机任意 PDF */
      const parentDir = tmp('mig-exp191-escape-parent');
      const escDir = path.join(parentDir, 'export');
      const secretDir = path.join(parentDir, 'secret');
      fs.mkdirSync(path.join(escDir, 'files'), { recursive: true });
      fs.mkdirSync(secretDir, { recursive: true });
      const secretPdf = makeTestPdf(1, { marker: 'F191-OUTSIDE-SECRET' });
      fs.writeFileSync(path.join(secretDir, 'outside.pdf'), secretPdf);
      const secretHex = sha256(secretPdf);
      const escItems = [
        {
          key: 'EVILNAME', itemType: 'journalArticle', title: 'Escape Filename', date: '2021',
          attachments: [{ key: 'ATTESC1', filename: '../secret/outside.pdf', contentType: 'application/pdf' }],
        },
        {
          key: 'EVILKEY', itemType: 'journalArticle', title: 'Escape Key', date: '2021',
          attachments: [{ key: '../../secret', filename: 'outside.pdf', contentType: 'application/pdf' }],
        },
      ];
      const escExportPath = path.join(escDir, 'export.json');
      fs.writeFileSync(escExportPath, JSON.stringify(escItems));
      const escCol = await collectZoteroItems({ type: 'export-json', path: escExportPath });
      must(escCol.items.length === 2, '逃逸夹具应有 2 条');
      for (const it of escCol.items) {
        let got = null, err = null;
        try { got = await it.pdfCandidates[0].getBytes(); } catch (e) { err = e; }
        must(!got, 'export-json 不得读到导出目录外 PDF：' + it.zoteroKey);
        must(!!err && err.status === 502 && String(err.code) === 'zotero_pdf_fetch_failed',
          '目录外候选应报 502 zotero_pdf_fetch_failed，实得 ' + (err && (err.status + ' ' + err.code)));
      }
      const pdfsSnapBefore = snapshotDir(path.join(srv.root, 'pdfs'));
      const escMig = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST', json: { source: { type: 'export-json', path: escExportPath }, dryRun: false },
      });
      must(escMig.status === 200, '逃逸 export-json 迁移应 200，实得 ' + escMig.status + ' ' + escMig.text);
      must(escMig.body.report.stats.created === 2, '逃逸源应建 2 篇元数据');
      must(escMig.body.report.stats.linkedPdfs === 0, '不得挂任何目录外 PDF');
      must(escMig.body.report.stats.pdfFailed === 2,
        '两个目录外候选都应 pdfFailed=2，实得 ' + escMig.body.report.stats.pdfFailed);
      must(escMig.body.report.items.every(it => !it.pdfAttached && typeof it.pdfError === 'string'),
        '逃逸条目应记 pdfError 且未挂载');
      const pdfsSnapAfter = snapshotDir(path.join(srv.root, 'pdfs'));
      must(equalSnapshots(pdfsSnapBefore, pdfsSnapAfter),
        '库 pdfs/ 不得出现目录外 PDF 副本：' + diffSnapshots(pdfsSnapBefore, pdfsSnapAfter).join(','));
      must(!Object.keys(pdfsSnapAfter).some(k => k.includes(secretHex)), '库内不得有 secret PDF sha');
      const escPapers = (await req(srv.base, '/api/paper-library/papers')).body.papers;
      const escOnes = escPapers.filter(p => p.title === 'Escape Filename' || p.title === 'Escape Key');
      must(escOnes.length === 2 && escOnes.every(p => p.pdfStatus === 'none' && !p.pdf),
        '新建论文不得引用目录外 PDF');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-192 ================= */
  await ta('T-192 迁移只读静态与动态双保险（含源码扫描、零禁用端口串与写文件边界）', async () => {
    let fake = null, srv = null;
    try {
      const forbidden = ['231', '19'].join('');
      const s1 = fs.readFileSync(new URL('./suite-paper-migration.mjs', import.meta.url), 'utf8');
      const s2 = fs.readFileSync(new URL('./suite-paper-reanchor-backup.mjs', import.meta.url), 'utf8');
      must(!s1.includes(forbidden), 'suite-paper-migration.mjs 不得含真实 Zotero 端口串');
      must(!s2.includes(forbidden), 'suite-paper-reanchor-backup.mjs 不得含真实 Zotero 端口串');
      const migSrc = fs.readFileSync(new URL('../paper-migration.js', import.meta.url), 'utf8');
      must(!/['"](POST|PUT|PATCH|DELETE)['"]/.test(migSrc), '迁移模块不得含写方法字面量');
      const methodMatches = migSrc.match(/method\s*:\s*[^,\n}]+/g) || [];
      must(methodMatches.length >= 1 && methodMatches.every(m => /method\s*:\s*'GET'/.test(m)),
        '迁移模块所有 method 必须为 GET，实得 ' + JSON.stringify(methodMatches));

      /* ② 完整跑一次 dryRun:false + attachToTasks:true，假 Zotero 只收到 GET */
      const dataDir = tmp('mig-data-192');
      const DOC = {
        schema: 3, savedAt: 1,
        domains: [{ id: 1, name: 'd', color: '#fff' }],
        active: { domainId: 1, treeId: 1 },
        trees: [{ id: 1, title: 'goal', children: [{ id: 21, title: 'Read Only Task', leaf: true, hours: 1 }] }],
        island: { treeSlots: [] }, temps: [],
      };
      fs.writeFileSync(path.join(dataDir, 'data.json'), JSON.stringify(DOC));
      const dataBefore = fs.readFileSync(path.join(dataDir, 'data.json'));
      const pdfBuf = makeTestPdf(1, { marker: 'F192' });
      fake = await startFakeZotero(function (reqObj, url) {
        if (url.pathname === '/api/users/0/items/top') {
          return { status: 200, body: [zoteroArticle('ZREAD123', { title: 'Read Only Migration', DOI: '10.192/test' })] };
        }
        let m = /^\/api\/users\/0\/items\/([^/]+)\/children$/.exec(url.pathname);
        if (m) return { status: 200, body: m[1] === 'ZREAD123' ? [pdfChild('R192ATT', 'p.pdf')] : [] };
        m = /^\/api\/users\/0\/items\/([^/]+)\/file$/.exec(url.pathname);
        if (m && m[1] === 'R192ATT') return { status: 200, body: pdfBuf, headers: { 'Content-Type': 'application/pdf' } };
        return { status: 404, body: { error: 'nf' } };
      });
      srv = await startIsolatedServer(T, { dataDir });
      const old = await req(srv.base, '/api/agent/attachments', {
        method: 'POST', json: { taskId: 21, kind: 'paper', zoteroKey: 'ZREAD123', title: 'Old ReadOnly' },
      });
      must(old.status === 200, '预置任务旧附件失败');
      const r = await req(srv.base, '/api/paper-library/migration/zotero', {
        method: 'POST',
        json: { source: { type: 'local-api', baseUrl: fake.baseUrl }, dryRun: false, attachToTasks: true },
      });
      must(r.status === 200, '迁移应 200，实得 ' + r.status + ' ' + r.text);
      must(r.body.report.stats.created === 1, '应新建 1 篇');
      const methods = [...new Set(fake.requests.map(x => x.method))];
      eqj(methods, ['GET'], '假 Zotero 收到的 method 集合必须只有 GET');
      must(fake.nonGet.length === 0, 'nonGet 必须为空');
      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.body.safe === false, '/safe 应为 false');

      /* ③ 任务树 data.json 未被改，只有目标任务的附件记录新增 link；原 zoteroKey 附件保留 */
      must(fs.readFileSync(path.join(dataDir, 'data.json')).equals(dataBefore), 'data.json 任务树不得被迁移改写');
      const att = await req(srv.base, '/api/attachments?taskId=21');
      must((att.body.papers || []).some(p => p.zoteroKey === 'ZREAD123'), '原 zoteroKey paper 附件保留');
      must((att.body.links || []).some(l => String(l.url || '').includes('/reader?paper=')), '应新增目标任务 link');
    } finally {
      try { if (fake) await fake.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });
}
