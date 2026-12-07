import THREE from './three.js';
import {clamp} from './utils.js';
import {STAGE} from './demo/stage.js';
import {camera} from './scene.js';
import {state} from './state.js';

/* ================= 轨道相机（缓动量 sph/tgt + 目标量 sphGoal/tgtGoal） =================
   世界岛半径 880（三峰一谷），总览距离按岛幅自适应；
   今日小岛悬在同一片天空的另一处，frameToday 只改 tgt/r，不切换场景。 */
export const sph={r:1900,t:.6,p:.92},sphGoal={r:1900,t:.6,p:.92};
export const tgt=new THREE.Vector3(0,150,0),tgtGoal=tgt.clone();
let camHome=null;                                  /* 回中目标由 world 注入（跟随世界岛） */
/* 全景机位（2026-11-27）：镜头「回家」时的目标、距离、俯仰、方位。world 注入的回中函数每跑一次就记一次。
   画和云跟着视角动多少，都以它为基准（demo/backdrop-model.followOf / clouds-model.cloudRect）：
   拖动时镜头离这个机位转了多少、目标挪了多少，画和云就照这个挪——只看现在的视角，不累加、不回弹。 */
export const homePose={t:0,p:.85,r:1900,tgt:new THREE.Vector3(0,150,0),ok:false};

/* 视图切换：球坐标缓动（不改变视角，只改目标/距离），2.2s 精确到位 */
export const camEase={
  active:false,t0:0,dur:2200,
  fromR:0,fromT:0,fromP:0,fromTgt:new THREE.Vector3(),
  toR:0,toT:0,toP:0,toTgt:new THREE.Vector3()
};
export function cancelCamFly(){camEase.active=false}
export function startCamEase(dur){
  camEase.active=true;
  camEase.t0=performance.now();
  camEase.dur=dur||2200;
  camEase.fromR=sph.r;camEase.fromT=sph.t;camEase.fromP=sph.p;camEase.fromTgt.copy(tgt);
  camEase.toR=sphGoal.r;camEase.toT=sphGoal.t;camEase.toP=sphGoal.p;camEase.toTgt.copy(tgtGoal);
}
export function setCamHome(fn){
  camHome=fn?function(){fn();
    homePose.tgt.copy(tgtGoal);homePose.r=sphGoal.r;homePose.p=sphGoal.p;homePose.t=sphGoal.t;homePose.ok=true}:null}
export function resetCam(){
  cancelCamFly();
  sphGoal.r=1900;sphGoal.t=0;sphGoal.p=.85;
  if(camHome)camHome();else{tgtGoal.set(0,150,0);
    homePose.tgt.copy(tgtGoal);homePose.r=sphGoal.r;homePose.p=sphGoal.p;homePose.t=sphGoal.t;homePose.ok=true}
}
/* 视口贴合（2026-12-01，屏幕1 竖屏；2026-12-04 从 loop.js 移到这里，env 的雾补偿也要用）：
   透视相机的竖向视角是定的（50°），横向视野 = 2·tan25°·aspect——竖屏/窄窗口时横向只有一点点，岛会被左右裁掉。
   镜头按 K/aspect 往后退（K = 想让画面「和 K:1 一样宽」）：世界页 K=1.05；今日页 K=1.45（下 44% 是任务面板）。
   横屏（aspect ≥ K）为 1，一格不动。 */
export function camFit(){
  const a=camera.aspect,K=state.view==='today'?1.45:1.05;
  return a<K?K/Math.max(a,0.35):1;
}
/* 首帧直接落位（boot 用，2026-12-04）：不缓动，避免「先近后远、越等越蒙」的 0.5s */
export function snapCam(){
  sph.r=sphGoal.r;sph.t=sphGoal.t;sph.p=sphGoal.p;tgt.copy(tgtGoal);
}
/* 面包屑点击后聚焦某个节点：目标点取其子树的中心，距离按子树范围自适应（与画布双击聚焦同一套算法）。
   范围取各节点的 pos 加它的 _r（果穗树建树时回写：果 = 果的半径，枝 = 果穗半径）。
   此前写的是 node.radius——那个字段没有任何地方赋值，算出来是 NaN：相机半径一旦成了 NaN
   整个画面就是黑的，只有「视角回正」能救回来。 */
export function flyTo(n){
  if(!n||!n.pos)return false;
  cancelCamFly();
  let cx=0,cy=0,cz=0,cnt=0;
  (function w(m){if(!m.pos)return;cx+=m.pos.x;cy+=m.pos.y;cz+=m.pos.z;cnt++;m.children.forEach(w)})(n);
  if(!cnt)return false;
  cx/=cnt;cy/=cnt;cz/=cnt;
  let R=0;
  (function w2(m){if(!m.pos)return;R=Math.max(R,Math.hypot(m.pos.x-cx,m.pos.y-cy,m.pos.z-cz)+(m._r||8));m.children.forEach(w2)})(n);
  tgtGoal.set(cx,cy,cz);
  sphGoal.r=clamp(R*2.6,320,2400);sphGoal.p=.98;
  return true;
}
/* 今日小岛固定机位（与 Esc 回机位共用同一取景）。
   树高随本周节点数增长，机位按树高适度后退并略微抬高目标，
   让大树占据更大画面，同时树顶不超出视野。 */
let todayCamInit=false;
export function frameToday(treeH){
  /* 今日页 = 世界岛右下方那座石环卫星岛；只改目标/距离，不改当前视角。
     首次进入今日时，初始视角正对心形底部尖尖（local +Z）。 */
  if(!todayCamInit){
    sphGoal.t=0;
    sphGoal.p=.85;
    todayCamInit=true;
  }
  const H=treeH||STAGE.treeH||170;
  /* 横屏右边有任务面板时（state.tpSideW，today.js 的 tpPushH 写），loop.js 的 camTarget 把岛挪到面板左边那一段的正中（2026-12-06）。
     那一段只有屏宽的七成：起步距离从 500 提到 600，岛的左右沿才不至于顶到屏幕边和面板；大树本来就远，不变 */
  sphGoal.r=clamp(500+(H-170)*.8,state.tpSideW>0?600:500,700);
  tgtGoal.set(STAGE.tipX,STAGE.tipY+(H-170)*.45,STAGE.tipZ);
  startCamEase(2200);
}
