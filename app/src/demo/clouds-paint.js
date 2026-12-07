/* ================= 二维云团：落笔（2026-11-27）==================
   照着 clouds-model.planCloud 的计划，用 canvas 2D 画出一团云。**画法就是背景画里云海的画法**——
   不是另写一套像的，而是调同一段代码（backdrop-paint.js 的 makeCloudPainter）：一块云是一行行微微拱起的钝头短笔
   从下往上压出来的，行与行之间隔着一道影子，顶上再压一道亮脊；暗的云块先落、亮的压在上面；云顶的亮痕、云底的暗线
   是一枚枚收尖的短笔，最后画。（2026-11-27 第一版是另起的「一个云峰一层层往上叠」，粗台阶、大圆顶，和画里的云不是一回事。）
   和背景画不同的是：这里不画颜色，只画「明暗」和「档位」——每一笔是编码过的：红通道是这一笔的明暗（0.5–1.2），
   绿通道是档位（0–3，对应云海的四档云色）。不透明度是云的形状。颜色由贴到屏幕上的着色器按时段去染（clouds.js），
   所以一张画白天、黄昏、夜里都能用。
   云块之间先垫一层底子（画里云海的色带），云和云之间露出来的是它；云脚用一道竖向渐变隐进去，底下再拖一排细长的横笔。
   这里不掷没有种子的随机数（每一行的形状从计划里的种子来），不碰 document / three，
   在 Worker 里（OffscreenCanvas）和主线程上（HTMLCanvasElement）都能跑。 */
import { clamp } from '../utils.js';
import { makeCloudPainter, lens } from './backdrop-paint.js';

const TAU = Math.PI * 2;
/* 明暗 0.5–1.2 → 0–255；档位 0–3 → 0 / 85 / 170 / 255 */
const chan = (tone, tier) => [Math.round(clamp((tone - 0.5) / 0.7, 0, 1) * 255), Math.round(clamp(tier, 0, 3) * 85)];
const enc = (tone, tier) => { const c = chan(tone, tier); return 'rgb(' + c[0] + ',' + c[1] + ',0)'; };
const encA = (tone, tier, a) => { const c = chan(tone, tier); return 'rgba(' + c[0] + ',' + c[1] + ',0,' + clamp(a, 0, 1) + ')'; };

/**
 * 把一团云画到 canvas 上（编码过的明暗图：红是明暗、绿是档位，透明度是形状）。
 * @param canvas   OffscreenCanvas 或 HTMLCanvasElement，尺寸必须是 plan.W × plan.H
 * @param plan     clouds-model.planCloud(seed, W, H) 的结果
 */
export function paintCloud(canvas, plan) {
  const W = plan.W, H = plan.H, k = 1.1 * H / 512;          /* 一行至少多厚的基准，和背景画的 k（H / 1024）一个量级：笔的粗细才对得上 */
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('拿不到 2d 上下文');
  ctx.clearRect(0, 0, W, H);
  /* 底子：每个云肚填一块（档 1.5、明暗 0.92）。只填云肚的里圈——外沿留给云块的笔去定，轮廓才是笔堆出来的，不是一条光滑的弧 */
  ctx.fillStyle = enc(0.92, 1.5);
  plan.guides.forEach(g => {
    ctx.beginPath();
    ctx.ellipse(g.x, g.y, g.rx * 0.9, g.ry * 0.72, 0, 0, TAU);
    ctx.fill();
  });
  /* 云块按档位排序（暗的先落），每块的「云身」就是它的档号 */
  const order = plan.blobs.slice().sort((p, q) => p.tier - q.tier), bcol = order.map(b => [b.tier, 0, 0]);
  const onBlob = (x, y, tiers) => {
    let hit = -1;
    for (let i = 0; i < order.length; i++) {
      const b = order[i], dx = (x - b.x * W) / (b.rx * W * 1.08), dy = (y - b.y * H) / (b.rx * b.ryk * W * 1.08);
      if (b.tier < tiers && dx * dx + dy * dy <= 1) hit = i;
    }
    return hit;
  };
  makeCloudPainter({
    ctx, W, H, k, bcol, dim: 0,
    lit: () => 0,                                            /* 光径照到的那几笔只属于画里的云海 */
    cloudAt: (x, y, row, tiers) => { const i = onBlob(x, y, tiers); return i < 0 ? undefined : bcol[i]; },
    /* 一行的明暗、影子、亮脊照旧；亮痕是比所在云块更亮的一笔，暗线是更暗的一笔 */
    rowFill: (body, tone) => enc(tone, body[0]),
    toneFill: (body, f) => enc(f, body[0]),
    hiFill: (h, base, amount) => (h.up ? enc(1.08 + amount * 0.22, base ? base[0] : 1) : enc(0.86 - amount * 0.14, base ? base[0] : 3))
  }).paint(order, plan.hi);
  /* 云脚底下一排细长的横笔：接上画里的云海（和画里云海下面的那些横笔是一种东西） */
  plan.wisps.forEach(w => {
    const y = plan.baseY + w.dy, hl = w.len / 2;
    ctx.fillStyle = encA(0.90, w.tier, w.a);
    ctx.beginPath();
    lens(ctx, w.x - hl, y, w.x, y - 2 * k, w.x + hl, y + w.tilt, w.th * k, 0.4);
    ctx.fill();
  });
  /* 云脚：下半截的不透明度往下渐隐——云底不能是一条硬边，要化进画里的云海 */
  const fade = ctx.createLinearGradient(0, plan.baseY - 0.12 * H, 0, plan.baseY + 0.11 * H);
  fade.addColorStop(0, 'rgba(0,0,0,1)');
  fade.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.globalCompositeOperation = 'destination-in';
  ctx.fillStyle = fade;
  ctx.fillRect(0, 0, W, H);
  /* 左右两条边再各抹掉一窄条：贴图是方的，只要有一笔顶到画边，那条边就是一条笔直的切口。
     计划里已经让云块都留在画里，这一道是兜底 */
  const side = ctx.createLinearGradient(0, 0, W, 0);
  side.addColorStop(0, 'rgba(0,0,0,0)');
  side.addColorStop(0.015, 'rgba(0,0,0,1)');
  side.addColorStop(0.985, 'rgba(0,0,0,1)');
  side.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = side;
  ctx.fillRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'source-over';
  return canvas;
}
