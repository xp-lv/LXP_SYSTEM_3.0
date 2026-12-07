/* ================= 二维水墨背景：计划 + 落笔（2026-11-26）==================
   方案 C「水墨留白」：纸底留白 + 几团缓慢晕开的墨 + 一条极淡的远山墨线。
   和油画共用同一条管线（Worker 里画、主线程退路、三时段交叉淡入），
   只是画法与配色换成单色系——背景退后，让岛成为唯一的重心。
   这里只算数、只碰 canvas，不碰 document / three；随机数全部来自种子。 */
import { mulberry32 } from '../utils.js';

/* 三个时段各一套单色：上排是纸 / 底，墨、淡墨、雾。
   夜把纸与墨对调——深底、浅墨，和油画夜里压低的方向一致。 */
const INK_PAL = {
  day:   { ground: [237, 231, 220], ink: [42, 42, 40],  wash: [107, 106, 102], mist: [201, 195, 184] },
  dusk:  { ground: [237, 225, 212], ink: [58, 47, 42],  wash: [122, 101, 92],  mist: [203, 183, 166] },
  night: { ground: [26, 25, 22],    ink: [216, 210, 196], wash: [138, 132, 122], mist: [58, 56, 51] }
};

const c8 = v => Math.max(0, Math.min(255, Math.round(v)));
const css = c => 'rgb(' + c8(c[0]) + ',' + c8(c[1]) + ',' + c8(c[2]) + ')';
const rgba = (c, a) => 'rgba(' + c8(c[0]) + ',' + c8(c[1]) + ',' + c8(c[2]) + ',' + Math.max(0, Math.min(1, a)) + ')';

/* 某个时段的纸色（十六进制）。env.js 拿它当水墨时的雾色：远处的云往纸色里淡，而不是往油画的天色里淡，
   纸上的留白才留得住（2026-11-27） */
export function inkPaper(period) {
  const g = (INK_PAL[period] || INK_PAL.day).ground;
  return (g[0] << 16) | (g[1] << 8) | g[2];
}

/* 水墨时二维云团的颜色（demo/clouds-model.js 的 cloudInkTint）：云在纸上是一团团淡墨——四档从受光的顶到云底的影，
 * 底子是纸和雾之间，大气罩就是纸色。纸浅的时候顶挨着纸、影往淡墨里走；夜里纸是深色的，倒过来——顶用淡墨、影挨着纸 */
export function inkCloud(period) {
  const p = INK_PAL[period] || INK_PAL.day;
  const into = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
  /* tiers 从受光的顶到云底的影 */
  const tiers = period === 'night'
    ? [into(p.wash, p.mist, 0.05), into(p.wash, p.mist, 0.35), into(p.wash, p.mist, 0.75), into(p.mist, p.ground, 0.5)]
    : [into(p.ground, p.mist, 0.3), into(p.ground, p.mist, 0.55), into(p.mist, p.wash, 0.3), into(p.mist, p.wash, 0.75)];
  return { tiers, base: into(p.ground, p.mist, period === 'night' ? 0.7 : 0.45), haze: p.ground.slice() };
}

/* 作画计划：墨团的位置、大小、浓淡，远山脊线，几道横向淡笔。
   坐标存成画面宽高的比例；随机数按固定次序取完，同种子同尺寸每次一样。 */
export function planInk(period, seed, W, H) {
  const pal = INK_PAL[period];
  if (!pal) throw new Error('未知时段：' + period);
  const R = mulberry32((seed ^ 0x9e3779b9) >>> 0);
  const night = period === 'night';

  const washes = [];
  for (let i = 0; i < 5; i++) {
    washes.push({
      x: 0.06 + R() * 0.88,
      y: 0.66 + R() * 0.30,
      rx: 0.20 + R() * 0.34,
      ry: 0.10 + R() * 0.18,
      a: (0.18 + R() * 0.20) * (night ? 0.8 : 1),
      c: i % 3 === 0 ? pal.wash : pal.ink
    });
  }

  const ridge = [];
  const steps = 28;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const v = 0.705 + Math.sin(t * 7.1 + 1.3) * 0.020 + Math.sin(t * 17.0 + 0.4) * 0.011 + (R() - 0.5) * 0.006;
    ridge.push([t, v]);
  }

  const strokes = [];
  for (let i = 0; i < 9; i++) {
    strokes.push({
      x: R() * 0.72,
      y: 0.655 + R() * 0.27,
      len: 0.14 + R() * 0.34,
      a: 0.04 + R() * 0.055,
      w: (1 + R() * 2) / 1024
    });
  }

  return { period, W, H, pal, night, washes, ridge, strokes, grain: 0.055 };
}

/* 纸面颗粒：一小块噪点铺满，叠加混合——很轻，只是让纸不是一张纯色块 */
function addGrain(ctx, alpha, W, H, createCanvas) {
  const tile = createCanvas(96, 96);
  const tctx = tile.getContext('2d');
  const img = tctx.createImageData(96, 96);
  const d = img.data, G = mulberry32(4471);
  for (let i = 0; i < d.length; i += 4) {
    const v = 128 + (G() - 0.5) * 64;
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

/**
 * 把一张水墨背景画到 canvas 上。
 * @param canvas   OffscreenCanvas 或 HTMLCanvasElement，尺寸必须是 plan.W × plan.H
 * @param plan     planInk 的结果
 * @param createCanvas (w, h) => canvas，只用来到一小块噪点贴片；缺省时跳过颗粒
 */
export function paintInk(canvas, plan, createCanvas) {
  const W = plan.W, H = plan.H, pal = plan.pal;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('拿不到 2d 上下文');

  ctx.fillStyle = css(pal.ground);
  ctx.fillRect(0, 0, W, H);

  /* 墨团：一朵朵径向晕开，中心浓、边上化进纸里 */
  plan.washes.forEach(w => {
    const x = w.x * W, y = w.y * H;
    const rx = Math.max(1, w.rx * W), ry = Math.max(1, w.ry * H);
    const r = Math.max(rx, ry);
    const rad = ctx.createRadialGradient(0, 0, 0, 0, 0, 1);
    rad.addColorStop(0, rgba(w.c, w.a));
    rad.addColorStop(0.55, rgba(w.c, w.a * 0.42));
    rad.addColorStop(1, rgba(w.c, 0));
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(rx, ry);
    ctx.fillStyle = rad;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  });

  /* 远山：一条很淡的墨带，脊线再压一道更淡的线 */
  const ridgePath = () => {
    ctx.beginPath();
    plan.ridge.forEach(([t, v], i) => {
      const x = t * W, y = v * H;
      if (i) ctx.lineTo(x, y); else ctx.moveTo(x, y);
    });
  };
  ridgePath();
  ctx.lineTo(W, H);
  ctx.lineTo(0, H);
  ctx.closePath();
  ctx.fillStyle = rgba(pal.wash, plan.night ? 0.10 : 0.12);
  ctx.fill();

  ridgePath();
  ctx.strokeStyle = rgba(pal.ink, plan.night ? 0.22 : 0.16);
  ctx.lineWidth = Math.max(1, H / 900);
  ctx.stroke();

  /* 几道横向淡笔：纸上的枯笔痕迹，靠近地平线才看得出 */
  ctx.lineCap = 'round';
  plan.strokes.forEach(s => {
    const x = s.x * W, y = s.y * H, len = s.len * W;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.lineTo(x + len, y + H * 0.002);
    ctx.strokeStyle = rgba(pal.ink, s.a);
    ctx.lineWidth = Math.max(1, s.w * H);
    ctx.stroke();
  });

  if (createCanvas) addGrain(ctx, plan.grain, W, H, createCanvas);
  return canvas;
}
