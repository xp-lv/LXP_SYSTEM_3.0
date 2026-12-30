/* 切片 12 验收测试套件（K-139）：T-295..T-310，每编号恰好一个字面 ta 块。
   隔离铁律：只用 T.tmp()/os.tmpdir() 临时目录、127.0.0.1 随机端口、假 DOM/假 fetch/假时钟；
   不读真实 paper-library/、app/data/、~/.zcode、~/.lxp，不碰 8081 与 Zotero 23119。 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  makeTestPdf,
  startIsolatedServer,
  unzipStoreIndependent,
  repoFile,
} from './helpers-paper-mig.mjs';
import {
  withFakeBrowser,
  makeControlledClock,
  mkRes,
  drain,
  tick,
  makePaper,
  makeAnchoredNote,
} from './helpers-paper-ui.mjs';
import { walkEls, findByClass } from './helpers-paper-slice6.mjs';
import * as store from '../paper-library-store.js';
import { noteAnchors, regionCount } from '../src/paper-note-anchors.js';
import { NOTE_PALETTE, normalizeNoteColor, assignNoteColors, hexToRgba } from '../src/paper-note-colors.js';
import { computeMarginMarkerLayout, computeAvoidingLinkPath, computeHoverTargetAt } from '../src/paper-margin-layout.js';
import { augmentSelectionRects } from '../src/paper-selection-augment.js';
import { buildFormulaSelection } from '../src/paper-formula-select.js';
import { buildAnchorOutlinePath, computeAnchorBounds } from '../src/paper-anchor-shape.js';
import { validateAiNoteBody, NOTE_RULES_VERSION, NOTE_RULES_TEXT } from '../src/paper-note-rules.js';
import { LIVE_MESSAGE_TYPES, validateLiveMessage } from '../src/paper-live-channel.js';

function must(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + ' 期望 ' + JSON.stringify(b) + ' 实得 ' + JSON.stringify(a));
}
function eqj(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((msg || '') + ' 期望 ' + sb + ' 实得 ' + sa);
}
function near(a, b, tol, msg) {
  const t = tol == null ? 1e-6 : tol;
  if (!Number.isFinite(Number(a)) || Math.abs(Number(a) - b) > t)
    throw new Error((msg || '') + ' 期望 ' + b + '（±' + t + '）实得 ' + a);
}
function clone(v) {
  return JSON.parse(JSON.stringify(v));
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}
function sha256File(p) {
  return sha256(fs.readFileSync(p));
}

/* IC12-3 ⑤ 概念笔记测试夹具常量 */
const CONCEPT_NOTE_BODY = '# 高斯基窄极限概念\n\n> **摘要**：同中心高斯密度在窄基极限下退化为 δ 单点筛选，是式 (7) 对角近似的直观来源。\n\n这个概念与具体页码无关，可关联同篇式 (7) 的笔记（推导细节：$J_i \\approx a_i U_i$ 见内联式）。\n';
const CONCEPT_SUMMARY = '这是一条超过十五字的概念摘要说明文字';

/* IC12-3 ④ 真实夹具（逐字原样复制） */
const EQ7_RECTS = [[0.3801,0.4799,0.5003,0.4981],[0.5319,0.4799,0.6231,0.4981],[0.8053,0.4799,0.8243,0.4981],[0.3944,0.4818,0.4756,0.4953],[0.4755,0.4818,0.4837,0.4944],[0.5777,0.4818,0.6123,0.4953],[0.5319,0.4827,0.5745,0.4953]];
const EQ8_FIXTURE = {"raw":[[0.2858,0.6432,0.3005,0.6583],[0.3005,0.6489,0.3167,0.6595],[0.322,0.6432,0.3347,0.6583],[0.3392,0.6432,0.3477,0.6583],[0.3482,0.6418,0.3547,0.6524],[0.3477,0.6501,0.3534,0.6607],[0.4053,0.6432,0.4159,0.6583],[0.4159,0.6489,0.4205,0.6595],[0.4213,0.6432,0.4277,0.6583],[0.4277,0.6432,0.4376,0.6583],[0.4376,0.6432,0.4439,0.6583],[0.4439,0.6432,0.4517,0.6583],[0.4522,0.6432,0.4586,0.6583],[0.4586,0.6432,0.4684,0.6583],[0.4685,0.6432,0.473,0.6583],[0.4757,0.6432,0.4856,0.6583],[0.4856,0.6418,0.4893,0.6524],[0.4901,0.6432,0.4965,0.6583],[0.4965,0.6432,0.5071,0.6583],[0.5071,0.6489,0.5186,0.6595],[0.5194,0.6432,0.5258,0.6583],[0.5258,0.6432,0.5356,0.6583],[0.5356,0.6418,0.5394,0.6524],[0.5402,0.6432,0.5465,0.6583],[0.5465,0.6432,0.555,0.6583],[0.555,0.6432,0.5649,0.6583],[0.5649,0.6418,0.5686,0.6524],[0.5695,0.6432,0.5779,0.6583],[0.5779,0.6432,0.5878,0.6583],[0.5878,0.6432,0.5923,0.6583],[0.6276,0.6432,0.638,0.6583],[0.6425,0.6432,0.6552,0.6583],[0.6597,0.6432,0.6775,0.6583],[0.6775,0.6416,0.6877,0.6522],[0.6877,0.6416,0.6941,0.6522],[0.6775,0.6508,0.6861,0.6614],[0.695,0.6432,0.7096,0.6583],[0.7096,0.6432,0.7142,0.6583]],"spans":[{"text":"K","rect":[0.2858,0.6432,0.3005,0.6583]},{"text":"im","rect":[0.3005,0.6489,0.3167,0.6595]},{"text":"=","rect":[0.322,0.6432,0.3347,0.6583]},{"text":"k","rect":[0.3392,0.6432,0.3477,0.6583]},{"text":"2","rect":[0.3482,0.6418,0.3547,0.6524]},{"text":"b","rect":[0.3477,0.6501,0.3534,0.6607]},{"text":"Z","rect":[0.3582,0.6261,0.3672,0.6412]},{"text":"D","rect":[0.3672,0.6585,0.3779,0.669]},{"text":"Z","rect":[0.3818,0.6261,0.3908,0.6412]},{"text":"D","rect":[0.3908,0.6585,0.4014,0.669]},{"text":"ψ","rect":[0.4053,0.6432,0.4159,0.6583]},{"text":"i","rect":[0.4159,0.6489,0.4205,0.6595]},{"text":"(","rect":[0.4213,0.6432,0.4277,0.6583]},{"text":"x","rect":[0.4277,0.6432,0.4376,0.6583]},{"text":")","rect":[0.4376,0.6432,0.4439,0.6583]},{"text":"g","rect":[0.4439,0.6432,0.4517,0.6583]},{"text":"(","rect":[0.4522,0.6432,0.4586,0.6583]},{"text":"x","rect":[0.4586,0.6432,0.4684,0.6583]},{"text":",","rect":[0.4685,0.6432,0.473,0.6583]},{"text":"x","rect":[0.4757,0.6432,0.4856,0.6583]},{"text":"′","rect":[0.4856,0.6418,0.4893,0.6524]},{"text":")","rect":[0.4901,0.6432,0.4965,0.6583]},{"text":"ψ","rect":[0.4965,0.6432,0.5071,0.6583]},{"text":"m","rect":[0.5071,0.6489,0.5186,0.6595]},{"text":"(","rect":[0.5194,0.6432,0.5258,0.6583]},{"text":"x","rect":[0.5258,0.6432,0.5356,0.6583]},{"text":"′","rect":[0.5356,0.6418,0.5394,0.6524]},{"text":")","rect":[0.5402,0.6432,0.5465,0.6583]},{"text":"d","rect":[0.5465,0.6432,0.555,0.6583]},{"text":"x","rect":[0.555,0.6432,0.5649,0.6583]},{"text":"′","rect":[0.5649,0.6418,0.5686,0.6524]},{"text":"d","rect":[0.5695,0.6432,0.5779,0.6583]},{"text":"x","rect":[0.5779,0.6432,0.5878,0.6583]},{"text":",","rect":[0.5878,0.6432,0.5923,0.6583]},{"text":"S","rect":[0.6276,0.6432,0.638,0.6583]},{"text":"=","rect":[0.6425,0.6432,0.6552,0.6583]},{"text":"M","rect":[0.6597,0.6432,0.6775,0.6583]},{"text":"−","rect":[0.6775,0.6416,0.6877,0.6522]},{"text":"1","rect":[0.6877,0.6416,0.6941,0.6522]},{"text":"ψ","rect":[0.6775,0.6508,0.6861,0.6614]},{"text":"K","rect":[0.695,0.6432,0.7096,0.6583]},{"text":".","rect":[0.7096,0.6432,0.7142,0.6583]},{"text":"(8)","rect":[0.8056,0.6432,0.8246,0.6583]},{"text":",","rect":[0.2255,0.672,0.23,0.6871]},{"text":"S","rect":[0.2327,0.672,0.2431,0.6871]},{"text":"∈","rect":[0.2477,0.672,0.2585,0.6871]},{"text":"C","rect":[0.263,0.672,0.2748,0.6871]},{"text":"N","rect":[0.2748,0.6712,0.2851,0.6818]},{"text":"ψ","rect":[0.2851,0.6751,0.2927,0.6826]},{"text":"×","rect":[0.2938,0.6712,0.304,0.6818]},{"text":"N","rect":[0.304,0.6712,0.3143,0.6818]},{"text":"ψ","rect":[0.3143,0.6751,0.3219,0.6826]},{"text":". The entry","rect":[0.3238,0.672,0.3935,0.6871]},{"text":"K","rect":[0.3969,0.672,0.4116,0.6871]},{"text":"im","rect":[0.4116,0.6777,0.4277,0.6882]},{"text":"is the inner product of test function","rect":[0.4319,0.672,0.6524,0.6871]},{"text":"ψ","rect":[0.6558,0.672,0.6664,0.6871]},{"text":"i","rect":[0.6664,0.6777,0.671,0.6882]},{"text":"with the field generated","rect":[0.6752,0.672,0.8235,0.6871]},{"text":"ψ","rect":[0.3986,0.687,0.4092,0.7021]},{"text":"m","rect":[0.4092,0.6927,0.4207,0.7033]},{"text":". Multiplication by","rect":[0.4215,0.687,0.546,0.7021]},{"text":"M","rect":[0.5501,0.687,0.5679,0.7021]},{"text":"−","rect":[0.5679,0.6854,0.5781,0.696]},{"text":"1","rect":[0.5781,0.6854,0.5845,0.696]},{"text":"ψ","rect":[0.5679,0.6946,0.5765,0.7052]},{"text":"converts these projections into field","rect":[0.5894,0.687,0.8235,0.7021]},{"text":"S","rect":[0.3478,0.7024,0.3582,0.7175]},{"text":"maps contrast-source coefficients to their scattered-field contribution in","rect":[0.3623,0.7024,0.8235,0.7175]}],"expectedAdded":[[0.3582,0.6261,0.3672,0.6412],[0.3818,0.6261,0.3908,0.6412],[0.3672,0.6585,0.3779,0.669],[0.3908,0.6585,0.4014,0.669]]};

/* DC9-5 / T-271 同夹具 20 矩形 */
const RECTS_EQ6 = [
  [0.263, 0.3155, 0.2925, 0.3337],
  [0.2763, 0.3234, 0.2925, 0.3322],
  [0.2933, 0.3155, 0.3334, 0.3337],
  [0.2933, 0.317, 0.3334, 0.3311],
  [0.338, 0.302, 0.3554, 0.3217],
  [0.338, 0.3065, 0.3473, 0.3191],
  [0.3388, 0.3342, 0.3607, 0.3469],
  [0.3388, 0.3366, 0.3607, 0.3454],
  [0.3642, 0.3155, 0.4137, 0.3337],
  [0.3642, 0.3185, 0.4137, 0.3337],
  [0.4145, 0.3155, 0.4226, 0.3337],
  [0.4543, 0.3155, 0.5797, 0.3337],
  [0.4543, 0.3185, 0.4782, 0.3337],
  [0.481, 0.317, 0.5547, 0.3356],
  [0.5435, 0.3137, 0.6053, 0.3337],
  [0.5806, 0.317, 0.5887, 0.3302],
  [0.637, 0.3155, 0.7406, 0.3337],
  [0.637, 0.3185, 0.6923, 0.3337],
  [0.6951, 0.317, 0.7298, 0.3311],
  [0.8056, 0.3155, 0.8246, 0.3337],
];

function subpathsOf(d) {
  return String(d).split(/(?=M\s)/).map(s => s.trim()).filter(Boolean);
}
function pathPairs(d) {
  const nums = String(d).match(/-?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi)?.map(Number) || [];
  const out = [];
  for (let i = 0; i + 1 < nums.length; i += 2) out.push([nums[i], nums[i + 1]]);
  return out;
}
function mCount(d) { return (String(d).match(/M\s/g) || []).length; }
function zCount(d) { return (String(d).match(/Z/g) || []).length; }

/* HTTP 小工具（隔离 server） */
async function req(base, pathname, opts) {
  const o = opts || {};
  const init = { method: o.method || 'GET', headers: { Authorization: 'Bearer t' } };
  if (o.json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(o.json);
  } else if (o.raw !== undefined) {
    init.headers['Content-Type'] = o.contentType || 'application/pdf';
    init.body = o.raw;
  }
  const r = await fetch(base + pathname, init);
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  return { status: r.status, headers: r.headers, text, body };
}
async function createPaperRaw(base, data) {
  const r = await req(base, '/api/paper-library/papers', { method: 'POST', json: data || {} });
  must(r.status === 201 && r.body && r.body.paper, '建论文应 201：' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function uploadPdfRaw(base, paperId, buf) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/pdf', {
    method: 'POST', raw: buf, contentType: 'application/pdf',
  });
  must(r.status === 201 && r.body && r.body.paper && r.body.paper.pdf, '上传 PDF 应 201：' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function createNoteRaw(base, paperId, payload) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/notes', {
    method: 'POST', json: payload || {},
  });
  must(r.status === 201 && r.body && r.body.note, '建笔记应 201：' + r.status + ' ' + r.text);
  return r.body.note;
}
async function getPaperDetail(base, paperId) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId));
  must(r.status === 200 && r.body, '读论文详情应 200：' + r.status + ' ' + r.text);
  return r.body;
}

/* 旧 hash 独立对照（不含 color 键的 canonical JSON + 正文 sha256；DC12-1） */
function canonicalAnchorLegacy(a) {
  if (a == null) return null;
  const out = { page: a.page };
  if (a.pageLabel != null) out.pageLabel = a.pageLabel;
  if (a.rects != null) out.rects = a.rects;
  if (a.quote != null) out.quote = a.quote;
  if (a.section != null) out.section = a.section;
  if (a.attachmentKey != null) out.attachmentKey = a.attachmentKey;
  return out;
}
function legacyNoteHash(n, body) {
  const extras = Array.isArray(n.extraAnchors) ? n.extraAnchors : [];
  const canonical = JSON.stringify({
    schema: n.schema,
    id: n.id,
    paper: n.paper,
    pdfId: n.pdfId == null ? null : n.pdfId,
    type: n.type,
    anchor: canonicalAnchorLegacy(n.anchor),
    ...(extras.length ? { extraAnchors: extras.map(canonicalAnchorLegacy) } : {}),
    tags: n.tags || [],
    ...(typeof n.summary === 'string' && n.summary !== '' ? { summary: n.summary } : {}),
    contextTaskId: n.contextTaskId == null ? null : n.contextTaskId,
    createdAt: n.createdAt,
    updatedAt: n.updatedAt,
    deletedAt: n.deletedAt == null ? null : n.deletedAt,
  });
  return 'sha256:' + sha256(Buffer.from(canonical + '\n' + body, 'utf8'));
}

/* 纯函数 / DOM 桩小工具 */
function extractFnBody(src, name) {
  const i = src.indexOf('function ' + name + '(');
  if (i < 0) return null;
  const b = src.indexOf('{', i);
  if (b < 0) return null;
  let depth = 0;
  for (let j = b; j < src.length; j++) {
    const ch = src[j];
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(b + 1, j);
    }
  }
  return null;
}
function readNoteColorVar(el) {
  if (!el || !el.style) return '';
  let v = '';
  try {
    if (typeof el.style.getPropertyValue === 'function') v = el.style.getPropertyValue('--note-color');
  } catch (_) {}
  if (!v) { try { v = el.style['--note-color'] || ''; } catch (_) {} }
  return String(v || '');
}
function cssRuleBody(css, selector) {
  const esc = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(esc + '\\s*\\{([^}]*)\\}').exec(css);
  return m ? m[1] : null;
}
function stripCssComments(s) {
  return String(s).replace(/\/\*[\s\S]*?\*\//g, '');
}
function hasClass(el, cls) {
  if (!el) return false;
  if (el.classList && typeof el.classList.contains === 'function' && el.classList.contains(cls)) return true;
  return (' ' + String(el.className || '') + ' ').indexOf(' ' + cls + ' ') >= 0;
}
async function waitForCond(fn, label, tries) {
  const n = tries || 80;
  for (let i = 0; i < n; i++) {
    if (fn()) return;
    await tick();
  }
  throw new Error('等待超时：' + (label || ''));
}

/* 精简假 DOM（供真实 createPdfReader 使用；支持 .class / tag / 后代 / [data-page="N"]） */
function makePdfDom() {
  function splitCls(s) { return String(s || '').split(/\s+/).filter(Boolean); }
  function makeClassList(el) {
    return {
      add(c) { const set = new Set(splitCls(el.className)); set.add(c); el.className = [...set].join(' '); },
      remove(c) { const set = new Set(splitCls(el.className)); set.delete(c); el.className = [...set].join(' '); },
      toggle(c, force) {
        const set = new Set(splitCls(el.className));
        const on = force === undefined ? !set.has(c) : !!force;
        if (on) set.add(c); else set.delete(c);
        el.className = [...set].join(' ');
        return on;
      },
      contains(c) { return splitCls(el.className).includes(c); },
      _set() { return splitCls(el.className); },
    };
  }
  function makeStyle() {
    const st = {
      _props: Object.create(null),
      setProperty(k, v) { st[k] = String(v); st._props[k] = String(v); },
      getPropertyValue(k) {
        if (Object.prototype.hasOwnProperty.call(st._props, k)) return st._props[k];
        return st[k] != null ? String(st[k]) : '';
      },
    };
    return st;
  }
  function matchCompound(el, part) {
    if (!el || el.nodeType !== 1) return false;
    const m = /^([a-zA-Z0-9_-]+)?((?:\.[A-Za-z0-9_-]+)*)((?:\[[^\]]+\])*)$/.exec(part);
    if (!m) return false;
    if (m[1] && String(el.tagName || '').toLowerCase() !== m[1].toLowerCase()) return false;
    for (const cls of (m[2] || '').split('.').filter(Boolean)) {
      if (!el.classList.contains(cls)) return false;
    }
    const attrRe = /\[([^=\]]+)(?:="([^"]*)")?\]/g;
    let am;
    while ((am = attrRe.exec(m[3] || ''))) {
      const k = am[1], want = am[2];
      let got = null;
      if (k === 'data-page' && el.dataset && el.dataset.page != null) got = String(el.dataset.page);
      if (got == null && typeof el.getAttribute === 'function') got = el.getAttribute(k);
      if (want === undefined) { if (got == null) return false; }
      else if (String(got) !== want) return false;
    }
    return true;
  }
  function matchesSelector(el, sel) {
    return String(sel || '').split(',').some(function (one) {
      const parts = one.trim().split(/\s+/).filter(Boolean);
      if (!parts.length) return false;
      if (!matchCompound(el, parts[parts.length - 1])) return false;
      let cur = el.parentElement;
      for (let pi = parts.length - 2; pi >= 0; pi--) {
        let found = false;
        while (cur) {
          if (matchCompound(cur, parts[pi])) { found = true; cur = cur.parentElement; break; }
          cur = cur.parentElement;
        }
        if (!found) return false;
      }
      return true;
    });
  }
  function descendants(root, out) {
    for (const c of root._children || []) {
      if (c && c.nodeType === 1) { out.push(c); descendants(c, out); }
    }
    return out;
  }
  function queryAll(root, sel) {
    return descendants(root, []).filter(el => matchesSelector(el, sel));
  }
  const docListeners = new Map();
  const winListeners = new Map();
  function makeElement(tag) {
    const el = {
      nodeType: 1,
      tagName: String(tag || 'div').toUpperCase(),
      className: '', id: '', style: makeStyle(), dataset: {}, hidden: false, disabled: false,
      value: '', textContent: '', parentElement: null, _children: [], _attrs: Object.create(null),
      _listeners: new Map(), _rect: null, _html: '',
      get innerHTML() { return this._html || ''; },
      set innerHTML(v) { this._html = String(v); this._children = []; },
      get firstChild() { return this._children[0] || null; },
      appendChild(child) { child.parentElement = this; this._children.push(child); return child; },
      removeChild(child) {
        const i = this._children.indexOf(child);
        if (i >= 0) this._children.splice(i, 1);
        child.parentElement = null;
        return child;
      },
      remove() {
        if (this.parentElement) {
          const i = this.parentElement._children.indexOf(this);
          if (i >= 0) this.parentElement._children.splice(i, 1);
          this.parentElement = null;
        }
      },
      addEventListener(type, fn) {
        if (!this._listeners.has(type)) this._listeners.set(type, []);
        this._listeners.get(type).push(fn);
      },
      removeEventListener(type, fn) {
        const a = this._listeners.get(type);
        if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
      },
      setAttribute(k, v) {
        const key = String(k);
        this._attrs[key] = String(v);
        if (key.indexOf('data-') === 0) {
          const camel = key.slice(5).replace(/-([a-z])/g, function (_m, c) { return c.toUpperCase(); });
          this.dataset[camel] = String(v);
        }
      },
      getAttribute(k) {
        const key = String(k);
        if (Object.prototype.hasOwnProperty.call(this._attrs, key)) return this._attrs[key];
        if (key.indexOf('data-') === 0) {
          const camel = key.slice(5).replace(/-([a-z])/g, function (_m, c) { return c.toUpperCase(); });
          if (this.dataset[camel] != null) return String(this.dataset[camel]);
        }
        return null;
      },
      querySelector(sel) { return queryAll(this, sel)[0] || null; },
      querySelectorAll(sel) { return queryAll(this, sel); },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matchCompound(cur, sel)) return cur;
          cur = cur.parentElement || null;
        }
        return null;
      },
      contains(node) {
        let cur = node;
        while (cur) {
          if (cur === this) return true;
          cur = cur.parentElement || null;
        }
        return false;
      },
      getBoundingClientRect() {
        return this._rect || { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      },
      getContext() { return {}; },
      focus() {},
      blur() {},
    };
    el.classList = makeClassList(el);
    return el;
  }
  function makeTextNode(text) {
    return { nodeType: 3, textContent: String(text), parentElement: null };
  }
  const doc = {
    body: null,
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const a = docListeners.get(type);
      if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
    },
    createElement(tag) { return makeElement(tag); },
    createTextNode(text) { return makeTextNode(text); },
    querySelector() { return null; },
    getElementById() { return null; },
  };
  doc.body = makeElement('body');
  const state = { currentSelection: null };
  const win = {
    devicePixelRatio: 1,
    innerWidth: 1024,
    innerHeight: 768,
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const a = winListeners.get(type);
      if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
    },
    getSelection() { return state.currentSelection; },
  };
  function emitDoc(type, ev) {
    const a = (docListeners.get(type) || []).slice();
    for (const fn of a) fn(ev || {});
    return a.length;
  }
  return { doc: doc, document: doc, window: win, state: state, emitDoc: emitDoc };
}

function makeFakePdfjs(numPages) {
  const n = numPages || 1;
  function pageOf(no) {
    return {
      getViewport(arg) {
        const s = (arg && arg.scale) || 1;
        return {
          width: 400 * s, height: 600 * s, scale: s, rotation: 0, pageNo: no,
          rawDims: { pageWidth: 400, pageHeight: 600, pageX: 0, pageY: 0 },
        };
      },
      render() { return { promise: Promise.resolve(), cancel() {} }; },
      streamTextContent() { return {}; },
    };
  }
  class FakeTextLayer {
    constructor(opts) { this.container = opts.container; this.viewport = opts.viewport; }
    render() { return Promise.resolve(); }
    cancel() {}
  }
  return {
    GlobalWorkerOptions: {},
    TextLayer: FakeTextLayer,
    getDocument() {
      return {
        promise: Promise.resolve({
          numPages: n,
          getPage: function (no) { return Promise.resolve(pageOf(no)); },
          destroy() {},
        }),
        destroy() {},
      };
    },
  };
}

const PDF_GLOBAL_KEYS = ['document', 'window', 'requestAnimationFrame', 'cancelAnimationFrame'];
async function withPdfDom(fn) {
  const dom = makePdfDom();
  const saved = {};
  for (const k of PDF_GLOBAL_KEYS) {
    saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
      ? { has: true, value: globalThis[k] } : { has: false };
  }
  let raf = 0;
  try {
    globalThis.document = dom.document;
    globalThis.window = dom.window;
    globalThis.requestAnimationFrame = function () { return ++raf; };
    globalThis.cancelAnimationFrame = function () {};
    return await fn(dom);
  } finally {
    for (const k of PDF_GLOBAL_KEYS) {
      if (saved[k].has) globalThis[k] = saved[k].value;
      else delete globalThis[k];
    }
  }
}

let pdfImportSeq = 0;
async function createReaderOnDom(dom, extra) {
  const mod = await import('../src/pdf-reader.js?slice12-pdf=' + (++pdfImportSeq));
  const container = dom.doc.createElement('div');
  container.clientWidth = 424;
  container._rect = { left: 0, top: 0, right: 1000, bottom: 900, width: 1000, height: 900 };
  dom.doc.body.appendChild(container);
  const selections = [];
  const rejects = [];
  const opts = Object.assign({
    container: container,
    url: '/api/paper-library/pdfs/sha256:' + 'c'.repeat(64),
    headers: {},
    pdfjsLib: makeFakePdfjs(1),
    onSelection: function (s) { selections.push(s); },
    onSelectionReject: function (e) { rejects.push(e); },
  }, extra || {});
  const reader = mod.createPdfReader(opts);
  return { mod: mod, reader: reader, container: container, selections: selections, rejects: rejects };
}
function pageBoxesOf(container) {
  const scrollEl = (container._children || []).find(c => hasClass(c, 'plr-pdf-scroll'));
  if (!scrollEl) return { scrollEl: null, boxes: [] };
  return { scrollEl: scrollEl, boxes: (scrollEl._children || []).filter(c => hasClass(c, 'plr-page-box')) };
}

/* 阅读器页控制器假环境（T-114 同款精简复刻） */
function makeFakeChannel(instanceId) {
  const id = instanceId || 'inst_s12reader01';
  const ch = {
    sent: [],
    started: false,
    closed: false,
    context: null,
    handlers: null,
    getState() { return { instanceId: id, transport: 'broadcast' }; },
    setContext(ctx) { ch.context = ctx; return true; },
    start(h) { ch.started = true; ch.handlers = h || {}; },
    send() { ch.sent.push(Array.prototype.slice.call(arguments)); return true; },
    close() { ch.closed = true; },
    emit(msg) {
      if (ch.handlers && typeof ch.handlers.onMessage === 'function') return ch.handlers.onMessage(msg);
      return false;
    },
  };
  return ch;
}
function makeFakePdfFactory() {
  const state = { opts: null, anchors: [], goToAnchor: [], goToPage: [], visible: [], destroyed: 0 };
  function factory(config) {
    state.opts = config;
    return {
      setAnchors(list) { state.anchors = Array.isArray(list) ? list.slice() : []; },
      goToAnchor(a) { state.goToAnchor.push(a); return true; },
      goToPage(p) { state.goToPage.push(p); },
      getVisibleAnchors() { return typeof state.visible === 'function' ? state.visible() : state.visible.slice(); },
      clearSelection() {},
      destroy() { state.destroyed++; },
    };
  }
  factory.state = state;
  return factory;
}
function makeReadyPaper(id, title) {
  const p = makePaper(id, title);
  p.pdfStatus = 'ready';
  p.pdf = { id: 'sha256:' + 'a'.repeat(64), filename: 'demo.pdf', size: 1234, pages: 3 };
  return p;
}
function makeConceptNote(paperId, id, body, color, summary) {
  return {
    schema: 'paper-note/1', id: id, paper: paperId, pdfId: null, type: 'concept', anchor: null,
    extraAnchors: [], summary: summary || '', color: color || '', tags: [], contextTaskId: null,
    createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z', deletedAt: null,
    body: body, contentHash: 'sha256:test-' + id,
  };
}

function makeReaderHarness(b, o) {
  const opts = o || {};
  const root = b.doc.createElement('div');
  b.body.appendChild(root);
  const paper = opts.paper || makeReadyPaper(opts.paperId || 'p_s12r', 'Reader S12');
  const notes = opts.notes || [];
  const calls = [];
  const fetchImpl = opts.fetchImpl || function (url, init) {
    const method = String((init && init.method) || 'GET').toUpperCase();
    calls.push({ url: String(url), method: method });
    if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: notes }));
    return Promise.resolve(mkRes({ paper: paper }));
  };
  const ch = opts.channel || makeFakeChannel();
  const pdf = makeFakePdfFactory();
  const clock = makeControlledClock(0);
  const toasts = [];
  const readerPage = opts.readerPage;
  const ctl = readerPage.createReaderPageController({
    root: root,
    search: '?paper=' + encodeURIComponent(paper.id),
    win: b.win, doc: b.doc,
    fetchImpl: fetchImpl,
    channel: ch,
    pdfFactory: pdf,
    toastFn: function (m, k) { toasts.push({ m: m, k: k }); },
    now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
  });
  return { root: root, ctl: ctl, ch: ch, pdf: pdf, clock: clock, calls: calls, toasts: toasts, paper: paper, notes: notes };
}

function makeAnchorEl(b, pdfEl, noteId, boxRef) {
  const el = b.doc.createElement('div');
  el.className = 'plr-anchor-rect';
  el.dataset.noteId = noteId;
  el.dataset.page = '1';
  el.getBoundingClientRect = function () {
    const x = boxRef();
    return {
      left: x.left, top: x.top, right: x.right, bottom: x.bottom,
      width: x.right - x.left, height: x.bottom - x.top,
    };
  };
  pdfEl.appendChild(el);
  return el;
}
function boxOf(left, top, right, bottom) {
  return { left: left, top: top, right: right, bottom: bottom, width: right - left, height: bottom - top };
}

let canvasImportSeq = 0;
async function openCanvasFixture(b, o) {
  const paper = o.paper;
  const notes = o.notes || [];
  const layout = o.layout;
  globalThis.fetch = function (url, init) {
    url = String(url);
    init = init || {};
    const method = String(init.method || 'GET').toUpperCase();
    if (url === '/api/paper-library/papers/' + paper.id && method === 'GET') {
      return Promise.resolve(mkRes({
        paper: paper, notes: notes, layout: layout,
        links: [], linksUpdatedAt: 'T_links', danglingLinkIds: [],
        layoutCorrupt: false, linksCorrupt: false,
      }));
    }
    if (/\/layout$/.test(url) && method === 'PUT') {
      const body = JSON.parse(init.body || '{}');
      layout.canvas = body.canvas || layout.canvas;
      layout.notes = body.notes || layout.notes;
      layout.updatedAt = 'T_put';
      return Promise.resolve(mkRes({ layout: layout }));
    }
    if (/\/notes$/.test(url) && method === 'GET') {
      return Promise.resolve(mkRes({ notes: notes }));
    }
    return Promise.resolve(mkRes({ error: 'not found' }, 404));
  };
  const mod = await import('../src/paper-library.js?slice12-canvas=' + (++canvasImportSeq));
  mod.openReader(paper.id);
  let el = null;
  for (let i = 0; i < 160 && !el; i++) {
    await tick();
    el = (b.dom.body._children || []).find(c => c.className === 'plr-overlay');
    if (el && el.querySelector('#plrTitle').textContent !== paper.title) el = null;
  }
  must(!!el, '阅读器浮层未加载');
  await drain(6);
  const layer = el.querySelector('#plrStickyLayer');
  return { mod: mod, el: el, layer: layer, layout: layout };
}

export async function run(T) {
  const ta = T.ta;
  const tmp = T.tmp;
  const readerPage = await import('../src/reader-page.js');

  /* ================= T-295 ================= */
  await ta('T-295 store 概念 CRUD、color 归一化/序列化/清空与旧 contentHash 不变', async () => {
    const root = tmp('s12-store-295');
    store.configure({ root: root });
    const p0 = store.createPaper({ title: 'Concept Store Paper' });
    const pdfBuf = makeTestPdf(['Concept page one text', 'Concept page two text'], { marker: 'c295' });
    const p = store.uploadPdf(p0.id, pdfBuf, 'c295.pdf');
    const urlPaper = store.createPaper({ title: 'URL Only Concept', url: 'https://example.com/c295' });

    const note = store.createNote(p.id, {
      type: 'concept',
      body: '# 概念标题\n\n这是概念笔记正文内容。',
      summary: '这是一条超过十五字的概念摘要说明文字',
      color: '#7EB6FF',
    });
    eq(note.type, 'concept', 'type concept');
    eq(note.pdfId, null, 'concept pdfId=null');
    eq(note.anchor, null, 'concept anchor=null');
    eq(note.color, '#7eb6ff', 'color 小写归一化');
    eq(note.status, undefined);
    const disk = fs.readFileSync(path.join(root, 'papers', p.id, 'notes', note.id + '.md'), 'utf8');
    must(disk.includes('type: concept'), '磁盘 .md 含 type: concept');
    must(disk.includes('color: "#7eb6ff"'), '磁盘 .md 含带双引号 color: "#7eb6ff"：' + disk.split('\n').slice(0, 14).join(' | '));

    const listed = store.listNotes(p.id).find(n => n.id === note.id);
    must(!!listed, 'listNotes 应含概念笔记');
    eq(listed.color, '#7eb6ff', 'listNotes 读回 color');
    eq(store.getNote(note.id).color, '#7eb6ff', 'getNote 读回 color');

    const patched = store.updateNote(note.id, { color: '#5AD2C8' }, { updatedAt: note.updatedAt, contentHash: note.contentHash });
    eq(patched.color, '#5ad2c8', 'PATCH color 更新');
    must(patched.contentHash !== note.contentHash, 'PATCH color 后 contentHash 更新');
    eq(store.getNote(note.id).color, '#5ad2c8', '重新读回 PATCH 后颜色');

    const cleared = store.updateNote(note.id, { color: '' }, { updatedAt: patched.updatedAt, contentHash: patched.contentHash });
    eq(cleared.color, '', 'PATCH color 空串清空');
    const disk2 = fs.readFileSync(path.join(root, 'papers', p.id, 'notes', note.id + '.md'), 'utf8');
    must(!/^color:/m.test(disk2), '清空后 .md 不含 color: 行');

    /* 未设 color 的 anchored 笔记 contentHash 与旧公式（不含 color 键）一致 */
    const anchored = store.createNote(p.id, {
      anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'Legacy hash quote 295' },
      body: 'anchored body for legacy hash',
      summary: '旧笔记摘要文字',
      tags: ['t1'],
    });
    eq(anchored.type, 'anchored');
    eq(anchored.color, '', '未设 color 默认空串');
    const anchoredDisk = fs.readFileSync(path.join(root, 'papers', p.id, 'notes', anchored.id + '.md'), 'utf8');
    must(!/^color:/m.test(anchoredDisk), '未设 color 的 .md 不写 color 行');
    eq(anchored.contentHash, legacyNoteHash(anchored, anchored.body), '旧公式 contentHash 逐字节一致（不含 color）');
    /* URL-only 论文也允许建概念笔记 */
    const urlConcept = store.createNote(urlPaper.id, { type: 'concept', body: '# 网址论文概念\n\n正文' });
    eq(urlConcept.type, 'concept');
    eq(urlConcept.pdfId, null);

    function expect422(fn, substr, label) {
      let e = null;
      try { fn(); } catch (err) { e = err; }
      must(!!e, label + ' 应 422 拒绝');
      eq(e.status, 422, label + ' status 422');
      if (substr) must(String(e.message).includes(substr), label + ' message 含「' + substr + '」，实得 ' + e.message);
    }
    expect422(() => store.createNote(p.id, {
      type: 'concept', body: '# 概念\n\n带锚点非法',
      anchor: { page: 1, rects: [[0.1, 0.1, 0.2, 0.2]], quote: 'q' },
    }), '概念笔记不能带锚点', 'concept 带非空 anchor');
    expect422(() => store.createNote(p.id, {
      type: 'concept', body: '# 概念\n\n带附加锚点非法',
      extraAnchors: [{ page: 1, rects: [[0.1, 0.1, 0.2, 0.2]], quote: 'q2' }],
    }), '概念笔记不能带附加锚点', 'concept 带非空 extraAnchors');
    expect422(() => store.createNote(p.id, {
      type: 'concept', body: '# 概念\n\n颜色非法', color: 'red',
    }), 'note.color 必须是 #rrggbb 格式', 'concept color red');
    expect422(() => store.createNote(p.id, {
      type: 'concept', body: '# 概念\n\n颜色类型非法', color: 123,
    }), 'note.color 非法', 'concept color 123');
  });

  /* ================= T-296 ================= */
  await ta('T-296 schema 一致性、T-181 pin、zip 往返与重锚豁免概念笔记', async () => {
    /* ① schema 与 T-181 pin */
    const schemaPath = repoFile('app/schemas/paper-note.schema.json');
    const schemaText = fs.readFileSync(schemaPath, 'utf8');
    const schema = JSON.parse(schemaText);
    must(Array.isArray(schema.properties.type.enum) && schema.properties.type.enum.includes('concept'), 'schema type.enum 含 concept');
    eq(schema.properties.color && schema.properties.color.pattern, '^#[0-9a-f]{6}$', 'schema color.pattern');
    const sePath = new URL('./suite-paper-search-export.mjs', import.meta.url);
    const seSrc = fs.readFileSync(sePath, 'utf8');
    const pinM = /'paper-note\.schema\.json':\s*'([0-9a-f]{64})'/.exec(seSrc);
    must(!!pinM, 'T-181 应含 paper-note.schema.json sha256 pin');
    eq(sha256(fs.readFileSync(schemaPath)), pinM[1], 'schema 文件 sha256 与 T-181 pin 一致');

    let srvA = null;
    let srvB = null;
    try {
      srvA = await startIsolatedServer(T);
      const paper = await createPaperRaw(srvA.base, { title: 'Concept Roundtrip 296' });
      await uploadPdfRaw(srvA.base, paper.id, makeTestPdf(['Old page one', 'Old page two'], { marker: 'old296' }));
      const anchored = await createNoteRaw(srvA.base, paper.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'UniqueQuoteAnchor296' },
        body: 'Anchored body 296',
      });
      const concept = await createNoteRaw(srvA.base, paper.id, {
        type: 'concept',
        body: '# 概念往返笔记\n\nConceptRoundtrip296 概念正文内容。',
        summary: '概念笔记往返摘要说明',
        color: '#7eb6ff',
      });
      eq(concept.type, 'concept');
      eq(concept.color, '#7eb6ff');

      /* ② zip 导出（先拿 zip 字节，稍后在独立服务 B 导入；store 是模块单例，不能同时开两个 server） */
      const exRes = await fetch(srvA.base + '/api/paper-library/export?paperIds=' + encodeURIComponent(paper.id) + '&includePdf=1', {
        headers: { Authorization: 'Bearer t' },
      });
      eq(exRes.status, 200, '导出 zip 应 200');
      must((exRes.headers.get('content-type') || '').includes('zip'), '导出 content-type zip');
      const zip = Buffer.from(await exRes.arrayBuffer());

      /* ③ 重锚 plan/commit（同一 srvA）：concept keep、commit 后 contentHash/updatedAt/color 完全不变 */
      const before = (await req(srvA.base, '/api/paper-library/notes/' + encodeURIComponent(concept.id))).body.note;
      const newPdf = makeTestPdf([
        'New version page one: UniqueQuoteAnchor296 appears uniquely here.',
        'Second page of the new pdf',
      ], { marker: 'new296' });
      const planR = await req(srvA.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/reanchor/plan', {
        method: 'POST', raw: newPdf, contentType: 'application/pdf',
      });
      eq(planR.status, 200, 'reanchor plan 应 200：' + planR.status + ' ' + planR.text);
      const plan = planR.body;
      const cItem = plan.items.find(it => it.noteId === concept.id);
      must(!!cItem, 'plan items 应含概念笔记项');
      eq(cItem.action, 'keep', '概念笔记 plan action=keep');
      eq(cItem.type, 'concept', '概念笔记 plan type=concept');
      eq(cItem.oldPage, null, '概念笔记 oldPage=null');
      eq(cItem.newPage, null, '概念笔记 newPage=null');
      const aItem = plan.items.find(it => it.noteId === anchored.id);
      must(!!aItem, 'plan items 应含 anchored 笔记项');
      must(['remap', 'stale', 'keep'].includes(aItem.action), 'anchored plan action 正常：' + aItem.action);

      const commitR = await req(srvA.base, '/api/paper-library/papers/' + encodeURIComponent(paper.id) + '/reanchor/commit', {
        method: 'POST', json: { token: plan.token, baseUpdatedAt: plan.baseUpdatedAt, confirm: true },
      });
      eq(commitR.status, 200, 'reanchor commit 应 200：' + commitR.status + ' ' + commitR.text);
      const after = (await req(srvA.base, '/api/paper-library/notes/' + encodeURIComponent(concept.id))).body.note;
      eq(after.contentHash, before.contentHash, 'commit 后概念笔记 contentHash 完全相等');
      eq(after.updatedAt, before.updatedAt, 'commit 后概念笔记 updatedAt 完全相等');
      eq(after.color, before.color, 'commit 后概念笔记 color 完全相等');
      eq(after.color, '#7eb6ff', '概念笔记 color 保持 #7eb6ff');
      eq(after.stale, undefined, '概念笔记不标 stale');
      must(after.stale !== true, '概念笔记 stale 非 true');
      eq(after.body, before.body, 'commit 后概念笔记正文不变');
      await srvA.close();
      srvA = null;

      /* ② zip 导入新库 onConflict:rename */
      srvB = await startIsolatedServer(T);
      const impRes = await fetch(srvB.base + '/api/paper-library/import?dryRun=false&onConflict=rename', {
        method: 'POST', headers: { 'Content-Type': 'application/zip', Authorization: 'Bearer t' }, body: zip,
      });
      const impText = await impRes.text();
      let impBody = null;
      try { impBody = JSON.parse(impText); } catch (_) {}
      eq(impRes.status, 200, '导入应 200：' + impRes.status + ' ' + impText);
      must(impBody && Array.isArray(impBody.imported) && impBody.imported.length === 1, '导入 imported 1 篇：' + impText);
      const newPaperId = impBody.imported[0].finalPaperId;
      must(typeof newPaperId === 'string' && newPaperId && newPaperId !== paper.id, 'rename 应产生新 paperId');
      const detailB = await getPaperDetail(srvB.base, newPaperId);
      const importedConcept = detailB.notes.find(n => n.type === 'concept');
      must(!!importedConcept, '导入新库应读回概念笔记');
      eq(importedConcept.type, 'concept', '导入保留 type concept');
      eq(importedConcept.color, '#7eb6ff', '导入保留 color');
      must(importedConcept.body.includes('ConceptRoundtrip296'), '导入保留正文');
      eq(importedConcept.anchor, null, '导入概念笔记 anchor null');
      must(detailB.notes.some(n => n.type === 'anchored' && n.body === 'Anchored body 296'), 'anchored 笔记同样往返');
    } finally {
      try { if (srvB) await srvB.close(); } catch (_) {}
      try { if (srvA) await srvA.close(); } catch (_) {}
    }
  });

  /* ================= T-297 ================= */
  await ta('T-297 既有规则边界不破与概念检索/上传/生命周期', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaperRaw(srv.base, { title: 'Rule Boundary 297' });
      const withPdf = await uploadPdfRaw(srv.base, paper.id, makeTestPdf(['Rule page one'], { marker: 'r297' }));

      /* ① PDF 论文 paper-summary 仍 422；anchored 无 anchor 仍 422 */
      const sumR = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST', json: { type: 'paper-summary', body: '新增论文级总笔记应被拒绝' },
      });
      eq(sumR.status, 422, 'PDF 论文新建 paper-summary 应 422：' + sumR.status + ' ' + sumR.text);
      must(sumR.text.includes('PDF 论文的笔记必须有锚点'), 'paper-summary 拒绝文案保持：' + sumR.text);
      const noAnchorR = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST', json: { type: 'anchored', body: '无锚点 anchored 笔记' },
      });
      eq(noAnchorR.status, 422, 'PDF 论文 anchored 无 anchor 应 422：' + noAnchorR.status + ' ' + noAnchorR.text);
      must(noAnchorR.text.includes('anchor'), 'anchored 拒绝文案含 anchor：' + noAnchorR.text);

      /* ② URL-only 论文建 1 篇概念笔记后上传 PDF 首次成功 */
      const urlPaper = await createPaperRaw(srv.base, { title: 'URL Concept Upload 297', url: 'https://example.com/297' });
      const concept = await createNoteRaw(srv.base, urlPaper.id, {
        type: 'concept',
        body: '# 概念检索笔记\n\nConceptUniqueSearchWord297 这是概念笔记正文。',
        summary: '概念笔记摘要用于检索',
        color: '#7eb6ff',
      });
      eq(concept.type, 'concept');
      const upR = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(urlPaper.id) + '/pdf', {
        method: 'POST', raw: makeTestPdf(['Uploaded after concept'], { marker: 'up297' }), contentType: 'application/pdf',
      });
      eq(upR.status, 201, 'URL-only 有概念笔记后首次上传 PDF 应 201：' + upR.status + ' ' + upR.text);
      must(upR.body && upR.body.paper && upR.body.paper.pdf && upR.body.paper.pdf.id, '上传后 paper.pdf 存在');

      /* ③ 搜索概念正文独特词命中该概念笔记 */
      const reindex = await req(srv.base, '/api/paper-library/search/reindex', { method: 'POST', json: {} });
      eq(reindex.status, 200, 'search/reindex 应 200');
      const searchR = await req(srv.base, '/api/paper-library/search?q=ConceptUniqueSearchWord297');
      eq(searchR.status, 200, '搜索应 200：' + searchR.status + ' ' + searchR.text);
      const hit = (searchR.body.papers || []).find(p => p.id === urlPaper.id);
      must(!!hit, '搜索应命中概念笔记所在论文');
      must(Array.isArray(hit.matchedIn) && hit.matchedIn.includes('note'), 'matchedIn 含 note：' + JSON.stringify(hit.matchedIn));
      must(Array.isArray(hit.snippets) && hit.snippets.some(s => s.noteId === concept.id && String(s.text).includes('ConceptUniqueSearchWord297')),
        'snippets 应带该概念笔记与命中词：' + JSON.stringify(hit.snippets));

      /* ④ 概念笔记 DELETE 软删 → restore 后 type 与 color 保留 */
      const delR = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(concept.id), {
        method: 'DELETE', json: { baseUpdatedAt: concept.updatedAt, baseContentHash: concept.contentHash },
      });
      eq(delR.status, 200, '删除概念笔记应 200：' + delR.status + ' ' + delR.text);
      const goneR = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(concept.id));
      eq(goneR.status, 404, '软删后 GET 应 404');
      const restoreR = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(concept.id) + '/restore', { method: 'POST', json: {} });
      eq(restoreR.status, 200, '恢复概念笔记应 200：' + restoreR.status + ' ' + restoreR.text);
      const restored = restoreR.body.note;
      eq(restored.type, 'concept', '恢复后 type 保留');
      eq(restored.color, '#7eb6ff', '恢复后 color 保留');
      eq(restored.anchor, null, '恢复后 anchor=null');

      /* ⑤ noteAnchors / regionCount 对概念笔记返回 [] / 0 */
      eqj(noteAnchors(restored), [], 'noteAnchors(concept) 返回 []');
      eq(regionCount(restored), 0, 'regionCount(concept) 返回 0');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-298 ================= */
  await ta('T-298 MCP 概念写入/预检/更新与工具 schema', async () => {
    const mcp = await import(pathToFileURL(repoFile('tools/lxp-paper-mcp.mjs')).href);
    const TOOL_DEFS = mcp.TOOL_DEFS;
    const callTool = mcp.callTool;

    /* ① 工具 schema */
    eq(TOOL_DEFS.length, 9, 'MCP 工具数恒为 9');
    const byName = {};
    for (const def of TOOL_DEFS) byName[def.name] = def;
    const writeDef = byName.paper_write_note;
    const validateDef = byName.paper_validate_note;
    const updateDef = byName.paper_update_note;
    must(!!writeDef && !!validateDef && !!updateDef, '三个工具定义存在');
    must(Array.isArray(writeDef.inputSchema.properties.type.enum) &&
      writeDef.inputSchema.properties.type.enum.includes('anchored') &&
      writeDef.inputSchema.properties.type.enum.includes('concept'), 'write type.enum 含 anchored 与 concept');
    must(!!writeDef.inputSchema.properties.color, 'write properties 含 color');
    must(Array.isArray(validateDef.inputSchema.properties.type.enum) &&
      validateDef.inputSchema.properties.type.enum.includes('concept'), 'validate type.enum 含 concept');
    must(!!updateDef.inputSchema.properties.color, 'update properties 含 color');
    eqj(writeDef.inputSchema.required, ['paperId', 'body'], 'write required 不变');
    eqj(validateDef.inputSchema.required, ['body'], 'validate required 不变');
    eq(writeDef.inputSchema.additionalProperties, false, 'write additionalProperties:false');
    eq(validateDef.inputSchema.additionalProperties, false, 'validate additionalProperties:false');
    eq(updateDef.inputSchema.additionalProperties, false, 'update additionalProperties:false');

    /* ② validateAiNoteBody 概念宽松预检与规则文本 */
    const okRes = validateAiNoteBody({ body: CONCEPT_NOTE_BODY, summary: CONCEPT_SUMMARY, type: 'concept' });
    eq(okRes.ok, true, '概念合规正文预检 ok:true：' + JSON.stringify(okRes.violations));
    const noTitle = validateAiNoteBody({ body: '没有一级标题的正文内容。', summary: CONCEPT_SUMMARY, type: 'concept' });
    eq(noTitle.ok, false, '概念缺标题 ok:false');
    must(Array.isArray(noTitle.violations) && noTitle.violations.some(v => v.ruleId === 'NR-01'), '缺标题 violations 含 NR-01');
    const shortSum = validateAiNoteBody({ body: '# 概念标题\n\n正文内容足够但不带摘要块。', summary: '太短', type: 'concept' });
    eq(shortSum.ok, false, '概念摘要不足 15 字 ok:false');
    must(Array.isArray(shortSum.violations) && shortSum.violations.some(v => v.ruleId === 'NR-02'), '短摘要 violations 含 NR-02');
    eq(NOTE_RULES_VERSION, 'LXP_NOTE_RULES_V1', 'NOTE_RULES_VERSION 不变');
    for (const kw of ['LXP_NOTE_RULES_V1', 'NR-01', 'NR-02', 'NR-04', 'NR-05', 'NR-06', 'NR-07', '原文依据']) {
      must(NOTE_RULES_TEXT.includes(kw), 'NOTE_RULES_TEXT 保留旧关键词：' + kw);
    }
    for (const kw of ['概念笔记补充', 'type 为 concept']) {
      must(NOTE_RULES_TEXT.includes(kw), 'NOTE_RULES_TEXT 含新概念段关键词：' + kw);
    }

    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaperRaw(srv.base, { title: 'MCP Concept 298' });
      const withPdf = await uploadPdfRaw(srv.base, paper.id, makeTestPdf(['MCP page one'], { marker: 'm298' }));

      /* ③ paper_write_note type:concept save 成功并读回 */
      const w = await callTool('paper_write_note', {
        paperId: withPdf.id,
        type: 'concept',
        body: CONCEPT_NOTE_BODY,
        summary: CONCEPT_SUMMARY,
        color: '#7eb6ff',
        mode: 'save',
      }, { baseUrl: srv.base });
      eq(w.isError, false, 'MCP concept save 应成功：' + w.content[0].text);
      const wPayload = JSON.parse(w.content[0].text);
      must(typeof wPayload.noteId === 'string' && wPayload.noteId.startsWith('pn_'), '返回 noteId：' + w.content[0].text);
      const got = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(wPayload.noteId));
      eq(got.status, 200, '读回 MCP 概念笔记 200');
      eq(got.body.note.type, 'concept', 'MCP 写入 type=concept');
      eq(got.body.note.color, '#7eb6ff', 'MCP 写入 color 正确');
      eq(got.body.note.anchor, null, 'MCP 概念笔记 anchor=null');

      /* ④ concept 带 anchor → isError:true 且零 HTTP */
      let fetchCount = 0;
      const countingFetch = async function () {
        fetchCount++;
        throw new Error('不应发 HTTP 请求');
      };
      const badAnchor = await callTool('paper_write_note', {
        paperId: withPdf.id,
        type: 'concept',
        anchor: { page: 1 },
        body: CONCEPT_NOTE_BODY,
        summary: CONCEPT_SUMMARY,
        mode: 'save',
      }, { baseUrl: srv.base, fetchImpl: countingFetch });
      eq(badAnchor.isError, true, 'concept 带 anchor 应 isError:true');
      eq(fetchCount, 0, 'concept 带 anchor 零 HTTP');

      /* ⑤ 默认不传 type 且无 anchor 仍 isError:true（旧行为）；validate 概念 ok:true 且零 HTTP */
      const defaultNoAnchor = await callTool('paper_write_note', {
        paperId: withPdf.id,
        body: CONCEPT_NOTE_BODY,
        summary: CONCEPT_SUMMARY,
        mode: 'save',
      }, { baseUrl: srv.base, fetchImpl: countingFetch });
      eq(defaultNoAnchor.isError, true, '默认 write 无 anchor 应 isError:true');
      eq(fetchCount, 0, '默认无 anchor 零 HTTP');
      const valRes = await callTool('paper_validate_note', {
        body: CONCEPT_NOTE_BODY, summary: CONCEPT_SUMMARY, type: 'concept',
      }, { baseUrl: srv.base, fetchImpl: countingFetch });
      eq(valRes.isError, false, 'paper_validate_note concept 应 isError:false');
      const valPayload = JSON.parse(valRes.content[0].text);
      eq(valPayload.ok, true, 'paper_validate_note concept 返回 ok:true');
      eq(fetchCount, 0, 'paper_validate_note 零 HTTP');

      /* ⑥ paper_list_notes 概念项字段 */
      const listRes = await callTool('paper_list_notes', { paperId: withPdf.id }, { baseUrl: srv.base });
      eq(listRes.isError, false, 'paper_list_notes 应成功');
      const listPayload = JSON.parse(listRes.content[0].text);
      const item = (listPayload.notes || []).find(n => n.noteId === wPayload.noteId);
      must(!!item, 'list_notes 含概念笔记项');
      eq(item.type, 'concept', 'list_notes 概念项 type=concept');
      eq(item.page, null, 'list_notes 概念项 page=null');
      eq(item.color, '#7eb6ff', 'list_notes 概念项 color 正确');
      eq(item.anchorCount, 0, 'list_notes 概念项 anchorCount=0');
      eqj(item.extraPages, [], 'list_notes 概念项 extraPages=[]');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-299 ================= */
  await ta('T-299 配色纯函数确定性与区分度', async () => {
    /* ① 调色板与归一化 */
    must(Array.isArray(NOTE_PALETTE) && NOTE_PALETTE.length >= 12, 'NOTE_PALETTE.length >= 12');
    for (const hex of NOTE_PALETTE) must(/^#[0-9a-f]{6}$/.test(hex), '调色板颜色格式 #rrggbb：' + hex);
    eq(new Set(NOTE_PALETTE).size, NOTE_PALETTE.length, '调色板互不重复');
    eq(normalizeNoteColor('#7EB6FF'), '#7eb6ff', 'normalizeNoteColor 大写转小写');
    eq(normalizeNoteColor(''), '', 'normalizeNoteColor 空串');
    eq(normalizeNoteColor('red'), '', 'normalizeNoteColor 非法名');
    eq(normalizeNoteColor('rgb(1,2,3)'), '', 'normalizeNoteColor 非法格式');
    eq(normalizeNoteColor(123), '', 'normalizeNoteColor 非字符串');
    eq(normalizeNoteColor(null), '', 'normalizeNoteColor null');

    /* ② 12 个无手动色笔记两两不同 + 输入乱序确定性 + 不改入参 */
    const baseNotes = Array.from({ length: 12 }, (_, i) => ({ id: 'pn_c' + String(i).padStart(2, '0') }));
    const before = JSON.stringify(baseNotes);
    const m1 = assignNoteColors(baseNotes);
    must(m1 instanceof Map, 'assignNoteColors 返回 Map');
    eq(m1.size, 12, '12 个笔记全部分配');
    eq(new Set(Array.from(m1.values())).size, 12, '12 个笔记颜色两两不同');
    const reversed = baseNotes.slice().reverse();
    const shuffled = [];
    const idx = baseNotes.map((_, i) => i);
    let seed = 20261229;
    for (let i = idx.length - 1; i > 0; i--) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const j = seed % (i + 1);
      const t = idx[i]; idx[i] = idx[j]; idx[j] = t;
    }
    for (const i of idx) shuffled.push(baseNotes[i]);
    for (const arr of [reversed, shuffled, baseNotes.slice().reverse()]) {
      const m = assignNoteColors(arr);
      for (const n of baseNotes) eq(m.get(n.id), m1.get(n.id), '打乱/逆序后 ' + n.id + ' 颜色确定一致');
    }
    eq(JSON.stringify(baseNotes), before, 'assignNoteColors 不修改入参数组');

    /* ③ 手动色优先、hexToRgba */
    const mixed = [
      { id: 'pn_a', color: '#ff0000' },
      { id: 'pn_b' },
      { id: 'pn_c', color: '#7EB6FF' },
      { id: 'pn_d' },
    ];
    const mMixed = assignNoteColors(mixed);
    eq(mMixed.get('pn_a'), '#ff0000', '手动色优先 #ff0000');
    eq(mMixed.get('pn_c'), '#7eb6ff', '手动色归一优先');
    must(mMixed.get('pn_b') && mMixed.get('pn_b') !== '#ff0000', '未设手动色的自动分配');
    eq(hexToRgba('#ff0000', 0.5), 'rgba(255,0,0,0.5)', 'hexToRgba 0.5');
    eq(hexToRgba('#7EB6FF', 0.2), 'rgba(126,182,255,0.2)', 'hexToRgba 大小写与 0.2');
    eq(hexToRgba('bad', 0.5), '', 'hexToRgba 非法 hex 返回空串');
    eq(hexToRgba('', 0.5), '', 'hexToRgba 空串返回空串');
    const h2 = hexToRgba('#ff0000', 2);
    must(h2 === 'rgba(255,0,0,1)' || h2 === 'rgba(255,0,0,1.0)', 'hexToRgba alpha 钳制到 1：' + h2);
    const h3 = hexToRgba('#ff0000', -1);
    must(h3 === 'rgba(255,0,0,0)' || h3 === 'rgba(255,0,0,0.0)', 'hexToRgba alpha 钳制到 0：' + h3);
  });

  /* ================= T-300 ================= */
  await ta('T-300 PDF 高亮同色与手动换色 API 联动', async () => {
    /* ① 真 HTTP 两篇笔记 PATCH 换色、listNotes/noteView 返回各自 color、旧 base 409 */
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaperRaw(srv.base, { title: 'Color API 300' });
      const withPdf = await uploadPdfRaw(srv.base, paper.id, makeTestPdf(['Color page one'], { marker: 'c300' }));
      const nA = await createNoteRaw(srv.base, withPdf.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.3, 0.2]], quote: 'Color note A quote' }, body: 'note A body',
      });
      const nB = await createNoteRaw(srv.base, withPdf.id, {
        anchor: { page: 1, rects: [[0.4, 0.1, 0.6, 0.2]], quote: 'Color note B quote' }, body: 'note B body',
      });
      const pA = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(nA.id), {
        method: 'PATCH', json: { color: '#7eb6ff', baseUpdatedAt: nA.updatedAt, baseContentHash: nA.contentHash },
      });
      eq(pA.status, 200, 'PATCH A color 应 200：' + pA.status + ' ' + pA.text);
      eq(pA.body.note.color, '#7eb6ff', 'PATCH A color 返回');
      const pB = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(nB.id), {
        method: 'PATCH', json: { color: '#e8c15a', baseUpdatedAt: nB.updatedAt, baseContentHash: nB.contentHash },
      });
      eq(pB.status, 200, 'PATCH B color 应 200：' + pB.status + ' ' + pB.text);
      eq(pB.body.note.color, '#e8c15a', 'PATCH B color 返回');
      const listR = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/notes');
      eq(listR.status, 200, 'listNotes 应 200');
      const byId = {};
      for (const n of listR.body.notes) byId[n.id] = n;
      eq(byId[nA.id].color, '#7eb6ff', 'listNotes A color');
      eq(byId[nB.id].color, '#e8c15a', 'listNotes B color');
      const getA = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(nA.id));
      eq(getA.body.note.color, '#7eb6ff', 'noteView A color');
      const getB = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(nB.id));
      eq(getB.body.note.color, '#e8c15a', 'noteView B color');
      const stale = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(nA.id), {
        method: 'PATCH', json: { color: '#5ad2c8', baseUpdatedAt: nA.updatedAt, baseContentHash: nA.contentHash },
      });
      eq(stale.status, 409, '旧 base 再 PATCH color 应 409：' + stale.status + ' ' + stale.text);
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
    /* ② pdf-reader 渲染按 color 内联 fill/stroke；无 color 不内联覆盖 */
    await withPdfDom(async (dom) => {
      let reader = null;
      try {
        const r = await createReaderOnDom(dom, {});
        reader = r.reader;
        await waitForCond(() => {
          const { boxes } = pageBoxesOf(r.container);
          return boxes.length > 0 && boxes[0].dataset.rendered === '1';
        }, 'page rendered');
        const box = pageBoxesOf(r.container).boxes[0];
        reader.setAnchors([
          { id: 'pn_colored', page: 1, rects: [[0.1, 0.1, 0.3, 0.2]], active: false, title: 'colored', badge: '#1', label: '第 1 页', color: '#5ad2c8' },
          { id: 'pn_plain', page: 1, rects: [[0.4, 0.1, 0.6, 0.2]], active: false, title: 'plain', badge: '#2', label: '第 1 页' },
        ]);
        const layer = box.querySelector('.plr-anchor-layer');
        const outers = layer._children.filter(c => hasClass(c, 'plr-anchor-rect'));
        eq(outers.length, 2, '应渲染 2 个锚点外层');
        function pathOf(outer) {
          const svg = outer._children.find(c => hasClass(c, 'plr-anchor-svg'));
          must(!!svg, '缺少 .plr-anchor-svg');
          const path = svg._children.find(c => hasClass(c, 'plr-anchor-path'));
          must(!!path, '缺少 .plr-anchor-path');
          return path;
        }
        const pColored = pathOf(outers[0]);
        const expectFill = hexToRgba('#5ad2c8', 0.20);
        const expectStroke = hexToRgba('#5ad2c8', 0.85);
        const fillStr = String(pColored.style.fill || pColored.getAttribute('fill') || '');
        const strokeStr = String(pColored.style.stroke || pColored.getAttribute('stroke') || '');
        eq(fillStr, expectFill, '有色锚点 fill 为 hexToRgba(0.20)');
        eq(strokeStr, expectStroke, '有色锚点 stroke 为 hexToRgba(0.85)');
        must(fillStr.includes('rgba(90,210,200'), 'fill 含 rgba(90,210,200：' + fillStr);
        eq(readNoteColorVar(outers[0]), '#5ad2c8', '有色外层 --note-color');
        const pPlain = pathOf(outers[1]);
        const plainFill = String(pPlain.style.fill || pPlain.getAttribute('fill') || '');
        eq(plainFill, '', '无 color 锚点不内联覆盖 fill（回退默认粉色）');
        eq(pPlain.getAttribute('fill'), null, '无 color 锚点无 fill 属性');
        eq(readNoteColorVar(outers[1]), '', '无 color 外层无 --note-color');
      } finally {
        if (reader) { try { reader.destroy(); } catch (_) {} }
        await drain(4);
      }
    });
    /* ③ reader-page / paper-library 对纸团与便利贴写入笔记颜色（静态 + DOM 桩） */
    const rpSrc = fs.readFileSync(repoFile('app/src/reader-page.js'), 'utf8');
    const plSrc = fs.readFileSync(repoFile('app/src/paper-library.js'), 'utf8');
    must(rpSrc.includes("'--note-color'"), 'reader-page.js 写入 --note-color');
    must(plSrc.includes('function setNoteColorStyle(el, color)'), 'paper-library.js 存在 setNoteColorStyle helper');
    must(plSrc.includes("'--note-color'"), 'paper-library.js 写入 --note-color');

    await withFakeBrowser(async (b) => {
      const anchored = makeAnchoredNote('p_col300', 'pn_r1', 'colored anchored', {
        page: 1, rects: [[0.1, 0.1, 0.3, 0.2]], quote: 'colored anchor quote',
      });
      anchored.color = '#e8c15a';
      const concept = makeConceptNote('p_col300', 'pn_c1', '# 高斯基窄极限概念\n\n正文', '#7eb6ff', '概念摘要');
      const paper = makeReadyPaper('p_col300', 'Reader Color 300');
      const h = makeReaderHarness(b, { paper: paper, notes: [anchored, concept], readerPage: readerPage });
      try {
        await h.ctl.start();
        await drain(8);
        const ball = findByClass(h.root, 'rdr-ball').find(x => x.dataset && x.dataset.note === 'pn_r1');
        must(!!ball, '有色锚点应有 .rdr-ball');
        eq(readNoteColorVar(ball), '#e8c15a', '.rdr-ball --note-color 等于笔记颜色');
        eq(ball.style.borderColor, '#e8c15a', '.rdr-ball borderColor 同步');
        const dot = (ball._children || []).find(c => hasClass(c, 'rdr-ball-dot'));
        must(!!dot, '纸团应有圆点');
        eq(dot.style.background, '#e8c15a', '圆点背景色等于笔记颜色');
        const citem = findByClass(h.root, 'rdr-concept-item');
        eq(citem.length, 1, '概念面板应渲染 1 项');
        eq(readNoteColorVar(citem[0]), '#7eb6ff', '概念项 --note-color 等于概念笔记颜色');
        const cdot = walkEls(citem[0]).find(c => hasClass(c, 'rdr-concept-dot')) ||
          (citem[0]._children || []).find(c => hasClass(c, 'rdr-concept-dot'));
        must(!!cdot, '概念项应有色点');
        eq(cdot.style.background, '#7eb6ff', '概念项色点背景色');
      } finally {
        h.ctl.destroy();
      }
    });
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_cv300', 'Canvas Color 300');
      paper.pdfStatus = 'none';
      paper.pdf = null;
      const concept = makeConceptNote('p_cv300', 'pn_cv1', '# 高斯基窄极限概念\n\n正文内容', '#7eb6ff', '概念摘要');
      const layout = {
        schema: 'paper-layout/1', paper: paper.id, canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_cv1: { x: 1, y: 1, w: 10, h: 6, z: 1, open: true } },
        updatedAt: 'T0',
      };
      const r = await openCanvasFixture(b, { paper: paper, notes: [concept], layout: layout });
      try {
        const card = (r.layer._children || []).find(c => c.dataset && c.dataset.note === 'pn_cv1');
        must(!!card, '画布应渲染概念便利贴卡片');
        eq(readNoteColorVar(card), '#7eb6ff', '便利贴卡片 --note-color 等于笔记颜色');
        must(String(card._html || '').includes('plr-sticky-concept-badge'), '概念卡含概念徽标');
        must(String(card._html || '').includes('概念'), '概念卡徽标文本');
        must(String(card._html || '').includes('高斯基窄极限概念'), '概念卡标题不读 anchor.page');
        must(String(card._html || '').includes('data-act="color"'), '卡片头含色点按钮');
      } finally {
        await r.mod.closeReader();
        await drain(4);
      }
    });
  });

  /* ================= T-301 ================= */
  await ta('T-301 悬停边缘高亮不影响划词', async () => {
    /* ① 静态断言：pointer-events:none 保留；hover/margin 事件处理函数体不阻断事件 */
    const rwCss = stripCssComments(fs.readFileSync(repoFile('app/src/reader-window.css'), 'utf8'));
    const plCss = stripCssComments(fs.readFileSync(repoFile('app/src/paper-library.css'), 'utf8'));
    const rwRect = cssRuleBody(rwCss, '.plr-anchor-rect');
    const plRect = cssRuleBody(plCss, '.plr-anchor-rect');
    must(!!rwRect && /pointer-events\s*:\s*none/.test(rwRect), 'reader-window.css .plr-anchor-rect 保留 pointer-events:none');
    must(!!plRect && /pointer-events\s*:\s*none/.test(plRect), 'paper-library.css .plr-anchor-rect 保留 pointer-events:none');
    /* 0A D-77（2026-12-29 主会话直接修复）：PDF /reader 侧不再渲染标记连线 */
    must(!rwCss.includes('.rdr-marker-links'), 'reader-window.css 不再定义 .rdr-marker-links 连线规则');
    const rpSrc = fs.readFileSync(repoFile('app/src/reader-page.js'), 'utf8');
    must(!rpSrc.includes('rdr-marker-links'), 'reader-page.js 不再创建 .rdr-marker-links 连线 SVG');
    const plLinks = cssRuleBody(plCss, '.plr-ball-links');
    must(!!plLinks && /pointer-events\s*:\s*none/.test(plLinks), '画布 .plr-ball-links 避障连线层保持 pointer-events:none');
    const plLibSrc = fs.readFileSync(repoFile('app/src/paper-library.js'), 'utf8');
    must(plLibSrc.includes('id="plrBallLinks"') && plLibSrc.includes('pointer-events="none"'), '画布连线 SVG 带 pointer-events="none"');
    for (const fn of ['onPdfPointerMove', 'onPdfPointerLeave', 'syncHoverDomClasses', 'setHoverNoteId',
      'bindMarginListeners', 'bindMarginEvent', 'onMarginScroll', 'onMarginResize', 'syncMarginMarkers']) {
      const body = extractFnBody(rpSrc, fn);
      must(typeof body === 'string' && body.length > 0, '缺少函数体：' + fn);
      must(!/preventDefault\s*\(/.test(body), fn + ' 函数体不得调用 preventDefault(');
      must(!/stopPropagation\s*\(/.test(body), fn + ' 函数体不得调用 stopPropagation(');
      must(!/stopImmediatePropagation\s*\(/.test(body), fn + ' 函数体不得调用 stopImmediatePropagation(');
    }
    /* ② DOM 桩 hover：pointermove 命中锚点 A → hoverNoteId/class、事件未 preventDefault；pointerleave 清除 */
    await withFakeBrowser(async (b) => {
      const nA = makeAnchoredNote('p_hov301', 'pn_a', 'body a', { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'hover quote a' });
      const nB = makeAnchoredNote('p_hov301', 'pn_b', 'body b', { page: 1, rects: [[0.4, 0.1, 0.9, 0.2]], quote: 'hover quote b' });
      const paper = makeReadyPaper('p_hov301', 'Hover 301');
      const h = makeReaderHarness(b, { paper: paper, notes: [nA, nB], readerPage: readerPage });
      try {
        await h.ctl.start();
        await drain(8);
        const pdfEl = findByClass(h.root, 'rdr-pdf')[0];
        must(!!pdfEl, '缺少 .rdr-pdf 容器');
        pdfEl.getBoundingClientRect = function () { return boxOf(0, 0, 500, 600); };
        const boxA = boxOf(50, 50, 150, 80);
        const boxB = boxOf(50, 100, 100, 120);
        const elA = makeAnchorEl(b, pdfEl, 'pn_a', function () { return boxA; });
        const elB = makeAnchorEl(b, pdfEl, 'pn_b', function () { return boxB; });
        const listeners = pdfEl._listeners.get('pointermove') || [];
        must(listeners.length > 0, 'PDF 容器应注册 pointermove 监听');
        let pd = 0, sp = 0, si = 0;
        const ev = {
          clientX: 60, clientY: 110,
          preventDefault: function () { pd++; },
          stopPropagation: function () { sp++; },
          stopImmediatePropagation: function () { si++; },
        };
        for (const fn of listeners) fn(ev);
        eq(h.ctl.getState().hoverNoteId, 'pn_b', 'pointermove 命中锚点 B → hoverNoteId=pn_b');
        for (const fn of listeners) fn({ clientX: 120, clientY: 60, preventDefault: function () { pd++; }, stopPropagation: function () { sp++; } });
        eq(h.ctl.getState().hoverNoteId, 'pn_a', 'pointermove 命中锚点 A → hoverNoteId=pn_a');
        must(hasClass(elA, 'plr-note-hover'), '锚点 A 外层带 plr-note-hover');
        must(hasClass(elB, 'plr-note-hover') === false, '锚点 B 不带 plr-note-hover');
        const ballA = findByClass(h.root, 'rdr-ball').find(x => x.dataset && x.dataset.note === 'pn_a');
        must(!!ballA && hasClass(ballA, 'plr-note-hover'), '锚点 A 对应纸团带 plr-note-hover');
        eq(pd, 0, 'hover pointermove 不调用 preventDefault');
        eq(sp, 0, 'hover pointermove 不调用 stopPropagation');
        eq(si, 0, 'hover pointermove 不调用 stopImmediatePropagation');
        const leaveListeners = pdfEl._listeners.get('pointerleave') || [];
        must(leaveListeners.length > 0, 'PDF 容器应注册 pointerleave 监听');
        for (const fn of leaveListeners) fn({});
        eq(h.ctl.getState().hoverNoteId, null, 'pointerleave 清空 hoverNoteId');
        must(hasClass(elA, 'plr-note-hover') === false, 'pointerleave 后锚点 A 移除 plr-note-hover');
        must(hasClass(ballA, 'plr-note-hover') === false, 'pointerleave 后纸团移除 plr-note-hover');
      } finally {
        h.ctl.destroy();
      }
    });
    /* 真实划词 mousedown/selectionchange/mouseup：onSelection 仍被调用且返回有效选区 */
    await withPdfDom(async (dom) => {
      let reader = null;
      try {
        const r = await createReaderOnDom(dom, {});
        reader = r.reader;
        await waitForCond(() => {
          const { boxes } = pageBoxesOf(r.container);
          return boxes.length > 0 && boxes[0].dataset.rendered === '1';
        }, 'page rendered');
        const box = pageBoxesOf(r.container).boxes[0];
        const br = { left: 100, top: 50, right: 500, bottom: 650, width: 400, height: 600 };
        box._rect = br;
        const rangeRect = {
          left: br.left + 0.2 * br.width, top: br.top + 0.3 * br.height,
          right: br.left + 0.5 * br.width, bottom: br.top + 0.36 * br.height,
        };
        rangeRect.width = rangeRect.right - rangeRect.left;
        rangeRect.height = rangeRect.bottom - rangeRect.top;
        let prevented = 0;
        dom.state.currentSelection = {
          isCollapsed: false, rangeCount: 1,
          toString: function () { return '悬停时仍可划词选中文本'; },
          getRangeAt: function () {
            return {
              startContainer: box, endContainer: box,
              getClientRects: function () { return [rangeRect]; },
              getBoundingClientRect: function () { return rangeRect; },
            };
          },
        };
        dom.emitDoc('mousedown', { target: box, preventDefault: function () { prevented++; } });
        dom.emitDoc('selectionchange', {});
        dom.emitDoc('mouseup', { target: box, preventDefault: function () { prevented++; } });
        eq(r.selections.length, 1, 'mouseup 后 onSelection 应被调用 1 次');
        const sel = r.selections[0];
        must(!!sel, '选区应有效（非 null）');
        eq(sel.page, 1, '选区 page=1');
        must(Array.isArray(sel.rects) && sel.rects.length > 0, '选区 rects 非空');
        eq(sel.quote, '悬停时仍可划词选中文本', '选区 quote 正确');
        eq(prevented, 0, '划词事件不被 preventDefault');
      } finally {
        if (reader) { try { reader.destroy(); } catch (_) {} }
        await drain(4);
      }
    });
  });

  /* ================= T-302 ================= */
  await ta('T-302 右侧标记布局与避障路由纯函数：排序防重叠/滚动跟随/避障≥1格/最小面积命中', async () => {
    /* ① computeMarginMarkerLayout */
    const input = [
      { id: 'B', centerYPx: 55, visible: true },
      { id: 'A', centerYPx: 50, visible: true },
      { id: 'C', centerYPx: 200, visible: false },
    ];
    const before = JSON.stringify(input);
    const layout = computeMarginMarkerLayout(input, { railHeightPx: 300, markerHeightPx: 30, gapPx: 4 });
    eq(JSON.stringify(input), before, 'computeMarginMarkerLayout 不改入参');
    eqj(layout.orderIds, ['A', 'B'], 'orderIds 按原中心 Y 升序 [A,B]');
    const mA = layout.markers.find(m => m.id === 'A');
    const mB = layout.markers.find(m => m.id === 'B');
    const mC = layout.markers.find(m => m.id === 'C');
    must(!!mA && !!mB && !!mC, '可见与不可见项都在 markers 中');
    eq(mC.visible, false, '看不到的 C visible=false');
    eq(mC.topPx, 0, '看不到的 C topPx=0');
    must(mA.visible === true && mB.visible === true, 'A/B visible=true');
    must(mB.topPx - mA.topPx >= 34 - 1e-9, 'A 与 B 满足防重叠间距 >= 34：' + (mB.topPx - mA.topPx));
    for (const mk of layout.markers.filter(m => m.visible)) {
      must(mk.topPx >= 0 && mk.topPx <= 300 - 30, '可见 topPx 在 [0, railH-markerH]：' + mk.topPx);
    }
    const layoutDown = computeMarginMarkerLayout([
      { id: 'B', centerYPx: 55 + 40, visible: true },
      { id: 'A', centerYPx: 50 + 40, visible: true },
    ], { railHeightPx: 300, markerHeightPx: 30, gapPx: 4 });
    const dA = layoutDown.markers.find(m => m.id === 'A');
    const dB = layoutDown.markers.find(m => m.id === 'B');
    must(dA.topPx > mA.topPx, '中心下移 Δ 后 A topPx 单调下移：' + mA.topPx + ' → ' + dA.topPx);
    must(dB.topPx > mB.topPx, '中心下移 Δ 后 B topPx 单调下移：' + mB.topPx + ' → ' + dB.topPx);
    must(dB.topPx - dA.topPx >= 34 - 1e-9, '下移后仍防重叠');

    /* ② 0A D-77：避障正交连线 computeAvoidingLinkPath（避让所有便利贴 ≥ 1 格 clearancePx） */
    const segDistToRect = function (a, b, r) {
      const sx1 = Math.min(a[0], b[0]), sx2 = Math.max(a[0], b[0]);
      const sy1 = Math.min(a[1], b[1]), sy2 = Math.max(a[1], b[1]);
      const gx = Math.max(0, Math.max(sx1, r[0]) - Math.min(sx2, r[2]));
      const gy = Math.max(0, Math.max(sy1, r[1]) - Math.min(sy2, r[3]));
      return Math.hypot(gx, gy);
    };
    const checkRoute = function (src, dst, obs, clear) {
      const srcB = JSON.stringify(src), dstB = JSON.stringify(dst), obsB = JSON.stringify(obs);
      const res = computeAvoidingLinkPath(src, dst, obs, { clearancePx: clear });
      eq(JSON.stringify(src), srcB, 'router 不改 source');
      eq(JSON.stringify(dst), dstB, 'router 不改 target');
      eq(JSON.stringify(obs), obsB, 'router 不改 obstacles');
      must(Array.isArray(res.points) && res.points.length >= 2, '路径至少 2 个点');
      must(typeof res.d === 'string' && res.d.startsWith('M ') && !res.d.includes(' C ') && !/NaN/.test(res.d), 'd 为正交折线 M/L 路径：' + res.d);
      const pts = res.points;
      must(Math.abs(pts[0][0] - src.x) < 1e-6 && Math.abs(pts[0][1] - src.y) < 1e-6, '起点精确等于 source');
      const last = pts[pts.length - 1];
      must(Math.abs(last[0] - dst.x) < 1e-6 && Math.abs(last[1] - dst.y) < 1e-6, '终点精确等于 target');
      for (let i = 0; i + 1 < pts.length; i++) {
        must(pts[i][0] === pts[i + 1][0] || pts[i][1] === pts[i + 1][1], '每一段都是水平或竖直正交段');
        for (const r of obs) {
          const d = segDistToRect(pts[i], pts[i + 1], r);
          must(d >= clear - 1e-6, '线段距便利贴至少 ' + clear + 'px（实测 ' + d.toFixed(3) + '）');
        }
      }
      return res;
    };
    checkRoute({ x: 10, y: 50 }, { x: 320, y: 50 }, [[100, 10, 210, 90]], 24);
    checkRoute({ x: 10, y: 50 }, { x: 400, y: 260 },
      [[110, 10, 220, 110], [170, 130, 300, 230], [310, 20, 360, 180]], 24);
    // 多便利贴密集阵列：连线从缝隙绕开且离所有障碍便利贴至少一格
    checkRoute({ x: 20, y: 150 }, { x: 580, y: 170 },
      [[120, 20, 240, 120], [260, 80, 380, 210], [400, 20, 510, 150], [180, 210, 320, 300]], 24);

    /* ③ computeHoverTargetAt */
    const boxes = [
      { id: 'big', x1: 0, y1: 0, x2: 100, y2: 100 },
      { id: 'small', x1: 10, y1: 10, x2: 30, y2: 30 },
    ];
    eq(computeHoverTargetAt(boxes, 20, 20), 'small', '重叠处返回面积更小者 small');
    eq(computeHoverTargetAt(boxes, 50, 50), 'big', '仅大框内返回 big');
    eq(computeHoverTargetAt(boxes, 200, 200), null, '空白点返回 null');
    eq(computeHoverTargetAt(boxes, 30, 30), 'small', '边界含等号命中 small');
    eq(computeHoverTargetAt(boxes, 0, 0), 'big', '边界含等号命中 big');
    const same = [
      { id: 'first', x1: 0, y1: 0, x2: 20, y2: 20 },
      { id: 'second', x1: 0, y1: 0, x2: 20, y2: 20 },
    ];
    eq(computeHoverTargetAt(same, 10, 10), 'first', '同面积按传入顺序先者');
  });

  /* ================= T-303 ================= */
  await ta('T-303 /reader 右侧标记随动与概念面板集成（假 DOM 阅读器桩）', async () => {
    await withFakeBrowser(async (b) => {
      const notes = [
        makeAnchoredNote('p_s12r', 'pn_1', 'body 1', { page: 1, rects: [[0.1, 0.1, 0.3, 0.2]], quote: 'quote one' }),
        makeAnchoredNote('p_s12r', 'pn_2', 'body 2', { page: 1, rects: [[0.4, 0.1, 0.6, 0.2]], quote: 'quote two' }),
        makeAnchoredNote('p_s12r', 'pn_3', 'body 3', { page: 2, rects: [[0.1, 0.5, 0.3, 0.6]], quote: 'quote three' }),
        {
          schema: 'paper-note/1', id: 'pn_sum', paper: 'p_s12r', pdfId: null, type: 'paper-summary', anchor: null,
          extraAnchors: [], summary: '', color: '', tags: [], contextTaskId: null,
          createdAt: '2026-01-04T00:00:00.000Z', updatedAt: '2026-01-04T00:00:00.000Z', deletedAt: null,
          body: 'summary body', contentHash: 'sha256:test-pn_sum',
        },
        makeConceptNote('p_s12r', 'pn_c1', '# 高斯基窄极限概念\n\n概念正文', '#7eb6ff', '概念摘要说明'),
      ];
      notes[0].createdAt = '2026-01-01T00:00:00.000Z';
      notes[0].updatedAt = '2026-01-01T00:00:00.000Z';
      notes[1].createdAt = '2026-01-02T00:00:00.000Z';
      notes[1].updatedAt = '2026-01-02T00:00:00.000Z';
      notes[2].createdAt = '2026-01-03T00:00:00.000Z';
      notes[2].updatedAt = '2026-01-03T00:00:00.000Z';
      notes[0].color = '#e8c15a';
      const paper = makeReadyPaper('p_s12r', 'Reader S12 Markers');
      const h = makeReaderHarness(b, { paper: paper, notes: notes, readerPage: readerPage });
      try {
        await h.ctl.start();
        await drain(10);
        /* ① .rdr-ball 数量与 #n 标签；概念笔记不计入 .rdr-ball，以 rdr-concept-item 渲染 */
        const balls = findByClass(h.root, 'rdr-ball');
        eq(balls.length, 3, '.rdr-ball 数量应为 3（概念与总笔记不计入）');
        const labels = balls.map(function (btn) {
          const spans = (btn._children || []).filter(c => !hasClass(c, 'rdr-ball-dot'));
          return spans.length ? spans[spans.length - 1].textContent : '';
        });
        eqj(labels, ['#1', '#2', '#3'], '.rdr-ball 标签与编号规则 #1..#3 一致');
        const citems = findByClass(h.root, 'rdr-concept-item');
        eq(citems.length, 1, '概念面板应渲染 1 个 rdr-concept-item');
        const citem = citems[0];
        must(walkEls(citem).some(el => /高斯基窄极限概念/.test(String(el.textContent || ''))) ||
          /高斯基窄极限概念/.test(String(citem.textContent || '')), '概念项文本含标题');
        eq(readNoteColorVar(citem), '#7eb6ff', '概念项使用概念笔记颜色');

        /* ② 可控锚点 box：syncMarginMarkers 随滚动更新 top/hidden 与连线 */
        const pdfEl = findByClass(h.root, 'rdr-pdf')[0];
        const ballsEl = findByClass(h.root, 'rdr-balls')[0];
        const bodyEl = findByClass(h.root, 'rdr-body')[0];
        must(!!pdfEl && !!ballsEl && !!bodyEl, '缺少 rdr-pdf / rdr-balls / rdr-body');
        pdfEl.getBoundingClientRect = function () { return boxOf(0, 0, 800, 600); };
        ballsEl.getBoundingClientRect = function () { return boxOf(800, 0, 856, 600); };
        bodyEl.getBoundingClientRect = function () { return boxOf(0, 0, 856, 600); };
        let box1 = boxOf(50, 100, 150, 130);
        let box2 = boxOf(50, 700, 150, 730);
        makeAnchorEl(b, pdfEl, 'pn_1', function () { return box1; });
        makeAnchorEl(b, pdfEl, 'pn_2', function () { return box2; });
        /* 0A D-77：挂载模拟 PDF 角标 .plr-anchor-badge，右侧编号块数量与分布严格等于 PDF 上出现的编号块 */
        let bg1 = boxOf(50, 100, 70, 118);
        let bg2 = boxOf(50, 700, 70, 718);
        const mkBadge = function (noteId, refFn) {
          const el = b.doc.createElement('span');
          el.className = 'plr-anchor-badge';
          el.dataset.noteId = noteId;
          el.getBoundingClientRect = function () { const r = refFn(); return boxOf(r.left, r.top, r.right, r.bottom); };
          pdfEl.appendChild(el);
          return el;
        };
        mkBadge('pn_1', function () { return bg1; });
        mkBadge('pn_2', function () { return bg2; });
        function ballOf(id) {
          return findByClass(h.root, 'rdr-ball').find(x => x.dataset && x.dataset.note === id);
        }
        const b1 = ballOf('pn_1');
        const b2 = ballOf('pn_2');
        const b3 = ballOf('pn_3');
        must(!!b1 && !!b2 && !!b3, '三个纸团应存在');
        const layout1 = h.ctl.syncMarginMarkers();
        must(!!layout1 && Array.isArray(layout1.markers), 'syncMarginMarkers 应返回布局结果');
        const visBalls1 = findByClass(h.root, 'rdr-ball').filter(x => !x.hidden);
        eq(visBalls1.length, 1, '编号块数量 === PDF 当前出现的编号角标数（1）');
        eq(b1.hidden, false, '视口内有编号角标的 pn_1 hidden=false');
        eq(b2.hidden, true, '角标滚出视口的 pn_2 编号块隐藏');
        eq(b3.hidden, true, '无角标 pn_3 编号块隐藏');
        must(findByClass(h.root, 'rdr-marker-links').length === 0, 'PDF 侧不渲染标记连接线 SVG（0A D-77）');
        /* 编号块整块底色与划词/笔记颜色一致 */
        const bgColor1 = String(b1.style.backgroundColor || b1.style.background || '');
        must(bgColor1.includes('rgba(') && bgColor1.includes('232'), '编号块整块底色使用笔记色 rgba：' + bgColor1);
        const topBefore = parseFloat(b1.style.top);
        must(Number.isFinite(topBefore), 'pn_1 style.top 应为数值 px：' + b1.style.top);

        /* 模拟滚动与编号角标分布：PDF 两个可见编号角标相距 50px → 笔记侧两个可见编号块也相距约 50px（同分布） */
        bg1 = boxOf(50, 250, 70, 268);
        bg2 = boxOf(50, 300, 70, 318);
        const layout2 = h.ctl.syncMarginMarkers();
        must(!!layout2, '第二次 syncMarginMarkers 应返回布局');
        const visBalls2 = findByClass(h.root, 'rdr-ball').filter(x => !x.hidden);
        eq(visBalls2.length, 2, 'PDF 出现 2 个编号角标时右侧可见编号块也为 2 个');
        const topAfter = parseFloat(b1.style.top);
        const topAfter2 = parseFloat(b2.style.top);
        must(Number.isFinite(topAfter) && topAfter > topBefore, '滚动后 .rdr-ball style.top 随动下移：' + topBefore + ' → ' + topAfter);
        must(Math.abs((topAfter2 - topAfter) - 50) < 0.5, '笔记侧编号块纵向间距与 PDF 编号角标间距一致（≈50px，实测 ' + (topAfter2 - topAfter).toFixed(2) + '）');
        const bg2Color = String(b2.style.backgroundColor || b2.style.background || '');
        must(!!bg2Color && bg2Color !== bgColor1, '不同笔记的编号块底色颜色不同');

        /* ③ 概念项点击：open-canvas 携带 focusNoteId 为概念 id；全程只读 GET */
        const sentBefore = h.ch.sent.length;
        citem.onclick();
        must(h.ch.sent.length === sentBefore + 1, '点击概念项应发送 1 条实时消息');
        const last = h.ch.sent[h.ch.sent.length - 1];
        eq(last[0], 'open-canvas', '概念项点击发送 open-canvas');
        must(LIVE_MESSAGE_TYPES.includes('open-canvas'), 'open-canvas 在既有 11 种白名单内');
        eq(last[1], 'p_s12r', 'open-canvas paperId');
        eq(last[3] && last[3].focusNoteId, 'pn_c1', 'open-canvas focusNoteId 为概念 id');
        must(h.calls.length >= 2, '应记录到 reader 的 GET 请求');
        must(h.calls.every(c => c.method === 'GET'), '阅读器全程只发 GET：' + JSON.stringify(h.calls.filter(c => c.method !== 'GET')));
      } finally {
        h.ctl.destroy();
        await drain(4);
      }
    });
  });

  /* ================= T-304 ================= */
  await ta('T-304 全连通默认单外环与式 (7) 真实夹具', async () => {
    const eq7Copy = clone(EQ7_RECTS);
    const d = buildAnchorOutlinePath(eq7Copy);
    eq(JSON.stringify(eq7Copy), JSON.stringify(EQ7_RECTS), 'buildAnchorOutlinePath 不修改入参');
    eq(mCount(d), 1, 'EQ7 默认输出 1 个 M');
    eq(zCount(d), 1, 'EQ7 默认输出 1 个 Z');
    const bounds = computeAnchorBounds(EQ7_RECTS);
    near(bounds[0], 0.3801, 1e-9, 'bounds x1');
    near(bounds[1], 0.4799, 1e-9, 'bounds y1');
    near(bounds[2], 0.8243, 1e-9, 'bounds x2');
    near(bounds[3], 0.4981, 1e-9, 'bounds y2');
    const pairs = pathPairs(d);
    must(pairs.length > 0);
    must(pairs.some(p => p[0] >= 0.8053 - 1e-9), '路径覆盖 0.8053 端范围（右页边式号 (7)）');
    /* x=0.72 采样纵范围 0.4799..0.4981（±1e-4） */
    const sx = 0.72, ys = [];
    for (let j = 0; j < pairs.length; j++) {
      const [x1, y1] = pairs[j], [x2, y2] = pairs[(j + 1) % pairs.length];
      if ((x1 <= sx && x2 > sx) || (x2 <= sx && x1 > sx)) ys.push(y1 + (y2 - y1) * ((sx - x1) / (x2 - x1)));
    }
    must(ys.length >= 2, 'x=0.72 采样线与轮廓相交');
    near(Math.min(...ys), 0.4799, 1e-4, 'x=0.72 采样纵向最小 y');
    near(Math.max(...ys), 0.4981, 1e-4, 'x=0.72 采样纵向最大 y');
    /* ② 显式 { maxGapRatio: 6 } 保留旧参数语义：M=2 */
    const dExplicit = buildAnchorOutlinePath(EQ7_RECTS, { maxGapRatio: 6 });
    eq(mCount(dExplicit), 2, '显式 maxGapRatio:6 时 EQ7 输出 2 个 M');
    /* ③ 固定种子 LCG 30 组各 2–20 个分散矩形 */
    let seed = 20261229;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    for (let g = 0; g < 30; g++) {
      const n = 2 + Math.floor(rnd() * 19);
      const rects = [];
      for (let i = 0; i < n; i++) {
        const x1 = rnd() * 0.85;
        const y1 = rnd() * 0.88;
        const x2 = Math.min(0.999, x1 + 0.015 + rnd() * 0.12);
        const y2 = Math.min(0.999, y1 + 0.008 + rnd() * 0.04);
        rects.push([x1, y1, x2, y2]);
      }
      const rectsBefore = JSON.stringify(rects);
      const dg = buildAnchorOutlinePath(rects);
      eq(JSON.stringify(rects), rectsBefore, '第 ' + g + ' 组不修改入参');
      eq(mCount(dg), 1, '第 ' + g + ' 组默认输出 1 个 M');
      eq(zCount(dg), mCount(dg), '第 ' + g + ' 组 Z 数 === M 数');
      const bg = computeAnchorBounds(rects);
      for (const [x, y] of pathPairs(dg)) {
        must(x >= 0 && x <= 1 && y >= 0 && y <= 1, '第 ' + g + ' 组坐标在 0..1：' + x + ',' + y);
        must(x >= bg[0] - 1e-6 && x <= bg[2] + 1e-6 && y >= bg[1] - 1e-6 && y <= bg[3] + 1e-6,
          '第 ' + g + ' 组坐标在原包围盒内：' + x + ',' + y);
      }
    }
  });

  /* ================= T-305 ================= */
  await ta('T-305 已连通精细轮廓与 100 矩形性能不回退', async () => {
    const d1 = buildAnchorOutlinePath(RECTS_EQ6);
    const d2 = buildAnchorOutlinePath(RECTS_EQ6);
    eq(d1, d2, '两次调用路径字符串稳定一致');
    eq(mCount(d1), 1, 'RECTS_EQ6 恰好 1 个 M');
    must(d1.includes('0.302'), '含 0.302');
    must(d1.includes('0.3469'), '含 0.3469');
    const pairs = pathPairs(d1);
    near(Math.min(...pairs.map(x => x[0])), 0.263, 1e-9, 'minX=0.263');
    near(Math.max(...pairs.map(x => x[0])), 0.8246, 1e-9, 'maxX=0.8246');
    const topPts = pairs.filter(x => Math.abs(x[1] - 0.302) < 1e-6);
    must(topPts.length >= 2 && topPts.every(x => x[0] >= 0.338 - 1e-6 && x[0] <= 0.3554 + 1e-6),
      '顶边 y=0.302 在 x∈[0.338,0.3554]：' + JSON.stringify(topPts));
    const botPts = pairs.filter(x => Math.abs(x[1] - 0.3469) < 1e-6);
    must(botPts.length >= 2 && botPts.every(x => x[0] >= 0.3388 - 1e-6 && x[0] <= 0.3607 + 1e-6),
      '底边 y=0.3469 在 x∈[0.3388,0.3607]：' + JSON.stringify(botPts));
    const gapYs = [];
    for (let i = 1; i < 20; i++) {
      const sx = 0.7406 + (0.8056 - 0.7406) * (i / 20);
      const ys = [];
      for (let j = 0; j < pairs.length; j++) {
        const [x1, y1] = pairs[j], [x2, y2] = pairs[(j + 1) % pairs.length];
        if ((x1 <= sx && x2 > sx) || (x2 <= sx && x1 > sx)) ys.push(y1 + (y2 - y1) * ((sx - x1) / (x2 - x1)));
      }
      must(ys.length >= 2, '间隙采样线 x=' + sx + ' 与轮廓相交');
      gapYs.push(Math.min(...ys), Math.max(...ys));
    }
    near(Math.min(...gapYs), 0.3155, 1e-6, '前间隙纵向 min=0.3155');
    near(Math.max(...gapYs), 0.3337, 1e-6, '前间隙纵向 max=0.3337');

    let seed = 20261227;
    const rnd = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 4294967296; };
    const make100 = () => Array.from({ length: 100 }, () => {
      const x = rnd() * 0.8, y = rnd() * 0.85;
      return [x, y, x + 0.05 + rnd() * 0.1, y + 0.01 + rnd() * 0.03];
    });
    buildAnchorOutlinePath(make100()); /* 预热 */
    const times = [];
    for (let k = 0; k < 3; k++) {
      const rects = make100();
      const t0 = performance.now();
      const dk = buildAnchorOutlinePath(rects);
      const dt = performance.now() - t0;
      times.push(dt);
      eq(mCount(dk), 1, '100 矩形第 ' + (k + 1) + ' 次 M=1');
      must(dt < 50, '100 随机矩形第 ' + (k + 1) + ' 次耗时 <50ms，实测 ' + dt.toFixed(2) +
        'ms；全部 ' + times.map(x => x.toFixed(2)).join(','));
    }
  });

  /* ================= T-306 ================= */
  await ta('T-306 augmentSelectionRects 精确补全式 (8) 积分号', async () => {
    const rawCopy = clone(EQ8_FIXTURE.raw);
    const before = JSON.stringify(rawCopy);
    const out = augmentSelectionRects(rawCopy, EQ8_FIXTURE.spans);
    eq(JSON.stringify(rawCopy), before, 'raw 输入 JSON 前后不变');
    const approxEq = (a, b) => a.every((v, i) => Math.abs(v - b[i]) < 1e-4);
    const added = out.filter(r => !EQ8_FIXTURE.raw.some(o => approxEq(r, o)));
    eq(added.length, 4, '新增矩形恰为 4 个：' + JSON.stringify(added));
    for (const exp of EQ8_FIXTURE.expectedAdded) {
      must(added.some(r => approxEq(r, exp)), '新增矩形应含 expectedAdded ' + JSON.stringify(exp));
    }
    /* ③ 不存在 r[0] >= 0.80 的式号框，也不含上下相邻正文行矩形 */
    must(out.every(r => r[0] < 0.80), '输出不含 x>=0.80 的式号 (8) 框');
    must(!added.some(r => approxEq(r, [0.8056, 0.6432, 0.8246, 0.6583])), '未串入式号 (8) span');
    must(added.every(r => r[1] >= 0.62 && r[3] <= 0.67), '新增矩形仅在公式行带内（不含上下邻行）：' + JSON.stringify(added));
    /* ④ opts.padX=0 仍返回合法矩形数组 */
    const out0 = augmentSelectionRects(EQ8_FIXTURE.raw, EQ8_FIXTURE.spans, { padX: 0 });
    must(Array.isArray(out0) && out0.length >= EQ8_FIXTURE.raw.length, 'padX:0 返回数组');
    for (const r of out0) {
      must(Array.isArray(r) && r.length === 4 && r.every(Number.isFinite), 'padX:0 矩形合法：' + JSON.stringify(r));
      must(r[0] < r[2] && r[1] < r[3], 'padX:0 矩形 x1<x2,y1<y2：' + JSON.stringify(r));
    }
    /* ⑤ 回归：正文单行/部分选区不并入邻行 span 或整框 span（纵向基准带与全局包络不得越界扩框） */
    for (const prose of [[0.4319, 0.672, 0.6524, 0.6871], [0.5894, 0.687, 0.8235, 0.7021], [0.45, 0.672, 0.58, 0.6871]]) {
      const rawProse = [prose.slice()];
      const gotProse = augmentSelectionRects(rawProse, EQ8_FIXTURE.spans);
      eq(gotProse.length, 1, '正文选区 ' + JSON.stringify(prose) + ' 不应并入选区外 span：' + JSON.stringify(gotProse));
      must(approxEq(gotProse[0], prose), '正文选区矩形保持不变：' + JSON.stringify(gotProse[0]));
    }
    /* ⑥ 回归：多行折返选区只用本行 x 范围，不把同行未选中词并入 */
    const wrapSpans = [];
    function addWrapRow(y, words) {
      let x = 0.1;
      for (const w of words) {
        const ww = 0.02 + 0.012 * w.length;
        wrapSpans.push({ text: w, rect: [x, y, x + ww, y + 0.015] });
        x += ww + 0.01;
      }
    }
    addWrapRow(0.1, ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh']);
    addWrapRow(0.13, ['ii', 'jj', 'kk', 'll', 'mm', 'nn']);
    const wrapRaw = [[0.526, 0.1, 0.624, 0.115], [0.1, 0.13, 0.203, 0.145]];
    const wrapOut = augmentSelectionRects(wrapRaw, wrapSpans);
    eq(wrapOut.length, wrapRaw.length, '多行折返选区只保留原选区矩形：' + JSON.stringify(wrapOut));
    for (const exp of wrapRaw) must(wrapOut.some(r => approxEq(r, exp)), '应含原选区矩形 ' + JSON.stringify(exp));
    /* ⑦ 回归：常规 1.2× 行距单行选区不并入上下邻行同 x 词框 */
    const tightSpans = [];
    for (const y of [0.1, 0.118, 0.136]) {
      let x = 0.1;
      for (const w of ['alpha', 'beta', 'gamma', 'delta']) {
        tightSpans.push({ text: w, rect: [x, y, x + 0.06, y + 0.015] });
        x += 0.07;
      }
    }
    const tightRaw = [[0.1, 0.118, 0.16, 0.133]];
    const tightOut = augmentSelectionRects(tightRaw, tightSpans);
    eq(tightOut.length, 1, '1.2× 行距单行选区不并入邻行：' + JSON.stringify(tightOut));
    must(approxEq(tightOut[0], tightRaw[0]), '1.2× 行距选区矩形保持不变');
  });

  /* ================= T-307 ================= */
  await ta('T-307 pdf-reader readSelection 集成与容错回退', async () => {
    await withPdfDom(async (dom) => {
      let reader = null;
      try {
        const r = await createReaderOnDom(dom, {});
        reader = r.reader;
        await waitForCond(() => {
          const { boxes } = pageBoxesOf(r.container);
          return boxes.length > 0 && boxes[0].dataset.rendered === '1';
        }, 'page rendered');
        const box = pageBoxesOf(r.container).boxes[0];
        const br = { left: 100, top: 50, right: 500, bottom: 650, width: 400, height: 600 };
        box._rect = br;
        const textLayer = box.querySelector('.textLayer');
        must(!!textLayer, '页面应含 .textLayer');
        const spanEls = [];
        for (const sp of EQ8_FIXTURE.spans) {
          const span = dom.doc.createElement('span');
          span.textContent = sp.text;
          const rr = sp.rect;
          span._rect = {
            left: br.left + rr[0] * br.width, top: br.top + rr[1] * br.height,
            right: br.left + rr[2] * br.width, bottom: br.top + rr[3] * br.height,
            width: (rr[2] - rr[0]) * br.width, height: (rr[3] - rr[1]) * br.height,
          };
          textLayer.appendChild(span);
          spanEls.push(span);
        }
        const rangeRects = EQ8_FIXTURE.raw.map(rr => ({
          left: br.left + rr[0] * br.width, top: br.top + rr[1] * br.height,
          right: br.left + rr[2] * br.width, bottom: br.top + rr[3] * br.height,
          width: (rr[2] - rr[0]) * br.width, height: (rr[3] - rr[1]) * br.height,
        }));
        const quoteText = 'Km2bψi(x)g(x,x′)ψm(x′)dx′=S=M−1ψK.';
        function installSelection() {
          dom.state.currentSelection = {
            isCollapsed: false, rangeCount: 1,
            toString: function () { return quoteText; },
            getRangeAt: function () {
              return {
                startContainer: box, endContainer: box,
                getClientRects: function () { return rangeRects; },
                getBoundingClientRect: function () { return rangeRects[0]; },
              };
            },
          };
        }
        installSelection();
        dom.emitDoc('mouseup', { target: box });
        eq(r.selections.length, 1, 'mouseup 触发 onSelection');
        const info = r.selections[0];
        must(!!info, '选区对象非空');
        eqj(Object.keys(info).sort(), ['contextAfter', 'contextBefore', 'page', 'pageLabel', 'quote', 'rects', 'selectedText'],
          '返回对象键集合与原契约一致');
        eq(info.page, 1, 'page=1');
        eq(info.pageLabel, '1', 'pageLabel="1"');
        eq(info.quote, quoteText, 'quote 取自选中文本');
        must(typeof info.selectedText === 'string' && info.selectedText.length > 0, 'selectedText 非空');
        must(Array.isArray(info.rects) && info.rects.length > 0, 'rects 非空');
        for (const exp of EQ8_FIXTURE.expectedAdded) {
          const cx = (exp[0] + exp[2]) / 2, cy = (exp[1] + exp[3]) / 2;
          must(info.rects.some(rr => cx >= rr[0] - 1e-4 && cx <= rr[2] + 1e-4 && cy >= rr[1] - 1e-4 && cy <= rr[3] + 1e-4),
            '选区 rects 应补全积分号/下限区域（中心点 ' + cx.toFixed(4) + ',' + cy.toFixed(4) + ' 落入）');
        }
        /* ② 某个 span getBoundingClientRect 抛异常 → 仍返回非空选区、不抛未捕获异常 */
        let boomSpan = null;
        for (const sp of spanEls) { if (sp.textContent === 'Z') { boomSpan = sp; break; } }
        must(!!boomSpan, '应存在积分号 span Z');
        boomSpan.getBoundingClientRect = function () { throw new Error('span rect boom'); };
        installSelection();
        dom.emitDoc('mouseup', { target: box });
        eq(r.selections.length, 2, '容错场景仍触发 onSelection');
        const info2 = r.selections[1];
        must(!!info2, 'span 抛异常时仍返回非空选区对象');
        must(Array.isArray(info2.rects) && info2.rects.length > 0, '容错回退 rects 非空');
        eq(info2.page, 1, '容错回退 page=1');
        /* ③ 回归：单行正文选区不串入上下邻行 span（读出 rects 仅保留选区自身） */
        const proseRect = [0.4319, 0.672, 0.6524, 0.6871];
        rangeRects.length = 0;
        rangeRects.push({
          left: br.left + proseRect[0] * br.width, top: br.top + proseRect[1] * br.height,
          right: br.left + proseRect[2] * br.width, bottom: br.top + proseRect[3] * br.height,
          width: (proseRect[2] - proseRect[0]) * br.width, height: (proseRect[3] - proseRect[1]) * br.height,
        });
        installSelection();
        dom.emitDoc('mouseup', { target: box });
        eq(r.selections.length, 3, '正文选区仍触发 onSelection');
        const info3 = r.selections[2];
        must(!!info3, '正文选区对象非空');
        eq(info3.rects.length, 1, '正文选区 rects 不应并入邻行 span：' + JSON.stringify(info3.rects));
        must(info3.rects[0].every((v, i) => Math.abs(v - proseRect[i]) < 1e-4),
          '正文选区 rect 应保持选区自身：' + JSON.stringify(info3.rects[0]));
      } finally {
        if (reader) { try { reader.destroy(); } catch (_) {} }
        await drain(4);
      }
    });
  });

  /* ================= T-308 ================= */
  await ta('T-308 基线哈希防偷改与静态红线核对', async () => {
    const baseline = JSON.parse(fs.readFileSync(new URL('./fixtures-s12-test-baseline.json', import.meta.url), 'utf8'));
    const names = Object.keys(baseline);
    eq(names.length, 22, '基线清单共 22 个既有测试/helpers 文件');
    for (const name of names) {
      const got = sha256(fs.readFileSync(new URL('./' + name, import.meta.url)));
      eq(got, baseline[name], name + ' sha256 应与基线完全一致');
    }
    const s7 = fs.readFileSync(new URL('./suite-paper-slice7.mjs', import.meta.url), 'utf8');
    const mark = '2026-12-27 切片 9 DC9-5 契约修订（0A D-73）';
    eq(s7.split(mark).length - 1, 2, 'suite-paper-slice7 D-73 mark 仍恰好出现 2 次');
    must(s7.includes('2026-12-28 切片 12'), 'suite-paper-slice7 含 D-76 修订注释');
    must(/eq\(subs\.length,\s*1\b/.test(s7), 'suite-paper-slice7 含 eq(subs.length, 1');
    const s9 = fs.readFileSync(new URL('./suite-slice9-reader-quota.mjs', import.meta.url), 'utf8');
    must(s9.includes('2026-12-28 切片 12'), 'suite-slice9 含 D-76 修订注释');
    must(!s9.includes('间隙 0.7 > maxGap 0.6 保持 2 个子路径'), 'suite-slice9 不含旧断言文本');
    const s8 = fs.readFileSync(new URL('./suite-paper-slice8.mjs', import.meta.url), 'utf8');
    function propsLiteral(toolName) {
      const re = new RegExp('Object\\.keys\\(byName\\.' + toolName + '\\.inputSchema\\.properties\\)\\.sort\\(\\),\\s*\\[([\\s\\S]*?)\\]\\.sort\\(\\)', 'm');
      const m = re.exec(s8);
      must(!!m, toolName + ' 属性集合数组存在');
      return m[1];
    }
    must(/'type'/.test(propsLiteral('paper_validate_note')), 'validate 属性数组含 type');
    must(/'color'/.test(propsLiteral('paper_write_note')), 'write 属性数组含 color');
    must(/'color'/.test(propsLiteral('paper_update_note')), 'update 属性数组含 color');
    const se = fs.readFileSync(new URL('./suite-paper-search-export.mjs', import.meta.url), 'utf8');
    must(se.includes('2026-12-28 切片 12'), 'suite-paper-search-export 含 D-76 留痕');
    const pinM = /'paper-note\.schema\.json':\s*'([0-9a-f]{64})'/.exec(se);
    must(!!pinM, 'search-export 含 schema pin');
    eq(pinM[1], sha256File(repoFile('app/schemas/paper-note.schema.json')), 'search-export pin 等于磁盘 schema 实算 sha256');

    const runSrc = fs.readFileSync(new URL('./run.mjs', import.meta.url), 'utf8');
    eq(runSrc.split('suite-slice12-notes-reader.mjs').length - 1, 1, 'run.mjs 含 suite-slice12-notes-reader.mjs 恰好 1 次');
    const i11 = runSrc.indexOf('suite-slice11-pdf-text.mjs');
    const i12 = runSrc.indexOf('suite-slice12-notes-reader.mjs');
    const iSync = runSrc.lastIndexOf('suite-sync.mjs');
    must(i11 >= 0 && i12 > i11 && iSync > i12, 'suite12 注册位于 suite11 之后、suite-sync 之前：' + i11 + ',' + i12 + ',' + iSync);
    eq(LIVE_MESSAGE_TYPES.length, 11, 'LIVE_MESSAGE_TYPES 长度仍为 11');
    /* 0A D-77 补丁：view-state 可选 markerYs 键白名单与值校验（不传时与旧版一致） */
    const lcm = await import('../src/paper-live-channel.js');
    const mkVs = function (pl) { return { v: 1, from: 'inst_abc12345', to: null, paperId: 'p_ok', type: 'view-state', seq: 1, payload: pl }; };
    eq(lcm.validateLiveMessage(mkVs({ page: 1, visibleNoteIds: ['pn_a'] }), null).ok, true, '不带 markerYs 的 view-state 照旧通过');
    eq(lcm.validateLiveMessage(mkVs({ page: 1, visibleNoteIds: ['pn_a'], markerYs: [0.5] }), null).ok, true, '带合法 markerYs 的 view-state 通过校验');
    eq(lcm.validateLiveMessage(mkVs({ page: 1, visibleNoteIds: ['pn_a'], markerYs: [0.5, 0.7] }), null).ok, false, 'markerYs 长度不一致拒绝');
    eq(lcm.validateLiveMessage(mkVs({ page: 1, visibleNoteIds: ['pn_a'], markerYs: [NaN] }), null).ok, false, 'markerYs 非有限数拒绝');
    eq(lcm.validateLiveMessage(mkVs({ page: 1, visibleNoteIds: ['pn_a'], extraX: 1 }), null).reason, 'extra_key', '其它未登记额外键仍按 extra_key 拒绝');
    for (const mod of ['paper-note-colors.js', 'paper-margin-layout.js', 'paper-selection-augment.js']) {
      const src = fs.readFileSync(repoFile('app/src/' + mod), 'utf8');
      must(!/\b(localStorage|window|document)\b/.test(src), mod + ' 不得含 localStorage/window/document');
    }
  });

  /* ================= T-309 ================= */
  await ta('T-309 隔离真 server 概念关系与全流程 API 集成', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const safe0 = await req(srv.base, '/api/paper-library/safe');
      eq(safe0.status, 200, '/safe 应 200');
      eq(safe0.body.safe, false, '初始 /safe safe:false');
      const paper = await createPaperRaw(srv.base, { title: 'Concept Links 309' });
      const withPdf = await uploadPdfRaw(srv.base, paper.id, makeTestPdf(['Concept links page one', 'page two'], { marker: 'c309' }));
      const A = await createNoteRaw(srv.base, withPdf.id, {
        anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'Anchor A quote 309' },
        body: 'A body anchored',
      });
      const B = await createNoteRaw(srv.base, withPdf.id, {
        type: 'concept',
        body: '# 概念关系笔记\n\nB 概念正文 309。',
        summary: '概念关系摘要说明',
        color: '#7eb6ff',
      });
      eq(B.type, 'concept', 'B 为概念笔记');
      const linkR = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/links', {
        method: 'POST', json: { from: B.id, to: A.id, type: 'supports' },
      });
      eq(linkR.status, 201, '概念卡到 anchored 卡创建 supports 关系应 201：' + linkR.status + ' ' + linkR.text);
      const linkId = linkR.body.link.id;
      const links1 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/links');
      eq(links1.status, 200, 'GET links 应 200');
      const rel1 = links1.body.links.find(l => l.id === linkId);
      must(!!rel1 && rel1.from === B.id && rel1.to === A.id && rel1.type === 'supports', 'links 返回该关系且两端 noteId 有效');
      eqj(links1.body.dangling, [], '初始无悬空连线');

      const patchR = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(B.id), {
        method: 'PATCH', json: { color: '#e8c15a', baseUpdatedAt: B.updatedAt, baseContentHash: B.contentHash },
      });
      eq(patchR.status, 200, 'PATCH 概念笔记颜色应 200：' + patchR.status + ' ' + patchR.text);
      eq(patchR.body.note.color, '#e8c15a', '改 B color 后返回正确');
      const B2 = patchR.body.note;

      const delR = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(B.id), {
        method: 'DELETE', json: { baseUpdatedAt: B2.updatedAt, baseContentHash: B2.contentHash },
      });
      eq(delR.status, 200, '软删概念笔记 B 应 200：' + delR.status + ' ' + delR.text);
      const links2 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/links');
      must(links2.body.dangling.includes(linkId), '软删 B 后 links 报告悬空 linkId：' + JSON.stringify(links2.body.dangling));
      must(links2.body.links.some(l => l.id === linkId), '软删 B 后关系记录仍在 links.json');
      const restoreR = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(B.id) + '/restore', { method: 'POST', json: {} });
      eq(restoreR.status, 200, '恢复概念笔记 B 应 200：' + restoreR.status + ' ' + restoreR.text);
      const links3 = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/links');
      eqj(links3.body.dangling, [], '恢复 B 后悬空清空');
      must(links3.body.links.some(l => l.id === linkId && l.from === B.id && l.to === A.id), '恢复 B 后关系重现');
      const B3 = restoreR.body.note;
      eq(B3.type, 'concept', '恢复后 type concept');
      eq(B3.color, '#e8c15a', '恢复后 color 保留');

      const safe1 = await req(srv.base, '/api/paper-library/safe');
      eq(safe1.body.safe, false, '操作中段 /safe safe:false');

      const exRes = await fetch(srv.base + '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/export?includePdf=0', {
        headers: { Authorization: 'Bearer t' },
      });
      eq(exRes.status, 200, '单篇导出 zip 应 200：' + exRes.status);
      const entries = unzipStoreIndependent(Buffer.from(await exRes.arrayBuffer()));
      let mdKey = null;
      for (const k of entries.keys()) {
        if (k.indexOf('notes/' + B.id + '.md') >= 0) { mdKey = k; break; }
      }
      must(!!mdKey, 'zip 内应有 B 的 .md：' + Array.from(entries.keys()).join(','));
      const mdText = entries.get(mdKey).toString('utf8');
      must(mdText.includes('type: concept'), 'zip 内 B .md 含 type: concept');
      must(mdText.includes('color: "#e8c15a"'), 'zip 内 B .md 含 color 自定义色');
      const safe2 = await req(srv.base, '/api/paper-library/safe');
      eq(safe2.body.safe, false, '收尾 /safe safe:false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-310 ================= */
  await ta('T-310 端到端纯函数/渲染协同冒烟（式 8 选区 + 两色笔记 + 右侧标记）', async () => {
    /* ① 式 (8) 选区补全 → 默认全连通 1 个 M…Z 外环；积分号框中心落入包围盒 */
    const out = augmentSelectionRects(EQ8_FIXTURE.raw, EQ8_FIXTURE.spans);
    const d = buildAnchorOutlinePath(out);
    eq(mCount(d), 1, '补全后轮廓 1 个 M');
    eq(zCount(d), 1, '补全后轮廓 1 个 Z 外环');
    const bounds = computeAnchorBounds(out);
    for (const r of EQ8_FIXTURE.expectedAdded) {
      const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
      must(cx >= bounds[0] - 1e-6 && cx <= bounds[2] + 1e-6 && cy >= bounds[1] - 1e-6 && cy <= bounds[3] + 1e-6,
        '积分号/下限中心点落在 computeAnchorBounds(out) 内');
    }
    /* ② 两条分散多行锚点：各自单外环、配色不同、fill 字符串不同 */
    const groupA = [[0.1, 0.2, 0.3, 0.22], [0.6, 0.2, 0.75, 0.22], [0.1, 0.5, 0.4, 0.52]];
    const groupB = [[0.15, 0.3, 0.35, 0.32], [0.55, 0.6, 0.7, 0.62], [0.8, 0.3, 0.9, 0.32]];
    eq(mCount(buildAnchorOutlinePath(groupA)), 1, '笔记 A 默认输出 1 个 M');
    eq(mCount(buildAnchorOutlinePath(groupB)), 1, '笔记 B 默认输出 1 个 M');
    const colorMap = assignNoteColors([{ id: 'pn_a' }, { id: 'pn_b' }]);
    const cA = colorMap.get('pn_a'), cB = colorMap.get('pn_b');
    must(!!cA && !!cB && cA !== cB, '两条笔记分到两种不同颜色：' + JSON.stringify([cA, cB]));
    const fillA = hexToRgba(cA, 0.20), fillB = hexToRgba(cB, 0.20);
    must(!!fillA && !!fillB && fillA !== fillB, 'hexToRgba fill 字符串互不相同');
    must(hexToRgba(cA, 0.85) !== hexToRgba(cB, 0.85), 'stroke 字符串互不相同');
    /* ③ 右侧标记排布：2 个可视 + 1 个视口外，只给可见项生成互不相同的连线 */
    const layout = computeMarginMarkerLayout([
      { id: 'pn_a', centerYPx: 120, visible: true },
      { id: 'pn_b', centerYPx: 180, visible: true },
      { id: 'pn_c', centerYPx: 260, visible: false },
    ], { railHeightPx: 400, markerHeightPx: 30, gapPx: 4 });
    const visibleMarkers = layout.markers.filter(m => m.visible);
    eq(visibleMarkers.length, 2, '可视标记数 2');
    const stickyTargets = [[280, 180, 340, 240], [280, 300, 340, 360]];
    const obstacleCard = [[200, 150, 265, 270]]; /* 中间挡路的另一张便利贴 */
    const routes = visibleMarkers.map(function (mk, idx) {
      return computeAvoidingLinkPath({ x: 420, y: mk.topPx + 15 }, { x: stickyTargets[idx][0] + 60, y: (stickyTargets[idx][1] + stickyTargets[idx][3]) / 2 }, obstacleCard, { clearancePx: 24 });
    });
    eq(routes.length, 2, '连线数 === 可视标记数 === 2');
    must(routes[0].d !== routes[1].d, '两条连线字符串互不相同');
    for (const r of routes) {
      must(r.d.startsWith('M ') && !r.d.includes(' C ') && !/NaN/.test(r.d), '画布连线为正交折线路径：' + r.d);
      for (let i = 0; i + 1 < r.points.length; i++) {
        const a = r.points[i], b = r.points[i + 1], ob = obstacleCard[0];
        const gx = Math.max(0, Math.max(Math.min(a[0], b[0]), ob[0]) - Math.min(Math.max(a[0], b[0]), ob[2]));
        const gy = Math.max(0, Math.max(Math.min(a[1], b[1]), ob[1]) - Math.min(Math.max(a[1], b[1]), ob[3]));
        must(Math.hypot(gx, gy) >= 24 - 1e-6, '连线绕过中间便利贴且距离至少 24px');
      }
    }
    eq(layout.markers.filter(m => !m.visible).length, 1, '视口外笔记不生成连线（隐藏 1 项）');
  });

  /* ================= 公式划词引擎优化（整式吸附 + 整式按钮，2026-12-29） ================= */
  function eq8SpanBoxesWithOffsets() {
    let off = 0;
    return EQ8_FIXTURE.spans.map((sp, i) => {
      const cs = off;
      off += sp.text.length;
      return { text: sp.text, rect: sp.rect.slice(), domIndex: i, charStart: cs, charEnd: off };
    });
  }
  await ta('公式划词：整式自动吸附把式 (8) 规整为单个干净矩形并排除式号 (8) 与邻行正文（纯函数）', async () => {
    const spanBoxes = eq8SpanBoxesWithOffsets();
    const fullText = spanBoxes.map((s) => s.text).join('');
    const rawCopy = clone(EQ8_FIXTURE.raw);
    const res = buildFormulaSelection(rawCopy, spanBoxes, { mode: 'auto', pageAspect: 612 / 792 });
    must(!!res && Array.isArray(res.rects), '式 (8) auto 命中整式');
    eqj(rawCopy, EQ8_FIXTURE.raw, '入参 baseRects 不被修改');
    eq(res.rects.length, 1, '式 (8) 收敛为 1 个完整矩形：' + JSON.stringify(res.rects));
    const r = res.rects[0];
    must(Math.abs(r[0] - 0.2858) < 1e-4 && Math.abs(r[1] - 0.6261) < 1e-4 &&
         Math.abs(r[2] - 0.7142) < 1e-4 && Math.abs(r[3] - 0.669) < 1e-4, '整式包络坐标精确贴合：' + JSON.stringify(r));
    must(r[2] < 0.80 && r[1] >= 0.62 && r[3] <= 0.67, '不含右侧式号 (8)，不串上下正文行');
    for (const exp of EQ8_FIXTURE.expectedAdded) {
      const cx = (exp[0] + exp[2]) / 2, cy = (exp[1] + exp[3]) / 2;
      must(cx >= r[0] && cx <= r[2] && cy >= r[1] && cy <= r[3], '积分号/下限中心落入整式矩形');
    }
    const text = fullText.slice(res.charStart, res.charEnd);
    must(text.includes('=') && text.startsWith('K') && text.includes('ψ') && !text.includes('(8)'), '整式原文含等号与公式符号且不含式号：' + text);
    const d = buildAnchorOutlinePath(res.rects);
    eq(mCount(d), 1, '整式矩形轮廓 1 个 M');
    eq(zCount(d), 1, '整式矩形轮廓 1 个 Z 外环');

    /* 只拖中间一小段（ψi(x) 附近）也向左扩到 K_im 起点、向右扩到 K. 末尾 */
    const midRaw = EQ8_FIXTURE.raw.slice(12, 20);
    const midRes = buildFormulaSelection(midRaw, spanBoxes, { mode: 'auto', pageAspect: 612 / 792 });
    must(!!midRes && midRes.rects.length === 1, '局部公式拖选 auto 也扩为整式');
    /* 模拟 pdf.js 合并 span（"f ( x)" 等带空格长串）+ 拖选连同上下限积分字形时的 baseRects */
    const realLikeSpans = [
      { text: 'K', rect: [0.28, 0.3565, 0.294, 0.3716] },
      { text: 'im', rect: [0.295, 0.363, 0.31, 0.374] },
      { text: '=', rect: [0.32, 0.3565, 0.333, 0.3716] },
      { text: 'k', rect: [0.34, 0.3565, 0.35, 0.3716] },
      { text: '2', rect: [0.352, 0.353, 0.36, 0.364] },
      { text: 'S', rect: [0.37, 0.3504, 0.386, 0.3759] },
      { text: 'b', rect: [0.369, 0.3318, 0.38, 0.3432] },
      { text: 'D', rect: [0.369, 0.3797, 0.38, 0.3911] },
      { text: 'f ( x) g ( x, y)', rect: [0.40, 0.353, 0.52, 0.3744] },
      { text: 'dx dy', rect: [0.525, 0.353, 0.565, 0.3744] },
      { text: '(8)', rect: [0.80, 0.353, 0.825, 0.3716] },
    ];
    const dragLimitRaw = [
      [0.370, 0.3504, 0.386, 0.3759],
      [0.369, 0.3318, 0.38, 0.3432],
      [0.369, 0.3797, 0.38, 0.3911],
      [0.40, 0.353, 0.52, 0.3744],
    ];
    const mergedRes = buildFormulaSelection(dragLimitRaw, realLikeSpans, { mode: 'auto', pageAspect: 0.773 });
    must(!!mergedRes && mergedRes.rects.length === 1, '拖选含上下限且 span 带空格合并时 auto 仍吸附成 1 块：' + JSON.stringify(mergedRes));
    must(mergedRes.rects[0][0] <= 0.28 && mergedRes.rects[0][2] >= 0.565 && mergedRes.rects[0][2] < 0.8,
      '合并 span 场景左右扩到完整公式且不含 (8)：' + JSON.stringify(mergedRes.rects[0]));
  });

  await ta('公式划词：auto 分类器对纯正文、多行折行、1.2 倍行距与中文正文选区返回 null 不误伤（纯函数）', async () => {
    const spanBoxes = eq8SpanBoxesWithOffsets();
    eq(buildFormulaSelection([[0.4319, 0.672, 0.6524, 0.6871]], spanBoxes, { mode: 'auto' }), null, '式 (8) 下方英文长句判为正文返回 null');
    const wrapSpans = [];
    function addWrap(y, words) {
      let x = 0.1;
      for (const w of words) { wrapSpans.push({ text: w, rect: [x, y, x + 0.02 + 0.012 * w.length, y + 0.015] }); x += 0.06; }
    }
    addWrap(0.1, ['aa', 'bb', 'cc', 'dd', 'ee', 'ff', 'gg', 'hh']);
    addWrap(0.13, ['ii', 'jj', 'kk', 'll', 'mm', 'nn']);
    eq(buildFormulaSelection([[0.526, 0.1, 0.624, 0.115], [0.1, 0.13, 0.203, 0.145]], wrapSpans, { mode: 'auto' }), null, '多行折行不自动吸附');
    const tightSpans = [];
    for (const y of [0.1, 0.118, 0.136]) {
      let x = 0.1;
      for (const w of ['alpha', 'beta', 'gamma', 'delta']) { tightSpans.push({ text: w, rect: [x, y, x + 0.06, y + 0.015] }); x += 0.07; }
    }
    eq(buildFormulaSelection([[0.1, 0.118, 0.16, 0.133]], tightSpans, { mode: 'auto' }), null, '1.2× 行距英文正文不自动吸附');
    const cnSpans = [
      { text: '其中参数', rect: [0.2, 0.4, 0.24, 0.415] },
      { text: '为系数', rect: [0.242, 0.4, 0.27, 0.415] },
    ];
    eq(buildFormulaSelection([[0.2, 0.4, 0.27, 0.415]], cnSpans, { mode: 'auto' }), null, '连续中文正文不自动吸附');
  });

  await ta('公式划词：分式分子分母与高括号被整体罩住，左侧 where 与右侧 (12) 式号均排除（force/auto）', async () => {
    const spans = [
      { text: 'where ', rect: [0.15, 0.4, 0.24, 0.415], domIndex: 0, charStart: 0, charEnd: 6 },
      { text: 'a', rect: [0.255, 0.4, 0.266, 0.415], domIndex: 1, charStart: 6, charEnd: 7 },
      { text: '(', rect: [0.275, 0.376, 0.287, 0.434], domIndex: 2, charStart: 7, charEnd: 8 },
      { text: 'x+y', rect: [0.292, 0.38, 0.325, 0.391], domIndex: 3, charStart: 8, charEnd: 11 },
      { text: 'z', rect: [0.296, 0.42, 0.308, 0.431], domIndex: 4, charStart: 11, charEnd: 12 },
      { text: ')', rect: [0.33, 0.376, 0.342, 0.434], domIndex: 5, charStart: 12, charEnd: 13 },
      { text: '=', rect: [0.352, 0.4, 0.366, 0.415], domIndex: 6, charStart: 13, charEnd: 14 },
      { text: 'b', rect: [0.374, 0.4, 0.385, 0.415], domIndex: 7, charStart: 14, charEnd: 15 },
      { text: '.', rect: [0.389, 0.4, 0.396, 0.415], domIndex: 8, charStart: 15, charEnd: 16 },
      { text: 'dx dy', rect: [0.41, 0.4, 0.455, 0.415], domIndex: 10, charStart: 16, charEnd: 21 },
      { text: '(12)', rect: [0.78, 0.4, 0.805, 0.415], domIndex: 11, charStart: 21, charEnd: 25 },
    ];
    /* 只框中间的 = b */
    const partial = [[0.352, 0.4, 0.385, 0.415]];
    const fRes = buildFormulaSelection(partial, spans, { mode: 'force', pageAspect: 0.75 });
    must(!!fRes && fRes.rects.length === 1, 'force 分式输出单块：' + JSON.stringify(fRes && fRes.rects));
    const r = fRes.rects[0];
    must(r[1] <= 0.3765 && r[3] >= 0.4335, '纵向包络罩住分子分母与高括号上下缘：' + JSON.stringify(r));
    must(r[0] <= 0.2755 && r[2] >= 0.4545, '横向包络收齐 a( … )=b. dx dy 主体（含内部带空格的数学 span）：' + JSON.stringify(r));
    must(r[0] > 0.24 && r[2] < 0.75, '不含左侧 where 与右侧 (12) 式号');
  });

  await ta('公式划词：pdf-reader 自动整式、getFormulaSelection 在选区折叠后凭缓存强扩与 anchor 线格式校验（DOM 桩）', async () => {
    await withPdfDom(async (dom) => {
      let reader = null;
      try {
        const r = await createReaderOnDom(dom, {});
        reader = r.reader;
        await waitForCond(() => pageBoxesOf(r.container).boxes.length > 0 && pageBoxesOf(r.container).boxes[0].dataset.rendered === '1', 'page rendered');
        const box = pageBoxesOf(r.container).boxes[0];
        const br = { left: 100, top: 50, right: 500, bottom: 650, width: 400, height: 600 };
        box._rect = br;
        const textLayer = box.querySelector('.textLayer');
        for (const sp of EQ8_FIXTURE.spans) {
          const span = dom.doc.createElement('span');
          span.textContent = sp.text;
          const rr = sp.rect;
          span._rect = { left: br.left + rr[0] * br.width, top: br.top + rr[1] * br.height, right: br.left + rr[2] * br.width, bottom: br.top + rr[3] * br.height, width: (rr[2] - rr[0]) * br.width, height: (rr[3] - rr[1]) * br.height };
          textLayer.appendChild(span);
        }
        const rawPart = EQ8_FIXTURE.raw.slice(12, 20);
        dom.state.currentSelection = {
          isCollapsed: false, rangeCount: 1,
          toString: function () { return 'ψi(x)g'; },
          getRangeAt: function () {
            return {
              startContainer: box, endContainer: box,
              getClientRects: function () {
                return rawPart.map((rr) => ({ left: br.left + rr[0] * br.width, top: br.top + rr[1] * br.height, right: br.left + rr[2] * br.width, bottom: br.top + rr[3] * br.height, width: (rr[2] - rr[0]) * br.width, height: (rr[3] - rr[1]) * br.height }));
              },
              getBoundingClientRect: function () { return { left: 0, top: 0, right: 0, bottom: 0, width: 1, height: 1 }; },
            };
          },
        };
        dom.emitDoc('mouseup', { target: box });
        must(r.selections.length >= 1, 'mouseup 触发 onSelection');
        const autoInfo = r.selections[r.selections.length - 1];
        const prevLayer = box.querySelector('.plr-sel-preview-layer');
        must(!!prevLayer, 'mouseup 后存在实时选区预览层 .plr-sel-preview-layer');
        const prevRects = prevLayer.querySelectorAll('.plr-sel-preview-rect');
        eq(prevRects.length, 1, '预览层只有 1 个干净的外框元素（不是原生碎片）');
        /* 模拟点击按钮时选区已被折叠 */
        dom.state.currentSelection = { isCollapsed: true, rangeCount: 0, toString: function () { return ''; } };
        const forced = reader.getFormulaSelection({ force: true });
        must(!!forced && forced.page === 1, '折叠选区后 getFormulaSelection 凭缓存仍返回选区');
        eqj(forced.rects, autoInfo.rects, '缓存上下文 force 强扩结果与自动吸附一致');
        reader.clearSelection();
        must(!box.querySelector('.plr-sel-preview-layer'), 'clearSelection 后预览层被移除');
        eqj(Object.keys(forced).sort(), ['contextAfter', 'contextBefore', 'page', 'pageLabel', 'quote', 'rects', 'selectedText'], '保持 7 键返回契约');
        const liveCheck = validateLiveMessage({ v: 1, from: 'inst_fml1234567', to: null, paperId: 'p_fmlsel', type: 'selection-ready', seq: 1, payload: { anchor: { page: forced.page, rects: forced.rects, quote: forced.quote } } }, null);
        must(liveCheck.ok, 'selection-ready 线格式校验通过：' + JSON.stringify(liveCheck));
        eq(buildAnchorOutlinePath(forced.rects).split('M').length - 1, 1, '强制整式单矩形单外环');
      } finally {
        if (reader) { try { reader.destroy(); } catch (_) {} }
        await drain(4);
      }
    });
  });

  await ta('公式划词：/reader 整式按钮调用强扩并更新 selection-ready 锚点，selBar/askBtn 位置与旧契约一致（DOM 桩）', async () => {
    const readerPage = await import('../src/reader-page.js');
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(1000);
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const paper = makePaper('p_fmlbtn1', 'Formula Btn Paper');
      paper.pdfStatus = 'ready';
      paper.pdf = { id: 'sha256:' + 'b'.repeat(64), filename: 'f.pdf', size: 1234, pages: 3 };
      const sent = [];
      const chState = { instanceId: 'inst_fmlreader1', transport: 'broadcast' };
      const channel = {
        getState() { return chState; }, setContext() { return true; }, start() {},
        send(type, pid, to, payload) { sent.push({ type: type, paperId: pid, to: to, payload: payload }); return true; }, close() {},
      };
      const refinedAnchor = { page: 1, pageLabel: '1', rects: [[0.2858, 0.6261, 0.7142, 0.669]], quote: 'Kim=k2b整式quote', selectedText: 'Kim=k2b整式quote', contextBefore: '', contextAfter: '' };
      let forceCalls = 0;
      const pdfOpts = [];
      const fetchImpl = function (url, init) {
        const method = (init && init.method) || 'GET';
        if (/\/notes$/.test(String(url))) return Promise.resolve(mkRes({ notes: [] }));
        return Promise.resolve(mkRes({ paper: paper, method: method }));
      };
      function pdfFactory(cfg) {
        pdfOpts.push(cfg);
        return {
          setAnchors() {}, goToAnchor() { return true; }, goToPage() {}, getVisibleAnchors() { return []; },
          clearSelection() {}, destroy() {},
          getFormulaSelection(opts) { forceCalls++; return opts && opts.force === true ? refinedAnchor : null; },
        };
      }
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=' + paper.id, win: b.win, doc: b.doc,
        fetchImpl: fetchImpl, channel: channel, pdfFactory: pdfFactory,
        toastFn: function () {}, now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain(8);
        eq(ctl.getState().pageState, 'reading', '进入 reading');
        const rects = [{ left: 100, top: 100, right: 300, bottom: 220, width: 200, height: 20 }];
        b.win.getSelection = function () { return { rangeCount: 1, getRangeAt: function () { return { getClientRects: function () { return rects; } }; } }; };
        pdfOpts[0].onSelection({ page: 1, pageLabel: '1', rects: [[0.4, 0.64, 0.5, 0.66]], quote: 'ψi(x)', selectedText: 'ψi(x)', contextBefore: '', contextAfter: '' });
        const selBar = findByClass(root, 'rdr-sel-bar')[0];
        const askBtn = findByClass(root, 'rdr-ask-btn')[0];
        const fBtn = findByClass(root, 'rdr-formula-btn')[0];
        must(!!selBar && !!askBtn && !!fBtn, '存在 selBar/askBtn/整式按钮');
        eq(fBtn.hidden, false, '有选区时整式按钮显示');
        must(fBtn.style.left && fBtn.style.top, '整式按钮写入 left/top');
        must(parseFloat(fBtn.style.left) < parseFloat(selBar.style.left), '整式按钮默认排在 selBar 左侧');
        const selBarLeftBefore = selBar.style.left, selBarTopBefore = selBar.style.top, askLeftBefore = askBtn.style.left;
        fBtn.onclick();
        eq(forceCalls, 1, '点击整式按钮调用 getFormulaSelection({force:true}) 一次');
        eq(fBtn.textContent, '已整式', '强扩后按钮反馈已整式');
        eq(selBar.style.left, selBarLeftBefore, '整式后 selBar 位置计算口径不变');
        eq(selBar.style.top, selBarTopBefore, '整式后 selBar top 不变');
        eq(askBtn.style.left, askLeftBefore, 'askBtn left 不变');
        selBar.onclick();
        const sr = sent.filter((m) => m.type === 'selection-ready');
        eq(sr.length, 1, '发出 1 条 selection-ready');
        eqj(sr[0].payload.anchor.rects, refinedAnchor.rects, 'selection-ready 携带整式 rects');
        eq(sr[0].payload.anchor.quote, refinedAnchor.quote, 'selection-ready 携带整式 quote');
        const v = validateLiveMessage({ v: 1, from: chState.instanceId, to: null, paperId: paper.id, type: 'selection-ready', seq: 1, payload: sr[0].payload }, null);
        must(v.ok, '真实 validateLiveMessage 校验 selection-ready 通过：' + JSON.stringify(v));
        pdfOpts[0].onSelection(null);
        eq(fBtn.hidden, true, '选区清空时整式按钮一起隐藏');
        pdfOpts[0].onSelection(null);
        eq(fBtn.hidden, true, '选区清空时整式按钮一起隐藏');
      } finally {
        try { ctl.destroy(); } catch (_) {}
      }
    });
  });

  await ta('学术纸感卡片视觉与流畅性契约：样式表引入、纸感排版指标、无滤镜红线、正文主区与脚注顺序、软换行合并', async () => {
    const idxHtml = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
    const iTypo = idxHtml.indexOf('href="/app/src/note-typography.css"');
    const iSch = idxHtml.indexOf('href="/app/src/paper-note-scholarly.css"');
    must(iTypo > 0 && iSch > iTypo, 'paper-note-scholarly.css 在 index.html 中位于 note-typography.css 之后加载');
    const rHtml = fs.readFileSync(new URL('../reader.html', import.meta.url), 'utf8');
    must(!rHtml.includes('paper-note-scholarly.css'), 'reader.html 不引入纸感卡片样式（保持 T-97 三表约束）');

    const css = fs.readFileSync(new URL('../src/paper-note-scholarly.css', import.meta.url), 'utf8');
    must(!/backdrop-filter|filter\s*:\s*blur/.test(css), '纸感样式不含毛玻璃或模糊滤镜（画布拖动缩放流畅红线）');
    must(css.includes('#F7F4EC'), '纸卡浅色纸底 #F7F4EC');
    must(/font-size:\s*13\.5px/.test(css), '纸卡正文 13.5px 字号');
    must(/min-height:\s*0/.test(css) && /overscroll-behavior:\s*contain/.test(css), '正文滚动区 min-height:0 且 overscroll-behavior:contain 防画布串滚');
    must(css.includes('blockquote:not(.lx-note-summary)'), '普通引用 blockquote 有样式覆盖 UA 40px 边距');
    must(/height:\s*auto\s*!important/.test(css), '卡片小按钮重置全局 28px 固定高度');

    /* renderMarkdown：软换行合并为空格，行尾双空格保留 <br>，普通引用输出不带属性的 <blockquote> */
    const { renderMarkdown: rm } = await import('../src/notes.js');
    const softHtml = rm('第一行较长的中文句子\n第二行接着写');
    must(softHtml.includes('第一行较长的中文句子 第二行接着写') && !softHtml.includes('<br>'), '段落软换行合并为空格：' + softHtml);
    const hardHtml = rm('第一行结尾两空格  \n第二行');
    must(hardHtml.includes('<br>'), '行尾两个空格仍输出硬换行 <br>：' + hardHtml);
    must(rm('> 普通引用内容').includes('<blockquote>'), '普通引用输出精确 <blockquote> 标签');

    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_sch1', 'Scholarly Paper');
      paper.pdfStatus = 'none'; paper.pdf = null;
      const n1 = makeAnchoredNote('p_sch1', 'pn_sch_a');
      n1.anchor = { page: 5, rects: [[0.28, 0.62, 0.71, 0.66]], quote: 'Kim = k2bψi(x)g(x, x′) K.' };
      n1.summary = '在高斯基下计算格林传播算子的矩阵表示。';
      n1.tags = ['GauGal', '格林传播'];
      n1.body = '# 式 (8)：格林传播算子在高斯基下的形式\n\n> **摘要**：在高斯基下计算格林传播算子的形式 $S=M_\psi^{-1}K$。\n\n第一段较长的正文内容接着写第二行不被硬断。\n\n$$S = M_\psi^{-1}K \tag{N1}$$';
      const n2 = makeAnchoredNote('p_sch1', 'pn_sch_b');
      n2.anchor = { page: 5, rects: [[0.38, 0.48, 0.62, 0.50]], quote: 'D(a) = diag(a)' };
      n2.tags = ['紧凑卡'];
      n2.body = '# 式 (7)：对角近似\n\n紧凑卡片正文。';
      const layout = {
        schema: 'paper-layout/1', paper: paper.id, canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_sch_a: { x: 1, y: 1, w: 16, h: 19, z: 1, open: true }, pn_sch_b: { x: 18, y: 1, w: 10, h: 6, z: 2, open: true } },
        updatedAt: 'T0',
      };
      const r = await openCanvasFixture(b, { paper: paper, notes: [n1, n2], layout: layout });
      try {
        const cardA = (r.layer._children || []).find(c => c.dataset && c.dataset.note === 'pn_sch_a');
        const cardB = (r.layer._children || []).find(c => c.dataset && c.dataset.note === 'pn_sch_b');
        must(!!cardA && !!cardB, '两张卡片均渲染');
        const htmlA = String(cardA._html || '');
        must(htmlA.indexOf('plr-sticky-body') < htmlA.indexOf('plr-sticky-quote'), '卡片 DOM 中正文主区在前、原文引文脚注在后');
        must(htmlA.includes('<h1>式 (8)：格林传播算子在高斯基下的形式</h1>'), '正文首行 H1 保留为衬线大标题由 CSS 排版');
        must(htmlA.includes('data-act="color"') && htmlA.includes('data-act="edit"') && htmlA.includes('data-act="del"') && htmlA.includes('data-act="close"'), '保留 color/edit/del/close 全部按钮契约');
        must(htmlA.includes('plr-sticky-tag'), '保留标签节点');
        must(!cardA.className.includes('plr-sticky-compact'), '正常高卡片不加 compact 标记');
        must(cardB.className.includes('plr-sticky-compact'), '高度 ≤7 格的紧凑小卡片自动加 plr-sticky-compact 让出正文空间');
      } finally {
        try { r.close(); } catch (_) {}
      }
    });
  });

  await ta('画布连线美化与纸感外框契约：点对点增量稳定、圆角折线不穿卡、软线分流不重合、外框 2px 醒目描边与顶栏统一按钮', async () => {
    const { routeLinkBatch } = await import('../src/paper-link-routing.js');
    const mkR = (x, y) => ({ left: x, top: y, right: x + 180, bottom: y + 140 });
    const rectsA = { a: mkR(0, 0), b: mkR(420, 20), c: mkR(420, 280), far: mkR(1200, 900) };
    const itemsA = [
      { id: 'e1', fromId: 'a', toId: 'b', fromRect: rectsA.a, toRect: rectsA.b },
      { id: 'e2', fromId: 'a', toId: 'c', fromRect: rectsA.a, toRect: rectsA.c },
      { id: 'e3', fromId: 'b', toId: 'c', fromRect: rectsA.b, toRect: rectsA.c },
    ];
    const out1 = routeLinkBatch(itemsA, rectsA, { avoidCards: true, radius: 10 });
    must(out1.length === 3 && out1.every(x => x && x.d.startsWith('M ') && !x.d.includes('NaN')), '批量路由输出合法圆角路径');
    must(out1[0].d.includes('Q ') && out1[1].d.includes('Q '), '关系线包含二次贝塞尔圆角拐角 Q');
    must(out1[0].d !== out1[1].d, '从同一卡片出发的不同关系线端口错开不重合');
    must(Number.isFinite(out1[0].mid.x) && Number.isFinite(out1[0].mid.y), '关系线标签中点坐标有限');

    /* 点对点增量稳定：移动不相关的 far 卡后，e1/e2 的 d 逐字不变 */
    const rectsB = Object.assign({}, rectsA, { far: mkR(1300, 960) });
    const itemsB = [
      { id: 'e1', fromId: 'a', toId: 'b', fromRect: rectsB.a, toRect: rectsB.b },
      { id: 'e2', fromId: 'a', toId: 'c', fromRect: rectsB.a, toRect: rectsB.c },
      { id: 'e3', fromId: 'b', toId: 'c', fromRect: rectsB.b, toRect: rectsB.c },
    ];
    const out2 = routeLinkBatch(itemsB, rectsB, { avoidCards: true, radius: 10 });
    eq(out2[0].d, out1[0].d, '移动无关卡片 far 后 e1 路径逐字不变');
    eq(out2[1].d, out1[1].d, '移动无关卡片 far 后 e2 路径逐字不变');


    const css = fs.readFileSync(new URL('../src/paper-note-scholarly.css', import.meta.url), 'utf8');
    must(/border:\s*2\.5px solid var\(--note-border/.test(css), '纸感卡外框 2.5px 笔记色描边');
    must(/\.plr-overlay \.plr-head button\s*\{[^}]*height:\s*28px\s*!important/.test(css), '画布顶栏按钮统一 28px 高度契约');
    must(css.includes('background-color: #161B24'), '画布背景换为中性深石板色配浅灰网格');
    const plSrc = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    must(plSrc.includes('tg.visible === false') && plSrc.includes('planWires(') && plSrc.includes('routeLinksWithUnifiedPlan'),
      '主箭头跳过离屏假线，三类线统一经 planWires 规划且经 routeLinks 钩子接入关系线');
    must(plSrc.includes('renderLiveFollowWires') && plSrc.includes('plr-ball-link-start-dot'), '主箭头与编号块线经轻量实时函数绘制且编号块侧带连接点圆点');
    /* 统一规划器三准则硬测试：混合 14 条线（主箭头+编号块+关系线）→ 0 交叉、端点精确在边框、≤1 拐角占多数 */
    const { planWires } = await import('../src/paper-wire-planner.js');
    const cardsW = [
      [820, 60, 1080, 240], [1120, 60, 1380, 240],
      [820, 280, 1080, 460], [1120, 280, 1380, 460],
      [820, 500, 1080, 680],
    ];
    const wReqs = [];
    for (let wi = 0; wi < 4; wi++) {
      const cb = cardsW[wi];
      wReqs.push({ id: 'ar' + wi, kind: 'arrow', from: { x: cb[0], y: 150 + wi * 120 }, to: { x: 680, y: 140 + wi * 120 }, fromBox: cb, toBox: null });
      wReqs.push({ id: 'ba' + wi, kind: 'ball', from: { x: 778, y: 140 + wi * 120 }, to: { x: cb[0], y: 150 + wi * 120 }, fromBox: [766, 128 + wi * 120, 790, 152 + wi * 120], toBox: cb });
    }
    [[0, 1], [1, 3], [2, 4], [0, 2]].forEach(function (pr, ki) {
      wReqs.push({ id: 'rl' + ki, kind: 'rel', from: { x: 950, y: 150 }, to: { x: 1200, y: 400 }, fromBox: cardsW[pr[0]], toBox: cardsW[pr[1]] });
    });
    const wObs = cardsW.concat(wReqs.filter(function (r) { return r.kind === 'ball'; }).map(function (r) { return r.fromBox; }));
    const wOut = planWires(wReqs, wObs, { bendPenalty: 110, minSepPx: 6 });
    const nonNullW = wOut.filter(Boolean);
    must(nonNullW.length >= wReqs.length - 1, '混合布线几乎全部规划成功（不无故丢线）：' + nonNullW.length + '/' + wReqs.length);
    /* 两两线段严格不相交 */
    function cross2(ox, oy, ax, ay, bx, by) { return (ax - ox) * (by - oy) - (ay - oy) * (bx - ox); }
    function segCross(a, b, c, d) {
      const c1 = cross2(a[0], a[1], b[0], b[1], c[0], c[1]), c2 = cross2(a[0], a[1], b[0], b[1], d[0], d[1]);
      const c3 = cross2(c[0], c[1], d[0], d[1], a[0], a[1]), c4 = cross2(c[0], c[1], d[0], d[1], b[0], b[1]);
      return ((c1 > 1e-6 && c2 < -1e-6) || (c1 < -1e-6 && c2 > 1e-6)) && ((c3 > 1e-6 && c4 < -1e-6) || (c3 < -1e-6 && c4 > 1e-6));
    }
    let crossCnt = 0;
    for (let wi = 0; wi < nonNullW.length; wi++) {
      for (let wj = wi + 1; wj < nonNullW.length; wj++) {
        for (const sA of nonNullW[wi].segments) for (const sB of nonNullW[wj].segments) {
          if (segCross([sA[0], sA[1]], [sA[2], sA[3]], [sB[0], sB[1]], [sB[2], sB[3]])) crossCnt++;
        }
      }
    }
    eq(crossCnt, 0, '统一规划的所有线之间严格零交叉');
    let leOneBend = 0;
    nonNullW.forEach(function (w) { if (w.bends <= 1) leOneBend++; });
    must(leOneBend >= nonNullW.length * 0.65, '绝大多数线拐角数 ≤1（减少一切不必要弯曲）：' + leOneBend + '/' + nonNullW.length);
    nonNullW.forEach(function (w) {
      if (w.bends === 0) must(!w.d.includes('Q '), '0 拐角直线保持纯直不加圆角弯：' + w.d);
      else must(w.d.includes('Q '), '有拐角处带圆角弧线装饰 Q 过渡：' + w.d);
    });
    /* 端点在边框上 */
    let borderOkCnt = 0;
    wOut.forEach(function (w, wi) {
      if (!w) return;
      const rq = wReqs[wi];
      const p0 = w.points[0], pn = w.points[w.points.length - 1];
      const onBox = function (p, b) {
        return ((Math.abs(p[0] - b[0]) < 0.05 || Math.abs(p[0] - b[2]) < 0.05) && p[1] >= b[1] - 0.05 && p[1] <= b[3] + 0.05) ||
               ((Math.abs(p[1] - b[1]) < 0.05 || Math.abs(p[1] - b[3]) < 0.05) && p[0] >= b[0] - 0.05 && p[0] <= b[2] + 0.05);
      };
      if (onBox(p0, rq.fromBox) && (!rq.toBox || onBox(pn, rq.toBox))) borderOkCnt++;
    });
    eq(borderOkCnt, nonNullW.length, '带归属框的连线端点精确落在边框任意位置而非卡片中心');
  });

  /* 方案 A「地铁并行走廊」用户选定上线（2026-12-29）：纯函数契约 + 实时球线预算，非 T 编号块不影响 T-编号表与 sha256 基线 */
  await ta('方案 A 地铁并行走廊：关系线批量世界坐标布线严格正交、端点贴源/目标边框、0 穿卡与圆角 Q（纯函数）', async () => {
    const { planMetroBatch } = await import('../src/paper-metro-wires.js');
    const cardBoxes = [
      [60, 30, 250, 180], [300, 40, 490, 190], [70, 240, 260, 400], [310, 230, 500, 410],
    ];
    const reqs = [
      { id: 'rel:a', kind: 'rel', fromBox: cardBoxes[0], toBox: cardBoxes[3] },
      { id: 'rel:b', kind: 'rel', fromBox: cardBoxes[2], toBox: cardBoxes[1] },
      { id: 'rel:c', kind: 'rel', fromBox: cardBoxes[3], toBox: cardBoxes[0] },
      { id: 'rel:d', kind: 'rel', fromBox: cardBoxes[1], toBox: cardBoxes[2] },
    ];
    const map = planMetroBatch(reqs, cardBoxes, {});
    eq(map.size, reqs.length, '方案 A 关系线批量规划 4 条全出，不丢线');
    const onBox = (pt, b) => (
      (Math.abs(pt[0] - b[0]) < 0.05 || Math.abs(pt[0] - b[2]) < 0.05) && pt[1] >= b[1] - 0.05 && pt[1] <= b[3] + 0.05
    ) || (
      (Math.abs(pt[1] - b[1]) < 0.05 || Math.abs(pt[1] - b[3]) < 0.05) && pt[0] >= b[0] - 0.05 && pt[0] <= b[2] + 0.05
    );
    const segHitsBox = (x1, y1, x2, y2, b) => {
      let t0 = 0, t1 = 1;
      const dx = x2 - x1, dy = y2 - y1;
      const pp = [-dx, dx, -dy, dy], qq = [x1 - b[0], b[2] - x1, y1 - b[1], b[3] - y1];
      for (let k = 0; k < 4; k++) {
        if (Math.abs(pp[k]) < 1e-12) { if (qq[k] < 0) return false; }
        else {
          const r = qq[k] / pp[k];
          if (pp[k] < 0) { if (r > t1) return false; if (r > t0) t0 = r; }
          else { if (r < t0) return false; if (r < t1) t1 = r; }
        }
      }
      return t0 <= t1;
    };
    for (const rq of reqs) {
      const w = map.get(rq.id);
      must(w && w.d && w.points && w.points.length >= 2, '关系线 ' + rq.id + ' 有非空 d 与折线点');
      const p0 = w.points[0], pn = w.points[w.points.length - 1];
      must(onBox(p0, rq.fromBox), rq.id + ' 起点精确落在起点卡边框而非中心：' + JSON.stringify(p0));
      must(onBox(pn, rq.toBox), rq.id + ' 终点精确落在目标卡边框而非中心：' + JSON.stringify(pn));
      /* 控制折线严格横平竖直（方案 A 地铁几何），圆角在渲染 d 中用 Q 表达 */
      for (let i = 0; i < w.points.length - 1; i++) {
        const dx = Math.abs(w.points[i + 1][0] - w.points[i][0]);
        const dy = Math.abs(w.points[i + 1][1] - w.points[i][1]);
        must(dx < 1e-4 || dy < 1e-4, rq.id + ' 控制折线段严格正交，不出现斜尾巴：' + JSON.stringify([w.points[i], w.points[i + 1]]));
      }
      /* dense 采样段连续相交检查：任何线段不得进入任一卡片内缩 2px 内部 */
      const dense = w.dense || [];
      let hits = 0;
      for (const cb of cardBoxes) {
        const inner = [cb[0] + 2, cb[1] + 2, cb[2] - 2, cb[3] - 2];
        for (let i = 0; i < dense.length - 1; i++) {
          if (segHitsBox(dense[i][0], dense[i][1], dense[i + 1][0], dense[i + 1][1], inner)) hits++;
        }
      }
      eq(hits, 0, rq.id + ' 实际绘制路径（含圆角与拱桥）0 穿卡');
    }
  });

  await ta('方案 A 地铁并行走廊：编号球实时批量路由连续滚动 40 帧满出线、0 穿卡且双端贴边框；生产图层与样式接线', async () => {
    const { routeMetroBallLinks } = await import('../src/paper-metro-wires.js');
    const fsMod = await import('node:fs');
    const cardBoxesW = [[80, 20, 330, 230], [80, 270, 330, 490], [360, 270, 610, 490], [360, 20, 610, 230]];
    const zoom = 0.9, ox = 500, oy = 40;
    const toS = (b) => [b[0] * zoom + ox, b[1] * zoom + oy, b[2] * zoom + ox, b[3] * zoom + oy];
    const baseBalls = [toS([18, 60, 48, 86]), toS([18, 300, 48, 326]), toS([18, 420, 48, 446])];
    const targetIdx = [2, 0, 1];
    const cardsScr = cardBoxesW.map(b => toS(b));
    for (let f = 0; f < 40; f++) {
      const items = baseBalls.map((b, i) => {
        const yShift = Math.sin(f * 0.4 + i) * 35;
        return { noteId: 'n' + i, ballBox: [b[0], b[1] + yShift, b[2], b[3] + yShift], cardBox: cardsScr[targetIdx[i]], color: '#3B8C66' };
      });
      const routes = routeMetroBallLinks(items, cardBoxesW, { originX: ox, originY: oy, zoom }, {});
      eq(routes.length, items.length, '第 ' + f + ' 帧编号球连线满出线 ' + routes.length + '/' + items.length);
      const onBox = (pt, b) => {
        const px = Array.isArray(pt) ? pt[0] : pt.x, py = Array.isArray(pt) ? pt[1] : pt.y;
        return ((Math.abs(px - b[0]) < 1.5 || Math.abs(px - b[2]) < 1.5) && py >= b[1] - 1.5 && py <= b[3] + 1.5) ||
          ((Math.abs(py - b[1]) < 1.5 || Math.abs(py - b[3]) < 1.5) && px >= b[0] - 1.5 && px <= b[2] + 1.5);
      };
      for (let i = 0; i < routes.length; i++) {
        const r = routes[i];
        must(r.d && r.d.startsWith('M'), '球线有有效 SVG d');
        must(onBox(r.fromPt, r.fromBall || items[i].ballBox) || onBox(r.fromPt, items.find(x => x.noteId === r.noteId).ballBox), '球线起点在对应球边框');
        must(onBox(r.toPt, items.find(x => x.noteId === r.noteId).cardBox), '球线终点在对应目标卡边框');
        for (const cb of cardsScr) {
          const inner = [cb[0] + 2, cb[1] + 2, cb[2] - 2, cb[3] - 2];
          for (let k = 0; k < r.dense.length - 1; k++) {
            let t0 = 0, t1 = 1;
            const x1 = r.dense[k][0], y1 = r.dense[k][1], x2 = r.dense[k + 1][0], y2 = r.dense[k + 1][1];
            const dx = x2 - x1, dy = y2 - y1;
            const pp = [-dx, dx, -dy, dy], qq = [x1 - inner[0], inner[2] - x1, y1 - inner[1], inner[3] - y1];
            let ok = true;
            for (let q = 0; q < 4; q++) {
              if (Math.abs(pp[q]) < 1e-12) { if (qq[q] < 0) { ok = false; break; } }
              else {
                const rr = qq[q] / pp[q];
                if (pp[q] < 0) { if (rr > t1) { ok = false; break; } if (rr > t0) t0 = rr; }
                else { if (rr < t0) { ok = false; break; } if (rr < t1) t1 = rr; }
              }
            }
            must(!(ok && t0 <= t1), '球线 dense 采样线段 0 穿卡');
          }
        }
      }
    }
    /* 生产接线与视觉图层契约 */
    const libSrc = fsMod.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    const schCss = fsMod.readFileSync(new URL('../src/paper-note-scholarly.css', import.meta.url), 'utf8');
    must(libSrc.includes('planMetroBatch(') && libSrc.includes('routeMetroBallLinks('), 'paper-library 接入方案 A 关系线与球线路由器');
    must(libSrc.includes('id="plrLinksCasing"') && libSrc.includes('id="plrLinksPorts"'), '画布新增关系线底层线壳与上层车站环 SVG');
    must(schCss.includes('方案 A「地铁并行走廊」连线视觉') && schCss.includes('marker-end: none !important') && /plr-link-label\s*\{[^}]*border-radius:\s*999px/.test(schCss), '方案 A 样式：隐藏大三角箭头、车站环层叠与骑线胶囊站牌样式生效');
    must(/#plrLinksCasing[^{]*\{[^}]*transition-property:\s*none\s*!important/.test(schCss) || /\.plr-links-casing\s*\{[^}]*transition-property:\s*none\s*!important/.test(schCss), '线壳层禁用 CSS transition 保证平移同帧跟随');
  });

  await ta('画布拖动编号块防抖闪契约：setAnchors 差量保留 DOM、SSE 布局回声不触发笔记/卡片全量重建、隐藏球不重置 top=0（源码契约）', async () => {
    const fsMod = await import('node:fs');
    const readSrc = (rel) => fsMod.readFileSync(new URL(rel, import.meta.url), 'utf8');
    const pdfSrc = readSrc('../src/pdf-reader.js');
    const readerSrc = readSrc('../src/reader-page.js');
    const libSrc = readSrc('../src/paper-library.js');
    must(pdfSrc.includes('prev.sig === geo.sig && domCount === prev.count') && pdfSrc.includes('anchorGeoByPage[pageNo] = pageAnchorGeoSig(pageNo)'),
      'pdf-reader setAnchors 带几何签名缓存与 DOM 数量校验的差量分支，仅几何变化才全量重建角标');
    must(readerSrc.includes('if (String(el.className || \'\') !== nextStr) el.className = nextStr;'),
      'reader-page toggleClass 仅在类名变化时写 className，避免冗余 class 属性抖动');
    must(readerSrc.includes("tp !== 'layout-changed' && tp !== 'links-changed'") || readerSrc.includes("tp !== 'links-changed'"),
      '/reader SSE onChange 忽略纯 layout-changed / links-changed 事件，不重拉笔记重建角标');
    must(libSrc.includes('if (sameNotes && !forceRender)') && libSrc.includes('isPureLayoutOrLinksPayload(payload)') && libSrc.includes('if (mk.visible && bEl.style)'),
      '画布 applyRemoteNotes 跳过同内容全量重建、忽略拖动期布局回声、隐藏球不写 topPx=0');
    must(libSrc.includes('if (canvasDragging && on) return false;'), '跨窗画布拖动期间抑制路过 hover-anchor 广播');
  });

  await ta('方案 A 侧栏优先走线契约：卡片被画布左边缘裁掉时编号球连线先沿侧栏走到空白处再进画布接真实边框，不穿卡不出界，无合法路径宁可不画', async () => {
    const { routeMetroBallLinks } = await import('../src/paper-metro-wires.js');
    const zoom = 1, ox = 0, oy = 0;
    const cv = [56, 41, 900, 820];            /* 画布可视区（body 局部）：左侧 0~56 为侧栏列 */
    const cardsW = [
      [-138, -104, 126, 242],                /* 卡1：左侧与上方被画布裁掉（真实矩形伸到负坐标） */
      [-138, 304, 126, 691],                 /* 卡2：左侧被裁，挡在球3与卡3之间 */
      [244, 304, 570, 691],                  /* 卡3：右列 */
      [244, -104, 570, 262],                 /* 卡4 */
    ];
    const balls = [[4, 118, 52, 143], [4, 388, 52, 413], [4, 612, 52, 637]];
    const targets = [0, 1, 2];
    const items = balls.map((b, i) => ({ noteId: 'n' + i, ballBox: b, cardBox: cardsW[targets[i]], color: '#3B8C66' }));
    const routes = routeMetroBallLinks(items, cardsW, { originX: ox, originY: oy, zoom }, { canvasRect: cv });
    eq(routes.length, items.length, '侧栏边界场景三条球线全部画出');
    const onRealBorderVisible = (pt, full) => {
      const onBorder = (Math.abs(pt.x - full[0]) < 0.05 || Math.abs(pt.x - full[2]) < 0.05) && pt.y >= full[1] - 0.05 && pt.y <= full[3] + 0.05 ||
        (Math.abs(pt.y - full[1]) < 0.05 || Math.abs(pt.y - full[3]) < 0.05) && pt.x >= full[0] - 0.05 && pt.x <= full[2] + 0.05;
      const clippedEdge = (Math.abs(pt.x - cv[0]) < 0.05 && full[0] < cv[0]) || (Math.abs(pt.y - cv[1]) < 0.05 && full[1] < cv[1]);
      return onBorder && !clippedEdge && pt.x >= cv[0] && pt.x <= cv[2] && pt.y >= cv[1] && pt.y <= cv[3];
    };
    const segHits = (x1, y1, x2, y2, b) => {
      let t0 = 0, t1 = 1; const dx = x2 - x1, dy = y2 - y1;
      const pp = [-dx, dx, -dy, dy], qq = [x1 - b[0], b[2] - x1, y1 - b[1], b[3] - y1];
      for (let k = 0; k < 4; k++) {
        if (Math.abs(pp[k]) < 1e-12) { if (qq[k] < 0) return false; }
        else { const r = qq[k] / pp[k]; if (pp[k] < 0) { if (r > t1) return false; if (r > t0) t0 = r; } else { if (r < t0) return false; if (r < t1) t1 = r; } }
      }
      return t0 <= t1;
    };
    routes.forEach((r, idx) => {
      const full = cardsW[targets[idx]];
      const onBall = (Math.abs(r.fromPt.x - balls[idx][2]) < 0.05 || Math.abs(r.fromPt.x - balls[idx][0]) < 0.05 || Math.abs(r.fromPt.y - balls[idx][1]) < 0.05 || Math.abs(r.fromPt.y - balls[idx][3]) < 0.05);
      must(onBall, '球' + idx + ' 起点在编号球边框');
      must(onRealBorderVisible(r.toPt, full), '球' + idx + ' 终点在目标卡「真实边框」且画布可见范围内，不在被裁掉的边上');
      /* 每条 dense 线段：不进入任何卡片的「可见部分」内部（裁剪到画布后内缩 2px） */
      for (const cw of cardsW) {
        const vis = [Math.max(cw[0], cv[0]) + 2, Math.max(cw[1], cv[1]) + 2, Math.min(cw[2], cv[2]) - 2, Math.min(cw[3], cv[3]) - 2];
        if (vis[2] - vis[0] < 2 || vis[3] - vis[1] < 2) continue;
        for (let i = 0; i < r.dense.length - 1; i++) {
          must(!segHits(r.dense[i][0], r.dense[i][1], r.dense[i + 1][0], r.dense[i + 1][1], vis), '球' + idx + ' 连线不穿过任何卡片可见部分');
        }
      }
      /* 全程不出界：所有点都在「画布可视区 ∪ 侧栏列」内 */
      for (const pt of r.dense) {
        must(pt[0] >= 0 && pt[0] <= cv[2] && pt[1] >= cv[1] && pt[1] <= cv[3], '球' + idx + ' 连线不出画布/侧栏范围：' + JSON.stringify(pt));
      }
    });
    /* 球1（目标卡1 被裁）与球3（被卡2 挡住）必须先沿侧栏竖直走到卡片上/下方空白处再横向进画布：
       首段在侧栏列（x ≤ cv[0]）内竖直延伸至少 20px，且存在一段在 x ≤ cv[0] 的竖直段长 ≥ 20 */
    [0, 2].forEach((idx) => {
      const r = routes[idx];
      let railVertical = 0;
      for (let i = 0; i < r.points.length - 1; i++) {
        const a = r.points[i], b = r.points[i + 1];
        if (Math.max(a[0], b[0]) <= cv[0] + 0.01 && Math.abs(a[0] - b[0]) < 0.01) railVertical = Math.max(railVertical, Math.abs(a[1] - b[1]));
      }
      must(railVertical >= 20, '球' + idx + ' 先沿侧栏竖直走线（≥20px）再到空白处，实得 ' + railVertical.toFixed(1));
    });
    /* 不存在任何不穿卡路径时宁可不画：编号球完全落在某张可见卡片内部（内嵌模式下卡片被拖到侧栏底下） */
    const itemsBad = [{ noteId: 'bad', ballBox: [100, 100, 130, 124], cardBox: [60, 60, 400, 300], color: '#3B8C66' }];
    const routesBad = routeMetroBallLinks(itemsBad, [[60, 60, 400, 300]], { originX: 0, originY: 0, zoom: 1 }, { canvasRect: cv });
    eq(routesBad.length, 0, '球落在目标卡内部且无任何不穿卡路径时不画线（绝不横穿卡片）');
  });

  await ta('外壳菜单统一模型契约：竖屏弹层定位夹取与上翻、跨树任务搜索过滤、缩放百分比基准、小地图反算', async () => {
    const { computeMenuPosition, searchWorldTasks, zoomStepRadius, zoomPctOf, minimapPointToWorld } = await import('../src/shell-menu-model.js');
    const p1 = computeMenuPosition({ left: 12, top: 50, right: 170, bottom: 86 }, { width: 284, height: 260 }, { width: 390, height: 844 }, { align: 'left' });
    eq(p1.placement, 'bottom');
    must(p1.left === 12 && p1.top === 92, '竖屏下方锚定正常：' + JSON.stringify(p1));
    const pWide = computeMenuPosition({ left: 100, top: 10, right: 160, bottom: 46 }, { width: 500, height: 200 }, { width: 390, height: 844 }, { align: 'left' });
    must(pWide.left === 8, '超宽弹层夹取在竖屏左 8px 内：' + JSON.stringify(pWide));
    const pFlip = computeMenuPosition({ left: 300, top: 780, right: 500, bottom: 816 }, { width: 252, height: 220 }, { width: 540, height: 840 }, { align: 'right' });
    eq(pFlip.placement, 'top', '底部空间不足自动翻到按钮上方');
    must(pFlip.top >= 8 && pFlip.left >= 8 && pFlip.left + 252 <= 540 - 8, '上翻后仍在视口内：' + JSON.stringify(pFlip));

    const root = { id: 1, title: 'Alpha 论文', pct: 0.5, children: [
      { id: 2, title: 'Beta 探针实验', H: 3, children: [{ id: 3, title: 'Gamma 子任务', abandoned: true, children: [] }] },
      { id: 4, title: '已删除节点', deleted: true, children: [] },
    ] };
    const r1 = searchWorldTasks([root], 'beta', 10);
    eq(r1.length, 1); eq(r1[0].node.id, 2); eqj(r1[0].trail, ['Alpha 论文']);
    eq(searchWorldTasks([root], 'Gamma', 10).length, 0, '放弃分支节点不出现在搜索建议');
    eq(searchWorldTasks([root], '已删除', 10).length, 0, '软删节点不出现在搜索建议');
    eqj(searchWorldTasks([root], '', 10).map((x) => x.node.id), [1, 2], '空查询给顶层与一级未删分支快捷入口');
    eq(searchWorldTasks([root], 'a', 1).length, 1, 'limit 生效');

    must(Math.abs(zoomStepRadius(1900, -1) - 1900 / 1.2) < 1e-6, '拉近半径除以 1.2');
    eq(zoomStepRadius(100, -1), 150); eq(zoomStepRadius(5000, 1), 3600);
    eq(zoomPctOf(2376, 2376), 100, '以当前视口 home 距离为基准回正显示 100%');
    eq(zoomPctOf(1188, 2376), 200, '拉近一倍显示 200%');

    const wPx = 85 * (104 / 170), zPx = 88 * (104 / 170);
    const c = minimapPointToWorld(wPx, zPx, 104, 104);
    must(Math.abs(c.x) < 0.2 && Math.abs(c.z) < 0.2, '小地图中心对应世界原点：' + JSON.stringify(c));
    const far = minimapPointToWorld(104, 0, 104, 104);
    must(Math.hypot(far.x, far.z) <= 560.5, '小地图外圈点击钳在半径 560 内：' + JSON.stringify(far));
  });

  await ta('外壳菜单静态契约：样式顺序与受保护基线、6 个 data-nav 顺序、CSP 脚本与 CHROME 精确键', async () => {
    const fs = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const idx = fs.readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');
    const chromeCss = fs.readFileSync(fileURLToPath(new URL('../src/chrome.css', import.meta.url)), 'utf8');
    const routerSrc = fs.readFileSync(fileURLToPath(new URL('../src/router.js', import.meta.url)), 'utf8');
    const uiSrc = fs.readFileSync(fileURLToPath(new URL('../src/ui.js', import.meta.url)), 'utf8');
    must(idx.indexOf('href="src/shell-menus.css"') > idx.indexOf('src/chrome.css') && idx.indexOf('href="src/shell-menus.css"') > idx.indexOf('src/paper-note-scholarly.css'), 'shell-menus.css 最后引入');
    const navs = [...idx.matchAll(/<button\b[^>]*data-nav="([^"]+)"/g)].map((m) => m[1]);
    eqj(navs, ['world', 'plan', 'month', 'week', 'today', 'library']);
    must(!idx.includes('打开画布') && !idx.includes('cdn.') && !idx.includes('reader-page.js'), 'index.html 无受禁字样');
    const scripts = [...idx.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)];
    eq(scripts.filter((m) => !/\bsrc=/.test(m[1]) && m[2].trim()).length, 1, '仍仅 importmap 一段内联脚本');
    eqj(scripts.filter((m) => /\bsrc=/.test(m[1])).map((m) => /src="([^"]+)"/.exec(m[1])[1]), ['src/boot-guard.js', 'vendor/three.min.js', 'src/main.js']);
    must(chromeCss.includes('#dock.show{display:flex}'), 'chrome.css 保留 #dock.show{display:flex} 精确字面');
    const parts = chromeCss.split('@media (max-width:760px)');
    eq(parts.length, 2, 'chrome.css 仍恰好一处 @media (max-width:760px)');
    must(!/#brandNav\{[^}]*opacity\s*:\s*0/.test(parts[0]), '媒体查询前 #brandNav 不藏死');
    must(/#quotaPanel\s*\{([^}]*)\}/.exec(chromeCss)[1].includes('box-sizing:border-box'), '#quotaPanel box-sizing 保留');
    for (const id of ['toolToggle', 'dock', 'hintBar']) {
      must(idx.includes('id="' + id + '"'), 'HTML 含 #' + id);
      must(routerSrc.includes(id + ':['), 'CHROME 保留 ' + id + ':[');
    }
    must(uiSrc.includes("'focus:set-node'") && !uiSrc.includes('setFocus(byId('), '面包屑点击改走 store 事件（不再裸调未导入的 setFocus）');
  });

  await ta('外壳菜单状态机契约：弹层互斥含额度联动、Esc 捕获消费阻断 escStep、模态让位、跨页与确认框', async () => {
    const { initShellMenus, openConfirmDialog } = await import('../src/shell-menus.js');
    const { store } = await import('../src/store.js');
    const { state } = await import('../src/state.js');
    const prevView = state.view;

    function makeStub(id, tag) {
      const classes = new Set();
      const ls = Object.create(null), attrs = Object.create(null);
      const el = {
        id: id || '', tagName: (tag || 'DIV').toUpperCase(), nodeType: 1,
        style: {}, parentNode: null, _kids: [], _attrs: attrs, _w: 160, _h: 40, _l: 10, _t: 10,
        textContent: '', innerHTML: '', title: '', value: '', type: '',
        classList: {
          add(c) { classes.add(c); }, remove(c) { classes.delete(c); },
          contains(c) { return classes.has(c); },
          toggle(c, force) { const on = force === undefined ? !classes.has(c) : !!force; if (on) classes.add(c); else classes.delete(c); return on; },
        },
        matches(sel) { if (sel === 'button') return el.tagName === 'BUTTON'; if (sel.startsWith('.')) return classes.has(sel.slice(1)); return false; },
        contains(t) { let c = t; while (c) { if (c === el) return true; c = c.parentNode; } return false; },
        appendChild(c) { c.parentNode = el; el._kids.push(c); return c; },
        removeChild(c) { el._kids = el._kids.filter((x) => x !== c); if (c.parentNode === el) c.parentNode = null; return c; },
        setAttribute(k, v) { attrs[k] = String(v); }, getAttribute(k) { return k in attrs ? attrs[k] : null; },
        querySelector(sel) { return el._qs && el._qs[sel] ? el._qs[sel] : null; },
        querySelectorAll(sel) { return el._qsa && el._qsa[sel] ? el._qsa[sel] : []; },
        getBoundingClientRect() {
          if (tag === 'BUTTON' && el._anchor !== false) {
            const l = el._l, t = el._t, w = el._w, h = el._h;
            return { left: l, top: t, width: w, height: h, right: l + w, bottom: t + h };
          }
          const l = parseFloat(el.style.left) || 0, t = parseFloat(el.style.top) || 0, w = el._w, h = el._h;
          return { left: l, top: t, width: w, height: h, right: l + w, bottom: t + h };
        },
        addEventListener(type, fn, cap) { (ls[type] || (ls[type] = [])).push({ fn, cap: !!cap }); },
        removeEventListener(type, fn, cap) { if (ls[type]) ls[type] = ls[type].filter((x) => !(x.fn === fn && x.cap === !!cap)); },
        dispatchEvent(ev) { fire(el, ev.type, ev); return true; },
        focus() { el._ownerDoc.activeElement = el; },
        click() { fire(el, 'click', { target: el, stopPropagation() {}, preventDefault() {} }); if (typeof el.onclick === 'function') el.onclick({ target: el, stopPropagation() {}, preventDefault() {} }); },
      };
      return el;
    }

    function fire(target, type, ev) {
      if (!ev) ev = { target };
      if (!ev.target) ev.target = target;
      const arr = (target._ls && target._ls[type] ? target._ls[type].slice() : []);
      for (const item of arr) {
        if (item.cap) item.fn(ev);
        if (ev.immediateStopped || ev.stoppedNow) return;
      }
      for (const item of arr) {
        if (!item.cap) item.fn(ev);
        if (ev.immediateStopped || ev.stoppedNow) return;
      }
    }
    function makeDocWin(ids) {
      const byId = new Map(), ls = Object.create(null), wls = Object.create(null);
      const doc = {
        _byId: byId, _ls: ls, _modalOpen: false, activeElement: null, nodeType: 9,
        getElementById(id) { return byId.get(id) || null; },
        querySelector(sel) { return (doc._modalOpen && sel && sel.indexOf('.plb-overlay') >= 0) ? doc._modalEl : null; },
        querySelectorAll() { return []; },
        createElement(tag) { const e = makeStub('', tag); e._ownerDoc = doc; e._ls = Object.create(null); e.addEventListener = function (type, fn, cap) { (e._ls[type] || (e._ls[type] = [])).push({ fn, cap: !!cap }); }; e.removeEventListener = function (type, fn, cap) { if (e._ls[type]) e._ls[type] = e._ls[type].filter((x) => !(x.fn === fn && x.cap === !!cap)); }; return e; },
        addEventListener(type, fn, cap) { (ls[type] || (ls[type] = [])).push({ fn, cap: !!cap }); },
        removeEventListener(type, fn, cap) { if (ls[type]) ls[type] = ls[type].filter((x) => !(x.fn === fn && x.cap === !!cap)); },
      };
      const body = makeStub('body', 'BODY');
      body.parentNode = null;
      doc.body = body;
      for (const [id, tag, cls] of ids) {
        const el = makeStub(id, tag);
        el._ownerDoc = doc;
        if (cls) for (const c of cls) el.classList.add(c);
        byId.set(id, el);
      }
      for (const el of byId.values()) {
        el._ls = Object.create(null);
        el.addEventListener = function (type, fn, cap) { (el._ls[type] || (el._ls[type] = [])).push({ fn, cap: !!cap }); };
        el.removeEventListener = function (type, fn, cap) { if (el._ls[type]) el._ls[type] = el._ls[type].filter((x) => !(x.fn === fn && x.cap === !!cap)); };
      }
      body.appendChild = function (c) { c.parentNode = body; body._kids.push(c); return c; };
      body.removeChild = function (c) { body._kids = body._kids.filter((x) => x !== c); if (c.parentNode === body) c.parentNode = null; return c; };
      const win = {
        innerWidth: 540, innerHeight: 1080, _ls: wls,
        addEventListener(type, fn, cap) { (wls[type] || (wls[type] = [])).push({ fn, cap: !!cap }); },
        removeEventListener(type, fn, cap) { if (wls[type]) wls[type] = wls[type].filter((x) => !(x.fn === fn && x.cap === !!cap)); },
        dispatchEvent(ev) { fireWin(ev.type, ev); return true; },
      };
      function fireWin(type, ev) {
        const arr = (wls[type] || []).slice();
        for (const item of arr) { if (item.cap) item.fn(ev); if (ev.immediateStopped || ev.stoppedNow) return; }
        for (const item of arr) { if (!item.cap) item.fn(ev); if (ev.immediateStopped || ev.stoppedNow) return; }
      }
      doc._fireDoc = (type, ev) => fire({ _ls: ls }, type, ev);
      win._fireKey = (ev) => fireWin('keydown', ev);
      return { doc, win };
    }

    const defs = [
      ['dock', 'DIV', ['panel']], ['toolToggle', 'BUTTON'], ['treeSel', 'DIV'], ['treeSelBtn', 'BUTTON'],
      ['obPanel', 'DIV'], ['outlineD', 'DIV'], ['obToggle', 'BUTTON'], ['obFilter', 'INPUT'], ['obHead', 'DIV'],
      ['obTitle', 'DIV'], ['obBody', 'DIV'], ['obFoot', 'DIV'],
      ['helpPop', 'DIV'], ['hintBtn', 'BUTTON'], ['worldSearchPop', 'DIV'], ['worldSearchToggle', 'BUTTON'],
      ['worldSearchClose', 'BUTTON'], ['worldSearchInput', 'INPUT'], ['worldSearchList', 'DIV'],
      ['quotaToggle', 'BUTTON'], ['quotaPanel', 'DIV'], ['minimap', 'CANVAS'], ['btnHome', 'BUTTON'],
      ['camZoomIn', 'BUTTON'], ['camZoomOut', 'BUTTON'], ['camZoomPct', 'BUTTON'],
      ['brandCap', 'DIV'], ['shellTools', 'DIV'], ['worldContextBar', 'DIV'], ['worldSceneBtns', 'DIV'],
    ];
    const { doc, win } = makeDocWin(defs);
    /* 模拟真实布局：面板以非 BUTTON 或显式锚点矩形计算 */
    doc.getElementById('toolToggle')._l = 450; doc.getElementById('toolToggle')._t = 14; doc.getElementById('toolToggle')._w = 32; doc.getElementById('toolToggle')._h = 32;
    doc.getElementById('quotaToggle')._l = 490; doc.getElementById('quotaToggle')._t = 14; doc.getElementById('quotaToggle')._w = 32; doc.getElementById('quotaToggle')._h = 32;
    doc.getElementById('dock')._w = 252;
    doc.getElementById('treeSelBtn')._l = 10; doc.getElementById('treeSelBtn')._t = 58; doc.getElementById('treeSelBtn')._w = 160; doc.getElementById('treeSelBtn')._h = 34;
    doc.getElementById('obToggle')._l = 60; doc.getElementById('obToggle')._t = 98; doc.getElementById('obToggle')._w = 30; doc.getElementById('obToggle')._h = 28;
    doc.getElementById('worldSearchToggle')._l = 20; doc.getElementById('worldSearchToggle')._t = 98; doc.getElementById('worldSearchToggle')._w = 30; doc.getElementById('worldSearchToggle')._h = 28;
    doc.getElementById('worldSceneBtns')._l = 14; doc.getElementById('worldSceneBtns')._t = 98; doc.getElementById('worldSceneBtns')._w = 160; doc.getElementById('worldSceneBtns')._h = 36;
    /* 面板 getBoundingClientRect 走 position:fixed 的 style.left/top 分支 */
    for (const pid of ['dock', 'treeSel', 'obPanel', 'helpPop', 'worldSearchPop', 'quotaPanel']) doc.getElementById(pid).tagName = 'DIV';

    const nameSpan = makeStub('', 'SPAN'), pctSpan = makeStub('', 'SPAN');
    doc.getElementById('treeSelBtn')._qs = { '.tsb-name': nameSpan, '.tsb-pct': pctSpan };
    nameSpan._ownerDoc = doc; pctSpan._ownerDoc = doc;

    const qpBtn = doc.getElementById('quotaToggle'), qp = doc.getElementById('quotaPanel');
    const quotaCtl = {
      state: { open: false }, closeCount: 0,
      close() { quotaCtl.state.open = false; quotaCtl.closeCount++; qp.classList.remove('show'); qpBtn.classList.remove('on'); qpBtn.setAttribute('aria-expanded', 'false'); },
    };
    /* 先于管理器绑定模拟 quota-panel.js 自身的 toggle 监听 */
    qpBtn.addEventListener('click', () => {
      if (quotaCtl.state.open) quotaCtl.close();
      else { quotaCtl.state.open = true; qp.classList.add('show'); qpBtn.classList.add('on'); qpBtn.setAttribute('aria-expanded', 'true'); }
    });

    let bubbleEsc = 0;
    let ctl = null;
    const prevActiveTree = state.mode;
    try {
      state.view = 'world';
      ctl = initShellMenus({
        doc, win, quotaCtl,
        getActiveTree: () => null,
        getZoomRadius: () => 1900,
        getHomeRadius: () => 2376,
        refreshOutline: () => {},
      });
      /* 模拟 interact.js 的 window 冒泡 Esc（若无捕获阶段拦截，它会触发 escStep 重置镜头） */
      win.addEventListener('keydown', () => { bubbleEsc++; }, false);

      doc.getElementById('toolToggle').click();
      eq(doc.getElementById('dock').classList.contains('show'), true, '点工具按钮打开 dock');
      eq(doc.getElementById('toolToggle').getAttribute('aria-expanded'), 'true');
      const dkL = parseFloat(doc.getElementById('dock').style.left);
      must(dkL >= 8 && dkL + 252 <= 540 - 8, 'dock 定位夹取在竖屏内且右对齐工具钮：left=' + dkL);

      /* 开额度 → 关掉 dock（互斥）；再开树选择 → 调 quotaCtl.close 关掉额度 */
      qpBtn.click();
      eq(quotaCtl.state.open, true, '额度面板打开');
      eq(doc.getElementById('dock').classList.contains('show'), false, '开额度自动关掉工具菜单');
      doc.getElementById('treeSelBtn').click();
      eq(quotaCtl.state.open, false, '开其它弹层经 quotaCtl.close 关掉额度');
      eq(doc.getElementById('treeSel').classList.contains('show'), true, '树选择下拉打开');

      /* Esc 被 window 捕获阶段消费：菜单关掉且不再触发冒泡 escStep 计数 */
      const evEsc1 = { key: 'Escape', preventDefault() {}, stopImmediatePropagation() { this.immediateStopped = true; } };
      win._fireKey(evEsc1);
      eq(doc.getElementById('treeSel').classList.contains('show'), false, 'Esc 关闭树选择');
      eq(doc.getElementById('treeSelBtn').getAttribute('aria-expanded'), 'false');
      eq(evEsc1.immediateStopped, true, 'Esc 在捕获阶段被消费');
      eq(bubbleEsc, 0, 'Esc 未冒泡到 interact.js（不会触发镜头 escStep）');
      win._fireKey({ key: 'Escape', preventDefault() {}, stopImmediatePropagation() { this.immediateStopped = true; } });
      eq(bubbleEsc, 1, '无弹层打开时 Esc 才放行给逐层退出');

      /* 模态打开时菜单管理器不抢 Esc */
      ctl.openMenu('tools');
      doc._modalOpen = true; doc._modalEl = { tagName: 'DIV' };
      const evModal = { key: 'Escape', preventDefault() {}, stopImmediatePropagation() { this.immediateStopped = true; } };
      win._fireKey(evModal);
      eq(doc.getElementById('dock').classList.contains('show'), true, '模态打开时菜单管理器不代关弹层');
      must(!evModal.immediateStopped, '模态打开时 Esc 事件留给模态处理');
      doc._modalOpen = false;
      ctl.closeAll();

      /* 帮助浮层走 .show：模拟 applyChrome 在非世界页写 display 状态，切页 view:shown 后同步无残留 */
      doc.getElementById('hintBtn').click();
      eq(doc.getElementById('helpPop').classList.contains('show'), true, '帮助打开');
      doc.getElementById('helpPop').style.display = 'none'; /* applyChrome 切到非世界页 */
      store.emit('view:shown', 'plan');
      eq(doc.getElementById('helpPop').classList.contains('show'), false, 'view:shown 收起帮助弹层');
      eq(doc.getElementById('hintBtn').classList.contains('on'), false, '帮助收起后按钮 .on 同步清掉');
      doc.getElementById('helpPop').style.display = '';

      /* 相机坞按钮回调与确认框单次回调 */
      let zDir = 0, zReset = 0;
      ctl.destroy(); ctl = null;
      ctl = initShellMenus({ doc, win, quotaCtl, zoomStep: (dir) => { zDir = dir; }, resetPose: () => { zReset++; }, getZoomRadius: () => 2376, getHomeRadius: () => 2376 });
      doc.getElementById('camZoomIn').click(); eq(zDir, -1);
      doc.getElementById('camZoomOut').click(); eq(zDir, 1);
      doc.getElementById('camZoomPct').click(); eq(zReset, 1);
      eq(doc.getElementById('camZoomPct').textContent, '100%', '当前半径=home 距离时百分比为 100%');

      let okCount = 0;
      openConfirmDialog({ doc, title: '确认导入', body: '覆盖测试', onOk: () => { okCount++; } });
      must(doc.body._kids.length === 1, '确认框挂载到 body');
      const mask = doc.body._kids[0], card = mask._kids[0], btns = card._kids[2];
      btns._kids[1].onclick();
      eq(okCount, 1, '点确认回调一次');
      eq(doc.body._kids.length, 0, '确认后确认框移除');
      openConfirmDialog({ doc, title: '确认导入', body: '取消测试', onOk: () => { okCount++; } });
      const evCEsc = { key: 'Escape', preventDefault() {}, stopPropagation() { this.stoppedNow = true; } };
      fire({ _ls: doc._ls }, 'keydown', evCEsc);
      eq(okCount, 1, 'Esc 取消不触发确认回调');
      eq(evCEsc.__lxpHandled, true, '确认框 Esc 打上 __lxpHandled 标记');
    } finally {
      if (ctl) ctl.destroy();
      state.view = prevView;
      state.mode = prevActiveTree;
    }
  });

  await ta('笔记画布内嵌订阅额度契约：顶栏右上角挂载槽、复用同一额度环与面板层级、关闭画布自动还原', async () => {
    const fs = await import('node:fs');
    const { fileURLToPath } = await import('node:url');
    const plSrc = fs.readFileSync(fileURLToPath(new URL('../src/paper-library.js', import.meta.url)), 'utf8');
    const css = fs.readFileSync(fileURLToPath(new URL('../src/shell-menus.css', import.meta.url)), 'utf8');
    const scholCss = fs.readFileSync(fileURLToPath(new URL('../src/paper-note-scholarly.css', import.meta.url)), 'utf8');
    must(plSrc.includes('class="plr-head-main"') && plSrc.includes('class="plr-head-side"') && plSrc.includes('id="plrQuotaSlot"'), '笔记画布顶栏含左右分组与额度槽');
    must(plSrc.indexOf('id="plrQuotaSlot"') < plSrc.indexOf('id="plrClose"'), '额度槽位于画布关闭按钮之前（右上角）');
    must(/body\.plr-quota-mode\s+#quotaPanel\s*\{[^}]*z-index:\s*215/.test(css), '额度面板层级挂在 body.plr-quota-mode 上（防 setOpenDom 重写 className 抹掉）');
    must(/#quotaPanel\s*\{[^}]*max-height:\s*min\(560px,\s*62vh\)/.test(css), '额度面板限高内滚避免低窗口溢出屏幕');
    must(/\.plr-overlay \.plr-head button\s*\{[^}]*height:\s*28px\s*!important/.test(scholCss), '原有画布顶栏 28px 按钮契约保留');

    const { initShellMenus } = await import('../src/shell-menus.js');
    const observers = [];
    function mkEl(id, tag) {
      const cs = new Set(), ls = Object.create(null), at = Object.create(null);
      const el = {
        id: id || '', tagName: (tag || 'DIV').toUpperCase(), nodeType: 1, parentNode: null, _kids: [], style: {},
        textContent: '', innerHTML: '', _l: 10, _t: 14, _w: 160, _h: 36,
        classList: { add(c) { cs.add(c); }, remove(c) { cs.delete(c); }, contains(c) { return cs.has(c); }, toggle(c, f) { const on = f === undefined ? !cs.has(c) : !!f; if (on) cs.add(c); else cs.delete(c); return on; } },
        appendChild(c) { if (c.parentNode && c.parentNode !== el && c.parentNode._kids) c.parentNode._kids = c.parentNode._kids.filter((x) => x !== c); c.parentNode = el; if (!el._kids.includes(c)) el._kids.push(c); return c; },
        removeChild(c) { el._kids = el._kids.filter((x) => x !== c); if (c.parentNode === el) c.parentNode = null; return c; },
        setAttribute(k, v) { at[k] = String(v); }, getAttribute(k) { return k in at ? at[k] : null; },
        matches(sel) { return sel === 'button' && el.tagName === 'BUTTON'; },
        contains(t) { let c = t; while (c) { if (c === el) return true; c = c.parentNode; } return false; },
        querySelector() { return null; }, querySelectorAll() { return []; },
        getBoundingClientRect() { const l = el.tagName === 'BUTTON' ? el._l : (parseFloat(el.style.left) || 0), t = el.tagName === 'BUTTON' ? el._t : (parseFloat(el.style.top) || 0); return { left: l, top: t, width: el._w, height: el._h, right: l + el._w, bottom: t + el._h }; },
        addEventListener(type, fn, cap) { (ls[type] || (ls[type] = [])).push({ fn, cap: !!cap }); },
        removeEventListener(type, fn) { if (ls[type]) ls[type] = ls[type].filter((x) => x.fn !== fn); },
        dispatchEvent() { return true; }, focus() {},
      };
      return el;
    }
    const byIdMap = new Map();
    for (const id of ['quotaToggle', 'quotaPanel', 'shellTools']) byIdMap.set(id, mkEl(id, id === 'quotaToggle' ? 'BUTTON' : 'DIV'));
    const quotaToggle = byIdMap.get('quotaToggle'), shellTools = byIdMap.get('shellTools'), qp = byIdMap.get('quotaPanel');
    qp._w = 320; qp._h = 400;
    shellTools.appendChild(quotaToggle);
    const stateObj = { slot: null };
    const bodyEl = mkEl('body', 'BODY');
    const doc = {
      body: bodyEl, activeElement: null,
      getElementById(id) { return byIdMap.get(id) || null; },
      querySelector(sel) { if (sel === '#plrQuotaSlot') return stateObj.slot; return null; },
      querySelectorAll() { return []; },
      createElement(tag) { return mkEl('', tag); },
      addEventListener() {}, removeEventListener() {},
    };
    class FakeMO {
      constructor(fn) { this.fn = fn; this.disconnected = false; observers.push(this); }
      observe() {}
      disconnect() { this.disconnected = true; }
    }
    const win = {
      innerWidth: 1280, innerHeight: 720, MutationObserver: FakeMO,
      addEventListener() {}, removeEventListener() {}, dispatchEvent() { return true; },
    };
    const quotaCtl = {
      state: { open: false }, closeCount: 0,
      close() { quotaCtl.state.open = false; quotaCtl.closeCount++; qp.classList.remove('show'); },
    };
    let ctl = null;
    try {
      ctl = initShellMenus({ doc, win, quotaCtl });
      eq(observers.length, 1, '即使文献按钮缺席也注册了画布/文献浮层观察器');
      eq(quotaToggle.parentNode, shellTools, '默认额度环在主顶壳 #shellTools 中');
      eq(bodyEl.classList.contains('plr-quota-mode'), false);

      const slot1 = mkEl('plrQuotaSlot', 'SPAN');
      stateObj.slot = slot1;
      observers[0].fn([]);
      eq(quotaToggle.parentNode, slot1, '笔记画布打开后额度环搬入画布顶栏 #plrQuotaSlot');
      eq(shellTools._kids.includes(quotaToggle), false, '原顶壳不残留重复引用');
      eq(bodyEl.classList.contains('plr-quota-mode'), true, 'body 加上画布额度层级标记类');

      /* 模拟画布浮层连同内部槽位从 document 移除（getElementById 找不到 detach 树上的额度环） */
      quotaCtl.state.open = true;
      qp.classList.add('show');
      stateObj.slot = null;
      byIdMap.delete('quotaToggle');
      observers[0].fn([]);
      eq(quotaToggle.parentNode, shellTools, '画布关闭后经缓存引用把额度环搬回 #shellTools');
      eq(bodyEl.classList.contains('plr-quota-mode'), false, 'body 层级标记类移除');
      eq(quotaCtl.state.open, false, '卸载画布时若额度开着先调 quotaCtl.close 收起');

      /* 第二次打开画布（验证反复开关后仍能正确挂载） */
      byIdMap.set('quotaToggle', quotaToggle);
      const slot2 = mkEl('plrQuotaSlot', 'SPAN');
      stateObj.slot = slot2;
      observers[0].fn([]);
      eq(quotaToggle.parentNode, slot2, '第二次打开画布同样挂载成功');
    } finally {
      if (ctl) ctl.destroy();
    }
    must(observers.every((o) => o.disconnected), 'destroy 后断开 MutationObserver 不泄漏');
  });

  /* ===== 非 T 回归（2026-12-30 画布性能优化）：SSE 同内容回声不重建编号块 DOM，滚动/手势/视图变化每帧只画一次线 ===== */
  await ta('画布性能回归：同内容 SSE 回声不重建编号块，滚动/手势/视图变化去重布线（非 T 回归）', async () => {
    const libSrc = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    const arnM = /function applyRemoteNotes\(notes, forceRender\) \{[\s\S]*?\n\}/.exec(libSrc);
    must(!!arnM, '应能截取 applyRemoteNotes 函数体');
    const iGuard = arnM[0].indexOf('if (sameNotes && !forceRender)');
    const iRender = arnM[0].indexOf('renderBalls()');
    must(iGuard > 0 && iRender > iGuard, 'applyRemoteNotes 同内容早退必须在 renderBalls 之前：' + iGuard + '/' + iRender);
    must(arnM[0].includes('if (!stickyEditing()) return;'), '同内容早退只在非编辑态生效，编辑草稿分支保留');
    const aceM = /function applyCanvasEventsData\(d, payload\) \{[\s\S]*?\n\}/.exec(libSrc);
    must(!!aceM, '应能截取 applyCanvasEventsData 函数体');
    const afterApply = aceM[0].split('applyRemoteNotes(notes, layoutNotesChanged);')[1] || '';
    must(afterApply.length > 0 && afterApply.indexOf('updateBallsActive(') < 0,
      'applyCanvasEventsData 不再在 applyRemoteNotes 之后重复调用 updateBallsActive');
    must(libSrc.includes('function updateBallsActive(opts)') && libSrc.includes('skipBallLinks') &&
      libSrc.includes('updateBallsActive({ skipBallLinks: true })'),
      'updateBallsActive 支持 skipBallLinks，onViewChange 跳过同步球线重画');
    const scrollFnM = /var onPdfNativeScroll = function \(\) \{[\s\S]*?\n      \};/.exec(libSrc);
    must(!!scrollFnM && scrollFnM[0].indexOf("typeof requestAnimationFrame !== 'function'") > 0 &&
      scrollFnM[0].includes('startWireFollowLoop(150)'), 'PDF 原生滚动仅续期跟随循环（无 rAF 环境才同步兜底）');

    function fireEl(el, type, ev) {
      const a = el && el._listeners && el._listeners.get(type);
      must(!!a && a.length > 0, '缺少事件监听：' + type);
      a.slice().forEach((fn) => fn(ev || {}));
    }
    function mkSummary(paperId, id, body) {
      return {
        schema: 'paper-note/1', id: id, paper: paperId, pdfId: null, type: 'paper-summary',
        anchor: null, tags: [], contextTaskId: null,
        createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z', deletedAt: null,
        body: body, contentHash: 'sha256:test-' + id,
      };
    }
    function baseLayout(paperId, notes) {
      return {
        schema: 'paper-layout/1', paper: paperId, canvas: { x: 0, y: 0, zoom: 1 },
        notes: notes || { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T0',
      };
    }
    function makeRafQueue() {
      let rafSeq = 0;
      const q = new Map();
      return {
        requestAnimationFrame(fn) { const id = ++rafSeq; q.set(id, fn); return id; },
        cancelAnimationFrame(id) { q.delete(id); },
        pump() {
          const entries = Array.from(q.entries());
          q.clear();
          let ran = 0;
          for (const [, fn] of entries) { ran++; try { fn(); } catch (_) {} }
          return ran;
        },
      };
    }
    let perfSeq = 0;
    async function openPerfFixture(b, o) {
      const paper = o.paper;
      let curNotes = o.notes || [];
      let curLayout = o.layout;
      const fetchCalls = { paperGet: 0, layoutGet: 0 };
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/' + paper.id && method === 'GET') {
          fetchCalls.paperGet++;
          return Promise.resolve(mkRes({
            paper: paper, notes: curNotes, layout: curLayout,
            links: [], linksUpdatedAt: 'T_links', danglingLinkIds: [],
            layoutCorrupt: false, linksCorrupt: false,
          }));
        }
        if (url === '/api/paper-library/papers/' + paper.id + '/layout' && method === 'GET') {
          fetchCalls.layoutGet++;
          return Promise.resolve(mkRes({ layout: curLayout, corrupt: false }));
        }
        if (/\/layout$/.test(url) && method === 'PUT') {
          const body = JSON.parse(init.body || '{}');
          curLayout = Object.assign({}, curLayout, {
            canvas: body.canvas || curLayout.canvas,
            notes: body.notes || curLayout.notes,
            updatedAt: 'T_put' + (++perfSeq),
          });
          return Promise.resolve(mkRes({ layout: curLayout }));
        }
        if (/\/notes$/.test(url) && method === 'GET') return Promise.resolve(mkRes({ notes: curNotes }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?slice12-perf=' + (++canvasImportSeq));
      mod.openReader(paper.id, null, o.openOpts || {});
      let el = null;
      for (let i = 0; i < 200 && !el; i++) {
        await tick();
        el = (b.dom.body._children || []).find(c => c.className === 'plr-overlay');
        if (el && el.querySelector('#plrTitle').textContent !== paper.title) el = null;
      }
      must(!!el, '性能回归画布浮层未加载');
      await drain(8);
      return { mod: mod, el: el, fetchCalls: fetchCalls, setNotes(n) { curNotes = n; }, setLayout(l) { curLayout = l; } };
    }
    function countBodyRenderCalls(el) {
      const state = { calls: 0 };
      const body = el.querySelector('#plrBody');
      body.getBoundingClientRect = function () {
        state.calls++;
        return { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 };
      };
      return state;
    }
    function countBallWrites(el) {
      const state = { writes: 0, rectCalls: 0 };
      const box = el.querySelector('#plrBalls');
      let html = box._html || '';
      Object.defineProperty(box, 'innerHTML', {
        configurable: true,
        get() { return html; },
        set(v) { state.writes++; html = String(v); },
      });
      box.getBoundingClientRect = function () {
        state.rectCalls++;
        return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
      };
      return state;
    }

    /* ① SSE 同内容回声：不重建编号块 DOM、不触发跟随线重算；笔记内容或布局展开状态变化时仍重建 */
    {
      const raf = makeRafQueue();
      await withFakeBrowser(async (b) => {
        const instances = [];
        function FakeES(url) {
          this.url = url; this.listeners = Object.create(null); this.closed = false;
          this.onopen = null; this.onerror = null; instances.push(this);
        }
        FakeES.prototype.addEventListener = function (type, fn) {
          (this.listeners[type] || (this.listeners[type] = [])).push(fn);
        };
        FakeES.prototype.emit = function (type, ev) {
          for (const fn of (this.listeners[type] || [])) fn(ev);
        };
        FakeES.prototype.close = function () { this.closed = true; };
        const pendingT = [];
        let tid = 0;
        const paper = makePaper('p_perf', 'Perf Paper');
        paper.pdfStatus = 'none'; paper.pdf = null;
        const n1 = mkSummary('p_perf', 'pn_1', 'body one');
        const n2 = mkSummary('p_perf', 'pn_2', 'body two');
        const fx = await openPerfFixture(b, {
          paper: paper, notes: [n1, n2],
          layout: baseLayout('p_perf', { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } }),
          openOpts: {
            EventSourceImpl: FakeES,
            setTimeoutImpl(fn, ms) { const id = ++tid; pendingT.push({ id: id, fn: fn, ms: ms }); return id; },
            clearTimeoutImpl(id) { const i = pendingT.findIndex(x => x.id === id); if (i >= 0) pendingT.splice(i, 1); },
            now: () => 1000,
            mergeMs: 150,
          },
        });
        try {
          eq(instances.length, 1, '画布按 paperId 建立一个 SSE 订阅');
          const inst = instances[0];
          /* 先排空打开时排队的初始 rAF（drawArrows），再开始计数 */
          raf.pump();
          const ballState = countBallWrites(fx.el);
          const bodyCalls = countBodyRenderCalls(fx.el);
          const flushMerge = () => {
            const m = pendingT.find(x => x.ms === 150);
            if (m) { pendingT.splice(pendingT.indexOf(m), 1); m.fn(); }
          };
          const rectBefore = ballState.rectCalls;
          const paperGetsBefore = fx.fetchCalls.paperGet;
          const layoutGetsBefore = fx.fetchCalls.layoutGet;
          inst.emit('change', { data: JSON.stringify({ v: 1, seq: 1, type: 'layout-changed', paperId: 'p_perf', actor: 'user', at: 'T1' }) });
          flushMerge();
          await drain(12);
          raf.pump();
          eq(fx.fetchCalls.layoutGet - layoutGetsBefore, 1, '纯布局回声改拉轻量 GET /papers/:id/layout');
          eq(fx.fetchCalls.paperGet - paperGetsBefore, 0, '纯布局回声不得再拉全量 GET /papers/:id');
          eq(ballState.writes, 0, '同内容布局回声不得重建 #plrBalls DOM');
          eq(ballState.rectCalls, rectBefore, '同内容布局回声不得触发 updateBallsActive/syncCanvasBallsLayout');
          eq(bodyCalls.calls, 0, '同内容布局回声不得重算实时跟随线');
          /* 笔记内容变化（非纯布局事件）：仍走全量 GET 并正常重建编号块 */
          fx.setNotes([n1, n2, mkSummary('p_perf', 'pn_3', 'body three')]);
          const paperGetsBeforeNote = fx.fetchCalls.paperGet;
          const layoutGetsBeforeNote = fx.fetchCalls.layoutGet;
          inst.emit('change', { data: JSON.stringify({ v: 1, seq: 2, type: 'note-created', paperId: 'p_perf', noteId: 'pn_3', actor: 'zcode', at: 'T2' }) });
          flushMerge();
          await drain(12);
          raf.pump();
          eq(fx.fetchCalls.paperGet - paperGetsBeforeNote, 1, '非纯事件仍走全量 GET /papers/:id');
          eq(fx.fetchCalls.layoutGet - layoutGetsBeforeNote, 0, '非纯事件不得改走 /layout');
          must(ballState.writes >= 1, '笔记内容变化应重建编号块 DOM');
          must(/pn_3/.test(fx.el.querySelector('#plrBalls').innerHTML), '新笔记应出现在重建后的编号块 HTML');
          /* 布局展开状态变化（forceRender 路径）：笔记内容未变也重建 */
          const writesBefore = ballState.writes;
          const paperGetsBeforeLayout = fx.fetchCalls.paperGet;
          const layoutGetsBeforeLayout = fx.fetchCalls.layoutGet;
          fx.setLayout({
            schema: 'paper-layout/1', paper: 'p_perf', canvas: { x: 0, y: 0, zoom: 1 },
            notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: false } }, updatedAt: 'T9',
          });
          inst.emit('change', { data: JSON.stringify({ v: 1, seq: 3, type: 'layout-changed', paperId: 'p_perf', actor: 'user', at: 'T9' }) });
          flushMerge();
          await drain(12);
          raf.pump();
          eq(fx.fetchCalls.layoutGet - layoutGetsBeforeLayout, 1, '远端布局变化仍走 /layout 轻量端点');
          eq(fx.fetchCalls.paperGet - paperGetsBeforeLayout, 0, '远端布局变化不得拉全量论文');
          eq(ballState.writes - writesBefore, 1, '布局 notes 展开状态变化（forceRender）仍重建编号块一次');
          /* resync 仍走全量 GET /papers/:id */
          const paperGetsBeforeResync = fx.fetchCalls.paperGet;
          inst.emit('resync', { data: '' });
          await drain(12);
          raf.pump();
          eq(fx.fetchCalls.paperGet - paperGetsBeforeResync, 1, 'resync 仍走全量 GET /papers/:id');
        } finally {
          try { await fx.mod.closeReader(); } catch (_) {}
          await drain(4);
        }
      }, { requestAnimationFrame: raf.requestAnimationFrame, cancelAnimationFrame: raf.cancelAnimationFrame });
    }

    /* ② PDF 原生滚动：scroll 回调不再同步布线，只续期跟随 rAF；连续滚动共用同一帧，每帧只重算 1 次跟随线 */
    {
      const raf = makeRafQueue();
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_perf_scroll', 'Perf Scroll');
        paper.pdfStatus = 'none'; paper.pdf = null;
        const fx = await openPerfFixture(b, {
          paper: paper, notes: [mkSummary('p_perf_scroll', 'pn_1', 'scroll body')],
          layout: baseLayout('p_perf_scroll'),
        });
        try {
          raf.pump();
          const bodyCalls = countBodyRenderCalls(fx.el);
          const pdfHost = fx.el.querySelector('#plrPdf');
          fireEl(pdfHost, 'scroll', {});
          eq(bodyCalls.calls, 0, 'scroll 事件回调不得同步重算跟随线');
          raf.pump();
          eq(bodyCalls.calls, 1, '跟随 rAF 首帧只重算 1 次跟随线');
          const before2 = bodyCalls.calls;
          fireEl(pdfHost, 'scroll', {});
          fireEl(pdfHost, 'scroll', {});
          eq(bodyCalls.calls - before2, 0, '连续 scroll 仍不同步重算');
          raf.pump();
          eq(bodyCalls.calls - before2, 1, '连续 scroll 共用一帧，只重算 1 次跟随线');
        } finally {
          try { await fx.mod.closeReader(); } catch (_) {}
          await drain(4);
        }
      }, { requestAnimationFrame: raf.requestAnimationFrame, cancelAnimationFrame: raf.cancelAnimationFrame });
    }

    /* ③ 画布平移/缩放手势（gestureOnly）：wheel 不再同步布线，同一帧多次 wheel 合并为 1 次跟随线重算 */
    {
      const raf = makeRafQueue();
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_perf_gesture', 'Perf Gesture');
        paper.pdfStatus = 'none'; paper.pdf = null;
        const fx = await openPerfFixture(b, {
          paper: paper, notes: [mkSummary('p_perf_gesture', 'pn_1', 'gesture body')],
          layout: baseLayout('p_perf_gesture'),
        });
        try {
          raf.pump();
          const bodyCalls = countBodyRenderCalls(fx.el);
          const canvasEl = fx.el.querySelector('#plrCanvas');
          canvasEl.getBoundingClientRect = function () {
            return { left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 };
          };
          const wheel = (dx, dy) => fireEl(canvasEl, 'wheel', {
            ctrlKey: false, metaKey: false, deltaX: dx, deltaY: dy,
            clientX: 100, clientY: 100, target: canvasEl, preventDefault() {},
          });
          wheel(24, 48);
          eq(bodyCalls.calls, 0, 'wheel 平移回调不得同步重算跟随线');
          raf.pump();
          eq(bodyCalls.calls, 1, 'wheel 平移下一帧只重算 1 次跟随线');
          const before2 = bodyCalls.calls;
          wheel(10, 10);
          wheel(10, 10);
          eq(bodyCalls.calls - before2, 0, '连续 wheel 均不同步重算');
          raf.pump();
          eq(bodyCalls.calls - before2, 1, '同一帧内多次 wheel 合并为 1 次跟随线重算');
        } finally {
          try { await fx.mod.closeReader(); } catch (_) {}
          await drain(4);
        }
      }, { requestAnimationFrame: raf.requestAnimationFrame, cancelAnimationFrame: raf.cancelAnimationFrame });
    }

    /* ④ PDF 视图变化（onViewChange）：不再同步 updateBallsActive()+renderLiveFollowWires()，由跟随循环下一帧补画一次 */
    {
      const raf = makeRafQueue();
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_perf_view', 'Perf View');
        paper.pdfStatus = 'ready';
        paper.pdf = { id: 'sha256:' + 'a'.repeat(64), filename: 'demo.pdf', size: 1234, pages: 3 };
        const fx = await openPerfFixture(b, {
          paper: paper, notes: [mkSummary('p_perf_view', 'pn_1', 'view body')],
          layout: baseLayout('p_perf_view'),
        });
        try {
          const bodyCalls = countBodyRenderCalls(fx.el);
          /* 初始队列含 openReader 的 scheduleDrawArrows 与 pdf-reader 降级 updateView（其 rAF 回调触发 onViewChange）：
             修复后本轮只有 drawArrows 的 1 次跟随线重算，onViewChange 同步链 0 次 */
          raf.pump();
          eq(bodyCalls.calls, 1, 'onViewChange 本轮只保留初始 drawArrows 的 1 次跟随线重算（不同步重复布线）');
          const before2 = bodyCalls.calls;
          raf.pump();
          eq(bodyCalls.calls - before2, 1, 'onViewChange 交给跟随循环下一帧重算 1 次');
        } finally {
          try { await fx.mod.closeReader(); } catch (_) {}
          await drain(4);
        }
      }, { requestAnimationFrame: raf.requestAnimationFrame, cancelAnimationFrame: raf.cancelAnimationFrame });
    }
  });

  /* ===== 非 T 回归（2026-12-30 搜索索引性能优化）：watcher 标脏权威时 warm 查询跳过逐篇指纹 stat ===== */
  await ta('搜索索引回归：watcher 标脏权威时 warm 查询零指纹调用、markDirty 单篇只重建该篇、无 watcher 仍走快速指纹兜底（非 T 回归）', async () => {
    const { createSearchIndex } = await import('../paper-search-index.js');
    const papers = [
      { id: 'p_sidx-1', title: 'Index Alpha', authors: ['Ann'], year: 2020, venue: '', doi: '', abstract: '', tags: ['a'], updatedAt: '2026-01-01T00:00:00.000Z' },
      { id: 'p_sidx-2', title: 'Index Beta', authors: ['Bob'], year: 2021, venue: '', doi: '', abstract: '', tags: ['b'], updatedAt: '2026-01-02T00:00:00.000Z' },
    ];
    const paperById = new Map(papers.map((p) => [p.id, p]));
    const notesById = new Map([
      ['p_sidx-1', [{ id: 'pn_si1', body: 'ColdTokenOne' }]],
      ['p_sidx-2', [{ id: 'pn_si2', body: 'ColdTokenTwo' }]],
    ]);
    const quickByPaper = new Map(papers.map((p) => [p.id, 'q1']));
    const fullByPaper = new Map(papers.map((p) => [p.id, 'f1']));
    const calls = { quick: 0, full: 0, read: 0 };
    let dirtyAuthoritative = true;
    const idx = createSearchIndex({
      listActivePaperIds: () => [...paperById.keys()],
      readPaperEntry: (id) => {
        calls.read++;
        return { paper: paperById.get(id), notes: (notesById.get(id) || []).slice(), errors: [] };
      },
      quickFingerprintOf: (id) => { calls.quick++; return quickByPaper.get(id); },
      fingerprintOf: (id) => { calls.full++; return fullByPaper.get(id); },
      isDirtyAuthoritative: () => dirtyAuthoritative,
    });
    const hitIds = (q) => [...idx.match(q, 'all').keys()].sort();
    eqj(hitIds('ColdTokenOne'), ['p_sidx-1'], '冷建后应命中 p_sidx-1');
    eq(calls.read, 2, '冷建读取 2 篇');
    /* watcher 权威且无脏标记：warm 查询不调用 quick/full 指纹、不读盘 */
    let q0 = calls.quick, f0 = calls.full, r0 = calls.read;
    eqj(hitIds('ColdTokenTwo'), ['p_sidx-2'], 'warm 查询应命中 p_sidx-2');
    eq(calls.quick - q0, 0, 'warm 查询 quickFingerprintOf 调用 0 次');
    eq(calls.full - f0, 0, 'warm 查询 fingerprintOf 调用 0 次');
    eq(calls.read - r0, 0, 'warm 查询不重读论文');
    /* markDirty 单篇：只重建该篇（updated=1、完整指纹 1 次） */
    notesById.set('p_sidx-1', [{ id: 'pn_si1', body: 'RebuiltTokenOne' }]);
    fullByPaper.set('p_sidx-1', 'f2');
    quickByPaper.set('p_sidx-1', 'q2');
    idx.markDirty('p_sidx-1');
    q0 = calls.quick; f0 = calls.full; r0 = calls.read;
    const syncRes = idx.sync();
    eq(syncRes.updated, 1, 'markDirty 单篇后只重建 1 篇');
    eq(syncRes.removed, 0, '不得移除其它论文');
    eq(calls.full - f0, 1, 'forced 单篇只调用 1 次完整指纹');
    eq(calls.read - r0, 1, 'forced 单篇只读取 1 篇');
    eqj(hitIds('RebuiltTokenOne'), ['p_sidx-1'], '重建正文后应命中新词');
    eqj(hitIds('ColdTokenOne'), [], '重建后旧词不应命中');
    /* watcher 不可用（isDirtyAuthoritative=false）：仍走原 quick 指纹路径，零变化时跳过重建 */
    dirtyAuthoritative = false;
    q0 = calls.quick; f0 = calls.full; r0 = calls.read;
    eqj(hitIds('ColdTokenTwo'), ['p_sidx-2'], '无 watcher 时 quick 命中仍返回原索引');
    eq(calls.quick - q0, 2, '无 watcher 时每篇各调用 1 次 quickFingerprintOf');
    eq(calls.full - f0, 0, 'quick 指纹未变时不调用完整指纹');
    eq(calls.read - r0, 0, 'quick 指纹未变时不重读论文');
    /* 无 watcher 时外部改写：quick 与 full 指纹都变化 → 自动重建该篇 */
    notesById.set('p_sidx-2', [{ id: 'pn_si2', body: 'ExternalTokenTwo' }]);
    quickByPaper.set('p_sidx-2', 'q2x');
    fullByPaper.set('p_sidx-2', 'f2x');
    q0 = calls.quick; f0 = calls.full; r0 = calls.read;
    eqj(hitIds('ExternalTokenTwo'), ['p_sidx-2'], '无 watcher 时外部改写应经完整指纹发现并重建');
    eq(calls.full - f0, 1, '仅被改写论文调用 1 次完整指纹');
    eq(calls.read - r0, 1, '仅被改写论文重读 1 次');
    eqj(hitIds('ColdTokenTwo'), [], '外部改写后旧词不应命中');
  });

  /* ===== 非 T 回归（2026-12-30 UX 修复）：月度页拖卡守卫 ===== */
  await ta('月度页拖卡守卫回归：过期周先提示 R129 不写不弹成功、空叶提示、guardMut 失败不弹「已落周」（非 T 回归）', async () => {
    const mpSrc = fs.readFileSync(new URL('../src/monthpage.js', import.meta.url), 'utf8');
    const govImport = (mpSrc.match(/import\s*\{[^}]*\}\s*from\s*'\.\/governance\.js'/) || [''])[0];
    must(/\bperiodOpen\b/.test(govImport), 'monthpage 应从 governance 引入 periodOpen');
    const extractHandlerText = (prop) => {
      const at = mpSrc.indexOf(prop + ':function(');
      if (at < 0) return null;
      const fStart = at + prop.length + 1;
      const b = mpSrc.indexOf('{', fStart);
      let depth = 0;
      for (let j = b; j < mpSrc.length; j++) {
        const ch = mpSrc[j];
        if (ch === '{') depth++;
        else if (ch === '}') { depth--; if (depth === 0) return mpSrc.slice(fStart, j + 1); }
      }
      return null;
    };
    const dropFnText = extractHandlerText('onDrop');
    const listFnText = extractHandlerText('onDropList');
    must(!!dropFnText && !!listFnText, '未能从 monthpage.js 提取 onDrop / onDropList');
    function makeDropEnv(kind, o) {
      const log = { toasts: [], collect: 0, guard: 0, reassign: [], renders: 0 };
      const todayWeek = o.todayWeek || '2026-12-30';
      const periodOpenStub = (level, wk) => level === 'w' && String(wk) >= todayWeek;
      const govToast = (m) => { log.toasts.push(String(m == null ? '' : m)); };
      const collectWeekLeaves = () => { log.collect++; return (o.leaves || []).map(x => ({ id: x })); };
      const guardMut = (fn) => {
        log.guard++;
        if (o.guardOk === false) { log.toasts.push('ERR:guard'); return false; }
        fn();
        return true;
      };
      const reassignList = (list, level, wk) => {
        log.reassign.push({ list: list.slice(), level: level, wk: wk });
        return { moved: o.moved == null ? list.length : o.moved };
      };
      const weekLabel = (_mk, wk) => '周' + String(wk).slice(5);
      const renderMonthPage = () => { log.renders++; };
      const text = kind === 'list' ? listFnText : dropFnText;
      const fn = new Function('periodOpen', 'govToast', 'collectWeekLeaves', 'guardMut', 'reassignList',
        'weekLabel', 'renderMonthPage', 'mk', 'return (' + text + ');')(
        periodOpenStub, govToast, collectWeekLeaves, guardMut, reassignList, weekLabel, renderMonthPage, '2026-12');
      return { fn: fn, log: log };
    }
    /* 单卡：过期周先于空叶检查被拦截，零写、零重渲染、只弹 1 条 R129 警告 */
    const s1 = makeDropEnv('single', { leaves: [1] });
    s1.fn({ title: '卡A' }, { dataset: { wk: '2026-12-23' } });
    eq(s1.log.collect, 0, '过期周应在 collectWeekLeaves 之前拦截');
    eq(s1.log.guard, 0, '过期周不得调用 guardMut/reassignList');
    eq(s1.log.reassign.length, 0, '过期周零写');
    eq(s1.log.renders, 0, '过期周不重渲染月页');
    eq(s1.log.toasts.length, 1, '过期周只弹 1 条提示');
    must(/过期/.test(s1.log.toasts[0]) && /R129/.test(s1.log.toasts[0]), '过期周提示应含过期与 R129：' + s1.log.toasts[0]);
    must(!/已落周/.test(s1.log.toasts.join('|')), '过期周不得弹「已落周」：' + JSON.stringify(s1.log.toasts));
    /* 单卡：有效周但无可带排期叶 → 空叶提示、不弹成功 */
    const s2 = makeDropEnv('single', { leaves: [] });
    s2.fn({ title: '卡B' }, { dataset: { wk: '2026-12-30' } });
    eq(s2.log.collect, 1, '有效周应收集排期叶');
    eq(s2.log.guard, 0, '空叶不得调用 guardMut');
    eq(s2.log.renders, 0, '空叶不重渲染月页');
    eq(s2.log.toasts.length, 1, '空叶只弹 1 条提示');
    must(/没有可改到该周的排期叶/.test(s2.log.toasts[0]), '空叶提示文案不符：' + s2.log.toasts[0]);
    must(!/已落周/.test(s2.log.toasts.join('|')), '空叶不得弹「已落周」：' + JSON.stringify(s2.log.toasts));
    /* 单卡：规则拒绝（guardMut 返回 false）→ 不弹成功提示、不重渲染 */
    const s3 = makeDropEnv('single', { leaves: [1], guardOk: false });
    s3.fn({ title: '卡C' }, { dataset: { wk: '2026-12-30' } });
    eq(s3.log.guard, 1, '应调用 guardMut 1 次');
    eq(s3.log.reassign.length, 0, 'guardMut 拒绝时不执行 reassignList');
    eq(s3.log.renders, 0, 'guardMut 拒绝不重渲染月页');
    must(!s3.log.toasts.some(m => /已落周/.test(m)), 'guardMut 失败不得弹「已落周」：' + JSON.stringify(s3.log.toasts));
    /* 单卡：正常落周 → 仍弹带 moved 数的成功提示并重渲染 */
    const s4 = makeDropEnv('single', { leaves: [1, 2], moved: 2 });
    s4.fn({ title: '卡D' }, { dataset: { wk: '2026-12-30' } });
    eq(s4.log.reassign.length, 1, '正常落周应调 reassignList 1 次');
    eq(s4.log.reassign[0].level, 'w', 'reassignList 目标级别为周');
    eq(s4.log.reassign[0].wk, '2026-12-30', 'reassignList 目标周');
    eq(s4.log.renders, 1, '正常落周后重渲染月页');
    must(s4.log.toasts.some(m => /已落周/.test(m) && /共带动 2 项/.test(m)), '成功提示应含已落周与 moved 数：' + JSON.stringify(s4.log.toasts));
    /* 缺 wk 静默返回 */
    const s5 = makeDropEnv('single', { leaves: [1] });
    s5.fn({ title: '卡E' }, { dataset: {} });
    eq(s5.log.toasts.length, 0, '缺 wk 静默返回');
    eq(s5.log.guard, 0, '缺 wk 不调 guardMut');
    /* 批量 onDropList 同口径 */
    const l1 = makeDropEnv('list', { leaves: [1] });
    l1.fn([{}], { dataset: { wk: '2026-12-23' } });
    eq(l1.log.collect, 0, '批量过期周应在收集前拦截');
    eq(l1.log.guard, 0, '批量过期周不得调用 guardMut');
    must(l1.log.toasts.length === 1 && /R129/.test(l1.log.toasts[0]), '批量过期周提示 R129：' + JSON.stringify(l1.log.toasts));
    const l2 = makeDropEnv('list', { leaves: [] });
    l2.fn([{}, {}], { dataset: { wk: '2026-12-30' } });
    must(l2.log.toasts.length === 1 && /选中的卡没有需要改到这一周的排期叶/.test(l2.log.toasts[0]), '批量空叶保留既有文案：' + JSON.stringify(l2.log.toasts));
    const l3 = makeDropEnv('list', { leaves: [1], guardOk: false });
    l3.fn([{}], { dataset: { wk: '2026-12-30' } });
    eq(l3.log.guard, 1, '批量应调用 guardMut 1 次');
    eq(l3.log.renders, 0, '批量守卫拒绝不重渲染');
    must(!l3.log.toasts.some(m => /已落周/.test(m)), '批量 guardMut 失败不得弹「已落周」：' + JSON.stringify(l3.log.toasts));
    const l4 = makeDropEnv('list', { leaves: [1], moved: 1 });
    l4.fn([{}, {}], { dataset: { wk: '2026-12-30' } });
    eq(l4.log.reassign.length, 1, '批量正常落周应调 reassignList 1 次');
    eq(l4.log.renders, 1, '批量正常落周后重渲染');
    must(l4.log.toasts.some(m => /已落周/.test(m) && /2 张卡带动 1 项/.test(m)), '批量成功提示含卡数与 moved 数：' + JSON.stringify(l4.log.toasts));
  });

  /* ===== 非 T 回归（2026-12-30 UX 修复）：放大编辑 Esc 层级 ===== */
  await ta('放大编辑 Esc 层级回归：第一次 Esc 只关放大层保留草稿与编辑态，第二次 Esc 才进入丢弃确认（非 T 回归）', async () => {
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      let confirmCalls = 0;
      const recovery = { scheduleDraft() {}, writeDraft() {}, clearDraft() {} };
      const note = makeAnchoredNote('p_edesc', 'pn_edesc', 'original body', { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q' });
      const editor = createEditorController({
        api: async () => { throw new Error('unexpected api'); },
        recovery: recovery,
        getPaperId: () => 'p_edesc', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => { confirmCalls++; return true; },
        onNoteUpdated: () => {}, onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
      });
      const keyEvent = (key) => ({
        key: key, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false,
        defaultPrevented: false,
        preventDefault() { this.defaultPrevented = true; }, stopPropagation() {},
      });
      const card = b.doc.createElement('div');
      card.className = 'plr-sticky';
      const maskEl = () => b.dom.body._children.find(c => c.className === 'plr-editor-mask');
      try {
        editor.beginEdit('pn_edesc', card);
        const bodyEl = card.querySelector('.plr-sticky-body');
        const editorEl = bodyEl._children[0];
        const editTa = editorEl._children[0];
        must(editor.isEditing(), '应进入编辑态');
        editor.openExpanded();
        const mask = maskEl();
        must(!!mask, '放大模态未创建');
        const modal = mask._children[0];
        const expTa = modal._children.find(c => c.className === 'plr-editor-expanded-input');
        must(!!expTa, '放大模态缺 textarea');
        expTa.value = 'expanded draft body';
        const inputListeners = expTa._listeners.get('input') || [];
        must(inputListeners.length > 0, '放大 textarea 缺 input 监听');
        inputListeners.forEach(fn => fn({ target: expTa }));
        eq(editor.getDraft().body, 'expanded draft body', '输入后草稿同步');
        /* 第一次 Esc（经放大框 keydown 监听）：只关放大层，保留草稿与编辑态，不调 confirm */
        const kdListeners = expTa._listeners.get('keydown') || [];
        must(kdListeners.length > 0, '放大 textarea 缺 keydown 监听');
        const ev1 = keyEvent('Escape');
        kdListeners.forEach(fn => fn(ev1));
        eq(ev1.defaultPrevented, true, '第一次 Esc 应 preventDefault');
        eq(maskEl(), undefined, '第一次 Esc 应移除 .plr-editor-mask');
        eq(editor.isEditing(), true, '第一次 Esc 后仍保持编辑态');
        eq(editor.getDraft().body, 'expanded draft body', '第一次 Esc 后草稿保留');
        eq(editTa.value, 'expanded draft body', '第一次 Esc 后卡片 textarea 同步保留新正文');
        eq(confirmCalls, 0, '第一次 Esc 不得调用 confirmDiscard');
        /* 第二次 Esc：放大层已关，按既有「脏则确认丢弃」流程走 */
        const ev2 = keyEvent('Escape');
        eq(editor.onKeyDown(ev2), true, '第二次 Esc 应被消费');
        eq(confirmCalls, 1, '第二次 Esc 才进入 confirmDiscard');
        eq(editor.isEditing(), false, '确认丢弃后关闭编辑器');
        eq(maskEl(), undefined, '关闭后无残留放大层');
      } finally {
        editor.destroy();
      }
    });
  });

  /* ===== 非 T 回归（2026-12-30 架构修复）：/reader 论文元数据刷新与换 PDF 重挂 ===== */
  await ta('阅读器元数据刷新回归：pdf-changed/paper-changed 重拉 /papers/:id 并按新 PDF 重挂，note-created 不拉、resync 拉一次（非 T 回归）', async () => {
    await withFakeBrowser(async (b) => {
      const clock = makeControlledClock(1000);
      const root = b.doc.createElement('div');
      b.body.appendChild(root);
      const pdfA = { id: 'sha256:' + 'a'.repeat(64), filename: 'a.pdf', size: 1234, pages: 3 };
      const pdfB = { id: 'sha256:' + 'b'.repeat(64), filename: 'b.pdf', size: 2345, pages: 4 };
      let paper = makePaper('p_meta1', 'Reader Meta One');
      paper.pdfStatus = 'ready';
      paper.pdf = pdfA;
      const notes = [makeAnchoredNote('p_meta1', 'pn_m1', 'body m1', { page: 1, rects: [[0.1, 0.1, 0.3, 0.2]], quote: 'q m1' })];
      const calls = [];
      const counts = { paper: 0, notes: 0 };
      const posted = [];
      const postErrors = [];
      const fetchImpl = function (url, init) {
        const u = String(url);
        const method = String((init && init.method) || 'GET').toUpperCase();
        calls.push({ url: u, method: method });
        if (method === 'GET' && u === '/api/paper-library/papers/p_meta1') {
          counts.paper++;
          return Promise.resolve(mkRes({ paper: paper }));
        }
        if (method === 'GET' && /\/papers\/p_meta1\/notes$/.test(u)) {
          counts.notes++;
          return Promise.resolve(mkRes({ notes: notes }));
        }
        if (u === '/api/paper-library/context/selection') {
          let body = {};
          try { body = JSON.parse(init.body || '{}'); } catch (_) {}
          posted.push(body);
          const expectPdf = paper.pdf ? paper.pdf.id : null;
          if (body.pdfId !== expectPdf) {
            postErrors.push(body.pdfId);
            return Promise.resolve(mkRes({ error: 'pdf_mismatch', code: 'pdf_mismatch', message: 'PDF 已更换' }, 422));
          }
          return Promise.resolve(mkRes({ ok: true }));
        }
        if (u === '/api/paper-library/context/page') return Promise.resolve(mkRes({ ok: true }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const esInstances = [];
      function FakeES(url) {
        this.url = url;
        this.listeners = Object.create(null);
        this.closed = false;
        this.onopen = null;
        this.onerror = null;
        esInstances.push(this);
      }
      FakeES.prototype.addEventListener = function (type, fn) {
        (this.listeners[type] || (this.listeners[type] = [])).push(fn);
      };
      FakeES.prototype.emit = function (type, ev) {
        for (const fn of (this.listeners[type] || [])) fn(ev);
      };
      FakeES.prototype.close = function () { this.closed = true; };
      const pdfInstances = [];
      function pdfFactory(config) {
        const inst = { config: config, destroyed: 0 };
        pdfInstances.push(inst);
        return {
          setAnchors() {},
          goToAnchor() { return true; },
          goToPage() {},
          getVisibleAnchors() { return []; },
          clearSelection() {},
          destroy() { inst.destroyed++; },
        };
      }
      const ch = makeFakeChannel();
      const toasts = [];
      const ctl = readerPage.createReaderPageController({
        root: root, search: '?paper=p_meta1', win: b.win, doc: b.doc,
        fetchImpl: fetchImpl, channel: ch, pdfFactory: pdfFactory,
        EventSourceImpl: FakeES,
        toastFn: function (m, k) { toasts.push({ m: m, k: k }); },
        now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
      });
      try {
        await ctl.start();
        await drain(10);
        eq(ctl.getState().pageState, 'reading', '初始进入 reading');
        eq(pdfInstances.length, 1, '初始创建 1 个 pdfReader');
        eq(pdfInstances[0].config.url, '/api/paper-library/pdfs/' + encodeURIComponent(pdfA.id), '初始 pdfReader 指向 PDF A');
        eq(esInstances.length, 1, '建立 1 个 SSE 订阅');
        eq(findByClass(root, 'rdr-title')[0].textContent, 'Reader Meta One', '初始标题');
        const es = esInstances[0];
        /* 初始选区上报（pdfId=A） */
        pdfInstances[0].config.onSelection({ page: 1, rects: [[0.1, 0.1, 0.3, 0.2]], quote: 'sel A' });
        clock.advance(80);
        await drain(10);
        eq(posted.length, 1, '初始选区应上报 1 次');
        eq(posted[0].pdfId, pdfA.id, '初始选区快照 pdfId=A');
        eq(postErrors.length, 0, '初始上报无 422');
        /* 主窗口重锚：pdf-changed 推新论文元数据（PDF B + 新标题） */
        paper = Object.assign({}, paper, { title: 'Reader Meta Two', pdf: pdfB });
        const paperGetsBeforeChange = counts.paper;
        es.emit('change', { data: JSON.stringify({ v: 1, seq: 2, type: 'pdf-changed', paperId: 'p_meta1', actor: 'user', at: 'T2' }) });
        clock.advance(150);
        await drain(12);
        eq(counts.paper - paperGetsBeforeChange, 1, 'pdf-changed 应重拉 1 次 /papers/:id');
        eq(findByClass(root, 'rdr-title')[0].textContent, 'Reader Meta Two', '标题随论文元数据刷新');
        eq(pdfInstances.length, 2, '换 PDF 后应重建 pdfReader');
        eq(pdfInstances[0].destroyed, 1, '旧 pdfReader 应被 destroy');
        eq(pdfInstances[1].config.url, '/api/paper-library/pdfs/' + encodeURIComponent(pdfB.id), '新 pdfReader 指向 PDF B');
        eq(pdfInstances[1].destroyed, 0, '新 pdfReader 未被销毁');
        /* 换 PDF 后选区上报改用新 pdfId=B，不再 422 */
        pdfInstances[1].config.onSelection({ page: 1, rects: [[0.2, 0.2, 0.4, 0.3]], quote: 'sel B' });
        clock.advance(80);
        await drain(10);
        eq(posted.length, 2, '换 PDF 后选区应再上报 1 次');
        eq(posted[1].pdfId, pdfB.id, '换 PDF 后选区快照 pdfId=B');
        eq(postErrors.length, 0, '换 PDF 后选区上报不得再 422 pdf_mismatch');
        const askStatus = findByClass(root, 'rdr-ask-status')[0];
        must(askStatus && !/上下文未同步/.test(String(askStatus.textContent || '')), '换 PDF 后不应出现「上下文未同步」');
        /* note-created 只重拉笔记、不拉 /papers/:id、不重挂 pdfReader */
        const paperGetsBeforeNote = counts.paper;
        const pdfBeforeNote = pdfInstances.length;
        es.emit('change', { data: JSON.stringify({ v: 1, seq: 3, type: 'note-created', paperId: 'p_meta1', noteId: 'pn_new', actor: 'zcode', at: 'T3' }) });
        clock.advance(150);
        await drain(12);
        eq(counts.paper - paperGetsBeforeNote, 0, 'note-created 不得拉 /papers/:id');
        eq(pdfInstances.length, pdfBeforeNote, 'note-created 不得重挂 pdfReader');
        /* 旧形状无 events 的 paper-changed（仅标题变，同一 PDF）：拉元数据、更新标题、不重挂 */
        paper = Object.assign({}, paper, { title: 'Reader Meta Three' });
        const paperGetsBeforeOld = counts.paper;
        es.emit('change', { data: JSON.stringify({ v: 1, seq: 4, type: 'paper-changed', paperId: 'p_meta1', actor: 'user', at: 'T4' }) });
        clock.advance(150);
        await drain(12);
        eq(counts.paper - paperGetsBeforeOld, 1, '旧形状 paper-changed 应重拉 1 次 /papers/:id');
        eq(findByClass(root, 'rdr-title')[0].textContent, 'Reader Meta Three', '标题更新为 Reader Meta Three');
        eq(pdfInstances.length, pdfBeforeNote, '同一 PDF 的 paper-changed 不重挂 pdfReader');
        eq(pdfInstances[1].destroyed, 0, '同一 PDF 时新 pdfReader 保持存活');
        /* resync 并行重拉论文元数据与笔记（各 1 次） */
        const paperGetsBeforeResync = counts.paper;
        const notesGetsBeforeResync = counts.notes;
        es.emit('resync', { data: '' });
        await drain(12);
        eq(counts.paper - paperGetsBeforeResync, 1, 'resync 应重拉 1 次 /papers/:id');
        eq(counts.notes - notesGetsBeforeResync, 1, 'resync 应重拉 1 次 /notes');
        eq(pdfInstances.length, pdfBeforeNote, 'resync 同 PDF 不重挂 pdfReader');
        must(calls.every(c => c.method === 'GET' || c.url === '/api/paper-library/context/selection'),
          '阅读器非 GET 仅限 /context/selection：' + JSON.stringify(calls.filter(c => c.method !== 'GET' && c.url !== '/api/paper-library/context/selection')));
        /* 精选断言：重锚后没有重复拉 /papers/:id（只有 pdf-changed、旧形状 paper-changed、resync 三次） */
        eq(counts.paper, 4, '/papers/:id 总拉取次数应为 初始1 + pdf-changed1 + 旧形状1 + resync1');
      } finally {
        ctl.destroy();
        await drain(4);
      }
    });
  });

  /* ===== 非 T 回归（2026-12-30 画布 SSE links-changed 刷新）：纯 links-changed 只刷关系镜像（/links 1 次、/layout 0、/papers 0），新关系出现在 SVG；同批含 layout-changed 时两边各拉一次 ===== */
  await ta('画布 SSE links-changed 回归：只拉 /links 刷新关系镜像并使新关系出现在 SVG（非 T 回归）', async () => {
    function makeRafQueue() {
      let rafSeq = 0;
      const q = new Map();
      return {
        requestAnimationFrame(fn) { const id = ++rafSeq; q.set(id, fn); return id; },
        cancelAnimationFrame(id) { q.delete(id); },
        pump() {
          const entries = Array.from(q.entries());
          q.clear();
          let ran = 0;
          for (const [, fn] of entries) { ran++; try { fn(); } catch (_) {} }
          return ran;
        },
      };
    }
    function mkSummary(paperId, id, body) {
      return {
        schema: 'paper-note/1', id: id, paper: paperId, pdfId: null, type: 'paper-summary',
        anchor: null, tags: [], contextTaskId: null,
        createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z', deletedAt: null,
        body: body, contentHash: 'sha256:test-' + id,
      };
    }
    function baseLayout(paperId, notes) {
      return {
        schema: 'paper-layout/1', paper: paperId, canvas: { x: 0, y: 0, zoom: 1 },
        notes: notes || { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T0',
      };
    }
    async function openLinksFixture(b, o) {
      const paper = o.paper;
      let curNotes = o.notes || [];
      let curLayout = o.layout;
      let curLinks = o.links || [];
      const fetchCalls = { paperGet: 0, layoutGet: 0, linksGet: 0, notesGet: 0 };
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/' + paper.id && method === 'GET') {
          fetchCalls.paperGet++;
          return Promise.resolve(mkRes({
            paper: paper, notes: curNotes, layout: curLayout,
            links: curLinks, linksUpdatedAt: 'T_links', danglingLinkIds: [],
            layoutCorrupt: false, linksCorrupt: false,
          }));
        }
        if (url === '/api/paper-library/papers/' + paper.id + '/layout' && method === 'GET') {
          fetchCalls.layoutGet++;
          return Promise.resolve(mkRes({ layout: curLayout, corrupt: false }));
        }
        if (url === '/api/paper-library/papers/' + paper.id + '/links' && method === 'GET') {
          fetchCalls.linksGet++;
          return Promise.resolve(mkRes({ links: curLinks, updatedAt: 'T_links', dangling: [] }));
        }
        if (/\/notes$/.test(url) && method === 'GET') {
          fetchCalls.notesGet++;
          return Promise.resolve(mkRes({ notes: curNotes }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?slice12-links=' + (++canvasImportSeq));
      mod.openReader(paper.id, null, o.openOpts || {});
      let el = null;
      for (let i = 0; i < 200 && !el; i++) {
        await tick();
        el = (b.dom.body._children || []).find(c => c.className === 'plr-overlay');
        if (el && el.querySelector('#plrTitle').textContent !== paper.title) el = null;
      }
      must(!!el, 'links 刷新回归画布浮层未加载');
      await drain(8);
      return { mod: mod, el: el, fetchCalls: fetchCalls, setLinks(l) { curLinks = l; }, setLayout(l) { curLayout = l; } };
    }
    const raf = makeRafQueue();
    await withFakeBrowser(async (b) => {
      const instances = [];
      function FakeES(url) {
        this.url = url; this.listeners = Object.create(null); this.closed = false;
        this.onopen = null; this.onerror = null; instances.push(this);
      }
      FakeES.prototype.addEventListener = function (type, fn) {
        (this.listeners[type] || (this.listeners[type] = [])).push(fn);
      };
      FakeES.prototype.emit = function (type, ev) {
        for (const fn of (this.listeners[type] || [])) fn(ev);
      };
      FakeES.prototype.close = function () { this.closed = true; };
      const pendingT = [];
      let tid = 0;
      const paper = makePaper('p_links', 'Links SSE Paper');
      paper.pdfStatus = 'none'; paper.pdf = null;
      const n1 = mkSummary('p_links', 'pn_1', 'body one');
      const n2 = mkSummary('p_links', 'pn_2', 'body two');
      const fx = await openLinksFixture(b, {
        paper: paper, notes: [n1, n2], links: [],
        layout: baseLayout('p_links', {
          pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
        }),
        openOpts: {
          EventSourceImpl: FakeES,
          setTimeoutImpl(fn, ms) { const id = ++tid; pendingT.push({ id: id, fn: fn, ms: ms }); return id; },
          clearTimeoutImpl(id) { const i = pendingT.findIndex(x => x.id === id); if (i >= 0) pendingT.splice(i, 1); },
          now: () => 1000,
          mergeMs: 150,
        },
      });
      try {
        eq(instances.length, 1, '画布按 paperId 建立一个 SSE 订阅');
        const inst = instances[0];
        raf.pump();
        const linksSvg = fx.el.querySelector('#plrLinks');
        must(!/data-link-id="lnk_new"/.test(String(linksSvg.innerHTML || '')), '初始 SVG 不应含新关系');
        const flushMerge = () => {
          const m = pendingT.find(x => x.ms === 150);
          if (m) { pendingT.splice(pendingT.indexOf(m), 1); m.fn(); }
        };
        /* 纯 links-changed：GET /links 1 次，GET /layout 0 次、GET /papers/:id 0 次 */
        fx.setLinks([{ id: 'lnk_new', from: 'pn_1', to: 'pn_2', type: 'supports', label: '新关系', createdAt: 'T1', updatedAt: 'T1' }]);
        const before = { links: fx.fetchCalls.linksGet, layout: fx.fetchCalls.layoutGet, paper: fx.fetchCalls.paperGet };
        inst.emit('change', { data: JSON.stringify({ v: 1, seq: 1, type: 'links-changed', paperId: 'p_links', actor: 'user', at: 'T1' }) });
        flushMerge();
        await drain(14);
        eq(fx.fetchCalls.linksGet - before.links, 1, 'links-changed 应拉 1 次 GET /papers/:id/links');
        eq(fx.fetchCalls.layoutGet - before.layout, 0, '纯 links-changed 不得拉 GET /layout');
        eq(fx.fetchCalls.paperGet - before.paper, 0, '纯 links-changed 不得拉全量 GET /papers/:id');
        raf.pump();
        must(/data-link-id="lnk_new"/.test(String(linksSvg.innerHTML || '')), '新关系应出现在 #plrLinks SVG（不重开即见）：' + String(linksSvg.innerHTML || '').slice(0, 400));
        /* 同批含 layout-changed + links-changed（SSE 合并信封 events[]）：走 /layout 并附刷 /links，不拉全量 */
        fx.setLinks([
          { id: 'lnk_new', from: 'pn_1', to: 'pn_2', type: 'supports', label: '新关系', createdAt: 'T1', updatedAt: 'T1' },
          { id: 'lnk_two', from: 'pn_2', to: 'pn_1', type: 'cites', label: '第二条', createdAt: 'T2', updatedAt: 'T2' },
        ]);
        fx.setLayout({
          schema: 'paper-layout/1', paper: 'p_links', canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_2: { x: 10, y: 2, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T9',
        });
        const before2 = { links: fx.fetchCalls.linksGet, layout: fx.fetchCalls.layoutGet, paper: fx.fetchCalls.paperGet };
        inst.emit('change', { data: JSON.stringify({ v: 1, seq: 2, type: 'layout-changed', paperId: 'p_links', actor: 'user', at: 'T2' }) });
        inst.emit('change', { data: JSON.stringify({ v: 1, seq: 3, type: 'links-changed', paperId: 'p_links', actor: 'user', at: 'T3' }) });
        flushMerge();
        await drain(16);
        eq(fx.fetchCalls.layoutGet - before2.layout, 1, '同批含 layout-changed 仍走 /layout 1 次');
        eq(fx.fetchCalls.linksGet - before2.links, 1, '同批含 links-changed 应附刷 /links 1 次');
        eq(fx.fetchCalls.paperGet - before2.paper, 0, '同批纯布局+关系仍不得拉全量 /papers/:id');
        raf.pump();
        must(/data-link-id="lnk_two"/.test(String(linksSvg.innerHTML || '')), '同批刷新后第二条关系也出现在 SVG');
      } finally {
        try { await fx.mod.closeReader(); } catch (_) {}
        await drain(4);
      }
    }, { requestAnimationFrame: raf.requestAnimationFrame, cancelAnimationFrame: raf.cancelAnimationFrame });
  });

  /* ===== 非 T 回归（2026-12-30 编号块连线路由缓存）：输入不变跳过 routeMetroBallLinks 与 #plrBallLinks 重建，仍每帧读 #plrBody，几何变化才重算 ===== */
  await ta('编号块连线输入签名缓存回归：输入不变不重建 #plrBallLinks 且仍读 #plrBody，几何变化才重算（非 T 回归）', async () => {
    function makeRafQueue() {
      let rafSeq = 0;
      const q = new Map();
      return {
        requestAnimationFrame(fn) { const id = ++rafSeq; q.set(id, fn); return id; },
        cancelAnimationFrame(id) { q.delete(id); },
        pump() {
          const entries = Array.from(q.entries());
          q.clear();
          let ran = 0;
          for (const [, fn] of entries) { ran++; try { fn(); } catch (_) {} }
          return ran;
        },
      };
    }
    function fireEl(el, type, ev) {
      const a = el && el._listeners && el._listeners.get(type);
      must(!!a && a.length > 0, '缺少事件监听：' + type);
      a.slice().forEach((fn) => fn(ev || {}));
    }
    function mkSummary(paperId, id, body) {
      return {
        schema: 'paper-note/1', id: id, paper: paperId, pdfId: null, type: 'paper-summary',
        anchor: null, tags: [], contextTaskId: null,
        createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z', deletedAt: null,
        body: body, contentHash: 'sha256:test-' + id,
      };
    }
    const raf = makeRafQueue();
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_ballcache', 'Ball Cache Paper');
      paper.pdfStatus = 'none'; paper.pdf = null;
      const note = mkSummary('p_ballcache', 'pn_1', 'cache body');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_ballcache', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T0',
      };
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_ballcache' && method === 'GET') {
          return Promise.resolve(mkRes({
            paper: paper, notes: [note], layout: layout,
            links: [], linksUpdatedAt: 'T_links', danglingLinkIds: [],
            layoutCorrupt: false, linksCorrupt: false,
          }));
        }
        if (url === '/api/paper-library/papers/p_ballcache/layout' && method === 'GET') {
          return Promise.resolve(mkRes({ layout: layout, corrupt: false }));
        }
        if (/\/layout$/.test(url) && method === 'PUT') {
          return Promise.resolve(mkRes({ layout: layout }));
        }
        if (/\/notes$/.test(url) && method === 'GET') return Promise.resolve(mkRes({ notes: [note] }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?slice12-ballcache=' + (++canvasImportSeq));
      mod.openReader(paper.id, null, {});
      let el = null;
      for (let i = 0; i < 200 && !el; i++) {
        await tick();
        el = (b.dom.body._children || []).find(c => c.className === 'plr-overlay');
        if (el && el.querySelector('#plrTitle').textContent !== paper.title) el = null;
      }
      must(!!el, '球线缓存回归画布浮层未加载');
      await drain(8);
      try {
        raf.pump();
        const bodyCalls = { calls: 0 };
        const bodyEl = el.querySelector('#plrBody');
        bodyEl.getBoundingClientRect = function () {
          bodyCalls.calls++;
          return { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 };
        };
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = function () {
          return { left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 };
        };
        const ballSvg = el.querySelector('#plrBallLinks');
        let ballWrites = 0, ballHtml = '';
        Object.defineProperty(ballSvg, 'innerHTML', {
          configurable: true,
          get() { return ballHtml; },
          set(v) { ballWrites++; ballHtml = String(v); },
        });
        const cardBox = { left: 320, top: 120, right: 440, bottom: 240, width: 120, height: 120 };
        const cardEl = { dataset: { note: 'pn_1' }, getBoundingClientRect: function () { return cardBox; } };
        const ballBox = { left: 20, top: 150, right: 48, bottom: 176, width: 28, height: 26 };
        const ballEl = { hidden: false, dataset: { note: 'pn_1' }, getBoundingClientRect: function () { return ballBox; } };
        el.querySelectorAll = function (sel) {
          if (sel === '.plr-sticky') return [cardEl];
          if (sel === '.plr-ball') return [ballEl];
          return [];
        };
        const pdfHost = el.querySelector('#plrPdf');
        const step = () => { fireEl(pdfHost, 'scroll', {}); raf.pump(); };
        /* 首次：几何输入 → 调 routeMetroBallLinks 并写 #plrBallLinks 一次 */
        step();
        eq(bodyCalls.calls, 1, '渲染一帧读 1 次 #plrBody 尺寸');
        eq(ballWrites, 1, '首次渲染应写入 #plrBallLinks 一次');
        must(/data-note-id="pn_1"/.test(ballHtml) && /plr-ball-link-start-dot/.test(ballHtml),
          '首次渲染应生成编号块连线 DOM：' + ballHtml.slice(0, 300));
        const firstHtml = ballHtml;
        /* 输入未变：缓存命中，跳过路由与 innerHTML 重建，但仍读 #plrBody */
        step();
        eq(bodyCalls.calls, 2, '缓存命中仍每帧读 #plrBody 尺寸（守住 countBodyRenderCalls 契约）');
        eq(ballWrites, 1, '输入未变不得重建 #plrBallLinks innerHTML');
        eq(ballHtml, firstHtml, '输入未变缓存输出保持同一份 HTML');
        /* 几何变化（卡片与编号块移动）：签名变化触发重算并重建 */
        cardBox.left += 20; cardBox.right += 20; cardBox.top += 30; cardBox.bottom += 30;
        ballBox.top += 40; ballBox.bottom += 40;
        step();
        eq(ballWrites, 2, '几何变化应重新路由并重建 #plrBallLinks');
        must(ballHtml !== firstHtml, '几何变化后连线路径应更新');
        /* 再次静止：重新进入缓存命中 */
        step();
        eq(ballWrites, 2, '静止后再次命中缓存不重建');
        eq(bodyCalls.calls, 4, '缓存命中每帧仍读 #plrBody');
        /* 源码契约：缓存命中仍把缓存路线段填回 drawnSegs 供主箭头避让 */
        const libSrc = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
        must(libSrc.includes('liveBallLinksCache') && libSrc.includes('drawnSegs.push(cachedSegs[csI])'),
          '缓存命中应把缓存路线段填回 drawnSegs 供主箭头避让');
      } finally {
        try { await mod.closeReader(); } catch (_) {}
        await drain(4);
      }
    }, { requestAnimationFrame: raf.requestAnimationFrame, cancelAnimationFrame: raf.cancelAnimationFrame });
  });

  /* ===== 非 T 回归（2026-12-30 架构修复）：远程/隧道 SSE 订阅 ?token= 回退与前端带令牌建连 ===== */
  await ta('SSE 订阅令牌回退回归：仅 GET events 路由接受 ?token=（远程 Host），其它路由与方法仍 401；画布与阅读器建连带令牌、无令牌保持裸路径（非 T 回归）', async () => {
    function rawHttp(base, pathname, headers) {
      return new Promise((resolve, reject) => {
        const u = new URL(base);
        const reqHttp = http.request({
          host: u.hostname, port: u.port, path: pathname, method: 'GET', headers: headers || {},
        }, res => {
          let b = '';
          res.setEncoding('utf8');
          res.on('data', c => { b += c; });
          res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: b }));
          res.on('error', reject);
        });
        reqHttp.on('error', reject);
        reqHttp.end();
      });
    }
    function rawSseProbe(base, pathname, headers) {
      return new Promise((resolve, reject) => {
        const u = new URL(base);
        let settled = false;
        const done = v => { if (!settled) { settled = true; resolve(v); } };
        const reqHttp = http.request({
          host: u.hostname, port: u.port, path: pathname, method: 'GET',
          headers: Object.assign({ Accept: 'text/event-stream' }, headers || {}),
        }, res => {
          const out = { status: res.statusCode, headers: res.headers, body: '' };
          if (res.statusCode === 200) {
            res.on('data', () => {});
            res.on('error', () => {});
            res.destroy();
            try { reqHttp.destroy(); } catch (_) {}
            done(out);
            return;
          }
          res.setEncoding('utf8');
          res.on('data', c => { out.body += c; });
          res.on('end', () => done(out));
          res.on('error', () => done(out));
        });
        reqHttp.on('error', e => { if (!settled) { settled = true; reject(e); } });
        reqHttp.end();
      });
    }
    const remote = { Host: 'lxpsystem.example' };
    const srv = await startIsolatedServer(T, { token: 't', readToken: 'r' });
    try {
      let r = await rawSseProbe(srv.base, '/api/paper-library/events?token=t', remote);
      eq(r.status, 200, '远程 Host GET events?token=t 应 200（读到响应头即断开）');
      must(String(r.headers['content-type'] || '').includes('text/event-stream'),
        'events?token=t 应 text/event-stream，实得 ' + r.headers['content-type']);
      r = await rawSseProbe(srv.base, '/api/agent/paper-library/events?token=t', remote);
      eq(r.status, 200, 'agent events?token=t 应 200');
      r = await rawSseProbe(srv.base, '/api/paper-library/events?token=r', remote);
      eq(r.status, 200, 'READ_TOKEN query 订阅 GET events 应 200');
      r = await rawHttp(srv.base, '/api/paper-library/events', remote);
      eq(r.status, 401, '远程无凭据 events 应 401');
      r = await rawSseProbe(srv.base, '/api/paper-library/events', Object.assign({}, remote, { Authorization: 'Bearer t' }));
      eq(r.status, 200, '远程 Authorization Bearer t events 应 200');
      r = await rawHttp(srv.base, '/api/paper-library/events?token=bad', remote);
      eq(r.status, 401, '远程 events?token=bad 应 401');
      r = await rawHttp(srv.base, '/api/paper-library/events?token=t', Object.assign({}, remote, { Authorization: 'Bearer wrong' }));
      eq(r.status, 401, '带无效 Authorization 头时绝不回退 query token');
      r = await rawHttp(srv.base, '/api/paper-library/papers?token=t', remote);
      eq(r.status, 401, '普通路由 /papers?token=t 远程仍 401');
      r = await rawHttp(srv.base, '/api/data?token=t', remote);
      eq(r.status, 401, '/api/data?token=t 远程仍 401');
      r = await rawHttp(srv.base, '/api/agent/paper-library/papers?token=t', remote);
      eq(r.status, 401, 'agent 普通路由 ?token=t 远程仍 401');
      r = await rawSseProbe(srv.base, '/api/paper-library/events', {});
      eq(r.status, 200, '本地回环无 token events 仍 200');
      r = await rawHttp(srv.base, '/api/paper-library/papers', {});
      eq(r.status, 200, '本地回环无 token 普通路由仍 200');
    } finally {
      await srv.close();
    }

    async function openCanvasWithToken(paperId) {
      const paper = makePaper(paperId, 'Canvas SSE Token Paper');
      paper.pdfStatus = 'none'; paper.pdf = null;
      const note = {
        schema: 'paper-note/1', id: 'pn_1', paper: paperId, pdfId: null, type: 'paper-summary',
        anchor: null, tags: [], contextTaskId: null,
        createdAt: '2026-01-05T00:00:00.000Z', updatedAt: '2026-01-05T00:00:00.000Z', deletedAt: null,
        body: 'token body', contentHash: 'sha256:test-pn_1',
      };
      const layout = {
        schema: 'paper-layout/1', paper: paperId, canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } }, updatedAt: 'T0',
      };
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/' + paperId && method === 'GET') {
          return Promise.resolve(mkRes({
            paper: paper, notes: [note], layout: layout, links: [], linksUpdatedAt: 'T0',
            danglingLinkIds: [], layoutCorrupt: false, linksCorrupt: false,
          }));
        }
        if (url === '/api/paper-library/papers/' + paperId + '/layout' && method === 'GET')
          return Promise.resolve(mkRes({ layout: layout, corrupt: false }));
        if (url === '/api/paper-library/papers/' + paperId + '/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T0', dangling: [] }));
        if (/\/notes$/.test(url) && method === 'GET') return Promise.resolve(mkRes({ notes: [note] }));
        if (/\/layout$/.test(url) && method === 'PUT') return Promise.resolve(mkRes({ layout: layout }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const instances = [];
      function FakeES(url) {
        this.url = url; this.listeners = Object.create(null); this.closed = false;
        this.onopen = null; this.onerror = null; instances.push(this);
      }
      FakeES.prototype.addEventListener = function () {};
      FakeES.prototype.close = function () { this.closed = true; };
      const mod = await import('../src/paper-library.js?slice12-sse-url=' + (++canvasImportSeq));
      mod.openReader(paperId, null, { EventSourceImpl: FakeES, now: () => 1000 });
      for (let i = 0; i < 300 && instances.length === 0; i++) await tick();
      must(instances.length === 1, '画布应建立 SSE 订阅（paperId=' + paperId + '）');
      const url = instances[0].url;
      await drain(8);
      try { await mod.closeReader(); } catch (_) {}
      await drain(4);
      return url;
    }
    const specialToken = 'ui-sse-token/+&';
    await withFakeBrowser(async b => {
      b.storage.setItem('lxp_token', specialToken);
      const url = await openCanvasWithToken('p_sse-canvas-tok');
      eq(url, '/api/paper-library/events?token=' + encodeURIComponent(specialToken),
        '画布 SSE URL 应带 ?token= 编码后的令牌');
    });
    await withFakeBrowser(async b => {
      const url = await openCanvasWithToken('p_sse-canvas-notok');
      eq(url, '/api/paper-library/events', '无令牌时画布 SSE 保持裸路径');
    });

    async function readerSseUrl(paperId, token) {
      return await withFakeBrowser(async b => {
        if (token) b.storage.setItem('lxp_token', token);
        const clock = makeControlledClock(1000);
        const root = b.doc.createElement('div');
        b.body.appendChild(root);
        const paper = makeReadyPaper(paperId, 'SSE Reader Paper');
        const esInstances = [];
        function FakeES(url) {
          this.url = url; this.listeners = Object.create(null); this.closed = false;
          this.onopen = null; this.onerror = null; esInstances.push(this);
        }
        FakeES.prototype.addEventListener = function () {};
        FakeES.prototype.close = function () { this.closed = true; };
        const fetchImpl = function (url) {
          const u = String(url);
          if (u === '/api/paper-library/papers/' + paperId) return Promise.resolve(mkRes({ paper: paper }));
          if (u === '/api/paper-library/papers/' + paperId + '/notes') return Promise.resolve(mkRes({ notes: [] }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const ctl = readerPage.createReaderPageController({
          root: root, search: '?paper=' + paperId, win: b.win, doc: b.doc,
          fetchImpl: fetchImpl, channel: makeFakeChannel(), pdfFactory: makeFakePdfFactory(),
          EventSourceImpl: FakeES, toastFn: function () {},
          now: clock.now, setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout,
        });
        try {
          await ctl.start();
          await drain(10);
          eq(ctl.getState().pageState, 'reading', '阅读器应进入 reading');
          must(esInstances.length === 1, '阅读器应建立 1 个 SSE 订阅');
          return esInstances[0].url;
        } finally {
          ctl.destroy();
          await drain(4);
        }
      });
    }
    eq(await readerSseUrl('p_sse-reader-tok', specialToken),
      '/api/paper-library/events?token=' + encodeURIComponent(specialToken),
      '阅读器 SSE URL 应带 ?token= 编码后的令牌');
    eq(await readerSseUrl('p_sse-reader-notok', null),
      '/api/paper-library/events', '无令牌时阅读器 SSE 保持裸路径');
  });

  /* ===== 非 T 回归（2026-12-30 架构修复）：ctxWrap 错误信封补 code 兼容键（error=code），apiWrap 形状不变 ===== */
  await ta('ctx 错误信封补发 code 兼容键回归：/context/* 与 /pages-text 422 同时含 error=code 与 message，apiWrap 错误保持 {error,code} 无 message（非 T 回归）', async () => {
    const srv = await startIsolatedServer(T);
    try {
      const paper = await createPaperRaw(srv.base, { title: 'Ctx Envelope Paper' });
      const withPdf = await uploadPdfRaw(srv.base, paper.id,
        makeTestPdf(['ctx envelope page one'], { marker: 'ctxenv' }));
      /* 1) ctxWrap：POST /context/selection 坏快照 422 invalid_snapshot，error===code 且带中文 message */
      let r = await req(srv.base, '/api/paper-library/context/selection', {
        method: 'POST',
        json: { paperId: withPdf.id, pdfId: withPdf.pdf.id, anchor: null, quote: 'bad ctx quote' },
      });
      eq(r.status, 422, '坏快照应 422');
      must(r.body && r.body.error === 'invalid_snapshot', 'ctx error 应为 invalid_snapshot，实得 ' + r.text);
      eq(r.body.code, 'invalid_snapshot', 'ctx 错误应补发 code=invalid_snapshot');
      must(typeof r.body.message === 'string' && r.body.message.length > 0 && r.body.message !== r.body.error,
        'ctx 错误 message 应为非空中文原因：' + r.text);
      /* 2) ctxWrap：/pages-text 非法 pages 422 invalid_pages（user 与 agent 前缀同构） */
      const badPagesPath = '/papers/' + encodeURIComponent(withPdf.id) + '/pages-text?pages=abc';
      for (const prefix of ['/api/paper-library', '/api/agent/paper-library']) {
        r = await req(srv.base, prefix + badPagesPath);
        eq(r.status, 422, prefix + ' pages=abc 应 422');
        must(r.body && r.body.error === 'invalid_pages', prefix + ' error 应为 invalid_pages：' + r.text);
        eq(r.body.code, 'invalid_pages', prefix + ' 应补发 code=invalid_pages');
        must(typeof r.body.message === 'string' && r.body.message.length > 0,
          prefix + ' 应保留非空 message：' + r.text);
      }
      /* 3) apiWrap：PATCH 笔记缺 base 的真实 400 保持 {error, code} 且无 message 键 */
      const noteRes = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
        method: 'POST', json: { type: 'concept', body: 'ctx envelope note body' },
      });
      must(noteRes.status === 201 && noteRes.body && noteRes.body.note,
        '建概念笔记应 201：' + noteRes.status + ' ' + noteRes.text);
      r = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(noteRes.body.note.id), {
        method: 'PATCH', json: {},
      });
      eq(r.status, 400, 'PATCH 缺 base 应 400');
      must(r.body && typeof r.body.error === 'string' && r.body.error.length > 0,
        'apiWrap error 应为非空消息：' + r.text);
      eq(r.body.code, 'missing_base_updated_at', 'apiWrap code 应为 missing_base_updated_at');
      must(!Object.prototype.hasOwnProperty.call(r.body, 'message'),
        'apiWrap 错误保持无 message 键：' + r.text);
    } finally {
      await srv.close();
    }
  });
}
