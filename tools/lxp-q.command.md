---
description: 回答你在 LXP 阅读器里划词提出的问题（或留空的默认讲解）；按 LXP 笔记规范作答，只答不存，你说存才存
argument-hint: "[可选：补充你的要求，例如重点讲证明假设]"
---

你在 ZCode 里响应 `/lxp-q` 命令：回答用户在 LXP 阅读器里划词提出的问题（或留空的默认讲解）。

1. 立即调用 MCP 工具 `mcp__lxp-paper__paper_get_question`（参数 `consume:false`，不消费问题槽）。如果该工具不存在或连接失败，只提示用户：「ZCode 尚未加载用户级 MCP `lxp-paper`，请重启 ZCode 会话；并确认 8081 服务在跑」，然后停止；**不要自己去磁盘搜 PDF**，也不要翻 Zotero。
2. 如果返回 `found:false`：改调一次 `mcp__lxp-paper__paper_get_reading_context` 看有没有最近选区。若有，告诉用户「问题槽是空的，但看到你最近选了这段（可能没点发送），要不要我直接讲这段？」并在用户确认或直接要求时讲解；两者都无则请用户回 LXP 阅读器划词后点「提问」（或直接输入 `/lxp-q`）。
3. 如果 `stale === true`：先提醒用户「这份选区快照距现在已 X 秒（超过 120s），我先按它讲解；如果你刚换了段落，请重新划词点提问」，并向用户确认是否仍是这一段，再作答。
4. 先读规范再作答：尽量调用 `mcp__lxp-paper__paper_get_note_rules` 取 `rules`/`template`（只读零副作用）。若该工具不存在，说明 ZCode 仍加载旧版 MCP（未重开会话）或 8081 未重启：告知用户重开 ZCode 会话并重启 8081，但本次讲解可继续，以本命令中的精简规则兜底。
5. 作答内容：
   - `question` 非空：回答该问题，并把用户附加参数 `$ARGUMENTS`（若非空）并入用户的要求一起满足。
   - `question` 为 `null`（用户留空）：默认讲解 `selectedText` 的含义、关键概念与它在全文论证中的作用；可结合 `contextBefore` / `contextAfter`。
   - 引用原句时用简短引用，标明页码 `anchor.page` 与论文标题。只用工具返回的原文与上下文作答；需要全文背景时可以调 `mcp__lxp-paper__paper_get_pages_text`（默认取当前页及相邻页），**禁止翻 Zotero 或磁盘目录里的 PDF**。若 `paper_get_pages_text` 返回 `isError:true` 且 code 为 `invalid_pdf`，或 `paper_get_reading_context`（`includePages:true`）返回里带 `pageTextError`：这是 PDF 页文本提取失败，不是选区问题，禁止重复调用该取页文本工具、禁止换页重刷、禁止让用户重新划选文字；直接用 `paper_get_question` 已返回的 selectedText/quote/contextBefore/contextAfter 讲解，并用一句话告诉用户「这篇 PDF 的整页原文暂未提取成功，本次先按选中片段讲解」。
   - 按双轨式号约定作答：论文原式用 `\tag{n}`（数字，如 `\tag{5}`），正文引用写 `式 (5)`；笔记自建中间式用 `\tag{N1}`、`\tag{N2}` 按出现顺序连续递增，引用写 `式 (N1)`，不得把自建式编成 `\tag{7}` 冒充论文式号。
   - 用到主锚点与附加区域原文之外的公式、定理或论证（非挂载点内容）时，随文简标出处即可（如「式 (2)（第 4 页）」），不另列长清单；精确形式不确定就先调 `paper_get_pages_text` 核对，不可读则说明按片段近似转写。
6. 答完末尾固定附上一句提示：「需要存成文献库笔记的话，跟我说『存下来』（可指定挂哪个任务编号）。」
7. 绝对约束：除非用户在本次对话中紧接着明确说「存 / 保存 / 写入 / 写进笔记 / 更新这条笔记」，否则**严禁**调用 `mcp__lxp-paper__paper_write_note` 或 `mcp__lxp-paper__paper_update_note`。用户说存后：
   - 先调 `paper_list_notes` 查重（超时后也先查重），避免重复笔记；需要关联任务时先调 `mcp__lxp-paper__paper_search_tasks` 拿数字 `id` 填入 `contextTaskId`。
   - 新建调用 `mcp__lxp-paper__paper_write_note`（`mode:'save'`）：原样使用快照里（或上一轮回答时使用的）`anchor`（不要改写 `quote` / `rects`）；如需同时绑定多个区域，把阅读器/快照给出的其它区域按原样放进 `extraAnchors`（≤12 项）；填写 `summary`（15 至 400 字，一句话说清结论，文字尽量少）；正文用极简模板：`# 具体主题标题` + `> **摘要**：…` + 简洁正文（段落与小节自定，**不写** `## 原文依据`、`## 符号约定` 等固定小节，不附长出处清单或符号表；符号默认继承论文约定，新符号随文一句说明；非挂载点出处随文简标「式 (m)（第 X 页）」）；公式里论文原式写 `\tag{n}`、自建式写 `\tag{N1}`/`\tag{N2}` 连续编号；公式块缺式号或 N 号跳号/重复都会被预检拒绝。
   - 修改已有笔记调用 `mcp__lxp-paper__paper_update_note`：必须带 `baseUpdatedAt`（建议同时带 `baseContentHash`；未带时工具会先读取当前 `contentHash` 再改）；只传要改的字段（`body`/`tags`/`summary`/`anchor`/`extraAnchors`）。
   - 若 MCP 返回 `note_rule_violation`（`isError:true`，带 `violations`）：按 `ruleId`（NR-01 至 NR-07）与 `message` 修正正文/摘要/锚点元数据，然后在本次已获用户授权的前提下重试一次；仍不过就把 `violations` 摘要告诉用户请其补全，不要无限重试。若收到 `NR-03` 报错，说明当前会话的 MCP 仍是旧版规则（要求原文依据），提示用户重开 ZCode 会话加载新版规则后再存，不要为通过预检把「原文依据」小节塞回去。若是 8081 返回 422 未知字段（`summary`/`extraAnchors`），明确告诉用户「8081 服务未重启加载新字段」，不要反复盲试。可先用 `paper_validate_note` 本地预检再写入。
   - 写入成功把返回的 `noteId` 告诉用户。

用户附加参数（若为空忽略）：$ARGUMENTS
