/**
 * paper-metadata.js · 切片 3 外部元数据解析与抓取客户端（DOI / arXiv）
 * ------------------------------------------------------------
 * 纯函数 + 外网客户端：
 *   normalizeDoi / normalizeDoiSafe（保留切片 4 依赖的旧实现逐行行为）
 *   parseArxivId / looksLikeArxiv / parseCrossrefJson / parseArxivAtomXml
 *   createMetadataClient（超时 + 最多重试 1 次 + UA + XXE 拒绝 + PDF 流式上限 + 重定向白名单）
 * 测试可注入 fetchImpl / sleepImpl / timeouts / maxPdfBytes。
 */
function err(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  if (extra) Object.assign(e, extra);
  return e;
}

export function normalizeDoi(input) {
  if (typeof input !== 'string') throw err(422, 'invalid_doi：DOI 必须是字符串', { code: 'invalid_doi' });
  let s = input.trim();
  if (!s) throw err(422, 'invalid_doi：DOI 为空', { code: 'invalid_doi' });
  while (true) {
    if (/^doi:/i.test(s)) { s = s.slice(4).trim(); continue; }
    const m = /^https?:\/\/(?:dx\.)?doi\.org\/(.+)$/i.exec(s);
    if (m) { s = m[1].trim(); continue; }
    break;
  }
  if (!s || s.length > 250 || /[\s<>]/.test(s))
    throw err(422, 'invalid_doi：DOI 格式非法', { code: 'invalid_doi' });
  s = s.toLowerCase();
  if (!/^10\.\d{4,9}\/\S+$/.test(s))
    throw err(422, 'invalid_doi：DOI 格式非法', { code: 'invalid_doi' });
  return s;
}

export function normalizeDoiSafe(input) {
  try { return normalizeDoi(input); } catch (_) { return ''; }
}

function metaErr(status, code, message, extra) {
  const raw = String(message == null ? code : message);
  const msg = raw.indexOf(code + '：') === 0 ? raw : (code + '：' + raw);
  const e = new Error(msg);
  e.status = status;
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

const ARXIV_HOSTS = new Set(['arxiv.org', 'www.arxiv.org', 'export.arxiv.org']);

export function parseArxivId(input) {
  if (typeof input !== 'string')
    throw metaErr(422, 'invalid_arxiv_id', 'invalid_arxiv_id：arXiv 编号必须是字符串');
  let s = input.trim();
  if (!s) throw metaErr(422, 'invalid_arxiv_id', 'invalid_arxiv_id：arXiv 编号为空');
  for (let i = 0; i < 4 && /^arxiv:\s*/i.test(s); i++) {
    s = s.replace(/^arxiv:\s*/i, '').trim();
  }
  if (!s) throw metaErr(422, 'invalid_arxiv_id', 'invalid_arxiv_id：arXiv 编号为空');
  if (/^https?:\/\//i.test(s)) {
    let u;
    try { u = new URL(s); } catch (_) {
      throw metaErr(422, 'invalid_arxiv_id', 'invalid_arxiv_id：URL 非法');
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:')
      throw metaErr(422, 'invalid_arxiv_id', 'invalid_arxiv_id：URL 协议非法');
    if (!ARXIV_HOSTS.has(u.hostname.toLowerCase()))
      throw metaErr(422, 'invalid_arxiv_id', 'invalid_arxiv_id：arXiv URL 主机不在白名单');
    const m = /^\/(abs|pdf)\/(.+)$/.exec(u.pathname);
    if (!m) throw metaErr(422, 'invalid_arxiv_id', 'invalid_arxiv_id：URL 路径非法');
    let idPart = m[2];
    if (m[1] === 'pdf' && /\.pdf$/i.test(idPart)) idPart = idPart.slice(0, -4);
    s = idPart;
  }
  let arxivId;
  let version = null;
  let m = /^(\d{2})(0[1-9]|1[0-2])\.(\d{4,5})(v(\d{1,3}))?$/.exec(s);
  if (m) {
    arxivId = m[1] + m[2] + '.' + m[3];
    version = m[5] ? 'v' + m[5] : null;
  } else {
    m = /^([A-Za-z][A-Za-z0-9-]*(?:\.[A-Za-z]{2})?)\/(\d{2})(0[1-9]|1[0-2])(\d{3})(v(\d{1,3}))?$/.exec(s);
    if (!m) throw metaErr(422, 'invalid_arxiv_id', 'invalid_arxiv_id：arXiv 编号格式非法');
    arxivId = m[1] + '/' + m[2] + m[3] + m[4];
    version = m[6] ? 'v' + m[6] : null;
  }
  return {
    arxivId,
    version,
    absUrl: 'https://arxiv.org/abs/' + arxivId,
    pdfUrl: 'https://arxiv.org/pdf/' + arxivId,
  };
}

export function looksLikeArxiv(input) {
  try { parseArxivId(input); return true; } catch (_) { return false; }
}

function cleanDoiText(input) {
  return normalizeDoiSafe(input);
}

export function parseCrossrefJson(json) {
  let m = null;
  if (json && typeof json === 'object' && !Array.isArray(json)) {
    if (json.message && typeof json.message === 'object' && !Array.isArray(json.message)) m = json.message;
    else if ('title' in json || 'DOI' in json || 'author' in json) m = json;
  }
  if (!m) throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：Crossref 响应结构非法');
  const rawTitle = Array.isArray(m.title) ? m.title[0] : m.title;
  if (typeof rawTitle !== 'string' || !rawTitle.trim())
    throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：缺少标题');
  const title = rawTitle.trim();
  const authors = [];
  const seenAuthors = new Set();
  const rawAuthors = Array.isArray(m.author) ? m.author : [];
  for (const c of rawAuthors) {
    if (!c || typeof c !== 'object') continue;
    const parts = [c.given, c.family]
      .filter(function (x) { return typeof x === 'string' && x.trim(); })
      .map(function (x) { return x.trim(); });
    let name = parts.length ? parts.join(' ') : '';
    if (!name && typeof c.name === 'string') name = c.name.trim();
    if (name && !seenAuthors.has(name)) {
      seenAuthors.add(name);
      authors.push(name);
    }
  }
  let year = null;
  for (const key of ['issued', 'published', 'created']) {
    const obj = m[key];
    const dp = obj && obj['date-parts'];
    if (!Array.isArray(dp) || !Array.isArray(dp[0]) || dp[0][0] == null) continue;
    const n = Number(dp[0][0]);
    if (Number.isFinite(n) && Number.isInteger(n)) { year = n; break; }
  }
  let venue = '';
  const ct = m['container-title'];
  const rawVenue = Array.isArray(ct) ? ct[0] : ct;
  if (typeof rawVenue === 'string') venue = rawVenue.trim();
  const doi = m.DOI != null ? cleanDoiText(m.DOI) : '';
  let url = '';
  if (typeof m.URL === 'string' && /^https?:\/\//i.test(m.URL.trim())) url = m.URL.trim();
  else if (doi) url = 'https://doi.org/' + doi;
  let abstract = '';
  if (typeof m.abstract === 'string') {
    abstract = m.abstract.slice(0, 100000).replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  }
  return {
    title,
    authors,
    year,
    venue,
    doi,
    arxivId: null,
    url,
    pdfUrl: null,
    abstract,
    source: 'doi',
  };
}

function decodeEntities(s) {
  return String(s == null ? '' : s)
    .replace(/&#(\d+);/g, function (m, n) {
      const cp = Number(n);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&#x([0-9a-f]+);/gi, function (m, h) {
      const cp = parseInt(h, 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    })
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function stripTags(s) {
  return String(s == null ? '' : s).replace(/<[^>]*>/g, ' ');
}

function cleanXmlText(s) {
  return decodeEntities(stripTags(s)).replace(/\s+/g, ' ').trim();
}

function firstTagText(block, localName) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + localName + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + localName + '\\s*>', 'i');
  const m = re.exec(String(block == null ? '' : block));
  return m ? cleanXmlText(m[1]) : '';
}

function allTagBlocks(block, localName) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + localName + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + localName + '\\s*>', 'gi');
  const out = [];
  let m;
  const text = String(block == null ? '' : block);
  while ((m = re.exec(text))) out.push(m[1]);
  return out;
}

function attrOf(block, tagLocal, attr) {
  const tagRe = new RegExp('<(?:[\\w.-]+:)?' + tagLocal + '\\b([^>]*)>', 'i');
  const tm = tagRe.exec(String(block == null ? '' : block));
  if (!tm) return '';
  const attrRe = new RegExp('(?:^|\\s)' + attr + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\')', 'i');
  const am = attrRe.exec(tm[1]);
  if (!am) return '';
  const raw = am[1] != null ? am[1] : (am[2] != null ? am[2] : '');
  return cleanXmlText(raw);
}

function firstLocalTagText(block, localName) {
  const re = new RegExp('<(?:[\\w.-]+:)?' + localName + '\\b[^>]*>([\\s\\S]*?)<\\/(?:[\\w.-]+:)?' + localName + '\\s*>', 'i');
  const m = re.exec(String(block == null ? '' : block));
  if (!m) return '';
  return decodeEntities(stripTags(m[1])).replace(/\s+/g, ' ').trim();
}

export function parseArxivAtomXml(xml, expectedArxivId) {
  if (typeof xml !== 'string')
    throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：XML 必须是字符串');
  if (/<!DOCTYPE/i.test(xml) || /<!ENTITY/i.test(xml))
    throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：XML 含 DOCTYPE/ENTITY 被拒绝', { detail: 'xml_doctype_forbidden' });
  if (!/<feed\b/i.test(xml))
    throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：缺少 feed 元素');
  if (!/<\/feed\s*>/i.test(xml))
    throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：feed 元素未闭合');
  const em = /<entry\b[^>]*>([\s\S]*?)<\/entry>/i.exec(xml);
  if (!em) {
    if (/<entry\b/i.test(xml))
      throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：entry 元素未闭合');
    throw metaErr(404, 'metadata_not_found', 'metadata_not_found：Atom feed 无 entry');
  }
  const entry = em[1];
  const title = firstTagText(entry, 'title');
  if (!title) throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：缺少标题');
  const authors = [];
  const seenAuthors = new Set();
  for (const ab of allTagBlocks(entry, 'author')) {
    const name = firstTagText(ab, 'name');
    if (name && !seenAuthors.has(name)) {
      seenAuthors.add(name);
      authors.push(name);
    }
  }
  const published = firstTagText(entry, 'published');
  const ym = /^(\d{4})/.exec(published);
  let year = ym ? Number(ym[1]) : null;
  if (year != null && (year < 1840 || year > 2200)) year = null;
  const abstract = firstTagText(entry, 'summary');
  const rawDoi = firstLocalTagText(entry, 'doi');
  let doi = '';
  if (rawDoi) {
    try { doi = normalizeDoiSafe(rawDoi); } catch (_) { doi = ''; }
  }
  let venue = attrOf(entry, 'primary_category', 'term');
  if (!venue) venue = attrOf(entry, 'category', 'term');
  let arxivId = typeof expectedArxivId === 'string' && expectedArxivId.trim() ? expectedArxivId.trim() : null;
  if (!arxivId) {
    const idText = firstTagText(entry, 'id');
    if (idText) {
      try { arxivId = parseArxivId(idText).arxivId; } catch (_) { arxivId = null; }
    }
  }
  if (!arxivId) throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：缺少 arXiv 编号');
  return {
    title,
    authors,
    year,
    venue,
    doi,
    arxivId,
    url: 'https://arxiv.org/abs/' + arxivId,
    pdfUrl: 'https://arxiv.org/pdf/' + arxivId,
    abstract,
    source: 'arxiv',
  };
}

const DEFAULT_MAX_PDF_BYTES = 100 * 1024 * 1024;

function getHeader(res, name) {
  if (!res) return null;
  const h = res.headers;
  if (h && typeof h.get === 'function') {
    const v = h.get(name);
    return v == null ? null : String(v);
  }
  if (h && typeof h === 'object') {
    for (const k of Object.keys(h)) {
      if (k.toLowerCase() === name.toLowerCase()) return h[k] == null ? null : String(h[k]);
    }
  }
  return null;
}

export function createMetadataClient(opts = {}) {
  const o = opts || {};
  const rawMaxPdf = o.maxPdfBytes != null ? Number(o.maxPdfBytes) : DEFAULT_MAX_PDF_BYTES;
  const cfg = {
    userAgent: o.userAgent || 'lxp-paper-library/1',
    timeouts: Object.assign({ doiMs: 10000, arxivMs: 12000, pdfMs: 60000 }, o.timeouts || {}),
    maxPdfBytes: Number.isFinite(rawMaxPdf) && rawMaxPdf > 0 ? rawMaxPdf : DEFAULT_MAX_PDF_BYTES,
    backoffMs: o.backoffMs != null ? Number(o.backoffMs) : 500,
    maxRetries: 1,
    maxPdfRedirects: o.maxRedirects != null && Number.isFinite(Number(o.maxRedirects)) ? Number(o.maxRedirects) : 3,
    maxJsonBytes: o.maxJsonBytes != null && Number.isFinite(Number(o.maxJsonBytes)) ? Number(o.maxJsonBytes) : 10 * 1024 * 1024,
  };
  const sleepImpl = typeof o.sleepImpl === 'function'
    ? o.sleepImpl
    : function (ms) { return new Promise(function (resolve) { setTimeout(resolve, ms); }); };

  function activeFetch() {
    return typeof o.fetchImpl === 'function' ? o.fetchImpl : globalThis.fetch;
  }

  async function readPdfResponse(res) {
    const chunks = [];
    let total = 0;
    function pushChunk(value) {
      const b = Buffer.isBuffer(value) ? value : Buffer.from(value);
      chunks.push(b);
      total += b.length;
      return total > cfg.maxPdfBytes;
    }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      try {
        while (true) {
          const r = await reader.read();
          if (r.done) break;
          if (r.value == null) continue;
          if (pushChunk(r.value)) {
            try { await reader.cancel(); } catch (_) {}
            throw metaErr(413, 'pdf_too_large', 'pdf_too_large：超过大小上限');
          }
        }
      } catch (e) {
        if (e && e.status) throw e;
        throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：PDF 流读取失败');
      }
    } else if (res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
      try {
        for await (const value of res.body) {
          if (value == null) continue;
          if (pushChunk(value)) throw metaErr(413, 'pdf_too_large', 'pdf_too_large：超过大小上限');
        }
      } catch (e) {
        if (e && e.status) throw e;
        throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：PDF 流读取失败');
      }
    } else if (typeof res.arrayBuffer === 'function') {
      let ab;
      try { ab = await res.arrayBuffer(); } catch (_) {
        throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：PDF 读取失败');
      }
      const buf = Buffer.from(ab);
      if (buf.length > cfg.maxPdfBytes)
        throw metaErr(413, 'pdf_too_large', 'pdf_too_large：超过大小上限');
      chunks.push(buf);
    } else {
      throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：PDF 响应不可读');
    }
    const buf = Buffer.concat(chunks);
    if (buf.subarray(0, 5).toString('latin1') !== '%PDF-')
      throw metaErr(422, 'not_a_pdf', 'not_a_pdf：响应不是 PDF');
    return buf;
  }

  async function requestWithPolicy(url, kind, policy) {
    const p = policy || {};
    const timeoutMs = Number.isFinite(Number(p.timeoutMs)) && Number(p.timeoutMs) > 0 ? Number(p.timeoutMs) : 10000;
    for (let attempt = 1; attempt <= cfg.maxRetries + 1; attempt++) {
      const ac = new AbortController();
      const timer = setTimeout(function () { try { ac.abort(); } catch (_) {} }, timeoutMs);
      try { if (timer && typeof timer.unref === 'function') timer.unref(); } catch (_) {}
      let res = null;
      let fetchErr = null;
      let timedOut = false;
      try {
        const headers = {
          'User-Agent': cfg.userAgent,
          Accept: kind === 'pdf' ? 'application/pdf' : (kind === 'xml' ? 'application/atom+xml' : 'application/json'),
        };
        const init = { method: 'GET', headers, signal: ac.signal };
        if (kind === 'pdf') init.redirect = 'manual';
        const fetchImpl = activeFetch();
        if (typeof fetchImpl !== 'function') throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：fetch 不可用');
        res = await fetchImpl(url, init);
      } catch (e) {
        fetchErr = e;
        timedOut = !!(e && e.name === 'AbortError') || ac.signal.aborted;
      } finally {
        clearTimeout(timer);
      }
      if (fetchErr) {
        if (fetchErr && fetchErr.status && fetchErr.code) throw fetchErr;
        if (attempt <= cfg.maxRetries) {
          try { await sleepImpl(cfg.backoffMs); } catch (_) {}
          continue;
        }
        if (timedOut) throw metaErr(504, 'metadata_fetch_failed', 'metadata_fetch_failed：请求超时');
        throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：网络错误');
      }
      const status = res && typeof res.status === 'number' ? res.status : 0;
      if (status === 404)
        throw metaErr(404, 'metadata_not_found', 'metadata_not_found：远端未找到（HTTP 404）');
      if (status === 429 || status >= 500) {
        if (attempt <= cfg.maxRetries) {
          try { await sleepImpl(cfg.backoffMs); } catch (_) {}
          continue;
        }
        throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：远端返回 HTTP ' + status, { detail: 'HTTP ' + status });
      }
      if (status < 200 || status >= 300) {
        if (kind === 'pdf' && (status === 301 || status === 302 || status === 303 || status === 307 || status === 308))
          return { redirect: true, status: status, location: getHeader(res, 'location') };
        throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：远端返回 HTTP ' + status, { detail: 'HTTP ' + status });
      }

      if (kind === 'json') {
        if (typeof res.text === 'function') {
          let text;
          try { text = await res.text(); } catch (_) {
            throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：读取响应失败');
          }
          if (typeof text !== 'string') text = String(text == null ? '' : text);
          if (text.length > cfg.maxJsonBytes)
            throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：响应过大');
          try { return JSON.parse(text); } catch (_) {
            throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：JSON 解析失败');
          }
        }
        if (typeof res.json === 'function') {
          try { return await res.json(); } catch (_) {
            throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：JSON 解析失败');
          }
        }
        throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：JSON 响应不可读');
      }

      if (kind === 'xml') {
        if (typeof res.text !== 'function')
          throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：XML 响应不可读');
        let text;
        try { text = await res.text(); } catch (_) {
          throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：读取响应失败');
        }
        if (typeof text !== 'string') text = String(text == null ? '' : text);
        if (text.length > cfg.maxJsonBytes)
          throw metaErr(502, 'metadata_parse_failed', 'metadata_parse_failed：响应过大');
        return { text: text };
      }

      if (kind === 'pdf') {
        const buffer = await readPdfResponse(res);
        return { buffer: buffer };
      }
      throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：未知响应类型');
    }
    throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：请求失败');
  }

  async function fetchByDoi(input) {
    const d = normalizeDoi(input);
    const raw = await requestWithPolicy(
      'https://api.crossref.org/works/' + encodeURIComponent(d),
      'json',
      { timeoutMs: cfg.timeouts.doiMs }
    );
    return parseCrossrefJson(raw);
  }

  async function fetchByArxiv(input) {
    const a = parseArxivId(input);
    const out = await requestWithPolicy(
      'https://export.arxiv.org/api/query?id_list=' + encodeURIComponent(a.arxivId),
      'xml',
      { timeoutMs: cfg.timeouts.arxivMs, expectedArxivId: a.arxivId }
    );
    return parseArxivAtomXml(out.text, a.arxivId);
  }

  async function downloadArxivPdf(input) {
    const a = parseArxivId(input);
    let url = 'https://arxiv.org/pdf/' + a.arxivId;
    for (let hop = 0; hop <= cfg.maxPdfRedirects; hop++) {
      const r = await requestWithPolicy(url, 'pdf', { timeoutMs: cfg.timeouts.pdfMs, manualRedirect: true });
      if (r && r.buffer) return r.buffer;
      if (r && r.redirect) {
        const loc = r.location;
        if (!loc)
          throw metaErr(502, 'pdf_redirect_forbidden', 'pdf_redirect_forbidden：重定向缺少 Location');
        let next;
        try { next = new URL(loc, url); } catch (_) {
          throw metaErr(502, 'pdf_redirect_forbidden', 'pdf_redirect_forbidden：重定向地址非法');
        }
        if (next.protocol !== 'https:' || !ARXIV_HOSTS.has(next.hostname.toLowerCase()))
          throw metaErr(502, 'pdf_redirect_forbidden', 'pdf_redirect_forbidden：重定向目标不在白名单');
        url = next.href;
        continue;
      }
      throw metaErr(502, 'metadata_fetch_failed', 'metadata_fetch_failed：PDF 响应异常');
    }
    throw metaErr(502, 'pdf_redirect_forbidden', 'pdf_redirect_forbidden：重定向次数超过上限');
  }

  return { fetchByDoi, fetchByArxiv, downloadArxivPdf };
}
