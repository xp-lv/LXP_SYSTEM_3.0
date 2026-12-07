import THREE from '../three.js';
import { mergeTubes, addTubeSway, addHangSway, addHangLeafSway, addInstSway, tubePhase, makeCloudShadow } from './island-fx.js';
import { buildIslandLife } from './island-life.js';
import { buildIslandBody } from './island-body.js';
import { buildIslandWater } from './island-water.js';
import { ISLAND_PALETTE as PAL } from './island-palette.js';
import { mulberry32 } from './core.js';
import { growRootNet } from './roots-model.js';
import { makeStream, STREAM_BANK, STREAM_APRON } from './stream-model.js';   /* 卫星岛溪流的形状（纯计算，有单测） */
import { planCliffDecor } from './island-body.js';

/* ================= Floating island scenery (ported from demo) =================
   静态造景：主浮岛 + 小卫星岛 + 草/花/石/根/藤/泉水/瀑布 + 云海 + 鸟。
   不含装饰树；任务树仍由 app 的 ez-tree 管线种植。
   天空、昼夜、夕阳、星星仍由 app 的 demo/env.js 负责。
   R0 为世界岛半径；demo 原岛半径 21.5，构建后整体等比缩放。
   ===================================================================== */

const ACTIVE_BODIES = [];
/* 岛底老根的那套（壁面表、根网的布局、每一节的轴线）：每座岛一份，按 env.key 取（主岛 "main"、卫星岛 "mini"）。只算一次：
   壁面是固定的，树变了重建岛时不用重算（见「古根」那一段）。2026-11-30 之前是三个模块级变量，只有主岛能用 */
const rootCaches = new Map();
function rootCache(env) { let c = rootCaches.get(env.key); if (!c) { c = {}; rootCaches.set(env.key, c); } return c; }
/* 审计用（2026-11-30，用户：审计一下大岛上的穿模）：每次建造时把画出来的根、根须、藤的轴线（岛的单位坐标）和半径留一份，
   回归脚本拿去对着岩壁网格、岩台、石钟逐点核。只读，不影响画面 */
const rootTubesCache = [], vineTubesCache = [], miniTubesCache = [];
export function rootTubes() { return rootTubesCache; }
export function miniTubes() { return miniTubesCache; }   /* 卫星岛的根（2026-11-30），坐标是 root 组的单位（含小岛的偏移） */
/* 审计 / 调试用：每一节根的轴线在壁面坐标里的位置、离光滑壁面多远、脚印里石头最高多少 */
export function rootAxisDebug() {
  const env = lastRootEnv, C = rootCaches.get("main"); if (!env || !C || !C.axes) return null;
  const S = cliffShape(env);
  return C.axes.list.map(ax => ({ kind: ax.kind, head: ax.head, uv: ax.uvs, c: ax.c, r: ax.radii, lift: ax.lift,
    prot: ax.uvs.map(q => S.protrusion(q[0], q[1])), lip: ax.uvs.map(q => S.lip(q[0], q[1])) }));
}
let lastRootEnv = null;
/* 审计 / 调试用：壁面上 (θ, t) 处真壁面的点、光滑面的点、表里记的凸出量 */
export function cliffProbe(theta, t) {
  const env = lastRootEnv; if (!env) return null;
  const real = new THREE.Vector3(), sm = new THREE.Vector3();
  env.cliffPoint(theta, t, real); env.cliffPoint(theta, t, sm, true);
  return { real: real.toArray(), smooth: sm.toArray(), prot: cliffShape(env).protrusion(theta, t) };
}
export function vineTubes() { return vineTubesCache; }
/* 回归脚本用：根网的统计（几个节点、几节、几个梢、长了几轮），顺便看看每一层各多少 */
export function rootNetStats() {
  const C = rootCaches.get("main"); if (!C || !C.net) return null;
  const net = C.net, byPass = {}, drawn = { chains: 0, nodes: 0 };   /* drawn：实际画出来的中等根（7 个点以上的）有几根、共几个点 */
  net.chains.forEach(c => { byPass[c.pass] = (byPass[c.pass] || 0) + 1; if (c.pass > 0 && c.points.length >= 7) { drawn.chains++; drawn.nodes += c.points.length; } });
  const rByPass = {};
  net.nodes.r.forEach((r, i) => { const k = net.nodes.pass[i]; rByPass[k] = rByPass[k] || { min: 9, max: 0 }; rByPass[k].min = Math.min(rByPass[k].min, r); rByPass[k].max = Math.max(rByPass[k].max, r); });
  return Object.assign({}, net.stats, { chainsByPass: byPass, radiusByPass: rByPass, drawn });
}

/* 崖壁装饰的摆位（岩台、石钟、晶簇、岩层棱）：和 island-body 同一份（种子 5309 和 buildIslandBody 的 seed 是同一个数）——
   它照着摆，根照着让（2026-11-30）。放在模块级、只算一次：藤那一段（在建造器里排在根之前）就要问根头在哪儿，
   放在建造器里的话那时常量还没初始化 */
let decorCache = null;
function cliffDecorPlan(fbm, riverEndTheta) { return decorCache || (decorCache = planCliffDecor(5309, fbm, riverEndTheta)); }
/* 这儿不长根：跌水口底下；岩台那一圈（下半截三道，石台探出壁面半个到一个多岛的单位，细根抬不过去，索性不长）；
   石钟和晶簇的根上（方位上 21.5·Δθ、高度上 16·Δt 换成岛的单位） */
function rootBlocked(th, t, env) {
  const cliffDecor = () => cliffDecorPlan(env.fbm, env.riverEndTheta);
  th = th % (Math.PI * 2); if (th < 0) th += Math.PI * 2;   /* 不用 wrapTh：藤那一段在这之前就会调到这儿，那个常量还没初始化 */
  if (env.blocked) return env.blocked(th, t);              /* 别的岛（卫星岛）自己给禁区 */
  if (t < 0.3 && Math.abs(env.angDiff(th, env.riverEndTheta)) < 0.2) return true;
  if (Math.abs(t - 0.6) < 0.045 || Math.abs(t - 0.76) < 0.045 || Math.abs(t - 0.9) < 0.04) return true;
  for (let i = 0; i < cliffDecor().stalactites.length; i++) {
    const st = cliffDecor().stalactites[i];
    if (Math.abs(env.angDiff(th, st.theta)) * 21.5 < 1.6 && Math.abs(t - st.t) * 16 < 1.2) return true;
  }
  for (let i = 0; i < cliffDecor().crystals.length; i++) {
    const c = cliffDecor().crystals[i];
    if (Math.abs(env.angDiff(th, c[0])) * 21.5 < 1.0 && Math.abs(t - c[1]) * 16 < 0.8) return true;
  }
  return false;
}
/* 从壁面上的 uv 出发、在三维里走了 step，落回「光滑壁面」上离目标最近的点（返回 [θ, t]，投不回去返回 null）。
   不能用空间角反推：真壁面在岛底那一头整体横向漂了两三个单位（driftX/driftZ），参数角和空间角差着，反推出来的点永远差一截——
   原先中等根就是这样长成一截一截的短刺、还空转。先用这一点上的局部度量（切向量）估一个参数步，再做几轮高斯–牛顿修正。
   两座岛共用（2026-11-30）：以前写在 planRootNet 里 */
function wallProjector(env) {
  const wrap = (a) => { a = a % (Math.PI * 2); return a < 0 ? a + (Math.PI * 2) : a; };
  const P0 = new THREE.Vector3(), A0 = new THREE.Vector3(), B0 = new THREE.Vector3(), E1 = new THREE.Vector3(), E2 = new THREE.Vector3();
  return (uv, step) => {
    let th = wrap(uv[0]), t = uv[1];
    env.cliffPoint(th, t, P0, true);
    const qx = P0.x + step[0], qy = P0.y + step[1], qz = P0.z + step[2];
    const metric = () => {
      env.cliffPoint(wrap(th + 0.01), t, A0, true);
      env.cliffPoint(th, Math.min(1, t + 0.004), B0, true);
      E1.set((A0.x - P0.x) / 0.01, (A0.y - P0.y) / 0.01, (A0.z - P0.z) / 0.01);     /* ∂/∂θ */
      E2.set((B0.x - P0.x) / 0.004, (B0.y - P0.y) / 0.004, (B0.z - P0.z) / 0.004);  /* ∂/∂t */
    };
    metric();
    const a11 = E1.dot(E1), a12 = E1.dot(E2), a22 = E2.dot(E2), det = a11 * a22 - a12 * a12 || 1e-9;
    const d1 = step[0] * E1.x + step[1] * E1.y + step[2] * E1.z, d2 = step[0] * E2.x + step[1] * E2.y + step[2] * E2.z;
    th += (a22 * d1 - a12 * d2) / det; t += (a11 * d2 - a12 * d1) / det;
    for (let k = 0; k < 5; k++) {
      t = Math.max(0, Math.min(0.985, t)); th = wrap(th);
      env.cliffPoint(th, t, P0, true);
      metric();
      const rx = qx - P0.x, ry = qy - P0.y, rz = qz - P0.z, b11 = E1.dot(E1), b12 = E1.dot(E2), b22 = E2.dot(E2), dd = b11 * b22 - b12 * b12 || 1e-9;
      const s1 = rx * E1.x + ry * E1.y + rz * E1.z, s2 = rx * E2.x + ry * E2.y + rz * E2.z;
      th += (b22 * s1 - b12 * s2) / dd; t += (b11 * s2 - b12 * s1) / dd;
    }
    t = Math.max(0, Math.min(0.985, t)); th = wrap(th);
    env.cliffPoint(th, t, P0, true);
    if (Math.hypot(qx - P0.x, qy - P0.y, qz - P0.z) > 1.2 * (env.scale || 1)) return null;   /* 离壁面太远：投不回去 */
    return [th, t];
  };
}
/* 根网的布局：柱子的走向和中等根的出发点由人定，中等根怎么走交给 roots-model 的空间填充。
   根头在跌水口之后的一段弧上均匀铺开，盘绕的方向朝离开跌水口的那一边，一路不会撞上跌水口。
   自己带随机数和临时向量：藤那一段（在这之前）就要问它根头在哪儿，哪儿都能调 */
function planRootNet(env) {
  const rt = mulberry32(20261203);
  const TAU = Math.PI * 2, MAIN = 5, NPT = 26;
  const wrap = (a) => { a = a % TAU; return a < 0 ? a + TAU : a; };
  const P0 = new THREE.Vector3(), A0 = new THREE.Vector3(), B0 = new THREE.Vector3(), E1 = new THREE.Vector3(), E2 = new THREE.Vector3();
  const trunks = [], mains = [], heads = [];
  const a0 = env.riverEndTheta + 0.42, a1 = env.riverEndTheta + TAU - 0.42 - 1.0;
  for (let i = 0; i < MAIN; i++) {
    const th = a0 + (a1 - a0) * ((i + 0.5) / MAIN) + (rt() - 0.5) * 0.2;
    const r0 = 1.4 + rt() * 0.3, deep = i % 2 === 0, tEnd = deep ? 0.84 + rt() * 0.05 : 0.56 + rt() * 0.2;   /* 根头粗 1.4–1.7（2026-11-30 按调研重做：原 1.7–2.2；粗细改成连续的级联以后柱子不用那么粗，中间档由岔枝和中等根补上） */
    const sweep = 0.55 + rt() * 0.35, amp = 0.06 + rt() * 0.08, waves = 1 + Math.floor(rt() * 2), ph = rt() * 6.283;
    /* 蜿蜒：方位上一路扫过 sweep 弧度，中间再弯 1–2 个弯。
       根头从岛沿的土唇底下钻出来：t 0.2 ≈ 岛沿下 2.3 个岛的单位。原先是 0.14（1.4 个单位），根头鼓粗的那一段顶出了草皮
       （审计：103° 的根头是草地上一个空心的树桩） */
    const path = (u) => [th + sweep * Math.pow(u, 0.9) + Math.sin(u * Math.PI * waves + ph) * amp, 0.2 + (tEnd - 0.2) * u];
    const pts = [];
    for (let k = 0; k < NPT; k++) pts.push(path(k / (NPT - 1)));
    /* 梢收到根头的 0.28 / 0.24：面积一路线性收下去，半径是一条缓缓收细的曲线（roots-model） */
    trunks.push({ points: pts, rMax: r0, rMin: r0 * (deep ? 0.28 : 0.24) });
    mains.push(trunks.length - 1); heads.push(th);
    /* 岔枝：半路分出来，同一个方向盘但慢一些——和母枝之间留出一道越来越宽的空当，中等根往里长 */
    const nb = 1 + (rt() < 0.5 ? 1 : 0);
    for (let b = 0; b < nb; b++) {
      const ub = 0.3 + rt() * 0.15 + b * 0.3, bp = path(ub), k0 = Math.round(ub * (NPT - 1)), bpt = 14;
      /* 岔枝一开始就往旁边走（u^0.75）：原先 0.2–0.5 弧度匀速扫出去，岔枝有半条贴在母枝身上 */
      const bsweep = 0.35 + rt() * 0.35, tEndB = Math.min(0.86, bp[1] + 0.25 + rt() * 0.15);
      const bpath = (u) => [bp[0] + bsweep * Math.pow(u, 0.75) + Math.sin(u * Math.PI + ph + 1.3) * amp * 1.2, bp[1] + (tEndB - bp[1]) * u];
      const bpts = [];
      for (let k = 0; k < bpt; k++) bpts.push(bpath(k / (bpt - 1)));
      /* 岔枝的根头 = k × 母枝在分叉点上的粗细（k 0.5–0.62，按位置定、不另抽随机数）：原先固定 0.46 × 母枝的根头 */
      trunks.push({ points: bpts, k: 0.5 + 0.12 * ((i * 0.37 + b * 0.61) % 1), rMin: 0.14 + 0.05 * b, from: [mains[i], k0] });
    }
  }
  /* 中等根的出发点：柱子身上每隔三节一个（从第六节起：再往上贴近岛沿，壁面的法线朝上，根钻出来会朝上翘），加上岛沿上柱子之间 */
  const seeds = [];
  for (const m of mains) {
    const pts = trunks[m].points;
    for (const k of [6, 9, 12, 15, 18, 21]) if (k < pts.length - 2) seeds.push({ th: pts[k][0], t: pts[k][1], from: [m, k] });
  }
  /* 岛沿上柱子之间每处两个（t 0.2 ≈ 岛沿下 2.3 个岛的单位：再往上，细根冒出草皮） */
  for (let i = 0; i < MAIN * 2; i++) seeds.push({ th: a0 + (a1 - a0) * ((i + 0.5) / (MAIN * 2)), t: 0.25 });   /* 0.25：0.2 正好是第一道岩层棱，根头发在棱上，平头露在棱的檐上 */
  const net = growRootNet({
    /* 根往哪儿长，在「光滑的壁面」上算（去掉岩块的进出）：真壁面上相邻两块石头差一个单位，比中等根一步还大，
       根走着走着就以为没在接近目标。长完了往石头上落的时候再用真壁面（rootOnRock），根还是贴着石头 */
    surf: (th, t) => { env.cliffPoint(wrap(th), t, P0, true); return [P0.x, P0.y, P0.z]; },
    /* 从壁面上的 uv 走了 step，落回壁面上离目标最近的点。不能用空间角反推：真壁面在岛底那一头整体横向漂了两三个单位
       （driftX/driftZ），参数角和空间角差着，反推出来的点永远差一截——原先中等根就是这样长成一截一截的短刺、还空转。
       先用这一点上的局部度量（切向量）估一个参数步，再做几轮高斯–牛顿修正 */
    project: wallProjector(env),
    blocked: (th, t) => rootBlocked(th, t, env),
    inertia: 0.7,
    maxTurn: 0.7,                                           /* 每一步最多转 40° */
    trunks,
    /* 中等根（2026-11-30 按调研重做）：从柱子身上长出来的，根头 = k × 柱子上那一点的粗细（原先不管长在哪儿都按吃到几个吸引点算，
       全挤在 0.14–0.44，和柱子之间是断档）；从岛沿土里出来的根头 0.4；梢最细 0.05 */
    passes: [{ attractors: 700, influence: 8, kill: 1.5, step: 0.45, downBias: 0.4, k: 0.42, rMax: 0.4, rMin: 0.05, seed: 23, tMin: 0.12, tMax: 0.9,
      clearance: 0.4, sources: seeds }]
  });
  net.heads = heads;
  return net;
}

/* 卫星岛的根网布局（2026-11-30，用户：小岛的这些元素也都做调整）：和主岛同一套做法，按岛的大小缩（半径 7.0 对 21.5）。
   原先小岛的根是最早那一版手写规则：6 根深褐色的细线沿壁盘下来、梢上带卷钩，4 根挂根，底下 6 根笔直的线垂下去，
   中间一个疙瘩——像挂在岛底的一只笼子。
   三根柱子（粗 0.46–0.56，主岛的 0.33 倍），每根带一支岔枝；中等根从柱子身上和岛沿柱子之间出发；
   跌水口底下、三道岩台那一圈不长。自己的随机数，不占建造器的序列 */
function planMiniRootNet(env) {
  const rt = mulberry32(20261207);
  const TAU = Math.PI * 2, MAIN = 3, NPT = 26;
  const P0 = new THREE.Vector3();
  const wrap = (a) => { a = a % TAU; return a < 0 ? a + TAU : a; };
  const trunks = [], mains = [];
  const a0 = env.riverEndTheta + 0.8, a1 = env.riverEndTheta + TAU - 0.8;   /* 跌水口两侧各让开 0.8 弧度 */
  for (let i = 0; i < MAIN; i++) {
    const th = a0 + (a1 - a0) * ((i + 0.5) / MAIN) + (rt() - 0.5) * 0.2;
    const r0 = 0.55 + rt() * 0.11, deep = i % 2 === 0, tEnd = deep ? 0.86 + rt() * 0.05 : 0.6 + rt() * 0.18;   /* 根头粗 0.55–0.66：主岛的 0.39–0.47 倍——按面积只该 0.33 倍，可是小岛的岩层檐是浅色的，根再细就淹在里面了 */
    const sweep = 0.5 + rt() * 0.3, amp = 0.05 + rt() * 0.06, waves = 1 + Math.floor(rt() * 2), ph = rt() * 6.283;
    const path = (u) => [th + sweep * Math.pow(u, 0.9) + Math.sin(u * Math.PI * waves + ph) * amp, 0.2 + (tEnd - 0.2) * u];
    const pts = [];
    for (let k = 0; k < NPT; k++) pts.push(path(k / (NPT - 1)));
    trunks.push({ points: pts, rMax: r0, rMin: r0 * (deep ? 0.28 : 0.24) });
    mains.push(trunks.length - 1);
    /* 岔枝：半路分出来，往旁边走、慢一些 */
    const ub = 0.3 + rt() * 0.2, bp = path(ub), k0 = Math.round(ub * (NPT - 1)), bpt = 14;
    const bsweep = 0.3 + rt() * 0.3, tEndB = Math.min(0.88, bp[1] + 0.25 + rt() * 0.15);
    const bpath = (u) => [bp[0] + bsweep * Math.pow(u, 0.75) + Math.sin(u * Math.PI + ph + 1.3) * amp * 1.2, bp[1] + (tEndB - bp[1]) * u];
    const bpts = [];
    for (let k = 0; k < bpt; k++) bpts.push(bpath(k / (bpt - 1)));
    trunks.push({ points: bpts, k: 0.5 + 0.12 * ((i * 0.37) % 1), rMin: 0.05, from: [mains[i], k0] });
  }
  const seeds = [];
  for (const m of mains) {
    const pts = trunks[m].points;
    for (const k of [6, 9, 12, 15, 18, 21]) if (k < pts.length - 2) seeds.push({ th: pts[k][0], t: pts[k][1], from: [m, k] });
  }
  for (let i = 0; i < MAIN * 2; i++) seeds.push({ th: a0 + (a1 - a0) * ((i + 0.5) / (MAIN * 2)), t: 0.25 });
  return growRootNet({
    surf: (th, t) => { env.cliffPoint(wrap(th), t, P0, true); return [P0.x, P0.y, P0.z]; },
    project: wallProjector(env),
    blocked: (th, t) => env.blocked(wrap(th), t),
    inertia: 0.7,
    maxTurn: 0.7,
    trunks,
    /* 影响半径、步长、让开圈、最细的半径都按岛的大小缩（主岛的 0.33 倍）；吃掉的距离再松一点（0.42，按比例该是 0.5）：120 个吸引点只长出 10 根中等根，200 个、0.42 才够填满锥面 */
    passes: [{ attractors: 200, influence: 2.6, kill: 0.42, step: 0.15, downBias: 0.4, k: 0.42, rMax: 0.15, rMin: 0.016, seed: 31, tMin: 0.12, tMax: 0.9,
      clearance: 0.13, sources: seeds }]
  });
}

/* ---------- 岩壁「渲染出来的」样子（2026-11-30，审计穿模之后）----------
   根原先贴着 cliffPoint 摆，可是画出来的岩壁是 cliffPoint 在 320×30 个格点上的连线：石块是台阶状的、还有高频的起伏，
   格点之间一连线，实际的石面能比 cliffPoint 在格点之间给出的值靠外 1–2 个岛的单位；根只离壁面 0.3–0.9，就被石头盖住了
   （审计里最多的一类）。这里记下每个格点「真壁面比光滑面探出来多少」，岩层棱探出来的檐也记一份；
   根的每个截面在自己的脚印里取石头的最高点，露在外面的那一面就不陷进石头里。只算一次。 */
function cliffShape(env) {
  const C = rootCache(env);
  if (C.shape) return C.shape;
  const SEG = env.SEG || 320, LEV = env.LEV || 30, H = new Float32Array(SEG * (LEV + 1));
  const ps = new THREE.Vector3(), pr = new THREE.Vector3(), pa = new THREE.Vector3(), pb = new THREE.Vector3(), n = new THREE.Vector3(), d = new THREE.Vector3();
  const frame = (theta, t) => {
    env.cliffPoint(theta, t, ps, true);
    env.cliffPoint(theta + 0.01, t, pa, true);
    env.cliffPoint(theta, Math.min(1, t + 0.004), pb, true);
    n.crossVectors(d.subVectors(pa, ps), new THREE.Vector3().subVectors(pb, ps));
    if (n.lengthSq() < 1e-12) n.set(ps.x, 0, ps.z);
    n.normalize();
    if (n.x * ps.x + n.z * ps.z + n.y * ps.y < 0) n.negate();      /* 朝岛外 */
  };
  for (let i = 0; i <= LEV; i++) for (let j = 0; j < SEG; j++) {
    const theta = j / SEG * Math.PI * 2, t = i / LEV;
    frame(theta, t);
    env.cliffPoint(theta, t, pr);
    H[j * (LEV + 1) + i] = d.subVectors(pr, ps).dot(n);
  }
  /* 同崖壁网格的三角划分：(i,j),(i,j+1),(i+1,j) 和 (i,j+1),(i+1,j+1),(i+1,j)。按重心坐标插值 */
  const protrusion = (theta, t) => {
    let th = theta % (Math.PI * 2); if (th < 0) th += Math.PI * 2;
    const g = th / (Math.PI * 2) * SEG; let j = Math.floor(g); const fx = g - j; j %= SEG; const j1 = (j + 1) % SEG;
    const tt = Math.min(1, Math.max(0, t)) * LEV; let i = Math.min(LEV - 1, Math.floor(tt)); const fy = tt - i;
    const h00 = H[j * (LEV + 1) + i], h10 = H[j1 * (LEV + 1) + i], h01 = H[j * (LEV + 1) + i + 1], h11 = H[j1 * (LEV + 1) + i + 1];
    return fx + fy <= 1 ? h00 + fx * (h10 - h00) + fy * (h01 - h00) : h11 + (1 - fx) * (h01 - h11) + (1 - fy) * (h10 - h11);
  };
  /* 岩层棱：在棱上就探出 lip。主岛是 6 道（t 0.2 / 0.33 / …）断续的，按方位角先采好一张表；别的岛（卫星岛）由 env.lip(θ, t) 给 */
  let lip, ROWS = [];
  if (env.lip) lip = env.lip;
  else {
    ROWS = [0.2, 0.33, 0.46, 0.59, 0.72, 0.86]; const NL = 1280, LIP = [];
    for (let ri = 0; ri < ROWS.length; ri++) {
      const row = new Float32Array(NL), tr = ROWS[ri];
      for (let k = 0; k < NL; k++) {
        const theta = k / NL * Math.PI * 2;
        const on = env.fbm(theta * 3.1 + ri * 5.7, ri * 1.3, 3) > 0.42 && !(Math.abs(env.angDiff(theta, env.riverEndTheta)) < 0.13 && tr < 0.5);
        row[k] = on ? 0.1 + 0.34 * env.fbm(theta * 6.5 + ri, ri * 2.2 + 3.0, 2) : 0;
      }
      LIP.push(row);
    }
    lip = (theta, t) => {
      let th = theta % (Math.PI * 2); if (th < 0) th += Math.PI * 2;
      const g = th / (Math.PI * 2) * NL, k = Math.floor(g) % NL, f = g - Math.floor(g);
      let best = 0;
      for (let ri = 0; ri < ROWS.length; ri++) {
        if (Math.abs(t - ROWS[ri]) > 0.024) continue;
        const row = LIP[ri], v = row[k] + (row[(k + 1) % NL] - row[k]) * f;
        if (v > best) best = v;
      }
      return best;
    };
  }
  C.shape = { protrusion, lip, ROWS };
  return C.shape;
}
/* 光滑壁面上 (θ, t) 处的点、法线、两个切向量（∂/∂θ、∂/∂t） */
function frameAt(env, theta, t, F) {
  env.cliffPoint(theta, t, F.P, true);
  env.cliffPoint(theta + 0.01, t, F.A, true);
  env.cliffPoint(theta, Math.min(1, t + 0.004), F.B, true);
  F.e1.set((F.A.x - F.P.x) / 0.01, (F.A.y - F.P.y) / 0.01, (F.A.z - F.P.z) / 0.01);
  F.e2.set((F.B.x - F.P.x) / 0.004, (F.B.y - F.P.y) / 0.004, (F.B.z - F.P.z) / 0.004);
  F.n.crossVectors(F.e1, F.e2);
  if (F.n.lengthSq() < 1e-12) F.n.set(F.P.x, 0, F.P.z);
  F.n.normalize();
  if (F.n.x * F.P.x + F.n.z * F.P.z + F.n.y * F.P.y < 0) F.n.negate();
}
const FOOT_LAT = [0, 0.45, -0.45, 0.72, -0.72, 0.906, -0.906], FOOT_ALONG = [-0.3, 0, 0.3];
/* 一截半径 r 的根，轴线贴着 (θ, t)、横向沿 lat、纵向沿 tan：轴线离光滑壁面至少多远，露在外面的那一面（离侧面 25° 以上）
   才不陷进渲染出来的石头里。管子朝石头的那一侧照旧埋着。脚印里每个采样点的石头高度 h（网格 + 岩层棱）减去那一圈管面的高度 */
function requiredOffset(env, S, theta, t, r, lat, tan, F, extra) {
  const a11 = F.e1.dot(F.e1), a12 = F.e1.dot(F.e2), a22 = F.e2.dot(F.e2), det = a11 * a22 - a12 * a12 || 1e-9;
  const ex = extra ? extra.x : 0, ey = extra ? extra.y : 0, ez = extra ? extra.z : 0;   /* 轴线另外横移了这么多（岔枝从柱子身上推开） */
  let need = -9;
  for (let q = 0; q < FOOT_LAT.length; q++) {
    const k = FOOT_LAT[q], a = k * r, sin = Math.sqrt(Math.max(0, 1 - k * k));
    for (let w = 0; w < FOOT_ALONG.length; w++) {
      const b = FOOT_ALONG[w] * (env.scale || 1);
      const vx = a * lat.x + b * tan.x + ex, vy = a * lat.y + b * tan.y + ey, vz = a * lat.z + b * tan.z + ez;
      const s1 = F.e1.x * vx + F.e1.y * vy + F.e1.z * vz, s2 = F.e2.x * vx + F.e2.y * vy + F.e2.z * vz;
      const th = theta + (a22 * s1 - a12 * s2) / det, tt = Math.min(1, Math.max(0, t + (a11 * s2 - a12 * s1) / det));
      const h = S.protrusion(th, tt) + S.lip(th, tt) - r * 0.85 * sin;   /* 0.85：管子圆周方向有棱（起伏最多 −17%），最细处只有名义半径的 0.83 */
      if (h > need) need = h;
    }
  }
  return need + 0.08 * (env.scale || 1);
}
/* 抬升的轮廓（2026-11-30 扫描之后）：先沿轴向两边各撑 0.8 个单位（取大），再按 σ 1 个单位的高斯抹平，最后和原值取大（不陷进石头）。
   原先只用 smoothMax：抹过的值只许比原值高，岩层棱的带宽不到 0.1 个 t（约 1.2 个单位），棱的边上原值本身是一个 0.4 的台阶，
   轴线在相邻两点之间就跳上去（65° 的急弯），粗管子在那里自己叠自己——根头下面正对着第一道棱，折痕最大 */
function liftProfile(arr, sp, sc) {
  const n = arr.length;
  if (n < 3) return arr;
  const kd = Math.max(1, Math.round(0.8 * sc / sp)), dil = new Array(n);
  for (let i = 0; i < n; i++) { let v = -1e9; for (let d = -kd; d <= kd; d++) v = Math.max(v, arr[Math.min(n - 1, Math.max(0, i + d))]); dil[i] = v; }
  const sig = 1.0 * sc, kr = Math.max(1, Math.ceil(2.5 * sig / sp)), w = [];
  for (let d = -kr; d <= kr; d++) w.push(Math.exp(-0.5 * Math.pow(d * sp / sig, 2)));
  for (let i = 0; i < n; i++) {
    let s = 0, ws = 0;
    for (let d = -kr; d <= kr; d++) { const j = Math.min(n - 1, Math.max(0, i + d)); s += dil[j] * w[d + kr]; ws += w[d + kr]; }
    arr[i] = Math.max(arr[i], s / ws);
  }
  return arr;
}
/* 沿着一条线抹几道（高斯），再和原值取大：抬升只会提前、不会不够 */
function smoothMax(arr, passes) {
  const raw = arr.slice(), n = arr.length;
  let sm = arr.slice(), tmp = new Array(n);
  for (let p = 0; p < passes; p++) {
    for (let i = 0; i < n; i++) {
      const a = sm[Math.max(0, i - 2)], b = sm[Math.max(0, i - 1)], c = sm[i], d = sm[Math.min(n - 1, i + 1)], e = sm[Math.min(n - 1, i + 2)];
      tmp[i] = (a + 4 * b + 6 * c + 4 * d + e) / 16;
    }
    const t = sm; sm = tmp; tmp = t;
  }
  for (let i = 0; i < n; i++) arr[i] = Math.max(raw[i], sm[i]);   /* 原值是保底：抹平只会提前抬，不会抬不够 */
  return arr;
}
/* 一节根的轴线（岛的单位坐标）：贴着光滑壁面，按脚印里石头的最高点抬；根头 / 从岛沿土里出来的埋进石头再钻出来；
   从柱子身上出来的从柱子的轴上出发、穿过柱子的身子从脚下钻出；侧枝从柱子的轴上出发、垂直自己的轴推开到柱身之外。
   kind: 'trunk' | 'medium'。flag: { head, branch, continuation, fromRim, trunkPts（已经算好的柱子轴线，{p, r, d}） } */
function chainAxis(env, S, ch, kind, flag, trunkPts) {
  const n = ch.points.length, SUB = kind === 'trunk' ? 3 : 2, sc = env.scale || 1;
  const raw = [];
  for (let i = 0; i < n; i++) {
    const j = Math.min(n - 1, i + 1), steps = i === n - 1 ? 1 : SUB;
    for (let q = 0; q < steps; q++) {
      const f = q / SUB;
      raw.push({ th: ch.uv[i][0] + (ch.uv[j][0] - ch.uv[i][0]) * f, t: ch.uv[i][1] + (ch.uv[j][1] - ch.uv[i][1]) * f, r: ch.radii[i] + (ch.radii[j] - ch.radii[i]) * f, u: (i + f) / (n - 1) });
    }
  }
  const m = raw.length, F = { P: new THREE.Vector3(), A: new THREE.Vector3(), B: new THREE.Vector3(), e1: new THREE.Vector3(), e2: new THREE.Vector3(), n: new THREE.Vector3() };
  const P = [], N = [], radii = [], lift = [];
  for (let k = 0; k < m; k++) {
    frameAt(env, raw[k].th, raw[k].t, F);
    P.push(F.P.clone()); N.push(F.n.clone());
  }
  const tan = new THREE.Vector3(), lat = new THREE.Vector3();
  const along = [0];
  for (let k = 1; k < m; k++) along.push(along[k - 1] + P[k].distanceTo(P[k - 1]));
  /* 根头钻出来要用多长（2026-11-30 扫描之后）：粗 1.4–1.7 的根头 2.4–2.7 个单位。
     原先 1.2 个单位内就从石头深处拐到贴壁走，而半径在链长的 16%（不到 1 个单位）内就长满了：管子内侧自己叠自己
     （样条逐环量过：第 7–18 环每环转 32–35°，夹紧系数 5），折面在假光下是一片亮楔，折痕处是棋盘状的深度冲突（112°、90° 等几处根头）。
     钻的时候先只有 0.85 倍粗、在 emerge 个单位里长到满粗（第二次按调研重做粗细：原先 0.4 倍、长到 emerge + 1.8，
     根头细、中段鼓成一个瘤、过了分叉又猛地瘦下去——真根是从粗到细一路单调收细的；现在轴线抹平了、抬升也成了缓坡，根头可以粗着出来） */
  const emerge = flag.head ? Math.max(2.4 * sc, 1.6 * raw[0].r) : 1.2 * sc;
  for (let k = 0; k < m; k++) {
    radii.push(raw[k].r * (flag.head ? 0.85 + 0.15 * smooth01(0, emerge, along[k]) : 1));
    tan.subVectors(P[Math.min(m - 1, k + 1)], P[Math.max(0, k - 1)]);
    if (tan.lengthSq() < 1e-10) tan.set(0, -1, 0);
    tan.normalize();
    lat.crossVectors(tan, N[k]).normalize();
    frameAt(env, raw[k].th, raw[k].t, F);
    lift.push(Math.max(0, requiredOffset(env, S, raw[k].th, raw[k].t, radii[k], lat, tan, F) - 0.32 * radii[k]));
  }
  liftProfile(lift, along[m - 1] / Math.max(1, m - 1), sc);
  const pts = [];
  for (let k = 0; k < m; k++) {
    const u = raw[k].u, al = along[k];
    let c = 0.32 * radii[k] + lift[k];
    if (flag.head || flag.fromRim) {
      /* 头埋进「渲染出来的」石头里：起点在脚印里最低的那块石头之下 1.25 个半径，再在 emerge 个单位里钻出来
         （原先按整条根的前 20–30% 算，中等根有三四个单位半埋着；根头 1.2 个单位又太急，见上） */
      const start = S.protrusion(raw[0].th, raw[0].t) - 1.25 * radii[0] - 0.35 * sc;
      c = start + (0.32 * radii[k] + lift[k] * smooth01(0.3, 1.0, al) - start) * smooth01(0, emerge, al);
    } else if (flag.fromTrunk) {
      /* 从柱子身上出来：起点在柱子的轴上（柱子的身子里面），1 个单位之内下到壁面的高度、从柱子脚下钻出 */
      let best = null;
      for (const tp of trunkPts) { const dd = tp.p.distanceTo(P[k]); if (!best || dd < best.d) best = { d: dd, c: tp.p.clone().sub(P[k]).dot(N[k]) }; }
      const inside = (best ? best.c : 0) - 0.3;
      c = inside + (0.32 * radii[k] + lift[k] - inside) * smooth01(0, 1.0 * sc, al);
    }
    if (kind === 'trunk') c += Math.pow(0.5 + 0.5 * Math.sin(u * Math.PI * 1.6 + (ch.ci || 0) * 1.7), 3) * 0.16 * sc * Math.min(1, radii[k] / (1.8 * sc)) * smooth01(0.8 * sc, 2.0 * sc, al);
    pts.push(P[k].clone().addScaledVector(N[k], c));
  }
  if (flag.branch && trunkPts.length) {
    /* 侧枝从柱子身上长出来（2026-11-30 第四版）：侧枝的轴离任何一节柱子的轴不足 0.8·柱半径 + 0.5·自己半径 的时候，
       顺着「垂直自己的轴、离开柱子的轴」的方向推开到那么多——侧枝的大半个身子嵌在柱身里，露出来的是柱身侧面的一条粗脊，
       和柱面以 60–80° 相交。
       历史：第一版沿壁面法线抬到 1.32·柱半径 + 0.55·自己半径，侧枝的底面正好落在柱面上，两条面相切，一条条浅色的薄片；
       第二版改成垂直推开到 0.95·柱半径 + 0.62·自己半径、开头 2 个半径内只推一部分——侧枝本来是 65–90° 横着出来的，
       开头这一两个单位它已经到了柱身旁边却只推了一半，上表面和柱身的侧肋几乎共面，交界处棋盘状的深度冲突（112° 的亮楔）。
       现在过渡只有 0.6–1 个单位，侧枝刚离开柱子的轴就推到位 */
    const ride = [], dirs = [];
    const v = new THREE.Vector3(), e = new THREE.Vector3(), u = new THREE.Vector3(), tan2 = new THREE.Vector3(), lat2 = new THREE.Vector3();
    const ramp = Math.max(0.6 * sc, Math.min(1.0 * sc, radii[0]));
    for (let k = 0; k < m; k++) {
      ride.push(0); dirs.push(null);
      let best = null;
      for (const tp of trunkPts) { const dd = tp.p.distanceTo(pts[k]); if (!best || dd < best.dd) best = { dd, tp }; }
      if (!best) continue;
      const D = 0.8 * best.tp.r + 0.5 * radii[k];
      v.subVectors(pts[k], best.tp.p);
      if (v.lengthSq() >= D * D) continue;
      tan2.subVectors(pts[Math.min(m - 1, k + 1)], pts[Math.max(0, k - 1)]);
      if (tan2.lengthSq() < 1e-10) tan2.set(0, -1, 0);
      tan2.normalize();
      /* 还在柱子的轴上（侧枝的起点）时，离开的方向取柱子方向的反面：侧枝是从柱子身上分出去的 */
      u.copy(v).addScaledVector(best.tp.d, -0.35 * Math.max(0, 1 - v.length() / 0.5));
      e.copy(u).addScaledVector(tan2, -u.dot(tan2));
      if (e.lengthSq() < 1e-6) e.copy(N[k]);
      e.normalize();
      e.addScaledVector(N[k], -Math.min(0, e.dot(N[k])));      /* 不往石头里推 */
      if (e.lengthSq() < 1e-6) e.copy(N[k]);
      e.normalize();
      const b = v.dot(e), disc = b * b - (v.lengthSq() - D * D);   /* 沿 e 走多远能离柱子的轴 D：m² + 2bm + |v|² − D² = 0 */
      if (disc <= 0) continue;
      ride[k] = Math.max(0, -b + Math.sqrt(disc)) * smooth01(0, ramp, along[k]);
      dirs[k] = e.clone();
    }
    smoothMax(ride, 6);
    for (let k = 0; k < m; k++) {
      if (!dirs[k] || ride[k] <= 0) continue;
      dirs[k].multiplyScalar(ride[k]);
      /* 推开以后落在旁边的石头可能更高：按推开后的脚印再算一遍，不够再沿法线补抬 */
      frameAt(env, raw[k].th, raw[k].t, F);
      tan2.subVectors(pts[Math.min(m - 1, k + 1)], pts[Math.max(0, k - 1)]).normalize();
      lat2.crossVectors(tan2, N[k]).normalize();
      const need = Math.max(0, requiredOffset(env, S, raw[k].th, raw[k].t, radii[k], lat2, tan2, F, dirs[k]) - 0.32 * radii[k]);
      pts[k].add(dirs[k]).addScaledVector(N[k], Math.max(0, need - lift[k]));
    }
  }
  const c = pts.map((p, k) => p.clone().sub(P[k]).dot(N[k]));   /* 每个点离光滑壁面多远（沿法线）——审计 / 调试用 */
  return { pts, radii, uvs: raw.map(s => [s.th, s.t]), N, lift, u: raw.map(s => s.u), c };
}
function smooth01(a, b, x) { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); }
/* 藤往外推（卫星岛用，2026-11-30）：按每个高度上「渲染出来的石头 + 岩层棱 + 根」的最外缘，把藤的采样点往外推到刚好在外面。
   第 0 点（长在岛沿上的根）不动；离岛沿 1.2（×scale）以内只让石头（那里只有埋着的根头）。
   主岛那一段（建造器里的 vinePush）逻辑相同，2026-11-30 审计时写的；这里按 env.scale 缩 */
function vinePusher(env) {
  const sc = env.scale || 1, shape = cliffShape(env), rootPts = rootAxes(env).list.flatMap(ax => ax.pts.map((p, k) => ({ p, r: ax.radii[k] })));
  const profiles = new Map(), F = { P: new THREE.Vector3(), A: new THREE.Vector3(), B: new THREE.Vector3(), e1: new THREE.Vector3(), e2: new THREE.Vector3(), n: new THREE.Vector3() };
  const profile = (theta) => {
    const rows = [];
    for (let i = 0; i <= 18; i++) {
      const t = i / 18;
      frameAt(env, theta, t, F);
      const h = shape.protrusion(theta, t);
      rows.push({ y: F.P.y + F.n.y * h, r: Math.hypot(F.P.x + F.n.x * h, F.P.z + F.n.z * h), t });
    }
    return rows;
  };
  return (q, r0, theta, k) => {
    let rows = profiles.get(theta);
    if (!rows) { rows = profile(theta); profiles.set(theta, rows); }
    let req = 0;
    if (k >= 1) {
      let i = 0;
      while (i < rows.length - 1 && rows[i + 1].y > q.y) i++;
      const a = rows[i], b = rows[Math.min(rows.length - 1, i + 1)], f = a.y > b.y ? Math.min(1, Math.max(0, (a.y - q.y) / (a.y - b.y))) : 0;
      const th = Math.atan2(q.z, q.x);
      let tt = a.t + (b.t - a.t) * f, rock = a.r + (b.r - a.r) * f;
      for (let it = 0; it < 2; it++) {
        frameAt(env, th, tt, F);
        const h = shape.protrusion(th, tt);
        rock = Math.hypot(F.P.x + F.n.x * h, F.P.z + F.n.z * h);
        tt = Math.min(1, Math.max(0, tt + (F.P.y - q.y) / (30 * sc)));
      }
      req = rock + shape.lip(th, tt) + 0.12 * sc + r0;
    }
    if (q.y < rows[0].y - 1.2 * sc) {
      for (let i = 0; i < rootPts.length; i++) {
        const a = rootPts[i];
        if (Math.abs(a.p.y - q.y) > a.r + 0.3 * sc) continue;
        const dx = q.x - a.p.x, dz = q.z - a.p.z, dh = Math.hypot(dx, dz);
        if (dh > a.r + 0.25 * sc) continue;
        const ra = Math.hypot(a.p.x, a.p.z) || 1;
        const latv = Math.abs((dx * -a.p.z + dz * a.p.x) / ra);
        const out = ra + Math.sqrt(Math.max(0, (a.r + 0.12 * sc) * (a.r + 0.12 * sc) - latv * latv)) + r0;
        if (out > req) req = out;
      }
    }
    const rq = Math.hypot(q.x, q.z);
    if (rq < req && rq > 1e-6) { const k2 = req / rq; q.x *= k2; q.z *= k2; }
  };
}
/* 抹平一节根的轴线（2026-11-30 扫描之后）：壁面——哪怕是给根算位置用的「光滑」那一版——在 0.3 个单位的尺度上还有起伏，
   法线跟着抖，轴线 = 壁面点 + 法线 × 离壁距离 就一抖一抖的（控制点的 y：−3.37、−3.35、−3.34、−3.45、−3.38、−3.53…）。
   样条逐环量过：粗 1–2 的柱子有一多半的环转角 15–45°，管子在折弯处内侧自己叠自己（夹紧系数 2–4）——根身上一道道的折痕，
   根头那段半径最大、折痕也最大（112° 的那片亮楔）。
   做法：两端不动，中间每个点往 5 点高斯 [1,4,6,4,1]/16 的平均拉，柱子 24 遍（σ ≈ 0.75 个单位）、中等根 8 遍（≈ 0.45）。
   （试过「哪里半径 × 转角 / 段长 > 0.45 就只抹哪里」：只抹尖点，12 遍也收不住，尖点还会挪到邻点去。）
   在 rootAxes 里母枝接着画过延续支之后做，分叉的接缝才一起抹到 */
function smoothAxis(ax) {
  const pts = ax.pts, N = ax.N, m = pts.length;
  if (m < 4) return;
  const base = pts.map((p, k) => p.clone().addScaledVector(N[k], -ax.c[k]));   /* base：每个点的壁面点（沿法线退回 c） */
  const K = [1 / 16, 4 / 16, 6 / 16, 4 / 16, 1 / 16];
  for (let pass = 0, n = Math.max(1, Math.round((ax.kind === "trunk" ? 24 : 8) * ax.scale * ax.scale)); pass < n; pass++) {
    const src = pts.slice();
    for (let k = 1; k < m - 1; k++) {
      const q = new THREE.Vector3();
      for (let d = -2; d <= 2; d++) q.addScaledVector(src[Math.min(m - 1, Math.max(0, k + d))], K[d + 2]);
      pts[k] = q;
    }
  }
  /* 不再逐点补抬：抹平后的轴线就是设计位置（壁面点 + 法线 × 离壁距离）的平均，离石头的距离和设计的一样；
     按每个点各自原来的高度抬回去只会把抖动原样搬回来，按「贴壁高度」抬又会在根头钻出来的半路立一个台阶 */
  ax.c = pts.map((p, k) => p.clone().sub(base[k]).dot(N[k]));
}
/* 画出来的每一节根的轴线：柱子先（母枝在岔枝前面），再中等根。只算一次 */
function rootAxes(env) {
  const C = rootCache(env);
  if (C.axes) return C.axes;
  const sc = env.scale || 1;
  const S = cliffShape(env), net = C.net || (C.net = (env.planNet || planRootNet)(env)), ND = net.nodes, tipSet = new Set(net.tips);
  const drawn = net.chains.map(ch => ch.points.length >= 2 && (ch.pass === 0 || ch.points.length >= 7));
  const r1 = ch => ch.radii[Math.min(1, ch.radii.length - 1)];
  /* 这个链是从哪一节的末尾分出来的：长出来的分叉，子链的第一个点就是母链的最后一个点（同一遍的） */
  const parentChain = (ch) => net.chains.findIndex((d, di) => drawn[di] && d !== ch && d.pass === ch.pass && d.ids[d.ids.length - 1] === ch.ids[0]);
  /* 柱子的次序（2026-11-30）：每个分叉先走最粗的那一支（延续），侧枝排到最后。
     侧枝是从柱子身上推开来的，得等母枝、延续支都在位；最粗的延续支接在母枝的末尾，不推开 */
  const kidsOf = new Map();
  net.chains.forEach((ch, ci) => {
    if (!drawn[ci] || ch.pass !== 0) return;
    if (!kidsOf.has(ch.ids[0])) kidsOf.set(ch.ids[0], []);
    kidsOf.get(ch.ids[0]).push(ci);
  });
  const order = [], deferred = [];
  const visit = (ci) => {
    order.push(ci);
    const last = net.chains[ci].ids[net.chains[ci].ids.length - 1];
    const kids = (kidsOf.get(last) || []).slice().sort((a, b) => r1(net.chains[b]) - r1(net.chains[a]));
    kids.forEach((k, i) => { if (i === 0) visit(k); else deferred.push(k); });
  };
  net.chains.forEach((ch, ci) => { if (drawn[ci] && ch.pass === 0 && ND.parent[ch.ids[0]] < 0) visit(ci); });
  for (let q = 0; q < deferred.length; q++) visit(deferred[q]);
  net.chains.forEach((ch, ci) => { if (drawn[ci] && ch.pass === 0 && order.indexOf(ci) < 0) visit(ci); });   /* 设计好的岔枝：挂在母枝中段，排在最后 */
  net.chains.forEach((ch, ci) => { if (drawn[ci] && ch.pass !== 0) order.push(ci); });
  const trunkPts = [], list = [], dir = new THREE.Vector3();
  order.forEach((ci) => {
    const ch = net.chains[ci], isTrunk = ch.pass === 0, n = ch.points.length;
    const p0 = ND.parent[ch.ids[0]];
    const head = isTrunk && p0 < 0;
    /* 分叉点上最粗的那一支是母枝的延续；其余的、还有设计好的岔枝（挂在母枝中段），都是侧枝 */
    const pc = parentChain(ch);
    const continuation = pc >= 0 && !net.chains.some((d, di) => di !== ci && drawn[di] && d.pass === ch.pass && d.ids[0] === ch.ids[0] && r1(d) > r1(ch) + 1e-9);
    const branch = isTrunk && !head && !continuation;
    const fromTrunk = !isTrunk && p0 >= 0 && ND.pass[p0] === 0, fromRim = !isTrunk && p0 < 0;
    const last = ch.ids[n - 1], isTip = tipSet.has(last);
    /* 结尾有没有接着画下去的：梢，或者下一节（最粗的那一支） */
    let covered = false;
    if (!isTip) net.chains.forEach((d, di) => { if (drawn[di] && di !== ci && d.ids[0] === last && d.radii[0] >= 0.85 * ch.radii[n - 1]) covered = true; });
    const ax = chainAxis(env, S, Object.assign({}, ch, { ci }), isTrunk ? "trunk" : "medium", { head, branch, fromTrunk, fromRim }, trunkPts);
    ax.kind = isTrunk ? "trunk" : "medium"; ax.ci = ci; ax.head = head; ax.isTip = isTip || !covered; ax.uv0 = ch.uv[0]; ax.tipId = last;
    ax.side = branch; ax.continuation = continuation; ax.parentCi = pc; ax.scale = sc;
    list.push(ax);
    /* 岔枝也算柱子：后面的侧枝也要让开它。d：柱子在这一点的方向 */
    if (isTrunk) for (let k = 0; k < ax.pts.length; k++) {
      dir.subVectors(ax.pts[Math.min(ax.pts.length - 1, k + 1)], ax.pts[Math.max(0, k - 1)]);
      if (dir.lengthSq() < 1e-10) dir.set(0, -1, 0);
      trunkPts.push({ p: ax.pts[k], r: ax.radii[k], d: dir.clone().normalize() });
    }
  });
  /* 分叉（2026-11-30 第四版）：母枝的管子顺着延续支的头 1.5 个单位接着画过去，半径平滑地收到延续支自己的粗细，
     延续支的管子从那儿接上。原先母枝画到分叉点为止、延续支从分叉点起：第一个点带分叉点的粗细、第二个点就是自己的粗细，
     半个单位里从 1.7 收到 1.2，是一个很陡的斜肩，亮着像一片削平的面；母枝的管口还开在分叉点上，弯的外侧看得进去，
     两条管面在弯的内侧又重合——一圈犬齿状的深度冲突（扫描：112° 的柱子、几处中等根） */
  const byCi = new Array(net.chains.length);
  list.forEach(ax => { byCi[ax.ci] = ax; });
  list.forEach(child => {
    if (!child.continuation) return;
    const par = byCi[child.parentCi];
    const sp = child.pts.length > 3 ? child.pts[1].distanceTo(child.pts[3]) / 2 : 0.15;
    const Ks = Math.max(2, Math.min(child.pts.length - 3, Math.ceil(1.5 * sc / sp)));
    const rF = par.radii[par.radii.length - 1], rK = child.radii[Ks];
    for (let k = 0; k < Ks; k++) {
      child.radii[k] = rF + (rK - rF) * smooth01(0, 1, k / Ks);
      for (const key of ["pts", "radii", "uvs", "N", "lift", "c"]) par[key].push(child[key][k]);
      par.u.push(1);
    }
    for (const key of ["pts", "radii", "uvs", "N", "lift", "u", "c"]) child[key] = child[key].slice(Ks);
  });
  list.forEach(smoothAxis);
  /* 抹平以后柱子的点换了新的对象，给岛体 / 藤用的柱子轴线按抹平后的位置重记一遍 */
  trunkPts.length = 0;
  list.forEach(ax => {
    if (ax.kind !== "trunk") return;
    for (let k = 0; k < ax.pts.length; k++) {
      dir.subVectors(ax.pts[Math.min(ax.pts.length - 1, k + 1)], ax.pts[Math.max(0, k - 1)]);
      if (dir.lengthSq() < 1e-10) dir.set(0, -1, 0);
      trunkPts.push({ p: ax.pts[k], r: ax.radii[k], d: dir.clone().normalize() });
    }
  });
  C.axes = { list, trunks: trunkPts };
  return C.axes;
}

export function stepFloatingIslands(elapsed) {
  for (let i = 0; i < ACTIVE_BODIES.length; i++) ACTIVE_BODIES[i].step(elapsed);
}

/* 让岛体以外的东西也搭上每帧更新（2026-12-01）：传一个 step(elapsed)，返回取消函数。
   今日页的落叶堆有几片往下飘的叶子，原先是一动不动悬在半空——它们不在这座岛的 body 里（今日页自己建的、挂在场景上）。 */
export function addIslandTicker(step) {
  const ticker = { step };
  ACTIVE_BODIES.push(ticker);
  return function () {
    const i = ACTIVE_BODIES.indexOf(ticker);
    if (i >= 0) ACTIVE_BODIES.splice(i, 1);
  };
}

export function setFloatingIslandEnv(ambC, ambI) {
  for (let i = 0; i < ACTIVE_BODIES.length; i++) {
    if (ACTIVE_BODIES[i].applyEnv) ACTIVE_BODIES[i].applyEnv(ambC, ambI);
  }
}

export function buildFloatingIslandBody(opts = {}) {
  const R0 = opts.R0 || 880;
  const SCALE = R0 / 21.5;
  const root = new THREE.Group();
  root.scale.setScalar(SCALE);
  const scene = root;
  const mainGroup = new THREE.Group();
  scene.add(mainGroup);
  /* 藤蔓 / 根须的管子先收集、最后按材质合并成几个网格（2026-11-25）：原先每根管子一个网格，
     两座岛加起来约 190 次绘制调用。这里的随机数调用顺序不变——岛上原有散布一格不动。
     sway = 悬挂的藤（要随风摆）；根须是硬的，只合并不摆。 */
  const tubeQueue = new Map();
  const swayTime = { value: 0 };
  /* amp = 这根藤梢端的最大摆幅（岛的单位，2026-11-29）：摆的藤都带上，island-fx.js 的 mergeTubes 才写 aAmp */
  function queueTube(geo, material, group, sway, amp) {
    const list = tubeQueue.get(material) || [];
    list.push({ geo, offset: group ? [group.position.x, group.position.y, group.position.z] : [0, 0, 0], sway: !!sway, amp });
    tubeQueue.set(material, list);
  }
  const maxAniso = 8;
  const includeMini = opts.includeMini !== false;
  const includeClouds = opts.includeClouds !== false;
  const includeFarClouds = opts.includeFarClouds !== false;   /* 远景云：应用里关掉（背景是油画），demo 页留着 */
  const includeBirds = opts.includeBirds !== false;
  const flattenLocal = opts.flattenLocal || [];


    const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
    const smoothstep = (a, b, x) => {
      const t = clamp((x - a) / (b - a), 0, 1);
      return t * t * (3 - 2 * t);
    };
    const lerp = (a, b, t) => a + (b - a) * t;
    const angDiff = (a, b) => {
      let d = a - b;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      return d;
    };

    let rngState = 20261023;
    const rand = () => {
      rngState = (rngState * 1664525 + 1013904223) >>> 0;
      return rngState / 4294967296;
    };
    const randRange = (a, b) => a + (b - a) * rand();

    const hash2 = (x, y) => {
      const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453123;
      return s - Math.floor(s);
    };
    const noise2 = (x, y) => {
      const xi = Math.floor(x), yi = Math.floor(y);
      const xf = x - xi, yf = y - yi;
      const u = xf * xf * (3 - 2 * xf);
      const v = yf * yf * (3 - 2 * yf);
      const a = hash2(xi, yi), b = hash2(xi + 1, yi);
      const c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1);
      return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
    };
    const fbm = (x, y, octaves = 4) => {
      let amp = 0.5, freq = 1, sum = 0, norm = 0;
      for (let i = 0; i < octaves; i++) {
        sum += amp * noise2(x * freq, y * freq);
        norm += amp;
        amp *= 0.5;
        freq *= 2.03;
      }
      return sum / norm;
    };
    const ridge = (x, y, octaves = 4) => {
      let amp = 0.5, freq = 1, sum = 0, norm = 0;
      for (let i = 0; i < octaves; i++) {
        let n = 1 - Math.abs(noise2(x * freq, y * freq) * 2 - 1);
        n *= n;
        sum += amp * n;
        norm += amp;
        amp *= 0.52;
        freq *= 2.05;
      }
      return sum / norm;
    };

    // ---------- Procedural detail textures ----------

    /* island-palette.js 里的颜色是 [r, g, b, 不透明度]，canvas 要的是颜色串 */
    const rgba = (c) => `rgba(${c[0]},${c[1]},${c[2]},${c[3]})`;
    const gradient = (g, stops) => { for (const [t, c] of stops) g.addColorStop(t, rgba(c)); };

    function canvasTexture(size, painter, srgb = true) {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      painter(ctx, size);
      const texture = new THREE.CanvasTexture(canvas);
      texture.wrapS = THREE.RepeatWrapping;
      texture.wrapT = THREE.RepeatWrapping;
      texture.encoding = srgb ? THREE.sRGBEncoding : THREE.LinearEncoding;
      texture.anisotropy = maxAniso;
      return texture;
    }

    const grassTexture = canvasTexture(512, (ctx, size) => {
      ctx.fillStyle = '#eef1e8';
      ctx.fillRect(0, 0, size, size);
      for (let i = 0; i < 130; i++) {
        const x = rand() * size, y = rand() * size, r = 16 + rand() * 76;
        const dark = rand() > 0.5;
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, dark ? 'rgba(92,102,80,0.09)' : 'rgba(255,255,255,0.14)');
        g.addColorStop(1, dark ? 'rgba(92,102,80,0)' : 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      ctx.lineCap = 'round';
      for (let i = 0; i < 9500; i++) {
        const x = rand() * size, y = rand() * size;
        const len = 2 + rand() * 8;
        const ang = -Math.PI / 2 + (rand() - 0.5) * 0.85;
        const shade = 76 + Math.floor(rand() * 138);
        ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.1 + rand() * 0.3})`;
        ctx.lineWidth = 0.45 + rand() * 0.8;
        const dx = Math.cos(ang) * len, dy = Math.sin(ang) * len;
        const draw = (px, py) => {
          ctx.beginPath();
          ctx.moveTo(px, py);
          ctx.lineTo(px + dx, py + dy);
          ctx.stroke();
        };
        draw(x, y);
        if (x < 12) draw(x + size, y); else if (x > size - 12) draw(x - size, y);
        if (y < 12) draw(x, y + size); else if (y > size - 12) draw(x, y - size);
      }
      for (let i = 0; i < 800; i++) {
        const x = rand() * size, y = rand() * size, r = 0.6 + rand() * 1.4;
        ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.3)' : 'rgba(64,74,58,0.16)';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    const snowTexture = canvasTexture(256, (ctx, size) => {
      ctx.fillStyle = '#f2f7fc';
      ctx.fillRect(0, 0, size, size);
      for (let i = 0; i < 90; i++) {
        const x = rand() * size, y = rand() * size, r = 8 + rand() * 46;
        const dark = rand() > 0.4;
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, dark ? 'rgba(166,189,212,0.2)' : 'rgba(255,255,255,0.35)');
        g.addColorStop(1, dark ? 'rgba(166,189,212,0)' : 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      for (let i = 0; i < 220; i++) {
        const x = rand() * size, y = rand() * size;
        const len = 5 + rand() * 36;
        ctx.strokeStyle = `rgba(148,171,195,${0.04 + rand() * 0.12})`;
        ctx.lineWidth = 0.5 + rand() * 1.4;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + (rand() - 0.5) * 10, y + len);
        ctx.stroke();
      }
      for (let i = 0; i < 420; i++) {
        const x = rand() * size, y = rand() * size, r = 0.4 + rand() * 1.3;
        ctx.fillStyle = 'rgba(255,255,255,0.5)';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    const rockTexture = canvasTexture(512, (ctx, size) => {
      ctx.fillStyle = '#cecece';
      ctx.fillRect(0, 0, size, size);
      for (let i = 0; i < 170; i++) {
        const x = rand() * size, y = rand() * size, r = 7 + rand() * 46;
        const dark = rand() > 0.45;
        const g = ctx.createRadialGradient(x, y, 0, x, y, r);
        g.addColorStop(0, dark ? 'rgba(62,62,62,0.13)' : 'rgba(255,255,255,0.14)');
        g.addColorStop(1, dark ? 'rgba(62,62,62,0)' : 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.fillRect(x - r, y - r, r * 2, r * 2);
      }
      for (let y = 0; y < size; y += 5 + rand() * 15) {
        const shade = 105 + Math.floor(rand() * 95);
        ctx.fillStyle = `rgba(${shade},${shade},${shade},${0.05 + rand() * 0.16})`;
        ctx.fillRect(0, y, size, 1 + rand() * 6);
      }
      for (let i = 0; i < 38; i++) {
        let x = rand() * size, y = rand() * size;
        ctx.strokeStyle = `rgba(42,42,42,${0.18 + rand() * 0.34})`;
        ctx.lineWidth = 0.8 + rand() * 2;
        ctx.beginPath();
        ctx.moveTo(x, y);
        for (let k = 0; k < 12; k++) {
          x += (rand() - 0.5) * 18;
          y += 8 + rand() * 18;
          if (y > size) break;
          ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
      for (let i = 0; i < 2400; i++) {
        const x = rand() * size, y = rand() * size, r = 0.5 + rand() * 1.6;
        ctx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.26)' : 'rgba(52,52,52,0.2)';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    });

    const barkTexture = canvasTexture(256, (ctx, size) => {
      ctx.fillStyle = '#dedede';
      ctx.fillRect(0, 0, size, size);
      for (let i = 0; i < 950; i++) {
        const x = rand() * size, y = rand() * size;
        const len = 6 + rand() * 38;
        const shade = 72 + Math.floor(rand() * 110);
        ctx.strokeStyle = `rgba(${shade},${shade},${shade},${0.08 + rand() * 0.22})`;
        ctx.lineWidth = 0.8 + rand() * 2.2;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + (rand() - 0.5) * 5, y + len);
        ctx.stroke();
      }
      for (let i = 0; i < 40; i++) {
        const x = rand() * size, y = rand() * size;
        ctx.fillStyle = `rgba(55,55,55,${0.18 + rand() * 0.25})`;
        ctx.beginPath();
        ctx.ellipse(x, y, 1.2 + rand() * 2.4, 0.6 + rand() * 1.2, rand() * 3, 0, Math.PI * 2);
        ctx.fill();
      }
    });
    barkTexture.repeat.set(2, 2);

    const leafTexture = canvasTexture(256, (ctx, size) => {
      ctx.fillStyle = '#edf2e6';
      ctx.fillRect(0, 0, size, size);
      for (let i = 0; i < 900; i++) {
        const x = rand() * size, y = rand() * size;
        const r = 1.4 + rand() * 5;
        const shade = 66 + Math.floor(rand() * 128);
        ctx.fillStyle = `rgba(${shade},${shade},${shade},${0.08 + rand() * 0.2})`;
        ctx.beginPath();
        ctx.ellipse(x, y, r * 0.6, r, rand() * Math.PI, 0, Math.PI * 2);
        ctx.fill();
      }
      for (let i = 0; i < 160; i++) {
        const x = rand() * size, y = rand() * size, r = 0.8 + rand() * 2;
        ctx.fillStyle = 'rgba(255,255,255,0.3)';
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    });
    leafTexture.repeat.set(1.6, 1.6);

    function makeWaterNormalTexture(size) {
      const height = new Float32Array(size * size);
      const waves = [
        [2, 1, 0.55, 0.0], [4, -3, 0.32, 1.7], [7, 5, 0.22, 4.1],
        [-5, 8, 0.16, 2.6], [9, -6, 0.12, 0.8], [13, 3, 0.08, 5.3]
      ];
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          let v = 0;
          for (let w = 0; w < waves.length; w++) {
            const kx = waves[w][0], ky = waves[w][1];
            v += waves[w][2] * Math.sin((x / size) * Math.PI * 2 * kx + (y / size) * Math.PI * 2 * ky + waves[w][3]);
          }
          height[x + y * size] = v;
        }
      }
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      const image = ctx.createImageData(size, size);
      const strength = 2.4;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const xl = (x - 1 + size) % size, xr = (x + 1) % size;
          const yd = (y - 1 + size) % size, yu = (y + 1) % size;
          const dx = height[xr + y * size] - height[xl + y * size];
          const dy = height[x + yu * size] - height[x + yd * size];
          let nx = -dx * strength, ny = -dy * strength, nz = 1;
          const len = Math.hypot(nx, ny, nz);
          nx /= len; ny /= len; nz /= len;
          const i = (x + y * size) * 4;
          image.data[i] = (nx * 0.5 + 0.5) * 255;
          image.data[i + 1] = (ny * 0.5 + 0.5) * 255;
          image.data[i + 2] = (nz * 0.5 + 0.5) * 255;
          image.data[i + 3] = 255;
        }
      }
      ctx.putImageData(image, 0, 0);
      const texture = new THREE.CanvasTexture(canvas);
      texture.wrapS = THREE.RepeatWrapping;
      texture.wrapT = THREE.RepeatWrapping;
      texture.encoding = THREE.LinearEncoding;
      texture.anisotropy = maxAniso;
      texture.repeat.set(3, 10);
      return texture;
    }
    const waterNormalTexture = makeWaterNormalTexture(256);

    const waterFoamTexture = canvasTexture(256, (ctx, size) => {
      ctx.clearRect(0, 0, size, size);
      for (let i = 0; i < 850; i++) {
        const x = rand() * size, y = rand() * size;
        const len = 3 + rand() * 18;
        ctx.strokeStyle = `rgba(255,255,255,${0.1 + rand() * 0.34})`;
        ctx.lineWidth = 0.8 + rand() * 2.2;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x + (rand() - 0.5) * 3, y + len);
        ctx.stroke();
      }
      for (let i = 0; i < 180; i++) {
        const x = rand() * size, y = rand() * size, r = 0.4 + rand() * 1.2;
        ctx.fillStyle = `rgba(255,255,255,${0.12 + rand() * 0.24})`;
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    });
    waterFoamTexture.repeat.set(1, 4);

    const contactShadowTexture = canvasTexture(128, (ctx, size) => {
      ctx.clearRect(0, 0, size, size);
      const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      g.addColorStop(0, 'rgba(10,18,8,0.6)');
      g.addColorStop(0.5, 'rgba(10,18,8,0.28)');
      g.addColorStop(1, 'rgba(10,18,8,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
    });
    contactShadowTexture.wrapS = contactShadowTexture.wrapT = THREE.ClampToEdgeWrapping;

    const terrainNormalTexture = canvasTexture(256, (ctx, size) => {
      const periodic = (x, y, period) => {
        const xi = Math.floor(x), yi = Math.floor(y);
        const xf = x - xi, yf = y - yi;
        const u = xf * xf * (3 - 2 * xf);
        const v = yf * yf * (3 - 2 * yf);
        const wrap = (n) => ((n % period) + period) % period;
        const a = hash2(wrap(xi), wrap(yi));
        const b = hash2(wrap(xi + 1), wrap(yi));
        const c = hash2(wrap(xi), wrap(yi + 1));
        const d = hash2(wrap(xi + 1), wrap(yi + 1));
        return (a * (1 - u) + b * u) * (1 - v) + (c * (1 - u) + d * u) * v;
      };
      const octaves = [[4, 0.5], [8, 0.25], [16, 0.15], [32, 0.1]];
      const height = new Float32Array(size * size);
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          let v = 0;
          for (let o = 0; o < octaves.length; o++) {
            const p = octaves[o][0];
            v += octaves[o][1] * periodic((x / size) * p, (y / size) * p, p);
          }
          height[x + y * size] = v;
        }
      }
      const image = ctx.createImageData(size, size);
      const strength = 3.2;
      for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
          const xl = (x - 1 + size) % size, xr = (x + 1) % size;
          const yd = (y - 1 + size) % size, yu = (y + 1) % size;
          const dx = height[xr + y * size] - height[xl + y * size];
          const dy = height[x + yu * size] - height[x + yd * size];
          let nx = -dx * strength, ny = -dy * strength, nz = 1;
          const len = Math.hypot(nx, ny, nz);
          nx /= len; ny /= len; nz /= len;
          const i = (x + y * size) * 4;
          image.data[i] = (nx * 0.5 + 0.5) * 255;
          image.data[i + 1] = (ny * 0.5 + 0.5) * 255;
          image.data[i + 2] = (nz * 0.5 + 0.5) * 255;
          image.data[i + 3] = 255;
        }
      }
      ctx.putImageData(image, 0, 0);
    }, false);

    // ---------- Island shape ----------
    const SEG = 320;
    const RINGS = 120;
    const CLIFF_LEVELS = 30;
    const DEPTH = 27;
    const RIVER_END_THETA = 0.9;

    function rimRadius(theta) {
      return 21.5 * (1
        + 0.075 * Math.sin(2 * theta + 0.5)
        + 0.045 * Math.sin(3 * theta - 0.9)
        + 0.03 * Math.sin(5 * theta + 2.2)
        + 0.018 * Math.sin(7 * theta + 0.2));
    }

    function mountainHeight(x, z) {
      let h = 0;
      const peaks = [
        [-13.0, -7.5, 19.0, 8.8, 8.4, 1.38, 3.1],
        [-17.5, -4.0, 9.5, 6.6, 7.0, 1.5, 9.4],
        [-7.0, -10.0, 11.0, 6.2, 6.2, 1.6, 15.2],
        [-3.5, -15.0, 7.5, 6.8, 5.2, 1.7, 21.6],
        [-9.0, -13.0, 8.0, 4.8, 4.8, 1.85, 27.0]
      ];
      for (let i = 0; i < peaks.length; i++) {
        const p = peaks[i];
        const d = Math.hypot((x - p[0]) / p[3], (z - p[1]) / p[4]);
        if (d < 1) {
          const m = 1 - d;
          const large = ridge(x * 0.14 + p[6], z * 0.14 - p[6], 3);
          const fine = ridge(x * 0.45 - p[6], z * 0.45 + p[6], 4);
          const roughness = 0.4 + 0.62 * large + 0.5 * fine;
          h += p[2] * Math.pow(m, p[5]) * roughness;
        }
      }
      return h;
    }

    function hillGauss(x, z, cx, cz, sx, sz, amp) {
      return amp * Math.exp(-(Math.pow((x - cx) / sx, 2) + Math.pow((z - cz) / sz, 2)) * 1.7);
    }

    function baseHeight(x, z) {
      let h = 0.9 + (fbm(x * 0.07 + 5.2, z * 0.07 + 7.7, 4) - 0.5) * 2.6;
      h += 2.6 * Math.exp(-Math.pow((x - 9) / 10, 2) * 2 - Math.pow((z + 8) / 7, 2) * 2);
      h += 0.9 * Math.exp(-Math.pow((x - 16) / 8, 2) * 2 - Math.pow(z / 7, 2) * 2);

      // Higher foothill near the snow mountain: multiple lobes and a noisy crest.
      const bigHill = (
        hillGauss(x, z, 5.8, -5.2, 6.2, 5.2, 4.2) +
        hillGauss(x, z, 8.6, -1.4, 4.0, 3.6, 2.0) +
        hillGauss(x, z, 3.2, -8.2, 4.4, 3.8, 0.6)
      ) * (0.82 + 0.32 * fbm(x * 0.3 + 4.0, z * 0.3 - 6.0, 3));
      // Lower hill moved east, away from the river.
      const smallHill = (
        hillGauss(x, z, 16.8, 6.8, 4.2, 3.8, 3.0) +
        hillGauss(x, z, 18.4, 9.2, 3.4, 3.0, 1.5) +
        hillGauss(x, z, 14.8, 9.2, 3.0, 2.6, 1.1)
      ) * (0.82 + 0.3 * fbm(x * 0.34 - 2.0, z * 0.34 + 5.0, 2));
      // A third, smaller hill between the big hill and the snow mountain,
      // pushed toward the back edge of the island.
      const edgeHill = (
        hillGauss(x, z, 1.2, -10.2, 3.4, 3.1, 4.2) +
        hillGauss(x, z, 4.2, -11.8, 3.0, 2.6, 1.4) +
        hillGauss(x, z, -2.2, -8.6, 3.0, 2.6, 0.9)
      ) * (0.8 + 0.3 * fbm(x * 0.36 + 7.0, z * 0.36 - 3.0, 2));
      const hillMass = bigHill + smallHill + edgeHill;
      h += hillMass;
      const hillDetail = smoothstep(0.4, 2.6, hillMass);
      h += (fbm(x * 0.55 + 8.1, z * 0.55 - 2.2, 3) - 0.5) * hillDetail * 1.2;
      h += (fbm(x * 1.15 - 3.0, z * 1.15 + 4.5, 2) - 0.5) * hillDetail * 0.38;
      // Saddle between the big hill and the lower hill.
      const saddle = Math.exp(-(Math.pow((x - 10.5) / 4.2, 2) + Math.pow((z - 0.5) / 3.4, 2)) * 2.0);
      h -= 0.85 * saddle;

      // Flat alluvial plain on the left bank of the river.
      const leftPlainD = Math.hypot((x + 2.5) / 13.0, (z - 5.5) / 10.0);
      const leftPlainMask = smoothstep(1.0, 0.35, leftPlainD);
      const leftPlainTarget = 1.8 + (fbm(x * 0.14 + 11.0, z * 0.14 - 5.0, 2) - 0.5) * 0.5;
      h = lerp(h, leftPlainTarget, leftPlainMask * 0.85);
      const mount = mountainHeight(x, z);
      h += mount;
      h += (fbm(x * 0.62 + 2.7, z * 0.62 - 4.4, 3) - 0.5) * smoothstep(6.5, 11.5, mount) * 1.3;
      h += (fbm(x * 1.35 + 7.7, z * 1.35 - 3.2, 3) - 0.5) * smoothstep(9.0, 13.0, mount) * 0.35;
      h += (fbm(x * 2.4 + 13.1, z * 2.4 - 6.3, 2) - 0.5) * smoothstep(10.5, 14.0, mount) * 0.32;
      const plainD = Math.hypot((x - 15.2) / 7.6, (z - 12.2) / 6.0);
      const plainMask = smoothstep(1.0, 0.25, plainD);
      const plainTarget = 1.6 + (fbm(x * 0.2 + 5.0, z * 0.2 - 2.0, 2) - 0.5) * 0.4;
      h = lerp(h, plainTarget, plainMask * 0.9);
      return h;
    }

    // River spline.
    const riverEndTheta = RIVER_END_THETA;
    const riverEndRadius = rimRadius(riverEndTheta) * 0.995;
    const riverPoints = [
      [-6.2, -4.2], [-3.8, -1.0], [-1.2, 2.5], [3.0, 4.5],
      [6.5, 1.8], [9.5, 4.0], [11.0, 9.0], [13.5, 12.5]
    ].map(p => new THREE.Vector3(p[0], 0, p[1]));
    riverPoints.push(new THREE.Vector3(
      Math.cos(riverEndTheta) * riverEndRadius,
      0,
      Math.sin(riverEndTheta) * riverEndRadius
    ));
    const riverCurve = new THREE.CatmullRomCurve3(riverPoints, false, 'centripetal');
    const riverDistanceSamples = riverCurve.getSpacedPoints(100);

    function riverDist(x, z) {
      let best = 1e9;
      for (let i = 0; i < riverDistanceSamples.length; i++) {
        const p = riverDistanceSamples[i];
        const dx = x - p.x;
        const dz = z - p.z;
        const d = dx * dx + dz * dz;
        if (d < best) best = d;
      }
      return Math.sqrt(best);
    }

    function heightAt(x, z) {
      const theta = Math.atan2(z, x);
      const rn = Math.hypot(x, z) / rimRadius(theta);
      let h = baseHeight(x, z);
      h -= smoothstep(0.92, 1.0, rn) * 0.7;
      const notch = Math.exp(-Math.pow(angDiff(theta, riverEndTheta) / 0.075, 2));
      h -= notch * smoothstep(0.84, 1.0, rn) * 1.6;
      const d = riverDist(x, z);
      const half = 1.15 + 0.35 * (fbm(x * 0.24 + 9.0, z * 0.24 - 3.0, 2) - 0.5);
      h -= 0.75 * (1 - smoothstep(half, half + 1.6, d));
      return h;
    }

    const _baseHeightAt = heightAt;
    const _flattenPads = (flattenLocal || []).map(p => ({ x: p.x, z: p.z, r: p.r, h: _baseHeightAt(p.x, p.z) }));
    heightAt = function (x, z) {
      let h = _baseHeightAt(x, z);
      if (h == null) return h;
      for (let i = 0; i < _flattenPads.length; i++) {
        const p = _flattenPads[i];
        const d = Math.hypot(x - p.x, z - p.z);
        if (d < p.r) {
          const w = smoothstep(p.r, p.r * 0.55, d);
          h = lerp(h, p.h, w);
        }
      }
      return h;
    };

    /* 有树的坑里不铺草、不长野花——坑下垫的是土面（island-body.js）。空的坑照旧。 */
    const occupiedPads = (flattenLocal || []).filter(p => p.occupied);
    function onOccupiedPad(x, z) {
      for (let i = 0; i < occupiedPads.length; i++) {
        const p = occupiedPads[i];
        if (Math.hypot(x - p.x, z - p.z) < p.r * 0.62) return true;
      }
      return false;
    }

    function slopeAt(x, z) {
      const e = 0.55;
      const dx = heightAt(x + e, z) - heightAt(x - e, z);
      const dz = heightAt(x, z + e) - heightAt(x, z - e);
      return Math.hypot(dx, dz) / (2 * e);
    }

    // ---------- Palette ----------
    /* 地面的颜色都在 island-palette.js（2026-11-28：岛的绿收进油画背景的调子里）。这里是线性量，给顶点色用 */
    const COL = {};
    for (const key in PAL.terrain) COL[key] = new THREE.Color(PAL.terrain[key]).convertSRGBToLinear();
    const tmpColor = new THREE.Color();
    const tmpColor2 = new THREE.Color();
    const tmpColor3 = new THREE.Color();

    function terrainColor(x, z, h, slope, dRiver, cavity, out) {
      const n = fbm(x * 0.16 + 3.1, z * 0.16 + 9.4, 4);
      const n2 = fbm(x * 0.5 - 2.0, z * 0.5 + 4.0, 3);
      const broad = fbm(x * 0.05 + 2.0, z * 0.05 - 8.0, 3);
      out.copy(COL.grassDark).lerp(COL.grassLight, clamp(0.18 + n * 1.0, 0, 1));
      out.lerp(COL.grassLight, smoothstep(0.42, 0.78, broad) * 0.3);
      out.lerp(COL.grassDry, smoothstep(0.6, 0.86, n) * 0.28);
      const patches = fbm(x * 0.045 + 21.0, z * 0.045 - 3.0, 3);
      out.lerp(COL.grassDeep, (1 - smoothstep(0.4, 0.72, patches)) * 0.25);
      out.lerp(COL.grassDry, smoothstep(0.55, 0.86, patches) * 0.22);
      out.multiplyScalar(0.9 + patches * 0.17);
      const grassPatch = fbm(x * 0.16 + 9.2, z * 0.16 - 4.1, 3);
      /* 长草的那一片，地面自己也是草色（2026-11-29）：草改矮以后光靠草卡片盖不住地面，丛和丛之间露出来的得是草色，
         才是一片草地而不是在光草坪上插花。条件和草卡片的落位是同一套（草卡片那段：高 0.5–8.3、坡不超过 0.85、离河 1.55 以外、
         空地那边稀、坑里不长），每一项都拉成渐变——草到哪儿地面就绿到哪儿，草的边界不再是一条硬线 */
      const plainD0 = Math.hypot((x - 15.2) / 7.6, (z - 12.2) / 6.0);
      const meadow = smoothstep(0.30, 0.60, grassPatch) * smoothstep(8.6, 7.6, h) * smoothstep(1.0, 0.8, slope)
        * smoothstep(1.4, 2.6, dRiver) * (1 - 0.7 * smoothstep(1.0, 0.35, plainD0));
      out.lerp(COL.meadow, meadow * 0.7);
      const bare = smoothstep(0.46, 0.18, grassPatch) * smoothstep(6.0, 3.0, h);
      out.lerp(COL.soil, bare * 0.6);

      const rock = tmpColor2.copy(COL.rock).lerp(COL.rockDark, n2);
      const rockStart = h < 8.0 ? 0.85 : 0.58;
      const rockAmt = smoothstep(rockStart, rockStart + 0.4, slope) * 0.85;
      out.lerp(rock, rockAmt);

      const high = smoothstep(8.0, 11.5, h - 1.5 + n2 * 2.0);
      out.lerp(rock, high * 0.8);

      const scree = smoothstep(8.5, 12.0, h) * smoothstep(0.2, 0.55, n) * 0.42;
      out.lerp(COL.rockDark, scree);

      const vein = smoothstep(0.6, 0.86, ridge(x * 0.4 + 3.2, z * 0.4 - 6.8, 3));
      out.lerp(COL.rockDark, vein * smoothstep(6.5, 10.0, h) * 0.32);

      const snowNoise = fbm(x * 0.29 + 7.0, z * 0.29 - 3.0, 4);
      const snowStreak = fbm(x * 0.42 + 1.3, z * 0.42 - 8.1, 3);
      const snowLine = 9.4 + (snowNoise - 0.5) * 4.6;
      let snow = smoothstep(snowLine, snowLine + 2.3, h + (n2 - 0.5) * 2.2);
      snow *= 0.45 + 0.55 * smoothstep(1.5, 0.4, slope);
      snow *= 0.76 + 0.24 * smoothstep(0.32, 0.62, snowNoise);
      snow = Math.max(snow, smoothstep(10.6, 13.6, h) * smoothstep(0.5, 0.8, snowStreak) * smoothstep(1.5, 0.5, slope) * 0.7);
      const snowRib = ridge(x * 0.5 + 5.0, z * 0.5 - 2.0, 3);
      snow *= 1 - smoothstep(0.55, 0.82, snowRib) * 0.55;
      const snowDetail = fbm(x * 0.75 + 11.0, z * 0.75 - 4.0, 3);
      const snowCol = tmpColor3.copy(COL.snow);
      snowCol.lerp(COL.snowShadow, smoothstep(0.5, 0.8, snowDetail) * 0.7);
      snowCol.multiplyScalar(0.8 + 0.26 * snowDetail);
      out.lerp(snowCol, clamp(snow, 0, 1));

      const bank = (1 - smoothstep(1.2, 3.1, dRiver)) * smoothstep(0.3, 0.75, fbm(x * 0.8 + 1, z * 0.8, 2));
      out.lerp(COL.sand, bank * 0.6);
      const plainD = Math.hypot((x - 15.2) / 7.6, (z - 12.2) / 6.0);
      const plainMask = smoothstep(1.0, 0.35, plainD);
      const silt = plainMask * smoothstep(0.32, 0.68, fbm(x * 0.3 + 7.0, z * 0.3 - 1.0, 2)) * 0.45;
      out.lerp(COL.sand, silt);

      const shade = 0.9 + n2 * 0.18;
      out.multiplyScalar(shade);
      out.multiplyScalar(1 - clamp(-cavity * 0.16, 0, 0.22));
      return out;
    }

    // ---------- Terrain ----------
    const terrainPositions = [];
    const terrainColors = [];
    const terrainUvs = [];
    const terrainIndices = [];
    const centerHeight = heightAt(0, 0);
    terrainPositions.push(0, centerHeight, 0);
    terrainColors.push(COL.grassDark.r, COL.grassDark.g, COL.grassDark.b);
    terrainUvs.push(0, 0);

    const ringVerts = RINGS * SEG;
    for (let i = 1; i <= RINGS; i++) {
      const t = i / RINGS;
      for (let j = 0; j < SEG; j++) {
        const theta = (j / SEG) * Math.PI * 2;
        const R = rimRadius(theta) * t;
        const x = Math.cos(theta) * R;
        const z = Math.sin(theta) * R;
        const h = heightAt(x, z);
        const dR = riverDist(x, z);
        const e = 0.55;
        const hL = heightAt(x - e, z);
        const hR = heightAt(x + e, z);
        const hD = heightAt(x, z - e);
        const hU = heightAt(x, z + e);
        const slope = Math.hypot(hR - hL, hU - hD) / (2 * e);
        const cavity = h - (hL + hR + hD + hU) * 0.25;
        terrainPositions.push(x, h, z);
        terrainUvs.push(x / 8, z / 8);
        const c = terrainColor(x, z, h, slope, dR, cavity, tmpColor);
        terrainColors.push(c.r, c.g, c.b);
      }
    }

    for (let j = 0; j < SEG; j++) {
      const a = 1 + j;
      const b = 1 + ((j + 1) % SEG);
      terrainIndices.push(0, b, a);
    }
    for (let i = 1; i < RINGS; i++) {
      const rowA = 1 + (i - 1) * SEG;
      const rowB = 1 + i * SEG;
      for (let j = 0; j < SEG; j++) {
        const j2 = (j + 1) % SEG;
        const a = rowA + j;
        const b = rowA + j2;
        const c = rowB + j;
        const d = rowB + j2;
        terrainIndices.push(a, b, c);
        terrainIndices.push(b, d, c);
      }
    }

    const terrainGeometry = new THREE.BufferGeometry();
    terrainGeometry.setAttribute('position', new THREE.Float32BufferAttribute(terrainPositions, 3));
    terrainGeometry.setAttribute('color', new THREE.Float32BufferAttribute(terrainColors, 3));
    terrainGeometry.setAttribute('uv', new THREE.Float32BufferAttribute(terrainUvs, 2));
    terrainGeometry.setIndex(terrainIndices);
    terrainGeometry.computeVertexNormals();
    const terrainMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: grassTexture,
      normalMap: terrainNormalTexture,
      normalScale: new THREE.Vector2(0.5, 0.5),
      roughness: 0.93,
      metalness: 0,
      envMapIntensity: 0.45
    });
    terrainMaterial.onBeforeCompile = (shader) => {
      shader.uniforms.snowMap = { value: snowTexture };
      shader.fragmentShader = `uniform sampler2D snowMap;
${shader.fragmentShader}`;
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        float snowMask = smoothstep(0.82, 0.95, dot(vColor, vec3(0.3333)));
        vec3 snowDetail = texture2D(snowMap, vUv * 2.5).rgb;
        diffuseColor.rgb *= mix(vec3(1.0), snowDetail * 1.12, snowMask);`
      );
      shader.fragmentShader = shader.fragmentShader.replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float snowRough = smoothstep(0.82, 0.95, dot(vColor, vec3(0.3333)));
        roughnessFactor = mix(roughnessFactor, 0.45, snowRough);`
      );
    };
    const terrain = new THREE.Mesh(terrainGeometry, terrainMaterial);
    terrain.castShadow = true;
    terrain.receiveShadow = true;
    mainGroup.add(terrain);

    // ---------- Cliff and underside ----------
    /* smooth = 只要光滑的那部分壁面，不要岩块的进出和小起伏（老根生长时用，见「古根」） */
    function cliffPoint(theta, t, target, smooth) {
      const rr = rimRadius(theta);
      const bx = Math.cos(theta) * rr;
      const bz = Math.sin(theta) * rr;
      const rimY = heightAt(bx, bz);
      const s = smoothstep(0, 1, t);
      let rf = 1 - 0.9 * Math.pow(smoothstep(0.25, 1, t), 1.2);
      const fallCut = Math.exp(-Math.pow(angDiff(theta, riverEndTheta) / 0.24, 2));
      rf += 0.028 * Math.sin(Math.PI * clamp(t / 0.4, 0, 1)) * (1 - 0.9 * fallCut);   /* 原先 0.09：壁面从岛沿一路往外翻，像一圈蘑菇帽，那片面朝着天——原先光滑的石板圈、改岩块之后的「光板」都是它（2026-11-29） */
      rf -= 0.035 * fallCut * smoothstep(0.02, 0.2, t);
      const n = fbm(Math.cos(theta) * 2.6 + 9.1, Math.sin(theta) * 2.6 - 4.2 + t * 2.5, 4);
      const nAng = fbm(theta * 5.2 + 1.7, t * 6.0 + 8.3, 4);
      const strata = fbm(theta * 9.0, t * 16.0, 3);
      const amp = smoothstep(0.0, 0.06, t);
      rf *= 1 + (0.115 * (n - 0.5) + 0.09 * (nAng - 0.5) + 0.05 * (strata - 0.5)) * amp;
      rf -= 0.045 * Math.pow(0.5 + 0.5 * Math.sin(theta * 13.0 + n * 5.0), 3) * amp;
      rf += 0.06 * Math.sin(t * Math.PI * 11.0 + theta * 2.2) * (1 - t) * 0.7 * amp;
      /* 岩块（2026-11-29，用户：岛外侧的岩壁不像岩壁）。上面那些是连续的噪声，30 层 × 320 段的面又小又平，
         整圈看上去是一块光滑的石板。岩壁的面是「块」：竖着有柱状的节理，横着有层理，同一块里进出一样，
         块和块之间错开，面上才是大块大块的石头。
         列：每 1/64 圈一块；层：t^0.7 每 1/13 一层（越靠上越薄），层界按列错开小半层（不一刀切）。
         最上沿 0.035 以内从 0 长起来（和草皮接上，不留缝），岛底那头收一半，跌水口附近让开 */
      const colI = Math.floor((theta / (Math.PI * 2) + 1) * 64), colOff = hash2(colI * 7.3 + 0.5, 9.1);
      const layI = Math.floor(Math.pow(t, 0.7) * 13 + colOff * 0.6);   /* 越靠上切得越薄：顶上头两层最显眼，太厚就是一条光板 */
      const block = hash2(colI * 12.9898 + 3.7, layI * 78.233 + 1.3);
      const layPal = layI === 0 ? 0.2 : hash2(layI * 4.1 + 0.7, 2.3);       /* 最上一层固定用中灰：浅色的顶面朝着天，是一条光板 */
      /* 最上一层整体往里收（掏空）：草皮和土探在外面，压着底下的石头——崖顶都这样，也才有一道阴影 */
      const undercut = layI === 0 ? -0.028 : 0;
      /* 错开的幅度：最上面（t < 0.16，默认机位看得到的那一带）照旧 0.09，往下收到 0.035（2026-11-29，用户：根和石头之间有穿模——
         根贴着壁面长，石块错开得越厉害，根越容易被切成一节一节），岛底那头再收一半 */
      const blockAmp = (0.09 - 0.055 * smoothstep(0.16, 0.42, t)) * (1 - 0.5 * smoothstep(0.6, 1, t));
      rf += smooth ? 0 : ((block - 0.5) * blockAmp + undercut) * smoothstep(0.0, 0.035, t) * (1 - 0.8 * fallCut);
      const drift = t * t;
      const driftX = 2.2 * drift + 0.9 * Math.sin(theta * 2.1) * drift;
      const driftZ = -1.4 * drift + 0.9 * Math.cos(theta * 1.7) * drift;
      const x = bx * rf + driftX;
      const z = bz * rf + driftZ;
      const jag = smooth ? 0 : (fbm(theta * 7.0, t * 22.0, 2) - 0.5) * 1.6 * amp;
      const depthVar = DEPTH * (0.9 + 0.2 * fbm(theta * 2.0 + 4.0, 5.0, 2));
      const y = rimY - (0.22 * t + 0.78 * Math.pow(t, 1.8)) * depthVar + jag;
      target.set(x, y, z);
      return { n, nAng, y, rimY, block, layPal };
    }

    const cliffPositions = [];
    const cliffColors = [];
    const cliffUvs = [];
    const cliffIndices = [];
    const cp = new THREE.Vector3();
    /* 岩壁的颜色（2026-11-29）：一层一层各有各的色调（暖灰 / 冷灰 / 深 / 浅，按层取），同一层里按岩块略有深浅；
       往里凹的块更暗（是缝）；草皮底下有一道道往下淌的土色水渍；最上沿只有一小块一小块地长苔；往岛底越来越暗。
       原先整片往上端混苔藓色（最多混到 85%），是一圈灰绿的石板 */
    const STRATA = [0x8c8171, 0x6f7477, 0x9a948a, 0x565a5e, 0x7c7f80].map(h => new THREE.Color(h).convertSRGBToLinear());
    const stainC = new THREE.Color(0x5a4a38).convertSRGBToLinear();
    for (let i = 0; i <= CLIFF_LEVELS; i++) {
      const t = i / CLIFF_LEVELS;
      for (let j = 0; j < SEG; j++) {
        const theta = (j / SEG) * Math.PI * 2;
        const info = cliffPoint(theta, t, cp);
        cliffPositions.push(cp.x, cp.y, cp.z);
        cliffUvs.push(theta * 24, t * 5.5);            /* 贴图横竖一个尺度：一圈 24 次、一次约 5.6 个岛的单位，竖向也是 5.5。原先一圈只铺 6 次，横向拉长了四倍 */
        const col = STRATA[Math.floor(info.layPal * STRATA.length) % STRATA.length].clone().multiplyScalar(0.88 + 0.26 * info.block);
        if (info.block < 0.42) col.multiplyScalar(0.72 + 0.7 * info.block);
        col.lerp(stainC, smoothstep(0.55, 0.8, fbm(theta * 9.0 + 3.0, 2.0, 2)) * (1 - smoothstep(0.02, 0.18, t)) * 0.55);
        col.lerp(COL.moss, smoothstep(0.07, 0.0, t) * smoothstep(0.5, 0.72, fbm(theta * 7.0 + 1.0, 3.0, 2)) * 0.8);
        col.lerp(COL.cliffDark, smoothstep(0.55, 1, t) * 0.6);
        const vertShade = 0.9 + 0.2 * fbm(theta * 2.0, cp.y * 0.4, 2);
        col.multiplyScalar(vertShade);
        cliffColors.push(col.r, col.g, col.b);
      }
    }
    const bottomCenterIndex = cliffPositions.length / 3;
    cliffPositions.push(2.2, heightAt(Math.cos(riverEndTheta) * rimRadius(riverEndTheta), Math.sin(riverEndTheta) * rimRadius(riverEndTheta)) - DEPTH - 1.6, -1.4);
    cliffColors.push(COL.cliffDark.r, COL.cliffDark.g, COL.cliffDark.b);
    cliffUvs.push(0.5, 5.5);

    for (let i = 0; i < CLIFF_LEVELS; i++) {
      const rowA = i * SEG;
      const rowB = (i + 1) * SEG;
      for (let j = 0; j < SEG; j++) {
        const j2 = (j + 1) % SEG;
        const a = rowA + j;
        const b = rowA + j2;
        const c = rowB + j;
        const d = rowB + j2;
        cliffIndices.push(a, b, c);
        cliffIndices.push(b, d, c);
      }
    }
    const bottomRow = CLIFF_LEVELS * SEG;
    for (let j = 0; j < SEG; j++) {
      const j2 = (j + 1) % SEG;
      cliffIndices.push(bottomRow + j, bottomRow + j2, bottomCenterIndex);
    }

    const cliffGeometry = new THREE.BufferGeometry();
    cliffGeometry.setAttribute('position', new THREE.Float32BufferAttribute(cliffPositions, 3));
    cliffGeometry.setAttribute('color', new THREE.Float32BufferAttribute(cliffColors, 3));
    cliffGeometry.setAttribute('uv', new THREE.Float32BufferAttribute(cliffUvs, 2));
    cliffGeometry.setIndex(cliffIndices);
    cliffGeometry.computeVertexNormals();
    const cliffMaterial = new THREE.MeshStandardMaterial({
      vertexColors: true,
      map: rockTexture,
      bumpMap: rockTexture,
      bumpScale: 0.38,
      roughness: 1,
      metalness: 0,
      flatShading: true,
      side: THREE.DoubleSide,
      envMapIntensity: 0.3
    });
    const cliff = new THREE.Mesh(cliffGeometry, cliffMaterial);
    cliff.castShadow = true;
    cliff.receiveShadow = true;
    mainGroup.add(cliff);

    // ---------- River ----------
    const riverSamples = riverCurve.getSpacedPoints(300);
    const waterHeights = riverSamples.map(p => heightAt(p.x, p.z) + 0.16);
    for (let pass = 0; pass < 3; pass++) {
      const smoothed = waterHeights.slice();
      for (let i = 0; i < waterHeights.length; i++) {
        let sum = 0, count = 0;
        for (let k = -6; k <= 6; k++) {
          const idx = i + k;
          if (idx >= 0 && idx < waterHeights.length) {
            sum += waterHeights[idx];
            count++;
          }
        }
        smoothed[i] = sum / count;
      }
      for (let i = 0; i < waterHeights.length; i++) waterHeights[i] = smoothed[i];
    }

    const riverPositions = [];
    const riverIndices = [];
    const riverUvs = [];
    const riverWidths = [];
    const riverTangents = [];
    for (let i = 0; i < riverSamples.length; i++) {
      const p = riverSamples[i];
      const prev = riverSamples[Math.max(0, i - 1)];
      const next = riverSamples[Math.min(riverSamples.length - 1, i + 1)];
      const tx = next.x - prev.x;
      const tz = next.z - prev.z;
      const len = Math.hypot(tx, tz) || 1;
      const nx = -tz / len;
      const nz = tx / len;
      const endTaper = smoothstep(0, 0.06, i / riverSamples.length);
      const width = (2.35 + 0.4 * Math.sin(i * 0.31)) * endTaper;
      riverWidths.push(width);
      riverTangents.push([tx / len, tz / len]);
      const y = waterHeights[i];
      riverPositions.push(p.x + nx * width * 0.5, y, p.z + nz * width * 0.5);
      riverPositions.push(p.x - nx * width * 0.5, y, p.z - nz * width * 0.5);
      riverUvs.push(0, i / riverSamples.length, 1, i / riverSamples.length);
      if (i < riverSamples.length - 1) {
        const a = i * 2, b = i * 2 + 1, c = i * 2 + 2, d = i * 2 + 3;
        riverIndices.push(a, b, c);
        riverIndices.push(b, d, c);
      }
    }
    const riverGeometry = new THREE.BufferGeometry();
    riverGeometry.setAttribute('position', new THREE.Float32BufferAttribute(riverPositions, 3));
    riverGeometry.setAttribute('uv', new THREE.Float32BufferAttribute(riverUvs, 2));
    riverGeometry.setIndex(riverIndices);
    riverGeometry.computeVertexNormals();
    const riverMaterial = new THREE.MeshPhysicalMaterial({
      color: PAL.water.river,
      roughness: 0.045,
      metalness: 0.06,
      clearcoat: 0.9,
      clearcoatRoughness: 0.12,
      clearcoatNormalMap: waterNormalTexture,
      clearcoatNormalScale: new THREE.Vector2(1.1, 1.1),
      normalMap: waterNormalTexture,
      normalScale: new THREE.Vector2(1.5, 1.5),
      transparent: true,
      opacity: 0.97,
      envMapIntensity: 0.85,
      side: THREE.DoubleSide
    });
    riverMaterial.userData.waterEnv = true;
    const river = new THREE.Mesh(riverGeometry, riverMaterial);
    river.receiveShadow = true;
    mainGroup.add(river);

    const riverFoamMaterial = new THREE.MeshBasicMaterial({
      map: waterFoamTexture,
      transparent: true,
      opacity: 0.65,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide
    });
    const riverFoam = new THREE.Mesh(riverGeometry, riverFoamMaterial);
    riverFoam.position.y = 0.025;
    riverFoam.renderOrder = 2;
    mainGroup.add(riverFoam);

    // Foam on rapids.
    const foamGeo = new THREE.CircleGeometry(1, 10);
    const foamMat = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      opacity: 0.5,
      depthWrite: false,
      toneMapped: false
    });
    const foamCount = 110;
    const foam = new THREE.InstancedMesh(foamGeo, foamMat, foamCount);
    const dummy = new THREE.Object3D();
    let foamIndex = 0;
    for (let i = 4; i < riverSamples.length - 4 && foamIndex < foamCount; i += 2) {
      if (rand() < 0.45) continue;
      const p = riverSamples[i];
      const t = riverTangents[i];
      const w = riverWidths[i];
      dummy.position.set(p.x + (rand() - 0.5) * w * 0.7, waterHeights[i] + 0.035, p.z + (rand() - 0.5) * w * 0.7);
      dummy.rotation.set(-Math.PI / 2, 0, Math.atan2(t[1], t[0]));
      dummy.scale.set(0.2 + rand() * 0.42, 0.1 + rand() * 0.18, 1);
      dummy.updateMatrix();
      foam.setMatrixAt(foamIndex++, dummy.matrix);
    }
    foam.count = foamIndex;
    mainGroup.add(foam);

    // Riverbank pebbles.
    const pebbleGeo = new THREE.DodecahedronGeometry(0.24, 0);
    const pebbleMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: rockTexture,
      bumpMap: rockTexture,
      bumpScale: 0.08,
      roughness: 0.95,
      flatShading: true,
      envMapIntensity: 0.3
    });
    const pebbleCount = 230;
    const pebbles = new THREE.InstancedMesh(pebbleGeo, pebbleMat, pebbleCount);
    const pebblePalette = [0xb5a98f, 0x948a78, 0xc6bba4, 0x7d7566];
    let pebbleIndex = 0;
    for (let i = 8; i < riverSamples.length - 4 && pebbleIndex < pebbleCount; i += 2) {
      const p = riverSamples[i];
      const t = riverTangents[i];
      const nx = -t[1], nz = t[0];
      const w = riverWidths[i] * 0.5 + 0.45 + rand() * 0.5;
      for (const side of [-1, 1]) {
        if (rand() < 0.5) continue;
        const px = p.x + nx * w * side + (rand() - 0.5) * 0.6;
        const pz = p.z + nz * w * side + (rand() - 0.5) * 0.6;
        const s = 0.35 + rand() * 0.9;
        dummy.position.set(px, heightAt(px, pz) + 0.1 * s, pz);
        dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
        dummy.scale.set(s, s * (0.6 + rand() * 0.4), s);
        dummy.updateMatrix();
        pebbles.setMatrixAt(pebbleIndex, dummy.matrix);
        pebbles.setColorAt(pebbleIndex, new THREE.Color(pebblePalette[Math.floor(rand() * pebblePalette.length)]).convertSRGBToLinear());
        pebbleIndex++;
        if (pebbleIndex >= pebbleCount) break;
      }
    }
    pebbles.count = pebbleIndex;
    /* 卵石让开有树的坑（2026-12-06）：河岸离中心的树坑只有约 1.6 个岛单位，树干贴地的外扩和根趾伸到 1.6–1.8，
       岸边的卵石落在大树的根趾里。这一段的随机序列不能动，摆完把坑里那几颗收掉（缩成 0）。
       1.9 = 根趾的尖；再往外石头照旧贴着岸 */
    for (let i = 0; i < pebbleIndex; i++) {
      pebbles.getMatrixAt(i, dummy.matrix);
      dummy.matrix.decompose(dummy.position, dummy.quaternion, dummy.scale);
      if (!flattenLocal.some(p => p.occupied && Math.hypot(dummy.position.x - p.x, dummy.position.z - p.z) < 1.9)) continue;
      dummy.scale.set(0, 0, 0);
      dummy.updateMatrix();
      pebbles.setMatrixAt(i, dummy.matrix);
    }
    pebbles.castShadow = true;
    pebbles.receiveShadow = true;
    if (pebbles.instanceColor) pebbles.instanceColor.needsUpdate = true;
    mainGroup.add(pebbles);

    // ---------- Waterfall ----------
    const waterfallUniforms = [];
    function makeWaterfallSheet(widthTop, widthBottom, height, speed, opacity, offset, opts) {
      opts = opts || {};
      const segX = 18, segY = 56;
      const positions = [], uvs = [], indices = [];
      for (let j = 0; j <= segY; j++) {
        const v = j / segY;
        const w = widthTop + (widthBottom - widthTop) * Math.pow(v, 0.65);
        for (let i = 0; i <= segX; i++) {
          const u = i / segX;
          const x = (u - 0.5) * w + Math.sin(v * 6.0 + u * 2.0) * 0.12 * v;
          /* topPin（2026-12-03，小岛）：顶上那一条收在 z = 0（水面边缘），往下 10% 才分到各自的 offset——
             几片水帘从同一条水边起步，不再各自从石头缝里冒出来 */
          const z = offset * (opts.topPin ? Math.min(1, v / 0.10) : 1) + 0.35 * Math.sin(v * Math.PI * 0.55) + 2.1 * Math.pow(v, 1.35) + 0.12 * Math.sin(v * 8.0 + u * 4.0) * v;
          const y = -height * v;
          positions.push(x, y, z);
          uvs.push(u, v);
        }
      }
      for (let j = 0; j < segY; j++) {
        for (let i = 0; i < segX; i++) {
          const a = j * (segX + 1) + i;
          const b = a + 1;
          const c = a + segX + 1;
          const d = c + 1;
          indices.push(a, c, b);
          indices.push(b, c, d);
        }
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      const uniforms = {
        uTime: { value: 0 },
        uSpeed: { value: speed },
        uOpacity: { value: opacity },
        uSeed: { value: opts.seed != null ? opts.seed : rand() * 10 },
        uTopFade: { value: opts.topFade != null ? opts.topFade : 0.008 },
        uTint: { value: new THREE.Color(1, 1, 1) }
      };
      waterfallUniforms.push(uniforms);
      const mat = new THREE.ShaderMaterial({
        uniforms,
        transparent: true,
        depthWrite: false,
        side: THREE.DoubleSide,
        toneMapped: false,
        vertexShader: `
          uniform float uTime;
          varying vec2 vUv;
          varying float vDepth;
          void main() {
            vUv = uv;
            vec3 p = position;
            p.x += sin(uv.y * 15.0 - uTime * 2.2 + uv.x * 5.0) * 0.10 * uv.y;
            p.z += sin(uv.y * 9.0 + uTime * 1.4) * 0.06 * uv.y;
            vDepth = uv.y;
            gl_Position = projectionMatrix * modelViewMatrix * vec4(p, 1.0);
          }
        `,
        fragmentShader: `
          uniform float uTime;
          uniform float uSpeed;
          uniform float uOpacity;
          uniform float uSeed;
          uniform float uTopFade;
          uniform vec3 uTint;
          varying vec2 vUv;
          float hash21(vec2 p) {
            p = fract(p * vec2(123.34, 456.21));
            p += dot(p, p + 45.32);
            return fract(p.x * p.y);
          }
          float noise(vec2 p) {
            vec2 i = floor(p);
            vec2 f = fract(p);
            vec2 u = f * f * (3.0 - 2.0 * f);
            return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
                       mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
          }
          float fbm(vec2 p) {
            float v = 0.0;
            float a = 0.5;
            for (int i = 0; i < 5; i++) {
              v += a * noise(p);
              p = p * 2.03 + 17.0;
              a *= 0.5;
            }
            return v;
          }
          void main() {
            vec2 q = vec2(vUv.x * 6.0 + uSeed, vUv.y * 4.5 - uTime * uSpeed);
            float n = fbm(q * 1.6);
            float streak = fbm(vec2(vUv.x * 20.0 + uSeed, vUv.y * 3.0 - uTime * uSpeed * 2.3));
            float a = 0.62 + 0.38 * smoothstep(0.3, 0.7, n * 0.58 + streak * 0.62);
            float edge = smoothstep(0.0, 0.11, vUv.x) * smoothstep(1.0, 0.89, vUv.x);
            float top = smoothstep(0.0, uTopFade, vUv.y);
            float bottom = 1.0 - smoothstep(0.7, 1.0, vUv.y);
            a *= edge * top * bottom;
            vec3 col = mix(vec3(0.44, 0.67, 0.82), vec3(1.0), smoothstep(0.16, 0.74, n));
            col += vec3(0.04, 0.07, 0.09) * smoothstep(0.5, 0.9, streak);
            gl_FragColor = vec4(col * uTint, a * uOpacity);
          }
        `
      });
      return new THREE.Mesh(geo, mat);
    }

    const waterfall = new THREE.Group();
    const endRim = new THREE.Vector3(
      Math.cos(riverEndTheta) * rimRadius(riverEndTheta),
      0,
      Math.sin(riverEndTheta) * rimRadius(riverEndTheta)
    );
    const rimTopY = heightAt(endRim.x, endRim.z);
    const fallTopY = Math.max(waterHeights[waterHeights.length - 1] + 0.04, rimTopY - 0.12);
    waterfall.position.set(endRim.x, fallTopY, endRim.z);
    const outward = new THREE.Vector3(Math.cos(riverEndTheta), 0, Math.sin(riverEndTheta));
    waterfall.rotation.y = Math.atan2(outward.x, outward.z);
    const fallHeight = 37;
    waterfall.add(makeWaterfallSheet(4.6, 7.4, fallHeight, 1.7, 1.0, 0.35));
    waterfall.add(makeWaterfallSheet(5.4, 8.4, fallHeight - 0.6, 2.5, 0.5, 0.54));
    waterfall.add(makeWaterfallSheet(1.6, 2.6, fallHeight - 0.8, 3.2, 0.8, 0.66));
    mainGroup.add(waterfall);

    const lipFoam = new THREE.Mesh(
      new THREE.CircleGeometry(1, 20),
      new THREE.MeshBasicMaterial({
        color: 0xf4fbff,
        transparent: true,
        opacity: 0.55,
        depthWrite: false,
        toneMapped: false
      })
    );
    lipFoam.rotation.x = -Math.PI / 2;
    lipFoam.position.set(endRim.x, fallTopY + 0.01, endRim.z);
    lipFoam.scale.set(2.0, 2.0, 1);
    mainGroup.add(lipFoam);
    const frontInfo = {
      theta: riverEndTheta,
      x: endRim.x * SCALE,
      y: fallTopY * SCALE,
      z: endRim.z * SCALE
    };

    // Soft mist at the foot of the fall.
    const softTexture = makeRadialTexture(128, 'rgba(255,255,255,0.95)', 'rgba(255,255,255,0)');
    const mistSprites = [];
    for (let i = 0; i < 10; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: softTexture,
        color: 0xeef6fb,
        transparent: true,
        opacity: 0.24 + rand() * 0.2,
        depthWrite: false
      }));
      const along = rand();
      sprite.position.set(
        endRim.x + outward.x * (2.5 + rand() * 8) + (rand() - 0.5) * 6,
        fallTopY - fallHeight * (0.55 + along * 0.45),
        endRim.z + outward.z * (2.5 + rand() * 8) + (rand() - 0.5) * 6
      );
      const s = 6 + rand() * 11;
      sprite.scale.set(s, s * 0.7, 1);
      sprite.userData.baseOpacity = sprite.material.opacity;
      sprite.userData.phase = rand() * 10;
      mistSprites.push(sprite);
      mainGroup.add(sprite);
    }

    // ---------- Trees ----------
    const contactShadows = [];
    function queueContactShadow(x, z, radius) {
      const e = 0.45;
      const nx = heightAt(x - e, z) - heightAt(x + e, z);
      const nz = heightAt(x, z - e) - heightAt(x, z + e);
      const normal = new THREE.Vector3(nx, 2 * e, nz).normalize();
      contactShadows.push({
        x: x + normal.x * 0.035,
        y: heightAt(x, z) + normal.y * 0.035,
        z: z + normal.z * 0.035,
        radius,
        nx: normal.x, ny: normal.y, nz: normal.z
      });
    }
    // ---------- Flowers ----------
    const flowerCount = 300;
    const flowerGeo = new THREE.IcosahedronGeometry(0.16, 0);
    const flowerMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.8, envMapIntensity: 0.4 });
    const flowers = new THREE.InstancedMesh(flowerGeo, flowerMat, flowerCount);
    const flowerPalette = [0xffffff, 0xffe9a8, 0xf7c3d6, 0xf2f5f8, 0xffd36e, 0xcbb7ff, 0xffb36b];
    let flowerIndex = 0;
    let flowerAttempts = 0;
    while (flowerIndex < flowerCount && flowerAttempts < 4000) {
      flowerAttempts++;
      const theta = rand() * Math.PI * 2;
      const radius = Math.sqrt(rand()) * rimRadius(theta) * 0.9;
      const x = Math.cos(theta) * radius;
      const z = Math.sin(theta) * radius;
      const onPad = onOccupiedPad(x, z);      /* 先记下，这一轮的随机数照旧取完（随机序列不能变） */
      const h = heightAt(x, z);
      if (h < 0.7 || h > 7.5) continue;
      if (slopeAt(x, z) > 0.42) continue;
      if (riverDist(x, z) < 2.6) continue;
      dummy.position.set(x, h + 0.08, z);
      dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      const s = 0.6 + rand() * 0.9;
      dummy.scale.set(s, s * 0.8, s);
      dummy.updateMatrix();
      flowers.setMatrixAt(flowerIndex, dummy.matrix);
      flowers.setColorAt(flowerIndex, new THREE.Color(flowerPalette[Math.floor(rand() * flowerPalette.length)]).convertSRGBToLinear());
      if (onPad) continue;
      flowerIndex++;
    }
    flowers.count = flowerIndex;
    if (flowers.instanceColor) flowers.instanceColor.needsUpdate = true;
    mainGroup.add(flowers);

    // ---------- Grass cards (natural meadow) ----------
    /* 草卡片（2026-11-29 重做，用户：草不自然）。原先一张卡片上 38 根笔直的硬草叶，卡片 1.35 × 1.65，
       高的草叶在全景里有二三十个像素（岛半径才三百六十个像素左右）——按比例像五十米的岛上长着四五米的芦苇，
       远看是一团发黑的毛刺。现在：
       - 贴图是一百多根细而弯的草叶（圆头的线，梢上再弯一下），自己带种子
       - 卡片矮而宽（1.5 × 1.0），草叶只有原先一半高
       - 三个面各有各的法线（像一根圆柱的表面），不再是一块平的
       - 边缘用 alphaToCoverage 抗锯齿，远处不闪毛边
       地面在长草的地方也染成草色（terrainColor 的 meadow），草矮了盖不住地面也不露馅。
       贴图和落位原先共用建造器那条顺序固定的随机序列；贴图改用别的随机数之前，照旧从那条序列里取掉同样多的数
       （这里原来取 38 × 5 = 190 个），后面岛上散布的位置才一格不变 */
    const bladeTexture = canvasTexture(256, (ctx, size) => {
      for (let i = 0; i < 190; i++) rand();
      ctx.clearRect(0, 0, size, size);
      const rb = mulberry32(20261129);
      ctx.lineCap = 'round';
      const blades = 110;
      for (let i = 0; i < blades; i++) {
        const x0 = 6 + rb() * 244;
        const hh = 50 + rb() * 170;
        const wd = 1.0 + rb() * 1.9;
        const bend = (rb() - 0.5) * 110;
        const dry = rb() < 0.08;
        const gr = ctx.createLinearGradient(0, size, 0, size - hh);
        gradient(gr, dry ? PAL.blade.dryStops : PAL.blade.stops);
        ctx.strokeStyle = gr;
        ctx.lineWidth = wd;
        ctx.beginPath();
        ctx.moveTo(x0, size);
        ctx.quadraticCurveTo(x0 + bend * 0.15, size - hh * 0.62, x0 + bend * 0.72, size - hh);
        ctx.quadraticCurveTo(x0 + bend * 1.02, size - hh * 1.02, x0 + bend * 1.35, size - hh * 0.9);
        ctx.stroke();
      }
    });
    bladeTexture.wrapS = bladeTexture.wrapT = THREE.ClampToEdgeWrapping;

    const grassCardGeometry = (() => {
      const positions = [], uvs = [], indices = [];
      let offset = 0;
      for (let p = 0; p < 3; p++) {
        const plane = new THREE.PlaneGeometry(1.5, 1.0, 1, 2);       /* 矮而宽：草叶只有原先一半高 */
        plane.translate(0, 0.5, 0);
        if (p) plane.rotateY((p * Math.PI) / 3);
        const pos = plane.attributes.position;
        const uv = plane.attributes.uv;
        for (let i = 0; i < pos.count; i++) {
          positions.push(pos.getX(i), pos.getY(i), pos.getZ(i));
          uvs.push(uv.getX(i), uv.getY(i));
        }
        for (let i = 0; i < plane.index.count; i++) indices.push(plane.index.getX(i) + offset);
        offset += pos.count;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(indices);
      /* 每一面的法线朝外斜着（像一根圆柱的表面）：三面三个明暗，草丛才有体积。原先全是朝上，整丛一个颜色 */
      const normals = new Float32Array(positions.length);
      for (let p = 0; p < 3; p++) {
        const a = p * Math.PI / 3, nx = Math.sin(a), nz = Math.cos(a), len = Math.hypot(nx, 0.9, nz);
        for (let k = 0; k < 6; k++) { const i = (p * 6 + k) * 3; normals[i] = nx / len; normals[i + 1] = 0.9 / len; normals[i + 2] = nz / len; }
      }
      geo.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
      return geo;
    })();

    const grassWind = { value: 0 };
    const grassCardMaterial = new THREE.MeshStandardMaterial({
      map: bladeTexture,
      alphaTest: 0.12,
      alphaToCoverage: true,                       /* 边缘按不透明度抗锯齿（要多重采样的画布，scene.js 开着）；原先是硬切 */
      side: THREE.DoubleSide,
      roughness: 0.95,
      metalness: 0,
      envMapIntensity: 0.3
    });
    grassCardMaterial.onBeforeCompile = (shader) => {
      shader.uniforms.uGrassTime = grassWind;
      shader.vertexShader = 'uniform float uGrassTime;\nattribute float aPh;\n' + shader.vertexShader.replace(
        '#include <begin_vertex>',
      `#include <begin_vertex>
float sway = sin(uGrassTime * 1.35 + aPh) * 0.06;      /* 草矮了一半（2026-11-29），摆幅跟着收：原先是 0.10 / 0.06 */
float sway2 = cos(uGrassTime * 1.1 + aPh * 1.3) * 0.04;
/* 风浪（2026-11-25）：草的相位本来就是按位置给的（x·0.15 + z·0.12），所以这道只取正半周的慢波
   是一行行横穿全岛的——风头过处草齐齐往一边倒，约 9 秒走遍全岛。 */
float gust = max(sin(uGrassTime * 0.7 - aPh * 0.9), 0.0);
gust *= gust;
transformed.x += (sway + gust * 0.045) * uv.y * uv.y;
transformed.z += (sway2 + gust * 0.025) * uv.y * uv.y;`
      );
    };

    const grassCardCount = 3800;
    const grassCards = new THREE.InstancedMesh(grassCardGeometry, grassCardMaterial, grassCardCount);
    const grassPhases = new Float32Array(grassCardCount);
    const grassTint = new THREE.Color();
    let grassPlaced = 0;
    let grassTries = 0;
    while (grassPlaced < grassCardCount && grassTries < 45000) {
      grassTries++;
      const theta = rand() * Math.PI * 2;
      const radius = Math.sqrt(rand()) * rimRadius(theta) * 0.92;
      const x = Math.cos(theta) * radius;
      const z = Math.sin(theta) * radius;
      const onPad = onOccupiedPad(x, z);      /* 先记下，这一轮的随机数照旧取完（随机序列不能变） */
      const h = heightAt(x, z);
      if (h < 0.5 || h > 8.3) continue;
      if (riverDist(x, z) < 1.55) continue;
      const edgeFade = smoothstep(0.94, 0.85, radius / rimRadius(theta));
      if (rand() > edgeFade) continue;
      const patch = fbm(x * 0.16 + 9.2, z * 0.16 - 4.1, 3);
      if (rand() > 0.45 + 0.55 * patch) continue;
      const plainD = Math.hypot((x - 15.2) / 7.6, (z - 12.2) / 6.0);
      if (rand() < smoothstep(1.0, 0.35, plainD) * 0.38) continue;
      if (slopeAt(x, z) > 0.85) continue;
      const s = 0.58 + rand() * 0.62;
      dummy.position.set(x, h - 0.09, z);
      dummy.rotation.set((rand() - 0.5) * 0.12, rand() * 6.283, (rand() - 0.5) * 0.12);
      dummy.scale.set(s * (0.9 + rand() * 0.22), s * (0.75 + rand() * 0.42), s * (0.9 + rand() * 0.22));
      dummy.updateMatrix();
      grassCards.setMatrixAt(grassPlaced, dummy.matrix);
      const dry = smoothstep(0.55, 0.85, fbm(x * 0.2 + 4.0, z * 0.2 - 7.0, 2));
      grassTint.setRGB(0.95 + dry * 0.12, 0.98 - dry * 0.06, 0.85 - dry * 0.02);
      grassTint.multiplyScalar(0.95 + rand() * 0.2);
      grassCards.setColorAt(grassPlaced, grassTint);
      grassPhases[grassPlaced] = x * 0.15 + z * 0.12 + rand() * 0.7;
      if (onPad) continue;
      grassPlaced++;
    }
    grassCards.count = grassPlaced;
    if (grassCards.instanceColor) grassCards.instanceColor.needsUpdate = true;
    grassCardGeometry.setAttribute('aPh', new THREE.InstancedBufferAttribute(grassPhases, 1));
    grassCards.receiveShadow = true;
    grassCards.castShadow = false;
    mainGroup.add(grassCards);

    /* 岛沿上一圈探出去的草（2026-11-29，用户：岩壁不像岩壁）：草皮盖到石头边上，得有几丛草探出沿外，
       边才像长着草的崖顶，不是一圈抹平的绿边。自己带种子，不占上面那条顺序固定的随机序列。
       位置在沿的内侧一点（0.955–0.995 倍沿半径），往岛外倒一点；跌水口和有树的坑里不放 */
    const rimGrassCount = 900;
    const rimGrassGeo = grassCardGeometry.clone();
    const rimGrass = new THREE.InstancedMesh(rimGrassGeo, grassCardMaterial, rimGrassCount);
    const rimPhases = new Float32Array(rimGrassCount);
    const rimRand = mulberry32(20261201);
    const rimTint = new THREE.Color(), yawQ = new THREE.Quaternion(), leanQ = new THREE.Quaternion(), leanAxis = new THREE.Vector3(), rimUp = new THREE.Vector3(0, 1, 0);
    let rimPlaced = 0;
    for (let i = 0; i < rimGrassCount * 3 && rimPlaced < rimGrassCount; i++) {
      const theta = rimRand() * Math.PI * 2, rr = rimRadius(theta) * (0.955 + rimRand() * 0.04);
      const x = Math.cos(theta) * rr, z = Math.sin(theta) * rr;
      if (onOccupiedPad(x, z) || riverDist(x, z) < 1.7) continue;
      const h = heightAt(x, z), s = 0.55 + rimRand() * 0.6;
      dummy.position.set(x, h - 0.06, z);
      yawQ.setFromAxisAngle(rimUp, rimRand() * 6.283);
      leanAxis.set(-Math.sin(theta), 0, Math.cos(theta));
      leanQ.setFromAxisAngle(leanAxis, -(0.25 + rimRand() * 0.5));       /* 绕切线轴转：负角才是往岛外倒 */
      dummy.quaternion.copy(leanQ).multiply(yawQ);
      dummy.scale.set(s * (0.9 + rimRand() * 0.22), s * (0.8 + rimRand() * 0.4), s * (0.9 + rimRand() * 0.22));
      dummy.updateMatrix();
      rimGrass.setMatrixAt(rimPlaced, dummy.matrix);
      rimTint.setRGB(0.95, 0.98, 0.85).multiplyScalar(0.95 + rimRand() * 0.2);
      rimGrass.setColorAt(rimPlaced, rimTint);
      rimPhases[rimPlaced] = x * 0.15 + z * 0.12 + rimRand() * 0.7;
      rimPlaced++;
    }
    rimGrass.count = rimPlaced;
    if (rimGrass.instanceColor) rimGrass.instanceColor.needsUpdate = true;
    rimGrassGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(rimPhases, 1));
    rimGrass.receiveShadow = true;
    rimGrass.castShadow = false;
    mainGroup.add(rimGrass);

    // ---------- Moss lip and boulders ----------
    const mossGeo = new THREE.IcosahedronGeometry(0.7, 0);
    const mossMat = new THREE.MeshStandardMaterial({
      color: PAL.moss.material,
      map: grassTexture,
      bumpMap: grassTexture,
      bumpScale: 0.14,
      roughness: 1,
      flatShading: true,
      envMapIntensity: 0.25
    });
    const mossCount = 130;
    const moss = new THREE.InstancedMesh(mossGeo, mossMat, mossCount);
    const mossPalette = PAL.moss.palette;
    /* 疏密不均、大小不一、有的探出岛边（2026-11-25）——原先是 130 颗等距排开的一圈小球。
       每轮还是 8 次随机数，顺序不变，后面的散布一格不动。 */
    for (let i = 0; i < mossCount; i++) {
      const theta = (i / mossCount) * Math.PI * 2 + (rand() - 0.5) * 1.1;
      const R = rimRadius(theta) * (0.95 + rand() * 0.08);
      const x = Math.cos(theta) * R;
      const z = Math.sin(theta) * R;
      const h = heightAt(x, z);
      dummy.position.set(x, h + 0.05, z);
      dummy.rotation.set((rand() - 0.5) * 0.5, rand() * 6.28, (rand() - 0.5) * 0.5);
      dummy.scale.set(0.45 + rand() * 1.3, 0.5 + rand() * 0.75, 0.45 + rand() * 1.3);   /* 原先 y 是 0.22–0.64：压扁的绿饼（2026-11-29 改圆） */
      dummy.updateMatrix();
      moss.setMatrixAt(i, dummy.matrix);
      const c = new THREE.Color(mossPalette[Math.floor(rand() * mossPalette.length)]).convertSRGBToLinear();
      c.multiplyScalar(0.85 + rand() * 0.3);
      moss.setColorAt(i, c);
    }
    if (moss.instanceColor) moss.instanceColor.needsUpdate = true;
    moss.castShadow = true;
    moss.receiveShadow = true;
    mainGroup.add(moss);

    const boulderGeo = new THREE.DodecahedronGeometry(1, 0);
    const boulderMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: rockTexture,
      bumpMap: rockTexture,
      bumpScale: 0.28,
      roughness: 0.98,
      flatShading: true,
      envMapIntensity: 0.3
    });
    const boulderCount = 30;
    const boulders = new THREE.InstancedMesh(boulderGeo, boulderMat, boulderCount);
    const boulderPalette = [0x7d766d, 0x69635a, 0x91887a, 0x57524c];
    /* 石头不压根（2026-11-30 审计之后）：贴壁的石头正好落在根头钻出来的地方，半块卡在根头里。
       石头（外接球）和任何一节画出来的根的身子（轴 + 半径）相交就不放。随机数照旧先抽完，后面的序列不变 */
    const boulderAxes = [];
    for (const ax of rootAxes({ fbm, riverEndTheta, angDiff, cliffPoint }).list)
      for (let k = 0; k < ax.pts.length; k++) boulderAxes.push({ x: ax.pts[k].x, y: ax.pts[k].y, z: ax.pts[k].z, r: ax.radii[k] });
    for (let i = 0; i < boulderCount; i++) {
      let x, y, z;
      if (i < 8) {
        const theta = -0.6 + rand() * 2.8;
        const R = rimRadius(theta) * (0.55 + rand() * 0.3);
        x = Math.cos(theta) * R;
        z = Math.sin(theta) * R;
        y = heightAt(x, z);
      } else {
        let theta = rand() * Math.PI * 2;
        if (Math.abs(angDiff(theta, riverEndTheta)) < 0.4) theta += 0.55;
        const t = 0.06 + rand() * 0.72;
        cliffPoint(theta, t, cp);
        x = cp.x * 1.015;
        y = cp.y;
        z = cp.z * 1.015;
      }
      const s = 0.4 + rand() * 0.8;
      const rx = rand() * 3, ry = rand() * 3, rz = rand() * 3;
      const sx = s * (0.8 + rand() * 0.5), sy = s * (0.6 + rand() * 0.5), sz = s * (0.8 + rand() * 0.5);
      const c = new THREE.Color(boulderPalette[Math.floor(rand() * boulderPalette.length)]).convertSRGBToLinear();
      c.multiplyScalar(0.85 + rand() * 0.3);
      boulders.setColorAt(i, c);
      const cy = y + s * 0.25, br = Math.max(sx, sy, sz);
      let hidden = false;
      for (const a of boulderAxes) {
        const dx = x - a.x, dy = cy - a.y, dz = z - a.z, rr = br + a.r + 0.1;
        if (dx * dx + dy * dy + dz * dz < rr * rr) { hidden = true; break; }
      }
      if (hidden) { dummy.position.set(0, 0, 0); dummy.rotation.set(0, 0, 0); dummy.scale.set(0, 0, 0); }
      else {
        if (i < 8) queueContactShadow(x, z, 1.1 * s);
        dummy.position.set(x, cy, z);
        dummy.rotation.set(rx, ry, rz);
        dummy.scale.set(sx, sy, sz);
      }
      dummy.updateMatrix();
      boulders.setMatrixAt(i, dummy.matrix);
    }
    if (boulders.instanceColor) boulders.instanceColor.needsUpdate = true;
    boulders.castShadow = true;
    boulders.receiveShadow = true;
    mainGroup.add(boulders);

    if (contactShadows.length > 0) {
      const contactGeometry = new THREE.CircleGeometry(1, 24);
      const contactMaterial = new THREE.MeshBasicMaterial({
        map: contactShadowTexture,
        transparent: true,
        opacity: 0.5,
        depthWrite: false,
        toneMapped: false,
        side: THREE.DoubleSide
      });
      const contactMesh = new THREE.InstancedMesh(contactGeometry, contactMaterial, contactShadows.length);
      const up = new THREE.Vector3(0, 0, 1);
      const quat = new THREE.Quaternion();
      const mat4 = new THREE.Matrix4();
      const pos = new THREE.Vector3();
      const scl = new THREE.Vector3();
      contactShadows.forEach((s, i) => {
        quat.setFromUnitVectors(up, new THREE.Vector3(s.nx, s.ny, s.nz));
        pos.set(s.x, s.y, s.z);
        scl.set(s.radius, s.radius, s.radius);
        mat4.compose(pos, quat, scl);
        contactMesh.setMatrixAt(i, mat4);
      });
      contactMesh.renderOrder = 1;
      mainGroup.add(contactMesh);
    }

    // ---------- Vines ----------
    /* 岛沿上垂下来的藤（2026-11-29 重做，用户：藤蔓可以再优化一下）。
       原先是 26 处、每处 3–5 根、根根笔直、长短差不多的绿线，上下一样粗；叶子是三个菱形交叉成的「星」，
       等距排在茎旁边半米开外（没贴在茎上）——远看是一圈绿流苏。
       现在一处是一丛：三五七根，长短差得很远（多数短，每丛有一根拖得长），茎往下走带着弯、越到梢越细，
       有的梢上还打个卷；叶子是常春藤那样一小簇一小簇贴在茎上，上密下疏、越靠梢越小，根上一团把茎的出处盖住。
       用自己的随机数（mulberry32），不占建造器那条顺序固定的随机序列：原来这里每一处取 2 + 根数 × 186 个数，
       后面给叶子取色时再取 根数 × 40 个——照旧取掉只是不用（leafRandDebt 记着后一笔，到叶子实例那一段还），
       后面岛上散布的位置才一格不变 */
    const vineGroup = new THREE.Group();
    const vineMat = new THREE.MeshStandardMaterial({ color: PAL.vine.stem, roughness: 0.95, envMapIntensity: 0.3 });
    const vineMatDark = new THREE.MeshStandardMaterial({ color: PAL.vine.stemDark, roughness: 0.95, envMapIntensity: 0.3 });
    const rootLeaves = [];                     /* 根上的叶（下面「古根」那段加进来的）；和藤叶一样自己带随机数 */
    const vineLeaves = [];                     /* 藤上的叶 */
    let leafRandDebt = 0;                      /* 原来给藤叶取色时取掉的随机数的个数，到叶子实例那一段还 */
    const rv = mulberry32(20261202);
    /* 茎：一根越到梢越细的管子。TubeGeometry 的粗细是定的，这里按圈把每个顶点往中心线上收 */
    function makeVineGeometry(curve, r0, r1) {
      const tubular = 14, radial = 4, geo = new THREE.TubeGeometry(curve, tubular, 1, radial, false);
      const pos = geo.attributes.position, c = new THREE.Vector3(), ring = radial + 1;
      for (let i = 0; i <= tubular; i++) {
        const u = i / tubular, r = r0 + (r1 - r0) * Math.pow(u, 0.8);
        curve.getPointAt(u, c);
        for (let j = 0; j < ring; j++) {
          const id = i * ring + j;
          pos.setXYZ(id, c.x + (pos.getX(id) - c.x) * r, c.y + (pos.getY(id) - c.y) * r, c.z + (pos.getZ(id) - c.z) * r);
        }
      }
      geo.computeVertexNormals();
      return geo;
    }
    /* 藤要在「石头」的最外缘之外（2026-11-30 审计）：藤从岛沿垂直往下垂，离壁面只有 0.15–0.65，而岛沿下面那一段壁面
       （外翻、石块、岩层棱）比岛沿靠外，藤的上半截都在石头里（180 根里 126 根）；柱子盘到藤底下时，藤又从柱子里穿过。
       现在按每个高度上「渲染出来的石头 + 岩层棱 + 根」的最外缘，把藤往外推到刚好在外面 */
    const rootEnv = { key: "main", fbm, riverEndTheta, angDiff, cliffPoint };
    lastRootEnv = rootEnv;
    const vineShape = cliffShape(rootEnv);
    const vineRoots = rootAxes(rootEnv).list.flatMap(ax => ax.pts.map((p, k) => ({ p, r: ax.radii[k] })));
    const vineProfiles = new Map(), _vf = { P: new THREE.Vector3(), A: new THREE.Vector3(), B: new THREE.Vector3(), e1: new THREE.Vector3(), e2: new THREE.Vector3(), n: new THREE.Vector3() };
    /* 这个方位上，渲染出来的壁面从岛沿往下每一行的高度、离岛心的距离、对应的 t */
    const vineProfile = (theta) => {
      const rows = [];
      for (let i = 0; i <= 30; i++) {
        const t = i / 30;
        frameAt(rootEnv, theta, t, _vf);
        const h = vineShape.protrusion(theta, t);
        rows.push({ y: _vf.P.y + _vf.n.y * h, r: Math.hypot(_vf.P.x + _vf.n.x * h, _vf.P.z + _vf.n.z * h), t });
      }
      return rows;
    };
    function vinePush(q, r0, theta, k) {
      let rows = vineProfiles.get(theta);
      if (!rows) { rows = vineProfile(theta); vineProfiles.set(theta, rows); }
      let req = 0;
      if (k >= 1) {                                             /* 顶上那一点不动：藤的根长在岛沿上 */
        let i = 0;
        while (i < rows.length - 1 && rows[i + 1].y > q.y) i++;
        const a = rows[i], b = rows[Math.min(rows.length - 1, i + 1)], f = a.y > b.y ? Math.min(1, Math.max(0, (a.y - q.y) / (a.y - b.y))) : 0;
        /* 藤摆动时横向偏出两三个单位，那里的石块可能比落点方位上的更凸：按采样点自己的方位再算一遍（先用落点方位的 t 估，再按高度差修一步） */
        const th = Math.atan2(q.z, q.x);
        let tt = a.t + (b.t - a.t) * f, rock = a.r + (b.r - a.r) * f;
        for (let it = 0; it < 2; it++) {
          frameAt(rootEnv, th, tt, _vf);
          const h = vineShape.protrusion(th, tt);
          rock = Math.hypot(_vf.P.x + _vf.n.x * h, _vf.P.z + _vf.n.z * h);
          tt = Math.min(1, Math.max(0, tt + (_vf.P.y - q.y) / 30));
        }
        req = rock + vineShape.lip(th, tt) + 0.12 + r0;
      }
      if (q.y < rows[0].y - 1.2) {                               /* 根：离岛沿 1.2 以内的不推（那里只有埋着的根头） */
        for (let i = 0; i < vineRoots.length; i++) {
          const a = vineRoots[i];
          if (Math.abs(a.p.y - q.y) > a.r + 0.3) continue;
          const dx = q.x - a.p.x, dz = q.z - a.p.z, dh = Math.hypot(dx, dz);
          if (dh > a.r + 0.25) continue;
          const ra = Math.hypot(a.p.x, a.p.z) || 1;
          const latv = Math.abs((dx * -a.p.z + dz * a.p.x) / ra);   /* 藤离这截根的轴的横向距离 */
          const out = ra + Math.sqrt(Math.max(0, (a.r + 0.12) * (a.r + 0.12) - latv * latv)) + r0;
          if (out > req) req = out;
        }
      }
      const rq = Math.hypot(q.x, q.z);
      if (rq < req && rq > 1e-6) { const sc = req / rq; q.x *= sc; q.z *= sc; }
    }
    vineTubesCache.length = 0;
    for (let i = 0; i < 30; i++) {
      rand();                                               /* 原来的落位：只为了照旧取掉同样多的随机数 */
      const nOld = 3 + Math.floor(rand() * 3);
      for (let k = 0; k < nOld * 186; k++) rand();
      leafRandDebt += nOld * 40;
      let theta = rv() * Math.PI * 2;
      if (Math.abs(angDiff(theta, riverEndTheta)) < 0.16) theta += 0.35;
      const R = rimRadius(theta) * 0.992, sx = Math.cos(theta) * R, sz = Math.sin(theta) * R;
      const y0 = heightAt(sx, sz), out = Math.cos(theta), outz = Math.sin(theta), tanx = -Math.sin(theta), tanz = Math.cos(theta);
      const n = 4 + Math.floor(rv() * 5);                    /* 每丛 4–8 根 */
      for (let s = 0; s < n; s++) {
        const long = s === 0;                                  /* 每丛有一根拖得长的，其余的多数短 */
        const len = long ? 7.5 + rv() * 6.5 : 1.6 + 11 * Math.pow(rv(), 1.9);
        const side = (rv() - 0.5) * 1.3, out0 = 0.2 + rv() * 0.35;
        const ph1 = rv() * 6.28, ph2 = rv() * 6.28;
        const amp = 0.22 + 0.75 * (len / 14), curl = rv() < 0.45 ? 0.14 + rv() * 0.16 : 0;   /* 越长摆得越开 */
        const pts = [], steps = 9;
        for (let k = 0; k <= steps; k++) {
          const u = k / steps;
          const sway = Math.sin(u * 2.6 + ph1) * amp * Math.pow(u, 0.7);                  /* 越往下摆得越开 */
          const tip = u > 0.8 ? Math.sin((u - 0.8) / 0.2 * Math.PI * 1.5 + ph2) * curl : 0;   /* 梢上打个卷 */
          const along = side * (0.35 + 1.1 * u) + sway + tip;
          const reach = 0.15 + out0 * Math.sin(u * 1.3) + 0.1 * Math.sin(u * 5 + ph2) * u;     /* 先探出去一点再垂下来 */
          pts.push(new THREE.Vector3(sx + tanx * along + out * reach, y0 - 0.12 - len * u, sz + tanz * along + outz * reach));
        }
        const r0 = 0.065 + rv() * 0.03;
        /* 每 0.25 个单位取一点，逐点往外推（推的规则见上面 vinePush），再连成曲线 */
        const fine = [];
        for (let k = 0; k < pts.length - 1; k++) {
          const L = pts[k].distanceTo(pts[k + 1]), steps = Math.max(1, Math.round(L / 0.25));
          for (let q = 0; q < steps; q++) fine.push(pts[k].clone().lerp(pts[k + 1], q / steps));
        }
        fine.push(pts[pts.length - 1].clone());
        fine.forEach((q, k) => vinePush(q, r0, theta, k));
        const curve = new THREE.CatmullRomCurve3(fine);
        const mat = rv() > 0.5 ? vineMat : vineMatDark;
        const ph = tubePhase((tubeQueue.get(mat) || []).length);   /* 这根茎在合并网格里的相位：叶子要用同一个数，才和茎同相 */
        const swing = (0.1 + 0.055 * len) * (0.8 + 0.4 * rv());    /* 梢端的最大摆幅：越长的藤摆得越多（长藤约 1 个岛的单位，全景里十几个像素） */
        queueTube(makeVineGeometry(curve, r0, r0 * 0.42), mat, vineGroup, true, swing);
        vineTubesCache.push({ pts: fine.map(v => [v.x, v.y, v.z]), r0, r1: r0 * 0.42, site: i, theta });
        /* 叶：贴着茎一小簇一小簇，上密下疏，越靠梢越小 */
        const p = new THREE.Vector3(), sb = 0.72 + rv() * 0.38, gap = 0.3 + rv() * 0.18;
        for (let d = 0.12; d < len * 0.94; d += gap * (0.8 + rv() * 0.5)) {
          const u = d / len;
          curve.getPointAt(u, p);
          vineLeaves.push({
            x: p.x + (rv() - 0.5) * 0.1, y: p.y + (rv() - 0.5) * 0.08, z: p.z + (rv() - 0.5) * 0.1,
            s: sb * (0.6 + 0.7 * Math.pow(1 - u, 0.7)) * (0.85 + rv() * 0.3),
            rx: (rv() - 0.5) * 0.9, ry: rv() * 6.283, rz: (rv() - 0.5) * 0.9, k: rv(),
            sw: u, amp: swing, ph                                           /* 在茎上的位置、这根茎的摆幅和相位：风里跟着茎走 */
          });
        }
        /* 根上一团：把茎的出处盖住 */
        const crown = 3 + Math.floor(rv() * 3);
        for (let q = 0; q < crown; q++) {
          vineLeaves.push({
            x: sx + tanx * side + (rv() - 0.5) * 0.7 + out * 0.3, y: y0 - 0.1 - rv() * 0.35, z: sz + tanz * side + (rv() - 0.5) * 0.7 + outz * 0.3,
            s: sb * (0.95 + rv() * 0.5), rx: (rv() - 0.5) * 1.1, ry: rv() * 6.283, rz: (rv() - 0.5) * 1.1, k: rv(),
            sw: 0.02, amp: 0, ph                                            /* 根上的一团：几乎不动 */
          });
        }
      }
    }
    mainGroup.add(vineGroup);
    // ---------- Ancient roots on the underside ----------
    /* 老根的树皮（2026-11-29 第三次重做）：不用共用的 barkTexture 了，自己画一张——长纤维顺着根走（竖着画，贴图转 90° 后顺着管子），
       深浅差得大（浅色的根上有一道道深沟），再加几圈横的节。自己的随机数，不占建造器那条顺序固定的序列 */
    const rootBarkTexture = canvasTexture(256, (ctx, size) => {
      const rb = mulberry32(20261204);
      ctx.fillStyle = '#e4e0d8';
      ctx.fillRect(0, 0, size, size);
      /* 每一笔在九个偏移上各画一遍：贴图要首尾相接（根上每重复一次就有一道环） */
      const tiled = (draw) => { for (let ox = -1; ox <= 1; ox++) for (let oy = -1; oy <= 1; oy++) { ctx.save(); ctx.translate(ox * size, oy * size); draw(); ctx.restore(); } };
      for (let i = 0; i < 520; i++) {                      /* 深色的长纤维 */
        const x = rb() * size, y = rb() * size, len = 40 + rb() * 150, shade = 60 + Math.floor(rb() * 110), c1 = (rb() - 0.5) * 6, c2 = (rb() - 0.5) * 6, c3 = (rb() - 0.5) * 4;
        ctx.strokeStyle = `rgba(${shade},${shade - 6},${shade - 12},${0.14 + rb() * 0.3})`;
        ctx.lineWidth = 0.8 + rb() * 2.6;
        tiled(() => { ctx.beginPath(); ctx.moveTo(x, y); ctx.bezierCurveTo(x + c1, y + len * 0.33, x + c2, y + len * 0.66, x + c3, y + len); ctx.stroke(); });
      }
      for (let i = 0; i < 90; i++) {                       /* 浅色的纤维 */
        const x = rb() * size, y = rb() * size, len = 30 + rb() * 120, c1 = (rb() - 0.5) * 4;
        ctx.strokeStyle = `rgba(250,248,242,${0.12 + rb() * 0.2})`;
        ctx.lineWidth = 0.6 + rb() * 1.2;
        tiled(() => { ctx.beginPath(); ctx.moveTo(x, y); ctx.lineTo(x + c1, y + len); ctx.stroke(); });
      }
      for (let i = 0; i < 14; i++) {                       /* 横的节：少而淡，多了管子像一节一节的香肠 */
        const y = rb() * size, w = 30 + rb() * 90, x = rb() * size, b = (rb() - 0.5) * 10;
        ctx.strokeStyle = `rgba(70,64,56,${0.06 + rb() * 0.1})`;
        ctx.lineWidth = 1 + rb() * 2;
        tiled(() => { ctx.beginPath(); ctx.moveTo(x - w / 2, y); ctx.quadraticCurveTo(x, y + b, x + w / 2, y); ctx.stroke(); });
      }
    });
    /* 贴图转 90°：管子上 u 顺着管、v 绕着管，不转的话纤维是绕着根一圈一圈的横纹。绕一圈 repeats 取整数（3），接缝处才对得上 */
    rootBarkTexture.center.set(0.5, 0.5);
    rootBarkTexture.rotation = Math.PI / 2;
    rootBarkTexture.repeat.set(5, 3);
    rootBarkTexture.needsUpdate = true;
    const rootMaterial = new THREE.MeshStandardMaterial({
      map: rootBarkTexture,
      bumpMap: rootBarkTexture,
      bumpScale: 0.6,                                   /* 树皮的沟深一点（原 0.32），根才不那么光溜 */
      roughness: 1,
      metalness: 0,
      vertexColors: true,
      emissive: 0x140e09,
      emissiveIntensity: 0.18,
      envMapIntensity: 0.22,
      side: THREE.DoubleSide
    });
    rootMaterial.noCastShadow = true;                        /* 见下面合并管子的地方 */

    /* tubular：沿管长切几段。根是 40；须根很细，6 段就够（默认 40）。
       r0 给数组就是每个点一个半径（老根的粗细是算出来的：根头粗、分叉以上更粗、越到梢越细），按点的下标沿管长插值 */
    function makeRootGeometry(points, r0, r1, seed, radialSegments, material, tubular, wall) {
      const curve = new THREE.CatmullRomCurve3(points);
      tubular = tubular || 40;
      const geo = new THREE.TubeGeometry(curve, tubular, 1, radialSegments, false);
      const pos = geo.attributes.position;
      const ringSize = radialSegments + 1;
      const colors = new Float32Array(pos.count * 3);
      const center = new THREE.Vector3();
      const radiusAt = Array.isArray(r0)
        ? (t) => { const x = t * (r0.length - 1), i = Math.min(r0.length - 2, Math.floor(x)); return r0[i] + (r0[i + 1] - r0[i]) * (x - i); }
        : (t) => r0 + (r1 - r0) * Math.pow(t, 0.88);
      /* wall：{ n: 每个点的壁面法线, back: 每个点背面要伸到几倍半径 }（老根用）。
         根为了越过凸出来的石块被抬离壁面（chainAxis 的 lift），柱子底下就留一条缝：从下往上看是一道黑带，缝里的中等根露出来像一片亮面，
         和柱子的背面几乎贴着（2026-11-30 扫描 112°）。截面改成朝石头那边拉长的水滴形：背面一直伸到壁面里（和没抬的根一样埋着），
         正面、侧面不变——按 (−o·n)⁴ 只拉正背面，侧面在 0.9 半径处只多 4%，不会新陷进旁边的石棱里 */
      const wallAt = wall ? (t) => {
        const x = t * (wall.back.length - 1), i = Math.min(wall.back.length - 2, Math.floor(x)), f = x - i;
        return { nx: wall.n[i].x + (wall.n[i + 1].x - wall.n[i].x) * f, ny: wall.n[i].y + (wall.n[i + 1].y - wall.n[i].y) * f, nz: wall.n[i].z + (wall.n[i + 1].z - wall.n[i].z) * f, bf: wall.back[i] + (wall.back[i + 1] - wall.back[i]) * f };
      } : () => ({ nx: 0, ny: 0, nz: 0, bf: 1 });
      for (let ring = 0; ring <= tubular; ring++) {
        const t = ring / tubular;
        curve.getPointAt(t, center);
        const taper = radiusAt(t), W = wallAt(t);
        /* 疙瘩：原先两个固定节奏的正弦（像一串香肠），后来改成噪声的骨节（幅度 0.7 / 0.16）。
           调研后的参考里老根是光滑的浅色绳子，骨节只留一点（2026-11-29 第三次重做） */
        /* 疙瘩按空间位置算，不按「沿着这一节走了多远」算（2026-11-30）：柱子在分叉点拆成两节管子，各算各的接缝处粗细差一点，
           柱身上有一道横线 */
        const knot = 1 + (fbm(center.x * 0.37 + seed * 1.7, center.z * 0.37 + center.y * 0.21, 2) - 0.5) * 0.34
          + (noise2(center.x * 3.1 + seed, center.y * 3.1 + center.z * 2.3) - 0.5) * 0.08;
        const baseRadius = Math.max(0.035, taper * knot);
        for (let j = 0; j < ringSize; j++) {
          const id = ring * ringSize + j;
          const dx = pos.getX(id) - center.x;
          const dy = pos.getY(id) - center.y;
          const dz = pos.getZ(id) - center.z;
          const len = Math.hypot(dx, dy, dz) || 1;
          const ox = dx / len, oy = dy / len, oz = dz / len;
          /* 圆周方向的起伏：原先 sin(j·1.7)、sin(j·4.3) 按 j 取，首尾两个点（同一个位置）对不上，接缝处有一道台阶。
             改成绕一圈整 2 周 / 3 周 */
          const ang = j / radialSegments * Math.PI * 2;
          const angular = 1 + 0.12 * Math.sin(ang * 2 + center.y * 1.3 + center.x * 0.7 + seed) + 0.05 * Math.sin(ang * 3 + center.z * 0.9 + seed * 1.6);   /* 原 0.22 / 0.11：棱太硬；相位按位置，接缝对得上 */
          const tow = Math.max(0, -(ox * W.nx + oy * W.ny + oz * W.nz)), stretch = 1 + (W.bf - 1) * tow * tow * tow * tow;
          const radius = baseRadius * angular * stretch;
          pos.setXYZ(id, center.x + ox * radius, center.y + oy * radius, center.z + oz * radius);
          const up = Math.max(0, oy);
          const mossNoise = fbm(center.x * 0.3 + seed, center.z * 0.3 - seed, 2);
          const moss = smoothstep(0.2, 0.75, up) * smoothstep(0.4, 0.72, mossNoise) * 0.8;
          const variation = 0.5 + 0.5 * Math.sin(t * 24 + seed + j * 0.7);
          /* 假光（2026-11-29 第三次重做）：岛底晒不到太阳，只有环境光，圆柱看着是一根平的带子。
             烤一盏从海面往上、略偏一边照来的光（岛的单位坐标，y 朝上）：朝下的那一面亮、贴着石头的那一面暗，根才是圆的 */
          const lit = Math.max(0, ox * 0.42 + oy * -0.82 + oz * 0.38);
          const along = 1 + (fbm(center.x * 0.21 + seed * 0.7, center.z * 0.21 + center.y * 0.13, 2) - 0.5) * 0.36;   /* 顺着根一路有深浅（按位置算，分叉的两节接得上） */
          const shade = (0.3 + 0.5 * Math.pow(lit, 1.1) + 0.07 * variation) * along;
          /* 树皮色：浅暖灰（2026-11-29 第三次重做）。最初是 (0.52, 0.39, 0.27) 的亮土黄，后来压成 (0.31, 0.255, 0.205) 的灰褐——
             贴在深色的石头上看不清，像几根管子。调研的参考（塔普伦寺的绞杀榕、榕树的气根）都是浅色的根压在深色的石头上 */
          colors[id * 3] = shade * (0.62 * (1 - moss) + 0.22 * moss);
          colors[id * 3 + 1] = shade * (0.55 * (1 - moss) + 0.3 * moss);
          colors[id * 3 + 2] = shade * (0.45 * (1 - moss) + 0.15 * moss);
        }
      }
      geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      geo.computeVertexNormals();
      const mesh = new THREE.Mesh(geo, material || rootMaterial);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      return mesh;
    }

    /* ---------- 古根：盘在岛底的老树根（2026-11-29 第三次重做；2026-11-30 修穿模）----------
       最初是 8 根各管各的粗管子（圆滚滚、一串香肠、齐头的梢）；第一次重做成 18 根三级分叉的根网，用户：太杂乱；
       第二次收成七根朝同一个方向盘下去的大根，用户：不会直直往下伸，要蜿蜒盘绕；第三次加了盘绕和蜿蜒，用户：还是不美观；
       第三次按网上调研的结论重做（见 docs/design/1-模块细分解/01-岛屿模块.md「老根」）：粗细层级、浅色、盘绕。
       2026-11-30 用户：还是有很多穿模。在岛外用两倍分辨率、只画岛，用户角度 8 个方位 + 仰视 8 个方位逐张看过，穿模有这些：
       - 中等根「抬到柱子背上过去」：岛沿处壁面的法线朝上，根被顶成一片薄鳍；岛的轮廓边上成了伸到空里的刺；
         从下看是一道道把柱子切成几段的扁带子。→ 取消跨越：中等根遇到柱子就停（roots-model 的 clearance）
       - 中等根穿过岩层棱（崖壁上 6 道探出来的窄石棱）→ 根在棱处抬过棱的外沿（幅度不超过 0.6）
       - 中等根和根须穿过岩台（下半截三层外伸的石台）、石钟、晶簇 → 这几处不撒吸引点、不长；根须会撞上的不垂；岩台、石钟在粗根经过的地方不摆
       - 从柱子身上冒出来只长了三五个点就停的中等根，像一根根刺 → 不到 6 个点的不画
       - 中等根一折一折的（够着下一个吸引点要掉头）→ 每一步最多转 40°
       - 根须是带小钩的硬折线，像一堆铁丝 → 只留重力下的顺垂，摆幅小、不打卷，粗一点、少一点
       - 粗根的头从石头里斜着钻出来那一段露出一个楔形的刀片 → 一下就钻出来（头 5% 内），起点再往下挪一点
       - 藤的落点撞上粗根的根头，藤从根里穿出来 → 落点让开根头
       分三层，布局在 roots-model.js（纯计算，有单测；只算一次，每座岛一份缓存在模块级 rootCaches）：
       - 粗柱子：五条，从岛沿的土唇底下钻出来，朝同一个方向绕着岛底蜿蜒而下，半路分出一两支 Y 形的岔枝；粗 1.7–2.2
       - 中等根：几十根，从柱子身上和岛沿柱子之间出发，用空间填充算法朝壁面上的空处长；0.52 → 0.14
       - 根须：岛底那一头的根梢垂着几根细的
       颜色是浅暖灰、和深色的石头拉开对比；树皮的沟顺着根走。都在 makeRootGeometry / rootBarkTexture 里。
       随机数照旧：自己的 mulberry32，不占建造器那条顺序固定的随机序列（原来这一段取 870 个，后面给根叶取色再取 192 个——照旧取掉只是不用） */
    for (let i = 0; i < 870; i++) rand();
    leafRandDebt += 192;
    const rr32 = mulberry32(20261203);
    /* θ 归到 [0, 2π)：cliffPoint 里的噪声不是周期的，角度绕过一圈就得转回来 */
    const wrapTh = (a) => { a = a % (Math.PI * 2); return a < 0 ? a + (Math.PI * 2) : a; };
    const cliffDecor = () => cliffDecorPlan(fbm, riverEndTheta);
    const rootShape = cliffShape(rootEnv);
    /* 这根根须垂下去会不会撞上岩台、石钟或岩层棱：撞上的不垂。
       岩台：同一方位上、起点以下 0.3 以内的石台——岛越往下越窄，根须离壁面越来越远（R(起点) − R(石台) + 0.5），还不够石台探出来的那么多就撞。
       岩层棱：紧挨着起点（上下 0.02 以内，约半 个单位）有棱就不垂——根须刚探出去 0.45，不够越过探出来的檐；
       再往下的棱够不着它：岛越往下越窄，根须离壁面越来越远 */
    const _wr = new THREE.Vector3();
    const wallR = (th, t) => { cliffPoint(wrapTh(th), t, _wr, true); return Math.hypot(_wr.x, _wr.z); };
    function rootletHits(th, t) {
      const R0 = wallR(th, t);
      for (let i = 0; i < cliffDecor().shelves.length; i++) {
        const sh = cliffDecor().shelves[i];
        if (sh.t < t - 0.01 || sh.t > t + 0.3) continue;
        if (Math.abs(angDiff(wrapTh(th), sh.theta)) * R0 > sh.sz * 1.2 + 0.8) continue;
        if (R0 - wallR(th, sh.t) + 0.5 < sh.reach + 0.6) return true;
      }
      for (let i = 0; i < cliffDecor().stalactites.length; i++) {
        const st = cliffDecor().stalactites[i];
        if (Math.abs(angDiff(wrapTh(th), st.theta)) * R0 < 2.0 && t > st.t - 0.06 && t < st.t + 0.22) return true;
      }
      for (let tt = t - 0.02; tt < t + 0.026; tt += 0.01) if (rootShape.lip(th, tt) > 0.05) return true;
      return false;
    }
    /* 把 rootAxes 算好的每一节轴线做成管子（2026-11-30 从主岛那一段里抽出来，卫星岛也改成老根，两座岛共用）。
       随机数的调用顺序和原来一模一样（叶、根须、苔垫都用 o.rnd），主岛的画面一格不变。
       o = { group, material, leaves（根上的叶推进这个数组；不给就不放叶）, moss（要不要苔垫）, tubes（审计用：轴线和半径）, rnd, rootletHits(th, t), scale } */
    function buildRootTubes(env, o) {
      const axes = rootAxes(env), sc = o.scale || env.scale || 1, rr = o.rnd;
      o.tubes.length = 0;
      const mossSpots = [], tipInfo = new Map();
      axes.list.forEach((ax, ai) => {
        const isTrunk = ax.kind === "trunk";
        const pts = ax.pts.slice(), radii = ax.radii.slice(), uvs = ax.uvs.slice();
        let rTop = 0;
        for (const r of radii) if (r > rTop) rTop = r;
        /* 起点加一个鼻子：管子是开口的，起点（根头、从柱子身上出来的、分叉点）虽然埋在石头 / 父根里，
           但审计里见过它露在外面——一根平头的根、草地上一个空心的树桩。鼻子朝后收成一个尖，埋得再深也不怕 */
        {
          const a = pts[0], b = pts[1], d = new THREE.Vector3().subVectors(a, b).normalize();
          pts.unshift(a.clone().addScaledVector(d, Math.max(0.25 * sc, radii[0] * 1.3)));
          radii.unshift(radii[0] * 0.1); uvs.unshift(uvs[0]);
        }
        /* 结尾接着画下去的（分叉）：不加尖——母枝的管子已经顺着延续支的头 1.5 个单位接着画过去了（rootAxes），管口不在分叉点上 */
        if (!ax.isTip) tipInfo.set(ax.tipId, { p: pts[pts.length - 1], n: ax.N[ax.N.length - 1], r: radii[radii.length - 1], t: uvs[uvs.length - 1][1], kind: ax.kind });
        else {
          /* 梢、或者没有接着画下去的结尾：顺着最后一步的方向再伸一点，收到尖（原先只有梢收尖，分出去的支太短没画的那些结尾就是一个平的开口） */
          if (o.rootletsFromTips && isTrunk && uvs[uvs.length - 1][1] >= 0.72) tipInfo.set(ax.tipId, { p: pts[pts.length - 1], n: ax.N[ax.N.length - 1], r: radii[radii.length - 1], t: uvs[uvs.length - 1][1], kind: ax.kind });   /* 小岛：柱子的梢也垂根须（小岛的柱子到下半截才分叉，分叉点都在岩层檐边上） */
          const last = pts[pts.length - 1], prev = pts[pts.length - 2];
          const dx = last.x - prev.x, dy = last.y - prev.y, dz = last.z - prev.z, L = Math.hypot(dx, dy, dz) || 1;
          pts.push(new THREE.Vector3(last.x + dx / L * 0.6 * sc, last.y + dy / L * 0.6 * sc - 0.15 * sc, last.z + dz / L * 0.6 * sc));
          radii.push(Math.min(0.03 * sc, rTop * 0.3)); uvs.push(uvs[uvs.length - 1]);
        }
        /* 切多细：粗根 7 段圆周、沿长 110 段；细根在屏幕上只有一两个像素宽，圆周 5 段、沿长按点数 0.8 倍就够 */
        const radial = rTop > 0.7 * sc ? 7 : 5;
        const tubular = Math.max(6, Math.min(isTrunk ? 110 : 48, Math.round(pts.length * (isTrunk ? 1.5 : 0.8))));
        /* 壁面的法线和背面要伸到几倍半径（makeRootGeometry 的 wall）：对齐加了鼻子 / 梢的 pts。
           没抬的根离壁面 0.32 个半径，背面伸到 (0.32 + 0.85) = 1.17 倍；抬了 1.5 个单位的粗 1.3 的柱子伸到 2 倍，把底下的缝填实 */
        const wallN = [ax.N[0], ...ax.N];
        while (wallN.length < pts.length) wallN.push(ax.N[ax.N.length - 1]);
        const wallBack = pts.map((_, k) => {
          const c = ax.c[Math.min(ax.c.length - 1, Math.max(0, k - 1))];
          return Math.max(1, (c + 0.85 * radii[k]) / Math.max(0.05 * sc, radii[k]));
        });
        queueTube(makeRootGeometry(pts, radii, null, ax.ci * 1.37 + 0.5, radial, null, tubular, { n: wallN, back: wallBack }).geometry, o.material, o.group, false);
        o.tubes.push({ pts: pts.map(v => [v.x, v.y, v.z]), radii: radii.slice(), kind: ax.kind, head: ax.head, side: ax.side, ci: ax.ci, uv: ax.uv0 });
        /* 柱子的上一截：苔垫的落点，和几小簇常春藤（都在柱子的表面上） */
        if (isTrunk) {
          for (let i = 2; i < pts.length - 2; i += 3) if (uvs[i][1] < 0.45) mossSpots.push({ p: pts[i], n: ax.N[Math.min(ax.N.length - 1, i)], r: radii[i] });
          for (let i = 3; i < pts.length - 3; i += 8) {
            if (uvs[i][1] > 0.4) continue;
            const p = pts[i].clone().addScaledVector(ax.N[Math.min(ax.N.length - 1, i)], radii[i] * 0.98 + 0.05 * sc);
            if (o.leaves) o.leaves.push({
              x: p.x, y: p.y + 0.1 * sc, z: p.z, s: (0.2 + rr() * 0.1) * sc,
              rx: (rr() - 0.5) * 1.0, ry: rr() * 6.283, rz: (rr() - 0.5) * 1.0, k: rr(), sw: 0, amp: 0
            });
            else { rr(); rr(); rr(); rr(); }
          }
        }
      });
      /* 根须：从根上往下垂的一根细根——重力下的顺垂，摆幅很小、不打卷 */
      const rootlet = (p, nrm, len, r0, seed, spread) => {
        /* 小岛的根须（2026-12-03）：原先是一根等粗、笔直的竖线，像挂在岛底的铁丝。现在先往外探一小段
           再顺垂，带一点螺旋，梢上收细（o.curvedRootlets 只给小岛传，主岛的根须不动） */
        const curl = !!o.curvedRootlets;
        const N = curl ? 20 : 14, pts = [], a = seed * 1.7, sw = (0.06 + (seed % 1) * 0.1) * sc;
        const ox = Math.cos(a) * spread, oz = Math.sin(a) * spread;
        for (let i = 0; i < N; i++) {
          const u = i / (N - 1), out = 0.45 * sc * Math.min(1, u / 0.4);
          const bend = curl ? 0.5 * sc * Math.sin(Math.min(1, u / 0.6) * 1.3) : 0;
          const spin = curl ? Math.cos(u * 2.6 + a) * 0.18 * sc * u : 0;
          pts.push(new THREE.Vector3(
            p.x + ox + nrm.x * (out + bend) + Math.sin(u * 2.1 + a) * sw * u - nrm.z * spin,
            p.y + nrm.y * out * 0.5 - len * (curl ? Math.pow(u, 1.22) : u),
            p.z + oz + nrm.z * (out + bend) + Math.cos(u * 1.8 + a) * sw * u + nrm.x * spin));
        }
        const tipR = (curl ? 0.012 : 0.03) * sc;
        queueTube(makeRootGeometry(pts, r0, tipR, seed + 0.7, 4, null, curl ? 10 : 8).geometry, o.material, o.group, false);
        o.tubes.push({ pts: pts.map(v => [v.x, v.y, v.z]), radii: pts.map((_, i) => r0 + (tipR - r0) * Math.pow(i / (pts.length - 1), 0.88)), kind: "rootlet" });
      };
      /* 根须：柱子的梢垂 3–5 根（长 4–8 个岛的单位）；中等根的梢到了下半截偶尔垂一根。
         粗细 = 长它那一截的 0.4 倍（柱子的梢 0.06–0.12、中等根的 0.03–0.05）：原先固定 0.26 / 0.12，比中等根还粗（2026-11-30 按调研重做粗细） */
      Array.from(tipInfo.values()).forEach((tip, k) => {
        const t = tip.t;
        if (t < 0.5) return;
        const big = tip.kind === "trunk";
        const th = Math.atan2(tip.p.z, tip.p.x);
        if (o.rootletHits(th, t)) return;
        const count = big ? 3 + Math.floor(rr() * 3) : (t > 0.72 && rr() < 0.35 ? 1 : 0);
        const p = tip.p.clone().addScaledVector(tip.n, tip.r * 0.3), nrm = tip.n.clone();
        const r0 = Math.min((big ? 0.12 : 0.05) * sc, Math.max((big ? 0.06 : 0.03) * sc, tip.r * 0.4));
        const leafRnd = mulberry32(20261204 + k * 131);   /* 根须梢上的叶用自己种子：不打乱 rr() 那条序列（根网的布局不能动） */
        for (let q = 0; q < count; q++) {
          const L = ((big ? 4 : 2.5) + rr() * (big ? 4 : 2.5)) * sc;
          rootlet(p, nrm, L, r0, k * 1.3 + q * 0.7, (big ? 1.0 : 0.35) * sc);
          /* 梢上挂一小簇叶：光秃秃一根细线吊在岛底太像铁丝 */
          if (o.curvedRootlets && o.leaves && q === 0) {
            const lx = p.x + nrm.x * 0.35 * sc, lz = p.z + nrm.z * 0.35 * sc, ly = p.y - L + 0.18 * sc;
            for (let m = 0; m < 3; m++) o.leaves.push({
              x: lx + (leafRnd() - 0.5) * 0.2 * sc, y: ly + (leafRnd() - 0.5) * 0.14 * sc, z: lz + (leafRnd() - 0.5) * 0.2 * sc,
              s: (0.34 + leafRnd() * 0.12) * sc, rx: (leafRnd() - 0.5) * 1.1, ry: leafRnd() * 6.283, rz: (leafRnd() - 0.5) * 1.1,
              k: leafRnd(), sw: 0, amp: 0
            });
          }
        }
      });
      if (o.moss) {
        /* 根上的苔垫：只在柱子的上一截，放在柱子的表面上 */
        const rootMossCount = Math.min(28, mossSpots.length), rootMoss = new THREE.InstancedMesh(mossGeo, mossMat, Math.max(1, rootMossCount)), mossTint = new THREE.Color();
        for (let i = 0; i < rootMossCount; i++) {
          const spot = mossSpots[Math.floor(rr() * mossSpots.length)];
          dummy.position.copy(spot.p).addScaledVector(spot.n, spot.r * 0.96);
          dummy.rotation.set(rr() * 3, rr() * 3, rr() * 3);
          const sm = (0.24 + rr() * 0.3) * sc;
          dummy.scale.set(sm, sm * 0.4, sm);
          dummy.updateMatrix();
          rootMoss.setMatrixAt(i, dummy.matrix);
          mossTint.setRGB(0.3 + rr() * 0.1, 0.4 + rr() * 0.12, 0.16 + rr() * 0.06);
          rootMoss.setColorAt(i, mossTint);
        }
        rootMoss.castShadow = false;
        rootMoss.receiveShadow = true;
        if (rootMoss.instanceColor) rootMoss.instanceColor.needsUpdate = true;
        o.group.add(rootMoss);
      }
      return axes;
    }
    const axes = buildRootTubes(rootEnv, { group: mainGroup, material: rootMaterial, leaves: rootLeaves, moss: true, tubes: rootTubesCache, rnd: rr32, rootletHits, scale: 1 });
    /* 粗根的轴线（岛的单位坐标 + 半径）：岛体补完那一段拿它让岩台和石钟避开粗根 */
    const trunkAxis = [];
    for (const tp of axes.trunks) trunkAxis.push({ x: tp.p.x, y: tp.p.y, z: tp.p.z, r: tp.r });

    /* 一小簇常春藤叶（2026-11-29）：四片浅裂的叶子从一个点往不同方向摊开，叶尖朝外、往下搭一点，中脉凹、两边翘。
       原先是一片三个菱形交叉成的「星」。卫星岛的叶（leafGeo.clone）和根上的叶共用这一个形状 */
    const leafPositions = [];
    const leafIndices = [];
    {
      const IVY = [[0, 0], [-0.5, 0.22], [-0.18, 0.5], [0, 1], [0.18, 0.5], [0.5, 0.22]];   /* 叶缘：从叶柄绕一圈，y 是 0 叶柄 → 1 叶尖 */
      const SIZES = [1, 0.84, 0.72, 0.6];
      for (let k = 0; k < 4; k++) {
        const yaw = k * Math.PI / 2 + (k - 1.5) * 0.4, cy = Math.cos(yaw), sy = Math.sin(yaw), sz = SIZES[k], base = leafPositions.length / 3;
        const put = (px, py) => {
          const across = px * sz * 0.62, along = py * sz;          /* 叶子长 1、宽约 0.57 */
          const fold = Math.abs(px) * 0.1 * sz;                      /* 中脉凹、两边翘 */
          const droop = -py * py * 0.22 * sz;                        /* 叶尖往下搭 */
          leafPositions.push(across * cy - along * sy, fold + droop, across * sy + along * cy);
        };
        put(0, 0.4);                                                 /* 中心 */
        IVY.forEach(q => put(q[0], q[1]));
        for (let q = 0; q < IVY.length; q++) leafIndices.push(base, base + 1 + q, base + 1 + ((q + 1) % IVY.length));
      }
    }    const leafGeo = new THREE.BufferGeometry();
    leafGeo.setAttribute('position', new THREE.Float32BufferAttribute(leafPositions, 3));
    leafGeo.setIndex(leafIndices);
    leafGeo.computeVertexNormals();
    /* aWt = 1：整片叶子跟着梢头一起摆；风摆补丁在建造末尾由 addInstSway 接上（2026-11-25） */
    leafGeo.setAttribute('aWt', new THREE.Float32BufferAttribute(new Float32Array(leafPositions.length / 3).fill(1), 1));
    const leafMat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true, side: THREE.DoubleSide, envMapIntensity: 0.3 });
    const allLeaves = rootLeaves.concat(vineLeaves);           /* 先是根上的叶，再是藤上的叶 */
    const leaves = new THREE.InstancedMesh(leafGeo, leafMat, Math.max(1, allLeaves.length));
    /* 相位：藤叶用它所在那根茎的（同相才贴得住）；其余按位置给。aSw、aAmp：在茎上的位置和那根茎的摆幅，不在茎上的是 0 */
    leafGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(
      new Float32Array(allLeaves.map((l, i) => l.ph != null ? l.ph : l.x * 0.21 + l.z * 0.17 + i * 2.39996)), 1));
    leafGeo.setAttribute('aSw', new THREE.InstancedBufferAttribute(new Float32Array(allLeaves.map(l => l.sw || 0)), 1));
    leafGeo.setAttribute('aAmp', new THREE.InstancedBufferAttribute(new Float32Array(allLeaves.map(l => l.amp || 0)), 1));
    const leafPalette = PAL.vine.leaves;
    for (let i = 0; i < leafRandDebt; i++) rand();               /* 原来给藤叶取色时取掉的随机数（藤叶自己带随机数了） */
    allLeaves.forEach((l, i) => {
      dummy.position.set(l.x, l.y, l.z);
      dummy.rotation.set(l.rx, l.ry, l.rz);
      dummy.scale.set(l.s * 0.85, l.s * 0.75, l.s * 0.9);
      dummy.updateMatrix();
      leaves.setMatrixAt(i, dummy.matrix);
      /* 取色也用自己的随机数（根上的叶原先从建造器的序列里取的那一份，记在 leafRandDebt 里还掉了） */
      const pick = l.k, vary = rv();
      const c = new THREE.Color(leafPalette[Math.floor(pick * leafPalette.length) % leafPalette.length]).convertSRGBToLinear();
      c.multiplyScalar(0.85 + vary * 0.3);
      leaves.setColorAt(i, c);
    });
    leaves.count = allLeaves.length;
    if (leaves.instanceColor) leaves.instanceColor.needsUpdate = true;
    mainGroup.add(leaves);
    // ---------- Small satellite island (about 1/10 area) ----------
    const miniIsland = new THREE.Group();
    miniIsland.position.set(29.9, -7.0, 16.6);   /* 2026-12-03：往外挪 2.4（离主岛瀑布的缝隙 311 → 405 个世界单位） */
    scene.add(miniIsland);
    miniIsland.visible = includeMini;

    const MINI_SEG = 128;
    const MINI_RINGS = 40;
    const MINI_DEPTH = 10.0;
    const miniRingRadius = 4.7;
    const miniOutflowTheta = 0.95;
    /* 小岛上垂下来的藤在风里的摆幅（岛的单位）。茎（合并的管子）和茎上的叶要用同一个数，风里才贴得住 */
    const MINI_VINE_SWING = 0.12;
    const miniTmp = new THREE.Vector3();

    function miniRim(theta) {
      return 7.0 * (1 + 0.075 * Math.sin(3 * theta + 0.8) + 0.05 * Math.sin(5 * theta - 1.3) + 0.03 * Math.sin(7 * theta + 2.1));
    }

    function miniHeartField(x, z) {
      const hx = x / 2.45;
      const hz = -z / 2.2;
      const a = hx * hx + hz * hz - 1;
      return a * a * a - hx * hx * hz * hz * hz;
    }
    function miniInHeart(x, z) {
      return miniHeartField(x, z) < 0;
    }

    /* 心形田画出来的轮廓（贝塞尔曲线；下面「Heart-shaped tilled soil」那段拿它建田面的网格）。
       判田里田外、量田面的高度都以它为准（2026-12-06）：土色原先按上面那条隐式曲线 miniHeartField 收边，
       可两条线并不重合——隐式的宽出去一圈（叶瓣处约 0.8）：田外留下一圈不长草的褐色秃边。
       草和花那两段散布的随机序列动不了，照旧让开隐式心形；秃边里另补一层草（见「心形田外面的那一圈补草」） */
    const heartShape = new THREE.Shape();
    heartShape.moveTo(0, -2.25);
    heartShape.bezierCurveTo(-2.5, -0.5, -2.4, 2.1, -0.85, 2.1);
    heartShape.bezierCurveTo(-0.35, 2.1, 0, 1.25, 0, 0.82);
    heartShape.bezierCurveTo(0, 1.25, 0.35, 2.1, 0.85, 2.1);
    heartShape.bezierCurveTo(2.4, 2.1, 2.5, -0.5, 0, -2.25);
    /* 轮廓的多边形（和 ShapeGeometry(heartShape, 32) 同一档采样；形状坐标的 y = −岛坐标的 z）：射线法判里外。
       k = 把轮廓按原点放大 k 倍再判（边框网格是 1.055 倍） */
    const heartOutline = heartShape.getPoints(32).map(p => [p.x, -p.y]);
    function miniInHeartDrawn(x, z, k) {
      x /= k || 1; z /= k || 1;
      let inside = false;
      for (let i = 0, j = heartOutline.length - 1; i < heartOutline.length; j = i++) {
        const a = heartOutline[i], b = heartOutline[j];
        if ((a[1] > z) !== (b[1] > z) && x < (b[0] - a[0]) * (z - a[1]) / (b[1] - a[1]) + a[0]) inside = !inside;
      }
      return inside;
    }
    /* 田面比地形网格抬高多少（岛单位）：公称 0.055（约 2.2 个世界单位），自己再高低 ±0.006。
       要留够：深度缓冲在今日页的机位（600）一个刻度 0.02 个世界单位、远看（2400）0.34——原先抬 0.02–0.04（约 1 个世界单位），
       远看只隔三四个刻度。建田面和 miniMeshHeight 用的是同一个式子 */
    const HEART_LIFT = 0.055;
    const heartLift = (x, z) => HEART_LIFT + (fbm(x * 1.8 + 2.3, z * 1.8 - 1.7, 2) - 0.5) * 0.012;

    /* ---------- 卫星岛的溪流（2026-12-01 重做；形状在 demo/stream-model.js，纯计算、有单测）----------
       原先：一条 0.3 宽的淡蓝带子平铺在草上，边缘是折线锯齿，宽窄一律、一路匀速下降；泉眼是一块浅蓝圆片叠在溪流头上；
       草地的纹理透过八成透明的水面，像水里长着草；泡沫和水纹还在往源头上爬。
       现在：源头潭（就在石圈的缺口里）→ 两道浅滩各带一级小跌水 → 跌口潭 → 水帘；地形按断面开挖（河床 / 水边 / 沙岸 / 草地），
       水边铺一条细的河岸带；石头贴着水边，浅滩上各一块踏石；白水在跌水和跌口潭 */
    /* 水一直到岛沿（2026-12-01）：0.99 时水边离岛沿还差 0.07——水边到岛沿之间露一条没水的河床，水帘从这条水边
       往下挂，等于从石头顶上冒出来。0.998：水边就压在岛沿上，水帘从水的边缘起步 */
    const miniStreamR1 = miniRim(miniOutflowTheta) * 0.998;
    const miniStream = makeStream({
      theta: miniOutflowTheta, y0: 1.15, y1: 0.8,
      ctrl: [[4.05, 0.02], [4.75, 0], [5.5, 0.275], [6.3, 0.126], [miniStreamR1, 0]]   /* 中线的控制点：径向距离、横向偏移 */
    });
    const miniStreamInfo = miniStream.info;
    /* 老的溪流（2026-12-01 留着）：草和花散布里「让开溪流」「坡太陡」两处判断决定一次尝试取几个随机数——换成新的，
       建造器那条顺序固定的随机序列就从这儿起错位，后面所有散布（连云）都挪窝。新老中线只差几个百分点，
       老的让开范围照样盖得住新的河岸带 */
    const miniOldR1 = miniRim(miniOutflowTheta) * 0.99;      /* 老溪流的终点：草和花的散布判断照旧按它，一个数都不能变 */
    const miniOldSamples = new THREE.CatmullRomCurve3([
      new THREE.Vector3(Math.cos(miniOutflowTheta) * (miniRingRadius + 0.05), 0, Math.sin(miniOutflowTheta) * (miniRingRadius + 0.05)),
      new THREE.Vector3(Math.cos(miniOutflowTheta + 0.05) * 5.5, 0, Math.sin(miniOutflowTheta + 0.05) * 5.5),
      new THREE.Vector3(Math.cos(miniOutflowTheta + 0.02) * 6.3, 0, Math.sin(miniOutflowTheta + 0.02) * 6.3),
      new THREE.Vector3(Math.cos(miniOutflowTheta) * miniOldR1, 0, Math.sin(miniOutflowTheta) * miniOldR1)
    ], false, 'centripetal').getSpacedPoints(18);
    function miniOldInfo(x, z) {
      let bestD = 1e9, bestY = 0;
      for (let i = 0; i < miniOldSamples.length; i += 2) {
        const p = miniOldSamples[i], d = Math.hypot(x - p.x, z - p.z);
        if (d < bestD) { bestD = d; bestY = lerp(1.15, 0.8, Math.pow(i / 18, 0.9)); }
      }
      return { d: bestD, y: bestY };
    }

    function miniLawnHeight(x, z) {
      const r = Math.hypot(x, z);
      let h = 1.2 + 0.2 * Math.exp(-Math.pow(r / 5.2, 2) * 1.2);
      h += (fbm(x * 0.45 + 3.1, z * 0.45 - 2.4, 2) - 0.5) * 0.07;
      h += 0.32 * smoothstep(miniRingRadius + 0.15, miniRingRadius - 0.75, r);
      return h;
    }

    function miniTerrainHeight(x, z) {
      let h = miniLawnHeight(x, z);
      const rn = Math.hypot(x, z) / miniRim(Math.atan2(z, x));
      h -= smoothstep(0.84, 1.0, rn) * 0.35;
      const si = miniStreamInfo(x, z);
      if (si.d < si.hw + STREAM_APRON) {
        /* 按断面挖。外沿往里 0.06 以内再挖低 0.02：细的河岸带网格盖在上面，不和粗的地形网格闪 */
        h = Math.min(h, miniStream.channelHeight(si, h) - 0.02 * (1 - smoothstep(si.hw + STREAM_APRON - 0.06, si.hw + STREAM_APRON, si.d)));
      }
      const heartMask = smoothstep(0.12, -0.06, miniHeartField(x, z));
      h -= heartMask * 0.13;
      return h;
    }
    /* 老的地形高度：只给草和花的散布判断坡度用（见 miniOldInfo 上面那段）——老的宽而浅的河道 */
    function miniTerrainHeightOld(x, z) {
      let h = miniLawnHeight(x, z);
      const rn = Math.hypot(x, z) / miniRim(Math.atan2(z, x));
      h -= smoothstep(0.84, 1.0, rn) * 0.35;
      const oi = miniOldInfo(x, z);
      if (oi.d < 0.9) h = lerp(h, oi.y - 0.1, smoothstep(0.9, 0.15, oi.d) * 0.85);
      const heartMask = smoothstep(0.12, -0.06, miniHeartField(x, z));
      h -= heartMask * 0.13;
      return h;
    }

    const miniColor = new THREE.Color();
    const miniRock = new THREE.Color();
    const miniSoilColor = new THREE.Color(0x3f2c1d).convertSRGBToLinear();
    const miniWetColor = new THREE.Color(0x6f5f40).convertSRGBToLinear();   /* 水边的湿沙 */
    const miniBedColor = new THREE.Color(0x9a8a62).convertSRGBToLinear();    /* 河床：带土黄的沙 */
    function miniTerrainColor(x, z, h, slope, lawn) {
      const n = fbm(x * 0.45 + 2.1, z * 0.45 + 7.3, 3);
      /* 和主岛同一个口径（2026-12-03）：原先 0.25 + 0.8n，比主岛的 0.18 + 1.0n 偏亮，再叠一层 0.2 的干草色；
         默认机位取样小岛比主岛亮 20–30%、发灰发薄荷。现在照主岛那条走，整体再压 8% */
      miniColor.copy(COL.grassDark).lerp(COL.grassLight, clamp(0.18 + n * 1.0, 0, 1));
      miniColor.lerp(COL.grassDry, smoothstep(0.58, 0.84, n) * 0.16);
      miniColor.multiplyScalar(0.88);
      miniRock.copy(COL.rock).lerp(COL.rockDark, n);
      miniColor.lerp(miniRock, smoothstep(0.8, 1.2, slope) * 0.28);
      /* 河岸带：沙岸是沙色，贴着水的一线是更深的湿沙，河床偏土黄。lawn = 这一点按没溪流的草地算（粗地形网格用，见下） */
      if (!lawn) {
        const si = miniStreamInfo(x, z);
        miniColor.lerp(COL.sand, (1 - smoothstep(si.hw + 0.06, si.hw + STREAM_APRON + 0.04, si.d)) * 0.6);
        if (si.d < si.hw + 0.05) miniColor.lerp(miniWetColor, 0.65 * (1 - smoothstep(si.hw - 0.02, si.hw + 0.05, si.d)));
        if (si.d < si.hw) miniColor.lerp(miniBedColor, 0.5);
      }
      /* 心形田外面的「脏晕」（2026-12-03）：土色过渡带原先是 0.12…−0.06，摊到心形外面约 0.5 个单位，
         成了一圈褐色模糊晕。收成 0.015…−0.012：土色只留在心形网格底下，外面是干净的草。
         按田的真实轮廓判（2026-12-06）：原先那道边跟着隐式曲线走，而隐式的比画出来的田宽出一圈，那一圈照旧是土色。
         现在按 heartShape 判，再往里收一成（0.9）：地形网格一格有 0.1–0.2 宽，顶点色是渐变的，收一点才不在田边留土色的花边 */
      const heartTint = miniInHeartDrawn(x, z, 0.9) ? 1 : 0;
      miniColor.lerp(miniSoilColor, heartTint * 0.9);
      miniColor.multiplyScalar(0.92 + n * 0.14);
      return miniColor;
    }

    const miniPositions = [];
    const miniColors = [];
    const miniUvs = [];
    const miniIndices = [];
    const miniCenterH = miniTerrainHeight(0, 0);
    miniPositions.push(0, miniCenterH, 0);
    const miniCenterColor = miniTerrainColor(0, 0, miniCenterH, 0);
    miniColors.push(miniCenterColor.r, miniCenterColor.g, miniCenterColor.b);
    miniUvs.push(0, 0);
    for (let i = 1; i <= MINI_RINGS; i++) {
      const t = i / MINI_RINGS;
      for (let j = 0; j < MINI_SEG; j++) {
        const theta = (j / MINI_SEG) * Math.PI * 2;
        const R = miniRim(theta) * t;
        const x = Math.cos(theta) * R;
        const z = Math.sin(theta) * R;
        const h = miniTerrainHeight(x, z);
        const e = 0.3;
        const hx = miniTerrainHeight(x + e, z);
        const hz = miniTerrainHeight(x, z + e);
        const slope = Math.hypot(hx - h, hz - h) / e;
        miniPositions.push(x, h, z);
        miniUvs.push(x / 2, z / 2);   /* 2026-12-03：原先和主岛一样按 6 个单位铺一张，小岛半径才 7，贴图放大了三倍——近看是一块块霉斑 */
        /* 河岸带范围内的地形顶点按草地算色：粗网格一格 0.2–0.3，一格跨过溪流时带沙色的顶点会把整格染淡，
           探出河岸带网格的外沿就是一块块浅斑。带内的地形反正被河岸带网格盖着，颜色由那条细网格自己画 */
        const siT = miniStreamInfo(x, z);
        const c = miniTerrainColor(x, z, h, slope, siT.d < siT.hw + STREAM_APRON + 0.45);
        miniColors.push(c.r, c.g, c.b);
      }
    }
    for (let j = 0; j < MINI_SEG; j++) {
      const a = 1 + j;
      const b = 1 + ((j + 1) % MINI_SEG);
      miniIndices.push(0, b, a);
    }
    for (let i = 1; i < MINI_RINGS; i++) {
      const rowA = 1 + (i - 1) * MINI_SEG;
      const rowB = 1 + i * MINI_SEG;
      for (let j = 0; j < MINI_SEG; j++) {
        const j2 = (j + 1) % MINI_SEG;
        const a = rowA + j, b = rowA + j2, c = rowB + j, d = rowB + j2;
        miniIndices.push(a, b, c);
        miniIndices.push(b, d, c);
      }
    }
    const miniTerrainGeo = new THREE.BufferGeometry();
    miniTerrainGeo.setAttribute('position', new THREE.Float32BufferAttribute(miniPositions, 3));
    miniTerrainGeo.setAttribute('color', new THREE.Float32BufferAttribute(miniColors, 3));
    miniTerrainGeo.setAttribute('uv', new THREE.Float32BufferAttribute(miniUvs, 2));
    miniTerrainGeo.setIndex(miniIndices);
    miniTerrainGeo.computeVertexNormals();
    const miniTerrain = new THREE.Mesh(miniTerrainGeo, terrainMaterial);
    miniTerrain.castShadow = true;
    miniTerrain.receiveShadow = true;
    miniIsland.add(miniTerrain);

    const lipPositions = [];
    const lipUvs = [];
    const lipIndices = [];
    for (let j = 0; j <= MINI_SEG; j++) {
      const th = (j / MINI_SEG) * Math.PI * 2;
      const rOuter = miniRim(th);
      const rInner = rOuter * 0.985;
      const xi = Math.cos(th) * rInner, zi = Math.sin(th) * rInner;
      const xo = Math.cos(th) * rOuter, zo = Math.sin(th) * rOuter;
      lipPositions.push(xi, miniTerrainHeight(xi, zi) + 0.022, zi);
      lipPositions.push(xo, miniTerrainHeight(xo, zo) + 0.012, zo);
      lipUvs.push(xi / 2, zi / 2, xo / 2, zo / 2);   /* 和地形同一个贴图尺度（2026-12-03）：原先横向 0–1 拉在 1.5% 的窄带上，糊成一条浅边 */
    }
    for (let j = 0; j < MINI_SEG; j++) {
      const a = j * 2, b = j * 2 + 1, c = j * 2 + 2, d = j * 2 + 3;
      lipIndices.push(a, c, b, b, c, d);
    }
    const miniLipGeo = new THREE.BufferGeometry();
    miniLipGeo.setAttribute('position', new THREE.Float32BufferAttribute(lipPositions, 3));
    miniLipGeo.setAttribute('uv', new THREE.Float32BufferAttribute(lipUvs, 2));
    miniLipGeo.setIndex(lipIndices);
    miniLipGeo.computeVertexNormals();
    const miniLipMat = new THREE.MeshStandardMaterial({
      map: grassTexture, color: new THREE.Color(0x6f7a58), roughness: 1, metalness: 0, side: THREE.DoubleSide   /* 2026-12-03：和草坪平均色一致（grassLight 那种饱和绿在小岛上成了一条亮绿描边） */
    });
    const miniLip = new THREE.Mesh(miniLipGeo, miniLipMat);
    miniLip.receiveShadow = true;
    miniIsland.add(miniLip);

    /* 绕一圈首尾相接的 fbm（2026-11-30，用户：小岛崖壁上有一道竖缝）：fbm 喂的是角度，不是周期的——0 和 2π 是同一个方向，
       取值却不一样，崖壁在那里断开一道竖缝（位置、颜色都对不上）。后半圈渐渐换成「从 −2π 接着数」的那一份：
       两头的值和斜率都一样，前半圈和原来一模一样 */
    const ringFbm = (theta, kx, offX, ky, oct) => {
      theta = theta % (Math.PI * 2); if (theta < 0) theta += Math.PI * 2;
      const a = fbm(theta * kx + offX, ky, oct), w = smoothstep(0, 1, theta / (Math.PI * 2));
      return w === 0 ? a : a + (fbm((theta - Math.PI * 2) * kx + offX, ky, oct) - a) * w;
    };
    /* smooth（2026-11-30）：去掉岩块的进出和竖向的锯齿，只剩大形状——根的布局在这上面算（同主岛的 cliffPoint(…, true)） */
    function miniCliffPoint(theta, t, target, smooth) {
      theta = theta % (Math.PI * 2); if (theta < 0) theta += Math.PI * 2;
      const rr = miniRim(theta);
      const bx = Math.cos(theta) * rr;
      const bz = Math.sin(theta) * rr;
      const rimY = miniTerrainHeight(bx, bz);
      /* 跌水口的壁面（2026-12-01 穿模 → 2026-12-03 修凹洞）：水帘的板子挂在离轴 6.82–6.98 的地方，而崖壁顶上一圈
         往外鼓（鼓包 + 乱石，最外量到 7.85）——水帘的上段原来埋在石头里，从石面里穿出来。跌水口 ±0.10 以内把
         鼓包、乱石都收掉（水帘后面是光滑的壁面，不穿模）；上一版在这里还往里挖了一道 12% 的槽，结果岛沿上被
         掏出一个大凹洞、看着像把岛切开让给瀑布（用户 2026-12-03）——槽去掉，只收平鼓包。
         收平之后壁面就是岛沿半径往下收的剖面，水帘离轴 6.84–7.04，够它落下去；岩层棱、岩台、根在这之前就都让开了跌水口 ±0.18–0.22 */
      const fallN = 1 - smoothstep(0.09, 0.20, Math.abs(angDiff(theta, miniOutflowTheta)));
      let rf = 1 - 0.9 * Math.pow(smoothstep(0.2, 1, t), 1.2);
      rf += 0.055 * Math.sin(Math.PI * clamp(t / 0.4, 0, 1)) * (1 - fallN);
      const amp = smoothstep(0, 0.08, t) * (1 - fallN);
      if (!smooth) {
        const n = fbm(Math.cos(theta) * 2.4 + 3.7, Math.sin(theta) * 2.4 - 1.2 + t * 2.0, 3);
        rf *= 1 + (0.12 * (n - 0.5) + 0.06 * (ringFbm(theta, 5.1, 2.3, t * 6.1 + 4.4, 3) - 0.5)) * amp;
        rf += 0.045 * Math.sin(t * Math.PI * 8 + theta * 3) * (1 - t) * amp;     /* 3（整数圈）才接得上，原先是 2.5 */
      }
      const driftX = 0.9 * t * t, driftZ = -0.5 * t * t;
      const jag = smooth ? 0 : (ringFbm(theta, 6.5, 0, t * 20.0, 2) - 0.5) * 0.7 * amp;
      const y = rimY - (0.22 * t + 0.78 * Math.pow(t, 1.8)) * MINI_DEPTH + jag;
      target.set(bx * rf + driftX, y, bz * rf + driftZ);
      return target;
    }

    const MINI_CLIFF_LEVELS = 18;
    const MINI_SEAM = MINI_SEG + 1;          /* 每环多一列：第一列和最后一列是同一个方向，贴图坐标从 4 接回 0（2026-11-30） */
    const miniCliffPos = [];
    const miniCliffCol = [];
    const miniCliffUvs = [];
    const miniCliffIndices = [];
    for (let i = 0; i <= MINI_CLIFF_LEVELS; i++) {
      const t = i / MINI_CLIFF_LEVELS;
      for (let j = 0; j <= MINI_SEG; j++) {
        const theta = (j / MINI_SEG) * Math.PI * 2;
        miniCliffPoint(theta, t, miniTmp);
        miniCliffPos.push(miniTmp.x, miniTmp.y, miniTmp.z);
        /* 贴图横竖一个尺度（同主岛 2026-11-29 的改法）：一圈铺几次按这一环的周长算，往下收窄跟着减。
           原先每环都铺 4 次：顶上一次 11 个单位、竖向一次 2.9 个，横向拉长近四倍；到底下又被压扁 */
        const rad = Math.hypot(miniTmp.x - 0.9 * t * t, miniTmp.z + 0.5 * t * t) || 1;
        miniCliffUvs.push(theta * rad / 3.05, t * 4.2);   /* 2026-12-03：3.5 → 4.2，横纹细一点，少一点「木纹」感 */
        const band = ringFbm(theta, 4.0, 1.7, t * 6.0 + 3.1, 3);
        const dark = smoothstep(0.5, 0.82, ringFbm(theta, 6.2, t * 4.0, t * 10.0, 3));
        const col = new THREE.Color(COL.cliffA).lerp(COL.cliffB, band);
        col.lerp(COL.cliffDark, dark * 0.55);
        const layer = 0.5 + 0.5 * Math.sin(t * 30.0 + 0.8 + ringFbm(theta, 2.0, 0, t * 3.0, 2) * 1.8);
        col.lerp(COL.sand, (0.6 + layer * 0.24) * 0.4);   /* 卫星岛崖壁：沙色只留四成，往主岛的灰靠（两座岛原本颜色不统一） */
        col.lerp(COL.cliffDark, (1 - layer) * 0.09);
        const mossAmt = smoothstep(0.12, 0.008, t) * (0.2 + 0.34 * ringFbm(theta, 5.0, 0, t * 9.0, 3));   /* 2026-12-03：顶上一圈苔带原来是深橄榄色的一整条，远看像草沿下面空了一截 */
        col.lerp(COL.moss, clamp(mossAmt, 0, 1) * 0.55);
        miniCliffCol.push(col.r, col.g, col.b);
      }
    }
    /* 原先最后一列绕回第一列：接缝的那一个四边形把贴图从 3.97 直接拉回 0，四次重复挤在一个格子里，糊成一条竖带 */
    for (let i = 0; i < MINI_CLIFF_LEVELS; i++) {
      const rowA = i * MINI_SEAM, rowB = (i + 1) * MINI_SEAM;
      for (let j = 0; j < MINI_SEG; j++) {
        const a = rowA + j, b = a + 1, c = rowB + j, d = c + 1;
        miniCliffIndices.push(a, b, c);
        miniCliffIndices.push(b, d, c);
      }
    }
    /* 岩尖：原先最下面一环直接用一个顶点收成尖，扇形的每个三角形都把贴图从各自的 u 拉到同一点——尖上拧成一团风车。
       现在沿着母线再插 6 环（还在原来那个锥面上，外形不变），贴图的横向尺度跟着周长一起收，最后那个扇面半径只有 0.16 */
    const miniBottomRow = MINI_CLIFF_LEVELS * MINI_SEAM;
    const miniApexRings = 6;
    const miniApexX = 0.9, miniApexZ = -0.5;
    const miniApexY = miniTerrainHeight(Math.cos(0.9) * miniRim(0.9), Math.sin(0.9) * miniRim(0.9)) - MINI_DEPTH - 0.7;
    for (let k = 1; k <= miniApexRings; k++) {
      const f = k / (miniApexRings + 1), s = Math.cos(f * Math.PI / 2);
      for (let j = 0; j <= MINI_SEG; j++) {
        const b = (miniBottomRow + j) * 3, u = b / 3 * 2;
        miniCliffPos.push(
          miniApexX + (miniCliffPos[b] - miniApexX) * s,
          miniApexY + (miniCliffPos[b + 1] - miniApexY) * s,
          miniApexZ + (miniCliffPos[b + 2] - miniApexZ) * s);
        miniCliffUvs.push(miniCliffUvs[u], 4.2 + f * 0.3);   /* 2026-12-03：不再乘 s——原先顶上几环的 u 一起收到 0，纹理挤成一圈放射状星芒 */
        miniCliffCol.push(
          miniCliffCol[b] + (COL.cliffDark.r - miniCliffCol[b]) * f,
          miniCliffCol[b + 1] + (COL.cliffDark.g - miniCliffCol[b + 1]) * f,
          miniCliffCol[b + 2] + (COL.cliffDark.b - miniCliffCol[b + 2]) * f);
      }
      const rowA = (MINI_CLIFF_LEVELS + k - 1) * MINI_SEAM, rowB = (MINI_CLIFF_LEVELS + k) * MINI_SEAM;
      for (let j = 0; j < MINI_SEG; j++) {
        const a = rowA + j, b = a + 1, c2 = rowB + j, d = c2 + 1;
        miniCliffIndices.push(a, b, c2);
        miniCliffIndices.push(b, d, c2);
      }
    }
    /* 最后的扇面：每个三角形自己一个尖顶点，u 和这一段底边的起点相同 */
    const miniLastRow = (MINI_CLIFF_LEVELS + miniApexRings) * MINI_SEAM;
    for (let j = 0; j < MINI_SEG; j++) {
      miniCliffPos.push(miniApexX, miniApexY, miniApexZ);
      miniCliffCol.push(COL.cliffDark.r, COL.cliffDark.g, COL.cliffDark.b);
      miniCliffUvs.push(miniCliffUvs[(miniLastRow + j) * 2], 4.5);
      miniCliffIndices.push(miniLastRow + j, miniLastRow + j + 1, miniCliffPos.length / 3 - 1);
    }
    const miniCliffGeo = new THREE.BufferGeometry();
    miniCliffGeo.setAttribute('position', new THREE.Float32BufferAttribute(miniCliffPos, 3));
    miniCliffGeo.setAttribute('color', new THREE.Float32BufferAttribute(miniCliffCol, 3));
    miniCliffGeo.setAttribute('uv', new THREE.Float32BufferAttribute(miniCliffUvs, 2));
    miniCliffGeo.setIndex(miniCliffIndices);
    miniCliffGeo.computeVertexNormals();
    /* 小岛的崖壁用自己的材质（2026-12-03）：主岛那份是平直着色的（flatShading: true），小岛的锥面只有 18×128 格，
       平直着色出来是一根根竖褶；夜里又吃不到光、整根全黑。克隆一份：平滑着色 + 一点自发光 */
    const miniCliffMaterial = cliffMaterial.clone();
    miniCliffMaterial.flatShading = false;
    miniCliffMaterial.emissive = new THREE.Color(0x030408);   /* 只要夜里别全黑；0x0a0b10 白天把岩壁洗成灰白 */
    miniCliffMaterial.emissiveIntensity = 1;
    miniCliffMaterial.needsUpdate = true;
    const miniCliff = new THREE.Mesh(miniCliffGeo, miniCliffMaterial);
    miniCliff.name = 'mini-cliff';            /* 审计脚本按名字找（原先按顶点数，一改网格就对不上） */
    miniCliff.castShadow = true;
    miniCliff.receiveShadow = true;
    miniIsland.add(miniCliff);

    /* 岩层棱（2026-11-30 重做，照主岛的岩层棱按岛的大小缩）：5 道，断续的（噪声低于门槛就断开），跌水口底下让开，不戳穿水帘；
       截面有厚度（下根 → 外沿的底 → 外沿的顶 → 上根），灰褐色（主岛那套 grey）。
       原先是 7 道首尾相连的整圈，每道只有两个顶点的一条斜带、沙色——像一摞箍着盘子的塔。
       最下面两道（0.74 / 0.86）去掉：那里岛已经收成尖的，一圈只有 2.5 和 1.3 个单位粗，再箍两道就是蛋糕尖 */
    const miniStrataTs = [0.19, 0.30, 0.41, 0.52, 0.63];   /* 2026-12-03：第一道从 0.14 往下挪——原先贴着草沿，底面全黑，连成一圈黑带 */
    /* 第 row 道棱在方位角 th 处：长着没有；长着的话探出多少（主岛 0.1–0.44，按岛的大小缩） */
    const miniStrataOn = (th, row) => ringFbm(th, 3.1, row * 5.7, row * 1.3, 3) > 0.4
      && Math.abs(angDiff(th, miniOutflowTheta)) >= 0.22;
    const miniStrataLip = (th, row) => (row === 0 ? 0.55 : 1) * (0.07 + 0.16 * ringFbm(th, 6.5, row, row * 2.2 + 3.0, 2));   /* 2026-12-03：第一道薄，其余略加厚 */
    const strataPositions = [];
    const strataColors = [];
    const strataUvs = [];
    {
      const grey = [0x7d766d, 0x69635a, 0x91887a, 0x57524c].map(h => new THREE.Color(h).convertSRGBToLinear());
      const P = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
      const push = (w, g, u, vv) => { strataPositions.push(w.x, w.y, w.z); strataColors.push(g.r, g.g, g.b); strataUvs.push(u, vv); };
      const tri = (a, b, c, g, u) => { push(a, g, u, 0); push(b, g, u, 1); push(c, g, u + 0.2, 0.5); };
      miniStrataTs.forEach((t, row) => {
        let prev = null;
        for (let j = 0; j <= MINI_SEG; j++) {
          const th = (j / MINI_SEG) * Math.PI * 2;
          const on = j < MINI_SEG && miniStrataOn(th, row);
          if (!on) { prev = null; continue; }
          const lip = miniStrataLip(th, row);
          miniCliffPoint(th, t, miniTmp);
          const rr = Math.hypot(miniTmp.x, miniTmp.z) || 1;
          const ox = miniTmp.x / rr, oz = miniTmp.z / rr;
          miniCliffPoint(th, t + 0.016, P[0]);                 /* 下根 */
          miniCliffPoint(th, t - 0.002, P[1]);                 /* 外沿的底：往壁外推出 lip */
          miniCliffPoint(th, t - 0.007, P[2]);                 /* 外沿的顶：和外沿的底差不多高，往回收一点 */
          miniCliffPoint(th, t - 0.022, P[3]);                 /* 上根 */
          P[1].x += ox * lip; P[1].z += oz * lip; P[1].y -= 0.015;   /* 2026-12-03：外沿下压、上抬，鼻头有厚度 */
          P[2].x += ox * lip * 0.9; P[2].z += oz * lip * 0.9; P[2].y += 0.06;
          const g = grey[(row + 1) % grey.length].clone().multiplyScalar(0.86 + 0.28 * ringFbm(th, 11, row, 2.5, 2));
          const u = th * 6;
          if (prev) {
            tri(prev[0], P[0], prev[1], g, u); tri(prev[1], P[0], P[1], g, u);     /* 下面：从下根斜着探出去 */
            tri(prev[1], P[1], prev[2], g, u); tri(prev[2], P[1], P[2], g, u);     /* 外沿：一道窄面 */
            tri(prev[2], P[2], prev[3], g, u); tri(prev[3], P[2], P[3], g, u);     /* 上面：斜着收回壁面 */
          }
          prev = [P[0].clone(), P[1].clone(), P[2].clone(), P[3].clone()];
        }
      });
    }
    const miniStrataGeo = new THREE.BufferGeometry();
    miniStrataGeo.setAttribute('position', new THREE.Float32BufferAttribute(strataPositions, 3));
    miniStrataGeo.setAttribute('color', new THREE.Float32BufferAttribute(strataColors, 3));
    miniStrataGeo.setAttribute('uv', new THREE.Float32BufferAttribute(strataUvs, 2));
    miniStrataGeo.computeVertexNormals();
    const miniStrataMat = new THREE.MeshStandardMaterial({
      color: 0xffffff, map: rockTexture, vertexColors: true,
      roughness: 1, metalness: 0, side: THREE.DoubleSide,
      flatShading: true,
      emissive: new THREE.Color(0x030302), emissiveIntensity: 1   /* 2026-12-03：底面不再全黑；平直着色留着（平滑以后薄片背面全暗，像一片片褐色的叶子） */
    });
    const miniStrata = new THREE.Mesh(miniStrataGeo, miniStrataMat);
    miniStrata.name = 'mini-strata';
    miniStrata.castShadow = true;
    miniStrata.receiveShadow = true;
    miniIsland.add(miniStrata);

    // Horizontal strata shelves protruding from the underside.
    /* 岩台（2026-11-30 重做）：长边顺着崖壁、贴着壁面（原先朝向乱转、离壁 0.06，像贴上去的纸片），探出 0.45–0.6，灰褐色。
       三道挪到岩层棱的中间（0.32 / 0.56 / 0.8）：原先 0.3 / 0.55 紧挨着两道棱的下面，一近一远两条线叠着 */
    const miniShelfRows = [0.32, 0.56, 0.8];
    const miniShelfPerRow = 12;
    const miniShelfCount = miniShelfRows.length * miniShelfPerRow;
    const miniShelfPalette = [0x9a928a, 0x86807a, 0xaba398, 0x7a746e];   /* 2026-12-03：原来这组从底下看是黑的 */
    const miniShelfMat = boulderMat.clone();
    miniShelfMat.emissive = new THREE.Color(0x040302);      /* 2026-12-03：底面给一点自发光，从底下看不再是黑窟窿 */
    miniShelfMat.emissiveIntensity = 1;
    const miniShelves = new THREE.InstancedMesh(boulderGeo, miniShelfMat, miniShelfCount);
    let miniShelfIndex = 0;
    miniShelfRows.forEach((t, row) => {
      for (let k = 0; k < miniShelfPerRow; k++) {
        const th = (k / miniShelfPerRow) * Math.PI * 2 + row * 0.21;
        if (Math.abs(angDiff(th, miniOutflowTheta)) < 0.22) {   /* 跌水口底下不摆（石台探出 0.6，戳穿水帘）：随机数照旧取掉，实例缩成 0 */
          for (let q = 0; q < 7; q++) rand();
          dummy.position.set(0, 0, 0); dummy.rotation.set(0, 0, 0); dummy.scale.set(0, 0, 0); dummy.updateMatrix();
          miniShelves.setMatrixAt(miniShelfIndex, dummy.matrix);
          miniShelfIndex++;
          continue;
        }
        miniCliffPoint(th, t + (((k * 0.618 + row * 0.37) % 1) - 0.5) * 0.035, miniTmp);   /* 2026-12-03：按序号错开，不再排成整齐的三圈 */
        const rr = Math.hypot(miniTmp.x, miniTmp.z) || 1;
        const ox = miniTmp.x / rr, oz = miniTmp.z / rr;
        const sw = 0.24 + rand() * 0.18;
        dummy.position.set(miniTmp.x + ox * 0.14, miniTmp.y, miniTmp.z + oz * 0.14);
        dummy.rotation.set((rand() - 0.5) * 0.12, Math.atan2(-oz, ox) + (rand() - 0.5) * 0.2, (rand() - 0.5) * 0.12);   /* 本地 x 轴朝壁外，z 轴顺着壁面（同主岛的 rotation.y = −θ） */
        dummy.scale.set(0.3 + rand() * 0.15, 0.11 + rand() * 0.06, sw * 1.4);
        dummy.updateMatrix();
        miniShelves.setMatrixAt(miniShelfIndex, dummy.matrix);
        miniShelves.setColorAt(miniShelfIndex,
          new THREE.Color(miniShelfPalette[Math.floor(rand() * miniShelfPalette.length)]).convertSRGBToLinear());
        miniShelfIndex++;
      }
    });
    if (miniShelves.instanceColor) miniShelves.instanceColor.needsUpdate = true;
    miniShelves.castShadow = true;
    miniShelves.receiveShadow = true;
    miniIsland.add(miniShelves);

    const pondNormalTexture = terrainNormalTexture.clone();
    pondNormalTexture.repeat.set(2, 2);
    pondNormalTexture.needsUpdate = true;
    const miniStreamMat = new THREE.MeshPhysicalMaterial({
      color: PAL.water.pond,
      roughness: 0.06,
      metalness: 0,
      clearcoat: 0.9,
      clearcoatRoughness: 0.08,
      normalMap: pondNormalTexture,
      normalScale: new THREE.Vector2(0.5, 0.5),
      envMapIntensity: 0.8,
      transparent: true,
      opacity: 0.78,
      side: THREE.DoubleSide
    });

    // Blue-gray stone ring with a gap for the outflow.
    const stoneCanvas = document.createElement('canvas');
    stoneCanvas.width = stoneCanvas.height = 256;
    const stoneCtx = stoneCanvas.getContext('2d');
    stoneCtx.fillStyle = PAL.water.pondStoneTex;
    stoneCtx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 90; i++) {
      const x = rand() * 256, y = rand() * 256, rr = 8 + rand() * 42;
      const g = stoneCtx.createRadialGradient(x, y, 0, x, y, rr);
      const dark = rand() > 0.5;
      g.addColorStop(0, dark ? 'rgba(86,124,126,0.22)' : 'rgba(228,244,242,0.28)');
      g.addColorStop(1, dark ? 'rgba(86,124,126,0)' : 'rgba(228,244,242,0)');
      stoneCtx.fillStyle = g;
      stoneCtx.fillRect(x - rr, y - rr, rr * 2, rr * 2);
    }
    for (let i = 0; i < 1200; i++) {
      const x = rand() * 256, y = rand() * 256;
      stoneCtx.fillStyle = rand() > 0.5 ? 'rgba(255,255,255,0.18)' : 'rgba(55,78,84,0.18)';
      stoneCtx.beginPath();
      stoneCtx.arc(x, y, 0.5 + rand() * 1.6, 0, Math.PI * 2);
      stoneCtx.fill();
    }
    stoneCtx.strokeStyle = 'rgba(62,86,92,0.38)';
    stoneCtx.lineWidth = 12;
    stoneCtx.strokeRect(6, 6, 244, 244);
    for (let i = 0; i < 9; i++) {
      let x = rand() * 256, y = rand() * 256;
      stoneCtx.strokeStyle = 'rgba(60,82,88,0.25)';
      stoneCtx.lineWidth = 1 + rand() * 2;
      stoneCtx.beginPath();
      stoneCtx.moveTo(x, y);
      for (let k = 0; k < 4; k++) {
        x += (rand() - 0.5) * 60;
        y += (rand() - 0.5) * 60;
        stoneCtx.lineTo(x, y);
      }
      stoneCtx.stroke();
    }
    const stoneTexture = new THREE.CanvasTexture(stoneCanvas);
    stoneTexture.encoding = THREE.sRGBEncoding;
    stoneTexture.anisotropy = maxAniso;
    function roundedBoxGeometry(w, h, d, r, seg) {
      const geo = new THREE.BoxGeometry(w, h, d, seg, seg, seg);
      const pos = geo.attributes.position;
      const hw = w / 2 - r, hh = h / 2 - r, hd = d / 2 - r;
      for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
        const cx = Math.max(-hw, Math.min(hw, x));
        const cy = Math.max(-hh, Math.min(hh, y));
        const cz = Math.max(-hd, Math.min(hd, z));
        let nx = x - cx, ny = y - cy, nz = z - cz;
        const len = Math.hypot(nx, ny, nz) || 1;
        nx /= len; ny /= len; nz /= len;
        pos.setXYZ(i, cx + nx * r, cy + ny * r, cz + nz * r);
      }
      geo.computeVertexNormals();
      return geo;
    }
    const ringBlockGeo = roundedBoxGeometry(1.38, 0.58, 0.95, 0.13, 4);
    const ringMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: stoneTexture,
      bumpMap: stoneTexture,
      bumpScale: 0.08,
      roughness: 0.95,
      metalness: 0,
      flatShading: false
    });
    const ringPalette = PAL.water.pondStones;
    const ringBlocks = new THREE.InstancedMesh(ringBlockGeo, ringMat, 26);
    let ringIndex = 0;
    for (let i = 0; i < 26; i++) {
      const theta = (i / 26) * Math.PI * 2;
      if (Math.abs(angDiff(theta, miniOutflowTheta)) < 0.18) continue;
      const radial = miniRingRadius + (rand() - 0.5) * 0.06;
      const x = Math.cos(theta) * radial;
      const z = Math.sin(theta) * radial;
      const base = miniTerrainHeight(x, z);
      const blockScaleY = 0.9 + rand() * 0.2;
      dummy.position.set(x, base + 0.29 * blockScaleY + 0.01, z);
      dummy.rotation.set((rand() - 0.5) * 0.06, Math.PI / 2 - theta, (rand() - 0.5) * 0.06);
      const blockScale = 0.97 + rand() * 0.06;
      dummy.scale.set(blockScale, blockScaleY, blockScale);
      dummy.updateMatrix();
      ringBlocks.setMatrixAt(ringIndex, dummy.matrix);
      ringBlocks.setColorAt(ringIndex, new THREE.Color(ringPalette[Math.floor(rand() * ringPalette.length)]).convertSRGBToLinear());
      ringIndex++;
    }
    ringBlocks.count = ringIndex;
    if (ringBlocks.instanceColor) ringBlocks.instanceColor.needsUpdate = true;
    ringBlocks.castShadow = true;
    ringBlocks.receiveShadow = true;
    miniIsland.add(ringBlocks);

    const ringFoundationPalette = PAL.water.pondBase;
    const ringFoundation = new THREE.InstancedMesh(ringBlockGeo, ringMat, 18);
    let foundationIndex = 0;
    for (let i = 0; i < 18; i++) {
      const theta = (i / 18) * Math.PI * 2 + 0.08;
      if (Math.abs(angDiff(theta, miniOutflowTheta)) < 0.18) continue;
      const x = Math.cos(theta) * (miniRingRadius + 0.03);
      const z = Math.sin(theta) * (miniRingRadius + 0.03);
      const base = miniTerrainHeight(x, z);
      dummy.position.set(x, base + 0.1, z);
      dummy.rotation.set((rand() - 0.5) * 0.04, Math.PI / 2 - theta, (rand() - 0.5) * 0.04);
      dummy.scale.set(1.0, 0.42, 1.0);
      dummy.updateMatrix();
      ringFoundation.setMatrixAt(foundationIndex, dummy.matrix);
      ringFoundation.setColorAt(foundationIndex,
        new THREE.Color(ringFoundationPalette[Math.floor(rand() * ringFoundationPalette.length)]).convertSRGBToLinear());
      foundationIndex++;
    }
    ringFoundation.count = foundationIndex;
    if (ringFoundation.instanceColor) ringFoundation.instanceColor.needsUpdate = true;
    ringFoundation.castShadow = true;
    ringFoundation.receiveShadow = true;
    miniIsland.add(ringFoundation);

    const ringBaseY = miniTerrainHeight(-miniRingRadius, 0);
    const mortarMat = new THREE.MeshStandardMaterial({
      color: 0x4a5c5e, roughness: 1, metalness: 0, side: THREE.DoubleSide
    });
    const mortarGeo = new THREE.CylinderGeometry(
      miniRingRadius + 0.02, miniRingRadius + 0.02, 0.52, 48, 1, true,
      0.84, Math.PI * 2 - 0.44
    );
    const mortar = new THREE.Mesh(mortarGeo, mortarMat);
    mortar.position.y = ringBaseY + 0.26;
    mortar.receiveShadow = true;
    miniIsland.add(mortar);

    /* 底座的缺口原先从 1.17 起：环几何转了 −90° 以后落在岛的 −0.95（跌水口在 +0.95），石块的缝里露出一块深灰的楔子。
       起点改成 2π − 0.73，缺口正好对着跌水口（同上面的砂浆层） */
    const ringBaseGeo = new THREE.RingGeometry(4.2, 5.2, 48, 1, Math.PI * 2 - 0.73, Math.PI * 2 - 0.44);
    const ringBaseMesh = new THREE.Mesh(ringBaseGeo, new THREE.MeshStandardMaterial({
      color: 0x3e4d47, roughness: 1, metalness: 0, side: THREE.DoubleSide
    }));
    ringBaseMesh.rotation.x = -Math.PI / 2;
    ringBaseMesh.position.y = ringBaseY + 0.03;
    ringBaseMesh.receiveShadow = true;
    miniIsland.add(ringBaseMesh);

    /* 石圈顶上的苔（2026-11-30）：原先一小团一小团鼓着的深绿垫子（0.23–0.55 宽、顶上离石面 0.07），远看像石圈上长着一撮撮草。
       改成薄薄的一层贴着石面（宽 0.14–0.3、厚不到 0.02），颜色用壁面上的那种暗苔 */
    const ringMossCount = 16;
    const ringMoss = new THREE.InstancedMesh(mossGeo, mossMat, ringMossCount);
    for (let i = 0; i < ringMossCount; i++) {
      let a = rand() * Math.PI * 2;
      if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.3) a += 0.5;
      const x = Math.cos(a) * miniRingRadius;
      const z = Math.sin(a) * miniRingRadius;
      const base = miniTerrainHeight(x, z);
      dummy.position.set(x, base + 0.6, z);
      dummy.rotation.set((rand() - 0.5) * 0.1, rand() * 6.28, (rand() - 0.5) * 0.1);
      const sm = 0.07 + rand() * 0.08;   /* 2026-12-03：原先 0.1–0.22，远看是硬币 */
      dummy.scale.set(sm * 1.3, sm * 0.12, sm * 1.3 * (0.6 + 0.4 * ((i * 0.37) % 1)));
      dummy.updateMatrix();
      ringMoss.setMatrixAt(i, dummy.matrix);
      const c = new THREE.Color(PAL.moss.face).convertSRGBToLinear();
      c.lerp(COL.grassLight, 0.28);
      c.multiplyScalar(1.0 + rand() * 0.3);
      ringMoss.setColorAt(i, c);
    }
    if (ringMoss.instanceColor) ringMoss.instanceColor.needsUpdate = true;
    miniIsland.add(ringMoss);

    const ringFaceMossCount = 16;
    const ringFaceMoss = new THREE.InstancedMesh(mossGeo, mossMat, ringFaceMossCount);
    for (let i = 0; i < ringFaceMossCount; i++) {
      let a = rand() * Math.PI * 2;
      if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.35) a += 0.7;
      const rr = miniRingRadius + 0.33;
      const x = Math.cos(a) * rr;
      const z = Math.sin(a) * rr;
      const base = miniTerrainHeight(Math.cos(a) * miniRingRadius, Math.sin(a) * miniRingRadius);
      dummy.position.set(x, base + 0.16 + (i % 2) * 0.3, z);
      dummy.rotation.set((rand() - 0.5) * 0.5, rand() * 6.28, (rand() - 0.5) * 0.5);
      const sm = 0.055 + rand() * 0.055;   /* 2026-12-03：同上 */
      dummy.scale.set(sm * 1.2, sm * 0.55, sm * 0.7);
      dummy.updateMatrix();
      ringFaceMoss.setMatrixAt(i, dummy.matrix);
      const c = new THREE.Color(PAL.moss.face).convertSRGBToLinear();
      c.lerp(COL.grassLight, 0.22);
      c.multiplyScalar(0.92 + rand() * 0.35);
      ringFaceMoss.setColorAt(i, c);
    }
    if (ringFaceMoss.instanceColor) ringFaceMoss.instanceColor.needsUpdate = true;
    miniIsland.add(ringFaceMoss);

    for (let i = 0; i < 6; i++) {
      let a = rand() * Math.PI * 2;
      if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.4) a += 0.6;
      const x = Math.cos(a) * (miniRingRadius + 0.15);
      const z = Math.sin(a) * (miniRingRadius + 0.15);
      const base = miniTerrainHeight(x, z) + 0.62;
      const pts = [
        new THREE.Vector3(x, base, z),
        new THREE.Vector3(x * 1.02, base - 0.26, z * 1.02),
        new THREE.Vector3(x * 1.05, base - 0.58, z * 1.05)
      ];
      queueTube(new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), 7, 0.04, 3, false), vineMat, miniIsland, true, MINI_VINE_SWING);   /* 2026-12-03 加粗 */
    }


    // Heart-shaped tilled soil in the middle of the lawn.
    const soilCanvas = document.createElement('canvas');
    soilCanvas.width = soilCanvas.height = 256;
    const soilCtx = soilCanvas.getContext('2d');
    soilCtx.fillStyle = '#352317';
    soilCtx.fillRect(0, 0, 256, 256);
    for (let i = 0; i < 520; i++) {
      const x = rand() * 256, y = rand() * 256;
      soilCtx.fillStyle = rand() > 0.5 ? 'rgba(115,84,55,0.35)' : 'rgba(30,20,12,0.35)';
      soilCtx.beginPath();
      soilCtx.ellipse(x, y, 0.8 + rand() * 2.8, 0.6 + rand() * 1.8, rand() * 3, 0, Math.PI * 2);
      soilCtx.fill();
    }
    for (let i = 0; i < 14; i++) {
      let x = rand() * 256, y = rand() * 256;
      soilCtx.strokeStyle = 'rgba(35,23,14,0.35)';
      soilCtx.lineWidth = 1.2 + rand() * 2;
      soilCtx.beginPath();
      soilCtx.moveTo(x, y);
      for (let k = 0; k < 3; k++) {
        x += (rand() - 0.5) * 55;
        y += (rand() - 0.5) * 40;
        soilCtx.lineTo(x, y);
      }
      soilCtx.stroke();
    }
    for (let row = 0; row < 16; row++) {
      const y0 = 10 + row * 15.5;
      soilCtx.strokeStyle = 'rgba(20,11,6,0.68)';
      soilCtx.lineWidth = 3.2;
      soilCtx.beginPath();
      for (let x = 0; x <= 256; x += 8) {
        const yy = y0 + Math.sin(x * 0.07 + row * 0.9) * 2.6;
        if (x === 0) soilCtx.moveTo(x, yy); else soilCtx.lineTo(x, yy);
      }
      soilCtx.stroke();
      soilCtx.strokeStyle = 'rgba(158,120,82,0.32)';
      soilCtx.lineWidth = 1.4;
      soilCtx.beginPath();
      for (let x = 0; x <= 256; x += 8) {
        const yy = y0 + 3 + Math.sin(x * 0.07 + row * 0.9) * 2.6;
        if (x === 0) soilCtx.moveTo(x, yy); else soilCtx.lineTo(x, yy);
      }
      soilCtx.stroke();
    }
    const soilTexture = new THREE.CanvasTexture(soilCanvas);
    soilTexture.encoding = THREE.sRGBEncoding;
    soilTexture.anisotropy = maxAniso;

    /* ---------- 心形田：田面 + 一圈边框（2026-12-06 重做；heartShape 在上面 miniInHeart 旁边定义）----------
       原先：田面是 ShapeGeometry 直接铺出来的 126 个大三角（最大的边 4.3 个岛单位，中间一个顶点都没有），每个顶点按
       「公式算的地形高度 + 0.03」抬起来；边框是同一份几何放大 1.055 倍、压低 0.006，整片垫在田面底下。
       问题（用户：心形土地有一点频闪，特别是边缘部分有毛刺）：
       · 屏幕上的地形是粗网格（一格 0.14–0.18 宽），和公式高度最多差 0.05。边框只高出公式 0.024，有一成其实沉在地形网格底下，
         时隐时现——就是边上那些毛刺；两片面近于平行又只隔零点几个世界单位，镜头一动就闪
       · 田面中间没有顶点：大三角的弦切过鼓起来的地形，凹口一带离地形网格只剩 0.007；每个大三角各是一个平面、各有一个法线，
         田面上看得到一块块的接缝
       现在：
       · 田面贴着「屏幕上的地形网格」铺（miniTerrainMeshHeight：落在地形的哪个三角里，就用那个三角平面的高度），整体抬高
         HEART_LIFT（约 2.2 个世界单位——远看时深度缓冲一个刻度有 0.34，要隔开六七个刻度才不打架）
       · 细分成 0.06 见方的小格：心形对竖直线是「每个 x 只有一段」的（上下沿各一个交点），每一列从一头到另一头铺一行行的点，
         相邻两列连成四边形。贴着地形网格走，就没有被啃出来的地方
       · 法线按公式地形的坡度算，不拿面平均：地形网格的棱不会印到田面上
       · 边框只做一圈环带（不再垫在田面底下），内沿和田面的边严丝合缝；往外先平后陡，斜着扎进草皮底下——和地形是以角度
         相交的，不是平行贴着
       贴图坐标照旧按形状归一化（2026-11-25）：r128 的 ShapeGeometry 直接拿形状坐标当 uv，而土壤贴图是收边的。形状宽约 5，
       统一除以 5 再平移到 0–1 */
    const HEART_COLS = 64, HEART_ROWS = 56;      /* 列数（左右尖之间 3.9 宽 → 每列 0.061）、每列的行数（最高的一列 3.4 → 每行 0.06） */
    const hx0 = Math.min(...heartOutline.map(p => p[0])), hx1 = Math.max(...heartOutline.map(p => p[0]));
    /* 多边形和竖直线 x 的交点（岛坐标 z）：取最小和最大的两个。心形每个 x 只有一段，这两个就是两头的沿；
       x 正好在左右两个尖上时两个交点重合；出了范围返回 null（正好压在哪个顶点上量不出来就挪一点点再量） */
    function heartSpan(poly, x) {
      for (let k = 0; k < 4; k++) {
        const xx = x + [0, 1e-4, -2e-4, 3e-4][k], ys = [];
        for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
          const a = poly[j], b = poly[i];
          if ((a[0] <= xx && xx < b[0]) || (b[0] <= xx && xx < a[0])) ys.push(a[1] + (b[1] - a[1]) * (xx - a[0]) / (b[0] - a[0]));
        }
        if (ys.length) { ys.sort((p, q) => p - q); return [ys[0], ys[ys.length - 1]]; }
      }
      return null;
    }
    /* 地面的法线：按公式地形的坡度（中心差分），平滑的 */
    const groundNormal = (x, z, gx, gz) => {
      const e = 0.02, sx = (miniTerrainHeight(x + e, z) - miniTerrainHeight(x - e, z)) / (2 * e) + (gx || 0), sz = (miniTerrainHeight(x, z + e) - miniTerrainHeight(x, z - e)) / (2 * e) + (gz || 0), l = Math.hypot(sx, 1, sz);
      return [-sx / l, 1 / l, -sz / l];
    };
    const heartSpans = [];                       /* 田面的每一列：[z 小的沿（叶瓣那一侧）, z 大的沿（尖那一侧）] */
    for (let i = 0; i <= HEART_COLS; i++) heartSpans.push(heartSpan(heartOutline, hx0 + (hx1 - hx0) * i / HEART_COLS));
    for (let i = 1; i <= HEART_COLS; i++) if (!heartSpans[i]) heartSpans[i] = heartSpans[i - 1];
    const heartGeo = (() => {
      const pos = [], nrm = [], uv = [], idx = [];
      heartSpans.forEach((span, i) => {
        const x = hx0 + (hx1 - hx0) * i / HEART_COLS;
        for (let j = 0; j <= HEART_ROWS; j++) {
          const z = span[0] + (span[1] - span[0]) * j / HEART_ROWS, n = groundNormal(x, z);
          pos.push(x, miniTerrainMeshHeight(x, z) + heartLift(x, z), z);
          nrm.push(n[0], n[1], n[2]);
          uv.push((x + 2.5) / 5, (z + 2.5) / 5);
        }
      });
      for (let i = 0; i < HEART_COLS; i++) for (let j = 0; j < HEART_ROWS; j++) {
        const a = i * (HEART_ROWS + 1) + j, b = a + HEART_ROWS + 1, c = a + 1, d = b + 1;   /* a b = 相邻两列的同行，c d = 各自的下一行 */
        idx.push(a, c, b, b, c, d);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      g.setIndex(idx);
      return g;
    })();
    /* 边框环带：每一列两条带（靠叶瓣的一条、靠尖的一条），从田面的沿（内沿）铺到轮廓放大 K 倍的地方（外沿）。
       高度：内沿和田面的边一样高，往外 lift(u) = 内沿 − (内沿 − OUT)·u⁶ ——先几乎是平的，最后一段陡然沉到草皮底下 OUT。
       和地形的交线落在环带靠外的地方、交角很陡（叶瓣处约 65°），不会有一长条近于平行又贴得很近的面。
       叶瓣的尖上：田面到不了轮廓放大 K 倍的那一小块，环带自己盖满——内沿的两个点从尖那一列的两个沿出发往正中收，
       两点之间再铺一条带当那儿的「田面」，不然尖上会漏出一条草皮。
       建网格和 miniMeshHeight 问「环带上这点多高」用的是下面同一套算法（heartRimColumn / heartRimStrips / heartRimLiftAt） */
    const HEART_RIM_K = 1.06, HEART_RIM_OUT = -0.04, HEART_RIM_STEPS = 6;
    const heartRimOuter = heartOutline.map(p => [p[0] * HEART_RIM_K, p[1] * HEART_RIM_K]), heartRimX0 = hx0 * HEART_RIM_K, heartRimX1 = hx1 * HEART_RIM_K;
    const heartTips = [heartSpans[0], heartSpans[HEART_COLS]];      /* 左尖、右尖那一列的两个沿 */
    /* 环带在 x 这一列的样子：外沿 o = [z 小, z 大]、内沿的两头（top 靠叶瓣、bot 靠尖）和各自的高度；
       third = 这儿要不要第三条带（叶瓣的尖上）。田面够不着这一列时返回 null */
    function heartRimColumn(x) {
      const o = heartSpan(heartRimOuter, x);
      if (!o) return null;
      const a = heartSpan(heartOutline, x);
      if (a) return { x, o, top: a[0], bot: a[1], lt: heartLift(x, a[0]), lb: heartLift(x, a[1]), third: x === hx0 || x === hx1 };
      /* 田面到不了这一列（尖上多出来的那一小块）：内沿的两个点从尖那一列的两个沿往这一列的正中收，高度一路沉下去 */
      const c = (Math.abs(x) - hx1) / (heartRimX1 - hx1), tip = x > 0 ? heartTips[1] : heartTips[0], m = (o[0] + o[1]) / 2, l = HEART_LIFT - (HEART_LIFT - HEART_RIM_OUT) * c;
      return { x, o, top: tip[0] + (m - tip[0]) * c, bot: tip[1] + (m - tip[1]) * c, lt: l, lb: l, third: true };
    }
    /* 这一列的几条带，每条 [内沿 z, 外沿 z, 内沿的高度, 两头是不是线性] */
    const heartRimStrips = col => [[col.top, col.o[0], col.lt, false], [col.bot, col.o[1], col.lb, false]].concat(col.third ? [[col.top, col.bot, col.lt, true]] : []);
    /* 一条带上比例 u 处（0 内沿 → 1 外沿）的高度。曲线和网格一样按 STEPS 段折线走：问出来的高度才和屏幕上的面严丝合缝 */
    const heartRimLiftAt = (col, li, lin, u) => {
      const f = t => lin ? li + (col.lb - col.lt) * t : li - (li - HEART_RIM_OUT) * Math.pow(t, 6);
      const s = Math.max(0, Math.min(HEART_RIM_STEPS - 1, Math.floor(u * HEART_RIM_STEPS))), k = u * HEART_RIM_STEPS - s;
      return f(s / HEART_RIM_STEPS) * (1 - k) + f((s + 1) / HEART_RIM_STEPS) * k;
    };
    /* 边框环带上 (x,z) 这一点的抬升（岛单位）；不在环带上返回 null */
    function heartRimLift(x, z) {
      if (miniInHeartDrawn(x, z, 1) || !miniInHeartDrawn(x, z, HEART_RIM_K)) return null;
      const col = heartRimColumn(x);
      if (!col) return null;
      for (const [zi, zo, li, lin] of heartRimStrips(col)) {
        const dz = zo - zi;
        if (Math.abs(dz) < 1e-9) continue;
        const u = (z - zi) / dz;
        if (u >= 0 && u <= 1) return heartRimLiftAt(col, li, lin, u);
      }
      return 0;
    }
    const heartBorderGeo = (() => {
      const STEPS = HEART_RIM_STEPS, R = STEPS + 1, xs = [];
      for (let i = 0; i <= HEART_COLS; i++) xs.push(hx0 + (hx1 - hx0) * i / HEART_COLS);
      for (let k = 1; k <= 3; k++) { xs.push(hx1 + (heartRimX1 - hx1) * k / 3); xs.push(hx0 + (heartRimX0 - hx0) * k / 3); }   /* 叶瓣尖上环带多出去的一小块：两头各补 3 列 */
      const cols = [], pos = [], nrm = [], idx = [];
      for (const x of xs.sort((a, b) => a - b)) {
        const col = heartRimColumn(x);
        if (col) cols.push(col);
      }
      cols.forEach(col => {
        col.base = pos.length / 3;
        for (const [zi, zo, li, lin] of heartRimStrips(col)) {
          const dz = zo - zi;                                    /* 这条带顺着 z 方向从内沿铺到外沿 */
          for (let s = 0; s <= STEPS; s++) {
            const u = s / STEPS, z = zi + dz * u, lift = heartRimLiftAt(col, li, lin, u);
            /* 环带自己的坡（lift 沿 z 的变化率）并进地面法线 */
            const slope = Math.abs(dz) > 1e-9 ? (lin ? (col.lb - col.lt) / dz : -6 * (li - HEART_RIM_OUT) * Math.pow(u, 5) / dz) : 0;
            const n = groundNormal(col.x, z, 0, slope);
            pos.push(col.x, miniTerrainMeshHeight(col.x, z) + lift, z);
            nrm.push(n[0], n[1], n[2]);
          }
        }
      });
      for (let i = 0; i < cols.length - 1; i++) for (let t = 0; t < Math.min(cols[i].third ? 3 : 2, cols[i + 1].third ? 3 : 2); t++) for (let s = 0; s < STEPS; s++) {
        const a = cols[i].base + t * R + s, b = cols[i + 1].base + t * R + s, c = a + 1, d = b + 1;
        idx.push(a, c, b, b, c, d);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nrm, 3));
      g.setIndex(idx);
      return g;
    })();
    const heartMat = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: soilTexture,
      bumpMap: soilTexture,
      bumpScale: 0.06,
      roughness: 1,
      metalness: 0,
      side: THREE.DoubleSide
    });
    const heartBorderMat = new THREE.MeshStandardMaterial({
      color: 0x3b2718,   /* 2026-12-03：赭红 → 土褐（原先像贴纸的红边） */
      roughness: 1,
      metalness: 0,
      side: THREE.DoubleSide
    });
    const heartBorder = new THREE.Mesh(heartBorderGeo, heartBorderMat);
    heartBorder.receiveShadow = true;
    miniIsland.add(heartBorder);
    const heartMesh = new THREE.Mesh(heartGeo, heartMat);
    heartMesh.receiveShadow = true;
    miniIsland.add(heartMesh);

    /* 屏幕上的地面高度（岛单位，2026-12-06）：按建好的网格线性插值。
       · miniTerrainMeshHeight：地形网格（极坐标网格）。按公式逐点算的高度和它差得开——网格一格 0.14–0.18 宽，
         心形田那 0.13 下陷的边上能差 0.05。田面和边框贴着它铺
       · miniMeshHeight：屏幕上看得见的地面——地形网格，加上心形田的田面（= 地形网格 + heartLift）或边框环带
         （环带沉到草皮底下的那一截看不见，照地形算）。放在地上的东西（落果、落叶堆和它的影子）按它量才不会一头埋进网格里
         （today.js 的 stageY）。拿不到（落在网格外）就退回公式 */
    function miniTerrainMeshHeight(x, z) {
      /* 点 (px,pz) 落在网格 p 的三角 (i,j,k) 里时，这个三角平面上的高度；不在里面返回 null */
      const triY = (p, i, j, k, px, pz) => {
        const ax = p[i * 3], ay = p[i * 3 + 1], az = p[i * 3 + 2], bx = p[j * 3], by = p[j * 3 + 1], bz = p[j * 3 + 2], cx = p[k * 3], cy = p[k * 3 + 1], cz = p[k * 3 + 2];
        const d = (bz - cz) * (ax - cx) + (cx - bx) * (az - cz);
        if (Math.abs(d) < 1e-12) return null;
        const w1 = ((bz - cz) * (px - cx) + (cx - bx) * (pz - cz)) / d, w2 = ((cz - az) * (px - cx) + (ax - cx) * (pz - cz)) / d, w3 = 1 - w1 - w2;
        return w1 < -1e-9 || w2 < -1e-9 || w3 < -1e-9 ? null : w1 * ay + w2 * by + w3 * cy;
      };
      /* 地形是极坐标网格（见上面 miniTerrainGeo 的索引）：按半径估一个环号，上下各多试一格，落在哪个三角里就按它插值 */
      const r = Math.hypot(x, z), th = Math.atan2(z, x);
      const seg = Math.max(0, Math.min(MINI_SEG - 1, Math.floor((th < 0 ? th + Math.PI * 2 : th) / (Math.PI * 2) * MINI_SEG))), seg2 = (seg + 1) % MINI_SEG;
      const i0 = Math.round(r / miniRim(th) * MINI_RINGS);
      for (let i = Math.max(1, i0 - 1); i <= Math.min(MINI_RINGS - 1, i0 + 1); i++) {
        const rowA = 1 + (i - 1) * MINI_SEG, rowB = 1 + i * MINI_SEG, a = rowA + seg, b = rowA + seg2, c = rowB + seg, d = rowB + seg2;
        const y = triY(miniPositions, a, b, c, x, z) != null ? triY(miniPositions, a, b, c, x, z) : triY(miniPositions, b, d, c, x, z);
        if (y != null) return y;
      }
      const fan = triY(miniPositions, 0, 1 + seg2, 1 + seg, x, z);
      return fan != null ? fan : miniTerrainHeight(x, z);
    }
    function miniMeshHeight(x, z) {
      const t = miniTerrainMeshHeight(x, z);
      if (miniInHeartDrawn(x, z, 1)) return t + heartLift(x, z);
      const rim = heartRimLift(x, z);
      return rim > 0 ? t + rim : t;
    }

    /* ---------- 水面 / 河岸带 / 白水（2026-12-01，形状来自 stream-model） ---------- */
    const miniStreamParts = (() => {
      const S = miniStream, pts = S.pts, N = S.N;
      /* 河岸带：每个断面从河床中心到外沿左右各四个点——中心、半宽、水边、岸顶、外沿（接回草地），高度就是断面函数；
         用地形自己的材质和顶点色，两边接得上。粗的地形网格一格 0.2–0.3，画不出这么窄的河道；河床也铺在这条细网格上，
         水面半透，看得见底。外沿不能只按本断面的半宽放：宽度顺着溪流变的时候（潭口），按本断面放出去的点离旁边更宽的断面量
         还在沙岸里，边上就带一圈沙色、和外面的草地接不上——所以往外走，一直走到离最近的中线采样点量也出了岸顶带 */
      const bankPos = [], bankCol = [], bankUv = [], bankIdx = [], K = 9;
      pts.forEach((p, i) => {
        const F = S.frame(i), e = 0.12, Eof = [];
        for (const sgn of [-1, 1]) {
          let E = p.hw + STREAM_APRON;
          for (let k = 0; k < 14; k++) {
            const q = miniStreamInfo(p.x + F.nx * E * sgn, p.z + F.nz * E * sgn);
            if (q.d >= q.hw + STREAM_APRON) break;
            E += 0.02;
          }
          Eof.push(E);
        }
        for (const off of [-Eof[0], -(p.hw + STREAM_BANK), -p.hw, -p.hw * 0.5, 0, p.hw * 0.5, p.hw, p.hw + STREAM_BANK, Eof[1]]) {
          const x = p.x + F.nx * off, z = p.z + F.nz * off;
          const h = miniTerrainHeight(x, z) + 0.008;           /* 比地形高一点点：盖在它上面 */
          const slope = Math.hypot(miniTerrainHeight(x + e, z) - h, miniTerrainHeight(x, z + e) - h) / e;
          bankPos.push(x, h, z);
          bankUv.push(x / 2, z / 2);   /* 和地形同一个贴图尺度（2026-12-03） */
          miniTerrainColor(x, z, h, slope);
          if (Math.abs(off) === p.hw) miniColor.lerp(miniWetColor, 0.5);       /* 水边：湿沙 */
          if (Math.abs(off) < p.hw) miniColor.multiplyScalar(0.9 + 0.2 * fbm(x * 2.6 + 1.7, z * 2.6 - 0.9, 2));   /* 河床：沙底深浅不匀 */
          bankCol.push(miniColor.r, miniColor.g, miniColor.b);
        }
      });
      /* 三角形绕向：地形的材质是单面的，朝上的那一面才是正面 */
      const P = bankPos;
      for (let i = 0; i < N; i++) for (let k = 0; k < K - 1; k++) {
        const a = i * K + k, b = a + 1, c = a + K, d = c + 1;
        const ny = (P[c * 3 + 2] - P[a * 3 + 2]) * (P[b * 3] - P[a * 3]) - (P[c * 3] - P[a * 3]) * (P[b * 3 + 2] - P[a * 3 + 2]);
        if (ny >= 0) bankIdx.push(a, c, b, b, c, d); else bankIdx.push(a, b, c, b, d, c);
      }
      const bankGeo = new THREE.BufferGeometry();
      bankGeo.setAttribute('position', new THREE.Float32BufferAttribute(bankPos, 3));
      bankGeo.setAttribute('color', new THREE.Float32BufferAttribute(bankCol, 3));
      bankGeo.setAttribute('uv', new THREE.Float32BufferAttribute(bankUv, 2));
      bankGeo.setIndex(bankIdx);
      bankGeo.computeVertexNormals();
      const bank = new THREE.Mesh(bankGeo, terrainMaterial);
      bank.receiveShadow = true;
      miniIsland.add(bank);

      /* 水面：每个断面四个点，两边浅（偏沙色）、中间深（偏蓝；底下是河床，半透的水面看得见底），贴图坐标横竖一个尺度 */
      const wPos = [], wCol = [], wUv = [], wIdx = [];
      pts.forEach((p, i) => {
        const F = S.frame(i);
        [[-1, 1], [-0.5, 0], [0.5, 0], [1, 1]].forEach(([k, edge]) => {
          wPos.push(p.x + F.nx * p.hw * k, p.y, p.z + F.nz * p.hw * k);
          wUv.push(k * p.hw / 0.5, p.arc / 0.5);
          if (edge) wCol.push(1.3, 1.3, 1.18); else wCol.push(0.66, 0.76, 0.9);
        });
      });
      for (let i = 0; i < N; i++) for (let k = 0; k < 3; k++) {
        const a = i * 4 + k, b = a + 1, c = a + 4, d = c + 1;
        wIdx.push(a, b, c, b, d, c);
      }
      const waterGeo = new THREE.BufferGeometry();
      waterGeo.setAttribute('position', new THREE.Float32BufferAttribute(wPos, 3));
      waterGeo.setAttribute('uv', new THREE.Float32BufferAttribute(wUv, 2));
      waterGeo.setAttribute('color', new THREE.Float32BufferAttribute(wCol, 3));
      waterGeo.setIndex(wIdx);
      waterGeo.computeVertexNormals();
      return { waterGeo };
    })();
    miniStreamMat.vertexColors = true;
    miniStreamMat.opacity = 0.78;
    miniStreamMat.userData.waterEnv = true;
    const miniStreamMesh = new THREE.Mesh(miniStreamParts.waterGeo, miniStreamMat);
    miniStreamMesh.receiveShadow = true;
    miniIsland.add(miniStreamMesh);

    /* 白水：整条溪一层淡淡的水纹（顺流而下），跌水和跌口潭另铺一层更白的 */
    const miniStreamFoamTex = waterFoamTexture.clone();
    miniStreamFoamTex.repeat.set(1, 1);
    miniStreamFoamTex.needsUpdate = true;
    const miniStreamFoamMat = new THREE.MeshBasicMaterial({
      map: miniStreamFoamTex,
      color: 0xeaf6fb,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide
    });
    const miniStreamFoam = new THREE.Mesh(miniStreamParts.waterGeo, miniStreamFoamMat);
    miniStreamFoam.position.y = 0.012;
    miniStreamFoam.renderOrder = 2;
    miniIsland.add(miniStreamFoam);
    const miniRapidFoamTex = waterFoamTexture.clone();
    miniRapidFoamTex.repeat.set(1.5, 1);
    miniRapidFoamTex.needsUpdate = true;
    const miniRapidFoamMat = new THREE.MeshBasicMaterial({
      map: miniRapidFoamTex,
      color: 0xffffff,
      vertexColors: true,
      transparent: true,
      opacity: 0.6,
      depthWrite: false,
      toneMapped: false,
      side: THREE.DoubleSide
    });
    miniStream.foam.forEach((f) => {
      const pos = [], col = [], uv = [], idx = [], steps = 14;
      for (let k = 0; k <= steps; k++) {
        const u = f.u0 + (f.u1 - f.u0) * k / steps, p = miniStream.at(u);
        const hot = 1 - k / steps;                              /* 跌水的坎上最白，往下渐淡 */
        for (const sgn of [-1, 1]) {
          pos.push(p.x + p.nx * p.hw * 0.98 * sgn, p.y + 0.016, p.z + p.nz * p.hw * 0.98 * sgn);
          uv.push(sgn < 0 ? 0 : 0.5, p.arc * 7);
          const c = 0.8 + 0.9 * hot;
          col.push(c, c, c);
        }
        if (k < steps) { const a = k * 2; idx.push(a, a + 1, a + 2, a + 1, a + 3, a + 2); }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      const m = new THREE.Mesh(g, miniRapidFoamMat.clone());
      m.material.opacity = f.op;
      m.position.y = 0.012;
      m.renderOrder = 3;
      miniIsland.add(m);
    });
    // Waterfall where the stream leaves the island.
    const miniFall = new THREE.Group();
    const fallEnd = miniStream.pts[miniStream.N];
    const fallOutX = Math.cos(miniOutflowTheta);
    const fallOutZ = Math.sin(miniOutflowTheta);
    const fallTop = fallEnd.y;
    miniFall.position.set(fallEnd.x, fallTop, fallEnd.z);
    miniFall.rotation.y = Math.atan2(fallOutX, fallOutZ);
    /* 水帘加长到 19.6（2026-11-30，用户：小岛的瀑布悬在半空）：原先 13，下端在 y ≈ −19（岛底 −17）就淡没了，
       而小岛周围的云在 −27…−21，水帘和云之间空着五六个单位。着色器在最后 30% 渐隐，现在从 −20 淡到 −26，脚伸进云里 */
    /* 水帘加宽加厚（2026-12-03）：原先上口 0.3–0.9、下口 0.58–1.55、四片透明度 0.15–0.78，默认机位下是一根
       约 10 像素的白线（主岛那条约 100 像素）。现在六片叠加，下口最宽 2.3（约 0.33 个岛半径，和主岛水帘的相对
       宽度一致）；顶上一段收成一条（topPin）：水从水面边缘那一条线起步，不再从石头缝里冒出来。
       前四片照旧各取一个随机数当种子（建造器那条随机序列的顺序不变），后两片用固定种子，不碰序列 */
    miniFall.add(makeWaterfallSheet(0.45, 1.45, 19.6, 1.7, 0.92, 0.10, { topPin: true, topFade: 0.02 }));
    miniFall.add(makeWaterfallSheet(0.5, 1.9, 19.0, 2.5, 0.42, 0.16, { topPin: true, topFade: 0.02 }));
    miniFall.add(makeWaterfallSheet(0.28, 0.8, 19.2, 3.2, 0.6, 0.2, { topPin: true, topFade: 0.02 }));
    miniFall.add(makeWaterfallSheet(0.6, 2.3, 18.8, 1.2, 0.2, 0.06, { topPin: true, topFade: 0.02 }));
    miniFall.add(makeWaterfallSheet(0.4, 1.2, 19.4, 2.0, 0.5, 0.24, { topPin: true, topFade: 0.02, seed: 6.31 }));
    miniFall.add(makeWaterfallSheet(0.52, 1.65, 19.1, 2.8, 0.28, 0.13, { topPin: true, topFade: 0.02, seed: 2.77 }));
    miniIsland.add(miniFall);

    /* 跌水口原先另压一块泡沫圆片（miniLipFoam）：现在跌口潭整段都是白水，见上面 miniStream.foam 的最后一段 */

    /* 水雾（2026-12-03 重做）：原先落点只有三个「棉花球」（1.8–3.6 大、0.28 不透明），水帘一路到底。
       现在落点一圈更大更淡的雾，水帘底段沿弧线再补几团，跌口另加一点飞沫。
       原来那 8 个 sprite 取掉的随机数照旧取（顺序不变），新加的用自己种子的随机数，不碰建造器那条序列 */
    const miniMistRnd = mulberry32(20261203);
    for (let i = 0; i < 3; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: softTexture,
        color: 0xeaf4fa,
        transparent: true,
        opacity: 0.16,
        depthWrite: false
      }));
      sprite.position.set(
        fallEnd.x + fallOutX * (1.4 + rand() * 1.4),
        fallTop - 16.8 - rand() * 2.4,
        fallEnd.z + fallOutZ * (1.4 + rand() * 1.4)
      );
      const sc = 2.6 + rand() * 2.4;
      sprite.scale.set(sc, sc * 0.7, 1);
      miniIsland.add(sprite);
    }

    for (let i = 0; i < 5; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: softTexture,
        color: 0xeaf4fa,
        transparent: true,
        opacity: 0.1 + rand() * 0.1,
        depthWrite: false
      }));
      const along = rand();
      sprite.position.set(
        fallEnd.x + fallOutX * (0.15 + rand() * 0.55 + 2.1 * Math.pow(along, 1.35)),     /* 跟着水帘往外飘的弧线走（水帘底下的 z 偏移是 2.1·v^1.35） */
        fallTop - 0.6 - along * 17.0,
        fallEnd.z + fallOutZ * (0.15 + rand() * 0.55 + 2.1 * Math.pow(along, 1.35))
      );
      const sc = 1.0 + rand() * 1.6;
      sprite.scale.set(sc, sc * 0.7, 1);
      miniIsland.add(sprite);
    }
    /* 落点旁边两团更大更淡、贴着雾面的 */
    for (let i = 0; i < 3; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: softTexture, color: 0xeaf4fa, transparent: true, opacity: 0.09 + miniMistRnd() * 0.07, depthWrite: false
      }));
      const ma = miniMistRnd() * Math.PI * 2, mr = 1.6 + miniMistRnd() * 1.6;
      sprite.position.set(
        fallEnd.x + fallOutX * mr + Math.cos(ma) * mr * 0.8,
        fallTop - 17.2 - miniMistRnd() * 1.6,
        fallEnd.z + fallOutZ * mr + Math.sin(ma) * mr * 0.8
      );
      const sc = 3.2 + miniMistRnd() * 2.6;
      sprite.scale.set(sc * 1.35, sc * 0.5, 1);
      miniIsland.add(sprite);
    }
    /* 跌口飞沫：水砸出岛沿那一下 */
    for (let i = 0; i < 4; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: softTexture, color: 0xf2f8fc, transparent: true, opacity: 0.1 + miniMistRnd() * 0.08, depthWrite: false
      }));
      sprite.position.set(
        fallEnd.x + fallOutX * (0.1 + miniMistRnd() * 0.5) + (miniMistRnd() - 0.5) * 0.9,
        fallTop - 0.15 - miniMistRnd() * 1.1,
        fallEnd.z + fallOutZ * (0.1 + miniMistRnd() * 0.5) + (miniMistRnd() - 0.5) * 0.9
      );
      const sc = 0.35 + miniMistRnd() * 0.5;
      sprite.scale.set(sc, sc * 0.7, 1);
      miniIsland.add(sprite);
    }

    // Rounded blue-gray boulders on the outer lawn.
    /* 圆石（2026-12-03）：原先是 IcosahedronGeometry(1,2)——非索引几何，每个面一块平的法线，近看是一颗多面体的蛋。
       换成索引的球面 + 噪声位移，法线是平滑的；浮石、溪石、泉眼石、草地圆石都用它 */
    const miniBoulderGeo = new THREE.SphereGeometry(1, 16, 11);
    {
      const bp2 = miniBoulderGeo.attributes.position, bv = new THREE.Vector3();
      for (let i = 0; i < bp2.count; i++) {
        bv.fromBufferAttribute(bp2, i);
        const n = 1 + (fbm(bv.x * 1.6 + 4.2, bv.z * 1.6 - 2.1, 2) - 0.5) * 0.26
                    + (fbm(bv.y * 2.0 + 1.3, bv.x * 2.0 + 3.7, 2) - 0.5) * 0.14;
        bp2.setXYZ(i, bv.x * n, bv.y * n * 0.88, bv.z * n);
      }
      miniBoulderGeo.computeVertexNormals();
    }
    const miniBoulderMat = new THREE.MeshStandardMaterial({
      color: 0xffffff, map: stoneTexture, bumpMap: stoneTexture, bumpScale: 0.07,
      roughness: 0.95, metalness: 0, flatShading: false,
      emissive: new THREE.Color(0x030302), emissiveIntensity: 1   /* 2026-12-03：从底下看石头也不至于全黑 */
    });
    /* 外圈草地上的圆石（2026-11-30）：颜色改成主岛圆石那一套灰褐（原先是蓝灰 0x7f9fa2 一族，和主岛、和脚下的土都不搭）；
       个头缩小（0.32–0.48，原先 0.55–0.9）、离石圈远一点（中心 5.95–6.25）：原先内沿压在石圈的外壁上（5.17），外沿探出岛沿 */
    const miniBoulderCount = 6;
    const miniBoulderPalette = [0xa39b91, 0x8a837a, 0xb5ac9f, 0x77706a];   /* 2026-12-03：原来这组灰褐 × 青灰贴图出来是深灰到黑，和浅蓝灰的石圈不是一路 */
    const miniBoulders = new THREE.InstancedMesh(miniBoulderGeo, miniBoulderMat, miniBoulderCount);
    const miniBoulderSpots = [];
    for (let i = 0; i < miniBoulderCount; i++) {
      let a = rand() * Math.PI * 2;
      if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.4) a += 0.55;
      const R = miniRingRadius + 1.25 + rand() * 0.3;
      const x = Math.cos(a) * R;
      const z = Math.sin(a) * R;
      const h = miniTerrainHeight(x, z);
      const sc = 0.26 + rand() * 0.26;      /* 2026-12-03：大小拉开（原先 0.32–0.48，一颗颗一样大） */
      dummy.position.set(x, h + sc * 0.22, z);
      dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      dummy.scale.set(sc, sc * (0.6 + rand() * 0.3), sc);
      dummy.updateMatrix();
      miniBoulders.setMatrixAt(i, dummy.matrix);
      miniBoulders.setColorAt(i, new THREE.Color(miniBoulderPalette[Math.floor(rand() * miniBoulderPalette.length)]).convertSRGBToLinear());
      miniBoulderSpots.push({ x, z, h, sc });
    }
    if (miniBoulders.instanceColor) miniBoulders.instanceColor.needsUpdate = true;
    miniBoulders.castShadow = true;
    miniBoulders.receiveShadow = true;
    miniIsland.add(miniBoulders);

    const miniBoulderMoss = new THREE.InstancedMesh(mossGeo, mossMat, miniBoulderSpots.length);
    miniBoulderSpots.forEach((b, i) => {
      dummy.position.set(b.x, b.h + b.sc * 0.82, b.z);
      dummy.rotation.set((rand() - 0.5) * 0.3, rand() * 6.28, (rand() - 0.5) * 0.3);
      const sm = b.sc * (0.5 + rand() * 0.3);        /* 跟着石头的大小走（原先固定 0.14–0.24，石头缩小以后垫子比石头还大） */
      dummy.scale.set(sm * 1.3, sm * 0.35, sm * 1.3);
      dummy.updateMatrix();
      miniBoulderMoss.setMatrixAt(i, dummy.matrix);
      const c = new THREE.Color(PAL.moss.plain).convertSRGBToLinear();
      c.lerp(COL.grassLight, 0.3);
      c.multiplyScalar(0.98 + rand() * 0.3);
      miniBoulderMoss.setColorAt(i, c);
    });
    if (miniBoulderMoss.instanceColor) miniBoulderMoss.instanceColor.needsUpdate = true;
    miniIsland.add(miniBoulderMoss);

    const miniStreamRockCount = 22;
    const miniStreamRockPos = [];                 /* [x, z, 大小]：水边的莎草不长在石头上 */
    const miniStreamRocks = new THREE.InstancedMesh(miniBoulderGeo, miniBoulderMat, miniStreamRockCount);
    /* 溪里的石头（2026-12-01）：头两块是踏石——两道浅滩上各一块，水从石头上跌下去；其余的贴着水边坐在岸坡上。
       每颗照旧取 8 个随机数（位置 1、偏侧 1、大小 1、朝向 3、高矮 1、颜色 1），顺序不变 */
    for (let i = 0; i < miniStreamRockCount; i++) {
      const si = 2 + Math.floor(rand() * 15);
      const sideR = rand(), scR = 0.045 + rand() * 0.11;   /* 2026-12-03：溪石大小拉开 */
      const rotX = rand() * 3, rotY = rand() * 3, rotZ = rand() * 3, sy = 0.6 + rand() * 0.3, colR = rand();
      let x, z, y, sc;
      if (i < 2) {
        const d = miniStream.drops[i], p = miniStream.at(d.u + d.du * 0.5), off = (i ? -1 : 1) * 0.04;
        x = p.x + p.nx * off; z = p.z + p.nz * off;
        sc = 0.1 + scR * 0.8;
        y = p.y - 0.03;                                        /* 露出水面一截：水位在石头这儿跌下去 */
      } else {
        const p = miniStream.at(si / 18), side = (i % 2 === 0 ? 1 : -1) * (p.hw + 0.02 + sideR * 0.1);
        x = p.x + p.nx * side; z = p.z + p.nz * side;
        sc = scR;
        y = miniTerrainHeight(x, z) + sc * 0.3;
      }
      miniStreamRockPos.push(x, z, sc);
      dummy.position.set(x, y, z);
      dummy.rotation.set(rotX, rotY, rotZ);
      dummy.scale.set(sc, sc * sy, sc);
      dummy.updateMatrix();
      miniStreamRocks.setMatrixAt(i, dummy.matrix);
      miniStreamRocks.setColorAt(i,
        new THREE.Color(miniBoulderPalette[Math.floor(colR * miniBoulderPalette.length)]).convertSRGBToLinear());
    }
    if (miniStreamRocks.instanceColor) miniStreamRocks.instanceColor.needsUpdate = true;
    miniStreamRocks.castShadow = true;
    miniStreamRocks.receiveShadow = true;
    miniIsland.add(miniStreamRocks);

    /* 泉眼（2026-12-01）：并进源头潭——原先在缺口外面另放一块浅蓝圆片（springPool），叠在溪流头上。
       泡和涟漪挪到源头潭里，石头围着潭沿摆；朝着下游那一段（水流出潭的方向）不摆。每颗照旧取 7 个随机数 */
    const poolC = miniStream.at(miniStream.pool.u);
    const springX = poolC.x, springZ = poolC.z, springWaterY = poolC.y + 0.02, springR = poolC.hw;

    const springStoneCount = 12;
    const springStones = new THREE.InstancedMesh(miniBoulderGeo, miniBoulderMat, springStoneCount);
    for (let i = 0; i < springStoneCount; i++) {
      const a = (i / springStoneCount) * Math.PI * 2 + rand() * 0.12;
      const rr = 0.8 + rand() * 0.18;
      const sc = 0.08 + rand() * 0.1;
      const rotX = rand() * 3, rotY = rand() * 3, rotZ = rand() * 3, colR = rand();
      const wx = Math.cos(a), wz = Math.sin(a);
      const down = wx * miniStream.dir.dx + wz * miniStream.dir.dz;
      const dist = springR + 0.02 + (rr - 0.8) * 0.6;         /* 潭沿外面一点 */
      const x = springX + wx * dist, z = springZ + wz * dist;
      const h = miniTerrainHeight(x, z);
      const on = down < 0.5;
      dummy.position.set(x, h + sc * 0.2, z);
      dummy.rotation.set(rotX, rotY, rotZ);
      dummy.scale.set(on ? sc : 0, on ? sc * 0.6 : 0, on ? sc : 0);
      dummy.updateMatrix();
      springStones.setMatrixAt(i, dummy.matrix);
      springStones.setColorAt(i,
        new THREE.Color(miniBoulderPalette[Math.floor(colR * miniBoulderPalette.length)]).convertSRGBToLinear());
    }
    if (springStones.instanceColor) springStones.instanceColor.needsUpdate = true;
    springStones.castShadow = true;
    springStones.receiveShadow = true;
    miniIsland.add(springStones);

    const miniSpringBubbles = [];
    for (let i = 0; i < 5; i++) {
      const sprite = new THREE.Sprite(new THREE.SpriteMaterial({
        map: softTexture,
        color: 0xe8fbff,
        transparent: true,
        opacity: 0.25,
        depthWrite: false
      }));
      const a = rand() * Math.PI * 2;
      const rr = rand() * 0.35;
      sprite.position.set(
        springX + Math.cos(a) * rr,
        springWaterY + 0.05 + rand() * 0.08,
        springZ + Math.sin(a) * rr
      );
      const sc = 0.18 + rand() * 0.22;
      sprite.scale.set(sc, sc * 0.7, 1);
      sprite.userData.baseY = sprite.position.y;
      sprite.userData.baseScale = sc;
      sprite.userData.phase = rand() * 6.28;
      miniSpringBubbles.push(sprite);
      miniIsland.add(sprite);
    }

    const miniSpringRipples = [];
    for (let i = 0; i < 3; i++) {
      const ripple = new THREE.Mesh(
        new THREE.RingGeometry(0.1, 0.13, 24),
        new THREE.MeshBasicMaterial({
          color: 0xffffff,
          transparent: true,
          opacity: 0.25,
          side: THREE.DoubleSide,
          depthWrite: false,
          toneMapped: false
        })
      );
      ripple.rotation.x = -Math.PI / 2;
      ripple.position.set(
        springX + (rand() - 0.5) * 0.2,
        springWaterY + 0.035,
        springZ + (rand() - 0.5) * 0.2
      );
      ripple.userData.phase = i / 3 + rand() * 0.1;
      miniSpringRipples.push(ripple);
      miniIsland.add(ripple);
    }

    const miniBedPebbleCount = 20;
    const miniBedPebbles = new THREE.InstancedMesh(miniBoulderGeo, miniBoulderMat, miniBedPebbleCount);
    for (let i = 0; i < miniBedPebbleCount; i++) {
      const si = 2 + Math.floor(rand() * 15);
      const side = (rand() - 0.5) * 1.1;
      const sc = 0.035 + rand() * 0.05;
      const p = miniStream.at(si / 18);
      const x = p.x + p.nx * p.hw * side, z = p.z + p.nz * p.hw * side;
      /* 河床上的卵石：整个沉在水面底下，半埋在床里（水面半透，透过水看得见） */
      dummy.position.set(x, miniTerrainHeight(x, z) + sc * 0.15, z);
      dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      dummy.scale.set(sc, sc * 0.65, sc);
      dummy.updateMatrix();
      miniBedPebbles.setMatrixAt(i, dummy.matrix);
      miniBedPebbles.setColorAt(i,
        new THREE.Color(miniBoulderPalette[Math.floor(rand() * miniBoulderPalette.length)]).convertSRGBToLinear());
    }
    if (miniBedPebbles.instanceColor) miniBedPebbles.instanceColor.needsUpdate = true;
    miniBedPebbles.receiveShadow = true;
    miniIsland.add(miniBedPebbles);

    // Floating stones with hanging vines.
    const floatDefs = [
      { x: -8.2, y: -1.2, z: 2.0, s: 0.46 },
      { x: 0.0, y: -2.6, z: 8.6, s: 0.38 },
      { x: -6.0, y: -3.2, z: -5.2, s: 0.4 },
      { x: 7.6, y: -2.2, z: 5.8, s: 0.34 }
    ];
    const floatVineCurves = [];
    const floatVinePhase = [];            /* 每根藤在合并网格里的相位：它的叶要拿同一个数 */
    const floatRocks = new THREE.InstancedMesh(miniBoulderGeo, miniBoulderMat, floatDefs.length);
    floatDefs.forEach((fd, i) => {
      dummy.position.set(fd.x, fd.y, fd.z);
      dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      dummy.scale.set(fd.s, fd.s * 0.8, fd.s);
      dummy.updateMatrix();
      floatRocks.setMatrixAt(i, dummy.matrix);
      floatRocks.setColorAt(i, new THREE.Color(miniBoulderPalette[i % miniBoulderPalette.length]).convertSRGBToLinear());
      const pts = [
        new THREE.Vector3(fd.x, fd.y - fd.s * 0.45, fd.z),
        new THREE.Vector3(fd.x + (rand() - 0.5) * 0.45, fd.y - fd.s * 1.3, fd.z + (rand() - 0.5) * 0.45),
        new THREE.Vector3(fd.x + (rand() - 0.5) * 0.65, fd.y - fd.s * 2.2, fd.z + (rand() - 0.5) * 0.65)
      ];
      const curve = new THREE.CatmullRomCurve3(pts);
      floatVineCurves.push(curve);
      floatVinePhase.push(tubePhase((tubeQueue.get(vineMat) || []).length));
      queueTube(new THREE.TubeGeometry(curve, 8, 0.042, 6, false), vineMat, miniIsland, true, MINI_VINE_SWING);   /* 2026-12-03 加粗：原先细得看不见 */
    });
    if (floatRocks.instanceColor) floatRocks.instanceColor.needsUpdate = true;
    miniIsland.add(floatRocks);

    const floatMoss = new THREE.InstancedMesh(mossGeo, mossMat, floatDefs.length);
    floatDefs.forEach((fd, i) => {
      dummy.position.set(fd.x, fd.y + fd.s * 0.68, fd.z);
      dummy.rotation.set((rand() - 0.5) * 0.3, rand() * 6.28, (rand() - 0.5) * 0.3);
      const sm = 0.12 + rand() * 0.06;
      dummy.scale.set(sm * 1.3, sm * 0.4, sm * 1.3);
      dummy.updateMatrix();
      floatMoss.setMatrixAt(i, dummy.matrix);
      const c = new THREE.Color(PAL.moss.plain).convertSRGBToLinear();
      c.lerp(COL.grassLight, 0.2);
      c.multiplyScalar(0.95 + rand() * 0.3);
      floatMoss.setColorAt(i, c);
    });
    if (floatMoss.instanceColor) floatMoss.instanceColor.needsUpdate = true;
    miniIsland.add(floatMoss);

    /* 卫星岛的草叶和主岛同一种画法（2026-11-29）。这里原来从建造器的随机序列里取 46 × 4 = 184 个数，照旧取掉 */
    const miniBladeTexture = canvasTexture(256, (ctx, size) => {
      for (let i = 0; i < 184; i++) rand();
      ctx.clearRect(0, 0, size, size);
      const rb = mulberry32(20261130);
      ctx.lineCap = 'round';
      const blades = 80;
      for (let i = 0; i < blades; i++) {
        const x0 = 6 + rb() * 244;
        const hh = 60 + rb() * 170;
        const wd = 1.0 + rb() * 1.8;
        const bend = (rb() - 0.5) * 100;
        const gr = ctx.createLinearGradient(0, size, 0, size - hh);
        gradient(gr, PAL.mini.blade.stops);
        ctx.strokeStyle = gr;
        ctx.lineWidth = wd;
        ctx.beginPath();
        ctx.moveTo(x0, size);
        ctx.quadraticCurveTo(x0 + bend * 0.15, size - hh * 0.62, x0 + bend * 0.72, size - hh);
        ctx.quadraticCurveTo(x0 + bend * 1.02, size - hh * 1.02, x0 + bend * 1.35, size - hh * 0.9);
        ctx.stroke();
      }
    });
    miniBladeTexture.wrapS = miniBladeTexture.wrapT = THREE.ClampToEdgeWrapping;
    const miniGrassBase = 1200;        /* 这 1200 株从建造器那条序列里取（位置一个不动） */
    const miniGrassCount = 3200;       /* 2026-12-03：草太稀（覆盖约主岛的四分之一），补到 3200 */
    const miniGrassMaterial = grassCardMaterial.clone();
    miniGrassMaterial.map = miniBladeTexture;
    miniGrassMaterial.color.setRGB(0.82, 0.88, 0.72);
    miniGrassMaterial.emissive = new THREE.Color(PAL.mini.grassGlow).convertSRGBToLinear();
    miniGrassMaterial.emissiveIntensity = 0.16;
    /* 卫星岛的草和主岛的草共用同一套着色器补丁（风摆，之后还有风浪、云影）。
       主岛的草材质每加一道补丁，这里要重新抄一遍；自定义缓存键也得跟着走（r128 默认拿 onBeforeCompile 的源码当键）。 */
    function syncMiniGrass() {
      miniGrassMaterial.onBeforeCompile = grassCardMaterial.onBeforeCompile;
      const key = grassCardMaterial.customProgramCacheKey;
      miniGrassMaterial.customProgramCacheKey = () => 'mini' + key.call(grassCardMaterial);
      miniGrassMaterial.needsUpdate = true;
    }
    syncMiniGrass();
    const miniGrassGeometry = grassCardGeometry.clone();
    const miniGrassPhases = new Float32Array(miniGrassCount);
    const miniGrass = new THREE.InstancedMesh(miniGrassGeometry, miniGrassMaterial, miniGrassCount);
    const miniGrassTint = new THREE.Color();
    let miniGrassPlaced = 0, miniGrassTries = 0;
    while (miniGrassPlaced < miniGrassBase && miniGrassTries < 16000) {
      miniGrassTries++;
      const theta = rand() * Math.PI * 2;
      const r = Math.sqrt(rand()) * miniRim(theta) * 0.96;
      const x = Math.cos(theta) * r;
      const z = Math.sin(theta) * r;
      const h = miniTerrainHeight(x, z);
      const rrMini = Math.hypot(x, z);
      if (miniInHeart(x, z)) continue;
      if (Math.abs(rrMini - miniRingRadius) < 0.5) continue;
      if (miniOldInfo(x, z).d < 0.6) continue;                 /* 让开溪流：照旧按老溪流量（见 miniOldInfo 上面那段） */
      const e = 0.25;
      const slope = Math.hypot(miniTerrainHeightOld(x + e, z) - miniTerrainHeightOld(x, z), miniTerrainHeightOld(x, z + e) - miniTerrainHeightOld(x, z)) / e;
      if (slope > 1.2) continue;
      if (rand() > 0.55 + 0.45 * fbm(x * 0.35 + 3.0, z * 0.35 - 1.0, 2)) continue;
      const sc = 0.12 + rand() * 0.10;       /* 按岛的大小比例：卫星岛半径是主岛的三分之一，草原来是主岛的五分之一高 */
      dummy.position.set(x, h - 0.04, z);
      dummy.rotation.set((rand() - 0.5) * 0.1, rand() * 6.283, (rand() - 0.5) * 0.1);
      dummy.scale.set(sc * (0.9 + rand() * 0.2), sc * (0.8 + rand() * 0.35), sc * (0.9 + rand() * 0.2));
      dummy.updateMatrix();
      miniGrass.setMatrixAt(miniGrassPlaced, dummy.matrix);
      miniGrassTint.setRGB(0.8 + rand() * 0.1, 0.86, 0.62 + rand() * 0.09);
      miniGrassTint.multiplyScalar(0.92 + rand() * 0.1);
      miniGrass.setColorAt(miniGrassPlaced, miniGrassTint);
      miniGrassPhases[miniGrassPlaced] = x * 0.2 + z * 0.17 + rand() * 0.7;
      miniGrassPlaced++;
    }
    /* 补种（2026-12-03）：后 2000 株用自己的种子，范围和让位判断和前 1200 株一致。
       不碰建造器那条序列——前 1200 株的位置、以及后面所有散布一个数都不动 */
    const grassFillRnd = mulberry32(20261205);
    let grassFillTries = 0;
    while (miniGrassPlaced < miniGrassCount && grassFillTries < 90000) {
      grassFillTries++;
      const theta = grassFillRnd() * Math.PI * 2;
      const r = Math.sqrt(grassFillRnd()) * miniRim(theta) * 0.96;
      const x = Math.cos(theta) * r;
      const z = Math.sin(theta) * r;
      const h = miniTerrainHeight(x, z);
      const rrMini = Math.hypot(x, z);
      if (miniInHeart(x, z)) continue;
      if (Math.abs(rrMini - miniRingRadius) < 0.5) continue;
      if (miniOldInfo(x, z).d < 0.6) continue;
      const e = 0.25;
      const slope = Math.hypot(miniTerrainHeightOld(x + e, z) - miniTerrainHeightOld(x, z), miniTerrainHeightOld(x, z + e) - miniTerrainHeightOld(x, z)) / e;
      if (slope > 1.2) continue;
      if (grassFillRnd() > 0.55 + 0.45 * fbm(x * 0.35 + 3.0, z * 0.35 - 1.0, 2)) continue;
      const sc = 0.12 + grassFillRnd() * 0.10;
      dummy.position.set(x, h - 0.04, z);
      dummy.rotation.set((grassFillRnd() - 0.5) * 0.1, grassFillRnd() * 6.283, (grassFillRnd() - 0.5) * 0.1);
      dummy.scale.set(sc * (0.9 + grassFillRnd() * 0.2), sc * (0.8 + grassFillRnd() * 0.35), sc * (0.9 + grassFillRnd() * 0.2));
      dummy.updateMatrix();
      miniGrass.setMatrixAt(miniGrassPlaced, dummy.matrix);
      miniGrassTint.setRGB(0.8 + grassFillRnd() * 0.1, 0.86, 0.62 + grassFillRnd() * 0.09);
      miniGrassTint.multiplyScalar(0.92 + grassFillRnd() * 0.1);
      miniGrass.setColorAt(miniGrassPlaced, miniGrassTint);
      miniGrassPhases[miniGrassPlaced] = x * 0.2 + z * 0.17 + grassFillRnd() * 0.7;
      miniGrassPlaced++;
    }
    miniGrass.count = miniGrassPlaced;
    if (miniGrass.instanceColor) miniGrass.instanceColor.needsUpdate = true;
    miniGrassGeometry.setAttribute('aPh', new THREE.InstancedBufferAttribute(miniGrassPhases, 1));
    miniGrass.receiveShadow = true;               /* 影框罩住小岛以后，石圈/石头的影子要落得到草上（2026-12-03） */
    miniGrass.castShadow = false;
    miniIsland.add(miniGrass);

    /* 心形田外面那一圈补草（2026-12-06）：上面两段草的散布都按隐式曲线 miniHeartField 让开心形田，可田面是另一条轮廓
       （heartShape）——隐式的宽出一圈（叶瓣处约 0.8），田和草之间留下一道不长草的秃边（俯视最明显：田外一圈光的）。
       那两条随机序列不能动，这里在秃边里另补一层：自己的种子，疏密照草地的同一张噪声，密度按面积算。
       范围 = 隐式心形以内、田的边框（1.07 倍轮廓）以外、石圈以内 */
    {
      const rnd = mulberry32(20261208);
      const inBand = (x, z) => miniHeartField(x, z) < 0 && !miniInHeartDrawn(x, z, 1.07) && Math.hypot(x, z) < 3.7;
      let area = 0;                               /* 秃边的面积（岛单位的平方）：细网格上数一遍 */
      for (let x = -3.2; x < 3.2; x += 0.05) for (let z = -3.2; z < 3.2; z += 0.05) if (inBand(x, z)) area += 0.0025;
      const want = Math.round(area * 38);         /* 每平方岛单位 38 丛：量过石圈里原有的草就是这个密度 */
      const geo = grassCardGeometry.clone();
      const ph = new Float32Array(Math.max(1, want));
      const mesh = new THREE.InstancedMesh(geo, miniGrassMaterial, Math.max(1, want));
      const tint = new THREE.Color();
      let placed = 0;
      for (let tries = 0; tries < 6000 && placed < want; tries++) {
        const x = (rnd() - 0.5) * 6, z = (rnd() - 0.5) * 6;
        if (!inBand(x, z)) continue;
        const e = 0.25;
        const slope = Math.hypot(miniTerrainHeight(x + e, z) - miniTerrainHeight(x, z), miniTerrainHeight(x, z + e) - miniTerrainHeight(x, z)) / e;
        if (slope > 1.2) continue;
        if (rnd() > 0.55 + 0.45 * fbm(x * 0.35 + 3.0, z * 0.35 - 1.0, 2)) continue;
        const sc = 0.12 + rnd() * 0.10;
        dummy.position.set(x, miniTerrainHeight(x, z) - 0.04, z);
        dummy.rotation.set((rnd() - 0.5) * 0.1, rnd() * 6.283, (rnd() - 0.5) * 0.1);
        dummy.scale.set(sc * (0.9 + rnd() * 0.2), sc * (0.8 + rnd() * 0.35), sc * (0.9 + rnd() * 0.2));
        dummy.updateMatrix();
        mesh.setMatrixAt(placed, dummy.matrix);
        tint.setRGB(0.8 + rnd() * 0.1, 0.86, 0.62 + rnd() * 0.09);
        tint.multiplyScalar(0.92 + rnd() * 0.1);
        mesh.setColorAt(placed, tint);
        ph[placed] = x * 0.2 + z * 0.17 + rnd() * 0.7;
        placed++;
      }
      mesh.count = placed;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      geo.setAttribute('aPh', new THREE.InstancedBufferAttribute(ph, 1));
      mesh.receiveShadow = true;
      mesh.castShadow = false;
      miniIsland.add(mesh);
    }

    /* 水边的莎草（2026-12-01）：草地上的草照旧让溪流让出 0.6（那条随机序列不能动），河岸带里就光秃秃的。
       这里贴着水边另补一撮撮矮的莎草，随机数用自己的种子，不碰建造器那条顺序固定的序列；石头边上不长。
       用草地同一套材质（一样在风里摇），矮一截、偏黄一点，像长在湿沙上的 */
    const sedgeRnd = mulberry32(20261202);
    const sedgeCount = 90;
    const sedgeGeo = grassCardGeometry.clone();
    const sedgePh = new Float32Array(sedgeCount);
    const sedge = new THREE.InstancedMesh(sedgeGeo, miniGrassMaterial, sedgeCount);
    const sedgeTint = new THREE.Color();
    let sedgePlaced = 0;
    for (let tries = 0; tries < 4000 && sedgePlaced < sedgeCount; tries++) {
      const p = miniStream.at(0.06 + sedgeRnd() * 0.88);
      const off = (sedgeRnd() < 0.5 ? -1 : 1) * (p.hw + 0.07 + sedgeRnd() * 0.2);
      const x = p.x + p.nx * off, z = p.z + p.nz * off;
      let blocked = false;
      for (const r of miniStreamRockPos) if (Math.hypot(x - r[0], z - r[1]) < r[2] + 0.09) { blocked = true; break; }
      if (blocked) continue;
      const h = miniTerrainHeight(x, z);
      const sc = 0.08 + sedgeRnd() * 0.08;
      dummy.position.set(x, h - 0.02, z);
      dummy.rotation.set(0, sedgeRnd() * 6.283, 0);
      dummy.scale.set(sc * (0.9 + sedgeRnd() * 0.2), sc * (0.9 + sedgeRnd() * 0.4), sc * (0.9 + sedgeRnd() * 0.2));
      dummy.updateMatrix();
      sedge.setMatrixAt(sedgePlaced, dummy.matrix);
      sedgeTint.setRGB(0.86 + sedgeRnd() * 0.1, 0.95, 0.64 + sedgeRnd() * 0.1);
      sedgeTint.multiplyScalar(0.95 + sedgeRnd() * 0.1);
      sedge.setColorAt(sedgePlaced, sedgeTint);
      sedgePh[sedgePlaced] = x * 0.2 + z * 0.17 + sedgeRnd() * 0.7;
      sedgePlaced++;
    }
    sedge.count = sedgePlaced;
    if (sedge.instanceColor) sedge.instanceColor.needsUpdate = true;
    sedgeGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(sedgePh, 1));
    sedge.receiveShadow = true;                   /* 同上（2026-12-03） */
    sedge.castShadow = false;
    miniIsland.add(sedge);

    /* 岛上的常绿植被（2026-12-03，第二批）：主岛有灌木、溪边芦苇、蘑菇，小岛上原来只有草和花，远看像一块果岭。
       这里补 9 丛灌木、14 丛芦苇、7 朵蘑菇，全部用自己的种子（不动建造器那条序列） */
    const miniPlantRnd = mulberry32(20261206);
    {
      /* 灌木：和主岛同一路的低多边形蓬松团（几团叠一起，外圈补小团），半径按岛缩到 1/3 */
      const blobGeo = new THREE.IcosahedronGeometry(1, 1);
      const bp = blobGeo.attributes.position;
      for (let i = 0; i < bp.count; i++) {
        const vx = bp.getX(i), vy = bp.getY(i), vz = bp.getZ(i);
        const nn = 1 + (fbm(vx * 1.7 + 5.1, vz * 1.7 - 3.3, 2) - 0.5) * 0.45 + (fbm(vy * 2.2 + 2.6, vx * 2.2 + 1.9, 2) - 0.5) * 0.25;
        bp.setXYZ(i, vx * nn, vy * nn * 0.85, vz * nn);
      }
      blobGeo.computeVertexNormals();
      const bushMat = new THREE.MeshStandardMaterial({ roughness: 0.95, flatShading: true, envMapIntensity: 0.3 });
      addInstSway(bushMat, swayTime, 0.02);
      const bushGreens = [0x244f1a, 0x2d5f20, 0x1c4214, 0x386b24].map(h => new THREE.Color(h).convertSRGBToLinear());   /* 2026-12-03：主岛那组色放在小岛上偏亮，压 0.8 */
      const bushSpots = [];
      for (let tries = 0; tries < 900 && bushSpots.length < 9; tries++) {
        /* 灌木只长在石圈外面（2026-12-06）：原先半径取 4.95–6.0，而石圈的墙体占着径向 4.18–5.22、一丛灌木的半径又有 0.45——
         32 个团块里 8 个长在石墙里。现在从墙外面 0.38 起（5.6）；外沿照旧不到岛沿（原来最外到 6.35） */
      const a = miniPlantRnd() * Math.PI * 2, r = 5.6 + miniPlantRnd() * 0.4;
        const x = Math.cos(a) * r, z = Math.sin(a) * r;
        if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.3) continue;
        if (miniStreamInfo(x, z).d < 0.55) continue;
        if (miniBoulderSpots.some(b => Math.hypot(x - b.x, z - b.z) < b.sc + 0.45)) continue;
        if (bushSpots.some(b => Math.hypot(x - b.x, z - b.z) < 0.8)) continue;
        bushSpots.push({ x, z, h: miniTerrainHeight(x, z) });
      }
      const bushBlobs = bushSpots.reduce((n, s) => n + 4, 0);
      const miniBushes = new THREE.InstancedMesh(blobGeo, bushMat, Math.max(1, bushBlobs));
      const bushPh = new Float32Array(Math.max(1, bushBlobs));
      let bi = 0;
      bushSpots.forEach((s, si) => {
        const nB = 3 + Math.floor(miniPlantRnd() * 2), baseR = 0.15 + miniPlantRnd() * 0.08;
        for (let k = 0; k < nB; k++) {
          const a = miniPlantRnd() * Math.PI * 2, d = k === 0 ? 0 : 0.10 + miniPlantRnd() * 0.14;
          const rr = baseR * (k === 0 ? 1 : 0.62 + miniPlantRnd() * 0.4);
          dummy.position.set(s.x + Math.cos(a) * d, s.h + baseR * 0.5 + (k === 0 ? 0 : miniPlantRnd() * 0.07), s.z + Math.sin(a) * d);
          dummy.rotation.set(0, miniPlantRnd() * 6.283, 0);
          dummy.scale.set(rr * 1.15, rr * 0.9, rr * 1.15);
          dummy.updateMatrix();
          miniBushes.setMatrixAt(bi, dummy.matrix);
          miniBushes.setColorAt(bi, bushGreens[Math.floor(miniPlantRnd() * bushGreens.length)]);
          bushPh[bi] = si * 2.39996 + k;
          bi++;
        }
      });
      miniBushes.count = bi;
      const bushWt = new Float32Array(bp.count);
      for (let i = 0; i < bp.count; i++) bushWt[i] = 0.6 + 0.2 * (bp.getY(i) + 1);
      blobGeo.setAttribute('aWt', new THREE.BufferAttribute(bushWt, 1));
      blobGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(bushPh, 1));
      if (miniBushes.instanceColor) miniBushes.instanceColor.needsUpdate = true;
      miniBushes.castShadow = true;
      miniBushes.receiveShadow = true;
      miniIsland.add(miniBushes);

      /* 溪边芦苇：和草共用材质（风摆自动带上），比草高一截 */
      const reedGeo = grassCardGeometry.clone();
      const reedCount = 14;
      const reeds = new THREE.InstancedMesh(reedGeo, miniGrassMaterial, reedCount);
      const reedPh = new Float32Array(reedCount), reedTint = new THREE.Color();
      let rk = 0;
      for (let tries = 0; tries < 900 && rk < reedCount; tries++) {
        const p = miniStream.at(0.14 + miniPlantRnd() * 0.8);
        const off = (miniPlantRnd() < 0.5 ? -1 : 1) * (p.hw + 0.1 + miniPlantRnd() * 0.16);
        const x = p.x + p.nx * off, z = p.z + p.nz * off;
        let blocked = false;
        for (const r of miniStreamRockPos) if (Math.hypot(x - r[0], z - r[1]) < r[2] + 0.07) { blocked = true; break; }
        if (blocked) continue;
        const h = miniTerrainHeight(x, z);
        dummy.position.set(x, h - 0.03, z);
        dummy.rotation.set(0, miniPlantRnd() * 6.283, 0);
        dummy.scale.set(0.05 + miniPlantRnd() * 0.025, 0.32 + miniPlantRnd() * 0.18, 0.05 + miniPlantRnd() * 0.025);
        dummy.updateMatrix();
        reeds.setMatrixAt(rk, dummy.matrix);
        reedTint.setRGB(0.8 + miniPlantRnd() * 0.1, 0.88, 0.58 + miniPlantRnd() * 0.1);
        reeds.setColorAt(rk, reedTint);
        reedPh[rk] = x * 0.2 + z * 0.17 + miniPlantRnd() * 0.7;
        rk++;
      }
      reeds.count = rk;
      reedGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(reedPh, 1));
      if (reeds.instanceColor) reeds.instanceColor.needsUpdate = true;
      reeds.receiveShadow = true;
      miniIsland.add(reeds);

      /* 蘑菇：几朵红的、几朵奶白的，摆在圆石附近 */
      const capGeo = new THREE.SphereGeometry(1, 8, 4, 0, Math.PI * 2, 0, Math.PI / 2);
      const stemGeo = new THREE.CylinderGeometry(0.28, 0.36, 1, 5);
      stemGeo.translate(0, 0.5, 0);
      const capMat = new THREE.MeshStandardMaterial({ roughness: 0.6 });
      const stemMat = new THREE.MeshStandardMaterial({ color: 0xe9dcc0, roughness: 0.9 });
      const caps = new THREE.InstancedMesh(capGeo, capMat, 7);
      const stems = new THREE.InstancedMesh(stemGeo, stemMat, 7);
      const capPalette = [0xd9583b, 0xe8d9b8, 0xc9772e, 0xf0e6d2].map(h => new THREE.Color(h).convertSRGBToLinear());
      let mk = 0;
      for (let tries = 0; tries < 400 && mk < 7; tries++) {
        const b = miniBoulderSpots[Math.floor(miniPlantRnd() * miniBoulderSpots.length)];
        if (!b) break;
        const a = miniPlantRnd() * Math.PI * 2, d = b.sc + 0.12 + miniPlantRnd() * 0.18;
        const x = b.x + Math.cos(a) * d, z = b.z + Math.sin(a) * d;
        if (miniStreamInfo(x, z).d < 0.3) continue;
        const y = miniTerrainHeight(x, z), cr = 0.035 + miniPlantRnd() * 0.03, sh = 0.05 + miniPlantRnd() * 0.035;
        dummy.rotation.set(0, 0, 0);
        dummy.position.set(x, y - 0.005, z);
        dummy.scale.set(cr, sh, cr);
        dummy.updateMatrix();
        stems.setMatrixAt(mk, dummy.matrix);
        dummy.position.set(x, y - 0.005 + sh - cr * 0.15, z);
        dummy.scale.set(cr, cr * 0.7, cr);
        dummy.updateMatrix();
        caps.setMatrixAt(mk, dummy.matrix);
        caps.setColorAt(mk, capPalette[Math.floor(miniPlantRnd() * capPalette.length)]);
        mk++;
      }
      caps.count = stems.count = mk;
      if (caps.instanceColor) caps.instanceColor.needsUpdate = true;
      caps.castShadow = true;
      miniIsland.add(caps, stems);
    }

    const miniFlowerCount = 240;
    const miniFlowerPalette = [0xf7f4ef, 0xffd9e5, 0xd9a7ff, 0xfff2b8, 0xf2c4d8, 0xb18cff, 0xffc7dd, 0xc78bff];
    const miniFlowerClusters = [];
    for (let i = 0; i < 12; i++) {
      let a = rand() * Math.PI * 2;
      if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.3) a += 0.5;
      const r = 5.2 + rand() * 1.5;
      miniFlowerClusters.push({ x: Math.cos(a) * r, z: Math.sin(a) * r });
    }
    const miniStemGeo = new THREE.CylinderGeometry(0.008, 0.012, 1, 3);
    const miniStemMat = new THREE.MeshStandardMaterial({ color: PAL.mini.stem, roughness: 1, metalness: 0 });
    const miniStems = new THREE.InstancedMesh(miniStemGeo, miniStemMat, miniFlowerCount);
    const miniFlowerCenterGeo = new THREE.IcosahedronGeometry(0.045, 0);
    const miniFlowerCenterMat = new THREE.MeshStandardMaterial({
      color: 0xffd85e, roughness: 0.8, metalness: 0,
      emissive: 0x3a2a00, emissiveIntensity: 0.2
    });
    const miniFlowerCenters = new THREE.InstancedMesh(miniFlowerCenterGeo, miniFlowerCenterMat, miniFlowerCount);
    const miniFlowers = new THREE.InstancedMesh(flowerGeo, flowerMat, miniFlowerCount);
    let miniFlowerPlaced = 0, miniFlowerTries = 0;
    const miniFlowerSpots = [];     /* 石圈里和贴着石圈的花（岛单位）：落果要让开它们（miniInfo.flowers） */
    while (miniFlowerPlaced < miniFlowerCount && miniFlowerTries < 4200) {
      miniFlowerTries++;
      let x, z;
      if (rand() < 0.68) {
        const c = miniFlowerClusters[Math.floor(rand() * miniFlowerClusters.length)];
        const a = rand() * Math.PI * 2;
        const rr = Math.sqrt(rand()) * 0.9;
        x = c.x + Math.cos(a) * rr;
        z = c.z + Math.sin(a) * rr;
      } else {
        const theta = rand() * Math.PI * 2;
        const r = Math.sqrt(rand()) * miniRim(theta) * 0.94;
        x = Math.cos(theta) * r;
        z = Math.sin(theta) * r;
      }
      const h = miniTerrainHeight(x, z);
      const rrMini = Math.hypot(x, z);
      if (rrMini > miniRim(Math.atan2(z, x)) * 0.97) continue;
      if (miniInHeart(x, z)) continue;
      if (Math.abs(rrMini - miniRingRadius) < 0.45) continue;
      if (miniOldInfo(x, z).d < 0.45) continue;                /* 让开溪流：照旧按老溪流量 */
      const e = 0.25;
      const slope = Math.hypot(miniTerrainHeightOld(x + e, z) - miniTerrainHeightOld(x, z), miniTerrainHeightOld(x, z + e) - miniTerrainHeightOld(x, z)) / e;
      if (slope > 0.9) continue;
      if (rrMini < miniRingRadius - 0.05 && rand() < 0.62) continue;
      const stemH = 0.12 + rand() * 0.16;
      const sc = 0.45 + rand() * 0.35;
      dummy.position.set(x, h + stemH * 0.5, z);
      dummy.rotation.set(0, rand() * 6.28, 0);
      dummy.scale.set(1, stemH, 1);
      dummy.updateMatrix();
      miniStems.setMatrixAt(miniFlowerPlaced, dummy.matrix);
      dummy.position.set(x, h + stemH + 0.02, z);
      dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      dummy.scale.set(sc, sc * 0.8, sc);
      dummy.updateMatrix();
      miniFlowers.setMatrixAt(miniFlowerPlaced, dummy.matrix);
      miniFlowers.setColorAt(miniFlowerPlaced, new THREE.Color(miniFlowerPalette[Math.floor(rand() * miniFlowerPalette.length)]).convertSRGBToLinear());
      dummy.position.set(x, h + stemH + 0.035, z);
      dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      dummy.scale.setScalar(0.7);
      dummy.updateMatrix();
      miniFlowerCenters.setMatrixAt(miniFlowerPlaced, dummy.matrix);
      if (rrMini < miniRingRadius + 0.3) miniFlowerSpots.push({ x, z });
      miniFlowerPlaced++;
    }
    /* 贴着石圈的那一圈花往外（往里）挪够（2026-12-06）：上面让开 0.45，比石块的半深（约 0.49）还小，花头有一半埋在石圈外壁里
       （240 朵里 18 朵）。这一段散布的随机序列不能动（见 miniOldInfo 上面那段），所以摆完再把压进墙里的花顺着径向挪出去：
       花心离石圈中线至少 0.64（半深 0.49 + 花头半径 0.13 + 一点余量）。石圈缺口（跌水口）那一小段没有墙，不用挪 */
    for (let i = 0; i < miniFlowerPlaced; i++) {
      miniFlowers.getMatrixAt(i, dummy.matrix);
      dummy.matrix.decompose(dummy.position, dummy.quaternion, dummy.scale);
      const fx = dummy.position.x, fz = dummy.position.z, fr = Math.hypot(fx, fz);
      if (fr < 1e-6 || Math.abs(fr - miniRingRadius) >= 0.64 || Math.abs(angDiff(Math.atan2(fz, fx), miniOutflowTheta)) < 0.3) continue;
      const k = (fr > miniRingRadius ? miniRingRadius + 0.64 : miniRingRadius - 0.64) / fr;
      const dy = miniTerrainHeight(fx * k, fz * k) - miniTerrainHeight(fx, fz);
      for (const m of [miniStems, miniFlowers, miniFlowerCenters]) {
        m.getMatrixAt(i, dummy.matrix);
        dummy.matrix.decompose(dummy.position, dummy.quaternion, dummy.scale);
        dummy.position.set(fx * k, dummy.position.y + dy, fz * k);
        dummy.updateMatrix();
        m.setMatrixAt(i, dummy.matrix);
      }
    }
    miniFlowers.count = miniFlowerPlaced;
    miniStems.count = miniFlowerPlaced;
    miniFlowerCenters.count = miniFlowerPlaced;
    if (miniFlowers.instanceColor) miniFlowers.instanceColor.needsUpdate = true;
    miniIsland.add(miniStems, miniFlowers, miniFlowerCenters);

    const miniPebbleCount = 46;
    const miniPebbles = new THREE.InstancedMesh(pebbleGeo, pebbleMat, miniPebbleCount);
    const miniPebblePalette = [0xb5a98f, 0x948a78, 0xc6bba4, 0x7d7566];
    for (let i = 0; i < miniPebbleCount; i++) {
      let x, z;
      if (i < 26) {
        let a = rand() * Math.PI * 2;
        if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.3) a += 0.45;
        const R = miniRingRadius + 0.55 + rand() * 0.4;
        x = Math.cos(a) * R;
        z = Math.sin(a) * R;
      } else {
        let a = rand() * Math.PI * 2;
        if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.3) a += 0.45;
        const R = miniRingRadius + 0.9 + rand() * 1.2;
        x = Math.cos(a) * R;
        z = Math.sin(a) * R;
      }
      const h = miniTerrainHeight(x, z);
      const sc = 0.25 + rand() * 0.4;
      dummy.position.set(x, h + sc * 0.08, z);
      dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
      dummy.scale.set(sc, sc * (0.6 + rand() * 0.4), sc);
      dummy.updateMatrix();
      miniPebbles.setMatrixAt(i, dummy.matrix);
      miniPebbles.setColorAt(i, new THREE.Color(miniPebblePalette[Math.floor(rand() * miniPebblePalette.length)]).convertSRGBToLinear());
    }
    if (miniPebbles.instanceColor) miniPebbles.instanceColor.needsUpdate = true;
    miniPebbles.castShadow = true;
    miniPebbles.receiveShadow = true;
    miniIsland.add(miniPebbles);

    const miniMossCount = 26;
    const miniMoss = new THREE.InstancedMesh(mossGeo, mossMat, miniMossCount);
    for (let i = 0; i < miniMossCount; i++) {
      let a = rand() * Math.PI * 2;
      let R;
      if (i < 14) {
        if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.25) a += 0.4;
        R = miniRingRadius + (rand() > 0.5 ? 0.28 : -0.28);
      } else {
        /* 岛沿的苔也让开跌水口（2026-11-30）：原先只有石圈那一圈让，岛沿上一块深绿的苔垫正压在跌水的口上 */
        if (Math.abs(angDiff(a, miniOutflowTheta)) < 0.3) a += 0.45;
        R = miniRim(a) * (0.95 + rand() * 0.05);
      }
      const x = Math.cos(a) * R;
      const z = Math.sin(a) * R;
      const h = miniTerrainHeight(x, z);
      const sc = 0.1 + rand() * 0.12;
      dummy.position.set(x, h + 0.025, z);
      dummy.rotation.set((rand() - 0.5) * 0.3, rand() * 6.28, (rand() - 0.5) * 0.3);
      dummy.scale.set(sc * 1.5, sc * 0.22, sc * 1.5);   /* 2026-12-03：更扁更小，不再像贴在地上的硬币 */
      dummy.updateMatrix();
      miniMoss.setMatrixAt(i, dummy.matrix);
      const c = new THREE.Color(PAL.moss.plain).convertSRGBToLinear();
      c.lerp(COL.grassLight, 0.3);                 /* 2026-12-03：苔色往草色靠，硬边的深绿垫子太扎眼 */
      c.multiplyScalar(1.0 + rand() * 0.3);
      miniMoss.setColorAt(i, c);
    }
    if (miniMoss.instanceColor) miniMoss.instanceColor.needsUpdate = true;
    miniMoss.castShadow = true;
    miniMoss.receiveShadow = true;
    miniIsland.add(miniMoss);

    /* 小岛的壁面描述和根网（根在下面「小岛的老根」那一段建管子；藤要按根和石头的最外缘往外推，所以先在这儿定义）*/
    const MINI_SCALE = 7.0 / 21.5;
    const miniEnv = {
      key: "mini", scale: MINI_SCALE, fbm, angDiff, riverEndTheta: miniOutflowTheta,
      SEG: MINI_SEG, LEV: MINI_CLIFF_LEVELS, cliffPoint: miniCliffPoint, planNet: planMiniRootNet,
      /* 岩层棱：5 道断续的（上面的 miniStrata），在棱上就探出 miniStrataLip；棱的两侧 0.016 以外渐落回壁面 */
      lip: (th, t) => {
        let best = 0;
        for (let row = 0; row < miniStrataTs.length; row++) {
          const d = Math.abs(t - miniStrataTs[row]);
          if (d > 0.028 || !miniStrataOn(th, row)) continue;
          best = Math.max(best, miniStrataLip(th, row) * (1 - smoothstep(0.016, 0.028, d)));
        }
        return best;
      },
      /* 不长：跌水口底下；三道岩台那一圈（岩台探出 0.6，细根抬不过去，索性不长） */
      blocked: (th, t) => (t < 0.62 && Math.abs(angDiff(th, miniOutflowTheta)) < 0.22) || miniShelfRows.some(tr => Math.abs(t - tr) < 0.045)
    };
    const miniVineGroup = new THREE.Group();
    const miniLeafTransforms = [];
    floatVineCurves.forEach((curve, ci) => {
      /* 浮石上垂下来的藤的叶：贴着茎（原先散在茎的两旁 0.18 以内），记下在茎上的位置、这根茎的摆幅和相位——风里跟着茎走 */
      for (let l = 0; l < 12; l++) {
        const u = 0.08 + l * 0.078;
        const p = curve.getPoint(u);
        miniLeafTransforms.push({
          x: p.x + (rand() - 0.5) * 0.08,
          y: p.y + (rand() - 0.5) * 0.05,
          z: p.z + (rand() - 0.5) * 0.08,
          s: (0.11 + rand() * 0.06) * (1.05 - 0.35 * u),
          rx: rand() * 3, ry: rand() * 3, rz: rand() * 3,
          sw: u, amp: MINI_VINE_SWING, ph: floatVinePhase[ci]
        });
      }
    });
    /* 浮石上再挂两根短藤（2026-12-03）：原来每块只有一根头发丝细的，主岛的浮石是一大把绿藤 */
    const floatVineRnd = mulberry32(20261207);
    floatDefs.forEach((fd) => {
      for (let sv = 0; sv < 2; sv++) {
        const a = floatVineRnd() * Math.PI * 2, d0 = fd.s * (0.3 + floatVineRnd() * 0.35);
        const pts = [
          new THREE.Vector3(fd.x + Math.cos(a) * d0 * 0.35, fd.y - fd.s * 0.3, fd.z + Math.sin(a) * d0 * 0.35),
          new THREE.Vector3(fd.x + Math.cos(a) * d0, fd.y - fd.s * (0.75 + floatVineRnd() * 0.3), fd.z + Math.sin(a) * d0),
          new THREE.Vector3(fd.x + Math.cos(a) * d0 * 1.25, fd.y - fd.s * (1.35 + floatVineRnd() * 0.45), fd.z + Math.sin(a) * d0 * 1.25)
        ];
        const mat = sv ? vineMatDark : vineMat;
        const curve = new THREE.CatmullRomCurve3(pts);
        const ph = tubePhase((tubeQueue.get(mat) || []).length);
        queueTube(new THREE.TubeGeometry(curve, 8, 0.03, 5, false), mat, miniVineGroup, true, MINI_VINE_SWING);
        for (let l = 0; l < 6; l++) {
          const u = 0.16 + l * 0.14, p = curve.getPoint(u);
          miniLeafTransforms.push({
            x: p.x + (floatVineRnd() - 0.5) * 0.07, y: p.y + (floatVineRnd() - 0.5) * 0.05, z: p.z + (floatVineRnd() - 0.5) * 0.07,
            s: (0.12 + floatVineRnd() * 0.05) * (1.05 - 0.35 * u),
            rx: floatVineRnd() * 3, ry: floatVineRnd() * 3, rz: floatVineRnd() * 3,
            sw: u, amp: MINI_VINE_SWING, ph
          });
        }
      }
    });
    const miniVineThetas = [0.25, 0.8, 1.35, 1.9, 2.5, 3.1, 3.7, 4.3, 4.9, 5.5, 6.0];
    const miniVinePush = vinePusher(miniEnv);
    const miniWallTmp = new THREE.Vector3();
    /* 给一个下落高度，反解 miniCliffPoint 的 t：y(t) = rimY − (0.22t + 0.78t^1.8)·MINI_DEPTH（牛顿法，6 步足够） */
    function miniCliffTOfDrop(drop) {
      let t = clamp(drop / MINI_DEPTH, 0.001, 0.999);
      for (let it = 0; it < 6; it++) {
        const y = (0.22 * t + 0.78 * Math.pow(t, 1.8)) * MINI_DEPTH;
        const dy = (0.22 + 1.404 * Math.pow(Math.max(t, 1e-4), 0.8)) * MINI_DEPTH;
        t = clamp(t - (y - drop) / dy, 0.001, 0.999);
      }
      return t;
    }
    miniVineThetas.forEach((theta) => {
      const R = miniRim(theta) * 0.995;
      const sx = Math.cos(theta) * R;
      const sz = Math.sin(theta) * R;
      const y0 = miniTerrainHeight(sx, sz);
      const outX = Math.cos(theta), outZ = Math.sin(theta);
      const tanX = -Math.sin(theta), tanZ = Math.cos(theta);
      const strands = 3 + Math.floor(rand() * 2);
      for (let s = 0; s < strands; s++) {
        const len = 3.5 + rand() * 4.0;
        const drift = 0.2 + rand() * 0.7;
        const side = (rand() - 0.5) * 0.5;
        const phase = rand() * 6.28;
        const pts = [];
        for (let k = 0; k <= 6; k++) {
          const u = k / 6;
          const sway = Math.sin(u * 3.2 + phase) * 0.24 * u;
          pts.push(new THREE.Vector3(
            sx + outX * (0.08 + drift * Math.sin(u * 1.2)) + tanX * (side * u + sway),
            y0 - 0.06 - len * Math.pow(u, 1.05),
            sz + outZ * (0.08 + drift * Math.sin(u * 1.2)) + tanZ * (side * u + sway)
          ));
        }
        /* 采样点往外推到石头、岩层檐、根的最外缘之外（2026-11-30，同主岛）：原先贴着岛沿垂直往下垂，而岛沿下面那一段壁面外翻
           （rf 在 t 0.2 处多出 0.055，约 0.4 个单位），藤的上半截在石头里；新根长上来以后又会从根里穿过。顶上那一点不动 */
        const fine = [], c0 = new THREE.CatmullRomCurve3(pts);
        for (let k = 0; k <= 24; k++) {
          const u = k / 24, q = c0.getPoint(u);
          /* 贴壁（2026-12-03）：原先藤贴着岛沿垂直下垂，而锥面往下收，藤身离壁 0.5–3 个单位——
             茎又细得看不见，叶子就成了悬空的小绿点。现在每一层按自己的下落高度求壁面半径，
             把点放在壁外 0.10–0.20（阔叶探出来一点），叶子才贴着石头长 */
          const drop = Math.max(0, y0 - q.y);
          const tw = miniCliffTOfDrop(drop);
          miniCliffPoint(theta, tw, miniWallTmp, true);
          const rWall = Math.hypot(miniWallTmp.x, miniWallTmp.z);
          const rNow = Math.hypot(q.x, q.z) || 1;
          const rWant = rWall + 0.10 + drift * 0.30 * u;
          q.x *= rWant / rNow; q.z *= rWant / rNow;
          miniVinePush(q, 0.05, theta, k);
          fine.push(q);
        }
        const curve = new THREE.CatmullRomCurve3(fine);
        /* 茎（2026-11-30）：圆周 3 段改成 6 段；2026-12-03 加粗一倍（直径 0.09–0.13 个岛单位）：
           原先半径 0.02–0.036，默认机位下不到一个像素，整条藤像不存在 */
        const r0 = 0.045 + rand() * 0.02;
        const mat = rand() > 0.5 ? vineMat : vineMatDark;
        const ph = tubePhase((tubeQueue.get(mat) || []).length);   /* 这根茎在合并网格里的相位：叶子要用同一个数，才和茎同相 */
        queueTube(new THREE.TubeGeometry(curve, 16, r0, 6, false), mat, miniVineGroup, true, MINI_VINE_SWING);
        /* 叶（2026-11-30 重做）：贴着茎一小簇一小簇（6 簇 × 3 片），越靠梢越小；记下在茎上的位置、这根茎的摆幅和相位——风里跟着茎走。
           原先是 18 片散在茎的两旁 0.36 以内（茎才 0.04–0.07 粗），各摆各的：像茎旁边飘着一把叶子。
           每片照旧取 7 个随机数（位置 3、大小 1、朝向 3），簇的位置按序号定 */
        for (let l = 0; l < 18; l++) {
          const u = clamp(0.1 + Math.floor(l / 3) * 0.165 + (((l * 0.618) % 1) - 0.5) * 0.06, 0, 1);
          const p = curve.getPoint(u);
          miniLeafTransforms.push({
            x: p.x + (rand() - 0.5) * 0.12,
            y: p.y + (rand() - 0.5) * 0.05,
            z: p.z + (rand() - 0.5) * 0.12,
            s: (0.16 + rand() * 0.09) * (1.05 - 0.35 * u),
            rx: rand() * 3, ry: rand() * 3, rz: rand() * 3,
            sw: u, amp: MINI_VINE_SWING, ph
          });
        }
      }
    });
    miniIsland.add(miniVineGroup);

    /* ---------- 小岛的老根（2026-11-30，用户：把这个小岛的这些元素也都做调整）----------
       和主岛同一套做法（roots-model 的级联粗细、按渲染出来的石面摆、轴线抹平、两头收尖、根头埋在土唇底下），按岛的大小缩（半径 7.0 对 21.5）。
       原先是最早那一版手写规则：6 根深褐色的细线沿壁盘下来、梢上带卷钩，4 根挂根，底下 6 根笔直的线垂下去，中间一个疙瘩——
       像挂在岛底的一只笼子；主岛的根改成浅色以后又把它压暗了事。
       原先这一段和后面给叶上色一共从建造器的随机序列里取 396 个数（根上的叶 96、挂根上的叶 64、底根上的叶 120、叶上色 58 片 × 2）：
       照旧取掉只是不用，后面散布的位置才不变 */
    for (let i = 0; i < 396; i++) rand();
    /* 和主岛的根同一套树皮色（顶点色里带着深浅），不再乘 0.56 压暗 */
    const miniRootMaterial = rootMaterial.clone();
    miniTubesCache.length = 0;
    const miniRootLeaves = [];
    buildRootTubes(miniEnv, {
      group: miniIsland, material: miniRootMaterial, leaves: miniRootLeaves, moss: true, tubes: miniTubesCache,
      rnd: mulberry32(20261209), scale: MINI_SCALE, rootletsFromTips: true, curvedRootlets: true,
      /* 根须会不会撞上 */
      rootletHits: (th, t) => {
        const shape = cliffShape(miniEnv);
        for (let tt = t - 0.02; tt < t + 0.026; tt += 0.01) if (shape.lip(th, tt) > 0.05) return true;   /* 紧挨着起点有岩层棱：刚探出去 0.15，越过 0.06–0.2 的檐没把握 */
        /* 下面的岩台（同主岛的量法）：小岛往下收得快，垂下去的根须离壁面越来越远；岩台探出 0.6（2026-11-30 加厚），起点比岩台那一圈宽不出 0.34 以内才撞得上 */
        const P = new THREE.Vector3(), w = (tt) => { miniCliffPoint(th, tt, P, true); return Math.hypot(P.x, P.z); };
        const R0 = w(t);
        for (let ri = 0; ri < miniShelfRows.length; ri++) {
          const tr = miniShelfRows[ri];
          if (tr > t - 0.01 && tr < t + 0.3 && R0 - w(tr) + 0.5 * MINI_SCALE < 0.62 + 0.6 * MINI_SCALE) return true;
        }
        return false;
      }
    });

    if (miniLeafTransforms.length > 0) {
      /* 卫星岛的藤叶要自己的几何：逐实例的相位 aPh 是按实例数建的，不能和主岛共用一个。
         在茎上的叶带着自己那根茎的相位、位置和摆幅（aSw / aAmp，island-fx.js 的 addHangLeafSway）——原先全是 0：茎在摆，叶不动 */
      const miniLeafGeo = leafGeo.clone();
      miniLeafGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(
        new Float32Array(miniLeafTransforms.map((l, i) => l.ph != null ? l.ph : l.x * 0.21 + l.z * 0.17 + i * 2.39996)), 1));
      miniLeafGeo.setAttribute('aSw', new THREE.InstancedBufferAttribute(new Float32Array(miniLeafTransforms.map(l => l.sw || 0)), 1));
      miniLeafGeo.setAttribute('aAmp', new THREE.InstancedBufferAttribute(new Float32Array(miniLeafTransforms.map(l => l.amp || 0)), 1));
      const miniLeaves = new THREE.InstancedMesh(miniLeafGeo, leafMat, miniLeafTransforms.length);
      miniLeafTransforms.forEach((l, i) => {
        dummy.position.set(l.x, l.y, l.z);
        dummy.rotation.set(l.rx, l.ry, l.rz);
        dummy.scale.set(l.s * 0.8, l.s * 0.6, l.s);
        dummy.updateMatrix();
        miniLeaves.setMatrixAt(i, dummy.matrix);
        const c = new THREE.Color(leafPalette[Math.floor(rand() * leafPalette.length)]).convertSRGBToLinear();
        c.multiplyScalar(0.85 + rand() * 0.3);
        miniLeaves.setColorAt(i, c);
      });
      if (miniLeaves.instanceColor) miniLeaves.instanceColor.needsUpdate = true;
      miniIsland.add(miniLeaves);
    }
    if (miniRootLeaves.length > 0) {
      /* 根上的叶（2026-11-30）：和主岛根上的叶同一种簇、同一套配色；自己的实例网格（aPh 按实例数建） */
      const g = leafGeo.clone();
      g.setAttribute('aPh', new THREE.InstancedBufferAttribute(new Float32Array(miniRootLeaves.map((l, i) => l.x * 0.21 + l.z * 0.17 + i * 2.39996)), 1));
      g.setAttribute('aSw', new THREE.InstancedBufferAttribute(new Float32Array(miniRootLeaves.length), 1));
      g.setAttribute('aAmp', new THREE.InstancedBufferAttribute(new Float32Array(miniRootLeaves.length), 1));
      const mesh = new THREE.InstancedMesh(g, leafMat, miniRootLeaves.length), palette = PAL.vine.leaves, rv = mulberry32(20261211), col = new THREE.Color();
      miniRootLeaves.forEach((l, i) => {
        dummy.position.set(l.x, l.y, l.z);
        dummy.rotation.set(l.rx, l.ry, l.rz);
        dummy.scale.set(l.s * 0.8, l.s * 0.6, l.s);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        col.setHex(palette[Math.floor(l.k * palette.length) % palette.length]).convertSRGBToLinear().multiplyScalar(0.85 + rv() * 0.3);
        mesh.setColorAt(i, col);
      });
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      miniIsland.add(mesh);
    }



    // ---------- Clouds ----------
    function makeCloudTexture(variant = 0) {
      const size = 512;
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const ctx = c.getContext('2d');
      const cx = size / 2;
      const cy = size / 2;
      /* 画出来的云（2026-11-25 厚涂）：轮廓是一块块硬边的平涂圆瓣，受光面 / 中间面 / 背光面三段平涂，里面拖几道鬃毛纹。
         共享序列 rand() 的调用次数和顺序一格不动（瓣数 × 3 + 16 × 4），否则后面的云都会挪位；鬃毛纹用自己的种子。 */
      let bs = 20261125 + variant * 7919;
      const br = () => {
        bs = (bs * 1664525 + 1013904223) >>> 0;
        return bs / 4294967296;
      };
      const halo = ctx.createRadialGradient(cx, cy, size * 0.1, cx, cy, size * 0.48);
      halo.addColorStop(0, 'rgba(255,255,255,0.20)');
      halo.addColorStop(0.55, 'rgba(255,255,255,0.09)');
      halo.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = halo;
      ctx.beginPath();
      ctx.arc(cx, cy, size * 0.48, 0, Math.PI * 2);
      ctx.fill();
      const lobes = variant === 0 ? 27 : variant === 1 ? 36 : 22;
      for (let i = 0; i < lobes; i++) {
        const a = rand() * Math.PI * 2;
        const rr = Math.pow(rand(), 0.6);
        const x = cx + Math.cos(a) * rr * size * 0.28;
        const y = cy + Math.sin(a) * rr * size * 0.12;
        const rad = size * (0.09 + rand() * (variant === 2 ? 0.13 : 0.09));
        const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
        const soft = variant === 0 ? 0.62 : variant === 1 ? 0.58 : 0.66;
        g.addColorStop(0, 'rgba(255,255,255,1)');
        g.addColorStop(soft, 'rgba(255,255,255,0.90)');
        g.addColorStop(0.9, 'rgba(255,255,255,0.52)');
        g.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, rad, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.globalCompositeOperation = 'source-atop';
      /* 云身明暗：从受光面到云底一段连续的淡灰，不再切三段硬边，远看才像一团雾 */
      const shade = ctx.createLinearGradient(0, size * 0.24, 0, size);
      shade.addColorStop(0, 'rgba(112,120,128,0)');
      shade.addColorStop(0.42, 'rgba(112,120,128,0.06)');
      shade.addColorStop(0.66, 'rgba(108,116,126,0.20)');
      shade.addColorStop(0.88, 'rgba(98,108,120,0.32)');
      shade.addColorStop(1, 'rgba(88,98,112,0.38)');
      ctx.fillStyle = shade;
      ctx.fillRect(0, 0, size, size);
      for (let i = 0; i < 16; i++) {
        const a = rand() * Math.PI * 2;
        const rr = Math.pow(rand(), 0.7);
        const x = cx + Math.cos(a) * rr * size * 0.27;
        const y = cy + size * 0.1 + Math.sin(a) * rr * size * 0.11;
        const rad = size * (0.06 + rand() * 0.1);
        const g = ctx.createRadialGradient(x, y, 0, x, y, rad);
        const dark = rand() > 0.5;
        g.addColorStop(0, dark ? 'rgba(100,110,122,0.10)' : 'rgba(255,255,252,0.14)');
        g.addColorStop(0.72, dark ? 'rgba(100,110,122,0.10)' : 'rgba(255,255,252,0.14)');
        g.addColorStop(1, dark ? 'rgba(100,110,122,0)' : 'rgba(255,255,252,0)');
        ctx.fillStyle = g;
        ctx.beginPath();
        ctx.arc(x, y, rad, 0, Math.PI * 2);
        ctx.fill();
      }
      /* 鬃毛纹：一道道顺着云面拖过去的短笔，亮暗交替 */
      ctx.lineCap = 'round';
      for (let i = 0; i < 46; i++) {
        const x = cx + (br() - 0.5) * size * 0.6;
        const y = cy + (br() - 0.5) * size * 0.2;
        const len = size * (0.06 + br() * 0.14);
        const bow = (br() - 0.5) * size * 0.05;
        const lit = br() > 0.45;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.quadraticCurveTo(x + len * 0.5, y + bow, x + len, y + (br() - 0.5) * size * 0.02);
        ctx.strokeStyle = lit ? 'rgba(255,255,252,0.16)' : 'rgba(90,100,112,0.13)';
        ctx.lineWidth = size * (0.006 + br() * 0.01);
        ctx.stroke();
      }
      const highlight = ctx.createRadialGradient(size * 0.36, size * 0.34, 0, size * 0.36, size * 0.34, size * 0.3);
      highlight.addColorStop(0, 'rgba(255,250,238,0.18)');
      highlight.addColorStop(1, 'rgba(255,250,238,0)');
      ctx.fillStyle = highlight;
      ctx.fillRect(0, 0, size, size);
      ctx.globalCompositeOperation = 'source-over';
      const tex = new THREE.CanvasTexture(c);
      tex.encoding = THREE.sRGBEncoding;
      tex.anisotropy = maxAniso;
      return tex;
    }
    const cloudTextures = includeClouds ? [makeCloudTexture(0), makeCloudTexture(1), makeCloudTexture(2)] : [];
    const clouds = [];
    const miniCloudClear = (x, z) => Math.hypot(x - 27.5, z - 16.0) < 11.5;
    /* far = 远景云（远处云堤、地平线升起的云、左右中高度的云团、岛后的高云）。
       includeFarClouds = false 时它们不建——背景换成油画之后，这几组的作用（衬出远近、挡住天穹的下沿）由画来担（2026-11-25）。
       随机数照旧取三回、只是不建精灵：后面几组云拿到的随机数不变，位置一格不动。 */
    function addCloud(x, y, z, size, opacity, color, textureIndex, far) {
      if (!includeClouds) return;
      const phase = rand() * 10, speed = 0.5 + rand() * 1.2, vx = 0.08 + rand() * 0.08;
      if (far && !includeFarClouds) return;
      const material = new THREE.SpriteMaterial({
        map: cloudTextures[textureIndex % cloudTextures.length],
        color,
        transparent: true,
        opacity,
        depthWrite: false,
        fog: true
      });
      material.userData.noTint = true;
      const sprite = new THREE.Sprite(material);
      sprite.position.set(x, y, z);
      sprite.scale.set(size, size * 0.55, 1);
      sprite.userData.size = size;
      sprite.userData.baseX = x;
      sprite.userData.baseY = y;
      sprite.userData.phase = phase;
      sprite.userData.speed = speed;
      sprite.userData.vx = vx;
      sprite.userData.y0 = y;
      sprite.userData.ph = sprite.userData.phase;
      sprite.userData.bob = 0.35;
      scene.add(sprite);
      clouds.push(sprite);
    }

    // Cloud sea below the island.
    for (let i = 0; i < 58; i++) {
      const theta = rand() * Math.PI * 2;
      const dist = 28 + rand() * 42;
      const x = Math.cos(theta) * dist;
      const z = Math.sin(theta) * dist * 0.85 + 6;
      if (miniCloudClear(x, z)) continue;
      const y = -23 + rand() * 11;
      const size = 20 + rand() * 18;
      const tint = rand();
      addCloud(x, y, z, size, 0.8 + rand() * 0.2,
        tint > 0.55 ? 0xfff3e2 : 0xe8f1f9, Math.floor(rand() * 3));
    }
    // Cloud tops hugging the underside.
    for (let i = 0; i < 12; i++) {
      const theta = rand() * Math.PI * 2;
      const dist = 18 + rand() * 10;
      const x = Math.cos(theta) * dist;
      const z = Math.sin(theta) * dist;
      const y = -23 + rand() * 8;
      addCloud(x, y, z, 14 + rand() * 12, 0.72 + rand() * 0.22,
        rand() > 0.5 ? 0xfff4e6 : 0xe9f2fa, Math.floor(rand() * 3));
    }
    // Foreground cloud tops framing the lower edge.
    for (let i = 0; i < 20; i++) {
      const x = (rand() - 0.5) * 110;
      const z = 34 + rand() * 44;
      if (miniCloudClear(x, z)) continue;
      const y = -25 + rand() * 10;
      const size = 20 + rand() * 16;
      addCloud(x, y, z, size, 0.78 + rand() * 0.2,
        rand() > 0.5 ? 0xfff4e6 : 0xe9f2fa, Math.floor(rand() * 3));
    }
    // Mist hugging the lower cliffs.
    for (let i = 0; i < 10; i++) {
      const theta = rand() * Math.PI * 2;
      const dist = 23 + rand() * 9;
      const x = Math.cos(theta) * dist;
      const z = Math.sin(theta) * dist;
      if (miniCloudClear(x, z)) continue;
      const y = -12 + rand() * 7;
      addCloud(x, y, z, 11 + rand() * 14, 0.5 + rand() * 0.3, 0xf4f9fd, Math.floor(rand() * 3));
    }
    // Distant cloud bank.
    for (let i = 0; i < 22; i++) {
      const x = (rand() - 0.5) * 170;
      const z = -52 - rand() * 44;
      const y = -12 + rand() * 14;
      const size = 26 + rand() * 22;
      addCloud(x, y, z, size, 0.68 + rand() * 0.28,
        rand() > 0.5 ? 0xfff1df : 0xe6eff8, Math.floor(rand() * 3), true);
    }
    // Clouds rising behind the island on the horizon.
    for (let i = 0; i < 10; i++) {
      const x = (rand() - 0.5) * 120;
      const z = -34 - rand() * 24;
      const y = -4 + rand() * 13;
      const size = 30 + rand() * 26;
      addCloud(x, y, z, size, 0.6 + rand() * 0.3,
        rand() > 0.4 ? 0xfff3e4 : 0xe7f0f8, Math.floor(rand() * 3), true);
    }
    // Mid-height cloud puffs on the far left and right.
    for (let i = 0; i < 9; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      addCloud(
        side * (20 + rand() * 46),
        1 + rand() * 14,
        -28 - rand() * 28,
        24 + rand() * 22, 0.6 + rand() * 0.26,
        rand() > 0.5 ? 0xfff4e8 : 0xe9f1f9, Math.floor(rand() * 3), true
      );
    }
    // Big cloud tops in the lower corners.
    for (let i = 0; i < 12; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      const x = side * (25 + rand() * 36);
      const y = -21 + rand() * 11;
      const z = 4 + rand() * 34;
      if (miniCloudClear(x, z)) continue;
      addCloud(x, y, z, 26 + rand() * 24, 0.72 + rand() * 0.24,
        rand() > 0.5 ? 0xfff5e8 : 0xe8f2fa, Math.floor(rand() * 3));
    }
    // Tall clouds behind the island.
    for (let i = 0; i < 9; i++) {
      const side = i % 2 === 0 ? 1 : -1;
      addCloud(
        side * (20 + rand() * 30),
        5 + rand() * 15,
        -32 - rand() * 20,
        28 + rand() * 18, 0.8 + rand() * 0.16,
        rand() > 0.5 ? 0xfff3e5 : 0xe7f0f9, Math.floor(rand() * 3), true
      );
    }
    // Mist around the foot of the waterfall.
    for (let i = 0; i < 5; i++) {
      addCloud(
        endRim.x + outward.x * (1 + rand() * 9) + (rand() - 0.5) * 8,
        -27 + rand() * 12,
        endRim.z + outward.z * (1 + rand() * 9) + (rand() - 0.5) * 8,
        13 + rand() * 13, 0.42 + rand() * 0.22, 0xe6f1f8, Math.floor(rand() * 3)
      );
    }
    // Light spray near the fall.
    for (let i = 0; i < 4; i++) {
      addCloud(
        endRim.x + outward.x * (1 + rand() * 6) + (rand() - 0.5) * 6,
        -21 + rand() * 8,
        endRim.z + outward.z * (1 + rand() * 6) + (rand() - 0.5) * 6,
        8 + rand() * 8, 0.35 + rand() * 0.2, 0xeaf4fb, Math.floor(rand() * 3)
      );
    }
    // Cool backdrop clouds for the fall.
    for (let i = 0; i < 4; i++) {
      addCloud(
        13 + rand() * 23,
        -18 + rand() * 11,
        -8 - rand() * 20,
        26 + rand() * 16, 0.84 + rand() * 0.12, 0xc6d8e6, Math.floor(rand() * 3)
      );
    }
    // A dense ring of cloud tops around the underside.
    for (let i = 0; i < 10; i++) {
      const theta = rand() * Math.PI * 2;
      const dist = 22 + rand() * 9;
      const x = Math.cos(theta) * dist;
      const z = Math.sin(theta) * dist;
      if (miniCloudClear(x, z)) continue;
      const y = -19 + rand() * 8;
      addCloud(x, y, z, 17 + rand() * 15, 0.7 + rand() * 0.24,
        rand() > 0.5 ? 0xfff4e5 : 0xe9f2fa, Math.floor(rand() * 3));
    }
    // A cool bank behind the waterfall so the fall reads clearly.
    for (let i = 0; i < 6; i++) {
      addCloud(
        30 + rand() * 24,
        -16 + rand() * 12,
        -16 + rand() * 20,
        24 + rand() * 18, 0.7 + rand() * 0.24, 0xd3e1ec, Math.floor(rand() * 3)
      );
    }
    // Spray at the foot of the fall.
    for (let i = 0; i < 6; i++) {
      addCloud(
        endRim.x + outward.x * (3 + rand() * 8) + (rand() - 0.5) * 10,
        -10 - rand() * 12,
        endRim.z + outward.z * (3 + rand() * 8) + (rand() - 0.5) * 10,
        12 + rand() * 12, 0.4 + rand() * 0.28, 0xe9f3fa, Math.floor(rand() * 3)
      );
    }

    // Clouds around the small satellite island.
    for (let i = 0; i < 5; i++) {
      addCloud(
        27.5 + (rand() - 0.5) * 12,
        -27 + rand() * 6,
        10 + rand() * 6,
        8 + rand() * 6,
        0.25 + rand() * 0.15,
        rand() > 0.5 ? 0xf4f9fd : 0xfff5e8,
        Math.floor(rand() * 3)
      );
    }
    /* 小岛跌水脚下的云（2026-11-30）：水帘加长到 19.6 以后脚在 y ≈ −26，这一团云接住它。
       上面那 5 朵在小岛和主岛之间（z 10–16），跌水口在 z 21.5，原先脚底下是空的。
       加在云的最后一组：addCloud 自己取 3 个随机数，接在末尾，前面的云位置一格不动 */
    for (let i = 0; i < 5; i++) {
      addCloud(
        fallEnd.x + fallOutX * 2.4 + (rand() - 0.5) * 6,
        -27.5 + rand() * 4.5,
        fallEnd.z + fallOutZ * 2.4 + (rand() - 0.5) * 6,
        7 + rand() * 5,
        0.4 + rand() * 0.25,
        rand() > 0.5 ? 0xf4f9fd : 0xfff5e8,
        Math.floor(rand() * 3)
      );
    }

    /* ---------- 云影（2026-11-25）---------- */
    /* 岛面、草、石头、苔藓、花上缓缓移过的大块明暗。贴片的影子投不到地面（r128 的阴影通道不收 Sprite），
       所以云影在着色器里算；接在各材质已有的补丁后面，不覆盖原先的。 */
    const cloudShadow = makeCloudShadow();
    cloudShadow.patch(terrainMaterial);
    cloudShadow.patch(grassCardMaterial);
    cloudShadow.patch(boulderMat);
    cloudShadow.patch(mossMat);
    cloudShadow.patch(flowerMat);
    syncMiniGrass();
    /* ---------- 风：藤叶（2026-11-25；2026-11-29 改成跟着茎走）---------- */
    /* 藤上的叶按它在茎上的位置、用和茎同一段位移跟着荡（island-fx.js 的 addHangLeafSway）；根上的叶只剩自己那点轻抖。
       花、灌木、芦苇的风摆归 island-body.js。 */
    addHangLeafSway(leafMat, swayTime);
    /* ---------- 岛体补完：岩层、岩台、石钟、晶簇、草皮土沿、山岩碎石、圆石、花、灌木、芦苇、蘑菇、树坑土面 ---------- */
    /* 放在云影和风摆补丁之后：它新加的石头、芦苇用的是同一份材质，补丁自动带上。 */
    const bodyParts = buildIslandBody({
      THREE, mainGroup, seed: 5309, cliffPoint, rimRadius, heightAt, slopeAt, riverDist, riverSamples, riverWidths, waterHeights,
      riverEndTheta, fbm, noise2, rockTexture, grassTexture, barkTexture, soilTexture, boulderGeo, boulderMat, mossGeo, mossMat,
      contactShadowTexture, boulders, flowers, grassCardGeometry, grassCardMaterial, slots: flattenLocal, swayTime,
      trunkAxis                                           /* 粗根的轴线：岩台、石钟让开它（2026-11-30） */
    });

    // ---------- 藤蔓 / 根须合并上屏 + 岛上的小生命（2026-11-25）----------
    /* 收集到的管子按材质各合成一个网格，直接挂在缩放后的根节点上（坐标已带上所在分组的位移）。
       悬挂的藤加风摆；根须是硬的，只合并。 */
    tubeQueue.forEach((list, material) => {
      const mesh = new THREE.Mesh(mergeTubes(list), material);
      mesh.castShadow = !list[0].sway && !material.noCastShadow;   /* 根不投影（noCastShadow）：它在岛底的影子里，投影只是白画一遍 */
      mesh.receiveShadow = true;
      root.add(mesh);
      /* 摆的藤：带摆幅的用钟摆式的（越靠梢摆得越大、有滞后），没带的（旧写法）照旧整段平移 */
      if (list[0].sway) { if (list[0].amp != null) addHangSway(material, swayTime); else addTubeSway(material, swayTime, 0.06); }
    });
    /* 鸟、蝴蝶、萤火虫、飘叶、流星都在 island-life.js：自己的随机数种子，不碰上面的随机序列。
       蝴蝶围着花丛飞（花的位置从实例矩阵里读回来），飘叶只从有任务的树冠里落。 */
    const flowerSpots = [];
    for (let i = 0; i < flowerIndex; i++) {
      flowers.getMatrixAt(i, dummy.matrix);
      flowerSpots.push({ x: dummy.matrix.elements[12], y: dummy.matrix.elements[13], z: dummy.matrix.elements[14] });
    }
    const pads = [];
    for (let i = 0; i < flattenLocal.length; i++) {
      const p = flattenLocal[i];
      if (p.occupied) pads.push({ x: p.x, z: p.z, h: heightAt(p.x, p.z) });
    }
    const life = buildIslandLife({
      THREE, root, SCALE, seed: 9137, includeBirds, heightAt, rimRadius, flowerSpots, pads
    });
    /* 水：流动的水花、泉眼、瀑布落云海的水雾、水面映天光（island-water.js） */
    const water = buildIslandWater({
      THREE, root, mainGroup, SCALE, seed: 4211, foam, riverSamples, riverHeights: waterHeights, riverTangents,
      riverMaterial, mistSprites, endRim, fallTopY, fallHeight, outward, boulderGeo, boulderMat, softTexture,
      sky: opts.skyUniforms || null, envTint: () => _envTint
    });

    function makeRadialTexture(size, inner, outer) {
      const c = document.createElement('canvas');
      c.width = size;
      c.height = size;
      const ctx = c.getContext('2d');
      const g = ctx.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
      g.addColorStop(0, inner);
      g.addColorStop(0.45, inner.replace(/[\d.]+\)$/, '0.35)'));
      g.addColorStop(1, outer);
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
      const tex = new THREE.CanvasTexture(c);
      tex.encoding = THREE.sRGBEncoding;
      return tex;
    }
    function step(elapsed) {
      for (let i = 0; i < waterfallUniforms.length; i++) {
        waterfallUniforms[i].uTime.value = elapsed;
      }
      /* 河水要往下游流：主岛溪流的 uv.y 从源头（0）到跌水口（1），贴图偏移往负方向走，
         纹路才会顺流而下。原先往正方向走——水纹在往源头爬。速度提到约 2.5 倍。（2026-11-25） */
      waterNormalTexture.offset.x = (elapsed * 0.045) % 1;
      waterNormalTexture.offset.y = -(elapsed * 0.25) % 1;
      /* 卫星岛小溪（2026-12-01）：uv.y 从源头（0）到跌水口（1），偏移往负方向走才是顺流——原先往正方向，水纹在往源头上爬 */
      pondNormalTexture.offset.x = (elapsed * 0.022) % 1;
      pondNormalTexture.offset.y = -(elapsed * 0.3) % 1;             /* 小溪的水纹流得比池子快 */
      miniRapidFoamTex.offset.y = -(elapsed * 0.9) % 1;
      waterFoamTexture.offset.y = -(elapsed * 0.16) % 1;
      waterFoamTexture.offset.x = (elapsed * 0.03) % 1;
      miniStreamFoamTex.offset.y = -(elapsed * 0.35) % 1;
      miniStreamFoamTex.offset.x = (elapsed * 0.03) % 1;
      grassWind.value = elapsed;
      swayTime.value = elapsed;
      cloudShadow.uniforms.uCloudTime.value = elapsed;   /* 云影：噪声按时间平移 */
      life.step(elapsed);
      bodyParts.step(elapsed);           /* 晶簇的光晕 */
      water.step(elapsed);               /* 瀑布脚的雾贴片也归它管：在入云点上下翻涌 */
      for (let i = 0; i < miniSpringBubbles.length; i++) {
        const b = miniSpringBubbles[i];
        const t = elapsed * 1.6 + b.userData.phase;
        b.material.opacity = 0.14 + 0.16 * (0.5 + 0.5 * Math.sin(t));
        const s = b.userData.baseScale * (0.85 + 0.2 * Math.sin(t * 1.3));
        b.scale.set(s, s * 0.7, 1);
        b.position.y = b.userData.baseY + 0.02 * Math.sin(t * 0.8);
      }
      for (let i = 0; i < miniSpringRipples.length; i++) {
        const r = miniSpringRipples[i];
        const cycle = (elapsed * 0.32 + r.userData.phase) % 1;
        const sc = 0.6 + cycle * 2.8;
        r.scale.set(sc, sc, 1);
        r.material.opacity = 0.22 * (1 - cycle);
      }
    }

    const localHeightAt = heightAt;
    const heightAtWorld = function (x, z) {
      const h = localHeightAt(x / SCALE, z / SCALE);
      return h == null ? null : h * SCALE;
    };
    const localHeightAtScaled = function (x, z) {
      const h = localHeightAt(x, z);
      return h == null ? null : h * SCALE;
    };

    const miniCenterY = (miniIsland.position.y + miniTerrainHeight(0, 0)) * SCALE;
    /* 源头潭：潭心 + 连着围潭的石头和上游那一小段河岸带（约 0.43），落果别落在水里 */
    const miniPoolC = miniStream.at(miniStream.pool.u);
    const miniInfo = includeMini ? {
      group: miniIsland,
      heightAt: miniTerrainHeight,
      /* 屏幕上的地面高度（岛单位，2026-12-06）：按建好的网格插值——心形田里是田面，田外是地形网格。
         放在地上的东西（落果、落叶堆）该用它：原先 today.js 只问 heightAt（按公式算的地形），落果沉在田面底下 1 个多单位，
         地上的光环整个藏在田里 */
      meshHeightAt: miniMeshHeight,
      scale: SCALE,
      position: miniIsland.position.clone(),
      center: new THREE.Vector3(miniIsland.position.x * SCALE, miniCenterY, miniIsland.position.z * SCALE),
      radius: 7.0 * SCALE,
      ringRadius: miniRingRadius * SCALE,
      lawnRadius: (miniRingRadius - 0.03 - 0.475 * 1.03) * SCALE,   /* 石圈内壁离岛心多远（世界单位）：中线 4.7 ± 0.03，石块深 0.95 × 缩放最多 1.03 */
      pool: { x: miniPoolC.x, z: miniPoolC.z, r: miniPoolC.hw + 0.43 },
      flowers: miniFlowerSpots.map(f => ({ x: f.x, z: f.z })),      /* 石圈里和石圈边的花：落果让开它们 */
      outflowTheta: miniOutflowTheta,
      lawnTree: { x: -5.4, z: 0.0 }
    } : null;

    const body = {
      inner: root,
      scale: SCALE,
      R0,
      heightAt: heightAtWorld,
      localHeightAt,
      localHeightAtScaled,
      mini: miniInfo,
      front: frontInfo,
      mainGroup,
      clouds,
      birds: life.birds,
      step,
      dispose
    };

    function dispose() {
      const idx = ACTIVE_BODIES.indexOf(body);
      if (idx >= 0) ACTIVE_BODIES.splice(idx, 1);
      if (root.parent) root.parent.remove(root);
      life.dispose();                    /* 流星挂在场景里而不在岛上，得单独摘 */
      const mats = new Set(), texs = new Set();
      root.traverse(function (o) {
        if (o.geometry) o.geometry.dispose();
        const list = Array.isArray(o.material) ? o.material : (o.material ? [o.material] : []);
        list.forEach(function (m) {
          if (mats.has(m)) return;
          mats.add(m);
          ['map', 'normalMap', 'bumpMap', 'roughnessMap', 'metalnessMap', 'emissiveMap', 'alphaMap', 'envMap', 'clearcoatNormalMap'].forEach(function (k) {
            const t = m[k];
            if (t && t.isTexture && !texs.has(t)) { texs.add(t); t.dispose(); }
          });
          m.dispose();
        });
      });
      root.clear();
    }

    root.traverse(function (o) {
      if (!o.material) return;
      const list = Array.isArray(o.material) ? o.material : [o.material];
      list.forEach(function (m) {
        if (m.color && !m.userData._linear) {
          m.color.convertSRGBToLinear();
          m.userData._linear = true;
        }
      });
    });

    const unlitTintMats = [];
    const waterEnvMats = [];
    root.traverse(function (o) {
      if (!o.material) return;
      const list = Array.isArray(o.material) ? o.material : [o.material];
      list.forEach(function (m) {
        if ((m.isMeshBasicMaterial || m.isSpriteMaterial) && !m.userData.noTint) {
          unlitTintMats.push({ mat: m, base: m.color.clone() });
        }
        if (m.userData.waterEnv) {
          waterEnvMats.push({ mat: m, base: m.envMapIntensity, baseColor: m.color.clone() });
        }
      });
    });

    const _envWhite = new THREE.Color(1, 1, 1);
    const _envTint = new THREE.Color();
    function applyEnv(ambC, ambI) {
      const dayF = clamp(ambI / 0.5, 0, 1);
      const dayK = Math.pow(dayF, 3.2);
      /* 云影：白天最明显，黄昏减弱，夜里没有 */
      cloudShadow.uniforms.uCloudK.value = clamp((dayK - 0.15) / 0.6, 0, 1);
      life.env(dayK);                    /* 蝴蝶只在白天、萤火虫和流星只在夜里 */
      bodyParts.env(dayK);               /* 晶簇夜里发光 */
      _envTint.copy(ambC).multiplyScalar(0.35 + 0.65 * dayK).lerp(_envWhite, dayK * 0.95);
      for (let i = 0; i < unlitTintMats.length; i++) {
        unlitTintMats[i].mat.color.copy(unlitTintMats[i].base).multiply(_envTint);
      }
      for (let i = 0; i < waterfallUniforms.length; i++) {
        waterfallUniforms[i].uTint.value.copy(_envTint);
      }
      for (let i = 0; i < waterEnvMats.length; i++) {
        const w = waterEnvMats[i];
        w.mat.envMapIntensity = w.base * (0.05 + 0.95 * dayK);
        w.mat.color.copy(w.baseColor).multiplyScalar(0.35 + 0.65 * dayK);
      }
    }
    body.applyEnv = applyEnv;

    ACTIVE_BODIES.push(body);
    return body;

}
