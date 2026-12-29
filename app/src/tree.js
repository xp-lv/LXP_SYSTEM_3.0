import THREE from './three.js';
import {scene} from './scene.js';
import {state,data,pickMeshes,berryPick} from './state.js';
import {clamp} from './utils.js';
import {renderCrumb} from './ui.js';
import {sph,tgt,tgtGoal,cancelCamFly} from './camera.js';
import {minimapPointToWorld} from './shell-menu-model.js';
import {getTrees,getWorldIsland,treeColorOf} from './world-api.js';
import {slotOf} from './slots.js';
import {todayMounted} from './period.js';
import {makeWeekVTree} from './week-vtree.js';
import {STAGE} from './demo/stage.js';
import {buildEzTreeApp} from './demo/eztree.js';

import {store} from './store.js';

export const treeGroup=new THREE.Group();scene.add(treeGroup);
var treeReg=[];
/* 建成的东西留个目录：聚焦时按它把不在子树里的枝换成淡影、果变暗、冠层隐去 */
var treeItems=[];
/* 果登记进拾取表：果是点云不是网格，走 interact.pickBerry 的屏幕空间最近点判定 */
function registerBerries(berries){
  berries.forEach(function(b){
    b.hit={userData:{pick:{kind:'node',node:b.node,distant:false}},berry:b};
    berryPick.push({p:b.p,node:b.node,r:b.size*.5,hit:b.hit})})}
function keepItem(root,tree,active){
  treeItems.push({root:root,active:active,meshes:tree.meshes,layer:tree.layer,canopy:tree.canopy,
    bark:tree.barkMat,dim:tree.dimMat})}
function buildDemoTreeInto(t,active,noPick){
  const island=getWorldIsland();
  if(!island)return;
  const slot=slotOf(island,t);
  if(!slot)return;
  const px=slot.x, pz=slot.z;
  const gy=island._dH?island._dH(slot.x,slot.z):(slot.h||10);
  const seed=(((t.id||1)*2654435761+getTrees().indexOf(t)*97+11)>>>0)%1000000;
  const meshCb=function(m){
    if(noPick)return;
    pickMeshes.push(m);
    m.userData.pick={kind:'node',node:m.userData.node,distant:!active};
  };
  /* H 传 null：世界树的高度跟着果数长（eztree 里按 treeHeightFor 定），不再写死 */
  const tree=buildEzTreeApp(t,seed,null,{x:px,y:gy,z:pz},{
    perBranch:active,
    distant:!active,
    treeRoot:t,
    onMesh:meshCb
  });
  treeGroup.add(tree.grp);
  t._treeH=tree.H;                 /* 树高随果数长大；下划线字段 = 界面态，不入档 */
  treeReg.push({x:px,z:pz,color:treeColorOf(t),active:active,beacons:tree._beacons});
  keepItem(t,tree,active);
  if(active&&!noPick)registerBerries(tree.berries);
  return tree}
/* 活动树的高度（归档按钮、聚焦活动树的取景用）：取建成时写下的 _treeH */
export function treeHeightOf(){
  const t=data.root;
  if(t&&t._treeH)return t._treeH;
  const isl=getWorldIsland();
  const R=isl&&isl.boundingBox?isl.boundingBox.maxX:420;
  return clamp(R*0.50,140,700)}
function buildAllTrees(){
  if(todayMounted()){
    /* 今日页：世界岛仍在大岛背景里，世界树也要保留（不参与拾取）；
       卫星岛上是本周虚拟树。 */
    getTrees().forEach(function(t){ buildDemoTreeInto(t,false,true); });
    if(data.root&&getTrees().indexOf(data.root)<0)buildVirtualTree(data.root);
    return;}
  getTrees().forEach(function(t){
    if(t===data.root)return;
    buildDemoTreeInto(t,false)});
  if(data.root&&getTrees().indexOf(data.root)>=0)
    buildDemoTreeInto(data.root,true);
  /* 世界视角：卫星岛上也常驻一棵本周果树（与今日页同一棵虚拟周树） */
  if(STAGE.ready){
    var wv=makeWeekVTree();
    if(wv&&wv.children&&wv.children.length){
      wv._gx=STAGE.treeX!=null?STAGE.treeX:STAGE.x;
      wv._gz=STAGE.treeZ!=null?STAGE.treeZ:STAGE.z;
      wv._groundY=STAGE.groundY;
      buildVirtualTree(wv);
    }
  }
}
function buildVirtualTree(vr){
  if(!vr.children||!vr.children.length)return;   /* 整周无排程：不建树（空根会渲染成未排日红桩） */
  /* 今日周树高度随节点数增长（today.js 按周树节点数写入 _treeH）；
     世界视角卫星树没有 _treeH，维持 170。 */
  const H=vr._treeH||170;
  const seed=(((vr.id||1)*2654435761)>>>0)%1000000;
  const base={x:vr._gx||0,y:vr._groundY||20,z:vr._gz||0};
  const tree=buildEzTreeApp(vr,seed,H,base,{
    perBranch:true,treeRoot:vr,
    onMesh:function(m){
      pickMeshes.push(m);
      m.userData.pick={kind:'node',node:m.userData.node,distant:false};
    }});
  treeGroup.add(tree.grp);
  vr._treeH=tree.H;
  STAGE.rootR=tree.rootR;             /* 周树树干贴地的脚印：小岛上的落果要让开它（today.js） */
  keepItem(vr,tree,true);
  registerBerries(tree.berries);
}
export function disposeTree(){
  treeGroup.traverse(function(o){
    if(o.geometry)o.geometry.dispose();
    if(o.material&&!o.material.userData.shared){if(o.material.map)o.material.map.dispose();o.material.dispose()}});
  treeGroup.clear();
  pickMeshes.length=0;
  berryPick.length=0;
  treeReg.length=0;
  treeItems.length=0;
  STAGE.rootR=0;}                    /* 周树每次重建：没有树（整周无排程）时脚印归零，落果才不会被上一棵树的根挡着 */
store.on('tree:rebuildRequested',rebuild);   /* 供 ui（面包屑点击）晚绑定调用 */
/* n 是否在 root 这棵树里（含 root 自己） */
function within(root,n){
  for(var x=n;x;x=x.parent)if(x===root)return true;
  return false}
/* 聚焦淡化（selection.setFocus 发 focus:set）：聚焦子树所在的树里，不在子树里的枝换成淡影、
   不投影，果变暗，装饰冠层隐去——双击一枝之后，看到的是这一枝的结构和果。其它树不动。 */
function applyFocusDim(){
  const f=state.focus,inF=new Set();
  if(f)(function w(n){inF.add(n);(n.children||[]).forEach(w)})(f);
  treeItems.forEach(function(it){
    const owns=!!f&&within(it.root,f);       /* 聚焦的子树在这棵树里（它是根，或根的后代） */
    if(owns){
      it.meshes.forEach(function(m){
        const on=inF.has(m.userData.node);
        m.material=on?it.bark:it.dim;m.castShadow=on});
      it.layer.setDim(function(n){return inF.has(n)});
      if(it.canopy)it.canopy.visible=false;
    }else{
      it.meshes.forEach(function(m){m.material=it.bark;m.castShadow=true});
      it.layer.setDim(function(){return true});
      if(it.canopy)it.canopy.visible=true;
    }
  })}
store.on('focus:set',applyFocusDim);
export function rebuild(){
  disposeTree();
  buildAllTrees();
  applyFocusDim();
  renderCrumb();
  store.emit('tree:rebuilt')}
const mm=document.getElementById('minimap'),mg=mm.getContext('2d');
let mapSig=null;   /* 上一次绘制时的状态签名：相机与树都没动就不重画（主循环每 3 帧调用一次） */
export function drawMap(){
  const sig=Math.round(sph.r)+'|'+Math.round(tgt.x)+'|'+Math.round(tgt.z)+'|'+treeReg.length+'|'+
    treeReg.map(function(r){return r.x+','+r.z+','+r.color+','+(r.active?1:0)+','+r.beacons.length}).join(';');
  if(sig===mapSig)return;
  mapSig=sig;
  mg.clearRect(0,0,170,170);
  mg.fillStyle='rgba(200,210,235,.45)';mg.font='10px sans-serif';mg.fillText('导航图',10,16);
  const s=(78)/640,cx=85,cy=88;
  mg.strokeStyle='rgba(140,170,255,.12)';mg.beginPath();mg.arc(cx,cy,52,0,7);mg.stroke();
  for(const reg of treeReg){
    const x=cx+reg.x*s,y=cy+reg.z*s;
    if(Math.hypot(x-cx,y-cy)>66)continue;
    mg.fillStyle=reg.color;mg.globalAlpha=reg.active?1:.55;
    mg.beginPath();mg.arc(x,y,reg.active?5:3.6,0,7);mg.fill();
    mg.globalAlpha=1;
    mg.fillStyle='#FF4433';
    for(const b of reg.beacons){
      mg.beginPath();mg.arc(cx+b.x*s,cy+b.z*s,1.8,0,7);mg.fill()}}
  mg.strokeStyle='rgba(255,255,255,.5)';mg.lineWidth=1.2;
  mg.beginPath();mg.arc(cx+tgt.x*s,cy+tgt.z*s,clamp(sph.r*.09,7,26),0,7);mg.stroke()}

/* 小地图可交互：点击或拖动把镜头注视目标平移到对应世界 XZ（仅平移 tgtGoal，不改旋转/缩放） */
(function(){
  if(!mm||typeof mm.addEventListener!=='function')return;
  let mapDrag=false;
  function panMapTo(e){
    const r=mm.getBoundingClientRect();
    if(!r||!r.width||!r.height)return;
    const w=minimapPointToWorld(e.clientX-r.left,e.clientY-r.top,r.width,r.height);
    cancelCamFly();
    tgtGoal.x=w.x;tgtGoal.z=w.z;
  }
  mm.addEventListener('pointerdown',function(e){
    if(e.button&&e.button!==1)return;
    e.preventDefault();
    mapDrag=true;
    try{if(mm.setPointerCapture)mm.setPointerCapture(e.pointerId)}catch(_){}
    panMapTo(e);
  });
  mm.addEventListener('pointermove',function(e){if(mapDrag)panMapTo(e)});
  function endMapDrag(e){
    mapDrag=false;
    try{if(mm.releasePointerCapture)mm.releasePointerCapture(e&&e.pointerId)}catch(_){}
  }
  mm.addEventListener('pointerup',endMapDrag);
  mm.addEventListener('pointercancel',endMapDrag);
})();
