/* 切片 2 待存连线队列（D-43）：
   T-95 迁移表 16 行 + 对账表 10 行逐行用例；T-96 随机序列不变量；
   D-43 三个已知缺陷的回归（恢复在途关闭、临时连线后续改在对账时被当目标已删、
   结果不明的改删对账发现被别人改过后仍自动用旧 base 重发）。
   全部用假服务端（逐次请求结果与读内容可控）与可控时钟；不碰真实 localStorage 数据。 */
import { createLinkSaver, parseRecoveryLinks, LINK_MAX_RETRIES, linkRetryDelay } from '../src/paper-links-save.js';
import { createLinksUI } from '../src/paper-links-ui.js';
import {
  tick, drain, deferred, mkRes, makePaper, makeSummaryNote, makeLocalStorage, withFakeBrowser,
} from './helpers-paper-ui.mjs';

function clone(x) { return x == null ? x : JSON.parse(JSON.stringify(x)); }
function must(cond, msg) { if (!cond) throw new Error(msg || '断言失败'); }
async function waitFor(pred, ms) {
  const end = Date.now() + (ms || 1500);
  while (Date.now() < end) {
    if (pred()) return true;
    await new Promise(r => setTimeout(r, 10));
  }
  return !!pred();
}
function findByClass(root, cls) {
  const out = [];
  (function walk(el) {
    if (!el) return;
    if (el.className && String(el.className).split(/\s+/).includes(cls)) out.push(el);
    (el._children || []).forEach(walk);
  })(root);
  return out;
}

function makeErr(status, code, extra) {
  const e = new Error((extra && extra.message) || code || (status != null ? 'HTTP ' + status : 'error'));
  if (status != null) e.status = status;
  if (code != null) e.code = code;
  if (extra && typeof extra === 'object') {
    Object.keys(extra).forEach(k => { if (k !== 'message' && k !== 'status' && k !== 'code') e[k] = extra[k]; });
    if (extra.message) e.message = extra.message;
  }
  return e;
}
function link(id, from, to, type, label, updatedAt) {
  return {
    id, from, to, type: type || 'supports', label: label == null ? '' : label,
    createdAt: 'C1', updatedAt: updatedAt || 'L1',
  };
}

function makeHarness(opts) {
  opts = opts || {};
  const s = {
    links: (opts.links || []).map(clone),
    updatedAt: opts.updatedAt || 'T1',
  };
  const calls = [];
  const toasts = [];
  const waits = [];
  const createQ = (opts.create || []).slice();
  const updateQ = (opts.update || []).slice();
  const deleteQ = (opts.delete || []).slice();
  const readQ = (opts.read || []).slice();
  let clock = opts.clock == null ? 1000000 : opts.clock;
  let timeSeq = 0;
  let idSeq = 0;
  let createN = 0, updateN = 0, deleteN = 0, readN = 0;
  let saverRef = null;

  function nextUpdatedAt(prefix) {
    timeSeq++;
    return (prefix || 'T') + timeSeq;
  }
  function normalize(v) {
    if (v && v.__error) throw makeErr(v.__error.status, v.__error.code, v.__error);
    return v;
  }
  function invoke(fn, args) {
    let out;
    try { out = typeof fn === 'function' ? fn.apply(null, args) : fn; }
    catch (e) { return Promise.reject(e); }
    return Promise.resolve(out).then(normalize);
  }
  function fallbackCreate(payload) {
    idSeq++;
    const l = {
      id: 'l_new_' + idSeq, from: payload.from, to: payload.to,
      type: payload.type, label: payload.label == null ? '' : payload.label,
      createdAt: 'C' + idSeq, updatedAt: 'L' + idSeq,
    };
    s.links.push(clone(l));
    s.updatedAt = nextUpdatedAt('T');
    return { link: clone(l), updatedAt: s.updatedAt };
  }
  function fallbackUpdate(id, body) {
    const idx = s.links.findIndex(l => l.id === id);
    if (idx < 0) throw makeErr(404, 'not_found');
    if (body.baseUpdatedAt !== s.updatedAt)
      throw makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: s.updatedAt } });
    const next = clone(s.links[idx]);
    if (body.type !== undefined) next.type = body.type;
    if (body.label !== undefined) next.label = body.label;
    next.updatedAt = 'L' + (++idSeq);
    s.links[idx] = next;
    s.updatedAt = nextUpdatedAt('T');
    return { link: clone(next), updatedAt: s.updatedAt };
  }
  function fallbackDelete(id, body) {
    const idx = s.links.findIndex(l => l.id === id);
    if (idx < 0) throw makeErr(404, 'not_found');
    if (body.baseUpdatedAt !== s.updatedAt)
      throw makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: s.updatedAt } });
    const removed = s.links.splice(idx, 1)[0];
    s.updatedAt = nextUpdatedAt('T');
    return { deleted: true, link: clone(removed), updatedAt: s.updatedAt };
  }
  function ctxOf() {
    return { s, calls, toasts, saver: saverRef, get clock() { return clock; } };
  }
  const deps = {
    createLink(pid, payload) {
      const i = createN++;
      calls.push({ kind: 'create', pid, request: clone(payload) });
      if (i < createQ.length) return invoke(createQ[i], [clone(payload), ctxOf()]);
      return Promise.resolve().then(() => normalize(fallbackCreate(payload)));
    },
    updateLink(id, body) {
      const i = updateN++;
      calls.push({ kind: 'update', id, body: clone(body) });
      if (i < updateQ.length) return invoke(updateQ[i], [id, clone(body), ctxOf()]);
      return Promise.resolve().then(() => normalize(fallbackUpdate(id, body)));
    },
    deleteLink(id, body) {
      const i = deleteN++;
      calls.push({ kind: 'delete', id, body: clone(body) });
      if (i < deleteQ.length) return invoke(deleteQ[i], [id, clone(body), ctxOf()]);
      return Promise.resolve().then(() => normalize(fallbackDelete(id, body)));
    },
    fetchLinks(pid) {
      const i = readN++;
      calls.push({ kind: 'read', pid });
      if (i < readQ.length) return invoke(readQ[i], [ctxOf()]);
      return Promise.resolve().then(() => normalize({
        links: clone(s.links), updatedAt: s.updatedAt, dangling: [], corrupt: false,
      }));
    },
    isBlocked: opts.isBlocked || (() => false),
    onChange: opts.onChange || (() => {}),
    onToast(t, k, ms) { toasts.push(t); if (opts.onToast) opts.onToast(t, k, ms); },
    wait(ms) {
      waits.push(ms);
      if (opts.wait) return opts.wait(ms);
      return Promise.resolve();
    },
    now: () => clock,
    setTimeout(fn, ms) {
      if (typeof opts.setTimeout === 'function') return opts.setTimeout(fn, ms);
      return setTimeout(fn, 0);
    },
    clearTimeout(id) {
      if (typeof opts.clearTimeout === 'function') opts.clearTimeout(id);
      else clearTimeout(id);
    },
    maxRetries: opts.maxRetries,
  };
  const saver = createLinkSaver(deps);
  saverRef = saver;
  if (opts.load !== false) {
    saver.load(opts.paperId || 'p_q', {
      links: clone(s.links), updatedAt: s.updatedAt, dangling: [], corrupt: false,
    });
  }
  return {
    saver, s, calls, toasts, waits,
    pending() { return saver.getPendingRecovery(); },
    setLinks(list, updatedAt) {
      s.links = (list || []).map(clone);
      if (updatedAt !== undefined) s.updatedAt = updatedAt;
    },
    pushRead(fn) { readQ.push(fn); },
    pushCreate(fn) { createQ.push(fn); },
    pushUpdate(fn) { updateQ.push(fn); },
    pushDelete(fn) { deleteQ.push(fn); },
    link(id) { return { id, from: 'a', to: 'b', type: 'supports', label: 'old', createdAt: 'C1', updatedAt: 'L1' }; },
  };
}
/* 构造一个处于 queued 的 update/delete，随后用一次成功读改变服务端视图，看发送前检查 */
async function queueBehindGate(h, gateOp, targetOp) {
  // gateOp: {kind:'update'|'delete', id, body}; targetOp: {kind, id, body}
  const d = deferred();
  let release;
  if (gateOp.kind === 'update') {
    h.pushUpdate((id, body) => d.promise);
  } else {
    h.pushDelete((id, body) => d.promise);
  }
  const p1 = gateOp.kind === 'update'
    ? h.saver.update(gateOp.id, gateOp.body)
    : h.saver.remove(gateOp.id);
  await tick();
  const p2 = targetOp.kind === 'update'
    ? h.saver.update(targetOp.id, targetOp.body)
    : h.saver.remove(targetOp.id);
  // 在 gate 未返回时做一次成功读，改变发送前检查看到的目标
  if (targetOp.afterReadLinks) h.setLinks(targetOp.afterReadLinks, targetOp.afterReadUpdatedAt || 'T_READ');
  const readP = h.saver.refreshLinks();
  await tick(); await tick();
  release = (resp) => d.resolve(resp);
  return { p1, p2, release, readP };
}

export async function run(T) {
  const ta = T.ta;
  const eq = T.eq;

  /* ═══════════════ T-95 迁移表 16 行 ═══════════════ */

  await ta('T-95 迁移表 1 queued→inflight：发送前检查通过，带最新 base 发出且 attempts 加一', async () => {
    const gate = deferred();
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [(id, body, ctx) => gate.promise.then((resp) => {
        ctx.s.links = [clone(resp.link)];
        ctx.s.updatedAt = resp.updatedAt;
        return resp;
      })],
    });
    // 先读一次，把服务端 updatedAt 推进到 T2（发送时用最新 base，不是入队时旧值）
    h.setLinks([link('l1', 'a', 'b', 'supports', 'old', 'L1')], 'T2');
    const rf = await h.saver.refreshLinks();
    eq(rf.ok, true);
    const p = h.saver.update('l1', { label: 'new' });
    /* 同步尚未发出：queued */
    eq(h.pending()[0].state, 'queued');
    eq(h.pending()[0].attempts, 0);
    await tick();
    const pr = h.pending()[0];
    eq(pr.state, 'inflight');
    eq(pr.attempts, 1);
    eq(pr.ref, 'l1');
    eq(pr.request, { label: 'new' });
    eq(pr.before, { type: 'supports', label: 'old' });
    const upd = h.calls.filter(c => c.kind === 'update');
    eq(upd.length, 1);
    eq(upd[0].id, 'l1');
    eq(upd[0].body, { label: 'new', baseUpdatedAt: 'T2' });
    gate.resolve({ link: link('l1', 'a', 'b', 'supports', 'new', 'L2'), updatedAt: 'T3' });
    const res = await p;
    eq(res.ok, true);
    eq(res.status, 'saved');
    eq(res.link.label, 'new', '服务端响应更新视图');
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links[0].label, 'new');
    eq(h.saver.getState().updatedAt, 'T3');
    eq(h.calls.map(c => c.kind), ['read', 'update'], '请求序列：读一次后发一笔 PATCH');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'new', '服务端视图已更新');
    eq(h.s.updatedAt, 'T3');
  });

  await ta('T-95 迁移表 2 queued→conflict：轮到它时目标与 before 不同，不发并提示', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1'), link('l2', 'a', 'b', 'cites', 'x', 'L2')],
      updatedAt: 'T1',
    });
    const gate = deferred();
    h.pushUpdate((id, body, ctx) => gate.promise.then((resp) => {
      ctx.s.links = ctx.s.links.map((l) => (l.id === 'l2' ? clone(resp.link) : l));
      ctx.s.updatedAt = resp.updatedAt;
      return resp;
    }));
    const pGate = h.saver.update('l2', { label: 'hold' });
    await tick();
    const pTarget = h.saver.update('l1', { label: 'mine' });
    eq(h.pending().filter(x => x.ref === 'l1')[0].state, 'queued');
    h.setLinks([
      link('l1', 'a', 'b', 'supports', 'other', 'L9'),
      link('l2', 'a', 'b', 'cites', 'x', 'L2'),
    ], 'T2');
    const rf = await h.saver.refreshLinks();
    eq(rf.ok, true);
    gate.resolve({ link: link('l2', 'a', 'b', 'cites', 'hold', 'L3'), updatedAt: 'T3' });
    await pGate;
    const res = await pTarget;
    eq(res.ok, false);
    eq(res.status, 'conflict');
    const updates = h.calls.filter(c => c.kind === 'update');
    eq(updates.map(c => c.id), ['l2'], '目标与 before 不同不得发出改请求');
    const l1Op = h.pending().filter(x => x.ref === 'l1')[0];
    eq(l1Op && l1Op.state, 'conflict');
    eq(h.saver.getConflicts().length, 1);
    eq(h.saver.getState().links.find(l => l.id === 'l1').label, 'other', '冲突时本地显示服务端版本');
    must(h.toasts.some(t => /其他窗口/.test(t)), '缺冲突提示：' + JSON.stringify(h.toasts));
    eq(h.calls.map(c => c.kind), ['update', 'read'], '请求序列：只发 l2 的改，再读一次，不向 l1 发改');
    eq(h.s.links.map(l => l.id + ':' + l.label), ['l1:other', 'l2:hold'], '服务端保留 l1 的外部修改并写入 l2');
    eq(h.s.updatedAt, 'T3');
    eq(h.saver.getState().links.map(l => l.id + ':' + l.label), ['l1:other', 'l2:hold'], '本地视图与服务端一致');
  });

  await ta('T-95 迁移表 3 queued→移出队列：轮到它时目标已不存在，提示「连线已被删除」', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1'), link('l2', 'a', 'b', 'cites', 'x', 'L2')],
      updatedAt: 'T1',
    });
    const gate = deferred();
    h.pushUpdate((id, body, ctx) => gate.promise.then((resp) => {
      ctx.s.links = ctx.s.links.map((l) => (l.id === 'l2' ? clone(resp.link) : l));
      ctx.s.updatedAt = resp.updatedAt;
      return resp;
    }));
    const pGate = h.saver.update('l2', { label: 'hold' });
    await tick();
    const pTarget = h.saver.update('l1', { label: 'mine' });
    h.setLinks([link('l2', 'a', 'b', 'cites', 'x', 'L2')], 'T2');
    await h.saver.refreshLinks();
    await tick();
    gate.resolve({ link: link('l2', 'a', 'b', 'cites', 'hold', 'L3'), updatedAt: 'T3' });
    await pGate;
    const res = await pTarget;
    eq(res.ok, false);
    eq(res.status, 'rejected');
    eq(res.code, 'link_deleted');
    eq(h.calls.filter(c => c.kind === 'update').map(c => c.id), ['l2'], '目标不存在不得发 PATCH');
    eq(h.pending().filter(x => x.ref === 'l1').length, 0, '该笔应移出队列');
    eq(h.pending().length, 0, '队列已空（这一笔已移出）');
    eq(h.saver.getState().links.map(l => l.id), ['l2']);
    must(h.toasts.some(t => /连线已被删除/.test(t)), '缺「连线已被删除」提示：' + JSON.stringify(h.toasts));
    eq(h.calls.map(c => c.kind), ['update', 'read'], '请求序列：l2 的改 + 一次读；l1 已不存在不发 PATCH');
    eq(h.s.links.map(l => l.id + ':' + l.label), ['l2:hold'], '服务端视图保留 l2 修改');
    eq(h.s.updatedAt, 'T3');
    eq(h.saver.getState().links.map(l => l.id + ':' + l.label), ['l2:hold'], '本地视图与服务端一致');
  });

  await ta('T-95 迁移表 4 queued 等它等的 create 还没落定：留在 queued 等着', async () => {
    const gate = deferred();
    const h = makeHarness({
      create: [(payload, ctx) => {
        const l = link('l_new', payload.from, payload.to, payload.type, payload.label, 'L1');
        ctx.s.links.push(l);
        ctx.s.updatedAt = 'T2';
        return gate.promise;
      }],
    });
    const pCreate = h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'orig' });
    await tick();
    const tmpId = h.saver.getState().links[0].id;
    eq(h.pending()[0].state, 'inflight');
    const pUpd = h.saver.update(tmpId, { label: 'renamed' });
    const q = h.pending();
    eq(q.length, 2);
    eq(q[1].kind, 'update');
    eq(q[1].state, 'queued');
    eq(q[1].ref, tmpId);
    eq(q[1].waitsFor, tmpId);
    eq(q[1].attempts, 0);
    await tick();
    eq(h.calls.filter(c => c.kind === 'update').length, 0, '它等的 create 未落定前不得发后续 update');
    gate.resolve({ link: link('l_new', 'a', 'b', 'supports', 'orig', 'L1'), updatedAt: 'T2' });
    await pCreate;
    const ru = await pUpd;
    eq(ru.ok, true);
    eq(h.calls.filter(c => c.kind === 'update').length, 1);
    eq(h.calls.filter(c => c.kind === 'update')[0].id, 'l_new');
    const stAfter = h.saver.getState();
    eq(stAfter.links.length, 1);
    eq(stAfter.links[0].id, 'l_new');
    eq(stAfter.links[0].label, 'renamed');
    eq(stAfter.links[0].pending, undefined);
    eq(h.saver.getPendingCount(), 0);
    eq(h.calls.map(c => c.kind), ['create', 'update'], '请求序列：POST 落定后才发后续 update');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].id, 'l_new');
    eq(h.s.links[0].label, 'renamed', '服务端视图写入后续修改');
  });

  await ta('T-95 迁移表 5 inflight→2xx 完成：用响应更新本地与服务端视图，后续笔换成真实 id', async () => {
    const createGate = deferred();
    const updateGate = deferred();
    const h = makeHarness({
      create: [(payload, ctx) => {
        const l = link('l_real', payload.from, payload.to, payload.type, payload.label, 'L1');
        ctx.s.links.push(l);
        ctx.s.updatedAt = 'T2';
        return createGate.promise;
      }],
      update: [(id, body, ctx) => updateGate.promise.then((resp) => {
        ctx.s.links = ctx.s.links.map((l) => (l.id === 'l_real' ? clone(resp.link) : l));
        ctx.s.updatedAt = resp.updatedAt;
        return resp;
      })],
    });
    const pCreate = h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'orig' });
    await tick();
    const tmpId = h.saver.getState().links[0].id;
    const pUpd = h.saver.update(tmpId, { label: 'edited' });
    createGate.resolve({ link: link('l_real', 'a', 'b', 'supports', 'orig', 'L1'), updatedAt: 'T2' });
    await pCreate;
    await tick();
    const q = h.pending();
    eq(q.length, 1);
    eq(q[0].kind, 'update');
    eq(q[0].ref, 'l_real');
    eq(q[0].waitsFor, null);
    eq(q[0].before, { type: 'supports', label: 'orig' });
    eq(h.calls.filter(c => c.kind === 'update')[0].body.baseUpdatedAt, 'T2');
    eq(h.saver.getState().links.length, 1);
    eq(h.saver.getState().links[0].id, 'l_real');
    eq(h.saver.getState().links[0].label, 'edited', '本地视图叠加后续待存改');
    updateGate.resolve({ link: link('l_real', 'a', 'b', 'supports', 'edited', 'L2'), updatedAt: 'T3' });
    const ru = await pUpd;
    eq(ru.status, 'saved');
    eq(h.saver.getState().links[0].label, 'edited');
    eq(h.saver.getPendingCount(), 0);
    eq(h.calls.map(c => c.kind), ['create', 'update'], '请求序列：create 完成后 update 带真实 id 发出');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'edited', '服务端视图已更新为后续修改');
    eq(h.s.updatedAt, 'T3');
  });

  await ta('T-95 迁移表 6 inflight→422 且是重复：重读关系，采纳服务端那条同起点终点类型的连线并提示', async () => {
    const h = makeHarness({
      links: [],
      load: false,
      create: [() => Promise.reject(makeErr(422, 'link_duplicate', { message: '关系已存在' }))],
    });
    h.saver.load('p_q', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
    // 客户端本地视图还没有 l_dup，POST 时服务端已有（别的窗口/竞争写入）
    h.setLinks([link('l_dup', 'a', 'b', 'supports', 'server-label', 'L9')], 'T2');
    const r = await h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'mine' });
    eq(r.ok, true);
    eq(r.status, 'saved');
    eq(r.duplicate, true);
    eq(r.link.id, 'l_dup');
    eq(h.calls.map(c => c.kind), ['create', 'read'], '重复 422 后重读关系并完成，不二次 POST');
    eq(h.saver.getPendingCount(), 0);
    const st = h.saver.getState();
    eq(st.links.length, 1);
    eq(st.links[0].id, 'l_dup');
    eq(st.links[0].label, 'server-label');
    must(h.toasts.some(t => /采纳|已存在/.test(t)), '重复采纳缺提示：' + JSON.stringify(h.toasts));
    eq(h.s.links.length, 1);
    eq(h.s.links[0].id, 'l_dup', '服务端视图只有原有那条，不重复创建');
    eq(h.s.updatedAt, 'T2');
  });

  await ta('T-95 迁移表 7 inflight→其他 4xx：移出队列，回滚本地那一笔并提示', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [() => Promise.reject(makeErr(422, 'link_label_too_long', { message: '关系标签超过 200 字符' }))],
    });
    const res = await h.saver.update('l1', { label: 'too long' });
    eq(res.ok, false);
    eq(res.status, 'rejected');
    eq(res.code, 'link_label_too_long');
    eq(h.saver.getPendingCount(), 0, '4xx 应移出队列');
    eq(h.saver.getState().links.length, 1);
    eq(h.saver.getState().links[0].label, 'old', '本地乐观修改应回滚');
    eq(h.calls.filter(c => c.kind === 'update').length, 1, '4xx 不重试');
    must(h.toasts.some(t => /200|标签/.test(t)), '缺拒绝提示：' + JSON.stringify(h.toasts));
    eq(h.calls.map(c => c.kind), ['update'], '请求序列：只有一次被拒绝的 PATCH');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'old', '服务端视图未被 422 请求改动');
    eq(h.s.updatedAt, 'T1');
  });

  await ta('T-95 迁移表 8 inflight→409：回到 queued，重读关系并重做发送前检查，自动重发一次', async () => {
    const readGate = deferred();
    let updateN = 0;
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [
        () => Promise.reject(makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: 'T2' } })),
        (id, body, ctx) => {
          const written = link('l1', 'a', 'b', 'supports', 'new', 'L2');
          ctx.s.links = [written];
          ctx.s.updatedAt = 'T3';
          return Promise.resolve({ link: clone(written), updatedAt: 'T3' });
        },
      ],
      read: [() => readGate.promise],
    });
    const p = h.saver.update('l1', { label: 'new' });
    await tick();
    await tick();
    const mid = h.pending()[0];
    eq(mid && mid.state, 'queued', '409 后应回到 queued 等待重读重检');
    readGate.resolve({ links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')], updatedAt: 'T2', dangling: [], corrupt: false });
    const res = await p;
    eq(res.ok, true);
    eq(res.status, 'saved');
    eq(h.calls.map(c => c.kind), ['update', 'read', 'update']);
    eq(h.calls[0].body.baseUpdatedAt, 'T1');
    eq(h.calls[2].body.baseUpdatedAt, 'T2');
    eq(res.link.label, 'new');
    eq(h.saver.getState().links[0].label, 'new');
    eq(h.saver.getState().updatedAt, 'T3');
    eq(h.saver.getPendingCount(), 0);
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'new', '服务端视图在自动重发成功后更新');
    eq(h.s.updatedAt, 'T3');
  });

  await ta('T-95 迁移表 9 inflight→请求没发出去：未到上限 queued 退避重发，到上限 paused 提示', async () => {
    const waitGate = deferred();
    let attempts = 0;
    const failOffline = () => {
      attempts++;
      return Promise.reject(makeErr(undefined, 'offline', { offline: true, message: '离线' }));
    };
    const h = makeHarness({
      create: [failOffline, failOffline, failOffline, failOffline],
      wait: (ms) => { if (attempts === 1) return waitGate.promise; return Promise.resolve(); },
    });
    const p = h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
    await tick(); await tick();
    eq(attempts, 1);
    const mid = h.pending()[0];
    eq(mid.state, 'queued', '未到上限应回到 queued');
    eq(mid.attempts, 1);
    eq(h.waits[0], 500, '第一次退避 500ms');
    waitGate.resolve();
    await tick(); await tick();
    // 之后按默认 wait 立即重试到上限
    const res = await p;
    eq(attempts, 4, '1+3 次后到上限');
    eq(h.waits, [500, 1000, 2000]);
    eq(res.ok, false);
    eq(res.status, 'unsaved');
    eq(h.pending()[0].state, 'paused');
    eq(h.saver.getState().links.length, 1);
    eq(h.saver.getState().links[0].unsaved, true);
    must(h.toasts.some(t => /未保存|暂停/.test(t)), '到上限缺提示：' + JSON.stringify(h.toasts));
    await drain(2);
    eq(attempts, 4, 'paused 后不再自动发');
    eq(h.calls.map(c => c.kind), ['create', 'create', 'create', 'create'], '请求序列：离线只重试 POST，到上限后停止');
    eq(h.s.links, [], '服务端视图没有写入任何连线');
    eq(h.s.updatedAt, 'T1');
  });

  await ta('T-95 迁移表 10 inflight→超时/无状态码/5xx：转 uncertain 不重发', async () => {
    const variants = [
      { name: '超时', err: makeErr(undefined, undefined, { timeout: true, message: '请求超时' }) },
      { name: '无状态码', err: makeErr(undefined, undefined, { message: '网络断开无状态码' }) },
      { name: '5xx', err: makeErr(503, undefined, { message: 'server down' }) },
    ];
    for (const v of variants) {
      const toasts = [];
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
        updatedAt: 'T1',
        update: [() => Promise.reject(v.err)],
        read: [() => Promise.reject(new Error('读失败'))],
        onToast: (t) => toasts.push(t),
      });
      const res = await h.saver.update('l1', { label: 'new' });
      eq(res.ok, false, v.name + '：不应自动成功');
      eq(res.status, 'unsaved', v.name + '：应为未保存');
      eq(res.code, 'uncertain', v.name + '：应转 uncertain');
      eq(h.calls.map(c => c.kind), ['update', 'read'], v.name + '：请求序列=一次 PATCH + 一次读');
      eq(h.pending().length, 1);
      eq(h.pending()[0].state, 'uncertain', v.name + '：这一笔状态 uncertain');
      eq(h.pending()[0].attempts, 1);
      await drain(4);
      eq(h.calls.filter(c => c.kind === 'update').length, 1, v.name + '：结果不明不得重发');
      const st = h.saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].label, 'new', v.name + '：不回滚本地乐观修改');
      eq(st.links[0].uncertain, true);
      eq(st.links[0].unsaved, true);
      eq(h.s.links.length, 1);
      eq(h.s.links[0].label, 'old', v.name + '：服务端视图未被未确认请求改动');
      eq(h.s.updatedAt, 'T1');
      must(!toasts.some(t => /其他窗口/.test(t)), v.name + '：不得误报冲突：' + JSON.stringify(toasts));
    }
  });
  await ta('T-95 迁移表 11 uncertain+成功读到关系且结果已在服务端：完成（对账）', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [(id, body, ctx) => {
        ctx.s.links[0].label = 'new';
        ctx.s.updatedAt = 'T2';
        return Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '请求超时' }));
      }],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const res = await h.saver.update('l1', { label: 'new' });
    eq(res.code, 'uncertain');
    eq(h.pending()[0].state, 'uncertain');
    // 下一次成功读：目标已是请求值
    h.setLinks([link('l1', 'a', 'b', 'supports', 'new', 'L2')], 'T2');
    const rf = await h.saver.refreshLinks();
    eq(rf.ok, true);
    eq(h.saver.getPendingCount(), 0, '已写入应完成');
    eq(h.saver.getState().links[0].label, 'new');
    eq(h.calls.map(c => c.kind), ['update', 'read', 'read']);
    eq(h.calls.filter(c => c.kind === 'update').length, 1, '不重发');
    eq(h.calls.map(c => c.kind), ['update', 'read', 'read'], '请求序列：一次写入超时 + 两次读（首次失败后重读成功）');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'new', '服务端视图确认结果已写入');
    eq(h.s.updatedAt, 'T2');
    eq(h.saver.getState().links[0].pending, undefined, '对账完成后本地视图不再 pending');
  });

  await ta('T-95 迁移表 12 uncertain+成功读到关系且结果不在服务端：queued 退避重发；到上限 paused', async () => {
    /* A：attempts 未到上限 -> queued，退避后重发成功 */
    let postN = 0;
    const h = makeHarness({
      create: [() => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }))],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const res = await h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
    eq(res.code, 'uncertain');
    eq(h.pending()[0].state, 'uncertain');
    const rf = await h.saver.refreshLinks(); // 服务端为空 -> 未写入
    eq(rf.ok, true);
    eq(h.pending().length, 1);
    eq(h.pending()[0].state, 'queued', '确认未写入回 queued');
    eq(h.pending()[0].attempts, 1, 'attempts 已计过');
    h.saver.flush();
    await h.saver.flush();
    await drain(3);
    const posts = h.calls.filter(c => c.kind === 'create').length;
    eq(posts, 2, '读确认未写入后应再发一次');
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links[0].id, 'l_new_1');
    eq(h.s.links.length, 1, '服务端已有写入后的连线');
    must(h.waits.includes(500), '未写入回 queued 应退避：' + JSON.stringify(h.waits));

    /* B：attempts 到上限 -> paused */
    let posts2 = 0;
    const h2 = makeHarness({
      create: [() => {
        posts2++;
        return Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }));
      }],
      read: [() => Promise.reject(new Error('read fail'))],
      maxRetries: 0,
    });
    const r2 = await h2.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'y' });
    eq(r2.code, 'uncertain');
    await h2.saver.refreshLinks();
    eq(h2.pending().length, 1);
    eq(h2.pending()[0].state, 'paused', 'attempts 到上限转 paused');
    await drain(3);
    eq(posts2, 1, 'paused 不再自动重发');
    must(h2.toasts.some(t => /未保存|暂停/.test(t)), '缺暂停提示');
    eq(h.calls.map(c => c.kind), ['create', 'read', 'read', 'create'], 'A 请求序列：超时 → 读失败 → 读成功确认未写入 → 重发 POST');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].id, 'l_new_1', 'A 服务端视图已写入');
    eq(h.s.links[0].label, 'x');
    eq(h.saver.getState().links.length, 1);
    eq(h.saver.getState().links[0].id, 'l_new_1', 'A 本地视图已写入');
    eq(h2.calls.map(c => c.kind), ['create', 'read', 'read'], 'B 请求序列：超时 → 读失败 → 读成功确认未写入后到上限不再发');
    eq(h2.s.links, [], 'B 服务端视图仍无连线');
    eq(h2.saver.getState().links.length, 1, 'B 本地保留临时连线');
    eq(h2.saver.getState().links[0].paused, true);
  });

  await ta('T-95 迁移表 13 uncertain+这次读取失败：保持 uncertain，什么都不做', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [() => Promise.reject(makeErr(503, undefined, { message: 'server down' }))],
      read: [() => Promise.reject(new Error('read fail')), () => Promise.reject(new Error('read fail 2'))],
    });
    const res = await h.saver.update('l1', { label: 'new' });
    eq(res.code, 'uncertain');
    const before = h.pending()[0];
    eq(before.state, 'uncertain');
    await h.saver.refreshLinks(); // 失败
    const after = h.pending()[0];
    eq(after.state, 'uncertain');
    eq(after.attempts, before.attempts);
    eq(h.saver.getState().links[0].label, 'new', '本地乐观修改保留');
    eq(h.calls.map(c => c.kind), ['update', 'read', 'read']);
    eq(h.calls.filter(c => c.kind === 'update').length, 1, '读失败不得重发');
    must(!h.toasts.some(t => /其他窗口/.test(t)), '读失败不得误报冲突');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'old', '读失败时服务端视图保持原样');
    eq(h.s.updatedAt, 'T1');
    eq(h.saver.getState().links[0].unsaved, true);
    eq(h.saver.getState().links[0].uncertain, true);
  });

  await ta('T-95 迁移表 14 paused+用户点重试：回 queued 且 attempts 清零', async () => {
    let updates = 0;
    const gate = deferred();
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [
        () => { updates++; return Promise.reject(makeErr(undefined, 'offline', { offline: true, message: '离线' })); },
        () => { updates++; return Promise.reject(makeErr(undefined, 'offline', { offline: true, message: '离线' })); },
        () => { updates++; return Promise.reject(makeErr(undefined, 'offline', { offline: true, message: '离线' })); },
        () => { updates++; return Promise.reject(makeErr(undefined, 'offline', { offline: true, message: '离线' })); },
        (id, body, ctx) => {
          updates++;
          eq(ctx.saver.getPendingRecovery()[0].state, 'inflight');
          eq(ctx.saver.getPendingRecovery()[0].attempts, 1, '重试后 attempts 应从 0 重新计');
          return gate.promise.then((resp) => {
            ctx.s.links = [clone(resp.link)];
            ctx.s.updatedAt = resp.updatedAt;
            return resp;
          });
        },
      ],
    });
    const first = await h.saver.update('l1', { label: 'new' });
    eq(first.status, 'unsaved');
    eq(h.pending()[0].state, 'paused');
    eq(h.pending()[0].attempts, 4);
    const retryP = h.saver.retryUnsaved();
    await tick(); await tick();
    eq(h.pending()[0].state, 'inflight');
    eq(h.pending()[0].attempts, 1);
    gate.resolve({ link: link('l1', 'a', 'b', 'supports', 'new', 'L2'), updatedAt: 'T2' });
    const retry = await retryP;
    eq(retry.remaining, 0);
    eq(updates, 5);
    eq(h.saver.getState().links[0].label, 'new');
    eq(h.calls.map(c => c.kind), ['update', 'update', 'update', 'update', 'update'], '请求序列：离线 4 次失败 + 重试 1 次成功');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'new');
    eq(h.s.updatedAt, 'T2');
    eq(h.saver.getState().links[0].pending, undefined);
    eq(h.saver.getPendingCount(), 0);
  });

  await ta('T-95 迁移表 15 conflict+用户选用服务端的：移出队列，本地恢复成服务端的样子', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1'), link('l2', 'a', 'b', 'cites', 'x', 'L2')],
      updatedAt: 'T1',
    });
    const gate = deferred();
    h.pushUpdate((id, body, ctx) => gate.promise.then((resp) => {
      ctx.s.links = ctx.s.links.map((l) => (l.id === 'l2' ? clone(resp.link) : l));
      ctx.s.updatedAt = resp.updatedAt;
      return resp;
    }));
    const p1 = h.saver.update('l2', { label: 'hold' });
    await tick();
    const p2 = h.saver.update('l1', { label: 'mine' });
    h.setLinks([link('l1', 'a', 'b', 'supports', 'other', 'L9'), link('l2', 'a', 'b', 'cites', 'x', 'L2')], 'T2');
    await h.saver.refreshLinks();
    gate.resolve({ link: link('l2', 'a', 'b', 'cites', 'hold', 'L3'), updatedAt: 'T3' });
    await p1;
    const res = await p2;
    eq(res.status, 'conflict');
    const conf = h.saver.getConflicts();
    eq(conf.length, 1);
    const chosen = await h.saver.resolveConflict(conf[0].id, 'server');
    eq(chosen.ok, true);
    eq(chosen.status, 'resolved');
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getConflicts().length, 0);
    const l1 = h.saver.getState().links.find(l => l.id === 'l1');
    eq(l1.label, 'other', '本地恢复成服务端的样子');
    eq(h.calls.filter(c => c.kind === 'update').map(c => c.id), ['l2'], '选服务端不补发改请求');
    eq(h.calls.map(c => c.kind), ['update', 'read'], '请求序列：l2 修改 + 一次读；选服务端不发请求');
    eq(h.s.links.map(l => l.id + ':' + l.label), ['l1:other', 'l2:hold']);
    eq(h.s.updatedAt, 'T3');
    eq(h.saver.getState().links.map(l => l.id + ':' + l.label), ['l1:other', 'l2:hold'], '本地视图与服务端一致');
  });

  await ta('T-95 迁移表 16 conflict+用户选用我的：before 换成服务端现在的样子，attempts 清零后发', async () => {
    const gate = deferred();
    const gate2 = deferred();
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1'), link('l2', 'a', 'b', 'cites', 'x', 'L2')],
      updatedAt: 'T1',
      update: [
        (id, body, ctx) => gate.promise.then((resp) => {
          ctx.s.links = ctx.s.links.map((l) => (l.id === 'l2' ? clone(resp.link) : l));
          ctx.s.updatedAt = resp.updatedAt;
          return resp;
        }),
        (id, body, ctx) => gate2.promise.then((resp) => {
          ctx.s.links = ctx.s.links.map((l) => (l.id === 'l1' ? clone(resp.link) : l));
          ctx.s.updatedAt = resp.updatedAt;
          return resp;
        }),
      ],
    });
    const p1 = h.saver.update('l2', { label: 'hold' });
    await tick();
    const p2 = h.saver.update('l1', { label: 'mine' });
    h.setLinks([link('l1', 'a', 'b', 'supports', 'other', 'L9'), link('l2', 'a', 'b', 'cites', 'x', 'L2')], 'T2');
    await h.saver.refreshLinks();
    gate.resolve({ link: link('l2', 'a', 'b', 'cites', 'hold', 'L3'), updatedAt: 'T3' });
    await p1;
    eq((await p2).status, 'conflict');
    const conf = h.saver.getConflicts()[0];
    const mineP = h.saver.resolveConflict(conf.id, 'mine');
    await tick(); await tick();
    const opNow = h.pending().filter(x => x.ref === 'l1')[0];
    eq(opNow.state, 'inflight');
    eq(opNow.attempts, 1, 'attempts 清零后本次发送计为 1');
    eq(opNow.before, { type: 'supports', label: 'other' }, 'before 换成服务端现在的样子');
    const updCalls = h.calls.filter(c => c.kind === 'update');
    eq(updCalls.length, 2);
    eq(updCalls[1].id, 'l1');
    eq(updCalls[1].body.baseUpdatedAt, 'T3');
    gate2.resolve({ link: link('l1', 'a', 'b', 'supports', 'mine', 'L10'), updatedAt: 'T4' });
    const res = await mineP;
    eq(res.ok, true);
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links.find(l => l.id === 'l1').label, 'mine');
    eq(h.calls.map(c => c.kind), ['update', 'read', 'update'], '请求序列：l2 改 + 读 + 选我的后 l1 改');
    eq(h.s.links.find(l => l.id === 'l1').label, 'mine');
    eq(h.s.links.find(l => l.id === 'l2').label, 'hold');
    eq(h.s.updatedAt, 'T4');
    eq(h.saver.getState().links.find(l => l.id === 'l1').label, 'mine', '本地视图与写入后的服务端一致');
  });

  await ta('T-95 合并与等待 1 对 queued create 的修改：并进同一笔 request，不新增一笔', async () => {
    const h = makeHarness({ links: [] });
    const pCreate = h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'orig' });
    const tmpId = h.saver.getState().links[0].id;
    eq(h.pending().length, 1);
    eq(h.pending()[0].state, 'queued');
    eq(h.pending()[0].ref, tmpId);
    const pUpd = h.saver.update(tmpId, { label: 'renamed' });
    const q = h.pending();
    eq(q.length, 1, '对 queued create 的修改应并入原笔，不新增一笔');
    eq(q[0].kind, 'create');
    eq(q[0].state, 'queued');
    eq(q[0].request, { from: 'a', to: 'b', type: 'supports', label: 'renamed' });
    eq(q[0].waitsFor, null);
    eq(h.saver.getState().links.length, 1);
    eq(h.saver.getState().links[0].label, 'renamed', '本地视图叠加并入后的 request');
    eq(h.s.links, [], '服务端视图尚未发出任何写入');
    const rc = await pCreate;
    const ru = await pUpd;
    eq(rc.ok, true);
    eq(rc.status, 'saved');
    eq(ru.ok, true, '修改等待者随原 create 完成');
    eq(h.calls.map(c => c.kind), ['create'], '请求序列：只发一笔 POST');
    eq(h.calls[0].request, { from: 'a', to: 'b', type: 'supports', label: 'renamed' });
    eq(h.pending(), []);
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links.length, 1);
    eq(h.saver.getState().links[0].label, 'renamed');
    eq(h.saver.getState().links[0].pending, undefined);
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'renamed', '服务端写入并入后的标签');
    eq(h.s.links[0].id, 'l_new_1');
  });

  await ta('T-95 合并与等待 2 对 queued create 的删除：create 移出队列且本地同步移除，不发 POST/DELETE', async () => {
    const h = makeHarness({ links: [] });
    const pCreate = h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'orig' });
    const tmpId = h.saver.getState().links[0].id;
    eq(h.pending()[0].state, 'queued');
    const resDel = await h.saver.remove(tmpId);
    eq(resDel.ok, true);
    eq(resDel.deleted, true);
    eq(resDel.status, 'saved');
    const rc = await pCreate;
    eq(rc.ok, false);
    eq(rc.status, 'cancelled');
    eq(rc.code, 'create_cancelled');
    await drain(3);
    eq(h.calls.length, 0, '服务端从未有过这条连线：不发任何请求');
    eq(h.pending(), []);
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links, [], '本地同步移除临时连线');
    eq(h.s.links, [], '服务端视图为空');
    eq(h.s.updatedAt, 'T1');
  });

  await ta('T-95 合并与等待 3a create 确认未写入时后续 update 并回 create，只保留一笔重发', async () => {
    const firstGate = deferred();
    const h = makeHarness({
      links: [],
      create: [
        (payload, ctx) => firstGate.promise,
        (payload, ctx) => {
          const l = link('l_after', payload.from, payload.to, payload.type, payload.label, 'L2');
          ctx.s.links.push(l);
          ctx.s.updatedAt = 'T3';
          return Promise.resolve({ link: clone(l), updatedAt: 'T3' });
        },
      ],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const pCreate = h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'orig' });
    await tick();
    const tmpId = h.saver.getState().links[0].id;
    eq(h.pending()[0].state, 'inflight');
    const pUpd = h.saver.update(tmpId, { label: 'edited2' });
    let q = h.pending();
    eq(q.length, 2);
    eq(q[1].kind, 'update');
    eq(q[1].state, 'queued');
    eq(q[1].waitsFor, tmpId);
    eq(q[1].before, { type: 'supports', label: 'orig' });
    firstGate.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }));
    await tick(); await tick(); await tick();
    q = h.pending();
    eq(q.length, 2);
    eq(q[0].kind, 'create');
    eq(q[0].state, 'uncertain');
    eq(q[1].state, 'queued');
    eq(h.calls.map(c => c.kind), ['create', 'read'], '超时后先读一次（失败）');
    const rf = await h.saver.refreshLinks();
    eq(rf.ok, true);
    q = h.pending();
    eq(q.length, 1, 'create 确认未写入后后续 update 并回 create，不留下第二笔');
    eq(q[0].kind, 'create');
    eq(q[0].state, 'queued');
    eq(q[0].request, { from: 'a', to: 'b', type: 'supports', label: 'edited2' });
    eq(q[0].attempts, 1, 'attempts 已经计过');
    eq(q[0].waitsFor, null);
    eq(h.saver.getState().links.length, 1);
    eq(h.saver.getState().links[0].label, 'edited2', '本地视图保留并入后的标签');
    eq(h.s.links, [], '服务端视图暂无这条连线');
    const fl = await h.saver.flush();
    eq(fl.remaining, 0);
    eq(h.calls.map(c => c.kind), ['create', 'read', 'read', 'create'], '请求序列：超时 POST → 读失败 → 重读确认未写入 → 重发 POST');
    eq(h.calls[3].request, { from: 'a', to: 'b', type: 'supports', label: 'edited2' });
    const ru = await pUpd;
    eq(ru.ok, false, '等待者的原 promise 在 create 未落定时已回告 pending_create');
    eq(ru.code, 'pending_create');
    const rc = await pCreate;
    eq(rc.ok, false);
    eq(rc.code, 'uncertain', '原 create 首次结果不明已回告');
    eq(h.pending(), []);
    eq(h.saver.getState().links.length, 1);
    eq(h.saver.getState().links[0].label, 'edited2');
    eq(h.saver.getState().links[0].pending, undefined);
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'edited2', '服务端写入并回后的标签');
    eq(h.s.updatedAt, 'T3');
  });

  await ta('T-95 合并与等待 3b create 确认未写入时后续 delete 取消 create，两笔移出队列', async () => {
    const firstGate = deferred();
    const h = makeHarness({
      links: [],
      create: [(payload, ctx) => firstGate.promise],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const pCreate = h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'orig' });
    await tick();
    const tmpId = h.saver.getState().links[0].id;
    const pDel = h.saver.remove(tmpId);
    let q = h.pending();
    eq(q.length, 2);
    eq(q[1].kind, 'delete');
    eq(q[1].waitsFor, tmpId);
    firstGate.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }));
    await tick(); await tick(); await tick();
    q = h.pending();
    eq(q[0].state, 'uncertain');
    const rf = await h.saver.refreshLinks();
    eq(rf.ok, true);
    eq(h.pending(), [], '确认未写入后 delete 取消 create，两笔移出队列');
    const rc = await pCreate;
    eq(rc.ok, false);
    eq(rc.code, 'uncertain');
    const rd = await pDel;
    eq(rd.ok, false);
    eq(rd.code, 'pending_create', '等待者的原 promise 在 create 未落定时已回告 pending_create');
    eq(h.calls.map(c => c.kind), ['create', 'read', 'read'], '请求序列：不得再发 POST/DELETE');
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links, [], '临时连线本地移除');
    eq(h.s.links, []);
    eq(h.s.updatedAt, 'T1');
  });

  await ta('T-95 合并与等待 4 较早 paused 同连线的未覆盖字段保留并可重试；uncertain 笔不被较新成功笔移出', async () => {
    /* A) paused update {label:'L1'} 后被较新的 update {type:'refutes'} 成功：label 编辑保留并可重试 */
    {
      const offlineErr = () => Promise.reject(makeErr(undefined, 'offline', { offline: true, message: '离线' }));
      let bodyB = null;
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
        updatedAt: 'T1',
        update: [
          offlineErr, offlineErr, offlineErr, offlineErr,
          (id, body, ctx) => {
            bodyB = body;
            const next = link('l1', 'a', 'b', body.type || 'supports', 'old', 'L2');
            ctx.s.links = [next];
            ctx.s.updatedAt = 'T2';
            return Promise.resolve({ link: clone(next), updatedAt: 'T2' });
          },
        ],
      });
      const r1 = await h.saver.update('l1', { label: 'L1' });
      eq(r1.status, 'unsaved');
      eq(h.pending()[0].state, 'paused');
      eq(h.pending()[0].request, { label: 'L1' });
      const r2 = await h.saver.update('l1', { type: 'refutes' });
      eq(r2.status, 'saved');
      eq(bodyB, { type: 'refutes', baseUpdatedAt: 'T1' }, '较新的 PATCH 只带自己的字段');
      eq(h.calls.map(c => c.kind), ['update', 'update', 'update', 'update', 'update']);
      const q = h.pending();
      eq(q.length, 1, '较早 paused 笔不得被静默丢弃');
      eq(q[0].kind, 'update');
      eq(q[0].state, 'paused', '仍等用户重试');
      eq(q[0].request, { label: 'L1' }, '未被较新请求覆盖的字段保留');
      eq(q[0].before, { type: 'refutes', label: 'old' }, 'before 跟随本客户端自己的较新写入');
      eq(q[0].attempts, 4);
      const st = h.saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].type, 'refutes');
      eq(st.links[0].label, 'L1', '本地视图仍显示较早的 label 改动');
      eq(st.links[0].pending, true);
      eq(st.links[0].paused, true);
      eq(h.s.links.length, 1);
      eq(h.s.links[0].type, 'refutes');
      eq(h.s.links[0].label, 'old', '服务端只落了较新的 type 改写');
      eq(h.s.updatedAt, 'T2');
      h.pushUpdate((id, body, ctx) => {
        eq(body, { label: 'L1', baseUpdatedAt: 'T2' }, '重试带当前最新 base 与保留字段');
        const next = link('l1', 'a', 'b', 'refutes', 'L1', 'L3');
        ctx.s.links = [next];
        ctx.s.updatedAt = 'T3';
        return Promise.resolve({ link: clone(next), updatedAt: 'T3' });
      });
      const retry = await h.saver.retryUnsaved();
      eq(retry.remaining, 0);
      eq(h.saver.getPendingCount(), 0);
      eq(h.calls[5].kind, 'update');
      eq(h.calls[5].body, { label: 'L1', baseUpdatedAt: 'T2' });
      eq(h.s.links[0].type, 'refutes');
      eq(h.s.links[0].label, 'L1');
      eq(h.s.updatedAt, 'T3');
      const st2 = h.saver.getState();
      eq(st2.links[0].type, 'refutes');
      eq(st2.links[0].label, 'L1');
      eq(st2.links[0].pending, undefined);
    }
    /* B) uncertain update {label:'A'} 不因较新的 update {label:'B'} 成功而离开队列 */
    {
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
        updatedAt: 'T1',
        update: [
          () => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' })),
          (id, body, ctx) => {
            const next = link('l1', 'a', 'b', 'supports', body.label || 'old', 'L9');
            ctx.s.links = [next];
            ctx.s.updatedAt = 'T2';
            return Promise.resolve({ link: clone(next), updatedAt: 'T2' });
          },
        ],
        read: [
          () => Promise.reject(new Error('读失败')),
          () => Promise.resolve({ links: [link('l1', 'a', 'b', 'supports', 'B', 'L9')], updatedAt: 'T2', dangling: [], corrupt: false }),
        ],
      });
      const r1 = await h.saver.update('l1', { label: 'A' });
      eq(r1.code, 'uncertain');
      const r2 = await h.saver.update('l1', { label: 'B' });
      eq(r2.status, 'saved');
      eq(h.calls.map(c => c.kind), ['update', 'read', 'update'], '请求序列：A 超时+读失败后不重发；B 成功');
      const q = h.pending();
      eq(q.length, 1, 'uncertain 笔必须留在队列直到成功读关系对账');
      eq(q[0].kind, 'update');
      eq(q[0].state, 'uncertain');
      eq(q[0].request, { label: 'A' });
      eq(q[0].before, { type: 'supports', label: 'old' });
      eq(h.s.links.length, 1);
      eq(h.s.links[0].label, 'B');
      eq(h.s.updatedAt, 'T2');
      const st = h.saver.getState();
      eq(st.links[0].label, 'A', '未对账的本地笔仍叠加显示');
      eq(st.links[0].uncertain, true);
      const rf = await h.saver.refreshLinks();
      eq(rf.ok, true);
      const op = h.pending()[0];
      eq(op && op.state, 'conflict', '成功读到关系后按对账表判为被别人改过 → conflict');
      eq(op.request, { label: 'A' }, '冲突项保留原改动');
      eq(h.calls.filter(c => c.kind === 'update').length, 2, '不得自动重发 A');
      eq(h.s.links[0].label, 'B');
      eq(h.saver.getState().links[0].label, 'B', 'conflict 时本地显示服务端版本');
      must(h.toasts.some(t => /其他窗口/.test(t)), '缺冲突提示：' + JSON.stringify(h.toasts));
    }
  });

  await ta('T-95 发送前检查 delete：queued delete 轮到前目标已不存在/被别人改，不发 DELETE', async () => {
    /* 目标已不存在 → 移出队列、提示「连线已被删除」 */
    {
      const gate = deferred();
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1'), link('l2', 'a', 'b', 'cites', 'x', 'L2')],
        updatedAt: 'T1',
      });
      h.pushUpdate((id, body, ctx) => gate.promise.then((resp) => {
        ctx.s.links = ctx.s.links.map((l) => (l.id === 'l2' ? clone(resp.link) : l));
        ctx.s.updatedAt = resp.updatedAt;
        return resp;
      }));
      const pGate = h.saver.update('l2', { label: 'hold' });
      await tick();
      const pDel = h.saver.remove('l1');
      eq(h.pending().find(x => x.ref === 'l1').state, 'queued');
      h.setLinks([link('l2', 'a', 'b', 'cites', 'x', 'L2')], 'T2');
      await h.saver.refreshLinks();
      await tick();
      gate.resolve({ link: link('l2', 'a', 'b', 'cites', 'hold', 'L3'), updatedAt: 'T3' });
      await pGate;
      const res = await pDel;
      eq(res.ok, false);
      eq(res.status, 'rejected');
      eq(res.code, 'link_deleted');
      eq(h.calls.map(c => c.kind), ['update', 'read'], '请求序列：l2 改 + 一次读；目标已删不得发 DELETE');
      eq(h.calls.filter(c => c.kind === 'delete').length, 0);
      eq(h.pending().filter(x => x.ref === 'l1').length, 0, '该笔移出队列');
      eq(h.s.links.map(l => l.id + ':' + l.label), ['l2:hold'], '服务端视图只保留 l2 修改');
      eq(h.s.updatedAt, 'T3');
      eq(h.saver.getState().links.map(l => l.id + ':' + l.label), ['l2:hold'], '本地视图与服务端一致');
      must(h.toasts.some(t => /连线已被删除/.test(t)), '缺「连线已被删除」提示：' + JSON.stringify(h.toasts));
    }
    /* 目标被别人改过 → conflict，不发 DELETE，本地把连线放回并显示服务端版本 */
    {
      const gate = deferred();
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1'), link('l2', 'a', 'b', 'cites', 'x', 'L2')],
        updatedAt: 'T1',
      });
      h.pushUpdate((id, body, ctx) => gate.promise.then((resp) => {
        ctx.s.links = ctx.s.links.map((l) => (l.id === 'l2' ? clone(resp.link) : l));
        ctx.s.updatedAt = resp.updatedAt;
        return resp;
      }));
      const pGate = h.saver.update('l2', { label: 'hold' });
      await tick();
      const pDel = h.saver.remove('l1');
      eq(h.pending().find(x => x.ref === 'l1').state, 'queued');
      h.setLinks([link('l1', 'a', 'b', 'supports', 'changed', 'L9'), link('l2', 'a', 'b', 'cites', 'x', 'L2')], 'T2');
      await h.saver.refreshLinks();
      await tick();
      gate.resolve({ link: link('l2', 'a', 'b', 'cites', 'hold', 'L3'), updatedAt: 'T3' });
      await pGate;
      const res = await pDel;
      eq(res.status, 'conflict');
      eq(h.calls.map(c => c.kind), ['update', 'read'], '请求序列：目标被改不得发 DELETE');
      eq(h.calls.filter(c => c.kind === 'delete').length, 0);
      const op = h.pending().find(x => x.ref === 'l1');
      eq(op && op.state, 'conflict');
      eq(h.saver.getConflicts().length, 1);
      eq(h.saver.getState().links.find(l => l.id === 'l1').label, 'changed', '本地把连线放回并显示服务端版本');
      eq(h.s.links.find(l => l.id === 'l1').label, 'changed');
      eq(h.s.updatedAt, 'T3');
      must(h.toasts.some(t => /其他窗口/.test(t)), '缺冲突提示：' + JSON.stringify(h.toasts));
    }
  });

  await ta('T-95 读响应过期：恢复读在途时成功写入不被迟到旧响应覆盖，后续改不被误判已删除', async () => {
    const gate = deferred();
    const oldLink = link('l1', 'a', 'b', 'supports', 'old', 'L1');
    const server = { links: [clone(oldLink)], updatedAt: 'T1', seq: 2 };
    const calls = [];
    const toasts = [];
    let readN = 0;
    const saver = createLinkSaver({
      createLink(pid, payload) {
        calls.push('POST ' + payload.label);
        const l = link('l_' + payload.label, payload.from, payload.to, payload.type, payload.label, 'L1');
        server.links.push(l);
        server.updatedAt = 'T' + (++server.seq);
        return Promise.resolve({ link: clone(l), updatedAt: server.updatedAt });
      },
      updateLink(id, body) {
        calls.push('PATCH ' + id + ' ' + JSON.stringify(body));
        const idx = server.links.findIndex(l => l.id === id);
        if (idx < 0) return Promise.reject(makeErr(404, 'not_found'));
        if (body.baseUpdatedAt !== server.updatedAt)
          return Promise.reject(makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: server.updatedAt } }));
        const next = clone(server.links[idx]);
        if (body.type !== undefined) next.type = body.type;
        if (body.label !== undefined) next.label = body.label;
        next.updatedAt = 'L9';
        server.links[idx] = next;
        server.updatedAt = 'T' + (++server.seq);
        return Promise.resolve({ link: clone(next), updatedAt: server.updatedAt });
      },
      deleteLink() { calls.push('DELETE'); return Promise.reject(makeErr(500)); },
      fetchLinks() {
        calls.push('GET');
        readN++;
        if (readN === 1) return gate.promise;          /* 恢复读：响应在两次成功写入之后才回来（旧快照） */
        return Promise.resolve({ links: server.links.map(l => clone(l)), updatedAt: server.updatedAt, dangling: [], corrupt: false });
      },
      isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
      wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
    });
    saver.load('p_stale', { links: [clone(oldLink)], updatedAt: 'T1', dangling: [], corrupt: false });
    /* 恢复快照带一条新建 R；恢复读挂起期间用户新建 B 并编辑它 */
    const rp = saver.restorePending([{
      kind: 'create', ref: 'tmp_old', request: { from: 'a', to: 'b', type: 'refutes', label: 'R' },
    }]);
    await tick();
    const pB = saver.create({ from: 'a', to: 'c', type: 'supports', label: 'B' });
    await tick(); await tick(); await tick(); await tick();
    eq(calls.slice(0, 3), ['GET', 'POST R', 'POST B'], '恢复读在途时新笔照常发出');
    const stMid = saver.getState();
    eq(stMid.links.map(l => l.id), ['l1', 'l_R', 'l_B']);
    eq(stMid.updatedAt, 'T4');
    /* 迟到的恢复读响应是旧快照：只有 l1 old / T1 */
    gate.resolve({ links: [clone(oldLink)], updatedAt: 'T1', dangling: [], corrupt: false });
    await rp; await pB; await drain(4);
    const stAfterRead = saver.getState();
    eq(stAfterRead.links.map(l => l.id), ['l1', 'l_R', 'l_B'], '迟到旧读不得把已成功新建从本地 view 抹掉');
    eq(stAfterRead.updatedAt, 'T4', '迟到旧读不得把 updatedAt 倒退到 T1');
    eq(stAfterRead.links.find(l => l.id === 'l_B').label, 'B');
    eq(stAfterRead.links.find(l => l.id === 'l_R').label, 'R');
    eq(saver.getPendingCount(), 0);
    /* 后续改刚成功创建的目标：不得被误判「连线已被删除」 */
    const upd = await saver.update('l_B', { label: 'v2' });
    eq(upd.ok, true);
    eq(upd.status, 'saved');
    eq(calls.filter(x => x.startsWith('PATCH')).length, 1, '后续改应真正发出 PATCH');
    eq(calls[calls.length - 1], 'PATCH l_B ' + JSON.stringify({ label: 'v2', baseUpdatedAt: 'T4' }));
    eq(server.links.find(l => l.id === 'l_B').label, 'v2');
    eq(server.updatedAt, 'T5');
    const stEnd = saver.getState();
    eq(stEnd.links.find(l => l.id === 'l_B').label, 'v2');
    eq(stEnd.updatedAt, 'T5');
    eq(stEnd.links.map(l => l.id).sort(), server.links.map(l => l.id).sort(), '不变量4：队列空且读过关系后本地与服务端一致');
    eq(saver.getPendingCount(), 0);
    must(!toasts.some(t => /已被删除/.test(t)), '不得误报连线已被删除：' + JSON.stringify(toasts));
  });

  await ta('T-95 读响应过期：cancelRestore 后迟到的恢复读不应用、不覆盖已成功写入', async () => {
    const gate = deferred();
    const readLink = link('l_ext', 'a', 'b', 'cites', 'external', 'L9');
    const server = { links: [], updatedAt: 'T1', seq: 2 };
    const calls = [];
    let readN = 0;
    const saver = createLinkSaver({
      createLink(pid, payload) {
        calls.push('POST');
        const l = link('l_new', payload.from, payload.to, payload.type, payload.label, 'L1');
        server.links.push(l);
        server.updatedAt = 'T' + (++server.seq);
        return Promise.resolve({ link: clone(l), updatedAt: server.updatedAt });
      },
      updateLink: () => Promise.reject(makeErr(500)),
      deleteLink: () => Promise.reject(makeErr(500)),
      fetchLinks() {
        calls.push('GET');
        readN++;
        if (readN === 1) return gate.promise;
        return Promise.resolve({ links: server.links.map(l => clone(l)), updatedAt: server.updatedAt, dangling: [], corrupt: false });
      },
      isBlocked: () => false, onChange: () => {}, onToast: () => {},
      wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
    });
    saver.load('p_cancel', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
    const rp = saver.restorePending([{
      kind: 'create', ref: 'tmp_old', request: { from: 'a', to: 'b', type: 'supports', label: 'mine' },
    }]);
    await tick(); await tick();
    eq(calls, ['GET'], '恢复读已发起并挂起');
    saver.cancelRestore();
    /* 关闭流程：cancelRestore 后 flush 冲刷队列里的新建 */
    const fl = await saver.flush();
    eq(fl.remaining, 0);
    eq(calls, ['GET', 'POST'], 'cancelRestore 后冲刷仍发出待存新建');
    eq(server.links.map(l => l.id + ':' + l.label), ['l_new:mine']);
    eq(server.updatedAt, 'T3');
    /* 迟到的恢复读返回一个不同的旧/外部视图：必须被丢弃 */
    gate.resolve({ links: [clone(readLink)], updatedAt: 'T9', dangling: [], corrupt: false });
    await rp; await drain(4);
    const st = saver.getState();
    eq(st.links.map(l => l.id + ':' + l.label), ['l_new:mine'], '已成功新建仍在本地视图');
    eq(st.updatedAt, 'T3', 'updatedAt 不得被迟到读改回 T9');
    eq(st.links.some(l => l.id === 'l_ext'), false, '被取消的恢复读不得把外部视图写进 server 视图');
    eq(calls, ['GET', 'POST'], '迟到读不触发任何新写入');
    eq(saver.getPendingCount(), 0);
  });

  await ta('T-95 读响应过期：更早发起的旧读不得先于更新的读应用并对账（update/delete）', async () => {
    /* update：恢复读 R1 在途 → PATCH 504 已落盘 → 对账读 R2；R1 先回不得把 uncertain 判成未写入 */
    {
      let serverLinks = [link('l1', 'a', 'b', 'supports', 'old', 'L1')];
      let serverUpdatedAt = 'T1';
      const calls = [];
      const toasts = [];
      const r1 = deferred();
      const r2 = deferred();
      const reads = [r1, r2];
      const saver = createLinkSaver({
        createLink: () => Promise.reject(makeErr(500)),
        updateLink(id, body) {
          calls.push(['PATCH', id, clone(body)]);
          serverLinks[0] = Object.assign({}, serverLinks[0], { label: body.label, updatedAt: 'L2' });
          serverUpdatedAt = 'T2';
          return Promise.reject(makeErr(504, undefined, { message: 'gateway timeout' }));
        },
        deleteLink: () => Promise.reject(makeErr(500)),
        fetchLinks() { calls.push(['GET']); return reads.shift().promise; },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: serverLinks.map(l => clone(l)), updatedAt: 'T1', dangling: [], corrupt: false });
      const rp = saver.restorePending([]);
      await drain(2);
      eq(calls.map(c => c[0]), ['GET'], '恢复读 R1 已发起并挂起');
      const pUpd = saver.update('l1', { label: 'new' });
      await drain(3);
      eq(calls.map(c => c[0]), ['GET', 'PATCH', 'GET'], '请求序列：R1 在途 → PATCH 504 → 对账读 R2 发起');
      eq(saver.getPendingRecovery()[0].state, 'uncertain');
      /* 旧读 R1 先回（PATCH 前的旧快照），必须因已有更新读 R2 被丢弃 */
      r1.resolve({ links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')], updatedAt: 'T1', dangling: [], corrupt: false });
      await drain(3);
      eq(saver.getPendingRecovery().length, 1);
      eq(saver.getPendingRecovery()[0].state, 'uncertain', '旧读 R1 先回不得把 uncertain 笔当没写入回 queued');
      eq(saver.getConflicts().length, 0);
      /* 更新的读 R2 后回（PATCH 已生效的新快照）：按对账表完成 */
      r2.resolve({ links: serverLinks.map(l => clone(l)), updatedAt: serverUpdatedAt, dangling: [], corrupt: false });
      await drain(5);
      const res = await pUpd;
      eq(res.ok, true);
      eq(res.status, 'saved');
      eq(res.link.label, 'new');
      eq(toasts, [], '不得误报冲突/失败');
      eq(saver.getConflicts().length, 0);
      const st = saver.getState();
      eq(st.links.length, 1);
      eq(st.links[0].label, 'new');
      eq(st.links[0].pending, undefined);
      eq(st.links[0].conflict, undefined);
      eq(saver.getPendingCount(), 0);
      eq(serverLinks[0].label, 'new');
      eq(calls.map(c => c[0]), ['GET', 'PATCH', 'GET'], '不重发 PATCH');
      await rp;
    }
    /* delete：DELETE 504 已落盘 → 对账读 R2；R1 先回不得判成未删或 link_deleted */
    {
      let serverLinks = [link('l1', 'a', 'b', 'supports', 'old', 'L1')];
      let serverUpdatedAt = 'T1';
      const calls = [];
      const toasts = [];
      const r1 = deferred();
      const r2 = deferred();
      const reads = [r1, r2];
      const saver = createLinkSaver({
        createLink: () => Promise.reject(makeErr(500)),
        updateLink: () => Promise.reject(makeErr(500)),
        deleteLink(id) {
          calls.push(['DELETE', id]);
          serverLinks = [];
          serverUpdatedAt = 'T2';
          return Promise.reject(makeErr(504, undefined, { message: 'gateway timeout' }));
        },
        fetchLinks() { calls.push(['GET']); return reads.shift().promise; },
        isBlocked: () => false, onChange: () => {}, onToast: (t) => toasts.push(t),
        wait: () => Promise.resolve(), now: () => 1000, setTimeout: () => 1, clearTimeout: () => {},
      });
      saver.load('p', { links: serverLinks.map(l => clone(l)), updatedAt: 'T1', dangling: [], corrupt: false });
      const rp = saver.restorePending([]);
      await drain(2);
      const pDel = saver.remove('l1');
      await drain(3);
      eq(calls.map(c => c[0]), ['GET', 'DELETE', 'GET'], '请求序列：R1 在途 → DELETE 504 → 对账读 R2 发起');
      eq(saver.getPendingRecovery()[0].state, 'uncertain');
      r1.resolve({ links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')], updatedAt: 'T1', dangling: [], corrupt: false });
      await drain(3);
      eq(saver.getPendingRecovery().length, 1);
      eq(saver.getPendingRecovery()[0].state, 'uncertain', '旧读 R1 先回不得把已成功的删除判成没删');
      r2.resolve({ links: [], updatedAt: 'T2', dangling: [], corrupt: false });
      await drain(5);
      const res = await pDel;
      eq(res.ok, true);
      eq(res.status, 'saved');
      eq(res.deleted, true);
      eq(toasts, [], '不得误报连线已被删除/失败');
      eq(saver.getState().links, []);
      eq(saver.getPendingCount(), 0);
      eq(saver.canUndoDelete(), true, '删除成功应保留撤销窗口');
      eq(serverLinks, []);
      eq(calls.map(c => c[0]), ['GET', 'DELETE', 'GET'], '不重发 DELETE');
      await rp;
    }
  });

  /* ═══════════════ T-95 对账表 10 行 ═══════════════ */

  await ta('T-95 对账表 1 create 同起点终点类型且标签相同：已写入，完成并采纳服务端那条', async () => {
    const h = makeHarness({
      links: [],
      create: [() => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }))],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const res = await h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
    eq(res.code, 'uncertain');
    eq(h.pending()[0].state, 'uncertain');
    // 服务端其实已写入
    h.setLinks([link('l_written', 'a', 'b', 'supports', 'x', 'L1')], 'T2');
    await h.saver.refreshLinks();
    eq(h.saver.getPendingCount(), 0, '已写入应完成');
    const st = h.saver.getState();
    eq(st.links.map(l => l.id), ['l_written']);
    eq(st.links[0].label, 'x');
    eq(h.calls.filter(c => c.kind === 'create').length, 1, '不重发 POST');
    must(!h.toasts.some(t => /其他窗口/.test(t)), '不得误报冲突');
    eq(h.calls.map(c => c.kind), ['create', 'read', 'read'], '请求序列：POST 超时 + 读失败 + 重读成功对账');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].id, 'l_written');
    eq(h.s.links[0].label, 'x');
    eq(h.s.updatedAt, 'T2');
  });

  await ta('T-95 对账表 2 create 同起点终点类型但标签不同：当作重复，完成采纳服务端那条并提示', async () => {
    const h = makeHarness({
      links: [],
      create: [() => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }))],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const res = await h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'mine' });
    eq(res.code, 'uncertain');
    h.setLinks([link('l_other', 'a', 'b', 'supports', 'theirs', 'L1')], 'T2');
    await h.saver.refreshLinks();
    eq(h.saver.getPendingCount(), 0);
    const st = h.saver.getState();
    eq(st.links.length, 1);
    eq(st.links[0].id, 'l_other');
    eq(st.links[0].label, 'theirs');
    eq(h.calls.filter(c => c.kind === 'create').length, 1, '不重发 POST');
    must(h.toasts.some(t => /采纳|重复|已存在/.test(t)), '缺重复采纳提示：' + JSON.stringify(h.toasts));
    eq(h.calls.map(c => c.kind), ['create', 'read', 'read'], '请求序列：POST 超时 + 读失败 + 重读成功采纳');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].id, 'l_other');
    eq(h.s.links[0].label, 'theirs');
  });

  await ta('T-95 对账表 3 create 服务端没有：没写入，回到 queued，attempts 已经计过', async () => {
    const h = makeHarness({
      links: [],
      create: [
        () => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' })),
        (payload, ctx) => {
          const l = link('l_after', payload.from, payload.to, payload.type, payload.label, 'L2');
          ctx.s.links.push(l);
          ctx.s.updatedAt = 'T3';
          return Promise.resolve({ link: clone(l), updatedAt: 'T3' });
        },
      ],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const r1 = await h.saver.create({ from: 'a', to: 'b', type: 'supports', label: 'x' });
    eq(r1.code, 'uncertain');
    const rf = await h.saver.refreshLinks(); // 服务端空
    eq(rf.ok, true);
    const op = h.pending()[0];
    eq(op.state, 'queued');
    eq(op.attempts, 1, 'attempts 已经计过');
    // 触发重发（退避后第二次发送）
    await h.saver.flush();
    eq(h.calls.filter(c => c.kind === 'create').length, 2);
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links[0].id, 'l_after');
    must(h.waits.includes(linkRetryDelay(1)), '未写入回 queued 应按 attempts 退避：' + JSON.stringify(h.waits));
    eq(h.calls.map(c => c.kind), ['create', 'read', 'read', 'create'], '请求序列：超时 → 对账读失败 → 读确认未写入 → 重发 POST');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].id, 'l_after');
    eq(h.s.links[0].label, 'x');
    eq(h.saver.getState().links[0].label, 'x', '本地视图完成后与服务端一致');
  });

  await ta('T-95 对账表 4 update 目标已是请求值：已写入，完成', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [(id, body, ctx) => {
        ctx.s.links[0].label = 'new';
        ctx.s.updatedAt = 'T2';
        return Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }));
      }],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const r = await h.saver.update('l1', { label: 'new' });
    eq(r.code, 'uncertain');
    h.setLinks([link('l1', 'a', 'b', 'supports', 'new', 'L2')], 'T2');
    await h.saver.refreshLinks();
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links[0].label, 'new');
    eq(h.calls.filter(c => c.kind === 'update').length, 1, '不重发 PATCH');
    eq(h.calls.map(c => c.kind), ['update', 'read', 'read'], '请求序列：PATCH 超时 + 读失败 + 重读成功完成');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'new');
    eq(h.s.updatedAt, 'T2');
  });

  await ta('T-95 对账表 5 update 目标不存在：已被删除，作废并提示，本地移除', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [() => Promise.reject(makeErr(503, undefined, { message: 'down' }))],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const r = await h.saver.update('l1', { label: 'new' });
    eq(r.code, 'uncertain');
    h.setLinks([], 'T2');
    await h.saver.refreshLinks();
    eq(h.saver.getPendingCount(), 0, '应作废移出队列');
    eq(h.saver.getState().links, [], '本地移除');
    eq(h.calls.filter(c => c.kind === 'update').length, 1, '不重发 PATCH');
    must(h.toasts.some(t => /已被删除|已不存在/.test(t)), '缺删除提示：' + JSON.stringify(h.toasts));
    eq(h.calls.map(c => c.kind), ['update', 'read', 'read'], '请求序列：PATCH 503 + 读失败 + 重读确认已删除');
    eq(h.s.links, [], '服务端视图目标已不存在');
    eq(h.s.updatedAt, 'T2');
  });

  await ta('T-95 对账表 6 update 目标与 before 相同：没写入，回到 queued', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [
        () => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' })),
        (id, body, ctx) => {
          const next = link('l1', 'a', 'b', 'supports', body.label || 'old', 'L2');
          ctx.s.links = [next];
          ctx.s.updatedAt = 'T3';
          return Promise.resolve({ link: clone(next), updatedAt: 'T3' });
        },
      ],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    await h.saver.update('l1', { label: 'new' });
    await h.saver.refreshLinks(); // 服务端仍是 old
    const op = h.pending()[0];
    eq(op.state, 'queued');
    eq(op.attempts, 1);
    eq(h.s.links.length, 1, '对账时服务端仍有目标且仍是 before 样子');
    eq(h.s.links[0].label, 'old');
    eq(h.saver.getState().links[0].label, 'new', '回到 queued 时本地视图仍叠加待发改动');
    eq(h.saver.getState().links[0].pending, true);
    await h.saver.flush();
    eq(h.calls.filter(c => c.kind === 'update').length, 2);
    eq(h.saver.getPendingCount(), 0);
    eq(h.calls.map(c => c.kind), ['update', 'read', 'read', 'update'], '请求序列：超时 → 读失败 → 读确认未写入回 queued → 重发 PATCH');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'new', '服务端视图在重发成功后更新');
    eq(h.saver.getState().links[0].label, 'new', '本地视图在完成后与服务端一致');
    eq(h.saver.getState().links[0].pending, undefined);
  });

  await ta('T-95 对账表 7 update 目标既不是请求值也不是 before：被别人改过，转 conflict', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
      updatedAt: 'T1',
      update: [() => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }))],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    await h.saver.update('l1', { label: 'mine' });
    h.setLinks([link('l1', 'a', 'b', 'supports', 'other', 'L9')], 'T2');
    await h.saver.refreshLinks();
    const op = h.pending()[0];
    eq(op.state, 'conflict');
    eq(h.saver.getConflicts().length, 1);
    eq(h.saver.getState().links[0].label, 'other');
    eq(h.calls.filter(c => c.kind === 'update').length, 1, '不得自动用旧 base 重发');
    must(h.toasts.some(t => /其他窗口/.test(t)), '缺冲突提示');
    eq(h.calls.map(c => c.kind), ['update', 'read', 'read'], '请求序列：超时 → 读失败 → 读成功发现被别人改过');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'other');
    eq(h.s.updatedAt, 'T2');
  });

  await ta('T-95 对账表 8 delete 目标不存在：已删除，完成', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'x', 'L1')],
      updatedAt: 'T1',
      delete: [(id, body, ctx) => {
        ctx.s.links = [];
        ctx.s.updatedAt = 'T2';
        return Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }));
      }],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    const r = await h.saver.remove('l1');
    eq(r.code, 'uncertain');
    h.setLinks([], 'T2');
    await h.saver.refreshLinks();
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links, []);
    eq(h.calls.filter(c => c.kind === 'delete').length, 1, '不重发 DELETE');
    eq(h.saver.canUndoDelete(), true, '删除完成应记录撤销窗口');
    eq(h.calls.map(c => c.kind), ['delete', 'read', 'read'], '请求序列：DELETE 超时 + 读失败 + 重读确认已删除');
    eq(h.s.links, [], '服务端视图目标已不存在');
    eq(h.s.updatedAt, 'T2');
  });

  await ta('T-95 对账表 9 delete 目标与 before 相同：没删除，回到 queued', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'x', 'L1')],
      updatedAt: 'T1',
      delete: [
        () => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' })),
        (id, body, ctx) => {
          const removed = ctx.s.links.splice(0, 1)[0];
          ctx.s.updatedAt = 'T3';
          return Promise.resolve({ deleted: true, link: clone(removed), updatedAt: 'T3' });
        },
      ],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    await h.saver.remove('l1');
    await h.saver.refreshLinks(); // 服务端仍有目标且与 before 相同
    const op = h.pending()[0];
    eq(op.state, 'queued');
    eq(op.attempts, 1);
    eq(h.s.links.length, 1, '对账时服务端仍有目标');
    eq(h.s.links[0].label, 'x');
    eq(h.saver.getState().links, [], '回到 queued 时本地视图仍显示已删');
    await h.saver.flush();
    eq(h.calls.filter(c => c.kind === 'delete').length, 2);
    eq(h.saver.getPendingCount(), 0);
    eq(h.saver.getState().links, []);
    eq(h.calls.map(c => c.kind), ['delete', 'read', 'read', 'delete'], '请求序列：超时 → 读失败 → 读确认未删除回 queued → 重发 DELETE');
    eq(h.s.links, [], '服务端视图在重发成功后删除');
    eq(h.saver.getState().links, [], '本地视图与服务端一致');
  });

  await ta('T-95 对账表 10 delete 目标与 before 不同：被别人改过，conflict 且本地把连线放回', async () => {
    const h = makeHarness({
      links: [link('l1', 'a', 'b', 'supports', 'x', 'L1')],
      updatedAt: 'T1',
      delete: [() => Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }))],
      read: [() => Promise.reject(new Error('read fail'))],
    });
    await h.saver.remove('l1');
    eq(h.saver.getState().links, [], '乐观删除');
    h.setLinks([link('l1', 'a', 'b', 'supports', 'other', 'L9')], 'T2');
    await h.saver.refreshLinks();
    const op = h.pending()[0];
    eq(op.state, 'conflict');
    eq(h.saver.getConflicts().length, 1);
    const st = h.saver.getState();
    eq(st.links.length, 1, '本地把连线放回');
    eq(st.links[0].label, 'other');
    eq(st.pendingDeletes, [], '冲突时不显示已删幽灵');
    eq(h.calls.filter(c => c.kind === 'delete').length, 1, '不得自动重发');
    must(h.toasts.some(t => /其他窗口/.test(t)), '缺冲突提示');
    eq(h.calls.map(c => c.kind), ['delete', 'read', 'read'], '请求序列：超时 → 读失败 → 读成功发现被别人改过');
    eq(h.s.links.length, 1);
    eq(h.s.links[0].label, 'other');
    eq(h.s.updatedAt, 'T2');
    eq(h.saver.getState().links[0].label, 'other', '本地视图把连线放回并显示服务端版本');
  });

  /* ═══════════════ D-43 三个已知缺陷回归 ═══════════════ */

  await ta('T-81 缺陷1：恢复读在途时用户新增连线再关闭阅读器，旧快照与新未保存连线都不丢', async () => {
    const key = 'lxp.plr.recover.p_d1';
    const storage = makeLocalStorage();
    storage.setItem(key, JSON.stringify({
      canvas: { x: 0, y: 0, zoom: 1 },
      notes: {
        pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
        pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
      },
      baseUpdatedAt: 'T_snap',
      unsavedLinks: [{
        kind: 'create', ref: 'tmp_snap', request: { from: 'pn_1', to: 'pn_2', type: 'supports', label: '旧快照' },
        before: null, attempts: 2, state: 'uncertain', waitsFor: null,
      }],
      manualLinks: [],
      savedAt: Date.now(),
    }));
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_d1', 'Defect1');
      const n1 = makeSummaryNote('p_d1', 'pn_1', 'one');
      const n2 = makeSummaryNote('p_d1', 'pn_2', 'two');
      const layout = {
        schema: 'paper-layout/1', paper: 'p_d1', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {
          pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
          pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
        },
        updatedAt: 'T_srv',
      };
      let restoreGet = null;
      const posts = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_d1' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout, layoutCorrupt: false,
            links: [], linksUpdatedAt: 'T_srv', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_d1/links' && method === 'GET') {
          if (!restoreGet) {
            restoreGet = deferred();
            return restoreGet.promise;
          }
          return Promise.reject(new Error('read fail'));
        }
        if (url === '/api/paper-library/papers/p_d1/links' && method === 'POST') {
          const body = JSON.parse(init.body);
          posts.push(body);
          return Promise.resolve(mkRes({ error: 'down' }, 503));
        }
        if (url === '/api/paper-library/papers/p_d1/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          return Promise.resolve(mkRes({ layout: { ...layout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?queue-defect1=' + Date.now());
      mod.openReader('p_d1');
      let el = null;
      for (let i = 0; i < 40 && !el; i++) {
        await tick();
        el = b.dom.body._children.find(c => c.className === 'plr-overlay');
        if (el && el.querySelector('#plrTitle').textContent !== 'Defect1') el = null;
      }
      must(!!el, '阅读器未加载');
      el.querySelector('#plrNotices').querySelector('[data-recovery="restore"]').onclick();
      await tick(); await tick();
      must(!!restoreGet, '恢复未发起读关系');
      // 恢复读仍在途：用户再拖一条新连线
      const canvasEl = el.querySelector('#plrCanvas');
      canvasEl.getBoundingClientRect = () => ({ left: 0, top: 0, right: 640, bottom: 480, width: 640, height: 480 });
      const layer = el.querySelector('#plrStickyLayer');
      const card1 = layer._children.find(c => c.dataset.note === 'pn_1');
      const port = card1.querySelector('.plr-link-port');
      port.onpointerdown({ button: 0, pointerId: 3, clientX: 30, clientY: 30, preventDefault() {}, stopPropagation() {} });
      b.emitWin('pointerup', { clientX: 260, clientY: 50 });
      const chooser = el._children.find(c => c.className === 'plr-link-chooser');
      must(!!chooser, '拖线后未弹类型选择条');
      const typeRow = chooser._children.find(c => c.className === 'plr-link-types');
      const refutesBtn = typeRow._children.find(btn => btn.getAttribute('data-type') === 'refutes');
      refutesBtn.onclick({ preventDefault() {}, stopPropagation() {} });
      chooser._children.find(c => c.className === 'plr-link-label-input').value = '新连线';
      chooser._children.find(c => c.className === 'plr-link-actions')._children[0].onclick({ preventDefault() {} });
      for (let i = 0; i < 20 && posts.length < 1; i++) await tick();
      // 关闭阅读器：旧快照的新建 + 用户新增的连线都必须留在快照里
      const closeP = mod.closeReader();
      await drain(4);
      restoreGet.resolve(mkRes({ links: [], updatedAt: 'T_srv', dangling: [], corrupt: false }));
      await closeP;
      await drain(4);
      const raw = storage.getItem(key);
      must(!!raw, '关闭后恢复快照不应被清空');
      const snap = JSON.parse(raw);
      const labels = (snap.unsavedLinks || []).map(x => x.request && x.request.label);
      must(labels.includes('旧快照'), '旧快照里的未保存连线丢失：' + JSON.stringify(snap.unsavedLinks));
      must(labels.includes('新连线'), '关闭前新增的未保存连线丢失：' + JSON.stringify(snap.unsavedLinks));
      must(snap.unsavedLinks.length === 2, '快照应包含两条未完成笔：' + JSON.stringify(snap.unsavedLinks));
    }, { localStorage: storage, confirm: () => true });
  });

  await ta('T-64 缺陷2：恢复读失败后新建临时连线再改它，下次对账不把它当目标已删除、不丢改动、不误报冲突', async () => {
    let postCalls = 0;
    const h = makeHarness({
      links: [],
      load: false,
      create: [
        () => { postCalls++; return Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' })); },
      ],
      read: [
        () => Promise.reject(new Error('恢复读失败')),
        () => Promise.reject(new Error('对账读失败')),
      ],
      wait: () => Promise.resolve(),
    });
    h.saver.load('p_d2', { links: [], updatedAt: 'T1', dangling: [], corrupt: false });
    // 恢复快照：先新建一条，再改这条临时连线
    const legacy = [
      { op: 'create', linkId: 'tmp_old', request: { from: 'a', to: 'b', type: 'supports', label: 'orig' }, baseUpdatedAt: 'T0', state: 'pending' },
      { op: 'update', linkId: 'tmp_old', request: { label: 'edited' }, baseUpdatedAt: 'T0', before: { type: 'supports', label: 'orig' }, state: 'pending' },
    ];
    const rp = h.saver.restorePending(legacy);
    await tick(); await tick(); await tick();
    // 恢复读失败 + create 已发出结果不明（对账读失败）
    const st1 = h.saver.getState();
    eq(st1.links.length, 1, '临时连线应留在画布');
    const tmpId = st1.links[0].id;
    eq(st1.links[0].label, 'orig');
    eq(h.pending()[0].state, 'uncertain');
    // 用户再改这条临时连线（create 未落定 -> 排在它后面 waitsFor）
    const updP = h.saver.update(tmpId, { label: 'edited2' });
    const q1 = h.pending();
    eq(q1.length, 2);
    eq(q1[1].kind, 'update');
    eq(q1[1].waitsFor, tmpId);
    // 下次成功对账读到关系（服务端没有这条）：create 未写入，后续 update 应并回 create
    const rf = await h.saver.refreshLinks();
    eq(rf.ok, true);
    const st2 = h.saver.getState();
    eq(st2.links.length, 1, '临时连线不得被移除');
    eq(st2.links[0].label, 'edited2', '后续改动不得被丢弃');
    const q2 = h.pending();
    eq(q2.length, 1, '后续 update 应并回 create，不留下指向临时 id 的 update：' + JSON.stringify(q2));
    eq(q2[0].kind, 'create');
    eq(q2[0].state, 'queued');
    eq(q2[0].request.label, 'edited2');
    must(!h.toasts.some(t => /其他窗口|已被删除/.test(t)), '不得误报被删/冲突：' + JSON.stringify(h.toasts));
    const rr = await rp;
    eq(rr.manualLinks.length, 1, '快照里的待存改进入 manualLinks 清单');
    eq(rr.manualLinks[0].kind, 'update');
    await updP.catch(() => {});
    must(postCalls >= 1, '新建应尝试发出');
  });

  await ta('T-64 缺陷3：读失败转结果不明的改与删，下次对账发现被别人改过时转 conflict，不自动用旧 base 重发', async () => {
    /* update */
    {
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
        updatedAt: 'T1',
        update: [() => Promise.reject(makeErr(503, undefined, { message: 'down' }))],
        read: [() => Promise.reject(new Error('read fail'))],
      });
      const r = await h.saver.update('l1', { label: 'mine' });
      eq(r.code, 'uncertain');
      h.setLinks([link('l1', 'a', 'b', 'supports', 'other', 'L9')], 'T2');
      await h.saver.refreshLinks();
      const op = h.pending()[0];
      eq(op.state, 'conflict', '应转 conflict 而不是拿旧 base 重发');
      eq(op.request, { label: 'mine' }, '本地改动仍保留在冲突项里');
      eq(h.saver.getConflicts().length, 1);
      eq(h.calls.filter(c => c.kind === 'update').length, 1, '不得自动重发 PATCH');
      eq(h.saver.getState().links[0].label, 'other', '不覆盖别人的修改');
      must(h.toasts.some(t => /其他窗口/.test(t)), '应提示被其他窗口修改');
    }
    /* delete */
    {
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
        updatedAt: 'T1',
        delete: [() => Promise.reject(makeErr(503, undefined, { message: 'down' }))],
        read: [() => Promise.reject(new Error('read fail'))],
      });
      const r = await h.saver.remove('l1');
      eq(r.code, 'uncertain');
      h.setLinks([link('l1', 'a', 'b', 'supports', 'other', 'L9')], 'T2');
      await h.saver.refreshLinks();
      const op = h.pending()[0];
      eq(op.state, 'conflict');
      eq(h.saver.getConflicts().length, 1);
      eq(h.calls.filter(c => c.kind === 'delete').length, 1, '不得自动重发 DELETE');
      eq(h.saver.getState().links.length, 1, '本地把连线放回');
      eq(h.saver.getState().links[0].label, 'other');
      must(h.toasts.some(t => /其他窗口/.test(t)), '应提示被其他窗口修改');
    }
  });

  await ta('T-58 关系写冲突：目标与发起时不同不发；409 重读发现被改不再自动重发（改与删各验一次）', async () => {
    /* 1) update：409 -> GET 读到目标被改 -> 不再重发，转 conflict 保留别人的修改 */
    {
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1')],
        updatedAt: 'T1',
        update: [() => Promise.reject(makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: 'T2' } }))],
        read: [() => ({ links: [link('l1', 'a', 'b', 'supports', 'other', 'L9')], updatedAt: 'T2', dangling: [], corrupt: false })],
      });
      const res = await h.saver.update('l1', { label: 'mine' });
      eq(res.status, 'conflict');
      eq(h.calls.map(c => c.kind), ['update', 'read']);
      eq(h.saver.getPendingCount(), 1);
      eq(h.saver.getConflicts().length, 1);
      eq(h.saver.getState().links[0].label, 'other', '服务端保留别人的修改');
      eq(h.saver.getState().updatedAt, 'T2');
      await h.saver.resolveConflict(h.saver.getConflicts()[0].id, 'server');
      eq(h.saver.getPendingCount(), 0);
    }
    /* 2) delete：409 -> GET 读到目标被改 -> 不再重发，转 conflict 且本地把连线放回 */
    {
      const h = makeHarness({
        links: [link('l2', 'a', 'b', 'cites', 'del', 'L2')],
        updatedAt: 'T1',
        delete: [() => Promise.reject(makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: 'T2' } }))],
        read: [() => ({ links: [link('l2', 'a', 'b', 'cites', 'changed', 'L9')], updatedAt: 'T2', dangling: [], corrupt: false })],
      });
      const res = await h.saver.remove('l2');
      eq(res.status, 'conflict');
      eq(h.calls.map(c => c.kind), ['delete', 'read'], '目标被改后不得自动二次删除');
      eq(h.saver.getPendingCount(), 1);
      eq(h.saver.getConflicts().length, 1);
      const st = h.saver.getState();
      eq(st.links.length, 1, '本地把连线放回');
      eq(st.links[0].label, 'changed');
      eq(st.pendingDeletes, []);
      eq(h.s.links.length, 1, '服务端保留别人的修改');
      await h.saver.resolveConflict(h.saver.getConflicts()[0].id, 'server');
      eq(h.saver.getPendingCount(), 0);
    }
    /* 3) delete 发送前检查：排队期间目标被外部改过 -> 不发 DELETE，直接 conflict */
    {
      const h = makeHarness({
        links: [link('l1', 'a', 'b', 'supports', 'old', 'L1'), link('l2', 'a', 'b', 'cites', 'keep', 'L2')],
        updatedAt: 'T1',
      });
      const gate = deferred();
      h.pushUpdate(() => gate.promise);
      const pGate = h.saver.update('l2', { label: 'hold' });
      await tick();
      const pDel = h.saver.remove('l1');
      eq(h.pending().filter(x => x.ref === 'l1')[0].state, 'queued');
      h.setLinks([link('l1', 'a', 'b', 'supports', 'changed', 'L9'), link('l2', 'a', 'b', 'cites', 'keep', 'L2')], 'T2');
      await h.saver.refreshLinks();
      gate.resolve({ link: link('l2', 'a', 'b', 'cites', 'hold', 'L3'), updatedAt: 'T3' });
      await pGate;
      const res = await pDel;
      eq(res.status, 'conflict');
      eq(h.calls.filter(c => c.kind === 'delete').length, 0, '发送前检查未通过不得发 DELETE');
      eq(h.saver.getConflicts().length, 1);
      eq(h.saver.getState().links.find(l => l.id === 'l1').label, 'changed');
    }
  });

  await ta('T-58 冲突与暂停提示条（DOM 桩）：每条冲突有「用服务端的」「用我的」，暂停清单有「重试保存」', async () => {
    await withFakeBrowser(async (b) => {
      const canvasEl = b.doc.createElement('div');
      const svgEl = b.doc.createElement('svg');
      const host = b.doc.createElement('div');
      const resolved = [];
      let retries = 0;
      let state = {
        links: [], corrupt: false, pendingDeletes: [],
        conflicts: [{
          id: 'op_1', kind: 'update', ref: 'l1', request: { label: 'mine' },
          before: { type: 'supports', label: 'old' }, current: { type: 'supports', label: 'other' },
          link: { id: 'l1', from: 'a', to: 'b', type: 'supports', label: 'other' },
        }],
        paused: [{
          id: 'op_2', kind: 'create', ref: 'tmp_1',
          request: { from: 'a', to: 'b', type: 'refutes', label: 'x' }, attempts: 4,
          link: null,
        }],
      };
      const saver = {
        getState: () => state,
        resolveConflict(id, choice) {
          resolved.push([id, choice]);
          return Promise.resolve({ ok: true, status: 'resolved', choice });
        },
        retryUnsaved() { retries++; return Promise.resolve({ remaining: 0, results: [] }); },
      };
      const ui = createLinksUI({
        elements: { canvasEl, svgEl, popoverHost: host },
        saver,
        getNotes: () => [], getLayout: () => ({ notes: {} }), getView: () => ({ x: 0, y: 0, zoom: 1 }),
        getState: () => state,
        isBlocked: () => false, isActive: () => true,
        onSelectLink: () => {}, onDegradedChange: () => {}, onToast: () => {},
      });
      ui.render();
      const bar = host._children.find(c => c.className === 'plr-link-queue-bar');
      must(!!bar, '缺冲突/暂停提示条');
      const serverBtns = findByClass(bar, 'plr-link-conflict-server');
      const mineBtns = findByClass(bar, 'plr-link-conflict-mine');
      const retryBtns = findByClass(bar, 'plr-link-retry');
      eq(serverBtns.length, 1);
      eq(serverBtns[0].textContent, '用服务端的');
      eq(mineBtns.length, 1);
      eq(mineBtns[0].textContent, '用我的');
      eq(retryBtns.length, 1);
      eq(retryBtns[0].textContent, '重试保存');
      serverBtns[0].onclick({ preventDefault() {} });
      mineBtns[0].onclick({ preventDefault() {} });
      retryBtns[0].onclick({ preventDefault() {} });
      await drain(3);
      eq(resolved, [['op_1', 'server'], ['op_1', 'mine']]);
      eq(retries, 1);
      state = { ...state, conflicts: [], paused: [] };
      ui.render();
      must(!host._children.some(c => c.className === 'plr-link-queue-bar'), '清单清空后提示条应消失');
      ui.destroy();
    });
  });

  await ta('T-81 恢复快照横幅清单（DOM 桩）：新建重放成功，待存改与删进 manualLinks 横幅不重放，知道了后清快照', async () => {
    const key = 'lxp.plr.recover.p_manual';
    const storage = makeLocalStorage();
    storage.setItem(key, JSON.stringify({
      canvas: { x: 2, y: 3, zoom: 1.1 },
      notes: {
        pn_1: { x: 1, y: 1, w: 6, h: 5, z: 1, open: true },
        pn_2: { x: 9, y: 1, w: 6, h: 5, z: 2, open: true },
      },
      baseUpdatedAt: 'T_snap',
      unsavedLinks: [
        { kind: 'create', ref: 'tmp_old', request: { from: 'pn_1', to: 'pn_2', type: 'refutes', label: '新连线' }, before: null, attempts: 2, state: 'paused', waitsFor: null },
        { kind: 'update', ref: 'l1', request: { label: 'mine' }, before: { type: 'supports', label: 'old' }, attempts: 1, state: 'uncertain', waitsFor: null },
        { kind: 'delete', ref: 'l2', request: null, before: { type: 'cites', label: 'del' }, attempts: 1, state: 'paused', waitsFor: null },
      ],
      manualLinks: [],
      savedAt: Date.now(),
    }));
    await withFakeBrowser(async (b) => {
      const paper = makePaper('p_manual', 'Manual links restore');
      const n1 = makeSummaryNote('p_manual', 'pn_1', 'one');
      const n2 = makeSummaryNote('p_manual', 'pn_2', 'two');
      const serverLayout = {
        schema: 'paper-layout/1', paper: 'p_manual', canvas: { x: 0, y: 0, zoom: 1 },
        notes: {}, updatedAt: 'T_srv',
      };
      const serverLinks = [
        { id: 'l1', from: 'pn_1', to: 'pn_2', type: 'supports', label: 'old', createdAt: 'C1', updatedAt: 'L1' },
        { id: 'l2', from: 'pn_2', to: 'pn_1', type: 'cites', label: 'del', createdAt: 'C2', updatedAt: 'L2' },
      ];
      const posts = [];
      const puts = [];
      const patches = [];
      const deletes = [];
      globalThis.fetch = function (url, init) {
        url = String(url); init = init || {};
        const method = String(init.method || 'GET').toUpperCase();
        if (url === '/api/paper-library/papers/p_manual' && method === 'GET')
          return Promise.resolve(mkRes({
            paper, notes: [n1, n2], layout: serverLayout, layoutCorrupt: false,
            links: serverLinks.map(l => ({ ...l })), linksUpdatedAt: 'T1', danglingLinkIds: [], linksCorrupt: false,
          }));
        if (url === '/api/paper-library/papers/p_manual/links' && method === 'GET')
          return Promise.resolve(mkRes({ links: serverLinks.map(l => ({ ...l })), updatedAt: 'T1', dangling: [], corrupt: false }));
        if (url === '/api/paper-library/papers/p_manual/links' && method === 'POST') {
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
        if (url === '/api/paper-library/papers/p_manual/layout' && method === 'PUT') {
          const body = JSON.parse(init.body);
          puts.push(body);
          return Promise.resolve(mkRes({ layout: { ...serverLayout, canvas: body.canvas, notes: body.notes, updatedAt: 'T9' } }));
        }
        return Promise.resolve(mkRes({ error: 'not found' }, 404));
      };
      const mod = await import('../src/paper-library.js?queue-manual-restore=' + Date.now());
      mod.openReader('p_manual');
      let el = null;
      for (let i = 0; i < 40 && !el; i++) {
        await tick();
        el = b.dom.body._children.find(c => c.className === 'plr-overlay');
        if (el && el.querySelector('#plrTitle').textContent !== 'Manual links restore') el = null;
      }
      must(!!el, '阅读器未加载');
      const notices = el.querySelector('#plrNotices');
      must(/发现未保存的本地恢复/.test(notices.innerHTML), '缺恢复提示');
      notices.querySelector('[data-recovery="restore"]').onclick();
      must(await waitFor(() => posts.length === 1 && puts.length === 1 && patches.length === 0 && deletes.length === 0, 1500),
        '恢复后未重放新建/保存布局或错误地重放了改删：posts=' + JSON.stringify(posts) + ' puts=' + puts.length +
        ' patches=' + patches.length + ' deletes=' + deletes.length);
      eq(posts[0], { from: 'pn_1', to: 'pn_2', type: 'refutes', label: '新连线' });
      eq(patches.length, 0, '待存改不自动重放');
      eq(deletes.length, 0, '待存删不自动重放');
      eq(serverLinks.find(l => l.id === 'l1').label, 'old', '服务端 l1 不被改');
      eq(serverLinks.some(l => l.id === 'l2'), true, '服务端 l2 不被删');
      must(await waitFor(() => /知道了/.test(notices.innerHTML) && /修改连线 l1/.test(notices.innerHTML) && /删除连线 l2/.test(notices.innerHTML), 1200),
        'manualLinks 横幅未列出改与删/知道了：' + notices.innerHTML);
      const snap = JSON.parse(storage.getItem(key));
      eq(snap.unsavedLinks, [], '恢复后新建已完成，队列为空');
      eq(snap.manualLinks.length, 2, '改与删在 manualLinks 清单里：' + JSON.stringify(snap.manualLinks));
      eq(snap.manualLinks[0].kind, 'update');
      eq(snap.manualLinks[1].kind, 'delete');
      eq(puts[0].canvas, { x: 2, y: 3, zoom: 1.1 }, '恢复后布局与刷新前一致');
      eq(puts[0].notes.pn_1.open, true);
      must(!!storage.getItem(key), 'manualLinks 未清空前快照不应清除');
      notices.querySelector('[data-manual-ack]').onclick();
      must(await waitFor(() => storage.getItem(key) === null, 1200), '知道了后且队列空、布局已保存，快照应清除');
      must(!/修改连线 l1|删除连线 l2/.test(notices.innerHTML), '知道了后横幅清单应消失');
      eq(mod.getSafeState().safe, false);
      await mod.closeReader();
      await drain(4);
    }, { localStorage: storage, confirm: () => true });
  });

  /* T-96 单独放在下一个 await ta（随机序列不变量） */
  await ta('T-96 待存队列随机序列不变量：固定种子集合、两代恢复快照、每一步检查四条不变量', async () => {
    /* 固定种子集合（可重复）；假服务端 + 一个待处理队列（从旧到新）+ 本会话快照（D-44，不合并） */
    const SEEDS = [1, 7, 42, 20261224, 5, 99];
    const TYPES = ['supports', 'refutes', 'extends', 'depends', 'cites'];
    const NODES = ['pn_a', 'pn_b', 'pn_c'];
    function mulberry32(a) {
      return function () {
        a |= 0; a = (a + 0x6D2B79F5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    function mkRand(seed) {
      const r = mulberry32(seed);
      return {
        next: r,
        int(n) { return Math.floor(r() * n); },
        pick(arr) { return arr[Math.floor(r() * arr.length)]; },
        chance(p) { return r() < p; },
      };
    }
    const coverage = {
      create: 0, update: 0, delete: 0, undo: 0, offline: 0, timeout: 0, fivexx: 0, conflict409: 0,
      readFailEvent: 0, readFailActual: 0, readOk: 0, readStale: 0,
      close: 0, closeNonEmpty: 0, restore: 0, restoreFreshCreates: 0, pendingRollover: 0,
    };

    for (const seed of SEEDS) {
      const rnd = mkRand(seed);
      const server = {
        links: [
          { id: 'l_s1', from: 'pn_a', to: 'pn_b', type: 'supports', label: 'old1', createdAt: 'C0', updatedAt: 'L1' },
          { id: 'l_s2', from: 'pn_b', to: 'pn_c', type: 'cites', label: 'old2', createdAt: 'C0', updatedAt: 'L2' },
        ],
        updatedAt: 'T1',
        mutationSeq: 0,
        writeSeq: 0,
        nextId: 1,
        nextT: 1,
      };
      let clock = 500000;
      let readSuccessCount = 0;
      let clientWriteEpoch = 0;
      let readIssueEpoch = 0;
      let lastAcceptedReadEpoch = 0;
      let knownView = { links: clone(server.links), updatedAt: server.updatedAt, mutationSeq: server.mutationSeq };
      const violations = [];
      let saver = null;
      let activeInstance = null;
      let sessionSnap = null;
      let pendingQueue = [];
      let manualLinks = [];
      let layoutMeta = { canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: server.updatedAt };
      let observedUncertain = Object.create(null);
      let nextOutcome = null;
      let serverReadFail = false;
      let heldRead = null;
      let holdNextReadFlag = false;
      const restorePromises = [];

      function keyOf(op) {
        if (!op) return '';
        return [op.kind, op.ref, JSON.stringify(op.request || null), JSON.stringify(op.before || null)].join('|');
      }
      function opKeyForSnapshot(op) {
        return [op.kind || op.op, op.ref || op.linkId, JSON.stringify(op.request || null), JSON.stringify(op.before || null)].join('|');
      }
      function mergeManual(a, b) {
        const out = [];
        const seen = new Set();
        for (const item of [].concat(a || [], b || [])) {
          if (!item || typeof item !== 'object') continue;
          const k = JSON.stringify(item);
          if (seen.has(k)) continue;
          seen.add(k);
          out.push(clone(item));
        }
        return out;
      }
      function findLink(list, id) { return list.find(l => l.id === id) || null; }
      function currentInflightOp() {
        if (!saver) return null;
        return saver.getPendingRecovery().find(o => o.state === 'inflight') || null;
      }
      function checkInvariant1(kind, id, body) {
        if (kind !== 'update' && kind !== 'delete') return;
        const op = currentInflightOp();
        if (!op) { violations.push('inv1 写入时队列里没有对应 inflight 笔：' + kind + ':' + id); return; }
        const before = op.before;
        if (!before) { violations.push('inv1 改/删缺少 before：' + kind + ':' + id); return; }
        const target = findLink(knownView.links, id);
        if (!target) { violations.push('inv1 目标不在最近读到的服务端视图就发请求：' + id); return; }
        if (target.type !== before.type || String(target.label || '').trim() !== String(before.label || '').trim()) {
          violations.push('inv1 发送前检查未通过就发请求：' + id + ' before=' + JSON.stringify(before) +
            ' known=' + JSON.stringify(target));
        }
      }
      function applyKnown(resp, kind, id) {
        if (!resp) return;
        if (kind === 'create' && resp.link) {
          knownView.links = knownView.links.filter(l => l.id !== resp.link.id);
          knownView.links.push(clone(resp.link));
        } else if (kind === 'update' && resp.link) {
          const i = knownView.links.findIndex(l => l.id === resp.link.id);
          if (i >= 0) knownView.links[i] = clone(resp.link);
          else knownView.links.push(clone(resp.link));
        } else if (kind === 'delete') {
          knownView.links = knownView.links.filter(l => l.id !== id);
        }
        if (resp.updatedAt !== undefined) knownView.updatedAt = resp.updatedAt;
        knownView.mutationSeq = server.mutationSeq;
      }
      function consumeWriteOutcome() {
        const out = nextOutcome || 'normal';
        nextOutcome = null;
        return out;
      }
      function applyWriteToServer(kind, id, body) {
        let resp;
        if (kind === 'create') {
          const l = {
            id: 'l_c' + (server.nextId++), from: body.from, to: body.to, type: body.type,
            label: body.label == null ? '' : body.label, createdAt: 'C' + server.nextId, updatedAt: 'L' + (++server.nextT),
          };
          const dup = server.links.find(x => x.from === l.from && x.to === l.to && x.type === l.type);
          if (dup) return { reject: makeErr(422, 'link_duplicate', { message: '关系已存在' }) };
          server.links.push(l);
          server.updatedAt = 'T' + (++server.nextT);
          server.mutationSeq++;
          server.writeSeq++;
          resp = { link: clone(l), updatedAt: server.updatedAt };
          return { resp };
        }
        if (kind === 'update') {
          const idx = server.links.findIndex(l => l.id === id);
          if (idx < 0) return { reject: makeErr(404, 'not_found') };
          if (body.baseUpdatedAt !== server.updatedAt)
            return { reject: makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: server.updatedAt } }) };
          const next = clone(server.links[idx]);
          if (body.type !== undefined) next.type = body.type;
          if (body.label !== undefined) next.label = body.label;
          next.updatedAt = 'L' + (++server.nextT);
          server.links[idx] = next;
          server.updatedAt = 'T' + (++server.nextT);
          server.mutationSeq++;
          server.writeSeq++;
          resp = { link: clone(next), updatedAt: server.updatedAt };
          return { resp };
        }
        const idx = server.links.findIndex(l => l.id === id);
        if (idx < 0) return { reject: makeErr(404, 'not_found') };
        if (body.baseUpdatedAt !== server.updatedAt)
          return { reject: makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: server.updatedAt } }) };
        const removed = server.links.splice(idx, 1)[0];
        server.updatedAt = 'T' + (++server.nextT);
        server.mutationSeq++;
        server.writeSeq++;
        resp = { deleted: true, link: clone(removed), updatedAt: server.updatedAt };
        return { resp };
      }
      function writeHandler(kind, id, body) {
        checkInvariant1(kind, id, body);
        const out = consumeWriteOutcome();
        if (out === 'offline' || out === 'timeoutBefore' || out === '5xxBefore' || out === '409') {
          if (out === '409' && (kind === 'update' || kind === 'delete'))
            return Promise.reject(makeErr(409, 'updated_at_mismatch', { serverVersion: { updatedAt: server.updatedAt } }));
          if (out === 'offline') return Promise.reject(makeErr(undefined, 'offline', { offline: true, message: '离线' }));
          if (out === 'timeoutBefore')
            return Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '超时' }));
          return Promise.reject(makeErr(500, undefined, { message: 'server 500' }));
        }
        const applied = applyWriteToServer(kind, id, body);
        if (applied.reject) return Promise.reject(applied.reject);
        if (out === 'timeoutAfter')
          return Promise.reject(makeErr(undefined, undefined, { timeout: true, message: '响应超时' }));
        if (out === '5xxAfter')
          return Promise.reject(makeErr(502, undefined, { message: '网关错误' }));
        clientWriteEpoch++;
        applyKnown(applied.resp, kind, id);
        return Promise.resolve(applied.resp);
      }

      function currentSessionPayload(queueOps) {
        const q = queueOps || (saver ? saver.getPendingRecovery() : []);
        return {
          canvas: clone(layoutMeta.canvas),
          notes: clone(layoutMeta.notes),
          baseUpdatedAt: layoutMeta.baseUpdatedAt,
          unsavedLinks: q.map(clone),
          manualLinks: manualLinks.map(clone),
          savedAt: clock,
        };
      }
      function syncSessionSnapshot() {
        if (!saver) { sessionSnap = null; return; }
        const q = saver.getPendingRecovery();
        if (q.length > 0 || manualLinks.length > 0) sessionSnap = currentSessionPayload(q);
        else sessionSnap = null;
      }
      function openSession() {
        /* D-44 打开：本会话快照残留整份追加到待处理队列末尾并删除本会话快照；manual 从空开始 */
        if (sessionSnap) {
          pendingQueue.push(clone(sessionSnap));
          coverage.pendingRollover++;
          sessionSnap = null;
        }
        manualLinks = [];
        makeSaver();
      }
      function syncUncertain(stepDesc) {
        if (!saver) return;
        const q = saver.getPendingRecovery();
        const cur = Object.create(null);
        for (const op of q) {
          if (op.state !== 'uncertain') continue;
          const k = keyOf(op);
          cur[k] = (cur[k] || 0) + 1;
        }
        const keys = new Set(Object.keys(observedUncertain).concat(Object.keys(cur)));
        for (const k of keys) {
          let marks = (observedUncertain[k] || []).slice();
          const want = cur[k] || 0;
          if (want < marks.length) {
            let leaving = marks.length - want;
            const canRetire = marks.filter(m => m < readSuccessCount).length;
            if (leaving > canRetire) {
              violations.push('inv3 结果不明的笔未成功读到关系就离开 uncertain/重发（' + stepDesc + '）：' + k +
                ' ' + marks.length + '->' + want + ' readSuccess=' + readSuccessCount + ' marks=' + JSON.stringify(marks));
            }
            const next = [];
            for (const m of marks) {
              if (leaving > 0 && m < readSuccessCount) { leaving--; continue; }
              next.push(m);
            }
            while (leaving > 0 && next.length) { next.shift(); leaving--; }
            marks = next;
          } else if (want > marks.length) {
            for (let i = marks.length; i < want; i++) marks.push(readSuccessCount);
          }
          if (marks.length) observedUncertain[k] = marks;
          else delete observedUncertain[k];
        }
      }
      function checkInvariant2(stepDesc, pendingBefore) {
        if (!saver) return;
        const q = saver.getPendingRecovery();
        if ((q.length > 0 || manualLinks.length > 0) && !sessionSnap) {
          violations.push('inv2 队列/清单非空时本会话快照应存在（' + stepDesc + '）');
        }
        if (sessionSnap) {
          const snapList = Array.isArray(sessionSnap.unsavedLinks) ? sessionSnap.unsavedLinks : [];
          const qc = Object.create(null);
          const sc = Object.create(null);
          for (const op of q) { const k = opKeyForSnapshot(op); qc[k] = (qc[k] || 0) + 1; }
          for (const op of snapList) { const k = opKeyForSnapshot(op); sc[k] = (sc[k] || 0) + 1; }
          for (const k of Object.keys(qc)) {
            if ((sc[k] || 0) < qc[k]) {
              violations.push('inv2 本会话快照未包含队列全部未完成笔（' + stepDesc + '）：' + k +
                ' need=' + qc[k] + ' got=' + (sc[k] || 0));
            }
          }
          for (const k of Object.keys(sc)) {
            if (sc[k] > (qc[k] || 0)) {
              violations.push('inv2 本会话快照含队列之外的多余笔（' + stepDesc + '）：' + k +
                ' got=' + sc[k] + ' queue=' + (qc[k] || 0));
            }
          }
        }
        /* 待处理快照队列原样保留：当前会话只能整代追加（打开时残留）或在恢复时移除队首，不能改写里面已有内容 */
        const pendingNow = pendingQueue.map(x => JSON.stringify(x));
        const before = pendingBefore || [];
        const same = pendingNow.length === before.length && pendingNow.every((x, i) => x === before[i]);
        const droppedHead = pendingNow.length === before.length - 1 && pendingNow.every((x, i) => x === before[i + 1]);
        const appended = pendingNow.length >= before.length && before.every((x, i) => pendingNow[i] === x);
        if (!(same || droppedHead || appended)) {
          violations.push('inv2 待处理快照队列被当前会话改写（' + stepDesc + '）：before=' + JSON.stringify(before) +
            ' now=' + JSON.stringify(pendingNow));
        }
      }
      function checkInvariant3(stepDesc) { syncUncertain(stepDesc); }
      function checkInvariant4(stepDesc) {
        if (!saver) return;
        if (saver.getPendingCount() !== 0) return;
        if (knownView.mutationSeq !== server.mutationSeq) return;
        const local = saver.getState().links
          .map(l => ({ id: l.id, from: l.from, to: l.to, type: l.type, label: l.label }))
          .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        const remote = server.links
          .map(l => ({ id: l.id, from: l.from, to: l.to, type: l.type, label: l.label }))
          .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
        if (JSON.stringify(local) !== JSON.stringify(remote)) {
          violations.push('inv4 队列清空后本地≠服务端（' + stepDesc + '）：local=' +
            JSON.stringify(local) + ' server=' + JSON.stringify(remote));
        }
      }
      function makeSaver() {
        let instance = null;
        const deps = {
          createLink(pid, payload) {
            return Promise.resolve().then(() => writeHandler('create', null, clone(payload)));
          },
          updateLink(id, body) {
            return Promise.resolve().then(() => writeHandler('update', id, clone(body)));
          },
          deleteLink(id, body) {
            return Promise.resolve().then(() => writeHandler('delete', id, clone(body)));
          },
          fetchLinks(pid) {
            if (serverReadFail) {
              serverReadFail = false;
              coverage.readFailActual++;
              return Promise.reject(new Error('read failed'));
            }
            if (rnd.chance(0.06)) {
              coverage.readFailActual++;
              return Promise.reject(new Error('read flaky'));
            }
            const epoch = ++readIssueEpoch;
            const captured = {
              links: clone(server.links), updatedAt: server.updatedAt,
              dangling: [], corrupt: false,
              _mutationSeq: server.mutationSeq, _clientEpoch: clientWriteEpoch, _epoch: epoch,
            };
            if (holdNextReadFlag && !heldRead) {
              holdNextReadFlag = false;
              return new Promise((resolve, reject) => {
                heldRead = { resolve, reject, captured, instance };
              });
            }
            readSuccessCount++;
            lastAcceptedReadEpoch = epoch;
            coverage.readOk++;
            knownView = {
              links: clone(captured.links), updatedAt: captured.updatedAt,
              mutationSeq: captured._mutationSeq,
            };
            return Promise.resolve({ links: captured.links, updatedAt: captured.updatedAt, dangling: [], corrupt: false });
          },
          isBlocked: () => false,
          onChange() {
            if (!instance || saver !== instance) return;
            syncUncertain('onChange');
            /* 生产里 onChange=handleLinksChange 会按当前队列/清单写本会话快照；这里只在事件里同步，
               不在步骤末尾按队列重算，这样漏 emit 导致的快照滞后会被不变量 2 抓到 */
            syncSessionSnapshot();
          },
          onToast() {},
          wait() { return Promise.resolve(); },
          now: () => clock,
          /* 撤销删除窗口只由可控时钟与 clearTimeout 决定：不吐真实计时器，避免 wall-clock 影响固定种子序列的可重复性 */
          setTimeout() { return 0; },
          clearTimeout() {},
        };
        instance = createLinkSaver(deps);
        saver = instance;
        activeInstance = instance;
        saver.load('p_rand', { links: clone(server.links), updatedAt: server.updatedAt, dangling: [], corrupt: false });
        knownView = { links: clone(server.links), updatedAt: server.updatedAt, mutationSeq: server.mutationSeq };
        observedUncertain = Object.create(null);
        return saver;
      }
      function releaseHeldRead() {
        if (!heldRead) return;
        const h = heldRead;
        heldRead = null;
        const accepted = h.instance === saver && h.instance === activeInstance &&
          clientWriteEpoch === h.captured._clientEpoch && h.captured._epoch > lastAcceptedReadEpoch;
        if (accepted) {
          readSuccessCount++;
          lastAcceptedReadEpoch = h.captured._epoch;
          coverage.readOk++;
          knownView = {
            links: clone(h.captured.links), updatedAt: h.captured.updatedAt,
            mutationSeq: h.captured._mutationSeq,
          };
        } else {
          coverage.readStale++;
        }
        h.resolve({ links: clone(h.captured.links), updatedAt: h.captured.updatedAt, dangling: [], corrupt: false });
      }
      function releaseHeldRaw() {
        if (!heldRead) return;
        const h = heldRead;
        heldRead = null;
        h.resolve({ links: clone(h.captured.links), updatedAt: h.captured.updatedAt, dangling: [], corrupt: false });
      }
      async function settle() {
        for (let i = 0; i < 3; i++) await tick();
      }

      /* 初始：待处理队列里已有一代旧快照；本会话键里还残留上一代崩溃时的快照（打开后挪到队尾） */
      pendingQueue = [{
        canvas: { x: 1, y: 2, zoom: 1 }, notes: {}, baseUpdatedAt: 'T0_old',
        unsavedLinks: [{
          kind: 'create', ref: 'tmp_old',
          request: { from: 'pn_a', to: 'pn_c', type: 'extends', label: 'prev-old' },
          before: null, attempts: 1, state: 'queued', waitsFor: null,
        }],
        manualLinks: [], savedAt: clock - 2000,
      }];
      sessionSnap = {
        canvas: { x: 0, y: 0, zoom: 1 }, notes: {}, baseUpdatedAt: server.updatedAt,
        unsavedLinks: [{
          kind: 'create', ref: 'tmp_res',
          request: { from: 'pn_b', to: 'pn_c', type: 'depends', label: 'prev-res' },
          before: null, attempts: 1, state: 'queued', waitsFor: null,
        }],
        manualLinks: [], savedAt: clock - 1000,
      };
      openSession();

      const STEPS = 90;
      for (let step = 0; step < STEPS; step++) {
        const heldAtStart = heldRead;
        const pendingBefore = pendingQueue.map(x => JSON.stringify(x));
        const actionRoll = rnd.next();
        let desc = '';
        const doWrite = async (fn) => {
          const p = fn();
          await Promise.resolve(p).catch(() => {});
          await settle();
        };
        if (actionRoll < 0.14) {
          desc = 'create'; coverage.create++;
          const from = rnd.pick(NODES);
          let to = rnd.pick(NODES);
          if (to === from) to = NODES[(NODES.indexOf(from) + 1) % NODES.length];
          const type = rnd.pick(TYPES);
          const label = rnd.chance(0.5) ? 'L' + rnd.int(5) : '';
          if (nextOutcome === null && rnd.chance(0.25)) nextOutcome = rnd.pick(['offline', 'timeoutBefore', 'timeoutAfter', '5xxBefore', '5xxAfter']);
          await doWrite(() => saver.create({ from, to, type, label }));
        } else if (actionRoll < 0.30) {
          desc = 'update'; coverage.update++;
          const localLinks = saver.getState().links;
          if (localLinks.length) {
            const target = rnd.pick(localLinks);
            const patch = rnd.chance(0.5) ? { label: 'L' + rnd.int(5) } : { type: rnd.pick(TYPES) };
            if (patch.type && patch.type === target.type) patch.label = 'L' + rnd.int(5);
            if (nextOutcome === null && rnd.chance(0.25)) nextOutcome = rnd.pick(['offline', 'timeoutBefore', 'timeoutAfter', '5xxBefore', '5xxAfter', '409']);
            await doWrite(() => saver.update(target.id, patch));
          }
        } else if (actionRoll < 0.42) {
          desc = 'delete'; coverage.delete++;
          const localLinks = saver.getState().links;
          if (localLinks.length) {
            const target = rnd.pick(localLinks);
            if (nextOutcome === null && rnd.chance(0.25)) nextOutcome = rnd.pick(['offline', 'timeoutBefore', 'timeoutAfter', '5xxBefore', '5xxAfter', '409']);
            await doWrite(() => saver.remove(target.id));
          }
        } else if (actionRoll < 0.47) {
          desc = 'undoDelete';
          if (saver.canUndoDelete()) {
            coverage.undo++;
            await doWrite(() => saver.undoDelete());
          }
        } else if (actionRoll < 0.53) {
          desc = 'offline'; coverage.offline++;
          nextOutcome = 'offline';
        } else if (actionRoll < 0.59) {
          desc = 'timeout'; coverage.timeout++;
          nextOutcome = rnd.chance(0.5) ? 'timeoutBefore' : 'timeoutAfter';
        } else if (actionRoll < 0.65) {
          desc = '5xx'; coverage.fivexx++;
          nextOutcome = rnd.chance(0.5) ? '5xxBefore' : '5xxAfter';
        } else if (actionRoll < 0.70) {
          desc = '409'; coverage.conflict409++;
          nextOutcome = '409';
        } else if (actionRoll < 0.76) {
          desc = 'readFail'; coverage.readFailEvent++;
          serverReadFail = true;
          await saver.refreshLinks().catch(() => {});
          await settle();
        } else if (actionRoll < 0.84) {
          desc = 'readOk';
          await saver.refreshLinks().catch(() => {});
          await settle();
        } else if (actionRoll < 0.90) {
          desc = 'closeReader'; coverage.close++;
          if (sessionSnap || pendingQueue.length) coverage.closeNonEmpty++;
          const oldSaver = saver;
          /* D-44 关闭顺序：先同步写本会话快照（只写本会话键）→ 冲刷连线 → 布局保存成功则按剩余写/清；待处理队列不动 */
          if (oldSaver.getPendingCount() > 0 || manualLinks.length > 0) {
            sessionSnap = currentSessionPayload(oldSaver.getPendingRecovery());
          }
          if (typeof oldSaver.cancelRestore === 'function') { try { oldSaver.cancelRestore(); } catch (_) {} }
          await oldSaver.flush().catch(() => {});
          const remainingLinks = oldSaver.getPendingRecovery();
          if (remainingLinks.length > 0 || manualLinks.length > 0) {
            sessionSnap = currentSessionPayload(remainingLinks);
          } else {
            sessionSnap = null;
          }
          oldSaver.destroy();
          if (heldRead) releaseHeldRaw();
          await settle();
          /* 下一次打开：加载完后把本会话快照残留整份追到待处理队列末尾并删除本会话快照 */
          openSession();
        } else {
          desc = 'restoreSnapshot';
          if (pendingQueue.length > 0) {
            const head = clone(pendingQueue[0]);
            const parsed = parseRecoveryLinks(head);
            coverage.restore++;
            manualLinks = mergeManual(manualLinks, parsed.manualLinks);
            if (head.canvas && typeof head.canvas === 'object') layoutMeta.canvas = clone(head.canvas);
            if (head.notes && typeof head.notes === 'object') layoutMeta.notes = clone(head.notes);
            if (typeof head.baseUpdatedAt === 'string' && head.baseUpdatedAt) layoutMeta.baseUpdatedAt = head.baseUpdatedAt;
            const pendingBeforeRestore = saver.getPendingCount();
            holdNextReadFlag = true;
            const rp = saver.restorePending(parsed.creates);
            restorePromises.push(Promise.resolve(rp).catch(() => {}));
            if (parsed.creates.length > 0 && pendingBeforeRestore === 0) coverage.restoreFreshCreates++;
            /* 写一次本会话快照；然后移除队首 */
            sessionSnap = currentSessionPayload(saver.getPendingRecovery());
            pendingQueue.shift();
            await tick();
            holdNextReadFlag = false;
          } else {
            await tick();
          }
        }
        /* 上一步开始挂起的读（恢复读）留到下一步动作之后才回来：模拟读在途期间写入/新读推进 */
        if (heldRead && heldRead === heldAtStart) {
          releaseHeldRead();
          await settle();
        }
        await settle();
        checkInvariant2(desc + '#' + step, pendingBefore);
        checkInvariant3(desc + '#' + step);
        checkInvariant4(desc + '#' + step);
        if (violations.length) break;
      }
      /* 清理：释放仍挂起的读、销毁会话，避免跨种子残留 */
      if (heldRead) releaseHeldRaw();
      saver.destroy();
      await Promise.allSettled(restorePromises);
      await drain(2);
      if (violations.length) {
        throw new Error('seed=' + seed + ' 违反不变量：\n' + violations.slice(0, 5).join('\n'));
      }
    }
    must(coverage.create > 0 && coverage.update > 0 && coverage.delete > 0,
      '随机序列未覆盖新建/改/删：' + JSON.stringify(coverage));
    must(coverage.undo > 0, '随机序列未覆盖撤销删除：' + JSON.stringify(coverage));
    must(coverage.offline > 0 && coverage.timeout > 0 && coverage.fivexx > 0 && coverage.conflict409 > 0,
      '随机序列未覆盖离线/超时/5xx/409：' + JSON.stringify(coverage));
    must(coverage.readFailEvent > 0 && coverage.readFailActual > 0 && coverage.readOk > 0,
      '随机序列未覆盖读失败/读成功：' + JSON.stringify(coverage));
    must(coverage.close > 0 && coverage.closeNonEmpty > 0,
      '随机序列未覆盖关闭阅读器（含非空快照）：' + JSON.stringify(coverage));
    must(coverage.restore > 0 && coverage.restoreFreshCreates > 0,
      '随机序列未覆盖恢复快照（且有可重放新建）：' + JSON.stringify(coverage));
    must(coverage.pendingRollover > 0, '随机序列未覆盖本会话快照残留挪进待处理队列：' + JSON.stringify(coverage));
    must(coverage.readStale > 0, '随机序列未覆盖读在途期间写入/过期读丢弃：' + JSON.stringify(coverage));
  });
}
