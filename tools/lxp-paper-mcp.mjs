#!/usr/bin/env node
/**
 * lxp-paper-mcp.mjs · 切片 6 LXP 文献库 MCP 薄适配（纯 Node stdlib，无第三方依赖）
 * ------------------------------------------------------------
 * 传输：MCP stdio（NDJSON，一行一帧），stdout 只写 JSON-RPC 协议帧，日志只写 stderr。
 * 工具（9 个）：paper_get_reading_context / paper_get_question / paper_get_pages_text /
 *   paper_list_notes / paper_write_note / paper_update_note / paper_search_tasks /
 *   paper_get_note_rules / paper_validate_note。
 * 约束：
 *   - 不读写本地文献库文件；一切经 LXP HTTP API（默认 http://127.0.0.1:8081，LXP_BASE_URL 可覆盖）；
 *   - 写请求（POST / PATCH）零自动重试；读请求仅在网络错误/超时时最多重试 1 次；
 *   - 不向 stdout 打印任何日志；被 import 时不监听 stdin（入口判定后才 startStdioServer）。
 * 环境变量：LXP_BASE_URL、LXP_TOKEN、LXP_MCP_TIMEOUT_MS、LXP_MCP_PAGES_TIMEOUT_MS。
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  NOTE_RULES_VERSION,
  NOTE_RULES_TEXT,
  NOTE_TEMPLATE,
  validateAiNoteBody,
} from '../app/src/paper-note-rules.js';

export const MCP_PROTOCOL_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];

const WRITE_RULE_SENTENCE = '只有用户在当前对话中明确要求保存、写入或修改笔记时才可调用本工具；回答提问后未经用户同意不得调用';
const QUESTION_DESC_SENTENCE = '当用户在阅读器划词提问、输入 /lxp-q 或询问刚才选的段落时使用，优先于翻找 PDF';
const DEFAULT_CONTEXT_HINT = '当前没有阅读上下文：请在 LXP 阅读器里划选一段文字';
const DEFAULT_QUESTION_HINT = '问题槽是空的：请在 LXP 阅读器划选后点「提问」或输入 /lxp-q';
const MAX_RESULT_CHARS = 48000;

export const TOOL_DEFS = [
  {
    name: 'paper_get_reading_context',
    description: '读取 LXP 阅读器当前的阅读上下文与最近选区快照（只读）。当用户询问刚才选中的段落、当前页内容或「刚才那段」时调用；传 includePages:true 可附当前页纯文本。found:false 表示当前没有上报的选区。若 includePages:true 时整页文本提取失败，会返回 pageTextError（非选区问题），此时直接用 selection 快照讲解，不要反复重试。',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', pattern: '^p_[A-Za-z0-9-]+$' },
        includePages: { type: 'boolean' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'paper_get_question',
    description: QUESTION_DESC_SENTENCE + '。读取 LXP 阅读器问题槽里最新未消费的提问与它携带的选区快照；consume:true 会把该题标记为已读（默认 false，不修改状态）。',
    inputSchema: {
      type: 'object',
      properties: {
        consume: { type: 'boolean' },
        questionId: { type: 'string' },
        paperId: { type: 'string', pattern: '^p_[A-Za-z0-9-]+$' },
      },
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'paper_get_pages_text',
    description: '按页读取论文已登记 PDF 的纯文本（只读），用于补充阅读上下文。pages 为页码数组（1..10000，最多 10 个，服务端按升序返回）；maxChars 可限制每页字符数（默认 16000，范围 500..48000）。若返回 422 invalid_pdf，表示 PDF 页文本提取失败而非选区问题：不要重新划词、不要反复重试，改用已有选区快照讲解并向用户说明。',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', pattern: '^p_[A-Za-z0-9-]+$' },
        pages: {
          type: 'array',
          minItems: 1,
          maxItems: 10,
          items: { type: 'integer', minimum: 1, maximum: 10000 },
        },
        maxChars: { type: 'integer', minimum: 500, maximum: 48000 },
      },
      required: ['paperId', 'pages'],
      additionalProperties: false,
    },
  },
  {
    name: 'paper_list_notes',
    description: '列出论文的笔记摘要（只读，默认不含正文）；includeBody:true 时附正文，includeDeleted:true 时含软删笔记。写笔记超时后先用本工具查重。',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', pattern: '^p_[A-Za-z0-9-]+$' },
        includeBody: { type: 'boolean' },
        includeDeleted: { type: 'boolean' },
      },
      required: ['paperId'],
      additionalProperties: false,
    },
  },
  {
    name: 'paper_write_note',
    description: WRITE_RULE_SENTENCE + '。默认新建 anchored 笔记（PDF 论文必须有 anchor；传 type:\'concept\' 时可建无锚点概念笔记，概念笔记不要传 anchor/extraAnchors；anchored 笔记的 anchor 必须原样使用快照/题目返回的 anchor，不要改写 quote/rects；mode:\'draft\' 只返回草稿包不落盘、不发 HTTP。新建须满足 `paper_get_note_rules` 的标题、摘要与双轨式号规范（推荐极简模板仅标题+摘要+正文，不要求原文依据或符号约定小节；可用 `extraAnchors` 绑定多个区域）；MCP 会在写入前预检，失败返回 `note_rule_violation` 且不落库。',
    inputSchema: {
      type: 'object',
      properties: {
        paperId: { type: 'string', pattern: '^p_[A-Za-z0-9-]+$' },
        body: { type: 'string', minLength: 1, maxLength: 50000 },
        anchor: { type: 'object' },
        summary: { type: 'string', maxLength: 400 },
        extraAnchors: { type: 'array', maxItems: 12, items: { type: 'object' } },
        type: { type: 'string', enum: ['anchored', 'concept'] },
        color: { type: 'string', maxLength: 20 },
        tags: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', maxLength: 40 },
        },
        contextTaskId: { type: 'integer', minimum: 1, safeInteger: true },
        mode: { type: 'string', enum: ['save', 'draft'] },
      },
      required: ['paperId', 'body'],
      additionalProperties: false,
    },
  },
  {
    name: 'paper_update_note',
    description: WRITE_RULE_SENTENCE + '。修改已有笔记：必须带 baseUpdatedAt（建议同时带 baseContentHash；未带时工具会先读取一次当前 contentHash 再 PATCH）；409 冲突时先重新读取最新版本并请用户确认，不要自动覆盖。更新须满足 `paper_get_note_rules` 规范：默认对合并后的完整笔记做结构预检，不合规返回 `note_rule_violation` 且不发修改请求；仅在保留历史短批注原貌（如只改 tags/追加一行）时可由用户明确要求后传 `skipStructureCheck:true`；可用 `anchor`/`extraAnchors`/`summary` 修改主锚、附加区域与摘要。支持改 color（#rrggbb 或空串清除回自动色）；概念笔记（type:concept）不要求锚点',
    inputSchema: {
      type: 'object',
      properties: {
        noteId: { type: 'string', pattern: '^pn_[A-Za-z0-9-]+$' },
        body: { type: 'string', maxLength: 50000 },
        tags: {
          type: 'array',
          maxItems: 20,
          items: { type: 'string', maxLength: 40 },
        },
        summary: { type: 'string', maxLength: 400 },
        color: { type: 'string', maxLength: 20 },
        anchor: { type: 'object' },
        extraAnchors: { type: 'array', maxItems: 12, items: { type: 'object' } },
        skipStructureCheck: { type: 'boolean' },
        baseContentHash: { type: 'string', minLength: 1 },
        baseUpdatedAt: { type: 'string', minLength: 1 },
      },
      required: ['noteId', 'baseUpdatedAt'],
      additionalProperties: false,
    },
  },
  {
    name: 'paper_search_tasks',
    description: '按任务编号（如 C.1.2.1）、标题或数字 id 查找 LXP 任务（只读），返回任务数字 id 供 paper_write_note 的 contextTaskId 使用。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', minLength: 1, maxLength: 120 },
        limit: { type: 'integer', minimum: 1, maximum: 20 },
      },
      required: ['query'],
      additionalProperties: false,
    },
  },
  {
    name: 'paper_get_note_rules',
    description: '获取 LXP 文献库笔记的极简标题、摘要、双轨式号（论文式 n / 笔记式 Nk）与多区域锚点写作规范（不要求原文依据或符号约定小节）；写笔记前或用户要求按规范写笔记时先调用',
    inputSchema: {
      type: 'object',
      properties: {},
      required: [],
      additionalProperties: false,
    },
  },
  {
    name: 'paper_validate_note',
    description: '按 LXP 笔记规范本地预检一段准备写入的笔记正文与元数据（只读、不发 HTTP）；返回 ok、violations（NR-01 至 NR-07）与 ruleVersion，写笔记前可先用它自纠',
    inputSchema: {
      type: 'object',
      properties: {
        body: { type: 'string', minLength: 1, maxLength: 50000 },
        summary: { type: 'string', maxLength: 2000 },
        anchor: { type: 'object' },
        extraAnchors: { type: 'array', maxItems: 12, items: { type: 'object' } },
        type: { type: 'string', enum: ['anchored', 'concept'] },
      },
      required: ['body'],
      additionalProperties: false,
    },
  },
];

const TOOL_BY_NAME = new Map(TOOL_DEFS.map(function (t) { return [t.name, t]; }));

/* ================= 参数轻量校验（手写，不引 ajv） ================= */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function validateValue(value, schema, depth) {
  const s = schema || {};
  const type = s.type;
  if (type === 'string') {
    if (typeof value !== 'string') return '必须是字符串';
    const len = Array.from(value).length;
    if (s.minLength != null && len < s.minLength) return '长度不能少于 ' + s.minLength + ' 字符';
    if (s.maxLength != null && len > s.maxLength) return '长度不能超过 ' + s.maxLength + ' 字符';
    if (s.pattern && !(new RegExp(s.pattern).test(value))) return '格式不符合 ' + s.pattern;
  } else if (type === 'boolean') {
    if (typeof value !== 'boolean') return '必须是布尔值';
  } else if (type === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) return '必须是整数';
    if (s.minimum != null && value < s.minimum) return '不能小于 ' + s.minimum;
    if (s.maximum != null && value > s.maximum) return '不能大于 ' + s.maximum;
    if (s.safeInteger === true && (!Number.isSafeInteger(value) || value <= 0)) return '必须是正的安全整数';
  } else if (type === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) return '必须是数字';
    if (s.minimum != null && value < s.minimum) return '不能小于 ' + s.minimum;
    if (s.maximum != null && value > s.maximum) return '不能大于 ' + s.maximum;
  } else if (type === 'array') {
    if (!Array.isArray(value)) return '必须是数组';
    if (s.minItems != null && value.length < s.minItems) return '至少需要 ' + s.minItems + ' 项';
    if (s.maxItems != null && value.length > s.maxItems) return '最多允许 ' + s.maxItems + ' 项';
    if (s.items && depth < 6) {
      for (let i = 0; i < value.length; i++) {
        const r = validateValue(value[i], s.items, depth + 1);
        if (r) return '第 ' + (i + 1) + ' 项不合法：' + r;
      }
    }
  } else if (type === 'object') {
    if (!isPlainObject(value)) return '必须是对象';
    if (s.properties && depth < 6) {
      const req = Array.isArray(s.required) ? s.required : [];
      for (const key of req) {
        if (!Object.prototype.hasOwnProperty.call(value, key) || value[key] === undefined)
          return '必填字段 ' + key + ' 缺失';
      }
      for (const key of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(s.properties, key)) {
          if (s.additionalProperties === false) return '含未知字段 ' + key;
          continue;
        }
        const r = validateValue(value[key], s.properties[key], depth + 1);
        if (r) return key + ' 不合法：' + r;
      }
    }
  }
  if (Array.isArray(s.enum) && s.enum.indexOf(value) < 0) return '必须是 ' + s.enum.join(' / ') + ' 之一';
  return null;
}

function validateToolArgs(tool, args) {
  if (!isPlainObject(args)) return '参数必须是 JSON 对象';
  const schema = tool.inputSchema || {};
  const props = schema.properties || {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(args, key) || args[key] === undefined)
      return '参数 ' + key + ' 非法：必填';
  }
  for (const key of Object.keys(args)) {
    if (!Object.prototype.hasOwnProperty.call(props, key)) {
      if (schema.additionalProperties === false)
        return '参数 ' + key + ' 非法：未知字段（additionalProperties:false）';
      continue;
    }
    const reason = validateValue(args[key], props[key], 0);
    if (reason) return '参数 ' + key + ' 非法：' + reason;
  }
  return null;
}

/* ================= 返回格式 ================= */
function toResult(payload, isError) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
    isError: isError === true,
  };
}

function invalidParamsResult(message) {
  return toResult({
    error: 'invalid_params',
    code: 'invalid_params',
    status: 422,
    message: message,
    hint: '按提示修正参数后重试',
  }, true);
}

function noteRuleViolationResult(ruleCheck) {
  return toResult({
    error: 'note_rule_violation',
    code: 'note_rule_violation',
    message: '笔记未通过 LXP 笔记规范校验，请按 violations 修改后重试（用户手动编辑不受此限制）',
    violations: Array.isArray(ruleCheck && ruleCheck.violations) ? ruleCheck.violations : [],
    ruleVersion: (ruleCheck && ruleCheck.ruleVersion) || NOTE_RULES_VERSION,
    hint: '先调 paper_get_note_rules 查看规则与模板；按 violations 的 ruleId 修正标题、摘要或式号后重试',
  }, true);
}

function fitPayload(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  const tooLong = function () { return JSON.stringify(payload).length > MAX_RESULT_CHARS; };
  if (!tooLong()) return payload;
  if (Array.isArray(payload.notes)) {
    let truncatedCount = 0;
    for (let i = payload.notes.length - 1; i >= 0 && tooLong(); i--) {
      const n = payload.notes[i];
      if (n && Object.prototype.hasOwnProperty.call(n, 'body')) {
        delete n.body;
        truncatedCount++;
      }
    }
    while (payload.notes.length > 0 && tooLong()) {
      payload.notes.pop();
      truncatedCount++;
    }
    payload.truncated = true;
    if (truncatedCount > 0) payload.truncatedCount = truncatedCount;
    payload.count = payload.notes.length;
    return payload;
  }
  if (Array.isArray(payload.tasks)) {
    let dropped = 0;
    while (payload.tasks.length > 0 && tooLong()) {
      payload.tasks.pop();
      dropped++;
    }
    payload.truncated = true;
    if (dropped > 0) payload.truncatedCount = dropped;
    payload.count = payload.tasks.length;
    return payload;
  }
  if (Array.isArray(payload.pages)) {
    const pages = payload.pages;
    for (let i = pages.length - 1; i >= 0 && tooLong(); i--) {
      const pg = pages[i];
      if (pg && typeof pg.text === 'string') {
        const arr = Array.from(pg.text);
        const over = JSON.stringify(payload).length - MAX_RESULT_CHARS;
        const keep = Math.max(0, arr.length - over - 64);
        pg.text = arr.slice(0, keep).join('');
        pg.truncated = true;
      }
    }
    while (pages.length > 0 && tooLong()) pages.pop();
    payload.truncated = true;
    return payload;
  }
  return payload;
}

function okResult(payload) {
  const fitted = fitPayload(payload);
  return toResult(fitted, false);
}

/* ================= HTTP 客户端（零写重试、GET 瞬时网络错最多重试 1 次） ================= */
function resolveDeps(deps) {
  const d = deps && typeof deps === 'object' ? deps : {};
  let baseUrl = d.baseUrl != null ? String(d.baseUrl) : (process.env.LXP_BASE_URL || 'http://127.0.0.1:8081');
  baseUrl = baseUrl.replace(/\/+$/, '');
  const token = d.token !== undefined ? String(d.token) : (process.env.LXP_TOKEN || '');
  const fetchImpl = typeof d.fetchImpl === 'function' ? d.fetchImpl : globalThis.fetch;
  const envTimeout = Number(process.env.LXP_MCP_TIMEOUT_MS);
  const envPagesTimeout = Number(process.env.LXP_MCP_PAGES_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(Number(d.timeoutMs)) && Number(d.timeoutMs) > 0
    ? Number(d.timeoutMs) : (Number.isFinite(envTimeout) && envTimeout > 0 ? envTimeout : 10000);
  const pagesTimeoutMs = Number.isFinite(Number(d.pagesTimeoutMs)) && Number(d.pagesTimeoutMs) > 0
    ? Number(d.pagesTimeoutMs) : (Number.isFinite(envPagesTimeout) && envPagesTimeout > 0 ? envPagesTimeout : 20000);
  return { baseUrl: baseUrl, token: token, fetchImpl: fetchImpl, timeoutMs: timeoutMs, pagesTimeoutMs: pagesTimeoutMs };
}

function qs(params) {
  const parts = [];
  const obj = params || {};
  for (const k of Object.keys(obj)) {
    const v = obj[k];
    if (v === undefined || v === null) continue;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  return parts.length ? '?' + parts.join('&') : '';
}

function httpErrorFromResponse(status, data) {
  const d = isPlainObject(data) ? data : {};
  let code = null;
  if (typeof d.code === 'string' && d.code) code = d.code;
  else if (typeof d.error === 'string' && d.error) code = d.error;
  else if (typeof d.message === 'string' && d.message) code = d.message;
  else code = 'http_' + status;
  let message = null;
  if (typeof d.message === 'string' && d.message) message = d.message;
  else if (typeof d.error === 'string' && d.error) message = d.error;
  else message = code;
  const e = new Error(message);
  e.__http = true;
  e.status = status;
  e.code = code;
  if (d.serverVersion !== undefined) e.serverVersion = d.serverVersion;
  return e;
}

function normalizeNetError(e, opts) {
  const name = e && e.name;
  const code = e && e.code;
  const timedOut = !!(e && e.timedOut) || name === 'TimeoutError' || name === 'AbortError' ||
    code === 'ETIMEDOUT' || code === 'ABORT_ERR' ||
    code === 'UND_ERR_CONNECT_TIMEOUT' || code === 'UND_ERR_HEADERS_TIMEOUT';
  const err = new Error((e && e.message) || (timedOut ? 'timeout' : 'network error'));
  err.__mcpNet = true;
  err.kind = timedOut ? 'timeout' : 'network';
  err.write = !!(opts && opts.writeKind === 'write');
  err.patch = !!(opts && opts.writeKind === 'patch');
  err.cause = e;
  return err;
}

async function fetchWithTimeout(fetchImpl, url, init, timeoutMs) {
  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  const reqInit = Object.assign({}, init);
  if (ctl) reqInit.signal = ctl.signal;
  let timer = null;
  let timedOut = false;
  const timeoutPromise = new Promise(function (_, reject) {
    timer = setTimeout(function () {
      timedOut = true;
      try { if (ctl) ctl.abort(); } catch (_) {}
      const e = new Error('timeout');
      e.name = 'TimeoutError';
      e.code = 'ETIMEDOUT';
      e.timedOut = true;
      reject(e);
    }, Math.max(1, Number(timeoutMs) || 10000));
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  const fetchPromise = Promise.resolve().then(function () { return fetchImpl(url, reqInit); });
  fetchPromise.catch(function () {});
  try {
    await Promise.race([fetchPromise, timeoutPromise]);
    return await fetchPromise;
  } catch (e) {
    if (timedOut && e && e.name !== 'TimeoutError') {
      const te = new Error('timeout');
      te.name = 'TimeoutError';
      te.code = 'ETIMEDOUT';
      te.timedOut = true;
      throw te;
    }
    throw e;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function readResponseJson(res) {
  if (!res) return null;
  if (typeof res.text === 'function') {
    const t = await res.text();
    if (!t) return null;
    try { return JSON.parse(t); } catch (_) { return null; }
  }
  if (typeof res.json === 'function') {
    try { return await res.json(); } catch (_) { return null; }
  }
  return null;
}

async function httpJson(deps, method, pathname, opts) {
  const o = opts || {};
  const cfg = resolveDeps(deps);
  if (typeof cfg.fetchImpl !== 'function') {
    const e = new Error('fetch unavailable');
    e.__mcpNet = true;
    e.kind = 'network';
    e.write = o.writeKind === 'write';
    e.patch = o.writeKind === 'patch';
    throw e;
  }
  const url = cfg.baseUrl + pathname;
  const headers = { Accept: 'application/json' };
  if (o.body !== undefined) headers['Content-Type'] = 'application/json';
  if (cfg.token) headers.Authorization = 'Bearer ' + cfg.token;
  const init = { method: method, headers: headers };
  if (o.body !== undefined) init.body = JSON.stringify(o.body);
  const timeoutMs = o.timeoutMs || cfg.timeoutMs;
  const attempts = o.retryGet === true ? 2 : 1;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try {
      const res = await fetchWithTimeout(cfg.fetchImpl, url, init, timeoutMs);
      const status = res && typeof res.status === 'number' ? res.status : (res && res.ok ? 200 : 500);
      const ok = res && typeof res.ok === 'boolean' ? res.ok : (status >= 200 && status < 300);
      const data = await readResponseJson(res);
      if (ok) return { status: status, body: data };
      throw httpErrorFromResponse(status, data);
    } catch (e) {
      if (e && e.__http) throw e;
      const ne = normalizeNetError(e, o);
      lastErr = ne;
      if (i + 1 >= attempts) throw ne;
    }
  }
  throw lastErr;
}

function hintFor(err) {
  const e = err || {};
  if (e.kind === 'timeout') {
    if (e.write) return '请求超时：请先 paper_list_notes 确认是否已写入，不要盲目重试';
    if (e.patch) return '请求超时：请先重新读取该笔记确认是否已更新，不要盲目重试';
    return '请求超时：请确认 LXP 服务响应正常后重试';
  }
  if (e.kind === 'network') {
    const base = '连接失败：请确认 LXP 服务已在 8081 启动（默认 http://127.0.0.1:8081）';
    if (e.write) return base + '；若写请求可能已发出，请先 paper_list_notes 确认是否已写入，不要盲目重试';
    if (e.patch) return base + '；若修改请求可能已发出，请先重新读取该笔记确认是否已更新，不要盲目重试';
    return base;
  }
  const status = e.status;
  const code = String(e.code || '');
  if (status === 409) return '笔记已被其他操作修改（409）：请先重新读取最新 updatedAt/contentHash，再请用户确认是否重试';
  if (status === 404) return '未找到对应论文或笔记（404）：请核对 paperId / noteId';
  if (status === 422 && code === 'invalid_pdf') return 'PDF 页文本提取或解析失败（422 invalid_pdf，非选区问题）：请直接使用已返回的选区快照（quote/selectedText/contextBefore/contextAfter）讲解，并用一句话向用户说明整页原文暂未提取成功；禁止重复调用取页文本工具，也禁止要求用户重新选择文字';
  if (status === 422 && (code === 'pages_out_of_range' || code === 'invalid_pages')) return '请求页码超出范围或页码参数非法（422）：请按论文总页数把 pages 调整到有效区间（1 至 totalPages）后重试，不要要求用户重新选择文字';
  if (status === 422) return '锚点或参数不合法（422）：请修正参数或请用户在阅读器重新划词；不要自动改写 quote';
  if (status === 400 && /^missing_base_/.test(code)) return '缺少或无效的 base 字段：编辑笔记必须同时带 baseUpdatedAt 与 baseContentHash；请先重新读取最新版本';
  if (status === 400) return '请求无效（400）：请检查参数后重试';
  if (status === 401 || status === 403) return '无权访问（' + status + '）：请确认本机回环访问或令牌配置';
  if (status === 413) return '请求过大（413）：请缩小正文或分多次写入';
  if (status === 503) return '服务暂不可用（503）：文献库可能处于通用安全状态，请人工确认复位';
  if (status >= 500) return 'LXP 服务内部错误（' + status + '）：请稍后重试并检查服务日志';
  return '请求失败：请按错误信息修正后重试';
}

function errorResult(err) {
  const e = err || {};
  const code = e.code || e.message || 'request_failed';
  const payload = { error: code, code: code };
  if (e.message && e.message !== code) payload.message = e.message;
  if (typeof e.status === 'number') payload.status = e.status;
  if (e.serverVersion !== undefined) payload.serverVersion = e.serverVersion;
  payload.hint = hintFor(e);
  return toResult(payload, true);
}

function invalidResponseError() {
  const e = new Error('服务端响应格式非法');
  e.__http = true;
  e.status = 502;
  e.code = 'invalid_response';
  return e;
}

/* ================= 7 个工具执行体 ================= */
async function doGetReadingContext(args, deps) {
  const params = {};
  if (args.paperId !== undefined) params.paperId = args.paperId;
  if (args.includePages === true) params.includePages = '1';
  const r = await httpJson(deps, 'GET', '/api/agent/paper-library/context/current' + qs(params), { retryGet: true });
  const body = r.body;
  if (!isPlainObject(body)) throw invalidResponseError();
  if (body.found !== true) {
    return okResult({
      found: false,
      hint: typeof body.hint === 'string' && body.hint ? body.hint : DEFAULT_CONTEXT_HINT,
    });
  }
  const out = {
    found: true,
    paperId: body.paperId != null ? body.paperId : null,
    title: body.title != null ? String(body.title) : '',
    pdfId: body.pdfId != null ? body.pdfId : null,
    currentPage: body.currentPage != null ? body.currentPage : null,
    selection: body.selection != null ? body.selection : null,
  };
  if (body.selection != null) {
    out.stale = body.stale === true;
    out.ageSeconds = typeof body.ageSeconds === 'number'
      ? body.ageSeconds
      : (typeof body.selection.ageSeconds === 'number' ? body.selection.ageSeconds : 0);
    if (body.staleHint) out.staleHint = body.staleHint;
  } else {
    out.stale = false;
    out.ageSeconds = 0;
  }
  if (args.includePages === true && typeof body.pageText === 'string') out.pageText = body.pageText;
  if (args.includePages === true && isPlainObject(body.pageTextError)) {
    out.pageTextError = {
      code: typeof body.pageTextError.code === 'string' && body.pageTextError.code
        ? body.pageTextError.code : 'invalid_pdf',
      message: typeof body.pageTextError.message === 'string'
        ? body.pageTextError.message : 'PDF 页文本提取失败',
    };
  }
  return okResult(out);
}

async function doGetQuestion(args, deps) {
  const params = {};
  if (args.consume === true) params.consume = '1';
  if (args.questionId !== undefined) params.questionId = args.questionId;
  if (args.paperId !== undefined) params.paperId = args.paperId;
  const r = await httpJson(deps, 'GET', '/api/agent/paper-library/context/questions/latest' + qs(params), { retryGet: true });
  const body = r.body;
  if (!isPlainObject(body)) throw invalidResponseError();
  if (body.found !== true) {
    return okResult({
      found: false,
      hint: typeof body.hint === 'string' && body.hint ? body.hint : DEFAULT_QUESTION_HINT,
    });
  }
  const out = {
    found: true,
    questionId: body.questionId != null ? body.questionId : null,
    question: body.question === undefined ? null : body.question,
    intent: body.intent || (body.question != null ? 'answer_question' : 'explain_selection'),
    paperId: body.paperId != null ? body.paperId : null,
    paperTitle: body.paperTitle != null ? String(body.paperTitle) : '',
    pdfId: body.pdfId != null ? body.pdfId : null,
    anchor: body.anchor != null ? body.anchor : null,
    quote: typeof body.quote === 'string' ? body.quote : '',
    selectedText: typeof body.selectedText === 'string' ? body.selectedText : '',
    contextBefore: typeof body.contextBefore === 'string' ? body.contextBefore : '',
    contextAfter: typeof body.contextAfter === 'string' ? body.contextAfter : '',
    capturedAt: body.capturedAt != null ? body.capturedAt : null,
    ageSeconds: typeof body.ageSeconds === 'number' ? body.ageSeconds : 0,
    stale: body.stale === true,
    consumedAt: body.consumedAt != null ? body.consumedAt : null,
  };
  if (body.staleHint) out.staleHint = body.staleHint;
  return okResult(out);
}

async function doGetPagesText(args, deps) {
  const cfg = resolveDeps(deps);
  const params = { pages: args.pages.join(',') };
  if (args.maxChars !== undefined) params.maxChars = String(args.maxChars);
  const pathname = '/api/agent/paper-library/papers/' + encodeURIComponent(args.paperId) +
    '/pages-text' + qs(params);
  const r = await httpJson(deps, 'GET', pathname, { retryGet: true, timeoutMs: cfg.pagesTimeoutMs });
  const body = r.body;
  if (!isPlainObject(body)) throw invalidResponseError();
  const pages = Array.isArray(body.pages) ? body.pages.map(function (p) {
    const pg = isPlainObject(p) ? p : {};
    return {
      page: pg.page,
      text: typeof pg.text === 'string' ? pg.text : '',
      truncated: pg.truncated === true,
    };
  }) : [];
  return okResult({
    paperId: body.paperId != null ? body.paperId : args.paperId,
    pdfId: body.pdfId != null ? body.pdfId : null,
    totalPages: body.totalPages != null ? body.totalPages : null,
    pages: pages,
    warnings: Array.isArray(body.warnings) ? body.warnings.slice() : [],
  });
}

async function doListNotes(args, deps) {
  const params = {};
  if (args.includeDeleted === true) params.includeDeleted = '1';
  const pathname = '/api/agent/paper-library/papers/' + encodeURIComponent(args.paperId) +
    '/notes' + qs(params);
  const r = await httpJson(deps, 'GET', pathname, { retryGet: true });
  const body = r.body;
  if (!isPlainObject(body)) throw invalidResponseError();
  const rawNotes = Array.isArray(body.notes) ? body.notes : [];
  const notes = [];
  for (const raw of rawNotes) {
    if (!isPlainObject(raw)) continue;
    const anchor = isPlainObject(raw.anchor) ? raw.anchor : null;
    const quote = anchor && typeof anchor.quote === 'string' ? anchor.quote : '';
    const bodyText = typeof raw.body === 'string' ? raw.body : '';
    const previewSrc = quote || bodyText;
    const quotePreview = Array.from(previewSrc.replace(/\s+/g, ' ').trim()).slice(0, 120).join('');
    const extraAnchors = Array.isArray(raw.extraAnchors) ? raw.extraAnchors : [];
    const item = {
      noteId: raw.id != null ? raw.id : (raw.noteId != null ? raw.noteId : null),
      type: raw.type != null ? raw.type : null,
      page: anchor && Number.isInteger(anchor.page) ? anchor.page : null,
      quote: quote,
      quotePreview: quotePreview,
      tags: Array.isArray(raw.tags) ? raw.tags.slice() : [],
      contextTaskId: raw.contextTaskId != null ? raw.contextTaskId : null,
      updatedAt: raw.updatedAt != null ? raw.updatedAt : null,
      contentHash: raw.contentHash != null ? raw.contentHash : null,
      summary: typeof raw.summary === 'string' ? raw.summary : '',
      color: typeof raw.color === 'string' ? raw.color : '',
      anchorCount: anchor ? 1 + extraAnchors.length : 0,
      extraPages: extraAnchors.map(function (a) { return isPlainObject(a) ? a.page : null; }),
    };
    if (args.includeBody === true) item.body = bodyText;
    notes.push(item);
  }
  return okResult({ paperId: args.paperId, notes: notes, count: notes.length });
}

async function doWriteNote(args, deps) {
  const type = args.type === 'concept' ? 'concept' : 'anchored';
  const mode = args.mode === 'draft' ? 'draft' : 'save';
  if (type === 'concept') {
    if (args.anchor != null || (Array.isArray(args.extraAnchors) && args.extraAnchors.length > 0)) {
      return invalidParamsResult('概念笔记不能带 anchor 或 extraAnchors（请移除后重试）');
    }
    if (mode === 'draft') {
      const draft = {
        paperId: args.paperId,
        type: 'concept',
        body: args.body,
        tags: Array.isArray(args.tags) ? args.tags.slice() : [],
        contextTaskId: args.contextTaskId !== undefined ? args.contextTaskId : null,
      };
      if (typeof args.summary === 'string' && args.summary !== '') draft.summary = args.summary;
      if (typeof args.color === 'string' && args.color !== '') draft.color = args.color;
      const ruleCheck = validateAiNoteBody({
        body: args.body,
        summary: args.summary,
        anchor: null,
        extraAnchors: [],
        type: 'concept',
      });
      return okResult({
        mode: 'draft',
        persisted: false,
        draft: draft,
        ruleCheck: ruleCheck,
        hint: "草稿未落盘，需用户确认后改用 mode='save' 写入",
      });
    }
    const ruleCheck = validateAiNoteBody({
      body: args.body,
      summary: args.summary,
      anchor: null,
      extraAnchors: [],
      type: 'concept',
    });
    if (!ruleCheck.ok) return noteRuleViolationResult(ruleCheck);
    const postBody = { type: 'concept', body: args.body };
    if (typeof args.summary === 'string' && args.summary !== '') postBody.summary = args.summary;
    if (args.tags !== undefined) postBody.tags = args.tags.slice();
    if (args.contextTaskId !== undefined) postBody.contextTaskId = args.contextTaskId;
    if (typeof args.color === 'string' && args.color.trim() !== '') postBody.color = args.color;
    const pathname = '/api/agent/paper-library/papers/' + encodeURIComponent(args.paperId) + '/notes';
    const r = await httpJson(deps, 'POST', pathname, { body: postBody, writeKind: 'write' });
    const body = r.body;
    const note = isPlainObject(body) && isPlainObject(body.note)
      ? body.note
      : (isPlainObject(body) ? body : null);
    if (!note) throw invalidResponseError();
    const noteId = note.id ||
      (isPlainObject(note.front) && note.front.id) ||
      (isPlainObject(body) && body.noteId) ||
      null;
    if (!noteId) throw invalidResponseError();
    return okResult({
      mode: 'save',
      noteId: noteId,
      paperId: note.paper || args.paperId,
      pdfId: note.pdfId !== undefined ? note.pdfId : null,
      updatedAt: note.updatedAt || null,
      contentHash: note.contentHash || null,
      type: note.type || type,
    });
  }
  const anchor = args.anchor;
  if (!isPlainObject(anchor)) {
    return invalidParamsResult('参数 anchor 非法：PDF 论文的 anchored 笔记必须有 anchor 对象（请原样使用快照/题目返回的 anchor）');
  }
  if (mode === 'draft') {
    if (!Number.isInteger(anchor.page) || anchor.page < 1) {
      return invalidParamsResult('参数 anchor 非法：anchor.page 必须是 ≥1 的整数');
    }
    const draft = {
      paperId: args.paperId,
      type: type,
      body: args.body,
      anchor: anchor,
      tags: Array.isArray(args.tags) ? args.tags.slice() : [],
      contextTaskId: args.contextTaskId !== undefined ? args.contextTaskId : null,
    };
    if (typeof args.summary === 'string' && args.summary !== '') draft.summary = args.summary;
    if (Array.isArray(args.extraAnchors) && args.extraAnchors.length > 0) draft.extraAnchors = args.extraAnchors.slice();
    const ruleCheck = validateAiNoteBody({
      body: args.body,
      summary: args.summary,
      anchor: anchor,
      extraAnchors: args.extraAnchors,
    });
    return okResult({
      mode: 'draft',
      persisted: false,
      draft: draft,
      ruleCheck: ruleCheck,
      hint: "草稿未落盘，需用户确认后改用 mode='save' 写入",
    });
  }
  const ruleCheck = validateAiNoteBody({
    body: args.body,
    summary: args.summary,
    anchor: anchor,
    extraAnchors: args.extraAnchors,
  });
  if (!ruleCheck.ok) return noteRuleViolationResult(ruleCheck);
  const postBody = { type: type, body: args.body, anchor: anchor };
  if (typeof args.summary === 'string' && args.summary !== '') postBody.summary = args.summary;
  if (Array.isArray(args.extraAnchors) && args.extraAnchors.length > 0) postBody.extraAnchors = args.extraAnchors;
  if (args.tags !== undefined) postBody.tags = args.tags.slice();
  if (args.contextTaskId !== undefined) postBody.contextTaskId = args.contextTaskId;
  const pathname = '/api/agent/paper-library/papers/' + encodeURIComponent(args.paperId) + '/notes';
  const r = await httpJson(deps, 'POST', pathname, { body: postBody, writeKind: 'write' });
  const body = r.body;
  const note = isPlainObject(body) && isPlainObject(body.note)
    ? body.note
    : (isPlainObject(body) ? body : null);
  if (!note) throw invalidResponseError();
  const noteId = note.id ||
    (isPlainObject(note.front) && note.front.id) ||
    (isPlainObject(body) && body.noteId) ||
    null;
  if (!noteId) throw invalidResponseError();
  return okResult({
    mode: 'save',
    noteId: noteId,
    paperId: note.paper || args.paperId,
    pdfId: note.pdfId !== undefined ? note.pdfId : null,
    updatedAt: note.updatedAt || null,
    contentHash: note.contentHash || null,
    type: note.type || type,
  });
}

async function doUpdateNote(args, deps) {
  let baseHash = args.baseContentHash;
  const needCheck = args.skipStructureCheck !== true;
  let cur = null;
  if (baseHash === undefined || needCheck) {
    const getPath = '/api/agent/paper-library/notes/' + encodeURIComponent(args.noteId);
    const g = await httpJson(deps, 'GET', getPath, { retryGet: true });
    const gb = g.body;
    const gn = isPlainObject(gb) && isPlainObject(gb.note)
      ? gb.note
      : (isPlainObject(gb) ? gb : null);
    if (!gn) throw invalidResponseError();
    if (baseHash === undefined) {
      if (typeof gn.contentHash !== 'string' || !gn.contentHash) throw invalidResponseError();
      baseHash = gn.contentHash;
    }
    cur = gn;
  }
  if (needCheck) {
    const merged = {
      body: args.body !== undefined ? args.body : (cur && typeof cur.body === 'string' ? cur.body : ''),
      summary: args.summary !== undefined ? args.summary : (cur ? cur.summary : undefined),
      anchor: args.anchor !== undefined ? args.anchor : (cur ? cur.anchor : undefined),
      extraAnchors: args.extraAnchors !== undefined ? args.extraAnchors : (cur ? cur.extraAnchors : undefined),
      type: cur && cur.type === 'concept' ? 'concept' : undefined,
    };
    const ruleCheck = validateAiNoteBody(merged);
    if (!ruleCheck.ok) return noteRuleViolationResult(ruleCheck);
  }
  const patch = {};
  if (args.body !== undefined) patch.body = args.body;
  if (args.tags !== undefined) patch.tags = args.tags.slice();
  if (args.summary !== undefined) patch.summary = args.summary;
  if (args.color !== undefined) patch.color = args.color;
  if (args.anchor !== undefined) patch.anchor = args.anchor;
  if (args.extraAnchors !== undefined) patch.extraAnchors = args.extraAnchors;
  patch.baseUpdatedAt = args.baseUpdatedAt;
  patch.baseContentHash = baseHash;
  const patchPath = '/api/agent/paper-library/notes/' + encodeURIComponent(args.noteId);
  const r = await httpJson(deps, 'PATCH', patchPath, { body: patch, writeKind: 'patch' });
  const body = r.body;
  const note = isPlainObject(body) && isPlainObject(body.note)
    ? body.note
    : (isPlainObject(body) ? body : null);
  if (!note) throw invalidResponseError();
  return okResult({
    noteId: note.id || args.noteId,
    paperId: note.paper || null,
    updatedAt: note.updatedAt || null,
    contentHash: note.contentHash || null,
  });
}

async function doSearchTasks(args, deps) {
  const limit = args.limit !== undefined ? args.limit : 5;
  const pathname = '/api/agent/tasks?q=' + encodeURIComponent(args.query) +
    '&limit=' + encodeURIComponent(String(limit));
  const r = await httpJson(deps, 'GET', pathname, { retryGet: true });
  const body = r.body;
  if (!isPlainObject(body)) throw invalidResponseError();
  const raw = Array.isArray(body.tasks) ? body.tasks : [];
  const tasks = [];
  for (const t of raw) {
    if (!isPlainObject(t)) continue;
    const id = Number(t.id);
    if (!Number.isSafeInteger(id) || id <= 0) continue;
    let code = t.code || t.num || t.ref || null;
    if (code != null) code = String(code);
    tasks.push({ id: id, code: code, title: String(t.title || t.name || '') });
  }
  return okResult({ tasks: tasks, count: tasks.length });
}

async function doGetNoteRules() {
  return okResult({
    ok: true,
    ruleVersion: NOTE_RULES_VERSION,
    rules: NOTE_RULES_TEXT,
    template: NOTE_TEMPLATE,
  });
}

async function doValidateNote(args) {
  const result = validateAiNoteBody({
    body: args.body,
    summary: args.summary,
    anchor: args.anchor,
    extraAnchors: args.extraAnchors,
    type: args.type,
  });
  return okResult(result);
}

export async function callTool(name, args, deps = {}) {
  try {
    const tool = TOOL_BY_NAME.get(name);
    if (!tool) {
      return toResult({
        error: 'unknown_tool',
        code: 'unknown_tool',
        status: 404,
        message: '未知工具：' + String(name),
        hint: '请从 tools/list 中选择工具',
      }, true);
    }
    const useArgs = args === undefined ? {} : args;
    const invalid = validateToolArgs(tool, useArgs);
    if (invalid) return invalidParamsResult(invalid);
    switch (name) {
      case 'paper_get_reading_context': return await doGetReadingContext(useArgs, deps);
      case 'paper_get_question': return await doGetQuestion(useArgs, deps);
      case 'paper_get_pages_text': return await doGetPagesText(useArgs, deps);
      case 'paper_list_notes': return await doListNotes(useArgs, deps);
      case 'paper_write_note': return await doWriteNote(useArgs, deps);
      case 'paper_update_note': return await doUpdateNote(useArgs, deps);
      case 'paper_search_tasks': return await doSearchTasks(useArgs, deps);
      case 'paper_get_note_rules': return await doGetNoteRules(useArgs, deps);
      case 'paper_validate_note': return await doValidateNote(useArgs, deps);
      default:
        return toResult({
          error: 'unknown_tool',
          code: 'unknown_tool',
          status: 404,
          hint: '请从 tools/list 中选择工具',
        }, true);
    }
  } catch (e) {
    if (e && (e.__http || e.__mcpNet)) return errorResult(e);
    console.error('[lxp-paper-mcp] tool error:', (e && e.stack) || e);
    return toResult({
      error: 'internal_error',
      code: 'internal_error',
      status: 500,
      message: String((e && e.message) || e),
      hint: '工具内部错误：请稍后重试',
    }, true);
  }
}

/* ================= JSON-RPC / stdio ================= */
export async function handleRpcMessage(msg, deps = {}) {
  let hasId = false;
  try {
    if (!isPlainObject(msg)) {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } };
    }
    hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined && msg.id !== null;
    if (!hasId) return null;
    const id = msg.id;
    const method = msg.method;
    if (typeof method !== 'string' || !method) {
      return { jsonrpc: '2.0', id: id, error: { code: -32600, message: 'Invalid Request' } };
    }
    if (method === 'initialize') {
      const params = isPlainObject(msg.params) ? msg.params : {};
      const pv = params.protocolVersion;
      const version = typeof pv === 'string' && MCP_PROTOCOL_VERSIONS.indexOf(pv) >= 0 ? pv : '2024-11-05';
      return {
        jsonrpc: '2.0',
        id: id,
        result: {
          protocolVersion: version,
          capabilities: { tools: {} },
          serverInfo: { name: 'lxp-paper-mcp', version: '1.0.0' },
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id: id, result: {} };
    if (method === 'tools/list') return { jsonrpc: '2.0', id: id, result: { tools: TOOL_DEFS } };
    if (method === 'tools/call') {
      const params = isPlainObject(msg.params) ? msg.params : {};
      const name = params.name;
      if (typeof name !== 'string' || !TOOL_BY_NAME.has(name)) {
        return {
          jsonrpc: '2.0',
          id: id,
          error: { code: -32602, message: 'Unknown tool: ' + String(name) },
        };
      }
      const args = params.arguments === undefined ? {} : params.arguments;
      const result = await callTool(name, args, deps);
      return { jsonrpc: '2.0', id: id, result: result };
    }
    return { jsonrpc: '2.0', id: id, error: { code: -32601, message: 'Method not found' } };
  } catch (e) {
    console.error('[lxp-paper-mcp] rpc error:', (e && e.stack) || e);
    if (!hasId) return null;
    return {
      jsonrpc: '2.0',
      id: msg && msg.id !== undefined && msg.id !== null ? msg.id : null,
      error: { code: -32603, message: 'Internal error' },
    };
  }
}

export function startStdioServer(deps = {}) {
  const input = deps.stdin || process.stdin;
  const output = deps.stdout || process.stdout;
  const exitOnEnd = deps.exitOnEnd !== false;
  let buf = '';
  let queue = Promise.resolve();
  let closed = false;

  function writeFrame(obj) {
    if (closed) return;
    try { output.write(JSON.stringify(obj) + '\n'); }
    catch (e) { console.error('[lxp-paper-mcp] stdout write error:', (e && e.message) || e); }
  }

  async function processLine(line) {
    let parsed;
    try { parsed = JSON.parse(line); }
    catch (_) {
      writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      return;
    }
    if (!isPlainObject(parsed)) {
      writeFrame({ jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } });
      return;
    }
    const resp = await handleRpcMessage(parsed, deps);
    if (resp !== null && resp !== undefined) writeFrame(resp);
  }

  function enqueueLine(line) {
    queue = queue.then(function () { return processLine(line); }).catch(function (e) {
      console.error('[lxp-paper-mcp] line handler error:', (e && e.stack) || e);
    });
  }

  function onData(chunk) {
    if (closed) return;
    buf += typeof chunk === 'string' ? chunk : String(chunk);
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      let line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line.trim()) continue;
      enqueueLine(line);
    }
  }

  function onEnd() {
    if (closed) return;
    if (buf.length) {
      let rest = buf;
      buf = '';
      if (rest.endsWith('\r')) rest = rest.slice(0, -1);
      if (rest.trim()) enqueueLine(rest);
    }
    queue = queue.then(function () {
      if (!exitOnEnd) return undefined;
      /* 优雅退出：不调用 process.exit()（Windows 上在 fetch/undici 句柄关闭瞬间强退会触发
         libuv async handle 断言 0xC0000409）；stdin 已结束且队列已清空，事件循环会自然排空并
         以 exitCode=0 退出，同时保证 stdout 已写出的最后一帧被冲刷。 */
      try { if (typeof input.pause === 'function') input.pause(); } catch (_) {}
      process.exitCode = 0;
      return undefined;
    });
  }

  if (typeof input.setEncoding === 'function') input.setEncoding('utf8');
  input.on('data', onData);
  input.on('end', onEnd);
  input.on('error', function (e) {
    console.error('[lxp-paper-mcp] stdin error:', (e && e.message) || e);
  });

  process.on('uncaughtException', function (e) {
    console.error('[lxp-paper-mcp] uncaughtException:', (e && e.stack) || e);
  });
  process.on('unhandledRejection', function (e) {
    console.error('[lxp-paper-mcp] unhandledRejection:', (e && e.stack) || e);
  });

  return {
    close: function () {
      if (closed) return;
      closed = true;
      try { input.removeListener('data', onData); } catch (_) {}
      try { input.removeListener('end', onEnd); } catch (_) {}
      try { if (typeof input.pause === 'function') input.pause(); } catch (_) {}
    },
  };
}

function isDirectRun() {
  try {
    if (!process.argv[1]) return false;
    const entry = path.resolve(process.argv[1]);
    const me = fileURLToPath(import.meta.url);
    return process.platform === 'win32'
      ? entry.toLowerCase() === me.toLowerCase()
      : entry === me;
  } catch (_) {
    return false;
  }
}

if (isDirectRun()) startStdioServer();
