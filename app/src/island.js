import THREE from './three.js';
import {scene} from './scene.js';
import {buildFloatingIslandBody} from './demo/floatingIsland.js';
import {setClouds,skyUniforms} from './demo/env.js';

/* ================= 岛体建造（island.js）——单岛无标志 =================
   唯一一座世界岛：demo「三峰一谷」地形管线（地形 / 溪流 / 岛缘跌水）。
   固定六坑布局（01.3 v2）：中心 1 + 五边形 5，坑位硬编码于 slots.js。 */

export const WORLD_ISLAND_R=880;                 /* 与 demo 同尺：三峰一谷的基准半径 */

export function buildIslandMesh(island){
  disposeIslandMesh(island);

  const scale=WORLD_ISLAND_R/21.5;
  /* occupied：这个坑里现在有没有树（只用来决定要不要在坑下垫土面；坑位坐标照旧，不写进文档） */
  const flattenLocal=island.treeSlots.map(function(s){
    return {x:s.x/scale,z:s.z/scale,r:90/scale,occupied:s.treeId!=null};
  });
  const body=buildFloatingIslandBody({
    R0:WORLD_ISLAND_R,
    flattenLocal:flattenLocal,
    skyUniforms:skyUniforms(),                /* 水面映天光用 */
    includeMini:true,
    /* 三维的贴片云不建了（2026-11-27，用户：和油画背景融不到一起）：世界页的云换成二维的云团
       （demo/clouds.js，画在岛的前后两层、带视差）。建造器里那几组云的代码原样留着，这里改回 true 就能对比。
       demo 页不走这里，照旧是三维的云 */
    includeClouds:false,
    includeFarClouds:false,                   /* 远处那四组云不建：画面让给油画背景（2026-11-25） */
    includeBirds:true
  });
  setClouds(body.clouds);
  island._dH=body.heightAt;
  island._body=body;
  island._R=WORLD_ISLAND_R;
  const g=new THREE.Group();
  g.add(body.inner);
  island.boundingBox={cx:0,cz:0,minX:-WORLD_ISLAND_R,maxX:WORLD_ISLAND_R,
    minZ:-WORLD_ISLAND_R,maxZ:WORLD_ISLAND_R};
  island.group=g;
  scene.add(g);
  return g;
}

export function disposeIslandMesh(island){
  if(!island||!island.group)return;
  if(island._body&&island._body.dispose)island._body.dispose();
  else island.group.traverse(function(o){
    if(o.geometry)o.geometry.dispose();
    if(o.material)o.material.dispose()});
  try{setClouds([])}catch(e){}
  scene.remove(island.group);
  island.group=null;
  island._body=null;
  island._dH=null;
}

/* 树的世界坐标：单岛无偏移；Y=新地形实算（坑位落点） */
export function getTreeWorldPos(island,slot){
  const y=island._dH?island._dH(slot.x,slot.z):(slot.h||10);
  return{x:slot.x,y:y,z:slot.z};
}
