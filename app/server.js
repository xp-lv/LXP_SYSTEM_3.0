/**
 * lxp-system · 单用户生产服务器
 *
 * 用法：
 *   TOKEN=你的密码 node server.js          # 默认端口 3000
 *   TOKEN=你的密码 PORT=8080 node server.js
 *
 * 架构：
 *   createApp(opts) → 构造 Express 应用（不监听端口、不读进程环境以外的状态；
 *                     tests/run.mjs 直接调用它做 HTTP 级测试）
 *   文件末尾的 main() → 仅在本文件作为入口执行时启动进程
 *   /app/        → 静态前端（只暴露 src/vendor/assets 与 ez-tree/src）
 *   /api/data    → GET 读取 / PUT 写入（Bearer TOKEN 鉴权）
 *   /api/health  → 健康检查
 *
 * 数据存储：data.json 文件（DATA_DIR 下自动创建）
 * 首次启动时自动从 localStorage 导入（见客户端 sync.js）
 */
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import * as attachments from './attachments-store.js';
import * as paperLibrary from './paper-library-store.js';
import * as paperMigration from './paper-migration.js';
import * as paperReanchor from './paper-reanchor.js';
import * as paperTransfer from './paper-transfer.js';
import { extractPdfPagesText } from './paper-pdf-text.js';
import { createEventHub } from './paper-events.js';
import { createSearchIndex } from './paper-search-index.js';
import { createContextStore } from './paper-context-store.js';
import { createQuotaClient } from './quota-provider.js';
import { createMetadataClient, normalizeDoi, normalizeDoiSafe, parseArxivId } from './paper-metadata.js';
import { assembleSinglePaperZip } from './paper-zip.js';
import {validateDocDeep} from './src/schema.js';            /* 与客户端同一套字段级校验（纯函数，可在 node 里跑） */
import {pruneBackups as backupsToDelete} from './backup-retention.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* DOI 元数据抓取（切片 1 的可选入口；网络不可用时调用方回退手工录入） */
async function fetchDoiMetadata(doi) {
  const raw = String(doi || '').trim().replace(/^https?:\/\/(?:dx\.)?doi\.org\//i, '');
  if (!/^10\.\d{4,9}\/\S+$/.test(raw)) {
    const e = new Error('DOI 格式非法：' + raw); e.status = 400; throw e;
  }
  const ac = new AbortController();
  const timer = setTimeout(function () { ac.abort(); }, 5000);
  try {
    const res = await fetch('https://api.crossref.org/works/' + encodeURIComponent(raw), {
      headers: { Accept: 'application/json', 'User-Agent': 'lxp-paper-library/1' },
      signal: ac.signal,
    });
    if (res.status === 404) { const e = new Error('DOI 未找到：' + raw); e.status = 404; throw e; }
    if (!res.ok) { const e = new Error('DOI 抓取失败：HTTP ' + res.status); e.status = 502; throw e; }
    const data = await res.json();
    const m = data && data.message ? data.message : {};
    const authors = (m.author || []).map(function (a) {
      return [a.family, a.given].filter(Boolean).join(', ');
    }).filter(Boolean);
    const parts = (m['published-print'] || m['published-online'] || m.issued || {})['date-parts'];
    const year = Array.isArray(parts) && Array.isArray(parts[0]) && parts[0][0] ? Number(parts[0][0]) : null;
    const title = Array.isArray(m.title) && m.title[0] ? String(m.title[0]) : '';
    const venue = Array.isArray(m['container-title']) && m['container-title'][0] ? String(m['container-title'][0]) : '';
    const abstract = String(m.abstract || '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
    return {
      title, authors, year, venue, doi: raw,
      url: m.URL ? String(m.URL) : ('https://doi.org/' + raw),
      abstract, tags: [], source: 'doi',
    };
  } catch (e) {
    if (e && e.name === 'AbortError') {
      const x = new Error('DOI 抓取超时，请手工录入'); x.status = 504; throw x;
    }
    if (!e.status) e.status = 502;
    throw e;
  } finally {
    clearTimeout(timer);
  }
}

/* ============================================================
 * createApp(opts)
 *   opts.dataDir         数据目录（缺省 DATA_DIR 环境变量，再缺省 app/data）
 *   opts.token           访问令牌（缺省 TOKEN 环境变量；空串=仅回环可用）
 *   opts.deliverablesRoot 交付物 link 模式的根目录（缺省同名环境变量）
 *   opts.readToken      只读令牌（缺省 READ_TOKEN 环境变量；可选）：只能调 GET 接口
 *   opts.backupDir      滚动备份目录（缺省 BACKUP_DIR 环境变量，再缺省 DATA_DIR/backup）
 *   opts.csp            是否发送内容安全策略（缺省开；环境变量 CSP=off 关闭）
 * 返回 { app, dataDir, dataFile, attachments }
 * ============================================================ */
export function createApp(opts) {
  const o = opts || {};
  const DATA_DIR = path.resolve(o.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const DATA_FILE = path.join(DATA_DIR, 'data.json');
  const TOKEN = o.token != null ? String(o.token) : (process.env.TOKEN || '');
  const READ_TOKEN = o.readToken != null ? String(o.readToken) : (process.env.READ_TOKEN || '');
  /* 滚动备份目录。缺省在数据目录里；设了 BACKUP_DIR（或 docker-compose 里的 lxp-backup 卷）就落到
     数据目录之外——与数据同盘的备份挡不住卷级故障，而「删掉数据卷」恰恰是最常见的误操作之一。 */
  const BACKUP_DIR = path.resolve(o.backupDir || process.env.BACKUP_DIR || path.join(DATA_DIR, 'backup'));

  /* ── 确保数据目录存在 ── */
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  /* ── 附件库（ZCODE 写入；app 只读）── */
  const ATTACHMENT_CFG = attachments.configure({
    dataDir: DATA_DIR,
    deliverablesRoot: o.deliverablesRoot || process.env.DELIVERABLES_ROOT || null,
    secret: TOKEN || 'lxp-attachments',
    backupDir: BACKUP_DIR,
  });

  /* ── 文献库（路线 A）：仓库顶层 paper-library/；PAPER_LIBRARY_ROOT 可覆盖 ── */
  const PAPER_LIBRARY_CFG = paperLibrary.configure({
    root: o.paperLibraryRoot || process.env.PAPER_LIBRARY_ROOT || null,
  });

  const app = express();
  app.disable('x-powered-by');
  /* 内容安全策略：脚本只许同源——页面不含内联脚本，也不再从第三方 CDN 加载 three.js；
     其余资源一律同源，data: 只用于鼠标光标等内联图片。
     样式暂时保留 'unsafe-inline'：界面大量使用 style="…" 与 cssText，迁到 CSS 类之后再收紧。
     确有问题时可设 CSP=off 临时关闭（服务端代码或界面改动之后）。 */
  const useCsp = o.csp != null ? !!o.csp : String(process.env.CSP || '').toLowerCase() !== 'off';
  let csp = [
    "default-src 'self'",
    "script-src 'self'",
    "worker-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "frame-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
  if (useCsp) {
    /* 唯一例外：index.html 顶部的 <script type="importmap">。浏览器规范要求 importmap 必须内联
       （ez-tree 的模块靠它解析 'three'），而 CSP 同样会拦内联脚本——被拦掉树就渲染不出来。
       这里在启动时读取 index.html、按内容算哈希放行：文件改了哈希自然跟着变。
       tests/run.mjs 另有一条静态用例保证页面里除 importmap 外没有别的内联脚本。 */
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    const hashes = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
    let m;
    while ((m = re.exec(html))) {
      if (/\bsrc=/.test(m[1]) || !m[2].trim()) continue;       /* 外置脚本走 'self' */
      hashes.push("'sha256-" + crypto.createHash('sha256').update(m[2], 'utf8').digest('base64') + "'");
    }
    if (hashes.length) csp = csp.replace("script-src 'self'", "script-src 'self' " + hashes.join(' '));
  }
  const CSP = csp;
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (useCsp) res.setHeader('Content-Security-Policy', CSP);
    next();
  });
  app.use(express.json({ limit: '10mb' }));

  /* ============================================================
     切片 4（迁移与长期运行）接线：SSE hub / 搜索索引 / 重锚暂存 / 迁移任务
     说明：工作区基线没有切片 6（paper-events.js）与切片 3（paper-search-index.js）
     已交付代码，这里 import 的两个模块是保持同名同签名契约的最小兼容实现；
     migrationJobs / reanchorPlans 建在 registerPaperLibraryRoutes 之外，两套前缀共用。
     ============================================================ */
  function httpErr(status, code, message, extra) {
    const e = new Error(message || code || 'http error');
    e.status = status;
    if (code) e.code = code;
    if (extra) Object.assign(e, extra);
    return e;
  }
  function sha256Hex(buf) {
    return crypto.createHash('sha256').update(buf).digest('hex');
  }
  function parseJsonPlain(body) {
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  }
  const REANCHOR_PLAN_TTL_MS = (function () {
    const raw = o.reanchorPlanTtlMs != null ? Number(o.reanchorPlanTtlMs) : 600000;
    return Number.isFinite(raw) && raw > 0 ? raw : 600000;
  })();
  const REANCHOR_STAGING_DIR = o.reanchorStagingDir
    ? path.resolve(String(o.reanchorStagingDir))
    : os.tmpdir();
  const migrationJobs = new Map();
  const reanchorPlans = new Map();

  const eventHub = createEventHub({
    bufferSize: o.sseBufferSize != null ? Number(o.sseBufferSize) : 200,
    heartbeatMs: o.sseHeartbeatMs != null ? Number(o.sseHeartbeatMs) : 20000,
  });
  app.locals.paperEventHub = eventHub;

  const metadataClient = createMetadataClient({
    fetchImpl: typeof o.metadataFetchImpl === 'function' ? o.metadataFetchImpl : undefined,
    sleepImpl: typeof o.metadataSleepImpl === 'function' ? o.metadataSleepImpl : undefined,
    timeouts: (o.metadataTimeouts && typeof o.metadataTimeouts === 'object') ? o.metadataTimeouts : undefined,
    maxPdfBytes: o.maxPdfBytes != null ? Number(o.maxPdfBytes) : undefined,
  });
  app.locals.paperMetadataClient = metadataClient;
  const fetchLocks = new Map();

  function readPaperEntryForIndex(paperId) {
    const paper = paperLibrary.getPaper(paperId);
    const notes = paperLibrary.listNotes(paperId);
    const errors = [];
    const seen = new Set(notes.map(function (n) { return n.id; }));
    let names = [];
    try { names = fs.readdirSync(path.join(paperLibrary.getRootDir(), 'papers', paperId, 'notes')); } catch (_) { names = []; }
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const nid = name.slice(0, -3);
      if (!seen.has(nid)) errors.push({ noteId: nid, reason: 'note_unparseable_or_corrupt: ' + name });
    }
    return { paper: paper, notes: notes, errors: errors };
  }
  function fingerprintFull(paperId) {
    try {
      const p = paperLibrary.getPaper(paperId);
      const pdir = path.join(paperLibrary.getRootDir(), 'papers', paperId);
      const ps = fs.statSync(path.join(pdir, 'paper.json'));
      const parts = [String(p.updatedAt), 'p:' + ps.mtimeMs + ':' + ps.size];
      let names = [];
      try { names = fs.readdirSync(path.join(pdir, 'notes')).filter(function (n) { return n.endsWith('.md'); }).sort(); } catch (_) { names = []; }
      for (const name of names) {
        let st = null;
        try { st = fs.statSync(path.join(pdir, 'notes', name)); } catch (_) {}
        parts.push('n:' + name + ':' + (st ? st.mtimeMs + ':' + st.size : 'missing'));
      }
      return parts.join('|');
    } catch (_) { return 'missing'; }
  }
  function fingerprintQuick(paperId) {
    try {
      const pdir = path.join(paperLibrary.getRootDir(), 'papers', paperId);
      const ps = fs.statSync(path.join(pdir, 'paper.json'));
      let ds = null;
      try { ds = fs.statSync(path.join(pdir, 'notes')); } catch (_) {}
      return 'p:' + ps.mtimeMs + ':' + ps.size + '|d:' + (ds ? ds.mtimeMs : '0');
    } catch (_) { return 'missing'; }
  }
  /* 外部原地改写既有 .md（绕过 API）不会改变 notes/ 目录 mtime，快速指纹本身无法察觉；
     用 papers/ 递归文件监听把变更论文标脏，让 index.sync() 走 fingerprintFull（含每个 .md
     的 mtimeMs + size）。监听不可用时 quickFingerprintOf 返回 null，退化为每次完整指纹校验。 */
  let searchFsWatcher = null;
  function ensureSearchFsWatcher() {
    if (searchFsWatcher) return;
    const papersDir = path.join(paperLibrary.getRootDir(), 'papers');
    try {
      if (!fs.existsSync(papersDir)) return;
      const w = fs.watch(papersDir, { recursive: true }, function (eventType, filename) {
        try {
          const rel = filename == null ? '' : String(filename).replace(/\\/g, '/');
          const head = rel ? rel.split('/')[0] : '';
          if (/^p_[A-Za-z0-9-]+$/.test(head)) markSearchDirty(head);
          else markSearchDirty(null);
        } catch (_) {}
      });
      w.on('error', function () {
        try { w.close(); } catch (_) {}
        if (searchFsWatcher === w) searchFsWatcher = null;
      });
      if (typeof w.unref === 'function') w.unref();
      searchFsWatcher = w;
    } catch (_) { searchFsWatcher = null; }
  }
  const searchIndex = createSearchIndex({
    listActivePaperIds: function () {
      try {
        const dir = path.join(paperLibrary.getRootDir(), 'papers');
        return fs.readdirSync(dir, { withFileTypes: true })
          .filter(function (e) { return e.isDirectory(); })
          .map(function (e) { return e.name; })
          .filter(function (id) { return /^p_[A-Za-z0-9-]+$/.test(id); });
      } catch (_) { return []; }
    },
    readPaperEntry: readPaperEntryForIndex,
    fingerprintOf: fingerprintFull,
    quickFingerprintOf: function (paperId) {
      return searchFsWatcher ? fingerprintQuick(paperId) : null;
    },
    isDirtyAuthoritative: function () { return !!searchFsWatcher; },
  });
  app.locals.paperSearchIndex = searchIndex;

  function findExistingByIdentity(ident) {
    const it = ident || {};
    const nd = it.doi ? normalizeDoiSafe(it.doi) : '';
    const sid = it.sourceId ? String(it.sourceId) : '';
    let activeList = [];
    try { activeList = paperLibrary.listPapers({}); } catch (_) { activeList = []; }
    if (sid) {
      const hit = activeList.find(function (p) { return p && p.sourceId === sid; });
      if (hit) return { where: 'active', paper: hit };
    }
    if (nd) {
      const hit = activeList.find(function (p) { return p && p.doi && normalizeDoiSafe(p.doi) === nd; });
      if (hit) return { where: 'active', paper: hit };
    }
    let names = [];
    try { names = fs.readdirSync(path.join(paperLibrary.getRootDir(), '_trash')); } catch (_) { names = []; }
    const trashDocs = [];
    for (const name of names) {
      if (name.startsWith('_') || name.startsWith('.')) continue;
      const dir = path.join(paperLibrary.getRootDir(), '_trash', name);
      try {
        if (!fs.statSync(dir).isDirectory()) continue;
        const obj = JSON.parse(fs.readFileSync(path.join(dir, 'paper.json'), 'utf8'));
        if (!obj || obj.deletedAt == null) continue;
        trashDocs.push(obj);
      } catch (_) { /* 跳过无法解析的回收站条目 */ }
    }
    if (sid) {
      const hit = trashDocs.find(function (p) { return p && p.sourceId === sid; });
      if (hit) return { where: 'trash', paper: { id: String(hit.id), sourceId: hit.sourceId, doi: hit.doi, deletedAt: hit.deletedAt } };
    }
    if (nd) {
      const hit = trashDocs.find(function (p) { return p && p.doi && normalizeDoiSafe(p.doi) === nd; });
      if (hit) return { where: 'trash', paper: { id: String(hit.id), sourceId: hit.sourceId, doi: hit.doi, deletedAt: hit.deletedAt } };
    }
    return { where: null, paper: null };
  }

  function withFetchLock(key, fn) {
    const prev = fetchLocks.get(key) || Promise.resolve();
    let release;
    const gate = new Promise(function (resolve) { release = resolve; });
    const chained = prev.then(function () { return gate; });
    fetchLocks.set(key, chained);
    return prev.then(fn).finally(function () {
      release();
      if (fetchLocks.get(key) === chained) fetchLocks.delete(key);
    });
  }

  async function tryAttachPdfFromArxiv(paper, arxivId, actor) {
    if (!arxivId || paper.pdf) return { paper: paper, pdfAttached: !!paper.pdf };
    try {
      const buf = await metadataClient.downloadArxivPdf(arxivId);
      const updated = paperLibrary.uploadPdf(paper.id, buf, arxivId + '.pdf', { actor: actor });
      return { paper: updated, pdfAttached: true };
    } catch (e) {
      return {
        paper: paper,
        pdfAttached: false,
        pdfError: ((e && e.code) ? e.code + '：' : '') + ((e && e.message) || String(e)),
      };
    }
  }

  function arxivIdOfPaper(paper) {
    return paper && typeof paper.sourceId === 'string' && paper.sourceId.startsWith('arxiv:')
      ? paper.sourceId.slice(6)
      : null;
  }

  function publishPaperEvent(type, fields) {
    try {
      if (eventHub && typeof eventHub.publish === 'function') eventHub.publish(type, fields);
    } catch (e) {
      try { console.warn('[paper-library:sse]', e && e.message); } catch (_) {}
    }
  }
  function markSearchDirty(paperId) {
    try {
      if (searchIndex && typeof searchIndex.markDirty === 'function') searchIndex.markDirty(paperId);
    } catch (e) {
      try { console.warn('[paper-library:search]', e && e.message); } catch (_) {}
    }
  }

  /* ── 切片 6：阅读上下文内存槽、问题槽与页文本 ──
     contextStore 只在内存里，不落盘、不发 SSE change（POST /context/* 无副作用外溢）；
     GET /context/current 的论文存在性/404 在 HTTP 路由层负责（0A D-62）。 */
  const contextStore = createContextStore({
    staleMs: o.contextStaleMs != null ? Number(o.contextStaleMs) : undefined,
    now: typeof o.contextNow === 'function' ? o.contextNow : undefined,
  });
  app.locals.paperContextStore = contextStore;

  /* 切片 9（DC9-2 / IC9-4）：订阅额度客户端惰性读配置、惰性外呼；实例挂 app.locals 便于测试注入 */
  const qOpts = (o.quota && typeof o.quota === 'object') ? o.quota : {};
  app.locals.quotaClient = createQuotaClient({
    fetchImpl: qOpts.quotaFetchImpl || qOpts.fetchImpl,
    readJsonFile: qOpts.quotaReadJsonFile || qOpts.readJsonFile,
    configDirs: qOpts.quotaConfigDirs !== undefined ? qOpts.quotaConfigDirs : qOpts.configDirs,
    env: qOpts.quotaEnv || qOpts.env,
    homeDir: qOpts.quotaHomeDir || qOpts.homeDir,
    now: qOpts.quotaNow || qOpts.now,
    timeoutMs: qOpts.quotaTimeoutMs !== undefined ? qOpts.quotaTimeoutMs : qOpts.timeoutMs,
    cacheTtlMs: qOpts.quotaCacheTtlMs !== undefined ? qOpts.quotaCacheTtlMs : qOpts.cacheTtlMs,
    minIntervalMs: qOpts.quotaMinIntervalMs !== undefined ? qOpts.quotaMinIntervalMs : qOpts.minIntervalMs,
  });

  const CONTEXT_PAPER_ID_RE = /^p_[A-Za-z0-9-]+$/;
  const PDF_TEXT_CACHE_MAX = 8;
  const pdfTextCache = new Map();
  const pdfTextExtractImpl = typeof o.pdfTextExtractImpl === 'function' ? o.pdfTextExtractImpl : extractPdfPagesText;

  function assertContextBodySize(body) {
    let size = 0;
    try { size = JSON.stringify(body || {}).length; } catch (_) { size = 0; }
    if (size > 262144) throw httpErr(413, 'payload_too_large', '请求体过大');
  }

  function paperMetaOf(paperId) {
    if (typeof paperId !== 'string' || !CONTEXT_PAPER_ID_RE.test(paperId))
      throw httpErr(422, 'invalid_paper_id', 'paperId 非法');
    let p;
    try {
      p = paperLibrary.getPaper(paperId);
    } catch (e) {
      if (e && e.status === 404) throw httpErr(404, 'paper_not_found', 'paper not found');
      throw e;
    }
    return {
      id: p.id,
      title: p.title || '',
      pdfId: p.pdf ? p.pdf.id : null,
      pages: p.pdf && Number.isInteger(p.pdf.pages) ? p.pdf.pages : null,
      paper: p,
    };
  }

  function cleanPageTextErrMessage(e) {
    let s = e && e.message != null ? String(e.message) : '';
    if (o.paperLibraryRoot) {
      const root = path.resolve(String(o.paperLibraryRoot));
      s = s.split(root).join('').split(root.split(path.sep).join('/')).join('');
    }
    s = s.replace(/[A-Za-z]:[\\/][^\s]+/g, (m) => path.basename(m));
    s = s.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    return s.slice(0, 200) || 'PDF 页文本提取失败';
  }

  function isValidHttpStatus(s) {
    return Number.isInteger(s) && s >= 100 && s <= 999;
  }

  function normalizePageTextError(e) {
    const status = (e && isValidHttpStatus(e.status)) ? e.status : 422;
    const code = (e && typeof e.code === 'string' && e.code) || 'invalid_pdf';
    return httpErr(status, code, cleanPageTextErrMessage(e));
  }

  /* 缓存 Promise 实现同 pdfId 并发单飞；reject 时清键并挂 catch 防 unhandledRejection */
  function loadPaperPageText(paper) {
    if (!paper || !paper.pdf || typeof paper.pdf.id !== 'string')
      throw httpErr(404, 'pdf_not_found', '论文没有 PDF');
    const pdfId = paper.pdf.id;
    const cached = pdfTextCache.get(pdfId);
    if (cached) {
      pdfTextCache.delete(pdfId);
      pdfTextCache.set(pdfId, cached);
      return cached;
    }
    const p = Promise.resolve().then(async function () {
      try {
        const st = paperLibrary.pdfStat(pdfId);
        const parsed = await pdfTextExtractImpl(fs.readFileSync(st.abs), { maxCharsPerPage: 48000 });
        const pages = new Map();
        for (const item of (parsed && Array.isArray(parsed.pages) ? parsed.pages : [])) {
          if (!item || !Number.isInteger(item.page)) continue;
          pages.set(item.page, { text: typeof item.text === 'string' ? item.text : '', warning: item.warning || null });
        }
        return {
          totalPages: parsed && Number.isInteger(parsed.totalPages) ? parsed.totalPages : pages.size,
          pages: pages,
        };
      } catch (e) {
        throw normalizePageTextError(e);
      }
    });
    pdfTextCache.set(pdfId, p);
    p.catch(function () {
      if (pdfTextCache.get(pdfId) === p) pdfTextCache.delete(pdfId);
    });
    while (pdfTextCache.size > PDF_TEXT_CACHE_MAX) {
      const oldest = pdfTextCache.keys().next().value;
      pdfTextCache.delete(oldest);
    }
    return p;
  }

  async function pickPagesText(paper, requestedPages, maxChars) {
    const data = await loadPaperPageText(paper);
    const warnings = [];
    const pages = [];
    for (const p of requestedPages) {
      if (!Number.isInteger(p) || p < 1 || p > data.totalPages) {
        warnings.push('page_out_of_range:' + p);
        continue;
      }
      const entry = data.pages.get(p);
      if (entry && entry.warning) warnings.push(entry.warning + ':' + p);
      let text = entry && typeof entry.text === 'string' ? entry.text : '';
      const arr = Array.from(text);
      let truncated = false;
      if (arr.length > maxChars) {
        text = arr.slice(0, maxChars).join('');
        truncated = true;
      }
      pages.push({ page: p, text: text, truncated: truncated });
    }
    return { totalPages: data.totalPages, pages: pages, warnings: warnings };
  }

  function parsePagesTextQuery(q) {
    const rawPages = q && q.pages;
    if (typeof rawPages !== 'string') throw httpErr(422, 'invalid_pages', 'pages 必填');
    const parts = rawPages.split(',').map(function (s) { return s.trim(); })
      .filter(function (s) { return s !== ''; });
    if (parts.length < 1 || parts.length > 10)
      throw httpErr(422, 'invalid_pages', 'pages 须为 1..10 个页码');
    const seen = new Set();
    const pages = [];
    for (const part of parts) {
      if (!/^\d+$/.test(part)) throw httpErr(422, 'invalid_pages', 'pages 含非法页码');
      const n = Number(part);
      if (!Number.isInteger(n) || n < 1 || n > 10000)
        throw httpErr(422, 'invalid_pages', 'pages 页码须在 1..10000');
      if (!seen.has(n)) { seen.add(n); pages.push(n); }
    }
    pages.sort(function (a, b) { return a - b; });
    let maxChars = 16000;
    const rawMax = q && q.maxChars;
    if (rawMax !== undefined && rawMax !== '') {
      if (typeof rawMax !== 'string' || !/^\d+$/.test(rawMax))
        throw httpErr(422, 'invalid_max_chars', 'maxChars 须为 500..48000 的整数');
      const n = Number(rawMax);
      if (!Number.isInteger(n) || n < 500 || n > 48000)
        throw httpErr(422, 'invalid_max_chars', 'maxChars 须为 500..48000 的整数');
      maxChars = n;
    }
    return { pages: pages, maxChars: maxChars };
  }

  function ctxWrap(fn) {
    return function (req, res) {
      Promise.resolve().then(function () { return fn(req, res); }).catch(function (e) {
        if (res.headersSent) { try { res.end(); } catch (_) {} return; }
        if (e && typeof e.status === 'number') {
          const status = isValidHttpStatus(e.status) ? e.status : 422;
          const body = { error: e.code || e.message || 'error' };
          if (e.message) body.message = e.message;
          if (e.code) body.code = e.code;
          if (e.serverVersion) body.serverVersion = e.serverVersion;
          res.status(status).json(body);
          return;
        }
        apiError(res, e, req); /* 未枚举异常仍进 safe（X-18） */
      });
    };
  }
  function pruneMigrationJobs() {
    while (migrationJobs.size >= 50) {
      let oldest = null;
      for (const [id, j] of migrationJobs) {
        if (j.status !== 'running') { oldest = id; break; }
      }
      if (!oldest) break;
      migrationJobs.delete(oldest);
    }
  }
  function sweepReanchorPlans(nowMs) {
    for (const [token, entry] of [...reanchorPlans]) {
      if (nowMs > entry.expiresAt) {
        reanchorPlans.delete(token);
        try { fs.unlinkSync(entry.stagingPath); } catch (_) {}
      }
    }
  }
  function writeReanchorStaging(buffer) {
    const file = path.join(REANCHOR_STAGING_DIR, 'lxp-reanchor-' + crypto.randomUUID() + '.pdf');
    try {
      fs.mkdirSync(REANCHOR_STAGING_DIR, { recursive: true });
      fs.writeFileSync(file, buffer, { mode: 0o600 });
    } catch (e) {
      throw httpErr(500, 'reanchor_staging_failed', '暂存新 PDF 失败');
    }
    return file;
  }
  app.locals.cleanupReanchorPlans = function () {
    for (const entry of reanchorPlans.values()) {
      try { fs.unlinkSync(entry.stagingPath); } catch (_) {}
    }
    reanchorPlans.clear();
  };


  /* ── 鉴权中间件 ──
     本机回环访问免令牌：任意浏览器打开 127.0.0.1/localhost:PORT 都自动同步
     （单机多浏览器场景不需要每台浏览器配令牌）。远程/隧道访问仍必须带令牌：
     隧道（cloudflared 容器）连接来自容器网络地址，且 Host 是公网域名，
     两个条件都不满足 → 照常鉴权。 */
  /* 令牌比较：定长时间（先各自做 SHA-256，比较摘要），不泄漏「前缀对了多少」。 */
  function tokenEquals(present, expected) {
    if (typeof present !== 'string' || !expected) return false;
    const h = s => crypto.createHash('sha256').update(String(s)).digest();
    return crypto.timingSafeEqual(h(present), h(expected));
  }
  /* 回环免令牌只对"确实是本机发出的请求"成立。浏览器里的任意网页也能让浏览器向 127.0.0.1
     发请求（表单提交、简单请求都不需要预检），所以凡带了来源信息的请求，来源必须是本机页面：
     Origin 的主机名得是 127.0.0.1 / localhost / [::1]；Sec-Fetch-Site 得是 same-origin / same-site / none。
     curl、ZCODE 和其它本机脚本不带这些头，不受影响。 */
  function fromForeignPage(req) {
    const origin = req.headers.origin;
    if (origin) {
      let local = false;
      try {
        const u = new URL(origin);
        local = (u.protocol === 'http:' || u.protocol === 'https:') && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);
      } catch (e) {}
      if (!local) return true;
    }
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site && site !== 'same-origin' && site !== 'same-site' && site !== 'none') return true;
    return false;
  }
  function auth(req, res, next) {
    const ra = req.socket.remoteAddress || '';
    const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    const host = (req.headers.host || '').toLowerCase();
    const localHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
    let token = req.headers.authorization?.replace('Bearer ', '');
    /* 远程/隧道部署下浏览器 EventSource 无法自定义请求头：只有无 Authorization 头的
       GET 且路径精确为两套 SSE events 路由时才回退读取 ?token=；带无效 Authorization
       头时绝不回退 query，其它路由与方法（带 ?token= 仍 401）鉴权行为完全不变。 */
    if (token === undefined && req.method === 'GET' &&
        req.query && typeof req.query.token === 'string' && req.query.token !== '' &&
        (req.path === '/api/paper-library/events' || req.path === '/api/agent/paper-library/events')) {
      token = req.query.token;
    }
    /* 本机显式带了只读令牌时也按只读令牌处理（loopback 免令牌只针对未带/带完整令牌的本机请求） */
    const readOnlyPresented = !!(READ_TOKEN && tokenEquals(token, READ_TOKEN) &&
      !(TOKEN && tokenEquals(token, TOKEN)));
    req.localRequest = loopback && localHost && !fromForeignPage(req);
    if (req.localRequest && !readOnlyPresented) return next();
    if (tokenEquals(token, TOKEN)) return next();
    if (READ_TOKEN && tokenEquals(token, READ_TOKEN)) {
      if (req.method === 'GET') {
        req.readOnlyToken = true;       /* GET 也可能带副作用（如 integrity 隔离/审计）：路由据此只读执行 */
        return next();
      }
      return res.status(403).json({ error: 'read_only_token', message: '这个令牌是只读的（READ_TOKEN）' });
    }
    return res.status(401).json({ error: 'unauthorized' });
  }
  /* 远程请求或 READ_TOKEN 调用不返回服务器绝对路径（G-09/X-12）；本机 app/脚本保留路径便于使用。 */
  function hideServerPaths(req) {
    if (!req) return true;
    if (req.readOnlyToken) return true;
    return req.localRequest !== true;
  }

  /* ── 静态资源：只暴露前端运行所需目录 ──
     不能直接 express.static(WORKSPACE_ROOT)：那会把 app/data/data.json、
     app/start.bat 以及 ez-tree/node_modules 一起暴露出去。
     app/assets/ 已清空；设计参考素材移到 design/assets/，运行时没有任何代码引用。 */
  const WORKSPACE_ROOT = path.join(__dirname, '..');
  const EZTREE_ROOT = path.join(WORKSPACE_ROOT, 'ez-tree');
  const staticOpts = { dotfiles: 'ignore', etag: true, maxAge: 0 };

  app.get(['/', '/index.html'], (req, res) => res.redirect(302, '/app/'));

  app.use('/app/src', express.static(path.join(__dirname, 'src'), staticOpts));
  /* pdf.js（同源 Worker / CMap / 标准字体）：.mjs 必须按 JS MIME 返回，浏览器才允许模块加载 */
  const pdfjsOpts = Object.assign({}, staticOpts, {
    setHeaders(res, filePath) {
      if (/\.mjs$/i.test(filePath)) res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
      if (/\.wasm$/i.test(filePath)) res.setHeader('Content-Type', 'application/wasm');
    },
  });
  app.use('/app/vendor/pdfjs', express.static(path.join(__dirname, 'vendor', 'pdfjs'), pdfjsOpts));
  /* 切片 8（K-109）：/app/vendor 下 .mjs（如 katex.mjs）同样按 JS MIME 返回 */
  const vendorOpts = Object.assign({}, staticOpts, {
    setHeaders(res, filePath) {
      if (/\.mjs$/i.test(filePath)) res.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    },
  });
  app.use('/app/vendor', express.static(path.join(__dirname, 'vendor'), vendorOpts));
  app.use('/ez-tree/src', express.static(path.join(EZTREE_ROOT, 'src'), staticOpts));

  app.get(['/app', '/app/'], (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
  });
  app.get('/app/index.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
  });
  /* 切片 5（K-49）：独立阅读器页窄路由（不开 app/ 根静态目录，不动 CSP 计算） */
  app.get(['/reader', '/reader/'], (req, res) => {
    res.sendFile(path.join(__dirname, 'reader.html'));
  });

  /* ── API：健康检查 ── */
  app.get('/api/health', (req, res) => {
    /* 不只是"进程还在"：数据目录可写、附件清单可读，才算健康。
       状态码始终 200（容器健康检查只看状态码；这两种故障都不该靠重启容器来解决），
       原因只给布尔值——具体错误信息在需要令牌的 /api/agent/health 里，避免向未鉴权调用方泄露服务器路径。 */
    let writable = true;
    try { fs.accessSync(DATA_DIR, fs.constants.W_OK); } catch (e) { writable = false; }
    const manifestReadable = !attachments.publicConfig().loadError;
    res.set('Cache-Control', 'no-store');
    res.json({ ok: writable && manifestReadable, time: Date.now(), dataDirWritable: writable, manifestReadable: manifestReadable });
  });

  /* ── 服务端滚动备份：每次 PUT 前保留旧 data.json ──
     保留策略按时间分级（最近 20 份全留 / 每天一份留 30 天 / 每周一份留 12 周，见 backup-retention.js），
     不再固定 20 份——按份数保留时，编辑越密集能回溯的时间越短。 */
  function backupData(doc) {
    try {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      const stamp = new Date(doc.savedAt || Date.now()).toISOString().replace(/[:.]/g, '-');
      const file = path.join(BACKUP_DIR, 'data-' + stamp + '.json');
      if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(doc));
      const list = fs.readdirSync(BACKUP_DIR)
        .filter(f => /^data-\d{4}-.*\.json$/.test(f)).sort();
      for (const old of backupsToDelete(list)) {
        try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch (_) {}
      }
    } catch (e) {
      console.warn('[backup]', e.message);
    }
  }
  /* 当前版本号：/api/meta 每秒被轮询，不必每次读盘解析整份 data.json。
     缓存以文件的 (mtime, size) 为准：文件被替换（手工恢复、回滚）或本进程写入后
     都会失效重读，所以不会对外报出一个已经过期的版本号。 */
  let metaCache = null;             /* { mtimeMs, size, savedAt } */
  function currentSavedAt() {
    if (!fs.existsSync(DATA_FILE)) return null;
    const st = fs.statSync(DATA_FILE);
    if (metaCache && metaCache.mtimeMs === st.mtimeMs && metaCache.size === st.size) return metaCache.savedAt;
    const doc = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    metaCache = { mtimeMs: st.mtimeMs, size: st.size, savedAt: doc.savedAt || null };
    return metaCache.savedAt;
  }

  /* ── API：轻量版本号（实时同步轮询用，不传整包） ──
     metaVersion = 附件清单版本（app 角标据此得知 ZCODE 挂了新附件） */
  app.get('/api/meta', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const savedAt = currentSavedAt();
      res.json({ savedAt, metaVersion: attachments.version() });
    } catch (e) {
      console.error('[api/meta]', e.message);
      res.status(500).json({ error: 'read_failed' });
    }
  });

  /* ── API：读取数据 ── */
  app.get('/api/data', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      if (!fs.existsSync(DATA_FILE)) {
        return res.json({ data: null, savedAt: null });
      }
      const raw = fs.readFileSync(DATA_FILE, 'utf-8');
      const doc = JSON.parse(raw);
      res.json({ data: doc, savedAt: doc.savedAt });
    } catch (e) {
      console.error('[api/data:GET]', e.message);
      res.status(500).json({ error: 'read_failed' });
    }
  });

  /* ── API：写入数据（整包替换，带乐观锁） ── */
  app.put('/api/data', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const { data, baseVersion } = req.body;
      /* R82/H4：v2 兼容 v3（治理扩展为可选字段），更高版本拒收 */
      if (!data || (data.schema !== 2 && data.schema !== 3)) {
        return res.status(400).json({ error: 'invalid_schema' });
      }
      /* 结构性校验（节点是对象 / 有数字 id / id 不重复 / children 是数组）：服务端此前只看 schema 数字，
         一个有 bug 的客户端能把「重复 id」这类坏档直接写成云端版本，所有设备随后都会拉到它——
         而多设备合并正是按 id 合并的。只强制这一档：空标题之类的数据质量问题不拒收整份文档。 */
      if (data.schema === 3) {
        const hard = validateDocDeep(data, { hardOnly: true });
        if (hard.length) {
          console.error('[api/data:PUT] 拒收：' + hard.length + ' 处结构性问题；' + hard.slice(0, 5).join(' | '));
          return res.status(400).json({ error: 'invalid_document', count: hard.length, issues: hard.slice(0, 20) });
        }
      }
      let current = null;
      /* 乐观锁：baseVersion 非空且服务端更新 → 冲突（防多设备互相覆盖）。
         服务端已有数据而客户端不带 baseVersion（它不知道云端版本——典型是离线启动后
         直接推送）同样按冲突处理：客户端会先拉取、三向合并，再带真实版本号重推。
         只有服务端还没有任何数据时才接受无版本写入。 */
      if (fs.existsSync(DATA_FILE)) {
        current = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
        if (baseVersion == null || current.savedAt > baseVersion) {
          return res.status(409).json({
            error: 'conflict',
            serverVersion: current.savedAt,
            message: '服务端有更新的版本，请刷新后重试',
          });
        }
      }
      if (current) backupData(current);
      /* 版本号必须单调前进：客户端靠"服务端版本 > 我已知的版本"判断有没有新数据。
         纯时间戳在时钟回拨、或同一毫秒内两次写入时不会前进——那次更新别的设备就永远看不到。 */
      data.savedAt = Math.max(Date.now(), ((current && current.savedAt) || 0) + 1);
      /* 原子写入：先写临时文件再 rename（防半写） */
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, DATA_FILE);
      metaCache = null;                     /* 下一次 /api/meta 重新读盘取新版本号 */
      res.json({ ok: true, savedAt: data.savedAt });
    } catch (e) {
      console.error('[api/data:PUT]', e.message);
      res.status(500).json({ error: 'write_failed' });
    }
  });

  /* ============================================================
     附件库 API（2026-11-18）
     ZCODE = 主要写入者：Zotero MCP 管论文，本 API 管“任务↔论文/交付物”；
     app = 只读展示。所有 /api/agent/* 写接口走 auth（回环免令牌 / Bearer）。
     ============================================================ */
  function apiError(res, e, req) {
    const status = (e && e.status) || 500;
    if (status >= 500) console.error('[api]', e && e.message);
    /* 只有应用层显式 status 的错误消息可以外传；未包装的底层异常（原始 fs 错误可能含绝对路径）
       统一收敛成 internal_error，满足 G-09「远程不返回绝对路径」。
       X-18：文献库接口的未捕获异常进入通用安全状态（safe）：停止写入，等待人工确认复位。 */
    let message = (e && e.message) || 'internal_error';
    if (!e || !e.status) {
      const p = req && String(req.originalUrl || req.path || '');
      if (/^\/api\/(?:agent\/)?paper-library(?:\/|$|\?)/.test(p)) {
        try {
          paperLibrary.enterSafeState(e || new Error('未捕获异常'), {
            method: (req && req.method) || null,
            path: p.split('?')[0],
          });
        } catch (_) {}
      }
      message = 'internal_error';
    }
    const body = { error: message };
    if (e && e.code) body.code = e.code;
    if (e && e.paperId) body.paperId = String(e.paperId);
    if (e && e.serverVersion) body.serverVersion = e.serverVersion;
    res.status(status).json(body);
  }
  function apiWrap(fn) {
    return function (req, res) {
      Promise.resolve(fn(req, res)).catch(e => apiError(res, e, req));
    };
  }

  /* 自描述入口：任何 agent 打开服务就能拿到端点清单（ZCODE 的发现入口） */
  app.get('/api/agent', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({
      name: 'lxp-attachments',
      version: 1,
      docs: 'AI-DOC/LXP-AGENT-API.md',
      auth: {
        loopback: '127.0.0.1 / localhost 免令牌',
        remote: 'Authorization: Bearer <TOKEN>',
        readOnly: '可选的 READ_TOKEN：只能调 GET 接口（给只读展示/巡检用）',
        localRequests: '回环免令牌只对本机页面 / 本机脚本成立：带 Origin 或 Sec-Fetch-Site 的跨站请求仍需令牌',
      },
      endpoints: [
        { method: 'GET', path: '/api/agent', desc: '本清单' },
        { method: 'GET', path: '/api/agent/health', desc: '版本 + 数据目录' },
        { method: 'GET', path: '/api/paper-library/safe', desc: '文献库通用安全状态（X-18）' },
        { method: 'POST', path: '/api/paper-library/safe/reset', desc: '人工确认复位安全状态（不自动重放失败写入）' },
        { method: 'GET', path: '/api/agent/tasks?q=&limit=', desc: '找任务：标题 / 代码 / 数字 id / 树编号 C.1.2.1 → id + num' },
        { method: 'GET', path: '/api/agent/tasks/:id/attachments', desc: '某任务的附件' },
        { method: 'GET', path: '/api/attachments?taskId=', desc: '同上的查询写法' },
        { method: 'GET', path: '/api/attachments/summary', desc: '全部任务计数（app 角标）' },
        { method: 'GET', path: '/api/quota', desc: '本机 Coding Plan 订阅额度快照（READ_TOKEN 可读；密钥不出服务端）' },
        { method: 'POST', path: '/api/agent/attachments', desc: '挂论文 {kind:paper,zoteroKey} / 链接 / link 文件' },
        { method: 'POST', path: '/api/files?taskId=&name=&note=', desc: 'raw 上传交付物（copy，≤200MB）' },
        { method: 'POST', path: '/api/agent/notes', desc: '新建任务笔记（固定 notes/<taskId>.md，幂等）' },
        { method: 'PATCH', path: '/api/agent/attachments/:aid', desc: '改 status/note/title' },
        { method: 'DELETE', path: '/api/agent/attachments/:aid?taskId=', desc: '软删附件记录' },
        { method: 'GET', path: '/api/files/:aid?exp=&sig=', desc: '签名下载（downloadUrl 自带）' },
        { method: 'GET', path: '/api/notes?taskId=', desc: '读取任务笔记（app 预览）' },
        { method: 'GET', path: '/api/paper-library/papers?q=&status=&tag=&pdfStatus=', desc: '文献库列表/搜索' },
        { method: 'GET', path: '/api/paper-library/search?q=&status=&tag=&pdfStatus=', desc: '文献库搜索' },
        { method: 'POST', path: '/api/paper-library/papers', desc: '新建论文（手写字段或 {doi}）' },
        { method: 'GET', path: '/api/paper-library/papers/:id', desc: '论文 + 笔记 + 布局 + 关系' },
        { method: 'PATCH', path: '/api/paper-library/papers/:id', desc: '更新论文元数据（带 baseUpdatedAt）' },
        { method: 'DELETE', path: '/api/paper-library/papers/:id', desc: '软删论文（带 baseUpdatedAt，移入 _trash）' },
        { method: 'POST', path: '/api/paper-library/papers/:id/restore', desc: '恢复软删论文（从 _trash 移回）' },
        { method: 'POST', path: '/api/paper-library/papers/:id/pdf', desc: '上传 PDF（raw body ≤100MB）' },
        { method: 'DELETE', path: '/api/paper-library/papers/:id/pdf', desc: '移除 PDF（有笔记含 _trash 时拒绝）' },
        { method: 'GET', path: '/api/paper-library/pdfs/:pdfId', desc: 'PDF 流（Range）' },
        { method: 'GET', path: '/api/paper-library/papers/:id/notes?includeDeleted=', desc: '列笔记（可选含软删）' },
        { method: 'POST', path: '/api/paper-library/papers/:id/notes', desc: '新建笔记（PDF 论文必须有锚点）' },
        { method: 'GET', path: '/api/paper-library/notes/:id', desc: '读取笔记' },
        { method: 'PATCH', path: '/api/paper-library/notes/:id', desc: '编辑笔记（带 baseUpdatedAt/baseContentHash）' },
        { method: 'DELETE', path: '/api/paper-library/notes/:id', desc: '软删笔记（带 baseUpdatedAt）' },
        { method: 'POST', path: '/api/paper-library/notes/:id/restore', desc: '恢复软删笔记' },
        { method: 'GET/PUT', path: '/api/paper-library/papers/:id/layout', desc: '读写布局（写带 baseUpdatedAt；范围校验）' },
        { method: 'POST', path: '/api/paper-library/papers/:id/layout/reset', desc: '布局损坏后隔离并重置（{confirm:true}）' },
        { method: 'GET', path: '/api/paper-library/papers/:id/links', desc: '列关系（{links,updatedAt,dangling,corrupt}）' },
        { method: 'POST', path: '/api/paper-library/papers/:id/links', desc: '创建关系（{from,to,type,label?}）' },
        { method: 'PATCH', path: '/api/paper-library/links/:id', desc: '改关系类型或标签（带 baseUpdatedAt）' },
        { method: 'DELETE', path: '/api/paper-library/links/:id', desc: '删除关系（带 baseUpdatedAt）' },
        { method: 'POST', path: '/api/paper-library/papers/:id/links/reset', desc: '关系文件损坏后隔离并重置（{confirm:true}）' },
        { method: 'GET', path: '/api/paper-library/integrity', desc: '完整性检查（READ_TOKEN 只读报告，不写隔离/审计）' },
        { method: 'GET', path: '/api/paper-library/events', desc: 'SSE 事件流（change 帧 id/event/data 白名单；支持 Last-Event-ID 补发）' },
        { method: 'POST', path: '/api/paper-library/migration/zotero', desc: 'Zotero 迁移（只读采集；dryRun 默认 true）' },
        { method: 'GET', path: '/api/paper-library/migration/zotero/:migrationId', desc: '迁移任务状态与报告（含 _audit 兜底）' },
        { method: 'POST', path: '/api/paper-library/papers/:id/reanchor/plan', desc: '替换 PDF 前的重锚预检（raw PDF ≤100MB）' },
        { method: 'POST', path: '/api/paper-library/papers/:id/reanchor/commit', desc: '重锚提交（confirm:true + baseUpdatedAt；overrides 可选）' },
        { method: 'GET/POST', path: '/api/paper-library/export', desc: '批量导出 zip（paperIds 或 scope/tag；includePdf）' },
        { method: 'POST', path: '/api/paper-library/import', desc: '导入 zip（raw；?dryRun=true&onConflict=skip|rename）' },
        { method: 'POST', path: '/api/paper-library/maintenance/purge-trash', desc: '_trash 到期清理（默认 dryRun:true）' },
        { method: 'POST', path: '/api/paper-library/search/reindex', desc: '重建正文/元数据搜索索引' },
        { method: 'GET', path: '/api/paper-library/fetch-metadata?doi=|arxiv=', desc: '按 DOI/arXiv 取外部元数据（只读，不落库）' },
        { method: 'POST', path: '/api/paper-library/fetch', desc: '按 DOI/arXiv 抓取去重入库（可 pdf:true）' },
        { method: 'GET', path: '/api/paper-library/papers/:id/export', desc: '单篇导出 zip（manifest formatVersion 1）' },
        { method: 'POST', path: '/api/paper-library/context/selection', desc: '阅读器上报选区快照（内存槽，不落盘）' },
        { method: 'POST', path: '/api/paper-library/context/page', desc: '阅读器上报当前页码（节流，内存槽）' },
        { method: 'GET', path: '/api/paper-library/context/current', desc: '当前阅读上下文快照（可选 includePages=1 附当前页文本）' },
        { method: 'POST', path: '/api/paper-library/context/questions', desc: '选区提问入队（原子携带完整快照）' },
        { method: 'GET', path: '/api/paper-library/context/questions/latest', desc: '取最新未消费的阅读提问（consume=1 标记已读）' },
        { method: 'GET', path: '/api/paper-library/context/questions', desc: '问题槽列表（调试）' },
        { method: 'GET', path: '/api/paper-library/papers/:id/pages-text', desc: '按页读取 PDF 文本（pages=1,2&maxChars=16000）' },
        { method: 'GET/POST', path: '/api/agent/paper-library/...', desc: 'ZCODE 读写同一套接口（写操作 actor=zcode）' },
      ],
      workflow: [
        'GET /api/agent/tasks?q=... 拿 taskId（挂 Wood 块，不挂分支）',
        'Zotero MCP 维护论文 → POST /api/agent/attachments(kind=paper)',
        '生成交付物 → POST /api/agent/files（raw）',
        '写笔记 → POST /api/agent/notes 拿 absPath → 原子写该文件（不要自己拼路径）',
        'GET /api/attachments?taskId= 复核；app 刷新可见角标',
      ],
    });
  });

  app.get('/api/agent/health', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    const c = attachments.publicConfig();
    const body = {
      ok: !c.loadError,
      version: c.version,
      /* 清单不可读时写接口全部拒绝（503），这里给出原因，供巡检/agent 判断 */
      manifestError: c.loadError || null,
    };
    if (!hideServerPaths(req)) {
      body.filesDir = c.filesDir;
      body.deliverablesRoot = c.deliverablesRoot || null;
      body.manifestFile = c.manifestFile;
    }
    res.json(body);
  });

  app.get('/api/agent/tasks', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const tasks = attachments.listTasks(req.query.q, req.query.limit);
    res.json({ tasks, count: tasks.length });
  }));

  /* 切片 7（I-17 / DC7-1）：附件响应前只读装饰文献库匹配（paperId / readerUrl）。
     文献库列表缓存 5000ms（键为库根目录；指纹变了立即失效，坏文件/缺根回退未装饰不 500）。 */
  let paperDecorationCache = null;
  function paperLibraryFingerprint(rootKey) {
    try {
      const papersDir = path.join(rootKey, 'papers');
      if (!fs.existsSync(papersDir)) return '';
      const names = fs.readdirSync(papersDir).sort();
      const parts = [];
      for (const name of names) {
        const file = path.join(papersDir, name, 'paper.json');
        let st;
        try { st = fs.statSync(file); } catch (_) { continue; }
        if (!st.isFile()) continue;
        parts.push(name + ':' + st.mtimeMs + ':' + st.size);
      }
      return parts.join('|');
    } catch (_) { return null; }
  }
  function paperDecorationList() {
    let key = '';
    try { key = String(paperLibrary.getRootDir()); } catch (_) { key = ''; }
    const t = Date.now();
    const fp = key ? paperLibraryFingerprint(key) : null;
    if (fp === null) { paperDecorationCache = null; return []; }
    if (paperDecorationCache && paperDecorationCache.key === key &&
        paperDecorationCache.fp === fp && t < paperDecorationCache.expiresAt)
      return paperDecorationCache.papers;
    let papers;
    try { papers = paperLibrary.listPapers({}); }
    catch (_) { paperDecorationCache = null; return []; }
    if (!Array.isArray(papers)) papers = [];
    paperDecorationCache = { key: key, fp: fp, papers: papers, expiresAt: t + 5000 };
    return papers;
  }
  function decoratedTaskAttachments(taskId) {
    const rec = attachments.taskAttachments(taskId);
    try { return attachments.decorateAttachmentRecord(rec, paperDecorationList()); }
    catch (_) { return rec; }
  }

  /* 读接口一律经 apiWrap：清单不可读时存储层抛出的 503 要以 JSON 返回，而不是默认的 HTML 错误页 */
  app.get('/api/agent/tasks/:id/attachments', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.json(decoratedTaskAttachments(req.params.id));
  }));

  app.get('/api/attachments/summary', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.json(attachments.summary());
  }));

  app.get('/api/attachments', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const taskId = req.query.taskId;
    if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
    res.json(decoratedTaskAttachments(taskId));
  }));

  /* 切片 7（DC7-1）：GET /api/attachments/:taskId 与查询写法同构；summary 路由先注册优先匹配 */
  app.get('/api/attachments/:taskId', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.json(decoratedTaskAttachments(req.params.taskId));
  }));

  /* 任务笔记读取（app 检视栏）：固定路径 notes/<taskId>.md，无记录也能读 */
  /* 切片 9（DC9-3）：订阅额度快照；客户端整体抛错才回 503，单计划失败在 plans[].error 体现 */
  app.get('/api/quota', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    try {
      const r = req.query ? req.query.refresh : undefined;
      const refresh = r === '1' || r === 'true';
      const snap = await app.locals.quotaClient.snapshot({ refresh });
      res.json(snap);
    } catch (_) {
      res.status(503).json({ error: 'quota_unavailable', message: '订阅额度暂不可用' });
    }
  }));

  app.get('/api/notes', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const taskId = req.query.taskId;
    if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
    res.json(attachments.readNote(taskId, { includeAbsPath: !hideServerPaths(req) }));
  }));

  /* ============================================================
     * 文献库 API（路线 A）：LXP 自建论文库；Zotero 仅迁移。
     * 存储：paper-library/papers/<id>/{paper.json,notes/*.md,layout.json,links.json}
     *      paper-library/pdfs/<sha256>.pdf
     * 两套前缀共用同一套存储：/api/paper-library（app，actor=user）
     * 与 /api/agent/paper-library（ZCODE/脚本，写操作 actor=zcode）。
     * ============================================================ */
  function registerPaperLibraryRoutes(prefix, actor) {
    /* X-18 通用安全状态：读状态；人工确认后复位（复位不自动重放失败的写操作）。 */
    app.get(prefix + '/safe', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      res.json(paperLibrary.getSafeState());
    }));
    app.post(prefix + '/safe/reset', auth, apiWrap(async function (req, res) {
      const body = req.body || {};
      if (body.confirm !== true)
        return res.status(400).json({ error: 'confirm required', code: 'confirm_required' });
      res.json(Object.assign({ ok: true }, paperLibrary.resetSafeState({ actor })));
    }));

    /* ============================================================
       切片 6：阅读上下文/问题内存槽（不落盘、不 publish SSE、不标搜索 dirty）
       ============================================================ */
    app.post(prefix + '/context/selection', auth, ctxWrap(async function (req, res) {
      const body = parseJsonPlain(req.body);
      if (!body) throw httpErr(400, 'invalid_json', '请求体必须是 JSON 对象');
      assertContextBodySize(body);
      if (typeof body.paperId !== 'string' || !CONTEXT_PAPER_ID_RE.test(body.paperId))
        throw httpErr(422, 'invalid_snapshot', 'paperId 缺失或非法');
      const meta = paperMetaOf(body.paperId);
      const out = contextStore.putSelection(body, meta);
      res.json({ ok: true, snapshot: out.snapshot });
    }));

    app.post(prefix + '/context/page', auth, ctxWrap(async function (req, res) {
      const body = parseJsonPlain(req.body);
      if (!body) throw httpErr(400, 'invalid_json', '请求体必须是 JSON 对象');
      assertContextBodySize(body);
      const meta = paperMetaOf(body.paperId);
      const out = contextStore.putPage(body, meta);
      res.json({ ok: true, currentPage: out.currentPage, pageAt: out.pageAt });
    }));

    app.get(prefix + '/context/current', auth, ctxWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const rawPid = req.query.paperId;
      let meta = null;
      let hasPid = false;
      if (rawPid !== undefined && rawPid !== '') {
        if (typeof rawPid !== 'string' || !CONTEXT_PAPER_ID_RE.test(rawPid))
          throw httpErr(422, 'invalid_paper_id', 'paperId 非法');
        meta = paperMetaOf(rawPid);
        hasPid = true;
      }
      const out = contextStore.getCurrent(hasPid ? { paperId: rawPid } : {});
      if (!out.found) return res.json({ found: false, hint: out.hint });
      if (!meta) {
        try {
          meta = paperMetaOf(out.paperId);
        } catch (_) {
          meta = { id: out.paperId, title: '', pdfId: out.selection ? out.selection.pdfId : null, pages: null, paper: null };
        }
      }
      const pdfId = meta.pdfId != null ? meta.pdfId : (out.selection ? out.selection.pdfId : null);
      const payload = {
        found: true,
        paperId: out.paperId,
        title: meta.title || '',
        pdfId: pdfId != null ? pdfId : null,
        currentPage: out.currentPage,
        pageAt: out.pageAt != null ? out.pageAt : null,
        selection: out.selection,
      };
      if (out.selection) {
        payload.stale = out.stale;
        payload.ageSeconds = out.ageSeconds;
        if (out.staleHint) payload.staleHint = out.staleHint;
      }
      if ((req.query.includePages === '1' || req.query.includePages === 'true') &&
          pdfId != null && Number.isInteger(out.currentPage) && meta.paper) {
        try {
          const data = await loadPaperPageText(meta.paper);
          const page = Math.min(Math.max(out.currentPage, 1), data.totalPages);
          if (page >= 1) {
            const pt = await pickPagesText(meta.paper, [page], 16000);
            if (pt.pages[0] && typeof pt.pages[0].text === 'string') payload.pageText = pt.pages[0].text;
          }
        } catch (e) {
          payload.pageTextError = {
            code: (e && typeof e.code === 'string' && e.code) || 'invalid_pdf',
            message: cleanPageTextErrMessage(e),
          };
        }
      }
      res.json(payload);
    }));

    app.post(prefix + '/context/questions', auth, ctxWrap(async function (req, res) {
      const body = parseJsonPlain(req.body);
      if (!body) throw httpErr(400, 'invalid_json', '请求体必须是 JSON 对象');
      assertContextBodySize(body);
      if (!parseJsonPlain(body.snapshot))
        throw httpErr(422, 'invalid_snapshot', 'snapshot 必填且必须是对象');
      if (typeof body.snapshot.paperId !== 'string' || !CONTEXT_PAPER_ID_RE.test(body.snapshot.paperId))
        throw httpErr(422, 'invalid_snapshot', 'snapshot.paperId 缺失或非法');
      const meta = paperMetaOf(body.snapshot.paperId);
      const out = contextStore.addQuestion({ question: body.question, snapshot: body.snapshot }, meta);
      res.status(201).json({ ok: true, question: out.question });
    }));

    app.get(prefix + '/context/questions/latest', auth, ctxWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const q = req.query || {};
      let consume = false;
      if (q.consume !== undefined && q.consume !== '') {
        if (typeof q.consume !== 'string') throw httpErr(422, 'invalid_query', 'consume 参数非法');
        if (q.consume === '1' || q.consume === 'true') consume = true;
        else if (q.consume === '0' || q.consume === 'false') consume = false;
        else throw httpErr(422, 'invalid_query', 'consume 参数非法');
      }
      const query = { consume: consume };
      if (q.questionId !== undefined) query.questionId = q.questionId;
      if (q.paperId !== undefined) query.paperId = q.paperId;
      const out = contextStore.getQuestion(query);
      if (!out.found) return res.json({ found: false, hint: out.hint });
      let paperTitle = '';
      try {
        const p = paperLibrary.getPaper(out.paperId);
        paperTitle = p && p.title ? String(p.title) : '';
      } catch (_) {}
      res.json(Object.assign({}, out, { paperTitle: paperTitle }));
    }));

    app.get(prefix + '/context/questions', auth, ctxWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const lim = parseInt(req.query.limit, 10);
      const out = contextStore.listQuestions(Number.isFinite(lim) && lim > 0 ? { limit: lim } : {});
      res.json({ items: out.items });
    }));

    app.get(prefix + '/papers', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const page = paperLibrary.listPapersPage(req.query);
      const out = { papers: page.papers, total: page.total, count: page.count };
      if (page.nextCursor) out.nextCursor = page.nextCursor;
      res.json(out);
    }));

    app.post(prefix + '/papers', auth, apiWrap(async function (req, res) {
      let body = Object.assign({}, req.body || {});
      body.actor = actor;
      if (!String(body.title || '').trim() && body.doi) {
        const meta = await fetchDoiMetadata(body.doi);
        body = Object.assign({}, meta, body, {
          title: String(body.title || '').trim() || meta.title,
          authors: Array.isArray(body.authors) && body.authors.length ? body.authors : meta.authors,
          year: body.year != null && body.year !== '' ? body.year : meta.year,
          venue: body.venue || meta.venue,
          url: body.url || meta.url,
          abstract: body.abstract || meta.abstract,
          source: 'doi',
        });
      }
      const paper = paperLibrary.createPaper(body);
      publishPaperEvent('paper-changed', { paperId: paper.id, actor });
      markSearchDirty(paper.id);
      res.status(201).json({ paper });
    }));

    app.get(prefix + '/papers/:id', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      res.json(paperLibrary.getPaperBundle(req.params.id));
    }));

    /* 切片 6：按页读取已登记 PDF 的文本（只认 paper.pdf.id，不接受任意路径/pdfId） */
    app.get(prefix + '/papers/:id/pages-text', auth, ctxWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const meta = paperMetaOf(req.params.id);
      if (!meta.pdfId) throw httpErr(404, 'pdf_not_found', '论文没有 PDF');
      const q = parsePagesTextQuery(req.query || {});
      const out = await pickPagesText(meta.paper, q.pages, q.maxChars);
      if (out.pages.length === 0) throw httpErr(422, 'pages_out_of_range', '请求页码全部超出 PDF 页数');
      res.json({
        paperId: meta.id,
        pdfId: meta.pdfId,
        totalPages: out.totalPages,
        pages: out.pages,
        warnings: out.warnings,
      });
    }));

    app.patch(prefix + '/papers/:id', auth, apiWrap(async function (req, res) {
      const paper = paperLibrary.updatePaper(req.params.id, req.body || {}, req.body || {}, { actor });
      publishPaperEvent('paper-changed', { paperId: paper.id, actor });
      markSearchDirty(paper.id);
      res.json({ paper });
    }));

    app.delete(prefix + '/papers/:id', auth, apiWrap(async function (req, res) {
      const paper = paperLibrary.deletePaper(req.params.id, req.body || {}, { actor });
      publishPaperEvent('paper-changed', { paperId: paper.id, actor });
      markSearchDirty(paper.id);
      res.json({ paper });
    }));

    app.post(prefix + '/papers/:id/restore', auth, apiWrap(async function (req, res) {
      const paper = paperLibrary.restorePaper(req.params.id, { actor });
      publishPaperEvent('paper-changed', { paperId: paper.id, actor });
      markSearchDirty(paper.id);
      res.json({ paper });
    }));

    app.post(prefix + '/papers/:id/pdf', auth,
      express.raw({ type: () => true, limit: '100mb' }),
      apiWrap(async function (req, res) {
        if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'raw body required' });
        const paper = paperLibrary.uploadPdf(req.params.id, req.body, req.query.filename || 'paper.pdf', { actor });
        publishPaperEvent('pdf-changed', { paperId: paper.id, actor });
        markSearchDirty(paper.id);
        res.status(201).json({ pdf: paper.pdf, paper });
      })
    );

    app.delete(prefix + '/papers/:id/pdf', auth, apiWrap(async function (req, res) {
      const paper = paperLibrary.removePdf(req.params.id, req.body || {}, { actor });
      publishPaperEvent('pdf-changed', { paperId: paper.id, actor });
      markSearchDirty(paper.id);
      res.json({ paper });
    }));

    app.get(prefix + '/pdfs/:pdfId', auth, function (req, res) {
      function failPdf(status) {
        if (res.headersSent) {
          try { res.destroy(); } catch (_) {}
          return;
        }
        res.removeHeader('Content-Type');
        res.removeHeader('Content-Length');
        res.removeHeader('Content-Range');
        res.removeHeader('Accept-Ranges');
        res.status(status).json({ error: status === 404 ? 'pdf not found' : 'pdf read failed' });
      }
      let st;
      try { st = paperLibrary.pdfStat(req.params.pdfId); }
      catch (e) {
        const status = (e && e.status) || 500;
        const message = e && e.status ? e.message : (status === 404 ? 'pdf not found' : 'pdf read failed');
        return res.status(status).json({ error: message });
      }
      let stat;
      try { stat = fs.statSync(st.abs); }
      catch (e) { return failPdf(e && e.code === 'ENOENT' ? 404 : 500); }
      function sendStream(streamOpts) {
        let stream;
        try { stream = fs.createReadStream(st.abs, streamOpts); }
        catch (e) { return failPdf(e && e.code === 'ENOENT' ? 404 : 500); }
        /* 读盘失败（文件被删/权限/磁盘错误）必须走 error 监听：否则未捕获 error 会打崩进程 */
        stream.on('error', function (e) {
          failPdf(e && e.code === 'ENOENT' ? 404 : 500);
        });
        res.on('close', function () {
          if (!res.writableEnded) { try { stream.destroy(); } catch (_) {} }
        });
        stream.pipe(res);
      }
      res.set('Content-Type', 'application/pdf');
      res.set('Accept-Ranges', 'bytes');
      res.set('Cache-Control', 'no-store');
      const range = req.headers.range;
      if (range) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(String(range));
        if (m) {
          let start = m[1] === '' ? null : parseInt(m[1], 10);
          let end = m[2] === '' ? null : parseInt(m[2], 10);
          if (start == null) {
            /* 后缀范围 bytes=-N：N 大于文件长度时按 RFC 9110 取完整表示，而不是 416 */
            if (!Number.isInteger(end) || end <= 0) {
              res.set('Content-Range', 'bytes */' + stat.size);
              res.status(416).end();
              return;
            }
            start = end >= stat.size ? 0 : stat.size - end;
            end = stat.size - 1;
          }
          if (end == null) end = stat.size - 1;
          else if (end >= stat.size) end = stat.size - 1;
          if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start < 0) {
            res.set('Content-Range', 'bytes */' + stat.size);
            res.status(416).end();
            return;
          }
          res.status(206);
          res.set('Content-Range', 'bytes ' + start + '-' + end + '/' + stat.size);
          res.set('Content-Length', String(end - start + 1));
          return sendStream({ start, end });
        }
      }
      res.set('Content-Length', String(stat.size));
      sendStream(undefined);
    });

    app.get(prefix + '/papers/:id/notes', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const includeDeleted = req.query.includeDeleted === '1' || req.query.includeDeleted === 'true';
      res.json({ notes: paperLibrary.listNotes(req.params.id, { includeDeleted }) });
    }));

    app.post(prefix + '/papers/:id/notes', auth, apiWrap(async function (req, res) {
      const body = Object.assign({}, req.body || {}, { actor });
      const note = paperLibrary.createNote(req.params.id, body);
      publishPaperEvent('note-created', { paperId: req.params.id, noteId: note.id, actor });
      markSearchDirty(req.params.id);
      res.status(201).json({ note });
    }));

    app.get(prefix + '/notes/:id', auth, apiWrap(async function (req, res) {
      res.json({ note: paperLibrary.getNote(req.params.id) });
    }));

    app.patch(prefix + '/notes/:id', auth, apiWrap(async function (req, res) {
      const note = paperLibrary.updateNote(req.params.id, req.body || {}, req.body || {}, { actor });
      publishPaperEvent('note-updated', { paperId: note.paper, noteId: note.id, actor });
      markSearchDirty(note.paper);
      res.json({ note });
    }));

    app.delete(prefix + '/notes/:id', auth, apiWrap(async function (req, res) {
      const note = paperLibrary.deleteNote(req.params.id, req.body || {}, { actor });
      publishPaperEvent('note-deleted', { paperId: note.paper, noteId: note.id, actor });
      markSearchDirty(note.paper);
      res.json({ note });
    }));

    app.post(prefix + '/notes/:id/restore', auth, apiWrap(async function (req, res) {
      const note = paperLibrary.restoreNote(req.params.id, { actor });
      publishPaperEvent('note-restored', { paperId: note.paper, noteId: note.id, actor });
      markSearchDirty(note.paper);
      res.json({ note });
    }));

    app.get(prefix + '/papers/:id/layout', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const r = paperLibrary.readLayout(req.params.id);
      res.json({ layout: r.layout, corrupt: r.corrupt });
    }));

    app.put(prefix + '/papers/:id/layout', auth, apiWrap(async function (req, res) {
      const layout = paperLibrary.saveLayout(req.params.id, req.body || {}, req.body || {}, { actor });
      publishPaperEvent('layout-changed', { paperId: req.params.id, actor });
      res.json({ layout });
    }));

    app.post(prefix + '/papers/:id/layout/reset', auth, apiWrap(async function (req, res) {
      const body = req.body || {};
      if (body.confirm !== true)
        return res.status(400).json({ error: 'confirm required', code: 'confirm_required' });
      const layout = paperLibrary.resetLayout(req.params.id, { actor });
      publishPaperEvent('layout-changed', { paperId: req.params.id, actor });
      res.json({ layout });
    }));

    app.get(prefix + '/papers/:id/links', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      res.json(paperLibrary.getLinks(req.params.id));
    }));

    app.post(prefix + '/papers/:id/links', auth, apiWrap(async function (req, res) {
      const out = paperLibrary.createLink(req.params.id, req.body || {}, { actor });
      publishPaperEvent('links-changed', { paperId: req.params.id, actor });
      res.status(201).json(out);
    }));

    app.patch(prefix + '/links/:id', auth, apiWrap(async function (req, res) {
      const rawPaperId = req.headers['x-lxp-paper-id'];
      const paperId = typeof rawPaperId === 'string' && rawPaperId.trim() ? rawPaperId.trim() : undefined;
      const out = paperLibrary.updateLink(req.params.id, req.body || {}, req.body || {}, { actor, paperId });
      if (out && out.paperId) publishPaperEvent('links-changed', { paperId: out.paperId, actor });
      res.json(out);
    }));

    app.delete(prefix + '/links/:id', auth, apiWrap(async function (req, res) {
      const rawPaperId = req.headers['x-lxp-paper-id'];
      const paperId = typeof rawPaperId === 'string' && rawPaperId.trim() ? rawPaperId.trim() : undefined;
      const out = paperLibrary.deleteLink(req.params.id, req.body || {}, { actor, paperId });
      if (out && out.paperId) publishPaperEvent('links-changed', { paperId: out.paperId, actor });
      res.json(out);
    }));

    app.post(prefix + '/papers/:id/links/reset', auth, apiWrap(async function (req, res) {
      const body = req.body || {};
      if (body.confirm !== true)
        return res.status(400).json({ error: 'confirm required', code: 'confirm_required' });
      const out = paperLibrary.resetLinks(req.params.id, { actor });
      publishPaperEvent('links-changed', { paperId: req.params.id, actor });
      res.json({ links: out.links, updatedAt: out.updatedAt });
    }));

    /* 切片 3：按 DOI / arXiv 抓取外部元数据（只读，不落库） */
    app.get(prefix + '/fetch-metadata', auth, apiWrap(async function (req, res) {
      const q = req.query || {};
      const doi = typeof q.doi === 'string' ? q.doi.trim() : '';
      const arxiv = typeof q.arxiv === 'string' ? q.arxiv.trim() : '';
      if ((q.doi !== undefined && typeof q.doi !== 'string') ||
          (q.arxiv !== undefined && typeof q.arxiv !== 'string') ||
          (!!doi === !!arxiv))
        throw httpErr(400, 'query_target_required', 'doi 与 arxiv 必须恰好提供一个');
      const metadata = doi ? await metadataClient.fetchByDoi(doi) : await metadataClient.fetchByArxiv(arxiv);
      res.set('Cache-Control', 'no-store');
      res.json({ metadata });
    }));

    /* 切片 3：按 DOI / arXiv 抓取并去重入库（可同时抓 arXiv PDF） */
    app.post(prefix + '/fetch', auth, apiWrap(async function (req, res) {
      const body = parseJsonPlain(req.body);
      if (!body) throw httpErr(422, 'invalid_fetch_body', '请求体必须是 JSON 对象');
      const allowed = new Set(['doi', 'arxiv', 'pdf', 'tags']);
      for (const k of Object.keys(body)) {
        if (!allowed.has(k)) throw httpErr(422, 'invalid_fetch_body', '请求体含未知字段：' + k);
      }
      if ('doi' in body && typeof body.doi !== 'string')
        throw httpErr(422, 'invalid_fetch_body', 'doi 必须是字符串');
      if ('arxiv' in body && typeof body.arxiv !== 'string')
        throw httpErr(422, 'invalid_fetch_body', 'arxiv 必须是字符串');
      if ('pdf' in body && typeof body.pdf !== 'boolean')
        throw httpErr(422, 'invalid_fetch_body', 'pdf 必须是布尔值');
      if ('tags' in body && (!Array.isArray(body.tags) || body.tags.some(function (t) { return typeof t !== 'string'; })))
        throw httpErr(422, 'invalid_fetch_body', 'tags 必须是字符串数组');
      const rawDoi = typeof body.doi === 'string' && body.doi.trim() ? body.doi.trim() : '';
      const rawArxiv = typeof body.arxiv === 'string' && body.arxiv.trim() ? body.arxiv.trim() : '';
      const hasDoi = !!rawDoi;
      const hasArxiv = !!rawArxiv;
      if (hasDoi === hasArxiv)
        throw httpErr(400, 'fetch_target_required', 'doi 与 arxiv 必须恰好提供一个');
      let d = '';
      let a = null;
      let sourceIdTry = '';
      let dedupKey = '';
      if (hasDoi) {
        d = normalizeDoi(body.doi);
        sourceIdTry = 'doi:' + d;
        dedupKey = 'doi:' + d;
      } else {
        a = parseArxivId(body.arxiv);
        sourceIdTry = 'arxiv:' + a.arxivId;
        dedupKey = 'arxiv:' + a.arxivId;
      }

      async function handleDedupe(existing, knownArxivId, meta) {
        let paper = existing;
        let pdfAttached = !!existing.pdf;
        let pdfError;
        let uploaded = false;
        if (body.pdf === true && !existing.pdf) {
          const aid = knownArxivId || arxivIdOfPaper(existing) || (meta && meta.arxivId) || null;
          if (aid) {
            const r = await tryAttachPdfFromArxiv(existing, aid, actor);
            paper = r.paper;
            pdfAttached = r.pdfAttached;
            if (r.pdfError) pdfError = r.pdfError;
            if (pdfAttached && !existing.pdf) uploaded = true;
          }
        }
        if (uploaded) {
          publishPaperEvent('pdf-changed', { paperId: existing.id, actor });
          markSearchDirty(existing.id);
        }
        const out = Object.assign({ paper: paper, created: false, deduped: true, pdfAttached: pdfAttached },
          pdfError ? { pdfError: pdfError } : {});
        return res.status(200).json(out);
      }

      const pre = findExistingByIdentity({ doi: hasDoi ? d : '', sourceId: sourceIdTry });
      if (pre.where === 'active')
        return await handleDedupe(pre.paper, hasArxiv ? a.arxivId : arxivIdOfPaper(pre.paper), null);
      if (pre.where === 'trash')
        throw httpErr(409, 'paper_in_trash', '该 DOI/arXiv 对应的论文在回收站中，请先恢复或手动处理', { paperId: pre.paper.id });

      return await withFetchLock(dedupKey, async function () {
        const again = findExistingByIdentity({ doi: hasDoi ? d : '', sourceId: sourceIdTry });
        if (again.where === 'active')
          return await handleDedupe(again.paper, hasArxiv ? a.arxivId : arxivIdOfPaper(again.paper), null);
        if (again.where === 'trash')
          throw httpErr(409, 'paper_in_trash', '该 DOI/arXiv 对应的论文在回收站中，请先恢复或手动处理', { paperId: again.paper.id });
        const meta = hasDoi ? await metadataClient.fetchByDoi(body.doi) : await metadataClient.fetchByArxiv(body.arxiv);
        const finalDoi = meta.doi || (hasDoi ? d : '');
        const sourceIdFinal = meta.arxivId ? ('arxiv:' + meta.arxivId) : ('doi:' + (hasDoi ? d : finalDoi));
        const cross = findExistingByIdentity({ doi: finalDoi, sourceId: sourceIdFinal });
        if (cross.where === 'active')
          return await handleDedupe(cross.paper, meta.arxivId || arxivIdOfPaper(cross.paper), meta);
        if (cross.where === 'trash')
          throw httpErr(409, 'paper_in_trash', '该 DOI/arXiv 对应的论文在回收站中，请先恢复或手动处理', { paperId: cross.paper.id });
        const created = paperLibrary.createPaper({
          title: meta.title,
          authors: meta.authors,
          year: meta.year,
          venue: meta.venue,
          doi: finalDoi,
          url: meta.url || (finalDoi ? 'https://doi.org/' + finalDoi : ''),
          abstract: meta.abstract,
          tags: Array.isArray(body.tags) ? body.tags : [],
          status: 'unread',
          source: meta.arxivId ? 'arxiv' : 'doi',
          sourceId: sourceIdFinal,
          actor: actor,
        });
        publishPaperEvent('paper-changed', { paperId: created.id, actor: actor });
        markSearchDirty(created.id);
        let paper = created;
        let pdfAttached = false;
        let pdfError;
        if (body.pdf === true && meta.arxivId) {
          const r = await tryAttachPdfFromArxiv(created, meta.arxivId, actor);
          paper = r.paper;
          pdfAttached = r.pdfAttached;
          if (r.pdfError) pdfError = r.pdfError;
        }
        if (pdfAttached) {
          publishPaperEvent('pdf-changed', { paperId: created.id, actor: actor });
          markSearchDirty(created.id);
        }
        const out = Object.assign({ paper: paper, created: true, pdfAttached: pdfAttached },
          pdfError ? { pdfError: pdfError } : {});
        return res.status(201).json(out);
      });
    }));

    /* 切片 3：单篇导出 zip（复用 paper-zip.js 的 assembleSinglePaperZip） */
    function sendExportZip(res, zipOut, filename) {
      const buffer = zipOut && zipOut.buffer;
      if (!Buffer.isBuffer(buffer)) throw httpErr(500, 'export_failed', '导出失败');
      const name = filename || 'lxp-papers-export.zip';
      res.status(200);
      res.set('Content-Type', 'application/zip');
      res.set('Content-Length', String(buffer.length));
      res.set('Content-Disposition', 'attachment; filename="' + name + '"');
      res.set('Cache-Control', 'no-store');
      res.end(buffer);
    }

    app.get(prefix + '/papers/:id/export', auth, apiWrap(async function (req, res) {
      const raw = req.query.includePdf;
      let includePdf = true;
      if (raw !== undefined && raw !== '') {
        if (raw === '1' || raw === 'true') includePdf = true;
        else if (raw === '0' || raw === 'false') includePdf = false;
        else throw httpErr(422, 'invalid_include_pdf', 'includePdf 参数非法');
      }
      const out = assembleSinglePaperZip(paperLibrary, req.params.id, { includePdf: includePdf });
      sendExportZip(res, out, 'lxp-paper-' + req.params.id + '.zip');
    }));

    app.get(prefix + '/search', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const rawScope = req.query.scope;
      if (rawScope != null && rawScope !== '' && rawScope !== 'all' && rawScope !== 'meta' && rawScope !== 'note')
        throw httpErr(422, 'invalid_scope', 'scope 非法');
      const q = req.query.q != null ? String(req.query.q).trim() : '';
      if (!q) {
        const papers = paperLibrary.searchPapers(req.query);
        return res.json({ papers, total: papers.length });
      }
      const scope = rawScope == null || rawScope === '' ? 'all' : String(rawScope);
      ensureSearchFsWatcher();
      /* 先让出一次事件循环：刚落盘的文件变更通知能在这轮 poll 阶段送达并标脏 */
      await new Promise(function (resolve) { setImmediate(resolve); });
      const matches = searchIndex.match(q, scope);
      const baseQuery = Object.assign({}, req.query);
      delete baseQuery.q;
      delete baseQuery.scope;
      const hasBaseFilter = ['status', 'tag', 'pdfStatus'].some(function (k) {
        return baseQuery[k] !== undefined && baseQuery[k] !== '';
      });
      const papers = [];
      if (hasBaseFilter) {
        const base = paperLibrary.searchPapers(baseQuery);
        for (const p of base) {
          const m = matches.get(p.id);
          if (!m) continue;
          papers.push(Object.assign({}, p, { matchedIn: m.matchedIn, snippets: m.snippets }));
        }
      } else {
        for (const [id, m] of matches) {
          const p = searchIndex.paperOf(id);
          if (!p) continue;
          papers.push(Object.assign({}, p, { matchedIn: m.matchedIn, snippets: m.snippets }));
        }
        papers.sort(function (a, b) {
          const t = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
          if (t) return t;
          return String(a.id).localeCompare(String(b.id));
        });
      }
      res.json({ papers, total: papers.length });
    }));

    app.post(prefix + '/search/reindex', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      ensureSearchFsWatcher();
      res.json(searchIndex.reindex());
    }));

    app.get(prefix + '/integrity', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      res.json(paperLibrary.integrityCheck({ readOnly: !!req.readOnlyToken }));
    }));

    /* ============================================================
       切片 4 路由：Zotero 迁移 / 重锚 / 导入导出 / 维护清理
       ============================================================ */
    app.get(prefix + '/events', auth, function (req, res) {
      if (!eventHub || typeof eventHub.subscribe !== 'function') {
        res.status(503).json({ error: 'events_unavailable' });
        return;
      }
      eventHub.subscribe(req, res);
    });

    /* POST 迁移（sync 默认 true；sync:false 立即 202 后台跑） */
    app.post(prefix + '/migration/zotero', auth, apiWrap(async function (req, res) {
      const body = parseJsonPlain(req.body);
      if (!body) throw httpErr(400, 'invalid_json', '请求体必须是 JSON 对象');
      const src = body.source;
      if (!src || typeof src !== 'object' || Array.isArray(src)) throw httpErr(422, 'invalid_source', 'source 必填');
      if (src.type === 'local-api') {
        if (src.baseUrl != null && (typeof src.baseUrl !== 'string' || !src.baseUrl.trim()))
          throw httpErr(422, 'invalid_source', 'source.baseUrl 非法');
        if (src.userID != null && (!Number.isInteger(Number(src.userID)) || Number(src.userID) < 0))
          throw httpErr(422, 'invalid_source', 'source.userID 非法');
      } else if (src.type === 'export-json') {
        if (typeof src.path !== 'string' || !src.path.trim())
          throw httpErr(422, 'invalid_source', 'source.path 必填');
      } else if (src.type === 'inline') {
        if (!Array.isArray(src.items)) throw httpErr(422, 'invalid_source', 'source.items 必须是数组');
      } else {
        throw httpErr(422, 'invalid_source', 'source.type 非法');
      }
      const dryRun = body.dryRun === undefined ? true : body.dryRun;
      const sync = body.sync === undefined ? true : body.sync;
      const attachToTasks = body.attachToTasks === undefined ? false : body.attachToTasks;
      if (typeof dryRun !== 'boolean' || typeof sync !== 'boolean' || typeof attachToTasks !== 'boolean')
        throw httpErr(422, 'invalid_args', 'dryRun/sync/attachToTasks 必须是布尔值');

      const migrationId = 'pm_' + crypto.randomUUID();
      pruneMigrationJobs();
      const job = {
        migrationId, status: 'running', dryRun,
        startedAt: new Date().toISOString(), finishedAt: null,
        report: null, error: null, errorStatus: null, errorCode: null,
      };
      migrationJobs.set(migrationId, job);
      const runPromise = paperMigration.runZoteroMigration({
        source: src, dryRun, attachToTasks, store: paperLibrary, attachmentsStore: attachments,
        actor, migrationId, writeReportFile: true,
      });
      function hookMigrationDone(report) {
        job.report = report || null;
        job.finishedAt = (report && report.finishedAt) || new Date().toISOString();
        if (report && report.status === 'failed') {
          job.status = 'failed';
          job.error = report.error || 'migration failed';
          job.errorStatus = report.errorStatus || 502;
          job.errorCode = report.errorCode || 'migration_failed';
        } else {
          job.status = 'done';
        }
        if (job.status === 'done' && !dryRun) {
          try {
            const seen = new Set();
            for (const it of (report && Array.isArray(report.items) ? report.items : [])) {
              if (!it || !it.paperId) continue;
              if (it.action !== 'created' && it.action !== 'skippedExisting') continue;
              if (!seen.has(it.paperId)) {
                seen.add(it.paperId);
                publishPaperEvent('paper-changed', { paperId: it.paperId, actor });
              }
              if (it.pdfAttached) publishPaperEvent('pdf-changed', { paperId: it.paperId, actor });
              markSearchDirty(it.paperId);
            }
          } catch (_) {}
        }
      }
      function failedReport(message, status, code) {
        return {
          migrationId, dryRun, status: 'failed', sourceType: src.type,
          startedAt: job.startedAt, finishedAt: new Date().toISOString(), durationMs: 0,
          error: message, errorStatus: status, errorCode: code,
          stats: { totalItems: 0, created: 0, skippedExisting: 0, linkedPdfs: 0, pdfFailed: 0, failed: 0, extraPdfsSkipped: 0, ignoredChildren: 0, matchedBySourceId: 0, matchedByDoi: 0, matchedByPdfSha: 0 },
          items: [], taskLinks: { enabled: false, created: 0, skipped: 0, failed: 0, details: [] },
        };
      }
      if (!sync) {
        runPromise.then(function (report) {
          try { hookMigrationDone(report); } catch (_) {}
        }).catch(function (e) {
          const es = e && typeof e.status === 'number' ? e.status : 502;
          const ec = e && e.code ? String(e.code) : 'migration_failed';
          job.status = 'failed';
          job.finishedAt = new Date().toISOString();
          job.error = String(e && e.message || e);
          job.errorStatus = es;
          job.errorCode = ec;
          job.report = failedReport(job.error, es, ec);
        });
        return res.status(202).json({ migrationId, status: 'running' });
      }
      try {
        const report = await runPromise;
        hookMigrationDone(report);
        if (job.status === 'failed') {
          const es = typeof job.errorStatus === 'number' ? job.errorStatus : 502;
          const status = es >= 400 && es < 500 ? es : 502;
          return res.status(status).json({
            ok: false,
            error: 'migration_failed',
            code: job.errorCode || 'migration_failed',
            message: job.error,
            migrationId,
            reason: job.error,
            report: job.report,
          });
        }
        return res.json({ ok: true, migrationId, status: job.status, dryRun, report: job.report });
      } catch (e) {
        const es = e && typeof e.status === 'number' ? e.status : 502;
        const ec = e && e.code ? String(e.code) : 'migration_failed';
        job.status = 'failed';
        job.finishedAt = new Date().toISOString();
        job.error = String(e && e.message || e);
        job.errorStatus = es;
        job.errorCode = ec;
        job.report = failedReport(job.error, es, ec);
        const status = es >= 400 && es < 500 ? es : 502;
        return res.status(status).json({
          ok: false,
          error: 'migration_failed',
          code: ec,
          message: job.error,
          migrationId,
          reason: job.error,
          report: job.report,
        });
      }
    }));

    app.get(prefix + '/migration/zotero/:migrationId', auth, apiWrap(async function (req, res) {
      res.set('Cache-Control', 'no-store');
      const id = String(req.params.migrationId || '');
      if (!/^pm_[A-Za-z0-9-]+$/.test(id)) throw httpErr(404, 'migration_not_found', 'migration not found');
      const job = migrationJobs.get(id);
      if (job) {
        if (job.status === 'running') return res.json({ migrationId: id, status: 'running' });
        if (job.report) {
          return res.json({
            migrationId: id,
            status: job.status,
            dryRun: job.report.dryRun != null ? job.report.dryRun : job.dryRun,
            report: job.report,
          });
        }
        return res.json({
          migrationId: id,
          status: job.status,
          ...(job.error ? { error: job.error } : {}),
          ...(job.errorStatus != null ? { errorStatus: job.errorStatus } : {}),
          ...(job.errorCode ? { errorCode: job.errorCode } : {}),
        });
      }
      const file = path.join(paperLibrary.getRootDir(), '_audit', 'migration-' + id + '.json');
      if (fs.existsSync(file)) {
        let parsed = null;
        try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { parsed = null; }
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return res.json({
            migrationId: id,
            status: typeof parsed.status === 'string' ? parsed.status : 'done',
            dryRun: parsed.dryRun,
            report: parsed,
            persisted: true,
          });
        }
      }
      throw httpErr(404, 'migration_not_found', 'migration not found');
    }));

    /* 重锚预检：raw PDF（仅本路由） */
    app.post(prefix + '/papers/:id/reanchor/plan', auth,
      express.raw({ type: () => true, limit: '100mb' }),
      apiWrap(async function (req, res) {
        if (!Buffer.isBuffer(req.body)) throw httpErr(400, 'raw_body_required', 'raw PDF body required');
        const p = paperLibrary.getPaper(req.params.id);
        if (!p.pdf) throw httpErr(422, 'paper_has_no_pdf', '论文还没有 PDF，请直接上传 PDF');
        const info = paperLibrary.validatePdfBuffer(req.body);
        let textRes;
        try { textRes = await extractPdfPagesText(req.body); }
        catch (e) {
          if (e && e.status) throw e;
          throw httpErr(422, 'invalid_pdf', 'PDF 文本解析失败');
        }
        const newPages = info.pages;
        if (textRes && textRes.totalPages != null && Number(textRes.totalPages) !== newPages)
          throw httpErr(422, 'invalid_pdf', 'PDF 页数解析不一致');
        const pages = textRes && Array.isArray(textRes.pages) ? textRes.pages : [];
        const notes = paperLibrary.listNotes(p.id);
        const all = paperLibrary.listNotes(p.id, { includeDeleted: true });
        const deletedNotesCount = Math.max(0, all.length - notes.length);
        const extraCounts = {};
        for (const n of notes) {
          extraCounts[n.id] = Array.isArray(n.extraAnchors) ? n.extraAnchors.length : 0;
        }
        const planned = paperReanchor.planReanchor({ notes, newPagesData: pages, newPages });
        const nowMs = Date.now();
        sweepReanchorPlans(nowMs);
        const stagingPath = writeReanchorStaging(req.body);
        const token = 'ra_' + crypto.randomUUID();
        const expiresAt = nowMs + REANCHOR_PLAN_TTL_MS;
        reanchorPlans.set(token, {
          token, paperId: p.id, stagingPath, newPdfId: info.pdfId, newPages,
          oldPdfId: p.pdf.id, baseUpdatedAt: p.updatedAt,
          planItems: planned.items, extraCounts, createdAt: nowMs, expiresAt, deletedNotesCount,
        });
        res.json({
          token, paperId: p.id, baseUpdatedAt: p.updatedAt,
          newPdfId: info.pdfId, newPages, oldPdfId: p.pdf.id,
          expiresAt: new Date(expiresAt).toISOString(),
          deletedNotesCount, items: planned.items, summary: planned.summary,
        });
      })
    );

    app.post(prefix + '/papers/:id/reanchor/commit', auth, apiWrap(async function (req, res) {
      const body = parseJsonPlain(req.body);
      if (!body) throw httpErr(400, 'invalid_json', '请求体必须是 JSON 对象');
      if (body.confirm !== true) throw httpErr(400, 'confirm_required', 'confirm 必须为 true');
      if (typeof body.token !== 'string' || !body.token.trim())
        throw httpErr(400, 'invalid_token', 'token 非法');
      const entry = reanchorPlans.get(body.token);
      if (!entry) throw httpErr(404, 'reanchor_plan_not_found', 'reanchor plan not found');
      const nowMs = Date.now();
      if (nowMs > entry.expiresAt) {
        reanchorPlans.delete(entry.token);
        try { fs.unlinkSync(entry.stagingPath); } catch (_) {}
        throw httpErr(410, 'reanchor_plan_expired', '重锚预检已过期，请重新预检');
      }
      if (entry.paperId !== req.params.id)
        throw httpErr(400, 'reanchor_paper_mismatch', 'token 与论文不匹配');
      if (typeof body.baseUpdatedAt !== 'string' || !body.baseUpdatedAt)
        throw httpErr(400, 'missing_base_updated_at', '缺少 baseUpdatedAt');
      let overrides = {};
      if (body.overrides !== undefined) {
        if (!body.overrides || typeof body.overrides !== 'object' || Array.isArray(body.overrides))
          throw httpErr(422, 'invalid_overrides', 'overrides 非法');
        const planItemsById = new Map(entry.planItems.map(function (it) { return [it.noteId, it]; }));
        const planIds = new Set(planItemsById.keys());
        const newPages = entry.newPages;
        for (const k of Object.keys(body.overrides)) {
          if (!planIds.has(k)) throw httpErr(422, 'unknown_override_note', 'overrides 含未知 noteId');
          const v = body.overrides[k];
          if (Number.isInteger(v)) {
            if (v < 1 || v > newPages)
              throw httpErr(422, 'override_page_out_of_range', 'override 页码越界');
            overrides[k] = v;
            continue;
          }
          if (!v || typeof v !== 'object' || Array.isArray(v))
            throw httpErr(422, 'override_page_out_of_range', 'override 页码越界');
          /* 切片 8（DC8-2）：新格式 {page?|anchorPage?, extra?|extraPages?} */
          const normOv = {};
          const mainPage = v.page !== undefined ? v.page : v.anchorPage;
          if (mainPage !== undefined) {
            if (!Number.isInteger(mainPage) || mainPage < 1 || mainPage > newPages)
              throw httpErr(422, 'override_page_out_of_range', 'override 页码越界');
            normOv.page = mainPage;
          }
          const extraMap = v.extra !== undefined ? v.extra : v.extraPages;
          if (extraMap !== undefined) {
            if (!extraMap || typeof extraMap !== 'object' || Array.isArray(extraMap))
              throw httpErr(422, 'invalid_overrides', 'overrides.extra 非法');
            const planItem = planItemsById.get(k);
            const extraPlans = planItem && Array.isArray(planItem.extraPlans)
              ? planItem.extraPlans
              : (planItem && Array.isArray(planItem.extraAnchorPlans) ? planItem.extraAnchorPlans : []);
            const planExtras = extraPlans.length;
            const normExtra = {};
            for (const ek of Object.keys(extraMap)) {
              if (!/^(0|[1-9]\d*)$/.test(ek)) throw httpErr(422, 'invalid_overrides', 'overrides.extra 索引非法');
              const idx = Number(ek);
              if (idx >= planExtras) throw httpErr(422, 'invalid_overrides', 'overrides.extra 索引越界');
              const ev = extraMap[ek];
              if (Number.isInteger(ev)) {
                if (ev < 1 || ev > newPages)
                  throw httpErr(422, 'override_page_out_of_range', 'override 页码越界');
                normExtra[ek] = ev;
              } else if (ev && typeof ev === 'object' && !Array.isArray(ev)) {
                if (!Number.isInteger(ev.page) || ev.page < 1 || ev.page > newPages)
                  throw httpErr(422, 'override_page_out_of_range', 'override 页码越界');
                normExtra[ek] = ev.rects !== undefined ? { page: ev.page, rects: ev.rects } : { page: ev.page };
              } else {
                throw httpErr(422, 'override_page_out_of_range', 'override 页码越界');
              }
            }
            normOv.extra = normExtra;
          }
          if (normOv.page === undefined && normOv.extra === undefined)
            throw httpErr(422, 'invalid_overrides', 'overrides 条目非法');
          overrides[k] = normOv;
        }
      }
      let newBuf;
      try { newBuf = fs.readFileSync(entry.stagingPath); }
      catch (e) {
        reanchorPlans.delete(entry.token);
        throw httpErr(410, 'reanchor_plan_invalid', '暂存 PDF 已失效');
      }
      if (sha256Hex(newBuf) !== entry.newPdfId.slice(7)) {
        reanchorPlans.delete(entry.token);
        try { fs.unlinkSync(entry.stagingPath); } catch (_) {}
        throw httpErr(410, 'reanchor_plan_invalid', '暂存 PDF 校验失败');
      }
      const curNotes = paperLibrary.listNotes(req.params.id);
      const curById = new Map(curNotes.map(function (n) { return [n.id, n]; }));
      const curAnchoredIds = curNotes.filter(function (n) { return n.type === 'anchored'; })
        .map(function (n) { return n.id; }).sort();
      const planAnchoredIds = entry.planItems.filter(function (it) { return it.type === 'anchored'; })
        .map(function (it) { return it.noteId; }).sort();
      let extraCountsChanged = false;
      for (const id of planAnchoredIds) {
        const cur = curById.get(id);
        const curLen = cur && Array.isArray(cur.extraAnchors) ? cur.extraAnchors.length : 0;
        if (!entry.extraCounts || entry.extraCounts[id] !== curLen) { extraCountsChanged = true; break; }
      }
      if (curAnchoredIds.length !== planAnchoredIds.length ||
          curAnchoredIds.some(function (id, i) { return id !== planAnchoredIds[i]; }) ||
          extraCountsChanged) {
        throw httpErr(409, 'reanchor_notes_changed', '笔记集合已变化，请重新预检');
      }
      const hasOverride = Object.keys(overrides).length > 0;
      let newPagesData = null;
      if (hasOverride) {
        try {
          const tr = await extractPdfPagesText(newBuf);
          newPagesData = tr.pages;
        } catch (_) { newPagesData = null; }
      }
      const decisions = paperReanchor.resolveCommitDecisions(entry.planItems, overrides, {
        notesById: curById, newPagesData,
      });
      const result = paperLibrary.applyPdfReanchorTransaction(
        req.params.id, newBuf,
        { oldPdfId: entry.oldPdfId, items: decisions.items, extraCounts: entry.extraCounts },
        { baseUpdatedAt: body.baseUpdatedAt },
        { actor }
      );
      reanchorPlans.delete(entry.token);
      try { fs.unlinkSync(entry.stagingPath); } catch (_) {}
      publishPaperEvent('pdf-changed', { paperId: req.params.id, actor });
      for (const r of (Array.isArray(result.results) ? result.results : [])) {
        if (r.action !== 'keep') {
          try { publishPaperEvent('note-updated', { paperId: req.params.id, noteId: r.noteId, actor }); } catch (_) {}
        }
      }
      markSearchDirty(req.params.id);
      res.json(result);
    }));

    /* 批量导出：GET（READ_TOKEN 可读）与 POST 同义 */
    app.get(prefix + '/export', auth, apiWrap(async function (req, res) {
      const out = paperTransfer.assembleBatchZip(paperLibrary, req.query || {});
      sendExportZip(res, out);
    }));
    app.post(prefix + '/export', auth, apiWrap(async function (req, res) {
      const body = parseJsonPlain(req.body);
      if (!body) throw httpErr(400, 'invalid_json', '请求体必须是 JSON 对象');
      const out = paperTransfer.assembleBatchZip(paperLibrary, body);
      sendExportZip(res, out);
    }));

    /* 导入 zip：raw body（仅本路由）；query dryRun / onConflict */
    app.post(prefix + '/import', auth,
      express.raw({ type: () => true, limit: '256mb' }),
      apiWrap(async function (req, res) {
        const q = req.query || {};
        let dryRun = false;
        if (q.dryRun != null && q.dryRun !== '') {
          const dr = String(q.dryRun);
          if (dr === '1' || dr === 'true') dryRun = true;
          else if (dr === '0' || dr === 'false') dryRun = false;
          else throw httpErr(422, 'invalid_dry_run', 'dryRun 参数非法');
        }
        let onConflict = 'skip';
        if (q.onConflict != null && q.onConflict !== '') {
          const oc = String(q.onConflict);
          if (oc === 'skip' || oc === 'rename') onConflict = oc;
          else throw httpErr(422, 'invalid_on_conflict', 'onConflict 参数非法');
        }
        if (!Buffer.isBuffer(req.body)) throw httpErr(400, 'raw_body_required', 'raw zip body required');
        const out = paperTransfer.runImportZip(paperLibrary, req.body, { dryRun, onConflict, actor });
        if (!dryRun) {
          try {
            const ids = Array.from(new Set((out.imported || []).map(function (x) { return x.finalPaperId; })));
            for (const pid of ids) publishPaperEvent('paper-changed', { paperId: pid, actor });
            markSearchDirty(null);
          } catch (_) {}
        }
        res.json(out);
      })
    );

    app.post(prefix + '/maintenance/purge-trash', auth, apiWrap(async function (req, res) {
      let body = req.body;
      if (body == null) body = {};
      if (typeof body !== 'object' || Array.isArray(body))
        throw httpErr(400, 'invalid_json', '请求体必须是 JSON 对象');
      let olderThanDays = 30;
      if (body.olderThanDays !== undefined) {
        if (typeof body.olderThanDays !== 'number' || !Number.isFinite(body.olderThanDays) || body.olderThanDays < 0)
          throw httpErr(422, 'invalid_purge_args', 'olderThanDays 必须是非负数');
        olderThanDays = body.olderThanDays;
      }
      let dryRun = true;
      if (body.dryRun !== undefined) {
        if (typeof body.dryRun !== 'boolean')
          throw httpErr(422, 'invalid_purge_args', 'dryRun 必须是布尔值');
        dryRun = body.dryRun;
      }
      const out = paperLibrary.maintenancePurgeTrash({ olderThanDays, dryRun, actor });
      if (!dryRun) {
        try {
          const linkDirty = new Set();
          const layoutDirty = new Set();
          const searchDirty = new Set();
          for (const p of (out.purgedNotes || [])) {
            if (p && p.paperId) searchDirty.add(p.paperId);
            if (p && p.linksRemoved > 0) linkDirty.add(p.paperId);
            if (p && p.layoutItemsRemoved > 0) layoutDirty.add(p.paperId);
          }
          for (const p of (out.purgedTrashPaths || [])) {
            const m = /^(p_[A-Za-z0-9-]+)$/.exec(String(p));
            if (m) searchDirty.add(m[1]);
          }
          for (const pid of linkDirty) publishPaperEvent('links-changed', { paperId: pid, actor });
          for (const pid of layoutDirty) publishPaperEvent('layout-changed', { paperId: pid, actor });
          for (const pid of searchDirty) markSearchDirty(pid);
        } catch (_) {}
      }
      res.json(out);
    }));
  }
  registerPaperLibraryRoutes('/api/paper-library', 'user');
  registerPaperLibraryRoutes('/api/agent/paper-library', 'zcode');

  app.post('/api/agent/notes', auth, apiWrap(async function (req, res) {
    const body = req.body || {};
    const taskId = body.taskId;
    if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
    const out = await attachments.createNote(taskId, { addedBy: body.by === 'user' ? 'lxp' : 'zcode' });
    const payload = Object.assign({ ok: true }, out);
    if (hideServerPaths(req)) delete payload.absPath;
    res.json(payload);
  }));

  app.post('/api/agent/attachments', auth, apiWrap(async function (req, res) {
    const body = req.body || {};
    const taskId = body.taskId;
    if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
    const kind = String(body.kind || '');
    let rec;
    if (kind === 'paper') rec = await attachments.addPaper(taskId, body);
    else if (kind === 'link') rec = await attachments.addLink(taskId, body);
    else if (kind === 'file') {
      if (String(body.storage || '') !== 'link')
        return res.status(400).json({ error: 'copy files must be uploaded via POST /api/agent/files' });
      rec = await attachments.addFileLink(taskId, body);
    } else return res.status(400).json({ error: 'kind must be paper | link | file(link)' });
    res.json({ ok: true, attachment: rec });
  }));

  app.post('/api/agent/files', auth,
    express.raw({ type: () => true, limit: '200mb' }),
    apiWrap(async function (req, res) {
      const taskId = req.query.taskId;
      if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
      const name = req.query.name || 'file';
      const note = req.query.note || '';
      const mime = String(req.headers['content-type'] || '').split(';')[0].trim();
      if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'raw body required' });
      const rec = await attachments.uploadFile(taskId, name, note, req.body, mime, 'zcode');
      res.json({ ok: true, attachment: rec });
    })
  );

  app.patch('/api/agent/attachments/:aid', auth, apiWrap(async function (req, res) {
    const body = req.body || {};
    const taskId = body.taskId != null ? body.taskId : req.query.taskId;
    if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
    const rec = await attachments.patchAttachment(taskId, req.params.aid, body);
    res.json({ ok: true, attachment: rec });
  }));

  app.delete('/api/agent/attachments/:aid', auth, apiWrap(async function (req, res) {
    const taskId = req.body && req.body.taskId != null ? req.body.taskId : req.query.taskId;
    if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
    const out = await attachments.deleteAttachment(taskId, req.params.aid);
    res.json(out);
  }));

  /* 签名下载（下载链接自带 exp+sig；不需要 Bearer——供 <a>/PDF 查看器使用） */
  app.get('/api/files/:aid', function (req, res) {
    const exp = req.query.exp;
    const sig = req.query.sig;
    if (!attachments.verifyDownloadSignature(req.params.aid, exp, sig))
      return res.status(403).type('text/plain').send('Invalid or expired link');
    const d = attachments.getDownload(req.params.aid);
    if (!d) return res.status(404).type('text/plain').send('File not found');
    if (d.dir) return res.status(409).json({ error: 'directory link', path: d.path });
    const enc = encodeURIComponent(d.name);
    const disp = (d.inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + enc;
    res.set('Cache-Control', 'private, max-age=60');
    res.set('X-Content-Type-Options', 'nosniff');
    res.sendFile(d.abs, {
      headers: {
        'Content-Type': d.mime,
        'Content-Disposition': disp,
      },
    }, function (err) {
      if (err && !res.headersSent) {
        console.error('[attachments:file]', err.message);
        res.status(404).type('text/plain').send('File not found');
      }
    });
  });

  /* ── 未匹配路径统一 404（避免默认错误页泄露路径） ── */
  app.use((req, res) => {
    res.status(404).type('text/plain').send('Not found');
  });

  /* ── 统一错误兜底：body-parser 的 413/400 也返回 JSON ── */
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err && err.type === 'entity.too.large') {
      return res.status(413).json({ error: 'payload too large', code: 'payload_too_large' });
    }
    if (err && err.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'invalid json', code: 'invalid_json' });
    }
    apiError(res, err, req);
  });

  return { app, dataDir: DATA_DIR, dataFile: DATA_FILE, attachments: ATTACHMENT_CFG };
}

/* ============================================================
 * 进程入口：仅当本文件被直接执行（node server.js）时启动
 * ============================================================ */
function main() {
  /* X-18：进程级未捕获异常也记录并进入通用安全状态（停止文献库写入，等待人工确认复位） */
  process.on('uncaughtException', function (err) {
    try { paperLibrary.enterSafeState(err, { scope: 'uncaughtException' }); } catch (_) {}
    console.error('[lxp:uncaughtException]', (err && err.stack) || err);
  });
  process.on('unhandledRejection', function (err) {
    try { paperLibrary.enterSafeState(err, { scope: 'unhandledRejection' }); } catch (_) {}
    console.error('[lxp:unhandledRejection]', (err && err.stack) || err);
  });
  const PORT = process.env.PORT || 3000;
  /* ── 如果没有设 TOKEN，自动生成并提示 ── */
  if (!process.env.TOKEN) {
    const auto = crypto.randomBytes(12).toString('hex');
    console.log(`
⚠️  未设置 TOKEN 环境变量——已生成临时令牌：
   ${auto}

   重启时请设置固定令牌：
   TOKEN=${auto} node server.js
`);
    process.env.TOKEN = auto;
  }
  const { app, dataFile, attachments: ATTACHMENT_CFG } = createApp({ token: process.env.TOKEN });
  app.listen(PORT, () => {
    console.log(`
✅ lxp-system 已启动
   地址：http://localhost:${PORT}
   令牌：${process.env.TOKEN.slice(0, 4)}${'•'.repeat(8)}
   数据：${dataFile}
   附件：${ATTACHMENT_CFG.manifestFile}
   交付物：${ATTACHMENT_CFG.filesDir}${ATTACHMENT_CFG.deliverablesRoot ? ' · link 根 ' + ATTACHMENT_CFG.deliverablesRoot : '（未设 DELIVERABLES_ROOT，link 模式不可用）'}
`);
  });
}

const isEntryPoint = (() => {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const me = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? entry.toLowerCase() === me.toLowerCase() : entry === me;
})();
if (isEntryPoint) main();
