/**
 * attachments.js · 任务附件（LXP 服务端附件库的只读客户端）
 * ------------------------------------------------------------
 * ZCODE 通过 LXP 附件 API 写入；本模块只负责：
 *   - 拉 /api/attachments/summary（卡片角标）
 *   - 拉 /api/attachments?taskId=（检视栏 / 论文对话框）
 * 不提供写操作。
 */
import {authHeaders} from './sync.js';
import {store} from './store.js';

let summary = null;
let summaryPromise = null;
/* 逐任务详情的缓存（检视栏 / 论文对话框用）：属性栏每次重绘都会来取，此前每次都发一个请求。
   缓存只在同一个清单版本内有效——清单版本一变（ZCODE 挂了新东西）整体作废。 */
let detailCache = new Map(), detailVersion = 0;

export function ensureSummary(force){
  if(force){ summary = null; summaryPromise = null; }
  if(summary) return Promise.resolve(summary);
  if(summaryPromise) return summaryPromise;
  summaryPromise = fetch('/api/attachments/summary', {
    headers: authHeaders(), cache: 'no-store',
  })
    .then(r => r.ok ? r.json() : null)
    .then(d => {
      summary = d || {tasks:{}};
      detailVersion = (summary && summary.version) || 0;
      detailCache = new Map();
      store.emit('attachments:updated');
      return summary;
    })
    .catch(() => { summary = {tasks:{}}; return summary; })
    .finally(() => { summaryPromise = null; });
  return summaryPromise;
}

/** 卡片角标：📄N · 📎M（M=文件+链接）。
 *  always=true 时即使没有附件也渲染一个安静的 📎 按钮——每个任务块都要有
 *  “看/挂 文档与交付物”的入口（点开对话框会给出任务代码 + 任务 id 给 ZCODE）。 */
export function attachBadge(id, always){
  if(id === undefined || id === null || id === '') return '';
  const t = summary && summary.tasks ? summary.tasks[String(id)] : null;
  const p = +((t && t.papers) || 0);
  const f = +((t && t.files) || 0) + +((t && t.links) || 0);
  const parts = [];
  if(p) parts.push('📄 ' + p);
  if(f) parts.push('📎 ' + f);
  if(!parts.length && !always) return '';
  const empty = !parts.length;
  return ' · <span class="pl-attach-badge' + (empty ? ' is-empty' : '') + '" data-nid="' + id + '" title="' +
    (empty ? '附件 / 交付物 · 暂无（点开看任务 id）' : '查看论文与交付物') + '">' +
    (empty ? '📎' : parts.join(' · ')) + '</span>';
}

/** 单个任务的附件：{taskId,papers[],files[],links[],counts,version} */
export function attachmentsFor(id){
  const key = String(id), hit = detailCache.get(key);
  if (hit && hit.version === detailVersion) return Promise.resolve(hit.data);
  return fetch('/api/attachments?taskId=' + encodeURIComponent(key), {
    headers: authHeaders(), cache: 'no-store',
  }).then(r => {
    if(r.status === 401) throw new Error('需要访问令牌');
    if(!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  }).then(function(d){
    if (d && typeof d === 'object') detailCache.set(key, { version: detailVersion, data: d });
    return d;
  });
}

/* 异步载入一次，给卡片角标用；页面收到 attachments:updated 后重绘。 */
ensureSummary();
/* 同步轮询（sync.js）发现附件清单版本变了 → 重新拉取。此前角标只能在属性栏里手动刷新：
   ZCODE 挂完论文，页面上要一直等到下次手动刷新才看得到。 */
store.on('attachments:version', function(){ ensureSummary(true); });

export function formatSize(n){
  n = +n || 0;
  if(n < 1024) return n + ' B';
  if(n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if(n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}

export function paperStatus(p){
  const s = String(p && p.status || 'unread');
  if(s === 'read') return {label:'已读', cls:'ok'};
  if(s === 'reading') return {label:'在读', cls:'reading'};
  if(s === 'skipped') return {label:'不读', cls:'skip'};
  return {label:'未读', cls:'unread'};
}

/** 附件统一打开目标（切片 7 / I-17 / D-63）：纯函数，不发请求。
 *  paper/file/link 有合法 `/reader?paper=` 时优先 LXP 阅读器；否则回退 zoteroOpen / downloadUrl / url；
 *  无可用链接返回 null（调用方渲染纯文本，不渲染死链）。 */
export function attachmentOpenTarget(item, kind){
  const it = item && typeof item === 'object' ? item : {};
  const k = kind === 'file' ? 'file' : (kind === 'link' ? 'link' : 'paper');
  const ru = typeof it.readerUrl === 'string' ? it.readerUrl.trim() : '';
  const readerOk = ru.indexOf('/reader?paper=') === 0 &&
    ru.length > '/reader?paper='.length && !/[\s"'<>]/.test(ru);
  if(readerOk){
    return {
      href: ru,
      label: '在 LXP 阅读器中打开',
      title: '在 LXP 阅读器中打开',
      isReader: true,
      external: false,
      kind: k,
    };
  }
  const fbRaw = k === 'paper' ? it.zoteroOpen : (k === 'link' ? it.url : it.downloadUrl);
  const fb = typeof fbRaw === 'string' ? fbRaw.trim() : '';
  if(!fb) return null;
  if(k === 'link'){
    return {
      href: fb,
      label: '打开链接',
      title: '打开链接',
      isReader: false,
      external: !/^\/[^\s]*$/.test(fb),
      kind: k,
    };
  }
  if(k === 'paper'){
    return {
      href: fb,
      label: '在 Zotero 中打开',
      title: '在 Zotero 中打开',
      isReader: false,
      external: !/^\/[^\s]*$/.test(fb),
      kind: k,
    };
  }
  return {
    href: fb,
    label: '下载',
    title: '下载文件',
    isReader: false,
    external: !/^\/[^\s]*$/.test(fb),
    kind: k,
  };
}
