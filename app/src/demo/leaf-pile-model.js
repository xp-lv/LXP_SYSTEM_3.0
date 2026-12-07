/* ---------- 落叶堆的布局（2026-12-01，纯计算、有单测）----------
   今日页小岛上的落叶堆 = 本周之前的历史欠账。这里只算「每片叶子放在哪、朝哪、多大、取哪个色阶」，
   today.js 拿着结果去建网格。不依赖 three、不碰 DOM；随机数由调用方传进来（按欠账清单做种子），
   同一批欠账每次堆出来一个样。坐标是世界单位（1 个岛的单位约 41）。

   堆法（原先是一个光滑的深棕穹顶上撒一把枫叶星，像撒了糖针的巧克力蛋糕）：
   · 轮廓：三个鼓包摞成一堆，外沿随方位角带一点起伏
   · 铺法：叶子像瓦片，顺着堆面躺、叶尖朝坡下并搭在下一层上、叶柄那头微微翘起；大抵顺坡、左右歪开，另有四分之一横七竖八
   · 颜色：按埋的深浅分色阶——底下深褐 / 赭红，中段橙，顶上金黄
   · 散尾：下风一侧的草地上由密到稀拖出去一小段；顶上另铺一层乱朝向的，盖住放射状叶子中间的「花心」
   · 飘叶：几片从堆的上空落进堆里（2026-12-06 起：落点在堆里、起点就在落点旁边；原先从周树的树冠里起落、一路穿过枝干） */
const TAU = Math.PI * 2;

const norm = v => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const clamp01 = v => Math.max(0, Math.min(1, v));

/* 色阶（sRGB）：v = 这一点堆高的比例。整组往画里的暖褐靠，不用糖果色 */
const FAM = {
  deep: [0x5a2d1a, 0x6b3a1e, 0x4f2a18, 0x5e3320],
  mid: [0x9c4a22, 0xb25a24, 0xa8562a, 0x8f3d22, 0x7a3520],
  up: [0xc47a2c, 0xd08a34, 0xc96a2a, 0xbe6c28],
  top: [0xcf9438, 0xd8a244, 0xc98a34, 0xc08030]
};
const AIR_COLS = [0xd9a13e, 0xc96a2a, 0xe0b04a, 0xb85a24];

/* 叶堆的形状（以堆心为原点）：三个鼓包取最大值摞成一堆。hAt(x,z) = 这一点堆多高（0 = 不在堆上） */
function pileShape(Rb, H, rnd) {
  const ph1 = rnd() * TAU, ph2 = rnd() * TAU;
  const lobes = [{ x: 0, z: 0, r: 1, h: 1 }, { x: 0.12, z: 0.46, r: 0.68, h: 0.62 }, { x: -0.38, z: -0.22, r: 0.55, h: 0.48 }];
  const hAt = (x, z) => {
    let best = 0;
    for (let i = 0; i < lobes.length; i++) {
      const L = lobes[i], dx = x - L.x * Rb, dz = z - L.z * Rb, a = Math.atan2(dz, dx), d = Math.hypot(dx, dz);
      const r = L.r * Rb * (1 + 0.06 * Math.sin(2 * a + ph1 + i) + 0.04 * Math.sin(3 * a + ph2));   /* 外沿带一点起伏 */
      if (d < r) best = Math.max(best, L.h * H * Math.pow(1 - (d / r) * (d / r), 0.72));
    }
    return best;
  };
  return { hAt, lobes, reach: 1.4 * Rb };
}

/* 一片叶子的摆法（3×3，列主序，同 three 的 Matrix4.elements）：x 列 = 叶子的右，y 列 = 上，z 列 = 叶尖的方向 */
function leafBasis(n, f) {
  const r = norm(cross(n, f));
  return [r[0], n[0], f[0], r[1], n[1], f[1], r[2], n[2], f[2]];
}
/* 让一片叶子先绕自己的上下轴左右歪 yaw，再绕自己的左右轴低头 tilt（tilt > 0 = 叶尖那头往下、叶柄那头翘起：瓦片） */
function turnLeaf(m, yaw, tilt) {
  const r = [m[0], m[1], m[2]], n = [m[3], m[4], m[5]], f = [m[6], m[7], m[8]];
  const cy = Math.cos(yaw), sy = Math.sin(yaw);
  const r1 = [r[0] * cy - f[0] * sy, r[1] * cy - f[1] * sy, r[2] * cy - f[2] * sy];
  const f1 = [r[0] * sy + f[0] * cy, r[1] * sy + f[1] * cy, r[2] * sy + f[2] * cy];
  const ct = Math.cos(tilt), st = Math.sin(tilt);
  const n2 = [n[0] * ct + f1[0] * st, n[1] * ct + f1[1] * st, n[2] * ct + f1[2] * st];
  const f2 = [-n[0] * st + f1[0] * ct, -n[1] * st + f1[1] * ct, -n[2] * st + f1[2] * ct];
  return [r1[0], n2[0], f2[0], r1[1], n2[1], f2[1], r1[2], n2[2], f2[2]];
}

/**
 * 算一堆叶子的摆法。
 * @param o {count:number 欠账条数, rnd:function 随机数, ground:function(x,z) 地面高度, clamp:function(x,z)→[x,z] 落点约束,
 *            centre:[x,z] 堆心, heart:{x,z,hw,hh}|null 要让开的一块地（心形田）, treeH:number 周树的高度,
 *            airTop:?number 飘叶起落的高度（树冠盖到堆的上空时取枝干底下；不给 = 树高的 0.8）}
 *         clamp 对堆上和散尾的叶子都生效（落点约束，比如石圈内壁）
 * @returns {{size,Rb,H,lobes:Array,leaves:[Array,Array],air:Array,shadow:Object}}
 *   leaves[0] 阔叶、leaves[1] 窄叶；每片 {x,y,z,m:3×3,s:长度,col:sRGB 色值,b:明暗系数,heap:boolean 在堆上}
 */
export function planLeafPile(o) {
  const rnd = o.rnd;
  const size = Math.min(1, 0.55 + o.count * 0.06);        /* 欠得越多堆越大 */
  const Rb = 33 * size, H = 19 * size;                     /* 主鼓包的底半径 / 高 */
  const px = o.centre[0], pz = o.centre[1];
  const ground = o.ground;
  const shape = pileShape(Rb, H, rnd);
  const gauss = () => { const u = 1 - rnd(), v = rnd(); return Math.sqrt(-2 * Math.log(u)) * Math.cos(TAU * v); };
  const col = v => {
    const t = clamp01(v + (rnd() - 0.5) * 0.34), k = rnd();
    if (k < 0.05) return 0x8f2f2a;                          /* 几片深红的 */
    if (k < 0.09) return 0x9a8a3a;                          /* 几片才落下、还带绿的 */
    const fam = t < 0.22 ? FAM.deep : t < 0.52 ? FAM.mid : t < 0.8 ? FAM.up : FAM.top;
    return fam[Math.floor(rnd() * fam.length)];
  };
  const bright = () => 0.9 + rnd() * 0.2;                    /* 每片再亮一点暗一点 */
  const leaves = [[], []];
  const put = (kind, x, y, z, m, s, c, b, heap) => leaves[kind].push({ x, y, z, m, s, col: c, b, heap });

  /* 堆面：随机撒点，按坡度决定收不收（侧面密一点，缓的顶上也不许露底） */
  const nHeap = Math.round(Math.PI * Rb * Rb * 1.9 * 1.3 / 14.1);   /* 堆面的面积 × 重叠系数 ÷ 一片叶子的面积 */
  const e = 1.6;
  for (let tries = 0; tries < nHeap * 40 && leaves[0].length + leaves[1].length < nHeap; tries++) {
    const a = rnd() * TAU, d = Math.sqrt(rnd()) * shape.reach;
    const x = px + Math.cos(a) * d, z = pz + Math.sin(a) * d, h = shape.hAt(x - px, z - pz);
    if (h <= 0.3) continue;
    const gx = (shape.hAt(x - px + e, z - pz) - shape.hAt(x - px - e, z - pz)) / (2 * e);
    const gz = (shape.hAt(x - px, z - pz + e) - shape.hAt(x - px, z - pz - e)) / (2 * e);
    if (rnd() > 0.62 + 0.38 * Math.min(1, Math.hypot(gx, gz) * 1.5)) continue;
    const n = norm([-gx, 1, -gz]);
    let f = [-gx, 0, -gz];
    if (Math.hypot(f[0], f[2]) < 1e-6) f = [rnd() - 0.5, 0, rnd() - 0.5];      /* 顶上没有坡向：随便朝哪 */
    f = norm([f[0] - n[0] * dot(f, n), f[1] - n[1] * dot(f, n), f[2] - n[2] * dot(f, n)]);   /* 投到切平面上：叶尖朝坡下 */
    /* 大抵顺着坡、左右歪 ±34°；四分之一横七竖八——排得太齐像一朵菊花 */
    const yaw = rnd() < 0.25 ? rnd() * TAU : (rnd() - 0.5) * 1.2;
    const kind = rnd() < 0.3 ? 1 : 0, len = (6.5 + rnd() * 2.5) * size * (kind ? 1.12 : 1);
    const q = o.clamp(x + n[0] * 0.8, z + n[2] * 0.8);        /* 靠石圈那一侧的叶子被拦在石圈内壁以内：堆在墙脚，不钻进石头 */
    put(kind, q[0], ground(x, z) + h + n[1] * 0.8, q[1],
      turnLeaf(leafBasis(n, f), yaw, 0.16 + rnd() * 0.12), len, col(h / H), bright(), true);
  }

  /* 顶上：坡向说不清的地方单独铺一层乱朝向的叶子，不然放射状的叶子中间空出一个深色的「花心」 */
  const crowns = [[px, pz, 0.24 * Rb], [px + shape.lobes[1].x * Rb, pz + shape.lobes[1].z * Rb, 0.17 * Rb]];
  for (const cr of crowns) {
    const n = Math.round(cr[2] * cr[2] * Math.PI / 9);
    for (let i = 0; i < n; i++) {
      const a = rnd() * TAU, d = Math.sqrt(rnd()) * cr[2], x = cr[0] + Math.cos(a) * d, z = cr[1] + Math.sin(a) * d;
      const h = shape.hAt(x - px, z - pz);
      if (h <= 0) continue;
      const up = norm([(rnd() - 0.5) * 0.35, 1, (rnd() - 0.5) * 0.35]);
      let f = [rnd() - 0.5, 0, rnd() - 0.5];
      f = norm([f[0] - up[0] * dot(f, up), f[1] - up[1] * dot(f, up), f[2] - up[2] * dot(f, up)]);
      const kind = rnd() < 0.3 ? 1 : 0;
      put(kind, x, ground(x, z) + h + 0.9, z, leafBasis(up, f), (6 + rnd() * 2.5) * size, col(0.92), bright(), true);
    }
  }

  /* 散尾：下风一侧的草地上由密到稀拖出去不到一个岛的单位；不拖到要让它的那块地上 */
  const nSkirt = Math.round(28 * size + 12), heart = o.heart;
  for (let i = 0; i < nSkirt; i++) {
    const a = 1.25 + gauss() * 0.6, d = shape.reach * 0.98 - Math.log(1 - rnd()) * 12 * size;
    const p = o.clamp(px + Math.cos(a) * d, pz + Math.sin(a) * d);
    if (shape.hAt(p[0] - px, p[1] - pz) > 0.3) continue;
    if (heart && Math.abs(p[0] - heart.x) < heart.hw && Math.abs(p[1] - heart.z) < heart.hh) continue;
    const up = norm([(rnd() - 0.5) * 0.2, 1, (rnd() - 0.5) * 0.2]);
    let f = [rnd() - 0.5, 0, rnd() - 0.5];
    f = norm([f[0] - up[0] * dot(f, up), f[1] - up[1] * dot(f, up), f[2] - up[2] * dot(f, up)]);
    const kind = rnd() < 0.35 ? 1 : 0;
    put(kind, p[0], ground(p[0], p[1]) + 0.9, p[1], leafBasis(up, f), (6 + rnd() * 2.5) * size, col(0.12), bright() * 0.92, false);
  }

  /* 芯：只为填叶子之间的缝，比叶子壳缩进去一成。飘叶：从树冠上落进堆里 */
  const lobes = shape.lobes.map(L => {
    const lx = px + L.x * Rb, lz = pz + L.z * Rb;
    return { x: lx, y: ground(lx, lz) - 0.4, z: lz, rx: L.r * Rb * 0.88, ry: Math.max(1, L.h * H * 0.86), rz: L.r * Rb * 0.88 };
  });
  /* 芯：只为填叶子之间的缝，比叶子壳缩进去一成。飘叶：从堆的上空落进堆里（2026-12-06 改）。
     原先是离树轴 18–40 的树冠里起落、斜着飞 100 多个单位进堆：那一段正在树干和内膛的枝条里，叶子一路穿出来。
     现在起点就在落点旁边（半个堆半径以内），几乎是直着飘下来。o.airTop = 树冠盖到堆的上空时枝干底下的高度
     （today.js 量了传进来），给了就从那儿起落；没给照旧从树冠的高度（树高的 0.8）落 */
  const air = [], top = o.airTop != null ? o.airTop : ground(px, pz) + (o.treeH || 170) * 0.8;
  for (let i = 0; i < 4; i++) {
    const ex = px + (rnd() - 0.5) * Rb * 0.7, ez = pz + (rnd() - 0.5) * Rb * 0.6;   /* 落点在堆里 */
    const au = rnd() * TAU, ar = rnd() * Rb * 0.4;                                    /* 起点在落点旁边：飘下来带一道小弧 */
    air.push({ sx: ex + Math.cos(au) * ar, sz: ez + Math.sin(au) * ar, ex, ez, top,
      fallT: 5.5 + rnd() * 2.5, waitT: 2.5 + rnd() * 4, ph: rnd(), s: 7 + rnd() * 2, col: AIR_COLS[i % AIR_COLS.length] });
  }
  return { size, Rb, H, lobes, leaves, air,
    shadow: { x: px + 0.1 * Rb, z: pz + 0.06 * Rb, w: 3.3 * Rb, d: 2.8 * Rb } };
}

/** 一片飘着的叶子在时刻 t 的位置、朝向、大小（和 island-life 的飘叶一个路数：转着、晃着往下落，落进堆里缩没，歇一会儿再落）。
 *  @returns {{p:[x,y,z],r:[rx,ry,rz],s:number}} */
export function airLeafPose(L, t, groundY, H) {
  const T = L.fallT + L.waitT, u = ((t + L.ph * T) % T) / L.fallT;
  if (u >= 1) return { p: [L.sx, groundY - 6, L.sz], r: [0, 0, 0], s: 0 };
  const w = u * u * (3 - 2 * u), ph = L.ph * TAU;               /* 先缓、再快、落地前又缓 */
  return {
    p: [L.sx + (L.ex - L.sx) * w + Math.sin(t * 1.3 + ph) * 6 * u,
      L.top + (groundY + H * 0.6 - L.top) * u * (0.8 + 0.2 * u),
      L.sz + (L.ez - L.sz) * w + Math.cos(t * 1.1 + ph * 2) * 6 * u],
    r: [t * 1.7 + ph, t * 1.2 + ph * 2, Math.sin(t * 2.1 + ph) * 1.1],
    s: L.s * Math.min(1, (1 - u) / 0.12)                         /* 快落进堆里时缩没 */
  };
}
