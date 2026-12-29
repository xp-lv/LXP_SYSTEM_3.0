/* 切片 6 测试共享 helper（纯 Node stdlib，无外部命令、无真实数据路径写入）。
   - 假元素遍历（不依赖假 DOM 的 querySelector/querySelectorAll）；
   - 假 EventSource / 假时钟（interval + timeout 可推进）；
   - MCP stdio 子进程封装（只在调用时 spawn，模块 import 不启动进程）；
   - fetch 转发器（记录请求 URL/method 并转发到隔离 server）。
   测试源码不得出现真实 Zotero 端口数字串与外部解释器命令。 */
import { spawn } from 'node:child_process';
import { repoFile } from './helpers-paper-mig.mjs';

export function walkEls(node, out) {
  const acc = out || [];
  if (!node) return acc;
  const kids = Array.isArray(node._children) ? node._children : [];
  for (const c of kids) {
    acc.push(c);
    walkEls(c, acc);
  }
  return acc;
}

export function findByClass(root, cls) {
  if (!root) return [];
  const all = [];
  function has(el) {
    if (!el || el.className == null) return false;
    return String(el.className).split(/\s+/).includes(cls);
  }
  if (has(root)) all.push(root);
  for (const el of walkEls(root)) {
    if (has(el)) all.push(el);
  }
  return all;
}

export function textOf(root) {
  if (!root) return '';
  let s = typeof root.textContent === 'string' ? root.textContent : '';
  const kids = Array.isArray(root._children) ? root._children : [];
  for (const c of kids) s += textOf(c);
  return s;
}

export function makeFakeEventSourceClass() {
  const instances = [];
  function FakeEventSource(url) {
    this.url = url;
    this.onopen = null;
    this.onerror = null;
    this.closed = false;
    this._listeners = new Map();
    instances.push(this);
  }
  FakeEventSource.prototype.addEventListener = function (type, fn) {
    if (!this._listeners.has(type)) this._listeners.set(type, []);
    this._listeners.get(type).push(fn);
  };
  FakeEventSource.prototype.emit = function (type, data) {
    if (type === 'open' && typeof this.onopen === 'function') this.onopen({});
    if (type === 'error' && typeof this.onerror === 'function') this.onerror({});
    const list = this._listeners.get(type) || [];
    const ev = { data: data === undefined ? undefined : JSON.stringify(data) };
    for (const fn of list) {
      try { fn(ev); } catch (_) {}
    }
  };
  FakeEventSource.prototype.close = function () { this.closed = true; };
  return { EventSourceImpl: FakeEventSource, instances: instances };
}

export function makeFakeIntervalClock(startMs) {
  let now = Number(startMs) || 0;
  let seq = 0;
  const timers = new Map();
  function setTimeoutImpl(fn, ms) {
    const id = ++seq;
    timers.set(id, { fn: fn, at: now + Math.max(0, Number(ms) || 0), interval: null });
    return id;
  }
  function clearTimeoutImpl(id) { timers.delete(id); }
  function setIntervalImpl(fn, ms) {
    const id = ++seq;
    const step = Math.max(1, Number(ms) || 1);
    timers.set(id, { fn: fn, at: now + step, interval: step });
    return id;
  }
  function clearIntervalImpl(id) { timers.delete(id); }
  function advance(ms) {
    const target = now + Math.max(0, Number(ms) || 0);
    let guard = 0;
    while (guard++ < 100000) {
      let nextId = null;
      let next = null;
      for (const [id, t] of timers) {
        if (t.at <= target && (!next || t.at < next.at)) { nextId = id; next = t; }
      }
      if (!next) break;
      now = next.at;
      if (next.interval != null) next.at = now + next.interval;
      else timers.delete(nextId);
      try { next.fn(); } catch (_) {}
    }
    now = target;
  }
  return {
    now: function () { return now; },
    setTimeout: setTimeoutImpl,
    clearTimeout: clearTimeoutImpl,
    setInterval: setIntervalImpl,
    clearInterval: clearIntervalImpl,
    advance: advance,
    activeHandles: function () { return timers.size; },
    pending: function () { return timers.size; },
  };
}

export function spawnMcpChild(env) {
  const child = spawn(process.execPath, [repoFile('tools/lxp-paper-mcp.mjs')], {
    env: Object.assign({}, process.env, env || {}),
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const stdoutLines = [];
  const stderrChunks = [];
  const pending = new Map();
  let lineBuf = '';
  let exitInfo = null;
  const exitPromise = new Promise(function (resolve) {
    child.on('exit', function (code, signal) {
      exitInfo = { code: code, signal: signal };
      resolve(exitInfo);
    });
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', function (chunk) {
    lineBuf += chunk;
    let idx;
    while ((idx = lineBuf.indexOf('\n')) >= 0) {
      const line = lineBuf.slice(0, idx).replace(/\r$/, '');
      lineBuf = lineBuf.slice(idx + 1);
      if (!line.trim()) continue;
      stdoutLines.push(line);
      let msg = null;
      try { msg = JSON.parse(line); } catch (_) { msg = null; }
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') &&
          msg.id !== null && msg.id !== undefined) {
        const key = String(msg.id);
        const p = pending.get(key);
        if (p) { pending.delete(key); p.resolve(msg); }
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', function (chunk) { stderrChunks.push(chunk); });
  function send(msg) {
    child.stdin.write(JSON.stringify(msg) + '\n');
  }
  function request(msg, timeoutMs) {
    const ms = timeoutMs || 5000;
    return new Promise(function (resolve, reject) {
      const key = String(msg && msg.id);
      const timer = setTimeout(function () {
        pending.delete(key);
        reject(new Error('MCP 响应超时 id=' + key));
      }, ms);
      pending.set(key, {
        resolve: function (v) { clearTimeout(timer); resolve(v); },
        reject: function (e) { clearTimeout(timer); reject(e); },
      });
      try { send(msg); } catch (e) {
        pending.delete(key);
        clearTimeout(timer);
        reject(e);
      }
    });
  }
  function waitExit(ms) {
    return new Promise(function (resolve) {
      if (exitInfo) return resolve(exitInfo);
      const timer = setTimeout(function () { resolve(null); }, ms || 3000);
      exitPromise.then(function (info) { clearTimeout(timer); resolve(info); });
    });
  }
  function kill() {
    try { child.kill(); } catch (_) {}
  }
  return {
    child: child,
    send: send,
    request: request,
    stdoutLines: stdoutLines,
    getStderr: function () { return stderrChunks.join(''); },
    waitExit: waitExit,
    kill: kill,
  };
}

export function makeFetchForwarder(base, opts) {
  const o = opts || {};
  const calls = [];
  let intercept = typeof o.intercept === 'function' ? o.intercept : null;
  async function fetchImpl(url, init) {
    const u = String(url || '');
    const full = /^https?:\/\//i.test(u) ? u : String(base).replace(/\/$/, '') + u;
    const method = (init && init.method) || 'GET';
    calls.push({ url: u, fullUrl: full, method: method, init: init || null });
    if (intercept) {
      const r = await intercept({ url: u, fullUrl: full, method: method, init: init || null });
      if (r !== undefined) return r;
    }
    return fetch(full, init);
  }
  return {
    fetchImpl: fetchImpl,
    calls: calls,
    setIntercept: function (fn) { intercept = typeof fn === 'function' ? fn : null; },
  };
}

export function parseMcpLine(line) {
  try { return JSON.parse(String(line)); } catch (_) { return null; }
}
