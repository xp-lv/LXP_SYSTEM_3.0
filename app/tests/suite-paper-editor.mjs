/* 切片 2 手动编辑器完整版（K-39 / K-40）
   T-84、T-86、T-87、T-88、T-89：纯函数 / DOM 桩 / 草稿恢复与冲突界面；
   不触碰真实 paper-library/ 与 app/data/。 */
import {
  EDITOR_TOOLBAR, applyMarkdownAction, indentSelection, resolveEditorShortcut,
  buildPatchPayload, buildSaveAsPayload, lineDiff,
} from '../src/paper-editor-ops.js';
import {
  RECOVERY_TTL_MS, RECOVERY_THROTTLE_MS, DRAFT_KEY_PREFIX, createLocalRecovery,
} from '../src/paper-local-recovery.js';
import {
  tick, drain, mkRes, makeLocalStorage, makePaper, makeSummaryNote, makeAnchoredNote,
  makeScheduler, withFakeBrowser,
} from './helpers-paper-ui.mjs';

function must(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }
function findBtn(root, text) {
  const kids = (root && root._children) || [];
  for (const c of kids) if (c.textContent === text) return c;
  return null;
}
function fireInput(el) {
  const ls = el && el._listeners && el._listeners.get('input');
  if (ls && ls.length) ls.forEach(fn => fn({ target: el }));
}
function keyEvent(key, mods) {
  const m = mods || {};
  const e = {
    key: key,
    ctrlKey: !!m.ctrl, metaKey: !!m.meta, shiftKey: !!m.shift, altKey: !!m.alt,
    defaultPrevented: false,
    preventDefault: function () { this.defaultPrevented = true; },
    stopPropagation: function () {},
  };
  return e;
}
function makeCard(doc) {
  const card = doc.createElement('div');
  card.className = 'plr-sticky';
  return card;
}
async function waitFor(fn, label, tries) {
  const n = tries || 60;
  for (let i = 0; i < n; i++) {
    if (fn()) return;
    await tick();
  }
  throw new Error('等待超时：' + label);
}

export async function run(T) {
  const ta = T.ta;
  const eq = T.eq;

  await ta('T-84 编辑器工具栏与快捷键：applyMarkdownAction 12 种动作/空选与非空选结果、indentSelection Tab/Shift+Tab、resolveEditorShortcut Ctrl/⌘+B/I/K/S/Tab/Esc 映射', () => {
    /* 2026-12-26 切片 8 契约修订（D-69/K-111）：工具栏追加模板/行内公式/独立公式/符号表 4 个快捷按钮 */
    eq(EDITOR_TOOLBAR.map(t => t.action), ['bold', 'italic', 'code', 'heading', 'quote', 'ul', 'ol', 'link', 'noteTemplate', 'mathInline', 'mathDisplayTag', 'symbolTable']);
    eq(EDITOR_TOOLBAR.length, 12);
    eq(EDITOR_TOOLBAR[0].key, 'Ctrl/⌘+B');
    eq(EDITOR_TOOLBAR[7].key, 'Ctrl/⌘+K');

    /* 非空选区：包裹选中文字，选区仍覆盖原选中文字 */
    eq(applyMarkdownAction('hello', 0, 5, 'bold'), { value: '**hello**', selStart: 2, selEnd: 7 });
    eq(applyMarkdownAction('xhello y', 1, 6, 'bold'), { value: 'x**hello** y', selStart: 3, selEnd: 8 });
    eq(applyMarkdownAction('hello', 0, 5, 'italic'), { value: '*hello*', selStart: 1, selEnd: 6 });
    eq(applyMarkdownAction('hello', 0, 5, 'code'), { value: '`hello`', selStart: 1, selEnd: 6 });
    eq(applyMarkdownAction('hello', 0, 5, 'link'), { value: '[hello](https://)', selStart: 1, selEnd: 6 });

    /* 空选区：插入占位并选中占位文字 */
    eq(applyMarkdownAction('ab', 1, 1, 'bold'), { value: 'a**粗体**b', selStart: 3, selEnd: 5 });
    eq(applyMarkdownAction('ab', 1, 1, 'italic'), { value: 'a*斜体*b', selStart: 2, selEnd: 4 });
    eq(applyMarkdownAction('ab', 1, 1, 'code'), { value: 'a`代码`b', selStart: 2, selEnd: 4 });
    eq(applyMarkdownAction('ab', 1, 1, 'link'), { value: 'a[链接](https://)b', selStart: 2, selEnd: 4 });

    /* 标题/引用/列表：扩到整行，逐行加前缀，返回整行选区 */
    eq(applyMarkdownAction('title', 0, 5, 'heading'), { value: '## title', selStart: 0, selEnd: 8 });
    eq(applyMarkdownAction('a\nb', 0, 3, 'quote'), { value: '> a\n> b', selStart: 0, selEnd: 7 });
    eq(applyMarkdownAction('a\nb', 0, 3, 'ul'), { value: '- a\n- b', selStart: 0, selEnd: 7 });
    eq(applyMarkdownAction('a\nb', 0, 3, 'ol'), { value: '1. a\n2. b', selStart: 0, selEnd: 9 });
    eq(applyMarkdownAction('x\ny', 2, 2, 'heading'), { value: 'x\n## y', selStart: 2, selEnd: 6 });
    /* 末尾换行不把下一空行算进来 */
    eq(applyMarkdownAction('a\n', 0, 2, 'ul'), { value: '- a\n', selStart: 0, selEnd: 3 });

    /* 缩进：±2 空格/行 */
    const ind = indentSelection('a\nb', 0, 3, false);
    eq(ind.value, '  a\n  b');
    eq(ind.selStart, 2);
    eq(ind.selEnd, 7);
    const outd = indentSelection('  a\n  b', 0, 7, true);
    eq(outd.value, 'a\nb');
    eq(outd.selStart, 0);
    eq(outd.selEnd, 3);
    eq(indentSelection('x', 0, 0, false).value, '  x');
    eq(indentSelection('  x', 3, 3, true).value, 'x');
    eq(indentSelection(' a', 0, 2, true).value, 'a');

    /* 快捷键映射：仅编辑器打开时 */
    eq(resolveEditorShortcut('b', { ctrl: true }, { editorOpen: true, inInput: true }), 'bold');
    eq(resolveEditorShortcut('B', { meta: true }, { editorOpen: true, inInput: true }), 'bold');
    eq(resolveEditorShortcut('i', { ctrl: true }, { editorOpen: true, inInput: true }), 'italic');
    eq(resolveEditorShortcut('k', { meta: true }, { editorOpen: true, inInput: false }), 'link');
    eq(resolveEditorShortcut('s', { ctrl: true }, { editorOpen: true, inInput: true }), 'save');
    eq(resolveEditorShortcut('Tab', {}, { editorOpen: true, inInput: true }), 'indent');
    eq(resolveEditorShortcut('Tab', { shift: true }, { editorOpen: true, inInput: true }), 'outdent');
    eq(resolveEditorShortcut('Escape', {}, { editorOpen: true, inInput: true }), 'escape');
    eq(resolveEditorShortcut('b', { ctrl: true }, { editorOpen: false, inInput: false }), null);
    eq(resolveEditorShortcut('b', {}, { editorOpen: true, inInput: true }), null);
    eq(resolveEditorShortcut('s', { ctrl: true, alt: true }, { editorOpen: true }), null);
    eq(resolveEditorShortcut('Tab', { ctrl: true }, { editorOpen: true }), null);
    eq(resolveEditorShortcut('z', { ctrl: true }, { editorOpen: true }), null);
  });

  await ta('T-84 编辑器 DOM 桩：结构固定/工具栏动作/Ctrl+S 保存/Tab 缩进/Esc 有改动先确认', async () => {
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const paperId = 'p_ed1';
      const anchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'quote' };
      let note = makeAnchoredNote(paperId, 'pn_ed1', 'hello', anchor);
      const patchBodies = [];
      const updated = [];
      let confirmAnswer = false;
      let confirmCalls = 0;
      const storage = makeLocalStorage();
      const api = async (path, opts) => {
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        if (path === '/api/paper-library/notes/pn_ed1' && method === 'PATCH') {
          const body = JSON.parse(opts.body);
          patchBodies.push(body);
          note = Object.assign({}, note, {
            body: body.body, tags: body.tags, updatedAt: '2026-12-23T00:00:05.000Z', contentHash: 'sha256:new',
          });
          return { note: note };
        }
        throw new Error('unexpected ' + method + ' ' + path);
      };
      const recovery = createLocalRecovery({ storage: storage });
      const editor = createEditorController({
        api: api, recovery: recovery,
        getPaperId: () => paperId, getSessionToken: () => 1, isCurrent: () => true,
        findNote: (id) => (id === 'pn_ed1' ? note : null), getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => { confirmCalls++; return confirmAnswer; },
        onNoteUpdated: (n) => updated.push(n),
        onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {},
        onToast: () => {},
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_ed1', card);
      eq(editor.isEditing(), true);
      eq(editor.getEditingNoteId(), 'pn_ed1');
      eq(editor.isDirty(), false);
      const bodyEl = card.querySelector('.plr-sticky-body');
      must(bodyEl.classList.contains('editing'), '卡片正文未标记 editing');
      const editorEl = bodyEl._children[0];
      eq(editorEl.className, 'plr-sticky-editor');
      /* 固定子节点顺序：[0] textarea、[1] preview、[2] editbar、[3] msg；editbar 首个子节点是保存按钮 */
      eq(editorEl._children.length, 4);
      eq(editorEl._children[0].tagName, 'TEXTAREA');
      eq(editorEl._children[0].className, 'plr-sticky-edit');
      eq(editorEl._children[1].className, 'plr-sticky-preview');
      eq(editorEl._children[2].className, 'plr-sticky-editbar');
      eq(editorEl._children[3].className, 'plr-sticky-msg');
      eq(editorEl._children[2]._children[0].className, 'plr-sticky-save');
      eq(editorEl._children[2]._children[0].textContent, '保存');

      const editTa = editorEl._children[0];
      eq(editTa.value, 'hello');

      /* 再次点同一张卡片：只聚焦，不重建 DOM、不弹确认、不丢草稿 */
      editTa.value = 'hello draft';
      editor.beginEdit('pn_ed1', card);
      eq(confirmCalls, 0);
      must(bodyEl._children[0] === editorEl, '再次编辑重建了编辑器 DOM');
      eq(editTa.value, 'hello draft');

      /* 工具栏按钮：加粗按钮把选区包成 **...** */
      editTa.value = 'hello';
      editTa.selectionStart = 0;
      editTa.selectionEnd = 5;
      const boldBtn = editorEl._children[2]._children.find(c => c.textContent === '加粗');
      must(!!boldBtn, '缺少加粗工具按钮');
      boldBtn.onclick();
      eq(editTa.value, '**hello**');
      eq(editor.isDirty(), true);

      /* 快捷键：Ctrl+B/I/K 走同一套插入结果 */
      editTa.value = 'abc';
      editTa.selectionStart = 1;
      editTa.selectionEnd = 2;
      const eB = keyEvent('b', { ctrl: true });
      eq(editor.onKeyDown(eB), true);
      eq(eB.defaultPrevented, true);
      eq(editTa.value, 'a**b**c');

      editTa.value = 'abc';
      editTa.selectionStart = 1;
      editTa.selectionEnd = 2;
      eq(editor.onKeyDown(keyEvent('k', { meta: true })), true);
      eq(editTa.value, 'a[b](https://)c');

      /* Tab / Shift+Tab 缩进 */
      editTa.value = 'x\ny';
      editTa.selectionStart = 0;
      editTa.selectionEnd = 3;
      eq(editor.onKeyDown(keyEvent('Tab')), true);
      eq(editTa.value, '  x\n  y');
      editTa.selectionStart = 0;
      editTa.selectionEnd = 7;
      eq(editor.onKeyDown(keyEvent('Tab', { shift: true })), true);
      eq(editTa.value, 'x\ny');

      /* Esc 有改动：确认否 → 留在编辑器，DOM/草稿保留 */
      editTa.value = 'changed';
      confirmAnswer = false;
      const eEsc = keyEvent('Escape');
      eq(editor.onKeyDown(eEsc), true);
      eq(confirmCalls, 1);
      eq(editor.isEditing(), true);
      eq(editTa.value, 'changed');
      must(bodyEl._children[0] === editorEl, 'Esc 取消丢弃后编辑器 DOM 丢失');

      /* Ctrl+S 保存：PATCH 带 body/base；成功后关编辑器并回调更新 */
      editTa.value = 'saved body';
      const eS = keyEvent('s', { ctrl: true });
      eq(editor.onKeyDown(eS), true);
      eq(eS.defaultPrevented, true);
      await waitFor(() => updated.length === 1, 'Ctrl+S 保存');
      eq(patchBodies.length, 1);
      eq(patchBodies[0].body, 'saved body');
      eq(patchBodies[0].baseUpdatedAt, '2026-12-23T00:00:00.000Z');
      eq(patchBodies[0].baseContentHash, 'sha256:test-pn_ed1');
      eq(editor.isEditing(), false);
      eq(bodyEl.classList.contains('editing'), false);
      eq(updated[0].body, 'saved body');

      /* Esc 无改动：直接关闭，恢复卡片正文 */
      editor.beginEdit('pn_ed1', card);
      const ta2 = bodyEl._children[0]._children[0];
      eq(ta2.value, 'saved body');
      const beforeConfirms = confirmCalls;
      eq(editor.onKeyDown(keyEvent('Escape')), true);
      eq(confirmCalls, beforeConfirms);
      eq(editor.isEditing(), false);
      eq(bodyEl.classList.contains('editing'), false);
      must(/saved body/.test(bodyEl._html), '关闭后卡片正文未恢复：' + bodyEl._html);
    });
  });

  await ta('T-85 编辑器分栏预览与放大编辑（DOM 桩）：200ms 防抖刷新、预览切换、放大模态共享同一 draft 不换卡片 textarea 引用', async () => {
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const sched = makeScheduler();
      const anchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q' };
      const note = makeAnchoredNote('p_ed2', 'pn_ed2', '**hi**', anchor);
      const recovery = createLocalRecovery({ storage: makeLocalStorage(), setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched) });
      const editor = createEditorController({
        api: async () => { throw new Error('unexpected api'); },
        recovery: recovery,
        getPaperId: () => 'p_ed2', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true, onNoteUpdated: () => {}, onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_ed2', card);
      const bodyEl = card.querySelector('.plr-sticky-body');
      const editorEl = bodyEl._children[0];
      const editTa = editorEl._children[0];
      const preview = editorEl._children[1];
      const bar = editorEl._children[2];

      /* 纯预览切换（切片 1 保留） */
      const prevBtn = findBtn(bar, '预览');
      must(!!prevBtn, '缺少预览按钮');
      prevBtn.onclick();
      eq(preview.hidden, false);
      eq(editTa.hidden, true);
      must(/<strong>hi<\/strong>/.test(preview.innerHTML), '纯预览未渲染 Markdown：' + preview.innerHTML);
      eq(prevBtn.textContent, '编辑');
      prevBtn.onclick();
      eq(preview.hidden, true);
      eq(editTa.hidden, false);

      /* 分栏：正文与预览并排；输入后 200ms 防抖才刷新预览 */
      const splitBtn = findBtn(bar, '分栏');
      must(!!splitBtn, '缺少分栏按钮');
      splitBtn.onclick();
      eq(editTa.hidden, false);
      eq(preview.hidden, false);
      must(editorEl.classList.contains('split'), '分栏未加 split 类');
      editTa.value = '*draft*';
      fireInput(editTa);
      must(!/<em>draft<\/em>/.test(preview.innerHTML), '预览未防抖就刷新了');
      const delays = sched.delays();
      must(delays.includes(200), '预览防抖不是 200ms：' + JSON.stringify(delays));
      /* 执行挂起的预览定时器（可能还有草稿 1s 定时器） */
      for (let i = 0; i < 6 && sched.pending(); i++) {
        const d = sched.runNext();
        if (/<em>draft<\/em>/.test(preview.innerHTML)) break;
        void d;
      }
      must(/<em>draft<\/em>/.test(preview.innerHTML), '预览防抖后未刷新：' + preview.innerHTML);

      /* 放大编辑：模态建在 #plrDialogs（假 DOM 回退 body）；共享同一 draft，不改卡片 textarea 引用 */
      editor.openExpanded();
      const mask = b.dom.body._children.find(c => c.className === 'plr-editor-mask');
      must(!!mask, '放大模态未创建');
      const modal = mask._children[0];
      const expTa = modal._children.find(c => c.className === 'plr-editor-expanded-input');
      const expPreview = modal._children.find(c => c.className === 'plr-editor-expanded-preview');
      must(!!expTa && !!expPreview, '放大模态缺 textarea/preview');
      eq(expTa.value, '*draft*');
      expTa.value = '*expanded draft*';
      fireInput(expTa);
      eq(editTa.value, '*expanded draft*');
      must(bodyEl._children[0] === editorEl && editorEl._children[0] === editTa, '放大编辑替换了卡片 textarea 引用');
      eq(editor.getDraft().body, '*expanded draft*');
      /* 关闭放大模态：回到卡片同一 draft，卡片 ta 值保留 */
      editor.closeExpanded();
      eq(!!b.dom.body._children.find(c => c.className === 'plr-editor-mask'), false);
      eq(editTa.value, '*expanded draft*');
      eq(editor.getDraft().body, '*expanded draft*');
      must(editor.isEditing(), '关闭放大模态不应结束编辑');
      /* Esc 有改动仍先确认（放大关掉后留在编辑器） */
      editor.destroy();
    });
  });

  await ta('T-86 编辑草稿留存与恢复：草稿节流写/读/listDrafts/clearDraft、7 天过期、降级；openRecoveredDraft 不自动保存、保存走 409 对账', async () => {
    /* 1) recovery 草稿 API：节流写最新值、读/list/clear、7 天过期、降级不抛 */
    {
      const storage = makeLocalStorage();
      const sched = makeScheduler();
      let clock = 1000000;
      let degradedCalls = 0;
      const rec = createLocalRecovery({
        storage: storage, now: () => clock,
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
        onDegraded: () => { degradedCalls++; },
      });
      rec.scheduleDraft('p_d', 'pn_1', { body: 'v1', tags: ['a'], baseUpdatedAt: 'T1', baseContentHash: 'H1' });
      rec.scheduleDraft('p_d', 'pn_1', { body: 'v2', tags: ['b'], baseUpdatedAt: 'T1', baseContentHash: 'H1' });
      eq(storage.getItem(DRAFT_KEY_PREFIX + 'p_d.pn_1'), null);
      eq(sched.delays(), [RECOVERY_THROTTLE_MS]);
      sched.runNext();
      const raw = storage.getItem(DRAFT_KEY_PREFIX + 'p_d.pn_1');
      must(!!raw, '草稿节流后未写入');
      const saved = JSON.parse(raw);
      eq(saved.body, 'v2');
      eq(saved.tags, ['b']);
      eq(saved.baseUpdatedAt, 'T1');
      eq(saved.baseContentHash, 'H1');
      eq(typeof saved.savedAt, 'number');
      eq(rec.readDraft('p_d', 'pn_1').body, 'v2');
      const list = rec.listDrafts('p_d');
      eq(list.length, 1);
      eq(list[0].noteId, 'pn_1');
      eq(list[0].body, 'v2');
      rec.clearDraft('p_d', 'pn_1');
      eq(rec.readDraft('p_d', 'pn_1'), null);
      eq(storage.getItem(DRAFT_KEY_PREFIX + 'p_d.pn_1'), null);

      /* 7 天过期 */
      rec.writeDraft('p_d', 'pn_old', { body: 'old', baseUpdatedAt: 'T1', baseContentHash: 'H1' });
      eq(rec.listDrafts('p_d').length, 1);
      clock += RECOVERY_TTL_MS + 1;
      eq(rec.readDraft('p_d', 'pn_old'), null);
      eq(rec.listDrafts('p_d').length, 0);

      /* 降级：setItem 抛异常 → 只回调一次、不抛出 */
      const badStorage = makeLocalStorage();
      badStorage._setFail((op) => op === 'setItem');
      let deg = 0;
      const badRec = createLocalRecovery({
        storage: badStorage, now: () => 5000,
        setTimeout: sched.setTimeout.bind(sched), clearTimeout: sched.clearTimeout.bind(sched),
        onDegraded: () => { deg++; },
      });
      let threw = false;
      try {
        const ok = badRec.writeDraft('p_x', 'pn_x', { body: 'x', baseUpdatedAt: 'T', baseContentHash: 'H' });
        eq(ok, false);
        eq(badRec.isDegraded(), true);
        eq(badRec.readDraft('p_x', 'pn_x'), null);
        eq(badRec.listDrafts('p_x'), []);
      } catch (_) { threw = true; }
      eq(threw, false);
      eq(deg, 1);
      eq(badRec.scheduleDraft('p_x', 'pn_x', { body: 'y' }), undefined);
    }

    /* 2) 编辑器草稿上报、恢复打开（不自动保存）、保存走 409 对账 */
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const storage = makeLocalStorage();
      const recSched = makeScheduler();
      const recovery = createLocalRecovery({
        storage: storage, now: () => 2000000,
        setTimeout: recSched.setTimeout.bind(recSched), clearTimeout: recSched.clearTimeout.bind(recSched),
      });
      let note = makeAnchoredNote('p_d', 'pn_d', 'server v1', { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q' });
      note.tags = ['keep'];
      const sent = [];
      let patchResult = null;
      let getNoteCalls = 0;
      const api = async (path, opts) => {
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        sent.push({ path, method, body });
        if (path === '/api/paper-library/notes/pn_d' && method === 'PATCH') {
          if (patchResult) {
            const r = patchResult; patchResult = null;
            if (!r.ok) { const e = new Error(r.message || 'err'); e.status = r.status; if (r.code) e.code = r.code; throw e; }
            return r.data;
          }
          return { note: Object.assign({}, note, { body: body.body, tags: body.tags, updatedAt: 'T_next', contentHash: 'H_next' }) };
        }
        if (path === '/api/paper-library/notes/pn_d' && method === 'GET') {
          getNoteCalls++;
          return { note: Object.assign({}, note, { body: 'server v2', updatedAt: 'T2', contentHash: 'H2' }) };
        }
        throw new Error('unexpected ' + method + ' ' + path);
      };
      const updated = [];
      const editor = createEditorController({
        api: api, recovery: recovery,
        getPaperId: () => 'p_d', getSessionToken: () => 1, isCurrent: () => true,
        findNote: (id) => (id === 'pn_d' ? note : null), getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true, onNoteUpdated: (n) => updated.push(n), onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_d', card);
      const bodyEl = card.querySelector('.plr-sticky-body');
      const editTa = bodyEl._children[0]._children[0];
      editTa.value = 'draft v1';
      fireInput(editTa);
      editor.setTags(['tagA', 'tagB']);
      /* 节流：未到 1s 前 storage 无草稿 */
      eq(storage.getItem(DRAFT_KEY_PREFIX + 'p_d.pn_d'), null);
      eq(recSched.delays().includes(RECOVERY_THROTTLE_MS), true);
      recSched.runNext();
      const storedRaw = storage.getItem(DRAFT_KEY_PREFIX + 'p_d.pn_d');
      must(!!storedRaw, '编辑器有改动后未写草稿');
      const stored = JSON.parse(storedRaw);
      eq(stored.body, 'draft v1');
      eq(stored.tags, ['tagA', 'tagB']);
      eq(stored.baseUpdatedAt, note.updatedAt);
      eq(stored.baseContentHash, note.contentHash);
      must(typeof stored.savedAt === 'number', '草稿缺 savedAt');
      /* 确认丢弃：清草稿 */
      eq(editor.confirmDiscardIfNeeded(), true);
      eq(storage.getItem(DRAFT_KEY_PREFIX + 'p_d.pn_d'), null);
      eq(editor.isEditing(), false);

      /* 重新写入一份草稿，模拟刷新后 openRecoveredDraft */
      const draft = {
        body: 'recovered body', tags: ['r1'], baseUpdatedAt: 'T_old', baseContentHash: 'H_old', savedAt: 2000000,
      };
      const card2 = makeCard(b.dom.document);
      const before = sent.length;
      const okOpen = editor.openRecoveredDraft('pn_d', card2, draft);
      eq(okOpen, true);
      eq(sent.length, before, 'openRecoveredDraft 不应自动保存');
      eq(editor.isEditing(), true);
      eq(editor.isDirty(), true);
      eq(editor.getDraft(), {
        body: 'recovered body', tags: ['r1'], baseUpdatedAt: 'T_old', baseContentHash: 'H_old',
      });
      /* 保存走 409 对账：PATCH 带草稿保存的旧 base，409 后 GET 服务端版本进入 conflict */
      patchResult = { ok: false, status: 409, message: 'conflict' };
      const res = await editor.save();
      eq(res.status, 'conflict');
      eq(sent[before].method, 'PATCH');
      eq(sent[before].body.body, 'recovered body');
      eq(sent[before].body.baseUpdatedAt, 'T_old');
      eq(sent[before].body.baseContentHash, 'H_old');
      eq(getNoteCalls, 1);
      eq(editor.isEditing(), true);
      must(!!editor.getConflictView(), '409 后未进入冲突对比');
      eq(editor.getDraft().body, 'recovered body');
    });

    /* 3) 保存网络失败重试 3 次退避 500/1000/2000，用尽保留草稿；503 safe_state 不重试 */
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const storage = makeLocalStorage();
      const rec = createLocalRecovery({ storage: storage });
      let attempts = 0;
      const waits = [];
      const note = makeAnchoredNote('p_retry', 'pn_retry', 'orig', { page: 1 });
      const editor = createEditorController({
        api: async () => {
          attempts++;
          const e = new Error('down');
          e.status = 503;
          throw e;
        },
        recovery: rec,
        getPaperId: () => 'p_retry', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true, onNoteUpdated: () => {}, onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
        wait: async (ms) => { waits.push(ms); },
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_retry', card);
      const editTa = card.querySelector('.plr-sticky-body')._children[0]._children[0];
      editTa.value = 'will fail';
      fireInput(editTa);
      const r = await editor.save();
      eq(r.status, 'unsaved');
      eq(attempts, 4);
      eq(waits, [500, 1000, 2000]);
      eq(editor.isEditing(), true);
      eq(editor.getDraft().body, 'will fail');
      eq(JSON.parse(storage.getItem(DRAFT_KEY_PREFIX + 'p_retry.pn_retry')).body, 'will fail');
      /* safe_state 不重试 */
      let safeAttempts = 0;
      const editor2 = createEditorController({
        api: async () => {
          safeAttempts++;
          const e = new Error('safe'); e.status = 503; e.code = 'safe_state';
          throw e;
        },
        recovery: rec,
        getPaperId: () => 'p_retry', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true, onNoteUpdated: () => {}, onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
        wait: async () => { waits.push(-1); },
      });
      const card2 = makeCard(b.dom.document);
      editor2.beginEdit('pn_retry', card2);
      card2.querySelector('.plr-sticky-body')._children[0]._children[0].value = 'x';
      const r2 = await editor2.save();
      eq(r2.status, 'blocked');
      eq(r2.code, 'safe_state');
      eq(safeAttempts, 1);
      eq(waits, [500, 1000, 2000]);
    });
  });

  await ta('T-86 重开阅读器提示恢复草稿（DOM 桩）：恢复打开编辑器且不自动保存、保存后草稿清除；丢弃后清除', async () => {
    /* 场景 A：重开提示 → 恢复 → 编辑器载入草稿 → 保存清除草稿 */
    {
      const storage = makeLocalStorage();
      storage.setItem(DRAFT_KEY_PREFIX + 'p_dr.pn_dr', JSON.stringify({
        body: 'saved draft body', tags: ['draftTag'], baseUpdatedAt: 'T_srv', baseContentHash: 'H_srv', savedAt: Date.now(),
      }));
      await withFakeBrowser(async (b) => {
        require: {
          const paper = makePaper('p_dr', 'Draft paper');
          const note = Object.assign(makeSummaryNote('p_dr', 'pn_dr', 'server body'), {
            updatedAt: 'T_srv', contentHash: 'H_srv',
          });
          const layout = {
            schema: 'paper-layout/1', paper: 'p_dr',
            canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0',
          };
          const patches = [];
          globalThis.fetch = function (url, init) {
            url = String(url); init = init || {};
            const method = String(init.method || 'GET').toUpperCase();
            if (url === '/api/paper-library/papers/p_dr' && method === 'GET')
              return Promise.resolve(mkRes({
                paper, notes: [note], layout,
                links: [], linksUpdatedAt: 'T0', danglingLinkIds: [], linksCorrupt: false, layoutCorrupt: false,
              }));
            if (url === '/api/paper-library/papers/p_dr/layout' && method === 'PUT') {
              const body = JSON.parse(init.body);
              return Promise.resolve(mkRes({ layout: Object.assign({}, layout, { canvas: body.canvas, notes: body.notes, updatedAt: 'T_put' }) }));
            }
            if (url === '/api/paper-library/papers/p_dr/layout' && method === 'GET')
              return Promise.resolve(mkRes({ layout: layout }));
            if (url === '/api/paper-library/notes/pn_dr' && method === 'PATCH') {
              const body = JSON.parse(init.body);
              patches.push(body);
              return Promise.resolve(mkRes({
                note: Object.assign({}, note, { body: body.body, tags: body.tags || note.tags, updatedAt: 'T_new', contentHash: 'H_new' }),
              }));
            }
            return Promise.resolve(mkRes({ error: 'not found' }, 404));
          };
          const mod = await import('../src/paper-library.js?editor-t86-draft=' + Date.now());
          mod.openReader('p_dr');
          let readerEl = null;
          await waitFor(() => {
            readerEl = b.dom.body._children.find(c => c.className === 'plr-overlay');
            return !!readerEl && readerEl.querySelector('#plrTitle').textContent === 'Draft paper';
          }, 'reader loaded');
          const notices = readerEl.querySelector('#plrNotices');
          must(/pn_dr/.test(notices.innerHTML) && /恢复/.test(notices.innerHTML) && /丢弃/.test(notices.innerHTML),
            '重开未提示草稿恢复：' + notices.innerHTML);
          eq(patches.length, 0, '未点恢复前不应自动保存');
          notices.querySelector('[data-draft-restore="pn_dr"]').onclick();
          await waitFor(() => {
            const layer = readerEl.querySelector('#plrStickyLayer');
            return layer._children.length === 1 && layer._children[0].querySelector('.plr-sticky-body')._children.length === 1;
          }, 'recovered editor opened');
          const card = readerEl.querySelector('#plrStickyLayer')._children[0];
          const editorEl = card.querySelector('.plr-sticky-body')._children[0];
          const editTa = editorEl._children[0];
          eq(editTa.value, 'saved draft body');
          eq(patches.length, 0, '恢复草稿不应自动保存');
          /* 点击保存按钮：PATCH 带草稿的旧 base */
          editorEl._children[2]._children[0].onclick();
          await waitFor(() => patches.length === 1, 'save recovered draft');
          eq(patches[0].body, 'saved draft body');
          eq(patches[0].baseUpdatedAt, 'T_srv');
          eq(patches[0].baseContentHash, 'H_srv');
          eq(patches[0].tags, ['draftTag']);
          await waitFor(() => storage.getItem(DRAFT_KEY_PREFIX + 'p_dr.pn_dr') === null, 'draft cleared after save');
          await mod.closeReader();
          await drain(4);
        }
      }, { localStorage: storage });
    }
    /* 场景 B：选择丢弃 → 清除草稿、不自动打开编辑器、不再提示 */
    {
      const storage = makeLocalStorage();
      storage.setItem(DRAFT_KEY_PREFIX + 'p_dr2.pn_dr2', JSON.stringify({
        body: 'will discard', tags: [], baseUpdatedAt: 'T_srv', baseContentHash: 'H_srv', savedAt: Date.now(),
      }));
      await withFakeBrowser(async (b) => {
        const paper = makePaper('p_dr2', 'Draft discard paper');
        const note = Object.assign(makeSummaryNote('p_dr2', 'pn_dr2', 'server body'), {
          updatedAt: 'T_srv', contentHash: 'H_srv',
        });
        const layout = {
          schema: 'paper-layout/1', paper: 'p_dr2',
          canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, updatedAt: 'T0',
        };
        const patches = [];
        globalThis.fetch = function (url, init) {
          url = String(url); init = init || {};
          const method = String(init.method || 'GET').toUpperCase();
          if (url === '/api/paper-library/papers/p_dr2' && method === 'GET')
            return Promise.resolve(mkRes({
              paper, notes: [note], layout,
              links: [], linksUpdatedAt: 'T0', danglingLinkIds: [], linksCorrupt: false, layoutCorrupt: false,
            }));
          if (url === '/api/paper-library/papers/p_dr2/layout' && method === 'PUT')
            return Promise.resolve(mkRes({ layout: layout }));
          if (url === '/api/paper-library/papers/p_dr2/layout' && method === 'GET')
            return Promise.resolve(mkRes({ layout: layout }));
          if (url === '/api/paper-library/notes/pn_dr2' && method === 'PATCH') {
            patches.push(JSON.parse(init.body));
            return Promise.resolve(mkRes({ note }));
          }
          return Promise.resolve(mkRes({ error: 'not found' }, 404));
        };
        const mod = await import('../src/paper-library.js?editor-t86-discard=' + Date.now());
        mod.openReader('p_dr2');
        let readerEl = null;
        await waitFor(() => {
          readerEl = b.dom.body._children.find(c => c.className === 'plr-overlay');
          return !!readerEl && readerEl.querySelector('#plrTitle').textContent === 'Draft discard paper';
        }, 'reader loaded discard');
        const notices = readerEl.querySelector('#plrNotices');
        must(/pn_dr2/.test(notices.innerHTML), '丢弃用例缺草稿提示');
        notices.querySelector('[data-draft-discard="pn_dr2"]').onclick();
        eq(storage.getItem(DRAFT_KEY_PREFIX + 'p_dr2.pn_dr2'), null);
        must(!/pn_dr2/.test(notices.innerHTML), '丢弃后草稿提示未消失：' + notices.innerHTML);
        eq(readerEl.querySelector('#plrStickyLayer')._children.length, 0);
        eq(patches.length, 0);
        await mod.closeReader();
        await drain(3);
      }, { localStorage: storage });
    }
  });

  await ta('T-87 编辑冲突对比与另存：lineDiff 差异行 changed 标记与 >2000 行截断不高亮；getConflictView；resolveConflict use_server/overwrite/save_as_new 的请求与 payload；另存 POST 新笔记锚点/标签同原笔记', async () => {
    /* 1) lineDiff 纯函数 */
    const same = lineDiff('a\nb', 'a\nb');
    eq(same.truncated, false);
    eq(same.rows, [
      { remote: 'a', local: 'a', remoteNo: 1, localNo: 1, changed: false },
      { remote: 'b', local: 'b', remoteNo: 2, localNo: 2, changed: false },
    ]);
    const mod = lineDiff('a\nb\nc', 'a\nX\nc\nd');
    eq(mod.truncated, false);
    eq(mod.rows[0].changed, false);
    eq(mod.rows[1].remote, 'b');
    eq(mod.rows[1].local, null);
    eq(mod.rows[1].changed, true);
    eq(mod.rows[2].remote, null);
    eq(mod.rows[2].local, 'X');
    eq(mod.rows[2].changed, true);
    must(mod.rows.some(r => r.local === 'c' && r.remote === 'c' && r.changed === false), '相同行未对齐');
    must(mod.rows.some(r => r.local === 'd' && r.remote === null && r.changed === true), '仅本地新增行未标记');
    const addTail = lineDiff('a', 'a\nb');
    eq(addTail.rows[1], { remote: null, local: 'b', remoteNo: null, localNo: 2, changed: true });

    const rHead = [], lHead = [];
    for (let i = 1; i <= 2005; i++) {
      rHead.push('line ' + i);
      lHead.push(i === 4 || i === 2004 ? 'changed ' + i : 'line ' + i);
    }
    const big = lineDiff(rHead.join('\n'), lHead.join('\n'), { maxLines: 2000 });
    eq(big.truncated, true);
    must(big.rows.filter(r => r.changed).length === 2, '前 2000 行差异行数不对：' + big.rows.filter(r => r.changed).length);
    const beyond = big.rows.filter(r => (r.remoteNo || 0) > 2000 || (r.localNo || 0) > 2000);
    eq(beyond.length, 5);
    must(beyond.every(r => r.changed === false), '超过 2000 的行不应高亮');
    must(beyond.some(r => r.remote === 'line 2004' && r.local === 'changed 2004' && r.changed === false),
      '超出上限的对应行未按行号并排');

    /* 2) payload 生成器 */
    eq(buildPatchPayload({ body: 'b', tags: ['t'] }, { baseUpdatedAt: 'T', baseContentHash: 'H' }),
      { body: 'b', tags: ['t'], baseUpdatedAt: 'T', baseContentHash: 'H' });
    eq(buildPatchPayload({ body: 'b' }, { baseUpdatedAt: 'T', baseContentHash: 'H' }),
      { body: 'b', baseUpdatedAt: 'T', baseContentHash: 'H' });
    const saNote = { type: 'anchored', anchor: { page: 2, rects: [[0, 0, 1, 1]] }, tags: ['orig'] };
    /* T-87：另存正文是草稿，锚点与标签同原笔记（不是草稿标签） */
    eq(buildSaveAsPayload(saNote, { body: 'local', tags: ['new'] }), {
      type: 'anchored', anchor: { page: 2, rects: [[0, 0, 1, 1]] }, tags: ['orig'], body: 'local',
    });
    eq(buildSaveAsPayload(saNote, { body: 'local' }), {
      type: 'anchored', anchor: { page: 2, rects: [[0, 0, 1, 1]] }, tags: ['orig'], body: 'local',
    });

    /* 3) 冲突三选一：use_server / overwrite / save_as_new（含 422 保留 conflict） */
    async function runConflictCase(action) {
      let result = null;
      await withFakeBrowser(async (b) => {
        const { createEditorController } = await import('../src/paper-editor.js');
        const paperId = 'p_cf';
        const anchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'quote' };
        let note = makeAnchoredNote(paperId, 'pn_cf', 'a\nb\nc', anchor);
        note.tags = ['orig'];
        const serverNote = Object.assign({}, note, {
          body: 'a\nB\nc', tags: ['orig'], updatedAt: 'T2', contentHash: 'H2',
        });
        const calls = [];
        let postMode = 'ok';
        const api = async (path, opts) => {
          const method = String((opts && opts.method) || 'GET').toUpperCase();
          const body = opts && opts.body ? JSON.parse(opts.body) : null;
          calls.push({ path, method, body });
          if (path === '/api/paper-library/notes/pn_cf' && method === 'PATCH') {
            if (body.baseUpdatedAt === 'T1') {
              const e = new Error('conflict');
              e.status = 409; e.code = 'content_hash_mismatch';
              e.serverVersion = { updatedAt: 'T2', contentHash: 'H2' };
              throw e;
            }
            if (body.baseUpdatedAt === 'T2') {
              return { note: Object.assign({}, serverNote, { body: body.body, tags: body.tags, updatedAt: 'T3', contentHash: 'H3' }) };
            }
            const e2 = new Error('conflict again'); e2.status = 409; e2.code = 'content_hash_mismatch';
            e2.serverVersion = { updatedAt: 'T2', contentHash: 'H2' };
            throw e2;
          }
          if (path === '/api/paper-library/notes/pn_cf') return { note: serverNote };
          if (path === '/api/paper-library/papers/p_cf/notes' && method === 'POST') {
            if (postMode === '422') {
              const e = new Error('PDF 论文的笔记必须有锚点'); e.status = 422; e.code = 'note_anchor_required';
              throw e;
            }
            return { note: Object.assign({}, note, { id: 'pn_cf_new', body: body.body, tags: body.tags }) };
          }
          throw new Error('unexpected ' + method + ' ' + path);
        };
        const events = [];
        const storage = makeLocalStorage();
        const recSched = makeScheduler();
        const recovery = createLocalRecovery({
          storage: storage,
          setTimeout: recSched.setTimeout.bind(recSched),
          clearTimeout: recSched.clearTimeout.bind(recSched),
        });
        const editor = createEditorController({
          api: api, recovery: recovery,
          getPaperId: () => paperId, getSessionToken: () => 1, isCurrent: () => true,
          findNote: (id) => (id === 'pn_cf' ? note : (id === 'pn_cf_new' ? Object.assign({}, note, { id: 'pn_cf_new' }) : null)),
          getNotes: () => [note], hasPdf: () => true,
          confirmDiscard: () => true,
          onNoteUpdated: (n) => { events.push(['updated', n]); note = n; },
          onNoteCreated: (n) => events.push(['created', n]),
          onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
        });
        const card = makeCard(b.dom.document);
        editor.beginEdit('pn_cf', card);
        const bodyEl = card.querySelector('.plr-sticky-body');
        const editorEl = bodyEl._children[0];
        const editTa = editorEl._children[0];
        editTa.value = 'a\nlocal draft\nc';
        fireInput(editTa);
        editor.setTags(['tagLocal']);
        /* 推进草稿节流定时器：确认冲突前草稿确实写进了 localStorage */
        recSched.runNext();
        const draftKey = DRAFT_KEY_PREFIX + 'p_cf.pn_cf';
        const draftBefore = storage.getItem(draftKey);
        must(!!draftBefore, '冲突前草稿未写入 localStorage');
        const r = await editor.save();
        eq(r.status, 'conflict');
        eq(r.serverNote.body, 'a\nB\nc');
        const view = editor.getConflictView();
        must(!!view && view.truncated === false, 'getConflictView 缺失');
        must(view.rows.some(row => row.changed && row.remote === 'B'), '冲突对比未标出服务端差异行');
        must(view.rows.some(row => row.changed && row.local === 'local draft'), '冲突对比未标出本地差异行');
        /* 冲突面板渲染进 msg：差异行带 changed 类 */
        const msg = editorEl._children[3];
        const wrap = msg._children[0];
        must(!!wrap && wrap.className === 'plr-editor-conflict', '冲突对比面板未渲染');
        const rowsHost = wrap._children.find(c => c.className === 'plr-conflict-rows');
        must(!!rowsHost && rowsHost._children.some(r => /changed/.test(r.className)), '冲突面板差异行无标记');

        if (action === 'save_as_new_422') {
          postMode = '422';
          const r422 = await editor.resolveConflict('save_as_new');
          eq(r422.status, 'rejected');
          eq(editor.isEditing(), true);
          eq(editor.getDraft().body, 'a\nlocal draft\nc');
          must(!!editor.getConflictView(), '另存 422 后冲突态丢失');
          result = {
            calls, events, editorStill: editor.isEditing(), draft: editor.getDraft(),
            draftBefore: draftBefore, storageAfter: storage.getItem(draftKey),
          };
          editor.destroy();
          return;
        }
        const res = await editor.resolveConflict(action);
        result = {
          calls, events, res, editorStill: editor.isEditing(), draft: editor.getDraft(),
          draftBefore: draftBefore, storageAfter: storage.getItem(draftKey),
        };
        editor.destroy();
      });
      return result;
    }

    const serverRes = await runConflictCase('use_server');
    eq(serverRes.res.ok, true);
    eq(serverRes.res.status, 'saved');
    eq(serverRes.res.note.body, 'a\nB\nc');
    eq(JSON.parse(serverRes.draftBefore).body, 'a\nlocal draft\nc');
    eq(serverRes.editorStill, false);
    must(serverRes.events.some(e => e[0] === 'updated' && e[1].body === 'a\nB\nc'), 'use_server 未回调 onNoteUpdated');
    eq(serverRes.calls.filter(c => c.method === 'PATCH').length, 1, 'use_server 不应重发 PATCH');
    eq(serverRes.calls.some(c => c.method === 'POST'), false);
    eq(serverRes.storageAfter, null, 'use_server 应丢弃本地草稿');

    const ovRes = await runConflictCase('overwrite');
    eq(ovRes.res.ok, true);
    eq(ovRes.res.status, 'saved');
    const ovPatch = ovRes.calls.filter(c => c.method === 'PATCH')[1];
    must(!!ovPatch, 'overwrite 未发第二次 PATCH');
    eq(ovPatch.body.body, 'a\nlocal draft\nc');
    eq(ovPatch.body.tags, ['tagLocal']);
    eq(ovPatch.body.baseUpdatedAt, 'T2');
    eq(ovPatch.body.baseContentHash, 'H2');
    eq(ovRes.res.note.body, 'a\nlocal draft\nc');
    eq(ovRes.editorStill, false);
    must(ovRes.events.some(e => e[0] === 'updated' && e[1].body === 'a\nlocal draft\nc'), 'overwrite 未回调更新');
    eq(ovRes.storageAfter, null);

    const saRes = await runConflictCase('save_as_new');
    eq(saRes.res.ok, true);
    eq(saRes.res.status, 'saved');
    const postCall = saRes.calls.find(c => c.method === 'POST');
    must(!!postCall, 'save_as_new 未发 POST');
    eq(postCall.path, '/api/paper-library/papers/p_cf/notes');
    eq(postCall.body, {
      type: 'anchored',
      anchor: { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'quote' },
      tags: ['orig'],
      body: 'a\nlocal draft\nc',
    });
    eq(saRes.res.note.id, 'pn_cf_new');
    labelEvents: {
      must(saRes.events.some(e => e[0] === 'created' && e[1].id === 'pn_cf_new'), '另存未回调 onNoteCreated');
      must(!saRes.events.some(e => e[0] === 'updated'), '另存不应覆盖原笔记');
    }
    eq(saRes.editorStill, false);
    eq(saRes.storageAfter, null);

    const sa422 = await runConflictCase('save_as_new_422');
    eq(sa422.editorStill, true);
    eq(sa422.draft.body, 'a\nlocal draft\nc');
    eq(sa422.events.some(e => e[0] === 'created'), false);
    must(!!sa422.storageAfter, '另存 422 应保留本地草稿');

    /* 4) overwrite 带 serverVersion 新 base 成功（直接构建 conflict 后走覆盖） */
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const note = makeAnchoredNote('p_ov', 'pn_ov', 'old', { page: 1 });
      const calls = [];
      const updated = [];
      const editor = createEditorController({
        api: async (path, opts) => {
          const method = String((opts && opts.method) || 'GET').toUpperCase();
          const body = opts && opts.body ? JSON.parse(opts.body) : null;
          calls.push({ path, method, body });
          if (method === 'PATCH') {
            if (calls.filter(c => c.method === 'PATCH').length === 1) {
              const e = new Error('conflict'); e.status = 409; e.serverVersion = { updatedAt: 'T9', contentHash: 'H9' };
              throw e;
            }
            return { note: Object.assign({}, note, { body: body.body, updatedAt: 'T10', contentHash: 'H10' }) };
          }
          if (method === 'GET') return { note: Object.assign({}, note, { body: 'remote', updatedAt: 'T9', contentHash: 'H9' }) };
          throw new Error('unexpected');
        },
        recovery: createLocalRecovery({ storage: makeLocalStorage() }),
        getPaperId: () => 'p_ov', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true, onNoteUpdated: (n) => updated.push(n), onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_ov', card);
      const editTa = card.querySelector('.plr-sticky-body')._children[0]._children[0];
      editTa.value = 'local';
      fireInput(editTa);
      eq((await editor.save()).status, 'conflict');
      const ov = await editor.resolveConflict('overwrite');
      eq(ov.ok, true);
      const patches = calls.filter(c => c.method === 'PATCH');
      eq(patches.length, 2);
      eq(patches[1].body.baseUpdatedAt, 'T9');
      eq(patches[1].body.baseContentHash, 'H9');
      eq(updated[0].body, 'local');
    });
  });

  await ta('T-88 改标签编辑器：setTags 后 save 的 PATCH 携带 tags，服务端 422 保留草稿', async () => {
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const storage = makeLocalStorage();
      const recSched = makeScheduler();
      const recovery = createLocalRecovery({
        storage: storage, now: () => 9000,
        setTimeout: recSched.setTimeout.bind(recSched), clearTimeout: recSched.clearTimeout.bind(recSched),
      });
      let note = makeAnchoredNote('p_tag', 'pn_tag', 'body', { page: 1 });
      note.tags = ['old'];
      const patches = [];
      let reject422 = false;
      const api = async (path, opts) => {
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        if (path === '/api/paper-library/notes/pn_tag' && method === 'PATCH') {
          const body = JSON.parse(opts.body);
          patches.push(body);
          if (reject422) {
            const e = new Error('note.tags 必须是字符串数组'); e.status = 422;
            throw e;
          }
          note = Object.assign({}, note, { body: body.body, tags: body.tags, updatedAt: 'T2', contentHash: 'H2' });
          return { note: note };
        }
        throw new Error('unexpected');
      };
      const updated = [];
      const editor = createEditorController({
        api: api, recovery: recovery,
        getPaperId: () => 'p_tag', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true, onNoteUpdated: (n) => updated.push(n), onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_tag', card);
      const bodyEl = card.querySelector('.plr-sticky-body');
      const editorEl = bodyEl._children[0];
      const tagsIn = editorEl._children[2]._children.find(c => c.tagName === 'INPUT');
      must(!!tagsIn, '编辑器缺标签输入');
      eq(tagsIn.value, 'old');
      editor.setTags(['alpha', 'beta']);
      eq(editor.isDirty(), true);
      eq(editor.getDraft().tags, ['alpha', 'beta']);
      eq(tagsIn.value, 'alpha, beta');
      /* 直接改标签输入也会标记 dirty 并写入草稿 */
      tagsIn.value = 'from, input';
      fireInput(tagsIn);
      eq(editor.getDraft().tags, ['from', 'input']);
      recSched.runNext();
      eq(JSON.parse(storage.getItem(DRAFT_KEY_PREFIX + 'p_tag.pn_tag')).tags, ['from', 'input']);
      editor.setTags(['alpha', 'beta']);
      const ok = await editor.save();
      eq(ok.ok, true);
      eq(patches[0].body, 'body');
      eq(patches[0].tags, ['alpha', 'beta']);
      eq(updated[0].tags, ['alpha', 'beta']);
      eq(editor.isEditing(), false);
      eq(storage.getItem(DRAFT_KEY_PREFIX + 'p_tag.pn_tag'), null);

      /* 422：保留草稿并保持编辑态（可修正后再保存） */
      reject422 = true;
      editor.beginEdit('pn_tag', card);
      const ta2 = bodyEl._children[0]._children[0];
      ta2.value = 'body 422';
      fireInput(ta2);
      editor.setTags(['bad', 'tag']);
      recSched.runNext();
      const r422 = await editor.save();
      eq(r422.status, 'rejected');
      eq(r422.code, undefined);
      eq(editor.isEditing(), true);
      eq(editor.getDraft().body, 'body 422');
      eq(editor.getDraft().tags, ['bad', 'tag']);
      const savedDraft = JSON.parse(storage.getItem(DRAFT_KEY_PREFIX + 'p_tag.pn_tag'));
      eq(savedDraft.body, 'body 422');
      eq(savedDraft.tags, ['bad', 'tag']);
      must(!!patches[1].tags && patches[1].tags.join(',') === 'bad,tag', '422 请求未携带 tags');
    });
  });

  await ta('T-89 改锚点：beginReanchor/applyReanchor 发 PATCH {anchor,baseUpdatedAt,baseContentHash}，成功更新锚点与 base 且保留草稿正文，越界 422 保留原锚点与草稿', async () => {
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const storage = makeLocalStorage();
      const recSched = makeScheduler();
      const recovery = createLocalRecovery({
        storage: storage, now: () => 7000,
        setTimeout: recSched.setTimeout.bind(recSched), clearTimeout: recSched.clearTimeout.bind(recSched),
      });
      const oldAnchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'old quote' };
      const newAnchor = { page: 3, rects: [[0.2, 0.3, 0.5, 0.4]], quote: 'new quote' };
      let note = makeAnchoredNote('p_ra', 'pn_ra', 'server body', oldAnchor);
      note.tags = ['origTag'];
      const calls = [];
      let rejectPage = null;
      const api = async (path, opts) => {
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        const body = opts && opts.body ? JSON.parse(opts.body) : null;
        calls.push({ path, method, body });
        if (path === '/api/paper-library/notes/pn_ra' && method === 'PATCH') {
          if (rejectPage != null) {
            if (body.anchor && typeof body.anchor.page === 'number') {
              const e = new Error('anchor.page 超过 PDF 页数（2）');
              e.status = 422; e.code = 'anchor_out_of_range';
              throw e;
            }
          }
          const next = Object.assign({}, note, {
            anchor: body.anchor, updatedAt: 'T2', contentHash: 'H2',
          });
          return { note: next };
        }
        if (path === '/api/paper-library/notes/pn_ra') {
          return { note: Object.assign({}, note, { anchor: newAnchor, updatedAt: 'T2', contentHash: 'H2' }) };
        }
        throw new Error('unexpected ' + method + ' ' + path);
      };
      const events = { req: 0, cancel: 0, updated: [], toasts: [] };
      const editor = createEditorController({
        api: api, recovery: recovery,
        getPaperId: () => 'p_ra', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true,
        onNoteUpdated: (n, o) => events.updated.push({ n, o }),
        onNoteCreated: () => {},
        onReanchorRequest: () => { events.req++; },
        onReanchorCancel: () => { events.cancel++; },
        onToast: (text, kind) => { events.toasts.push({ text, kind }); },
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_ra', card);
      const bodyEl = card.querySelector('.plr-sticky-body');
      const editorEl = bodyEl._children[0];
      const editTa = editorEl._children[0];
      editTa.value = 'draft body kept';
      fireInput(editTa);
      editor.setTags(['draftTag']);
      recSched.runNext();

      /* 点「改锚点」：进入等待选区，不立刻发请求 */
      const reBtn = findBtn(editorEl._children[2], '改锚点');
      must(!!reBtn, '编辑器缺改锚点按钮');
      reBtn.onclick();
      eq(events.req, 1);
      eq(calls.length, 0);
      /* 取消改锚点 */
      editor.cancelReanchor();
      eq(events.cancel, 1);

      /* 成功：PATCH 只带 anchor + base，不带 body/tags；成功后更新锚点与 base，保留草稿正文/标签 */
      editor.beginReanchor();
      eq(events.req, 2);
      const res = await editor.applyReanchor(newAnchor);
      eq(res.ok, true);
      eq(res.status, 'saved');
      eq(calls.length, 1);
      eq(calls[0].method, 'PATCH');
      eq(calls[0].path, '/api/paper-library/notes/pn_ra');
      eq(Object.keys(calls[0].body).sort(), ['anchor', 'baseContentHash', 'baseUpdatedAt']);
      eq(calls[0].body.anchor, newAnchor);
      eq(calls[0].body.baseUpdatedAt, '2026-12-23T00:00:00.000Z');
      eq(calls[0].body.baseContentHash, 'sha256:test-pn_ra');
      eq(note.anchor, newAnchor);
      eq(editor.isEditing(), true);
      eq(editor.isDirty(), true);
      eq(editor.getDraft().body, 'draft body kept');
      eq(editor.getDraft().tags, ['draftTag']);
      eq(editor.getDraft().baseUpdatedAt, 'T2');
      eq(editor.getDraft().baseContentHash, 'H2');
      /* 草稿存储的基准也随之更新，恢复后仍按新 base 对账 */
      eq(JSON.parse(storage.getItem(DRAFT_KEY_PREFIX + 'p_ra.pn_ra')).baseUpdatedAt, 'T2');

      /* 再试越界页号：422 → 保留原锚点与草稿，编辑态保留 */
      rejectPage = true;
      const beforeCalls = calls.length;
      const badAnchor = { page: 99, quote: 'out of range' };
      const r422 = await editor.applyReanchor(badAnchor);
      eq(r422.status, 'rejected');
      eq(r422.code, 'anchor_out_of_range');
      eq(calls.length, beforeCalls + 1, '422 不应重试');
      eq(note.anchor, newAnchor);
      eq(editor.getDraft().anchor, undefined);
      eq(editor.getDraft().body, 'draft body kept');
      eq(editor.getDraft().tags, ['draftTag']);
      eq(editor.getDraft().baseUpdatedAt, 'T2');
      eq(editor.getDraft().baseContentHash, 'H2');
      eq(editor.isEditing(), true);
      must(/改锚点失败/.test(editorEl._children[3].textContent || ''), '422 未显示失败提示');
      rejectPage = null;

      /* 无 PDF 时 beginReanchor 不进入改锚点，只提示 */
      editor.destroy();
    });

    /* 无 PDF 路径 */
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const note = makeSummaryNote('p_nopdf', 'pn_nopdf', 'summary');
      let requested = 0; const toasts = [];
      const editor = createEditorController({
        api: async () => { throw new Error('no request expected'); },
        recovery: createLocalRecovery({ storage: makeLocalStorage() }),
        getPaperId: () => 'p_nopdf', getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => false,
        confirmDiscard: () => true, onNoteUpdated: () => {}, onNoteCreated: () => {},
        onReanchorRequest: () => { requested++; }, onReanchorCancel: () => {},
        onToast: (text, kind) => toasts.push({ text, kind }),
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_nopdf', card);
      editor.beginReanchor();
      eq(requested, 0);
      must(toasts.some(t => /PDF/.test(t.text)), '无 PDF 改锚点未提示');
    });
  });
  await ta('T-87 冲突对比 2000 行大文本不冻结：无公共行快速路径输出与 LCS 等价（先服务端后草稿 4000 行），耗时不再走平方级 DP', () => {
    const remote = [];
    const local = [];
    for (let i = 1; i <= 2000; i++) {
      remote.push('REMOTE V3 line ' + String(i).padStart(4, '0') + ' payload for 2000 line conflict diff test.');
      local.push('LOCAL DRAFT line ' + String(i).padStart(4, '0') + ' payload for 2000 line conflict diff test.');
    }
    const t0 = Date.now();
    const diff = lineDiff(remote.join('\n'), local.join('\n'), { maxLines: 2000 });
    const elapsed = Date.now() - t0;
    eq(diff.truncated, false);
    eq(diff.rows.length, 4000, '2000 行全不同的对比应产出 4000 行');
    eq(diff.rows.filter(r => r.changed).length, 4000);
    eq(diff.rows[0], { remote: remote[0], local: null, remoteNo: 1, localNo: null, changed: true });
    eq(diff.rows[1999], { remote: remote[1999], local: null, remoteNo: 2000, localNo: null, changed: true });
    eq(diff.rows[2000], { remote: null, local: local[0], remoteNo: null, localNo: 1, changed: true });
    eq(diff.rows[3999], { remote: null, local: local[1999], remoteNo: null, localNo: 2000, changed: true });
    must(elapsed < 80, '2000×2000 全异行对比不应走平方级 DP（耗时 ' + elapsed + 'ms，原 143ms）');
  });

  await ta('T-87 冲突对比 2000 行分块渲染（DOM 桩）：4000 行按 100 行一块写入 content-visibility 块、标签转义、一次对比结果复用', async () => {
    await withFakeBrowser(async (b) => {
      const { createEditorController } = await import('../src/paper-editor.js');
      const paperId = 'p_big';
      const anchor = { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'q' };
      const remoteLines = [];
      const localLines = [];
      for (let i = 1; i <= 2000; i++) {
        remoteLines.push('REMOTE V3 line ' + String(i).padStart(4, '0') + ' payload for 2000 line conflict diff test.');
        localLines.push('LOCAL DRAFT line ' + String(i).padStart(4, '0') + ' payload <b>x</b> ' + i);
      }
      let note = makeAnchoredNote(paperId, 'pn_big', localLines.join('\n'), anchor);
      const serverNote = Object.assign({}, note, {
        body: remoteLines.join('\n'), updatedAt: 'T2', contentHash: 'H2',
      });
      let gets = 0;
      const api = async (path, opts) => {
        const method = String((opts && opts.method) || 'GET').toUpperCase();
        if (path === '/api/paper-library/notes/pn_big' && method === 'PATCH') {
          const e = new Error('conflict');
          e.status = 409; e.code = 'content_hash_mismatch';
          e.serverVersion = { updatedAt: 'T2', contentHash: 'H2' };
          throw e;
        }
        if (path === '/api/paper-library/notes/pn_big' && method === 'GET') {
          gets++;
          return { note: serverNote };
        }
        throw new Error('unexpected ' + method + ' ' + path);
      };
      const updated = [];
      const editor = createEditorController({
        api: api, recovery: createLocalRecovery({ storage: makeLocalStorage() }),
        getPaperId: () => paperId, getSessionToken: () => 1, isCurrent: () => true,
        findNote: () => note, getNotes: () => [note], hasPdf: () => true,
        confirmDiscard: () => true,
        onNoteUpdated: (n) => updated.push(n), onNoteCreated: () => {},
        onReanchorRequest: () => {}, onReanchorCancel: () => {}, onToast: () => {},
      });
      const card = makeCard(b.dom.document);
      editor.beginEdit('pn_big', card);
      const bodyEl = card.querySelector('.plr-sticky-body');
      const editorEl = bodyEl._children[0];
      const msg = editorEl._children[3];
      const t0 = Date.now();
      const res = await editor.save();
      const elapsed = Date.now() - t0;
      eq(res.status, 'conflict');
      eq(gets, 1);
      const view = editor.getConflictView();
      must(!!view && view.rows.length === 4000, 'getConflictView 应返回 4000 行');
      const wrap = msg._children[0];
      must(!!wrap && wrap.className === 'plr-editor-conflict', '冲突面板未渲染');
      const rowsHost = wrap._children.find(c => c.className === 'plr-conflict-rows');
      must(!!rowsHost, '缺冲突行容器');
      const html = rowsHost._html || '';
      eq((html.match(/class="plr-conflict-chunk"/g) || []).length, 40, '4000 行应按 100 行一块分成 40 个 content-visibility 块');
      eq((html.match(/class="plr-conflict-row changed"/g) || []).length, 4000, '4000 个差异行');
      eq((html.match(/data-changed="1"/g) || []).length, 4000, '差异行应带 data-changed=1');
      eq((html.match(/plr-conflict-cell plr-conflict-remote changed/g) || []).length, 4000, '每行应有服务端侧单元格');
      eq((html.match(/plr-conflict-cell plr-conflict-local changed/g) || []).length, 4000, '每行应有草稿侧单元格');
      must(html.includes(remoteLines[0]), '缺少首行服务端文本');
      must(html.includes('LOCAL DRAFT line 2000 payload &lt;b&gt;x&lt;/b&gt; 2000'), '缺少末行草稿文本或未转义');
      must(!html.includes('<b>x</b>'), '用户文本未转义，泄漏进冲突 HTML');
      must(elapsed < 1500, '2000 行冲突渲染不应长时间阻塞（' + elapsed + 'ms）');
      editor.destroy();
    });
  });

}
