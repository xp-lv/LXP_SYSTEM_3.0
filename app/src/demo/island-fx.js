/* ================= 岛的公用效果件（2026-11-25）==================
   岛的「灵动 · 完整」打磨里，几个新模块共用的东西放这里：
   - mergeTubes：把一堆管子（藤蔓 / 根须）按材质合并成一个网格——原先每根管子一个网格
   - addTubeSway：悬挂物的风摆补丁（顶点着色器，离固定端越远摆得越大）
   - addInstSway：逐实例的风摆补丁（花、藤叶、灌木）
   - makeCloudShadow：云影（岛面和草地上的大块明暗缓缓移动）
   只用 three 的基础类；不碰地形、树坑和拾取。 */
import THREE from '../three.js';

const GOLDEN = 2.39996;

/**
 * @param {Array<{geo:BufferGeometry, offset:[number,number,number]}>} list  offset = 这根管子所在分组的位移
 * @returns {BufferGeometry} 合并后的几何：position / normal / uv（/ color），外加逐顶点的 aPh（每根管子一个相位）与 aWt（离固定端的距离 0→1）
 */
export function mergeTubes(list) {
  const hasColor = list.every(t => !!t.geo.attributes.color);
  const hasAmp = list.length > 0 && list.every(t => t.amp != null);      /* 每根管子梢端的最大摆幅（2026-11-29）：都有才写 aAmp */
  const pos = [], nor = [], uv = [], col = [], ph = [], wt = [], amp = [], idx = [];
  let off = 0;
  list.forEach((t, k) => {
    const g = t.geo, o = t.offset;
    const P = g.attributes.position, N = g.attributes.normal, U = g.attributes.uv, C = g.attributes.color;
    for (let i = 0; i < P.count; i++) {
      pos.push(P.getX(i) + o[0], P.getY(i) + o[1], P.getZ(i) + o[2]);
      nor.push(N.getX(i), N.getY(i), N.getZ(i));
      uv.push(U.getX(i), U.getY(i));
      if (hasColor) col.push(C.getX(i), C.getY(i), C.getZ(i));
      ph.push(k * GOLDEN);
      wt.push(U.getX(i));               /* TubeGeometry：uv.x 沿管长（0 根 → 1 梢） */
      amp.push(t.amp == null ? 1 : t.amp);
    }
    const ix = g.index;
    for (let i = 0; i < ix.count; i++) idx.push(off + ix.getX(i));
    off += P.count;
    g.dispose();                        /* 原始管子不再上屏 */
  });
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  if (hasColor) geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  geo.setAttribute('aPh', new THREE.Float32BufferAttribute(ph, 1));
  geo.setAttribute('aWt', new THREE.Float32BufferAttribute(wt, 1));
  if (hasAmp) geo.setAttribute('aAmp', new THREE.Float32BufferAttribute(amp, 1));
  geo.setIndex(new THREE.BufferAttribute(new Uint32Array(idx), 1));
  geo.computeBoundingSphere();
  return geo;
}

/** 第 k 根管子的相位（mergeTubes 写进 aPh 的那个数）：茎上的叶要和茎同相，建造时按这个算 */
export const tubePhase = k => k * GOLDEN;

/* 一根悬挂的藤在风里的位移（茎和叶共用这一段，两边才贴得住）：
   u 是离根的远近 0 → 1，amp 是梢端的最大摆幅（岛的单位），ph 是这一根的相位。
   整根像钟摆从根上荡开——越靠梢摆得越大，相位越滞后（波从根往梢走）；梢上再叠一点快的小抖；
   隔七八秒还有一阵风头推过去（2026-11-29，用户：藤蔓的末端不浮动）。 */
const HANG_GLSL = `
vec3 hangSway(float u, float amp, float ph){
  float lag = u * 2.2;
  float sx = sin(uSwayTime * 1.5 - lag + ph) * amp * pow(u, 1.25)
           + sin(uSwayTime * 2.9 - lag * 1.6 + ph * 1.7) * amp * 0.28 * u * u
           + pow(max(sin(uSwayTime * 0.45 + ph * 0.3), 0.0), 2.0) * amp * 0.6 * u;
  float sz = sin(uSwayTime * 2.2 - lag + ph * 0.6) * amp * 0.45 * u * u;
  float sy = sin(uSwayTime * 1.9 + ph) * amp * 0.08 * u;
  return vec3(sx, sy, sz);
}
`;                                   /* 末尾留换行：后面紧接着 three 着色器自己的 #define */

/**
 * 悬挂的藤在风里（2026-11-29）：几何要带 aPh、aWt 和 aAmp（mergeTubes 写出来的）。
 * 原先的 addTubeSway 是整段一起平移 0.06 个岛的单位——全景里不到一个像素，等于不动。
 * @param material  只被「带 aPh / aWt / aAmp 的合并管子」使用的材质
 * @param time      {value} 时间，每帧由岛的 step 写
 */
export function addHangSway(material, time) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uSwayTime = time;
    shader.vertexShader = 'uniform float uSwayTime;\nattribute float aPh;\nattribute float aWt;\nattribute float aAmp;\n' + HANG_GLSL
      + shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
transformed.xyz += hangSway(aWt, aAmp, aPh);`);
  };
  material.customProgramCacheKey = () => 'lxp-hang-sway';
  material.needsUpdate = true;
  return material;
}

/**
 * 藤上的叶在风里（2026-11-29）：每一片是茎上的一个小簇，按它在茎上的位置 aSw 用上面同一段位移跟着茎走（同相、同幅），
 * 自己再轻抖一点。aSw、aAmp、aPh 是逐实例的（InstancedBufferAttribute），aWt 是逐顶点的。
 * 不在茎上的叶（根上的）aSw、aAmp 填 0：只剩自己那点轻抖，和原先的 addInstSway 差不多。 */
export function addHangLeafSway(material, time) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uSwayTime = time;
    shader.vertexShader = 'uniform float uSwayTime;\nattribute float aPh;\nattribute float aWt;\nattribute float aSw;\nattribute float aAmp;\n' + HANG_GLSL
      + shader.vertexShader.replace('#include <begin_vertex>', `#include <begin_vertex>
transformed.xyz += hangSway(aSw, aAmp, aPh);
transformed.x += sin(uSwayTime * 3.4 + aPh * 2.1) * 0.035 * aWt * (0.3 + aAmp);
transformed.z += cos(uSwayTime * 2.7 + aPh * 1.3) * 0.025 * aWt * (0.3 + aAmp);`);
  };
  material.customProgramCacheKey = () => 'lxp-hang-leaf-sway';
  material.needsUpdate = true;
  return material;
}

/**
 * 悬挂物的风摆（藤蔓、藤条）：顶点着色器里按 aWt² 偏移，根不动、梢最明显。
 * @param material  只被「带 aPh / aWt 的合并管子」使用的材质
 * @param time      {value} 时间，每帧由岛的 step 写
 * @param amp       梢端的最大摆幅（岛的单位）
 */
export function addTubeSway(material, time, amp) {
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uSwayTime = time;
    shader.vertexShader = 'uniform float uSwayTime;\nattribute float aPh;\nattribute float aWt;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      float sw = sin(uSwayTime * 0.9 + aPh) * ${amp} + sin(uSwayTime * 1.7 + aPh * 1.3) * ${amp * 0.4};
      float wgt = aWt * aWt;
      transformed.x += sw * wgt;
      transformed.z += sw * 0.6 * wgt;`
    );
  };
  material.customProgramCacheKey = () => 'lxp-tube-sway-' + amp;
  return material;
}

/**
 * 逐实例的风摆（花、藤叶、灌木的叶团）：几何上带 aPh（每个实例一个相位，InstancedBufferAttribute）
 * 与 aWt（每个顶点的权重 0 根 → 1 梢；整体摆动的几何全填 1）。
 * 接在材质已有的着色器补丁后面（不覆盖原先的）。 */
export function addInstSway(material, time, amp) {
  const prev = material.onBeforeCompile, key = material.customProgramCacheKey;
  material.onBeforeCompile = (shader, renderer) => {
    if (prev) prev(shader, renderer);
    shader.uniforms.uSwayTime = time;
    shader.vertexShader = 'uniform float uSwayTime;\nattribute float aPh;\nattribute float aWt;\n' + shader.vertexShader.replace(
      '#include <begin_vertex>',
      `#include <begin_vertex>
      float sw = sin(uSwayTime * 1.6 + aPh) * ${amp} + sin(uSwayTime * 2.7 + aPh * 1.3) * ${amp * 0.4};
      float wgt = aWt * aWt;
      transformed.x += sw * wgt;
      transformed.z += sw * 0.6 * wgt;`
    );
  };
  material.customProgramCacheKey = function () { return (key ? key.call(material) : '') + '|sway' + amp; };
  material.needsUpdate = true;
  return material;
}

/* 云影：两层次噪声，按世界坐标取样，缓慢平移。强度由 uCloudK 控制（白天 1、黄昏减弱、夜里 0）。
   贴片的影子是投不到地面上的（r128 的阴影通道不收 Sprite），所以云影在着色器里算。 */
const CS_NOISE = `
float csHash(vec2 p){ p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float csNoise(vec2 p){
  vec2 i = floor(p); vec2 f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(csHash(i), csHash(i + vec2(1.0, 0.0)), u.x),
             mix(csHash(i + vec2(0.0, 1.0)), csHash(i + vec2(1.0, 1.0)), u.x), u.y);
}`;
export function makeCloudShadow() {
  const uniforms = { uCloudTime: { value: 0 }, uCloudK: { value: 1 } };
  function patch(material) {
    const prev = material.onBeforeCompile, key = material.customProgramCacheKey;
    material.onBeforeCompile = (shader, renderer) => {
      if (prev) prev(shader, renderer);
      shader.uniforms.uCloudTime = uniforms.uCloudTime;
      shader.uniforms.uCloudK = uniforms.uCloudK;
      shader.vertexShader = 'varying vec2 vCSPos;\n' + shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vec4 csp = vec4(transformed, 1.0);
        #ifdef USE_INSTANCING
        csp = instanceMatrix * csp;
        #endif
        vCSPos = (modelMatrix * csp).xz;`
      );
      shader.fragmentShader = 'uniform float uCloudTime;\nuniform float uCloudK;\nvarying vec2 vCSPos;\n' + CS_NOISE + '\n' + shader.fragmentShader.replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        float csA = csNoise(vCSPos * 0.0021 + vec2(uCloudTime * 0.020, uCloudTime * 0.007));
        float csB = csNoise(vCSPos * 0.0053 - vec2(uCloudTime * 0.014, 0.0) + 7.3);
        /* 门槛按实测定：这路噪声在岛上的均值约 0.46、标准差约 0.18。原先卡在 0.50–0.70、强度 0.26，
           几乎整座岛都在门槛下，开关云影画面一个像素都不差。 */
        diffuseColor.rgb *= 1.0 - uCloudK * 0.34 * smoothstep(0.44, 0.64, csA * 0.68 + csB * 0.32);`
      );
    };
    /* 留着原缓存键（r128 默认是 onBeforeCompile 的源码）：补丁不同的材质不共用着色器程序 */
    material.customProgramCacheKey = function () { return (key ? key.call(material) : '') + '|cs'; };
    material.needsUpdate = true;
  }
  return { uniforms, patch };
}
