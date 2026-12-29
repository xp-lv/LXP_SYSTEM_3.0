/* 切片 4 测试共享 helper（纯 Node stdlib，无外部命令、无真实 Zotero / 真实仓库写入）。
   - 所有服务监听 127.0.0.1:0（随机端口），用完必须 close()。
   - 所有备份/恢复子进程 env 必须由 sandboxEnv() 显式指向临时沙盒（DATA_DIR / PAPER_LIBRARY_ROOT / LXP_BACKUP_ROOT）。
   - 测试源码不得出现真实 Zotero 端口数字串；需要断言时用数组拼接构造。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createApp } from '../server.js';
import { listenOnFetchSafePort } from './suite-server.mjs';

export const sleep = ms => new Promise(r => setTimeout(r, ms));

export async function waitFor(pred, timeoutMs = 5000, intervalMs = 25) {
  const end = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < end) {
    try {
      const v = await pred();
      if (v) return v;
    } catch (e) { lastErr = e; }
    await sleep(intervalMs);
  }
  if (lastErr) throw lastErr;
  throw new Error('waitFor 超时（' + timeoutMs + 'ms）');
}

export function repoFile(rel) {
  return fileURLToPath(new URL('../../' + rel, import.meta.url));
}

export function runNode(scriptPath, args, env, opts) {
  const o = opts || {};
  return spawnSync(process.execPath, [scriptPath, ...(args || [])], {
    encoding: 'utf8',
    env: env || process.env,
    timeout: o.timeoutMs || 60000,
    maxBuffer: 64 * 1024 * 1024,
  });
}

/* 备份/恢复与 CLI 子进程的完整沙盒环境：不继承宿主真实数据路径。
   必须显式给出 DATA_DIR / PAPER_LIBRARY_ROOT / LXP_BACKUP_ROOT（缺一即抛错）。 */
export function sandboxEnv(overrides) {
  const o = Object.assign({}, overrides || {});
  for (const k of ['DATA_DIR', 'PAPER_LIBRARY_ROOT', 'LXP_BACKUP_ROOT']) {
    if (typeof o[k] !== 'string' || !o[k]) throw new Error('sandboxEnv 缺少必需路径变量: ' + k);
  }
  const env = Object.assign({}, process.env, o);
  delete env.BACKUP_DIR;
  delete env.DELIVERABLES_ROOT;
  delete env.DATA_DIR_REAL;
  env.LXP_BACKUP_KEEP = o.LXP_BACKUP_KEEP || '10';
  env.LXP_LOCK_STALE_MS = o.LXP_LOCK_STALE_MS || '5000';
  /* 以 root 运行时恢复脚本要求 RESTORE_OWNER；非 root 不设（Windows 无 getuid）。 */
  const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  if (o.RESTORE_OWNER !== undefined) env.RESTORE_OWNER = o.RESTORE_OWNER;
  else if (isRoot) env.RESTORE_OWNER = '0:0';
  else delete env.RESTORE_OWNER;
  return env;
}

/* ================= 临时 PDF 生成 ================= */
function pdfEsc(s) {
  return String(s).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}
function pageLines(spec) {
  if (spec == null) return [];
  if (Array.isArray(spec)) return spec.map(x => String(x == null ? '' : x));
  if (typeof spec === 'object' && Array.isArray(spec.lines)) return spec.lines.map(String);
  if (typeof spec === 'object' && spec.text != null) return String(spec.text).split('\n');
  return String(spec).split('\n');
}

/* pagesSpec: number（页数，默认每页 "Page N test"）| string[]（每页一段文本）|
   (string|string[])[]（每页可多行）| [{text|lines}]
   生成 store.inspectPdf 与片 6 extractPdfPagesText 都能解析的最小 PDF 1.4。 */
export function makeTestPdf(pagesSpec, opts) {
  const o = opts || {};
  let pages;
  if (typeof pagesSpec === 'number') {
    pages = [];
    for (let i = 0; i < pagesSpec; i++) pages.push('Page ' + (i + 1) + ' ' + (o.marker || 'test'));
  } else if (typeof pagesSpec === 'string' && pagesSpec.length) {
    pages = [pagesSpec];
  } else if (Array.isArray(pagesSpec) && pagesSpec.length) {
    pages = pagesSpec;
  } else {
    pages = ['Page 1 ' + (o.marker || 'test')];
  }
  const objs = {};
  objs[1] = '<< /Type /Catalog /Pages 2 0 R >>';
  objs[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>';
  const kids = [];
  let next = 4;
  for (let i = 0; i < pages.length; i++) {
    const lines = pageLines(pages[i]);
    const contentId = next++;
    const pageId = next++;
    let stream = '';
    if (!lines.length) lines.push('Page ' + (i + 1) + ' ' + (o.marker || 'test'));
    let y = 720;
    for (const line of lines) {
      if (line !== '') {
        stream += 'BT /F1 12 Tf 72 ' + y + ' Td (' + pdfEsc(line) + ') Tj ET\n';
      }
      y -= 14;
    }
    objs[contentId] = '<< /Length ' + Buffer.byteLength(stream, 'latin1') + ' >>\nstream\n' + stream + 'endstream';
    objs[pageId] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] ' +
      '/Resources << /Font << /F1 3 0 R >> >> /Contents ' + contentId + ' 0 R >>';
    kids.push(pageId + ' 0 R');
  }
  objs[2] = '<< /Type /Pages /Kids [' + kids.join(' ') + '] /Count ' + pages.length + ' >>';
  const ids = Object.keys(objs).map(Number).sort((a, b) => a - b);
  const maxId = ids[ids.length - 1];
  let out = '%PDF-1.4\n';
  const offs = {};
  for (let id = 1; id <= maxId; id++) {
    offs[id] = Buffer.byteLength(out, 'latin1');
    out += id + ' 0 obj\n' + objs[id] + '\nendobj\n';
  }
  const xref = Buffer.byteLength(out, 'latin1');
  out += 'xref\n0 ' + (maxId + 1) + '\n0000000000 65535 f \n';
  for (let id = 1; id <= maxId; id++) {
    out += offs[id] != null ? String(offs[id]).padStart(10, '0') + ' 00000 n \n' : '0000000000 65535 f \n';
  }
  out += 'trailer\n<< /Size ' + (maxId + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n';
  return Buffer.from(out, 'latin1');
}

/* ================= 隔离 LXP 服务 ================= */
export async function startIsolatedServer(T, opts) {
  const o = opts || {};
  const dataDir = o.dataDir || T.tmp('mig-data');
  const root = o.root || T.tmp('mig-plib');
  const deliverablesRoot = o.deliverablesRoot || path.join(dataDir, 'deliverables');
  const appOpts = {
    dataDir,
    token: o.token != null ? o.token : 't',
    paperLibraryRoot: root,
    deliverablesRoot,
    reanchorPlanTtlMs: o.reanchorPlanTtlMs,
  };
  if (o.readToken != null) appOpts.readToken = o.readToken;
  if (o.reanchorStagingDir != null) appOpts.reanchorStagingDir = o.reanchorStagingDir;
  if (o.sseBufferSize != null) appOpts.sseBufferSize = o.sseBufferSize;
  if (o.sseHeartbeatMs != null) appOpts.sseHeartbeatMs = o.sseHeartbeatMs;
  if (o.contextStaleMs != null) appOpts.contextStaleMs = o.contextStaleMs;
  if (typeof o.contextNow === 'function') appOpts.contextNow = o.contextNow;
  if (typeof o.metadataFetchImpl === 'function') appOpts.metadataFetchImpl = o.metadataFetchImpl;
  if (typeof o.metadataSleepImpl === 'function') appOpts.metadataSleepImpl = o.metadataSleepImpl;
  if (o.metadataTimeouts != null) appOpts.metadataTimeouts = o.metadataTimeouts;
  if (o.maxPdfBytes != null) appOpts.maxPdfBytes = o.maxPdfBytes;
  const { app } = createApp(appOpts);
  const srv = await listenOnFetchSafePort(app);
  const base = 'http://127.0.0.1:' + srv.address().port;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    try { app.locals.cleanupReanchorPlans && app.locals.cleanupReanchorPlans(); } catch (_) {}
    try {
      const hub = app.locals.paperEventHub;
      if (hub && typeof hub.close === 'function') hub.close();
    } catch (_) {}
    try { if (srv.closeAllConnections) srv.closeAllConnections(); } catch (_) {}
    await new Promise(r => srv.close(() => r()));
  }
  return { base, srv, app, dataDir, root, deliverablesRoot, close };
}

/* ================= 假 Zotero（随机端口，只接受 GET；记录所有请求） ================= */
export async function startFakeZotero(handler) {
  const requests = [];
  const nonGet = [];
  const timers = new Set();
  function dispatch(req, url) {
    if (typeof handler === 'function') return handler(req, url);
    if (handler && typeof handler === 'object') {
      const key = url.pathname + (url.search || '');
      let h = handler[key] || handler[url.pathname];
      if (!h && handler.routes) {
        for (const r of handler.routes) {
          if (r.method && r.method !== req.method) continue;
          if (r.match ? r.match(url, req) : (r.path === url.pathname)) { h = r; break; }
        }
      }
      if (typeof h === 'function') return h(req, url);
      if (h && typeof h === 'object') return h;
    }
    return null;
  }
  const srv = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const rec = { method: req.method, url: req.url, path: url.pathname, headers: req.headers };
    requests.push(rec);
    if (req.method !== 'GET') {
      nonGet.push(rec);
      res.statusCode = 405;
      res.setHeader('Content-Type', 'text/plain; charset=utf-8');
      res.end('method not allowed');
      return;
    }
    let out;
    try { out = dispatch(req, url); }
    catch (e) { out = { status: 500, body: { error: String(e && e.message || e) } }; }
    Promise.resolve(out).then(function (val) {
      const o = val && typeof val === 'object' && !Buffer.isBuffer(val) ? val : { body: val };
      const send = () => {
        if (res.writableEnded) return;
        const status = o.status != null ? Number(o.status) : 200;
        const headers = Object.assign({}, o.headers || {});
        let body = o.body;
        if (Buffer.isBuffer(body)) {
          if (!headers['Content-Type']) headers['Content-Type'] = 'application/octet-stream';
          res.writeHead(status, headers);
          res.end(body);
        } else if (typeof body === 'string') {
          if (!headers['Content-Type']) headers['Content-Type'] = 'text/plain; charset=utf-8';
          res.writeHead(status, headers);
          res.end(body);
        } else {
          if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
          res.writeHead(status, headers);
          res.end(JSON.stringify(body == null ? null : body));
        }
      };
      if (o.delayMs) {
        const t = setTimeout(() => { timers.delete(t); send(); }, o.delayMs);
        timers.add(t);
        req.on('close', () => { clearTimeout(t); timers.delete(t); });
      } else send();
    }).catch(function (e) {
      if (!res.writableEnded) { res.statusCode = 500; res.end(String(e && e.message || e)); }
    });
  });
  await new Promise((resolve, reject) => {
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', resolve);
  });
  const port = srv.address().port;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    for (const t of timers) clearTimeout(t);
    timers.clear();
    try { if (srv.closeAllConnections) srv.closeAllConnections(); } catch (_) {}
    await new Promise(r => srv.close(() => r()));
  }
  return {
    baseUrl: 'http://127.0.0.1:' + port,
    port,
    requests,
    nonGet,
    srv,
    close,
  };
}

/* 拿一个未监听的临时端口（用于模拟不可达 Zotero）。 */
export function freeClosedPort() {
  return new Promise((resolve, reject) => {
    const s = http.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

/* ================= 文件系统快照 ================= */
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

export function snapshotDir(dir, opts) {
  const o = opts || {};
  const out = {};
  function walk(d, prefix) {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (_) { return; }
    for (const ent of ents) {
      const abs = path.join(d, ent.name);
      const rel = prefix ? prefix + '/' + ent.name : ent.name;
      if (ent.isDirectory()) { walk(abs, rel); continue; }
      if (!ent.isFile()) continue;
      let buf;
      let st;
      try { buf = fs.readFileSync(abs); st = fs.statSync(abs); } catch (_) { continue; }
      const rec = { sha256: sha256(buf), bytes: buf.length };
      if (o.mtime) rec.mtimeMs = st.mtimeMs;
      out[rel] = rec;
    }
  }
  walk(dir, '');
  const sorted = {};
  for (const k of Object.keys(out).sort()) sorted[k] = out[k];
  return sorted;
}

export function diffSnapshots(before, after, opts) {
  const o = opts || {};
  const diffs = [];
  const keys = new Set([...Object.keys(before || {}), ...Object.keys(after || {})]);
  for (const k of [...keys].sort()) {
    const a = before && before[k];
    const b = after && after[k];
    if (!a) { diffs.push('added:' + k); continue; }
    if (!b) { diffs.push('removed:' + k); continue; }
    if (a.sha256 !== b.sha256) diffs.push('sha:' + k);
    if (a.bytes !== b.bytes) diffs.push('bytes:' + k);
    if (o.mtime && a.mtimeMs !== b.mtimeMs) diffs.push('mtime:' + k);
  }
  return diffs;
}

export function equalSnapshots(a, b, opts) {
  return diffSnapshots(a, b, opts).length === 0;
}

/* ================= 测试内独立 ZIP 读写（不复用被测实现） ================= */
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c >>> 0;
  }
  return t;
})();
export function independentCrc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function dosDateTime(d) {
  const dt = d instanceof Date && !isNaN(d.getTime()) ? d : new Date();
  let y = dt.getFullYear();
  if (y < 1980) y = 1980;
  const date = ((y - 1980) << 9) | ((dt.getMonth() + 1) << 5) | dt.getDate();
  const time = (dt.getHours() << 11) | (dt.getMinutes() << 5) | Math.floor(dt.getSeconds() / 2);
  return { time, date };
}

/* entries: [{name, data, method?: 'store'|'deflate'|0|8, crcOverride?, externalAttr?, corruptDataByte?}]
   corruptDataByte: 在写入的（压缩/原始）数据区某一字节异或 1，保持长度不变以触发 CRC/内容校验失败。
   该函数不做恶意路径拦截（用于构造 Zip Slip 测试样本）。 */
export function makeRawZip(entries, opts) {
  const o = opts || {};
  const { time, date } = dosDateTime(o.date);
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const ent of entries) {
    const nameBuf = Buffer.from(String(ent.name), 'utf8');
    const raw = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data == null ? '' : ent.data), 'utf8');
    const method = ent.method === 'deflate' || ent.method === 8 ? 8 : 0;
    let comp = method === 8 ? zlib.deflateRawSync(raw) : Buffer.from(raw);
    const crc = ent.crcOverride != null ? (ent.crcOverride >>> 0) : independentCrc32(raw);
    if (ent.corruptDataByte != null && comp.length > 0) {
      const idx = Math.max(0, Math.min(comp.length - 1, Number(ent.corruptDataByte)));
      comp[Math.floor(idx / 8)] ^= (1 << (idx % 8));
    }
    const flags = 0x0800;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    const localOff = offset;
    locals.push(local, nameBuf, comp);
    offset += 30 + nameBuf.length + comp.length;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(comp.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE((ent.externalAttr != null ? ent.externalAttr : 0) >>> 0, 38);
    central.writeUInt32LE(localOff, 42);
    centrals.push(central, nameBuf);
  }
  const localBuf = Buffer.concat(locals);
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(localBuf.length, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([localBuf, cdBuf, eocd]);
}

/* 测试独立 ZIP 解包：只读 STORE(method 0) 条目（导出的 zip 全是 STORE）。 */
export function unzipStoreIndependent(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) throw new Error('zip too short');
  let eocd = -1;
  const min = Math.max(0, buf.length - 22 - 65535);
  for (let i = buf.length - 22; i >= min; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('EOCD not found');
  const count = buf.readUInt16LE(eocd + 10);
  const cdSize = buf.readUInt32LE(eocd + 12);
  const cdOff = buf.readUInt32LE(eocd + 16);
  if (cdOff + cdSize > eocd) throw new Error('central directory out of bounds');
  const out = new Map();
  let pos = cdOff;
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) throw new Error('bad central sig');
    const method = buf.readUInt16LE(pos + 10);
    const crc = buf.readUInt32LE(pos + 16);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString('utf8');
    pos += 46 + nameLen + extraLen + commentLen;
    if (buf.readUInt32LE(localOff) !== 0x04034b50) throw new Error('bad local sig: ' + name);
    const lNameLen = buf.readUInt16LE(localOff + 26);
    const lExtraLen = buf.readUInt16LE(localOff + 28);
    const dataStart = localOff + 30 + lNameLen + lExtraLen;
    const comp = buf.subarray(dataStart, dataStart + compSize);
    if (method !== 0) throw new Error('independent reader only supports STORE: ' + name);
    const data = Buffer.from(comp);
    if (data.length !== uncompSize) throw new Error('size mismatch: ' + name);
    if (independentCrc32(data) !== (crc >>> 0)) throw new Error('crc mismatch: ' + name);
    if (out.has(name)) throw new Error('duplicate entry: ' + name);
    out.set(name, data);
  }
  return out;
}

/* ================= SSE 读取 ================= */
export async function openSse(base, pathname, opts) {
  const o = opts || {};
  const ac = new AbortController();
  const res = await fetch(base + pathname, {
    method: 'GET',
    headers: Object.assign({ Accept: 'text/event-stream' }, o.headers || {}),
    signal: ac.signal,
  });
  if (!res.ok) {
    try { ac.abort(); } catch (_) {}
    throw new Error('SSE HTTP ' + res.status);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  const events = [];
  let raw = '';
  let buf = '';
  let closed = false;
  const waiters = new Set();
  function flushFrame(frame) {
    const lines = frame.split('\n');
    const ev = { id: null, event: 'message', data: '' };
    const dataLines = [];
    for (const line of lines) {
      if (line.startsWith(':')) continue;
      const i = line.indexOf(':');
      const field = i < 0 ? line : line.slice(0, i);
      let value = i < 0 ? '' : line.slice(i + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'id') ev.id = value;
      else if (field === 'event') ev.event = value;
      else if (field === 'data') dataLines.push(value);
      else if (field === 'retry') ev.retry = value;
    }
    ev.data = dataLines.join('\n');
    events.push(ev);
  }
  function pump() {
    if (closed) return;
    reader.read().then(function (r) {
      if (r.done) return;
      const chunk = dec.decode(r.value, { stream: true });
      raw += chunk;
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        flushFrame(frame);
      }
      for (const w of [...waiters]) {
        let ok = false;
        try { ok = w.pred(events, raw); } catch (e) { w.reject(e); waiters.delete(w); clearTimeout(w.timer); continue; }
        if (ok) { waiters.delete(w); clearTimeout(w.timer); w.resolve(events); }
      }
      pump();
    }).catch(function (e) {
      if (!closed && e && e.name !== 'AbortError') {
        for (const w of [...waiters]) { clearTimeout(w.timer); w.reject(e); }
        waiters.clear();
      }
    });
  }
  pump();
  function waitFor(pred, timeoutMs = 3000) {
    for (let i = 0; i < events.length; i++) {
      if (pred(events.slice(i), raw)) return Promise.resolve(events);
    }
    return new Promise((resolve, reject) => {
      const w = { pred, resolve, reject, timer: null };
      w.timer = setTimeout(() => { waiters.delete(w); reject(new Error('SSE waitFor 超时')); }, timeoutMs);
      waiters.add(w);
    });
  }
  async function close() {
    if (closed) return;
    closed = true;
    for (const w of [...waiters]) { clearTimeout(w.timer); w.reject(new Error('SSE closed')); }
    waiters.clear();
    try { ac.abort(); } catch (_) {}
    try { await reader.cancel(); } catch (_) {}
  }
  return {
    res,
    events,
    rawText: () => raw,
    waitFor,
    close,
  };
}
