import THREE from './three.js';
import {renderer,camera,fixAspect} from './scene.js';
import {state,pickMeshes,planetPick,berryPick} from './state.js';
import {clamp} from './utils.js';
import {sph,sphGoal,tgtGoal,cancelCamFly,flyTo} from './camera.js';
import {enterPlanet,exitPlanet,buildPlanet,snapPlanetCam} from './planet.js';
import {activateTreeByRef,getTrees} from './world.js';
import {setFocus,setHoverLock,escStep,clearAll} from './selection.js';
import {store} from './store.js';

/* ================= 交互模块（08）——输入接听 + 拾取路由注册表 =================
   机制 D：一切可拾取物带 userData.pick={kind,...}；本表是 08.3 路由表的代码形态。
   机制 F：focus/selected/hoverLock 只经 selection.js 写（自动同步面包屑/卡片）。 */

const ray=new THREE.Raycaster(),mouse=new THREE.Vector2(-2,-2);
/* 鼠标位置记进 state.pointer（悬停卡跟着它走）。只有鼠标真在 3D 画布上才拾取：
   鼠标在面板或选中的卡片上时，射线会穿到底下的节点，卡片就会乱跳。 */
function aim(e){
  state.pointer.x=e.clientX;state.pointer.y=e.clientY;
  state.pointer.on=e.target===cv;
  mouse.x=(e.clientX/innerWidth)*2-1;mouse.y=-(e.clientY/innerHeight)*2+1}
/* 拾取结果缓存：主循环每帧都来问"鼠标底下是哪个任务"，但只有在鼠标、相机或可拾取网格变了的时候
   答案才可能变。此前每帧都对全部可拾取网格做一遍射线求交，没人动鼠标也一样。
   只缓存树模式：树网格在两次重建之间是世界空间里静止的；星球模式下的球每帧都在公转，不能缓存。 */
let _pickSig=null,_pickObj=null,_pickValid=false,_pickFirst=null;
/* 果的拾取（果穗树）：果是点云不是网格，射线求交用不上——把果心投影到屏幕，取指针附近最近的那个
   （两颗果的命中圈重叠时取离镜头近的）。命中半径 = 果的屏幕半径，钳在 9–18px。
   同样带签名缓存：果在两次重建之间不动，只有指针或相机变了答案才可能变。 */
const _bv=new THREE.Vector3();let _bSig=null,_bObj=null,_bValid=false,_bFirst=null;
function pickBerry(){
  const pool=berryPick;
  if(!pool.length)return null;
  const px=state.pointer.x,py=state.pointer.y;
  const sig=px+','+py+'|'+camera.matrixWorld.elements.join(',')+'|'+camera.projectionMatrix.elements.join(',')+
    '|'+innerWidth+'x'+innerHeight+'|'+pool.length;
  if(_bValid&&_bSig===sig&&_bFirst===pool[0])return _bObj;
  const k=(innerHeight/2)/Math.tan(camera.fov*Math.PI/360);
  let best=null,bestD=Infinity,bestZ=Infinity;
  for(const b of pool){
    _bv.copy(b.p).applyMatrix4(camera.matrixWorldInverse);
    const z=-_bv.z;
    if(!(z>1))continue;
    const sx=innerWidth/2+_bv.x*k/z,sy=innerHeight/2-_bv.y*k/z;
    const lim=Math.max(9,Math.min(18,b.r*k/z));
    const dx=sx-px,dy=sy-py,d=dx*dx+dy*dy;
    if(d>lim*lim)continue;
    if(d<bestD||(d===bestD&&z<bestZ)){bestD=d;bestZ=z;best=b.hit}
  }
  _bSig=sig;_bFirst=pool[0];_bObj=best;_bValid=true;
  return best}
export function pickHit(){
  if(!state.pointer.on)return null;
  const tree=state.mode!=='planet';
  const pool=tree?pickMeshes:planetPick;
  const first=pool.length?pool[0]:null;
  if(tree){
    const berry=pickBerry();          /* 先果后枝：指到果上就是那个任务，指到枝干上才是容器 */
    if(berry)return berry;
    const sig=mouse.x+','+mouse.y+'|'+camera.position.x.toFixed(3)+','+camera.position.y.toFixed(3)+','+camera.position.z.toFixed(3)+
      '|'+camera.quaternion.x.toFixed(5)+','+camera.quaternion.y.toFixed(5)+','+camera.quaternion.z.toFixed(5)+','+camera.quaternion.w.toFixed(5)+
      '|'+camera.projectionMatrix.elements[0].toFixed(6)+'|'+pool.length;
    if(_pickValid&&_pickSig===sig&&_pickFirst===first)return _pickObj;
    ray.setFromCamera(mouse,camera);
    const hit=ray.intersectObjects(pool,false)[0];
    _pickSig=sig;_pickFirst=first;_pickObj=hit?hit.object:null;_pickValid=true;
    return _pickObj;
  }
  ray.setFromCamera(mouse,camera);
  const hit=ray.intersectObjects(pool,false)[0];
  return hit?hit.object:null;
}
export function pickNode(){
  const o=pickHit();
  if(!o)return null;
  if(o.userData.pick)return o.userData.pick.node||null;
  return o.userData.node||null;
}

/* —— 路由注册表（08.3 的代码形态）：世界 4 条 + 星球 3 条 = 7 条，全部经 pick.kind 分发 —— */
var ROUTES={
  node:function(n,pt){                          // 单击任务＝选中（卡片固定在点击处，可直接去规划页）；点别的树＝切换
    if(state.view==='today')return;             // 今日：果不打勾（R28——完成/撤回唯一入口=清单点环）
    if(getTrees().indexOf(n)>=0){activateTreeByRef(n);return}   // W4
    setHoverLock(n,pt);
  },
  fallen:function(n){                            // 落果 → 补点选择器（T5）
    import('./today.js').then(function(t){t.openFallenMkp(n)});
  },
  pile:function(){                               // 落叶堆 → 历史欠账
    import('./today.js').then(function(t){t.openBacklogPanel()});
  },
  'planet-center':function(n){                   // 星球：中心球 → 返回上级 / 到顶退出（P3）
    const up=n.parent;
    if(up&&!up.leaf){buildPlanet(up);state.planetT=0;snapPlanetCam(up,state.planetViewR);setHoverLock(null)}
    else exitPlanet();
  },
  'planet-child':function(n){                    // 星球：行星 → 下钻（P2）
    buildPlanet(n);state.planetT=0;snapPlanetCam(n,state.planetViewR);setHoverLock(null);
  },
  'planet-leaf':function(n){                     // 星球：叶球 → 悬停锁定
    setHoverLock(n);
  }
};

const cv=renderer.domElement;
let drag=null,downInfo=null;
cv.addEventListener('contextmenu',function(e){e.preventDefault()});
cv.addEventListener('pointerdown',function(e){cancelCamFly();downInfo={x:e.clientX,y:e.clientY,b:e.button};
  drag={x:e.clientX,y:e.clientY,mode:(e.button===2||e.button===1||e.shiftKey)?'pan':'rot'}});
addEventListener('pointerup',function(e){
  if(downInfo){
    const clicked=Math.hypot(e.clientX-downInfo.x,e.clientY-downInfo.y)<5;
    aim(e);
    const hit=pickHit(),pick=hit&&hit.userData.pick;
    if(e.button===2&&clicked){                          // 右键：星球进出（W6 仅树根）/ 叶子选中
      if(state.mode==='planet'){exitPlanet();downInfo=null;drag=null;return}
      const n=pickNode();
      if(state.view!=='today'&&n&&getTrees().indexOf(n)>=0&&n.children&&n.children.length)enterPlanet(n);
      else if(n&&n.leaf)setHoverLock(n,{x:e.clientX,y:e.clientY});
    }else if(e.button===0&&clicked){
      if(pick&&ROUTES[pick.kind])ROUTES[pick.kind](pick.node,{x:e.clientX,y:e.clientY});
      else setHoverLock(null);                          /* 点空白处＝取消选中 */
    }
  }
  downInfo=null;drag=null});
addEventListener('pointermove',function(e){
  if(drag){const dx=e.clientX-drag.x,dy=e.clientY-drag.y;drag.x=e.clientX;drag.y=e.clientY;
    if(drag.mode==='rot'){sphGoal.t-=dx*.0045;sphGoal.p=clamp(sphGoal.p-dy*.0045,.15,1.5)}
    else{const k=sph.r*.0011,right=new THREE.Vector3().setFromMatrixColumn(camera.matrix,0),
      up=new THREE.Vector3().setFromMatrixColumn(camera.matrix,1);
      tgtGoal.addScaledVector(right,-dx*k).addScaledVector(up,dy*k)}}
  aim(e)});
cv.addEventListener('pointerleave',function(){state.pointer.on=false});   /* 鼠标出窗：不再悬停任何节点 */
addEventListener('wheel',function(e){if(e.target!==cv)return;e.preventDefault();cancelCamFly();
  sphGoal.r=clamp(sphGoal.r*(1+e.deltaY*.001),150,3600)},{passive:false});

/* 双击聚焦（W5）：子树包围盒（pos 已全树回写，远景树可用） */
cv.addEventListener('dblclick',function(e){
  aim(e);cancelCamFly();
  const n=pickNode();
  if(!n||!n.pos)return;
  if(n===state.focus){setFocus(null);return}
  let cx=0,cy=0,cz=0,cnt=0;
  (function w(m){if(!m.pos)return;cx+=m.pos.x;cy+=m.pos.y;cz+=m.pos.z;cnt++;
    m.children.forEach(function(c){w(c)})})(n);
  if(!cnt)return;
  cx/=cnt;cy/=cnt;cz/=cnt;
  let R=0;
  (function w2(m){if(!m.pos)return;const d=Math.hypot(m.pos.x-cx,m.pos.y-cy,m.pos.z-cz)+(m._r||8);
    if(d>R)R=d;m.children.forEach(function(c){w2(c)})})(n);
  if(!R)return;
  setFocus(n);setHoverLock(null);   /* 聚焦后卡片回到跟着鼠标预览：选中的卡会挡住悬停 */
  tgtGoal.set(cx,cy,cz);sphGoal.r=clamp(R*2.6,320,2400);sphGoal.p=.98;
});

/* 大纲行点击与世界搜索定位：聚焦该子树并飞镜头取景（与双击聚焦同一取景算法） */
store.on('world:locateNode',function(n){
  if(!n||state.mode==='planet'||state.view!=='world')return;
  setFocus(n);
  flyTo(n);
});

/* Esc 逐层退出（G3；链本体在 selection.escStep）。
   菜单弹层由 shell-menus.js 在 window 捕获阶段先关闭并消费事件；
   模态/文献库/归档框自身处理 Esc 后打 __lxpHandled 标记，这里都不重复触发镜头重置。 */
addEventListener('keydown',function(e){
  if(state.view!=='world'&&state.view!=='today')return;
  if(e.key==='Escape'){
    if(e.defaultPrevented||e.__lxpHandled)return;
    if(document.querySelector('.plb-overlay,.plr-overlay,.gv-ov,.pt-np-ov,.lx-confirm-mask,#archiveConfirm'))return;
    const dk=document.getElementById('dock');          /* 兜底：若工具菜单仍开着先收菜单 */
    if(dk&&dk.classList.contains('show')){store.emit('tools:close');return}
    if(state.view==='today'&&state.mode!=='planet'){   // 今日：回固定机位（T8，与进入同源 frameToday）
      import('./camera.js').then(function(c){c.frameToday()});
      setHoverLock(null);return;
    }
    escStep();
  }
});
addEventListener('resize',function(){fixAspect()});
document.getElementById('btnHome').onclick=function(){clearAll()};   // W11 回正
