/**
 * paper-reanchor.js · 切片 4 重锚纯逻辑（无 fs / 无 fetch）
 * ------------------------------------------------------------
 * - normalizeSearchText：换行/连字符断词拼接 + 空白折叠 + 小写
 * - planReanchor：按新 PDF 各页文本与 items 对齐映射，给出 keep/remap/stale 预检项
 * - resolveCommitDecisions：把 plan items + 用户 overrides 落定为 store 事务的 decisions
 */

function clampInt(n, min, max) {
  const v = Number.isFinite(Number(n)) ? Math.trunc(Number(n)) : min;
  if (v < min) return min;
  if (v > max) return max;
  return v;
}
function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(1, v));
}
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

/* 与 normalizeSearchText 完全同一规则：
   1) CRLF/CR → LF
   2) 行末连字符断词：`-\n\s*` 移除（只拼 `-\n`，不拼 `- `）
   3) 所有空白折叠为单空格并 trim
   4) 小写 */
export function normalizeSearchText(input) {
  let s = String(input == null ? '' : input).replace(/\r\n?/g, '\n');
  s = s.replace(/-\n\s*/g, '');
  s = s.replace(/\s+/g, ' ').trim().toLowerCase();
  return s;
}

function normalizeNeedle(quote) {
  const q = typeof quote === 'string' ? quote : '';
  const needle = normalizeSearchText(q);
  const nonSpace = [...needle.replace(/\s/g, '')].length;
  return { needle, usable: !!needle && nonSpace >= 8 };
}

/* 每页构造 {page, norm, itemIndexByPos, items}：
   - 主文本源为 page.text；缺失/空串时才按 items 顺序拼接 item.str。
   - 把 norm 的每个字符位置映射回包含它的 item 下标（用于命中区间取 rect 外接框）。 */
function buildPageIndex(page, indexFallback) {
  const pageNo = page && Number.isInteger(page.page) ? page.page : indexFallback + 1;
  const items = page && Array.isArray(page.items) ? page.items : [];
  let rawText = page && typeof page.text === 'string' ? page.text : '';
  let synthetic = false;
  if (!rawText) {
    synthetic = true;
    rawText = items.map(function (it) { return String(it && it.str != null ? it.str : ''); }).join('\n');
  }
  const itemIndexAt = new Array(rawText.length).fill(null);
  if (items.length) {
    if (synthetic) {
      let pos = 0;
      for (let idx = 0; idx < items.length; idx++) {
        const s = String(items[idx] && items[idx].str != null ? items[idx].str : '');
        for (let k = 0; k < s.length && pos < rawText.length; k++, pos++) itemIndexAt[pos] = idx;
        if (pos < rawText.length && rawText[pos] === '\n') pos++;
      }
    } else {
      /* 顺序对齐：允许 text 中在两 item 之间插入换行/空白（片 6 提取器的排版插入），字符逐一对齐。 */
      let cursor = 0;
      for (let idx = 0; idx < items.length; idx++) {
        const s = String(items[idx] && items[idx].str != null ? items[idx].str : '');
        if (!s) continue;
        let pos = cursor;
        const positions = [];
        let ok = true;
        for (let k = 0; k < s.length; k++) {
          const ch = s[k];
          while (pos < rawText.length && rawText[pos] !== ch && /\s/.test(rawText[pos])) pos++;
          if (pos < rawText.length && rawText[pos] === ch) {
            positions.push(pos);
            pos++;
          } else { ok = false; break; }
        }
        if (ok) {
          for (const p of positions) itemIndexAt[p] = idx;
          cursor = pos;
        }
      }
    }
  }
  /* 先把 CR/CRLF 规范为 LF（保留 origin 下标指向 rawText）。 */
  const chars = [];
  for (let i = 0; i < rawText.length; i++) {
    const c = rawText[i];
    if (c === '\r') {
      if (rawText[i + 1] === '\n') { chars.push({ ch: '\n', orig: i }); i++; }
      else chars.push({ ch: '\n', orig: i });
    } else chars.push({ ch: c, orig: i });
  }
  let norm = '';
  const itemIndexByPos = [];
  let pendingSpace = false;
  let lastItem = null;
  let i = 0;
  while (i < chars.length) {
    const ch = chars[i].ch;
    if (ch === '-' && i + 1 < chars.length && chars[i + 1].ch === '\n') {
      i += 2;
      while (i < chars.length && /\s/.test(chars[i].ch)) i++;
      continue;
    }
    if (/\s/.test(ch)) { pendingSpace = true; i++; continue; }
    if (pendingSpace) {
      pendingSpace = false;
      if (norm.length > 0) {
        norm += ' ';
        itemIndexByPos.push(lastItem);
      }
    }
    const orig = chars[i].orig;
    const rawItem = itemIndexAt[orig];
    if (rawItem != null) lastItem = rawItem;
    const lower = ch.toLowerCase();
    for (let k = 0; k < lower.length; k++) {
      norm += lower[k];
      itemIndexByPos.push(itemIndexAt[orig]);
    }
    i++;
  }
  return { page: pageNo, norm, itemIndexByPos, items };
}

function findHits(haystack, needle) {
  if (!needle || !haystack) return [];
  const out = [];
  let from = 0;
  while (from <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, from);
    if (idx < 0) break;
    out.push({ start: idx, end: idx + needle.length });
    from = idx + needle.length;
  }
  return out;
}

function rectsForRange(pageIdx, start, end) {
  const items = pageIdx && pageIdx.items;
  if (!items || !items.length) return null;
  const used = new Set();
  for (let k = start; k < end; k++) {
    const idx = pageIdx.itemIndexByPos[k];
    if (idx != null) used.add(idx);
  }
  if (!used.size) return null;
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity;
  for (const idx of used) {
    const r = items[idx] && items[idx].rect;
    if (!Array.isArray(r) || r.length !== 4) continue;
    const a = Number(r[0]), b = Number(r[1]), c = Number(r[2]), d = Number(r[3]);
    if (![a, b, c, d].every(Number.isFinite)) continue;
    if (a < x1) x1 = a;
    if (b < y1) y1 = b;
    if (c > x2) x2 = c;
    if (d > y2) y2 = d;
  }
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  x1 = clamp01(x1); y1 = clamp01(y1); x2 = clamp01(x2); y2 = clamp01(y2);
  if (!(x2 > x1) || !(y2 > y1)) return null;
  return [[x1, y1, x2, y2]];
}

function planOneAnchor(quote, oldPage, pageIndexes, maxPage, newPages) {
  const effectiveOld = oldPage == null ? 1 : oldPage;
  const { needle, usable } = normalizeNeedle(quote);
  const clampedPage = clampInt(effectiveOld, 1, maxPage);
  if (usable) {
    const hits = [];
    for (const pi of pageIndexes) {
      const found = findHits(pi.norm, needle);
      for (const h of found) hits.push({ page: pi.page, pageIdx: pi, start: h.start, end: h.end });
    }
    if (hits.length === 1) {
      const hit = hits[0];
      const rects = rectsForRange(hit.pageIdx, hit.start, hit.end);
      const out = {
        action: 'remap',
        oldPage,
        newPage: hit.page,
        confidence: 'high',
        reason: 'quote 在新 PDF 第 ' + hit.page + ' 页唯一命中',
      };
      if (rects) out.rects = rects;
      return out;
    }
    if (hits.length > 1) {
      const candidatePages = [...new Set(hits.map(function (h) { return h.page; }))].sort(function (a, b) { return a - b; });
      const candidates = candidatePages.slice(0, 10);
      let reason = (candidatePages.length > 1 ? '引文在新 PDF 多页/多处出现' : '引文在新 PDF 同页多处出现') +
        '（候选页：' + candidates.join(',') + '）';
      if (effectiveOld > newPages) reason += '；原页码超出新 PDF 总页数';
      return {
        action: 'stale',
        oldPage,
        newPage: clampedPage,
        confidence: 'none',
        reason,
        candidates,
      };
    }
    let reason = '引文在新 PDF 未找到（可能已改写或重排），请人工指定页码';
    if (effectiveOld > newPages) reason += '；原页码超出新 PDF 总页数';
    return {
      action: 'stale',
      oldPage,
      newPage: clampedPage,
      confidence: 'none',
      reason,
    };
  }
  /* 无可用 quote：页级锚点只能按原页码保守保留；超页则 stale */
  if (effectiveOld <= maxPage && effectiveOld <= (newPages || maxPage)) {
    return {
      action: 'keep',
      oldPage,
      newPage: effectiveOld,
      confidence: 'manual_assumed',
      reason: '无可用 quote，页码按原值保留待确认',
    };
  }
  return {
    action: 'stale',
    oldPage,
    newPage: clampedPage,
    confidence: 'none',
    reason: '原页码超出新 PDF 页数且无可用 quote，请人工指定页码',
  };
}

function planExtraAnchors(note, pageIndexes, maxPage, newPages) {
  const extras = Array.isArray(note && note.extraAnchors) ? note.extraAnchors : [];
  const out = [];
  for (let i = 0; i < extras.length; i++) {
    const ea = extras[i] && typeof extras[i] === 'object' ? extras[i] : {};
    const oldPage = Number.isInteger(ea.page) ? ea.page : null;
    const quote = typeof ea.quote === 'string' ? ea.quote : '';
    const r = planOneAnchor(quote, oldPage, pageIndexes, maxPage, newPages);
    const ep = {
      index: i,
      oldPage: r.oldPage,
      newPage: r.newPage,
      status: r.action === 'stale' ? 'stale' : (r.action === 'keep' ? 'keep' : 'remap'),
      quote,
      reason: r.reason,
    };
    if (r.rects) ep.rects = r.rects;
    if (r.candidates) ep.candidates = r.candidates;
    out.push(ep);
  }
  return out;
}

export function planReanchor(input) {
  const o = input || {};
  const notes = Array.isArray(o.notes) ? o.notes : [];
  const newPagesData = Array.isArray(o.newPagesData) ? o.newPagesData : [];
  const declaredPages = Number.isInteger(o.newPages) && o.newPages > 0 ? o.newPages : 0;
  const maxPageInData = newPagesData.reduce(function (m, p) {
    const pn = p && Number.isInteger(p.page) ? p.page : 0;
    return pn > m ? pn : m;
  }, 0);
  const newPages = declaredPages || maxPageInData || newPagesData.length || 0;
  const maxPage = Math.max(1, newPages);
  const pageIndexes = newPagesData.map(function (p, i) { return buildPageIndex(p, i); });

  const items = [];
  let keepCount = 0, remapCount = 0, staleCount = 0;

  for (const n of notes) {
    if (!n || typeof n !== 'object') continue;
    const noteId = n.id || n.noteId;
    const type = n.type === 'paper-summary' ? 'paper-summary' : (n.type === 'concept' ? 'concept' : 'anchored');
    if (type === 'paper-summary' || type === 'concept') {
      items.push({
        noteId,
        type: type,
        action: 'keep',
        status: 'keep',
        oldPage: null,
        newPage: null,
        confidence: 'none',
        reason: type === 'concept' ? '概念笔记无页锚点，保持不变' : '论文级总笔记无页锚点，保持不变',
      });
      keepCount++;
      continue;
    }
    const anchor = n.anchor && typeof n.anchor === 'object' ? n.anchor : null;
    const oldPage = anchor && Number.isInteger(anchor.page) ? anchor.page : null;
    const quote = anchor && typeof anchor.quote === 'string' ? anchor.quote : '';
    const r = planOneAnchor(quote, oldPage, pageIndexes, maxPage, newPages);
    const extraPlans = planExtraAnchors(n, pageIndexes, maxPage, newPages);
    const hasStaleExtra = extraPlans.some(function (ep) { return ep.status === 'stale'; });
    const item = {
      noteId,
      type: 'anchored',
      action: r.action,
      status: r.action,
      oldPage: r.oldPage,
      newPage: r.newPage,
      confidence: r.confidence,
      reason: r.reason,
      quote,
      extraPlans,
      extraAnchorPlans: extraPlans,
      hasStaleExtra,
    };
    if (r.rects) item.rects = r.rects;
    if (r.candidates) item.candidates = r.candidates;
    items.push(item);
    if (r.action === 'remap') remapCount++;
    else if (r.action === 'keep') keepCount++;
    else staleCount++;
  }

  return {
    items,
    summary: { total: items.length, keep: keepCount, remap: remapCount, stale: staleCount },
  };
}

function sliceReason(s) {
  return [...String(s == null ? '' : s)].slice(0, 200).join('');
}

function getNoteById(notesById, id) {
  if (!notesById) return null;
  if (typeof notesById.get === 'function') return notesById.get(id) || null;
  return hasOwn(notesById, id) ? notesById[id] : null;
}

function isValidRectsArray(r) {
  if (!Array.isArray(r) || r.length === 0) return false;
  return r.every(function (x) {
    return Array.isArray(x) && x.length === 4 &&
      x.every(function (n) { return typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 1; }) &&
      x[2] > x[0] && x[3] > x[1];
  });
}
function cloneRectsArray(r) {
  return r.map(function (x) { return [x[0], x[1], x[2], x[3]]; });
}
function resolveOverrideRects(quote, page, pageIndexes) {
  const q = typeof quote === 'string' ? quote : '';
  const { needle, usable } = normalizeNeedle(q);
  if (usable && pageIndexes.length) {
    const pi = pageIndexes.find(function (p) { return p.page === page; });
    if (pi) {
      const hits = findHits(pi.norm, needle);
      if (hits.length === 1) {
        const rects = rectsForRange(pi, hits[0].start, hits[0].end);
        if (rects) return { found: true, rects };
      }
    }
  }
  return { found: false, rects: null };
}
function parseExtraOverrideValue(val) {
  if (Number.isInteger(val) && val >= 1) return { page: val, rects: null };
  if (val && typeof val === 'object' && !Array.isArray(val)) {
    if (Number.isInteger(val.page) && val.page >= 1) {
      let rects = null;
      if (isValidRectsArray(val.rects)) rects = cloneRectsArray(val.rects);
      return { page: val.page, rects };
    }
  }
  return null;
}

export function resolveCommitDecisions(planItems, overrides, opts) {
  const o = opts || {};
  const items = Array.isArray(planItems) ? planItems : [];
  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const notesById = o.notesById || null;
  const newPagesData = Array.isArray(o.newPagesData) ? o.newPagesData : [];
  const pageIndexes = newPagesData.length
    ? newPagesData.map(function (p, i) { return buildPageIndex(p, i); })
    : [];
  const out = [];

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'paper-summary' || item.type === 'concept') continue;
    const noteId = item.noteId;
    const note = getNoteById(notesById, noteId);
    const oldStale = !!(note && note.stale === true);
    const oldStaleReason = oldStale && typeof note.staleReason === 'string' && note.staleReason.trim()
      ? note.staleReason : null;

    /* overrides 兼容旧数值（主锚）与新对象 {page?|anchorPage?, extra?|extraPages?} */
    const rawOv = hasOwn(ov, noteId) ? ov[noteId] : undefined;
    let mainOverridePage = null;
    let extraOverrideMap = null;
    if (rawOv !== undefined && rawOv !== null) {
      if (rawOv && typeof rawOv === 'object' && !Array.isArray(rawOv)) {
        if (Number.isInteger(rawOv.page)) mainOverridePage = rawOv.page;
        else if (Number.isInteger(rawOv.anchorPage)) mainOverridePage = rawOv.anchorPage;
        const ex = rawOv.extra !== undefined ? rawOv.extra : rawOv.extraPages;
        if (ex && typeof ex === 'object' && !Array.isArray(ex)) extraOverrideMap = ex;
      } else {
        mainOverridePage = rawOv;
      }
    }
    const hasMainOverride = mainOverridePage !== null;

    const planExtras = Array.isArray(item.extraPlans)
      ? item.extraPlans
      : (Array.isArray(item.extraAnchorPlans) ? item.extraAnchorPlans : []);
    const noteExtras = note && Array.isArray(note.extraAnchors) ? note.extraAnchors : [];
    const extraCount = Math.max(planExtras.length, noteExtras.length);
    const extraActions = [];
    for (let i = 0; i < extraCount; i++) {
      const ep = planExtras[i] && typeof planExtras[i] === 'object' ? planExtras[i] : null;
      const ne = noteExtras[i] && typeof noteExtras[i] === 'object' ? noteExtras[i] : null;
      const quote = ne && typeof ne.quote === 'string' ? ne.quote
        : (ep && typeof ep.quote === 'string' ? ep.quote : '');
      const oldPage = ep && Number.isInteger(ep.oldPage) ? ep.oldPage
        : (ne && Number.isInteger(ne.page) ? ne.page : 1);
      const rawStatus = ep ? (ep.status || ep.action) : '';
      const planStatus = rawStatus === 'remap' || rawStatus === 'keep' ? rawStatus : 'stale';
      const newPage = ep && Number.isInteger(ep.newPage) ? ep.newPage : oldPage;
      const extraOvRaw = extraOverrideMap
        ? (hasOwn(extraOverrideMap, String(i)) ? extraOverrideMap[String(i)] : undefined)
        : undefined;
      const parsed = parseExtraOverrideValue(extraOvRaw);
      if (parsed) {
        let rects = parsed.rects;
        let reason = '按用户指定页码落定';
        if (!rects) {
          const hit = resolveOverrideRects(quote, parsed.page, pageIndexes);
          if (hit.found) { rects = hit.rects; reason = '按用户指定页码落定，引文在该页唯一命中'; }
        }
        extraActions.push({
          index: i,
          action: 'override',
          page: parsed.page,
          rects: rects || null,
          stale: false,
          reason,
        });
        continue;
      }
      if (planStatus === 'remap') {
        const rects = ep && isValidRectsArray(ep.rects) ? cloneRectsArray(ep.rects) : null;
        extraActions.push({
          index: i,
          action: 'remap',
          page: newPage,
          rects,
          stale: false,
          reason: ep && ep.reason ? ep.reason : 'quote 在新 PDF 唯一命中',
        });
      } else if (planStatus === 'keep') {
        extraActions.push({
          index: i,
          action: 'keep',
          page: newPage,
          rects: 'keep',
          stale: true,
          staleReason: '页码按原值保留，未验证新 PDF 内容位置',
          reason: ep && ep.reason ? ep.reason : '无可用 quote，页码按原值保留待确认',
        });
      } else {
        extraActions.push({
          index: i,
          action: 'stale',
          page: newPage,
          rects: null,
          stale: true,
          staleReason: sliceReason(ep && ep.reason ? ep.reason : '锚点待人工核对'),
          reason: ep && ep.reason ? ep.reason : '锚点待人工核对',
        });
      }
    }
    const hasStaleExtra = extraActions.some(function (a) { return a.stale === true; });

    if (hasMainOverride) {
      const page = mainOverridePage;
      let rects = 'keep';
      let reason = '按用户指定页码落定';
      const quote = note && note.anchor && typeof note.anchor.quote === 'string' ? note.anchor.quote : '';
      const { needle, usable } = normalizeNeedle(quote);
      if (usable && pageIndexes.length) {
        const pi = pageIndexes.find(function (p) { return p.page === page; });
        if (pi) {
          const hits = findHits(pi.norm, needle);
          if (hits.length === 1) {
            rects = rectsForRange(pi, hits[0].start, hits[0].end) || null;
            reason = '按用户指定页码落定，引文在该页唯一命中';
          }
        }
      }
      out.push({
        noteId,
        action: 'override',
        page,
        rects,
        stale: false,
        reason,
        extraActions,
        hasStaleExtra,
      });
      continue;
    }

    const rawAction = item.action || item.status;
    const action = rawAction === 'remap' ? 'remap' : (rawAction === 'keep' ? 'keep' : 'stale');
    const page = item.newPage;
    if (action === 'remap') {
      out.push({
        noteId,
        action: 'remap',
        page,
        rects: item.rects || null,
        stale: false,
        reason: item.reason,
        extraActions,
        hasStaleExtra,
      });
    } else if (action === 'keep') {
      out.push({
        noteId,
        action: 'keep',
        page,
        rects: 'keep',
        stale: true,
        staleReason: oldStaleReason || '页码按原值保留，未验证新 PDF 内容位置',
        reason: item.reason,
        extraActions,
        hasStaleExtra,
      });
    } else {
      out.push({
        noteId,
        action: 'stale',
        page,
        rects: null,
        stale: true,
        staleReason: oldStaleReason || sliceReason(item.reason || '锚点待人工核对'),
        reason: item.reason,
        extraActions,
        hasStaleExtra,
      });
    }
  }
  return { items: out };
}
