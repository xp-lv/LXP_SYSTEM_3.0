/* sync-merge.js · 全量文档三向合并
   base  = 上次与云端确认一致的文档（共同祖先）
   local = 当前本地导出文档
   remote= 云端最新文档

   合并口径：
   - 对象按字段递归，数组按 id / nodeId 递归；没有 id 的数组（checklist、
     island.treeSlots）作为原子值处理；
   - 只有一边改动 → 自动采用；
   - 两边改同一字段 → 默认保留本地，并记录 conflict（云端原值由 sync.js
     另存为 conflict 备份）；
   - 一边删除、另一边修改 → 本地优先（本地删则删，本地改则留），记录 conflict。
   纯函数，无 DOM/网络依赖。 */

function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }

function clone(v) {
  if (v === undefined || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map(clone);
  const o = {};
  for (const k in v) if (v[k] !== undefined) o[k] = clone(v[k]);
  return o;
}

function stable(v) {
  if (v === undefined) return 'undefined';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(stable).join(',') + ']';
  const keys = Object.keys(v).filter(function (k) { return v[k] !== undefined; }).sort();
  return '{' + keys.map(function (k) { return JSON.stringify(k) + ':' + stable(v[k]); }).join(',') + '}';
}

function sameValue(a, b) { return stable(a) === stable(b); }

function withoutSavedAt(doc) {
  if (!isObj(doc)) return doc;
  const o = clone(doc);
  delete o.savedAt;
  return o;
}

/* 文档内容相等（忽略 savedAt：它是每次写入都会变的版本号） */
export function docEqual(a, b) { return sameValue(withoutSavedAt(a), withoutSavedAt(b)); }

function conflictPath(path) {
  return path.filter(function (x) { return x !== '' && x != null; }).join('.');
}

function preview(v) {
  if (v === undefined) return undefined;
  if (v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return { type: 'array', length: v.length };
  return { type: 'object', keys: Object.keys(v).slice(0, 8) };
}

function addConflict(conflicts, path, kind, localVal, remoteVal) {
  conflicts.push({
    path: conflictPath(path),
    kind: kind,
    local: preview(localVal),
    remote: preview(remoteVal),
  });
}

/* 数组 key：所有元素都有 id 或 nodeId 时才能按 id 合并 */
function arrayKey(baseArr, localArr, remoteArr) {
  const all = [];
  for (const arr of [baseArr || [], localArr || [], remoteArr || []]) {
    for (const item of arr) all.push(item);
  }
  if (!all.length) return null;
  for (const item of all) if (!isObj(item)) return null;
  if (all.every(function (x) { return x.id !== undefined && x.id !== null; })) return 'id';
  if (all.every(function (x) { return x.nodeId !== undefined && x.nodeId !== null; })) return 'nodeId';
  return null;
}

function sameCommonOrder(a, b) {
  return a.length === b.length && a.every(function (v, i) { return v === b[i]; });
}

function mergeArrayById(baseArr, localArr, remoteArr, keyName, path, conflicts) {
  const bm = new Map(), lm = new Map(), rm = new Map();
  (baseArr || []).forEach(function (x) { bm.set(x[keyName], x); });
  (localArr || []).forEach(function (x) { lm.set(x[keyName], x); });
  (remoteArr || []).forEach(function (x) { rm.set(x[keyName], x); });

  const baseKeys = Array.from(bm.keys());
  const localKeys = Array.from(lm.keys());
  const remoteKeys = Array.from(rm.keys());
  const localCommon = localKeys.filter(function (k) { return bm.has(k) || rm.has(k); });
  const remoteCommon = remoteKeys.filter(function (k) { return bm.has(k) || lm.has(k); });
  const baseCommon = baseKeys.filter(function (k) { return lm.has(k) || rm.has(k); });
  /* 只有远端改了顺序、本地没改 → 用远端顺序；否则本地顺序优先 */
  const order = (sameCommonOrder(localCommon, baseCommon) && !sameCommonOrder(remoteCommon, baseCommon))
    ? remoteKeys.slice()
    : localKeys.slice();
  remoteKeys.forEach(function (k) { if (order.indexOf(k) < 0) order.push(k); });
  localKeys.forEach(function (k) { if (order.indexOf(k) < 0) order.push(k); });

  const out = [];
  order.forEach(function (k) {
    const bH = bm.has(k), lH = lm.has(k), rH = rm.has(k);
    const b = bm.get(k), l = lm.get(k), r = rm.get(k);
    const p = path.concat(String(k));
    if (lH && rH) {
      if (bH) {
        const v = mergeValue(b, l, r, p, conflicts);
        if (v !== undefined) out.push(v);
      } else {
        /* 双方都新增了同一 id：按字段合并 */
        const v = mergeValue(undefined, l, r, p, conflicts);
        if (v !== undefined) out.push(v);
      }
      return;
    }
    if (lH && !rH) {
      if (!bH) { out.push(clone(l)); return; }             /* 本地新增 */
      if (sameValue(l, b)) return;                          /* 远端删除、本地未改 → 删除 */
      addConflict(conflicts, p, 'remote-deleted-local-modified', l, undefined);
      out.push(clone(l));                                   /* 本地修改优先 */
      return;
    }
    if (!lH && rH) {
      if (!bH) { out.push(clone(r)); return; }              /* 远端新增 */
      if (sameValue(r, b)) return;                          /* 本地删除、远端未改 → 删除 */
      addConflict(conflicts, p, 'local-deleted-remote-modified', undefined, r);
      /* 本地删除优先 */
    }
  });
  return out;
}

function mergeObject(baseObj, localObj, remoteObj, path, conflicts) {
  const b = baseObj || {}, l = localObj || {}, r = remoteObj || {};
  const out = {};
  const keys = Object.keys(l);
  Object.keys(r).forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k); });
  Object.keys(b).forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k); });
  keys.forEach(function (k) {
    const bH = Object.prototype.hasOwnProperty.call(b, k);
    const lH = Object.prototype.hasOwnProperty.call(l, k);
    const rH = Object.prototype.hasOwnProperty.call(r, k);
    const p = path.concat(k);
    if (lH && rH) {
      const v = mergeValue(b[k], l[k], r[k], p, conflicts);
      if (v !== undefined) out[k] = v;
      return;
    }
    if (lH && !rH) {
      if (!bH) { out[k] = clone(l[k]); return; }
      if (sameValue(l[k], b[k])) return;
      addConflict(conflicts, p, 'remote-deleted-local-modified', l[k], undefined);
      out[k] = clone(l[k]);
      return;
    }
    if (!lH && rH) {
      if (!bH) { out[k] = clone(r[k]); return; }
      if (sameValue(r[k], b[k])) return;
      addConflict(conflicts, p, 'local-deleted-remote-modified', undefined, r[k]);
      /* 本地删除优先 */
    }
  });
  return out;
}

function mergeValue(baseVal, localVal, remoteVal, path, conflicts) {
  if (sameValue(localVal, remoteVal)) return clone(localVal);
  if (sameValue(localVal, baseVal)) return clone(remoteVal);
  if (sameValue(remoteVal, baseVal)) return clone(localVal);

  const lIsArr = Array.isArray(localVal), rIsArr = Array.isArray(remoteVal);
  if (lIsArr && rIsArr) {
    const bArr = Array.isArray(baseVal) ? baseVal : [];
    const keyName = arrayKey(bArr, localVal, remoteVal);
    if (keyName) return mergeArrayById(bArr, localVal, remoteVal, keyName, path, conflicts);
    addConflict(conflicts, path, 'array-conflict', localVal, remoteVal);
    return clone(localVal);
  }

  if (isObj(localVal) && isObj(remoteVal)) {
    const bObj = isObj(baseVal) ? baseVal : {};
    return mergeObject(bObj, localVal, remoteVal, path, conflicts);
  }

  addConflict(conflicts, path, 'value-conflict', localVal, remoteVal);
  return clone(localVal);
}

/**
 * @param {object|null} base 共同祖先文档
 * @param {object} local 本地文档
 * @param {object} remote 云端文档
 * @returns {{doc: object, conflicts: object[]}}
 */
export function merge3(base, local, remote) {
  const conflicts = [];
  const b = withoutSavedAt(base || {});
  const l = withoutSavedAt(local || {});
  const r = withoutSavedAt(remote || {});
  const doc = mergeValue(b, l, r, [], conflicts) || {};
  if (isObj(doc)) {
    /* R82：合并结果取两侧最高 schema——v3 治理档不得被降级标注为 v2 */
    doc.schema = Math.max(l.schema || 2, r.schema || 2);
    doc.savedAt = Date.now();
  }
  return { doc: doc, conflicts: conflicts };
}
