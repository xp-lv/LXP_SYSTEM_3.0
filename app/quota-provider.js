/* 订阅额度查询（切片 9 DC9-2 / IC9-3，切片 10 DC10-1 / DC10-3 / DC10-4）：
   只读 GET 三家官方额度接口与 OpenDesign 控制面接口；密钥只在单轮外呼局部变量与配置发现返回值里流转，
   不进缓存、不进快照、不进错误信息或日志。零第三方依赖。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const QUOTA_ENDPOINTS = Object.freeze({
  bigmodelPath: '/api/monitor/usage/quota/limit',
  bigmodelHosts: Object.freeze({
    bigmodel: 'https://open.bigmodel.cn',
    zai: 'https://api.z.ai',
  }),
  kimi: 'https://api.kimi.com/coding/v1/usages',
  opencode: 'https://opencode.ai/inference/go/v1/usage',
  opendesignHost: 'https://amr-api.open-design.ai',
  opendesignBasePath: '/api/v1',
});

export const QUOTA_TIMEOUT_MS = 12000;
export const QUOTA_CACHE_TTL_MS = 60000;
export const QUOTA_MIN_INTERVAL_MS = 30000;
export const QUOTA_USER_AGENT = 'lxp-quota/1';

const PROVIDER_NAMES = {
  bigmodel: '智谱 GLM Coding Plan',
  kimi: 'Kimi Code',
  opencode: 'OpenCode Go',
  opendesign: 'OpenDesign',
};

const ERROR_MESSAGES = {
  http_401: '订阅密钥无效或已过期',
  http_403: '订阅密钥没有访问权限',
  http_429: '订阅查询过于频繁，请稍后再试',
  http_5xx: '订阅服务暂时不可用',
  http_other: '订阅接口返回异常状态',
  timeout: '订阅查询超时',
  network: '订阅查询网络连接失败',
  bad_json: '订阅接口返回数据格式异常',
  workspace_unresolved: '无法解析 OpenDesign 工作区，请检查控制密钥与权限',
};

const OPENDESIGN_ERROR_MESSAGES = {
  http_401: '控制密钥无效或已过期，请重新授权',
  http_403: '控制密钥无权读取该工作区额度',
};

const CONTROL_KEY_RE = /^vela_ctrl_[A-Za-z0-9_-]{8,}$/;
const WORKSPACE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const AMOUNT_RE = /^-?\d{1,12}(?:\.\d{1,12})?$/;
const CREDITS_RE = /^\d{1,15}$/;

async function defaultReadJsonFile(filePath) {
  const text = await fs.promises.readFile(filePath, 'utf8');
  return JSON.parse(text);
}

async function tryReadJson(readJsonFile, filePath) {
  try {
    const data = await readJsonFile(filePath);
    return { ok: true, data };
  } catch (_) {
    return { ok: false, data: null };
  }
}

export async function candidateConfigBases({ env, homeDir, readJsonFile, configDirs } = {}) {
  if (Array.isArray(configDirs) && configDirs.length > 0) return configDirs;
  const e = env || process.env;
  const home = homeDir || os.homedir();
  const read = typeof readJsonFile === 'function' ? readJsonFile : defaultReadJsonFile;
  const out = [];
  const push = (dir) => { if (typeof dir === 'string' && dir && !out.includes(dir)) out.push(dir); };

  if (e.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE) push(path.dirname(e.ZCODE_PERSONAL_PROVIDER_CONFIG_FILE));
  if (e.ZCODE_DATA_BASE_DIR) {
    push(path.join(e.ZCODE_DATA_BASE_DIR, '.zcode', 'v2'));
    push(path.join(e.ZCODE_DATA_BASE_DIR, 'v2'));
  }
  const settingFile = path.join(home, '.zcode', 'v2', 'setting.json');
  const setting = await tryReadJson(read, settingFile);
  const dataBaseDir = setting.ok && setting.data && typeof setting.data.dataBaseDir === 'string'
    ? setting.data.dataBaseDir : null;
  if (dataBaseDir) {
    push(path.join(dataBaseDir, '.zcode', 'v2'));
    push(path.join(dataBaseDir, 'v2'));
  }
  push(path.join(home, '.zcode', 'v2'));
  return out;
}

function plainKey(v) {
  return typeof v === 'string' && v.length > 0 && !v.startsWith('enc:') ? v : null;
}

async function discoverAll(opts = {}) {
  const env = opts.env || process.env;
  const homeDir = opts.homeDir || os.homedir();
  const readJsonFile = typeof opts.readJsonFile === 'function' ? opts.readJsonFile : defaultReadJsonFile;
  const configDirs = Array.isArray(opts.configDirs) ? opts.configDirs : [];
  const bases = await candidateConfigBases({ env, homeDir, readJsonFile, configDirs });

  let configFound = false;
  const creds = new Map();
  const configs = new Map();
  let rules = null;

  for (const base of bases) {
    const pc = await tryReadJson(readJsonFile, path.join(base, 'provider_config.json'));
    if (pc.ok) {
      configFound = true;
      const r = pc.data && pc.data.config && pc.data.config.providerConfigRules
        ? pc.data.config.providerConfigRules.providerRules : null;
      if (rules === null && Array.isArray(r)) rules = r;
    }
    const cr = await tryReadJson(readJsonFile, path.join(base, 'credentials.json'));
    if (cr.ok) {
      configFound = true;
      if (cr.data && typeof cr.data === 'object' && !Array.isArray(cr.data)) creds.set(base, cr.data);
    }
    const cf = await tryReadJson(readJsonFile, path.join(base, 'config.json'));
    if (cf.ok) {
      configFound = true;
      if (cf.data && typeof cf.data === 'object' && !Array.isArray(cf.data)) configs.set(base, cf.data);
    }
  }
  if (!Array.isArray(rules)) rules = [];

  const sources = [];

  /* 智谱：先 credentials.json 明文 coding-plan 条目，再 config.json provider 配置 */
  let bigmodel = null;
  for (const base of bases) {
    const obj = creds.get(base);
    if (!obj) continue;
    for (const k of Object.keys(obj)) {
      if (k.startsWith('account-provider:coding-plan:') && k.includes('bigmodel')) {
        const key = plainKey(obj[k]);
        if (key) { bigmodel = { apiKey: key, host: QUOTA_ENDPOINTS.bigmodelHosts.bigmodel }; break; }
      }
    }
    if (bigmodel) break;
  }
  if (!bigmodel) {
    outer: for (const base of bases) {
      const prov = configs.get(base) && configs.get(base).provider;
      if (!prov || typeof prov !== 'object') continue;
      const pairs = [
        ['builtin:bigmodel-coding-plan', QUOTA_ENDPOINTS.bigmodelHosts.bigmodel],
        ['builtin:zai-coding-plan', QUOTA_ENDPOINTS.bigmodelHosts.zai],
      ];
      for (const [pid, host] of pairs) {
        const key = plainKey(prov[pid] && prov[pid].options && prov[pid].options.apiKey);
        if (key) { bigmodel = { apiKey: key, host }; break outer; }
      }
    }
  }
  if (bigmodel) {
    sources.push({ id: 'bigmodel', provider: PROVIDER_NAMES.bigmodel, kind: 'live', apiKey: bigmodel.apiKey, host: bigmodel.host });
  }

  /* Kimi：按固定优先级取第一条带明文 apiKey 的规则 */
  for (const pid of ['kimi-code-cn', 'kimi-code', 'builtin:kimi-coding-plan']) {
    const hit = rules.find(r => r && r.providerId === pid
      && plainKey(r.config && r.config.access && r.config.access.apiKey));
    if (hit) {
      sources.push({
        id: 'kimi', provider: PROVIDER_NAMES.kimi, kind: 'live',
        apiKey: plainKey(hit.config.access.apiKey), providerId: pid,
      });
      break;
    }
  }

  /* OpenCode Go：每个 opencode-go-* 密钥一条，同密钥合并保留先出现的 id */
  const seenOcKeys = new Set();
  for (const r of rules) {
    const pid = r && r.providerId;
    if (typeof pid !== 'string' || !pid.startsWith('opencode-go-')) continue;
    const key = plainKey(r.config && r.config.access && r.config.access.apiKey);
    if (!key || seenOcKeys.has(key)) continue;
    seenOcKeys.add(key);
    sources.push({ id: 'opencode:' + pid, provider: PROVIDER_NAMES.opencode, kind: 'live', apiKey: key, providerId: pid });
  }

  /* OpenDesign：只从环境变量读控制面密钥，绝不取 provider_config.json 的推理 Key */
  const controlKey = String((env && env.OPENDESIGN_CONTROL_KEY) || '').trim();
  if (CONTROL_KEY_RE.test(controlKey) && !/\s/.test(controlKey)) {
    const rawWs = String((env && env.OPENDESIGN_WORKSPACE_ID) || '').trim();
    const workspaceId = WORKSPACE_ID_RE.test(rawWs) ? rawWs : '';
    sources.push({
      id: 'opendesign', provider: PROVIDER_NAMES.opendesign, kind: 'live', controlKey, workspaceId,
    });
  }

  return { configFound, sources };
}

export async function discoverPlanSources({ env, homeDir, readJsonFile, configDirs } = {}) {
  const r = await discoverAll({ env, homeDir, readJsonFile, configDirs });
  return r.sources;
}

function numOrNull(v) {
  if (v === null || v === undefined || typeof v === 'boolean') return null;
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() ? Number(v) : NaN);
  return Number.isFinite(n) ? n : null;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

function isoFromMs(ms) {
  const n = numOrNull(ms);
  if (n === null || n <= 0) return null;
  const d = new Date(n);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function isoFromStr(s) {
  if (typeof s !== 'string' || !s) return null;
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

function periodForKey(key) {
  if (key === 'tokens_5h' || key === 'limit_5h' || key === 'rolling') return 'h5';
  if (key === 'tokens_weekly' || key === 'limit_7d' || key === 'weekly') return 'week';
  if (key === 'limit_month_code' || key === 'limit_month_total' || key === 'monthly') return 'month';
  return null;
}

function makeWindow(key, name, usedRaw, resetsAt, status, detail, period, windowStart) {
  const raw = numOrNull(usedRaw);
  if (raw === null) return null;
  const usedPct = Math.min(100, Math.max(0, round1(raw)));
  const st = (status === null || status === undefined || status === '' || status === 'ok') ? null : String(status);
  return {
    key,
    name,
    usedPct,
    remainingPct: round1(100 - usedPct),
    status: st,
    resetsAt: resetsAt || null,
    detail: detail != null ? String(detail) : null,
    period: period !== undefined ? period : periodForKey(key),
    windowStart: windowStart !== undefined ? windowStart : null,
  };
}

function computeTightest(windows) {
  if (!Array.isArray(windows) || !windows.length) return null;
  let max = null;
  for (const w of windows) {
    if (w && typeof w.usedPct === 'number') max = max === null ? w.usedPct : Math.max(max, w.usedPct);
  }
  return max;
}

export function normalizeBigmodelBody(json) {
  const data = json && json.data && typeof json.data === 'object' ? json.data : {};
  const limits = Array.isArray(data.limits) ? data.limits : [];
  const windows = [];
  for (const item of limits) {
    if (!item || typeof item !== 'object') continue;
    const t = item.type;
    if (t === 'TOKENS_LIMIT') {
      const u = item.unit;
      const key = u === 3 ? 'tokens_5h' : (u === 6 ? 'tokens_weekly' : 'tokens_' + String(u));
      const name = u === 3 ? '5 小时 Token' : (u === 6 ? '每周 Token' : 'Token(' + String(u) + ')');
      const w = makeWindow(key, name, item.percentage, isoFromMs(item.nextResetTime), null, null);
      if (w) windows.push(w);
    } else if (t === 'TIME_LIMIT') {
      const detail = (item.remaining !== undefined && item.remaining !== null
        && item.usage !== undefined && item.usage !== null)
        ? String(item.remaining) + ' / ' + String(item.usage) : null;
      const w = makeWindow('mcp', 'MCP 工具次数', item.percentage, isoFromMs(item.nextResetTime), null, detail);
      if (w) windows.push(w);
    }
  }
  const level = data.level !== undefined && data.level !== null && String(data.level).trim()
    ? String(data.level).toUpperCase() : null;
  return { windows, level };
}

export function normalizeKimiBody(json) {
  const u = json && json.usages && typeof json.usages === 'object' ? json.usages : {};
  const mapping = [
    ['limit_5h', '5 小时额度'],
    ['limit_7d', '每周额度'],
    ['limit_month_code', '每月 Code 额度'],
    ['limit_month_total', '每月总额度'],
  ];
  const windows = [];
  for (const [k, label] of mapping) {
    const item = u[k];
    if (!item || typeof item !== 'object') continue;
    const ratio = numOrNull(item.used_ratio);
    if (ratio === null) continue;
    const w = makeWindow(k, label, ratio * 100, isoFromStr(item.reset_time), null, null);
    if (w) windows.push(w);
  }
  const bw = json && json.booster_wallet && typeof json.booster_wallet === 'object' ? json.booster_wallet : null;
  const cents = bw && bw.combinedMoneyLeft ? numOrNull(bw.combinedMoneyLeft.priceInCents) : null;
  const note = cents !== null
    ? '加油包余额 ¥' + (cents / 100).toFixed(2) + (bw.status === 'STATUS_ENABLED' ? '（已启用超额自动抵扣）' : '（未启用超额自动抵扣）')
    : null;
  return { windows, note };
}

export function normalizeOpencodeBody(json) {
  const u = json && json.usage && typeof json.usage === 'object' ? json.usage : {};
  const mapping = [
    ['rolling', '5 小时窗口'],
    ['weekly', '每周额度'],
    ['monthly', '每月额度'],
  ];
  const windows = [];
  for (const [k, label] of mapping) {
    const item = u[k];
    if (!item || typeof item !== 'object') continue;
    const w = makeWindow(k, label, item.percent, isoFromStr(item.resetsAt), item.status, null);
    if (w) windows.push(w);
  }
  return { windows };
}

export function normalizeOpenDesignPreflight(json, expectedWorkspaceId) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false };
  const cp = json.codingPlan;
  if (!cp || typeof cp !== 'object' || Array.isArray(cp)) return { ok: false };
  const exp = typeof expectedWorkspaceId === 'string' ? expectedWorkspaceId : '';
  if (typeof json.workspaceId === 'string' && json.workspaceId && exp && json.workspaceId !== exp) return { ok: false };
  if (typeof cp.workspaceId === 'string' && cp.workspaceId && exp && cp.workspaceId !== exp) return { ok: false };
  if (json.workspaceMemberId !== undefined && typeof json.workspaceMemberId !== 'string') return { ok: false };
  if (cp.workspaceMemberId !== undefined && typeof cp.workspaceMemberId !== 'string') return { ok: false };

  const level = typeof cp.tier === 'string' && cp.tier.trim() ? cp.tier.trim().toUpperCase() : null;
  const eligible = cp.eligible !== false;
  const balanceFallback = typeof json.balanceUsd === 'string' && AMOUNT_RE.test(json.balanceUsd)
    ? json.balanceUsd : null;
  const workspaceMemberId = typeof json.workspaceMemberId === 'string' ? json.workspaceMemberId
    : (typeof cp.workspaceMemberId === 'string' ? cp.workspaceMemberId : '');

  const windows = [];
  const list = Array.isArray(cp.windows) ? cp.windows : [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const dur = item.durationSeconds;
    if (!Number.isSafeInteger(dur) || dur <= 0) continue;
    if (typeof item.usedCredits !== 'string' || !CREDITS_RE.test(item.usedCredits)) continue;
    if (typeof item.limitCredits !== 'string' || !CREDITS_RE.test(item.limitCredits)) continue;
    const lim = BigInt(item.limitCredits);
    if (lim === 0n) continue;
    if (item.resetsAt !== undefined && item.resetsAt !== null && item.resetsAt !== '') {
      if (typeof item.resetsAt !== 'string' || !isoFromStr(item.resetsAt)) continue;
    }
    let key; let name; let period;
    if (dur === 18000) { key = 'h5'; name = '5 小时额度'; period = 'h5'; }
    else if (dur === 604800) { key = 'week'; name = '每周额度'; period = 'week'; }
    else { key = 'window_' + dur; name = dur + ' 秒窗口'; period = null; }

    const used = BigInt(item.usedCredits);
    const u = used > lim ? lim : used;
    const usedPct = Math.min(100, Math.max(0, Math.round((Number(u) / Number(lim)) * 1000) / 10));
    windows.push(makeWindow(key, name, usedPct, isoFromStr(item.resetsAt), null, null, period, isoFromStr(item.windowStart)));
  }
  return { ok: true, windows, level, eligible, balanceFallback, workspaceMemberId };
}

export function normalizeOpenDesignWallet(json, expectedWorkspaceId) {
  if (!json || typeof json !== 'object' || Array.isArray(json)) return { ok: false };
  if (json.workspaceId !== undefined && json.workspaceId !== null && json.workspaceId !== ''
    && json.workspaceId !== expectedWorkspaceId) return { ok: false };
  if (typeof json.balanceUsd !== 'string' || !AMOUNT_RE.test(json.balanceUsd)) return { ok: false };
  return {
    ok: true,
    balanceUsd: json.balanceUsd,
    workspaceMemberId: typeof json.workspaceMemberId === 'string' ? json.workspaceMemberId : '',
  };
}

function makeLabel(source, level, opencodeCount) {
  if (source.id === 'bigmodel') {
    return level ? PROVIDER_NAMES.bigmodel + ' (' + level + ')' : PROVIDER_NAMES.bigmodel;
  }
  if (source.id === 'opendesign') {
    return level ? PROVIDER_NAMES.opendesign + ' (' + level + ')' : PROVIDER_NAMES.opendesign;
  }
  if (source.id.startsWith('opencode:')) {
    if (opencodeCount > 1) {
      return PROVIDER_NAMES.opencode + ' · ' + String(source.providerId || '').replace(/^opencode-go-/, '');
    }
    return PROVIDER_NAMES.opencode;
  }
  return source.provider;
}

function httpErrorCode(status) {
  return status === 401 ? 'http_401'
    : status === 403 ? 'http_403'
    : status === 429 ? 'http_429'
    : (status >= 500 && status <= 599) ? 'http_5xx' : 'http_other';
}

function errorObj(code, isOpenDesign) {
  const message = isOpenDesign && OPENDESIGN_ERROR_MESSAGES[code]
    ? OPENDESIGN_ERROR_MESSAGES[code]
    : (ERROR_MESSAGES[code] || '订阅额度查询失败');
  return { code, message };
}

export function createQuotaClient(opts = {}) {
  const o = opts || {};
  const fetchFn = typeof o.fetchImpl === 'function' ? o.fetchImpl : globalThis.fetch.bind(globalThis);
  const readJsonFile = typeof o.readJsonFile === 'function' ? o.readJsonFile : defaultReadJsonFile;
  const env = o.env || process.env;
  const homeDir = o.homeDir || os.homedir();
  const configDirs = Array.isArray(o.configDirs) ? o.configDirs : [];
  const now = typeof o.now === 'function' ? o.now : Date.now;
  const timeoutMs = o.timeoutMs != null ? Number(o.timeoutMs) : QUOTA_TIMEOUT_MS;
  const cacheTtlMs = o.cacheTtlMs != null ? Number(o.cacheTtlMs) : QUOTA_CACHE_TTL_MS;
  const minIntervalMs = o.minIntervalMs != null ? Number(o.minIntervalMs) : QUOTA_MIN_INTERVAL_MS;

  /* 只存脱敏后的上次成功数据（绝无 apiKey / controlKey / 配置路径） */
  const lastGood = new Map();
  /* OpenDesign 解析出的工作区 id 缓存：仅存内存，绝不放进快照 */
  const wsCache = new Map();
  let cache = null;
  let inflight = null;

  function failurePlan(source, code, opencodeCount) {
    const prev = lastGood.get(source.id);
    const windows = prev ? prev.windows.map(w => Object.assign({}, w)) : [];
    const level = prev ? prev.level : null;
    return {
      id: source.id,
      provider: source.provider,
      label: makeLabel(source, level, opencodeCount),
      kind: 'live',
      level,
      windows,
      tightestUsedPct: computeTightest(windows),
      note: prev ? prev.note : null,
      error: errorObj(code, source.id === 'opendesign'),
      asOf: prev ? prev.asOf : null,
    };
  }

  /* 超时覆盖响应头与正文读取全程；abort 同时用 race 拒绝，避免上游忽略 signal 挂死 */
  async function getJson(url, headers) {
    const ac = new AbortController();
    let timedOut = false;
    let timer = null;
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { ac.abort(); } catch (_) {}
        reject(Object.assign(new Error('quota request timeout'), { name: 'TimeoutError' }));
      }, timeoutMs);
    });
    timeoutPromise.catch(() => {});

    try {
      let res;
      try {
        res = await Promise.race([fetchFn(url, {
          method: 'GET',
          headers,
          redirect: 'manual',
          signal: ac.signal,
        }), timeoutPromise]);
      } catch (err) {
        const code = (timedOut || (err && (err.name === 'AbortError' || err.name === 'TimeoutError')))
          ? 'timeout' : 'network';
        return { ok: false, code };
      }

      const status = res && typeof res.status === 'number' ? res.status : 0;
      if (status !== 200) return { ok: false, status, code: httpErrorCode(status) };

      let body;
      try {
        if (res && typeof res.json === 'function') body = await Promise.race([res.json(), timeoutPromise]);
        else if (res && typeof res.text === 'function') body = JSON.parse(await Promise.race([res.text(), timeoutPromise]));
        else body = null;
      } catch (err) {
        if (timedOut || (err && (err.name === 'AbortError' || err.name === 'TimeoutError') && ac.signal.aborted)) {
          return { ok: false, code: 'timeout' };
        }
        return { ok: false, code: 'bad_json' };
      }
      return { ok: true, status: 200, body };
    } catch (_) {
      return { ok: false, code: timedOut ? 'timeout' : 'network' };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchLivePlan(source, opencodeCount) {
    let apiKey = source.apiKey;
    try {
      let url;
      if (source.id === 'bigmodel') {
        const allowedHosts = Object.values(QUOTA_ENDPOINTS.bigmodelHosts);
        const host = allowedHosts.includes(source.host) ? source.host : QUOTA_ENDPOINTS.bigmodelHosts.bigmodel;
        url = host + QUOTA_ENDPOINTS.bigmodelPath;
      } else if (source.id === 'kimi') {
        url = QUOTA_ENDPOINTS.kimi;
      } else {
        url = QUOTA_ENDPOINTS.opencode;
      }

      const r = await getJson(url, {
        Authorization: 'Bearer ' + apiKey,
        Accept: 'application/json',
        'User-Agent': QUOTA_USER_AGENT,
      });
      if (!r.ok) return failurePlan(source, r.code, opencodeCount);

      const obj = r.body && typeof r.body === 'object' ? r.body : {};
      let windows = [];
      let level = null;
      let note = null;
      if (source.id === 'bigmodel') {
        const n = normalizeBigmodelBody(obj);
        windows = n.windows; level = n.level;
      } else if (source.id === 'kimi') {
        const n = normalizeKimiBody(obj);
        windows = n.windows; note = n.note;
      } else {
        windows = normalizeOpencodeBody(obj).windows;
      }
      const asOf = new Date(now()).toISOString();
      lastGood.set(source.id, { windows: windows.map(w => Object.assign({}, w)), level, note, asOf });
      return {
        id: source.id,
        provider: source.provider,
        label: makeLabel(source, level, opencodeCount),
        kind: 'live',
        level,
        windows,
        tightestUsedPct: computeTightest(windows),
        note,
        error: null,
        asOf,
      };
    } catch (_) {
      return failurePlan(source, 'network', opencodeCount);
    } finally {
      apiKey = null;
    }
  }

  function odHeaders(controlKey, workspaceId) {
    const h = {
      Accept: 'application/json',
      Authorization: 'Bearer ' + controlKey,
      'User-Agent': QUOTA_USER_AGENT,
    };
    if (workspaceId) h['x-vela-workspace-id'] = workspaceId;
    return h;
  }

  async function resolveOpenDesignWorkspace(source) {
    if (source.workspaceId) return { ok: true, workspaceId: source.workspaceId };
    const cached = wsCache.get(source.id);
    if (cached && cached.workspaceId) return { ok: true, workspaceId: cached.workspaceId };

    const url = QUOTA_ENDPOINTS.opendesignHost + QUOTA_ENDPOINTS.opendesignBasePath + '/workspaces/current';
    const r = await getJson(url, odHeaders(source.controlKey, ''));
    if (!r.ok) {
      const code = r.code === 'http_other' ? 'workspace_unresolved' : r.code;
      return { ok: false, code };
    }
    const b = r.body && typeof r.body === 'object' ? r.body : null;
    if (!b) return { ok: false, code: 'bad_json' };
    const id = (typeof b.activeWorkspaceId === 'string' && WORKSPACE_ID_RE.test(b.activeWorkspaceId))
      ? b.activeWorkspaceId
      : (typeof b.workspaceId === 'string' && WORKSPACE_ID_RE.test(b.workspaceId) ? b.workspaceId : '');
    if (!id) return { ok: false, code: 'workspace_unresolved' };
    wsCache.set(source.id, { workspaceId: id, resolvedAt: now() });
    return { ok: true, workspaceId: id };
  }

  function openDesignNote(pre, walletOk, walletBalance) {
    const parts = [];
    if (!pre || !pre.eligible || !pre.windows.length) parts.push('无生效套餐');
    if (walletOk) {
      parts.push('钱包余额 $' + Number(walletBalance).toFixed(2));
    } else if (pre && pre.balanceFallback !== null) {
      parts.push('钱包余额 $' + Number(pre.balanceFallback).toFixed(2) + '（来自 preflight 兜底）');
    }
    return parts.length ? parts.join(' · ') : null;
  }

  async function fetchOpenDesignPlan(source) {
    try {
      const wsRes = await resolveOpenDesignWorkspace(source);
      if (!wsRes.ok) return failurePlan(source, wsRes.code, 0);
      const ws = wsRes.workspaceId;
      const base = QUOTA_ENDPOINTS.opendesignHost + QUOTA_ENDPOINTS.opendesignBasePath
        + '/workspaces/' + encodeURIComponent(ws) + '/';

      const [pRes, wRes] = await Promise.all([
        getJson(base + 'billing/preflight', odHeaders(source.controlKey, ws)),
        getJson(base + 'wallet/balance', odHeaders(source.controlKey, ws)),
      ]);

      const walletNorm = wRes.ok ? normalizeOpenDesignWallet(wRes.body, ws) : { ok: false };

      const pre = (pRes.ok && pRes.body && typeof pRes.body === 'object')
        ? normalizeOpenDesignPreflight(pRes.body, ws) : { ok: false };

      const walletOk = walletNorm.ok && !(pre.ok && pre.workspaceMemberId && walletNorm.workspaceMemberId
        && pre.workspaceMemberId !== walletNorm.workspaceMemberId);
      const walletBalance = walletOk ? walletNorm.balanceUsd : null;

      if (pre.ok) {
        const windows = pre.windows;
        const note = openDesignNote(pre, walletOk, walletBalance);
        const asOf = new Date(now()).toISOString();
        lastGood.set(source.id, { windows: windows.map(w => Object.assign({}, w)), level: pre.level, note, asOf });
        return {
          id: source.id,
          provider: source.provider,
          label: makeLabel(source, pre.level, 0),
          kind: 'live',
          level: pre.level,
          windows,
          tightestUsedPct: computeTightest(windows),
          note,
          error: null,
          asOf,
        };
      }

      const code = !pRes.ok ? pRes.code : 'bad_json';
      const failed = failurePlan(source, code, 0);
      if (walletOk) {
        const wText = '钱包余额 $' + Number(walletBalance).toFixed(2);
        failed.note = failed.note ? (failed.note.indexOf(wText) < 0 ? failed.note + ' · ' + wText : failed.note) : wText;
      }
      return failed;
    } catch (_) {
      return failurePlan(source, 'network', 0);
    }
  }

  async function runRound() {
    const roundStart = now();
    let found;
    try {
      found = await discoverAll({ env, homeDir, readJsonFile, configDirs });
    } catch (_) {
      found = { configFound: false, sources: [] };
    }
    const sources = found.sources.filter(s => s.kind === 'live');
    const opencodeCount = sources.filter(s => s.id.startsWith('opencode:')).length;
    /* 一轮内各计划并行；sources 只在本轮局部存在，不写入缓存 */
    const plans = await Promise.all(sources.map(s => s.id === 'opendesign' ? fetchOpenDesignPlan(s) : fetchLivePlan(s, opencodeCount)));
    return { plans, fetchedAtMs: roundStart, configFound: found.configFound };
  }

  function buildSnapshot(roundResult, refreshed) {
    return {
      ok: true,
      fetchedAt: new Date(roundResult.fetchedAtMs).toISOString(),
      ageSeconds: Math.max(0, Math.floor((now() - roundResult.fetchedAtMs) / 1000)),
      staleAfterMs: cacheTtlMs,
      refreshed: !!refreshed,
      minIntervalMs,
      configFound: roundResult.configFound,
      plans: roundResult.plans.map(p => Object.assign({}, p, {
        windows: p.windows.map(w => Object.assign({}, w)),
        error: p.error ? Object.assign({}, p.error) : null,
      })),
    };
  }

  async function snapshot(snapOpts) {
    const refresh = !!(snapOpts && snapOpts.refresh);
    const t = now();
    if (inflight) return inflight.then(r => buildSnapshot(r, true));
    if (cache) {
      const elapsed = t - cache.fetchedAtMs;
      if (!refresh && elapsed < cacheTtlMs) return buildSnapshot(cache, false);
      if (refresh && elapsed < minIntervalMs) return buildSnapshot(cache, false);
    }
    inflight = (async () => {
      try {
        const r = await runRound();
        cache = r;
        return r;
      } finally {
        inflight = null;
      }
    })();
    return inflight.then(r => buildSnapshot(r, true));
  }

  return { snapshot };
}
