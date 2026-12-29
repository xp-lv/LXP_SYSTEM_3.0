/**
 * paper-migration.js · 切片 4 Zotero 只读迁移（M07）
 * ------------------------------------------------------------
 * 只读：向 Zotero 发出的请求全部集中在 zoteroGet()，method 字面量固定 'GET'；
 * 绝不修改 Zotero；不迁子笔记/批注（D-27）；先完整采集再写库；单条失败不中断整批；
 * 幂等匹配顺序 sourceId → doi → pdfSha256；只补缺失 PDF；报告纯 JSON 可序列化。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { normalizeDoiSafe } from './paper-metadata.js';

export const ZOTERO_LOCAL_DEFAULT = 'http://127.0.0.1:23119';

function fail(status, code, message, extra) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}
function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function pick(raw, keys) {
  if (!raw || typeof raw !== 'object') return undefined;
  for (const k of keys) {
    if (raw[k] != null && raw[k] !== '') return raw[k];
  }
  return undefined;
}
function firstNonEmpty() {
  for (let i = 0; i < arguments.length; i++) {
    const v = arguments[i];
    if (v != null && String(v).trim() !== '') return String(v).trim();
  }
  return '';
}
function topType(raw) {
  if (!raw || typeof raw !== 'object') return '';
  const t = raw.itemType != null ? raw.itemType : raw.type;
  return t == null ? '' : String(t);
}
function isSkippedTop(raw) {
  const t = topType(raw);
  return t === 'note' || t === 'attachment' || t === 'annotation';
}
function isPdfBytes(buf) {
  return Buffer.isBuffer(buf) && buf.length > 0 && buf.subarray(0, 1024).indexOf(Buffer.from('%PDF-')) >= 0;
}
function toBuffer(v) {
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v);
  return null;
}

/* 纯字段映射：兼容 Zotero API JSON / CSL-JSON / BetterBibTeX JSON 三种形态。 */
export function extractZoteroFields(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    throw fail(422, 'zotero_item_invalid', 'Zotero 条目结构非法');
  const zoteroKey = String(
    pick(raw, ['key']) != null ? pick(raw, ['key'])
      : (pick(raw, ['id']) != null ? pick(raw, ['id']) : ('csl_' + sha256hex(Buffer.from(JSON.stringify(raw), 'utf8')).slice(0, 12)))
  );
  const itemType = String(pick(raw, ['itemType', 'type']) || '');
  let title = String(pick(raw, ['title']) == null ? '' : pick(raw, ['title'])).trim();
  if (!title) title = '未命名条目 ' + zoteroKey;

  const authors = [];
  function pushAuthor(s) {
    const v = String(s == null ? '' : s).trim();
    if (v) authors.push(v);
  }
  if (Array.isArray(raw.creators)) {
    for (const c of raw.creators) {
      if (c && typeof c === 'object') {
        const name = c.name != null ? String(c.name).trim() : '';
        if (name) pushAuthor(name);
        else pushAuthor([c.firstName, c.lastName].filter(function (x) { return x != null && String(x).trim() !== ''; }).map(String).join(' '));
      } else pushAuthor(c);
    }
  } else if (Array.isArray(raw.author)) {
    for (const a of raw.author) {
      if (a && typeof a === 'object') {
        if (a.literal != null && String(a.literal).trim() !== '') pushAuthor(a.literal);
        else pushAuthor([a.family, a.given].filter(function (x) { return x != null && String(x).trim() !== ''; }).map(String).join(' '));
      } else pushAuthor(a);
    }
  }

  let year = null;
  if (raw.issued && typeof raw.issued === 'object' && Array.isArray(raw.issued['date-parts'])) {
    const first = raw.issued['date-parts'][0];
    if (Array.isArray(first) && first.length && first[0] != null && Number.isFinite(Number(first[0])))
      year = Math.trunc(Number(first[0]));
  }
  if (year == null) {
    const sources = [raw.date, raw.year, typeof raw.issued === 'string' ? raw.issued : null, raw.published];
    for (const src of sources) {
      if (src == null) continue;
      const m = /(\d{4})/.exec(String(src));
      if (m) { year = Number(m[1]); break; }
    }
  }

  const venue = firstNonEmpty(raw.publicationTitle, raw.proceedingsTitle, raw.bookTitle, raw.containerTitle, raw['container-title']);
  const doi = normalizeDoiSafe(raw.DOI != null ? raw.DOI : raw.doi);
  let url = '';
  const rawUrl = raw.url != null ? raw.url : raw.URL;
  if (typeof rawUrl === 'string' && /^https?:\/\//i.test(rawUrl.trim())) url = rawUrl.trim();
  const abstract = String(raw.abstractNote != null ? raw.abstractNote : (raw.abstract != null ? raw.abstract : ''));

  const tags = [];
  const seenTags = new Set();
  if (Array.isArray(raw.tags)) {
    for (const x of raw.tags) {
      let s = '';
      if (x && typeof x === 'object') s = String(x.tag == null ? '' : x.tag).trim();
      else s = String(x == null ? '' : x).trim();
      if (!s || seenTags.has(s)) continue;
      seenTags.add(s);
      tags.push(s);
    }
  }
  const sourceDateAdded = raw.dateAdded ? String(raw.dateAdded) : null;

  return {
    zoteroKey,
    itemType,
    title,
    authors,
    year,
    venue,
    doi,
    url,
    abstract,
    tags,
    sourceDateAdded,
    pdfCandidates: [],
    ignoredChildrenCount: 0,
  };
}

/* 唯一网络出口：向 Zotero 只发 GET；method 字面量写死，函数签名不接收 method。 */
async function zoteroGet(url, o) {
  const opts = o || {};
  const fetchImpl = opts.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== 'function')
    throw fail(502, 'zotero_local_api_error', 'fetch 不可用');
  const ac = new AbortController();
  const timeoutMs = opts.timeoutMs != null ? opts.timeoutMs : 15000;
  const timer = setTimeout(function () { ac.abort(); }, timeoutMs);
  try {
    return await fetchImpl(url, {
      method: 'GET',
      headers: {
        'Zotero-Allowed-Request': 'true',
        Accept: opts.accept || 'application/json',
      },
      signal: ac.signal,
    });
  } catch (e) {
    if (e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'))
      throw fail(504, 'zotero_local_api_timeout', 'Zotero Local API 请求超时');
    throw fail(502, 'zotero_local_api_error', 'Zotero Local API 请求失败：' + String(e && e.message || e));
  } finally {
    clearTimeout(timer);
  }
}

function isPdfChildChild(child) {
  if (!child || typeof child !== 'object' || child.itemType !== 'attachment') return false;
  const ct = String(child.contentType || '').trim().toLowerCase();
  if (ct === 'application/pdf') return true;
  if (!ct && /\.pdf$/i.test(String(child.filename || ''))) return true;
  return false;
}

function attachItemFetcher(item, fetchPdfBytes) {
  Object.defineProperty(item, 'fetchPdfBytes', {
    value: function (attKey) {
      const k = attKey || (item.pdfCandidates[0] && item.pdfCandidates[0].attachmentKey);
      return fetchPdfBytes(k);
    },
    enumerable: false,
    configurable: true,
    writable: true,
  });
}
function attachCandidateGetters(item, fetchPdfBytes) {
  for (const cand of item.pdfCandidates) {
    Object.defineProperty(cand, 'getBytes', {
      value: function () { return fetchPdfBytes(cand.attachmentKey); },
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  attachItemFetcher(item, fetchPdfBytes);
}

export async function collectZoteroItems(source, opts = {}) {
  if (!source || typeof source !== 'object' || Array.isArray(source))
    throw fail(422, 'invalid_source', 'source 非法');
  const o = opts || {};
  const fetchImpl = o.fetchImpl;
  const timeoutMs = o.timeoutMs != null ? o.timeoutMs : 15000;
  const pdfTimeoutMs = o.pdfTimeoutMs != null ? o.pdfTimeoutMs : 30000;
  const items = [];
  const warnings = [];
  let ignoredTopLevel = 0;

  if (source.type === 'local-api') {
    let base = String(source.baseUrl || ZOTERO_LOCAL_DEFAULT).trim().replace(/\/+$/, '');
    if (!base) base = ZOTERO_LOCAL_DEFAULT;
    let originRoot;
    try {
      const u = new URL(base);
      originRoot = u.origin;
    } catch (e) {
      throw fail(422, 'invalid_source', 'source.baseUrl 非法');
    }
    const userID = source.userID != null ? Number(source.userID) : 0;
    if (!Number.isInteger(userID) || userID < 0)
      throw fail(422, 'invalid_source', 'source.userID 非法');
    const apiRoot = /\/api\/users\/\d+$/.test(base) ? base : (base + '/api/users/' + userID);

    const fetchPdfBytes = async function (attKey) {
      const key = encodeURIComponent(String(attKey || ''));
      let res = await zoteroGet(apiRoot + '/items/' + key + '/file', {
        fetchImpl, timeoutMs: pdfTimeoutMs, accept: '*/*',
      });
      if (res.status === 404) {
        res = await zoteroGet(originRoot + '/items/' + key + '/file', {
          fetchImpl, timeoutMs: pdfTimeoutMs, accept: '*/*',
        });
      }
      if (!res.ok)
        throw fail(502, 'zotero_pdf_fetch_failed', 'Zotero PDF 拉取失败 HTTP ' + res.status);
      let buf;
      try { buf = Buffer.from(await res.arrayBuffer()); }
      catch (e) { throw fail(502, 'zotero_pdf_fetch_failed', 'Zotero PDF 读取失败'); }
      if (!isPdfBytes(buf))
        throw fail(502, 'zotero_pdf_invalid', 'Zotero 附件不是 PDF');
      return buf;
    };

    let start = 0;
    while (true) {
      const url = apiRoot + '/items/top?limit=100&start=' + start + '&format=json';
      const res = await zoteroGet(url, { fetchImpl, timeoutMs });
      if (!res.ok)
        throw fail(502, 'zotero_local_api_error', 'Zotero Local API HTTP ' + res.status);
      let json;
      try { json = await res.json(); }
      catch (e) { throw fail(502, 'zotero_local_api_invalid_response', 'Zotero Local API 响应不是合法 JSON'); }
      const arr = Array.isArray(json) ? json : (json && Array.isArray(json.items) ? json.items : null);
      if (!arr) throw fail(502, 'zotero_local_api_invalid_response', 'Zotero Local API 响应非数组');

      for (const raw of arr) {
        if (isSkippedTop(raw)) { ignoredTopLevel++; continue; }
        const item = extractZoteroFields(raw);
        if (item.title === '未命名条目 ' + item.zoteroKey) warnings.push('title_fallback:' + item.zoteroKey);
        const zkey = item.zoteroKey;
        try {
          const cres = await zoteroGet(apiRoot + '/items/' + encodeURIComponent(zkey) + '/children?format=json', { fetchImpl, timeoutMs });
          if (!cres.ok) {
            warnings.push('children_unavailable:' + zkey);
          } else {
            let cjson = null;
            try { cjson = await cres.json(); } catch (_) { cjson = null; }
            if (!Array.isArray(cjson)) {
              warnings.push('children_unavailable:' + zkey);
            } else {
              for (const child of cjson) {
                if (isPdfChildChild(child)) {
                  item.pdfCandidates.push({
                    attachmentKey: String(child.key),
                    filename: String(child.filename || child.title || 'paper.pdf'),
                    contentType: String(child.contentType || 'application/pdf'),
                  });
                } else {
                  item.ignoredChildrenCount++;
                }
              }
            }
          }
        } catch (e) {
          warnings.push('children_unavailable:' + zkey);
        }
        attachCandidateGetters(item, fetchPdfBytes);
        items.push(item);
      }
      start += arr.length;
      if (arr.length < 100 || arr.length === 0 || start >= 50000) break;
    }
    return { items, ignoredTopLevel, warnings };
  }

  if (source.type === 'export-json') {
    if (typeof source.path !== 'string' || !source.path.trim())
      throw fail(422, 'invalid_source', 'source.path 必填');
    const filePath = path.resolve(source.path);
    let text;
    try { text = fs.readFileSync(filePath, 'utf8'); }
    catch (e) { throw fail(422, 'zotero_export_unreadable', 'Zotero 导出文件不可读'); }
    let parsed;
    try { parsed = JSON.parse(text); }
    catch (e) { throw fail(422, 'zotero_export_invalid_json', 'Zotero 导出文件不是合法 JSON'); }
    const arr = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : null);
    if (!arr) throw fail(422, 'zotero_export_invalid_json', 'Zotero 导出文件不是条目数组');
    const dir = path.dirname(filePath);
    const dirResolved = path.resolve(dir);
    let realDirResolved = null;
    try { realDirResolved = fs.realpathSync(dirResolved); } catch (_) { realDirResolved = null; }

    for (const raw of arr) {
      if (isSkippedTop(raw)) { ignoredTopLevel++; continue; }
      const item = extractZoteroFields(raw);
      if (item.title === '未命名条目 ' + item.zoteroKey) warnings.push('title_fallback:' + item.zoteroKey);
      const atts = Array.isArray(raw.attachments) ? raw.attachments : [];
      for (const rawAtt of atts) {
        const att = (typeof rawAtt === 'string') ? { path: rawAtt } : rawAtt;
        if (!att || typeof att !== 'object') { item.ignoredChildrenCount++; continue; }
        const ct = String(att.contentType || '').trim().toLowerCase();
        const fname = String(att.filename || (att.path ? path.basename(String(att.path)) : ''));
        const isPdf = ct === 'application/pdf' || /\.pdf$/i.test(String(att.filename || '')) || /\.pdf$/i.test(String(att.path || ''));
        if (!isPdf) { item.ignoredChildrenCount++; continue; }
        const cand = {
          attachmentKey: String(att.key != null ? att.key : (att.attachmentKey != null ? att.attachmentKey : (fname || ('att_' + item.pdfCandidates.length)))),
          filename: fname || 'paper.pdf',
          contentType: String(att.contentType || 'application/pdf'),
        };
        const keyPart = att.key != null ? String(att.key) : (att.attachmentKey != null ? String(att.attachmentKey) : '');
        const candidatePaths = [];
        /* 与 att.path 分支同一目录 containment：JSON 里的 filename/key 是外部输入，
           不得借 ../ 或绝对路径逃出导出目录读到本机任意 PDF。 */
        function pushCandidatePath(candidate) {
          const absPath = path.resolve(candidate);
          const relCheck = path.relative(dirResolved, absPath);
          if (relCheck === '' || (!relCheck.startsWith('..') && !path.isAbsolute(relCheck)))
            candidatePaths.push(absPath);
        }
        if (keyPart) pushCandidatePath(path.resolve(dirResolved, 'files', keyPart, cand.filename));
        pushCandidatePath(path.resolve(dirResolved, cand.filename));
        if (att.path != null && String(att.path).trim()) {
          pushCandidatePath(path.resolve(dirResolved, String(att.path)));
        }
        Object.defineProperty(cand, 'getBytes', {
          value: function () {
            for (const p of candidatePaths) {
              let isFile = false;
              try { isFile = fs.statSync(p).isFile(); } catch (_) { isFile = false; }
              if (!isFile) continue;
              /* 导出目录内的 symlink 也不得指向目录外 */
              if (realDirResolved) {
                let realPath = null;
                try { realPath = fs.realpathSync(p); } catch (_) { realPath = null; }
                const rc = realPath ? path.relative(realDirResolved, realPath) : '..';
                if (!(rc === '' || (!rc.startsWith('..') && !path.isAbsolute(rc)))) continue;
              }
              let buf;
              try { buf = fs.readFileSync(p); }
              catch (e) { throw fail(502, 'zotero_pdf_fetch_failed', '导出包内 PDF 读取失败'); }
              if (!isPdfBytes(buf)) throw fail(502, 'zotero_pdf_invalid', '导出包内 PDF 不是合法 PDF');
              return buf;
            }
            throw fail(502, 'zotero_pdf_fetch_failed', '导出包内未找到对应 PDF 文件');
          },
          enumerable: false,
          configurable: true,
          writable: true,
        });
        item.pdfCandidates.push(cand);
      }
      attachItemFetcher(item, async function (attKey) {
        const found = item.pdfCandidates.find(function (c) { return c.attachmentKey === attKey; });
        if (!found) throw fail(502, 'zotero_pdf_fetch_failed', '导出包内未找到对应 PDF 文件');
        return found.getBytes();
      });
      items.push(item);
    }
    return { items, ignoredTopLevel, warnings };
  }

  if (source.type === 'inline') {
    if (!Array.isArray(source.items)) throw fail(422, 'invalid_source', 'source.items 必须是数组');
    for (const raw of source.items) {
      if (isSkippedTop(raw)) { ignoredTopLevel++; continue; }
      const item = extractZoteroFields(raw);
      if (item.title === '未命名条目 ' + item.zoteroKey) warnings.push('title_fallback:' + item.zoteroKey);
      const rawB64 = raw.pdfBase64 != null ? raw.pdfBase64 : raw.pdfDataBase64;
      const atts = Array.isArray(raw.attachments) ? raw.attachments : null;
      if (atts) {
        for (const rawAtt of atts) {
          const att = (typeof rawAtt === 'string') ? { path: rawAtt } : rawAtt;
          if (!att || typeof att !== 'object') { item.ignoredChildrenCount++; continue; }
          const ct = String(att.contentType || '').trim().toLowerCase();
          const isPdf = ct === 'application/pdf' || /\.pdf$/i.test(String(att.filename || '')) || /\.pdf$/i.test(String(att.path || ''));
          if (!isPdf) { item.ignoredChildrenCount++; continue; }
          const cand = {
            attachmentKey: String(att.key != null ? att.key : (att.attachmentKey != null ? att.attachmentKey : 'inline_pdf_' + item.pdfCandidates.length)),
            filename: String(att.filename || 'paper.pdf'),
            contentType: String(att.contentType || 'application/pdf'),
          };
          const isFirst = item.pdfCandidates.length === 0;
          Object.defineProperty(cand, 'getBytes', {
            value: async function () {
              let b64 = null;
              if (att.pdfBase64 != null) b64 = att.pdfBase64;
              else if (att.pdfDataBase64 != null) b64 = att.pdfDataBase64;
              else if (isFirst && rawB64 != null) b64 = rawB64;
              if (b64 == null) throw fail(502, 'zotero_pdf_fetch_failed', 'inline 源只提供首个 PDF 字节');
              let buf;
              try { buf = Buffer.from(String(b64), 'base64'); }
              catch (_) { throw fail(502, 'zotero_pdf_invalid', 'inline PDF 字节解码失败'); }
              if (!isPdfBytes(buf)) throw fail(502, 'zotero_pdf_invalid', 'inline PDF 不是合法 PDF');
              return buf;
            },
            enumerable: false,
            configurable: true,
            writable: true,
          });
          item.pdfCandidates.push(cand);
        }
      } else if (rawB64 != null) {
        const cand = {
          attachmentKey: 'inline_pdf',
          filename: String(raw.pdfFilename || 'paper.pdf'),
          contentType: 'application/pdf',
        };
        Object.defineProperty(cand, 'getBytes', {
          value: async function () {
            let buf;
            try { buf = Buffer.from(String(rawB64), 'base64'); }
            catch (_) { throw fail(502, 'zotero_pdf_invalid', 'inline PDF 字节解码失败'); }
            if (!isPdfBytes(buf)) throw fail(502, 'zotero_pdf_invalid', 'inline PDF 不是合法 PDF');
            return buf;
          },
          enumerable: false,
          configurable: true,
          writable: true,
        });
        item.pdfCandidates.push(cand);
      }
      attachItemFetcher(item, async function (attKey) {
        const found = item.pdfCandidates.find(function (c) { return c.attachmentKey === attKey; });
        if (!found) throw fail(502, 'zotero_pdf_fetch_failed', 'inline 源未提供该 PDF');
        return found.getBytes();
      });
      items.push(item);
    }
    return { items, ignoredTopLevel, warnings };
  }

  throw fail(422, 'invalid_source', 'source.type 非法');
}

function persistMigrationReport(store, migrationId, report) {
  try {
    const rootDir = store.getRootDir();
    const adir = path.join(rootDir, '_audit');
    try { fs.mkdirSync(adir, { recursive: true }); } catch (_) {}
    const file = path.join(adir, 'migration-' + migrationId + '.json');
    const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
    try {
      fs.writeFileSync(tmp, JSON.stringify(report, null, 2) + '\n');
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch (_) {}
      throw e;
    }
  } catch (e) {
    report.persistedError = String(e && e.message || e);
    try { console.warn('[paper-migration:report]', report.persistedError); } catch (_) {}
  }
}

export async function runZoteroMigration(opts) {
  const o = opts || {};
  const source = o.source;
  const dryRun = o.dryRun !== false;
  const attachToTasks = o.attachToTasks === true;
  const store = o.store;
  const attachmentsStore = o.attachmentsStore || null;
  const actor = o.actor || 'user';
  const migrationId = o.migrationId || ('pm_' + crypto.randomUUID());
  const writeReportFile = o.writeReportFile !== false;
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  const stats = {
    totalItems: 0,
    ...(dryRun ? { wouldCreate: 0, wouldSkip: 0 } : {}),
    created: 0,
    skippedExisting: 0,
    linkedPdfs: 0,
    pdfFailed: 0,
    failed: 0,
    extraPdfsSkipped: 0,
    ignoredChildren: 0,
    matchedBySourceId: 0,
    matchedByDoi: 0,
    matchedByPdfSha: 0,
  };
  const items = [];
  const taskLinks = { enabled: false, created: 0, skipped: 0, failed: 0, details: [] };
  const sourceType = source && typeof source === 'object' ? source.type : undefined;

  let collected;
  try {
    collected = await collectZoteroItems(source, {
      fetchImpl: o.fetchImpl,
      timeoutMs: o.timeoutMs,
      pdfTimeoutMs: o.pdfTimeoutMs,
    });
  } catch (e) {
    const errorStatus = (typeof e.status === 'number' && e.status >= 400 && e.status < 600) ? e.status : 502;
    const errorCode = e && e.code ? String(e.code) : 'migration_failed';
    const report = {
      migrationId,
      dryRun,
      status: 'failed',
      sourceType,
      startedAt,
      finishedAt: new Date().toISOString(),
      durationMs: Date.now() - startedMs,
      error: String(e && e.message || e),
      errorStatus,
      errorCode,
      stats,
      items: [],
      taskLinks,
    };
    if (!dryRun && writeReportFile && store && typeof store.getRootDir === 'function')
      persistMigrationReport(store, migrationId, report);
    return report;
  }

  let cached = [];
  try {
    cached = store.listPapers({});
  } catch (e) {
    cached = [];
  }
  stats.totalItems = collected.items.length;

  function bumpMatched(matchedBy) {
    if (matchedBy === 'sourceId') stats.matchedBySourceId++;
    else if (matchedBy === 'doi') stats.matchedByDoi++;
    else if (matchedBy === 'pdfSha256') stats.matchedByPdfSha++;
  }

  for (const item of collected.items) {
    try {
      stats.ignoredChildren += item.ignoredChildrenCount || 0;
      stats.extraPdfsSkipped += Math.max(0, (item.pdfCandidates ? item.pdfCandidates.length : 0) - 1);

      let hit = cached.find(function (p) { return p.sourceId === 'zotero:' + item.zoteroKey; }) || null;
      let matchedBy = hit ? 'sourceId' : null;

      if (!hit && item.doi) {
        const nd = normalizeDoiSafe(item.doi);
        if (nd) {
          const found = cached.find(function (p) { return p.doi && normalizeDoiSafe(p.doi) === nd; });
          if (found) { hit = found; matchedBy = 'doi'; }
        }
      }

      let pdfBuf0 = null;
      let pdfFetchErr0 = null;
      async function loadPdf0() {
        if (pdfBuf0) return pdfBuf0;
        if (pdfFetchErr0) throw pdfFetchErr0;
        try {
          const cand = item.pdfCandidates[0];
          const raw = await cand.getBytes();
          const buf = toBuffer(raw);
          if (!isPdfBytes(buf)) throw fail(502, 'zotero_pdf_invalid', 'PDF 附件内容非法');
          pdfBuf0 = buf;
          return buf;
        } catch (e) {
          pdfFetchErr0 = e || new Error('PDF 拉取失败');
          throw pdfFetchErr0;
        }
      }

      if (!dryRun && !hit && item.pdfCandidates && item.pdfCandidates.length > 0) {
        try {
          const buf = await loadPdf0();
          const hex = sha256hex(buf);
          const found = cached.find(function (p) { return p.pdf && p.pdf.id === 'sha256:' + hex; });
          if (found) { hit = found; matchedBy = 'pdfSha256'; }
        } catch (e) {
          /* 第 ③ 步失败不抛出：后续建元数据论文时记 pdfError */
        }
      }

      if (hit) {
        if (dryRun) {
          stats.wouldSkip++;
          bumpMatched(matchedBy);
          items.push({
            zoteroKey: item.zoteroKey,
            title: item.title,
            action: 'wouldSkip',
            paperId: hit.id,
            matchedBy,
          });
        } else {
          stats.skippedExisting++;
          bumpMatched(matchedBy);
          let pdfAttached = !!hit.pdf;
          let pdfError = null;
          if (!hit.pdf && item.pdfCandidates && item.pdfCandidates.length > 0) {
            try {
              const buf = await loadPdf0();
              const updated = store.uploadPdf(hit.id, buf, item.pdfCandidates[0].filename, { actor });
              stats.linkedPdfs++;
              pdfAttached = true;
              const idx = cached.findIndex(function (p) { return p.id === hit.id; });
              if (idx >= 0) cached[idx] = updated;
            } catch (e) {
              stats.pdfFailed++;
              pdfError = String(e && e.message || e);
            }
          }
          items.push({
            zoteroKey: item.zoteroKey,
            title: item.title,
            action: 'skippedExisting',
            paperId: hit.id,
            matchedBy,
            ...(pdfAttached ? { pdfAttached: true } : {}),
            ...(pdfError ? { pdfError } : {}),
          });
        }
        continue;
      }

      if (dryRun) {
        stats.wouldCreate++;
        items.push({
          zoteroKey: item.zoteroKey,
          title: item.title,
          action: 'wouldCreate',
        });
        continue;
      }

      const created = store.createPaper({
        title: item.title,
        authors: item.authors,
        year: item.year,
        venue: item.venue,
        doi: item.doi,
        url: item.url,
        abstract: item.abstract,
        tags: item.tags,
        source: 'zotero',
        sourceId: 'zotero:' + item.zoteroKey,
        actor,
      });
      stats.created++;
      cached.push(created);
      let pdfAttached = false;
      let pdfError = null;
      if (item.pdfCandidates && item.pdfCandidates.length > 0) {
        try {
          const buf = await loadPdf0();
          const uploaded = store.uploadPdf(created.id, buf, item.pdfCandidates[0].filename, { actor });
          stats.linkedPdfs++;
          pdfAttached = true;
          const idx = cached.findIndex(function (p) { return p.id === created.id; });
          if (idx >= 0) cached[idx] = uploaded;
        } catch (e) {
          stats.pdfFailed++;
          pdfError = String(e && e.message || e);
        }
      }
      items.push({
        zoteroKey: item.zoteroKey,
        title: item.title,
        action: 'created',
        paperId: created.id,
        ...(pdfAttached ? { pdfAttached: true } : {}),
        ...(pdfError ? { pdfError } : {}),
      });
    } catch (e) {
      stats.failed++;
      items.push({
        zoteroKey: item.zoteroKey,
        title: item.title,
        action: 'failed',
        reason: String(e && e.message || e),
      });
    }
  }

  if (!dryRun && attachToTasks && attachmentsStore && typeof attachmentsStore.summary === 'function') {
    taskLinks.enabled = true;
    try {
      const sum = attachmentsStore.summary();
      const tasks = (sum && sum.tasks) || {};
      const linkable = items.filter(function (it) {
        return it && it.paperId && (it.action === 'created' || it.action === 'skippedExisting');
      });
      for (const taskId of Object.keys(tasks)) {
        if (!tasks[taskId] || !(tasks[taskId].papers > 0)) continue;
        let rec;
        try { rec = attachmentsStore.taskAttachments(taskId); }
        catch (e) { continue; }
        const papers = Array.isArray(rec && rec.papers) ? rec.papers : [];
        const existingLinks = Array.isArray(rec && rec.links) ? rec.links.slice() : [];
        for (const it of linkable) {
          if (!papers.some(function (p) { return p && String(p.zoteroKey || '') === String(it.zoteroKey || ''); })) continue;
          const url = '/reader?paper=' + encodeURIComponent(it.paperId);
          const title = (it.title || ('文献库论文 ' + it.paperId)) + '（文献库）';
          const note = 'Zotero 迁移映射：' + it.zoteroKey + ' → ' + it.paperId;
          const existing = existingLinks.find(function (l) { return l && l.url === url; });
          if (existing) {
            taskLinks.skipped++;
            taskLinks.details.push({ zoteroKey: it.zoteroKey, taskId, attachmentId: existing.id, action: 'skipped' });
            continue;
          }
          try {
            const out = await attachmentsStore.addLink(taskId, { title, url, note, addedBy: 'zcode' });
            taskLinks.created++;
            existingLinks.push(out);
            taskLinks.details.push({ zoteroKey: it.zoteroKey, taskId, attachmentId: out && out.id, action: 'created' });
          } catch (e) {
            taskLinks.failed++;
            taskLinks.details.push({ zoteroKey: it.zoteroKey, taskId, action: 'failed', reason: String(e && e.message || e) });
          }
        }
      }
    } catch (e) {
      taskLinks.failed++;
    }
  }

  const finishedAt = new Date().toISOString();
  const report = {
    migrationId,
    dryRun,
    status: 'done',
    sourceType,
    startedAt,
    finishedAt,
    durationMs: Date.now() - startedMs,
    stats,
    items,
    taskLinks,
  };
  if (!dryRun && writeReportFile && store && typeof store.getRootDir === 'function')
    persistMigrationReport(store, migrationId, report);
  return report;
}
