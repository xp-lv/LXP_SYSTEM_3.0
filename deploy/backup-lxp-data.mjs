#!/usr/bin/env node
/**
 * deploy/backup-lxp-data.mjs
 * 备份 LXP 运行数据：data.json + attachments.json + files/
 * 到 DATA_DIR/backup/full-<时间戳>/，默认保留最近 10 份。
 *
 * 用法：
 *   node deploy/backup-lxp-data.mjs
 *   DATA_DIR=/path/to/data node deploy/backup-lxp-data.mjs
 *   LXP_BACKUP_ROOT=/app/backup node deploy/backup-lxp-data.mjs   （全量备份落到别处，例如独立的备份卷）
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
/* 全量备份的落点。缺省在数据目录的 backup/ 里；设了 LXP_BACKUP_ROOT 就落到别处——例如 docker-compose 里
   那个独立的 lxp-backup 卷（滚动备份也写在那里，见服务端的 BACKUP_DIR）。与数据同盘的备份挡不住整卷故障。 */
const BACKUP_ROOT = process.env.LXP_BACKUP_ROOT ? path.resolve(process.env.LXP_BACKUP_ROOT) : path.join(DATA_DIR, 'backup');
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
