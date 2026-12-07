/**
 * attachments-store.js · LXP 任务附件库（2026-11-18）
 * ------------------------------------------------------------
 * ZCODE（主要工作者）通过 HTTP API 把“任务 ↔ 论文 / 交付物”写进 LXP；
 * app 只读展示。本模块是服务端存储层：
 *   DATA_DIR/attachments.json   任务附件清单（唯一事实源）
 *   DATA_DIR/files/<sha256>/    交付物内容寻址存储（copy）
 *   DELIVERABLES_ROOT/...       已有大文件/项目文件夹（link，可选）
 *
 * 约定：
 *   taskId 用节点数字 id（稳定）；paper 用 zoteroKey；file 用 sha256/链接路径。
 *   所有写操作串行 + 原子替换；旧 manifest 自动进 DATA_DIR/backup，最多 20 份。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {pruneBackups as backupsToDelete} from './backup-retention.js';
/* 编号规则（letterCode / normalizeNumber）与客户端共用同一实现 */
import {letterCode, normalizeNumber} from './src/numbering-core.js';

const CFG = {
  dataDir: '',
  dataFile: '',
  manifestFile: '',
  filesDir: '',
  backupDir: '',
  deliverablesRoot: null,
  secret: 'lxp-attachments',
};
let manifest = null;
let loadError = null;        /* 清单不可读时的原因；非空期间所有写入被拒绝（fail-closed） */
let writeChain = Promise.resolve();

/* ================= 初始化 ================= */
export function configure(opts) {
  CFG.dataDir = path.resolve(opts.dataDir);
  CFG.dataFile = path.join(CFG.dataDir, 'data.json');
  CFG.manifestFile = path.join(CFG.dataDir, 'attachments.json');
  CFG.filesDir = path.join(CFG.dataDir, 'files');
  CFG.backupDir = opts.backupDir ? path.resolve(opts.backupDir) : path.join(CFG.dataDir, 'backup');
  CFG.deliverablesRoot = opts.deliverablesRoot ? path.resolve(opts.deliverablesRoot) : null;
  CFG.secret = opts.secret || 'lxp-attachments';
  fs.mkdirSync(CFG.filesDir, { recursive: true });
  fs.mkdirSync(CFG.backupDir, { recursive: true });
  manifest = readManifest();
  return publicConfig();
}
export function publicConfig() {
  return {
    dataDir: CFG.dataDir,
    filesDir: CFG.filesDir,
    deliverablesRoot: CFG.deliverablesRoot,
    version: manifest ? manifest.version : 0,
    manifestFile: CFG.manifestFile,
    loadError: loadError || null,
  };
}
/* 附件清单版本号（/api/meta 携带；app 据此得知 ZCODE 挂了新附件） */
export function version() { return manifest ? manifest.version : 0; }

function emptyManifest() { return { schema: 1, version: 0, updatedAt: Date.now(), tasks: {} }; }

/* 读清单。文件不存在 = 首次运行，从空清单开始；文件存在但读不了 / 不是合法 JSON / 结构不符
   = 故障态。故障态绝不以空清单顶替后继续写——那样下一次写入会把原文件冲掉，备份目录里
   留下的也是空清单。做法是：记下原因、把原始字节另存一份、拒绝一切写入，
   直到文件被修复或从备份恢复（每次写入前会重读一次，修好即自动恢复服务）。 */
function readManifest() {
  loadError = null;
  let raw;
  try {
    raw = fs.readFileSync(CFG.manifestFile, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return emptyManifest();
    return unreadable('无法读取附件清单：' + e.message, null);
  }
  let m = null;
  try { m = JSON.parse(raw); }
  catch (e) { return unreadable('附件清单不是合法 JSON：' + e.message, raw); }
  if (!m || m.schema !== 1 || typeof m.tasks !== 'object' || !m.tasks)
    return unreadable('附件清单结构不符（需要 schema=1 且含 tasks）', raw);
  if (!Number.isFinite(m.version)) m.version = 0;
  if (!Number.isFinite(m.updatedAt)) m.updatedAt = Date.now();
  return m;
}
function unreadable(reason, raw) {
  loadError = reason;
  preserveCorruptManifest(raw);
  console.error('[attachments] ' + reason + '；写入已全部拒绝，直到文件被修复或从备份恢复：' + CFG.manifestFile);
  return emptyManifest();
}
/* 把读不了的原始字节另存为 backup/attachments-CORRUPT-<内容哈希>.json（同一份内容只存一次，
   且不参与滚动清理），免得后续任何操作让唯一的原始数据失去恢复机会。 */
function preserveCorruptManifest(raw) {
  if (raw == null) return;
  try {
    const name = 'attachments-CORRUPT-' + crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12) + '.json';
    const file = path.join(CFG.backupDir, name);
    if (!fs.existsSync(file)) fs.writeFileSync(file, raw);
  } catch (e) { console.error('[attachments] 无法另存损坏的清单：' + e.message); }
}
function clone(o) { return JSON.parse(JSON.stringify(o)); }
function err(status, message) {
  const e = new Error(message);
  e.status = status;
  return e;
}
function active(list) { return (list || []).filter(x => x && !x.deletedAt); }
function taskKey(id) { return String(id); }
function now() { return Date.now(); }
function newId() { return crypto.randomUUID(); }
function str(v, dflt) { return v == null ? (dflt || '') : String(v).trim(); }
function noteOf(v) { return str(v).slice(0, 4000); }
function normStatus(v, dflt) {
  const s = String(v || dflt || 'unread').toLowerCase();
  return ['unread', 'reading', 'read', 'skipped'].indexOf(s) >= 0 ? s : 'unread';
}
function safeName(name) {
  let s = String(name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  if (!s || s === '.' || s === '..') s = 'file';
  return s.slice(0, 180);
}
function guessMime(name) {
  const ext = path.extname(String(name || '')).toLowerCase();
  const map = {
    '.pdf': 'application/pdf',
    '.md': 'text/markdown; charset=utf-8',
    '.markdown': 'text/markdown; charset=utf-8',
    '.txt': 'text/plain; charset=utf-8',
    '.csv': 'text/csv; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.html': 'text/html; charset=utf-8',
    '.htm': 'text/html; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
    '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    '.xls': 'application/vnd.ms-excel',
    '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    '.doc': 'application/msword',
    '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    '.ppt': 'application/vnd.ms-powerpoint',
    '.zip': 'application/zip',
    '.mph': 'application/octet-stream',
  };
  return map[ext] || 'application/octet-stream';
}
function isInlineMime(mime) {
  const m = String(mime || '');
  return /^(application\/pdf|image\/(png|jpe?g|gif|webp)|text\/plain|text\/markdown|text\/csv)/i.test(m);
}

/* ================= 任务树读取 ================= */
/* data.json 存在但读不了时抛 503——否则调用方会把「读不出来」误当成「没有这个任务」。 */
/* 每个附件接口都会读任务树（找任务、算编号），此前每次都重新读盘解析整份 data.json。
   现在按文件的 (mtime, size) 缓存解析结果：文件一变（本服务写入、手工替换）就失效重读。
   返回的是共享的只读对象——调用方只能读，不能改。 */
let docCache = null;             /* { mtimeMs, size, doc } */
function readDoc() {
  let st;
  try { st = fs.statSync(CFG.dataFile); }
  catch (e) {
    if (e.code === 'ENOENT') return null;
    throw err(503, '任务树 data.json 无法读取：' + e.message);
  }
  if (docCache && docCache.mtimeMs === st.mtimeMs && docCache.size === st.size) return docCache.doc;
  let raw;
  try { raw = fs.readFileSync(CFG.dataFile, 'utf8'); }
  catch (e) { throw err(503, '任务树 data.json 无法读取：' + e.message); }
  let doc;
  try { doc = JSON.parse(raw); }
  catch (e) { throw err(503, '任务树 data.json 不是合法 JSON：' + e.message); }
  docCache = { mtimeMs: st.mtimeMs, size: st.size, doc: doc };
  return doc;
}
function walkTrees(doc, fn) {
  (doc && doc.trees || []).forEach(function (tree, ti) {
    (function walk(n, pathArr, num) {
      if (!n || typeof n !== 'object') return;
      const p = pathArr.concat(String(n.title || ''));
      fn(n, tree, p, num);
      (n.children || []).forEach(function (c, ci) { walk(c, p, num + '.' + (ci + 1)); });
    })(tree, [], letterCode(ti + 1));
  });
}
export function findTask(id) {
  const doc = readDoc();
  if (!doc) return null;
  let hit = null;
  walkTrees(doc, function (n) {
    if (!hit && String(n.id) === String(id)) hit = n;
  });
  return hit;
}
/* 任务 + 树中编号（3.1.1.1.1），编号规则与 addPaper 等写接口无关，只读 */
function findTaskMeta(id) {
  const doc = readDoc();
  if (!doc) return null;
  let hit = null;
  walkTrees(doc, function (n, tree, pathArr, num) {
    if (!hit && String(n.id) === String(id)) hit = { node: n, num, tree: tree.title };
  });
  return hit;
}
export function listTasks(q, limit) {
  const doc = readDoc();
  if (!doc) return [];
  const query = String(q || '').trim().toLowerCase();
  /* 编号精确查：C.1.2.1（顶层目标字母）/ 旧全数字 3.1.2.1 / 裸字母 C；
     混合了字母和数字的 token（如 e1、v1.2）不算编号，仍走标题/代码搜索 */
  const numQuery = /^([a-z]+|\d+)(\.\d+)*$/i.test(query) ? normalizeNumber(query) : null;
  const byNum = !!numQuery;
  const max = Math.max(1, Math.min(500, +limit || 100));
  const activeTree = doc.active && doc.active.treeId;
  const out = [];
  walkTrees(doc, function (n, tree, pathArr, num) {
    if (out.length >= max) return;
    const title = String(n.title || '');
    const m = title.match(/^([A-Z]\d+(?:-W\d+)?)\b/);
    const code = m ? m[1] : null;
    const hit = byNum ? (String(num).toLowerCase() === numQuery.toLowerCase())
      : (!query ||
        title.toLowerCase().includes(query) ||
        String(n.id).includes(query) ||
        (code && code.toLowerCase().includes(query)));
    if (!hit) return;
    out.push({
      id: n.id,
      num,
      title,
      code,
      tree: tree.title,
      treeId: tree.id,
      active: String(tree.id) === String(activeTree),
      path: pathArr.join(' › '),
      lvl: n.lvl || null,
      zone: n.zone || null,
      kind: n.kind || null,
      wlane: n.wlane || null,
      leaf: !(n.children && n.children.length),
    });
  });
  return out;
}

/* ================= manifest 读写 ================= */
/* 滚动清理只管带时间戳的常规备份；attachments-CORRUPT-*.json 是故障现场，不参与清理 */
function pruneBackups() {
  try {
    const list = fs.readdirSync(CFG.backupDir)
      .filter(f => /^attachments-\d{4}-.*\.json$/.test(f)).sort();
    for (const old of backupsToDelete(list)) {          /* 按时间分级保留，见 backup-retention.js */
      try { fs.unlinkSync(path.join(CFG.backupDir, old)); } catch (_) {}
    }
  } catch (_) {}
}
function backupManifest(prev) {
  try {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const file = path.join(CFG.backupDir, 'attachments-' + stamp + '.json');
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(prev));
    pruneBackups();
  } catch (e) { console.warn('[attachments] backup', e.message); }
}
function saveManifest(next) {
  const prev = manifest;
  next.schema = 1;
  next.version = (prev.version || 0) + 1;
  next.updatedAt = now();
  const tmp = CFG.manifestFile + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next));
  fs.renameSync(tmp, CFG.manifestFile);
  manifest = next;
  backupManifest(prev);
  return next;
}
function mutate(fn) {
  const run = () => Promise.resolve().then(() => {
    if (loadError) {
      /* 清单可能已被手工修复或从备份恢复：每次写入前重读一次，仍不可读则拒绝（503） */
      const m = readManifest();
      if (loadError) throw err(503, '附件清单不可读，写入已拒绝：' + loadError);
      manifest = m;
      console.log('[attachments] 附件清单已恢复可读，继续服务');
    }
    const draft = clone(manifest);
    draft.tasks = draft.tasks || {};
    const result = fn(draft);
    saveManifest(draft);
    return result;
  });
  writeChain = writeChain.then(run, run);
  return writeChain;
}
function recOf(draft, taskId) {
  const k = taskKey(taskId);
  if (!draft.tasks[k]) draft.tasks[k] = { papers: [], files: [], links: [] };
  const r = draft.tasks[k];
  r.papers = r.papers || [];
  r.files = r.files || [];
  r.links = r.links || [];
  return r;
}

/* ================= 附件装饰 / 签名 ================= */
function sign(strToSign) {
  return crypto.createHmac('sha256', CFG.secret).update(strToSign).digest('hex');
}
function signedDownloadUrl(attachmentId) {
  const exp = now() + 5 * 60 * 1000;
  return '/api/files/' + encodeURIComponent(attachmentId) +
    '?exp=' + exp + '&sig=' + sign(attachmentId + '.' + exp);
}
export function verifyDownloadSignature(attachmentId, exp, sig) {
  if (!/^\d+$/.test(String(exp)) || +exp < Date.now()) return false;
  const want = sign(attachmentId + '.' + exp);
  const a = Buffer.from(String(sig || ''), 'utf8');
  const b = Buffer.from(want, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function adornPaper(p) {
  const out = Object.assign({}, p);
  out.zoteroOpen = p.attachmentKey
    ? 'zotero://open-pdf/library/items/' + p.attachmentKey
    : 'zotero://select/library/items/' + p.zoteroKey;
  return out;
}
function adornFile(f) {
  const out = Object.assign({}, f);
  out.downloadUrl = f.isDir ? null : signedDownloadUrl(f.id);
  return out;
}
function taskRecord(taskId) {
  if (loadError) throw err(503, '附件清单不可读：' + loadError);
  const meta = findTaskMeta(taskId);
  const r = manifest.tasks[taskKey(taskId)] || { papers: [], files: [], links: [] };
  return {
    taskId,
    num: meta ? meta.num : null,
    title: meta ? String(meta.node.title || '') : null,
    tree: meta ? meta.tree : null,
    papers: active(r.papers).map(adornPaper),
    files: active(r.files).map(adornFile),
    links: active(r.links),
    counts: {
      papers: active(r.papers).length,
      files: active(r.files).length,
      links: active(r.links).length,
    },
    updatedAt: manifest.updatedAt,
    version: manifest.version,
  };
}
export function taskAttachments(taskId) {
  return taskRecord(taskId);
}
export function summary() {
  if (loadError) throw err(503, '附件清单不可读：' + loadError);
  const tasks = {};
  Object.keys(manifest.tasks || {}).forEach(function (id) {
    const r = manifest.tasks[id];
    const p = active(r.papers).length, f = active(r.files).length, l = active(r.links).length;
    if (p || f || l) tasks[id] = { papers: p, files: f, links: l };
  });
  return { tasks, updatedAt: manifest.updatedAt, version: manifest.version };
}

/* ================= 论文 / 链接 ================= */
function checkTask(taskId) {
  if (!findTask(taskId)) throw err(404, 'task not found: ' + taskId);
}
export function addPaper(taskId, data) {
  try { checkTask(taskId); } catch (e) { return Promise.reject(e); }
  const d = data || {};
  const zoteroKey = str(d.zoteroKey);
  if (!zoteroKey) return Promise.reject(err(400, 'zoteroKey required'));
  return mutate(function (draft) {
    const r = recOf(draft, taskId);
    let p = r.papers.find(x => x.zoteroKey === zoteroKey && !x.deletedAt);
    if (!p) {
      p = {
        id: newId(), kind: 'paper', zoteroKey,
        title: '', authors: '', year: null, venue: '', doi: '', url: '',
        attachmentKey: null, status: 'unread', note: '',
        addedAt: now(), addedBy: 'zcode',
      };
      r.papers.push(p);
    }
    p.title = str(d.title, p.title);
    p.authors = str(d.authors, p.authors);
    p.year = d.year != null && d.year !== '' ? (Number(d.year) || p.year) : p.year;
    p.venue = str(d.venue, p.venue);
    p.doi = str(d.doi, p.doi);
    p.url = str(d.url, p.url);
    p.attachmentKey = str(d.attachmentKey, p.attachmentKey);
    p.status = normStatus(d.status, p.status);
    p.note = noteOf(d.note != null ? d.note : p.note);
    p.updatedAt = now();
    p.deletedAt = null;
    return adornPaper(p);
  });
}
export function addLink(taskId, data) {
  try { checkTask(taskId); } catch (e) { return Promise.reject(e); }
  const d = data || {};
  const url = str(d.url);
  if (!url) return Promise.reject(err(400, 'url required'));
  return mutate(function (draft) {
    const r = recOf(draft, taskId);
    let l = r.links.find(x => x.url === url && !x.deletedAt);
    if (!l) {
      l = {
        id: newId(), kind: 'link', url,
        title: '', note: '', addedAt: now(), addedBy: 'zcode',
      };
      r.links.push(l);
    }
    l.title = str(d.title, l.title || url);
    l.note = noteOf(d.note != null ? d.note : l.note);
    l.updatedAt = now();
    l.deletedAt = null;
    return Object.assign({}, l);
  });
}

/* ================= 交付物：copy 上传 ================= */
export function uploadFile(taskId, fileName, note, buffer, mime, addedBy) {
  try { checkTask(taskId); } catch (e) { return Promise.reject(e); }
  if (!Buffer.isBuffer(buffer) || !buffer.length) return Promise.reject(err(400, 'empty file'));
  const original = str(fileName, 'file');
  const safe = safeName(original);
  const sha = crypto.createHash('sha256').update(buffer).digest('hex');
  const dir = path.join(CFG.filesDir, sha);
  const abs = path.join(dir, safe);
  /* 内容落盘放在清单变更之内：清单不可读（写入被拒）时不留下无人引用的文件 */
  return mutate(function (draft) {
    const r = recOf(draft, taskId);
    let f = r.files.find(x => x.storage === 'copy' && x.fileId === sha && !x.deletedAt);
    if (f) {
      if (note) f.note = noteOf(note);
      f.updatedAt = now();
      return adornFile(f);
    }
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(abs)) fs.writeFileSync(abs, buffer);
    f = {
      id: newId(), kind: 'file', storage: 'copy', fileId: sha,
      name: original, safeName: safe, size: buffer.length,
      mime: mime || guessMime(original), sha256: sha, note: noteOf(note),
      addedAt: now(), addedBy: addedBy || 'zcode',
    };
    r.files.push(f);
    return adornFile(f);
  });
}

/* ================= 交付物：link 已有文件/文件夹 ================= */
function resolveLinkPath(rel) {
  if (!CFG.deliverablesRoot) throw err(400, 'DELIVERABLES_ROOT not configured on server');
  const rootReal = fs.realpathSync(CFG.deliverablesRoot);
  const abs = path.resolve(CFG.deliverablesRoot, rel);
  let real;
  try { real = fs.realpathSync(abs); }
  catch (e) { throw err(404, 'path not found under DELIVERABLES_ROOT: ' + rel); }
  const relReal = path.relative(rootReal, real);
  if (!relReal || relReal.startsWith('..') || path.isAbsolute(relReal))
    throw err(400, 'path outside DELIVERABLES_ROOT');
  const st = fs.statSync(real);
  return {
    abs: real,
    rel: relReal.replace(/\\/g, '/'),
    isDir: st.isDirectory(),
    size: st.isDirectory() ? 0 : st.size,
  };
}
export function addFileLink(taskId, data) {
  try { checkTask(taskId); } catch (e) { return Promise.reject(e); }
  const d = data || {};
  const rel = str(d.path);
  if (!rel) return Promise.reject(err(400, 'path required'));
  let info;
  try { info = resolveLinkPath(rel); } catch (e) { return Promise.reject(e); }
  const name = str(d.name, path.basename(info.abs));
  return mutate(function (draft) {
    const r = recOf(draft, taskId);
    let f = r.files.find(x => x.storage === 'link' && x.path === info.rel && !x.deletedAt);
    if (f) return adornFile(f);
    f = {
      id: newId(), kind: 'file', storage: 'link', path: info.rel,
      name, size: info.size, mime: info.isDir ? 'inode/directory' : guessMime(name),
      isDir: info.isDir, note: noteOf(d.note),
      addedAt: now(), addedBy: 'zcode',
    };
    r.files.push(f);
    return adornFile(f);
  });
}

/* ================= 修改 / 删除 ================= */
export function patchAttachment(taskId, attachmentId, patch) {
  return mutate(function (draft) {
    const r = draft.tasks[taskKey(taskId)];
    if (!r) throw err(404, 'task attachment record not found');
    const lists = [r.papers || [], r.files || [], r.links || []];
    let hit = null;
    lists.forEach(list => list.forEach(x => { if (x.id === attachmentId && !x.deletedAt) hit = x; }));
    if (!hit) throw err(404, 'attachment not found');
    const p = patch || {};
    if (p.note != null) hit.note = noteOf(p.note);
    if (p.title != null && hit.kind !== 'file') hit.title = str(p.title, hit.title);
    if (p.status != null && hit.kind === 'paper') hit.status = normStatus(p.status, hit.status);
    hit.updatedAt = now();
    return hit.kind === 'paper' ? adornPaper(hit) : (hit.kind === 'file' ? adornFile(hit) : Object.assign({}, hit));
  });
}
export function deleteAttachment(taskId, attachmentId) {
  return mutate(function (draft) {
    const r = draft.tasks[taskKey(taskId)];
    if (!r) throw err(404, 'task attachment record not found');
    const lists = [r.papers || [], r.files || [], r.links || []];
    let hit = null;
    lists.forEach(list => list.forEach(x => { if (x.id === attachmentId && !x.deletedAt) hit = x; }));
    if (!hit) throw err(404, 'attachment not found');
    hit.deletedAt = now();
    return { ok: true, id: attachmentId };
  });
}

/* ================= 下载 ================= */
export function getDownload(attachmentId) {
  let hit = null;
  Object.keys(manifest.tasks || {}).forEach(function (taskId) {
    (manifest.tasks[taskId].files || []).forEach(function (f) {
      if (f.id === attachmentId && !f.deletedAt) hit = f;
    });
  });
  if (!hit) return null;
  if (hit.isDir) return { dir: true, name: hit.name, path: hit.path };
  let abs;
  if (hit.storage === 'copy') {
    abs = path.join(CFG.filesDir, hit.fileId, hit.safeName || safeName(hit.name));
  } else if (hit.storage === 'link') {
    if (!CFG.deliverablesRoot) return null;
    try {
      const rootReal = fs.realpathSync(CFG.deliverablesRoot);
      abs = fs.realpathSync(path.resolve(CFG.deliverablesRoot, hit.path));
      const rel = path.relative(rootReal, abs);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
    } catch (_) { return null; }
  } else return null;
  if (!fs.existsSync(abs)) return null;
  return {
    dir: false,
    abs,
    name: hit.name,
    mime: hit.mime || guessMime(hit.name),
    inline: isInlineMime(hit.mime || guessMime(hit.name)),
  };
}
export function getDownloadMeta(attachmentId) {
  let hit = null;
  Object.keys(manifest.tasks || {}).forEach(function (taskId) {
    (manifest.tasks[taskId].files || []).forEach(function (f) {
      if (f.id === attachmentId && !f.deletedAt) hit = f;
    });
  });
  return hit;
}
