# LXP 附件 API（ZCODE 写入 · app 只读）

> 版本：v1 ｜ 2026-11-18（§3.12 文献库随切片 1 实现于 2026-12-23 同步；切片 2 关系/布局重置/本地恢复于 2026-12-24 同步；切片 5 双窗口阅读/实时通道/`/reader` 路由于 2026-12-24 同步；切片 4 迁移/重锚/导出导入/清理/Schema 与事件/搜索联动于 2026-12-25 同步；切片 6 上下文槽/问题槽/`pages-text`/LXP 自有 MCP 与 `/lxp-q` 于 2026-12-26 同步；切片 3 DOI/arXiv 抓取去重/正文搜索与片段/单篇导出 zip 于 2026-12-26 同步；切片 7 附件文献库 `paperId`/`readerUrl` 装饰与 `/api/attachments/:taskId` 于 2026-12-26 同步；切片 8 `extraAnchors`/`summary`、多区域重锚兼容 overrides、MCP 9 工具与 AI 写笔记硬预检、`note_rule_violation`、新 `/lxp-q` 与本地 vendor KaTeX 于 2026-12-26 同步；切片 9 `GET /api/quota` 与 `app/quota-provider.js`、阅读器窗口按论文复用与锚点全连通高亮于 2026-12-27 同步；切片 10 去 Qwen、窗口 `period`/`windowStart`、匀速使用参考线、OpenDesign 套餐额度与 `workspace_unresolved` 于 2026-12-27 同步；切片 11 PDF 页文本换 pdf.js legacy（支持 ObjStm/XRef）、`/pages-text` 422 `invalid_pdf` 具体原因透传与 `/context/current` `pageTextError`、MCP 422 分流 hint 于 2026-12-28 同步；切片 12 概念笔记 `type:"concept"`、可选 `color`、阅读器配色与悬停/标记联动、单锚默认全连通与选区公式补全、MCP 概念写入与 `color` 于 2026-12-28 同步）｜ 服务端：`app/attachments-store.js` + `app/paper-library-store.js` + `app/paper-context-store.js` + `app/quota-provider.js` + `app/server.js` + `app/paper-pdf-text.js` + `tools/lxp-paper-mcp.mjs`
> 定位：**ZCODE 是主要工作者**；Zotero MCP 维护论文，LXP 附件 API 维护“任务 ↔ 论文/交付物”；
> LXP 是任务信息与交付物的存储；app 在任务附件模型下只读展示，文献库（§3.12）app 与 ZCODE 共用读写 API。

---

## 1. 数据在哪

| 内容 | 位置 |
|---|---|
| 任务树 | `DATA_DIR/data.json`（既有，不改 schema） |
| 附件清单（唯一事实源） | `DATA_DIR/attachments.json` |
| 交付物副本 | `DATA_DIR/files/<sha256>/<name>`（内容寻址，不可变） |
| 旧清单备份 | `BACKUP_DIR/attachments-*.json`（按时间分级保留：最近 20 份 / 30 天 / 12 周） |
| 已有大文件/文件夹（可选） | `DELIVERABLES_ROOT` 下，只存相对路径（link 模式） |
| 文献库（路线 A，切片 1） | `PAPER_LIBRARY_ROOT`（缺省仓库顶层 `paper-library/`）：`papers/`、`pdfs/`、`_trash/`、`_quarantine/`、`_audit/`；不进 git |

- `DATA_DIR` 默认 `app/data`，可用环境变量覆盖。
- `DELIVERABLES_ROOT` 不设置时，link 模式返回 400；copy 模式不受影响。
- 旧的 Zotero 附件模型（`kind:paper`）**不复制论文 PDF 进 LXP**，只存 Zotero key + 元数据快照 + 状态。
  路线 A 文献库是另一套模型，见 §3.12：论文 PDF、元数据、笔记、布局由 LXP 自己保存在 `paper-library/`。

---

## 1.5 怎么“知道”有这个 API

三层，按可靠性排序：

1. **工作区指令** `AGENTS.md`（仓库根）：ZCode 每次开会话都会把工作区 `AGENTS.md` 载入上下文，
   里面写了“涉及论文/交付物时走 LXP 附件 API”和最小流程。这是 ZCODE 自动知道的主通道。
2. **服务自描述**：`GET /api/agent` 返回端点清单（切片 9 起清单含 `{ method: 'GET', path: '/api/quota', desc: '本机 Coding Plan 订阅额度快照（READ_TOKEN 可读；密钥不出服务端）' }`，见 §3.13 与 `app/server.js:842`）+ `docs` 路径 + 鉴权说明；`GET /api/agent/health`
   返回版本与数据目录。换台机器、换个人，`curl http://127.0.0.1:8081/api/agent` 就能自己发现。
3. **完整契约**：本文件。字段、状态机、限制以这里为准。

```bash
curl -s http://127.0.0.1:8081/api/agent | head -c 600
```

---

## 2. 鉴权
- 本机回环（`127.0.0.1` / `localhost`）直接可用，不需要令牌——ZCODE 和本机浏览器都走这条。
- 远程/隧道访问：`Authorization: Bearer <TOKEN>`。
- 下载 URL 自带 `exp+sig` 签名（5 分钟），供 `<a>` / PDF 查看器使用，不需要 Bearer。
- 回环免令牌只对「本机页面 / 本机脚本」成立：请求若带了 `Origin` 或 `Sec-Fetch-Site`，来源必须是本机
  （别的网站上的页面让浏览器向 127.0.0.1 发请求 → 401）。curl 与本机脚本不带这些头，不受影响。
- 可选的只读令牌：服务端设了 `READ_TOKEN` 后，`Authorization: Bearer <READ_TOKEN>` 只能调 GET 接口，
  写接口返回 403 `read_only_token`（给只读展示 / 巡检用）。
- 服务器绝对路径隐藏：远程请求（非本机 `localRequest`）与 `READ_TOKEN` 请求（即使来自本机回环）不返回服务器绝对路径：`GET /api/agent/health` 省略 `filesDir` / `deliverablesRoot` / `manifestFile`，`GET /api/notes` 与 `POST /api/agent/notes` 省略 `absPath`；本机普通请求（回环且不带 `READ_TOKEN`、无跨站来源头）仍返回这些字段供 app / 本机 ZCODE 使用（`app/server.js:202-207,464-480,506-511,770-778`；`app/attachments-store.js:661`）。

---

## 3. 接口

### 3.1 找任务

```http
GET /api/agent/tasks?q=E1&limit=50
```

返回 `{tasks:[{id,num,title,code,tree,treeId,active,path,lvl,zone,kind,wlane,leaf}]}`。
`q` 匹配标题 / 数字 id / 标题前缀 code（`P1-W1`、`E1`…）；
**编号精确查**：`C.1.2.1` / `c.1.2.1` / 旧全数字 `3.1.2.1`，只返回那一个节点。

任务树编号规则：**首位字母 = 顶层目标（树）**——第 1 棵=A、第 2 棵=B…（超 26 棵接 AA、AB），
字母段把“哪棵顶层目标”独立出来，不和层级数字混排；后面每级 = 子节点位置（1..n），
严格按树，探索区/执行区/探针各占一级。例：
`发出第一篇论文(第3棵)=C → 了解最新…=C.1 → 探索区=C.1.1 → 探针=C.1.1.1 → 执行区=C.1.2 → E1=C.1.2.1`。
编号是**位置编号**：节点移动/插入后兄弟编号会变，引用时以当前查询为准
（app 的「属性档案」里显示同一个编号，可点一下复制）。

```bash
curl "http://127.0.0.1:8081/api/agent/tasks?q=C.1.2.1"
curl "http://127.0.0.1:8081/api/agent/tasks?q=P2-W1"
```

### 3.2 查某任务的附件

```http
GET /api/attachments?taskId=<id>
GET /api/attachments/<taskId>              # 切片 7：与 ?taskId= 同构（/summary 优先匹配）
GET /api/agent/tasks/<id>/attachments      # 同构
```

返回（切片 7 起出参带只读文献库装饰；三路由同构）：

```json
{
  "taskId": 1794966334134000,
  "papers": [{ "id": "...", "zoteroKey": "A2YKYVJ7", "title": "...", "authors": "...",
               "year": 2025, "venue": "Sensors", "doi": "10.3390/...", "status": "unread",
               "zoteroOpen": "zotero://select/library/items/A2YKYVJ7", "note": "...",
               "paperId": "p_4be4dee2-8da3-455d-a4ed-35e7f6bf0ac6",
               "readerUrl": "/reader?paper=p_4be4dee2-8da3-455d-a4ed-35e7f6bf0ac6" }],
  "files":  [{ "id": "...", "storage": "copy", "name": "E1-matrix.csv", "size": 94,
               "mime": "text/csv", "sha256": "...", "downloadUrl": "/api/files/...?exp=...&sig=...",
               "note": "...", "paperId": null, "readerUrl": null }],
  "links":  [],
  "counts": { "papers": 1, "files": 1, "links": 0 },
  "version": 10
}
```

- `papers[i].paperId`：匹配到的活跃文献库论文 id（`p_...`），未匹配为 `null`；`readerUrl`：仅当匹配论文**存在且 `pdf` 非空、`pdfStatus === 'ready'`、未软删（`deletedAt == null` 且非 `deleted:true`）** 时为 `"/reader?paper=" + encodeURIComponent(paper.id)`，否则 `null`。
- `files[i]`：恒带 `readerUrl` 键（字符串或 `null`）；仅当是 PDF（`mime` 主类型 `application/pdf` 或文件名以 `.pdf` 结尾、且非目录）且 `sha256`（或纯 hex `fileId`）匹配某活跃 ready 论文 `pdf.id`（`sha256:<hex>`）时，同时给非空 `paperId` 与 `readerUrl`；非 PDF/目录/未命中不写 `paperId`（`readerUrl:null`）。
- `links[i]`：恒带 `readerUrl` 键，`url` 不变。链接路径为 `/api/[agent/]paper-library/pdfs/<pdfId>`（相对路径或任意主机的绝对地址均可）且 `<pdfId>` 命中某活跃 ready 论文的 `pdf.id` 时，同时给 `paperId` 与 `readerUrl`；其余链接 `readerUrl:null`。这样 ZCODE 过去以「文献库 PDF 文件流地址」挂的链接型附件，在任务详情里点击也会进 LXP 阅读器而不是浏览器自带的 PDF 查看器（2026-12-27 上线后补）。
- **匹配优先级**：① 附件显式 `paperId`（合法且在活跃论文索引中）；② `zoteroKey` 非空且论文 `sourceId === "zotero:" + zoteroKey`；③ 规范化 DOI 相等（去 `https://doi.org/`、`doi:`/`DOI:` 前缀、小写、去首尾空白）。
- **只读装饰**：不修改 `attachments.json`、不改原 `zoteroKey`/`zoteroOpen`/`downloadUrl`/`doi`/`title` 等字段；文献库索引缓存 TTL 5000ms（键为库根，`papers/*/paper.json` 指纹变化立即失效）；`paper-library/` 根缺失、扫描/解析异常时 HTTP 仍 200 返回未装饰记录（`paperId:null`/`readerUrl:null`），不 500、不进 safe。
- **前端打开规则**：匹配 LXP 文献库且 `readerUrl` 为合法 `/reader?paper=` 时（检视栏属性档案与附件弹窗）统一显示「在 LXP 阅读器中打开」并以 `target="_blank" rel="noopener"` 打开阅读器；否则回退 `zoteroOpen`（文案「在 Zotero 中打开」）或文件 `downloadUrl`（「下载」）；无可用链接显示纯文本不渲染死链。`/reader` 页面选择「＋ 用这段建笔记」或「提问」的手势不会打开画布以外的新窗口；`notes` 中的旧 `/reader?` 链接允许安全渲染。**切片 9 起的前端窗口行为（不改接口字段）**：`<a>` 元素 `href` 以 `/reader?paper=` 或 `/reader/?paper=` 开头的链接，普通左键点击（无 Ctrl/Meta/Shift/Alt、`button===0`、非 `defaultPrevented`）会被 `app/src/reader-window.js` 的 `installReaderLinkDelegation`（在 `app/src/main.js:176` 安装一次）捕获并调用 `openReaderWindow` 按论文复用命名窗口 `lxp-reader-<paperId>`；仅当该复用函数返回非 null 句柄时才 `preventDefault`，被拦截/返回 null 时不阻止浏览器默认导航。修饰键点击与中键点击保持浏览器原生行为（因此元素上的 `target="_blank" rel="noopener"` 属性仍保留作为回退）。

### 3.3 挂论文（先由 Zotero MCP 加/查到条目）

```http
POST /api/agent/attachments
Content-Type: application/json
```

```json
{
  "taskId": 1794966334134014,
  "kind": "paper",
  "zoteroKey": "2YRAZLW6",
  "title": "A Review of Microwave Thermography NDT and Evaluation",
  "authors": "Zhang, Hong; Yang, Ruizhen; ...",
  "year": 2017,
  "venue": "Sensors",
  "doi": "10.3390/s17051123",
  "url": "https://doi.org/10.3390/s17051123",
  "attachmentKey": null,
  "status": "unread",
  "note": "P1 方法综述",
  "paperId": "p_4be4dee2-8da3-455d-a4ed-35e7f6bf0ac6"
}
```

- `status`: `unread | reading | read | skipped`。
- 同一 `taskId + zoteroKey` 重复 POST 会更新字段，不会重复成两条。
- `attachmentKey` 有值时 `zoteroOpen` 变成 `zotero://open-pdf/...`。
- `paperId`（可选，切片 7）：须匹配 `/^p_[A-Za-z0-9-]+$/`；非空非法值返回 400 `{error:"非法 paperId"}` 且不落库；合法则持久化到记录；按 `taskId + zoteroKey` 去重命中已有项时，带合法 `paperId` 会补写，不带不会清除已有值。响应 `attachment` 为落库后的记录；读取附件列表（§3.2）时才附装饰字段 `readerUrl`。

### 3.4 写交付物（copy 上传，一步落库）

```http
POST /api/agent/files?taskId=<id>&name=<文件名>&note=<备注>
Content-Type: application/octet-stream
<raw body>
```

```bash
curl -X POST "http://127.0.0.1:8081/api/agent/files?taskId=1794966334134014&name=E1-matrix.csv&note=模态矩阵" \
  -H "Content-Type: text/csv" \
  --data-binary @E1-matrix.csv
```

返回 `{ok:true, attachment:{... downloadUrl ...}}`。
服务端计算 `sha256`、按内容寻址落盘、去重；同一任务同一文件不会重复挂。
切片 7 起：上传的交付物若为 PDF 且内容 `sha256`（或 `fileId`）命中某篇活跃 ready 论文 `pdf.id`，后续§3.2 附件查询会为该文件记录附上 `paperId` 与 `readerUrl=/reader?paper=<id>`（只读装饰，不写回 `attachments.json`）；非 PDF/目录/未命中不匹配。

### 3.5 挂已有文件/文件夹（link 模式，可选）

```json
{
  "taskId": 1794966334134014,
  "kind": "file",
  "storage": "link",
  "path": "project/report.md",
  "note": "已有报告（不复制）"
}
```

- `path` 相对 `DELIVERABLES_ROOT`，服务端做 `realpath` 校验，不能越出根目录。
- 文件夹只记录路径（`isDir:true`，无 `downloadUrl`）；文件可签名下载。
- 没有设置 `DELIVERABLES_ROOT` 时返回 400。

### 3.6 挂外部链接

```json
{ "taskId": 1794966334134014, "kind": "link", "url": "https://...", "title": "...", "note": "..." }
```

### 3.7 修改 / 解除

```http
PATCH  /api/agent/attachments/<attachmentId>   {"taskId":..., "status":"read", "note":"..."}
DELETE /api/agent/attachments/<attachmentId>?taskId=...
```

- `PATCH` 论文可改 `status/note/title`；文件/链接可改 `note`（文件 `title` 不改）。
- 切片 7 起 `PATCH` 支持可选 `paperId`（同 §3.3 校验）：合法 `p_...` 写入命中的附件记录，`null` 清除，`undefined`/未传不改，非法非空 400 且不破坏其它字段。
- `DELETE` 是**软删**：清单移除，文件保留；不会删除 Zotero 条目，也不会删除 copy 文件。

### 3.8 汇总（app 角标）

```http
GET /api/attachments/summary
```

返回 `{tasks:{"<id>":{papers,files,links}}, version, updatedAt}`。

### 3.9 健康检查

```http
GET /api/agent/health
```

返回 `{ok, version, manifestError}`；本机普通请求额外返回 `{filesDir, deliverablesRoot, manifestFile}`，远程请求或 `READ_TOKEN` 请求（含本机带 `READ_TOKEN`）省略这三个路径字段（见 §2；`app/server.js:464-480`）。

- `attachments.json` 读不出来（不是合法 JSON / 结构不符）时进入**故障态**：`ok:false`，`manifestError`
  给出原因。故障态期间所有写接口返回 **503**，读接口也返回 503（不会把"读不出来"伪装成"没有附件"）。
- 原始字节另存为 `DATA_DIR/backup/attachments-CORRUPT-<内容哈希>.json`（不参与滚动清理）。
- 修复或从备份恢复 `attachments.json` 后**不需要重启**：下一次写入前会重读，读通即恢复服务。
- `data.json` 读不出来时任务查询同样返回 503。

```bash
curl -s http://127.0.0.1:8081/api/agent/health        # ok 应为 true
```

不带鉴权的 `GET /api/health`（容器健康检查用）返回 `{ok, time, dataDirWritable, manifestReadable}`：
数据目录不可写或附件清单不可读时 `ok:false`；状态码始终 200（这两种故障都不该靠重启容器解决），且不含任何路径信息。

### 3.10 签名下载

```http
GET /api/files/<attachmentId>?exp=<ms>&sig=<hmac>
```

- 签名由 `GET /api/attachments` 的 `downloadUrl` 生成，5 分钟有效。
- PDF/图片/text 为 `inline`，其他为 `attachment`。
- 支持 Range（大文件/视频）。

### 3.11 任务笔记（固定路径，2026-12-07）

```json
POST /api/agent/notes
{ "taskId": 1794966334134014 }
```

- 服务端按 `<DELIVERABLES_ROOT>/notes/<taskId>.md` **独占创建**（`wx`，已有文件不覆盖），
  写入模板头（标题 / 编号 / 任务 id / 创建日期），并自动登记一条 `storage:"link"` 的附件记录。
- **幂等**：文件已在 → `created:false`；附件记录已在 → 复用；正文永远不被模板覆盖。
- 返回 `{ok, created, attachment, relPath, absPath}`；其中 `absPath` 仅本机普通请求返回，远程请求或 `READ_TOKEN` 请求省略（用 `relPath`）。`absPath` 是给本机 ZCODE 直接写正文的路径；
  写入建议“同目录临时文件 + rename”原子替换，避免 app 读到半个文件（`app/server.js:1626-1634`）。
- 路径由服务端分配，**不要自己拼**；编号/标题只写进文件头，文件名用稳定的任务 id（编号会随树移动变化）。
- 读取（app 检视栏 / 笔记查看器）：`GET /api/notes?taskId=<id>` → `{text, relPath, size, mtime, ...}`；本机普通请求额外含 `absPath`，远程请求或 `READ_TOKEN` 请求省略 `absPath`（`app/server.js:787-792`、`app/attachments-store.js:661`）；
  没有笔记返回 404。笔记上限 512KB。`absPath` 供本机 app 展示/复制笔记路径（不用前端拼路径）。
- 未配置 `DELIVERABLES_ROOT`：`POST /api/agent/notes` → 400；`GET /api/notes`（app 读取）→ 404（读取路径解析失败按无笔记处理）。`POST /api/agent/notes` 时 `notes/` 逃出根目录（符号链接）→ 400。

### 3.12 文献库（路线 A，2026-12-22 起步；切片 1–6 已交付，切片 7/8 验收事实已回填、交付状态待主脚本确认）

LXP 自建论文库；Zotero 仅做一次性迁移。存储根为仓库顶层 `paper-library/`
（`PAPER_LIBRARY_ROOT` 可覆盖），不进 git。文件结构：
`papers/<paperId>/{paper.json,notes/<noteId>.md,layout.json,links.json}`、
`pdfs/<hex>.pdf`、`pdfs/<hex>.pages.json`（派生页缓存；`<hex>` 为 `pdfId` 去掉 `sha256:` 前缀）、`_trash/`、`_quarantine/`、`_audit/`。
切片 1 已实现论文/PDF/笔记/布局/搜索/完整性检查（`app/paper-library-store.js`）、
最小文献库 UI 与 PDF 阅读器（`app/src/paper-library.js`、`app/src/pdf-reader.js`）；
切片 2（2026-12-24 交付）新增关系文件 `links.json`、关系与布局重置路由、布局范围校验、关系连线 UI、画布缩放/平移/贴齐、编辑器完整版（工具栏/分栏/放大/冲突对比/改标签/改锚点）、旋转页文本选区修复与浏览器本地恢复（`app/src/paper-links-save.js`、`paper-link-model.js`、`paper-links-ui.js`、`paper-local-recovery.js`、`paper-canvas-math.js`、`paper-editor.js`、`paper-editor-ops.js`、`paper-layout-save.js`、`pdf-reader.js`），验收记录见 `design/设计实践/lxpsystem/7-验收/切片2-便利贴画布与关系/验收记录.md`。
切片 5（2026-12-24 交付）新增独立阅读器页静态窄路由 `GET /reader` 与 `/reader/`（`app/reader.html`，沿用全站 CSP）、实时通道 `app/src/paper-live-channel.js`、阅读器页控制器 `app/src/reader-page.js`、`canvas-remote` 画布模式与常驻桥接 `installReaderBridge`、`openReaderWindow` 入口切换（详见下「双窗口阅读与画布联动（切片 5）」），验收记录见 `design/设计实践/lxpsystem/7-验收/切片5-双窗口阅读与画布联动/验收记录.md`。
切片 3（2026-12-26 交付）新增 DOI/arXiv 解析抓取去重 `GET /fetch-metadata`、`POST /fetch`（可选 arXiv PDF 补传）、正文搜索索引与 `GET /search` 的 `scope/matchedIn/snippets`、`POST /search/reindex`、单篇导出 `GET /papers/:id/export` 与文献库添加行/片段渲染/导出前端（详见下「文献管理增强（切片 3）」），验收记录见 `design/设计实践/lxpsystem/7-验收/切片3-文献管理增强/验收记录.md`。
切片 4（2026-12-25 交付）新增 Zotero 只读迁移、重锚两步、批量导出/导入、`_trash` 到期清理、`GET /events` SSE、`GET /search` 的 `scope/snippets` 与 `POST /search/reindex`，以及 `paper-note` 可选 `stale`/`staleReason` 字段（详见下「迁移与长期运行（切片 4）」），验收记录见 `design/设计实践/lxpsystem/7-验收/切片4-迁移与长期运行/验收记录.md`。
切片 6（2026-12-26 交付）新增阅读上下文内存槽/问题槽 `/context/*` 路由、按页读取 `GET /papers/:id/pages-text`、阅读器提问 UI、LXP 自有 MCP 服务器 `tools/lxp-paper-mcp.mjs`（初版 7 工具；切片 8 起为 **9 工具**）与用户级安装器/`/lxp-q` 命令（详见下「AI 协作笔记与提问（切片 6）」与「多区域锚点、笔记规范与公式排版（切片 8）」），验收记录见 `design/设计实践/lxpsystem/7-验收/切片6-AI协作笔记与提问/验收记录.md`。
切片 7（2026-12-27 已交付）新增任务附件文献库匹配装饰 `paperId`/`readerUrl`（只读派生，不改附件存储 schema）、`addPaper`/`patchAttachment` 可选 `paperId`、查询路由 `GET /api/attachments/:taskId`（返回任务附件装饰结果，形态同 `GET /api/attachments?taskId=` 的 `/summary` 优先匹配口径），以及阅读器 `Ctrl/Meta+wheel` 本实例独立缩放与多 rect/公式锚点单联通轮廓高亮（前端行为，不新增文献库写路由）。
切片 8（2026-12-27 已交付）在 `paper-note/1` 上向后兼容增加可选 front matter `extraAnchors`（0–12 项附加区域）与 `summary`（≤400 字摘要），扩展重锚 `extraPlans`/`extraAnchorPlans` 与 `overrides` 子锚格式、`extraCounts` 指纹校验、搜索纳入附加锚点 `quote`；MCP 从 7 工具扩为 **9 工具**（新增 `paper_get_note_rules`、`paper_validate_note`）并对 AI 写/改启用 NR-01..NR-07 本地硬预检（失败 `note_rule_violation` 零 HTTP），升级 `/lxp-q` 命令模板为双轨式号与「说了再存」流程；前端本地 vendor KaTeX 0.16.25 同源编译公式与表格/摘要排版（详见下「多区域锚点、笔记规范与公式排版（切片 8）」），验收记录见 `design/设计实践/lxpsystem/7-验收/切片8-多区域锚点与笔记规范排版/验收记录.md`。
切片 12（2026-12-28 已交付，终检 Pass 740 / Fail 0）在 `paper-note/1` 上向后兼容增加 `type:"concept"`（`anchor:null`、`pdfId:null`、`extraAnchors:[]`，PDF 与 URL-only 论文均可建；不画高亮、不进 `/reader` 右侧 `.rdr-ball`、不参重锚、可连既有五种关系；URL-only 有概念笔记不阻塞首次上传 PDF）与可选 `color`（`#rrggbb`；仅非空落盘 `color: "#rrggbb"` 并入 `noteHash`，旧笔记 `contentHash` 逐字节不变）；`/reader` 新增笔记配色、悬停边缘高亮（不影响划词）、右侧标记对齐随动/视口外隐藏/连线与概念面板（只读，点击只发既有 `open-canvas`），单锚点默认全连通（显式 `maxGapRatio` 仍可分离），选区公式积分号经 `augmentSelectionRects` 补全；MCP 仍 9 工具但 `paper_write_note`/`paper_update_note`/`paper_validate_note`/`paper_list_notes` 支持概念与 `color`（详见下「概念笔记、配色、阅读器标记联动与公式划词（切片 12）」），验收记录见 `design/设计实践/lxpsystem/7-验收/切片12-概念笔记标记联动与公式划词/验收记录.md`。

两套前缀共用同一套存储与路由，均走 `auth`（本机回环免令牌，远程 `Authorization: Bearer <TOKEN>`；
`READ_TOKEN` 只能 GET）：

- `/api/paper-library/*`：app / 本机脚本，写操作审计 `actor:"user"`；
- `/api/agent/paper-library/*`：ZCODE，写操作审计 `actor:"zcode"`。

#### 端点

下表路径省略前缀 `{prefix}`；`{prefix}` 可以是 `/api/paper-library` 或 `/api/agent/paper-library`：

| 方法 | 路径 | 用途 |
|---|---|---|
| GET | `/papers?q=&status=&pdfStatus=&tag=&limit=&cursor=` | 列表/搜索（分页）；返回 `{papers,total,count,nextCursor?}`；`q` 匹配标题/作者/年份/venue/DOI/URL/摘要/标签；默认 `limit=100`，最大 500；下一页传 `cursor=上一页.nextCursor`；非法 `limit`/`cursor` 400；按 `updatedAt` 倒序；软删论文不返回 |
| POST | `/papers` | 创建论文 `{title,authors?,year?,venue?,doi?,url?,abstract?,tags?,status?,source?,sourceId?}`；`title` 为空且带 `doi` 时抓 Crossref（格式非法 400 / 未找到 404 / 抓取失败 502 / 超时 504；成功后 `source:"doi"`）；返回 201 `{paper}` |
| GET | `/papers/:id` | 返回 `{paper, notes, layout, layoutCorrupt, links, linksUpdatedAt, linksCorrupt, danglingLinkIds}`；`notes` 默认不含软删；无 `layout.json` 时回退默认布局（`updatedAt` 1970）且 `layoutCorrupt:false`，仅文件存在但解析/校验失败时才带 `layoutCorrupt:true`；`linksCorrupt:true` 表示 `links.json` 损坏（`links:[]`）；`danglingLinkIds` 为悬空连线 id（`app/server.js:560-576`）；论文已删/不存在 404 |
| PATCH | `/papers/:id` | 更新元数据 `title/authors/year/venue/doi/url/abstract/tags/status`，必须带 `baseUpdatedAt`（或 `updatedAt`）；返回 `{paper}` |
| DELETE | `/papers/:id` | 软删论文，必须带 `baseUpdatedAt`（或 `updatedAt`）；整目录移入 `_trash/<paperId>`（已有单条软删笔记保留）；返回 `{paper}`（`deleted:true`） |
| POST | `/papers/:id/restore` | 从 `_trash/<paperId>` 恢复软删论文，无需 base；`updatedAt` 更新并写 `restore` 审计；返回 200 `{paper}`（`deleted:false`）；id 非法/越界 400/403；论文仍存在 409 `code:"paper_exists"`；不在 `_trash` 404；`paper.json` 非法 422。先前单条软删的笔记仍在 `_trash/<paperId>/`，恢复论文后可继续 `POST /notes/:id/restore` |
| POST | `/papers/:id/pdf?filename=` | raw 上传 PDF（≤100MB）；返回 201 `{pdf, paper}`；`filename` 可选且不写入元数据；见下 PDF 规则 |
| DELETE | `/papers/:id/pdf` | 移除 PDF 引用，JSON body 需带 `baseUpdatedAt`；仅在没有笔记（含 `_trash`）时允许；返回 `{paper}`（`pdfStatus:"none"`）；`pdfs/` 内容文件保留不删 |
| GET | `/pdfs/:pdfId` | PDF 流（`:pdfId` 为 URL 编码的 `sha256:<hex>`）；支持单段 Range；返回 `application/pdf`、`Accept-Ranges: bytes`、`Cache-Control: no-store`；合法 Range 206 + `Content-Range`，不可满足 416 |
| GET/POST | `/papers/:id/notes` | 列表 `{notes}`（可加 `?includeDeleted=1`/`true` 同时返回 `_trash/<paperId>` 中软删笔记；每条恒带 `color` 字符串，切片 12 起）；新建笔记 201 `{note}`（切片 12 起 body 支持 `type:'concept'` 与可选 `color`，见下「概念笔记、配色、阅读器标记联动与公式划词（切片 12）」） |
| GET/PATCH/DELETE | `/notes/:id` | 读/改/软删笔记；`PATCH` body `{body?,anchor?,tags?,stale?,staleReason?,summary?,extraAnchors?,color?}`（切片 8 起支持 `summary`/`extraAnchors`，传 `null` 分别清空为 `''`/`[]`；切片 12 起支持 `color`，`"#rrggbb"` 设置、`""`/`null` 清空回自动色；仍须双 base）；`DELETE` 移到 `_trash/<paperId>/<noteId>.md` |
| POST | `/notes/:id/restore` | 恢复软删笔记；id 非法/越界 400/403；找不到 404；所属论文已删时 409 `code:"paper_deleted"`（先恢复论文）；活笔记已存在 409（无 code）；笔记文件非法 422；返回 `{note}` |
| GET/PUT | `/papers/:id/layout` | 便利贴布局（每篇论文一份）；`GET` 返回 `{layout, corrupt}`；`PUT` 见布局规则（带范围校验 422 `layout_out_of_range`/`layout_too_many_notes`、损坏 422 `layout_corrupt`、首写 base 须匹配默认 1970）（`app/server.js:709-718`） |
| POST | `/papers/:id/layout/reset` | 布局损坏后隔离并重置：body `{confirm:true}`（缺 400 `confirm_required`）；文件缺失或未损坏 409 `layout_not_corrupt`；200 `{layout}` 默认布局；坏文件副本进 `_quarantine/<paperId>__layout.json`、审计 `quarantine`（`app/server.js:720-726`，`app/paper-library-store.js:3078-3109`） |
| GET | `/papers/:id/links` | 列关系：200 `{links, updatedAt, dangling, corrupt}`；无文件=空图+基准时间 1970、`corrupt:false`；损坏=空图+1970、`corrupt:true`，不改原文件（`app/server.js:728-731`，`getLinks` `app/paper-library-store.js:3230-3251`） |
| POST | `/papers/:id/links` | 创建关系 `{from,to,type,label?}` → 201 `{link, updatedAt}`；审计 `create` 带 `link` 与前后 hash（`app/server.js:733-736`，`createLink` `app/paper-library-store.js:3301-3387`）；错误码见关系规则 |
| PATCH | `/links/:id` | 改类型或标签 `{type?, label?, baseUpdatedAt}` → 200 `{link, updatedAt}`；缺 base 400 `missing_base_updated_at`；没有要改的字段 400；未知字段/type/label 非法 422；base 不符 409 `updated_at_mismatch` + `serverVersion.updatedAt`；404；损坏文件 422 `links_corrupt`；审计 `update`（`app/server.js:738-741`，`updateLink :3389-3456`） |
| DELETE | `/links/:id` | 删除关系 `{baseUpdatedAt}` → 200 `{deleted:true, link, updatedAt}`；缺 base 400；409 同 PATCH；404；损坏文件 422 `links_corrupt`；审计 `delete`（`app/server.js:743-746`，`deleteLink :3458-3489`） |
| POST | `/papers/:id/links/reset` | 关系文件损坏后隔离并重置：`{confirm:true}`（缺 400 `confirm_required`）；文件缺失或未损坏 409 `links_not_corrupt`；200 `{links:[], updatedAt}`；坏文件副本进 `_quarantine/<paperId>__links.json`、审计 `quarantine`（`app/server.js:748-754`，`resetLinks :3491-3512`） |
| GET | `/search?q=&scope=` | 搜索（过滤字段同 `/papers` 的 `q/status/pdfStatus/tag`，不分页），返回 `{papers,total}`；`q` 非空时每项追加 `matchedIn`（`title/abstract/tag/author/doi/venue/note` 子集）与 `snippets`（≤3 段、每段 ≤160 字符纯文本，正文片段带 `noteId`）；`scope` 取 `all`（默认）/`meta`/`note`（其他 422 `invalid_scope`）；`tag` 支持重复参数或逗号分隔多标签 AND；空 `q` 走原 `searchPapers` 行为且不附 `matchedIn`/`snippets`；`POST /search/reindex` 重建内存索引返回 `{ok,indexedPapers,indexedNotes,errors,durationMs}`（`app/server.js:1487-1529`、`:1531-1535`） |
| GET | `/integrity` | 完整性检查，返回 `{papers,notes,layouts,links,orphans,bad,quarantined,danglingLinks,at}`；`danglingLinks` 每项 `{paper,link,missing[]}`；坏文件（含 `what:"links"/"layout"`）复制到 `_quarantine/` 并记录审计，不改原文件；`READ_TOKEN`/通用安全状态只报告不写隔离/审计（`app/paper-library-store.js:3541-3639`，`app/server.js:762-765`） |
| GET | `/safe` | 读通用安全状态（X-18）：返回 `{safe,state,code?,reason?,context?,at?}` |
| POST | `/safe/reset` | 人工确认复位安全状态（X-18）：body 必须 `{confirm:true}`（否则 400 `confirm_required`）；返回 `{ok:true,safe:false,state:"ready"}`，不自动重放失败写入 |

通用安全状态（X-18）：未捕获异常（未带 `status` 的错误，包含 store 的 `safeWrite` 未包装异常与 HTTP `apiError` 未包装异常）进入 `safe`；已映射为明确状态码的底层写失败（如 ENOSPC/EACCES 包装的 500）按原错误返回、不自动进入 safe。文献库处于 `safe` 时所有写操作返回 503 `code:"safe_state"`（读仍可用），原文件/草稿/内存布局保留；进程级 `uncaughtException`/`unhandledRejection` 与客户端在文献库/阅读器打开时的未捕获错误都会进入 safe；人工确认复位不自动重放失败操作。客户端安全提示条的「人工确认复位」会先 `POST /api/paper-library/safe/reset`（带 `authHeaders` 与 `{confirm:true}`），服务端返回 `safe:false` 后才清除本地 `safe` 状态与提示条；请求失败时保留本地安全状态与草稿（`app/paper-library-store.js:23,79-129`、`app/server.js:369-392,522-531`、`app/src/paper-library.js:63-67,129-181,203-248`）。

列表分页（`GET /papers`）：文献库 UI 每次请求带 `limit=100`，显示 `total` 与是否还有更多；返回 `nextCursor` 时显示「加载更多」，点击后用同一筛选条件加 `cursor` 拉下一页并追加（按 `id` 去重），超过 100 篇也能继续加载看全；切换搜索/筛选或关闭重开文献库时重置为第一页（`app/src/paper-library.js`）。

#### 论文/笔记字段与规则

- `paper` 响应字段：`schema,id,title,authors,year,venue,doi,url,abstract,tags,status,pdfStatus,pdf,source,sourceId,createdAt,updatedAt,deleted`（不返回 `deletedAt`）；`status` 为 `unread|reading|read|skipped`；`pdfStatus` 为 `none|pending|ready|failed`（当前上传成功直接 `ready`）；`pdf` 为 `{id:"sha256:<hex>",size,pages,addedAt}` 或 `null`。`url` 非空时只允许 `http(s)://`，否则 422。
- 一条笔记一个 `.md`，front matter 白名单 16 键 `schema,id,paper,pdfId,type,anchor,extraAnchors,summary,color,tags,contextTaskId,createdAt,updatedAt,deletedAt,stale,staleReason`（`app/paper-library-store.js:28-32`，切片 12 新增 `color`）；未知字段 422；`stale` 为可选布尔、`staleReason` 为可选字符串 ≤200 字符，`extraAnchors` 与 `summary` 为切片 8 新增可选字段、`color` 为切片 12 新增可选字段（`schema` 仍 `paper-note/1`、`required` 未变）；`stale` 非 true、`extraAnchors` 为空数组、`summary` 为空串、`color` 为空串时磁盘省略对应键；非空时随 `.md` 写盘（`extraAnchors` 为**单行 JSON 数组**、`summary` 为单行标量、`color` 写为 `color: "#rrggbb"` 双引号标量，序列化显式转义 `U+2028`/`U+2029`，`app/paper-library-store.js:2611-2626`、`:2645-2654`）；正文写盘 LF，读取兼容 CRLF；单文件 ≤512KB（413 `code:"note_too_large"`）。手写多行 YAML `- page:` 列表不属于受支持的 `extraAnchors` 格式（按非法 front matter 处理）。
- `note` 响应字段：上述 front matter + `body` + `contentHash`；`type` 为 `anchored|paper-summary|concept`（切片 12 新增 `concept`）；`color` 恒为字符串（缺省/旧笔记补 `''`，切片 12 起）；`anchor` 与 `extraAnchors[]` 每项均为 `{page(整数 ≥1),pageLabel?,rects?,quote?,section?,attachmentKey?}`，`rects` 每项 `[x1,y1,x2,y2]` 归一化 0..1、`quote` ≤1000 字符；PDF 论文的 `anchored` 笔记要求 `paper.pdf.pages` 为 ≥1 的整数（未知/非法 → 422），主锚与每个附加锚的 `page ≤ paper.pdf.pages`（422），且 `note.pdfId` 必须等于当前 `paper.pdf.id`（422）；`concept` 笔记恒 `anchor:null`、`pdfId:null`、`extraAnchors:[]`。`GET /papers/:id/notes` 按主锚页、主锚 y、`updatedAt` 排序（无锚 `concept`/`paper-summary` 主锚页按 0）；响应中的 `extraAnchors` 恒为数组（缺省/旧笔记补 `[]`）、`summary` 恒为字符串（缺省/旧笔记补 `''`）、`color` 恒为字符串（缺省/旧笔记补 `''`）。`stale:true` 的笔记视图带 `stale:true` 与 `staleReason`（非 stale 缺省）。
- **多区域与摘要约束（切片 8）**：`extraAnchors` 必须数组且 `≤12` 项（`EXTRA_ANCHORS_MAX=12`，13 项/非数组/子锚结构非法/子锚页越界均 422），`type:'paper-summary'` 与 `type:'concept'` 禁止携带非空 `extraAnchors`（422，概念文案「概念笔记不能带附加锚点」）；子锚之间或与主锚之间「同 `page` 且规范化 `quote`（折叠空白）相同」判重复 → 422（不去重而直接拒绝，`app/paper-library-store.js:2731-2757`）。`summary` 必须为字符串、`trim` 后码点长度 `≤400`（`NOTE_SUMMARY_MAX=400`），非字符串/超长 422，缺省或 `null` 归一为 `''`（`app/paper-library-store.js:35`、`:2761-2767`）。**手动 HTTP/界面写入不强制 ≥15 字摘要或正文结构（手动宽松）**；NR-01..NR-07 结构硬校验只在 MCP 侧执行。
- **概念笔记与 `color` 约束（切片 12，DC12-1）**：`type:'concept'` 必须 `anchor:null`（传非空对象 422「概念笔记不能带锚点」）、`pdfId:null`（传非 null 422「note.pdfId 必须为 null（概念笔记）」）、`extraAnchors:[]`（非空 422「概念笔记不能带附加锚点」）；PDF 论文与 URL-only 论文均可新建。`color` 可选：`null`/`''` → `''`（自动色）；非字符串 422 `note.color 非法`；字符串 `.trim().toLowerCase()` 后须匹配 `/^#[0-9a-f]{6}$/`，否则 422 `note.color 必须是 #rrggbb 格式`（合法大写如 `#7EB6FF` 归一化为 `#7eb6ff`）。`app/paper-schema-migrate.js:342`、`:417` 同步识别 `concept` 与透传 `color`；`app/paper-reanchor.js:278-289`、`:388` 对概念笔记 plan 输出 `keep`、commit 跳过；`notesBlockPdfUpload`（`app/paper-library-store.js:2343-2349`）排除 `concept`，URL-only 有概念笔记不阻塞首次上传 PDF。
- **hash 与旧笔记兼容**：`noteHash` 仅当 `extraAnchors` 非空、`summary` 非空字符串、`color` 非空字符串时才把对应键纳入 canonical 计算（`app/paper-library-store.js:2844-2865`），因此升级前旧 `.md` 重新加载/重存的 `contentHash` 与升级前一致、旧笔记字节不变，无需迁移工具。`PATCH` 传 `extraAnchors:null`/`summary:null` 分别清空为 `[]`/`''`；`PATCH` 传 `color:null`/`color:""` 清空为 `''`；**省略不传则保持原值不变**（`app/paper-library-store.js:2993-3001` 仅在该键 `!== undefined` 时覆盖），store 规范化输出仍带默认空值（`color:""`），序列化时省略空行。
- **D-29 / D-76 兼容**：PDF 论文新增笔记必须有 `anchor`（`type:"anchored"`，无锚点或新增 `paper-summary` → 422）；URL-only 论文可新增 `paper-summary`（`anchor:null`、`pdfId:null`）或 `type:"concept"`；URL-only 论文发 `anchored` → 422。**切片 12 例外（0A D-76）**：有 PDF 的论文也可新建 `type:"concept"` 无锚概念笔记（不画高亮、不进右侧标记、不参重锚、commit 不改其内容与时间戳、可连同篇既有五种关系）。URL-only 时期已有的 `paper-summary` 在论文上传 PDF 后保留可读/可改/可恢复，不要求补锚点，且不阻塞首次上传 PDF；上传后不能再新增无锚点 `paper-summary`/`anchored` 例外（`concept` 仍可新增）。
- `POST /papers/:id/notes` body：`{type?,anchor?,extraAnchors?,summary?,color?,tags?,contextTaskId?,body}`；`type` 默认 PDF 论文 `anchored`、URL-only `paper-summary`，可显式传 `'concept'`；`pdfId` 由服务端按当前 PDF 生成（`concept`/`paper-summary` 强制 `null`），不能由客户端指定；返回 `201 {note}`（含 `extraAnchors`/`summary`/`color`/`contentHash`）。`PATCH /notes/:id` 接受 `body/anchor/tags/stale/staleReason/extraAnchors/summary/color`（仍必须同时带 `baseUpdatedAt` 与 `baseContentHash`），`type/pdfId/paper` 不可改；`PATCH {stale:false}` 清除两键并落盘省略，`PATCH {stale:true}` 设 stale（`staleReason` 缺省用「锚点待人工核对」）；`PATCH {color:""}`/`{color:null}` 清空回自动色；更新成功后发 id-only SSE `note-updated` 并标搜索 dirty。`GET /notes/:id` 只读活笔记（`_trash` 中的返回 404）。搜索索引（`GET /search`）已把全部 `extraAnchors[].quote` 纳入可检索文本（`app/paper-search-index.js:106-113`），概念笔记正文/摘要/标签同样可搜。
- 写冲突采用乐观锁：`PATCH /papers/:id`、`DELETE /papers/:id`、`PUT /layout` 必须带 `baseUpdatedAt`（或 `updatedAt`）；`PATCH /notes/:id` 必须同时带 `baseUpdatedAt`（或 `updatedAt`）与 `baseContentHash`（或 `contentHash`）；`DELETE /notes/:id` 必须带 `baseUpdatedAt`（或 `updatedAt`）。缺 base：400 `code:"missing_base_updated_at"` / `code:"missing_base_content_hash"`；冲突 409 `{error:"conflict", code:"content_hash_mismatch"|"updated_at_mismatch", serverVersion:{updatedAt, contentHash?}}`（`contentHash` 不匹配优先报 `content_hash_mismatch`；布局的 `serverVersion` 只有 `updatedAt`）。

#### PDF 规则与错误码

- 上传校验：`%PDF-` 文件头、`%%EOF`、`startxref`、页面对象/`/Pages`/`/MediaBox`；解析页数并写 `paper.pdf.pages` 与 `pdfs/<hex>.pages.json`。xref 按 PDF 32000-2 §7.5.8.4 从 `startxref` 指定的字节偏移出发，严格跟随 `/Prev` 与 Hybrid-reference 的 `/XRefStm` 链合并条目与 `/Root`（链外尾随 xref 段不生效）；同一节先查经典 xref 表条目，未找到该 id 才查 `/XRefStm` 指出的 XRef 流，再查 `/Prev`；`/XRefStm` 规范写法为字节偏移整数，同时兼容非规范 `N G R` 对象引用；XRef 流与 ObjStm 支持无 Filter、FlateDecode（含 PNG Predictor）、ASCIIHexDecode、ASCII85Decode、RunLengthDecode（`/Filter` 单名或数组）；页树只沿 Catalog → `/Pages` → `/Kids` 递归可达，`/MediaBox` 与 `/Rotate` 沿 `/Parent` 链继承（两者也支持间接引用 `N G R`：直接值、继承值、引用链、数组元素引用、ObjStm 内目标；环/缺失/free/未登记/超深链/类型错误 fail-closed → 422 `code:"invalid_pdf"`）。安全上限：页数 ≤10000；对象流 ≤128 个、单个解压输出 ≤4MB、总输出 ≤16MB；通过 `zlib.inflateSync(..., {maxOutputLength})` 防压缩炸弹。
- `POST /papers/:id/pdf` 错误码：空 body → 400 `{error:"raw body required"}`（仅 HTTP 路由）；论文不存在 → 404；论文已有 PDF → 409 `code:"pdf_exists"`（切片 1 不支持替换，重锚在切片 4）；已有锚点笔记或任何非旧 `paper-summary` 的笔记（含 `_trash`）→ 409 `code:"notes_exist"`；超过 100MB → 413（body-parser `payload_too_large` 或 store `pdf_too_large`）；PDF 损坏/缺字段/超上限 → 422 `code:"invalid_pdf"`（文案不泄露绝对路径或文件内容）。
- `DELETE /papers/:id/pdf`：需 `baseUpdatedAt`（缺 base 400 `code:"missing_base_updated_at"`）；论文不存在 404；没有 PDF → 409；有任意笔记（含 `_trash`）→ 409；成功清空 `pdf` 并将 `pdfStatus` 置为 `none`；不删除 `pdfs/` 中内容寻址文件。
- `GET /pdfs/:pdfId`：`:pdfId` 非 `sha256:<64hex>` → 400；路径越界 → 403；文件不存在 → 404；Range 不可满足 → 416；读盘失败时未发送响应头返回 JSON 404/500，已发送头则销毁流（不崩进程）。
- PDF 阅读器降级为 `iframe` 或“直接打开”前，也用同源 `fetch` 携带鉴权头取 blob 再生成 `blob:` URL（`app/src/pdf-reader.js:96-127`），所以远程 Bearer 访问不会 401。

#### 关系规则与错误码（切片 2）

- 文件：`papers/<paperId>/links.json`，`paper-links/1`，顶层 `{schema,paper,links,updatedAt}` 与条目 `{id,from,to,type,label,createdAt,updatedAt}` 都严格校验、禁止多余字段（`normalizeLinks` `app/paper-library-store.js:3180-3228`；`app/schemas/paper-links.schema.json`）。`type` 五类：`supports`（支持）/`refutes`（反驳）/`extends`（延伸）/`depends`（依赖）/`cites`（引用）；`label` 纯文本、可空串、首尾空白去除、按字符数 ≤200；`id` 由服务端生成为 `l_<uuidv4>`；每篇 ≤2000 条、序列化后 ≤1MB（常量 `:44-48`）。
- 端点：`from`/`to` 须是同一篇论文当前未软删的笔记（`noteIdSets :3135-3171`：`notes/` 下带 `deletedAt` 的笔记与 `_trash/<paperId>` 下笔记都算已删；内容损坏的笔记按文件名仍算端点，避免坏笔记连带把合法 `links.json` 判坏）；`from===to` 不允许；`(from,to,type)` 组合唯一（反向算另一条，允许互指与成环）；跨论文 noteId 一律 `link_endpoint_missing`。
- 写操作：`POST /papers/:id/links` 创建（不带 base，追加一条，201 `{link, updatedAt}`）；`PATCH /links/:id` 改 `type`/`label` 或两者（必须带文件级 `baseUpdatedAt` 或 `updatedAt`）；`DELETE /links/:id` 删除（必须带 `baseUpdatedAt` 或 `updatedAt`，不做软删，会话内可撤销为重新 POST 得新 id）。每次成功写入审计 `create`/`update`/`delete` 带 `paper`、`link`、`actor` 与文件前后 hash（首次创建无 `beforeHash`），`quarantine` 只带 `paper`、`actor`（`audit` `:3641-3663`）；审计写失败只 `console.warn`，不阻塞主写入。
- 读取：`GET /papers/:id/links` 返回 `{links, updatedAt, dangling, corrupt}`；文件不存在返回空图、基准 `updatedAt = 1970-01-01T00:00:00.000Z`、`dangling:[]`、`corrupt:false`；解析/校验/底层读取失败返回空图+1970 基准+`corrupt:true`，原文件字节不动（`getLinks :3230-3251`）；只要文档里出现既不在 active 也不在 deleted 的端点，读取也按损坏处理（`unknownLinkEndpoint :3172-3178`）。`dangling` 是端点已软删但仍存在的连线 id；笔记软删/恢复不改 `links.json`（X-19）。
- **概念笔记端点（切片 12）**：关系端点校验只要求同篇未软删笔记 id（含 `_trash` 判定口径不变），`type:'concept'` 概念笔记可作 `from`/`to`（与同篇 `anchored`/`paper-summary` 同等）；五种类型、`links.json` 结构与校验不变，不新增第六种关系类型；软删概念笔记后该边在 `GET /links` 的 `dangling` 报告且记录保留，恢复后自动重现（T-309 覆盖）。画布 `linksUI` 原本不依赖 `note.anchor`，概念卡可直接作为关系端点。
- 错误码（关系写，均为统一 JSON `{error, code?}`）：
  - 400：缺 `from`/`to`/`type`（创建）；缺要改的 `type`/`label`（更新）；缺 `baseUpdatedAt`/`updatedAt`（`missing_base_updated_at`）；坏 JSON 由 body-parser 返回 400 `invalid_json`。
  - 403/404：鉴权/只读令牌/路径越界/目标不存在（`updateLink`/`deleteLink` 通过 `resolveLink :3253-3299` 跨论文按 id 定位，找不到 404）。
  - 409：`updated_at_mismatch`，响应带 `serverVersion:{updatedAt}`（`assertBase :403-427`）；`safe` 状态统一 503 `safe_state`。
  - 422：`links_corrupt`（文件损坏期间一切写入与按 id 改删都拒绝，不覆盖原文件）、`link_endpoint_missing`（端点不存在/已软删/坏格式/跨论文）、`link_self_loop`、`link_type_invalid`、`link_duplicate`、`link_label_too_long`、`link_limit_exceeded`（≥2000 条或序列化 >1MB）；请求体含未知字段、`label` 非字符串、`id`/时间戳非法等 422（部分无 `code`）。校验顺序见 `createLink :3323-3375`、`updateLink :3396-3446`、`normalizeLinks :3180-3228`。
- 重置：`POST /papers/:id/links/reset` body 必须 `{confirm:true}`，否则 400 `confirm_required`；文件不存在或未损坏（含端点全部有效）409 `links_not_corrupt`；损坏时先把原文件复制进 `_quarantine/<paperId>__links.json`、写 `quarantine` 审计，再原子写回空图 `{schema:"paper-links/1",paper,links:[],updatedAt:"1970-01-01T00:00:00.000Z"}`，返回 200 `{links:[], updatedAt}`（`app/server.js:748-754`，`resetLinks :3491-3512`，`quarantineResetFile :3078-3091`）。关系文件损坏期间不要手工覆盖；从备份恢复或调用重置。
- 完整性：`GET /integrity` 返回新增 `links`（合法关系文件数量）与 `danglingLinks:[{paper,link,missing[]}]`；损坏 `links.json` 进 `bad`（`what:"links"`）并复制进 `_quarantine/`（`integrityCheck :3541-3639`）；`READ_TOKEN` 与通用安全状态只报告不写隔离/审计。

#### 布局与冲突行为

- `PUT /papers/:id/layout` body：`{canvas:{x,y,zoom},notes:{<noteId>:{x,y,w,h,z,open}},baseUpdatedAt}`；校验：`canvas.x/y` 有限数、`canvas.zoom` 0.1–8、每项 `x/y` ∈ [-20000,20000]、`w/h` ∈ [1,200]、`z` ∈ [0,1e9]、`open` 布尔、`noteId` 匹配 `[A-Za-z0-9_-]+`（拒 `__proto__`）、条目 ≤5000、无多余要求（`normalizeLayoutNotes :2966-2997`、`normalizeLayout :2998-3013`；结构/类型不合法或 `notes` 缺失/null/空串/数组、`__proto__` 键 422；`updatedAt` 非合法 ISO 视同损坏，保存 422 `layout_corrupt`）；越界/非法尺寸/非法 zoom 422 `layout_out_of_range`，条目超量 422 `layout_too_many_notes`。缺 `baseUpdatedAt` → 400 `code:"missing_base_updated_at"`；已有 `layout.json` 且 `baseUpdatedAt` 不等于服务端 `updatedAt` → 409 `code:"updated_at_mismatch"`（`serverVersion:{updatedAt}`）；无文件时以默认 `1970-01-01T00:00:00.000Z` 为基准，base 不符（含“未来”时间）同样 409 且不建文件（`assertBase :403-427`，`saveLayout :3029-3076`）；已有 `layout.json` 损坏 → 422 `code:"layout_corrupt"`（不覆盖原文件）。成功 200 `{layout}`，`updatedAt` 由服务端单调生成；审计 `layout` 带前后 hash。
- `GET /papers/:id/layout` 返回 `{layout, corrupt}`；损坏时回默认布局（`updatedAt` 1970）并带 `corrupt:true`（`readLayout :3014-3027`）。`POST /papers/:id/layout/reset` 需 `{confirm:true}`（缺 400 `confirm_required`；文件缺失或未损坏 409 `layout_not_corrupt`）；坏文件先复制进 `_quarantine/<paperId>__layout.json`、审计 `quarantine`，再写默认布局，返回 200 `{layout}`（`resetLayout :3092-3110`，`app/server.js:720-726`）。
- app 自动保存布局防抖 500ms；网络错误/5xx 自动重试最多 3 次（500/1000/2000ms 退避），PUT 超时先读一次服务端布局再决定重试/视为成功/报冲突，409 不自动重试，保留本地布局并提示「布局冲突」，手动「保存布局」确认后用 `serverVersion.updatedAt` 覆盖；关闭阅读器时冲刷待保存布局（`app/src/paper-layout-save.js:17-19,79-111,134-165,190-204,267-292`、`app/src/paper-library.js:2830-2982`，`layoutSaver.close` `:2905-2907`）。
- 笔记 `PATCH` 409 时前端并排显示服务端版本与本地草稿（差异行有标记），提供「用服务端版本」「覆盖保存」「另存为新笔记」三种选择（用服务端版本直接采用服务端正文；覆盖保存基于服务端最新版本重新提交；另存以当前锚点与标签新建一条）（`app/src/paper-editor.js:388-453,672-817`）。
- app 列表/详情/阅读器请求使用请求序号闸门（`listGate`/`sideGate`/`readerGate`、`readerToken`、`libraryToken`、`pdfReaderSeq`）丢弃过期响应，旧响应不会覆盖新状态（`app/src/paper-library.js:48-56,1131-1170,1229-1377,1387-1389,1637-1845`；闸门实现 `app/src/paper-request-gate.js:1-15`）。
- 关闭阅读器后按当前选中论文（`librarySelectedPaperId`）重新拉取文献库侧栏「笔记：N 条」与列表；新建表单/删除会清空选中 id（`app/src/paper-library.js:56,834,1045,1182-1228,1318-1333,2972-2976`）。
- 便利贴编辑器有未保存草稿时，切换/收起/删除/关闭前先确认丢弃（`clearStickyDraftIfConfirmed` 调用编辑器控制器的 `confirmDiscardIfNeeded`）；取消则保留编辑器与草稿，确认后恢复旧卡片正文（`restoreStickyCardBody`），不留下未受编辑器追踪的编辑区（`app/src/paper-library.js:2156-2170`、`app/src/paper-editor.js:327-336`）。

#### 双窗口阅读与画布联动（切片 5，2026-12-24 交付）

- **静态路由与页面约束**：`GET /reader` 与 `/reader/` 由 `app/server.js:238-240` 以窄 `res.sendFile(path.join(__dirname,'reader.html'))` 下发 `app/reader.html`（与全站同 CSP `app/server.js:114-149`；不开 `app/` 根静态目录，`/app/src` 与 `/app/vendor` 既有静态托管不变 `:219-228`；`/api/paper-library/*` 零新增、零修改）。`app/reader.html:7-13` 只有 3 个外置 `<link>` 与 1 个外置 `<script type="module" src="/app/src/reader-page.js">`，无内联脚本、无 `<style>`、无 `style=`、无 `importmap`；`deploy/Dockerfile:46` 在 runtime 阶段复制 `reader.html`。
- **文献库入口打开新窗口阅读器**：有 PDF（`pdfStatus==='ready'`）的论文点标题（`.plb-item`，`app/src/paper-library.js:1117-1125`，调用 `:1123`）、侧栏「打开阅读」`#plbOpen`（`:1290-1293`）、侧栏笔记直达 `.plb-note-item`（`:1311-1316`）改为调用 `openReaderWindow(paperId, focusNoteId)`（`app/src/paper-library.js:2983-2997`）：`window.open('/reader?paper=' + encodeURIComponent(paperId) + (focusNoteId ? '&note=' + encodeURIComponent(focusNoteId) : ''), '_blank')`；被浏览器拦截时只 toast「浏览器拦截了新窗口，请允许本站打开新窗口」，不弹画布、不重试。URL-only 论文（`pdfStatus!=='ready'`）保持原内联行为，不开阅读器窗口。
- **画布入口与关闭**：画布没有单独用户入口（LXP 顶栏无「画布」页签、文献库无开画布按钮，T-98 断言）；只能在阅读器点「＋笔记」（或点纸团/PDF 高亮框）经实时消息 `open-canvas` 请求，LXP 常驻桥接 `installReaderBridge(opts?)`（幂等，`app/src/paper-library.js:3420-3474`；在 `app/src/views.js:12,50-52` 的 `initViews` 起始调用一次）在 LXP 内以 `openReader(paperId, focusNoteId, {mode:'canvas-remote'})` 浮层打开、可点「×」关闭、阅读器窗口保持、再点「笔记」重开并绑定新画布实例（`closeReaderInternal` 发 `canvas-closed`，`app/src/paper-library.js:2830-2862`）。多次 `open-canvas` 同篇合并、另一篇经草稿确认后先关再开（`bridgeHandleOpenCanvas` `:3334-3377`）。
- **`openReader(paperId, focusNoteId, opts)` 的 `opts.mode`**：第三参可选 `{mode?: 'embedded' | 'canvas-remote', rebindReaderId?: string}`（`app/src/paper-library.js:1378-1623`，默认 `'embedded'` 不变，见 `:1379`）。`'canvas-remote'` 时浮层 `className='plr-overlay plr-remote'`、`dataset.mode` 设置、不调用 `renderPdf()`/`createPdfReader` 建本地 pdf.js、`#plrBalls` 移到 `#plrCanvas` 外、显示远端状态条（标题/连接状态/「重新打开阅读器窗口」，`renderRemoteBar` `:1880-1903`）、不画 `#plrArrows` 跨窗曲线、便利贴头部 `#n` 徽标与悬停/点击发 `hover-anchor`/`goto-anchor`（`bindSticky` `:2314-2466`、`locateNote` `:2640-2652`）、新展开便利贴默认 10×6 格（`stickyDefaults` `:2056-2059`）、实时焦点只标脏不排防抖保存（`markLiveFocusLayoutDirty` `:2786-2792`）、关闭或手动保存时冲刷布局。只读状态接口 `getReaderMode()`/`getRemoteState()`（`:3486-3502`）。
- **实时通道与只读边界**：`app/src/paper-live-channel.js`（频道 `lxp-paper-live-v1`、11 种白名单消息、`computeNoteOrder` `:111-154`、`validateLiveMessage` `:155-240`、`createLiveChannel` `:241-519`；BroadcastChannel 优先 + `lxp.plr.live.` 前缀临时键 `storage` 事件兜底，模块内零 fetch；64KB 上限在 `send` `:352-395` 与 `deliver` `:396-423` 闸门执行）。阅读器控制器 `app/src/reader-page.js`（`createReaderPageController` `:110-1222`）只经 `apiGet`（`:190-215`）发 GET（`GET /papers/:id`、`GET /papers/:id/notes`、`GET /pdfs/:pdfId`），不写服务端、不 import `paper-library.js`、不写 localStorage（`readerHeaders` 只读 `lxp_token` 与 `sync.js getToken()` 同键 `:35-44`），pathname 为 `/reader` 或 `/reader/` 时自动启动（`:1224-1235`）；断连/通道不可用时双方各自本地模式，画布仍正常经服务端 API 编辑保存，不进入通用安全状态（X-20）；`/safe` 规则不变。
- **本地存储与具名豁免**：`app/tests/check.mjs:57-61`「存储单拥有者」追加两条具名豁免：`paper-live-channel.js` 只读写 `lxp.plr.live.` 前缀临时键（写后即删）、`reader-page.js` 只读 `lxp_token`；阅读器/通道模块不调用 `/safe` 接口、不写文件（X-20 不进通用安全状态）。

#### 浏览器本地恢复与待存连线队列（切片 2，app 侧行为）

- **本地键**：只由 `app/src/paper-local-recovery.js` 读写 localStorage（`app/tests/check.mjs`「存储单拥有者」具名豁免，0A D-41）：`lxp.plr.recover.<paperId>`（本会话快照：布局快照、队列未完成笔 `unsavedLinks`、本会话已接手的改删清单 `manualLinks`）、`lxp.plr.recover.pending.<paperId>`（待处理快照队列，数组从旧到新，旧单对象格式读入时自动包成 `[snapshot]`）、`lxp.plr.draft.<paperId>.<noteId>`（编辑草稿）。快照/草稿节流 1s、单篇合计 ≤1MB、草稿保留 7 天；localStorage 不可用或配额满时降级为仅内存并只提示一次，不抛异常、不进 safe（`app/src/paper-local-recovery.js:16-20,52-54,129-160,196-407`）。
- **两代快照与恢复（D-44/D-45）**：打开阅读器加载完布局与关系后，本会话快照若残留则整份追加到待处理队列末尾并删除本会话键；本会话期间只写本会话键，内容恒等于「当前布局快照 + 队列未完成笔 + 本会话清单」；横幅只看待处理队列队首（显示写入时间、新建与待处理改删条数、是否有后续代）；「恢复」取队首应用：布局覆盖当前并标待保存、新建同步并入队列、队首清单并入本会话清单，保存布局以当前服务端 `updatedAt` 为基准；**先写后删**：`commitRestore(paperId, snapshot)` 配额按「去掉队首后的队列 + 新本会话快照 + 草稿」计算（不重复计队首与旧本会话键），装不下时不改任何键、只提示一次超限并返回 false（队首保留、界面照常应用并提示「恢复内容已应用，但本地恢复快照写不下；保存成功之前请不要刷新页面」），成功时先写本会话快照再更新/删除待处理队列（`app/src/paper-local-recovery.js:237-320`；`app/src/paper-library.js:724-787`）。「丢弃」只移除队首，当前布局、队列、本会话清单不动。布局损坏期间不因布局改动写恢复快照。
- **待存连线队列（D-43）**：`app/src/paper-links-save.js` 只有一个队列与六种状态（queued/inflight/uncertain/conflict/paused/完成移出）；每笔保存 `kind/ref/request/before/attempts/state/waitsFor`；改/删发出前做发送前检查（目标不存在则作废并提示「连线已被删除」；与 `before` 不同转 conflict 不发；相同才带最新 base 发）；409 重读关系并重做发送前检查（自动重发最多 1 次）；重试上限 3 次、退避 500/1000/2000ms（初始发送 + 3 次重试 = 最多发 4 次），到上限转 paused 等用户重试；超时/无状态码/5xx 转 uncertain 不重发，等一次成功读到关系后按对账表判断（读失败则保持 uncertain，什么都不做）；离线等确定没发出去的请求直接退避重发；恢复快照只重放新建（`parseRecoveryLinks` `:158-193`、`restorePending :1562`），待存改删与解析不了的项进 `manualLinks` 不自动重放；删除撤销窗口 5s `undoDelete :1674`；冲突/暂停队列条提供「用服务端的」「用我的」「重试保存」（`app/src/paper-links-ui.js`）。
- **隔离并重置（D-45）**：`resetCorruptFile`（`app/src/paper-library.js:693-723`）先确认草稿，按关闭阅读器流程收尾（同步写本会话快照、冲刷在途连线与布局、界面移除），关闭 Promise 完成后再 `POST .../layout/reset` 或 `.../links/reset {confirm:true}`，成功后重新打开同一篇（上一代快照随打开进入待处理队列）；若请求在途期间用户已打开新的阅读器会话（`latestOpenedReaderToken` 变化），只提示成功，不再关闭/替换新会话、也不强制重开；重置失败保持界面关闭并提示；关闭/重开后旧界面残留回调按会话 token 守卫为 no-op（`app/src/paper-library.js:1433-1448`）。

#### 迁移与长期运行（切片 4，2026-12-25 交付）

> 前缀 `{prefix}` 同为 `/api/paper-library` 或 `/api/agent/paper-library`。写接口需非只读 `auth`（`READ_TOKEN` 调用写 POST 返回 403 `read_only_token`）；`GET /export` 与 `GET /events` 属 GET，可用只读令牌。写操作审计 `actor` 按前缀（`user` / `zcode`）。切片 4 的迁移/重锚/导入导出/清理仅操作 `paper-library/`，不直接改 `data.json`/`attachments.json`。

| 方法 | 路径（前缀后） | 请求 | 成功响应 | 主要错误（`code`/`error`） |
|---|---|---|---|---|
| POST | `/migration/zotero` | JSON `{source:{type:"local-api",baseUrl?:string,userID?:number} \| {type:"export-json",path:string} \| {type:"inline",items:object[]}, dryRun?:boolean=true, sync?:boolean=true, attachToTasks?:boolean=false}`；`baseUrl` 省略时用产品常量 `http://127.0.0.1:23119` | `sync:true`：200 `{ok:true, migrationId, status:"done", dryRun, report}`（`report` 为 DP-11：`migrationId,dryRun,status,sourceType,startedAt,finishedAt,durationMs,stats,items,taskLinks`）；`sync:false`：202 `{migrationId, status:"running"}` | 422 `invalid_source`/`invalid_args`；顶层采集失败 502（校验类 4xx）`{ok:false,error:"migration_failed",code,message,migrationId,reason,report}` |
| GET | `/migration/zotero/:migrationId` | 路径 `migrationId`（`^pm_[A-Za-z0-9-]+$`） | 200：运行中 `{migrationId,status:"running"}`；完成 `{migrationId,status,dryRun,report}`；重启后从 `_audit/migration-<id>.json` 读出 `{migrationId,status,dryRun,report,persisted:true}` | 404 `migration_not_found` |
| POST | `/papers/:id/reanchor/plan` | **仅本路由** raw PDF body（≤100MB；`Content-Type: application/pdf` 或任意）；预检零写库；新 PDF 仅暂存系统临时目录、token 有效 10 分钟（`reanchorPlanTtlMs` 可覆盖） | 200 `{token, paperId, baseUpdatedAt, newPdfId, newPages, oldPdfId, expiresAt, deletedNotesCount, items:[{noteId,type,action:"keep"\|"remap"\|"stale",status,oldPage,newPage,confidence,reason,quote?,candidates?,rects?,hasStaleExtra,extraPlans?,extraAnchorPlans?}], summary:{total,keep,remap,stale}}`；`items` 只含活跃笔记，`deletedNotesCount` 为 `_trash/<paperId>/` 中软删笔记数（commit 时同步迁移并标 stale）。**切片 8**：每个 anchored 行同时输出 `extraPlans` 与 `extraAnchorPlans`（同一数组别名，`app/paper-reanchor.js:308-309`）与 `hasStaleExtra`；每子锚计划含 `{index,oldPage,newPage,status,quote,reason,rects?,candidates?}`；主行 `status` 为 `action` 同值别名并附 `quote`；服务端 plan 内部记录 `extraCounts` 指纹（`app/server.js:1794-1808`） | 404 论文不存在；413 超过 100MB；422 `paper_has_no_pdf`/`invalid_pdf`；400 `raw_body_required` |
| POST | `/papers/:id/reanchor/commit` | JSON `{token:string, baseUpdatedAt:string, confirm:true, overrides?:{[noteId]:integer 1..newPages \| {page?:integer, anchorPage?:integer, extra?:object, extraPages?:object}}}`（`extra`/`extraPages` 为对象 map，键为子锚 0 基 `index` 的非负整数字符串（`"0"`、`"1"`…，必须 `< extraPlans.length`，否则 422 `invalid_overrides`），值为页码 `1..newPages` 或 `{page, rects?}`（`app/server.js:1856-1884`）；旧 `{noteId:page}` 完全兼容） | 200 `{paper, results:[{noteId,action:"keep"\|"remap"\|"stale"\|"override",page,stale,reason?}], oldPdfMovedToTrash:boolean, oldPdfRetainedInPdfs:boolean}`；`noteId` 不变、`layout.json`/`links.json` 字节不变；子锚按 `resolveCommitDecisions`（`app/paper-reanchor.js:374-552`）逐子锚 remap/override/stale 原子写 `extraAnchors`：未给 override 的 stale 子锚保留 `quote`、去 `rects`、页码 clamp 到新 PDF 页数内并标整条 `stale:true`（`staleReason:"部分附加锚点待人工核对"`），全部命中/override 清除 stale；`_trash` 回收站笔记同步迁移 `extraAnchors`；旧 PDF 未共享移入 `_trash/_replaced-pdfs/<oldhex>.pdf`，被其他论文（含回收站）共享则保留在 `pdfs/`；成功后发布 SSE `pdf-changed`/`note-updated` 并标搜索 dirty | 400 `confirm_required`/`invalid_json`/`invalid_token`/`missing_base_updated_at`/`reanchor_paper_mismatch`；404 `reanchor_plan_not_found`；410 `reanchor_plan_expired`/`reanchor_plan_invalid`；409 `updated_at_mismatch`/`reanchor_notes_changed`（plan→commit 间子锚数量 `extraCounts` 变化，零写，`app/paper-library-store.js:3984-3994`）；422 `invalid_overrides`/`unknown_override_note`/`override_page_out_of_range` |
| GET/POST | `/export` | GET query：`paperIds=a,b` 或 `scope=all\|tag&tag=...`，`includePdf=1\|true\|0\|false`（默认 true）；POST JSON：`{paperIds?:string[]\|string, scope?:"all"\|"tag", tag?:string, includePdf?:boolean}`（传 `paperIds` 时以它为准） | 200 `application/zip`，`Content-Disposition: attachment; filename="lxp-papers-export.zip"`；zip 根 `manifest.json`（`schema:"lxp-paper-manifest/1"`、`formatVersion:1`、`scope:"selection"\|"library"`、`paperId:null`、`exportedAt`、`papers`、`files` 含每文件 `path/sha256/bytes`、`counts:{papers,notes,links,layoutNotes,pdfs}`）；共享 PDF 只存一份 `pdfs/<hex>.pdf` | 404 `no_papers_to_export` / `paper_not_found`（带 `paperId`）；422 `invalid_export_args`/`invalid_include_pdf`/`pdf_hash_mismatch` |
| POST | `/import` | **仅本路由** raw zip body（≤256MB）；query `dryRun` ∈ `1\|true\|0\|false`（默认 false）、`onConflict` ∈ `skip`（默认）\|`rename`；阶段 1 全包校验（zip 结构/CRC/路径安全/symlink/重名/大小上限、manifest 版本 `1` 与 schema、每文件 sha256/bytes 双向、未声明文件、各篇 `paper/note/layout/links` schema、PDF 字节可用）后才写盘 | 200 `{ok:true, dryRun, imported:[{paperId, finalPaperId, remapped, linksDropped?}], skipped:[{paperId, reason, existingPaperId?}], manifestFormatVersion:1}`（dryRun 另带 `wouldRenameCount`）；`onConflict=skip` 跳过冲突篇；`rename` 重建新 `paperId`/全部 `noteId` 并同步改写 `.md` 的 `id`/`paper`、`layout.notes` 键与 `links` 端点 | 422：`manifest_missing`/`manifest_invalid_json`/`unsupported_manifest_version`/`manifest_schema_invalid`/`manifest_invalid`/`manifest_file_missing`/`manifest_hash_mismatch`/`manifest_unlisted_files`/`zip_invalid`/`zip_unsupported`/`zip_too_many_entries`/`zip_slip`/`zip_symlink_forbidden`/`zip_entry_too_large`/`zip_total_too_large`/`zip_crc_mismatch`/`zip_duplicate_entry`/`duplicate_note_id`/`duplicate_write_target`/`pdf_missing_in_package_and_library`/`pdf_hash_mismatch`/`invalid_dry_run`/`invalid_on_conflict`；任一失败整包拒绝、零部分落盘 |
| POST | `/maintenance/purge-trash` | JSON body（可空 `{}`）`{olderThanDays?:number（默认 30，≥0）, dryRun?:boolean（默认 true）}` | 200 `{dryRun, olderThanDays, generatedAt, summary:{trashEntriesPurged, notesPurged, linksRemoved, layoutItemsRemoved, keptYoungerTrashEntries, keptYoungerNotes, keptSkippedForeign}, purgedTrashPaths:[...], purgedNotes:[{paperId,trashEntry,noteId,deletedAt,ageBasis,linksRemoved,layoutItemsRemoved}]}`；dryRun 与真删名单同源；真删时同步移除活跃论文 `links.json` 对应边与 `layout.notes` 键并写审计；`_`/`.` 系统目录（含 `_replaced-pdfs/`）与活跃 `notes/` 永不触碰 | 422 `invalid_purge_args`；`READ_TOKEN` 403 |
| GET | `/events` | SSE（`Accept: text/event-stream`）；支持 `Last-Event-ID` 补发 | `text/event-stream`，帧含 `id`/`event`/`data`；白名单事件：`note-created`、`note-updated`、`note-deleted`、`note-restored`、`paper-changed`、`layout-changed`、`links-changed`、`pdf-changed`；缓冲溢出发 `resync` 帧；心跳注释行；`eventHub` 不可用 503 `events_unavailable` | 401/403（鉴权） |
| GET | `/search` | 同上表；新增 `scope=all\|meta\|note`（默认 `all`）与 `matchedIn/snippets` | 200 `{papers:[... with matchedIn/snippets], total}` | 422 `invalid_scope` |
| POST | `/search/reindex` | 无 body | 200 索引重建结果 | 401/403 |

**`paper-note` 增量**：front matter 白名单追加可选 `stale`（boolean）与 `staleReason`（string ≤200）；`schema` 常量仍 `paper-note/1`、`required` 未变；非 stale 时两键不写盘（旧笔记字节不变）；`PATCH /notes/:id` 支持 `{stale:false}` 清除、`{stale:true, staleReason?}` 设置（必须带 `baseUpdatedAt` 与 `baseContentHash`）。

```bash
# 迁移预演（默认 dryRun:true，不写库/不写报告）与正式迁移（sync:false 后台）
curl -s -X POST http://127.0.0.1:8081/api/agent/paper-library/migration/zotero \
  -H "Content-Type: application/json" \
  -d '{"source":{"type":"local-api","baseUrl":"http://127.0.0.1:23119"},"dryRun":true}'
curl -s -X POST http://127.0.0.1:8081/api/agent/paper-library/migration/zotero \
  -H "Content-Type: application/json" \
  -d '{"source":{"type":"export-json","path":"F:/path/zotero-export.json"},"dryRun":false,"attachToTasks":true,"sync":false}'
curl -s http://127.0.0.1:8081/api/paper-library/migration/zotero/pm_<uuid>

# 重锚：plan（raw PDF ≤100MB，零写库）→ commit（confirm:true + baseUpdatedAt，可带 overrides）
curl -s -X POST "http://127.0.0.1:8081/api/paper-library/papers/p_<id>/reanchor/plan" \
  -H "Content-Type: application/pdf" --data-binary @new.pdf
curl -s -X POST "http://127.0.0.1:8081/api/paper-library/papers/p_<id>/reanchor/commit" \
  -H "Content-Type: application/json" \
  -d '{"token":"ra_<uuid>","baseUpdatedAt":"<plan 返回的 baseUpdatedAt>","confirm":true,"overrides":{"pn_<noteId>":2}}'

# 批量导出 / 导入（dryRun 预检零写 → 正式导入）
curl -s -o export.zip "http://127.0.0.1:8081/api/paper-library/export?paperIds=p_<id1>,p_<id2>&includePdf=1"
curl -s -X POST "http://127.0.0.1:8081/api/paper-library/import?dryRun=true" \
  -H "Content-Type: application/zip" --data-binary @export.zip
curl -s -X POST "http://127.0.0.1:8081/api/paper-library/import?onConflict=skip" \
  -H "Content-Type: application/zip" --data-binary @export.zip

# _trash 到期清理（默认 dryRun:true，先看名单再真删）
curl -s -X POST http://127.0.0.1:8081/api/paper-library/maintenance/purge-trash \
  -H "Content-Type: application/json" -d '{}'
curl -s -X POST http://127.0.0.1:8081/api/paper-library/maintenance/purge-trash \
  -H "Content-Type: application/json" -d '{"olderThanDays":30,"dryRun":false}'

# SSE 订阅（只读）
curl -N http://127.0.0.1:8081/api/paper-library/events
```

**CLI 摘要**：旧导出目录导入 `node tools/import-legacy-export.mjs --from <legacyDir> --root <targetRoot> [--on-conflict skip|rename] [--rename]`（exit 0 成功/1 失败）；schema 迁移 `node tools/migrate-paper-library.mjs --root <dir> [--apply] [--backup-dir <库外路径或空目录>]`（exit 0 dry-run 无 unsupported 或 apply 成功、2 unsupported、1 参数/IO/执行异常）。详见 [运行](../design/设计实践/lxpsystem/7-验收/切片4-迁移与长期运行/运行.md) 与 `app/UPGRADE.md`。

#### AI 协作笔记与提问（切片 6，2026-12-26 交付）

> 前缀 `{prefix}` 同为 `/api/paper-library`（浏览器/本机脚本，actor=user）或 `/api/agent/paper-library`（MCP/ZCODE，actor=zcode）。上下文槽与问题队列**只在服务端进程内存**（`app/paper-context-store.js`），不落盘为真源、不写 localStorage、重启即清空；`POST /context/*` 不发 SSE `change`、不标搜索 dirty、不写审计。实现见 `app/paper-context-store.js` 与 `app/server.js:815-927`、`:976-991`；验收证据见 `design/设计实践/lxpsystem/7-验收/切片6-AI协作笔记与提问/验收记录.md`。

**上下文/问题路由**（`{prefix}` 后路径；受 `auth` 约束：本机回环免令牌，远程 Bearer，`READ_TOKEN` 只能 GET）：

| 方法 | 路径（前缀后） | 请求 | 成功响应 | 主要错误 |
|---|---|---|---|---|
| POST | `/context/selection` | JSON 快照 `{paperId, pdfId, anchor:{page, pageLabel?, rects?, quote?}, quote, selectedText?, contextBefore?, contextAfter?, currentPage?, section?, truncated?}`；`capturedAt` 由服务端生成（客户端传入忽略）；序列化体 >262144 字符 413 | 200 `{ok:true, snapshot}`；`snapshot` 含 `capturedAt`、`ageSeconds`、`stale`（stale 时附中文 `staleHint`） | 400 `invalid_json`；404 `paper_not_found`；413 `payload_too_large`；422 `invalid_snapshot`（字段/类型/rects/页码非法、quote 与 anchor.quote 不一致等）、`pdf_mismatch`（`pdfId` 与论文当前 PDF 不一致）、`invalid_paper_id` |
| POST | `/context/page` | JSON `{paperId, currentPage}` | 200 `{ok:true, currentPage, pageAt}`；只更新当前页与 `pageAt`，不清已有选区快照、不改 `capturedAt` | 400 `invalid_json`；404 `paper_not_found`；422 `invalid_page`/`invalid_paper_id` |
| GET | `/context/current` | query `paperId?`（省略读全局最近活跃篇）、`includePages?`（`1`/`true` 时尝试附当前页纯文本 `pageText`；切片 11 起提取失败附 `pageTextError`） | 200 `{found:false, hint}` 或 `{found:true, paperId, title, pdfId, currentPage, pageAt, selection, stale, ageSeconds, staleHint?}`（`selection` 为快照含自身 `ageSeconds`/`stale`/`staleHint?`；无快照但上报过页码时 `selection:null`）；`includePages=1`/`true` 且页文本提取成功时另附 `pageText: string` 且**不含 `pageTextError`**；切片 11 起若整页文本提取失败仍返回 **200**，**不含 `pageText`** 而附 **`pageTextError:{code, message}`**（`code` 非空默认 `invalid_pdf`，`message` 为单行 ≤200 字符具体原因）；不带 `includePages`、无 `pdfId` 或 `currentPage` 非整数时照旧既不附 `pageText` 也不写 `pageTextError`；均带 `Cache-Control:no-store` | 422 `invalid_paper_id`；404 `paper_not_found`（显式传不存在的 `paperId`）。注意：页文本提取失败本身**不再**让本路由返回非 200，也不进 `/safe` |
| POST | `/context/questions` | JSON `{question: string\|null, snapshot: 快照对象}`；单请求原子完成「更新当前快照槽 + 问题入队」，不依赖先前的选区上报；`question` 去空白后为空串归一成 `null`；>500 字符 422 | 201 `{ok:true, question}`（`question` 为 `{questionId:"pq_<uuid>", question, snapshot(深拷贝冻结), createdAt, consumedAt:null, paperId}`） | 400 `invalid_json`；404 `paper_not_found`；413 `payload_too_large`；422 `invalid_snapshot`/`invalid_question` |
| GET | `/context/questions/latest` | query `consume?`（`1`/`true` 为 true，`0`/`false` 默认 false）、`questionId?`、`paperId?` | 200 `{found:true, questionId, question, intent:"answer_question"\|"explain_selection", paperId, paperTitle, pdfId, anchor, quote, selectedText, contextBefore, contextAfter, capturedAt, ageSeconds, stale, consumedAt, staleHint?}` 或 200 `{found:false, hint}`；默认不消费，`consume=true` 对未消费项写 `consumedAt`（已消费再读不刷新）；不传 `questionId` 时取未消费中 `createdAt` 最新一条 | 422 `invalid_query`（`consume` 非布尔取值、`questionId` 非 `pq_` 格式、`paperId` 非 `p_` 格式） |
| GET | `/context/questions` | query `limit?`（默认/上限 20） | 200 `{items:[QuestionItem...]}`（调试/测试队列长度） | — |
| GET | `/papers/:id/pages-text` | query `pages` 必填（逗号分隔 1..10 个整数，去重升序，范围 1..10000）、`maxChars?`（默认 16000，范围 500..48000）；只读该论文已登记的 `paper.pdf.id`，**忽略**额外 `pdfId`/`path` 参数，不接受任意路径 | 200 `{paperId, pdfId, totalPages, pages:[{page, text, truncated}], warnings:[]}`（**恰 5 个顶层键**，`pages[i]` 恰 `{page,text,truncated}` 三键）与 `Cache-Control: no-store`；切片 11 起页文本由 **`pdfjs-dist@6.5.438`（Node `legacy/build/pdf.mjs`）**真实解析，支持 **PDF 1.5+ `/ObjStm` 压缩对象流与 XRef 交叉引用流**；页文本按 `pdfId` 在服务端内存以 **Promise 单飞 + LRU（最近 8 个 PDF）** 缓存（缓存层按 `maxCharsPerPage:48000` 解析，返回前按 `maxChars` 截断并标 `truncated`），**失败的 Promise 立即从缓存清除**（下一次请求重新提取，不缓存坏结果）；无文字层的空白页 `text:""` 并计入 `warnings`（如 `no_text:1`） | 404 `paper_not_found`/`pdf_not_found`；422 `invalid_pages`/`invalid_max_chars`/`pages_out_of_range`（请求页全越界，message `请求页码全部超出 PDF 页数`）；提取失败（含切片 11 `invalid_pdf`）返回 `{error: code（默认 "invalid_pdf"）, message: 具体原因}`（响应体同时含 `code`（等于 `error`）；pdf.js 解析失败 message 形如 `PDF 页文本提取失败：<具体原因>`，单行 ≤200 字符、不含磁盘绝对路径；空 Buffer 400 `PDF 内容为空`、缺头/尾预检 422 `PDF 损坏：缺少 %PDF- 文件头` / `PDF 损坏：缺少 %%EOF`），**不进通用安全状态**（`/safe` 保持 `safe:false`） |

**页文本提取与 `pdfjs-dist` 运行时依赖（切片 11，2026-12-28）**：`app/paper-pdf-text.js` 只导出一个 async 函数 `extractPdfPagesText(buffer, opts = {})`（`app/paper-pdf-text.js:91`），返回 `{totalPages, pages:[{page, text, items:[{str, rect}], warning?}], warnings}`；`rect` 为 `0..1` 左上角原点 `[x1,y1,x2,y2]` 且 `x2>x1, y2>y1`，`text` 由各 item 的 `it.str` 按前项 `hasEOL` 用 `\n` 或 `' '` 拼接后 `.trim()`（与 `items` 同源同序，供重锚对齐）；默认 `maxCharsPerPage=20000`（只截 `text` 不截 `items`）。模块懒加载 `pdfjs-dist/legacy/build/pdf.mjs`（模块级 Promise 缓存一次加载），`getDocument` 固定传 `data: new Uint8Array(buffer)` 新拷贝（防 pdf.js transfer detach 原 Buffer 导致重锚 commit 写库字节被截空）、`isEvalSupported:false`、`disableFontFace:true`、`verbosity:0`、`cMapUrl`/`cMapPacked:true`/`standardFontDataUrl`（包内 `cmaps/` 与 `standard_fonts/` 以 `/` 结尾的 posix 路径），每页 `page.cleanup()`、`finally` `await task.destroy()`；模块不 import `fs`、不发 `fetch`、不调 `enterSafeState`（不进 safe），也不接受 HTTP 传入任意 PDF 字节——HTTP `/pages-text` 只读服务端已登记 `paper.pdf.id` 对应的 PDF 文件。新增运行时依赖为 `pdfjs-dist` 精确版本 **`6.5.438`**（`app/package.json` 的正式 `dependencies`），`engines.node` 为 **`>=22.13.0`**；服务端非 npm 手工部署需在 `app/` 下 `npm ci`，Docker 构建中 `npm ci --production` 会自动安装并随 `node_modules` 复制进运行镜像（详见 `app/UPGRADE.md` 切片 11 节）。`createApp(opts)` 另有仅供自动化测试注入假提取器的内部缝 `opts.pdfTextExtractImpl`（默认 `extractPdfPagesText`，不从环境变量或 HTTP 参数读取，不属于对外写契约承诺）。本片修改 `app/paper-pdf-text.js`/`app/server.js` 后**需重启 8081 生效**（切片 11 文档回填时工作流尚未重启真实 8081；上线步骤见 `design/设计实践/lxpsystem/7-验收/切片11-PDF页文本真实提取与422纠偏/运行.md`）。

**内存槽与限制**：快照年龄默认 `staleMs=120000`（可用 `createApp({contextStaleMs, contextNow})` 在测试注入）；`anchor.quote` ≤1000 字符、`selectedText` 超 8000 截断并标 `truncated:true`、`contextBefore`/`contextAfter` 各截 1000 字符、`anchor.page` ≤论文页数、`rects` 归一化 0..1；问题队列最多 20 条（满丢最旧）；每次 `POST /context/questions` 每次点击生成新 `questionId`；`wrong/无效` 写入不破坏旧快照/旧队列（先全部校验再原子写）；所有业务错误带数值 HTTP `status` 与 `code`，不会进入通用安全状态（`/safe` 保持 false）。`GET /events` 沿用切片 4 既有 SSE（8 种白名单事件 `note-created/note-updated/note-deleted/note-restored/paper-changed/layout-changed/links-changed/pdf-changed` + `resync`，只含 `{v:1,seq,type,paperId,noteId?,actor,at}`，不传正文），切片 6 不新增事件类型。

**阅读器侧（浏览器）**：`/reader` 选区松手即由 `app/src/reader-ai-context.js` 抓取快照并 POST `/api/paper-library/context/selection`（80ms 防抖，选区失败显示「上下文未同步（可重试）」）；页码变化经 1000ms 节流 POST `/context/page`；选区浮条旁「提问」打开面板（输入框可留空，默认讲解），点「发给 AI」以单请求 POST `/context/questions`；面板打开即冻结快照，空选区/键盘 `mouseup`/`keyup` 不关面板；阅读器发出的非 GET 请求只允许 `/api/paper-library/context/*`（T-100 收窄修订），论文/笔记/布局/关系/PDF 等真源请求仍全 GET。`app/src/paper-events-client.js` 订阅 `GET /api/paper-library/events`（EventSource 优先，150ms 合并重拉；错误阈值 45s/连续 3 次后 15s 轮询兜底，`visibilityState=hidden` 跳过轮询）；阅读器收到本论文事件重拉刷新高亮；画布收到外部 `note-created` 等经既有 `layoutSaver` 单队列、`findFreeSlot`（10×6 格，colPitch 11、rowPitch 7）自动展开，本地忙挂起 `pendingExpandIds`，`layoutSaver` 409 冲突不重试、不另发 PUT。

**LXP 自有 MCP 服务器（stdio，切片 8 起共 9 工具；本节保留切片 6 原文表格并在下方切片 8 小节给出 9 工具完整对照表）**：`tools/lxp-paper-mcp.mjs`（纯 Node 标准库、无 npm 依赖；NDJSON 一行一帧；stdout 只写 JSON-RPC 帧、日志只写 stderr；被 import 时不监听 stdin；stdin EOF 处理尾帧后以 exitCode 0 自然退出；`initialize` 支持 `2024-11-05`/`2025-03-26`/`2025-06-18` 回显，未知版本回退 `2024-11-05`；`ping`/`tools/list`/`tools/call`；无 `id` 的 notification 不回帧；错误码 `-32700`/`-32600`/`-32601`/`-32602`/`-32603`）。环境变量：`LXP_BASE_URL`（默认 `http://127.0.0.1:8081`）、`LXP_TOKEN`（可选，仅非空时带 `Authorization: Bearer`）、`LXP_MCP_TIMEOUT_MS`（默认 10000）、`LXP_MCP_PAGES_TIMEOUT_MS`（默认 20000）。**写请求 POST/PATCH 零自动重发**（网络错误/超时返回 `isError:true` 并提示先用 `paper_list_notes` 查重）；GET 瞬时网络错误最多重试 1 次；单次工具返回文本预算 ≤48000 字符（超出截断并标 `truncated:true`）。

| 工具名（MCP） | 必填 / 关键参数（`additionalProperties:false`） | 服务端调用 | 成功 payload |
|---|---|---|---|
| `paper_get_reading_context` | 无必填；`paperId?`、`includePages?`（bool，默认 false） | `GET /api/agent/paper-library/context/current?paperId=...&includePages=1` | `{found:false, hint}` 或 `{found:true, paperId, title, pdfId, currentPage, selection, stale, ageSeconds, staleHint?, pageText?, pageTextError?}`；切片 11 起 `includePages:true` 且服务端返回 `pageTextError`（plain object）时透传 `pageTextError:{code, message}`（`code` 默认 `'invalid_pdf'`、`message` 默认 `'PDF 页文本提取失败'`，`isError:false`），成功有 `pageText` 时不带 `pageTextError`（`includePages !== true` 不透传 `pageTextError`） |
| `paper_get_question` | 无必填；`consume?`（默认 false）、`questionId?`、`paperId?` | `GET /api/agent/paper-library/context/questions/latest?...` | `{found:false, hint}` 或 `{found:true, questionId, question, intent, paperId, paperTitle, pdfId, anchor, quote, selectedText, contextBefore, contextAfter, capturedAt, ageSeconds, stale, consumedAt, staleHint?}` |
| `paper_get_pages_text` | `paperId`、`pages`（1..10 个，每项 1..10000）；`maxChars?`（500..48000） | `GET /api/agent/paper-library/papers/:paperId/pages-text?pages=...&maxChars=...` | `{paperId, pdfId, totalPages, pages:[{page,text,truncated}], warnings}`；失败时 `isError:true` 且 payload 带 `code`/`status`/`message`（服务端 422 `invalid_pdf` 的 `message` 为含具体原因的页文本失败说明）与分流 `hint`：422 `invalid_pdf` 提示「非选区问题」直接用选区快照讲解并**禁止重复调用取页文本工具、禁止要求用户重新选择文字**（不含「重新划词」「锚点或参数不合法」）；422 `pages_out_of_range`/`invalid_pages` 提示按 `1..totalPages` 调页码（不要求重选文字）；其余 422 保持原「锚点或参数不合法/重新划词」hint |
| `paper_list_notes` | `paperId`；`includeBody?`、`includeDeleted?` | `GET /api/agent/paper-library/papers/:paperId/notes?...`（`includeDeleted=1`；`includeBody=true` 时读取列表项已有 `body`） | `{paperId, notes:[{noteId, type, page, quote, quotePreview, tags, contextTaskId, updatedAt, contentHash, body?}], count, truncated?}`（超 48000 截断） |
| `paper_write_note` | `paperId`、`body`（1..50000 字符）；`anchor?`、`type?`（仅 `'anchored'`）、`tags?`（≤20 个，每个 ≤40 字符）、`contextTaskId?`（正整数安全整数）、`mode?`（`'save'` 默认 / `'draft'`） | `mode:'save'`：`POST /api/agent/paper-library/papers/:paperId/notes`；`mode:'draft'` 不发 HTTP | save：`{mode:'save', noteId, paperId, pdfId, updatedAt, contentHash, type}`；draft：`{mode:'draft', persisted:false, draft:{paperId,type,body,anchor,tags,contextTaskId}, hint}` |
| `paper_update_note` | `noteId`、`baseUpdatedAt`；`body?`、`tags?`、`baseContentHash?` | 未传 `baseContentHash` 时先 `GET /api/agent/paper-library/notes/:noteId` 取当前 hash，再 `PATCH /api/agent/paper-library/notes/:noteId`（带 `baseUpdatedAt` + `baseContentHash`）；已传则只 PATCH | `{noteId, paperId, updatedAt, contentHash}`；409 `updated_at_mismatch`/`content_hash_mismatch` 时 `isError:true` 提示先重读 |
| `paper_search_tasks` | `query`（1..120 字符）；`limit?`（默认 5，1..20） | `GET /api/agent/tasks?q=...&limit=...` | `{tasks:[{id, code, title}], count}`（`id` 为 `Number.isSafeInteger` 且 >0 的数字任务 id，供 `contextTaskId`） |

写/改工具 `description` 强制包含原句「**只有用户在当前对话中明确要求保存、写入或修改笔记时才可调用本工具；回答提问后未经用户同意不得调用**」，`paper_get_question` 含「**当用户在阅读器划词提问、输入 /lxp-q 或询问刚才选的段落时使用，优先于翻找 PDF**」。

> 切片 12 扩展（仍 9 工具）：`paper_write_note` 增 `type.enum:['anchored','concept']` 与 `color`，`paper_update_note` 增 `color`，`paper_validate_note` 增 `type`，`paper_list_notes` 项增 `color`；详见下方「概念笔记、配色、阅读器标记联动与公式划词（切片 12）」。

**用户级安装与 `/lxp-q` 命令（安装器机制不变；命令模板内容已在切片 8 更新，最新模板与 `/lxp-q` 完整流程见下方切片 8 小节）**：安装器 `node tools/install-lxp-mcp.mjs [--home <dir>] [--dry-run]`（默认 `home=os.homedir()`）。写入：
- `~/.zcode/cli/config.json` → `mcp.servers["lxp-paper"]`，严格 6 键：`{type:"stdio", command: process.execPath, args:[<仓库>/tools/lxp-paper-mcp.mjs], env:{LXP_BASE_URL:"http://127.0.0.1:8081"}, enabled:true, timeoutMs:60000}`（`LXP_TOKEN` 可选注入 `env`，不进日志与命令行）。保留既有全部键与原服务器；文件存在时先备份 `config.json.bak-lxp-<时间戳>`；坏 JSON/非对象/目录直接非 0 退出且原字节不动；`.agents/mcp.json` 仅在缺 `mcp` 或 `mcp.servers` 时按 `mcpServers` 补缺合并；写走同目录临时文件 + `renameSync` 原子替换，失败清理临时文件并尽量回滚；**不读写工作区 `.zcode/config.json`**；`--dry-run` 只打印将写入的配置与命令路径，零文件系统改动。
- `~/.zcode/commands/lxp-q.md`（复制自当前 `tools/lxp-q.command.md`，切片 8 版为 5,144 字节、27 行；切片 6 旧版曾为 2,692 字节；文件名即命令名 `lxp-q`）：扁平 frontmatter（`description`、`argument-hint`），无 `allowed-tools`，文末 `$ARGUMENTS`；切片 8 版流程包含读规则、`tag` 双轨式号、非挂载点出处与 `extraAnchors`/`summary` 写入约束（详见下方切片 8 小节）。
- **装后需重开 ZCode 会话（或重启客户端）**：MCP 工具与命令在会话启动时加载；旧会话不会热加载 `mcp__lxp-paper__*` 与 `/lxp-q`。另：8081 上的 LXP 服务需重启到包含对应路由/字段的版本后，新接口才对该地址生效。

**边界与安全**：上下文槽/问题槽在服务端内存，不落盘、不写 localStorage；`POST /context/*` 不产生 SSE、不改搜索索引、不写审计；SSE 只含 id；MCP 不直接读写 `paper-library/`，写笔记/改笔记经 `/api/agent/paper-library/...` 审计 `actor=zcode`；`LXP_TOKEN` 只放用户配置 `env`，不进日志与命令行参数；不要把 `TOKEN`、`READ_TOKEN`、`DATA_DIR`、`DELIVERABLES_ROOT`、无鉴权 8081 或 Zotero Local API（23119）暴露公网。

#### 多区域锚点、笔记规范与公式排版（切片 8，2026-12-27 已交付）

> 规则单一真源：`design/设计实践/lxpsystem/笔记规范.md`（`LXP_NOTE_RULES_V1`）与零 import 纯模块 `app/src/paper-note-rules.js`（`NOTE_RULES_VERSION` 于 `:8`、`NOTE_RULES_TEXT` 于 `:10`、`NOTE_TEMPLATE` 于 `:52`、`validateAiNoteBody` 于 `:165-385`）。MCP 工具定义与执行逻辑在 `tools/lxp-paper-mcp.mjs`（`TOOL_DEFS` 于 `:32-182`、`doListNotes` 于 `:641-677`、`doWriteNote` 于 `:679-748`、`doUpdateNote` 于 `:749-799`、`doGetNoteRules` 于 `:820-828`、`doValidateNote` 于 `:829-837`）。不新增文献库 REST 路由，只扩展既有请求/响应字段与 MCP 工具集。

**多区域前端行为（不新增 REST 路径）**：一条 `anchored` 笔记在主锚 `anchor` 之外可用 `extraAnchors` 绑定同论文同 `pdfId` 的其它区域（可跨页；单次跨页拖选仍拒绝并提示可分次累积）。阅读器把全部区域以共享 `note.id` 下发 `setAnchors`（每项 1 个 `.plr-anchor-rect` + 1 条同色 `.plr-anchor-path` 联通轮廓），**角标 `#n` 只在主区域画 1 个**；纸团 title 多区域附「（共 N 处）」。画布便利贴头显示 `第 X 页 · N处`，渲染 `.plr-extra-chip[data-extra-idx]`；点击 chip 跳对应附加区域页并闪烁（`canvas-remote` 发 `goto-anchor`，payload 键仍仅 `noteId,page,rects,quote`；内嵌调 `pdfReader.scrollToAnchor`），`drawArrows` 只画 1 条指向主锚的箭头。新建对话框、编辑器区域篮（普通栏与放大模态）与改锚栏区域篮都走 `app/src/paper-note-anchors.js` 纯函数（`noteAnchors:34`、`regionCount:47`、`addRegionToDraft:51`、`promoteExtraToMain:80`、`removeRegionFromDraft:90`），无主区域时禁用并拒绝保存。

**REST 请求/响应示例（`{prefix}` 为 `/api/paper-library` 或 `/api/agent/paper-library`）**：

```json
// POST {prefix}/papers/p_<id>/notes  -> 201 { note: { ... } }
{
  "type": "anchored",
  "anchor": { "page": 3, "quote": "softmax(QK^T/sqrt(d_k))V", "rects": [[0.12, 0.31, 0.78, 0.37]] },
  "extraAnchors": [
    { "page": 4, "quote": "multi-head attention dimension", "rects": [[0.10, 0.22, 0.80, 0.28]] }
  ],
  "summary": "说明缩放点积注意力的维度缩放原因与多头并行计算方式。",
  "body": "# 缩放点积与多头注意力\n\n> **摘要**：……\n\n正文直接写解释与推导（不要求原文依据/符号约定小节）……",
  "tags": ["attention"]
}
// PATCH {prefix}/notes/pn_<id>  -> 200 { note: { ... } }（须双 base）
{
  "summary": "更新后的一句话摘要（0–400 字）",
  "extraAnchors": [{ "page": 5, "quote": "output projection" }],
  "baseUpdatedAt": "<上一次返回的 updatedAt>",
  "baseContentHash": "<上一次返回的 contentHash>"
}
// 清空附加区域与摘要：PATCH 传 { "extraAnchors": null, "summary": null, "baseUpdatedAt": "...", "baseContentHash": "..." } -> 规范化后 extraAnchors:[]、summary:""，落盘省略这两行
```

- 手动 HTTP `POST`/`PATCH` 只跑 store 数据校验（422：非数组、>12 项、`paper-summary` 带非空子锚、子锚页越界/结构非法、同页+规范化 quote 重复；`summary` 非字符串/trim 后 >400 码点；缺双 base 400；base 不符 409），**不跑** NR-01..NR-07（正文「测试1」、不带 `summary` 也 201，返回 `summary:""`、`extraAnchors:[]`）。切片 8 隔离浏览器与自动用例实测多区域与短笔记均 201、PATCH `extraAnchors`/`summary` 双 base 400/409/200 与 SSE/搜索 dirty 正常。
- 导出/导入 zip 的 `manifest.json` 仍为 `lxp-paper-manifest/1`、`formatVersion:1` 与原键集合；`extraAnchors`/`summary` 随笔记 `.md` 一起打包/恢复，`onConflict:"rename"` 重映射 `id`/`paper` 时保留两字段，非法 `extraAnchors` 包 422 零落盘。
- 画布卡片正文与编辑器预览先经 `app/src/notes.js` 同步 `renderMarkdown`（数学位置输出 `.lx-math[data-tex]` 占位、管道表格输出 `.lx-table-wrap > .lx-md-table`、摘要引用块加 `.lx-note-summary`），再异步 `mountNoteMath` 动态 import `/app/vendor/katex/katex.mjs`（`katexRenderOptions`：`displayMode`、`throwOnError:false`、`strict:'ignore'`、`trust:false`），用 `data-math-done="1"` 幂等、单式失败 `.lx-math-error` 不中断其它内容。KaTeX 0.16.25 全部 JS/CSS/字体本地 vendor 在 `app/vendor/katex/`（63 文件、共 1,711,353 字节：`katex.mjs` 609,942B、`katex.min.css` 23,732B、woff2/woff/ttf 字体各 20 个、`LICENSE`），`/app/vendor` 对 `.mjs` 返回 `text/javascript; charset=utf-8`（`app/server.js:627-633`），CSP `font-src 'self'` 不变；`app/index.html` 加载 `katex.min.css` 与 `app/src/note-typography.css`（`reader.html` 不加载 KaTeX）。

**MCP 从 7 工具变为 9 工具（全部 `inputSchema.additionalProperties:false`）**：保留原 7 个工具（`paper_get_reading_context`、`paper_get_question`、`paper_get_pages_text`、`paper_list_notes`、`paper_write_note`、`paper_update_note`、`paper_search_tasks`），新增 2 个**本地零 HTTP**只读工具 `paper_get_note_rules` 与 `paper_validate_note`（`tools/lxp-paper-mcp.mjs:155-180`）。写/改工具 `description` 继续以原句开头：「只有用户在当前对话中明确要求保存、写入或修改笔记时才可调用本工具；回答提问后未经用户同意不得调用」；`paper_get_question` 保留取题优先句（`app/tests/suite-paper-mcp.mjs:126-135`、`:778-789` 同步断言 9 工具计数/名称与原句保留）。

| 工具名（9 个之一） | 必填 / 关键参数 | HTTP / 本地行为 | 返回要点 |
|---|---|---|---|
| `paper_get_note_rules`（新增） | 无参数（`properties:{}`、`required:[]`） | 纯本地返回常量，**零 HTTP** | `{ok:true, ruleVersion:"LXP_NOTE_RULES_V1", rules, template}`（`rules`/`template` 与 `paper-note-rules.js` 常量逐字一致；2026-12-28 用户修订为不含原文依据/符号约定小节的极简模板与精简规则文本） |
| `paper_validate_note`（新增） | `body`（1..50000）；可选 `summary`（schema `maxLength:2000`）、`anchor`、`extraAnchors`（≤12） | 本地 `validateAiNoteBody`，**零 HTTP**；预检不合规本身也不置 `isError` | `{ok, violations:[{ruleId,message}], ruleVersion}`（仅工具入参 schema 不合法才返回 `invalid_params` `isError:true`） |
| `paper_list_notes`（增强） | 原参数不变 | 原 GET 不变 | 每项在原字段外增 `summary`（字符串）、`anchorCount`（`1 + extraAnchors.length`）、`extraPages`（子锚页码数组）（`tools/lxp-paper-mcp.mjs:656-672`） |
| `paper_write_note`（增强 + 硬预检） | 原参数 + `summary`（≤400）、`extraAnchors`（≤12，元素 object）；`paperId`、`body` 必填，anchored 必须带合法 `anchor` | `mode:'draft'`：先算 `ruleCheck`，**零 HTTP** 返回草稿；`mode:'save'`：先 `validateAiNoteBody`，**不合规零 HTTP 直接返回 `note_rule_violation`**；合规才 POST `/api/agent/paper-library/papers/:id/notes`（非空 `summary`/`extraAnchors` 透传） | save 成功 `{mode:'save',noteId,paperId,pdfId,updatedAt,contentHash,type}`，服务端审计 `actor=zcode`；draft `{mode:'draft',persisted:false,draft,ruleCheck,hint}`（`ruleCheck.ok:false` 时 `isError` 仍为 `false`） |
| `paper_update_note`（增强 + 合并预检） | 原参数 + `summary`（≤400）、`anchor`、`extraAnchors`（≤12，`[]` 清空）、`skipStructureCheck`（bool，默认 false）；`noteId`、`baseUpdatedAt` 必填不变 | 未传 `baseContentHash` 或需预检时先 GET 当前笔记；默认把「当前笔记 + 本次 patch」合并（`body`/`summary`/`anchor`/`extraAnchors`）预检，违规零 PATCH；`skipStructureCheck:true` 跳过合并预检（仅限用户明确要求保留历史短批注原貌时使用）→ PATCH `/api/agent/paper-library/notes/:noteId`（只带显式传入字段 + 双 base） | 成功 `{noteId,paperId,updatedAt,contentHash}`；409 零自动重试（`tools/lxp-paper-mcp.mjs:749-799`） |
| 其余 4 个原工具 | `paper_get_reading_context`、`paper_get_question`、`paper_get_pages_text`、`paper_search_tasks` | 参数与行为不变 | 不变（POST/PATCH 零自动重发、GET 瞬时错最多重试 1 次、返回预算 48000 字符不变） |

**`note_rule_violation` 错误结构**：由 `noteRuleViolationResult`（`tools/lxp-paper-mcp.mjs:280-289`）经 `toResult(payload, true)`（`:262-268`）生成 MCP 结果：

```json
{
  "isError": true,
  "content": [{ "type": "text", "text": "{\"error\":\"note_rule_violation\",\"code\":\"note_rule_violation\",...}" }],
  "structuredContent": {
    "error": "note_rule_violation",
    "code": "note_rule_violation",
    "message": "笔记未通过 LXP 笔记规范校验，请按 violations 修改后重试（用户手动编辑不受此限制）",
    "violations": [{ "ruleId": "NR-01", "message": "..." }, { "ruleId": "NR-02", "message": "..." }],
    "ruleVersion": "LXP_NOTE_RULES_V1",
    "hint": "先调 paper_get_note_rules 查看规则与模板；按 violations 的 ruleId 修正标题、摘要或式号后重试"
  }
}
```

即 JSON-RPC 层仍是正常 `result` 但 `result.isError === true`，业务负载在 `result.structuredContent`（同一对象 JSON 序列化于 `result.content[0].text`）；`violations[]` 每项只有 `{ruleId, message}`（`app/src/paper-note-rules.js:158-161`），`ruleId` 取值（2026-12-28 起 NR-03 停用，保留其余编号不变）：NR-01 一级标题（去空白 ≥4 字、非占位词）；NR-02 摘要（`summary` trim 后 15–400 字，或正文 `> **摘要**：…`/`## 摘要` 小节首段 ≥15 字）；~~NR-03~~（已停用，不再强制 `## 原文依据` 小节）；NR-04 展示公式块带 `\tag` 或邻近「式 (n)/(Nk)」，且非主锚论文原式 `\tag{n}` 编号须见于主锚 `quote` 或正文（公式块外）随文「式 (n)」引用；NR-05 双轨式号（自建 `N1,N2…` 连续不跳号不重复，论文式号匹配 `^\d+(\.\d+)*([a-z]|-\d+)?$`）；NR-06 代码围栏/`$$`/`$`/`\begin`/`\end` 配对；NR-07 元数据安全（`extraAnchors` 数组 ≤12 且每项 `page` 为 ≥1 整数、`summary` 字符串 trim 后 ≤400 字）。MCP 本地预检失败**不发 POST/PATCH、不落盘、不写审计**；服务端 store 仍保留自己的 400/409/422 校验，若 8081 未重启加载新字段可能对 `summary`/`extraAnchors` 返回 HTTP 422 未知字段。

**`/lxp-q` 新流程（模板 `tools/lxp-q.command.md` 第 1–26 行；安装后复制为 `~/.zcode/commands/lxp-q.md`）**：

1. 阅读器划词 → 选区浮条「提问」→ 填可留空问题（≤500 字）→「发给 AI」（服务端入队并提示到 ZCode 输入 `/lxp-q`）→ 用户在 ZCode 输入 `/lxp-q [补充要求]`（`$ARGUMENTS` 于模板 `:26` 并入）。
2. 立即 `mcp__lxp-paper__paper_get_question(consume:false)`（不消费问题槽）；工具不存在/连接失败只提示「ZCode 尚未加载用户级 MCP `lxp-paper`，请重启 ZCode 会话；并确认 8081 服务在跑」后停止，不自行搜磁盘 PDF 或 Zotero；`found:false` 改查一次 `paper_get_reading_context`；`stale:true` 先提示快照距今秒数（>120s）并确认（`tools/lxp-q.command.md:8-10`）。
3. 先调 `paper_get_note_rules` 读 `rules`/`template`（只读零副作用）；**若旧会话仍只有 7 工具、没有 `paper_get_note_rules`**：告知用户重开 ZCode 会话并重启 8081，但**本次讲解继续**，用命令内嵌精简规则兜底（`tools/lxp-q.command.md:11`）。
4. 作答规范（`:12-17`）：原样引用短句标 `anchor.page` 页码，只用工具返回原文/页文本核对（可调 `paper_get_pages_text`）；**双轨式号**——论文原式写 `\tag{n}`（如 `\tag{5}`）并在正文写 `式 (5)`，笔记自建中间式写 `\tag{N1}`、`\tag{N2}`（通式 `\tag{Nk}`，k=1,2…）连续编号并引用 `式 (N1)` / `式 (Nk)`，不把自建式编成 `\tag{7}` 冒充论文式号；用到主锚/附加区域之外的公式、定理或论证必须写明「非挂载点」出处（第 X 页 + 式 (n)/定理 X.Y + 作用）。答完固定附一句「需要存成文献库笔记的话，跟我说『存下来』（可指定挂哪个任务编号）」（`:18`）。
5. **说了再存**（`:19-24`）：只有用户在本次对话紧接着明确说「存 / 保存 / 写入 / 写进笔记 / 更新这条笔记」才调用写工具；写前先 `paper_list_notes` 查重（超时后也要先查重），需挂任务先 `paper_search_tasks` 取数字 `id` 作 `contextTaskId`。新建用 `paper_write_note(mode:'save')`：原样使用快照 `anchor`（不改 `quote`/`rects`）、其它区域放 `extraAnchors`（≤12）、`summary` 15–400 字，正文按极简模板带 `# `、`> **摘要**：` 与简洁正文（不要求 `## 原文依据`/`## 符号约定` 固定小节，非挂载点出处随文简标，文字尽量少）与双轨式号。修改用 `paper_update_note` 带 `baseUpdatedAt`（建议同时 `baseContentHash`）与显式字段。遇 `note_rule_violation` 按 `violations[].ruleId`/`message` 修正并在已获授权前提下**只重试一次**，仍不过把 `violations` 摘要告知用户请其补全、不无限重试；若 8081 返回 422 未知字段（`summary`/`extraAnchors`），明确提示「8081 服务未重启加载新字段」；可先用 `paper_validate_note` 本地预检。成功后把 `noteId` 告知用户；画布经 SSE 自动刷新/展开（画布本地忙时挂起 `pendingExpandIds` 后补展开）。

**上线生效顺序**：① `node deploy/backup-lxp-data.mjs` 备份；② 重启 8081 的 LXP 服务（加载 `readerUrl` 装饰、`extraAnchors`/`summary` 字段、新重锚 overrides 与 `/app/vendor` `.mjs` MIME），并强刷 `/app/` 加载新前端与 KaTeX CSS；③ `node tools/install-lxp-mcp.mjs` 写入 9 工具 MCP 配置与新版 `~/.zcode/commands/lxp-q.md` 后**重开 ZCode 会话**（未重开前旧会话仍为 7 工具 MCP 与旧命令，兜底行为如上第 3 步）。详细手册见 `design/设计实践/lxpsystem/7-验收/切片8-多区域锚点与笔记规范排版/运行.md`；切片 8 已于 2026-12-27 交付，最终全量交付与终检 `run.mjs` Pass 684 / Fail 0（19 套件，exit=0）、`check.mjs` exit=0、`check-tids all` `ok:true`；真实 8081 重启与真实用户级安装仍需按上述上线三步由主会话/用户执行。

#### 文献管理增强（切片 3，2026-12-26 交付）

> 前缀 `{prefix}` 同为 `/api/paper-library`（浏览器/本机脚本，actor=user）或 `/api/agent/paper-library`（MCP/ZCODE，actor=zcode）。全部新路由走 `auth`：本机回环免令牌，远程 `Authorization: Bearer <TOKEN>`；`READ_TOKEN` 只能调 GET（`/fetch-metadata`、`/search`、`/papers/:id/export` 可读），调用 `POST /fetch`、`POST /search/reindex` 返回 403 `read_only_token`；带外站 `Origin` 的无令牌请求返回 401。所有业务错误带数值 `status` 与 `code`，按显式状态码返回、不进入通用安全状态（`/safe` 保持 `false`）。实现：`app/paper-metadata.js`、`app/paper-search-index.js`、`app/server.js:1334-1535`；zip 复用 `app/paper-zip.js`（切片 4 预置未改）与 `app/server.js:1463-1485`；前端 `app/src/paper-library.js`（添加行/片段/导出）。验收记录见 `design/设计实践/lxpsystem/7-验收/切片3-文献管理增强/验收记录.md`。

**路由表**（`{prefix}` 后路径）：

| 方法 | 路径 | 请求 | 成功响应 | 主要错误 |
|---|---|---|---|---|
| GET | `/fetch-metadata` | query **恰好一个** `doi` 或 `arxiv` 非空字符串（两者同传、都缺、重复/数组参数均 `400 query_target_required`）；只读抓取，不落库、不写审计 | 200 `{metadata}` + `Cache-Control:no-store`；`metadata` 字段 `title`、`authors[]`、`year`（或 `null`）、`venue`、`doi`（小写裸 DOI 可空串）、`arxivId`（或 `null`）、`url`、`pdfUrl`（或 `null`，服务端固定 `https://arxiv.org/pdf/<id>`）、`abstract`、`source:"doi"\|"arxiv"` | 400 `query_target_required`；422 `invalid_doi`/`invalid_arxiv_id`（零外网）；404 `metadata_not_found`（不重试）；502 `metadata_parse_failed`（XML 含 `DOCTYPE`/`ENTITY` 或结构非法）/`metadata_fetch_failed`；504 `metadata_fetch_failed`（超时） |
| POST | `/fetch` | JSON 对象，**只允许** `{doi?:string, arxiv?:string, pdf?:boolean=false, tags?:string[]}` 四键且类型严格；`doi`/`arxiv` 去空白后恰好一个非空；未知键/类型错 422 `invalid_fetch_body`；顶层非对象（如 `null`）由 express.json 返回 400 `invalid_json` | 新建 201 `{paper, created:true, pdfAttached:boolean, pdfError?:string}`；命中未删 200 `{paper, created:false, deduped:true, pdfAttached:boolean, pdfError?:string}`；`paper` 为 publicPaper（含 `source`/`sourceId`/`pdf`/`pdfStatus`） | 400 `fetch_target_required`/`invalid_json`；422 `invalid_fetch_body`/`invalid_doi`/`invalid_arxiv_id`；409 `{error, code:"paper_in_trash", paperId}`（同键论文在 `_trash`）；404 `metadata_not_found`；502 `metadata_fetch_failed`/`metadata_parse_failed`；504 `metadata_fetch_failed` |
| GET | `/search` | query `q?`、`scope?`（`all` 默认 / `meta` / `note`）、`status?`、`pdfStatus?`、`tag?`（重复参数或逗号分隔，多标签 AND） | 200 `{papers, total}`；`q` 为空走原 `searchPapers` 行为（元素无 `matchedIn`/`snippets` 键）；`q` 非空时每项为 publicPaper + `matchedIn:string[]`（`title/abstract/tag/author/doi/venue/note` 子集）+ `snippets:[{noteId?, field:"note"\|"abstract"\|"title", text}]`（≤3 段、每段 ≤160 字符纯文本，`note` 片段带 `noteId`）；`Cache-Control:no-store` | 422 `invalid_scope` |
| POST | `/search/reindex` | 无 body 或 `{}` 均接受 | 200 `{ok:true, indexedPapers, indexedNotes, errors:[{paperId, noteId?, reason}], durationMs}`；强制全量重建纯内存索引，不改/不删/不隔离任何文件 | 401/403（`READ_TOKEN` 403 `read_only_token`） |
| GET | `/papers/:id/export` | query `includePdf?`：缺省/`1`/`true` 为 true，`0`/`false` 为 false，其他值 `422 invalid_include_pdf` | 200，Headers `Content-Type: application/zip`、`Content-Length`、`Content-Disposition: attachment; filename="lxp-paper-<paperId>.zip"`、`Cache-Control:no-store`；Body 为 zip | 404 论文不存在（JSON）；422 `invalid_include_pdf`/`layout_corrupt`/`links_corrupt`/`pdf_hash_mismatch`（JSON 非 zip） |

**抓取与去重规则（`POST /fetch`）**：

- **去重键**：规范化小写 DOI（`doi:<小写doi>` 作 `sourceId`）与 `sourceId`（arXiv 为 `arxiv:<无版本arxivId>`，如 `arxiv:1706.03762`、`arxiv:hep-th/9901001`；arXiv 带 `v2` 等版本输入归一到无版本 id）。本地预检先按 `sourceId`、再按 `normalizeDoiSafe(p.doi)` 匹配活跃论文；命中活跃直接返回 200 `deduped:true` 且**不再请求外网**，不改用户改过的标题/标签/状态；命中 `_trash` 直接 409 `paper_in_trash`（带 `paperId`）且零外网。
- **并发锁**：同一去重键的请求进程内 `fetchLocks` 串行；进锁后再查一次本地（活跃/回收站），未命中才抓元数据；抓回后按 `doi` 与 `sourceId` 交叉二次查重（支持 arXiv XML 含 `<arxiv:doi>` 与纯 DOI 双向命中，同一篇只建 1 次）。5 路同键并发结果为 `201 created:true` 1 次 + `200 created:false,deduped:true` 4 次、仅 1 个论文目录、外网请求 1 次。
- **元数据抓取预算**：Crossref `https://api.crossref.org/works/<encodeURIComponent(doi)>`、arXiv `https://export.arxiv.org/api/query?id_list=<encodeURIComponent(arxivId)>`；所有出向请求带 `User-Agent: lxp-paper-library/1`；超时 Crossref 10s / arXiv 12s / PDF 60s；429、5xx、网络错误最多重试 1 次（退避 500ms）；其他 4xx 与 404 不重试；响应文本 >10MB 拒绝。XML 解析前若含 `<!DOCTYPE` 或 `<!ENTITY` 直接 502 `metadata_parse_failed`（不展开实体）；`pdfUrl` 不读取 XML 内任何 `link`，固定为 `https://arxiv.org/pdf/<arxivId>`。
- **arXiv PDF 下载（仅 `arxiv` 来源且 `pdf:true`）**：GET `https://arxiv.org/pdf/<arxivId>`，`redirect:'manual'`，重定向仅允许 `https:` 且主机 ∈ `{arxiv.org, www.arxiv.org, export.arxiv.org}`，最多跟随 3 次；流式读取边读边累计，超过 `maxPdfBytes`（默认 100MB）立即中止并 `cancel` 流（413 `pdf_too_large`），收齐后校验前 5 字节 `%PDF-`（否则 422 `not_a_pdf`）。命中已有论文但 `pdf===null` 且同篇有 arXiv id 时，`pdf:true` 只补传 PDF、不重抓元数据；已有 PDF 不重复下载。
- **PDF 失败不丢论文**：下载/解析/上传失败全部捕获进响应的 `pdfError` 字符串（如 `pdf_too_large：…`、`not_a_pdf：…`、`pdf_redirect_forbidden：…`、`metadata_fetch_failed：…`），HTTP 仍为 201/200，`pdfAttached:false`，`paper.pdf===null`、`pdfStatus!=='ready'`，不留 `pdfs/` 半成品或临时文件；可用带 `pdf:true` 的同键请求重试补传。
- **副作用**：新建/补传成功后调用既有 `publishPaperEvent('paper-changed'|'pdf-changed')` 与 `markSearchDirty`（`app/server.js:359-372`），不新增 SSE 事件类型、不重复注册 `/events`。

**搜索与索引规则**：

- 索引是服务端进程内纯内存 Map（`app/paper-search-index.js`，不落盘、不写 localStorage、重启惰性重建）；每篇 Entry 预计算元数据（`title/abstract/tag/author/doi/venue`）与活跃笔记 `quote + body`；软删论文/软删笔记绝不入索引。
- 同步：写路由（论文/笔记/PDF/关系/布局/重锚/导入/清理/`POST /fetch`）成功后调 `markSearchDirty(paperId)`（或全量）；`GET /search` 带 `q` 时先确保 `papers/` 递归 `fs.watch` 监听已建（首次自动创建，监听事件按首段 `p_...` 标脏，无法识别时全量标脏）并 `await setImmediate`，再按 `paperId` 比较指纹：监听可用时先比快速指纹（`paper.json` mtime/size + `notes/` 目录 mtime），变化或 dirty 时再算完整指纹（`paper.updatedAt` + `paper.json` mtime/size + 每个 `notes/*.md` 的 `mtimeMs:size`），不同才重读正文；监听不可用/创建失败时 `quickFingerprintOf` 返回 `null`，每次按完整指纹校验。外部脚本原地改写/原子替换/新建/删除/改 `deletedAt` 的 `.md` 无需 `reindex` 即可被发现。
- 匹配：`q` trim 后按空白拆词（最多 20 个，全转小写）；`scope=meta` 仅查元数据拼接串、`scope=note` 仅查单条笔记 `quote + body`、`scope=all` 二者任一命中；**多词 AND 必须在同一笔记文本内全部出现才算笔记命中**（不跨笔记/跨论文拼接）；`matchedIn` 按 `title/abstract/tag/author/doi/venue` 顺序列实际含任一词的元数据字段，有笔记命中再加 `note`。`snippets` 先取至多 2 条命中笔记片段（`{noteId, field:"note", text}`，优先 `body` 找不到词时回退 `quote`），不足 3 段时补 1 条元数据片段（优先 `abstract` 再 `title`）；每段以命中位置前 60 字符到词后 90 字符裁切、按码点截 ≤160 字符、截断处加 `…`，纯文本不转义。
- 容错：单条 `.md` front matter 损坏或无法解析时跳过该笔记并记入 `errors`（`{paperId, noteId?, reason}`，`reason` 截 200 字符），不移动/不删除/不隔离文件、不进 safe；`reindex` 的 `indexedNotes` 只计成功入索引的活跃笔记；`GET /search` 不修改任何库文件。
- 性能实测（2026-12-26，500 篇 × 20 笔记 = 10,000 条，Windows 10 / Node v24.19.0 本机回环）：`reindex` 约 `10.7–11.1s`，50 次查询 `p50≈94–103ms`、`p95≈113–165ms`（`p95≤300ms` 门禁通过；`reindex` 与 `p50` 超出设计估计已记入验收记录/实测时间预算，非硬门禁）。

**单篇导出 zip 规则（`GET /papers/:id/export`）**：

- 包内条目：`manifest.json`（必有）、`papers/<paperId>/paper.json`（磁盘原字节）、`papers/<paperId>/links.json`（**必有**：磁盘存在且合法则原字节，含悬空关系；不存在则生成默认空关系 `{schema:"paper-links/1", paper:<id>, links:[], updatedAt:"1970-01-01T00:00:00.000Z"}`；存在但损坏/校验失败 422 `links_corrupt`）、`papers/<paperId>/layout.json`（仅磁盘存在时原字节；损坏 422 `layout_corrupt`；不存在则不写条目也不列入 manifest）、`papers/<paperId>/notes/<noteId>.md`（全部未软删笔记，`listNotes` 默认排除软删；软删笔记不导出）、`pdfs/<sha256hex>.pdf`（仅 `includePdf` 为 true 且 `paper.pdf` 非空时；读盘算 sha256 必须等于 `paper.pdf.id` 且文件名 hex 一致，不符 422 `pdf_hash_mismatch`；URL-only 或 `includePdf=0` 不含 `pdfs/`）。
- 打包：纯内存 STORE（method 0、UTF-8 文件名 flags `0x0800`）zip；条目名先过白名单校验（非空、≤1024 字节、不含控制字符/`\`/盘符、不以 `/` 开头、路径段不含 `.`/`..`，否则 422 `zip_slip`）；条目数 ≤20000、单条 ≤100MB、总包 ≤512MB；任意校验/读取失败返回 JSON 错误、不输出 zip、不改磁盘文件。
- `manifest.json` 固定 12 键：`schema:"lxp-paper-manifest/1"`、`formatVersion:1`、`scope:"paper"`、`paperId`、`paperLibrarySchema:"paper/1"`、`exportedAt`、`includePdf`、`includeDeletedNotes:false`、`papers:[{paperId,dir,noteIds(升序),hasPdf,pdfId}]`、`files:[{path,sha256(64 位小写 hex),bytes}]`（列出除 `manifest.json` 自身外全部条目，按 `path` 字典序升序）、`counts:{papers,notes,links,layoutNotes,pdfs}`、`skipped:[]`。
- 权限：`READ_TOKEN` 可 GET；不存在的论文 404 JSON；`includePdf=maybe` 等 422 `invalid_include_pdf`。

**文献库前端（浏览器）**：顶栏添加行 `.plb-fetch-box`（`#plbFetchInput` 占位「粘贴 DOI 或 arXiv 编号/链接」、`#plbFetchPdf` 复选「同时抓取 PDF」、`#plbFetchBtn`「添加」）：点击后本地预判（空/非法直接 toast、不发请求、保留输入），提交期间按钮 `disabled` 显示「添加中…」并防重复/错序，成功清空输入并刷新列表（toast 区分「已添加到文献库（PDF 已就绪/未就绪：…）」与「这篇已在库里（未重复新建）」），失败 toast「添加失败：<原因>（code）」并保留输入。搜索输入 250ms 防抖 + 请求序号闸门（旧响应不得覆盖新结果）；结果项下 `.plb-snippets`/`.plb-snippet` 仅用 `textContent`/`dataset` 渲染（带 `data-note-id`，点击有 PDF 论文经 `openReaderWindow` 新窗口打开 `/reader?paper=<id>&note=<id>`，URL-only 退回内嵌）；每项「导出」链接 `.plb-export-link` 用带鉴权的 `fetch` 取 Blob 后临时 `<a download="lxp-paper-<id>.zip">` 下载（不直读 localStorage）；侧栏 `#plbPaperStatus` 状态下拉改状态走 `PATCH /papers/:id`（带 `baseUpdatedAt`）。

**curl 示例**：

```bash
# 只查元数据（不落库；READ_TOKEN 可读）
curl -s "http://127.0.0.1:8081/api/paper-library/fetch-metadata?doi=10.1038/nature14539"
curl -s "http://127.0.0.1:8081/api/paper-library/fetch-metadata?arxiv=1706.03762"

# 抓取并入文献库（DOI 不自动下 PDF；arXiv 可带 pdf:true 自动下 arXiv PDF）
curl -s -X POST http://127.0.0.1:8081/api/paper-library/fetch \
  -H "Content-Type: application/json" -d '{"doi":"10.1038/nature14539","tags":["ml"]}'
curl -s -X POST http://127.0.0.1:8081/api/paper-library/fetch \
  -H "Content-Type: application/json" -d '{"arxiv":"1706.03762","pdf":true}'
# 再次提交同篇返回 200 {created:false,deduped:true,...}，不覆盖用户字段；在回收站返回 409 paper_in_trash

# 正文/元数据搜索与筛选叠加；强制重建内存索引
curl -s "http://127.0.0.1:8081/api/paper-library/search?q=attention&scope=all&status=reading&tag=ml"
curl -s "http://127.0.0.1:8081/api/paper-library/search?q=%E6%B3%A8%E6%84%8F%E5%8A%9B&scope=note"
curl -s -X POST http://127.0.0.1:8081/api/paper-library/search/reindex -H "Content-Type: application/json" -d '{}'

# 单篇导出 zip（默认带 PDF；includePdf=0 不带）
curl -s -o lxp-paper-p_<id>.zip \
  "http://127.0.0.1:8081/api/paper-library/papers/p_<id>/export?includePdf=1"
curl -s -o lxp-paper-p_<id>-nopdf.zip \
  "http://127.0.0.1:8081/api/paper-library/papers/p_<id>/export?includePdf=0"
# 校验包内文件与 manifest：核对 manifest.files[].sha256/bytes 与 zip 条目（或 unzip -l 查看布局）
unzip -l lxp-paper-p_<id>.zip
```

**自描述**：`GET /api/agent` 端点清单已含 `POST /api/paper-library/search/reindex`、`GET /api/paper-library/fetch-metadata?doi=|arxiv=`、`POST /api/paper-library/fetch`、`GET /api/paper-library/papers/:id/export`（`app/server.js:860-863`）。

#### PDF 页文本真实提取与 422 纠偏（切片 11，2026-12-28 已交付，终检 Pass 724 / Fail 0）

> 规则来源：契约 `design/设计实践/lxpsystem/5-契约/切片11-PDF页文本真实提取与422纠偏/`（DC11-1 至 DC11-3、OC11-1、IC11-1 至 IC11-3）与裁决 0A D-75。本节汇总现行契约口径；上方切片 6 小节表格中的 `/context/current`、`/pages-text` 与两条 MCP 只读工具行已同步更新，若其它历史段落提到「`pages-text` 笼统 PDF 解析失败」或「`includePages` 空 catch 静默省略」，均以本节与上方更新后的表格为准。**生效前提**：服务端行为需重启 8081 加载新 `app/paper-pdf-text.js` 与 `app/server.js`；MCP 新 `hintFor`/`description`/`pageTextError` 透传与新版 `/lxp-q` 模板需运行 `node tools/install-lxp-mcp.mjs` 并由用户重开 ZCode 会话（本节回填时工作流尚未在真实 8081 与用户目录执行这些上线步骤）。

- **解析器与运行时依赖**：`app/paper-pdf-text.js` 唯一导出 `extractPdfPagesText(buffer, opts = {})`（async，唯一 `export` 符号），内部懒加载 `pdfjs-dist/legacy/build/pdf.mjs`（精确版本 `pdfjs-dist@6.5.438`），支持 `/ObjStm` 压缩对象流与 XRef 流；`engines.node` 要求 `>=22.13.0`。`page.text` 由该页最终合法 `items` 的 `it.str` 按序拼接（前项 `hasEOL===true` 用 `\n`，否则 `' '`，整体 `.trim()`），与 `items` 1:1 同源同序；`rect` 为 `0..1` 左上原点且 `x2>x1, y2>y1`；空页 `text:''` 且附 `warning:'no_text'`（顶层 `warnings` 含 `'no_text:<page>'`）。`opts.maxCharsPerPage` 默认 20000（`server.js` 缓存层传 48000），只截 `text` 不截 `items`；`opts.pages` 传非整数元素时当前实现会做 `Number` 转换（复核遗留 low，HTTP 层由 `parsePagesTextQuery` 严格校验整数不受影响）。
- **HTTP `/pages-text` 精确契约**：`GET {prefix}/papers/:id/pages-text?pages=1,2&maxChars=16000` 成功为 200、`Cache-Control: no-store`、**恰 5 键** `{paperId, pdfId, totalPages, pages, warnings}`，`pages` 元素为 `{page, text, truncated}`。失败返回：
  - 404 `{error:'pdf_not_found', message:'论文没有 PDF'}`（无已登记 PDF）或论文不存在 404；
  - 422 `invalid_pages`（`pages` 缺失/非 1..10 个/含非数字/超 1..10000）与 `invalid_max_chars`（非 500..48000 整数）、422 `pages_out_of_range`（`message` 为 `请求页码全部超出 PDF 页数`）；
  - 提取失败（默认 422；`isValidHttpStatus` 接受整数 100..999 则保留该 `status`，非法值如 NaN 归 422——允许 1xx 属复核遗留 low-2，测试注入 1xx 会挂起响应至超时；见 `app/server.js:439-447`、`:541-550`）：`{error: code（默认 "invalid_pdf"）, message: 具体单行原因}`（响应体同时含 `code`（等于 `error`）），典型为 `PDF 损坏：缺少 %PDF- 文件头`、`PDF 损坏：缺少 %%EOF` 或 `PDF 页文本提取失败：<pdf.js 具体错误摘要>`（单行 ≤200 字符、不含磁盘绝对路径）。不再把解析异常吞成笼统「PDF 解析失败」，也不触发 `/safe`。
- **HTTP `/context/current` `includePages` 精确契约**：`GET {prefix}/context/current?includePages=1`（或 `includePages=true`）在 `pdfId != null` 且 `currentPage` 为整数时尝试取页文本（按 16000 截断）。成功附 `pageText: string` 且不附 `pageTextError`；提取失败仍返回 **200**，省略 `pageText`，附 `pageTextError: {code: 非空 code 默认 "invalid_pdf", message: 单行 ≤200 具体原因}`。内存选区槽 `selection`、`stale`、`ageSeconds` 与快照 `capturedAt` 均不受影响；不带 `includePages`（或值非 `1`/`true`）时即使提取器坏也不会写 `pageTextError`。
- **MCP 与 `/lxp-q` 422 纠偏（`tools/lxp-paper-mcp.mjs`）**：工具总数仍 **9**，`inputSchema` 参数定义与 `additionalProperties:false` 完全未变；仅 `paper_get_reading_context` 与 `paper_get_pages_text` 的 `description` 末尾各追加一句非选区提示（`tools/lxp-paper-mcp.mjs:35`、`:62`）。`hintFor`（`tools/lxp-paper-mcp.mjs:497`）422 按序为三条：`code==='invalid_pdf'` 给非选区精确串（`:514`）、`code==='pages_out_of_range'||code==='invalid_pages'` 给页码调整精确串（`:515`）、其它 422 保持 `锚点或参数不合法（422）：请修正参数或请用户在阅读器重新划词；不要自动改写 quote`（`:516`）。`errorResult` 的 `code`、`status`、`message` 原样来自 HTTP 响应（`httpErrorFromResponse` 读 `d.code || d.error` 与 `d.message`）。`paper_get_reading_context` 在 `includePages:true` 且响应含 `pageTextError` 时返回 `isError:false` 并透传 `{code,message}`（`tools/lxp-paper-mcp.mjs:578-585`）。
- **新版 `/lxp-q` 模板行为**：仓库模板 `tools/lxp-q.command.md`（当前 26 行 / 6,007 B；frontmatter 仍为 `description`、`argument-hint` 两键扁平，无 `allowed-tools`）第 15 行规定：当 `paper_get_pages_text` 返回 `isError:true` 且 `code='invalid_pdf'`，或 `paper_get_reading_context`（`includePages:true`）返回带 `pageTextError` 时，判定为 PDF 页文本提取失败而非选区问题——**禁止重复调用该取页文本工具、禁止换页重刷、禁止让用户重新划选文字**，直接用 `paper_get_question` 已返回的 `selectedText`/`quote`/`contextBefore`/`contextAfter` 讲解，并用一句话告知用户「这篇 PDF 的整页原文暂未提取成功，本次先按选中片段讲解」。**只有用户当轮明说「存/保存/写入/修改笔记」才写笔记**的规则不变。
- **两层生效与上线步骤**：8081 重启后旧 MCP 子进程请求 `/pages-text` 即已走新 pdf.js 提取器（ObjStm PDF 不再 422，`/lxp-q` 取页文本恢复）；MCP 新 hint/description/`pageTextError` 透传与新 `/lxp-q` 模板需主会话跑 `node tools/install-lxp-mcp.mjs`（写 `~/.zcode/cli/config.json` 与 `~/.zcode/commands/lxp-q.md`）并由用户重开 ZCode 会话后生效。完整上线五步、父 `cmd` 先停后启规程、Node/Docker 与回滚说明见 `design/设计实践/lxpsystem/7-验收/切片11-PDF页文本真实提取与422纠偏/运行.md` 与 `app/UPGRADE.md`。

#### 概念笔记、配色、阅读器标记联动与公式划词（切片 12，2026-12-28 已交付，终检 Pass 740 / Fail 0）

> 规则来源：契约 `design/设计实践/lxpsystem/5-契约/切片12-概念笔记标记联动与公式划词/`（DC12-1 至 DC12-4、OC12-1/2、IC12-1 至 IC12-3）与裁决 0A D-76。本节汇总现行契约口径；`app/server.js` 未改，notes/links/reanchor 复用既有路由；**生效前提**：8081 需重启加载新 store/schema/重锚与静态前端文件，用户需在浏览器 `Ctrl+F5` 强刷 `/app/` 与 `/reader`；`tools/lxp-paper-mcp.mjs` 已改，须运行 `node tools/install-lxp-mcp.mjs` 并由用户重开 ZCode 会话加载新 MCP 子进程（工作流未执行这些上线步骤，详见 `design/设计实践/lxpsystem/7-验收/切片12-概念笔记标记联动与公式划词/运行.md`）。

- **数据与 schema（`app/paper-library-store.js`、`app/schemas/paper-note.schema.json`）**：`paper-note/1` 版本号与 `required` 不变；`type.enum` 为 `["anchored","paper-summary","concept"]`（`app/schemas/paper-note.schema.json:34-40`）；`properties.color` 新增 `{type:"string",pattern:"^#[0-9a-f]{6}$"}`（`:134-137`，schema 文件 sha256 `4ddfdef706a8edea87086caa635b54f48fc578c908959f0a8ee24863e094957f`，T-181 pin 已按登记表 R5 同步）；front matter 白名单 16 键含 `color`（`app/paper-library-store.js:28-32`）。`color` 存盘写法 `color: "#rrggbb"`（双引号标量，不会成为 YAML 注释）；清空后不写该行、`noteView` 返回 `color:""`；`noteHash` 仅在 `color` 非空时纳入（`app/paper-library-store.js:2856`），**旧笔记 `contentHash` 与文件字节逐字节不变**（T-295、复核 5/5 真实旧笔记实测）。**前向兼容警告**：切片 12 之前的旧代码读到 `type:'concept'` 会因枚举未知报 422 `note.type 非法`，读到非空 `color:` 行会因未知 front matter 字段报 422 `front matter 含未知字段`（`listNotes` 会跳过，完整性检查报 `bad`）；回滚前必须清理/导出备份或恢复 `full-*` 备份（见 `app/UPGRADE.md` 与切片 12 `运行.md`）。
- **HTTP notes 规则（两套前缀一致，无新路由）**：
  - `POST /papers/:id/notes`：支持 `{type:'concept', body, summary?, tags?, contextTaskId?, color?}`；概念必须 `anchor:null`（可缺省或显式 `null`）、`pdfId:null`、`extraAnchors:[]`；非空 `anchor` → 422 `概念笔记不能带锚点`；非 null `pdfId`（直接读/迁移路径）→ 422 `note.pdfId 必须为 null（概念笔记）`；非空 `extraAnchors` → 422 `概念笔记不能带附加锚点`；`color` 非字符串 → 422 `note.color 非法`，非 `#rrggbb` → 422 `note.color 必须是 #rrggbb 格式`；成功 201 `{note}` 且 `note.color` 为归一后小写 hex（未设为 `""`）。默认不传 `type` 在 PDF 论文上仍要求 `anchor`（旧 422 不变），PDF 论文新建 `paper-summary` 仍 422（D-29 原文 `PDF 论文的笔记必须有锚点（不允许新增 paper-summary）`）。手动 HTTP 写入只跑 store 数据校验（`summary` 可空、短正文可建；手动宽松），不跑 NR 预检。
  - `PATCH /notes/:id`：支持 `color`（`"#rrggbb"` 设置、`""`/`null` 清空回自动色）；仍须同时带 `baseUpdatedAt` 与 `baseContentHash`（缺 400，冲突 409 `content_hash_mismatch`/`updated_at_mismatch`），`type`/`pdfId`/`paper` 不可改；成功后发既有 id-only SSE `note-updated` 并标搜索 dirty。
  - `GET /papers/:id/notes`、`GET /notes/:id`：每条响应恒带 `color` 字符串（缺省 `''`）；概念笔记同法返回；`?includeDeleted=1` 含 `_trash` 中软删概念笔记；软删→恢复保留 `type` 与 `color`。
  - `POST /papers/:id/reanchor/plan`：概念笔记项为 `{noteId, type:'concept', action:'keep', status:'keep', oldPage:null, newPage:null, confidence:'none', reason:'概念笔记无页锚点，保持不变'}`；`commit` 跳过概念笔记，其 `contentHash`/`updatedAt`/`color`/正文不变且不标 `stale`（`app/paper-reanchor.js:278-289`、`:388`）。
  - `POST /papers/:id/links` 等关系接口：概念笔记可作为关系端点（同篇、未软删）；五种类型与 `links.json` 不变；软删后进 `dangling`、恢复重现。
  - URL-only 首次上传 PDF：当且仅当存在带锚笔记（或非 `paper-summary`/`concept` 笔记）时阻塞；仅有概念笔记/旧总笔记不阻塞（`app/paper-library-store.js:2343-2349`）。
- **前端行为（不新增接口/消息类型/存储键）**：
  - 配色：`assignNoteColors` 按 `note.id` 升序给同组未软删笔记分配 12 色 `NOTE_PALETTE`，手动 `color` 优先占位，结果与输入顺序无关。PDF 锚点 `<path>` 在 `item.color` 非空时内联 `fill=hexToRgba(color,0.20)`、`stroke=hexToRgba(color,0.85)` 并设 `--note-color`（无 `color` 不内联覆盖，保持原粉色 CSS）；`.rdr-ball`、标记连线 `stroke`、画布便利贴、概念面板色点同取该色；画布卡片头色点与概念新建对话框提供 12 色 +「自动」popover，换色走 `PATCH /notes/:id` 带双 base，成功后 `refreshNotesFromServer({broadcast:true})` 经既有 SSE 刷新。编辑器 `setColor` 保存时仅在变化时 PATCH 带 `color`；`app/src/paper-editor-ops.js:262`、`:297` 透传 `color`。
  - 悬停：PDF 容器 `pointermove` 被动监听（`{passive:true}`）+ `computeHoverTargetAt` 数学命中，事件处理函数不 `preventDefault`/`stopPropagation`；命中切 `plr-note-hover`（`.plr-anchor-rect`/`.plr-anchor-path` 发光、`.rdr-ball`/`.plr-sticky`/概念项高亮），`pointerleave`/`mouseleave` 清除。`.plr-anchor-rect`、`.rdr-marker-links`、`.rdr-marker-link` 恒 `pointer-events:none`，不影响划词与工具条。
  - `/reader` 右侧标记：`.rdr-balls` 保留 `width:56px`（≤480px `44px`），`.rdr-ball` 仅带锚未软删笔记（非 `paper-summary`/`concept`）且 DOM/数量/编号不变；JS 按 PDF 当前视口锚点中心计算 `style.top`（`computeMarginMarkerLayout` 防重叠/边界），视口外标记 `hidden=true` 且不画连线；`.rdr-marker-links` SVG 只连可视标记到对应高亮右缘（同笔记色）；scroll/resize 用 rAF 合并 `syncMarginMarkers`，销毁/不可用视图取消 rAF 与监听。概念笔记放 `.rdr-concepts-toggle`/`.rdr-concepts-panel`/`.rdr-concept-item` 面板，点击只发既有 `open-canvas`（`focusNoteId` 为概念 id），`/reader` 仍只读 GET。
  - 概念卡：画布「＋概念」`#plrNewConceptBtn` 打开无选区新建对话框（`type:'concept'`、`anchor:null`、可选 `color`）；卡片头显示「概念」徽标并以正文一级标题/「概念笔记」作标题，不读 `anchor.page`；`drawArrows` 跳过无锚概念卡；关系连线沿用 `linksUI`。
  - 全连通与选区补全：`buildAnchorOutlinePath(rects)` 默认（未显式传有限非负 `opts.maxGapRatio`）经原精细桥 + MST 分量补桥输出 1 条闭合 `M…Z` 外环（式 (7) 7 矩形默认 M=1/Z=1；显式 `{maxGapRatio:6}` 仍 2 块；`RECTS_EQ6` 路径逐字不变；100 随机矩形 `<50ms`）；存储 `rects`/`quote`/`noteHash` 不变。阅读器 `readSelection` 保留原 `quote`/`selectedText`/上下文/跨页拒绝，`mergeLineRects` 后采集 `.textLayer span` 框调用 `augmentSelectionRects`（按行分组、每行独立包络 ±0.004、`xOverlapRatio > 0.15` 排除、本行 y 带与 ≥85% 覆盖判据），补入被 Range 漏掉的公式字形（式 (8) 恰补 2 积分号 + 2 下限，不串邻行与右侧式号）；补全异常 `try/catch` 回退原矩形。注：`3-接口契约.md:22-73` 仍为旧参考实现文字，现行实现为按行分组版（`app/src/paper-selection-augment.js:7-91`），以代码与 T-306/T-307 为准。
- **MCP 差量（仍 9 工具，`required`/`additionalProperties:false` 不变）**：

| 工具 | 切片 12 变更 | 行为 |
|---|---|---|
| `paper_write_note` | `properties.type.enum:['anchored','concept']`、新增 `color:{type:'string',maxLength:20}`；description 增概念句（原 `WRITE_RULE_SENTENCE` 禁令保留） | `type==='concept'`：带非空 `anchor` 或 `extraAnchors` → `isError:true` `invalid_params` 零 HTTP；`mode:'draft'` 返回 `{mode:'draft',persisted:false,draft:{paperId,type:'concept',body,tags,contextTaskId,summary?,color?},ruleCheck,hint}` 零 HTTP；`mode:'save'` 先 `validateAiNoteBody({body,summary,anchor:null,extraAnchors:[],type:'concept'})`（失败 `note_rule_violation` 零 HTTP 零落盘），通过后 POST `/api/agent/paper-library/papers/:paperId/notes` body `{type:'concept',body,summary?,tags?,contextTaskId?,color?}`（非空 `color` 才带）；不传 `type` 时走原 anchored 校验/POST 路径（不变）。注意 `inputSchema` 的 `anchor:{type:'object'}`/`color:{type:'string'}` 会在执行前拒绝显式 `anchor:null`/`color:null`（`invalid_params`；清空 `color` 用 `""`，复核 low 观察） |
| `paper_update_note` | 新增 `color:{type:'string',maxLength:20}`；description 增改色与概念无锚句 | `args.color !== undefined` 进 PATCH；合并预检按当前服务端笔记 `type==='concept'` 传 `type:'concept'`（否则沿用原 anchored 逻辑）；`color:""` 清空回自动色 |
| `paper_validate_note` | 新增 `type:{type:'string',enum:['anchored','concept']}`（`required` 仍 `['body']`） | 透传 `type` 给 `validateAiNoteBody`（缺省按 anchored 兼容旧调用）；零 HTTP |
| `paper_list_notes` | 项新增 `color` 字符串 | 概念项返回 `type:'concept'`、`page:null`、`color`、`anchorCount:0`、`extraPages:[]`（`quote` 为空，`quotePreview` 取正文前 120 字；复核 low 观察） |

- **规则文本**：`NOTE_RULES_VERSION` 仍 `'LXP_NOTE_RULES_V1'`；`NOTE_RULES_TEXT` 末尾追加「概念笔记补充：type 为 concept 的无锚点高维概念笔记，MCP 写入只强制 NR-01 标题与 NR-02 摘要（15–400 字），不要求 anchor、页码与 NR-03 原文依据，豁免 NR-04 挂载点对应；若正文含公式块仍遵守 NR-05 双轨式号与 NR-06 环境配对。」（`app/src/paper-note-rules.js:17`）。`validateAiNoteBody` 对 `type:'concept'` 跳过 NR-04，NR-07 对 `extraAnchors` 非空报「概念笔记不能带附加锚点」。
- **测试与门禁**：`app/tests/suite-slice12-notes-reader.mjs`（T-295 至 T-310，16 块）；脚本机器门禁 `run.mjs` Pass 740 / Fail 0（23 套件，T-127 至 T-310 每编号恰 1 块）、`check.mjs` exit 0、`check_refs.py` exit 0、`check-tids s12`/`all` `ok:true`；独立复核 2 轮 `clear=true`（4 条 low 观察不阻塞）；隔离浏览器验收 `pass=true`（端口 8331/8332）。完整上线四步、自检命令、回滚（含旧代码读新字段 422 注意）与排障见 `design/设计实践/lxpsystem/7-验收/切片12-概念笔记标记联动与公式划词/运行.md` 与 `app/UPGRADE.md`。

#### 通用错误信封

除文件流外，接口错误统一返回 JSON：`{error, code?, serverVersion?}`。ctx/页文本路由（`/context/*`、`/papers/:id/pages-text`，由 `ctxWrap` 包装）为兼容既有调用额外保留 `message`（中文原因）与 `error=code` 兼容键，并在有 `code` 时同时返回 `code`（等于 `error`）。body-parser 错误：非法 JSON → 400 `{error:"invalid json", code:"invalid_json"}`；请求体超限 → 413 `{error:"payload too large", code:"payload_too_large"}`；路径穿越/非法 id → 403/400；未授权 401 `{error:"unauthorized"}`；只读令牌写操作 403 `{error:"read_only_token", message:"这个令牌是只读的（READ_TOKEN）"}`；文献库处于通用安全状态时写操作 503 `{error:"文献库处于通用安全状态（safe）：已停止写入，请人工确认复位", code:"safe_state"}`。


---

### 3.13 订阅额度查询（`GET /api/quota`，切片 9；切片 10 修订）

> 本片新增路由是**单一顶层路径** `GET /api/quota`（`app/server.js:995-1005`），**没有** `/api/agent/quota` 别名，也不在 `{prefix}`（`/api/paper-library`）之下。切片 10 **未改** `app/server.js`（路由、`auth`、503 兜底与 `opts.quota` 注入 `app/server.js:385-396` 均沿用切片 9；`quotaEnv` 经 `app/server.js:390` 传给 `createQuotaClient` 的 `env`）。它不读写文献库或任务数据，只读服务端本机 ZCode 供应商配置并向三家官方额度接口发只读 GET，以及只从环境变量读取控制密钥向 OpenDesign 固定控制面端点发只读 GET。实现模块：`app/quota-provider.js`（切片 10 未改 `app/server.js`；升级时仍须同步根级 `app/quota-provider.js` 与前端 `app/src/quota-panel.js`/`app/src/chrome.css`）。**需重启 8081 的旧服务进程并在浏览器强刷后才会生效**（8081 未重启时访问 `/api/quota` 会 404；OpenDesign 还需启动环境注入 `OPENDESIGN_CONTROL_KEY`）。

```http
GET /api/quota
GET /api/quota?refresh=1
```

- **鉴权**：与 `GET /api/attachments` 同一套 `auth` 与 `apiWrap`：本机回环且无跨站 `Origin` 免令牌；远程请求需 `Authorization: Bearer <TOKEN>` 或 `Authorization: Bearer <READ_TOKEN>`；未带令牌的远程请求 401。`READ_TOKEN` 是 GET 只读令牌，调本 GET 接口返回 200（本片不为该功能开放任何写方法）。响应带 `Cache-Control: no-store`（路由在 `try` 之前即设置，200 与下面的 503 都带）。
- **查询参数**：`refresh` 仅当值为 `'1'` 或 `'true'` 时视为强制刷新（`app/server.js:998-999`）；其他查询参数一律忽略（尤其**不能**通过参数指定接口 URL、主机或配置目录，防 SSRF/路径注入）。
- **惰性读取与外呼**：`createApp` 创建客户端实例时不读配置文件、不发外呼；访问无关路由也不触发外呼。第一个 `/api/quota` 请求（或缓存过期/间隔满足后的下一次请求）才惰性读取配置并发请求。

**200 出参形状**（顶层恰好 8 个键；切片 10 起 `plans[].kind` 恒为 `"live"`、不再出现 Qwen/`kind:"link"` 计划，窗口恰 9 个键（原 7 键 + `period` + `windowStart`），并新增 `opendesign` 计划；示例中的数值/时间仅为说明）：

```json
{
  "ok": true,
  "fetchedAt": "2026-12-27T06:40:00.000Z",
  "ageSeconds": 12,
  "staleAfterMs": 60000,
  "refreshed": false,
  "minIntervalMs": 30000,
  "configFound": true,
  "plans": [
    {
      "id": "bigmodel",
      "provider": "智谱 GLM Coding Plan",
      "label": "智谱 GLM Coding Plan (PRO)",
      "kind": "live",
      "level": "PRO",
      "windows": [
        {
          "key": "tokens_5h",
          "name": "5 小时 Token",
          "usedPct": 20,
          "remainingPct": 80,
          "status": null,
          "resetsAt": "2026-12-27T12:00:00.000Z",
          "detail": null,
          "period": "h5",
          "windowStart": null
        },
        {
          "key": "tokens_weekly",
          "name": "每周 Token",
          "usedPct": 40,
          "remainingPct": 60,
          "status": null,
          "resetsAt": "2027-01-01T00:00:00.000Z",
          "detail": null,
          "period": "week",
          "windowStart": null
        }
      ],
      "tightestUsedPct": 40,
      "note": null,
      "error": null,
      "asOf": "2026-12-27T06:39:48.000Z"
    },
    {
      "id": "opendesign",
      "provider": "OpenDesign",
      "label": "OpenDesign (GO)",
      "kind": "live",
      "level": "GO",
      "windows": [
        {
          "key": "h5",
          "name": "5 小时额度",
          "usedPct": 9.7,
          "remainingPct": 90.3,
          "status": null,
          "resetsAt": "2026-12-27T16:38:50.000Z",
          "detail": null,
          "period": "h5",
          "windowStart": "2026-12-27T11:38:50.000Z"
        },
        {
          "key": "week",
          "name": "每周额度",
          "usedPct": 98.8,
          "remainingPct": 1.2,
          "status": null,
          "resetsAt": "2027-01-02T10:38:50.000Z",
          "detail": null,
          "period": "week",
          "windowStart": "2026-12-26T10:38:50.000Z"
        }
      ],
      "tightestUsedPct": 98.8,
      "note": "钱包余额 $1.10",
      "error": null,
      "asOf": "2026-12-27T06:39:48.000Z"
    }
  ]
}
```

- **顶层字段**：`fetchedAt` 为最近一轮外呼开始时间的 ISO 字符串；`ageSeconds` 为按服务端当前时间计算的整数秒；`staleAfterMs` 默认 `60000`（可注入覆盖）；`minIntervalMs` 默认 `30000`；`refreshed` 为 `true` 表示本次实际发起了一轮外呼或并入了进行中的一轮外呼，`false` 表示直接回缓存；`configFound` 表示是否在候选配置目录里读到过至少一个可解析的配置 JSON（**只表示 ZCode 配置，不受 OpenDesign 是否配置影响**；`plans` 非空时面板正常显示，不出现空态提示）。
- **缓存、最小间隔与单飞（纯内存，重启清空）**：
  - 距最近一轮开始 `< 60000ms` 的普通请求（`refresh` 非 1/true）直接回缓存（`refreshed:false`），不外呼。
  - `refresh=1`/`true` 且距最近一轮开始 `< 30000ms` 时也回缓存（`refreshed:false`）；超过 30 秒才重新外呼。
  - 有进行中的一轮（`inflight`）时，并发请求并入该轮（返回时 `refreshed:true`），同一时刻最多一轮外呼。OpenDesign 与三家共用同一 `snapshot` 缓存/最小间隔/单飞。
- **计划与窗口规则**：
  - `kind`：**恒为 `live`**。切片 10 已去掉 Qwen：不再产生 `kind:'link'` 计划，`QUOTA_ENDPOINTS` 无 `qwenConsole`，模块无 `linkPlan` 与 `qwen*` 供应商发现；即使本机配置里仍有 `qwen-coding-plan` 等 `qwen*` 条目也不会出现在 `plans` 或面板中。
  - 支持的 `id`：`bigmodel`（智谱 `https://open.bigmodel.cn` 或 `https://api.z.ai`，路径固定 `/api/monitor/usage/quota/limit`）、`kimi`（`https://api.kimi.com/coding/v1/usages`）、`opencode:<providerId>`（`https://opencode.ai/inference/go/v1/usage`，多个 `opencode-go-*` 配置同密钥自动合并保留先出现的 id）、`opendesign`（OpenDesign 套餐，见下）。
  - 既有三家请求头为 `Authorization: Bearer <key>`、`Accept: application/json`、`User-Agent: lxp-quota/1`，`redirect: 'manual'`（不跟随重定向），单请求超时默认 12000ms（覆盖响应头与 JSON 正文读取，超时同时 `abort`）。
  - **窗口字段（9 键）**：`key,name,usedPct,remainingPct,status,resetsAt,detail,period,windowStart`。`usedPct` 为 0–100 保留一位小数，`remainingPct` 为对应剩余百分比；`status` 为字符串或 `null`（上游报 `ok` 归一为 `null`）；`tightestUsedPct` 为所有窗口 `usedPct` 的最大值（无窗口为 `null`）；`period` 为 `'h5' | 'week' | 'month' | null`（周期，供前端画参考线）；`windowStart` 为 ISO 字符串或 `null`。`period` 映射：智谱 `tokens_5h→'h5'`、`tokens_weekly→'week'`、`mcp` 与其它 `tokens_<n>→null`；Kimi `limit_5h/limit_7d/limit_month_code/limit_month_total` → `'h5'/'week'/'month'/'month'`；OpenCode `rolling/weekly/monthly` → `'h5'/'week'/'month'`；既有三家 `windowStart` 恒为 `null`，仅 OpenDesign 给非空 `windowStart`。`lastGood` 失败回填用浅拷贝，保留这两键。
  - **OpenDesign 计划（切片 10 新增，`id:'opendesign'`、`provider:'OpenDesign'`、`kind:'live'`）**：
    - 凭据：**控制密钥只从服务端环境变量 `OPENDESIGN_CONTROL_KEY` 读取**（`trim` 后必须匹配 `/^vela_ctrl_[A-Za-z0-9_-]{8,}$/` 且不含空白）；`OPENDESIGN_WORKSPACE_ID` 可选（匹配 `/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/`，缺失或非法视为未配置、走解析）。**绝不读取 ZCode `provider_config.json` 的推理 Key（如 `new-provider`）作为控制密钥**。未设置/形态非法时不生成 `opendesign` 计划、不向 OpenDesign 发任何请求，其余三家照常。
    - 工作区解析：配置了合法 `OPENDESIGN_WORKSPACE_ID` 时直接使用；否则查客户端进程内存 `wsCache`（不写盘、不进快照，重启 8081 清空）；都没有时 GET `https://amr-api.open-design.ai/api/v1/workspaces/current`（请求头不带 `x-vela-workspace-id`），取 `activeWorkspaceId` 或 `workspaceId`（须匹配工作区 id 正则）并写入 `wsCache`。解析失败：非 200 按 401→`http_401`、403→`http_403`、429→`http_429`、5xx→`http_5xx`、其它→`workspace_unresolved`；返回非 JSON→`bad_json`；网络错/超时→`network`/`timeout`；200 但取不到合法 id→`workspace_unresolved`；此时不发 preflight/wallet。
    - 请求：URL 只由冻结常量 `QUOTA_ENDPOINTS.opendesignHost='https://amr-api.open-design.ai'` 与 `opendesignBasePath='/api/v1'` 加校验后 `encodeURIComponent(ws)` 拼出，固定打 `/workspaces/<ws>/billing/preflight` 与 `/workspaces/<ws>/wallet/balance` 两个只读 GET（工作区未知时先打 `/workspaces/current`）；头 `Authorization: Bearer <控制密钥>`、`Accept: application/json`、`User-Agent: lxp-quota/1`、`x-vela-workspace-id: <ws>`，`redirect: 'manual'`、不设 Cookie；preflight 与 wallet 并行，单请求超时与正文覆盖同上。**不能通过请求参数指定 URL/主机/配置目录**。
    - 归一化：`windowStart`/`resetsAt` 归一 ISO；`durationSeconds:18000` → `key:'h5'`、`name:'5 小时额度'`、`period:'h5'`；`604800` → `key:'week'`、`name:'每周额度'`、`period:'week'`；其它正整数 → `key:'window_<n>'`、`name:'<n> 秒窗口'`、`period:null`（前端因此不画参考线）。`usedPct = 已用积分/上限积分` 以 BigInt 计算并封顶 100、保留一位小数，`remainingPct=round1(100-usedPct)`；非法行（非正安全整数 `durationSeconds`、非 `/^\d{1,15}$/` 的积数字符串、`limitCredits` 为 0、非法 `resetsAt`）跳过。`level` 为 `codingPlan.tier` 大写或 `null`；`eligible` 为 `codingPlan.eligible !== false`；preflight 的 `workspaceId` 与请求工作区不一致或顶层/`codingPlan` 的 `workspaceMemberId` 类型非法时拒绝 preflight 数据，wallet 的 `workspaceId` 与请求工作区不一致或 `balanceUsd` 非合法金额字符串时拒绝 wallet 数据；两侧都给出 `workspaceMemberId` 但不一致时丢弃 wallet（保留 preflight 兜底余额）。`label`：`OpenDesign (<LEVEL>)` 或 `OpenDesign`。
    - 备注 `note`（多项用 ` · ` 连接，全空为 `null`）：`eligible === false` 或清洗后无窗口时写 `无生效套餐`（只加一次）；钱包有效时 `钱包余额 $x.xx`（`balanceUsd` 两位小数，如 `$1.10`、`$0.00`）；wallet 不可用但 preflight 带合法 `balanceUsd` 时写 `钱包余额 $x.xx（来自 preflight 兜底）`；两者都不可用则不写余额。
    - **独立降级**：preflight 成功但 wallet 请求失败（401/5xx/超时/网络/非 JSON）或 `workspaceId`/`workspaceMemberId` 不一致 → 计划 **`error: null`**，窗口照常显示，备注走 preflight 兜底（无兜底则只有非套餐提示或 `null`）；preflight 失败但 wallet 成功 → 计划仍带 preflight 的 `error`（窗口按上次成功回填，或从未成功时 `[]`），`note` 仍保留钱包余额文案；两侧都失败 → 走失败回填。preflight 成功才写 `lastGood`（只存 `{windows,level,note,asOf}`，**不含控制密钥**）；`wsCache` 不进快照。
  - 单计划失败时该计划 `error` 为 `{ "code": "...", "message": "..." }`：`code` 取值与固定中文 `message` 对应如下（**绝不拼接响应正文**）；OpenDesign 的 `http_401`/`http_403` 使用专属文案，其它计划沿用通用文案：

    | `error.code` | 固定 `error.message`（通用） | OpenDesign 专属 `error.message` |
    |---|---|---|
    | `http_401` | `订阅密钥无效或已过期` | `控制密钥无效或已过期，请重新授权` |
    | `http_403` | `订阅密钥没有访问权限` | `控制密钥无权读取该工作区额度` |
    | `http_429` | `订阅查询过于频繁，请稍后再试` | （同通用） |
    | `http_5xx` | `订阅服务暂时不可用` | （同通用） |
    | `http_other` | `订阅接口返回异常状态`（含 404 等其它非 200 与被重定向） | （同通用） |
    | `timeout` | `订阅查询超时` | （同通用） |
    | `network` | `订阅查询网络连接失败` | （同通用） |
    | `bad_json` | `订阅接口返回数据格式异常` | （同通用；含 preflight 身份不符） |
    | `workspace_unresolved` | —（仅 OpenDesign） | `无法解析 OpenDesign 工作区，请检查控制密钥与权限` |

    本次失败但以前成功过的计划：`windows`/`level`/`note` 回填上一次成功数据、`asOf` 为上次成功时间；从未成功的失败计划 `windows:[]`、`asOf:null`。单个计划失败**不影响**其它计划，也不会让整个接口返回非 200。之后成功取数时 `error` 恢复为 `null`。

- **503 整体异常**：只有当 `app.locals.quotaClient.snapshot(...)` **整体 reject/抛错**（客户端自身异常，正常单计划失败不会走到这里）时才返回 **503**：

  ```json
  { "error": "quota_unavailable", "message": "订阅额度暂不可用" }
  ```

  不附带任何内部错误栈、异常 message、配置路径或密钥细节。

- **密钥不出服务端（硬保证）**：三家 API 密钥只从本机 ZCode 配置文件（`credentials.json` 非 `enc:` 明文条目、`config.json` 的 `builtin:bigmodel-coding-plan`/`builtin:zai-coding-plan` options.apiKey、`provider_config.json` 的 `providerRules[].config.access.apiKey`）读入服务端内存；OpenDesign 控制面密钥只从环境变量 `OPENDESIGN_CONTROL_KEY` 读入；两者均仅在单轮请求局部变量里用于外呼请求头；**任何层级都不出现 API 密钥、`enc:` 密文内容、控制密钥、配置文件路径或本机用户主目录路径**。`lastGood` 与 `cache` 只存脱敏后的计划数据（windows/level/note/asOf），`wsCache` 只存工作区 id 与解析时间戳，不写日志、不落盘。
- **Docker / 无 ZCode 配置时的空态**：当所有候选基目录都读不到任何可解析的 `provider_config.json`/`credentials.json`/`config.json`（标准 Docker 容器、未装 ZCode 的服务器等）且未配置 `OPENDESIGN_CONTROL_KEY` 时，接口返回 **200** 而不是 500/503：

  ```json
  {
    "ok": true,
    "fetchedAt": "2026-12-27T06:40:00.000Z",
    "ageSeconds": 0,
    "staleAfterMs": 60000,
    "refreshed": true,
    "minIntervalMs": 30000,
    "configFound": false,
    "plans": []
  }
  ```

  此情形下 `plans` 为空数组，不做任何外部网络请求；前端 `#quotaPanel` 显示灰色虚线空圆环与提示「**未找到本机 ZCode 供应商配置（仅桌面本机部署可用）**」。若没有 ZCode 配置但环境注入了合法 `OPENDESIGN_CONTROL_KEY`，则 `configFound:false` 而 `plans` 含 `opendesign` 计划，面板正常显示该计划（不出现空态提示）。切片 10 去 Qwen 后，`qwen*` 配置不再产生任何 `kind:'link'` 或空占位计划。
- **前端调用与参考线说明**：前端 `app/src/quota-panel.js` 在挂载时即调一次 `GET /api/quota` 画右上角圆环，展开面板时按 `ageSeconds` 与 `staleAfterMs`（上限 60s）判断是否需要再取，打开期间每 300000ms 轮询一次；强制刷新按钮调 `/api/quota?refresh=1`；带鉴权头走 `sync.js` 的 `authHeaders`。切片 10 起每个周/月窗口行在进度条内画匀速使用参考刻度 `.qp-ref`（`left=(100−ref)%`、title「匀速使用参考：此刻应剩 X%」），小字追加「· 参考 X%（领先/落后 N 个点 / 接近参考）」；5 小时、MCP、`period:null` 或无 `resetsAt` 不画；`referenceRemaining(win, nowMs)` 优先用 `windowStart` 起止差、否则周 7 天/月日历月回推，只看时间字段；每次渲染用 `nowFn()` 现算，不落盘（详见 `7-验收/切片10-额度面板二期/运行.md` 与 `6-构建/切片10-额度面板二期/3-实现.md`）。Qwen 控制台链接行已随 Qwen 删除。另外前端对 `/reader?paper=...` 链接做了捕获阶段委托（`app/src/reader-window.js`），普通左键点击会优先走按篇复用窗口 `lxp-reader-<paperId>`。

**自描述端点清单对齐**：`GET /api/agent`（`app/server.js:821`）返回的端点清单 `endpoints` 数组已追加如下一行（位于 `app/server.js:842`），`curl http://127.0.0.1:8081/api/agent` 可读到（读该清单本身不触发额度外呼）：

```json
{ "method": "GET", "path": "/api/quota", "desc": "本机 Coding Plan 订阅额度快照（READ_TOKEN 可读；密钥不出服务端）" }
```

## 4. ZCODE 标准工作流

1. `GET /api/agent/tasks?q=<标题/code/id>` → 拿到 `taskId`。
2. 论文：`zotero_search_items` / `zotero_add_item` / `zotero_batch_update`（MCP）→ 拿到 `zoteroKey`。
3. `POST /api/agent/attachments`（kind=paper）→ 任务↔论文落库。
4. 交付物：在 workspace 生成文件 → `POST /api/agent/files`（raw）→ 落库。
5. 笔记：本机 `POST /api/agent/notes {taskId}` → 拿 `absPath`（远程/READ_TOKEN 不返回 `absPath`，改用 `relPath`）→ 原子写正文（不要自己拼路径）。
6. `GET /api/attachments?taskId=...` 复核。
7. app 刷新/悬停 `?`/点卡片角标即可看到；附件区只读，笔记展开即读。

> 任务附件模型（`kind:paper`）仍只存 Zotero key/元数据，PDF 由 Zotero 打开；文献库（路线 A，§3.12）由 LXP 自己保存 PDF 与笔记。app 的 `📄N · 📎M` 角标来自 summary；
> 没有附件的任务块显示一个安静的 📎，点开对话框会给出任务代码与任务 id（方便 ZCODE 按 id 挂东西）。

---

## 5. 迁移现有论文

现有 `papers/task-papers.json`（1 task / 5 papers）可通过：

```bash
node papers/migrate-to-lxp.mjs
```

脚本把每个 paper POST 到 `/api/agent/attachments`；幂等（同 taskId+zoteroKey 更新）。迁移后 app 的论文面板/角标改读 LXP 附件库，`task-papers.json` 不再作为前端数据源。

两点注意（2026-11-18 迁移时遇到）：

- sidecar 里的 Zotero 字段名是 `key`，接口要 `zoteroKey`——脚本两者都认。
- sidecar 是旧快照，任务可能已被删除/重建（本次 P1-W1 就已被删）。任务不存在时脚本报错并给出提示；
  用 `LXP_FALLBACK_TASK=<现有任务id>` 重跑可把论文暂挂到仍然存在的上级分支：

  ```bash
  LXP_FALLBACK_TASK=2999192842665990 node papers/migrate-to-lxp.mjs
  ```

  备注里会写明“原任务已删除，暂挂到 …”，之后再 `POST` 到新任务（同 zoteroKey 会新建一条，
  旧记录用 `DELETE /api/agent/attachments/<id>` 解掉）。

  想直接把所有论文改挂到某个任务（比如实际读文献的那个 Wood 块），用 `LXP_TASK`：

  ```bash
  LXP_TASK=1794966334134004 node papers/migrate-to-lxp.mjs   # P2-W1 读 5–8 篇…
  ```

  2026-11-18 的最终落点：任务树重构后，5 篇挂在执行区
  `E1 总览综述 5 篇…`（taskId `4581252636082177`，编号 `3.1.2.1`）；
  之前挂过的分支/P2-W1 节点都随树重构删除，对应记录已解绑。


---

## 6. 备份

```bash
node deploy/backup-lxp-data.mjs
```

把 `DATA_DIR` 下的 `data.json`、`attachments.json`、`files/` 复制到 `DATA_DIR/backup/full-<时间戳>/`（或 `LXP_BACKUP_ROOT`），并把文献库 `paper-library/`（默认仓库顶层，`PAPER_LIBRARY_ROOT` 可覆盖）复制到同一目录下的 `paper-library/`，默认保留最近 10 份；文献库根不存在时脚本报错退出，不会静默跳过。每次成功备份会在 `full-<时间戳>/manifest.json` 写入逐文件 `path/sha256/bytes` 清单（`schema:"lxp-full-backup/1"`，含 `counts` 与 `includes.paperLibrary`），在 `.partial-full-*` 改名为 `full-*` 之前写好；恢复脚本 `deploy/restore-lxp-data.mjs --from <full-*>` 发现 `manifest.json` 会先在 staging 前逐文件校验，篡改/缺文件/多未声明文件非 0 退出且 live 不动（无 manifest 的旧备份走兼容校验）。应用内“导出 JSON”仍然只是任务数据，不含交付物文件。

服务端自己的滚动备份（每次写入前保留旧档）按时间分级保留——最近 20 份全留、每天一份留 30 天、每周一份留 12 周
（`app/backup-retention.js`）。落点由 `BACKUP_DIR` 决定：不设在 `DATA_DIR/backup/`；`deploy/docker-compose.yml`
里设成了独立的 `lxp-backup` 卷。全量备份脚本可用 `LXP_BACKUP_ROOT=/app/backup` 指到同一个卷。

---

## 7. 限制与注意

- raw 上传上限 200MB（`express.raw`），超大文件后续改流式/分片；文献库 PDF 上传/重锚 plan 上限 100MB，导入 zip 上限 256MB（§3.12）。迁移默认 `dryRun:true`、清理默认 `dryRun:true`。
- copy 文件按 `sha256` 去重；同一文件挂多个任务会共享内容，但每条附件记录独立。
- 删除任务不会自动删文件；当前不做自动 GC。需要清理时手动查 `attachments.json` 的引用。
- 服务端对整包写入做**结构性校验**（节点是对象 / 有数字 id / id 不重复）：不合的文档返回 400 `invalid_document`。
- 写接口返回 **503** = 附件清单处于故障态（见 §3.9），不是重试能解决的问题：先看 `/api/agent/health` 的 `manifestError`，
  修复或恢复 `attachments.json` 后再继续，不要试图用重复 POST "顶过去"。
- link 模式只适合“服务端能访问的同一台机器/共享盘”；跨设备请用 copy。
- 不要把 `TOKEN`、`DATA_DIR`、`DELIVERABLES_ROOT` 暴露到公网；Zotero Local API `23119` 不要暴露。
- `attachments.json` 和 `files/` 一起备份；只备份 data.json 会丢交付物。文献库另存 `paper-library/`，已由 `deploy/backup-lxp-data.mjs` 一并备份。
