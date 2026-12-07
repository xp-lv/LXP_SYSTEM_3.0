import THREE from './three.js';
import {scene,renderer,camera} from './scene.js';
import {state,data,pickMeshes} from './state.js';
function require_state(){return{state:state}}
import {byTitle} from './data.js';
import {sph,sphGoal,tgtGoal} from './camera.js';
import {getDomains,getTrees,getWorldIsland,getActiveIsland,getActiveTree} from './world.js';
import {addSubtask,addTopBranch,updateTask,removeNode,assignPeriod,unassignPeriod} from './mutations.js';



import {setHoverLock} from './selection.js';
import {enterPlanet,exitPlanet} from './planet.js';
import {backdropDebug} from './demo/backdrop.js';
import {cloudsDebug} from './demo/clouds.js';

/* ================= 调试探针（E2）——只读检查口，回归基础设施 ================= */
window.__demo={
  errs:function(){return(window.__errs||[]).slice(0,8)},
  hover:function(t){
    const st=require_state();
    if(t===null){setHoverLock(null);return{ok:true}}
    const n=byTitle(t);if(!n)return{ok:false};
    setHoverLock(n);return{ok:true,title:n.title}},
  cardText:function(){const c=document.getElementById('hoverCard');
    return c?c.textContent.slice(0,120):'missing'},
  world:function(){
    const t=getActiveTree();
    return{view:state.view,mode:state.mode,preset:state.demoPreset,
      root:t?t.title:null,
      domains:getDomains().map(d=>({name:d.name,trees:getTrees().filter(x=>x.domainId===d.id).length})),
      trees:getTrees().length,
      island:{slots:getWorldIsland().treeSlots.length,
        occupied:getWorldIsland().treeSlots.filter(s=>s.treeId!=null).length,
        hasGroup:!!getWorldIsland().group},
      backdrop:backdropDebug(),         /* 油画背景：后台线程在不在跑、三张画好没好 */
      clouds:cloudsDebug(),             /* 二维云团：几团画好了 */
      picks:pickMeshes.length}
  },
  step:function(k){for(let i=0;i<(k||30);i++)window.__render()},
  render:function(){window.__render()},
  pose:function(){return{r:Math.round(sph.r),t:+sph.t.toFixed(3),p:+sph.p.toFixed(3),gr:Math.round(sphGoal.r),gp:+sphGoal.p.toFixed(3),tx:+tgtGoal.x.toFixed(0),ty:+tgtGoal.y.toFixed(0),tz:+tgtGoal.z.toFixed(0)}},
  cam:function(r,t,p,x,y,z){
    sphGoal.r=r;sphGoal.t=t;sphGoal.p=p;tgtGoal.set(x||0,y||150,z||0);
    sph.r=r+80;sph.t=t+.3;sph.p=p+.2;return{ok:true}},
  flyIsland:function(){import('./world.js').then(w=>w.flyToActive&&w.flyToActive());return true},
  roots:function(){return import('./demo/floatingIsland.js').then(m=>m.rootNetStats&&m.rootNetStats())},   /* 岛底老根的统计（回归脚本用） */
  tubes:function(){return import('./demo/floatingIsland.js').then(m=>({roots:m.rootTubes(),vines:m.vineTubes(),mini:m.miniTubes()}))},   /* 根、根须、藤的轴线（审计穿模用） */
  rootAxis:function(){return import('./demo/floatingIsland.js').then(m=>m.rootAxisDebug&&m.rootAxisDebug())},   /* 每节根离壁面多远、脚印里石头多高（审计穿模用） */
  cliffProbe:function(th,t){return import('./demo/floatingIsland.js').then(m=>m.cliffProbe&&m.cliffProbe(th,t))},   /* 壁面上一点的真壁面 / 光滑面（审计穿模用） */
  plant:function(title){
    return import('./world.js').then(w=>w.plantTree(w.getActiveIsland(),title))},
  assign:function(title,level,key){const n=byTitle(title);if(!n)return{ok:false};
    var lv={week:'w',month:'m',day:'d'}[level]||level;
    assignPeriod(n,lv,key);return{ok:true,title:n.title,level:lv,key:key}},
  unassign:function(title,level){const n=byTitle(title);if(!n)return{ok:false};
    unassignPeriod(n,level);return{ok:true}},
  updateTask:function(t,patch){const n=byTitle(t);if(!n||!n.leaf)return{ok:false};
    updateTask(n,patch||{});return{ok:true,title:n.title,progress:n.progress}},
  addSubtask:function(parentTitle,f){const p=byTitle(parentTitle);if(!p)return{ok:false};
    const nd=addSubtask(p,f||{});return{ok:true,id:nd.id,title:nd.title}},
  addTopBranch:function(f){const nd=addTopBranch(f||{});return{ok:true,id:nd.id,title:nd.title}},
  removeNode:function(t){const n=byTitle(t);if(!n||!n.parent)return{ok:false};
    removeNode(n);return{ok:true}},
  planet:function(t){
    if(t==null&&state.mode==='planet'){exitPlanet();return{ok:true,exited:true}}
    const n=byTitle(t);if(!n)return{ok:false};
    if(state.mode==='planet'){exitPlanet();return{ok:true,exited:true}}
    if(n.leaf)return{ok:false,why:'leaf'};
    enterPlanet(n);return{ok:true,root:n.title}},
  scan:function(){
    const bad=[];
    (function walk(o,path){
      for(const c of o.children){
        if(!c||!c.isObject3D){bad.push(path);continue}
        walk(c,path+'>'+(c.type||'?'))}
    })(scene,'scene');
    return{bad:bad.slice(0,5),total:bad.length}}
};
window.__render=function(){import('./loop.js').then(l=>l.frame&&l.frame())};
/* 重建世界岛（调造景的时候用）：抛了错就把错误原样交回来——世界页启动时建岛的错会被吞掉，
 * 页面上只看得见一座空岛（__errs 里什么都没有），没法查 */
window.__demo.rebuildIsland=function(){
  return Promise.all([import('./world.js'),import('./island.js')]).then(function(m){
    try{m[1].buildIslandMesh(m[0].getWorldIsland());return{ok:true}}
    catch(e){return{ok:false,error:String(e&&e.stack||e)}}
  });
};
/* 三维画面本身的截图（只有 WebGL 画布，不含界面）：canvasShot 是正常的一帧；
 * layers(part) 把同一帧拆成几层——试调色 / 后处理的时候拿它把岛单独抠出来。画完立刻恢复原状，不留痕迹。
 *   full    正常的一帧
 *   bg      只有画和岛后面的云（岛、岛前面的云都藏起来）
 *   island0 / island1  只有岛（画和云都藏起来），底分别是黑和白：两张相减，就是每个像素上岛盖住了几成——
 *                      瀑布、水面这些半透明的地方也抠得准，光看剪影会把整块面都算进去
 *   front0 / front1    只有岛前面的云（贴着画面下缘的那几团），底分别是黑和白 */
window.__demo.canvasShot=function(){window.__render();return renderer.domElement.toDataURL('image/png')};
window.__demo.layers=function(part){
  const restore=[],all=[],bgCol=scene.background,shadows=renderer.shadowMap.autoUpdate;
  const isPaint=o=>o.name==='lxpBackdrop'||o.name==='lxpCloud2d',isFront=o=>o.name==='lxpCloud2d'&&!o.material.depthTest;
  const show=function(list,v){for(const o of list)if(o.visible!==v){restore.push(function(){o.visible=!v});o.visible=v}};
  try{
    scene.traverse(o=>{if(o.isMesh||o.isPoints||o.isSprite||o.isLine||o.isLineSegments||o.isLineLoop)all.push(o)});
    const paint=all.filter(isPaint),front=paint.filter(isFront),back=paint.filter(o=>!isFront(o)),isle=all.filter(o=>!isPaint(o));
    renderer.shadowMap.autoUpdate=false;
    if(part==='full')renderer.render(scene,camera);
    else if(part==='bg'){show(isle,false);show(front,false);renderer.render(scene,camera)}
    else if(part.indexOf('front')===0){scene.background=new THREE.Color(/1$/.test(part)?0xffffff:0);restore.push(function(){scene.background=bgCol});show(isle,false);show(back,false);renderer.render(scene,camera)}
    else{
      scene.background=new THREE.Color(/1$/.test(part)?0xffffff:0);restore.push(function(){scene.background=bgCol});
      show(isle,true);show(paint,false);
      renderer.render(scene,camera);
    }
    return renderer.domElement.toDataURL('image/png');
  }catch(e){
    return {error:String(e&&e.stack||e)};
  }finally{
    renderer.shadowMap.autoUpdate=shadows;
    restore.forEach(function(fn){fn()});
    renderer.render(scene,camera);
  }
};
/* 逐帧耗时：先预热一帧，然后连续渲染 n 帧，逐帧测"CPU 提交 + GPU 画完"的真实耗时（毫秒）。
   每帧渲染后立刻 readPixels 一个点，强制 GPU 把这一帧做完再停表。
   用它来判断"某一项每帧工作到底贵不贵"，而不是凭代码猜——loop.js 里关于阴影贴图的那段说明
   就是这么得出的。注意 three.js r128 在阴影通道之后才重置 info：阴影通道的绘制量不计入
   calls / triangles，这一项只能从耗时上看。 */
window.__demo.frameTimes=function(n){
  return import('./loop.js').then(function(l){
    const cv=renderer.domElement,gl=cv.getContext('webgl2')||cv.getContext('webgl');
    const px=new Uint8Array(4),ms=[];
    l.frame();                                                    // 预热：shader 编译等一次性开销不混进测量
    gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);
    for(let i=0;i<(n||8);i++){
      const t0=performance.now();
      l.frame();
      gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,px);
      ms.push(+(performance.now()-t0).toFixed(2));
    }
    return{ms:ms,calls:renderer.info.render.calls,triangles:renderer.info.render.triangles,
      shadowEnabled:renderer.shadowMap.enabled,shadowAutoUpdate:renderer.shadowMap.autoUpdate};
  });
};
/* 通用探针（回归脚本用）：读取 / 调用任意同源模块的导出。
   页面启用了内容安全策略，回归脚本不能再往页面里注入代码，所以经由这里访问应用自己的
   模块实例。只接受 /app/src/ 下的路径；返回值按值序列化（对象是快照，不是引用）。 */
window.__demo.get=function(mod,name){
  if(String(mod).indexOf('/app/src/')!==0)return Promise.reject(new Error('__demo.get: 只接受 /app/src/ 下的模块'));
  return import(mod).then(function(m){return m[name]})};
window.__demo.call=function(mod,name){
  if(String(mod).indexOf('/app/src/')!==0)return Promise.reject(new Error('__demo.call: 只接受 /app/src/ 下的模块'));
  var a=[].slice.call(arguments,2);
  return import(mod).then(function(m){return m[name].apply(null,a)})};
/* 备份回路探针（W12/H2） */
window.__demo.backup=function(){
  return Promise.all([import('./persistence.js'),import('./world.js')])
    .then(function(m){return m[0].exportJSON(m[1].exportDoc())})};
window.__demo.restoreTest=function(json){
  return Promise.all([import('./persistence.js'),import('./world.js')])
    .then(function(m){var d=m[0].importJSON(json);if(!d)return{ok:false,why:'reject'};
      m[1].importDoc(d);return{ok:true,domains:d.domains.length,trees:d.trees.length}})};
