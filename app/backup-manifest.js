/**
 * backup-manifest.js · 切片 4 全量备份 manifest（schema: lxp-full-backup/1，固定 6 键）
 * ------------------------------------------------------------
 * writeFullBackupManifest(partialDir)：在 .partial-full-* 内、rename 成 full-* 之前写好 manifest.json；
 *   校验 data.json / attachments.json 可 JSON parse、paper-library 已初始化、拒绝 symlink。
 * verifyFullBackupManifest(fullDir)：恢复前严格校验文件集合、每文件 sha256/bytes、counts 与 JSON 可 parse。
 * walkFilesRecursive(dir)：递归列出文件（遇到 symlink 抛错），按 posix relPath 字典序返回。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MANIFEST_SCHEMA = 'lxp-full-backup/1';
const PAPER_LIBRARY_DIRS = ['papers', 'pdfs', '_trash', '_quarantine', '_audit'];

function errCode(code, message, extra) {
  const e = new Error(message);
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}
function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch (_) { return false; }
}
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (_) { return false; }
}

export function walkFilesRecursive(dir) {
  if (typeof dir !== 'string' || !dir || !fs.existsSync(dir) || !isDir(dir))
    throw errCode('backup_dir_missing', 'backup directory missing: ' + String(dir));
  const out = [];
  function walk(absDir, relPrefix) {
    let ents;
    try { ents = fs.readdirSync(absDir, { withFileTypes: true }); }
    catch (e) { throw errCode('backup_dir_missing', 'backup directory unreadable: ' + relPrefix); }
    for (const ent of ents) {
      const abs = path.join(absDir, ent.name);
      const rel = relPrefix ? relPrefix + '/' + ent.name : ent.name;
      if (ent.isSymbolicLink())
        throw errCode('backup_symlink_forbidden', 'symlink forbidden in backup tree: ' + rel, { path: rel });
      if (ent.isDirectory()) { walk(abs, rel); continue; }
      if (ent.isFile()) {
        const st = fs.statSync(abs);
        out.push({ relPath: rel, absPath: abs, bytes: st.size });
      }
    }
  }
  walk(dir, '');
  out.sort(function (a, b) { return a.relPath < b.relPath ? -1 : (a.relPath > b.relPath ? 1 : 0); });
  return out;
}

function readJsonObjectFile(file, label) {
  if (!isFile(file)) throw errCode('backup_source_invalid', label + ' 缺失：' + path.basename(file));
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw errCode('backup_source_invalid', label + ' 不可读：' + e.message); }
  let obj;
  try { obj = JSON.parse(text); }
  catch (e) { throw errCode('backup_source_invalid', label + ' 不是合法 JSON'); }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj))
    throw errCode('backup_source_invalid', label + ' 顶层必须是 JSON 对象');
  return obj;
}

export function writeFullBackupManifest(partialDir, now = () => new Date()) {
  if (typeof partialDir !== 'string' || !partialDir)
    throw errCode('backup_source_invalid', 'backup partialDir missing');
  const dir = path.resolve(partialDir);
  if (!isDir(dir))
    throw errCode('backup_source_invalid', 'backup partialDir missing or not directory');
  readJsonObjectFile(path.join(dir, 'data.json'), 'data.json');
  readJsonObjectFile(path.join(dir, 'attachments.json'), 'attachments.json');
  const plDir = path.join(dir, 'paper-library');
  if (!isDir(plDir))
    throw errCode('backup_paper_library_invalid', 'paper-library directory missing in partial backup');
  let initialized = false;
  for (const name of PAPER_LIBRARY_DIRS) {
    if (isDir(path.join(plDir, name))) { initialized = true; break; }
  }
  if (!initialized)
    throw errCode('backup_paper_library_invalid', 'paper-library looks uninitialized (no runtime directories)');

  const all = walkFilesRecursive(dir).filter(function (f) { return f.relPath !== 'manifest.json'; });
  let totalBytes = 0;
  let plFiles = 0;
  const files = all.map(function (f) {
    let buf;
    try { buf = fs.readFileSync(f.absPath); }
    catch (e) { throw errCode('backup_source_invalid', 'file unreadable: ' + f.relPath); }
    totalBytes += buf.length;
    if (f.relPath.startsWith('paper-library/')) plFiles++;
    return { path: f.relPath, sha256: sha256hex(buf), bytes: buf.length };
  });
  const nowVal = typeof now === 'function' ? now() : now;
  const d = nowVal instanceof Date ? nowVal : new Date(nowVal == null ? Date.now() : nowVal);
  const createdAt = isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  const manifest = {
    schema: MANIFEST_SCHEMA,
    createdAt,
    includes: {
      dataJson: true,
      attachmentsJson: true,
      filesDir: isDir(path.join(dir, 'files')),
      paperLibrary: true,
    },
    counts: {
      files: files.length,
      bytes: totalBytes,
      paperLibraryFiles: plFiles,
    },
    files,
    tool: 'deploy/backup-lxp-data.mjs',
  };
  const manifestPath = path.join(dir, 'manifest.json');
  const tmp = manifestPath + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try {
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, manifestPath);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw errCode('backup_manifest_write_failed', 'manifest.json 写入失败：' + (e && e.message || e));
  }
  return manifest;
}

export function verifyFullBackupManifest(fullDir) {
  if (typeof fullDir !== 'string' || !fullDir)
    throw errCode('backup_manifest_invalid', '备份目录不存在或不是目录');
  const dir = path.resolve(fullDir);
  if (!isDir(dir))
    throw errCode('backup_manifest_invalid', '备份目录不存在或不是目录');
  const manifestPath = path.join(dir, 'manifest.json');
  if (!isFile(manifestPath))
    throw errCode('backup_manifest_invalid', 'manifest.json 缺失');
  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch (e) { throw errCode('backup_manifest_invalid', 'manifest.json 不是合法 JSON'); }
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest))
    throw errCode('backup_manifest_invalid', 'manifest.json 结构非法');
  if (manifest.schema !== MANIFEST_SCHEMA)
    throw errCode('backup_manifest_invalid', 'manifest.schema 非法');
  if (!manifest.includes || typeof manifest.includes !== 'object' || manifest.includes.paperLibrary !== true)
    throw errCode('backup_manifest_invalid', 'manifest.includes.paperLibrary 必须为 true');
  if (!Array.isArray(manifest.files))
    throw errCode('backup_manifest_invalid', 'manifest.files 必须是数组');
  if (!manifest.counts || typeof manifest.counts !== 'object' || Array.isArray(manifest.counts) ||
      !Number.isInteger(manifest.counts.files) || !Number.isInteger(manifest.counts.bytes) ||
      !Number.isInteger(manifest.counts.paperLibraryFiles))
    throw errCode('backup_manifest_invalid', 'manifest.counts 非法');

  const manifestPaths = new Set();
  const files = [];
  for (const f of manifest.files) {
    if (!f || typeof f !== 'object' || Array.isArray(f) ||
        typeof f.path !== 'string' || !f.path ||
        typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256) ||
        !Number.isInteger(f.bytes) || f.bytes < 0)
      throw errCode('backup_manifest_invalid', 'manifest.files 条目非法');
    if (f.path.startsWith('/') || f.path.includes('\\') || f.path.split('/').some(function (s) { return s === '' || s === '.' || s === '..'; }))
      throw errCode('backup_manifest_invalid', 'manifest.files 路径非法：' + f.path);
    if (manifestPaths.has(f.path))
      throw errCode('backup_manifest_invalid', 'manifest.files 含重复 path：' + f.path);
    manifestPaths.add(f.path);
    files.push(f);
  }

  const actual = walkFilesRecursive(dir).filter(function (f) { return f.relPath !== 'manifest.json'; });
  const actualMap = new Map();
  for (const f of actual) actualMap.set(f.relPath, f);
  const actualPaperLibFiles = actual.filter(function (f) { return f.relPath.startsWith('paper-library/'); }).length;

  let totalBytes = 0;
  for (const f of files) {
    const a = actualMap.get(f.path);
    if (!a) throw errCode('backup_file_missing', '备份缺少文件：' + f.path, { path: f.path });
    let buf;
    try { buf = fs.readFileSync(a.absPath); }
    catch (e) { throw errCode('backup_file_missing', '备份文件不可读：' + f.path, { path: f.path }); }
    if (buf.length !== f.bytes || sha256hex(buf) !== f.sha256)
      throw errCode('backup_hash_mismatch', '备份文件 sha256/大小不符：' + f.path, { path: f.path });
    totalBytes += buf.length;
  }
  for (const f of actual) {
    if (!manifestPaths.has(f.relPath))
      throw errCode('backup_unlisted_file', '备份含未在 manifest 声明的文件：' + f.relPath, { path: f.relPath });
  }
  if (manifest.counts.files !== files.length ||
      manifest.counts.bytes !== totalBytes ||
      manifest.counts.paperLibraryFiles !== actualPaperLibFiles)
    throw errCode('backup_manifest_invalid', 'manifest.counts 与实际不一致');
  if (!actualMap.has('data.json') || !actualMap.has('attachments.json'))
    throw errCode('backup_manifest_invalid', '备份缺少 data.json 或 attachments.json');
  readJsonObjectFile(actualMap.get('data.json').absPath, 'data.json');
  readJsonObjectFile(actualMap.get('attachments.json').absPath, 'attachments.json');
  return { ok: true, checkedFiles: files.length, totalBytes };
}
