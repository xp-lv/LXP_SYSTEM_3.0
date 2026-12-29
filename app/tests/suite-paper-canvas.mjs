/* 切片 2 画布（K-36 / K-37 / K-38）
   T-73、T-74、T-75、T-76（客户端）、T-77、T-78：纯函数 + DOM 桩；不触碰真实 paper-library/ 与 app/data/。 */
import {
  CELL, ZOOM_MIN, ZOOM_MAX, COORD_MIN, COORD_MAX, SIZE_MIN_W, SIZE_MIN_H, SIZE_MAX,
  Z_INDEX_MIN, Z_INDEX_MAX, DEFAULT_STICKY, SLOT_COLS, SLOT_COL_PITCH, SLOT_ROW_PITCH, SLOT_ORIGIN,
  clampZoom, zoomAtPoint, pixelToGrid, gridToPixel, panBy, fitContent,
  clampStickyPosition, clampStickySize, clampStickyEntry, normalizeLayoutClient,
  snapStickyRect, findFreeSlot,
} from '../src/paper-canvas-math.js';
import {
  tick, drain, mkRes, makePaper, makeSummaryNote, makeAnchoredNote, withFakeBrowser,
} from './helpers-paper-ui.mjs';

function must(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }
function near(a, b, eps, msg) {
  var e = eps == null ? 1e-9 : eps;
  if (typeof a !== 'number' || !Number.isFinite(a) || Math.abs(a - b) > e) {
    throw new Error((msg || '') + ' 期望≈' + b + ' 实得 ' + a);
  }
}
function parseTransform(layer) {
  var s = String((layer && layer.style && layer.style.transform) || '');
  var m = /^translate\(([-\d.eE+]+)px,([-\d.eE+]+)px\) scale\(([-\d.eE+]+)\)$/.exec(s);
  if (!m) throw new Error('无法解析画布 transform：' + s);
  return { x: Number(m[1]), y: Number(m[2]), zoom: Number(m[3]) };
}
function fireListeners(el, type, ev) {
  var a = el && el._listeners && el._listeners.get(type);
  if (!a || !a.length) throw new Error('缺少 ' + type + ' 监听');
  a.slice().forEach(function (fn) { fn(ev); });
}
function makeCanvasFixture(opts) {
  var o = opts || {};
  var paper = makePaper(o.paperId || 'p_canvas', o.title || 'Canvas paper');
  var notes = o.notes || [];
  var server = {
    layout: o.layout || {
      schema: 'paper-layout/1', paper: paper.id, canvas: { x: 0, y: 0, zoom: 1 }, notes: {},
      updatedAt: 'T0',
    },
    puts: [], gets: 0, next: 0,
  };
  globalThis.fetch = function (url, init) {
    url = String(url); init = init || {};
    var method = String(init.method || 'GET').toUpperCase();
    if (url === '/api/paper-library/papers/' + paper.id && method === 'GET') {
      return Promise.resolve(mkRes({
        paper: paper, notes: notes, layout: server.layout,
        links: [], linksUpdatedAt: 'T_links', danglingLinkIds: [],
        layoutCorrupt: false, linksCorrupt: false,
      }));
    }
    if (url === '/api/paper-library/papers/' + paper.id + '/layout' && method === 'PUT') {
      var body = JSON.parse(init.body);
      server.puts.push(body);
      server.next++;
      server.layout = {
        schema: 'paper-layout/1', paper: paper.id,
        canvas: body.canvas, notes: body.notes,
        updatedAt: 'T_put_' + server.next,
      };
      return Promise.resolve(mkRes({ layout: server.layout }));
    }
    if (url === '/api/paper-library/papers/' + paper.id + '/layout' && method === 'GET') {
      return Promise.resolve(mkRes({ layout: server.layout }));
    }
    return Promise.resolve(mkRes({ error: 'not found' }, 404));
  };
  return { paper: paper, notes: notes, server: server };
}
var importSeq = 0;
async function openCanvasReader(b, paperId, title) {
  var mod = await import('../src/paper-library.js?canvas-suite=' + (++importSeq));
  mod.openReader(paperId);
  var el = null;
  for (var i = 0; i < 80 && !el; i++) {
    await tick();
    el = b.dom.body._children.find(function (c) { return c.className === 'plr-overlay'; });
    if (el && el.querySelector('#plrTitle').textContent !== (title || 'Canvas paper')) el = null;
  }
  must(!!el, '阅读器未加载');
  return { mod: mod, el: el };
}
function dragHead(b, card, from, to) {
  var head = card.querySelector('.plr-sticky-head');
  fireListeners(head, 'pointerdown', {
    target: head, clientX: from.x, clientY: from.y, preventDefault: function () {},
  });
  b.emitWin('pointermove', { clientX: to.x, clientY: to.y });
  return head;
}

export async function run(T) {
  var ta = T.ta;
  var eq = T.eq;

  await ta('T-73 指针中心缩放换算：zoomAtPoint 缩放前后指针下格点不动，0.25/4 钳制，非法 zoom 回 1', function () {
    eq([CELL, ZOOM_MIN, ZOOM_MAX], [24, 0.25, 4]);
    eq(clampZoom(0.1), 0.25);
    eq(clampZoom(0.25), 0.25);
    eq(clampZoom(1.5), 1.5);
    eq(clampZoom(4), 4);
    eq(clampZoom(10), 4);
    eq(clampZoom(NaN), 1);
    eq(clampZoom(Infinity), 1);
    eq(clampZoom('x'), 1);

    /* pixelToGrid / gridToPixel 互逆 */
    var view = { x: 100, y: -50, zoom: 1.5 };
    var px = gridToPixel(2, 3, view);
    near(px.x, 100 + 2 * 24 * 1.5, 1e-9, 'gridToPixel x');
    near(px.y, -50 + 3 * 24 * 1.5, 1e-9, 'gridToPixel y');
    var g = pixelToGrid(px, view);
    near(g.x, 2, 1e-9, 'pixelToGrid x');
    near(g.y, 3, 1e-9, 'pixelToGrid y');
    var g10 = pixelToGrid({ x: 130, y: 80 }, { x: 10, y: 20, zoom: 2 }, 10);
    near(g10.x, 120 / 20, 1e-9, 'cell=10 x');
    near(g10.y, 60 / 20, 1e-9, 'cell=10 y');

    /* zoomAtPoint：指针下格点在缩放前后不动 */
    function checkFixed(v, nextZoom, point, msg) {
      var before = pixelToGrid(point, v);
      var next = zoomAtPoint(v, nextZoom, point);
      var after = pixelToGrid(point, next);
      near(after.x, before.x, 1e-9, msg + ' x 格点不动');
      near(after.y, before.y, 1e-9, msg + ' y 格点不动');
      return next;
    }
    var v0 = { x: 40, y: -20, zoom: 1 };
    var p0 = { x: 300, y: 180 };
    var n2 = checkFixed(v0, 2, p0, '放大');
    eq(n2.zoom, 2);
    near(n2.x, -220, 1e-9, '放大后 x');
    near(n2.y, -220, 1e-9, '放大后 y');
    var nh = checkFixed(v0, 0.5, p0, '缩小');
    eq(nh.zoom, 0.5);
    var nMax = checkFixed({ x: 12, y: -8, zoom: 1.5 }, 10, { x: 120, y: 240 }, '上界钳制');
    eq(nMax.zoom, 4);
    var nMin = checkFixed({ x: -10, y: 30, zoom: 2 }, 0.01, { x: 400, y: 100 }, '下界钳制');
    eq(nMin.zoom, 0.25);
    var nBad = checkFixed({ x: 5, y: 6, zoom: 2 }, NaN, { x: 200, y: 100 }, '非法 zoom 回 1');
    eq(nBad.zoom, 1);
    var same = zoomAtPoint({ x: 7, y: 8, zoom: 1.5 }, 1.5, { x: 30, y: 40 });
    eq(same, { x: 7, y: 8, zoom: 1.5 });

    /* 平移 */
    eq(panBy({ x: 5, y: -3, zoom: 1.5 }, 10, 4), { x: 15, y: 1, zoom: 1.5 });

    /* fitContent：无内容回原点；有内容居中 + 钳制 */
    eq(fitContent([], { width: 800, height: 600 }), { x: 0, y: 0, zoom: 1 });
    var single = fitContent([{ x: 0, y: 0, w: 10, h: 10 }], { width: 800, height: 600 }, { padding: 24, cell: 24 });
    near(single.zoom, 552 / 240, 1e-9, 'fit zoom');
    near(single.x, 400 - 5 * 24 * single.zoom, 1e-9, 'fit center x');
    near(single.y, 300 - 5 * 24 * single.zoom, 1e-9, 'fit center y');
    near(single.y + 0 * 24 * single.zoom, 24, 1e-9, 'fit 上边距');
    var fitMax = fitContent([{ x: 0, y: 0, w: 1, h: 1 }], { width: 1000, height: 1000 });
    eq(fitMax, { x: 452, y: 452, zoom: 4 });
    var fitMin = fitContent([{ x: 0, y: 0, w: 1000, h: 1000 }], { width: 800, height: 600 });
    eq(fitMin, { x: -2600, y: -2700, zoom: 0.25 });
    var fitNeg = fitContent([{ x: -10, y: -5, w: 10, h: 5 }], { width: 800, height: 600 });
    near(fitNeg.zoom, 752 / 240, 1e-9, '负坐标 fit zoom');
    near(fitNeg.x + (-5) * 24 * fitNeg.zoom, 400, 1e-9, '负坐标 fit 居中 x');
    near(fitNeg.y + (-2.5) * 24 * fitNeg.zoom, 300, 1e-9, '负坐标 fit 居中 y');
  });

  await ta('T-73 指针中心缩放接入（DOM 桩）：Ctrl/⌘+滚轮绕指针缩放并钳制、普通滚轮平移不改 zoom', async function () {
    await withFakeBrowser(async function (b) {
      makeCanvasFixture({});
      var r = await openCanvasReader(b, 'p_canvas');
      var mod = r.mod, el = r.el;
      var canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = function () {
        return { left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 };
      };
      var layer = el.querySelector('#plrStickyLayer');
      eq(parseTransform(layer), { x: 0, y: 0, zoom: 1 });

      var prevented = 0;
      fireListeners(canvasEl, 'wheel', {
        ctrlKey: true, metaKey: false, deltaY: -100, deltaX: 0,
        clientX: 300, clientY: 180, target: canvasEl,
        preventDefault: function () { prevented++; },
      });
      eq(prevented, 1);
      var tf = parseTransform(layer);
      must(tf.zoom > 1 && tf.zoom <= 4, 'Ctrl+滚轮应放大：' + JSON.stringify(tf));
      near((300 - tf.x) / (24 * tf.zoom), 300 / 24, 1e-6, 'x 格点不动');
      near((180 - tf.y) / (24 * tf.zoom), 180 / 24, 1e-6, 'y 格点不动');
      eq(el.querySelector('#plrZoomPct').textContent, Math.round(tf.zoom * 100) + '%');

      /* 上界钳制：连续 Ctrl+滚轮放大到上界，指针下格点仍不动 */
      var gx = (300 - tf.x) / (24 * tf.zoom);
      var gy = (180 - tf.y) / (24 * tf.zoom);
      for (var zi = 0; zi < 12; zi++) {
        fireListeners(canvasEl, 'wheel', {
          ctrlKey: false, metaKey: true, deltaY: -100000, deltaX: 0,
          clientX: 300, clientY: 180, target: canvasEl, preventDefault: function () {},
        });
      }
      tf = parseTransform(layer);
      eq(tf.zoom, 4);
      near((300 - tf.x) / (24 * 4), gx, 1e-6, '上界缩放后 x 格点不动');
      near((180 - tf.y) / (24 * 4), gy, 1e-6, '上界缩放后 y 格点不动');

      /* 下界钳制 */
      gx = (100 - tf.x) / (24 * tf.zoom);
      gy = (100 - tf.y) / (24 * tf.zoom);
      for (var zo = 0; zo < 30; zo++) {
        fireListeners(canvasEl, 'wheel', {
          ctrlKey: true, metaKey: false, deltaY: 100000, deltaX: 0,
          clientX: 100, clientY: 100, target: canvasEl, preventDefault: function () {},
        });
      }
      tf = parseTransform(layer);
      eq(tf.zoom, 0.25);
      near((100 - tf.x) / (24 * 0.25), gx, 1e-6, '下界缩放后 x 格点不动');
      near((100 - tf.y) / (24 * 0.25), gy, 1e-6, '下界缩放后 y 格点不动');

      /* 普通滚轮：平移（deltaX/deltaY 取反），zoom 不变 */
      var beforePan = parseTransform(layer);
      var panPrevented = 0;
      fireListeners(canvasEl, 'wheel', {
        ctrlKey: false, metaKey: false, deltaX: 24, deltaY: 48,
        clientX: 100, clientY: 100, target: canvasEl,
        preventDefault: function () { panPrevented++; },
      });
      eq(panPrevented, 1);
      var afterPan = parseTransform(layer);
      near(afterPan.x, beforePan.x - 24, 1e-9, '滚轮平移 x');
      near(afterPan.y, beforePan.y - 48, 1e-9, '滚轮平移 y');
      eq(afterPan.zoom, beforePan.zoom);

      /* 便利贴内容区滚动不被画布抢 */
      var beforeScroll = parseTransform(layer);
      var scrollPrevented = 0;
      var scrollEl = { tagName: 'DIV', scrollHeight: 500, clientHeight: 100, isContentEditable: false };
      var scrollTarget = { closest: function () { return scrollEl; } };
      fireListeners(canvasEl, 'wheel', {
        ctrlKey: false, metaKey: false, deltaX: 0, deltaY: 80,
        target: scrollTarget, preventDefault: function () { scrollPrevented++; },
      });
      eq(scrollPrevented, 0, '内容区滚动不应被 preventDefault');
      eq(parseTransform(layer), beforeScroll, '内容区滚动不应平移画布');

      await mod.closeReader();
      await drain(4);
    });
  });

  await ta('T-74 滚轮与空格平移（DOM 桩）：拖空白平移、空格+拖动平移、拖便利贴仍移动便利贴、输入框不抢空格', async function () {
    await withFakeBrowser(async function (b) {
      var layout = {
        schema: 'paper-layout/1', paper: 'p_canvas', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_s: { x: 2, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T0',
      };
      makeCanvasFixture({
        notes: [makeSummaryNote('p_canvas', 'pn_s', 'sticky body')],
        layout: layout,
      });
      var r = await openCanvasReader(b, 'p_canvas');
      var mod = r.mod, el = r.el;
      var canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = function () {
        return { left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 };
      };
      var layer = el.querySelector('#plrStickyLayer');
      var card = layer._children.find(function (c) { return c.dataset.note === 'pn_s'; });
      must(!!card, '便利贴未渲染');

      /* 拖空白处平移 */
      fireListeners(canvasEl, 'pointerdown', {
        target: canvasEl, button: 0, clientX: 100, clientY: 100, preventDefault: function () {},
      });
      b.emitWin('pointermove', { clientX: 140, clientY: 120 });
      var tf = parseTransform(layer);
      near(tf.x, 40, 1e-9, '拖空白平移 x');
      near(tf.y, 20, 1e-9, '拖空白平移 y');
      eq(tf.zoom, 1);
      b.emitWin('pointerup', {});
      eq(canvasEl.classList.contains('panning'), false);

      /* 回到原点后：空格 + 拖动平移 */
      el.querySelector('#plrZoomReset').onclick();
      eq(parseTransform(layer), { x: 0, y: 0, zoom: 1 });
      var spacePrevented = 0;
      b.emitDoc('keydown', {
        key: ' ', code: 'Space', target: b.dom.body,
        preventDefault: function () { spacePrevented++; },
      });
      eq(spacePrevented, 1);
      fireListeners(canvasEl, 'pointerdown', {
        target: canvasEl, button: 0, clientX: 200, clientY: 150, preventDefault: function () {},
      });
      must(canvasEl.classList.contains('space-panning'), '空格拖动未标记 space-panning');
      b.emitWin('pointermove', { clientX: 230, clientY: 170 });
      tf = parseTransform(layer);
      near(tf.x, 30, 1e-9, '空格平移 x');
      near(tf.y, 20, 1e-9, '空格平移 y');
      b.emitWin('pointerup', {});
      eq(canvasEl.classList.contains('space-panning'), false);

      /* 空格仍按住时拖便利贴：移动便利贴，不平移画布 */
      var beforeSticky = parseTransform(layer);
      dragHead(b, card, { x: 300, y: 300 }, { x: 324, y: 300 });
      eq(card.style.left, (3 * 24) + 'px', '拖便利贴 x');
      eq(card.style.top, (1 * 24) + 'px', '拖便利贴 y');
      eq(parseTransform(layer), beforeSticky, '拖便利贴不应平移画布');
      b.emitWin('pointerup', {});
      b.emitDoc('keyup', { key: ' ', code: 'Space' });

      /* 输入框里的空格不触发空格平移/不 preventDefault */
      var input = b.doc.createElement('input');
      input.type = 'text';
      var inputPrevented = 0;
      b.emitDoc('keydown', {
        key: ' ', code: 'Space', target: input,
        preventDefault: function () { inputPrevented++; },
      });
      eq(inputPrevented, 0);

      await mod.closeReader();
      await drain(4);
    });
  });

  await ta('T-75 缩放控件与快捷键（DOM 桩）：−/百分比/+/适应内容/回到原点；+ - 0 1；输入框/编辑器焦点不触发', async function () {
    await withFakeBrowser(async function (b) {
      var layout = {
        schema: 'paper-layout/1', paper: 'p_canvas', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_z: { x: 2, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T0',
      };
      makeCanvasFixture({ notes: [makeSummaryNote('p_canvas', 'pn_z', 'zoom body')], layout: layout });
      var r = await openCanvasReader(b, 'p_canvas');
      var mod = r.mod, el = r.el;
      var canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = function () {
        return { left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 };
      };
      var layer = el.querySelector('#plrStickyLayer');
      eq(parseTransform(layer), { x: 0, y: 0, zoom: 1 });
      eq(el.querySelector('#plrZoomPct').textContent, '100%');

      /* + 按钮：围绕视口中心放大 1.25 */
      el.querySelector('#plrZoomIn').onclick();
      var tf = parseTransform(layer);
      near(tf.zoom, 1.25, 1e-9, '放大按钮 zoom');
      near((320 - tf.x) / (24 * tf.zoom), 320 / 24, 1e-6, '放大围绕中心 x');
      near((240 - tf.y) / (24 * tf.zoom), 240 / 24, 1e-6, '放大围绕中心 y');
      eq(el.querySelector('#plrZoomPct').textContent, '125%');

      /* − 按钮：还原到 100% */
      el.querySelector('#plrZoomOut').onclick();
      tf = parseTransform(layer);
      near(tf.zoom, 1, 1e-9, '缩小按钮 zoom');
      near(tf.x, 0, 1e-8, '缩小按钮 x');
      near(tf.y, 0, 1e-8, '缩小按钮 y');
      eq(el.querySelector('#plrZoomPct').textContent, '100%');

      /* 适应内容：单张 6×5 便利贴在 640×480 视口按 padding=24 居中，zoom=3.6 */
      el.querySelector('#plrZoomFit').onclick();
      tf = parseTransform(layer);
      near(tf.zoom, 3.6, 1e-9, '适应内容 zoom');
      near(tf.x, -112, 1e-9, '适应内容 x');
      near(tf.y, -62.4, 1e-9, '适应内容 y');
      eq(el.querySelector('#plrZoomPct').textContent, '360%');

      /* 点百分比：缩放重置为 100% */
      el.querySelector('#plrZoomPct').onclick();
      tf = parseTransform(layer);
      near(tf.zoom, 1, 1e-9, '百分比点击回 100%');
      eq(el.querySelector('#plrZoomPct').textContent, '100%');

      /* 回到原点 */
      el.querySelector('#plrZoomReset').onclick();
      eq(parseTransform(layer), { x: 0, y: 0, zoom: 1 });
      eq(el.querySelector('#plrZoomPct').textContent, '100%');

      /* 快捷键 + / = / - / 0 / 1 */
      var prevented = 0;
      b.emitDoc('keydown', { key: '+', target: b.dom.body, preventDefault: function () { prevented++; } });
      eq(prevented, 1);
      near(parseTransform(layer).zoom, 1.25, 1e-9, '+ 快捷键');
      b.emitDoc('keydown', { key: '=', target: b.dom.body, preventDefault: function () {} });
      near(parseTransform(layer).zoom, 1.25 * 1.25, 1e-9, '= 快捷键');
      b.emitDoc('keydown', { key: '-', target: b.dom.body, preventDefault: function () {} });
      near(parseTransform(layer).zoom, 1.25, 1e-9, '- 快捷键');
      b.emitDoc('keydown', { key: '0', target: b.dom.body, preventDefault: function () {} });
      near(parseTransform(layer).zoom, 3.6, 1e-9, '0 适应内容');
      b.emitDoc('keydown', { key: '1', target: b.dom.body, preventDefault: function () {} });
      eq(parseTransform(layer), { x: 0, y: 0, zoom: 1 }, '1 回原点 100%');

      /* 焦点在输入框/编辑器：快捷键不触发 */
      var input = b.doc.createElement('input');
      input.type = 'text';
      b.dom.document.activeElement = input;
      var guardPrevented = 0;
      b.emitDoc('keydown', { key: '+', target: input, preventDefault: function () { guardPrevented++; } });
      eq(guardPrevented, 0);
      eq(parseTransform(layer), { x: 0, y: 0, zoom: 1 }, '输入框焦点不应缩放');
      var ta = b.doc.createElement('textarea');
      b.dom.document.activeElement = ta;
      b.emitDoc('keydown', { key: '+', target: b.dom.body, preventDefault: function () { guardPrevented++; } });
      eq(guardPrevented, 0);
      eq(parseTransform(layer), { x: 0, y: 0, zoom: 1 }, '编辑器焦点不应缩放');
      b.dom.document.activeElement = null;

      /* Ctrl/⌘ 组合不抢浏览器快捷键 */
      b.emitDoc('keydown', {
        key: '+', ctrlKey: true, target: b.dom.body, preventDefault: function () { guardPrevented++; },
      });
      eq(guardPrevented, 0);
      eq(parseTransform(layer), { x: 0, y: 0, zoom: 1 });

      await mod.closeReader();
      await drain(4);
    });
  });

  await ta('T-76 客户端边界钳制：负坐标允许并保存，x/y 钳制 [-20000,20000]，w/h 钳制 [3,200]×[2,200]，z 钳制 [0,1e9]', function () {
    eq(COORD_MIN, -20000);
    eq(COORD_MAX, 20000);
    eq(SIZE_MIN_W, 3);
    eq(SIZE_MIN_H, 2);
    eq(SIZE_MAX, 200);
    eq(Z_INDEX_MIN, 0);
    eq(Z_INDEX_MAX, 1e9);
    eq(DEFAULT_STICKY, { w: 6, h: 5 });

    eq(clampStickyPosition(-8, -5), { x: -8, y: -5 });
    eq(clampStickyPosition(-20001, 20001), { x: -20000, y: 20000 });
    eq(clampStickyPosition(30000, -30000), { x: 20000, y: -20000 });
    eq(clampStickyPosition(NaN, Infinity), { x: 0, y: 20000 });

    eq(clampStickySize(1, 1), { w: 3, h: 2 });
    eq(clampStickySize(500, 500), { w: 200, h: 200 });
    eq(clampStickySize(6, 5), { w: 6, h: 5 });
    eq(clampStickySize(NaN, NaN), { w: 6, h: 5 });
    eq(clampStickySize(Infinity, -Infinity), { w: 200, h: 2 });

    eq(clampStickyEntry({ x: -30000, y: 30000, w: 1, h: 999, z: -5, open: 1 }),
      { x: -20000, y: 20000, w: 3, h: 200, z: 0, open: true });
    eq(clampStickyEntry({ x: 1, y: 2 }),
      { x: 1, y: 2, w: 6, h: 5, z: 1, open: false });
    eq(clampStickyEntry({ x: -8, y: 3, w: 6, h: 5, z: 1000000001, open: true }),
      { x: -8, y: 3, w: 6, h: 5, z: 1e9, open: true });

    eq(normalizeLayoutClient(null),
      { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: null });
    var norm = normalizeLayoutClient({
      canvas: { x: -12.5, y: 48, zoom: 0.1 },
      notes: {
        a: { x: -8, y: 3, w: 6, h: 5, z: 4, open: true, unknown: 'x' },
        b: { x: 2, y: 2, w: 1, h: 1, z: -3, open: false },
        c: 'bad',
      },
      updatedAt: 'T1',
    });
    eq(norm, {
      canvas: { x: -12.5, y: 48, zoom: 0.25 },
      notes: {
        a: { x: -8, y: 3, w: 6, h: 5, z: 4, open: true },
        b: { x: 2, y: 2, w: 3, h: 2, z: 0, open: false },
      },
      updatedAt: 'T1',
    });
    eq(normalizeLayoutClient({ canvas: { x: 1, y: 2, zoom: 8 } }).canvas.zoom, 4);
    eq(normalizeLayoutClient({ canvas: { x: 1, y: 2, zoom: 0 } }).canvas.zoom, 1);
    eq(normalizeLayoutClient({ canvas: { x: 1, y: 2, zoom: -2 } }).canvas.zoom, 1);
    eq(normalizeLayoutClient({ canvas: { x: 1, y: 2, zoom: 0.5 } }).canvas.zoom, 0.5);
  });

  await ta('T-76 负坐标拖动保存恢复与边界钳制（DOM 桩）：拖到原点左上方保存 200、重开位置恢复、越界钳到 ±20000', async function () {
    await withFakeBrowser(async function (b) {
      var layout = {
        schema: 'paper-layout/1', paper: 'p_canvas', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_a: { x: 2, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: 'T0',
      };
      var fixture = makeCanvasFixture({
        notes: [
          makeSummaryNote('p_canvas', 'pn_a', 'alpha'),
          makeSummaryNote('p_canvas', 'pn_b', 'beta'),
        ],
        layout: layout,
      });
      var r = await openCanvasReader(b, 'p_canvas');
      var mod = r.mod, el = r.el;
      var layer = el.querySelector('#plrStickyLayer');
      var cardA = layer._children.find(function (c) { return c.dataset.note === 'pn_a'; });
      must(!!cardA, '便利贴 pn_a 未渲染');
      eq(cardA.style.left, (2 * 24) + 'px');
      eq(cardA.style.top, (1 * 24) + 'px');

      /* 左上拖 4 格/2 格到 (-2,-1)：允许负坐标 */
      dragHead(b, cardA, { x: 100, y: 100 }, { x: 100 - 4 * 24, y: 100 - 2 * 24 });
      eq(cardA.style.left, (-2 * 24) + 'px', '负坐标 x');
      eq(cardA.style.top, (-1 * 24) + 'px', '负坐标 y');
      b.emitWin('pointerup', {});
      await mod.closeReader();
      await drain(4);
      must(fixture.server.puts.length >= 1, '负坐标布局未保存');
      var saved = fixture.server.puts[fixture.server.puts.length - 1];
      eq(saved.notes.pn_a, { x: -2, y: -1, w: 6, h: 5, z: 1, open: true });

      /* 重开：位置从服务端恢复 */
      var r2 = await openCanvasReader(b, 'p_canvas');
      var layer2 = r2.el.querySelector('#plrStickyLayer');
      var cardAgain = layer2._children.find(function (c) { return c.dataset.note === 'pn_a'; });
      must(!!cardAgain, '重开后便利贴 pn_a 未渲染');
      eq(cardAgain.style.left, (-2 * 24) + 'px', '重开恢复负坐标 x');
      eq(cardAgain.style.top, (-1 * 24) + 'px', '重开恢复负坐标 y');

      /* 继续往左上方拖远：客户端钳制 [-20000,20000] */
      dragHead(b, cardAgain, { x: 0, y: 0 }, { x: -10000000, y: 10000000 });
      eq(cardAgain.style.left, (-20000 * 24) + 'px', '客户端钳制 x 下界');
      eq(cardAgain.style.top, (20000 * 24) + 'px', '客户端钳制 y 上界');
      b.emitWin('pointerup', {});
      await r2.mod.closeReader();
      await drain(4);
      var saved2 = fixture.server.puts[fixture.server.puts.length - 1];
      eq(saved2.notes.pn_a, { x: -20000, y: 20000, w: 6, h: 5, z: 1, open: true });
    });
  });

  await ta('T-77 贴齐比较：边与中线 1 格内吸附、阈值外不吸附、guides 垂直/水平线正确、结果保持整数格', function () {
    /* 边吸附：移动左边 10 距其他右边 11 一格 -> 吸到 11 */
    eq(snapStickyRect({ x: 10, y: 20, w: 6, h: 5 }, [{ x: 2, y: 40, w: 9, h: 5 }]),
      { x: 11, y: 20, guides: { vertical: [11], horizontal: [] } });
    /* 反向边吸附 */
    eq(snapStickyRect({ x: 12, y: 20, w: 6, h: 5 }, [{ x: 2, y: 40, w: 9, h: 5 }]),
      { x: 11, y: 20, guides: { vertical: [11], horizontal: [] } });
    /* 阈值外（2 格）不吸附 */
    eq(snapStickyRect({ x: 13, y: 20, w: 6, h: 5 }, [{ x: 2, y: 40, w: 9, h: 5 }]),
      { x: 13, y: 20, guides: { vertical: [], horizontal: [] } });
    /* 可选阈值 2 */
    eq(snapStickyRect({ x: 13, y: 20, w: 6, h: 5 }, [{ x: 2, y: 40, w: 9, h: 5 }], { threshold: 2 }),
      { x: 11, y: 20, guides: { vertical: [11], horizontal: [] } });

    /* 并列时边优先于中线：右边对齐 +1（边）压过中心对齐 -1（中线） */
    eq(snapStickyRect({ x: 5, y: 40, w: 6, h: 5 }, [{ x: 2, y: 60, w: 10, h: 5 }]),
      { x: 6, y: 40, guides: { vertical: [12], horizontal: [] } });
    /* 并列同优先时按 others 顺序：第一个 other 的 -1 胜出 */
    eq(snapStickyRect({ x: 10, y: 40, w: 6, h: 5 }, [
      { x: 2, y: 60, w: 7, h: 5 },
      { x: 11, y: 60, w: 6, h: 5 },
    ]), { x: 9, y: 40, guides: { vertical: [9], horizontal: [] } });

    /* 中线吸附（整数格结果，参考线可 .5） */
    eq(snapStickyRect({ x: 13, y: 40, w: 4, h: 5 }, [{ x: 10, y: 60, w: 10, h: 5 }]),
      { x: 13, y: 40, guides: { vertical: [15], horizontal: [] } });
    eq(snapStickyRect({ x: 12, y: 40, w: 5, h: 5 }, [{ x: 10, y: 60, w: 9, h: 5 }]),
      { x: 12, y: 40, guides: { vertical: [14.5], horizontal: [] } });
    /* 对齐会落到半格（非整数格）时拒绝该候选，保持整数格 */
    eq(snapStickyRect({ x: 13, y: 40, w: 4, h: 5 }, [{ x: 10, y: 60, w: 9, h: 5 }]),
      { x: 13, y: 40, guides: { vertical: [], horizontal: [] } });

    /* 水平参考线（含 .5） */
    eq(snapStickyRect({ x: 10, y: 10, w: 6, h: 5 }, [{ x: 40, y: 9, w: 6, h: 5 }]),
      { x: 10, y: 9, guides: { vertical: [], horizontal: [9, 11.5, 14] } });

    /* 无其他便利贴 */
    eq(snapStickyRect({ x: 2, y: 1, w: 6, h: 5 }, []),
      { x: 2, y: 1, guides: { vertical: [], horizontal: [] } });

    /* 结果始终为整数格 */
    var samples = [
      snapStickyRect({ x: 10, y: 20, w: 6, h: 5 }, [{ x: 2, y: 40, w: 9, h: 5 }]),
      snapStickyRect({ x: 13, y: 40, w: 4, h: 5 }, [{ x: 10, y: 60, w: 10, h: 5 }]),
      snapStickyRect({ x: 10, y: 10, w: 6, h: 5 }, [{ x: 40, y: 9, w: 6, h: 5 }]),
    ];
    samples.forEach(function (s) {
      must(Number.isInteger(s.x) && Number.isInteger(s.y), '贴齐结果必须为整数格：' + JSON.stringify(s));
    });
  });

  await ta('T-77 对齐参考线显示与松手消失（DOM 桩）：拖动吸附到其他便利贴边并在 #plrGuides 显示线、松手清空', async function () {
    await withFakeBrowser(async function (b) {
      var layout = {
        schema: 'paper-layout/1', paper: 'p_canvas', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_g1: { x: 2, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_g2: { x: 10, y: 10, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: 'T0',
      };
      makeCanvasFixture({
        notes: [
          makeSummaryNote('p_canvas', 'pn_g1', 'one'),
          makeSummaryNote('p_canvas', 'pn_g2', 'two'),
        ],
        layout: layout,
      });
      var r = await openCanvasReader(b, 'p_canvas');
      var mod = r.mod, el = r.el;
      var layer = el.querySelector('#plrStickyLayer');
      var guidesEl = el.querySelector('#plrGuides');
      var card = layer._children.find(function (c) { return c.dataset.note === 'pn_g1'; });
      must(!!card, '便利贴 pn_g1 未渲染');
      /* 拖到原始格 x=9（距 pn_g2 左边 10 一格），应吸附到 10 并显示垂直参考线 */
      dragHead(b, card, { x: 100, y: 100 }, { x: 100 + 7 * 24, y: 100 });
      eq(card.style.left, (10 * 24) + 'px', '吸附后便利贴左边');
      must(/plr-guide-v/.test(guidesEl.innerHTML), '拖动时应显示垂直参考线：' + guidesEl.innerHTML);
      must(guidesEl.innerHTML.indexOf('left:240px') >= 0, '参考线应在 x=10 格（240px）：' + guidesEl.innerHTML);
      must(!/plr-guide-h/.test(guidesEl.innerHTML), 'y 未吸附不应显示水平参考线');
      b.emitWin('pointerup', {});
      eq(guidesEl.innerHTML, '', '松手后参考线应消失');
      await mod.closeReader();
      await drain(4);
    });
  });

  await ta('T-78 默认槽位扫描：连续展开 10 条生成 10 个互不重叠槽位、同 occupied 结果确定、避让任意已有条目', function () {
    eq(DEFAULT_STICKY, { w: 6, h: 5 });
    eq([SLOT_COLS, SLOT_COL_PITCH, SLOT_ROW_PITCH], [3, 7, 6]);
    eq(SLOT_ORIGIN, { x: 2, y: 1 });
    eq(findFreeSlot([]), { x: 2, y: 1 });

    var seq = [];
    var occupied = [];
    for (var i = 0; i < 10; i++) {
      var slot = findFreeSlot(occupied, { w: 6, h: 5 });
      seq.push(slot);
      occupied.push({ x: slot.x, y: slot.y, w: 6, h: 5 });
    }
    eq(seq, [
      { x: 2, y: 1 }, { x: 9, y: 1 }, { x: 16, y: 1 },
      { x: 2, y: 7 }, { x: 9, y: 7 }, { x: 16, y: 7 },
      { x: 2, y: 13 }, { x: 9, y: 13 }, { x: 16, y: 13 },
      { x: 2, y: 19 },
    ]);
    for (var a = 0; a < seq.length; a++) {
      for (var c = a + 1; c < seq.length; c++) {
        var ra = { x: seq[a].x, y: seq[a].y, w: 6, h: 5 };
        var rb = { x: seq[c].x, y: seq[c].y, w: 6, h: 5 };
        must(!(ra.x < rb.x + rb.w && ra.x + ra.w > rb.x &&
          ra.y < rb.y + rb.h && ra.y + ra.h > rb.y), '默认槽位重叠：' + JSON.stringify([seq[a], seq[c]]));
      }
    }
    /* 同一 occupied 输入结果确定；对象形状（layout.notes）与数组一致；收起条目也避让 */
    eq(findFreeSlot([{ x: 2, y: 1, w: 6, h: 5 }]), { x: 9, y: 1 });
    eq(findFreeSlot({ a: { x: 2, y: 1, w: 6, h: 5, z: 1, open: false } }), { x: 9, y: 1 });
    eq(findFreeSlot({
      a: { x: 2, y: 1, w: 6, h: 5, z: 1, open: false },
      b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
    }), { x: 16, y: 1 });

    /* 避让任意已有条目（尺寸/位置不按槽位） */
    eq(findFreeSlot([{ x: 2, y: 1, w: 10, h: 5 }]), { x: 16, y: 1 });
    eq(findFreeSlot([{ x: 0, y: 0, w: 100, h: 100 }]), { x: 2, y: 103 });
    eq(findFreeSlot([{ x: -8, y: -5, w: 6, h: 5 }]), { x: 2, y: 1 });
    /* 自定义列数/起点/间距 */
    eq(findFreeSlot([{ x: 2, y: 1, w: 6, h: 5 }], { cols: 1 }), { x: 2, y: 7 });
    eq(findFreeSlot([], { originX: 10, originY: 20, colPitch: 8, rowPitch: 6 }), { x: 10, y: 20 });
  });

  await ta('T-83 展开本页全部/全部收起（DOM 桩）：本页笔记全部展开不重叠、全部收起清空便利贴保留纸团并保存 open:false', async function () {
    await withFakeBrowser(async function (b) {
      var paper = makePaper('p_canvas', 'Canvas paper');
      var n1 = makeAnchoredNote('p_canvas', 'pn_p1', 'p1', { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q1' });
      var n2 = makeAnchoredNote('p_canvas', 'pn_p2', 'p2', { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q2' });
      var n3 = makeAnchoredNote('p_canvas', 'pn_p3', 'p3', { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q3' });
      var n4 = makeAnchoredNote('p_canvas', 'pn_p4', 'p4', { page: 2, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q4' });
      var layout = {
        schema: 'paper-layout/1', paper: 'p_canvas', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {}, updatedAt: 'T0',
      };
      var fixture = makeCanvasFixture({ notes: [n1, n2, n3, n4], layout: layout });
      var r = await openCanvasReader(b, 'p_canvas');
      var mod = r.mod, el = r.el;
      var layer = el.querySelector('#plrStickyLayer');
      var balls = el.querySelector('#plrBalls');
      eq(layer._children.length, 0, '初始不应展开便利贴');

      el.querySelector('#plrExpandAll').onclick();
      eq(layer._children.length, 3, '应只展开本页 3 条笔记');
      var pos = {};
      layer._children.forEach(function (c) {
        pos[c.dataset.note] = { left: c.style.left, top: c.style.top, width: c.style.width, height: c.style.height };
      });
      eq(pos, {
        pn_p1: { left: '48px', top: '24px', width: '144px', height: '120px' },
        pn_p2: { left: '216px', top: '24px', width: '144px', height: '120px' },
        pn_p3: { left: '384px', top: '24px', width: '144px', height: '120px' },
      });
      var ballsHtml = balls.innerHTML;
      eq((ballsHtml.match(/class="plr-ball"/g) || []).length, 4, '纸团应保留 4 个');

      el.querySelector('#plrCollapseAll').onclick();
      eq(layer._children.length, 0, '全部收起后便利贴清空');
      eq(balls.innerHTML, ballsHtml, '全部收起后纸团保留');
      await mod.closeReader();
      await drain(4);
      var saved = fixture.server.puts[fixture.server.puts.length - 1];
      must(!!saved, '全部收起后布局未保存');
      eq(saved.notes.pn_p1, { x: 2, y: 1, w: 6, h: 5, z: 1, open: false });
      eq(saved.notes.pn_p2, { x: 9, y: 1, w: 6, h: 5, z: 2, open: false });
      eq(saved.notes.pn_p3, { x: 16, y: 1, w: 6, h: 5, z: 3, open: false });
      eq(saved.notes.pn_p4, undefined, '未展开的本页外笔记不应写布局');
    });
  });
}
