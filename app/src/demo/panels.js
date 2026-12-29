import {getIslands,getActiveTree,activateTreeByRef} from '../world.js';
import {enterPlanet} from '../planet.js';
import {todayMounted} from '../period.js';
import {store} from '../store.js';
store.on('tree:rebuilt',refreshTreePanels);   /* 供 tree 晚绑定调用（函数声明提升，模块体即可注册） */
import {data,state} from '../state.js';
import {escHtml} from '../utils.js';
import {govBadge} from '../gov-ui.js';   /* 型徽标（T1-T4）：大纲行与规划页一致显示 TC 类型 */
import {isDayUnscheduled} from '../governance.js';   /* 未排日：大纲行的红点与世界红光、规划页圆环同一个判定 */
import {hudModel,fitPrefix,hintText} from '../hud-model.js';   /* 顶栏读数 / 底部提示条的口径与裁剪 */

/* ================= demo 面板（移植自 demo/tree-proj 的树选择框 + 任务树大纲 + HUD） =================
   树选择框 = 全领域目标总览（左上：按领域分组，点选跨领域激活 · W2b）
   任务树大纲 = 激活树的层级细节（状态点/工时/进度，点行飞向该枝）
   HUD = 顶栏徽章式读数（进度徽章 + 未排日/已排/完成，同一口径：见 hud-model.hudModel）
   提示条 = 底部一行：今天 + 世界里的操作提示 */

/* 树选择框 = 全领域目标总览（收纳进 #treeSelBtn 下拉：按领域分组，点选跨领域激活） */
export function refreshTreePanels(){
  refreshSel();
  refreshOutline();
  refreshHud();
  refreshHint()}
export function initDemoPanels(){
  /* 大纲开关 #obToggle 与筛选输入由 shell-menus.js 统一接管（.show 类 + 互斥 + Esc）；这里只负责渲染面板数据 */
  refreshTreePanels();
  /* 窗口变宽变窄，顶栏能放下的条目数跟着变；日期每分钟对一次表（凌晨 5 点分界） */
  addEventListener('resize',refreshHud);
  setInterval(refreshHint,60000)}

/* —— 树选择框（全领域目标总览：按领域分组，点选跨领域激活） —— */
function refreshSel(){
  const el=document.getElementById('treeSel');
  if(!el)return;
  const curTree=getActiveTree();
  let html='<div class="ts-t">全领域 · 目标</div>';
  const hex6=function(c){return'#'+(c>>>0).toString(16).padStart(6,'0')};
  let anyTree=false;
  getIslands().forEach(function(isle){
    html+='<div class="ts-g"><i style="background:'+hex6(isle.color)+'"></i>'+
      escHtml(isle.name)+'<span class="ts-n">'+isle.trees.length+'</span></div>';
    isle.trees.forEach(function(t){
      anyTree=true;
      const pct=Math.round((t.pct||0)*100);
      html+='<button type="button" class="ts-row'+(t===curTree?' on':'')+'" data-tid="'+t.id+'">'+
        '<span class="ts-top"><span class="nm">'+escHtml(t.title)+'</span>'+
        '<span class="pc">'+pct+'%</span></span>'+
        '<span class="ts-bar"><i style="width:'+pct+'%'+(pct>=100?';background:linear-gradient(90deg,#E8C24A,#D9A93A)':'')+'"></i></span></button>'});
    if(!isle.trees.length)html+='<div class="ts-empty">该领域暂无目标</div>'});
  if(!anyTree)html+='<div class="ts-empty">还没有顶层目标 · 点击下方去种植第一棵</div>';
  html+='<button type="button" class="ts-go-plan"><span>去顶层目标页管理 / 种植</span><span>→</span></button>';
  el.innerHTML=html;
  const goBtn=el.querySelector('.ts-go-plan');
  if(goBtn)goBtn.onclick=function(){
    store.emit('shell:menu-close-all');
    const nb=document.querySelector('#navSeg [data-nav="plan"]');
    if(nb)nb.click();
  };
  el.querySelectorAll('.ts-row').forEach(function(b){
    b.onclick=function(){
      let target=null;
      getIslands().forEach(function(isle){isle.trees.forEach(function(t){
        if(t.id===parseInt(b.dataset.tid))target=t})});
      if(target){activateTreeByRef(target);store.emit('shell:menu-close',{id:'tree'})}}})}

/* —— 任务树大纲（点行=镜头定位聚焦该枝；行尾 ◎ = 进星球下钻；支持名称筛选） —— */
function subtreeMatches(n,q){
  if(n.title&&String(n.title).toLowerCase().indexOf(q)>=0)return true;
  const kids=n.children||[];
  for(let i=0;i<kids.length;i++)if(!kids[i].deleted&&!kids[i].deletedAt&&subtreeMatches(kids[i],q))return true;
  return false}
export function refreshOutline(){
  const el=document.getElementById('outlineD');
  if(!el)return;
  const root=data.root;
  const tt=document.getElementById('obTitle'),bb=document.getElementById('obBody');
  if(!tt||!bb)return;
  if(!root){tt.textContent='';bb.innerHTML='';return}   /* 只清内容，不拆容器结构 */
  const pct=Math.round((root.pct||0)*100);
  tt.innerHTML=escHtml(root.title)+' <span class="pct">'+pct+'%</span>';
  const filterEl=document.getElementById('obFilter');
  const q=filterEl&&filterEl.value?String(filterEl.value).trim().toLowerCase():'';
  const body=document.getElementById('obBody');
  body.innerHTML='';
  let count=0;
  function walk(n,pad){
    if(n.deleted||n.deletedAt)return;
    if(q&&!subtreeMatches(n,q))return;
    const hasKids=!!(n.children&&n.children.length);
    count++;
    const r=document.createElement('div');
    r.className='row';
    r.style.paddingLeft=pad+'px';
    const main=document.createElement('span');
    main.className='ob-main';
    const dot=(function(){
      const done=(n.pct||0)>=1,dayless=isDayUnscheduled(n);
      return done?'#D9C24A':(dayless?'#FF3B2A':(hasKids?'#6FA053':'#9cb86a'))})();
    const lab=(n.pct||0)>=1?' · <b style="color:#D9C24A">完成</b>':
      (isDayUnscheduled(n)?' · <b style="color:#FF6B5A">未排日</b>':(!hasKids?' · 细枝':''));
    main.innerHTML='<span class="dot" style="background:'+dot+'"></span> <b style="color:#D5DBEC;font-weight:600">'+escHtml(n.title)+'</b> '+
      govBadge(n)+' · '+Math.round(n.H||0)+'h'+(hasKids||n.leaf?' · '+Math.round((n.pct||0)*100)+'%':'')+lab;
    main.onclick=function(){
      if(todayMounted())return;
      store.emit('shell:menu-close',{id:'ob'});
      store.emit('world:locateNode',n);
    };
    r.appendChild(main);
    if(hasKids){
      const pb=document.createElement('button');
      pb.type='button';pb.className='ob-planet';pb.title='进入星球视图';pb.textContent='◎';
      pb.onclick=function(e){
        if(e&&e.stopPropagation)e.stopPropagation();
        if(todayMounted()||state.mode==='planet')return;
        store.emit('shell:menu-close',{id:'ob'});
        enterPlanet(n);
      };
      r.appendChild(pb);
    }else{
      const sp=document.createElement('span');
      sp.style.cssText='flex:none;width:24px;height:1px';
      r.appendChild(sp);
    }
    body.appendChild(r);
    const kids=n.children||[];
    for(let i=0;i<kids.length;i++)walk(kids[i],pad+14);
  }
  walk(root,0);
  if(!count&&q){
    const empty=document.createElement('div');
    empty.className='ts-empty';empty.textContent='没有匹配「'+q+'」的任务';
    body.appendChild(empty);
  }
}

/* —— 顶栏 HUD ——
   三个数同一口径（hud-model.hudModel）：未排日 + 已排 + 完成 = 全部排期卡。
   窄窗口放不下就按优先级整项隐藏（从最后的"已排"起），不再截字、换行。 */
function refreshHud(){
  const el=document.getElementById('stats');
  if(!el||!data.root)return;
  const root=data.root,m=hudModel(root);
  const items=m.items.filter(function(it){return !it.onlyIf||it.value>0});
  el.title=m.groupTip+'（当前目标见左侧目标切换按钮）';
  el.innerHTML=items.map(function(it){
    return '<span class="dstat" data-k="'+it.k+'" title="'+escHtml(it.tip)+'"><i>'+it.label+'</i><b'+
      (it.k==='dayless'&&it.value?' class="hot"':it.k==='done'?' class="done"':'')+'>'+it.value+'</b></span>'}).join('');
  /* 量宽前全部显示；放不下就从最后一项起逐个摘，再把结果落回去（fitPrefix 最后一轮不再回调） */
  const overflows=function(now){
    el.querySelectorAll('.dstat').forEach(function(s){
      s.style.display=now.indexOf(s.dataset.k)>=0?'':'none'});
    return el.scrollWidth>el.clientWidth+1};
  const keep=fitPrefix(items.map(function(it){return it.k}),overflows);
  el.querySelectorAll('.dstat').forEach(function(s){
    s.style.display=keep.indexOf(s.dataset.k)>=0?'':'none'});
}

/* —— 底部提示条：今天 + 世界里的操作提示；文字没变就不碰 DOM —— */
function refreshHint(){
  const el=document.getElementById('hintBar');
  if(!el)return;
  const h=hintText(),html='<b>'+h.wd+'</b> <b>'+h.date+'</b>'+
    h.ops.map(function(o){return '<em>·</em>'+o}).join('');
  if(el.innerHTML!==html){el.innerHTML=html;hintWake()}
}
/* —— 提示条闲置淡出（2026-11-27）：它是优先级最低的一块界面，不该一直横在画的前面。
   鼠标 / 触摸 / 键盘 / 滚轮一动就出来，停手 9 秒淡下去；换了视图（文字变了）也重新出来。
   鼠标连着动时不重复起计时（1 秒内只处理一次）。 —— */
let hintIdleTimer=0,hintWokeAt=0;
function hintWake(){
  const el=document.getElementById('hintBar');
  if(!el)return;
  const now=Date.now();
  if(!el.classList.contains('dim')&&now-hintWokeAt<1000)return;
  hintWokeAt=now;
  el.classList.remove('dim');
  clearTimeout(hintIdleTimer);
  hintIdleTimer=setTimeout(function(){el.classList.add('dim')},9000);
}
if(typeof window!=='undefined'){
  ['pointermove','pointerdown','keydown','wheel'].forEach(function(ev){
    window.addEventListener(ev,hintWake,{passive:true})});
}