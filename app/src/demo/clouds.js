/* ================= 二维云团：贴到屏幕上（2026-11-27）==================
   世界页的云：一团团二维的云（摆位、视差、长相计划在 clouds-model.js，画法在 clouds-paint.js——
   就是背景画里云海的画法，两边调同一段代码），画在 WebGL 里：每团是一块贴在屏幕上的面片，顶点直接给裁剪坐标，和相机无关。
   - 两层：岛后面的（测深度、放在最远处，被岛的深度挡住）排在其余透明物之前画；岛前面的（不测深度）排在最后画。
   - 染色在片元着色器里做：贴图只有每一笔的「明暗」「档位」和形状（透明度）。档位对应云海的四档云色（受光的顶 → 云底的影），
     乘上明暗、往底子里调一成多、再压一层大气罩——和画里的云海是同一套颜色关系。按时段的权重混合，换时段时和画一起交叉淡入；
     水墨时换成淡墨。
   - 跟着视角动：env.js 每帧调 stepClouds。拖动岛是绕着岛转镜头——岛后面的云和画同一个方向、少挪，岛前面的云反方向挪；
     平移时跟着岛走（近的挪得多）；拉近时按远近放大、滑出画面、淡出。只由现在的视角定（clouds-model.cloudRect）。
   - 画在 backdrop.js 那个后台线程里画（postBackdropJob）；线程起不来就在主线程上按一半尺寸画。 */
import THREE from '../three.js';
import { scene, renderer } from '../scene.js';
import { postBackdropJob, backdropStyle, backdropFade, backdropCam } from './backdrop.js';
import { CLOUDS, cloudRect, cloudTint, cloudInkTint, cloudHaze, planCloud } from './clouds-model.js';
import { paintCloud } from './clouds-paint.js';

const VERT = `
uniform vec4 uRect;          /* 这团云的画在裁剪坐标里的四个角：x0、y0（下沿）、x1、y1（上沿） */
uniform float uZ;            /* 深度：岛后面的云放在最远处，好被岛挡住 */
varying vec2 vUv;
void main(){
  vec2 p = mix(uRect.xy, uRect.zw, position.xy * 0.5 + 0.5);
  gl_Position = vec4(p, uZ, 1.0);
  vUv = uv;
}`;

const FRAG = `
uniform sampler2D uMap;
uniform vec3 uT0; uniform vec3 uT1; uniform vec3 uT2; uniform vec3 uT3;   /* 四档云色：受光的顶 → 云底的影 */
uniform vec3 uBase; uniform vec3 uHaze;                                      /* 云块的底子、大气罩 */
uniform float uHazeA;
uniform float uMix;        /* 云色往底子里调多少（画里云海的 t）：越远越往底子里靠 */
uniform float uOpacity;
varying vec2 vUv;
void main(){
  vec4 t = texture2D(uMap, vUv);
  float a = t.a * uOpacity;
  if (a < 0.004) discard;
  vec3 e = t.rgb / max(t.a, 0.002);                     /* 贴图是预乘的：除回来才是编码时的值 */
  float tone = 0.5 + e.r * 0.7;                          /* 红：这一笔的明暗 */
  float tier = e.g * 3.0;                                /* 绿：档位 0–3（笔和笔的边上会是两档之间） */
  vec3 c = tier < 1.0 ? mix(uT0, uT1, tier) : tier < 2.0 ? mix(uT1, uT2, tier - 1.0) : mix(uT2, uT3, clamp(tier - 2.0, 0.0, 1.0));
  vec3 col = mix(mix(uBase, c, uMix) * tone, uHaze, uHazeA);
  gl_FragColor = vec4(col * a, a);                       /* 预乘输出，混合时源因子取 1 */
}`;

const FAR_Z = 0.99995;
const makeCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
/* 画多大（2026-12-04）：原先按「云的大小档」固定 1024×512 / 512×256——竖屏 1152×2048、DPR2 下
   大云在屏幕上高 2376px，512 高的贴图被放大 4.6 倍（云糊成一片）。改成按「这团云在屏幕上的设备像素高」选档：
   >1600 用 2048×1024，其余保持原来的档（宽屏 720/1080/1440p 的取值不变）。都是 2 的整数次幂，能生成逐级缩小的贴图 */
const texSize = g => {
  const dp = (typeof innerHeight === 'number' ? innerHeight : 900) * Math.min((typeof devicePixelRatio === 'number' ? devicePixelRatio : 1), 2);
  if (g.size * dp > 1600) return [2048, 1024];
  return g.size >= 0.44 ? [1024, 512] : [512, 256];
};

/* 画 → 贴图。后台线程交回的 ImageBitmap 先画到一张普通 canvas 上再交给 CanvasTexture（同 backdrop.js 的做法）。
   premultiplyAlpha：canvas 里存的本来就是预乘的，照原样上传——远处缩小的时候边缘才不发黑 */
function toTexture(src) {
  let c = src;
  if (typeof src.close === 'function') {
    c = makeCanvas(src.width, src.height);
    c.getContext('2d').drawImage(src, 0, 0);
    src.close();
  }
  const tex = new THREE.CanvasTexture(c);
  tex.premultiplyAlpha = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = Math.min(4, renderer.capabilities.getMaxAnisotropy());
  return tex;
}

const geo = new THREE.PlaneGeometry(2, 2);
/* 画的次序：同一层里从远的到近的（远的先画，近的压在上面）。原先每层一个次序号，层里谁压谁看建网格的先后 */
const drawRank = front => CLOUDS.filter(g => g.front === front).sort((a, b) => b.reach - a.reach).map(g => g.id);
const items = CLOUDS.map(g => {
  const uni = {
    uRect: { value: new THREE.Vector4(2, 2, 3, 3) }, uZ: { value: g.front ? 0 : FAR_Z }, uMap: { value: null },
    uT0: { value: new THREE.Vector3() }, uT1: { value: new THREE.Vector3() }, uT2: { value: new THREE.Vector3() }, uT3: { value: new THREE.Vector3() },
    uBase: { value: new THREE.Vector3() }, uHaze: { value: new THREE.Vector3() },
    uHazeA: { value: cloudHaze(g) },                  /* 画里的云海压着约三成雾；贴着下缘的近一些，少压一点；比岛还远的越远压得越重 */
    uMix: { value: Math.max(0.6, 0.78 + 0.2 * g.depth) },   /* 远的往底子里靠得多，近的用足云色 */
    uOpacity: { value: 0 }
  };
  const mesh = new THREE.Mesh(geo, new THREE.ShaderMaterial({
    uniforms: uni, vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite: false, depthTest: !g.front,
    blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    side: THREE.DoubleSide
  }));
  mesh.frustumCulled = false;
  mesh.renderOrder = g.front ? 998 - drawRank(true).indexOf(g.id) : -900 - drawRank(false).indexOf(g.id);   /* 前面的排最后（选中光环 999 之下）；后面的排在其余透明物之前 */
  mesh.name = 'lxpCloud2d';
  mesh.visible = false;                           /* 贴图没好之前不画 */
  scene.add(mesh);
  return { g, mesh, uni, tex: null, fade: 0, ms: 0 };
});

let time = 0;
function paintItem(item, mainThread) {
  const [W, H] = texSize(item.g), w = mainThread ? W >> 1 : W, h = mainThread ? H >> 1 : H;
  const finish = src => { item.tex = toTexture(src); item.uni.uMap.value = item.tex; item.mesh.visible = true; };
  if (mainThread) {
    setTimeout(() => {
      const c = makeCanvas(w, h), t0 = performance.now();
      paintCloud(c, planCloud(item.g.seed, w, h, item.g.flat));
      item.ms = Math.round(performance.now() - t0);
      finish(c);
    }, 0);
    return;
  }
  postBackdropJob({ kind: 'cloud', seed: item.g.seed, W: w, H: h, flat: item.g.flat }, d => {
    if (d.error || !d.bitmap) { paintItem(item, true); return; }
    item.ms = d.ms || 0;
    finish(d.bitmap);
  });
}
items.forEach(item => paintItem(item, false));

/* ---------- env.js 每帧调用 ---------- */

let weights = null;
let inkK = 0, tintAt = null, oilTint = null, inkTint = null;
const tiersV = [0, 1, 2, 3].map(() => new THREE.Vector3()), baseV = new THREE.Vector3(), hazeV = new THREE.Vector3();

/* w 是 env.js 缓动中的预设：三张画的份额在 wDay / wDusk / wNight 三个数值键里 */
export function setCloudWeights(w) {
  weights = { day: w.wDay, dusk: w.wDusk, night: w.wNight };
}

export function stepClouds(dt) {
  time += dt;
  const el = renderer.domElement, aspect = el.width / Math.max(1, el.height);
  const cam = backdropCam(), k = 1 - Math.exp(-dt * 6);   /* 镜头离全景机位差了多少（backdrop.js 每帧量的）：云按各自离岛的远近跟着挪 */
  inkK += ((backdropStyle() === 'ink' ? 1 : 0) - inkK) * k;
  const show = backdropFade();                    /* 画淡入、风格切换的淡出淡入，云跟着走 */
  if (weights && (!tintAt || Math.abs(tintAt.day - weights.day) + Math.abs(tintAt.dusk - weights.dusk) + Math.abs(tintAt.night - weights.night) > 0.004)) {
    tintAt = { day: weights.day, dusk: weights.dusk, night: weights.night };
    oilTint = cloudTint(weights); inkTint = cloudInkTint(weights);
  }
  /* 颜色：四档云色、底子、大气罩，从油画的颜色过渡到水墨的颜色 */
  if (oilTint && inkTint) {
    const lerp3 = (out, p, q, i) => out.set((p[i][0] + (q[i][0] - p[i][0]) * inkK) / 255, (p[i][1] + (q[i][1] - p[i][1]) * inkK) / 255, (p[i][2] + (q[i][2] - p[i][2]) * inkK) / 255);
    for (let q = 0; q < 4; q++) lerp3(tiersV[q], oilTint.tiers, inkTint.tiers, q);
    lerp3(baseV, [oilTint.base], [inkTint.base], 0);
    lerp3(hazeV, [oilTint.haze], [inkTint.haze], 0);
  }
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (!it.tex) continue;
    it.fade += (1 - it.fade) * (1 - Math.exp(-dt * 2.5));
    const r = cloudRect(it.g, cam, time, aspect), u = it.uni;
    it.last = r;
    u.uRect.value.set((r.cx - r.w / 2) / aspect * 2 - 1, 1 - (r.cy + r.h / 2) * 2, (r.cx + r.w / 2) / aspect * 2 - 1, 1 - (r.cy - r.h / 2) * 2);
    /* 水墨是留白的纸，云要淡：白天 / 黄昏淡四成多，夜里淡六成多（深色的纸上浅墨更扎眼） */
    u.uOpacity.value = oilTint ? r.opacity * it.fade * show * (1 - inkK * (0.58 + 0.18 * (weights ? weights.night : 0))) : 0;
    if (oilTint) {
      u.uT0.value.copy(tiersV[0]); u.uT1.value.copy(tiersV[1]); u.uT2.value.copy(tiersV[2]); u.uT3.value.copy(tiersV[3]);
      u.uBase.value.copy(baseV); u.uHaze.value.copy(hazeV);
    }
  }
}

/* 给 __demo.world() 读的状态：几团画好了、各用了多久 */
export function cloudsDebug() {
  return {
    total: items.length, ready: items.filter(i => i.tex).length, ms: items.map(i => i.ms),
    depth: items.map(i => i.g.depth), opacity: items.map(i => +i.uni.uOpacity.value.toFixed(2)),
    rect: items.map(i => i.last ? [+i.last.cx.toFixed(4), +i.last.cy.toFixed(4), +i.last.h.toFixed(4)] : null)   /* 各团此刻在屏幕上的位置（屏幕高的比例） */
  };
}
