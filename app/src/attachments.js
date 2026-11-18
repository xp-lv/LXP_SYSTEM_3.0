/**
 * attachments.js · 任务附件（LXP 服务端附件库的只读客户端）
 * ------------------------------------------------------------
 * ZCODE 通过 LXP 附件 API 写入；本模块只负责：
 *   - 拉 /api/attachments/summary（卡片角标）
 *   - 拉 /api/attachments?taskId=（检视栏 / 论文对话框）
 * 不提供写操作。
 */
import {authHeaders} from './sync.js';

let summary = null;
let summaryPromise = null;

export function getSummary(){ return summary; }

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
      try { window.dispatchEvent(new CustomEvent('lxp-attachments-updated')); } catch(e) {}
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
  return fetch('/api/attachments?taskId=' + encodeURIComponent(id), {
    headers: authHeaders(), cache: 'no-store',
  }).then(r => {
    if(r.status === 401) throw new Error('需要访问令牌');
    if(!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  });
}

/* 异步载入一次，给卡片角标用；页面收到 lxp-attachments-updated 后重绘。 */
ensureSummary();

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
