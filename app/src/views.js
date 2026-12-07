import {state,data} from './state.js';
import {allTreeRoots} from './world-api.js';
import {renderPlan} from './planner.js';
import {renderMonthPage} from './monthpage.js';
import {renderWeek} from './weekview.js';
import {enterToday,leaveToday} from './today.js';
import {setDay,todayMounted} from './period.js';
import {undo,redo} from './mutations.js';
import {toast} from './toast.js';
import {store} from './store.js';
import {govPapersDialog} from './gov-ui.js';
import {registerView,showView,safeRender,markRendered,refreshCurrentView} from './router.js';

/* ================= 应用视图装配（views.js） =================
   页面在这里注册到 router；router 不反向 import 页面——打破 views ↔ pages 循环。
   'world' 3D 浮空岛世界 / 'plan' 宏观 / 'month' 月度 / 'week' 周度 / 'today' 当天执行 */
/* 附件库（ZCODE 写入）变化后，当前页重绘角标 */
store.on('attachments:updated',function(){try{refreshCurrentView()}catch(e){}});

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
    /* 今日页 data.root 是虚拟周树，撤销回放会与其打架。原先在这里一声不响地 return，
       按了没反应像坏了——说一声怎么办（2026-12-01）。按住不放只提示一次 */
    if(todayMounted()){if(!e.repeat)flashToast('今日页不支持撤销：今天完成的任务再点一下环就能撤回');return}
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
  /* 工具菜单（右上 ⋯，世界页）：原底部隐藏栏的按钮搬到这里——帮助·图例 / 视角回正 /
     撤销重做 / 备份导入。点按钮、点外面、Esc 都收起；显隐仍归 applyChrome（注册表里
     toolToggle / dock 只在世界页）。帮助从菜单里点开时由 ui.js 发 tools:close 让位。 */
  var tt=document.getElementById('toolToggle'),dk=document.getElementById('dock');
  function setTools(on){
    if(!tt||!dk)return;
    dk.classList.toggle('show',!!on);tt.classList.toggle('on',!!on);
    tt.setAttribute('aria-expanded',on?'true':'false')}
  if(tt&&dk){
    tt.onclick=function(e){e.stopPropagation();setTools(!dk.classList.contains('show'))};
    document.addEventListener('pointerdown',function(e){     /* 点外面收起 */
      if(!dk.classList.contains('show'))return;
      if(e.target&&e.target.closest&&e.target.closest('.lx-sb'))return;   /* 自绘滚动条 */
      if(dk.contains(e.target)||tt.contains(e.target))return;
      setTools(false)},true);
    dk.addEventListener('click',function(e){                /* 点了菜单里任何按钮：收起 */
      if(e.target&&e.target.closest&&e.target.closest('button'))setTools(false)});
  }
  store.on('tools:close',function(){setTools(false)});
  state.view='world';
}
/* 撤销/重做后重绘当前规划视图：undo 只回放数据与 3D，不自动重建 DOM 画布 */
function refreshHistoryView(){
  var v=state.view;
  if(v==='plan')safeRender('plan',document.getElementById('viewPlan'),renderPlan);
  else if(v==='month')safeRender('month',document.getElementById('viewMonth'),renderMonthPage);
  else if(v==='week')safeRender('week',document.getElementById('viewWeek'),renderWeek);
}
/* 窗口尺寸变化（2026-12-01，竖屏/横屏切换、拖窗口）：规划类的画布在渲染时读容器尺寸，尺寸变了按新的重排一遍（去抖）。
   今日页的版式是纯 CSS，3D 镜头每帧按视口宽高比自适应（loop.js 的 camFit），不用重排 */
var resizeT=null;
addEventListener('resize',function(){
  clearTimeout(resizeT);
  resizeT=setTimeout(function(){
    if(state.view==='plan'||state.view==='month'||state.view==='week')refreshHistoryView();
  },280);
},{passive:true});

/* 轻量操作反馈（撤销/重做）：纯文字、短停留 */
function flashToast(msg){
  toast(msg,'none',900);
}
