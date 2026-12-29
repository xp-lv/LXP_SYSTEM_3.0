/**
 * paper-editor-ops.js · 手动编辑器纯函数（切片 2 K-39 / K-40 / S14）
 * ------------------------------------------------------------
 * 不碰 DOM / localStorage / fetch：
 *   - EDITOR_TOOLBAR：工具栏按钮定义（8 种动作）
 *   - applyMarkdownAction：加粗/斜体/代码/链接/标题/引用/无序列表/有序列表
 *   - indentSelection：Tab / Shift+Tab 缩进（±2 空格/行）
 *   - resolveEditorShortcut：Ctrl/⌘+B/I/K/S、Tab/Shift+Tab、Esc 映射
 *   - buildPatchPayload / buildSaveAsPayload：保存与另存请求体
 *   - lineDiff：前 N 行 LCS 行级对比；超出只并排不高亮
 */
import { NOTE_TEMPLATE } from './paper-note-rules.js';

export const EDITOR_TOOLBAR = [
  { action: 'bold', label: '加粗', key: 'Ctrl/⌘+B' },
  { action: 'italic', label: '斜体', key: 'Ctrl/⌘+I' },
  { action: 'code', label: '代码' },
  { action: 'heading', label: '标题' },
  { action: 'quote', label: '引用' },
  { action: 'ul', label: '列表' },
  { action: 'ol', label: '有序列表' },
  { action: 'link', label: '链接', key: 'Ctrl/⌘+K' },
  { action: 'noteTemplate', label: '模板' },
  { action: 'mathInline', label: '行内公式' },
  { action: 'mathDisplayTag', label: '独立公式' },
  { action: 'symbolTable', label: '符号表' },
];

const LINE_DIFF_MAX_LINES = 2000;

function clampSelection(value, selStart, selEnd) {
  var text = value == null ? '' : String(value);
  var len = text.length;
  var s = typeof selStart === 'number' && Number.isFinite(selStart) ? Math.floor(selStart) : 0;
  var e = typeof selEnd === 'number' && Number.isFinite(selEnd) ? Math.floor(selEnd) : s;
  if (s < 0) s = 0;
  if (s > len) s = len;
  if (e < 0) e = 0;
  if (e > len) e = len;
  if (e < s) { var t = s; s = e; e = t; }
  return { text: text, s: s, e: e };
}

/* 把选区扩到整行（不含行尾换行符）；空选区取当前行。
   若选区正好以换行结尾，不把下一行算进来。 */
function expandToLines(value, selStart, selEnd) {
  var c = clampSelection(value, selStart, selEnd);
  var text = c.text;
  var s = c.s;
  var e = c.e;
  var effEnd = e;
  if (e > s && text.charAt(e - 1) === '\n') effEnd = e - 1;
  var blockStart = text.lastIndexOf('\n', s - 1) + 1;
  if (blockStart < 0) blockStart = 0;
  var nl = text.indexOf('\n', effEnd);
  var blockEnd = nl < 0 ? text.length : nl;
  if (blockEnd < blockStart) blockEnd = blockStart;
  return { text: text, s: s, e: e, blockStart: blockStart, blockEnd: blockEnd };
}

function mapLines(block, prefixes) {
  var lines = block.split('\n');
  var mapped = [];
  var spans = [];
  var cursor = 0;
  for (var i = 0; i < lines.length; i++) {
    var prefix = prefixes(i, lines[i]);
    var line = lines[i];
    mapped.push(prefix + line);
    spans.push({
      start: cursor,               /* 原 block 里的行起点 */
      len: line.length,
      add: prefix.length,          /* 插入前缀长度 */
      remove: 0,
    });
    cursor += line.length + 1;     /* + 换行 */
  }
  return { value: mapped.join('\n'), spans: spans, origLines: lines };
}

export function applyMarkdownAction(value, selStart, selEnd, action) {
  var c = clampSelection(value, selStart, selEnd);
  var text = c.text;
  var s = c.s;
  var e = c.e;

  if (action === 'noteTemplate') {
    var tmpl = NOTE_TEMPLATE;
    var nl = tmpl.indexOf('\n');
    var outT = text.slice(0, s) + tmpl + text.slice(e);
    var curT = s + (nl >= 0 ? nl : tmpl.length);
    return { value: outT, selStart: curT, selEnd: curT };
  }
  if (action === 'mathInline') {
    if (e > s) {
      var selectedM = text.slice(s, e);
      var outM = text.slice(0, s) + '$' + selectedM + '$' + text.slice(e);
      var endM = s + selectedM.length + 2;
      return { value: outM, selStart: endM, selEnd: endM };
    }
    var outEmptyM = text.slice(0, s) + '$x$' + text.slice(s);
    return { value: outEmptyM, selStart: s + 1, selEnd: s + 2 };
  }
  if (action === 'mathDisplayTag') {
    var hasSelD = e > s && text.slice(s, e).trim() !== '';
    var texD = hasSelD ? text.slice(s, e) : '表达式';
    var blockD = '\n\n$$\n' + texD + '\n\\tag{N1}\n$$\n\n';
    var outD = text.slice(0, s) + blockD + text.slice(e);
    var mark = hasSelD ? 'N1' : '表达式';
    var atD = s + blockD.indexOf(mark);
    return { value: outD, selStart: atD, selEnd: atD + mark.length };
  }
  if (action === 'symbolTable') {
    var hasSelS = e > s && text.slice(s, e).trim() !== '';
    var symS = hasSelS ? text.slice(s, e) : 'x';
    var tbl = '## 符号约定\n\n| 符号 | 含义 | 备注 |\n|---|---|---|\n| $' + symS + '$ | 含义 | — |\n';
    var outS = text.slice(0, s) + tbl + text.slice(e);
    var symCell = '$' + symS + '$';
    var cellAt = s + tbl.indexOf(symCell);
    return hasSelS
      ? { value: outS, selStart: cellAt, selEnd: cellAt + symCell.length }
      : { value: outS, selStart: cellAt + 1, selEnd: cellAt + 2 };
  }

  var wrap = null;
  if (action === 'bold') wrap = { before: '**', after: '**', placeholder: '粗体' };
  else if (action === 'italic') wrap = { before: '*', after: '*', placeholder: '斜体' };
  else if (action === 'code') wrap = { before: '`', after: '`', placeholder: '代码' };
  else if (action === 'link') wrap = { before: '[', after: '](https://)', placeholder: '链接' };

  if (wrap) {
    if (e > s) {
      var selected = text.slice(s, e);
      var next = text.slice(0, s) + wrap.before + selected + wrap.after + text.slice(e);
      return {
        value: next,
        selStart: s + wrap.before.length,
        selEnd: s + wrap.before.length + selected.length,
      };
    }
    var inserted = wrap.before + wrap.placeholder + wrap.after;
    var nextEmpty = text.slice(0, s) + inserted + text.slice(s);
    return {
      value: nextEmpty,
      selStart: s + wrap.before.length,
      selEnd: s + wrap.before.length + wrap.placeholder.length,
    };
  }

  if (action === 'heading' || action === 'quote' || action === 'ul' || action === 'ol') {
    var ex = expandToLines(text, s, e);
    var block = text.slice(ex.blockStart, ex.blockEnd);
    var mapped = mapLines(block, function (i) {
      if (action === 'heading') return '## ';
      if (action === 'quote') return '> ';
      if (action === 'ul') return '- ';
      return (i + 1) + '. ';
    });
    var out = text.slice(0, ex.blockStart) + mapped.value + text.slice(ex.blockEnd);
    return {
      value: out,
      selStart: ex.blockStart,
      selEnd: ex.blockStart + mapped.value.length,
    };
  }

  return { value: text, selStart: s, selEnd: e };
}

/* 计算行在 block 内的位置映射；rel 是相对 block 起点的偏移。 */
function locateLine(spans, rel) {
  if (!spans.length) return { index: 0, offset: 0 };
  for (var i = 0; i < spans.length; i++) {
    var sp = spans[i];
    var end = sp.start + sp.len;
    if (rel <= end) return { index: i, offset: Math.max(0, rel - sp.start) };
  }
  var last = spans.length - 1;
  return { index: last, offset: spans[last].len };
}

function mapPosition(spans, rel, outdent) {
  var loc = locateLine(spans, rel);
  var sum = 0;
  for (var i = 0; i < loc.index; i++) {
    sum += outdent ? spans[i].remove : spans[i].add;
  }
  if (!outdent) {
    /* 插入的前缀落在该行行首，即选区位置之前（含行首光标） */
    sum += spans[loc.index].add;
    return rel + sum;
  }
  /* 删除行首空白：落在被删空白内的位置回到行首 */
  var removedBeforeInLine = Math.min(spans[loc.index].remove, loc.offset);
  return rel - sum - removedBeforeInLine;
}

function leadingRemoveCount(line) {
  var m = /^(\t| {1,2})/.exec(line);
  return m ? m[1].length : 0;
}

export function indentSelection(value, selStart, selEnd, outdent) {
  var c = clampSelection(value, selStart, selEnd);
  var text = c.text;
  var ex = expandToLines(text, c.s, c.e);
  var block = text.slice(ex.blockStart, ex.blockEnd);
  var lines = block.split('\n');
  var mappedLines = [];
  var spans = [];
  var cursor = 0;
  for (var i = 0; i < lines.length; i++) {
    var line = lines[i];
    var add = 0;
    var remove = 0;
    var nextLine = line;
    if (outdent) {
      remove = leadingRemoveCount(line);
      nextLine = remove ? line.slice(remove) : line;
    } else {
      add = 2;
      nextLine = '  ' + line;
    }
    mappedLines.push(nextLine);
    spans.push({ start: cursor, len: line.length, add: add, remove: remove });
    cursor += line.length + 1;
  }
  var newBlock = mappedLines.join('\n');
  var out = text.slice(0, ex.blockStart) + newBlock + text.slice(ex.blockEnd);
  var relS = Math.max(0, Math.min(block.length, c.s - ex.blockStart));
  var relE = Math.max(0, Math.min(block.length, c.e - ex.blockStart));
  var newS = ex.blockStart + mapPosition(spans, relS, !!outdent);
  var newE = ex.blockStart + mapPosition(spans, relE, !!outdent);
  if (newS > newE) { var t = newS; newS = newE; newE = t; }
  return { value: out, selStart: newS, selEnd: newE };
}

export function resolveEditorShortcut(key, mods, ctx) {
  if (!ctx || !ctx.editorOpen) return null;
  var m = mods || {};
  var k = key == null ? '' : String(key);
  if (k === 'Escape' || k === 'Esc') return 'escape';
  if (k === 'Tab') {
    if (m.ctrl || m.meta || m.alt) return null;
    return m.shift ? 'outdent' : 'indent';
  }
  if (!(m.ctrl || m.meta) || m.alt) return null;
  var lower = k.length === 1 ? k.toLowerCase() : k;
  if (lower === 'b') return 'bold';
  if (lower === 'i') return 'italic';
  if (lower === 'k') return 'link';
  if (lower === 's') return 'save';
  return null;
}

export function buildPatchPayload(draft, base) {
  var d = draft || {};
  var b = base || {};
  var out = { body: d.body == null ? '' : String(d.body) };
  if (d.tags !== undefined) out.tags = Array.isArray(d.tags) ? d.tags.slice() : d.tags;
  if (d.summary !== undefined) out.summary = d.summary == null ? '' : String(d.summary);
  if (d.color !== undefined) out.color = d.color == null ? '' : String(d.color);
  if (d.anchor !== undefined) {
    out.anchor = d.anchor == null
      ? null
      : (function () {
          try { return JSON.parse(JSON.stringify(d.anchor)); } catch (_) { return d.anchor; }
        })();
  }
  if (d.extraAnchors !== undefined) {
    out.extraAnchors = Array.isArray(d.extraAnchors)
      ? d.extraAnchors.map(function (a) {
          try { return JSON.parse(JSON.stringify(a)); } catch (_) { return a; }
        })
      : d.extraAnchors;
  }
  out.baseUpdatedAt = b.baseUpdatedAt;
  out.baseContentHash = b.baseContentHash;
  return out;
}

export function buildSaveAsPayload(note, draft) {
  var n = note || {};
  var d = draft || {};
  var anchor = null;
  if (n.anchor != null) {
    try { anchor = JSON.parse(JSON.stringify(n.anchor)); } catch (_) { anchor = n.anchor; }
  }
  /* T-87：另存生成新笔记——正文用本地草稿，锚点与标签同原笔记 */
  var out = {
    type: n.type,
    anchor: anchor,
    tags: Array.isArray(n.tags) ? n.tags.slice() : [],
    body: d.body == null ? '' : String(d.body),
  };
  if (typeof n.summary === 'string' && n.summary !== '') out.summary = n.summary;
  if (typeof n.color === 'string' && n.color !== '') out.color = n.color;
  if (Array.isArray(n.extraAnchors) && n.extraAnchors.length > 0) {
    try { out.extraAnchors = JSON.parse(JSON.stringify(n.extraAnchors)); }
    catch (_) { out.extraAnchors = n.extraAnchors.slice(); }
  }
  return out;
}

function splitDiffLines(text) {
  var s = text == null ? '' : String(text);
  s = s.replace(/\r\n?/g, '\n');
  if (s === '') return [];
  return s.split('\n');
}

/* 行级对比：前 maxLines 行做 LCS 对齐；超过 maxLines 的按行号并排、不高亮。
   rows: { remote, local, remoteNo, localNo, changed }；remote 为服务端（左），local 为草稿（右）。 */
export function lineDiff(remoteText, localText, opts) {
  var o = opts || {};
  var limit = typeof o.maxLines === 'number' && Number.isFinite(o.maxLines) && o.maxLines >= 0
    ? Math.floor(o.maxLines) : LINE_DIFF_MAX_LINES;
  var remoteLines = splitDiffLines(remoteText);
  var localLines = splitDiffLines(localText);
  var truncated = remoteLines.length > limit || localLines.length > limit;
  var rHead = remoteLines.slice(0, limit);
  var lHead = localLines.slice(0, limit);
  var rows = [];

  /* 先剥掉公共前后缀，冲突文本通常只在中间不同，能显著缩小 LCS 规模 */
  var rn = rHead.length, ln = lHead.length;
  var prefix = 0;
  while (prefix < rn && prefix < ln && rHead[prefix] === lHead[prefix]) prefix++;
  var suffix = 0;
  while (suffix < rn - prefix && suffix < ln - prefix &&
    rHead[rn - 1 - suffix] === lHead[ln - 1 - suffix]) suffix++;

  for (var pi = 0; pi < prefix; pi++) {
    rows.push({ remote: rHead[pi], local: lHead[pi], remoteNo: pi + 1, localNo: pi + 1, changed: false });
  }

  var rMidEnd = rn - suffix;
  var lMidEnd = ln - suffix;
  var am = rHead.slice(prefix, rMidEnd);
  var bm = lHead.slice(prefix, lMidEnd);
  var n = am.length, m = bm.length;
  if (n > 0 || m > 0) {
    var mid = [];
    if (n === 0) {
      for (var bj = 0; bj < m; bj++)
        mid.push({ remote: null, local: bm[bj], remoteNo: null, localNo: prefix + bj + 1, changed: true });
    } else if (m === 0) {
      for (var ai0 = 0; ai0 < n; ai0++)
        mid.push({ remote: am[ai0], local: null, remoteNo: prefix + ai0 + 1, localNo: null, changed: true });
    } else {
      /* 大矩阵快速路径：两侧没有任何公共行时 LCS 为 0，直接输出与 DP 回溯等价的结果
         （先全部服务端行，再全部草稿行），避免 2000×2000 平方级 DP 冻结界面（T-87） */
      var noCommon = false;
      if (n * m > 100000) {
        var localSet = new Set(bm);
        noCommon = true;
        for (var qi = 0; qi < n; qi++) {
          if (localSet.has(am[qi])) { noCommon = false; break; }
        }
      }
      if (noCommon) {
        for (var ai1 = 0; ai1 < n; ai1++) {
          mid.push({ remote: am[ai1], local: null, remoteNo: prefix + ai1 + 1, localNo: null, changed: true });
        }
        for (var bj1 = 0; bj1 < m; bj1++) {
          mid.push({ remote: null, local: bm[bj1], remoteNo: null, localNo: prefix + bj1 + 1, changed: true });
        }
      } else {
      var cols = m + 1;
      var cells = (n + 1) * cols;
      var dp = Math.min(n, m) <= 65535 ? new Uint16Array(cells) : new Uint32Array(cells);
      for (var i = 1; i <= n; i++) {
        var rowOff = i * cols;
        var prevOff = (i - 1) * cols;
        var ai = am[i - 1];
        for (var j = 1; j <= m; j++) {
          if (ai === bm[j - 1]) {
            dp[rowOff + j] = dp[prevOff + j - 1] + 1;
          } else {
            var up = dp[prevOff + j];
            var left = dp[rowOff + j - 1];
            dp[rowOff + j] = up >= left ? up : left;
          }
        }
      }
      var bi = n, bj2 = m;
      while (bi > 0 || bj2 > 0) {
        if (bi > 0 && bj2 > 0 && am[bi - 1] === bm[bj2 - 1]) {
          mid.push({
            remote: am[bi - 1], local: bm[bj2 - 1],
            remoteNo: prefix + bi, localNo: prefix + bj2, changed: false,
          });
          bi--; bj2--;
        } else if (bj2 > 0 && (bi === 0 || dp[bi * cols + bj2 - 1] >= dp[(bi - 1) * cols + bj2])) {
          mid.push({
            remote: null, local: bm[bj2 - 1],
            remoteNo: null, localNo: prefix + bj2, changed: true,
          });
          bj2--;
        } else {
          mid.push({
            remote: am[bi - 1], local: null,
            remoteNo: prefix + bi, localNo: null, changed: true,
          });
          bi--;
        }
      }
      mid.reverse();
      }
    }
    for (var mi = 0; mi < mid.length; mi++) rows.push(mid[mi]);
  }

  for (var si = 0; si < suffix; si++) {
    var ri = rMidEnd + si;
    var li = lMidEnd + si;
    rows.push({
      remote: rHead[ri], local: lHead[li],
      remoteNo: ri + 1, localNo: li + 1, changed: false,
    });
  }

  if (truncated) {
    var maxAll = Math.max(remoteLines.length, localLines.length);
    for (var k = limit; k < maxAll; k++) {
      var hasR = k < remoteLines.length;
      var hasL = k < localLines.length;
      rows.push({
        remote: hasR ? remoteLines[k] : null,
        local: hasL ? localLines[k] : null,
        remoteNo: hasR ? k + 1 : null,
        localNo: hasL ? k + 1 : null,
        changed: false,
      });
    }
  }

  return { truncated: truncated, rows: rows };
}
