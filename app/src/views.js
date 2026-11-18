import {state,data} from './state.js';
import {allTreeRoots} from './world-api.js';
import {renderPlan} from './planner.js';
import {renderMonthPage} from './monthpage.js';
import {renderWeek} from './weekview.js';
import {enterToday,leaveToday} from './today.js';
import {setDay,todayMounted} from './period.js';
import {undo,redo} from './mutations.js';
import {govPapersDialog} from './gov-ui.js';
import {registerView,showView,safeRender,markRendered,refreshCurrentView} from './router.js';

/* ================= 应用视图装配（views.js） =================
   页面在这里注册到 router；router 不反向 import 页面——打破 views ↔ pages 循环。
   'world' 3D 浮空岛世界 / 'plan' 宏观 / 'month' 月度 / 'week' 周度 / 'today' 当天执行 */
/* 附件库（ZCODE 写入）变化后，当前页重绘角标 */
window.addEventListener('lxp-attachments-updated',function(){try{refreshCurrentView()}catch(e){}});

/* 任务块上的 📄/📎 按钮（plan/month/week/探针窗共用）：
   点开该块的“论文 + 交付物”对话框；空块也给入口——对话框里有任务代码和任务 id，
   方便 ZCODE 直接按 id 挂东西。 */
function findNodeById(id){
  var hit=null;
  function w(n){
    if(!n||hit)return;
    if(String(n.id)===String(id)){hit=n;return}
    (n.children||[]).forEach(w);
  }
  (allTreeRoots()||[]).forEach(w);
  if(!hit&&data.root)w(data.root);
  return hit;
}
document.addEventListener('click',function(e){
  var b=e.target&&e.target.closest?e.target.closest('.pl-attach-badge'):null;
  if(!b)return;
  e.preventDefault();
  e.stopPropagation();
  var n=findNodeById(b.dataset.nid);
  if(n)govPapersDialog(n);
},true);
registerView('plan',{render:renderPlan});
registerView('month',{render:renderMonthPage});
registerView('week',{render:renderWeek});
registerView('today',{enter:enterToday,leave:leaveToday});

export {showView,markRendered,refreshCurrentView};

export function initViews(){
  document.querySelectorAll('[data-nav]').forEach(function(b){
    b.onclick=function(){
      var n=b.dataset.nav;
      /* 导航入口「今日」永远回真今天（周泡泡进入的日视角不残留，§8.3） */
      if(n==='today'){
        setDay(null);
        if(state.view==='today'){
          safeRender('today',document.getElementById('viewToday'),enterToday);
          return;
        }
      }
      showView(n);    };
  });
  /* 撤销/重做键盘接线（Cmd/Ctrl+Z · Shift 反向）。
     今日页 data.root 是虚拟周树，undo 回放会与其打架——今日期间禁用。 */
  document.addEventListener('keydown',function(e){
    if(!(e.metaKey||e.ctrlKey))return;
    if(e.key!=='z'&&e.key!=='Z')return;
    if(e.target&&(e.target.tagName==='INPUT'||e.target.tagName==='TEXTAREA'))return;
    if(todayMounted())return;
    e.preventDefault();
    var ok=e.shiftKey?redo():undo();
    if(ok){refreshHistoryView();flashToast(e.shiftKey?'↷ 重做':'↶ 撤销')}
  });
  /* 交互优化：dock 内的撤销/重做按钮（与快捷键同源，可视化入口） */
  var bu=document.getElementById('btnUndo'),br=document.getElementById('btnRedo');
  if(bu)bu.onclick=function(){
    if(todayMounted()){flashToast('今日页暂不支持撤销');return}
    var ok=undo();
    if(ok)refreshHistoryView();
    flashToast(ok?'↶ 撤销':'没有可撤销的操作');
  };
  if(br)br.onclick=function(){
    if(todayMounted()){flashToast('今日页暂不支持重做');return}
    var ok=redo();
    if(ok)refreshHistoryView();
    flashToast(ok?'↷ 重做':'没有可重做的操作');
  };
  state.view='world';
}
/* 撤销/重做后重绘当前规划视图：undo 只回放数据与 3D，不自动重建 DOM 画布 */
function refreshHistoryView(){
  var v=state.view;
  if(v==='plan')safeRender('plan',document.getElementById('viewPlan'),renderPlan);
  else if(v==='month')safeRender('month',document.getElementById('viewMonth'),renderMonthPage);
  else if(v==='week')safeRender('week',document.getElementById('viewWeek'),renderWeek);
}
/* 轻量操作反馈（撤销/重做） */
function flashToast(msg){
  var w=document.querySelector('.toast-wrap');
  if(!w){w=document.createElement('div');w.className='toast-wrap';
    w.style.cssText='position:fixed;bottom:22px;right:22px;z-index:100;display:flex;flex-direction:column;gap:8px;pointer-events:none';
    document.body.appendChild(w)}
  var t=document.createElement('div');
  t.style.cssText='padding:8px 14px;border-radius:8px;background:var(--lx-bg-2,#111628);'+
    'border:1px solid var(--lx-line-2);box-shadow:0 12px 40px rgba(0,0,0,.55);'+
    'font-size:11.5px;color:var(--lx-text-1,#EDEFF7);opacity:0;'+
    'transform:translateY(10px) scale(.97);'+
    'transition:opacity .22s ease,transform .3s var(--lx-m-spring,cubic-bezier(.34,1.56,.64,1))';
  t.textContent=msg;
  w.appendChild(t);
  requestAnimationFrame(function(){
    requestAnimationFrame(function(){t.style.opacity='1';t.style.transform='none'});
  });
  setTimeout(function(){t.style.opacity='0';t.style.transform='translateY(-8px)';
    setTimeout(function(){t.remove()},260)},900);
}
