/**
 * paper-local-recovery.js · 本地恢复快照与编辑草稿（切片 2 D-36 / E-13 / X-14）
 * ------------------------------------------------------------
 * 唯一触碰 localStorage 的前端模块。只存未保存成功的本地状态（界面状态，不入库）：
 *   lxp.plr.recover.<paperId>          本会话画布布局快照 + 基准 updatedAt + 待存连线 + 本会话已接手清单
 *   lxp.plr.recover.pending.<paperId>  待处理快照队列（数组，从旧到新；上一代原样存放，当前会话不改写）
 *   lxp.plr.draft.<paperId>.<noteId>   单个编辑器草稿
 * 规则：
 *   - 快照/草稿写入按 1s 尾随节流（只写最新值）；保存成功/确认丢弃后清除。
 *   - 单篇合计（快照 + 所有草稿）超过 maxBytes（默认 1MB）放弃本次写并按论文提示一次，不影响编辑保存。
 *   - 7 天过期：读取时删除并返回 null。
 *   - 任何 storage 调用抛异常（含配额满）立即降级：清所有挂起定时器、之后写返回 false/读返回 null、
 *     onDegraded 只调一次、绝不向调用方抛出异常；不做任何网络请求。
 * 模块顶层不访问 localStorage（默认在每次调用时惰性取 globalThis.localStorage）。
 */
export const RECOVER_KEY_PREFIX = 'lxp.plr.recover.';
export const DRAFT_KEY_PREFIX = 'lxp.plr.draft.';
export const RECOVERY_THROTTLE_MS = 1000;
export const RECOVERY_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const RECOVERY_MAX_BYTES = 1024 * 1024;
const RECOVER_SEP = '\u0000';

function byteLength(str) {
  var s = String(str == null ? '' : str);
  try {
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(s).length;
  } catch (_) {}
  return s.length;
}

function finiteNum(n, fallback) {
  return typeof n === 'number' && Number.isFinite(n) ? n : fallback;
}

export function createLocalRecovery(opts) {
  var o = opts || {};
  var now = typeof o.now === 'function' ? o.now : function () { return Date.now(); };
  var setT = typeof o.setTimeout === 'function' ? o.setTimeout
    : function (fn, ms) { return setTimeout(fn, ms); };
  var clearT = typeof o.clearTimeout === 'function' ? o.clearTimeout
    : function (id) { clearTimeout(id); };
  var onDegraded = typeof o.onDegraded === 'function' ? o.onDegraded : null;
  var onWarn = typeof o.onWarn === 'function' ? o.onWarn : null;
  var maxBytes = finiteNum(o.maxBytes, RECOVERY_MAX_BYTES);
  var ttlMs = finiteNum(o.ttlMs, RECOVERY_TTL_MS);
  var throttleMs = finiteNum(o.throttleMs, RECOVERY_THROTTLE_MS);
  var degraded = false;
  var snapPending = new Map();      /* paperId -> { timer, value } */
  var draftPending = new Map();     /* paperId + sep + noteId -> { timer, value, paperId, noteId } */
  var warnedPapers = new Set();

  function snapshotKey(paperId) { return RECOVER_KEY_PREFIX + String(paperId); }
  function pendingSnapshotKey(paperId) { return RECOVER_KEY_PREFIX + 'pending.' + String(paperId); }
  function draftKey(paperId, noteId) { return DRAFT_KEY_PREFIX + String(paperId) + '.' + String(noteId); }
  function draftCompoundKey(paperId, noteId) { return String(paperId) + RECOVER_SEP + String(noteId); }

  function clearTimerEntry(entry) {
    if (!entry) return;
    if (entry.timer != null) {
      try { clearT(entry.timer); } catch (_) {}
      entry.timer = null;
    }
  }
  function clearAllTimers() {
    snapPending.forEach(function (entry) { clearTimerEntry(entry); });
    snapPending.clear();
    draftPending.forEach(function (entry) { clearTimerEntry(entry); });
    draftPending.clear();
  }
  function degrade(reason) {
    if (degraded) return;
    degraded = true;
    clearAllTimers();
    if (onDegraded) {
      try { onDegraded(String(reason || 'storage_error')); } catch (_) {}
    }
  }
  function resolveStorage() {
    if (degraded) return null;
    if (Object.prototype.hasOwnProperty.call(o, 'storage')) {
      if (!o.storage) { degrade('unavailable'); return null; }
      return o.storage;
    }
    try {
      var s = globalThis.localStorage;
      if (!s) { degrade('unavailable'); return null; }
      return s;
    } catch (_) {
      degrade('unavailable');
      return null;
    }
  }
  function rawGet(key) {
    var s = resolveStorage();
    if (!s) return { ok: false, value: null };
    try { return { ok: true, value: s.getItem(key) }; }
    catch (_) { degrade('storage_error'); return { ok: false, value: null }; }
  }
  function rawSet(key, value) {
    var s = resolveStorage();
    if (!s) return false;
    try { s.setItem(key, value); return true; }
    catch (_) { degrade('storage_error'); return false; }
  }
  function rawRemove(key) {
    var s = resolveStorage();
    if (!s) return false;
    try { s.removeItem(key); return true; }
    catch (_) { degrade('storage_error'); return false; }
  }
  function allStorageKeys() {
    var s = resolveStorage();
    if (!s) return null;
    var keys = [];
    try {
      var len = typeof s.length === 'number' && Number.isFinite(s.length) ? s.length : 0;
      if (typeof s.key === 'function') {
        for (var i = 0; i < len; i++) {
          var k = s.key(i);
          if (typeof k === 'string' && k) keys.push(k);
        }
      }
    } catch (_) {
      degrade('storage_error');
      return null;
    }
    return keys;
  }
  function warnTooBig(paperId) {
    if (warnedPapers.has(paperId)) return;
    warnedPapers.add(paperId);
    if (onWarn) {
      try {
        onWarn('本地恢复空间超过上限（' + maxBytes + ' 字节）：已停止写入恢复快照与草稿，不影响正常编辑与保存');
      } catch (_) {}
    }
  }
  function storedUsage(paperId, overrideKey, overrideJson, skipKeys) {
    var keys = allStorageKeys();
    if (keys === null) return null;
    var snapK = snapshotKey(paperId);
    var pendK = pendingSnapshotKey(paperId);
    var prefix = DRAFT_KEY_PREFIX + String(paperId) + '.';
    var total = 0;
    var replaced = false;
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k !== snapK && k !== pendK && k.indexOf(prefix) !== 0) continue;
      if (skipKeys && skipKeys.indexOf(k) >= 0) continue;
      if (overrideKey != null && k === overrideKey) {
        total += byteLength(overrideJson);
        replaced = true;
        continue;
      }
      var r = rawGet(k);
      if (!r.ok) return null;
      if (r.value != null) total += byteLength(r.value);
    }
    if (overrideKey != null && !replaced) total += byteLength(overrideJson);
    return total;
  }
  function buildRecord(value) {
    var rec = {};
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      Object.keys(value).forEach(function (k) { rec[k] = value[k]; });
    }
    if (!(typeof rec.savedAt === 'number' && Number.isFinite(rec.savedAt))) rec.savedAt = now();
    return rec;
  }
  function parseLive(raw, key) {
    var rec;
    try { rec = JSON.parse(raw); }
    catch (_) { rawRemove(key); return null; }
    if (!rec || typeof rec !== 'object' || Array.isArray(rec)) { rawRemove(key); return null; }
    if (!(typeof rec.savedAt === 'number' && Number.isFinite(rec.savedAt))) { rawRemove(key); return null; }
    if (now() - rec.savedAt > ttlMs) { rawRemove(key); return null; }
    return rec;
  }

  function cancelSnapPending(paperId) {
    var entry = snapPending.get(paperId);
    if (!entry) return null;
    clearTimerEntry(entry);
    snapPending.delete(paperId);
    return entry.value;
  }
  function cancelDraftPending(paperId, noteId) {
    var ck = draftCompoundKey(paperId, noteId);
    var entry = draftPending.get(ck);
    if (!entry) return null;
    clearTimerEntry(entry);
    draftPending.delete(ck);
    return entry.value;
  }

  function writeSnapshot(paperId, snapshot) {
    if (degraded || !paperId) return false;
    cancelSnapPending(paperId);
    var key = snapshotKey(paperId);
    var rec = buildRecord(snapshot);
    var json;
    try { json = JSON.stringify(rec); }
    catch (_) { return false; }
    var total = storedUsage(paperId, key, json);
    if (total === null) return false;
    if (total > maxBytes) { warnTooBig(paperId); return false; }
    return rawSet(key, json);
  }
  function scheduleSnapshot(paperId, snapshot) {
    if (degraded || !paperId) return;
    var entry = snapPending.get(paperId);
    if (entry) { entry.value = snapshot; return; }
    entry = { value: snapshot, timer: null };
    snapPending.set(paperId, entry);
    entry.timer = setT(function () {
      var cur = snapPending.get(paperId);
      if (cur !== entry) return;
      entry.timer = null;
      snapPending.delete(paperId);
      if (!degraded) writeSnapshot(paperId, entry.value);
    }, Math.max(0, throttleMs));
  }
  function readSnapshot(paperId) {
    if (degraded || !paperId) return null;
    var key = snapshotKey(paperId);
    var r = rawGet(key);
    if (!r.ok || r.value == null || r.value === '') return null;
    return parseLive(r.value, key);
  }
  function clearSnapshot(paperId) {
    if (!paperId) return;
    cancelSnapPending(paperId);
    if (degraded) return;
    rawRemove(snapshotKey(paperId));
  }

  function readPendingSnapshots(paperId) {
    if (degraded || !paperId) return [];
    var key = pendingSnapshotKey(paperId);
    var r = rawGet(key);
    if (!r.ok || r.value == null || r.value === '') return [];
    var parsed;
    try { parsed = JSON.parse(r.value); }
    catch (_) { rawRemove(key); return []; }
    if (Array.isArray(parsed)) {
      return parsed.filter(function (x) { return !!x && typeof x === 'object' && !Array.isArray(x); });
    }
    /* 旧格式：单个快照对象按一代包成数组 */
    if (parsed && typeof parsed === 'object') return [parsed];
    rawRemove(key);
    return [];
  }
  function writePendingSnapshots(paperId, list, skipSessionKey) {
    if (degraded || !paperId) return false;
    var key = pendingSnapshotKey(paperId);
    if (!Array.isArray(list) || !list.length) { rawRemove(key); return true; }
    var json;
    try { json = JSON.stringify(list); }
    catch (_) { return false; }
    /* 迁移/移除队首时本会话快照会被删除（或即将删除）：配额按新 pending 队列 + 草稿计算，不把旧本会话键重复计入 */
    var skipKeys = skipSessionKey ? [snapshotKey(paperId)] : null;
    var total = storedUsage(paperId, key, json, skipKeys);
    if (total === null) return false;
    if (total > maxBytes) { warnTooBig(paperId); return false; }
    return rawSet(key, json);
  }
  function appendPendingSnapshot(paperId, snapshot) {
    if (degraded || !paperId || !snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
    var list = readPendingSnapshots(paperId);
    list.push(snapshot);
    return writePendingSnapshots(paperId, list, true);
  }
  function peekPendingSnapshot(paperId) {
    var list = readPendingSnapshots(paperId);
    return list.length ? list[0] : null;
  }
  function removePendingSnapshotHead(paperId) {
    if (degraded || !paperId) return false;
    var list = readPendingSnapshots(paperId);
    if (!list.length) return false;
    list.shift();
    if (!list.length) {
      rawRemove(pendingSnapshotKey(paperId));
      return true;
    }
    return writePendingSnapshots(paperId, list, true);
  }
  /* D-45/「先写后删」：恢复队首时把新本会话快照与队首移除合成一次提交。
     配额按「去掉队首后的待处理队列 + 新本会话快照 + 草稿」计算，不把队首和旧本会话键重复计入；
     装不下时一个键都不改并返回 false。写下时先写本会话快照，再更新/删除待处理队列，
     因此任意时刻恢复内容至少有一份持久化副本。 */
  function commitRestore(paperId, sessionSnapshot) {
    if (degraded || !paperId) return false;
    if (!sessionSnapshot || typeof sessionSnapshot !== 'object' || Array.isArray(sessionSnapshot)) return false;
    var list = readPendingSnapshots(paperId);
    if (!list.length) return false;
    var rest = list.slice(1);
    var snapKey = snapshotKey(paperId);
    var pendKey = pendingSnapshotKey(paperId);
    var snapJson;
    try { snapJson = JSON.stringify(buildRecord(sessionSnapshot)); }
    catch (_) { return false; }
    var restJson = null;
    if (rest.length) {
      try { restJson = JSON.stringify(rest); }
      catch (_) { return false; }
    }
    var draftBytes = storedUsage(paperId, null, null, [snapKey, pendKey]);
    if (draftBytes === null) return false;
    var total = draftBytes + byteLength(snapJson) + (rest.length ? byteLength(restJson) : 0);
    if (total > maxBytes) { warnTooBig(paperId); return false; }
    cancelSnapPending(paperId);
    if (!rawSet(snapKey, snapJson)) return false;
    if (rest.length) {
      if (!rawSet(pendKey, restJson)) return false;
    } else {
      if (!rawRemove(pendKey)) return false;
    }
    return true;
  }

  function writeDraft(paperId, noteId, draft) {
    if (degraded || !paperId || !noteId) return false;
    cancelDraftPending(paperId, noteId);
    var key = draftKey(paperId, noteId);
    var rec = buildRecord(draft);
    var json;
    try { json = JSON.stringify(rec); }
    catch (_) { return false; }
    var total = storedUsage(paperId, key, json);
    if (total === null) return false;
    if (total > maxBytes) { warnTooBig(paperId); return false; }
    return rawSet(key, json);
  }
  function scheduleDraft(paperId, noteId, draft) {
    if (degraded || !paperId || !noteId) return;
    var ck = draftCompoundKey(paperId, noteId);
    var entry = draftPending.get(ck);
    if (entry) { entry.value = draft; return; }
    entry = { value: draft, paperId: paperId, noteId: noteId, timer: null };
    draftPending.set(ck, entry);
    entry.timer = setT(function () {
      var cur = draftPending.get(ck);
      if (cur !== entry) return;
      entry.timer = null;
      draftPending.delete(ck);
      if (!degraded) writeDraft(paperId, noteId, entry.value);
    }, Math.max(0, throttleMs));
  }
  function readDraft(paperId, noteId) {
    if (degraded || !paperId || !noteId) return null;
    var key = draftKey(paperId, noteId);
    var r = rawGet(key);
    if (!r.ok || r.value == null || r.value === '') return null;
    return parseLive(r.value, key);
  }
  function listDrafts(paperId) {
    if (degraded || !paperId) return [];
    var keys = allStorageKeys();
    if (keys === null) return [];
    var prefix = DRAFT_KEY_PREFIX + String(paperId) + '.';
    var out = [];
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.indexOf(prefix) !== 0) continue;
      var noteId = k.slice(prefix.length);
      if (!noteId) continue;
      var r = rawGet(k);
      if (!r.ok) return [];
      if (r.value == null || r.value === '') continue;
      var rec = parseLive(r.value, k);
      if (!rec) continue;
      out.push(Object.assign({}, rec, { noteId: noteId }));
    }
    return out;
  }
  function clearDraft(paperId, noteId) {
    if (!paperId || !noteId) return;
    cancelDraftPending(paperId, noteId);
    if (degraded) return;
    rawRemove(draftKey(paperId, noteId));
  }
  function clearAllForPaper(paperId) {
    if (!paperId) return;
    var pid = String(paperId);
    snapPending.forEach(function (entry, key) {
      if (String(key) === pid) { clearTimerEntry(entry); snapPending.delete(key); }
    });
    draftPending.forEach(function (entry, key) {
      if (String(entry.paperId) === pid) { clearTimerEntry(entry); draftPending.delete(key); }
    });
    if (degraded) return;
    rawRemove(snapshotKey(paperId));
    rawRemove(pendingSnapshotKey(paperId));
    var keys = allStorageKeys();
    if (keys === null) return;
    var prefix = DRAFT_KEY_PREFIX + pid + '.';
    for (var i = 0; i < keys.length; i++) {
      if (keys[i].indexOf(prefix) === 0) rawRemove(keys[i]);
    }
  }
  function usageBytes(paperId) {
    if (degraded || !paperId) return 0;
    var total = storedUsage(paperId, null, null);
    return total == null ? 0 : total;
  }

  return {
    isDegraded: function () { return degraded; },
    snapshotKey: snapshotKey,
    pendingSnapshotKey: pendingSnapshotKey,
    draftKey: draftKey,
    scheduleSnapshot: scheduleSnapshot,
    writeSnapshot: writeSnapshot,
    readSnapshot: readSnapshot,
    clearSnapshot: clearSnapshot,
    readPendingSnapshots: readPendingSnapshots,
    appendPendingSnapshot: appendPendingSnapshot,
    peekPendingSnapshot: peekPendingSnapshot,
    removePendingSnapshotHead: removePendingSnapshotHead,
    commitRestore: commitRestore,
    scheduleDraft: scheduleDraft,
    writeDraft: writeDraft,
    readDraft: readDraft,
    listDrafts: listDrafts,
    clearDraft: clearDraft,
    clearAllForPaper: clearAllForPaper,
    usageBytes: usageBytes,
  };
}
