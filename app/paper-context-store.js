/**
 * paper-context-store.js · 切片 6 阅读上下文内存槽与提问队列（纯内存，非持久真源）
 * ------------------------------------------------------------
 * 工厂 createContextStore(opts) 返回：
 *   { putSelection, putPage, getCurrent, addQuestion, getQuestion, listQuestions, size }
 *
 * 约束：
 *   - 不碰 fs、不建定时器、不 import paper-library-store 以外的模块；
 *   - 不落盘；重启/丢失不影响 .md 落盘笔记（INV-6.1）；
 *   - 所有业务错误都是带数值 status（4xx）与 code 的 Error，不进通用安全状态；
 *   - getCurrent 只查内存，不依赖任何论文 resolver（0A D-62）；
 *   - stale 按注入的 now() 惰性计算（默认 staleMs=120000；120000ms 恰为 false、120001ms 为 true）；
 *   - 入队快照深拷贝冻结，重复消费不刷新 consumedAt。
 */
import crypto from 'node:crypto';
import { _internalFormat } from './paper-library-store.js';

const PAPER_ID_RE = /^p_[A-Za-z0-9-]+$/;
const PDF_ID_RE = /^sha256:[a-f0-9]{64}$/;
const QUESTION_ID_RE = /^pq_[A-Za-z0-9-]+$/;
const EMPTY_CURRENT_HINT = '当前没有阅读上下文：请在 LXP 阅读器里划选一段文字';
const EMPTY_QUESTION_HINT = '问题槽是空的：请在 LXP 阅读器划选后点「提问」或输入 /lxp-q';

function ctxErr(status, code, message, extra) {
  const e = new Error(message || code || 'context error');
  e.status = status;
  e.code = code;
  if (extra) Object.assign(e, extra);
  return e;
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function clone(v) {
  return JSON.parse(JSON.stringify(v));
}

function codePointCount(s) {
  return Array.from(s).length;
}

function truncateCodePoints(s, max, keep) {
  const arr = Array.from(s);
  if (arr.length <= max) return { text: s, truncated: false, length: arr.length };
  return {
    text: keep === 'tail' ? arr.slice(arr.length - max).join('') : arr.slice(0, max).join(''),
    truncated: true,
    length: arr.length,
  };
}

function positiveInt(v, dflt) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : dflt;
}

export function createContextStore(opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  const nowMs = typeof o.now === 'function'
    ? function () { const v = Number(o.now()); return Number.isFinite(v) ? v : Date.now(); }
    : function () { return Date.now(); };
  const staleMs = positiveInt(o.staleMs, 120000);
  const maxQuestions = positiveInt(o.maxQuestions, 20);
  const maxContextChars = positiveInt(o.maxContextChars, 1000);
  const maxSelectedChars = positiveInt(o.maxSelectedChars, 8000);

  const byPaper = new Map();
  let latestPaperId = null;
  const questions = [];

  function nowIso() {
    return new Date(nowMs()).toISOString();
  }

  function staleHintOf() {
    return '选区快照已超过 ' + Math.ceil(staleMs / 1000) + ' 秒，请先向用户确认仍是这一段';
  }

  function decorateSnapshot(snap) {
    const now = nowMs();
    const captured = Date.parse(snap.capturedAt);
    const ageMs = Number.isFinite(captured) ? Math.max(0, now - captured) : 0;
    const stale = ageMs > staleMs;
    const out = Object.assign(clone(snap), {
      ageSeconds: Math.floor(ageMs / 1000),
      stale: stale,
    });
    if (stale) out.staleHint = staleHintOf();
    return out;
  }

  function validateSnapshotInput(raw, paperMeta) {
    if (!isPlainObject(raw)) throw ctxErr(422, 'invalid_snapshot', '快照必须是 JSON 对象');
    const paperId = raw.paperId;
    if (typeof paperId !== 'string' || !PAPER_ID_RE.test(paperId))
      throw ctxErr(422, 'invalid_snapshot', '快照 paperId 缺失或非法');
    const meta = isPlainObject(paperMeta) ? paperMeta : null;
    if (meta && meta.id !== paperId)
      throw ctxErr(422, 'invalid_snapshot', 'paperMeta 与快照 paperId 不一致');

    let pdfId = raw.pdfId === undefined ? null : raw.pdfId;
    if (pdfId !== null) {
      if (typeof pdfId !== 'string' || !PDF_ID_RE.test(pdfId))
        throw ctxErr(422, 'invalid_snapshot', 'pdfId 格式非法');
    }
    if (meta) {
      const expectedPdfId = meta.pdfId == null ? null : meta.pdfId;
      if (pdfId !== expectedPdfId) throw ctxErr(422, 'pdf_mismatch', 'pdfId 与论文当前 PDF 不一致');
    }

    if (raw.anchor == null) throw ctxErr(422, 'invalid_snapshot', 'anchor 必填');
    let anchor;
    try {
      anchor = _internalFormat.normalizeAnchor(raw.anchor);
    } catch (e) {
      throw ctxErr(422, 'invalid_snapshot', (e && e.message) || 'anchor 非法');
    }
    if (!anchor) throw ctxErr(422, 'invalid_snapshot', 'anchor 非法');
    if (meta && Number.isInteger(meta.pages) && anchor.page > meta.pages)
      throw ctxErr(422, 'invalid_snapshot', 'anchor.page 超出 PDF 页数');

    const anchorQuote = anchor.quote == null ? '' : anchor.quote;
    if (raw.quote !== undefined && raw.quote !== anchorQuote)
      throw ctxErr(422, 'invalid_snapshot', 'quote 必须与 anchor.quote 一致');

    let selectedRaw;
    if (raw.selectedText !== undefined && raw.selectedText !== null) {
      if (typeof raw.selectedText !== 'string')
        throw ctxErr(422, 'invalid_snapshot', 'selectedText 必须是字符串');
      selectedRaw = raw.selectedText;
    } else if (raw.quote !== undefined && raw.quote !== null) {
      selectedRaw = raw.quote;
    } else {
      selectedRaw = anchorQuote;
    }
    const selectedCode = Array.from(selectedRaw);
    const selectedText = selectedCode.length > maxSelectedChars
      ? selectedCode.slice(0, maxSelectedChars).join('')
      : selectedRaw;
    const truncated = raw.truncated === true || selectedCode.length > maxSelectedChars;

    let contextBefore = '';
    if (raw.contextBefore !== undefined && raw.contextBefore !== null) {
      if (typeof raw.contextBefore !== 'string')
        throw ctxErr(422, 'invalid_snapshot', 'contextBefore 必须是字符串');
      contextBefore = truncateCodePoints(raw.contextBefore, maxContextChars, 'tail').text;
    }
    let contextAfter = '';
    if (raw.contextAfter !== undefined && raw.contextAfter !== null) {
      if (typeof raw.contextAfter !== 'string')
        throw ctxErr(422, 'invalid_snapshot', 'contextAfter 必须是字符串');
      contextAfter = truncateCodePoints(raw.contextAfter, maxContextChars, 'head').text;
    }

    let currentPage = anchor.page;
    if (raw.currentPage !== undefined) {
      if (!Number.isInteger(raw.currentPage) || raw.currentPage < 1)
        throw ctxErr(422, 'invalid_snapshot', 'currentPage 必须是 ≥1 的整数');
      if (meta && Number.isInteger(meta.pages) && raw.currentPage > meta.pages)
        throw ctxErr(422, 'invalid_snapshot', 'currentPage 超出 PDF 页数');
      currentPage = raw.currentPage;
    }

    const snap = {
      paperId: paperId,
      pdfId: pdfId,
      anchor: anchor,
      quote: anchorQuote,
      selectedText: selectedText,
      contextBefore: contextBefore,
      contextAfter: contextAfter,
      currentPage: currentPage,
    };
    if (raw.section !== undefined && raw.section !== null) {
      if (typeof raw.section !== 'string')
        throw ctxErr(422, 'invalid_snapshot', 'section 必须是字符串');
      snap.section = Array.from(raw.section).slice(0, 200).join('');
    }
    snap.capturedAt = nowIso();
    snap.truncated = truncated;
    return snap;
  }

  function putSelection(body, paperMeta) {
    const snap = validateSnapshotInput(body, paperMeta);
    byPaper.set(snap.paperId, {
      snapshot: snap,
      currentPage: snap.currentPage,
      pageAt: snap.capturedAt,
    });
    latestPaperId = snap.paperId;
    return { snapshot: decorateSnapshot(snap) };
  }

  function putPage(body, paperMeta) {
    if (!isPlainObject(body)) throw ctxErr(422, 'invalid_page', '请求体必须是 JSON 对象');
    const paperId = body.paperId;
    if (typeof paperId !== 'string' || !PAPER_ID_RE.test(paperId))
      throw ctxErr(422, 'invalid_paper_id', 'paperId 非法');
    const meta = isPlainObject(paperMeta) ? paperMeta : null;
    if (meta && meta.id !== paperId)
      throw ctxErr(422, 'invalid_page', 'paperMeta 与 paperId 不一致');
    const currentPage = body.currentPage;
    if (!Number.isInteger(currentPage) || currentPage < 1)
      throw ctxErr(422, 'invalid_page', 'currentPage 必须是 ≥1 的整数');
    if (meta && Number.isInteger(meta.pages) && currentPage > meta.pages)
      throw ctxErr(422, 'invalid_page', 'currentPage 超出 PDF 页数');

    const rec = byPaper.get(paperId);
    const pageAt = nowIso();
    let snapshot = null;
    if (rec && rec.snapshot) {
      snapshot = Object.assign({}, clone(rec.snapshot), { currentPage: currentPage });
    } else if (rec) {
      snapshot = rec.snapshot || null;
    }
    byPaper.set(paperId, { snapshot: snapshot, currentPage: currentPage, pageAt: pageAt });
    latestPaperId = paperId;
    return { currentPage: currentPage, pageAt: pageAt };
  }

  function getCurrent(query = {}) {
    const q = isPlainObject(query) ? query : {};
    let target;
    if (q.paperId !== undefined) {
      if (typeof q.paperId !== 'string' || !PAPER_ID_RE.test(q.paperId))
        throw ctxErr(422, 'invalid_paper_id', 'paperId 非法');
      target = q.paperId;
    } else {
      target = latestPaperId;
    }
    if (!target) return { found: false, hint: EMPTY_CURRENT_HINT };
    const rec = byPaper.get(target);
    if (!rec || (rec.snapshot == null && rec.currentPage == null))
      return { found: false, hint: EMPTY_CURRENT_HINT };
    const sel = rec.snapshot ? decorateSnapshot(rec.snapshot) : null;
    const currentPage = rec.currentPage != null ? rec.currentPage : (sel ? sel.currentPage : null);
    const out = {
      found: true,
      paperId: target,
      currentPage: currentPage,
      pageAt: rec.pageAt != null ? rec.pageAt : null,
      selection: sel,
    };
    if (sel) {
      out.ageSeconds = sel.ageSeconds;
      out.stale = sel.stale;
      if (sel.staleHint) out.staleHint = sel.staleHint;
    }
    return out;
  }

  function normalizeQuestion(raw) {
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') throw ctxErr(422, 'invalid_question', 'question 必须是字符串或 null');
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    if (codePointCount(trimmed) > 500) throw ctxErr(422, 'invalid_question', 'question 超过 500 字符');
    return trimmed;
  }

  function addQuestion(body, paperMeta) {
    if (!isPlainObject(body)) throw ctxErr(422, 'invalid_snapshot', '请求体必须是 JSON 对象');
    /* 先完成全部校验（快照 + 问题），再原子写当前槽与入队：失败既不更新槽也不入队 */
    const snap = validateSnapshotInput(body.snapshot, paperMeta);
    const question = normalizeQuestion(body.question);
    byPaper.set(snap.paperId, {
      snapshot: snap,
      currentPage: snap.currentPage,
      pageAt: snap.capturedAt,
    });
    latestPaperId = snap.paperId;
    const item = {
      questionId: 'pq_' + crypto.randomUUID(),
      question: question,
      snapshot: clone(snap),
      createdAt: nowIso(),
      consumedAt: null,
      paperId: snap.paperId,
    };
    questions.push(item);
    while (questions.length > maxQuestions) questions.shift();
    return { question: clone(item) };
  }

  function getQuestion(query = {}) {
    const q = isPlainObject(query) ? query : {};
    const hasQuestionId = q.questionId !== undefined;
    const hasPaperId = q.paperId !== undefined;
    const hasConsume = q.consume !== undefined;
    if (hasQuestionId && (typeof q.questionId !== 'string' || !QUESTION_ID_RE.test(q.questionId)))
      throw ctxErr(422, 'invalid_query', 'questionId 非法');
    if (hasPaperId && (typeof q.paperId !== 'string' || !PAPER_ID_RE.test(q.paperId)))
      throw ctxErr(422, 'invalid_query', 'paperId 非法');
    if (hasConsume && typeof q.consume !== 'boolean')
      throw ctxErr(422, 'invalid_query', 'consume 必须是布尔值');

    let hit = null;
    if (hasQuestionId) {
      for (const item of questions) {
        if (item.questionId !== q.questionId) continue;
        if (hasPaperId && item.paperId !== q.paperId) continue;
        hit = item;
        break;
      }
    } else {
      for (let i = questions.length - 1; i >= 0; i--) {
        const item = questions[i];
        if (item.consumedAt != null) continue;
        if (hasPaperId && item.paperId !== q.paperId) continue;
        hit = item;
        break;
      }
    }
    if (!hit) return { found: false, hint: EMPTY_QUESTION_HINT };

    if (q.consume === true && hit.consumedAt == null) hit.consumedAt = nowIso();
    const dec = decorateSnapshot(hit.snapshot);
    const out = {
      found: true,
      questionId: hit.questionId,
      question: hit.question,
      intent: hit.question != null ? 'answer_question' : 'explain_selection',
      paperId: hit.paperId,
      pdfId: hit.snapshot.pdfId,
      anchor: clone(hit.snapshot.anchor),
      quote: hit.snapshot.quote,
      selectedText: hit.snapshot.selectedText,
      contextBefore: hit.snapshot.contextBefore,
      contextAfter: hit.snapshot.contextAfter,
      capturedAt: hit.snapshot.capturedAt,
      ageSeconds: dec.ageSeconds,
      stale: dec.stale,
    };
    if (dec.staleHint) out.staleHint = dec.staleHint;
    out.consumedAt = hit.consumedAt;
    return out;
  }

  function listQuestions(query = {}) {
    const q = isPlainObject(query) ? query : {};
    const rawLimit = q.limit != null ? Number(q.limit) : NaN;
    const limit = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, maxQuestions) : maxQuestions;
    const items = questions.slice(-limit).map(clone);
    return { items: items };
  }

  function size() {
    return { questions: questions.length };
  }

  return {
    putSelection,
    putPage,
    getCurrent,
    addQuestion,
    getQuestion,
    listQuestions,
    size,
  };
}
