#!/usr/bin/env node
/**
 * tools/import-legacy-export.mjs · 旧导出目录（无 manifest）导入 CLI（L-20）
 *
 * 用法：
 *   node tools/import-legacy-export.mjs --from <legacyDir> --root <targetPaperLibraryRoot> [--on-conflict skip|rename] [--rename]
 *
 * 退出码：0 成功；1 参数/读取/导入失败。
 */
import fs from 'node:fs';
import path from 'node:path';

function usage() {
  console.error('用法: node tools/import-legacy-export.mjs --from <legacyDir> --root <targetRoot> [--on-conflict skip|rename] [--rename]');
}

function parseArgs(argv) {
  let fromArg = null;
  let rootArg = null;
  let onConflict = 'skip';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--from') fromArg = argv[++i];
    else if (a.startsWith('--from=')) fromArg = a.slice('--from='.length);
    else if (a === '--root') rootArg = argv[++i];
    else if (a.startsWith('--root=')) rootArg = a.slice('--root='.length);
    else if (a === '--on-conflict') onConflict = argv[++i];
    else if (a.startsWith('--on-conflict=')) onConflict = a.slice('--on-conflict='.length);
    else if (a === '--rename') onConflict = 'rename';
    else if (a === '--help' || a === '-h') { usage(); return null; }
    else { usage(); throw new Error('未知参数: ' + a); }
  }
  if (onConflict !== 'skip' && onConflict !== 'rename')
    throw new Error('--on-conflict 只能是 skip 或 rename');
  return { fromArg, rootArg, onConflict };
}

async function main() {
  let args;
  try { args = parseArgs(process.argv.slice(2)); }
  catch (e) { console.error(String(e && e.message || e)); process.exitCode = 1; return; }
  if (!args) { process.exitCode = 1; return; }
  if (typeof args.fromArg !== 'string' || !args.fromArg.trim()) {
    usage();
    process.exitCode = 1;
    return;
  }
  if (typeof args.rootArg !== 'string' || !args.rootArg.trim()) {
    usage();
    process.exitCode = 1;
    return;
  }
  const fromAbs = path.resolve(args.fromArg);
  let fromStat = null;
  try { fromStat = fs.statSync(fromAbs); } catch (_) { fromStat = null; }
  if (!fromStat || !fromStat.isDirectory()) {
    console.error('--from 不存在或不是目录：' + fromAbs);
    process.exitCode = 1;
    return;
  }
  const paperJson = path.join(fromAbs, 'paper.json');
  let pst = null;
  try { pst = fs.statSync(paperJson); } catch (_) { pst = null; }
  if (!pst || !pst.isFile()) {
    console.error('--from 目录缺少 paper.json：' + fromAbs);
    process.exitCode = 1;
    return;
  }

  const rootAbs = path.resolve(args.rootArg);
  let rootStat = null;
  try { rootStat = fs.statSync(rootAbs); } catch (_) { rootStat = null; }
  if (rootStat && !rootStat.isDirectory()) {
    console.error('--root 目标不是目录：' + rootAbs);
    process.exitCode = 1;
    return;
  }
  try {
    if (!rootStat) fs.mkdirSync(rootAbs, { recursive: true });
  } catch (e) {
    console.error('创建目标文献库根失败：' + (e && e.message || e));
    process.exitCode = 1;
    return;
  }

  try {
    const store = await import('../app/paper-library-store.js');
    store.configure({ root: rootAbs });
    const { importLegacyExportDir } = await import('../app/paper-transfer.js');
    const out = importLegacyExportDir(store, fromAbs, { onConflict: args.onConflict, actor: 'user' });
    console.log(JSON.stringify(out, null, 2));
    process.exitCode = 0;
  } catch (e) {
    console.error('导入失败：' + (e && e.message || e));
    process.exitCode = 1;
  }
}

await main();
