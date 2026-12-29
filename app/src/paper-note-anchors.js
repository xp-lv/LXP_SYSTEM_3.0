/**
 * paper-note-anchors.js · 切片 8 多区域锚点纯函数（零 DOM / 零存储）
 * ------------------------------------------------------------
 * noteAnchors(note)：统一展开 [主锚, ...合法附加锚]；
 * regionCount(note)：区域数量；
 * addRegionToDraft / promoteExtraToMain / removeRegionFromDraft：区域篮不可变累积操作。
 */

function normalizeRegionQuote(q) {
  return typeof q === 'string' ? q.replace(/\s+/g, ' ').trim() : '';
}

function isObj(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function cloneRegion(region) {
  var out = Object.assign({}, region);
  if (Array.isArray(region.rects)) {
    out.rects = region.rects.map(function (r) { return Array.isArray(r) ? r.slice() : r; });
  }
  return out;
}

function normalizeDraft(draft) {
  var d = isObj(draft) ? draft : {};
  var anchor = isObj(d.anchor) ? d.anchor : null;
  var extras = Array.isArray(d.extraAnchors)
    ? d.extraAnchors.filter(function (a) { return isObj(a); })
    : [];
  return { anchor: anchor, extraAnchors: extras };
}

export function noteAnchors(note) {
  if (!isObj(note)) return [];
  if (note.type === 'paper-summary' || !note.anchor || !isObj(note.anchor)) return [];
  var list = [note.anchor];
  if (Array.isArray(note.extraAnchors)) {
    for (var i = 0; i < note.extraAnchors.length; i++) {
      var a = note.extraAnchors[i];
      if (isObj(a) && Number.isFinite(Number(a.page)) && Number(a.page) >= 1) list.push(a);
    }
  }
  return list;
}

export function regionCount(note) {
  return noteAnchors(note).length;
}

export function addRegionToDraft(draft, region) {
  var d = normalizeDraft(draft);
  var base = { anchor: d.anchor, extraAnchors: d.extraAnchors.slice() };
  if (!isObj(region) || !Number.isInteger(region.page) || region.page < 1) {
    return { draft: base, added: false, reason: 'invalid' };
  }
  var page = region.page;
  var qKey = normalizeRegionQuote(region.quote);
  var existing = [];
  if (d.anchor) existing.push(d.anchor);
  for (var i = 0; i < d.extraAnchors.length; i++) existing.push(d.extraAnchors[i]);
  for (var j = 0; j < existing.length; j++) {
    var a = existing[j];
    if (!isObj(a)) continue;
    if (Number(a.page) === page && normalizeRegionQuote(a.quote) === qKey) {
      return { draft: base, added: false, reason: 'duplicate' };
    }
  }
  var copy = cloneRegion(region);
  if (d.anchor == null) {
    return { draft: { anchor: copy, extraAnchors: base.extraAnchors }, added: true };
  }
  if (d.extraAnchors.length >= 12) {
    return { draft: base, added: false, reason: 'limit' };
  }
  base.extraAnchors.push(copy);
  return { draft: base, added: true };
}

export function promoteExtraToMain(draft, index) {
  var d = normalizeDraft(draft);
  if (!Number.isInteger(index) || index < 0 || index >= d.extraAnchors.length) return draft;
  var extras = d.extraAnchors.slice();
  var promoted = extras[index];
  if (d.anchor != null) extras[index] = d.anchor;
  else extras.splice(index, 1);
  return { anchor: promoted, extraAnchors: extras };
}

export function removeRegionFromDraft(draft, index, isMain) {
  var d = normalizeDraft(draft);
  if (isMain) {
    if (d.anchor == null && !d.extraAnchors.length) return { draft: null, empty: true };
    if (d.extraAnchors.length > 0) {
      var next = d.extraAnchors.slice();
      var promoted = next.shift();
      return { draft: { anchor: promoted, extraAnchors: next } };
    }
    return { draft: null, empty: true };
  }
  if (!Number.isInteger(index) || index < 0 || index >= d.extraAnchors.length) {
    return { draft: { anchor: d.anchor, extraAnchors: d.extraAnchors.slice() } };
  }
  var extras = d.extraAnchors.slice();
  extras.splice(index, 1);
  return { draft: { anchor: d.anchor, extraAnchors: extras } };
}
