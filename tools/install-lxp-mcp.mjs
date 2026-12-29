#!/usr/bin/env node
/**
 * install-lxp-mcp.mjs · 把切片 6 的用户级 MCP 服务器与 /lxp-q 命令装到用户主目录
 * ------------------------------------------------------------
 * 用法：
 *   node tools/install-lxp-mcp.mjs [--home <dir>] [--dry-run]
 *
 * 目标（只写 <home> 下，不读写工作区 .zcode/config.json）：
 *   <home>/.zcode/cli/config.json   → mcp.servers['lxp-paper']（严格 6 键）
 *   <home>/.zcode/commands/lxp-q.md → 复制自 tools/lxp-q.command.md
 *
 * 非破坏合并：
 *   - 原 config.json 存在但损坏/不是 JSON 对象 → 报错非 0 退出，原文件字节不动；
 *   - 原 config.json 是目录 → 报错非 0 退出；
 *   - 原文件存在时先备份为 config.json.bak-lxp-<时间戳>；
 *   - config 缺 mcp / mcp.servers 时，把 <home>/.agents/mcp.json 的 mcpServers 作为
 *     基底只补缺（不覆盖已有同名键；回退文件坏 JSON 直接退出）；
 *   - 写入走同目录临时文件 + rename（原子），失败清理临时文件并尽量回滚原配置；
 *   - --dry-run 完成读取与校验但不做任何文件系统改动。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MCP_PATH = fileURLToPath(new URL('./lxp-paper-mcp.mjs', import.meta.url));
const TEMPLATE_PATH = fileURLToPath(new URL('./lxp-q.command.md', import.meta.url));
const SERVER_KEY = 'lxp-paper';
const BASE_URL = 'http://127.0.0.1:8081';

function fail(message, code) {
  console.error('[install-lxp-mcp] ' + message);
  process.exit(typeof code === 'number' ? code : 1);
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function parseArgs(argv) {
  const out = { home: os.homedir(), dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') {
      out.dryRun = true;
    } else if (a === '--home') {
      const v = argv[i + 1];
      if (v === undefined || v === '' || v.startsWith('--')) fail('--home 缺少目录参数');
      out.home = v;
      i++;
    } else if (a.startsWith('--home=')) {
      const v = a.slice('--home='.length);
      if (!v) fail('--home 缺少目录参数');
      out.home = v;
    } else {
      fail('未知参数：' + a + '（可用：--home <dir>、--dry-run）');
    }
  }
  out.home = path.resolve(out.home);
  return out;
}

/* 源文件自检（不写任何东西） */
if (!fs.existsSync(MCP_PATH) || !fs.statSync(MCP_PATH).isFile())
  fail('缺少 MCP 服务器源码文件：' + MCP_PATH);
if (!fs.existsSync(TEMPLATE_PATH) || !fs.statSync(TEMPLATE_PATH).isFile())
  fail('缺少命令模板文件：' + TEMPLATE_PATH);
if (typeof process.execPath !== 'string' || !path.isAbsolute(process.execPath) || !fs.existsSync(process.execPath))
  fail('process.execPath 不是存在的绝对路径：' + String(process.execPath));

const args = parseArgs(process.argv.slice(2));
const home = args.home;
const configPath = path.join(home, '.zcode', 'cli', 'config.json');
const configDir = path.dirname(configPath);
const commandsDir = path.join(home, '.zcode', 'commands');
const cmdPath = path.join(commandsDir, 'lxp-q.md');
const agentsMcpPath = path.join(home, '.agents', 'mcp.json');

let templateText;
try {
  templateText = fs.readFileSync(TEMPLATE_PATH, 'utf8');
} catch (e) {
  fail('读取命令模板失败：' + ((e && e.message) || e));
}
if (!templateText || !templateText.trim()) fail('命令模板内容为空：' + TEMPLATE_PATH);

/* ================= 读取并校验现有配置 ================= */
let configExists = false;
let originalBuf = null;
let cfg = {};

let configStat = null;
try { configStat = fs.statSync(configPath); }
catch (e) {
  if (e.code !== 'ENOENT') fail('无法访问配置路径：' + configPath + ' — ' + ((e && e.message) || e));
}
if (configStat) {
  if (configStat.isDirectory()) fail('配置路径是一个目录而不是文件：' + configPath);
  configExists = true;
  try { originalBuf = fs.readFileSync(configPath); }
  catch (e) { fail('读取现有配置失败：' + configPath + ' — ' + ((e && e.message) || e)); }
  let parsed;
  try { parsed = JSON.parse(originalBuf.toString('utf8')); }
  catch (e) { fail('现有配置不是合法 JSON（原文件未改动）：' + configPath + ' — ' + ((e && e.message) || e)); }
  if (!isPlainObject(parsed)) fail('现有配置不是 JSON 对象（原文件未改动）：' + configPath);
  cfg = parsed;
}

/* ================= 构造新配置（保留全部既有键） ================= */
let mcpObj = isPlainObject(cfg.mcp) ? cfg.mcp : null;
let servers = mcpObj && isPlainObject(mcpObj.servers) ? mcpObj.servers : null;
if (!mcpObj || !servers) {
  let fallbackServers = null;
  if (fs.existsSync(agentsMcpPath)) {
    let raw;
    try { raw = fs.readFileSync(agentsMcpPath, 'utf8'); }
    catch (e) { fail('读取回退配置失败：' + agentsMcpPath + ' — ' + ((e && e.message) || e)); }
    let parsed;
    try { parsed = JSON.parse(raw); }
    catch (e) { fail('回退配置 .agents/mcp.json 不是合法 JSON：' + agentsMcpPath + ' — ' + ((e && e.message) || e)); }
    if (isPlainObject(parsed) && isPlainObject(parsed.mcpServers)) fallbackServers = parsed.mcpServers;
  }
  if (!mcpObj) {
    cfg.mcp = {};
    mcpObj = cfg.mcp;
  }
  if (!isPlainObject(mcpObj.servers)) mcpObj.servers = {};
  servers = mcpObj.servers;
  if (fallbackServers) {
    for (const key of Object.keys(fallbackServers)) {
      if (!Object.prototype.hasOwnProperty.call(servers, key)) {
        servers[key] = JSON.parse(JSON.stringify(fallbackServers[key]));
      }
    }
  }
}

servers[SERVER_KEY] = {
  type: 'stdio',
  command: process.execPath,
  args: [MCP_PATH],
  env: { LXP_BASE_URL: BASE_URL },
  enabled: true,
  timeoutMs: 60000,
};

/* 严格 6 键自检 */
const entryKeys = Object.keys(servers[SERVER_KEY]).sort();
const allowedKeys = ['args', 'command', 'enabled', 'env', 'timeoutMs', 'type'];
if (JSON.stringify(entryKeys) !== JSON.stringify(allowedKeys))
  fail('内部自检失败：lxp-paper 服务器配置键集合不符');

const nextConfigText = JSON.stringify(cfg, null, 2) + '\n';

if (args.dryRun) {
  console.log('[dry-run] 将写入配置：' + configPath);
  console.log('[dry-run] 将写入命令：' + cmdPath);
  process.exit(0);
}

/* ================= 正式写入（备份 → 原子写配置 → 原子写命令；失败回滚） ================= */
function cleanupTmp(p) {
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (_) {}
}

let backupPath = null;
let configTmp = null;
let cmdTmp = null;
let configWritten = false;

function rollback() {
  cleanupTmp(configTmp);
  cleanupTmp(cmdTmp);
  if (configWritten) {
    try {
      if (backupPath && fs.existsSync(backupPath)) {
        fs.copyFileSync(backupPath, configPath);
      } else if (!configExists) {
        if (fs.existsSync(configPath)) fs.unlinkSync(configPath);
      }
    } catch (_) {}
  }
}

try {
  fs.mkdirSync(configDir, { recursive: true });
  if (configExists) {
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let candidate = configPath + '.bak-lxp-' + stamp;
    let seq = 1;
    while (fs.existsSync(candidate)) {
      seq++;
      candidate = configPath + '.bak-lxp-' + stamp + '-' + seq;
    }
    fs.copyFileSync(configPath, candidate);
    backupPath = candidate;
  }
  configTmp = configPath + '.tmp-' + process.pid;
  fs.writeFileSync(configTmp, nextConfigText, 'utf8');
  fs.renameSync(configTmp, configPath);
  configTmp = null;
  configWritten = true;

  fs.mkdirSync(commandsDir, { recursive: true });
  cmdTmp = cmdPath + '.tmp-' + process.pid;
  fs.writeFileSync(cmdTmp, templateText, 'utf8');
  fs.renameSync(cmdTmp, cmdPath);
  cmdTmp = null;
} catch (e) {
  rollback();
  fail('写入失败（已清理临时文件并尽量恢复原配置）：' + ((e && e.message) || e));
}

console.log('已写入配置：' + configPath);
console.log('已写入命令：' + cmdPath);
if (backupPath) console.log('原配置备份：' + backupPath);
process.exit(0);
