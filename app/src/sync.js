/**
 * sync.js · 全量实时同步 v4（单用户多设备）
 *
 * 与 v3 的区别：
 *   - 不再“只合并本地新增临时任务”；本地/云端整包做三向合并（base 为共同祖先）
 *   - 本地变更整包 push（400ms 防抖），冲突时自动拉取 → 合并 → 重试，不丢树改动
 *   - 云端变更每 1s 通过 /api/meta 检查，自动拉取合并并应用到当前页面，不刷新页面
 *   - 同浏览器多标签用 BroadcastChannel + storage 事件即时触发
 *   - 每次应用前备份本地；冲突时另存云端版本；服务端 PUT 前也保留旧档
 *
 * 合并口径见 sync-merge.js：单边改动自动采用；双方改同一字段保留本地并记录冲突；
 * 删除/修改冲突本地优先。冲突不会静默丢弃：云端原值写入 lxp_redesign.conflict.*。
 */

import { merge3, docEqual } from './sync-merge.js';

const TOKEN_KEY = 'lxp_token';
const DATA_KEY = 'lxp_redesign';
const BASE_KEY = 'lxp_redesign.base';
const BAK_KEY = 'lxp_redesign.bak';
const CONFLICT_PREFIX = 'lxp_redesign.conflict.';
const PULL_INTERVAL = 1000;   /* 云端版本检查间隔（毫秒） */
const PUSH_DEBOUNCE = 400;    /* 本地变更推送防抖（毫秒） */
const SYNC_CHANNEL = 'lxp-system-sync';

/* ── 令牌管理 ── */
export function getToken() {
  const url = new URL(location.href);
  const fromUrl = url.searchParams.get('token');
  if (fromUrl) {
    localStorage.setItem(TOKEN_KEY, fromUrl);
    url.searchParams.delete('token');
    history.replaceState({}, '', url);
    return fromUrl;
  }
  return localStorage.getItem(TOKEN_KEY);
}
export function setToken(t) { localStorage.setItem(TOKEN_KEY, t); }

/* ── 状态 ── */
let lastSavedAt = 0;          /* 已知的服务端版本 */
let baseDoc = null;           /* 上次与云端一致的完整文档 */
let baseServerSavedAt = 0;
let pushTimer = null;
let pullTimer = null;
let isPushing = false;
let _applying = false;        /* 正在把合并结果导入页面 */
let _syncing = false;         /* 正在拉取/合并 */
let _exportFn = null;         /* 从内存导出整包文档 */
let _applyFn = null;          /* 把整包文档应用回页面 */
let _migrationPending = false;
let _bc = null;
let _started = false;

/* ── API ── */
async function fetchMeta() {
  const token = getToken();
  if (!token) return null;
  try {
    const r = await fetch('/api/meta', {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    if (r.status === 401) return { error: 401 };
    if (r.status === 404) {                 /* 旧服务端兜底 */
      const c = await fetchCloud();
      return c ? { savedAt: c.savedAt } : null;
    }
    if (!r.ok) return null;
    return await r.json();
  } catch (e) { return null; }
}
async function fetchCloud() {
  const token = getToken();
  if (!token) return null;
  try {
    const r = await fetch('/api/data', {
      headers: { Authorization: `Bearer ${token}` },
      cache: 'no-store',
    });
    if (r.status === 401) return { error: 401 };
    if (!r.ok) return null;
    const json = await r.json();
    return { savedAt: json.savedAt, data: json.data };
  } catch (e) { return null; }
}
async function pushCloud(data, baseVersion) {
  const token = getToken();
  if (!token) return { ok: false };
  try {
    const r = await fetch('/api/data', {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ data, baseVersion: baseVersion != null ? baseVersion : null }),
    });
    if (r.status === 409) {
      const j = await r.json().catch(() => ({}));
      return { ok: false, conflict: true, serverVersion: j.serverVersion };
    }
    if (!r.ok) return { ok: false };
    return await r.json().catch(() => ({ ok: false }));
  } catch (e) { return { ok: false }; }
}
function prepare(doc) { doc.schema = 3; doc.savedAt = Date.now(); return doc; }

/* ── 本地存档/备份 ── */
function readLocal() {
  try {
    const raw = localStorage.getItem(DATA_KEY);
    if (!raw) return null;
    const doc = JSON.parse(raw);
    /* schema 3 为现行写出版本（prepare()），2 为兼容读入——只认 2 会导致
       本地档永远被判"无本地"，定时拉取用服务器旧档覆盖本地（改动"被还原"） */
    return doc && (doc.schema === 2 || doc.schema === 3) ? doc : null;
  } catch (e) { return null; }
}
function readBase() {
  try {
    const raw = localStorage.getItem(BASE_KEY);
    if (!raw) return null;
    const p = JSON.parse(raw);
    if (p && p.doc && (p.doc.schema === 2 || p.doc.schema === 3)) {
      baseDoc = p.doc;
      baseServerSavedAt = p.serverSavedAt || 0;
      return p;
    }
  } catch (e) {}
  return null;
}
function saveBase(doc, serverSavedAt) {
  baseDoc = doc;
  baseServerSavedAt = serverSavedAt || 0;
  try {
    localStorage.setItem(BASE_KEY, JSON.stringify({ serverSavedAt: baseServerSavedAt, doc: doc }));
  } catch (e) {}
}
function setLocal(doc) {
  try { localStorage.setItem(DATA_KEY, JSON.stringify(doc)); } catch (e) {}
}
function pruneKeys(prefix, keep) {
  try {
    const keys = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (k && k.indexOf(prefix) === 0) keys.push(k);
    }
    keys.sort();
    while (keys.length > keep) localStorage.removeItem(keys.shift());
  } catch (e) {}
}
function backupLocal(doc) {
  if (!doc) return;
  try {
    localStorage.setItem(BAK_KEY, JSON.stringify(doc));
    localStorage.setItem('lxp_redesign.bak.' + Date.now(), JSON.stringify(doc));
    pruneKeys('lxp_redesign.bak.', 3);
  } catch (e) { console.warn('[sync:backup]', e.message); }
}
function backupConflict(remote, conflicts) {
  try {
    const key = CONFLICT_PREFIX + Date.now();
    localStorage.setItem(key, JSON.stringify({ conflicts: conflicts, remote: remote }));
    pruneKeys(CONFLICT_PREFIX, 3);
    showConflictBar(conflicts.length, key);
  } catch (e) { console.warn('[sync:conflict]', e.message); }
}

/* ── 页面应用（由 main 注册；未启动时只写 localStorage，boot 会读取） ── */
export function setDocApplier(fn) { _applyFn = fn; }
/* boot 完成后注册实时导出函数：即使本标签没有本地改动，也能用内存状态做合并，
   避免把别的标签写进 localStorage 的文档误当成“本地已经是新状态”。 */
export function setDocExporter(fn) { if (fn) _exportFn = fn; }
function applyDoc(doc) {
  if (_applyFn) {
    _applying = true;
    try { return !!_applyFn(doc); }
    catch (e) { console.warn('[sync:apply]', e.message); return false; }
    finally { _applying = false; }
  }
  setLocal(doc);
  return true;
}

/* ── 输入中/弹层打开时暂不应用远端更新，避免打断输入 ── */
function uiBusy() {
  const a = document.activeElement;
  if (a && (a.tagName === 'INPUT' || a.tagName === 'TEXTAREA' || a.isContentEditable)) return true;
  if (document.querySelector('.pt-ov')) return true;
  if (document.getElementById('syncBar') && _migrationPending) return true;
  return false;
}

/* ── 多标签广播 ── */
function initChannel() {
  if (_bc) return;
  try {
    if (typeof BroadcastChannel !== 'undefined') {
      _bc = new BroadcastChannel(SYNC_CHANNEL);
      _bc.onmessage = function (e) {
        const d = e.data || {};
        if (d.type === 'pushed') setTimeout(pullNow, 0);
        else if (d.type === 'changed') setTimeout(pullNow, PUSH_DEBOUNCE + 250);
      };
    }
  } catch (e) {}
  try {
    window.addEventListener('storage', function (e) {
      if (e.key === DATA_KEY) setTimeout(pullNow, 80);
    });
  } catch (e) {}
}
function bcPost(msg) { try { if (_bc) _bc.postMessage(msg); } catch (e) {} }

/* ── 合并后推送 ── */
async function pushPrepared(doc, baseVersion) {
  const d = JSON.parse(JSON.stringify(doc));
  prepare(d);
  const r = await pushCloud(d, baseVersion != null ? baseVersion : lastSavedAt);
  if (r.ok) {
    lastSavedAt = r.savedAt;
    setLocal(d);
    saveBase(d, r.savedAt);
    bcPost({ type: 'pushed', savedAt: r.savedAt });
    return true;
  }
  if (r.conflict) return { conflict: true };
  return false;
}

/* ── 三向合并并应用 ── */
async function reconcile(local, cloud, serverAt, opts) {
  const applyLive = !opts || opts.applyLive !== false;
  const { doc, conflicts } = merge3(baseDoc || {}, local, cloud);
  const localDiffers = !docEqual(doc, local);
  const cloudDiffers = !docEqual(doc, cloud);

  if (!localDiffers && !cloudDiffers) {
    lastSavedAt = serverAt;
    saveBase(doc, serverAt);
    return { ok: true, doc: doc, conflicts: conflicts };
  }

  if (localDiffers) {
    backupLocal(local);
    if (conflicts.length) backupConflict(cloud, conflicts);
    if (applyLive) {
      if (!applyDoc(doc)) return { ok: false, doc: doc, conflicts: conflicts };
    }
    setLocal(doc);
  } else if (conflicts.length) {
    backupConflict(cloud, conflicts);
  }

  if (cloudDiffers) {
    lastSavedAt = serverAt;
    const r = await pushPrepared(doc, serverAt);
    if (r === true) return { ok: true, doc: doc, conflicts: conflicts };
    if (r && r.conflict) return { ok: false, conflictAgain: true, doc: doc, conflicts: conflicts };
    return { ok: false, doc: doc, conflicts: conflicts };
  }

  lastSavedAt = serverAt;
  saveBase(doc, serverAt);
  return { ok: true, doc: doc, conflicts: conflicts };
}

/* ── 本地变更 → 整包推送 ── */
export function pushOnChange(exportFn) {
  if (exportFn) _exportFn = exportFn;
  if (_migrationPending) return;
  bcPost({ type: 'changed' });
  schedulePush();
}
function schedulePush() {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(function () {
    pushTimer = null;
    flushPush();
  }, PUSH_DEBOUNCE);
}
async function flushPush() {
  if (!_exportFn || _applying || _migrationPending) return;
  if (isPushing) { schedulePush(); return; }
  isPushing = true;
  try {
    const local = _exportFn();
    const d = JSON.parse(JSON.stringify(local));
    prepare(d);
    const r = await pushCloud(d, lastSavedAt || null);
    if (r.ok) {
      lastSavedAt = r.savedAt;
      setLocal(d);
      saveBase(d, r.savedAt);
      bcPost({ type: 'pushed', savedAt: r.savedAt });
      return;
    }
    if (!r.conflict) return;
    if (uiBusy()) { schedulePush(); return; }
    let cloud = await fetchCloud();
    if (!cloud || !cloud.data) return;
    let res = await reconcile(local, cloud.data, cloud.savedAt, { applyLive: true });
    if (res && res.conflictAgain) {
      cloud = await fetchCloud();
      if (cloud && cloud.data) {
        const local2 = _exportFn ? _exportFn() : local;
        await reconcile(local2, cloud.data, cloud.savedAt, { applyLive: true });
      }
    }
  } catch (e) {
    console.warn('[sync:push]', e.message);
  } finally {
    isPushing = false;
  }
}

/* ── 云端变更 → 拉取合并（自动应用，不刷新页面） ── */
async function pullNow() {
  if (_applying || _syncing || _migrationPending) return;
  if (uiBusy()) return;
  _syncing = true;
  try {
    const meta = await fetchMeta();
    if (!meta || meta.error) return;
    const serverAt = meta.savedAt;
    if (!serverAt || serverAt <= lastSavedAt) return;
    const cloud = await fetchCloud();
    if (!cloud || !cloud.data) return;
    const local = _exportFn ? _exportFn() : readLocal();
    if (!local) {
      if (applyDoc(cloud.data)) {
        setLocal(cloud.data);
        lastSavedAt = serverAt;
        saveBase(cloud.data, serverAt);
      }
      return;
    }
    if (!baseDoc) {
      handleNoBase(local, cloud.data, serverAt);
      return;
    }
    await reconcile(local, cloud.data, serverAt, { applyLive: true });
  } catch (e) {
    console.warn('[sync:pull]', e.message);
  } finally {
    _syncing = false;
  }
}

export function startPeriodicPull() {
  initChannel();
  if (pullTimer) return;
  _started = true;
  pullTimer = setInterval(pullNow, PULL_INTERVAL);
  pullNow();
}

/* ── 首次升级：没有 base 时的迁移处理 ── */
function handleNoBase(local, cloud, serverAt) {
  if (docEqual(local, cloud)) {
    setLocal(cloud);
    lastSavedAt = serverAt;
    saveBase(cloud, serverAt);
    return;
  }
  /* 首次升级且没有 base：不自动覆盖任何一边，交给用户选择；两份都会备份 */
  showMigrationBar(local, cloud, serverAt);
}

/* ── 提示条 ── */
function barEl() {
  let bar = document.getElementById('syncBar');
  if (bar) return bar;
  bar = document.createElement('div');
  bar.id = 'syncBar';
  bar.style.cssText = 'position:fixed;top:64px;left:50%;transform:translateX(-50%);z-index:97;' +
    'display:flex;align-items:center;gap:10px;padding:8px 12px;border-radius:10px;' +
    'background:rgba(28,22,12,.96);border:1px solid rgba(217,161,62,.55);' +
    'font:600 12px/1.5 "Microsoft YaHei",sans-serif;color:#F2D8A0;' +
    'box-shadow:0 12px 40px rgba(0,0,0,.5);max-width:calc(100vw - 40px)';
  document.body.appendChild(bar);
  return bar;
}
function clearBar() {
  const b = document.getElementById('syncBar');
  if (b) b.remove();
}
function showMigrationBar(local, cloud, serverAt) {
  if (_migrationPending) return;
  _migrationPending = true;
  const bar = barEl();
  bar.innerHTML = '';
  const txt = document.createElement('span');
  txt.textContent = '本地与云端内容不同（首次升级同步）。请选择；两份都会备份。';
  bar.appendChild(txt);
  const mk = function (label, fn) {
    const b = document.createElement('button');
    b.textContent = label;
    b.style.cssText = 'height:26px;padding:0 10px;border-radius:7px;cursor:default;' +
      'border:1px solid rgba(217,161,62,.55);background:rgba(217,161,62,.12);' +
      'color:#F2D8A0;font:600 11.5px/1 inherit;white-space:nowrap';
    b.onclick = fn;
    bar.appendChild(b);
  };
  mk('保留本地', function () {
    const cur = _exportFn ? _exportFn() : local;
    backupLocal(cur);
    pushPrepared(cur, serverAt).then(function (ok) {
      if (ok === true) saveBase(cur, lastSavedAt);
      finishMigration();
    });
  });
  mk('使用云端', function () {
    const cur = _exportFn ? _exportFn() : local;
    backupLocal(cur);
    if (applyDoc(cloud)) {
      setLocal(cloud);
      lastSavedAt = serverAt;
      saveBase(cloud, serverAt);
    }
    finishMigration();
  });
  mk('本地优先合并', function () {
    const cur = _exportFn ? _exportFn() : local;
    backupLocal(cur);
    const r = merge3({}, cur, cloud);
    if (r.conflicts.length) backupConflict(cloud, r.conflicts);
    if (applyDoc(r.doc)) {
      setLocal(r.doc);
      pushPrepared(r.doc, serverAt).then(function (ok) {
        if (ok === true) saveBase(r.doc, lastSavedAt);
        finishMigration();
      });
    } else {
      finishMigration();
    }
  });
}
function finishMigration() {
  _migrationPending = false;
  clearBar();
  pullNow();
}
function showConflictBar(count, key) {
  if (_migrationPending) return;
  const bar = barEl();
  bar.innerHTML = '';
  const txt = document.createElement('span');
  txt.textContent = '检测到同时修改，已按本地优先合并（' + count + ' 处冲突）';
  bar.appendChild(txt);
  const btn = document.createElement('button');
  btn.textContent = '下载云端备份';
  btn.style.cssText = 'height:26px;padding:0 10px;border-radius:7px;cursor:default;' +
    'border:1px solid rgba(217,161,62,.55);background:rgba(217,161,62,.12);' +
    'color:#F2D8A0;font:600 11.5px/1 inherit;white-space:nowrap';
  btn.onclick = function () { downloadKey(key, 'lxp-conflict.json'); };
  bar.appendChild(btn);
  const close = document.createElement('button');
  close.textContent = '知道了';
  close.style.cssText = 'height:26px;padding:0 10px;border-radius:7px;cursor:default;' +
    'border:1px solid rgba(255,255,255,.16);background:transparent;color:#F2D8A0;' +
    'font:600 11.5px/1 inherit';
  close.onclick = clearBar;
  bar.appendChild(close);
}
function downloadKey(key, name) {
  try {
    const text = localStorage.getItem(key) || '';
    const blob = new Blob([text], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 800);
  } catch (e) {}
}

/* ── 启动：拉取 → 合并（只写 localStorage，boot 读取） → 初始化 base ── */
export async function pullOnBoot() {
  try {
    const cloud = await fetchCloud();
    if (cloud && cloud.error === 401) {
      promptToken();
      return { hasCloud: false };
    }
    const local = readLocal();
    readBase();

    if (!cloud || !cloud.data) {
      if (local) {
        const d = JSON.parse(JSON.stringify(local));
        prepare(d);
        const r = await pushCloud(d, null);
        if (r.ok) {
          lastSavedAt = r.savedAt;
          setLocal(d);
          saveBase(d, r.savedAt);
        }
      }
      return { hasCloud: false };
    }

    lastSavedAt = cloud.savedAt || 0;

    if (!local) {
      setLocal(cloud.data);
      saveBase(cloud.data, lastSavedAt);
      return { hasCloud: true, replaced: true };
    }

    if (!baseDoc) {
      if (docEqual(local, cloud.data)) {
        setLocal(cloud.data);
        saveBase(cloud.data, lastSavedAt);
        return { hasCloud: true, replaced: false };
      }
      /* 首次升级且内容不同：备份由按钮执行，不自动覆盖 */
      showMigrationBar(local, cloud.data, lastSavedAt);
      return { hasCloud: true, migration: true };
    }

    const res = await reconcile(local, cloud.data, lastSavedAt, { applyLive: false });
    return { hasCloud: true, replaced: !!(res && res.ok), merged: true };
  } catch (e) {
    return { hasCloud: false, error: e.message };
  }
}

/* ── 令牌弹窗 ── */
function promptToken() {
  const t = window.prompt('请输入访问令牌（TOKEN）：');
  if (t) {
    setToken(t);
    location.reload();
  }
}
