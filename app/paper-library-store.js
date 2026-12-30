/**
 * paper-library-store.js · LXP 文献库存储（路线 A，切片 1）
 * ------------------------------------------------------------
 * 真源：仓库顶层 paper-library/（PAPER_LIBRARY_ROOT 可覆盖）
 *   papers/<paperId>/paper.json        论文元数据
 *   papers/<paperId>/notes/<noteId>.md 一条笔记一个 Markdown（front matter + 正文）
 *   papers/<paperId>/layout.json       便利贴布局（每篇论文一份）
 *   papers/<paperId>/links.json        便利贴关系（切片 2 使用）
 *   pdfs/<sha256>.pdf                  内容寻址 PDF（一篇论文最多一个）
 *   _trash/ _quarantine/ _audit/
 *
 * 写入：原子写（同目录 tmp + rename）；软删；冲突 409。
 * 本模块不碰 data.json / attachments.json。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CFG = { root: null, realRoot: null }; /* realRoot：configure 时缓存的 root() realpath，避免每次路径校验重复 realpathSync */
const PAPER_META_CACHE = new Map(); /* 列表元数据缓存：name -> { mtimeMs, size, paper }（stat 校验 + 写路径显式失效） */
let SAFE_STATE = null;       /* X-18 通用安全状态：未枚举异常后停止写入，等待人工确认复位 */
const PAPER_STATUS = new Set(['unread', 'reading', 'read', 'skipped']);
const PDF_STATUS = new Set(['none', 'pending', 'ready', 'failed']);
const PAPER_SOURCES = new Set(['manual', 'doi', 'arxiv', 'zotero', 'upload']);
const NOTE_TYPES = new Set(['anchored', 'paper-summary', 'concept']);
const NOTE_FRONT_KEYS = new Set([
  'schema', 'id', 'paper', 'pdfId', 'type', 'anchor', 'extraAnchors', 'summary', 'color', 'tags',
  'contextTaskId', 'createdAt', 'updatedAt', 'deletedAt',
  'stale', 'staleReason',
]);
const ANCHOR_KEYS = new Set(['page', 'pageLabel', 'rects', 'quote', 'section', 'attachmentKey']);
const EXTRA_ANCHORS_MAX = 12;
const NOTE_SUMMARY_MAX = 400;
const NOTE_MAX_BYTES = 512 * 1024;
const PDF_MAX_BYTES = 100 * 1024 * 1024;
const PDF_MAX_PAGES = 10000;
const PDF_OBJSTM_MAX_OUTPUT = 4 * 1024 * 1024;
const PDF_OBJSTM_MAX_TOTAL = 16 * 1024 * 1024;
const PDF_OBJSTM_MAX_STREAMS = 128;
const PDF_XREF_MAX_SECTIONS = 1024;
const PDF_INDIRECT_MAX_DEPTH = 32;
const SAFE_ID_RE = /^[A-Za-z0-9_-]+$/;
const SHA256_ID_RE = /^sha256:[a-f0-9]{64}$/;
/* 切片 2：关系图（DP-07）与布局（DP-06）的边界常量；数值来源见 4-结构化/1-规范化.md */
const LINK_TYPES = new Set(['supports', 'refutes', 'extends', 'depends', 'cites']);
const LINK_LABEL_MAX = 200;
const LINKS_MAX = 2000;
const LINKS_MAX_BYTES = 1024 * 1024;
const NOTE_ID_RE = /^pn_[A-Za-z0-9-]+$/;
const LINK_ID_RE = /^l_[A-Za-z0-9-]+$/;
const LAYOUT_NOTES_MAX = 5000;
const LAYOUT_COORD_MIN = -20000;
const LAYOUT_COORD_MAX = 20000;
const LAYOUT_SIZE_MIN = 1;
const LAYOUT_SIZE_MAX = 200;
const LAYOUT_Z_MIN = 0;
const LAYOUT_Z_MAX = 1e9;
const LAYOUT_ZOOM_MIN = 0.1;
const LAYOUT_ZOOM_MAX = 8;

function err(status, message, extra) {
  const e = new Error(message);
  e.status = status;
  if (extra) Object.assign(e, extra);
  return e;
}
function now() { return new Date().toISOString(); }
function safeContextView(ctx) {
  const out = {};
  if (ctx && typeof ctx === 'object') {
    for (const k of Object.keys(ctx)) {
      const v = ctx[k];
      if (typeof v === 'string') out[k] = v.slice(0, 160);
      else if (typeof v === 'number' || typeof v === 'boolean' || v === null) out[k] = v;
    }
  }
  return out;
}
function publicSafeState() {
  if (!SAFE_STATE) return { safe: false, state: 'ready' };
  return {
    safe: true,
    state: 'safe',
    code: SAFE_STATE.code,
    reason: SAFE_STATE.reason,
    context: Object.assign({}, SAFE_STATE.context),
    at: SAFE_STATE.at,
  };
}
export function getSafeState() { return publicSafeState(); }
export function enterSafeState(reason, context) {
  if (SAFE_STATE) return publicSafeState();
  const e = reason && reason.message ? reason : new Error(String(reason || '未枚举异常'));
  SAFE_STATE = {
    code: 'safe_state',
    reason: '未枚举异常（' + String(e.name || 'Error') + '）',
    context: safeContextView(context),
    at: now(),
  };
  /* 上下文与堆栈只写服务端日志；对外 reason 固定脱敏，不返回绝对路径（G-09）。 */
  try {
    console.error('[paper-library:safe]', SAFE_STATE.reason,
      e.stack ? String(e.stack).slice(0, 2000) : String(e.message || ''),
      JSON.stringify(SAFE_STATE.context));
  } catch (_) {}
  return publicSafeState();
}
export function resetSafeState(opts) {
  if (SAFE_STATE) {
    SAFE_STATE = null;
    try { console.warn('[paper-library:safe-reset]', (opts && opts.actor) || 'user'); } catch (_) {}
  }
  return publicSafeState();
}
function assertNotSafe() {
  if (SAFE_STATE)
    throw err(503, '文献库处于通用安全状态（safe）：已停止写入，请人工确认复位', { code: 'safe_state' });
}
const PAPER_META_CACHE_CLEAR_ACTIONS = new Set(['writeImportedPaperBundle', 'applySchemaMigrationFiles']);
const PAPER_META_CACHE_ID_ACTIONS = new Set([
  'createPaper', 'updatePaper', 'deletePaper', 'restorePaper',
  'uploadPdf', 'removePdf', 'applyPdfReanchorTransaction',
]);
function invalidatePaperMetaCache(action, result) {
  if (PAPER_META_CACHE_CLEAR_ACTIONS.has(action)) { PAPER_META_CACHE.clear(); return; }
  if (!PAPER_META_CACHE_ID_ACTIONS.has(action)) return;
  const id = result && typeof result === 'object'
    ? (result.paperId || result.id || (result.paper && result.paper.id) || null)
    : null;
  if (id) PAPER_META_CACHE.delete(String(id));
  else PAPER_META_CACHE.clear();
}
/* 高频写（画布布局/笔记/关系）只恢复根目录崩溃残留并清理根目录级 .tmp-*，
   不递归扫 papers/<id>/notes 整库；结构型写、未知 action 与 configure 仍全量递归。 */
const HOT_SWEEP_ACTIONS = new Set([
  'updatePaper', 'createNote', 'updateNote', 'deleteNote', 'restoreNote',
  'saveLayout', 'resetLayout', 'createLink', 'updateLink', 'deleteLink', 'resetLinks',
]);
function safeWrite(action, fn) {
  assertNotSafe();
  /* 写前再扫一次崩溃残留：上次进程被杀留下的 .tmp-* 先归位/清理，再开始新写入。 */
  try { sweepTmpArtifacts({ recursive: !HOT_SWEEP_ACTIONS.has(action) }); } catch (_) {}
  try {
    const result = fn();
    invalidatePaperMetaCache(action, result);
    return result;
  } catch (e) {
    if (e && e.status) throw e;
    enterSafeState(e, { action: action });
    throw err(500, '文献库写入失败，已进入通用安全状态（safe）', { code: 'safe_state' });
  }
}
function nextIso(prev) {
  const p = Date.parse(prev || '') || 0;
  return new Date(Math.max(Date.now(), p + 1)).toISOString();
}
function uuid(prefix) { return prefix + '_' + crypto.randomUUID(); }
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function hashText(s) { return 'sha256:' + sha256(Buffer.from(String(s), 'utf8')); }
function ensureDir(dir) {
  try { fs.mkdirSync(dir, { recursive: true }); }
  catch (e) { throw fsErr(e, '目录创建'); }
}

export function fsReason(e) {
  const code = e && e.code ? String(e.code) : '';
  const map = {
    ENOSPC: '磁盘空间不足',
    EACCES: '权限不足',
    EPERM: '权限不足',
    EROFS: '只读文件系统',
    ENOENT: '文件不存在',
    EISDIR: '目标不是文件',
    ENOTDIR: '路径非法',
    EEXIST: '目标已存在',
  };
  return (map[code] || '文件系统错误') + (code ? '（' + code + '）' : '');
}
export function fsErr(e, action) {
  return err(e && e.status ? e.status : 500, action + '失败：' + fsReason(e));
}
function atomicWrite(file, data) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  try {
    fs.writeFileSync(tmp, data);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw fsErr(e, '文件写入');
  }
}
function readJson(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw err(422, 'JSON 文件不可读：' + path.basename(file) + '：' + fsReason(e)); }
  try { return JSON.parse(raw); }
  catch (e) { throw err(422, 'JSON 文件解析失败：' + path.basename(file)); }
}
function readText(file) {
  try { return fs.readFileSync(file, 'utf8'); }
  catch (e) { throw err(422, '文本文件不可读：' + path.basename(file) + '：' + fsReason(e)); }
}

function inferTmpPaperId(dirPath, rest) {
  let paperId = null;
  try {
    const j = JSON.parse(fs.readFileSync(path.join(dirPath, 'paper.json'), 'utf8'));
    if (j && typeof j.id === 'string' && /^[A-Za-z0-9_-]+$/.test(j.id)) paperId = j.id;
  } catch (_) {}
  if (!paperId) {
    try {
      for (const id of fs.readdirSync(papersDir())) {
        if (rest.startsWith(id + '-')) { paperId = id; break; }
      }
    } catch (_) {}
  }
  if (!paperId) {
    const m = /^(.*)-\d+-\d+-[0-9a-f]+$/.exec(rest);
    if (m && /^[A-Za-z0-9_-]+$/.test(m[1])) paperId = m[1];
    else {
      const u = /^(p_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(rest);
      if (u) paperId = u[1];
    }
  }
  return paperId;
}
/* 把 backup 里缺失的文件/目录合并进已经存在的新 trash；同名冲突保留新 trash 的内容，
   不能因为新目录已存在就把旧软删笔记永久丢掉。返回 false 表示合并中有失败，调用方保留备份。 */
function mergeMissingInto(srcDir, dstDir) {
  let ok = true;
  ensureDir(dstDir);
  let ents;
  try { ents = fs.readdirSync(srcDir, { withFileTypes: true }); } catch (_) { return false; }
  for (const ent of ents) {
    if (ent.name.includes('.tmp-') || ent.isSymbolicLink()) continue;
    const s = path.join(srcDir, ent.name);
    const d = path.join(dstDir, ent.name);
    if (!fs.existsSync(d)) {
      try { fs.cpSync(s, d, { recursive: true, errorOnExist: true }); }
      catch (e) { ok = false; console.warn('[paper-library:recover-trash]', e.message); }
      continue;
    }
    if (ent.isDirectory()) {
      let dIsDir = false;
      try { dIsDir = fs.statSync(d).isDirectory(); } catch (_) {}
      if (dIsDir && !mergeMissingInto(s, d)) ok = false;
    }
  }
  return ok;
}
function quarantineTmpDir(dirPath, name) {
  try {
    const qdir = path.join(root(), '_quarantine');
    ensureDir(qdir);
    const safeName = name.replace(/[^A-Za-z0-9_.-]/g, '_').slice(0, 120);
    let dest = path.join(qdir, 'recovered-' + safeName);
    let n = 1;
    while (fs.existsSync(dest)) dest = path.join(qdir, 'recovered-' + safeName + '.' + (++n));
    assertInside(dest);
    fs.renameSync(dirPath, dest);
    return true;
  } catch (e) {
    console.warn('[paper-library:recover-trash]', e.message);
    return false;
  }
}
function recoverTrashBackup(dirPath, name) {
  /* 合并删除崩溃窗口：_trash/<paperId> 被 rename 成 .tmp-trash-<paperId>-<token>，
     还没来得及把新 _trash 发布上去。启动/写前把它归位到 _trash/<paperId>；
     若 _trash/<paperId> 已存在，则把备份里缺失的条目合并进去再删备份，绝不把旧软删笔记留在隐藏目录。 */
  const prefix = '.tmp-trash-';
  const rest = name.slice(prefix.length);
  const paperId = inferTmpPaperId(dirPath, rest);
  if (!paperId) return false;
  const trashDest = path.join(root(), '_trash', paperId);
  assertInside(trashDest);
  if (fs.existsSync(trashDest)) {
    if (!mergeMissingInto(dirPath, trashDest)) return false;
    try { fs.rmSync(dirPath, { recursive: true, force: true }); } catch (_) { return false; }
    return true;
  }
  try {
    ensureDir(path.join(root(), '_trash'));
    fs.renameSync(dirPath, trashDest);
    return true;
  } catch (e) {
    console.warn('[paper-library:recover-trash]', e.message);
    return false;
  }
}
function recoverDeadDir(dirPath, name) {
  /* .tmp-dead-<id>-<token> 是删除事务最后一步被移走的 live 目录。
     若 live 与 _trash 都不存在（极端崩溃/丢失），把它还原回 papers/<id>；否则可安全清理。 */
  const rest = name.slice('.tmp-dead-'.length);
  const paperId = inferTmpPaperId(dirPath, rest);
  if (!paperId) return 'quarantine';
  const live = paperDir(paperId);
  const trash = path.join(root(), '_trash', paperId);
  assertInside(live);
  assertInside(trash);
  if (fs.existsSync(live) || fs.existsSync(trash)) return 'cleanup';
  try {
    ensureDir(papersDir());
    fs.renameSync(dirPath, live);
    return 'recovered';
  } catch (e) {
    console.warn('[paper-library:recover-dead]', e.message);
    return 'quarantine';
  }
}
function recoverTmpDirs(protectedPaths) {
  let entries;
  try { entries = fs.readdirSync(root(), { withFileTypes: true }); } catch (_) { return; }
  const protect = (p) => { if (protectedPaths) protectedPaths.add(path.resolve(p)); };
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.isSymbolicLink()) continue;
    const name = ent.name;
    if (!name.startsWith('.tmp-')) continue;
    const p = path.join(root(), name);
    const keepOnFailure = name.startsWith('.tmp-trash-') || name.startsWith('.tmp-dead-');
    try {
      if (name.startsWith('.tmp-trash-')) {
        if (!recoverTrashBackup(p, name) && !quarantineTmpDir(p, name)) protect(p);
        continue;
      }
      if (name.startsWith('.tmp-dead-')) {
        const r = recoverDeadDir(p, name);
        if (r === 'recovered') continue;
        if (r === 'quarantine') {
          if (!quarantineTmpDir(p, name)) protect(p);
          continue;
        }
        /* cleanup：live 或 _trash 已存在，dead 副本可安全清理 */
        try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
        continue;
      }
      /* .tmp-delete-* / .tmp-restore-* 是可重建副本，清理避免被备份脚本复制或无限积累。 */
      try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
    } catch (e) {
      if (keepOnFailure) protect(p);
      console.warn('[paper-library:recover-tmp]', e.message);
    }
  }
}
function sweepTmpArtifacts(opts) {
  if (!CFG.root) return;
  const maxDepth = (opts && opts.recursive === false) ? 0 : 4;
  const protectedPaths = new Set();
  try { recoverTmpDirs(protectedPaths); } catch (_) {}
  try { cleanupTmpFiles(CFG.root, 0, protectedPaths, maxDepth); } catch (_) {}
}
function cleanupTmpFiles(dir, depth, protectedPaths, maxDepth) {
  const limit = maxDepth == null ? 4 : maxDepth;
  if ((depth || 0) > limit) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (e) { return; }
  for (const ent of entries) {
    const p = path.join(dir, ent.name);
    if (ent.isSymbolicLink()) continue;
    if (ent.isDirectory()) {
      if (ent.name.startsWith('.tmp-')) {
        /* 归位/隔离失败的 _trash/dead 备份不能当普通临时目录删掉（会静默丢数据） */
        if (protectedPaths && protectedPaths.has(path.resolve(p))) continue;
        try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
      } else cleanupTmpFiles(p, (depth || 0) + 1, protectedPaths, limit);
      continue;
    }
    if (ent.name.includes('.tmp-')) { try { fs.unlinkSync(p); } catch (e) {} }
  }
}
export function configure(opts) {
  const o = opts || {};
  PAPER_META_CACHE.clear();
  CFG.root = path.resolve(o.root || process.env.PAPER_LIBRARY_ROOT ||
    path.join(__dirname, '..', 'paper-library'));
  CFG.realRoot = null;
  SAFE_STATE = null;
  for (const d of ['papers', 'pdfs', '_trash', '_quarantine', '_audit']) ensureDir(path.join(CFG.root, d));
  try { CFG.realRoot = fs.realpathSync(CFG.root); }
  catch (e) { throw fsErr(e, '路径校验'); }
  sweepTmpArtifacts();
  return { root: CFG.root, version: 1 };
}
function root() {
  if (!CFG.root) throw err(500, 'paper library not configured');
  return CFG.root;
}
function papersDir() { return path.join(root(), 'papers'); }
function pdfsDir() { return path.join(root(), 'pdfs'); }
function paperDir(id) { return path.join(papersDir(), String(id)); }
function paperFile(id) { return path.join(paperDir(id), 'paper.json'); }
function notesDir(id) { return path.join(paperDir(id), 'notes'); }
function noteFile(paperId, noteId) { return path.join(notesDir(paperId), noteId + '.md'); }
function layoutFile(paperId) { return path.join(paperDir(paperId), 'layout.json'); }
function linksFile(paperId) { return path.join(paperDir(paperId), 'links.json'); }

function safeId(id) {
  if (typeof id !== 'string' || !id) throw err(400, '非法 id');
  if (id.includes('/') || id.includes('\\') || id.includes('..') || path.isAbsolute(id))
    throw err(403, '路径越界');
  if (!SAFE_ID_RE.test(id)) throw err(400, '非法 id');
  return id;
}
function assertInside(target) {
  let r;
  try { r = CFG.realRoot || fs.realpathSync(root()); }
  catch (e) { throw fsErr(e, '路径校验'); }
  let cur = path.resolve(target);
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  let real = cur;
  if (fs.existsSync(cur)) {
    try { real = fs.realpathSync(cur); }
    catch (e) { throw fsErr(e, '路径校验'); }
  }
  const rel = path.relative(r, real);
  if (rel && (rel.startsWith('..') || path.isAbsolute(rel))) throw err(403, '路径越界');
  return target;
}
function baseOf(base) {
  const b = base && typeof base === 'object' ? base : {};
  return {
    updatedAt: b.baseUpdatedAt != null ? b.baseUpdatedAt : (b.updatedAt != null ? b.updatedAt : null),
    contentHash: b.baseContentHash != null ? b.baseContentHash : (b.contentHash != null ? b.contentHash : null),
  };
}
/* 更新/删除必须带 base（接口契约：幂等/并发写不静默覆盖）。
   requirement: 'updatedAt'（论文/布局/删除）| 'both'（笔记编辑必须同时带 updatedAt 与 contentHash）。 */
function assertBase(current, base, label, requirement) {
  const b = baseOf(base);
  if (!b.updatedAt) {
    throw err(400, label + '更新/删除缺少 baseUpdatedAt（或 updatedAt）', { code: 'missing_base_updated_at' });
  }
  if (requirement === 'both' && !b.contentHash) {
    throw err(400, label + '更新缺少 baseContentHash（或 contentHash）', { code: 'missing_base_content_hash' });
  }
  /* 两个客户端同时基于同一旧版本编辑：updatedAt 与 contentHash 都可能不匹配；
     按设计冲突示例优先报 content_hash_mismatch。 */
  if (b.contentHash && current.contentHash && current.contentHash !== b.contentHash) {
    throw err(409, 'conflict', {
      code: 'content_hash_mismatch',
      serverVersion: { updatedAt: current.updatedAt, contentHash: current.contentHash },
    });
  }
  if (current.updatedAt !== b.updatedAt) {
    throw err(409, 'conflict', {
      code: 'updated_at_mismatch',
      serverVersion: { updatedAt: current.updatedAt, contentHash: current.contentHash },
    });
  }
}

/* ================= 论文 ================= */
function normalizeTags(list) {
  const out = [];
  const seen = new Set();
  for (const x of (Array.isArray(list) ? list : [])) {
    const s = String(x == null ? '' : x).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}
function normalizePaper(p) {
  if (!p || typeof p !== 'object' || Array.isArray(p)) throw err(422, 'paper.json 结构不合法');
  if (p.schema !== 'paper/1') throw err(422, 'paper.schema 必须是 paper/1');
  if (typeof p.id !== 'string' || !/^p_[A-Za-z0-9-]+$/.test(p.id)) throw err(422, 'paper.id 缺失或非法');
  if (typeof p.title !== 'string' || !p.title.trim()) throw err(422, 'paper.title 缺失');
  if (p.authors != null && !Array.isArray(p.authors)) throw err(422, 'paper.authors 必须是数组');
  if (p.year != null && (typeof p.year !== 'number' || !Number.isFinite(p.year))) throw err(422, 'paper.year 非法');
  if (p.tags != null && !Array.isArray(p.tags)) throw err(422, 'paper.tags 必须是数组');
  if (p.url != null && p.url !== '' && !/^https?:\/\//i.test(String(p.url)))
    throw err(422, 'paper.url 只允许 http:// 或 https:// 链接');
  if (!PAPER_STATUS.has(p.status)) throw err(422, 'paper.status 非法');
  if (!PDF_STATUS.has(p.pdfStatus)) throw err(422, 'paper.pdfStatus 非法');
  if (p.source != null && !PAPER_SOURCES.has(p.source)) throw err(422, 'paper.source 非法');
  if (p.pdf != null) {
    if (!p.pdf || typeof p.pdf !== 'object' || Array.isArray(p.pdf)) throw err(422, 'paper.pdf 结构不合法');
    if (!SHA256_ID_RE.test(String(p.pdf.id))) throw err(422, 'paper.pdf.id 非法');
    if (typeof p.pdf.size !== 'number' || !Number.isFinite(p.pdf.size) || p.pdf.size < 0)
      throw err(422, 'paper.pdf.size 非法');
    if (p.pdf.pages != null && (!Number.isInteger(p.pdf.pages) || p.pdf.pages < 0))
      throw err(422, 'paper.pdf.pages 非法');
    if (typeof p.pdf.addedAt !== 'string' || !p.pdf.addedAt) throw err(422, 'paper.pdf.addedAt 缺失');
    if (p.pdfStatus !== 'ready') throw err(422, 'paper.pdfStatus 与 paper.pdf 不一致');
  } else if (p.pdfStatus === 'ready') {
    throw err(422, 'paper.pdfStatus=ready 但 paper.pdf 为空');
  }
  if (typeof p.createdAt !== 'string' || !p.createdAt) throw err(422, 'paper.createdAt 缺失');
  if (typeof p.updatedAt !== 'string' || !p.updatedAt) throw err(422, 'paper.updatedAt 缺失');
  if (p.deletedAt != null && typeof p.deletedAt !== 'string') throw err(422, 'paper.deletedAt 非法');
  return p;
}
function paperRecordHash(p) { return hashText(JSON.stringify(p)); }
function writePaper(p) {
  assertInside(paperDir(p.id));
  ensureDir(paperDir(p.id));
  atomicWrite(paperFile(p.id), JSON.stringify(p, null, 2) + '\n');
}
function loadPaper(id) {
  safeId(id);
  const dir = paperDir(id);
  assertInside(dir);
  const file = paperFile(id);
  if (!fs.existsSync(file)) throw err(404, 'paper not found: ' + id);
  assertInside(file);
  const p = normalizePaper(readJson(file));
  if (p.id !== id) throw err(422, 'paper.id 与文件夹不一致');
  return p;
}
function publicPaper(p) {
  const out = Object.assign({}, p);
  delete out.deletedAt;
  out.deleted = !!p.deletedAt;
  if (Array.isArray(out.tags)) out.tags = out.tags.slice();
  if (Array.isArray(out.authors)) out.authors = out.authors.slice();
  return out;
}

function paperText(p) {
  return [p.title, (p.authors || []).join(' '), p.year, p.venue, p.doi, p.url, p.abstract, (p.tags || []).join(' ')]
    .filter(function (x) { return x != null && x !== ''; }).join(' ').toLowerCase();
}
function cmpPaper(a, b) {
  const t = String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  if (t) return t;
  return String(a.id).localeCompare(String(b.id));
}
function listMatched(query) {
  const q = query || {};
  const dir = papersDir();
  if (!fs.existsSync(dir)) return [];
  const out = [];
  const rawTag = q.tag;
  const tagParts = Array.isArray(rawTag) ? rawTag : (rawTag == null ? [] : [rawTag]);
  const wantTags = tagParts.flatMap(function (x) { return String(x).split(','); })
    .map(function (s) { return s.trim(); }).filter(Boolean);
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { throw fsErr(e, '文献库读取'); }
  const nameSet = new Set(names);
  for (const name of names) {
    const file = path.join(dir, name, 'paper.json');
    let st;
    try { st = fs.statSync(file); } catch (_) { PAPER_META_CACHE.delete(name); continue; }
    if (!st.isFile()) { PAPER_META_CACHE.delete(name); continue; }
    let p;
    const hit = PAPER_META_CACHE.get(name);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      p = hit.paper;
    } else {
      try { p = normalizePaper(readJson(file)); }
      catch (e) { PAPER_META_CACHE.delete(name); continue; }
      PAPER_META_CACHE.set(name, { mtimeMs: st.mtimeMs, size: st.size, paper: p });
    }
    if (p.deletedAt) continue;
    if (q.q && !paperText(p).includes(String(q.q).trim().toLowerCase())) continue;
    if (q.status && p.status !== q.status) continue;
    if (q.pdfStatus && p.pdfStatus !== q.pdfStatus) continue;
    if (wantTags.length && !wantTags.every(function (t) { return (p.tags || []).includes(t); })) continue;
    out.push(publicPaper(p));
  }
  out.sort(cmpPaper);
  for (const key of [...PAPER_META_CACHE.keys()]) {
    if (!nameSet.has(key)) PAPER_META_CACHE.delete(key);
  }
  return out;
}

export function listPapers(query) {
  return listMatched(query);
}

function encodeCursor(item) {
  return Buffer.from(String(item.updatedAt) + '|' + String(item.id), 'utf8').toString('base64url');
}
function decodeCursor(cursor) {
  let raw;
  try { raw = Buffer.from(String(cursor), 'base64url').toString('utf8'); }
  catch (e) { throw err(400, 'cursor 非法'); }
  const i = raw.indexOf('|');
  if (i <= 0 || i === raw.length - 1) throw err(400, 'cursor 非法');
  return { updatedAt: raw.slice(0, i), id: raw.slice(i + 1) };
}
export function listPapersPage(query) {
  const q = Object.assign({}, query || {});
  let items = listMatched(q);
  const total = items.length;
  if (q.cursor) {
    const cur = decodeCursor(q.cursor);
    items = items.filter(function (p) { return cmpPaper(p, cur) > 0; });
  }
  let limit = 100;
  if (q.limit != null && q.limit !== '') {
    const n = Number(q.limit);
    if (!Number.isFinite(n) || n < 1) throw err(400, 'limit 非法');
    limit = Math.min(500, Math.floor(n));
  }
  let nextCursor = null;
  if (items.length > limit) {
    nextCursor = encodeCursor(items[limit - 1]);
    items = items.slice(0, limit);
  }
  return { papers: items, total, count: items.length, nextCursor };
}

export function createPaper(data) {
  return safeWrite('createPaper', function () {
    const d = data || {};
    const title = String(d.title == null ? '' : d.title).trim();
    if (!title) throw err(400, 'title 必填');
    const t = now();
    const p = {
      schema: 'paper/1',
      id: uuid('p'),
      title,
      authors: Array.isArray(d.authors) ? d.authors.map(String) : [],
      year: d.year != null && d.year !== '' ? Number(d.year) : null,
      venue: String(d.venue == null ? '' : d.venue),
      doi: String(d.doi == null ? '' : d.doi),
      url: String(d.url == null ? '' : d.url),
      abstract: String(d.abstract == null ? '' : d.abstract),
      tags: normalizeTags(d.tags),
      status: d.status || 'unread',
      pdfStatus: 'none',
      pdf: null,
      source: d.source || 'manual',
      sourceId: d.sourceId != null ? String(d.sourceId) : null,
      createdAt: t,
      updatedAt: t,
      deletedAt: null,
    };
    if (p.year != null && !Number.isFinite(p.year)) throw err(422, 'year 非法');
    normalizePaper(p);
    if (fs.existsSync(paperFile(p.id))) throw err(409, 'paper id 冲突');
    writePaper(p);
    audit('create', { paper: p.id, actor: d.actor || 'user', afterHash: paperRecordHash(p) });
    return publicPaper(p);
  });
}

export function getPaper(id) { return publicPaper(loadPaper(id)); }

export function updatePaper(id, patch, base, opts) {
  return safeWrite('updatePaper', function () {
    const p = loadPaper(id);
    const beforeHash = paperRecordHash(p);
    assertBase({ updatedAt: p.updatedAt, contentHash: beforeHash }, base, '论文', 'updatedAt');
    const q = patch || {};
    if (q.title != null) {
      const title = String(q.title).trim();
      if (!title) throw err(422, 'title 不能为空');
      p.title = title;
    }
    if (q.authors != null) p.authors = Array.isArray(q.authors) ? q.authors.map(String) : [];
    if (q.year !== undefined) {
      if (q.year === '' || q.year == null) p.year = null;
      else {
        const y = Number(q.year);
        if (!Number.isFinite(y)) throw err(422, 'year 非法');
        p.year = y;
      }
    }
    if (q.venue != null) p.venue = String(q.venue);
    if (q.doi != null) p.doi = String(q.doi);
    if (q.url != null) p.url = String(q.url);
    if (q.abstract != null) p.abstract = String(q.abstract);
    if (q.tags != null) p.tags = normalizeTags(q.tags);
    if (q.status != null) p.status = q.status;
    p.updatedAt = nextIso(p.updatedAt);
    normalizePaper(p);
    writePaper(p);
    audit('update', {
      paper: p.id,
      actor: (opts && opts.actor) || (patch && patch.actor) || 'user',
      beforeHash,
      afterHash: paperRecordHash(p),
    });
    return publicPaper(p);
  });
}

function uniqueConflictPath(dir, name) {
  let alt = path.join(dir, name + '.paper');
  let n = 1;
  while (fs.existsSync(alt)) alt = path.join(dir, name + '.paper.' + (++n));
  return alt;
}
function copyMergeInto(srcDir, dstDir, overwrite) {
  /* 把 srcDir 合并复制到 dstDir：同名目录递归合并。
     overwrite=false（删除合并）：同名文件加 .paper 后缀，不覆盖已有内容；
     overwrite=true（恢复较新副本）：同名文件/类型冲突直接以源覆盖。 */
  ensureDir(dstDir);
  const names = fs.readdirSync(srcDir);
  for (const name of names) {
    if (name.includes('.tmp-')) continue;
    const s = path.join(srcDir, name);
    let d = path.join(dstDir, name);
    if (fs.existsSync(d)) {
      let sDir = false, dDir = false;
      try { sDir = fs.statSync(s).isDirectory(); } catch (_) {}
      try { dDir = fs.statSync(d).isDirectory(); } catch (_) {}
      if (sDir && dDir) { copyMergeInto(s, d, overwrite); continue; }
      if (overwrite) { fs.rmSync(d, { recursive: true, force: true }); }
      else { d = uniqueConflictPath(dstDir, name); }
    }
    fs.cpSync(s, d, { recursive: true, errorOnExist: true });
  }
}
function movePaperToTrash(paperId, deleted) {
  const src = paperDir(paperId);
  const trashBase = path.join(root(), '_trash');
  ensureDir(trashBase);
  const dest = path.join(trashBase, paperId);
  assertInside(dest);
  const deletedText = JSON.stringify(deleted, null, 2) + '\n';
  if (!fs.existsSync(dest)) {
    /* 原位置整目录 rename 进 _trash；写 deleted paper.json 失败则 reverse rename 回滚。 */
    try {
      fs.renameSync(src, dest);
    } catch (e) {
      throw e && e.status ? e : fsErr(e, '论文移入 _trash');
    }
    try {
      atomicWrite(path.join(dest, 'paper.json'), deletedText);
    } catch (e) {
      try {
        if (fs.existsSync(dest) && !fs.existsSync(src)) fs.renameSync(dest, src);
      } catch (rollbackErr) {
        console.warn('[paper-library:delete-rollback]', rollbackErr.message);
      }
      throw e && e.status ? e : fsErr(e, '论文移入 _trash');
    }
    return { dest, dirMoved: true };
  }
  /* _trash/<paperId>/ 可能已有单条软删笔记（顶层 <noteId>.md）；先在临时目录完整合成
     「旧 trash + live + 新 deletedAt」，再交换目录；任一步失败回滚，live 与旧 trash 保持原样。 */
  const token = process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  const staging = path.join(root(), '.tmp-delete-' + paperId + '-' + token);
  const backup = path.join(root(), '.tmp-trash-' + paperId + '-' + token);
  const dead = path.join(root(), '.tmp-dead-' + paperId + '-' + token);
  assertInside(staging);
  assertInside(backup);
  assertInside(dead);
  try {
    ensureDir(staging);
    copyMergeInto(dest, staging);
    copyMergeInto(src, staging);
    atomicWrite(path.join(staging, 'paper.json'), deletedText);
    fs.renameSync(dest, backup);
    try {
      fs.renameSync(staging, dest);
    } catch (e) {
      try {
        if (!fs.existsSync(dest) && fs.existsSync(backup)) fs.renameSync(backup, dest);
      } catch (rollbackErr) {
        console.warn('[paper-library:delete-rollback]', rollbackErr.message);
      }
      throw e;
    }
    try {
      fs.renameSync(src, dead);
    } catch (e) {
      /* live 还没挪走：把刚发布的 trash 换回 staging，旧 trash 从 backup 放回，再清 staging */
      try {
        if (fs.existsSync(dest)) fs.renameSync(dest, staging);
        if (!fs.existsSync(dest) && fs.existsSync(backup)) fs.renameSync(backup, dest);
      } catch (rollbackErr) {
        console.warn('[paper-library:delete-rollback]', rollbackErr.message);
      }
      throw e;
    }
    try { fs.rmSync(dead, { recursive: true, force: true }); }
    catch (e) { console.warn('[paper-library:delete-cleanup]', e.message); }
    try { fs.rmSync(backup, { recursive: true, force: true }); }
    catch (e) { console.warn('[paper-library:delete-cleanup]', e.message); }
    return { dest, dirMoved: false };
  } catch (e) {
    try { if (fs.existsSync(staging)) fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
    throw e && e.status ? e : fsErr(e, '论文移入 _trash');
  }
}

export function deletePaper(id, base, opts) {
  return safeWrite('deletePaper', function () {
    const p = loadPaper(id);
    const beforeHash = paperRecordHash(p);
    assertBase({ updatedAt: p.updatedAt, contentHash: beforeHash }, base, '论文');
    const t = nextIso(p.updatedAt);
    /* 不先改 live paper.json：移动失败时论文仍在原处且 deletedAt 保持 null（X-11 不落半成品）。 */
    const deleted = Object.assign({}, p, { deletedAt: t, updatedAt: t });
    normalizePaper(deleted);
    try {
      movePaperToTrash(p.id, deleted);
    } catch (e) {
      throw e && e.status ? err(e.status, e.message) : fsErr(e, '论文移入 _trash');
    }
    audit('delete', {
      paper: p.id,
      actor: (opts && opts.actor) || (base && base.actor) || 'user',
      beforeHash,
      afterHash: paperRecordHash(deleted),
    });
    return publicPaper(deleted);
  });
}

function copyTrashEntry(src, dest, preferSource) {
  if (!fs.existsSync(dest)) {
    fs.cpSync(src, dest, { recursive: true, errorOnExist: true });
    return;
  }
  let sDir = false, dDir = false;
  try { sDir = fs.statSync(src).isDirectory(); } catch (_) {}
  try { dDir = fs.statSync(dest).isDirectory(); } catch (_) {}
  if (sDir && dDir) { copyMergeInto(src, dest, !!preferSource); return; }
  if (!preferSource) return;
  fs.rmSync(dest, { recursive: true, force: true });
  fs.cpSync(src, dest, { recursive: true, errorOnExist: true });
}
function trashEntryInfo(name) {
  /* 删除合并时的同名冲突以 .paper / .paper.N 后缀保存；编号越大越新，恢复时后写覆盖旧的。 */
  const m = /^(.*)\.paper(?:\.(\d+))?$/.exec(name);
  if (!m) return { target: name, rank: 0 };
  return { target: m[1], rank: m[2] ? Number(m[2]) : 1 };
}
function sortedTrashEntries(dir) {
  const names = fs.readdirSync(dir);
  return names
    .map(function (name) { return Object.assign({ name: name }, trashEntryInfo(name)); })
    .sort(function (a, b) {
      return (a.rank - b.rank) || a.name.localeCompare(b.name);
    });
}
function restoreDirInto(srcDir, dstDir) {
  /* 目录（如 notes/）在删除合并时同名文件会留下 .md.paper / .md.paper.N：
     恢复时不能整目录 cpSync，否则活目录拿到未覆盖的旧正文还残留 .paper 文件。
     按 rank 升序把同一层条目应用到 dstDir：rank 0 为基础，编号越大越新并覆盖前者；
     子目录递归同样处理，最终恢复出的目录里不保留 .paper 后缀。 */
  ensureDir(dstDir);
  for (const ent of sortedTrashEntries(srcDir)) {
    const name = ent.name;
    if (name.includes('.tmp-')) continue;
    const src = path.join(srcDir, name);
    const dest = path.join(dstDir, ent.target);
    let sDir = false;
    try { sDir = fs.statSync(src).isDirectory(); } catch (_) {}
    const dExists = fs.existsSync(dest);
    let dDir = false;
    if (dExists) {
      try { dDir = fs.statSync(dest).isDirectory(); } catch (_) {}
    }
    if (sDir && dDir) { restoreDirInto(src, dest); continue; }
    if (dExists) {
      if (ent.rank > 0) fs.rmSync(dest, { recursive: true, force: true });
      else continue;
    }
    if (sDir) restoreDirInto(src, dest);
    else fs.cpSync(src, dest, { recursive: true, errorOnExist: true });
  }
}
export function restorePaper(id, opts) {
  return safeWrite('restorePaper', function () {
    safeId(id);
    const liveDir = paperDir(id);
    assertInside(liveDir);
    if (fs.existsSync(liveDir))
      throw err(409, '论文未删除或已存在，不能恢复', { code: 'paper_exists' });
    const trashDir = path.join(root(), '_trash', id);
    assertInside(trashDir);
    const trashPaperFile = path.join(trashDir, 'paper.json');
    if (!fs.existsSync(trashPaperFile))
      throw err(404, 'paper not found: ' + id);
    const before = normalizePaper(readJson(trashPaperFile));
    if (before.id !== id) throw err(422, 'paper.id 与文件夹不一致');
    const beforeHash = paperRecordHash(before);
    const p = Object.assign({}, before);
    p.deletedAt = null;
    p.updatedAt = nextIso(p.updatedAt);
    normalizePaper(p);
    /* 先在临时目录完整复制，再一次性 rename 发布为 papers/<id>：
       搬运/写入中途失败时 liveDir 不会留下无 paper.json 的空壳，重试仍可恢复。 */
    const staging = path.join(root(), '.tmp-restore-' + id + '-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex'));
    assertInside(staging);
    const copied = [];
    let published = false;
    try {
      ensureDir(staging);
      /* 顶层平铺的 pn_*.md 是单条软删笔记；恢复论文时留在 _trash/<paperId>/ 里，不搬回论文目录。
         .paper / .paper.N 是删除合并时 live 侧较新的同名条目：按 rank 升序处理，后者覆盖前者；
         notes/ 等子目录也要递归按 rank 合并，不能整目录 cpSync。 */
      const entries = sortedTrashEntries(trashDir);
      for (const ent of entries) {
        const name = ent.name;
        if (/^pn_[A-Za-z0-9-]+\.md$/.test(name)) continue;
        if (name.includes('.tmp-')) continue;
        const src = path.join(trashDir, name);
        const dest = path.join(staging, ent.target);
        let srcIsDir = false;
        try { srcIsDir = fs.statSync(src).isDirectory(); } catch (_) {}
        if (srcIsDir) {
          restoreDirInto(src, dest);
        } else if (fs.existsSync(dest)) {
          copyTrashEntry(src, dest, ent.rank > 0);
        } else {
          fs.cpSync(src, dest, { recursive: true, errorOnExist: true });
        }
        copied.push(src);
      }
      atomicWrite(path.join(staging, 'paper.json'), JSON.stringify(p, null, 2) + '\n');
      fs.renameSync(staging, liveDir);
      published = true;
      /* 发布成功后再清理 _trash 原条目；遗留的平铺 pn_*.md 保留给 restoreNote */
      for (const src of copied) {
        try { fs.rmSync(src, { recursive: true, force: true }); } catch (_) {}
      }
      try { fs.rmdirSync(trashDir); } catch (_) {}
    } catch (e) {
      if (!published) {
        try { fs.rmSync(staging, { recursive: true, force: true }); } catch (_) {}
      }
      throw e && e.status ? err(e.status, e.message) : fsErr(e, '论文恢复');
    }
    audit('restore', {
      paper: p.id,
      actor: (opts && opts.actor) || 'user',
      beforeHash,
      afterHash: paperRecordHash(p),
    });
    return publicPaper(p);
  });
}

/* ================= PDF ================= */
function dictDirectLength(dictBody) {
  if (!dictBody) return null;
  const clean = cleanDictBody(dictBody);
  const m = /(?:^|\s)\/Length\s+(\d+)(?![A-Za-z0-9])/.exec(clean);
  if (!m) return null;
  /* /Length 5 0 R 是间接引用，不能当直接长度用 */
  if (/^\s+\d+\s+R\b/.test(clean.slice(m.index + m[0].length))) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n >= 0 ? n : null;
}
function isPdfWordCode(code) {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
}
function isPdfDelimiterOrSpace(code) {
  return isPdfSpace(code) || code === 40 || code === 41 || code === 60 || code === 62 ||
    code === 91 || code === 93 || code === 123 || code === 125 || code === 47 || code === 37;
}
function isValidEndstreamAt(text, idx) {
  /* 内层流数据里的字面 endstream 后面通常跟着普通数据（例如 '<< /Type /Page'），
     不是真正的流结束：要求后面是 endobj / 下一个 obj / xref 等结构。
     不检查前一个字节：真实 PDF 的二进制流数据末字节可能紧贴 endstream（如 XRef 流以字母结尾）。 */
  if (!text.startsWith('endstream', idx)) return false;
  const after = idx + 9;
  if (after < text.length && !isPdfDelimiterOrSpace(text.charCodeAt(after))) return false;
  let p = after;
  while (p < text.length && isPdfSpace(text.charCodeAt(p))) p++;
  if (p >= text.length) return true;
  const rest = text.slice(p, Math.min(text.length, p + 48));
  return /^(?:endobj\b|\d+\s+\d+\s+obj\b|xref\b|trailer\b|startxref\b|%%EOF\b)/.test(rest);
}
function findEndstreamFrom(text, from) {
  let pos = from;
  for (;;) {
    const idx = text.indexOf('endstream', pos);
    if (idx < 0) return -1;
    if (isValidEndstreamAt(text, idx)) return idx;
    pos = idx + 9;
  }
}
function findStreamEnd(text, dataStart, dictBody) {
  const len = dictDirectLength(dictBody);
  if (len != null) {
    let p = dataStart + len;
    if (p <= text.length) {
      while (p < text.length && isPdfSpace(text.charCodeAt(p))) p++;
      if (isValidEndstreamAt(text, p)) return p;
    }
  }
  return findEndstreamFrom(text, dataStart);
}
function isPdfHorizontalSpace(code) {
  return code === 32 || code === 9 || code === 12 || code === 11 || code === 0;
}
function scanPdfStreams(text) {
  /* 单次线性扫描：跳过注释/字面字符串/十六进制串与已识别流的数据段（不去扫描二进制流内容），
     记录每个流前紧邻的顶层字典，并在 EOL 前允许 PDF 水平空白（含 NUL）。
     结束位置优先按直接 /Length 跳过流内容（不再被内容里的字面 endstream 截断）。 */
  const out = [];
  const n = text.length;
  let i = 0;
  let candidate = null;
  let candidateOk = false;
  let currentObjId = null;
  let currentObjOffset = -1;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (isPdfSpace(c)) { i++; continue; }
    if (c === 37) {                                   /* % 注释 */
      i = skipPdfCommentAt(text, i, n);
      continue;
    }
    if (c === 40) {                                   /* ( 字面字符串 ) */
      i = skipPdfLiteralAt(text, i, n);
      candidateOk = false;
      continue;
    }
    if (c === 60) {
      if (i + 1 < n && text.charCodeAt(i + 1) === 60) {
        const dictStart = i;
        const dictEnd = skipPdfDictAt(text, i, n);
        if (dictEnd <= dictStart + 4 || text.charCodeAt(dictEnd - 1) !== 62 ||
            text.charCodeAt(dictEnd - 2) !== 62) {
          candidate = null;
          candidateOk = false;
          i = dictEnd > i ? dictEnd : i + 1;
          continue;
        }
        candidate = {
          body: text.slice(dictStart + 2, dictEnd - 2),
          start: dictStart,
          end: dictEnd,
        };
        candidateOk = true;
        i = dictEnd;
        continue;
      }
      i = skipPdfHexAt(text, i, n);
      candidateOk = false;
      continue;
    }
    if (c === 115 && text.startsWith('stream', i)) {
      if (i > 0 && isPdfWordCode(text.charCodeAt(i - 1))) { candidateOk = false; i++; continue; }
      let j = i + 6;
      while (j < n && isPdfHorizontalSpace(text.charCodeAt(j))) j++;
      let dataStart = -1;
      const eol = text.charCodeAt(j);
      if (eol === 13) {
        dataStart = j + 1;
        if (text.charCodeAt(j + 1) === 10) dataStart++;
      } else if (eol === 10) {
        dataStart = j + 1;
      }
      if (dataStart < 0) { candidateOk = false; i++; continue; }
      const dictInfo = candidateOk ? candidate : null;
      const dictBody = dictInfo ? dictInfo.body : '';
      const end = findStreamEnd(text, dataStart, dictBody);
      if (end < 0) {
        out.push({
          keywordStart: i, start: dataStart, end: -1, dictInfo: dictInfo,
          ownerId: currentObjId, ownerOffset: currentObjOffset,
        });
        break;
      }
      out.push({
        keywordStart: i, start: dataStart, end: end, dictInfo: dictInfo,
        ownerId: currentObjId, ownerOffset: currentObjOffset,
      });
      candidate = null;
      candidateOk = false;
      /* 跳过整个流数据段（可能任意二进制），不再让后续字典/内容参与扫描。 */
      i = end + 9;
      continue;
    }
    if (c >= 48 && c <= 57 && !(i > 0 && isPdfWordCode(text.charCodeAt(i - 1)))) {
      const objStart = i;
      let j = i;
      while (j < n && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) j++;
      let k = skipPdfWsAndComments(text, j, n);
      const genStart = k;
      while (k < n && text.charCodeAt(k) >= 48 && text.charCodeAt(k) <= 57) k++;
      if (k > genStart) {
        const after = skipPdfWsAndComments(text, k, n);
        if (text.startsWith('obj', after) &&
            (after + 3 >= n || isPdfDelimiterOrSpace(text.charCodeAt(after + 3)))) {
          currentObjId = text.slice(i, j);
          currentObjOffset = objStart;
          candidateOk = false;
          i = after + 3;
          continue;
        }
      }
    }
    candidateOk = false;
    i++;
  }
  return out;
}
function stripStreamData(text, streams) {
  /* 字典扫描只看流外文本：流内容、流对象自身的字典都不能计入页面对象（/Type /Page）。
     未闭合的 stream 直接丢弃到文末，避免内容被当字典。
     同时记录 stripped 位置 -> 原文字节的映射，xref 偏移校验要用原文偏移。 */
  const list = streams || scanPdfStreams(text);
  let out = '';
  let pos = 0;
  const segments = [];
  function addSlice(from, to) {
    if (to <= from) return;
    segments.push({ outStart: out.length, origStart: from, len: to - from });
    out += text.slice(from, to);
  }
  for (const s of list) {
    const dictInfo = s.dictInfo;
    const cut = dictInfo && dictInfo.start >= pos && dictInfo.start <= s.keywordStart ? dictInfo.start : s.keywordStart;
    if (s.end < 0) {
      addSlice(pos, cut);
      out += '\n';
      pos = text.length;
      break;
    }
    addSlice(pos, cut);
    out += '\n';
    pos = s.end + 9;
  }
  addSlice(pos, text.length);
  return { text: out, segments: segments };
}
function originalOffsetAt(segments, strippedPos) {
  let lo = 0, hi = segments.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const seg = segments[mid];
    if (strippedPos < seg.outStart) hi = mid - 1;
    else if (strippedPos >= seg.outStart + seg.len) lo = mid + 1;
    else return seg.origStart + (strippedPos - seg.outStart);
  }
  return -1;
}
function isPdfSpace(code) {
  /* PDF 空白字符：NUL、TAB、LF、FF、CR、SP（含纵向/水平空白） */
  return code === 0 || code === 32 || code === 9 || code === 10 || code === 13 || code === 12 || code === 11;
}
function cleanDictBody(raw) {
  /* 去掉字典里的字符串、注释、十六进制串和嵌套字典：只看顶层字段，防止伪 /Type /Page 混入。 */
  let out = '';
  let i = 0;
  const n = raw.length;
  while (i < n) {
    const ch = raw.charCodeAt(i);
    if (ch === 37) {
      while (i < n && raw.charCodeAt(i) !== 10 && raw.charCodeAt(i) !== 13) i++;
      out += ' ';
      continue;
    }
    if (ch === 40) {
      let lvl = 1;
      i++;
      while (i < n && lvl > 0) {
        const c = raw.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        if (c === 40) lvl++;
        else if (c === 41) lvl--;
        i++;
      }
      out += ' ';
      continue;
    }
    if (ch === 60) {
      if (i + 1 < n && raw.charCodeAt(i + 1) === 60) {
        let lvl = 1;
        i += 2;
        while (i < n && lvl > 0) {
          const c = raw.charCodeAt(i);
          if (c === 37) {
            while (i < n && raw.charCodeAt(i) !== 10 && raw.charCodeAt(i) !== 13) i++;
            continue;
          }
          if (c === 40) {
            let sl = 1;
            i++;
            while (i < n && sl > 0) {
              const c2 = raw.charCodeAt(i);
              if (c2 === 92) { i += 2; continue; }
              if (c2 === 40) sl++;
              else if (c2 === 41) sl--;
              i++;
            }
            continue;
          }
          if (c === 60 && i + 1 < n && raw.charCodeAt(i + 1) === 60) { lvl++; i += 2; continue; }
          if (c === 62 && i + 1 < n && raw.charCodeAt(i + 1) === 62) { lvl--; i += 2; continue; }
          i++;
        }
        out += ' ';
        continue;
      }
      i++;
      while (i < n && raw.charCodeAt(i) !== 62) i++;
      if (i < n) i++;
      out += ' ';
      continue;
    }
    out += raw[i];
    i++;
  }
  return out;
}
function pdfDictBodies(text) {
  /* 只收集顶层 << ... >> 字典（忽略字符串/注释/十六进制串），避免嵌套字典或流内容干扰。 */
  const out = [];
  const n = text.length;
  let depth = 0;
  let start = -1;
  let i = 0;
  while (i < n) {
    const ch = text.charCodeAt(i);
    if (ch === 37) {                                   /* % 注释 */
      while (i < n && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i++;
      continue;
    }
    if (ch === 40) {                                   /* ( 字面字符串 ) */
      let lvl = 1;
      i++;
      while (i < n && lvl > 0) {
        const c = text.charCodeAt(i);
        if (c === 92) { i += 2; continue; }
        if (c === 40) lvl++;
        else if (c === 41) lvl--;
        i++;
      }
      continue;
    }
    if (ch === 60) {
      if (i + 1 < n && text.charCodeAt(i + 1) === 60) {
        if (depth === 0) start = i;
        depth++;
        i += 2;
        continue;
      }
      i++;                                             /* <hex> 字符串 */
      while (i < n && text.charCodeAt(i) !== 62) i++;
      if (i < n) i++;
      continue;
    }
    if (ch === 62 && i + 1 < n && text.charCodeAt(i + 1) === 62) {
      if (depth > 0) {
        depth--;
        if (depth === 0 && start >= 0) out.push(cleanDictBody(text.slice(start + 2, i)));
      }
      i += 2;
      continue;
    }
    i++;
  }
  return out;
}
function invalidPdf(message) {
  return err(422, 'PDF 损坏：' + message, { code: 'invalid_pdf' });
}
function parsePdfUnsignedIntegerTokenAt(text, pos, limit) {
  if (pos >= limit) return null;
  const c = text.charCodeAt(pos);
  if (c < 48 || c > 57) return null;
  let j = pos + 1;
  while (j < limit) {
    const d = text.charCodeAt(j);
    if (d < 48 || d > 57) break;
    j++;
  }
  if (j < limit && !isPdfDelimiterOrSpace(text.charCodeAt(j))) return null;
  const value = Number(text.slice(pos, j));
  if (!Number.isSafeInteger(value)) return null;
  return { value: value, end: j };
}
function parsePdfIndirectRefAt(text, pos, limit) {
  /* 解析 N G R（调用方已跳过前置空白/注释）；R 后必须是分隔符、空白或 EOF。 */
  const n = parsePdfUnsignedIntegerTokenAt(text, pos, limit);
  if (!n) return null;
  const p1 = skipPdfWsAndComments(text, n.end, limit);
  if (p1 <= n.end) return null;
  const g = parsePdfUnsignedIntegerTokenAt(text, p1, limit);
  if (!g) return null;
  const p2 = skipPdfWsAndComments(text, g.end, limit);
  if (p2 <= g.end) return null;
  if (p2 >= limit || text.charCodeAt(p2) !== 82) return null;     /* 'R' */
  const end = p2 + 1;
  if (end < limit && !isPdfDelimiterOrSpace(text.charCodeAt(end))) return null;
  return { id: n.value, gen: g.value, end: end };
}
function parsePdfNumberAt(text, pos, limit) {
  /* PDF 数字 token：可选正负号、整数/小数（支持 -.5 / 12.），不支持指数。 */
  let i = pos;
  if (i < limit) {
    const sign = text.charCodeAt(i);
    if (sign === 43 || sign === 45) i++;
  }
  const intStart = i;
  while (i < limit && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
  const intDigits = i - intStart;
  let fracDigits = 0;
  if (i < limit && text.charCodeAt(i) === 46) {
    i++;
    const fracStart = i;
    while (i < limit && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
    fracDigits = i - fracStart;
  }
  if (intDigits === 0 && fracDigits === 0) return null;
  if (i < limit && !isPdfDelimiterOrSpace(text.charCodeAt(i))) return null;
  const value = Number(text.slice(pos, i));
  if (!Number.isFinite(value)) return null;
  return { value: value, end: i };
}
function parsePdfIntegerAt(text, pos, limit) {
  const num = parsePdfNumberAt(text, pos, limit);
  if (!num) return null;
  if (!/^[+-]?\d+$/.test(text.slice(pos, num.end))) return null;
  if (!Number.isSafeInteger(num.value)) return null;
  return num;
}
function findPdfDictKeyValueStart(body, key) {
  /* 在顶层字典体里查找 key 的值起点；忽略注释/字符串/十六进制串/嵌套字典以及数组内部的名字。 */
  const n = body ? body.length : 0;
  let i = 0;
  let arrayDepth = 0;
  while (i < n) {
    const c = body.charCodeAt(i);
    if (isPdfSpace(c)) { i++; continue; }
    if (c === 37) { i = skipPdfCommentAt(body, i, n); continue; }
    if (c === 40) { i = skipPdfLiteralAt(body, i, n); continue; }
    if (c === 60) {
      if (i + 1 < n && body.charCodeAt(i + 1) === 60) { i = skipPdfDictAt(body, i, n); continue; }
      i = skipPdfHexAt(body, i, n);
      continue;
    }
    if (c === 91) { arrayDepth++; i++; continue; }
    if (c === 93) { if (arrayDepth > 0) arrayDepth--; i++; continue; }
    if (c === 47 && arrayDepth === 0) {
      const start = i + 1;
      let j = start;
      while (j < n && !isPdfDelimiterOrSpace(body.charCodeAt(j))) j++;
      if (body.slice(start, j) === key) return { found: true, valueStart: j };
      i = j;
      continue;
    }
    i++;
  }
  return { found: false };
}
function assertPdfDictEntryEnd(body, pos, label) {
  /* 值之后必须是字典结束或下一个键（'/'）；多出来的 token 视为语法错误。 */
  if (pos >= body.length) return;
  if (body.charCodeAt(pos) !== 47) throw invalidPdf(label + ' 后存在多余 token');
}
function pdfRefObjectKey(ref) {
  if (!ref || !Number.isSafeInteger(ref.id) || ref.id <= 0) return null;
  return String(ref.id);
}
function derefPdfTargetBody(objects, ref, visited, depth, label) {
  /* 间接对象只从 inspectPdf 已按 xref 校验构建的 objects 表里取；不扫描全文。 */
  const key = pdfRefObjectKey(ref);
  if (!key) throw invalidPdf(label + ' 间接引用对象号非法');
  if (depth > PDF_INDIRECT_MAX_DEPTH)
    throw invalidPdf(label + ' 间接引用链深度超过上限');
  if (visited.has(key))
    throw invalidPdf(label + ' 间接引用链存在环');
  if (!objects.has(key))
    throw invalidPdf(label + ' 引用了不存在的对象');
  visited.add(key);
  return objects.get(key);
}
function resolveMediaBoxTarget(objects, ref, visited, depth, label) {
  const raw = derefPdfTargetBody(objects, ref, visited, depth, label);
  const n = raw.length;
  const pos = skipPdfWsAndComments(raw, 0, n);
  if (pos >= n) throw invalidPdf(label + ' 目标对象为空');
  const nextRef = parsePdfIndirectRefAt(raw, pos, n);
  if (nextRef) {
    const after = skipPdfWsAndComments(raw, nextRef.end, n);
    if (after < n) throw invalidPdf(label + ' 目标引用后存在多余内容');
    return resolveMediaBoxTarget(objects, nextRef, visited, depth + 1, label);
  }
  if (raw.charCodeAt(pos) !== 91) throw invalidPdf(label + ' 目标值不是数组');
  const parsed = parsePdfMediaBoxArray(raw, pos, n, objects, label);
  const after = skipPdfWsAndComments(raw, parsed.end, n);
  if (after < n) throw invalidPdf(label + ' 目标数组后存在多余内容');
  return parsed.box;
}
function resolvePdfNumberTarget(objects, ref, visited, depth, label) {
  const raw = derefPdfTargetBody(objects, ref, visited, depth, label);
  const n = raw.length;
  const pos = skipPdfWsAndComments(raw, 0, n);
  if (pos >= n) throw invalidPdf(label + ' 目标对象为空');
  const nextRef = parsePdfIndirectRefAt(raw, pos, n);
  if (nextRef) {
    const after = skipPdfWsAndComments(raw, nextRef.end, n);
    if (after < n) throw invalidPdf(label + ' 目标引用后存在多余内容');
    return resolvePdfNumberTarget(objects, nextRef, visited, depth + 1, label);
  }
  const c = raw.charCodeAt(pos);
  if (c === 40 || c === 60 || c === 91 || c === 47)
    throw invalidPdf(label + ' 目标值不是合法数字');
  const num = parsePdfNumberAt(raw, pos, n);
  if (!num) throw invalidPdf(label + ' 目标值不是合法数字');
  const after = skipPdfWsAndComments(raw, num.end, n);
  if (after < n) throw invalidPdf(label + ' 目标数字后存在多余内容');
  return num.value;
}
function resolvePdfIntegerTarget(objects, ref, visited, depth, label) {
  const raw = derefPdfTargetBody(objects, ref, visited, depth, label);
  const n = raw.length;
  const pos = skipPdfWsAndComments(raw, 0, n);
  if (pos >= n) throw invalidPdf(label + ' 目标对象为空');
  const nextRef = parsePdfIndirectRefAt(raw, pos, n);
  if (nextRef) {
    const after = skipPdfWsAndComments(raw, nextRef.end, n);
    if (after < n) throw invalidPdf(label + ' 目标引用后存在多余内容');
    return resolvePdfIntegerTarget(objects, nextRef, visited, depth + 1, label);
  }
  const num = parsePdfIntegerAt(raw, pos, n);
  if (!num) throw invalidPdf(label + ' 目标值不是合法整数');
  const after = skipPdfWsAndComments(raw, num.end, n);
  if (after < n) throw invalidPdf(label + ' 目标整数后存在多余内容');
  return num.value;
}
function parsePdfMediaBoxArray(text, pos, limit, objects, label) {
  /* pos 指向 '['；四个元素可为数字或 N G R 指向数字（PDF 32000-1 §7.3.10）。 */
  let i = pos + 1;
  const box = [];
  for (;;) {
    i = skipPdfWsAndComments(text, i, limit);
    if (i >= limit) throw invalidPdf(label + ' 数组未闭合');
    const c = text.charCodeAt(i);
    if (c === 93) { i++; break; }                             /* ']' */
    if (box.length >= 4) throw invalidPdf(label + ' 元素数量必须为 4');
    if (c === 91 || c === 60 || c === 40 || c === 47)
      throw invalidPdf(label + ' 元素类型非法');
    const ref = parsePdfIndirectRefAt(text, i, limit);
    let value;
    if (ref) {
      i = ref.end;
      /* 每个元素的引用链独立查环，避免两个元素引用同一数字对象被误判为环。 */
      value = resolvePdfNumberTarget(objects, ref, new Set(), 1, label + ' 元素');
    } else {
      const num = parsePdfNumberAt(text, i, limit);
      if (!num) throw invalidPdf(label + ' 元素不是合法数字');
      value = num.value;
      i = num.end;
    }
    box.push(value);
  }
  if (box.length !== 4) throw invalidPdf(label + ' 元素数量必须为 4');
  if (!box.every(Number.isFinite)) throw invalidPdf('页面尺寸非法');
  return { box: box, end: i };
}
function pageMediaBox(body, objects) {
  if (!body) return null;
  const found = findPdfDictKeyValueStart(body, 'MediaBox');
  if (!found.found) return null;
  const n = body.length;
  const pos = skipPdfWsAndComments(body, found.valueStart, n);
  if (pos >= n) throw invalidPdf('页面 MediaBox 缺少值');
  if (body.charCodeAt(pos) === 91) {
    const parsed = parsePdfMediaBoxArray(body, pos, n, objects, '页面 MediaBox');
    const after = skipPdfWsAndComments(body, parsed.end, n);
    assertPdfDictEntryEnd(body, after, '页面 MediaBox');
    return parsed.box;
  }
  const ref = parsePdfIndirectRefAt(body, pos, n);
  if (ref) {
    const after = skipPdfWsAndComments(body, ref.end, n);
    assertPdfDictEntryEnd(body, after, '页面 MediaBox');
    return resolveMediaBoxTarget(objects, ref, new Set(), 1, '页面 MediaBox');
  }
  throw invalidPdf('页面 MediaBox 非法');
}
function skipPdfCommentAt(text, i, limit) {
  while (i < limit && text.charCodeAt(i) !== 10 && text.charCodeAt(i) !== 13) i++;
  return i;
}
function skipPdfLiteralAt(text, i, limit) {
  let lvl = 1;
  i++;
  while (i < limit && lvl > 0) {
    const c = text.charCodeAt(i);
    if (c === 92) { i += 2; continue; }
    if (c === 40) lvl++;
    else if (c === 41) lvl--;
    i++;
  }
  return i;
}
function skipPdfHexAt(text, i, limit) {
  i++;
  while (i < limit && text.charCodeAt(i) !== 62) i++;
  return i < limit ? i + 1 : limit;
}
function skipPdfDictAt(text, i, limit) {
  /* i 指向外层 <<，返回匹配的 >> 之后的位置；跳过字符串/注释/十六进制串。 */
  let depth = 1;
  i += 2;
  while (i < limit && depth > 0) {
    const c = text.charCodeAt(i);
    if (c === 37) { i = skipPdfCommentAt(text, i, limit); continue; }
    if (c === 40) { i = skipPdfLiteralAt(text, i, limit); continue; }
    if (c === 60) {
      if (i + 1 < limit && text.charCodeAt(i + 1) === 60) { depth++; i += 2; continue; }
      i = skipPdfHexAt(text, i, limit);
      continue;
    }
    if (c === 62 && i + 1 < limit && text.charCodeAt(i + 1) === 62) {
      depth--;
      i += 2;
      continue;
    }
    i++;
  }
  return i;
}
function skipPdfWsAndComments(text, i, limit) {
  for (;;) {
    if (i < limit && isPdfSpace(text.charCodeAt(i))) { i++; continue; }
    if (i < limit && text.charCodeAt(i) === 37) { i = skipPdfCommentAt(text, i, limit); continue; }
    return i;
  }
}
function readTopLevelDictSlice(raw) {
  /* 对象 body 必须（忽略空白/注释后）恰好是一个顶层字典；夹带多个字典或额外内容的不算对象。 */
  const n = raw.length;
  let i = skipPdfWsAndComments(raw, 0, n);
  if (i + 1 >= n || raw.charCodeAt(i) !== 60 || raw.charCodeAt(i + 1) !== 60) return null;
  const start = i;
  const end = skipPdfDictAt(raw, i, n);
  if (end > n || end <= start + 4) return null;
  /* skipPdfDictAt 在未闭合时返回 limit，检查末尾确实是 >> */
  if (raw.charCodeAt(end - 1) !== 62 || raw.charCodeAt(end - 2) !== 62) return null;
  i = skipPdfWsAndComments(raw, end, n);
  if (i < n) return null;
  return raw.slice(start + 2, end - 2);
}
function readTopLevelDictBody(raw) {
  const slice = readTopLevelDictSlice(raw);
  return slice == null ? null : cleanDictBody(slice);
}
function readTopLevelDictRawBody(raw) {
  /* 未清洗的顶层字典内文：页面属性（/MediaBox、/Rotate）必须看到字符串/十六进制串/嵌套字典原始 token，
     不能先被 cleanDictBody 替换成空格而把畸形值误当合法。 */
  return readTopLevelDictSlice(raw);
}
function parseTrailerRefs(dictBody) {
  /* trailer / XRef 流字典里的链指针：
     /Root 对象引用；/Prev 上一节字节偏移；
     /XRefStm 按 PDF 32000-1 是字节偏移整数，同时兼容历史遗留的非规范对象引用写法 N G R。 */
  const tb = cleanDictBody(dictBody);
  const out = { root: null, prev: null, xrefStm: null };
  const rm = /\/Root\s+([1-9]\d*)\s+\d+\s+R\b/.exec(tb);
  if (rm) out.root = rm[1];
  const pm = /\/Prev\s+(\d+)(?![A-Za-z0-9])/.exec(tb);
  if (pm) out.prev = Number(pm[1]);
  const xmRef = /\/XRefStm\s+([1-9]\d*)\s+\d+\s+R\b/.exec(tb);
  if (xmRef) out.xrefStm = { id: xmRef[1] };
  else {
    const xmOff = /\/XRefStm\s+(\d+)(?![A-Za-z0-9])/.exec(tb);
    if (xmOff) out.xrefStm = { offset: Number(xmOff[1]) };
  }
  return out;
}
function parseClassicXrefAt(text, offset) {
  /* 从指定原始字节偏移解析经典 xref 表（仅解析该节本身，不全局扫描）；不是 xref 返回 null。 */
  let pos = skipPdfWsAndComments(text, offset, text.length);
  if (!text.startsWith('xref', pos)) return null;
  const after = pos + 4;
  if (after < text.length && isPdfWordCode(text.charCodeAt(after))) return null;
  pos = after;
  const section = {
    kind: 'classic',
    entries: new Map(),
    root: null,
    prev: null,
    xrefStm: null,
  };
  for (;;) {
    pos = skipPdfWsAndComments(text, pos, text.length);
    if (pos >= text.length) break;
    if (text.startsWith('trailer', pos) &&
        (pos + 7 >= text.length || isPdfDelimiterOrSpace(text.charCodeAt(pos + 7)))) {
      const p = skipPdfWsAndComments(text, pos + 7, text.length);
      if (p + 1 < text.length && text.charCodeAt(p) === 60 && text.charCodeAt(p + 1) === 60) {
        const end = skipPdfDictAt(text, p, text.length);
        if (end > p + 4 && text.charCodeAt(end - 1) === 62 && text.charCodeAt(end - 2) === 62) {
          const fields = parseTrailerRefs(text.slice(p + 2, end - 2));
          section.root = fields.root;
          section.prev = fields.prev;
          section.xrefStm = fields.xrefStm;
        }
      }
      break;
    }
    const rest = text.slice(pos, pos + 64);
    const sub = /^(\d+)[ \t]+(\d+)[ \t]*(?:\r\n|\r|\n)/.exec(rest);
    if (!sub) break;
    const start = Number(sub[1]);
    const count = Number(sub[2]);
    if (!Number.isSafeInteger(start) || start < 0 || !Number.isSafeInteger(count) ||
        count < 0 || count > 100000) break;
    pos += sub[0].length;
    let parsed = 0;
    for (let k = 0; k < count; k++) {
      const em = /^[ \t]*(\d{1,10})[ \t]+(\d{1,5})[ \t]+([nf])(?:[ \t]*(?:\r\n|\r|\n|$))/.exec(
        text.slice(pos, pos + 80));
      if (!em) break;
      const id = String(start + k);
      if (em[3] === 'n') section.entries.set(id, { type: 1, offset: Number(em[1]), gen: Number(em[2]) });
      else section.entries.set(id, { type: 0 });        /* free 条目必须保留，防止被当未登记对象放行 */
      pos += em[0].length;
      parsed++;
    }
    if (parsed !== count) break;
  }
  return section;
}
function streamRawBuffer(text, s, dictRaw) {
  const len = dictDirectLength(dictRaw);
  if (len != null && s.start + len <= text.length) {
    const sliced = text.slice(s.start, s.start + len);
    return Buffer.from(sliced, 'latin1');
  }
  return Buffer.from(text.slice(s.start, s.end).replace(/\r?\n$/, ''), 'latin1');
}
const PDF_FILTER_ALIASES = new Map([
  ['FlateDecode', 'FlateDecode'], ['Fl', 'FlateDecode'],
  ['ASCIIHexDecode', 'ASCIIHexDecode'], ['AHx', 'ASCIIHexDecode'],
  ['ASCII85Decode', 'ASCII85Decode'], ['A85', 'ASCII85Decode'],
  ['RunLengthDecode', 'RunLengthDecode'], ['RL', 'RunLengthDecode'],
]);
function parsePdfStreamFilters(dictRaw) {
  const dict = cleanDictBody(dictRaw || '');
  const list = [];
  const arr = /\/Filter\s*\[([^\]]*)\]/.exec(dict);
  if (arr) {
    const re = /\/([A-Za-z0-9]+)/g;
    let m;
    while ((m = re.exec(arr[1]))) list.push(m[1]);
  } else {
    const one = /\/Filter\s*\/([A-Za-z0-9]+)/.exec(dict);
    if (one) list.push(one[1]);
  }
  return list.map(function (name) { return PDF_FILTER_ALIASES.get(name) || name; });
}
function decodePdfAsciiHex(buf, maxOutput) {
  const out = [];
  let hi = -1;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i];
    if (b === 62) break;                              /* '>' EOD */
    if (isPdfSpace(b)) continue;
    let v;
    if (b >= 48 && b <= 57) v = b - 48;
    else if (b >= 65 && b <= 70) v = b - 55;
    else if (b >= 97 && b <= 102) v = b - 87;
    else return null;
    if (hi < 0) hi = v;
    else {
      out.push((hi << 4) | v);
      hi = -1;
      if (out.length > maxOutput) return null;
    }
  }
  if (hi >= 0) {
    out.push(hi << 4);
    if (out.length > maxOutput) return null;
  }
  return Buffer.from(out);
}
function decodePdfAscii85(buf, maxOutput) {
  const out = [];
  let tuple = [];
  let i = 0;
  while (i < buf.length) {
    const b = buf[i++];
    if (isPdfSpace(b)) continue;
    if (b === 126) {                                  /* '~>' EOD */
      if (i < buf.length && buf[i] === 62) break;
      return null;
    }
    if (b === 122) {                                  /* 'z' = four zero bytes */
      if (tuple.length) return null;
      out.push(0, 0, 0, 0);
      if (out.length > maxOutput) return null;
      continue;
    }
    if (b < 33 || b > 117) return null;
    tuple.push(b - 33);
    if (tuple.length === 5) {
      let v = 0;
      for (const t of tuple) v = v * 85 + t;
      out.push(Math.floor(v / 16777216) & 255, Math.floor(v / 65536) & 255,
        Math.floor(v / 256) & 255, v & 255);
      tuple = [];
      if (out.length > maxOutput) return null;
    }
  }
  if (tuple.length) {
    if (tuple.length === 1) return null;
    const n = tuple.length;
    while (tuple.length < 5) tuple.push(84);
    let v = 0;
    for (const t of tuple) v = v * 85 + t;
    out.push(Math.floor(v / 16777216) & 255, Math.floor(v / 65536) & 255,
      Math.floor(v / 256) & 255, v & 255);
    out.length -= 5 - n;
    if (out.length > maxOutput) return null;
  }
  return Buffer.from(out);
}
function decodePdfRunLength(buf, maxOutput) {
  const out = [];
  let i = 0;
  while (i < buf.length) {
    const len = buf[i++];
    if (len === 128) break;
    if (len <= 127) {
      const n = len + 1;
      if (i + n > buf.length || out.length + n > maxOutput) return null;
      for (let k = 0; k < n; k++) out.push(buf[i++]);
    } else {
      const n = 257 - len;
      if (i >= buf.length || out.length + n > maxOutput) return null;
      const b = buf[i++];
      for (let k = 0; k < n; k++) out.push(b);
    }
  }
  return Buffer.from(out);
}
function decodePdfStreamBuffer(streamBuf, dictRaw, maxOutput) {
  /* 按 /Filter（单名或数组，支持缩写名）顺序解码；XRef 流与 ObjStm 共用。
     不支持/解码失败返回 null，由调用方按损坏处理。 */
  const filters = parsePdfStreamFilters(dictRaw);
  let data = streamBuf;
  if (!filters.length) return data.length > maxOutput ? null : data;
  for (const f of filters) {
    if (f === 'FlateDecode') {
      try { data = zlib.inflateSync(data, { maxOutputLength: maxOutput }); }
      catch (_) { return null; }
    } else if (f === 'ASCIIHexDecode') {
      data = decodePdfAsciiHex(data, maxOutput);
      if (!data) return null;
    } else if (f === 'ASCII85Decode') {
      data = decodePdfAscii85(data, maxOutput);
      if (!data) return null;
    } else if (f === 'RunLengthDecode') {
      data = decodePdfRunLength(data, maxOutput);
      if (!data) return null;
    } else {
      return null;
    }
    if (data.length > maxOutput) return null;
  }
  return data;
}
function decodeXrefPredictor(data, dictRaw) {
  /* PDF xref stream 常用 PNG Predictor（/DecodeParms << /Predictor 12 /Columns N >>）。
     cleanDictBody 会去掉嵌套字典，所以这里从 raw dict 取参数并做 PNG 行反滤。 */
  const predM = /\/Predictor\s+(\d+)/.exec(dictRaw);
  const predictor = predM ? Number(predM[1]) : 1;
  if (predictor < 10) return data;
  const colM = /\/Columns\s+(\d+)/.exec(dictRaw);
  const columns = colM ? Number(colM[1]) : 1;
  const colorsM = /\/Colors\s+(\d+)/.exec(dictRaw);
  const colors = colorsM ? Number(colorsM[1]) : 1;
  const bitsM = /\/BitsPerComponent\s+(\d+)/.exec(dictRaw);
  const bits = bitsM ? Number(bitsM[1]) : 8;
  if (!(columns > 0) || !(colors > 0) || !(bits > 0)) return null;
  const rowBytes = Math.ceil(columns * colors * bits / 8);
  const stride = rowBytes + 1;
  if (rowBytes <= 0 || stride > 1024 || data.length % stride !== 0) return null;
  const bpp = Math.max(1, Math.ceil(colors * bits / 8));
  const rows = data.length / stride;
  const out = Buffer.alloc(rows * rowBytes);
  let prev = Buffer.alloc(rowBytes);
  for (let r = 0; r < rows; r++) {
    const filter = data[r * stride];
    const cur = Buffer.from(data.subarray(r * stride + 1, r * stride + stride));
    for (let i = 0; i < rowBytes; i++) {
      const left = i >= bpp ? cur[i - bpp] : 0;
      const up = prev[i];
      const upLeft = i >= bpp ? prev[i - bpp] : 0;
      if (filter === 1) cur[i] = (cur[i] + left) & 255;
      else if (filter === 2) cur[i] = (cur[i] + up) & 255;
      else if (filter === 3) cur[i] = (cur[i] + ((left + up) >> 1)) & 255;
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left), pb = Math.abs(p - up), pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : (pb <= pc ? up : upLeft);
        cur[i] = (cur[i] + pr) & 255;
      }
    }
    cur.copy(out, r * rowBytes);
    prev = cur;
  }
  return out;
}
function parseXrefStream(dictRaw, streamBuf) {
  const dict = cleanDictBody(dictRaw);
  if (!/\/Type\s*\/XRef(?![A-Za-z0-9])/.test(dict)) return null;
  const entries = new Map();
  const refs = parseTrailerRefs(dictRaw);
  const section = { entries: entries, root: refs.root, prev: refs.prev };
  const wm = /\/W\s*\[\s*(\d+)\s+(\d+)\s+(\d+)\s*\]/.exec(dict);
  if (!wm) return section;
  const widths = [Number(wm[1]), Number(wm[2]), Number(wm[3])];
  const total = widths[0] + widths[1] + widths[2];
  if (!(total > 0) || total > 24) return section;
  let data = decodePdfStreamBuffer(streamBuf, dictRaw, PDF_OBJSTM_MAX_OUTPUT);
  if (!data) return section;
  data = decodeXrefPredictor(data, dictRaw);
  if (!data) return section;
  const sizeM = /\/Size\s+(\d+)/.exec(dict);
  const size = sizeM ? Number(sizeM[1]) : 0;
  const ranges = [];
  const idxM = /\/Index\s*\[([^\]]*)\]/.exec(dict);
  if (idxM) {
    const nums = (idxM[1].match(/\d+/g) || []).map(Number);
    for (let k = 0; k + 1 < nums.length; k += 2) {
      if (!Number.isSafeInteger(nums[k]) || nums[k] < 0 || !Number.isSafeInteger(nums[k + 1]) ||
          nums[k + 1] < 0) continue;
      ranges.push({ start: nums[k], count: nums[k + 1] });
    }
  } else if (size > 0) {
    ranges.push({ start: 0, count: size });
  }
  const readField = (buf, off, w) => {
    let v = 0;
    for (let k = 0; k < w; k++) v = v * 256 + buf[off + k];
    return v;
  };
  let off = 0;
  for (const range of ranges) {
    for (let j = 0; j < range.count; j++) {
      if (off + total > data.length) return section;
      const f1 = readField(data, off, widths[0]);
      const f2 = readField(data, off + widths[0], widths[1]);
      const f3 = readField(data, off + widths[0] + widths[1], widths[2]);
      const type = widths[0] === 0 ? 1 : f1;
      const id = String(range.start + j);
      if (type === 1 && f2 > 0) entries.set(id, { type: 1, offset: f2 });
      else if (type === 2) entries.set(id, { type: 2, objStmId: String(f2), index: f3 });
      else if (type === 0) entries.set(id, { type: 0 });   /* free 条目保留 */
      off += total;
    }
  }
  return section;
}
function extractPdfObjects(text, xrefEntries, toOriginalOffset) {
  /* 从流外文本提取顶层对象 N G obj ... endobj（跳过字符串/注释/字典）；返回 id -> raw body。
     裸字典（不在任何 obj 包装里）不计入对象，避免流内容残留的伪 Page 被当成页面。
     xref 有登记的对象只接受 xref 指向的真实偏移（防止尾部追加同名伪造对象覆盖）；无 xref 时首个定义优先。 */
  const map = new Map();
  const n = text.length;
  let i = 0;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === 37) { i = skipPdfCommentAt(text, i, n); continue; }
    if (c === 40) { i = skipPdfLiteralAt(text, i, n); continue; }
    if (c === 60 && i + 1 < n && text.charCodeAt(i + 1) === 60) {
      i = skipPdfDictAt(text, i, n);
      continue;
    }
    if (c === 60) { i = skipPdfHexAt(text, i, n); continue; }
    if (c >= 48 && c <= 57) {
      const prev = i > 0 ? text.charCodeAt(i - 1) : 0;
      const objStart = i;
      if (!isPdfWordCode(prev)) {
        let j = i;
        while (j < n && text.charCodeAt(j) >= 48 && text.charCodeAt(j) <= 57) j++;
        const idText = text.slice(i, j);
        let k = skipPdfWsAndComments(text, j, n);
        let genStart = k;
        while (k < n && text.charCodeAt(k) >= 48 && text.charCodeAt(k) <= 57) k++;
        if (k > genStart) {
          k = skipPdfWsAndComments(text, k, n);
          if (text.startsWith('obj', k) &&
              (k + 3 >= n || isPdfDelimiterOrSpace(text.charCodeAt(k + 3)))) {
            const bodyStart = k + 3;
            let p = bodyStart;
            let endObj = -1;
            while (p < n) {
              const ch = text.charCodeAt(p);
              if (ch === 37) { p = skipPdfCommentAt(text, p, n); continue; }
              if (ch === 40) { p = skipPdfLiteralAt(text, p, n); continue; }
              if (ch === 60 && p + 1 < n && text.charCodeAt(p + 1) === 60) {
                p = skipPdfDictAt(text, p, n);
                continue;
              }
              if (ch === 60) { p = skipPdfHexAt(text, p, n); continue; }
              if (text.startsWith('endobj', p)) {
                const pv = p > 0 ? text.charCodeAt(p - 1) : 0;
                const nx = p + 6 < n ? text.charCodeAt(p + 6) : 0;
                if (!isPdfWordCode(pv) && pv !== 47 &&
                    (p + 6 >= n || isPdfDelimiterOrSpace(nx))) {
                  endObj = p;
                  break;
                }
              }
              p++;
            }
            if (endObj < 0) break;
            const objNum = Number(idText);
            if (Number.isSafeInteger(objNum) && objNum > 0) {
              const objId = String(objNum);
              const xr = xrefEntries ? xrefEntries.get(objId) : null;
              /* 对象必须由 xref 登记为 type1 且偏移匹配；free/未登记对象（含 xref 为空）一律忽略。 */
              const origStart = toOriginalOffset ? toOriginalOffset(objStart) : objStart;
              if (xr && xr.type === 1 && xr.offset === origStart && !map.has(objId))
                map.set(objId, text.slice(bodyStart, endObj));
            }
            i = endObj + 6;
            continue;
          }
        }
      }
    }
    i++;
  }
  return map;
}
function extractObjStmObjects(inflatedText, info) {
  const out = new Map();
  if (!info || !info.entries || !info.entries.length) return out;
  const base = info.first;
  let useOffsets = base <= inflatedText.length;
  for (let k = 0; k < info.entries.length && useOffsets; k++) {
    const start = base + info.entries[k].offset;
    const nextOffset = k + 1 < info.entries.length ? info.entries[k + 1].offset : null;
    if (start < 0 || start > inflatedText.length) { useOffsets = false; break; }
    if (nextOffset != null) {
      if (nextOffset <= info.entries[k].offset) { useOffsets = false; break; }
      const end = base + nextOffset;
      if (end < start || end > inflatedText.length) { useOffsets = false; break; }
    }
  }
  if (useOffsets) {
    for (let k = 0; k < info.entries.length; k++) {
      const start = base + info.entries[k].offset;
      const end = k + 1 < info.entries.length ? base + info.entries[k + 1].offset : inflatedText.length;
      if (start < 0 || end < start || end > inflatedText.length ||
          !inflatedText.slice(start, end).trim()) {
        useOffsets = false;
        break;
      }
      out.set(String(info.entries[k].id), { body: inflatedText.slice(start, end), index: k });
    }
    if (useOffsets) return out;
    out.clear();
  }
  /* 测试/简化的 ObjStm 夹具可能 offset 全 0：若展开后顶层字典数量恰好等于 /N，按顺序配对 id。 */
  const dicts = pdfDictBodies(inflatedText);
  if (dicts.length !== info.entries.length) return out;
  for (let k = 0; k < info.entries.length; k++)
    out.set(String(info.entries[k].id), { body: '<<' + dicts[k] + '>>', index: k });
  return out;
}
function parseKidsRefs(body, objects) {
  const addRefs = (text, ids) => {
    const re = /(\d+)\s+\d+\s+R\b/g;
    let x;
    while ((x = re.exec(text))) ids.add(x[1]);
  };
  const direct = /\/Kids\s*\[([^\]]*)\]/.exec(body);
  if (direct) {
    const ids = new Set();
    addRefs(direct[1], ids);
    return ids;
  }
  const indirect = /\/Kids\s+(\d+)\s+\d+\s+R\b/.exec(body);
  if (indirect && objects && objects.has(indirect[1])) {
    const ids = new Set();
    addRefs(objects.get(indirect[1]), ids);
    return ids;
  }
  return null;
}
function validateObjStm(dictBody, inflatedText) {
  /* 对象流必须带合法 /N、/First；头部有 N 对 (objNum, offset)。
     拒绝 objNum<=0 / 越界 offset / 非整数头部：避免用伪对象流夹带伪 Page 字典抬高页数。 */
  const clean = cleanDictBody(dictBody);
  function intField(key) {
    const m = new RegExp('/' + key + '\\s+(\\d+)(?![A-Za-z0-9])').exec(clean);
    if (!m) return null;
    const v = Number(m[1]);
    return Number.isSafeInteger(v) ? v : null;
  }
  const n = intField('N');
  const first = intField('First');
  if (n == null || first == null || n <= 0 || first > inflatedText.length)
    throw err(422, 'PDF 损坏：对象流缺少合法 /N 或 /First', { code: 'invalid_pdf' });
  const tokens = [];
  let i = 0;
  while (tokens.length < 2 * n) {
    while (i < inflatedText.length && isPdfSpace(inflatedText.charCodeAt(i))) i++;
    if (i >= inflatedText.length)
      throw err(422, 'PDF 损坏：对象流头部不完整', { code: 'invalid_pdf' });
    const start = i;
    if (inflatedText.charCodeAt(i) === 45 || inflatedText.charCodeAt(i) === 43) i++;
    const digitStart = i;
    while (i < inflatedText.length) {
      const c = inflatedText.charCodeAt(i);
      if (c < 48 || c > 57) break;
      i++;
    }
    if (i === digitStart)
      throw err(422, 'PDF 损坏：对象流头部非法', { code: 'invalid_pdf' });
    const v = Number(inflatedText.slice(start, i));
    if (!Number.isSafeInteger(v))
      throw err(422, 'PDF 损坏：对象流头部非法', { code: 'invalid_pdf' });
    tokens.push(v);
  }
  const entries = [];
  for (let k = 0; k < n; k++) {
    const num = tokens[k * 2];
    const off = tokens[k * 2 + 1];
    if (num <= 0 || off < 0 || off > inflatedText.length)
      throw err(422, 'PDF 损坏：对象流条目非法', { code: 'invalid_pdf' });
    entries.push({ id: String(num), offset: off });
  }
  return { n: n, first: first, entries: entries };
}
function inspectPdf(buf) {
  /* X-01/G-02：拒绝只有文件头的坏字节；解析失败给出 422，不生成 pdf 引用。 */
  if (buf.subarray(0, 1024).indexOf(Buffer.from('%PDF-')) < 0)
    throw err(422, 'PDF 损坏：缺少 %PDF- 文件头', { code: 'invalid_pdf' });
  let text;
  try { text = buf.toString('latin1'); } catch (e) { throw err(422, 'PDF 损坏：无法读取', { code: 'invalid_pdf' }); }
  const tail = text.slice(-4096);
  if (!/%%EOF\b/.test(tail)) throw err(422, 'PDF 损坏：缺少 %%EOF', { code: 'invalid_pdf' });
  let sx = null;
  const reStart = /startxref\s+(\d+)/g;
  let ms;
  while ((ms = reStart.exec(text))) {
    if (ms.index >= text.length - 4096) sx = Number(ms[1]);
  }
  if (!Number.isInteger(sx) || sx < 0 || sx >= buf.length)
    throw err(422, 'PDF 损坏：缺少合法 startxref', { code: 'invalid_pdf' });
  const at = text.slice(sx, Math.min(sx + 20, text.length)).trimStart();
  if (!/^(xref\b|\d+\s+\d+\s+obj\b)/.test(at))
    throw err(422, 'PDF 损坏：startxref 指向非法位置', { code: 'invalid_pdf' });
  /* 解开对象流（/Type /ObjStm），只解这一类；限输出大小与总数，挡住压缩炸弹。
     只识别真正的对象（N G obj ... endobj / ObjStm 条目），裸字典不计入页面对象。 */
  const streams = scanPdfStreams(text);
  const strippedInfo = stripStreamData(text, streams);
  const stripped = strippedInfo.text;
  const toOriginalOffset = function (p) { return originalOffsetAt(strippedInfo.segments, p); };
  /* 只索引真正的流对象，供按字节偏移定位 XRef 流（/XRefStm 规范写法）及兼容旧对象引用写法。 */
  const streamByOwnerOffset = new Map();
  const streamByOwnerId = new Map();
  for (const s of streams) {
    if (!s.dictInfo || s.end < 0 || s.ownerOffset == null || s.ownerOffset < 0) continue;
    if (!streamByOwnerOffset.has(s.ownerOffset)) streamByOwnerOffset.set(s.ownerOffset, s);
    if (s.ownerId != null && !streamByOwnerId.has(String(s.ownerId)))
      streamByOwnerId.set(String(s.ownerId), s);
  }
  function parseXrefStreamAt(offset) {
    if (!Number.isSafeInteger(offset) || offset < 0 || offset >= text.length) return null;
    const objStart = skipPdfWsAndComments(text, offset, text.length);
    const s = streamByOwnerOffset.get(objStart);
    if (!s) return null;
    const dictRaw = s.dictInfo.body;
    const dict = cleanDictBody(dictRaw);
    if (!/\/Type\s*\/XRef(?![A-Za-z0-9])/.test(dict)) return null;
    return parseXrefStream(dictRaw, streamRawBuffer(text, s, dictRaw));
  }
  function resolveXrefStmOffset(sec) {
    const xs = sec && sec.xrefStm;
    if (!xs) return null;
    if (xs.offset != null) return xs.offset;
    if (!xs.id) return null;
    /* 兼容非规范写法 /XRefStm N G R：优先用本节经典表登记的 N 的 type1 偏移，
       避免尾部同名伪造对象在扫描索引里覆盖真实 XRef 流。 */
    const ent = sec.entries.get(xs.id);
    if (ent && ent.type === 1) return ent.offset;
    const s = streamByOwnerId.get(xs.id);
    return s ? s.ownerOffset : null;
  }
  /* PDF 32000-2 §7.5.4 / §7.5.8.4：从 startxref 指定的字节偏移出发，沿 /Prev 回溯历史修订；
     Hybrid-reference 文件的同一节中先查经典 xref 表条目，未找到该 id 才查 /XRefStm 指出的
     补充 XRef 流，再查 /Prev。遍历顺序为新 → 旧：先登记的条目与 /Root 生效；
     链外游离的 xref 段（如尾部伪造段）不参与合并。 */
  const xrefEntries = new Map();
  let xrefRoot = null;
  const visitedXrefOffsets = new Set();
  let xrefOffset = sx;
  let xrefSectionCount = 0;
  while (xrefOffset != null) {
    if (!Number.isSafeInteger(xrefOffset) || xrefOffset < 0 || xrefOffset >= text.length)
      throw err(422, 'PDF 损坏：xref 偏移非法', { code: 'invalid_pdf' });
    if (visitedXrefOffsets.has(xrefOffset))
      throw err(422, 'PDF 损坏：xref 链存在环', { code: 'invalid_pdf' });
    if (++xrefSectionCount > PDF_XREF_MAX_SECTIONS)
      throw err(422, 'PDF 损坏：xref 段数量超过上限', { code: 'invalid_pdf' });
    visitedXrefOffsets.add(xrefOffset);
    const classic = parseClassicXrefAt(text, xrefOffset);
    let sectionRoot = null;
    let sectionPrev = null;
    let sectionEntries;
    if (classic) {
      sectionRoot = classic.root;
      sectionPrev = classic.prev;
      sectionEntries = new Map(classic.entries);
      if (classic.xrefStm) {
        const stmOffset = resolveXrefStmOffset(classic);
        if (!Number.isSafeInteger(stmOffset) || stmOffset < 0 || stmOffset >= text.length)
          throw err(422, 'PDF 损坏：/XRefStm 偏移非法', { code: 'invalid_pdf' });
        if (visitedXrefOffsets.has(stmOffset))
          throw err(422, 'PDF 损坏：xref 链存在环', { code: 'invalid_pdf' });
        visitedXrefOffsets.add(stmOffset);
        const supplemental = parseXrefStreamAt(stmOffset);
        if (!supplemental)
          throw err(422, 'PDF 损坏：/XRefStm 未指向 XRef 流', { code: 'invalid_pdf' });
        /* PDF 32000-2 §7.5.8.4：搜索对象时先查本节的经典 xref 表；表中没有该 id 时才查
           /XRefStm 指出的 XRef 流，之后再沿 /Prev 查上一节。经典表里显式登记的条目
           （包括 free）优先，不能被同一节的 XRef 流覆盖。 */
        for (const [id, ent] of supplemental.entries) {
          if (!sectionEntries.has(id)) sectionEntries.set(id, ent);
        }
        if (!sectionRoot && supplemental.root) sectionRoot = supplemental.root;
        if (sectionPrev == null && supplemental.prev != null) sectionPrev = supplemental.prev;
      }
    } else {
      const sec = parseXrefStreamAt(xrefOffset);
      if (!sec)
        throw err(422, 'PDF 损坏：xref 偏移未指向 xref 表或 XRef 流', { code: 'invalid_pdf' });
      sectionEntries = sec.entries;
      sectionRoot = sec.root;
      sectionPrev = sec.prev;
    }
    for (const [id, ent] of sectionEntries) {
      if (!xrefEntries.has(id)) xrefEntries.set(id, ent);
    }
    if (!xrefRoot && sectionRoot) xrefRoot = sectionRoot;
    xrefOffset = sectionPrev != null ? sectionPrev : null;
  }
  const objects = extractPdfObjects(stripped, xrefEntries, toOriginalOffset);
  let objStmCount = 0;
  let objStmTotal = 0;
  for (const s of streams) {
    if (s.end < 0) break;
    const dictRaw = s.dictInfo ? s.dictInfo.body : '';
    const dict = cleanDictBody(dictRaw);
    if (/\/Type\s*\/ObjStm\b/.test(dict)) {
      objStmCount++;
      if (objStmCount > PDF_OBJSTM_MAX_STREAMS)
        throw err(422, 'PDF 损坏：对象流数量超过上限', { code: 'invalid_pdf' });
      const ownerId = s.ownerId != null ? String(s.ownerId) : null;
      /* 只信 xref 登记的 ObjStm 对象；伪造/未登记/已 free 的压缩流整体跳过。 */
      const ox = ownerId ? xrefEntries.get(ownerId) : null;
      if (!ox || ox.type !== 1 || ox.offset !== s.ownerOffset) continue;
      let inflated;
      try {
        const raw = streamRawBuffer(text, s, dictRaw);
        const decoded = decodePdfStreamBuffer(raw, dictRaw, PDF_OBJSTM_MAX_OUTPUT);
        if (!decoded) throw err(422, 'PDF 损坏：对象流无法解压或超过上限', { code: 'invalid_pdf' });
        inflated = decodeXrefPredictor(decoded, dictRaw);
        if (!inflated) throw err(422, 'PDF 损坏：对象流无法解压或超过上限', { code: 'invalid_pdf' });
      } catch (e) {
        if (e && e.status) throw e;
        throw err(422, 'PDF 损坏：对象流无法解压或超过上限', { code: 'invalid_pdf' });
      }
      objStmTotal += inflated.length;
      if (objStmTotal > PDF_OBJSTM_MAX_TOTAL)
        throw err(422, 'PDF 损坏：对象流总大小超过上限', { code: 'invalid_pdf' });
      const inflatedText = inflated.toString('latin1');
      const objStmInfo = validateObjStm(dictRaw, inflatedText);
      const objStmObjects = extractObjStmObjects(inflatedText, objStmInfo);
      for (const [id, rec] of objStmObjects) {
        const oid = String(id);
        const xr = xrefEntries.get(oid);
        /* 压缩对象必须由 xref 明确登记为 type2 且 objStmId/index 全匹配；
           未登记（classic xref 或 xref 为空）的压缩对象不得夹带。 */
        if (!xr || xr.type !== 2) continue;
        if (!ownerId || xr.objStmId !== ownerId) continue;
        if (!Number.isInteger(xr.index) || xr.index !== rec.index) continue;
        if (!objects.has(oid)) objects.set(oid, rec.body);
      }
    }
  }
  const pageDicts = [];
  const pageMap = new Map();
  const pagesMap = new Map();
  const PAGE_TYPE_RE = /\/Type\s*\/Page(?![A-Za-z0-9])/;
  const PAGES_TYPE_RE = /\/Type\s*\/Pages(?![A-Za-z0-9])/;
  const PAGE_PARENT_RE = /\/Parent\s+([1-9]\d*)\s+\d+\s+R\b/;
  const PAGE_KIDS_RE = /\/Kids\s*(?:\[|\d+\s+\d+\s+R\b|\d+\b)/;
  for (const [id, rawBody] of objects) {
    const rawDict = readTopLevelDictRawBody(rawBody);
    if (rawDict == null) continue;
    const body = cleanDictBody(rawDict);
    const isPage = PAGE_TYPE_RE.test(body);
    const isPages = PAGES_TYPE_RE.test(body);
    if (isPage && isPages)
      throw err(422, 'PDF 损坏：页面对象类型冲突', { code: 'invalid_pdf' });
    if (isPage) {
      /* Page 对象校验：必须有合法 /Parent 间接引用（对象号 > 0），且不能带 /Kids。 */
      if (!PAGE_PARENT_RE.test(body))
        throw err(422, 'PDF 损坏：页面对象缺少合法 /Parent', { code: 'invalid_pdf' });
      if (PAGE_KIDS_RE.test(body))
        throw err(422, 'PDF 损坏：页面对象不应包含 /Kids', { code: 'invalid_pdf' });
      const pg = { id: String(id), body: body, rawDict: rawDict };
      pageDicts.push(pg);
      pageMap.set(pg.id, pg);
      if (pageDicts.length > PDF_MAX_PAGES)
        throw err(422, 'PDF 损坏：页数超过上限', { code: 'invalid_pdf' });
    } else if (isPages) {
      const pm = /\/Parent\s+([1-9]\d*)\s+\d+\s+R\b/.exec(body);
      pagesMap.set(String(id), {
        body: body,
        rawDict: rawDict,
        kids: parseKidsRefs(body, objects),
        parentId: pm ? pm[1] : null,
      });
    }
  }
  /* Catalog 根必须存在，且页面只能沿 Catalog → /Pages 根 → /Kids 树可达：
     孤立 /Pages 树不能抬高页数，/MediaBox 也只沿该页的 /Pages 父链继承。 */
  let catalogId = xrefRoot;
  let catalogBody = null;
  if (catalogId) {
    const rawCat = objects.get(String(catalogId));
    catalogBody = rawCat != null ? readTopLevelDictBody(rawCat) : null;
  } else {
    const catIds = [];
    for (const [id, rawBody] of objects) {
      const b = readTopLevelDictBody(rawBody);
      if (b && /\/Type\s*\/Catalog(?![A-Za-z0-9])/.test(b) && /\/Pages\s+[1-9]\d*\s+\d+\s+R\b/.test(b))
        catIds.push(String(id));
    }
    if (catIds.length === 1) {
      catalogId = catIds[0];
      catalogBody = readTopLevelDictBody(objects.get(catalogId));
    }
  }
  if (!catalogBody || !/\/Type\s*\/Catalog(?![A-Za-z0-9])/.test(catalogBody))
    throw err(422, 'PDF 损坏：缺少合法 /Catalog 根', { code: 'invalid_pdf' });
  const rootPagesMatch = /\/Pages\s+([1-9]\d*)\s+\d+\s+R\b/.exec(catalogBody);
  if (!rootPagesMatch)
    throw err(422, 'PDF 损坏：/Catalog 缺少 /Pages 引用', { code: 'invalid_pdf' });
  const treePages = [];
  const visitedPages = new Set();
  const pagesParent = new Map();
  const seenPageIds = new Set();
  let declaredCount = 0;
  /* 显式栈遍历 /Pages 树：恶意构造数千层嵌套 Pages 不能让递归栈溢出进入 safe 状态。 */
  const treeStack = [{ kind: 'pages', id: rootPagesMatch[1], parentId: null }];
  while (treeStack.length) {
    const item = treeStack.pop();
    if (item.kind === 'page') {
      const pg = pageMap.get(item.id);
      if (!pg)
        throw err(422, 'PDF 损坏：/Pages Kids 引用了不存在的页面对象', { code: 'invalid_pdf' });
      treePages.push({
        id: pg.id, body: pg.body, rawDict: pg.rawDict, parentId: item.parentId,
      });
      continue;
    }
    const pageTreeId = item.id;
    if (visitedPages.has(pageTreeId))
      throw err(422, 'PDF 损坏：页面树含环或重复 /Pages 节点', { code: 'invalid_pdf' });
    visitedPages.add(pageTreeId);
    if (visitedPages.size > 100000)
      throw err(422, 'PDF 损坏：页面树节点数量超过上限', { code: 'invalid_pdf' });
    const node = pagesMap.get(pageTreeId);
    if (!node)
      throw err(422, 'PDF 损坏：页面树缺少 /Pages 节点', { code: 'invalid_pdf' });
    if (!node.kids)
      throw err(422, 'PDF 损坏：/Pages 节点缺少 /Kids', { code: 'invalid_pdf' });
    const cm = node.body.match(/\/Count\s+(\d+)/);
    if (cm) declaredCount = Math.max(declaredCount, parseInt(cm[1], 10) || 0);
    const children = [];
    for (const kid of node.kids) {
      if (pagesMap.has(kid)) {
        if (pagesParent.has(kid))
          throw err(422, 'PDF 损坏：页面树节点被重复引用', { code: 'invalid_pdf' });
        pagesParent.set(kid, pageTreeId);
        children.push({ kind: 'pages', id: kid, parentId: pageTreeId });
        continue;
      }
      const pg = pageMap.get(kid);
      if (!pg)
        throw err(422, 'PDF 损坏：/Pages Kids 引用了不存在的页面对象', { code: 'invalid_pdf' });
      if (seenPageIds.has(kid))
        throw err(422, 'PDF 损坏：页面被重复引用', { code: 'invalid_pdf' });
      const pm = PAGE_PARENT_RE.exec(pg.body);
      if (!pm || pm[1] !== pageTreeId)
        throw err(422, 'PDF 损坏：页面 /Parent 与 /Pages Kids 不一致', { code: 'invalid_pdf' });
      seenPageIds.add(kid);
      children.push({ kind: 'page', id: kid, parentId: pageTreeId });
    }
    for (let k = children.length - 1; k >= 0; k--) treeStack.push(children[k]);
  }
  if (declaredCount > PDF_MAX_PAGES)
    throw err(422, 'PDF 损坏：页数超过上限', { code: 'invalid_pdf' });
  if (!treePages.length)
    throw err(422, 'PDF 损坏：找不到 /Type /Page 页面对象', { code: 'invalid_pdf' });
  function pageOwnRotate(body) {
    body = body || '';
    const found = findPdfDictKeyValueStart(body, 'Rotate');
    if (!found.found) return null;
    const n = body.length;
    const pos = skipPdfWsAndComments(body, found.valueStart, n);
    if (pos >= n) throw invalidPdf('页面 Rotate 缺少值');
    /* 先判间接引用 N G R，再判纯整数 token；避免把 '4 0 R' 里的 4 当旋转值。 */
    const ref = parsePdfIndirectRefAt(body, pos, n);
    if (ref) {
      const after = skipPdfWsAndComments(body, ref.end, n);
      assertPdfDictEntryEnd(body, after, '页面 Rotate');
      return resolvePdfIntegerTarget(objects, ref, new Set(), 1, '页面 Rotate');
    }
    const num = parsePdfIntegerAt(body, pos, n);
    if (!num) throw invalidPdf('页面 Rotate 非法');
    const after = skipPdfWsAndComments(body, num.end, n);
    assertPdfDictEntryEnd(body, after, '页面 Rotate');
    return num.value;
  }
  function pageInheritedAttr(pg, readOwn) {
    /* /MediaBox 与 /Rotate 都是可继承页面属性：先看 Page 自身，再沿 /Pages 父链向上找。
       使用未清洗的顶层字典内文（rawDict），避免字符串/十六进制串/嵌套字典被提前抹掉后误放行。 */
    const own = readOwn(pg.rawDict);
    if (own != null) return own;
    let pid = pg.parentId;
    const seen = new Set();
    while (pid) {
      if (seen.has(pid))
        throw err(422, 'PDF 损坏：/Pages 父链含环', { code: 'invalid_pdf' });
      seen.add(pid);
      const node = pagesMap.get(pid);
      if (!node) break;
      const val = readOwn(node.rawDict);
      if (val != null) return val;
      pid = pagesParent.get(pid) || node.parentId || null;
    }
    return null;
  }
  function pageInheritedBox(pg) {
    return pageInheritedAttr(pg, function (body) { return pageMediaBox(body, objects); });
  }
  const pages = treePages.length;
  const items = [];
  for (let i = 0; i < pages; i++) {
    const pg = treePages[i];
    const box = pageInheritedBox(pg);
    if (!box) throw err(422, 'PDF 损坏：缺少 MediaBox', { code: 'invalid_pdf' });
    const width = Math.abs(box[2] - box[0]);
    const height = Math.abs(box[3] - box[1]);
    if (!(width > 0) || !(height > 0))
      throw err(422, 'PDF 损坏：页面尺寸非法', { code: 'invalid_pdf' });
    const rawRot = pageInheritedAttr(pg, function (body) { return pageOwnRotate(body); }) || 0;
    const rotation = ((rawRot % 360) + 360) % 360;
    items.push({ page: i + 1, width, height, rotation });
  }
  return { pages, items };
}
function writePagesCache(hex, info) {
  /* DP-03：pdfs/<hex>.pages.json（派生，可重建） */
  const cache = {
    pdfId: 'sha256:' + hex,
    pages: info.pages,
    items: info.items,
    builtAt: now(),
  };
  const abs = path.join(pdfsDir(), hex + '.pages.json');
  assertInside(abs);
  ensureDir(pdfsDir());
  atomicWrite(abs, JSON.stringify(cache, null, 2) + '\n');
  return cache;
}

export function pdfStat(pdfId) {
  const id = String(pdfId || '');
  if (id.includes('/') || id.includes('\\') || id.includes('..') || path.isAbsolute(id))
    throw err(403, '路径越界');
  if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw err(400, 'pdfId 非法');
  const abs = path.join(pdfsDir(), id.slice(7) + '.pdf');
  if (!fs.existsSync(abs)) throw err(404, 'pdf not found');
  assertInside(abs);
  let st;
  try { st = fs.statSync(abs); } catch (e) { throw fsErr(e, 'PDF 读取'); }
  return { abs, size: st.size, mtime: st.mtimeMs, id };
}

function notesBlockPdfUpload(paperId) {
  /* 0A D-29：URL-only 论文的旧论文级总笔记不阻塞首次上传 PDF；
     0A D-76：概念笔记同样无锚点不阻塞；锚点笔记（含 _trash）仍阻塞。 */
  return listNotes(paperId, { includeDeleted: true }).some(function (n) {
    return (n.type !== 'paper-summary' && n.type !== 'concept') || n.pdfId != null || n.anchor != null;
  });
}
export function uploadPdf(paperId, buffer, originalName, opts) {
  return safeWrite('uploadPdf', function () {
    const p = loadPaper(paperId);
    if (p.pdf) throw err(409, '这篇论文已经有 PDF；替换请走重锚流程', { code: 'pdf_exists' });
    if (notesBlockPdfUpload(paperId))
      throw err(409, '这篇论文已有锚点笔记（含 _trash）；不允许直接上传/替换 PDF，请走重锚流程', { code: 'notes_exist' });
    if (!Buffer.isBuffer(buffer) || !buffer.length) throw err(400, 'PDF 内容为空');
    if (buffer.length > PDF_MAX_BYTES) throw err(413, 'PDF 超过 100MB 上限', { code: 'pdf_too_large' });
    const info = inspectPdf(buffer);
    const beforeHash = paperRecordHash(p);
    const hex = sha256(buffer);
    const abs = path.join(pdfsDir(), hex + '.pdf');
    assertInside(abs);
    if (!fs.existsSync(abs)) {
      const tmp = abs + '.tmp-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
      try {
        fs.writeFileSync(tmp, buffer);
        fs.renameSync(tmp, abs);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch (_) {}
        throw e && e.status ? err(e.status, e.message) : fsErr(e, 'PDF 写入');
      }
    }
    /* G-02：无论新写还是复用既有文件，都重算文件 sha256 校验；不一致不保留引用 */
    let check;
    try { check = sha256(fs.readFileSync(abs)); }
    catch (e) { throw fsErr(e, 'PDF 写入校验'); }
    if (check !== hex) {
      try { fs.unlinkSync(abs); } catch (_) {}
      throw err(500, 'PDF 写入校验失败');
    }
    writePagesCache(hex, info);
    const prevUpdated = p.updatedAt;
    p.pdf = {
      id: 'sha256:' + hex,
      size: buffer.length,
      pages: info.pages,
      addedAt: now(),
    };
    p.pdfStatus = 'ready';
    p.updatedAt = nextIso(prevUpdated);
    normalizePaper(p);
    writePaper(p);
    audit('update', {
      paper: p.id,
      actor: (opts && opts.actor) || 'user',
      beforeHash,
      afterHash: paperRecordHash(p),
    });
    return publicPaper(p);
  });
}

export function removePdf(paperId, base, opts) {
  return safeWrite('removePdf', function () {
    const p = loadPaper(paperId);
    const beforeHash = paperRecordHash(p);
    assertBase({ updatedAt: p.updatedAt, contentHash: beforeHash }, base, '论文', 'updatedAt');
    if (!p.pdf) throw err(409, '这篇论文没有 PDF');
    if (listNotes(paperId, { includeDeleted: true }).length)
      throw err(409, '这篇论文已有笔记（含 _trash）；不能移除 PDF');
    p.pdf = null;
    p.pdfStatus = 'none';
    p.updatedAt = nextIso(p.updatedAt);
    normalizePaper(p);
    writePaper(p);
    audit('update', {
      paper: p.id,
      actor: (opts && opts.actor) || (base && base.actor) || 'user',
      beforeHash,
      afterHash: paperRecordHash(p),
    });
    return publicPaper(p);
  });
}

/* ================= 笔记 front matter ================= */
function parseScalar(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s[0] === '"' || s[0] === "'") {
    if (s[0] === '"') {
      try { return JSON.parse(s); } catch (e) { /* 退回手工去引号 */ }
    }
    if (s.length >= 2 && s[s.length - 1] === s[0]) return s.slice(1, -1);
    throw err(422, 'front matter 引号不闭合');
  }
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (s[0] === '[' || s[0] === '{') {
    try { return JSON.parse(s); } catch (e) { throw err(422, 'front matter JSON 值非法'); }
  }
  return s;
}
function parseStringScalar(raw) {
  const v = parseScalar(raw);
  if (v == null) return null;
  if (typeof v === 'object') throw err(422, 'front matter 字段应为字符串');
  return String(v);
}
function parseFlowList(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s === 'null' || s === '') return [];
  if (s[0] === '[') {
    try {
      const v = JSON.parse(s);
      if (Array.isArray(v)) return v.map(String);
    } catch (e) { /* 非 JSON 的 YAML flow list：下面按逗号拆 */ }
    if (s[s.length - 1] !== ']') throw err(422, 'front matter 数组未闭合');
    const inner = s.slice(1, -1).trim();
    if (!inner) return [];
    const items = [];
    let cur = '';
    let quote = null;
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i];
      if (quote) {
        cur += ch;
        if (ch === quote && inner[i - 1] !== '\\') quote = null;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === ',') {
        items.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) items.push(cur.trim());
    return items.map(function (x) {
      const v = parseScalar(x);
      return v == null ? '' : String(v);
    });
  }
  throw err(422, 'front matter tags 必须是数组');
}
function parseAnchorInline(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return undefined;
  if (s === 'null' || s === '~') return null;
  if (s[0] !== '{') throw err(422, 'anchor 格式非法');
  let v;
  try { v = JSON.parse(s); } catch (e) { throw err(422, 'anchor JSON 非法'); }
  if (!v || typeof v !== 'object' || Array.isArray(v)) throw err(422, 'anchor 结构不合法');
  return v;
}
function parseAnchorBlock(lines, i) {
  const a = {};
  let found = false;
  while (i < lines.length) {
    const line = lines[i];
    if (!/^\s+/.test(line)) break;
    if (!line.trim()) { i++; continue; }
    const m = line.match(/^\s+([A-Za-z0-9_]+):\s*(.*)$/);
    if (!m) throw err(422, 'front matter anchor 行非法');
    const key = m[1];
    if (!ANCHOR_KEYS.has(key)) throw err(422, 'anchor 含未知字段');
    const raw = m[2].trim();
    if (key === 'page') {
      const n = parseScalar(raw);
      if (typeof n !== 'number' || !Number.isInteger(n)) throw err(422, 'anchor.page 必须是整数');
      a.page = n;
    } else if (key === 'rects') {
      let v;
      try { v = JSON.parse(raw); } catch (e) { throw err(422, 'anchor.rects 非法'); }
      a.rects = v;
    } else if (key === 'quote' || key === 'section') {
      const v = parseStringScalar(raw);
      if (v == null) throw err(422, 'anchor.' + key + ' 不能为空');
      a[key] = v;
    } else {
      const v = parseStringScalar(raw);
      if (v == null) throw err(422, 'anchor.' + key + ' 非法');
      a[key] = v;
    }
    found = true;
    i++;
  }
  if (!found) return { anchor: null, next: i };
  return { anchor: a, next: i };
}
function parseFrontMatter(text) {
  const s = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!s.startsWith('---\n')) throw err(422, '笔记缺 front matter');
  const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(s);
  if (!m) throw err(422, '笔记 front matter 未闭合');
  const head = m[1];
  let body = s.slice(m[0].length);
  if (body.startsWith('\n')) body = body.slice(1);
  const lines = head.split('\n');
  const front = {};
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    if (/^\s+/.test(line)) throw err(422, 'front matter 缩进行非法');
    const mm = line.match(/^([A-Za-z0-9_]+):(?:\s*(.*))?$/);
    if (!mm) throw err(422, 'front matter 行非法');
    const key = mm[1];
    const raw = (mm[2] == null ? '' : mm[2]).trim();
    if (!NOTE_FRONT_KEYS.has(key)) throw err(422, 'front matter 含未知字段');
    if (key === 'anchor') {
      if (raw === '') {
        const block = parseAnchorBlock(lines, i + 1);
        front.anchor = block.anchor;
        i = block.next;
        continue;
      }
      front.anchor = parseAnchorInline(raw);
    } else if (key === 'tags') {
      front.tags = parseFlowList(raw);
    } else if (key === 'contextTaskId') {
      if (raw === '' || raw === 'null' || raw === '~') front.contextTaskId = null;
      else {
        const n = Number(parseScalar(raw));
        if (!Number.isFinite(n)) throw err(422, 'contextTaskId 非法');
        front.contextTaskId = n;
      }
    } else if (key === 'pdfId' || key === 'deletedAt') {
      const v = parseStringScalar(raw);
      front[key] = v === '' ? null : v;
    } else if (key === 'stale') {
      if (raw === '' || raw === 'null' || raw === '~') front.stale = null;
      else {
        const v = parseScalar(raw);
        if (typeof v !== 'boolean') throw err(422, 'front matter stale 必须是布尔值');
        front.stale = v;
      }
    } else if (key === 'extraAnchors') {
      if (raw === 'null' || raw === '~') {
        front.extraAnchors = null;
      } else {
        if (raw[0] !== '[') throw err(422, 'extraAnchors 必须是单行 JSON 数组');
        let v;
        try { v = JSON.parse(raw); } catch (e) { throw err(422, 'extraAnchors JSON 非法'); }
        if (!Array.isArray(v)) throw err(422, 'extraAnchors 必须是数组');
        front.extraAnchors = v;
      }
    } else if (key === 'summary') {
      const v = parseStringScalar(raw);
      front.summary = v == null ? '' : v;
    } else if (key === 'color') {
      const v = parseStringScalar(raw);
      front.color = v == null ? '' : v;
    } else if (key === 'staleReason') {
      const v = parseStringScalar(raw);
      front.staleReason = v === '' ? null : v;
    } else {
      const v = parseStringScalar(raw);
      if (v == null) throw err(422, key + ' 不能为空');
      front[key] = v;
    }
    i++;
  }
  return { front, body };
}

function isPlainSafe(s) {
  return typeof s === 'string' && s.length > 0 && /^[A-Za-z0-9_./:@+-]+$/.test(s) &&
    !/^(?:true|false|null|~|-?\d+(?:\.\d+)?)$/.test(s);
}
function jsonSingleLine(v) {
  /* U+2028/U+2029 在 JS 正则 `.`/`$` 下是行终止符：单行 front matter 必须显式转义，
     否则写入成功但 parseFrontMatter 的按行正则读回失败（DC8-1 / F-78）。 */
  return JSON.stringify(v).replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
}
function fmtScalar(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'string') return isPlainSafe(v) ? v : jsonSingleLine(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  return jsonSingleLine(v);
}
function fmtTag(v) {
  const s = String(v == null ? '' : v);
  return isPlainSafe(s) && s.indexOf(',') < 0 && s.indexOf(' ') < 0 ? s : jsonSingleLine(s);
}
function serializeNote(front, body) {
  const lines = ['---'];
  lines.push('schema: ' + fmtScalar(front.schema));
  lines.push('id: ' + fmtScalar(front.id));
  lines.push('paper: ' + fmtScalar(front.paper));
  lines.push('pdfId: ' + (front.pdfId == null ? 'null' : fmtScalar(front.pdfId)));
  lines.push('type: ' + fmtScalar(front.type));
  if (front.anchor == null) {
    lines.push('anchor: null');
  } else {
    const a = front.anchor;
    lines.push('anchor:');
    lines.push('  page: ' + a.page);
    if (a.pageLabel != null) lines.push('  pageLabel: ' + fmtScalar(a.pageLabel));
    if (a.rects != null) lines.push('  rects: ' + JSON.stringify(a.rects));
    if (a.quote != null) lines.push('  quote: ' + fmtScalar(a.quote));
    if (a.section != null) lines.push('  section: ' + fmtScalar(a.section));
    if (a.attachmentKey != null) lines.push('  attachmentKey: ' + fmtScalar(a.attachmentKey));
  }
  if (Array.isArray(front.extraAnchors) && front.extraAnchors.length > 0)
    lines.push('extraAnchors: ' + jsonSingleLine(front.extraAnchors));
  lines.push('tags: [' + (front.tags || []).map(fmtTag).join(', ') + ']');
  if (typeof front.summary === 'string' && front.summary !== '')
    lines.push('summary: ' + fmtScalar(front.summary));
  if (typeof front.color === 'string' && front.color !== '')
    lines.push('color: ' + fmtScalar(front.color));
  lines.push('contextTaskId: ' + (front.contextTaskId == null ? 'null' : String(front.contextTaskId)));
  lines.push('createdAt: ' + fmtScalar(front.createdAt));
  lines.push('updatedAt: ' + fmtScalar(front.updatedAt));
  lines.push('deletedAt: ' + (front.deletedAt == null ? 'null' : fmtScalar(front.deletedAt)));
  if (front.stale === true) {
    lines.push('stale: true');
    lines.push('staleReason: ' + fmtScalar(front.staleReason || '锚点待人工核对'));
  }
  lines.push('---');
  return lines.join('\n') + '\n\n' + body;
}

function normalizeAnchor(a, label, maxPages) {
  const name = label || 'anchor';
  if (a == null) return null;
  if (typeof a !== 'object' || Array.isArray(a)) throw err(422, name + ' 结构不合法');
  for (const k of Object.keys(a)) {
    if (!ANCHOR_KEYS.has(k)) throw err(422, name + ' 含未知字段');
  }
  if (!Number.isInteger(a.page) || a.page < 1) throw err(422, name + '.page 必须是 ≥1 的整数');
  const out = { page: a.page };
  if (maxPages != null && a.page > maxPages)
    throw err(422, name + '.page 超过 PDF 页数（' + maxPages + '）');
  if (a.pageLabel != null) {
    if (typeof a.pageLabel !== 'string' && typeof a.pageLabel !== 'number')
      throw err(422, name + '.pageLabel 非法');
    out.pageLabel = String(a.pageLabel);
  }
  if (a.rects != null) {
    if (!Array.isArray(a.rects)) throw err(422, name + '.rects 必须是数组');
    out.rects = a.rects.map(function (r) {
      if (!Array.isArray(r) || r.length !== 4) throw err(422, name + '.rects 每项必须是 [x1,y1,x2,y2]');
      if (!r.every(function (n) { return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1; }))
        throw err(422, name + '.rects 必须是归一化 0..1 坐标');
      if (!(r[2] > r[0]) || !(r[3] > r[1])) throw err(422, name + '.rects 选区为空或方向非法');
      return [r[0], r[1], r[2], r[3]];
    });
  }
  if (a.quote != null) {
    if (typeof a.quote !== 'string') throw err(422, name + '.quote 必须是字符串');
    if ([...a.quote].length > 1000) throw err(422, name + '.quote 超过 1000 字符');
    out.quote = a.quote;
  }
  if (a.section != null) {
    if (typeof a.section !== 'string') throw err(422, name + '.section 必须是字符串');
    out.section = a.section;
  }
  if (a.attachmentKey != null) {
    if (typeof a.attachmentKey !== 'string') throw err(422, name + '.attachmentKey 必须是字符串');
    out.attachmentKey = a.attachmentKey;
  }
  return out;
}

function normalizeNote(front, body, paper, opts) {
  if (!front || typeof front !== 'object' || Array.isArray(front)) throw err(422, 'note front matter 结构不合法');
  for (const k of Object.keys(front)) {
    if (!NOTE_FRONT_KEYS.has(k)) throw err(422, 'front matter 含未知字段');
  }
  if (front.schema !== 'paper-note/1') throw err(422, 'note.schema 必须是 paper-note/1');
  if (typeof front.id !== 'string' || !/^pn_[A-Za-z0-9-]+$/.test(front.id))
    throw err(422, 'note.id 缺失或非法');
  if (front.paper !== paper.id) throw err(422, 'note.paper 与论文不一致');
  if (!NOTE_TYPES.has(front.type)) throw err(422, 'note.type 非法');
  const anchor = normalizeAnchor(front.anchor);
  if (front.type === 'anchored') {
    if (!anchor) throw err(422, '锚点笔记必须有 anchor');
    if (!paper.pdf) throw err(422, '只有网址的论文不允许锚点笔记');
    if (front.pdfId !== paper.pdf.id) throw err(422, 'note.pdfId 与论文 PDF 不一致');
    if (!Number.isInteger(paper.pdf.pages) || paper.pdf.pages < 1)
      throw err(422, 'paper.pdf.pages 未知或非法，无法校验锚点页码');
    if (anchor.page > paper.pdf.pages)
      throw err(422, 'anchor.page 超过 PDF 页数（' + paper.pdf.pages + '）');
  } else if (front.type === 'concept') {
    if (anchor != null) throw err(422, '概念笔记不能带锚点');
    if (front.pdfId != null) throw err(422, 'note.pdfId 必须为 null（概念笔记）');
  } else {
    if (anchor != null) throw err(422, '论文级总笔记不能带锚点');
    if (front.pdfId != null) throw err(422, '论文级总笔记 pdfId 必须为 null');
    /* 0A D-29：URL-only 论文的总笔记在后来上传 PDF 后保留可读/可改；
       新增 paper-summary 仍禁止（只有旧文件能通过 allowLegacySummary 读取）。 */
    if (paper.pdf && !(opts && opts.allowLegacySummary))
      throw err(422, 'PDF 论文的笔记必须有锚点（不允许新增 paper-summary）');
  }
  let extraAnchors = [];
  if (front.extraAnchors != null) {
    if (!Array.isArray(front.extraAnchors)) throw err(422, 'note.extraAnchors 必须是数组');
    if (front.extraAnchors.length > EXTRA_ANCHORS_MAX)
      throw err(422, 'note.extraAnchors 最多 ' + EXTRA_ANCHORS_MAX + ' 项');
    if (front.type === 'paper-summary' && front.extraAnchors.length > 0)
      throw err(422, '论文级总笔记不能带附加锚点');
    if (front.type === 'concept' && front.extraAnchors.length > 0)
      throw err(422, '概念笔记不能带附加锚点');
    const maxPages = (paper.pdf && Number.isInteger(paper.pdf.pages) && paper.pdf.pages >= 1)
      ? paper.pdf.pages : null;
    for (let i = 0; i < front.extraAnchors.length; i++) {
      const norm = normalizeAnchor(front.extraAnchors[i], 'extraAnchors[' + i + ']', maxPages);
      if (!norm) throw err(422, 'extraAnchors[' + i + '] 不能为空');
      extraAnchors.push(norm);
    }
  }
  function normQuoteKey(q) {
    return typeof q === 'string' ? q.replace(/\s+/g, ' ').trim() : '';
  }
  const seenAnchorKeys = new Map();
  if (anchor) seenAnchorKeys.set(anchor.page + '\u0000' + normQuoteKey(anchor.quote), -1);
  for (let i = 0; i < extraAnchors.length; i++) {
    const key = extraAnchors[i].page + '\u0000' + normQuoteKey(extraAnchors[i].quote);
    if (seenAnchorKeys.has(key)) {
      const prev = seenAnchorKeys.get(key);
      if (prev === -1)
        throw err(422, 'extraAnchors 第 ' + (i + 1) + ' 项与主锚点重复（同页且规范化 quote 相同）');
      throw err(422, 'extraAnchors 第 ' + (i + 1) + ' 项与第 ' + (prev + 1) + ' 项重复（同页且规范化 quote 相同）');
    }
    seenAnchorKeys.set(key, i);
  }
  let summary = '';
  if (front.summary != null) {
    if (typeof front.summary !== 'string') throw err(422, 'note.summary 必须是字符串');
    if ([...front.summary.trim()].length > NOTE_SUMMARY_MAX)
      throw err(422, 'note.summary 超过 ' + NOTE_SUMMARY_MAX + ' 字符');
    summary = front.summary;
  }
  let color = '';
  if (front.color != null && front.color !== '') {
    if (typeof front.color !== 'string') throw err(422, 'note.color 非法');
    color = front.color.trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(color)) throw err(422, 'note.color 必须是 #rrggbb 格式');
  }
  if (front.tags != null && !Array.isArray(front.tags)) throw err(422, 'note.tags 必须是数组');
  let contextTaskId = null;
  if (front.contextTaskId != null) {
    contextTaskId = Number(front.contextTaskId);
    if (!Number.isFinite(contextTaskId)) throw err(422, 'note.contextTaskId 非法');
  }
  if (typeof front.createdAt !== 'string' || !front.createdAt || Number.isNaN(Date.parse(front.createdAt)))
    throw err(422, 'note.createdAt 缺失或非法');
  if (typeof front.updatedAt !== 'string' || !front.updatedAt || Number.isNaN(Date.parse(front.updatedAt)))
    throw err(422, 'note.updatedAt 缺失或非法');
  if (front.deletedAt != null && (typeof front.deletedAt !== 'string' || Number.isNaN(Date.parse(front.deletedAt))))
    throw err(422, 'note.deletedAt 非法');
  if (front.stale != null && typeof front.stale !== 'boolean')
    throw err(422, 'note.stale 必须是布尔值');
  if (front.staleReason != null) {
    if (typeof front.staleReason !== 'string')
      throw err(422, 'note.staleReason 必须是字符串');
    if ([...front.staleReason].length > 200)
      throw err(422, 'note.staleReason 超过 200 字符');
  }
  if (typeof body !== 'string' || !body.trim()) throw err(422, '笔记正文为空');
  /* 全局约定：Markdown 文件 LF，读取兼容 CRLF；先规范化正文再算 hash/写盘 */
  body = body.replace(/\r\n?/g, '\n');
  function normStaleReason(v) {
    const s = (typeof v === 'string' && v.trim()) ? v : '锚点待人工核对';
    return [...s].slice(0, 200).join('');
  }
  const outFront = {
    schema: 'paper-note/1',
    id: front.id,
    paper: paper.id,
    pdfId: front.pdfId == null ? null : String(front.pdfId),
    type: front.type,
    anchor,
    extraAnchors,
    summary,
    color,
    tags: normalizeTags(front.tags),
    contextTaskId,
    createdAt: front.createdAt,
    updatedAt: front.updatedAt,
    deletedAt: front.deletedAt || null,
    /* 仅 stale===true 时保留两键：非 stale 笔记的 front/noteHash 与旧版逐字节一致 */
    ...(front.stale === true
      ? { stale: true, staleReason: normStaleReason(front.staleReason) }
      : {}),
  };
  return { front: outFront, body };
}
function canonicalAnchor(a) {
  if (a == null) return null;
  return {
    page: a.page,
    ...(a.pageLabel != null ? { pageLabel: a.pageLabel } : {}),
    ...(a.rects != null ? { rects: a.rects } : {}),
    ...(a.quote != null ? { quote: a.quote } : {}),
    ...(a.section != null ? { section: a.section } : {}),
    ...(a.attachmentKey != null ? { attachmentKey: a.attachmentKey } : {}),
  };
}
function noteHash(front, body) {
  const extras = Array.isArray(front.extraAnchors) ? front.extraAnchors : [];
  const canonical = JSON.stringify({
    schema: front.schema,
    id: front.id,
    paper: front.paper,
    pdfId: front.pdfId == null ? null : front.pdfId,
    type: front.type,
    anchor: canonicalAnchor(front.anchor),
    ...(extras.length ? { extraAnchors: extras.map(canonicalAnchor) } : {}),
    tags: front.tags || [],
    ...(typeof front.summary === 'string' && front.summary !== '' ? { summary: front.summary } : {}),
    ...(typeof front.color === 'string' && front.color !== '' ? { color: front.color } : {}),
    contextTaskId: front.contextTaskId == null ? null : front.contextTaskId,
    createdAt: front.createdAt,
    updatedAt: front.updatedAt,
    deletedAt: front.deletedAt == null ? null : front.deletedAt,
    ...(front.stale === true
      ? { stale: true, staleReason: front.staleReason || '锚点待人工核对' }
      : {}),
  });
  return 'sha256:' + sha256(Buffer.from(canonical + '\n' + body, 'utf8'));
}
function loadNoteFile(file) {
  return parseFrontMatter(readText(file));
}
function writeNote(paper, front, body) {
  const text = serializeNote(front, body);
  if (Buffer.byteLength(text, 'utf8') > NOTE_MAX_BYTES)
    throw err(413, '笔记超过 512KB 上限', { code: 'note_too_large' });
  assertInside(notesDir(paper.id));
  ensureDir(notesDir(paper.id));
  atomicWrite(noteFile(paper.id, front.id), text);
}
function noteView(paper, front, body) {
  return Object.assign({}, front, {
    color: typeof front.color === 'string' ? front.color : '',
    body,
    contentHash: noteHash(front, body),
    paper: paper.id,
  });
}

/* ================= 笔记 CRUD ================= */
function listNotesOf(p, opts) {
  const includeDeleted = !!(opts && opts.includeDeleted);
  const out = [];
  function scan(dir, isTrash) {
    if (!fs.existsSync(dir)) return;
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { throw fsErr(e, '笔记读取'); }
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const file = path.join(dir, name);
      let parsed;
      try { parsed = loadNoteFile(file); } catch (e) { continue; }
      try {
        const n = normalizeNote(parsed.front, parsed.body, p, { allowLegacySummary: true });
        if (!includeDeleted && n.front.deletedAt) continue;
        if (isTrash && !n.front.deletedAt) continue;
        out.push(noteView(p, n.front, n.body));
      } catch (e) { /* 坏文件跳过；完整性检查会报告 */ }
    }
  }
  scan(notesDir(p.id), false);
  if (includeDeleted) scan(path.join(root(), '_trash', p.id), true);
  out.sort(function (a, b) {
    const pa = a.anchor && a.anchor.page || 0, pb = b.anchor && b.anchor.page || 0;
    if (pa !== pb) return pa - pb;
    const ya = a.anchor && a.anchor.rects && a.anchor.rects[0] ? a.anchor.rects[0][1] : 0;
    const yb = b.anchor && b.anchor.rects && b.anchor.rects[0] ? b.anchor.rects[0][1] : 0;
    if (ya !== yb) return ya - yb;
    return String(a.updatedAt).localeCompare(String(b.updatedAt));
  });
  return out;
}
export function listNotes(paperId, opts) {
  return listNotesOf(loadPaper(paperId), opts);
}

export function createNote(paperId, data) {
  return safeWrite('createNote', function () {
    const p = loadPaper(paperId);
    const d = data || {};
    const t = now();
    const type = d.type || (p.pdf ? 'anchored' : 'paper-summary');
    const front = {
      schema: 'paper-note/1',
      id: uuid('pn'),
      paper: p.id,
      /* paper-summary 与 concept 按契约 pdfId 必须为 null */
      pdfId: (type === 'paper-summary' || type === 'concept') ? null : (p.pdf ? p.pdf.id : null),
      type: type,
      anchor: d.anchor != null ? JSON.parse(JSON.stringify(d.anchor)) : null,
      extraAnchors: d.extraAnchors === undefined ? [] : d.extraAnchors,
      summary: d.summary === undefined ? '' : d.summary,
      color: d.color === undefined || d.color === null ? '' : d.color,
      tags: Array.isArray(d.tags) ? d.tags.map(String) : [],
      contextTaskId: d.contextTaskId != null ? Number(d.contextTaskId) : null,
      createdAt: t,
      updatedAt: t,
      deletedAt: null,
    };
    const body = d.body == null ? '' : String(d.body);
    const n = normalizeNote(front, body, p, { creating: true });
    writeNote(p, n.front, n.body);
    const h = noteHash(n.front, n.body);
    audit('create', { paper: p.id, note: n.front.id, actor: d.actor || 'user', afterHash: h });
    return noteView(p, n.front, n.body);
  });
}

function findNoteFile(noteId) {
  safeId(noteId);
  const dir = papersDir();
  if (!fs.existsSync(dir)) throw err(404, 'note not found');
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { throw fsErr(e, '笔记读取'); }
  for (const paperName of names) {
    const file = path.join(dir, paperName, 'notes', noteId + '.md');
    if (fs.existsSync(file)) {
      assertInside(file);
      return { paperId: paperName, file };
    }
  }
  throw err(404, 'note not found: ' + noteId);
}

export function getNote(noteId) {
  const hit = findNoteFile(noteId);
  const p = loadPaper(hit.paperId);
  const parsed = loadNoteFile(hit.file);
  const n = normalizeNote(parsed.front, parsed.body, p, { allowLegacySummary: true });
  if (n.front.deletedAt) throw err(404, 'note not found: ' + noteId);
  return noteView(p, n.front, n.body);
}

export function updateNote(noteId, patch, base, opts) {
  return safeWrite('updateNote', function () {
    const hit = findNoteFile(noteId);
    const p = loadPaper(hit.paperId);
    const parsed = loadNoteFile(hit.file);
    const n = normalizeNote(parsed.front, parsed.body, p, { allowLegacySummary: true });
    const beforeHash = noteHash(n.front, n.body);
    assertBase({ updatedAt: n.front.updatedAt, contentHash: beforeHash }, base, '笔记', 'both');
    const q = patch || {};
    if (q.body != null) {
      if (typeof q.body !== 'string') throw err(422, 'body 必须是字符串');
      n.body = q.body;
    }
    if (q.anchor !== undefined) n.front.anchor = q.anchor == null ? null : JSON.parse(JSON.stringify(q.anchor));
    if (q.extraAnchors !== undefined) {
      n.front.extraAnchors = q.extraAnchors == null ? [] : q.extraAnchors;
    }
    if (q.summary !== undefined) {
      n.front.summary = q.summary == null ? '' : q.summary;
    }
    if (q.color !== undefined) {
      n.front.color = q.color == null ? '' : q.color;
    }
    if (q.tags !== undefined) {
      /* 数据契约 note.tags 是 string[]：非数组或元素不是字符串都按非法字段 422（不静默清空/转字符串） */
      if (!Array.isArray(q.tags) || q.tags.some(function (t) { return typeof t !== 'string'; }))
        throw err(422, 'note.tags 必须是字符串数组');
      n.front.tags = q.tags.slice();
    }
    if (q.stale !== undefined) {
      if (q.stale !== null && typeof q.stale !== 'boolean')
        throw err(422, 'note.stale 必须是布尔值');
      if (q.stale === true) n.front.stale = true;
      else { delete n.front.stale; delete n.front.staleReason; }
    }
    if (q.staleReason !== undefined) {
      if (q.staleReason !== null && typeof q.staleReason !== 'string')
        throw err(422, 'note.staleReason 必须是字符串');
      if (q.staleReason != null && [...q.staleReason].length > 200)
        throw err(422, 'note.staleReason 超过 200 字符');
      if (q.staleReason == null) delete n.front.staleReason;
      else n.front.staleReason = q.staleReason;
    }
    n.front.updatedAt = nextIso(n.front.updatedAt);
    const n2 = normalizeNote(n.front, n.body, p, { allowLegacySummary: true });
    writeNote(p, n2.front, n2.body);
    audit('update', {
      paper: p.id,
      note: noteId,
      actor: (opts && opts.actor) || (patch && patch.actor) || 'user',
      beforeHash,
      afterHash: noteHash(n2.front, n2.body),
    });
    return noteView(p, n2.front, n2.body);
  });
}

export function deleteNote(noteId, base, opts) {
  return safeWrite('deleteNote', function () {
    const hit = findNoteFile(noteId);
    const p = loadPaper(hit.paperId);
    const parsed = loadNoteFile(hit.file);
    const n = normalizeNote(parsed.front, parsed.body, p, { allowLegacySummary: true });
    const beforeHash = noteHash(n.front, n.body);
    assertBase({ updatedAt: n.front.updatedAt, contentHash: beforeHash }, base, '笔记', 'updatedAt');
    const t = now();
    n.front.deletedAt = t;
    n.front.updatedAt = nextIso(n.front.updatedAt);
    const n2 = normalizeNote(n.front, n.body, p, { allowLegacySummary: true });
    const trashDir = path.join(root(), '_trash', p.id);
    ensureDir(trashDir);
    const trashFile = path.join(trashDir, noteId + '.md');
    atomicWrite(trashFile, serializeNote(n2.front, n2.body));
    try { fs.unlinkSync(hit.file); } catch (e) { try { fs.unlinkSync(trashFile); } catch (_) {} throw fsErr(e, '删除笔记'); }
    audit('delete', {
      paper: p.id,
      note: noteId,
      actor: (opts && opts.actor) || (base && base.actor) || 'user',
      beforeHash,
      afterHash: noteHash(n2.front, n2.body),
    });
    return noteView(p, n2.front, n2.body);
  });
}

export function restoreNote(noteId, opts) {
  return safeWrite('restoreNote', function () {
    safeId(noteId);
    const dir = path.join(root(), '_trash');
    if (!fs.existsSync(dir)) throw err(404, 'note not found');
    let paperNames;
    try { paperNames = fs.readdirSync(dir); }
    catch (e) { throw fsErr(e, '_trash 读取'); }
    for (const paperName of paperNames) {
      const trashPaperFile = path.join(dir, paperName, 'paper.json');
      const file = path.join(dir, paperName, noteId + '.md');
      const movedFile = path.join(dir, paperName, 'notes', noteId + '.md');
      if (!fs.existsSync(file) && !fs.existsSync(movedFile)) continue;
      if (!fs.existsSync(paperFile(paperName))) {
        if (fs.existsSync(trashPaperFile))
          throw err(409, '所属论文已删除，请先恢复论文', { code: 'paper_deleted' });
        throw err(404, 'paper not found: ' + paperName);
      }
      if (!fs.existsSync(file))
        throw err(404, 'note not found: ' + noteId);
      const p = loadPaper(paperName);
      const parsed = loadNoteFile(file);
      const n = normalizeNote(parsed.front, parsed.body, p, { allowLegacySummary: true });
      const dest = noteFile(p.id, noteId);
      if (fs.existsSync(dest)) throw err(409, '笔记已存在：' + noteId);
      const beforeHash = noteHash(n.front, n.body);
      n.front.deletedAt = null;
      n.front.updatedAt = nextIso(n.front.updatedAt);
      const n2 = normalizeNote(n.front, n.body, p, { allowLegacySummary: true });
      writeNote(p, n2.front, n2.body);
      try { fs.unlinkSync(file); } catch (_) {}
      try { fs.rmdirSync(path.dirname(file)); } catch (_) {}
      audit('restore', {
        paper: p.id,
        note: noteId,
        actor: (opts && opts.actor) || 'user',
        beforeHash,
        afterHash: noteHash(n2.front, n2.body),
      });
      return noteView(p, n2.front, n2.body);
    }
    throw err(404, 'note not found: ' + noteId);
  });
}

/* ================= 布局 ================= */
/* 还没有 layout.json 时的默认布局返回稳定基准时间：客户端超时后用 GET 对账时，
   不会把「每次 GET 都新生成的 now()」误判成服务端已经被别的窗口改过。 */
const DEFAULT_LAYOUT_UPDATED_AT = '1970-01-01T00:00:00.000Z';
function defaultLayout(paperId) {
  return {
    schema: 'paper-layout/1',
    paper: paperId,
    canvas: { x: 0, y: 0, zoom: 1 },
    notes: {},
    updatedAt: DEFAULT_LAYOUT_UPDATED_AT,
  };
}
function normalizeLayoutNotes(notes) {
  if (!notes || typeof notes !== 'object' || Array.isArray(notes)) throw err(422, 'layout.notes 非法');
  const ids = Object.keys(notes);
  if (ids.length > LAYOUT_NOTES_MAX)
    throw err(422, 'layout.notes 条目超过上限 ' + LAYOUT_NOTES_MAX, { code: 'layout_too_many_notes' });
  const out = {};
  for (const id of ids) {
    /* `__proto__` 会命中对象原型而不是自有属性；必须拒绝，不能静默丢条目 */
    if (id === '__proto__' || !SAFE_ID_RE.test(id)) throw err(422, 'layout.notes 含非法条目');
    const st = notes[id];
    if (!st || typeof st !== 'object' || Array.isArray(st)) throw err(422, 'layout.notes 条目非法');
    for (const k of ['x', 'y', 'w', 'h', 'z']) {
      if (!Object.prototype.hasOwnProperty.call(st, k))
        throw err(422, 'layout.notes 条目缺字段：' + k);
    }
    for (const k of ['x', 'y', 'w', 'h', 'z']) {
      if (typeof st[k] !== 'number' || !Number.isFinite(st[k]))
        throw err(422, 'layout.notes 条目 ' + k + ' 非法', { code: 'layout_out_of_range' });
    }
    if (st.x < LAYOUT_COORD_MIN || st.x > LAYOUT_COORD_MAX ||
        st.y < LAYOUT_COORD_MIN || st.y > LAYOUT_COORD_MAX)
      throw err(422, 'layout.notes 条目坐标越界', { code: 'layout_out_of_range' });
    if (st.w < LAYOUT_SIZE_MIN || st.w > LAYOUT_SIZE_MAX ||
        st.h < LAYOUT_SIZE_MIN || st.h > LAYOUT_SIZE_MAX)
      throw err(422, 'layout.notes 条目尺寸越界', { code: 'layout_out_of_range' });
    if (st.z < LAYOUT_Z_MIN || st.z > LAYOUT_Z_MAX)
      throw err(422, 'layout.notes 条目层级越界', { code: 'layout_out_of_range' });
    if (typeof st.open !== 'boolean') throw err(422, 'layout.notes 条目 open 必须是布尔值');
    out[id] = { x: st.x, y: st.y, w: st.w, h: st.h, z: st.z, open: st.open };
  }
  return out;
}
function normalizeLayout(l, paperId) {
  if (!l || typeof l !== 'object' || l.schema !== 'paper-layout/1' || l.paper !== paperId)
    throw err(422, 'layout 结构不合法');
  if (!l.canvas || typeof l.canvas !== 'object' || Array.isArray(l.canvas))
    throw err(422, 'layout.canvas 非法');
  if (typeof l.canvas.x !== 'number' || !Number.isFinite(l.canvas.x) ||
      typeof l.canvas.y !== 'number' || !Number.isFinite(l.canvas.y))
    throw err(422, 'layout.canvas 坐标非法', { code: 'layout_out_of_range' });
  if (typeof l.canvas.zoom !== 'number' || !Number.isFinite(l.canvas.zoom) ||
      l.canvas.zoom < LAYOUT_ZOOM_MIN || l.canvas.zoom > LAYOUT_ZOOM_MAX)
    throw err(422, 'layout.canvas 缩放越界', { code: 'layout_out_of_range' });
  normalizeLayoutNotes(l.notes);
  if (typeof l.updatedAt !== 'string' || !l.updatedAt || Number.isNaN(Date.parse(l.updatedAt)))
    throw err(422, 'layout.updatedAt 非法');
  return l;
}
function readLayoutOf(p) {
  const file = layoutFile(p.id);
  let exists = false;
  try { exists = fs.existsSync(file); }
  catch (e) { return { layout: defaultLayout(p.id), corrupt: true }; }
  if (!exists) return { layout: defaultLayout(p.id), corrupt: false };
  try {
    return { layout: normalizeLayout(readJson(file), p.id), corrupt: false };
  } catch (e) {
    /* X-06：布局损坏时回退默认布局，不覆盖原文件 */
    return { layout: defaultLayout(p.id), corrupt: true };
  }
}
export function readLayout(paperId) {
  return readLayoutOf(loadPaper(paperId));
}
export function getLayout(paperId) { return readLayout(paperId).layout; }
export function saveLayout(paperId, layout, base, opts) {
  return safeWrite('saveLayout', function () {
    const p = loadPaper(paperId);
    const file = layoutFile(p.id);
    const baseObj = baseOf(base);
    if (!baseObj.updatedAt)
      throw err(400, '布局保存缺少 baseUpdatedAt（或 updatedAt）', { code: 'missing_base_updated_at' });
    let current = null;
    if (fs.existsSync(file)) {
      try {
        current = normalizeLayout(readJson(file), p.id);
      } catch (e) {
        throw err(422, 'layout.json 已损坏；不覆盖原文件：' + e.message, { code: 'layout_corrupt' });
      }
    }
    /* 文件不存在 = 默认布局（updatedAt 基准 1970）；baseUpdatedAt 不匹配同样 409 */
    assertBase({ updatedAt: current ? current.updatedAt : DEFAULT_LAYOUT_UPDATED_AT }, base, '布局', 'updatedAt');
    const input = layout || {};
    if (!input.canvas || typeof input.canvas !== 'object' || Array.isArray(input.canvas))
      throw err(422, 'layout.canvas 非法');
    if (typeof input.canvas.x !== 'number' || !Number.isFinite(input.canvas.x) ||
        typeof input.canvas.y !== 'number' || !Number.isFinite(input.canvas.y))
      throw err(422, 'layout.canvas 坐标非法', { code: 'layout_out_of_range' });
    if (typeof input.canvas.zoom !== 'number' || !Number.isFinite(input.canvas.zoom) ||
        input.canvas.zoom < LAYOUT_ZOOM_MIN || input.canvas.zoom > LAYOUT_ZOOM_MAX)
      throw err(422, 'layout.canvas 缩放越界', { code: 'layout_out_of_range' });
    const notes = normalizeLayoutNotes(input.notes);
    const prev = current ? current.updatedAt : DEFAULT_LAYOUT_UPDATED_AT;
    const l = {
      schema: 'paper-layout/1',
      paper: p.id,
      canvas: { x: input.canvas.x, y: input.canvas.y, zoom: input.canvas.zoom },
      notes,
      updatedAt: nextIso(prev),
    };
    normalizeLayout(l, p.id);
    assertInside(paperDir(p.id));
    ensureDir(paperDir(p.id));
    atomicWrite(file, JSON.stringify(l, null, 2) + '\n');
    audit('layout', {
      paper: p.id,
      actor: (opts && opts.actor) || (base && base.actor) || 'user',
      ...(current ? { beforeHash: hashText(JSON.stringify(current)) } : {}),
      afterHash: hashText(JSON.stringify(l)),
    });
    return l;
  });
}
/* X-06/X-07：损坏文件先复制进 _quarantine，再写回默认内容。复制失败不写默认内容。 */
function quarantineResetFile(file, paperId, basename, defaultObj, opts) {
  const qdir = path.join(root(), '_quarantine');
  const dest = path.join(qdir, paperId + '__' + basename);
  try {
    ensureDir(qdir);
    fs.copyFileSync(file, dest);
  } catch (e) {
    throw (e && e.status) ? e : fsErr(e, '隔离副本写入');
  }
  audit('quarantine', { paper: paperId, actor: (opts && opts.actor) || 'user' });
  assertInside(paperDir(paperId));
  ensureDir(paperDir(paperId));
  atomicWrite(file, JSON.stringify(defaultObj, null, 2) + '\n');
}
export function resetLayout(paperId, opts) {
  return safeWrite('resetLayout', function () {
    const p = loadPaper(paperId);
    const file = layoutFile(p.id);
    if (!fs.existsSync(file))
      throw err(409, 'layout.json 不存在或未损坏，无需重置', { code: 'layout_not_corrupt' });
    let corrupt = false;
    try {
      normalizeLayout(readJson(file), p.id);
    } catch (e) {
      corrupt = true;
    }
    if (!corrupt)
      throw err(409, 'layout.json 未损坏，无需重置', { code: 'layout_not_corrupt' });
    const fresh = defaultLayout(p.id);
    quarantineResetFile(file, p.id, 'layout.json', fresh, opts);
    return fresh;
  });
}

/* ================= 关系（links.json，DP-07） ================= */
const DEFAULT_LINKS_UPDATED_AT = '1970-01-01T00:00:00.000Z';
const LINK_TOP_KEYS = ['schema', 'paper', 'links', 'updatedAt'];
const LINK_ITEM_KEYS = ['id', 'from', 'to', 'type', 'label', 'createdAt', 'updatedAt'];
function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function hasExactKeys(obj, keys) {
  const got = Object.keys(obj);
  if (got.length !== keys.length) return false;
  for (const k of keys) if (!Object.prototype.hasOwnProperty.call(obj, k)) return false;
  return true;
}
function defaultLinks(paperId) {
  return {
    schema: 'paper-links/1',
    paper: paperId,
    links: [],
    updatedAt: DEFAULT_LINKS_UPDATED_AT,
  };
}
/* 端点存在性：只 readdir 列文件名，不读正文（live = notes/ 下的 .md 名，trash = _trash 下软删名）。
   exists(id) = live ∪ trash（旧 active ∪ deleted 恒等于二者并集）。
   isActive(id) 懒判定：不在 live（含仅存于 _trash）→ false；命中 opts.knownActiveIds（调用方刚
   解析过的未删笔记）→ true；其余才按需读 front matter，deletedAt 非空 → false，解析抛错 → true
   （损坏笔记仍按文件名保留为 active 端点，避免一个坏笔记把合法 links.json 连带判成损坏，
   X-07/X-19 各管各的）；结果按 id 记忆化。 */
function noteIdSets(paperId, opts) {
  const live = new Set();
  const trash = new Set();
  function scanTrash(dir) {
    let names;
    try { names = fs.readdirSync(dir); } catch (e) { return; }
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const id = name.slice(0, -3);
      if (NOTE_ID_RE.test(id)) trash.add(id);
    }
  }
  {
    const dir = notesDir(paperId);
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { names = []; }
    for (const name of names) {
      if (!name.endsWith('.md')) continue;
      const id = name.slice(0, -3);
      if (NOTE_ID_RE.test(id)) live.add(id);
    }
  }
  scanTrash(path.join(root(), '_trash', paperId));
  scanTrash(path.join(root(), '_trash', paperId, 'notes'));
  const knownActive = opts && opts.knownActiveIds instanceof Set ? opts.knownActiveIds : null;
  const activeMemo = new Map();
  function exists(id) { return live.has(id) || trash.has(id); }
  function isActive(id) {
    if (!live.has(id)) return false;
    if (activeMemo.has(id)) return activeMemo.get(id);
    let active = true;
    if (!knownActive || !knownActive.has(id)) {
      let isDeleted = false;
      try {
        const parsed = loadNoteFile(path.join(notesDir(paperId), id + '.md'));
        const front = parsed && parsed.front;
        if (front && typeof front === 'object' && front.deletedAt != null && front.deletedAt !== '')
          isDeleted = true;
      } catch (e) {
        /* 损坏笔记按文件名保留为 active 端点，不因坏文件把合法 links.json 判成损坏 */
      }
      active = !isDeleted;
    }
    activeMemo.set(id, active);
    return active;
  }
  return { exists, isActive };
}
function unknownLinkEndpoint(doc, sets) {
  for (const l of doc.links) {
    if (!sets.exists(l.from)) return l.from;
    if (!sets.exists(l.to)) return l.to;
  }
  return null;
}
/* 读取/写入共用的整份严格校验：任何一条不合法都拒绝（X-07），不跳过坏条目。 */
export function normalizeLinks(raw, paperId) {
  if (!isPlainObject(raw) || !hasExactKeys(raw, LINK_TOP_KEYS))
    throw err(422, 'links 顶层结构不合法');
  if (raw.schema !== 'paper-links/1') throw err(422, 'links.schema 必须是 paper-links/1');
  if (raw.paper !== paperId) throw err(422, 'links.paper 与论文不一致');
  if (typeof raw.updatedAt !== 'string' || !raw.updatedAt || Number.isNaN(Date.parse(raw.updatedAt)))
    throw err(422, 'links.updatedAt 非法');
  if (!Array.isArray(raw.links)) throw err(422, 'links.links 必须是数组');
  if (raw.links.length > LINKS_MAX)
    throw err(422, '关系数量超过上限 ' + LINKS_MAX, { code: 'link_limit_exceeded' });
  const ids = new Set();
  const triples = new Set();
  const links = [];
  for (const item of raw.links) {
    if (!isPlainObject(item) || !hasExactKeys(item, LINK_ITEM_KEYS))
      throw err(422, '关系条目结构不合法');
    if (typeof item.id !== 'string' || !LINK_ID_RE.test(item.id))
      throw err(422, '关系 id 非法');
    if (ids.has(item.id)) throw err(422, '关系 id 重复：' + item.id);
    ids.add(item.id);
    if (typeof item.from !== 'string' || !NOTE_ID_RE.test(item.from) ||
        typeof item.to !== 'string' || !NOTE_ID_RE.test(item.to))
      throw err(422, '关系端点非法', { code: 'link_endpoint_missing' });
    if (item.from === item.to)
      throw err(422, '关系不能指向自己', { code: 'link_self_loop' });
    if (typeof item.type !== 'string' || !LINK_TYPES.has(item.type))
      throw err(422, '关系类型非法', { code: 'link_type_invalid' });
    if (typeof item.label !== 'string') throw err(422, '关系标签必须是字符串');
    if ([...item.label].length > LINK_LABEL_MAX)
      throw err(422, '关系标签超过 ' + LINK_LABEL_MAX + ' 字符', { code: 'link_label_too_long' });
    if (typeof item.createdAt !== 'string' || !item.createdAt || Number.isNaN(Date.parse(item.createdAt)) ||
        typeof item.updatedAt !== 'string' || !item.updatedAt || Number.isNaN(Date.parse(item.updatedAt)))
      throw err(422, '关系时间戳非法');
    const triple = item.from + '\u0000' + item.to + '\u0000' + item.type;
    if (triples.has(triple))
      throw err(422, '关系重复', { code: 'link_duplicate' });
    triples.add(triple);
    links.push({
      id: item.id,
      from: item.from,
      to: item.to,
      type: item.type,
      label: item.label,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
  }
  return { schema: 'paper-links/1', paper: paperId, links, updatedAt: raw.updatedAt };
}

function getLinksOf(p, knownActiveIds) {
  const missing = function () {
    return { links: [], updatedAt: DEFAULT_LINKS_UPDATED_AT, dangling: [], corrupt: true };
  };
  try {
    const file = linksFile(p.id);
    if (!fs.existsSync(file))
      return { links: [], updatedAt: DEFAULT_LINKS_UPDATED_AT, dangling: [], corrupt: false };
    const rawText = fs.readFileSync(file, 'utf8');
    const doc = normalizeLinks(JSON.parse(rawText), p.id);
    const sets = noteIdSets(p.id, knownActiveIds ? { knownActiveIds } : undefined);
    if (unknownLinkEndpoint(doc, sets)) return missing();
    const dangling = doc.links
      .filter(function (l) { return !sets.isActive(l.from) || !sets.isActive(l.to); })
      .map(function (l) { return l.id; });
    return { links: doc.links, updatedAt: doc.updatedAt, dangling, corrupt: false };
  } catch (e) {
    /* X-07：解析/校验/底层读取失败一律回空图并带 corrupt，不覆盖原文件 */
    return missing();
  }
}
export function getLinks(paperId) {
  return getLinksOf(loadPaper(paperId));
}
/* GET /papers/:id 一次 bundle 只 loadPaper 一次（原来是 getPaper+listNotes+readLayout+getLinks 各一次） */
export function getPaperBundle(paperId) {
  const p = loadPaper(paperId);
  const notes = listNotesOf(p);
  const layoutState = readLayoutOf(p);
  /* listNotesOf 返回的笔记都已解析且未软删：作为 knownActiveIds 免去 getLinksOf 对端点笔记的二次读盘 */
  const linksState = getLinksOf(p, new Set(notes.map(function (n) { return n.id; })));
  return {
    paper: publicPaper(p),
    notes,
    layout: layoutState.layout,
    layoutCorrupt: layoutState.corrupt,
    links: linksState.links,
    linksUpdatedAt: linksState.updatedAt,
    linksCorrupt: linksState.corrupt,
    danglingLinkIds: linksState.dangling,
  };
}

function resolveLink(linkId, paperId) {
  safeId(linkId);
  if (paperId != null && paperId !== '') {
    /* 快路径：客户端已知所属论文时只校验该篇；任何损坏/失败零写入并按原口径报错 */
    safeId(paperId);
    const pdir = paperDir(paperId);
    const file = linksFile(paperId);
    if (!fs.existsSync(file)) throw err(404, 'link not found: ' + linkId);
    let p = null;
    let doc = null;
    let reason = '';
    try {
      if (!fs.existsSync(path.join(pdir, 'paper.json'))) throw err(422, 'paper.json 缺失');
      p = loadPaper(paperId);
      let raw;
      try { raw = fs.readFileSync(file, 'utf8'); }
      catch (e) { throw err(422, 'links.json 读取失败'); }
      doc = normalizeLinks(JSON.parse(raw), p.id);
      const sets = noteIdSets(p.id);
      const badEndpoint = unknownLinkEndpoint(doc, sets);
      if (badEndpoint) throw err(422, 'links.json 端点不存在：' + badEndpoint);
    } catch (e) {
      doc = null;
      reason = (e && e.message) || String(e);
    }
    if (!doc) throw err(422, 'links.json 已损坏；不覆盖原文件：' + reason, { code: 'links_corrupt' });
    const index = doc.links.findIndex(function (l) { return l.id === linkId; });
    if (index >= 0) return { paper: p, paperId: p.id, file, doc, index, link: doc.links[index] };
    throw err(404, 'link not found: ' + linkId);
  }
  const dir = papersDir();
  if (!fs.existsSync(dir)) throw err(404, 'link not found: ' + linkId);
  let names;
  try { names = fs.readdirSync(dir); }
  catch (e) { throw fsErr(e, '关系读取'); }
  let corruptReason = null;
  for (const paperName of names) {
    const pdir = path.join(dir, paperName);
    const file = path.join(pdir, 'links.json');
    let raw;
    let exists = false;
    try {
      exists = fs.existsSync(file);
      if (!exists) continue;
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (exists && corruptReason === null) corruptReason = 'links.json 读取失败';
      continue;
    }
    let doc = null;
    let reason = '';
    try {
      if (!fs.existsSync(path.join(pdir, 'paper.json'))) throw err(422, 'paper.json 缺失');
      const p = loadPaper(paperName);
      doc = normalizeLinks(JSON.parse(raw), p.id);
      const sets = noteIdSets(p.id);
      const badEndpoint = unknownLinkEndpoint(doc, sets);
      if (badEndpoint) throw err(422, 'links.json 端点不存在：' + badEndpoint);
    } catch (e) {
      doc = null;
      reason = (e && e.message) || String(e);
      if (corruptReason === null) corruptReason = reason;
    }
    if (!doc) continue;
    const index = doc.links.findIndex(function (l) { return l.id === linkId; });
    if (index >= 0) {
      const paper = loadPaper(paperName);
      return { paper, paperId: paper.id, file, doc, index, link: doc.links[index] };
    }
  }
  /* X-07：损坏文件不按原文是否含目标 id 判断——扫描中任何损坏的 links.json 都拒绝写入 */
  if (corruptReason !== null)
    throw err(422, 'links.json 已损坏；不覆盖原文件：' + corruptReason, { code: 'links_corrupt' });
  throw err(404, 'link not found: ' + linkId);
}

export function createLink(paperId, input, opts) {
  return safeWrite('createLink', function () {
    const p = loadPaper(paperId);
    const file = linksFile(p.id);
    let current = null;
    let sets = null;
    if (fs.existsSync(file)) {
      let rawText;
      try { rawText = fs.readFileSync(file, 'utf8'); }
      catch (e) {
        throw err(422, 'links.json 已损坏；不覆盖原文件：' + e.message, { code: 'links_corrupt' });
      }
      try {
        current = normalizeLinks(JSON.parse(rawText), p.id);
      } catch (e) {
        throw err(422, 'links.json 已损坏；不覆盖原文件：' + e.message, { code: 'links_corrupt' });
      }
      sets = noteIdSets(p.id);
      const badEndpoint = unknownLinkEndpoint(current, sets);
      if (badEndpoint)
        throw err(422, 'links.json 已损坏；不覆盖原文件：端点不存在：' + badEndpoint, { code: 'links_corrupt' });
    }
    if (!isPlainObject(input)) throw err(422, '关系请求体必须是对象');
    for (const k of Object.keys(input)) {
      if (k !== 'from' && k !== 'to' && k !== 'type' && k !== 'label')
        throw err(422, '关系请求含未知字段：' + k);
    }
    if (input.from === undefined || input.to === undefined || input.type === undefined)
      throw err(400, '缺少 from / to / type');
    let rawLabel = '';
    if (input.label !== undefined) {
      if (typeof input.label !== 'string') throw err(422, 'label 必须是字符串');
      rawLabel = input.label;
    }
    const label = rawLabel.trim();
    if ([...label].length > LINK_LABEL_MAX)
      throw err(422, '关系标签超过 ' + LINK_LABEL_MAX + ' 字符', { code: 'link_label_too_long' });
    if (typeof input.type !== 'string' || !LINK_TYPES.has(input.type))
      throw err(422, '关系类型非法', { code: 'link_type_invalid' });
    if (typeof input.from !== 'string' || !NOTE_ID_RE.test(input.from) ||
        typeof input.to !== 'string' || !NOTE_ID_RE.test(input.to))
      throw err(422, '关系端点格式非法', { code: 'link_endpoint_missing' });
    if (input.from === input.to)
      throw err(422, '关系不能指向自己', { code: 'link_self_loop' });
    if (!sets) sets = noteIdSets(p.id);
    if (!sets.isActive(input.from) || !sets.isActive(input.to))
      throw err(422, '关系端点不存在、已软删或不属于本论文', { code: 'link_endpoint_missing' });
    const existing = current ? current.links : [];
    if (existing.some(function (l) {
      return l.from === input.from && l.to === input.to && l.type === input.type;
    }))
      throw err(422, '关系已存在', { code: 'link_duplicate' });
    if (existing.length >= LINKS_MAX)
      throw err(422, '关系数量超过上限 ' + LINKS_MAX, { code: 'link_limit_exceeded' });
    const t = nextIso(current ? current.updatedAt : DEFAULT_LINKS_UPDATED_AT);
    const newLink = {
      id: uuid('l'),
      from: input.from,
      to: input.to,
      type: input.type,
      label,
      createdAt: t,
      updatedAt: t,
    };
    const doc = {
      schema: 'paper-links/1',
      paper: p.id,
      links: existing.concat([newLink]),
      updatedAt: t,
    };
    normalizeLinks(doc, p.id);
    const text = JSON.stringify(doc, null, 2) + '\n';
    if (Buffer.byteLength(text, 'utf8') > LINKS_MAX_BYTES)
      throw err(422, '关系文件超过 1MB 上限', { code: 'link_limit_exceeded' });
    assertInside(paperDir(p.id));
    ensureDir(paperDir(p.id));
    atomicWrite(file, text);
    audit('create', {
      paper: p.id,
      link: newLink.id,
      actor: (opts && opts.actor) || 'user',
      ...(current ? { beforeHash: hashText(JSON.stringify(current)) } : {}),
      afterHash: hashText(JSON.stringify(doc)),
    });
    return { link: newLink, updatedAt: doc.updatedAt };
  });
}

export function updateLink(linkId, patch, base, opts) {
  return safeWrite('updateLink', function () {
    const hit = resolveLink(linkId, opts && opts.paperId);
    const doc = hit.doc;
    const index = hit.index;
    const link = hit.link;
    assertBase({ updatedAt: doc.updatedAt }, base, '关系', 'updatedAt');
    if (!isPlainObject(patch)) throw err(422, '关系更新请求体必须是对象');
    for (const k of Object.keys(patch)) {
      if (k !== 'type' && k !== 'label' && k !== 'baseUpdatedAt' && k !== 'updatedAt')
        throw err(422, '关系更新含未知字段：' + k);
    }
    const hasType = patch.type !== undefined;
    const hasLabel = patch.label !== undefined;
    if (!hasType && !hasLabel)
      throw err(400, '缺少要修改的字段（type 或 label）');
    let newType = link.type;
    if (hasType) {
      if (typeof patch.type !== 'string' || !LINK_TYPES.has(patch.type))
        throw err(422, '关系类型非法', { code: 'link_type_invalid' });
      newType = patch.type;
    }
    let newLabel = link.label;
    if (hasLabel) {
      if (typeof patch.label !== 'string') throw err(422, 'label 必须是字符串');
      newLabel = patch.label.trim();
      if ([...newLabel].length > LINK_LABEL_MAX)
        throw err(422, '关系标签超过 ' + LINK_LABEL_MAX + ' 字符', { code: 'link_label_too_long' });
    }
    if (doc.links.some(function (l, i) {
      return i !== index && l.from === link.from && l.to === link.to && l.type === newType;
    }))
      throw err(422, '关系已存在', { code: 'link_duplicate' });
    const newUpdatedAt = nextIso(doc.updatedAt);
    const newLink = {
      id: link.id,
      from: link.from,
      to: link.to,
      type: newType,
      label: newLabel,
      createdAt: link.createdAt,
      updatedAt: newUpdatedAt,
    };
    const nextLinks = doc.links.slice();
    nextLinks[index] = newLink;
    const newDoc = {
      schema: 'paper-links/1',
      paper: doc.paper,
      links: nextLinks,
      updatedAt: newUpdatedAt,
    };
    normalizeLinks(newDoc, doc.paper);
    const text = JSON.stringify(newDoc, null, 2) + '\n';
    if (Buffer.byteLength(text, 'utf8') > LINKS_MAX_BYTES)
      throw err(422, '关系文件超过 1MB 上限', { code: 'link_limit_exceeded' });
    assertInside(paperDir(hit.paper.id));
    ensureDir(paperDir(hit.paper.id));
    atomicWrite(hit.file, text);
    audit('update', {
      paper: doc.paper,
      link: linkId,
      actor: (opts && opts.actor) || 'user',
      beforeHash: hashText(JSON.stringify(doc)),
      afterHash: hashText(JSON.stringify(newDoc)),
    });
    return { link: newLink, updatedAt: newUpdatedAt };
  });
}

export function deleteLink(linkId, base, opts) {
  return safeWrite('deleteLink', function () {
    const hit = resolveLink(linkId, opts && opts.paperId);
    const doc = hit.doc;
    const index = hit.index;
    assertBase({ updatedAt: doc.updatedAt }, base, '关系', 'updatedAt');
    const removed = hit.link;
    const newUpdatedAt = nextIso(doc.updatedAt);
    const nextLinks = doc.links.filter(function (_, i) { return i !== index; });
    const newDoc = {
      schema: 'paper-links/1',
      paper: doc.paper,
      links: nextLinks,
      updatedAt: newUpdatedAt,
    };
    normalizeLinks(newDoc, doc.paper);
    const text = JSON.stringify(newDoc, null, 2) + '\n';
    if (Buffer.byteLength(text, 'utf8') > LINKS_MAX_BYTES)
      throw err(422, '关系文件超过 1MB 上限', { code: 'link_limit_exceeded' });
    assertInside(paperDir(hit.paper.id));
    ensureDir(paperDir(hit.paper.id));
    atomicWrite(hit.file, text);
    audit('delete', {
      paper: doc.paper,
      link: linkId,
      actor: (opts && opts.actor) || 'user',
      beforeHash: hashText(JSON.stringify(doc)),
      afterHash: hashText(JSON.stringify(newDoc)),
    });
    return { deleted: true, link: removed, updatedAt: newUpdatedAt };
  });
}

export function resetLinks(paperId, opts) {
  return safeWrite('resetLinks', function () {
    const p = loadPaper(paperId);
    const file = linksFile(p.id);
    if (!fs.existsSync(file))
      throw err(409, 'links.json 不存在或未损坏，无需重置', { code: 'links_not_corrupt' });
    let corrupt = false;
    try {
      const rawText = fs.readFileSync(file, 'utf8');
      const doc = normalizeLinks(JSON.parse(rawText), p.id);
      const sets = noteIdSets(p.id);
      if (unknownLinkEndpoint(doc, sets)) corrupt = true;
    } catch (e) {
      corrupt = true;
    }
    if (!corrupt)
      throw err(409, 'links.json 未损坏，无需重置', { code: 'links_not_corrupt' });
    const fresh = defaultLinks(p.id);
    quarantineResetFile(file, p.id, 'links.json', fresh, opts);
    return { links: fresh.links, updatedAt: fresh.updatedAt };
  });
}

/* ================= 搜索 / 完整性 / 审计 ================= */
export function searchPapers(q) { return listPapers(q); }

function quarantineCopy(src, paperId, basename, report, readOnly) {
  if (readOnly) return;          /* READ_TOKEN 只读巡检：只报告，不写 _quarantine / _audit */
  try {
    const qdir = path.join(root(), '_quarantine');
    ensureDir(qdir);
    const dest = path.join(qdir, paperId + '__' + basename);
    fs.copyFileSync(src, dest);
    report.quarantined.push({ paper: paperId, file: basename, copy: path.basename(dest) });
    audit('quarantine', { paper: paperId, actor: 'system' });
  } catch (e) {
    report.bad.push({ paper: paperId, what: 'quarantine', error: fsReason(e) });
  }
}
function orphanNotesIn(pdir, paperName, report) {
  const ndir = path.join(pdir, 'notes');
  if (!fs.existsSync(ndir)) return;
  let names;
  try { names = fs.readdirSync(ndir); } catch (e) { return; }
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    report.orphans.push({ paper: paperName, note: name.slice(0, -3) });
  }
}

export function integrityCheck(opts) {
  /* safe 状态停止一切写入：巡检只报告，不写 _quarantine/_audit */
  const readOnly = !!(opts && opts.readOnly) || !!SAFE_STATE;
  const report = {
    papers: 0, notes: 0, layouts: 0, links: 0,
    orphans: [], bad: [], quarantined: [], danglingLinks: [], at: now(),
  };
  const dir = papersDir();
  if (!fs.existsSync(dir)) return report;
  let rootNames;
  try { rootNames = fs.readdirSync(dir); } catch (e) { throw fsErr(e, '完整性检查读取'); }
  for (const name of rootNames) {
    const pdir = path.join(dir, name);
    let isDir = false;
    try { isDir = fs.statSync(pdir).isDirectory(); } catch (e) {}
    if (!isDir) continue;
    const file = path.join(pdir, 'paper.json');
    if (!fs.existsSync(file)) {
      report.bad.push({ paper: name, what: 'paper', error: 'paper.json 缺失' });
      orphanNotesIn(pdir, name, report);
      continue;
    }
    let p;
    try {
      p = normalizePaper(readJson(file));
      if (p.id !== name) throw err(422, 'paper.id 与文件夹不一致');
    } catch (e) {
      report.bad.push({ paper: name, what: 'paper', error: e.message });
      quarantineCopy(file, name, 'paper.json', report, readOnly);
      orphanNotesIn(pdir, name, report);
      continue;
    }
    report.papers++;
    if (p.deletedAt) continue;   /* 兼容旧格式：已软删论文不再把保留的笔记报成孤儿 */
    const ndir = path.join(pdir, 'notes');
    if (fs.existsSync(ndir)) {
      let nfiles;
      try { nfiles = fs.readdirSync(ndir); }
      catch (e) { report.bad.push({ paper: p.id, what: 'notes', error: fsReason(e) }); continue; }
      for (const nfile of nfiles) {
        if (!nfile.endsWith('.md')) continue;
        const full = path.join(ndir, nfile);
        try {
          const parsed = loadNoteFile(full);
          const n = normalizeNote(parsed.front, parsed.body, p, { allowLegacySummary: true });
          if (n.front.id + '.md' !== nfile) throw err(422, '文件名与 note.id 不一致');
          if (!n.front.deletedAt) report.notes++;
        } catch (e) {
          report.bad.push({ paper: p.id, note: nfile.slice(0, -3), what: 'note', error: e.message });
          quarantineCopy(full, p.id, nfile, report, readOnly);
        }
      }
    }
    const lfile = path.join(pdir, 'layout.json');
    if (fs.existsSync(lfile)) {
      try {
        normalizeLayout(readJson(lfile), p.id);
        report.layouts++;
      } catch (e) {
        report.bad.push({ paper: p.id, what: 'layout', error: e.message });
        quarantineCopy(lfile, p.id, 'layout.json', report, readOnly);
      }
    }
    const kfile = path.join(pdir, 'links.json');
    if (fs.existsSync(kfile)) {
      try {
        const doc = normalizeLinks(readJson(kfile), p.id);
        const sets = noteIdSets(p.id);
        const badEndpoint = unknownLinkEndpoint(doc, sets);
        if (badEndpoint)
          throw err(422, 'links.json 端点不存在：' + badEndpoint);
        report.links++;
        for (const l of doc.links) {
          const missing = [];
          for (const id of [l.from, l.to]) {
            if (!sets.isActive(id) && !missing.includes(id)) missing.push(id);
          }
          if (missing.length)
            report.danglingLinks.push({ paper: p.id, link: l.id, missing });
        }
      } catch (e) {
        report.bad.push({ paper: p.id, what: 'links', error: (e && e.message) || String(e) });
        quarantineCopy(kfile, p.id, 'links.json', report, readOnly);
      }
    }
    if (p.pdf) {
      try {
        const st = pdfStat(p.pdf.id);
        let hash;
        try { hash = sha256(fs.readFileSync(st.abs)); }
        catch (e) { throw err(500, 'PDF 文件不可读：' + fsReason(e)); }
        if ('sha256:' + hash !== p.pdf.id) throw err(500, 'PDF 内容 sha256 不匹配');
      } catch (e) {
        report.bad.push({ paper: p.id, what: 'pdf', pdfId: p.pdf.id, error: e.message });
      }
    }
  }
  return report;
}

function audit(action, data) {
  try {
    const d = new Date();
    const adir = path.join(root(), '_audit');
    ensureDir(adir);
    const file = path.join(adir, d.toISOString().slice(0, 7) + '.jsonl');
    const src = data || {};
    const rec = {
      at: d.toISOString(),
      action,
      paper: src.paper || null,
      ...(src.note ? { note: src.note } : {}),
      ...(src.link ? { link: src.link } : {}),
      actor: src.actor || 'user',
      ...(src.beforeHash ? { beforeHash: src.beforeHash } : {}),
      ...(src.afterHash ? { afterHash: src.afterHash } : {}),
    };
    fs.appendFileSync(file, JSON.stringify(rec) + '\n');
  } catch (e) {
    /* 审计失败不阻塞主写入；告警 */
    console.warn('[paper-library:audit]', e.message);
  }
}

/* ================= 切片 4：迁移/重锚/导入共享的只读窄导出 ================= */
/* 零行为改动：仅把本模块既有的校验/序列化/原子写函数集中引用，供迁移/导入/重锚模块与测试复用同一套规则。 */
export const _internalFormat = {
  normalizePaper,
  normalizeNote,
  normalizeAnchor,
  normalizeLayout,
  normalizeLinks,
  serializeNote,
  parseFrontMatter,
  defaultLayout,
  defaultLinks,
  nextIso,
  hashText,
  atomicWrite,
};

export function getRootDir() { return root(); }

export function validatePdfBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) throw err(400, 'PDF 内容为空');
  if (buffer.length > PDF_MAX_BYTES) throw err(413, 'PDF 超过 100MB 上限', { code: 'pdf_too_large' });
  const info = inspectPdf(buffer);
  const hex = sha256(buffer);
  return { pages: info.pages, items: info.items, hex, pdfId: 'sha256:' + hex };
}

function isFileAbs(p) {
  try { return fs.statSync(p).isFile(); } catch (_) { return false; }
}

export function noteIdExistsAnywhere(noteId) {
  if (typeof noteId !== 'string' || !NOTE_ID_RE.test(noteId)) return true;
  try {
    const pdir = papersDir();
    if (fs.existsSync(pdir)) {
      for (const ent of fs.readdirSync(pdir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        if (isFileAbs(path.join(pdir, ent.name, 'notes', noteId + '.md'))) return true;
      }
    }
  } catch (_) {}
  try {
    const tdir = path.join(root(), '_trash');
    if (!fs.existsSync(tdir)) return false;
    for (const ent of fs.readdirSync(tdir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (ent.name.startsWith('_') || ent.name.startsWith('.')) continue;
      if (isFileAbs(path.join(tdir, ent.name, noteId + '.md'))) return true;
      if (isFileAbs(path.join(tdir, ent.name, 'notes', noteId + '.md'))) return true;
    }
  } catch (_) {}
  return false;
}

export function paperIdExistsAnywhere(paperId) {
  if (typeof paperId !== 'string' || !/^p_[A-Za-z0-9-]+$/.test(paperId)) return true;
  try {
    if (fs.existsSync(paperFile(paperId))) return true;
  } catch (_) { return true; }
  try {
    const tdir = path.join(root(), '_trash');
    if (!fs.existsSync(tdir)) return false;
    for (const ent of fs.readdirSync(tdir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      if (trashEntryInfo(ent.name).target !== paperId) continue;
      if (fs.existsSync(path.join(tdir, ent.name, 'paper.json'))) return true;
    }
  } catch (_) {}
  return false;
}

/* 多文件同步事务提交：先全部写同目录 tmp，再依次 rename；任一步失败用内存原字节快照回滚。
   仅 store 内部使用（调用方在 safeWrite 锁内）。所有预期 IO 失败包成带 status 的 fsErr。 */
function commitOpsWithRollback(ops, actionLabel, rollbackCode) {
  const snaps = new Map();
  const seenTargets = new Map();
  for (const op of ops) {
    assertInside(op.file);
    /* 同一次提交内两个目标路径在大小写不敏感文件系统上可能是同一文件（如 pn_A.md / pn_a.md）；
       重复目标会在 rename 阶段后写覆盖前写，必须在任何 tmp/写盘前拒绝。 */
    const targetKey = path.resolve(op.file).toLowerCase();
    if (seenTargets.has(targetKey))
      throw err(422, '写入目标路径重复（大小写不敏感）：' + path.basename(op.file),
        { code: 'duplicate_write_target' });
    seenTargets.set(targetKey, op.file);
    let prev = null;
    try {
      if (fs.existsSync(op.file)) prev = fs.readFileSync(op.file);
    } catch (e) { throw fsErr(e, actionLabel + '快照'); }
    snaps.set(op.file, prev);
  }
  const tmps = [];
  try {
    for (const op of ops) {
      const tmp = op.file + '.tmp-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex');
      tmps.push({ tmp, file: op.file });
      fs.writeFileSync(tmp, op.data);
    }
  } catch (e) {
    for (const t of tmps) { try { fs.unlinkSync(t.tmp); } catch (_) {} }
    throw fsErr(e, actionLabel + '写入');
  }
  const applied = [];
  try {
    for (const t of tmps) {
      fs.renameSync(t.tmp, t.file);
      applied.push(t.file);
    }
  } catch (e) {
    for (const t of tmps) { try { if (fs.existsSync(t.tmp)) fs.unlinkSync(t.tmp); } catch (_) {} }
    let rollbackErr = null;
    for (const file of applied.slice().reverse()) {
      try {
        const prev = snaps.get(file);
        if (prev == null) fs.unlinkSync(file);
        else atomicWrite(file, prev);
      } catch (re) { rollbackErr = re; }
    }
    if (rollbackErr) {
      enterSafeState(rollbackErr, { action: actionLabel });
      throw err(500, actionLabel + '回滚失败', { code: rollbackCode || 'reanchor_rollback_failed' });
    }
    throw fsErr(e, actionLabel + '写入');
  }
  return { snaps };
}

export function applyPdfReanchorTransaction(paperId, newPdfBuffer, decisions, base, opts) {
  return safeWrite('applyPdfReanchorTransaction', function () {
    const actor = (opts && opts.actor) || 'user';
    const p = loadPaper(paperId);
    const beforePaperHash = paperRecordHash(p);
    assertBase({ updatedAt: p.updatedAt, contentHash: beforePaperHash }, base, '论文', 'updatedAt');
    if (!p.pdf) throw err(409, '论文没有可替换的 PDF', { code: 'pdf_changed' });
    const oldPdfId = p.pdf.id;
    const dec = decisions && typeof decisions === 'object' ? decisions : {};
    if (dec.oldPdfId && dec.oldPdfId !== oldPdfId)
      throw err(409, '论文 PDF 已变更，请重新预检', { code: 'pdf_changed' });

    const info = validatePdfBuffer(newPdfBuffer);
    const newHex = info.hex;
    const newPdfId = info.pdfId;
    const newPages = info.pages;
    const maxPage = Math.max(1, newPages);
    const newPaper = Object.assign({}, p, {
      pdf: { id: newPdfId, size: newPdfBuffer.length, pages: newPages, addedAt: now() },
      pdfStatus: 'ready',
      updatedAt: nextIso(p.updatedAt),
    });
    normalizePaper(newPaper);

    /* 读全部活跃笔记（校验用旧 paper，写前用新 paper 复核）。 */
    const ndir = notesDir(p.id);
    const active = new Map();
    if (fs.existsSync(ndir)) {
      let ents = [];
      try { ents = fs.readdirSync(ndir, { withFileTypes: true }); }
      catch (e) { throw fsErr(e, '笔记读取'); }
      for (const ent of ents) {
        if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
        const file = path.join(ndir, ent.name);
        const parsed = parseFrontMatter(readText(file));
        const norm = normalizeNote(parsed.front, parsed.body, p, { allowLegacySummary: true });
        if (norm.front.id + '.md' !== ent.name)
          throw err(422, '文件名与 note.id 不一致：' + ent.name);
        active.set(norm.front.id, { file, front: norm.front, body: norm.body, type: norm.front.type });
      }
    }
    const anchoredActive = new Map();
    for (const [nid, n] of active) if (n.type === 'anchored') anchoredActive.set(nid, n);

    const decItems = Array.isArray(dec.items) ? dec.items : null;
    if (!decItems) throw err(422, 'decisions.items 必须是数组');
    const decById = new Map();
    for (const d of decItems) {
      if (!d || typeof d !== 'object' || typeof d.noteId !== 'string')
        throw err(422, 'decisions.items 条目非法');
      if (decById.has(d.noteId)) throw err(422, 'decisions.items 含重复 noteId');
      decById.set(d.noteId, d);
    }
    if (decById.size !== anchoredActive.size ||
        [...decById.keys()].some(function (id) { return !anchoredActive.has(id); })) {
      throw err(409, '重锚预检已过期：笔记集合已变化，请重新预检', { code: 'reanchor_notes_changed' });
    }
    /* 切片 8（DC8-2/F-82）：子锚数量指纹——plan 后外部增删 extraAnchors 即拒绝整个事务 */
    if (dec.extraCounts && typeof dec.extraCounts === 'object' && !Array.isArray(dec.extraCounts)) {
      for (const [nid, n] of anchoredActive) {
        const curLen = Array.isArray(n.front.extraAnchors) ? n.front.extraAnchors.length : 0;
        if (!Object.prototype.hasOwnProperty.call(dec.extraCounts, nid) ||
            dec.extraCounts[nid] !== curLen) {
          throw err(409, '重锚预检已过期：附加锚点已变化，请重新预检', { code: 'reanchor_notes_changed' });
        }
      }
    }

    /* 预构造一切要写出的新内容；任一校验失败在写盘前抛出（零改动）。 */
    const activeWrites = [];
    const finalStaleById = new Map();
    for (const d of decItems) {
      const rid = d.noteId;
      const n = anchoredActive.get(rid);
      const oldA = n.front.anchor;
      const anchor = Object.assign({}, oldA);
      anchor.page = d.page;
      if (d.rects === null) delete anchor.rects;
      else if (Array.isArray(d.rects)) anchor.rects = JSON.parse(JSON.stringify(d.rects));
      const oldExtras = Array.isArray(n.front.extraAnchors) ? n.front.extraAnchors : [];
      const extraActions = Array.isArray(d.extraActions) ? d.extraActions : null;
      const newExtras = [];
      let extraStale = false;
      for (let i = 0; i < oldExtras.length; i++) {
        const ne = Object.assign({}, oldExtras[i]);
        const act = extraActions
          ? extraActions.find(function (a) { return a && a.index === i; })
          : null;
        if (!act) {
          /* 旧格式决策未带子锚动作：保留原 quote，clamp 页码并去 rects，标 stale 待人工核对 */
          ne.page = Math.min(Math.max(1, Number.isInteger(ne.page) ? ne.page : 1), maxPage);
          delete ne.rects;
          extraStale = true;
          newExtras.push(ne);
          continue;
        }
        if (act.action === 'remap' || act.action === 'override') {
          ne.page = Math.min(Math.max(1, Number.isInteger(act.page) ? act.page : ne.page), maxPage);
          if (Array.isArray(act.rects)) ne.rects = JSON.parse(JSON.stringify(act.rects));
          else delete ne.rects;
          if (act.stale === true) extraStale = true;
        } else if (act.action === 'keep') {
          ne.page = Math.min(Math.max(1, Number.isInteger(act.page) ? act.page : ne.page), maxPage);
          if (act.rects === null) delete ne.rects;
          else if (Array.isArray(act.rects)) ne.rects = JSON.parse(JSON.stringify(act.rects));
          if (act.stale === true) extraStale = true;
        } else {
          ne.page = Math.min(Math.max(1, Number.isInteger(act.page) ? act.page : ne.page), maxPage);
          delete ne.rects;
          extraStale = true;
        }
        newExtras.push(ne);
      }
      const nf = Object.assign({}, n.front, {
        pdfId: newPdfId,
        anchor,
        extraAnchors: newExtras,
        updatedAt: nextIso(n.front.updatedAt),
      });
      if (d.stale === true) {
        nf.stale = true;
        nf.staleReason = (typeof d.staleReason === 'string' && d.staleReason.trim())
          ? d.staleReason : '锚点待人工核对';
      } else if (extraStale) {
        nf.stale = true;
        nf.staleReason = '部分附加锚点待人工核对';
      } else {
        delete nf.stale;
        delete nf.staleReason;
      }
      finalStaleById.set(rid, nf.stale === true);
      const norm = normalizeNote(nf, n.body, newPaper, { allowLegacySummary: true });
      const text = serializeNote(norm.front, norm.body);
      if (Buffer.byteLength(text, 'utf8') > NOTE_MAX_BYTES)
        throw err(413, '笔记超过 512KB 上限', { code: 'note_too_large' });
      activeWrites.push({
        file: n.file,
        data: text,
        noteId: rid,
        beforeHash: noteHash(n.front, n.body),
        afterHash: noteHash(norm.front, norm.body),
      });
    }

    /* 回收站里的软删笔记同步更新 pdfId/page/stale（否则恢复时 normalizeNote 因 pdfId 不一致 422）。 */
    const trashWrites = [];
    const trashDir = path.join(root(), '_trash', p.id);
    if (fs.existsSync(trashDir)) {
      let tents = [];
      try { tents = fs.readdirSync(trashDir, { withFileTypes: true }); } catch (_) { tents = []; }
      for (const ent of tents) {
        if (!ent.isFile() || !ent.name.endsWith('.md')) continue;
        const file = path.join(trashDir, ent.name);
        let before;
        try {
          const parsed = parseFrontMatter(readText(file));
          before = normalizeNote(parsed.front, parsed.body, p, { allowLegacySummary: true });
        } catch (e) {
          try { console.warn('[paper-library:reanchor] 跳过损坏的回收站笔记：' + ent.name); } catch (_) {}
          continue;
        }
        if (before.front.type !== 'anchored') continue;
        const newAnchor = Object.assign({}, before.front.anchor, {
          page: Math.min(Math.max(1, before.front.anchor.page), maxPage),
        });
        delete newAnchor.rects;
        const newExtras = (Array.isArray(before.front.extraAnchors) ? before.front.extraAnchors : [])
          .map(function (ea) {
            const out = Object.assign({}, ea, {
              page: Math.min(Math.max(1, Number.isInteger(ea.page) ? ea.page : 1), maxPage),
            });
            delete out.rects;
            return out;
          });
        const nf = Object.assign({}, before.front, {
          pdfId: newPdfId,
          anchor: newAnchor,
          extraAnchors: newExtras,
          stale: true,
          staleReason: '随论文替换 PDF 迁移，恢复后请核对锚点',
          updatedAt: nextIso(before.front.updatedAt),
        });
        const norm = normalizeNote(nf, before.body, newPaper, { allowLegacySummary: true });
        const text = serializeNote(norm.front, norm.body);
        if (Buffer.byteLength(text, 'utf8') > NOTE_MAX_BYTES)
          throw err(413, '笔记超过 512KB 上限', { code: 'note_too_large' });
        trashWrites.push({
          file,
          data: text,
          noteId: norm.front.id,
          beforeHash: noteHash(before.front, before.body),
          afterHash: noteHash(norm.front, norm.body),
        });
      }
    }

    /* 新 PDF 已存在则校验 sha 后复用；不存在才新建。 */
    const newPdfAbs = path.join(pdfsDir(), newHex + '.pdf');
    assertInside(newPdfAbs);
    let pdfExists = false;
    try { pdfExists = fs.existsSync(newPdfAbs); } catch (e) { throw fsErr(e, 'PDF 读取'); }
    if (pdfExists) {
      let hash;
      try { hash = sha256(fs.readFileSync(newPdfAbs)); } catch (e) { throw fsErr(e, 'PDF 读取'); }
      if (hash !== newHex)
        throw err(500, 'PDF 写入校验失败', { code: 'pdf_write_verify_failed' });
    }

    const cacheAbs = path.join(pdfsDir(), newHex + '.pages.json');
    assertInside(cacheAbs);
    const cacheObj = {
      pdfId: 'sha256:' + newHex,
      pages: newPages,
      items: info.items,
      builtAt: now(),
    };
    const pfile = paperFile(p.id);
    assertInside(pfile);
    const ops = [];
    if (!pdfExists) ops.push({ file: newPdfAbs, data: newPdfBuffer });
    ops.push({ file: cacheAbs, data: JSON.stringify(cacheObj, null, 2) + '\n' });
    ops.push({ file: pfile, data: JSON.stringify(newPaper, null, 2) + '\n' });
    for (const x of activeWrites) ops.push({ file: x.file, data: x.data });
    for (const x of trashWrites) ops.push({ file: x.file, data: x.data });

    commitOpsWithRollback(ops, '重锚', 'reanchor_rollback_failed');

    /* 审计在全部文件落盘后写。 */
    for (const x of activeWrites) {
      audit('update', {
        paper: p.id, note: x.noteId, actor,
        beforeHash: x.beforeHash, afterHash: x.afterHash,
      });
    }
    for (const x of trashWrites) {
      audit('update', {
        paper: p.id, note: x.noteId, actor,
        beforeHash: x.beforeHash, afterHash: x.afterHash,
      });
    }
    audit('update', {
      paper: p.id, actor,
      beforeHash: beforePaperHash,
      afterHash: paperRecordHash(newPaper),
    });

    /* 旧 PDF 处理（提交成功后，housekeeping 失败不回滚已成功重锚）。 */
    let oldPdfMovedToTrash = false;
    let oldPdfRetainedInPdfs = false;
    if (oldPdfId === newPdfId) {
      oldPdfRetainedInPdfs = true;
    } else {
      const oldHex = oldPdfId.slice(7);
      let shared = false;
      try {
        const pdir = papersDir();
        for (const ent of fs.readdirSync(pdir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name === p.id) continue;
          const f = path.join(pdir, ent.name, 'paper.json');
          if (!fs.existsSync(f)) continue;
          try {
            const o = JSON.parse(fs.readFileSync(f, 'utf8'));
            if (o && o.pdf && o.pdf.id === oldPdfId) { shared = true; break; }
          } catch (_) {}
        }
      } catch (_) {}
      if (!shared) {
        try {
          const tdir = path.join(root(), '_trash');
          if (fs.existsSync(tdir)) {
            for (const ent of fs.readdirSync(tdir, { withFileTypes: true })) {
              if (!ent.isDirectory()) continue;
              if (ent.name.startsWith('_') || ent.name.startsWith('.')) continue;
              const f = path.join(tdir, ent.name, 'paper.json');
              if (!fs.existsSync(f)) continue;
              try {
                const o = JSON.parse(fs.readFileSync(f, 'utf8'));
                if (o && o.pdf && o.pdf.id === oldPdfId) { shared = true; break; }
              } catch (_) {}
            }
          }
        } catch (_) {}
      }
      if (shared) {
        oldPdfRetainedInPdfs = true;
      } else {
        const src = path.join(pdfsDir(), oldHex + '.pdf');
        const destDir = path.join(root(), '_trash', '_replaced-pdfs');
        const dest = path.join(destDir, oldHex + '.pdf');
        try {
          assertInside(dest);
          if (!fs.existsSync(src)) {
            /* 旧 blob 已不在（异常历史状态）：无可移动 */
          } else if (fs.existsSync(dest)) {
            const destHash = sha256(fs.readFileSync(dest));
            if (destHash === oldHex) {
              fs.unlinkSync(src);
              oldPdfMovedToTrash = true;
            } else {
              oldPdfRetainedInPdfs = true;
              try { console.warn('[paper-library:reanchor] 旧 PDF 备份目标已存在且内容不符，保留原文件'); } catch (_) {}
            }
          } else {
            ensureDir(destDir);
            fs.renameSync(src, dest);
            oldPdfMovedToTrash = true;
          }
        } catch (e) {
          oldPdfRetainedInPdfs = true;
          try { console.warn('[paper-library:reanchor] 旧 PDF 移入 _trash 失败，保留在 pdfs/：' + (e && e.message)); } catch (_) {}
        }
      }
    }

    return {
      paper: publicPaper(newPaper),
      results: decItems.map(function (d) {
        return {
          noteId: d.noteId,
          action: d.action,
          page: d.page,
          stale: finalStaleById.has(d.noteId) ? finalStaleById.get(d.noteId) : d.stale === true,
          ...(d.reason ? { reason: d.reason } : {}),
        };
      }),
      oldPdfMovedToTrash,
      oldPdfRetainedInPdfs,
    };
  });
}

function prepareImportedPaperBundle(bundle) {
  if (!bundle || typeof bundle !== 'object' || Array.isArray(bundle))
    throw err(422, 'bundle 结构非法');
  const paperObj = normalizePaper(bundle.paper);
  if (paperIdExistsAnywhere(paperObj.id) || fs.existsSync(paperDir(paperObj.id)))
    throw err(409, 'paper id 已存在', { code: 'paper_id_exists' });

  const rawNotes = Array.isArray(bundle.notes) ? bundle.notes : [];
  const notesNorm = [];
  const seenNoteIds = new Set();
  for (const n of rawNotes) {
    if (!n || typeof n !== 'object' || Array.isArray(n))
      throw err(422, '导入笔记结构非法');
    const norm = normalizeNote(n.front, n.body, paperObj, { allowLegacySummary: true });
    /* 大小写不敏感文件系统上 pn_case 与 pn_CASE 是同一文件；必须按折叠键拒绝重复，避免后写覆盖前写 */
    const nidKey = norm.front.id.toLowerCase();
    if (seenNoteIds.has(nidKey))
      throw err(422, '导入笔记 id 重复', { code: 'duplicate_note_id' });
    seenNoteIds.add(nidKey);
    if (noteIdExistsAnywhere(norm.front.id))
      throw err(409, 'note id 已存在：' + norm.front.id, { code: 'note_id_conflict' });
    const text = serializeNote(norm.front, norm.body);
    if (Buffer.byteLength(text, 'utf8') > NOTE_MAX_BYTES)
      throw err(413, '笔记超过 512KB 上限', { code: 'note_too_large' });
    notesNorm.push({ front: norm.front, body: norm.body, text });
  }

  let layoutObj = null;
  if (bundle.layout != null)
    layoutObj = normalizeLayout(bundle.layout, paperObj.id);
  const linksObj = normalizeLinks(bundle.links, paperObj.id);

  const pdfMap = new Map();
  const rawPdfs = Array.isArray(bundle.pdfs) ? bundle.pdfs : [];
  for (const entry of rawPdfs) {
    if (!entry || typeof entry !== 'object' ||
        typeof entry.hex !== 'string' || !/^[0-9a-f]{64}$/.test(entry.hex))
      throw err(422, 'PDF 条目非法');
    const buf = Buffer.isBuffer(entry.buffer) ? entry.buffer
      : (entry.buffer instanceof Uint8Array ? Buffer.from(entry.buffer) : null);
    if (!buf || sha256(buf) !== entry.hex)
      throw err(422, 'PDF 字节 sha256 与 hex 不符', { code: 'pdf_hash_mismatch' });
    if (!pdfMap.has(entry.hex)) pdfMap.set(entry.hex, buf);
  }

  for (const [hex] of pdfMap) {
    const abs = path.join(pdfsDir(), hex + '.pdf');
    assertInside(abs);
    let exists = false;
    try { exists = fs.existsSync(abs); } catch (e) { throw fsErr(e, 'PDF 读取'); }
    if (exists) {
      let hash;
      try { hash = sha256(fs.readFileSync(abs)); } catch (e) { throw fsErr(e, 'PDF 读取'); }
      if (hash !== hex) throw err(422, '库内 PDF 校验失败', { code: 'pdf_hash_mismatch' });
    }
  }
  if (paperObj.pdf) {
    const hex = paperObj.pdf.id.slice(7);
    const abs = path.join(pdfsDir(), hex + '.pdf');
    assertInside(abs);
    let have = pdfMap.has(hex);
    if (!have) {
      let exists = false;
      try { exists = fs.existsSync(abs); } catch (_) { exists = false; }
      if (exists) {
        let hash = null;
        try { hash = sha256(fs.readFileSync(abs)); } catch (_) {}
        if (hash !== hex)
          throw err(422, '库内 PDF 校验失败', { code: 'pdf_hash_mismatch' });
        have = true;
      }
    }
    if (!have)
      throw err(422, '缺少论文所需 PDF 字节', { code: 'pdf_missing_in_package_and_library' });
  }
  return { paperObj, notesNorm, layoutObj, linksObj, pdfMap };
}

/* 只读预检（切片 4 导入阶段 1 全量校验用）：与 writeImportedPaperBundle 共用同一套校验，
   不写任何库文件/审计；批量导入必须在任何落盘前对每个待导入 bundle 调用。 */
export function validateImportedPaperBundle(bundle) {
  const prep = prepareImportedPaperBundle(bundle);
  return {
    paperId: prep.paperObj.id,
    noteIds: prep.notesNorm.map(function (n) { return n.front.id; }),
  };
}

export function writeImportedPaperBundle(bundle, opts) {
  return safeWrite('writeImportedPaperBundle', function () {
    const actor = (opts && opts.actor) || 'user';
    const prep = prepareImportedPaperBundle(bundle);
    const { paperObj, notesNorm, layoutObj, linksObj, pdfMap } = prep;

    const ops = [];
    for (const [hex, buf] of pdfMap) {
      const abs = path.join(pdfsDir(), hex + '.pdf');
      assertInside(abs);
      let exists = false;
      try { exists = fs.existsSync(abs); } catch (e) { throw fsErr(e, 'PDF 读取'); }
      if (!exists) ops.push({ file: abs, data: buf });
    }

    const pdir = paperDir(paperObj.id);
    const ndir = notesDir(paperObj.id);
    assertInside(pdir);
    ops.push({ file: path.join(pdir, 'paper.json'), data: JSON.stringify(paperObj, null, 2) + '\n' });
    for (const n of notesNorm) {
      const file = path.join(ndir, n.front.id + '.md');
      assertInside(file);
      ops.push({ file, data: n.text });
    }
    if (layoutObj)
      ops.push({ file: layoutFile(paperObj.id), data: JSON.stringify(layoutObj, null, 2) + '\n' });
    ops.push({ file: linksFile(paperObj.id), data: JSON.stringify(linksObj, null, 2) + '\n' });

    let created = false;
    try {
      ensureDir(ndir);
      created = true;
      commitOpsWithRollback(ops, '导入', 'import_rollback_failed');
    } catch (e) {
      if (created) {
        try { fs.rmSync(pdir, { recursive: true, force: true }); } catch (_) {}
      }
      if (e && e.status) throw e;
      throw fsErr(e, '导入写入');
    }

    audit('create', { paper: paperObj.id, actor });
    for (const n of notesNorm) audit('create', { paper: paperObj.id, note: n.front.id, actor });
    return { paperId: paperObj.id, noteIds: notesNorm.map(function (n) { return n.front.id; }) };
  });
}

/* ================= 切片 4：_trash 到期清理（D-34 / L-15） ================= */
export function maintenancePurgeTrash(opts) {
  return safeWrite('maintenancePurgeTrash', function () {
    const o = opts || {};
    const olderThanDays = o.olderThanDays === undefined ? 30 : o.olderThanDays;
    const dryRun = o.dryRun === undefined ? true : o.dryRun;
    const actor = o.actor || 'user';
    const nowMs = o.nowMs != null ? Number(o.nowMs) : Date.now();
    if (typeof olderThanDays !== 'number' || !Number.isFinite(olderThanDays) || olderThanDays < 0)
      throw err(422, 'olderThanDays 非法', { code: 'invalid_purge_args' });
    if (typeof dryRun !== 'boolean')
      throw err(422, 'dryRun 必须是布尔值', { code: 'invalid_purge_args' });
    if (!Number.isFinite(nowMs))
      throw err(422, 'nowMs 非法', { code: 'invalid_purge_args' });

    const thresholdMs = olderThanDays * 86400000;
    const trashRoot = path.join(root(), '_trash');
    const summary = {
      trashEntriesPurged: 0,
      notesPurged: 0,
      linksRemoved: 0,
      layoutItemsRemoved: 0,
      keptYoungerTrashEntries: 0,
      keptYoungerNotes: 0,
      keptSkippedForeign: 0,
    };
    const paperIdRe = /^p_[A-Za-z0-9-]+$/;
    const noteIdRe = /^pn_[A-Za-z0-9-]+$/;
    const trashDirs = [];
    const notesPlan = [];

    if (fs.existsSync(trashRoot)) {
      let ents = [];
      try { ents = fs.readdirSync(trashRoot, { withFileTypes: true }); }
      catch (e) { throw fsErr(e, '_trash 读取'); }
      for (const ent of ents) {
        if (!ent.isDirectory()) continue;
        const name = ent.name;
        if (name.startsWith('_') || name.startsWith('.')) { summary.keptSkippedForeign++; continue; }
        const target = trashEntryInfo(name).target;
        if (!paperIdRe.test(target)) { summary.keptSkippedForeign++; continue; }
        const entryDir = path.join(trashRoot, name);
        const paperJsonFile = path.join(entryDir, 'paper.json');
        let pjStat = null;
        try { pjStat = fs.statSync(paperJsonFile); } catch (_) { pjStat = null; }
        if (pjStat && pjStat.isFile()) {
          let parsed = null;
          try { parsed = JSON.parse(fs.readFileSync(paperJsonFile, 'utf8')); } catch (_) { parsed = null; }
          let deletedAt = parsed && typeof parsed.deletedAt === 'string' && !Number.isNaN(Date.parse(parsed.deletedAt))
            ? parsed.deletedAt : null;
          let ageBasis = 'deletedAt';
          let tMs = deletedAt ? Date.parse(deletedAt) : null;
          if (tMs == null) { ageBasis = 'mtime'; tMs = pjStat.mtimeMs; deletedAt = null; }
          const paperId = parsed && typeof parsed.id === 'string' && paperIdRe.test(parsed.id)
            ? parsed.id : target;
          if (nowMs - tMs >= thresholdMs) {
            trashDirs.push({ name, dir: entryDir, paperId, deletedAt, ageBasis });
          } else {
            summary.keptYoungerTrashEntries++;
          }
          continue;
        }
        /* 软删笔记容器：只列直属 *.md */
        let files = [];
        try { files = fs.readdirSync(entryDir, { withFileTypes: true }); } catch (_) { files = []; }
        files = files.filter(function (e) { return e.isFile() && e.name.endsWith('.md'); })
          .sort(function (a, b) { return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0); });
        for (const fent of files) {
          const file = path.join(entryDir, fent.name);
          let st;
          try { st = fs.statSync(file); } catch (_) { continue; }
          let front = null;
          try {
            const parsed = parseFrontMatter(fs.readFileSync(file, 'utf8'));
            front = parsed.front;
          } catch (_) { front = null; }
          let deletedAt = front && typeof front.deletedAt === 'string' && !Number.isNaN(Date.parse(front.deletedAt))
            ? front.deletedAt : null;
          let ageBasis = 'deletedAt';
          let tMs = deletedAt ? Date.parse(deletedAt) : null;
          if (tMs == null) { ageBasis = 'mtime'; tMs = st.mtimeMs; deletedAt = null; }
          const noteId = front && typeof front.id === 'string' && noteIdRe.test(front.id)
            ? front.id : fent.name.slice(0, -3);
          if (nowMs - tMs >= thresholdMs) {
            notesPlan.push({
              paperId: target,
              trashEntry: name,
              noteId,
              deletedAt,
              ageBasis,
              file,
              mtimeMs: st.mtimeMs,
              linksRemoved: 0,
              layoutItemsRemoved: 0,
            });
          } else {
            summary.keptYoungerNotes++;
          }
        }
      }
    }

    /* 受影响活论文：计算要移除的连线/布局项并归到该篇第一条将删笔记（避免 summary 重复计数） */
    const byPaper = new Map();
    for (const np of notesPlan) {
      if (!byPaper.has(np.paperId)) byPaper.set(np.paperId, []);
      byPaper.get(np.paperId).push(np);
    }
    const liveUpdates = [];
    for (const [pid, arr] of byPaper) {
      const purgeSet = new Set(arr.map(function (x) { return x.noteId; }));
      const liveDir = paperDir(pid);
      let liveExists = false;
      try { liveExists = fs.existsSync(path.join(liveDir, 'paper.json')); } catch (_) { liveExists = false; }
      if (!liveExists) continue;
      const lfile = path.join(liveDir, 'links.json');
      const kfile = path.join(liveDir, 'layout.json');
      let linksDoc = null;
      let layoutDoc = null;
      try {
        if (fs.existsSync(lfile)) {
          linksDoc = normalizeLinks(JSON.parse(fs.readFileSync(lfile, 'utf8')), pid);
        }
      } catch (_) { linksDoc = null; }
      try {
        if (fs.existsSync(kfile)) {
          layoutDoc = normalizeLayout(JSON.parse(fs.readFileSync(kfile, 'utf8')), pid);
        }
      } catch (_) { layoutDoc = null; }
      if (linksDoc) {
        const removed = linksDoc.links.filter(function (l) {
          return purgeSet.has(l.from) || purgeSet.has(l.to);
        });
        arr[0].linksRemoved = removed.length;
        summary.linksRemoved += removed.length;
        if (removed.length) liveUpdates.push({ kind: 'links', paperId: pid, file: lfile, doc: linksDoc, purgeSet });
      }
      if (layoutDoc) {
        const keys = Object.keys(layoutDoc.notes || {}).filter(function (k) { return purgeSet.has(k); });
        arr[0].layoutItemsRemoved = keys.length;
        summary.layoutItemsRemoved += keys.length;
        if (keys.length) liveUpdates.push({ kind: 'layout', paperId: pid, file: kfile, doc: layoutDoc, purgeSet });
      }
    }
    summary.trashEntriesPurged = trashDirs.length;
    summary.notesPurged = notesPlan.length;
    const purgedTrashPaths = trashDirs.map(function (x) { return x.name; }).sort();
    const purgedNotes = notesPlan.slice()
      .sort(function (a, b) {
        if (a.paperId !== b.paperId) return a.paperId < b.paperId ? -1 : 1;
        return a.noteId < b.noteId ? -1 : (a.noteId > b.noteId ? 1 : 0);
      })
      .map(function (x) {
        return {
          paperId: x.paperId,
          trashEntry: x.trashEntry,
          noteId: x.noteId,
          deletedAt: x.deletedAt,
          ageBasis: x.ageBasis,
          linksRemoved: x.linksRemoved,
          layoutItemsRemoved: x.layoutItemsRemoved,
        };
      });
    const out = {
      dryRun,
      olderThanDays,
      generatedAt: new Date(nowMs).toISOString(),
      summary,
      purgedTrashPaths,
      purgedNotes,
    };
    if (dryRun) return out;

    /* 真删：先修受影响活论文 links/layout，再 unlink 软删笔记、rm 整篇 trash 目录 */
    for (const u of liveUpdates) {
      if (u.kind === 'links') {
        try {
          const kept = u.doc.links.filter(function (l) {
            return !u.purgeSet.has(l.from) && !u.purgeSet.has(l.to);
          });
          const updatedAt = nextIso(u.doc.updatedAt);
          const newDoc = { schema: 'paper-links/1', paper: u.doc.paper, links: kept, updatedAt };
          normalizeLinks(newDoc, u.paperId);
          assertInside(u.file);
          atomicWrite(u.file, JSON.stringify(newDoc, null, 2) + '\n');
          audit('update', {
            paper: u.paperId, actor,
            beforeHash: hashText(JSON.stringify(u.doc)),
            afterHash: hashText(JSON.stringify(newDoc)),
          });
        } catch (e) {
          throw e && e.status ? e : fsErr(e, '清理连线');
        }
      } else {
        try {
          const notesOut = {};
          for (const k of Object.keys(u.doc.notes || {})) {
            if (!u.purgeSet.has(k)) notesOut[k] = u.doc.notes[k];
          }
          const updatedAt = nextIso(u.doc.updatedAt);
          const newLayout = Object.assign({}, u.doc, { notes: notesOut, updatedAt });
          normalizeLayout(newLayout, u.paperId);
          assertInside(u.file);
          atomicWrite(u.file, JSON.stringify(newLayout, null, 2) + '\n');
          audit('update', {
            paper: u.paperId, actor,
            beforeHash: hashText(JSON.stringify(u.doc)),
            afterHash: hashText(JSON.stringify(newLayout)),
          });
        } catch (e) {
          throw e && e.status ? e : fsErr(e, '清理布局');
        }
      }
    }
    for (const np of notesPlan) {
      let beforeHash = null;
      try {
        const text = fs.readFileSync(np.file, 'utf8');
        beforeHash = hashText(text);
      } catch (_) {}
      try {
        assertInside(np.file);
        fs.unlinkSync(np.file);
      } catch (e) {
        throw e && e.status ? e : fsErr(e, '清理回收站笔记');
      }
      audit('delete', {
        paper: np.paperId,
        note: np.noteId,
        actor,
        ...(beforeHash ? { beforeHash } : {}),
      });
    }
    for (const td of trashDirs) {
      try {
        assertInside(td.dir);
        fs.rmSync(td.dir, { recursive: true, force: true });
      } catch (e) {
        throw e && e.status ? e : fsErr(e, '清理回收站条目');
      }
      audit('delete', { paper: td.paperId, actor });
    }
    return out;
  });
}

/* ================= 切片 4：schema 迁移写窄函数（L-17） ================= */
export function applySchemaMigrationFiles(ops, opts) {
  return safeWrite('applySchemaMigrationFiles', function () {
    const actor = (opts && opts.actor) || 'system';
    const list = Array.isArray(ops) ? ops : [];
    const kindRank = { paper: 0, note: 1, layout: 2, links: 3 };
    const sorted = list.map(function (op, i) { return { op, i }; })
      .sort(function (a, b) {
        const ra = a.op && Object.prototype.hasOwnProperty.call(kindRank, a.op.kind) ? kindRank[a.op.kind] : 9;
        const rb = b.op && Object.prototype.hasOwnProperty.call(kindRank, b.op.kind) ? kindRank[b.op.kind] : 9;
        if (ra !== rb) return ra - rb;
        const pa = String(a.op && a.op.relPath || '');
        const pb = String(b.op && b.op.relPath || '');
        if (pa !== pb) return pa < pb ? -1 : (pa > pb ? 1 : 0);
        return a.i - b.i;
      })
      .map(function (x) { return x.op; });
    const paperRe = /^papers\/(p_[A-Za-z0-9-]+)\/(paper\.json|layout\.json|links\.json)$/;
    const noteRe = /^papers\/(p_[A-Za-z0-9-]+)\/notes\/(pn_[A-Za-z0-9-]+)\.md$/;
    /* 旧文件名允许不是 pn_*.md（plan 会以 rename-rewrite 改为 pn_<id>.md）；源路径仍必须
       严格位于 papers/<pid>/notes/ 下且单段无穿越，目标路径仍按 noteRe 严格校验。 */
    const noteSrcRe = /^papers\/(p_[A-Za-z0-9-]+)\/notes\/([^/\\\u0000-\u001f]+\.md)$/;
    const rootAbs = root();
    const paperIds = new Set();

    for (const op of sorted) {
      if (!op || typeof op !== 'object' || Array.isArray(op))
        throw err(422, '迁移 change 非法');
      if (!Object.prototype.hasOwnProperty.call(kindRank, op.kind))
        throw err(422, '迁移 change kind 非法');
      if (typeof op.relPath !== 'string')
        throw err(422, '迁移 change relPath 非法');
      if (op.kind === 'note') {
        const m = noteSrcRe.exec(op.relPath);
        if (!m) throw err(422, '迁移笔记路径非法：' + op.relPath);
        const targetRel = op.targetRelPath || op.relPath;
        const mt = noteRe.exec(targetRel);
        if (!mt) throw err(422, '迁移笔记目标路径非法：' + targetRel);
        if (m[1] !== mt[1]) throw err(422, '迁移笔记跨论文路径非法');
        if (op.front && op.front.paper !== m[1])
          throw err(422, '迁移笔记 paper 与路径不一致');
        paperIds.add(m[1]);
        assertInside(path.join(rootAbs, op.relPath));
        assertInside(path.join(rootAbs, targetRel));
      } else {
        const m = paperRe.exec(op.relPath);
        if (!m) throw err(422, '迁移文件路径非法：' + op.relPath);
        const expect = op.kind === 'paper' ? 'paper.json'
          : (op.kind === 'layout' ? 'layout.json' : 'links.json');
        if (m[2] !== expect) throw err(422, '迁移文件与 kind 不一致：' + op.relPath);
        paperIds.add(m[1]);
        assertInside(path.join(rootAbs, op.relPath));
      }
    }

    /* 每篇最终 paper 对象（paper change 优先，否则读盘） */
    const paperById = new Map();
    for (const op of sorted) {
      if (op.kind !== 'paper') continue;
      const m = paperRe.exec(op.relPath);
      const pid = m[1];
      let pobj;
      try { pobj = normalizePaper(op.paper); }
      catch (e) { throw err(422, '迁移 paper change 校验失败：' + (e && e.message || e)); }
      if (pobj.id !== pid) throw err(422, '迁移 paper.id 与路径不一致');
      paperById.set(pid, pobj);
    }
    for (const pid of paperIds) {
      if (paperById.has(pid)) continue;
      const file = path.join(rootAbs, 'papers', pid, 'paper.json');
      if (!fs.existsSync(file)) throw err(422, '迁移目标论文不存在：' + pid);
      let raw;
      try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); }
      catch (e) { throw err(422, 'paper.json 读取失败：' + pid); }
      let pobj;
      try { pobj = normalizePaper(raw); }
      catch (e) { throw err(422, 'paper.json 校验失败：' + pid + '：' + (e && e.message || e)); }
      if (pobj.id !== pid) throw err(422, 'paper.id 与目录不一致：' + pid);
      paperById.set(pid, pobj);
    }

    const writeOps = [];
    const renames = [];
    for (const op of sorted) {
      if (op.kind === 'paper') {
        const m = paperRe.exec(op.relPath);
        const pobj = paperById.get(m[1]);
        writeOps.push({ file: path.join(rootAbs, op.relPath), data: JSON.stringify(pobj, null, 2) + '\n' });
      } else if (op.kind === 'note') {
        const m = noteSrcRe.exec(op.relPath);
        if (!m) throw err(422, '迁移笔记路径非法：' + op.relPath);
        const pid = m[1];
        const targetRel = op.targetRelPath || op.relPath;
        const mt = noteRe.exec(targetRel);
        const targetNoteId = mt[2];
        let norm;
        try { norm = normalizeNote(op.front, op.body, paperById.get(pid), { allowLegacySummary: true }); }
        catch (e) { throw err(422, e && e.code || 'note_invalid', '迁移笔记校验失败：' + (e && e.message || e)); }
        if (norm.front.id !== targetNoteId)
          throw err(422, '迁移笔记 id 与目标文件名不一致');
        const text = serializeNote(norm.front, norm.body);
        if (Buffer.byteLength(text, 'utf8') > NOTE_MAX_BYTES)
          throw err(413, '笔记超过 512KB 上限', { code: 'note_too_large' });
        const oldAbs = path.join(rootAbs, op.relPath);
        const newAbs = path.join(rootAbs, targetRel);
        if (targetRel !== op.relPath) {
          if (!fs.existsSync(oldAbs))
            throw err(422, '迁移源笔记不存在：' + op.relPath);
          if (fs.existsSync(newAbs))
            throw err(422, '目标笔记文件已存在：' + targetRel, { code: 'schema_migration_conflict' });
          renames.push({ oldFile: oldAbs, newFile: newAbs });
        }
        writeOps.push({ file: newAbs, data: text });
      } else if (op.kind === 'layout') {
        const m = paperRe.exec(op.relPath);
        let lay;
        try { lay = normalizeLayout(op.after, m[1]); }
        catch (e) { throw err(422, '迁移 layout 校验失败：' + (e && e.message || e)); }
        writeOps.push({ file: path.join(rootAbs, op.relPath), data: JSON.stringify(lay, null, 2) + '\n' });
      } else {
        const m = paperRe.exec(op.relPath);
        let linksDoc;
        try { linksDoc = normalizeLinks(op.after, m[1]); }
        catch (e) { throw err(422, '迁移 links 校验失败：' + (e && e.message || e)); }
        writeOps.push({ file: path.join(rootAbs, op.relPath), data: JSON.stringify(linksDoc, null, 2) + '\n' });
      }
    }
    const oldSnapshots = new Map();
    for (const r of renames) {
      try { oldSnapshots.set(r.oldFile, fs.readFileSync(r.oldFile)); } catch (e) { throw fsErr(e, '迁移笔记快照'); }
    }

    let committed;
    try {
      committed = commitOpsWithRollback(writeOps, 'schema 迁移', 'schema_migration_rollback_failed');
    } catch (e) {
      throw e && e.status ? e : fsErr(e, 'schema 迁移写入');
    }
    try {
      for (const r of renames) {
        try { fs.unlinkSync(r.oldFile); } catch (e) { if (!e || e.code !== 'ENOENT') throw e; }
      }
    } catch (e) {
      let rollbackErr = null;
      for (const r of renames) {
        if (!fs.existsSync(r.oldFile) && oldSnapshots.has(r.oldFile)) {
          try { atomicWrite(r.oldFile, oldSnapshots.get(r.oldFile)); }
          catch (re) { rollbackErr = re; }
        }
      }
      for (const op of writeOps.slice().reverse()) {
        try {
          const prev = committed.snaps.get(op.file);
          if (prev == null) {
            if (fs.existsSync(op.file)) fs.unlinkSync(op.file);
          } else {
            atomicWrite(op.file, prev);
          }
        } catch (re) { rollbackErr = re; }
      }
      if (rollbackErr) {
        enterSafeState(rollbackErr, { action: 'applySchemaMigrationFiles' });
        throw err(500, 'schema 迁移回滚失败', { code: 'schema_migration_rollback_failed' });
      }
      throw fsErr(e, 'schema 迁移写入');
    }

    const affected = [...paperIds].sort();
    for (const pid of affected) audit('update', { paper: pid, actor });
    return { changedFiles: writeOps.length, affectedPapers: affected };
  });
}
