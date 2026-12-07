/* ================= 二维油画背景：纯计算（2026-11-25）==================
   世界页和今日页的背景是一张贴在屏幕上的油画，概念来自 app/src/demo/island-painting.html（「从画里浮出的岛」）。
   这里只算数，不碰 canvas / DOM / three，Worker 和单测里都能直接跑：
   - 三个时段的调色板（配色沿用 demo；白天、黄昏是同一套笔触换天色和日月）
    - 笔触顺着走的流场 fieldVec
   - 一张画的「作画计划」planPainting：所有随机数都在这里取完，落笔那一边不再掷骰子。
     同一种子、同一尺寸，计划每次都一样——Worker 里画的、单测里查的、截图回归比的是同一张画。
   - 画该画多大 paintingSize、屏幕上的点落在画的哪儿 coverUv、镜头怎么带动画 parallaxOf
   真正落笔在 backdrop-paint.js，贴到屏幕上是 backdrop.js。 */
import { mulberry32, clamp } from '../utils.js';

const TAU = Math.PI * 2;

export const PERIODS = ['day', 'dusk', 'night'];
/* 画比屏幕大一圈，多出来的留给视差：上下各多 11%，16:9 的屏幕上左右各多 14%。
   视差挪到头、镜头拉到最近时，这圈还剩一点——单测拿 coverUv 守着不露边。 */
export const PAINT_MARGIN = 1.22;
export const PAINT_ASPECT = 2.0;      /* demo 那张画的比例 */
/* 画的画幅（2026-12-04，竖屏世界「朦胧」）：宽屏保持 2:1 的全景画法；竖屏/窄窗口（宽高比 < 1.4）按屏幕比例选，
   下限 0.9——原先一律 2:1，1152×2048 下屏幕只用到画布中间 23% 的一条，被线性放大 2.4 倍 */
export const PAINT_ASPECT_MIN = 0.9;
export function paintAspectOf(screenAspect) {
  const s = screenAspect || 1;
  return s >= 1.4 ? PAINT_ASPECT : clamp(s, PAINT_ASPECT_MIN, PAINT_ASPECT);
}
export function paintAspect(vw, vh) { return paintAspectOf(Math.max(1, vw) / Math.max(1, vh)); }
export const PARALLAX = { x: 0.06, y: 0.04, zoom: 0.06 };    /* 画跟着镜头挪的总幅度（画上宽 / 高的比例）：留边就这么多，单测拿 coverUv 守着不露边 */
/* 画跟着视角动（2026-11-27 再修订。用户：背景晃动太大、不自然——移动岛就是改视角，改视角时背景和云按各自离岛的远近挪）。
 * 拖动岛是绕着岛转镜头：岛不动；比岛远的东西往拖动的反方向挪，越远挪得越多；比岛近的东西往拖动的方向挪。
 * 画在最后面，所以往反方向挪，而且挪得很少（1600×900 上镜头转 50° 约 20px）。
 * 上一版做成了「往拖动的方向平移 + 转得快多挪一点 + 停手回弹」，那是平移的逻辑，看着像在晃——整套去掉。
 * 位置只由现在的视角决定（镜头离全景机位转了多少、目标挪了多少），不累加、不回弹。两样加起来，夹在 PARALLAX 以内：
 *   转过去多少——base × tanh(转过的角度 / rotScale)：软饱和，转到远处就停住；
 *   平移了多少——岛在屏幕上挪了多少，画跟着走 pan 那么多（远的东西跟着平移走一点点；夹在留边以内，挪到头就停）。 */
export const FOLLOW = { base: { x: 0.018, y: 0.016 }, rotScale: { t: 1.6, p: 0.5 }, pan: 0.04 };
export const PAINT_SEED = 20261124;                 /* 作画的种子（沿用 demo 那张画的数） */
const SIZE = { minW: 2048, maxW: 4096, step: 64, maxPx: 12e6 };  /* 上限 4096、总面积 12Mpx：竖屏 0.9 画幅在 DPR2 下会到 4096×4551，三张画太重 */
const REF_W = 2048, REF_H = 1024;                   /* 基准尺寸（demo 那张画的大小）：笔触的数量、长度、粗细都以它为基准 */

/* ---------- 调色板 ---------- */

function hex(h) {
  return [(h >> 16) & 255, (h >> 8) & 255, h & 255];
}
function clamp8(v) {
  return Math.max(0, Math.min(255, Math.round(v)));
}
/* 天色：从画的上沿到下沿的渐变。
 * 2026-11-26：原值把上沿压得太沉、饱和度太高，衬得岛像贴纸；整体降饱和、提亮中下段。
 * 2026-11-27：降过头了——三个时段都成了一片没有色相的灰（白天可见的天空饱和度 9%，整片明暗只差 27 级），
 * 读出来是阴天，不是画。现在天顶给回一点颜色、近地平线转暖（空气透视），中间过渡照旧柔和。
 * 画的最下面一段（云海带以下）原先是暖的沙色，二维云团上屏后，云和云之间露出一条像岸边的沙洲——
 * 改成偏灰的云影色：那一段是云海的背光面。 */
export const SKY = {
  day: [[0.00, 0x5f7d99], [0.16, 0x6f8ba1], [0.32, 0x879dab], [0.48, 0xa2b0b4], [0.62, 0xbfbcaf], [0.74, 0xd4c9b6], [0.86, 0xd9d0c0], [0.94, 0xd3cabb], [1.00, 0xc7c3b9]],
  dusk: [[0.00, 0x4a4666], [0.16, 0x5d5270], [0.32, 0x7c6378], [0.48, 0x9f7f83], [0.62, 0xc29a8a], [0.74, 0xd9ae94], [0.86, 0xdfb9a1], [0.94, 0xdab4a1], [1.00, 0xcba89c]],
  night: [[0.00, 0x101525], [0.16, 0x181f30], [0.32, 0x212a3e], [0.48, 0x2a3447], [0.62, 0x333e50], [0.74, 0x3c4758], [0.86, 0x455061], [0.94, 0x4c5664], [1.00, 0x525a66]]
};

/* 夜里的云海要压暗多少（0 不压）：云团往底色里调的份量按它算，离月亮越远压得越狠 */
const DIM = { day: 0, dusk: 0, night: 0.42 };

/* 每个时段一支调色板。sea 是云海那一段用的色；celestial 是月亮或太阳；path 是它底下那条光径。
 * sea 的 firstBand / bands 是 [起点, 厚度, 边沿的抖动（像素）, 颜色, 相位]：颜色是半透明色（demo 原值），
 * 落笔时取色带正中那一行底下的颜色往里调这么多，调成实色再刷——厚涂不靠晕染，但浓淡和原来一样。
 * note（2026-11-27）：天空笔触的三个「颜色音符」——cool 偏冷、warm 偏暖、light 提亮。原先每一笔都只在本行底色上
 * 上下差 4%，几千笔叠出来是一片排线；现在一部分笔往这三个颜色里调，天空才有颜色，笔和笔才分得开。
 * sea.blobs 四档云色：0 受光的顶、1 亮面、2 背光面、3 云底的影——受光的偏暖，背光的偏冷，云才有体积。 */
const PALETTE = {
  night: {
    sky: SKY.night,
    accentA: hex(0xaec2cc), accentB: hex(0xd8c9a2), accentPA: 0.05, accentPB: 0.025,   /* 青 / 金，收着用 */
    noteCool: hex(0x4a6694), noteWarm: hex(0xcdbc94), noteLight: hex(0xdde4e8),
    dark: [10, 16, 26], ridge: [188, 200, 208],
    brightBands: ['rgba(150,172,186,0.07)', 'rgba(160,182,194,0.06)'],
    sea: {
      firstBand: [0.615, 0.055, 9, 'rgba(150,170,184,0.22)', 1.1],
      bands: [[0.665, 0.05, 7, 'rgba(120,142,160,0.18)', 3.4], [0.715, 0.05, 6, 'rgba(96,116,136,0.16)', 5.2]],
      blobs: [[196, 208, 218], [166, 180, 194], [132, 150, 168], [100, 118, 138]],
      hiUp: [204, 216, 224], hiDn: [44, 56, 70], warm: [236, 218, 170],
      vortexLit: [180, 198, 208], vortexDk: [60, 78, 98], vortexCore: [200, 214, 220]
    },
    celestial: {
      x: 0.63, y: 0.21, rad: 30 / REF_H, spread: 3.1,        /* 挪到岛的右上方：原先在 0.78，正贴着右上角的按钮 */
      halo: [[0, 255, 246, 210, 0.14], [0.25, 250, 230, 170, 0.07], [0.6, 238, 210, 146, 0.02], [1, 236, 204, 136, 0]],
      disc: [[0, 250, 252, 244, 0.96], [0.55, 232, 240, 236, 0.9], [1, 196, 216, 224, 0]],
      arcWarm: [238, 222, 176], arcCool: [70, 92, 120], arcGain: 0.25
    },
    stars: [[0.27, 0.17, 24], [0.70, 0.15, 17], [0.80, 0.33, 11], [0.57, 0.45, 14], [0.16, 0.39, 9], [0.57, 0.12, 13], [0.74, 0.23, 10], [0.50, 0.13, 8]],
    starAlpha: 1,
    path: { y0: 0.21, y1: 0.68, spread0: 0.02, spread1: 0.12, rgb: [244, 226, 170], gain: 0.42 }
  },
  day: {
    sky: SKY.day,
    accentA: hex(0xe4e6e0), accentB: hex(0xeadfbf), accentPA: 0.05, accentPB: 0.02,   /* 奶白 / 柠檬 */
    noteCool: hex(0x86a8c8), noteWarm: hex(0xf3e4c2), noteLight: hex(0xfaf5e8),
    dark: [78, 92, 104], ridge: [228, 226, 218],
    brightBands: ['rgba(240,238,230,0.07)', 'rgba(226,228,224,0.09)'],
    sea: {
      firstBand: [0.615, 0.055, 9, 'rgba(190,198,200,0.24)', 1.1],
      bands: [[0.665, 0.05, 7, 'rgba(170,182,188,0.20)', 3.4], [0.715, 0.05, 6, 'rgba(150,164,172,0.18)', 5.2]],
      blobs: [[250, 243, 228], [224, 223, 214], [186, 194, 201], [152, 164, 179]],
      hiUp: [252, 248, 236], hiDn: [104, 118, 128], warm: [248, 232, 200],
      vortexLit: [232, 236, 232], vortexDk: [120, 134, 146], vortexCore: [240, 242, 236]
    },
    celestial: {
      x: 0.63, y: 0.20, rad: 30 / REF_H, spread: 3.0,        /* 柔和但有盘面：是天上的一轮太阳，不是一团光晕，也不是聚光灯 */
      halo: [[0, 255, 250, 236, 0.16], [0.25, 255, 244, 214, 0.09], [0.6, 250, 230, 196, 0.03], [1, 248, 224, 184, 0]],
      disc: [[0, 253, 249, 234, 0.94], [0.55, 251, 236, 204, 0.9], [1, 244, 220, 176, 0]],
      arcWarm: [244, 228, 190], arcCool: [170, 186, 198], arcGain: 0.35
    },
    stars: [], starAlpha: 0,
    path: { y0: 0.20, y1: 0.62, spread0: 0.02, spread1: 0.13, rgb: [252, 238, 206], gain: 0.30 }
  },
  dusk: {
    sky: SKY.dusk,
    accentA: hex(0xe6b9ae), accentB: hex(0xecd0a6), accentPA: 0.06, accentPB: 0.035,   /* 珊瑚 / 金 */
    noteCool: hex(0x7a5f90), noteWarm: hex(0xf2b48c), noteLight: hex(0xf7d6b4),
    dark: [66, 54, 66], ridge: [230, 214, 196],
    brightBands: ['rgba(240,200,170,0.08)', 'rgba(244,214,176,0.08)'],
    sea: {
      firstBand: [0.615, 0.055, 9, 'rgba(206,168,164,0.24)', 1.1],
      bands: [[0.665, 0.05, 7, 'rgba(176,134,140,0.20)', 3.4], [0.715, 0.05, 6, 'rgba(146,108,118,0.18)', 5.2]],
      blobs: [[248, 228, 206], [226, 198, 186], [192, 160, 168], [160, 126, 144]],
      hiUp: [250, 232, 212], hiDn: [98, 80, 88], warm: [250, 204, 152],
      vortexLit: [240, 222, 208], vortexDk: [132, 110, 116], vortexCore: [246, 232, 218]
    },
    celestial: {
      x: 0.63, y: 0.27, rad: 42 / REF_H, spread: 2.8,        /* 又大又低，但要露在三维的云堤上面（挪到 0.63 之后那边的云堤更高） */
      halo: [[0, 255, 220, 180, 0.18], [0.25, 255, 180, 124, 0.10], [0.6, 242, 140, 100, 0.03], [1, 232, 120, 90, 0]],
      disc: [[0, 255, 242, 210, 0.96], [0.55, 253, 196, 136, 0.92], [1, 242, 160, 110, 0]],
      arcWarm: [246, 198, 140], arcCool: [140, 110, 120], arcGain: 0.4
    },
    stars: [[0.27, 0.17, 9], [0.74, 0.23, 7], [0.50, 0.13, 6]],
    starAlpha: 0.22,
    path: { y0: 0.27, y1: 0.72, spread0: 0.02, spread1: 0.13, rgb: [255, 198, 132], gain: 0.50 }
  }
};

/* 渐变上某一高度的颜色。demo 是从一条 1×256 的色带上取色（8 位、量化到 256 级），这里照它的取法插值。 */
export function skyAt(stops, t) {
  const v = (Math.round(clamp(t, 0, 1) * 255) + 0.5) / 256;
  for (let i = 1; i < stops.length; i++) {
    if (v <= stops[i][0] || i === stops.length - 1) {
      const a = stops[i - 1], b = stops[i], k = clamp((v - a[0]) / (b[0] - a[0] || 1), 0, 1);
      const ca = hex(a[1]), cb = hex(b[1]);
      return [clamp8(ca[0] + (cb[0] - ca[0]) * k), clamp8(ca[1] + (cb[1] - ca[1]) * k), clamp8(ca[2] + (cb[2] - ca[2]) * k)];
    }
  }
  return hex(stops[stops.length - 1][1]);
}

/* 笔触顺着走的流场：慢而宽的横向气流，带一点上下起伏。
 * 2026-11-26：原来叠了五个漩涡（其中一个正压在太阳底下），几千笔全被卷成放射状的圈，
 * 天空看着乱、和岛抢戏。现在只留一层轻缓的横向流动——笔触平行铺开，天空才安静得下来。
 * 方向（弧度）写进 out[0]，返回流速（这里恒为 1，笔都能走到该走的长度）。 */
export function fieldVec(nx, ny, out) {
  const a = 0.16 * Math.sin(nx * 2.6 + ny * 1.7) + 0.1 * Math.sin(ny * 5.4 - nx * 1.1) + 0.05 * Math.sin(nx * 7.0 + ny * 4.2);
  out[0] = a;
  return 1;
}

/* ---------- 大小、贴法、视差 ---------- */

/* 窗口多大，画就画多大：盖住窗口再放大 PAINT_MARGIN 那一圈，宽取到 64 的倍数，夹在 2048–4096 之间。
   1280×720 → 2048×1024（正好是 demo 那张），1920×1080 → 2688×1344。 */
export function paintingSize(vw, vh) {
  const w = Math.max(1, vw), h = Math.max(1, vh);
  const A = paintAspectOf(w / h);
  const need = PAINT_MARGIN * Math.max(h, w / A) * A;
  let W = clamp(Math.ceil(need / SIZE.step) * SIZE.step, SIZE.minW, SIZE.maxW);
  if (W * (W / A) > SIZE.maxPx) {
    /* 显存上限：按面积夹一次（宽仍是 64 的倍数，不低于下限） */
    W = Math.max(SIZE.minW, Math.floor(Math.sqrt(SIZE.maxPx * A) / SIZE.step) * SIZE.step);
  }
  return { W, H: Math.round(W / A), aspect: A };
}

/* 屏幕上的点（px、py 是像素，y 向下）落在画的哪儿。par 是视差（屏幕宽 / 高的比例），zoom 是额外放大的比例。
 *  返回 [u, v]：u、v 都是画布上的比例，v 向下（贴图上传时不翻转，所以 v=0 就是画布的上沿）。单测拿它守「挪到头也不露边」。 */
export function coverUv(px, py, vw, vh, par, zoom, pa) {
  const z = 1 + (zoom || 0);                                                 /* zoom > 0 = 镜头拉近，画放大（屏幕上一块对应的画就小了） */
  const A = pa || PAINT_ASPECT;
  const ky = vh / (z * PAINT_MARGIN * Math.max(vh, vw / A));
  const kx = ky * (vw / vh) / A;
  return [(px / vw - 0.5) * kx + 0.5 + (par ? par.x : 0), (py / vh - 0.5) * ky + 0.5 + (par ? par.y : 0)];
}

/* 画跟着视角挪多少。view 是镜头此刻离全景机位差了多少：{ t, p, r } 和 pan（岛在屏幕上挪了多少：屏幕宽、高的比例，向右、向下为正）；
 *  home = { t, p, r } 是全景机位。返回画上的偏移 x、y（向右、向下为正）和缩小 zoom。
 *  方向：往右拖，镜头方位角变小、往左绕到岛的侧面，远处的画在屏幕上往左挪——画往拖动的反方向挪，画上的偏移是正的。
 *  上下同理：往下拖镜头抬高，画往上挪。 */
export function followOf(view, home) {
  const h = home || { t: 0, p: 0.85, r: 1900 }, pan = view.pan || { x: 0, y: 0 };
  return {
    x: clamp(-FOLLOW.base.x * Math.tanh((view.t - h.t) / FOLLOW.rotScale.t) - pan.x * FOLLOW.pan, -PARALLAX.x, PARALLAX.x),
    y: clamp(FOLLOW.base.y * Math.tanh((h.p - view.p) / FOLLOW.rotScale.p) + pan.y * FOLLOW.pan, -PARALLAX.y, PARALLAX.y),
    zoom: PARALLAX.zoom * clamp((h.r - view.r) / h.r, -0.6, 0.8)
  };
}

/* 只有镜头位置、没有平移时的样子（转过去多少 + 拉近） */
export const parallaxOf = (t, p, r, home) => followOf({ t, p, r }, home);

/* 镜头的右、上两个方向（世界坐标，同 three.js 的 lookAt：镜头在 tgt + 球坐标 (r, p, t) 处看着 tgt，上方向是 y 轴） */
export function cameraAxes(t, p) {
  const st = Math.sin(t), ct = Math.cos(t), sp = Math.sin(p), cp = Math.cos(p);
  return { right: [ct, 0, -st], up: [-cp * st, sp, -cp * ct] };
}

/* 平移时岛在屏幕上挪了多少：镜头的目标离全景机位的目标差了多少，折成屏幕宽、高的比例（向右、向下为正）。
 *  镜头和目标是一起挪的——目标往左挪，屏幕上的东西就往右走。fov 是竖向视场（弧度），r 是镜头到目标的距离 */
export function islandShift(tgt, homeTgt, t, p, r, fov, aspect) {
  const A = cameraAxes(t, p), dx = tgt[0] - homeTgt[0], dy = tgt[1] - homeTgt[1], dz = tgt[2] - homeTgt[2];
  const tanV = Math.tan(fov / 2), tanH = tanV * aspect;
  return {
    x: -(dx * A.right[0] + dz * A.right[2]) / (2 * tanH * r),
    y: (dx * A.up[0] + dy * A.up[1] + dz * A.up[2]) / (2 * tanV * r)
  };
}

/* 屏幕的一个画幅对应画上的多大（x、y）：画贴到屏幕上的着色器按它采样（backdrop.js 的 uK），二维云团也按它把画的偏移换到屏幕上。
 *  zoom 是画的额外放大（视差的 zoom）：镜头拉近它是正的，画放大——画是最远的一层，也要跟着镜头微微放大，
 *  只是放大得比任何一团云都少，拉近时云和画才接得上（2026-11-29；原先符号反了，拉近时画反而缩小几个百分点）。同 coverUv 的算法 */
export function paintK(aspect, zoom, pa) {
  const A = pa || PAINT_ASPECT;
  const ky = 1 / ((1 + (zoom || 0)) * PAINT_MARGIN * Math.max(1, aspect / A));
  return { x: ky * aspect / A, y: ky };
}

/* 三张画的权重。ready 是三张画有没有画好；没画好的权重按 0 算，剩下的重新归一。
 *  一张都没有时返回 null——调用方接着显示渐变天色。 */
export function blendWeights(w, ready) {
  const k = [w.day, w.dusk, w.night], has = [ready.day, ready.dusk, ready.night];
  const e = k.map((v, i) => (has[i] && v > 0 ? v : 0));       /* 不是正数（含 NaN）一律按 0 */
  const sum = e[0] + e[1] + e[2];
  if (!(sum > 1e-6)) return null;
  return { day: e[0] / sum, dusk: e[1] / sum, night: e[2] / sum };
}

/* ---------- 顺光罩层 ---------- */

/* 岛和画吃同一道光（2026-11-27）：盖在整幅画面上的一层柔光，朝向日 / 月的一侧暖而亮，背光的一侧冷而暗。
 * 原先的柔光只压在画上，岛是之后画上去的——画的太阳在岛的后上方，岛却像没被它照到，两样东西拼不到一起。
 * 每个时段两团光：warm 是日 / 月那一侧，cool 是背着它的那一侧（画面坐标由 lightOf 算：过岛心对称过去）。
 * k 是整体浓淡：夜里是月光，收一点。 */
const LIGHT = {
  day:   { warm: [255, 238, 205], cool: [92, 126, 168], k: 1 },
  dusk:  { warm: [255, 176, 116], cool: [96, 70, 120],  k: 1 },
  night: { warm: [176, 198, 236], cool: [18, 28, 60],   k: 0.8 }
};

/* 顺光罩层此刻的样子。w 是三张画归一过的权重（backdrop.js 每帧递进来），返回：
 *  u、v——日 / 月在画上的位置（画面宽高的比例，按权重混合），su、sv——背光那一团的位置；
 *  warm、cool——两团光的颜色 [r, g, b]；k——浓淡。权重全是 0 时返回 null。 */
export function lightOf(w) {
  const b = blendWeights(w, { day: true, dusk: true, night: true });
  if (!b) return null;
  const mix = pick => {
    const out = [0, 0, 0];
    PERIODS.forEach((p, i) => { const v = pick(p); out[0] += v[0] * b[p]; out[1] += v[1] * b[p]; out[2] += v[2] * b[p]; });
    return out.map(clamp8);
  };
  let u = 0, v = 0, k = 0;
  PERIODS.forEach(p => { u += PALETTE[p].celestial.x * b[p]; v += PALETTE[p].celestial.y * b[p]; k += LIGHT[p].k * b[p]; });
  return { u, v, su: 1 - u, sv: clamp(v + 0.62, 0, 1), warm: mix(p => LIGHT[p].warm), cool: mix(p => LIGHT[p].cool), k };
}

/* ---------- 作画计划 ---------- */

/* 作画计划（后印象派厚涂，2026-11-26 转为「安静的写意油画」，2026-11-27 把颜色还给它）。
 *  主随机序列 R 的调用顺序照旧：笔触落在哪儿和之前一模一样（只有云海带里起笔的笔触被挪到了云海下面，见 belowSea），
 *  换的是落笔的画法（backdrop-paint.js）和每一笔的颜色。
 *  第二条序列 B 只管笔锋上的鬃毛纹、云团的形状、日 / 月盘上的断弧，不从主序列里取。
 *  第三条序列 C（2026-11-27）只管天空的笔往哪个颜色音符里调、调多少，也不从主序列里取——所以位置一格不动。
 *  天空没有漩涡和放射光笔：只有色阶、顺着流场的笔触和一层薄薄的厚薄感——岛才是主角，背景退后。
 *  坐标存成画面宽高的比例；长度和粗细存成画面高度的比例（基准是 REF_H）。
 *  笔触的数量按面积缩放，所以多大的画密度都一样。
 *  颜色都是实色：c 是 [r, g, b]，a 是不透明度——厚涂靠一笔压一笔的实色，不靠晕染。 */
export function planPainting(period, seed, W, H) {
  const P = PALETTE[period];
  if (!P) throw new Error('未知时段：' + period);
  const R = mulberry32(seed);
  const B = mulberry32((seed ^ 0x5bd1e995) >>> 0);
  const C = mulberry32((seed ^ 0x85ebca6b) >>> 0);
  const area = (W * H) / (REF_W * REF_H);
  const count = base => Math.max(1, Math.round(base * area));
  const rgba = (c, a) => 'rgba(' + clamp8(c[0]) + ',' + clamp8(c[1]) + ',' + clamp8(c[2]) + ',' + clamp(a, 0, 1) + ')';
  /* 一笔天空的颜色：底色 base 往颜色音符里调。roll、amt 取自 C（0–1）。share 是 [冷, 暖, 提亮] 三档各占多少
     （剩下的照底色），how 是 [冷调多少, 暖调多少, 提亮多少, 随 amt 再加多少] */
  const noted = (base, roll, amt, share, how) => {
    const into = (c, t) => [base[0] + (c[0] - base[0]) * t, base[1] + (c[1] - base[1]) * t, base[2] + (c[2] - base[2]) * t];
    if (roll < share[0]) return into(P.noteCool, how[0] + amt * how[3]);
    if (roll < share[0] + share[1]) return into(P.noteWarm, how[1] + amt * how[3]);
    if (roll < share[0] + share[1] + share[2]) return into(P.noteLight, how[2] + amt * how[3]);
    return base;
  };
  const FLOW_NOTE = [0.34, 0.28, 0], FLOW_HOW = [0.18, 0.18, 0, 0.22];   /* 大笔：淡淡地带一点冷暖 */
  const DAB_NOTE = [0.30, 0.26, 0.10], DAB_HOW = [0.30, 0.30, 0.35, 0.35]; /* 小笔：分得开一些 */
  const plan = {
    period, W, H, sky: P.sky.map(s => [s[0], '#' + ('000000' + s[1].toString(16)).slice(-6)]),
    bands: [], flow: [], dabs: [], vortex: [], dark: [], ridge: [], sea: null, stars: [], starAlpha: P.starAlpha,
    celestial: null, path: [], grain: 0.08
  };

  /* 天空：一道道平涂的实色色阶打底（没有随机数）。色阶之间几乎看不出硬边——相邻两阶只差一线明暗 */
  const bandCount = 15;
  for (let b = 0; b < bandCount; b++) {
    const y0 = b / bandCount, y1 = (b + 1) / bandCount;
    const rgb = skyAt(P.sky, (y0 + y1) * 0.5);
    const k = 0.985 + (b % 3) * 0.012;
    plan.bands.push({ y: y0, th: y1 - y0 + 0.012, amp: (6 + (b % 2) * 3) / REF_H,
      color: rgba(rgb.map(v => v * k), 1), phase: b * 1.7 + 0.6 });
  }
  plan.bands.push({ y: 0.30, th: 0.05, amp: 8 / REF_H, color: P.brightBands[0], phase: 2.3 });
  plan.bands.push({ y: 0.55, th: 0.085, amp: 10 / REF_H, color: P.brightBands[1], phase: 4.1 });

  /* 在云海带里起笔的笔触多半被云压住，只从云底下露出一截，像一排梳齿；把它们挪到云海下面去——
   * 画的最下面一截原来只有色带没有笔触。只挪起笔的 y，不多取不少取随机数 */
  const last = P.sea.bands[P.sea.bands.length - 1], seaTop = P.sea.firstBand[0] - 0.01, seaBot = last[0] + last[1];
  const belowSea = y => y > seaTop && y < seaBot ? seaBot + (y - seaTop) / (seaBot - seaTop) * (0.98 - seaBot) : y;
  /* 云海下面那一段只留淡淡的底子（2026-11-27）：那儿的笔透过三维的云露出来，一道道暗线像划痕 */
  const calm = y => y > seaBot ? 0.5 : 1;

  /* 大笔：把天空抹开。实色，各自带一点冷暖——天顶偏冷、近地平线偏暖的大块颜色靠它们铺出来。
     2026-11-27：原先每笔和底色只差 ±2.5%、两三成的不透明度，240 笔大笔等于没画 */
  for (let i = 0; i < count(240); i++) {
    const x = R(), y = belowSea(0.02 + R() * 0.76), k = 0.94 + R() * 0.12, len = 340 + R() * 520, width = 92 + R() * 150, a = 0.30 + R() * 0.16;
    plan.flow.push({ x, y, len: len / REF_H, width: width / REF_H, c: noted(skyAt(P.sky, y), C(), C(), FLOW_NOTE, FLOW_HOW).map(v => clamp8(v * k)), a: a * calm(y), s: B() });
  }
  /* 小笔：顺着流场的一道道短触。
     2026-11-27：明暗从 ±4% 拉到 ±10%，三分之一往冷色音符里调、四分之一往暖色音符里调、一成提亮——
     笔和笔分得开，读出来是笔触，不是排线。主序列的取数没变：位置和之前一样 */
  for (let i = 0; i < count(2600); i++) {
    const x = R(), y = belowSea(0.02 + Math.pow(R(), 0.9) * 0.76), len = 120 + R() * 220, width = 18 + R() * 30;
    const t = clamp(y + (R() - 0.5) * 0.03, 0, 1), k = 0.90 + R() * 0.22;
    let c, a;
    const rollA = R();
    if (rollA < P.accentPA) { c = P.accentA; a = 0.22 + R() * 0.14; }
    else if (R() < P.accentPB) { c = P.accentB; a = 0.20 + R() * 0.12; }
    else { c = noted(skyAt(P.sky, t), C(), C(), DAB_NOTE, DAB_HOW).map(v => clamp8(v * k)); a = 0.30 + R() * 0.18; }
    plan.dabs.push({ x, y, len: len / REF_H, width: width / REF_H, c, a: a * calm(y), s: B() });
  }
  /* 漩涡：原先是五圈断开的粗弧，绕在太阳和天顶周围——那是「杂乱」的最大来源，整段去掉，只留色阶和笔触的层次 */
  /* 压暗的细线和堆起来的亮筋（都压得很轻，只是让天空有一点厚薄）。细线再淡一档：1500 道暗线是「排线感」的另一半来源 */
  for (let i = 0; i < count(1500); i++) {
    const x = R(), y = belowSea(0.02 + R() * 0.76), len = 140 + R() * 260, width = 10 + R() * 16, a = 0.035 + R() * 0.055;
    plan.dark.push({ x, y, len: len / REF_H, width: width / REF_H, c: P.dark, a: a * calm(y), s: B() });
  }
  for (let i = 0; i < count(1400); i++) {
    const x = R(), y = belowSea(0.02 + Math.pow(R(), 0.85) * 0.66), len = 30 + R() * 60, a = 0.06 + R() * 0.06, lw = 1.6 + R() * 2.6;
    plan.ridge.push({ x, y, len: len / REF_H, lw: lw / REF_H, c: P.ridge, sh: P.dark, a });
  }

  /* 云海：实色的云团，暗的先落、亮的压在上面（落笔时按 tier 排序），硬边的亮痕和暗线。
   * t 是这块云往底色里调多少：夜里压暗（tier0 满额、tier1 减半，离月亮近的少压一点），白天、黄昏是 1。
   * a 从前是不透明度，厚涂里云团是实色，落笔只拿它抖一下浓淡、定一下形状——留着它，主序列的次序才不变。
   * 2026-11-27 分出远近：云团原先一样大、一样高，等距离排成一带，读出来是一排蒜瓣。
   * 现在按它自己的高度定远近——高的是远云，更小、更往天色里靠；低的近些。不另取随机数。
   * 同日稍后，云换成独立的二维云团（demo/clouds.js）之后，画里的这一带退成「远处的云堤」：
   * 整体缩小、调淡、多压一层雾——近处的大云是二维云团的事，这里不再和它们抢。 */
  const S = P.sea, blobs = [], hi = [], warm = [], dim = DIM[period];
  const SEA_TOP = 0.605, SEA_SPAN = 0.19;
  for (let i = 0; i < count(190); i++) {
    const x = R(), y = SEA_TOP + R() * SEA_SPAN, rx0 = 0.016 + R() * 0.062, ryk = 0.22 + R() * 0.26, lit = R(), a = R(), rot = R();
    const dpt = (y - SEA_TOP) / SEA_SPAN;                                  /* 0 远 → 1 近 */
    const rx = rx0 * (0.45 + 0.65 * dpt);                                  /* 远的缩到一半，近的原样大 */
    const tier = lit > 0.93 ? 0 : lit > 0.55 ? 1 : lit > 0.22 ? 2 : 3;   /* 2026-11-26：把最白的一档收了，底部的云不再一团团抢眼 */
    const dimEff = dim * clamp(Math.abs(x - P.celestial.x) / 0.5, 0.5, 1);
    const t = (tier >= 2 ? 1 : tier === 1 ? 1 - dimEff * 0.5 : 1 - dimEff) * (0.52 + 0.34 * dpt);
    blobs.push({ x, y, rx, ryk, rot: (rot - 0.5) * 0.12, tier, c: S.blobs[tier], a: 0.8 + a * 0.2, t, s: B() });
  }
  for (let i = 0; i < count(240); i++) {
    const x = R(), y = 0.60 + R() * 0.125, len = 24 + R() * 88, up = R() > 0.3;
    const lift = up ? 3 + R() * 5 : -(2 + R() * 4), tilt = (R() - 0.5) * 2, a = 0.16 + R() * 0.14, lw = 2 + R() * 4;
    hi.push({ x, y, len: len / REF_W, lift: lift / REF_H, tilt: tilt / REF_H, c: up ? S.hiUp : S.hiDn, a, lw: lw / REF_H, up });
  }
  /* 暖色的云边跟着日 / 月走：落在它左右各四分之一个画宽里 */
  for (let i = 0; i < count(60); i++) {
    const x = P.celestial.x - 0.26 + R() * 0.52, y = 0.62 + R() * 0.095, len = 18 + R() * 52, a = 0.24 + R() * 0.18, lw = 2 + R() * 3;
    warm.push({ x, y, len: len / REF_W, c: S.warm, a, lw: lw / REF_H });
  }
  plan.sea = { first: S.firstBand, bands: S.bands, blobs, hi, warm, dim };

  /* 星、月 / 日、落下来的光径。环走第二条序列；放射光笔整段去掉——锐利的光刺是「聚光灯」感的来源 */
  P.stars.forEach(([x, y, rad]) => {
    const arcs = [];
    for (let k = 0; k < 6; k++) {
      const a0 = R() * TAU, arc = 0.4 + R() * 0.8, rr = 1.05 + R() * 0.5, a = 0.45 + R() * 0.45, lw = 2 + R() * 3.5;
      arcs.push({ a0, arc, rr, alpha: a, lw: lw / REF_H });
    }
    plan.stars.push({ x, y, rad: rad / REF_H, arcs, rays: [] });
  });
  const C0 = P.celestial, carc = [], rings = [], crays = [];
  for (let k = 0; k < 4; k++) {   /* 外圈只留几道很淡的弧，暗示光的余晕，不再围成一圈放射 */
    const a0 = R() * TAU, arc = 0.5 + R() * 0.7, rr = 1.25 + Math.pow(R(), 0.7) * 1.05, isWarm = R() > 0.3, a = clamp((0.06 + R() * 0.1) * C0.arcGain, 0, 1), lw = 2 + R() * 1.8;   /* arcGain：各时段外圈弧的浓淡不同；夹在 1 以内，超了的颜色串是非法的 */
    carc.push({ a0, arc, rr, c: isWarm ? C0.arcWarm : C0.arcCool, a, lw });
  }
  for (let k = 0; k < 5; k++) {   /* 盘上的几道弧：笔痕。2026-11-27 改成盘里头半透明的宽笔、离边远，不再贴着边成一圈断环 */
    rings.push({ rr: 0.14 + k * 0.11 + B() * 0.05, a0: k * 2.4 + (B() - 0.5) * 1.2, span: 0.7 + B() * 1.2, lw: 0.16 + B() * 0.12, lit: B() > 0.45, a: 0.30 + B() * 0.26 });
  }
  plan.celestial = { x: C0.x, y: C0.y, rad: C0.rad, spread: C0.spread, halo: C0.halo, disc: C0.disc, arcs: carc, rings, rays: crays, warm: C0.arcWarm, cool: C0.arcCool };
  const pa = P.path;
  for (let i = 0; i < count(260); i++) {
    const t = Math.pow(R(), 1.2), y = pa.y0 + t * (pa.y1 - pa.y0), spread = pa.spread0 + t * pa.spread1;
    const off = R() - 0.5, x = C0.x + off * spread, len = 10 + R() * (24 + t * 64), dy0 = (R() - 0.5) * 3, lift = 2 + R() * 3, dy1 = (R() - 0.5) * 3;
    const a = clamp((0.28 + R() * (0.3 + t * 0.25)) * pa.gain, 0, 1), lw = 2.2 + R() * 4.8;   /* gain：各时段的光径浓淡不同 */
    plan.path.push({ x, y, len: len / REF_H, dy0: dy0 / REF_H, lift: lift / REF_H, dy1: dy1 / REF_H, c: pa.rgb, a, lw: lw / REF_H, off });   /* off：离光径中线多远（半宽为 0.5） */
  }

  /* 大气罩：整张画最后压一层薄雾（天色中段的颜色），把云盖的高光和云底的死黑收掉——背景是空气。
     2026-11-27：原先整张画一视同仁压 20–26%，天空的颜色和笔触也一起被压没了。现在只压云海带（约两成），
     天空留五六厘，画的最下面再收一点。y、a 是几道横档（画面高的比例、浓淡），落笔时拉成竖向渐变 */
  plan.haze = { c: skyAt(P.sky, 0.70), y: [0, 0.5, 0.64, 0.80, 1], a: [0.05, 0.10, period === 'night' ? 0.26 : 0.30, 0.24, 0.12] };
  return plan;
}

/* 给二维云团染色用的颜色（demo/clouds-model.js 的 cloudTint）：tiers 是云海那四档云色（受光的顶 → 云底的影），
 *  base 是云块的底子，haze 是压在画上的那层雾——云团和画里的云海是同一个调子。
 *  夜里整体压暗（画里的云海夜里也压着 DIM）：不压的话月光下的云比画里的云海亮一倍，整片云海成了夜里最亮的东西 */
const CLOUD_DIM = { day: 1, dusk: 1, night: 0.68 };
export function periodCloudColours(period) {
  const P = PALETTE[period], S = P.sea, k = CLOUD_DIM[period], dim = c => c.map(v => v * k);
  /* 底子：云海带那几条半透明的色带压在天色上的样子——天色往背光的云色里调一点 */
  const sky = skyAt(P.sky, 0.64);
  return { tiers: S.blobs.map(dim), base: dim(sky.map((v, i) => v + (S.blobs[2][i] - v) * 0.22)), haze: skyAt(P.sky, 0.70) };
}

/* 夜里那八颗星的画上位置（x、v 是画面宽高的比例，rad 是画面高的比例）和各自的相位：
 * 贴到屏幕上的着色器拿它，在画好的星上叠一层缓慢的明灭。 */
export function twinkleStars() {
  return PALETTE.night.stars.map((s, i) => ({ x: s[0], y: s[1], rad: s[2] / REF_H, ph: i * 0.813 }));
}
