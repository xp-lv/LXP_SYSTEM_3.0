/**
 * paper-search-index.js · 切片 3 内存搜索索引（纯内存，无 fs / 无 fetch）
 * ------------------------------------------------------------
 * 工厂签名与切片 4 兼容：createSearchIndex(opts) → {markDirty, sync, match, reindex, stats}
 *   - listActivePaperIds / readPaperEntry / fingerprintOf / quickFingerprintOf 均由调用方注入；
 *   - Entry 在构建时一次算好（meta 全小写、笔记 searchText 预计算），查询期只做 indexOf；
 *   - 读取 bad note 的 errors 由 readPaperEntry 返回的 raw.errors 提供（不碰磁盘）。
 */
const SCOPE_SET = new Set(['all', 'meta', 'note']);

function truncReason(s) {
  return Array.from(String(s == null ? '' : s)).slice(0, 200).join('');
}

function makeSnippet(rawPrimary, rawFallback, q, terms) {
  const fold = function (s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); };
  let text = fold(rawPrimary);
  const lower0 = text.toLowerCase();
  const hasTerm = terms.some(function (t) { return lower0.indexOf(t) >= 0; });
  if (lower0.indexOf(q) < 0 && !hasTerm && rawFallback) {
    const fb = fold(rawFallback);
    if (fb) text = fb;
  }
  const lower = text.toLowerCase();
  let pos = lower.indexOf(q);
  if (pos < 0) {
    for (const t of terms) {
      const p = lower.indexOf(t);
      if (p >= 0 && (pos < 0 || p < pos)) pos = p;
    }
  }
  if (pos < 0) pos = 0;
  const termLen = Math.max(1, q.length || (terms[0] ? terms[0].length : 0));
  const start = Math.max(0, pos - 60);
  const end = Math.min(text.length, pos + termLen + 90);
  let chars = Array.from(text.slice(start, end));
  if (chars.length > 160) chars = chars.slice(0, 160);
  let out = chars.join('');
  if (start > 0) out = '…' + out;
  if (end < text.length) out = out + '…';
  if (Array.from(out).length > 160) out = Array.from(out).slice(0, 160).join('');
  return out;
}

export function createSearchIndex(opts = {}) {
  const o = opts || {};
  const entries = new Map();
  const dirty = new Set();
  let dirtyAll = false;
  let builtOnce = false;

  function listIds() {
    if (typeof o.listActivePaperIds === 'function') {
      let ids = [];
      try { ids = o.listActivePaperIds(); } catch (_) { ids = []; }
      return [...new Set((Array.isArray(ids) ? ids : []).map(String))];
    }
    if (typeof o.papersRootDir === 'function' || typeof o.papersRootDir === 'string') {
      try {
        const fs = o.fs;
        const path = o.path;
        if (!fs || !path) return [...entries.keys()];
        const dir = typeof o.papersRootDir === 'function' ? o.papersRootDir() : o.papersRootDir;
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir, { withFileTypes: true })
          .filter(function (e) { return e.isDirectory(); })
          .map(function (e) { return e.name; })
          .filter(function (id) { return /^p_[A-Za-z0-9-]+$/.test(id); });
      } catch (_) { return [...entries.keys()]; }
    }
    return [...entries.keys()];
  }

  function safeQuick(id) {
    try {
      return typeof o.quickFingerprintOf === 'function' ? o.quickFingerprintOf(id) : null;
    } catch (_) { return null; }
  }

  function buildEntry(paperId, fp) {
    if (typeof o.readPaperEntry !== 'function') throw new Error('readPaperEntry 未注入');
    const raw = o.readPaperEntry(paperId);
    const paper = raw && raw.paper ? raw.paper : null;
    if (!paper) {
      const e = new Error('paper not found: ' + paperId);
      e.status = 404;
      throw e;
    }
    const metaFields = {
      title: String(paper.title || '').toLowerCase(),
      abstract: String(paper.abstract || '').toLowerCase(),
      tag: (Array.isArray(paper.tags) ? paper.tags : []).join(' ').toLowerCase(),
      author: (Array.isArray(paper.authors) ? paper.authors : []).join(' ').toLowerCase(),
      doi: String(paper.doi || '').toLowerCase(),
      venue: String(paper.venue || '').toLowerCase(),
      year: paper.year != null ? String(paper.year) : '',
    };
    const metaJoined = [
      metaFields.title, metaFields.author, metaFields.venue, metaFields.doi,
      metaFields.tag, metaFields.abstract, metaFields.year,
    ].join(' ');
    const rawNotes = Array.isArray(raw.notes) ? raw.notes : [];
    const notes = rawNotes.map(function (n) {
      const noteId = n && (n.id || n.noteId) ? String(n.id || n.noteId) : '';
      const body = String(n && n.body != null ? n.body : '');
      const quoteParts = [];
      if (n && n.anchor && typeof n.anchor.quote === 'string' && n.anchor.quote) quoteParts.push(n.anchor.quote);
      if (n && Array.isArray(n.extraAnchors)) {
        for (const ea of n.extraAnchors) {
          if (ea && typeof ea.quote === 'string' && ea.quote) quoteParts.push(ea.quote);
        }
      }
      const quote = quoteParts.join('  ');
      return {
        noteId: noteId,
        body: body,
        quote: quote,
        searchText: (quote + '  ' + body).toLowerCase(),
      };
    });
    return {
      entry: {
        paperId: paperId,
        paper: paper,
        fingerprint: fp,
        quickFingerprint: null,
        metaFields: metaFields,
        metaJoined: metaJoined,
        notes: notes,
      },
      noteErrors: Array.isArray(raw.errors) ? raw.errors : [],
    };
  }

  function sync() {
    const ids = listIds();
    const idSet = new Set(ids);
    let updated = 0;
    let removed = 0;
    const errors = [];
    const trustDirty = typeof o.isDirtyAuthoritative === 'function' ? !!o.isDirtyAuthoritative() : false;
    for (const key of [...entries.keys()]) {
      if (!idSet.has(key)) { entries.delete(key); removed++; }
    }
    for (const id of ids) {
      const existing = entries.get(id);
      const forced = !builtOnce || dirtyAll || dirty.has(id) || !existing;
      if (!forced && trustDirty) continue;
      if (!forced && typeof o.quickFingerprintOf === 'function') {
        const q = safeQuick(id);
        if (q != null && existing.quickFingerprint === q) continue;
      }
      let fp = null;
      try { fp = typeof o.fingerprintOf === 'function' ? o.fingerprintOf(id) : null; } catch (_) { fp = null; }
      if (!forced && existing && fp != null && fp === existing.fingerprint) {
        existing.quickFingerprint = safeQuick(id);
        continue;
      }
      try {
        const built = buildEntry(id, fp);
        const entry = built.entry;
        entry.fingerprint = fp;
        entry.quickFingerprint = safeQuick(id);
        entries.set(id, entry);
        updated++;
        for (const er of built.noteErrors) {
          const item = { paperId: id };
          if (er && er.noteId) item.noteId = String(er.noteId);
          item.reason = truncReason(er && er.reason != null ? er.reason : er);
          errors.push(item);
        }
      } catch (e) {
        errors.push({ paperId: id, reason: truncReason(e && e.message || e) });
        entries.delete(id);
      }
    }
    dirty.clear();
    dirtyAll = false;
    builtOnce = true;
    return { updated: updated, removed: removed, errors: errors };
  }

  function match(queryStr, scope) {
    const sc = (scope == null || scope === '') ? 'all' : String(scope);
    if (!SCOPE_SET.has(sc)) {
      const e = new Error('scope 非法');
      e.status = 422;
      e.code = 'invalid_scope';
      throw e;
    }
    sync();
    const rawQ = String(queryStr == null ? '' : queryStr).trim();
    const out = new Map();
    if (!rawQ) return out;
    const q = rawQ.replace(/\s+/g, ' ').toLowerCase();
    const terms = q.split(/\s+/).filter(Boolean).slice(0, 20);
    if (!terms.length) return out;
    for (const [id, ent] of entries) {
      const metaHit = sc !== 'note' && terms.every(function (t) { return ent.metaJoined.indexOf(t) >= 0; });
      const noteHits = sc !== 'meta'
        ? ent.notes.filter(function (n) { return terms.every(function (t) { return n.searchText.indexOf(t) >= 0; }); })
        : [];
      if (!metaHit && !noteHits.length) continue;
      const matchedIn = [];
      if (metaHit) {
        for (const f of ['title', 'abstract', 'tag', 'author', 'doi', 'venue']) {
          const v = ent.metaFields[f] || '';
          if (terms.some(function (t) { return v.indexOf(t) >= 0; })) matchedIn.push(f);
        }
      }
      if (noteHits.length) matchedIn.push('note');
      const snippets = [];
      for (const n of noteHits.slice(0, 2)) {
        if (snippets.length >= 3) break;
        snippets.push({ noteId: n.noteId, field: 'note', text: makeSnippet(n.body, n.quote, q, terms) });
      }
      if (snippets.length < 3 && metaHit) {
        if (terms.some(function (t) { return ent.metaFields.abstract.indexOf(t) >= 0; })) {
          snippets.push({ field: 'abstract', text: makeSnippet(ent.metaFields.abstract, '', q, terms) });
        } else if (terms.some(function (t) { return ent.metaFields.title.indexOf(t) >= 0; })) {
          snippets.push({ field: 'title', text: makeSnippet(ent.metaFields.title, '', q, terms) });
        }
      }
      out.set(id, { matchedIn: matchedIn, snippets: snippets });
    }
    return out;
  }

  function markDirty(paperId) {
    if (paperId == null) dirtyAll = true;
    else dirty.add(String(paperId));
  }

  function reindex() {
    const t0 = Date.now();
    entries.clear();
    dirty.clear();
    builtOnce = false;
    dirtyAll = true;
    const res = sync();
    let indexedNotes = 0;
    for (const ent of entries.values()) indexedNotes += ent.notes.length;
    return {
      ok: true,
      indexedPapers: entries.size,
      indexedNotes: indexedNotes,
      errors: res.errors,
      durationMs: Math.max(0, Date.now() - t0),
    };
  }

  function stats() {
    return { entries: entries.size, dirty: dirty.size + (dirtyAll ? 1 : 0), builtOnce: builtOnce };
  }

  function paperOf(paperId) {
    const ent = entries.get(String(paperId));
    return ent && ent.paper ? ent.paper : null;
  }

  return { markDirty, sync, match, reindex, stats, paperOf };
}
