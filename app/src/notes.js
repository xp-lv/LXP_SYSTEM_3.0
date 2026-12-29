/**
 * notes.js · 任务笔记（服务端固定路径 notes/<taskId>.md）
 * ------------------------------------------------------------
 * 写：POST /api/agent/notes（只建固定路径文件 + 登记 link 附件；正文由 ZCODE / 用户直写）
 * 读：GET /api/notes?taskId=（检视栏预览 / 笔记查看器）
 * 渲染：轻量 Markdown——先转义再排版，禁止原生 HTML。
 */
import {authHeaders} from './sync.js';
import {ensureSummary} from './attachments.js';
import {escHtml} from './utils.js';
import {protectMarkdownMath, mountNoteMath} from './paper-markdown-math.js';

function jsonOrError(r) {
  return r.json().catch(function () { return {}; }).then(function (d) {
    if (!r.ok) throw new Error(d.error || ('HTTP ' + r.status));
    return d;
  });
}

/** 新建/复用任务笔记：幂等，已有文件不会覆盖。 */
export function createNote(taskId) {
  return fetch('/api/agent/notes', {
    method: 'POST',
    headers: Object.assign({'Content-Type': 'application/json'}, authHeaders()),
    body: JSON.stringify({taskId: taskId, by: 'user'}),
  }).then(jsonOrError);
}

/** 读任务笔记；不存在返回 null（不是错误）。 */
export function readNote(taskId) {
  return fetch('/api/notes?taskId=' + encodeURIComponent(taskId), {
    headers: authHeaders(), cache: 'no-store',
  }).then(function (r) {
    if (r.status === 404) return null;
    return jsonOrError(r);
  });
}

/* ================= 复制（含非安全上下文回退） =================
   navigator.clipboard 只在安全上下文可用（https / localhost）；局域网 http 访问时
   canvas / 隧道之外的地址会没有它，所以加一个 textarea + execCommand 回退。 */
export function copyText(text) {
  var raw = String(text == null ? '' : text);
  if (!raw || typeof document === 'undefined') return Promise.resolve(false);
  function fallback() {
    try {
      var ta = document.createElement('textarea');
      ta.value = raw;
      ta.setAttribute('readonly', '');
      ta.style.cssText = 'position:fixed;left:-9999px;top:0;opacity:0';
      document.body.appendChild(ta);
      ta.select();
      var ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      return !!ok;
    } catch (e) { return false; }
  }
  if (typeof navigator !== 'undefined' && navigator.clipboard && navigator.clipboard.writeText) {
    return navigator.clipboard.writeText(raw).then(function () { return true; }, fallback);
  }
  return Promise.resolve(fallback());
}

function noteToast(msg, ms, act) {
  try {
    if (typeof window !== 'undefined' && window.__notify && window.__notify.toast)
      window.__notify.toast(msg, ms, act);
  } catch (e) {}
}

/** 新建（或复用）任务笔记 → 刷新附件清单 → 打开查看器（路径 + 复制 + 正文）。
 *  opts.onDone(res) 在清单刷新后、查看器打开前执行（检视栏用它重画附件区）；
 *  opts.onFail(err) 失败时执行（恢复按钮）。 */
export function createNoteFlow(node, opts) {
  opts = opts || {};
  if (!node || node.lvl === 'temp') {
    noteToast('临时任务不挂笔记——笔记绑定任务树里的任务');
    return Promise.resolve(null);
  }
  return createNote(node.id).then(function (res) {
    return ensureSummary(true).catch(function () { return null; }).then(function () {
      return opts.onDone ? opts.onDone(res) : null;
    }).then(function () {
      openNoteViewer(node, {created: !!res.created});
      return res;
    });
  }).catch(function (e) {
    noteToast('新建笔记失败：' + ((e && e.message) || e), 3000);
    if (opts.onFail) { try { opts.onFail(e); } catch (_) {} }
    return null;
  });
}

/* ================= 笔记查看器（浮层） =================
   路径取自服务端返回的 absPath（没有则 relPath）；没有笔记时给出「＋ 新建笔记」。 */
export function openNoteViewer(node, opts) {
  if (typeof document === 'undefined') return null;
  var old = document.getElementById('noteViewer');
  if (old) old.remove();
  var idVal = node && node.id;
  var ov = document.createElement('div');
  ov.className = 'gv-ov';
  ov.id = 'noteViewer';
  ov.innerHTML = '<div class="gv-card note-view-card">' +
    '<h4 class="note-view-title"></h4>' +
    '<div class="note-view-path" data-note-viewer-path hidden>' +
      '<code data-note-viewer-abs></code>' +
      '<button class="gv-copy" type="button" data-note-viewer-copy>复制路径</button>' +
    '</div>' +
    '<div class="note-view-body" data-note-viewer-body><div class="gv-note">加载中…</div></div>' +
    '<div class="gv-btns"><button class="no" type="button">关闭</button></div>' +
    '</div>';
  document.body.appendChild(ov);
  var titleEl = ov.querySelector('.note-view-title');
  var pathWrap = ov.querySelector('[data-note-viewer-path]');
  var pathEl = ov.querySelector('[data-note-viewer-abs]');
  var copyBtn = ov.querySelector('[data-note-viewer-copy]');
  var bodyEl = ov.querySelector('[data-note-viewer-body]');
  var closeBtn = ov.querySelector('.no');
  var currentPath = '';
  function setTitle(t) { titleEl.textContent = '笔记 · ' + (t || (node && node.title) || '任务'); }
  function close() {
    ov.remove();
    document.removeEventListener('keydown', onKey, true);
  }
  function onKey(ev) {
    if (ev.key === 'Escape') { ev.stopImmediatePropagation(); close(); }
  }
  setTitle(node && node.title);
  document.addEventListener('keydown', onKey, true);
  closeBtn.onclick = close;
  ov.addEventListener('pointerdown', function (ev) { if (ev.target === ov) close(); });
  copyBtn.onclick = function () {
    if (!currentPath) return;
    copyText(currentPath).then(function (ok) {
      copyBtn.textContent = ok ? '已复制' : '复制失败';
      setTimeout(function () { if (copyBtn.isConnected) copyBtn.textContent = '复制路径'; }, 1200);
    });
  };
  function renderNote(n) {
    setTitle(n.title);
    currentPath = n.absPath || n.relPath || '';
    pathEl.textContent = currentPath;
    pathEl.title = currentPath;
    pathWrap.hidden = !currentPath;
    copyBtn.disabled = !currentPath;
    bodyEl.innerHTML = renderMarkdown(n.text) || '<div class="gv-note">（笔记为空）</div>';
    try { mountNoteMath(bodyEl); } catch (_) {}
  }
  function renderEmpty() {
    currentPath = '';
    pathWrap.hidden = true;
    bodyEl.innerHTML = '<div class="gv-note">这个任务还没有笔记。</div>' +
      '<div class="note-view-actions"><button class="ok" type="button" data-note-viewer-new>＋ 新建笔记</button></div>';
    var b = bodyEl.querySelector('[data-note-viewer-new]');
    if (b) b.onclick = function () {
      if (idVal == null) return;
      b.disabled = true;
      b.textContent = '创建中…';
      createNote(idVal).then(function () {
        return ensureSummary(true).catch(function () { return null; });
      }).then(function () {
        if (ov.isConnected) load();
      }).catch(function (e) {
        b.disabled = false;
        b.textContent = '＋ 新建笔记';
        noteToast('新建笔记失败：' + ((e && e.message) || e), 3000);
      });
    };
  }
  function load() {
    if (idVal == null) { bodyEl.innerHTML = '<div class="gv-note">缺少任务 id</div>'; return; }
    readNote(idVal).then(function (n) {
      if (!ov.isConnected) return;
      if (!n) renderEmpty(); else renderNote(n);
    }).catch(function (e) {
      if (!ov.isConnected) return;
      bodyEl.innerHTML = '<div class="gv-note">笔记读取失败：' + escHtml(e.message) + '</div>';
    });
  }
  load();
  return {ov: ov, close: close, reload: load};
}

/* ================= 轻量 Markdown ================= */
function safeUrl(u) {
  u = String(u || '').trim();
  if (/^\/reader\?/.test(u)) return /^\/reader\?[A-Za-z0-9._~%&=+\-;]+$/.test(u) ? u : '';
  return /^(https?:\/\/|mailto:|zotero:\/\/)/i.test(u) ? u : '';
}
function isUrlBreakCode(c) {
  /* 与正则字符类 [^)\s] 的分隔符集合一致：')' 或任意 JS 空白。 */
  return c === 41 || c === 32 || (c >= 9 && c <= 13) || c === 160 || c === 0x1680 ||
    (c >= 0x2000 && c <= 0x200a) || c === 0x2028 || c === 0x2029 ||
    c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
}
function renderInlineLinks(s) {
  /* 线性扫描替代 /\[([^\]]+)\]\(([^)\s]+)\)/g：正则遇到大量未闭合 '['
     或 '[a](b...' 会对每个 '[' 重新扫到行尾，O(n²) 可让 ≤512KB 的合法正文冻住页面。
     closePos（下一个 ']'）和 sepPos（URL 段后第一个 ')'/空白）随匹配起点单调后移，
     每个字符最多被扫描一次；匹配语义与原正则一致（左起第一个可成功匹配的 '['）。 */
  var n = s.length;
  if (s.indexOf('[') < 0) return s;
  var out = [];
  var last = 0;
  var i = 0;
  var closePos = -1;
  var sepPos = -1;
  for (;;) {
    i = s.indexOf('[', i);
    if (i < 0 || i + 2 >= n) break;
    if (closePos < i + 1) {
      closePos = s.indexOf(']', i + 1);
      if (closePos < 0) closePos = n;
    }
    if (closePos >= n) break;
    var j = closePos;
    if (j === i + 1 || j + 1 >= n || s.charCodeAt(j + 1) !== 40) { i++; continue; }
    var p = j + 2;
    if (p >= n) { i++; continue; }
    if (sepPos < p) {
      var k = p;
      while (k < n && !isUrlBreakCode(s.charCodeAt(k))) k++;
      sepPos = k;
    }
    if (sepPos >= n || sepPos === p || s.charCodeAt(sepPos) !== 41) { i++; continue; }
    var text = s.slice(i + 1, j);
    var url = s.slice(p, sepPos);
    out.push(s.slice(last, i));
    var safe = safeUrl(url);
    out.push(safe ? '<a href="' + safe + '" target="_blank" rel="noopener">' + text + '</a>' : text);
    i = sepPos + 1;
    last = i;
  }
  if (!out.length) return s;
  out.push(s.slice(last));
  return out.join('');
}
function inline(s) {
  s = s.replace(/`([^`]+)`/g, function (_, c) { return '<code>' + c + '</code>'; });
  s = s.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  s = s.replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>');
  return renderInlineLinks(s);
}
function isBlockStart(l) {
  return /^\s*```/.test(l) || /^\s*#{1,6}\s+/.test(l) || /^\s*>/.test(l) ||
    /^\s*([-*+]|\d+\.)\s+/.test(l) || /^\s{0,3}([-*_])\s*(?:\1\s*){2,}$/.test(l);
}
function splitTableRow(line) {
  var t = String(line == null ? '' : line).trim();
  if (t.charAt(0) === '|') t = t.slice(1);
  if (t.charAt(t.length - 1) === '|') t = t.slice(0, -1);
  return t.split('|').map(function (c) { return c.trim(); });
}
function isTableSeparator(line) {
  var cells = splitTableRow(line);
  if (!cells.length) return false;
  for (var i = 0; i < cells.length; i++) {
    if (!/^:?-{3,}:?$/.test(cells[i])) return false;
  }
  return true;
}
function tableAligns(line) {
  return splitTableRow(line).map(function (c) {
    var left = c.charAt(0) === ':';
    var right = c.charAt(c.length - 1) === ':';
    if (left && right) return 'center';
    if (right) return 'right';
    if (left) return 'left';
    return '';
  });
}
function tableCellClass(align) {
  return 'lx-md-cell' + (align ? ' lx-md-align-' + align : '');
}
function renderTable(headers, aligns, rows) {
  var out = ['<div class="lx-table-wrap"><table class="lx-md-table"><thead><tr>'];
  for (var h = 0; h < headers.length; h++) {
    out.push('<th class="' + tableCellClass(aligns[h]) + '">' + inline(escHtml(headers[h])) + '</th>');
  }
  out.push('</tr></thead><tbody>');
  for (var r = 0; r < rows.length; r++) {
    out.push('<tr>');
    for (var c = 0; c < headers.length; c++) {
      out.push('<td class="' + tableCellClass(aligns[c]) + '">' + inline(escHtml(rows[r][c] == null ? '' : rows[r][c])) + '</td>');
    }
    out.push('</tr>');
  }
  out.push('</tbody></table></div>');
  return out.join('');
}
var MAX_QUOTE_DEPTH = 32;
function renderBlocks(src, quoteDepth) {
  var lines = String(src == null ? '' : src).replace(/\r\n?/g, '\n').split('\n');
  var out = [], i = 0, list = null;
  function closeList() {
    if (list) { out.push('</' + list + '>'); list = null; }
  }
  while (i < lines.length) {
    var line = lines[i];
    if (/^\s*```/.test(line)) {
      closeList();
      var buf = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) { buf.push(lines[i]); i++; }
      if (i < lines.length) i++;
      out.push('<pre><code>' + escHtml(buf.join('\n')) + '</code></pre>');
      continue;
    }
    if (!line.trim()) { closeList(); i++; continue; }
    var h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) {
      closeList();
      var n = h[1].length;
      out.push('<h' + n + '>' + inline(escHtml(h[2])) + '</h' + n + '>');
      i++;
      continue;
    }
    if (/^\s{0,3}([-*_])\s*(?:\1\s*){2,}$/.test(line)) {
      closeList(); out.push('<hr>'); i++; continue;
    }
    if (/^\s*>/.test(line)) {
      closeList();
      var q = [];
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        q.push(lines[i].replace(/^\s*>\s?/, '')); i++;
      }
      var isSummaryQuote = q.length > 0 && /^(\*\*摘要\*\*|摘要[：:])\s*/.test(q[0].trim());
      var quoteClass = isSummaryQuote ? ' class="lx-note-summary"' : '';
      if (quoteDepth >= MAX_QUOTE_DEPTH) {
        /* 嵌套超过上限：剩余引用标记按普通段落转义显示，不再递归 renderBlocks，
           避免 2 万个 '>' 触发 RangeError（阅读器会误报「打开论文失败」）。 */
        out.push('<p>' + q.map(function (l) { return inline(escHtml(l)); }).join(' ') + '</p>');
      } else {
        out.push('<blockquote' + quoteClass + '>' + renderBlocks(q.join('\n'), quoteDepth + 1) + '</blockquote>');
      }
      continue;
    }
    var li = line.match(/^\s*([-*+]|\d+\.)\s+(.*)$/);
    if (li) {
      var kind = /\d+\.$/.test(li[1]) ? 'ol' : 'ul';
      if (list !== kind) { closeList(); out.push('<' + kind + '>'); list = kind; }
      out.push('<li>' + inline(escHtml(li[2])) + '</li>');
      i++;
      continue;
    }
    if (line.indexOf('|') >= 0 && i + 1 < lines.length && isTableSeparator(lines[i + 1])) {
      var headers = splitTableRow(line);
      var aligns = tableAligns(lines[i + 1]);
      if (aligns.length === headers.length) {
        closeList();
        i += 2;
        var tRows = [];
        while (i < lines.length && lines[i].trim() && lines[i].indexOf('|') >= 0 &&
               !/^\s*```/.test(lines[i]) && !/^\s*#{1,6}\s+/.test(lines[i]) && !/^\s*>/.test(lines[i])) {
          tRows.push(splitTableRow(lines[i]));
          i++;
        }
        out.push(renderTable(headers, aligns, tRows));
        continue;
      }
    }
    closeList();
    var p = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) { p.push(lines[i]); i++; }
    /* CommonMark 软换行：行内换行合并为空格（长句不被硬断成参差短行），仅行尾两个及以上空格保留硬换行 <br> */
    out.push('<p>' + p.map(function (l) {
      var trimmedEnd = l.replace(/\s+$/, '');
      return { t: inline(escHtml(trimmedEnd)), hard: /\s{2,}$/.test(l) };
    }).map(function (it, idx, arr) {
      return it.t + (idx < arr.length - 1 ? (it.hard ? '<br>' : ' ') : '');
    }).join('') + '</p>');
  }
  closeList();
  return out.join('');
}
export function renderMarkdown(src) {
  var protectedSource = protectMarkdownMath(src);
  return protectedSource.restore(renderBlocks(protectedSource.text, 0));
}
