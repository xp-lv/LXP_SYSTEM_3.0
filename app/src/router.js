import {state} from './state.js';
import {renderer,camera} from './scene.js';
import {sph,sphGoal,startCamEase} from './camera.js';
import {store} from './store.js';
import {renderIfDirty} from './mutations.js';
import {updateDeco,startMonthExit,startBackExit,startWeekExit,startMonthEntryPreview,startBulkEnter,bulkEntryMotion,bulkExitMotion,shipAppearDelay,takeMonthPreviewUsed} from './ascii-sea.js';
import {SEA_T,cubicBezierEase,afterPaint,reduceMotion} from './transitions.js';
import {veilIn,veilOut,veilHeld} from './veil.js';
import {setPendingLocate,clearPendingLocate,takeLocated} from './locate.js';
import {nodeInWorld} from './world-api.js';
import {flyFruitToCard} from './transition.js';
import {PALETTE} from './config.js';
import {escHtml} from './utils.js';

/* ================= 应用视图路由（router.js） =================
   'world'  3D 浮空岛世界
   'plan'   宏观规划（planner.js）
   'month'  月度全任务（monthpage.js）
   'week'   微观规划（weekview.js）
   'today'  当天执行（3D 树状态 + today.js）

   页面在装配时通过 registerView 注册自己的渲染器；路由不反向 import 页面，
   从而打破 views ↔ pages 的循环依赖。 */

const VIEWS={};
const VIEW_EL={plan:'viewPlan',month:'viewMonth',week:'viewWeek',today:'viewToday'};
export function registerView(name,api){VIEWS[name]=api||{}}

/* —— data 事件 → 激活视图自动重渲染 ——
   显式渲染（页面在变更后主动调 renderXxx）会刷新 lastRenderAt；
   订阅渲染只兜底"忘记显式渲染"的路径，50ms 内去重避免双渲染。 */
let lastRenderAt=0;
export function markRendered(){lastRenderAt=Date.now()}
store.on('data',function(){
  const at=Date.now();
  if(at-lastRenderAt<50)return;
  requestAnimationFrame(function(){
    if(Date.now()-lastRenderAt<66)return;
    renderCurrent(state.view);
  });
});
function renderCurrent(v){
  const api=VIEWS[v],elId=VIEW_EL[v];
  if(!api||!elId)return;
  safeRender(v,document.getElementById(elId),v==='today'?api.enter:api.render);
}

/* 机制 E：chrome 注册表——元素→可见视图的唯一权威；任何模块不得再写这些元素的 display */
const CHROME={
  crumb:['world'],minimap:['world'],helpPop:['world'],hintBtn:['world'],
  treeSel:['world'],treeSelBtn:['world'],outlineD:['world'],obToggle:['world'],
  worldContextBar:['world'],worldCamDock:['world'],
  worldSearchToggle:['world'],worldSearchPop:['world'],
  stats:['world'],                     /* 世界页才显示活动树指标 */
  bgToggle:['world'],                  /* 背景风格开关（油画 / 水墨）只在世界页显示 */
  archiveBtns:['world'],               /* 树顶归档按钮只在世界视图显示 */
  plannerOcean:['plan','month','week'],/* 鲨鱼鱼塘画布：三页共享 */
  decoSea:['plan','month','week'],     /* ASCII 海饰：货船/码头 */
  backBoat:['month','week'],           /* 竞速艇返回按钮 */
  hoverCard:['world','today'],         /* 8.1 悬停果卡 */
  toolToggle:['world','plan','month','week','today'],dock:['world','plan','month','week','today'], /* 工具菜单全局常驻，撤销/备份各页可用 */
  hintBar:['world'],                   /* 底部提示条（世界页） */
  quotaToggle:['world','plan','month','week','today'],
  quotaPanel:['world','plan','month','week','today']
};
export function applyChrome(view){
  document.body.dataset.view=view;
  for(const id in CHROME){
    const el=document.getElementById(id);
    if(!el)continue;
    let show=CHROME[id].indexOf(view)>=0;
    if(id==='minimap'&&state.mode==='planet')show=false;   /* 星球模式隐藏小地图 */
    if(!show){
      if(id==='dock'||id==='helpPop'||id==='treeSel'||id==='worldSearchPop')el.classList.remove('show');
      if(id==='toolToggle'||id==='obToggle')el.classList.remove('on');
      if(id==='toolToggle'||id==='obToggle'||id==='worldSearchToggle')el.setAttribute('aria-expanded','false');
    }
    el.style.display=show?'':'none';
  }
}

/* 渲染错误边界：单视图异常不带走整个应用 */
export function safeRender(name,container,fn){
  if(typeof fn!=='function')return;
  try{
    fn();
  }catch(err){
    console.error('[view:'+name+']',err);
    if(container)container.innerHTML=
      '<div style="margin:60px auto;max-width:420px;padding:20px 24px;'+
      'border:1px solid rgba(229,105,111,.35);border-radius:12px;'+
      'background:rgba(229,105,111,.06);color:#EC8A8F;font-size:13px;line-height:1.8">'+
      '<b style="font-size:14px;color:#F0A9AC">「'+name+'」视图渲染失败</b><br>'+
      '<span style="color:#9BA3B8;font-size:11px">'+escHtml(String(err&&err.message||err))+
      '</span><br><span style="color:#5E667C;font-size:10.5px">其他视图不受影响 · 详见控制台</span></div>';
  }
}

/* 页面切换淡入承接 */
function viewFadeIn(el){
  if(el&&el.animate){
    try{el.animate([{opacity:0},{opacity:1}],{duration:240,easing:'ease-out'})}catch(e){}
  }
}
/* 入场编排门控：给页内带 data-rise 的元素一次错峰浮现 */
function enterChoreo(el,holdMs){
  if(!el)return;
  el.classList.remove('entering');
  void el.offsetWidth;
  el.classList.add('entering');
  clearTimeout(el._enterTimer);
  el._enterTimer=setTimeout(function(){el.classList.remove('entering')},holdMs||1100);
}
/* 数字滚动（odometer 式） */
function countUp(el,to,suffix){
  if(!el)return;
  var t0=null,D=560;
  function step(now){
    if(t0==null)t0=now;
    var k=Math.min(1,(now-t0)/D);
    k=1-Math.pow(1-k,3);
    el.textContent=Math.round(to*k)+suffix;
    if(k<1)setTimeout(function(){step(Date.now())},16);
  }
  try{requestAnimationFrame(function(){requestAnimationFrame(function(){step(Date.now())})})}
  catch(e){el.textContent=to+suffix}
}

/* 同步合并后重绘当前视图（世界由 world.importDoc 内部重建） */
export function refreshCurrentView(){
  renderCurrent(state.view);
  markRendered();
}

/* 鱼塘三页（P1/P2/P3）：切换时海面保持不断，页面走「抬起→滑动→落下」编排 */
const OCEAN_ORDER={plan:0,month:1,week:2};
let seaExitPending=false;
/* 读当前镜头平移动画：页面在镜头中途出现时，按剩余部分继续跟随 */
function cameraAnimInfo(){
  try{
    var oc=document.getElementById('plannerOcean');
    if(!oc||!oc.getAnimations)return null;
    var as=oc.getAnimations();
    for(var i=0;i<as.length;i++){
      var a=as[i];
      if(!a.effect)continue;
      var tm=a.effect.getTiming();
      if(!(tm.duration>=1000))continue;
      var t=Number(a.currentTime)||0;
      if(t>=tm.duration-1)continue;
      var kf=a.effect.getKeyframes();
      if(!kf||kf.length<2)continue;
      var m0=(kf[0].transform||'').match(/-?[\d.]+/g);
      var m1=(kf[kf.length-1].transform||'').match(/-?[\d.]+/g);
      if(m0&&m1)return {from:parseFloat(m0[m0.length-1]),to:parseFloat(m1[m1.length-1]),dur:tm.duration,t:t};
    }
  }catch(e){}
  return null;
}
/* 周度任务树入场：锚定水域——自身不位移，只跟随镜头相对周度位（camY+514）。
   渐显时长跟镜头同步：镜头中途出现就只走剩余镜头，镜头停下的同一刻渐显完成。 */
function weekTreeEnter(nextEl){
  if(!nextEl||!nextEl.animate){viewFadeIn(nextEl);return;}
  var wkHome=-(window.innerHeight-54-220);
  try{
    var cam=cameraAnimInfo();
    if(cam){
      var remain=Math.max(1,cam.dur-cam.t);
      var ease=cubicBezierEase(.42,0,.58,1);
      var frames=[];
      for(var i=0;i<=12;i++){
        var t=cam.t+remain*i/12;
        var camY=cam.from+(cam.to-cam.from)*ease(Math.min(1,t/cam.dur));
        frames.push({transform:'translateY('+(camY-wkHome).toFixed(1)+'px)'});
      }
      nextEl.animate(frames,{duration:remain,easing:'linear'});
      nextEl.animate([{opacity:0},{opacity:1}],{duration:remain,easing:'ease-out'});
    }else{
      var wkFrom=0;
      try{wkFrom=parseFloat(document.getElementById('plannerOcean').__oceanTy)||0;}catch(e){}
      if(wkFrom!==wkHome){
        var wkEase=cubicBezierEase(.42,0,.58,1);
        var wkFrames=[];
        for(var wk=0;wk<=16;wk++){
          var wcam=wkFrom+(wkHome-wkFrom)*wkEase(wk/16);
          wkFrames.push({transform:'translateY('+(wcam-wkHome).toFixed(1)+'px)'});
        }
        nextEl.animate(wkFrames,{duration:SEA_T.monthTree,easing:'linear'});
        nextEl.animate([{opacity:0},{opacity:1}],{duration:SEA_T.monthTree,easing:'ease-out'});
      }else{
        nextEl.animate([{opacity:0},{opacity:1}],{duration:SEA_T.weekTreeFallback,easing:'ease-out'});
      }
    }
  }catch(e){viewFadeIn(nextEl);}
}
function moveOceanCamera(targetView,dur){
  try{
    var oc=document.getElementById('plannerOcean');
    if(oc&&oc.animate){
      var ty=targetView==='week'?-(window.innerHeight-54-220):0;
      var from=(oc.__oceanTy||0);
      if(ty!==from){
        try{oc.animate([{transform:'translateY('+from+'px)'},{transform:'translateY('+ty+'px)'}],
          {duration:dur||SEA_T.cam,easing:'cubic-bezier(.42,0,.58,1)',fill:'forwards'});}catch(e){}
        oc.__oceanTy=ty;
        /* 平移窗口：期间海洋渲染全量（可见带渲染的无损前提——露出的行必须是最新的） */
        oc.__oceanAnim={t0:performance.now(),dur:dur||SEA_T.cam};
      }
    }
  }catch(e){}
}

/* ================= 穿云（世界 ⇄ 海面三页；今日 ⇄ 海面三页）=================
   岛在云海之上，海面在云海之下。世界与规划三页互切时不再硬切：
   离开：云从屏幕下方涌上来盖住画面 → 盖满时换页 → 云继续往上飘、散开，底下的海面渐变浮现；
   回到：海面退场的同时云涌上来 → 盖满时切回 3D 画布 → 云散开露出岛。
   镜头不转向：离开时只是随着云盖上来轻轻往前、往下漂一点（注视点不动，视线始终朝着岛），
   回来时再从那个位置缓缓漂回原机位。云本身见 veil.js，这里只编排"什么时候换页"。
   今日 ⇄ 规划（2026-12-04）走同一套「盖满才换页、画出来再散」，但不带定位上下文、不推镜头；
   同日稍后扩到今日 ⇄ 月度 / 周度：从周 / 月回今日，沿用各自原有的退场编排，云在退场的同时涌上来。 */
var veilRun=null;
/* 离开世界时带着的东西：悬停锁定（或双击聚焦）的节点交给目标页去定位；
   叶子再记下它在屏幕上的位置与状态色，供"果实飞成卡片"（transition.flyFruitToCard）使用。 */
function leaveWorld(){
  var n=state.hoverLock||state.focus;
  /* 锁定之后文档可能被整体替换过（同步合并、备份导入）：节点对象换新、id 不变——按 id 取当前文档里的那个 */
  if(n&&n.id!=null)n=nodeInWorld(n.id)||n;
  if(!n||!n.parent)return null;                   /* 根节点 / 没有锁定 / 已经不在了：不带上下文 */
  setPendingLocate(n);
  var ctx={from:null,color:PALETTE[n.agg]||PALETTE.floating};
  /* 起飞点 = 这颗果（或枝头）在屏幕上的位置：果穗树建树时回写的 n.pos。
     此前取的是枝条网格的世界坐标——网格都摆在树基上，果子是从树根起飞的。 */
  if(n.leaf&&n.pos){
    var v=n.pos.clone().project(camera);
    if(v.z<1)ctx.from={x:(v.x*.5+.5)*innerWidth,y:(-v.y*.5+.5)*innerHeight};
  }
  return ctx;
}

export function showView(name){
  var prev=state.view;
  if(prev===name){
    /* 穿云还没走完又点了当前页：原地把云散掉，不换页 */
    if(veilRun){veilRun=null;clearPendingLocate();veilOut(SEA_T.veilOut)}
    return;
  }
  var fast=reduceMotion();
  if(prev==='world'&&OCEAN_ORDER.hasOwnProperty(name)&&!veilRun){
    veilRun={dir:'leave',to:name,ctx:leaveWorld()};
    if(!fast&&state.mode!=='planet'){
      /* 云盖上来的时候镜头轻轻往前、往下漂一点：只改距离和高度，注视点不动，所以不会转向 */
      sphGoal.r*=.93;sphGoal.p=Math.min(1.45,sphGoal.p+.04);
      startCamEase(SEA_T.veilIn);
    }
    veilIn(fast?0:SEA_T.veilIn,function(){
      var run=veilRun;
      if(!run||run.dir!=='leave'||state.view!=='world'){veilOut(SEA_T.veilOut);return}
      showView(run.to);
    });
    return;
  }
  if(name==='world'&&prev==='plan'&&!veilRun){
    veilRun={dir:'arrive'};
    veilIn(fast?0:SEA_T.veilIn,function(){
      var run=veilRun;
      if(!run||run.dir!=='arrive'||state.view!=='plan'){veilOut(SEA_T.veilOut);return}
      showView('world');
    });
    return;
  }
  /* 周度→月度/宏观：码头和任务树先向下退场，再切页 */
  if(prev==='week'&&name!=='week'&&!seaExitPending){
    seaExitPending=true;
    try{startWeekExit()}catch(e){}
    if(name==='month'){try{startMonthEntryPreview()}catch(e){}}
    moveOceanCamera(name);
    try{startBackExit()}catch(e){}
    try{
      var wv=document.getElementById('viewWeek');
      if(wv&&wv.animate){
        try{wv.getAnimations().forEach(function(a){try{a.cancel()}catch(e){}})}catch(e){}
        /* 周度任务树锚定水域：不自己位移，只跟随镜头平移 */
        var wkHome=-(window.innerHeight-54-220);
        var wkEase=cubicBezierEase(.42,0,.58,1);
        var wkFrames=[];
        for(var wk=0;wk<=16;wk++){
          var wcam=wkHome*(1-wkEase(wk/16));
          wkFrames.push({transform:'translateY('+(wcam-wkHome).toFixed(1)+'px)'});
        }
        wv.animate(wkFrames,{duration:SEA_T.cam,easing:'linear',fill:'forwards'});
        wv.animate([{opacity:1},{opacity:0}],{duration:SEA_T.treeFade,easing:'ease-out',fill:'forwards'});
        wv.classList.add('sea-carried');
      }
    }catch(e){}
    /* 退场的同时云涌上来（回世界、回今日都盖满才换页） */
    if(name==='world'||name==='today'){veilRun={dir:'arrive'};veilIn(fast?0:SEA_T.weekSwitch-40)}
    setTimeout(function(){showView(name);seaExitPending=false;},SEA_T.weekSwitch);
    return;
  }
  if(prev==='month'&&name!=='month'&&!seaExitPending){
    seaExitPending=true;
    try{startMonthExit()}catch(e){}
    if(name==='plan'){try{startBulkEnter()}catch(e){}}
    moveOceanCamera(name);
    try{startBackExit()}catch(e){}
    try{
      var mv=document.getElementById('viewMonth');
      if(mv&&mv.animate){
        try{mv.getAnimations().forEach(function(a){try{a.cancel()}catch(e){}})}catch(e){}
        /* 任务树退场分两条路线：
           · 返回宏观：与“大货轮退场时的宏观任务树”同一套退场——1.2s 内 Y 沿 p³ 上飞、透明度 ease-out；
           · 进入周度：锚定水域，只随镜头平移并原地渐隐。 */
        if(name==='plan'){
          var bex=bulkExitMotion();
          var bFrames=[];
          for(var bk=0;bk<=12;bk++){
            bFrames.push({transform:'translateY(-'+(bex.y*Math.pow(bk/12,3)).toFixed(1)+'px)'});
          }
          mv.animate(bFrames,{duration:bex.dur,easing:'linear',fill:'forwards'});
          mv.animate([{opacity:1},{opacity:0}],{duration:bex.dur,easing:'ease-out',fill:'forwards'});
        }else{
          var camTo=-(window.innerHeight-54-220);
          var camDur=SEA_T.cam;
          var camEase=cubicBezierEase(.42,0,.58,1);
          var exFrames=[];
          for(var ek=0;ek<=16;ek++){
            var camY=camTo*camEase(ek/16);
            exFrames.push({transform:'translateY('+camY.toFixed(1)+'px)'});
          }
          mv.animate(exFrames,{duration:camDur,easing:'linear',fill:'forwards'});
          mv.animate([{opacity:1},{opacity:0}],{duration:SEA_T.treeFade,easing:'ease-out',fill:'forwards'});
        }
        mv.classList.add('sea-carried');
      }
    }catch(e){}
    /* 月度→周度：1.25s 切页；月度→宏观等 2.05s，让大货轮返航入场与宏观树同步。 */
    if(name==='world'||name==='today'){veilRun={dir:'arrive'};veilIn(fast?0:SEA_T.monthToPlan-40)}
    setTimeout(function(){showView(name);seaExitPending=false;},name==='week'?SEA_T.weekSwitch:SEA_T.monthToPlan);
    return;
  }
  /* 今日 ⇄ 海面三页（规划 / 月度 / 周度）都穿云（2026-12-04，用户：今日到三个页面都要加穿云）。
     与世界⇄规划同一套编排：云盖满才换页（今日页在这时 leave / enter），页面画出来后云再散。
     今日页没有可带走的定位上下文（ctx:null），也不推镜头——它有自己的取景。
     月 / 周 → 今日走不到下面第二段：上面各自的退场块已经接手（seaExitPending 期间 veilRun 已置好）。
     这里原先是一段两页交叉淡入淡出，被穿云取代。 */
  if(prev==='today'&&OCEAN_ORDER.hasOwnProperty(name)&&!veilRun){
    veilRun={dir:'leave',to:name,ctx:null};
    veilIn(fast?0:SEA_T.veilIn,function(){
      var run=veilRun;
      if(!run||run.dir!=='leave'||state.view!=='today'){veilOut(SEA_T.veilOut);return}
      showView(run.to);
    });
    return;
  }
  if(name==='today'&&OCEAN_ORDER.hasOwnProperty(prev)&&!veilRun){
    veilRun={dir:'arrive'};
    veilIn(fast?0:SEA_T.veilIn,function(){
      var run=veilRun;
      if(!run||run.dir!=='arrive'||state.view!==prev){veilOut(SEA_T.veilOut);return}
      showView('today');
    });
    return;
  }
  if(prev==='today'&&VIEWS.today&&VIEWS.today.leave)VIEWS.today.leave();
  state.view=name;
  /* 真正换页：不是"世界 → 海面页"这一次的，残留的定位上下文一律作废 */
  if(!(prev==='world'&&OCEAN_ORDER.hasOwnProperty(name)))clearPendingLocate();
  var cv=renderer.domElement;
  var trioFrom=OCEAN_ORDER.hasOwnProperty(prev),trioTo=OCEAN_ORDER.hasOwnProperty(name);
  var prevEl=prev==='plan'?document.getElementById('viewPlan')
            :prev==='month'?document.getElementById('viewMonth')
            :prev==='week'?document.getElementById('viewWeek'):null;
  /* 三页互切时旧页暂留（抬起动画期间可见），其余页立即隐藏 */
  document.querySelectorAll('.page').forEach(function(p){
    if(!(trioFrom&&trioTo&&p===prevEl))p.style.display='none'});
  applyChrome(name);
  store.emit('view:shown',name);
  try{updateDeco(name)}catch(e){console.warn('[sea]',e.message)}
  markRendered();
  state.renderPaused=(name==='plan'||name==='month'||name==='week');
  if(name==='world'||name==='today')renderIfDirty();
  if(name==='world'){
    cv.style.display='block';
    if(veilRun&&veilRun.dir==='arrive'){
      veilRun=null;
      if(!fast&&state.mode!=='planet'){
        /* 镜头从略近、略低的位置缓缓漂回原机位（离开时漂出去的那个位置）：注视点不动，不转向 */
        sph.r=sphGoal.r/.93;sph.p=Math.max(.15,sphGoal.p-.04);
        startCamEase(SEA_T.rise);
      }
      afterPaint(function(){veilOut(SEA_T.veilOut)});
    }
  }else if(name==='plan'||name==='month'||name==='week'){
    cv.style.display='none';
    var nextEl=name==='plan'?document.getElementById('viewPlan')
             :name==='month'?document.getElementById('viewMonth')
             :document.getElementById('viewWeek');
    var renderFn=VIEWS[name]&&VIEWS[name].render;
    if(name==='month')nextEl.style.transform='';
    if(name==='month'&&prev==='plan')nextEl.style.opacity='0';
    nextEl.style.display='block';
    if(nextEl.getAnimations)nextEl.getAnimations().forEach(function(a){try{a.cancel()}catch(e){}});
    var monthEnterAfterRender=false;
    if(trioFrom&&trioTo){
      var carried=(prevEl&&prevEl.classList.contains('sea-carried'));
      if(carried){
        prevEl.style.display='none';
        prevEl.classList.remove('sea-carried');
        try{if(prevEl.getAnimations)prevEl.getAnimations().forEach(function(a){try{a.cancel()}catch(e){}})}catch(e){}
      }else if(prevEl&&prevEl.animate){
        var forward=OCEAN_ORDER[name]>OCEAN_ORDER[prev];
        var ex=0,ey=forward?-60:60;
        if(prev==='plan'&&name==='month'){ex=-46;ey=-52;}
        if(prev==='month'&&name==='plan'){ex=46;ey=52;}
        try{
          var lift=prevEl.animate(
            [{opacity:1,transform:'none'},{opacity:0,transform:'translate('+ex+'px,'+ey+'px)'}],
            {duration:(prev==='week'?420:240),easing:'ease-out',fill:'forwards'});
          lift.onfinish=function(){if(state.view!==prev)prevEl.style.display='none';};
        }catch(e){prevEl.style.display='none';}
      }else if(prevEl)prevEl.style.display='none';
      setTimeout(function(){if(state.view!==prev)prevEl.style.display='none';},1600);
      var enterY=name==='plan'?SEA_T.planEnterY:name==='month'?SEA_T.monthEnterY:SEA_T.weekEnterY;
      var enterD=name==='plan'?SEA_T.planEnterD:name==='month'?SEA_T.monthEnterD:SEA_T.weekEnterD;
      if(nextEl.animate){
        try{
          if(name==='plan'){
            var bm=bulkEntryMotion();
            var bDur=Math.max(1,bm.remain||1500);
            var bFrames=[];
            for(var bk=0;bk<=12;bk++){
              var bp2=bm.p0+(1-bm.p0)*(bk/12);
              bFrames.push({transform:'translateY('+(bm.y0*Math.pow(1-bp2,3)).toFixed(1)+'px)'});
            }
            nextEl.animate(bFrames,{duration:bDur,easing:'linear'});
            nextEl.animate([{opacity:0},{opacity:1}],{duration:bDur,easing:'ease-out'});
          }else if(name==='month'&&prev==='plan'){
            monthEnterAfterRender=true;
            nextEl.style.opacity='0';
          }else if(name==='week'){
            weekTreeEnter(nextEl);
          }else{
            nextEl.animate(
              [{opacity:0,transform:'translateY('+enterY+'px)'},
               {opacity:1,transform:'none'}],
              {duration:enterD,easing:'cubic-bezier(.33,1,.68,1)'});
          }
        }catch(e){viewFadeIn(nextEl);}
      }else viewFadeIn(nextEl);
    }else{
      if(prevEl){
        prevEl.style.display='none';
        prevEl.classList.remove('sea-carried');
        try{if(prevEl.getAnimations)prevEl.getAnimations().forEach(function(a){try{a.cancel()}catch(e){}})}catch(e){}
      }
      if(name==='plan'&&nextEl.animate){
        try{
          var bm2=bulkEntryMotion();
          var bDur2=Math.max(1,bm2.remain||1500);
          var bFrames2=[];
          for(var bk2=0;bk2<=12;bk2++){
            var bp3=bm2.p0+(1-bm2.p0)*(bk2/12);
            bFrames2.push({transform:'translateY('+(bm2.y0*Math.pow(1-bp3,3)).toFixed(1)+'px)'});
          }
          nextEl.animate(bFrames2,{duration:bDur2,easing:'linear'});
          nextEl.animate([{opacity:0},{opacity:1}],{duration:bDur2,easing:'ease-out'});
        }catch(e){viewFadeIn(nextEl);}
      }else if(name==='week'&&nextEl.animate){
        weekTreeEnter(nextEl);
      }else viewFadeIn(nextEl);
    }
    safeRender(name,nextEl,renderFn);
    if(monthEnterAfterRender){
      nextEl.style.opacity='0';
      var previewUsed=takeMonthPreviewUsed();
      var monthTreeStarted=false;
      var startMonthTree=function(){
        if(monthTreeStarted)return;
        monthTreeStarted=true;
        var mDelay=previewUsed?0:shipAppearDelay();
        setTimeout(function(){
          nextEl.style.opacity='';
          if(!nextEl.animate){viewFadeIn(nextEl);return;}
          try{
            nextEl.animate([{opacity:0},{opacity:1}],{duration:SEA_T.monthTree,easing:'ease-out'});
            var mFrames=[];
            for(var mk3=0;mk3<=12;mk3++){
              mFrames.push({transform:'translateY('+(enterY*Math.pow(1-mk3/12,3)).toFixed(1)+'px)'});
            }
            nextEl.animate(mFrames,{duration:SEA_T.monthTree,easing:'linear'});
          }catch(e){viewFadeIn(nextEl);}
        },mDelay);
      };
      if(previewUsed){
        startMonthTree();
      }else{
        const offShips=store.on('deco:monthShipsReady',function(){offShips();startMonthTree();});   /* 只听一次 */
        setTimeout(startMonthTree,SEA_T.shipsReady);
      }
    }
    var riseHold=1100;
    if(name==='month'){
      var stepMs=30;
      if(prev==='plan'){
        var nRise=nextEl.querySelectorAll('[data-rise]').length;
        if(nRise>1)stepMs=Math.max(30,Math.round(1620/(nRise-1)));
        riseHold=2100;
      }
      nextEl.style.setProperty('--rise-step',stepMs+'ms');
    }
    enterChoreo(nextEl,riseHold);
  }else if(name==='today'){
    cv.style.display='block';
    document.getElementById('viewToday').style.display='block';
    var todayApi=VIEWS.today;
    safeRender('today',document.getElementById('viewToday'),todayApi&&todayApi.enter);
    enterChoreo(document.getElementById('viewToday'));
    var rt=document.querySelector('#viewToday .ring-big .rt');
    if(rt)countUp(rt,parseInt(rt.textContent)||0,'%');
  }
  /* —— 穿云收尾：页面已就位，等它画出来再散云 —— */
  if(veilRun&&veilRun.dir==='leave'&&prev==='world'&&OCEAN_ORDER.hasOwnProperty(name)){
    var leave=veilRun;veilRun=null;
    afterPaint(function(){
      veilOut(SEA_T.veilOut);
      /* 果实飞成卡片要等云散开一半、页面露出来了再起飞（那时才看得见） */
      if(leave.ctx&&leave.ctx.from&&!fast)setTimeout(function(){flyFruitToCard(leave.ctx.from,takeLocated(),leave.ctx.color)},SEA_T.veilOut*.45);
    });
  }else if(name!=='world'&&(veilRun||veilHeld())){
    veilRun=null;                                /* 途中改去了别的页：云照常散 */
    afterPaint(function(){veilOut(SEA_T.veilOut)});
  }
  if(!(prev==='week'&&name==='month'))moveOceanCamera(name);
  document.querySelectorAll('[data-nav]').forEach(function(b){
    b.classList.toggle('on',b.dataset.nav===name)});
}
