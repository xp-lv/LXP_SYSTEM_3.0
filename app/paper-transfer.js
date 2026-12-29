/**
 * paper-transfer.js · 切片 4 批量导出 zip / 安全解包 / 两阶段导入 / 旧导出目录导入
 * ------------------------------------------------------------
 * - readZipEntries：全量安全校验（EOCD/中央目录/local 头交叉、路径白名单、symlink 拒绝、
 *   method 0/8、maxOutputLength 防 zip bomb、CRC、重名）。
 * - assembleBatchZip：复用 paper-zip.js 的 collectPaperEntries，共享 PDF 只打一份。
 * - runImportZip：阶段 1 纯校验零落盘；阶段 2 调 store.writeImportedPaperBundle。
 * - importLegacyExportDir：复用 paper-schema-migrate.js 的 legacy 归一化规则。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import {
  _internalFormat,
  getRootDir,
  noteIdExistsAnywhere,
  paperIdExistsAnywhere,
  validateImportedPaperBundle,
  writeImportedPaperBundle,
} from './paper-library-store.js';
import {
  crc32,
  buildZip,
  collectPaperEntries,
} from './paper-zip.js';
import {
  parseLegacyFrontMatter,
  normalizeLegacyPaper,
  normalizeLegacyNote,
} from './paper-schema-migrate.js';

const MANIFEST_SCHEMA = 'lxp-paper-manifest/1';
const FORMAT_VERSION = 1;
const PDF_HEX_RE = /^[0-9a-f]{64}$/;
const NOTE_FILE_RE = /^pn_[A-Za-z0-9-]+\.md$/;
const PAPER_ID_RE = /^p_[A-Za-z0-9-]+$/;
const NOTE_ID_RE = /^pn_[A-Za-z0-9-]+$/;
const NOTE_MAX_BYTES = 512 * 1024;

function fail(status, code, message, extra) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sameStringSet(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
/* 大小写不敏感文件系统（Windows/macOS 默认）上，仅大小写不同的 id 会落到同一目录/文件；
   包内唯一性与目标路径冲突一律按折叠后的小写键判定，保证跨平台确定性。 */
function foldId(id) {
  return String(id == null ? '' : id).toLowerCase();
}
/* 与 store writeImportedPaperBundle 同一判据：序列化后的 .md 字节数 ≤512KB */
function assertNoteSerializedSize(front, body, label) {
  const text = _internalFormat.serializeNote(front, body);
  if (Buffer.byteLength(text, 'utf8') > NOTE_MAX_BYTES)
    throw fail(413, 'note_too_large', '笔记超过 512KB 上限：' + (label || front.id));
  return text;
}

/* ================= zip reader ================= */
export function readZipEntries(zipBuffer, limits = {}) {
  const maxEntries = limits.maxEntries != null ? limits.maxEntries : 20000;
  const maxEntryBytes = limits.maxEntryBytes != null ? limits.maxEntryBytes : 100 * 1024 * 1024;
  const maxTotal = limits.maxTotalUncompressed != null ? limits.maxTotalUncompressed : 1024 * 1024 * 1024;
  if (!Buffer.isBuffer(zipBuffer) || zipBuffer.length < 22)
    throw fail(422, 'zip_invalid', 'zip 数据非法');
  const len = zipBuffer.length;
  let eocd = -1;
  const minPos = Math.max(0, len - 22 - 65535);
  for (let i = len - 22; i >= minPos; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw fail(422, 'zip_invalid', '找不到 zip EOCD');
  const commentLen = zipBuffer.readUInt16LE(eocd + 20);
  if (eocd + 22 + commentLen !== len) throw fail(422, 'zip_invalid', 'zip 尾部长度不符');
  const diskNo = zipBuffer.readUInt16LE(eocd + 4);
  const cdDisk = zipBuffer.readUInt16LE(eocd + 6);
  if (diskNo !== 0 || cdDisk !== 0) throw fail(422, 'zip_unsupported', '不支持分卷 zip');
  const entriesDisk = zipBuffer.readUInt16LE(eocd + 8);
  const entryCount = zipBuffer.readUInt16LE(eocd + 10);
  if (entryCount === 0xffff || entriesDisk === 0xffff) throw fail(422, 'zip_unsupported', '不支持 ZIP64');
  if (entriesDisk !== entryCount) throw fail(422, 'zip_unsupported', '不支持分卷 zip');
  if (entryCount === 0) throw fail(422, 'zip_invalid', 'zip 无条目');
  if (entryCount > maxEntries) throw fail(422, 'zip_too_many_entries', 'zip 条目数超过上限');
  const cdSize = zipBuffer.readUInt32LE(eocd + 12);
  const cdOffset = zipBuffer.readUInt32LE(eocd + 16);
  if (cdOffset + cdSize > eocd || cdOffset > len) throw fail(422, 'zip_invalid', '中央目录越界');
  const cdEnd = cdOffset + cdSize;
  const map = new Map();
  let pos = cdOffset;
  let totalUncomp = 0;

  for (let idx = 0; idx < entryCount; idx++) {
    if (pos + 46 > cdEnd) throw fail(422, 'zip_invalid', '中央目录记录越界');
    if (zipBuffer.readUInt32LE(pos) !== 0x02014b50) throw fail(422, 'zip_invalid', '中央目录签名非法');
    const flags = zipBuffer.readUInt16LE(pos + 8);
    const method = zipBuffer.readUInt16LE(pos + 10);
    const crc = zipBuffer.readUInt32LE(pos + 16);
    const compSize = zipBuffer.readUInt32LE(pos + 20);
    const uncompSize = zipBuffer.readUInt32LE(pos + 24);
    const nameLen = zipBuffer.readUInt16LE(pos + 28);
    const extraLen = zipBuffer.readUInt16LE(pos + 30);
    const commentLenC = zipBuffer.readUInt16LE(pos + 32);
    const extAttr = zipBuffer.readUInt32LE(pos + 38) >>> 0;
    const localOffset = zipBuffer.readUInt32LE(pos + 42);
    if (pos + 46 + nameLen + extraLen + commentLenC > cdEnd)
      throw fail(422, 'zip_invalid', '中央目录字段越界');
    const nameBytes = zipBuffer.subarray(pos + 46, pos + 46 + nameLen);
    pos += 46 + nameLen + extraLen + commentLenC;

    if (nameBytes.length === 0 || nameBytes.length > 1024)
      throw fail(422, 'zip_slip', 'zip 条目名长度非法');
    const name = nameBytes.toString('utf8');
    if (/[\u0000-\u001f]/.test(name)) throw fail(422, 'zip_slip', 'zip 条目名含控制字符：' + JSON.stringify(name));
    if (name.includes('\\')) throw fail(422, 'zip_slip', 'zip 条目名含反斜杠：' + name);
    if (name.startsWith('/')) throw fail(422, 'zip_slip', 'zip 条目名不能以 / 开头：' + name);
    if (/^[A-Za-z]:/.test(name)) throw fail(422, 'zip_slip', 'zip 条目名不能含盘符：' + name);
    const isDirName = name.endsWith('/');
    const trimmed = isDirName ? name.slice(0, -1) : name;
    if (!trimmed) throw fail(422, 'zip_slip', 'zip 条目名非法');
    const segs = trimmed.split('/');
    if (segs.some(function (s) { return s === '' || s === '.' || s === '..'; }))
      throw fail(422, 'zip_slip', 'zip 条目含非法路径段：' + name);

    const unixMode = (extAttr >>> 16) & 0o170000;
    if (unixMode === 0o120000) throw fail(422, 'zip_symlink_forbidden', 'zip 禁止 symlink 条目：' + name);
    if (isDirName || unixMode === 0o040000) continue; /* 目录占位条目忽略 */

    if (flags & 0x0001) throw fail(422, 'zip_unsupported', '不支持加密 zip 条目');
    if (method !== 0 && method !== 8) throw fail(422, 'zip_unsupported_method', '不支持的 zip 压缩方法：' + method);
    if (uncompSize > maxEntryBytes) throw fail(422, 'zip_entry_too_large', 'zip 条目超过大小上限：' + name);

    if (localOffset + 30 > len || localOffset >= cdOffset)
      throw fail(422, 'zip_invalid', 'local header 越界：' + name);
    if (zipBuffer.readUInt32LE(localOffset) !== 0x04034b50)
      throw fail(422, 'zip_invalid', 'local header 签名非法：' + name);
    const localMethod = zipBuffer.readUInt16LE(localOffset + 8);
    if (localMethod !== method) throw fail(422, 'zip_invalid', 'local/central method 不一致：' + name);
    const localNameLen = zipBuffer.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localOffset + 28);
    if (localOffset + 30 + localNameLen > len)
      throw fail(422, 'zip_invalid', 'local name 越界：' + name);
    const localName = zipBuffer.subarray(localOffset + 30, localOffset + 30 + localNameLen);
    if (!localName.equals(nameBytes)) throw fail(422, 'zip_invalid', 'local/central 文件名不一致：' + name);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compSize;
    if (dataStart > len || dataEnd > len || dataEnd > cdOffset)
      throw fail(422, 'zip_invalid', '条目数据区越界：' + name);
    const comp = zipBuffer.subarray(dataStart, dataEnd);

    let out;
    if (method === 0) {
      out = Buffer.from(comp);
      if (out.length !== uncompSize)
        throw fail(422, 'zip_size_mismatch', 'zip 条目解压大小不符：' + name);
    } else {
      const remain = maxTotal - totalUncomp;
      if (remain < 0) throw fail(422, 'zip_total_too_large', 'zip 解压总量超过上限');
      const cap = Math.min(maxEntryBytes, remain) + 1;
      try {
        out = zlib.inflateRawSync(comp, { maxOutputLength: cap });
      } catch (e) {
        const msg = String(e && e.message || '');
        if (e && (e.code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|buffer.{0,10}too large/i.test(msg))) {
          if (uncompSize > maxEntryBytes) throw fail(422, 'zip_entry_too_large', 'zip 条目超过大小上限：' + name);
          if (uncompSize > remain) throw fail(422, 'zip_total_too_large', 'zip 解压总量超过上限');
          throw fail(422, 'zip_entry_too_large', 'zip 条目解压超过上限：' + name);
        }
        throw fail(422, 'zip_inflate_failed', 'zip 条目解压失败：' + name);
      }
      if (out.length > maxEntryBytes) throw fail(422, 'zip_entry_too_large', 'zip 条目超过大小上限：' + name);
      if (out.length > remain) throw fail(422, 'zip_total_too_large', 'zip 解压总量超过上限');
      if (out.length !== uncompSize)
        throw fail(422, 'zip_size_mismatch', 'zip 条目解压大小不符：' + name);
    }
    if ((crc32(out) >>> 0) !== (crc >>> 0))
      throw fail(422, 'zip_crc_mismatch', 'zip 条目 CRC 不符：' + name, { path: name });
    totalUncomp += out.length;
    if (totalUncomp > maxTotal) throw fail(422, 'zip_total_too_large', 'zip 解压总量超过上限');
    if (map.has(name)) throw fail(422, 'zip_duplicate_entry', 'zip 条目重名：' + name);
    map.set(name, Buffer.from(out));
  }
  if (pos !== cdEnd) throw fail(422, 'zip_invalid', '中央目录长度不符');
  return map;
}

/* ================= 批量导出 ================= */
function parseExportArgs(input) {
  const inp = input && typeof input === 'object' ? input : {};
  const hasPaperIds = Object.prototype.hasOwnProperty.call(inp, 'paperIds') && inp.paperIds !== undefined;
  let paperIds = null;
  let scope = null;
  let tag = null;
  if (hasPaperIds) {
    const raw = inp.paperIds;
    let list;
    if (Array.isArray(raw)) list = raw;
    else if (typeof raw === 'string') list = raw.split(',');
    else throw fail(422, 'invalid_export_args', 'paperIds 必须是字符串数组');
    const ids = [];
    const seen = new Set();
    for (const x of list) {
      if (typeof x !== 'string') throw fail(422, 'invalid_export_args', 'paperIds 元素必须是字符串');
      const id = x.trim();
      if (!id) continue;
      if (!PAPER_ID_RE.test(id)) throw fail(422, 'invalid_export_args', 'paperIds 非法：' + id);
      if (!seen.has(id)) { seen.add(id); ids.push(id); }
    }
    paperIds = ids;
  } else {
    const sc = inp.scope == null || inp.scope === '' ? 'all' : inp.scope;
    if (sc !== 'all' && sc !== 'tag') throw fail(422, 'invalid_export_args', 'scope 非法');
    scope = sc;
    if (scope === 'tag') {
      if (typeof inp.tag !== 'string' || !inp.tag.trim())
        throw fail(422, 'invalid_export_args', 'scope=tag 需要非空 tag');
      tag = inp.tag.trim();
    }
  }
  let includePdf = true;
  if (inp.includePdf !== undefined && inp.includePdf !== null && inp.includePdf !== '') {
    const v = inp.includePdf;
    if (typeof v === 'boolean') includePdf = v;
    else if (v === '1' || v === 'true') includePdf = true;
    else if (v === '0' || v === 'false') includePdf = false;
    else throw fail(422, 'invalid_include_pdf', 'includePdf 非法');
  }
  return { paperIds, scope, tag, includePdf };
}

export function assembleBatchZip(store, queryOrBody) {
  const args = parseExportArgs(queryOrBody);
  let ids = [];
  if (args.paperIds !== null) {
    if (args.paperIds.length === 0)
      throw fail(404, 'no_papers_to_export', '没有可导出的论文');
    ids = args.paperIds.slice().sort();
    for (const id of ids) {
      try { store.getPaper(id); }
      catch (e) {
        if (e && e.status === 404)
          throw fail(404, 'paper_not_found', 'paper not found: ' + id, { paperId: id });
        throw e;
      }
    }
  } else if (args.scope === 'tag') {
    const list = store.listPapers({ tag: args.tag });
    if (!list.length) throw fail(404, 'no_papers_to_export', '没有可导出的论文');
    ids = list.map(function (p) { return p.id; }).sort();
  } else {
    const list = store.listPapers({});
    if (!list.length) throw fail(404, 'no_papers_to_export', '没有可导出的论文');
    ids = list.map(function (p) { return p.id; }).sort();
  }

  const exportedAtDate = new Date();
  const exportedAt = exportedAtDate.toISOString();
  const buffers = new Map();
  const pdfMap = new Map();
  const papers = [];
  let notesCount = 0;
  let linksCount = 0;
  let layoutNotesCount = 0;

  for (const id of ids) {
    const col = collectPaperEntries(store, id, { includePdf: args.includePdf });
    for (const [p, b] of col.entries) buffers.set(p, b);
    if (args.includePdf && col.pdf) {
      if (!pdfMap.has(col.pdf.hex)) pdfMap.set(col.pdf.hex, col.pdf.buffer);
    }
    notesCount += col.noteIds.length;
    linksCount += col.linksCount;
    layoutNotesCount += col.layoutNotesCount;
    papers.push({
      paperId: col.paperId,
      dir: col.dir,
      noteIds: col.noteIds.slice(),
      hasPdf: !!(args.includePdf && col.pdf),
      pdfId: col.pdfId || null,
    });
  }
  for (const [hex, buf] of pdfMap) buffers.set('pdfs/' + hex + '.pdf', buf);

  const paths = [...buffers.keys()].sort(function (a, b) { return a < b ? -1 : (a > b ? 1 : 0); });
  const files = paths.map(function (p) {
    const buf = buffers.get(p);
    return { path: p, sha256: sha256hex(buf), bytes: buf.length };
  });
  const manifest = {
    schema: MANIFEST_SCHEMA,
    formatVersion: FORMAT_VERSION,
    scope: (args.paperIds !== null || args.scope === 'tag') ? 'selection' : 'library',
    paperId: null,
    paperLibrarySchema: 'paper/1',
    exportedAt,
    includePdf: args.includePdf,
    includeDeletedNotes: false,
    papers,
    files,
    counts: {
      papers: papers.length,
      notes: notesCount,
      links: linksCount,
      layoutNotes: layoutNotesCount,
      pdfs: pdfMap.size,
    },
    skipped: [],
  };
  const zipEntries = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8') }];
  for (const p of paths) zipEntries.push({ name: p, data: buffers.get(p) });
  const buffer = buildZip(zipEntries, { date: exportedAtDate });
  return { buffer, manifest };
}

/* ================= 导入 ================= */
const ALLOWED_PKG_PATH_RE = /^(?:manifest\.json|papers\/(p_[A-Za-z0-9-]+)\/(?:paper\.json|layout\.json|links\.json|notes\/pn_[A-Za-z0-9-]+\.md)|pdfs\/([0-9a-f]{64})\.pdf)$/;

export function runImportZip(store, zipBuffer, opts = {}) {
  const o = opts || {};
  const dryRun = o.dryRun === true;
  const onConflict = o.onConflict == null || o.onConflict === '' ? 'skip' : o.onConflict;
  if (onConflict !== 'skip' && onConflict !== 'rename')
    throw fail(422, 'invalid_on_conflict', 'onConflict 非法');
  const actor = o.actor || 'user';

  const map = readZipEntries(zipBuffer);
  const manifestBuf = map.get('manifest.json');
  if (!manifestBuf) throw fail(422, 'manifest_missing', 'zip 缺少 manifest.json');
  let manifest;
  try { manifest = JSON.parse(manifestBuf.toString('utf8')); }
  catch (e) { throw fail(422, 'manifest_invalid_json', 'manifest.json 不是合法 JSON'); }
  if (!isPlainObject(manifest)) throw fail(422, 'manifest_invalid', 'manifest.json 结构非法');
  if (manifest.formatVersion !== FORMAT_VERSION)
    throw fail(422, 'unsupported_manifest_version', '不支持的 manifest formatVersion');
  if (manifest.schema !== MANIFEST_SCHEMA)
    throw fail(422, 'manifest_schema_invalid', 'manifest schema 非法');
  if (!Array.isArray(manifest.papers) || !manifest.papers.length)
    throw fail(422, 'manifest_invalid', 'manifest.papers 非法');
  if (!Array.isArray(manifest.files))
    throw fail(422, 'manifest_invalid', 'manifest.files 非法');

  /* manifest.files 与 zip 条目双向核对 */
  const listed = new Map();
  for (const f of manifest.files) {
    if (!isPlainObject(f) || typeof f.path !== 'string' || !f.path ||
        typeof f.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(f.sha256) ||
        !Number.isInteger(f.bytes) || f.bytes < 0 || f.path === 'manifest.json')
      throw fail(422, 'manifest_invalid', 'manifest.files 条目非法');
    if (listed.has(f.path)) throw fail(422, 'manifest_invalid', 'manifest.files 含重复 path：' + f.path);
    listed.set(f.path, f);
  }
  for (const [p, f] of listed) {
    if (!map.has(p)) throw fail(422, 'manifest_file_missing', 'manifest 声明的文件缺失：' + p, { path: p });
    const buf = map.get(p);
    if (buf.length !== f.bytes || sha256hex(buf) !== f.sha256)
      throw fail(422, 'manifest_hash_mismatch', '文件与 manifest 声明不符：' + p, { path: p });
  }
  for (const p of map.keys()) {
    if (p === 'manifest.json') continue;
    if (!listed.has(p))
      throw fail(422, 'manifest_unlisted_files', 'zip 含未在 manifest 声明的文件：' + p, { path: p });
  }
  /* 路径白名单（防夹带） */
  for (const p of map.keys()) {
    if (!ALLOWED_PKG_PATH_RE.test(p))
      throw fail(422, 'unexpected_package_entry', '包内路径不在允许范围：' + p, { path: p });
  }

  const parsedPapers = [];
  const usedNoteIds = new Set();
  const seenPaperIds = new Set();
  for (const mp of manifest.papers) {
    if (!isPlainObject(mp)) throw fail(422, 'manifest_invalid', 'manifest.papers 条目非法');
    const pid = mp.paperId;
    if (typeof pid !== 'string' || !PAPER_ID_RE.test(pid))
      throw fail(422, 'manifest_invalid', 'manifest.papers paperId 非法');
    if (seenPaperIds.has(foldId(pid)))
      throw fail(422, 'manifest_invalid', 'manifest.papers paperId 重复（大小写不敏感）：' + pid);
    seenPaperIds.add(foldId(pid));
    if (mp.dir !== 'papers/' + pid)
      throw fail(422, 'manifest_invalid', 'manifest.papers dir 与 paperId 不一致：' + pid);
    const ppath = 'papers/' + pid + '/paper.json';
    if (!map.has(ppath))
      throw fail(422, 'manifest_file_missing', '缺少 paper.json：' + ppath, { path: ppath });
    let rawPaper;
    try { rawPaper = JSON.parse(map.get(ppath).toString('utf8')); }
    catch (e) { throw fail(422, 'paper_invalid', 'paper.json 不是合法 JSON：' + pid); }
    if (!isPlainObject(rawPaper) || rawPaper.id !== pid)
      throw fail(422, 'paper_invalid', 'paper.json 与 paperId 不一致：' + pid);
    let paperObj;
    try { paperObj = _internalFormat.normalizePaper(rawPaper); }
    catch (e) { throw fail(422, 'paper_invalid', 'paper.json 校验失败：' + (e && e.message || e)); }

    const prefix = 'papers/' + pid + '/notes/';
    const notes = [];
    const actualNoteIds = [];
    for (const [key, buf] of map.entries()) {
      if (!key.startsWith(prefix)) continue;
      const fname = key.slice(prefix.length);
      if (!NOTE_FILE_RE.test(fname))
        throw fail(422, 'invalid_note_filename', '笔记文件名非法：' + fname);
      const fileNoteId = fname.slice(0, -3);
      let parsed;
      try { parsed = _internalFormat.parseFrontMatter(buf.toString('utf8')); }
      catch (e) { throw fail(422, e && e.code || 'invalid_note', '笔记解析失败：' + (e && e.message || e)); }
      let norm;
      try { norm = _internalFormat.normalizeNote(parsed.front, parsed.body, paperObj, { allowLegacySummary: true }); }
      catch (e) { throw fail(422, e && e.code || 'invalid_note', '笔记校验失败：' + (e && e.message || e)); }
      if (norm.front.id !== fileNoteId)
        throw fail(422, 'note_id_mismatch', 'note.id 与文件名不一致：' + fname);
      if (usedNoteIds.has(foldId(norm.front.id)))
        throw fail(422, 'duplicate_note_id', 'noteId 重复（大小写不敏感）：' + norm.front.id);
      usedNoteIds.add(foldId(norm.front.id));
      assertNoteSerializedSize(norm.front, norm.body, fname);
      actualNoteIds.push(norm.front.id);
      notes.push({ oldNoteId: norm.front.id, front: norm.front, body: norm.body });
    }
    actualNoteIds.sort();
    if (Array.isArray(mp.noteIds)) {
      const expected = mp.noteIds.map(String).sort();
      if (!sameStringSet(expected, actualNoteIds))
        throw fail(422, 'manifest_invalid', 'manifest.papers[].noteIds 与包内笔记不一致：' + pid);
    }

    let layoutObj = null;
    const lpath = 'papers/' + pid + '/layout.json';
    if (map.has(lpath)) {
      let raw;
      try { raw = JSON.parse(map.get(lpath).toString('utf8')); }
      catch (e) { throw fail(422, 'layout_corrupt', 'layout.json 不是合法 JSON：' + pid); }
      try { layoutObj = _internalFormat.normalizeLayout(raw, pid); }
      catch (e) { throw fail(422, 'layout_corrupt', 'layout.json 校验失败：' + (e && e.message || e)); }
    }
    const kpath = 'papers/' + pid + '/links.json';
    let linksObj;
    if (map.has(kpath)) {
      let raw;
      try { raw = JSON.parse(map.get(kpath).toString('utf8')); }
      catch (e) { throw fail(422, 'links_corrupt', 'links.json 不是合法 JSON：' + pid); }
      try { linksObj = _internalFormat.normalizeLinks(raw, pid); }
      catch (e) { throw fail(422, 'links_corrupt', 'links.json 校验失败：' + (e && e.message || e)); }
    } else {
      linksObj = _internalFormat.defaultLinks(pid);
    }
    parsedPapers.push({
      paperId: pid,
      paper: paperObj,
      notes,
      layout: layoutObj,
      links: linksObj,
    });
  }

  /* 包内 PDF 校验与可用性（包内或目标库 pdfs/；两者都无 → 422） */
  const pkgPdfs = new Map();
  for (const [key, buf] of map.entries()) {
    const m = /^pdfs\/([0-9a-f]{64})\.pdf$/.exec(key);
    if (!m) continue;
    const hex = m[1];
    if (sha256hex(buf) !== hex)
      throw fail(422, 'pdf_hash_mismatch', '包内 PDF 与文件名 sha256 不符：' + key, { path: key });
    pkgPdfs.set(hex, buf);
  }
  for (const pp of parsedPapers) {
    pp.pdf = null;
    if (!pp.paper.pdf) continue;
    const hex = pp.paper.pdf.id.slice(7);
    let buf = pkgPdfs.get(hex) || null;
    if (!buf) {
      const libPath = path.join(getRootDir(), 'pdfs', hex + '.pdf');
      try {
        if (fs.existsSync(libPath)) {
          const b = fs.readFileSync(libPath);
          if (sha256hex(b) === hex) buf = b;
        }
      } catch (_) {}
    }
    if (!buf)
      throw fail(422, 'pdf_missing_in_package_and_library',
        '缺少 PDF 文件（请用 includePdf=1 重新导出或把 PDF 放入库 pdfs 目录）：' + hex);
    pp.pdf = { hex, buffer: buf };
  }

  const allPkgNoteIds = new Set();
  for (const pp of parsedPapers) for (const n of pp.notes) allPkgNoteIds.add(foldId(n.oldNoteId));

  const importedPreview = [];
  const skipped = [];
  const planItems = [];
  const usedNewPaperIds = new Set();
  const usedNewNoteIds = new Set();
  const papersRoot = path.join(getRootDir(), 'papers');

  for (const pp of parsedPapers) {
    let willImport = false;
    let remapped = false;
    let finalPaperId = pp.paperId;
    let reason = null;
    let existingPaperId = null;
    if (onConflict === 'skip') {
      /* 目录存在（即使缺 paper.json 的空壳目录）与 store 判定一致：写入会 409 paper_id_exists，
         阶段 1 必须先归类为 skip 冲突，不能等到阶段 2 才失败。 */
      const paperDirPath = path.join(papersRoot, pp.paperId);
      if (fs.existsSync(paperDirPath)) { reason = 'paper_id_exists'; existingPaperId = pp.paperId; }
      else if (paperIdExistsAnywhere(pp.paperId)) { reason = 'paper_in_trash'; existingPaperId = pp.paperId; }
      else if (pp.notes.some(function (n) { return noteIdExistsAnywhere(n.oldNoteId); })) { reason = 'note_id_conflict'; }
      else willImport = true;
    } else {
      willImport = true;
      remapped = true;
    }
    if (!willImport) {
      skipped.push({
        paperId: pp.paperId,
        reason,
        ...(existingPaperId ? { existingPaperId } : {}),
      });
      continue;
    }
    if (remapped) {
      let newPid;
      do {
        newPid = 'p_' + crypto.randomUUID();
      } while (paperIdExistsAnywhere(newPid) || usedNewPaperIds.has(foldId(newPid)) || seenPaperIds.has(foldId(newPid)) ||
        fs.existsSync(path.join(papersRoot, newPid)));
      usedNewPaperIds.add(foldId(newPid));
      finalPaperId = newPid;
      const noteIdMap = {};
      for (const n of pp.notes) {
        let newNid;
        do {
          newNid = 'pn_' + crypto.randomUUID();
        } while (noteIdExistsAnywhere(newNid) || usedNewNoteIds.has(foldId(newNid)) ||
          allPkgNoteIds.has(foldId(newNid)) || usedNoteIds.has(foldId(newNid)));
        usedNewNoteIds.add(foldId(newNid));
        noteIdMap[n.oldNoteId] = newNid;
      }
      let newPaper;
      try { newPaper = _internalFormat.normalizePaper(Object.assign({}, pp.paper, { id: finalPaperId })); }
      catch (e) { throw fail(422, 'paper_invalid', '重映射 paper 校验失败：' + (e && e.message || e)); }
      const newNotes = pp.notes.map(function (n) {
        const f = Object.assign({}, n.front, { id: noteIdMap[n.oldNoteId], paper: finalPaperId });
        let norm;
        try { norm = _internalFormat.normalizeNote(f, n.body, newPaper, { allowLegacySummary: true }); }
        catch (e) { throw fail(422, e && e.code || 'invalid_note', '重映射笔记校验失败：' + (e && e.message || e)); }
        assertNoteSerializedSize(norm.front, norm.body, noteIdMap[n.oldNoteId]);
        return { front: norm.front, body: norm.body };
      });
      let newLayout = null;
      if (pp.layout) {
        const notesOut = {};
        for (const k of Object.keys(pp.layout.notes || {})) {
          if (noteIdMap[k]) notesOut[noteIdMap[k]] = pp.layout.notes[k];
        }
        try {
          newLayout = _internalFormat.normalizeLayout(
            Object.assign({}, pp.layout, { paper: finalPaperId, notes: notesOut }), finalPaperId);
        } catch (e) { throw fail(422, 'layout_corrupt', '重映射 layout 校验失败：' + (e && e.message || e)); }
      }
      let newLinks;
      try {
        const mapped = (pp.links.links || [])
          .filter(function (l) { return noteIdMap[l.from] && noteIdMap[l.to]; })
          .map(function (l) {
            return {
              id: 'l_' + crypto.randomUUID(),
              from: noteIdMap[l.from],
              to: noteIdMap[l.to],
              type: l.type,
              label: l.label,
              createdAt: l.createdAt,
              updatedAt: l.updatedAt,
            };
          });
        newLinks = _internalFormat.normalizeLinks({
          schema: 'paper-links/1',
          paper: finalPaperId,
          links: mapped,
          updatedAt: pp.links.updatedAt,
        }, finalPaperId);
      } catch (e) { throw fail(422, 'links_corrupt', '重映射 links 校验失败：' + (e && e.message || e)); }
      const bundle = {
        paper: newPaper,
        notes: newNotes,
        layout: newLayout,
        links: newLinks,
        pdfs: pp.pdf ? [{ hex: pp.pdf.hex, buffer: pp.pdf.buffer }] : [],
      };
      planItems.push({ paperId: pp.paperId, finalPaperId, remapped: true, bundle });
      importedPreview.push({ paperId: pp.paperId, finalPaperId, remapped: true });
    } else {
      const pkgNoteSet = new Set(pp.notes.map(function (n) { return n.oldNoteId; }));
      const originalLinks = pp.links.links || [];
      const kept = originalLinks.filter(function (l) { return pkgNoteSet.has(l.from) && pkgNoteSet.has(l.to); });
      const linksDropped = originalLinks.length - kept.length;
      let linksDoc;
      try {
        linksDoc = _internalFormat.normalizeLinks({
          schema: 'paper-links/1',
          paper: pp.paperId,
          links: kept,
          updatedAt: pp.links.updatedAt,
        }, pp.paperId);
      } catch (e) { throw fail(422, 'links_corrupt', 'links 校验失败：' + (e && e.message || e)); }
      const bundle = {
        paper: pp.paper,
        notes: pp.notes.map(function (n) { return { front: n.front, body: n.body }; }),
        layout: pp.layout || null,
        links: linksDoc,
        pdfs: pp.pdf ? [{ hex: pp.pdf.hex, buffer: pp.pdf.buffer }] : [],
      };
      planItems.push({ paperId: pp.paperId, finalPaperId: pp.paperId, remapped: false, bundle, linksDropped });
      importedPreview.push({
        paperId: pp.paperId,
        finalPaperId: pp.paperId,
        remapped: false,
        ...(linksDropped ? { linksDropped } : {}),
      });
    }
  }

  /* 阶段 1 全量写前校验：所有待导入 bundle 先过 store 写前同一套只读校验
     （paper/note 冲突、笔记序列化大小、layout/links、PDF 字节与库内 PDF），任一失败绝不进入阶段 2。 */
  for (const item of planItems) validateImportedPaperBundle(item.bundle);

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      imported: importedPreview,
      skipped,
      wouldRenameCount: importedPreview.filter(function (x) { return x.remapped; }).length,
      manifestFormatVersion: FORMAT_VERSION,
    };
  }

  const imported = [];
  for (const item of planItems) {
    writeImportedPaperBundle(item.bundle, { actor });
    imported.push({
      paperId: item.paperId,
      finalPaperId: item.finalPaperId,
      remapped: item.remapped,
      ...(item.linksDropped ? { linksDropped: item.linksDropped } : {}),
    });
  }
  return {
    ok: true,
    dryRun: false,
    imported,
    skipped,
    manifestFormatVersion: FORMAT_VERSION,
  };
}

/* ================= 旧导出目录导入（L-20） ================= */
export function importLegacyExportDir(store, legacyDir, opts = {}) {
  const o = opts || {};
  const onConflict = o.onConflict == null || o.onConflict === '' ? 'skip' : o.onConflict;
  if (onConflict !== 'skip' && onConflict !== 'rename')
    throw fail(422, 'invalid_on_conflict', 'onConflict 非法');
  const actor = o.actor || 'user';
  if (typeof legacyDir !== 'string' || !legacyDir)
    throw fail(422, 'legacy_paper_missing', 'legacy 目录缺少 paper.json');
  const dir = path.resolve(legacyDir);
  let st;
  try { st = fs.statSync(dir); } catch (_) { throw fail(422, 'legacy_paper_missing', 'legacy 目录缺少 paper.json'); }
  if (!st.isDirectory()) throw fail(422, 'legacy_paper_missing', 'legacy 目录缺少 paper.json');
  const paperFile = path.join(dir, 'paper.json');
  let pst;
  try { pst = fs.statSync(paperFile); } catch (_) { throw fail(422, 'legacy_paper_missing', 'legacy 目录缺少 paper.json'); }
  if (!pst.isFile()) throw fail(422, 'legacy_paper_missing', 'legacy 目录缺少 paper.json');
  let raw;
  try { raw = JSON.parse(fs.readFileSync(paperFile, 'utf8')); }
  catch (e) { throw fail(422, 'legacy_paper_invalid', 'legacy paper.json 不是合法 JSON'); }
  if (!isPlainObject(raw)) throw fail(422, 'legacy_paper_invalid', 'legacy paper.json 结构非法');
  const baseName = path.basename(dir);
  const rawIdOk = typeof raw.id === 'string' && PAPER_ID_RE.test(raw.id);
  const paperId = rawIdOk ? raw.id : (PAPER_ID_RE.test(baseName) ? baseName : null);
  if (!paperId) throw fail(422, 'legacy_paper_id_invalid', 'legacy 论文 id 非法');
  const mtimeIso = pst.mtime.toISOString();

  let normPaper;
  try {
    normPaper = normalizeLegacyPaper(raw, { paperId, mtimeIso });
  } catch (e) {
    throw fail(422, 'legacy_paper_invalid', '旧 paper.json 无法迁移：' + (e && (e.reason || e.message) || e));
  }
  let paper = normPaper.paper;
  const filledFields = [];
  for (const f of (normPaper.filledFields || [])) filledFields.push(f);
  for (const f of (normPaper.convertedFields || [])) filledFields.push(f);
  for (const f of (normPaper.renamedFields || [])) filledFields.push(f);

  let pdfInfo = null;
  if (paper.pdf) {
    const hex = paper.pdf.id.slice(7);
    let buf = null;
    const pdfCandidates = [path.join(dir, 'pdfs', hex + '.pdf'), path.join(dir, 'pdf', hex + '.pdf')];
    for (const p of pdfCandidates) {
      let isFile = false;
      try { isFile = fs.statSync(p).isFile(); } catch (_) { isFile = false; }
      if (!isFile) continue;
      const b = fs.readFileSync(p);
      if (sha256hex(b) !== hex)
        throw fail(422, 'pdf_hash_mismatch', '旧目录 PDF 与 paper.pdf.id 不匹配：' + path.basename(p));
      buf = b;
      break;
    }
    if (!buf) {
      const libPath = path.join(getRootDir(), 'pdfs', hex + '.pdf');
      try {
        if (fs.existsSync(libPath)) {
          const b = fs.readFileSync(libPath);
          if (sha256hex(b) === hex) buf = b;
        }
      } catch (_) {}
    }
    if (!buf)
      throw fail(422, 'pdf_missing_in_package_and_library',
        '缺少 PDF 文件（请用 includePdf=1 重新导出或把 PDF 放入库 pdfs 目录）：' + hex);
    pdfInfo = { hex, buffer: buf };
  }

  const notes = [];
  const noteIdMap = {};
  const usedIds = new Set();
  const notesDirPath = path.join(dir, 'notes');
  let noteFiles = [];
  try {
    if (fs.existsSync(notesDirPath) && fs.statSync(notesDirPath).isDirectory()) {
      noteFiles = fs.readdirSync(notesDirPath, { withFileTypes: true })
        .filter(function (e) { return e.isFile() && e.name.endsWith('.md'); })
        .map(function (e) { return e.name; })
        .sort();
    }
  } catch (_) { noteFiles = []; }
  for (const name of noteFiles) {
    const fileNameBase = name.slice(0, -3);
    let text;
    try { text = fs.readFileSync(path.join(notesDirPath, name), 'utf8'); }
    catch (_) { throw fail(422, 'legacy_note_invalid', '旧笔记读取失败：' + name); }
    const parsed = parseLegacyFrontMatter(text);
    let out;
    try {
      out = normalizeLegacyNote(parsed, {
        paper,
        fileNameBase,
        relPath: 'notes/' + name,
        usedIds,
      });
    } catch (e) {
      throw fail(422, 'legacy_note_invalid', '旧笔记无法迁移 ' + name + '：' + (e && (e.reason || e.message) || e));
    }
    usedIds.add(out.front.id);
    if (out.oldNoteId) noteIdMap[out.oldNoteId] = out.newNoteId;
    /* 旧文件基名与 front.id 不同（如 pn_old.md 内 id: pn_newname）时，layout 键与 links 端点
       可能引用旧文件基名；两个旧标识都映射到迁移后的 noteId（契约 §7.1）。 */
    if (fileNameBase && fileNameBase !== out.newNoteId) noteIdMap[fileNameBase] = out.newNoteId;
    notes.push({ front: out.front, body: out.body });
    for (const f of (out.filledFields || [])) filledFields.push(f);
    for (const f of (out.inferredFields || [])) filledFields.push(f);
    for (const f of (out.renamedFields || [])) filledFields.push(f);
  }
  const dedupFilled = [];
  for (const f of filledFields) if (f && !dedupFilled.includes(f)) dedupFilled.push(f);

  let linksDoc;
  const linksPath = path.join(dir, 'links.json');
  if (fs.existsSync(linksPath)) {
    let rawLinks;
    try { rawLinks = JSON.parse(fs.readFileSync(linksPath, 'utf8')); }
    catch (e) { throw fail(422, 'links_corrupt', 'legacy links.json 不是合法 JSON'); }
    let doc;
    try { doc = _internalFormat.normalizeLinks(rawLinks, paperId); }
    catch (e) { throw fail(422, 'links_corrupt', 'legacy links.json 校验失败：' + (e && e.message || e)); }
    const mapped = [];
    for (const l of doc.links) {
      const from = noteIdMap[l.from];
      const to = noteIdMap[l.to];
      if (!from || !to) continue;
      mapped.push({
        id: 'l_' + crypto.randomUUID(),
        from,
        to,
        type: l.type,
        label: l.label,
        createdAt: l.createdAt,
        updatedAt: l.updatedAt,
      });
    }
    try {
      linksDoc = _internalFormat.normalizeLinks({
        schema: 'paper-links/1',
        paper: paperId,
        links: mapped,
        updatedAt: doc.updatedAt,
      }, paperId);
    } catch (e) { throw fail(422, 'links_corrupt', 'legacy links 映射校验失败：' + (e && e.message || e)); }
  } else {
    linksDoc = _internalFormat.defaultLinks(paperId);
  }

  let layoutObj = null;
  const layoutPath = path.join(dir, 'layout.json');
  if (fs.existsSync(layoutPath)) {
    let rawLayout;
    try { rawLayout = JSON.parse(fs.readFileSync(layoutPath, 'utf8')); }
    catch (e) { throw fail(422, 'layout_corrupt', 'legacy layout.json 不是合法 JSON'); }
    let doc;
    try { doc = _internalFormat.normalizeLayout(rawLayout, paperId); }
    catch (e) { throw fail(422, 'layout_corrupt', 'legacy layout.json 校验失败：' + (e && e.message || e)); }
    const notesOut = {};
    for (const k of Object.keys(doc.notes || {})) {
      const nk = noteIdMap[k] || k;
      notesOut[nk] = doc.notes[k];
    }
    try {
      layoutObj = _internalFormat.normalizeLayout(Object.assign({}, doc, { paper: paperId, notes: notesOut }), paperId);
    } catch (e) { throw fail(422, 'layout_corrupt', 'legacy layout 映射校验失败：' + (e && e.message || e)); }
  }

  if (paperIdExistsAnywhere(paperId)) {
    if (onConflict === 'skip') {
      return {
        ok: true,
        imported: false,
        skipped: true,
        reason: 'paper_id_exists',
        paperId,
        noteCount: 0,
        renamed: false,
        filledFields: dedupFilled,
      };
    }
    /* rename：生成新 paperId 与 noteIds，全部引用重映射 */
    let newPid;
    do { newPid = 'p_' + crypto.randomUUID(); } while (paperIdExistsAnywhere(newPid));
    const newMap = {};
    for (const n of notes) {
      let newNid;
      do { newNid = 'pn_' + crypto.randomUUID(); } while (noteIdExistsAnywhere(newNid));
      newMap[n.front.id] = newNid;
    }
    /* 旧文件基名/旧 id 的别名也映射到重命名后的 noteId，便于调用方追踪全部旧引用 */
    for (const oldKey of Object.keys(noteIdMap)) {
      const mid = noteIdMap[oldKey];
      if (newMap[mid] && newMap[oldKey] == null) newMap[oldKey] = newMap[mid];
    }
    const newPaper = _internalFormat.normalizePaper(Object.assign({}, paper, { id: newPid }));
    const newNotes = notes.map(function (n) {
      let norm;
      try {
        norm = _internalFormat.normalizeNote(
          Object.assign({}, n.front, { id: newMap[n.front.id], paper: newPid }),
          n.body, newPaper, { allowLegacySummary: true });
      } catch (e) { throw fail(422, 'legacy_note_invalid', '重映射笔记校验失败：' + (e && e.message || e)); }
      return { front: norm.front, body: norm.body };
    });
    let newLayout = null;
    if (layoutObj) {
      const notesOut = {};
      for (const k of Object.keys(layoutObj.notes || {})) {
        notesOut[newMap[k] || k] = layoutObj.notes[k];
      }
      try {
        newLayout = _internalFormat.normalizeLayout(
          Object.assign({}, layoutObj, { paper: newPid, notes: notesOut }), newPid);
      } catch (e) { throw fail(422, 'layout_corrupt', '重映射 layout 校验失败：' + (e && e.message || e)); }
    }
    let newLinks;
    try {
      const mapped = (linksDoc.links || [])
        .filter(function (l) { return newMap[l.from] && newMap[l.to]; })
        .map(function (l) {
          return {
            id: 'l_' + crypto.randomUUID(),
            from: newMap[l.from],
            to: newMap[l.to],
            type: l.type,
            label: l.label,
            createdAt: l.createdAt,
            updatedAt: l.updatedAt,
          };
        });
      newLinks = _internalFormat.normalizeLinks({
        schema: 'paper-links/1',
        paper: newPid,
        links: mapped,
        updatedAt: linksDoc.updatedAt,
      }, newPid);
    } catch (e) { throw fail(422, 'links_corrupt', '重映射 links 校验失败：' + (e && e.message || e)); }
    const bundle = {
      paper: newPaper,
      notes: newNotes,
      layout: newLayout,
      links: newLinks,
      pdfs: pdfInfo ? [pdfInfo] : [],
    };
    writeImportedPaperBundle(bundle, { actor });
    return {
      ok: true,
      imported: true,
      paperId: newPid,
      noteCount: newNotes.length,
      renamed: true,
      filledFields: dedupFilled,
      noteIdMap: newMap,
    };
  }

  const bundle = {
    paper,
    notes,
    layout: layoutObj,
    links: linksDoc,
    pdfs: pdfInfo ? [pdfInfo] : [],
  };
  writeImportedPaperBundle(bundle, { actor });
  const changedMap = {};
  let anyMapped = false;
  for (const oldId of Object.keys(noteIdMap)) {
    changedMap[oldId] = noteIdMap[oldId];
    if (oldId !== noteIdMap[oldId]) anyMapped = true;
  }
  return {
    ok: true,
    imported: true,
    paperId,
    noteCount: notes.length,
    renamed: false,
    filledFields: dedupFilled,
    ...(anyMapped ? { noteIdMap: changedMap } : {}),
  };
}
