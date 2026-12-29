import {markRendered as viewsMark} from './router.js';
import {state,data} from './state.js';
import {updateTask,removeNode,renameNode,assignPeriod,assignProbePackage,snapshot,reorderSibling,migrateGoalRefs,reassignSubtree,reassignList} from './mutations.js';

import {weekLabel,today,effTimeline,monthWeeks} from './calendar.js';
import {escHtml} from './utils.js';
import {createDecomposer} from './modules/decomposer.js';
import {toast} from './toast.js';
import {CUR_PAN} from './cursors.js';
import * as q from './queries.js';
import {renderMonths,enterMonthAnimated} from './monthcards.js';
import {getIslands,getDomains,getActiveIsland,addDomain,renameDomain,activateTree,activateIsland,plantTree,canPlant,TREE_CAP,treeColorOf,removeTree} from './world.js';
import {govBadge,govTreeBar,govContextMenu,govAddProbe,govT4Spawn,govWoodDialog,govBranchDialog,govGoalVersionDialog,govProbeAddMenu,odBadge,govMenuAt} from './gov-ui.js';
import {bindInspector,closeInspector,helpOf} from './inspector.js';
import {attachBadge} from './attachments.js';
import {isProbe,isSched,isSchedCard,effZone,effTypeOf,branchMonths,underT4,unschedTip,overdueLevels,overdueLabel,isActive} from './governance.js';
import {takePendingLocate,revealCard,unfoldPath} from './locate.js';
import {getTrees} from './world-api.js';

/* ================= 宏观规划（planner.js） =================
   planner5 交互的正式版，数据直接挂在当前树（data.root）上：
   主目标=root · 二级=root.children · 三级=其 children · 叶子持 hours/assignM/assignW。
   全部写操作经 mutations → derive/layout/rebuild，3D 世界自动保持一致。
   规则：只有叶子能被划分（悬停＋）、只有叶子能拖到月度、月里只显示任务本级。 */

/* 月卡滚动窗口：本月 + 往后 6 个月，随渲染时点推进（长开跨月也会换窗） */
export var MONTHS=[];
export function refreshMonthWindow(){
  MONTHS.length=0;
  var now=new Date();
  for(var m0=0;m0<7;m0++){
    var _d=new Date(now.getFullYear(),now.getMonth()+m0,1);
    var _k=_d.getFullYear()+'-'+String(_d.getMonth()+1).padStart(2,'0');
    MONTHS.push({key:_k,name:(_d.getMonth()+1)+'月'});
  }
}
refreshMonthWindow();

/* 顶层目标识别色：全部取自 --lx-* token 同源色（accent/语义/物候/域），低饱和不抢戏 */
var PALETTE=['#8B96F8','#4CC38A','#D9A13E','#E5696F','#5B9BE6','#E8A4C4','#74A95C','#D97618'];
var selected=null;   // {node, mk} 或 {mk}（月详情）
export function getSelected(){return selected}
export function setSelected(v){selected=v}
/* mvAdd 已随月详情组件移入 monthview.js */
var _cssDone=false,_ghost=null;
var elPlan=null,elCanvas=null;

/* ---------- 模型工具 ---------- */
export function mLabel(mk){return (+mk.slice(5))+'月'}
export function isLeaf(n){return q.isLeaf(n)}
export function leavesUnder(n){return q.leavesUnder(n)}
export function monthLeafSum(t,mk){return q.monthLeafSum(t,mk)}
export function countMonthLeaves(t,mk){return q.countMonthLeaves(t,mk)}
export function nearestTop(n){return q.nearestTop(n)||data.root}
function treeLeaves(){return data.root?q.treeLeaves(data.root):[]}
function topBranchOf(n){var x=n;while(x.parent&&x.parent!==data.root)x=x.parent;return x}
export function colorOf(n){
  var t=topBranchOf(n);
  if(!t)return PALETTE[0];
  /* 颜色绑定任务 id，而不是 root.children 下标：同级排序后不换色 */
  var id=parseInt(t.id,10);
  if(!isNaN(id))return PALETTE[Math.abs(id)%PALETTE.length];
  var key=String(t.title||'');
  var h=0;
  for(var i=0;i<key.length;i++)h=(h*31+key.charCodeAt(i))|0;
  return PALETTE[Math.abs(h)%PALETTE.length];
}
/* 月度框只显示顶层目标任务（lvl=top）；被月度分解的显示其月度任务汇总 */
export function monthTopEntries(mk){return q.monthTopEntries(data.root,mk)}
/* 月负载：顶层叶子直接计；已分解的顶层按其月度任务计（不重复）；独立月度任务另计 */
export function monthLoad(mk){return q.monthLoad(data.root,mk)}
export function monthHasAssign(mk){return q.monthHasAssign(data.root,mk)}
export function num(v){var n=parseFloat(v);return isNaN(n)?0:Math.max(0,Math.round(n*10)/10)}

/* ---------- 页面骨架与样式 ---------- */
function injectCSS(){
  if(_cssDone)return;_cssDone=true;
  /* P5 样式收口：CSS 已迁 src/planner.css，无需运行时注入 */
  _ghost=document.createElement('div');_ghost.id='plGhost';
  document.body.appendChild(_ghost);
}

/* ================= 主渲染 ================= */
export function renderPlan(){
  try{viewsMark()}catch(e){}
  injectCSS();
  refreshMonthWindow();                          /* 月窗随渲染时点推进 */
  if(!elPlan){
    elPlan=document.getElementById('viewPlan');
    elPlan.innerHTML=
      '<div class="pl-wrap">'+
        '<div class="pl-grid">'+
          '<div class="pl-zone pl-goals" id="plGoals" data-rise style="--i:0">'+
            '<div class="pl-zhead"><div class="pl-zlabel">目标画布</div></div>'+
            '<div class="pl-body"><div id="plCanvas"></div></div>'+
          '</div>'+
          '<div class="pl-zone pl-months" id="plMonths" data-rise style="--i:1">'+
            '<div class="pl-zhead"><div class="pl-zlabel">月度分配</div>'+
              '<div class="pl-zhint">拖分支到小船=配月 · 点小船进月度</div></div>'+
            '<div class="pl-body" style="display:flex;flex-direction:column"><div id="plMonthTrack"></div></div>'+
          '</div>'+
        '</div>'+
      '</div>';
    /* 月度舱位浮层挂到页面根：absolute 坐标与海饰画布（fixed 全屏）对齐 */
    var pmEl=document.getElementById("plMonths");
    if(pmEl)elPlan.appendChild(pmEl);
    /* 旧页头（标题/阶段词/＋新主目标）与画布工具条已收敛移除；
       树切换药丸（plTreeBar）已删（2026-11-06）——目标切换=点击画布根卡就地展开菜单；
       分支详情面板（plDetail）已删——画布合并：详情内联接在选中分支之后。 */
    elCanvas=document.getElementById('plCanvas');
    /* 徽标改为纯展示（2026-11-06）：不再绑定点徽标开开关表 */
    var ga0=document.getElementById('plGoalActions');
    if(ga0)ga0.appendChild(govTreeBar(function(){renderPlan()}));   /* 目标版本/治理记录入口（树切换器职责） */
    bindCtxMenu();                               /* 右键对象菜单（操作与对象绑定） */
    /* 角标点击统一由 views.js 接管（打开附件/交付物对话框） */
    bindPlanGlobal();
    /* 月卡区：右键拖动平移（替代滚动条） */
    var mt=document.getElementById('plMonthTrack');
    mt.style.overflow='auto';
    mt.style.cursor=CUR_PAN;
    /* 月卡区：右键（没拖动）＝有记录的月份清单（R133 历史页入口，右键落在 ships/舱位上都算）；
       右键拖动＝平移（替代滚动条），不弹清单 */
    mt.addEventListener('contextmenu',function(e){
      e.preventDefault();
      var rd=mt.__rd;
      if(rd&&Math.abs(e.clientX-rd.x)+Math.abs(e.clientY-rd.y)>6)return;
      monthListMenu(e.clientX,e.clientY);
    });
    mt.addEventListener('wheel',function(e){
      if(Math.abs(e.deltaY)>Math.abs(e.deltaX)){
        e.preventDefault();
        mt.scrollLeft+=e.deltaY;
      }
    },{passive:false});
    mt.addEventListener('pointerdown',function(e){
      if(e.button!==2)return;
      e.preventDefault();
      mt.__rd={x:e.clientX,y:e.clientY};
      mt.style.cursor=CUR_PAN;
      var sx=e.clientX,ssl=mt.scrollLeft;
      function mv(ev){mt.scrollLeft=ssl-(ev.clientX-sx)}
      function up(){
        mt.style.cursor=CUR_PAN;
        window.removeEventListener('pointermove',mv);
        window.removeEventListener('pointerup',up);
      }
      window.addEventListener('pointermove',mv);
      window.addEventListener('pointerup',up);
    });
  }
  /* 重绘不挪画面（2026-11-06）：记下展开分支的屏幕中心，重排后钉回原位 */
  var anchorPt=null;
  if(selBranch&&canvasInst&&canvasInst.elOfNode){
    var ae=canvasInst.elOfNode(selBranch);
    if(ae){var ar=ae.getBoundingClientRect();anchorPt={x:ar.left+ar.width/2,y:ar.top+ar.height/2}}
  }
  renderCanvas();
  renderMonths(MONTHS,getSelected());
  renderStats();
  if(anchorPt&&selBranch)anchorNode(selBranch,anchorPt.x,anchorPt.y);
  var fb=document.getElementById('plFit');
  if(fb)fb.onclick=function(){if(canvasInst&&canvasInst.fit)canvasInst.fit()};
  var zo=document.getElementById('plZoomOut');
  if(zo)zo.onclick=function(){if(canvasInst&&canvasInst.zoomBy)canvasInst.zoomBy(-.12)};
  var zi=document.getElementById('plZoomIn');
  if(zi)zi.onclick=function(){if(canvasInst&&canvasInst.zoomBy)canvasInst.zoomBy(.12)};
  applyPlanLocate();
}

/* ================= 统计与目标切换（根卡点击就地展开，2026-11-06） ================= */
function renderStats(){
  var el=document.getElementById('plStats');
  if(!el)return;
  if(!data.root){el.innerHTML='';return}
  var leaves=q.treeLeaves(data.root);
  var mk=today().m;
  var cur=q.monthTopEntries(data.root,mk).length;
  var sched=leaves.filter(function(l){return !!effTimeline(l).week}).length;
  var un=leaves.filter(function(l){return !effTimeline(l).month}).length;
  el.innerHTML='<span class="pl-stat"><b>'+cur+'</b> 本月</span>'+
    '<span class="pl-stat"><b>'+sched+'</b> 已排周</span>'+
    '<span class="pl-stat'+(un?' warn':'')+'"><b>'+un+'</b> 未分配</span>';
}

var canvasInst=null;
function activeIsleOf(){
  var isles=getIslands();
  for(var i=0;i<isles.length;i++)
    if(isles[i].trees.indexOf(data.root)>=0)return isles[i];
  return isles[0];
}
var _treeMenu=null;
/* 目标切换（2026-11-06）：树切换药丸已删——点击画布根卡（目标卡片）就地展开切换菜单。
   toggleTreeMenu 支持锚定元素（缺省画布中央）。 */
function toggleTreeMenu(anchorEl){
  if(_treeMenu){closeTreeMenu();return}
  /* 滚轮列表：全部目标平铺，当前目标滚到轮心——锚定画布根卡（目标卡片）就地展开 */
  var items=[];
  getIslands().forEach(function(isle,ii){
    isle.trees.forEach(function(t,ti){items.push({isle:isle,ii:ii,ti:ti,tree:t});});
  });
  var h='<div class="pl-wheel-list">';
  if(!items.length)h+='<div class="ptm-tree none">（暂无目标——请用画布上的「＋ 新主目标」按钮种植）</div>';
  items.forEach(function(it){
    h+='<div class="ptm-tree'+(it.tree===data.root?' on':'')+'" data-ii="'+it.ii+'" data-ti="'+it.ti+
      '" title="切换到「'+escHtml(it.tree.title)+'」">'+
      '<b style="background:'+treeColorOf(it.tree)+'"></b>'+escHtml(it.tree.title)+'</div>';
  });
  h+='</div>';
  /* 底部一栏：＋新建顶层目标 / ×删除当前顶层目标（2026-11-17） */
  h+='<div class="ptm-bar">'+
    '<button class="ptm-add" title="新建顶层目标">＋</button>'+
    (data.root?'<button class="ptm-del" title="删除当前顶层目标「'+escHtml(data.root.title)+'」">×</button>':'')+
    '</div>';
  var m=document.createElement('div');m.className='pl-tree-menu pl-wheel';m.innerHTML=h;
  document.body.appendChild(m);_treeMenu=m;
  /* 垂直居中于锚点（根卡）：双向展开；越界时夹回视口 */
  var r=(anchorEl&&anchorEl.getBoundingClientRect)?anchorEl.getBoundingClientRect()
    :(function(){return {left:innerWidth/2-115,top:innerHeight/2-100,width:230,height:200}})();
  var maxH=Math.min(420,innerHeight-96);
  m.style.maxHeight=maxH+'px';
  m.style.left=Math.max(12,Math.min(r.left,innerWidth-300))+'px';
  var hh=m.offsetHeight;
  m.style.top=Math.max(64,Math.min(r.top+r.height/2-hh/2,innerHeight-hh-16))+'px';
  var on=m.querySelector('.ptm-tree.on');
  if(on&&on.scrollIntoView)try{on.scrollIntoView({block:'center'})}catch(e){}
  var bAdd=m.querySelector('.ptm-add');
  if(bAdd)bAdd.onclick=function(e){
    e.stopPropagation();
    closeTreeMenu();
    promptNewTree();                     /* 种到当前领域并自动激活 */
  };
  var bDel=m.querySelector('.ptm-del');
  if(bDel)bDel.onclick=function(e){
    e.stopPropagation();
    var t=data.root;
    if(!t)return;
    if(!confirm('删除顶层目标「'+t.title+'」及其全部任务？\n将从系统中移除这棵树（本机有自动备份，界面无撤销）。'))return;
    closeTreeMenu();
    removeTree(t);
    renderPlan();
  };
  m.querySelectorAll('.ptm-tree[data-ti]').forEach(function(el){
    el.onclick=function(){
      activateIsland(+el.dataset.ii,true);
      activateTree(+el.dataset.ti,false);
      closeTreeMenu();
    };
  });
  setTimeout(function(){document.addEventListener('pointerdown',treeMenuOutside,true)},0);
}
/* 领域管理（01.2：纯数据分组，入口=根卡菜单） */
function domainOp(op){
  if(op==='new'){
    inlineText('新领域名称：',function(name){
      var colors=[0x4C9EFF,0xE8A13A,0x52C41A,0xB37FEB,0xE86A5A,0x36CFC9];
      addDomain(name,colors[getDomains().length%colors.length]);
      renderPlan();
    });
    return;
  }else if(op==='rename'){
    var d=getActiveIsland();
    if(!d)return;
    inlineText('领域改名（当前：'+d.name+'）：',function(nn){
      renameDomain(getDomains().find(function(x){return x.id===d.id}),nn);
      renderPlan();
    });
    return;
  }else if(op==='del'){
    var d2=getActiveIsland();
    if(!d2)return;
    if(d2.trees.length){alert('仅空领域可删除——先移除该领域的树');return}
    if(getDomains().length<=1){alert('至少保留一个领域');return}
    if(!confirm('删除空领域「'+d2.name+'」？'))return;
    var di=getDomains().findIndex(function(x){return x.id===d2.id});
    import('./world.js').then(function(w){
      w.deleteDomainAt(di);
    });
  }
  closeTreeMenu();renderPlan();
}
function treeMenuOutside(ev){
  if(ev.target&&ev.target.closest&&ev.target.closest('.lx-sb'))return; /* 自绘滚动条 */
  /* 根卡点击=开/关切换：点击根卡本身不视为"外部"（由 onClick 再开关） */
  if(_treeMenu&&!_treeMenu.contains(ev.target)&&!ev.target.closest('.dc-node.root'))closeTreeMenu();
}
function closeTreeMenu(){
  if(_treeMenu){_treeMenu.remove();_treeMenu=null}
  document.removeEventListener('pointerdown',treeMenuOutside,true);
}
function promptNewTree(){
  var isle=activeIsleOf();
  inlineText('新主目标名称（领域：'+isle.name+'）',function(name){
    plantTree(isle,name);
    renderPlan();
  });
}
/* 轻量命名浮层（种植 / 领域面板共用） */
function inlineText(placeholder,done){
  var ov=document.createElement('div');ov.className='pt-np-ov';
  ov.innerHTML='<div class="pt-np"><div class="t">'+escHtml(placeholder)+'</div>'+
    '<input type="text" placeholder="名称…"><div class="btns">'+
    '<button class="no">取消</button><button class="ok">确定</button></div></div>';
  document.body.appendChild(ov);
  var inp=ov.querySelector('input');inp.focus();
  function fin(v){ov.remove();if(v)done(v)}
  ov.querySelector('.no').onclick=function(){fin(null)};
  ov.querySelector('.ok').onclick=function(){fin(inp.value.trim()||null)};
  ov.addEventListener('pointerdown',function(e){if(e.target===ov)fin(null)});
  inp.addEventListener('keydown',function(e){
    if(e.key==='Enter')fin(inp.value.trim()||null);
    if(e.key==='Escape')fin(null);
    e.stopPropagation();
  });
}
/* 消息按纯文本显示（实现见 toast.js）；此前这里把消息拼进 innerHTML，而消息里带任务标题 */
export function toastPlan(msg){
  toast(msg,'warn');
}

/* 右侧属性检视栏绑定（通用 inspector 模块）：? 在卡片右上角；栏挂在目标画布 body。 */
function bindPlanInspector(){
  if(document.body.dataset.view!=='plan')return;
  bindInspector(elCanvas,{
    getInst:function(){return canvasInst},
    host:function(){return document.querySelector('#plGoals .pl-body')},
    refresh:renderPlan,
    colorOf:colorOf
  });
}

/* ================= 合并画布（2026-11-06）：分支详情内联接在选中分支之后 =================
   一张画布：根＋分支；点击分支＝其详情（Wood/探针/T3 版本组）以子树接在该分支之后，
   再点一次收起。显示规范与月视图同款（无区容器、探针内部分解 Wood 在悬浮窗、
   T3 按版本分组、探针块紫色虚线）。 */
function renderCanvas(){
  if(canvasInst&&canvasInst.getData()!==data.root){
    canvasInst.destroy();canvasInst=null;      /* 切换树后重建 */
  }
  _inlineCache=null;   /* 每轮渲染重建内联详情虚拟节点（同一轮内布局/绘制共用同一批） */
  if(!data.root){                              /* 空树引导态（§3.7） */
    closeInspector();
    elCanvas.innerHTML='<div class="pl-empty-tree">'+
      '<div class="et-icon">◌</div><div class="et-t">本领域还没有目标树</div>'+
      '<div class="et-sub">一棵树 = 一个主目标，从种下它开始规划</div>'+
      '<div class="et-btn'+(canPlant()?'':' off')+'" id="etPlant">＋ 新主目标</div>'+
      '</div>';
    var b=document.getElementById('etPlant');
    if(b)b.onclick=function(){
      if(!canPlant()){alert('全岛已满（'+TREE_CAP+' 棵）——先完成或删除一棵树再种新的');return}
      promptNewTree();
    };
    return;
  }
  if(!canvasInst){
    canvasInst=createDecomposer(elCanvas,{
      data:data.root,height:'100%',compact:true,
      /* 流式列（2026-11-18）：子卡 x＝父卡右缘＋固定间隙——长名称卡片不再把子卡列挤窄。
         卡片上限按本页 CSS（206/170）覆写，配合「?」14px 让估算不偏小。 */
      flowColumns:true,flowGap:52,cardMaxW:206,nameMaxW:170,
      pinOrigin:true,   /* 展开分支不重排整张画布（画面不动） */
      /* 2026-12-07（用户）：画布无边际可自由拖动；所有卡片都拖出屏幕时，
         屏幕边缘出一个箭头，点击把最近的卡片拉回屏幕中央。 */
      infinite:true,offscreenArrow:true,
      /* 2026-12-04（用户）：T3 下的任务按普通树排——父节点/版本框相对子卡列居中，不再贴第一张卡 */
      afterRender:function(){bindPlanInspector()},   /* 内部重绘后复位属性栏（拖拽结束等） */
      hint:'点击分支=展开/收起详情 · 点根卡=切换目标 · ＋=建分支 · 右键=对象菜单 · 拖分支/卡到月框=配月',
      hoursEditable:false,   /* P1 画布不展示工时（工时自周度域开始） */
      colOf:function(n){
        return (n.kind==='probe'&&n.parent&&n.parent.kind==='probe')?1:0;
      },
      ops:{
        /* 根＋=建分支；详情卡＋=按型建卡（探针/深拆，自动继承分配） */
        divide:function(parent){
          if(parent._vgroup||parent._vro)return null;   /* 版本组/历史版本卡＝呈现容器，不可分解 */
          if(parent===data.root){
            govBranchDialog(data.root,function(node){
              if(node)selectForDetail(node);
              else renderPlan();
            });
            return null;
          }
          var real=inlineReal(parent);
          if(!real||real.abandoned||real.closed)return null;
          /* T3 分支卡＋＝出下一版（2026-11-14）：从零/继承，新版自动成为当前版本 */
          if(real.parent===data.root&&real.gov&&real.gov.type==='T3'){
            govGoalVersionDialog(real,function(){renderPlan()});
            return null;
          }
          /* 区卡片＋：探针区（探索/方法/目标）建探针；执行区建 Wood 交付卡 */
          if(parent._zoneNode){
            if(parent._zone==='execute'){govWoodDialog(real,function(){renderPlan()});return null}
            govAddProbe(real,function(){renderPlan()});return null;
          }
          /* 探针：未落定=子探针；落定 T2=执行 Wood（自动继承分配）；落定 T4=引导顶层转化 */
          if(isProbeN(real)){
            var settled=!!(real.probe&&real.probe.settled);
            if(!settled){govAddProbe(real,function(){renderPlan()});return null}
            if(underT4(real)){
              toastPlan('T4 探针只做探索——落定后不长 Wood：回顶层画布对本分支点 ➜ 转化为 T1/T2/T3 执行分支');
              return null;
            }
            govWoodDialog(real,function(){renderPlan()},{lane:'exec'});
            return null;
          }
          /* Wood 深拆（新卡自动继承分支已确定的月/周——分配继承） */
          govWoodDialog(real,function(){renderPlan()});
          return null;
        },
        remove:function(n){
          if(n._vgroup||n._vzone||n._zoneNode||n._vro)return false;    /* 呈现容器/版本区/历史版本卡不可删 */
          var real=inlineReal(n);
          if((real.children&&real.children.length)&&
            !confirm('删除「'+real.title+'」及其全部子任务？'))return false;
          removeNode(real);
          return true;
        },
        rename:function(n,t){if(n._zoneNode||n._vro)return;renameNode(inlineReal(n),t)},
        setHours:function(n,h){if(n._vro)return;updateTask(inlineReal(n),{hours:h})},
        abandon:function(n,on){
          if(on&&!confirm('放弃「'+inlineReal(n).title+'」？\n将从今日清单、落果/落叶堆和逾期统计中移除；任务保留在树中，可随时恢复。'))return;
          updateTask(inlineReal(n),{abandoned:!!on});
          renderPlan();
        }
      },
      filter:function(n){
        if(n._inline)return true;                /* 选中分支的内联详情全部可见 */
        if(n.lvl==='month'||n.lvl==='week')return false;
        var d=depthOfNode(n);
        if(d<=1)return true;
        return false;
      },
      /* 画布合并（2026-11-06）：选中分支的内联详情直接接在该分支之后（同一张画布）。
         T4 的 spawn 子分支照常显示；区容器（探索区/执行区/双域）不再显示。 */
      virtualChildren:function(n){
        if(selBranch&&n===selBranch&&n.parent===data.root){
          n._collapsed=false;              /* 选中分支强制展开（防历史折叠吞掉内联详情） */
          /* 同一渲染轮内布局与绘制必须拿到同一批虚拟节点（否则 _y/_colX 丢失，
             详情卡全部堆在画布原点）——缓存到下一轮 renderCanvas 重建 */
          if(_inlineCache&&_inlineCache.br===n)return _inlineCache.nodes;
          var nodes=buildInlineDetail(n);
          _inlineCache={br:n,nodes:nodes};
          return nodes;
        }
        return n.children;
      },
      /* 浮动详情（2026-11-06）：一次只展开一个分支——展开分支的详情子树
         以该分支为轴上下散开，其它分支卡不移位（分支块之间不让位） */
      floatDetail:function(n){
        if(!(selBranch&&n===selBranch&&n.parent===data.root))return false;
        /* 2026-12-04（用户）：T3 的详情按普通树排——T3 父卡相对任务列居中。
           浮动详情会把父卡钉在兄弟槽位、详情只能向下让（父卡靠近画布顶时），
           19 张任务卡就会从父卡脚下开始，看着不像普通任务。 */
        if(n.gov&&n.gov.type==='T3')return false;
        return true;
      },
      canPlus:function(n){
        if(n===data.root)return true;            /* 根＋=建分支 */
        if(n._vgroup||n._vzone||n._inlineHint||n._vro)return false;
        if(n._zoneNode)return true;              /* 区卡片＋=按区建卡 */
        var real=inlineReal(n);
        if(!real||real.abandoned||real.closed)return false;
        return true;                             /* 详情卡＋=按型建卡（探针/深拆） */
      },
      /* 探针卡「＋」＝Wood / 子探针 二选一（极简入口；落定在右键菜单） */
      onPlus:function(n,el){
        var real=inlineReal(n);
        if(!real||real.kind!=='probe')return false;
        govProbeAddMenu(real,el,function(){renderPlan()});
        return true;
      },
      /* T4 分支尾箭头：点＝选 T1/T2/T3 创建执行分支（spawn，T4 保留为思考过程存储） */
      tailOf:function(n){
        if(n!==data.root&&n.parent===data.root&&n.gov&&n.gov.type==='T4'&&!n.closed)
          return {label:'➜',title:'T4 探索完成？点此回转型（T4→T1/T2/T3，本分支原地变为执行分支）'};
        return null;
      },
      onTail:function(n){govT4Spawn(n,function(){renderPlan()})},
      canAbandon:function(n){
        var real=inlineReal(n);
        return n!==data.root&&!n._vgroup&&!n._vro&&real&&!real.abandoned&&!real.closed&&
          (!(real.children&&real.children.length)||n.kind==='probe');
      },
      meta:canvasMeta,
      helpOf:helpOf,          /* 卡片右上角「?」：悬停→右侧属性检视栏 */
      colorOf:function(n){return n===data.root?null:colorOf(inlineReal(n))},
      isSelected:function(n){return !!(selected&&selected.node===n)},
      /* 未排日圆环：任务块/探针卡沿父链排不到具体某一天（与世界的红光同一个判定；超时的块只给感叹号） */
      mark:function(n){
        if(n===data.root||n._vzone||n._vgroup||n._zoneNode||n.__v)return null;
        return unschedTip(inlineReal(n));
      },
      /* 超时未改排（模块 14 / R128）：内联的排期叶给红色感叹号，悬停说明带层级——
         月超时的块从这里拖到月框改月（R129：带标记的块在出现的规划页里直接改排） */
      alert:function(n){
        if(!n._inline||n._vgroup||n._zoneNode||n._vro)return null;
        var real=inlineReal(n);
        if(!real||!isSchedCard(real))return null;
        var lv=overdueLevels(real);
        return lv.length?('排到的周期已经过了（'+overdueLabel(lv)+'）· 拖到未过期的月框即重新分配'):null;
      },
      nodeClass:function(n){
        /* 版本框＝T3 目标层，视觉上与普通任务卡区分 */
        if(n._vzone)return 'dc-vzone';
        /* 挂起分支：弱化显示（只读感，不催办） */
        var _r=inlineReal(n);
        if(_r&&_r.suspendedAt)return 'dc-suspended';
        return '';
      },
      /* 版本框内容（2026-11-14 二版）：框内从上到下列出全部版本行；
         点行＝框内选中该版本（互斥），任务块从该行引出 */
      nodeBody:function(n){
        if(!n._vzone)return null;
        var rows=(n._vrows||[]).map(function(r){
          return '<div class="vrow'+(r.cur?' cur':'')+(r.view?' vw':'')+
            (r.cur?'':' lk')+'" data-gid="'+r.ref+'" title="'+escHtml(r.goal||'')+'">'+
            '<span class="vv">v'+escHtml(r.v)+'</span>'+
            '<span class="vg">'+escHtml(r.goal||'（未填目标）')+'</span>'+
            (r.cur?'<span class="vadd" data-gid="'+r.ref+'" title="给当前版本加任务">＋</span>':'')
            +'</div>';
        }).join('');
        return '<div class="vbox-head">目标版本</div>'+
          '<div class="vrows">'+rows+'</div>';
      },
      /* 版本框的连线起点＝当前选中的版本行（任务块从那一行引出） */
      linkFromEl:function(n,c){
        if(!n._vzone||!canvasInst||!canvasInst.elOfNode)return null;
        try{
          var el=canvasInst.elOfNode(n);
          if(!el)return null;
          return el.querySelector('.vrow.vw')||el.querySelector('.vrow.cur')||null;
        }catch(e){return null}
      },
      onClick:function(n){
        if(n===data.root){
          toggleTreeMenu(canvasInst&&canvasInst.elOfNode?canvasInst.elOfNode(n):null);
          return;
        }
        if(n._vro)return;                       /* 历史版本任务卡＝只读，点不出任何操作 */
        if(n._vzone)return;                     /* 版本框：行点击由代理处理（见 bindZoneRows） */
        if(n._vgroup){
          /* 早期 Wood 组（未标版本）：点＝展开/收起 */
          if(!selBranch||selBranch!==inlineReal(n))return;
          selBranch._vlegacyOpen=!(selBranch._vlegacyOpen===true);
          renderPlan();
          return;
        }
        var real=inlineReal(n);
        if(isProbeN(real)){
          real._p1fold=!(real._p1fold===true);   /* 点探针卡＝展开/收起内联 Wood + 子探针 */
          renderPlan();
          return;
        }
        /* 一级分支卡（含 T4 spawn）：点=展开/收起其内联详情（画布合并核心交互） */
        if(n.parent===data.root||(n.parent&&n.parent.gov&&n.parent.gov.type==='T4'&&n.gov)){
          selectForDetail(n);
          return;
        }
        /* 详情里的 Wood 卡：点=折叠/展开子级（状态记真实节点，重渲染不丢） */
        if(n.children&&n.children.length){
          real._p1fold=!(real._p1fold===true);
          renderPlan();
        }
      },
      select:{},                             /* Ctrl/⌘ 多选（资格沿用 canDrag，2026-12-04） */
      drag:{
        /* 任何一级卡片都可拖到月框：分支=批量配月（未完成的跟随并重置，R130）；父级卡=整包子树配月；
           分支详情里内联的排期叶（Wood / 探针卡）=单块改月；带子任务的父任务=整包改月（2026-12-09 放开） */
        canDrag:function(n){
          if(n===data.root||n.abandoned||n.closed)return false;
          if(n._vgroup||n._vzone)return false;
          if(n._inline){
            return canDragInline(n._real);
          }
          if(n.parent===data.root)return true;
          /* T4 转化出来的执行子分支也能拖去月框 */
          return !!(n.parent&&n.parent.gov&&n.parent.gov.type==='T4'&&n.gov);
        },
        dropSelector:'#plMonthTrack .month-card',
        ghostText:function(n,mc){
          if(n._inline)return mc?(n.title+' → 改到 '+mLabel(mc.dataset.mk)):'拖到月框=把这块改到那个月';
          return mc?(n.title+' → 批量配月 '+mLabel(mc.dataset.mk)):'拖分支到月框=批量配月';
        },
        ghostListText:function(list,mc){
          return mc?(list.length+' 项 → 批量配月 '+mLabel(mc.dataset.mk)):
            (list.length+' 项 → 拖到月框=批量配月');
        },
        onDropList:function(list,mc){
          var mk=mc&&mc.dataset?mc.dataset.mk:null;
          if(!mk)return;
          var out=[],seen={};
          list.forEach(function(v){
            if(v._inline)collectInlineMonth(inlineReal(v),mk,out,seen);
            else collectBranchMonth(inlineReal(v),mk,out,seen);
          });
          if(!out.length){
            toastPlan('选中的卡没有需要配月的排期叶（已完成 / 已在 '+mLabel(mk)+' / 不符合该型的配月范围）');
            return;
          }
          var res;
          try{res=reassignList(out,'m',mk)}catch(e){toastPlan(e.message);return}
          toastPlan('批量配月 '+mLabel(mk)+'：「'+list.length+' 张卡」带走 '+res.moved+
            ' 个未完成的卡（周 / 日已重置，一步可撤销）');
          renderPlan();
        },
        onDrop:function(n,mc){
          if(n._inline){
            try{
              var r=reassignSubtree(inlineReal(n),'m',mc.dataset.mk,{self:true});
              toastPlan('已改到 '+mLabel(mc.dataset.mk)+'：「'+n.title+'」'+(r.moved?'（周 / 日已重置，一步可撤销）':'（它已经在这个月）'));
            }catch(e){toastPlan(e.message)}
            renderPlan();
            return;
          }
          batchAssignMonth(n,mc.dataset.mk);
        }
      },
      reorder:{
        canReorder:function(n){return n!==data.root&&!n._inline},
        onReorder:function(n,before,after){
          var ok=reorderSibling(n,before,after);
          if(ok)renderPlan();
          return ok;
        }
      }
    });
  } else {
    canvasInst.render();
  }
  bindZoneRows();
  bindPlanInspector();
}

/* T3 目标版本悬浮窗已删（2026-11-14 内化进树）：版本列表/出下一版/切换
   全部由树内的版本展开块与 T3 分支卡的＋承担（govGoalVersionDialog）。 */

/* 版本行点击代理（2026-11-14）：行在版本框内——点行＝互斥查看该版本的任务；
   不切换当前版本（当前版本只能靠 T3 的＋出下一版推进）。只绑一次。 */
function bindZoneRows(){
  var host=document.getElementById('plCanvas');
  if(!host||host.__zoneBound)return;
  host.__zoneBound=true;
  host.addEventListener('click',function(e){
    var t=e.target;
    /* 当前版本行的小＋：新建顶层任务并归属当前版本（goalRef） */
    var add=t&&t.closest?t.closest('.vadd'):null;
    if(add&&selBranch){
      e.stopPropagation();
      var curRef=q.t3CurrentGoal(selBranch);
      if(!curRef){toastPlan('先出 v1（T3 卡＋出下一版）再加任务');return}
      govWoodDialog(selBranch,function(){renderPlan()},{extra:{goalRef:String(curRef)}});
      return;
    }
    var row=t&&t.closest?t.closest('.vrow'):null;
    if(!row||!selBranch)return;
    var gid=row.getAttribute('data-gid');
    if(!gid)return;
    e.stopPropagation();
    var viewing=selBranch._t3view||q.t3CurrentGoal(selBranch);
    if(String(viewing)===String(gid)){
      selBranch._t3view=null;                /* 再点＝收起，回落到当前版本 */
    }else{
      selBranch._t3view=String(gid);
      var vEl=row.querySelector('.vv');
      var isCurRow=row.classList.contains('cur');
      toastPlan('查看 '+(vEl?vEl.textContent:'版本')+(isCurRow?'（当前版本）':'（历史版本·只读——当前版本不变）'));
    }
    renderPlan();
  });
}

/* 探针卡内联折叠开关（三视图共享；探针悬浮窗 probe-win 已删除） */
function isProbeN(n){return !!(n&&n.kind==='probe')}
function inlineReal(v){return v&&v._real?v._real:v}
/* 内联详情的虚拟卡（_real 为写口） */
function inlineCard(real,depth,parent){
  return {id:real.id,title:real.title,depth:depth,parent:parent,
    children:[],leaf:!(real.children&&real.children.length),
    lvl:real.lvl||'top',kind:real.kind,inc:real.inc,probe:real.probe,
    hours:real.hours||0,progress:real.progress||0,
    assignW:real.assignW,assignD:real.assignD,assignM:real.assignM,
    goalRef:real.goalRef||null,_inline:true,_real:real};
}
/* 探针子树：Wood（探索/执行）与子探针都作为探针的直接子节点 inline 展开；
   不再有悬浮窗——“探索 Wood”直接接在探针卡之后。 */
function addInlineProbeTree(vn){
  var real=vn._real;
  vn._collapsed=!!real._p1fold;              /* 探针自身展开/收起（默认展开） */
  (real.children||[]).forEach(function(c){
    if(c.abandoned||c.closed)return;
    if(c.kind==='probe'){
      var vc=inlineCard(c,vn.depth+2,vn);
      vc._collapsed=!!c._p1fold;
      vn.children.push(vc);vn.leaf=false;
      addInlineProbeTree(vc);
    }else{
      var wc=inlineCard(c,vn.depth+1,vn);    /* Wood（探索/执行）直接接在探针后 */
      wc._collapsed=!!c._p1fold;
      vn.children.push(wc);vn.leaf=false;
      addInlineWoodTree(wc);
    }
  });
}
function addInlineWoodTree(vn){
  (vn._real.children||[]).forEach(function(c){
    if(c.abandoned||c.closed)return;
    var vc=inlineCard(c,vn.depth+1,vn);
    vc._collapsed=!!c._p1fold;
    vn.children.push(vc);vn.leaf=false;
    addInlineWoodTree(vc);
  });
}
/* 选中分支的内联详情树（与月视图同款显示规范）：
   T1＝Wood；T2＝探针（探索区）＋Wood（执行区）；T3＝版本组＋Wood（早期组）；
   T4＝双域探针。无区容器（与月视图同款三要素）。 */
function buildInlineDetail(br){
  var out=[];
  var t=(br.gov&&br.gov.type)||'';
  /* 收集：区容器（T2 探索/执行、T4 方法/目标）＋直挂内容 */
  var zones=[], probes=[], woods=[];
  (br.children||[]).forEach(function(c){
    if(c.closed)return;
    if(c.abandoned&&!c.t3drop)return;   /* T3已放弃卡留在版本组里供历史查看（只读） */
    if(c.zone)zones.push(c);
    else if(c.kind==='probe')probes.push(c);
    else woods.push(c);                          /* 含遗留 spawn 子分支：以卡片呈现 */
  });
  /* T2/T4：先展开区卡片（其余逻辑与上一版一致）——
     T2＝探索区→执行区；T4＝目标探索区→方法探索区 */
  if(t==='T2'||t==='T4'){
    var order=t==='T2'?['explore','execute']:['goal','method'];
    order.forEach(function(zk){
      var z=null;
      zones.forEach(function(x){if(x.zone===zk)z=x});
      if(z)out.push(buildZoneCard(br,z));
    });
    woods.forEach(function(c){
      var vc=inlineCard(c,2,br);
      vc._collapsed=!!c._p1fold;
      out.push(vc);addInlineWoodTree(vc);
    });
    probes.forEach(function(p){
      var vc=inlineCard(p,2,br);
      out.push(vc);addInlineProbeTree(vc);
    });
    return out;
  }
  if(t==='T3'){
    /* T3：版本展开块（2026-11-14 内化进树）——互斥展开：一次只展开一个版本；
       展开旧版本＝只读查看（不切换当前版本——当前版本只能靠 T3 的＋出下一版推进）；
       旧版本的任务卡不可编辑、不可继续展开子级。 */
    var gTree=br.goalTree||{goals:{},sel:null};
    var curGoal=q.t3CurrentGoal(br);
    /* 存量修正（2026-11-14）：历史任务创建时没写 goalRef——归入当前版本（最后一个），
       否则它们无版本归属、既不可见也不可被继承复制 */
    if(curGoal)try{migrateGoalRefs(br,curGoal)}catch(e){}
    var viewGoal=br._t3view||curGoal;         /* 当前查看的版本（默认=当前版本） */
    var byRef={},legacy=[];
    woods.forEach(function(c){
      var ref=c.goalRef;
      if(ref&&gTree.goals&&gTree.goals[ref]){
        if(!byRef[ref])byRef[ref]=[];
        byRef[ref].push(c);
      }else legacy.push(c);
    });
    /* 版本框（2026-11-14 二版）：整个版本域是一个框——T3 只引一根线进框；
       框内从上到下列出全部版本行（含暂无任务的空版本）；点某行＝框内选中，
       该版本的任务块从这一行横向引出（连线起点＝版本行）。
       互斥：一次只展开一个版本；旧版本只读、任务不展开子级。 */
    var refs=Object.keys(gTree.goals||{}).sort(function(a,b){return ((gTree.goals[a].v||0)-(gTree.goals[b].v||0))});
    var viewRef=null;
    refs.forEach(function(ref){
      if(String(ref)===String(viewGoal))viewRef=ref;
    });
    if(!viewRef)viewRef=curGoal;
    var rows=refs.map(function(ref){
      var gd=gTree.goals[ref];
      var cards=byRef[ref]||[];
      return {ref:String(ref),v:gd.v||'?',goal:gd.goal||'',count:cards.length,
        cur:String(ref)===String(curGoal),view:String(ref)===String(viewRef)};
    });
    var zone={id:-(br.id||1)-999999,title:'目标版本',
      depth:2,parent:br,children:[],leaf:false,lvl:br.lvl||'top',
      _vzone:true,_vrows:rows,_vsel:String(viewRef),_vcurRef:curGoal,_inline:true,_real:br};
    /* 选中版本的任务卡＝框的子节点（普通任务卡），连线从该版本行引出 */
    var vcards=byRef[viewRef]||[];
    var vIsCur=(String(viewRef)===String(curGoal));
    vcards.forEach(function(c){
      var vc=inlineCard(c,3,zone);
      var gd=gTree.goals[viewRef];
      vc._vlabel='v'+(gd?gd.v:'?');
      if(vIsCur){
        vc._collapsed=!!c._p1fold;
        zone.children.push(vc);zone.leaf=false;
        addInlineWoodTree(vc);              /* 当前版本：照常可编辑可展开 */
      }else{
        vc._vro=true;vc.leaf=true;vc._collapsed=true;   /* 历史版本：只读、不展开子级 */
        zone.children.push(vc);zone.leaf=false;
      }
    });
    out.push(zone);
    /* 早期 Wood（未标版本）区域已删除（2026-11-14 拍板）：无归属版本的旧卡不再展示 */
    probes.forEach(function(p){
      var vc=inlineCard(p,2,br);
      out.push(vc);addInlineProbeTree(vc);
    });
    return out;
  }
  /* T1 及其他：Wood 在前、探针在后 */
  woods.forEach(function(c){
    var vc=inlineCard(c,2,br);
    vc._collapsed=!!c._p1fold;
    out.push(vc);addInlineWoodTree(vc);
  });
  probes.forEach(function(p){
    var vc=inlineCard(p,2,br);
    out.push(vc);addInlineProbeTree(vc);
  });
  return out;
}
/* 区卡片（T2 两区 / T4 双探索区）：呈现容器——内容在其下（探针含子树/执行 Wood） */
function buildZoneCard(br,z){
  var title=z.zone==='explore'?'探索区':z.zone==='execute'?'执行区':
            z.zone==='method'?'方法探索区':z.zone==='goal'?'目标探索区':z.title;
  var zn={id:-(+z.id),title:title,depth:2,parent:br,children:[],
    leaf:false,lvl:br.lvl||'top',
    _zoneNode:true,_zone:z.zone,_inline:true,_real:z};
  (z.children||[]).forEach(function(c){
    if(c.abandoned||c.closed)return;
    if(c.kind==='probe'){
      var vc=inlineCard(c,3,zn);
      zn.children.push(vc);zn.leaf=false;
      addInlineProbeTree(vc);
    }else{
      var wc=inlineCard(c,3,zn);
      wc._collapsed=!!c._p1fold;
      zn.children.push(wc);zn.leaf=false;
      addInlineWoodTree(wc);
    }
  });
  return zn;
}

/* 分支/父卡拖到月框＝批量配月（2026-11-06；2026-12-01 改为 R130 的"跟随并重置"）：
   T4 不配月；T2 只带执行区叶＋落定探针的执行 Wood＋顶层探针包；T3 只带「当前目标」下的 Wood。
   未完成的卡都跟到目标月并把周 / 日重置；已完成、已在目标月的、放弃 / 终态 / 挂起的不动。 */
function batchAssignMonth(branch,mk){
  var t=(branch.gov&&branch.gov.type)||effTypeOf(branch);
  if(t==='T4'){toastPlan('T4 无配月——探针经「落周」进 P3（R118：落定后建子分支承载执行）');return}
  /* T3 版本化目标：只把「当前目标」下的 Wood 配月——旧版本 Wood 保留在树上 */
  var curGoal=null,curV=null;
  if(t==='T3'){
    curGoal=q.t3CurrentGoal(branch);
    if(curGoal&&branch.goalTree&&branch.goalTree.goals[curGoal])curV=branch.goalTree.goals[curGoal].v;
  }
  /* 页面策略（型 × 卡型）：哪些排期叶允许跟着分支走。与改动前同一套筛选，只是"未排期才配"换成
     "未完成就跟随"（R130）；已完成、已在目标月的、放弃 / 终态 / 挂起的由原语跳过。 */
  var policy=function(l){
    if(!isSched(l)||l.zone)return false;
    /* 探针包（2026-11-18）：顶层探针（父不是探针）为配月单元；子探针随父包，其内部 Wood 各自是排期叶 */
    if(l.kind==='probe')return !isProbe(l.parent);
    /* T2 探索区例外：落定探针的执行 Wood＝真实任务——跟随分支批量落月；其余只带执行区 */
    var execOfSettled=l.wlane==='exec'&&isProbe(l.parent)&&
      !!(l.parent.probe&&l.parent.probe.settled);
    if(t==='T2'&&effZone(l)!=='execute'&&!execOfSettled)return false;
    if(t==='T3'&&curGoal)return String(l.goalRef)===curGoal;
    return true;
  };
  var res;
  try{res=reassignSubtree(branch,'m',mk,{filter:policy})}
  catch(e){toastPlan(e.message);return}
  toastPlan('已配月 '+mLabel(mk)+'：「'+branch.title+'」'+
    (res.moved?'带走了 '+res.moved+' 个未完成的卡（周 / 日已重置，一步可撤销）':'没有需要跟过去的卡')+
    (t==='T3'&&curGoal?'（当前目标 v'+(curV||'')+' 下的 Wood；旧版本保留）':''));
  renderPlan();
}

/* 批量配月的页级收集（2026-12-04，Ctrl 多选）：按 batchAssignMonth 同一套「型 × 卡型」策略，
   把所选卡片下的排期叶收进一张清单，交给 reassignList 一次写（一步撤销）。
   与单卡路径的区别只是不再按卡逐次 reassignSubtree。 */
function branchMonthPolicy(branch){
  var t=(branch.gov&&branch.gov.type)||effTypeOf(branch);
  if(t==='T4')return null;                       /* T4 无配月（R118） */
  var curGoal=null;
  if(t==='T3')curGoal=q.t3CurrentGoal(branch);
  return function(l){
    if(!isSched(l)||l.zone)return false;
    /* 探针包：顶层探针为配月单元；子探针随父包，其内部 Wood 各自是排期叶 */
    if(l.kind==='probe')return !isProbe(l.parent);
    /* T2 探索区例外：落定探针的执行 Wood＝真实任务，跟随分支批量落月；其余只带执行区 */
    var execOfSettled=l.wlane==='exec'&&isProbe(l.parent)&&
      !!(l.parent.probe&&l.parent.probe.settled);
    if(t==='T2'&&effZone(l)!=='execute'&&!execOfSettled)return false;
    if(t==='T3'&&curGoal)return String(l.goalRef)===curGoal;
    return true;
  };
}
function collectBranchMonth(branch,mk,out,seen){
  var pick=branchMonthPolicy(branch);
  if(!pick)return;
  (function w(x){
    (x.children||[]).forEach(function(c){
      if(c.abandoned||c.closed||!isActive(c))return;
      var sched=isSchedCard(c);
      if(sched&&pick(c)&&(c.progress||0)<1&&effTimeline(c).month!==mk&&!seen[c.id]){
        seen[c.id]=1;out.push(c);
      }
      if(sched&&c.kind!=='probe')return;
      w(c);
    });
  })(branch);
}
/* 内联卡可拖资格（2026-12-09 修）：父任务（带子任务的 Wood）不是 isSchedCard，
   之前被整条挡掉——用户反馈「顶层目标无法对父任务进行拖拽」。
   现在：叶子 / 探针照旧；父任务只要有未完成、算数的排期后代就允许拖，
   落点走 reassignSubtree（整包子树配月）。区容器不参与。 */
function canDragInline(r){
  if(!r||r.abandoned||r.closed||r.zone||(r.progress||0)>=1||!isActive(r))return false;
  if(isSchedCard(r))return true;
  var ok=false;
  (function w(x){
    (x.children||[]).forEach(function(c){
      if(ok||c.abandoned||c.closed||c.zone||!isActive(c))return;
      if(isSchedCard(c)&&(c.progress||0)<1){ok=true;return}
      w(c);
    });
  })(r);
  return ok;
}
/* 内联卡（Wood / 探针卡）：复刻 reassignSubtree(...,{self:true}) 的收集范围 */
function collectInlineMonth(v,mk,out,seen){
  function take(c){
    if(!isSchedCard(c)||(c.progress||0)>=1)return;
    if(effTimeline(c).month!==mk&&!seen[c.id]){seen[c.id]=1;out.push(c)}
  }
  (function w(x){
    (x.children||[]).forEach(function(c){
      if(c.abandoned||c.closed||!isActive(c))return;
      var sched=isSchedCard(c);
      if(sched)take(c);
      if(sched&&c.kind!=='probe')return;
      w(c);
    });
  })(v);
  if(v.parent&&!v.abandoned&&isActive(v))take(v);
}

/* R133 入口：右键大货轮（月轨）→ 有任务块记录过的全部月份 → 点某月进该月的月度规划页
   （过期月即历史页：按原分配存放原任务，只读）→ 再点周船进该周。与点月卡走同一条动画链。 */
function monthListMenu(x,y){
  var t0=today(),trees=getTrees(),list=q.monthsWithData(trees);
  if(!list.length){toastPlan('还没有任何任务块记录过月份');return}
  var items=list.map(function(mk){
    var s=q.periodStatement(trees,'m',mk);
    var when=mk<t0.m?'历史月 · 只读':mk===t0.m?'本月':'未来';
    return {label:mk.replace('-','年 ')+'月',hint:when+' · '+monthWeeks(mk).length+' 周 · '+s.total+' 块',
      fn:function(){enterMonthAnimated(mk)}};
  });
  govMenuAt(x,y,items,'有记录的月份 · 点选进入该月的月度规划');
}
function depthOfNode(n){var d=0;for(var x=n;x&&x.parent;x=x.parent)d++;return d}
function canvasMeta(n){
  /* 分支卡：类型徽标＋月份派生标记；内联详情卡：工时/版本/落周信息 */
  var real=inlineReal(n);
  var months=branchMonths(real);
  var dot='<span class="pl-mdot" style="background:'+colorOf(real)+'"></span>';
  var h=dot+govBadge(real);
  if(n._inline){
    if(n._vzone)
      return (n.children.length+' 个版本 · 点版本展开（一次只展开一个）');
    if(n._vgroup)
      return (n.children.length+' 项'+(n._vold?' · 早期 Wood':
        (n._vcur?(n._vview?' · 当前':' · 当前·点击展开'):(n._vview?' · 历史·只读·查看中':' · 历史·只读'))));
    if(n._zoneNode)
      return (n.children.length+' 项'+(n._zone==='execute'?' · 照 T1 管':n._zone==='explore'?' · 只探索':' · 只探针'));
    if(n.kind==='probe'){
      var pr=n.probe||{};
      var st=pr.settled?(pr.settled.outcome==='continue'?'已落定（继续）':'已落定（放弃）'):'探索中';
      var subs=0;(n.children||[]).forEach(function(c){if(c.kind==='probe')subs++});
      return st+' · 买'+(pr.buy==='goal'?'目标':'方法')+(subs?' · 子探针×'+subs:'')+odBadge(real);
    }
    if(real.t3drop){h+=' · <span style="color:var(--lx-warn,#D9A13E)">T3已放弃</span>';}
    var hrs=(n.hours||0)+'h';
    if(n._vlabel)h+=n._vlabel+' · ';
    if(n.assignD)h+=' · '+n.assignD.slice(5);
    else if(n.assignW)h+=' · '+weekLabel(n.assignW.slice(0,7),n.assignW);   /* 周归其周三所在的月，跨月周不显"第0周" */
    h=hrs+h;
    h+=odBadge(real);                              /* 超时标签（模块 14 / R128） */
    h+=attachBadge(real.id,true);
    return h;
  }
  /* 分支卡：T3 标当前目标版本（切版本后这里跟着变） */
  if(real.gov&&real.gov.type==='T3'){
    var cg=q.t3CurrentGoal(real);
    if(cg&&real.goalTree&&real.goalTree.goals[cg])
      h+='<span class="pl-vcur">v'+(real.goalTree.goals[cg].v||'?')+'</span> · ';
  }
  if(months.length)h+='<span style="color:var(--lx-accent,#8B96F8)">'+months.map(mLabel).join(' · ')+'</span>';
  else h+='<span style="color:var(--bd-text-3,#6E7689)">未配月</span>';
  /* 分支下超时的任务块数（日 / 周 / 月三级都算，derive 的 redCount）——展开详情可见带标记的块 */
  if(real.redCount)h+='<span class="od-tag" title="这个分支下有 '+real.redCount+' 个任务块排到的周期已经过了、还没改排">超时 '+real.redCount+'</span>';
  h+=attachBadge(real.id,true);
  return h;
}

function selectForDetail(n){
  /* 画布合并（2026-11-06）：选中分支＝其详情以内联子树接在该分支之后（同一张画布）；
     切换选中时旧分支自动收起（_collapsed 折叠态记真实节点）。
     〔锚定 2026-11-06〕展开/收起时**分支卡的屏幕位置不动**：先记下它的视口中心，
     重排（内容变高会导致整体重新居中）后按该点回填滚动；展开后若详情超出视口，
     先缩放到能看全分支子树，再回填——画面不跳，且全部任务/探针块都在视野内。 */
  var el0=canvasInst&&canvasInst.elOfNode?canvasInst.elOfNode(n):null;
  var r0=el0?el0.getBoundingClientRect():null;
  selected={node:n};
  if(selBranch&&selBranch!==n)selBranch._collapsed=true;
  selBranch=(selBranch===n)?null:n;
  if(selBranch)selBranch._collapsed=false;
  renderCanvas();
  if(!canvasInst)return;
  if(r0){
    anchorNode(n,r0.left+r0.width/2,r0.top+r0.height/2);
  }
}
/* 跟着果实走（世界 → 顶层目标页）：世界里锁定的果实若在这棵树的一级分支之下，
   展开该分支（连同路径上收起的卡）并定位到它的卡片；不在（根卡 / 别的树）就什么都不做。
   与手点分支是同一个入口（selectForDetail），只是多走一步定位。 */
function applyPlanLocate(){
  var real=takePendingLocate();
  if(!real||!canvasInst||!data.root)return;
  var br=topBranchOf(real);
  if(!br||br.parent!==data.root)return;
  if(br.gov&&br.gov.type==='T3'&&real.goalRef)br._t3view=String(real.goalRef);
  var changed=unfoldPath(real,br);
  if(selBranch!==br)selectForDetail(br);
  else if(changed)renderCanvas();
  revealCard(canvasInst,elCanvas,real);
}
/* 把节点中心钉回屏幕点 (px,py)——按当前实际位置做平移补偿（与布局/缩放无关） */
function anchorNode(n,px,py){
  var el=canvasInst&&canvasInst.elOfNode?canvasInst.elOfNode(n):null;
  var se=document.querySelector('#plCanvas .dc-scroll');
  if(!el||!se)return;
  var r=el.getBoundingClientRect();
  se.scrollLeft+=(r.left+r.width/2)-px;
  se.scrollTop+=(r.top+r.height/2)-py;
}
var selBranch=null;   /* 当前展开内联详情的分支 */
var _inlineCache=null;/* 内联详情虚拟节点缓存：{br,nodes}——同一渲染轮布局/绘制共用 */
/* 右键对象菜单（操作与对象绑定）：画布与下探画布共用；
   右键拖动=画布平移——位移>6px 不弹菜单。 */
var _rightDown=null;
function bindCtxMenu(){
  if(elPlan._ctxBound)return;elPlan._ctxBound=true;
  elPlan.addEventListener('pointerdown',function(e){
    if(e.button===2)_rightDown={x:e.clientX,y:e.clientY};
  },true);
  elPlan.addEventListener('contextmenu',function(e){
    var nd=e.target.closest?e.target.closest('.dc-node'):null;
    if(!nd)return;
    e.preventDefault();
    if(_rightDown&&(Math.abs(e.clientX-_rightDown.x)+Math.abs(e.clientY-_rightDown.y))>6)return;
    var n=canvasInst&&canvasInst.nodeOfEl?canvasInst.nodeOfEl(e.target):null;
    if(!n||n._vgroup||n._zoneNode||n.__v)return;
    var real=inlineReal(n);
    if(!real||real.zone)return;
    e.stopPropagation();
    govContextMenu(real,e.clientX,e.clientY,function(){renderPlan()});
  },true);
}

export function inline(el,cur,done,isN){
  var i=document.createElement('input');
  i.className='pl-input';i.value=cur;
  i.style.width=isN?'52px':'150px';
  el.textContent='';el.appendChild(i);i.focus();i.select();
  var fin=false;
  var finish=function(v){if(fin)return;fin=true;done(v)};
  i.onblur=function(){finish(i.value.trim()||cur)};
  i.onkeydown=function(e){
    if(e.key==='Enter')finish(i.value.trim()||cur);
    if(e.key==='Escape')finish(cur);
    e.stopPropagation();
  };
}
function bindPlanGlobal(){
  document.addEventListener('keydown',function(e){
    if(state.view!=='plan'||e.key!=='Escape')return;
    if(e.target.tagName==='INPUT'||e.target.tagName==='TEXTAREA')return;
    if(selected){setSelected(null);renderPlan()}
  });
}
