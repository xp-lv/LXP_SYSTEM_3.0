#!/usr/bin/env node
/**
 * deploy/backup-lxp-data.mjs
 * 备份 LXP 运行数据：data.json + attachments.json + files/，以及文献库 paper-library/
 * 到 DATA_DIR/backup/full-<时间戳>/，默认保留最近 10 份。
 *
 * 文献库默认取仓库顶层 paper-library/，可用 PAPER_LIBRARY_ROOT 覆盖到别的盘。
 * 文献库根必须存在、包含运行时目录（papers/pdfs/_trash/_quarantine/_audit）且可读；
 * 仅含 README 的仓库空壳也会报错退出（不静默跳过，避免误以为已备份）。
 * 备份先写到隐藏临时目录 .partial-full-*，全部复制成功后再原子改名为 full-<时间戳>/；
 * 中途失败会清理半成品，不会污染保留策略或伪装成有效备份。进程被杀/断电遗留的 .partial-full-*
 * 会在下次运行脚本时自动清理（保留策略只认 full-*）。
 * 并发保护：单实例锁 BACKUP_ROOT/.backup.lock 记录 host + PID + token，另一份备份仍在运行时直接报错退出；
 * 同主机/容器才用 PID 判活（避免 Docker 新容器 PID 重复导致永久锁死），跨主机/容器按锁文件租约年龄
 * （LXP_LOCK_STALE_MS，默认 30 分钟）判断；启动清理跳过同主机仍存活的临时目录（自身 PID 的旧残留视为陈旧），
 * 无 host 标记的旧格式目录只有超过 1 小时才清理，避免误删在途备份。
 *
 * 用法：
 *   node deploy/backup-lxp-data.mjs
 *   DATA_DIR=/path/to/data node deploy/backup-lxp-data.mjs
 *   LXP_BACKUP_ROOT=/app/backup node deploy/backup-lxp-data.mjs   （全量备份落到别处，例如独立的备份卷）
 *   PAPER_LIBRARY_ROOT=/path/to/paper-library node deploy/backup-lxp-data.mjs
 *
 * 恢复：停服务后优先用 deploy/restore-lxp-data.mjs：
 *         node deploy/restore-lxp-data.mjs --from <备份目录>/full-<时间戳>
 *       它先把备份复制到隐藏 staging 目录并校验，再把 live 目标 rename 到 .restore-previous-* 留作回退，
 *       最后把 staging 原子换入 live；中途失败会回滚。绝不要先 rm -rf live 的 paper-library/ 或 files/。
 *       手工恢复也要先把 live 目录改名备份、恢复完在 Docker 里把属主改回 app:app（USER app 才能写）。
 *       Docker 里建议以 app 用户运行本脚本（或恢复后 chown -R app:app /app/backup），
 *       避免在 deploy_lxp-backup 卷里产生 root 属主文件；备份文件本身权限只需 app 可读写。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { writeFullBackupManifest } from '../app/backup-manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(ROOT, 'app', 'data');
/* 全量备份的落点。缺省在数据目录的 backup/ 里；设了 LXP_BACKUP_ROOT 就落到别处——例如 docker-compose 里
   那个独立的 lxp-backup 卷（滚动备份也写在那里，见服务端的 BACKUP_DIR）。与数据同盘的备份挡不住整卷故障。 */
const BACKUP_ROOT = process.env.LXP_BACKUP_ROOT ? path.resolve(process.env.LXP_BACKUP_ROOT) : path.join(DATA_DIR, 'backup');
/* 文献库存储根（与 app/paper-library-store.js 的缺省一致）：仓库顶层 paper-library/；PAPER_LIBRARY_ROOT 可覆盖。 */
const PAPER_LIBRARY_ROOT = process.env.PAPER_LIBRARY_ROOT
  ? path.resolve(process.env.PAPER_LIBRARY_ROOT)
  : path.join(ROOT, 'paper-library');
const KEEP = Math.max(1, Number(process.env.LXP_BACKUP_KEEP) || 10);
/* 进程身份：Docker 每次 docker run 是独立 PID 命名空间，PID 会和旧容器重复；
   用 hostname（Docker 默认为容器 ID）+ PID 判断是否同一运行环境。 */
const HOSTNAME = os.hostname();
const HOST_TAG = crypto.createHash('sha256').update(HOSTNAME).digest('hex').slice(0, 8);

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

const PAPER_LIBRARY_DIRS = ['papers', 'pdfs', '_trash', '_quarantine', '_audit'];
function assertPaperLibraryRoot(rootPath) {
  if (!fs.existsSync(rootPath) || !fs.statSync(rootPath).isDirectory())
    throw new Error('PAPER_LIBRARY_ROOT not found or not a directory: ' + rootPath +
      ' (set PAPER_LIBRARY_ROOT; in Docker it lives at /app/data/paper-library inside the deploy_lxp-data volume)');
  let initialized = false;
  for (const name of PAPER_LIBRARY_DIRS) {
    try {
      if (fs.statSync(path.join(rootPath, name)).isDirectory()) { initialized = true; break; }
    } catch (_) {}
  }
  if (!initialized)
    throw new Error('PAPER_LIBRARY_ROOT looks uninitialized (no papers/pdfs/_trash/_quarantine/_audit; only docs?): ' +
      rootPath + ' (set PAPER_LIBRARY_ROOT; in Docker it lives at /app/data/paper-library inside the deploy_lxp-data volume)');
}
function isInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel));
}
const PARTIAL_PREFIX = '.partial-full-';
/* 无 host 标记的旧格式临时目录：超过 1 小时才视为陈旧，避免误删正在复制的目录。 */
const LEGACY_STALE_AGE_MS = 60 * 60 * 1000;
const LOCK_UNREADABLE_GRACE_MS = 30 * 1000;
/* 跨主机/容器（Docker 每次 docker run 是新 PID 命名空间）或旧格式锁无法用 PID 判活时的租约年龄；
   锁/临时目录 mtime 超过它视为陈旧，可用 LXP_LOCK_STALE_MS 调整。 */
const LOCK_STALE_MS = Math.max(1000, Number(process.env.LXP_LOCK_STALE_MS) || 30 * 60 * 1000);

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}
/* 隐藏临时目录命名：新格式 .partial-full-<时间戳>-<pid>-h<8位hostTag>-<hex>；
   旧格式 .partial-full-<时间戳>-<pid>-<hex>（无 hostTag）。 */
function parseTempEntry(name, prefix) {
  const rest = String(name).slice(prefix.length);
  let m = /-(\d+)-h([0-9a-f]{8})-[0-9a-f]+$/.exec(rest);
  if (m) return { pid: Number(m[1]), hostTag: m[2], hasHost: true };
  m = /-(\d+)-[0-9a-f]+$/.exec(rest);
  if (m) return { pid: Number(m[1]), hostTag: null, hasHost: false };
  return { pid: null, hostTag: null, hasHost: false };
}
function lockAgeMs(lockPath) {
  try { return Date.now() - fs.statSync(lockPath).mtimeMs; } catch (_) { return Infinity; }
}
function acquireLock(lockPath, label) {
  const token = crypto.randomBytes(8).toString('hex');
  const payload = JSON.stringify({
    pid: process.pid,
    host: HOSTNAME,
    hostTag: HOST_TAG,
    token,
    startedAt: new Date().toISOString(),
    tool: label,
  });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, payload, { flag: 'wx' });
      return {
        path: lockPath,
        release() {
          try {
            const cur = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
            if (cur && Number(cur.pid) === process.pid && cur.token === token) fs.unlinkSync(lockPath);
          } catch (_) {}
        },
      };
    } catch (e) {
      if (!e || e.code !== 'EEXIST') throw e;
      let existing = null;
      try { existing = JSON.parse(fs.readFileSync(lockPath, 'utf8')); } catch (_) {}
      const existingPid = existing && Number(existing.pid);
      const existingHost = existing && typeof existing.host === 'string' && existing.host ? existing.host : null;
      const age = lockAgeMs(lockPath);
      let busy = null;
      if (!existingHost || existingHost === HOSTNAME) {
        /* 同主机/容器（或旧格式无 host）：PID 可比。锁内 pid 等于当前进程自己（当前进程尚未写锁）→ 陈旧；
           PID 仍存活则按租约年龄兜底（超过 LXP_LOCK_STALE_MS 视为陈旧，避免 PID 重用等造成永久锁死）。 */
        if (existingPid !== process.pid && existingPid > 0 && isProcessAlive(existingPid) && age < LOCK_STALE_MS)
          busy = `${label}已在运行（pid ${existingPid}，锁年龄 ${Math.round(age / 1000)}s，锁文件 ${lockPath}）；请等它结束后再运行，未删除任何临时目录`;
      } else if (age < LOCK_STALE_MS) {
        /* 跨主机/容器无法对别处 PID 判活（Docker PID 命名空间，PID 常重复），按锁文件租约年龄兜底 */
        busy = `${label}可能正在另一主机/容器运行（host ${existingHost}，pid ${existingPid || '?'}，锁年龄 ${Math.round(age / 1000)}s，锁文件 ${lockPath}）；确认已结束后可删除锁文件，或设 LXP_LOCK_STALE_MS 调整租约`;
      }
      if (!existing && age < LOCK_UNREADABLE_GRACE_MS)
        busy = `锁文件 ${lockPath} 存在且无法解析（可能另一份${label}正在启动）；请稍后重试`;
      if (busy) throw new Error(busy);
      try { fs.unlinkSync(lockPath); }
      catch (re) { throw new Error(`无法清理陈旧锁文件 ${lockPath}: ${re.message}`); }
    }
  }
  throw new Error('无法获取锁文件: ' + lockPath);
}
function tempEntryIsActive(name, full) {
  const parsed = parseTempEntry(name, PARTIAL_PREFIX);
  if (parsed.hasHost) {
    if (parsed.hostTag === HOST_TAG) {
      /* sweep 在当前进程创建自己的临时目录之前执行：pid 等于自己只能是旧残留（如 Docker PID 复用） */
      if (parsed.pid === process.pid) return false;
      if (parsed.pid == null || !isProcessAlive(parsed.pid)) return false;
    }
    /* 同 host 存活 PID 或跨主机/容器：租约内保守视为可能活跃，超过租约视为陈旧（避免永久跳过） */
    let age = Infinity;
    try { age = Date.now() - fs.lstatSync(full).mtimeMs; } catch (_) {}
    return age < LOCK_STALE_MS;
  }
  /* 旧格式无 host 标记 */
  if (parsed.pid === process.pid) return false;
  if (parsed.pid != null && !isProcessAlive(parsed.pid)) return false;
  let age = Infinity;
  try { age = Date.now() - fs.lstatSync(full).mtimeMs; } catch (_) {}
  return age < LEGACY_STALE_AGE_MS;
}
/* 清理上次进程被硬杀/断电遗留的 .partial-full-*（隐藏临时目录，保留策略不覆盖）。
   同 host 按 PID（自身 PID 视旧残留）；跨 host/旧格式按租约年龄；跳过仍活跃的目录。 */
function sweepStalePartials() {
  let names;
  try { names = fs.readdirSync(BACKUP_ROOT); } catch (_) { return 0; }
  let cleaned = 0;
  for (const name of names) {
    if (!name.startsWith(PARTIAL_PREFIX)) continue;
    const full = path.join(BACKUP_ROOT, name);
    if (tempEntryIsActive(name, full)) {
      const parsed = parseTempEntry(name, PARTIAL_PREFIX);
      console.log(`cleanup: skip active ${name} (pid ${parsed.pid != null ? parsed.pid : '?'} still running)`);
      continue;
    }
    try { fs.rmSync(full, { recursive: true, force: true }); cleaned++; } catch (_) {}
  }
  return cleaned;
}

function runBackup() {
  const stalePartials = sweepStalePartials();
  if (stalePartials) console.log(`cleanup: removed ${stalePartials} stale .partial-full-* in ${BACKUP_ROOT}`);
  const stampValue = stamp();
  const dest = path.join(BACKUP_ROOT, 'full-' + stampValue);
  /* 隐藏临时目录不以 full- 开头，retention 不会把它当有效备份；成功后再原子改名。 */
  const tmp = path.join(BACKUP_ROOT, `${PARTIAL_PREFIX}${stampValue}-${process.pid}-h${HOST_TAG}-${crypto.randomBytes(3).toString('hex')}`);

  let copied = 0;
  try {
    fs.mkdirSync(tmp, { recursive: true });
    for (const name of ['data.json', 'attachments.json']) {
      const src = path.join(DATA_DIR, name);
      if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(tmp, name)); copied++; }
    }
    const filesSrc = path.join(DATA_DIR, 'files');
    if (fs.existsSync(filesSrc)) {
      fs.cpSync(filesSrc, path.join(tmp, 'files'), { recursive: true });
      copied++;
    }
    const paperLibraryDest = path.join(tmp, 'paper-library');
    fs.cpSync(PAPER_LIBRARY_ROOT, paperLibraryDest, { recursive: true });
    if (!fs.existsSync(paperLibraryDest)) throw new Error('paper-library backup not found: ' + paperLibraryDest);
    copied++;
    /* 在改名为正式 full-* 之前写好 manifest.json（sha256 清单）；写失败走 catch 清 partial、非 0 退出。 */
    writeFullBackupManifest(tmp);
    fs.renameSync(tmp, dest);
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) {}
    throw e;
  }

  const list = fs.readdirSync(BACKUP_ROOT)
    .filter(f => /^full-/.test(f)).sort();
  while (list.length > KEEP) {
    const old = list.shift();
    try { fs.rmSync(path.join(BACKUP_ROOT, old), { recursive: true, force: true }); } catch (_) {}
  }

  console.log(`backup: ${dest} (${copied} item groups, keep ${KEEP})`);
  console.log(`paper-library source: ${PAPER_LIBRARY_ROOT}`);
  console.log('note: app JSON export only contains task data; this folder is the full backup (task data + files + paper-library).');
}

function main() {
  if (!fs.existsSync(DATA_DIR)) throw new Error('DATA_DIR not found: ' + DATA_DIR);
  assertPaperLibraryRoot(PAPER_LIBRARY_ROOT);
  if (isInside(BACKUP_ROOT, PAPER_LIBRARY_ROOT))
    throw new Error('LXP_BACKUP_ROOT must not be inside PAPER_LIBRARY_ROOT (would copy the library into itself): ' + BACKUP_ROOT);
  fs.mkdirSync(BACKUP_ROOT, { recursive: true });
  const lock = acquireLock(path.join(BACKUP_ROOT, '.backup.lock'), '全量备份');
  try {
    runBackup();
  } finally {
    lock.release();
  }
}

main();
