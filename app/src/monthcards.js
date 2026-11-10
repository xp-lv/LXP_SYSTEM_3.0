/* ================= 月卡区组件（自 planner 拆出） =================
   渲染本月+往后6个月的月卡；只显顶层目标任务。
   共享态（selected/MONTHS/工具函数）经 planner.js 导入（运行期循环引用安全）。 */
import {data} from './state.js';
import {unassignFromMonthDeep} from './mutations.js';
import {escHtml} from './utils.js';
import * as q from './queries.js';
import {monthWeeks,weekLabel,today} from './calendar.js';
import {enterMonthPage} from './monthpage.js';
import {paintShipCanvas,sailBulkOut,bulkExitMotion,startMonthEntryPreview} from './ascii-sea.js';

/* 游轮摇晃：JS 逐帧写 transform（CSS 动画在 reduced-motion 下被压成 1ms → 抖动）。
   每艘相位错开，绕船尾（画布底边）轻摆。 */
var _rockTimer=null;
function startRock(){
  if(_rockTimer)return;
  _rockTimer=setInterval(function(){
    var cvs=document.querySelectorAll('#plMonthTrack .mc-ship');
    if(!cvs.length)return;
    var t=performance.now()/1000;
    for(var i=0;i<cvs.length;i++){
      var ang=Math.sin(t*0.9+i*1.35)*1.7;      /* ±1.7° */
      cvs[i].style.transform='rotate('+ang.toFixed(2)+'deg)';
    }
  },66);
}

/* ---------- ② 月度分配 ---------- */
export function renderMonths(MONTHS,sel0){
  /* 月度分配＝大货轮货舱里的 4 个「月份舱位」（2026-11-07）：
     旧月卡小船删除，功能（拖入=配月、点击=进 P2）平移到船上舱位。
     只作容器——不列任务内容。窗口＝当前月起顺延 4 个月。 */
  var list=MONTHS.slice(0,4);
  if(sel0&&sel0.mk&&!list.some(function(m){return m.key===sel0.mk}))
    list.unshift({key:sel0.mk,name:(+sel0.mk.slice(5))+'月'});
  list=list.slice(0,4);
  var h='';
  var curMk=today().m;
  list.forEach(function(mo,i){
    var isSel=!!(sel0&&sel0.mk===mo.key);
    var isNow=mo.key===curMk;
    var label=mo.name+(isNow?' · 今':'');
    h+='<div class="month-card mo-slot'+(isSel?' sel':'')+(isNow?' now':'')+'" data-mk="'+mo.key+'"'+
      ' title="拖分支到舱位=配月 · 点击进月度视图">'+
      '<span class="mo-label">'+escHtml(label)+'</span></div>';
  });
  var track=document.getElementById('plMonthTrack');
  track.innerHTML=h;
  track.querySelectorAll('.month-card').forEach(function(mc){
    mc.addEventListener('dragover',function(e){e.preventDefault()});
    mc.addEventListener('click',function(e){
      var mk=mc.dataset.mk;
      /* 点月度＝船直接开出去，动画结束后进月度页 */
      var pv=document.getElementById('viewPlan');
      if(pv){
        /* 清掉上一次转场遗留的 fill:forwards 动画（否则 transform 被钉在 none，带走位移不生效） */
        try{if(pv.getAnimations)pv.getAnimations().forEach(function(an){try{an.cancel()}catch(e){}})}catch(e){}
        /* 宿主 reduced-motion 会把 CSS transition 压成 1ms，这里用 Web Animations 保证位移可见 */
        try{
          var bex=bulkExitMotion();
          var bxf=[];
          for(var bk=0;bk<=12;bk++){
            var bp=bk/12;
            var bmir=Math.pow(bp,3);   /* Y：入场 (1-p)^3 的时间镜像 */
            bxf.push({transform:'translateY(-'+(bex.y*bmir).toFixed(1)+'px)'});
          }
          pv.animate(bxf,{duration:bex.dur,easing:'linear',fill:'forwards'});   /* Y 与货轮同速（时间镜像） */
          /* 透明度用与入场相同的 ease-out + 时长：渐亮/渐暗的可见过渡时间一致 */
          pv.animate([{opacity:1},{opacity:0}],{duration:bex.dur,easing:'ease-out',fill:'forwards'});
        }catch(e){}
        pv.classList.add('sea-carried');   /* 顶层任务树整体被大货轮带走 */
      }
      /* 等大货轮船头开到画面边缘（约 1s）时，小船再从底部出现 */
      setTimeout(function(){ startMonthEntryPreview(mk, false); }, 1000);
      sailBulkOut(function(){ enterMonthPage(mk); });   /* 小货船等月度页出现后再开始 2s 入场 */
    });
  });
}
