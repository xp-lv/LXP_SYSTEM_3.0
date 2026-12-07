# AGENTS.md — LXP 仓库工作约定

## 这个项目是什么
LXP 任务树（vanilla ES modules + Express，无构建步骤）。运行时数据在 `app/data/`，不进 git。
任务树是唯一事实源；论文 / 交付物通过**附件库**挂到具体任务块上。

## 任务涉及「论文 / 文献 / 交付物 / 附件」时
ZCODE 是主要写入者；**LXP 附件 API 是唯一写入口**。不要直接改 `app/data/data.json`
或 `app/data/attachments.json`（服务端有内存态与备份，直改会打架）。

- 服务地址：`http://127.0.0.1:8081`（本机回环免令牌；远程/隧道要 `Authorization: Bearer $TOKEN`）
- **任务编号**：`字母.数字…` 形如 `C.1.2.1`。**首位字母 = 顶层目标（树）**：第 1 棵=A、
  第 2 棵=B…（26 棵后接 AA）；后面每级是子节点位置（1..n），严格按树，
  探索区/执行区/探针各占一级。用户说 `C.1.2.1` 时直接
  `GET /api/agent/tasks?q=C.1.2.1` 拿到 id（编号查询是精确匹配；旧全数字 `3.1.2.1`
  也能解析，首位数字按树序号换算成字母）。编号随节点移动/插入变化，以当前查询结果为准。
- **自描述入口**：`GET /api/agent` 返回端点清单；`GET /api/agent/health` 返回数据目录/版本
- 完整契约：`AI-DOC/LXP-AGENT-API.md`（字段、状态机、限制都在这）

标准流程：
1. `GET /api/agent/tasks?q=<标题 / 编号 / id>` → 拿到任务数字 id（Wood 块优先，不要挂到分支上）
2. 论文：Zotero MCP（`zotero_search_items` / `zotero_add_item` / `zotero_batch_update`）→
   `POST /api/agent/attachments`，`kind=paper`，带 `zoteroKey` + 元数据快照
3. 交付物：先在 workspace 里把文件生成好 →
   `POST /api/agent/files?taskId=<id>&name=<文件名>`（raw body，≤200MB，服务端算 sha256 去重）
4. 复核：`GET /api/attachments?taskId=<id>`
5. app 端**只读**：刷新页面就能在该任务块看到 `📄N · 📎M` 角标与附件清单

注意：
- 论文 PDF 留在 Zotero，LXP 只存 key + 元数据 + 阅读状态；不要往 LXP 搬 PDF
- `DELETE` 是软删：清单移除，文件保留；删任务不会自动删附件
- 改挂任务：`LXP_TASK=<目标任务id> node papers/migrate-to-lxp.mjs`
- 改数据前先备份：`node deploy/backup-lxp-data.mjs`（data.json + attachments.json + files/）

## 代码约定
- 前端写入统一走 `app/src/mutations.js`，不要旁路直接改 `data` 树，也不要在它之外调用 `touch()`
  （`tests/check.mjs` 有规则守着）。缺原语就先在 `mutations.js` 里加
- 模块间通信用 `app/src/store.js` 的事件（`store.on` / `store.emit`），不要用字符串注册表或 `window` 上的自定义事件
- 新增节点字段不需要到处登记：撤销快照按规则自动收录（`app/src/rules.js` 的 `isAtomicField`）；
  下划线开头的字段视为界面状态，不进快照也不存档
- 封锁 / 方法冻结机制已整体删除（2026-11）；终态分支只读（R106）对所有写原语强制
- 单测：`node app/tests/run.mjs`；架构规则：`node app/tests/check.mjs`。两者都必须全绿
  （退出码 0）——CI 与 `deploy/Dockerfile` 都会运行它们，不绿则构建失败；有失败先修再提交
- 不要把 `TOKEN`、`DATA_DIR`、`DELIVERABLES_ROOT`、Zotero Local API（23119）暴露到公网
