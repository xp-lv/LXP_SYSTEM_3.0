#!/usr/bin/env node
/**
 * deploy/restore-lxp-data.mjs
 * 从 deploy/backup-lxp-data.mjs 生成的 full-<时间戳>/ 安全恢复 LXP 数据：
 *   data.json、attachments.json、files/、以及整个文献库 PAPER_LIBRARY_ROOT。
 *
 * 安全原则（绝不先删 live 数据）：
 *   1. 先校验备份完整、可解析（data.json / attachments.json 必须是合法 JSON，文献库必须已初始化）；
 *   2. 把备份完整复制到 live 同盘的隐藏 staging 目录并再次校验；
 *   3. 全部就绪后才交换：live 目标先 rename 到 .restore-previous-* 保留，再把 staging rename 到 live；
 *   4. 交换中途任何一步失败都会把 live 回滚到交换前的状态，并清理 staging；
 *   5. 旧数据保留在隐藏的 .restore-previous-* 里，确认服务正常后再手动删除；
 *   6. 进程被硬杀/断电遗留的 .restore-staging-* / .paper-library-restore-staging-* 会在下次运行本脚本时自动清理
 *      （.restore-previous-* 不自动清理，留作人工回退/核对）；清理前检查目录名里的 hostTag + PID 与年龄，
 *      同 host 存活 PID 的在途 staging 跳过，自身 PID 的旧残留视为陈旧（避免 Docker PID 复用导致跳过），
 *      跨 host/容器或无 host 的旧格式目录按租约年龄（LXP_LOCK_STALE_MS 或 1 小时）清理；
 *      脚本带单实例锁 DATA_DIR/.restore.lock（记录 host + PID + token），另一份恢复仍在运行时直接报错退出；
 *   7. 以 root 运行时（Docker 容器内）把 staging 属主设为 RESTORE_OWNER（uid:gid，必填）或
 *      DATA_DIR 现有属主，避免恢复出 root 属主文件导致以 USER app 运行的容器写文献库/交付物时 EACCES。
 *
 * 用法：
 *   node deploy/restore-lxp-data.mjs --from /path/to/backup/full-<时间戳>
 *   DATA_DIR=/app/data PAPER_LIBRARY_ROOT=/app/data/paper-library \
 *     node deploy/restore-lxp-data.mjs --from /app/backup/full-<时间戳>
 *   RESTORE_OWNER=100:101 DATA_DIR=... PAPER_LIBRARY_ROOT=... \
 *     node deploy/restore-lxp-data.mjs --from ...
 *
 * 环境变量：
 *   DATA_DIR             数据目录（缺省仓库 app/data）
 *   PAPER_LIBRARY_ROOT   文献库根（缺省仓库顶层 paper-library/）
 *   RESTORE_OWNER        可选，uid:gid；在 Docker 里传 "$(id -u app):$(id -g app)"
 *
 * 退出码：0 成功；非 0 失败（失败时 live 数据保持原样，或已回滚）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyFullBackupManifest } from '../app/backup-manifest.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'app', 'data');
const PAPER_LIBRARY_ROOT = process.env.PAPER_LIBRARY_ROOT
  ? path.resolve(process.env.PAPER_LIBRARY_ROOT)
  : path.join(ROOT, 'paper-library');
const PAPER_LIBRARY_DIRS = ['papers', 'pdfs', '_trash', '_quarantine', '_audit'];
/* 进程身份：Docker 每次 docker run 是独立 PID 命名空间，PID 会和旧容器重复；
   用 hostname（Docker 默认为容器 ID）+ PID 判断是否同一运行环境。 */
const HOSTNAME = os.hostname();
const HOST_TAG = crypto.createHash('sha256').update(HOSTNAME).digest('hex').slice(0, 8);

function exists(p) {
  return fs.existsSync(p);
}
function isDir(p) {
  try { return fs.statSync(p).isDirectory(); } catch (_) { return false; }
}
function isFile(p) {
  try { return fs.statSync(p).isFile(); } catch (_) { return false; }
}
function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}
function parseArgs(argv) {
  let from = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      console.log('用法: node deploy/restore-lxp-data.mjs --from <full-YYYY-... 目录>');
      process.exit(0);
    } else if (a === '--from') {
      from = argv[++i];
    } else if (a.startsWith('--from=')) {
      from = a.slice('--from='.length);
    } else if (!a.startsWith('-') && from == null) {
      from = a;
    } else {
      throw new Error('未知参数: ' + a + '（用法: node deploy/restore-lxp-data.mjs --from <full-...目录>）');
    }
  }
  if (!from) throw new Error('缺少备份目录：--from <full-YYYY-... 目录>');
  return { from: path.resolve(from) };
}
function readJsonObject(file, label) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); }
  catch (e) { throw new Error(label + ' 读取失败: ' + e.message); }
  let value;
  try { value = JSON.parse(text); }
  catch (e) { throw new Error(label + ' 不是合法 JSON: ' + e.message); }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error(label + ' 顶层必须是 JSON 对象');
  return value;
}
function assertPaperLibraryRoot(dir, label) {
  if (!isDir(dir)) throw new Error(label + ' 不存在或不是目录: ' + dir);
  let initialized = false;
  for (const name of PAPER_LIBRARY_DIRS) {
    if (isDir(path.join(dir, name))) { initialized = true; break; }
  }
  if (!initialized)
    throw new Error(label + ' 看起来未初始化（缺 papers/pdfs/_trash/_quarantine/_audit）: ' + dir);
}
function parseOwner() {
  const raw = process.env.RESTORE_OWNER;
  if (raw == null || raw === '') return null;
  const m = /^(\d+):(\d+)$/.exec(String(raw).trim());
  if (!m) throw new Error('RESTORE_OWNER 必须是 uid:gid 数字形式，例如 100:101（当前: ' + raw + '）');
  return { uid: Number(m[1]), gid: Number(m[2]) };
}
function chownTree(target, owner) {
  fs.lchownSync(target, owner.uid, owner.gid);
  if (fs.lstatSync(target).isDirectory()) {
    for (const name of fs.readdirSync(target)) chownTree(path.join(target, name), owner);
  }
}
function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (_) {}
}
const DATA_STAGE_PREFIX = '.restore-staging-';
const PAPER_STAGE_PREFIX = '.paper-library-restore-staging-';
/* 无 host 标记的旧格式临时目录：超过 1 小时才视为陈旧，避免误删正在复制的目录。 */
const LEGACY_STALE_AGE_MS = 60 * 60 * 1000;
const LOCK_UNREADABLE_GRACE_MS = 30 * 1000;
/* 跨主机/容器或旧格式锁无法用 PID 判活时的租约年龄；可用 LXP_LOCK_STALE_MS 调整。 */
const LOCK_STALE_MS = Math.max(1000, Number(process.env.LXP_LOCK_STALE_MS) || 30 * 60 * 1000);

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; }
  catch (e) { return !!(e && e.code === 'EPERM'); }
}
/* 隐藏 staging 目录命名：新格式 <prefix><时间戳>-<pid>-h<8位hostTag>-<hex>；
   旧格式 <prefix><时间戳>-<pid>-<hex>（无 hostTag）或更早的无 PID 格式。 */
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
function tempEntryIsActive(name, full, prefix) {
  const parsed = parseTempEntry(name, prefix);
  if (parsed.hasHost) {
    if (parsed.hostTag === HOST_TAG) {
      /* sweep 在当前进程创建自己的 staging 之前执行：pid 等于自己只能是旧残留（如 Docker PID 复用） */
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
/* 清理上次进程被硬杀/断电遗留的隐藏 staging 目录（只清 staging，不动 .restore-previous-* 与 live）。
   同 host 按 PID（自身 PID 视旧残留）；跨 host/旧格式按租约年龄；跳过仍活跃的目录。 */
function sweepStaleStaging(dir, prefix) {
  let names;
  try { names = fs.readdirSync(dir); } catch (_) { return 0; }
  let cleaned = 0;
  for (const name of names) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    if (tempEntryIsActive(name, full, prefix)) {
      const parsed = parseTempEntry(name, prefix);
      console.log(`cleanup: skip active ${name} (pid ${parsed.pid != null ? parsed.pid : '?'} still running)`);
      continue;
    }
    try { fs.rmSync(full, { recursive: true, force: true }); cleaned++; } catch (_) {}
  }
  return cleaned;
}

function main() {
  const { from: source } = parseArgs(process.argv.slice(2));
  if (!isDir(DATA_DIR)) throw new Error('DATA_DIR 不存在或不是目录: ' + DATA_DIR);
  const lock = acquireLock(path.join(DATA_DIR, '.restore.lock'), '数据恢复');
  try {
    runRestore(source);
  } finally {
    lock.release();
  }
}

function runRestore(source) {
  const paperParent = path.dirname(PAPER_LIBRARY_ROOT);
  /* 每次启动先清掉上次硬杀/断电遗留的 staging（只清 staging，不动 .restore-previous-* 与 live） */
  const staleStaging =
    sweepStaleStaging(DATA_DIR, DATA_STAGE_PREFIX) +
    sweepStaleStaging(paperParent, PAPER_STAGE_PREFIX);
  if (staleStaging) console.log(`cleanup: removed ${staleStaging} stale restore staging dir(s)`);

  if (!isDir(source)) throw new Error('备份目录不存在或不是目录: ' + source);

  /* 切片 4：备份带 manifest.json 时先严格校验文件集合与逐文件 sha256，失败在任何 staging/live 改动前退出；
     无 manifest.json 的旧备份走下方原有兼容完整性检查。 */
  const manifestPath = path.join(source, 'manifest.json');
  if (exists(manifestPath)) {
    try { verifyFullBackupManifest(source); }
    catch (e) {
      throw new Error('备份 manifest 校验失败: ' + e.message + (e.path ? ' (' + e.path + ')' : ''));
    }
  } else {
    console.log('旧备份无 manifest.json，使用兼容完整性检查');
  }

  const srcData = path.join(source, 'data.json');
  if (!isFile(srcData)) throw new Error('备份缺少 data.json: ' + srcData);
  readJsonObject(srcData, '备份 data.json');

  const srcAttachments = path.join(source, 'attachments.json');
  const hasAttachments = exists(srcAttachments);
  if (hasAttachments) {
    if (!isFile(srcAttachments)) throw new Error('备份 attachments.json 不是文件: ' + srcAttachments);
    readJsonObject(srcAttachments, '备份 attachments.json');
  }

  const srcFiles = path.join(source, 'files');
  const hasFiles = exists(srcFiles);
  if (hasFiles && !isDir(srcFiles)) throw new Error('备份 files 不是目录: ' + srcFiles);

  const srcPaper = path.join(source, 'paper-library');
  assertPaperLibraryRoot(srcPaper, '备份 paper-library');

  if (!isDir(paperParent))
    throw new Error('PAPER_LIBRARY_ROOT 的父目录不存在: ' + paperParent + '（请先创建）');
  if (exists(PAPER_LIBRARY_ROOT) && !isDir(PAPER_LIBRARY_ROOT))
    throw new Error('live PAPER_LIBRARY_ROOT 不是目录: ' + PAPER_LIBRARY_ROOT);

  let owner = parseOwner();
  if (!owner && typeof process.getuid === 'function' && process.getuid() === 0) {
    const st = fs.statSync(DATA_DIR);
    if (st.uid === 0)
      throw new Error('以 root 运行且 DATA_DIR 属于 root；请传 RESTORE_OWNER=<uid>:<gid>（Docker: "$(id -u app):$(id -g app)"）');
    owner = { uid: st.uid, gid: st.gid };
  }

  const id = stamp() + '-' + process.pid + '-h' + HOST_TAG + '-' + crypto.randomBytes(3).toString('hex');
  const dataStage = path.join(DATA_DIR, DATA_STAGE_PREFIX + id);
  const paperStage = path.join(paperParent, PAPER_STAGE_PREFIX + id);
  const dataPrev = path.join(DATA_DIR, '.restore-previous-' + id);
  const paperPrev = path.join(paperParent, '.paper-library-restore-previous-' + id);
  for (const p of [dataStage, paperStage, dataPrev, paperPrev]) {
    if (exists(p)) throw new Error('恢复临时路径已存在，未改动 live 数据: ' + p);
  }

  /* ── 阶段 1：复制到 staging 并校验（此时 live 完全未动）── */
  try {
    fs.mkdirSync(dataStage);
    fs.copyFileSync(srcData, path.join(dataStage, 'data.json'));
    if (hasAttachments) fs.copyFileSync(srcAttachments, path.join(dataStage, 'attachments.json'));
    if (hasFiles) fs.cpSync(srcFiles, path.join(dataStage, 'files'), { recursive: true });
    fs.cpSync(srcPaper, paperStage, { recursive: true });

    readJsonObject(path.join(dataStage, 'data.json'), 'staging data.json');
    if (hasAttachments) readJsonObject(path.join(dataStage, 'attachments.json'), 'staging attachments.json');
    if (hasFiles && !isDir(path.join(dataStage, 'files'))) throw new Error('staging files 复制失败');
    assertPaperLibraryRoot(paperStage, 'staging paper-library');
    if (owner) {
      chownTree(dataStage, owner);
      chownTree(paperStage, owner);
    }
  } catch (e) {
    rmrf(dataStage);
    rmrf(paperStage);
    throw new Error('恢复准备阶段失败，live 数据未被改动: ' + e.message);
  }

  /* ── 阶段 2：交换 live 与 staging；失败回滚 ── */
  const liveData = path.join(DATA_DIR, 'data.json');
  const liveAttachments = path.join(DATA_DIR, 'attachments.json');
  const liveFiles = path.join(DATA_DIR, 'files');
  const placed = [];
  const movedPrev = [];

  function moveLiveToPrev(live, prev) {
    fs.mkdirSync(path.dirname(prev), { recursive: true });
    fs.renameSync(live, prev);
    movedPrev.push({ from: live, to: prev });
  }
  function placeStaged(staged, live) {
    fs.renameSync(staged, live);
    placed.push(live);
  }
  function verifyLive() {
    readJsonObject(liveData, '恢复后的 data.json');
    if (hasAttachments) readJsonObject(liveAttachments, '恢复后的 attachments.json');
    if (hasFiles && !isDir(liveFiles)) throw new Error('恢复后的 files 目录缺失');
    assertPaperLibraryRoot(PAPER_LIBRARY_ROOT, '恢复后的 paper-library');
  }

  try {
    if (exists(liveData)) moveLiveToPrev(liveData, path.join(dataPrev, 'data.json'));
    placeStaged(path.join(dataStage, 'data.json'), liveData);

    if (hasAttachments) {
      if (exists(liveAttachments)) moveLiveToPrev(liveAttachments, path.join(dataPrev, 'attachments.json'));
      placeStaged(path.join(dataStage, 'attachments.json'), liveAttachments);
    } else if (exists(liveAttachments)) {
      /* 备份里没有 attachments.json：为与备份快照一致，把 live 的移到 previous（可回退，不直接删除） */
      moveLiveToPrev(liveAttachments, path.join(dataPrev, 'attachments.json'));
    }

    if (hasFiles) {
      if (exists(liveFiles)) moveLiveToPrev(liveFiles, path.join(dataPrev, 'files'));
      placeStaged(path.join(dataStage, 'files'), liveFiles);
    } else if (exists(liveFiles)) {
      moveLiveToPrev(liveFiles, path.join(dataPrev, 'files'));
    }

    if (exists(PAPER_LIBRARY_ROOT)) moveLiveToPrev(PAPER_LIBRARY_ROOT, paperPrev);
    placeStaged(paperStage, PAPER_LIBRARY_ROOT);

    verifyLive();
  } catch (e) {
    let rollbackOk = true;
    const rollbackErrors = [];
    for (const target of placed.slice().reverse()) {
      try { fs.rmSync(target, { recursive: true, force: true }); }
      catch (re) { rollbackOk = false; rollbackErrors.push('清理新数据 ' + target + ': ' + re.message); }
    }
    for (const m of movedPrev.slice().reverse()) {
      try { fs.renameSync(m.to, m.from); }
      catch (re) { rollbackOk = false; rollbackErrors.push('还原 ' + m.to + ' -> ' + m.from + ': ' + re.message); }
    }
    if (rollbackOk) {
      rmrf(dataStage);
      rmrf(paperStage);
      rmrf(dataPrev);
      rmrf(paperPrev);
      throw new Error('恢复交换失败，已回滚，live 数据保持原样: ' + e.message);
    }
    throw new Error(
      '恢复交换失败且自动回滚不完整，请立即人工检查！原因: ' + e.message +
      '；回滚错误: ' + rollbackErrors.join('；') +
      '；旧数据可能仍在 ' + dataPrev + ' 或 ' + paperPrev
    );
  }

  /* 交换成功：清理空 staging（交换后 dataStage 里只剩空目录）；旧数据留在 previous 供确认/回退 */
  rmrf(dataStage);
  if (owner) {
    for (const prev of [dataPrev, paperPrev]) {
      if (!exists(prev)) continue;
      try { chownTree(prev, owner); } catch (e) { console.warn('[restore] 属主修正 previous 失败（不影响 live）: ' + prev + ': ' + e.message); }
    }
  }

  console.log('restore: 已从备份恢复: ' + source);
  console.log('restore: live DATA_DIR: ' + DATA_DIR + (hasAttachments ? '' : '（备份无 attachments.json，live 旧文件已移入 previous）'));
  if (hasFiles) console.log('restore: files/ 已恢复');
  else console.log('restore: 备份无 files/，live 旧 files/ 若存在已移入 previous');
  console.log('restore: live PAPER_LIBRARY_ROOT: ' + PAPER_LIBRARY_ROOT);
  if (exists(dataPrev)) console.log('restore: 恢复前数据保留在: ' + dataPrev);
  if (exists(paperPrev)) console.log('restore: 恢复前文献库保留在: ' + paperPrev);
  if (owner) console.log('restore: 属主设为 ' + owner.uid + ':' + owner.gid);
  console.log('restore: 启动服务并验证后，再删除上面的 .restore-previous-* / .paper-library-restore-previous-* 旧目录。');
}

main();
