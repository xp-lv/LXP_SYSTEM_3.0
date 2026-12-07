/* ================= 岛上的水（2026-11-25）==================
   由 floatingIsland.js 在建造末尾调用。四件事：
   - 溪流里的白色水花顺流而下（原先是 110 片完全不动的椭圆片）
   - 溪流源头一个泉眼：泉池、三圈涟漪、一圈石头、几颗往上冒的泡
   - 瀑布扎进云海的地方：一团上下翻涌的水雾（复用原有的 10 张雾贴片）+ 一层细小的水珠（一组点云）
   - 水面映天光：溪流 / 泉池 / 卫星岛小溪按视线角度反射天空的颜色，直接读天穹的三个颜色
   自己的随机数种子；不动地形，不动河道采样。 */
import { foamT, foamAlpha } from './island-life-model.js';
import { mulberry32 } from './core.js';
import { ISLAND_PALETTE } from './island-palette.js';
import { renderer, camera } from '../scene.js';

/* 溪流在屏幕上的颜色（线性量）：水花淡出时就淡向它，而不是淡向透明——实例颜色只能乘颜色、不能乘透明度。
   是画里天空那种蓝灰（原先是青的 [0.40, 0.74, 0.84]，见 island-palette.js） */
const RIVER_RGB = ISLAND_PALETTE.water.foam;

/* 点云材质：上升 + 四散 + 淡出，全部在顶点着色器里算，每帧只写一个时间 */
function makeSpray(THREE, positions, seeds, opts) {
  const uniforms = {
    uTime: { value: 0 }, uScale: { value: 900 }, uTint: { value: new THREE.Color(1, 1, 1) },
    uRise: { value: opts.rise }, uSpread: { value: opts.spread }, uSize0: { value: opts.size0 }, uSize1: { value: opts.size1 },
    uLife: { value: opts.life }, uOpacity: { value: opts.opacity }
  };
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geo.setAttribute('aSeed', new THREE.Float32BufferAttribute(seeds, 1));
  const mat = new THREE.ShaderMaterial({
    uniforms, transparent: true, depthWrite: false, toneMapped: false,
    vertexShader: `
      uniform float uTime; uniform float uScale; uniform float uRise; uniform float uSpread;
      uniform float uSize0; uniform float uSize1; uniform float uLife;
      attribute float aSeed; varying float vA;
      void main(){
        float life = fract(uTime / uLife + aSeed);
        vec3 p = position;
        float ang = aSeed * 6.2831;
        p.x += cos(ang) * life * uSpread;
        p.z += sin(ang) * life * uSpread;
        p.y += life * uRise - life * life * uRise * 0.45;
        vA = smoothstep(0.0, 0.12, life) * (1.0 - smoothstep(0.55, 1.0, life));
        vec4 mv = modelViewMatrix * vec4(p, 1.0);
        gl_PointSize = (uSize0 + (uSize1 - uSize0) * life) * uScale / max(1.0, -mv.z);
        gl_Position = projectionMatrix * mv;
      }`,
    fragmentShader: `
      uniform vec3 uTint; uniform float uOpacity; varying float vA;
      void main(){
        float d = length(gl_PointCoord - 0.5) * 2.0;
        float a = smoothstep(1.0, 0.15, d) * vA * uOpacity;
        if (a < 0.01) discard;
        gl_FragColor = vec4(uTint, a);
      }`
  });
  const pts = new THREE.Points(geo, mat);
  pts.frustumCulled = false;
  return pts;
}

/* 水面映天光：菲涅尔——越掠越像镜子。天空颜色直接用天穹着色器的三个 uniform（随昼夜一起变） */
function addSkyReflection(material, sky) {
  if (!sky) return;
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uSkyTop = sky.cTop;
    shader.uniforms.uSkyMid = sky.cMid;
    shader.uniforms.uSkyBot = sky.cBot;
    shader.fragmentShader = 'uniform vec3 uSkyTop;\nuniform vec3 uSkyMid;\nuniform vec3 uSkyBot;\n' + shader.fragmentShader.replace(
      '#include <output_fragment>',
      `vec3 wv = normalize(vViewPosition);
      vec3 wn = normalize(normal);
      vec3 wr = inverseTransformDirection(reflect(-wv, wn), viewMatrix);
      vec3 skyRefl = wr.y > 0.0 ? mix(uSkyMid, uSkyTop, pow(wr.y, 0.55)) : mix(uSkyMid, uSkyBot, pow(-wr.y, 0.7));
      float fres = pow(1.0 - max(dot(wn, wv), 0.0), 3.0);
      /* 天穹的颜色是显示值；这里要的是线性量，开个方幂折回去（再经色调映射） */
      outgoingLight += pow(max(skyRefl, vec3(0.0)), vec3(1.5)) * fres * 0.85;
      #include <output_fragment>`
    );
  };
  material.customProgramCacheKey = () => 'lxp-water-sky';
  material.needsUpdate = true;
}

export function buildIslandWater(ctx) {
  const {
    THREE, root, mainGroup, SCALE, seed, foam, riverSamples, riverHeights, riverTangents,
    riverMaterial, mistSprites, endRim, fallTopY, fallHeight, outward, boulderGeo, boulderMat,
    sky, envTint
  } = ctx;
  const rand = mulberry32(seed);
  const N = riverSamples.length;
  const dummy = new THREE.Object3D();
  const m4 = new THREE.Matrix4();

  /* ---------- 1. 顺流而下的水花 ---------- */
  const foamItems = [];
  if (foam && foam.count) {
    const pos = new THREE.Vector3(), q = new THREE.Quaternion(), s = new THREE.Vector3();
    for (let i = 0; i < foam.count; i++) {
      foam.getMatrixAt(i, m4);
      m4.decompose(pos, q, s);
      let best = 0, bd = Infinity;
      for (let k = 0; k < N; k++) {
        const d = (riverSamples[k].x - pos.x) * (riverSamples[k].x - pos.x) + (riverSamples[k].z - pos.z) * (riverSamples[k].z - pos.z);
        if (d < bd) { bd = d; best = k; }
      }
      const t = riverTangents[best];
      foamItems.push({
        v0: best / (N - 1), speed: 0.016 + rand() * 0.018,
        lat: (pos.x - riverSamples[best].x) * -t[1] + (pos.z - riverSamples[best].z) * t[0],
        sx: s.x, sy: s.y, ph: rand() * 6.28
      });
      foam.setColorAt(i, new THREE.Color(1, 1, 1));
    }
  }
  /* 水花改成柔边的（原先是一个个硬边的白圆片），整体略小、略淡 */
  if (foam && ctx.softTexture) {
    foam.material.map = ctx.softTexture;
    foam.material.opacity = 0.55;
    foam.material.needsUpdate = true;
  }
  const riverTint = new THREE.Color(RIVER_RGB[0], RIVER_RGB[1], RIVER_RGB[2]);
  const foamCol = new THREE.Color();
  function stepFoam(elapsed) {
    for (let i = 0; i < foamItems.length; i++) {
      const f = foamItems[i], v = foamT(f.v0, f.speed, elapsed);
      const fi = v * (N - 1), k = Math.min(N - 2, Math.floor(fi)), a = fi - k;
      const x = riverSamples[k].x + (riverSamples[k + 1].x - riverSamples[k].x) * a;
      const z = riverSamples[k].z + (riverSamples[k + 1].z - riverSamples[k].z) * a;
      const y = riverHeights[k] + (riverHeights[k + 1] - riverHeights[k]) * a;
      const tx = riverTangents[k][0], tz = riverTangents[k][1];
      const nx = -tz, nz = tx;
      dummy.position.set(x + nx * f.lat, y + 0.035, z + nz * f.lat);
      dummy.rotation.set(-Math.PI / 2, 0, Math.atan2(tz, tx));
      /* 顺流方向忽长忽扁（x 是顺流方向） */
      const pulse = 1 + 0.55 * Math.sin(elapsed * 2.4 + f.ph);
      dummy.scale.set(f.sx * pulse * 0.8, f.sy * 0.8, 1);
      dummy.updateMatrix();
      foam.setMatrixAt(i, dummy.matrix);
      const al = foamAlpha(v, 0.08, 0.10);
      foamCol.copy(riverTint).lerp(new THREE.Color(1, 1, 1), al);
      foam.setColorAt(i, foamCol);
    }
    if (foamItems.length) {
      foam.instanceMatrix.needsUpdate = true;
      if (foam.instanceColor) foam.instanceColor.needsUpdate = true;
    }
  }

  /* ---------- 2. 源头的泉眼 ---------- */
  const s0 = riverSamples[0], y0 = riverHeights[0], t0 = riverTangents[0];
  /* 泉池用自己的水面材质：法线贴图的平铺改成池子的大小（溪流那张是沿河 3×10 铺的，铺在圆池上会拉成条纹） */
  const poolMat = riverMaterial.clone();
  poolMat.normalMap = riverMaterial.normalMap.clone();
  poolMat.normalMap.repeat.set(1.2, 1.2);
  poolMat.normalMap.needsUpdate = true;
  poolMat.clearcoatNormalMap = poolMat.normalMap;
  const pool = new THREE.Mesh(new THREE.CircleGeometry(1.35, 28), poolMat);
  pool.rotation.x = -Math.PI / 2;
  /* 泉池的主体在溪流起点的上游一侧，溪流从池边流出去（第一版居中，半个池子压在河面上） */
  pool.position.set(s0.x - t0[0] * 1.0, y0 + 0.012, s0.z - t0[1] * 1.0);
  pool.renderOrder = 1;
  mainGroup.add(pool);
  const ripples = [];
  for (let i = 0; i < 3; i++) {
    const ring = new THREE.Mesh(
      new THREE.RingGeometry(0.86, 1, 40),
      new THREE.MeshBasicMaterial({ color: 0xeaf6fb, transparent: true, opacity: 0.3, depthWrite: false, toneMapped: false, side: THREE.DoubleSide })
    );
    ring.rotation.x = -Math.PI / 2;
    ring.position.set(pool.position.x, y0 + 0.035, pool.position.z);
    ring.renderOrder = 2;
    ring.userData.phase = i / 3 + rand() * 0.1;
    mainGroup.add(ring);
    ripples.push(ring);
  }
  const stoneCount = 9;
  const stones = new THREE.InstancedMesh(boulderGeo, boulderMat, stoneCount);
  const stonePalette = [0x8b8478, 0x767067, 0x9a9284, 0x665f57];
  for (let i = 0; i < stoneCount; i++) {
    const a = (i / stoneCount) * Math.PI * 2 + (rand() - 0.5) * 0.35;
    /* 泉眼下游一侧（与溪流相接的地方）不放石头，水从那里流出去 */
    const out0 = Math.cos(a) * t0[0] + Math.sin(a) * t0[1];
    const r = 1.45 + rand() * 0.45 + (out0 > 0.72 ? 0.5 : 0);
    const sx = pool.position.x + Math.cos(a) * r, sz = pool.position.z + Math.sin(a) * r;
    const sc = 0.26 + rand() * 0.26;
    dummy.position.set(sx, y0 - 0.08 + sc * 0.22, sz);
    dummy.rotation.set(rand() * 3, rand() * 3, rand() * 3);
    dummy.scale.set(sc * (0.9 + rand() * 0.4), sc * (0.6 + rand() * 0.3), sc * (0.9 + rand() * 0.4));
    dummy.updateMatrix();
    stones.setMatrixAt(i, dummy.matrix);
    stones.setColorAt(i, new THREE.Color(stonePalette[Math.floor(rand() * stonePalette.length)]).convertSRGBToLinear());
  }
  if (stones.instanceColor) stones.instanceColor.needsUpdate = true;
  stones.castShadow = true;
  stones.receiveShadow = true;
  mainGroup.add(stones);
  /* 泉眼里往上冒的泡：8 颗，寿命 1.6 秒 */
  const bubblePos = [], bubbleSeed = [];
  for (let i = 0; i < 8; i++) {
    const a = rand() * 6.28, r = rand() * 0.9;
    bubblePos.push(pool.position.x + Math.cos(a) * r, y0 - 0.05, pool.position.z + Math.sin(a) * r);
    bubbleSeed.push(rand());
  }
  const bubbles = makeSpray(THREE, bubblePos, bubbleSeed, { rise: 0.35, spread: 0.08, size0: 9, size1: 16, life: 1.6, opacity: 0.55 });
  mainGroup.add(bubbles);

  /* ---------- 3. 瀑布落进云海 ---------- */
  /* 入云点：瀑布下落约三分之一处遇到云海顶面（云海在 -23…-12）。雾在那里往上翻、往外滚。 */
  const impactY = fallTopY - fallHeight * 0.34;
  const perp = new THREE.Vector3(-outward.z, 0, outward.x);
  const ix = endRim.x + outward.x * 1.5, iz = endRim.z + outward.z * 1.5;
  const billows = [];
  mistSprites.forEach((sprite) => {
    const along = (rand() - 0.5) * 6.4, out = rand() * 2.6;
    const base = sprite.material.userData.baseOpacity || sprite.material.opacity;
    billows.push({
      sprite, base, x: ix + perp.x * along + outward.x * out, z: iz + perp.z * along + outward.z * out,
      y0: impactY - 1.2 + rand() * 2.4, size: 9 + rand() * 10, period: 5 + rand() * 4, phase: rand()
    });
  });
  function stepBillows(elapsed) {
    for (let i = 0; i < billows.length; i++) {
      const b = billows[i], u = (elapsed / b.period + b.phase) % 1;
      b.sprite.position.set(b.x, b.y0 + u * 5.5, b.z);
      const sc = b.size * (0.7 + 0.6 * u);
      b.sprite.scale.set(sc, sc * 0.7, 1);
      b.sprite.material.opacity = Math.min(0.95, b.base * 2.4 * Math.pow(Math.sin(Math.PI * u), 0.8));
    }
  }
  /* 入云点溅起的细小水珠：140 颗，寿命 1.3 秒 */
  const sprayPos = [], spraySeed = [];
  for (let i = 0; i < 220; i++) {
    const along = (rand() - 0.5) * 6.0, out = rand() * 1.6;
    sprayPos.push(ix + perp.x * along + outward.x * out, impactY - 0.6 + rand() * 1.2, iz + perp.z * along + outward.z * out);
    spraySeed.push(rand());
  }
  const spray = makeSpray(THREE, sprayPos, spraySeed, { rise: 9, spread: 7, size0: 22, size1: 60, life: 1.3, opacity: 0.8 });
  root.add(spray);

  /* ---------- 4. 水面映天光 ---------- */
  root.traverse((o) => {
    const list = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
    list.forEach((m) => { if (m.userData && m.userData.waterEnv) addSkyReflection(m, sky); });
  });

  let pxScale = 900;
  function step(elapsed) {
    stepFoam(elapsed);
    for (let i = 0; i < ripples.length; i++) {
      const r = ripples[i], cycle = (elapsed * 0.32 + r.userData.phase) % 1;
      const sc = 0.35 + cycle * 1.25;
      r.scale.set(sc, sc, 1);
      r.material.opacity = 0.26 * (1 - cycle);
    }
    stepBillows(elapsed);
    pxScale = renderer.domElement.height / (2 * Math.tan(camera.fov * Math.PI / 360));
    [bubbles, spray].forEach((p) => {
      p.material.uniforms.uTime.value = elapsed;
      p.material.uniforms.uScale.value = pxScale;
      p.material.uniforms.uTint.value.copy(envTint());
    });
  }
  return { step };
}
