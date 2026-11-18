import {data} from './state.js';
import {addSubtask,updateTask,removeNode,renameNode,assignPeriod,assignProbePackage,unassignPeriod,touch,addTemp,removeTemp,reorderSibling,snapshot} from './mutations.js';
import {weekDays,dayLabel,today,addDays,parse,weekLabel,effTimeline,dayCapOf} from './calendar.js';
import {getIslands,treeColorOf} from './world.js';
import {allTreeRoots} from './world-api.js';
import {escHtml} from './utils.js';
import * as q from './queries.js';
import {projectWeek,projectNode,realOf} from './week-projection.js';
import {markRendered as viewsMark,showView} from './router.js';
import {setDay,onWeek} from './period.js';
import {renderTreePage} from './tree-page.js';
import {bindInspector,helpOf} from './inspector.js';
import {attachBadge} from './attachments.js';
import {govBadge, guardMut, lockGate, govProbeAddMenu} from './gov-ui.js';
import {depOrderWarn,isProbe} from './governance.js';
import {DAY_ORDER} from './week-docks-pixel.js';
import {setWeekDockLevels,dockHitAt,setDropHover} from './ascii-sea.js';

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
/* 逾期未重排：以统一时间线为准。有落日 → 落日早于今天；没有落日但有历史周 → 历史周。
   无任何排期 = 未排期（断梢），不算逾期。 */
function isStaleOverdue(n){
  if(!isLeafN(n)||n.progress>=1||n.abandoned)return false;
  var t0=today();
  var tl=n._tl||effTimeline(realOf(n));
  if(tl.day)return tl.day<t0.d;
  return !!tl.week&&tl.week<t0.w;
}
function wkLabel(k){
  var mon=parse(k);mon=addDays(mon,-3);
  var sun=addDays(mon,6);
  return (mon.getMonth()+1)+'/'+mon.getDate()+' \u2013 '+(sun.getMonth()+1)+'/'+sun.getDate();
}
/* ---------- 虚拟树：根「本周」→ 目标分组 → 叶子投影路径 ----------
   判定只看叶子（effTimeline.week）；容器只为命中叶子重建祖先路径。
   未排期临时叶子只在当前周进入「日程池」，不会复制到其它周。 */
function buildWeekTree(wkKey,isCur){
  var vroot=projectWeek({
    roots:allTreeRoots(),temps:data.temps,wkKey:wkKey,
    includePool:isCur,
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
  _ro=wk<t0.w;                                  /* 过去的周只读 */
  var days=weekDays(wk);
  var isCur=wk===t0.w;
  /* 同周重建（落日/移出等刷新）时保留画布视角，避免视跳回居中 */
  var keepScroll=!!(dcInst&&renderedWk===wk);
  renderedWk=wk;
  var vroot=buildWeekTree(wk,isCur);
  var taskN=0,totH=0;
  vroot.children.forEach(function(g){g.children.forEach(function(t){
    if(t.abandoned)return;taskN++;totH+=sumH(t)})});

  /* 顶栏整条删除（2026-11-06）：翻周/标题/周度条/回本周/临时任务按钮一并移除，
     页面从画布开始（画布直接顶到顶部） */
  dcInst=renderTreePage({
    pageEl:el, hostId:'wkCanvasArea', oldInst:dcInst, keepScroll:keepScroll, render:renderWeek,
    shell:function(){return '<div class="wk-canvas'+(dir>0?' wk-go-r':dir<0?' wk-go-l':'')+'">'+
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
      if(real.kind==='probe')return true;   /* 探针＋＝Wood/子探针菜单（与月度一致） */
      if(weekDepth(real)>=2)return false;
      return (isLeafN(real)?(real.hours||0):sumH(n))>0;
    },
    ops:{
      divide:function(parent,fields){
        if(_ro||parent._group||parent._virtualRoot)return null;
        var real=realOf(parent);
        var f=fields||{};
        /* R62/R63：封锁区周分解预检（建子+落周两步，先过门防半改） */
        var ov;
        if(real.lvl!=='temp'){
          var gate=lockGate(real,'周度分解');
          if(!gate.ok)return null;
          if(gate.override)ov={override:true};
        }
        /* 写回真节点：虚壳只负责展示，新增子级后由投影重新决定它属于哪一周 */
        var c=addSubtask(real,{title:f.title||'',hours:f.hours!=null?f.hours:2,
          lvl:real.lvl==='temp'?'temp':'week'},ov);
        var isTemp=real.lvl==='temp';
        for(var x=parent;x&&!isTemp;x=x.parent)if(x._temp)isTemp=true;
        /* 在当前周画布上新增叶子 → 如果它没有继承到本周排期，就把新叶子排到本周；
           日程池里的临时叶子本来就在当前周可见，保持未排期，不偷偷写 assignW。 */
        var tl=effTimeline(c);
        var staysInPool=isTemp&&vroot._includePool&&!tl.day&&!tl.week;
        if(tl.week!==vroot._weekKey&&!staysInPool){
          if(isTemp){c.assignW=vroot._weekKey;touch()}
          else assignPeriod(c,'w',vroot._weekKey,{noUndo:true,override:!!ov});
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
          guardMut(function(opts){unassignPeriod(real,'w',opts)});  /* 顶层/月度任务移出本周（保留任务本身） */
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
        if(real.lvl==='temp'){real.title=title;touch()}
        else renameNode(real,title);
        node.title=title;
      },
      setHours:function(node,h){
        if(_ro)return;
        var hv=Math.max(0,h),real=realOf(node);
        if(real.lvl==='temp'){real.hours=hv;touch()}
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
      var tip=leaf&&!n.abandoned&&n.progress<1&&!tl.day&&real0.kind!=='probe';
      if(tip)body='<span style="color:#FF6A5A">断梢</span> \u00b7 '+body;
      return (n.abandoned?('已放弃 \u00b7 '+gb+body):gb+body)+attachBadge(real0.id,true);
    },
    brokenTip:function(n){
      if(!isLeafN(n)||n.abandoned||n.progress>=1)return false;
      var tl=n._tl||effTimeline(realOf(n));
      return !tl.day;
    }, /* 未落日：断梢形态 */
    alert:function(n){return isStaleOverdue(n)},   /* 逾期未重排：红色感叹号 */
    canAbandon:function(n){
      var real=realOf(n);
      return !_ro&&isLeafN(real)&&real.lvl!=='temp'&&!n._virtualRoot&&!n._group;
    },
    drag:{
      canDrag:function(n){
        if(_ro||n._virtualRoot||n._group||n.abandoned)return false;
        /* 本周画布上的所有真实叶子都可拖到日期列；不再限 month/week */
        return isLeafN(n);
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
        var isMk=isStaleOverdue(n);
        var load=dayLoad(el.dataset.dk),cap=dayCap(el.dataset.dk);
        var full=load+(n.hours||0)>cap;
        return n.title+' → '+(isMk?'补 ':'')+dayLabel(el.dataset.dk).split(' ')[0]+' '+
          el.dataset.dk.slice(8)+(full?' ⚠超容':'');
      },
      onDrop:function(n,el){
        if(_ro){toast('warn','过去的周只读');return}
        if(!(n.hours>0)){
          toast('warn','「'+n.title+'」未填工时 · 点击工时补填后落日');
          return;
        }
        var real=realOf(n);
        var done=false;
        guardMut(function(opts){
          if(isStaleOverdue(n))updateTask(real,{makeup:el.dataset.dk},opts);
          else assignPeriod(real,'d',el.dataset.dk,opts);
          done=true;
        });
        if(!done)return;
        /* 探针＝WOOD 分解包：内部所有未排期 Wood 跟随探针落日（已排期的保留） */
        var moved=0;
        if(isProbe(real))moved=assignProbePackage(real,'d',el.dataset.dk,{noUndo:true});
        warnDepOrder(real);
        renderWeek();
        var load=dayLoad(el.dataset.dk),cap=dayCap(el.dataset.dk);
        toast(load>cap?'warn':'ok','已落日 '+el.dataset.dk.slice(5)+' · '+Math.round(load)+'/'+cap+'h'+
          (moved?'（随探针带入 '+moved+' 项内部 Wood）':''));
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
          var arr=real.parent?real.parent.children:(data.temps||[]);
          if(bReal&&bReal.parent!==real.parent)return false;
          var from=arr.indexOf(real);if(from<0)return false;
          var to=bReal?arr.indexOf(bReal):arr.length;
          if(to<0)return false;
          if(after)to++;
          if(to>arr.length)to=arr.length;
          if(to===from||to===from+1)return false;
          snapshot();
          arr.splice(from,1);
          if(to>from)to--;
          arr.splice(to,0,real);
          touch();
          renderWeek();
          return true;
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
          snapshot();
          ga.splice(gf,1);
          if(gt>gf)gt--;
          ga.splice(gt,0,n);
          ga.forEach(function(x,i){var r=x._real||x;r.wOrder=i});
          touch();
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
  syncDockLoads(days);
}

/* 点码头：进入对应星期的当日视图（与旧日分配列点击同义） */
window.addEventListener('deco-day',function(e){
  try{
    var wd=e.detail&&e.detail.wd;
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
function toast(kind,msg){
  var ICONS={ok:'var(--lx-ok,#4CC38A)',warn:'var(--lx-warn,#D9A13E)'};
  var wrap=document.querySelector('.toast-wrap');
  if(!wrap){wrap=document.createElement('div');wrap.className='toast-wrap';
    wrap.style.cssText='position:fixed;bottom:22px;right:22px;z-index:100;display:flex;flex-direction:column;gap:8px;pointer-events:none';
    document.body.appendChild(wrap)}
  var t=document.createElement('div');
  t.style.cssText='display:flex;align-items:center;gap:10px;min-width:220px;padding:10px 14px;'+
    'border-radius:8px;background:var(--lx-bg-2);border:1px solid var(--lx-line-2);'+
    'box-shadow:0 12px 40px rgba(0,0,0,.55);font-size:11.5px;color:var(--lx-text-1);pointer-events:auto';
  t.innerHTML='<i style="width:7px;height:7px;border-radius:50%;flex:none;background:'+ICONS[kind]+
    ';box-shadow:0 0 8px '+ICONS[kind]+'"></i><span>'+msg+'</span>';
  wrap.appendChild(t);
  setTimeout(function(){t.style.opacity='0';t.style.transition='opacity .24s';
    setTimeout(function(){t.remove()},260)},2400);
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
