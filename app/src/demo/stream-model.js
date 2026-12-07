/* ---------- 卫星岛溪流的形状（2026-12-01，纯计算、有单测）----------
   从石圈的缺口到岛沿的跌水口的一小段溪。这里只算形状——中线、宽度、水位、断面、白水的段落、石头该摆哪；
   floatingIsland.js 拿着去开水面、铺河岸带、摆石头。坐标是小岛自己的单位（半径 7）。不依赖 three、不碰 DOM。

   原先：一条 0.3 宽的淡蓝带子平铺在草上，边缘是折线锯齿，宽窄一律、一路匀速下降；泉眼是一块浅蓝圆片叠在溪流头上；
   草地的纹理透过八成透明的水面，像水里长着草；泡沫和水纹还在往源头上爬。现在：
   · 宽度：一道细的渗水从石圈缺口里冒出来，汇成源头潭（宽），往下两道浅滩（窄，各带一级小跌水），到了岛沿再敞开成一个跌口潭
   · 水位：一路往下，在两道浅滩处各跌一级
   · 断面：河床 → 一道陡的水边 → 沙岸 → 接回草地。地形按同一个断面挖；河岸带网格照着它铺出细的边
   · 白水：两处跌水和跌口潭最白，其余只有淡淡的水纹 */
const TAU = Math.PI * 2;
const bump = (u, c, w) => Math.exp(-((u - c) / w) * ((u - c) / w));
const smooth = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

export const STREAM_BANK = 0.10;     /* 水边到岸顶 */
export const STREAM_APRON = 0.30;    /* 水边到河岸带的外沿（接回草地） */

/**
 * @param o {theta:number 流向的方位角, ctrl:[[径向距离, 横向偏移]…] 中线的控制点（径向框架里）, y0, y1: 起终点水位, samples?:number}
 * @returns {{pts:Array, N:number, info:function, channelHeight:function, dir:{dx,dz,nx,nz}, hwMax:number,
 *            drops:Array, foam:Array, pool:{u}, lip:{u}, at:function(u)}}
 */
export function makeStream(o) {
  const th = o.theta, dx = Math.cos(th), dz = Math.sin(th), lx = -dz, lz = dx;   /* 径向框架：d 顺着流出岛的方向，l 横着 */
  /* 中线：控制点之间用 Catmull-Rom 的半拍插值（和原来 four 点 centripetal 的走向一致，采样密了边缘就不再锯齿） */
  const C = o.ctrl.map(c => ({ s: c[0], a: c[1] }));
  const r0 = C[0].s, r1 = C[C.length - 1].s;
  const lat = s => {
    let k = 0; while (k < C.length - 2 && s > C[k + 1].s) k++;
    const p0 = C[Math.max(0, k - 1)], p1 = C[k], p2 = C[k + 1], p3 = C[Math.min(C.length - 1, k + 2)];
    const t = Math.max(0, Math.min(1, (s - p1.s) / (p2.s - p1.s)));
    const m1 = (p2.a - p0.a) / 2, m2 = (p3.a - p1.a) / 2;                   /* Catmull-Rom 的切线（均匀参数） */
    const t2 = t * t, t3 = t2 * t;
    return (2 * t3 - 3 * t2 + 1) * p1.a + (t3 - 2 * t2 + t) * m1 + (-2 * t3 + 3 * t2) * p2.a + (t3 - t2) * m2;
  };
  /* 宽度（全宽）：源头潭（u 0.08，就在石圈的缺口里）、跌口潭（0.92）两处最宽；0.34 / 0.63 两道浅滩最窄；出口再收一点。
     起点收成一道细的渗水（×0.45，0.07 之内放开）：水从缺口里的地缝冒出来汇成潭，不是一条齐头的水带 */
  const width = u => (0.30 + 0.34 * bump(u, 0.08, 0.10) + 0.30 * bump(u, 0.92, 0.09) + 0.12 * bump(u, 0.48, 0.12)
    + 0.10 * bump(u, 0.76, 0.08) - 0.03 * bump(u, 0.34, 0.06) - 0.03 * bump(u, 0.63, 0.06)) * (0.45 + 0.55 * smooth(0, 0.07, u));
  /* 两级小跌水：各在一段很短的距离里跌 0.05 / 0.045；其余是匀速的缓坡 */
  const drops = [{ u: 0.34, du: 0.025, h: 0.05 }, { u: 0.63, du: 0.025, h: 0.045 }];
  const dropSum = drops.reduce((a, d) => a + d.h, 0);
  const level = u => {
    let y = o.y0 - (o.y0 - o.y1 - dropSum) * u;
    for (const d of drops) y -= d.h * smooth(d.u, d.u + d.du, u);
    return y;
  };
  /* 水深：潭里深，浅滩上浅 */
  const depth = u => Math.min(0.2, 0.07 + 0.13 * (bump(u, 0.08, 0.11) + bump(u, 0.48, 0.14) + bump(u, 0.76, 0.12) + bump(u, 0.92, 0.10)));

  const N = o.samples || 64, pts = [];
  for (let i = 0; i <= N; i++) {
    const u = i / N, s = r0 + (r1 - r0) * u, a = lat(s);
    pts.push({ u, s, x: dx * s + lx * a, z: dz * s + lz * a, hw: width(u) / 2, y: level(u), dep: depth(u), arc: 0 });
  }
  for (let i = 1; i <= N; i++) pts[i].arc = pts[i - 1].arc + Math.hypot(pts[i].x - pts[i - 1].x, pts[i].z - pts[i - 1].z);

  /* 第 i 个采样点的切向 / 横向 */
  const frame = i => {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(N, i + 1)];
    const tx = b.x - a.x, tz = b.z - a.z, l = Math.hypot(tx, tz) || 1;
    return { tx: tx / l, tz: tz / l, nx: -tz / l, nz: tx / l };
  };
  /* 任意 u 处的插值采样（给石头、泉眼、贴片用） */
  const at = u => {
    const f = Math.max(0, Math.min(N, u * N)), i = Math.floor(f), k = f - i, a = pts[i], b = pts[Math.min(N, i + 1)], F = frame(i);
    return { x: a.x + (b.x - a.x) * k, z: a.z + (b.z - a.z) * k, y: a.y + (b.y - a.y) * k, hw: a.hw + (b.hw - a.hw) * k, arc: a.arc + (b.arc - a.arc) * k, u, ...F };
  };

  /* 离 (x,z) 最近的中线采样点。先在径向框架里粗筛：离溪流带远的不用逐点算 */
  let reach = 0; for (const p of pts) reach = Math.max(reach, p.hw);
  const info = (x, z) => {
    const s = x * dx + z * dz, a = x * lx + z * lz;
    if (s < r0 - 0.6 || s > r1 + 0.3 || Math.abs(a) > 0.75) return { d: 9, y: o.y1, hw: 0.2, dep: 0.07, u: 1, i: N };
    let best = 0, bd = 1e9;
    for (let i = 0; i <= N; i++) { const p = pts[i], q = (x - p.x) * (x - p.x) + (z - p.z) * (z - p.z); if (q < bd) { bd = q; best = i; } }
    const p = pts[best];
    /* 起点再往里（上游）：离中线最近的是起点那一个点，光按距离算会挖出一个没有水的干盆——往里每走一个单位按 2.5 个单位算，
       洼地在起点后面很快收住，水像是从这道岸脚下冒出来的 */
    const up = Math.max(0, r0 - s);
    return { d: Math.sqrt(bd) + up * 2.5, y: p.y, hw: p.hw, dep: p.dep, u: p.u, i: best };
  };
  /* 断面：这一点（离中线 d、当地半宽 hw、水位 y）的地面该多高。lawn = 没挖过的草地高度 */
  const channelHeight = (si, lawn) => {
    const d = si.d, hw = si.hw, y = si.y;
    if (d > hw + STREAM_APRON) return lawn;
    const top = Math.min(lawn, y + 0.07);                 /* 岸顶比水高一点，但不高过草地 */
    if (d <= hw) {
      /* 出水口那一小段把床抬起来（0.965 之后）：水边压在岛沿上，河床跟着升到水面下一点，跌口不露一截干河床 */
      const lift = 0.85 * smooth(0.965, 0.995, si.u || 0);
      return y - 0.03 - si.dep * (1 - lift) * (1 - (d / hw) * (d / hw));                     /* 河床 */
    }
    if (d <= hw + STREAM_BANK) return (y - 0.03) + (top - (y - 0.03)) * smooth(0, 1, (d - hw) / STREAM_BANK);   /* 水边 */
    return top + (lawn - top) * smooth(0, 1, (d - hw - STREAM_BANK) / (STREAM_APRON - STREAM_BANK));            /* 沙岸 */
  };

  return {
    pts, N, info, channelHeight, at, frame, reach,
    dir: { dx, dz, lx, lz },
    drops,
    /* 白水的段落：跌水的下方一段最白，跌口潭整段都白（op = 那一层泡沫的不透明度） */
    foam: [{ u0: 0.335, u1: 0.45, op: 0.85 }, { u0: 0.625, u1: 0.74, op: 0.85 }, { u0: 0.88, u1: 1.0, op: 0.7 }],
    pool: { u: 0.08 },          /* 源头潭：泉眼的泡和涟漪在这儿 */
    lip: { u: 0.94 }            /* 跌口潭 */
  };
}
