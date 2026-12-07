/* ================= 外壳读数的纯模型（世界页顶栏 / 悬停卡 / 提示条）=================
   只算"显示什么、放在哪"，不碰 DOM：单测在 node 里直接跑；落 DOM 的活分别在
   demo/panels.js（顶栏、提示条）与 ui.js（悬停卡）。
   口径（2026-11-24 世界外壳第一批修正）：
   · 顶栏三个数互斥，加起来就是全部排期卡：未排日 + 已排日 + 已完成（已放弃、不算数的在外）
   · 窄窗口放不下就按优先级整项隐藏，不截字、不换行
   · 悬停卡预览时跟着鼠标；点选后固定在点击处，并给出"带着它去规划页" */
import {effTimeline,weekLabel,today,parse,timeOf} from './calendar.js';
import {isSchedCard,daylessTip,schedStats,overdueLevels,overdueLabel} from './governance.js';
import {pathTo} from './data.js';
import {trunc,fmtH} from './utils.js';

var MD=function(day){return (+day.slice(5,7))+'月'+(+day.slice(8,10))+'日'};

/** 目标阶段：按完成进度分档（顶栏徽章的文字与颜色都跟着它，各留一处） */
export function stageName(p){return p>=1?'圆满':p>.5?'丰收':p>.25?'半坡':p>0?'破土':'荒芜'}
export const STAGE_TIP='目标阶段（按完成进度）：荒芜 0% · 破土 25% 以内 · 半坡 25–50% · 丰收 50–100% · 圆满 100%';

/** 排到了哪一级：有日给日子，没日给周 / 月，都没有就是未排期 */
export function schedText(n){
  var tl=effTimeline(n);
  if(tl.day)return MD(tl.day);
  if(tl.week)return '落周 '+(+tl.week.slice(5,7))+'月'+weekLabel(tl.week.slice(0,7),tl.week);
  if(tl.month)return '只配了 '+(+tl.month.slice(5))+'月';
  return '未排期'}

/** 顶栏读数。items 已按优先级排好（越靠后越先给窄窗口让位）；
    onlyIf 的条目（过期）为 0 时干脆不出现。 */
export function hudModel(root){
  var st=schedStats(root),pct=Math.round((root.pct||0)*100);
  return {pct:pct,stage:stageName(root.pct||0),stageTip:STAGE_TIP,title:root.title,
    groupTip:'排期卡 = 任务和探针，未排日 + 已排 + 完成 就是全部：共 '+st.total+' 张',
    items:[
      {k:'dayless',label:'未排日',value:st.dayless,
        tip:'还没排到具体某一天的卡片（只配了月、或只落了周都算）'},
      {k:'done',label:'完成',value:st.done,tip:'已完成的排期卡'},
      {k:'dayed',label:'已排',value:st.dayed,tip:'已经排到某一天、还没做完的卡片'},
      {k:'overdue',label:'过期',value:root.redCount||0,onlyIf:true,
        tip:'排到的周期（日 / 周 / 月）已经过了、还没改排的任务'}]}}

/** 窄窗口：keys 是按优先级排好的条目，从最后一条起逐个摘掉，直到调用方的 overflows(keys)
    说放得下为止。最前面那条（未排日）永远留着。 */
export function fitPrefix(keys,overflows){
  var k=keys.slice();
  while(k.length>1&&overflows(k))k.pop();
  return k}

var CARD_TONE={off:'#9BA3B8',ok:'#D9C24A',warn:'#FF6B5A',danger:'#E5696F',plan:'#F6B9D2'};
/** 悬停卡的内容。排期卡（叶子任务 / 增量卡 / 探针卡）给四态 + 工时 + 排到哪一级；
    分支只给一行汇总。go = 带着它去哪个规划页（根节点没有上级可跟，不给）。 */
export function cardModel(n,dayKey){
  dayKey=dayKey||today().d;
  var tl=effTimeline(n),prog=n.progress||0,pct=Math.round((n.pct||0)*100);
  var m={id:n.id,title:n.title,pct:pct,kind:'branch',
    path:pathTo(n).slice(1,-1).map(function(x){return trunc(x.title)})};   /* 只列上级，不重复标题 */
  if(isSchedCard(n)){
    /* 超时按三级判（模块 14 / R128）：日超时 / 周超时 / 月超时都算"过期"，文案带层级 */
    var lv=overdueLevels(n,timeOf(dayKey)),late=lv.length>0,noday=!tl.day;
    m.kind='card';m.late=late;m.od=lv;
    m.state=n.abandoned?'已放弃':prog>=1?'已完成':late?overdueLabel(lv):noday?'未排日':'已排期';
    m.color=CARD_TONE[n.abandoned?'off':prog>=1?'ok':late?'danger':noday?'warn':'plan'];
    m.tip=n.abandoned?'已放弃的卡片':prog>=1?'已完成的任务':late?'排到的周期已经过了，还没改排':
      noday?daylessTip(n):'已经排到 '+MD(tl.day);
    m.hours=n.hours||0;m.sched=schedText(n);
  }else{
    var st=schedStats(n);
    m.color='#8B96F8';
    m.sum=(n.parent?'分支':'目标')+' · '+pct+'% · 含 '+st.total+' 张卡'+(st.done?' · 完成 '+st.done:'')+
      (st.dayless?' · 未排日 '+st.dayless:'')+' · Σ '+fmtH(n.H||0);
  }
  /* 去规划页：已落周的给"周度"（去落日）并作主按钮；还没落周的不给——周度页里根本没有它，
     要先在月度页落周。月度页的未排期任务都在，所以没落周时主按钮是月度。 */
  m.go=n.parent?[{view:'plan',label:'顶层目标'},{view:'month',label:'月度',main:!tl.week}]
    .concat(tl.week?[{view:'week',label:'周度',main:true}]:[]):null;
  return m}

/** 悬停卡落点：鼠标右下角偏一点；右边放不下就翻到左边，下方放不下就挪到上面；四边不出屏。 */
export function cardPos(px,py,w,h,vw,vh,margin){
  var m=margin==null?12:margin,gap=16,dy=18;
  var x=px+gap;
  if(x+w>vw-m)x=px-gap-w;
  if(x<m)x=m;
  var y=py+dy;
  if(y+h>vh-m)y=py-h-8;
  if(y<m)y=m;
  return {x:Math.round(x),y:Math.round(y),side:x>px?'right':'left'}}

var WD=['日','一','二','三','四','五','六'];
/** 底部提示条：今天（凌晨 5 点分界，与排期同口径）+ 世界里的操作提示 */
export function hintText(dayKey){
  var d=dayKey||today().d;
  return {date:MD(d),wd:'周'+WD[parse(d).getDay()],
    ops:['拖拽旋转','滚轮缩放','单击任务＝选中','双击＝聚焦','右键树＝星球模式','Esc 取消选中']}}
