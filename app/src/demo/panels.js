import THREE from '../three.js';
import {getIslands,getActiveTree,activateTreeByRef} from '../world.js';
import {enterPlanet} from '../planet.js';
import {todayMounted} from '../period.js';
import {store} from '../store.js';
store.on('tree:rebuilt',refreshTreePanels);   /* 供 tree 晚绑定调用（函数声明提升，模块体即可注册） */
import {data,state} from '../state.js';
import {escHtml} from '../utils.js';
import {govBadge} from '../gov-ui.js';   /* 型徽标（T1-T4）：大纲行与规划页一致显示 TC 类型 */
import {isDayUnscheduled} from '../governance.js';   /* 未排日：大纲行的红点与世界红光、规划页圆环同一个判定 */
import {hudModel,stageName,fitPrefix,hintText} from '../hud-model.js';   /* 顶栏读数 / 底部提示条的口径与裁剪 */

/* ================= demo 面板（移植自 demo/tree-proj 的树选择框 + 任务树大纲 + HUD） =================
   树选择框 = 全领域目标总览（左上：按领域分组，点选跨领域激活 · W2b）
   任务树大纲 = 激活树的层级细节（状态点/工时/进度，点行飞向该枝）
   HUD = 顶栏徽章式读数（进度徽章 + 未排日/已排/完成，同一口径：见 hud-model.hudModel）
   提示条 = 底部一行：今天 + 世界里的操作提示 */

/* 徽章分档：文字走 hud-model.stageName，这里只配色 */
function stageOf(p){
  if(p>=1)return[stageName(p),0xE8A13A];
  if(p>.5)return[stageName(p),0xD9C24A];
  if(p>.25)return[stageName(p),0x6FA053];
  if(p>0)return[stageName(p),0xA8B888];
  return[stageName(p),0x8a7a5a]}
function rgba(hex,a){
  const c=new THREE.Color(hex);
  return 'rgba('+Math.round(c.r*255)+','+Math.round(c.g*255)+','+Math.round(c.b*255)+','+a+')'}

export function refreshTreePanels(){
  refreshSel();
  refreshOutline();
  refreshHud();
  refreshHint()}
export function initDemoPanels(){
  const ob=document.getElementById('obToggle');    /* 大纲默认收纳，≡ 展开内层 obPanel（世界布局 v4） */
  if(ob)ob.onclick=function(e){
    e.stopPropagation();
    const el=document.getElementById('obPanel');
    if(!el)return;
    const on=el.style.display!=='block';
    el.style.display=on?'block':'none';
    ob.classList.toggle('on',on)};
  /* 交互优化：点击大纲外部 → 收起 */
  document.addEventListener('pointerdown',function(e){
    const el=document.getElementById('obPanel');
    const btn=document.getElementById('obToggle');
    if(!el||el.style.display!=='block'||!btn)return;
    if(e.target&&e.target.closest&&e.target.closest('.lx-sb'))return; /* 自绘滚动条 */
    if(el.contains(e.target)||btn.contains(e.target))return;
    el.style.display='none';
    btn.classList.remove('on');
  },true);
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
  getIslands().forEach(function(isle){
    html+='<div class="ts-g"><i style="background:'+hex6(isle.color)+'"></i>'+
      escHtml(isle.name)+'<span class="ts-n">'+isle.trees.length+'</span></div>';
    isle.trees.forEach(function(t){
      const pct=Math.round((t.pct||0)*100);
      html+='<button class="ts-row'+(t===curTree?' on':'')+'" data-tid="'+t.id+'">'+
        '<span class="ts-top"><span class="nm">'+escHtml(t.title)+'</span>'+
        '<span class="pc">'+pct+'%</span></span>'+
        '<span class="ts-bar"><i style="width:'+pct+'%'+(pct>=100?';background:linear-gradient(90deg,#E8C24A,#D9A93A)':'')+'"></i></span></button>'});
    if(!isle.trees.length)html+='<div class="ts-empty">暂无目标 · 到宏观规划页种植</div>';
  });
  el.innerHTML=html;
  el.querySelectorAll('.ts-row').forEach(function(b){
    b.onclick=function(){
      let target=null;
      getIslands().forEach(function(isle){isle.trees.forEach(function(t){
        if(t.id===parseInt(b.dataset.tid))target=t})});
      if(target)activateTreeByRef(target);   /* 跨领域激活：换域+换树+飞行聚焦 */}})}

/* —— 任务树大纲 —— */
function refreshOutline(){
  const el=document.getElementById('outlineD');
  if(!el)return;
  const root=data.root;
  const tt=document.getElementById('obTitle'),bb=document.getElementById('obBody');
  if(!tt||!bb)return;
  if(!root){tt.textContent='';bb.innerHTML='';return}   /* 只清内容，不拆容器结构 */
  const pct=Math.round((root.pct||0)*100);
  document.getElementById('obTitle').innerHTML=
    escHtml(root.title)+' <span class="pct">'+pct+'%</span>';
  const body=document.getElementById('obBody');
  body.innerHTML='';
  function row(pad,html2,onclick){
    const r=document.createElement('div');
    r.className='row';r.style.paddingLeft=pad+'px';
    r.style.cursor=onclick?'pointer':'default';
    r.innerHTML=html2;
    if(onclick)r.onclick=onclick;
    body.appendChild(r)}
  function dot(c){return '<span class="dot" style="background:'+c+'"></span>'}
  function walk(n,pad){
    const done=(n.pct||0)>=1;
    const hasKids=n.children&&n.children.length;
    const dayless=isDayUnscheduled(n);
    const c3=done?'#D9C24A':(dayless?'#FF3B2A':(hasKids?'#6FA053':'#9cb86a'));
    const lab=done?' · <b style="color:#D9C24A">完成</b>':
      (dayless?' · <b style="color:#FF6B5A">未排日</b>':
       (hasKids?'':' · 细枝'));
    row(pad,dot(c3)+'<b style="color:#c8cede;font-weight:600">'+escHtml(n.title)+'</b> '+
      govBadge(n)+' · '+
      Math.round(n.H||0)+'h'+(hasKids||n.leaf?' · '+Math.round((n.pct||0)*100)+'%':'')+lab,
      function(){
        if(todayMounted())return;            /* 今日虚拟树期间不进星球 */
        if(state.mode==='planet')return;         /* 星球内只经行星/中心球导航（06.2） */
        if(n.children&&n.children.length)enterPlanet(n);
        else if(n.parent)enterPlanet(n.parent); /* 叶行 → 父节点星系（W9①B） */
      });
    (n.children||[]).forEach(function(c){walk(c,pad+14)})}
  walk(root,0)}

/* —— 顶栏 HUD ——
   三个数同一口径（hud-model.hudModel）：未排日 + 已排 + 完成 = 全部排期卡。
   窄窗口放不下就按优先级整项隐藏（从最后的"已排"起），不再截字、换行。 */
function refreshHud(){
  const el=document.getElementById('stats');
  if(!el||!data.root)return;
  const root=data.root,m=hudModel(root),st=stageOf(root.pct||0);
  const items=m.items.filter(function(it){return !it.onlyIf||it.value>0});
  el.title=m.groupTip;
  el.innerHTML=
    '<span class="dbadge" title="'+escHtml(m.stageTip)+'" style="background:'+rgba(st[1],.14)+';border-color:'+rgba(st[1],.42)+
    ';color:#'+new THREE.Color(st[1]).lerp(new THREE.Color(0xffffff),.42).getHexString()+'">'+st[0]+'</span>'+
    '<span class="dpct" title="完成进度">'+m.pct+'%</span>'+
    '<span class="dname" title="'+escHtml(root.title)+'">'+escHtml(root.title)+'</span>'+
    '<span class="dsep"></span>'+
    items.map(function(it){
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