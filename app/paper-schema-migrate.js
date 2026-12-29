/**
 * paper-schema-migrate.js · 切片 4 schema 迁移（L-17）
 * ------------------------------------------------------------
 * - planSchemaMigration：只读扫描 papers/；已是 paper/1 / paper-note/1 合规跳过；legacy 补全进 changes；
 *   未来版本/无法自动修复进 unsupported。
 * - applySchemaMigration：有任何 unsupported 拒绝且零写入；先库外整库备份 + 外部 manifest，再调
 *   store.applySchemaMigrationFiles；失败/复核失败从备份恢复原文件；成功写 _audit 报告。
 * - 另导出 parseLegacyFrontMatter / normalizeLegacyPaper / normalizeLegacyNote 供 importLegacyExportDir 复用。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  _internalFormat,
  applySchemaMigrationFiles,
  getPaper,
  getLinks,
  readLayout,
} from './paper-library-store.js';

const PAPER_ID_RE = /^p_[A-Za-z0-9-]+$/;
const NOTE_ID_RE = /^pn_[A-Za-z0-9-]+$/;
const SHA256_ID_RE = /^sha256:[a-f0-9]{64}$/;
const PAPER_SOURCES = new Set(['manual', 'doi', 'arxiv', 'zotero', 'upload']);
const PAPER_STATUS = new Set(['unread', 'reading', 'read', 'skipped']);

function fail(status, code, message, extra) {
  const e = new Error(message);
  e.status = status;
  if (code) e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}
function unsupported(reason) {
  const e = new Error(String(reason || 'unsupported'));
  e.reason = String(reason || 'unsupported');
  e.status = 422;
  e.code = 'schema_unsupported';
  return e;
}
function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}
function sha256hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function isDateString(v) {
  return typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Date.parse(v));
}
function splitTagString(s) {
  return String(s == null ? '' : s).split(/[,;，；]/).map(function (x) { return x.trim(); }).filter(Boolean);
}
function normalizeTagsList(arr) {
  const out = [];
  const seen = new Set();
  for (const x of arr) {
    const s = String(x == null ? '' : x).trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}
function toDateIso(now) {
  try {
    const v = typeof now === 'function' ? now() : now;
    const d = v instanceof Date ? v : new Date(v == null ? Date.now() : v);
    return isNaN(d.getTime()) ? new Date().toISOString() : d.toISOString();
  } catch (_) { return new Date().toISOString(); }
}

/* ================= 宽容 legacy front matter parser ================= */
function parseLegacyValue(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (s === '') return '';
  if (s === 'null' || s === '~') return null;
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s[0] === '[' || s[0] === '{') {
    try { return JSON.parse(s); } catch (_) {}
    if (s[0] === '[' && s[s.length - 1] === ']') {
      const inner = s.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(',').map(function (x) {
        let t = x.trim();
        if ((t[0] === '"' && t[t.length - 1] === '"') || (t[0] === "'" && t[t.length - 1] === "'")) {
          if (t[0] === '"') { try { return JSON.parse(t); } catch (_) { return t.slice(1, -1); } }
          return t.slice(1, -1);
        }
        if (t === 'null' || t === '~') return null;
        if (t === 'true') return true;
        if (t === 'false') return false;
        if (/^-?\d+(?:\.\d+)?$/.test(t)) return Number(t);
        return t;
      });
    }
    return s;
  }
  if (s[0] === '"') {
    try { return JSON.parse(s); }
    catch (_) { return s.length >= 2 && s[s.length - 1] === '"' ? s.slice(1, -1) : s; }
  }
  if (s[0] === "'" && s.length >= 2 && s[s.length - 1] === "'") return s.slice(1, -1);
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  return s;
}

export function parseLegacyFrontMatter(text) {
  const s = String(text == null ? '' : text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const front = {};
  let body = s;
  if (s.startsWith('---\n')) {
    const m = /^---\n([\s\S]*?)\n---(?:\n|$)/.exec(s);
    if (m) {
      const head = m[1];
      body = s.slice(m[0].length);
      if (body.startsWith('\n')) body = body.slice(1);
      const lines = head.split('\n');
      let i = 0;
      while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) { i++; continue; }
        const mm = line.match(/^([A-Za-z0-9_]+):(?:\s*(.*))?$/);
        if (!mm) { i++; continue; }
        const key = mm[1];
        const raw = (mm[2] == null ? '' : mm[2]).trim();
        const nextIndented = i + 1 < lines.length && /^\s+\S/.test(lines[i + 1] || '');
        if (raw === '' && (key === 'anchor' || nextIndented)) {
          const obj = {};
          let j = i + 1;
          let got = 0;
          while (j < lines.length) {
            const l2 = lines[j];
            if (!l2.trim()) { j++; continue; }
            if (!/^\s+/.test(l2)) break;
            const sm = l2.trim().match(/^([A-Za-z0-9_]+):(?:\s*(.*))?$/);
            if (sm) { obj[sm[1]] = parseLegacyValue(sm[2]); got++; }
            j++;
          }
          if (got > 0) { front[key] = obj; i = j; continue; }
          front[key] = key === 'anchor' ? null : '';
          i++;
          continue;
        }
        front[key] = parseLegacyValue(raw);
        i++;
      }
    }
  }
  return { front, body };
}

/* ================= legacy paper / note 归一化 ================= */
export function normalizeLegacyPaper(raw, ctx) {
  if (!isPlainObject(raw)) throw unsupported('paper_invalid');
  const c = ctx || {};
  const paperId = c.paperId;
  if (typeof paperId !== 'string' || !PAPER_ID_RE.test(paperId))
    throw unsupported('paper_id_invalid');
  const mtimeIso = isDateString(c.mtimeIso) ? c.mtimeIso : new Date().toISOString();

  if (raw.schema === 'paper/1') {
    try { return { paper: _internalFormat.normalizePaper(raw), filledFields: [], convertedFields: [], renamedFields: [] }; }
    catch (e) { throw unsupported('paper_invalid:' + (e && e.message || e)); }
  }
  if (raw.schema != null && raw.schema !== '' && raw.schema !== 'paper/0')
    throw unsupported('unsupported_schema:' + raw.schema);

  const filledFields = [];
  const convertedFields = [];
  const renamedFields = [];

  let id;
  if (raw.id != null && raw.id !== '') {
    if (typeof raw.id !== 'string' || !PAPER_ID_RE.test(raw.id))
      throw unsupported('paper_id_invalid');
    if (raw.id !== paperId) throw unsupported('paper_id_dir_mismatch');
    id = raw.id;
  } else {
    id = paperId;
    filledFields.push('id');
  }

  let title = '';
  if (typeof raw.title === 'string' && raw.title.trim()) title = raw.title.trim();
  else if (typeof raw.name === 'string' && raw.name.trim()) {
    title = raw.name.trim();
    renamedFields.push('name->title');
  } else throw unsupported('title_missing');

  let status;
  if (raw.status == null || raw.status === '') { status = 'unread'; filledFields.push('status'); }
  else if (PAPER_STATUS.has(raw.status)) status = raw.status;
  else throw unsupported('status_invalid');

  let pdf = null;
  let pdfStatus;
  if (raw.pdf == null) {
    pdf = null;
    if (typeof raw.pdfStatus === 'string' && ['none', 'pending', 'failed'].includes(raw.pdfStatus))
      pdfStatus = raw.pdfStatus;
    else { pdfStatus = 'none'; if (raw.pdfStatus == null || raw.pdfStatus === '') filledFields.push('pdfStatus'); }
  } else if (isPlainObject(raw.pdf)) {
    if (typeof raw.pdf.id !== 'string' || !SHA256_ID_RE.test(raw.pdf.id))
      throw unsupported('pdf_invalid');
    if (typeof raw.pdf.size !== 'number' || !Number.isFinite(raw.pdf.size) || raw.pdf.size < 0)
      throw unsupported('pdf_invalid');
    let pages = null;
    if (raw.pdf.pages != null) {
      if (!Number.isInteger(raw.pdf.pages) || raw.pdf.pages < 0) throw unsupported('pdf_invalid');
      pages = raw.pdf.pages;
    } else {
      filledFields.push('pdf.pages');
    }
    let addedAt;
    if (typeof raw.pdf.addedAt === 'string' && raw.pdf.addedAt) addedAt = raw.pdf.addedAt;
    else { addedAt = mtimeIso; filledFields.push('pdf.addedAt'); }
    pdf = { id: raw.pdf.id, size: raw.pdf.size, pages, addedAt };
    pdfStatus = 'ready';
  } else throw unsupported('pdf_invalid');

  let authors;
  if (raw.authors == null) { authors = []; filledFields.push('authors'); }
  else if (!Array.isArray(raw.authors)) throw unsupported('authors_invalid');
  else authors = raw.authors.map(function (x) { return String(x == null ? '' : x); });

  let tags;
  if (raw.tags == null) { tags = []; filledFields.push('tags'); }
  else if (typeof raw.tags === 'string') {
    tags = normalizeTagsList(splitTagString(raw.tags));
    convertedFields.push('tags:string->array');
  } else if (Array.isArray(raw.tags)) {
    tags = normalizeTagsList(raw.tags.map(function (x) { return String(x == null ? '' : x); }));
  } else throw unsupported('tags_invalid');

  let doi; if (raw.doi == null) { doi = ''; filledFields.push('doi'); } else doi = String(raw.doi);
  let url; if (raw.url == null) { url = ''; filledFields.push('url'); } else url = String(raw.url);
  let venue; if (raw.venue == null) { venue = ''; filledFields.push('venue'); } else venue = String(raw.venue);
  let abstract; if (raw.abstract == null) { abstract = ''; filledFields.push('abstract'); } else abstract = String(raw.abstract);

  let source;
  if (typeof raw.source === 'string' && PAPER_SOURCES.has(raw.source)) source = raw.source;
  else { source = 'manual'; filledFields.push('source'); }
  const sourceId = raw.sourceId != null ? String(raw.sourceId) : null;

  let year = null;
  if (raw.year != null && raw.year !== '') {
    const y = Number(raw.year);
    if (!Number.isFinite(y)) throw unsupported('year_invalid');
    year = y;
  }

  let createdAt; if (isDateString(raw.createdAt)) createdAt = raw.createdAt; else { createdAt = mtimeIso; filledFields.push('createdAt'); }
  let updatedAt; if (isDateString(raw.updatedAt)) updatedAt = raw.updatedAt; else { updatedAt = mtimeIso; filledFields.push('updatedAt'); }
  let deletedAt = null;
  if (raw.deletedAt != null && raw.deletedAt !== '') {
    if (typeof raw.deletedAt !== 'string' || Number.isNaN(Date.parse(raw.deletedAt)))
      throw unsupported('deleted_at_invalid');
    deletedAt = raw.deletedAt;
  }

  const candidate = {
    schema: 'paper/1',
    id,
    title,
    authors,
    year,
    venue,
    doi,
    url,
    abstract,
    tags,
    status,
    pdfStatus,
    pdf,
    source,
    sourceId,
    createdAt,
    updatedAt,
    deletedAt,
  };
  try { _internalFormat.normalizePaper(candidate); }
  catch (e) { throw unsupported('paper_normalize_failed:' + (e && e.message || e)); }
  return { paper: candidate, filledFields, convertedFields, renamedFields };
}

export function normalizeLegacyNote(parsed, ctx) {
  const p = parsed && typeof parsed === 'object' ? parsed : {};
  const c = ctx || {};
  const paper = c.paper;
  if (!paper || typeof paper !== 'object' || !paper.id) throw unsupported('paper_missing');
  const rawFront = isPlainObject(p.front) ? p.front : {};
  let body = String(p.body == null ? '' : p.body);
  const fileNameBase = typeof c.fileNameBase === 'string' ? c.fileNameBase : '';
  const relPath = typeof c.relPath === 'string' ? c.relPath : '';
  const mtimeIso = isDateString(c.mtimeIso) ? c.mtimeIso : (isDateString(paper.updatedAt) ? paper.updatedAt : new Date().toISOString());
  const usedIds = c.usedIds instanceof Set ? c.usedIds : new Set();

  const rawSchema = rawFront.schema;
  if (rawSchema != null && rawSchema !== '' && rawSchema !== 'paper-note/0') {
    if (rawSchema === 'paper-note/1') {
      try {
        const norm = _internalFormat.normalizeNote(rawFront, body, paper, { allowLegacySummary: true });
        return {
          front: norm.front,
          body: norm.body,
          filledFields: [],
          inferredFields: [],
          renamedFields: [],
          oldNoteId: norm.front.id,
          newNoteId: norm.front.id,
          renamed: false,
        };
      } catch (e) { throw unsupported('note_normalize_failed:' + (e && e.message || e)); }
    }
    throw unsupported('unsupported_schema:' + rawSchema);
  }

  const filledFields = [];
  const inferredFields = [];
  const renamedFields = [];

  const idOk = typeof rawFront.id === 'string' && NOTE_ID_RE.test(rawFront.id);
  const baseOk = typeof fileNameBase === 'string' && NOTE_ID_RE.test(fileNameBase);
  let noteId;
  if (idOk) noteId = rawFront.id;
  else if (baseOk) { noteId = fileNameBase; filledFields.push('id'); }
  else {
    noteId = 'pn_mig-' + sha256hex(Buffer.from(relPath + '|' + JSON.stringify(rawFront) + '|' + body, 'utf8')).slice(0, 24);
    filledFields.push('id');
  }
  if (usedIds.has(noteId)) {
    const base = noteId;
    let salt = 1;
    do { salt++; noteId = base + '-' + salt; } while (usedIds.has(noteId));
  }
  const oldNoteId = idOk ? rawFront.id : fileNameBase;
  const newNoteId = noteId;
  const renamed = newNoteId !== fileNameBase;

  let type;
  if (rawFront.type === 'anchored' || rawFront.type === 'paper-summary' || rawFront.type === 'concept') type = rawFront.type;
  else {
    type = (rawFront.anchor != null || rawFront.page != null) ? 'anchored' : 'paper-summary';
    inferredFields.push('type');
  }

  let anchor = null;
  if (type === 'anchored') {
    let a;
    if (isPlainObject(rawFront.anchor)) a = JSON.parse(JSON.stringify(rawFront.anchor));
    else a = {};
    for (const k of ['page', 'quote', 'rects', 'pageLabel', 'section', 'attachmentKey']) {
      if ((a[k] == null || a[k] === '') && rawFront[k] != null && rawFront[k] !== '') a[k] = rawFront[k];
    }
    if (a.page == null || a.page === '') throw unsupported('legacy_anchor_missing');
    if (typeof a.page === 'string' && /^\d+$/.test(a.page.trim())) a.page = Number(a.page.trim());
    if (typeof a.page !== 'number' || !Number.isInteger(a.page) || a.page < 1)
      throw unsupported('legacy_anchor_missing');
    anchor = a;
  } else {
    anchor = null;
  }

  let pdfId;
  if (type === 'anchored') {
    const frontPdfOk = typeof rawFront.pdfId === 'string' && SHA256_ID_RE.test(rawFront.pdfId);
    const paperPdfId = paper.pdf && paper.pdf.id ? paper.pdf.id : null;
    if (paperPdfId) pdfId = (frontPdfOk && rawFront.pdfId === paperPdfId) ? rawFront.pdfId : paperPdfId;
    else pdfId = frontPdfOk ? rawFront.pdfId : (rawFront.pdfId != null ? String(rawFront.pdfId) : null);
  } else {
    pdfId = null;
  }

  let tags;
  if (rawFront.tags == null) { tags = []; filledFields.push('tags'); }
  else if (typeof rawFront.tags === 'string') {
    tags = normalizeTagsList(splitTagString(rawFront.tags));
    renamedFields.push('tags:string->array');
  } else if (Array.isArray(rawFront.tags)) {
    tags = normalizeTagsList(rawFront.tags.map(function (x) { return String(x == null ? '' : x); }));
  } else throw unsupported('note_tags_invalid');

  let contextTaskId = null;
  if (rawFront.contextTaskId != null && rawFront.contextTaskId !== '') {
    const n = Number(rawFront.contextTaskId);
    if (!Number.isFinite(n)) throw unsupported('context_task_invalid');
    contextTaskId = n;
  } else {
    filledFields.push('contextTaskId');
  }

  let deletedAt = null;
  if (rawFront.deletedAt != null && rawFront.deletedAt !== '') {
    if (typeof rawFront.deletedAt !== 'string' || Number.isNaN(Date.parse(rawFront.deletedAt)))
      throw unsupported('deleted_at_invalid');
    deletedAt = rawFront.deletedAt;
  } else if (rawFront.deletedAt == null) {
    filledFields.push('deletedAt');
  }

  let createdAt; if (isDateString(rawFront.createdAt)) createdAt = rawFront.createdAt; else { createdAt = mtimeIso; filledFields.push('createdAt'); }
  let updatedAt; if (isDateString(rawFront.updatedAt)) updatedAt = rawFront.updatedAt; else { updatedAt = mtimeIso; filledFields.push('updatedAt'); }

  const candidate = {
    schema: 'paper-note/1',
    id: newNoteId,
    paper: paper.id,
    pdfId,
    type,
    anchor,
    tags,
    contextTaskId,
    createdAt,
    updatedAt,
    deletedAt,
    ...(rawFront.color != null && rawFront.color !== '' ? { color: rawFront.color } : {}),
  };
  let norm;
  try { norm = _internalFormat.normalizeNote(candidate, body, paper, { allowLegacySummary: true }); }
  catch (e) { throw unsupported('note_normalize_failed:' + (e && e.message || e)); }
  return {
    front: norm.front,
    body: norm.body,
    filledFields,
    inferredFields,
    renamedFields,
    oldNoteId,
    newNoteId,
    renamed,
  };
}

/* ================= plan ================= */
export function planSchemaMigration(rootDir, opts = {}) {
  const rootAbs = path.resolve(String(rootDir || ''));
  let st;
  try { st = fs.statSync(rootAbs); } catch (_) { st = null; }
  if (!st || !st.isDirectory())
    throw fail(404, 'root_not_found', 'root 不存在或不是目录');
  const generatedAt = toDateIso(opts && opts.now != null ? opts.now : new Date());
  const changes = [];
  const unsupported = [];
  const paperNoteIdMaps = {};
  let scannedFiles = 0;
  let skipped = 0;

  function pushUnsupported(relPath, reason) {
    unsupported.push({ relPath, reason: String(reason) });
  }
  function scanNotesAsUnsupported(pid, reason) {
    const ndir = path.join(rootAbs, 'papers', pid, 'notes');
    let names = [];
    try { names = fs.readdirSync(ndir).filter(function (n) { return n.endsWith('.md'); }).sort(); } catch (_) { names = []; }
    for (const name of names) {
      scannedFiles++;
      pushUnsupported('papers/' + pid + '/notes/' + name, reason);
    }
  }

  const papersAbs = path.join(rootAbs, 'papers');
  let paperDirs = [];
  try {
    if (fs.existsSync(papersAbs) && fs.statSync(papersAbs).isDirectory()) {
      paperDirs = fs.readdirSync(papersAbs, { withFileTypes: true })
        .filter(function (e) { return e.isDirectory(); })
        .map(function (e) { return e.name; })
        .sort();
    }
  } catch (_) { paperDirs = []; }

  for (const pid of paperDirs) {
    const pdir = path.join(papersAbs, pid);
    const paperRel = 'papers/' + pid + '/paper.json';
    const paperFile = path.join(pdir, 'paper.json');
    if (!fs.existsSync(paperFile) || !fs.statSync(paperFile).isFile()) {
      pushUnsupported(paperRel, 'paper_json_missing');
      scanNotesAsUnsupported(pid, 'paper_unsupported');
      continue;
    }
    scannedFiles++;
    let rawBytes;
    let raw;
    try { rawBytes = fs.readFileSync(paperFile); }
    catch (e) { pushUnsupported(paperRel, 'paper_unreadable'); scanNotesAsUnsupported(pid, 'paper_unsupported'); continue; }
    try { raw = JSON.parse(rawBytes.toString('utf8')); }
    catch (e) { pushUnsupported(paperRel, 'json_parse_failed'); scanNotesAsUnsupported(pid, 'paper_unsupported'); continue; }
    if (!isPlainObject(raw)) { pushUnsupported(paperRel, 'paper_invalid'); scanNotesAsUnsupported(pid, 'paper_unsupported'); continue; }

    let paperObj = null;
    let paperFailed = false;
    if (raw.schema === 'paper/1') {
      try { paperObj = _internalFormat.normalizePaper(raw); skipped++; }
      catch (e) { pushUnsupported(paperRel, 'paper_invalid:' + (e && e.message || e)); paperFailed = true; }
    } else if (raw.schema == null || raw.schema === '' || raw.schema === 'paper/0') {
      let mtimeIso = new Date().toISOString();
      try { mtimeIso = fs.statSync(paperFile).mtime.toISOString(); } catch (_) {}
      try {
        const out = normalizeLegacyPaper(raw, { paperId: pid, mtimeIso });
        paperObj = out.paper;
        changes.push({
          kind: 'paper',
          relPath: paperRel,
          action: 'rewrite',
          paper: paperObj,
          beforeSha256: sha256hex(rawBytes),
          reason: 'schema 补全为 paper/1',
          filledFields: out.filledFields,
          convertedFields: out.convertedFields,
          renamedFields: out.renamedFields,
        });
      } catch (e) {
        pushUnsupported(paperRel, e && (e.reason || e.message) || e);
        paperFailed = true;
      }
    } else {
      pushUnsupported(paperRel, 'unsupported_schema:' + String(raw.schema));
      paperFailed = true;
    }
    if (paperFailed) {
      scanNotesAsUnsupported(pid, 'paper_unsupported');
      continue;
    }

    /* notes */
    const ndir = path.join(pdir, 'notes');
    let noteNames = [];
    try {
      noteNames = fs.readdirSync(ndir, { withFileTypes: true })
        .filter(function (e) { return e.isFile() && e.name.endsWith('.md'); })
        .map(function (e) { return e.name; })
        .sort();
    } catch (_) { noteNames = []; }
    const usedIds = new Set();
    const localMap = {};
    let hasMap = false;
    for (const name of noteNames) {
      const relPath = 'papers/' + pid + '/notes/' + name;
      const file = path.join(ndir, name);
      const nameBase = name.slice(0, -3);
      let rawText;
      let noteBytes;
      try { noteBytes = fs.readFileSync(file); rawText = noteBytes.toString('utf8'); }
      catch (_) { scannedFiles++; pushUnsupported(relPath, 'note_unreadable'); continue; }
      scannedFiles++;
      let mtimeIso = new Date().toISOString();
      try { mtimeIso = fs.statSync(file).mtime.toISOString(); } catch (_) {}

      let strict = null;
      let strictErr = null;
      try { strict = _internalFormat.parseFrontMatter(rawText); }
      catch (e) { strictErr = e; }
      if (strict) {
        const schema = strict.front.schema;
        if (schema === 'paper-note/1') {
          try {
            _internalFormat.normalizeNote(strict.front, strict.body, paperObj, { allowLegacySummary: true });
            skipped++;
          } catch (e) {
            pushUnsupported(relPath, 'paper_note_invalid:' + (e && e.message || e));
          }
          continue;
        }
        if (schema != null && schema !== '' && schema !== 'paper-note/0') {
          pushUnsupported(relPath, 'unsupported_schema:' + schema);
          continue;
        }
      }
      const parsed = parseLegacyFrontMatter(rawText);
      const looseSchema = parsed.front && parsed.front.schema;
      if (looseSchema != null && looseSchema !== '' && looseSchema !== 'paper-note/0' && looseSchema !== 'paper-note/1') {
        pushUnsupported(relPath, 'unsupported_schema:' + looseSchema);
        continue;
      }
      if (looseSchema === 'paper-note/1') {
        pushUnsupported(relPath, 'paper_note_invalid:' + (strictErr && strictErr.message || 'front matter 非法'));
        continue;
      }
      let out;
      try {
        out = normalizeLegacyNote(parsed, {
          paper: paperObj,
          fileNameBase: nameBase,
          relPath,
          usedIds,
          mtimeIso,
        });
      } catch (e) {
        pushUnsupported(relPath, e && (e.reason || e.message) || e);
        continue;
      }
      usedIds.add(out.newNoteId);
      if (out.newNoteId && (out.renamed || (out.oldNoteId && out.oldNoteId !== out.newNoteId))) {
        if (out.oldNoteId) localMap[out.oldNoteId] = out.newNoteId;
        /* 旧文件基名与 front.id 不同（如 pn_old.md 内 id: pn_newname）时，layout.notes 键与
           links 端点可能引用旧文件基名；契约要求 noteIdMap[oldFileBaseOrOldId] = newId。 */
        if (nameBase && nameBase !== out.newNoteId) localMap[nameBase] = out.newNoteId;
        hasMap = true;
      }
      const targetRelPath = out.renamed
        ? 'papers/' + pid + '/notes/' + out.newNoteId + '.md'
        : relPath;
      changes.push({
        kind: 'note',
        relPath,
        targetRelPath,
        action: out.renamed ? 'rename-rewrite' : 'rewrite',
        front: out.front,
        body: out.body,
        beforeSha256: sha256hex(noteBytes),
        reason: 'schema 补全为 paper-note/1',
        filledFields: out.filledFields,
        inferredFields: out.inferredFields,
        renamedFields: out.renamedFields,
      });
    }
    if (hasMap) {
      paperNoteIdMaps[pid] = localMap;
      /* layout.json */
      const layoutRel = 'papers/' + pid + '/layout.json';
      const layoutFile = path.join(pdir, 'layout.json');
      if (fs.existsSync(layoutFile)) {
        scannedFiles++;
        let rawLayout = null;
        let bytes = null;
        try { bytes = fs.readFileSync(layoutFile); rawLayout = JSON.parse(bytes.toString('utf8')); }
        catch (_) { pushUnsupported(layoutRel, 'layout_invalid'); rawLayout = undefined; }
        if (rawLayout !== undefined) {
          let doc = null;
          try { doc = _internalFormat.normalizeLayout(rawLayout, pid); }
          catch (_) { pushUnsupported(layoutRel, 'layout_invalid'); }
          if (doc) {
            const notesOut = {};
            let touched = false;
            for (const k of Object.keys(doc.notes || {})) {
              if (localMap[k]) { notesOut[localMap[k]] = doc.notes[k]; touched = true; }
              else notesOut[k] = doc.notes[k];
            }
            if (touched) {
              const after = Object.assign({}, doc, { paper: pid, notes: notesOut });
              try {
                _internalFormat.normalizeLayout(after, pid);
                changes.push({
                  kind: 'layout',
                  relPath: layoutRel,
                  action: 'rewrite',
                  after,
                  beforeSha256: sha256hex(bytes),
                  reason: 'noteId 改名映射',
                });
              } catch (_) { pushUnsupported(layoutRel, 'layout_invalid'); }
            }
          }
        }
      }
      /* links.json */
      const linksRel = 'papers/' + pid + '/links.json';
      const linksPath = path.join(pdir, 'links.json');
      if (fs.existsSync(linksPath)) {
        scannedFiles++;
        let rawLinks = null;
        let bytes = null;
        try { bytes = fs.readFileSync(linksPath); rawLinks = JSON.parse(bytes.toString('utf8')); }
        catch (_) { pushUnsupported(linksRel, 'links_invalid'); rawLinks = undefined; }
        if (rawLinks !== undefined) {
          let doc = null;
          try { doc = _internalFormat.normalizeLinks(rawLinks, pid); }
          catch (_) { pushUnsupported(linksRel, 'links_invalid'); }
          if (doc) {
            let touched = false;
            const mapped = doc.links.map(function (l) {
              const from = localMap[l.from] || l.from;
              const to = localMap[l.to] || l.to;
              if (from !== l.from || to !== l.to) touched = true;
              return Object.assign({}, l, { from, to });
            });
            if (touched) {
              const after = Object.assign({}, doc, { paper: pid, links: mapped });
              try {
                _internalFormat.normalizeLinks(after, pid);
                changes.push({
                  kind: 'links',
                  relPath: linksRel,
                  action: 'rewrite',
                  after,
                  beforeSha256: sha256hex(bytes),
                  reason: 'noteId 改名映射',
                });
              } catch (_) { pushUnsupported(linksRel, 'links_invalid'); }
            }
          }
        }
      }
    }
  }

  return {
    planVersion: 1,
    root: rootAbs,
    generatedAt,
    changes,
    summary: {
      scannedFiles,
      toMigrate: changes.length,
      skipped,
      unsupported: unsupported.length,
    },
    unsupported,
    paperNoteIdMaps,
  };
}

export function summarizePlanForCli(plan) {
  const p = plan || {};
  return {
    planVersion: 1,
    root: p.root,
    generatedAt: p.generatedAt,
    summary: p.summary,
    changes: (p.changes || []).map(function (c) {
      return {
        kind: c.kind,
        relPath: c.relPath,
        targetRelPath: c.targetRelPath || c.relPath,
        action: c.action,
        reason: c.reason,
      };
    }),
    unsupported: p.unsupported || [],
    paperNoteIdMaps: p.paperNoteIdMaps || {},
  };
}

/* ================= apply ================= */
function realish(p) {
  const abs = path.resolve(p);
  let cur = abs;
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try { base = fs.realpathSync(cur); } catch (_) {}
  return path.join(base, ...tail);
}
function isInsideDir(parent, child) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
function walkBackupFiles(dir) {
  const out = [];
  function walk(d, prefix) {
    const ents = fs.readdirSync(d, { withFileTypes: true });
    for (const ent of ents) {
      const abs = path.join(d, ent.name);
      const rel = prefix ? prefix + '/' + ent.name : ent.name;
      if (ent.isSymbolicLink()) throw fail(422, 'symlink_in_library', '库内不允许符号链接：' + rel);
      if (ent.isDirectory()) walk(abs, rel);
      else if (ent.isFile()) {
        const buf = fs.readFileSync(abs);
        out.push({ path: rel, sha256: sha256hex(buf), bytes: buf.length });
      }
    }
  }
  walk(dir, '');
  out.sort(function (a, b) { return a.path < b.path ? -1 : (a.path > b.path ? 1 : 0); });
  return out;
}
function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  const ents = fs.readdirSync(src, { withFileTypes: true });
  for (const ent of ents) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    if (ent.isSymbolicLink()) throw fail(422, 'symlink_in_library', '库内不允许符号链接：' + ent.name);
    if (ent.isDirectory()) copyTree(s, d);
    else if (ent.isFile()) fs.copyFileSync(s, d);
  }
}
function writeAtomic(file, text) {
  const tmp = file + '.tmp-' + process.pid + '-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex');
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) {}
    throw e;
  }
}
function changeAfterSha(rootAbs, c) {
  try {
    let p;
    if (c.kind === 'paper') p = path.join(rootAbs, c.relPath);
    else if (c.kind === 'note') p = path.join(rootAbs, c.targetRelPath || c.relPath);
    else p = path.join(rootAbs, c.relPath);
    if (fs.existsSync(p)) return sha256hex(fs.readFileSync(p));
  } catch (_) {}
  return null;
}
function pidFromChange(c) {
  const rel = (c && (c.relPath || c.targetRelPath)) || '';
  const m = /^papers\/(p_[A-Za-z0-9-]+)\//.exec(rel);
  return m ? m[1] : null;
}

export function applySchemaMigration(rootDir, plan, opts = {}) {
  const rootAbs = path.resolve(String(rootDir || ''));
  let st;
  try { st = fs.statSync(rootAbs); } catch (_) { st = null; }
  if (!st || !st.isDirectory())
    throw fail(404, 'root_not_found', 'root 不存在或不是目录');
  const p = (plan && typeof plan === 'object' && plan.summary && Array.isArray(plan.changes))
    ? plan : planSchemaMigration(rootAbs);
  if (Array.isArray(p.unsupported) && p.unsupported.length > 0)
    throw fail(422, 'schema_unsupported', '存在不支持/无法自动迁移的文件（unsupported）', { unsupported: p.unsupported });
  const toMigrate = p.summary && Number(p.summary.toMigrate);
  if (!p.changes || p.changes.length === 0 || toMigrate === 0) {
    return {
      applied: false,
      changedFiles: 0,
      migratedPapers: 0,
      migratedNotes: 0,
      backupDir: null,
      message: '所有文件已是目标 schema，无需迁移',
    };
  }
  const o = opts || {};
  if (typeof o.backupDir !== 'string' || !o.backupDir.trim())
    throw fail(400, 'backup_dir_required', '缺少 backupDir');
  const backupAbs = path.resolve(o.backupDir);
  const rootReal = realish(rootAbs);
  const backupReal = realish(backupAbs);
  if (backupReal === rootReal || isInsideDir(rootReal, backupReal))
    throw fail(422, 'backup_dir_inside_root', '备份目录不能位于库根内部');
  let backupExisted = false;
  if (fs.existsSync(backupAbs)) {
    let bst;
    try { bst = fs.statSync(backupAbs); } catch (_) { bst = null; }
    if (!bst || !bst.isDirectory())
      throw fail(422, 'backup_dir_not_empty', '备份目录已存在且不是目录');
    let existing = [];
    try { existing = fs.readdirSync(backupAbs); } catch (e) { throw fail(422, 'backup_dir_not_empty', '备份目录不可读'); }
    if (existing.length > 0)
      throw fail(422, 'backup_dir_not_empty', '备份目录必须为空或不存在');
    backupExisted = true;
  }
  const manifestPath = backupAbs + '.manifest.json';
  let createdBackupDir = false;
  let manifestWritten = false;
  try {
    if (!backupExisted) { fs.mkdirSync(backupAbs, { recursive: true }); createdBackupDir = true; }
    copyTree(rootAbs, backupAbs);
    const files = walkBackupFiles(backupAbs);
    const manifest = {
      schema: 'lxp-schema-migration-backup/1',
      createdAt: new Date().toISOString(),
      root: rootAbs,
      backupDir: backupAbs,
      files,
    };
    writeAtomic(manifestPath, JSON.stringify(manifest, null, 2) + '\n');
    manifestWritten = true;
  } catch (e) {
    if (createdBackupDir) { try { fs.rmSync(backupAbs, { recursive: true, force: true }); } catch (_) {} }
    if (!manifestWritten) { try { fs.unlinkSync(manifestPath); } catch (_) {} }
    if (e && e.status) throw e;
    throw fail(500, 'schema_backup_failed', 'schema 迁移备份失败：' + (e && e.message || e));
  }

  function restoreFromBackup() {
    for (const c of p.changes) {
      const origRel = c.relPath;
      const origBackup = path.join(backupAbs, origRel);
      const origRoot = path.join(rootAbs, origRel);
      try {
        if (fs.existsSync(origBackup)) {
          fs.mkdirSync(path.dirname(origRoot), { recursive: true });
          fs.copyFileSync(origBackup, origRoot);
        }
      } catch (_) {}
      const targetRel = c.kind === 'note' ? (c.targetRelPath || c.relPath) : c.relPath;
      if (targetRel !== origRel) {
        const targetBackup = path.join(backupAbs, targetRel);
        const targetRoot = path.join(rootAbs, targetRel);
        try {
          if (!fs.existsSync(targetBackup) && fs.existsSync(targetRoot)) fs.unlinkSync(targetRoot);
        } catch (_) {}
      }
    }
  }

  const migratedPapers = p.changes.filter(function (c) { return c.kind === 'paper'; }).length;
  const migratedNotes = p.changes.filter(function (c) { return c.kind === 'note'; }).length;
  let res;
  let reportPath = null;
  try {
    res = applySchemaMigrationFiles(p.changes, { actor: o.actor || 'system' });

    /* 写后复核：逐项用 store 读取函数/文件重新校验 */
    for (const c of p.changes) {
      if (c.kind === 'paper') {
        const pid = pidFromChange(c);
        if (!pid) throw new Error('paper change 路径非法');
        getPaper(pid);
      } else if (c.kind === 'note') {
        const targetRel = c.targetRelPath || c.relPath;
        const m = /^papers\/(p_[A-Za-z0-9-]+)\/notes\/(pn_[A-Za-z0-9-]+)\.md$/.exec(targetRel);
        if (!m) throw new Error('note change 路径非法');
        const pid = m[1];
        const nid = m[2];
        const pobj = getPaper(pid);
        const parsed = _internalFormat.parseFrontMatter(fs.readFileSync(path.join(rootAbs, targetRel), 'utf8'));
        if (parsed.front.id !== nid) throw new Error('笔记 id 复核不一致');
        _internalFormat.normalizeNote(parsed.front, parsed.body, pobj, { allowLegacySummary: true });
      } else if (c.kind === 'layout') {
        const pid = pidFromChange(c);
        if (!pid) throw new Error('layout change 路径非法');
        const lr = readLayout(pid);
        if (!lr || lr.corrupt) throw new Error('layout 复核失败');
      } else if (c.kind === 'links') {
        const pid = pidFromChange(c);
        if (!pid) throw new Error('links change 路径非法');
        const lk = getLinks(pid);
        if (!lk || lk.corrupt) throw new Error('links 复核失败');
      }
    }

    const d = new Date();
    const pad2 = function (n) { return String(n).padStart(2, '0'); };
    const ts = '' + d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate()) +
      '-' + pad2(d.getUTCHours()) + pad2(d.getUTCMinutes()) + pad2(d.getUTCSeconds());
    const adir = path.join(rootAbs, '_audit');
    fs.mkdirSync(adir, { recursive: true });
    reportPath = path.join(adir, 'schema-migration-' + ts + '.json');
    const nowIso = new Date().toISOString();
    const report = {
      schema: 'lxp-schema-migration-report/1',
      startedAt: p.generatedAt || nowIso,
      finishedAt: nowIso,
      root: rootAbs,
      backupDir: backupAbs,
      manifestPath,
      planSummary: p.summary,
      changes: p.changes.map(function (c) {
        return {
          kind: c.kind,
          relPath: c.relPath,
          targetRelPath: c.targetRelPath || c.relPath,
          reason: c.reason,
          beforeSha256: c.beforeSha256,
          afterSha256: changeAfterSha(rootAbs, c),
        };
      }),
      changedFiles: res && res.changedFiles != null ? res.changedFiles : p.changes.length,
      migratedPapers,
      migratedNotes,
    };
    writeAtomic(reportPath, JSON.stringify(report, null, 2) + '\n');
  } catch (e) {
    restoreFromBackup();
    const status = (e && typeof e.status === 'number') ? e.status : 500;
    throw fail(
      status,
      'schema_migration_failed',
      'schema 迁移写入失败，已从备份恢复原文件: ' + (e && e.message || e),
      { backupDir: backupAbs }
    );
  }
  return {
    applied: true,
    changedFiles: res && res.changedFiles != null ? res.changedFiles : p.changes.length,
    migratedPapers,
    migratedNotes,
    backupDir: backupAbs,
    manifestPath,
    reportPath,
  };
}
