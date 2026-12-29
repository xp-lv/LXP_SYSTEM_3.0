# 升级指南

## 三层升级影响

| 改什么 | 文件 | 需要重启服务器？ | 运行中的用户受影响？ |
|---|---|---|---|
| 前端代码 | `src/*.js` `index.html` `*.css` | ❌ 不需要 | ❌ 刷新才生效 |
| 服务器代码 | `server.js` | ✅ 需要（1-2 秒） | ⚠️ 推送暂失败，下次自动恢复 |
| 数据结构 | `persistence.js` | 视情况 | 🔴 需要迁移 |

## 日常升级流程（改前端）

```bash
# 1. 改代码
vim src/today.js

# 2. 跑测试
node tests/run.mjs && node tests/check.mjs

# 3. 浏览器刷新验证

# 4. 提交
git add -A && git commit -m "改动说明"
# 完成——其他设备刷新即获得新版
```

## 服务器升级流程

```bash
# 1. 改 server.js
# 2. 语法检查
node --check server.js

# 3. 重启——只结束监听该端口的那个 node 进程。
#    不要用 taskkill /F /IM node.exe：那会杀掉本机「所有」Node 进程
#    （ZCODE 的 MCP 服务、Zotero 的本地接口、别的项目……）。
#    Windows PowerShell：
$serverPid = (Get-NetTCPConnection -LocalPort 8080 -State Listen -ErrorAction SilentlyContinue).OwningProcess
if ($serverPid) { Stop-Process -Id $serverPid -Force }
start.bat
#    Linux / macOS：
#    lsof -ti tcp:8080 | xargs -r kill

# 4. 验证
curl http://localhost:8080/api/health
```

## 数据结构变更（慎行）

### 安全：加新字段
```js
// 旧数据没有 priority → undefined → 新代码用默认值
node.priority = node.priority || 0;
```

### 危险：删/改字段名
```js
// ❌ 旧数据还有 done，新代码找不到 → 数据丢失
// 安全做法：读旧写新
node.completed = node.done;  // 迁移
delete node.done;
```

### 必须写迁移：改结构
```js
// checklist 从 [{t,done}] 改成 {items:[], meta:{}}
// 需要在 persistence.js 的 deserializeTree 里加转换逻辑
```

## 备份策略

```bash
# 手动备份（随时）
# 浏览器顶栏 → ⇩ 备份 → 下载 JSON

# 自动备份（建议加到 start.bat 里）
# 每天启动时拷贝 data.json
copy data.json "backups\data_%date%.json"
```

## 回滚

```bash
# 代码回滚
git log --oneline          # 找到好的版本
git checkout <hash> -- src/  # 只回滚源码

# 数据回滚
# 用「⇧ 导入」恢复之前备份的 JSON
```

## 文献库 schema 升级与 `_trash` 清理

### 文献库 schema 迁移（`paper/1` / `paper-note/1`）

旧版文献库文件（缺少 `schema` 或仍为 `paper/0` / `paper-note/0`）用 CLI 先预检、库外备份、再应用：

```bash
# 1) 预览计划（只读，不写任何文件；有 unsupported 文件则退出码 2）
node tools/migrate-paper-library.mjs --root <paper-library 目录>

# 2) 应用迁移：先复制整库到库外空目录并写 <backupDir>.manifest.json，再改写；失败自动从备份恢复
node tools/migrate-paper-library.mjs --root <paper-library 目录> --apply --backup-dir <库外新目录>

# 3) 幂等复核：已是 paper/1 / paper-note/1 且合规的文件一字节不改，第二次 --apply 输出 applied:false
node tools/migrate-paper-library.mjs --root <paper-library 目录> --apply --backup-dir <另一个库外新目录>
```

- `--root` 必填，且只处理 `papers/` 下活跃文件，不碰 `_trash` / `_quarantine`。
- 未知未来版本（如 `paper-note/2`）进 `unsupported`：退出码 2，不建备份、不写任何文件。
- `--backup-dir` 必须在文献库根之外且不存在或为空目录；未传时默认在库根兄弟目录生成 `plm-backup-<时间戳>`。失败时退出码 1 且已写文件会按备份恢复；成功报告在 `<库根>/_audit/schema-migration-<时间戳>.json`。
- 旧导出目录（无 `manifest.json`，平铺 `paper.json` + `notes/*.md`）可导入：

```bash
node tools/import-legacy-export.mjs --from <legacyDir> --root <目标文献库目录> [--on-conflict skip|rename] [--rename]
```

### 文献库 `paper-note/1` 增量字段 `extraAnchors` / `summary`（2026-12-26 切片 8，向后兼容，无需迁移工具）

`paper-note/1` 的 schema 版本号与 `required` **完全不变**（`app/schemas/paper-note.schema.json` 的 `allOf`/`required` 与 `additionalProperties:false` 保持原样，仅 `properties` 增加两个可选字段；`app/paper-schema-migrate.js` 未改，**旧笔记不需要也不能靠重跑 schema 迁移工具转换**，直接继续读写即可）：

- **`extraAnchors`（可选数组，0–12 项）**：主锚 `anchor` 之外的附加原文区域，每项结构与 `anchor` 相同（`page` 整数 ≥1 且 ≤`paper.pdf.pages`、`quote` ≤1000 字、`rects` 为 0..1 归一化矩形等；同一篇论文内可跨页，但必须共用当前 `pdfId`）。`paper-summary` 类型禁止携带非空 `extraAnchors`；与主锚或彼此「同页 + 空白规范化后 `quote` 相同」判重复并返回 **422**（不是静默去重）；13 项、非数组或子锚非法也 422。缺省或 `null` 归一为 `[]`（`normalizeNote` 校验见 `app/paper-library-store.js:2704-2815`）。
- **`summary`（可选字符串，0–400 字）**：一句话摘要，trim 后码点长度上限 `NOTE_SUMMARY_MAX=400`（`app/paper-library-store.js:35`）；非字符串或超长 422，缺省或 `null` 归一为 `''`。**存储层不强制最少 15 字**，Web 手动新建/编辑与直接 HTTP `POST`/`PATCH` 也不跑 AI 正文结构预检（手动宽松：正文只有「测试1」、不带 `summary` 仍 201，落库为 `summary:""`、`extraAnchors:[]`）；15–400 字摘要与正文小节结构要求只作用于 MCP 写入预检。
- **front matter 落盘格式**：磁盘 front matter 白名单从 13 键扩为 15 键（新增 `extraAnchors`、`summary`，`app/paper-library-store.js:28-32`）；只有非空才写行：`extraAnchors` 写成**单行 JSON 数组**（如 `extraAnchors: [{"page":2,"quote":"..."}]`），`summary` 写成双引号 JSON 字符串标量；序列化通过 `jsonSingleLine` 显式转义 `U+2028`/`U+2029` 行分隔符，保证按行解析 front matter 往返完整（`app/paper-library-store.js:2611-2625`、`:2645-2649`）。手写多行 YAML `- page:` 列表不受支持（会被当作坏 front matter 在 `listNotes` 跳过并计入完整性报告 errors）；手工编辑 `.md` 时务必写单行 JSON 或用界面/API 保存。
- **`noteHash` / `contentHash` 与旧文件字节不变**：`noteHash` 只在 `extraAnchors.length > 0`、`summary !== ''` 时才把对应键放入 canonical 对象参与哈希（`app/paper-library-store.js:2827-2838`），`serializeNote` 在两者为空时省略对应行（`:2645-2649`）。因此**升级前没有这两行的旧笔记，重读后 `contentHash` 与升级前完全一致、文件字节不变**，不会因升级而产生虚假 409 冲突；一旦给旧笔记写入非空 `extraAnchors` 或 `summary`，哈希与 `updatedAt` 才正常变化，并按既有乐观锁要求双 base（`baseUpdatedAt` + `baseContentHash`）。
- **REST 请求/响应变化（无新增 REST 路由）**：`POST /api/paper-library/papers/:id/notes`（agent 前缀 `/api/agent/paper-library/...` 同理）与 `PATCH /notes/:id` 接受 `extraAnchors`、`summary`；PATCH 传 `extraAnchors:null` 清空为 `[]`、`summary:null` 清空为 `''`（`extraAnchors`/`summary` 为 `null` 时 PATCH 先归一为 `[]`/`''`，store 规范化对象与 REST `note` 响应始终带 `extraAnchors` 数组和 `summary` 字符串默认值）。PATCH 变更两者仍强制双 base、发 id-only SSE `note-updated`、标搜索 dirty；`GET /search` 现可命中附加锚点的 `quote`。导出 zip 的 `manifest.json` 格式（`lxp-paper-manifest/1`、`formatVersion:1`）不变，两字段随 `.md` 导出并在导入（含 `onConflict:"rename"`）时保留；重锚事务同步原子更新 `extraAnchors` 并用 `extraCounts` 指纹防并发（不一致 409 `reanchor_notes_changed` 零写）。API 细节见 `AI-DOC/LXP-AGENT-API.md`「多区域锚点、笔记规范与公式排版（切片 8）」。
- **前端多区域展示行为**：同一条笔记所有区域以共享 noteId 同色轮廓高亮，角标只在主区域显示 1 个；画布卡片头显示 `第 X 页 · N处` 并提供附加区域 chips 跳转；若 `summary` 非空且正文无摘要引用块，卡片正文上方自动补 `.lx-note-summary` 摘要块（`app/src/paper-library.js:2928-2933`）。

### 本地 vendor KaTeX 0.16.25 对 Docker 镜像体积、静态资源与离线同源的影响（2026-12-26 切片 8）

- **资源清单与镜像体积**：新增 `app/vendor/katex/` 共 **63 个文件、1,711,353 字节（约 1.63 MiB / 1.71 MB 十进制）**——自包含零 import 的 ESM `katex.mjs`（609,942 B）、`katex.min.css`（23,732 B）、`fonts/` 下 woff2/woff/ttf 各 20 个共 60 个字体文件，以及 `LICENSE`。相比原来不打包公式引擎，**运行镜像内 `/app/vendor` 净增约 1.71 MB**（与切片 1 已 vendor 的 pdfjs 同目录机制），属于很小的静态增量。
- **Docker 镜像如何带入（`deploy/Dockerfile` 未改且已覆盖）**：构建上下文 `.dockerignore` 不排除 `app/vendor`，builder 阶段 `COPY app/ .`（`deploy/Dockerfile:24`）把 `app/vendor/katex/` 复制进 `/build/vendor`，随后 builder 内执行 `RUN node tests/run.mjs && node tests/check.mjs`（`:29`）；runtime 阶段 `COPY --from=builder /build/vendor ./vendor`（`:48`）把整个 `vendor` 目录（含既有 pdfjs 与新增 katex）带入 `/app/vendor`，无需为 KaTeX 增加任何 Dockerfile 指令。代码仓库也未把 `app/vendor/katex` 写进 `.gitignore`（部署/分发时应随 `app/` 目录一起保留，不能当作临时缓存删除）。
- **MIME、CSS 加载位置与 CSP（离线/内网完全同源，零外网/CDN 请求）**：`app/server.js` 为 `/app/vendor` 配置静态路由，使 `.mjs` 返回 `Content-Type: text/javascript; charset=utf-8`（`app/server.js:627-633`）；`app/index.html` 追加 `<link>` 引入 `/app/vendor/katex/katex.min.css` 与 `/app/src/note-typography.css`，只在 `/app/` 主页面加载（`app/reader.html` 不改、不引 KaTeX）。CSP 仍保持 `script-src 'self'`、`font-src 'self'`，字体从同源 `/app/vendor/katex/fonts/*.woff2`（或回退 woff/ttf）加载，不访问外网或公共字体 CDN；内网隔离/离线部署下公式与表格排版可用。公式渲染使用 `trust:false`（`\href{javascript:...}` 不产出危险链接）、`throwOnError:false`（坏公式单式显示错误态，不抛崩全局、不触发通用安全状态 `/safe`）。
- **升级时必须重启服务端 + 强刷浏览器**：运行中的旧 node 进程没有 `/app/vendor` `.mjs` MIME 映射，重启后 `.mjs` 才能被浏览器 ESM `import()` 正确加载；升级后请对 `/app/` 执行 `Ctrl+F5` 强刷，让浏览器加载新 `index.html`、新前端模块与 KaTeX CSS（`curl -sI http://127.0.0.1:8081/app/vendor/katex/katex.mjs` 应返回 200 且 Content-Type 含 `javascript`）。若只更新前端文件而未重启服务端，可能出现公式模块 404 或 MIME 拒绝执行。
- **回滚注意**：代码回滚到切片 8 之前的版本时，旧代码的 `NOTE_FRONT_KEYS` 不含 `extraAnchors`/`summary`，读取**已带非空 `extraAnchors`/`summary` 的新 `.md`** 会因未知 front matter 字段报 422（在列表/完整性检查中被跳过）；因此上线前执行 `node deploy/backup-lxp-data.mjs` 备份（`paper-library/` 全量在备份内）。若已写入带新字段笔记需回滚，先从 `full-*` 备份恢复 `paper-library/` 或手动用新代码把 `extraAnchors`/`summary` 置空再回退，不要在旧代码上直接跑全库写操作。

### 上线三步（切片 7 / 切片 8，2026-12-27 已交付，需主会话/用户执行）

自动化与隔离验收均在临时库目录与隔离端口（8271/8281）完成，**未擅自重启真实 8081、未改用户级配置**。生产升级按以下顺序执行：

1. **备份**：运行 `node deploy/backup-lxp-data.mjs`（生成含 `paper-library/` 与逐文件 sha256/bytes `manifest.json` 的 `full-*` 备份；`PAPER_LIBRARY_ROOT` 必须存在，失败非 0 且不删旧备份）。
2. **重启 8081**：重启 `http://127.0.0.1:8081` 上的 LXP 服务，加载切片 7 的 `paperId`/`readerUrl` 只读装饰与切片 8 的 `extraAnchors`/`summary`、多区域重锚 `overrides` 及 `/app/vendor` 下 `.mjs` 的 `text/javascript` MIME；随后对 `/app/` 执行 `Ctrl+F5` 强刷，加载新前端、`katex.min.css` 与 `note-typography.css`。
3. **安装用户级 MCP 并重开 ZCode 会话**：运行 `node tools/install-lxp-mcp.mjs`（写入 `~/.zcode/cli/config.json` 的 `mcp.servers["lxp-paper"]` 与 `~/.zcode/commands/lxp-q.md`，写前生成 `.bak-lxp-<时间戳>` 备份并原子替换，不碰工作区 `.zcode/config.json`；可先 `--dry-run` 预览），然后**重开 ZCode 会话（或重启客户端）**——只有新会话才会加载 9 工具 `mcp__lxp-paper__*`（含 `paper_get_note_rules`、`paper_validate_note`）与新版 `/lxp-q`。旧会话不会热加载，未重开时调用写工具可能只有 7 工具；若 8081 未重启到位，写入 `summary`/`extraAnchors` 会收到 HTTP 422 未知字段。

### 切片 9：新增根级模块 `app/quota-provider.js`、Dockerfile 运行时 COPY 与无数据迁移（2026-12-27）

- **新增根级服务端模块（部分文件拷贝升级时必须一起带）**：`app/server.js` 在顶层 `import { createQuotaClient } from './quota-provider.js'`（`app/server.js:34`），并新增 `GET /api/quota` 路由（`app/server.js:995-1005`）。如果是从 git 全量部署则自动包含；如果是手工挑文件升级，**只拷 `app/server.js` 而漏拷 `app/quota-provider.js` 会导致服务端启动即 `ERR_MODULE_NOT_FOUND` 起不来**。非 Docker 直接运行至少需同步以下文件：
  - 服务端：`app/server.js` 与新增根级 `app/quota-provider.js`（零第三方依赖，只用 Node 内置 `node:fs`/`node:os`/`node:path`）。
  - 前端新增：`app/src/reader-window.js`、`app/src/quota-panel.js`。
  - 前端修改：`app/index.html`、`app/src/main.js`、`app/src/router.js`、`app/src/chrome.css`、`app/src/paper-library.js`、`app/src/reader-page.js`、`app/src/paper-anchor-shape.js`（`app/src/pdf-reader.js` 未改）。
- **Dockerfile 运行时 COPY 已补齐**：`quota-provider.js` 位于 `app/` 根级，builder 阶段经 `COPY app/ .`（`deploy/Dockerfile:24`）复制进 `/build/quota-provider.js`；runtime 阶段新增独立一行 `COPY --from=builder /build/quota-provider.js ./quota-provider.js`（`deploy/Dockerfile:61`）。这是因为 runtime 不是整目录拷贝 `/build`，而是逐个 `COPY` 根级服务端 `.js`（由 T-213 自动检查每个根级 `app/*.js` 都有对应 COPY 行）。前端新模块 `app/src/reader-window.js`、`app/src/quota-panel.js` 由既有 `COPY --from=builder /build/src ./src`（`deploy/Dockerfile:47`）自动带入，无需新增指令。
- **无数据迁移、无 schema 变更**：本片**完全不写** `data.json`、`attachments.json`、`paper.json`、`paper-note/1`、`layout.json`、`links.json` 或导出 zip manifest，**也不新增/修改任何 `localStorage` 键**。无需运行 `migrate-paper-library.mjs` 或任何转换脚本：
  - 额度客户端的缓存与上次成功数据（`cache`、`lastGood`、`inflight`，`app/quota-provider.js:333-336`）只存在服务端进程内存里，重启即清空；旧额度客户端也没有磁盘缓存文件需要清理。
  - 阅读器窗口复用的句柄记忆在浏览器页面 JS 的 `Map`/`WeakMap` 里（`app/src/reader-window.js:14-16`），刷新页面即重置，靠窗口名 `lxp-reader-<paperId>` 重新探测。
  - 阅读器锚点的全连通连接条只在绘制时临时计算，不回写到笔记 `.md` 的 `anchor.rects`/`extraAnchors`，`contentHash` 与存储格式不变。
- **旧版本回滚无影响（就本片自身而言）**：回滚到片 9 之前的代码，不会留下任何脏数据或磁盘状态——服务端不再注册 `/api/quota`、不读供应商配置；内存缓存随进程结束自然消失。若残留一个未引用的 `app/quota-provider.js` 文件也不影响旧 `server.js` 运行（旧代码不 import 它，可顺手删除）。注意两点通用边界：① 若前端未强刷、仍缓存了片 9 面板代码而后端已回滚，面板会因 `/api/quota` 404 显示「更新失败」，强刷浏览器即可恢复；② 若是跨片回滚到**片 8 之前**的版本，仍受上节片 8 注意事项约束（含非空 `extraAnchors`/`summary` 的笔记旧代码会报未知 front matter 字段），与本片无关。
- **上线两步（片 9 独立执行，不需要重跑 MCP 安装器）**：① 在仓库根运行 `node deploy/backup-lxp-data.mjs` 备份；② 重启 8081 的 LXP 服务（加载 `/api/quota` 路由与 `quota-provider.js`），用户在浏览器 `Ctrl+F5` 强刷 `/app/` 即可看到右上角圆环与阅读器窗口复用。本片不改 MCP 与 `/lxp-q`，不需要运行 `node tools/install-lxp-mcp.mjs`。额度面板只在桌面本机部署（服务端能读到 ZCode 供应商配置）才有实时数据；标准 Docker 容器无 ZCode 配置时 `/api/quota` 返回 `configFound:false, plans:[]`，面板显示「未找到本机 ZCode 供应商配置（仅桌面本机部署可用）」，不报错。详细步骤与自检命令见 `design/设计实践/lxpsystem/7-验收/切片9-阅读器窗口复用与订阅额度面板/运行.md`。

### 切片 10（2026-12-27）：额度面板二期——无数据迁移、无 schema 变更；OpenDesign 控制面凭据只从环境变量读

- **本片改动文件（手工挑文件升级时需一起同步）**：
  - 服务端：仅改 `app/quota-provider.js`（去 Qwen、窗口 `period`/`windowStart`、OpenDesign 发现/解析/归一化/降级/错误文案；零第三方依赖、只读、不落盘）。**`app/server.js` 与 `deploy/Dockerfile` 本片未改**，`quota-provider.js` 的运行时 `COPY` 已在切片 9 落地。
  - 前端：仅改 `app/src/quota-panel.js`（`referenceRemaining`、`.qp-ref`/`.qp-ref-text` 渲染）与 `app/src/chrome.css`（`.qp-ref*` 样式）；`app/index.html`、`app/src/router.js`、`app/src/main.js` 未改。
  - 测试：新建 `app/tests/suite-slice10-quota-panel-2.mjs`（T-275 至 T-284）、`app/tests/run.mjs` 注册该套件、`app/tests/suite-slice9-reader-quota.mjs` 仅 T-262 两处 Qwen 断言按契约登记表修订。`app/tests/check.mjs` 未改。
- **无数据迁移、无 schema 变更、无新增磁盘状态**：本片**完全不写** `data.json`、`attachments.json`、`paper.json`、`paper-note/1`、`layout.json`、`links.json` 或导出 zip manifest，**不改任何 `localStorage` 键**，也不需要运行 `migrate-paper-library.mjs` 或其它转换脚本：
  - 额度客户端缓存 `cache`/`lastGood`、OpenDesign 工作区解析缓存 `wsCache` 与 `inflight` 全部只在服务端进程内存（`app/quota-provider.js`），重启 8081 即清空；`wsCache` 也不进 `/api/quota` 快照。
  - 参考线只在浏览器渲染面板时按当前时刻现算（`referenceRemaining`），不写回笔记/布局或任何存储；面板事件与定时器随页面生命周期，无本地持久化。
- **接口与前端行为变化（升级后自检）**：
  - 服务端：`GET /api/quota` 顶层仍恰 8 键（`ok,fetchedAt,ageSeconds,staleAfterMs,refreshed,minIntervalMs,configFound,plans`）、`Cache-Control: no-store` 与 503 兜底不变；`plans[].kind` 恒为 `live`（不再出现 Qwen 或 `kind:'link'`）；窗口对象为 9 键（原 7 键 + `period`: `'h5'|'week'|'month'|null` 与 `windowStart`: ISO 字符串或 `null`，既有三家 `windowStart` 恒 `null`）；新增 `id:'opendesign'` 计划（未配置 `OPENDESIGN_CONTROL_KEY` 时不会生成此行）；单计划失败的错误码共 9 个固定 `code`（新增 `workspace_unresolved`），OpenDesign 的 `http_401`/`http_403` 使用专属文案「控制密钥无效或已过期，请重新授权」/「控制密钥无权读取该工作区额度」。
  - 前端：`app/src/quota-panel.js` 导出 `referenceRemaining(win, nowMs)`，仅当窗口 `period` 为 `week`/`month` 且 `resetsAt` 合法时返回此刻匀速参考剩余百分比（优先取 `windowStart` 起止差且须大于 0，否则周按 7 天、月按 UTC 从 `resetsAt` 回推上一日历月且目标月无该日取月末；`rem <= 0` 得 0、`rem >= lenMs` 得 100、否则保留 1 位小数），其余返回 `null`；`period:'h5'`、智谱 MCP 工具次数与 `period:null` 的行不画刻度、不出现「参考」字样。进度条内 `.qp-ref` 刻度 `left=(100−ref)%`、title「匀速使用参考：此刻应剩 X%」，小字追加「 · 参考 X%（接近参考 / 领先 N 个点 / 落后 N 个点）」，差值 `diff = 实际剩余 − 参考`：`|diff| <= 0.5` 为「接近参考」，`> 0.5` 为「领先」+`.qp-ref-good`（`#4CC38A`），`-15 <= diff < -0.5` 为「落后」+`.qp-ref-mid`（`#E8B44A`），`diff < -15` 为「落后」+`.qp-ref-warn`（`#E8844A`）；每次渲染用当前时刻现算，不落盘。
- **新增可选凭据来源：环境变量（缺省不影响原有订阅）**：
  - OpenDesign 套餐需要服务进程环境带 `OPENDESIGN_CONTROL_KEY`（控制面密钥，由主会话一次性设备码授权 L-29 取得，保存在仓库与 git 工作区之外，本仓库文档不记录密钥内容或存放路径）；`OPENDESIGN_WORKSPACE_ID` 可选（缺省或非法时自动 GET 固定端点 `https://amr-api.open-design.ai/api/v1/workspaces/current` 解析并只在进程内存缓存）。**不设置这两个变量时，`/api/quota` 与面板只显示原有智谱/Kimi/OpenCode 三家计划，不报错、不生成 OpenDesign 行**。
  - 本地启动脚本 `.zcode/start-lxp.cmd` 需由**主会话**在上线时增加环境变量注入两行（用 `if exist ... set /p` 从仓库之外的受保护文件分别读入 `OPENDESIGN_CONTROL_KEY` 与 `OPENDESIGN_WORKSPACE_ID`；工作流与文档阶段未读取/修改该脚本与用户目录；具体做法见 `design/设计实践/lxpsystem/7-验收/切片10-额度面板二期/运行.md`）。
  - OpenDesign 是非公开控制面接口，只打固定域名 `amr-api.open-design.ai` 下的 `workspaces/current`（按需）、`billing/preflight`、`wallet/balance` 三个只读 GET；密钥只在服务端单轮局部变量使用，不进快照/缓存/日志/错误消息。若报 `http_other`/`bad_json`/`workspace_unresolved`，到控制台核对并找维护员更新解析；控制密钥失效时用户按 L-29 重新设备码授权（主会话协助）再重启 8081。
- **上线四步（片 10；不需要重跑 MCP 安装器）**：① 在仓库根运行 `node deploy/backup-lxp-data.mjs` 备份；② 主会话给 `.zcode/start-lxp.cmd` 加上述两行；③ 重启 8081 的 LXP 服务（加载新 `quota-provider.js`/前端与两个环境变量）；④ 用户浏览器 `Ctrl+F5` 强刷 `/app/`。**只重启前端不重启 8081 时 OpenDesign 不会出现，参考线也不会生效**。本片不改 MCP 与 `/lxp-q`，不需要运行 `node tools/install-lxp-mcp.mjs`，不需要重开 ZCode 会话。详细步骤、自检命令与排障见 `design/设计实践/lxpsystem/7-验收/切片10-额度面板二期/运行.md`。
- **回滚只需切回旧代码并重启 8081**：本片自身不在磁盘写任何数据、schema 或缓存文件，回滚到切片 10 之前的代码后内存缓存随进程结束消失，建议同时从启动脚本移除上述两行（旧代码会忽略它们，无副作用）；浏览器端强刷 `Ctrl+F5` 即可丢弃新前端缓存。若旧版是切片 9 之前的版本，仍受切片 9 注意事项约束；若跨片回滚到切片 8 之前，另见上文片 8 的 `extraAnchors`/`summary` 限制。切片 10 回滚后若本机配置仍有 `qwen*` 供应商，旧代码会按切片 9 行为重新显示 Qwen 链接项（纯展示、无磁盘影响）。



### 切片 11：PDF 页文本真实提取与 422 纠偏（2026-12-28 构建与隔离验收回填；新增运行时依赖 `pdfjs-dist`、Node ≥22.13，无数据/schema 迁移）

- **运行时依赖与 Node 版本要求（升级前必做）**：
  - 新增正式运行时依赖 **`pdfjs-dist`（精确固定 `6.5.438`）**，写入 `app/package.json` 的 `dependencies`（`app/package.json:12`，非 dev/optional）与 `app/package-lock.json`（lock 根依赖与 `node_modules/pdfjs-dist` 版本均为 `6.5.438`）；同包声明 `"engines": { "node": ">=22.13.0" }`（`app/package.json:14-15`）。部署机 Node 必须 **≥22.13.0**（验收环境实测 Node 24.19.0）。
  - 本机桌面主会话已执行 `npm install pdfjs-dist@6.5.438 --save-exact` 装好 `app/node_modules/pdfjs-dist`。**换机器部署或手工同步源码升级时，在 `app/` 目录下运行 `npm ci`**（不要在仓库根 `npm install`），按 lockfile 安装含 `legacy/build/pdf.mjs`、`cmaps/` 与 `standard_fonts/` 的完整包。
  - **Docker 自动带入，无需改 `Dockerfile`**：`pdfjs-dist` 在正式 `dependencies` 中，builder 阶段 `RUN npm ci --production`（`deploy/Dockerfile:21`）会自动安装它；runtime 阶段 `COPY --from=builder /build/node_modules ./node_modules`（`deploy/Dockerfile:46`）把含 `cmaps/`、`standard_fonts/` 的整个包带入运行镜像，`COPY --from=builder /build/paper-pdf-text.js ./paper-pdf-text.js`（`deploy/Dockerfile:58`）已存在（由 T-293 自动断言）。两阶段基础镜像均为滚动标签 `node:22-alpine`（`deploy/Dockerfile:15`、`:35`），为避免本机极旧缓存镜像低于 22.13.0，构建建议执行 `docker compose -f deploy/docker-compose.yml build --pull`（或对应 compose 文件加 `--pull`）。本片未实际跑 `docker build`。
- **手工挑文件升级需同步的代码文件**：服务端 `app/paper-pdf-text.js`（整体重写为 pdf.js legacy 唯一导出 async `extractPdfPagesText`）与 `app/server.js`（`pdfTextExtractImpl` 内部测试注入、`loadPaperPageText`/`pickPagesText` 异步 Promise 单飞缓存、错误规范化透传、`/context/current` `pageTextError`）；MCP/命令 `tools/lxp-paper-mcp.mjs`（9 工具与参数 schema 不变，只改 `hintFor` 422 分流、`pageTextError` 透传与两条 description）与 `tools/lxp-q.command.md`（第 15 行新增 `invalid_pdf`/`pageTextError` 禁重试/禁重划规则），以及上述 `app/package.json` 与 `app/package-lock.json`。只拷 `server.js` 而不装 `pdfjs-dist` 会在首次取页文本时报模块解析失败。前端 `app/src/*`、`index.html`、`reader.html` 与 `deploy/Dockerfile` 本片未改。
- **无数据/schema 迁移、无 `localStorage` 改动**：`data.json`、`attachments.json`、`paper.json`、`paper-note/1`、`layout.json`、`links.json` 与导出 zip manifest 全部不变；不需要运行 `tools/migrate-paper-library.mjs`；浏览器不需要为后端修复专门清缓存或清 localStorage。页文本缓存（`pdfTextCache`，最多 8 篇、存 Promise 单飞、失败自动清键）只在服务端进程内存中，重启即清空，不落盘。
- **接口行为变化（升级后预期）**：
  - `GET /api/[agent/]paper-library/papers/:id/pages-text` 用 pdf.js legacy 解析已登记 PDF（支持 PDF 1.5+ `/ObjStm` 压缩对象流与 XRef 流），成功 200 仍恰 5 键 `{paperId, pdfId, totalPages, pages:[{page,text,truncated}], warnings}` 与 `Cache-Control: no-store`；提取失败返回规范状态码（默认 422）`{error:'invalid_pdf'（或错误自带 code）, message:单行具体原因（≤200 字符）}`，不再改写成笼统「PDF 解析失败」，也不进通用安全状态（`/safe` 保持 `safe:false`）。`invalid_pages`/`invalid_max_chars`/`pages_out_of_range`/`pdf_not_found` 原有语义不变。
  - `GET /api/[agent/]paper-library/context/current?includePages=1`：成功含 `pageText`（无 `pageTextError`）；提取失败仍 200，不含 `pageText`，附 `pageTextError:{code,message}`；不带 `includePages`、无 `pdfId` 或 `currentPage` 非整数时照旧不附 `pageText` 也不写 `pageTextError`。详见 `AI-DOC/LXP-AGENT-API.md`「PDF 页文本真实提取与 422 纠偏（切片 11）」。
- **上线生效步骤（重启 8081 本体 vs MCP/命令更新分开；需主会话经用户确认后执行）**：
  1. 备份：`PAPER_LIBRARY_ROOT=<仓库>/paper-library node deploy/backup-lxp-data.mjs`（生成含 `paper-library/` 与 sha256 manifest 的 `full-*`）。
  2. 核对 `pdfjs-dist@6.5.438` 已装且 Node ≥22.13（换机在 `app/` 下 `npm ci`）。
  3. **重启 8081**：加载新提取器与 `server.js`。运行旧 node 不会热加载代码；**若改过 `.zcode/start-lxp.cmd`（或不确定是否改过），必须先连同旧父 `cmd.exe` 一起结束（先杀父 cmd 再杀监听 node，或同时结束二者），确认 8081 无监听后再启动**（沿用切片 10 父 cmd 按旧字节偏移续跑教训）；不要 `taskkill /F /IM node.exe` 杀全部 Node。保留启动脚本里已有的 OpenDesign 两行环境变量注入。
  4. **由主会话运行 `node tools/install-lxp-mcp.mjs`**（可先 `--dry-run`）：更新 `~/.zcode/commands/lxp-q.md` 与 `~/.zcode/cli/config.json` 的 `mcp.servers["lxp-paper"]`（严格 6 键不变）。覆盖前已存在的 `config.json` 自动备份为 `config.json.bak-lxp-<时间戳>`，两个文件均走临时文件 + rename 原子替换（`lxp-q.md` 本身不另存 `.bak`）；不碰工作区 `.zcode/config.json`。
  5. **用户重开 ZCode 会话（或重启客户端）**：拉起新 MCP stdio 子进程（新 `hintFor` 三条 422 文案、`pageTextError` 透传、新 description）并加载新版 `/lxp-q`。
- **两层生效区别（不要夸大也不要低估重启 8081 的作用）**：
  - **只重启 8081（第 1–3 步）就已修好 ObjStm 解析与 422 根因**：`/pages-text` 返回真实页文本；即使不重开 ZCode，旧 MCP 子进程调 `paper_get_pages_text` 也不再因 ObjStm 解析失败拿 422，`/lxp-q` 取页文本立即可用。
  - **MCP 新的防误导 hint 文案、`pageTextError` 透传与新工具 description，以及 `/lxp-q` 模板里的禁重试/禁换页重刷/禁让用户重新划选文字规则，必须执行第 4 步安装器并重开 ZCode 会话后才加载**。旧会话遇到非 ObjStm 的真实损坏 PDF 422 时仍会拿到旧的「重新划词」hint。
- **回滚方法（无数据 schema 迁移，无需恢复数据备份）**：将 `app/paper-pdf-text.js`、`app/server.js`（以及如需回退的 `tools/lxp-paper-mcp.mjs`、`tools/lxp-q.command.md`）恢复为升级前版本；若同步回滚 `app/package.json` 与 `app/package-lock.json` 到旧版，建议用旧文件副本覆盖或 `git show <旧提交>:app/package.json` 导出写入等**非 `git checkout` 方式**恢复（避免误伤工作区其它未提交改动），随后在 `app/` 下 `npm ci` 使 `node_modules` 与 lock 一致，再按上述父 `cmd` 规则重启 8081 即可。若之前跑过安装器想恢复旧用户级命令模板，在 `tools/lxp-q.command.md` 回滚后重跑一次 `node tools/install-lxp-mcp.mjs`（`config.json` 的 6 键条目不变）并重开 ZCode 会话。回滚后旧代码对 ObjStm PDF 会重新出现 422 缺陷，属预期回退代价。
- 最终状态（2026-12-28）：切片 11 已交付，工作流脚本最终机器门禁 `node app/tests/run.mjs` exit=0（**Pass 724 / Fail 0**，22 套件，按 `app/tests/run.mjs` 中 `await (await import('./suite-` 实数 22 次）、`node app/tests/check.mjs` exit=0、`check-tids all` exit=0（T-127 至 T-294 共 168 个编号各恰好 1 块）。详细步骤、自检命令、排障与回滚说明见 `design/设计实践/lxpsystem/7-验收/切片11-PDF页文本真实提取与422纠偏/运行.md`，验收与未覆盖项见同目录 `验收记录.md`（注意：真实 8081 尚未由工作流重启，真实用户 `lxp-q.md` 尚未由工作流替换，上线状态由主会话上线后补记）。

### 切片 12：概念笔记 `type:"concept"`、可选 `color`、阅读器标记联动与公式划词（2026-12-28；`paper-note/1` 版本号不变、无迁移脚本、无新增依赖）

- **改动文件（手工挑文件升级时需一起同步；Docker 既有 `COPY` 已覆盖，无需改 `Dockerfile`）**：
  - 服务端/数据层：`app/paper-library-store.js`（`NOTE_TYPES` 增 `concept`、`NOTE_FRONT_KEYS` 16 键含 `color`、`normalizeNote`/`createNote`/`updateNote`/`serializeNote`/`parseFrontMatter`/`noteHash`/`noteView`/`notesBlockPdfUpload`）、`app/schemas/paper-note.schema.json`（`type.enum` 增 `concept`、新增可选 `color`，sha256 `4ddfdef706a8edea87086caa635b54f48fc578c908959f0a8ee24863e094957f`）、`app/paper-schema-migrate.js`（识别 `concept` 与透传 `color`）、`app/paper-reanchor.js`（概念笔记 plan `keep`、commit 跳过）。`app/server.js` 本片未改；`app/paper-transfer.js`/`app/paper-zip.js` 未改（经 `normalizeNote` 往返保留 `type`/`color`）。
  - 前端（`app/src/`）：新增 `paper-note-colors.js`、`paper-margin-layout.js`、`paper-selection-augment.js`；修改 `paper-note-rules.js`、`paper-anchor-shape.js`、`pdf-reader.js`、`reader-page.js`、`reader-window.css`、`paper-library.js`、`paper-library.css`、`paper-editor.js`、`paper-editor-ops.js`。未改 `paper-live-channel.js`（仍 11 消息）、`paper-events.js`（仍 8 SSE 事件）、`paper-note-anchors.js`、`paper-link-model.js`、`paper-links-ui.js`、`index.html`、`reader.html`。
  - MCP/工具：`tools/lxp-paper-mcp.mjs`（仍 9 工具；`paper_write_note` 增 `type.enum:['anchored','concept']` 与 `color`，`paper_update_note` 增 `color`，`paper_validate_note` 增 `type`，`paper_list_notes` 项增 `color`，概念宽松预检与 POST 分流）；`tools/lxp-q.command.md` 与 `tools/install-lxp-mcp.mjs` 本片未改（模板仍为切片 11 版本 6,007 B）。**改了 MCP 服务文件，必须由用户重开 ZCode 会话加载新 MCP 子进程**。
  - 测试：新建 `app/tests/suite-slice12-notes-reader.mjs`、`app/tests/fixtures-s12-test-baseline.json`；`app/tests/run.mjs` 仅追加两行注册；四个既有测试文件按契约 `7-核对.md` 登记表 R1–R7 修订（`suite-paper-slice7.mjs`、`suite-slice9-reader-quota.mjs`、`suite-paper-search-export.mjs`、`suite-paper-slice8.mjs`）；`app/tests/check.mjs` 未改。无新增 npm 依赖（`app/package.json`/`package-lock.json` 未改）。
- **`paper-note/1` 版本号不变但新增 `concept` 枚举与可选 `color` 字段（前向/后向兼容都要注意）**：
  - **向后（旧数据→新代码）兼容**：schema 的 `title`/`schema` 常量与 `required` 未变，只增 `type.enum` 值与可选 `color` 属性（`app/schemas/paper-note.schema.json:34-40`、`:134-137`）；旧 `.md` 直接可读。`color` 仅在非空时写 `color: "#rrggbb"` 双引号行并纳入 `noteHash`，未设 `color` 的旧笔记**不写行、不进 hash，`contentHash` 与文件字节逐字节不变**，不会产生虚假 409 冲突。**无需运行 `tools/migrate-paper-library.mjs` 或任何转换脚本**；`app/paper-schema-migrate.js` 仅在未来迁移旧版文件时识别 `concept` 与透传 `color`。
  - **⚠ 前向兼容提示（旧代码→新数据）**：切片 12 之前的旧代码读到 `type: concept` 笔记会因 `NOTE_TYPES` 枚举未知抛 **422 `note.type 非法`**；读到带非空 `color:` 行的笔记会因旧 front matter 白名单无 `color` 抛 **422 `front matter 含未知字段`**；旧代码 `listNotes` 会跳过这类文件，`GET /integrity` 报 `bad`，`GET /notes/:id`/重锚/导出校验等对这类文件返回 422。**因此一旦写入概念笔记或设置了 `color`，不要直接把代码回滚到切片 12 之前并在同一数据上运行**——按下方回滚步骤先导出/清理/恢复备份。
- **接口与行为变化（升级后预期）**：
  - `POST /api/[agent/]paper-library/papers/:id/notes` 支持 `type:'concept'`（`anchor:null`、`pdfId:null`、`extraAnchors:[]`，PDF 与 URL-only 论文均可建）与可选 `color`（`#rrggbb` 归一为小写）；422 条件与文案：`概念笔记不能带锚点`、`note.pdfId 必须为 null（概念笔记）`、`概念笔记不能带附加锚点`、`note.color 非法`、`note.color 必须是 #rrggbb 格式`。`GET /papers/:id/notes` 与 `GET /notes/:id` 的每条笔记恒带 `color` 字符串（缺省 `""`）。`PATCH /notes/:id` 支持 `color`（`"#rrggbb"` 设置、`""`/`null` 清空回自动色，仍须双 base，旧 base 409，`type` 不可改）。手动 HTTP/界面写入只走 store 数据校验（手动宽松）；概念笔记可作既有五种关系端点（`links.json` 结构不变），软删后进 `dangling`、恢复重现；重锚 plan 对概念笔记输出 `action:"keep"`、`type:"concept"`，commit 后其 `contentHash`/`updatedAt`/`color` 不变、不标 `stale`；URL-only 有概念笔记不阻塞首次上传 PDF；导出/导入 zip 保留 `type`/`color`。详细契约见 `AI-DOC/LXP-AGENT-API.md`「概念笔记、配色、阅读器标记联动与公式划词（切片 12）」。
  - 阅读器前端：每笔记自动分色（12 色，按 `note.id` 确定性、手动色优先）+ 手动换色；PDF 高亮、`.rdr-ball`、标记连线、便利贴卡同色；悬停边缘发光不影响划词；`/reader` 右侧标记按 PDF 视口纵向位置对齐并随滚动/resize 随动、视口外隐藏且不画连线、可视标记带彩色贝塞尔连线；右下「概念」按钮/面板列出概念笔记，点击经既有 `open-canvas` 打开 LXP 画布；单锚点高亮默认全连通（显式 `maxGapRatio` 仍可分离）；划词时自动补全被 Range 漏掉的公式字形（如式 (8) 积分号）。**浏览器需 `Ctrl+F5` 强刷 `/app/` 与 `/reader` 加载新 JS/CSS**。
  - MCP：仍 9 工具；`paper_write_note({type:'concept'})` 不得带 `anchor`/`extraAnchors`（带了 `invalid_params` 零 HTTP），save 走概念宽松预检（NR-01 标题、NR-02 摘要 15–400 字，豁免 NR-04，含公式仍守 NR-05/06），draft 不落盘；`paper_update_note` 支持 `color`；`paper_validate_note` 支持 `type`；`paper_list_notes` 项含 `color`。`NOTE_RULES_VERSION` 仍 `LXP_NOTE_RULES_V1`，`NOTE_RULES_TEXT` 末尾追加概念补充段。旧 ZCode 会话中旧 MCP 子进程会在 schema 阶段拒绝 `type`/`color`（`invalid_params`）。
- **上线四步（与切片 11 合并；需主会话经用户确认后执行，工作流未执行）**：
  1. 备份：`PAPER_LIBRARY_ROOT=<仓库>/paper-library node deploy/backup-lxp-data.mjs`（生成含 `paper-library/` 与逐文件 sha256/bytes 的 `full-*`；失败非 0 且不删旧备份）。
  2. 重启 8081：核对 `pdfjs-dist@6.5.438` 与 Node ≥22.13（切片 11 前提；换机在 `app/` 下 `npm ci`）；重启加载切片 11 `paper-pdf-text.js`/`server.js` 与切片 12 store/schema/reanchor/前端静态文件。**若改过 `.zcode/start-lxp.cmd`（或不确定），必须先连同旧父 `cmd.exe` 一起结束——先杀父 cmd 再杀监听 node，确认 8081 无监听后再启动**（切片 10 父 `cmd` 字节偏移续跑教训）；保留启动脚本里 OpenDesign 两行环境变量注入；不要 `taskkill /F /IM node.exe`。
  3. 由主会话运行 `node tools/install-lxp-mcp.mjs`（可先 `--dry-run`）：同步 `~/.zcode/cli/config.json` 的 `mcp.servers["lxp-paper"]` 与 `~/.zcode/commands/lxp-q.md`（使切片 11 模板修复就位；本片未改模板但改了 MCP 服务文件）；覆盖前自动备份 `config.json.bak-lxp-<时间戳>`，tmp+rename 原子替换，不碰工作区 `.zcode/config.json`。
  4. 用户重开 ZCode 会话（拉起新 MCP 子进程加载 9 工具新 schema/概念预检）并从浏览器 `Ctrl+F5` 强刷 `/app/` 与 `/reader`。
  - 最终状态（2026-12-28）：切片 12 已交付，脚本机器门禁 `node app/tests/run.mjs` exit=0（**Pass 740 / Fail 0**，23 套件，按 `app/tests/run.mjs` 中 `await (await import('./suite-` 实数 23 次）、`check.mjs` exit=0、`check-tids s12`/`all` exit=0（T-127 至 T-310 共 184 个编号各恰好 1 块，`newTWithExactlyOneBlock=184`）；独立复核 2 轮 `clear=true`（遗留 4 条 low 不阻塞）；隔离浏览器验收 `pass=true`（端口 8331/8332，证据 30 文件 / 6,901,606 字节全部晚于代码最大 mtime `2026-12-28T17:14:55.689Z`）。**真实 8081 尚未由工作流重启、真实用户 `~/.zcode` 尚未由工作流替换、未在真实重开会话人工实测概念写入与 `/lxp-q`**，上线状态由主会话上线后补记；详细步骤、自检与排障见 `design/设计实践/lxpsystem/7-验收/切片12-概念笔记标记联动与公式划词/运行.md`。
- **回滚方法（无迁移脚本；先处理概念/带色数据，再回滚代码）**：
  1. **数据处置（回滚前必做）**：由于旧代码读 `type:'concept'` 或非空 `color` 会 422/跳过（见上「前向兼容提示」），在仍运行新代码时二选一：① 导出留档并清理——用 `GET /api/paper-library/papers/<id>/export` 或 `POST /export` 导出含相关论文的 zip 留档；对所有非空 `color` 用 `PATCH /notes/:id {color:"", baseUpdatedAt, baseContentHash}` 清空；把 `type:'concept'` 笔记（含 `_trash` 中）从 `paper-library/` 移出或另存（`DELETE` 仅软删到 `_trash`，旧代码的 `includeDeleted`/完整性检查/恢复仍可能读到）；② 直接用上线第 1 步的 `full-*` 备份经 `node deploy/restore-lxp-data.mjs --from <full-*>` 恢复到升级前（会丢失升级后新数据，慎用）。
  2. **恢复代码**：服务端 `app/paper-library-store.js`、`app/paper-schema-migrate.js`、`app/paper-reanchor.js`、`app/schemas/paper-note.schema.json`；前端 `app/src/paper-note-rules.js`、`app/src/paper-anchor-shape.js`、`app/src/pdf-reader.js`、`app/src/reader-page.js`、`app/src/reader-window.css`、`app/src/paper-library.js`、`app/src/paper-library.css`、`app/src/paper-editor.js`、`app/src/paper-editor-ops.js`，并移除三个新前端模块 `app/src/paper-note-colors.js`、`app/src/paper-margin-layout.js`、`app/src/paper-selection-augment.js`（旧代码不 import，残留无运行影响）；`tools/lxp-paper-mcp.mjs` 恢复旧版；若同时回退切片 11，另按切片 11 回滚说明恢复 `app/paper-pdf-text.js`/`app/server.js`/`tools/lxp-q.command.md` 与 `app/package.json`/`package-lock.json` 并 `app/` 下 `npm ci`；用旧文件副本或 `git show <旧提交>:<路径>` 导出覆盖等**非 `git checkout` 方式**恢复，避免误伤其它未提交改动。测试同步恢复 `app/tests/run.mjs` 与相关测试文件。
  3. **若跑过安装器**：`mcp.servers["lxp-paper"]` 6 键配置不变；`tools/lxp-paper-mcp.mjs` 恢复旧版后重跑一次 `node tools/install-lxp-mcp.mjs`，再按父 `cmd` 规则重启 8081 并让用户重开 ZCode 会话。
  4. **浏览器**：`Ctrl+F5` 强刷 `/app/` 与 `/reader` 丢弃新前端缓存（`/reader` 概念面板/标记连线消失属预期）。

### `_trash` 到期清理

- 接口 `POST /api/paper-library/maintenance/purge-trash`，**默认 `dryRun: true`**，只返回将清除的 `purgedTrashPaths` / `purgedNotes` 与 `summary`，不改磁盘。
- 传 `{"dryRun": false, "olderThanDays": 30}` 才物理删除：整篇论文回收站目录按 `paper.json.deletedAt`（或 mtime）判断到期；软删笔记按自身 front matter `deletedAt`（或 mtime）判断；删除软删笔记时同步移除活跃论文 `links.json` 中指向它的连线与 `layout.json` 中对应便利贴键。
- `_trash/_replaced-pdfs/`（PDF 重锚后旧 PDF）与 `_` / `.` 开头的系统维护目录永不清理；未到期的软删项与活跃 `notes/` 永不触碰。

### 备份与恢复校验

- `deploy/backup-lxp-data.mjs` 在写入 `.partial-full-*` 时额外生成 `manifest.json`（`schema: "lxp-full-backup/1"`，含逐文件 sha256/bytes 与 `paper-library` 文件数），全部复制成功并校验后才改名为 `full-*`；仍保留最近 10 份 `full-*` 且失败备份不删旧好备份。
- `deploy/restore-lxp-data.mjs` 发现 `manifest.json` 会先严格校验文件集合、逐文件 sha256/bytes 与 counts，任一不符非 0 退出且不动 live 数据；无 `manifest.json` 的旧备份打印提示后沿用原有兼容完整性检查。

