/**
 * paper-note-rules.js · 切片 8 笔记规范纯模块（零 import，浏览器与 Node MCP 同源复用）
 * ------------------------------------------------------------
 * 真源说明见 design/设计实践/lxpsystem/笔记规范.md。
 * 导出：NOTE_RULES_VERSION、NOTE_RULES_TEXT、NOTE_TEMPLATE、validateAiNoteBody。
 */

export const NOTE_RULES_VERSION = 'LXP_NOTE_RULES_V1';

export const NOTE_RULES_TEXT = [
  'LXP 笔记规范（' + NOTE_RULES_VERSION + '）：MCP save/update 本地预检（失败返回 note_rule_violation，零 HTTP 不落库）；draft 只附 ruleCheck 不拦截；旧短批注经用户同意可 skipStructureCheck:true。Web 手动编辑不预检、旧笔记不迁移。',
  '1. 结构：# 具体主题标题 + > **摘要**：一句话核心结论 + 正文。正文直接写、段落与小节自定，不要求「原文依据」「推导与说明」「符号约定」等固定小节，不附冗长出处清单或符号表；文字描述尽量少。符号默认沿用论文约定，新符号随文一句说明。frontmatter summary 15–400 字（与正文摘要一致或更精炼）。',
  '2. 式号双轨：论文原式写 \\tag{n}、正文引用写「式 (n)」（数字原式不得冒充自建式）；笔记自建式写 \\tag{N1}、\\tag{N2}…（从 N1 起按出现顺序连续、不重复不跳号），正文写「式 (Nk)」。每个展示公式块（$$…$$ 或 \\[…\\] 或 equation/align）须含 \\tag 或在前后 80 字内标「式 (n)/式 (Nk)」。',
  '3. 锚点与非挂载点：anchor、extraAnchors 的 page/rects/quote 原样取自快照不改写（extraAnchors ≤12 项、每项 page 为 ≥1 整数、不与主锚同页同 quote 重复）。非挂载点（主锚与附加锚原文之外的公式、定理或论证）随文简标出处即可，如「式 (2)（第 4 页）」或「第 4 页定理 3.2」，不另设出处小节；展示的论文原式 \\tag{n} 若编号不在主锚 quote 中，正文（公式块外）须出现「式 (n)」。非挂载点公式形式或页码不确定时先调 paper_get_pages_text 核对（不可读则说明按上下文片段近似转写），禁翻 Zotero 或本地 PDF。',
  '4. 硬校验 ruleId：NR-01 一级标题（去空白 ≥4 字、非占位词）；NR-02 摘要（summary 15–400 字，或正文 > **摘要**：≥15 字，或 ## 摘要 首段 ≥15 字）；NR-04 公式块式号与非主锚 \\tag{n} 的正文引用；NR-05 双轨式号格式与 N 序列连续；NR-06 代码围栏 / $$ / 单 $ / \\begin 与 \\end 环境配对；NR-07 extraAnchors 与 summary 元数据合法。NR-03（原文依据）已停用。',
  '5. 写法：行内 $…$（兼容 \\(…\\)），展示独占一段 $$…$$，多行用 \\begin{aligned}；中文说明放 \\text{} 或写公式外。表格按需用标准管道表格（不默认附符号表）。原始 HTML 转义；链接仅 http(s)://、mailto:、zotero://、同源 /reader?paper=…；KaTeX trust:false（禁 \\href）。',
  '概念笔记补充：type 为 concept 的无锚点高维概念笔记，MCP 写入只强制 NR-01 标题与 NR-02 摘要（15–400 字），不要求 anchor、页码与 NR-03 原文依据，豁免 NR-04 挂载点对应；若正文含公式块仍遵守 NR-05 双轨式号与 NR-06 环境配对。',
].join('\n');

export const NOTE_TEMPLATE = [
  '# <具体主题标题>',
  '',
  '> **摘要**：<一句话核心结论>',
  '',
  '<解释与推导正文：直接写，不必加固定小节标题；符号默认沿用论文约定，新符号随文说明。论文原式 \\tag{n}，自建式 \\tag{N1} 起连续编号>',
  '',
  '$$',
  'B_{im}(a) = \\sum_{\\ell=1}^{N_\\chi} a_\\ell T_{im\\ell}',
  '\\tag{N1}',
  '$$',
].join('\n');

/* ================= 内部辅助 ================= */

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function codePointLength(s) {
  return Array.from(String(s)).length;
}

function stripCodeFences(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const open = text.indexOf('```', i);
    if (open < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, open);
    const close = text.indexOf('```', open + 3);
    if (close < 0) {
      /* 未闭合围栏：丢弃余下文本，NR-06 会因围栏数为奇数报错 */
      out += '\n';
      break;
    }
    out += '\n';
    i = close + 3;
  }
  return out;
}

function sectionAfterHeading(text, headingRegex) {
  const m = headingRegex.exec(text);
  if (!m) return null;
  const rest = text.slice(m.index + m[0].length);
  const next = /\n#{1,2}\s/.exec(rest);
  const content = next ? rest.slice(0, next.index) : rest;
  return { heading: m[0], content: content };
}

function firstParagraph(sectionContent) {
  const s = String(sectionContent || '').replace(/\r\n?/g, '\n');
  const paras = s.split(/\n\s*\n/);
  for (const p of paras) {
    const t = p.trim();
    if (t) return t;
  }
  return '';
}

function collectDisplayBlocks(text) {
  const blocks = [];
  let m;
  const reDollar = /\$\$([\s\S]+?)\$\$/g;
  while ((m = reDollar.exec(text))) {
    blocks.push({ start: m.index, end: m.index + m[0].length, content: m[1] });
  }
  const reBracket = /\\\[([\s\S]+?)\\\]/g;
  while ((m = reBracket.exec(text))) {
    blocks.push({ start: m.index, end: m.index + m[0].length, content: m[1] });
  }
  const reEnv = /\\begin\{(equation|align)\}([\s\S]*?)\\end\{\1\}/g;
  while ((m = reEnv.exec(text))) {
    const start = m.index;
    const end = m.index + m[0].length;
    const overlapped = blocks.some(function (b) {
      return (start >= b.start && end <= b.end) || (start < b.end && end > b.start);
    });
    if (!overlapped) blocks.push({ start: start, end: end, content: m[2] });
  }
  blocks.sort(function (a, b) { return a.start - b.start; });
  return blocks;
}

function addMsg(list, msg) {
  if (msg && list.indexOf(msg) < 0) list.push(msg);
}

function pushViolation(violations, ruleId, msgs) {
  if (!msgs || !msgs.length) return;
  violations.push({ ruleId: ruleId, message: msgs.join('；') });
}

/* ================= 规则预检 ================= */

export function validateAiNoteBody(input) {
  const data = isPlainObject(input) ? input : {};
  const noteType = input && input.type === 'concept' ? 'concept' : 'anchored';
  const rawBody = typeof data.body === 'string' ? data.body : '';
  const body = rawBody.replace(/\r\n?/g, '\n');
  const summary = data.summary;
  const anchor = data.anchor;
  const extraAnchors = data.extraAnchors;
  const stripped = stripCodeFences(body);
  const violations = [];

  /* NR-01 一级标题 */
  {
    const msgs = [];
    const fencedStripped = stripped;
    const m = /^#\s+(.+)$/m.exec(fencedStripped);
    if (!m) {
      addMsg(msgs, '缺少 `# 标题` 一级标题（如 `# 高斯基展开与三重耦合张量的关系`）');
    } else {
      const title = m[1].trim();
      const len = codePointLength(title);
      if (len < 4) {
        addMsg(msgs, '一级标题过短（需去空白后至少 4 个字符），当前为「' + title + '」');
      } else {
        const norm = title.toLowerCase();
        const placeholders = ['笔记', '测试', '无标题', 'test', 'note', 'title', '标题', 'untitled', '无题'];
        if (placeholders.indexOf(norm) >= 0) {
          addMsg(msgs, '一级标题不能是占位词「' + title + '」，请写成点明对象与核心问题的具体标题');
        }
      }
    }
    pushViolation(violations, 'NR-01', msgs);
  }

  /* NR-02 摘要 */
  {
    const msgs = [];
    let ok = false;
    if (typeof summary === 'string') {
      const sLen = codePointLength(summary.trim());
      if (sLen >= 15 && sLen <= 400) ok = true;
    }
    if (!ok) {
      const bq = /^>\s*\*\*摘要\*\*[：:]\s*(.+)$/m.exec(stripped);
      if (bq && codePointLength(bq[1].trim()) >= 15) ok = true;
    }
    if (!ok) {
      const sec = sectionAfterHeading(stripped, /^##[ \t]+摘要(?:[ \t]|$|[（(：:])[^\n]*$/m);
      if (sec) {
        const para = firstParagraph(sec.content);
        if (codePointLength(para.replace(/\s+/g, '')) >= 15) ok = true;
      }
    }
    if (!ok) {
      addMsg(msgs, '缺少有效摘要：frontmatter summary 需去空白 15 至 400 字，或正文含 `> **摘要**：…`（≥15 字）或 `## 摘要` 小节首段（≥15 字）');
    }
    pushViolation(violations, 'NR-02', msgs);
  }

  /* NR-03 原文依据：2026-12-28 起停用（用户指定推荐模板不含原文依据小节，旧笔记仍可保留原小节） */

  /* NR-04 展示公式块编号与来源（随文引用出处，无需原文依据小节）；concept 豁免 NR-04（0A D-76） */
  if (noteType !== 'concept') {
    const msgs = [];
    const blocks = collectDisplayBlocks(stripped);
    let prose = '';
    let cursor = 0;
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i];
      prose += stripped.slice(cursor, b.start) + '\n';
      cursor = b.end;
      const hasTag = /\\tag\{[^}]+\}/.test(b.content);
      if (hasTag) continue;
      const around = stripped.slice(Math.max(0, b.start - 80), b.start) +
        '\n' + stripped.slice(b.end, Math.min(stripped.length, b.end + 80));
      if (/式\s*[（(]/.test(around)) continue;
      addMsg(msgs, '第 ' + (i + 1) + ' 个展示公式块缺式号：请在公式内写 \\tag{5}（论文原式）或 \\tag{N1}（自建式），或在公式旁 80 字符内写「式 (n)」/「式 (Nk)」');
    }
    prose += stripped.slice(cursor);

    /* 非主锚论文原式：编号见于主锚 quote，或在正文（公式块外）随文引用「式 (n)」 */
    const quote = anchor && typeof anchor.quote === 'string' ? anchor.quote : '';
    const tagRe = /\\tag\{([^}]*)\}/g;
    let tm;
    const checked = {};
    while ((tm = tagRe.exec(stripped))) {
      const tv = tm[1];
      if (!tv || tv.charAt(0) === 'N') continue;
      if (!/^\d+(\.\d+)*([a-z]|-\d+)?$/.test(tv)) continue;
      if (Object.prototype.hasOwnProperty.call(checked, tv)) continue;
      checked[tv] = true;
      const citedInProse = new RegExp('式\\s*[（(]\\s*' + tv.replace(/\./g, '\\.') + '\\s*[）)]').test(prose);
      if (quote.indexOf(tv) < 0 && !citedInProse) {
        addMsg(msgs, '式 (' + tv + ') 不在主锚点 quote 中且正文未引用：请随文简标出处（如「式 (' + tv + ')（第 X 页）」）');
      }
    }
    pushViolation(violations, 'NR-04', msgs);
  }

  /* NR-05 双轨式号合法性 */
  {
    const msgs = [];
    const tagRe = /\\tag\{([^}]*)\}/g;
    let tm;
    let nPos = 0;
    while ((tm = tagRe.exec(stripped))) {
      const raw = tm[1];
      if (raw.charAt(0) === 'N') {
        if (!/^N[1-9]\d*$/.test(raw)) {
          addMsg(msgs, '自建式号 \\tag{' + raw + '} 非法：必须形如 \\tag{N1}（N + 从 1 开始的正整数）');
          continue;
        }
        nPos++;
        const expect = 'N' + nPos;
        if (raw !== expect) {
          addMsg(msgs, '自建式号应按出现顺序连续为 N1、N2…，第 ' + nPos + ' 个自建式应为 \\tag{' + expect + '}，实际为 \\tag{' + raw + '}（不得跳号或重复）');
        }
      } else if (!/^\d+(\.\d+)*([a-z]|-\d+)?$/.test(raw)) {
        addMsg(msgs, '式号 \\tag{' + raw + '} 非法：论文原式必须为数字（可带小数/字母/连字符，如 5、5a、3.2、5-6）；笔记自建式请用 \\tag{N1}、\\tag{N2}…');
      }
    }
    pushViolation(violations, 'NR-05', msgs);
  }

  /* NR-06 LaTeX 配对与围栏完整 */
  {
    const msgs = [];
    const rawFences = (body.match(/```/g) || []).length;
    if (rawFences % 2 !== 0) {
      addMsg(msgs, '代码围栏 ``` 数量为奇数（' + rawFences + ' 个），请补全配对');
    }
    let doubleCount = 0;
    let singleCount = 0;
    for (let i = 0; i < stripped.length; i++) {
      const ch = stripped.charAt(i);
      if (ch === '\\') { i++; continue; }
      if (ch === '$') {
        let j = i;
        while (j < stripped.length && stripped.charAt(j) === '$') j++;
        const run = j - i;
        doubleCount += Math.floor(run / 2);
        singleCount += run % 2;
        i = j - 1;
      }
    }
    if (doubleCount % 2 !== 0) {
      addMsg(msgs, '未转义 `$$` 数量为奇数（' + doubleCount + ' 对），请检查独立公式块是否闭合');
    }
    if (singleCount % 2 !== 0) {
      addMsg(msgs, '未转义单 `$` 数量为奇数（' + singleCount + ' 个），请检查行内公式 `$...$` 是否闭合');
    }
    const stack = [];
    let envErr = null;
    const envRe = /\\begin\{([a-zA-Z*]+)\}|\\end\{([a-zA-Z*]+)\}/g;
    let em;
    while ((em = envRe.exec(stripped))) {
      if (em[1]) {
        stack.push(em[1]);
      } else {
        const top = stack.pop();
        if (top !== em[2]) {
          envErr = 'LaTeX 环境不配对：\\end{' + em[2] + '} 对应 ' +
            (top ? '\\begin{' + top + '}' : '空栈');
          break;
        }
      }
    }
    if (!envErr && stack.length > 0) {
      envErr = 'LaTeX 环境未闭合：\\begin{' + stack[stack.length - 1] + '} 缺少对应 \\end{' + stack[stack.length - 1] + '}';
    }
    if (envErr) addMsg(msgs, envErr);
    pushViolation(violations, 'NR-06', msgs);
  }

  /* NR-07 元数据安全 */
  {
    const msgs = [];
    if (noteType === 'concept') {
      if (extraAnchors !== undefined) {
        if (!Array.isArray(extraAnchors)) {
          addMsg(msgs, 'extraAnchors 必须是数组');
        } else if (extraAnchors.length > 0) {
          addMsg(msgs, '概念笔记不能带附加锚点 extraAnchors');
        }
      }
    } else if (extraAnchors !== undefined) {
      if (!Array.isArray(extraAnchors)) {
        addMsg(msgs, 'extraAnchors 必须是数组（最多 12 项）');
      } else {
        if (extraAnchors.length > 12) {
          addMsg(msgs, 'extraAnchors 最多 12 项，当前 ' + extraAnchors.length + ' 项');
        }
        for (let i = 0; i < extraAnchors.length; i++) {
          const it = extraAnchors[i];
          if (!isPlainObject(it)) {
            addMsg(msgs, 'extraAnchors 第 ' + (i + 1) + ' 项必须是对象');
          } else if (!Number.isInteger(it.page) || it.page < 1) {
            addMsg(msgs, 'extraAnchors 第 ' + (i + 1) + ' 项 page 必须是 ≥1 的整数');
          }
        }
      }
    }
    if (summary !== undefined && summary !== null) {
      if (typeof summary !== 'string') {
        addMsg(msgs, 'summary 必须是字符串');
      } else if (codePointLength(summary.trim()) > 400) {
        addMsg(msgs, 'summary 超过 400 字符（当前 ' + codePointLength(summary.trim()) + ' 字符）');
      }
    }
    pushViolation(violations, 'NR-07', msgs);
  }

  return {
    ok: violations.length === 0,
    violations: violations,
    ruleVersion: NOTE_RULES_VERSION,
  };
}
