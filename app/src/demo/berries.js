/* ================= 果穗的渲染层（three.js）：一颗果 = 点云里的一个点 =================
   每棵树一组 Points（一张 4×4 图集，按状态取格），红光是叠在上面的一层 Points，
   悬停 / 选中各一圈光环。果有真实的世界大小（越近越大），但屏幕像素被钳在 [下限, 上限]：
   远看不缩成噪点，近看不胀成贴纸——果穗远看融成色块、拉近才分得开，靠的就是这一条。
   颜色不走色调映射：与原来的花 / 金叶贴片（toneMapped:false）同一观感。
   全部树共用两个材质（果 / 红光），每帧只更新几个 uniform；聚焦淡化走逐顶点的 aDim。 */
import THREE from '../three.js';
import {renderer,camera,scene} from '../scene.js';
import {state} from '../state.js';
import {getMarkerTextures} from '../../../ez-tree/src/lxp/decor.js';

/* 状态 → 图集格号（红果与逾期共用一格） */
export const CELL={day:0,done:1,dayless:2,overdue:2,dropped:3,mark:4};
const GLOW_CELL=5;                       /* 第 2 行第 2 格：红光（叠加层专用） */
const PX_MIN=5,PX_MAX=34,PX_RING=1.9;    /* 果的屏幕像素下限 / 上限（CSS px）、光环相对果的倍数 */

let _atlas=null;
function atlas(){
  if(_atlas)return _atlas;
  const T=getMarkerTextures(),cv=document.createElement('canvas');
  cv.width=cv.height=256;const g=cv.getContext('2d');
  g.clearRect(0,0,256,256);
  /* 0 粉花 = 已排日：原贴片的花瓣偏白，远看和岛上的白色野花分不清——在格内染成粉色 */
  const tint=document.createElement('canvas');tint.width=tint.height=64;
  const tg=tint.getContext('2d');
  tg.drawImage(T.flower.image,0,0);
  tg.globalCompositeOperation='source-atop';tg.fillStyle='rgba(240,150,190,.62)';tg.fillRect(0,0,64,64);
  g.drawImage(tint,0,0);
  g.drawImage(T.gold.image,64,0);                        /* 1 金叶 = 已完成 */
  const at=(i,draw)=>{g.save();g.translate((i%4)*64,Math.floor(i/4)*64);draw(g);g.restore()};
  at(2,c=>{                                             /* 2 红果 = 未排日 / 逾期 */
    c.strokeStyle='#6d4a2a';c.lineWidth=2.6;c.lineCap='round';
    c.beginPath();c.moveTo(33,17);c.quadraticCurveTo(35,9,43,6);c.stroke();
    c.fillStyle='#7fae55';c.beginPath();c.ellipse(38,11,7,3.2,-.5,0,7);c.fill();
    const gr=c.createRadialGradient(26,25,2,32,36,23);
    gr.addColorStop(0,'#ffd9cf');gr.addColorStop(.42,'#f26a5c');gr.addColorStop(1,'#a81f17');
    c.fillStyle=gr;c.beginPath();c.arc(32,36,20,0,7);c.fill();
    c.fillStyle='rgba(255,255,255,.5)';c.beginPath();c.ellipse(25,28,5.4,3.6,-.6,0,7);c.fill();
  });
  at(3,c=>{                                             /* 3 灰果 = 已放弃 / 不算数（暗一截、小一号，别和粉花弄混） */
    const gr=c.createRadialGradient(27,27,2,32,34,21);
    gr.addColorStop(0,'#a9adb8');gr.addColorStop(.5,'#555963');gr.addColorStop(1,'#22242b');
    c.fillStyle=gr;c.beginPath();c.arc(32,34,19,0,7);c.fill();
    c.strokeStyle='rgba(40,42,50,.5)';c.lineWidth=1.4;
    c.beginPath();c.moveTo(24,26);c.quadraticCurveTo(32,34,40,27);c.stroke();
  });
  at(4,c=>{                                             /* 4 淡色菱点 = 里程碑等非排期卡 */
    c.fillStyle='rgba(237,239,247,.92)';c.strokeStyle='rgba(139,150,248,.9)';c.lineWidth=2.2;
    c.beginPath();c.moveTo(32,10);c.lineTo(50,32);c.lineTo(32,54);c.lineTo(14,32);c.closePath();c.fill();c.stroke();
  });
  at(5,c=>{                                             /* 5 红光（叠加层；与原先断枝端盖的柔光同一组色） */
    const gr=c.createRadialGradient(32,32,2,32,32,30);
    gr.addColorStop(0,'rgba(255,170,125,.9)');gr.addColorStop(.35,'rgba(236,92,62,.34)');gr.addColorStop(1,'rgba(210,55,40,0)');
    c.fillStyle=gr;c.beginPath();c.arc(32,32,30,0,7);c.fill();
  });
  const tex=new THREE.CanvasTexture(cv);
  tex.flipY=false;tex.generateMipmaps=false;
  tex.minFilter=THREE.LinearFilter;tex.magFilter=THREE.LinearFilter;
  return _atlas=tex}

/* 顶点：果的世界尺寸 aSize × 每单位像素 uScale ÷ 距离 = 屏幕像素，再钳到 [uMin,uMax]。
   片元：按格号从图集取样（四周留 1px，避免线性滤波串到邻格）。 */
const VERT=`attribute float aSize;attribute float aCell;attribute float aDim;
uniform float uScale;uniform float uMin;uniform float uMax;
varying float vCell;varying float vDim;
void main(){
  vec4 mv=modelViewMatrix*vec4(position,1.0);
  gl_PointSize=clamp(aSize*uScale/max(0.001,-mv.z),uMin,uMax);
  gl_Position=projectionMatrix*mv;
  vCell=aCell;vDim=aDim;}`;
const FRAG=`uniform sampler2D uMap;uniform float uOpacity;
varying float vCell;varying float vDim;
void main(){
  vec2 uv=(vec2(mod(vCell,4.0),floor(vCell/4.0))*64.0+1.0+gl_PointCoord*62.0)/256.0;
  vec4 t=texture2D(uMap,uv);
  float a=t.a*uOpacity*mix(0.14,1.0,vDim);
  if(a<0.02)discard;
  gl_FragColor=vec4(t.rgb,a);}`;
const GLOW_FRAG=`uniform sampler2D uMap;uniform float uOpacity;
void main(){
  vec2 uv=(vec2(1.0,1.0)*64.0+1.0+gl_PointCoord*62.0)/256.0;
  vec4 t=texture2D(uMap,uv);
  float a=t.a*uOpacity;if(a<0.01)discard;
  gl_FragColor=vec4(t.rgb,a);}`;

let MAT=null,GLOW=null;
function materials(){
  if(MAT)return {MAT,GLOW};
  const uni=()=>({uMap:{value:atlas()},uOpacity:{value:1},uScale:{value:900},uMin:{value:PX_MIN},uMax:{value:PX_MAX}});
  /* 深度测试照常开着：果被枝干、地形挡住是自然的（试过关掉——主岛的果会透过卫星岛的地面浮出来）。
     不想被装饰叶片挡住，办法在叶子那边：冠层叶片不写深度（eztree.ensureLeafMat）。 */
  MAT=new THREE.ShaderMaterial({vertexShader:VERT,fragmentShader:FRAG,uniforms:uni(),
    transparent:true,depthWrite:false});
  GLOW=new THREE.ShaderMaterial({vertexShader:VERT,fragmentShader:GLOW_FRAG,uniforms:uni(),
    transparent:true,depthWrite:false,blending:THREE.AdditiveBlending});
  MAT.userData.shared=GLOW.userData.shared=true;     /* 全部树共用：tree.disposeTree 不回收 */
  GLOW.uniforms.uOpacity.value=.3;
  return {MAT,GLOW}}

/** 一棵树的果层。
 *  @param berries [{p:Vector3 世界坐标,node,state,size(世界直径)}]
 *  @param glows   [{p,size,node?}]  红果的柔光；没有 node 的是「光杆枝头」那一点红光（目标还没分解）
 *  @returns {{group, setDim(function(node):boolean), dispose()}}  setDim：聚焦时把不在子树里的果变暗 */
export function createBerryLayer(berries,glows){
  const M=materials(),group=new THREE.Group(),dim=[];
  group.name='lxpBerries';
  const build=function(list,isGlow){
    if(!list.length)return;
    const n=list.length,pos=new Float32Array(n*3),size=new Float32Array(n),cell=new Float32Array(n),dm=new Float32Array(n);
    list.forEach(function(b,i){
      pos[i*3]=b.p.x;pos[i*3+1]=b.p.y;pos[i*3+2]=b.p.z;
      size[i]=isGlow?b.size*2.6:b.size;
      cell[i]=isGlow?GLOW_CELL:(b.cell!=null?b.cell:CELL[b.state]);
      dm[i]=1});
    const geo=new THREE.BufferGeometry();
    geo.setAttribute('position',new THREE.BufferAttribute(pos,3));
    geo.setAttribute('aSize',new THREE.BufferAttribute(size,1));
    geo.setAttribute('aCell',new THREE.BufferAttribute(cell,1));
    geo.setAttribute('aDim',new THREE.BufferAttribute(dm,1));
    list.forEach(function(b,i){if(b.node)dim.push({node:b.node,i,attr:geo.attributes.aDim})});
    const pts=new THREE.Points(geo,isGlow?M.GLOW:M.MAT);
    pts.renderOrder=isGlow?7:6;            /* 果先画、红光叠在上面 */
    pts.frustumCulled=false;
    group.add(pts)};
  build(berries,false);build(glows,true);
  return {group,
    setDim:function(inside){
      dim.forEach(function(d){d.attr.array[d.i]=inside(d.node)?1:0});
      group.children.forEach(function(c){c.geometry.attributes.aDim.needsUpdate=true})},
    dispose:function(){group.children.forEach(function(c){c.geometry.dispose()});group.clear()}}}

/* ---------- 光环：悬停（白）/ 选中（紫），跟着被指的果或枝头，屏幕上大小不变 ---------- */
let ringHover=null,ringSel=null,pxPerUnit=0;
function ringTexture(){
  const cv=document.createElement('canvas');cv.width=cv.height=64;
  const g=cv.getContext('2d');
  g.strokeStyle='rgba(255,255,255,.28)';g.lineWidth=7;
  g.beginPath();g.arc(32,32,25,0,7);g.stroke();
  g.strokeStyle='#ffffff';g.lineWidth=3;
  g.beginPath();g.arc(32,32,25,0,7);g.stroke();
  return new THREE.CanvasTexture(cv)}
function ensureRings(){
  if(ringHover)return;
  const tex=ringTexture(),mk=function(color,op){
    const s=new THREE.Sprite(new THREE.SpriteMaterial({map:tex,color:color,transparent:true,opacity:op,
      depthTest:false,depthWrite:false,toneMapped:false}));
    s.renderOrder=999;s.visible=false;scene.add(s);return s};
  ringHover=mk(0xffffff,.85);ringSel=mk(0x8B96F8,1)}
const _v=new THREE.Vector3();
function placeRing(sp,node){
  if(!node||!node.pos||!node._r){sp.visible=false;return}
  _v.copy(node.pos).applyMatrix4(camera.matrixWorldInverse);
  const z=-_v.z;
  if(!(z>1)){sp.visible=false;return}
  const px=Math.max(PX_MIN,Math.min(PX_MAX,node._r*2*pxPerUnit/z));
  sp.position.copy(node.pos);sp.scale.setScalar(px*PX_RING*z/pxPerUnit);sp.visible=true}

/** 主循环每帧调用：像素比例、红光呼吸、光环落位 */
export function stepBerries(t){
  const M=materials(),dpr=renderer.getPixelRatio();
  pxPerUnit=renderer.domElement.height/(2*Math.tan(camera.fov*Math.PI/360));
  M.MAT.uniforms.uScale.value=pxPerUnit;M.GLOW.uniforms.uScale.value=pxPerUnit;
  M.MAT.uniforms.uMin.value=PX_MIN*dpr;M.MAT.uniforms.uMax.value=PX_MAX*dpr;
  M.GLOW.uniforms.uMin.value=PX_MIN*dpr*1.6;M.GLOW.uniforms.uMax.value=PX_MAX*dpr*2.2;
  M.GLOW.uniforms.uOpacity.value=.30*(.9+.1*Math.sin(t*1.6));
  ensureRings();
  if(state.view!=='world'&&state.view!=='today'){ringHover.visible=ringSel.visible=false;return}
  placeRing(ringHover,state.hovered);placeRing(ringSel,state.hoverLock)}
