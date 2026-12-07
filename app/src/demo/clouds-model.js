/* ================= 二维云团：纯计算（2026-11-27）==================
   世界页的云不用三维的贴片了，改成和背景画同一个画法的二维云团（用户：三维云和油画背景融不到一起）。
   一团云是一张在后台线程里画好的小画（clouds-paint.js），贴在屏幕上（clouds.js）——
   概念接的是 demo island-painting 里「屏幕下缘一层层二维的浪，拖动时层与层之间的距离会变」。
   这里只算数，不碰 canvas / DOM / three，Worker 和单测里都能直接跑：
   - 云团怎么摆（CLOUDS）：哪些在岛后面、哪些在岛前面，各在屏幕的什么位置、多大、离镜头多「近」
   - 换了视角之后在屏幕上的位置（cloudRect）：按这团云离岛的远近跟着挪（岛后面的和画同向、少挪；岛前面的反向），
     平移跟着岛走，拉近按远近放大——只由现在的视角定，不累加、不回弹；外加一点缓慢的漂移
   - 按时段染色（cloudTint / cloudInkTint）：四档云色、底子、大气罩，按三张画的权重混合
   - 每团云的长相（planCloud）：一团云是一群又扁又小的云块堆出来的，和画里的云海是同一种东西——
     落笔用的是背景画的那段代码（backdrop-paint.js 的 makeCloudPainter，两边共用），这里只管把云块撒好 */
import { mulberry32, clamp } from '../utils.js';
import { blendWeights, periodCloudColours, paintK, paintAspectOf } from './backdrop-model.js';
import { inkCloud } from './backdrop-ink.js';

export const CLOUD_ASPECT = 2;                      /* 一团云的画是 2:1 */

/* 坐标是「全景机位」（镜头回家时的位置，camera.homePose）上的：x 是屏幕宽的比例（0 左沿 → 1 右沿，可以越界），
 * y 是云脚线在屏幕高的位置（0 上沿 → 1 下沿，向下）——云从这条线往上长出来，云脚在它底下化掉。
 * 贴着下缘的那几团，云脚线在屏幕外面。size 是这团云的画的高，占屏幕高的比例；画是 2:1。看得见的云身大约占画的一半高。
 *
 * reach 是这团云离镜头多远——全景机位上镜头到岛的距离的几成。拉近镜头时按它放大（近的放大得快）、平移时按它跟着岛挪（近的挪得多）：
 *   比岛还远的云（reach > 1）夹在画和岛之间；岛后面的 0.88–0.97（差不多和岛一样远）；岛前面的 0.60–0.82。
 *   **从画到贴着下缘的近云排成一条连续的阶梯**（2026-11-29，用户：拉近的时候一眼就看出来只有三层，和画里的云海接不上）。
 *   原先只有「岛后面（都和岛一样远）/ 岛前面（都一个远近）」两簇，中间是空的。
 * depth 是拖动时「视角份」的系数。岛后面的云，画挪一份它挪 (0.8 − 0.4 × depth) 份、同一个方向；
 *   比岛还远的云 depth 取负（≈ −(1 − 1 / reach)），越远挪得越接近画；岛前面的云（front）往反方向挪 (0.3 + 0.25 × depth) 份。
 * flat：云肚压扁到几成——远处的云是扁长的一条条，同画里的云海。opacity 是基础不透明度；seed 决定长相。
 * front：true 画在岛的前面（盖住岛的下半截），false 画在画和岛之间（被岛挡住）。
 * wide：只在宽屏（宽高比超过 1.8）上才出来——下缘多补两团，免得露出画的最下面一条。 */
export const CLOUDS = [
  /* —— 比岛还远：从几乎是画的一部分，到刚过岛的脚。越远越小、越淡、雾越重（cloudHaze），拖动时越像画 —— */
  { id: 'd1', front: false, x: 0.98, y: 0.50, size: 0.14, depth: -0.72, reach: 3.6, opacity: 0.50, seed: 139, flat: 0.55 },
  { id: 'd2', front: false, x: 0.03, y: 0.56, size: 0.16, depth: -0.64, reach: 2.8, opacity: 0.55, seed: 149, flat: 0.60 },
  { id: 'd3', front: false, x: 0.81, y: 0.62, size: 0.20, depth: -0.52, reach: 2.1, opacity: 0.62, seed: 151, flat: 0.65 },
  { id: 'd4', front: false, x: 0.60, y: 0.52, size: 0.11, depth: -0.39, reach: 1.65, opacity: 0.55, seed: 157, flat: 0.60 },
  { id: 'd5', front: false, x: 0.11, y: 0.65, size: 0.21, depth: -0.26, reach: 1.35, opacity: 0.70, seed: 163, flat: 0.70 },
  { id: 'd6', front: false, x: 0.93, y: 0.71, size: 0.25, depth: -0.15, reach: 1.18, opacity: 0.76, seed: 167, flat: 0.75 },
  { id: 'd7', front: false, x: 0.70, y: 0.75, size: 0.27, depth: -0.07, reach: 1.08, opacity: 0.82, seed: 173, flat: 0.80 },
  /* —— 岛后面：铺在画里那条云海的上下，把它接成一片 —— */
  { id: 'b1', front: false, x: 0.86, y: 0.90, size: 0.56, depth: 0.22, reach: 0.95, opacity: 0.95, seed: 11 },   /* 右侧的大云堤 */
  { id: 'b2', front: false, x: 0.05, y: 0.74, size: 0.44, depth: 0.28, reach: 0.96, opacity: 0.92, seed: 23 },   /* 左侧的云 */
  { id: 'b3', front: false, x: 0.40, y: 0.93, size: 0.52, depth: 0.45, reach: 0.90, opacity: 0.95, seed: 37 },   /* 岛脚下面、瀑布后面的那一团 */
  { id: 'b4', front: false, x: 0.69, y: 0.62, size: 0.22, depth: 0.15, reach: 0.93, opacity: 0.80, seed: 41 },   /* 两座岛之间的小云 */
  { id: 'b5', front: false, x: 0.80, y: 0.46, size: 0.14, depth: 0.08, reach: 0.97, opacity: 0.55, seed: 53 },   /* 日 / 月底下远处的一缕 */
  { id: 'b6', front: false, x: 0.17, y: 0.84, size: 0.28, depth: 0.40, reach: 0.88, opacity: 0.85, seed: 67 },   /* 岛左下方的小云 */
  /* —— 岛前面、离岛不远：拉近时夹在后面那簇和贴边那簇之间，原先这一段是空的 —— */
  { id: 'm1', front: true, x: 0.22, y: 1.07, size: 0.40, depth: 0.50, reach: 0.82, opacity: 0.90, seed: 179 },
  { id: 'm2', front: true, x: 0.80, y: 1.05, size: 0.36, depth: 0.60, reach: 0.77, opacity: 0.90, seed: 181 },
  /* —— 岛前面：贴着画面下缘和左右两沿，当画框 —— */
  { id: 'f1', front: true, x: 0.10, y: 1.12, size: 0.50, depth: 0.85, reach: 0.68, opacity: 1.00, seed: 71 },
  { id: 'f2', front: true, x: 0.50, y: 1.12, size: 0.58, depth: 1.00, reach: 0.64, opacity: 1.00, seed: 83 },   /* 正中：瀑布落进去的那一团 */
  { id: 'f3', front: true, x: 0.92, y: 1.12, size: 0.50, depth: 0.80, reach: 0.68, opacity: 1.00, seed: 97 },
  { id: 'f4', front: true, x: -0.04, y: 0.96, size: 0.36, depth: 0.70, reach: 0.74, opacity: 0.95, seed: 101 },
  { id: 'f5', front: true, x: 1.05, y: 1.00, size: 0.38, depth: 0.75, reach: 0.70, opacity: 0.95, seed: 113 },
  { id: 'f6', front: true, x: 0.30, y: 1.20, size: 0.46, depth: 0.90, reach: 0.66, opacity: 0.95, seed: 127, wide: true },
  { id: 'f7', front: true, x: 0.71, y: 1.20, size: 0.46, depth: 0.95, reach: 0.60, opacity: 0.95, seed: 131, wide: true }
];

/* 云脚线在画高的哪儿（云从这里往上长，脚在它底下化掉） */
export const CLOUD_BASE = 0.86;

const smooth = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const frac = v => v - Math.floor(v);

/* 宽屏才出来的那几团：宽高比 1.75 以下是 0，2.25 以上是 1 */
export const wideK = aspect => smooth(1.75, 2.25, aspect);

/* 镜头拉近时云淡出去：全景机位（视差的 zoom 是 0）一点不淡；拉到能看清一棵树的距离只剩一两成——
 *  那时候云再挡在前面就是碍事。**越远的淡得越晚**（2026-11-29）：贴着下缘的近云一拉近就让路；
 *  岛后面的晚一点；比岛还远的最后才淡——拉近的过程里近的一层层让开，远的托着，最后才交还给画里的云海。
 *  原先所有云一起淡，远云刚要显出「动得慢」就没了 */
export const cloudFade = (zoom, g) => !g || g.front ? 1 - 0.86 * smooth(0.012, 0.046, zoom)
  : g.reach > 1 ? 1 - 0.94 * smooth(0.030, 0.052, zoom) : 1 - 0.9 * smooth(0.020, 0.052, zoom);

/* 大气罩压多重：贴着下缘的近云 0.14，岛后面的 0.26（画里的云海约 0.30）；比岛还远的越远压得越重（最多约 0.56）——
 *  远处的云要化进画里的雾，才接得上画里的云海（2026-11-29） */
export const cloudHaze = g => g.front ? 0.14 : 0.26 - 0.42 * Math.min(0, g.depth);

/* 镜头离岛 r（全景机位上离岛 r0）时，离镜头 reach × r0 的那团云显得多大：镜头往前走，近的放大得快、远的慢，
 *  画相当于无穷远（只跟着视差微微放大，见 backdrop-model.paintK）。镜头都推到它背后了就是 0（不画） */
export const zoomFactor = (reach, r, r0) => { const d = reach * r0, dNow = d - (r0 - r); return dNow > 0.08 * r0 ? d / dNow : 0; };

/* 视角份：画在屏幕上挪一份（屏幕高的比例），这团云挪几份。正 = 和画同一个方向（岛后面的，比画近所以挪得少）；
 *  负 = 反方向（岛前面的）。贴着下缘的那几团上下挪得很轻，才不会整团跑出画面 */
/* depth 取负的是比岛还远的云：从 0.8 起往画的那一份（1）靠，最多到 0.8 + 0.2 × 1，不会超过画 */
const backFollow = depth => depth < 0 ? 0.8 + 0.2 * Math.min(1, -depth) : 0.8 - 0.4 * depth;
export const cloudFollow = (depth, front) => (front ? { x: -(0.3 + 0.25 * depth), y: -(0.12 + 0.12 * depth) } : { x: backFollow(depth), y: backFollow(depth) });

/* 一团云此刻在屏幕上的位置和大小。**只由现在的视角定**：cam 是 backdrop.js 每帧量的镜头离全景机位差了多少——
 *   par     画跟着视角挪了多少（followOf 的结果，已经缓动过）
 *   island  平移时岛在屏幕上挪了多少（屏幕高的比例，向右、向下为正）
 *   home.r  全景机位上镜头到岛的距离；r 是现在镜头到岛的距离
 * time 是秒，aspect 是宽高比。返回屏幕高的比例：cx、cy 是这团云的画在屏幕上的中心（x 在 0..aspect 附近、y 向下），w、h 是画的宽高。 */
export function cloudRect(g, cam, time, aspect) {
  const par = cam.par, K = paintK(aspect, par.zoom, paintAspectOf(aspect)), m = cloudFollow(g.depth, g.front);
  const view = { x: -par.x / K.x * aspect, y: -par.y / K.y };                 /* 画在屏幕上挪了多少（向右、向下为正） */
  const R0 = cam.home.r, d = g.reach * R0, dNow = d - (R0 - cam.r);          /* 镜头沿视线前进了 R0 − r，这团云离镜头就只剩 dNow */
  const f = zoomFactor(g.reach, cam.r, R0);                                   /* 镜头推进后它显得多大；镜头都推到它背后了就不画 */
  const ph = frac(g.seed * 0.6180339) * 6.2832, drift = 0.010 + 0.010 * g.depth;
  const h = g.size * f;                                                       /* 画的高（屏幕高的比例） */
  /* 全景机位上的位置（以屏幕中心为原点）：按镜头推进了多少放大；平移的份按远近跟着岛挪（近的挪得多）；
     再加上视角的份（画挪一份它挪 m 份）和一点缓慢的漂移 */
  const ox = (g.x - 0.5) * aspect, oy = g.y - (CLOUD_BASE - 0.5) * g.size - 0.5, kappa = f > 0 ? cam.r / dNow : 0;
  const cx = 0.5 * aspect + ox * f + cam.island.x * kappa + view.x * m.x + Math.sin(time * 0.05 + ph) * drift * 2;
  let base = 0.5 + (oy + (CLOUD_BASE - 0.5) * g.size) * f + cam.island.y * kappa + view.y * m.y + Math.sin(time * 0.08 + ph * 1.7) * drift * 0.6;   /* 云脚线此刻在屏幕高的哪儿 */
  if (g.front) base = Math.max(base, 1 - (1 - (g.y - 0.07)) * f);             /* 贴着下缘的云始终留在画面下缘 */
  return { cx, cy: base - (CLOUD_BASE - 0.5) * h, w: h * CLOUD_ASPECT, h, opacity: g.opacity * cloudFade(par.zoom, g) * (g.wide ? wideK(aspect) : 1) * (f > 0 ? 1 : 0) };
}

/* 三个时段的颜色各是一组「数字的数组」（可以嵌套）：按权重逐项混合、取整、夹在 0–255 */
const mixArr = (a, b, c, k) => Array.isArray(a) ? a.map((v, i) => mixArr(v, b[i], c[i], k)) : clamp(Math.round(a * k.day + b * k.dusk + c * k.night), 0, 255);

/* 把三个时段的颜色按权重混合：w 是三张画归一过的权重，pick 取某个时段的几组颜色。权重全是 0 时返回 null */
function mixTint(w, pick) {
  const b = blendWeights(w, { day: true, dusk: true, night: true });
  if (!b) return null;
  const d = pick('day'), u = pick('dusk'), n = pick('night'), out = {};
  for (const key in d) out[key] = mixArr(d[key], u[key], n[key], b);
  return out;
}

/* 油画下的颜色：tiers 是云海那四档云色（受光的顶 → 云底的影），base 是云块的底子，haze 是压在画上的那层雾。
 *  和画里的云海同一张调色板（backdrop-model.periodCloudColours）——云团和画里的云海才是一个调子 */
export const cloudTint = w => mixTint(w, p => periodCloudColours(p));

/* 水墨下的颜色：纸上的淡墨（backdrop-ink.inkCloud）。夜里纸是深色的，墨就是浅的——和 backdrop-ink 一致 */
export const cloudInkTint = w => mixTint(w, p => inkCloud(p));

/* ---------- 长相计划 ---------- */

/* 一团云的长相，照背景画里云海的画法（2026-11-27，用户：独立云层的绘制不好，要学背景画里的云）。
 * 画里的云海不是几个大云峰，而是一群又扁又小的「云块」密密地互相压着：2240×213 像素的一条带里 227 块，大约每 2100 平方像素一块；
 * 每块宽 16–190 像素、高是宽的 0.22–0.48 倍，是一行行钝头短笔压出来的（落笔在 backdrop-paint.js 的 makeCloudPainter，两边共用）。
 * 这里给一团独立的云撒同样的一群：
 * - 几个大的「云肚」定出轮廓——中间的高、两头的矮；云块撒在云肚里
 * - 档位大致跟着高度走：靠上的云块多受光（0 / 1 档），靠下的多背光（2 / 3 档），但只是偏一点——画里的云海档位是随机撒的，
 *   受光的云块和背光的云块到处都掺在一起，整片才透气。偏向大了，露在岛下面的那一大截（多数是云团的下半部）就成了一块灰
 * - 亮痕 / 暗线照画里的比例（每块云一道多），落在云块的上沿
 * - 云脚底下一排细长的横笔，接上画里的云海
 * 坐标和长度都存成画布宽高的比例（同画里的计划）；像素量以 512 高的画布为基准，按画布高缩放 */
export function planCloud(seed, W, H, flat) {
  flat = flat || 1;                                                          /* 云肚压扁到几成：远处的云是扁长的一条条 */
  const R = mulberry32((seed * 2654435761) >>> 0), u = H / 512;
  const baseY = CLOUD_BASE * H;
  const guides = [];
  const n = 3 + Math.floor(R() * 3);                                          /* 3–5 个云肚 */
  for (let i = 0; i < n; i++) {
    const t = n === 1 ? 0.5 : i / (n - 1), mid = 1 - Math.abs(t - 0.5) * 1.3; /* 中间的高、两头的矮 */
    const rx = (0.17 + R() * 0.07) * (0.8 + 0.35 * mid) * W, ry = (0.11 + R() * 0.05) * (0.7 + 0.45 * mid) * H * flat;
    /* 云肚整个留在画里（左右各留 4%）：贴图是方的，云要是顶到画的边上，那条边就是一条笔直的切口 */
    const gx = clamp((0.18 + 0.64 * t + (R() - 0.5) * 0.08) * W, rx * 1.12 + 0.04 * W, W - rx * 1.12 - 0.04 * W);
    guides.push({ x: gx, y: baseY - ry * 0.62 - (1 - mid) * 0.05 * H, rx, ry, w: Math.PI * rx * ry });
  }
  const total = guides.reduce((sum, g) => sum + g.w, 0);
  /* 云块的数目按云肚的面积定，密度和画里的云海差不多（那里大约每 2100 平方像素一块，再密一点——云肚互相叠着，实占的面积小） */
  const count = Math.max(Math.round(60 * flat), Math.min(190, Math.round(total / (1400 * u * u))));
  const blobs = [], hi = [];
  for (let i = 0; i < count; i++) {
    let pick = R() * total, g = guides[0];
    for (let j = 0; j < guides.length; j++) { if (pick < guides[j].w) { g = guides[j]; break; } pick -= guides[j].w; }
    const rx = (14 + Math.pow(R(), 1.6) * 170) * u, ryk = 0.22 + R() * 0.26, ry = rx * ryk;   /* 又扁又小：多数很小，少数大 */
    /* 撒在云肚里；云块整块（连笔伸出去的部分）要留在画里，不然左边或右边会被画边切直。最多重撒 8 次 */
    let ang = 0, rr = 0, px = g.x, py = g.y;
    for (let tries = 0; tries < 8; tries++) {
      ang = R() * 6.2832; rr = Math.sqrt(R());
      px = g.x + Math.cos(ang) * rr * g.rx * 0.92; py = g.y + Math.sin(ang) * rr * g.ry * 0.85;
      if (px - rx * 1.1 > 0.008 * W && px + rx * 1.1 < 0.992 * W) break;
    }
    px = clamp(px, rx * 1.1 + 0.008 * W, W - rx * 1.1 - 0.008 * W);
    const hgt = clamp((baseY - py) / (1.6 * g.ry), 0, 1), score = clamp(R() + (hgt - 0.5) * 0.36, 0, 1);
    const tier = score > 0.93 ? 0 : score > 0.55 ? 1 : score > 0.22 ? 2 : 3;   /* 档位的分界同画里 */
    blobs.push({ x: px / W, y: py / H, rx: rx / W, ryk, tier, a: 0.8 + R() * 0.2, s: R() });
    if (R() < 0.62) {
      const up = R() > 0.3;
      hi.push({ x: (px - rx * 0.3 + R() * rx * 0.5) / W, y: (py - ry * (0.15 + R() * 0.45)) / H, len: (26 + R() * 95) * u / W,
        lift: (up ? 3 + R() * 5 : -(2 + R() * 4)) * u / H, tilt: (R() - 0.5) * 2 * u / H, a: 0.16 + R() * 0.14, lw: (2 + R() * 4) * u / H, up });
    }
  }
  const wisps = [];
  for (let i = 0; i < 16; i++) wisps.push({ x: (0.14 + R() * 0.72) * W, len: (0.08 + R() * 0.2) * W, dy: (0.012 + R() * 0.09) * H,
    th: 2.5 + R() * 3.5, a: 0.10 + R() * 0.18, tilt: (R() - 0.5) * 0.012 * H, tier: R() < 0.5 ? 1 : 2 });
  return { seed, W, H, baseY, guides, blobs, hi, wisps };
}
