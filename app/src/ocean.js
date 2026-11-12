/* ================= 鲨鱼鱼塘（ocean.js） =================
   P1 宏观规划背景海面：vendored ascii-sharks（MIT · github.com/stackedlol/ascii-sharks；
   副本补丁：海雾灰蓝单色调色板 + 指针输入收窄）以 World+Renderer 手动驱动。
   画布 #plannerOcean 由 CHROME 注册表管理显隐（仅 plan 视图），
   IntersectionObserver 不可见即暂停；rAF 饿死的宿主表面降级为
   定时器驱动 + 视频帧泵强制持续出帧。
   装饰件永不影响应用本体：加载失败仅告警。 */

var sea=null;

export function initOcean(){
  if(sea)return;
  var cv=document.getElementById('plannerOcean');
  if(!cv)return;
  import('../vendor/ascii-sharks.esm.js')
    .then(function(m){sea=buildSea(m,cv);})
    .catch(function(err){
      console.warn('[ocean] ascii-sharks 不可用：',(err&&err.message)||err);
    });
}

function buildSea(m,cv){
  var renderer=new m.AsciiRenderer(cv);
  renderer.setFontFamily(getComputedStyle(cv).fontFamily);
  /* 混合鱼种：锤头鲨压场 + 经典大白三层深度。
     第二参省略＝引擎默认鱼群密度（面积换算，约 260 条、按鱼种成群）：
     鲨鱼有猎物可追，捕猎行为打断巡游绕圈，路径更自然。
     __sharkShimmer=false：关掉鲨鱼皮上的随机闪光字符。 */
  window.__sharkShimmer=false;
  /* 两片池塘（船域 + 码头域，各一屏）共用同一群鲨鱼：数量翻倍 */
  var world=new m.World([
    {kind:'hammerhead',size:1},
    {kind:'hammerhead',size:.85},
    {kind:'classic',size:.8},
    {kind:'classic',size:.55},
    {kind:'classic',size:.6},
    {kind:'classic',size:.7},
    {kind:'classic',size:.5},
    {kind:'classic',size:.65}
  ]);
  try{window.__oceanWorld=world}catch(e){}   /* 调试句柄：只读引用 */

  var running=false,raf=0,acc=0,last=performance.now(),frames=0,rafProbe=0;
  var timer=null,pump=null;

  function resize(){
    var r=cv.getBoundingClientRect();
    if(r.width<1||r.height<1)return;
    var dpr=Math.min(window.devicePixelRatio||1,2);
    renderer.resize(r.width,r.height,dpr);
    world.resize(r.width,r.height,renderer.cellWidth,renderer.cellHeight);
  }
  window.addEventListener('resize',resize);
  /* 指针位置全局收集：海面视口内鲨鱼会轻轻避让（passive，不干扰 UI） */
  window.addEventListener('pointermove',function(e){
    var r=cv.getBoundingClientRect();
    world.pointer.x=e.clientX-r.left;world.pointer.y=e.clientY-r.top;
    world.pointer.active=e.clientX>=r.left&&e.clientX<=r.right&&e.clientY>=r.top&&e.clientY<=r.bottom;
  },{passive:true});
  document.documentElement.addEventListener('pointerleave',function(){world.pointer.active=false;});
  /* 涟漪交互已按需求撤除（纯净鱼塘不要波纹）；world.splash 接口保留，需要时再加回。 */

  /* 可见带渲染（严格无损）：画布是两屏池塘，静止时只有一屏可见——
     只渲染可见行带（±48px 余量）；镜头平移期间（router.moveOceanCamera 盖章
     __oceanAnim）渲染全量，保证平移中露出的行永远是最新的。屏外像素不可见，
     跳过它们不改变屏幕上的任何像素。 */
  function updateBand(){
    var anim=cv.__oceanAnim;
    var animating=anim&&performance.now()-anim.t0<anim.dur+60;
    if(animating){renderer.setBand(0,0);return;}          /* 0,0 = 全量 */
    var camY=parseFloat(cv.__oceanTy)||0;
    var top=54+camY;                                       /* 画布 y=0 在视口 y=54+camY */
    renderer.setBand(-top-48,window.innerHeight-top+48);
  }

  function frame(now){
    if(!running)return;
    var dt=Math.min(0.1,(now-last)/1000);last=now;acc+=dt;
    var n=0;while(acc>=1/60&&n<4){world.step(1/60);acc-=1/60;n++;}
    if(n===4)acc=0;
    updateBand();
    renderer.render(world,dt);
    frames++;rafProbe++;
    raf=requestAnimationFrame(frame);
  }
  function startLoop(){
    if(running)return;
    running=true;last=performance.now();
    raf=requestAnimationFrame(frame);
  }
  function stopLoop(){running=false;cancelAnimationFrame(raf);}

  /* 不可见即暂停：CHROME 隐藏画布 / 视口外都算。
     转可见时先补一次尺寸探测——初始化时画布往往还是 display:none（尺寸 0）。 */
  new IntersectionObserver(function(es){
    if(es[0].isIntersecting){resize();startLoop();}else stopLoop();
  }).observe(cv);

  /* 饿死兜底（按需渲染宿主表面）：视频帧泵强制持续出帧 + 定时器驱动。
     真浏览器里 rAF 正常，此分支永不触发。 */
  (function probe(){rafProbe++;requestAnimationFrame(function(){probe();});})();
  setTimeout(function(){
    if(rafProbe>=5)return;
    try{
      pump=document.createElement('video');
      pump.muted=true;pump.autoplay=true;pump.playsInline=true;
      pump.setAttribute('aria-hidden','true');
      pump.style.cssText='position:fixed;left:-9999px;top:-9999px;width:2px;height:2px';
      pump.srcObject=cv.captureStream(30);
      document.body.appendChild(pump);
      var p=pump.play();if(p&&p.catch)p.catch(function(){});
    }catch(e){}
    running=true;
    timer=setInterval(function(){
      var now=performance.now(),dt=Math.min(0.1,(now-last)/1000);last=now;acc+=dt;
      var n=0;while(acc>=1/60&&n<4){world.step(1/60);acc-=1/60;n++;}
      if(n===4)acc=0;
      renderer.render(world,dt);frames++;rafProbe++;
    },33);
  },1500);

  return {
    destroy:function(){
      stopLoop();
      if(timer)clearInterval(timer);
      if(pump)pump.remove();
      window.removeEventListener('resize',resize);
    }
  };
}
