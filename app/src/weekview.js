import {data} from './state.js';
import {addSubtask,updateTask,updateTemp,removeNode,renameNode,assignPeriod,reassignListToDay,unassignPeriod,addTemp,removeTemp,reorderSibling,reorderTemp,setWOrder} from './mutations.js';
import {weekDays,dayLabel,today,addDays,parse,effTimeline,dayCapOf} from './calendar.js';
import {treeColorOf,getActiveTree} from './world.js';
import {allTreeRoots,getTrees} from './world-api.js';
import {escHtml} from './utils.js';
import {toast as cornerToast} from './toast.js';
import {store} from './store.js';
import * as q from './queries.js';
import {projectWeek,projectNode,realOf} from './week-projection.js';
import {markRendered as viewsMark,showView} from './router.js';
import {setDay,setWeek,onWeek} from './period.js';
import {renderTreePage} from './tree-page.js';
import {bindInspector,helpOf} from './inspector.js';
import {attachBadge} from './attachments.js';
import {govBadge, guardMut, govProbeAddMenu, govToast, odBadge, movedBadge} from './gov-ui.js';
import {depOrderWarn,isProbe,isSchedCard,isActive,unschedTip,overdueLevels,overdueLabel} from './governance.js';
import {DAY_ORDER} from './week-docks-pixel.js';
import {setWeekDockLevels,dockHitAt,setDropHover} from './ascii-sea.js';
import {takePendingLocate,revealCard,unfoldPath} from './locate.js';

/* ================= 微观规划 · 周视角 v4 =================
   与目标画布/月度详情同构的统一树画布（可复用分解模块）：
   根「本周」→ 目标分组 → 周任务（分解层级递归展开），悬停＋原地创建。
   底部 7 泡泡（波浪容量）不变：拖任务入球落日、小字条拖出移出、容量点改。
   规则：过去的周只读；分解最多两层；落日前必须有工时。 */
var wk=null;
onWeek(function(k){wk=k});   /* 外部 setWeek（period.js）写入本地查看周 */
var _cssDone=false;
var _ro=false;          /* 当前查看的周是否只读（历史周） */
var dcInst=null;        /* decomposer 实例 */
var renderedWk=null;    /* 当前画布实例对应的周（同周重建时保留视角） */
var _tempCtxClose=null; /* 周画布右键临时任务菜单的关闭器 */
var _pendingEdit=null;  /* 新建卡后要聚焦改名的真实节点（2026-12-04） */

function dayCap(dk){return dayCapOf(data.caps,dk)}

function num(v){var n=parseFloat(v);return isNaN(n)?0:Math.max(0,Math.round(n*10)/10)}
function isLeafN(n){return !(n.children&&n.children.length)}
function sumH(n){if(n.abandoned)return 0;
  return isLeafN(n)?(n.hours||0):n.children.reduce(function(s,c){return s+sumH(c)},0)}
function treeOf(n){return q.treeOf(n)}
function treeColor(n){
  if(n.lvl==='temp')return 'var(--lx-temp,#38BDF8)';
  var tr=treeOf(n);
  return tr?treeColorOf(tr):'var(--bd-text-3,#6E7689)';          // 树色变体（§3.7：同域多树可区分）
}

/* 周域深度：月度任务=0，其子=1，孙=2（分解封顶 2 层） */
function weekDepth(n){var d=0;for(var x=n;x&&x.parent&&x.lvl!=='month';x=x.parent)d++;return d}
/* 顶层目标组：周画布上直接挂在某棵目标树下的任务，共享一个组内顺序 */
function weekGroupOf(n){
  return n&&n._wkGroup&&n._wkGroup.children.indexOf(n)>=0?n._wkGroup:null;
}

/* 当日事项：落日叶子 + 补点在本日的 + 落日临时任务（容量照常计入）——口径统一于 queries */
function dayLoad(dk){return q.dayHours(allTreeRoots(),dk,data.temps)}
/* 7 座码头的堆积物 = 各日已分配工时 / 当日容量（0~10） */
function syncDockLoads(days){
  try{
    var lv=new Array(7);
    for(var wd=0;wd<7;wd++){
      var dk=days[(wd+1)%7];   /* days = 周日..周六；wd=0 周一 */
      var ld=dk?dayLoad(dk):0, cap=dk?dayCap(dk):6;
      var ratio=cap>0?ld/cap:(ld>0?ld/6:0);
      lv[DAY_ORDER[wd]]=Math.max(0,Math.min(10,Math.round(ratio*10)));
    }
    setWeekDockLevels(lv);
  }catch(e){}
}
/* 超时（模块 14 / R128）：以统一时间线为准，日 / 周 / 月三级都算；已完成、已放弃、不算数的由
   overdueLevels 排除。无任何排期 = 未排期，不算超时。 */
function odLevels(n){
  if(!isLeafN(n))return[];
  return overdueLevels(realOf(n));
}
/* 一次拖动要落日的真实排期叶（2026-12-04）：选中的可以是排期叶，也可以是任意一级容器——
   递归收虚拟子树里的排期叶（已完成 / 放弃 / 终态 / 挂起 / 无工时 / 已经在这一天的跳过，按 id 去重）。
   探针＝WOOD 分解包：内部的 Wood 按 assignProbePackage 的同一条规则并入（未自带 assignD 的跟随，
   已排日的保留原排期；子探针本身不跟随，只往下收它里面的 Wood）。 */
function collectDayLeaves(nodes,dk){
  var out=[],seen={};
  function add(r,pkg){
    if(!r||seen[r.id])return;
    if(!isSchedCard(r)||(r.progress||0)>=1||r.abandoned||r.closed)return;
    if(!pkg){
      if(!isActive(r))return;
      if(!(r.hours>0))return;                  /* 落日前必须有工时 */
    }
    if(effTimeline(r).day===dk)return;
    seen[r.id]=1;out.push(r);
  }
  function walk(v){
    var real=v&&(v._real||v);
    if(!real)return;
    if(real.kind==='probe'){
      add(real,false);
      (function wp(p){
        (p.children||[]).forEach(function(c){
          if(c.abandoned||c.closed)return;
          if(c.kind!=='probe'&&!c.assignD)add(c,true);
          wp(c);
        });
      })(real);
      return;
    }
    if(isSchedCard(real))add(real,false);
    (v.children||[]).forEach(walk);
  }
  (nodes||[]).forEach(walk);
  return out;
}
/* 历史周横幅（R133）：过期周的页面按原分配存放原任务，只读；账单纯派生（R131） */
function histBanner(weekKey){
  var s=q.periodStatement(allTreeRoots(),'w',weekKey);
  return '<div class="wk-hist" title="历史周只读（R133）：改排在当前周的页面、月度页或今日页做；原任务按原分配留在这里">'+
    '历史周 \u00b7 只读 \u00b7 完成 '+s.done+' \u00b7 超时 '+s.here+' \u00b7 已改排 '+s.moved+
    (s.abandoned?' \u00b7 已放弃 '+s.abandoned:'')+'</div>';
}
function wkLabel(k){
  var mon=parse(k);mon=addDays(mon,-3);
  var sun=addDays(mon,6);
  return (mon.getMonth()+1)+'/'+mon.getDate()+' \u2013 '+(sun.getMonth()+1)+'/'+sun.getDate();
}
/* ---------- 虚拟树：根「本周」→ 目标分组 → 叶子投影路径 ----------
   判定只看叶子（effTimeline.week）；容器只为命中叶子重建祖先路径。
   未排期临时叶子只在当前周进入「日程池」，不会复制到其它周。
   历史周（hist）：按原分配匹配——原本排在这一周的任务块都在，改排走的标 _moved（R133）。 */
function buildWeekTree(wkKey,isCur,hist){
  var vroot=projectWeek({
    roots:allTreeRoots(),temps:data.temps,wkKey:wkKey,
    includePool:isCur,hist:!!hist,
    tempTitle:'日程',poolTitle:'日程池',
    id:-1
  });
  vroot.title=wkLabel(wkKey);
  return vroot;
}
function removeFromVtree(vroot,node){
  function rec(n){
    var arr=n.children||[];
    var i=arr.indexOf(node);
    if(i>=0){arr.splice(i,1);return true}
    for(var j=0;j<arr.length;j++)if(rec(arr[j]))return true;
    return false;
  }
  rec(vroot);
  (function prune(n){
    n.children=(n.children||[]).filter(function(c){
      if(c._group)return !!(c.children&&c.children.length);
      if(c.leaf)return true;
      return !!(c.children&&c.children.length);
    });
    n.children.forEach(prune);
  })(vroot);
}

function injectCSS(){
  /* P5 样式收口：CSS 已迁 src/weekview.css，无需运行时注入 */
}

function bindWeekInspector(){
  if(document.body.dataset.view!=='week')return;
  var host=document.querySelector('#viewWeek .wk-canvas');
  var c=document.getElementById('wkCanvasArea');
  if(!host||!c)return;
  bindInspector(c,{
    getInst:function(){return dcInst},
    host:function(){return document.querySelector('#viewWeek .wk-canvas')},
    refresh:function(){renderWeek(0)}
  });
}

export function renderWeek(dir){
  viewsMark();
  injectCSS();
  if(!wk)wk=today().w;
  var el=document.getElementById('viewWeek');
  var t0=today();
  /* 跟着果实走：世界里锁定的果实有所在周 → 打开那一周（没有周就保持原样）；路径上收起的卡先展开 */
  var locate=takePendingLocate();
  if(locate){
    var lwk=effTimeline(locate).week;
    if(lwk&&lwk!==wk)setWeek(lwk);
    unfoldPath(locate);
  }
  _ro=wk<t0.w;                                  /* 过去的周只读 */
  var days=weekDays(wk);
  var isCur=wk===t0.w;
  /* 同周重建（落日/移出等刷新）时保留画布视角，避免视跳回居中 */
  var keepScroll=!!(dcInst&&renderedWk===wk);
  renderedWk=wk;
  var vroot=buildWeekTree(wk,isCur,_ro);          /* 历史周按原分配投影（R133） */
  var taskN=0,totH=0;
  vroot.children.forEach(function(g){g.children.forEach(function(t){
    if(t.abandoned)return;taskN++;totH+=sumH(t)})});

  /* 顶栏整条删除（2026-11-06）：翻周/标题/周度条/回本周/临时任务按钮一并移除，
     页面从画布开始（画布直接顶到顶部） */
  dcInst=renderTreePage({
    pageEl:el, hostId:'wkCanvasArea', oldInst:dcInst, keepScroll:keepScroll, render:renderWeek,
    canMenu:function(){return !_ro},                       /* 历史周右键只提示只读（2026-12-04） */
    onReadOnly:function(){govToast('历史周只读（R133）')},
    shell:function(){return '<div class="wk-canvas'+(dir>0?' wk-go-r':dir<0?' wk-go-l':'')+'">'+
      (_ro?histBanner(wk):'')+                     /* 历史周：只读横幅 + 账单（R131 / R133） */
      '<div class="wk-dc" id="wkCanvasArea"></div>'+
      '</div>';},
    options:{
    data:vroot,
    height:'100%',
    helpOf:helpOf,
    afterRender:function(){requestAnimationFrame(bindWeekInspector)},
    hint:vroot.children.length?'':'暂无任务——右键空白处「＋ 临时任务」，或在宏观/今日页添加任务',
    padBottom:12,    /* 日分配列在布局流内，底部只留呼吸空间 */
    hoursEditable:!_ro,
    flowColumns:true,flowGap:52,cardMaxW:214,  /* 流式列：子卡按父卡实际宽度退距（与月视图一致；本页卡上限 214） */
    onClick:function(n){
      /* 点探针卡＝展开/收起内联子树（2026-11-18 与顶层目标/月度一致，不再弹悬浮窗）；
         折叠态 _p1fold 三视图共享。探针子树里的 Wood 同样可折叠。 */
      var real=realOf(n);
      if(isProbe(real)){
        real._p1fold=!(real._p1fold===true);
        renderWeek();
        return;
      }
      if(n._p1tree&&n.children&&n.children.length){
        real._p1fold=!(real._p1fold===true);
        renderWeek();
      }
    },
    /* 子探针比父探针的 Wood 远一列（与月度一致） */
    colOf:function(n){
      return (n.kind==='probe'&&n.parent&&n.parent.kind==='probe')?1:0;
    },
    /* 探针卡「＋」＝Wood / 子探针 二选一（与顶层目标/月度同一个菜单） */
    onPlus:function(n,el){
      var real=realOf(n);
      if(!real||real.kind!=='probe')return false;
      if(_ro)return false;
      govProbeAddMenu(real,el,function(){renderWeek()});
      return true;
    },
    canPlus:function(n){
      if(_ro||n._virtualRoot||n._group)return false;
      var real=realOf(n);
      if(real.abandoned)return false;
      /* 2026-12-03（用户：周度页面的叶子节点悬浮没有＋）：R101 废除「周域只排不建」以后，往下建卡是
         四页（P1–P4）通用动词，R3 的「周内结构微切 ≤1 层」只是层级建议、不拦截。原先这里
         weekDepth>=2 与「工时 > 0」两道门槛把叶子全挡了（用户那棵树在第三层的叶子就没有＋）。撤掉。 */
      return true;   /* 探针的＋走 onPlus（Wood/子探针菜单），其余走 divide */
    },
    ops:{
      divide:function(parent,fields){
        if(_ro||parent._group||parent._virtualRoot)return null;
        var real=realOf(parent);
        var f=fields||{};
        /* 写回真节点：虚壳只负责展示，新增子级后由投影重新决定它属于哪一周 */
        var c=addSubtask(real,{title:f.title||'',hours:f.hours!=null?f.hours:2,
          lvl:real.lvl==='temp'?'temp':'week'});
        var isTemp=real.lvl==='temp';
        for(var x=parent;x&&!isTemp;x=x.parent)if(x._temp)isTemp=true;
        /* 在当前周画布上新增叶子 → 如果它没有继承到本周排期，就把新叶子排到本周；
           日程池里的临时叶子本来就在当前周可见，保持未排期，不偷偷写 assignW。 */
        var tl=effTimeline(c);
        var staysInPool=isTemp&&vroot._includePool&&!tl.day&&!tl.week;
        if(tl.week!==vroot._weekKey&&!staysInPool){
          if(isTemp)updateTemp(c.id,{assignW:vroot._weekKey});
          else assignPeriod(c,'w',vroot._weekKey,{noUndo:true});   /* 2026-12-03 修：原先传 override:!!ov，而 ov 只存在于「＋临时任务」对话框里——这里 ReferenceError（ov is not defined），点＋建子任务必抛错 */
        }
        var vc=projectNode(c,parent,(parent.depth||1)+1,
          {wkKey:vroot._weekKey,includePool:vroot._includePool,temp:isTemp});
        if(vc){
          if(parent.leaf){
            parent.leaf=false;parent.children=[];parent.progress=0;
            delete parent.makeup;delete parent.assignD;
          }
          parent.children.push(vc);
        }else{
          setTimeout(renderWeek,0);
        }
        _pendingEdit=c;
        renderWeek();
        return vc||c;
      },
      remove:function(node){
        if(_ro||node._group||node._virtualRoot)return false;
        var real=realOf(node);
        /* 只有周任务删除子树；顶层/月度任务是从本周移出，不删树 */
        if(real.lvl==='week'&&real.children&&real.children.length&&
          !confirm('删除「'+real.title+'」及其全部子任务？'))return false;
        if(real.lvl==='temp'){
          removeTemp(real.id);               /* 可撤销（R34） */
        }else if(real.lvl==='month'||real.lvl==='top'){
          guardMut(function(){unassignPeriod(real,'w')});  /* 顶层/月度任务移出本周（保留任务本身） */
        }else if(real.lvl==='week'){
          removeNode(real);                  /* 周任务=删除子树 */
        }else return false;
        removeFromVtree(vroot,node);
        setTimeout(function(){refreshDayRail();renderWeek()},0);
        return true;
      },
      rename:function(node,title){
        if(_ro||!title)return;
        var real=realOf(node);
        if(real.lvl==='temp')updateTemp(real.id,{title:title});
        else renameNode(real,title);
        node.title=title;
      },
      setHours:function(node,h){
        if(_ro)return;
        var hv=Math.max(0,h),real=realOf(node);
        if(real.lvl==='temp')updateTemp(real.id,{hours:hv});
        else if(isLeafN(real))updateTask(real,{hours:hv});
        else return;
        node.hours=hv;
        setTimeout(refreshDayRail,0);        /* 工时变化 → 波浪水位即时更新 */
      },
      abandon:function(node,on){
        if(_ro)return;
        var real=realOf(node);
        if(on&&!confirm('放弃「'+real.title+'」？\n将从今日清单、落果/落叶堆和逾期统计中移除；任务保留在树中，可随时恢复。'))return;
        updateTask(real,{abandoned:!!on});
        renderWeek();
        setTimeout(refreshDayRail,0);
      }
    },
    colorOf:function(n){return n._virtualRoot?null:treeColor(n._real||n)},
    meta:function(n){
      if(n._virtualRoot)return taskN+' 个周任务';
      if(n._group){
        if(n._temp)return '临时 \u00b7 '+(n._leafCount||n.children.length)+' 项'+
          (n._poolCount?' \u00b7 未排期 '+n._poolCount:'');
        var s=0,cnt=0;n.children.forEach(function(t){
          if(t.abandoned)return;cnt++;s+=sumH(t)});
        return cnt+'任务 \u00b7 '+Math.round(s)+'h'+attachBadge(n._real&&n._real.id,true);
      }
      var leaf=isLeafN(n);
      var real0=realOf(n);
      var gb=(n._group||n._virtualRoot)?'':govBadge(real0);
      /* 容器工时=子级汇总（自身 hours 是分解前的旧值，不再展示）；探针=投入上限 */
      var hv=leaf?(n.hours||0):sumH(n);
      var hrs=real0.kind==='probe'
        ?'<span style="color:#C9A0E8">≤'+Math.round(hv)+'h</span>'
        :(hv>0?Math.round(hv)+'h'
          :'<span style="color:var(--lx-warn,#D9A13E)">填工时</span>');
      var h=(!_ro&&leaf&&!n.abandoned&&real0.kind!=='probe')?'<span class="hz" data-role="h">'+hrs+'</span>':hrs;
      /* 落日信息只属于叶子；日期来自统一时间线（含祖先继承） */
      var tl=n._tl||effTimeline(real0);
      var day=null;
      if(leaf&&tl.day){
        day=tl.daySource==='makeup'
          ?'<span style="color:var(--lx-warn,#D9A13E)">补 '+tl.day.slice(5)+'</span>'
          :dayLabel(tl.day).split(' ')[0]+' '+tl.day.slice(8);
      }
      var body=day?(h+' \u00b7 '+day):h;
      /* 超时标签（模块 14 / R128）：当前周给"日/周/月超时"；历史周给"超时 / 已改排至 X"（R133） */
      var od=leaf?(_ro?movedBadge(real0):odBadge(real0)):'';
      return (n.abandoned?('已放弃 \u00b7 '+gb+body):gb+body)+od+attachBadge(real0.id,true);
    },
    /* 未排日圆环：任务块/探针卡沿父链排不到具体某一天（与世界的红光同一个判定；超时的块只给感叹号） */
    mark:function(n){
      if(n._virtualRoot||n._group)return null;
      return unschedTip(realOf(n));
    },
    /* 超时未改排：红色感叹号，悬停说明带层级（模块 14 / R128）；历史周只给标签，不给感叹号 */
    alert:function(n){
      if(_ro)return null;
      var lv=odLevels(n);
      return lv.length?('排到的周期已经过了（'+overdueLabel(lv)+'）· 拖到未过期的日即重新分配'):null;
    },
    canAbandon:function(n){
      var real=realOf(n);
      return !_ro&&isLeafN(real)&&real.lvl!=='temp'&&!n._virtualRoot&&!n._group;
    },
    /* Ctrl/⌘ 多选（2026-12-04）：周页画的是全部活树，任何一棵活树的卡都能入选（跨树落日：撤销快照
       按被改的树拍）。但一步撤销只有一份快照，一批只能落在一棵树里——选区限同一棵树：点到了别的树的卡，
       选区从那张重新开始（decomposer 的 select.groupOf）。临时任务不属树，和哪棵树都能同选。 */
    select:{canSelect:function(n){
      var real=realOf(n);
      if(!real)return false;
      if(real.lvl==='temp')return true;
      var tr=q.treeOf(real);
      return !!real.parent&&(tr===getActiveTree()||tr===data.root||(getTrees()||[]).indexOf(tr)>=0);
    },groupOf:function(n){
      var real=realOf(n);
      return real&&real.lvl!=='temp'&&real.parent?q.treeOf(real).id:null;
    }},
    drag:{
      canDrag:function(n){
        if(_ro||n._virtualRoot||n._group||n.abandoned||(n.progress||0)>=1)return false;   /* 已完成不可重新分配（R127） */
        var real=realOf(n);
        if(!real||real.abandoned||real.closed)return false;
        if(!real.parent&&real.lvl!=='temp')return false;   /* 树根不整包拖（一次落掉整棵树不是意图） */
        /* 2026-12-04：容器（分支/探针）也可拖——落点展开成子树里的真实排期叶（collectDayLeaves） */
        return true;
      },
      hitTest:function(px,py){
        var h=dockHitAt(px,py);
        if(!h)return null;
        var days=weekDays(wk);
        var dk=days[(h.wd+1)%7];
        return dk?{dataset:{dk:dk},_dock:h.i}:null;
      },
      onHover:function(hit){setDropHover(hit&&hit._dock!=null?'dock':null,hit?hit._dock:0);},
      ghostText:function(n,el){
        if(!(n.hours>0))return n.title+' 未填工时 · 落日前须补';
        if(!el)return n.title+' → 拖到日期列';
        var isMk=odLevels(n).length>0;
        var load=dayLoad(el.dataset.dk),cap=dayCap(el.dataset.dk);
        var full=load+(n.hours||0)>cap;
        return n.title+' → '+(isMk?'补 ':'')+dayLabel(el.dataset.dk).split(' ')[0]+' '+
          el.dataset.dk.slice(8)+(full?' ⚠超容':'');
      },
      ghostListText:function(list,el){
        return el?(list.length+' 项 → 落日 '+el.dataset.dk.slice(5)):
          (list.length+' 项 → 拖到日期列');
      },
      onDrop:function(n,el){
        if(_ro){toast('warn','过去的周只读');return}
        var dk=el.dataset.dk;if(!dk)return;
        if(dk<today().d){
          toast('warn','这一天已经过了——只能改排到未过期的日（R129）');   /* 日分配以周未超时为前提 */
          return;
        }
        var leaves=collectDayLeaves([n],dk);
        if(!leaves.length){
          if(isLeafN(n)&&!(n.hours>0))toast('warn','「'+n.title+'」未填工时 · 点击工时补填后落日');
          else toast('warn','没有可落日的排期叶（已在这一天 / 已完成 / 无工时）');
          return;
        }
        var res={moved:0,makeup:0},done=false;
        guardMut(function(){res=reassignListToDay(leaves,dk);done=true});
        if(!done)return;
        warnDepOrder(realOf(n));
        renderWeek();
        var load=dayLoad(dk),cap=dayCap(dk);
        toast(load>cap?'warn':'ok','已落日 '+dk.slice(5)+' · '+Math.round(load)+'/'+cap+'h'+
          (leaves.length>1?'（带动 '+leaves.length+' 项'+(res.makeup?' · 补点 '+res.makeup:'')+'）':''));
      },
      onDropList:function(list,el){
        if(_ro){toast('warn','过去的周只读');return}
        var dk=el.dataset.dk;if(!dk)return;
        if(dk<today().d){
          toast('warn','这一天已经过了——只能改排到未过期的日（R129）');
          return;
        }
        var leaves=collectDayLeaves(list,dk);
        if(!leaves.length){toast('warn','选中的卡没有可落日的排期叶（已在这一天 / 已完成 / 无工时）');return}
        var res={moved:0,makeup:0},done=false;
        guardMut(function(){res=reassignListToDay(leaves,dk);done=true});
        if(!done)return;
        leaves.forEach(function(r){warnDepOrder(r)});
        renderWeek();
        var load=dayLoad(dk),cap=dayCap(dk);
        toast(load>cap?'warn':'ok','已落日 '+dk.slice(5)+' · '+Math.round(load)+'/'+cap+
          'h（'+list.length+' 张卡带动 '+leaves.length+' 项'+(res.makeup?' · 补点 '+res.makeup:'')+'）');
      }
    },
    reorder:{
      canReorder:function(n){
        if(_ro||n._virtualRoot||n._group||n.abandoned)return false;
        var real=realOf(n);
        if(weekGroupOf(n))return true;          /* 目标组顶层卡片：写 wOrder */
        if(real.lvl==='temp')return true;       /* 临时任务：移动真实兄弟 */
        return !!(real.parent&&n.parent&&!n.parent._virtualRoot);
      },
      siblingsOf:function(n){
        var g=weekGroupOf(n);
        if(g)return g.children;
        return n.parent?n.parent.children:[];
      },
      onReorder:function(n,before,after){
        var real=realOf(n),bReal=before?realOf(before):null;
        if(real.lvl==='temp'){
          var moved=reorderTemp(real,bReal,after);
          if(moved)renderWeek();
          return moved;
        }
        var group=weekGroupOf(n);
        if(group){
          /* 同一顶层目标下的卡片顺序：写 wOrder，不改真实父子关系 */
          var ga=group.children;
          var gf=ga.indexOf(n);if(gf<0)return false;
          var gt=before?ga.indexOf(before):ga.length;
          if(gt<0)return false;
          if(after)gt++;
          if(gt>ga.length)gt=ga.length;
          if(gt===gf||gt===gf+1)return false;
          ga.splice(gf,1);
          if(gt>gf)gt--;
          ga.splice(gt,0,n);
          setWOrder(ga.map(function(x,i){return [x._real||x,i]}));   /* 同一顶层目标下的卡片顺序：只写 wOrder，不改真实父子关系 */
          renderWeek();
          return true;
        }
        if(bReal&&bReal.parent!==real.parent)return false;
        var ok=reorderSibling(real,bReal,after);
        if(ok)renderWeek();
        return ok;
      }
    }
    }
  });

  bindWeekInspector();

  /* 临时任务入口（2026-11-18 恢复）：右键空白处 → 浮动「＋ 临时任务」按钮。
     节点右键仍走对象菜单；探针窗/弹窗/右键菜单内不抢。 */
  if(!el.__wkTempCtx){
    el.__wkTempCtx=true;
    el.addEventListener('contextmenu',function(e){
      if(_ro)return;
      var t=e.target;
      if(!t||!t.closest)return;
      if(t.closest('.dc-node,.probe-pwin,.gv-ov,.gv-ctx'))return;
      e.preventDefault();
      tempMenu(e.clientX,e.clientY);
    });
  }
  if(locate)revealCard(dcInst,document.getElementById('wkCanvasArea'),locate);
  syncDockLoads(days);
  if(_pendingEdit){
    var _pe=_pendingEdit;_pendingEdit=null;
    if(dcInst&&dcInst.editNode)dcInst.editNode(_pe);   /* DOM 已建好，直接聚焦（不靠 rAF：后台标签页会节流） */
  }
}

/* 点码头：进入对应星期的当日视图（与旧日分配列点击同义） */
store.on('deco:day',function(d){
  try{
    var wd=d&&d.wd;
    if(wd==null||wd<0)return;
    var days=weekDays(wk||today().w);
    var dk=days[(wd+1)%7];
    if(!dk)return;
    setDay(dk);
    showView('today');
  }catch(err){}
});

/* 外部入口：月详情点周度球 → 指定选中周后进周视图（§7.0） */

/* 仅刷新泡泡（工时增删后负载变化），不动画布——视角与编辑状态不受影响 */
function refreshDayRail(){
  syncDockLoads(weekDays(wk));
}

/* R71 依赖逆序警示（警示不拦截）：落日/补点后检查所依赖节点 */
function warnDepOrder(node){
  var ids=node&&node.dependsOn;
  if(!ids||!ids.length)return;
  ids.forEach(function(id){
    var dn=findTree(id);
    if(dn&&depOrderWarn(dn,node))
      toast('warn','⚠ 依赖逆序（R71）：「'+escHtml(node.title)+'」等「'+escHtml(dn.title)+'」，却排在它前面');
  });
}
function findTree(id){
  var r=null;
  (function w(n){if(!r&&n.id===id)r=n;n.children.forEach(w)})(data.root);
  return r;
}

/* ---------- 临时任务弹窗 / toast ---------- */
/* 消息按纯文本显示（实现见 toast.js）；此前这里把消息拼进 innerHTML */
function toast(kind,msg){
  cornerToast(msg,kind);
}

/* ---------- 临时任务：右键空白处 → ＋临时任务（2026-11-18 恢复） ----------
   入口只负责把用户带到弹窗；写入仍走 mutations.addTemp（undo/持久化同源）。 */
function tempMenu(x,y){
  if(_tempCtxClose){_tempCtxClose();_tempCtxClose=null}
  var m=document.createElement('div');
  m.className='gv-ctx wk-temp-ctx';
  m.innerHTML='<div class="gv-ctx-i">＋ 临时任务<small>本周日程池</small></div>';
  document.body.appendChild(m);
  m.style.left=Math.max(8,Math.min(x,innerWidth-230))+'px';
  m.style.top=Math.max(8,Math.min(y,innerHeight-70))+'px';
  var closed=false;
  function close(){
    if(closed)return;closed=true;
    m.remove();
    document.removeEventListener('pointerdown',outside,true);
    if(_tempCtxClose===close)_tempCtxClose=null;
  }
  function outside(ev){if(!m.contains(ev.target))close()}
  document.addEventListener('pointerdown',outside,true);
  _tempCtxClose=close;
  m.querySelector('.gv-ctx-i').onclick=function(){close();tempDialog()};
}
function tempDialog(){
  if(_ro){toast('warn','历史周只读');return}
  if(!wk)wk=today().w;
  var days=weekDays(wk);
  var ov=document.createElement('div');
  ov.className='gv-ov';
  ov.innerHTML='<div class="gv-card" style="width:min(430px,92vw)">'+
    '<h4>新增临时任务 · '+escHtml(wkLabel(wk))+'</h4>'+
    '<div class="gv-sec">标题</div>'+
    '<input type="text" id="wkTmpT" placeholder="临时任务标题" autocomplete="off">'+
    '<div class="gv-sec">工时</div>'+
    '<input type="text" id="wkTmpH" inputmode="decimal" value="1">'+
    '<div class="gv-sec">落日（可选）</div>'+
    '<div class="wk-tmp-days" id="wkTmpD">'+
      '<span data-d="" class="on">不落日 · 先放日程</span>'+
      days.map(function(dk){return '<span data-d="'+dk+'">'+escHtml(dayLabel(dk))+'</span>'}).join('')+
    '</div>'+
    '<div class="gv-note">临时任务进本周「日程」组；选落日则直接进当天。之后可在周画布/今日页拖动、分解、删除。</div>'+
    '<div class="gv-btns"><button class="no">取消</button><button class="ok">添加</button></div></div>';
  document.body.appendChild(ov);
  function close(){ov.remove()}
  ov.querySelector('.no').onclick=close;
  ov.addEventListener('pointerdown',function(e){if(e.target===ov)close()});
  ov.querySelector('#wkTmpD').addEventListener('click',function(e){
    var s=e.target.closest('span');
    if(!s)return;
    ov.querySelectorAll('#wkTmpD span').forEach(function(x){x.classList.remove('on')});
    s.classList.add('on');
  });
  var input=ov.querySelector('#wkTmpT');
  input.focus();
  ov.querySelector('.ok').onclick=function(){
    var title=input.value.trim();
    if(!title){toast('warn','标题必填');input.focus();return}
    var hours=parseFloat(ov.querySelector('#wkTmpH').value);
    if(!(hours>0))hours=1;
    var day=ov.querySelector('#wkTmpD span.on').getAttribute('data-d')||null;
    addTemp({title:title,hours:hours,assignW:wk,assignD:day});
    close();
    toast('ok','临时任务已加入本周');
    renderWeek(0);
  };
}
