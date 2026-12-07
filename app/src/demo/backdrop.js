/* ================= 二维油画背景：贴到屏幕上（2026-11-25）==================
   env.js 原先的天穹（渐变球壳）、星点、太阳贴片换成了这里：一张贴在屏幕上的油画。
   画面来自 backdrop-worker.js 在后台线程画的画布（画法和配色在 backdrop-model.js / backdrop-paint.js）。
   - 一个铺满屏幕的三角面片，排在所有东西最前面；着色器按屏幕坐标采样，输出画的原始颜色（不过色调映射，同 demo）。
   - 画没好之前先画渐变天色（中、底两个色由 env.js 每帧递进来），画好了整体淡入。
   - 三张画（昼 / 昏 / 夜）按 env.js 缓动出来的权重混合；哪张还没画好，它的权重就按 0 算。
   - 跟着视角动（backdrop-model.followOf）：绕着岛转镜头时画往拖动的反方向挪一点点，平移时跟着走一点点；只看现在的视角，不累加、不回弹；总幅度有单测守着，不会露边。
    - 画布纹理和暗角只盖在画上（岛、树、果是之后画上去的，不受影响）；夜里的星在画好的星上叠一层明灭。
    Worker 起不来（老浏览器、策略拦截、加载失败）就退回主线程画，按一半尺寸画（画面略软）：一张百来毫秒，只卡启动那一下。 */
import THREE from '../three.js';
import { scene, renderer, camera } from '../scene.js';
import { sph, tgt, homePose } from '../camera.js';
import { PAINT_SEED, PERIODS, planPainting, paintingSize, followOf, paintK, paintAspect, islandShift, blendWeights, twinkleStars, lightOf } from './backdrop-model.js';
import { paintBackdrop } from './backdrop-paint.js';
import { planInk, paintInk } from './backdrop-ink.js';

const STAR_N = 8;

/* ---------- 背景风格（2026-11-26）----------
   油画界（A）沿用原管线；水墨留白（C）换成单色纸底 + 墨晕，同一套 Worker / 三张画 / 交叉淡入。
   切换时先把整张画淡到渐变色，等三张新画都好了再淡回来，避免中途硬切。 */
/* 启动风格：默认油画；带 ?bg=ink 直接起水墨（便于分享 / 截图验证，按钮仍可随时切换） */
let style = (typeof location !== 'undefined' && new URLSearchParams(location.search).get('bg') === 'ink') ? 'ink' : 'oil';
let styleFade = 1, styleFadeTarget = 1, styleFadeAt = 0;
const makeCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const TEX_UNIFORM = { day: 'tDay', dusk: 'tDusk', night: 'tNight' };

const VERT = 'void main(){ gl_Position = vec4(position.xy, 1.0, 1.0); }';
/* 面片的顶点直接给裁剪坐标，和相机无关；片元里按屏幕坐标算落在画的哪儿（公式同 backdrop-model.coverUv）。 */
const FRAG = `
uniform sampler2D tDay; uniform sampler2D tDusk; uniform sampler2D tNight;
uniform vec3 uHas;            /* 三张画在不在 */
uniform vec3 uW;              /* 三张画的权重（已归一；一张都没有时全是 0） */
uniform float uPaint;         /* 画整体淡入 0 → 1 */
uniform vec3 uMid; uniform vec3 uBot;   /* 渐变天色：画没好之前的底 */
uniform vec2 uRes;            /* 画布的像素尺寸 */
uniform vec2 uK;              /* 屏幕的一个画幅对应画上的多大（x、y） */
uniform vec2 uPar;            /* 视差 */
uniform float uTime; uniform float uNightW; uniform float uWeave; uniform float uVignette;
uniform float uInk;           /* 水墨风格：收掉织纹、暗角与星点 */
uniform float uStyleFade;     /* 风格切换的淡入淡出 */
uniform vec4 uStars[${STAR_N}];   /* 画上的位置 u、v，半径（画面高的比例），相位 */
void main(){
  vec2 s = vec2(gl_FragCoord.x / uRes.x, 1.0 - gl_FragCoord.y / uRes.y);   /* 屏幕坐标，y 向下 */
  vec2 uv = (s - 0.5) * uK + 0.5 + uPar;
  /* 渐变天色：默认机位是俯视，看到的天穹本来就在地平线以下，所以从偏中的色过渡到底色 */
  vec3 col = mix(uMid, uBot, 0.41 + 0.53 * s.y);
  float hasAny = uHas.x + uHas.y + uHas.z;
  if (hasAny > 0.5) {
    vec3 paint = texture2D(tDay, uv).rgb * uW.x + texture2D(tDusk, uv).rgb * uW.y + texture2D(tNight, uv).rgb * uW.z;
    float k = uPaint * uStyleFade * step(0.001, uW.x + uW.y + uW.z);
    col = mix(col, paint, k);
    if (k > 0.001) {
      /* 画布织纹：每 3 个像素一道，横竖各一层。线脊往白里提、线沟往暗里压；提亮只落在亮处，夜里的深色不浮起来 */
      float wx = 0.5 + 0.5 * cos(gl_FragCoord.x * 2.0944);
      float wy = 0.5 + 0.5 * cos(gl_FragCoord.y * 2.0944);
      float threads = smoothstep(0.55, 0.95, wx) * 0.5 + smoothstep(0.55, 0.95, wy) * 0.35;
      float grooves = smoothstep(0.72, 0.98, 1.0 - wx) * 0.5 + smoothstep(0.72, 0.98, 1.0 - wy) * 0.35;
      float lum = dot(col, vec3(0.299, 0.587, 0.114));
      float inkCut = 1.0 - uInk * 0.72;    /* 水墨是纸，不该有画布的经纬 */
      col += (1.0 - col) * threads * 0.06 * uWeave * k * inkCut * smoothstep(0.03, 0.30, lum);
      col *= 1.0 - grooves * 0.045 * uWeave * k * inkCut;
      /* 暗角：四角压暗（椭圆心在画面 44% 高处，同 demo） */
      vec2 vq = (s - vec2(0.5, 0.44)) / vec2(0.5, 0.56);
      float vig = smoothstep(0.4, 1.0, length(vq) / 1.4142);
      col = mix(col, vec3(0.012, 0.031, 0.07), vig * uVignette * k * (1.0 - uInk * 0.62));
      /* 星星明灭：在画好的星上叠一层 */
      if (uNightW > 0.01) {
        for (int i = 0; i < ${STAR_N}; i++) {
          vec4 st = uStars[i];
          vec2 sp = (st.xy - 0.5 - uPar) / uK + 0.5;
          float r = st.z * 2.0 / uK.y;
          float d = length((s - sp) * vec2(uRes.x / uRes.y, 1.0));
          float g = smoothstep(r, 0.0, d);
          float tw = 0.55 + 0.45 * sin(uTime * (1.5 + fract(st.w) * 2.0) + st.w * 7.0);
          col += vec3(1.0, 0.93, 0.72) * g * g * tw * uNightW * k * 0.16 * (1.0 - uInk);
        }
      }
    }
  }
  gl_FragColor = vec4(col, 1.0);
}`;

const slots = { day: {}, dusk: {}, night: {} };
PERIODS.forEach(p => Object.assign(slots[p], { tex: null, style: null, ready: false, pending: false, ms: 0, uploadMs: 0, reqMs: 0, doneMs: 0 }));
let worker = null, workerFailed = false, seq = 0, workerWatch = 0;
/* 借这个后台线程干的别的活（二维云团的自画像，demo/clouds.js）：jobId → 回音交给谁 */
const jobs = new Map();
let size = { W: 0, H: 0 }, resizeAt = 0;
let paintMix = 0;
const T0 = performance.now(), timing = { firstReadyMs: 0, allReadyMs: 0 };   /* 背景模块开始跑的那一刻算 0 */
const par = { x: 0, y: 0, zoom: 0 };
let weaveOp = -1;                  /* 画布织纹当前的不透明度（按天色微调，变化够大才写一次 DOM） */
let lightEl = null, lightOp = -1;  /* 顺光罩层（#lightOverlay）和它当前的不透明度 */
let lightAt = null;                /* 罩层上次写进去的日 / 月位置和两团光的颜色（变了才写 DOM） */
/* 画跟着视角挪（2026-11-27 再修订）：拖动岛是绕着岛转镜头，画往拖动的反方向挪一点点；平移时跟着走一点点。
 * 只看镜头离全景机位（camera.homePose）差了多少——转了多少、目标挪了多少。不累加、不回弹。
 * 这里每帧量一次，二维云团也用这一份（backdropCam），两层才挪得齐。 */
const cam = { par: { x: 0, y: 0, zoom: 0 }, island: { x: 0, y: 0 }, home: { r: 1900, t: 0, p: 0.85, ok: false }, r: 1900 };
const _tgt = [0, 0, 0], _homeTgt = [0, 0, 0];
function followCamera() {
  const el = renderer.domElement, aspect = el.width / Math.max(1, el.height), ok = homePose.ok;
  /* 全景机位还没记下来（启动的头几帧）就以镜头现在的位置为准：这时什么都还没挪 */
  _tgt[0] = tgt.x; _tgt[1] = tgt.y; _tgt[2] = tgt.z;
  _homeTgt[0] = ok ? homePose.tgt.x : tgt.x; _homeTgt[1] = ok ? homePose.tgt.y : tgt.y; _homeTgt[2] = ok ? homePose.tgt.z : tgt.z;
  cam.home.r = ok ? homePose.r : sph.r; cam.home.t = ok ? homePose.t : sph.t; cam.home.p = ok ? homePose.p : sph.p; cam.home.ok = ok; cam.r = sph.r;
  const island = islandShift(_tgt, _homeTgt, sph.t, sph.p, sph.r, camera.fov * Math.PI / 180, aspect);
  cam.island.x = island.x * aspect; cam.island.y = island.y;          /* 折成屏幕高的比例 */
  return followOf({ t: sph.t, p: sph.p, r: sph.r, pan: island }, cam.home);
}
const uniforms = {
  tDay: { value: null }, tDusk: { value: null }, tNight: { value: null },
  uHas: { value: new THREE.Vector3(0, 0, 0) }, uW: { value: new THREE.Vector3(0, 0, 0) }, uPaint: { value: 0 },
  uMid: { value: new THREE.Color() }, uBot: { value: new THREE.Color() },
  uRes: { value: new THREE.Vector2(1, 1) }, uK: { value: new THREE.Vector2(1, 1) }, uPar: { value: new THREE.Vector2() },
  uTime: { value: 0 }, uNightW: { value: 0 }, uWeave: { value: 1 }, uVignette: { value: 0.34 },
  uInk: { value: style === 'ink' ? 1 : 0 }, uStyleFade: { value: 1 },
  uStars: { value: twinkleStars().map(s => new THREE.Vector4(s.x, s.y, s.rad, s.ph)) }
};
const geo = new THREE.BufferGeometry();
geo.setAttribute('position', new THREE.Float32BufferAttribute([-1, -1, 0, 3, -1, 0, -1, 3, 0], 3));
const mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({
  uniforms, vertexShader: VERT, fragmentShader: FRAG, depthTest: false, depthWrite: false, side: THREE.DoubleSide
}));
mesh.frustumCulled = false;
mesh.renderOrder = -1000;                    /* 不透明物体按 renderOrder 排，这个排在所有东西前面 */
mesh.name = 'lxpBackdrop';
scene.add(mesh);

/* 画 → 贴图。来源有两种：后台线程交回的 ImageBitmap、主线程退路上画的普通 canvas。
 * ImageBitmap 先画到一张普通 canvas 上再交给 CanvasTexture：和岛上其它贴图走同一条路，不赌 ImageBitmap 的翻转规则。 */
function toTexture(src) {
  let c = src;
  if (typeof src.close === 'function') {
    c = makeCanvas(src.width, src.height);
    c.getContext('2d').drawImage(src, 0, 0);
    src.close();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = false;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.flipY = false;                        /* 不翻转：贴图的 v=0 就是画布的上沿，着色器里按「v 向下」采样 */
  return tex;
}

function deliver(period, src, st) {
  const s = slots[period];
  /* 风格已经又换了一次：这张是旧风格的，丢掉并改排当前风格 */
  if (st !== style) {
    s.pending = false;
    if (src && typeof src.close === 'function') { try { src.close(); } catch (e) {} }
    request(period, true);
    return;
  }
  if (s.tex) s.tex.dispose();
  const t1 = performance.now();
  s.tex = toTexture(src);
  s.style = st;
  s.ready = true;
  s.pending = false;
  s.uploadMs = Math.round(performance.now() - t1);
  s.doneMs = Math.round(performance.now() - T0);
  if (!timing.firstReadyMs) timing.firstReadyMs = s.doneMs;
  if (PERIODS.every(p => slots[p].ready)) timing.allReadyMs = Math.max(timing.allReadyMs, s.doneMs);
  uniforms[TEX_UNIFORM[period]].value = s.tex;
  uniforms.uHas.value.set(slots.day.ready ? 1 : 0, slots.dusk.ready ? 1 : 0, slots.night.ready ? 1 : 0);
}

/* 排一张画。force = 尺寸变了，画好的也要重画 */
function request(period, force) {
  const s = slots[period];
  if (!force && (s.pending || s.ready)) return;
  s.pending = true;
  s.reqMs = Math.round(performance.now() - T0);
  const st = style;
  if (worker && !workerFailed) {
    worker.postMessage({ id: ++seq, period, W: size.W, H: size.H, style: st });
    /* 后台线程可能「能建起来、却一直不回话」（旧内核 / 策略拦下 module worker 时连 error 都不抛）。
       排了队 6 秒一张都没回来，就当它起不来，转主线程画，免得背景一直停在渐变色上。 */
    if (!workerWatch) workerWatch = setTimeout(() => {
      workerWatch = 0;
      if (worker && !workerFailed && PERIODS.some(p => slots[p].pending && !slots[p].ready)) {
        console.warn('油画背景的后台线程没有回音，改在主线程上画');
        failWorker();
      }
    }, 6000);
    return;
  }
  /* 退回主线程：排在下一个宏任务里，先让第一帧画出来。新画法笔触多，主线程上按一半尺寸画（笔触数跟着面积缩到四分之一），贴上去略软一点 */
  setTimeout(() => {
    if (!s.pending) return;
    const w = Math.max(1, size.W >> 1), h = Math.max(1, size.H >> 1);
    const canvas = makeCanvas(w, h);
    const t0 = performance.now();
    if (st === 'ink') paintInk(canvas, planInk(period, PAINT_SEED, w, h), makeCanvas);
    else paintBackdrop(canvas, planPainting(period, PAINT_SEED, w, h), makeCanvas);
    s.ms = Math.round(performance.now() - t0);
    deliver(period, canvas, st);
  }, 0);
}

function failWorker() {
  workerFailed = true;
  if (workerWatch) { clearTimeout(workerWatch); workerWatch = 0; }
  if (worker) { try { worker.terminate(); } catch (e) {} worker = null; }
  /* 已经排给后台线程的那几张改在主线程上画 */
  PERIODS.forEach(p => { if (slots[p].pending && !slots[p].ready) { slots[p].pending = false; request(p, true); } });
  /* 借线程的活也得有回音：告诉排它的人线程没了，好改在主线程上做 */
  if (jobs.size) { const waiting = Array.from(jobs.values()); jobs.clear(); waiting.forEach(fn => fn({ error: 'worker-down' })); }
}

/* 别的模块借这个后台线程干活（二维云团的自画像，demo/clouds.js）。msg 里带上 kind 和它要的参数；
 * 回音（线程交回的数据，或者线程已经没了时的 { error }）交给 onDone——排了就一定有回音，不会挂着。 */
export function postBackdropJob(msg, onDone) {
  const jobId = 'j' + (++seq);
  if (!worker || workerFailed) { onDone({ jobId, error: 'worker-down' }); return; }
  jobs.set(jobId, onDone);
  worker.postMessage(Object.assign({}, msg, { jobId }));
}

function startWorker() {
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') { workerFailed = true; return; }
  try {
    worker = new Worker(new URL('./backdrop-worker.js', import.meta.url), { type: 'module' });
  } catch (e) {
    workerFailed = true;
    return;
  }
  worker.addEventListener('error', e => {
    console.warn('油画背景的后台线程起不来，改在主线程上画：' + (e.message || ''));
    failWorker();
  });
  worker.addEventListener('message', e => {
    if (workerWatch) { clearTimeout(workerWatch); workerWatch = 0; }   /* 有回音了，就不当它是死的 */
    const d = e.data || {}, s = slots[d.period];
    const job = d.jobId && jobs.get(d.jobId);                           /* 借线程的活：回音交给排它的人 */
    if (job) { jobs.delete(d.jobId); job(d); return; }
    if (!s) return;
    if (d.W !== size.W) return;                      /* 尺寸已经变了：这张是旧的，不要了 */
    if (d.error || !d.bitmap) {
      console.warn('油画背景在后台线程里没画出来，改在主线程上画：' + (d.error || '没有收到画布'));
      failWorker();
      return;
    }
    s.ms = d.ms || 0;
    deliver(d.period, d.bitmap, d.style === 'ink' ? 'ink' : 'oil');
  });
}

/* 按尺寸把三张画排上队。先画当前时段的那张（画面上最先要它），另外两张排后面；这里的钟点只决定排队顺序。 */
function scheduleSize(W, H) {
  size = { W, H };
  const h = new Date().getHours() + new Date().getMinutes() / 60;
  const cur = h >= 6 && h < 17 ? 'day' : h >= 17 && h < 19.5 ? 'dusk' : 'night';
  const order = cur === 'day' ? ['day', 'dusk', 'night'] : cur === 'dusk' ? ['dusk', 'night', 'day'] : ['night', 'day', 'dusk'];
  order.forEach(p => request(p, true));
}

startWorker();
{
  const el = renderer.domElement, sz = paintingSize(el.width, el.height);
  scheduleSize(sz.W, sz.H);
}

/* ---------- 背景风格切换：油画界（A）/ 水墨留白（C） ---------- */
function updateStyleButton() {
  const btn = document.getElementById('bgToggle');
  if (!btn) return;
  btn.textContent = '背景 · ' + (style === 'ink' ? '水墨' : '油画');
  btn.title = style === 'ink' ? '背景风格：水墨留白（点击切回油画）' : '背景风格：油画界（点击切到水墨）';
  btn.classList.toggle('ink', style === 'ink');
}
export function setBackdropStyle(next) {
  next = next === 'ink' ? 'ink' : 'oil';
  if (next === style) return;
  style = next;
  styleFadeTarget = 0;
  styleFadeAt = performance.now() + 2600;
  updateStyleButton();
  PERIODS.forEach(p => request(p, true));
}
{
  const btn = document.getElementById('bgToggle');
  if (btn) {
    btn.onclick = function () { setBackdropStyle(style === 'ink' ? 'oil' : 'ink'); };
    updateStyleButton();
  }
}

/* ---------- env.js 每帧调用 ---------- */

/* w 是 env.js 缓动中的预设：三张画的份额在 wDay / wDusk / wNight 三个数值键里 */
export function setBackdropWeights(w) {
  const b = blendWeights({ day: w.wDay, dusk: w.wDusk, night: w.wNight }, { day: slots.day.ready, dusk: slots.dusk.ready, night: slots.night.ready });
  if (b) uniforms.uW.value.set(b.day, b.dusk, b.night);
  else uniforms.uW.value.set(0, 0, 0);
}

export function setBackdropGradient(mid, bot) {
  uniforms.uMid.value.copy(mid);
  uniforms.uBot.value.copy(bot);
}

export function stepBackdrop(dt) {
  const el = renderer.domElement;
  uniforms.uRes.value.set(el.width, el.height);
  uniforms.uTime.value += dt;
  /* 风格切换：先淡到渐变，等三张新画都好了再淡回来；超过 2.6s 兜底放行，免得卡在渐变上 */
  if (styleFadeTarget === 0 && (PERIODS.every(p => slots[p].ready && slots[p].style === style) ||
      (styleFadeAt && performance.now() > styleFadeAt))) {
    styleFadeTarget = 1;
    styleFadeAt = 0;
  }
  styleFade += (styleFadeTarget - styleFade) * (1 - Math.exp(-dt * 7));
  uniforms.uStyleFade.value = styleFade;
  uniforms.uInk.value = style === 'ink' ? 1 : 0;
  /* 画跟着镜头挪：缓着挪。位置跟得紧一些（拖起来才跟手），放大缓一些 */
  const target = followCamera();
  const k = 1 - Math.exp(-dt * 12);
  par.x += (target.x - par.x) * k;
  par.y += (target.y - par.y) * k;
  par.zoom += (target.zoom - par.zoom) * (1 - Math.exp(-dt * 6));
  uniforms.uPar.value.set(par.x, par.y);
  /* 屏幕一个画幅对应画上的多大（同 backdrop-model.coverUv） */
  const vw = el.width, vh = Math.max(1, el.height), PK = paintK(vw / vh, par.zoom, paintAspect(vw, vh));
  uniforms.uK.value.set(PK.x, PK.y);
  /* 画淡入 */
  const has = uniforms.uHas.value;
  paintMix += ((has.x + has.y + has.z > 0 ? 1 : 0) - paintMix) * (1 - Math.exp(-dt * 3.5));
  uniforms.uPaint.value = paintMix;
  uniforms.uNightW.value = uniforms.uW.value.z;
  const wv = uniforms.uW.value;
  /* 画布织纹跟着天色走：白天亮、叠得轻，夜里暗、织纹容易显脏，再收一点。差值过 0.02 才写 DOM */
  const weaveTarget = (0.34 + 0.02 * wv.y + 0.04 * wv.z) * (style === 'ink' ? 0.4 : 0.18);
  if (Math.abs(weaveTarget - weaveOp) > 0.02) {
    weaveOp = weaveTarget;
    const ov = document.getElementById('weaveOverlay');
    if (ov) ov.style.opacity = weaveOp.toFixed(2);
  }
  /* 顺光罩层：日 / 月在画上的位置（按三张画的权重混合）用 coverUv 的反算挪到屏幕上，背光的那团过岛心对称过去。
     位置挪了屏幕的 0.4% 以上、或者颜色变了才写 DOM；浓淡跟着画淡入，水墨是留白的纸，收一半 */
  const L = lightOf({ day: wv.x, dusk: wv.y, night: wv.z });
  const lightTarget = L ? 0.46 * L.k * paintMix * styleFade * (style === 'ink' ? 0.5 : 1) : 0;
  const K = uniforms.uK.value;
  if (L && (!lightAt || Math.abs(L.u - lightAt.u) * 100 / K.x > 0.4 || Math.abs(L.v - lightAt.v) * 100 / K.y > 0.4 ||
      L.warm[0] !== lightAt.warm[0] || L.warm[1] !== lightAt.warm[1] || L.warm[2] !== lightAt.warm[2] ||
      L.cool[0] !== lightAt.cool[0] || L.cool[1] !== lightAt.cool[1] || L.cool[2] !== lightAt.cool[2])) {
    lightAt = L;
    if (!lightEl) lightEl = document.getElementById('lightOverlay');
    if (lightEl) {
      const onScreen = (u, v) => [((u - 0.5 - par.x) / K.x + 0.5) * 100, ((v - 0.5 - par.y) / K.y + 0.5) * 100];
      const a = onScreen(L.u, L.v), b = onScreen(L.su, L.sv), st = lightEl.style;
      st.setProperty('--lx-lx', a[0].toFixed(1) + '%'); st.setProperty('--lx-ly', a[1].toFixed(1) + '%');
      st.setProperty('--lx-sx', b[0].toFixed(1) + '%'); st.setProperty('--lx-sy', b[1].toFixed(1) + '%');
      st.setProperty('--lx-warm', L.warm.join(' ')); st.setProperty('--lx-cool', L.cool.join(' '));
    }
  }
  if (Math.abs(lightTarget - lightOp) > 0.02) {
    lightOp = lightTarget;
    if (!lightEl) lightEl = document.getElementById('lightOverlay');
    if (lightEl) lightEl.style.opacity = lightOp.toFixed(2);
  }
  /* 窗口大小变了：需要的尺寸超出画，或画大了 1.5 倍以上，停手 0.8 秒后按新尺寸重画（画好一张换一张） */
  const need = paintingSize(vw, vh);
  if (!resizeAt && (need.W > size.W || need.W * 1.5 <= size.W)) resizeAt = performance.now() + 800;
  if (resizeAt && performance.now() >= resizeAt) {
    resizeAt = 0;
    if (need.W !== size.W) scheduleSize(need.W, need.H);
  }
}

/* 现在是哪种背景（'oil' / 'ink'）。env.js 拿它定雾色：水墨时雾往纸色里靠，远处的云才淡进纸里、留白留得住 */
export function backdropStyle() {
  return style;
}

/* 镜头离全景机位差了多少，换算成画和云要用的几个数（每帧更新，已经缓动过）：
 *  par 是画上的偏移 x、y 和缩小 zoom；island 是平移时岛在屏幕上挪了多少（屏幕高的比例）；home.r、r 是全景机位上和现在镜头到岛的距离。
 * 二维云团拿它算自己该挪到哪儿（clouds-model.cloudRect），两层才挪得齐 */
export function backdropCam() {
  cam.par.x = par.x; cam.par.y = par.y; cam.par.zoom = par.zoom;
  return cam;
}

/* 画此刻显示了几成（画的淡入 × 风格切换的淡出淡入）。跟着画走的图层拿它定自己的浓淡 */
export function backdropFade() {
  return paintMix * styleFade;
}

/* 给 __demo.world() 读的状态：回归脚本靠它确认后台线程在跑、三张画都好了 */
export function backdropDebug() {
  return {
    worker: !!worker && !workerFailed,
    size: size.W + 'x' + size.H,
    ready: { day: slots.day.ready, dusk: slots.dusk.ready, night: slots.night.ready },
    pending: { day: slots.day.pending, dusk: slots.dusk.pending, night: slots.night.pending },
    ms: { day: slots.day.ms, dusk: slots.dusk.ms, night: slots.night.ms },
    paintMix: +paintMix.toFixed(2),
    style, styleFade: +styleFade.toFixed(2), light: +lightOp.toFixed(2),
    follow: { x: +par.x.toFixed(4), y: +par.y.toFixed(4), zoom: +par.zoom.toFixed(4), island: [+cam.island.x.toFixed(3), +cam.island.y.toFixed(3)], home: cam.home.ok },   /* 画跟着视角挪了多少、平移时岛在屏幕上挪了多少 */
    timing: { firstReadyMs: timing.firstReadyMs, allReadyMs: timing.allReadyMs, reqMs: PERIODS.map(p => slots[p].reqMs), doneMs: PERIODS.map(p => slots[p].doneMs), uploadMs: PERIODS.map(p => slots[p].uploadMs) },
    weights: { day: +uniforms.uW.value.x.toFixed(2), dusk: +uniforms.uW.value.y.toFixed(2), night: +uniforms.uW.value.z.toFixed(2) }
  };
}
