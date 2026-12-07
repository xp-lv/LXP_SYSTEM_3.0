/* app 建造器：app 任务树 → lxp adapter → ez-tree（options.task 挂钩）→ 枝干网格 + 果穗
   对外形状：{ grp, _beacons, appRoot, spec, meshes, berries, layer, canopy }
   果穗树（2026-11-24 拍板，承接很多任务）：
   - 枝 = 分解结构：只有「自己有下级的子节点」才交给 ez-tree 长枝；其余节点（不再分化的）
     是一截短枝，枝头挂一串果（tree-layout.layoutTree / bunchSlots）
   - 果 = 任务：一颗果一个点（demo/berries.js 的点云），颜色沿用三态语言——
     红果 = 未排日（带红光；逾期也按红果）、粉花 = 已落日待执行、金叶 = 已完成；
     灰果 = 已放弃 / 不算数；淡色菱点 = 里程碑等非排期卡。状态只问 tree-layout.berryState
   - 尺寸：骨架按 H 缩放；树高随果数长大（treeHeightFor），果距按树高等比
   - perBranch：逐枝网格（激活树，可按节点拾取）；distant：整树合并单网格
   - pos / _r 回写：枝节点 = 枝头，果节点 = 果的位置——拾取光环、相机聚焦、星球、果实飞成卡片都靠它
   - _beacons：红果的位置（小地图红点）；光杆枝头（目标还没分解）另给一点红光 */

import THREE from '../three.js';
import {today} from '../calendar.js';
import { prepareSpec } from '../../../ez-tree/src/lxp/adapter.js';
import { getGoldLeafTexture } from '../../../ez-tree/src/lxp/decor.js';
import { buildWood } from './wood.js';
import { buildSkeleton as buildTaskSkeleton } from '../../../ez-tree/src/lxp/tasktree.js';
import {layoutTree,bunchSlots,bunchRadius,bunchPitch,bunchSpacing,berrySize,berryGlows,treeHeightFor} from '../tree-layout.js';
import {createBerryLayer,CELL} from './berries.js';

/* 任务 → ez-tree 规格。est 用子树工时：枝的粗细按它实际承载的工时走（达芬奇 r ∝ √工时） */
function toTask(n) {
  const id = String(n.id), name = n.title || n.name;
  const sub = (n.children || []).filter(k => k.children && k.children.length);
  const est = Math.max(1, n.H || n.hours || 2);
  if (sub.length) return { id, name, est, ch: sub.map(toTask) };
  return { id, name, est };
}

/* ---------- 树皮材质：ez-tree 上游贴图资产 + 顶点色（明暗 / 青苔，由 wood.js 写进顶点色） ---------- */
const BARK_DIR = '/ez-tree/src/app/public/textures/bark/Bark001_1K-JPG/';
let barkMat = (() => { const m = new THREE.MeshStandardMaterial({ color: 0xb59a7c, roughness: .95, metalness: 0 }); m.userData.shared = true; return m; })();
/* 聚焦时的淡影材质：不在聚焦子树里的枝换上它（同一套树皮贴图，半透明、不投影） */
let dimMat = (() => { const m = new THREE.MeshStandardMaterial({ color: 0xb59a7c, roughness: .95, metalness: 0, transparent: true, opacity: .16, depthWrite: false }); m.userData.shared = true; return m; })();

(function loadBark() {
  const loader = new THREE.TextureLoader();
  const load = (f, srgb) => new Promise((res, rej) => loader.load(BARK_DIR + f, t => {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(1, 1);          /* 贴图的铺法由 wood.js 的 UV 决定（沿枝弧长、绕枝周长），这里不再整体重复 */
    t.anisotropy = 8;
    if (srgb) t.encoding = THREE.sRGBEncoding;   /* 颜色贴图按 sRGB 解读；原先被当线性读，发灰 */
    res(t);
  }, undefined, rej));
  Promise.all([
    load('Bark001_1K-JPG_Color.jpg', true),
    load('Bark001_1K-JPG_NormalGL.jpg'),
    load('Bark001_1K-JPG_Roughness.jpg'),
  ]).then(([map, normalMap, roughnessMap]) => {
    /* 原地更新共享材质（不能替换对象——已建成的树持有旧引用，
       替换会导致贴图不生效、树干惨白） */
    for (const m of [barkMat, dimMat]) {
      m.map = map; m.normalMap = normalMap; m.roughnessMap = roughnessMap;
      /* 暖棕乘色（r128 纯色 hex 按线性进 shader，会整体偏白，先转一次） */
      m.color.set(0xc4ab8e).convertSRGBToLinear();
      m.roughness = .95;
      m.metalness = 0;
      m.vertexColors = true;
      m.normalScale.set(1.25, 1.25);
      m.needsUpdate = true;
    }
  }).catch(e => console.warn('[eztree] 树皮贴图加载失败，平色兜底：', e.message));
})();

/* 每帧（loop 调用）：冠层金叶的微弱呼吸、叶片风摆的时间。
   未排日红光的呼吸在 demo/berries.js（整层一个 uniform） */
export function stepEzTree(tG) {
  leafWind.value = tG;
  /* 金叶微弱呼吸：整棵树的完成枝一起明暗，幅度克制 */
  if (_goldLeafMat) {
    _goldLeafMat.emissiveIntensity = .20 + .06 * Math.sin(tG * 1.1);
  }
}

/* ---------- 冠层：手绘小叶簇（2026-11-24 拍板） ----------
   task 模式的骨架只有任务枝、没有叶子。这里补一层「非任务」的冠层：
   - 外层枝段上长出细短的小枝；小枝梢上 5–7 片小叶按 137.5° 的方位一圈散开，枝身中段再 3–4 片
   - 叶子很小（约一棵果的三分之一），叶尖顺着散开的方向，叶面尽量朝上迎光
   - 受光：法线向「上」混六成，叶面不会一半亮一半黑（顶点着色器）
   - 风摆：逐实例相位 + onBeforeCompile（与岛上草的做法一致），叶尖摆幅约叶长的 6%
   - 叶片不写深度：果（demo/berries.js）照常被枝干和地形遮挡，但不被装饰叶片挡住——叶子是景物，果是信息
   冠层不进 pickMeshes；聚焦时整层隐去（tree.js）。三态标记仍是唯一状态语言。 */
const GOLDEN = 2.39996;                                  /* 黄金角 137.5° */
let _leafMat = null, _leafTex = null, _goldLeafMat = null;
const leafWind = { value: 0 };                           /* 风摆的时间：stepEzTree 每帧写 */

/* 叶片贴图（128px，白灰底、颜色交给实例色）：带叶柄的尖椭圆形，主脉 + 5 对侧脉，边缘由画布抗锯齿 */
function makeLeafTexture() {
  const cv = document.createElement('canvas');
  cv.width = cv.height = 128;
  const g = cv.getContext('2d');
  g.clearRect(0, 0, 128, 128);
  /* 叶柄：从画布底边到叶片基部 */
  g.strokeStyle = 'rgba(120,118,96,.95)';
  g.lineWidth = 3.2; g.lineCap = 'round';
  g.beginPath(); g.moveTo(64, 127); g.lineTo(64, 110); g.stroke();
  /* 叶形：基部在 108，叶尖在 5，最宽处在 62% 高度、宽 92 */
  g.beginPath();
  g.moveTo(64, 108);
  g.bezierCurveTo(22, 100, 14, 52, 64, 5);
  g.bezierCurveTo(114, 52, 106, 100, 64, 108);
  g.closePath();
  const grd = g.createLinearGradient(0, 5, 0, 108);
  grd.addColorStop(0, '#ffffff');
  grd.addColorStop(.55, '#eeeeee');
  grd.addColorStop(1, '#cfcfcf');
  g.fillStyle = grd;
  g.fill();
  /* 主脉与侧脉：深一点的中性灰，乘上实例色后就是叶脉的暗绿 */
  g.strokeStyle = 'rgba(96,98,84,.42)';
  g.lineWidth = 1.6;
  g.beginPath(); g.moveTo(64, 107); g.lineTo(64, 10); g.stroke();
  g.lineWidth = 1.0;
  for (let i = 1; i <= 5; i++) {
    const y = 112 - i * 17, w = 40 * Math.sin(Math.PI * (0.18 + i * 0.13));
    g.beginPath(); g.moveTo(64, y); g.quadraticCurveTo(64 - w * .6, y - 7, 64 - w, y - 19); g.stroke();
    g.beginPath(); g.moveTo(64, y); g.quadraticCurveTo(64 + w * .6, y - 7, 64 + w, y - 19); g.stroke();
  }
  const t = new THREE.CanvasTexture(cv);
  t.anisotropy = 8;
  return t;
}
/* 风摆 + 法线向「上」混：都动顶点着色器（材质是全部分支共用的，编译一次） */
function leafify(mat) {
  mat.onBeforeCompile = function (shader) {
    shader.uniforms.uLeafTime = leafWind;
    shader.vertexShader = 'uniform float uLeafTime;\nattribute float aPh;\n' + shader.vertexShader
      .replace('#include <begin_vertex>', [
        '#include <begin_vertex>',
        '/* 原点在叶柄：uv.y 就是从叶柄到叶尖的距离，平方后只有叶尖在动 */',
        'float sw = sin(uLeafTime * 1.1 + aPh) * 0.06 + sin(uLeafTime * 2.3 + aPh * 1.7) * 0.02;',
        'transformed.x += sw * uv.y * uv.y * 1.6;',
        'transformed.z += sw * 0.5 * uv.y * uv.y * 1.6;',
      ].join('\n'))
      .replace('#include <defaultnormal_vertex>', [
        '#include <defaultnormal_vertex>',
        '/* 法线向「上」混六成：叶面朝哪边都有柔和的天空光，不会一半亮一半黑 */',
        'transformedNormal = normalize(mix(transformedNormal, normalMatrix * vec3(0.0, 1.0, 0.0), 0.6));',
      ].join('\n'));
  };
  mat.customProgramCacheKey = function () { return 'lxp-leaf'; };
  return mat;
}
function ensureLeafMat() {
  if (_leafMat) return _leafMat;
  _leafTex = makeLeafTexture();
  _leafMat = new THREE.MeshStandardMaterial({
    map: _leafTex, alphaTest: .3, side: THREE.DoubleSide,
    roughness: .85, metalness: 0, color: 0xffffff,
    emissive: new THREE.Color(0x0a1608).convertSRGBToLinear(), emissiveIntensity: .25,
    depthWrite: false,
  });
  _leafMat.userData.shared = true;
  return leafify(_leafMat);
}
/* 冠层金叶：与枝梢金叶共用 decor.js 的金叶贴图，只换材质和暖白染色。
   低强度自发光 + stepEzTree 里的缓慢呼吸，让完成枝有微弱的金光。 */
function ensureGoldLeafMat() {
  if (_goldLeafMat) return _goldLeafMat;
  _goldLeafMat = new THREE.MeshStandardMaterial({
    map: getGoldLeafTexture(), alphaTest: .3, side: THREE.DoubleSide,
    roughness: .8, metalness: .04, color: 0xffffff,
    emissive: new THREE.Color(0x5A3C0C).convertSRGBToLinear(), emissiveIntensity: .20,
    depthWrite: false,
  });
  _goldLeafMat.userData.shared = true;
  return leafify(_goldLeafMat);
}
/* 叶片几何：4×6 的小网格，原点在叶柄，y 从 0（叶柄）到 1（叶尖）。
   叶面带弧度：沿中脉微折（两边往法线方向翘）、整体微凹、叶尖往背面垂一点。 */
function makeLeafGeometry() {
  const COLS = 4, ROWS = 6, pos = [], uv = [], ind = [];
  for (let r = 0; r <= ROWS; r++) {
    const y = r / ROWS;
    for (let c = 0; c <= COLS; c++) {
      const x = c / COLS - .5;
      pos.push(x * .8, y, .14 * Math.abs(x) * 2 - .16 * y * y);
      uv.push(c / COLS, y);
    }
  }
  const N = COLS + 1;
  for (let r = 0; r < ROWS; r++) for (let c = 0; c < COLS; c++) {
    const a = r * N + c;
    ind.push(a, a + 1, a + N, a + 1, a + N + 1, a + N);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(ind);
  geo.computeVertexNormals();
  return geo;
}
/* 标记净空：叶片中心离果穗太近就不生成，冠层不盖住果 */
function canopyClear(pos, size, clear) {
  for (let i = 0; i < clear.length; i++) {
    const c = clear[i];
    const dx = pos.x - c.x, dy = pos.y - c.y, dz = pos.z - c.z;
    const rr = (c.r || .15) + size * .5;
    if (dx * dx + dy * dy + dz * dz < rr * rr) return false;
  }
  return true;
}
function canopyRng(seed) {
  let s = (seed | 0) >>> 0 || 1;
  return function () {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}
const CANOPY_GREENS = [0x355c2c, 0x3f6a34, 0x4f7a3a, 0x5f8a42, 0x6f9a4e, 0x2f5228];
/* 金叶贴图自带金渐变，实例色只做暖白微差——与枝梢金叶 sprite 的 tint 完全对齐 */
const CANOPY_GOLD_TINTS = [0xFFFFFF, 0xFFF0C0, 0xFFE2A0, 0xFFF6DE];

function buildCanopy(branches, opts) {
  if (!branches || !branches.length) return null;
  const rng = canopyRng((opts && opts.seed) || 1);
  const distant = !!(opts && opts.distant);
  const clear = (opts && opts.clear) || [];
  const doneIds = (opts && opts.done) || null;
  const isDoneBranch = function (taskId) {
    if (!doneIds || taskId == null) return false;
    return doneIds.has(String(taskId).split('#')[0]);
  };
  const leaves = [], twigs = [];
  const UP = new THREE.Vector3(0, 1, 0);
  /* 冠幅半径：内膛（靠近树轴）少叶，避免树冠中心变成实心绿团 */
  let crownR = 0;
  for (const br of branches) {
    for (const sec of br.sections || []) {
      crownR = Math.max(crownR, Math.hypot(sec.origin.x, sec.origin.z));
    }
  }
  const innerR = crownR * .22;
  /* 垂直于 axis 的一组基向量：用来按「极角 + 方位」给出一个方向 */
  const basis = axis => {
    const ref = Math.abs(axis.y) < .9 ? UP : new THREE.Vector3(1, 0, 0);
    const u = new THREE.Vector3().crossVectors(axis, ref).normalize();
    return [u, new THREE.Vector3().crossVectors(axis, u)];
  };
  /* 一片叶：叶尖顺 dir，叶面法线取「垂直于 dir 的最向上方向」，再绕 dir 随机侧倾 ±26°。
     叶身压到果穗净空里的不要（返回 null） */
  const addLeaf = (base, dir, len, color, gold) => {
    if (!canopyClear(base.clone().addScaledVector(dir, len * .5), len * .5, clear)) return null;
    let z = UP.clone().addScaledVector(dir, -UP.dot(dir));
    if (z.lengthSq() < 1e-4) z.set(1, 0, 0).addScaledVector(dir, -dir.x);
    z.normalize().applyAxisAngle(dir, (rng() - .5) * .9);
    return { pos: base, x: new THREE.Vector3().crossVectors(dir, z), y: dir, z, size: len, color, gold };
  };
  /* 一圈叶：绕 axis、与 axis 成 tilt 角的方位散开 count 片，长度 len ± 抖动。返回留下的叶子 */
  const rosette = (at, axis, tiltA, tiltB, count, len, palette, gold) => {
    const [u, v] = basis(axis), own = [];
    for (let i = 0; i < count; i++) {
      const az = i * GOLDEN + rng() * .5, tilt = tiltA + (tiltB - tiltA) * rng();
      const dir = axis.clone().multiplyScalar(Math.cos(tilt))
        .addScaledVector(u, Math.cos(az) * Math.sin(tilt)).addScaledVector(v, Math.sin(az) * Math.sin(tilt)).normalize();
      const leaf = addLeaf(at.clone().addScaledVector(dir, .012), dir, len * (.8 + rng() * .45), palette[Math.floor(rng() * palette.length)], gold);
      if (leaf) own.push(leaf);
    }
    return own;
  };
  for (let bi = 0; bi < branches.length; bi++) {
    /* 主干只做结构：现实里叶子长在细枝上，不直接长在主干上 */
    if (bi === 0) continue;
    const br = branches[bi], secs = br.sections;
    if (!secs || secs.length < 2) continue;
    const gold = isDoneBranch(br.taskId);
    const palette = gold ? CANOPY_GOLD_TINTS : CANOPY_GREENS;
    const baseT = .25;                       /* 枝基留空，叶簇从枝的前四分之一之后开始 */
    const start = Math.max(1, Math.round((secs.length - 1) * baseT));
    const up = new THREE.Vector3(), perp = new THREE.Vector3(), dir = new THREE.Vector3();
    for (let si = start; si < secs.length; si++) {
      const sec = secs[si];
      if (Math.hypot(sec.origin.x, sec.origin.z) < innerR) continue;
      up.set(0, 1, 0).applyEuler(sec.orientation).normalize();
      perp.set(1, 0, 0).cross(up);
      if (perp.lengthSq() < 1e-4) perp.set(0, 0, 1);
      perp.normalize();
      /* 每个外层枝段最多三根小枝（远景树少一些）。小枝从枝的侧方斜向外上长出去：顺着枝轴长的话枝梢正好
         扎进果穗的净空里被剔掉；垂直横伸又像刺（第一版）。叶子被净空剔光的小枝不要（只剩光杆） */
      const probs = distant ? [.7, .45, .25] : [.85, .65, .45, .25];
      for (let k = 0; k < probs.length; k++) {
        if (rng() >= probs[k]) continue;
        dir.copy(perp).applyAxisAngle(up, rng() * Math.PI * 2).multiplyScalar(.78).addScaledVector(up, .56);
        dir.y -= .03;
        dir.normalize();
        const len = (distant ? .08 : .09) + rng() * .06;
        const leafLen = (distant ? .068 : .072) + rng() * .026;    /* 约半棵果长：真树上叶子比果子大，太小了远看就是绿点 */
        const own = [];
        /* 小枝从头到尾分几层长叶：只在上半截长的话，小树上的小枝看上去就是一根刺 */
        const tiers = distant
          ? [[1, .50, 1.05, 5 + (rng() < .5 ? 1 : 0)], [.6, .72, 1.20, 3 + (rng() < .5 ? 1 : 0)], [.3, .85, 1.25, 3]]
          : [[1, .50, 1.05, 7 + (rng() < .6 ? 2 : 0)], [.72, .68, 1.15, 5 + (rng() < .5 ? 1 : 0)], [.45, .78, 1.22, 4 + (rng() < .5 ? 1 : 0)], [.2, .88, 1.28, 3 + (rng() < .5 ? 1 : 0)]];
        for (const [at, a, b, n] of tiers) {
          own.push(...rosette(sec.origin.clone().addScaledVector(dir, len * at), dir, a, b, n, leafLen * (.82 + .18 * at), palette, gold));
        }
        if (own.length < (distant ? 3 : 5)) continue;
        twigs.push({ pos: sec.origin.clone().addScaledVector(dir, len * .5), dir: dir.clone(), len, rad: Math.max(.004, Math.min(sec.radius * .22, .012)) });
        leaves.push(...own);
      }
    }
  }
  if (!twigs.length && !leaves.length) return null;
  const group = new THREE.Group();
  group.name = 'lxpCanopy';
  const dummy = new THREE.Object3D(), col = new THREE.Color();
  if (twigs.length) {
    const geo = new THREE.CylinderGeometry(.22, 1, 1, 5, 1);
    const cnt = geo.attributes.position.count;
    geo.setAttribute('color', new THREE.BufferAttribute(new Float32Array(cnt * 3).fill(1), 3));
    const mesh = new THREE.InstancedMesh(geo, barkMat, twigs.length);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    const q = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0);
    twigs.forEach(function (t, i) {
      q.setFromUnitVectors(Y, t.dir);
      dummy.position.copy(t.pos);
      dummy.quaternion.copy(q);
      dummy.scale.set(t.rad, t.len, t.rad);
      dummy.updateMatrix();
      mesh.setMatrixAt(i, dummy.matrix);
    });
    mesh.instanceMatrix.needsUpdate = true;
    group.add(mesh);
  }
  if (leaves.length) {
    const geo = makeLeafGeometry();
    const addLeafMesh = function (list, mat, tex) {
      if (!list.length) return;
      const g = geo.clone();
      /* 逐实例的相位：风摆各叶不同步 */
      const ph = new Float32Array(list.length);
      for (let i = 0; i < list.length; i++) ph[i] = rng() * 6.283;
      g.setAttribute('aPh', new THREE.InstancedBufferAttribute(ph, 1));
      const mesh = new THREE.InstancedMesh(g, mat, list.length);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      /* 投影用的深度材质自带叶形贴图：不然影子是一块块方形 */
      mesh.customDepthMaterial = new THREE.MeshDepthMaterial({ depthPacking: THREE.RGBADepthPacking, map: tex, alphaTest: .3 });
      list.forEach(function (l, i) {
        dummy.matrix.makeBasis(l.x, l.y, l.z);
        dummy.matrix.scale(new THREE.Vector3(l.size * .62, l.size, l.size));
        dummy.matrix.setPosition(l.pos);
        mesh.setMatrixAt(i, dummy.matrix);
        mesh.setColorAt(i, col.set(l.color).convertSRGBToLinear());
      });
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      group.add(mesh);
    };
    addLeafMesh(leaves.filter(function (l) { return !l.gold; }), ensureLeafMat(), _leafTex);
    addLeafMesh(leaves.filter(function (l) { return l.gold; }), ensureGoldLeafMat(), getGoldLeafTexture());
  }
  return group;
}

/**
 * @param {object} appRoot app 任务树根节点（children/title/hours/progress/assign*）
 * @param {number} seed 种子（任务模式下仅影响未来扩展）
 * @param {number} H 树高（世界单位）
 * @param {{x:number,y:number,z:number}} base 树基世界坐标
 * @param {{perBranch?:boolean,distant?:boolean,treeRoot?:object,onMesh?:Function}} opts
 */
export function buildEzTreeApp(appRoot, seed, H, base, opts = {}) {
  const task = toTask(appRoot);
  /* P1.5：完成子树不折叠（keep）——金叶只做完成标记，不吞掉已完成枝干。
     crown:'even'：顶端均衡分叉（2026-11-24 拍板）——主干的下级全部从主干上部向四周长出，没有独高的主梢 */
  const { spec, flags } = prepareSpec(task, { converge: 'keep', crown: 'even' });
  if (flags.length) console.warn('[eztree] 结构违规（只翻译不判定）:', flags);

  /* 骨架直接找库要（每根枝一串截面）。蒙皮在 app 自己做（demo/wood.js），不再用库的 Tree 类——
     它的骨架是懒生成的，只有调它的蒙皮时才顺带长出来 */
  const skel = buildTaskSkeleton(spec);
  const skeleton = { branches: skel.branches, leaves: skel.leaves }, taskDecor = skel.decor;

  const grp = new THREE.Group();
  const inner = new THREE.Group();
  inner.position.set(base.x, base.y, base.z);
  grp.add(inner);


  /* taskId → app 节点（拾取回挂 / pos 回写） */
  const idToApp = new Map();
  (function walk(n) {
    idToApp.set(String(n.id), n);
    (n.children || []).forEach(walk);
  })(appRoot);

  /* 完成状态 → 该枝的冠层叶转金：叶子看自身 progress，容器看整棵子树是否全完成 */
  const doneIds = new Set();
  const doneMemo = new Map();
  function nodeDone(n) {
    if (doneMemo.has(n)) return doneMemo.get(n);
    const kids = n.children || [];
    const done = kids.length
      ? (kids.every(nodeDone) || (n.progress || 0) >= 1)
      : (n.progress || 0) >= 1;
    doneMemo.set(n, done);
    return done;
  }
  for (const [id, n] of idToApp) {
    if (n && nodeDone(n)) doneIds.add(id);
  }

  /* 网格：app 自己蒙皮（demo/wood.js——平滑、封口、分叉的节、根部）。激活树逐枝（可拾取），远景合并。
     枝干接收阴影：原先只投影不接收，树干上落不下自己枝叶的影子，显得平 */
  const meshes = [];
  const wood = buildWood(skeleton.branches, { seed: seed, merged: !opts.perBranch });
  if (opts.perBranch) {
    for (const { taskId, geometry } of wood.parts) {
      const m = new THREE.Mesh(geometry, barkMat);
      m.userData.taskId = taskId;
      const nApp = idToApp.get(taskId.split('#')[0]) || null;
      m.userData.app = nApp;
      m.userData.node = nApp || (opts.treeRoot || appRoot); /* impl 机制 D 契约 */
      m.castShadow = true;
      m.receiveShadow = true;
      inner.add(m);
      meshes.push(m);
      if (opts.onMesh) opts.onMesh(m);
    }
  } else {
    const m = new THREE.Mesh(wood.merged, barkMat);
    m.castShadow = true;
    m.receiveShadow = true;
    m.userData.node = opts.treeRoot || appRoot; /* 远景点树=整树级 */
    inner.add(m);
    meshes.push(m);
    if (opts.onMesh) opts.onMesh(m);
  }

  /* ---------- 果穗布局：谁是枝、谁是果、什么状态（先算，树高跟着果数走） ---------- */
  const layout = layoutTree(appRoot, today().d);
  const HH = H != null ? H : treeHeightFor(layout.berries);   /* 世界树：果越多树越高；周树由调用方给定 */

  /* 缩放到目标树高（果穗挂在枝头，枝梢不再画木质端盖——那个浅色切面在果穗下面像一截锯断的木头） */
  inner.updateWorldMatrix(true, true);
  const box = new THREE.Box3().setFromObject(inner);
  const height = Math.max(0.001, box.max.y - box.min.y);
  const s = HH / height;
  inner.scale.setScalar(s);

  /* 树干贴地的脚印半径（世界单位，从树轴量）：地面上下 20 个单位这一段里，主干（含根趾）最远伸到哪儿。
     小岛上的落果要摆在脚印之外（demo/fruit-layout.js）——原先只按离树轴 10–26 摆，树一大整颗埋进树根里（2026-12-06）。
     直接量蒙皮出来的网格：根部外扩和根趾的形状都在 demo/wood.js 里，按公式重算一遍对不上 */
  let rootR = 0;
  {
    const pos0 = wood.parts[0].geometry.attributes.position;   /* 第 0 根是主干 */
    for (let i = 0; i < pos0.count; i++) {
      const y = pos0.getY(i) * s;
      if (y < -0.5 || y > 20) continue;                        /* 埋在地面以下的根趾尖不算 */
      rootR = Math.max(rootR, Math.hypot(pos0.getX(i), pos0.getZ(i)) * s);
    }
  }

  /* ---------- 果穗：每根枝的枝头挂一串果（世界坐标，挂在未缩放的 grp 上） ---------- */
  const pitch = bunchPitch(HH), spacing = bunchSpacing(HH);
  const baseV = new THREE.Vector3(base.x, base.y, base.z);
  /* 枝头与朝向（骨架原生单位）：taskId → 末点、末段水平方向 */
  const tips = new Map();
  for (const b of skeleton.branches) {
    const id = b.taskId.split('#')[0];
    if (tips.has(id)) continue;
    const secs = b.sections, last = secs[secs.length - 1].origin, prev = secs[Math.max(0, secs.length - 2)].origin;
    tips.set(id, { last, dir: new THREE.Vector3(last.x - prev.x, 0, last.z - prev.z) });
  }
  const berries = [], glows = [], beacons = [], clearBunch = [];
  let missing = 0;
  for (const br of layout.branches) {
    const t = tips.get(String(br.node.id));
    if (!t) { missing++; continue; }
    const n = br.berries.length, R = bunchRadius(n, pitch);
    const tipW = new THREE.Vector3(t.last.x * s, t.last.y * s, t.last.z * s).add(baseV);
    /* 果穗顺着枝条自己的方向探出去：兄弟枝各自的串往各自的方向长，互不压着 */
    const dir = t.dir.lengthSq() > 1e-8 ? t.dir.clone().normalize() : new THREE.Vector3(1, 0, 0);
    const centre = tipW.clone().addScaledVector(dir, R * .45);
    centre.y += R * .12;
    br.node.pos = tipW;
    br.node._r = Math.max(R, spacing * .6);
    if (!n) {
      /* 枝头没有果：只有「一个下级都没有的根」（空目标）才是光杆——枝头一点红光；
         纯粹的分叉容器（下级都各自有下级）枝头什么都不挂 */
      if (!(br.node.children || []).length) {
        const p = tipW.clone().addScaledVector(dir, spacing * .3);
        glows.push({ p: p, size: spacing * .9 });
        beacons.push({ x: p.x, z: p.z });
      }
      continue;
    }
    clearBunch.push({ x: (centre.x - base.x) / s, y: (centre.y - base.y) / s, z: (centre.z - base.z) / s,
      /* 净空只留果穗本身那么大：叶子不写深度，果永远画在叶子前面，不会被叶挡住——
         第一版多留了半个果距，结果外层枝段的叶簇几乎全被剔光 */
      r: (R * .95) / s });
    bunchSlots(n, pitch).forEach(function (sl, i) {
      const b = br.berries[i], r = Math.hypot(sl.x, sl.z), size = berrySize(spacing, b.node.hours, b.state);
      const p = new THREE.Vector3(centre.x + sl.x, centre.y + (R - r) * .10, centre.z + sl.z);
      b.node.pos = p; b.node._r = size * .5;
      berries.push({ p: p, node: b.node, state: b.state, size: size, cell: CELL[b.state] });
      if (berryGlows(b.state)) { glows.push({ p: p, node: b.node, size: size }); beacons.push({ x: p.x, z: p.z }); }
    });
  }
  if (missing) console.warn('[eztree] 有枝没找到骨架末梢:', missing);

  /* 冠层在缩放后挂载：坐标仍是骨架原生单位，随 inner 一起缩放。
     净空：果穗周围不生成叶片，冠层不盖住果。 */
  const clear = clearBunch;
  const canopy = buildCanopy(skeleton.branches, {
    seed: seed, distant: !!opts.distant, clear: clear, done: doneIds,
  });
  if (canopy) inner.add(canopy);

  /* 果层：点云 + 红光（全部树共用材质；世界坐标） */
  const layer = createBerryLayer(berries, glows);
  grp.add(layer.group);

  return {
    grp, _beacons: beacons, meshes, barkMat, dimMat,
    spec, skeleton: skeleton, decor: taskDecor,
    appRoot: opts.treeRoot || appRoot,
    berries: berries, layer: layer, canopy: canopy, berryCount: layout.berries, cards: layout.cards, H: HH, rootR: rootR,
  };
}
