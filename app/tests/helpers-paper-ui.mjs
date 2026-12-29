/* 切片 2 前端测试共享桩（关系界面 / 画布 / 编辑器套件通用）
   - withFakeBrowser：一次性替换 document/window/location/localStorage/fetch/RAF，结束必恢复
   - makeLocalStorage：可注入失败（配额满/抛异常）的 localStorage 桩
   - makePaper / makeSummaryNote / makeAnchoredNote：响应夹具
   - mkRes / deferred / tick / drain / makeScheduler */
export function tick() {
  return new Promise(function (resolve) { setImmediate(resolve); });
}
export async function drain(n) {
  for (let i = 0; i < (n || 6); i++) await tick();
}
export function deferred() {
  let resolve, reject;
  const promise = new Promise(function (res, rej) { resolve = res; reject = rej; });
  return { promise: promise, resolve: resolve, reject: reject };
}
export function mkRes(data, status) {
  const code = status || 200;
  return {
    ok: code >= 200 && code < 300,
    status: code,
    json: function () { return Promise.resolve(data); },
    text: function () { return Promise.resolve(JSON.stringify(data)); },
  };
}
export function makeLocalStorage(opts) {
  const o = opts || {};
  const map = new Map();
  let fail = o.fail || null;
  const ls = {
    get length() { return map.size; },
    key(i) {
      if (fail && fail('key', i)) throw new Error('storage unavailable');
      const keys = Array.from(map.keys());
      return i >= 0 && i < keys.length ? keys[i] : null;
    },
    getItem(k) {
      if (fail && fail('getItem', k)) throw new Error('storage unavailable');
      const key = String(k);
      return map.has(key) ? map.get(key) : null;
    },
    setItem(k, v) {
      if (fail && fail('setItem', k, v)) {
        const e = new Error('QuotaExceededError');
        e.name = 'QuotaExceededError';
        throw e;
      }
      map.set(String(k), String(v));
    },
    removeItem(k) {
      if (fail && fail('removeItem', k)) throw new Error('storage unavailable');
      map.delete(String(k));
    },
    clear() { map.clear(); },
    _dump() {
      const out = {};
      map.forEach(function (v, k) { out[k] = v; });
      return out;
    },
    _setFail(fn) { fail = fn; },
  };
  return ls;
}
export function makePaper(id, title) {
  return {
    schema: 'paper/1', id: id, title: title, authors: [], year: null, venue: '',
    doi: '', url: 'https://example.com', abstract: '', tags: [], status: 'unread',
    pdfStatus: 'none', pdf: null, source: 'manual', sourceId: null,
    createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z', deleted: false,
  };
}
export function makeSummaryNote(paperId, id, body) {
  return {
    schema: 'paper-note/1', id: id, paper: paperId, pdfId: null, type: 'paper-summary',
    anchor: null, tags: [], contextTaskId: null,
    createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z',
    deletedAt: null, body: body, contentHash: 'sha256:test-' + id,
  };
}
export function makeAnchoredNote(paperId, id, body, anchor) {
  const a = anchor || { page: 1, rects: [[0.1, 0.1, 0.4, 0.2]], quote: 'anchored quote' };
  return {
    schema: 'paper-note/1', id: id, paper: paperId, pdfId: 'sha256:' + 'a'.repeat(64), type: 'anchored',
    anchor: a, tags: [], contextTaskId: null,
    createdAt: '2026-12-23T00:00:00.000Z', updatedAt: '2026-12-23T00:00:00.000Z',
    deletedAt: null, body: body, contentHash: 'sha256:test-' + id,
  };
}
export function makeScheduler() {
  let id = 0;
  const timers = new Map();
  return {
    setTimeout(fn, ms) { const k = ++id; timers.set(k, { fn: fn, ms: ms }); return k; },
    clearTimeout(k) { timers.delete(k); },
    pending() { return timers.size; },
    delays() { return Array.from(timers.values()).map(function (t) { return t.ms; }); },
    runNext() {
      if (!timers.size) throw new Error('没有待执行定时器');
      const it = timers.entries().next().value;
      timers.delete(it[0]);
      it[1].fn();
      return it[1].ms;
    },
  };
}

function makeClassList() {
  const set = new Set();
  return {
    add(c) { set.add(c); },
    remove(c) { set.delete(c); },
    toggle(c, force) {
      if (force === undefined) { if (set.has(c)) set.delete(c); else set.add(c); }
      else if (force) set.add(c); else set.delete(c);
      return set.has(c);
    },
    contains(c) { return set.has(c); },
    _set() { return Array.from(set); },
  };
}

function makeElement(tag, doc) {
  const el = {
    tagName: String(tag || 'div').toUpperCase(),
    ownerDocument: doc || null,
    className: '', id: '', style: { setProperty() {} }, dataset: {},
    hidden: false, disabled: false, value: '', textContent: '', title: '', type: '',
    placeholder: '', maxLength: 0, parent: null, parentNode: null, parentElement: null, isConnected: true,
    _html: '', _children: [], _listeners: new Map(), _stubs: new Map(), _attrs: new Map(),
    classList: makeClassList(),
    get innerHTML() { return this._html; },
    set innerHTML(v) { this._html = String(v); this._children = []; this._stubs = new Map(); },
    appendChild(child) {
      child.parent = this; child.parentNode = this; child.parentElement = this;
      child.isConnected = true; this._children.push(child); return child;
    },
    removeChild(child) {
      const i = this._children.indexOf(child);
      if (i >= 0) this._children.splice(i, 1);
      child.parent = null; child.parentNode = null; child.parentElement = null;
      child.isConnected = false;
      return child;
    },
    remove() {
      this.isConnected = false;
      if (this.parent) {
        const i = this.parent._children.indexOf(this);
        if (i >= 0) this.parent._children.splice(i, 1);
        this.parent = null;
      }
      this.parentNode = null;
      this.parentElement = null;
    },
    addEventListener(type, fn) {
      if (!this._listeners.has(type)) this._listeners.set(type, []);
      this._listeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const a = this._listeners.get(type);
      if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
    },
    querySelector(sel) {
      if (!this._stubs.has(sel)) this._stubs.set(sel, makeElement('stub', this.ownerDocument));
      return this._stubs.get(sel);
    },
    querySelectorAll() { return []; },
    setAttribute(k, v) {
      const key = String(k);
      this._attrs.set(key, String(v));
      if (key.indexOf('data-') === 0) {
        const camel = key.slice(5).replace(/-([a-z])/g, function (m, c) { return c.toUpperCase(); });
        this.dataset[camel] = String(v);
      }
    },
    getAttribute(k) {
      const key = String(k);
      if (this._attrs.has(key)) return this._attrs.get(key);
      if (key.indexOf('data-') === 0) {
        const camel = key.slice(5).replace(/-([a-z])/g, function (m, c) { return c.toUpperCase(); });
        if (this.dataset[camel] != null) return String(this.dataset[camel]);
      }
      return null;
    },
    getBoundingClientRect() { return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }; },
    focus() { if (this.ownerDocument) this.ownerDocument.activeElement = this; },
    blur() { if (this.ownerDocument && this.ownerDocument.activeElement === this) this.ownerDocument.activeElement = null; },
    select() {},
    closest() { return null; },
    contains() { return false; },
    setPointerCapture() {},
    releasePointerCapture() {},
    getContext() { return {}; },
  };
  return el;
}

export async function withFakeBrowser(fn, opts) {
  const o = opts || {};
  const keys = ['document', 'window', 'location', 'localStorage', 'fetch',
    'requestAnimationFrame', 'cancelAnimationFrame'];
  if (o.confirm !== undefined) keys.push('confirm');
  const saved = {};
  for (const k of keys) {
    saved[k] = Object.prototype.hasOwnProperty.call(globalThis, k)
      ? { has: true, value: globalThis[k] } : { has: false };
  }
  const storage = o.localStorage || makeLocalStorage();
  const createdTags = [];
  const docListeners = new Map();
  const winListeners = new Map();
  const body = makeElement('body', null);
  const doc = {
    body: body,
    activeElement: null,
    createElement(tag) {
      createdTags.push(String(tag || 'div'));
      const el = makeElement(tag, doc);
      return el;
    },
    addEventListener(type, fn) {
      if (!docListeners.has(type)) docListeners.set(type, []);
      docListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const a = docListeners.get(type);
      if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
    },
    getElementById() { return null; },
    querySelector() { return null; },
    execCommand() { return false; },
  };
  const win = {
    addEventListener(type, fn) {
      if (!winListeners.has(type)) winListeners.set(type, []);
      winListeners.get(type).push(fn);
    },
    removeEventListener(type, fn) {
      const a = winListeners.get(type);
      if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
    },
    innerWidth: 1024,
    innerHeight: 768,
    getSelection() { return null; },
  };
  let rafSeq = 0;
  let docListenersRef = docListeners;
  let winListenersRef = winListeners;
  function emitDoc(type, ev) {
    const a = (docListenersRef.get(type) || []).slice();
    for (const f of a) f(ev || {});
    return a.length;
  }
  function emitWin(type, ev) {
    const a = (winListenersRef.get(type) || []).slice();
    for (const f of a) f(ev || {});
    return a.length;
  }
  try {
    globalThis.document = doc;
    globalThis.window = win;
    globalThis.location = { href: 'http://127.0.0.1/' };
    globalThis.localStorage = storage;
    if (o.confirm !== undefined) globalThis.confirm = o.confirm;
    globalThis.fetch = o.fetch || function () {
      return Promise.resolve(mkRes({ error: 'not found' }, 404));
    };
    globalThis.requestAnimationFrame = o.requestAnimationFrame || function () { return ++rafSeq; };
    globalThis.cancelAnimationFrame = o.cancelAnimationFrame || function () {};
    return await fn({
      dom: { document: doc, window: win, body: body },
      doc: doc, win: win, body: body, storage: storage,
      createdTags: createdTags,
      emitDoc: emitDoc, emitWin: emitWin,
    });
  } finally {
    for (const k of keys) {
      if (saved[k].has) globalThis[k] = saved[k].value;
      else delete globalThis[k];
    }
  }
}

/* 切片 5（K-55）：可控时钟与两种 transport 的假总线
   makeControlledClock：advance 会按到期时间顺序执行到期定时器（含回调里新排且仍落在目标时刻内的）。 */
export function makeControlledClock(startMs = 0) {
  let now = Number(startMs) || 0, seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const k = ++seq;
      timers.set(k, { fn: fn, at: now + (Number(ms) > 0 ? Number(ms) : 0), ms: Number(ms) || 0 });
      return k;
    },
    clearTimeout(k) { timers.delete(k); },
    pending() { return timers.size; },
    delays() { return Array.from(timers.values()).map(t => t.ms); },
    advance(ms) {
      const target = now + Math.max(0, Number(ms) || 0);
      let guard = 0;
      while (guard++ < 10000) {
        let nextKey = null, nextAt = Infinity;
        for (const [k, t] of timers) {
          if (t.at <= target && (t.at < nextAt || (t.at === nextAt && k < nextKey))) {
            nextAt = t.at;
            nextKey = k;
          }
        }
        if (nextKey == null) break;
        const t = timers.get(nextKey);
        timers.delete(nextKey);
        now = t.at;
        t.fn();
      }
      now = target;
      return now;
    },
  };
}

/* 假 BroadcastChannel 总线（对齐浏览器语义：不回投发送者自身；按 JSON 结构化克隆；同名频道互通） */
export function makeFakeBus() {
  const groups = new Map(); // name -> Set<FakeBC>
  const log = [];           // {channelName, from, data}
  let partitioned = false; // true = 所有投递丢弃（模拟进程失联/断网，无 bye）
  class FakeBroadcastChannel {
    constructor(name) {
      this.name = String(name);
      this._onmessage = null;
      this._listeners = [];
      this._closed = false;
      if (!groups.has(this.name)) groups.set(this.name, new Set());
      groups.get(this.name).add(this);
    }
    addEventListener(type, fn) {
      if (type === 'message' && typeof fn === 'function') this._listeners.push(fn);
    }
    removeEventListener(type, fn) {
      if (type !== 'message') return;
      const i = this._listeners.indexOf(fn);
      if (i >= 0) this._listeners.splice(i, 1);
    }
    set onmessage(fn) { this._onmessage = typeof fn === 'function' ? fn : null; }
    get onmessage() { return this._onmessage; }
    postMessage(data) {
      if (this._closed) return;
      const copy = JSON.parse(JSON.stringify(data));
      log.push({ channelName: this.name, from: this, data: copy });
      if (partitioned) return;
      for (const peer of Array.from(groups.get(this.name) || [])) {
        if (peer === this || peer._closed) continue;
        for (const fn of peer._listeners.slice()) fn({ data: JSON.parse(JSON.stringify(copy)) });
        if (peer._onmessage) peer._onmessage({ data: JSON.parse(JSON.stringify(copy)) });
      }
    }
    close() {
      this._closed = true;
      const g = groups.get(this.name);
      if (g) g.delete(this);
    }
  }
  return {
    BroadcastChannel: FakeBroadcastChannel,
    log,
    created() { let n = 0; groups.forEach(g => { n += g.size; }); return n; },
    reset() { log.length = 0; },
    partition() { partitioned = true; },
    unpartition() { partitioned = false; },
  };
}

/* 假 storage 事件总线：多个窗口共享同一份 map；某窗口 setItem/removeItem 时给其它窗口派发 storage 事件。
   即使写入方随即 removeItem，其它窗口收到的 setItem 事件里 newValue 仍在（与写后即删的兜底匹配）。 */
export function makeFakeStorageBus() {
  const store = new Map();
  const windows = [];
  function snapshotDump() { return Object.fromEntries(store.entries()); }
  function makeClient() {
    const listeners = new Map();
    const client = {
      _listeners: listeners,
      localStorage: {
        get length() { return store.size; },
        key(i) { return Array.from(store.keys())[i] ?? null; },
        getItem(k) { return store.has(String(k)) ? store.get(String(k)) : null; },
        setItem(k, v) {
          const key = String(k), oldValue = store.has(key) ? store.get(key) : null;
          store.set(key, String(v));
          for (const other of windows) if (other !== client) other._emit({ key, oldValue, newValue: String(v) });
        },
        removeItem(k) {
          const key = String(k), oldValue = store.has(key) ? store.get(key) : null;
          store.delete(key);
          for (const other of windows) if (other !== client) other._emit({ key, oldValue, newValue: null });
        },
        clear() { store.clear(); },
      },
      addEventListener(type, fn) {
        if (type !== 'storage' || typeof fn !== 'function') return;
        if (!listeners.has('storage')) listeners.set('storage', []);
        listeners.get('storage').push(fn);
      },
      removeEventListener(type, fn) {
        const a = listeners.get(type);
        if (a) { const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1); }
      },
      _emit(ev) { (listeners.get('storage') || []).slice().forEach(fn => fn(ev)); },
    };
    windows.push(client);
    return client;
  }
  return { makeClient, dump: snapshotDump, keys: () => Array.from(store.keys()) };
}
