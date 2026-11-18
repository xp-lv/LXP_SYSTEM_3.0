#!/usr/bin/env node
/**
 * papers/migrate-to-lxp.mjs
 * 把旧 Zotero sidecar（papers/task-papers.json）里的任务↔论文映射
 * 迁移到 LXP 附件库（POST /api/agent/attachments）。
 *
 * 用法：
 *   node papers/migrate-to-lxp.mjs
 *   LXP_API=http://127.0.0.1:8082 node papers/migrate-to-lxp.mjs   # 临时服务
 *
 * 幂等：服务端按 taskId + zoteroKey 去重；重复运行只会更新字段。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SIDECAR = path.join(ROOT, 'papers', 'task-papers.json');
const API = process.env.LXP_API || 'http://127.0.0.1:8081';
/* sidecar 是旧快照，任务可能已被删除/重建；LXP_FALLBACK_TASK 指定一个
   仍然存在的任务 id（比如原分支），找不到原任务时把论文挂到它上面。 */
const FALLBACK_TASK = process.env.LXP_FALLBACK_TASK || null;
/* 直接把所有论文挂到指定任务（用于改挂到某个 Wood 块），忽略 sidecar 里的任务 id。 */
const FORCE_TASK = process.env.LXP_TASK || null;

async function post(url, body) {
  const r = await fetch(API + url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
  return data;
}

async function get(url) {
  const r = await fetch(API + url);
  const data = await r.json().catch(() => null);
  if (!r.ok) throw new Error((data && data.error) || ('HTTP ' + r.status));
  return data;
}

async function taskExists(id) {
  const d = await get('/api/agent/tasks?q=' + encodeURIComponent(String(id)) + '&limit=50');
  return (d.tasks || []).some(t => String(t.id) === String(id));
}

async function main() {
  if (!fs.existsSync(SIDECAR)) throw new Error('missing ' + SIDECAR);
  const doc = JSON.parse(fs.readFileSync(SIDECAR, 'utf8'));
  const tasks = doc.tasks || {};
  let ok = 0, fail = 0, skipped = 0;

  for (const taskId of Object.keys(tasks)) {
    const t = tasks[taskId];
    let targetId = Number(taskId);
    let extraNote = '';
    if (FORCE_TASK) {
      targetId = Number(FORCE_TASK);
      console.log(`→ 全部改挂到 ${targetId}`);
    } else if (!(await taskExists(targetId))) {
      if (!FALLBACK_TASK) {
        console.error(`task ${taskId} (${t.code || ''}) 在当前 LXP 数据中已不存在——` +
          '用 LXP_FALLBACK_TASK=<现有任务id> 重跑，或先重建该任务。');
        fail += (t.papers || []).length;
        continue;
      }
      targetId = Number(FALLBACK_TASK);
      extraNote = '（原任务 ' + (t.code || taskId) + ' 已删除，暂挂到 ' + targetId + '）';
      console.log(`task ${taskId} 不存在 → 改挂到 ${targetId}`);
    }
    for (const p of (t.papers || [])) {
      /* sidecar 用 key（Zotero item key），新接口用 zoteroKey；两者都认 */
      const zkey = p.zoteroKey || p.key;
      if (!zkey) { skipped++; continue; }
      try {
        await post('/api/agent/attachments', {
          taskId: targetId,
          kind: 'paper',
          zoteroKey: zkey,
          title: p.title || '',
          authors: p.authors || '',
          year: p.year || null,
          venue: p.venue || '',
          doi: p.doi || '',
          url: p.url || '',
          attachmentKey: p.attachmentKey || null,
          status: p.status || 'unread',
          note: '从 Zotero sidecar 迁移' + (t.code ? '（' + t.code + '）' : '') + extraNote,
        });
        ok++;
      } catch (e) {
        fail++;
        console.error('FAIL task', targetId, zkey, e.message);
      }
    }
  }
  console.log(`migrated ${ok} paper links, failed ${fail}, skipped ${skipped}`);
  console.log('LXP:', API);
}

main().catch(e => { console.error('migration failed:', e.message); process.exit(1); });
