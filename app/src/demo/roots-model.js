/* ================= 老根：在岛底的壁面上长出来的一张根网（2026-11-29）==================
   用户：「去网上调研一下这种岛屿下方盘错的老树根的实现方式应该能是怎么样的，如何才能更美观。」
   调研之后定的做法。参考里好看的老根（塔普伦寺的绞杀榕、榕树的气根、幻想浮空岛的概念图）有三个共同点：
   粗细层级分明（粗柱子带出一把细根）、彼此盘错但不乱、颜色浅、和深色的石头对比强。
   之前几版都是手写规则的「几根主根各走各的」，粗细一样、走法一样，怎么调都像几根管子。

   分两层：
   - 粗柱子（trunks）：走向由人定——调用方给几条沿壁面从岛沿盘旋而下的折线（可以带岔枝）。
     模块把它们落成节点，粗细按「面积」算（见下面的「粗细」）
   - 中等根（passes）：怎么走用「空间填充」（space colonization，Runions、Lane、Prusinkiewicz 2007）定：
     在壁面上撒一把「吸引点」，从几个出发点出发，每一截根朝离它最近的吸引点长一小步
     （略往下偏、带一点上一截的惯性），并且一直贴着壁面；吸引点离根够近了就被「吃掉」，根就接着去找下一个。
     真实的根系就是这样「朝空处长、彼此让开」，长出来的网天生匀称、不重叠、粗细自然分级，像叶脉、河流三角洲。
     农业上模拟根系用的 OpenSimRoot、CRootBox 也是这个思路。
   试过柱子和中等根全交给算法（均匀撒点 / 沿小径铺点）：要么只长出几根不分叉的直根，要么长成一丛两三节就分叉的
   短杈，要么柱子身上每个点都朝两边冒短刺——构图得由人定（柱子的走向、中等根从哪儿出发），算法只管每根怎么走。
   粗细（2026-11-30 第二次，用户：老树根看着很不自然，主要是粗细；调研之后重做）：
   Gao & Newberry 2025（PNAS Nexus）「Scaling in branch thickness and the fractal aesthetic of trees」——
   ① 分叉处上下游守恒 a^α + b^α = c^α（达·芬奇法则 α = 2，真树 1.5–2.8），② 同一截面上每种粗细的枝条数服从幂律
   n ≈ (r₀/r)^α：粗的少、细的多、中间档次连续——这是让人「认出是树」的要素。对照原来的算法：
   柱子按「下游还有几个点」的 1.3 次方收，分叉以后一下子掉 40%、下半截几乎是等粗的管子；岔枝固定 0.46 倍；
   中等根按「吃到几个吸引点」算、和长在多粗的柱子上无关，45 根全挤在 0.14–0.44，和柱子（1–1.9）之间是断档。
   现在：按面积算，α 取 2.2；每根根自己的轮廓是面积从根头线性收到梢（半径是一条缓缓收细的曲线）；
   岔枝 = k × 母枝在分叉点的粗细，母枝过了分叉点只细掉 (1 − k^α)^(1/α)；中等根 = k × 长它那一点的柱子粗细，
   往梢按「下游还有多长」收，它自己再分叉也守恒——粗细从柱子一路连续地分到梢。
   中等根不钻进柱子（clearance）：柱子周围一圈之内不撒吸引点、也不长新的一截——原先让中等根「抬到柱子背上过去」，
   结果在岛沿被顶成薄鳍、在轮廓边上成了伸到空里的刺、从下看是一道道把柱子切成几段的扁带子（2026-11-30，用户：有很多穿模）。

   纯计算：不碰 three / canvas / DOM。壁面由调用方给：
     surf(θ, t)            壁面上的一点，返回 [x, y, z]
     project(uv, step)      根从壁面上的 uv 出发、在三维里走了 step（[dx, dy, dz]），落回壁面上的哪一点：返回 [θ, t]（投不回去就返回 null）。
                            要投到「离目标最近的壁面点」上：壁面的参数角和空间角不一定一致（真壁面在岛底那一头横向漂了几个单位）
     blocked(θ, t)         这儿不长（跌水口）
   单测在 app/tests/run.mjs，拿一个圆锥面当壁面。 */
import { mulberry32 } from '../utils.js';

const TAU = Math.PI * 2;

/**
 * 长一张根网。
 * @param {object} o
 *   surf, project, blocked     见上
 *   trunks                     粗柱子：[{ points: [[θ, t], …从岛沿往下], rMax, rMin, taper, from }]。
 *                              from: [柱子的下标, 点的下标]——这一条是从那一条的第几个点上分出来的岔枝
 *                              （母枝要排在它的岔枝前面）；不给就是从岛沿的土里钻出来的。
 *                              岔枝不给 rMax 就给 k（岔枝根头 = k × 母枝在分叉点的粗细，默认 0.55）；rMin 是梢的半径
 *   inertia                    0–1：这一截朝哪长，有多大份量沿用上一截的方向（大 = 曲线顺、拐弯少）
 *   maxTurn                    每一步最多转多少弧度（默认 0.85）：够着下一个吸引点要掉头的话，分几步转过去，不是一折
 *   passes                     中等根一遍一遍的长法，每一项：
 *     attractors               吸引点的数目（越多网越密、越细）
 *     tMin, tMax               吸引点撒在壁面的哪一段（0 岛沿 → 1 岛底）
 *     influence / kill / step  一个吸引点离根多远之内才起作用 / 多近就被吃掉 / 一截根长多长（都是场景里的长度单位）。
 *                              kill 也决定了根和根的间距：吃掉得早，根就离得开
 *     downBias                 往下偏多少（0 = 完全朝吸引点长）
 *     k                        从柱子身上长出来的根，根头 = k × 柱子上那一点的粗细（默认 0.42，每根再随机 ±15%）
   *     rMax, rMin               从岛沿土里长出来的根的根头半径（没有上游可用 k，默认 0.45）/ 最细的梢的半径（默认 0.07）
 *     taper                    面积随「下游还有多长」变的陡度（默认 1：面积和下游的长度成正比）
 *     sources                  这一遍的出发点：[{ th, t, from }]，from: [柱子的下标, 点的下标] 表示从柱子身上长出来
                              （这个点的上游就是柱子上那一点；不给 from 就是从岛沿的土里钻出来的）
 *     clearance                 离柱子表面至少这么远（0 = 不管柱子）。柱子那头不撒吸引点；长在圈外的根不许再进圈
 *                              （离任何柱子的轴不足 1.35·柱子半径 + clearance）。从柱子身上出发的根起点本来就在圈里，
 *                              它可以往外长——吸引点都在圈外，它自然是朝外走的，出了圈就是钻出了柱子的表面
 *     seed                     这一遍自己的随机数种子
 * @returns {{ nodes, chains, tips, stats }}
 *   nodes   { p: [[x,y,z]…], uv: [[θ,t]…], r: [半径…], pass: [第几遍长的，柱子是 0…], parent: [上游那一截的下标，根头是 −1]…], flow: [自己那一遍吃到几个吸引点…] }
 *   alpha   粗细的指数（o.alpha，默认 2.2）
 *   chains  一节一节可以做成管子的线：{ points: [[x,y,z]…], uv: [[θ,t]…], radii: [每点的半径…], ids: [每点的节点下标…], pass }。
 *           从分叉点或柱子上出发；管子在分叉处叠上。这一节的结尾是不是梢，拿 tips 对 ids 的最后一个就知道
 *   tips    梢：每一节的结尾（没有同一遍的下游）的节点下标
 */
export function growRootNet(opts) {
  const o = Object.assign({ inertia: 0.35, maxTurn: 0.85, maxIter: 900 }, opts);
  const passes = o.passes.map(p => Object.assign({ tMin: 0.1, tMax: 0.95, downBias: 0.3, taper: 1, k: 0.42, rMin: 0.07, rMax: 0.45 }, p));
  const alpha = o.alpha || 2.2;                                  /* 达·芬奇法则是 2；真树 1.8–3.0（The Grove）、1.5–2.8（Gao & Newberry） */

  /* ---- 节点：位置、壁面坐标、上游、下游（第一个孩子 + 兄弟链）、第几遍、自己那一遍吃到的吸引点数 ---- */
  const N = { p: [], uv: [], parent: [], child: [], sib: [], pass: [], flow: [], depth: [], stall: [], kids: [] };
  let cell = 1;
  const grid = new Map();
  function gridInsert(i) {
    const p = N.p[i], k = Math.floor(p[0] / cell) + ',' + Math.floor(p[1] / cell) + ',' + Math.floor(p[2] / cell);
    let a = grid.get(k);
    if (!a) { a = []; grid.set(k, a); }
    a.push(i);
  }
  function rebuildGrid() {
    grid.clear();
    for (let i = 0; i < N.p.length; i++) gridInsert(i);
  }
  function addNode(p, uv, parent, pass) {
    const i = N.p.length;
    N.p.push(p); N.uv.push(uv); N.parent.push(parent); N.child.push(-1); N.sib.push(-1); N.pass.push(pass); N.flow.push(0);
    N.depth.push(parent >= 0 && N.pass[parent] === pass ? N.depth[parent] + 1 : 0);   /* 离出发点几步 */
    N.stall.push(0);                                                     /* 连着几步没有更接近吸引点 */
    N.kids.push(0);                                                      /* 长了几个孩子（一截根最多再分 3 支） */
    gridInsert(i);
    return i;
  }
  /* 离 p 不超过 radius 的节点都访问一遍（格子边长 = 影响半径 ≥ radius，查 27 个邻格就够） */
  function near(p, radius, cb) {
    const cx = Math.floor(p[0] / cell), cy = Math.floor(p[1] / cell), cz = Math.floor(p[2] / cell), r2 = radius * radius;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const a = grid.get((cx + dx) + ',' + (cy + dy) + ',' + (cz + dz));
      if (!a) continue;
      for (let q = 0; q < a.length; q++) {
        const i = a[q], d = N.p[i], ex = d[0] - p[0], ey = d[1] - p[1], ez = d[2] - p[2], d2 = ex * ex + ey * ey + ez * ez;
        if (d2 <= r2) cb(i, d2);
      }
    }
  }

  function link(i, j) { N.sib[j] = N.child[i]; N.child[i] = j; }   /* 把 j 挂成 i 的孩子（新孩子排在孩子链最前面） */
  /* ---- 粗柱子：折线落成节点。岔枝挂在母枝的那一个点上（所以母枝在 trunks 里要先于它的岔枝） ---- */
  const r = [];                                                /* 先放柱子的半径（中等根长之前就算好），中等根的后面补 */
  const trunkNodes = [];
  o.trunks.forEach((t, i) => {
    const ids = [];
    const start = t.from ? trunkNodes[t.from[0]][t.from[1]] : -1;
    t.points.forEach((uv, k) => {
      if (t.from && k === 0) { ids.push(start); return; }       /* 岔枝的第一个点就是母枝上的分叉点 */
      const id = addNode(o.surf(uv[0], uv[1]), uv, k === 0 ? start : ids[k - 1], 0);
      if (k > 0 || t.from) link(ids[k - 1], id);
      ids.push(id);
    });
    trunkNodes[i] = ids;
  });

  /* 柱子的粗细（先算：中等根要让开柱子，得先知道柱子多粗）。按面积算，指数 α：
     ① 不带岔枝时每条柱子自己的轮廓：面积从根头的 rb^α 按自己长度的份数线性收到梢的 rMin^α。
        岔枝的根头 rb：给了 rMax 就用 rMax，不然 = k × 母枝在分叉点上的粗细（母枝按 ① 的轮廓，所以母枝要排在岔枝前面）
     ② 分叉处守恒：母枝分叉点以前（含分叉点）带着岔枝的面积、分叉点以后不带；母枝自己的那份至少留 45%
        （带得岔枝多的柱子根头本来就更粗，这时根头会超过 rMax） */
  const localR = new Array(N.p.length).fill(0), rBaseOf = new Array(o.trunks.length).fill(0);
  o.trunks.forEach((t, i) => {
    const ids = trunkNodes[i], start = t.from ? 1 : 0, n = ids.length - start;
    const rb = t.from ? (t.rMax != null ? t.rMax : (t.k || 0.55) * localR[trunkNodes[t.from[0]][t.from[1]]]) : t.rMax;
    rBaseOf[i] = rb;
    for (let q = start; q < ids.length; q++) {
      const x = (q - start) / Math.max(1, n - 1);
      localR[ids[q]] = Math.pow(Math.pow(t.rMin, alpha) + (Math.pow(rb, alpha) - Math.pow(t.rMin, alpha)) * (1 - x), 1 / alpha);
    }
  });
  const areaAt = new Array(N.p.length).fill(0), baseArea = new Array(o.trunks.length).fill(0);
  o.trunks.slice().reverse().forEach((t, ii) => {
    const i = o.trunks.length - 1 - ii, ids = trunkNodes[i], start = t.from ? 1 : 0, n = ids.length - start, rb = rBaseOf[i];
    const subs = [];
    o.trunks.forEach((u, j) => { if (u.from && u.from[0] === i) subs.push({ at: u.from[1], a: baseArea[j] }); });
    let extra = 0;
    for (const sb of subs) extra += sb.a;
    const own0 = Math.max(0.45 * Math.pow(rb, alpha), Math.pow(rb, alpha) - extra), tipA = Math.pow(t.rMin, alpha);
    for (let q = start; q < ids.length; q++) {
      const x = (q - start) / Math.max(1, n - 1);
      let a = tipA + (own0 - tipA) * (1 - x);
      for (const sb of subs) if (q <= sb.at) a += sb.a;
      areaAt[ids[q]] = a;
    }
    baseArea[i] = own0 + extra;
  });
  for (let i = 0; i < N.p.length; i++) if (N.pass[i] === 0) r[i] = Math.pow(areaAt[i], 1 / alpha);
  /* 最粗的柱子：中等根让开柱子时查多大的范围 */
  let maxTrunkR = 0;
  for (let i = 0; i < r.length; i++) maxTrunkR = Math.max(maxTrunkR, r[i]);
  let iters = 0, eatenTotal = 0, attractorTotal = 0;
  const trace = [];                                        /* 每一轮 [还剩几个吸引子, 这一轮长了几截]，看它是不是在空转 */
  passes.forEach((P, k) => {
    const R = mulberry32(P.seed);
    cell = Math.max(cell, P.influence);
    /* 这一遍的出发点：从柱子身上长出来的，上游就是柱子上那一点 */
    (P.sources || []).forEach(s => addNode(o.surf(s.th, s.t), [s.th, s.t], s.from ? trunkNodes[s.from[0]][s.from[1]] : -1, k + 1));

    /* ---- 这一遍的吸引点：在壁面上均匀撒（跌水口里的、柱子身上的不要） ---- */
    const reach = P.clearance > 0 ? 1.35 * maxTrunkR + P.clearance : 0;   /* 离柱子的轴这么近就不长 */
    const insideTrunk = (q) => {
      let hit = false;
      near(q, reach, (j, d2) => { if (N.pass[j] === 0 && d2 < Math.pow(1.35 * r[j] + P.clearance, 2)) hit = true; });
      return hit;
    };
    rebuildGrid();
    const att = [];
    let guard = 0;
    while (att.length < P.attractors && guard++ < P.attractors * 60) {
      const th = R() * TAU, t = P.tMin + R() * (P.tMax - P.tMin);
      if (o.blocked && o.blocked(th, t)) continue;
      const q = o.surf(th, t);
      if (reach > 0 && insideTrunk(q)) continue;                /* 柱子身上不撒吸引点 */
      att.push({ p: q, live: true, node: -1 });
    }
    attractorTotal += att.length;
    rebuildGrid();

    /* ---- 长 ---- */
    let live = att.length;
    const fail = new Array(N.p.length).fill(0);   /* 这一截连续几轮想长没长成。头顶上有够不着的吸引点（在跌水口里、在上方）时它会一直试 */
    const GIVEUP = 12;                             /* 连着这么多次没长成，就不再管它 */
    const STALL = 6;                               /* 连着这么多步没有更接近吸引点，就不长 */
    /* 一截根最多再分 3 支。不封顶的话空转：孩子长不动（比如前面是柱子的让开圈）被判够了以后，吸引点又归回到它身上，
       它每一轮都朝那儿再冒一截新的，新的又长不动——900 轮冒出两万多个一两个点的短节 */
    const MAXKIDS = 3;
    for (let iter = 0; iter < o.maxIter && live > 0; iter++) {
      iters++;
      /* 1) 每个吸引点找离它最近的、在影响范围内的这一遍的根（柱子不算），把方向记到它头上 */
      const dir = new Map();
      for (let a = 0; a < att.length; a++) {
        const A = att[a];
        if (!A.live) continue;
        let best = -1, bd = P.influence * P.influence;
        near(A.p, P.influence, (i, d2) => { if (d2 < bd && N.pass[i] > k && fail[i] < GIVEUP && N.kids[i] < MAXKIDS) { bd = d2; best = i; } });
        if (best < 0) continue;                        /* 还没有根够得着它 */
        A.node = best;
        const d = Math.sqrt(bd) || 1, Q = N.p[best], e = dir.get(best) || [0, 0, 0, 0, 0];
        e[0] += (A.p[0] - Q[0]) / d; e[1] += (A.p[1] - Q[1]) / d; e[2] += (A.p[2] - Q[2]) / d; e[3]++; e[4] += d;
        dir.set(best, e);
      }
      /* 2) 离根够近的吸引点吃掉，记到那截根的账上 */
      for (let a = 0; a < att.length; a++) {
        const A = att[a];
        if (!A.live || A.node < 0) continue;
        const Q = N.p[A.node], ex = A.p[0] - Q[0], ey = A.p[1] - Q[1], ez = A.p[2] - Q[2];
        if (ex * ex + ey * ey + ez * ez < P.kill * P.kill) { A.live = false; live--; N.flow[A.node]++; }
      }
      if (live === 0) break;
      /* 把某一截根惦记着的吸引点作废。吸引点卡在障碍（让开圈、岩台带）边上够不着的时候必须作废：不然这截根长不动、
         被判够了以后吸引点又归回到上一截，上一截朝它再冒一截新的、新的又长不动……冒成一大丛一两个点的短节（2026-11-30） */
      const dropAttractors = (i) => { for (let a = 0; a < att.length; a++) { const A = att[a]; if (A.live && A.node === i) { A.live = false; live--; } } };
      /* 3) 每截被吸引点惦记着的根长一小步：朝吸引点的平均方向、略往下偏、带一点上一截的惯性和抖动，再投回壁面 */
      let born = 0;
      for (const [i, e] of dir) {
        const n = e[3];
        if (!n) continue;
        let stall = 0;
        const Q = N.p[i];
        let dx = e[0] / n, dy = e[1] / n, dz = e[2] / n;
        if (o.inertia > 0 && N.parent[i] >= 0) {              /* 根头没有上一截 */
          const Q0 = N.p[N.parent[i]], L0 = Math.hypot(Q[0] - Q0[0], Q[1] - Q0[1], Q[2] - Q0[2]) || 1;
          dx += (Q[0] - Q0[0]) / L0 * o.inertia; dy += (Q[1] - Q0[1]) / L0 * o.inertia; dz += (Q[2] - Q0[2]) / L0 * o.inertia;
        }
        dy -= P.downBias;
        dx += (R() - 0.5) * 0.16; dy += (R() - 0.5) * 0.08; dz += (R() - 0.5) * 0.16;
        /* 限转角：和上一步的方向夹角超过 maxTurn 的话，只转 maxTurn（球面插值）——掉头分几步转，不是一折 */
        if (o.maxTurn > 0 && N.parent[i] >= 0 && N.pass[N.parent[i]] === N.pass[i]) {
          const Q0 = N.p[N.parent[i]];
          let px = Q[0] - Q0[0], py = Q[1] - Q0[1], pz = Q[2] - Q0[2];
          const pl = Math.hypot(px, py, pz) || 1; px /= pl; py /= pl; pz /= pl;
          const dl = Math.hypot(dx, dy, dz) || 1, cx = dx / dl, cy = dy / dl, cz = dz / dl;
          const ang = Math.acos(Math.max(-1, Math.min(1, cx * px + cy * py + cz * pz)));
          if (ang > o.maxTurn) {
            const sa = Math.sin(ang), k1 = Math.sin(ang - o.maxTurn) / sa, k2 = Math.sin(o.maxTurn) / sa;
            dx = cx * k1 + px * k2; dy = cy * k1 + py * k2; dz = cz * k1 + pz * k2;
          }
        }
        const L = Math.hypot(dx, dy, dz) || 1, g = P.step / L;
        const w = o.project(N.uv[i], [dx * g, dy * g, dz * g]);
        const giveUp = () => { fail[i]++; if (fail[i] >= GIVEUP) dropAttractors(i); };   /* 放弃的时候把惦记的吸引点一起带走 */
        if (!w) { giveUp(); continue; }
        if (o.blocked && o.blocked(w[0], w[1])) { dropAttractors(i); continue; }   /* 目标在障碍里 / 要穿过障碍才够得着：作废 */
        const q = o.surf(w[0], w[1]);
        if (q[1] > Q[1] + 0.3 * P.step) { giveUp(); continue; }   /* 不往上长 */
        /* 让开柱子：长在圈外的不许进圈。圈里的（从柱子身上出发的）可以接着往外长——
           原先写成「出发以后的第 3 步起不许在圈里」，而粗柱子旁边的圈有 3.5 个单位宽、一步只有 0.45，从柱子身上出发的根全被判成长不动 */
        if (reach > 0 && !insideTrunk(Q) && insideTrunk(q)) { dropAttractors(i); continue; }   /* 要穿过柱子才够得着：作废 */
        /* 走了这一步，离它惦记的那些吸引点得真的更近（至少近 0.1 步）——不然在吸引点底下的根会斜着往下白长，永远够不着。
           限了转角以后掉头是绕弧线的，那几小步不一定更近：允许连着 6 步没有长进，第 7 步还没长进就不长 */
        {
          let sum = 0, cnt = 0;
          for (let a = 0; a < att.length; a++) {
            const A = att[a];
            if (!A.live || A.node !== i) continue;
            sum += Math.hypot(A.p[0] - q[0], A.p[1] - q[1], A.p[2] - q[2]); cnt++;
          }
          stall = cnt && sum > (e[4] / n - 0.1 * P.step) * cnt ? N.stall[i] + 1 : 0;
          if (stall > STALL) { giveUp(); continue; }
        }
        /* 根和根之间让开，靠的是上一步「离根够近的吸引点吃掉」：没有吸引点拉着，根就不会往别的根身边长。
           不另外查「离别的根太近」（试过：新的一截离自己上上截只有两步远，比间距阈值还小，每根只长一步就停了） */
        const j = addNode(q, w, i, k + 1);
        link(i, j);
        if (++N.kids[i] >= MAXKIDS) dropAttractors(i);            /* 已经分了 3 支：剩下的吸引点别再从它身上冒 */
        N.stall[j] = stall;
        fail.push(0);
        born++;
      }
      trace.push([live, born]);
      if (!born) break;                                     /* 一截都没长出来：剩下的吸引点都够不着了 */
    }
    eatenTotal += att.length - live;
  });

  /* ---- 中等根的粗细 ---- */
  /* 出发点（上游是柱子、或者从岛沿土里出来的）的半径：k × 上游那一点的粗细，每根再按位置随机 ±15%；没有上游的用 rMax。
     往梢按「管道模型」收：子树里同一遍的节点数从梢往出发点累加，面积 = 出发点的面积 × 份数（下游还有多长）。
     分叉处各支的面积加起来正好不超过上游的面积（差上游自己那一点），和柱子同一个法则。
     再乘一个 (份数)^(1/2α)：不分叉的一段也一路收细，到了梢很快收到尖（不然长长的一截几乎是等粗的）；最细不低于 rMin */
  const total = N.p.length, kids = new Array(total).fill(0);
  const cnt = new Array(total).fill(1), srcOf = new Array(total).fill(-1), srcA = new Array(total).fill(0);
  for (let i = total - 1; i >= 0; i--) { const up = N.parent[i]; if (up >= 0 && N.pass[up] === N.pass[i] && N.pass[i] > 0) cnt[up] += cnt[i]; }
  const jitter = (uv) => { const h = Math.sin(uv[0] * 12.9898 + uv[1] * 78.233) * 43758.5453; return h - Math.floor(h); };
  while (r.length < total) r.push(0);
  for (let i = 0; i < total; i++) {
    if (N.pass[i] === 0) continue;
    const up = N.parent[i], P = passes[N.pass[i] - 1];
    if (up >= 0 && N.pass[up] === N.pass[i]) { srcOf[i] = srcOf[up]; continue; }
    srcOf[i] = i;
    srcA[i] = Math.pow(up >= 0 ? P.k * (0.85 + 0.3 * jitter(N.uv[i])) * r[up] : P.rMax, alpha);
  }
  for (let i = 0; i < total; i++) {
    if (N.pass[i] === 0) continue;
    const P = passes[N.pass[i] - 1], f = Math.pow(cnt[i] / cnt[srcOf[i]], Math.max(1, P.taper));
    r[i] = Math.max(P.rMin, Math.pow(srcA[srcOf[i]] * f, 1 / alpha)) * Math.pow(f, 1 / (2 * alpha));
  }
  for (let i = 0; i < total; i++) if (N.parent[i] >= 0 && N.pass[N.parent[i]] === N.pass[i]) kids[N.parent[i]]++;

  /* ---- 拆成可以做管子的线：顺着同一遍的独生子女往下走，碰到分叉就断（更细的那一遍从这一节身上长出来不影响） ---- */
  /* 同一遍的下一个点：孩子链上新加的排在前面（更细的那一遍从这一截长出来的根也在里面），只认同一遍的 */
  function nextSame(cur) {
    for (let c = N.child[cur]; c >= 0; c = N.sib[c]) if (N.pass[c] === N.pass[cur]) return c;
    return -1;
  }
  const chains = [], tips = [], inChain = new Array(total).fill(false);
  function walk(start) {
    const idx = [];
    let cur = start;
    /* 从分叉点出发的那一节，把分叉点自己放在最前面：细管子的开头套在粗管子里，接缝不漏。
       分叉点上最粗的那一支（接着往下走的主干）这一点照旧用分叉点的粗细，接得上；细的那几支（岔枝）这一点用自己的粗细——
       分叉点带着下游所有的份量，粗得多，岔枝的管子一个截面里从母枝那么粗收到自己那么粗，就是一个裹在母枝上的扁环
       （2026-11-30 修穿模时发现） */
    const joined = N.parent[start] >= 0 && N.pass[N.parent[start]] === N.pass[start];
    let thickest = true;
    if (joined) for (let c = N.child[N.parent[start]]; c >= 0; c = N.sib[c]) if (c !== start && N.pass[c] === N.pass[start] && r[c] > r[start]) thickest = false;
    if (joined) idx.push(N.parent[start]);
    idx.push(cur);
    while (kids[cur] === 1) { cur = nextSame(cur); idx.push(cur); }
    if (kids[cur] === 0) tips.push(cur);                      /* 这一节的结尾：没有同一遍的下游（更细的那一遍从这儿长出来也算） */
    const radii = idx.map(i => r[i]);
    if (joined && !thickest) radii[0] = radii[1];
    chains.push({ points: idx.map(i => N.p[i]), uv: idx.map(i => N.uv[i]), radii, ids: idx, pass: N.pass[cur] });
    for (let q = 0; q < idx.length; q++) inChain[idx[q]] = true;
  }
  /* 根头先走（下标最小），然后是还没进过任何一节的：分叉出来的、更细的那一遍从粗根中段长出来的 */
  for (let i = 0; i < total; i++) if (!inChain[i]) walk(i);
  return {
    nodes: { p: N.p, uv: N.uv, r, pass: N.pass, parent: N.parent, flow: N.flow },
    chains, tips, alpha,
    stats: { nodes: total, chains: chains.length, tips: tips.length, iters, eaten: eatenTotal, attractors: attractorTotal, trace }
  };
}
