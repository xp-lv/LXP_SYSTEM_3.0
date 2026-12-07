# LXP 附件 API（ZCODE 写入 · app 只读）

> 版本：v1 ｜ 2026-11-18 ｜ 服务端：`app/attachments-store.js` + `app/server.js`
> 定位：**ZCODE 是主要工作者**；Zotero MCP 维护论文，LXP 附件 API 维护“任务 ↔ 论文/交付物”；
> LXP 是任务信息与交付物的存储；app 只读展示。

---

## 1. 数据在哪

| 内容 | 位置 |
|---|---|
| 任务树 | `DATA_DIR/data.json`（既有，不改 schema） |
| 附件清单（唯一事实源） | `DATA_DIR/attachments.json` |
| 交付物副本 | `DATA_DIR/files/<sha256>/<name>`（内容寻址，不可变） |
| 旧清单备份 | `BACKUP_DIR/attachments-*.json`（按时间分级保留：最近 20 份 / 30 天 / 12 周） |
| 已有大文件/文件夹（可选） | `DELIVERABLES_ROOT` 下，只存相对路径（link 模式） |

- `DATA_DIR` 默认 `app/data`，可用环境变量覆盖。
- `DELIVERABLES_ROOT` 不设置时，link 模式返回 400；copy 模式不受影响。
- 论文 PDF **不复制进 LXP**；Zotero 是文献库。LXP 只存 Zotero key + 元数据快照 + 状态。

---

## 1.5 怎么“知道”有这个 API

三层，按可靠性排序：

1. **工作区指令** `AGENTS.md`（仓库根）：ZCode 每次开会话都会把工作区 `AGENTS.md` 载入上下文，
   里面写了“涉及论文/交付物时走 LXP 附件 API”和最小流程。这是 ZCODE 自动知道的主通道。
2. **服务自描述**：`GET /api/agent` 返回端点清单 + `docs` 路径 + 鉴权说明；`GET /api/agent/health`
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
```

返回：

```json
{
  "taskId": 1794966334134000,
  "papers": [{ "id": "...", "zoteroKey": "A2YKYVJ7", "title": "...", "authors": "...",
               "year": 2025, "venue": "Sensors", "doi": "10.3390/...", "status": "unread",
               "zoteroOpen": "zotero://select/library/items/A2YKYVJ7", "note": "..." }],
  "files":  [{ "id": "...", "storage": "copy", "name": "E1-matrix.csv", "size": 94,
               "mime": "text/csv", "sha256": "...", "downloadUrl": "/api/files/...?exp=...&sig=...",
               "note": "..." }],
  "links":  [],
  "counts": { "papers": 1, "files": 1, "links": 0 },
  "version": 10
}
```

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
  "note": "P1 方法综述"
}
```

- `status`: `unread | reading | read | skipped`。
- 同一 `taskId + zoteroKey` 重复 POST 会更新字段，不会重复成两条。
- `attachmentKey` 有值时 `zoteroOpen` 变成 `zotero://open-pdf/...`。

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

返回 `{ok, version, filesDir, deliverablesRoot, manifestFile, manifestError}`。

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

---

## 4. ZCODE 标准工作流

1. `GET /api/agent/tasks?q=<标题/code/id>` → 拿到 `taskId`。
2. 论文：`zotero_search_items` / `zotero_add_item` / `zotero_batch_update`（MCP）→ 拿到 `zoteroKey`。
3. `POST /api/agent/attachments`（kind=paper）→ 任务↔论文落库。
4. 交付物：在 workspace 生成文件 → `POST /api/agent/files`（raw）→ 落库。
5. `GET /api/attachments?taskId=...` 复核。
6. app 刷新/悬停 `?`/点卡片角标即可看到；附件区只读。

> 论文 PDF 仍由 Zotero 打开；LXP 不存 PDF。app 的 `📄N · 📎M` 角标来自 summary；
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

把 `DATA_DIR` 下的 `data.json`、`attachments.json`、`files/` 复制到 `DATA_DIR/backup/full-<时间戳>/`，默认保留最近 10 份。应用内“导出 JSON”仍然只是任务数据，不含交付物文件。

服务端自己的滚动备份（每次写入前保留旧档）按时间分级保留——最近 20 份全留、每天一份留 30 天、每周一份留 12 周
（`app/backup-retention.js`）。落点由 `BACKUP_DIR` 决定：不设在 `DATA_DIR/backup/`；`deploy/docker-compose.yml`
里设成了独立的 `lxp-backup` 卷。全量备份脚本可用 `LXP_BACKUP_ROOT=/app/backup` 指到同一个卷。

---

## 7. 限制与注意

- raw 上传上限 200MB（`express.raw`），超大文件后续改流式/分片。
- copy 文件按 `sha256` 去重；同一文件挂多个任务会共享内容，但每条附件记录独立。
- 删除任务不会自动删文件；当前不做自动 GC。需要清理时手动查 `attachments.json` 的引用。
- 服务端对整包写入做**结构性校验**（节点是对象 / 有数字 id / id 不重复）：不合的文档返回 400 `invalid_document`。
- 写接口返回 **503** = 附件清单处于故障态（见 §3.9），不是重试能解决的问题：先看 `/api/agent/health` 的 `manifestError`，
  修复或恢复 `attachments.json` 后再继续，不要试图用重复 POST "顶过去"。
- link 模式只适合“服务端能访问的同一台机器/共享盘”；跨设备请用 copy。
- 不要把 `TOKEN`、`DATA_DIR`、`DELIVERABLES_ROOT` 暴露到公网；Zotero Local API `23119` 不要暴露。
- `attachments.json` 和 `files/` 一起备份；只备份 data.json 会丢交付物。
