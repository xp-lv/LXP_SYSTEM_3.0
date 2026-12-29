/**
 * paper-zip.js · 切片 3/4 的 zip 容器与单篇/批量导出共用收集器
 * ------------------------------------------------------------
 * 容器：STORE（method 0）最小 zip，UTF-8 文件名；纯内存，不落盘。
 * 收集：collectPaperEntries 复用存储层校验/序列化规则（只通过 store 窄导出拿内部工具），
 * 单篇 assembleSinglePaperZip 与批量 assembleBatchZip 共用同一份逻辑。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  _internalFormat,
  getRootDir,
} from './paper-library-store.js';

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

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();

export function crc32(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf == null ? '' : buf);
  let c = 0xffffffff;
  for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function toDate(v) {
  if (v instanceof Date && !isNaN(v.getTime())) return v;
  if (typeof v === 'number' || typeof v === 'string') {
    const d = new Date(v);
    if (!isNaN(d.getTime())) return d;
  }
  return new Date();
}
function dosDateTime(v) {
  const d = toDate(v);
  let y = d.getFullYear();
  if (y < 1980) y = 1980;
  if (y > 2107) y = 2107;
  const date = ((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate();
  const time = (d.getHours() << 11) | (d.getMinutes() << 5) | Math.floor(d.getSeconds() / 2);
  return { time, date };
}

function assertZipEntryName(name) {
  if (typeof name !== 'string' || !name) throw fail(422, 'zip_slip', 'zip 条目名非法');
  const nameBuf = Buffer.from(name, 'utf8');
  if (nameBuf.length > 1024) throw fail(422, 'zip_slip', 'zip 条目名过长');
  if (/[\u0000-\u001f]/.test(name)) throw fail(422, 'zip_slip', 'zip 条目名含控制字符');
  if (name.startsWith('/')) throw fail(422, 'zip_slip', 'zip 条目名不能以 / 开头');
  if (name.includes('\\')) throw fail(422, 'zip_slip', 'zip 条目名不能含反斜杠');
  if (/^[A-Za-z]:/.test(name)) throw fail(422, 'zip_slip', 'zip 条目名不能含盘符');
  const segs = name.split('/');
  if (segs.some(function (s) { return s === '' || s === '.' || s === '..'; }))
    throw fail(422, 'zip_slip', 'zip 条目名含非法路径段');
  return nameBuf;
}

export function buildZip(entries, opts) {
  if (!Array.isArray(entries)) throw fail(422, 'zip_invalid', 'zip entries 必须是数组');
  if (entries.length > 20000) throw fail(422, 'zip_too_many_entries', 'zip 条目数超过上限');
  const { time, date } = dosDateTime(opts && opts.date != null ? opts.date : opts && opts.now != null ? opts.now : new Date());
  const names = new Set();
  const locals = [];
  const centrals = [];
  let offset = 0;
  let totalData = 0;
  for (const ent of entries) {
    if (!ent || typeof ent !== 'object') throw fail(422, 'zip_invalid', 'zip 条目结构非法');
    const nameBuf = assertZipEntryName(ent.name);
    if (names.has(ent.name)) throw fail(422, 'zip_duplicate_entry', 'zip 条目重名：' + ent.name);
    names.add(ent.name);
    let data;
    if (Buffer.isBuffer(ent.data)) data = ent.data;
    else if (ent.data instanceof Uint8Array) data = Buffer.from(ent.data);
    else if (typeof ent.data === 'string') data = Buffer.from(ent.data, 'utf8');
    else throw fail(422, 'zip_invalid', 'zip 条目数据非法');
    if (data.length > 100 * 1024 * 1024) throw fail(422, 'zip_entry_too_large', 'zip 条目过大');
    totalData += data.length;
    if (totalData > 512 * 1024 * 1024) throw fail(422, 'zip_too_large', 'zip 超过大小上限');
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const localOff = offset;
    locals.push(local, nameBuf, data);
    offset += 30 + nameBuf.length + data.length;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(0, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(localOff, 42);
    centrals.push(central, nameBuf);
  }
  const localBuf = Buffer.concat(locals);
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localBuf, cdBuf, eocd]);
}

/* 收集单篇论文的全部 zip entry（不含 PDF；PDF 由调用方按 pdfs/<hex>.pdf 放入）。
   返回 { paperId, dir, entries: Map<relPath, Buffer>, paper, noteIds, hasPdf, pdfId,
          linksCount, layoutNotesCount, pdf: {hex, buffer}|null } */
export function collectPaperEntries(store, paperId, opts = {}) {
  const o = opts || {};
  const includePdf = o.includePdf !== false;
  const paper = store.getPaper(paperId);
  const rootDir = getRootDir();
  const pdir = path.join(rootDir, 'papers', paper.id);
  const dirRel = 'papers/' + paper.id;
  const entries = new Map();

  const paperFile = path.join(pdir, 'paper.json');
  let paperBuf;
  try { paperBuf = fs.readFileSync(paperFile); }
  catch (e) { throw fail(500, 'paper_unreadable', 'paper.json 读取失败'); }
  entries.set(dirRel + '/paper.json', paperBuf);

  /* links.json 必有：缺失则生成规范空关系；存在时必须可解析且通过 normalizeLinks，否则 422 links_corrupt */
  let linksCount = 0;
  const linksPath = path.join(pdir, 'links.json');
  if (fs.existsSync(linksPath)) {
    let raw;
    try { raw = fs.readFileSync(linksPath); }
    catch (e) { throw fail(422, 'links_corrupt', 'links.json 读取失败'); }
    let doc;
    try { doc = _internalFormat.normalizeLinks(JSON.parse(raw.toString('utf8')), paper.id); }
    catch (e) { throw fail(422, 'links_corrupt', 'links.json 已损坏：' + (e && e.message || e)); }
    linksCount = doc.links.length;
    entries.set(dirRel + '/links.json', raw);
  } else {
    const doc = _internalFormat.defaultLinks(paper.id);
    entries.set(dirRel + '/links.json', Buffer.from(JSON.stringify(doc, null, 2) + '\n', 'utf8'));
    linksCount = 0;
  }

  /* layout.json 存在才含；parse/normalize 失败 422 layout_corrupt */
  let layoutNotesCount = 0;
  const layoutPath = path.join(pdir, 'layout.json');
  if (fs.existsSync(layoutPath)) {
    let raw;
    try { raw = fs.readFileSync(layoutPath); }
    catch (e) { throw fail(422, 'layout_corrupt', 'layout.json 读取失败'); }
    let doc;
    try { doc = _internalFormat.normalizeLayout(JSON.parse(raw.toString('utf8')), paper.id); }
    catch (e) { throw fail(422, 'layout_corrupt', 'layout.json 已损坏：' + (e && e.message || e)); }
    layoutNotesCount = Object.keys(doc.notes || {}).length;
    entries.set(dirRel + '/layout.json', raw);
  }

  /* 活跃笔记：listNotes 默认不含软删；raw 字节原样放入 */
  const noteViews = store.listNotes(paper.id);
  const noteIds = noteViews.map(function (n) { return n.id; }).sort();
  for (const nid of noteIds) {
    const f = path.join(pdir, 'notes', nid + '.md');
    let buf;
    try { buf = fs.readFileSync(f); }
    catch (e) { throw fail(500, 'note_unreadable', '笔记读取失败：' + nid); }
    entries.set(dirRel + '/notes/' + nid + '.md', buf);
  }

  let pdf = null;
  if (includePdf && paper.pdf) {
    const hex = paper.pdf.id.slice(7);
    const pdfPath = path.join(rootDir, 'pdfs', hex + '.pdf');
    let buf;
    try { buf = fs.readFileSync(pdfPath); }
    catch (e) { throw fail(422, 'pdf_hash_mismatch', 'PDF 文件缺失或不可读：' + hex); }
    if (sha256hex(buf) !== hex || 'sha256:' + hex !== paper.pdf.id)
      throw fail(422, 'pdf_hash_mismatch', 'PDF 内容 sha256 不匹配：' + hex);
    pdf = { hex, buffer: buf };
  }

  return {
    paperId: paper.id,
    dir: dirRel,
    entries,
    paper,
    noteIds,
    hasPdf: !!pdf,
    pdfId: paper.pdf ? paper.pdf.id : null,
    linksCount,
    layoutNotesCount,
    pdf,
  };
}

export function assembleSinglePaperZip(store, paperId, opts = {}) {
  const o = opts || {};
  const includePdf = o.includePdf !== false;
  const nowVal = typeof o.now === 'function' ? o.now() : (o.now != null ? o.now : new Date());
  const exportedAtDate = toDate(nowVal);
  const exportedAt = exportedAtDate.toISOString();
  const col = collectPaperEntries(store, paperId, { includePdf });

  const buffers = new Map(col.entries);
  if (col.pdf) buffers.set('pdfs/' + col.pdf.hex + '.pdf', col.pdf.buffer);
  const names = [...buffers.keys()].sort(function (a, b) { return a < b ? -1 : (a > b ? 1 : 0); });
  const files = names.map(function (p) {
    const buf = buffers.get(p);
    return { path: p, sha256: sha256hex(buf), bytes: buf.length };
  });
  const manifest = {
    schema: 'lxp-paper-manifest/1',
    formatVersion: 1,
    scope: 'paper',
    paperId: col.paperId,
    paperLibrarySchema: 'paper/1',
    exportedAt,
    includePdf,
    includeDeletedNotes: false,
    papers: [{
      paperId: col.paperId,
      dir: col.dir,
      noteIds: col.noteIds.slice(),
      hasPdf: !!col.pdf,
      pdfId: col.pdfId,
    }],
    files,
    counts: {
      papers: 1,
      notes: col.noteIds.length,
      links: col.linksCount,
      layoutNotes: col.layoutNotesCount,
      pdfs: col.pdf ? 1 : 0,
    },
    skipped: [],
  };
  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  const zipEntries = [{ name: 'manifest.json', data: manifestBuf }];
  for (const p of names) zipEntries.push({ name: p, data: buffers.get(p) });
  const buffer = buildZip(zipEntries, { date: exportedAtDate });
  return { buffer, manifest };
}
