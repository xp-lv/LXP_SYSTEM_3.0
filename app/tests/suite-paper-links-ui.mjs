/* 切片 2 关系界面 / 本地恢复（K-33、K-34、K-35、K-41）
   T-58、T-59(UI)、T-64(UI)、T-66、T-67、T-69、T-70、T-71、T-72、T-81、T-82
   纯函数、状态机与 DOM 桩；不触碰真实 paper-library/ 与 app/data/。 */
import {
  LINK_TYPES, LINK_LABEL_MAX, LINK_TYPE_META, stickyRect, linkEndpoints, linkPathD,
  linkMidpoint, hitTestSticky, validateDropTarget, findDuplicateLink, hiddenLinkBadges,
  buildLinkRenderModel, createFrameMonitor,
} from '../src/paper-link-model.js';
import {
  LINK_MAX_RETRIES, LINK_WRITE_TIMEOUT_MS, LINK_READ_TIMEOUT_MS, UNDO_DELETE_WINDOW_MS,
  linkRetryDelay, isLinkRetryableError, createLinkSaver,
} from '../src/paper-links-save.js';
import {
  RECOVER_KEY_PREFIX, DRAFT_KEY_PREFIX, RECOVERY_THROTTLE_MS, RECOVERY_TTL_MS,
  RECOVERY_MAX_BYTES, createLocalRecovery,
} from '../src/paper-local-recovery.js';
import { createLabelElement, createLinksUI } from '../src/paper-links-ui.js';
import fs from 'node:fs';
import {
  tick, drain, deferred, mkRes, makeLocalStorage, makePaper, makeSummaryNote, makeAnchoredNote,
  makeScheduler, withFakeBrowser,
} from './helpers-paper-ui.mjs';

function TaskError(msg) { throw new Error(msg); }
function must(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }
function fireInput(el) {
  const ls = el && el._listeners && el._listeners.get('input');
  if (ls && ls.length) ls.forEach(fn => fn({ target: el }));
}
async function waitForCond(cond, ms) {
  const end = Date.now() + (ms || 1500);
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise(r => setTimeout(r, 10));
  }
  return cond();
}
async function openReaderAndWait(b, mod, paperId, title, focusNoteId) {
  mod.openReader(paperId, focusNoteId);
  let el = null;
  for (let i = 0; i < 60 && !el; i++) {
    await tick();
    el = b.dom.body._children.find(c => c.className === 'plr-overlay');
    if (el && title && el.querySelector('#plrTitle').textContent !== title) el = null;
  }
  must(!!el, '阅读器未加载：' + paperId + ' / ' + (title || ''));
  return el;
}
function toastTexts(b) {
  const wrap = b.dom.body._children.find(c => c.className === 'toast-wrap');
  if (!wrap) return [];
  return wrap._children.map(t => (t._children || []).map(c => c.textContent || '').join(''));
}

export async function run(T) {
  const ta = T.ta;
  const eq = T.eq;

  await ta('T-66 连线端点与路径计算：端点落在相对边上、路径/中点随矩形与视图更新、渲染模型过滤不可见与选中', () => {
    eq(LINK_TYPES, ['supports', 'refutes', 'extends', 'depends', 'cites']);
    eq(LINK_LABEL_MAX, 200);
    eq(LINK_TYPE_META.supports.color, '#4CC38A');
    eq(LINK_TYPE_META.refutes.color, '#E06C75');
    eq(LINK_TYPE_META.extends.color, '#6FA8DC');
    eq(LINK_TYPE_META.depends.color, '#D9A13E');
    eq(LINK_TYPE_META.cites.color, '#9AA3B2');

    /* stickyRect：格 -> 画布视口坐标 */
    const st = { x: 2, y: 1, w: 6, h: 5 };
    const view = { x: 10, y: 20, zoom: 2 };
    const rect = stickyRect(st, view, 24);
    eq(rect.left, 106);
    eq(rect.top, 68);
    eq(rect.width, 288);
    eq(rect.height, 240);
    eq(rect.right, 394);
    eq(rect.bottom, 308);
    const movedView = stickyRect(st, { x: 30, y: 5, zoom: 1 }, 24);
    eq(movedView.left, 78);
    eq(movedView.top, 29);
    eq(movedView.width, 144);

    /* 水平相对边：A 在左，B 在右 */
    const A = { left: 0, top: 0, right: 100, bottom: 80, width: 100, height: 80 };
    const B = { left: 300, top: 40, right: 420, bottom: 160, width: 120, height: 120 };
    const g = linkEndpoints(A, B);
    eq(g.x1, 100);
    eq(g.y1, 40);
    eq(g.x2, 300);
    eq(g.y2, 100);
    must(g.c1x > g.x1 && g.c2x < g.x2, '水平曲线控制点应向两侧拉出');
    must(g.c1y === g.y1 && g.c2y === g.y2, '水平曲线控制点高度应贴住端点');
    const dAB = linkPathD(A, B);
    must(/^M100 40 C/.test(dAB), 'path 形状不符：' + dAB);
    const mid = linkMidpoint(A, B);
    const expectedMid = {
      x: 0.125 * g.x1 + 0.375 * g.c1x + 0.375 * g.c2x + 0.125 * g.x2,
      y: 0.125 * g.y1 + 0.375 * g.c1y + 0.375 * g.c2y + 0.125 * g.y2,
    };
    must(Math.abs(mid.x - expectedMid.x) < 1e-9 && Math.abs(mid.y - expectedMid.y) < 1e-9, '中点不是贝塞尔 t=0.5');
    must(Math.abs(mid.x - 200) < 1e-9 && Math.abs(mid.y - 70) < 1e-9, '水平对称中点错误：' + JSON.stringify(mid));

    /* 垂直相对边：B 在 A 上方时取 A.top 与 B.bottom */
    const V1 = { left: 100, top: 300, right: 220, bottom: 400 };
    const V2 = { left: 120, top: 0, right: 260, bottom: 80 };
    const gv = linkEndpoints(V1, V2);
    eq(gv.y1, 300);
    eq(gv.y2, 80);
    must(gv.x1 >= 100 && gv.x1 <= 220, 'y1 锚点 x 应落在源边内');
    must(gv.x2 >= 120 && gv.x2 <= 260, 'y2 锚点 x 应落在目标边内');
    must(gv.c1y < gv.y1 && gv.c2y > gv.y2, '垂直曲线控制点应沿法线拉出');
    must(gv.c1x === gv.x1 && gv.c2x === gv.x2, '垂直曲线控制点 x 应贴住端点');

    /* 矩形移动/缩放/画布视图变化 -> path 与 midpoint 随之更新 */
    const r1 = { left: 10, top: 10, right: 110, bottom: 90 };
    const r2 = { left: 300, top: 40, right: 420, bottom: 160 };
    const d1 = linkPathD(r1, r2);
    const r1m = { left: 40, top: 70, right: 140, bottom: 150 };
    const d2 = linkPathD(r1m, r2);
    must(d1 !== d2, '移动便利贴后路径未变');
    const r2z = { left: 600, top: 80, right: 840, bottom: 320 };
    must(linkPathD(r1, r2) !== linkPathD(r1, r2z), '缩放便利贴后路径未变');
    const mid2 = linkMidpoint(r1m, r2);
    must(mid.x !== mid2.x || mid.y !== mid2.y, '移动便利贴后中点未变');
    const sv1 = stickyRect({ x: 0, y: 0, w: 6, h: 5 }, { x: 0, y: 0, zoom: 1 }, 24);
    const sv2 = stickyRect({ x: 0, y: 0, w: 6, h: 5 }, { x: 0, y: 0, zoom: 2 }, 24);
    must(linkPathD(sv1, r2) !== linkPathD(sv2, r2), '画布缩放后路径未变');

    /* buildLinkRenderModel：过滤未展开/缺矩形；selected；badges */
    const links = [
      { id: 'l1', from: 'a', to: 'b', type: 'supports', label: '支持', updatedAt: 'x' },
      { id: 'l2', from: 'b', to: 'c', type: 'refutes', label: '', updatedAt: 'x' },
      { id: 'l3', from: 'a', to: 'd', type: 'cites', label: '悬空', updatedAt: 'x' },
      { id: 'l4', from: 'b', to: 'a', type: 'depends', label: '反向', updatedAt: 'x' },
      { id: 'l5', from: 'a', to: 'a', type: 'supports', label: '自环', updatedAt: 'x' },
      { id: 'l6', from: 'c', to: 'b', type: 'extends', label: '', updatedAt: 'x' },
    ];
    const rectsById = {
      a: { left: 0, top: 0, right: 100, bottom: 80 },
      b: { left: 300, top: 40, right: 420, bottom: 160 },
      c: { left: 50, top: 300, right: 150, bottom: 380 },
    };
    const model = buildLinkRenderModel({ links, rectsById, expandedIds: ['a', 'b'], selectedId: 'l1' });
    eq(model.links.map(l => l.id), ['l1', 'l4']);
    eq(model.links[0].selected, true);
    eq(model.links[1].selected, false);
    eq(model.links[0].label, '支持');
    eq(model.links[0].type, 'supports');
    eq(model.links[0].d, linkPathD(rectsById.a, rectsById.b));
    eq(model.links[0].mid, linkMidpoint(rectsById.a, rectsById.b));
    eq(model.links[1].d, linkPathD(rectsById.b, rectsById.a));
    eq(model.badges, {
      b: { count: 2, items: [{ linkId: 'l2', otherId: 'c' }, { linkId: 'l6', otherId: 'c' }] },
      a: { count: 1, items: [{ linkId: 'l3', otherId: 'd' }] },
    });
    const model2 = buildLinkRenderModel({ links, rectsById, expandedIds: ['a', 'b', 'c'], selectedId: null });
    eq(model2.links.map(l => l.id), ['l1', 'l2', 'l4', 'l6']);
    eq(model2.badges, { a: { count: 1, items: [{ linkId: 'l3', otherId: 'd' }] } });
    const model3 = buildLinkRenderModel({ links, rectsById, expandedIds: new Set(['a']), selectedId: null });
    eq(model3.links, []);
    eq(model3.badges, {
      a: { count: 3, items: [
        { linkId: 'l1', otherId: 'b' },
        { linkId: 'l3', otherId: 'd' },
        { linkId: 'l4', otherId: 'b' },
      ] },
    });

    /* scheduleRender 帧合并：多次调用只排一个 rAF；一帧后路径更新 */
    const queue = new Map();
    let rid = 0;
    const ui = createLinksUI({
      elements: { canvasEl: null, svgEl: null, popoverHost: null },
      saver: null,
      getNotes: () => [{ id: 'a' }, { id: 'b' }],
      getLayout: () => ({ notes: { a: { x: 1, y: 1, w: 4, h: 3, open: true }, b: { x: 10, y: 1, w: 4, h: 3, open: true } } }),
      getView: () => ({ x: 0, y: 0, zoom: 1 }),
      getState: () => ({ links: [{ id: 'l1', from: 'a', to: 'b', type: 'supports', label: '' }], corrupt: false }),
      isActive: () => true,
      isBlocked: () => false,
      onToast: () => {},
      requestAnimationFrame: (fn) => { const id = ++rid; queue.set(id, fn); return id; },
      cancelAnimationFrame: (id) => { queue.delete(id); },
    });
    ui.scheduleRender();
    ui.scheduleRender();
    ui.scheduleRender();
    eq(queue.size, 1);
    const fn = Array.from(queue.values())[0];
    queue.clear();
    fn(0);
    ui.destroy();
  });

  await ta('T-67 非法落点判定：自己/空白/已删/已收起/合法；重叠命中取 z 最大；重复连线返回已有 link；拖动取消/提示/类型条', async () => {
    const notes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const stickies = [
      { noteId: 'a', x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
      { noteId: 'b', x: 2, y: 1, w: 6, h: 5, z: 5, open: true },
      { noteId: 'c', x: 10, y: 1, w: 6, h: 5, z: 2, open: false },
    ];
    const view = { x: 0, y: 0, zoom: 1 };
    /* 坐标：a 覆盖 24..168, 24..144；b 覆盖 48..192, 24..144；c 收起（240..384） */
    eq(hitTestSticky({ x: 30, y: 40 }, stickies, view, 24), 'a');
    eq(hitTestSticky({ x: 70, y: 60 }, stickies, view, 24), 'b', '重叠时应取 z 最大');
    eq(hitTestSticky({ x: 260, y: 60 }, stickies, view, 24), null, '已收起便利贴不应被命中');
    eq(hitTestSticky({ x: 500, y: 500 }, stickies, view, 24), null);
    /* 带 cell / view 命中换算 */
    eq(hitTestSticky({ x: 24 * 2 + 5, y: 24 * 2 + 5 }, [{ noteId: 'z', x: 1, y: 1, w: 3, h: 2, z: 1, open: true }], { x: 0, y: 0, zoom: 2 }, 24), 'z');

    eq(validateDropTarget({ fromId: 'a', toId: null, notes, stickies }), { ok: false, code: 'blank' });
    eq(validateDropTarget({ fromId: 'a', toId: '', notes, stickies }), { ok: false, code: 'blank' });
    eq(validateDropTarget({ fromId: 'a', toId: 'deleted', notes, stickies }), { ok: false, code: 'missing' });
    eq(validateDropTarget({ fromId: 'deleted', toId: 'deleted', notes, stickies }), { ok: false, code: 'missing' }, '已删优先于自己');
    eq(validateDropTarget({ fromId: 'a', toId: 'a', notes, stickies }), { ok: false, code: 'self' });
    eq(validateDropTarget({ fromId: 'a', toId: 'c', notes, stickies }), { ok: false, code: 'closed' });
    eq(validateDropTarget({ fromId: 'a', toId: 'b', notes, stickies }), { ok: true });
    const stickiesNoC = stickies.filter(s => s.noteId !== 'c');
    eq(validateDropTarget({ fromId: 'a', toId: 'c', notes, stickies: stickiesNoC }), { ok: false, code: 'closed' });

    const links = [
      { id: 'l1', from: 'a', to: 'b', type: 'supports' },
      { id: 'l2', from: 'b', to: 'a', type: 'supports' },
    ];
    eq(findDuplicateLink(links, { from: 'a', to: 'b', type: 'supports' }).id, 'l1');
    eq(findDuplicateLink(links, { from: 'a', to: 'b', type: 'refutes' }), null);
    eq(findDuplicateLink(links, { from: 'a', to: 'c', type: 'supports' }), null);
    eq(findDuplicateLink(null, { from: 'a', to: 'b', type: 'supports' }), null);

    /* DOM 桩：拖出-落点取消/合法弹类型条/重复选中已有连线/类型与标签提交 */
    await withFakeBrowser(async (b) => {
      const layout = {
        notes: {
          a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          b: { x: 10, y: 1, w: 6, h: 5, z: 2, open: true },
          c: { x: 20, y: 1, w: 6, h: 5, z: 3, open: false },
        },
      };
      const noteList = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
      const canvasEl = b.doc.createElement('div');
      canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const state = {
        links: [{ id: 'l_dup', from: 'a', to: 'b', type: 'supports', label: '已有' }],
        corrupt: false,
      };
      const created = [];
      const toasts = [];
      const selected = [];
      const saver = {
        create(payload) { created.push(payload); return Promise.resolve({ ok: true, status: 'saved', link: { id: 'l_new', ...payload } }); },
      };
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver,
        getNotes: () => noteList,
        getLayout: () => layout,
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => state,
        isBlocked: () => false,
        isActive: () => true,
        isNoteOpen: (id) => !!(layout.notes[id] && layout.notes[id].open),
        openNote: () => {},
        onSelectLink: (id) => selected.push(id),
        onDegradedChange: () => {},
        onToast: (text) => toasts.push(text),
      });
      const cardA = b.doc.createElement('div');
      ui.decorateSticky(cardA, 'a');
      const port = cardA.querySelector('.plr-link-port');
      function startDrag() {
        port.onpointerdown({
          button: 0, pointerId: 7, clientX: 30, clientY: 30,
          preventDefault() {}, stopPropagation() {},
        });
      }
      function dropAt(x, y) {
        b.emitWin('pointerup', { clientX: x, clientY: y });
      }
      /* 拖动中画预览线（pointer capture + rAF 合并后的 render） */
      startDrag();
      b.emitWin('pointermove', { clientX: 260, clientY: 50 });
      ui.render();
      must(/plr-link-preview/.test(svgEl._html), '拖动中未画预览线');
      eq(ui.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }), true);
      /* 落回自己：取消并提示（不弹类型条） */
      startDrag();
      dropAt(30, 40);
      eq(host._children.filter(c => c.className === 'plr-link-chooser').length, 0);
      must(toasts.some(t => /自己/.test(t)), '连到自己缺提示：' + JSON.stringify(toasts));
      /* 落在空白/已收起：取消并提示 */
      toasts.length = 0;
      startDrag();
      dropAt(560, 400);
      eq(host._children.filter(c => c.className === 'plr-link-chooser').length, 0);
      must(toasts.some(t => /展开的便利贴/.test(t)), '空白落点缺提示：' + JSON.stringify(toasts));
      toasts.length = 0;
      startDrag();
      dropAt(500, 40); /* c 已收起，不可见 -> 空白 */
      eq(host._children.filter(c => c.className === 'plr-link-chooser').length, 0);
      must(toasts.some(t => /展开的便利贴/.test(t)), '已收起落点缺提示');
      /* 合法落点弹类型选择条：五种类型 + 标签输入 + 确认/取消；Esc 取消 */
      startDrag();
      dropAt(260, 50);
      let chooserEl = host._children.find(c => c.className === 'plr-link-chooser');
      must(!!chooserEl, '合法落点未打开类型选择条');
      let typeRow = chooserEl._children.find(c => c.className === 'plr-link-types');
      eq(typeRow._children.length, 5);
      eq(typeRow._children.map(btn => btn.textContent), ['支持', '反驳', '延伸', '依赖', '引用']);
      eq(ui.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} }), true);
      eq(host._children.filter(c => c.className === 'plr-link-chooser').length, 0, 'Esc 应关闭类型选择条');
      /* 重复连线：合法落点 -> 类型条 -> 确认时选中已有连线、不发请求 */
      startDrag();
      dropAt(260, 50);
      chooserEl = host._children.find(c => c.className === 'plr-link-chooser');
      must(!!chooserEl, '第二次合法落点未打开类型选择条');
      /* 选类型保持默认 supports，点确定 => 重复命中已有 l_dup */
      const inputDup = chooserEl._children.find(c => c.className === 'plr-link-label-input');
      inputDup.value = '重复标签';
      const actionsDup = chooserEl._children.find(c => c.className === 'plr-link-actions');
      actionsDup._children[0].onclick({ preventDefault() {} });
      eq(created.length, 0, '重复连线不应发创建请求');
      eq(host._children.filter(c => c.className === 'plr-link-chooser').length, 0);
      must(selected.indexOf('l_dup') >= 0, '重复时未选中已有连线');
      await drain(2);
      /* 新类型：a->b refutes（不重复），点类型按钮并填恶意标签，Enter 确认提交 */
      state.links = [];
      startDrag();
      dropAt(260, 50);
      chooserEl = host._children.find(c => c.className === 'plr-link-chooser');
      must(!!chooserEl, '第三次合法落点未打开类型选择条');
      typeRow = chooserEl._children.find(c => c.className === 'plr-link-types');
      const refutesBtn = typeRow._children.find(btn => btn.getAttribute('data-type') === 'refutes');
      refutesBtn.onclick({ preventDefault() {}, stopPropagation() {} });
      const input = chooserEl._children.find(c => c.className === 'plr-link-label-input');
      input.value = '  <b>理由</b>  ';
      eq(ui.onKeyDown({ key: 'Enter', preventDefault() {}, stopPropagation() {} }), true);
      await drain(3);
      eq(created.length, 1);
      eq(created[0], { from: 'a', to: 'b', type: 'refutes', label: '<b>理由</b>' });
      /* Esc 取消拖线 */
      startDrag();
      const handled = ui.onKeyDown({ key: 'Escape', preventDefault() {}, stopPropagation() {} });
      eq(handled, true);
      dropAt(260, 50);
      eq(host._children.filter(c => c.className === 'plr-link-chooser').length, 0, 'Esc 取消后不应再开类型条');
      ui.destroy();
    });
  });

  await ta('T-69 隐藏关系徽标：一端收起/对端已删计数与 otherId；点徽标展开对端/已删提示；卡片徽标渲染', async () => {
    const links = [
      { id: 'l1', from: 'a', to: 'b', type: 'supports', label: '' },
      { id: 'l2', from: 'a', to: 'c', type: 'cites', label: '' },
      { id: 'l3', from: 'b', to: 'd', type: 'refutes', label: '' },
      { id: 'l4', from: 'a', to: 'e', type: 'depends', label: '' },
    ];
    eq(hiddenLinkBadges(links, ['a']), {
      a: { count: 3, items: [
        { linkId: 'l1', otherId: 'b' },
        { linkId: 'l2', otherId: 'c' },
        { linkId: 'l4', otherId: 'e' },
      ] },
    });
    eq(hiddenLinkBadges(links, new Set(['a', 'b'])), {
      a: { count: 2, items: [{ linkId: 'l2', otherId: 'c' }, { linkId: 'l4', otherId: 'e' }] },
      b: { count: 1, items: [{ linkId: 'l3', otherId: 'd' }] },
    });
    eq(hiddenLinkBadges(links, ['a', 'b', 'c', 'e']), {
      b: { count: 1, items: [{ linkId: 'l3', otherId: 'd' }] },
    });
    eq(hiddenLinkBadges(links, []), {});

    await withFakeBrowser(async (b) => {
      const layout = { notes: { a: { x: 1, y: 1, w: 6, h: 5, open: true }, b: { x: 10, y: 1, w: 6, h: 5, open: false } } };
      const noteList = [{ id: 'a' }, { id: 'b' }];
      const state = {
        links: [
          { id: 'l1', from: 'a', to: 'b', type: 'supports', label: '' },
          { id: 'l2', from: 'a', to: 'ghost', type: 'cites', label: '' },
          { id: 'l3', from: 'c', to: 'd', type: 'refutes', label: '' },
        ],
        corrupt: false,
      };
      const toastList = [];
      const opened = [];
      const canvasEl = b.doc.createElement('div');
      const labelsHost = b.doc.createElement('div');
      const ui = createLinksUI({
        elements: { canvasEl, svgEl: b.doc.createElement('svg'), popoverHost: labelsHost },
        saver: null,
        getNotes: () => noteList,
        getLayout: () => layout,
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => state,
        isBlocked: () => false,
        isActive: () => true,
        isNoteOpen: (id) => !!(layout.notes[id] && layout.notes[id].open),
        openNote: (id) => { opened.push(id); layout.notes[id].open = true; },
        onSelectLink: () => {},
        onDegradedChange: () => {},
        onToast: (text) => toastList.push(text),
      });
      const cardA = b.doc.createElement('div');
      ui.decorateSticky(cardA, 'a');
      const badge = cardA.querySelector('.plr-link-badge');
      ui.render();
      eq(badge.hidden, false);
      eq(badge.textContent, '2');
      badge.onclick({ stopPropagation() {}, preventDefault() {} });
      eq(opened, ['b'], '应展开存在的对端 b');
      must(toastList.some(t => /已删除/.test(t)), '对端已删缺提示：' + JSON.stringify(toastList));
      /* 全部对端已删：只提示，不调用 openNote */
      opened.length = 0;
      toastList.length = 0;
      layout.notes = { a: { x: 1, y: 1, w: 6, h: 5, open: true } };
      state.links = [{ id: 'l9', from: 'a', to: 'gone', type: 'supports', label: '' }];
      ui.render();
      eq(badge.textContent, '1');
      badge.onclick({ stopPropagation() {}, preventDefault() {} });
      eq(opened, []);
      must(toastList.some(t => /已删除/.test(t)), '全不存在时缺已删提示');
      /* 徽标数归零后隐藏 */
      state.links = [{ id: 'l10', from: 'a', to: 'ghost2', type: 'supports', label: '' }];
      layout.notes = { a: { x: 1, y: 1, w: 6, h: 5, open: true } };
      /* 没有展开对端时计数为 1；改成两端均展开 -> 隐藏 */
      layout.notes.ghost2 = { x: 10, y: 1, w: 6, h: 5, open: true };
      noteList.push({ id: 'ghost2' });
      ui.render();
      eq(badge.hidden, true);
      eq(badge.textContent, '');
      ui.destroy();
    });
  });

  await ta('T-70 关系标签转义：createLabelElement 只写 textContent 不生成元素；渲染标签不进 SVG innerHTML', async () => {
    await withFakeBrowser(async (b) => {
      const payload = '<img src=x onerror=alert(1)>javascript:alert(2)';
      const span = createLabelElement(b.doc, payload);
      eq(span.textContent, payload);
      eq(span.innerHTML, '');
      eq(span._children.length, 0);
      eq(b.createdTags.includes('img'), false, '不应创建 img 元素');
      const span2 = createLabelElement(b.doc, 'javascript:alert(1)');
      eq(span2.textContent, 'javascript:alert(1)');
      eq(span2.innerHTML, '');
      eq(createLabelElement(b.doc, '').textContent, '');

      const canvasEl = b.doc.createElement('div');
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver: null,
        getNotes: () => [{ id: 'a' }, { id: 'b' }],
        getLayout: () => ({ notes: { a: { x: 1, y: 1, w: 6, h: 5, open: true }, b: { x: 10, y: 1, w: 6, h: 5, open: true } } }),
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => ({
          links: [{ id: 'l_x', from: 'a', to: 'b', type: 'supports', label: payload }],
          corrupt: false,
        }),
        isBlocked: () => false,
        isActive: () => true,
        onToast: () => {},
      });
      ui.render();
      must(svgEl._html.includes('plr-link-edge'), 'SVG 未画连线');
      must(!svgEl._html.includes('<img') && !svgEl._html.includes('onerror'), '标签内容泄漏进 SVG innerHTML');
      must(!svgEl._html.includes('javascript:'), '标签文本泄漏进 SVG innerHTML');
      const labelsEl = canvasEl._children.find(c => c.className === 'plr-link-labels');
      must(!!labelsEl, '缺少标签层');
      const wrap = labelsEl._children[0];
      must(!!wrap && wrap.className === 'plr-link-label', '缺少标签元素');
      eq(wrap._children.length, 1);
      const textEl = wrap._children[0];
      eq(textEl.tagName, 'SPAN');
      eq(textEl.textContent, payload);
      eq(textEl.innerHTML, '');
      eq(b.createdTags.includes('img'), false);
      ui.destroy();
    });
  });

  await ta('T-71 损坏提示与重置入口（DOM 桩）：横幅说明原文件未动、写入入口禁用、隔离并重置后重新加载并恢复可写', async () => {
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_bad', 'Bad files paper');
      const note = makeAnchoredNote('p_bad', 'pn_a', 'bad files note');
      let layoutFixed = false;
      let linksFixed = false;
      const calls = [];
      const baseLayout = {
        schema: 'paper-layout/1', paper: 'p_bad',
        canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: '2026-12-23T00:00:00.000Z',
      };
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        const body = init.body ? JSON.parse(init.body) : null;
        calls.push({ method, url, body });
        if (url === '/api/paper-library/papers/p_bad' && method === 'GET') {
          return Promise.resolve(mkRes({
            paper, notes: [note], layout: baseLayout,
            layoutCorrupt: !layoutFixed,
            links: [], linksUpdatedAt: '1970-01-01T00:00:00.000Z', danglingLinkIds: [],
            linksCorrupt: !linksFixed,
          }));
        }
        if (url === '/api/paper-library/papers/p_bad/layout/reset' && method === 'POST') {
          if (!body || body.confirm !== true) return Promise.resolve(mkRes({ error: 'confirm required', code: 'confirm_required' }, 400));
          layoutFixed = true;
          return Promise.resolve(mkRes({ layout: baseLayout }));
        }
        if (url === '/api/paper-library/papers/p_bad/links/reset' && method === 'POST') {
          if (!body || body.confirm !== true) return Promise.resolve(mkRes({ error: 'confirm required', code: 'confirm_required' }, 400));
          linksFixed = true;
          return Promise.resolve(mkRes({ links: [], updatedAt: '1970-01-01T00:00:00.000Z' }));
        }
        if (url === '/api/paper-library/papers/p_bad/layout' && method === 'PUT') {
          return Promise.resolve(mkRes({ layout: { ...baseLayout, canvas: body.canvas, notes: body.notes, updatedAt: '2026-12-23T00:00:05.000Z' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t71=' + Date.now());
      mod.openReader('p_bad');
      const readerEl = () => b.dom.body._children.find(c => c.className === 'plr-overlay');
      let el = null;
      for (let i = 0; i < 40 && !el; i++) {
        await tick();
        el = readerEl();
        if (el && el.querySelector('#plrTitle').textContent !== 'Bad files paper') el = null;
      }
      must(!!el, '阅读器未加载');
      const notices = el.querySelector('#plrNotices');
      must(/layout.json 已损坏/.test(notices.innerHTML) && /原文件未改动/.test(notices.innerHTML), '缺布局损坏横幅：' + notices.innerHTML);
      must(/links.json 已损坏/.test(notices.innerHTML) && /原文件未改动/.test(notices.innerHTML), '缺关系损坏横幅');
      must(/隔离并重置/.test(notices.innerHTML), '缺隔离并重置按钮');
      eq(el.querySelector('#plrSaveLayout').disabled, true, '布局损坏时保存按钮应禁用');
      const card = el.querySelector('#plrStickyLayer')._children[0];
      const port = card.querySelector('.plr-link-port');
      eq(port.disabled, true, '关系损坏时连接端口应禁用');
      eq(new Set(calls.map(c => c.method + ' ' + c.url)).size >= 1, true);

      /* 点布局「隔离并重置」：POST confirm:true -> 重新 GET；只余关系横幅 */
      notices.querySelector('[data-notice-reset="layout"]').onclick();
      for (let i = 0; i < 80; i++) {
        await tick();
        const cur = readerEl();
        if (layoutFixed && calls.filter(c => c.method === 'GET' && c.url === '/api/paper-library/papers/p_bad').length >= 2 &&
            cur && cur.querySelector('#plrTitle').textContent === 'Bad files paper') {
          el = cur;
          if (/links.json 已损坏/.test(el.querySelector('#plrNotices').innerHTML)) break;
        }
      }
      await drain(4);
      must(calls.some(c => c.method === 'POST' && c.url === '/api/paper-library/papers/p_bad/layout/reset' && c.body && c.body.confirm === true), '未调用布局重置路由');
      must(!/layout.json 已损坏/.test(el.querySelector('#plrNotices').innerHTML), '布局重置后横幅未消失');
      must(/links.json 已损坏/.test(el.querySelector('#plrNotices').innerHTML), '布局重置不应清掉关系损坏横幅');
      eq(el.querySelector('#plrSaveLayout').disabled, false, '布局重置后保存按钮应恢复');
      /* 点关系「隔离并重置」：重新加载后全部横幅消失、端口恢复可用 */
      el.querySelector('#plrNotices').querySelector('[data-notice-reset="links"]').onclick();
      for (let i = 0; i < 80; i++) {
        await tick();
        const cur = readerEl();
        if (linksFixed && calls.filter(c => c.method === 'GET' && c.url === '/api/paper-library/papers/p_bad').length >= 3 &&
            cur && cur.querySelector('#plrTitle').textContent === 'Bad files paper') {
          el = cur;
          if (el.querySelector('#plrNotices').innerHTML === '') break;
        }
      }
      await drain(4);
      must(calls.some(c => c.method === 'POST' && c.url === '/api/paper-library/papers/p_bad/links/reset' && c.body && c.body.confirm === true), '未调用关系重置路由');
      eq(el.querySelector('#plrNotices').innerHTML, '');
      const card2 = el.querySelector('#plrStickyLayer')._children[0];
      eq(card2.querySelector('.plr-link-port').disabled, false, '关系重置后连接端口应可用');
      /* 重置后可保存布局 */
      el.querySelector('#plrSaveLayout').onclick();
      for (let i = 0; i < 30; i++) {
        await tick();
        if (calls.some(c => c.method === 'PUT' && c.url === '/api/paper-library/papers/p_bad/layout')) break;
      }
      must(calls.some(c => c.method === 'PUT' && c.url === '/api/paper-library/papers/p_bad/layout'), '重置后手动保存布局未 PUT');
      await mod.closeReader();
      await drain(3);
    }, { confirm: () => true });
  });

  await ta('T-58 关系写冲突自动合并：409→GET→目标未变→自动重试一次成功且 state 含重取连线 A；目标已改/二次409→conflict 不覆盖', async () => {
    const linkB = {
      id: 'l_b', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'old',
      createdAt: 'L0', updatedAt: 'L1',
    };

    /* 1) 409 -> GET -> 目标未变 -> 自动 PATCH 一次成功；state 含重取到的连线 A */
    {
      const calls = [];
      const toasts = [];
      let getCount = 0;
      let patchCount = 0;
      const saver = createLinkSaver({
        createLink: () => Promise.reject(new Error('不应 POST')),
        updateLink(linkId, payload) {
          patchCount++;
          calls.push({ method: 'PATCH', linkId, baseUpdatedAt: payload.baseUpdatedAt, label: payload.label });
          if (patchCount === 1) {
            const e = new Error('conflict'); e.status = 409; e.code = 'updated_at_mismatch';
            e.serverVersion = { updatedAt: 'T2' };
            return Promise.reject(e);
          }
          if (payload.baseUpdatedAt !== 'T2') return Promise.reject(new Error('重试未使用新 updatedAt：' + payload.baseUpdatedAt));
          return Promise.resolve({
            link: { ...linkB, label: 'new', updatedAt: 'L2' },
            updatedAt: 'T3',
          });
        },
        deleteLink: () => Promise.reject(new Error('不应 DELETE')),
        fetchLinks() {
          getCount++;
          calls.push({ method: 'GET' });
          return Promise.resolve({
            links: [
              { id: 'l_a', from: 'pn_x', to: 'pn_y', type: 'cites', label: 'A', createdAt: 'LA0', updatedAt: 'LA1' },
              { ...linkB },
            ],
            updatedAt: 'T2', dangling: [], corrupt: false,
          });
        },
        isBlocked: () => false,
        onChange: () => {},
        onToast: (text) => toasts.push(text),
        wait: () => Promise.resolve(),
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_c', { links: [linkB], updatedAt: 'T1', dangling: [], corrupt: false });
      const res = await saver.update('l_b', { label: 'new' });
      eq(res.ok, true);
      eq(res.status, 'saved');
      eq(calls, [
        { method: 'PATCH', linkId: 'l_b', baseUpdatedAt: 'T1', label: 'new' },
        { method: 'GET' },
        { method: 'PATCH', linkId: 'l_b', baseUpdatedAt: 'T2', label: 'new' },
      ]);
      eq(getCount, 1);
      const st = saver.getState();
      eq(st.links.map(l => l.id), ['l_a', 'l_b']);
      eq(st.links[0].label, 'A');
      eq(st.links[1].label, 'new');
      eq(st.links[1].updatedAt, 'L2');
      eq(st.updatedAt, 'T3');
      eq(saver.getPendingCount(), 0);
      eq(saver.getPendingRecovery(), []);
    }

    /* 2) 409 -> GET -> 目标已被他人改动 -> 不重试，回滚本地乐观改并返回 conflict */
    {
      const calls = [];
      const toasts = [];
      let patchCount = 0;
      const saver = createLinkSaver({
        createLink: () => Promise.reject(new Error('不应 POST')),
        updateLink(linkId, payload) {
          patchCount++;
          calls.push({ method: 'PATCH', baseUpdatedAt: payload.baseUpdatedAt });
          const e = new Error('conflict'); e.status = 409; e.code = 'updated_at_mismatch';
          e.serverVersion = { updatedAt: 'T2' };
          return Promise.reject(e);
        },
        deleteLink: () => Promise.reject(new Error('不应 DELETE')),
        fetchLinks() {
          calls.push({ method: 'GET' });
          return Promise.resolve({
            links: [{ ...linkB, label: 'other-window', updatedAt: 'L9' }],
            updatedAt: 'T2', dangling: [], corrupt: false,
          });
        },
        isBlocked: () => false,
        onChange: () => {},
        onToast: (text) => toasts.push(text),
        wait: () => Promise.resolve(),
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_c', { links: [linkB], updatedAt: 'T1', dangling: [], corrupt: false });
      const res = await saver.update('l_b', { label: 'mine' });
      eq(res.ok, false);
      eq(res.status, 'conflict');
      must(/其他窗口/.test(res.message), '冲突文案缺其他窗口：' + res.message);
      eq(res.existingLinkId, 'l_b');
      eq(patchCount, 1, '目标已改不得自动重试');
      eq(calls, [{ method: 'PATCH', baseUpdatedAt: 'T1' }, { method: 'GET' }]);
      const st = saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].label, 'other-window', '应显示重取到的服务端版本而非本地乐观值');
      eq(st.links[0].updatedAt, 'L9');
      eq(st.updatedAt, 'T2');
      eq(saver.getPendingCount(), 1, '新模型：conflict 留在队列等用户决定');
      eq(saver.getConflicts().length, 1);
      const resolved = await saver.resolveConflict(saver.getConflicts()[0].id, 'server');
      eq(resolved.ok, true);
      eq(saver.getPendingCount(), 0);
      must(toasts.some(t => /其他窗口/.test(t)), '缺冲突 toast');
    }

    /* 3) 自动重试后又 409 -> 直接 conflict，不再二次 GET；本地回滚原值 */
    {
      const calls = [];
      const saver = createLinkSaver({
        createLink: () => Promise.reject(new Error('不应 POST')),
        updateLink(linkId, payload) {
          calls.push({ method: 'PATCH', base: payload.baseUpdatedAt });
          const e = new Error('conflict'); e.status = 409; e.code = 'updated_at_mismatch';
          e.serverVersion = { updatedAt: 'T3' };
          return Promise.reject(e);
        },
        deleteLink: () => Promise.reject(new Error('不应 DELETE')),
        fetchLinks() {
          calls.push({ method: 'GET' });
          return Promise.resolve({
            links: [{ ...linkB }, { id: 'l_a', from: 'pn_x', to: 'pn_y', type: 'cites', label: 'A', updatedAt: 'LA' }],
            updatedAt: 'T2', dangling: [], corrupt: false,
          });
        },
        isBlocked: () => false,
        onChange: () => {},
        onToast: () => {},
        wait: () => Promise.resolve(),
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_c', { links: [linkB], updatedAt: 'T1', dangling: [], corrupt: false });
      const res = await saver.update('l_b', { label: 'mine' });
      eq(res.status, 'conflict');
      eq(calls, [
        { method: 'PATCH', base: 'T1' },
        { method: 'GET' },
        { method: 'PATCH', base: 'T2' },
      ]);
      const st = saver.getState();
      eq(st.links.map(l => l.id), ['l_b', 'l_a'], '应保留重取到的 A 且显示服务端 l_b');
      eq(st.links[0].label, 'old');
      eq(saver.getPendingCount(), 1, '二次 409 转 conflict，留在队列等用户决定');
      eq(saver.getConflicts().length, 1);
      const resolved = await saver.resolveConflict(saver.getConflicts()[0].id, 'server');
      eq(resolved.ok, true);
      eq(saver.getPendingCount(), 0);
    }

    /* 4) 删除冲突同样：目标未变自动重试一次成功 */
    {
      const calls = [];
      let deleteCount = 0;
      const before = { ...linkB };
      const saver = createLinkSaver({
        createLink: () => Promise.reject(new Error('不应 POST')),
        updateLink: () => Promise.reject(new Error('不应 PATCH')),
        deleteLink(linkId, payload) {
          deleteCount++;
          calls.push({ method: 'DELETE', linkId, base: payload.baseUpdatedAt });
          if (deleteCount === 1) {
            const e = new Error('conflict'); e.status = 409; e.code = 'updated_at_mismatch';
            e.serverVersion = { updatedAt: 'T2' };
            return Promise.reject(e);
          }
          return Promise.resolve({ deleted: true, link: before, updatedAt: 'T3' });
        },
        fetchLinks() {
          calls.push({ method: 'GET' });
          return Promise.resolve({
            links: [{ ...before }, { id: 'l_a', from: 'pn_x', to: 'pn_y', type: 'cites', label: 'A', updatedAt: 'LA' }],
            updatedAt: 'T2', dangling: [], corrupt: false,
          });
        },
        isBlocked: () => false,
        onChange: () => {},
        onToast: () => {},
        wait: () => Promise.resolve(),
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_c', { links: [before], updatedAt: 'T1', dangling: [], corrupt: false });
      const res = await saver.remove('l_b');
      eq(res.ok, true);
      eq(res.status, 'saved');
      eq(calls, [
        { method: 'DELETE', linkId: 'l_b', base: 'T1' },
        { method: 'GET' },
        { method: 'DELETE', linkId: 'l_b', base: 'T2' },
      ]);
      const st = saver.getState();
      eq(st.links.map(l => l.id), ['l_a']);
      eq(st.updatedAt, 'T3');
      eq(saver.canUndoDelete(), true);
    }
  });

  await ta('T-64 关系保存失败重试：3 次退避 500/1000/2000 用尽→unsaved+待存队列+恢复数据；4xx/503 safe_state 不重试；isBlocked/corrupt 不发请求；retryUnsaved 成功清除', async () => {
    eq(LINK_MAX_RETRIES, 3);
    eq(LINK_WRITE_TIMEOUT_MS, 10000);
    eq(LINK_READ_TIMEOUT_MS, 5000);
    eq(UNDO_DELETE_WINDOW_MS, 5000);
    eq([1, 2, 3, 4, 5].map(linkRetryDelay), [500, 1000, 2000, 4000, 4000]);
    eq(isLinkRetryableError({ status: 400 }), false);
    eq(isLinkRetryableError({ status: 403 }), false);
    eq(isLinkRetryableError({ status: 404 }), false);
    eq(isLinkRetryableError({ status: 409 }), false);
    eq(isLinkRetryableError({ status: 422 }), false);
    eq(isLinkRetryableError({ status: 503, code: 'safe_state' }), false);
    eq(isLinkRetryableError({ status: 503 }), true);
    eq(isLinkRetryableError({ status: 500 }), true);
    eq(isLinkRetryableError(new Error('network')), true);
    eq(isLinkRetryableError({ timeout: true }), true);

    /* 1) 网络/5xx 4 次尝试（初始 + 3 重试）用尽 -> unsaved */
    {
      const delays = [];
      const toasts = [];
      let attempts = 0;
      let failMode = true;
      const link = { id: 'l_ok', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'x', createdAt: 'C', updatedAt: 'U' };
      const saver = createLinkSaver({
        createLink(pid, payload) {
          attempts++;
          if (failMode) {
            const e = new Error('server down'); e.status = 500;
            return Promise.reject(e);
          }
          return Promise.resolve({ link: { ...link, ...payload, id: 'l_ok' }, updatedAt: 'T2' });
        },
        updateLink: () => Promise.reject(new Error('no')),
        deleteLink: () => Promise.reject(new Error('no')),
        fetchLinks: () => Promise.resolve({ links: [], updatedAt: 'T0', dangling: [], corrupt: false }),
        isBlocked: () => false,
        onChange: () => {},
        onToast: (text) => toasts.push(text),
        wait(ms) { delays.push(ms); return Promise.resolve(); },
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_r', { links: [], updatedAt: 'T0', dangling: [], corrupt: false });
      const res = await saver.create({ from: 'pn_a', to: 'pn_b', type: 'supports', label: 'x' });
      eq(attempts, 4);
      eq(delays, [500, 1000, 2000]);
      eq(res.ok, false);
      eq(res.status, 'unsaved');
      const st = saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].id, 'tmp_1');
      eq(st.links[0].pending, true);
      eq(st.links[0].unsaved, true);
      eq(saver.hasPending(), true);
      eq(saver.getPendingCount(), 1);
      eq(saver.getPendingRecovery(), [{
        kind: 'create', ref: 'tmp_1',
        request: { from: 'pn_a', to: 'pn_b', type: 'supports', label: 'x' },
        before: null, attempts: 4, state: 'paused', waitsFor: null,
      }]);
      must(toasts.some(t => /未保存/.test(t)), '缺未保存提示：' + JSON.stringify(toasts));
      /* retryUnsaved 成功：临时项替换为服务端 link，flags 清除、队列清空 */
      failMode = false;
      const retry = await saver.retryUnsaved();
      eq(retry.remaining, 0);
      eq(attempts, 5);
      const st2 = saver.getState();
      eq(st2.links[0].id, 'l_ok');
      eq(st2.links[0].pending, undefined);
      eq(st2.links[0].unsaved, undefined);
      eq(st2.updatedAt, 'T2');
      eq(saver.getPendingRecovery(), []);
    }

    /* 1b) 删除网络失败重试用尽 -> 待存 delete 保留原 baseUpdatedAt；retryUnsaved 成功清队列 */
    {
      const delays = [];
      let deleteAttempts = 0;
      let failDelete = true;
      const before = { id: 'l_del', from: 'pn_a', to: 'pn_b', type: 'cites', label: 'del', createdAt: 'C', updatedAt: 'L1' };
      const saver = createLinkSaver({
        createLink: () => Promise.reject(new Error('no')),
        updateLink: () => Promise.reject(new Error('no')),
        deleteLink(linkId, payload) {
          deleteAttempts++;
          if (failDelete) return Promise.reject(Object.assign(new Error('offline'), { status: 502 }));
          return Promise.resolve({ deleted: true, link: before, updatedAt: 'T9' });
        },
        fetchLinks: () => Promise.resolve({ links: [{ ...before }], updatedAt: 'T1', dangling: [], corrupt: false }),
        isBlocked: () => false,
        onChange: () => {},
        onToast: () => {},
        wait(ms) { delays.push(ms); return Promise.resolve(); },
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_del', { links: [before], updatedAt: 'T1', dangling: [], corrupt: false });
      const res = await saver.remove('l_del');
      eq(res.status, 'unsaved');
      eq(deleteAttempts, 4);
      eq(delays, [500, 1000, 2000]);
      eq(saver.getState().links, [], '删除失败保留乐观删除结果');
      eq(saver.getPendingCount(), 1);
      eq(saver.getPendingRecovery(), [{
        kind: 'delete', ref: 'l_del', request: null,
        before: { type: 'cites', label: 'del' }, attempts: 4, state: 'paused', waitsFor: null,
      }]);
      failDelete = false;
      const retried = await saver.retryUnsaved();
      eq(retried.remaining, 0);
      eq(deleteAttempts, 5);
      eq(saver.getPendingRecovery(), []);
      eq(saver.getState().updatedAt, 'T9');
    }

    /* 2) 4xx 422 不重试：update 回滚；create 422 links_corrupt 置 corrupt */
    {
      let updates = 0;
      const before = { id: 'l1', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      const saver = createLinkSaver({
        createLink() { return Promise.reject(Object.assign(new Error('很长'), { status: 422, code: 'link_label_too_long' })); },
        updateLink() {
          updates++;
          return Promise.reject(Object.assign(new Error('标签超长'), { status: 422, code: 'link_label_too_long' }));
        },
        deleteLink() { return Promise.reject(new Error('no')); },
        fetchLinks: () => Promise.resolve({ links: [], updatedAt: 'T0', dangling: [], corrupt: false }),
        isBlocked: () => false,
        onChange: () => {},
        onToast: () => {},
        wait() { throw new Error('4xx 不应退避重试'); },
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_r', { links: [before], updatedAt: 'T1', dangling: [], corrupt: false });
      const resU = await saver.update('l1', { label: '太长的标签' });
      eq(updates, 1);
      eq(resU.status, 'rejected');
      eq(resU.code, 'link_label_too_long');
      const stU = saver.getState();
      eq(stU.links[0].label, 'old', '422 应回滚本地那一笔');
      eq(stU.links[0].pending, undefined);
      eq(saver.getPendingCount(), 0);
      const resC = await saver.create({ from: 'pn_a', to: 'pn_b', type: 'refutes', label: '超长' });
      eq(resC.status, 'rejected');
      eq(resC.code, 'link_label_too_long');
      eq(saver.getState().links.length, 1, 'create 422 应移除临时项');
      /* links_corrupt 422 */
      const saver2 = createLinkSaver({
        createLink() { return Promise.reject(Object.assign(new Error('links.json 已损坏'), { status: 422, code: 'links_corrupt' })); },
        updateLink: () => Promise.reject(new Error('no')),
        deleteLink: () => Promise.reject(new Error('no')),
        fetchLinks: () => Promise.resolve({ links: [], updatedAt: 'T0', dangling: [], corrupt: false }),
        isBlocked: () => false,
        onChange: () => {},
        onToast: () => {},
        wait() { throw new Error('不应重试'); },
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver2.load('p_r', { links: [], updatedAt: 'T0', dangling: [], corrupt: false });
      const resK = await saver2.create({ from: 'pn_a', to: 'pn_b', type: 'supports', label: '' });
      eq(resK.status, 'corrupt');
      eq(resK.code, 'links_corrupt');
      eq(saver2.getState().corrupt, true);
      eq(saver2.getState().links.length, 0);
    }

    /* 3) 503 safe_state 不重试；isBlocked 不发请求；corrupt 不发请求 */
    {
      let calls = 0;
      const saver = createLinkSaver({
        createLink() {
          calls++;
          return Promise.reject(Object.assign(new Error('服务安全状态'), { status: 503, code: 'safe_state' }));
        },
        updateLink: () => Promise.reject(new Error('no')),
        deleteLink: () => Promise.reject(new Error('no')),
        fetchLinks: () => Promise.resolve({ links: [], updatedAt: 'T0', dangling: [], corrupt: false }),
        isBlocked: () => false,
        onChange: () => {},
        onToast: () => {},
        wait() { throw new Error('safe_state 不应重试'); },
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_r', { links: [], updatedAt: 'T0', dangling: [], corrupt: false });
      const res = await saver.create({ from: 'pn_a', to: 'pn_b', type: 'supports', label: '' });
      eq(calls, 1);
      eq(res.status, 'blocked');
      eq(res.code, 'safe_state');
      eq(saver.getPendingCount(), 1, 'safe_state 未保存操作应保留待存队列');
      eq(saver.getState().links[0].unsaved, true);
      saver.load('p_r', { links: [], updatedAt: 'T0', dangling: [], corrupt: false });
      /* isBlocked 为真：不发请求、不加临时项 */
      let blocked = true;
      let reqs = 0;
      const saver2 = createLinkSaver({
        createLink() { reqs++; return Promise.resolve({ link: { id: 'l_x' }, updatedAt: 'T2' }); },
        updateLink: () => { reqs++; return Promise.resolve({}); },
        deleteLink: () => { reqs++; return Promise.resolve({}); },
        fetchLinks: () => Promise.resolve({ links: [], updatedAt: 'T0', dangling: [], corrupt: false }),
        isBlocked: () => blocked,
        onChange: () => {},
        onToast: () => {},
        wait: () => Promise.resolve(),
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver2.load('p_r', { links: [], updatedAt: 'T0', dangling: [], corrupt: false });
      const resB = await saver2.create({ from: 'pn_a', to: 'pn_b', type: 'supports', label: '' });
      eq(reqs, 0);
      eq(resB.status, 'blocked');
      eq(saver2.getState().links.length, 0);
      blocked = false;
      /* corrupt 态不发请求 */
      let reqs2 = 0;
      const saver3 = createLinkSaver({
        createLink() { reqs2++; return Promise.resolve({}); },
        updateLink: () => { reqs2++; return Promise.resolve({}); },
        deleteLink: () => { reqs2++; return Promise.resolve({}); },
        fetchLinks: () => Promise.resolve({ links: [], updatedAt: 'T0', dangling: [], corrupt: false }),
        isBlocked: () => false,
        onChange: () => {},
        onToast: () => {},
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver3.load('p_r', { links: [], updatedAt: 'T0', dangling: [], corrupt: true });
      const resK = await saver3.create({ from: 'pn_a', to: 'pn_b', type: 'supports', label: '' });
      eq(resK.status, 'corrupt');
      eq(reqs2, 0);
      eq(saver3.getState().links.length, 0);
    }

    /* 4) create 本地重复预检：不发请求，返回 existingLinkId */
    {
      let reqs = 0;
      const existing = { id: 'l_ex', from: 'pn_a', to: 'pn_b', type: 'supports', label: '', updatedAt: 'L1' };
      const saver = createLinkSaver({
        createLink() { reqs++; return Promise.resolve({}); },
        updateLink: () => Promise.resolve({}),
        deleteLink: () => Promise.resolve({}),
        fetchLinks: () => Promise.resolve({ links: [], updatedAt: 'T0', dangling: [], corrupt: false }),
        isBlocked: () => false,
        onChange: () => {},
        onToast: () => {},
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_r', { links: [existing], updatedAt: 'T1', dangling: [], corrupt: false });
      const res = await saver.create({ from: 'pn_a', to: 'pn_b', type: 'supports', label: 'dup' });
      eq(res.status, 'duplicate');
      eq(res.existingLinkId, 'l_ex');
      eq(reqs, 0);
      eq(saver.getState().links.length, 1);
    }
  });

  await ta('T-59 删除撤销（UI 状态机）：5s 窗口内 undoDelete 重新 POST 得新 id；窗口外/过期 expired；destroy 清定时器', async () => {
    const sched = makeScheduler();
    let clock = 100000;
    const calls = [];
    let nextId = 0;
    const oldLink = { id: 'l_old', from: 'pn_a', to: 'pn_b', type: 'refutes', label: '原因', createdAt: 'C0', updatedAt: 'L1' };
    const saver = createLinkSaver({
      createLink(pid, payload) {
        calls.push({ method: 'POST', payload });
        nextId++;
        const link = {
          id: 'l_new_' + nextId, from: payload.from, to: payload.to, type: payload.type, label: payload.label,
          createdAt: 'C' + nextId, updatedAt: 'U' + nextId,
        };
        return Promise.resolve({ link, updatedAt: 'T_new_' + nextId });
      },
      updateLink: () => Promise.reject(new Error('no')),
      deleteLink(linkId, payload) {
        calls.push({ method: 'DELETE', linkId, baseUpdatedAt: payload.baseUpdatedAt });
        return Promise.resolve({ deleted: true, link: oldLink, updatedAt: 'T2' });
      },
      fetchLinks: () => Promise.resolve({ links: [], updatedAt: 'T0', dangling: [], corrupt: false }),
      isBlocked: () => false,
      onChange: () => {},
      onToast: () => {},
      now: () => clock,
      setTimeout: sched.setTimeout.bind(sched),
      clearTimeout: sched.clearTimeout.bind(sched),
      wait: () => Promise.resolve(),
    });
    saver.load('p_u', { links: [oldLink], updatedAt: 'T1', dangling: [], corrupt: false });
    const del = await saver.remove('l_old');
    eq(del.ok, true);
    eq(del.status, 'saved');
    eq(calls[0], { method: 'DELETE', linkId: 'l_old', baseUpdatedAt: 'T1' });
    eq(saver.getState().links, []);
    eq(saver.canUndoDelete(), true);
    eq(sched.delays(), [5000]);
    eq(sched.pending(), 1);
    clock += 4999;
    eq(saver.canUndoDelete(), true);
    const undo = await saver.undoDelete();
    eq(undo.ok, true);
    eq(undo.status, 'saved');
    eq(calls[1], { method: 'POST', payload: { from: 'pn_a', to: 'pn_b', type: 'refutes', label: '原因' } });
    eq(undo.link.id, 'l_new_1', '撤销重新创建应得到新 id');
    eq(saver.getState().links.map(l => l.id), ['l_new_1']);
    eq(saver.canUndoDelete(), false);
    eq(sched.pending(), 0, '撤销后应清掉窗口定时器');

    /* 窗口外：now 超过 expiresAt -> expired，不再 POST */
    const beforeCalls = calls.length;
    saver.load('p_u', { links: [oldLink], updatedAt: 'T1', dangling: [], corrupt: false });
    await saver.remove('l_old');
    clock += 5001;
    eq(saver.canUndoDelete(), false);
    const expired = await saver.undoDelete();
    eq(expired.status, 'expired');
    eq(calls.length, beforeCalls + 1);
    eq(sched.pending(), 0, '过期检查应清掉定时器');

    /* 定时器到点清除撤销（即使 clock 未推进） */
    saver.load('p_u', { links: [oldLink], updatedAt: 'T1', dangling: [], corrupt: false });
    await saver.remove('l_old');
    eq(sched.pending(), 1);
    sched.runNext();
    eq(saver.canUndoDelete(), false);
    eq((await saver.undoDelete()).status, 'expired');

    /* destroy 清定时器与撤销窗口 */
    saver.load('p_u', { links: [oldLink], updatedAt: 'T1', dangling: [], corrupt: false });
    await saver.remove('l_old');
    eq(sched.pending(), 1);
    saver.destroy();
    eq(sched.pending(), 0);
    eq(saver.canUndoDelete(), false);
    eq((await saver.undoDelete()).status, 'expired');
  });

  await ta('T-72 性能降级判定与提示：连续 30 帧 >20ms 降级、一帧好帧清零、降级无标签/隔帧箭头、松手恢复、提示只一次', async () => {
    const mon = createFrameMonitor({ badFrames: 30, maxFrameMs: 20 });
    for (let i = 0; i < 29; i++) eq(mon.push(25), false);
    eq(mon.push(20), false, '恰好 20ms 不算超预算');
    for (let i = 0; i < 29; i++) eq(mon.push(25.1), false);
    eq(mon.isDegraded(), false);
    eq(mon.push(25.1), true);
    eq(mon.push(10), true, '降级后保持到 reset');
    mon.reset();
    eq(mon.isDegraded(), false);
    for (let i = 0; i < 29; i++) mon.push(21);
    mon.push(5); /* 一帧好帧清零 */
    for (let i = 0; i < 29; i++) eq(mon.push(21), false);
    eq(mon.push(21), true);
    mon.reset();
    eq(mon.push(5), false);

    await withFakeBrowser(async (b) => {
      const rafQueue = new Map();
      let rid = 0;
      const requestAnimationFrame = (fn) => { const id = ++rid; rafQueue.set(id, fn); return id; };
      const cancelAnimationFrame = (id) => { rafQueue.delete(id); };
      function pump(ts) {
        const entries = Array.from(rafQueue.entries());
        rafQueue.clear();
        for (const [, fn] of entries) fn(ts);
      }
      const canvasEl = b.doc.createElement('div');
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const layout = {
        notes: {
          a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          b: { x: 10, y: 1, w: 6, h: 5, z: 2, open: true },
        },
      };
      const state = {
        links: [{ id: 'l1', from: 'a', to: 'b', type: 'supports', label: '重要标签' }],
        corrupt: false,
      };
      const degradedChanges = [];
      const toasts = [];
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver: null,
        getNotes: () => [{ id: 'a' }, { id: 'b' }],
        getLayout: () => layout,
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => state,
        isBlocked: () => false,
        isActive: () => true,
        onSelectLink: () => {},
        onDegradedChange: (v) => degradedChanges.push(v),
        onToast: (text) => toasts.push(text),
        requestAnimationFrame,
        cancelAnimationFrame,
      });
      ui.render();
      const labelsEl = () => canvasEl._children.find(c => c.className === 'plr-link-labels');
      eq(labelsEl()._children.length, 1, '初始应画标签');
      ui.beginDrag();
      let t = 0;
      pump(t);
      /* 20 帧超预算 -> 一帧好帧清零 -> 29 帧超预算仍未降级 -> 第 30 帧降级 */
      for (let i = 0; i < 20; i++) { t += 25; pump(t); }
      eq(ui.isDegraded(), false);
      t += 10; pump(t);
      for (let i = 0; i < 29; i++) { t += 25; pump(t); }
      eq(ui.isDegraded(), false, '一帧好帧应清零连续坏帧');
      t += 25; pump(t);
      eq(ui.isDegraded(), true);
      eq(degradedChanges, [true]);
      must(toasts.some(txt => /已简化显示/.test(txt)), '降级缺提示：' + JSON.stringify(toasts));
      const toastCount = toasts.length;
      eq(labelsEl()._children.length, 0, '降级期间不应画连线标签');
      must(svgEl._html.includes('plr-link-edge') && svgEl._html.includes('l1'), '降级期间连线内容不能丢');
      /* 继续坏帧不重复提示/通知 */
      for (let i = 0; i < 5; i++) { t += 25; pump(t); }
      eq(toasts.length, toastCount, '降级提示只应发一次');
      eq(degradedChanges, [true]);
      ui.endDrag();
      eq(ui.isDegraded(), false);
      eq(degradedChanges, [true, false], '松手应恢复并通知');
      eq(labelsEl()._children.length, 1, '松手后应恢复完整标签');
      eq(rafQueue.size, 0, '松手后不应残留拖动采样 rAF');
      /* 隔帧箭头：paper-library drawArrows 读 isDegraded；这里直接验证状态开关后恢复 */
      ui.beginDrag();
      pump(1000);
      for (let i = 0; i < 30; i++) pump(1000 + (i + 1) * 25);
      eq(ui.isDegraded(), true);
      ui.endDrag();
      eq(ui.isDegraded(), false);
      ui.destroy();
    });
  });

  await ta('T-81 本地恢复：快照/草稿节流写读清除、7天过期、超限提示一次、restorePending 只重放新建与本地重复跳过', async () => {
    eq(RECOVER_KEY_PREFIX, 'lxp.plr.recover.');
    eq(DRAFT_KEY_PREFIX, 'lxp.plr.draft.');
    eq(RECOVERY_THROTTLE_MS, 1000);
    eq(RECOVERY_TTL_MS, 7 * 24 * 60 * 60 * 1000);
    eq(RECOVERY_MAX_BYTES, 1024 * 1024);

    const storage = makeLocalStorage();
    const sched = makeScheduler();
    let clock = 500000;
    const degradedCalls = [];
    const warnCalls = [];
    const rec = createLocalRecovery({
      storage,
      now: () => clock,
      setTimeout: sched.setTimeout.bind(sched),
      clearTimeout: sched.clearTimeout.bind(sched),
      onDegraded: (r) => degradedCalls.push(r),
      onWarn: (m) => warnCalls.push(m),
    });
    eq(rec.snapshotKey('p1'), 'lxp.plr.recover.p1');
    eq(rec.draftKey('p1', 'pn_a'), 'lxp.plr.draft.p1.pn_a');
    eq(rec.isDegraded(), false);
    /* scheduleSnapshot 尾随节流：只写最新值，1s 后落盘 */
    rec.scheduleSnapshot('p1', {
      canvas: { x: 1, y: 2, zoom: 1 }, notes: { n1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T1', pendingLinks: [],
    });
    rec.scheduleSnapshot('p1', {
      canvas: { x: 9, y: 8, zoom: 1.5 }, notes: { n1: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T1', pendingLinks: [{ op: 'create', linkId: 'tmp_1', request: { from: 'a', to: 'b', type: 'supports', label: '' }, baseUpdatedAt: 'T0', state: 'pending' }],
    });
    eq(sched.pending(), 1);
    eq(sched.delays(), [1000]);
    eq(storage.getItem(rec.snapshotKey('p1')), null, '节流窗口内不应立即写');
    sched.runNext();
    const savedRaw = storage.getItem(rec.snapshotKey('p1'));
    const saved = JSON.parse(savedRaw);
    eq(saved.canvas, { x: 9, y: 8, zoom: 1.5 });
    eq(saved.notes.n1.x, 2);
    eq(saved.baseUpdatedAt, 'T1');
    eq(saved.pendingLinks.length, 1);
    eq(saved.savedAt, clock);
    eq(rec.readSnapshot('p1').canvas.x, 9);
    eq(rec.usageBytes('p1'), savedRaw.length);
    /* 清除会取消挂起定时器并删键 */
    rec.scheduleSnapshot('p1', { canvas: { x: 3, y: 3, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1', pendingLinks: [] });
    eq(sched.pending(), 1);
    rec.clearSnapshot('p1');
    eq(sched.pending(), 0);
    eq(storage.getItem(rec.snapshotKey('p1')), null);
    eq(rec.readSnapshot('p1'), null);
    /* writeSnapshot 立即写；缺 savedAt 补 now；保留已有 savedAt */
    clock = 600000;
    eq(rec.writeSnapshot('p1', { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1' }), true);
    eq(JSON.parse(storage.getItem(rec.snapshotKey('p1'))).savedAt, 600000);
    eq(rec.writeSnapshot('p1', { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1', savedAt: 123 }), true);
    eq(JSON.parse(storage.getItem(rec.snapshotKey('p1'))).savedAt, 123);
    /* 7 天过期：读取返回 null 并删除键 */
    eq(rec.writeSnapshot('p1', { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1' }), true);
    clock += RECOVERY_TTL_MS + 1;
    eq(rec.readSnapshot('p1'), null);
    eq(storage.getItem(rec.snapshotKey('p1')), null, '过期键应删除');
    /* 损坏值：删除并返回 null */
    storage.setItem(rec.snapshotKey('p2'), '{ broken');
    eq(rec.readSnapshot('p2'), null);
    eq(storage.getItem(rec.snapshotKey('p2')), null);

    /* 草稿：节流写最新、读、列表只含本论文、过期清理、清单个/整篇 */
    clock = 700000;
    rec.scheduleDraft('p3', 'pn_x', { body: 'draft1', baseUpdatedAt: 'T1', baseContentHash: 'h1', tags: ['a'] });
    rec.scheduleDraft('p3', 'pn_x', { body: 'draft2', baseUpdatedAt: 'T1', baseContentHash: 'h1', tags: ['a', 'b'] });
    eq(sched.pending(), 1);
    sched.runNext();
    const d3x = rec.readDraft('p3', 'pn_x');
    eq(d3x.body, 'draft2');
    eq(d3x.tags, ['a', 'b']);
    eq(d3x.savedAt, 700000);
    eq(rec.writeDraft('p3', 'pn_y', { body: 'y', baseUpdatedAt: 'T2', baseContentHash: 'h2' }), true);
    eq(rec.writeDraft('p4', 'pn_z', { body: 'other paper', baseUpdatedAt: 'T1', baseContentHash: 'h1' }), true);
    const list = rec.listDrafts('p3');
    eq(list.map(x => x.noteId).sort(), ['pn_x', 'pn_y']);
    must(list.every(x => x.paper === undefined), '草稿记录不应夹带 paper 字段');
    eq(rec.listDrafts('p4').map(x => x.noteId), ['pn_z']);
    /* 单篇超 1MB 上限：放弃写、只 warn 一次、不影响已有内容 */
    const big = 'x'.repeat(1024 * 1024 + 10);
    eq(rec.writeDraft('p4', 'pn_big', { body: big, baseUpdatedAt: 'T1', baseContentHash: 'h1' }), false);
    eq(warnCalls.length, 1);
    eq(rec.readDraft('p4', 'pn_big'), null);
    eq(rec.readDraft('p4', 'pn_z').body, 'other paper', '超限不应破坏已有草稿');
    eq(rec.writeDraft('p4', 'pn_big2', { body: big, baseUpdatedAt: 'T1', baseContentHash: 'h1' }), false);
    eq(warnCalls.length, 1, '同一论文只 warn 一次');
    /* clearDraft 取消挂起定时器；clearAllForPaper 清理快照与全部草稿 */
    rec.scheduleDraft('p3', 'pn_z', { body: 'zz', baseUpdatedAt: 'T1', baseContentHash: 'h1' });
    eq(sched.pending(), 1);
    rec.clearDraft('p3', 'pn_z');
    eq(sched.pending(), 0);
    eq(rec.readDraft('p3', 'pn_z'), null);
    rec.writeSnapshot('p3', { canvas: { x: 1, y: 1, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1' });
    rec.scheduleDraft('p3', 'pn_q', { body: 'q', baseUpdatedAt: 'T1', baseContentHash: 'h' });
    rec.clearAllForPaper('p3');
    eq(sched.pending(), 0);
    eq(rec.readSnapshot('p3'), null);
    eq(rec.listDrafts('p3'), []);
    eq(rec.listDrafts('p4').map(x => x.noteId), ['pn_z'], 'clearAllForPaper 不应影响别的论文');

    /* restorePending（新模型 D-43）：只重放新建；待存的改与删不自动重放，进 manualLinks 清单 */
    {
      const calls = [];
      const toasts = [];
      const serverLinks = [
        { id: 'l_old', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'orig', createdAt: 'C0', updatedAt: 'L1' },
        { id: 'l_del', from: 'pn_c', to: 'pn_d', type: 'cites', label: 'del', createdAt: 'C0', updatedAt: 'L2' },
      ];
      let serverUpdatedAt = 'T1';
      const saver = createLinkSaver({
        createLink(pid, payload) {
          calls.push({ method: 'POST', payload });
          const link = {
            id: 'l_created', from: payload.from, to: payload.to, type: payload.type, label: payload.label,
            createdAt: 'C9', updatedAt: 'L3',
          };
          serverLinks.push(link);
          serverUpdatedAt = 'T3';
          return Promise.resolve({ link, updatedAt: serverUpdatedAt });
        },
        updateLink(linkId, payload) {
          calls.push({ method: 'PATCH', linkId, payload: { ...payload } });
          return Promise.reject(new Error('恢复时不应自动重放改'));
        },
        deleteLink(linkId, payload) {
          calls.push({ method: 'DELETE', linkId, payload: { ...payload } });
          return Promise.reject(new Error('恢复时不应自动重放删'));
        },
        fetchLinks() {
          calls.push({ method: 'GET' });
          return Promise.resolve({
            links: serverLinks.map(l => ({ ...l })), updatedAt: 'T2', dangling: [], corrupt: false,
          });
        },
        isBlocked: () => false,
        onChange: () => {},
        onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(),
        now: () => 1000,
        setTimeout: () => 1,
        clearTimeout: () => {},
      });
      saver.load('p_restore', {
        links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false,
      });
      const pending = [
        { op: 'create', linkId: 'tmp_c', request: { from: 'pn_a', to: 'pn_b', type: 'refutes', label: '恢复创建' }, baseUpdatedAt: 'T0', state: 'uncertain' },
        { op: 'update', linkId: 'l_old', request: { label: '恢复标签' }, baseUpdatedAt: 'T0_old', before: { type: 'supports', label: 'orig', updatedAt: 'L1' }, state: 'pending' },
        { op: 'delete', linkId: 'l_del', baseUpdatedAt: 'T0_old', before: { type: 'cites', label: 'del', updatedAt: 'L2' }, state: 'pending' },
      ];
      const restored = await saver.restorePending(pending);
      eq(restored.remaining, 0);
      eq(calls.map(c => c.method), ['GET', 'POST'], '恢复只重放新建，不重放改与删');
      eq(calls[1].payload, { from: 'pn_a', to: 'pn_b', type: 'refutes', label: '恢复创建' });
      eq(restored.manualLinks, [
        { kind: 'update', ref: 'l_old', request: { label: '恢复标签' }, before: { type: 'supports', label: 'orig' }, link: null },
        { kind: 'delete', ref: 'l_del', request: null, before: { type: 'cites', label: 'del' }, link: null },
      ]);
      const st = saver.getState();
      eq(st.links.map(l => l.id).sort(), ['l_created', 'l_del', 'l_old']);
      eq(st.links.find(l => l.id === 'l_old').label, 'orig', '待存改不自动重放');
      eq(st.links.find(l => l.id === 'l_del').label, 'del', '待存删不自动重放');
      eq(st.updatedAt, 'T3');
      eq(saver.getPendingRecovery(), []);
      eq(toasts, []);
    }
    /* restorePending 重复跳过：本地/已知视图已有同 (from,to,type) 的新建不重发 POST，视为已保存 */
    {
      const calls = [];
      const serverLinks = [{ id: 'l_dup', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'orig', createdAt: 'C1', updatedAt: 'L1' }];
      const saver = createLinkSaver({
        createLink: (pid, payload) => {
          calls.push('POST');
          const l = { id: 'l_new_1', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C2', updatedAt: 'L2' };
          return Promise.resolve({ link: { ...l }, updatedAt: 'T2' });
        },
        updateLink: () => { calls.push('PATCH'); return Promise.reject(new Error('不应自动重放改')); },
        deleteLink: () => { calls.push('DELETE'); return Promise.reject(new Error('不应自动重放删')); },
        fetchLinks: () => {
          calls.push('GET');
          return Promise.resolve({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T2', dangling: [], corrupt: false });
        },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p_dup', { links: serverLinks.map(l => ({ ...l })), updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.restorePending([
        { op: 'create', linkId: 'tmp_dup', request: { from: 'pn_a', to: 'pn_b', type: 'supports', label: '恢复重复' }, baseUpdatedAt: 'T0', state: 'pending' },
        { op: 'create', linkId: 'tmp_new', request: { from: 'pn_a', to: 'pn_c', type: 'refutes', label: '恢复新' }, baseUpdatedAt: 'T0', state: 'pending' },
      ]);
      eq(r.remaining, 0);
      eq(r.manualLinks, []);
      eq(calls, ['GET', 'POST'], '重复新建应跳过不发 POST；只重放新的那条');
      const st = saver.getState();
      eq(st.links.map(l => l.id), ['l_dup', 'l_new_1'], '重复跳过视为已保存，不造重复项');
      eq(st.links.find(l => l.id === 'l_dup').label, 'orig', '已有连线不被恢复标签覆盖');
      eq(st.links.find(l => l.id === 'l_new_1').label, '恢复新');
      eq(saver.getPendingCount(), 0);
    }
    /* restorePending 重复采纳：本地不知道、但服务端已有同 (from,to,type) 时 422 link_duplicate 后重读并采纳服务端那条，不造重复 */
    {
      const calls = [];
      const serverLinks = [{ id: 'l_server', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'theirs', createdAt: 'C1', updatedAt: 'L1' }];
      const saver = createLinkSaver({
        createLink: () => { calls.push('POST'); return Promise.reject(Object.assign(new Error('关系已存在'), { status: 422, code: 'link_duplicate' })); },
        updateLink: () => { calls.push('PATCH'); return Promise.reject(new Error('不应自动重放改')); },
        deleteLink: () => { calls.push('DELETE'); return Promise.reject(new Error('不应自动重放删')); },
        fetchLinks: () => { calls.push('GET'); return Promise.resolve({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T2', dangling: [], corrupt: false }); },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p_dup2', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.restorePending([
        { op: 'create', linkId: 'tmp_dup2', request: { from: 'pn_a', to: 'pn_b', type: 'supports', label: 'mine' }, baseUpdatedAt: 'T0', state: 'pending' },
      ]);
      eq(r.remaining, 0);
      eq(calls, ['GET', 'POST', 'GET'], '恢复新建遇 422 重复后重读一次并完成，不二次 POST');
      const st = saver.getState();
      eq(st.links.map(l => l.id), ['l_server'], '采纳服务端那条，不造重复临时项');
      eq(st.links[0].label, 'theirs');
      eq(saver.getPendingCount(), 0);
    }
  });

  await ta('T-82 本地存储不可用/配额满：降级一次、后续 no-op、不抛异常、写 false/读 null；旧桩 length=0 兼容；不进 safe', async () => {
    /* 1) setItem 配额满 */
    {
      const storage = makeLocalStorage();
      const sched = makeScheduler();
      let deg = 0; let degReason = '';
      const rec = createLocalRecovery({
        storage, now: () => 5000,
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
        onDegraded: (r) => { deg++; degReason = r; },
      });
      storage._setFail(function (op) { return op === 'setItem'; });
      rec.scheduleSnapshot('p1', { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1', pendingLinks: [] });
      eq(sched.pending(), 1);
      must(sched.runNext() === 1000, '节流延时 1000');
      eq(rec.isDegraded(), true);
      eq(deg, 1);
      must(typeof degReason === 'string' && degReason.length > 0, '降级原因应为非空串');
      eq(rec.writeSnapshot('p1', { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1' }), false);
      eq(rec.writeDraft('p1', 'pn_a', { body: 'x', baseUpdatedAt: 'T1', baseContentHash: 'h' }), false);
      eq(rec.readSnapshot('p1'), null);
      eq(rec.readDraft('p1', 'pn_a'), null);
      eq(rec.listDrafts('p1'), []);
      eq(rec.usageBytes('p1'), 0);
      rec.scheduleSnapshot('p1', {});
      rec.scheduleDraft('p1', 'pn_a', {});
      rec.clearSnapshot('p1');
      rec.clearDraft('p1', 'pn_a');
      rec.clearAllForPaper('p1');
      eq(sched.pending(), 0);
      eq(deg, 1, 'onDegraded 只调一次');
    }
    /* 2) getItem 抛异常：读降级一次、写 false */
    {
      const storage = makeLocalStorage();
      storage._setFail(function (op) { return op === 'getItem'; });
      let deg = 0;
      const rec = createLocalRecovery({ storage, now: () => 5000, onDegraded: () => { deg++; } });
      eq(rec.readSnapshot('p1'), null);
      eq(deg, 1);
      eq(rec.readDraft('p1', 'pn_a'), null);
      eq(rec.listDrafts('p1'), []);
      eq(rec.writeSnapshot('p1', { canvas: {}, notes: {}, baseUpdatedAt: null }), false);
      eq(deg, 1);
      eq(rec.isDegraded(), true);
    }
    /* 3) storage 明确不可用（null）与全局访问抛错：不抛异常 */
    {
      let deg = 0;
      const rec = createLocalRecovery({ storage: null, now: () => 5000, onDegraded: () => { deg++; } });
      eq(rec.readSnapshot('p1'), null);
      eq(deg, 1);
      eq(rec.writeSnapshot('p1', {}), false);
      const had = Object.prototype.hasOwnProperty.call(globalThis, 'localStorage');
      const saved = globalThis.localStorage;
      try {
        Object.defineProperty(globalThis, 'localStorage', {
          configurable: true,
          get() { throw new Error('SecurityError'); },
        });
        let deg2 = 0;
        const rec2 = createLocalRecovery({ now: () => 5000, onDegraded: () => { deg2++; } });
        eq(rec2.readSnapshot('p2'), null);
        eq(deg2, 1);
        eq(rec2.writeSnapshot('p2', {}), false);
        eq(deg2, 1);
      } finally {
        if (had) Object.defineProperty(globalThis, 'localStorage', { configurable: true, writable: true, value: saved });
        else delete globalThis.localStorage;
      }
    }
    /* 4) 旧 DOM 桩 localStorage（length:0、key 返回 null）兼容 */
    {
      const oldStub = {
        getItem() { return null; }, setItem() {}, removeItem() {},
        key() { return null; }, clear() {}, length: 0,
      };
      let deg = 0;
      const rec = createLocalRecovery({ storage: oldStub, now: () => 5000, onDegraded: () => { deg++; } });
      eq(rec.readSnapshot('p'), null);
      eq(rec.writeSnapshot('p', { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: null }), true);
      eq(rec.listDrafts('p'), []);
      eq(rec.usageBytes('p'), 0);
      eq(rec.isDegraded(), false);
      eq(deg, 0);
    }
    /* 5) 文献库打开阅读器时 localStorage 全不可用（读写都抛）：不抛、不进 safe、提示一次、保存照常 */
    {
      const badStorage = makeLocalStorage();
      badStorage._setFail(function (op) { return op === 'getItem' || op === 'setItem'; });
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_lsbad', 'LS bad');
        const note = makeSummaryNote('p_lsbad', 'pn_l', 'ls body');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_lsbad',
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: { pn_l: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        const puts = [];
        const patches = [];
        let seqNote = 0;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_lsbad' && method === 'GET')
            return Promise.resolve(mkRes({ paper, notes: [note], layout }));
          if (url === '/api/paper-library/papers/p_lsbad/layout' && method === 'PUT') {
            puts.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ layout: { ...layout, updatedAt: '2026-12-23T00:00:01.000Z' } }));
          }
          if (url === '/api/paper-library/notes/pn_l' && method === 'PATCH') {
            const body = JSON.parse(init.body);
            patches.push(body);
            seqNote++;
            return Promise.resolve(mkRes({
              note: Object.assign({}, note, {
                body: body.body, tags: body.tags,
                updatedAt: '2026-12-23T00:00:0' + (seqNote + 1) + '.000Z',
                contentHash: 'sha256:lsbad-' + seqNote,
              }),
            }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t82=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_lsbad', 'LS bad', 'pn_l');
        eq(mod.getSafeState().safe, false, '本地存储故障不应进入 safe');
        must(toastTexts(b).filter(t => /本地恢复不可用/.test(t)).length === 1,
          '本地存储不可用应页面提示一次：' + JSON.stringify(toastTexts(b)));
        /* 编辑与保存照常：打开编辑器输入正文并 Ctrl+S 保存 */
        const cards = el.querySelector('#plrStickyLayer')._children;
        eq(cards.length, 1);
        const card = cards[0];
        card.querySelector('[data-act="edit"]').onclick();
        const bodyStub = card.querySelector('.plr-sticky-body');
        must(!!bodyStub._children[0], '本地存储故障时编辑器未打开');
        const editTa = bodyStub._children[0]._children[0];
        editTa.value = 'edited while storage bad';
        fireInput(editTa);
        let prevented = false;
        b.emitDoc('keydown', {
          key: 's', ctrlKey: true, metaKey: false, altKey: false, shiftKey: false,
          preventDefault: function () { prevented = true; }, stopPropagation: function () {},
        });
        for (let i = 0; i < 40 && patches.length === 0; i++) await tick();
        eq(patches.length, 1, '本地存储故障时编辑保存应照常发 PATCH');
        eq(patches[0].body, 'edited while storage bad');
        eq(prevented, true);
        for (let i = 0; i < 20 && bodyStub.classList.contains('editing'); i++) await tick();
        eq(bodyStub.classList.contains('editing'), false, '保存成功后编辑器应关闭');
        eq(mod.getSafeState().safe, false, '编辑保存后不应进入 safe');
        must(toastTexts(b).filter(t => /本地恢复不可用/.test(t)).length === 1, '降级提示不应重复');
        await mod.closeReader();
        await drain(4);
        eq(puts.length, 1, '本地存储不可用时布局保存应照常（令牌降级为空）');
        eq(mod.getSafeState().safe, false);
        /* 刷新（重开阅读器）：没有持久化的恢复快照/草稿，不应出现恢复提示 */
        const el2 = await openReaderAndWait(b, mod, 'p_lsbad', 'LS bad');
        const notices2 = el2.querySelector('#plrNotices');
        must(!/本地恢复|本地草稿|恢复/.test(notices2.innerHTML || ''),
          '刷新后不应出现恢复提示：' + notices2.innerHTML);
        eq(toastTexts(b).filter(t => /本地恢复不可用/.test(t)).length, 1, '刷新后降级提示仍只一次');
        eq(mod.getSafeState().safe, false);
        await mod.closeReader();
        await drain(4);
      }, { localStorage: badStorage });
    }
  });

  await ta('T-68 连线渲染与编辑条（DOM 桩）：按类型着色/终点箭头/选中、点空白取消、编辑条改类型标签、删除后撤销入口', async () => {
    await withFakeBrowser(async (b) => {
      const canvasEl = b.doc.createElement('div');
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const layout = {
        notes: {
          a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          b: { x: 10, y: 1, w: 6, h: 5, z: 2, open: true },
        },
      };
      const state = {
        links: [{ id: 'l1', from: 'a', to: 'b', type: 'supports', label: '原标签' }],
        corrupt: false,
      };
      const toasts = [];
      const selected = [];
      const calls = [];
      const saver = {
        getState: () => state,
        update(id, patch) {
          calls.push({ method: 'update', id, patch: { ...patch } });
          const link = state.links.find(l => l.id === id);
          Object.assign(link, patch);
          return Promise.resolve({ ok: true, status: 'saved', link: { ...link }, updatedAt: 'T2' });
        },
        remove(id) {
          calls.push({ method: 'remove', id });
          state.links = state.links.filter(l => l.id !== id);
          return Promise.resolve({ ok: true, status: 'saved', deleted: true, link: {}, updatedAt: 'T3' });
        },
        canUndoDelete: () => true,
        undoDelete() {
          calls.push({ method: 'undo' });
          return Promise.resolve({ ok: true, status: 'saved', link: { id: 'l_new' }, updatedAt: 'T4' });
        },
      };
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver,
        getNotes: () => [{ id: 'a' }, { id: 'b' }],
        getLayout: () => layout,
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => state,
        isBlocked: () => false,
        isActive: () => true,
        isNoteOpen: () => true,
        openNote: () => {},
        onSelectLink: (id) => selected.push(id),
        onDegradedChange: () => {},
        onToast: (text) => toasts.push(text),
        requestAnimationFrame: () => 1,
        cancelAnimationFrame: () => {},
      });
      ui.render();
      must(/stroke="#4CC38A"/.test(svgEl._html), 'supports 类型未用绿色描边：' + svgEl._html.slice(0, 300));
      must(/marker-end="url\(#plr-link-arrow-supports\)"/.test(svgEl._html), '缺失终点箭头标记');
      must(/data-link-id="l1"/.test(svgEl._html), '连线路径缺 data-link-id');
      let labelsEl = canvasEl._children.find(c => c.className === 'plr-link-labels');
      eq(labelsEl._children[0]._children[0].textContent, '原标签');

      /* 点 SVG 连线选中 -> 编辑条出现 */
      const svgClick = svgEl._listeners.get('click')[0];
      must(typeof svgClick === 'function', 'SVG 未绑定点击选中监听');
      svgClick({ target: { getAttribute: (k) => (k === 'data-link-id' ? 'l1' : null) } });
      eq(ui.getSelectedLinkId(), 'l1');
      must(selected.indexOf('l1') >= 0, '选中未通知 onSelectLink');
      ui.render();
      must(/plr-link-edge selected/.test(svgEl._html), '选中连线未加 selected 类');
      let editor = host._children.find(c => c.className === 'plr-link-editor');
      must(!!editor, '选中连线未出现编辑条');
      const typeRow = editor._children[0];
      eq(typeRow._children.length, 5);
      const input = editor._children[1];
      eq(input.value, '原标签');
      eq(input.maxLength, 200);
      typeRow._children.find(btn => btn.getAttribute('data-type') === 'refutes')
        .onclick({ preventDefault() {} });
      input.value = '新标签';
      const actions = editor._children[2];
      actions._children[0].onclick({ preventDefault() {} });
      await drain(3);
      eq(calls[0], { method: 'update', id: 'l1', patch: { type: 'refutes', label: '新标签' } });
      ui.render();
      must(/stroke="#E06C75"/.test(svgEl._html), '改类型后颜色未更新');
      must(/marker-end="url\(#plr-link-arrow-refutes\)"/.test(svgEl._html), '改类型后箭头未更新');
      labelsEl = canvasEl._children.find(c => c.className === 'plr-link-labels');
      eq(labelsEl._children[0]._children[0].textContent, '新标签');

      /* 点空白取消选中并收起编辑条 */
      const canvasClick = canvasEl._listeners.get('click')[0];
      must(typeof canvasClick === 'function', '画布未绑定点空白取消选中');
      canvasClick({ target: canvasEl });
      eq(ui.getSelectedLinkId(), null);
      ui.render();
      eq(host._children.filter(c => c.className === 'plr-link-editor').length, 0, '点空白后编辑条未移除');

      /* 重新选中 -> 删除 -> 撤销入口 */
      svgClick({ target: { getAttribute: (k) => (k === 'data-link-id' ? 'l1' : null) } });
      ui.render();
      editor = host._children.find(c => c.className === 'plr-link-editor');
      must(!!editor, '重新选中未出现编辑条');
      editor._children[2]._children[1].onclick({ preventDefault() {} });
      await drain(3);
      eq(calls[1], { method: 'remove', id: 'l1' });
      eq(ui.getSelectedLinkId(), null);
      eq(host._children.filter(c => c.className === 'plr-link-editor').length, 0);
      const undoEl = host._children.find(c => c.className === 'plr-link-undo');
      must(!!undoEl, '删除成功后缺撤销入口');
      const undoBtn = undoEl._children.find(c => typeof c.onclick === 'function');
      must(!!undoBtn && /撤销/.test(undoBtn.textContent), '撤销按钮文案不对');
      undoBtn.onclick({ preventDefault() {} });
      await drain(3);
      eq(calls[2], { method: 'undo' });
      must(toasts.some(t => /已撤销删除/.test(t)), '撤销成功缺提示');
      ui.destroy();
    });
  });

  await ta('T-64 关闭阅读器冲刷顺序（DOM 桩）：先冲刷待存连线再冲刷布局，连线完成前不发布局 PUT', async () => {
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_closeorder', 'Close order');
      const n1 = makeSummaryNote('p_closeorder', 'pn_1', 'one');
      const n2 = makeSummaryNote('p_closeorder', 'pn_2', 'two');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_closeorder',
        canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_2: { x: 10, y: 1, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: '2026-12-23T00:00:00.000Z',
      };
      let postDeferred = null;
      let postResolved = false;
      let putSawPostDone = null;
      const posts = [];
      const puts = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_closeorder' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout,
            links: [], linksUpdatedAt: '1970-01-01T00:00:00.000Z', danglingLinkIds: [],
            linksCorrupt: false, layoutCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_closeorder/links' && method === 'POST') {
          const body = JSON.parse(init.body);
          posts.push(body);
          postDeferred = deferred();
          return postDeferred.promise;
        }
        if (url === '/api/paper-library/papers/p_closeorder/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          putSawPostDone = postResolved;
          return Promise.resolve(mkRes({
            layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: '2026-12-23T00:00:09.000Z' },
          }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-closeorder=' + Date.now());
      mod.openReader('p_closeorder', 'pn_1'); /* focusNoteId 触发一次布局待保存 */
      let el = null;
      for (let i = 0; i < 40 && !el; i++) {
        await tick();
        el = b.dom.body._children.find(c => c.className === 'plr-overlay');
        if (el && el.querySelector('#plrTitle').textContent !== 'Close order') el = null;
      }
      must(!!el, '关闭顺序用例阅读器未加载');
      const layer = el.querySelector('#plrStickyLayer');
      eq(layer._children.length, 2);
      const canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
      const card1 = layer._children.find(c => c.dataset.note === 'pn_1');
      const port = card1.querySelector('.plr-link-port');
      port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
      b.emitWin('pointerup', { clientX: 260, clientY: 50 });
      const chooserEl = el._children.find(c => c.className === 'plr-link-chooser');
      must(!!chooserEl, '拖线后未弹出类型选择条');
      const actions = chooserEl._children.find(c => c.className === 'plr-link-actions');
      actions._children[0].onclick({ preventDefault() {} });
      for (let i = 0; i < 30 && !postDeferred; i++) await tick();
      must(!!postDeferred, '确认连线后未发出 POST');
      eq(posts[0], { from: 'pn_1', to: 'pn_2', type: 'supports', label: '' });
      /* 关闭阅读器：连线仍在途 -> 布局 PUT 不得先发 */
      const closeP = mod.closeReader();
      await drain(4);
      eq(puts.length, 0, '待存连线冲刷完成前不得先发布局 PUT');
      postResolved = true;
      postDeferred.resolve(mkRes({
        link: { id: 'l_new', from: 'pn_1', to: 'pn_2', type: 'supports', label: '', createdAt: 'C', updatedAt: 'L' },
        updatedAt: '2026-12-23T00:00:05.000Z',
      }, 201));
      await closeP;
      await drain(5);
      eq(puts.length, 1, '连线冲刷完成后应再冲刷布局');
      eq(putSawPostDone, true, '布局 PUT 发生在连线完成之前');
      eq(puts[0].baseUpdatedAt, '2026-12-23T00:00:00.000Z');
      eq(puts[0].notes.pn_1.open, true);
    });
  });

  await ta('T-81 恢复提示与选择（DOM 桩）：重开提示恢复/丢弃；恢复应用快照并重放待存连线、保存后清快照；丢弃清除快照', async () => {
    async function waitUntil(cond, ms) {
      const end = Date.now() + (ms || 800);
      while (Date.now() < end) {
        if (cond()) return true;
        await new Promise(r => setTimeout(r, 10));
      }
      return cond();
    }
    const key = 'lxp.plr.recover.p_rec';
    const snapshot = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_r: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T0',
      pendingLinks: [{ op: 'create', linkId: 'tmp_snap', request: { from: 'pn_r', to: 'pn_r2', type: 'supports', label: '恢复连' }, baseUpdatedAt: 'T0', state: 'pending' }],
      savedAt: Date.now(),
    };
    /* 1) 选择恢复 */
    {
      const storage = makeLocalStorage();
      storage.setItem(key, JSON.stringify(snapshot));
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_rec', 'Recover paper');
        const r1 = makeSummaryNote('p_rec', 'pn_r', 'r one');
        const r2 = makeSummaryNote('p_rec', 'pn_r2', 'r two');
        const serverLayout = {
          schema: 'paper-layout/1', paper: 'p_rec',
          canvas: { x: 0, y: 0, zoom: 1 }, notes: {},
          updatedAt: 'T_server',
        };
        const posts = [];
        const puts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          const body = init.body ? JSON.parse(init.body) : null;
          if (url === '/api/paper-library/papers/p_rec' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [r1, r2], layout: serverLayout,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [],
              linksCorrupt: false, layoutCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_rec/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/p_rec/links' && method === 'POST') {
            posts.push(body);
            return Promise.resolve(mkRes({
              link: { id: 'l_rec', from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L1' },
              updatedAt: 'T2',
            }, 201));
          }
          if (url === '/api/paper-library/papers/p_rec/layout' && method === 'PUT') {
            puts.push(body);
            return Promise.resolve(mkRes({
              layout: { schema: 'paper-layout/1', paper: 'p_rec', canvas: body.canvas, notes: body.notes, updatedAt: 'T3' },
            }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-rec-restore=' + Date.now());
        mod.openReader('p_rec');
        let el = null;
        for (let i = 0; i < 40 && !el; i++) {
          await tick();
          el = b.dom.body._children.find(c => c.className === 'plr-overlay');
          if (el && el.querySelector('#plrTitle').textContent !== 'Recover paper') el = null;
        }
        must(!!el, '恢复用例阅读器未加载');
        const notices = el.querySelector('#plrNotices');
        must(/发现未保存的本地恢复/.test(notices.innerHTML) && /恢复/.test(notices.innerHTML) && /丢弃/.test(notices.innerHTML),
          '重开未提示恢复/丢弃：' + notices.innerHTML);
        eq(el.querySelector('#plrStickyLayer')._children.length, 0, '未恢复前不应展开本地快照布局');
        notices.querySelector('[data-recovery="restore"]').onclick();
        must(await waitUntil(() => posts.length === 1 && puts.length === 1), '恢复后未重放连线/保存布局');
        eq(posts[0], { from: 'pn_r', to: 'pn_r2', type: 'supports', label: '恢复连' });
        eq(puts[0].canvas, { x: 7, y: 8, zoom: 1.5 });
        eq(puts[0].notes.pn_r.open, true);
        eq(puts[0].baseUpdatedAt, 'T_server', '恢复保存应以当前服务端版本为基准，不沿用快照旧基准');
        must(!/发现未保存的本地恢复/.test(notices.innerHTML), '恢复后提示横幅未消失');
        eq(el.querySelector('#plrStickyLayer')._children.length, 1, '恢复后应展开快照里的便利贴');
        must(await waitUntil(() => storage.getItem(key) === null, 600), '保存成功后恢复快照未清除');
        await mod.closeReader();
        await drain(4);
      }, { localStorage: storage });
    }
    /* 2) 选择丢弃 */
    {
      const storage = makeLocalStorage();
      storage.setItem(key, JSON.stringify(snapshot));
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_rec', 'Recover paper');
        const r1 = makeSummaryNote('p_rec', 'pn_r', 'r one');
        const serverLayout = {
          schema: 'paper-layout/1', paper: 'p_rec',
          canvas: { x: 0, y: 0, zoom: 1 }, notes: {},
          updatedAt: 'T_server',
        };
        const puts = [];
        const posts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_rec' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [r1], layout: serverLayout,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [],
              linksCorrupt: false, layoutCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_rec/layout' && method === 'PUT') {
            puts.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ layout: serverLayout }));
          }
          if (url === '/api/paper-library/papers/p_rec/links' && method === 'POST') {
            posts.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ link: {}, updatedAt: 'T2' }, 201));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-rec-discard=' + Date.now());
        mod.openReader('p_rec');
        let el = null;
        for (let i = 0; i < 40 && !el; i++) {
          await tick();
          el = b.dom.body._children.find(c => c.className === 'plr-overlay');
          if (el && el.querySelector('#plrTitle').textContent !== 'Recover paper') el = null;
        }
        must(!!el, '丢弃用例阅读器未加载');
        const notices = el.querySelector('#plrNotices');
        must(/发现未保存的本地恢复/.test(notices.innerHTML), '丢弃用例缺恢复提示');
        notices.querySelector('[data-recovery="discard"]').onclick();
        eq(storage.getItem(key), null, '选择丢弃后快照键应删除');
        must(!/发现未保存的本地恢复/.test(notices.innerHTML), '丢弃后提示横幅未消失');
        await drain(4);
        eq(puts.length, 0);
        eq(posts.length, 0);
        eq(el.querySelector('#plrStickyLayer')._children.length, 0);
        await mod.closeReader();
        await drain(3);
      }, { localStorage: storage });
    }
  });

  await ta('T-64 同客户端连续写同一连线：update→update 与 update→remove 串行用新 baseUpdatedAt，不误判 409、不丢第二笔/删除', async () => {
    function makeMockSaver() {
      let serverUpdatedAt = 'T1';
      let seq = 0;
      const calls = [];
      const serverLinks = [{ id: 'l1', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'old', createdAt: 'C1', updatedAt: 'L1' }];
      const saver = createLinkSaver({
        createLink() { return Promise.reject(new Error('unexpected POST')); },
        updateLink(linkId, payload) {
          calls.push({ method: 'PATCH', linkId, payload: { ...payload } });
          if (payload.baseUpdatedAt !== serverUpdatedAt) {
            return Promise.reject(Object.assign(new Error('conflict'), {
              status: 409, code: 'updated_at_mismatch', serverVersion: { updatedAt: serverUpdatedAt },
            }));
          }
          const idx = serverLinks.findIndex(l => l.id === linkId);
          if (idx < 0) return Promise.reject(Object.assign(new Error('not found'), { status: 404 }));
          const next = { ...serverLinks[idx] };
          if (payload.type !== undefined) next.type = payload.type;
          if (payload.label !== undefined) next.label = payload.label;
          seq++;
          serverUpdatedAt = 'T' + (seq + 1);
          next.updatedAt = 'L' + (seq + 1);
          serverLinks[idx] = next;
          return Promise.resolve({ link: { ...next }, updatedAt: serverUpdatedAt });
        },
        deleteLink(linkId, payload) {
          calls.push({ method: 'DELETE', linkId, payload: { ...payload } });
          if (payload.baseUpdatedAt !== serverUpdatedAt) {
            return Promise.reject(Object.assign(new Error('conflict'), {
              status: 409, code: 'updated_at_mismatch', serverVersion: { updatedAt: serverUpdatedAt },
            }));
          }
          const idx = serverLinks.findIndex(l => l.id === linkId);
          if (idx < 0) return Promise.reject(Object.assign(new Error('not found'), { status: 404 }));
          const removed = serverLinks.splice(idx, 1)[0];
          seq++;
          serverUpdatedAt = 'T' + (seq + 1);
          return Promise.resolve({ deleted: true, link: { ...removed }, updatedAt: serverUpdatedAt });
        },
        fetchLinks() {
          calls.push({ method: 'GET' });
          return Promise.resolve({ links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false });
        },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p_chain', { links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false });
      return { saver, calls, serverLinks };
    }
    /* update → update：第二笔带前一笔成功后的新 base */
    {
      const m = makeMockSaver();
      const p1 = m.saver.update('l1', { type: 'refutes' });
      const p2 = m.saver.update('l1', { label: 'new label' });
      const [r1, r2] = await Promise.all([p1, p2]);
      eq(r1.status, 'saved');
      eq(r2.status, 'saved');
      eq(m.calls.map(c => c.method), ['PATCH', 'PATCH']);
      eq(m.calls[0].payload.baseUpdatedAt, 'T1');
      eq(m.calls[1].payload.baseUpdatedAt, 'T2');
      must(!m.calls.some(c => c.method === 'GET'), '同客户端连续写不应触发 409 重取');
      const st = m.saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].type, 'refutes');
      eq(st.links[0].label, 'new label');
      eq(st.links[0].pending, undefined);
      eq(m.serverLinks[0].type, 'refutes');
      eq(m.serverLinks[0].label, 'new label');
    }
    /* update → remove：删除带新 base，成功清空，无幽灵项 */
    {
      const m = makeMockSaver();
      const p1 = m.saver.update('l1', { label: 'before delete' });
      const p2 = m.saver.remove('l1');
      const [r1, r2] = await Promise.all([p1, p2]);
      eq(r1.status, 'saved');
      eq(r2.status, 'saved');
      eq(r2.deleted, true);
      eq(m.calls.map(c => c.method), ['PATCH', 'DELETE']);
      eq(m.calls[1].payload.baseUpdatedAt, 'T2');
      must(!m.calls.some(c => c.method === 'GET'), 'update→remove 不应被旧 base 触发 409');
      eq(m.saver.getState().links, []);
      eq(m.serverLinks, []);
    }
  });

  await ta('T-64 临时连线在途可编辑/删除：create 成功后改删改挂真实 id，不产生幽灵 tmp 项；create 422 时也不残留', async () => {
    function makeServer(rejectCreate) {
      const server = { updatedAt: 'T1', links: [], calls: [], gate: null };
      const deps = {
        createLink(pid, payload) {
          server.calls.push({ method: 'POST', payload: { ...payload } });
          if (rejectCreate)
            return Promise.reject(Object.assign(new Error('bad'), { status: 422, code: 'link_label_too_long' }));
          const make = () => {
            const link = {
              id: 'l_new', from: payload.from, to: payload.to, type: payload.type, label: payload.label,
              createdAt: 'C1', updatedAt: 'L1',
            };
            server.links.push(link);
            server.updatedAt = 'T2';
            return { link: { ...link }, updatedAt: server.updatedAt };
          };
          return server.gate ? server.gate.then(make) : Promise.resolve(make());
        },
        updateLink(linkId, payload) {
          server.calls.push({ method: 'PATCH', linkId, payload: { ...payload } });
          if (String(linkId).indexOf('tmp_') === 0)
            return Promise.reject(Object.assign(new Error('not found'), { status: 404, code: 'not_found' }));
          if (payload.baseUpdatedAt !== server.updatedAt)
            return Promise.reject(Object.assign(new Error('conflict'), {
              status: 409, code: 'updated_at_mismatch', serverVersion: { updatedAt: server.updatedAt },
            }));
          const idx = server.links.findIndex(l => l.id === linkId);
          if (idx < 0) return Promise.reject(Object.assign(new Error('not found'), { status: 404 }));
          const next = { ...server.links[idx] };
          if (payload.type !== undefined) next.type = payload.type;
          if (payload.label !== undefined) next.label = payload.label;
          next.updatedAt = 'L2';
          server.links[idx] = next;
          server.updatedAt = 'T3';
          return Promise.resolve({ link: { ...next }, updatedAt: server.updatedAt });
        },
        deleteLink(linkId, payload) {
          server.calls.push({ method: 'DELETE', linkId, payload: { ...payload } });
          if (String(linkId).indexOf('tmp_') === 0)
            return Promise.reject(Object.assign(new Error('not found'), { status: 404, code: 'not_found' }));
          if (payload.baseUpdatedAt !== server.updatedAt)
            return Promise.reject(Object.assign(new Error('conflict'), {
              status: 409, code: 'updated_at_mismatch', serverVersion: { updatedAt: server.updatedAt },
            }));
          const idx = server.links.findIndex(l => l.id === linkId);
          if (idx < 0) return Promise.reject(Object.assign(new Error('not found'), { status: 404 }));
          const removed = server.links.splice(idx, 1)[0];
          server.updatedAt = 'T3';
          return Promise.resolve({ deleted: true, link: { ...removed }, updatedAt: server.updatedAt });
        },
        fetchLinks() {
          server.calls.push({ method: 'GET' });
          return Promise.resolve({ links: server.links.map(l => ({ ...l })), updatedAt: server.updatedAt, dangling: [], corrupt: false });
        },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      };
      return { server, deps };
    }
    /* 1) create 在途时改名：update 挂到真实 id，无幽灵 tmp 项 */
    {
      const { server, deps } = makeServer(false);
      let release = null;
      server.gate = new Promise(res => { release = res; });
      const saver = createLinkSaver(deps);
      saver.load('p_tmp', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const pCreate = saver.create({ from: 'pn_a', to: 'pn_b', type: 'supports', label: 'orig' });
      await tick();
      const tmpId = saver.getState().links[0].id;
      must(tmpId.indexOf('tmp_') === 0, '临时项 id 应以 tmp_ 开头');
      const pUpd = saver.update(tmpId, { label: 'renamed' });
      release();
      const [rc, ru] = await Promise.all([pCreate, pUpd]);
      eq(rc.ok, true);
      eq(ru.ok, true);
      eq(server.calls.map(c => c.method), ['POST', 'PATCH']);
      eq(server.calls[1].linkId, 'l_new');
      eq(server.calls[1].payload.baseUpdatedAt, 'T2');
      const st = saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].id, 'l_new');
      eq(st.links[0].label, 'renamed');
      eq(st.links[0].pending, undefined);
      eq(st.links[0].unsaved, undefined);
      eq(server.links.length, 1);
      eq(server.links[0].label, 'renamed');
    }
    /* 2) create 在途时删除：删除挂到真实 id，最终清空 */
    {
      const { server, deps } = makeServer(false);
      let release = null;
      server.gate = new Promise(res => { release = res; });
      const saver = createLinkSaver(deps);
      saver.load('p_tmp', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const pCreate = saver.create({ from: 'pn_a', to: 'pn_b', type: 'refutes', label: 'to delete' });
      await tick();
      const tmpId = saver.getState().links[0].id;
      const pDel = saver.remove(tmpId);
      release();
      const [rc, rd] = await Promise.all([pCreate, pDel]);
      eq(rc.ok, true);
      eq(rd.ok, true);
      eq(rd.deleted, true);
      eq(server.calls.map(c => c.method), ['POST', 'DELETE']);
      eq(server.calls[1].linkId, 'l_new');
      eq(server.calls[1].payload.baseUpdatedAt, 'T2');
      eq(saver.getState().links, []);
      eq(server.links, []);
    }
    /* 3) create 422：排队的 update 不残留 tmp 幽灵、不发 PATCH */
    {
      const { server, deps } = makeServer(true);
      const saver = createLinkSaver(deps);
      saver.load('p_tmp', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const pCreate = saver.create({ from: 'pn_a', to: 'pn_b', type: 'extends', label: 'x' });
      const tmpId = saver.getState().links[0].id;
      const pUpd = saver.update(tmpId, { label: 'ghost' });
      const [rc, ru] = await Promise.all([pCreate, pUpd]);
      eq(rc.status, 'rejected');
      eq(ru.status, 'rejected');
      eq(server.calls.map(c => c.method), ['POST']);
      eq(saver.getState().links, []);
      eq(saver.getPendingCount(), 0);
    }
  });

  await ta('T-64 未保存连线样式与逐条重试（DOM 桩）：model 输出 pending/unsaved、SVG 虚线类与「未保存」文本、编辑条「重试保存」成功清除标记', async () => {
    const rectsById = {
      a: { left: 0, top: 0, right: 100, bottom: 80 },
      b: { left: 300, top: 40, right: 420, bottom: 160 },
    };
    const model = buildLinkRenderModel({
      links: [
        { id: 'l_u', from: 'a', to: 'b', type: 'supports', label: 'x', pending: true, unsaved: true },
        { id: 'l_p', from: 'a', to: 'b', type: 'refutes', label: '', pending: true },
      ],
      rectsById, expandedIds: ['a', 'b'], selectedId: null,
    });
    eq(model.links[0].pending, true);
    eq(model.links[0].unsaved, true);
    eq(model.links[1].pending, true);
    eq(model.links[1].unsaved, false);

    await withFakeBrowser(async (b) => {
      const canvasEl = b.doc.createElement('div');
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const layout = {
        notes: {
          a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          b: { x: 10, y: 1, w: 6, h: 5, z: 2, open: true },
        },
      };
      let failMode = true;
      let attempts = 0;
      let updatedAt = 'T1';
      let serverLink = null;
      const toasts = [];
      const saver = createLinkSaver({
        createLink(pid, payload) {
          attempts++;
          if (failMode) return Promise.reject(Object.assign(new Error('down'), { status: 500 }));
          serverLink = {
            id: 'l_ok', from: payload.from, to: payload.to, type: payload.type, label: payload.label,
            createdAt: 'C1', updatedAt: 'L1',
          };
          updatedAt = 'T2';
          return Promise.resolve({ link: { ...serverLink }, updatedAt });
        },
        updateLink: () => Promise.reject(new Error('no')),
        deleteLink: () => Promise.reject(new Error('no')),
        fetchLinks: () => Promise.resolve({ links: [], updatedAt, dangling: [], corrupt: false }),
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p_unsaved', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver,
        getNotes: () => [{ id: 'a' }, { id: 'b' }],
        getLayout: () => layout,
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => saver.getState(),
        isBlocked: () => false, isActive: () => true,
        onSelectLink: () => {}, onDegradedChange: () => {}, onToast: (t) => toasts.push(t),
        requestAnimationFrame: (fn) => { fn(0); return 1; }, cancelAnimationFrame: () => {},
      });
      const created = await saver.create({ from: 'a', to: 'b', type: 'supports', label: '重要' });
      eq(created.status, 'unsaved');
      eq(attempts, 4);
      ui.render();
      must(/plr-link-edge[^"]*pending[^"]*unsaved/.test(svgEl._html), '未保存连线未加 pending/unsaved 类：' + svgEl._html.slice(0, 300));
      const labelsEl = canvasEl._children.find(c => c.className === 'plr-link-labels');
      must(!!labelsEl, '缺标签层');
      const wrap = labelsEl._children[0];
      must(!!wrap && /unsaved/.test(wrap.className), '未保存标签元素缺 unsaved 类');
      must(wrap._children.some(c => c.textContent === '未保存'), '未保存标签缺「未保存」纯文本标记');
      must(!svgEl._html.includes('<img') && wrap._children.every(c => c.innerHTML === ''), '未保存标签必须纯文本');

      /* 选中临时未保存连线：编辑条给出逐条「重试保存」入口 */
      const svgClick = svgEl._listeners.get('click')[0];
      must(typeof svgClick === 'function', 'SVG 缺点击监听');
      svgClick({ target: { getAttribute: (k) => (k === 'data-link-id' ? 'tmp_1' : null) } });
      eq(ui.getSelectedLinkId(), 'tmp_1');
      ui.render();
      let editor = host._children.find(c => c.className === 'plr-link-editor');
      must(!!editor, '未保存连线选中后缺编辑条');
      let retryBtn = editor._children[2]._children.find(c => c.className === 'plr-link-retry');
      must(!!retryBtn && retryBtn.textContent === '重试保存', '编辑条缺「重试保存」按钮');
      failMode = false;
      retryBtn.onclick({ preventDefault() {} });
      for (let i = 0; i < 20 && saver.getPendingCount() > 0; i++) await drain(2);
      eq(saver.getPendingCount(), 0);
      must(saver.getState().links[0].id === 'l_ok', '重试成功后应替换成真实 id');
      eq(saver.getState().links[0].unsaved, undefined);
      eq(saver.getState().links[0].pending, undefined);
      eq(serverLink.label, '重要');
      ui.render();
      must(!/unsaved/.test(svgEl._html), '重试成功后 SVG 不应再有 unsaved 类：' + svgEl._html.slice(0, 300));
      editor = host._children.find(c => c.className === 'plr-link-editor');
      must(!editor || !editor._children[2]._children.some(c => c.className === 'plr-link-retry'), '重试成功后不应再显示重试按钮');
      must(toasts.some(t => /未保存连线已保存/.test(t)), '重试成功缺提示：' + JSON.stringify(toasts));
      ui.destroy();
    });
  });

  await ta('T-80 保存时布局损坏（DOM 桩）：PUT 422 layout_corrupt → 布局损坏横幅/隔离并重置按钮/保存禁用，本地改动进恢复快照，不自动重试', async () => {
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_lc', 'Layout corrupt on save');
      const note = makeSummaryNote('p_lc', 'pn_lc', 'body');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_lc',
        canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_lc: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: '2026-12-23T00:00:00.000Z',
      };
      let layoutCorrupt = false;
      const puts = [];
      let gets = 0;
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_lc' && method === 'GET') {
          gets++;
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt,
            links: [], linksUpdatedAt: '1970-01-01T00:00:00.000Z', danglingLinkIds: [], linksCorrupt: false,
          }));
        }
        if (url === '/api/paper-library/papers/p_lc/layout' && method === 'PUT') {
          puts.push(JSON.parse(init.body));
          layoutCorrupt = true;
          return Promise.resolve(mkRes({ error: 'layout.json 已损坏；不覆盖原文件', code: 'layout_corrupt' }, 422));
        }
        if (url === '/api/paper-library/papers/p_lc/layout/reset' && method === 'POST') {
          layoutCorrupt = false;
          return Promise.resolve(mkRes({ layout: { ...layout, notes: {}, updatedAt: '1970-01-01T00:00:00.000Z' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t80-save=' + Date.now());
      let el = await openReaderAndWait(b, mod, 'p_lc', 'Layout corrupt on save');
      eq(el.querySelector('#plrNotices').innerHTML, '', '初始不应有损坏横幅');
      el.querySelector('#plrSaveLayout').onclick();
      must(await waitForCond(() => puts.length === 1 && /layout.json 已损坏/.test(el.querySelector('#plrNotices').innerHTML), 1000),
        'PUT 422 layout_corrupt 后未显示布局损坏横幅；notices=' + el.querySelector('#plrNotices').innerHTML);
      const notices = el.querySelector('#plrNotices');
      must(/原文件未改动/.test(notices.innerHTML), '横幅应说明原文件未改动');
      must(!!notices.querySelector('[data-notice-reset="layout"]'), '横幅缺隔离并重置按钮');
      eq(el.querySelector('#plrSaveLayout').disabled, true, '布局损坏时保存按钮应禁用');
      eq(el.querySelector('#plrLayoutState').textContent, '布局损坏：只读');
      /* 再点保存不重发 PUT */
      el.querySelector('#plrSaveLayout').onclick();
      await drain(4);
      eq(puts.length, 1, '布局损坏后不应再自动覆盖损坏文件');
      eq(mod.getSafeState().safe, false, '422 layout_corrupt 不应进入 safe');
      /* 本地布局改动仍写入恢复快照 */
      must(await waitForCond(() => !!b.storage.getItem('lxp.plr.recover.p_lc'), 1500),
        '保存 422 layout_corrupt 后本地改动未写入恢复快照');
      const snap = JSON.parse(b.storage.getItem('lxp.plr.recover.p_lc'));
      eq(snap.notes.pn_lc.open, true);
      /* 点横幅隔离并重置：POST reset -> 重新 GET，布局损坏横幅消失、保存恢复可用 */
      notices.querySelector('[data-notice-reset="layout"]').onclick();
      let el2 = null;
      for (let i = 0; i < 80; i++) {
        await tick();
        const cur = b.dom.body._children.find(c => c.className === 'plr-overlay');
        if (cur && cur.querySelector('#plrTitle').textContent === 'Layout corrupt on save') {
          el2 = cur;
          if (gets >= 2 && !/layout.json 已损坏/.test(cur.querySelector('#plrNotices').innerHTML)) break;
        }
      }
      must(!!el2 && gets >= 2 && !/layout.json 已损坏/.test(el2.querySelector('#plrNotices').innerHTML),
        '隔离并重置后未重新加载或布局横幅未消失；gets=' + gets);
      el = el2;
      eq(el.querySelector('#plrSaveLayout').disabled, false);
      eq(mod.getSafeState().safe, false);
      await mod.closeReader();
      await drain(4);
    }, { confirm: () => true });
  });

  await ta('T-81 未恢复快照不被布局保存清除（DOM 桩）：重开含 pendingLinks 的恢复提示，滚轮平移保存布局成功后快照与横幅仍在，选丢弃才清除', async () => {
    const key = 'lxp.plr.recover.p_sc';
    const pendKey = 'lxp.plr.recover.pending.p_sc';
    const storage = makeLocalStorage();
    const snapshot = {
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_sc: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T0_snap',
      pendingLinks: [{ op: 'create', linkId: 'tmp_sc', request: { from: 'pn_sc', to: 'pn_other', type: 'supports', label: '未存' }, baseUpdatedAt: 'T0_snap', state: 'pending' }],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(snapshot));
    const pendingOriginal = JSON.stringify([snapshot]);
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_sc', 'Snapshot stay');
      const note = makeSummaryNote('p_sc', 'pn_sc', 'sc body');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_sc',
        canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_sc: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T_srv',
      };
      const puts = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_sc' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_sc/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T2' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-keep=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_sc', 'Snapshot stay');
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '缺恢复提示');
      eq(storage.getItem(key), null, '打开后本会话快照残留应挪进待处理队列并删除');
      eq(storage.getItem(pendKey), pendingOriginal, '待处理队列存原样一代快照');
      const canvasEl = el.querySelector('#plrCanvas');
      const wheel = canvasEl._listeners.get('wheel')[0];
      must(typeof wheel === 'function', '画布缺滚轮监听');
      /* 普通滚轮平移 -> 布局保存成功（用户未点恢复/丢弃） */
      wheel({ deltaX: 0, deltaY: -30, target: canvasEl, preventDefault() {} });
      must(await waitForCond(() => puts.length === 1, 1400), '滚轮平移后布局未保存');
      eq(puts[0].canvas.y, 30);
      eq(puts[0].baseUpdatedAt, 'T_srv');
      await drain(4);
      eq(storage.getItem(pendKey), pendingOriginal, '布局保存不得改写待处理队列内容');
      eq(JSON.parse(storage.getItem(pendKey))[0].canvas, { x: 0, y: 0, zoom: 1 }, '待处理快照布局不被当前会话平移覆盖');
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '恢复横幅不应被静默清掉');
      await new Promise(r => setTimeout(r, 1150));
      await drain(4);
      eq(storage.getItem(key), null, '布局保存成功后本会话快照应清除');
      eq(storage.getItem(pendKey), pendingOriginal, '节流窗口后待处理队列仍原样');
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '节流窗口后恢复横幅仍在');
      /* 用户选丢弃只移除队首，横幅消失 */
      el.querySelector('#plrNotices').querySelector('[data-recovery="discard"]').onclick();
      eq(storage.getItem(pendKey), null, '选丢弃后移除队首（队列为空）');
      eq(storage.getItem(key), null, '丢弃不影响当前会话快照（已保存为空）');
      must(!/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '丢弃后横幅未消失');
      await mod.closeReader();
      await drain(4);
    }, { localStorage: storage });
  });

  await ta('T-71 损坏重置前确认草稿（DOM 桩）：编辑中有草稿点隔离并重置先确认丢弃；取消保留草稿且不发 reset，确认后重置并清草稿', async () => {
    let confirmAnswers = [];
    const prompts = [];
    const storage = makeLocalStorage();
    storage.setItem('lxp.plr.draft.p_rcd.pn_rcd', JSON.stringify({
      body: 'persisted draft', baseUpdatedAt: 'T0', baseContentHash: 'H0', savedAt: Date.now(),
    }));
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_rcd', 'Reset confirm draft');
      const note = makeSummaryNote('p_rcd', 'pn_rcd', 'server body');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_rcd',
        canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_rcd: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: '2026-12-23T00:00:00.000Z',
      };
      let linksCorrupt = true;
      let gets = 0;
      const resets = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_rcd' && method === 'GET') {
          gets++;
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: '1970-01-01T00:00:00.000Z', danglingLinkIds: [],
            linksCorrupt,
          }));
        }
        if (url === '/api/paper-library/papers/p_rcd/links/reset' && method === 'POST') {
          resets.push(JSON.parse(init.body));
          linksCorrupt = false;
          return Promise.resolve(mkRes({ links: [], updatedAt: '1970-01-01T00:00:00.000Z' }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t71-draft=' + Date.now());
      let el = await openReaderAndWait(b, mod, 'p_rcd', 'Reset confirm draft');
      must(/links.json 已损坏/.test(el.querySelector('#plrNotices').innerHTML), '缺关系损坏横幅');
      const card = el.querySelector('#plrStickyLayer')._children[0];
      card.querySelector('[data-act="edit"]').onclick();
      const bodyStub = card.querySelector('.plr-sticky-body');
      const editTa = bodyStub._children[0]._children[0];
      editTa.value = 'typed draft that must be confirmed';
      fireInput(editTa);
      must(!!storage.getItem('lxp.plr.draft.p_rcd.pn_rcd'), '预置草稿键应存在');
      /* 取消丢弃草稿 → 不发 reset，编辑器与草稿保留 */
      confirmAnswers = [true, false];
      el.querySelector('#plrNotices').querySelector('[data-notice-reset="links"]').onclick();
      await drain(4);
      eq(resets.length, 0, '取消丢弃草稿后不应发送 reset');
      must(prompts.some(p => /草稿/.test(p)), '缺丢弃草稿确认：' + JSON.stringify(prompts));
      eq(bodyStub.classList.contains('editing'), true, '取消丢弃后编辑器应保留');
      eq(editTa.value, 'typed draft that must be confirmed');
      must(/links.json 已损坏/.test(el.querySelector('#plrNotices').innerHTML), '取消后损坏横幅应仍在');
      /* 确认丢弃 → 发送 reset 并重新加载，横幅消失、草稿清除 */
      confirmAnswers = [true, true];
      el.querySelector('#plrNotices').querySelector('[data-notice-reset="links"]').onclick();
      let el2 = null;
      for (let i = 0; i < 80; i++) {
        await tick();
        const cur = b.dom.body._children.find(c => c.className === 'plr-overlay');
        if (cur && cur.querySelector('#plrTitle').textContent === 'Reset confirm draft') {
          el2 = cur;
          if (resets.length === 1 && gets >= 2 && !/links.json 已损坏/.test(cur.querySelector('#plrNotices').innerHTML)) break;
        }
      }
      must(!!el2 && resets.length === 1 && gets >= 2 && !/links.json 已损坏/.test(el2.querySelector('#plrNotices').innerHTML),
        '确认丢弃草稿后未完成重置/重载；resets=' + resets.length + ' gets=' + gets);
      el = el2;
      eq(resets[0].confirm, true);
      eq(storage.getItem('lxp.plr.draft.p_rcd.pn_rcd'), null, '确认丢弃后草稿键应清除');
      eq(mod.getSafeState().safe, false);
      await mod.closeReader();
      await drain(4);
    }, {
      localStorage: storage,
      confirm: (msg) => { prompts.push(String(msg || '')); return confirmAnswers.length ? !!confirmAnswers.shift() : true; },
    });
  });

  await ta('T-81 恢复本地快照前确认草稿（DOM 桩）：编辑中有草稿点恢复先确认；取消保留草稿与快照，确认后应用快照并清草稿', async () => {
    const key = 'lxp.plr.recover.p_rdr';
    const pendKey = 'lxp.plr.recover.pending.p_rdr';
    const storage = makeLocalStorage();
    const snapshot = {
      canvas: { x: 12, y: 4, zoom: 1.2 },
      notes: { pn_rdr: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_snap',
      pendingLinks: [],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(snapshot));
    const pendingOriginal = JSON.stringify([snapshot]);
    const confirmAnswers = [];
    const prompts = [];
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_rdr', 'Restore draft guard');
      const note = makeSummaryNote('p_rdr', 'pn_rdr', 'server body');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_rdr',
        canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_rdr: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T_srv',
      };
      const puts = [];
      const posts = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_rdr' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_rdr/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T_new' } }));
        }
        if (url === '/api/paper-library/papers/p_rdr/links' && method === 'POST') {
          posts.push(JSON.parse(init.body));
          return Promise.resolve(mkRes({ link: {}, updatedAt: 'T2' }, 201));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-draft=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_rdr', 'Restore draft guard');
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '缺恢复提示');
      eq(storage.getItem(key), null, '打开后本会话快照残留挪进待处理队列');
      eq(storage.getItem(pendKey), pendingOriginal, '待处理队列保持原样');
      const card = el.querySelector('#plrStickyLayer')._children[0];
      card.querySelector('[data-act="edit"]').onclick();
      const bodyStub = card.querySelector('.plr-sticky-body');
      const editTa = bodyStub._children[0]._children[0];
      editTa.value = 'typed draft before restore';
      fireInput(editTa);
      /* 取消丢弃：不应用快照、不 PUT，编辑器与草稿保留 */
      confirmAnswers.push(false);
      el.querySelector('#plrNotices').querySelector('[data-recovery="restore"]').onclick();
      await drain(4);
      must(prompts.some(p => /草稿/.test(p)), '恢复前缺丢弃草稿确认：' + JSON.stringify(prompts));
      eq(puts.length, 0, '取消丢弃草稿后不应应用快照/保存布局');
      eq(bodyStub.classList.contains('editing'), true, '取消后编辑器应保留');
      eq(editTa.value, 'typed draft before restore');
      eq(storage.getItem(pendKey), pendingOriginal, '取消后待处理队首仍保留');
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '取消后恢复横幅应保留');
      /* 确认丢弃：应用队首并移除队首，保存布局后本会话快照清除 */
      confirmAnswers.push(true);
      el.querySelector('#plrNotices').querySelector('[data-recovery="restore"]').onclick();
      must(await waitForCond(() => puts.length === 1 && storage.getItem(pendKey) === null, 1200),
        '确认恢复后未应用快照/保存/移除队首');
      must(await waitForCond(() => storage.getItem(key) === null, 800), '保存成功后本会话快照应清除');
      eq(puts[0].canvas, { x: 12, y: 4, zoom: 1.2 });
      eq(puts[0].notes.pn_rdr.x, 2);
      eq(puts[0].baseUpdatedAt, 'T_srv', '恢复保存以当前服务端版本为基准');
      eq(posts.length, 0);
      must(!/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '恢复后恢复横幅应消失');
      eq(mod.getSafeState().safe, false);
      await mod.closeReader();
      await drain(4);
    }, {
      localStorage: storage,
      confirm: (msg) => { prompts.push(String(msg || '')); return confirmAnswers.length ? !!confirmAnswers.shift() : true; },
    });
  });

  await ta('T-64 关系保存失败写恢复快照与逐条重试（DOM 桩）：5xx 用尽后快照含 pendingLinks 且界面标「未保存」，编辑条重试成功清除标记与快照', async () => {
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    const rafQueue = new Map();
    let rid = 0;
    const requestAnimationFrame = (fn) => { const id = ++rid; rafQueue.set(id, fn); return id; };
    const cancelAnimationFrame = (id) => { rafQueue.delete(id); };
    function pump(ts) {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, fn] of entries) fn(ts);
    }
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_lf', 'Link fail snapshot');
        const n1 = makeSummaryNote('p_lf', 'pn_1', 'one');
        const n2 = makeSummaryNote('p_lf', 'pn_2', 'two');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_lf',
          canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_2: { x: 10, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: '2026-12-23T00:00:00.000Z',
        };
        let fail = true;
        let postAttempts = 0;
        const posts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_lf' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout, layoutCorrupt: false,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_lf/links' && method === 'POST') {
            postAttempts++;
            const body = JSON.parse(init.body);
            posts.push(body);
            if (fail) return Promise.resolve(mkRes({ error: 'server down' }, 500));
            return Promise.resolve(mkRes({
              link: { id: 'l_retry', from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L' },
              updatedAt: 'T2',
            }, 201));
          }
          if (url === '/api/paper-library/papers/p_lf/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/p_lf/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T3' } }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t64-snap=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_lf', 'Link fail snapshot');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const layer = el.querySelector('#plrStickyLayer');
        eq(layer._children.length, 2);
        const card1 = layer._children.find(c => c.dataset.note === 'pn_1');
        const port = card1.querySelector('.plr-link-port');
        port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
        b.emitWin('pointerup', { clientX: 260, clientY: 50 });
        const chooserEl = el._children.find(c => c.className === 'plr-link-chooser');
        must(!!chooserEl, '拖线后未弹出类型选择条');
        const actions = chooserEl._children.find(c => c.className === 'plr-link-actions');
        actions._children[0].onclick({ preventDefault() {} });
        const key = 'lxp.plr.recover.p_lf';
        must(await waitForCond(() => {
          if (postAttempts < 4) return false;
          const raw = b.storage.getItem(key);
          if (!raw) return false;
          try {
            const u = JSON.parse(raw).unsavedLinks || [];
            return u.length === 1 && u[0].state === 'paused' && u[0].attempts === 4;
          } catch (_) { return false; }
        }, 3000), '连线重试用尽后未写含 paused 项的恢复快照；attempts=' + postAttempts + ' snap=' + b.storage.getItem(key));
        eq(postAttempts, 4, '网络/5xx 重试应 1+3 次');
        eq(posts[0], { from: 'pn_1', to: 'pn_2', type: 'supports', label: '' });
        const snap = JSON.parse(b.storage.getItem(key));
        eq(snap.unsavedLinks, [{
          kind: 'create', ref: 'tmp_1',
          request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: '' },
          before: null, attempts: 4, state: 'paused', waitsFor: null,
        }]);
        eq(snap.notes.pn_1.open, true);
        eq(typeof snap.savedAt, 'number');
        pump(0);
        const svgEl = el.querySelector('#plrLinks');
        must(/plr-link-edge[^"]*unsaved/.test(svgEl._html || ''),
          '未保存连线未在界面标出 unsaved：' + (svgEl._html || '').slice(-800));
        const svgClick = svgEl._listeners.get('click')[0];
        must(typeof svgClick === 'function', 'SVG 缺点击监听');
        svgClick({ target: { getAttribute: (k) => (k === 'data-link-id' ? 'tmp_1' : null) } });
        pump(0);
        await drain(2);
        const editorBar = el._children.find(c => c.className === 'plr-link-editor');
        must(!!editorBar, '选中未保存连线后缺编辑条');
        const retryBtn = editorBar._children[2]._children.find(c => c.className === 'plr-link-retry');
        must(!!retryBtn, '编辑条缺「重试保存」按钮');
        fail = false;
        retryBtn.onclick({ preventDefault() {} });
        must(await waitForCond(() => postAttempts >= 5 && b.storage.getItem(key) === null, 1500),
          '用户重试成功后未清除快照；attempts=' + postAttempts);
        await drain(3);
        pump(0);
        must(/plr-link-edge/.test(svgEl._html || '') && !/unsaved/.test(svgEl._html || ''),
          '重试成功后界面仍标 unsaved：' + (svgEl._html || '').slice(0, 300));
        await mod.closeReader();
        await drain(4);
      }, { requestAnimationFrame, cancelAnimationFrame });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-72 降级隔帧箭头（DOM 桩）：linksUI 降级期间 drawArrows 隔帧重绘，松手后恢复每帧重绘', async () => {
    const rafQueue = new Map();
    let rid = 0;
    const requestAnimationFrame = (fn) => { const id = ++rid; rafQueue.set(id, fn); return id; };
    const cancelAnimationFrame = (id) => { rafQueue.delete(id); };
    function pump(ts) {
      const entries = Array.from(rafQueue.entries());
      rafQueue.clear();
      for (const [, fn] of entries) fn(ts);
    }
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_deg2', 'Degraded arrows');
      const note = makeSummaryNote('p_deg2', 'pn_dg', 'arrow note');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_deg2',
        canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_dg: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: '2026-12-23T00:00:00.000Z',
      };
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_deg2' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_deg2/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t72-arrows=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_deg2', 'Degraded arrows');
      const bodyEl = el.querySelector('#plrBody');
      bodyEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 200, bottom: 200, width: 200, height: 200 });
      const arrowsSvg = el.querySelector('#plrArrows');
      const canvasEl = el.querySelector('#plrCanvas');
      const wheel = canvasEl._listeners.get('wheel')[0];
      must(typeof wheel === 'function', '缺 canvas 滚轮监听');
      pump(0);
      /* 开始画布手势 -> linksUI.beginDrag 帧监视；连续 30 帧 >20ms 触发降级 */
      wheel({ deltaX: 0, deltaY: -5, target: canvasEl, preventDefault() {} });
      let t = 0;
      pump(t);
      for (let i = 0; i < 30; i++) { t += 25; pump(t); }
      const outcomes = [];
      for (let i = 0; i < 4; i++) {
        arrowsSvg.innerHTML = 'SENTINEL';
        wheel({ deltaX: 0, deltaY: -1, target: canvasEl, preventDefault() {} });
        t += 25;
        pump(t);
        outcomes.push(/plrArrow/.test(arrowsSvg._html));
      }
      eq(outcomes, [false, true, false, true], '降级期间 drawArrows 应隔帧重绘：' + JSON.stringify(outcomes));
      /* 松手结束手势 -> 恢复完整显示（每帧重绘） */
      const pdown = canvasEl._listeners.get('pointerdown')[0];
      must(typeof pdown === 'function', '缺 canvas pointerdown 监听');
      arrowsSvg.innerHTML = 'SENTINEL';
      pdown({ target: canvasEl, button: 0, clientX: 0, clientY: 0, preventDefault() {} });
      b.emitWin('pointerup', {});
      t += 25;
      pump(t);
      must(/plrArrow/.test(arrowsSvg._html), '松手后应恢复全帧绘制箭头');
      for (let i = 0; i < 2; i++) {
        arrowsSvg.innerHTML = 'SENTINEL';
        wheel({ deltaX: 0, deltaY: -1, target: canvasEl, preventDefault() {} });
        t += 25;
        pump(t);
        must(/plrArrow/.test(arrowsSvg._html), '恢复后每帧都应重绘箭头');
      }
      await mod.closeReader();
      await drain(4);
    }, { requestAnimationFrame, cancelAnimationFrame });
  });

  await ta('T-90 箭头/引文定位高亮（DOM 桩）：scrollToAnchor 带 id 时短闪 plr-anchor-flash，locateNote 把 note.id 作为 anchor.id 传入', async () => {
    /* 1) locateNote 把 note.id 作为 anchor.id 传给 scrollToAnchor（服务端 anchor 本身不带 id） */
    const src = fs.readFileSync(new URL('../src/paper-library.js', import.meta.url), 'utf8');
    const locFn = /function locateNote\(noteId\) \{[\s\S]*?\n\}/.exec(src);
    must(!!locFn, '未找到 locateNote');
    must(/scrollToAnchor\(Object.assign\(\{\}, n.anchor, \{ id: n.id \}\)/.test(locFn[0]),
      'locateNote 未把 note.id 作为 anchor.id 传给 scrollToAnchor：' + locFn[0]);

    /* 2) pdf-reader：带 id 的锚点滚动后加闪烁类并短时消失；无 id 只滚动不闪烁 */
    await withFakeBrowser(async (b) => {
      const { createPdfReader } = await import('../src/pdf-reader.js?links-ui-t90=' + Date.now());
      const container = b.doc.createElement('div');
      container.clientWidth = 800;
      const fakePage = {
        getViewport: function (o) { const sc = o && o.scale ? o.scale : 1; return { width: 600 * sc, height: 800 * sc }; },
        render: function () { return { promise: Promise.resolve(), cancel: function () {} }; },
        streamTextContent: null,
      };
      const fakePdfjs = {
        GlobalWorkerOptions: {},
        getDocument: function () {
          return {
            promise: Promise.resolve({
              numPages: 2,
              getPage: function () { return Promise.resolve(fakePage); },
              destroy: function () {},
            }),
            destroy: function () {},
          };
        },
      };
      const reader = createPdfReader({
        container: container,
        url: '/api/paper-library/pdfs/sha256:' + 'e'.repeat(64),
        headers: {},
        pdfjsLib: fakePdfjs,
      });
      const scrollEl = container._children.find(c => c.className === 'plr-pdf-scroll');
      must(!!scrollEl, '缺滚动容器');
      for (let i = 0; i < 80; i++) {
        await tick();
        const boxesNow = scrollEl._children.filter(c => c.className === 'plr-page-box');
        if (boxesNow.length === 2 && boxesNow[0].dataset.rendered === '1') break;
      }
      const boxes = scrollEl._children.filter(c => c.className === 'plr-page-box');
      eq(boxes.length, 2);
      must(boxes[0].dataset.rendered === '1', 'PDF 第 1 页未渲染完成');
      reader.setAnchors([
        { id: 'pn_flash', page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], active: true, title: 'q', label: '1' },
        { page: 1, rects: [[0.1, 0.5, 0.5, 0.6]], active: false, title: 'old', label: '1' },
      ]);
      const layer = boxes[0].querySelector('.plr-anchor-layer');
      const rects = layer._children.filter(c => /plr-anchor-rect/.test(c.className));
      const withId = rects.find(c => c.__lxpNoteId === 'pn_flash');
      const noId = rects.find(c => c.__lxpNoteId == null);
      must(!!withId && !!noId, '锚点元素未渲染：' + JSON.stringify(rects.map(c => c.className)));
      const ok = reader.scrollToAnchor({ id: 'pn_flash', page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] }, { flashMs: 40 });
      eq(ok, true);
      eq(withId.classList.contains('plr-anchor-flash'), true, '带 id 锚点应加 plr-anchor-flash');
      eq(noId.classList.contains('plr-anchor-flash'), false, '无 id 锚点不应闪烁');
      await new Promise(r => setTimeout(r, 90));
      eq(withId.classList.contains('plr-anchor-flash'), false, '闪烁应短时后消失');
      /* 不带 id 的旧调用只滚动不闪烁 */
      reader.scrollToAnchor({ page: 1, rects: [[0.1, 0.5, 0.5, 0.6]] }, { flashMs: 40 });
      eq(withId.classList.contains('plr-anchor-flash'), false);
      eq(noId.classList.contains('plr-anchor-flash'), false);
      /* flashMs=0 也不闪烁 */
      reader.scrollToAnchor({ id: 'pn_flash', page: 1, rects: [[0.1, 0.1, 0.5, 0.2]] }, { flashMs: 0 });
      eq(withId.classList.contains('plr-anchor-flash'), false);
      reader.destroy();
      await drain(2);
    });
  });

  await ta('T-81 关闭阅读器不覆盖/不清除未恢复快照（DOM 桩）：有快照提示时平移并在防抖内关闭，布局已保存但原快照仍在且未被当前 payload 覆盖', async () => {
    const key = 'lxp.plr.recover.p_cl';
    const pendKey = 'lxp.plr.recover.pending.p_cl';
    const storage = makeLocalStorage();
    const snapshot = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_1: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T0',
      pendingLinks: [{ op: 'create', linkId: 'tmp_snap', request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: '恢复连' }, baseUpdatedAt: 'T0', state: 'pending' }],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(snapshot));
    const pendingOriginal = JSON.stringify([snapshot]);
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_cl', 'Close snapshot keep');
      const n1 = makeSummaryNote('p_cl', 'pn_1', 'one');
      const n2 = makeSummaryNote('p_cl', 'pn_2', 'two');
      let serverLayout = {
        schema: 'paper-layout/1', paper: 'p_cl', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: 'T_srv',
      };
      const puts = [];
      const posts = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_cl' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout: serverLayout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_cl/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          serverLayout = { ...serverLayout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' };
          return Promise.resolve(mkRes({ layout: serverLayout }));
        }
        if (url === '/api/paper-library/papers/p_cl/links' && method === 'POST') {
          posts.push(JSON.parse(init.body));
          return Promise.resolve(mkRes({ link: { id: 'l_x' }, updatedAt: 'T2' }, 201));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-closekeep=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_cl', 'Close snapshot keep');
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '缺恢复提示');
      eq(storage.getItem(key), null, '打开后本会话快照残留挪进待处理队列');
      eq(storage.getItem(pendKey), pendingOriginal, '待处理队列保持原样');
      const canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
      const wheel = canvasEl._listeners.get('wheel')[0];
      wheel({ deltaX: 10, deltaY: 20, target: canvasEl, preventDefault() {} });
      /* 500ms 防抖内直接关闭：关闭冲刷布局 PUT，但未恢复/丢弃的快照必须保留原内容 */
      await mod.closeReader();
      await drain(6);
      eq(puts.length, 1, '关闭冲刷应保存当前布局');
      eq(posts.length, 0, '未恢复前不应重放快照中的待存连线');
      eq(storage.getItem(key), null, '关闭冲刷后本会话快照已随布局保存清除');
      eq(storage.getItem(pendKey), pendingOriginal, '关闭阅读器不应改写待处理快照队列');
      const after = JSON.parse(storage.getItem(pendKey))[0];
      eq(after.canvas, { x: 7, y: 8, zoom: 1.5 }, '待处理快照布局不应被当前会话 payload 覆盖');
      eq(after.baseUpdatedAt, 'T0');
      const linksOf = (s) => Array.isArray(s.unsavedLinks) ? s.unsavedLinks : (Array.isArray(s.pendingLinks) ? s.pendingLinks : []);
      eq(linksOf(after).length, 1);
      eq(linksOf(after)[0].request.label, '恢复连');
      /* 等过节流窗口：待处理队列仍原样 */
      await new Promise(r => setTimeout(r, 1100));
      eq(storage.getItem(pendKey), pendingOriginal, '节流定时器不应改写待处理快照队列');
      eq(storage.getItem(key), null, '节流定时器不应凭空写回本会话快照');
      eq(mod.getSafeState().safe, false);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-64 旧 unsaved 改/删被同连线较新成功操作覆盖：不覆盖 UI 展示、不重放旧 base 覆盖服务端、不插入幽灵项', async () => {
    /* 场景 A：offline update A（unsaved）-> online update B 成功 -> flush 不重放 A */
    {
      const calls = [];
      const toasts = [];
      let offline = true;
      let seq = 1;
      let serverUpdatedAt = 'T1';
      let server = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async (id, body) => {
          calls.push({ method: 'PATCH', base: body.baseUpdatedAt, label: body.label });
          if (offline) throw new Error('network');
          if (body.baseUpdatedAt !== serverUpdatedAt) {
            const e = new Error('conflict'); e.status = 409; e.code = 'updated_at_mismatch'; throw e;
          }
          seq++;
          server = { ...server, ...(body.label !== undefined ? { label: body.label } : {}), updatedAt: 'L' + seq };
          serverUpdatedAt = 'T' + seq;
          return { link: { ...server }, updatedAt: serverUpdatedAt };
        },
        deleteLink: async () => { throw new Error('unexpected'); },
        fetchLinks: async () => ({ links: [{ ...server }], updatedAt: serverUpdatedAt, dangling: [], corrupt: false }),
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p1', { links: [{ ...server }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r1 = await saver.update('l1', { label: 'A' });
      eq(r1.status, 'unsaved');
      eq(calls.length, 4, 'offline update 应重试 4 次后 unsaved');
      offline = false;
      const r2 = await saver.update('l1', { label: 'B' });
      eq(r2.status, 'saved');
      const st = saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].label, 'B', 'B 成功后 UI 应展示最新 B 而不是旧 A');
      eq(st.links[0].pending, undefined);
      eq(st.links[0].unsaved, undefined);
      eq(server.label, 'B');
      eq(saver.getPendingCount(), 0, '旧 unsaved A 应被 B 覆盖移除');
      eq(saver.getPendingRecovery(), []);
      const fl = await saver.flush();
      eq(fl.remaining, 0);
      eq(calls.length, 5, 'flush 不应重放旧 A');
      eq(server.label, 'B', '服务端保持 B');
      eq(saver.getState().links[0].label, 'B');
    }
    /* 场景 B：offline update A（unsaved）-> online delete 成功 -> flush 不把已删连线复活 */
    {
      const calls = [];
      let offline = true;
      const baseLink = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      let server = { ...baseLink };
      let serverUpdatedAt = 'T1';
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async (id, body) => {
          calls.push({ m: 'PATCH', base: body.baseUpdatedAt, label: body.label });
          if (offline) throw new Error('network');
          if (!server) { const e = new Error('not found'); e.status = 404; throw e; }
          return { link: { ...server }, updatedAt: serverUpdatedAt };
        },
        deleteLink: async (id, body) => {
          calls.push({ m: 'DELETE', base: body.baseUpdatedAt });
          if (body.baseUpdatedAt !== serverUpdatedAt) {
            const e = new Error('conflict'); e.status = 409; throw e;
          }
          const removed = server;
          server = null;
          serverUpdatedAt = 'T2';
          return { deleted: true, link: { ...removed }, updatedAt: serverUpdatedAt };
        },
        fetchLinks: async () => ({ links: server ? [{ ...server }] : [], updatedAt: serverUpdatedAt, dangling: [], corrupt: false }),
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p2', { links: [{ ...baseLink }], updatedAt: 'T1', dangling: [], corrupt: false });
      eq((await saver.update('l1', { label: 'A' })).status, 'unsaved');
      offline = false;
      const del = await saver.remove('l1');
      eq(del.status, 'saved');
      eq(saver.getState().links, []);
      eq(saver.getPendingCount(), 0);
      eq(server, null);
      const beforeFlush = calls.length;
      const fl = await saver.flush();
      eq(fl.remaining, 0);
      eq(calls.length, beforeFlush, 'flush 不应重放旧 update 或再次删');
      eq(saver.getState().links, [], '已删连线不应被旧 unsaved update 回滚复活');
      eq(server, null);
      eq(calls.filter(c => c.m === 'PATCH').length, 4);
      eq(calls.filter(c => c.m === 'DELETE').length, 1);
    }
  });

  await ta('T-64 关系写超时对账：create/update/delete 超时后 GET links 识别服务端已生效并视为成功；未生效则按原重试逻辑重发', async () => {
    /* 1) create 超时但服务端已写入：GET 发现同 (from,to,type) -> saved，不再 POST / 不误报 duplicate */
    {
      const calls = [];
      const serverLinks = [];
      let serverUpdatedAt = 'T1';
      let posts = 0;
      const saver = createLinkSaver({
        createLink: async (pid, payload) => {
          posts++; calls.push('POST');
          if (posts === 1) {
            serverLinks.push({ id: 'l_written', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C', updatedAt: 'L1' });
            serverUpdatedAt = 'T2';
            const e = new Error('请求超时'); e.timeout = true; throw e;
          }
          const e = new Error('duplicate'); e.status = 422; e.code = 'link_duplicate'; throw e;
        },
        updateLink: async () => ({}), deleteLink: async () => ({}),
        fetchLinks: async () => { calls.push('GET'); return { links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false }; },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p1', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(r.link.id, 'l_written');
      eq(calls, ['POST', 'GET']);
      eq(posts, 1);
      const st = saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].id, 'l_written');
      eq(st.links[0].pending, undefined);
      eq(st.pendingDeletes, []);
      eq(saver.getPendingCount(), 0);
    }
    /* 2) update 超时但服务端已写入：GET 发现目标已是 patch 结果 -> saved，不误报冲突 */
    {
      const calls = [];
      const toasts = [];
      let server = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      let serverUpdatedAt = 'T1';
      let patches = 0;
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async (id, body) => {
          patches++; calls.push('PATCH');
          if (patches === 1) {
            server = { ...server, label: body.label, updatedAt: 'L2' };
            serverUpdatedAt = 'T2';
            const e = new Error('请求超时'); e.timeout = true; throw e;
          }
          const e = new Error('conflict'); e.status = 409; throw e;
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => { calls.push('GET'); return { links: [{ ...server }], updatedAt: serverUpdatedAt, dangling: [], corrupt: false }; },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p2', { links: [{ ...server }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.update('l1', { label: 'new' });
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(server.label, 'new');
      eq(calls, ['PATCH', 'GET']);
      eq(patches, 1);
      eq(saver.getState().links[0].label, 'new');
      must(!toasts.some(t => /其他窗口/.test(t)), '超时已生效不应提示其他窗口修改：' + JSON.stringify(toasts));
    }
    /* 3) delete 超时但服务端已删除：GET 发现目标不存在 -> saved deleted */
    {
      const calls = [];
      let server = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'x', createdAt: 'C', updatedAt: 'L1' };
      let serverUpdatedAt = 'T1';
      let deletes = 0;
      const saver = createLinkSaver({
        createLink: async () => ({}), updateLink: async () => ({}),
        deleteLink: async () => {
          deletes++; calls.push('DELETE');
          if (deletes === 1) {
            const removed = server; server = null; serverUpdatedAt = 'T2';
            const e = new Error('请求超时'); e.timeout = true; void removed; throw e;
          }
          const e = new Error('not found'); e.status = 404; throw e;
        },
        fetchLinks: async () => { calls.push('GET'); return { links: server ? [{ ...server }] : [], updatedAt: serverUpdatedAt, dangling: [], corrupt: false }; },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p3', { links: [{ ...server }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.remove('l1');
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(r.deleted, true);
      eq(calls, ['DELETE', 'GET']);
      eq(deletes, 1);
      eq(saver.getState().links, []);
      eq(server, null);
      eq(saver.getPendingCount(), 0);
    }
    /* 4) timeout 但服务端未生效：GET 后按正常重试逻辑再发一次（create/update/delete） */
    {
      const calls = [];
      const serverLinks = [];
      let serverUpdatedAt = 'T1';
      let posts = 0;
      const saver = createLinkSaver({
        createLink: async (pid, payload) => {
          posts++; calls.push('POST');
          if (posts === 1) { const e = new Error('timeout'); e.timeout = true; throw e; }
          const link = { id: 'l_retry', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C2', updatedAt: 'L2' };
          serverLinks.push(link); serverUpdatedAt = 'T2';
          return { link: { ...link }, updatedAt: serverUpdatedAt };
        },
        updateLink: async () => ({}), deleteLink: async () => ({}),
        fetchLinks: async () => { calls.push('GET'); return { links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false }; },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p4', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.create({ from: 'a', to: 'b', type: 'refutes', label: 'y' });
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(calls, ['POST', 'GET', 'POST']);
      eq(r.link.id, 'l_retry');
      eq(saver.getState().links.length, 1);
    }
    {
      const calls = [];
      let server = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      let serverUpdatedAt = 'T1';
      let patches = 0;
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async (id, body) => {
          patches++; calls.push('PATCH:' + body.baseUpdatedAt);
          if (patches === 1) { const e = new Error('timeout'); e.timeout = true; throw e; }
          if (body.baseUpdatedAt !== serverUpdatedAt) { const e = new Error('conflict'); e.status = 409; throw e; }
          server = { ...server, label: body.label, updatedAt: 'L2' }; serverUpdatedAt = 'T2';
          return { link: { ...server }, updatedAt: serverUpdatedAt };
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => { calls.push('GET'); return { links: [{ ...server }], updatedAt: serverUpdatedAt, dangling: [], corrupt: false }; },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p5', { links: [{ ...server }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.update('l1', { label: 'mine' });
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(calls, ['PATCH:T1', 'GET', 'PATCH:T1']);
      eq(server.label, 'mine');
    }
    {
      const calls = [];
      let server = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      let serverUpdatedAt = 'T1';
      let deletes = 0;
      const saver = createLinkSaver({
        createLink: async () => ({}), updateLink: async () => ({}),
        deleteLink: async () => {
          deletes++; calls.push('DELETE');
          if (deletes === 1) { const e = new Error('timeout'); e.timeout = true; throw e; }
          const removed = server; server = null; serverUpdatedAt = 'T2';
          return { deleted: true, link: { ...removed }, updatedAt: serverUpdatedAt };
        },
        fetchLinks: async () => { calls.push('GET'); return { links: server ? [{ ...server }] : [], updatedAt: serverUpdatedAt, dangling: [], corrupt: false }; },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p6', { links: [{ ...server }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.remove('l1');
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(r.deleted, true);
      eq(calls, ['DELETE', 'GET', 'DELETE']);
      eq(server, null);
      eq(saver.getState().links, []);
    }
  });

  await ta('T-64 未保存删除标记与重试入口（DOM 桩）：删除重试用尽后标未保存（pendingDeletes/虚线「未保存（删除）」/提示条），重试成功清除；冲突回滚不误报已保存', async () => {
    await withFakeBrowser(async (b) => {
      const canvasEl = b.doc.createElement('div');
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const layout = {
        notes: {
          a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          b: { x: 10, y: 1, w: 6, h: 5, z: 2, open: true },
        },
      };
      const before = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: '删除我', createdAt: 'C', updatedAt: 'L1' };
      let fail = true;
      let deletes = 0;
      const toasts = [];
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async () => ({}),
        deleteLink: async () => {
          deletes++;
          if (fail) return Promise.reject(Object.assign(new Error('offline'), { status: 503 }));
          return Promise.resolve({ deleted: true, link: { ...before }, updatedAt: 'T2' });
        },
        fetchLinks: async () => ({ links: fail ? [{ ...before }] : [], updatedAt: fail ? 'T1' : 'T2', dangling: [], corrupt: false }),
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p_del', { links: [{ ...before }], updatedAt: 'T1', dangling: [], corrupt: false });
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver,
        getNotes: () => [{ id: 'a' }, { id: 'b' }],
        getLayout: () => layout,
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => saver.getState(),
        isBlocked: () => false, isActive: () => true,
        onSelectLink: () => {}, onDegradedChange: () => {}, onToast: (t) => toasts.push(t),
        requestAnimationFrame: (fn) => { fn(0); return 1; }, cancelAnimationFrame: () => {},
      });
      const r = await saver.remove('l1');
      eq(r.status, 'unsaved');
      eq(deletes, 4);
      const st = saver.getState();
      eq(st.links, [], '删除失败仍保留乐观删除结果');
      eq(st.pendingDeletes.length, 1, '应暴露未保存删除项');
      eq(st.pendingDeletes[0].id, 'l1');
      eq(st.pendingDeletes[0].unsaved, true);
      eq(st.pendingDeletes[0].deleted, true);
      ui.render();
      must(/plr-link-edge[^"]*unsaved[^"]*deleted/.test(svgEl._html || ''),
        '未保存删除连线未在渲染中标出：' + (svgEl._html || '').slice(0, 300));
      const labels = canvasEl._children.find(c => c.className === 'plr-link-labels');
      const lbl = labels && labels._children.find(w => /unsaved/.test(w.className));
      must(!!lbl, '未保存删除连线缺标签标记');
      must(lbl._children.some(c => c.textContent === '未保存（删除）'), '标签未标出「未保存（删除）」');
      const bar = host._children.find(c => c.className === 'plr-link-unsaved-bar');
      must(!!bar, '缺删除未保存提示条');
      const txt = bar._children.find(c => c.className === 'plr-link-unsaved-text');
      must(!!txt && /删除未保存/.test(txt.textContent), '提示条未说明删除未保存：' + (txt && txt.textContent));
      const retryBtn = bar._children.find(c => c.className === 'plr-link-retry');
      must(!!retryBtn && retryBtn.textContent === '重试保存', '提示条缺重试保存按钮');
      fail = false;
      retryBtn.onclick({ preventDefault() {} });
      for (let i = 0; i < 20 && saver.getPendingCount() > 0; i++) await drain(2);
      await drain(3);
      eq(saver.getPendingCount(), 0);
      eq(saver.getState().pendingDeletes, []);
      ui.render();
      must(host._children.every(c => c.className !== 'plr-link-unsaved-bar'), '重试成功后提示条应消失');
      must(!/plr-link-edge/.test(svgEl._html || '') && !/deleted/.test(svgEl._html || ''),
        '重试成功后不应再渲染已删连线：' + (svgEl._html || '').slice(0, 200));
      must(toasts.some(t => /未保存连线已保存/.test(t)), '删除重试成功缺成功提示：' + JSON.stringify(toasts));
      ui.destroy();
    });

    /* 冲突回滚时 retryUnsaved remaining=0，但 UI 不能再 toast「未保存连线已保存」 */
    await withFakeBrowser(async (b) => {
      const canvasEl = b.doc.createElement('div');
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const toasts = [];
      const fakeSaver = {
        getState: () => ({
          links: [], updatedAt: 'T1', dangling: [], corrupt: false,
          pendingDeletes: [{ id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'x' }],
        }),
        getPendingCount: () => 0,
        retryUnsaved: () => Promise.resolve({
          remaining: 0,
          results: [{ result: { ok: false, status: 'conflict', message: '连线已在其他窗口被修改' } }],
        }),
      };
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver: fakeSaver,
        getNotes: () => [], getLayout: () => ({ notes: {} }),
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => fakeSaver.getState(),
        isBlocked: () => false, isActive: () => true,
        onSelectLink: () => {}, onDegradedChange: () => {}, onToast: (t) => toasts.push(t),
        requestAnimationFrame: (fn) => { fn(0); return 1; }, cancelAnimationFrame: () => {},
      });
      ui.render();
      const bar = host._children.find(c => c.className === 'plr-link-unsaved-bar');
      must(!!bar, 'fakeSaver 缺未保存删除提示条');
      const btn = bar._children.find(c => c.className === 'plr-link-retry');
      btn.onclick({ preventDefault() {} });
      await drain(4);
      must(!toasts.some(t => /未保存连线已保存/.test(t)),
        '冲突回滚时不应误报已保存：' + JSON.stringify(toasts));
      ui.destroy();
    });
  });

  await ta('T-81 两代快照分开存放（DOM 桩）：旧待处理快照不被当前新建改动，关闭后新旧仍在各自键', async () => {
    const key = 'lxp.plr.recover.p_cn';
    const pendKey = 'lxp.plr.recover.pending.p_cn';
    const storage = makeLocalStorage();
    const candidate = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_1: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T0',
      pendingLinks: [{ op: 'create', linkId: 'tmp_snap', request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: '恢复连' }, baseUpdatedAt: 'T0', state: 'pending' }],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(candidate));
    const pendingOriginal = JSON.stringify([candidate]);
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_cn', 'Candidate new unsaved');
        const n1 = makeSummaryNote('p_cn', 'pn_1', 'one');
        const n2 = makeSummaryNote('p_cn', 'pn_2', 'two');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_cn', canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_srv',
        };
        let postAttempts = 0;
        const posts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_cn' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout, layoutCorrupt: false,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_cn/links' && method === 'POST') {
            postAttempts++;
            posts.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ error: 'offline' }, 503));
          }
          if (url === '/api/paper-library/papers/p_cn/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/p_cn/layout' && method === 'PUT')
            return Promise.resolve(mkRes({ layout: { ...layout, updatedAt: 'T9' } }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-cand-new=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_cn', 'Candidate new unsaved');
        must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '缺旧恢复提示');
        eq(storage.getItem(key), null, '打开后本会话快照残留挪进待处理队列并删除本会话键');
        eq(storage.getItem(pendKey), pendingOriginal, '待处理队列原样保留旧一代');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const layer = el.querySelector('#plrStickyLayer');
        const card1 = layer._children.find(c => c.dataset.note === 'pn_1');
        const port = card1.querySelector('.plr-link-port');
        port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
        b.emitWin('pointerup', { clientX: 260, clientY: 50 });
        const chooser = el._children.find(c => c.className === 'plr-link-chooser');
        must(!!chooser, '拖线后未弹出类型选择条');
        const lblIn = chooser._children.find(c => c.className === 'plr-link-label-input');
        lblIn.value = '新未保存';
        chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
        must(await waitForCond(() => postAttempts >= 4, 1500), '新连线未完成重试');
        must(await waitForCond(() => {
          const raw = storage.getItem(key);
          if (!raw) return false;
          const list = JSON.parse(raw).unsavedLinks || [];
          const labels = list.map(x => x.request && x.request.label);
          const fresh = list.find(x => x.request && x.request.label === '新未保存');
          return labels.includes('新未保存') && !labels.includes('恢复连') && fresh && fresh.state === 'paused';
        }, 1500), '当前会话快照应只含新未保存连线（重试用尽转 paused）：' + storage.getItem(key));
        eq(storage.getItem(pendKey), pendingOriginal, '当前会话新建失败/成功都不得改写旧待处理快照');
        const before = JSON.parse(storage.getItem(key));
        eq(before.unsavedLinks.map(x => x.request.label), ['新未保存']);
        eq(before.canvas, { x: 0, y: 0, zoom: 1 }, '本会话快照用当前布局，不混入旧快照布局');
        eq(before.notes.pn_1.x, 1);
        eq(before.baseUpdatedAt, 'T_srv');
        const newEntry = before.unsavedLinks[0];
        eq(newEntry.kind, 'create');
        eq(newEntry.before, null);
        eq(newEntry.waitsFor, null);
        eq(newEntry.state, 'paused');
        eq(typeof newEntry.attempts, 'number');
        must(typeof newEntry.ref === 'string' && newEntry.ref.length > 0, '新未保存条目应有临时 ref');
        eq(Object.keys(newEntry).sort(), ['attempts', 'before', 'kind', 'ref', 'request', 'state', 'waitsFor']);
        eq(newEntry.request, { from: 'pn_1', to: 'pn_2', type: 'supports', label: '新未保存' });
        await mod.closeReader();
        await drain(6);
        const rawAfter = storage.getItem(key);
        must(!!rawAfter, '关闭后本会话未保存连线快照应保留');
        const after = JSON.parse(rawAfter);
        eq(after.unsavedLinks.map(x => x.request.label), ['新未保存'], '关闭后本会话快照仍只含当前未保存笔');
        eq(after.canvas, { x: 0, y: 0, zoom: 1 });
        eq(after.baseUpdatedAt, 'T_srv');
        eq(storage.getItem(pendKey), pendingOriginal, '关闭不得改写待处理队列里的旧一代');
        const afterNew = after.unsavedLinks[0];
        eq(afterNew.kind, 'create');
        eq(afterNew.before, null);
        eq(afterNew.waitsFor, null);
        eq(afterNew.state, 'paused');
        eq(Object.keys(afterNew).sort(), ['attempts', 'before', 'kind', 'ref', 'request', 'state', 'waitsFor']);
        eq(mod.getSafeState().safe, false);
      }, { localStorage: storage, confirm: () => true });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 当前布局保存失败写本会话快照、不改待处理队列（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_clf';
    const pendKey = 'lxp.plr.recover.pending.p_clf';
    const storage = makeLocalStorage();
    const oldSnap = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_1: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T0',
      pendingLinks: [{ op: 'create', linkId: 'tmp_snap', request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: '恢复连' }, baseUpdatedAt: 'T0', state: 'pending' }],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(oldSnap));
    const pendingOriginal = JSON.stringify([oldSnap]);
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_clf', 'Candidate layout failure');
        const n1 = makeSummaryNote('p_clf', 'pn_1', 'one');
        const n2 = makeSummaryNote('p_clf', 'pn_2', 'two');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_clf', canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_srv',
        };
        const puts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_clf' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout, layoutCorrupt: false,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_clf/layout' && method === 'PUT') {
            puts.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ error: 'server down' }, 503));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-cand-lf=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_clf', 'Candidate layout failure');
        eq(storage.getItem(key), null, '打开后旧本会话快照挪进待处理队列');
        eq(storage.getItem(pendKey), pendingOriginal);
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const wheel = canvasEl._listeners.get('wheel')[0];
        wheel({ deltaX: 0, deltaY: -30, target: canvasEl, preventDefault() {} });
        must(await waitForCond(() => puts.length >= 1 && (function () {
          const raw = storage.getItem(key);
          if (!raw) return false;
          const s = JSON.parse(raw);
          return s.baseUpdatedAt === 'T_srv' && s.canvas && s.canvas.y === 30;
        })(), 1700), '布局保存失败后快照未采用当前未保存布局；puts=' + puts.length + ' snap=' + storage.getItem(key));
        const mid = JSON.parse(storage.getItem(key));
        eq(mid.canvas, { x: 0, y: 30, zoom: 1 }, '布局失败后本会话快照采用当前未保存布局');
        eq(mid.notes.pn_1.x, 1);
        eq(mid.unsavedLinks, []);
        eq(mid.manualLinks, []);
        eq(storage.getItem(pendKey), pendingOriginal, '布局失败不得改写待处理队列');
        await mod.closeReader();
        await drain(6);
        const rawAfter = storage.getItem(key);
        must(!!rawAfter, '关闭后本会话未保存布局快照应保留');
        const after = JSON.parse(rawAfter);
        eq(after.canvas, { x: 0, y: 30, zoom: 1 });
        eq(after.unsavedLinks, []);
        eq(after.manualLinks, []);
        eq(after.notes.pn_1.x, 1);
        eq(storage.getItem(pendKey), pendingOriginal, '关闭后待处理队列仍原样');
        eq(mod.getSafeState().safe, false);
      }, { localStorage: storage, confirm: () => true });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-64 外部窗口修改后旧 unsaved 不覆盖（状态机）：B 冲突合并后丢弃同连线旧 unsaved A，flush 不再重放 A；直接重试旧 A 也以冲突告终', async () => {
    const baseLink = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
    /* 场景 1：offline A(unsaved) -> 外部 C/T2 -> B 冲突合并 -> flush 不覆盖 C */
    {
      const calls = [];
      const toasts = [];
      let offline = true;
      let server = { ...baseLink };
      let serverUpdatedAt = 'T1';
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async (id, body) => {
          calls.push({ m: 'PATCH', base: body.baseUpdatedAt, label: body.label });
          if (offline) throw new Error('network');
          if (body.baseUpdatedAt !== serverUpdatedAt) {
            const e = new Error('conflict'); e.status = 409; e.code = 'updated_at_mismatch'; throw e;
          }
          server = { ...server, ...(body.label !== undefined ? { label: body.label } : {}), updatedAt: 'L9' };
          serverUpdatedAt = 'T' + (parseInt(serverUpdatedAt.slice(1), 10) + 1);
          return { link: { ...server }, updatedAt: serverUpdatedAt };
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push({ m: 'GET' });
          return { links: [{ ...server }], updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p_ext1', { links: [{ ...baseLink }], updatedAt: 'T1', dangling: [], corrupt: false });
      eq((await saver.update('l1', { label: 'A' })).status, 'unsaved');
      offline = false;
      server = { ...baseLink, label: 'C', updatedAt: 'L2' };
      serverUpdatedAt = 'T2';
      const rB = await saver.update('l1', { label: 'B' });
      eq(rB.ok, false);
      eq(rB.status, 'conflict');
      const st = saver.getState();
      eq(st.links.length, 1);
      eq(saver.getConflicts().length, 1, '新模型：B 进 conflict 等用户决定');
      eq(saver.getPaused().length, 1, 'A 仍 paused 等用户重试');
      eq(st.links[0].pending, true);
      eq(saver.getPendingCount(), 2, 'A paused + B conflict 都留在队列，不再静默丢失');
      const flush = await saver.flush();
      eq(flush.remaining, 2, 'flush 不重发 paused/conflict 的笔');
      eq(server.label, 'C', '不得覆盖外部 C');
      /* B 冲突后不应再有任何新的 A PATCH 发出覆盖 C */
      const patchA = calls.filter(c => c.m === 'PATCH' && c.label === 'A');
      eq(patchA.length, 4, 'A 只应有最初 offline 的 4 次失败重试，不应再重放');
      must(toasts.some(t => /其他窗口/.test(t)), '应提示其他窗口修改：' + JSON.stringify(toasts));
    }
    /* 场景 2：offline A(unsaved) -> 外部 C/T2 -> 直接 retryUnsaved 旧 A：base 不刷新成 T2，走冲突并保留 C */
    {
      const calls = [];
      let offline = true;
      let server = { ...baseLink };
      let serverUpdatedAt = 'T1';
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async (id, body) => {
          calls.push({ m: 'PATCH', base: body.baseUpdatedAt, label: body.label });
          if (offline) throw new Error('network');
          if (body.baseUpdatedAt !== serverUpdatedAt) {
            const e = new Error('conflict'); e.status = 409; e.code = 'updated_at_mismatch'; throw e;
          }
          server = { ...server, label: body.label, updatedAt: 'L9' };
          return { link: { ...server }, updatedAt: serverUpdatedAt };
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push({ m: 'GET' });
          return { links: [{ ...server }], updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p_ext2', { links: [{ ...baseLink }], updatedAt: 'T1', dangling: [], corrupt: false });
      await saver.update('l1', { label: 'A' });
      offline = false;
      server = { ...baseLink, label: 'C', updatedAt: 'L2' };
      serverUpdatedAt = 'T2';
      const retry = await saver.retryUnsaved();
      eq(retry.remaining, 1, '重试遇 409 重读后发现目标已被改 -> 转 conflict 等用户决定');
      eq(saver.getConflicts().length, 1);
      eq(server.label, 'C', '旧 A 不应覆盖外部 C');
      eq(saver.getState().links.length, 1);
      eq(saver.getState().links[0].label, 'C', 'conflict 项本地显示服务端版本');
      const afterUnsaved = calls.filter(c => c.m === 'PATCH' && c.label === 'A');
      eq(afterUnsaved[afterUnsaved.length - 1].base, 'T1', '旧 unsaved A 的 base 不应被刷新成外部版本 T2');
      eq(afterUnsaved.length, 5, '旧 A 最多再发这一次（409 后重读发现被改不再发）');
    }
  });

  await ta('T-64 网络中断/504 网关响应丢失对账：create/update/delete 在无 status 或 504 时先 GET links 识别已生效并返回 saved，不盲目重发', async () => {
    async function runCreate(kind) {
      let serverLinks = [];
      let serverUpdatedAt = 'T1';
      let attempts = 0;
      const calls = [];
      const saver = createLinkSaver({
        createLink: async (pid, payload) => {
          attempts++; calls.push('POST');
          if (attempts === 1) {
            serverLinks.push({ id: 'l_written', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C', updatedAt: 'L1' });
            serverUpdatedAt = 'T2';
            if (kind === 'network') throw new Error('Failed to fetch');
            const e = new Error('gateway timeout'); e.status = 504; throw e;
          }
          const e = new Error('已存在相同的关系连线'); e.status = 422; e.code = 'link_duplicate'; throw e;
        },
        updateLink: async () => ({}), deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET');
          return { links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(r.link.id, 'l_written');
      eq(calls, ['POST', 'GET']);
      eq(attempts, 1);
      eq(saver.getState().links.length, 1);
      eq(saver.getState().links[0].id, 'l_written');
      eq(saver.getPendingCount(), 0);
    }
    await runCreate('network');
    await runCreate('504');
    /* update 504 响应丢失但服务端已生效 */
    {
      const calls = [];
      const toasts = [];
      let server = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      let serverUpdatedAt = 'T1';
      let patches = 0;
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async (id, body) => {
          patches++; calls.push('PATCH');
          if (patches === 1) {
            server = { ...server, label: body.label, updatedAt: 'L2' };
            serverUpdatedAt = 'T2';
            const e = new Error('gateway timeout'); e.status = 504; throw e;
          }
          const e = new Error('conflict'); e.status = 409; throw e;
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET');
          return { links: [{ ...server }], updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [{ ...server }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.update('l1', { label: 'new' });
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(calls, ['PATCH', 'GET']);
      eq(patches, 1);
      eq(server.label, 'new');
      must(!toasts.some(t => /其他窗口/.test(t)), '网络/504 已生效不应误报冲突：' + JSON.stringify(toasts));
    }
    /* delete 504 响应丢失但服务端已删除 */
    {
      const calls = [];
      let server = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'x', createdAt: 'C', updatedAt: 'L1' };
      let serverUpdatedAt = 'T1';
      let deletes = 0;
      const saver = createLinkSaver({
        createLink: async () => ({}), updateLink: async () => ({}),
        deleteLink: async () => {
          deletes++; calls.push('DELETE');
          if (deletes === 1) {
            server = null; serverUpdatedAt = 'T2';
            const e = new Error('gateway timeout'); e.status = 504; throw e;
          }
          const e = new Error('not found'); e.status = 404; throw e;
        },
        fetchLinks: async () => {
          calls.push('GET');
          return { links: server ? [{ ...server }] : [], updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [{ ...server }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.remove('l1');
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(r.deleted, true);
      eq(calls, ['DELETE', 'GET']);
      eq(deletes, 1);
      eq(saver.getState().links, []);
      eq(server, null);
    }
    /* 网络错误但服务端未生效：GET 后按原重试逻辑再 POST 成功 */
    {
      const calls = [];
      let serverLinks = [];
      let serverUpdatedAt = 'T1';
      let attempts = 0;
      const saver = createLinkSaver({
        createLink: async (pid, payload) => {
          attempts++; calls.push('POST');
          if (attempts === 1) throw new Error('Failed to fetch');
          const link = { id: 'l_retry', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C2', updatedAt: 'L2' };
          serverLinks.push(link); serverUpdatedAt = 'T2';
          return { link: { ...link }, updatedAt: serverUpdatedAt };
        },
        updateLink: async () => ({}), deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET');
          return { links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.create({ from: 'a', to: 'b', type: 'refutes', label: 'y' });
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(calls, ['POST', 'GET', 'POST']);
      eq(r.link.id, 'l_retry');
    }
  });

  await ta('T-58 恢复只重放新建：待存改与删不自动重放、进 manualLinks 清单，服务端保留（含解析不了的项）', async () => {
    /* 1) 旧快照：create + update + delete（目标都没被动过）；仍只重放 create，改与删进清单 */
    {
      const calls = [];
      const toasts = [];
      const serverLinks = [
        { id: 'l_u', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' },
        { id: 'l_d', from: 'c', to: 'd', type: 'cites', label: 'del', createdAt: 'C', updatedAt: 'L2' },
      ];
      let serverUpdatedAt = 'T2';
      const saver = createLinkSaver({
        createLink(pid, payload) {
          calls.push({ m: 'POST', payload: { ...payload } });
          const l = { id: 'l_new', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C3', updatedAt: 'L3' };
          serverLinks.push(l);
          serverUpdatedAt = 'T3';
          return Promise.resolve({ link: { ...l }, updatedAt: serverUpdatedAt });
        },
        updateLink(id, body) { calls.push({ m: 'PATCH', id, body: { ...body } }); return Promise.reject(new Error('不应自动重放改')); },
        deleteLink(id, body) { calls.push({ m: 'DELETE', id, body: { ...body } }); return Promise.reject(new Error('不应自动重放删')); },
        fetchLinks() {
          calls.push({ m: 'GET' });
          return Promise.resolve({ links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false });
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: serverLinks.map(l => ({ ...l })), updatedAt: 'T2', dangling: [], corrupt: false });
      const r = await saver.restorePending([
        { op: 'create', linkId: 'tmp_1', request: { from: 'a', to: 'c', type: 'depends', label: '恢复新建' }, baseUpdatedAt: 'T0', state: 'pending' },
        { op: 'update', linkId: 'l_u', request: { label: 'new' }, baseUpdatedAt: 'T0', before: { type: 'supports', label: 'old', updatedAt: 'L1' }, state: 'pending' },
        { op: 'delete', linkId: 'l_d', baseUpdatedAt: 'T0', before: { type: 'cites', label: 'del', updatedAt: 'L2' }, state: 'pending' },
        { foo: 'bar' },
      ]);
      eq(r.remaining, 0);
      eq(calls.map(x => x.m), ['GET', 'POST'], '只重放新建');
      eq(calls[1].payload, { from: 'a', to: 'c', type: 'depends', label: '恢复新建' });
      eq(r.manualLinks, [
        { kind: 'update', ref: 'l_u', request: { label: 'new' }, before: { type: 'supports', label: 'old' }, link: null },
        { kind: 'delete', ref: 'l_d', request: null, before: { type: 'cites', label: 'del' }, link: null },
        { kind: 'unknown', raw: { foo: 'bar' } },
      ]);
      const st = saver.getState();
      eq(st.links.map(l => l.id).sort(), ['l_d', 'l_new', 'l_u']);
      eq(st.links.find(l => l.id === 'l_u').label, 'old', '待存改不重放');
      eq(st.links.find(l => l.id === 'l_d').label, 'del', '待存删不重放');
      eq(saver.getPendingCount(), 0);
      eq(toasts, []);
    }
    /* 2) 目标在服务端已被别人改过：同样不重放，也不误报冲突（清单交给用户手动处理） */
    {
      const calls = [];
      const toasts = [];
      const serverLinks = [{ id: 'l_u', from: 'a', to: 'b', type: 'supports', label: 'other', createdAt: 'C', updatedAt: 'L9' }];
      let serverUpdatedAt = 'T2';
      const saver = createLinkSaver({
        createLink: () => { calls.push('POST'); return Promise.reject(new Error('no')); },
        updateLink: () => { calls.push('PATCH'); return Promise.reject(new Error('no')); },
        deleteLink: () => { calls.push('DELETE'); return Promise.reject(new Error('no')); },
        fetchLinks: () => { calls.push('GET'); return Promise.resolve({ links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false }); },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: serverLinks.map(l => ({ ...l })), updatedAt: 'T2', dangling: [], corrupt: false });
      const r = await saver.restorePending([
        { op: 'update', linkId: 'l_u', request: { label: 'mine' }, baseUpdatedAt: 'T0', before: { type: 'supports', label: 'old', updatedAt: 'L1' }, state: 'pending' },
      ]);
      eq(r.remaining, 0);
      eq(calls, ['GET'], '不自动重发改');
      eq(r.manualLinks.length, 1);
      eq(r.manualLinks[0].kind, 'update');
      eq(r.manualLinks[0].ref, 'l_u');
      const st = saver.getState();
      eq(st.links[0].label, 'other', '服务端保留他人修改');
      eq(saver.getPendingCount(), 0);
      must(!toasts.some(t => /其他窗口/.test(t)), '恢复清单阶段不误报冲突：' + JSON.stringify(toasts));
    }
  });

  await ta('T-64 对账读失败的新建/修改/删除：不重发、不回滚、不误报冲突，标 uncertain 并留恢复快照；下次成功读到关系后对账为已保存', async () => {
    /* 1) 新建：写入已落盘但响应超时，对账读取失败 -> uncertain；下次读成功采纳服务端连线，不重发 POST */
    {
      const calls = [];
      const toasts = [];
      let fetchMode = 'fail';
      let posts = 0;
      const serverLinks = [];
      let serverUpdatedAt = 'T1';
      const saver = createLinkSaver({
        createLink: async (pid, payload) => {
          posts++; calls.push('POST');
          serverLinks.push({ id: 'l_w', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C', updatedAt: 'L1' });
          serverUpdatedAt = 'T2';
          const e = new Error('请求超时'); e.timeout = true;
          throw e;
        },
        updateLink: async () => ({}), deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET');
          if (fetchMode === 'fail') throw new Error('Failed to fetch');
          return { links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
      eq(r.ok, false);
      eq(r.status, 'unsaved');
      eq(r.code, 'uncertain');
      eq(posts, 1, '对账读失败不得重发');
      eq(calls, ['POST', 'GET']);
      eq(saver.getPendingRecovery(), [{
        kind: 'create', ref: 'tmp_1',
        request: { from: 'a', to: 'b', type: 'supports', label: 'x' },
        before: null, attempts: 1, state: 'uncertain', waitsFor: null,
      }]);
      const st = saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].id, 'tmp_1');
      eq(st.links[0].unsaved, true, '本地连线应显示为未保存');
      must(!toasts.some(t => /其他窗口/.test(t)), '对账读失败不得误报其他窗口修改：' + JSON.stringify(toasts));
      fetchMode = 'ok';
      const retry = await saver.retryUnsaved();
      eq(retry.remaining, 0);
      eq(posts, 1, '下次对账确认已保存不得重发 POST');
      const st2 = saver.getState();
      eq(st2.links.length, 1);
      eq(st2.links[0].id, 'l_w');
      eq(st2.links[0].unsaved, undefined);
      eq(saver.getPendingCount(), 0);
      eq(calls.filter(x => x === 'GET').length, 2);
    }
    /* 2) 修改：5xx 但服务端已生效，对账读失败 -> uncertain；不回滚；下次读成功对账为已保存 */
    {
      const calls = [];
      const toasts = [];
      let fetchMode = 'fail';
      let patches = 0;
      const initial = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      let server = { ...initial };
      let serverUpdatedAt = 'T1';
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async (id, body) => {
          patches++; calls.push('PATCH');
          server = { ...server, label: body.label, updatedAt: 'L2' };
          serverUpdatedAt = 'T2';
          const e = new Error('bad gateway'); e.status = 503;
          throw e;
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET');
          if (fetchMode === 'fail') throw new Error('read failed');
          return { links: [{ ...server }], updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [{ ...initial }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.update('l1', { label: 'new' });
      eq(r.status, 'unsaved');
      eq(r.code, 'uncertain');
      eq(patches, 1);
      eq(calls, ['PATCH', 'GET']);
      const st = saver.getState();
      eq(st.links[0].label, 'new', '对账读失败不得回滚本地乐观修改');
      eq(st.links[0].unsaved, true);
      eq(saver.getPendingRecovery(), [{
        kind: 'update', ref: 'l1', request: { label: 'new' },
        before: { type: 'supports', label: 'old' },
        attempts: 1, state: 'uncertain', waitsFor: null,
      }]);
      must(!toasts.some(t => /其他窗口/.test(t)), '对账读失败不得误报冲突：' + JSON.stringify(toasts));
      fetchMode = 'ok';
      const retry = await saver.retryUnsaved();
      eq(retry.remaining, 0);
      eq(patches, 1);
      eq(server.label, 'new');
      const st2 = saver.getState();
      eq(st2.links[0].label, 'new');
      eq(st2.links[0].unsaved, undefined);
      eq(saver.getPendingCount(), 0);
    }
    /* 3) 删除：无 status 网络错误但服务端已删除，对账读失败 -> uncertain；不回滚；下次读成功对账为已保存 */
    {
      const calls = [];
      const toasts = [];
      let fetchMode = 'fail';
      let deletes = 0;
      const initial = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'x', createdAt: 'C', updatedAt: 'L1' };
      let server = { ...initial };
      let serverUpdatedAt = 'T1';
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async () => ({}),
        deleteLink: async () => {
          deletes++; calls.push('DELETE');
          server = null;
          serverUpdatedAt = 'T2';
          throw new Error('Failed to fetch');
        },
        fetchLinks: async () => {
          calls.push('GET');
          if (fetchMode === 'fail') throw new Error('read failed');
          return { links: server ? [{ ...server }] : [], updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [{ ...initial }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.remove('l1');
      eq(r.status, 'unsaved');
      eq(r.code, 'uncertain');
      eq(deletes, 1);
      eq(calls, ['DELETE', 'GET']);
      const st = saver.getState();
      eq(st.links, [], '删除失败不回滚本地乐观删除');
      eq(st.pendingDeletes.length, 1);
      eq(st.pendingDeletes[0].id, 'l1');
      eq(st.pendingDeletes[0].unsaved, true);
      eq(saver.getPendingRecovery(), [{
        kind: 'delete', ref: 'l1', request: null,
        before: { type: 'supports', label: 'x' },
        attempts: 1, state: 'uncertain', waitsFor: null,
      }]);
      must(!toasts.some(t => /其他窗口/.test(t)), '删除对账读失败不得误报冲突：' + JSON.stringify(toasts));
      fetchMode = 'ok';
      const retry = await saver.retryUnsaved();
      eq(retry.remaining, 0);
      eq(deletes, 1);
      eq(server, null);
      eq(saver.getState().links, []);
      eq(saver.getState().pendingDeletes, []);
      eq(saver.getPendingCount(), 0);
    }
    /* 4) 对账读失败 uncertain，下次读成功确认服务端没有这一笔：计入重试后再发 */
    {
      const calls = [];
      let fetchMode = 'fail';
      let posts = 0;
      const serverLinks = [];
      let serverUpdatedAt = 'T1';
      const saver = createLinkSaver({
        createLink: async (pid, payload) => {
          posts++; calls.push('POST:' + posts);
          if (posts === 1) {
            const e = new Error('请求超时'); e.timeout = true;
            throw e;
          }
          const link = { id: 'l_retry', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C2', updatedAt: 'L2' };
          serverLinks.push(link); serverUpdatedAt = 'T2';
          return { link: { ...link }, updatedAt: serverUpdatedAt };
        },
        updateLink: async () => ({}), deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET');
          if (fetchMode === 'fail') throw new Error('read failed');
          return { links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: () => {},
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.create({ from: 'a', to: 'b', type: 'refutes', label: 'y' });
      eq(r.status, 'unsaved');
      eq(r.code, 'uncertain');
      eq(posts, 1);
      fetchMode = 'ok';
      const retry = await saver.retryUnsaved();
      eq(retry.remaining, 0);
      eq(posts, 2, '下次读确认未写入后应计入重试并再发');
      eq(saver.getState().links.length, 1);
      eq(saver.getState().links[0].id, 'l_retry');
      eq(saver.getPendingCount(), 0);
    }
  });

  await ta('T-64 提示容器回归（DOM 桩）：同一 document 连弹两次 toast 只有一个 toast-wrap 容器', async () => {
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/toast.js?t64-toast-wrap=' + Date.now());
      mod.toast('第一条提示', 'warn', 5000);
      mod.toast('第二条提示', 'ok', 5000);
      const wraps = b.dom.body._children.filter(c => c.className === 'toast-wrap');
      eq(wraps.length, 1, '同一 document 只应有一个 toast-wrap 容器');
      eq(wraps[0]._children.length, 2);
      const texts = wraps[0]._children.map(t => t._children.map(c => c.textContent).join(''));
      must(texts.some(t => /第一条提示/.test(t)) && texts.some(t => /第二条提示/.test(t)),
        '两条提示都应在同一容器内：' + JSON.stringify(texts));
    });
  });

  await ta('T-58 恢复识别 uncertain 快照：新建一律 queued、attempts 清零重放；改与删进清单不重放', async () => {
    const calls = [];
    const toasts = [];
    const serverLinks = [];
    let serverUpdatedAt = 'T2';
    const saver = createLinkSaver({
      createLink(pid, payload) {
        calls.push({ m: 'POST', payload: { ...payload } });
        const l = { id: 'l_created', from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C3', updatedAt: 'L3' };
        serverLinks.push(l);
        serverUpdatedAt = 'T3';
        return Promise.resolve({ link: { ...l }, updatedAt: serverUpdatedAt });
      },
      updateLink: () => { calls.push({ m: 'PATCH' }); return Promise.reject(new Error('不应重放 update')); },
      deleteLink: () => { calls.push({ m: 'DELETE' }); return Promise.reject(new Error('不应重放 delete')); },
      fetchLinks: () => { calls.push({ m: 'GET' }); return Promise.resolve({ links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false }); },
      isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
      wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
    });
    saver.load('p', { links: [], updatedAt: 'T2', dangling: [], corrupt: false });
    const r = await saver.restorePending([
      { op: 'create', linkId: 'tmp_1', request: { from: 'a', to: 'b', type: 'supports', label: 'x' }, baseUpdatedAt: 'T1', state: 'uncertain' },
      { op: 'update', linkId: 'l1', request: { label: 'new' }, baseUpdatedAt: 'T1', before: { type: 'supports', label: 'old', updatedAt: 'L1' }, state: 'uncertain' },
      { op: 'delete', linkId: 'l2', baseUpdatedAt: 'T1', before: { type: 'supports', label: 'y', updatedAt: 'L2' }, state: 'uncertain' },
    ]);
    eq(r.remaining, 0);
    eq(calls.map(x => x.m), ['GET', 'POST'], '只重放新建，且一律 queued 重新发出');
    eq(r.manualLinks.map(x => x.kind), ['update', 'delete']);
    eq(saver.getState().links.map(l => l.id), ['l_created']);
    eq(saver.getState().links[0].unsaved, undefined, '完成后不再是未保存');
    eq(saver.getPendingCount(), 0);
    eq(toasts, []);
  });

  await ta('T-58 恢复临时链路：旧快照 create→update/delete 指向旧 tmp id 只重放 create，改删进 manualLinks 不丢意图', async () => {
    const calls = [];
    const toasts = [];
    const serverLinks = [];
    let serverUpdatedAt = 'T2';
    const saver = createLinkSaver({
      createLink(pid, payload) {
        calls.push({ m: 'POST', label: payload.label });
        const l = { id: 'l_real_' + (serverLinks.length + 1), from: payload.from, to: payload.to, type: payload.type, label: payload.label, createdAt: 'C', updatedAt: 'L1' };
        serverLinks.push(l);
        serverUpdatedAt = 'T' + (serverLinks.length + 2);
        return Promise.resolve({ link: { ...l }, updatedAt: serverUpdatedAt });
      },
      updateLink: (id, body) => { calls.push({ m: 'PATCH', id, body: { ...body } }); return Promise.reject(new Error('不应重放 update')); },
      deleteLink: (id) => { calls.push({ m: 'DELETE', id }); return Promise.reject(new Error('不应重放 delete')); },
      fetchLinks: () => { calls.push({ m: 'GET' }); return Promise.resolve({ links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false }); },
      isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
      wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
    });
    saver.load('p', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
    const r = await saver.restorePending([
      { op: 'create', linkId: 'tmp_5', request: { from: 'a', to: 'b', type: 'cites', label: 'orig' }, baseUpdatedAt: 'T1', state: 'uncertain' },
      { op: 'create', linkId: 'tmp_6', request: { from: 'a', to: 'c', type: 'supports', label: 'second' }, baseUpdatedAt: 'T1', state: 'pending' },
      { op: 'update', linkId: 'tmp_6', request: { label: 'edited' }, baseUpdatedAt: 'T1', before: { type: 'supports', label: 'second', updatedAt: 'L0' }, state: 'pending' },
      { op: 'delete', linkId: 'tmp_6', baseUpdatedAt: 'T1', before: { type: 'supports', label: 'edited', updatedAt: 'L0' }, state: 'pending' },
    ]);
    eq(r.remaining, 0);
    eq(calls.map(c => c.m), ['GET', 'POST', 'POST'], '只重放两条新建，不重放后续改删');
    eq(calls[1].label, 'orig');
    eq(calls[2].label, 'second');
    eq(serverLinks.map(l => l.label), ['orig', 'second'], '服务端只收到新建，编辑/删除意图进 manualLinks 清单');
    eq(r.manualLinks.length, 2);
    eq(r.manualLinks[0].kind, 'update');
    eq(r.manualLinks[0].ref, 'tmp_6');
    eq(r.manualLinks[0].request, { label: 'edited' });
    eq(r.manualLinks[1].kind, 'delete');
    eq(saver.getState().links.map(l => l.id).sort(), ['l_real_1', 'l_real_2']);
    eq(saver.getPendingCount(), 0);
    eq(toasts, []);
  });

  await ta('T-64 写入结果不明后目标被外部删除：按对账表作废并提示已删除，不重发 PATCH、不留幽灵连线', async () => {
    /* 直接对账：update 超时但目标已被外部删除 -> 对账表 update 目标不存在：作废，提示；本地移除 */
    {
      const calls = [];
      const toasts = [];
      const initial = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async () => {
          calls.push('PATCH');
          const e = new Error('请求超时'); e.timeout = true; throw e;
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET');
          return { links: [], updatedAt: 'T2', dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [{ ...initial }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.update('l1', { label: 'new' });
      eq(r.ok, false);
      eq(r.status, 'rejected');
      eq(r.code, 'link_deleted');
      eq(calls, ['PATCH', 'GET']);
      eq(saver.getState().links, [], '目标已删不得把 before 幽灵插回');
      eq(saver.getPendingCount(), 0);
      must(toasts.some(t => /连线已被删除/.test(t)), '缺已删除提示：' + JSON.stringify(toasts));
      must(!toasts.some(t => /其他窗口/.test(t)), '不应误报其他窗口修改：' + JSON.stringify(toasts));
    }
    /* 先对账读失败 → uncertain；下次读成功目标仍不存在：作废并提示，不重发 PATCH、不留幽灵 */
    {
      const calls = [];
      const toasts = [];
      let fetchMode = 'fail';
      const initial = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async () => {
          calls.push('PATCH');
          const e = new Error('请求超时'); e.timeout = true; throw e;
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET:' + fetchMode);
          if (fetchMode === 'fail') throw new Error('read failed');
          return { links: [], updatedAt: 'T2', dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [{ ...initial }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.update('l1', { label: 'new' });
      eq(r.status, 'unsaved');
      eq(r.code, 'uncertain');
      eq(calls, ['PATCH', 'GET:fail']);
      eq(saver.getState().links.length, 1);
      eq(saver.getPendingRecovery()[0].state, 'uncertain');
      fetchMode = 'ok';
      const retry = await saver.retryUnsaved();
      eq(retry.remaining, 0);
      eq(calls, ['PATCH', 'GET:fail', 'GET:ok']);
      eq(saver.getState().links, []);
      eq(saver.getPendingCount(), 0);
      eq(retry.results.length, 1);
      eq(retry.results[0].result.status, 'rejected');
      eq(retry.results[0].result.code, 'link_deleted');
      must(toasts.some(t => /连线已被删除/.test(t)), '缺已删除提示：' + JSON.stringify(toasts));
      must(!toasts.some(t => /其他窗口/.test(t)), '不得误报其他窗口修改：' + JSON.stringify(toasts));
    }
  });

  await ta('T-64 navigator.onLine=false 时超时仍先对账：采纳服务端已写入连线，不盲目重发 POST', async () => {
    const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: { onLine: false } });
    try {
      const calls = [];
      const toasts = [];
      const serverLinks = [];
      let serverUpdatedAt = 'T1';
      let posts = 0;
      const saver = createLinkSaver({
        createLink: async (pid, payload) => {
          posts++; calls.push('POST');
          if (posts === 1) {
            serverLinks.push({ id: 'l_written', ...payload, createdAt: 'C', updatedAt: 'L1' });
            serverUpdatedAt = 'T2';
            const e = new Error('请求超时'); e.timeout = true; throw e;
          }
          const e = new Error('已存在相同的关系连线'); e.status = 422; e.code = 'link_duplicate'; throw e;
        },
        updateLink: async () => ({}), deleteLink: async () => ({}),
        fetchLinks: async () => {
          calls.push('GET');
          return { links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false };
        },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
      eq(r.ok, true);
      eq(r.status, 'saved');
      eq(r.link.id, 'l_written');
      eq(calls, ['POST', 'GET']);
      eq(posts, 1);
      eq(saver.getState().links.map(l => l.id), ['l_written']);
      eq(saver.getPendingCount(), 0);
    } finally {
      if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
      else delete globalThis.navigator;
    }
  });

  await ta('T-81 当前会话新待存项成功不进待处理队列（DOM 桩）：已完成的新 create 不残留，旧待处理快照原样', async () => {
    const key = 'lxp.plr.recover.p_cs';
    const pendKey = 'lxp.plr.recover.pending.p_cs';
    const storage = makeLocalStorage();
    const oldSnap = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_1: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T0',
      pendingLinks: [{ op: 'create', linkId: 'tmp_snap', request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: '恢复连' }, baseUpdatedAt: 'T0', state: 'pending' }],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(oldSnap));
    const pendingOriginal = JSON.stringify([oldSnap]);
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_cs', 'Candidate stale success');
        const n1 = makeSummaryNote('p_cs', 'pn_1', 'one');
        const n2 = makeSummaryNote('p_cs', 'pn_2', 'two');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_cs', canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_srv',
        };
        const serverLinks = [];
        let serverUpdatedAt = 'T1';
        const posts = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_cs' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout, layoutCorrupt: false,
              links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: serverUpdatedAt,
              danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_cs/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/p_cs/links' && method === 'POST') {
            const body = JSON.parse(init.body);
            posts.push(body);
            const link = { id: 'l_created', ...body, createdAt: 'C', updatedAt: 'L2' };
            serverLinks.push(link);
            serverUpdatedAt = 'T2';
            return Promise.resolve(mkRes({ link: { ...link }, updatedAt: serverUpdatedAt }, 201));
          }
          if (url === '/api/paper-library/papers/p_cs/layout' && method === 'PUT')
            return Promise.resolve(mkRes({ layout: { ...layout, updatedAt: 'T9' } }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-stale-cand=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_cs', 'Candidate stale success');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const layer = el.querySelector('#plrStickyLayer');
        const card1 = layer._children.find(c => c.dataset.note === 'pn_1');
        const port = card1.querySelector('.plr-link-port');
        port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
        b.emitWin('pointerup', { clientX: 260, clientY: 50 });
        const chooser = el._children.find(c => c.className === 'plr-link-chooser');
        chooser._children.find(c => c.className === 'plr-link-label-input').value = 'X';
        chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
        must(await waitForCond(() => serverLinks.length === 1, 1200), '新连线未创建成功');
        /* 等过节流窗口：当前会话无未保存项，本会话快照不存在；待处理队列的旧一代原样保留 */
        await drain(8);
        eq(storage.getItem(key), null, '已完成的新 create 不应留在本会话快照');
        eq(storage.getItem(pendKey), pendingOriginal, '待处理队列旧一代不受当前新 create 影响');
        await mod.closeReader();
        await drain(6);
        eq(storage.getItem(key), null, '关闭后本会话快照仍不存在');
        eq(storage.getItem(pendKey), pendingOriginal, '关闭后待处理队列仍原样');
      }, { localStorage: storage, confirm: () => true });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 恢复异步进行中关闭阅读器（DOM 桩）：不提前清快照，GET 返回后不再向服务端写入', async () => {
    const key = 'lxp.plr.recover.p_race';
    const storage = makeLocalStorage();
    storage.setItem(key, JSON.stringify({
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_srv',
      pendingLinks: [{
        op: 'update', linkId: 'l1', request: { label: 'mine' }, baseUpdatedAt: 'T_srv',
        before: { type: 'supports', label: 'old', updatedAt: 'L1' }, state: 'pending',
      }],
      savedAt: Date.now(),
    }));
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_race', 'Restore race');
      const note = makeSummaryNote('p_race', 'pn_1', 'one');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_race', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } }, updatedAt: 'T_srv',
      };
      const serverLink = { id: 'l1', from: 'pn_1', to: 'pn_1', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      const calls = [];
      let releaseGet = null;
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_race' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: [{ ...serverLink }], linksUpdatedAt: 'T_srv', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_race/links' && method === 'GET') {
          calls.push('GET links');
          const d = deferred();
          releaseGet = () => d.resolve(mkRes({ links: [{ ...serverLink }], updatedAt: 'T_srv', dangling: [], corrupt: false }));
          return d.promise;
        }
        if (url === '/api/paper-library/links/l1' && method === 'PATCH') {
          calls.push('PATCH');
          return Promise.resolve(mkRes({ link: { ...serverLink, label: 'mine', updatedAt: 'L2' }, updatedAt: 'T2' }));
        }
        if (url === '/api/paper-library/papers/p_race/layout' && method === 'PUT') {
          calls.push('PUT layout');
          const body = JSON.parse(init.body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-race=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_race', 'Restore race');
      el.querySelector('#plrNotices').querySelector('[data-recovery="restore"]').onclick();
      await tick(); await tick();
      must(typeof releaseGet === 'function', 'restore 未发 GET links');
      const closeP = mod.closeReader();
      await drain(6);
      must(!!storage.getItem(key), 'GET links 未返回前关闭不应提前清除恢复快照');
      must(calls.includes('PUT layout'), '布局冲刷应已执行：' + JSON.stringify(calls));
      releaseGet();
      await closeP;
      await new Promise(r => setTimeout(r, 50));
      await drain(10);
      eq(calls.filter(x => x === 'PATCH').length, 0, '关闭后 GET 返回不应再发 PATCH：' + JSON.stringify(calls));
      const raw = storage.getItem(key);
      must(!!raw, '关闭后快照应保留待存项');
      const snapRace = JSON.parse(raw);
      eq(snapRace.unsavedLinks, [], '恢复只重放新建；待存 update 不进队列');
      eq(snapRace.manualLinks.length, 1, '待存 update 进 manualLinks 清单');
      eq(snapRace.manualLinks[0].request.label, 'mine');
      eq(mod.getSafeState().safe, false);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 linksCorrupt 时恢复快照不丢弃待存项（DOM 桩）：不伪装成目标不存在，不发 PATCH/POST，快照保留', async () => {
    const key = 'lxp.plr.recover.p_rc';
    const storage = makeLocalStorage();
    storage.setItem(key, JSON.stringify({
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T0',
      pendingLinks: [{
        op: 'update', linkId: 'l1', request: { label: 'mine' }, baseUpdatedAt: 'T0',
        before: { type: 'supports', label: 'old', updatedAt: 'L1' }, state: 'pending',
      }],
      savedAt: Date.now(),
    }));
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_rc', 'Restore corrupt');
      const note = makeSummaryNote('p_rc', 'pn_1', 'one');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_rc', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } }, updatedAt: 'T_srv',
      };
      let patches = 0;
      const puts = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_rc' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T_srv', danglingLinkIds: [], linksCorrupt: true,
          }));
        if (url === '/api/paper-library/papers/p_rc/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T_srv', dangling: [], corrupt: true }));
        if (url === '/api/paper-library/links/l1' && method === 'PATCH') {
          patches++;
          return Promise.resolve(mkRes({ link: {}, updatedAt: 'T9' }));
        }
        if (url === '/api/paper-library/papers/p_rc/links' && method === 'POST')
          throw new Error('不应 POST');
        if (url === '/api/paper-library/papers/p_rc/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-corrupt-restore=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_rc', 'Restore corrupt');
      el.querySelector('#plrNotices').querySelector('[data-recovery="restore"]').onclick();
      await new Promise(r => setTimeout(r, 700));
      await drain(12);
      eq(patches, 0, 'links 损坏时不应发 PATCH');
      eq(puts.length, 1, '布局保存应照常');
      const raw = storage.getItem(key);
      must(!!raw, 'links 损坏时恢复快照不应被清除/清空');
      const snap = JSON.parse(raw);
      eq(snap.unsavedLinks, [], 'links 损坏时新建队列为空');
      eq(snap.manualLinks.length, 1, '待存 update 应保留在 manualLinks 清单：' + JSON.stringify(snap.manualLinks));
      eq(snap.manualLinks[0].before, { type: 'supports', label: 'old' });
      eq(snap.manualLinks[0].request, { label: 'mine' });
      const toasts = toastTexts(b);
      must(!toasts.some(t => /已丢弃本地未保存/.test(t)), '不得误报丢弃待存修改：' + JSON.stringify(toasts));
      eq(mod.getSafeState().safe, false);
      await mod.closeReader();
      await drain(6);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-64 确定没发出去的离线请求直接退避重试：navigator.onLine=false 且 fetch TypeError（无 timeout）不先对账、重试到上限，标 pending 非 uncertain', async () => {
    const savedNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
    Object.defineProperty(globalThis, 'navigator', { configurable: true, writable: true, value: { onLine: false } });
    try {
      /* create */
      {
        const calls = [];
        const delays = [];
        let posts = 0;
        const toasts = [];
        const saver = createLinkSaver({
          createLink: async () => { posts++; calls.push('POST'); throw new TypeError('Failed to fetch'); },
          updateLink: async () => { throw new TypeError('Failed to fetch'); },
          deleteLink: async () => { throw new TypeError('Failed to fetch'); },
          fetchLinks: async () => { calls.push('GET'); throw new TypeError('Failed to fetch'); },
          isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
          wait: (ms) => { delays.push(ms); return Promise.resolve(); },
          now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
        });
        saver.load('p', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
        const r = await saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
        eq(r.status, 'unsaved');
        eq(r.code, undefined, '确定没发出不应标 uncertain');
        eq(posts, 4, '应重试到上限（1+3 次）');
        eq(delays, [500, 1000, 2000]);
        eq(calls, ['POST', 'POST', 'POST', 'POST'], '离线确定未发出不应 GET 对账');
        const pr = saver.getPendingRecovery();
        eq(pr.length, 1);
        eq(pr[0].state, 'paused', '新模型：重试用尽转 paused');
        eq(pr[0].attempts, 4);
        eq(saver.getState().links.length, 1);
        eq(saver.getState().links[0].unsaved, true);
      }
      /* update */
      {
        const calls = [];
        const delays = [];
        let patches = 0;
        const initial = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
        const saver = createLinkSaver({
          createLink: async () => { throw new TypeError('Failed to fetch'); },
          updateLink: async () => { patches++; calls.push('PATCH'); throw new TypeError('Failed to fetch'); },
          deleteLink: async () => { throw new TypeError('Failed to fetch'); },
          fetchLinks: async () => { calls.push('GET'); throw new TypeError('Failed to fetch'); },
          isBlocked: () => false, onChange: () => {}, onToast: () => {},
          wait: (ms) => { delays.push(ms); return Promise.resolve(); },
          now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
        });
        saver.load('p', { links: [{ ...initial }], updatedAt: 'T1', dangling: [], corrupt: false });
        const r = await saver.update('l1', { label: 'new' });
        eq(r.status, 'unsaved');
        eq(r.code, undefined);
        eq(patches, 4);
        eq(delays, [500, 1000, 2000]);
        eq(calls, ['PATCH', 'PATCH', 'PATCH', 'PATCH']);
        const pr = saver.getPendingRecovery();
        eq(pr[0].state, 'paused');
        eq(pr[0].before, { type: 'supports', label: 'old' }, 'before 只存服务端的样子（类型 + 标签）');
      }
      /* delete */
      {
        const calls = [];
        const delays = [];
        const initial = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'x', createdAt: 'C', updatedAt: 'L1' };
        const saver = createLinkSaver({
          createLink: async () => { throw new TypeError('Failed to fetch'); },
          updateLink: async () => { throw new TypeError('Failed to fetch'); },
          deleteLink: async () => { calls.push('DELETE'); throw new TypeError('Failed to fetch'); },
          fetchLinks: async () => { calls.push('GET'); throw new TypeError('Failed to fetch'); },
          isBlocked: () => false, onChange: () => {}, onToast: () => {},
          wait: (ms) => { delays.push(ms); return Promise.resolve(); },
          now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
        });
        saver.load('p', { links: [{ ...initial }], updatedAt: 'T1', dangling: [], corrupt: false });
        const r = await saver.remove('l1');
        eq(r.status, 'unsaved');
        eq(r.code, undefined);
        eq(calls, ['DELETE', 'DELETE', 'DELETE', 'DELETE']);
        eq(delays, [500, 1000, 2000]);
        eq(saver.getPendingRecovery()[0].state, 'paused');
      }
    } finally {
      if (savedNav) Object.defineProperty(globalThis, 'navigator', savedNav);
      else delete globalThis.navigator;
    }
  });

  await ta('T-58 恢复对账读失败时 create 仍按新建发出：服务端 422 重复后重读并采纳服务端那条，不造重复临时项', async () => {
    const calls = [];
    const serverLink = { id: 'l_x', from: 'a', to: 'b', type: 'supports', label: 'x', createdAt: 'C', updatedAt: 'L1' };
    let readN = 0;
    const saver = createLinkSaver({
      createLink: async () => {
        calls.push('POST');
        const e = new Error('关系已存在'); e.status = 422; e.code = 'link_duplicate'; throw e;
      },
      updateLink: async () => { throw new Error('no'); },
      deleteLink: async () => { throw new Error('no'); },
      fetchLinks: async () => {
        calls.push('GET');
        readN++;
        if (readN === 1) throw new Error('恢复读失败');
        return { links: [{ ...serverLink }], updatedAt: 'T2', dangling: [], corrupt: false };
      },
      isBlocked: () => false, onChange: () => {}, onToast: () => {},
      wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
    });
    saver.load('p', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
    const r = await saver.restorePending([{
      op: 'create', linkId: 'tmp_9', request: { from: 'a', to: 'b', type: 'supports', label: 'x' }, baseUpdatedAt: 'T1', state: 'uncertain',
    }]);
    eq(r.remaining, 0);
    eq(calls, ['GET', 'POST', 'GET'], '恢复读失败后仍按新建发出；重复 422 后重读采纳服务端连线');
    const st = saver.getState();
    eq(st.links.length, 1, '不应出现重复临时项/重复 id：' + JSON.stringify(st.links));
    eq(st.links[0].id, 'l_x');
    eq(saver.getPendingCount(), 0);
    const retry = await saver.retryUnsaved();
    eq(retry.remaining, 0);
    eq(saver.getState().links.map(l => l.id), ['l_x']);
  });

  await ta('T-64 在线改/删遇 404 目标已被外部删除：按其他 4xx 移出队列并回滚/移除，提示连线已被删除、不留幽灵', async () => {
    /* update 404 */
    {
      const calls = [];
      const toasts = [];
      const initial = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async () => {
          calls.push('PATCH');
          throw Object.assign(new Error('link not found'), { status: 404, code: 'not_found' });
        },
        deleteLink: async () => ({}),
        fetchLinks: async () => { calls.push('GET'); return { links: [], updatedAt: 'T2', dangling: [], corrupt: false }; },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [{ ...initial }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.update('l1', { label: 'new' });
      eq(r.ok, false);
      eq(r.status, 'rejected');
      eq(calls, ['PATCH'], '其他 4xx 不重试、不额外 GET');
      eq(saver.getState().links, [], 'update 404 不得回滚幽灵连线');
      eq(saver.getPendingCount(), 0);
      must(toasts.some(t => /连线已被删除/.test(t)), '缺已删除提示：' + JSON.stringify(toasts));
      must(!toasts.some(t => /其他窗口/.test(t)), '不应误报其他窗口修改：' + JSON.stringify(toasts));
    }
    /* delete 404 */
    {
      const calls = [];
      const toasts = [];
      const initial = { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C', updatedAt: 'L1' };
      const saver = createLinkSaver({
        createLink: async () => ({}),
        updateLink: async () => ({}),
        deleteLink: async () => {
          calls.push('DELETE');
          throw Object.assign(new Error('link not found'), { status: 404, code: 'not_found' });
        },
        fetchLinks: async () => { calls.push('GET'); return { links: [], updatedAt: 'T2', dangling: [], corrupt: false }; },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: [{ ...initial }], updatedAt: 'T1', dangling: [], corrupt: false });
      const r = await saver.remove('l1');
      eq(r.ok, false);
      eq(r.status, 'rejected');
      eq(calls, ['DELETE']);
      eq(saver.getState().links, [], 'delete 404 不得把已删连线插回');
      eq(saver.getPendingCount(), 0);
      must(toasts.some(t => /连线已被删除/.test(t)), '缺已删除提示：' + JSON.stringify(toasts));
      must(!toasts.some(t => /其他窗口/.test(t)), '不应误报其他窗口修改：' + JSON.stringify(toasts));
    }
  });

  await ta('T-81 关闭时恢复新建写已入链在途（DOM 桩）：POST 成功冲刷后不把已完成 op 留在快照', async () => {
    const key = 'lxp.plr.recover.p_race2';
    const storage = makeLocalStorage();
    storage.setItem(key, JSON.stringify({
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_srv',
      pendingLinks: [{
        op: 'create', linkId: 'tmp_1', request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: 'mine' },
        baseUpdatedAt: 'T_srv', state: 'pending',
      }],
      savedAt: Date.now(),
    }));
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_race2', 'Close during restore write');
      const note = makeSummaryNote('p_race2', 'pn_1', 'one');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_race2', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } }, updatedAt: 'T_srv',
      };
      const serverLinks = [];
      let serverUpdatedAt = 'T_srv';
      const calls = [];
      const posts = [];
      let releasePost = null;
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_race2' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: serverUpdatedAt, danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_race2/links' && method === 'GET') {
          calls.push('GET links');
          return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false }));
        }
        if (url === '/api/paper-library/papers/p_race2/links' && method === 'POST') {
          calls.push('POST');
          const body = JSON.parse(init.body);
          posts.push(body);
          const d = deferred();
          releasePost = () => {
            const l = { id: 'l_new', from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L2' };
            serverLinks.push(l);
            serverUpdatedAt = 'T2';
            d.resolve(mkRes({ link: { ...l }, updatedAt: serverUpdatedAt }, 201));
          };
          return d.promise;
        }
        if (url === '/api/paper-library/papers/p_race2/layout' && method === 'PUT') {
          calls.push('PUT layout');
          const body = JSON.parse(init.body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-race2=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_race2', 'Close during restore write');
      el.querySelector('#plrNotices').querySelector('[data-recovery="restore"]').onclick();
      for (let i = 0; i < 30 && typeof releasePost !== 'function'; i++) { await tick(); await new Promise(r => setTimeout(r, 5)); }
      must(typeof releasePost === 'function', '恢复未发出 POST；calls=' + JSON.stringify(calls));
      const closeP = mod.closeReader();
      await drain(4);
      releasePost();
      await closeP;
      await new Promise(r => setTimeout(r, 60));
      await drain(10);
      eq(posts.length, 1);
      eq(posts[0], { from: 'pn_1', to: 'pn_2', type: 'supports', label: 'mine' });
      const raw = storage.getItem(key);
      if (raw) {
        const snap = JSON.parse(raw);
        must(!(snap.unsavedLinks || []).some(x => x.kind === 'create' && x.request && x.request.label === 'mine'),
          '已完成恢复的 create 不应残留快照：' + raw);
      }
      eq(calls.filter(x => x === 'POST').length, 1);
      eq(mod.getSafeState().safe, false);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 关闭冲刷部分成功时快照只保留剩余待存项（DOM 桩）：已成功的 update 不残留，paused 的保留', async () => {
    const key = 'lxp.plr.recover.p_pf';
    const storage = makeLocalStorage();
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    const rafQ = new Map();
    let rid = 0;
    const requestAnimationFrame = (fn) => { const id = ++rid; rafQ.set(id, fn); return id; };
    const cancelAnimationFrame = (id) => { rafQ.delete(id); };
    function pump() {
      const entries = Array.from(rafQ.entries());
      rafQ.clear();
      for (const [, fn] of entries) fn(0);
    }
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_pf', 'Partial flush stale');
        const n1 = makeSummaryNote('p_pf', 'pn_a', 'a');
        const n2 = makeSummaryNote('p_pf', 'pn_b', 'b');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_pf', canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_srv',
        };
        let serverLinks = [
          { id: 'l1', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'old1', createdAt: 'C', updatedAt: 'L1' },
          { id: 'l2', from: 'pn_a', to: 'pn_b', type: 'refutes', label: 'old2', createdAt: 'C', updatedAt: 'L2' },
        ];
        let serverUpdatedAt = 'T_srv';
        const patches = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_pf' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout, layoutCorrupt: false,
              links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: serverUpdatedAt,
              danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_pf/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: serverUpdatedAt, dangling: [], corrupt: false }));
          if (url.indexOf('/api/paper-library/links/') === 0 && method === 'PATCH') {
            const id = decodeURIComponent(url.split('/').pop());
            const body = JSON.parse(init.body);
            patches.push({ id, label: body.label });
            if (id === 'l2')
              return Promise.reject(Object.assign(new Error('offline'), { status: 503 }));
            if (body.baseUpdatedAt !== serverUpdatedAt)
              return Promise.reject(Object.assign(new Error('conflict'), { status: 409, code: 'updated_at_mismatch' }));
            const idx = serverLinks.findIndex(l => l.id === id);
            serverLinks[idx] = { ...serverLinks[idx], label: body.label, updatedAt: 'L9' };
            serverUpdatedAt = 'T' + (parseInt(serverUpdatedAt.slice(1), 10) + 1);
            return Promise.resolve(mkRes({ link: { ...serverLinks[idx] }, updatedAt: serverUpdatedAt }));
          }
          if (url === '/api/paper-library/papers/p_pf/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-partialflush=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_pf', 'Partial flush stale');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const svgEl = el.querySelector('#plrLinks');
        const svgClick = svgEl._listeners.get('click')[0];
        must(typeof svgClick === 'function', 'SVG 缺点击监听');
        async function editLink(id, newLabel, targetPatches) {
          svgClick({ target: { getAttribute: (k) => (k === 'data-link-id' ? id : null), closest: () => null } });
          pump();
          const editor = el._children.find(c => c.className === 'plr-link-editor');
          must(!!editor, '无编辑条：' + id);
          const input = editor._children.find(c => c.className === 'plr-link-label-input');
          input.value = newLabel;
          editor._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
          const before = patches.filter(p => p.id === id).length;
          await waitForCond(() => patches.filter(p => p.id === id).length >= before + targetPatches, 2000);
        }
        await editLink('l1', 'new1', 1);
        await drain(4); pump();
        eq(serverLinks.map(l => l.label), ['new1', 'old2'], 'l1 在线修改应成功');
        await editLink('l2', 'new2', 4);
        await drain(4); pump();
        const closeP = mod.closeReader();
        for (let i = 0; i < 50; i++) { await tick(); await new Promise(r => realSetTimeout(r, 2)); pump(); }
        await closeP;
        await new Promise(r => realSetTimeout(r, 40));
        await drain(8);
        eq(serverLinks.map(l => l.label), ['new1', 'old2'], 'paused 的 l2 不在关闭时自动重发');
        const raw = storage.getItem(key);
        must(!!raw, '关闭后快照应保留未保存的 l2');
        const snap = JSON.parse(raw);
        eq(snap.unsavedLinks.length, 1, '快照应只含剩余未保存项：' + JSON.stringify(snap.unsavedLinks));
        eq(snap.unsavedLinks[0].ref, 'l2');
        eq(snap.unsavedLinks[0].request.label, 'new2');
        eq(snap.unsavedLinks[0].state, 'paused');
        must(!snap.unsavedLinks.some(x => x.ref === 'l1'), '已成功的 l1 不应残留快照');
        eq(mod.getSafeState().safe, false);
      }, { localStorage: storage, confirm: () => true, requestAnimationFrame, cancelAnimationFrame });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 关闭冲刷成功的新建不残留本会话快照、待处理快照原样（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_cc';
    const pendKey = 'lxp.plr.recover.pending.p_cc';
    const storage = makeLocalStorage();
    const oldSnap = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_1: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true }, pn_2: { x: 9, y: 2, w: 6, h: 5, z: 2, open: true } },
      baseUpdatedAt: 'T0',
      unsavedLinks: [{
        kind: 'create', ref: 'tmp_snap',
        request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: '旧快照' },
        before: null, attempts: 2, state: 'paused', waitsFor: null,
      }],
      manualLinks: [],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(oldSnap));
    const pendingOriginal = JSON.stringify([oldSnap]);
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_cc', 'Candidate close residual');
      const n1 = makeSummaryNote('p_cc', 'pn_1', 'one');
      const n2 = makeSummaryNote('p_cc', 'pn_2', 'two');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_cc', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: 'T_srv',
      };
      const serverLinks = [];
      const posts = [];
      let releasePost = null;
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_cc' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout, layoutCorrupt: false,
            links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_cc/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T1', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/p_cc/links' && method === 'POST') {
          const body = JSON.parse(init.body);
          posts.push(body);
          const d = deferred();
          releasePost = () => {
            const l = { id: 'l_ok', from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L2' };
            serverLinks.push(l);
            d.resolve(mkRes({ link: { ...l }, updatedAt: 'T2' }, 201));
          };
          return d.promise;
        }
        if (url === '/api/paper-library/papers/p_cc/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-cand-close=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_cc', 'Candidate close residual');
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '缺候选恢复横幅');
      eq(storage.getItem(key), null, '打开后旧本会话快照挪进待处理队列');
      eq(storage.getItem(pendKey), pendingOriginal);
      const canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
      const layer = el.querySelector('#plrStickyLayer');
      const card1 = layer._children.find(c => c.dataset.note === 'pn_1');
      const port = card1.querySelector('.plr-link-port');
      port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
      b.emitWin('pointerup', { clientX: 260, clientY: 50 });
      const chooser = el._children.find(c => c.className === 'plr-link-chooser');
      must(!!chooser, '拖线后未弹类型选择条');
      chooser._children.find(c => c.className === 'plr-link-label-input').value = '新连线';
      chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
      for (let i = 0; i < 60 && typeof releasePost !== 'function'; i++) await tick();
      must(typeof releasePost === 'function', 'POST 未发出');
      eq(posts, [{ from: 'pn_1', to: 'pn_2', type: 'supports', label: '新连线' }]);
      const closeP = mod.closeReader();
      await drain(4);
      releasePost();
      await closeP;
      await drain(10);
      eq(serverLinks.map(l => l.label), ['新连线'], '新连线已在关闭冲刷中成功写入');
      eq(storage.getItem(key), null, '关闭冲刷成功后本会话快照应清除');
      eq(storage.getItem(pendKey), pendingOriginal, '关闭后待处理队列旧一代原样保留');
      const snap = JSON.parse(storage.getItem(pendKey))[0];
      eq(snap.unsavedLinks[0].request.label, '旧快照');
      eq(snap.canvas, { x: 7, y: 8, zoom: 1.5 }, '待处理快照布局保留');
      eq(snap.notes.pn_1.x, 2);
      eq(snap.baseUpdatedAt, 'T0');
      eq(mod.getSafeState().safe, false);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 关闭冲刷布局成功后快照基准用最新 updatedAt（DOM 桩）：重开恢复不撞 409 假冲突', async () => {
    const key = 'lxp.plr.recover.p_base';
    const storage = makeLocalStorage();
    const paper = makePaper('p_base', 'Close base fresh');
    const n1 = makeSummaryNote('p_base', 'pn_1', 'one');
    const n2 = makeSummaryNote('p_base', 'pn_2', 'two');
    let serverLayout = {
      schema: 'paper-layout/1', paper: 'p_base', canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
        pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
      },
      updatedAt: 'T_srv',
    };
    const layoutPuts = [];
    const layoutConflicts = [];
    const serverLinks = [];
    let postAttempts = 0;
    function makeFetch(reopen) {
      return function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_base' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout: serverLayout, layoutCorrupt: false,
            links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_base/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T1', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/p_base/links' && method === 'POST') {
          postAttempts++;
          const body = JSON.parse(init.body);
          if (!reopen) return Promise.resolve(mkRes({ error: '安全状态：已停止写入', code: 'safe_state' }, 503));
          const l = { id: 'l_restored', from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L1' };
          serverLinks.push(l);
          return Promise.resolve(mkRes({ link: { ...l }, updatedAt: 'T_link' }, 201));
        }
        if (url === '/api/paper-library/papers/p_base/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          layoutPuts.push({ base: body.baseUpdatedAt, canvas: body.canvas, notes: body.notes });
          if (body.baseUpdatedAt !== serverLayout.updatedAt) {
            layoutConflicts.push(body.baseUpdatedAt);
            return Promise.resolve(mkRes({ error: '布局已被其他窗口修改', code: 'updated_at_mismatch', serverVersion: { updatedAt: serverLayout.updatedAt } }, 409));
          }
          serverLayout = { ...serverLayout, canvas: body.canvas, notes: body.notes, updatedAt: reopen ? 'T_new2' : 'T_new' };
          return Promise.resolve(mkRes({ layout: { ...serverLayout } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
    }
    await withFakeBrowser(async (b) => {
      globalThis.fetch = makeFetch(false);
      const mod = await import('../src/paper-library.js?links-ui-t81-base1=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_base', 'Close base fresh');
      const canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
      const layer = el.querySelector('#plrStickyLayer');
      const card1 = layer._children.find(c => c.dataset.note === 'pn_1');
      const port = card1.querySelector('.plr-link-port');
      port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
      b.emitWin('pointerup', { clientX: 260, clientY: 50 });
      const chooser = el._children.find(c => c.className === 'plr-link-chooser');
      must(!!chooser, '拖线后未弹类型选择条');
      chooser._children.find(c => c.className === 'plr-link-label-input').value = '失败连线';
      chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
      must(await waitForCond(() => postAttempts >= 1 && toastTexts(b).some(t => /安全状态/.test(t)), 1200),
        '连线保存未转 paused（安全状态）');
      await drain(4);
      /* 同轮平移并关闭：布局防抖尚未触发，关闭时由 layoutSaver.close 成功保存（T_srv → T_new） */
      const wheel = canvasEl._listeners.get('wheel')[0];
      wheel({ deltaX: 0, deltaY: -20, target: canvasEl, preventDefault() {} });
      const closeP = mod.closeReader();
      await closeP;
      await drain(8);
      eq(layoutPuts.length, 1, '关闭时应冲刷布局一次');
      eq(layoutPuts[0].base, 'T_srv');
      eq(serverLayout.updatedAt, 'T_new', '布局关闭冲刷成功推进服务端版本');
      const raw = storage.getItem(key);
      must(!!raw, '关闭后快照应保留未保存连线');
      const snap = JSON.parse(raw);
      eq(snap.baseUpdatedAt, 'T_new', '快照基准应取关闭冲刷后的最新布局版本，而不是关闭前捕获的旧版本');
      eq(snap.canvas, { x: 0, y: 20, zoom: 1 });
      eq(snap.notes.pn_1.x, 1);
      eq(snap.unsavedLinks.length, 1);
      eq(snap.unsavedLinks[0].request.label, '失败连线');
      eq(snap.unsavedLinks[0].state, 'paused');
      /* 重开：恢复快照后保存布局应带 T_new 基准成功，不得 409「布局冲突」 */
      globalThis.fetch = makeFetch(true);
      const mod2 = await import('../src/paper-library.js?links-ui-t81-base2=' + Date.now());
      const el2 = await openReaderAndWait(b, mod2, 'p_base', 'Close base fresh');
      const notices2 = el2.querySelector('#plrNotices');
      must(!!notices2.querySelector('[data-recovery="restore"]'), '重开缺恢复按钮');
      notices2.querySelector('[data-recovery="restore"]').onclick();
      must(await waitForCond(() => layoutPuts.length >= 2 && serverLayout.updatedAt === 'T_new2', 2000),
        '恢复后布局未保存：puts=' + JSON.stringify(layoutPuts) + ' state=' + el2.querySelector('#plrLayoutState').textContent);
      eq(layoutPuts[1].base, 'T_new', '恢复后的布局 PUT 应带最新基准');
      eq(layoutPuts[1].canvas, { x: 0, y: 20, zoom: 1 });
      eq(layoutConflicts, [], '不应出现 409 布局冲突');
      eq(el2.querySelector('#plrLayoutState').textContent, '布局已保存');
      must(!toastTexts(b).some(t => /布局已被其他窗口修改/.test(t)), '不应提示布局冲突：' + JSON.stringify(toastTexts(b)));
      eq(mod2.getSafeState().safe, false);
      await mod2.closeReader();
      await drain(4);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 丢弃只移除待处理队首，当前会话未保存连线与布局保留（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_disc';
    const pendKey = 'lxp.plr.recover.pending.p_disc';
    const storage = makeLocalStorage();
    const oldSnap = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_1: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true }, pn_2: { x: 9, y: 2, w: 6, h: 5, z: 2, open: true } },
      baseUpdatedAt: 'T0',
      unsavedLinks: [{
        kind: 'create', ref: 'tmp_snap',
        request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: '旧快照' },
        before: null, attempts: 2, state: 'queued', waitsFor: null,
      }],
      manualLinks: [],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(oldSnap));
    const pendingOriginal = JSON.stringify([oldSnap]);
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_disc', 'Discard keeps live');
        const n1 = makeSummaryNote('p_disc', 'pn_1', 'one');
        const n2 = makeSummaryNote('p_disc', 'pn_2', 'two');
        const serverLayout = {
          schema: 'paper-layout/1', paper: 'p_disc', canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_srv',
        };
        const puts = [];
        let postAttempts = 0;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_disc' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout: serverLayout, layoutCorrupt: false,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_disc/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/p_disc/links' && method === 'POST') {
            postAttempts++;
            return Promise.resolve(mkRes({ error: 'down' }, 503));
          }
          if (url === '/api/paper-library/papers/p_disc/layout' && method === 'PUT') {
            puts.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ error: 'layout rejected' }, 422));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-discard-live=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_disc', 'Discard keeps live');
        const notices = el.querySelector('#plrNotices');
        must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺候选恢复横幅');
        eq(storage.getItem(key), null, '打开后旧本会话快照挪进待处理队列');
        eq(storage.getItem(pendKey), pendingOriginal);
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        /* 当前会话平移布局，布局保存 422 失败 → 本地布局仍未保存 */
        const wheel = canvasEl._listeners.get('wheel')[0];
        wheel({ deltaX: 0, deltaY: -20, target: canvasEl, preventDefault() {} });
        must(await waitForCond(() => puts.length >= 1, 1000), '滚轮后布局未尝试保存');
        await drain(4);
        /* 当前会话新建连线，POST 503 重试用尽 → paused 留在队列 */
        const layer = el.querySelector('#plrStickyLayer');
        const card1 = layer._children.find(c => c.dataset.note === 'pn_1');
        const port = card1.querySelector('.plr-link-port');
        port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
        b.emitWin('pointerup', { clientX: 260, clientY: 50 });
        const chooser = el._children.find(c => c.className === 'plr-link-chooser');
        must(!!chooser, '拖线后未弹类型选择条');
        chooser._children.find(c => c.className === 'plr-link-label-input').value = '新未保存';
        chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
        must(await waitForCond(() => postAttempts >= 4, 2000), '新连线未重试用尽：' + postAttempts);
        must(await waitForCond(() => {
          const raw = storage.getItem(key);
          if (!raw) return false;
          const s = JSON.parse(raw);
          const list = s.unsavedLinks || [];
          const fresh = list.find(x => x.request && x.request.label === '新未保存');
          return list.length === 1 && fresh && fresh.state === 'paused' &&
            storage.getItem(pendKey) === pendingOriginal;
        }, 1200), '本会话快照未只含当前 paused 连线或改写了待处理队列：' + storage.getItem(key));
        const beforeDiscardRaw = storage.getItem(key);
        const beforeDiscard = JSON.parse(beforeDiscardRaw);
        eq((beforeDiscard.unsavedLinks || []).map(x => x.request && x.request.label), ['新未保存']);
        eq(beforeDiscard.unsavedLinks[0].state, 'paused');
        eq(beforeDiscard.manualLinks, []);
        eq(beforeDiscard.canvas, { x: 0, y: 20, zoom: 1 }, '本会话快照采用当前会话未保存布局');
        eq(beforeDiscard.notes.pn_1.x, 1);
        eq(beforeDiscard.baseUpdatedAt, 'T_srv');
        eq(storage.getItem(pendKey), pendingOriginal, '丢弃前待处理队列原样');
        /* 点「丢弃」：只移除待处理队首；当前会话快照/布局/队列/清单都不动 */
        notices.querySelector('[data-recovery="discard"]').onclick();
        eq(storage.getItem(pendKey), null, '丢弃后队首移除（队列为空）');
        const rawAfter = storage.getItem(key);
        must(!!rawAfter, '丢弃不应清掉当前会话快照');
        const afterDiscard = JSON.parse(rawAfter);
        eq(afterDiscard.unsavedLinks.map(x => x.request && x.request.label), ['新未保存'], '当前会话未保存连线不动');
        eq(afterDiscard.unsavedLinks[0].state, 'paused');
        eq(afterDiscard.canvas, { x: 0, y: 20, zoom: 1 }, '当前会话未保存布局不动');
        eq(afterDiscard.manualLinks, []);
        eq(afterDiscard.baseUpdatedAt, 'T_srv');
        must(!/发现未保存的本地恢复/.test(notices.innerHTML), '丢弃后待处理横幅应消失');
        /* 关闭：剩余 paused 与布局继续留在快照 */
        const closeP = mod.closeReader();
        await closeP;
        await drain(8);
        const rawClosed = storage.getItem(key);
        must(!!rawClosed, '关闭后当前会话未保存项仍应保留快照');
        const closed = JSON.parse(rawClosed);
        eq((closed.unsavedLinks || []).map(x => x.request && x.request.label), ['新未保存']);
        eq(closed.unsavedLinks[0].state, 'paused');
        eq(closed.canvas, { x: 0, y: 20, zoom: 1 });
        eq(mod.getSafeState().safe, false);
      }, { localStorage: storage, confirm: () => true });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 待处理快照恢复后改删进本会话清单，知道了清除且重开不再出现（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_ack2';
    const pendKey = 'lxp.plr.recover.pending.p_ack2';
    const storage = makeLocalStorage();
    const oldSnap = {
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true }, pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true } },
      baseUpdatedAt: 'T_srv',
      unsavedLinks: [
        {
          kind: 'create', ref: 'tmp_snap',
          request: { from: 'pn_1', to: 'pn_2', type: 'refutes', label: '恢复建' },
          before: null, attempts: 0, state: 'queued', waitsFor: null,
        },
        {
          kind: 'update', ref: 'l_upd', request: { label: 'fromUnsaved' },
          before: { type: 'supports', label: 'old' }, attempts: 1, state: 'uncertain', waitsFor: null,
        },
      ],
      manualLinks: [
        { kind: 'delete', ref: 'l_del', request: null, before: { type: 'cites', label: 'del' }, link: null },
      ],
      savedAt: Date.now(),
    };
    storage.setItem(key, JSON.stringify(oldSnap));
    const pendingOriginal = JSON.stringify([oldSnap]);
    const paper = makePaper('p_ack2', 'Ack candidate manual');
    const n1 = makeSummaryNote('p_ack2', 'pn_1', 'one');
    const n2 = makeSummaryNote('p_ack2', 'pn_2', 'two');
    const layout = {
      schema: 'paper-layout/1', paper: 'p_ack2', canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
        pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
      },
      updatedAt: 'T_srv',
    };
    const serverLinks = [
      { id: 'l_upd', from: 'pn_1', to: 'pn_2', type: 'supports', label: 'old', createdAt: 'C1', updatedAt: 'L1' },
      { id: 'l_del', from: 'pn_2', to: 'pn_1', type: 'cites', label: 'del', createdAt: 'C2', updatedAt: 'L2' },
    ];
    const posts = []; const patches = []; const deletes = []; const puts = [];
    await withFakeBrowser(async (b) => {
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_ack2' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout, layoutCorrupt: false,
            links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_ack2/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T1', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/p_ack2/links' && method === 'POST') {
          const body = JSON.parse(init.body);
          posts.push(body);
          const l = { id: 'l_new', from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C3', updatedAt: 'L3' };
          serverLinks.push(l);
          return Promise.resolve(mkRes({ link: { ...l }, updatedAt: 'T2' }, 201));
        }
        if (url.indexOf('/api/paper-library/links/') === 0 && method === 'PATCH') {
          patches.push(JSON.parse(init.body));
          return Promise.resolve(mkRes({ error: '不应 PATCH' }, 500));
        }
        if (url.indexOf('/api/paper-library/links/') === 0 && method === 'DELETE') {
          deletes.push(JSON.parse(init.body));
          return Promise.resolve(mkRes({ error: '不应 DELETE' }, 500));
        }
        if (url === '/api/paper-library/papers/p_ack2/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-ack1=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_ack2', 'Ack candidate manual');
      const notices = el.querySelector('#plrNotices');
      must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺待处理恢复横幅');
      eq(storage.getItem(key), null, '打开后本会话快照残留挪进待处理队列');
      eq(storage.getItem(pendKey), pendingOriginal, '待处理队列原样保存一代快照');
      must(/包含 1 条新建、2 条待处理的改与删/.test(notices.innerHTML),
        '横幅应显示队首时间与新建/改删条数：' + notices.innerHTML);
      must(!/修改连线 l_upd|删除连线 l_del/.test(notices.innerHTML), '未恢复前队首清单不应并入本会话清单');
      must(!/data-manual-ack/.test(notices.innerHTML), '未恢复前不应有知道了按钮');
      /* 恢复：取队首应用——布局/新建入队；队首改删并入本会话清单；移除队首 */
      notices.querySelector('[data-recovery="restore"]').onclick();
      must(await waitForCond(() => posts.length === 1 && puts.length === 1 && storage.getItem(pendKey) === null, 2000),
        '恢复未重放新建/保存布局/移除队首：posts=' + JSON.stringify(posts) + ' puts=' + puts.length + ' pending=' + storage.getItem(pendKey));
      eq(posts[0], { from: 'pn_1', to: 'pn_2', type: 'refutes', label: '恢复建' });
      eq(patches.length, 0, '待存改不自动重放');
      eq(deletes.length, 0, '待存删不自动重放');
      must(await waitForCond(() => {
        const raw = storage.getItem(key);
        if (!raw) return false;
        const sn = JSON.parse(raw);
        return sn.unsavedLinks.length === 0 && sn.manualLinks.length === 2;
      }, 1500), '恢复后本会话快照应只含已接手的清单：' + storage.getItem(key));
      must(await waitForCond(() => /修改连线 l_upd/.test(notices.innerHTML) && /删除连线 l_del/.test(notices.innerHTML) && /data-manual-ack/.test(notices.innerHTML), 1200),
        '恢复后本会话清单横幅应列出队首的改与删：' + notices.innerHTML);
      must(!/发现未保存的本地恢复/.test(notices.innerHTML), '队首移除后待处理恢复横幅应收起');
      const restored = JSON.parse(storage.getItem(key));
      eq(restored.manualLinks.map(x => x.kind).sort(), ['delete', 'update']);
      eq(restored.unsavedLinks, []);
      /* 知道了：只清本会话清单，不碰待处理队列；队列空/清单空/布局已保存 → 清本会话快照 */
      notices.querySelector('[data-manual-ack]').onclick();
      await drain(6);
      must(await waitForCond(() => storage.getItem(key) === null, 800), '知道了后本会话快照应清除');
      eq(storage.getItem(pendKey), null, '待处理队列保持为空');
      must(!/修改连线 l_upd|删除连线 l_del|data-manual-ack/.test(notices.innerHTML), '知道了后本会话清单与按钮应消失');
      await mod.closeReader();
      await drain(6);
      eq(storage.getItem(key), null);
      eq(storage.getItem(pendKey), null);
      /* 重开：已清掉的清单与恢复提示都不应再出现 */
      const mod2 = await import('../src/paper-library.js?links-ui-t81-ack2=' + Date.now());
      const el2 = await openReaderAndWait(b, mod2, 'p_ack2', 'Ack candidate manual');
      const notices2 = el2.querySelector('#plrNotices');
      must(!/发现未保存的本地恢复|修改连线 l_upd|删除连线 l_del|data-manual-ack/.test(notices2.innerHTML),
        '重开后已清掉的清单/恢复不应再出现：' + notices2.innerHTML);
      eq(mod2.getSafeState().safe, false);
      await mod2.closeReader();
      await drain(4);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 布局损坏不覆盖候选快照、也不写空未保存快照（DOM 桩）', async () => {
    /* A) 上一代待处理快照 + layoutCorrupt：当前会话新建/关闭冲刷只动本会话快照，不改写待处理队列 */
    {
      const key = 'lxp.plr.recover.p_cc2';
      const pendKey = 'lxp.plr.recover.pending.p_cc2';
      const storage = makeLocalStorage();
      const oldSnap = {
        canvas: { x: 7, y: 8, zoom: 1.5 },
        notes: { pn_1: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true } },
        baseUpdatedAt: 'T0',
        unsavedLinks: [],
        manualLinks: [],
        savedAt: Date.now(),
      };
      storage.setItem(key, JSON.stringify(oldSnap));
      const pendingOriginal = JSON.stringify([oldSnap]);
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_cc2', 'Corrupt plus candidate');
        const n1 = makeSummaryNote('p_cc2', 'pn_1', 'one');
        const n2 = makeSummaryNote('p_cc2', 'pn_2', 'two');
        const defaultLayout = {
          schema: 'paper-layout/1', paper: 'p_cc2', canvas: { x: 0, y: 0, zoom: 1 },
          notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true }, pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true } },
          updatedAt: 'T_def',
        };
        const serverLinks = [];
        const posts = [];
        let deferPost = false;
        let releasePost = null;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_cc2' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout: defaultLayout, layoutCorrupt: true,
              links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_cc2/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/p_cc2/links' && method === 'POST') {
            const body = JSON.parse(init.body);
            posts.push(body);
            if (!deferPost) {
              const l = { id: 'l_ok' + posts.length, from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L2' };
              serverLinks.push(l);
              return Promise.resolve(mkRes({ link: { ...l }, updatedAt: 'T2' }, 201));
            }
            const d = deferred();
            releasePost = () => {
              const l = { id: 'l_ok' + posts.length, from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L2' };
              serverLinks.push(l);
              d.resolve(mkRes({ link: { ...l }, updatedAt: 'T2' }, 201));
            };
            return d.promise;
          }
          if (url === '/api/paper-library/papers/p_cc2/layout' && method === 'PUT')
            return Promise.resolve(mkRes({ error: 'layout.json 已损坏；不覆盖原文件', code: 'layout_corrupt' }, 422));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-corrupt-cand=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_cc2', 'Corrupt plus candidate');
        const notices = el.querySelector('#plrNotices');
        must(/布局文件 layout.json 已损坏/.test(notices.innerHTML), '缺布局损坏横幅');
        must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺待处理恢复横幅');
        eq(storage.getItem(key), null, '打开后旧本会话快照挪进待处理队列');
        eq(storage.getItem(pendKey), pendingOriginal, '待处理队列原样保留旧一代');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        async function dragCreate(label, type) {
          const card1 = el.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
          const port = card1.querySelector('.plr-link-port');
          port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
          b.emitWin('pointerup', { clientX: 260, clientY: 50 });
          const chooser = el._children.find(c => c.className === 'plr-link-chooser');
          must(!!chooser, '拖线后未弹类型选择条');
          if (type) {
            const row = chooser._children.find(c => c.className === 'plr-link-types');
            const btn = row._children.find(x => x.getAttribute('data-type') === type);
            must(!!btn, '类型选择条缺 ' + type);
            btn.onclick({ preventDefault() {}, stopPropagation() {} });
          }
          chooser._children.find(c => c.className === 'plr-link-label-input').value = label;
          chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
        }
        /* 1) 正常新建连线成功：只影响本会话快照，待处理队列旧一代一字不变 */
        await dragCreate('成功连线');
        must(await waitForCond(() => serverLinks.length === 1 && posts.length === 1, 1500), '连线未成功');
        await drain(6);
        eq(storage.getItem(pendKey), pendingOriginal, '连线成功不得改写待处理队列');
        eq(storage.getItem(key), null, '布局损坏期间连线成功不写当前布局进恢复快照');
        /* 2) 关闭冲刷在途：同步预写只写本会话键，待处理队列保持原样；成功后本会话快照清除 */
        deferPost = true;
        await dragCreate('在途', 'refutes');
        for (let i = 0; i < 60 && typeof releasePost !== 'function'; i++) await tick();
        must(typeof releasePost === 'function', '在途 POST 未发出');
        const closeP = mod.closeReader();
        await drain(4);
        eq(storage.getItem(pendKey), pendingOriginal, '关闭预写不得改写待处理队列');
        const during = JSON.parse(storage.getItem(key) || 'null');
        must(!!during, '关闭预写应把在途笔写进本会话快照');
        eq(during.unsavedLinks.length, 1, '本会话快照含在途笔');
        eq(during.unsavedLinks[0].request.label, '在途');
        eq(during.canvas, { x: 0, y: 0, zoom: 1 }, '本会话快照用当前布局（不混入旧一代布局）');
        eq(during.baseUpdatedAt, 'T_def');
        releasePost();
        await closeP;
        await drain(8);
        eq(storage.getItem(pendKey), pendingOriginal, '关闭后待处理队列仍一字不变');
        eq(storage.getItem(key), null, '在途笔成功后本会话快照清除');
        eq(serverLinks.map(l => l.label), ['成功连线', '在途']);
        eq(mod.getSafeState().safe, false);
      }, { localStorage: storage, confirm: () => true });
    }
    /* B) 无候选 + layoutCorrupt：在途连线在关闭冲刷中成功，完成后不得残留空未保存快照 */
    {
      const key = 'lxp.plr.recover.p_corrupt2';
      const storage = makeLocalStorage();
      const paper = makePaper('p_corrupt2', 'Corrupt close empty');
      const n1 = makeSummaryNote('p_corrupt2', 'pn_1', 'one');
      const n2 = makeSummaryNote('p_corrupt2', 'pn_2', 'two');
      const defaultLayout = {
        schema: 'paper-layout/1', paper: 'p_corrupt2', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true }, pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true } },
        updatedAt: 'T_def',
      };
      const serverLinks = [];
      let releasePost = null;
      const makeFetch = () => function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_corrupt2' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout: defaultLayout, layoutCorrupt: true,
            links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_corrupt2/links' && method === 'POST') {
          const body = JSON.parse(init.body);
          const d = deferred();
          releasePost = () => {
            const l = { id: 'l_ok', from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L2' };
            serverLinks.push(l);
            d.resolve(mkRes({ link: { ...l }, updatedAt: 'T2' }, 201));
          };
          return d.promise;
        }
        if (url === '/api/paper-library/papers/p_corrupt2/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T2', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/p_corrupt2/layout' && method === 'PUT')
          return Promise.resolve(mkRes({ error: 'layout.json 已损坏；不覆盖原文件', code: 'layout_corrupt' }, 422));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      await withFakeBrowser(async (b) => {
        globalThis.fetch = makeFetch();
        const mod = await import('../src/paper-library.js?links-ui-t81-corrupt-clean1=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_corrupt2', 'Corrupt close empty');
        must(/布局文件 layout.json 已损坏/.test(el.querySelector('#plrNotices').innerHTML), '缺布局损坏横幅');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const card1 = el.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
        const port = card1.querySelector('.plr-link-port');
        port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
        b.emitWin('pointerup', { clientX: 260, clientY: 50 });
        const chooser = el._children.find(c => c.className === 'plr-link-chooser');
        must(!!chooser, '拖线后未弹类型选择条');
        chooser._children.find(c => c.className === 'plr-link-label-input').value = '成功连线';
        chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
        for (let i = 0; i < 60 && typeof releasePost !== 'function'; i++) await tick();
        must(typeof releasePost === 'function', 'POST 未发出');
        const closeP = mod.closeReader();
        await drain(4);
        releasePost();
        await closeP;
        await drain(10);
        eq(serverLinks.map(l => l.label), ['成功连线'], '在途连线已在关闭冲刷中成功');
        eq(storage.getItem(key), null, '无剩余未保存项时不得残留空快照（即使布局文件损坏）');
        /* 重开只显示布局损坏横幅，不再有恢复提示 */
        globalThis.fetch = makeFetch();
        const mod2 = await import('../src/paper-library.js?links-ui-t81-corrupt-clean2=' + Date.now());
        const el2 = await openReaderAndWait(b, mod2, 'p_corrupt2', 'Corrupt close empty');
        const notices2 = el2.querySelector('#plrNotices').innerHTML;
        must(/布局文件 layout.json 已损坏/.test(notices2), '重开缺布局损坏横幅');
        must(!/发现未保存的本地恢复/.test(notices2), '无未保存项时不应提示发现本地恢复：' + notices2);
        eq(mod2.getSafeState().safe, false);
        await mod2.closeReader();
        await drain(6);
      }, { localStorage: storage, confirm: () => true });
    }
  });

  await ta('T-81 待处理快照队列：旧对象格式包装、追加/取队首/移除队首、配额与降级', async () => {
    const storage = makeLocalStorage();
    const sched = makeScheduler();
    let clock = 800000;
    let warns = 0;
    const rec = createLocalRecovery({
      storage, now: () => clock,
      setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      onWarn: () => { warns++; },
    });
    const pendKey = 'lxp.plr.recover.pending.p_pq';
    eq(rec.pendingSnapshotKey('p_pq'), pendKey);
    const legacy = {
      canvas: { x: 1, y: 2, zoom: 1 }, notes: {}, baseUpdatedAt: 'T0',
      unsavedLinks: [], manualLinks: [], savedAt: clock - 10,
    };
    storage.setItem(pendKey, JSON.stringify(legacy));
    eq(rec.readPendingSnapshots('p_pq'), [legacy], '旧格式单个对象按一代包成数组');
    eq(rec.peekPendingSnapshot('p_pq'), legacy);
    const gen2 = { canvas: { x: 5, y: 6, zoom: 1.2 }, notes: {}, baseUpdatedAt: 'T1', unsavedLinks: [], manualLinks: [], savedAt: clock - 5 };
    const gen3 = { canvas: { x: 9, y: 1, zoom: 1 }, notes: {}, baseUpdatedAt: 'T2', unsavedLinks: [], manualLinks: [], savedAt: clock };
    eq(rec.appendPendingSnapshot('p_pq', gen2), true);
    eq(rec.readPendingSnapshots('p_pq'), [legacy, gen2], '旧对象格式按一代包装后追加到队尾');
    eq(rec.appendPendingSnapshot('p_pq', gen3), true);
    eq(rec.readPendingSnapshots('p_pq').map(x => x.canvas.x), [1, 5, 9], '从旧到新');
    eq(rec.peekPendingSnapshot('p_pq').canvas.x, 1);
    eq(rec.removePendingSnapshotHead('p_pq'), true);
    eq(rec.readPendingSnapshots('p_pq').map(x => x.canvas.x), [5, 9], '只移除队首');
    eq(rec.removePendingSnapshotHead('p_pq'), true);
    eq(rec.removePendingSnapshotHead('p_pq'), true);
    eq(rec.readPendingSnapshots('p_pq'), []);
    eq(storage.getItem(pendKey), null, '移除最后一代后删除队列键');
    eq(rec.removePendingSnapshotHead('p_pq'), false);
    eq(rec.peekPendingSnapshot('p_pq'), null);
    storage.setItem(pendKey, '{broken');
    eq(rec.readPendingSnapshots('p_pq'), []);
    eq(storage.getItem(pendKey), null, '损坏 JSON 清理为空队列');
    const big = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: 'T0', blob: 'x'.repeat(1024 * 1024 + 10), savedAt: clock };
    eq(rec.appendPendingSnapshot('p_pq', big), false, '超配额拒绝追加');
    eq(warns, 1, '超限只提示一次');
    eq(rec.readPendingSnapshots('p_pq'), []);
    rec.writeSnapshot('p_pq', { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: 'T0', unsavedLinks: [], manualLinks: [] });
    eq(rec.appendPendingSnapshot('p_pq', gen2), true);
    must(rec.usageBytes('p_pq') > JSON.stringify(gen2).length, 'usageBytes 应含待处理队列键');
    rec.clearAllForPaper('p_pq');
    eq(rec.readSnapshot('p_pq'), null);
    eq(rec.readPendingSnapshots('p_pq'), [], 'clearAllForPaper 同时清当前会话快照与待处理队列');
    const badStorage = { getItem() { throw new Error('quota'); }, setItem() { throw new Error('quota'); }, removeItem() {}, key() { return null; }, length: 0 };
    const deg = createLocalRecovery({ storage: badStorage, now: () => clock });
    eq(deg.readPendingSnapshots('p_bad'), []);
    eq(deg.isDegraded(), true);
    eq(deg.appendPendingSnapshot('p_bad', legacy), false);
    eq(deg.removePendingSnapshotHead('p_bad'), false);
  });

  await ta('T-81 布局损坏时从侧栏直达笔记不改写待处理快照队列（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_side';
    const pendKey = 'lxp.plr.recover.pending.p_side';
    const storage = makeLocalStorage();
    const oldGen = {
      canvas: { x: 1, y: 2, zoom: 1.1 },
      notes: { pn_old: { x: 4, y: 4, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_old',
      unsavedLinks: [{
        kind: 'create', ref: 'tmp_old',
        request: { from: 'pn_a', to: 'pn_b', type: 'supports', label: '旧一代' },
        before: null, attempts: 0, state: 'queued', waitsFor: null,
      }],
      manualLinks: [], savedAt: Date.now() - 2000,
    };
    const residual = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_side: { x: 3, y: 3, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_res',
      unsavedLinks: [{
        kind: 'create', ref: 'tmp_res',
        request: { from: 'pn_b', to: 'pn_a', type: 'refutes', label: '残留' },
        before: null, attempts: 0, state: 'queued', waitsFor: null,
      }],
      manualLinks: [], savedAt: Date.now() - 1000,
    };
    storage.setItem(pendKey, JSON.stringify([oldGen]));
    storage.setItem(key, JSON.stringify(residual));
    const expectedAfterOpen = JSON.stringify([oldGen, residual]);
    const paper = makePaper('p_side', 'Sidebar corrupt');
    const n1 = makeSummaryNote('p_side', 'pn_a', 'a');
    const n2 = makeSummaryNote('p_side', 'pn_b', 'b');
    const layout = {
      schema: 'paper-layout/1', paper: 'p_side', canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: false },
        pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
      },
      updatedAt: 'T_def',
    };
    const fetchStub = function (url, init) {
      url = String(url); init = init || {};
      const method = String(init.method || 'GET').toUpperCase();
      if (url === '/api/paper-library/papers/p_side' && method === 'GET')
        return Promise.resolve(mkRes({
          paper, notes: [n1, n2], layout, layoutCorrupt: true,
          links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
        }));
      if (url === '/api/paper-library/papers/p_side/links' && method === 'GET')
        return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
      if (url === '/api/paper-library/papers/p_side/layout' && method === 'PUT')
        return Promise.resolve(mkRes({ error: 'layout.json 已损坏；不覆盖原文件', code: 'layout_corrupt' }, 422));
      return Promise.resolve(mkRes({ error: 'not found' }, 404));
    };
    await withFakeBrowser(async (b) => {
      globalThis.fetch = fetchStub;
      const mod = await import('../src/paper-library.js?links-ui-t81-sidebar1=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_side', 'Sidebar corrupt', 'pn_a');
      must(el.querySelector('#plrStickyLayer')._children.some(c => c.dataset.note === 'pn_a'),
        'focusNoteId 应命中真实笔记 pn_a 并走 ensureNoteLayout/scheduleLayoutSave 的侧栏直达路径');
      const notices = el.querySelector('#plrNotices');
      must(/布局文件 layout.json 已损坏/.test(notices.innerHTML), '缺布局损坏横幅');
      must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺待处理恢复横幅');
      must(/队列里还有 1 代待处理/.test(notices.innerHTML), '两代并存应提示还有一代：' + notices.innerHTML);
      eq(storage.getItem(key), null, '打开后残留挪进待处理队列并删本会话键');
      eq(storage.getItem(pendKey), expectedAfterOpen, '打开只把残留整份追加到队尾，不改旧一代');
      /* 等过节流窗口：布局损坏期间侧栏直达引起的布局改动不得写恢复快照 */
      await new Promise(r => setTimeout(r, 1150));
      await drain(6);
      eq(storage.getItem(key), null, '布局损坏期间不因侧栏直达的布局改动写本会话快照');
      eq(storage.getItem(pendKey), expectedAfterOpen, '节流窗口后待处理队列内容一字不变');
      await mod.closeReader();
      await drain(8);
      eq(storage.getItem(key), null, '关闭后本会话快照仍为空');
      eq(storage.getItem(pendKey), expectedAfterOpen, '关闭后待处理队列内容一字不变');
      /* 重开点丢弃：只移除队首；剩下的一代（原残留）内容与原始一字不变 */
      globalThis.fetch = fetchStub;
      const mod2 = await import('../src/paper-library.js?links-ui-t81-sidebar2=' + Date.now());
      const el2 = await openReaderAndWait(b, mod2, 'p_side', 'Sidebar corrupt');
      const notices2 = el2.querySelector('#plrNotices');
      must(/发现未保存的本地恢复/.test(notices2.innerHTML), '重开缺待处理恢复横幅');
      must(/队列里还有 1 代待处理/.test(notices2.innerHTML), '重开仍应提示还有 1 代待处理');
      notices2.querySelector('[data-recovery="discard"]').onclick();
      eq(storage.getItem(pendKey), JSON.stringify([residual]), '丢弃只移除队首，剩余一代原样未变');
      eq(storage.getItem(key), null, '丢弃不动当前会话快照');
      must(/包含 1 条新建、0 条待处理的改与删/.test(notices2.innerHTML), '丢弃后横幅转为提示新一代：' + notices2.innerHTML);
      must(!/队列里还有/.test(notices2.innerHTML), '只剩一代时不再提示还有一代');
      eq(mod2.getSafeState().safe, false);
      await mod2.closeReader();
      await drain(6);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 两代待处理快照：先处理旧的再提示新的；恢复与丢弃只移除队首（DOM 桩）', async () => {
    const pendKey = 'lxp.plr.recover.pending.p_two';
    const key = 'lxp.plr.recover.p_two';
    const storage = makeLocalStorage();
    const genOld = {
      canvas: { x: 11, y: 12, zoom: 1.2 },
      notes: { pn_a: { x: 5, y: 5, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_old',
      unsavedLinks: [
        {
          kind: 'create', ref: 'tmp_old',
          request: { from: 'pn_a', to: 'pn_b', type: 'refutes', label: '旧新建' },
          before: null, attempts: 0, state: 'queued', waitsFor: null,
        },
        {
          kind: 'update', ref: 'l_u', request: { label: '旧改' },
          before: { type: 'supports', label: 'old' }, attempts: 1, state: 'uncertain', waitsFor: null,
        },
      ],
      manualLinks: [], savedAt: 1700000001000,
    };
    const genNew = {
      canvas: { x: 21, y: 22, zoom: 1.3 },
      notes: { pn_a: { x: 6, y: 6, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_new',
      unsavedLinks: [{
        kind: 'create', ref: 'tmp_new',
        request: { from: 'pn_b', to: 'pn_a', type: 'cites', label: '新新建' },
        before: null, attempts: 0, state: 'queued', waitsFor: null,
      }],
      manualLinks: [
        { kind: 'delete', ref: 'l_d', request: null, before: { type: 'cites', label: 'del' }, link: null },
      ],
      savedAt: 1700000002000,
    };
    storage.setItem(pendKey, JSON.stringify([genOld, genNew]));
    const paper = makePaper('p_two', 'Two generations');
    const n1 = makeSummaryNote('p_two', 'pn_a', 'a');
    const n2 = makeSummaryNote('p_two', 'pn_b', 'b');
    const layout = {
      schema: 'paper-layout/1', paper: 'p_two', canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
        pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
      },
      updatedAt: 'T_srv',
    };
    const serverLinks = [
      { id: 'l_u', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'old', createdAt: 'C1', updatedAt: 'L1' },
      { id: 'l_d', from: 'pn_b', to: 'pn_a', type: 'cites', label: 'del', createdAt: 'C2', updatedAt: 'L2' },
    ];
    const posts = []; const patches = []; const deletes = []; const puts = [];
    await withFakeBrowser(async (b) => {
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_two' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout, layoutCorrupt: false,
            links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_two/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T1', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/p_two/links' && method === 'POST') {
          const body = JSON.parse(init.body);
          posts.push(body);
          const l = { id: 'l_new_' + posts.length, from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L3' };
          return Promise.resolve(mkRes({ link: { ...l }, updatedAt: 'T2' }, 201));
        }
        if (url.indexOf('/api/paper-library/links/') === 0 && method === 'PATCH') {
          patches.push(JSON.parse(init.body));
          return Promise.resolve(mkRes({ error: '不应 PATCH' }, 500));
        }
        if (url.indexOf('/api/paper-library/links/') === 0 && method === 'DELETE') {
          deletes.push(JSON.parse(init.body));
          return Promise.resolve(mkRes({ error: '不应 DELETE' }, 500));
        }
        if (url === '/api/paper-library/papers/p_two/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T_ok' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-two1=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_two', 'Two generations');
      const notices = el.querySelector('#plrNotices');
      must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺两代恢复提示');
      must(/data-pending-count="2"/.test(notices.innerHTML), '横幅应标明待处理共有两代');
      must(/包含 1 条新建、1 条待处理的改与删/.test(notices.innerHTML), '横幅先显示队首(旧)的条数：' + notices.innerHTML);
      must(/队列里还有 1 代待处理/.test(notices.innerHTML), '应提示还有一代待处理');
      eq(storage.getItem(pendKey), JSON.stringify([genOld, genNew]), '打开不改写两代内容');
      /* 恢复队首（旧）：应用旧布局/旧新建；旧改并入本会话清单；只移除队首 */
      notices.querySelector('[data-recovery="restore"]').onclick();
      must(await waitForCond(() => posts.length === 1 && puts.length === 1, 2000),
        '恢复未重放旧新建或保存旧布局：posts=' + JSON.stringify(posts) + ' puts=' + puts.length);
      eq(posts[0], { from: 'pn_a', to: 'pn_b', type: 'refutes', label: '旧新建' });
      eq(puts[0].canvas, { x: 11, y: 12, zoom: 1.2 }, '应用旧一代布局');
      eq(puts[0].notes.pn_a.x, 5);
      eq(puts[0].baseUpdatedAt, 'T_srv', '恢复保存以当前服务端版本为基准');
      eq(storage.getItem(pendKey), JSON.stringify([genNew]), '恢复只移除队首，新一代原样保留');
      must(await waitForCond(() => /修改连线 l_u/.test(notices.innerHTML) && !/删除连线 l_d/.test(notices.innerHTML), 1200),
        '恢复旧一代后本会话清单只含旧改，不应提前并入新一代清单：' + notices.innerHTML);
      must(/发现未保存的本地恢复/.test(notices.innerHTML), '队列还有新一代应继续提示');
      must(/队列里还有/.test(notices.innerHTML) === false, '只剩一代时不再提示还有一代');
      const rawCurrent = storage.getItem(key);
      must(!!rawCurrent, '恢复后清单未清前本会话快照应存在');
      const currentSnap = JSON.parse(rawCurrent);
      eq(currentSnap.manualLinks.map(x => x.ref), ['l_u']);
      /* 丢弃新一代队首：只移除队首；当前布局、队列、清单都不动 */
      notices.querySelector('[data-recovery="discard"]').onclick();
      await drain(4);
      eq(storage.getItem(pendKey), null, '丢弃移除最后一代后队列键删除');
      must(!/发现未保存的本地恢复/.test(notices.innerHTML), '待处理队列空后恢复横幅消失');
      must(/修改连线 l_u/.test(notices.innerHTML), '丢弃不得清当前会话清单');
      const rawAfterDiscard = storage.getItem(key);
      must(!!rawAfterDiscard, '丢弃不得清当前会话快照');
      const afterDiscard = JSON.parse(rawAfterDiscard);
      eq(afterDiscard.manualLinks.map(x => x.ref), ['l_u'], '当前会话清单不动');
      eq(afterDiscard.canvas, { x: 11, y: 12, zoom: 1.2 }, '当前会话布局不动');
      eq(puts.length, 1, '丢弃不应再次保存或还原布局');
      eq(patches.length, 0, '待存改不自动重放');
      eq(deletes.length, 0, '新一代待存删未重放，且丢弃不动当前队列');
      eq(posts.length, 1, '丢弃不应重放新一代新建');
      eq(mod.getSafeState().safe, false);
      await mod.closeReader();
      await drain(6);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 待处理快照迁移配额：替换本会话键时不双算，大快照可迁移且后续写入不丢', async () => {
    const storage = makeLocalStorage();
    const warns = [];
    const rec = createLocalRecovery({ storage, onWarn: (m) => warns.push(m) });
    const pid = 'p_bigm';
    const pad = 'x'.repeat(600 * 1024);
    const leftover = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true, pad } },
      baseUpdatedAt: 'T0', unsavedLinks: [], manualLinks: [],
    };
    eq(rec.writeSnapshot(pid, leftover), true, '合法大快照（约 600KB < 1MB）先写入本会话键');
    eq(rec.appendPendingSnapshot(pid, rec.readSnapshot(pid)), true,
      '迁入待处理队列不得把将被删除的本会话键重复计入配额');
    eq(rec.readPendingSnapshots(pid).length, 1);
    eq(rec.readPendingSnapshots(pid)[0].notes.pn_1.pad.length, pad.length);
    eq(warns, [], '迁移成功不应触发超限提示');
    eq(rec.writeSnapshot(pid, { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1', unsavedLinks: [], manualLinks: [] }), true,
      '迁移后本会话小写入仍可成功（总占用=待处理队列+新本会话快照）');
    eq(storage.getItem(rec.snapshotKey(pid)).length < 1000, true);
    eq(rec.readPendingSnapshots(pid)[0].notes.pn_1.pad.length, pad.length, '旧快照仍在待处理队列中未丢');
    /* 已有旧一代 + 残留一代最终合计 < 1MB，但迁移瞬时双算会超限：也应成功 */
    const storage2 = makeLocalStorage();
    const rec2 = createLocalRecovery({ storage: storage2 });
    const pid2 = 'p_twoq';
    const oldGen = { canvas: { x: 1, y: 1, zoom: 1 }, notes: {}, baseUpdatedAt: 'T0', unsavedLinks: [], manualLinks: [], pad: 'y'.repeat(300 * 1024) };
    const residual = { canvas: { x: 2, y: 2, zoom: 1 }, notes: {}, baseUpdatedAt: 'T0', unsavedLinks: [], manualLinks: [], pad: 'z'.repeat(380 * 1024) };
    storage2.setItem(rec2.pendingSnapshotKey(pid2), JSON.stringify([oldGen]));
    eq(rec2.writeSnapshot(pid2, residual), true);
    eq(rec2.appendPendingSnapshot(pid2, rec2.readSnapshot(pid2)), true);
    eq(rec2.readPendingSnapshots(pid2).length, 2, '旧一代 + 残留一代都在待处理队列');
  });

  await ta('T-81 大快照打开阅读器迁移到待处理队列并提示（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_bigu';
    const pendKey = 'lxp.plr.recover.pending.p_bigu';
    const storage = makeLocalStorage();
    const notes = {};
    for (let i = 0; i < 7000; i++) notes['pn_' + i] = { x: 1, y: 1, w: 6, h: 5, z: 1, open: true };
    const manual = [];
    for (let i = 0; i < 700; i++) manual.push({ kind: 'update', ref: 'l_' + i, request: { label: 'L' + i }, before: { type: 'supports', label: 'old' }, link: null });
    const uns = [];
    for (let i = 0; i < 700; i++) uns.push({ kind: 'update', ref: 'l_' + i, request: { label: 'new' + i }, before: { type: 'supports', label: 'old' }, attempts: 4, state: 'paused', waitsFor: null });
    const leftover = { canvas: { x: 7, y: 8, zoom: 1.5 }, notes, baseUpdatedAt: 'T0', unsavedLinks: uns, manualLinks: manual, savedAt: Date.now() };
    const raw = JSON.stringify(leftover);
    must(raw.length < 1024 * 1024 && raw.length > 512 * 1024, '夹具应约半额以上但未超 1MB：' + raw.length);
    storage.setItem(key, raw);
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_bigu', 'Big leftover');
      const n1 = makeSummaryNote('p_bigu', 'pn_a', 'a');
      const n2 = makeSummaryNote('p_bigu', 'pn_b', 'b');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_bigu', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: 'T_srv',
      };
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_bigu' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_bigu/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/p_bigu/layout' && method === 'PUT')
          return Promise.resolve(mkRes({ layout: { ...layout, updatedAt: 'T9' } }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-bigmig=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_bigu', 'Big leftover');
      eq(storage.getItem(key), null, '打开后大残留快照应迁出本会话键');
      const pendingRaw = storage.getItem(pendKey);
      must(!!pendingRaw, '大残留快照应成功进入待处理队列');
      const pending = JSON.parse(pendingRaw);
      eq(pending.length, 1);
      eq(pending[0].notes.pn_1 && Object.keys(pending[0].notes).length, 7000);
      eq(pending[0].manualLinks.length, 700);
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '迁移成功后应有恢复提示');
      must(/包含 0 条新建、1400 条待处理的改与删/.test(el.querySelector('#plrNotices').innerHTML),
        '横幅应显示队首的改删条数：' + el.querySelector('#plrNotices').innerHTML);
      await mod.closeReader();
      await drain(8);
      eq(storage.getItem(key), null, '关闭后大残留快照不应被清掉');
      eq(storage.getItem(pendKey), pendingRaw, '待处理队列保持原样');
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 隔离并重置：旧待处理代与本会话重试用尽新建走完关闭/重置/重开仍在快照并能重放（DOM 桩）', async () => {
    const pid = 'p_r45a';
    const key = 'lxp.plr.recover.' + pid;
    const pendKey = 'lxp.plr.recover.pending.' + pid;
    const storage = makeLocalStorage();
    const oldGen = {
      canvas: { x: 9, y: 9, zoom: 1 }, notes: {}, baseUpdatedAt: 'T_old',
      unsavedLinks: [{
        kind: 'create', ref: 'tmp_old',
        request: { from: 'pn_1', to: 'pn_2', type: 'refutes', label: '旧建' },
        before: null, attempts: 0, state: 'queued', waitsFor: null,
      }],
      manualLinks: [], savedAt: Date.now() - 2000,
    };
    storage.setItem(pendKey, JSON.stringify([oldGen]));
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
const prompts = [];
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper(pid, 'T81 reset flow');
        const n1 = makeSummaryNote(pid, 'pn_1', 'one');
        const n2 = makeSummaryNote(pid, 'pn_2', 'two');
        const baseLayout = {
          schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_srv0',
        };
        let resetDone = false;
        let gets = 0;
        let resets = 0;
        let puts = 0;
        const posts = [];
        const serverLinks = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/' + pid && method === 'GET') {
            gets++;
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout: baseLayout, layoutCorrupt: !resetDone,
              links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: 'T1',
              danglingLinkIds: [], linksCorrupt: false,
            }));
          }
          if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'POST') {
            const body = JSON.parse(init.body);
            posts.push(body);
            if (!resetDone) return Promise.resolve(mkRes({ error: 'down' }, 503));
            const l = { id: 'l_' + body.label, from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L2' };
            serverLinks.push(l);
            return Promise.resolve(mkRes({ link: { ...l }, updatedAt: 'T2' }, 201));
          }
          if (url === '/api/paper-library/papers/' + pid + '/layout/reset' && method === 'POST') {
            resets++;
            resetDone = true;
            return Promise.resolve(mkRes({ layout: baseLayout }));
          }
          if (url === '/api/paper-library/papers/' + pid + '/layout' && method === 'PUT') {
            puts++;
            const body = JSON.parse(init.body);
            return Promise.resolve(mkRes({
              layout: { ...baseLayout, canvas: body.canvas, notes: body.notes, updatedAt: 'T_put' + puts },
            }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-r45a=' + Date.now());
        const el = await openReaderAndWait(b, mod, pid, 'T81 reset flow');
        must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML), '打开应有旧待处理代提示');
        eq(storage.getItem(pendKey), JSON.stringify([oldGen]), '打开不改旧待处理代');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const card1 = el.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_1');
        const port = card1.querySelector('.plr-link-port');
        port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
        b.emitWin('pointerup', { clientX: 260, clientY: 50 });
        const chooser = el._children.find(c => c.className === 'plr-link-chooser');
        must(!!chooser, '拖线后未弹类型选择条');
        chooser._children.find(c => c.className === 'plr-link-label-input').value = '新连';
        chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
        must(await waitForCond(() => {
          const s = JSON.parse(storage.getItem(key) || 'null');
          if (!s) return false;
          const list = s.unsavedLinks || [];
          return posts.length >= 4 && list.length === 1 && list[0].request.label === '新连' && list[0].state === 'paused';
        }, 1500), '点击重置前本会话应有重试用尽的新建：' + storage.getItem(key));
        /* 点布局「隔离并重置」：先关闭收尾（关闭→重置→重开新界面） */
        el.querySelector('#plrNotices').querySelector('[data-notice-reset="layout"]').onclick();
        let el2 = null;
        for (let i = 0; i < 120; i++) {
          await tick();
          const cur = b.dom.body._children.find(c => c.className === 'plr-overlay');
          if (cur && cur !== el && cur.querySelector('#plrTitle').textContent === 'T81 reset flow' && resetDone && gets >= 2) {
            el2 = cur;
            if (cur.querySelector('#plrStickyLayer')._children.length >= 1) break;
          }
        }
        await drain(8);
        must(!!el2, '隔离并重置后应重新打开新阅读器；gets=' + gets + ' resetDone=' + resetDone);
        eq(prompts.length, 1, '应只弹一次重置确认');
        must(/将关闭阅读器/.test(prompts[0]) && /未保存的改动会留在恢复快照里/.test(prompts[0]),
          '确认文案应说明关闭/重置/重开与未保存改动留快照：' + prompts[0]);
        eq(resets, 1, '重置接口应调用一次');
        eq(b.dom.body._children.filter(c => c.className === 'plr-overlay').length, 1, '重开前旧界面已移除');
        const pendingRaw = storage.getItem(pendKey);
        must(!!pendingRaw, '重置重开后旧会话未保存内容应进入待处理队列');
        const pending = JSON.parse(pendingRaw);
        eq(pending.length, 2, '待处理队列应有两代：旧代 + 重置前的当前会话');
        eq(pending[0], oldGen, '旧待处理代内容不变');
        eq(pending[1].unsavedLinks.length, 1, '重试用尽的新建应保留在待处理快照里');
        eq(pending[1].unsavedLinks[0].request.label, '新连');
        eq(pending[1].unsavedLinks[0].state, 'paused');
        eq(storage.getItem(key), null, '打开新会话时本会话残留已挪进待处理队列');
        const notices2 = el2.querySelector('#plrNotices');
        must(/发现未保存的本地恢复/.test(notices2.innerHTML) && /队列里还有 1 代待处理/.test(notices2.innerHTML),
          '重开后应提示两代待处理：' + notices2.innerHTML);
        /* 恢复旧队首：旧建重放 */
        notices2.querySelector('[data-recovery="restore"]').onclick();
        must(await waitForCond(() => posts.length === 5 && puts === 1, 1500), '恢复旧队首后未重放旧建/保存布局');
        eq(posts[4].label, '旧建');
        eq(puts >= 1, true);
        const pendingAfterOld = JSON.parse(storage.getItem(pendKey) || '[]');
        eq(pendingAfterOld.length, 1, '恢复旧队首后只移除队首');
        eq(pendingAfterOld[0].unsavedLinks[0].request.label, '新连');
        eq(pendingAfterOld[0].unsavedLinks[0].state, 'paused');
        must(await waitForCond(() => /包含 1 条新建、0 条待处理的改与删/.test(el2.querySelector('#plrNotices').innerHTML), 1200),
          '恢复旧队首后横幅应提示新的队首(新连)：' + el2.querySelector('#plrNotices').innerHTML);
        /* 恢复新队首：重试用尽的新建被重放成功 */
        el2.querySelector('#plrNotices').querySelector('[data-recovery="restore"]').onclick();
        must(await waitForCond(() => posts.length === 6 && storage.getItem(pendKey) === null, 1800),
          '恢复新队首后新建未重放或队列未清空：posts=' + JSON.stringify(posts.map(x => x.label)));
        eq(posts[5].label, '新连');
        eq(serverLinks.map(l => l.label).sort(), ['新连', '旧建'].sort(), '旧建与新连都重放写入服务端');
        must(!/发现未保存的本地恢复/.test(el2.querySelector('#plrNotices').innerHTML), '两代都处理后恢复提示应消失');
        eq(mod.getSafeState().safe, false);
        await mod.closeReader();
        await drain(6);
      }, {
        localStorage: storage,
        confirm: (msg) => { prompts.push(String(msg || '')); return true; },
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 布局损坏时恢复队首的布局快照不被读完成/关闭清除（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_cr';
    const pendKey = 'lxp.plr.recover.pending.p_cr';
    const storage = makeLocalStorage();
    const gen = {
      canvas: { x: 7, y: 8, zoom: 1.5 },
      notes: { pn_a: { x: 2, y: 2, w: 6, h: 5, z: 1, open: true }, pn_b: { x: 9, y: 2, w: 6, h: 5, z: 2, open: true } },
      baseUpdatedAt: 'T0', unsavedLinks: [], manualLinks: [], savedAt: Date.now(),
    };
    storage.setItem(pendKey, JSON.stringify([gen]));
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_cr', 'Corrupt restore read');
      const n1 = makeSummaryNote('p_cr', 'pn_a', 'a');
      const n2 = makeSummaryNote('p_cr', 'pn_b', 'b');
      const defaultLayout = {
        schema: 'paper-layout/1', paper: 'p_cr', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: 'T_def',
      };
      let getLinksGate = deferred();
      let getLinksCalled = 0;
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_cr' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout: defaultLayout, layoutCorrupt: true,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_cr/links' && method === 'GET') {
          getLinksCalled++;
          if (getLinksCalled === 1) return getLinksGate.promise;
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        }
        if (url === '/api/paper-library/papers/p_cr/layout' && method === 'PUT')
          return Promise.resolve(mkRes({ error: 'layout.json 已损坏', code: 'layout_corrupt' }, 422));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-cr=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_cr', 'Corrupt restore read');
      const notices = el.querySelector('#plrNotices');
      must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺恢复提示');
      notices.querySelector('[data-recovery="restore"]').onclick();
      await drain(4);
      eq(storage.getItem(pendKey), null, '恢复后队首已移除');
      const snap = JSON.parse(storage.getItem(key) || 'null');
      must(!!snap, '恢复时写出的本会话快照应存在');
      eq(snap.canvas, { x: 7, y: 8, zoom: 1.5 }, '按队首布局覆盖当前布局');
      eq(snap.baseUpdatedAt, 'T_def', '恢复后本会话快照以当前服务端版本为基准');
      eq(snap.manualLinks, []);
      /* 放行恢复自带的关系读：读完成不得把未保存布局的本会话快照清掉 */
      getLinksGate.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
      await drain(8);
      const afterReadSnap = JSON.parse(storage.getItem(key) || 'null');
      must(!!afterReadSnap, '关系读完成后不得清掉未保存布局的本会话快照');
      eq(afterReadSnap.canvas, { x: 7, y: 8, zoom: 1.5 });
      eq(afterReadSnap.baseUpdatedAt, 'T_def');
      await mod.closeReader();
      await drain(8);
      const afterCloseSnap = JSON.parse(storage.getItem(key) || 'null');
      must(!!afterCloseSnap, '关闭时布局未保存成功（损坏）不得清掉本会话快照');
      eq(afterCloseSnap.canvas, { x: 7, y: 8, zoom: 1.5 });
      eq(afterCloseSnap.baseUpdatedAt, 'T_def');
      eq(mod.getSafeState().safe, false);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 布局保存遇损坏后本地布局快照在关闭时保留（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_cdc';
    const storage = makeLocalStorage();
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_cdc', 'Corrupt dirty close');
      const note = makeSummaryNote('p_cdc', 'pn_lc', 'body');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_cdc', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_lc: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: '2026-12-23T00:00:00.000Z',
      };
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_cdc' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_cdc/layout' && method === 'PUT')
          return Promise.resolve(mkRes({ error: 'layout.json 已损坏；不覆盖原文件', code: 'layout_corrupt' }, 422));
        if (url === '/api/paper-library/papers/p_cdc/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-cdc=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_cdc', 'Corrupt dirty close');
      const canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
      const wheel = canvasEl._listeners.get('wheel')[0];
      wheel({ deltaX: 0, deltaY: 20, target: canvasEl, preventDefault() {} });
      await new Promise(r => setTimeout(r, 1200));
      await drain(6);
      const before = JSON.parse(storage.getItem(key) || 'null');
      must(!!before, 'PUT 422 layout_corrupt 后本地布局改动应写进本会话快照');
      eq(before.canvas, { x: 0, y: -20, zoom: 1 });
      await mod.closeReader();
      await drain(8);
      const after = JSON.parse(storage.getItem(key) || 'null');
      must(!!after, '关闭时该布局从未保存成功，不得清掉本会话快照');
      eq(after.canvas, { x: 0, y: -20, zoom: 1 });
      eq(after.baseUpdatedAt, '2026-12-23T00:00:00.000Z');
      eq(mod.getSafeState().safe, false);
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-81 布局损坏已知后再次平移不改写恢复快照、关闭仍保留损坏前布局（DOM 桩）', async () => {
    const key = 'lxp.plr.recover.p_postcorrupt';
    const storage = makeLocalStorage();
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_postcorrupt', 'Post corrupt pan');
        const note = makeSummaryNote('p_postcorrupt', 'pn_lc', 'body');
        const layout = {
          schema: 'paper-layout/1', paper: 'p_postcorrupt', canvas: { x: 0, y: 0, zoom: 1 },
          notes: { pn_lc: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
          updatedAt: 'T0',
        };
        let layoutCorrupt = false;
        let puts = 0;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_postcorrupt' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [note], layout, layoutCorrupt,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_postcorrupt/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/p_postcorrupt/layout' && method === 'PUT') {
            puts++;
            layoutCorrupt = true;
            return Promise.resolve(mkRes({ error: 'layout.json 已损坏；不覆盖原文件', code: 'layout_corrupt' }, 422));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-postcorrupt=' + Date.now());
        const el = await openReaderAndWait(b, mod, 'p_postcorrupt', 'Post corrupt pan');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const wheel = canvasEl._listeners.get('wheel')[0];
        wheel({ deltaX: 0, deltaY: 20, target: canvasEl, preventDefault() {} });
        must(await waitForCond(() => puts >= 1 && /布局文件 layout.json 已损坏/.test(el.querySelector('#plrNotices').innerHTML), 1200),
          '第一次平移应触发 PUT 422 layout_corrupt 并显示损坏横幅');
        await drain(8);
        const s1 = JSON.parse(storage.getItem(key) || 'null');
        must(!!s1, '第一次平移后快照应已写出');
        eq(s1.canvas, { x: 0, y: -20, zoom: 1 });
        /* 损坏已知后再次平移：内存画布变了，但恢复快照用的布局视图已冻结，不得写新平移；关闭时也不得写入 */
        wheel({ deltaX: 0, deltaY: 20, target: canvasEl, preventDefault() {} });
        await drain(8);
        eq(puts, 1, '布局损坏后不得再发 PUT');
        const s2 = JSON.parse(storage.getItem(key) || 'null');
        eq(s2.canvas, { x: 0, y: -20, zoom: 1 }, '损坏已知后再次平移不得改写本会话快照');
        await mod.closeReader();
        await drain(8);
        const s3 = JSON.parse(storage.getItem(key) || 'null');
        must(!!s3, '关闭时该未保存布局仍未被成功保存，快照应保留');
        eq(s3.canvas, { x: 0, y: -20, zoom: 1 }, '关闭时不得把损坏期间第二次平移写进恢复快照');
        eq(s3.baseUpdatedAt, 'T0');
        eq(mod.getSafeState().safe, false);
      }, { localStorage: storage, confirm: () => true });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 关闭阅读器后旧界面残留回调不产生请求、不写快照、待处理队列不变（DOM 桩）', async () => {
    const pid = 'p_oldcb';
    const key = 'lxp.plr.recover.' + pid;
    const pendKey = 'lxp.plr.recover.pending.' + pid;
    const storage = makeLocalStorage();
    const gen = {
      canvas: { x: 7, y: 8, zoom: 1.5 }, notes: {}, baseUpdatedAt: 'T_old',
      unsavedLinks: [{
        kind: 'create', ref: 'tmp_old',
        request: { from: 'pn_a', to: 'pn_b', type: 'supports', label: '旧建' },
        before: null, attempts: 0, state: 'queued', waitsFor: null,
      }],
      manualLinks: [], savedAt: Date.now() - 1000,
    };
    storage.setItem(pendKey, JSON.stringify([gen]));
const prompts = [];
    await withFakeBrowser(async (b) => {
      const paper = makePaper(pid, 'Old callbacks');
      const n1 = makeSummaryNote(pid, 'pn_a', 'a');
      const n2 = makeSummaryNote(pid, 'pn_b', 'b');
      const layout = {
        schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: 'T_srv',
      };
      let layoutCorrupt = true;
      const calls = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        calls.push(method + ' ' + url);
        if (url === '/api/paper-library/papers/' + pid && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout, layoutCorrupt: !!layoutCorrupt,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'POST') {
          const body = JSON.parse(init.body);
          return Promise.resolve(mkRes({
            link: { id: 'l_new', from: body.from, to: body.to, type: body.type, label: body.label, createdAt: 'C', updatedAt: 'L2' },
            updatedAt: 'T2',
          }, 201));
        }
        if (url === '/api/paper-library/papers/' + pid + '/layout/reset' && method === 'POST') {
          layoutCorrupt = false;
          return Promise.resolve(mkRes({ layout }));
        }
        if (url === '/api/paper-library/papers/' + pid + '/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T2' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-oldcb=' + Date.now());
      const el = await openReaderAndWait(b, mod, pid, 'Old callbacks');
      const notices = el.querySelector('#plrNotices');
      must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺待处理恢复提示');
      must(/布局文件 layout\.json 已损坏/.test(notices.innerHTML), '缺布局损坏横幅');
      const oldRestore = notices.querySelector('[data-recovery="restore"]');
      const oldDiscard = notices.querySelector('[data-recovery="discard"]');
      const oldReset = notices.querySelector('[data-notice-reset="layout"]');
      const oldSave = el.querySelector('#plrSaveLayout');
      must(typeof oldRestore.onclick === 'function' && typeof oldDiscard.onclick === 'function' &&
        typeof oldReset.onclick === 'function' && typeof oldSave.onclick === 'function',
        '旧界面按钮 handler 未捕获');
      await mod.closeReader();
      await drain(8);
      /* 关闭后（无阅读器）触发旧界面残留回调：不请求、不写快照、不动待处理队列 */
      const callsAfterClose = calls.length;
      const keyAfterClose = storage.getItem(key);
      const pendAfterClose = storage.getItem(pendKey);
      oldRestore.onclick({ preventDefault() {} });
      oldDiscard.onclick({ preventDefault() {} });
      oldReset.onclick({ preventDefault() {} });
      oldSave.onclick({ preventDefault() {} });
      await drain(8);
      eq(calls.length, callsAfterClose, '关闭后旧回调不得产生任何请求：' + JSON.stringify(calls.slice(callsAfterClose)));
      eq(storage.getItem(key), keyAfterClose, '关闭后旧回调不得写本会话快照');
      eq(storage.getItem(pendKey), pendAfterClose, '关闭后旧回调不得改待处理队列');
      eq(prompts.length, 0, '关闭后旧重置回调不得弹确认');
      /* 重新打开同一篇（新会话）后，再触发旧界面回调也必须 no-op（不能动新会话/新横幅） */
      layoutCorrupt = false;
      mod.openReader(pid);
      let el2 = null;
      for (let i = 0; i < 60 && !el2; i++) {
        await tick();
        const cur = b.dom.body._children.find(c => c.className === 'plr-overlay');
        if (cur && cur !== el && cur.querySelector('#plrTitle').textContent === 'Old callbacks') el2 = cur;
      }
      await drain(8);
      must(!!el2, '重开阅读器未加载');
      must(/发现未保存的本地恢复/.test(el2.querySelector('#plrNotices').innerHTML), '重开仍应有待处理恢复提示');
      const callsAfterReopen = calls.length;
      const keyAfterReopen = storage.getItem(key);
      const pendAfterReopen = storage.getItem(pendKey);
      must(!!pendAfterReopen && JSON.parse(pendAfterReopen).length === 1, '待处理队列应仍有 1 代');
      oldRestore.onclick({ preventDefault() {} });
      oldDiscard.onclick({ preventDefault() {} });
      oldReset.onclick({ preventDefault() {} });
      oldSave.onclick({ preventDefault() {} });
      await drain(10);
      eq(calls.length, callsAfterReopen, '新会话打开后旧回调仍不得产生任何请求：' +
        JSON.stringify(calls.slice(callsAfterReopen)));
      eq(storage.getItem(key), keyAfterReopen, '旧回调不得写新会话快照');
      eq(storage.getItem(pendKey), pendAfterReopen, '旧回调不得改待处理队列');
      eq(prompts.filter(p => /隔离区/.test(p)).length, 0, '旧重置回调不得在新会话弹重置确认');
      must(/发现未保存的本地恢复/.test(el2.querySelector('#plrNotices').innerHTML), '旧丢弃/恢复回调不得清掉新会话横幅');
      eq(mod.getSafeState().safe, false);
      await mod.closeReader();
      await drain(6);
    }, {
      localStorage: storage,
      confirm: (msg) => { prompts.push(String(msg || '')); return true; },
    });
  });

  await ta('T-81 布局保存在途时隔离并重置：关闭等在途落定，重开恢复布局成功不撞 409（DOM 桩）', async () => {
    const pid = 'p_inflight';
    const key = 'lxp.plr.recover.' + pid;
    const pendKey = 'lxp.plr.recover.pending.' + pid;
    const storage = makeLocalStorage();
    const genOld = {
      canvas: { x: 9, y: 9, zoom: 1 },
      notes: {
        pn_a: { x: 4, y: 4, w: 6, h: 5, z: 1, open: true },
        pn_b: { x: 5, y: 5, w: 6, h: 5, z: 2, open: true },
      },
      baseUpdatedAt: 'T_old', unsavedLinks: [], manualLinks: [], savedAt: Date.now() - 1000,
    };
    storage.setItem(pendKey, JSON.stringify([genOld]));
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper(pid, 'Inflight layout reset');
        const n1 = makeSummaryNote(pid, 'pn_a', 'a');
        const n2 = makeSummaryNote(pid, 'pn_b', 'b');
        let serverLayout = {
          schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_srv',
        };
        let linksCorrupt = true;
        let gets = 0;
        let resets = 0;
        let layoutSeq = 0;
        let conflicts = 0;
        const puts = [];
        const firstPutGate = deferred();
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/' + pid && method === 'GET') {
            gets++;
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout: JSON.parse(JSON.stringify(serverLayout)), layoutCorrupt: false,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt,
            }));
          }
          if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/' + pid + '/links/reset' && method === 'POST') {
            resets++;
            linksCorrupt = false;
            return Promise.resolve(mkRes({ links: [], updatedAt: '1970-01-01T00:00:00.000Z' }));
          }
          if (url === '/api/paper-library/papers/' + pid + '/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            puts.push({ base: body.baseUpdatedAt, canvas: JSON.parse(JSON.stringify(body.canvas)), notes: JSON.parse(JSON.stringify(body.notes)) });
            const isFirst = puts.length === 1;
            if (body.baseUpdatedAt !== serverLayout.updatedAt) {
              conflicts++;
              return Promise.resolve(mkRes({
                error: '布局已被其他窗口修改', code: 'updated_at_mismatch',
                serverVersion: { updatedAt: serverLayout.updatedAt },
              }, 409));
            }
            const apply = () => {
              layoutSeq++;
              serverLayout = {
                ...serverLayout, canvas: JSON.parse(JSON.stringify(body.canvas)),
                notes: JSON.parse(JSON.stringify(body.notes)), updatedAt: 'T_new' + layoutSeq,
              };
              return mkRes({ layout: JSON.parse(JSON.stringify(serverLayout)) });
            };
            if (isFirst) return firstPutGate.promise.then(apply);
            return Promise.resolve(apply());
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-inflight=' + Date.now());
        const el = await openReaderAndWait(b, mod, pid, 'Inflight layout reset');
        const notices = el.querySelector('#plrNotices');
        must(/links\.json 已损坏/.test(notices.innerHTML), '缺关系损坏横幅');
        must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺待处理恢复横幅');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const wheel = canvasEl._listeners.get('wheel')[0];
        wheel({ deltaX: 0, deltaY: 20, target: canvasEl, preventDefault() {} });
        must(await waitForCond(() => puts.length === 1, 1000), '布局保存 PUT 未在途发起');
        /* 在途保存尚未返回时点「隔离并重置」：关闭流程必须先等在途保存落定，再调重置接口 */
        el.querySelector('#plrNotices').querySelector('[data-notice-reset="links"]').onclick();
        await drain(8);
        eq(resets, 0, '在途布局保存未落定前不得调重置接口');
        eq(puts.length, 1, '在途保存未返回前不得发第二次 PUT');
        eq(b.dom.body._children.some(c => c.className === 'plr-overlay'), false, '确认后旧界面应立即移除');
        firstPutGate.resolve();
        let el2 = null;
        for (let i = 0; i < 150; i++) {
          await tick();
          const cur = b.dom.body._children.find(c => c.className === 'plr-overlay');
          if (cur && cur !== el && cur.querySelector('#plrTitle').textContent === 'Inflight layout reset' &&
              resets === 1 && gets >= 2) {
            el2 = cur;
            if (cur.querySelector('#plrNotices').innerHTML) break;
          }
        }
        await drain(10);
        must(!!el2, '重置重开后新阅读器未加载；resets=' + resets + ' gets=' + gets + ' puts=' + puts.length);
        eq(resets, 1, '重置接口应调用一次');
        eq(conflicts, 0, '在途保存与关闭冲刷都不应 409');
        eq(puts.length, 2, '在途保存 + 关闭布局冲刷各一次 PUT');
        eq(puts[0].base, 'T_srv');
        eq(puts[1].base, 'T_new1', '关闭布局冲刷应以在途保存落定后的新版本为基准');
        eq(serverLayout.updatedAt, 'T_new2');
        eq(storage.getItem(pendKey), JSON.stringify([genOld]), '重置前后待处理队列旧代不变');
        eq(storage.getItem(key), null, '关闭冲刷成功后本会话快照为空');
        const notices2 = el2.querySelector('#plrNotices');
        must(/发现未保存的本地恢复/.test(notices2.innerHTML), '重开应保留待处理恢复提示');
        must(!/links\.json 已损坏/.test(notices2.innerHTML), '关系重置后损坏横幅应消失');
        /* 重开后点恢复：布局以当前服务端版本(T_new2)为基准保存，成功且不撞 409 */
        notices2.querySelector('[data-recovery="restore"]').onclick();
        must(await waitForCond(() => puts.length === 3 && serverLayout.canvas.x === 9, 2000),
          '恢复后布局保存未成功：puts=' + JSON.stringify(puts.map(p => p.base)) + ' conflicts=' + conflicts);
        eq(puts[2].base, 'T_new2', '恢复保存布局应以当前服务端版本为基准，不沿用快照 T_old');
        eq(conflicts, 0, '恢复布局不得撞 409');
        eq(serverLayout.canvas, { x: 9, y: 9, zoom: 1 });
        eq(serverLayout.notes.pn_a.x, 4);
        eq(storage.getItem(pendKey), null, '恢复队首后队列空');
        must(!/发现未保存的本地恢复/.test(el2.querySelector('#plrNotices').innerHTML), '恢复后提示消失');
        must(!toastTexts(b).some(t => /布局已被其他窗口修改|布局冲突/.test(t)), '不应提示布局冲突：' + JSON.stringify(toastTexts(b)));
        eq(mod.getSafeState().safe, false);
        await mod.closeReader();
        await drain(6);
      }, { localStorage: storage, confirm: () => true });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 隔离并重置失败：界面保持关闭并提示、未保存快照保留（DOM 桩）', async () => {
    const pid = 'p_rfail';
    const key = 'lxp.plr.recover.' + pid;
    const pendKey = 'lxp.plr.recover.pending.' + pid;
    const storage = makeLocalStorage();
    const oldGen = {
      canvas: { x: 2, y: 3, zoom: 1 }, notes: {}, baseUpdatedAt: 'T_old',
      unsavedLinks: [], manualLinks: [], savedAt: Date.now() - 1000,
    };
    storage.setItem(pendKey, JSON.stringify([oldGen]));
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
const prompts = [];
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper(pid, 'Reset fail closed');
        const n1 = makeSummaryNote(pid, 'pn_a', 'a');
        const n2 = makeSummaryNote(pid, 'pn_b', 'b');
        const layout = {
          schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_def',
        };
        let resetCalls = 0;
        let postAttempts = 0;
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/' + pid && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout, layoutCorrupt: true,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'POST') {
            postAttempts++;
            return Promise.resolve(mkRes({ error: 'down' }, 503));
          }
          if (url === '/api/paper-library/papers/' + pid + '/layout/reset' && method === 'POST') {
            resetCalls++;
            return Promise.resolve(mkRes({ error: 'server down' }, 503));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-rfail=' + Date.now());
        const el = await openReaderAndWait(b, mod, pid, 'Reset fail closed');
        const canvasEl = el.querySelector('#plrCanvas');
        canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const card1 = el.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_a');
        const port = card1.querySelector('.plr-link-port');
        port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
        b.emitWin('pointerup', { clientX: 260, clientY: 50 });
        const chooser = el._children.find(c => c.className === 'plr-link-chooser');
        must(!!chooser, '拖线后未弹类型选择条');
        chooser._children.find(c => c.className === 'plr-link-label-input').value = '失败前';
        chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
        must(await waitForCond(() => {
          const s = JSON.parse(storage.getItem(key) || 'null');
          return postAttempts >= 4 && s && (s.unsavedLinks || []).length === 1 &&
            s.unsavedLinks[0].state === 'paused' && s.unsavedLinks[0].request.label === '失败前';
        }, 1500), '重置前应有 paused 未保存连线快照');
        el.querySelector('#plrNotices').querySelector('[data-notice-reset="layout"]').onclick();
        must(await waitForCond(() => resetCalls === 1 && toastTexts(b).some(t => /重置失败/.test(t)), 1800),
          '重置失败后未提示：resetCalls=' + resetCalls + ' toasts=' + JSON.stringify(toastTexts(b)));
        await drain(8);
        eq(b.dom.body._children.some(c => c.className === 'plr-overlay'), false, '重置失败后界面应保持关闭');
        must(prompts.some(p => /将关闭阅读器/.test(p) && /未保存的改动会留在恢复快照里/.test(p)), '缺关闭/重置确认文案');
        const sess = JSON.parse(storage.getItem(key) || 'null');
        must(!!sess, '重置失败后关闭流程写出的本会话快照应保留');
        eq(sess.unsavedLinks.length, 1);
        eq(sess.unsavedLinks[0].request.label, '失败前');
        eq(sess.unsavedLinks[0].state, 'paused');
        eq(storage.getItem(pendKey), JSON.stringify([oldGen]), '待处理队列旧代不变');
        eq(mod.getSafeState().safe, false, '重置接口失败不应进 safe');
      }, {
        localStorage: storage,
        confirm: (msg) => { prompts.push(String(msg || '')); return true; },
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 关闭并重开后旧缩放/滚轮/展开/新增/拖拽/笔记保存回调均不改新会话也不发请求（DOM 桩）', async () => {
    const pid = 'p_oldcb2';
    const key = 'lxp.plr.recover.' + pid;
    const storage = makeLocalStorage();
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = function (fn, ms, ...args) {
      if (ms === 500 || ms === 1000 || ms === 2000) return realSetTimeout(fn, 0, ...args);
      return realSetTimeout(fn, ms, ...args);
    };
    const prompts = [];
    try {
      await withFakeBrowser(async (b) => {
        const paper = makePaper(pid, 'Old handlers');
        const n1 = makeSummaryNote(pid, 'pn_a', 'a');
        const n2 = makeSummaryNote(pid, 'pn_b', 'b');
        const layout = {
          schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 },
          notes: {
            pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
            pn_b: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
          },
          updatedAt: 'T_srv',
        };
        let layoutCorrupt = true;
        const calls = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          calls.push(method + ' ' + url);
          if (url === '/api/paper-library/papers/' + pid && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [n1, n2], layout, layoutCorrupt: !!layoutCorrupt,
              links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'GET')
            return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
          if (url === '/api/paper-library/papers/' + pid + '/layout' && method === 'PUT') {
            const body = JSON.parse(init.body);
            return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T_new' } }));
          }
          if (url === '/api/paper-library/papers/' + pid + '/notes' && method === 'POST')
            return Promise.resolve(mkRes({ note: makeSummaryNote(pid, 'pn_old_new', 'old save') }, 201));
          if (url.indexOf('/api/paper-library/notes/') === 0 && method === 'DELETE')
            return Promise.resolve(mkRes({ deleted: true }));
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-oldcb2=' + Date.now());
        const el = await openReaderAndWait(b, mod, pid, 'Old handlers');
        const oldZoomOut = el.querySelector('#plrZoomOut');
        const oldZoomPct = el.querySelector('#plrZoomPct');
        const oldZoomIn = el.querySelector('#plrZoomIn');
        const oldZoomFit = el.querySelector('#plrZoomFit');
        const oldZoomReset = el.querySelector('#plrZoomReset');
        const oldExpand = el.querySelector('#plrExpandAll');
        const oldCollapse = el.querySelector('#plrCollapseAll');
        const oldAdd = el.querySelector('#plrAdd');
        const oldSelBtn = el.querySelector('#plrSelBtn');
        const oldGo = el.querySelector('#plrGo');
        const oldPage = el.querySelector('#plrPage');
        const oldArrows = el.querySelector('#plrArrows');
        const oldCanvas = el.querySelector('#plrCanvas');
        oldCanvas.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
        const oldWheel = (oldCanvas._listeners.get('wheel') || [])[0];
        const oldPointerdown = (oldCanvas._listeners.get('pointerdown') || [])[0];
        const oldArrowClick = (oldArrows._listeners.get('click') || [])[0];
        must(typeof oldZoomOut.onclick === 'function' && typeof oldZoomPct.onclick === 'function' &&
          typeof oldZoomIn.onclick === 'function' && typeof oldZoomFit.onclick === 'function' &&
          typeof oldZoomReset.onclick === 'function' && typeof oldExpand.onclick === 'function' &&
          typeof oldCollapse.onclick === 'function' && typeof oldAdd.onclick === 'function' &&
          typeof oldSelBtn.onclick === 'function' && typeof oldGo.onclick === 'function' &&
          typeof oldPage.onkeydown === 'function' && typeof oldWheel === 'function' &&
          typeof oldPointerdown === 'function' && typeof oldArrowClick === 'function',
          '旧界面阅读器 handler 未全部捕获');
        const oldCards = el.querySelector('#plrStickyLayer')._children;
        eq(oldCards.length, 2, '旧会话便利贴卡片应有 2 张');
        const oldCard = oldCards[0];
        const oldCardClose = oldCard.querySelector('[data-act="close"]').onclick;
        const oldCardDel = oldCard.querySelector('[data-act="del"]').onclick;
        const oldHeadDrag = (oldCard.querySelector('.plr-sticky-head')._listeners.get('pointerdown') || [])[0];
        const oldResizeDrag = (oldCard.querySelector('.plr-sticky-resize')._listeners.get('pointerdown') || [])[0];
        must(typeof oldCardClose === 'function' && typeof oldCardDel === 'function' &&
          typeof oldHeadDrag === 'function' && typeof oldResizeDrag === 'function',
          '旧界面便利贴 handler 未全部捕获');
        /* 旧会话里打开新建笔记对话框，捕获保存回调（不提交） */
        oldAdd.onclick({ preventDefault() {} });
        const oldDlgHost = el.querySelector('#plrDialogs');
        eq(oldDlgHost._children.length, 1, '旧会话新建笔记对话框未打开');
        const oldDlg = oldDlgHost._children[0]._children[0];
        const oldRow = oldDlg._children.find(c => c.className === 'plb-row');
        const oldOk = oldRow && oldRow._children.find(c => c.className === 'plb-btn ok');
        const oldDlgTa = oldDlg._children.find(c => c.tagName === 'TEXTAREA');
        must(!!oldOk && typeof oldOk.onclick === 'function' && !!oldDlgTa, '旧新建笔记对话框保存回调未捕获');
        const oldDlgSave = oldOk.onclick;
        const oldDlgKey = (oldDlgTa._listeners.get('keydown') || [])[0];
        must(typeof oldDlgKey === 'function', '旧新建笔记对话框键盘保存回调未捕获');

        await mod.closeReader();
        await drain(8);
        async function invokeAllOld() {
          oldZoomOut.onclick({ preventDefault() {} });
          oldZoomPct.onclick({ preventDefault() {} });
          oldZoomIn.onclick({ preventDefault() {} });
          oldZoomFit.onclick({ preventDefault() {} });
          oldZoomReset.onclick({ preventDefault() {} });
          oldExpand.onclick({ preventDefault() {} });
          oldCollapse.onclick({ preventDefault() {} });
          oldAdd.onclick({ preventDefault() {} });
          oldSelBtn.onclick({ preventDefault() {}, stopPropagation() {} });
          oldGo.onclick({ preventDefault() {} });
          oldPage.onkeydown({ key: 'Enter', preventDefault() {} });
          oldArrowClick({ target: oldArrows });
          oldWheel({ deltaX: 0, deltaY: 20, target: oldCanvas, preventDefault() {} });
          oldWheel({ ctrlKey: true, metaKey: false, deltaY: -60, target: oldCanvas, preventDefault() {} });
          oldPointerdown({ target: oldCanvas, button: 0, clientX: 10, clientY: 10, preventDefault() {} });
          oldCardClose({ preventDefault() {} });
          oldCardDel({ preventDefault() {} });
          oldHeadDrag({ target: oldCard, clientX: 5, clientY: 5, preventDefault() {}, stopPropagation() {} });
          oldResizeDrag({ clientX: 5, clientY: 5, preventDefault() {}, stopPropagation() {} });
          b.emitWin('pointermove', { clientX: 220, clientY: 220 });
          b.emitWin('pointerup', {});
          b.emitWin('pointercancel', {});
          oldDlgTa.value = '旧笔记不应被保存';
          oldDlgSave({ preventDefault() {} });
          oldDlgKey({ ctrlKey: true, metaKey: false, key: 'Enter', preventDefault() {} });
          await new Promise(r => realSetTimeout(r, 25));
          await drain(10);
        }

        /* 1) 关闭后无阅读器：旧回调全部 no-op */
        const callsAfterClose = calls.length;
        const keyAfterClose = storage.getItem(key);
        const promptsAfterClose = prompts.length;
        await invokeAllOld();
        eq(calls.length, callsAfterClose, '关闭后旧回调不得发请求：' + JSON.stringify(calls.slice(callsAfterClose)));
        eq(storage.getItem(key), keyAfterClose, '关闭后旧回调不得写恢复快照');
        eq(prompts.length, promptsAfterClose, '关闭后旧回调不得弹确认');

        /* 2) 重开同一篇（新会话）后，旧界面所有残留回调仍必须 no-op */
        layoutCorrupt = false;
        mod.openReader(pid);
        let el2 = null;
        for (let i = 0; i < 80 && !el2; i++) {
          await tick();
          const cur = b.dom.body._children.find(c => c.className === 'plr-overlay');
          if (cur && cur !== el && cur.querySelector('#plrTitle').textContent === 'Old handlers') el2 = cur;
        }
        await drain(10);
        must(!!el2, '重开阅读器未加载');
        const callsAfterReopen = calls.length;
        const keyAfterReopen = storage.getItem(key);
        const promptsAfterReopen = prompts.length;
        const layerCardsAfterReopen = el2.querySelector('#plrStickyLayer')._children.length;
        const dialogsAfterReopen = el2.querySelector('#plrDialogs')._children.length;
        eq(layerCardsAfterReopen, 2, '新会话应正常渲染 2 张便利贴');
        eq(dialogsAfterReopen, 0, '新会话初始不应有新建笔记对话框');
        await invokeAllOld();
        eq(calls.length, callsAfterReopen, '重开后旧回调不得产生任何请求：' +
          JSON.stringify(calls.slice(callsAfterReopen)));
        eq(storage.getItem(key), keyAfterReopen, '旧回调不得写新会话恢复快照');
        eq(prompts.length, promptsAfterReopen, '旧回调不得在新会话弹确认');
        eq(el2.querySelector('#plrStickyLayer')._children.length, 2, '旧收起/拖拽回调不得改新会话便利贴层');
        eq(el2.querySelector('#plrDialogs')._children.length, 0, '旧新增回调不得在新会话打开新建笔记对话框');
        eq(mod.getSafeState().safe, false);
        await mod.closeReader();
        await drain(6);
      }, {
        localStorage: storage,
        confirm: (msg) => { prompts.push(String(msg || '')); return true; },
      });
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  await ta('T-81 重置请求在途时打开另一篇论文：旧重置响应不关闭/覆盖新会话与草稿（DOM 桩）', async () => {
    const pidA = 'p_ra';
    const pidB = 'p_rb';
    const storage = makeLocalStorage();
    const prompts = [];
    await withFakeBrowser(async (b) => {
      const paperA = makePaper(pidA, 'Paper A');
      const paperB = makePaper(pidB, 'Paper B');
      const nA = makeSummaryNote(pidA, 'pn_a', 'a');
      const nB = makeSummaryNote(pidB, 'pn_b', 'b body');
      const layoutA = {
        schema: 'paper-layout/1', paper: pidA, canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T_a',
      };
      const layoutB = {
        schema: 'paper-layout/1', paper: pidB, canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_b: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T_b',
      };
      let resetGate = null;
      let resetPosts = 0;
      let aReset = false;
      let getsA = 0;
      const calls = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        calls.push(method + ' ' + url);
        if (url === '/api/paper-library/papers/' + pidA && method === 'GET') {
          getsA++;
          return Promise.resolve(mkRes({
            paper: paperA, notes: [nA], layout: JSON.parse(JSON.stringify(layoutA)),
            layoutCorrupt: !aReset, links: [], linksUpdatedAt: 'T1',
            danglingLinkIds: [], linksCorrupt: false,
          }));
        }
        if (url === '/api/paper-library/papers/' + pidB && method === 'GET')
          return Promise.resolve(mkRes({
            paper: paperB, notes: [nB], layout: JSON.parse(JSON.stringify(layoutB)),
            layoutCorrupt: false, links: [], linksUpdatedAt: 'T1',
            danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/' + pidA + '/layout/reset' && method === 'POST') {
          resetPosts++;
          resetGate = deferred();
          return resetGate.promise;
        }
        if (url === '/api/paper-library/papers/' + pidA + '/links' ||
            url === '/api/paper-library/papers/' + pidB + '/links')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-reset-nav=' + Date.now());
      const elA = await openReaderAndWait(b, mod, pidA, 'Paper A');
      must(/布局文件 layout\.json 已损坏/.test(elA.querySelector('#plrNotices').innerHTML), 'A 缺布局损坏横幅');
      elA.querySelector('#plrNotices').querySelector('[data-notice-reset="layout"]').onclick();
      must(await waitForCond(() => resetPosts === 1 && !!resetGate, 1600),
        '关闭后未发起布局重置请求；resetPosts=' + resetPosts);
      eq(b.dom.body._children.filter(c => c.className === 'plr-overlay').length, 0, '重置在途时 A 界面应先关闭');

      /* 重置请求在途时用户打开另一篇论文 B 并编辑出未保存草稿 */
      const elB = await openReaderAndWait(b, mod, pidB, 'Paper B');
      const cardB = elB.querySelector('#plrStickyLayer')._children.find(c => c.dataset.note === 'pn_b');
      must(!!cardB, 'Paper B 便利贴未渲染');
      cardB.querySelector('[data-act="edit"]').onclick({});
      const bodyStubB = cardB.querySelector('.plr-sticky-body');
      must(!!bodyStubB._children[0], 'Paper B 编辑器未打开');
      const editTaB = bodyStubB._children[0]._children[0];
      editTaB.value = 'B 草稿不应丢';
      fireInput(editTaB);
      const promptsBeforeResolve = prompts.length;
      eq(promptsBeforeResolve, 1, '只应有初始的隔离并重置确认');
      const callsBeforeResolve = calls.length;

      /* 放行 A 的重置响应：不得关闭/覆盖 Paper B，也不得重新打开 A */
      aReset = true;
      resetGate.resolve(mkRes({ layout: layoutA }));
      await drain(20);
      await new Promise(r => setTimeout(r, 20));
      await drain(8);
      const overlaysAfter = b.dom.body._children.filter(c => c.className === 'plr-overlay');
      eq(overlaysAfter.length, 1, '旧重置响应不得叠加或替换阅读器界面');
      must(overlaysAfter[0] === elB, 'Paper B 阅读器会话必须保持打开（旧重置响应不得替换为 A）');
      eq(overlaysAfter[0].querySelector('#plrTitle').textContent, 'Paper B');
      eq(getsA, 1, '重置成功后不应再为 A 发起 GET（重新打开被跳过）');
      eq(calls.slice(callsBeforeResolve).length, 0,
        '旧重置响应落定不得再发任何请求：' + JSON.stringify(calls.slice(callsBeforeResolve)));
      eq(prompts.length, promptsBeforeResolve, '旧重置响应不得触发 B 草稿的丢弃确认');
      eq(bodyStubB.classList.contains('editing'), true, 'Paper B 编辑器应保持打开');
      eq(editTaB.value, 'B 草稿不应丢', 'Paper B 草稿内容不得被旧重置响应清掉');
      eq(mod.getSafeState().safe, false);
      /* 清理：确认丢弃 B 的测试草稿并关闭阅读器 */
      await mod.closeReader();
      await drain(6);
    }, {
      localStorage: storage,
      confirm: (msg) => { prompts.push(String(msg || '')); return true; },
    });
  });

  await ta('T-81 加载中关闭：loading 阶段 #plrClose 可移除全屏阅读器，迟到失败不进入 safe 且旧关闭回调不关闭新会话（DOM 桩）', async () => {
    const pid = 'p_loadclose';
    const pidB = 'p_loadb';
    const storage = makeLocalStorage();
    await withFakeBrowser(async (b) => {
      const paper = makePaper(pid, 'Loading close');
      const paperB = makePaper(pidB, 'Paper B');
      const layout = {
        schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T1',
      };
      const layoutB = {
        schema: 'paper-layout/1', paper: pidB, canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T2',
      };
      const getGate = deferred();
      const calls = [];
      let getAStarted = false;
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        calls.push(method + ' ' + url);
        if (url === '/api/paper-library/papers/' + pid && method === 'GET') {
          getAStarted = true;
          return getGate.promise;
        }
        if (url === '/api/paper-library/papers/' + pidB && method === 'GET')
          return Promise.resolve(mkRes({
            paper: paperB, notes: [], layout: layoutB, links: [], linksUpdatedAt: 'T1',
            danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/' + pidB + '/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-loadclose=' + Date.now());
      const realErr = console.error;
      console.error = function () {};
      try {
        mod.openReader(pid);
        let el = null;
        for (let i = 0; i < 20 && !el; i++) {
          await tick();
          el = b.dom.body._children.find(c => c.className === 'plr-overlay');
        }
        must(!!el, 'loading 阶段应存在全屏阅读器覆盖层');
        must(getAStarted, '打开阅读器应发起论文 GET');
        const oldClose = el.querySelector('#plrClose').onclick;
        must(typeof oldClose === 'function', '#plrClose 缺少关闭回调');
        /* loading 时 currentPaper/currentLayout/layoutCtx 尚未就绪，关闭仍必须生效 */
        oldClose({ preventDefault() {} });
        await drain(6);
        eq(b.dom.body._children.filter(c => c.className === 'plr-overlay').length, 0,
          'loading 阶段点 #plrClose 应移除全屏覆盖层');
        /* 已关闭后迟到的 GET 失败不得把旧会话拉进 safe，也不得重建界面 */
        getGate.reject(new Error('late network failure'));
        await drain(10);
        eq(b.dom.body._children.filter(c => c.className === 'plr-overlay').length, 0,
          '关闭后迟到失败不得重建阅读器界面');
        eq(mod.getSafeState().safe, false, '已关闭的旧加载失败不得进入 safe');
        /* 打开另一篇 B 后触发旧 A 的关闭回调：token 不同，不得关闭 B */
        mod.openReader(pidB);
        let elB = null;
        for (let i = 0; i < 60 && !elB; i++) {
          await tick();
          elB = b.dom.body._children.find(c => c.className === 'plr-overlay');
          if (elB && elB.querySelector('#plrTitle').textContent !== 'Paper B') elB = null;
        }
        must(!!elB, 'Paper B 未加载');
        oldClose({ preventDefault() {} });
        await drain(6);
        const overlaysAfterOldClose = b.dom.body._children.filter(c => c.className === 'plr-overlay');
        eq(overlaysAfterOldClose.length, 1, '旧会话关闭回调不得关闭新会话');
        must(overlaysAfterOldClose[0] === elB, 'Paper B 覆盖层应保持不变');
        eq(overlaysAfterOldClose[0].querySelector('#plrTitle').textContent, 'Paper B');
        /* 当前 B 会话的关闭按钮应正常关闭 */
        elB.querySelector('#plrClose').onclick({ preventDefault() {} });
        await drain(6);
        eq(b.dom.body._children.filter(c => c.className === 'plr-overlay').length, 0,
          'Paper B 关闭按钮应正常移除覆盖层');
        eq(mod.getSafeState().safe, false);
      } finally {
        console.error = realErr;
      }
    }, { localStorage: storage });
  });

  await ta('T-81 加载失败后关闭：GET 404 与网络错误停在失败界面时 #plrClose 可用并回到 closed（DOM 桩）', async () => {
    async function runFailCase(pid, label, makeResponse, expectNotSafe) {
      const storage = makeLocalStorage();
      await withFakeBrowser(async (b) => {
        const paper = makePaper(pid, label + ' paper');
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/' + pid && method === 'GET')
            return makeResponse(paper);
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?links-ui-t81-loadfail=' + pid + '-' + Date.now());
        const realErr = console.error;
        console.error = function () {};
        try {
          mod.openReader(pid);
          let el = null;
          for (let i = 0; i < 40 && !el; i++) {
            await tick();
            el = b.dom.body._children.find(c => c.className === 'plr-overlay');
            if (el && !/打开论文失败/.test(el.querySelector('#plrPdf').innerHTML || '')) el = null;
          }
          must(!!el, label + '：加载失败后应保留错误界面');
          if (expectNotSafe) eq(mod.getSafeState().safe, false, label + '：4xx 加载失败不应进入 safe');
          el.querySelector('#plrClose').onclick({ preventDefault() {} });
          await drain(8);
          eq(b.dom.body._children.filter(c => c.className === 'plr-overlay').length, 0,
            label + '：失败界面的 #plrClose 应关闭覆盖层回到 closed');
        } finally {
          console.error = realErr;
        }
      }, { localStorage: storage });
    }
    await runFailCase('p_lfail404', '404', function (paper) {
      return Promise.resolve(mkRes({ error: '论文不存在', code: 'not_found' }, 404));
    }, true);
    await runFailCase('p_lfailnet', '网络错误', function () {
      return Promise.reject(new Error('network down'));
    }, false);
  });

  await ta('T-81 恢复提交(a)：队首约 600KB 时按去掉队首后的队列+新快照计算配额，恢复快照写入成功、队首移除且任意时刻有持久化副本', async () => {
    const base = makeLocalStorage();
    const states = [];
    const ops = [];
    function record(label) { states.push({ label, dump: base._dump() }); }
    const storage = {
      get length() { return base.length; },
      key(i) { return base.key(i); },
      getItem(k) { return base.getItem(k); },
      setItem(k, v) {
        ops.push({ op: 'set', key: k });
        record('before set ' + k);
        base.setItem(k, v);
        record('after set ' + k);
      },
      removeItem(k) {
        ops.push({ op: 'remove', key: k });
        record('before remove ' + k);
        base.removeItem(k);
        record('after remove ' + k);
      },
      clear() { base.clear(); },
    };
    const warns = [];
    const rec = createLocalRecovery({ storage, onWarn: (m) => warns.push(m) });
    const pid = 'p_commit_a';
    const key = rec.snapshotKey(pid);
    const pendKey = rec.pendingSnapshotKey(pid);
    const head = {
      canvas: { x: 11, y: 12, zoom: 1.2 }, notes: {},
      baseUpdatedAt: 'T_old', unsavedLinks: [], manualLinks: [],
      pad: 'h'.repeat(600 * 1024), savedAt: 1700000001000,
    };
    const rest = {
      canvas: { x: 21, y: 22, zoom: 1 }, notes: {},
      baseUpdatedAt: 'T_new', unsavedLinks: [], manualLinks: [],
      pad: 'r'.repeat(180 * 1024), savedAt: 1700000002000,
    };
    const newSnap = {
      canvas: { x: 11, y: 12, zoom: 1.2 },
      notes: { pn_a: { x: 5, y: 5, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_srv', unsavedLinks: [], manualLinks: [],
      pad: 's'.repeat(280 * 1024),
    };
    base.setItem(pendKey, JSON.stringify([head, rest]));
    const oldNaiveUsage = Buffer.byteLength(base.getItem(pendKey), 'utf8') +
      Buffer.byteLength(JSON.stringify(newSnap), 'utf8') + 64;
    must(oldNaiveUsage > RECOVERY_MAX_BYTES, '夹具按旧算法（重复计入队首）应超 1MB：' + oldNaiveUsage);
    const targetApprox = Buffer.byteLength(JSON.stringify([rest]), 'utf8') +
      Buffer.byteLength(JSON.stringify(newSnap), 'utf8') + 64;
    must(targetApprox < RECOVERY_MAX_BYTES, '夹具去掉队首后的目标应装得下：' + targetApprox);
    must(Buffer.byteLength(base.getItem(pendKey), 'utf8') < RECOVERY_MAX_BYTES, '夹具原始队列单份应不超 1MB');
    record('initial');
    eq(rec.commitRestore(pid, newSnap), true, '去掉队首后装得下，commitRestore 应成功');
    const savedSnap = rec.readSnapshot(pid);
    must(!!savedSnap && savedSnap.canvas.x === 11 && savedSnap.pad === newSnap.pad &&
      typeof savedSnap.savedAt === 'number', '本会话快照应写入新恢复内容并补 savedAt');
    eq(JSON.stringify(rec.readPendingSnapshots(pid)), JSON.stringify([rest]), '恢复只移除队首，剩余一代原样保留');
    eq(ops[0].op + ' ' + ops[0].key, 'set ' + key, '首个存储操作应为写本会话快照');
    must(ops.some(o => o.key === pendKey), '应更新待处理队列键');
    const hasRestoredCopy = function (dump) {
      const sRaw = dump[key];
      if (sRaw) {
        try {
          const s = JSON.parse(sRaw);
          if (s && s.pad === newSnap.pad && s.canvas && s.canvas.x === 11) return true;
        } catch (_) {}
      }
      const pRaw = dump[pendKey];
      if (pRaw) {
        try {
          const arr = JSON.parse(pRaw);
          const first = Array.isArray(arr) ? arr[0] : arr;
          if (first && first.pad === head.pad && first.canvas && first.canvas.x === 11) return true;
        } catch (_) {}
      }
      return false;
    };
    states.forEach(function (st) {
      must(hasRestoredCopy(st.dump), '存储操作时刻「' + st.label + '」没有恢复内容的持久化副本');
    });
    must(rec.usageBytes(pid) <= RECOVERY_MAX_BYTES, '提交后总占用应不超过 1MB');
    eq(warns, [], '成功提交不应触发超限提示');
  });

  await ta('T-81 恢复提交(b)：去掉队首后仍装不下时队首保留、所有键不变并提示', async () => {
    const storage = makeLocalStorage();
    const warns = [];
    const rec = createLocalRecovery({ storage, onWarn: (m) => warns.push(m) });
    const pid = 'p_commit_b';
    const key = rec.snapshotKey(pid);
    const pendKey = rec.pendingSnapshotKey(pid);
    const head = {
      canvas: { x: 1, y: 1, zoom: 1 }, notes: {}, baseUpdatedAt: 'T0',
      unsavedLinks: [], manualLinks: [], pad: 'h'.repeat(80 * 1024), savedAt: 1700000001000,
    };
    const rest = {
      canvas: { x: 2, y: 2, zoom: 1 }, notes: {}, baseUpdatedAt: 'T1',
      unsavedLinks: [], manualLinks: [], pad: 'r'.repeat(600 * 1024), savedAt: 1700000002000,
    };
    const newSnap = {
      canvas: { x: 1, y: 1, zoom: 1 }, notes: {}, baseUpdatedAt: 'T_srv',
      unsavedLinks: [], manualLinks: [], pad: 's'.repeat(500 * 1024),
    };
    const oldSession = JSON.stringify({
      canvas: { x: 9, y: 9, zoom: 1 }, notes: {}, baseUpdatedAt: 'T_old',
      unsavedLinks: [], manualLinks: [], savedAt: 1700000000000,
    });
    storage.setItem(key, oldSession);
    storage.setItem(pendKey, JSON.stringify([head, rest]));
    const targetApprox = Buffer.byteLength(JSON.stringify([rest]), 'utf8') +
      Buffer.byteLength(JSON.stringify(newSnap), 'utf8') + 64;
    must(targetApprox > RECOVERY_MAX_BYTES, '夹具去掉队首后目标仍应超 1MB：' + targetApprox);
    must(Buffer.byteLength(JSON.stringify([rest]), 'utf8') < RECOVERY_MAX_BYTES &&
      Buffer.byteLength(JSON.stringify(newSnap), 'utf8') < RECOVERY_MAX_BYTES, '夹具各项应各自不超 1MB');
    const beforeDump = JSON.stringify(storage._dump());
    eq(rec.commitRestore(pid, newSnap), false, '装不下应返回 false');
    eq(JSON.stringify(storage._dump()), beforeDump, '返回 false 时所有本地存储键都不改');
    eq(storage.getItem(key), oldSession, '旧的本会话快照原样保留');
    eq(JSON.stringify(rec.readPendingSnapshots(pid)), JSON.stringify([head, rest]), '队首与剩余队列都保留');
    eq(warns.length, 1, '配额不足应按论文提示一次');
    must(/超过上限/.test(warns[0]), '提示应说明超过上限：' + warns[0]);
  });

  await ta('T-81 恢复提交(c)：先写本会话快照再移除待处理队列，写入与移除之间任意时刻都有持久化副本', async () => {
    const base = makeLocalStorage();
    const states = [];
    const ops = [];
    function record(label) { states.push({ label, dump: base._dump() }); }
    const storage = {
      get length() { return base.length; },
      key(i) { return base.key(i); },
      getItem(k) { return base.getItem(k); },
      setItem(k, v) {
        ops.push({ op: 'set', key: k });
        record('before set ' + k);
        base.setItem(k, v);
        record('after set ' + k);
      },
      removeItem(k) {
        ops.push({ op: 'remove', key: k });
        record('before remove ' + k);
        base.removeItem(k);
        record('after remove ' + k);
      },
      clear() { base.clear(); },
    };
    const rec = createLocalRecovery({ storage });
    const pid = 'p_commit_c';
    const key = rec.snapshotKey(pid);
    const pendKey = rec.pendingSnapshotKey(pid);
    const head = {
      canvas: { x: 31, y: 32, zoom: 1.1 }, notes: {}, baseUpdatedAt: 'T0',
      unsavedLinks: [], manualLinks: [], savedAt: 1700000001000,
    };
    const newSnap = {
      canvas: { x: 31, y: 32, zoom: 1.1 }, notes: {}, baseUpdatedAt: 'T_srv',
      unsavedLinks: [], manualLinks: [],
    };
    base.setItem(pendKey, JSON.stringify([head]));
    record('initial');
    eq(rec.commitRestore(pid, newSnap), true, '最后一代提交应成功');
    eq(ops.length, 2, '应只有写快照、移除队列键两次存储操作：' + JSON.stringify(ops));
    eq(ops[0].op + ' ' + ops[0].key, 'set ' + key, '必须先写本会话快照');
    eq(ops[1].op + ' ' + ops[1].key, 'remove ' + pendKey, '再移除待处理队列键');
    eq(storage.getItem(pendKey), null, '移除最后一代后删除队列键');
    const hasRestoredCopy = function (dump) {
      const sRaw = dump[key];
      if (sRaw) {
        try {
          const s = JSON.parse(sRaw);
          if (s && s.canvas && s.canvas.x === 31) return true;
        } catch (_) {}
      }
      const pRaw = dump[pendKey];
      if (pRaw) {
        try {
          const arr = JSON.parse(pRaw);
          const first = Array.isArray(arr) ? arr[0] : arr;
          if (first && first.canvas && first.canvas.x === 31) return true;
        } catch (_) {}
      }
      return false;
    };
    states.forEach(function (st) {
      must(hasRestoredCopy(st.dump), '时刻「' + st.label + '」本会话快照与队首都不存在或内容不对');
    });
    eq(rec.commitRestore(pid, newSnap), false, '队列空时不应提交或写入');
    eq(rec.readSnapshot(pid).canvas.x, 31, '恢复内容保留在本会话快照');
  });

  await ta('T-81 恢复应用写不下（DOM 桩）：本会话快照与队首都不丢、界面照常应用并提示保存成功前不要刷新', async () => {
    const pid = 'p_recfail';
    const key = 'lxp.plr.recover.' + pid;
    const pendKey = 'lxp.plr.recover.pending.' + pid;
    const draftKey = 'lxp.plr.draft.' + pid + '.pn_a';
    const storage = makeLocalStorage();
    const now = Date.now();
    const head = {
      canvas: { x: 11, y: 12, zoom: 1.2 },
      notes: { pn_a: { x: 5, y: 5, w: 6, h: 5, z: 1, open: true } },
      baseUpdatedAt: 'T_old', unsavedLinks: [], manualLinks: [], savedAt: now - 2000,
    };
    const rest = {
      canvas: { x: 21, y: 22, zoom: 1 },
      notes: {}, baseUpdatedAt: 'T_new', unsavedLinks: [], manualLinks: [],
      pad: 'r'.repeat(600 * 1024), savedAt: now - 1000,
    };
    const draftRaw = JSON.stringify({
      body: 'd'.repeat(500 * 1024), tags: [], baseUpdatedAt: 'T0',
      baseContentHash: 'sha256:test-pn_a', savedAt: now,
    });
    storage.setItem(pendKey, JSON.stringify([head, rest]));
    storage.setItem(draftKey, draftRaw);
    await withFakeBrowser(async (b) => {
      const paper = makePaper(pid, 'Recovery quota fail');
      const nA = makeSummaryNote(pid, 'pn_a', 'server body');
      const layout = {
        schema: 'paper-layout/1', paper: pid, canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_a: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T_srv',
      };
      const puts = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/' + pid && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [nA], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/' + pid + '/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: [], updatedAt: 'T1', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/' + pid + '/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          return Promise.resolve(mkRes({
            layout: {
              schema: 'paper-layout/1', paper: pid,
              canvas: body.canvas, notes: body.notes, updatedAt: 'T_after',
            },
          }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t81-recfail=' + Date.now());
      const el = await openReaderAndWait(b, mod, pid, 'Recovery quota fail');
      const notices = el.querySelector('#plrNotices');
      must(/发现未保存的本地恢复/.test(notices.innerHTML), '打开后应显示恢复横幅');
      const pendBefore = storage.getItem(pendKey);
      eq(storage.getItem(key), null, '测试初始无本会话快照');
      notices.querySelector('[data-recovery="restore"]').onclick();
      must(await waitForCond(() => puts.length >= 1, 1500),
        '恢复内容应照常应用并触发布局保存');
      await drain(8);
      eq(storage.getItem(pendKey), pendBefore, '写不下时不得移除队首或改动剩余队列');
      eq(storage.getItem(key), null, '写不下时不得写入本会话快照');
      eq(storage.getItem(draftKey), draftRaw, '草稿键不应被恢复提交改动');
      const put = puts[0];
      eq(put.canvas, { x: 11, y: 12, zoom: 1.2 }, '恢复出来的布局应已应用到界面并进入保存');
      eq(put.notes.pn_a.x, 5, '恢复出来的便利贴位置应已应用');
      eq(put.baseUpdatedAt, 'T_srv', '恢复布局以当前服务端版本为基准保存');
      const toasts = toastTexts(b);
      must(toasts.some(t => t.indexOf('恢复内容已应用，但本地恢复快照写不下；保存成功之前请不要刷新页面') >= 0),
        '写不下时应提示恢复已应用但不要刷新：' + JSON.stringify(toasts));
      must(!toasts.some(t => /已应用本地恢复，正在保存/.test(t)), '写不下时不应提示快照已写入');
      must(/发现未保存的本地恢复/.test(el.querySelector('#plrNotices').innerHTML),
        '队首保留后恢复横幅应继续提示');
      eq(mod.getSafeState().safe, false);
      await mod.closeReader();
      await drain(6);
      eq(storage.getItem(pendKey), pendBefore, '关闭后队首仍应保留');
    }, { localStorage: storage });
  });

  await ta('T-67 提示条层级高于阅读器覆盖层：toast-wrap 的 z-index 必须压过 .plr-overlay/.plr-shell，T-69 对端已删与 T-72 降级提示同样不被遮挡', async () => {
    const css = fs.readFileSync(new URL('../src/paper-library.css', import.meta.url), 'utf8');
    function zOf(re, label) {
      const m = re.exec(css);
      if (!m) throw new Error('CSS 缺 ' + label);
      return Number(m[1]);
    }
    const overlayZ = zOf(/\.plb-overlay,\.plr-overlay\{[^}]*z-index:(\d+)/, '.plr-overlay');
    const dialogZ = zOf(/\.plr-dlg-mask\{[^}]*z-index:(\d+)/, '.plr-dlg-mask');
    const editorMaskZ = zOf(/\.plr-editor-mask\{[^}]*z-index:(\d+)/, '.plr-editor-mask');
    const chooserZ = zOf(/\.plr-link-chooser,\.plr-link-editor\{[^}]*z-index:(\d+)/, '.plr-link-chooser');
    const safeZ = zOf(/\.plr-safe\{[^}]*z-index:(\d+)/, '.plr-safe');
    eq(overlayZ, 150);
    const topLayer = Math.max(overlayZ, dialogZ, editorMaskZ, chooserZ, safeZ);
    await withFakeBrowser(async (b) => {
      const mod = await import('../src/toast.js?t67-stack=' + Date.now());
      mod.toast('不能连到同一条笔记自己', 'warn', 5000);
      mod.toast('对端笔记已删除，不展开', 'warn', 5000);
      mod.toast('便利贴较多，已简化显示', 'warn', 5000);
      const wraps = b.dom.body._children.filter(c => c.className === 'toast-wrap');
      eq(wraps.length, 1, '三次提示应共用同一个 toast-wrap');
      const wrap = wraps[0];
      const zm = /z-index:\s*(\d+)/.exec(wrap.style.cssText || '');
      must(!!zm, 'toast-wrap 未设置 z-index');
      const toastZ = Number(zm[1]);
      must(toastZ > topLayer, 'toast-wrap z-index=' + toastZ + ' 必须高于阅读器层叠最高层 ' + topLayer +
        '（根因：130 < .plr-overlay 150，toast 被不透明 .plr-shell 盖住不可见）');
      const texts = wrap._children.map(t => (t._children || []).map(c => c.textContent || '').join(''));
      must(texts.indexOf('不能连到同一条笔记自己') >= 0, 'T-67 自连提示未进入可见 toast');
      must(texts.indexOf('对端笔记已删除，不展开') >= 0, 'T-69 对端已删提示未进入可见 toast');
      must(texts.indexOf('便利贴较多，已简化显示') >= 0, 'T-72 降级提示未进入可见 toast');
    });
  });

  await ta('T-72 连线增量渲染（DOM 桩）：300 条连线复用 SVG 与标签节点，移动一张便利贴只更新相连边，不整段重建', async () => {
    const N = 60;
    const noteIds = [];
    const layoutNotes = {};
    for (let i = 0; i < N; i++) {
      const id = 'n' + i;
      noteIds.push(id);
      layoutNotes[id] = { x: (i % 10) * 4, y: Math.floor(i / 10) * 3, w: 3, h: 2, z: i + 1, open: true };
    }
    const layout = { notes: layoutNotes };
    const links = [];
    for (let i = 0; i < N; i++) {
      for (let k = 1; k <= 5; k++) {
        links.push({
          id: 'l' + i + '_' + k, from: 'n' + i, to: 'n' + ((i + k) % N),
          type: 'supports', label: 'L' + i + '_' + k,
        });
      }
    }
    eq(links.length, 300);
    await withFakeBrowser(async (b) => {
      const canvasEl = b.doc.createElement('div');
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const state = { links, corrupt: false };
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver: null,
        getNotes: () => noteIds.map(id => ({ id })),
        getLayout: () => layout,
        getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => state,
        isBlocked: () => false,
        isActive: () => true,
        onSelectLink: () => {},
        onDegradedChange: () => {},
        onToast: () => {},
      });
      const edgeNodes = () => svgEl._children.filter(c =>
        c._attrs && typeof c._attrs.get === 'function' && /plr-link-edge/.test(c._attrs.get('class') || ''));
      const labelsOf = () => canvasEl._children.find(c => c.className === 'plr-link-labels');
      ui.render();
      eq(edgeNodes().length, 300, '300 条连线应创建 300 个 .plr-link-edge 节点');
      eq(svgEl._children.filter(c =>
        c._attrs && typeof c._attrs.get === 'function' && c._attrs.get('class') === 'plr-link-hit').length, 300,
        '每条连线都应有一个命中区 path');
      eq(labelsOf()._children.length, 300, '300 条带标签连线应画 300 个标签');
      const firstEdge = edgeNodes()[0];
      const firstLabel = labelsOf()._children[0];
      const firstEdgeD = firstEdge._attrs.get('d');
      const writes = [];
      for (const el of svgEl._children) {
        if (!el.setAttribute) continue;
        const orig = el.setAttribute.bind(el);
        el.setAttribute = function (k, v) { writes.push([k, String(v)]); return orig(k, v); };
      }
      /* 移动 n0：只有与 n0 相连的 10 条边（5 出 + 5 入）路径改变 */
      layoutNotes.n0.x += 3;
      layoutNotes.n0.y += 2;
      ui.render();
      eq(edgeNodes().length, 300);
      eq(labelsOf()._children.length, 300);
      must(edgeNodes()[0] === firstEdge, '重复 render 应复用 SVG 连线节点，不应重建');
      must(labelsOf()._children[0] === firstLabel, '重复 render 应复用标签节点，不应重建');
      const dWrites = writes.filter(w => w[0] === 'd');
      must(dWrites.length >= 20 && dWrites.length <= 24,
        '移动一张便利贴只应更新相连边（预期 10 条 × edge+hit = 20 次 d 写入，实际 ' + dWrites.length + '）');
      must(firstEdge._attrs.get('d') !== firstEdgeD, '相连边的 d 属性应更新');
      /* 状态不变再 render：不得再写属性（旧实现每次重建 600 个 path + 300 个标签节点） */
      writes.length = 0;
      ui.render();
      eq(writes.length, 0, '状态未变时 render 不应重写 SVG 属性：' + JSON.stringify(writes.slice(0, 6)));
      ui.destroy();
    });
  });

  await ta('T-88 改标签界面显示：便利贴卡片与侧栏笔记列表都渲染标签，编辑器保存后同步更新', async () => {
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_tagui', 'Tag UI paper');
      let note = makeSummaryNote('p_tagui', 'pn_tag', 'Tagged note body.');
      note.tags = ['oldtag', 'keep'];
      let layout = {
        schema: 'paper-layout/1', paper: 'p_tagui', canvas: { x: 0, y: 0, zoom: 1 },
        notes: { pn_tag: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true } },
        updatedAt: 'T_srv',
      };
      const patches = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_tagui' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [note], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/notes/pn_tag' && method === 'PATCH') {
          const body = JSON.parse(init.body);
          patches.push(body);
          const rawTags = Array.isArray(body.tags) ? body.tags : note.tags;
          const tags = [];
          rawTags.forEach(function (t) {
            const s = String(t).trim();
            if (s && tags.indexOf(s) < 0) tags.push(s);
          });
          note = Object.assign({}, note, {
            body: body.body, tags: tags, updatedAt: 'T2', contentHash: 'sha256:tagui2',
          });
          return Promise.resolve(mkRes({ note: note }));
        }
        if (url === '/api/paper-library/papers/p_tagui/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          layout = { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T3' };
          return Promise.resolve(mkRes({ layout: layout }));
        }
        if (url.split('?')[0] === '/api/paper-library/papers' && method === 'GET')
          return Promise.resolve(mkRes({ papers: [paper], total: 1 }));
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?links-ui-t88-tags=' + Date.now());
      const el = await openReaderAndWait(b, mod, 'p_tagui', 'Tag UI paper');
      const layer = el.querySelector('#plrStickyLayer');
      let card = layer._children.find(c => c.dataset.note === 'pn_tag');
      must(!!card, '打开阅读器未渲染便利贴卡片');
      must(/plr-sticky-tag/.test(card._html) && /oldtag/.test(card._html) && /keep/.test(card._html),
        '便利贴卡片未显示已有标签：' + card._html);

      /* 打开编辑器改标签并保存：PATCH 返回新标签 → 卡片重建后应显示新标签 */
      card.querySelector('[data-act="edit"]').onclick();
      const bodyStub = card.querySelector('.plr-sticky-body');
      const editorEl = bodyStub._children[0];
      const tagsIn = editorEl._children[2]._children.find(c => c.tagName === 'INPUT');
      must(!!tagsIn, '编辑器缺标签输入');
      eq(tagsIn.value, 'oldtag, keep');
      tagsIn.value = 'newtag, second tag, newtag';
      fireInput(tagsIn);
      editorEl._children[2]._children[0].onclick();
      must(await waitForCond(() => patches.length === 1, 1500), '改标签保存未发 PATCH');
      await drain(6);
      eq(patches[0].tags, ['newtag', 'second tag', 'newtag'], 'PATCH 应携带输入标签');
      card = layer._children.find(c => c.dataset.note === 'pn_tag');
      must(!!card, '保存后便利贴未重建');
      must(/newtag/.test(card._html) && /second tag/.test(card._html),
        '保存后便利贴未显示新标签：' + card._html);
      must(!/oldtag/.test(card._html), '保存后便利贴仍显示旧标签');

      /* 关闭阅读器打开文献库：侧栏笔记列表也应显示标签 */
      await mod.closeReader();
      await drain(4);
      mod.openLibrary();
      const lib = b.dom.body._children.find(c => c.className === 'plb-overlay');
      must(!!lib, '文献库未打开');
      const list = lib.querySelector('#plbList');
      const side = lib.querySelector('#plbSide');
      const itemBtn = {
        dataset: { id: 'p_tagui' },
        classList: { add: function () {}, remove: function () {} },
        onclick: null,
      };
      /* 先替换 querySelectorAll（fetch 尚未回调时），renderList 才能把 onclick 挂到列表项上 */
      list.querySelectorAll = function (sel) { return sel === '.plb-item' ? [itemBtn] : []; };
      must(await waitForCond(() => typeof itemBtn.onclick === 'function' && /Tag UI paper/.test(list._html || ''), 1500),
        '文献库列表未渲染');
      itemBtn.onclick();
      must(await waitForCond(() => /newtag/.test(side._html || '') && /second tag/.test(side._html || ''), 1500),
        '侧栏笔记列表未显示新标签：' + (side._html || '').slice(-500));
      must(/plb-note-tag/.test(side._html), '侧栏标签缺样式类');
      must(!/oldtag/.test(side._html), '侧栏仍显示旧标签');
      lib.querySelector('#plbClose').onclick();
      await drain(3);
    });
  });

}
