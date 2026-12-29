# paper-library · LXP 论文库

> 状态：**切片 1、切片 2 与切片 5 已交付（切片 2、切片 5：2026-12-24）**。这里是路线 A（LXP 自建文献库）的运行时存储位置；存储层 `app/paper-library-store.js`、API `/api/paper-library/*`、最小文献库 UI、PDF 阅读器、便利贴画布、手动编辑器、关系连线与本地恢复（`app/src/paper-library.js`、`app/src/pdf-reader.js`、`app/src/paper-link-model.js`、`app/src/paper-links-save.js`、`app/src/paper-links-ui.js`、`app/src/paper-local-recovery.js`、`app/src/paper-canvas-math.js`、`app/src/paper-editor*.js`）、独立阅读器页与双窗口联动（`app/reader.html`、`app/src/reader-window.css`、`app/src/reader-page.js`、`app/src/paper-live-channel.js`）已落地。Zotero 迁移、导出在后续切片（切片 2 验收记录见 `design/设计实践/lxpsystem/7-验收/切片2-便利贴画布与关系/验收记录.md`；切片 5 验收记录见 `design/设计实践/lxpsystem/7-验收/切片5-双窗口阅读与画布联动/验收记录.md`）。

## 定位

LXP 自己的文献库，取代 Zotero 的运行时角色。PDF、论文元数据、阅读状态、碎片笔记、便利贴布局都在这里；Zotero 只做一次性迁移，不再作为运行时依赖。

## 目录结构

```
paper-library/
├── papers/
│   └── p_<uuid>/
│       ├── paper.json          # 论文元数据、状态、PDF 引用
│       ├── notes/
│       │   └── pn_<uuid>.md    # 一条笔记一个 Markdown 文件
│       ├── layout.json         # 便利贴布局（每篇论文一份）
│       └── links.json          # 笔记之间的关系
├── pdfs/
│   └── <pdfId>.pdf             # pdfId = sha256；一篇论文最多一个 PDF
├── _trash/                     # 软删
├── _quarantine/                # 坏文件隔离
├── _audit/                     # 审计日志
└── README.md
```

## 存储规则

- **论文主键**：`p_<uuid>`，稳定；DOI/URL 只是字段，不当主键。
- **PDF**：内容寻址 `pdfId = sha256`；不可变；一篇论文只有一个版本。
- **笔记**：每条一个 `.md`，front matter 存锚点/元数据，正文是 Markdown。
- **锚点**：`page` + `rects[]` + `quote` + `section`；归一化坐标；支持多行选区。
- **布局**：每篇论文一份 `layout.json`（`paper-layout/1`）；便利贴位置/尺寸/层级、画布平移缩放、展开状态。校验范围：`canvas.zoom` 0.1–8、`x/y` ±20000、`w/h` 1–200、`z` 0–1e9、条目 ≤5000，`additionalProperties:false`（`app/paper-library-store.js:50-58,2966-3013`，`app/schemas/paper-layout.schema.json`）。保存整份覆盖，必须带 `baseUpdatedAt`（缺 400 `missing_base_updated_at`；无文件时该基准为首写默认时间 1970-01-01T00:00:00.000Z，不符 409 `updated_at_mismatch` + `serverVersion.updatedAt`）（`saveLayout` `app/paper-library-store.js:3029-3076`）。越界/非法 422 `layout_out_of_range`，条目超量 422 `layout_too_many_notes`；文件损坏时 `GET` 回默认布局并带 `corrupt:true`/`layoutCorrupt:true`，保存 422 `layout_corrupt` 且不覆盖原文件（`readLayout :3014-3027`）。`POST /api/paper-library/papers/:id/layout/reset` 需 `{confirm:true}`（缺 400 `confirm_required`；文件正常或不存在 409 `layout_not_corrupt`），把坏文件复制进 `_quarantine/<paperId>__layout.json`、写 `quarantine` 审计，再写回默认布局（`app/server.js:720-726`，`resetLayout` `app/paper-library-store.js:3092-3109`，副本与审计 `:3078-3091`）。
- **关系**：每篇论文一份 `links.json`（`paper-links/1`，逐条增删改不做整份覆盖，D-33）；存便利贴之间的箭头/标签；锚定箭头从 `anchor` 实时算，不存。一份文件的字段：`{schema:"paper-links/1", paper, links:[...], updatedAt}`，每条 `{id:"l_<uuidv4>", from, to, type, label, createdAt, updatedAt}` 必填且不得有多余字段（`app/schemas/paper-links.schema.json`、`normalizeLinks` `app/paper-library-store.js:3180-3228`）。`type` 为 `supports/refutes/extends/depends/cites` 五类有向关系（起点→终点，箭头画在终点），`label` 纯文本、首尾空白去除、≤200 字符；每篇 ≤2000 条、文件 >1MB 拒绝（常量 `:44-48`）。端点须为同篇未软删笔记（`noteIdSets :3135-3171`；损坏笔记按文件名仍算端点，不连带把合法 `links.json` 判坏）；不允许自环与同 `(from,to,type)` 重复。读取 `GET /papers/:id/links` 返回 `{links, updatedAt, dangling, corrupt}`：文件不存在=空图+基准时间 1970、`corrupt:false`；损坏=空图+基准 1970、`corrupt:true`（不覆盖原文件）（`getLinks :3230-3251`，`app/server.js:728-731`）；`GET /papers/:id` 同时返回 `links, linksUpdatedAt, linksCorrupt, danglingLinkIds, layoutCorrupt`（`app/server.js:560-576`）。写路由：`POST /api/paper-library/papers/:id/links {from,to,type,label?}` → 201 `{link, updatedAt}`（`createLink :3301-3387`）；`PATCH /api/paper-library/links/:id {type?,label?,baseUpdatedAt}` → 200 `{link, updatedAt}`（`updateLink :3389-3456`）；`DELETE /api/paper-library/links/:id {baseUpdatedAt}` → 200 `{deleted:true, link, updatedAt}`（`deleteLink :3458-3489`）；同一套经 `/api/agent/paper-library/*`（actor=zcode）挂出（`app/server.js:728-754,767-768`）。错误码：缺 `from/to/type`（创建）或缺要改的 `type`/`label`（更新）400（无 `code`）；缺 `baseUpdatedAt`/`updatedAt`（改/删）400 `missing_base_updated_at`（`assertBase` `:403-427`）；改/删 base 不符 409 `updated_at_mismatch` + `serverVersion.updatedAt`；422 `links_corrupt`（坏文件期间所有写与按 id 改删都拒绝）、`link_endpoint_missing`（不存在/已软删/跨论文/格式非法）、`link_self_loop`、`link_type_invalid`、`link_duplicate`、`link_label_too_long`、`link_limit_exceeded`、`label` 非字符串或未知字段（422 无 code）；审计 `create/update/delete` 带 `paper`、`link`、`actor`、前/后 hash（`audit` `:3641-3663`）。`POST /api/paper-library/papers/:id/links/reset {confirm:true}` 需确认（缺 400 `confirm_required`；文件不存在/未损坏 409 `links_not_corrupt`），把坏文件复制进 `_quarantine/<paperId>__links.json`、写 `quarantine` 审计，再写回空图（`app/server.js:748-754`，`resetLinks :3491-3512`）；损坏期间原文件字节不动，不要手工覆盖，优先从备份恢复。悬空（X-19）：笔记软删不清连线，`dangling` 列出这些连线 id；恢复笔记后自动不再是悬空；`GET /integrity` 的 `links` 统计合法关系文件数、`danglingLinks` 每项 `{paper, link, missing[]}`，损坏 `links.json` 进 `bad`（`what:"links"`）并复制进 `_quarantine/`（`integrityCheck :3541-3639`，`app/server.js:762-765`；`READ_TOKEN` 或通用安全状态只报告不写隔离/审计）。
- **URL-only 论文**：`pdf: null`；只允许论文级总笔记（`anchor: null`）。
- **PDF 论文**：新增笔记必须有锚点；不允许新增无锚点笔记。URL-only 时期已有的 `paper-summary` 在论文上传 PDF 后保留可读/可改（见 0A D-29）。
- **替换/移除 PDF**：切片 1 不支持直接替换，已有 PDF 再次上传返回 409（`pdf_exists`）；尚无 PDF 时已有锚点笔记也阻止上传（`notes_exist`）；有任意笔记（含 `_trash`）时禁止移除 PDF（409）；无笔记论文可移除 PDF 引用（`pdfs/` 内容文件保留）。完整“重新导入 + 重锚”流程在切片 4。
- **浏览器本地恢复（切片 2，不入库不进备份）**：只由 `app/src/paper-local-recovery.js` 读写 localStorage（`app/tests/check.mjs`「存储单拥有者」具名豁免）：本会话快照 `lxp.plr.recover.<paperId>`、待处理快照队列 `lxp.plr.recover.pending.<paperId>`（从旧到新，旧对象自动包装为数组）、编辑草稿 `lxp.plr.draft.<paperId>.<noteId>`；单篇快照+草稿合计 ≤1MB，节流 1s，草稿保留 7 天；写不下时提示一次不抛异常。恢复只重放新建连线，待存改删进 `manualLinks` 清单不自动重放；打开阅读器把本会话残留挪到队尾，恢复/丢弃只移除队首；恢复按「先写后删」提交，装不下时队首保留并提示保存成功前不要刷新；「隔离并重置」走关闭→重置→重开（0A D-43 至 D-45，`app/src/paper-local-recovery.js:16-20,237-320`，`app/src/paper-library.js:693-723,724-787`）。
- **双窗口阅读与画布联动（切片 5，2026-12-24）**：独立阅读器页由静态窄路由 `GET /reader` 与 `/reader/` 下发 `app/reader.html`（`app/server.js:238-240`；无内联脚本/样式/importmap、同全站 CSP、不开 `app/` 根静态目录；`deploy/Dockerfile:46` 复制 `reader.html`）。文献库中有 PDF 的论文点标题（`.plb-item`，`app/src/paper-library.js:1117-1125`）、「打开阅读」`#plbOpen`（`:1290-1293`）或侧栏笔记直达 `.plb-note-item`（`:1311-1316`）改为 `window.open('/reader?paper=<encodeURIComponent(paperId)>[&note=<encodeURIComponent(noteId)>]', '_blank')` 新窗口阅读器（`openReaderWindow` `:2983-2997`；被拦截 toast 一次、不弹画布）；URL-only 论文保持原内联行为。画布没有单独入口（无「画布」页签/按钮），只能由阅读器点「＋笔记」/纸团/PDF 高亮框经实时通道 `open-canvas` 在 LXP 内以 `openReader(paperId, focusNoteId, {mode:'canvas-remote'})` 浮层打开，可点「×」关闭、阅读器保持、可再点「笔记」重开并绑定新画布实例；`openReader` 第三参 `opts.mode` 默认 `'embedded'`（`app/src/paper-library.js:1378-1623`，`:1379`），`'canvas-remote'` 不建本地 pdf.js、显示远端状态条、新展开便利贴默认 10×6 格、点 `#n`/引文发 `goto-anchor`、悬停发 `hover-anchor`；常驻桥接 `installReaderBridge` 幂等（`:3420-3474`，`app/src/views.js:12,50-52` 调用一次）。实时通道 `app/src/paper-live-channel.js`（频道 `lxp-paper-live-v1`、11 种白名单消息、BroadcastChannel 优先 + `lxp.plr.live.` 前缀临时键 `storage` 兜底、模块内零 fetch；64KB 上限在 `send`/`deliver` 闸门，`:352-423`）；阅读器控制器 `app/src/reader-page.js` 只经 `apiGet` 发 GET（`:190-215`）、不写服务端、不 import `paper-library.js`、只读 `lxp_token`（`readerHeaders` `:35-44`）、不写 localStorage；断连/通道不可用时双方各自本地模式、画布仍写服务端，不进 safe（X-20）。`app/tests/check.mjs:57-61`「存储单拥有者」为 `paper-live-channel.js`（仅 `lxp.plr.live.` 前缀临时键、写后即删）与 `reader-page.js`（只读 `lxp_token`）追加具名豁免；服务端数据文件 schema 与目录结构不变，本片新增的运行时行为不改变 `paper-library/` 下文件格式。

## 备份与迁移

- 整个 `paper-library/` 目录一起备份；PDF、笔记、布局、关系、审计都在内。`node deploy/backup-lxp-data.mjs` 的全量备份已纳入仓库顶层的 `paper-library/`（`PAPER_LIBRARY_ROOT` 可覆盖来源目录），与该脚本现有的 `data.json` / `attachments.json` / `files/` 备份放在同一个 `full-<时间戳>/` 下。
- 导出（切片 3 导出 API / 切片 4 导出包）：单篇论文 zip（`paper.json` + `notes/` + `layout.json` + `links.json` + 可选 PDF + manifest）；切片 1 验收不含导出（T-33/T-34、DP-10 归切片 3/4）。
- Zotero 迁移（切片 4）：一次性导入元数据 + PDF；`sourceId = zotero:<key>` 只留对照，不进运行时模型；不迁移 Zotero 子笔记/PDF 批注。
- 恢复（安全流程）：**不要先删除或手工覆盖 live 的 `paper-library/`、`files/`，也不要先清空数据卷，不要手工把备份复制回 live**。先停服务（Docker：`docker compose -f deploy/docker-compose.yml down`，不要加 `-v`），然后用 `deploy/restore-lxp-data.mjs --from <备份目录>/full-<时间戳>` 恢复 `data.json`、`attachments.json`、`files/` 与整个 `PAPER_LIBRARY_ROOT`：脚本先校验备份并复制到 live 同盘的隐藏 staging 目录，再校验 staging，全部就绪后才把 live 目标 rename 到 `.restore-previous-*` / `.paper-library-restore-previous-*` 留作回退，最后把 staging 原子换入 live；复制或交换中途失败会回滚，live 数据保持原样（详见 `deploy/部署方案.md` 的“恢复”与 `deploy/restore-lxp-data.mjs:7-15,176-270`）。启动服务并验证正常后，再按脚本输出手动清理 `.restore-previous-*` / `.paper-library-restore-previous-*`；崩溃残留 staging 下次运行脚本时自动清理。Docker 正式环境在仓库根目录用 `--user root` 运行恢复脚本，并设置 `RESTORE_OWNER="$(id -u app):$(id -g app)"`，把恢复出的文件属主设回 `app:app`（`USER app` 容器才可写）。切片 4 的备份清单/manifest 缺项验收（T-46）再增加 manifest 校验。

## 与仓库的关系

- `paper-library/` 是运行时数据，**不进 git**（`.gitignore` 已忽略内容，仅保留本 README）。
- 默认位置就是仓库顶层的 `paper-library/`；可用 `PAPER_LIBRARY_ROOT` 覆盖到别的盘。
- Docker 正式镜像固定 `PAPER_LIBRARY_ROOT=/app/data/paper-library`（挂在 `/app/data` 的卷键 `lxp-data` 上，实际卷名 `deploy_lxp-data`，见 `deploy/Dockerfile`、`deploy/docker-compose.yml` 与 `deploy/部署方案.md`）；开发 compose 同样用 `/app/data/paper-library`（卷键 `dev-data`，实际卷名 `deploy_dev-data`，见 `deploy/docker-compose.dev.yml`）。
- `deploy/backup-lxp-data.mjs` 已把整个 `paper-library/` 纳入全量备份；恢复必须用 `deploy/restore-lxp-data.mjs`（staging+rename+回滚，先停服务，不要手工复制回 live；Docker 用 `--user root` + `RESTORE_OWNER`，见 `deploy/部署方案.md` 的“恢复”）。

## 设计文档

- [设计实践/lxpsystem](../design/设计实践/lxpsystem/0-导读.md)
- 设计理论：[design_theory](../design/design_theory/device_control_software_architecture_analysis.md)
