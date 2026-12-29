/**
 * paper-formula-select.js · 公式划词整式规整（0A D-77 后续补丁，2026-12-29）
 * ------------------------------------------------------------
 * 纯几何/文本启发式（零 DOM / 零 window / 零 localStorage），唯一导出 buildFormulaSelection。
 * 解决 PDF 数学公式 span 上下标/上下限分散导致的划词漏字、矩形碎裂锯齿与右侧式号混入：
 *  - auto 模式仅对高置信单行公式选区吸附，普通正文/折行/中文正文一律返回 null（调用方回退旧补框）；
 *  - force 模式（用户点「整式」按钮）按选区所在视觉基线行横向沿公式扩展、排除右侧式号与散文；
 *  - 纵向收齐上下限/分子分母/大括号，输出每横段 1 个平直合并矩形与整式原文的字符区间 [charStart, charEnd)。
 */

const CJK_RUN_RE = /[一-龥]{2}/;
const MATH_OP_RE = /[=+−\-×÷∫∑∈≠≤≥√]|[([{]/;
const EQ_TAG_RE = /^\(\s*\d+(?:\.\d+)?[a-z]?\s*\)$/;
const MATH_FUNC_RE = /^(sin|cos|tan|cot|sec|csc|lim|log|ln|exp|max|min|det|arg|sup|inf|mod|deg|sqrt|sinh|cosh|tanh|sech|coth)$/i;
const BOUNDARY_WORD_RE = /^(where|when|then|hence|thus|for|and|with|from|given|let|set|whereby)$/i;

function median(arr) {
  if (!arr.length) return 0;
  const a = arr.slice().sort((x, y) => x - y);
  const m = a.length >> 1;
  return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
}
function r4(v) {
  return Math.round(Math.max(0, Math.min(1, v)) * 10000) / 10000;
}
function isProseToken(text) {
  return isBoundaryProse(text);
}
function isBoundaryProse(text) {
  const t = String(text || '').trim();
  if (!t) return false;
  if (BOUNDARY_WORD_RE.test(t)) return true;
  if (/^[A-Za-z]{5,}$/.test(t) && !MATH_FUNC_RE.test(t)) return true;
  /* 数学 span 可能被 pdf.js 合并成 "dx dy" / "g (x)" 等带空格文本；只有含 ≥2 个 ≥3 字母英文单词才判散文短语 */
  if (/\s/.test(t)) {
    const words = t.split(/\s+/).filter(Boolean);
    let alphaWords = 0;
    for (const w of words) if (/^[A-Za-z]{3,}$/.test(w) && !MATH_FUNC_RE.test(w)) alphaWords++;
    if (alphaWords >= 2) return true;
  }
  return false;
}

function normalizeSpans(spanBoxes) {
  const out = [];
  if (!Array.isArray(spanBoxes)) return out;
  for (let i = 0; i < spanBoxes.length; i++) {
    const sp = spanBoxes[i];
    if (!sp || typeof sp.text !== 'string') continue;
    const r = sp.rect || sp.box;
    if (!Array.isArray(r) || r.length !== 4 || !r.every((v) => typeof v === 'number' && isFinite(v))) continue;
    if (r[2] - r[0] < 0.0002 || r[3] - r[1] < 0.0005) continue;
    out.push({
      text: sp.text,
      rect: r,
      cy: (r[1] + r[3]) / 2,
      cx: (r[0] + r[2]) / 2,
      h: r[3] - r[1],
      domIndex: Number.isInteger(sp.domIndex) ? sp.domIndex : i,
      charStart: typeof sp.charStart === 'number' ? sp.charStart : -1,
      charEnd: typeof sp.charEnd === 'number' ? sp.charEnd : -1,
    });
  }
  return out;
}

/* 选区矩形纵向区间按重叠/小间隙（≤0.55*medH）连通分组：积分上下限与主行中心偏移大但属于同一公式；
   折行正文行间有明显垂直空白（通常 ≥1 倍字高）仍会分成不同组 */
function groupBaseRects(baseRects, medH) {
  const items = baseRects.slice().sort((a, b) => a[1] - b[1]);
  const groups = [];
  const gap = Math.max(0.0005, medH * 0.55);
  for (const r of items) {
    let g = groups.length ? groups[groups.length - 1] : null;
    if (g && r[1] - g.y2 <= gap) {
      g.rects.push(r);
      if (r[3] > g.y2) g.y2 = r[3];
    } else {
      g = { rects: [r], y1: r[1], y2: r[3] };
      groups.push(g);
    }
  }
  return groups;
}

function snapOneGroup(gRects, spans, medH, aspect, maxGapEm) {
  let sx1 = Infinity, sx2 = -Infinity, sy1 = Infinity, sy2 = -Infinity;
  for (const r of gRects) {
    if (r[0] < sx1) sx1 = r[0];
    if (r[2] > sx2) sx2 = r[2];
    if (r[1] < sy1) sy1 = r[1];
    if (r[3] > sy2) sy2 = r[3];
  }
  const selCy = median(gRects.map((r) => (r[1] + r[3]) / 2));

  /* 本行与选区纵向重叠的候选 span 与选中 span */
  const rowSpans = spans.filter((s) => {
    const ov = Math.min(s.rect[3], sy2) - Math.max(s.rect[1], sy1);
    return ov > 0.2 * Math.min(s.h, sy2 - sy1) || Math.abs(s.cy - selCy) <= 0.35 * medH;
  }).sort((a, b) => a.rect[0] - b.rect[0]);

  const selSpans = rowSpans.filter((s) => {
    for (const r of gRects) {
      const ox = Math.min(s.rect[2], r[2]) - Math.max(s.rect[0], r[0]);
      if (ox > 0.15 * Math.min(s.rect[2] - s.rect[0], r[2] - r[0])) return true;
    }
    return s.cx >= sx1 && s.cx <= sx2;
  });

  const coreCandidates = rowSpans.filter((s) => s.h >= 0.85 * medH);
  const coreY1 = coreCandidates.length ? median(coreCandidates.map((s) => s.rect[1])) : sy1;
  const coreY2 = coreCandidates.length ? median(coreCandidates.map((s) => s.rect[3])) : sy2;
  const coreCy = (coreY1 + coreY2) / 2;

  return {
    sx1, sx2, sy1, sy2, selCy, rowSpans, selSpans, coreY1, coreY2, coreCy, coreMedH: medH, aspect, maxGapEm,
  };
}

function isAutoMathGroup(info) {
  const { selSpans, coreY1, coreY2, coreMedH } = info;
  if (selSpans.length < 2) return false;
  const joined = selSpans.map((s) => s.text).join('');
  if (CJK_RUN_RE.test(joined)) return false;

  /* 散文宽度占比（长英文短语/连接词） */
  let proseW = 0;
  for (const s of selSpans) {
    if (isProseToken(s.text)) proseW += (s.rect[2] - s.rect[0]);
  }
  const selW = info.sx2 - info.sx1;
  if (selW > 0 && proseW / selW >= 0.35) return false;

  /* 长英文单词字符占比（排除 sin/cos/sqrt 等数学函数名）：pdf.js 常把 "f (x) g (x,y)" 合并成长 span，
     用字母长度占比而非单 span 字符数判定，对合并 span 与普通英文散文都稳健 */
  let compactLen = 0;
  let longWordChars = 0;
  for (const s of selSpans) {
    compactLen += s.text.replace(/\s+/g, '').length;
    const wordMatches = s.text.match(/[A-Za-z]{4,}/g) || [];
    for (const w of wordMatches) if (!MATH_FUNC_RE.test(w)) longWordChars += w.length;
  }
  if (compactLen < 4) return false;
  if (longWordChars / compactLen >= 0.3) return false;

  let offsetCount = 0;
  const coreCy = coreCyOf(coreY1, coreY2);
  for (const s of selSpans) {
    if (s.h < 0.85 * coreMedH || Math.abs(s.cy - coreCy) > 0.18 * coreMedH) offsetCount++;
  }
  const compact = joined.replace(/\s+/g, '');
  return MATH_OP_RE.test(compact) || offsetCount >= 2;
}
function coreCyOf(y1, y2) { return (y1 + y2) / 2; }

/* 横向扩展：沿核心行向左/右连上邻近数学 span，遇大间距、式号或散文词截断 */
function expandHorizontalX(info) {
  const { coreY1, coreY2, coreMedH, aspect, maxGapEm } = info;
  const bandTop = coreY1 - 0.35 * coreMedH, bandBot = coreY2 + 0.35 * coreMedH;
  const lineSpans = info.rowSpans.filter((s) => Math.min(s.rect[3], bandBot) - Math.max(s.rect[1], bandTop) > 0)
    .sort((a, b) => a.rect[0] - b.rect[0]);

  let xLeft = info.sx1, xRight = info.sx2;
  /* 向左：每步取 frontier 左侧最近（x2 最大）且严格向左延伸 x1 的 span，xLeft 单调减小保证终止，
     天然处理上下标横向重叠与相邻字形首尾相接（K.x2 == im.x1） */
  for (let guard = 0; guard < 200; guard++) {
    let best = null;
    for (const s of lineSpans) {
      if (!(s.rect[0] < xLeft - 0.00005)) continue;
      if (!best || s.rect[2] > best.rect[2] || (s.rect[2] === best.rect[2] && s.rect[0] < best.rect[0])) best = s;
    }
    if (!best) break;
    const t = best.text.trim();
    if (EQ_TAG_RE.test(t) || isBoundaryProse(t)) break;
    const gapEm = Math.max(0, xLeft - best.rect[2]) * aspect / coreMedH;
    if (gapEm > maxGapEm) break;
    xLeft = best.rect[0];
  }
  /* 向右：对称地取 x1 最小的右侧最近 span，xRight 单调增大 */
  for (let guard = 0; guard < 200; guard++) {
    let best = null;
    for (const s of lineSpans) {
      if (!(s.rect[2] > xRight + 0.00005)) continue;
      if (!best || s.rect[0] < best.rect[0] || (s.rect[0] === best.rect[0] && s.rect[2] > best.rect[2])) best = s;
    }
    if (!best) break;
    const t = best.text.trim();
    if (EQ_TAG_RE.test(t) || isBoundaryProse(t)) break;
    const gapEm = Math.max(0, best.rect[0] - xRight) * aspect / coreMedH;
    if (gapEm > maxGapEm) break;
    xRight = best.rect[2];
  }
  return { xLeft, xRight };
}

export function buildFormulaSelection(baseRects, spanBoxes, opts) {
  try {
    if (!Array.isArray(baseRects) || !baseRects.length) return null;
    const validBase = baseRects.filter((r) => Array.isArray(r) && r.length === 4 &&
      r.every((v) => typeof v === 'number' && isFinite(v)) && r[2] > r[0] && r[3] > r[1]);
    if (!validBase.length) return null;
    const o = opts || {};
    const mode = o.mode === 'force' ? 'force' : 'auto';
    const aspect = typeof o.pageAspect === 'number' && isFinite(o.pageAspect) && o.pageAspect > 0.2 && o.pageAspect < 5
      ? o.pageAspect : 0.75;
    const maxGapEm = typeof o.maxGapEm === 'number' && isFinite(o.maxGapEm) && o.maxGapEm >= 0.5
      ? o.maxGapEm : 3.2;

    const spans = normalizeSpans(spanBoxes);
    if (!spans.length) return null;

    const medH = median(validBase.map((r) => r[3] - r[1]));
    if (!(medH > 0)) return null;
    const groups = groupBaseRects(validBase, medH);
    if (mode === 'auto' && groups.length !== 1) return null;

    const padX = 0.25 * medH / aspect;
    const outRects = [];
    let minCharStart = Infinity, maxCharEnd = -Infinity;

    for (const grp of groups) {
      const gRects = grp.rects;
      const info = snapOneGroup(gRects, spans, medH, aspect, maxGapEm);
      if (mode === 'auto' && !isAutoMathGroup(info)) return null;

      const { xLeft, xRight } = expandHorizontalX(info);
      const yMinLim = info.coreY1 - 1.25 * medH;
      const yMaxLim = info.coreY2 + 0.95 * medH;

      const inc = spans.filter((s) => {
        if (s.cx < xLeft - padX || s.cx > xRight + padX) return false;
        if (s.cy < yMinLim || s.cy > yMaxLim) return false;
        if (isBoundaryProse(s.text)) return false;
        return true;
      });
      if (!inc.length) {
        if (mode === 'auto') return null;
        continue;
      }

      /* 按横向连续段分组，每段输出 1 个干净外接矩形 */
      const sortedX = inc.slice().sort((a, b) => a.rect[0] - b.rect[0]);
      const segGapX = maxGapEm * medH / aspect;
      const segs = [];
      for (const s of sortedX) {
        let seg = segs.length ? segs[segs.length - 1] : null;
        if (seg && s.rect[0] - seg.x2 <= segGapX) {
          seg.x2 = Math.max(seg.x2, s.rect[2]);
          seg.y1 = Math.min(seg.y1, s.rect[1]);
          seg.y2 = Math.max(seg.y2, s.rect[3]);
        } else {
          seg = { x1: s.rect[0], x2: s.rect[2], y1: s.rect[1], y2: s.rect[3] };
          segs.push(seg);
        }
      }
      for (const seg of segs) {
        const r = [r4(seg.x1), r4(seg.y1), r4(seg.x2), r4(seg.y2)];
        if (r[2] > r[0] && r[3] > r[1]) outRects.push(r);
      }

      /* 按 DOM 顺序取连续字符区间，保证从 textLayer 全文 slice 出精确子串 */
      let minDi = Infinity, maxDi = -Infinity;
      for (const s of inc) {
        if (s.domIndex < minDi) minDi = s.domIndex;
        if (s.domIndex > maxDi) maxDi = s.domIndex;
      }
      const minDSpan = spans.filter((s) => s.domIndex === minDi)[0];
      const maxDSpan = spans.filter((s) => s.domIndex === maxDi)[0];
      if (minDSpan && minDSpan.charStart >= 0) minCharStart = Math.min(minCharStart, minDSpan.charStart);
      if (maxDSpan && maxDSpan.charEnd >= 0) maxCharEnd = Math.max(maxCharEnd, maxDSpan.charEnd);
    }

    /* 合并相互重叠/嵌套的段矩形，保持边缘干净 */
    outRects.sort((a, b) => a[0] - b[0] || a[1] - b[1]);
    const merged = [];
    for (const r of outRects) {
      let m = false;
      for (const o2 of merged) {
        const ox = Math.min(r[2], o2[2]) - Math.max(r[0], o2[0]);
        const oy = Math.min(r[3], o2[3]) - Math.max(r[1], o2[1]);
        if (ox > -0.0005 && oy > 0.3 * Math.min(r[3] - r[1], o2[3] - o2[1])) {
          o2[0] = Math.min(o2[0], r[0]);
          o2[1] = Math.min(o2[1], r[1]);
          o2[2] = Math.max(o2[2], r[2]);
          o2[3] = Math.max(o2[3], r[3]);
          m = true;
          break;
        }
      }
      if (!m) merged.push(r.slice());
    }
    merged.sort((a, b) => a[1] - b[1] || a[0] - b[0]);
    if (!merged.length) return null;

    return {
      rects: merged.map((r) => [r4(r[0]), r4(r[1]), r4(r[2]), r4(r[3])]),
      charStart: minCharStart === Infinity ? -1 : minCharStart,
      charEnd: maxCharEnd < 0 ? -1 : maxCharEnd,
    };
  } catch (_) {
    return null;
  }
}
