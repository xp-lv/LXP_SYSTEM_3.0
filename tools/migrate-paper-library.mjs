#!/usr/bin/env node
/**
 * tools/migrate-paper-library.mjs · 文献库 schema 迁移 CLI（L-17）
 *
 * 用法：
 *   node tools/migrate-paper-library.mjs --root <paper-library 目录>
 *   node tools/migrate-paper-library.mjs --root <dir> --apply [--backup-dir <库外空目录>]
 *
 * 退出码：0 = dry-run（无 unsupported）或 apply 成功/无需迁移；2 = 存在 unsupported；1 = 参数/IO/备份目录/执行异常。
 */
import fs from 'node:fs';
import path from 'node:path';

function usage() {
  console.error('用法: node tools/migrate-paper-library.mjs --root <paper-library 目录> [--apply] [--backup-dir <库外目录>]');
}

function parseArgs(argv) {
  let rootArg = null;
  let apply = false;
  let backupArg = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--root') rootArg = argv[++i];
    else if (a.startsWith('--root=')) rootArg = a.slice('--root='.length);
    else if (a === '--apply') apply = true;
    else if (a === '--backup-dir') backupArg = argv[++i];
    else if (a.startsWith('--backup-dir=')) backupArg = a.slice('--backup-dir='.length);
    else if (a === '--help' || a === '-h') { usage(); return null; }
    else { usage(); throw new Error('未知参数: ' + a); }
  }
  return { rootArg, apply, backupArg };
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(String(e && e.message || e)); process.exitCode = 1; return; }
  if (!args) { process.exitCode = 1; return; }
  if (typeof args.rootArg !== 'string' || !args.rootArg.trim()) {
    usage();
    process.exitCode = 1;
    return;
  }
  const rootAbs = path.resolve(args.rootArg);
  let st = null;
  try { st = fs.statSync(rootAbs); } catch (_) { st = null; }
  if (!st || !st.isDirectory()) {
    console.error('--root 不存在或不是目录：' + rootAbs);
    process.exitCode = 1;
    return;
  }
  if (args.backupArg === '') {
    console.error('--backup-dir 不能为空');
    process.exitCode = 1;
    return;
  }

  const store = await import('../app/paper-library-store.js');
  store.configure({ root: rootAbs });
  const { planSchemaMigration, applySchemaMigration, summarizePlanForCli } = await import('../app/paper-schema-migrate.js');
  const plan = planSchemaMigration(rootAbs);

  if (!args.apply) {
    console.log(JSON.stringify(summarizePlanForCli(plan), null, 2));
    if (plan.unsupported.length > 0) {
      console.error('存在不支持/无法自动迁移的文件（unsupported）：\n' +
        plan.unsupported.map(function (x) { return '  ' + x.relPath + ' :: ' + x.reason; }).join('\n'));
      process.exitCode = 2;
      return;
    }
    console.error('预览模式（未写入）；加 --apply 执行迁移');
    process.exitCode = 0;
    return;
  }

  if (plan.unsupported.length > 0) {
    console.log(JSON.stringify(summarizePlanForCli(plan), null, 2));
    console.error('存在不支持/无法自动迁移的文件（unsupported）：\n' +
      plan.unsupported.map(function (x) { return '  ' + x.relPath + ' :: ' + x.reason; }).join('\n'));
    process.exitCode = 2;
    return;
  }
  const backupDir = args.backupArg
    ? path.resolve(args.backupArg)
    : path.join(path.dirname(rootAbs), 'plm-backup-' + new Date().toISOString().replace(/[:.]/g, '-'));
  try {
    const res = applySchemaMigration(rootAbs, plan, { backupDir, actor: 'system' });
    console.log(JSON.stringify(res, null, 2));
    process.exitCode = 0;
  } catch (e) {
    console.error('迁移失败：' + (e && e.message || e));
    if (e && e.backupDir) console.error('可用备份目录回滚：' + e.backupDir);
    process.exitCode = 1;
  }
}

await main();
