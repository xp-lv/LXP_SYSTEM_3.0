/* 切片 3 测试套件（一）：外部元数据抓取 T-157..T-166、T-179、T-180、T-182。
   隔离铁律：全部元数据请求走注入的 fetchImpl（离线 100% mock），服务只用 127.0.0.1 随机端口与 T.tmp() 目录；
   本文件源码不出现真实 Zotero 端口数字串、不出现外部解释器调用。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createMetadataClient,
  normalizeDoi,
  normalizeDoiSafe,
  parseArxivId,
  looksLikeArxiv,
  parseCrossrefJson,
  parseArxivAtomXml,
} from '../paper-metadata.js';
import {
  startIsolatedServer,
  snapshotDir,
  equalSnapshots,
  diffSnapshots,
  makeTestPdf,
  sleep,
  repoFile,
} from './helpers-paper-mig.mjs';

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

export async function assertApiError(res, expectedHttp, codeSubstring) {
  const status = res && res.status;
  let text = '';
  if (res && typeof res.text === 'function') text = await res.text();
  else text = String(res && res.text != null ? res.text : '');
  if (status !== expectedHttp)
    throw new Error('期望 HTTP ' + expectedHttp + ' 实得 ' + status + '：' + text);
  if (codeSubstring && text.indexOf(codeSubstring) < 0)
    throw new Error('错误响应应含 ' + codeSubstring + '：' + text);
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (_) {}
  if (!parsed) throw new Error('错误响应应为 JSON：' + text);
  return parsed;
}

export function makeFetchMock(handler) {
  const calls = [];
  async function fetchImpl(url, init) {
    const rec = {
      url: String(url),
      method: (init && init.method) || 'GET',
      headers: (init && init.headers) || {},
      init: init || {},
      signal: init && init.signal,
      redirect: init && init.redirect,
    };
    calls.push(rec);
    const out = await handler(rec.url, init || {}, calls.length, rec);
    if (out == null) throw new Error('unexpected external fetch: ' + rec.url);
    return out;
  }
  return { calls, fetchImpl };
}

export function crossrefPayload(overrides) {
  const msg = Object.assign({
    title: ['Fixture Crossref Paper'],
    author: [{ given: 'Arthur', family: 'Jacot' }, { name: 'Group B' }],
    issued: { 'date-parts': [[2018]] },
    'container-title': ['NeurIPS'],
    DOI: '10.1234/ABC.XYZ',
    URL: 'https://example.org/paper',
    abstract: '<jats:p>Uses <jats:italic>kernels</jats:italic> &amp; more</jats:p>',
  }, overrides || {});
  return { status: 'ok', message: msg };
}

export function crossrefResponse(overrides) {
  return new Response(JSON.stringify(crossrefPayload(overrides)), {
    status: 200,
    headers: { 'Content-Type': 'application/json' },
  });
}

export function makeAtomXml(opts) {
  const o = opts || {};
  if (typeof o.raw === 'string') return o.raw;
  const id = o.arxivId || '2303.11366';
  const title = o.title != null ? o.title : 'Atom Fixture Paper';
  const authors = Array.isArray(o.authors) ? o.authors : ['First Author', 'Second Author'];
  const published = o.published != null ? o.published : '2023-03-20T12:00:00Z';
  const summary = o.summary != null ? o.summary : 'A test summary with\n  collapsed whitespace.';
  const venue = o.venue != null ? o.venue : 'cs.LG';
  const extra = o.extra || '';
  const authorXml = authors.map(function (a) { return '<author><name>' + a + '</name></author>'; }).join('\n    ');
  const entryXml = o.noEntry ? '' : '<entry>\n' +
    '    <id>http://arxiv.org/abs/' + id + (o.version || 'v1') + '</id>\n' +
    '    <title>' + title + '</title>\n' +
    '    <summary>' + summary + '</summary>\n' +
    '    <published>' + published + '</published>\n' +
    '    ' + authorXml + '\n' +
    (o.doi ? '    <arxiv:doi xmlns:arxiv="http://arxiv.org/schemas/atom">' + o.doi + '</arxiv:doi>\n' : '') +
    '    <link title="pdf" href="http://127.0.0.1:9999/evil.pdf" rel="related" type="application/pdf"/>\n' +
    '    <arxiv:primary_category xmlns:arxiv="http://arxiv.org/schemas/atom" term="' + venue + '"/>\n' +
    '    <category term="' + venue + '"/>\n' +
    '    ' + extra + '\n' +
    '  </entry>';
  return '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<feed xmlns="http://www.w3.org/2005/Atom" xmlns:arxiv="http://arxiv.org/schemas/atom">\n' +
    '  <title>arXiv Query: search_query=all</title>\n' +
    '  ' + entryXml + '\n' +
    '</feed>';
}

export function makePdfResponse(pagesSpec, opts) {
  const buf = makeTestPdf(pagesSpec == null ? 1 : pagesSpec, opts || {});
  return new Response(buf, {
    status: 200,
    headers: { 'Content-Type': 'application/pdf', 'Content-Length': String(buf.length) },
  });
}

export function makeMetadataClientWith(fetchImpl, extra) {
  const base = { fetchImpl: fetchImpl, sleepImpl: function () { return Promise.resolve(); } };
  return createMetadataClient(Object.assign(base, extra || {}));
}

function headerValue(headers, name) {
  if (!headers) return '';
  if (typeof headers.get === 'function') return String(headers.get(name) || '');
  for (const k of Object.keys(headers)) {
    if (k.toLowerCase() === name.toLowerCase()) return String(headers[k]);
  }
  return '';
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

async function expectReject(p, status, code) {
  let e = null;
  try { await p; } catch (x) { e = x; }
  must(e, '应 reject');
  must(e.status === status, '期望 status=' + status + ' 实得 ' + e.status + '（' + (e.message || '') + '）');
  must(e.code === code || String(e.message || '').includes(code),
    '期望 code=' + code + ' 实得 ' + e.code + '（' + (e.message || '') + '）');
  return e;
}

export async function run(T) {
  const ta = T.ta;
  const tmp = T.tmp;

  /* ================= T-157 ================= */
  await ta('T-157 DOI 解析与规范化表驱动（零外网）', async () => {
    const valid = [
      ['10.1038/Nature14539', '10.1038/nature14539'],
      ['  doi:10.1038/nature14539 ', '10.1038/nature14539'],
      ['https://doi.org/10.1038/nature14539', '10.1038/nature14539'],
      ['http://dx.doi.org/10.1038/nature14539', '10.1038/nature14539'],
      ['HTTPS://DOI.ORG/10.1234/AbC-1.2_', '10.1234/abc-1.2_'],
    ];
    for (const [inp, want] of valid) {
      eq(normalizeDoi(inp), want, 'normalizeDoi(' + JSON.stringify(inp) + ')');
      eq(normalizeDoiSafe(inp), want, 'normalizeDoiSafe(' + JSON.stringify(inp) + ')');
    }
    const bad = ['', '10/', '9.1234/x', '1234/x', '10.12/x', '10.1234/a b', null, 101];
    let spyCalls = 0;
    const client = createMetadataClient({
      fetchImpl: async function () { spyCalls++; throw new Error('should not fetch'); },
      sleepImpl: async function () {},
    });
    for (const b of bad) {
      let caught = null;
      try { normalizeDoi(b); } catch (e) { caught = e; }
      must(caught, 'normalizeDoi 应抛错：' + JSON.stringify(b));
      must(caught.status === 422, '状态应为 422：' + JSON.stringify(b) + ' 实得 ' + caught.status);
      must(caught.code === 'invalid_doi' && String(caught.message).includes('invalid_doi'),
        '错误应含 invalid_doi：' + JSON.stringify(b));
      eq(normalizeDoiSafe(b), '', 'normalizeDoiSafe 应返回空串：' + JSON.stringify(b));
      const e2 = await expectReject(client.fetchByDoi(b), 422, 'invalid_doi');
      must(String(e2.message).includes('invalid_doi'), 'fetchByDoi 错误应含 invalid_doi');
    }
    must(spyCalls === 0, '非法 DOI 不得发外网请求，实际调用 ' + spyCalls);
  });

  /* ================= T-158 ================= */
  await ta('T-158 arXiv id/URL 解析表驱动（零外网）', async () => {
    const valid = [
      ['2303.11366', '2303.11366', null],
      ['2303.11366v2', '2303.11366', 'v2'],
      ['https://arxiv.org/abs/2303.11366v3', '2303.11366', 'v3'],
      ['http://arxiv.org/pdf/2303.11366.pdf', '2303.11366', null],
      ['https://arxiv.org/pdf/2303.11366v1.pdf?download=1', '2303.11366', 'v1'],
      ['arxiv:hep-th/9901001', 'hep-th/9901001', null],
      ['cs.LG/0701001v2', 'cs.LG/0701001', 'v2'],
    ];
    for (const [inp, id, version] of valid) {
      const out = parseArxivId(inp);
      eq(out.arxivId, id, 'arxivId(' + inp + ')');
      eq(out.version, version, 'version(' + inp + ')');
      eq(out.absUrl, 'https://arxiv.org/abs/' + id, 'absUrl(' + inp + ')');
      eq(out.pdfUrl, 'https://arxiv.org/pdf/' + id, 'pdfUrl(' + inp + ')');
      must(!out.pdfUrl.endsWith('.pdf'), 'pdfUrl 不应带 .pdf：' + out.pdfUrl);
      must(out.arxivId.charAt(0) !== undefined, 'arxivId 非空');
      must(looksLikeArxiv(inp) === true, 'looksLikeArxiv 应 true：' + inp);
    }
    eq(looksLikeArxiv('2303.11366'), true, 'looksLikeArxiv 新式');
    eq(looksLikeArxiv('cs.LG/0701001v2'), true, 'looksLikeArxiv 旧式');
    eq(looksLikeArxiv('not-arxiv'), false, 'looksLikeArxiv 非法');
    const bad = ['hep-th/99013', '9913.12345', '2303.123', 'https://evil.com/abs/2303.11366',
      'https://arxiv.org/pdf/../../secret', 'foo', ''];
    let spyCalls = 0;
    const client = createMetadataClient({
      fetchImpl: async function () { spyCalls++; throw new Error('should not fetch'); },
      sleepImpl: async function () {},
    });
    for (const b of bad) {
      let caught = null;
      try { parseArxivId(b); } catch (e) { caught = e; }
      must(caught, 'parseArxivId 应抛错：' + JSON.stringify(b));
      must(caught.status === 422 && caught.code === 'invalid_arxiv_id' && String(caught.message).includes('invalid_arxiv_id'),
        '应 422 invalid_arxiv_id：' + JSON.stringify(b));
      await expectReject(client.fetchByArxiv(b), 422, 'invalid_arxiv_id');
    }
    must(spyCalls === 0, '非法 arXiv 不得发外网请求，实际调用 ' + spyCalls);
  });

  /* ================= T-159 ================= */
  await ta('T-159 Crossref 元数据映射与 JATS 摘要清洗', async () => {
    const payload = crossrefPayload({
      title: ['Attention Is All Kernels'],
      author: [{ given: 'Arthur', family: 'Jacot' }, { name: 'Group B' }],
      issued: { 'date-parts': [[2018, 6, 1]] },
      'container-title': ['NeurIPS'],
      DOI: '10.1234/ABC.XYZ',
      URL: 'https://example.org/attention',
      abstract: '<jats:p>Uses <jats:italic>kernels</jats:italic> &amp; neural tangent.</jats:p>',
    });
    const meta = parseCrossrefJson(payload);
    eq(meta.title, 'Attention Is All Kernels', 'title');
    eqj(meta.authors, ['Arthur Jacot', 'Group B'], 'authors');
    eq(meta.year, 2018, 'year');
    eq(meta.venue, 'NeurIPS', 'venue');
    eq(meta.doi, '10.1234/abc.xyz', 'doi 规范化小写');
    must(!meta.abstract.includes('<jats') && meta.abstract.includes('kernels'), 'abstract 应去 JATS 标签且含 kernels：' + meta.abstract);
    eq(meta.source, 'doi', 'source');
    eq(meta.arxivId, null, 'arxivId');
    eq(meta.pdfUrl, null, 'pdfUrl');
    eq(meta.url, 'https://example.org/attention', 'url 保留');
    // 直接传内层 message 也可
    const inner = parseCrossrefJson({
      title: ['Inner Only'],
      author: [{ given: 'A', family: 'B' }],
      DOI: '10.1234/Inner',
    });
    eq(inner.title, 'Inner Only', 'inner title');
    eq(inner.doi, '10.1234/inner', 'inner doi');
    // 缺可选字段
    const sparse = parseCrossrefJson({ title: ['Only Title'] });
    eqj(sparse.authors, [], '缺省 authors');
    eq(sparse.abstract, '', '缺省 abstract');
    eq(sparse.year, null, '缺省 year');
    eq(sparse.venue, '', '缺省 venue');
    eq(sparse.doi, '', '缺省 doi');
    eq(sparse.url, '', '缺省 url');
    // 空标题 / 非法结构
    for (const bad of [{ title: [] }, { title: '   ' }, null, {}, [1, 2]]) {
      let e = null;
      try { parseCrossrefJson(bad); } catch (x) { e = x; }
      must(e, 'parseCrossrefJson 应拒绝：' + JSON.stringify(bad));
      must(e.status === 502 && e.code === 'metadata_parse_failed' && String(e.message).includes('metadata_parse_failed'),
        '应 502 metadata_parse_failed：' + JSON.stringify(bad));
    }
  });

  /* ================= T-160 ================= */
  await ta('T-160 arXiv Atom XML 解析与 XXE 防御', async () => {
    const xml = makeAtomXml({
      arxivId: '2303.11366',
      title: '  Attention\n  Is All You Need  ',
      authors: ['Vaswani A', 'Shazeer N'],
      published: '2023-03-20T12:00:00Z',
      summary: 'Line one\n   line two   line three',
      doi: '10.1234/FromArxiv',
    });
    const meta = parseArxivAtomXml(xml, '2303.11366');
    eq(meta.title, 'Attention Is All You Need', 'title 空白折叠');
    eqj(meta.authors, ['Vaswani A', 'Shazeer N'], 'authors');
    eq(meta.year, 2023, 'year');
    eq(meta.venue, 'cs.LG', 'venue');
    eq(meta.doi, '10.1234/fromarxiv', 'doi 小写');
    eq(meta.arxivId, '2303.11366', 'arxivId');
    eq(meta.url, 'https://arxiv.org/abs/2303.11366', 'url 固定');
    eq(meta.pdfUrl, 'https://arxiv.org/pdf/2303.11366', 'pdfUrl 固定不读 link');
    must(!String(meta.pdfUrl).includes('127.0.0.1') && !String(meta.url).includes('evil'),
      '不得读取 XML 内的恶意 link');
    must(meta.abstract.includes('Line one') && !meta.abstract.includes('\n') && !/\s{2,}/.test(meta.abstract),
      'abstract 应保留纯文本并折叠空白：' + meta.abstract);
    eq(meta.source, 'arxiv', 'source');
    // 无 expectedArxivId 时从 <id> 解析并去版本
    const auto = parseArxivAtomXml(xml);
    eq(auto.arxivId, '2303.11366', '无 expected 时从 <id> 解析');
    // XXE / DOCTYPE 拒绝
    const xxe = '<?xml version="1.0"?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///C:/Windows/win.ini">]>' +
      '<feed xmlns="http://www.w3.org/2005/Atom"><entry><title>&xxe;</title></entry></feed>';
    let e1 = null;
    try { parseArxivAtomXml(xxe, '2303.11366'); } catch (x) { e1 = x; }
    must(e1 && e1.status === 502 && e1.code === 'metadata_parse_failed', 'DOCTYPE/ENTITY 应 502 metadata_parse_failed');
    must(!String(e1.message).includes('for 16-bit app support') && !String(e1.message).includes('[fonts]') &&
      !String(e1.message).includes('[extensions]'), '错误不得包含本地文件内容');
    // 畸形残片
    for (const frag of ['<feed><entry><title>', '<title>no feed</title>', '<feed><entry></entry></feed>']) {
      let e = null;
      try { parseArxivAtomXml(frag, '2303.11366'); } catch (x) { e = x; }
      must(e && e.status === 502 && e.code === 'metadata_parse_failed',
        '畸形 XML 应 502 metadata_parse_failed：' + frag + ' 实得 ' + (e && e.status));
    }
    // 结构完整闭合但无 entry → 404 metadata_not_found
    let e404 = null;
    try { parseArxivAtomXml(makeAtomXml({ noEntry: true }), '2303.11366'); } catch (x) { e404 = x; }
    must(e404 && e404.status === 404 && e404.code === 'metadata_not_found',
      '合法空 feed 应 404 metadata_not_found，实得 ' + (e404 && e404.status + '/' + e404.code));
    let e404b = null;
    try { parseArxivAtomXml('<feed xmlns="http://www.w3.org/2005/Atom"></feed>', '2303.11366'); } catch (x) { e404b = x; }
    must(e404b && e404b.status === 404 && e404b.code === 'metadata_not_found', '空 feed 应 404');
  });

  /* ================= T-161 ================= */
  await ta('T-161 抓取超时、重试上限与退避策略', async () => {
    // ① 超时两次 → 504，总尝试 ≤2
    let callsA = 0;
    const mockA = makeFetchMock(function (url, init) {
      callsA++;
      return new Promise(function (resolve, reject) {
        const sig = init.signal;
        const fail = function () {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        };
        if (sig && sig.aborted) { fail(); return; }
        if (sig && typeof sig.addEventListener === 'function') sig.addEventListener('abort', fail, { once: true });
      });
    });
    const sleepsA = [];
    const clientA = createMetadataClient({
      fetchImpl: mockA.fetchImpl,
      sleepImpl: async function (ms) { sleepsA.push(ms); },
      timeouts: { doiMs: 50, arxivMs: 50 },
    });
    const keepA = setInterval(function () {}, 1000);
    try {
      await expectReject(clientA.fetchByDoi('10.1234/abc'), 504, 'metadata_fetch_failed');
    } finally {
      clearInterval(keepA);
    }
    must(callsA >= 1 && callsA <= 2, '超时应最多重试 1 次（总 calls ≤2），实得 ' + callsA);

    // ② 首次 500 后 200 → 成功，calls=2
    const sleepsB = [];
    const mockB = makeFetchMock(function (url, init, n) {
      if (n === 1) return new Response('server error', { status: 500 });
      return crossrefResponse({ title: ['From Retry'] });
    });
    const clientB = createMetadataClient({
      fetchImpl: mockB.fetchImpl,
      sleepImpl: async function (ms) { sleepsB.push(ms); },
    });
    const rB = await clientB.fetchByDoi('10.1234/abc');
    eq(rB.title, 'From Retry', '500 后重试成功');
    eq(mockB.calls.length, 2, '500 后总 calls');

    // ③ 400 不重试 → 502，calls=1
    const mockC = makeFetchMock(function () { return new Response('bad request', { status: 400 }); });
    const clientC = createMetadataClient({ fetchImpl: mockC.fetchImpl, sleepImpl: async function () {} });
    await expectReject(clientC.fetchByDoi('10.1234/abc'), 502, 'metadata_fetch_failed');
    eq(mockC.calls.length, 1, '4xx 非 429 不重试');

    // ④ 连续 503 → 502，calls=2
    const mockD = makeFetchMock(function () { return new Response('unavailable', { status: 503 }); });
    const clientD = createMetadataClient({ fetchImpl: mockD.fetchImpl, sleepImpl: async function () {} });
    await expectReject(clientD.fetchByDoi('10.1234/abc'), 502, 'metadata_fetch_failed');
    eq(mockD.calls.length, 2, '连续 5xx 总 calls');

    // ⑤ 429 后 200 → 成功，sleeps 含 500
    const sleepsE = [];
    const mockE = makeFetchMock(function (url, init, n) {
      if (n === 1) return new Response('rate limited', { status: 429 });
      return crossrefResponse({ title: ['After 429'] });
    });
    const clientE = createMetadataClient({
      fetchImpl: mockE.fetchImpl,
      sleepImpl: async function (ms) { sleepsE.push(ms); },
    });
    const rE = await clientE.fetchByDoi('10.1234/abc');
    eq(rE.title, 'After 429', '429 后重试成功');
    eq(mockE.calls.length, 2, '429 后总 calls');
    must(sleepsE.includes(500), '退避应记录 500ms，实得 ' + JSON.stringify(sleepsE));

    // ⑥ 404 → 404，calls=1，无 sleep
    const sleepsF = [];
    const mockF = makeFetchMock(function () { return new Response('not found', { status: 404 }); });
    const clientF = createMetadataClient({
      fetchImpl: mockF.fetchImpl,
      sleepImpl: async function (ms) { sleepsF.push(ms); },
    });
    await expectReject(clientF.fetchByDoi('10.1234/abc'), 404, 'metadata_not_found');
    eq(mockF.calls.length, 1, '404 不重试');
    eq(sleepsF.length, 0, '404 不 sleep');

    // ⑦ 网络 TypeError 两次 → 502，calls=2
    const mockG = makeFetchMock(function () { throw new TypeError('network fail'); });
    const clientG = createMetadataClient({ fetchImpl: mockG.fetchImpl, sleepImpl: async function () {} });
    await expectReject(clientG.fetchByDoi('10.1234/abc'), 502, 'metadata_fetch_failed');
    eq(mockG.calls.length, 2, '网络错最多重试 1 次');
  });

  /* ================= T-162 ================= */
  await ta('T-162 GET /fetch-metadata 只抓元数据不落库', async () => {
    const mock = makeFetchMock(function (url) {
      if (url.includes('api.crossref.org/works/'))
        return crossrefResponse({ title: ['Only Metadata Paper'], DOI: '10.1234/abc' });
      if (url.includes('export.arxiv.org/api/query'))
        return new Response(makeAtomXml({ arxivId: '2303.11366', title: 'Atom Only Metadata' }), {
          status: 200, headers: { 'Content-Type': 'application/atom+xml' },
        });
      return null;
    });
    let srv = null, srv2 = null;
    try {
      srv = await startIsolatedServer(T, { metadataFetchImpl: mock.fetchImpl });
      const before = snapshotDir(srv.root);
      const r1 = await req(srv.base, '/api/paper-library/fetch-metadata?doi=10.1234%2Fabc');
      must(r1.status === 200, 'fetch-metadata doi 应 200，实得 ' + r1.status + ' ' + r1.text);
      must(r1.body && r1.body.metadata && r1.body.metadata.title === 'Only Metadata Paper', 'doi 元数据标题');
      const r2 = await req(srv.base, '/api/paper-library/fetch-metadata?arxiv=2303.11366');
      must(r2.status === 200, 'fetch-metadata arxiv 应 200，实得 ' + r2.status + ' ' + r2.text);
      must(r2.body && r2.body.metadata && r2.body.metadata.arxivId === '2303.11366' &&
        r2.body.metadata.title === 'Atom Only Metadata', 'arxiv 元数据应含 arxivId');
      const after = snapshotDir(srv.root);
      must(equalSnapshots(before, after), '只读接口不得写盘：' + diffSnapshots(before, after).join(','));
      must(dirNames(path.join(srv.root, 'papers')).length === 0, '不应新建论文目录');
      must(!fs.existsSync(path.join(srv.root, '_audit')) ||
        fs.readdirSync(path.join(srv.root, '_audit')).length === 0, '不应写 _audit');
      await assertApiError(await req(srv.base, '/api/paper-library/fetch-metadata?doi=10.1234%2Fabc&arxiv=2303.11366'),
        400, 'query_target_required');
      await assertApiError(await req(srv.base, '/api/paper-library/fetch-metadata'), 400, 'query_target_required');
      const callsBefore = mock.calls.length;
      await assertApiError(await req(srv.base, '/api/paper-library/fetch-metadata?doi=not-a-doi'), 422, 'invalid_doi');
      await assertApiError(await req(srv.base, '/api/paper-library/fetch-metadata?arxiv=foo'), 422, 'invalid_arxiv_id');
      must(mock.calls.length === callsBefore, '非法参数不得发外网，实得 ' + mock.calls.length);
      // 外站 Origin 无令牌 → 401/403
      const foreign = await req(srv.base, '/api/paper-library/fetch-metadata?doi=10.1234%2Fabc', {
        headers: { Origin: 'https://evil.example' },
      });
      must(foreign.status === 401 || foreign.status === 403, '外站 Origin 应 401/403，实得 ' + foreign.status);
      // readToken 配置后 GET 仍 200
      srv2 = await startIsolatedServer(T, { metadataFetchImpl: mock.fetchImpl, readToken: 'ro-162' });
      const ro = await req(srv2.base, '/api/paper-library/fetch-metadata?doi=10.1234%2Fabc', { token: 'ro-162' });
      must(ro.status === 200 && ro.body && ro.body.metadata, 'READ_TOKEN GET fetch-metadata 应 200');
      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv2) await srv2.close(); } catch (_) {}
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-163 ================= */
  await ta('T-163 POST /fetch 建论文、幂等去重与不改用户整理字段', async () => {
    const mock = makeFetchMock(function (url) {
      if (url.includes('api.crossref.org/works/')) {
        return crossrefResponse({
          title: ['Fetch Created Paper'],
          DOI: '10.5555/AbC',
          author: [{ given: 'Grace', family: 'Hopper' }],
          issued: { 'date-parts': [[2019]] },
          'container-title': ['Journal X'],
        });
      }
      return null;
    });
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { metadataFetchImpl: mock.fetchImpl });
      const r1 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { doi: 'https://doi.org/10.5555/AbC' },
      });
      must(r1.status === 201, '首次 fetch 应 201，实得 ' + r1.status + ' ' + r1.text);
      must(r1.body.created === true && r1.body.paper, 'created 应为 true');
      const paper = r1.body.paper;
      eq(paper.doi, '10.5555/abc', 'DOI 规范化');
      eq(paper.sourceId, 'doi:10.5555/abc', 'sourceId');
      eq(paper.title, 'Fetch Created Paper', 'title');
      eq(mock.calls.length, 1, '首次应抓一次外网');
      const r2 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { doi: 'doi:10.5555/abc', tags: ['newtag'] },
      });
      must(r2.status === 200, '去重命中应 200，实得 ' + r2.status + ' ' + r2.text);
      must(r2.body.created === false && r2.body.deduped === true && r2.body.paper.id === paper.id,
        '去重应返回同 id created:false deduped:true');
      eq(mock.calls.length, 1, '去重命中不得再抓外网');
      const patch = await req(srv.base, '/api/paper-library/papers/' + paper.id, {
        method: 'PATCH', json: { title: 'User Edited Title', baseUpdatedAt: paper.updatedAt },
      });
      must(patch.status === 200, 'PATCH 应 200，实得 ' + patch.status + ' ' + patch.text);
      const r3 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { doi: '10.5555/ABC' },
      });
      must(r3.status === 200 && r3.body.created === false && r3.body.paper.id === paper.id,
        '再次 fetch 应去重同 id');
      eq(r3.body.paper.title, 'User Edited Title', '去重不得覆盖用户改过的标题');
      eqj(r3.body.paper.tags, [], '去重不得改动 tags');
      eq(mock.calls.length, 1, '三次请求合计应只抓一次外网');
      eq(dirNames(path.join(srv.root, 'papers')).length, 1, '活跃论文目录应仍为 1');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-164 ================= */
  await ta('T-164 POST /fetch 并发 5 路去重与软删占用 409', async () => {
    const mock = makeFetchMock(async function (url) {
      if (url.includes('export.arxiv.org/api/query')) {
        await sleep(40);
        return new Response(makeAtomXml({ arxivId: '2303.11366', title: 'Concurrent Paper' }), {
          status: 200, headers: { 'Content-Type': 'application/atom+xml' },
        });
      }
      return null;
    });
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { metadataFetchImpl: mock.fetchImpl });
      const reqs = [];
      for (let i = 0; i < 5; i++) {
        reqs.push(req(srv.base, '/api/paper-library/fetch', { method: 'POST', json: { arxiv: '2303.11366' } }));
      }
      const results = await Promise.all(reqs);
      for (const r of results) {
        must(r.status === 200 || r.status === 201, '并发 fetch 应 2xx，实得 ' + r.status + ' ' + r.text);
        must(r.body && r.body.paper && r.body.paper.id, '响应应含 paper.id');
      }
      const ids = new Set(results.map(function (r) { return r.body.paper.id; }));
      eq(ids.size, 1, '5 路并发应只建 1 篇');
      const createdCount = results.filter(function (r) { return r.body.created === true; }).length;
      const dedupedCount = results.filter(function (r) { return r.body.created === false; }).length;
      eq(createdCount, 1, 'created:true 应恰 1 次');
      eq(dedupedCount, 4, 'created:false 应恰 4 次');
      eq(mock.calls.length, 1, '锁内二次查重应只抓一次外网');
      eq(dirNames(path.join(srv.root, 'papers')).length, 1, '活跃论文目录应只增 1');
      const id = [...ids][0];
      const rv = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { arxiv: '2303.11366v2' },
      });
      must(rv.status === 200 && rv.body.created === false && rv.body.deduped === true && rv.body.paper.id === id,
        '带版本 arXiv 应去重同 id');
      const detail = await req(srv.base, '/api/paper-library/papers/' + id);
      must(detail.status === 200 && detail.body.paper, '取详情应 200');
      const del = await req(srv.base, '/api/paper-library/papers/' + id, {
        method: 'DELETE', json: { baseUpdatedAt: detail.body.paper.updatedAt },
      });
      must(del.status === 200, '软删应 200，实得 ' + del.status + ' ' + del.text);
      const callsBefore = mock.calls.length;
      const r409 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { arxiv: '2303.11366' },
      });
      const body409 = await assertApiError(r409, 409, 'paper_in_trash');
      eq(body409.paperId, id, '409 响应应带回收站论文 id');
      eq(mock.calls.length, callsBefore, '命中回收站不得抓外网');
      eq(dirNames(path.join(srv.root, 'papers')).length, 0, '活跃论文目录不应增加');
      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-165 ================= */
  await ta('T-165 POST /fetch 带 pdf:true 下载 arXiv PDF、重复不重复下载与补传（含 F-50）', async () => {
    const pdfReqs = [];
    const mock = makeFetchMock(async function (url) {
      if (url.startsWith('https://export.arxiv.org/api/query')) {
        const u = new URL(url);
        const aid = u.searchParams.get('id_list') || '2303.11366';
        return new Response(makeAtomXml({ arxivId: aid, title: 'Paper ' + aid }), {
          status: 200, headers: { 'Content-Type': 'application/atom+xml' },
        });
      }
      if (url.startsWith('https://arxiv.org/pdf/')) {
        pdfReqs.push(url);
        return makePdfResponse(2, { marker: 'arxivpdf' });
      }
      return null;
    });
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { metadataFetchImpl: mock.fetchImpl });
      // ① 首次带 PDF
      const r1 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { arxiv: '2303.11366', pdf: true },
      });
      must(r1.status === 201, '首次 fetch+pdf 应 201，实得 ' + r1.status + ' ' + r1.text);
      must(r1.body.created === true && r1.body.pdfAttached === true, '应 created + pdfAttached');
      const id1 = r1.body.paper.id;
      const d1 = await req(srv.base, '/api/paper-library/papers/' + id1);
      must(d1.status === 200 && d1.body.paper.pdfStatus === 'ready', '详情 pdfStatus 应 ready');
      must(/^sha256:[a-f0-9]{64}$/.test(d1.body.paper.pdf.id), 'pdf.id 应为 sha256:hex');
      eq(d1.body.paper.pdf.pages, 2, 'pdf.pages');
      const pdfRes = await req(srv.base, '/api/paper-library/pdfs/' + encodeURIComponent(d1.body.paper.pdf.id));
      must(pdfRes.status === 200, '取 PDF 应 200');
      must(pdfRes.buf.equals(makeTestPdf(2, { marker: 'arxivpdf' })), 'PDF 字节应与 mock 返回一致');
      eq(pdfReqs.length, 1, 'PDF 应下载 1 次');
      // ② 重复带 pdf:true 不重复下载
      const r2 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { arxiv: '2303.11366', pdf: true },
      });
      must(r2.status === 200 && r2.body.created === false && r2.body.deduped === true &&
        r2.body.pdfAttached === true && r2.body.paper.id === id1, '重复应去重且 pdfAttached:true');
      eq(pdfReqs.length, 1, '已有 PDF 不得重复下载');
      // ③ 先无 PDF 再补传
      const r3 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { arxiv: '2303.11367', pdf: false },
      });
      must(r3.status === 201 && r3.body.created === true && r3.body.paper.pdf === null, 'pdf:false 应 201 无 PDF');
      const id3 = r3.body.paper.id;
      const callsBefore = mock.calls.length;
      const r4 = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { arxiv: '2303.11367', pdf: true },
      });
      must(r4.status === 200 && r4.body.created === false && r4.body.deduped === true &&
        r4.body.pdfAttached === true && r4.body.paper.id === id3, '去重时补传 PDF 应成功');
      eq(mock.calls.length, callsBefore + 1, '补传 PDF 只应发 1 次请求（不重抓元数据）');
      eq(pdfReqs.length, 2, 'PDF 下载总数应为 2');
      const d3 = await req(srv.base, '/api/paper-library/papers/' + id3);
      must(d3.status === 200 && d3.body.paper.pdfStatus === 'ready' && d3.body.paper.pdf &&
        d3.body.paper.pdf.pages === 2, '补传后详情应 ready 且 pages=2');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }

    // ④ F-50 三情形各自隔离 server
    async function runFailScenario(label, serverOpts, makeMock) {
      let s = null;
      try {
        const m = makeMock();
        s = await startIsolatedServer(T, Object.assign({ metadataFetchImpl: m.fetchImpl }, serverOpts || {}));
        const beforePdfs = snapshotDir(path.join(s.root, 'pdfs'));
        const r = await req(s.base, '/api/paper-library/fetch', {
          method: 'POST', json: { arxiv: '2303.11368', pdf: true },
        });
        must(r.status === 201, label + ' 应 201，实得 ' + r.status + ' ' + r.text);
        must(r.body.created === true, label + ' created 应为 true');
        must(r.body.pdfAttached === false, label + ' pdfAttached 应为 false');
        must(typeof r.body.pdfError === 'string' && r.body.pdfError.length > 0, label + ' 应有 pdfError');
        must(r.body.paper && r.body.paper.pdf === null, label + ' 响应 paper.pdf 应为 null');
        must(r.body.paper.pdfStatus !== 'ready', label + ' 响应 pdfStatus 不应为 ready');
        const detail = await req(s.base, '/api/paper-library/papers/' + r.body.paper.id);
        must(detail.status === 200 && detail.body.paper.pdf === null && detail.body.paper.pdfStatus !== 'ready',
          label + ' 详情应保持无 PDF');
        const afterPdfs = snapshotDir(path.join(s.root, 'pdfs'));
        must(equalSnapshots(beforePdfs, afterPdfs),
          label + ' pdfs/ 不应新增文件：' + diffSnapshots(beforePdfs, afterPdfs).join(','));
        const tmpResidue = walkFiles(s.root).filter(function (f) { return path.basename(f).includes('.tmp-'); });
        must(tmpResidue.length === 0, label + ' 不应残留 tmp 文件：' + tmpResidue.join(','));
      } finally {
        try { if (s) await s.close(); } catch (_) {}
      }
    }
    function arxivOkMock(pdfHandler) {
      return function () {
        return makeFetchMock(function (url, init) {
          if (url.startsWith('https://export.arxiv.org/api/query')) {
            return new Response(makeAtomXml({ arxivId: '2303.11368', title: 'Fail Case Paper' }), {
              status: 200, headers: { 'Content-Type': 'application/atom+xml' },
            });
          }
          if (url.startsWith('https://arxiv.org/pdf/')) return pdfHandler(url, init);
          return null;
        });
      };
    }
    await runFailScenario('A 非 PDF 内容', {}, arxivOkMock(function () {
      return new Response('<html>not a pdf</html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
    }));
    await runFailScenario('B 超过 maxPdfBytes', { maxPdfBytes: 1024 }, arxivOkMock(function () {
      const head = Buffer.from('%PDF-1.4\n', 'latin1');
      const body = Buffer.concat([head, Buffer.alloc(5000, 0x41)]);
      return new Response(body, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    }));
    await runFailScenario('C PDF 超时', { metadataTimeouts: { pdfMs: 50 }, metadataSleepImpl: async function () {} },
      arxivOkMock(function (url, init) {
        return new Promise(function (resolve, reject) {
          const sig = init && init.signal;
          const fail = function () {
            const e = new Error('aborted');
            e.name = 'AbortError';
            reject(e);
          };
          if (sig && sig.aborted) { fail(); return; }
          if (sig && typeof sig.addEventListener === 'function') sig.addEventListener('abort', fail, { once: true });
        });
      }));
  });

  /* ================= T-166 ================= */
  await ta('T-166 外网 PDF 流式大小上限中止', async () => {
    const info = { pulls: 0, cancelled: false };
    const stream = new ReadableStream({
      pull(controller) {
        info.pulls++;
        if (info.pulls === 1) {
          const c = Buffer.alloc(100, 0x41);
          c.write('%PDF-1.4', 0, 'latin1');
          controller.enqueue(new Uint8Array(c));
          return;
        }
        if (info.pulls <= 21) {
          controller.enqueue(new Uint8Array(Buffer.alloc(1024, 0x42)));
          return;
        }
        controller.close();
      },
      cancel() { info.cancelled = true; },
    });
    const mock = makeFetchMock(function () {
      return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    });
    const client = createMetadataClient({
      fetchImpl: mock.fetchImpl,
      maxPdfBytes: 2048,
      sleepImpl: async function () {},
    });
    const err = await expectReject(client.downloadArxivPdf('2303.11366'), 413, 'pdf_too_large');
    must(err.status === 413 && err.code === 'pdf_too_large', '超限应 413 pdf_too_large');
    must(info.pulls < 21 && info.pulls <= 6, '应尽早停止拉取，实际 pulls=' + info.pulls);
    must(info.cancelled === true, '超限后应 cancel 流');
    const src = fs.readFileSync(repoFile('app/paper-metadata.js'), 'utf8');
    must(src.includes('100 * 1024 * 1024'), 'paper-metadata.js 应保留默认 100MB 上限字面量');
    const emptyDir = tmp('meta166');
    const snap = snapshotDir(emptyDir);
    eq(Object.keys(snap).length, 0, 'client 不应写盘');
  });

  /* ================= T-179 ================= */
  await ta('T-179 POST /fetch 请求体严格校验与参数边界', async () => {
    const mock = makeFetchMock(function (url) {
      if (url.startsWith('https://export.arxiv.org/api/query'))
        return new Response(makeAtomXml({ arxivId: '2303.11366', title: 'Valid 179' }), {
          status: 200, headers: { 'Content-Type': 'application/atom+xml' },
        });
      return null;
    });
    let srv = null;
    try {
      srv = await startIsolatedServer(T, { metadataFetchImpl: mock.fetchImpl });
      const before = snapshotDir(srv.root);
      const cases = [
        { body: {}, status: 400, code: 'fetch_target_required' },
        { body: { doi: '10.1234/a', arxiv: '2303.11366' }, status: 400, code: 'fetch_target_required' },
        { body: { doi: '10.1234/a', pdf: 'yes' }, status: 422, code: 'invalid_fetch_body' },
        { body: { doi: '10.1234/a', tags: 'ml' }, status: 422, code: 'invalid_fetch_body' },
        { body: { doi: '10.1234/a', evilExtraKey: 1 }, status: 422, code: 'invalid_fetch_body' },
        { body: [1], status: 422, code: 'invalid_fetch_body' },
        { body: { doi: 'not-a-doi' }, status: 422, code: 'invalid_doi' },
        { body: { arxiv: 'not-arxiv' }, status: 422, code: 'invalid_arxiv_id' },
      ];
      for (const c of cases) {
        const r = await req(srv.base, '/api/paper-library/fetch', { method: 'POST', json: c.body });
        await assertApiError(r, c.status, c.code);
      }
      const rNull = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', raw: 'null', contentType: 'application/json',
      });
      await assertApiError(rNull, 400, 'invalid_json');
      const after = snapshotDir(srv.root);
      must(equalSnapshots(before, after),
        '非法请求前后库文件不应变化：' + diffSnapshots(before, after).join(','));
      eq(mock.calls.length, 0, '非法请求不得发外网');
      const ok = await req(srv.base, '/api/paper-library/fetch', {
        method: 'POST', json: { arxiv: 'https://arxiv.org/abs/2303.11366', pdf: false },
      });
      must(ok.status === 201 && ok.body.created === true, '正对照应 201 created，实得 ' + ok.status + ' ' + ok.text);
      eq(mock.calls.length, 1, '正对照应只发 1 次外网');
      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-180 ================= */
  await ta('T-180 arXiv 含 DOI 时的双向交叉去重', async () => {
    async function runDirection(mode) {
      let s = null;
      try {
        const mock = makeFetchMock(function (url) {
          if (url.startsWith('https://export.arxiv.org/api/query')) {
            return new Response(makeAtomXml({
              arxivId: '2303.11888',
              title: mode + ' Arxiv Paper',
              doi: '10.5555/Cross.99',
            }), { status: 200, headers: { 'Content-Type': 'application/atom+xml' } });
          }
          if (url.includes('api.crossref.org/works/')) {
            return crossrefResponse({ title: [mode + ' DOI Paper'], DOI: '10.5555/Cross.99' });
          }
          return null;
        });
        s = await startIsolatedServer(T, { metadataFetchImpl: mock.fetchImpl });
        const first = mode === 'forward'
          ? await req(s.base, '/api/paper-library/fetch', { method: 'POST', json: { arxiv: '2303.11888' } })
          : await req(s.base, '/api/paper-library/fetch', { method: 'POST', json: { doi: '10.5555/cross.99' } });
        must(first.status === 201 && first.body.created === true, mode + ' 首次应 201 created，实得 ' + first.status + ' ' + first.text);
        if (mode === 'forward') eq(first.body.paper.doi, '10.5555/cross.99', 'arXiv XML 含 DOI 应写入规范化 DOI');
        const id = first.body.paper.id;
        const callsFirst = mock.calls.length;
        const second = mode === 'forward'
          ? await req(s.base, '/api/paper-library/fetch', { method: 'POST', json: { doi: '10.5555/cross.99' } })
          : await req(s.base, '/api/paper-library/fetch', { method: 'POST', json: { arxiv: '2303.11888' } });
        must(second.status === 200 && second.body.created === false && second.body.deduped === true &&
          second.body.paper.id === id, mode + ' 第二次应去重命中同 id，实得 ' + second.status + ' ' + second.text);
        eq(dirNames(path.join(s.root, 'papers')).length, 1, mode + ' 活跃论文目录应仍为 1');
        if (mode === 'forward') eq(mock.calls.length, callsFirst, '前向第二次命中 DOI 应零外网');
        else eq(mock.calls.length, callsFirst + 1, '反向第二次应抓一次 arXiv 后发现 DOI 交叉命中');
      } finally {
        try { if (s) await s.close(); } catch (_) {}
      }
    }
    await runDirection('forward');
    await runDirection('reverse');
  });

  /* ================= T-182 ================= */
  await ta('T-182 外部请求 User-Agent 与 PDF 重定向/SSRF 白名单', async () => {
    // ① UA
    const mock1 = makeFetchMock(function (url) {
      if (url.startsWith('https://api.crossref.org/works/'))
        return crossrefResponse({ title: ['UA DOI Paper'] });
      if (url.startsWith('https://export.arxiv.org/api/query'))
        return new Response(makeAtomXml({ arxivId: '2303.11366', title: 'UA arXiv Paper' }), {
          status: 200, headers: { 'Content-Type': 'application/atom+xml' },
        });
      if (url.startsWith('https://arxiv.org/pdf/')) return makePdfResponse(1, { marker: 'ua' });
      return null;
    });
    const client1 = makeMetadataClientWith(mock1.fetchImpl);
    await client1.fetchByDoi('10.1234/abc');
    await client1.fetchByArxiv('2303.11366');
    const buf1 = await client1.downloadArxivPdf('2303.11366');
    must(Buffer.isBuffer(buf1) && buf1.subarray(0, 5).toString('latin1') === '%PDF-', 'downloadArxivPdf 应返回 PDF Buffer');
    eq(mock1.calls.length, 3, '三次外部请求');
    for (const c of mock1.calls) {
      const ua = headerValue(c.headers, 'user-agent');
      must(ua.startsWith('lxp-paper-library/1'), 'User-Agent 应以 lxp-paper-library/1 开头，实得 ' + ua);
    }
    eq(mock1.calls[2].init.redirect, 'manual', 'PDF 请求应 redirect: manual');

    // ② 内网重定向拒绝且不发起第二次请求
    const mock2 = makeFetchMock(function () {
      return new Response(null, { status: 302, headers: { Location: 'http://169.254.169.254/latest/meta-data' } });
    });
    const client2 = makeMetadataClientWith(mock2.fetchImpl);
    const err2 = await expectReject(client2.downloadArxivPdf('2303.11366'), 502, 'pdf_redirect_forbidden');
    must(err2.code === 'pdf_redirect_forbidden', '应 pdf_redirect_forbidden');
    eq(mock2.calls.length, 1, '被拒主机不得发起请求');
    for (const c of mock2.calls) {
      const host = new URL(c.url).hostname;
      must(['arxiv.org', 'www.arxiv.org', 'export.arxiv.org'].includes(host),
        '请求主机必须白名单，实得 ' + host);
    }

    // ③ 白名单 https 重定向跟随成功
    const mock3 = makeFetchMock(function (url, init, n) {
      if (n === 1) return new Response(null, { status: 302, headers: { Location: 'https://arxiv.org/pdf/2303.11366v2' } });
      return makePdfResponse(1, { marker: 'redirected' });
    });
    const client3 = makeMetadataClientWith(mock3.fetchImpl);
    const buf3 = await client3.downloadArxivPdf('2303.11366');
    must(Buffer.isBuffer(buf3) && buf3.subarray(0, 5).toString('latin1') === '%PDF-', '跟随重定向应返回 PDF');
    eq(mock3.calls.length, 2, '应两次请求');
    eq(mock3.calls[1].url, 'https://arxiv.org/pdf/2303.11366v2', '第二跳应为重定向目标 URL');

    // ④ 连续 4 次 302 → 拒绝，总请求 ≤4
    const hops = [
      'https://arxiv.org/pdf/2303.11366v2',
      'https://export.arxiv.org/pdf/2303.11366v2',
      'https://www.arxiv.org/pdf/2303.11366v2',
      'https://arxiv.org/pdf/2303.11366v3',
    ];
    const mock4 = makeFetchMock(function (url, init, n) {
      return new Response(null, { status: 302, headers: { Location: hops[Math.min(n - 1, hops.length - 1)] } });
    });
    const client4 = makeMetadataClientWith(mock4.fetchImpl);
    const err4 = await expectReject(client4.downloadArxivPdf('2303.11366'), 502, 'pdf_redirect_forbidden');
    must(err4.code === 'pdf_redirect_forbidden', '超限重定向应 pdf_redirect_forbidden');
    must(mock4.calls.length <= 4, '总请求次数应 ≤4，实得 ' + mock4.calls.length);
    eq(mock4.calls.length, 4, '应为 4 次尝试');
  });
}
