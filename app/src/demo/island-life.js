/* ================= 岛上的小生命（2026-11-25）==================
   由 floatingIsland.js 在建造末尾调用，拿到闭包里的地形 / 花丛 / 树坑等（ctx）。
   自己的随机数种子（mulberry32），不碰岛原有散布的随机序列。
   这里能动的东西都是「一组实例 + 顶点着色器」：每帧只写时间，CPU 只算少量的矩阵。
   - 鸟：一组实例，翅膀在顶点着色器里扇（原先是 10 只鸟 × 3 个网格 = 30 次绘制调用）
   - 蝴蝶：白天围着花丛打转，一组实例，翅膀在顶点着色器里扇
   - 萤火虫：夜里贴着草面飘的光点，一组点云（漂移和明灭都在着色器里）
   - 飘叶：从有任务的树冠里飘下来，落地缩没，一组实例
   - 流星：夜里隔一阵划过一颗（一枚贴片）
   ctx：{ THREE, root, SCALE, seed, includeBirds, heightAt, rimRadius, flowerSpots, pads }  后四个可缺 */
import { scene, camera, renderer } from '../scene.js';
import { birdPose, butterflyPose, leafCycle } from './island-life-model.js';
import { mulberry32 } from './core.js';

const smoothstep = (a, b, x) => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export function buildIslandLife(ctx) {
  const { THREE, root, seed, includeBirds } = ctx;
  const rand = mulberry32(seed);
  const withBirds = includeBirds !== false;
  const linearPalette = list => list.map(c => new THREE.Color(c).convertSRGBToLinear());   /* 实例颜色是线性的 */
  const time = { value: 0 };

  /* ---------- 鸟 ---------- */
  const birdGeo = (() => {
    const body = new THREE.ConeGeometry(0.16, 1.1, 4);
    body.rotateX(Math.PI / 2);
    const parts = [body.toNonIndexed()];
    const wing = new THREE.BufferGeometry();
    wing.setAttribute('position', new THREE.Float32BufferAttribute([
      0, 0, 0, 1.05, 0, 0.2, 0.95, 0, -0.16, 0.95, 0, -0.16, 0.4, 0, -0.24, 0, 0, 0], 3));
    const right = wing;               /* 本来就是不带索引的 6 个顶点 */
    const left = right.clone();
    const lp = left.attributes.position;
    for (let i = 0; i < lp.count; i++) lp.setX(i, -lp.getX(i));
    parts.push(right, left);
    const n = parts.reduce((a, p) => a + p.attributes.position.count, 0);
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), side = new Float32Array(n);
    let o = 0;
    parts.forEach((p, k) => {
      const P = p.attributes.position, N = p.attributes.normal;
      for (let i = 0; i < P.count; i++, o++) {
        pos[o * 3] = P.getX(i); pos[o * 3 + 1] = P.getY(i); pos[o * 3 + 2] = P.getZ(i);
        nor[o * 3] = N ? N.getX(i) : 0; nor[o * 3 + 1] = N ? N.getY(i) : 1; nor[o * 3 + 2] = N ? N.getZ(i) : 0;
        side[o] = k === 0 ? 0 : (k === 1 ? 1 : -1);
      }
      p.dispose();
    });
    body.dispose(); wing.dispose();
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    g.setAttribute('aW', new THREE.BufferAttribute(side, 1));
    return g;
  })();
  /* 16 只：主岛 8 只常规巡飞 + 3 只贴着岛边低飞的滑翔者 + 1 只远处的高飞者；卫星岛 4 只 */
  const birds = [];
  for (let i = 0; i < 12; i++) {
    const kind = i < 8 ? 'orbit' : i < 11 ? 'glide' : 'high';
    birds.push({
      kind,
      cx: 0, cz: 0,
      rx: kind === 'glide' ? 20.5 + rand() * 3.5 : kind === 'high' ? 44 + rand() * 6 : 24 + rand() * 17,
      rz: kind === 'glide' ? 19.5 + rand() * 3.5 : kind === 'high' ? 40 + rand() * 6 : 24 + rand() * 17,
      h: kind === 'glide' ? 2.5 + rand() * 3.5 : kind === 'high' ? 24 + rand() * 6 : 4 + rand() * 17,
      ph: rand() * Math.PI * 2,
      spd: (kind === 'glide' ? 0.10 + rand() * 0.08 : 0.08 + rand() * 0.12) * (rand() > 0.5 ? 1 : -1),
      bobA: 1.5, bobF: 0.6,
      s: kind === 'glide' ? 0.8 + rand() * 0.2 : kind === 'high' ? 1.1 + rand() * 0.2 : 0.6 + rand() * 0.5,
      flap: kind === 'glide' ? 5 + rand() * 2 : 6 + rand() * 4,
      gld: kind === 'glide' ? 1 : 0,
      roll: 0.14 + rand() * 0.12
    });
  }
  for (let i = 0; i < 4; i++) {
    birds.push({
      kind: 'mini', cx: 27.5, cz: 16.0, rx: 7 + rand() * 5, rz: 7 + rand() * 5, h: -1 + rand() * 6,
      ph: rand() * Math.PI * 2, spd: (0.10 + rand() * 0.12) * (rand() > 0.5 ? 1 : -1),
      bobA: 0.7, bobF: 0.8, s: 0.35 + rand() * 0.2, flap: 7 + rand() * 3, gld: 0, roll: 0.16
    });
  }
  const n = birds.length;
  birdGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(new Float32Array(birds.map(b => b.ph)), 1));
  birdGeo.setAttribute('aSpd', new THREE.InstancedBufferAttribute(new Float32Array(birds.map(b => b.flap)), 1));
  birdGeo.setAttribute('aGld', new THREE.InstancedBufferAttribute(new Float32Array(birds.map(b => b.gld)), 1));
  /* 鸟的色按时段走、夜里收掉大半（2026-11-27）：原先是固定的近黑色（0x2a3138），是整片天空里唯一的纯黑，
     读出来像撒了一把黑点子，夜里也照飞。白天是蓝灰的剪影，黄昏偏暗紫，夜里只剩三成多。透明是为了夜里能淡下去 */
  const birdDay = new THREE.Color(0x4d5c6e), birdDusk = new THREE.Color(0x4a3a4c), birdNight = new THREE.Color(0x1c2230);
  [birdDay, birdDusk, birdNight].forEach(c => c.convertSRGBToLinear());
  const birdMaterial = new THREE.MeshBasicMaterial({ color: 0x2a3138, side: THREE.DoubleSide, toneMapped: false, transparent: true });
  birdMaterial.userData.noTint = true;
  birdMaterial.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = time;
    shader.vertexShader = 'uniform float uTime;\nattribute float aW;\nattribute float aPh;\nattribute float aSpd;\nattribute float aGld;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      float glide = mix(1.0, 0.22 + 0.78 * pow(0.5 + 0.5 * sin(uTime * 0.33 + aPh), 6.0), aGld);
      float flap = sin(uTime * aSpd + aPh) * 0.55 * glide;
      float isWing = step(0.5, abs(aW));
      transformed.y += -abs(position.x) * sin(flap) * isWing;
      transformed.x *= mix(1.0, cos(flap), isWing);`
    );
  };
  birdMaterial.customProgramCacheKey = () => 'lxp-bird';
  const birdMesh = new THREE.InstancedMesh(birdGeo, birdMaterial, n);
  birdMesh.frustumCulled = false;
  if (!withBirds) birdMesh.count = 0;
  root.add(birdMesh);
  const dummy = new THREE.Object3D();
  function stepBirds() {
    if (!withBirds) return;
    for (let i = 0; i < n; i++) {
      const b = birds[i], p = birdPose(b, time.value);
      dummy.position.set(p.x, p.y, p.z);
      dummy.rotation.set(0, p.yaw, p.roll);
      dummy.scale.setScalar(b.s);
      dummy.updateMatrix();
      birdMesh.setMatrixAt(i, dummy.matrix);
    }
    birdMesh.instanceMatrix.needsUpdate = true;
  }

  /* ---------- 蝴蝶（白天，围着花丛）---------- */
  const butterflyVis = { value: 1 };
  const spots = ctx.flowerSpots || [];
  const butterflyCount = spots.length ? 18 : 0;
  const butterflyGeo = (() => {
    /* 两片翅膀平摊在 XZ 面上（身子朝 +z）：每片是扇心连轮廓的扇形；中间一条细长的身子 */
    const outline = [[0.03, 0.17], [0.30, 0.23], [0.47, 0.07], [0.35, -0.10], [0.17, -0.17], [0.03, -0.12]];
    const pos = [], side = [], idx = [];
    [-1, 1].forEach(s => {
      const base = pos.length / 3;
      pos.push(0.02 * s, 0, 0.02); side.push(s);
      outline.forEach(p => { pos.push(p[0] * s, 0, p[1]); side.push(s); });
      for (let k = 0; k < outline.length; k++) {
        idx.push(base, base + 1 + k, base + 1 + ((k + 1) % outline.length));
      }
    });
    const body = pos.length / 3;
    [[-0.025, 0.2], [0.025, 0.2], [0.025, -0.15], [-0.025, -0.15]].forEach(p => { pos.push(p[0], 0.01, p[1]); side.push(0); });
    idx.push(body, body + 1, body + 2, body, body + 2, body + 3);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('aW', new THREE.Float32BufferAttribute(side, 1));
    g.setIndex(idx);
    return g;
  })();
  const butterflies = [];
  for (let i = 0; i < butterflyCount; i++) {
    const s = spots[Math.floor(rand() * spots.length)];
    butterflies.push({
      x: s.x, y: s.y, z: s.z,
      r: 0.45 + rand() * 0.8, h: 0.45 + rand() * 0.7,
      f1: 0.45 + rand() * 0.5, f2: 0.4 + rand() * 0.5, ph: rand() * 6.283,
      s: 0.5 + rand() * 0.35
    });
  }
  butterflyGeo.setAttribute('aPh', new THREE.InstancedBufferAttribute(new Float32Array(butterflies.map(b => b.ph)), 1));
  const butterflyMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, transparent: true, depthWrite: false });
  butterflyMat.userData.noTint = true;     /* 自己按昼夜淡入淡出（uVis） */
  butterflyMat.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = time;
    shader.uniforms.uVis = butterflyVis;
    shader.vertexShader = 'uniform float uTime;\nattribute float aW;\nattribute float aPh;\nvarying float vW;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      vW = aW;
      float glide = smoothstep(0.15, 0.55, sin(uTime * 0.6 + aPh * 3.0));     /* 扇一阵、滑翔一阵 */
      float flap = sin(uTime * 15.0 + aPh) * mix(0.12, 1.0, glide);
      float isWing = step(0.5, abs(aW));
      transformed.x *= mix(1.0, cos(flap), isWing);
      transformed.y += abs(position.x) * sin(flap) * isWing;`
    );
    shader.fragmentShader = 'uniform float uVis;\nvarying float vW;\n' + shader.fragmentShader.replace(
      '#include <color_fragment>',
      `#include <color_fragment>
      diffuseColor.rgb = mix(diffuseColor.rgb * 0.2, diffuseColor.rgb, step(0.5, abs(vW)));
      diffuseColor *= uVis;`
    );
  };
  butterflyMat.customProgramCacheKey = () => 'lxp-butterfly';
  const butterflyMesh = new THREE.InstancedMesh(butterflyGeo, butterflyMat, Math.max(1, butterflyCount));
  const butterflyPalette = linearPalette([0xffb347, 0xfff3c4, 0xffe066, 0xbfe3ff, 0xffb3c6, 0xf6f6f6]);
  butterflies.forEach((b, i) => butterflyMesh.setColorAt(i, butterflyPalette[i % butterflyPalette.length]));
  butterflyMesh.count = butterflyCount;
  butterflyMesh.frustumCulled = false;
  root.add(butterflyMesh);
  function stepButterflies(t) {
    for (let i = 0; i < butterflyCount; i++) {
      const p = butterflyPose(butterflies[i], t);
      dummy.position.set(p.x, p.y, p.z);
      dummy.rotation.set(0, p.yaw, 0);
      dummy.scale.setScalar(butterflies[i].s);
      dummy.updateMatrix();
      butterflyMesh.setMatrixAt(i, dummy.matrix);
    }
    if (butterflyCount) butterflyMesh.instanceMatrix.needsUpdate = true;
  }

  /* ---------- 萤火虫（夜里，贴着草面）---------- */
  const flyNight = { value: 0 }, flyScale = { value: 700 };
  const heightAt = ctx.heightAt, rimRadius = ctx.rimRadius;
  const flyPos = [], flyPh = [], flySpd = [], flySize = [];
  function addFly(x, y, z) {
    flyPos.push(x, y, z); flyPh.push(rand() * 6.283); flySpd.push(0.25 + rand() * 0.5); flySize.push(8 + rand() * 8);
  }
  if (heightAt && rimRadius) {
    let placed = 0, tries = 0;
    while (placed < 170 && tries < 8000) {
      tries++;
      const theta = rand() * 6.283, rr = Math.sqrt(rand()) * rimRadius(theta) * 0.9;
      const x = Math.cos(theta) * rr, z = Math.sin(theta) * rr, h = heightAt(x, z);
      if (h < 0.6 || h > 7.5) continue;
      addFly(x, h + 0.25 + rand() * 1.3, z);
      placed++;
    }
    /* 有树的坑底下多聚一些 */
    (ctx.pads || []).forEach(p => {
      for (let k = 0; k < 8; k++) {
        const a = rand() * 6.283, d = rand() * 2.0;
        addFly(p.x + Math.cos(a) * d, p.h + 0.3 + rand() * 1.6, p.z + Math.sin(a) * d);
      }
    });
  }
  const flyGeo = new THREE.BufferGeometry();
  flyGeo.setAttribute('position', new THREE.Float32BufferAttribute(flyPos, 3));
  flyGeo.setAttribute('aPh', new THREE.Float32BufferAttribute(flyPh, 1));
  flyGeo.setAttribute('aSpd', new THREE.Float32BufferAttribute(flySpd, 1));
  flyGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(flySize, 1));
  const flyMat = new THREE.ShaderMaterial({
    uniforms: { uTime: time, uScale: flyScale, uNight: flyNight },
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    vertexShader: `
      uniform float uTime; uniform float uScale; uniform float uNight;
      attribute float aPh; attribute float aSpd; attribute float aSize;
      varying float vA;
      void main(){
        vec3 p = position;
        p.x += sin(uTime * aSpd + aPh) * 1.3;
        p.y += sin(uTime * aSpd * 0.8 + aPh * 2.1) * 0.6;
        p.z += cos(uTime * aSpd * 0.7 + aPh * 1.3) * 1.3;
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        float blink = pow(0.5 + 0.5 * sin(uTime * 1.6 * aSpd + aPh * 5.0), 2.5);   /* 多数时候很暗，一阵阵地亮 */
        vA = (0.3 + 0.7 * blink) * uNight;
        gl_PointSize = aSize * uScale / max(1.0, -mv.z);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      varying float vA;
      void main(){
        float d = length(gl_PointCoord - 0.5) * 2.0;
        float a = smoothstep(1.0, 0.0, d), core = smoothstep(0.4, 0.0, d);
        gl_FragColor = vec4((vec3(1.0, 0.82, 0.38) * a * 0.7 + vec3(1.0, 0.96, 0.8) * core) * vA * 1.5, a * vA);
      }`
  });
  const flies = new THREE.Points(flyGeo, flyMat);
  flies.frustumCulled = false;
  root.add(flies);

  /* ---------- 飘叶（只从有任务的树冠里落）---------- */
  const pads = ctx.pads || [];
  const leafCount = pads.length ? 40 : 0;
  const leafGeo = (() => {                /* 一片两头尖的叶子，平摊在 XZ 面 */
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute([0, 0, 0.2, 0.13, 0, 0, 0, 0, -0.16, -0.13, 0, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    return g;
  })();
  const leafMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide });
  const leaves = [];
  for (let i = 0; i < leafCount; i++) {
    /* 起落点离树轴 1.95–3.3（2026-12-06）：原先是 0–3.3，近处那一半从树干和贴地的外扩里落出来。世界树的根趾伸到约 1.9 */
    const pad = pads[i % pads.length], a = rand() * 6.283, d = 1.95 + rand() * 1.35;
    const x0 = pad.x + Math.cos(a) * d, z0 = pad.z + Math.sin(a) * d;
    leaves.push({
      x0, z0, top: pad.h + 5.0 + rand() * 4.5, ground: heightAt(x0, z0) + 0.05,
      dx: (rand() - 0.5) * 2.4, dz: (rand() - 0.5) * 2.4, ph: rand() * 6.283,
      fallT: 7 + rand() * 5, waitT: 3 + rand() * 9, s: 0.8 + rand() * 0.7
    });
  }
  const leafMesh = new THREE.InstancedMesh(leafGeo, leafMat, Math.max(1, leafCount));
  const leafPalette = linearPalette([0x6faa3c, 0x8fc24a, 0xd9c04a, 0xe09a3a, 0x5d9a3a]);
  leaves.forEach((l, i) => leafMesh.setColorAt(i, leafPalette[i % leafPalette.length]));
  leafMesh.count = leafCount;
  leafMesh.frustumCulled = false;
  root.add(leafMesh);
  function stepLeaves(t) {
    for (let i = 0; i < leafCount; i++) {
      const L = leaves[i], c = leafCycle(i, t, L.fallT, L.waitT);
      let s = 0;
      if (c.fall < 1) {
        const u = c.fall;
        dummy.position.set(
          L.x0 + L.dx * u + Math.sin(t * 1.3 + L.ph) * 0.55 * u,
          L.top + (L.ground - L.top) * u * (0.85 + 0.15 * u),
          L.z0 + L.dz * u + Math.cos(t * 1.1 + L.ph * 2.0) * 0.55 * u
        );
        dummy.rotation.set(t * 1.9 + L.ph, t * 1.3 + L.ph * 2.0, Math.sin(t * 2.3 + L.ph) * 1.2);
        s = L.s * Math.min(1, (1 - u) / 0.12);         /* 快落地时缩没 */
      } else {
        dummy.position.set(L.x0, L.ground - 1, L.z0);
        dummy.rotation.set(0, 0, 0);
      }
      dummy.scale.setScalar(s);
      dummy.updateMatrix();
      leafMesh.setMatrixAt(i, dummy.matrix);
    }
    if (leafCount) leafMesh.instanceMatrix.needsUpdate = true;
  }

  /* ---------- 流星（夜里隔 20–40 秒一颗）---------- */
  /* 一枚长条贴片挂在场景里而不是岛上：岛根节点带 40 倍缩放，流星得在几千米外。
     起点取在镜头前方偏一点的天上、方向横穿视野——保证看得见；屏幕上的朝向按速度在镜头右 / 上两轴上的分量算。 */
  const streakTexture = (() => {
    const c = document.createElement('canvas');
    c.width = 256; c.height = 64;
    const g = c.getContext('2d');
    for (let x = 0; x < 256; x++) {
      const u = x / 255, a = Math.pow(u, 2.2) * (u > 0.9 ? (1 - u) / 0.1 : 1), hh = 0.6 + 7 * u * u;
      g.fillStyle = 'rgba(225,236,255,' + a.toFixed(3) + ')';
      g.fillRect(x, 32 - hh, 1, hh * 2);
    }
    const head = g.createRadialGradient(232, 32, 0, 232, 32, 22);
    head.addColorStop(0, 'rgba(255,255,255,0.95)');
    head.addColorStop(0.3, 'rgba(230,240,255,0.45)');
    head.addColorStop(1, 'rgba(230,240,255,0)');
    g.fillStyle = head;
    g.fillRect(205, 5, 56, 54);
    const tex = new THREE.CanvasTexture(c);
    tex.encoding = THREE.sRGBEncoding;
    return tex;
  })();
  const streak = new THREE.Sprite(new THREE.SpriteMaterial({
    map: streakTexture, color: 0xffffff, transparent: true, opacity: 0,
    blending: THREE.AdditiveBlending, depthWrite: false, fog: false
  }));
  streak.visible = false;
  scene.add(streak);
  const shoot = { next: 8 + rand() * 14, active: false, t0: 0, dur: 1.2, len: 2800, night: 0,
    from: new THREE.Vector3(), dir: new THREE.Vector3() };
  const _fwd = new THREE.Vector3(), _right = new THREE.Vector3(), _up = new THREE.Vector3();
  function launchShoot(t) {
    camera.updateMatrixWorld();
    _right.setFromMatrixColumn(camera.matrixWorld, 0);
    _up.setFromMatrixColumn(camera.matrixWorld, 1);
    _fwd.setFromMatrixColumn(camera.matrixWorld, 2).negate();
    const el = 0.3 + rand() * 0.35;
    const start = _fwd.clone().multiplyScalar(Math.cos(el)).addScaledVector(_up, Math.sin(el))
      .addScaledVector(_right, (rand() - 0.5) * 0.6).normalize();
    shoot.from.copy(camera.position).addScaledVector(start, 5200);
    shoot.dir.copy(_right).multiplyScalar((rand() > 0.5 ? 1 : -1) * (0.75 + rand() * 0.25))
      .addScaledVector(_up, -(0.45 + rand() * 0.4))
      .addScaledVector(_fwd, (rand() - 0.5) * 0.3).normalize();
    shoot.len = 2400 + rand() * 1400;
    shoot.dur = 0.9 + rand() * 0.5;
    shoot.t0 = t;
    shoot.active = true;
    streak.material.rotation = Math.atan2(shoot.dir.dot(_up), shoot.dir.dot(_right));
    streak.visible = true;
  }
  function stepShoot(t) {
    if (!shoot.active) {
      if (t >= shoot.next && shoot.night > 0.6) launchShoot(t);
      return;
    }
    const u = (t - shoot.t0) / shoot.dur;
    if (u >= 1) {
      shoot.active = false;
      streak.visible = false;
      shoot.next = t + 20 + rand() * 20;
      return;
    }
    const fade = Math.pow(Math.sin(Math.PI * u), 0.7);
    const tail = 380 + 620 * fade;
    streak.position.copy(shoot.from).addScaledVector(shoot.dir, u * shoot.len - tail * 0.45);
    streak.scale.set(tail, tail * 0.25, 1);
    streak.material.opacity = shoot.night * fade;
  }

  function step(elapsed) {
    time.value = elapsed;
    flyScale.value = renderer.domElement.height / (2 * Math.tan(camera.fov * Math.PI / 360));
    stepBirds();
    stepButterflies(elapsed);
    stepLeaves(elapsed);
    stepShoot(elapsed);
  }
  /* 随天光：dayK 1 = 正午、约 0.6 = 黄昏、约 0.13 = 夜里（floatingIsland.applyEnv 每帧递进来） */
  function env(dayK) {
    butterflyVis.value = smoothstep(0.35, 0.7, dayK);
    const night = 1 - smoothstep(0.15, 0.7, dayK);
    flyNight.value = night;
    shoot.night = night;
    /* 鸟：夜色 → 黄昏色 → 白天色，顺着 dayK 过渡；不透明度夜里 0.35、白天 1 */
    birdMaterial.color.copy(birdNight).lerp(birdDusk, smoothstep(0.15, 0.4, dayK)).lerp(birdDay, smoothstep(0.72, 0.95, dayK));
    birdMaterial.opacity = 0.35 + 0.65 * smoothstep(0.15, 0.5, dayK);
  }
  function dispose() {
    if (streak.parent) streak.parent.remove(streak);
    streak.material.dispose();
    streakTexture.dispose();
  }
  return { step, env, dispose, birds: withBirds ? birds : [] };
}
