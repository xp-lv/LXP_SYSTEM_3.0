# 5 · AI 系统与 lxp 的基础设施契约

> 定位：定义**独立 AI 系统**与 **lxp 规划系统**之间的接口层与职责边界——
> 两边各拥有什么、通过什么通信、谁确认、谁执行。
>
> 四个前提（本轮拍板，2026-11-08）：
> ① AI **可改可删**（不只是建）；
> ② **分支也可以分配日期**（不只探针/任务块）；
> ③ **有读接口**（快照）；
> ④ **缓冲层宿主在 lxp**——AI 的一切写接口都是**写提案（缓冲层）**，不是写正式数据。
>
> 承接 [4-AI工作区助手](./4-AI工作区助手.md)（变更集模型）与
> [2-系统AI需求明确](./2-系统AI需求明确.md) N3（提案层）；
> 本文把宿主拆分定死：**对话在 AI 系统，变更集在 lxp**。
>
> 状态：〔接口契约 · v1〕2026-11-08。

---

## 一、职责边界：谁拥有什么

| 东西 | 宿主 | 说明 |
|---|---|---|
| **正式规划数据**（树/分支/任务/探针/日期） | lxp | 唯一真相源；只有"人确认"能改变它 |
| **缓冲层**（提案/变更集/批注/修订） | lxp | 提案是一等持久对象；lxp 渲染幽灵卡、提供确认 UI |
| **确认动作** | 人，在 lxp UI 内 | 逐项/本批/本页/全部；lxp 内部执行 + undo |
| **对话**（消息流/模式/意图） | AI 系统 | lxp 只透传存一个不透明的 `conversationId` |
| **Prompt / 模型 / 意图路由 / 上下文装配** | AI 系统 | 方法论编码在这里 |
| **修订生成**（批注→改提案） | AI 系统 | 读批注 → 生成修订 → `PATCH` 回 lxp 缓冲层 |

**两条铁律**：

1. **AI 的一切写都是写提案**——`create/update/delete/assign` 是提案里的动作词汇，
   不是独立端点；AI 永远无法表达"直接写正式层"（403，不是纪律问题，是接口不存在）。
2. **确认永远发生在 lxp**——AI 系统里没有确认按钮；它通过读接口/事件感知结果。

---

## 二、总架构与数据流

```
┌────────────────── AI 系统（独立部署）──────────────────┐
│  对话 UI · 意图路由 · Prompt 库 · 模型适配               │
│  上下文装配（快照+提案缓存） · 修订生成器 · 重试/幂等      │
│  对话存储（自己的 DB）                                    │
└───────┬───────────────────────────────┬────────────────┘
        │ ① GET snapshot / proposals     │ ④ SSE/轮询 事件
        │ ② POST/PATCH/DELETE proposals  │    （确认/拒绝/批注）
        ▼                               ▲
┌────────────────── lxp 规划系统 ─────────┴───────────────┐
│  /api/ai/v1/*（AI 网关：鉴权·校验·限流·幂等）              │
│  缓冲层（提案存储 + 幽灵卡渲染 + 确认 UI）                  │
│  正式层（单写通道 · undo · 派生）                          │
└─────────────────────────────────────────────────────────┘
```

**三条主数据流**：

```
提案流：AI 读快照 → POST 提案批次 → lxp 存 pending + 页面出幽灵卡
        → 人在 lxp 确认 → lxp 内部执行（原子批+undo）→ 状态回写 → AI 感知

批注流：人在幽灵卡上批注 → AI 轮询/收到事件 → 生成修订
        → PATCH 该条提案 → 人再审 → 确认

陈旧流：正式数据变化 → dataRevision 变 → AI 携旧 baseRevision 提交
        → 409 + 当前版本 → AI 重取快照 rebase → 重新提交
```

---

## 三、接口总览

全部挂 `/api/ai/v1`，Bearer Token 鉴权（AI 专用 token，权限 = 缓冲层读写 + 只读快照）。

| 组 | # | 端点 | 方法 | 用途 |
|---|---|---|---|---|
| **读** | R1 | `/snapshot` | GET | 正式规划快照（含 dataRevision） |
| | R2 | `/proposals` | GET | 缓冲层提案列表（含批注/状态，可按 status 过滤） |
| **写缓冲** | W1 | `/proposals` | POST | 提交一个提案批次（≤50 条变更，一个页面） |
| | W2 | `/proposals/changes/{id}` | PATCH | 修订单条变更（批注后 AI 改提案） |
| | W3 | `/proposals/changes/{id}` | DELETE | 撤回单条变更 |
| | W4 | `/proposals/batches/{id}` | DELETE | 撤回整个批次（仅 pending） |
| | W5 | `/proposals/changes/{id}/annotations/{aid}/reply` | POST | 回复"疑问"类批注（不改 payload） |
| **事件** | E1 | `/events` | GET(SSE) | 可选；v1 可用轮询 R2 替代 |

> 端点一共 8 个。**没有** `confirm`、没有直写正式层的端点——确认是 lxp UI 里人的动作。

---

## 四、读接口

### R1 · GET /snapshot

返回全量正式状态（单人系统，数据量小，不分页）。

```json
{
  "dataRevision": "rev-1042",
  "savedAt": 1731020400000,
  "goals": [
    {
      "id": 8, "title": "发出第一篇论文",
      "branches": [
        {
          "id": 101, "title": "数据采集", "certainty": "exploratory",
          "assign": { "month": "2026-11" },
          "children": [
            { "id": 205, "kind": "task", "title": "设备标定", "hours": 4,
              "assign": { "week": "2026-W45" },
              "deps": [204] },
            { "id": 206, "kind": "probe", "title": "试采集能否稳定复现？",
              "question": "同一参数下连续 3 次偏差是否 < 阈值？",
              "buy": "method", "goCond": "3 次偏差<阈值→参数冻结",
              "stopCond": "偏差>阈值且调参无收敛→换方案",
              "assign": { "day": "2026-11-10" } }
          ]
        }
      ]
    }
  ],
  "capacity": { "2026-11": { "plannedHours": 38, "capHours": 60 } }
}
```

- `dataRevision`：正式数据每次变更单调递增；AI 提案时必须携带（见 W1）。
- `certainty`：`certain | exploratory`（AI 系统的分类标签，lxp 透传存储）。

### R2 · GET /proposals?status=pending

```json
{
  "batches": [
    {
      "id": "b-77", "conversationId": "c-3", "page": "macro",
      "contextRef": { "goalId": 8 },
      "baseRevision": "rev-1042",
      "status": "pending",
      "changes": [
        {
          "id": "ch-301", "action": "create_branch",
          "target": { "tempId": "t1", "parentRef": { "goalId": 8 } },
          "payload": { "title": "投稿包准备", "certainty": "certain" },
          "rationale": "覆盖成功标准'论文可投'，部件刀清单型",
          "risk": "low", "status": "pending",
          "annotations": [
            { "id": "a-9", "kind": "correction", "text": "改名：投稿材料包",
              "status": "open", "at": 1731020500000 }
          ]
        }
      ]
    }
  ]
}
```

---

## 五、写缓冲接口

### W1 · POST /proposals（核心端点）

请求：

```json
{
  "clientBatchId": "uuid-1",
  "conversationId": "c-3",
  "page": "macro",
  "contextRef": { "goalId": 8 },
  "baseRevision": "rev-1042",
  "changes": [
    {
      "clientChangeId": "uuid-2",
      "action": "create_branch",
      "target": { "tempId": "t1", "parentRef": { "goalId": 8 } },
      "payload": { "title": "投稿包准备", "certainty": "certain" },
      "rationale": "…", "assumptions": ["…"],
      "dependsOn": []
    },
    {
      "clientChangeId": "uuid-3",
      "action": "create_probe",
      "target": { "tempId": "t2", "parentRef": { "tempId": "t1" } },
      "payload": {
        "title": "期刊选择", "question": "哪些期刊匹配本文贡献？",
        "buy": "method", "goCond": "锁定 3 个候选", "stopCond": "无匹配→改投会议",
        "hours": 2
      },
      "rationale": "…", "dependsOn": ["uuid-2"]
    }
  ]
}
```

响应（201）：

```json
{
  "batch": { "id": "b-77", "status": "pending", "changes": [
    { "id": "ch-301", "clientChangeId": "uuid-2", "status": "pending" },
    { "id": "ch-302", "clientChangeId": "uuid-3", "status": "pending" }
  ]},
  "warnings": [
    { "changeId": "ch-301", "code": "duplicate_title",
      "message": "已存在同名兄弟分支" }
  ]
}
```

- `clientBatchId` 幂等：重复提交返回首次结果。
- `warnings` 不阻断（查重、容量超载等提示）；`errors` 才阻断（见第七节）。
- `tempId` 只在批次内有效；确认执行时 lxp 按依赖顺序解析成真实 id。

### W2 · PATCH /proposals/changes/{id}（批注后修订）

```json
{
  "payload": { "title": "投稿材料包" },
  "revisionNote": "按批注 a-9 改名",
  "resolvedAnnotationIds": ["a-9"],
  "affectedChangeIds": []
}
```

- 只改这一条（及显式声明的受影响条目）；**不允许静默改兄弟**。
- 修订后 `status` 回 `pending`，版本 +1，历史留痕。

### W3/W4 · 撤回

- 单条撤回：该 change 从批次移除，进历史。
- 整批撤回：仅 `pending`/`partially-confirmed` 可撤；已确认条目不可撤（走 lxp undo）。

### W5 · 回复疑问类批注

- 批注 `kind=question` 时，AI 用此端点回答（纯文本），不改 payload；
- 批注自动转 `answered`；若回答引出修改，再走 W2。

---

## 六、变更动作与 payload 规范

动作词汇一共 10 个（3 建 + 3 改 + 3 删 + 1 配日期）：

| action | target | payload 必填 | payload 可选 |
|---|---|---|---|
| `create_branch` | parentRef（goalId 或父分支） | `title` | `certainty`、`note` |
| `create_probe` | parentRef（分支/探针/任务下） | `question`、`stopCond` | `title`、`buy`（method 或 goal）、`goCond`、`hours`、`due` |
| `create_task` | parentRef（分支/探针/任务下） | `title` | `hours`、`doneCriterion`、`due` |
| `update_branch` | id 或 tempRef | 任一可改字段 | `title`、`certainty`、`note` |
| `update_probe` | 同上 | 任一 | `title`、`question`、`buy`、`goCond`、`stopCond`、`hours`、`due` |
| `update_task` | 同上 | 任一 | `title`、`hours`、`doneCriterion`、`due` |
| `delete_branch` / `delete_probe` / `delete_task` | id 或 tempRef | — | `reason`（建议必填） |
| `assign_date` | id 或 tempRef（branch/probe/task 皆可） | `granularity`（month/week/day）、`value` | `reason` |

**字段语义**：

- `doneCriterion`：完成判据**文本**——提案标注，不改变"完成=手动勾选"语义；
- `certainty`：AI 的确定/探索分类，透传存储，供审阅与后续转化；
- `delete_*`：级联删除子树，恒 `risk=high`，只能逐项确认；
- `assign_date`：三档粒度；月 `"2026-11"`、周 `"2026-W45"`、日 `"2026-11-08"`；
  分支配日期 = 批量语义（lxp 内部实现，如批量给其下未排期任务赋月）。

**风险分级（lxp 网关判定）**：

| risk | 条件 |
|---|---|
| `high` | 一切 `delete_*`；单批 `assign_date` > 20 条 |
| `medium` | `update_probe` 改 `question/stopCond`；`update_*` 改 `certainty`；单批变更 > 20 条 |
| `low` | 其余 |

---

## 七、校验规则（lxp 网关，纯代码不靠 AI 自觉）

POST /proposals 时逐条执行，失败返回 422 + 明细：

| # | 规则 | 结果 |
|---|---|---|
| V1 | schema 合法；action ∈ 10 个枚举 | error |
| V2 | 单批 ≤ 50 条 | error |
| V3 | 单批单页面（`page` ∈ macro/month/week，与 contextRef 一致） | error |
| V4 | `baseRevision` = 当前 dataRevision，否则 409（附 currentRevision） | error(409) |
| V5 | `dependsOn` 闭包：目标在同批次或快照中存在；无环 | error |
| V6 | `create_probe` 缺 `question`/`stopCond` | error |
| V7 | `assign_date` 目标存在；value 格式合法 | error |
| V8 | 同父同名（对快照 + pending） | **warning** |
| V9 | 容量超载（按 snapshot.capacity 估算） | **warning** |
| V10 | 删除有子树的节点 | **warning**（risk 已升 high） |

**修订（PATCH）重跑 V1/V5–V10**；页面/50 上限/baseRevision 不变不重查。

---

## 八、确认与执行（lxp 内部，不在 AI API 面上）

1. 人在 lxp 页面幽灵卡上操作：逐项 / 本批 / 本页 / 全部确认、拒绝、搁置、批注；
2. 确认时 lxp 内部：
   - 用最新正式数据重校验（等价 V5–V10）；
   - 按依赖拓扑顺序（branch → probe/task → assign_date）执行；
   - **原子批次 + 一步 undo**（lxp 已有单写通道与 undo，天然支持）；
   - 高风险条目不进"全部确认"，逐项确认；
3. 执行结果回写提案对象：change → `confirmed`，batch → `confirmed/partially-confirmed`；
4. AI 通过 R2 或 E1 感知，据此推进对话（"已落地 3 项，1 项被拒"）。

**失败语义**：lxp 内部执行是事务化的——某条失败整批回滚、批次回 `pending` 并标注失败原因；
这一点与"AI 直调单条接口"的旧方案不同，是缓冲层宿主在 lxp 的最大收益。

---

## 九、事件与轮询

| 事件 | 触发 | AI 的反应 |
|---|---|---|
| `proposal.confirmed` | 批次/条目确认落地 | 汇报结果；如产生新缺口可提议下一步 |
| `proposal.rejected` | 拒绝 | 记住拒绝理由；不自动重提 |
| `change.annotated` | 人批注 | 拉取批注 → 疑问则 W5 回答，纠正则 W2 修订 |
| `snapshot.changed` | dataRevision 变化 | 刷新上下文；把受影响 pending 标 stale 评估 |

- v1：AI 每 10–30s 轮询 R2 + R1 的 `dataRevision`（够用，实现最简）；
- v2：SSE `/events` 推送，降低延迟与请求量。

---

## 十、幂等、重试与错误码

**幂等**：

- `clientBatchId` / `clientChangeId` 全局唯一；重试同一 id 返回首次结果（含错误结果）；
- PATCH 带 `expectedVersion`，版本不符 → 409，AI 重取后再改。

**错误码**：

| 码 | 含义 | AI 侧策略 |
|---|---|---|
| 400 | JSON/schema 破损 | 修复后重发（不应发生——本地先校验） |
| 401/403 | token 失效 / 越权（如试图写正式层） | 停止并告警；403 属设计错误，须排查 |
| 409 | baseRevision/expectedVersion 过期 | 重取快照 → rebase → 重发 |
| 422 | 校验失败（附明细） | 修正或拆批后重发；连续 2 次失败转人工 |
| 429 | 限流（默认 60 req/min） | 指数退避 |
| 5xx | lxp 异常 | 指数退避重试 3 次；仍失败则挂起会话并提示 |

**AI 侧重试纪律**：只重试幂等安全操作（全部写接口都带 client id，天然安全）；
超时先查（GET）再补（POST），不盲重。

---

## 十一、安全与部署

- lxp 新增 `/api/ai/v1/*` 路由组，独立 token，权限仅限：读快照 + 缓冲层读写；
- 模型 API Key 只存在 AI 系统服务端，永不下发前端；
- 两系统可同机可分机；AI 系统宕机不影响 lxp 任何功能；lxp 宕机则 AI 只读降级（提示等待）；
- 接口版本化 `/v1`，演进靠加字段不加端点；破坏性变更升 `/v2` 并共存一个周期。

---

## 十二、AI 系统侧收敛后的职责清单

契约定了之后，AI 系统要建的东西收敛为：

| # | 组件 | 职责 |
|---|---|---|
| 1 | **对话服务** | 会话/消息存储、模式（讨论/提案）、流式输出 |
| 2 | **意图路由** | 讨论 or 提案；五项工作之一；页面与目标上下文 |
| 3 | **上下文装配** | R1 快照 + R2 pending + 会话近史 → prompt 上下文包（带版本缓存） |
| 4 | **Prompt 库** | 系统提示（方法论：任务线/确定探索/探针契约/一页一批/≤50）+ 5 个工作模板 + 少样本；版本化 + 回归用例 |
| 5 | **模型适配** | OpenAI 兼容协议，可换 GLM/DeepSeek/GPT；强制结构化输出 |
| 6 | **提案客户端** | 封装 W1–W5；幂等、重试、422 修正回路（错误喂回 LLM 最多 2 轮） |
| 7 | **批注工作器** | 轮询/订阅 → 分类批注 → W5 回答或 W2 修订 |
| 8 | **陈旧处理器** | 409 → rebase → 受影响 pending 评估重提 |
| 9 | **（后置）维护扫描 / 决策纪要** | 定时只读扫描 → 主动提案（仍走 W1） |

**AI 系统明确不做的**：变更集真相存储（lxp 的）、确认 UI（lxp 的）、
正式写入与 undo（lxp 的）、派生统计（lxp 的）。

---

## 十三、验收场景

1. **提案→确认**：AI POST 4 条变更（1 批·宏观页）→ lxp 出幽灵卡 → 人全部确认 →
   lxp 原子执行 → AI 轮询到 `confirmed` → 对话汇报"已落地 4 项"。
2. **批注→修订**：人批注"改名" → AI 收 `change.annotated` → PATCH →
   批注转 `resolved`、修订留痕 → 人再确认。
3. **疑问批注**：人问"为什么买方法？" → AI W5 回答 → 批注 `answered`，payload 不变。
4. **陈旧**：人先在 lxp 手动删了某分支 → AI 携旧 baseRevision 提交 → 409+当前版本 →
   AI 重取快照、剔除失效条目、重新 POST。
5. **幂等**：AI 超时重发同一 `clientBatchId` → 返回首次结果，不产生重复批次。
6. **越权**：AI 尝试任何正式层写入 → 403（接口不存在）。
7. **删除高风险**：AI 提 `delete_branch`（带子树）→ risk=high → 不进"全部确认"，
   逐项确认后级联删除、留痕、可 undo。
8. **分支配日期**：AI 对分支 `assign_date(month)` → lxp 批量给其下未排期任务赋月 →
   幽灵卡显示批量影响。
9. **限流/退避**：连发超 60 req/min → 429 → AI 退避重试成功。
10. **lxp 宕机**：AI 只读降级，对话提示"规划系统暂不可达"，恢复后自动续。

---

## 十四、非目标与后置扩展

- **AI 不写正式层**——接口不可表达（N3 的工程化）；
- **依赖/外部等待/里程碑动作后置**——`add_dependency`/`set_ext_wait` 等待 lxp
  需要时加入 action 枚举（端点不变，只扩词汇表）；
- **多人协作后置**；**离线提案后置**；
- **SSE 后置**（v1 轮询够用）；
- **AI 系统内不做第二份变更集真相**——缓存可以，真相只有 lxp 一份。

---

## 十五、与其它文档的关系

- **[4-AI工作区助手](./4-AI工作区助手.md)**：变更集/批次/批注/确认粒度模型全部沿用；
  本文把 §四/§六 的对象宿主拆分定死——对话在 AI 系统、变更集在 lxp——
  并给出 8 个端点的落地契约。
- **[2-系统AI需求明确](./2-系统AI需求明确.md)**：N1（单一真相源）、N3（提案层）、
  N4（可逆）在本契约中的体现：缓冲层是 lxp 内的一等对象，确认走 lxp 内部事务与 undo。
- **[3-四页面交互逻辑](./3-四页面交互逻辑.md)**：幽灵卡/确认 UI 画在 lxp 四页内；
  本文 R1/W1 提供其数据来源。
- **本文之后**：AI 系统内部设计（第十二节 9 个组件的详细设计、prompt 全文、
  模型选型与成本预算）→ 实现排期（建议 M1：组件 1–6；M2：7–8；M3：9 与 SSE）。
