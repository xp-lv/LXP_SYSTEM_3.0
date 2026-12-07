/* ================= 岛上小生命的纯计算（2026-11-25）==================
   鸟、云、水花、星星的「某一刻在哪、什么姿态」都在这里算：不碰 DOM / three，
   单测在 node 里直接跑。落成矩阵、着色器是 demo/island-life.js、island-water.js 的事。 */

/** 鸟的姿态：绕椭圆（rx ≠ rz 时是扁椭圆）飞行，随时间上下起伏。
 *  b = {cx, cz, rx, rz, h, ph, spd, bobA, bobF}
 *  朝向按速度方向算（原先是固定写死的 rotation.y = -angle，速度取负的鸟是倒着飞的）；
 *  倾斜按转向方向：朝左转就向左压。 */
export function birdPose(b, t) {
  const a = b.ph + t * b.spd;
  const x = b.cx + Math.cos(a) * b.rx;
  const z = b.cz + Math.sin(a) * b.rz;
  const y = b.h + Math.sin(t * b.bobF + b.ph) * b.bobA;
  const s = b.spd < 0 ? -1 : 1;
  const vx = -Math.sin(a) * b.rx * s, vz = Math.cos(a) * b.rz * s;
  return { x, y, z, yaw: Math.atan2(vx, vz), roll: -s * (b.roll || 0.2) };
}

/** 云的漂移：以 baseX 为中心、在 ±span 里循环（从一边出去、从另一边回来）。
 *  x 是当前位置，rel 是相对中心的位置。 */
export function driftWrap(x, baseX, span) {
  const w = 2 * span;
  let rel = (x - baseX + span) % w;
  if (rel < 0) rel += w;
  return baseX + rel - span;
}

/** 蝴蝶：围绕花丛（锚点）打转——两个不同频率的水平圈叠加，加上下起伏；朝向按速度方向。
 *  b = {x, y, z, r, h, f1, f2, ph}；y 是离地高度（锚点的地面高度另加） */
export function butterflyPose(b, t) {
  const p = b.ph, r = b.r;
  const fx = tt => Math.sin(tt * b.f1 + p) * r + Math.sin(tt * b.f2 * 0.63 + p * 2.1) * r * 0.45;
  const fz = tt => Math.cos(tt * b.f2 + p * 1.3) * r + Math.cos(tt * b.f1 * 0.71 + p) * r * 0.45;
  const x = b.x + fx(t), z = b.z + fz(t);
  const y = b.y + b.h * 0.5 + Math.sin(t * b.f1 * 1.7 + p) * b.h * 0.5;
  const e = 0.03;
  return { x, y, z, yaw: Math.atan2(fx(t + e) - fx(t - e), fz(t + e) - fz(t - e)) };
}

/** 水花沿河的位置（0 源头 → 1 跌水口）：t0 是出发点，speed 是每秒走全程的比例 */
export function foamT(t0, speed, t) {
  const v = (t0 + t * speed) % 1;
  return v < 0 ? v + 1 : v;
}

/** 水花在河上某处的透明度系数：源头与跌水口前后各淡出一段 */
export function foamAlpha(v, fadeIn, fadeOut) {
  const a = v / fadeIn, b = (1 - v) / fadeOut;
  return Math.max(0, Math.min(1, a, b));
}

/** 飘叶：第 seed 片叶在时刻 t 的下落进度 0→1 与之后的等待，返回 {fall, wait}
 *  fall 在 [0,1) 内是正在下落；wait>0 表示已落地、正在等下一次。周期 = fallT + waitT。 */
export function leafCycle(seed, t, fallT, waitT) {
  const period = fallT + waitT;
  const u = ((t + seed * 0.6180339887) % period + period) % period;
  return { fall: Math.min(1, u / fallT), wait: Math.max(0, u - fallT) };
}
