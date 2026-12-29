/**
 * paper-markdown-math.js · 切片 8 Markdown 数学保护与 KaTeX 挂载（D-69 / C-19）
 * ------------------------------------------------------------
 * - protectMarkdownMath(src)：线性游标抽离代码围栏/行内代码之外的数学片段，
 *   替换为占位 token，并返回 restore(html) 把占位恢复为 .lx-math 占位节点；
 * - katexRenderOptions(displayMode)：固定安全参数；
 * - mountNoteMath(root, opts)：对未渲染 .lx-math 调 katex.renderToString 写入
 *   innerHTML（支持 opts.katex 注入；失败加 .lx-math-error 并保留原 LaTeX）。
 */
import { escHtml } from './utils.js';

export function katexRenderOptions(displayMode) {
  return {
    displayMode: !!displayMode,
    throwOnError: false,
    strict: 'ignore',
    trust: false,
  };
}

function isEscaped(s, idx) {
  var c = 0;
  for (var k = idx - 1; k >= 0 && s.charAt(k) === '\\'; k--) c++;
  return c % 2 === 1;
}

function codeRangeAt(ranges, pos) {
  var lo = 0;
  var hi = ranges.length - 1;
  while (lo <= hi) {
    var mid = (lo + hi) >> 1;
    var r = ranges[mid];
    if (pos < r[0]) hi = mid - 1;
    else if (pos >= r[1]) lo = mid + 1;
    else return r;
  }
  return null;
}

function findCloseToken(s, token, from, ranges, failCache) {
  /* 代码区间内与转义位置不算闭定界符；失败结果按 token 缓存起点，
     使未闭合定界符不会每次从头扫到末尾（O(n)）。 */
  if (failCache[token] != null && from >= failCache[token]) return -1;
  var idx = from;
  while (idx < s.length) {
    var at = s.indexOf(token, idx);
    if (at < 0) { failCache[token] = from; return -1; }
    if (!isEscaped(s, at) && !codeRangeAt(ranges, at)) return at;
    idx = at + token.length;
  }
  failCache[token] = from;
  return -1;
}

function findCodeRanges(src) {
  var ranges = [];
  var i = 0;
  var n = src.length;
  while (i < n) {
    if (i === 0 || src.charAt(i - 1) === '\n') {
      var j = i;
      while (j < n && (src.charAt(j) === ' ' || src.charAt(j) === '\t')) j++;
      if (src.substr(j, 3) === '```') {
        var k = src.indexOf('\n', j + 3);
        var end = n;
        while (k >= 0) {
          var ls = k + 1;
          var m = ls;
          while (m < n && (src.charAt(m) === ' ' || src.charAt(m) === '\t')) m++;
          if (src.substr(m, 3) === '```') {
            var le = src.indexOf('\n', m + 3);
            end = le < 0 ? n : le;
            break;
          }
          k = src.indexOf('\n', k + 1);
        }
        if (end > i) { ranges.push([i, end]); i = end; continue; }
      }
    }
    if (src.charAt(i) === '`') {
      var b0 = i;
      while (i < n && src.charAt(i) === '`') i++;
      var needle = src.slice(b0, i);
      var close = src.indexOf(needle, i);
      if (close >= 0) {
        var end2 = close + needle.length;
        ranges.push([b0, end2]);
        i = end2;
      }
      continue;
    }
    i++;
  }
  return ranges;
}

function makePlaceholderHtml(tex, display, raw) {
  var cls = 'lx-math' + (display ? ' lx-math-display' : '');
  return '<span class="' + cls + '" data-display="' + (display ? '1' : '0') +
    '" data-tex="' + escHtml(tex) + '">' + escHtml(raw) + '</span>';
}

export function protectMarkdownMath(src) {
  var s = String(src == null ? '' : src);
  var ranges = findCodeRanges(s);
  var placeholders = [];
  var parts = [];
  var last = 0;
  var rIdx = 0;
  var failCache = {};
  var i = 0;
  var n = s.length;
  function addPlaceholder(tex, display, end) {
    var token = '\u0001LXMATH' + placeholders.length + '\u0001';
    placeholders.push(makePlaceholderHtml(tex, display, s.slice(i, end)));
    parts.push(s.slice(last, i), token);
    last = end;
  }
  while (i < n) {
    if (rIdx < ranges.length) {
      var rg = ranges[rIdx];
      if (i >= rg[0] && i < rg[1]) { i = rg[1]; continue; }
      if (i >= rg[1]) { rIdx++; continue; }
    }
    var ch = s.charAt(i);
    if (ch === '\\') {
      var nx = s.charAt(i + 1);
      if (nx === '[') {
        var closeB = findCloseToken(s, '\\]', i + 2, ranges, failCache);
        if (closeB >= 0) {
          addPlaceholder(s.slice(i + 2, closeB), true, closeB + 2);
          i = closeB + 2;
          continue;
        }
        i += 2;
        continue;
      }
      if (nx === '(') {
        var closeP = findCloseToken(s, '\\)', i + 2, ranges, failCache);
        if (closeP >= 0) {
          addPlaceholder(s.slice(i + 2, closeP), false, closeP + 2);
          i = closeP + 2;
          continue;
        }
        i += 2;
        continue;
      }
      i += 2;
      continue;
    }
    if (ch === '$') {
      if (s.charAt(i + 1) === '$') {
        var closeD = findCloseToken(s, '$$', i + 2, ranges, failCache);
        if (closeD >= 0) {
          addPlaceholder(s.slice(i + 2, closeD), true, closeD + 2);
          i = closeD + 2;
          continue;
        }
        i += 2;
        continue;
      }
      var prev = i > 0 ? s.charAt(i - 1) : '';
      var afterOpen = s.charAt(i + 1);
      if (prev === '\\' || prev === '$' || !afterOpen || /\s/.test(afterOpen) || afterOpen === '$') {
        i++;
        continue;
      }
      var closeI = -1;
      var j = i + 1;
      var cr = 0;
      while (cr < ranges.length && ranges[cr][1] <= j) cr++;
      while (j < n) {
        while (cr < ranges.length && j >= ranges[cr][1]) cr++;
        if (cr < ranges.length && j >= ranges[cr][0] && j < ranges[cr][1]) {
          var seg = s.slice(j, ranges[cr][1]);
          if (seg.indexOf('\n') >= 0 || seg.indexOf('\r') >= 0) break;
          j = ranges[cr][1];
          continue;
        }
        var cj = s.charAt(j);
        if (cj === '\\') { j += 2; continue; }
        if (cj === '\n' || cj === '\r') break;
        if (cj === '$') {
          if (j === i + 1) break;
          var pch = s.charAt(j - 1);
          if (/\s/.test(pch) || pch === '\\') break;
          var nextAfter = s.charAt(j + 1);
          if (nextAfter && /[0-9]/.test(nextAfter)) break;
          closeI = j;
          break;
        }
        j++;
      }
      if (closeI >= 0) {
        addPlaceholder(s.slice(i + 1, closeI), false, closeI + 1);
        i = closeI + 1;
        continue;
      }
      i++;
      continue;
    }
    i++;
  }
  parts.push(s.slice(last));
  var out = parts.join('');
  return {
    text: out,
    restore: function (html) {
      var res = String(html == null ? '' : html);
      if (!placeholders.length) return res;
      return res.replace(/\u0001LXMATH(\d+)\u0001/g, function (m, idx) {
        var k = Number(idx);
        return k >= 0 && k < placeholders.length ? placeholders[k] : m;
      });
    },
  };
}

let katexImportPromise = null;
function loadVendorKatex() {
  if (!katexImportPromise) {
    try {
      katexImportPromise = import('/app/vendor/katex/katex.mjs').then(function (m) {
        return m && (m.default || m);
      }).catch(function () { return null; });
    } catch (_) {
      katexImportPromise = Promise.resolve(null);
    }
  }
  return katexImportPromise;
}

function safeGetAttr(el, name) {
  if (!el) return null;
  try {
    if (typeof el.getAttribute === 'function') {
      var v = el.getAttribute(name);
      if (v != null) return String(v);
    }
  } catch (_) {}
  try {
    if (el.dataset) {
      var camel = name.indexOf('data-') === 0
        ? name.slice(5).replace(/-([a-z])/g, function (m, c) { return c.toUpperCase(); })
        : name;
      if (el.dataset[camel] != null) return String(el.dataset[camel]);
    }
  } catch (_) {}
  return null;
}

function safeSetAttr(el, name, value) {
  if (!el) return;
  try {
    if (typeof el.setAttribute === 'function') { el.setAttribute(name, String(value)); return; }
  } catch (_) {}
  try {
    if (el.dataset) {
      var camel = name.indexOf('data-') === 0
        ? name.slice(5).replace(/-([a-z])/g, function (m, c) { return c.toUpperCase(); })
        : name;
      el.dataset[camel] = String(value);
    }
  } catch (_) {}
}

function addClassSafe(el, cls) {
  if (!el) return;
  try {
    var cur = String(el.className || '');
    if (cur.split(/\s+/).indexOf(cls) < 0) el.className = (cur ? cur + ' ' : '') + cls;
  } catch (_) {}
  try {
    if (el.classList && typeof el.classList.add === 'function') el.classList.add(cls);
  } catch (_) {}
}

function hasClassSafe(el, cls) {
  if (!el) return false;
  if (String(el.className || '').split(/\s+/).indexOf(cls) >= 0) return true;
  try {
    if (el.classList && typeof el.classList.contains === 'function') return el.classList.contains(cls);
  } catch (_) {}
  return false;
}

export function mountNoteMath(root, opts) {
  var o = opts || {};
  if (!root || typeof root.querySelectorAll !== 'function') return Promise.resolve(false);
  var found;
  try {
    found = root.querySelectorAll('.lx-math');
  } catch (_) {
    return Promise.resolve(false);
  }
  var nodes = [];
  if (found && typeof found.length === 'number') {
    for (var i = 0; i < found.length; i++) {
      var el = found[i];
      if (!el) continue;
      var done = safeGetAttr(el, 'data-math-done');
      if (done != null && done !== '') continue;
      nodes.push(el);
    }
  }
  if (!nodes.length) return Promise.resolve(true);
  var injected = o.katex && typeof o.katex.renderToString === 'function'
    ? Promise.resolve(o.katex)
    : loadVendorKatex();
  return injected.then(function (katex) {
    for (var k = 0; k < nodes.length; k++) {
      var node = nodes[k];
      if (!katex || (typeof katex.renderToString !== 'function' && typeof katex.render !== 'function')) {
        addClassSafe(node, 'lx-math-error');
        safeSetAttr(node, 'data-math-done', 'error');
        continue;
      }
      var tex = safeGetAttr(node, 'data-tex');
      if (tex == null) tex = typeof node.textContent === 'string' ? node.textContent : '';
      var disp = safeGetAttr(node, 'data-display');
      var display = disp === '1' || disp === 'true' || hasClassSafe(node, 'lx-math-display');
      var kOpts = katexRenderOptions(display);
      try {
        if (typeof katex.renderToString === 'function') {
          node.innerHTML = katex.renderToString(tex, kOpts);
        } else {
          katex.render(tex, node, kOpts);
        }
        addClassSafe(node, 'lx-math-rendered');
        safeSetAttr(node, 'data-math-done', '1');
      } catch (_) {
        addClassSafe(node, 'lx-math-error');
        safeSetAttr(node, 'data-math-done', '1');
      }
    }
    return true;
  });
}
