/* 旋转页文本层与选区坐标（K-42 / T-92 / D-39）
   验证两件事：
   1) paper-library.css 给 .textLayer 补上了 pdf.js 主旋转变换（90/180/270），
      把按未旋转页宽高百分比定位的 span 映射到旋转后的页盒；
   2) pdf-reader.js 的 readSelection 与 renderAnchorsForPage 以 .plr-page-box
      可见框归一化：旋转 90/270 页面上 quote/rects 落在所选行、锚点高亮百分比正确，
      未旋转页口径不变。
   用最小 DOM 桩 + 按真实 CSS 变换算出的 client rect 驱动；不碰真实浏览器/网络。 */
import fs from 'node:fs';

const CSS_SOURCE = fs.readFileSync(new URL('../src/paper-library.css', import.meta.url), 'utf8');
const CSS = CSS_SOURCE.replace(/\/\*[\s\S]*?\*\//g, '');

function cssRuleBody(selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const m = new RegExp(escaped + '\\s*\\{([^}]*)\\}').exec(CSS);
  return m ? m[1] : null;
}

function rotationTransform(rotation) {
  const body = cssRuleBody('.textLayer[data-main-rotation="' + rotation + '"]');
  if (!body) return null;
  const m = /(?:^|;)\s*transform\s*:\s*([^;]+)/i.exec(body);
  return m ? m[1].trim() : null;
}

function cssProp(body, name) {
  const m = new RegExp('(?:^|;)\\s*' + name + '\\s*:\\s*([^;]+)', 'i').exec(body || '');
  return m ? m[1].trim() : null;
}

/* 与 CSS matrix(a,b,c,d,e,f) 同约定：x' = a*x + c*y + e, y' = b*x + d*y + f */
function matMul(A, B) {
  const [a1, b1, c1, d1, e1, f1] = A;
  const [a2, b2, c2, d2, e2, f2] = B;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

function parseCssTransform(value, width, height) {
  if (!value || value === 'none') return [1, 0, 0, 1, 0, 0];
  let M = [1, 0, 0, 1, 0, 0];
  const re = /([a-zA-Z]+)\(([^)]*)\)/g;
  let m;
  while ((m = re.exec(value))) {
    const name = m[1].toLowerCase();
    const args = m[2].split(',').map(s => s.trim());
    const len = (raw, base) => {
      if (raw == null || raw === '') return 0;
      if (/%$/.test(raw)) return parseFloat(raw) / 100 * base;
      return parseFloat(raw) || 0;
    };
    let F;
    if (name === 'rotate') {
      const rad = parseFloat(args[0]) * Math.PI / 180;
      const c = Math.cos(rad), s = Math.sin(rad);
      F = [c, s, -s, c, 0, 0];
    } else if (name === 'translatex') {
      F = [1, 0, 0, 1, len(args[0], width), 0];
    } else if (name === 'translatey') {
      F = [1, 0, 0, 1, 0, len(args[0], height)];
    } else if (name === 'translate') {
      F = [1, 0, 0, 1, len(args[0], width), len(args[1], height)];
    } else {
      throw new Error('测试不支持的 transform 函数：' + name);
    }
    M = matMul(M, F);
  }
  return M;
}

function transformRect(value, rect, width, height) {
  const M = parseCssTransform(value, width, height);
  const pts = [
    [rect.left, rect.top],
    [rect.right, rect.top],
    [rect.right, rect.bottom],
    [rect.left, rect.bottom],
  ].map(([x, y]) => [M[0] * x + M[2] * y + M[4], M[1] * x + M[3] * y + M[5]]);
  const xs = pts.map(p => p[0]), ys = pts.map(p => p[1]);
  const left = Math.min.apply(null, xs), right = Math.max.apply(null, xs);
  const top = Math.min.apply(null, ys), bottom = Math.max.apply(null, ys);
  return { left, top, right, bottom, width: right - left, height: bottom - top };
}

function round4(arr) {
  return arr.map(v => +Number(v).toFixed(4));
}

function rectArray(r) {
  return [r.left, r.top, r.right, r.bottom];
}

function makeFakeDom() {
  function splitCls(s) { return String(s || '').split(/\s+/).filter(Boolean); }
  function makeClassList(el) {
    return {
      add(c) {
        const set = new Set(splitCls(el.className)); set.add(c); el.className = [...set].join(' ');
      },
      remove(c) {
        const set = new Set(splitCls(el.className)); set.delete(c); el.className = [...set].join(' ');
      },
      toggle(c, force) {
        const set = new Set(splitCls(el.className));
        const on = force === undefined ? !set.has(c) : !!force;
        if (on) set.add(c); else set.delete(c);
        el.className = [...set].join(' ');
        return on;
      },
      contains(c) { return splitCls(el.className).includes(c); },
    };
  }
  function makeStyle() {
    return {
      _props: Object.create(null),
      setProperty(k, v) { this[k] = String(v); this._props[k] = String(v); },
      getPropertyValue(k) {
        return Object.prototype.hasOwnProperty.call(this._props, k) ? this._props[k] : '';
      },
    };
  }
  function matches(el, sel) {
    if (!el || el.nodeType !== 1) return false;
    if (sel[0] === '.') return el.classList.contains(sel.slice(1));
    return el.tagName.toLowerCase() === sel.toLowerCase();
  }
  function descendants(root, out) {
    for (const c of root._children || []) {
      if (c.nodeType === 1) {
        out.push(c);
        descendants(c, out);
      }
    }
    return out;
  }
  function queryAll(root, sel) { return descendants(root, []).filter(el => matches(el, sel)); }

  const docListeners = new Map();
  const winListeners = new Map();
  function makeElement(tag) {
    const el = {
      nodeType: 1,
      tagName: String(tag || 'div').toUpperCase(),
      className: '', id: '', style: makeStyle(), dataset: {}, hidden: false, disabled: false,
      value: '', textContent: '', parentElement: null, _children: [], _attrs: Object.create(null),
      _listeners: new Map(), _rect: null,
      get innerHTML() { return this._html || ''; },
      set innerHTML(v) { this._html = String(v); this._children = []; },
      get firstChild() { return this._children[0] || null; },
      appendChild(child) { child.parentElement = this; this._children.push(child); return child; },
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
      setAttribute(k, v) { this._attrs[k] = String(v); },
      getAttribute(k) {
        return Object.prototype.hasOwnProperty.call(this._attrs, k) ? this._attrs[k] : null;
      },
      querySelector(sel) { return queryAll(this, sel)[0] || null; },
      querySelectorAll(sel) { return queryAll(this, sel); },
      closest(sel) {
        let cur = this;
        while (cur) {
          if (matches(cur, sel)) return cur;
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
    };
    el.classList = makeClassList(el);
    return el;
  }
  function makeTextNode(text) {
    return { nodeType: 3, textContent: String(text), parentElement: null };
  }
  const doc = {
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
  };
  const state = { currentSelection: null };
  const win = {
    devicePixelRatio: 1,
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
  return { document: doc, window: win, state, emitDoc };
}

const GLOBAL_KEYS = ['document', 'window', 'requestAnimationFrame', 'cancelAnimationFrame'];
function saveGlobals() {
  const saved = {};
  for (const k of GLOBAL_KEYS) {
    saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
      ? { has: true, value: globalThis[k] } : { has: false };
  }
  return saved;
}
function restoreGlobals(saved) {
  for (const k of GLOBAL_KEYS) {
    if (saved[k].has) globalThis[k] = saved[k].value;
    else delete globalThis[k];
  }
}
function installGlobals(dom) {
  globalThis.document = dom.document;
  globalThis.window = dom.window;
  let raf = 0;
  globalThis.requestAnimationFrame = function () { return ++raf; };
  globalThis.cancelAnimationFrame = function () {};
}

async function drain(n) {
  for (let i = 0; i < (n || 4); i++) await new Promise(r => setTimeout(r, 0));
}
async function waitFor(fn, label) {
  for (let i = 0; i < 60; i++) {
    if (fn()) return;
    await new Promise(r => setTimeout(r, 0));
  }
  throw new Error('等待超时：' + label);
}

let importSeq = 0;

function makeFakePdfjs(pagesSpec, itemsByPage) {
  class FakeTextLayer {
    constructor(opts) {
      const container = opts.container;
      const viewport = opts.viewport;
      this.container = container;
      this.viewport = viewport;
      const raw = viewport.rawDims;
      /* 与 pdf.js 6.5.438 的 setLayerDimensions(container, viewport) 一致：
         宽高始终是未旋转页宽高 × scale，主旋转写到 data-main-rotation。 */
      container.style.width = Math.floor(raw.pageWidth * viewport.scale) + 'px';
      container.style.height = Math.floor(raw.pageHeight * viewport.scale) + 'px';
      container.setAttribute('data-main-rotation', String(viewport.rotation));
      container.style.setProperty('--min-font-size', '1');
    }
    render() {
      const items = itemsByPage[this.viewport.pageNo] || [];
      for (const it of items) {
        const span = document.createElement('span');
        span.style.left = it.left + '%';
        span.style.top = it.top + '%';
        span._rotItem = it;
        const tn = document.createTextNode(it.str);
        span.appendChild(tn);
        this.container.appendChild(span);
      }
      return Promise.resolve();
    }
    cancel() {}
  }
  const pages = pagesSpec.map((spec, i) => {
    const no = i + 1;
    return {
      getViewport(arg) {
        const scale = arg && arg.scale ? arg.scale : 1;
        const rotation = spec.rotation || 0;
        const swap = rotation % 180 !== 0;
        return {
          scale: scale,
          rotation: rotation,
          pageNo: no,
          width: (swap ? spec.rawHeight : spec.rawWidth) * scale,
          height: (swap ? spec.rawWidth : spec.rawHeight) * scale,
          rawDims: {
            pageWidth: spec.rawWidth, pageHeight: spec.rawHeight,
            pageX: 0, pageY: 0,
          },
        };
      },
      render() { return { promise: Promise.resolve(), cancel() {} }; },
      streamTextContent() { return {}; },
    };
  });
  const fakeDoc = {
    numPages: pages.length,
    getPage(n) { return Promise.resolve(pages[n - 1]); },
    destroy() {},
  };
  return {
    GlobalWorkerOptions: {},
    TextLayer: FakeTextLayer,
    getDocument() { return { promise: Promise.resolve(fakeDoc), destroy() {} }; },
  };
}

export async function run(T) {
  const { ta, eq } = T;

  await ta('T-92 旋转页文本层主旋转变换规则（90/180/270）与未旋转基线', async () => {
    const base = cssRuleBody('.textLayer');
    if (!base) throw new Error('paper-library.css 缺少 .textLayer 基规则');
    const origin = cssProp(base, 'transform-origin');
    if (!origin || !/^0(px)?\s+0(px)?/.test(origin))
      throw new Error('.textLayer 必须 transform-origin:0 0，实得 ' + origin);
    const overflow = cssProp(base, 'overflow');
    eq(overflow, 'clip');
    if (/(?:^|;)\s*transform\s*:/i.test(base))
      throw new Error('.textLayer 基规则不应自带 transform（未旋转页必须保持原样）');

    const expect = {
      90: 'rotate(90deg) translateY(-100%)',
      180: 'rotate(180deg) translate(-100%, -100%)',
      270: 'rotate(270deg) translateX(-100%)',
    };
    for (const rot of [90, 180, 270]) {
      const got = rotationTransform(rot);
      if (!got) throw new Error('缺少 .textLayer[data-main-rotation="' + rot + '"] 变换规则');
      eq(got.replace(/\s+/g, ' ').trim().toLowerCase(), expect[rot].toLowerCase());
    }
    /* 变换把未旋转文本层页框（400×600）映射到旋转后的页盒（90/270 交换宽高） */
    const layer = { left: 0, top: 0, right: 400, bottom: 600, width: 400, height: 600 };
    const mapped90 = transformRect(rotationTransform(90), layer, 400, 600);
    const mapped180 = transformRect(rotationTransform(180), layer, 400, 600);
    const mapped270 = transformRect(rotationTransform(270), layer, 400, 600);
    const near = (a, b, m) => { if (Math.abs(a - b) > 1e-6) throw new Error((m || '') + ' 期望 ' + b + ' 实得 ' + a); };
    near(mapped90.left, 0, '90 左'); near(mapped90.top, 0, '90 上');
    near(mapped90.right, 600, '90 右'); near(mapped90.bottom, 400, '90 下');
    near(mapped180.left, 0, '180 左'); near(mapped180.top, 0, '180 上');
    near(mapped180.right, 400, '180 右'); near(mapped180.bottom, 600, '180 下');
    near(mapped270.left, 0, '270 左'); near(mapped270.top, 0, '270 上');
    near(mapped270.right, 600, '270 右'); near(mapped270.bottom, 400, '270 下');
  });

  /* 用 DOM 桩驱动 createPdfReader：
     - fake pdf.js 的 TextLayer 复刻容器未旋转宽高 + data-main-rotation；
     - selected item 的 client rect 由 paper-library.css 中该旋转的 transform 作用在
       未旋转文本层局部矩形上算出（与真实浏览器 Range.getClientRects 一致）；
     - 断言 readSelection 输出相对 .plr-page-box 的归一化 rects、quote 与锚点高亮。 */
  async function runRotationCase(spec) {
    const dom = makeFakeDom();
    const saved = saveGlobals();
    installGlobals(dom);
    let reader = null;
    try {
      const mod = await import('../src/pdf-reader.js?rot-t92=' + (++importSeq));
      const fakePdfjs = makeFakePdfjs(spec.pages, spec.itemsByPage);
      const container = dom.document.createElement('div');
      container.clientWidth = 424; /* available=400 → scale=1（原始页宽 400） */
      const selections = [];
      const rejects = [];
      let readyInfo = null;
      reader = mod.createPdfReader({
        container: container,
        url: '/api/paper-library/pdfs/sha256:' + 'f'.repeat(64),
        headers: {},
        pdfjsLib: fakePdfjs,
        onSelection: function (s) { selections.push(s); },
        onSelectionReject: function (e) { rejects.push(e); },
        onReady: function (info) { readyInfo = info; },
      });
      reader.goToPage(spec.targetPage);
      await waitFor(function () { return !!readyInfo; }, 'onReady');
      const scrollEl = container._children.find(c => c.classList.contains('plr-pdf-scroll'));
      if (!scrollEl) throw new Error('未创建滚动容器');
      await waitFor(function () {
        const box = scrollEl._children.filter(c => c.classList.contains('plr-page-box'))[spec.targetPage - 1];
        return box && box.dataset.rendered === '1';
      }, 'page ' + spec.targetPage + ' rendered');
      const boxes = scrollEl._children.filter(c => c.classList.contains('plr-page-box'));
      const box = boxes[spec.targetPage - 1];
      if (box.classList.contains('plr-page-error'))
        throw new Error('页面渲染失败：' + box.classList.toString());

      const boxW = parseFloat(box.style.width), boxH = parseFloat(box.style.height);
      const boxRect = {
        left: 100, top: 50, right: 100 + boxW, bottom: 50 + boxH,
        width: boxW, height: boxH,
      };
      box._rect = boxRect;
      const containerRect = { left: 0, top: 0, right: 1000, bottom: 900, width: 1000, height: 900 };
      container._rect = containerRect;
      const textLayer = box.querySelector('.textLayer');
      if (!textLayer) throw new Error('缺少 .textLayer');
      eq(textLayer.getAttribute('data-main-rotation'), String(spec.rotation));
      const layerW = parseFloat(textLayer.style.width);
      const layerH = parseFloat(textLayer.style.height);
      eq(layerW, spec.pages[spec.targetPage - 1].rawWidth);
      eq(layerH, spec.pages[spec.targetPage - 1].rawHeight);

      /* 文本层 span 仍是未旋转页坐标百分比定位（pdf.js 原样），旋转只在容器 CSS 上 */
      const spans = textLayer.querySelectorAll('span');
      const items = spec.itemsByPage[spec.targetPage];
      eq(spans.length, items.length);

      const transformValue = spec.rotation === 0 ? 'none' : rotationTransform(spec.rotation);
      if (spec.rotation !== 0 && !transformValue)
        throw new Error('缺少旋转 ' + spec.rotation + ' 的 .textLayer 变换规则');
      const clientRects = [];
      const expectedRects = [];
      for (const idx of spec.selectIndices) {
        const it = items[idx];
        const span = spans[idx];
        eq(parseFloat(span.style.left), it.left);
        eq(parseFloat(span.style.top), it.top);
        const localRect = {
          left: layerW * it.left / 100,
          top: layerH * it.top / 100,
          right: layerW * it.left / 100 + it.width,
          bottom: layerH * it.top / 100 + it.height,
        };
        localRect.width = localRect.right - localRect.left;
        localRect.height = localRect.bottom - localRect.top;
        const visual = transformRect(transformValue, localRect, layerW, layerH);
        expectedRects.push(round4([
          visual.left / boxW, visual.top / boxH,
          visual.right / boxW, visual.bottom / boxH,
        ]));
        clientRects.push({
          left: boxRect.left + visual.left,
          top: boxRect.top + visual.top,
          right: boxRect.left + visual.right,
          bottom: boxRect.top + visual.bottom,
          width: visual.width,
          height: visual.height,
        });
      }
      /* 独立于 CSS 解析器硬编码的几何期望（按 viewport 旋转映射算出的所选行） */
      eq(JSON.stringify(expectedRects), JSON.stringify(spec.expectRects));
      /* mergeLineRects 按 (top,left) 排序，期望值同序 */
      const sortedExpected = spec.expectRects.slice().sort(function (a, b) {
        return (a[1] - b[1]) || (a[0] - b[0]);
      });
      eq(JSON.stringify(expectedRects), JSON.stringify(sortedExpected));

      const firstSpan = spans[spec.selectIndices[0]];
      const lastSpan = spans[spec.selectIndices[spec.selectIndices.length - 1]];
      const quote = spec.quote;
      const selObj = {
        isCollapsed: false,
        rangeCount: 1,
        toString: function () { return quote; },
        getRangeAt: function () {
          return {
            startContainer: firstSpan.firstChild,
            endContainer: lastSpan.firstChild,
            getClientRects: function () { return clientRects; },
            getBoundingClientRect: function () { return clientRects[0]; },
          };
        },
      };
      dom.state.currentSelection = selObj;
      const fired = dom.emitDoc('mouseup', { target: { closest: function () { return null; } } });
      if (!fired) throw new Error('pdf-reader 未注册 mouseup 监听');
      eq(rejects.length, 0);
      eq(selections.length, 1);
      const sel = selections[0];
      if (!sel) throw new Error('旋转页选区未生成锚点信息');
      eq(sel.page, spec.targetPage);
      eq(sel.quote, quote);
      eq(JSON.stringify(sel.rects), JSON.stringify(sortedExpected));

      /* 锚点高亮：renderAnchorsForPage 把归一化 rects 画在 .plr-anchor-layer（inset:0 可见页盒）上 */
      reader.setAnchors([
        { page: spec.targetPage, rects: sel.rects, active: true, title: quote, label: '' },
        { page: spec.targetPage, rects: [], active: false, label: '第 ' + spec.targetPage + ' 页' },
      ]);
      const anchorLayer = box.querySelector('.plr-anchor-layer');
      if (!anchorLayer) throw new Error('缺少 .plr-anchor-layer');
      const anchorRects = anchorLayer._children.filter(c => c.classList.contains('plr-anchor-rect'));
      /* 2026-12-26 切片 7/8 契约修订（D-65）：同一锚点多 rect 合并为包围盒外层 + 单条 SVG path */
      eq(anchorRects.length, 1, '一锚点只应生成 1 个外层 .plr-anchor-rect（D-65）');
      const bound = [
        Math.min.apply(null, sel.rects.map(r => r[0])),
        Math.min.apply(null, sel.rects.map(r => r[1])),
        Math.max.apply(null, sel.rects.map(r => r[2])),
        Math.max.apply(null, sel.rects.map(r => r[3])),
      ];
      const el = anchorRects[0];
      if (!el.classList.contains('active')) throw new Error('活动锚点高亮缺少 active 类');
      const near = (got, want, label) => {
        if (Math.abs(parseFloat(got) - want) > 1e-4)
          throw new Error(label + ' 期望 ' + want + ' 实得 ' + got);
      };
      near(el.style.left, bound[0] * 100, '锚点 left');
      near(el.style.top, bound[1] * 100, '锚点 top');
      near(el.style.width, (bound[2] - bound[0]) * 100, '锚点 width');
      near(el.style.height, (bound[3] - bound[1]) * 100, '锚点 height');
      const svgEl = el._children.find(c => c.classList.contains('plr-anchor-svg'));
      if (!svgEl) throw new Error('锚点外层缺少 .plr-anchor-svg');
      eq(svgEl._children.filter(c => c.classList.contains('plr-anchor-path')).length, 1,
        '单锚点应恰好 1 条 .plr-anchor-path（D-65）');
      if (!anchorLayer._children.some(c => c.classList.contains('plr-anchor-page')))
        throw new Error('页级锚点标签未渲染');

      /* 便利贴引线落点（getAnchorPoint）也按可见页盒百分比换算 */
      const pt = reader.getAnchorPoint({ page: spec.targetPage, rects: sel.rects });
      if (!pt) throw new Error('旋转页 getAnchorPoint 返回 null');
      const r0 = sel.rects[0];
      const wantX = boxRect.left + boxRect.width * r0[2];
      const wantY = boxRect.top + boxRect.height * ((r0[1] + r0[3]) / 2);
      if (Math.abs(pt.x - wantX) > 1e-4 || Math.abs(pt.y - wantY) > 1e-4)
        throw new Error('旋转页锚点落点不对：期望 (' + wantX + ',' + wantY + ') 实得 (' + pt.x + ',' + pt.y + ')');
      eq(pt.visible, true);
    } finally {
      if (reader) { try { reader.destroy(); } catch (e) {} }
      await drain(6);
      restoreGlobals(saved);
    }
  }

  await ta('T-92 旋转 90 度页面拖选：quote 与归一化 rects 落在所选行，锚点高亮位置正确', async () => {
    await runRotationCase({
      /* 原始页 400×600；页面 2 为 /Rotate 90 → 可见页盒 600×400 */
      pages: [
        { rawWidth: 400, rawHeight: 600, rotation: 0 },
        { rawWidth: 400, rawHeight: 600, rotation: 90 },
      ],
      targetPage: 2,
      rotation: 90,
      itemsByPage: {
        2: [{ str: '旋转九十度行选区', left: 30, top: 30, width: 40, height: 300 }],
      },
      selectIndices: [0],
      quote: '旋转九十度行选区',
      expectRects: [[0.2, 0.3, 0.7, 0.4]],
    });
  });

  await ta('T-92 旋转 270 度页面拖选：quote 与归一化 rects 落在所选行，锚点高亮位置正确', async () => {
    await runRotationCase({
      pages: [
        { rawWidth: 400, rawHeight: 600, rotation: 0 },
        { rawWidth: 400, rawHeight: 600, rotation: 270 },
      ],
      targetPage: 2,
      rotation: 270,
      itemsByPage: {
        2: [{ str: '旋转二百七十度行选区', left: 40, top: 30, width: 40, height: 300 }],
      },
      selectIndices: [0],
      quote: '旋转二百七十度行选区',
      expectRects: [[0.3, 0.5, 0.8, 0.6]],
    });
  });

  await ta('T-92 旋转 90 度页面多行选区：逐行返回 rects，quote 保持所选文本', async () => {
    await runRotationCase({
      pages: [
        { rawWidth: 400, rawHeight: 600, rotation: 0 },
        { rawWidth: 400, rawHeight: 600, rotation: 90 },
      ],
      targetPage: 2,
      rotation: 90,
      itemsByPage: {
        2: [
          { str: '第一行', left: 30, top: 30, width: 40, height: 300 },
          { str: '第二行', left: 50, top: 30, width: 40, height: 300 },
        ],
      },
      selectIndices: [0, 1],
      quote: '第一行 第二行',
      expectRects: [[0.2, 0.3, 0.7, 0.4], [0.2, 0.5, 0.7, 0.6]],
    });
  });

  await ta('T-92 未旋转页面选区与锚点口径保持不变（0 度回归）', async () => {
    await runRotationCase({
      pages: [{ rawWidth: 400, rawHeight: 600, rotation: 0 }],
      targetPage: 1,
      rotation: 0,
      itemsByPage: {
        1: [{ str: '未旋转页面选区', left: 20, top: 30, width: 200, height: 60 }],
      },
      selectIndices: [0],
      quote: '未旋转页面选区',
      expectRects: [[0.2, 0.3, 0.7, 0.4]],
    });
  });
}
