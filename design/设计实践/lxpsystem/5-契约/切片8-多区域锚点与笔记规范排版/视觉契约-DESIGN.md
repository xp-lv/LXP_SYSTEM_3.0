# 视觉契约 DESIGN（切片 7 / 切片 8 阅读与笔记体验）

> 方法：参照 OpenDesign `reference-design-contract` 九段式规范（Keep / Change / Do not copy），叠加 LXP 现有 `tokens.css` 深色学术阅读基调，不改变品牌骨架。
> 配套原型：[note-preview.html](note-preview.html)（内嵌本地 KaTeX 0.16.25 CSS 与 base64 woff2 字体，离线双击即可查看真实公式与高亮效果；本原型已经在内置浏览器实际渲染核对过 KaTeX 27 个节点与轮廓 path 的视觉效果）。

## 1. Visual Theme & Atmosphere
- 方向：`academic_reading_studio`（克制、清晰、纸感与深灰蓝界面分层），延续 LXP 既有的深蓝灰背景 `#0E1119`、粉紫主高亮色调 `rgba(232,164,196,…)` 与蓝紫强调色 `#9AA5FF`。
- 不用装饰性插画、渐变炫光、表情包式图标或多余动效。

## 2. Color
- 界面层：背景 `var(--lx-bg-2, #0E1119)`，卡片面 `rgba(27,32,48,1)`，正文主字 `#EDEFF7`、次字 `#C5CBE0`、辅助字 `#8E97B2`。
- 锚点高亮填充：`rgba(232, 164, 196, 0.26)`（常态），`0.32`（hover/active），`rgba(246,198,220,0.5)`（flash 闪烁）；描边统一 `rgba(224, 136, 176, 0.85)`，`1.2px` 且 `vector-effect="non-scaling-stroke"`。**同一锚点内部绝无边框，只有一种填充色**。
- 式号引用徽章双轨配色（辅助快速扫读，与正文 `\tag{}` 语义一一对应）：
  - 论文原式 `.eq-ref.paper`（可选行内辅助徽章，`\tag{n}` 本身仍由 KaTeX 原样右对齐）：暖粉 `color:#F3BCD2`、底 `rgba(232,164,196,.13)`、边 `rgba(232,164,196,.35)`。
  - 笔记自建式 `.eq-ref.note`：`color:#AEEADF`、底 `rgba(143,211,199,.11)`、边 `rgba(143,211,199,.35)`（青绿与粉色拉开色相距离，色盲友好配合 `N` 字母符号冗余编码）。
- 摘要卡：底 `rgba(154,165,255,.09)`、边框 `1px rgba(154,165,255,.2)`、左侧 `3px` 竖条 `#9AA5FF`。
- 来源条目左边线：主锚点 `#D994AE`（粉）、附加区域 `#8FD3C7`（青绿）、非挂载点引用同主锚色但文字加粗「非挂载点引用」明示。

## 3. Typography
- 便利贴/预览正文字体：`"Microsoft YaHei", "PingFang SC", system-ui, sans-serif`；字号 12.5–13px、行高 1.7–1.75。
- 公式字体：KaTeX 自带 `KaTeX_Main` / `KaTeX_Math` 本地 woff2 字体（禁止回退到系统斜体冒充公式渲染）。
- 编号与角标：`Consolas, monospace` 11px；一级标题 15.5–16px 半粗（600）、二级标题 12.5px 带 3px 左侧色条与底部细分隔线；不滥用特大标题占满小卡片。

## 4. Spacing & Grid
- 便利贴内边距：16px 上下、20px 左右（宽卡片）/ 14px（默认 10 格宽紧凑卡片）。
- 小节间距：h2 上 16–18px、下 8px；段间距 8px；摘要卡下间距 10px。
- 公式块上下留白：`margin: 6px 0 8px`、`padding: 5px 2px 7px`，多行 `aligned` 方程组右侧 `\tag` 由 KaTeX 垂直居中，外层留白防止压到相邻段落。

## 5. Layout & Composition
- 阅读器：左 PDF、右窄纸团栏不变（D-47/D-50）。选区浮动条出现在选区**末行右下方**（离 8px），提问面板紧贴工具条下方弹出（不够空间翻到上方），视口内最大宽度 360px。
- 一笔记一卡片：卡片头部固定显示 `#n` 编号徽章 + `第 X 页`（多区域时紧跟 `共 N 处` 胶囊）+ 右侧「定位 / 编辑 / 收起」。附加区域 chips 排在原文 quote 预览条下方，不在 PDF 上额外画箭头。
- 原型 HTML 分栏：左 PDF 模拟纸（米白 `#F6F3EC`）展示真实 20 矩形新旧对比与右下浮动条，右卡片展示规范笔记，底部两张对比卡展示「手动宽松 / AI 强制」。

## 6. Components
- **联通高亮组件**：页内每锚点 1 个 `.plr-anchor-rect` 外层 div（定位到该锚点总包围盒，`background:transparent; border:0; pointer-events:none`），内嵌 1 个 `<svg class="plr-anchor-svg">`（`preserveAspectRatio="none"`）+ 1 个 `<path class="plr-anchor-path">`（`fill` 主题粉、`vector-effect="non-scaling-stroke"`、多子路径 `M…Z` 用 `fill-rule="nonzero"` 注意孔洞方向一致性——因追踪方向统一为内部在左，孔洞环方向与外环相反，nonzero 规则自动留出孔洞或按外部实心轮廓连入外环）。角标 `#n` 只在最上方/首个矩形右上角绘制一次。
- **摘要块**：blockquote `> **摘要**：…` 经渲染器识别为首个引用块或带 `摘要` 标签的引用块时加类 `.lx-note-summary`（`renderMarkdown` 中对以 `**摘要**` 或 `摘要` 开头的 blockquote 输出 `<blockquote class="lx-note-summary">`，普通引用块仍用 `<blockquote>`，并在 `paper-library.css`/`note-typography.css` 同样式），前端卡片若同时有 `note.summary` 也优先用 `<div class="lx-note-summary">` 或在正文渲染中识别。为最小改动统一规则：**渲染器把内容以 `<strong>摘要</strong>` 或 `**摘要**` 开头的 `blockquote` 自动加类 `lx-note-summary`**，frontmatter `summary` 在便利贴悬停 `title` 或卡片摘要条直接取用。
- **式号徽章**：纯展示辅助（正文写 `式 (5)` 时保持原样或包 `<span class="eq-ref paper">` 轻量底色——为不干扰普通文本搜索，默认只样式化 `## 原文依据` 中的列表左边线，文内普通文字「式 (5)」保持自然正文样式，原型中的徽章仅作视觉区分演示，实施时**不强制**把正文每个「式 (5)」包成 pill 以免版面过花）。
- **表格**：`table.lx-md-table` 1px 细边框、表头 `rgba(255,255,255,.05)` 浅底、斑马纹 `0.02`、单元格内边距 `4px 8px`，窄卡片内表格外包 `overflow-x:auto` 容器或 `display:block` 防撑破（实现时 table 外套 `<div class="lx-table-wrap">` 带 `overflow-x:auto`）。

## 7. Motion & Interaction
- 选区浮动条位置更新跟随滚动/selectionchange，过渡只限 `opacity 120ms`，`left/top` 不做动画避免鼠标移动时工具条追影飘动。
- 点击附加区域 chip：内嵌直接平滑滚动到该区域并 flash 1.2s（复用既有 `flashMs`），远端发 `goto-anchor` 实时消息（payload 不变）。
- `Ctrl+wheel`：即时缩放 PDF 页盒（每 rAF 最多合并一次缩放重建），无弹窗、无跨窗同步提示。

## 8. Voice & Brand
- 工具条与按钮文案简短动词化：「＋ 用这段建笔记」「提问」「加入此笔记」「设为主区域」「移除」。
- 回退提示诚实透明：未入库文献库时按钮文案写「在 Zotero 中打开」而不是含糊的「打开 PDF」；上下文未同步写「上下文未同步（可重试）」非阻断。

## 9. Anti-patterns
- 禁止再把每个 `rect` 画成带 1px 边框的 `<div>` 叠在一起；禁止为了「全联通」把相距半页的两个不相干选区用巨大矩形包起来（不相连就输出同一 `<path>` 的多子路径）。
- 禁止在 `/reader` 引入内联 `<script>`、`<style>` 或额外 `localStorage.setItem`（守 CSP 与 T-100/T-115）。
- 禁止 CDN 字体/脚本（`font-src 'self'`、`script-src 'self'`），禁止 `trust:true` 或 `throwOnError:true`。
- 禁止在笔记正文里把自建推导式编为 `\tag{7}` 与论文原式混号。
