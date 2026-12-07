/**
 * lxp-system · 单用户生产服务器
 *
 * 用法：
 *   TOKEN=你的密码 node server.js          # 默认端口 3000
 *   TOKEN=你的密码 PORT=8080 node server.js
 *
 * 架构：
 *   createApp(opts) → 构造 Express 应用（不监听端口、不读进程环境以外的状态；
 *                     tests/run.mjs 直接调用它做 HTTP 级测试）
 *   文件末尾的 main() → 仅在本文件作为入口执行时启动进程
 *   /app/        → 静态前端（只暴露 src/vendor/assets 与 ez-tree/src）
 *   /api/data    → GET 读取 / PUT 写入（Bearer TOKEN 鉴权）
 *   /api/health  → 健康检查
 *
 * 数据存储：data.json 文件（DATA_DIR 下自动创建）
 * 首次启动时自动从 localStorage 导入（见客户端 sync.js）
 */
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import * as attachments from './attachments-store.js';
import {validateDocDeep} from './src/schema.js';            /* 与客户端同一套字段级校验（纯函数，可在 node 里跑） */
import {pruneBackups as backupsToDelete} from './backup-retention.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/* ============================================================
 * createApp(opts)
 *   opts.dataDir         数据目录（缺省 DATA_DIR 环境变量，再缺省 app/data）
 *   opts.token           访问令牌（缺省 TOKEN 环境变量；空串=仅回环可用）
 *   opts.deliverablesRoot 交付物 link 模式的根目录（缺省同名环境变量）
 *   opts.readToken      只读令牌（缺省 READ_TOKEN 环境变量；可选）：只能调 GET 接口
 *   opts.backupDir      滚动备份目录（缺省 BACKUP_DIR 环境变量，再缺省 DATA_DIR/backup）
 *   opts.csp            是否发送内容安全策略（缺省开；环境变量 CSP=off 关闭）
 * 返回 { app, dataDir, dataFile, attachments }
 * ============================================================ */
export function createApp(opts) {
  const o = opts || {};
  const DATA_DIR = path.resolve(o.dataDir || process.env.DATA_DIR || path.join(__dirname, 'data'));
  const DATA_FILE = path.join(DATA_DIR, 'data.json');
  const TOKEN = o.token != null ? String(o.token) : (process.env.TOKEN || '');
  const READ_TOKEN = o.readToken != null ? String(o.readToken) : (process.env.READ_TOKEN || '');
  /* 滚动备份目录。缺省在数据目录里；设了 BACKUP_DIR（或 docker-compose 里的 lxp-backup 卷）就落到
     数据目录之外——与数据同盘的备份挡不住卷级故障，而「删掉数据卷」恰恰是最常见的误操作之一。 */
  const BACKUP_DIR = path.resolve(o.backupDir || process.env.BACKUP_DIR || path.join(DATA_DIR, 'backup'));

  /* ── 确保数据目录存在 ── */
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

  /* ── 附件库（ZCODE 写入；app 只读）── */
  const ATTACHMENT_CFG = attachments.configure({
    dataDir: DATA_DIR,
    deliverablesRoot: o.deliverablesRoot || process.env.DELIVERABLES_ROOT || null,
    secret: TOKEN || 'lxp-attachments',
    backupDir: BACKUP_DIR,
  });

  const app = express();
  app.disable('x-powered-by');
  /* 内容安全策略：脚本只许同源——页面不含内联脚本，也不再从第三方 CDN 加载 three.js；
     其余资源一律同源，data: 只用于鼠标光标等内联图片。
     样式暂时保留 'unsafe-inline'：界面大量使用 style="…" 与 cssText，迁到 CSS 类之后再收紧。
     确有问题时可设 CSP=off 临时关闭（服务端代码或界面改动之后）。 */
  const useCsp = o.csp != null ? !!o.csp : String(process.env.CSP || '').toLowerCase() !== 'off';
  let csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data:",
    "font-src 'self'",
    "connect-src 'self'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'self'",
  ].join('; ');
  if (useCsp) {
    /* 唯一例外：index.html 顶部的 <script type="importmap">。浏览器规范要求 importmap 必须内联
       （ez-tree 的模块靠它解析 'three'），而 CSP 同样会拦内联脚本——被拦掉树就渲染不出来。
       这里在启动时读取 index.html、按内容算哈希放行：文件改了哈希自然跟着变。
       tests/run.mjs 另有一条静态用例保证页面里除 importmap 外没有别的内联脚本。 */
    const html = fs.readFileSync(path.join(__dirname, 'index.html'), 'utf8');
    const hashes = [];
    const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/g;
    let m;
    while ((m = re.exec(html))) {
      if (/\bsrc=/.test(m[1]) || !m[2].trim()) continue;       /* 外置脚本走 'self' */
      hashes.push("'sha256-" + crypto.createHash('sha256').update(m[2], 'utf8').digest('base64') + "'");
    }
    if (hashes.length) csp = csp.replace("script-src 'self'", "script-src 'self' " + hashes.join(' '));
  }
  const CSP = csp;
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    if (useCsp) res.setHeader('Content-Security-Policy', CSP);
    next();
  });
  app.use(express.json({ limit: '10mb' }));

  /* ── 鉴权中间件 ──
     本机回环访问免令牌：任意浏览器打开 127.0.0.1/localhost:PORT 都自动同步
     （单机多浏览器场景不需要每台浏览器配令牌）。远程/隧道访问仍必须带令牌：
     隧道（cloudflared 容器）连接来自容器网络地址，且 Host 是公网域名，
     两个条件都不满足 → 照常鉴权。 */
  /* 令牌比较：定长时间（先各自做 SHA-256，比较摘要），不泄漏「前缀对了多少」。 */
  function tokenEquals(present, expected) {
    if (typeof present !== 'string' || !expected) return false;
    const h = s => crypto.createHash('sha256').update(String(s)).digest();
    return crypto.timingSafeEqual(h(present), h(expected));
  }
  /* 回环免令牌只对"确实是本机发出的请求"成立。浏览器里的任意网页也能让浏览器向 127.0.0.1
     发请求（表单提交、简单请求都不需要预检），所以凡带了来源信息的请求，来源必须是本机页面：
     Origin 的主机名得是 127.0.0.1 / localhost / [::1]；Sec-Fetch-Site 得是 same-origin / same-site / none。
     curl、ZCODE 和其它本机脚本不带这些头，不受影响。 */
  function fromForeignPage(req) {
    const origin = req.headers.origin;
    if (origin) {
      let local = false;
      try {
        const u = new URL(origin);
        local = (u.protocol === 'http:' || u.protocol === 'https:') && /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);
      } catch (e) {}
      if (!local) return true;
    }
    const site = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (site && site !== 'same-origin' && site !== 'same-site' && site !== 'none') return true;
    return false;
  }
  function auth(req, res, next) {
    const ra = req.socket.remoteAddress || '';
    const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1';
    const host = (req.headers.host || '').toLowerCase();
    const localHost = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(host);
    if (loopback && localHost && !fromForeignPage(req)) return next();
    const token = req.headers.authorization?.replace('Bearer ', '');
    if (tokenEquals(token, TOKEN)) return next();
    if (READ_TOKEN && tokenEquals(token, READ_TOKEN)) {
      if (req.method === 'GET') return next();
      return res.status(403).json({ error: 'read_only_token', message: '这个令牌是只读的（READ_TOKEN）' });
    }
    return res.status(401).json({ error: 'unauthorized' });
  }

  /* ── 静态资源：只暴露前端运行所需目录 ──
     不能直接 express.static(WORKSPACE_ROOT)：那会把 app/data/data.json、
     app/start.bat 以及 ez-tree/node_modules 一起暴露出去。
     app/assets/ 只存设计参考素材，运行时没有任何代码引用，不再对外提供。 */
  const WORKSPACE_ROOT = path.join(__dirname, '..');
  const EZTREE_ROOT = path.join(WORKSPACE_ROOT, 'ez-tree');
  const staticOpts = { dotfiles: 'ignore', etag: true, maxAge: 0 };

  app.get(['/', '/index.html'], (req, res) => res.redirect(302, '/app/'));

  app.use('/app/src', express.static(path.join(__dirname, 'src'), staticOpts));
  app.use('/app/vendor', express.static(path.join(__dirname, 'vendor'), staticOpts));
  app.use('/ez-tree/src', express.static(path.join(EZTREE_ROOT, 'src'), staticOpts));

  app.get(['/app', '/app/'], (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
  });
  app.get('/app/index.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
  });

  /* ── API：健康检查 ── */
  app.get('/api/health', (req, res) => {
    /* 不只是"进程还在"：数据目录可写、附件清单可读，才算健康。
       状态码始终 200（容器健康检查只看状态码；这两种故障都不该靠重启容器来解决），
       原因只给布尔值——具体错误信息在需要令牌的 /api/agent/health 里，避免向未鉴权调用方泄露服务器路径。 */
    let writable = true;
    try { fs.accessSync(DATA_DIR, fs.constants.W_OK); } catch (e) { writable = false; }
    const manifestReadable = !attachments.publicConfig().loadError;
    res.set('Cache-Control', 'no-store');
    res.json({ ok: writable && manifestReadable, time: Date.now(), dataDirWritable: writable, manifestReadable: manifestReadable });
  });

  /* ── 服务端滚动备份：每次 PUT 前保留旧 data.json ──
     保留策略按时间分级（最近 20 份全留 / 每天一份留 30 天 / 每周一份留 12 周，见 backup-retention.js），
     不再固定 20 份——按份数保留时，编辑越密集能回溯的时间越短。 */
  function backupData(doc) {
    try {
      fs.mkdirSync(BACKUP_DIR, { recursive: true });
      const stamp = new Date(doc.savedAt || Date.now()).toISOString().replace(/[:.]/g, '-');
      const file = path.join(BACKUP_DIR, 'data-' + stamp + '.json');
      if (!fs.existsSync(file)) fs.writeFileSync(file, JSON.stringify(doc));
      const list = fs.readdirSync(BACKUP_DIR)
        .filter(f => /^data-\d{4}-.*\.json$/.test(f)).sort();
      for (const old of backupsToDelete(list)) {
        try { fs.unlinkSync(path.join(BACKUP_DIR, old)); } catch (_) {}
      }
    } catch (e) {
      console.warn('[backup]', e.message);
    }
  }
  /* 当前版本号：/api/meta 每秒被轮询，不必每次读盘解析整份 data.json。
     缓存以文件的 (mtime, size) 为准：文件被替换（手工恢复、回滚）或本进程写入后
     都会失效重读，所以不会对外报出一个已经过期的版本号。 */
  let metaCache = null;             /* { mtimeMs, size, savedAt } */
  function currentSavedAt() {
    if (!fs.existsSync(DATA_FILE)) return null;
    const st = fs.statSync(DATA_FILE);
    if (metaCache && metaCache.mtimeMs === st.mtimeMs && metaCache.size === st.size) return metaCache.savedAt;
    const doc = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
    metaCache = { mtimeMs: st.mtimeMs, size: st.size, savedAt: doc.savedAt || null };
    return metaCache.savedAt;
  }

  /* ── API：轻量版本号（实时同步轮询用，不传整包） ──
     metaVersion = 附件清单版本（app 角标据此得知 ZCODE 挂了新附件） */
  app.get('/api/meta', auth, (req, res) => {
    res.set('Cache-Control', 'no-store');
    try {
      const savedAt = currentSavedAt();
      res.json({ savedAt, metaVersion: attachments.version() });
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
      /* 结构性校验（节点是对象 / 有数字 id / id 不重复 / children 是数组）：服务端此前只看 schema 数字，
         一个有 bug 的客户端能把「重复 id」这类坏档直接写成云端版本，所有设备随后都会拉到它——
         而多设备合并正是按 id 合并的。只强制这一档：空标题之类的数据质量问题不拒收整份文档。 */
      if (data.schema === 3) {
        const hard = validateDocDeep(data, { hardOnly: true });
        if (hard.length) {
          console.error('[api/data:PUT] 拒收：' + hard.length + ' 处结构性问题；' + hard.slice(0, 5).join(' | '));
          return res.status(400).json({ error: 'invalid_document', count: hard.length, issues: hard.slice(0, 20) });
        }
      }
      let current = null;
      /* 乐观锁：baseVersion 非空且服务端更新 → 冲突（防多设备互相覆盖）。
         服务端已有数据而客户端不带 baseVersion（它不知道云端版本——典型是离线启动后
         直接推送）同样按冲突处理：客户端会先拉取、三向合并，再带真实版本号重推。
         只有服务端还没有任何数据时才接受无版本写入。 */
      if (fs.existsSync(DATA_FILE)) {
        current = JSON.parse(fs.readFileSync(DATA_FILE, 'utf-8'));
        if (baseVersion == null || current.savedAt > baseVersion) {
          return res.status(409).json({
            error: 'conflict',
            serverVersion: current.savedAt,
            message: '服务端有更新的版本，请刷新后重试',
          });
        }
      }
      if (current) backupData(current);
      /* 版本号必须单调前进：客户端靠"服务端版本 > 我已知的版本"判断有没有新数据。
         纯时间戳在时钟回拨、或同一毫秒内两次写入时不会前进——那次更新别的设备就永远看不到。 */
      data.savedAt = Math.max(Date.now(), ((current && current.savedAt) || 0) + 1);
      /* 原子写入：先写临时文件再 rename（防半写） */
      const tmp = DATA_FILE + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data));
      fs.renameSync(tmp, DATA_FILE);
      metaCache = null;                     /* 下一次 /api/meta 重新读盘取新版本号 */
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
        readOnly: '可选的 READ_TOKEN：只能调 GET 接口（给只读展示/巡检用）',
        localRequests: '回环免令牌只对本机页面 / 本机脚本成立：带 Origin 或 Sec-Fetch-Site 的跨站请求仍需令牌',
      },
      endpoints: [
        { method: 'GET', path: '/api/agent', desc: '本清单' },
        { method: 'GET', path: '/api/agent/health', desc: '版本 + 数据目录' },
        { method: 'GET', path: '/api/agent/tasks?q=&limit=', desc: '找任务：标题 / 代码 / 数字 id / 树编号 C.1.2.1 → id + num' },
        { method: 'GET', path: '/api/agent/tasks/:id/attachments', desc: '某任务的附件' },
        { method: 'GET', path: '/api/attachments?taskId=', desc: '同上的查询写法' },
        { method: 'GET', path: '/api/attachments/summary', desc: '全部任务计数（app 角标）' },
        { method: 'POST', path: '/api/agent/attachments', desc: '挂论文 {kind:paper,zoteroKey} / 链接 / link 文件' },
        { method: 'POST', path: '/api/files?taskId=&name=&note=', desc: 'raw 上传交付物（copy，≤200MB）' },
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
      ok: !c.loadError,
      version: c.version,
      filesDir: c.filesDir,
      deliverablesRoot: c.deliverablesRoot || null,
      manifestFile: c.manifestFile,
      /* 清单不可读时写接口全部拒绝（503），这里给出原因，供巡检/agent 判断 */
      manifestError: c.loadError || null,
    });
  });

  app.get('/api/agent/tasks', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const tasks = attachments.listTasks(req.query.q, req.query.limit);
    res.json({ tasks, count: tasks.length });
  }));

  /* 读接口一律经 apiWrap：清单不可读时存储层抛出的 503 要以 JSON 返回，而不是默认的 HTML 错误页 */
  app.get('/api/agent/tasks/:id/attachments', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.json(attachments.taskAttachments(req.params.id));
  }));

  app.get('/api/attachments/summary', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    res.json(attachments.summary());
  }));

  app.get('/api/attachments', auth, apiWrap(async function (req, res) {
    res.set('Cache-Control', 'no-store');
    const taskId = req.query.taskId;
    if (taskId == null || taskId === '') return res.status(400).json({ error: 'taskId required' });
    res.json(attachments.taskAttachments(taskId));
  }));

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

  return { app, dataDir: DATA_DIR, dataFile: DATA_FILE, attachments: ATTACHMENT_CFG };
}

/* ============================================================
 * 进程入口：仅当本文件被直接执行（node server.js）时启动
 * ============================================================ */
function main() {
  const PORT = process.env.PORT || 3000;
  /* ── 如果没有设 TOKEN，自动生成并提示 ── */
  if (!process.env.TOKEN) {
    const auto = crypto.randomBytes(12).toString('hex');
    console.log(`
⚠️  未设置 TOKEN 环境变量——已生成临时令牌：
   ${auto}

   重启时请设置固定令牌：
   TOKEN=${auto} node server.js
`);
    process.env.TOKEN = auto;
  }
  const { app, dataFile, attachments: ATTACHMENT_CFG } = createApp({ token: process.env.TOKEN });
  app.listen(PORT, () => {
    console.log(`
✅ lxp-system 已启动
   地址：http://localhost:${PORT}
   令牌：${process.env.TOKEN.slice(0, 4)}${'•'.repeat(8)}
   数据：${dataFile}
   附件：${ATTACHMENT_CFG.manifestFile}
   交付物：${ATTACHMENT_CFG.filesDir}${ATTACHMENT_CFG.deliverablesRoot ? ' · link 根 ' + ATTACHMENT_CFG.deliverablesRoot : '（未设 DELIVERABLES_ROOT，link 模式不可用）'}
`);
  });
}

const isEntryPoint = (() => {
  if (!process.argv[1]) return false;
  const entry = path.resolve(process.argv[1]);
  const me = fileURLToPath(import.meta.url);
  return process.platform === 'win32' ? entry.toLowerCase() === me.toLowerCase() : entry === me;
})();
if (isEntryPoint) main();
