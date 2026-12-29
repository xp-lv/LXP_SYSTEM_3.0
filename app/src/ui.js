import {state} from './state.js';
import {byId,pathTo} from './data.js';
import {today} from './calendar.js';
import {trunc,escHtml} from './utils.js';
import {flyTo} from './camera.js';
import {store} from './store.js';
import {cardModel,cardPos} from './hud-model.js';

/* 3D 世界只读观赏：面包屑 + 悬停物候卡；任务编辑一律在三大画布进行。 */

/* ================= 面包屑 ================= */
export function renderCrumb(){
  const el=document.getElementById('crumb');
  if(!el)return;
  if(state.mode==='planet'){
    el.classList.remove('crumb-idle');
    el.innerHTML='<span class="crumb-tag">◎ 星球</span><span class="crumb-planet">'+escHtml(trunc(state.planetRoot?state.planetRoot.title:''))+'</span>'+
      '<button type="button" id="exitPlanet" title="退出星球回树（Esc）">返回树模式</button>';
    const x=document.getElementById('exitPlanet');
    if(x)x.onclick=function(){store.emit('planet:exitRequested')};
    return}

  if(!state.focus){
    el.classList.add('crumb-idle');
    el.innerHTML='';
    return}
  el.classList.remove('crumb-idle');
  el.innerHTML='<span class="crumb-tag">聚焦</span>'+pathTo(state.focus).map(function(n){
    return'<em>›</em><span data-id="'+n.id+'" title="'+escHtml(n.title)+'">'+escHtml(trunc(n.title))+'</span>'}).join('');
  el.querySelectorAll('span[data-id]').forEach(function(s){s.onclick=function(){
    const target=byId(+s.dataset.id);
    if(!target)return;
    store.emit('focus:set-node',target);
    store.emit('tree:rebuildRequested');
    if(state.focus)flyTo(state.focus)}});
}

/* ================= 悬停物候卡 =================
   一张卡两种形态（2026-11-24 世界外壳第一批修正）：
   · 预览：鼠标底下是什么就跟着鼠标显示什么，不接鼠标（不挡悬停）
   · 点选：单击任务后固定在点击处，可以点"去规划页"——带着这个任务走
     （router.leaveWorld 认的就是 hoverLock，和手点导航是同一条路）
   内容和位置都只在变了的时候才写 DOM：悬停期间主循环每帧调用 updateCard。 */
const card=document.getElementById('hoverCard');
let cardKey=null,cardShown=false,posKey='',cardW=0,cardH=0;
function hideCard(){card.style.display='none';card.classList.remove('pin');cardShown=false;cardKey=null;posKey=''}
export function updateCard(){
  const n=state.hovered;
  if(!n){if(cardShown)hideCard();return}
  const pin=!!state.hoverLock&&n===state.hoverLock;
  const m=cardModel(n,today().d);
  /* 没见过鼠标（调试口直接锁定）就退回右上角 */
  const pt=state.pointer.x>=0?(pin?(state.lockPt||state.pointer):state.pointer):{x:innerWidth,y:0};
  let html='<div class="hc-title"><i style="background:'+m.color+';color:'+m.color+'"></i>'+escHtml(m.title)+'</div>';
  if(m.path.length)html+='<div class="hc-path">目标'+m.path.map(function(t){return ' › '+escHtml(t)}).join('')+'</div>';
  if(m.kind==='card'){
    html+='<div class="hc-chips">'+
      '<span class="chip'+(m.late?' red':'')+'" title="'+escHtml(m.tip)+'">'+m.state+'</span>'+
      '<span class="chip" title="预计工时">'+m.hours+'h</span>'+
      '<span class="chip" title="排到了哪一级">'+escHtml(m.sched)+'</span></div>'
  }else html+='<div class="hc-sum">'+escHtml(m.sum)+'</div>';
  if(pin&&m.go)html+='<div class="hc-act"><span>带着它去</span>'+m.go.map(function(g){
    return '<button data-go="'+g.view+'" class="'+(g.main?'main':'')+
      '" title="切到'+g.label+'页，并定位到这个任务">'+g.label+'</button>'}).join('')+'</div>';
  const key=html+'|'+pin;
  if(key!==cardKey){
    card.innerHTML=html;cardKey=key;
    card.classList.toggle('pin',pin);
    card.style.display='block';cardShown=true;
    const r=card.getBoundingClientRect();cardW=r.width;cardH=r.height;posKey='';
  }else if(card.style.display!=='block'){               /* 被别处收起过（如切走再切回世界页）：内容没变也要重新显示 */
    card.style.display='block';cardShown=true}
  const pk=Math.round(pt.x)+','+Math.round(pt.y)+'|'+innerWidth+'x'+innerHeight;
  if(pk!==posKey){
    const p=cardPos(pt.x,pt.y,cardW,cardH,innerWidth,innerHeight,12);
    card.style.left=p.x+'px';card.style.top=p.y+'px';posKey=pk}
}
/* 卡上的"去规划页"：转点同名的导航按钮——和手点导航完全同一条路（穿云 + 跟着走） */
if(card)card.addEventListener('click',function(e){
  const b=e.target&&e.target.closest?e.target.closest('button[data-go]'):null;
  if(!b)return;
  const nb=document.querySelector('#navSeg [data-nav="'+b.dataset.go+'"]');
  if(nb)nb.click()});

/* 帮助与图例浮层（#helpPop / #hintBtn）由 shell-menus.js 统一接管：.show 开合 + 锚点定位 + 互斥 + Esc 捕获关闭 */
