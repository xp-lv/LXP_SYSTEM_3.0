#!/usr/bin/env node
/**
 * deploy/backup-lxp-data.mjs
 * 备份 LXP 运行数据：data.json + attachments.json + files/
 * 到 DATA_DIR/backup/full-<时间戳>/，默认保留最近 10 份。
 *
 * 用法：
 *   node deploy/backup-lxp-data.mjs
 *   DATA_DIR=/path/to/data node deploy/backup-lxp-data.mjs
 *
 * 恢复：停服务 → 把 full-<时间戳>/ 里的 data.json、attachments.json、files/
 *       复制回 DATA_DIR → 启动服务。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT, 'app', 'data');
const BACKUP_ROOT = path.join(DATA_DIR, 'backup');
const KEEP = Math.max(1, Number(process.env.LXP_BACKUP_KEEP) || 10);

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function main() {
  if (!fs.existsSync(DATA_DIR)) throw new Error('DATA_DIR not found: ' + DATA_DIR);
  fs.mkdirSync(BACKUP_ROOT, { recursive: true });
  const dest = path.join(BACKUP_ROOT, 'full-' + stamp());
  fs.mkdirSync(dest, { recursive: true });

  let copied = 0;
  for (const name of ['data.json', 'attachments.json']) {
    const src = path.join(DATA_DIR, name);
    if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(dest, name)); copied++; }
  }
  const filesSrc = path.join(DATA_DIR, 'files');
  if (fs.existsSync(filesSrc)) {
    fs.cpSync(filesSrc, path.join(dest, 'files'), { recursive: true });
    copied++;
  }

  const list = fs.readdirSync(BACKUP_ROOT)
    .filter(f => /^full-/.test(f)).sort();
  while (list.length > KEEP) {
    const old = list.shift();
    try { fs.rmSync(path.join(BACKUP_ROOT, old), { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`backup: ${dest} (${copied} item groups, keep ${KEEP})`);
  console.log('note: app JSON export only contains task data; this folder is the full backup.');
}

main();
