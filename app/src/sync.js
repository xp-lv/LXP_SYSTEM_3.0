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
import {store} from './store.js';

const TOKEN_KEY = 'lxp_token';
const DATA_KEY = 'lxp_redesign';
const BASE_KEY = 'lxp_redesign.base';
const BAK_KEY = 'lxp_redesign.bak';
const CONFLICT_PREFIX = 'lxp_redesign.conflict.';
const PULL_INTERVAL = 1000;   /* 云端版本检查间隔（毫秒） */
const PUSH_DEBOUNCE = 400;    /* 本地变更推送防抖（毫秒） */
const RETRY_MIN = 1000;       /* 推送在途中失败（断网/服务重启/5xx）后的重试退避：1s 起步翻倍 */
const RETRY_MAX = 30000;      /* 封顶 30s；一旦送达即复位 */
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
let _pushDirty = false;       /* 有尚未确认送达服务端的本地变更 */
let retryDelay = RETRY_MIN;
let _attVersion = null;        /* 上次看到的附件清单版本（/api/meta.metaVersion） */
let _reachablePrev = null;   /* 上一次轮询是否可达（null=还没轮询过）；由 false 变 true = 服务恢复 */
let _applying = false;        /* 正在把合并结果导入页面 */
let _syncing = false;         /* 正在拉取/合并 */
let _exportFn = null;         /* 从内存导出整包文档 */
let _applyFn = null;          /* 把整包文档应用回页面 */
let _migrationPending = false;
let _bc = null;
let _started = false;

/* ── API ──
   本机回环访问无需令牌（服务端对 loopback 免鉴权）：不存令牌也能同步——
   单机任意浏览器打开 127.0.0.1:8081 即自动加入同步。远程部署仍走 Bearer。 */
export function authHeaders(extra) {
  const token = getToken();
  return Object.assign(token ? { Authorization: `Bearer ${token}` } : {}, extra || {});
}
async function fetchMeta() {
  try {
    const r = await fetch('/api/meta', {
      headers: authHeaders(),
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
  try {
    const r = await fetch('/api/data', {
      headers: authHeaders(),
      cache: 'no-store',
    });
    if (r.status === 401) return { error: 401 };
    if (!r.ok) return null;
    const json = await r.json();
    return { savedAt: json.savedAt, data: json.data };
  } catch (e) { return null; }
}
async function pushCloud(data, baseVersion) {
  try {
    const r = await fetch('/api/data', {
      method: 'PUT',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ data, baseVersion: baseVersion != null ? baseVersion : null }),
    });
    if (r.status === 409) {
      const j = await r.json().catch(() => ({}));
      return { ok: false, conflict: true, serverVersion: j.serverVersion };
    }
    if (r.status === 401) return { ok: false, unauthorized: true };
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
/* 本地存档写不进去——几乎总是配额满了（这里常态下存着整份文档的 6 份副本）。此前错误被吞掉：
   用户完全不知道离线副本和合并基准已经停止更新，直到某天发现本机的改动没有留下来。
   只提示一次；数据仍在内存与服务器上，不打断操作。 */
let _storageWarned = false;
function warnStorage(what) {
  if (_storageWarned) return;
  _storageWarned = true;
  try { console.warn('[sync:storage]', what); } catch (e) {}
  try {
    if (window.__notify && window.__notify.banner)
      window.__notify.banner('浏览器本地存档写入失败（' + what + '，多为存储空间已满）。数据仍在内存和服务器上，' +
        '但本机的离线副本与合并基准已停止更新——建议先导出备份，再清理本站点的存储数据。');
  } catch (e) {}
}
function saveBase(doc, serverSavedAt) {
  baseDoc = doc;
  baseServerSavedAt = serverSavedAt || 0;
  try {
    localStorage.setItem(BASE_KEY, JSON.stringify({ serverSavedAt: baseServerSavedAt, doc: doc }));
  } catch (e) { warnStorage('合并基准'); }
}
function setLocal(doc) {
  try { localStorage.setItem(DATA_KEY, JSON.stringify(doc)); } catch (e) { warnStorage('离线副本'); }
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
  if (document.querySelector('.plb-overlay,.plr-overlay,.gv-ov,.pt-np-ov,.lx-confirm-mask,#archiveConfirm,.mkp-overlay.open')) return true;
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
  try {
    /* 网络恢复 / 标签页回到前台：把在途中失败、还没送达的变更立即补推
       （后台标签页的定时器会被浏览器节流，不能只靠退避定时器） */
    window.addEventListener('online', function () { if (_pushDirty) schedulePush(); });
    document.addEventListener('visibilitychange', function () {
      if (_pushDirty && document.visibilityState === 'visible') schedulePush();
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
  _pushDirty = true;
  bcPost({ type: 'changed' });
  schedulePush();
}
function schedulePush(delay) {
  if (pushTimer) clearTimeout(pushTimer);
  pushTimer = setTimeout(function () {
    pushTimer = null;
    flushPush();
  }, delay != null ? delay : PUSH_DEBOUNCE);
}
/* 推送在途中失败（断网 / 服务重启 / 5xx）：按 1s→2s→…→30s 退避重试，直到送达。
   此前这里是直接放弃——变更要等到下一次本地编辑才会被顺带推上去，服务器重启或
   切换网络之后的最后一次编辑可能长时间只停在本地，其它设备看到的是旧数据。 */
function scheduleRetry() {
  schedulePush(retryDelay);
  retryDelay = Math.min(RETRY_MAX, retryDelay * 2);
}
function markDelivered() {
  _pushDirty = false;
  retryDelay = RETRY_MIN;
}
async function flushPush() {
  if (!_exportFn) return;
  if (_applying) { schedulePush(); return; }
  if (_migrationPending) return;                 /* 用户选定迁移方式后 finishMigration 会重新调度 */
  if (isPushing) { schedulePush(); return; }
  isPushing = true;
  try {
    /* 版本未知（离线启动后 lastSavedAt 仍是 0）：不能带 null 推——服务端对空 baseVersion
       不做冲突检查，会直接盖掉别的设备在这期间写入的内容。先拉云端：有数据就走三向合并、
       带真实版本号重推；拉不到就等重试；只有云端确实还没有数据时才允许无版本写入。 */
    if (!lastSavedAt) {
      const probe = await fetchCloud();
      if (!probe) { scheduleRetry(); return; }
      if (probe.error) return;                   /* 401：等令牌，不重试 */
      if (probe.data) {
        if (!baseDoc) { scheduleRetry(); return; }   /* 没有共同祖先：交给 pullNow 的迁移选择条 */
        if (uiBusy()) { scheduleRetry(); return; }   /* 合并结果要应用到页面，等用户停下输入 */
        const res = await reconcile(_exportFn(), probe.data, probe.savedAt, { applyLive: true });
        if (res && res.conflictAgain) { scheduleRetry(); return; }
        if (res && res.ok) markDelivered(); else scheduleRetry();
        return;
      }
    }
    const local = _exportFn();
    const d = JSON.parse(JSON.stringify(local));
    prepare(d);
    const r = await pushCloud(d, lastSavedAt || null);
    if (r.ok) {
      lastSavedAt = r.savedAt;
      setLocal(d);
      saveBase(d, r.savedAt);
      bcPost({ type: 'pushed', savedAt: r.savedAt });
      markDelivered();
      return;
    }
    if (r.unauthorized) { _pushDirty = false; return; }  /* 401：变更留在本地存档，下次启动或下次编辑再送；不反复重试 */
    if (!r.conflict) { scheduleRetry(); return; }
    if (uiBusy()) { scheduleRetry(); return; }
    let cloud = await fetchCloud();
    if (!cloud || !cloud.data) { scheduleRetry(); return; }
    let res = await reconcile(local, cloud.data, cloud.savedAt, { applyLive: true });
    if (res && res.conflictAgain) {
      cloud = await fetchCloud();
      if (cloud && cloud.data) {
        const local2 = _exportFn ? _exportFn() : local;
        res = await reconcile(local2, cloud.data, cloud.savedAt, { applyLive: true });
      } else res = null;
    }
    if (res && res.ok) markDelivered(); else scheduleRetry();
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
    /* 服务端从"不可达"恢复为"可达"的那一刻（上次轮询失败、这次成功）：如果有还没送达的
       本地变更，立刻补推，不等退避定时器（连续失败后会退到 30s 一试）。只在恢复瞬间触发，
       服务端可达但持续报错时仍按退避节奏重试。 */
    const reachable = !!(meta && !meta.error);
    /* 附件清单版本变了（ZCODE 挂了新论文 / 交付物）→ 通知角标与检视栏重新拉取。
       走 store 事件而不直接 import attachments.js——它为了 authHeaders 已经 import 了本模块。
       旧服务端不返回 metaVersion：当作没有这回事。 */
    if (meta && meta.metaVersion != null) {
      if (_attVersion != null && meta.metaVersion !== _attVersion) store.emit('attachments:version', meta.metaVersion);
      _attVersion = meta.metaVersion;
    }
    if (reachable && _reachablePrev === false && _pushDirty && !isPushing) schedulePush();
    _reachablePrev = reachable;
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
    _pushDirty = true;                      /* 没推成功（断网/冲突）时由重试机制接手 */
    pushPrepared(cur, serverAt).then(function (ok) {
      if (ok === true) { saveBase(cur, lastSavedAt); markDelivered(); }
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
      markDelivered();                      /* 以云端为准：本地没有待推的变更 */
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
      _pushDirty = true;
      pushPrepared(r.doc, serverAt).then(function (ok) {
        if (ok === true) { saveBase(r.doc, lastSavedAt); markDelivered(); }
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
  if (_pushDirty) schedulePush();           /* 迁移期间被挡住的推送补上 */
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
