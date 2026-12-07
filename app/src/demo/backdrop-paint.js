/* ================= 二维油画背景：落笔（2026-11-25）==================
   照着 backdrop-model.js 给的作画计划，用 canvas 2D 把画画出来——安静的写意油画：
    平涂的实色色阶打底、带着冷暖的实色宽笔和小笔（朝光的一侧亮脊、背光的一侧暗边，中间各拖一道鬃毛纹）、
    压暗的细线和顺着流场的亮筋、一行行钝头短笔堆出来的云（近大远小）、实心的盘加盘里半透明笔痕的月 / 日、
    落在云海上的光径、星（晕 + 几道很淡的弧 + 星芯）、竖向渐变的大气罩、画布颗粒。
   颜色一律是实色：计划里的不透明度 a 当作「往底色里调了多少」——落笔前先和这一行的底色调匀，再一笔压一笔，不靠晕染。
   落笔的开销主要在路径里的线段数（描线比填面贵），所以一笔只取几个点。
   这里不掷没有种子的随机数（鬃毛纹、云团一行的形状都从计划给的种子来；画布颗粒那一小块噪点种子固定），
   不碰 document / three，所以在 Worker 里（OffscreenCanvas）和主线程上（HTMLCanvasElement）都能跑。
   单位约定：计划里的位置是画面宽高的比例，长度和线宽是画面高的比例（已经除过 REF_H）——落笔时一律乘画面高 W / H，
   不要乘 k（k 只是给少数几个没除过的像素量换算用的）。 */
import { mulberry32 } from '../utils.js';
import { fieldVec, skyAt } from './backdrop-model.js';

const TAU = Math.PI * 2;
const REF_W = 2048, REF_H = 1024;       /* 基准尺寸：计划里的长度都以它换算 */
const LIGHT = [0.62, -0.78];            /* 光从右上来（屏幕坐标，y 向下） */
const MAX_P = 18, ROWS = 512, STALL = 0.45, CURVE = 0.75, TURN_R = 0.8;
/* 停笔的三条：STALL——流速掉到这个数以下（驻点，流场在这儿换方向）；CURVE——一步拐过这么多弧度；
 * TURN_R——中线弯到的半径比笔宽的这么多倍还小（笔比弯还宽，拖不动） */
/* 中线、它的法向和调色用的几个数组的暂存：笔和笔之间复用，落笔时就不分配内存 */
const PX = new Float64Array(MAX_P), PY = new Float64Array(MAX_P), NX = new Float64Array(MAX_P), NY = new Float64Array(MAX_P);
const FV = [0, 0];                     /* 流场在某一点的方向 */
let N = 0;                             /* 这一笔的中线上取了几个点 */
const COL = [0, 0, 0], TMP = [0, 0, 0], BASE = [0, 0, 0], GC = [0, 0, 0], TINT = [0, 0, 0], SP = [0, 0], SN = [0, 0];

const c8 = v => Math.max(0, Math.min(255, Math.round(v)));
const css = c => 'rgb(' + c8(c[0]) + ',' + c8(c[1]) + ',' + c8(c[2]) + ')';                 /* 实色 */
const rgba = (c, a) => 'rgba(' + c8(c[0]) + ',' + c8(c[1]) + ',' + c8(c[2]) + ',' + Math.max(0, Math.min(1, a)) + ')';   /* 不透明度夹在 0–1：超了整串颜色都是非法的，会被浏览器整句忽略（只有晕和星用） */
/* 底色 base 里调进 c，t 是调进去的份量；结果写进 out */
function mixInto(out, base, c, t) {
  out[0] = base[0] + (c[0] - base[0]) * t;
  out[1] = base[1] + (c[1] - base[1]) * t;
  out[2] = base[2] + (c[2] - base[2]) * t;
  return out;
}
/* c 的明暗乘 k，写进 TMP（只够当场拼一个颜色串） */
function shade(c, k) {
  TMP[0] = c[0] * k; TMP[1] = c[1] * k; TMP[2] = c[2] * k;
  return TMP;
}
/* 'rgba(r,g,b,a)' → [r, g, b, a]（计划里色带的颜色都是这种串） */
function parseCss(str) {
  const m = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(str);
  return m ? [+m[1], +m[2], +m[3], m[4] === undefined ? 1 : +m[4]] : [0, 0, 0, 1];
}

/* 顺着流场走一笔的中线：从 (x, y) 起，每 26 像素（基准尺寸）取一个点（最短 4 个、最长 16 个），拐得急的笔多取几个。
 * 流场在漩涡眼附近是绕着眼打转的，笔贴着眼过去中线就折回去、压成一面小旗、画成一道 V；驻点上流场又换了方向。
 * 所以笔拖不动的地方就停（见 STALL、CURVE、TURN_R）：宽笔离漩涡眼远远的就收，细笔能贴得近一些。
 * 点写进 PX / PY，各点的法向在 NX / NY，点数记在 N（停了笔就比原计划的少） */
function centerline(x, y, len, width, W, H, k) {
  let n = Math.max(4, Math.min(16, Math.round(len / (26 * k)))), m = n;
  const rMin = width * TURN_R;
  for (let pass = 0; pass < 2; pass++) {
    const step = len / (n - 1);
    fieldVec(x / W, y / H, FV);
    let px = x, py = y, pa = FV[0], turn = 0;
    PX[0] = x; PY[0] = y;
    px += Math.cos(pa) * step; py += Math.sin(pa) * step * 0.8;
    PX[1] = px; PY[1] = py;
    m = 2;
    for (let i = 2; i < n; i++) {
      const speed = fieldVec(px / W, py / H, FV), a = FV[0];
      const d = Math.abs(Math.atan2(Math.sin(a - pa), Math.cos(a - pa)));   /* 这一步拐了多少 */
      if (speed < STALL || d > CURVE || step / (2 * Math.sin(d * 0.5) || 1e-9) < rMin) break;
      px += Math.cos(a) * step;
      py += Math.sin(a) * step * 0.8;
      PX[i] = px; PY[i] = py;
      turn += d; pa = a;
      m = i + 1;
    }
    if (pass || n >= MAX_P || turn <= 0.5) break;
    n = Math.min(MAX_P, n + Math.ceil(turn * 3));
  }
  N = m;
  for (let i = 0; i < m; i++) {
    const i0 = Math.max(0, i - 1), i1 = Math.min(m - 1, i + 1), tx = PX[i1] - PX[i0], ty = PY[i1] - PY[i0], d = Math.sqrt(tx * tx + ty * ty) || 1;
    NX[i] = -ty / d; NY[i] = tx / d;
  }
}

/* 起笔收笔收一点：两头收到 0.3 */
const taper = t => Math.min(1, 0.3 + t * 4.5) * Math.min(1, 0.3 + (1 - t) * 4.5);

/* 中线上小数下标 u 处的点，沿法向偏 o：点写进 SP、单位法向写进 SN */
function pointAt(u, o) {
  const i = Math.max(0, Math.min(N - 2, u | 0)), fr = u - i;
  const nx = NX[i] * (1 - fr) + NX[i + 1] * fr, ny = NY[i] * (1 - fr) + NY[i + 1] * fr, d = Math.sqrt(nx * nx + ny * ny) || 1;
  SN[0] = nx / d; SN[1] = ny / d;
  SP[0] = PX[i] + (PX[i + 1] - PX[i]) * fr + SN[0] * o;
  SP[1] = PY[i] + (PY[i + 1] - PY[i]) * fr + SN[1] * o;
}

/* 沿中线从 t0 到 t1 的一截，整体往法向偏 off（两头跟着收尖）：取 4 个点接在当前路径上 */
function offsetLine(ctx, off, t0, t1) {
  for (let j = 0; j < 4; j++) {
    const t = t0 + (t1 - t0) * j / 3;
    pointAt((N - 1) * t, off * taper(t));
    if (j) ctx.lineTo(SP[0], SP[1]); else ctx.moveTo(SP[0], SP[1]);
  }
}

/* 中线整条（挪 dx、dy）接在当前路径上 */
function polyPath(ctx, dx, dy) {
  ctx.moveTo(PX[0] + dx, PY[0] + dy);
  for (let i = 1; i < N; i++) ctx.lineTo(PX[i] + dx, PY[i] + dy);
}

/* 一枚两头收尖的短笔（画刀压出来的小笔触）：沿着过 (x0, y0)、(x2, y2)、拱到控制点 (x1, y1) 的二次曲线铺开，最宽处 lw。
 * blunt 是两头留多宽（0.14 收成尖的，0.45 是钝圆的头）。只往当前路径里加点——设颜色、填，都由调用的人来 */
const LENS = [0.14, 0.74, 0.97, 0.97, 0.74, 0.14];
export function lens(ctx, x0, y0, x1, y1, x2, y2, lw, blunt) {   /* 导出给二维云团（clouds-paint.js）堆云峰用 */
  const r = lw * 0.5;
  for (let s = 0; s < 2; s++) {
    for (let q = 0; q < 6; q++) {
      const j = s ? 5 - q : q, t = j / 5, u = 1 - t;
      const tx = 2 * (u * (x1 - x0) + t * (x2 - x1)), ty = 2 * (u * (y1 - y0) + t * (y2 - y1)), d = Math.sqrt(tx * tx + ty * ty) || 1;
      const o = r * Math.max(blunt, LENS[j]) * (s ? 1 : -1), px = u * u * x0 + 2 * u * t * x1 + t * t * x2, py = u * u * y0 + 2 * u * t * y1 + t * t * y2;
      if (q) ctx.lineTo(px - ty / d * o, py + tx / d * o); else ctx.moveTo(px - ty / d * o, py + tx / d * o);
    }
  }
  ctx.closePath();
}

/* 一笔实色的宽笔：笔身是两头收尖的实色色块，朝光的一侧一道亮脊、背光的一侧一道暗边（颜料堆起来的厚度），
 * 中间各拖一道短一截的细纹当鬃毛。base 是这一行底色的 [r, g, b]；s 是计划给的种子（0–1），纹的位置、长短全从它来。 */
function brushStroke(ctx, x, y, len, width, c, a, s, W, H, k, base) {
  centerline(x, y, len, width, W, H, k);
  const hw = width * 0.5 * Math.min(1, (N - 1) / 3);   /* 刚起笔就停了的笔（驻点上）跟着缩短变细，不成一粒药丸 */
  const body = mixInto(COL, base, c, Math.min(1, a * 1.25)), lit = css(shade(body, 1.1)), dk = css(shade(body, 0.88));
  /* 笔身：一块两头收尖的实色色块（最短也取 4 个点） */
  const m = Math.max(4, N);
  ctx.beginPath();
  for (let j = 0; j < m; j++) {
    pointAt((N - 1) * j / (m - 1), -hw * taper(j / (m - 1)));
    if (j) ctx.lineTo(SP[0], SP[1]); else ctx.moveTo(SP[0], SP[1]);
  }
  for (let j = m - 1; j >= 0; j--) {
    pointAt((N - 1) * j / (m - 1), hw * taper(j / (m - 1)));
    ctx.lineTo(SP[0], SP[1]);
  }
  ctx.closePath();
  ctx.fillStyle = css(body);
  ctx.fill();
  const G = mulberry32((s * 4294967296) >>> 0), wide = width > 28 * k;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  /* 亮脊、暗边：贴着两侧的边，随笔宽走；哪一侧朝光按这一笔中点的方向定。
   * 2026-11-26：原来 1.2 / 0.76 的明暗在每道宽笔边上都描一条实心的亮线暗线，几千笔叠起来就是一层碎白。
   * 现在只留 1.1 / 0.88 的一线微差、再细一点——厚薄还在，天空不再发花 */
  pointAt((N - 1) * 0.5, 0);
  const side = SN[0] * LIGHT[0] + SN[1] * LIGHT[1] >= 0 ? 1 : -1;          /* 朝光的那一侧 */
  ctx.lineWidth = Math.max(1.1 * k, width * 0.13);
  for (let q = 0; q < 2; q++) {
    ctx.strokeStyle = q ? dk : lit;
    ctx.beginPath();
    offsetLine(ctx, (q ? -0.44 : 0.4) * hw * side, 0.1, 0.9);
    ctx.stroke();
  }
  /* 鬃毛纹：细，偏亮偏暗各一道，起止都短一截 */
  ctx.lineWidth = Math.max(1, width * (wide ? 0.05 : 0.07));
  for (let q = 0; q < 2; q++) {
    const g0 = G(), g1 = G(), g2 = G();
    ctx.strokeStyle = css(shade(body, q ? 0.74 : 1.16));
    ctx.beginPath();
    offsetLine(ctx, (q ? -(0.22 - g0 * 0.06) : 0.18 - g0 * 0.06) * hw * side, g1 * 0.45, 0.55 + g2 * 0.45);
    ctx.stroke();
  }
}
/* 平涂色带：上下两沿都有点抖，像一笔刷过去 */
function paintBand(ctx, yTop, thickness, amp, color, phase, W, H) {
  const steps = 26, k = H / REF_H, span = W + 80 * k, x0 = -40 * k;
  ctx.beginPath();
  ctx.moveTo(x0, yTop + Math.sin(phase) * amp + Math.sin(phase * 1.7) * amp * 0.45);
  for (let i = 1; i <= steps; i++) {
    ctx.lineTo(x0 + (i / steps) * span, yTop + Math.sin(i * 0.82 + phase) * amp + Math.sin(i * 2.3 + phase * 1.7) * amp * 0.45);
  }
  for (let i = steps; i >= 0; i--) {
    const w = Math.sin(i * 0.82 + phase + 1.9) * amp * 0.8 + Math.sin(i * 2.7 + phase) * amp * 0.4;
    ctx.lineTo(x0 + (i / steps) * span, yTop + thickness + w);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

/* 打底的色带，解析好的颜色：[上沿, 下沿, [r, g, b, a]]。天空的色阶在前，云海的色带在后 */
function bandList(plan) {
  const S = plan.sea, out = plan.bands.map(b => [b.y, b.y + b.th, parseCss(b.color)]);
  out.push([S.first[0], S.first[0] + S.first[1], parseCss(S.first[3])]);
  S.bands.forEach(b => out.push([b[0], b[0] + b[1], parseCss(b[3])]));
  return out;
}

/* 第 y 行（画面高的比例）的颜色：天色渐变，压上色带表里前 count 条盖住这一行的色带，写进 out */
function rowColor(plan, bands, count, y, out) {
  const c = skyAt(plan.sky, y);
  let r = c[0], g = c[1], b = c[2];
  for (let j = 0; j < count; j++) {
    if (y < bands[j][0] || y >= bands[j][1]) continue;
    const bc = bands[j][2];
    r += (bc[0] - r) * bc[3]; g += (bc[1] - g) * bc[3]; b += (bc[2] - b) * bc[3];
  }
  out[0] = r; out[1] = g; out[2] = b;
  return out;
}

/* 底色表：照打底的次序把每一行最上面的颜色重算一遍，记成 ROWS 行。
 * 笔触落下去之前按起点所在的行取底色，和自己的颜色调成实色。 */
function baseRows(plan, bands) {
  const out = new Float32Array(ROWS * 3), c = [0, 0, 0];
  for (let i = 0; i < ROWS; i++) {
    rowColor(plan, bands, bands.length, (i + 0.5) / ROWS, c);
    out[i * 3] = c[0]; out[i * 3 + 1] = c[1]; out[i * 3 + 2] = c[2];
  }
  return out;
}

/* 第 y 行（画面高的比例）的底色，写进 BASE */
function baseAt(rows, y) {
  const i = Math.max(0, Math.min(ROWS - 1, (y * ROWS) | 0)) * 3;
  BASE[0] = rows[i]; BASE[1] = rows[i + 1]; BASE[2] = rows[i + 2];
  return BASE;
}

/* 星：一点淡淡的晕、绕着星芯的几道短弧（笔痕）、实色的星芯。不画光刺——那是「闪光贴纸」感。
 * 2026-11-27 修了两处单位：半径该乘画面高（原先乘的是 k ≈ 1，八颗星的半径成了 0.02 像素，一颗都看不见）；
 * 弧的线宽在计划里除了 REF_H，这里该乘回画面高（原先没乘，细到看不见） */
function drawStar(ctx, s, k, alpha, W, H) {
  if (alpha <= 0) return;
  const x = s.x * W, y = s.y * H, rad = s.rad * H;
  const glow = ctx.createRadialGradient(x, y, 0, x, y, rad * 2.1);
  glow.addColorStop(0, 'rgba(255,246,214,' + 0.24 * alpha + ')');
  glow.addColorStop(0.45, 'rgba(255,228,158,' + 0.08 * alpha + ')');
  glow.addColorStop(1, 'rgba(255,222,140,0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(x, y, rad * 2.1, 0, TAU);
  ctx.fill();
  ctx.lineCap = 'round';
  /* 几道弧是晕里的笔痕：离星芯远一点、又淡又细。2026-11-27：原先紧贴着星芯、又粗又亮，六道连成一圈断环，像「加载中」 */
  s.arcs.forEach(a => {
    ctx.beginPath();
    ctx.arc(x, y, rad * (1.6 + (a.rr - 1.05) * 1.8), a.a0, a.a0 + a.arc);
    ctx.strokeStyle = 'rgba(255,236,190,' + a.alpha * alpha * 0.13 + ')';
    ctx.lineWidth = a.lw * H * 1.2;
    ctx.stroke();
  });
  /* 星芯：中间实、边上化开 */
  const core = ctx.createRadialGradient(x, y, 0, x, y, rad * 0.62);
  core.addColorStop(0, 'rgba(255,250,228,' + 0.95 * alpha + ')');
  core.addColorStop(0.55, 'rgba(255,246,214,' + 0.75 * alpha + ')');
  core.addColorStop(1, 'rgba(255,238,190,0)');
  ctx.fillStyle = core;
  ctx.beginPath();
  ctx.arc(x, y, rad * 0.62, 0, TAU);
  ctx.fill();
}

/* 月亮或太阳：一团柔开的暖光 + 一个实心的盘 + 盘里几道半透明的弧。
 * 2026-11-26：去掉实心圆盘上的三截暗边和外面一圈放射光刺（亮得像舞台聚光灯）。
 * 2026-11-27：盘原先只有五六成不透明，盘上的弧却是不透明的实色、还贴着边——看上去是一圈断环，像「加载中」的转圈。
 * 现在盘画实（九成多），弧改成半透明的宽笔、留在盘里头，压不出边；边沿照旧用径向渐变收到透明 */
function drawCelestial(ctx, c, W, H, k, rows) {
  const x = c.x * W, y = c.y * H, rad = c.rad * H;
  const d = c.disc, lit = [d[0][1], d[0][2], d[0][3]], mid = [d[1][1], d[1][2], d[1][3]], dk = [d[2][1], d[2][2], d[2][3]];
  /* 晕从盘心就开始（盘随后盖上去），内圈不留台阶 */
  const halo = ctx.createRadialGradient(x, y, 0, x, y, rad * c.spread);
  c.halo.forEach(s => halo.addColorStop(s[0], 'rgba(' + s[1] + ',' + s[2] + ',' + s[3] + ',' + s[4] * 0.55 + ')'));
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(x, y, rad * c.spread, 0, TAU);
  ctx.fill();
  /* 盘：受光的一侧（右上）略偏亮色，边沿渐变收掉。再往旁边错开一点补一笔——两笔叠出来，轮廓不是正圆 */
  const discAt = (ox, oy) => {
    const g = ctx.createRadialGradient(x + ox - rad * 0.18, y + oy - rad * 0.2, rad * 0.1, x + ox, y + oy, rad);
    g.addColorStop(0, rgba(lit, d[0][4]));
    g.addColorStop(0.62, rgba(mid, d[1][4]));
    g.addColorStop(0.84, rgba(mid, d[1][4] * 0.72));
    g.addColorStop(1, rgba(dk, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.arc(x + ox, y + oy, rad, 0, TAU);
    ctx.fill();
  };
  const a0 = c.rings.length ? c.rings[0].a0 : 0;
  discAt(0, 0);
  discAt(Math.cos(a0) * rad * 0.07, Math.sin(a0) * rad * 0.07);
  ctx.lineCap = 'round';
  c.rings.forEach(r => {
    ctx.beginPath();
    ctx.arc(x, y, rad * r.rr, r.a0, r.a0 + r.span);
    ctx.strokeStyle = rgba(r.lit ? lit : dk, r.a);
    ctx.lineWidth = rad * r.lw;
    ctx.stroke();
  });
  /* 边上一圈略深的色：颜料的边，不是描出来的线 */
  ctx.beginPath();
  ctx.arc(x, y, rad * 0.84, 0, TAU);
  ctx.strokeStyle = rgba(dk, 0.2);
  ctx.lineWidth = rad * 0.1;
  ctx.stroke();
  c.rays.forEach(r => {
    ctx.beginPath();
    ctx.moveTo(x + Math.cos(r.ang) * rad * r.r0, y + Math.sin(r.ang) * rad * r.r0);
    ctx.lineTo(x + Math.cos(r.ang) * rad * r.r1, y + Math.sin(r.ang) * rad * r.r1);
    ctx.strokeStyle = css(mixInto(TMP, baseAt(rows, (y + Math.sin(r.ang) * rad * r.r1) / H), r.warm ? c.warm : c.cool, Math.min(1, r.a * 1.25)));
    ctx.lineWidth = rad * r.lw;
    ctx.stroke();
  });
  c.arcs.forEach(a => {
    ctx.beginPath();
    ctx.arc(x, y, rad * a.rr, a.a0, a.a0 + a.arc);
    ctx.strokeStyle = rgba(mixInto(TMP, baseAt(rows, (y + Math.sin(a.a0 + a.arc * 0.5) * rad * a.rr) / H), a.c, Math.min(1, a.a * 1.25)), a.a);
    ctx.lineWidth = a.lw * k;
    ctx.stroke();
  });
}
/* 画布颗粒：一小块噪点铺满，叠加混合——像颜料落在有织纹的画布上 */
function addCanvasGrain(ctx, alpha, W, H, createCanvas) {
  const tile = createCanvas(128, 128);
  const tctx = tile.getContext('2d');
  const img = tctx.createImageData(128, 128);
  const d = img.data, G = mulberry32(9137);
  for (let i = 0; i < d.length; i += 4) {
    const v = 128 + (G() - 0.5) * 96;
    d[i] = v; d[i + 1] = v; d[i + 2] = v; d[i + 3] = 255;
  }
  tctx.putImageData(img, 0, 0);
  const pat = ctx.createPattern(tile, 'repeat');
  if (!pat) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.globalCompositeOperation = 'overlay';
  ctx.fillStyle = pat;
  ctx.fillRect(0, 0, W, H);
  ctx.restore();
}

/* ---------- 云海的公共画法（2026-11-27）----------
   背景画里的云海和独立的二维云团（clouds-paint.js）共用这一段——用户要的是「学背景画里云的画法，迁移到独立云层」，
   所以不是另写一套像的，而是同一份代码。一块云的几何全在这里，颜色交给 S 里的三个函数给。S：
     ctx、W、H、k        画布和像素比例（k 是「一行至少多厚」的基准，背景画里是 H / REF_H）
     bcol[i]            第 i 块云（按 order 的次序）的「云身」——背景画里是颜色，二维云团里是档号
     lit(x, y)          这一点被光径照到多少（够不着返回 0）；照亮时把光的颜色写进 GC
     cloudAt(x, y, row, tiers)   (x, y) 上那一块云的云身，没有云返回 undefined
     dim                夜里云海压暗多少（亮痕跟着减）
     rowFill(body, tone, g, gc)  一行笔身的 fillStyle；tone 是这一行的明暗（顶上约 1.1、底下约 0.8），g 是被光照到多少
     toneFill(body, factor)      把云身提亮 / 压暗之后的 fillStyle（行与行之间的影子、顶上的亮脊）
     hiFill(h, base, amount)     云顶亮痕 / 云底暗线的 fillStyle：base 是落笔处的云身，amount 是该往 h.c 里调多少 */
export function makeCloudPainter(S) {
  const { ctx, W, H, k, bcol, lit, cloudAt, dim } = S;
  /* 一块云：一行行微微拱起的钝头短笔，从最底下的一行往上压 */
const paintBlob = (b, i) => {
  const rx = b.rx * W, ry = rx * b.ryk, x = b.x * W, y = b.y * H, body = bcol[i], G = mulberry32((b.s * 4294967296) >>> 0);
  const nRows = Math.max(3, Math.min(8, Math.round(ry / (5 * k)))), sh = Math.max(1.5 * k, Math.min(4 * k, ry * 0.14));   /* 大的云多几行：行细一点，才像一笔笔堆出来的 */
  for (let j = nRows - 1; j >= 0; j--) {
    const v = (j + 0.5) / nRows, dy = ry * 1.6 * (v - 0.5), half = rx * Math.sqrt(Math.max(0, 1 - (dy / ry) * (dy / ry)));
  /* 2026-11-27：每一行的长短和左右挪动都放大一档——原先行行都对齐、长短相近，堆出来是一个端正的半圆，一排等大的半圆像蒜瓣。
     顶行和底行的明暗也拉开一点（1.10 → 0.80），亮脊只留在最上面一两行 */
  const th = Math.max(3.5 * k, 2.3 * ry / nRows) * (0.8 + G() * 0.4), L = half * (0.72 + G() * 0.26) * (0.84 + 0.16 * v), cx = x + (G() - 0.5) * rx * 0.34;
  const arch = th * (0.35 + G() * 0.5), yc = y + dy, tone = 1.10 - 0.30 * v * v + (G() - 0.5) * 0.04, g = lit(cx / W, yc / H), tilt = (G() - 0.5) * 0.16;
  const fill = S.rowFill(body, tone, g, GC);
  const parts = rx > 40 * k ? 2 : 1, os = sh * (0.5 + v), shadow = S.toneFill(body, 0.94 - 0.12 * v);
  for (let q = 0; q < parts; q++) {
    const h = parts > 1 ? L * (0.5 + G() * 0.12) : L, mx = parts > 1 ? cx + (q ? 1 : -1) * half * 0.45 : cx;
    const yl = yc + tilt * (mx - h - cx), yr = yc + tilt * (mx + h - cx);   /* 这一行随手一压，两头不在一条水平线上 */
    ctx.fillStyle = shadow;                                          /* 这一行压在下一行上的影子 */
    ctx.beginPath();
    lens(ctx, mx - h - os * 0.7, yl + os, mx - os * 0.7, yc - arch * 2 + os, mx + h - os * 0.7, yr + os, th, 0.3);
    ctx.fill();
    ctx.fillStyle = fill;
    ctx.beginPath();
    lens(ctx, mx - h, yl, mx, yc - arch * 2, mx + h, yr, th, 0.3);
    ctx.fill();
    if (tone > 1.05) {                                               /* 受光的最上面一两行再压一道亮脊：堆起来的颜料顶上受光 */
        ctx.fillStyle = S.toneFill(body, Math.min(1.08, tone * 1.02));
        ctx.beginPath();
        lens(ctx, mx - h * 0.9, yl - th * 0.3, mx, yc - th * 0.3 - arch * 2, mx + h * 0.9, yr - th * 0.3, th * 0.24, 0.3);
        ctx.fill();
      }
    }
  }
};
  /* 云顶硬边亮痕、云底硬边暗线，都是一枚收尖的短笔。
   * 颜色从落笔处那块云（或者云海的底色）出发——亮痕调亮，暗线往深里调，是云的影子，不是黑杠 */
const hiLine = (h, tiers) => {
  const x = h.x * W, y = h.y * H, len = h.len * W;
  ctx.fillStyle = S.hiFill(h, cloudAt(x + len * 0.5, y - h.lift * H * 0.5, h.y, tiers), (h.up ? Math.min(1, h.a * 1.25) * (1 - dim * 0.5) : h.a * 0.75) * 0.6);
  ctx.beginPath();
  lens(ctx, x, y, x + len * 0.5, y - h.lift * H * 1.4, x + len, y + h.tilt * H, h.lw * H * 1.15, 0.3);
  ctx.fill();
};
  return {
    paintBlob, hiLine,
    /* 落笔的次序：暗的云先落，云底的暗线压在暗云上；亮的云再压上去（亮云顶上就不横着黑杠）；云顶的亮痕最后画 */
    paint(order, hi) {
      order.forEach((b, i) => { if (b.tier < 2) paintBlob(b, i); });
      hi.forEach(h => { if (!h.up) hiLine(h, 2); });
      order.forEach((b, i) => { if (b.tier >= 2) paintBlob(b, i); });
      hi.forEach(h => { if (h.up) hiLine(h, 4); });
    }
  };
}

/**
 * 把一张画画到 canvas 上。
 * @param canvas   OffscreenCanvas 或 HTMLCanvasElement，尺寸必须是 plan.W × plan.H
 * @param plan     backdrop-model.planPainting 的结果
 * @param createCanvas (w, h) => canvas，只用来到一块 128×128 的噪点贴片；缺省时跳过颗粒
 */
export function paintBackdrop(canvas, plan, createCanvas) {
  const W = plan.W, H = plan.H, k = H / REF_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('拿不到 2d 上下文');
  const bands = bandList(plan), nSky = plan.bands.length, rows = baseRows(plan, bands);

  const base = ctx.createLinearGradient(0, 0, 0, H);
  plan.sky.forEach(s => base.addColorStop(s[0], s[1]));
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, W, H);

  /* 天空：一道道平涂的实色色阶，色阶之间留着硬边 */
  plan.bands.forEach(b => paintBand(ctx, b.y * H, b.th * H, b.amp * H, b.color, b.phase, W, H));

  /* 大笔把色阶抹开，小笔一道道顺着流场压上去 */
  plan.flow.forEach(s => brushStroke(ctx, s.x * W, s.y * H, s.len * H, s.width * H, s.c, s.a, s.s, W, H, k, baseAt(rows, s.y)));
  plan.dabs.forEach(s => brushStroke(ctx, s.x * W, s.y * H, s.len * H, s.width * H, s.c, s.a, s.s, W, H, k, baseAt(rows, s.y)));

  /* 漩涡：2026-11-26 起天空不再画漩涡（模型里 plan.vortex 恒为空），这里只留线帽设置给下面的亮筋用 */
  ctx.lineCap = 'round';

  plan.dark.forEach(s => brushStroke(ctx, s.x * W, s.y * H, s.len * H, s.width * H, s.c, s.a, s.s, W, H, k, baseAt(rows, s.y)));

  /* 亮筋：顺着流场的浅笔，底下垫一道很轻的暗影。2026-11-26：影子从 0.7 降到 0.3、贴得更近，
   * 不然每一道亮筋都顶着一道硬黑边，是另一层「碎」的来源 */
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  plan.ridge.forEach(s => {
    const lw = s.lw * H, base = baseAt(rows, s.y);
    centerline(s.x * W, s.y * H, s.len * H, lw, W, H, k);
    const body = mixInto(COL, base, s.c, Math.min(1, s.a * 1.25));
    ctx.lineWidth = lw;
    ctx.strokeStyle = css(mixInto(TMP, base, s.sh, 0.3));
    ctx.beginPath();
    polyPath(ctx, lw * 0.3, lw * 0.4);
    ctx.stroke();
    ctx.strokeStyle = css(body);
    ctx.beginPath();
    polyPath(ctx, 0, 0);
    ctx.stroke();
  });

  /* 云海：三条色带是半透明色（demo 原值）。厚涂不靠晕染：取每条色带正中那一行、连它自己压上去之后的颜色，调成实色刷 */
  const S = plan.sea, seaBands = [S.first, ...S.bands];
  seaBands.forEach((b, i) => {
    paintBand(ctx, b[0] * H, b[1] * H, b[2] * k, css(rowColor(plan, bands, nSky + i + 1, b[0] + b[1] * 0.5, COL)), b[4], W, H);
  });
  /* 云团：暗的先落、亮的压在上面。每块云是一行行微微拱起来的钝头短笔压出来的（画刀一层层往上堆），不是一张椭圆贴纸：
   * 每行的颜色往这块云身的颜色里调——顶上的行亮（受光面），底下的行暗（背光面），行与行之间是硬边。
   * 云身是往这一行的底色里调 t（夜里离月亮越远压得越暗），浓淡再抖一点；调好的颜色按落笔的次序记在 BCOL 里——
   * 云顶的亮痕、云底的暗线、暖边和光径落在哪块云上，就往那块云的颜色里调。
   * 从最底下的一行往上压：每一行先把自己的影子压在底下那一行上，再压笔身——上一行的下沿盖在下一行上，行与行之间隔着一道影子
   * （顶上的行影子浅，云脚的影子深），云才浮在云海上。光径、暖边照到的那几行再往它们的暖色里调 */
  const order = S.blobs.slice().sort((p, q) => p.tier - q.tier), bcol = order.map(b => mixInto([0, 0, 0], baseAt(rows, b.y), b.c, b.t * (0.94 + (b.a - 0.8) * 0.6)));
  const cel = plan.celestial, seaTop = S.first[0] - 0.01, edge = p => 1 - Math.abs(p.off) * 1.6;
  /* 光照到一种底色上该往哪儿调，写进 TINT：光的本色提亮；底色偏蓝就多往白里调（蓝的补色是黄，生黄调进蓝里发灰绿）——蓝云上是银白，紫云上是金黄 */
  const litTint = (light, base) => {
    const w = Math.min(0.75, Math.max(0, (base[2] - base[0]) * 0.01));
    TINT[0] = light[0] * 1.3 * (1 - w) + 255 * w; TINT[1] = light[1] * 1.3 * (1 - w) + 255 * w; TINT[2] = light[2] * 1.3 * (1 - w) + 255 * w;
    return TINT;
  };
  /* 照亮云的那几笔：光径落在云海上的短笔、几笔暖色的云边（份量轻些）。横着伸多远 hl、竖着照多高 vr（都按基准尺寸换成归一化的坐标）、最浓 g */
  const LIGHTS = plan.path.filter(p => p.y >= seaTop).map(p => ({ x: p.x, y: p.y, c: p.c, g: Math.min(1, p.a * 1.4) * edge(p), hl: p.len * 0.3 * REF_H / REF_W + 0.01, vr: p.lw * 0.9 + 8 / REF_H }))
    .concat(S.warm.map(w => ({ x: w.x + w.len * 0.38, y: w.y, c: w.c, g: Math.min(1, w.a * 1.25) * 0.6, hl: w.len * 0.6 + 0.02, vr: w.lw * 0.85 + 8 / REF_H })));
  const LX0 = LIGHTS.reduce((m, l) => Math.min(m, l.x - l.hl), Infinity), LX1 = LIGHTS.reduce((m, l) => Math.max(m, l.x + l.hl), -Infinity);
  const LY0 = LIGHTS.reduce((m, l) => Math.min(m, l.y - l.vr), Infinity), LY1 = LIGHTS.reduce((m, l) => Math.max(m, l.y + l.vr), -Infinity);
  /* (x, y)（归一化）离哪一笔近就照亮多少，颜色记进 GC；够不着返回 0 */
  const lit = (x, y) => {
    let g = 0;
    if (x < LX0 || x > LX1 || y < LY0 || y > LY1) return g;
    for (let i = 0; i < LIGHTS.length; i++) {
      const p = LIGHTS[i], fx = 1 - Math.abs(x - p.x) / p.hl, fy = 1 - Math.abs(y - p.y) / p.vr;
      if (fx > 0 && fy > 0 && fx * fy * p.g > g) { g = fx * fy * p.g; GC[0] = p.c[0]; GC[1] = p.c[1]; GC[2] = p.c[2]; }
    }
    return g;
  };
  /* (x, y) 上最后落下的那块云（只算 tier 比 tiers 低的）的下标，没有云返回 -1；落在云上的笔该往它的颜色里调，落不到云上就用第 row 行的底色 */
  const onCloud = (x, y, tiers) => {
    let hit = -1;
    for (let i = 0; i < order.length; i++) {
      const b = order[i], dx = (x - b.x * W) / (b.rx * W * 1.08), dy = (y - b.y * H) / (b.rx * b.ryk * W * 1.08);
      if (b.tier < tiers && dx * dx + dy * dy <= 1) hit = i;
    }
    return hit;
  };
  const cloudAt = (x, y, row, tiers) => { const i = onCloud(x, y, tiers); return i < 0 ? baseAt(rows, row) : bcol[i]; };
  /* 云团和亮痕 / 暗线的画法搬到了模块级的 makeCloudPainter（和二维云团共用）；这里只给它背景画的颜色：
     行的颜色是云身按这一行的明暗调过的实色，被光径照到的行再往光的颜色里调 */
  makeCloudPainter({
    ctx, W, H, k, bcol, lit, cloudAt, dim: S.dim,
    rowFill: (body, tone, g, gc) => css(g > 0 ? mixInto(COL, shade(body, tone * (1 + 0.35 * g)), litTint(gc, body), Math.min(0.8, g) * (tone > 1 ? 0.8 : 0.45)) : shade(body, tone)),
    toneFill: (body, f) => css(shade(body, f)),
    hiFill: (h, base, amount) => css(mixInto(TMP, base, h.c, amount))
  }).paint(order, S.hi);
  /* 几笔暖色的云边，跟月亮 / 太阳接上：照到的那几行云已经在上面调暖了，这里只在云海的底子上补一笔亮的，落在云上就压得很轻 */
  S.warm.forEach(w => {
    const x = w.x * W, y = w.y * H, hl = w.len * W * 0.38, on = onCloud(x + hl, y, 4), base = on < 0 ? baseAt(rows, w.y) : bcol[on];
    ctx.fillStyle = css(mixInto(TMP, base, litTint(w.c, base), Math.min(1, w.a * 1.25) * (on < 0 ? 0.8 : 0.4)));
    ctx.beginPath();
    lens(ctx, x, y, x + hl, y - 4 * k, x + hl * 2, y + 1 * k, w.lw * H * 1.6, 0.4);
    ctx.fill();
  });

  plan.stars.forEach(s => drawStar(ctx, s, k, plan.starAlpha, W, H));
  drawCelestial(ctx, plan.celestial, W, H, k, rows);

  /* 光径：天上那一段是顺着流场的短笔，被月 / 日照亮了一些，离光径中线越远越淡——横着一档档的就像梯子；
   * 云海上那一段是一条条横着的暖色钝头短笔（水面碎光那种短而厚的笔），落在云上就往那块云的颜色里调（暗云上压得轻些）。
   * 月亮 / 太阳的盘面上不画（整张画挖掉这个圆再落笔） */
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, 0, W, H);
  ctx.arc(cel.x * W, cel.y * H, cel.rad * H * 1.06, 0, TAU);
  ctx.clip('evenodd');
  plan.path.forEach(p => {
    const x = p.x * W, y = p.y * H, len = p.len * H;
    if (p.y < seaTop) {
      fieldVec(x / W, y / H, FV);
      const dx = Math.cos(FV[0]) * len * 0.5, dy = Math.sin(FV[0]) * len * 0.4, lift = p.lift * H, base = baseAt(rows, p.y);
      ctx.fillStyle = css(mixInto(TMP, base, litTint(p.c, base), Math.min(1, p.a * 1.4) * 0.6 * edge(p)));
      ctx.beginPath();
      lens(ctx, x - dx, y - dy - lift * 0.5, x, y - lift, x + dx, y + dy - lift * 0.5, p.lw * H * 1.3, 0.14);
      ctx.fill();
      return;
    }
    /* 云海上那一段：一条条横着的暖色钝头短笔。2026-11-27：光的颜色直接往底色里调——原先先乘 1.3 提亮，
       奶白的日光一提就成了纯白，落在浅色的云上等于没画（实测日月正下方的云海只比别处亮 2–18 级，色相没有差别）。
       落在背光的云上最看得出来，落在受光的亮云上压得轻；笔也放长一些 */
    const on = onCloud(x, y - p.lift * H * 0.5, 4), base = on < 0 ? baseAt(rows, p.y) : bcol[on], hl = len * 0.5;
    const w = on < 0 ? 0.9 : 0.36 + order[on].tier * 0.12;
    ctx.fillStyle = css(mixInto(TMP, base, p.c, Math.min(0.85, p.a * 1.5) * edge(p) * w));
    ctx.beginPath();
    lens(ctx, x - hl, y + p.dy0 * H, x, y - p.lift * H, x + hl, y + p.dy1 * H, p.lw * H * 1.7, 0.4);
    ctx.fill();
  });
  ctx.restore();

  /* 大气罩：最后压一层薄雾，云盖的高光和云底的死黑一起收掉，背景退到岛后面。
     2026-11-27：只压云海带，天空留得很淡——原先整张画一视同仁压两成多，颜色和笔触一起没了 */
  if (plan.haze) {
    const hz = plan.haze, g = ctx.createLinearGradient(0, 0, 0, H);
    hz.y.forEach((yy, i) => g.addColorStop(yy, rgba(hz.c, hz.a[i])));
    ctx.fillStyle = g;
    ctx.fillRect(0, 0, W, H);
  }

  if (createCanvas) addCanvasGrain(ctx, plan.grain, W, H, createCanvas);
  return canvas;
}
