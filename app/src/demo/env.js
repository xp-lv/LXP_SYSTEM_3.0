import THREE from '../three.js';
import {scene,renderer,amb,dl,fillLight,hemi,pl} from '../scene.js';
import {camFit} from '../camera.js';
import {state} from '../state.js';
import {C,lerp,mulberry32,makeGlowTex} from './core.js';
import {setFloatingIslandEnv} from './floatingIsland.js';
import {driftWrap} from './island-life-model.js';
import {setBackdropWeights,setBackdropGradient,stepBackdrop,backdropStyle} from './backdrop.js';
import {inkPaper} from './backdrop-ink.js';
import {SKY_REFLECTION} from './island-palette.js';
import {setCloudWeights,stepClouds} from './clouds.js';

/* ================= demo 环境层（移植自 demo/tree-proj/js/01-env.js + 03 时段预设） =================
   昼昏夜三预设（接管 app 的实时钟天光）+ 云 + 光尘萤火虫。
   背景自 2026-11-25 起是一张贴在屏幕上的油画（demo/backdrop.js）：这里原来的天穹、星点、太阳贴片已经撤掉，
   画里的星月日由那张画自己带；这里只把三张画的权重（wDay / wDusk / wNight）和渐变天色每帧递过去。
   光源复用 scene.js 的 amb/dl/hemi/fillLight，不新增平行灯。 */

renderer.shadowMap.enabled=true;
renderer.shadowMap.type=THREE.PCFSoftShadowMap;
scene.environment=null;                      /* demo 走三灯+天穹，不要 IBL 浸光 */
state.demoEnv=true;                          /* 接管天光：scene.updateDayLight 挂起 */

/* 自动昼夜（10.1 v3）：跟随时钟选时段预设——唯一行为（手动时段切换已按需求移除）。
   白天 6:00–17:00 · 黄昏 17:00–19:30 · 夜晚其余。 */
function autoPreset(){
  var d=new Date(),h=d.getHours()+d.getMinutes()/60;
  return h>=6&&h<17?'day':h>=17&&h<19.5?'dusk':'night'}

/* （旧管线的风摆均匀量 wind 与"木质影子深度材质"已随 goal.js 一并删除：
   风摆均匀量只有被删掉的 windify 会绑定到材质上，留着只是每帧空转；
   现行树的摆动由 ez-tree 自己的着色器负责。） */

/* —— 天色（随昼夜缓动） ——
   这三个颜色原先刷在天穹上；天穹撤掉后只剩一个用处：岛上的水面拿它映天光——由 island.js 递给岛的建造器，
   不让造景模块反向 import 这里。 */
var skyUni={
  cTop:{value:C(0x35589e)},cMid:{value:C(0x6f8fc9)},cBot:{value:C(0x1a2440)},
  sunDir:{value:new THREE.Vector3(.35,.75,.4).normalize()},
  sunCol:{value:C(0xfff2d8)}};
export function skyUniforms(){return {cTop:skyUni.cTop,cMid:skyUni.cMid,cBot:skyUni.cBot}}

/* —— 云 —— */
var glowTex=makeGlowTex();

/* 云由浮空岛造景模块（demo/floatingIsland.js）提供，保留 app 的时段染色与漂移。
   baseTint：这朵云自己的冷暖微差（建岛末尾已转成线性）。时段色要乘在它上面，而不是把它盖掉。 */
var clouds=[];
export function setClouds(list){
  clouds.length=0;
  if(list)for(var i=0;i<list.length;i++){
    var c=list[i];
    if(c.material&&!c.userData.baseTint)c.userData.baseTint=c.material.color.clone();
    clouds.push(c)}
}
var _cloudLin=new THREE.Color();

/* —— 光尘（昼）& 萤火虫（夜） —— */
function makeMotes(n,sx,y0,dy,col,size){
  var g=new THREE.BufferGeometry(),p=[],r=mulberry32(n*13),i;
  for(i=0;i<n;i++)p.push((r()-.5)*sx,y0+r()*dy,(r()-.5)*sx);
  g.setAttribute('position',new THREE.Float32BufferAttribute(p,3));
  var m=new THREE.Points(g,new THREE.PointsMaterial({color:col,size:size,transparent:true,
    opacity:.5,blending:THREE.AdditiveBlending,depthWrite:false,sizeAttenuation:true,
    map:glowTex}));
  m.userData.base=p.slice();
  scene.add(m);return m}
var motes=makeMotes(80,900,10,260,0xffe9c0,2.4);
var flies=makeMotes(52,620,14,150,0xffdf8f,2.8);
flies.material.opacity=0;

/* ================= 时段预设（demo 原版） =================
   wDay / wDusk / wNight：三张油画背景各占多少（0 或 1）。它们是普通数值，下面的缓动循环会自动把 0 ↔ 1 平滑过去，
   所以换时段时画是交叉淡入的，和灯光、雾走同一条缓动。
   fogD（2026-11-27）：雾在这里的第二个用处是「空气」——岛离镜头远，隔着一层空气看，该比近处淡一点、亮一点。
     原先的浓度在全景机位上只蒙住岛的 1–7%，岛的饱和度是背景画的十几倍、暗一大截，像贴上去的。
     现在近缘约 7%、岛心约 17%、远缘约三成：近实远虚，拉近镜头雾自然变薄，细节和颜色都回来。
     雾色取画里岛背后那一片的天色（空气透视：远的东西往它背后的颜色里靠）。
   cloud：三维云的色。原先白天近乎纯白，是整幅画面最亮的大块，比主角还抢眼；压到天和岛之间，
     和画里的云海是一个调子。夜里的云是拍板调亮过的，不动。 */
var PRESETS={
  day:{skyT:SKY_REFLECTION.day[0],skyM:SKY_REFLECTION.day[1],skyB:SKY_REFLECTION.day[2],sunC:0xfff2d8,
    sunD:[.72,.62,.3],sunI:1.7,ambC:0x8fa3c8,ambI:.56,
    hemS:0x7d95cf,hemG:0x3d5a3a,hemI:.62,fillC:0xffe8cf,fillI:.35,
    fogC:0xb4bdc1,fogD:.00022,exp:1.08,
    mote:.5,fly:0,cloud:0xeae8e2,wDay:1,wDusk:0,wNight:0},
  dusk:{skyT:SKY_REFLECTION.dusk[0],skyM:SKY_REFLECTION.dusk[1],skyB:SKY_REFLECTION.dusk[2],sunC:0xff9a5a,
    sunD:[.82,.2,-.4],sunI:1.35,ambC:0x9a7d9a,ambI:.42,
    hemS:0xa06a7a,hemG:0x3a2f38,hemI:.68,fillC:0xffb27a,fillI:.5,
    fogC:0xb59a9e,fogD:.00022,exp:1.12,
    mote:.6,fly:.3,cloud:0xe9d0c0,wDay:0,wDusk:1,wNight:0},
  night:{skyT:SKY_REFLECTION.night[0],skyM:SKY_REFLECTION.night[1],skyB:SKY_REFLECTION.night[2],sunC:0x9db8ff,
    sunD:[.28,.62,-.45],sunI:.38,ambC:0x6a7fb8,ambI:.26,
    hemS:0x4a5c96,hemG:0x1c2620,hemI:.3,fillC:0x8ca8e8,fillI:.15,
    fogC:0x3d4653,fogD:.00020,exp:1.0,
    mote:.06,fly:.8,cloud:0x626c78,wDay:0,wDusk:0,wNight:1}};   /* 夜里的云：按预设正确转换后嫌太暗，拍板调亮一档（原 0x232c4e） */
var COLOR_KEYS={skyT:1,skyM:1,skyB:1,sunC:1,ambC:1,hemS:1,hemG:1,
  fillC:1,fogC:1,cloud:1};
/* 水墨时的雾色 = 纸色，按三张画的权重混合（和画同时段交叉淡入） */
var inkK=0,_inkPaper=new THREE.Color(),_inkC=new THREE.Color();
var INK_P=['day','dusk','night'],INK_W=['wDay','wDusk','wNight'];
function resolvePreset(p){
  var o={},k,v;
  for(k in p){v=p[k];
    if(k==='sunD')o[k]=new THREE.Vector3(v[0],v[1],v[2]);
    else if(COLOR_KEYS[k])o[k]=C(v);
    else o[k]=v}
  return o}
var cur=resolvePreset(PRESETS.day);
var tgtP=resolvePreset(PRESETS.day);

/* 环境焦点：平行光阴影相机跟随当前聚焦的岛（世界岛 / 今日小岛）。
   radius 决定阴影视锥幅宽——大岛需要更宽，小岛收紧以保住阴影精度。 */
var focus=new THREE.Vector3(0,40,0);
export function setEnvFocus(x,y,z,radius){
  focus.set(x,y,z);
  if(radius){
    var e=Math.max(240,Math.min(1400,radius));
    var sc=dl.shadow.camera;
    if(Math.abs(sc.right-e)>.5){
      sc.left=-e;sc.right=e;sc.top=e;sc.bottom=-e;
      sc.updateProjectionMatrix()}
  }
}

function setPreset(name){
  if(PRESETS[name])tgtP=resolvePreset(PRESETS[name]);
  state.demoPreset=name}

var sunTarget=new THREE.Object3D();scene.add(sunTarget);dl.target=sunTarget;
dl.castShadow=true;
dl.shadow.mapSize.set(4096,4096);   /* 提升精度：草簇投影不再呈粗锯齿（效果优先） */
dl.shadow.camera.left=-620;dl.shadow.camera.right=620;
dl.shadow.camera.top=620;dl.shadow.camera.bottom=-620;
dl.shadow.camera.near=40;dl.shadow.camera.far=3200;
dl.shadow.bias=-.00016;dl.shadow.normalBias=.9;

export function applyEnv(dt){
  var k=1-Math.exp(-dt*2.4),key;
  for(key in tgtP){
    if(cur[key] instanceof THREE.Color)cur[key].lerp(tgtP[key],k);
    else if(cur[key] instanceof THREE.Vector3)cur[key].lerp(tgtP[key],k).normalize();
    else cur[key]=lerp(cur[key],tgtP[key],k)}
  var sd=cur.sunD;
  skyUni.cTop.value.copy(cur.skyT);skyUni.cMid.value.copy(cur.skyM);
  skyUni.cBot.value.copy(cur.skyB);skyUni.sunDir.value.copy(sd);
  skyUni.sunCol.value.copy(cur.sunC);
  dl.color.copy(cur.sunC);dl.intensity=cur.sunI;
  /* 灯沿同一个方向往后退（2026-12-03）：平行光的方向不变，退多远只影响投影相机——
     影框放大到罩住两座岛以后，必须保证整个影框都在投影相机的近裁剪面前，否则小岛落在相机背后、没有影子 */
  var half=dl.shadow.camera.right;
  var dist=Math.max(900,half+520);
  dl.position.copy(focus).addScaledVector(sd,dist);
  sunTarget.position.copy(focus);
  var farPlane=Math.max(3200,dist+half+400);
  if(Math.abs(dl.shadow.camera.far-farPlane)>.5){dl.shadow.camera.far=farPlane;dl.shadow.camera.updateProjectionMatrix()}
  amb.color.copy(cur.ambC);amb.intensity=cur.ambI;
  hemi.color.copy(cur.hemS);hemi.groundColor.copy(cur.hemG);hemi.intensity=cur.hemI;
  fillLight.color.copy(cur.fillC);fillLight.intensity=cur.fillI;
  pl.intensity=0;                                    /* demo 三灯体系：关掉旧蓝色点光 */
  scene.fog.color.copy(cur.fogC).convertSRGBToLinear();
  /* 2026-12-04（竖屏世界初始化「朦朦胧胧」）：竖屏下 camFit 把镜头退到 1.87 倍距离，FogExp2 按距离指数变浓——
     岛心雾从横屏的 ~24% 涨到 ~61%。按 camFit 反向补偿：横屏（camFit=1）一格不动 */
  scene.fog.density=cur.fogD*Math.min(1,1/camFit());
  /* 水墨时雾色换成纸色（2026-11-27）：雾是「空气」，该往背景的颜色里淡。油画的天色是蓝灰的，水墨的纸是米色的——
     换背景时不硬切，跟着同一条缓动过渡 */
  inkK+=((backdropStyle()==='ink'?1:0)-inkK)*k;
  if(inkK>0.001){
    _inkPaper.setRGB(0,0,0);
    for(var ip=0;ip<3;ip++)_inkPaper.add(_inkC.set(inkPaper(INK_P[ip])).multiplyScalar(cur[INK_W[ip]]));
    scene.fog.color.lerp(_inkPaper.convertSRGBToLinear(),inkK)}
  renderer.toneMappingExposure=cur.exp;
  motes.material.opacity=cur.mote;flies.material.opacity=cur.fly;
  /* 油画背景：三张画按缓动出来的权重混合；画没好之前先用中、底两个天色打底。二维云团按同一份权重染色 */
  setBackdropWeights(cur);
  setCloudWeights(cur);
  setBackdropGradient(cur.skyM,cur.skyB);
  /* 预设里的云色是 sRGB，云的材质色在建岛末尾转成了线性——原先直接把预设色拷进去，
     黄昏和夜里的云比预设亮了一截（2026-11-25）。转换后乘上每朵云自己的微差。 */
  _cloudLin.copy(cur.cloud).convertSRGBToLinear();
  clouds.forEach(function(c){
    c.material.color.copy(_cloudLin);
    if(c.userData.baseTint)c.material.color.multiply(c.userData.baseTint)});
  setFloatingIslandEnv(cur.ambC,cur.ambI)}

/* —— 环境步进（主循环调用）：预设缓动 + 云漂移 + 光尘浮游 + 自动昼夜对表 —— */
var envT=0,autoTick=0;
export function stepEnv(dt){
  envT+=dt;
  applyEnv(dt);
  stepBackdrop(dt);                              /* 油画背景：视差跟着镜头、画淡入、窗口变了重画 */
  stepClouds(dt);                                /* 二维云团：视差按远近放大、漂移、拉近时淡出 */
  autoTick+=dt;                                /* 自动昼夜：每 15s 对表，跨过时段边界即缓动切换 */
  if(autoTick>15){autoTick=0;
    var ap=autoPreset();
    if(ap!==state.demoPreset)setPreset(ap)}
  /* 云以各自的出发点为中心循环（±78，岛的本地单位 ≈ ±3200 世界单位，两头都在视野之外）：
     原先的循环边界 3200 用的是本地单位（≈ 13 万世界单位），云其实一直往一个方向漂走不回来。
     漂速 ×3（约 10–20 个世界单位 / 秒），外加一点极慢的呼吸。（2026-11-25） */
  var CLOUD_SPAN=78, CLOUD_SIZE=.88, CLOUD_DROP=1.5;
  /* 云收一档、压低一点（2026-11-27）：原先的云又大又白，铺满画面下三分之二，把画里的云海整个挡住了，中景没有透气的空隙。
     只改 env 这边的尺寸和高度，建造器的位置一格不动（demo 页不受影响） */
  clouds.forEach(function(c){
    c.position.x+=c.userData.vx*dt*3;
    c.position.x=driftWrap(c.position.x,c.userData.baseX,CLOUD_SPAN);
    c.position.y=c.userData.y0-CLOUD_DROP+Math.sin(envT*.1+c.userData.ph)*(c.userData.bob||8);
    var size=(c.userData.size||c.scale.x)*CLOUD_SIZE,b=1+0.025*Math.sin(envT*0.07+c.userData.ph);
    c.scale.set(size*b,size*0.55/b,b)});
  floatPts(motes,dt,.5);floatPts(flies,dt,1.4)}
function floatPts(m,dt,sp){
  var p=m.geometry.attributes.position,b=m.userData.base,n=p.count,i;
  for(i=0;i<n;i++){
    p.array[i*3]=b[i*3]+Math.sin(envT*sp*.6+i*1.7)*11;
    p.array[i*3+1]=b[i*3+1]+Math.sin(envT*sp+i*.83)*8;
    p.array[i*3+2]=b[i*3+2]+Math.cos(envT*sp*.5+i*1.13)*11}
  p.needsUpdate=true}

/* 启动即按真实时间定时段 */
setPreset(autoPreset());
