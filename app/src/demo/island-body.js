/* ================= 岛体补完：岛底、崖壁、山体、石头、植被、树坑（2026-11-25）==================
   由 floatingIsland.js 在建造末尾调用，拿到闭包里的地形函数、贴图、材质和已经摆好的实例（ctx）。
   自己的随机数种子（mulberry32），不碰岛原有散布的随机序列；岛的大小、树坑、地形高度一律不动。
   - 崖壁：6 道断续的岩层棱、3 层岩台、草皮土沿、晶簇（夜里发微光）
   - 岛底：倒垂的石钟、岛底的晶簇
   - 山体：陡坡高处的裸岩、山脚的碎石
   - 石头：原来 30 颗一模一样的多面体换成三种带凹凸的形状，地上的几颗顶上长青苔
   - 植被：花换成带茎带瓣的、灌木和矮树、溪边的芦苇、蘑菇
   - 树坑：有树的坑下垫一圈土面
   这里的东西都是静态的（风摆走共用的 swayTime），所以对外只有两样：
   - env(dayK)：晶簇夜里发光
   - step(elapsed)：光晕的脉动和点的大小
   换下来的旧实例（花球、单一样的石头）由这里从岛上摘掉。 */
import { renderer, camera } from '../scene.js';
import { addInstSway } from './island-fx.js';
import { mulberry32 } from './core.js';

const TAU = Math.PI * 2;
const smoothstep = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
function angDiff(a, b) {
  let d = a - b;
  while (d > Math.PI) d -= TAU;
  while (d < -Math.PI) d += TAU;
  return d;
}

/* 把若干个「几何 + 矩阵 + 颜色」合成一个不带索引的几何（position / normal / uv / color）。
   调用方拿到后按需要重算法线（不带索引时算出来就是逐面的硬边）。 */
function mergeParts(THREE, parts) {
  const prepared = parts.map(p => ({ src: p.geo, geo: p.geo.index ? p.geo.toNonIndexed() : p.geo, matrix: p.matrix, color: p.color }));
  const total = prepared.reduce((a, p) => a + p.geo.attributes.position.count, 0);
  const pos = new Float32Array(total * 3), nor = new Float32Array(total * 3), col = new Float32Array(total * 3), uv = new Float32Array(total * 2);
  const nm = new THREE.Matrix3(), v = new THREE.Vector3();
  let o = 0;
  prepared.forEach(p => {
    const P = p.geo.attributes.position, N = p.geo.attributes.normal, U = p.geo.attributes.uv;
    nm.getNormalMatrix(p.matrix);
    for (let i = 0; i < P.count; i++, o++) {
      v.fromBufferAttribute(P, i).applyMatrix4(p.matrix);
      pos[o * 3] = v.x; pos[o * 3 + 1] = v.y; pos[o * 3 + 2] = v.z;
      v.fromBufferAttribute(N, i).applyMatrix3(nm).normalize();
      nor[o * 3] = v.x; nor[o * 3 + 1] = v.y; nor[o * 3 + 2] = v.z;
      col[o * 3] = p.color.r; col[o * 3 + 1] = p.color.g; col[o * 3 + 2] = p.color.b;
      if (U) { uv[o * 2] = U.getX(i); uv[o * 2 + 1] = U.getY(i); }
    }
    if (p.geo !== p.src) p.geo.dispose();
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return g;
}

/* 逐顶点起伏，但同一个位置上的顶点共用同一个系数——多面体的面是各存各的顶点，不合并会裂开 */
function lumpify(THREE, geo, rand, squash) {
  const P = geo.attributes.position, seen = new Map();
  const sy = 0.78 + rand() * 0.3;
  for (let i = 0; i < P.count; i++) {
    const key = P.getX(i).toFixed(3) + ',' + P.getY(i).toFixed(3) + ',' + P.getZ(i).toFixed(3);
    if (!seen.has(key)) seen.set(key, 0.8 + rand() * 0.42);
    const k = seen.get(key);
    P.setXYZ(i, P.getX(i) * k, P.getY(i) * k * (squash ? sy : 1), P.getZ(i) * k);
  }
  geo.computeVertexNormals();
  return geo;
}

/* 崖壁装饰的摆位（2026-11-30，用户：根有很多穿模）：岩台、倒垂的石钟、晶簇的落点单独算出来，谁先谁后都不用等。
   这里用自己的随机数（同一个种子），和下面 buildIslandBody 原来那几段取的是同一串数、同一个顺序——摆位和以前一模一样；
   buildIslandBody 照着这份摆，自己那条序列上照旧把这几个随机数取掉只是不用，后面山体、花草的位置一格不变。
   老根那一段（floatingIsland.js）拿同一份来避让：中等根不进岩台那一圈、根须不穿过岩台和石钟、岩台在粗根经过的地方不摆。
   岩层棱不取随机数，是参数化的：lipAt(θ, t) 给出 (θ, t) 处探出壁面多少（不在棱上就是 0）。 */
export function planCliffDecor(seed, fbm, riverEndTheta) {
  const rand = mulberry32(seed);
  const shelves = [];
  [[0.6, 30], [0.76, 30], [0.9, 30]].forEach(([t, n], row) => {
    for (let i = 0; i < n; i++) {
      const theta = (i / n) * TAU + row * 0.07 + (rand() - 0.5) * 0.12;
      const sx = 0.5 + rand() * 0.5, sy = 0.16 + rand() * 0.14, sz = 0.9 + rand() * 1.2;
      const color = Math.floor(rand() * 4);
      shelves.push({ theta, t, sx, sy, sz, color, row, reach: 0.25 + sx * 1.25 });   /* reach：探出壁面多远 */
    }
  });
  const stalactites = [];
  for (let i = 0; i < 5; i++) {
    const theta = (i / 5) * TAU + 0.5 + rand() * 0.5, t = 0.6 + rand() * 0.2;
    const sx = 0.75 + rand() * 0.45, sy = 1.7 + rand() * 1.6, sz = 0.75 + rand() * 0.45;
    stalactites.push({ theta, t, sx, sy, sz });
  }
  const crystals = [];
  for (let i = 0; i < 4; i++) {
    let theta;
    do { theta = rand() * TAU; } while (Math.abs(angDiff(theta, riverEndTheta)) < 0.5);
    crystals.push([theta, 0.3 + rand() * 0.24]);
  }
  for (let i = 0; i < 3; i++) crystals.push([rand() * TAU, 0.9 + rand() * 0.07]);
  /* 岩层棱：6 道，断续的（噪声低于门槛就断开），跌水口附近上半段让开 */
  const rows = [0.2, 0.33, 0.46, 0.59, 0.72, 0.86];
  const lipAt = (theta, t) => {
    let best = 0;
    for (let ri = 0; ri < rows.length; ri++) {
      const tr = rows[ri], d = Math.abs(t - tr);
      if (d > 0.1) continue;
      if (fbm(theta * 3.1 + ri * 5.7, ri * 1.3, 3) <= 0.42) continue;
      if (Math.abs(angDiff(theta, riverEndTheta)) < 0.13 && tr < 0.5) continue;
      const lip = 0.1 + 0.34 * fbm(theta * 6.5 + ri, ri * 2.2 + 3.0, 2);
      /* 棱的截面：下根 t + 0.016、外沿 t − 0.004（探出 lip）、上根 t − 0.022。离棱越近抬得越高，两侧 0.1 以内渐落回壁面 */
      const k = 1 - smoothstep(0.03, 0.1, d);
      best = Math.max(best, (lip + 0.1) * k);
    }
    return best;
  };
  return { shelves, stalactites, crystals, rows, lipAt };
}

export function buildIslandBody(ctx) {
  const {
    THREE, mainGroup, seed, cliffPoint, rimRadius, heightAt, slopeAt, riverDist, riverSamples, riverWidths, waterHeights,
    riverEndTheta, fbm, noise2, rockTexture, grassTexture, barkTexture, soilTexture, boulderGeo, boulderMat, mossGeo, mossMat,
    contactShadowTexture, boulders, flowers, grassCardGeometry, grassCardMaterial, slots, swayTime
  } = ctx;
  const rand = mulberry32(seed);
  const lin = c => new THREE.Color(c).convertSRGBToLinear();       /* 实例颜色和顶点颜色都得是线性的 */
  const grey = [0x7d766d, 0x69635a, 0x91887a, 0x57524c].map(lin);
  const dummy = new THREE.Object3D();
  const v = new THREE.Vector3();
  const m4 = new THREE.Matrix4(), q4 = new THREE.Quaternion(), pv = new THREE.Vector3(), sv = new THREE.Vector3();
  const UP = new THREE.Vector3(0, 1, 0), DOWN = new THREE.Vector3(0, -1, 0);
  const occupied = slots.filter(p => p.occupied);

  /* 岩台、石钟、晶簇的摆位（2026-11-30）：从 planCliffDecor 来——老根那一段拿的是同一份，根照着它让 */
  const decor = planCliffDecor(seed, fbm, riverEndTheta);
  /* 粗根的轴线（ctx.trunkAxis，老根那一段给的）：岩台、石钟在粗根经过的地方不摆 */
  const trunkAxis = ctx.trunkAxis || [];

  /* ---------- 崖壁上的岩层棱 ---------- */
  /* 一道道探出壁面的窄棱：断续的（噪声低于门槛就断开），跌水口附近上半段让开，不戳穿水帘。 */
  {
    const pos = [], col = [], uvs = [];
    const rows = [0.2, 0.33, 0.46, 0.59, 0.72, 0.86], segs = 320;
    const p = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()];
    const push = (w, g, u, vv) => { pos.push(w.x, w.y, w.z); col.push(g.r, g.g, g.b); uvs.push(u, vv); };
    const tri = (a, b, c, g, u) => { push(a, g, u, 0); push(b, g, u, 1); push(c, g, u + 0.2, 0.5); };
    rows.forEach((t, ri) => {
      let prev = null;
      for (let j = 0; j <= segs; j++) {
        const theta = (j / segs) * TAU;
        const on = j < segs && fbm(theta * 3.1 + ri * 5.7, ri * 1.3, 3) > 0.42
          && !(Math.abs(angDiff(theta, riverEndTheta)) < 0.13 && t < 0.5);
        if (!on) { prev = null; continue; }
        const lip = 0.1 + 0.34 * fbm(theta * 6.5 + ri, ri * 2.2 + 3.0, 2);
        const rx = Math.cos(theta), rz = Math.sin(theta);
        cliffPoint(theta, t + 0.016, p[0]);                         /* 棱的根（下） */
        cliffPoint(theta, t - 0.004, p[1]);                         /* 棱的外沿：往壁外推出 lip */
        p[1].x += rx * lip; p[1].z += rz * lip; p[1].y += 0.03;
        cliffPoint(theta, t - 0.022, p[2]);                         /* 棱的根（上） */
        const g = grey[(ri + 1) % grey.length].clone().multiplyScalar(0.86 + 0.28 * fbm(theta * 11 + ri, 2.5, 2));
        if (prev) {
          const u = theta * 8;
          tri(prev[0], p[0], prev[1], g, u); tri(prev[1], p[0], p[1], g, u);
          tri(prev[1], p[1], prev[2], g, u); tri(prev[2], p[1], p[2], g, u);
        }
        prev = [p[0].clone(), p[1].clone(), p[2].clone()];
      }
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, map: rockTexture, roughness: 1, flatShading: true, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mainGroup.add(mesh);
  }

  /* ---------- 岩台：下半截崖壁上三层外伸的石台 ---------- */
  {
    const shelves = new THREE.InstancedMesh(boulderGeo, boulderMat, 90);
    for (let i = 0; i < 450; i++) rand();                  /* 岩台的摆位改从 decor 来；这几个随机数照旧取掉只是不用 */
    /* 粗根经过的地方不摆岩台（2026-11-30）：石台探出来半个到一个多岛的单位，粗根压在它上面，石台从根的两侧戳出来，像一根根矛。
       ctx.trunkAxis 是粗根轴线上的点（岛的单位坐标）和半径；石台的三个点（中点、两头）有一个落在某条粗根的范围里就不摆。
       随机数照旧取，不摆的缩成 0（实例数不变，后面山体、花草的位置不受影响） */
    let k = 0;
    decor.shelves.forEach(sh => {
      cliffPoint(sh.theta, sh.t, v);
      const ox = Math.cos(sh.theta), oz = Math.sin(sh.theta), tx = -oz, tz = ox;
      let clear = true;
      for (const f of [-0.5, 0, 0.5]) {
        const px = v.x + ox * 0.25 + tx * sh.sz * f, pz = v.z + oz * 0.25 + tz * sh.sz * f;
        for (const a of trunkAxis) if (Math.hypot(a.x - px, a.y - v.y, a.z - pz) < a.r * 1.15 + 0.15) { clear = false; break; }
        if (!clear) break;
      }
      dummy.position.set(v.x + ox * 0.25, v.y, v.z + oz * 0.25);
      dummy.rotation.set(0, -sh.theta, 0);                 /* 长边顺着崖壁 */
      dummy.scale.set(clear ? sh.sx : 0, clear ? sh.sy : 0, clear ? sh.sz : 0);
      dummy.updateMatrix();
      shelves.setMatrixAt(k, dummy.matrix);
      shelves.setColorAt(k, grey[sh.color]);
      k++;
    });
    if (shelves.instanceColor) shelves.instanceColor.needsUpdate = true;
    shelves.receiveShadow = true;
    mainGroup.add(shelves);
  }

  /* ---------- 倒垂的石钟 ---------- */
  {
    const base = new THREE.ConeGeometry(1, 1, 7, 3);
    base.rotateX(Math.PI);
    base.translate(0, -0.5, 0);                           /* 底在 y=0，尖在 y=-1 */
    const parts = [];
    /* 2026-11-29（用户：岛底要的是老树根、古色古香）：原先是 11 根又长又尖的，挤在岛底最尖上，像一圈刺，把根尾挡住了、
       也把老树根的气氛冲掉了。现在 5 根，短而钝，挪到岛底的侧面上，岛底最尖那一点让给根尾。随机数是本模块自己的，随便改 */
    for (let i = 0; i < 25; i++) rand();                   /* 石钟的摆位改从 decor 来（同上） */
    decor.stalactites.forEach((st, i) => {
      const theta = st.theta, t = st.t;
      cliffPoint(theta, t, v);
      /* 粗根就在近旁的不摆：石钟的根被粗根埋掉半截，尖从根底下戳出来 */
      let clear = true;
      for (const a of trunkAxis) if (Math.hypot(a.x - v.x, a.y - v.y, a.z - v.z) < a.r + st.sx * 1.2 + 0.2) { clear = false; break; }
      const g = base.clone(), P = g.attributes.position;
      for (let k = 0; k < P.count; k++) {
        const x = P.getX(k), y = P.getY(k), z = P.getZ(k);
        if (Math.hypot(x, z) < 0.01) continue;
        const n = 0.75 + 0.5 * noise2(theta * 9 + x * 3 + i, y * 2.5 + z * 3);
        P.setXYZ(k, x * n, y, z * n);
      }
      const dir = new THREE.Vector3(Math.cos(theta) * 0.35, -1, Math.sin(theta) * 0.35).normalize();
      q4.setFromUnitVectors(DOWN, dir);
      const m = new THREE.Matrix4().compose(new THREE.Vector3(v.x, v.y + 0.3, v.z), q4, new THREE.Vector3(clear ? st.sx : 0, clear ? st.sy : 0, clear ? st.sz : 0));   /* 原先 0.45–1.05 × 2.6–6.2：又细又长 */
      parts.push({ geo: g, matrix: m, color: grey[i % 3] });
    });
    base.dispose();
    const geo = mergeParts(THREE, parts);
    geo.computeVertexNormals();
    parts.forEach(p => p.geo.dispose());
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, map: rockTexture, roughness: 1, flatShading: true });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mainGroup.add(mesh);
  }

  /* ---------- 晶簇：崖壁 4 簇（让开跌水口）+ 岛底 3 簇；夜里发青蓝微光 ---------- */
  const crystalMat = new THREE.MeshStandardMaterial({
    vertexColors: true, roughness: 0.25, metalness: 0.1, flatShading: true,
    emissive: lin(0x35d6e6), emissiveIntensity: 0.3
  });
  const glowUniforms = { uTime: { value: 0 }, uScale: { value: 700 }, uOpacity: { value: 0 } };
  {
    const shard = new THREE.ConeGeometry(1, 1, 6, 1);
    shard.translate(0, 0.5, 0);                           /* 底在 y=0，尖朝上 */
    const teal = [0x35d6e6, 0x2bb8c9, 0x8feef5, 0x1f9fb0].map(lin);
    const sites = [];
    for (let i = 0; i < 4; i++) {
      let theta;
      do { theta = rand() * TAU; } while (Math.abs(angDiff(theta, riverEndTheta)) < 0.5);
      sites.push([theta, 0.3 + rand() * 0.24]);
    }
    for (let i = 0; i < 3; i++) sites.push([rand() * TAU, 0.9 + rand() * 0.07]);
    const parts = [], centers = [];
    sites.forEach(([theta, t]) => {
      cliffPoint(theta, t, v);
      const rx = Math.cos(theta), rz = Math.sin(theta);
      centers.push(v.x + rx * 0.6, v.y - 0.2, v.z + rz * 0.6);
      const n = 3 + Math.floor(rand() * 3);
      for (let k = 0; k < n; k++) {
        const dir = new THREE.Vector3(rx + (rand() - 0.5) * 0.6, -0.1 + (rand() - 0.5) * 0.6 - (t > 0.85 ? 0.9 : 0), rz + (rand() - 0.5) * 0.6).normalize();
        q4.setFromUnitVectors(UP, dir);
        const m = new THREE.Matrix4().compose(
          new THREE.Vector3(v.x + rx * 0.12 + (rand() - 0.5) * 0.5, v.y + (rand() - 0.5) * 0.4, v.z + rz * 0.12 + (rand() - 0.5) * 0.5), q4,
          new THREE.Vector3(0.14 + rand() * 0.2, 0.7 + rand() * 1.6, 0.14 + rand() * 0.2));
        parts.push({ geo: shard, matrix: m, color: teal[Math.floor(rand() * teal.length)] });
      }
    });
    shard.dispose();
    const geo = mergeParts(THREE, parts);
    geo.computeVertexNormals();
    const mesh = new THREE.Mesh(geo, crystalMat);
    mainGroup.add(mesh);
    /* 光晕：一组加色的点，各自慢慢脉动 */
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(centers, 3));
    g.setAttribute('aSize', new THREE.Float32BufferAttribute(centers.map(() => 3.2 + rand() * 2.2), 1));
    const gm = new THREE.ShaderMaterial({
      uniforms: glowUniforms, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      vertexShader: `
        uniform float uTime; uniform float uScale; attribute float aSize; varying float vA;
        void main(){
          vec4 mv = modelViewMatrix * vec4(position, 1.0);
          vA = 0.7 + 0.3 * sin(uTime * 1.3 + position.x * 3.0 + position.z * 2.0);
          gl_PointSize = aSize * uScale / max(1.0, -mv.z);
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: `
        uniform float uOpacity; varying float vA;
        void main(){
          float d = length(gl_PointCoord - 0.5) * 2.0;
          float a = smoothstep(1.0, 0.0, d); a *= a;
          gl_FragColor = vec4(vec3(0.25, 0.85, 0.95) * a * vA * uOpacity, a * vA * uOpacity);
        }`
    });
    const glow = new THREE.Points(g, gm);
    glow.frustumCulled = false;
    mainGroup.add(glow);
  }

  /* ---------- 草皮土沿：岛边外翻的一圈，草色渐变到土色，盖住草地和崖壁的接缝 ---------- */
  {
    const pos = [], col = [], uvs = [], idx = [];
    const segs = 320;
    const grassC = lin(0x5f7e48), soilC = lin(0x655b3b), soilD = lin(0x46402c);      /* 草色跟着 2026-11-28 的调色走（原 0x4f8a2a） */
    for (let j = 0; j <= segs; j++) {
      const theta = (j / segs) * TAU, rr = rimRadius(theta), rx = Math.cos(theta), rz = Math.sin(theta);
      const rimY = heightAt(rx * rr, rz * rr);
      const wob = 0.004 * fbm(theta * 9, 1.5, 2);
      /* 土沿时厚时薄，有的地方几乎没有——草直接接到石头上（2026-11-29）。原先是一圈厚薄一律的 0.36，像蛋糕的夹心 */
      const soilK = smoothstep(0.3, 0.55, fbm(theta * 5.0 + 11.0, 2.5, 3)), thick = 0.05 + 0.34 * soilK;
      [[0.998, 0, grassC, 0], [1.012 + wob, thick * 0.4, soilC, 0.55], [1.018 + wob * 1.5, thick, soilD, 1]].forEach(([k, drop, c, vv], qi) => {
        pos.push(rx * rr * k, rimY - drop, rz * rr * k);
        const cc = c.clone().multiplyScalar(0.9 + 0.2 * fbm(theta * 13 + qi, qi * 3, 2));
        col.push(cc.r, cc.g, cc.b);
        uvs.push(theta * 9, vv);
      });
      if (j < segs) {
        const a = j * 3, b = a + 3;
        idx.push(a, b, a + 1, b, b + 1, a + 1, a + 1, b + 1, a + 2, b + 1, b + 2, a + 2);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const mat = new THREE.MeshStandardMaterial({ vertexColors: true, map: grassTexture, roughness: 1, side: THREE.DoubleSide });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mainGroup.add(mesh);
  }

  /* ---------- 山体：陡坡高处的裸岩 + 山脚的碎石 ---------- */
  {
    const normalAt = (x, z) => {
      const e = 0.6;
      return new THREE.Vector3(heightAt(x - e, z) - heightAt(x + e, z), 2 * e, heightAt(x, z - e) - heightAt(x, z + e)).normalize();
    };
    const place = (mesh, n, test, size, embed, align) => {
      let k = 0, tries = 0;
      while (k < n && tries < 20000) {
        tries++;
        const theta = rand() * TAU, rr = Math.sqrt(rand()) * rimRadius(theta) * 0.86;
        const x = Math.cos(theta) * rr, z = Math.sin(theta) * rr, h = heightAt(x, z);
        if (!test(h, slopeAt(x, z))) continue;
        const s = size();
        dummy.position.set(x, h + (align ? -s[1] * 0.3 : embed), z);
        if (align) {
          dummy.quaternion.setFromUnitVectors(UP, normalAt(x, z));
          dummy.rotateY(rand() * TAU);
          dummy.rotateX((rand() - 0.5) * 0.3);
        } else {
          dummy.rotation.set((rand() - 0.5) * 0.8, rand() * TAU, (rand() - 0.5) * 0.8);
        }
        dummy.scale.set(s[0], s[1], s[2]);
        dummy.updateMatrix();
        mesh.setMatrixAt(k, dummy.matrix);
        mesh.setColorAt(k, grey[Math.floor(rand() * grey.length)]);
        k++;
      }
      mesh.count = k;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mainGroup.add(mesh);
    };
    place(new THREE.InstancedMesh(boulderGeo, boulderMat, 40), 40, (h, s) => h > 8.5 && s > 0.55,
      () => { const s = 0.6 + rand() * 1.1; return [s * (0.9 + rand() * 0.6), s * (0.38 + rand() * 0.25), s * (0.9 + rand() * 0.6)]; }, 0, true);
    place(new THREE.InstancedMesh(boulderGeo, boulderMat, 160), 160, (h, s) => h > 5.5 && h < 10.5 && s > 0.3,
      () => { const s = 0.22 + rand() * 0.4; return [s, s * 0.7, s]; }, 0.02);
  }

  /* ---------- 圆石：30 颗换成三种带凹凸的形状；地上 8 颗顶上长青苔 ---------- */
  const groundBoulders = [];
  {
    const saved = [];
    for (let i = 0; i < boulders.count; i++) {
      boulders.getMatrixAt(i, m4);
      m4.decompose(pv, q4, sv);
      const ic = boulders.instanceColor;
      saved.push({ p: pv.clone(), q: q4.clone(), s: sv.clone(), c: ic ? new THREE.Color(ic.getX(i), ic.getY(i), ic.getZ(i)) : new THREE.Color(1, 1, 1) });
      if (i < 8) groundBoulders.push({ x: pv.x, y: pv.y, z: pv.z, s: sv.clone() });
    }
    mainGroup.remove(boulders);
    const groups = [[], [], []];
    saved.forEach((b, i) => groups[i % 3].push(b));
    groups.forEach((list, gi) => {
      const geo = lumpify(THREE, new THREE.DodecahedronGeometry(1, 1), rand, gi === 1);
      const mesh = new THREE.InstancedMesh(geo, boulderMat, Math.max(1, list.length));
      list.forEach((b, i) => {
        m4.compose(b.p, b.q, b.s);
        mesh.setMatrixAt(i, m4);
        mesh.setColorAt(i, b.c);
      });
      mesh.count = list.length;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mainGroup.add(mesh);
    });
    const caps = [];
    groundBoulders.forEach(b => {
      const n = 2 + (caps.length % 2);
      for (let k = 0; k < n; k++) caps.push(b);
    });
    const moss = new THREE.InstancedMesh(mossGeo, mossMat, Math.max(1, caps.length));
    const mossTint = [0x4e7c33, 0x5d8f3a, 0x406b2b, 0x6b9c45].map(lin);
    caps.forEach((b, i) => {
      dummy.position.set(b.x + (rand() - 0.5) * b.s.x * 0.9, b.y + b.s.y * 0.42, b.z + (rand() - 0.5) * b.s.z * 0.9);
      dummy.rotation.set(0, rand() * TAU, 0);
      dummy.scale.set(b.s.x * (0.4 + rand() * 0.3), b.s.y * 0.16, b.s.z * (0.4 + rand() * 0.3));
      dummy.updateMatrix();
      moss.setMatrixAt(i, dummy.matrix);
      moss.setColorAt(i, mossTint[Math.floor(rand() * mossTint.length)]);
    });
    moss.count = caps.length;
    if (moss.instanceColor) moss.instanceColor.needsUpdate = true;
    moss.receiveShadow = true;
    mainGroup.add(moss);
  }

  /* ---------- 花：300 朵球换成带茎、带瓣、带花心的（位置沿用）---------- */
  /* 茎和花头是两组实例，风摆的相位、幅度一样——茎顶和花头才不会分家。 */
  {
    const items = [];
    for (let i = 0; i < flowers.count; i++) {
      flowers.getMatrixAt(i, m4);
      const ic = flowers.instanceColor;
      items.push({ x: m4.elements[12], z: m4.elements[14], c: ic ? new THREE.Color(ic.getX(i), ic.getY(i), ic.getZ(i)) : new THREE.Color(1, 1, 1) });
    }
    mainGroup.remove(flowers);
    const n = items.length;
    const stemGeo = new THREE.CylinderGeometry(0.02, 0.032, 1, 4, 1, true);
    stemGeo.translate(0, 0.5, 0);
    const su = stemGeo.attributes.uv, stemWt = new Float32Array(su.count);
    for (let i = 0; i < su.count; i++) stemWt[i] = su.getY(i);
    stemGeo.setAttribute('aWt', new THREE.BufferAttribute(stemWt, 1));
    const headGeo = (() => {
      const pos = [], col = [], idx = [];
      const yellow = lin(0xffd24a);
      for (let k = 0; k < 5; k++) {
        const a = (k / 5) * TAU + 0.3, ca = Math.cos(a), sa = Math.sin(a), px = -sa, pz = ca;
        const b = pos.length / 3;
        pos.push(ca * 0.04 - px * 0.035, 0, sa * 0.04 - pz * 0.035, ca * 0.04 + px * 0.035, 0, sa * 0.04 + pz * 0.035,
          ca * 0.25 + px * 0.085, -0.025, sa * 0.25 + pz * 0.085, ca * 0.25 - px * 0.085, -0.025, sa * 0.25 - pz * 0.085);
        for (let q = 0; q < 4; q++) col.push(1, 1, 1);
        idx.push(b, b + 1, b + 2, b, b + 2, b + 3);
      }
      const ball = new THREE.SphereGeometry(0.06, 6, 3, 0, TAU, 0, Math.PI / 2), b = pos.length / 3, P = ball.attributes.position;
      for (let i = 0; i < P.count; i++) { pos.push(P.getX(i), P.getY(i) + 0.01, P.getZ(i)); col.push(yellow.r, yellow.g, yellow.b); }
      for (let i = 0; i < ball.index.count; i++) idx.push(b + ball.index.getX(i));
      ball.dispose();
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      return g;
    })();
    headGeo.setAttribute('aWt', new THREE.BufferAttribute(new Float32Array(headGeo.attributes.position.count).fill(1), 1));
    const phases = new Float32Array(n);
    const stemMat = new THREE.MeshStandardMaterial({ color: 0x4f7a2e, roughness: 0.9, side: THREE.DoubleSide });
    const headMat = new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.7, side: THREE.DoubleSide, envMapIntensity: 0.4 });
    addInstSway(stemMat, swayTime, 0.05);
    addInstSway(headMat, swayTime, 0.05);
    const stems = new THREE.InstancedMesh(stemGeo, stemMat, Math.max(1, n));
    const heads = new THREE.InstancedMesh(headGeo, headMat, Math.max(1, n));
    items.forEach((it, i) => {
      const base = heightAt(it.x, it.z) - 0.02, len = 0.3 + rand() * 0.3, hs = 0.62 + rand() * 0.42;
      phases[i] = it.x * 0.21 + it.z * 0.17 + rand() * 0.8;
      dummy.rotation.set(0, 0, 0);
      dummy.position.set(it.x, base, it.z);
      dummy.scale.set(1, len, 1);
      dummy.updateMatrix();
      stems.setMatrixAt(i, dummy.matrix);
      dummy.position.set(it.x, base + len, it.z);
      dummy.scale.setScalar(hs);
      dummy.updateMatrix();
      heads.setMatrixAt(i, dummy.matrix);
      heads.setColorAt(i, it.c);
    });
    stemGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(phases, 1));
    headGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(phases.slice(), 1));
    stems.count = heads.count = n;
    if (heads.instanceColor) heads.instanceColor.needsUpdate = true;
    heads.receiveShadow = true;
    mainGroup.add(stems, heads);
  }

  /* ---------- 灌木 8 丛 + 矮树 3 棵 ---------- */
  /* 避开溪流、陡坡、高山、所有树坑和岛边；总高不到 100 个世界单位（任务树 440 起），不长果。 */
  {
    const sites = [];
    let tries = 0;
    while (sites.length < 11 && tries < 6000) {
      tries++;
      const theta = rand() * TAU, rr = Math.sqrt(rand()) * rimRadius(theta) * 0.78;
      const x = Math.cos(theta) * rr, z = Math.sin(theta) * rr, h = heightAt(x, z);
      if (riverDist(x, z) < 3.2 || h > 7.5 || h < 0.9 || slopeAt(x, z) > 0.6) continue;
      if (slots.some(p => Math.hypot(x - p.x, z - p.z) < 3.6)) continue;
      if (sites.some(s => Math.hypot(x - s.x, z - s.z) < 3.0)) continue;
      sites.push({ x, z, h, sapling: sites.length < 3 });
    }
    const trunkGeo = new THREE.CylinderGeometry(0.6, 1, 1, 6);
    trunkGeo.translate(0, 0.5, 0);
    const tu = trunkGeo.attributes.uv, trunkWt = new Float32Array(tu.count);
    for (let i = 0; i < tu.count; i++) trunkWt[i] = tu.getY(i) * tu.getY(i);
    trunkGeo.setAttribute('aWt', new THREE.BufferAttribute(trunkWt, 1));
    const blobGeo = lumpify(THREE, new THREE.IcosahedronGeometry(1, 1), rand, false);
    const bp = blobGeo.attributes.position, blobWt = new Float32Array(bp.count);
    for (let i = 0; i < bp.count; i++) blobWt[i] = 0.6 + 0.2 * (bp.getY(i) + 1);
    blobGeo.setAttribute('aWt', new THREE.BufferAttribute(blobWt, 1));
    const trunkMat = new THREE.MeshStandardMaterial({ map: barkTexture, color: 0x8a6a4a, roughness: 1 });
    const blobMat = new THREE.MeshStandardMaterial({ roughness: 0.95, flatShading: true, envMapIntensity: 0.3 });
    addInstSway(trunkMat, swayTime, 0.03);
    addInstSway(blobMat, swayTime, 0.025);
    const greens = [0x2e6a22, 0x3a7a2a, 0x275a1c, 0x478a30].map(lin);
    const trunkList = [], blobList = [];
    sites.forEach((s, si) => {
      const trunkLen = s.sapling ? 1.3 + rand() * 0.4 : 0.45 + rand() * 0.25;
      trunkList.push({ x: s.x, y: s.h - 0.05, z: s.z, r: s.sapling ? 0.09 : 0.07, len: trunkLen, ph: si * 2.39996 });
      /* 矮树：枝头一团；灌木：先在中心堆几团，再沿外圈补一圈小团——远看是蓬松的一丛，不是一颗球 */
      const ring = s.sapling ? 0 : 7;
      const nb = (s.sapling ? 3 : 5) + Math.floor(rand() * 2);
      for (let k = 0; k < nb + ring; k++) {
        const outer = k >= nb;
        const a = s.sapling ? rand() * TAU : outer ? ((k - nb) / ring) * TAU + rand() * 0.5 : rand() * TAU;
        const d = s.sapling ? 0.2 + rand() * 0.2 : outer ? 0.55 + rand() * 0.25 : 0.1 + rand() * 0.35;
        const r = s.sapling ? 0.42 + rand() * 0.2 : outer ? 0.26 + rand() * 0.14 : 0.32 + rand() * 0.2;
        const y = s.sapling ? trunkLen - 0.15 + (rand() - 0.5) * 0.3 : outer ? 0.3 + rand() * 0.2 : 0.42 + rand() * 0.45;
        blobList.push({ x: s.x + Math.cos(a) * d, y: s.h + y, z: s.z + Math.sin(a) * d, r, ph: si * 2.39996 + k });
      }
    });
    const fill = (geo, mat, list, each) => {
      const mesh = new THREE.InstancedMesh(geo, mat, Math.max(1, list.length));
      list.forEach((b, i) => {
        each(b);
        dummy.updateMatrix();
        mesh.setMatrixAt(i, dummy.matrix);
        mesh.setColorAt(i, greens[Math.floor(rand() * greens.length)]);
        return i;
      });
      geo.setAttribute('aPh', new THREE.InstancedBufferAttribute(new Float32Array(list.map(b => b.ph)), 1));
      mesh.count = list.length;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mainGroup.add(mesh);
      return mesh;
    };
    fill(trunkGeo, trunkMat, trunkList, b => {
      dummy.position.set(b.x, b.y, b.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(b.r, b.len, b.r);
    });
    fill(blobGeo, blobMat, blobList, b => {
      dummy.position.set(b.x, b.y, b.z);
      dummy.rotation.set(0, b.ph * 3.1, 0);
      dummy.scale.set(b.r * 1.15, b.r * 0.85, b.r * 1.15);
    });
    /* 脚下的接触阴影：岛原来那张接触阴影的网格在建灌木之前就合好了，这里自己出一小张 */
    const shadowGeo = new THREE.CircleGeometry(1, 16);
    shadowGeo.rotateX(-Math.PI / 2);
    const shadowMat = new THREE.MeshBasicMaterial({
      map: contactShadowTexture, transparent: true, opacity: 0.5, depthWrite: false, toneMapped: false, side: THREE.DoubleSide
    });
    const shadows = new THREE.InstancedMesh(shadowGeo, shadowMat, Math.max(1, sites.length));
    sites.forEach((s, i) => {
      const r = s.sapling ? 1.3 : 1.5;
      dummy.position.set(s.x, s.h + 0.035, s.z);
      dummy.rotation.set(0, 0, 0);
      dummy.scale.set(r, 1, r);
      dummy.updateMatrix();
      shadows.setMatrixAt(i, dummy.matrix);
    });
    shadows.count = sites.length;
    mainGroup.add(shadows);
  }

  /* ---------- 芦苇：溪边 220 丛，又高又细，和草共用材质（风摆、风浪、云影自动带上）---------- */
  {
    const geo = grassCardGeometry.clone();
    const reeds = new THREE.InstancedMesh(geo, grassCardMaterial, 220);
    const phases = new Float32Array(220), tint = new THREE.Color();
    let k = 0, tries = 0;
    while (k < 220 && tries < 6000) {
      tries++;
      const i = 8 + Math.floor(rand() * (riverSamples.length - 16));
      const p = riverSamples[i], t = riverTangent(i);
      const side = rand() < 0.5 ? -1 : 1;
      const w = riverWidths[i] * 0.5 + 0.15 + rand() * 0.45;
      const x = p.x + -t[1] * w * side + (rand() - 0.5) * 0.4, z = p.z + t[0] * w * side + (rand() - 0.5) * 0.4;
      /* 让开有树的坑（2026-12-06）：河岸贴着中心的树坑，岸边的芦苇长在大树贴地的外扩和根趾里。坑半径 1.9 = 根趾的尖 */
      if (slots.some(p => p.occupied && Math.hypot(x - p.x, z - p.z) < 1.9)) continue;
      const h = heightAt(x, z);
      if (Math.abs(h - waterHeights[i]) > 0.9) continue;
      dummy.position.set(x, h - 0.08, z);
      dummy.rotation.set(0, rand() * TAU, 0);
      dummy.scale.set(0.22 + rand() * 0.08, 1.3 + rand() * 0.6, 0.22 + rand() * 0.08);
      dummy.updateMatrix();
      reeds.setMatrixAt(k, dummy.matrix);
      tint.setRGB(0.92, 1.0, 0.7).multiplyScalar(0.9 + rand() * 0.2);
      reeds.setColorAt(k, tint);
      phases[k] = x * 0.15 + z * 0.12 + rand() * 0.7;
      k++;
    }
    geo.setAttribute('aPh', new THREE.InstancedBufferAttribute(phases, 1));
    reeds.count = k;
    if (reeds.instanceColor) reeds.instanceColor.needsUpdate = true;
    reeds.receiveShadow = true;
    mainGroup.add(reeds);
  }
  function riverTangent(i) {
    const a = riverSamples[Math.max(0, i - 1)], b = riverSamples[Math.min(riverSamples.length - 1, i + 1)];
    const dx = b.x - a.x, dz = b.z - a.z, len = Math.hypot(dx, dz) || 1;
    return [dx / len, dz / len];
  }

  /* ---------- 蘑菇 60 朵：地上的圆石旁、有树的坑外沿 ---------- */
  {
    const spots = [];
    groundBoulders.forEach(b => {
      for (let k = 0; k < 5; k++) {
        const a = rand() * TAU, d = (0.9 + rand() * 0.8) * Math.max(b.s.x, b.s.z);
        spots.push({ x: b.x + Math.cos(a) * d, z: b.z + Math.sin(a) * d });
      }
    });
    occupied.forEach(p => {
      for (let k = 0; k < Math.ceil(20 / Math.max(1, occupied.length)); k++) {
        const a = rand() * TAU, d = p.r * (1.1 + rand() * 0.25);
        spots.push({ x: p.x + Math.cos(a) * d, z: p.z + Math.sin(a) * d });
      }
    });
    const capGeo = new THREE.SphereGeometry(1, 8, 4, 0, TAU, 0, Math.PI / 2);
    const stemGeo = new THREE.CylinderGeometry(0.28, 0.36, 1, 5);
    stemGeo.translate(0, 0.5, 0);
    const capMat = new THREE.MeshStandardMaterial({ roughness: 0.6 });
    const stemMat = new THREE.MeshStandardMaterial({ color: 0xe9dcc0, roughness: 0.9 });
    const caps = new THREE.InstancedMesh(capGeo, capMat, Math.max(1, spots.length));
    const stems = new THREE.InstancedMesh(stemGeo, stemMat, Math.max(1, spots.length));
    const capPalette = [0xd9583b, 0xe8d9b8, 0xc9772e, 0xf0e6d2].map(lin);
    spots.forEach((s, i) => {
      const y = heightAt(s.x, s.z), cr = 0.1 + rand() * 0.1, sh = 0.14 + rand() * 0.16;
      dummy.rotation.set(0, 0, 0);
      dummy.position.set(s.x, y - 0.02, s.z);
      dummy.scale.set(cr, sh, cr);
      dummy.updateMatrix();
      stems.setMatrixAt(i, dummy.matrix);
      dummy.position.set(s.x, y - 0.02 + sh - cr * 0.15, s.z);
      dummy.scale.set(cr, cr * 0.7, cr);
      dummy.updateMatrix();
      caps.setMatrixAt(i, dummy.matrix);
      caps.setColorAt(i, capPalette[Math.floor(rand() * capPalette.length)]);
    });
    caps.count = stems.count = spots.length;
    if (caps.instanceColor) caps.instanceColor.needsUpdate = true;
    caps.castShadow = true;
    mainGroup.add(caps, stems);
  }

  /* ---------- 树坑土面：有树的坑下垫一圈带柔和边缘的土色圆面 ---------- */
  /* 圆面跟着地形起伏（坑的平整区边上还有一点坡），边缘的透明度写在顶点颜色里。 */
  {
    const pos = [], col = [], uvs = [], idx = [];
    const rings = [0, 0.4, 0.75, 1], segs = 36;
    occupied.forEach(p => {
      const R = p.r * 0.68, base = pos.length / 3;
      const tint = lin(0x7d6740).multiplyScalar(0.9 + rand() * 0.2);
      rings.forEach((f, ri) => {
        for (let j = 0; j < segs; j++) {
          const theta = (j / segs) * TAU;
          const wob = ri === rings.length - 1 ? 0.86 + 0.2 * fbm(theta * 2.3 + p.x, p.z * 0.7, 2) : 1;
          const x = p.x + Math.cos(theta) * R * f * wob, z = p.z + Math.sin(theta) * R * f * wob;
          pos.push(x, heightAt(x, z) + 0.035, z);
          const shade = 0.86 + 0.2 * fbm(x * 1.3 + 3.0, z * 1.3, 2);
          col.push(tint.r * shade, tint.g * shade, tint.b * shade, ri === 3 ? 0 : ri === 2 ? 0.85 : 1);
          uvs.push((x - p.x) / R * 2.6 + 0.5, (z - p.z) / R * 2.6 + 0.5);
          if (ri > 0 && j < segs) {
            const a = base + ri * segs + j, b = base + ri * segs + (j + 1) % segs, c = a - segs, d = b - segs;
            if (ri === 1) idx.push(c, b, a);          /* 这个绕向法线朝上 */
            else idx.push(c, b, a, c, d, b);
          }
        }
      });
    });
    if (pos.length) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 4));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
      geo.setIndex(idx);
      geo.computeVertexNormals();
      const mat = new THREE.MeshStandardMaterial({ vertexColors: true, map: soilTexture, roughness: 1, transparent: true, depthWrite: false });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.renderOrder = 1;
      mesh.receiveShadow = true;
      mainGroup.add(mesh);
    }
  }

  function step(elapsed) {
    glowUniforms.uTime.value = elapsed;
    glowUniforms.uScale.value = renderer.domElement.height / (2 * Math.tan(camera.fov * Math.PI / 360));
  }
  /* 随天光：夜里晶簇亮起来（dayK 1 = 正午、约 0.13 = 夜里） */
  function env(dayK) {
    const night = 1 - smoothstep(0.15, 0.7, dayK);
    crystalMat.emissiveIntensity = 0.3 + 2.2 * night;
    glowUniforms.uOpacity.value = night * night;
  }
  return { step, env };
}
