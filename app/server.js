/**
 * lxp-system · 单用户生产服务器
 *
 * 用法：
 *   TOKEN=你的密码 node server.js          # 默认端口 3000
 *   TOKEN=你的密码 PORT=8080 node server.js
 *
 * 架构：
 *   /app/        → 静态前端（只暴露 src/vendor/assets 与 ez-tree/src）
 *   /api/data    → GET 读取 / PUT 写入（Bearer TOKEN 鉴权）
 *   /api/health  → 健康检查
 *
 * 数据存储：data.json 文件（与 server.js 同目录自动创建）
 * 首次启动时自动从 localStorage 导入（见客户端 sync.js）
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import * as attachments from './attachments-store.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = process.env.PORT || 3000;
const TOKEN = process.env.TOKEN || '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DATA_FILE = path.join(DATA_DIR, 'data.json');

/* ── 确保数据目录存在 ── */
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

/* ── 如果没有设 TOKEN，自动生成并提示 ── */
if (!TOKEN) {
  const auto = crypto.randomBytes(12).toString('hex');
  console.log(`
⚠️  未设置 TOKEN 环境变量——已生成临时令牌：
   ${auto}

   重启时请设置固定令牌：
   TOKEN=${auto} node server.js
`);
  process.env.TOKEN = auto;
}

/* ── 附件库（ZCODE 写入；app 只读）── */
const ATTACHMENT_CFG = attachments.configure({
  dataDir: DATA_DIR,
  deliverablesRoot: process.env.DELIVERABLES_ROOT || null,
  secret: process.env.TOKEN || TOKEN || 'lxp-attachments',
});

const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  next();
});
app.use(express.json({ limit: '10mb' }));

/* ── 鉴权中间件 ──
   本机回环访问免令牌：任意浏览器打开 127.0.0.1/localhost:PORT 都自动同步
   （单机多浏览器场景不需要每台浏览器配令牌）。远程/隧道访问仍必须带令牌：
   隧道（cloudflared 容器）连接来自容器网络地址，且 Host 是公网域名，
   两个条件都不满足 → 照常鉴权。 */
function auth(req, res, next) {
  const ra = req.socket.remoteAddress || '';
  const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
  const host = (req.headers.host || '').toLowerCase();
  const localHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
  if (loopback && localHost) return next();
  const token = req.headers.authorization?.replace('Bearer ', '');
  if (token !== process.env.TOKEN) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
}

/* ── 静态资源：只暴露前端运行所需目录 ──
   不能直接 express.static(WORKSPACE_ROOT)：那会把 app/data/data.json、
   app/start.bat 以及 ez-tree/node_modules 一起暴露出去。 */
const WORKSPACE_ROOT = path.join(__dirname, '..');
const EZTREE_ROOT = path.join(WORKSPACE_ROOT, 'ez-tree');
const staticOpts = { dotfiles: 'ignore', etag: true, maxAge: 0 };

app.get(['/', '/index.html'], (req, res) => res.redirect(302, '/app/'));

app.use('/app/src', express.static(path.join(__dirname, 'src'), staticOpts));
app.use('/app/vendor', express.static(path.join(__dirname, 'vendor'), staticOpts));
app.use('/app/assets', express.static(path.join(__dirname, 'assets'), staticOpts));
app.use('/ez-tree/src', express.static(path.join(EZTREE_ROOT, 'src'), staticOpts));

app.get(['/app', '/app/'], (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/app/index.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'index.html'));
});
app.get('/app/island-demo.html', (req, res) => {
  res.sendFile(path.join(__dirname, 'island-demo.html'));
});

/* ── API：健康检查 ── */
app.get('/api/health', (req, res) => {
  res.json({ ok: true, time: Date.now() });
});

/* ── 服务端滚动备份：每次 PUT 前保留旧 data.json，最多 20 份 ── */
const BACKUP_DIR = path.join(DATA_DIR, 'backup');
function backupData(doc) {
  try {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
    const stamp = new Date(doc.savedAt || Date.now()).toISOString().replace(/[:.]/g, '-');
    const file = path.join(BACKUP_DIR, 'data-' + stamp + '.json');
    if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(doc));
    const list = fs.readdirSync(BACKUP_DIR)
      .filter(f => /^data-.*\.json$/.test(f)).sort();
    while (list.length > 20) {
      const old = list.shift();
      try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch (_) {}
    }
  } catch (e) {
    console.warn('[backup]', e.message);
  }
}

/* ── API：轻量版本号（实时同步轮询用，不传整包） ── */
app.get('/api/meta', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!fs.existsSync(DATA_FILE)) return res.json({ savedAt: null });
    const doc = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    res.json({ savedAt: doc.savedAt || null });
  } catch (e) {
    console.error('[api/meta]', e.message);
    res.status(500).json({ error: 'read_failed' });
  }
});

/* ── API：读取数据 ── */
app.get('/api/data', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    if (!fs.existsSync(DATA_FILE)) {
      return res.json({ data: null, savedAt: null });
    }
    const raw = fs.readFileSync(DATA_FILE, 'utf-8');
    const doc = JSON.parse(raw);
    res.json({ data: doc, savedAt: doc.savedAt });
  } catch (e) {
    console.error('[api/data:GET]', e.message);
    res.status(500).json({ error: 'read_failed' });
  }
});

/* ── API：写入数据（整包替换，带乐观锁） ── */
app.put('/api/data', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    const { data, baseVersion } = req.body;
    /* R82/H4：v2 兼容 v3（治理扩展为可选字段），更高版本拒收 */
    if (!data || (data.schema !== 2 && data.schema !== 3)) {
      return res.status(400).json({ error: 'invalid_schema' });
    }
    let current = null;
    /* 乐观锁：baseVersion 非空且服务端更新 → 冲突（防多设备互相覆盖） */
    if (fs.existsSync(DATA_FILE)) {
      current = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
      if (baseVersion != null && current.savedAt > baseVersion) {
        return res.status(409).json({
          error: 'conflict',
          serverVersion: current.savedAt,
          message: '服务端有更新的版本，请刷新后重试',
        });
      }
    }
    if (current) backupData(current);
    data.savedAt = Date.now();
    /* 原子写入：先写临时文件再 rename（防半写） */
    const tmp = DATA_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, DATA_FILE);
    res.json({ ok: true, savedAt: data.savedAt });
  } catch (e) {
    console.error('[api/data:PUT]', e.message);
    res.status(500).json({ error: 'write_failed' });
  }
});

/* ============================================================
   附件库 API（2026-11-18）
   ZCODE = 主要写入者：Zotero MCP 管论文，本 API 管“任务↔论文/交付物”；
   app = 只读展示。所有 /api/agent/* 写接口走 auth（回环免令牌 / Bearer）。
   ============================================================ */
function apiError(res, e) {
  const status = (e && e.status) || 500;
  if (status >= 500) console.error('[attachments]', e && e.message);
  res.status(status).json({ error: (e && e.message) || 'internal_error' });
}
function apiWrap(fn) {
  return function (req, res) {
    Promise.resolve(fn(req, res)).catch(e => apiError(res, e));
  };
}

/* 自描述入口：任何 agent 打开服务就能拿到端点清单（ZCODE 的发现入口） */
app.get('/api/agent', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json({
    name: 'lxp-attachments',
    version: 1,
    docs: 'AI-DOC/LXP-AGENT-API.md',
    auth: {
      loopback: '127.0.0.1 / localhost 免令牌',
      remote: 'Authorization: Bearer <TOKEN>',
    },
    endpoints: [
      { method: 'GET', path: '/api/agent', desc: '本清单' },
      { method: 'GET', path: '/api/agent/health', desc: '版本 + 数据目录' },
      { method: 'GET', path: '/api/agent/tasks?q=&limit=', desc: '找任务：标题 / 代码 / 数字 id / 树编号 C.1.2.1 → id + num' },
      { method: 'GET', path: '/api/agent/tasks/:id/attachments', desc: '某任务的附件' },
      { method: 'GET', path: '/api/attachments?taskId=', desc: '同上的查询写法' },
      { method: 'GET', path: '/api/attachments/summary', desc: '全部任务计数（app 角标）' },
      { method: 'POST', path: '/api/agent/attachments', desc: '挂论文 {kind:paper,zoteroKey} / 链接 / link 文件' },
      { method: 'POST', path: '/api/agent/files?taskId=&name=&note=', desc: 'raw 上传交付物（copy，≤200MB）' },
      { method: 'PATCH', path: '/api/agent/attachments/:aid', desc: '改 status/note/title' },
      { method: 'DELETE', path: '/api/agent/attachments/:aid?taskId=', desc: '软删附件记录' },
      { method: 'GET', path: '/api/files/:aid?exp=&sig=', desc: '签名下载（downloadUrl 自带）' },
    ],
    workflow: [
      'GET /api/agent/tasks?q=... 拿 taskId（挂 Wood 块，不挂分支）',
      'Zotero MCP 维护论文 → POST /api/agent/attachments(kind=paper)',
      '生成交付物 → POST /api/agent/files（raw）',
      'GET /api/attachments?taskId= 复核；app 刷新可见角标',
    ],
  });
});

app.get('/api/agent/health', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const c = attachments.publicConfig();
  res.json({
    ok: true,
    version: c.version,
    filesDir: c.filesDir,
    deliverablesRoot: c.deliverablesRoot || null,
    manifestFile: c.manifestFile,
  });
});

app.get('/api/agent/tasks', auth, apiWrap(function (req, res) {
  res.set('Cache-Control', 'no-store');
  const tasks = attachments.listTasks(req.query.q, req.query.limit);
  res.json({ tasks, count: tasks.length });
}));

app.get('/api/agent/tasks/:id/attachments', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(attachments.taskAttachments(req.params.id));
});

app.get('/api/attachments/summary', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  res.json(attachments.summary());
});

app.get('/api/attachments', auth, (req, res) => {
  res.set('Cache-Control', 'no-store');
  const taskId = req.query.taskId;
  if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
  res.json(attachments.taskAttachments(taskId));
});

app.post('/api/agent/attachments', auth, apiWrap(async function (req, res) {
  const body = req.body || {};
  const taskId = body.taskId;
  if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
  const kind = String(body.kind || '');
  let rec;
  if (kind === 'paper') rec = await attachments.addPaper(taskId, body);
  else if (kind === 'link') rec = await attachments.addLink(taskId, body);
  else if (kind === 'file') {
    if (String(body.storage || '') !== 'link')
      return res.status(400).json({ error: 'copy files must be uploaded via POST /api/agent/files' });
    rec = await attachments.addFileLink(taskId, body);
  } else return res.status(400).json({ error: 'kind must be paper | link | file(link)' });
  res.json({ ok: true, attachment: rec });
}));

app.post('/api/agent/files', auth,
  express.raw({ type: () => true, limit: '200mb' }),
  apiWrap(async function (req, res) {
    const taskId = req.query.taskId;
    if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
    const name = req.query.name || 'file';
    const note = req.query.note || '';
    const mime = String(req.headers['content-type'] || '').split(';')[0].trim();
    if (!Buffer.isBuffer(req.body)) return res.status(400).json({ error: 'raw body required' });
    const rec = await attachments.uploadFile(taskId, name, note, req.body, mime, 'zcode');
    res.json({ ok: true, attachment: rec });
  })
);

app.patch('/api/agent/attachments/:aid', auth, apiWrap(async function (req, res) {
  const body = req.body || {};
  const taskId = body.taskId != null ? body.taskId : req.query.taskId;
  if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
  const rec = await attachments.patchAttachment(taskId, req.params.aid, body);
  res.json({ ok: true, attachment: rec });
}));

app.delete('/api/agent/attachments/:aid', auth, apiWrap(async function (req, res) {
  const taskId = req.body && req.body.taskId != null ? req.body.taskId : req.query.taskId;
  if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
  const out = await attachments.deleteAttachment(taskId, req.params.aid);
  res.json(out);
}));

/* 签名下载（下载链接自带 exp+sig；不需要 Bearer——供 <a>/PDF 查看器使用） */
app.get('/api/files/:aid', function (req, res) {
  const exp = req.query.exp;
  const sig = req.query.sig;
  if (!attachments.verifyDownloadSignature(req.params.aid, exp, sig))
    return res.status(403).type('text/plain').send('Invalid or expired link');
  const d = attachments.getDownload(req.params.aid);
  if (!d) return res.status(404).type('text/plain').send('File not found');
  if (d.dir) return res.status(409).json({ error: 'directory link', path: d.path });
  const enc = encodeURIComponent(d.name);
  const disp = (d.inline ? 'inline' : 'attachment') + "; filename*=UTF-8''" + enc;
  res.set('Cache-Control', 'private, max-age=60');
  res.set('X-Content-Type-Options', 'nosniff');
  res.sendFile(d.abs, {
    headers: {
      'Content-Type': d.mime,
      'Content-Disposition': disp,
    },
  }, function (err) {
    if (err && !res.headersSent) {
      console.error('[attachments:file]', err.message);
      res.status(404).type('text/plain').send('File not found');
    }
  });
});

/* ── 未匹配路径统一 404（避免默认错误页泄露路径） ── */
app.use((req, res) => {
  res.status(404).type('text/plain').send('Not found');
});

/* ── 启动 ── */
app.listen(PORT, () => {
  console.log(`
✅ lxp-system 已启动
   地址：http://localhost:${PORT}
   令牌：${process.env.TOKEN.slice(0, 4)}${'•'.repeat(8)}
   数据：${DATA_FILE}
   附件：${ATTACHMENT_CFG.manifestFile}
   交付物：${ATTACHMENT_CFG.filesDir}${ATTACHMENT_CFG.deliverablesRoot ? ' · link 根 ' + ATTACHMENT_CFG.deliverablesRoot : '（未设 DELIVERABLES_ROOT，link 模式不可用）'}
`);
});
