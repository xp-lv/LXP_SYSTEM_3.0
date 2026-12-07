/* 转场时间线（P1 抽中心）：池塘两域镜头与页面编排的统一时长/缓动。
   router.js（页面编排）与 ascii-sea.js（船/码头动画）共用同一组数值，
   避免散落的魔法数字导致两边节奏漂移。 */
export var SEA_T={
  cam:2000,          /* 镜头在船域↔码头域之间的平移时长 */
  weekSwitch:1250,   /* 周度→其它：切页等待（树渐暗 1.2s 完成后） */
  monthToPlan:2050,  /* 月度→宏观：等大货轮返航入场与宏观树同步 */
  treeFade:1200,     /* 任务树渐暗（与大货轮退场时的树一致） */
  monthTree:2000,    /* 月度树入场（与小货船第一艘→最后一艘同步） */
  weekTreeFallback:700, /* 镜头已就位时周度树的短渐显 */
  bulkEnter:2000,    /* 大货轮进场（与出场对称） */
  shipsReady:1500,
  shipRight:2600,   /* 周度→月度：单船右上弧线入场时长 */   /* 小船预渲染失败时任务树入场的兜底等待 */
  planEnterY:846,    /* 宏观树入场位移（大货轮行程） */
  planEnterD:1930,   /* 宏观树入场时长 */
  monthEnterY:220, monthEnterD:800,
  weekEnterY:260, weekEnterD:700,
  veilIn:1100, veilOut:1000,  /* 云幕：盖住 / 散开 */
  rise:1300                 /* 回到世界：镜头缓缓漂回原机位 */
};
/* 两屏池塘镜头的缓动（cubic-bezier .42,0,.58,1 的求值器） */
export function cubicBezierEase(x1,y1,x2,y2){
  function A(a,b){return 1-3*b+3*a}
  function B(a,b){return 3*b-6*a}
  function C(a){return 3*a}
  function calc(t,a,b){return ((A(a,b)*t+B(a,b))*t+C(a))*t}
  return function(x){
    var t=x;
    for(var i=0;i<8;i++){
      var dx=calc(t,x1,x2)-x;
      var d=(3*A(x1,x2)*t+2*B(x1,x2))*t+C(x1);
      if(Math.abs(dx)<1e-5)break;
      t-=dx/(d||1e-6);
    }
    return calc(t,y1,y2);
  };
}

/* 下一绘制帧之后执行（双 rAF 对齐帧边界）。rAF 被挂起的环境里（后台标签页）用定时兜底：
   先到先得，只执行一次。 */
export function afterPaint(fn){
  var done=false;
  var go=function(){if(done)return;done=true;fn()};
  try{
    requestAnimationFrame(function(){requestAnimationFrame(go)});
  }catch(e){}
  setTimeout(go,140);
}

/* 系统开了"减少动态效果"：转场按瞬时处理（不起雾、不推镜头、不飞卡片） */
export function reduceMotion(){
  try{return !!(window.matchMedia&&window.matchMedia('(prefers-reduced-motion: reduce)').matches)}
  catch(e){return false}
}
