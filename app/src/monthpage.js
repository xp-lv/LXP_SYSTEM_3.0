/**
 * monthpage.js · P2 月度全任务视图（AI-DOC/3 §三）
 * 本月全部任务的全局视角：按分支分组、≤2 级呈现、底部周框轨道。
 * 进入：P1 点月卡 / 返回：月头「回顶层」。
 */
import {data} from './state.js';
import {markRendered as viewsMark,showView} from './router.js';
import {addSubtask,updateTask,removeNode,renameNode,assignPeriod,assignProbePackage,reassignList} from './mutations.js';
import {weekLabel,today,effTimeline,origTimeline} from './calendar.js';
import * as q from './queries.js';
import {isBranch,isSched,isProbe,periodOpen,completionBlockers,underT4,isSchedCard,isActive,unschedTip,overdueLevels,overdueLabel} from './governance.js';
import {renderTreePage} from './tree-page.js';
import {bindInspector,helpOf} from './inspector.js';
import {attachBadge} from './attachments.js';
import {govBadge, guardMut, govToast, govAddProbe, govWoodDialog, govProbeAddMenu, odBadge, movedBadge} from './gov-ui.js';


import {treeColorOf,getActiveTree} from './world.js';
import {allTreeRoots} from './world-api.js';
import {shipHitAt,setDropHover} from './ascii-sea.js';
import {takePendingLocate,revealCard,unfoldPath} from './locate.js';

var _mk=null;           /* 当前查看的月键 */
var _dc=null;           /* decomposer 实例 */
var _histMode=false;    /* 当前查看的是历史月（已过期）：按原分配存放原任务，只读（R133） */
var _pendingEdit=null;  /* 新建卡后要聚焦改名的真实节点（2026-12-04） */
var _menuRO='只读';      /* 右键被拦时的原因（历史月） */
/* 今日页停留期间 data.root 会被换成周虚拟树——「当前树」一律问 world 的激活树，
   不能拿 data.root 比（否则回到月页后所有卡都被当成别的树，2026-12-04）。 */
function activeTree(){return getActiveTree()||data.root}

export function setMonth(mk){if(mk)_mk=mk}
export function getMonth(){return _mk}

/* ================= CSS ================= */
var _css=false;
function css(){
  if(_css)return;_css=true;
  /* P5 样式收口：CSS 已迁 src/monthpage.css，无需运行时注入 */
}

/* ================= 虚拟树构建（本月全任务 · 含探针及其子树，2026-11-06） =================
   数据骨架来自 queries.monthPlanTree（纯函数）：
   分支(1) → 区容器(2：探索区/执行区/方法探针/目标探针) → 本月卡(3+)；
   探针卡下挂全部活跃子树（子探针＋Wood 尝试/执行，递归）——探针的内部=本月投入；
   探针块与 Wood 块由 decomposer 的 dc-probe 视觉区分（虚线紫框+◇）。 */
function buildMonthTree(mk,hist){
  _histMode=!!hist;
  var root={id:-1,title:(+mk.slice(5))+'月',depth:0,parent:null,children:[],
    leaf:false,lvl:'top',_virtualRoot:true};
  var roots=allTreeRoots();
  if(!roots.length&&data.root)roots=[data.root];
  if(!roots.length)return root;
  var multi=roots.length>1;                     /* 多棵树时才加一层目标组；单树保持原来的分支直排 */
  root._multiTree=multi;
  /* 本月条目/探针后代的虚卡片：携带画布需要的全部字段（_real 为写口）。
     历史月（R133）：卡上的落周/落日改取原分配——页面按原分配存放原任务，改排走的块仍列在这里 */
  function cardOf(real,depth,parent){
    var o=_histMode?origTimeline(real):null;
    return {id:real.id,title:real.title,depth:depth,parent:parent,
      children:[],leaf:!real.children||!real.children.length,
      lvl:real.lvl||'month',
      hours:real.hours||0,progress:real.progress||0,
      kind:real.kind,inc:real.inc,probe:real.probe,zone:real.zone,
      assignW:o?o.week:real.assignW,assignD:o?o.day:real.assignD,makeup:o?null:real.makeup,
      dependsOn:real.dependsOn,extWait:real.extWait,extWaitState:real.extWaitState,
      due:real.due,closed:real.closed,_real:real};
  }
  /* 探针树（2026-11-18 · 与顶层目标画布完全一致）：
     探针的 Wood（探索 try / 执行 exec）与子探针**全部 inline 展开**，不再弹悬浮窗——
     “探索 Wood”直接接在探针卡之后（+1 列），子探针更远一列（+2 列，往复迭代）；
     落定后子探针也不再收敛隐藏。折叠态记在真实节点的 _p1fold 上——
     与顶层目标画布共享同一个开关，两边展开状态一致。 */
  function addProbeTree(vnode){
    var real=vnode._real;
    vnode._collapsed=!!real._p1fold;
    (real.children||[]).forEach(function(c){
      if(c.abandoned||c.closed)return;
      if(c.kind==='probe'){
        var vc=cardOf(c,vnode.depth+2,vnode);
        vc._collapsed=!!c._p1fold;vc._p1tree=true;
        vnode.children.push(vc);vnode.leaf=false;
        addProbeTree(vc);
      }else{
        var wc=cardOf(c,vnode.depth+1,vnode);  /* Wood（探索/执行）直接接在探针后 */
        wc._collapsed=!!c._p1fold;wc._p1tree=true;
        vnode.children.push(wc);vnode.leaf=false;
        addProbeWoodTree(wc);
      }
    });
  }
  /* 探针子树里的 Wood 分解：同样走 _p1fold（与顶层目标共享） */
  function addProbeWoodTree(vnode){
    (vnode._real.children||[]).forEach(function(c){
      if(c.abandoned||c.closed)return;
      var vc=cardOf(c,vnode.depth+1,vnode);
      vc._collapsed=!!c._p1fold;vc._p1tree=true;
      vnode.children.push(vc);vnode.leaf=false;
      addProbeWoodTree(vc);
    });
  }
  /* Wood 子树：全部可操作（＋分解/勾选/改名/删除），点卡折叠/展开隐藏——同 T1 的 Wood */
  function addWoodTree(vnode){
    (vnode._real.children||[]).forEach(function(c){
      if(c.abandoned||c.closed)return;
      var vc=cardOf(c,vnode.depth+1,vnode);
      vc._collapsed=!!vc._real._p2fold;
      vnode.children.push(vc);vnode.leaf=false;
      addWoodTree(vc);
    });
  }
  /* 2026-12-04（用户）：本月页陈列「所有顶层目标」下的本月任务——遍历全部活树；
     多树时每棵树一个目标组（与周页的目标组同一呈现方式） */
  roots.forEach(function(treeRoot){
  var groups=q.monthPlanTree(treeRoot,mk,_histMode?{history:true}:undefined);
  if(!groups.length)return;
  var treeGroup=null;
  if(multi){
    treeGroup={id:treeRoot.id,title:treeRoot.title,depth:1,parent:root,children:[],
      leaf:false,lvl:treeRoot.lvl||'top',_group:true,_tree:true,_real:treeRoot};
    root.children.push(treeGroup);
  }
  groups.forEach(function(g){
    var br=g.branch;
    var wrap={id:br.id,title:br.title,depth:multi?2:1,parent:treeGroup||root,children:[],
      leaf:true,lvl:br.lvl||'top',_real:br,_wrap:true,
      gov:br.gov,closed:br.closed,zone:br.zone};
    (treeGroup||root).children.push(wrap);
    var isT3=!!(br.gov&&br.gov.type==='T3');
    if(isT3){
      /* T3：Wood 按目标版本分组呈现（2026-11-06，不平铺）——
         v 组标题=版本号＋目标一句话；当前目标版本组高亮；卡 meta 标 v 号；
         早期未标版本的 Wood 归入「早期 Wood」组（也不平铺） */
      var gTree=br.goalTree,curGoal=q.t3CurrentGoal(br);
      var byRef={},order=[],legacy=[];
      (g.cards||[]).forEach(function(c){
        var ref=c.goalRef;
        if(ref&&gTree&&gTree.goals&&gTree.goals[ref]){
          if(!byRef[ref])byRef[ref]=[];
          byRef[ref].push(c);
        }else legacy.push(c);                   /* 早期未标版本的 Wood */
      });
      /* 2026-12-04（用户：T3 版本下无法新建任务）：版本组按 goalTree 全量生成——本月 0 张卡的版本
         也要出组（当前版本永远看得到、点得到那个版本的「＋」）；ref 统一按字符串排序（goalTree 的键是字符串） */
      order=Object.keys((gTree&&gTree.goals)||{}).sort(function(a,b){return ((gTree.goals[a].v||0)-(gTree.goals[b].v||0))});
      order.forEach(function(ref){
        var gd=gTree.goals[ref];
        var vid=-Number(ref);
        if(!isFinite(vid))vid=-(1000000+order.indexOf(ref));
        var vg={id:vid,title:'v'+(gd.v||'?')+(gd.goal?' · '+gd.goal:''),
          depth:multi?3:2,parent:wrap,children:[],leaf:false,lvl:br.lvl||'top',
          _vgroup:true,_vcur:(String(ref)===String(curGoal)),_v:'v'+(gd.v||'?'),_ref:String(ref),_real:br};
        wrap.children.push(vg);wrap.leaf=false;
        (byRef[ref]||[]).forEach(function(c){
          var vc=cardOf(c,multi?4:3,vg);
          vc._vlabel='v'+(gd.v||'?');
          vc._collapsed=!!vc._real._p2fold;
          vg.children.push(vc);vg.leaf=false;
          addWoodTree(vc);
        });
      });
      if(legacy.length){
        var lg={id:-(br.id||1)-777777,title:'早期 Wood（未标版本）',
          depth:multi?3:2,parent:wrap,children:[],leaf:false,lvl:br.lvl||'top',
          _vgroup:true,_vold:true,_real:br};
        wrap.children.push(lg);wrap.leaf=false;
        legacy.forEach(function(c){
          var vc=cardOf(c,multi?4:3,lg);
          vc._collapsed=!!vc._real._p2fold;
          lg.children.push(vc);lg.leaf=false;
          addWoodTree(vc);
        });
      }
    }else{
      (g.cards||[]).forEach(function(c){
        var vc=cardOf(c,multi?3:2,wrap);
        vc._collapsed=!!vc._real._p2fold;
        wrap.children.push(vc);wrap.leaf=false;
        if(c.kind==='probe')addProbeTree(vc);
        else addWoodTree(vc);
      });
    }
  });
  });
  return root;
}

/* ================= 渲染 ================= */
/* 卡上的落周/落日信息（月视图信息行） */
function dayInfo(n,mk){
  if(n.assignD||n.makeup)return ' · '+(n.makeup?'补 ':'')+((n.assignD||n.makeup)+'').slice(5);
  if(n.assignW)return ' · 第'+weekLabel(mk,n.assignW).replace(/[^\d]/g,'')+'周';
  return '';
}
/* 历史月横幅（R133）：过期月的页面按原分配存放原任务，只读；账单纯派生（R131）——只盘本页呈现的这棵树 */
function histBanner(mk){
  var s=q.periodStatement(allTreeRoots(),'m',mk);
  return '<div class="mp-hist" title="历史月只读（R133）：原任务按原分配留在这里；改排在顶层页、当前月页或今日页做">'+
    (+mk.slice(5))+'月 · 历史月 · 只读 · 完成 '+s.done+' \u00b7 超时 '+s.here+' \u00b7 已改排 '+s.moved+
    (s.abandoned?' \u00b7 已放弃 '+s.abandoned:'')+'</div>';
}
function bindMonthInspector(){
  if(document.body.dataset.view!=='month')return;
  var host=document.querySelector('#viewMonth .mp-body');
  var c=document.getElementById('mpCanvas');
  if(!host||!c)return;
  bindInspector(c,{
    getInst:function(){return _dc},
    host:function(){return document.querySelector('#viewMonth .mp-body')},
    refresh:renderMonthPage,
    /* 属性栏的编辑入口（已知未知 / 探针决策记录）：历史月只读（R133，与页面其它入口一致）；
       当前月里任何一棵活树的卡都能编辑（缺省规则见 inspector.canEditDefault） */
    canEdit:function(){return !_histMode}
  });
  /* 右键对象菜单由 tree-page.js 统一绑定（bindNodeCtx），这里不重复挂 */
}

/* 多选落周共用的叶收集（2026-12-04）：画布虚拟子树里的未完成排期叶，已在这一周的 / 完成 / 放弃 /
   终态 / 挂起的跳过，按 id 去重。单卡路径也走它（语义与改动前的内联收集一致）。 */
function collectWeekLeaves(nodes,wk){
  var list=[],seen={};
  (nodes||[]).forEach(function(n){
    (function w(v){
      var real=v&&v._real;
      if(real&&isSchedCard(real)&&(real.progress||0)<1&&!real.abandoned&&!real.closed&&
         isActive(real)&&effTimeline(real).week!==wk&&!seen[real.id]){
        seen[real.id]=1;list.push(real);
      }
      (v.children||[]).forEach(w);
    })(n);
  });
  return list;
}
export function renderMonthPage(){
  viewsMark();
  css();
  var el=document.getElementById('viewMonth');
  var t0=today();
  if(!_mk)_mk=t0.m;
  /* 跟着果实走：世界里锁定的果实配了月 → 打开那个月（没有月份就保持原样）；路径上收起的卡先展开 */
  var locate=takePendingLocate();
  /* 月度页现在陈列全部活树（2026-12-04），任何树的果实都能跟过去 */
  if(locate){
    var lmk=effTimeline(locate).month;
    if(lmk&&lmk!==_mk)_mk=lmk;
    unfoldPath(locate);
  }
  var mk=_mk;
  var hist=mk<t0.m;                            /* 历史月（已过期）：只读，按原分配存放原任务（R133） */
  var vroot=buildMonthTree(mk,hist);
  /* 计数口径=本月条目（assignM 命中的卡；探针子树/分解子卡不计入标题数） */
  /* 顶栏整条删除（2026-11-06）：页面直接从画布开始（翻月/回顶层入口不再提供） */
  /* 底部文字整条删除（2026-11-07）：周度标题/提示/周云团不再显示；
     底边只留一条「海面」给货船，画布不与船重叠。 */
  _dc=renderTreePage({
    pageEl:el, hostId:'mpCanvas', oldInst:_dc, keepScroll:true, render:renderMonthPage,
    /* 右键菜单：历史月只读（R133）只提示、不写；别的树的卡照常出菜单。
       2026-12-06（用户：「月度是以本月为主题，所有任务在这里都是平级的，有平等权限」）——
       月页陈列全部活树，原先别的树的卡在这里只展示：右键 / ＋ / 建卡 / 改名 / 工时 / 删除 / 放弃
       一律拦下、提示先切树。现在和当前树的卡一样。 */
    canMenu:function(){
      if(_histMode){_menuRO='历史月只读（R133）';return false}
      return true;
    },
    onReadOnly:function(){govToast(_menuRO||'只读')},
    shell:function(){return '<div class="mp-body">'+
      (hist?histBanner(mk):'')+                 /* 历史月：只读横幅 + 账单（R131 / R133） */
      '<div class="mp-canvas" id="mpCanvas"></div>'+
      '<div class="mp-seastrip"></div>'+
      '</div>';},
    options:{
    data:vroot,height:'100%',compact:true,
    /* 2026-12-07（用户）：月度画布与顶层目标一样无边际可拖；所有任务卡都在屏幕外时
       边缘出箭头，点击把最近的卡拉回屏幕中央。 */
    infinite:true,offscreenArrow:true,
    helpOf:helpOf,
    afterRender:function(){requestAnimationFrame(bindMonthInspector)},
    hint:hist?'历史月 · 只读：原任务按原分配留在这里；改排在顶层页 / 当前月页或今日页做':
      '三要素：分支名＋型 · Wood（可操作/点卡折叠） · ◇探针（点卡=展开/收起内联子树 · 拖入周框=落周） · 深层卡尾▸展开',
    hoursEditable:!hist,padBottom:12,
    depthLimit:8,                              /* 探针树往复迭代：Wood+1 列 / 子探针+2 列 */
    flowColumns:true,flowGap:52,               /* 流式列：子卡按父卡实际宽度退距——长卡不贴子卡 */
    /* 2026-12-04（用户）：T3 版本组按普通树排——组标题/父节点相对任务卡列居中（原先贴第一张卡，
       是上一轮为「干涉」做的；用户要的是和普通任务一样的中心对称） */
    filter:function(n){return true},
    /* 探针层级距离（2026-11-06）：子探针比父探针的 Wood 远一列——
       探针的 Wood 离父探针 1 列，子探针 2 列，往复迭代（Wood 靠近、子探针更远）。 */
    /* 探针层级距离（2026-11-06）：子探针比父探针的 Wood 远一列——
       探针的 Wood 离父探针 1 列，子探针 2 列，往复迭代（Wood 靠近、子探针更远）。 */
    colOf:function(n){
      return (n.kind==='probe'&&n.parent&&n.parent.kind==='probe')?1:0;
    },
    /* T3 版本组：当前目标版本组实线高亮，历史版本/早期 Wood 虚线弱化 */
    nodeClass:function(n){
      if(n._vgroup)return n._vcur?'dc-vcur':'dc-vold';
      return '';
    },
    canPlus:function(n){
      if(_histMode||n._virtualRoot||n._group||n.abandoned)return false;   /* 历史月只读；目标组不建卡 */
      if(n._vgroup)return !_histMode;          /* 版本组＋：给这个版本建一张卡（2026-12-04） */
      if(n.kind==='probe')return true;         /* 探针＋=子探针／落定 Wood */
      if(n._wrap)return !!(n._real&&isBranch(n._real));   /* 分支＋=本月任务 */
      return !!n._real;                        /* Wood＋=深拆（三问定刀） */
    },
    ops:{
      divide:function(parent,f){
        var real=parent._real;
        if(_histMode||!real||parent._group||parent._tree)return null;
        /* 版本组＋（2026-12-04，用户：T3 版本下无法新建任务）：建一张本月任务卡并标上这个版本 */
        if(parent._vgroup){
          var vout=null;
          guardMut(function(){
            vout=addSubtask(real,{title:f.title||'',hours:f.hours!=null?f.hours:2,lvl:'month'});
            if(vout&&parent._ref)vout.goalRef=parent._ref;
          });
          if(vout)assignPeriod(vout,'m',mk,{noUndo:true});
          if(vout){_pendingEdit=vout;renderMonthPage()}
          return vout;
        }
        /* —— 探针卡＋：未落定=子探针；落定 T2=执行 Wood（自动落月）；落定 T4=拦（R124）。 —— */
        if(isProbe(real)){
          var settled=!!(real.probe&&real.probe.settled);
          if(!settled){
            govAddProbe(real,function(){renderMonthPage()});   /* 子探针——探针内部，不落月 */
            return null;
          }
          if(underT4(real)){
            govToast('T4 探针只做探索——落定后不长 Wood：回顶层画布对本分支点 ➜ 转化为 T1/T2/T3 执行分支');
            return null;
          }
          govWoodDialog(real,function(){
            (real.children||[]).forEach(function(wd){
              if(wd.kind!=='probe'&&wd.wlane==='exec'&&!wd.abandoned&&wd.assignM!==mk){
                try{assignPeriod(wd,'m',mk,{noUndo:true})}catch(e){}
              }
            });
            renderMonthPage();
          },{lane:'exec'});
          return null;
        }
        /* —— Wood 卡＋：深拆（三问定刀），新卡自动落本月（同父卡月份） —— */
        if(parent.depth>=2&&!parent._wrap){
          var before={};
          (real.children||[]).forEach(function(c){before[c.id]=1});
          govWoodDialog(real,function(){
            (real.children||[]).forEach(function(c){
              if(!before[c.id]&&!c.abandoned&&c.assignM!==mk){
                try{assignPeriod(c,'m',mk,{noUndo:true})}catch(e){}
              }
            });
            renderMonthPage();
          });
          return null;
        }
        /* —— 分支＋：本月任务（结构卡） —— */
        var out=null;
        guardMut(function(){
          out=addSubtask(real,{title:f.title,hours:f.hours!=null?f.hours:2,
            lvl:'month'});
        });
        if(out)assignPeriod(out,'m',mk,{noUndo:true});
        if(out){_pendingEdit=out;renderMonthPage()}
        return out;
      },
      remove:function(node){
        if(_histMode){govToast('历史月只读（R133）');return false}   /* 历史月不可删 */
        if(node._group||node._tree||node._vgroup)return false;        /* 呈现容器不可删 */
        if(node._real)removeNode(node._real);
        return true;
      },
      rename:function(node,t){
        if(_histMode||node._group||node._vgroup)return;     /* 历史月只读；版本组名＝版本+目标，不可改 */
        if(node._real)renameNode(node._real,t);
      },
      setHours:function(node,h){
        if(_histMode){govToast('历史月只读（R133）');return}
        if(node._real)updateTask(node._real,{hours:h});
      },
      abandon:function(node,on){
        if(_histMode){govToast('历史月只读（R133）');return}
        if(node._real)updateTask(node._real,{abandoned:!!on});
      }
    },
    /* 点卡：探针＝展开/收起内联子树（与顶层目标画布一致，2026-11-18 起不再弹悬浮窗）；
       Wood＝展开/收起子级。折叠态记在真实节点上——重构虚拟树不丢。
       探针子树用 _p1fold（与顶层目标共享开关），分支 Wood 用 _p2fold。 */
    onClick:function(n){
      if(n._virtualRoot||n._wrap||n._vgroup||n._group)return;   /* 呈现容器不响应点卡（版本组/目标组） */
      if(n.kind==='probe'&&n._real){
        n._real._p1fold=!(n._real._p1fold===true);
        renderMonthPage();
        return;
      }
      if(!(n&&n.children&&n.children.length))return;
      var r=n._real;
      if(n._p1tree)r._p1fold=!(r._p1fold===true);
      else r._p2fold=!(r._p2fold===true);
      renderMonthPage();
    },
    /* 探针卡「＋」＝Wood / 子探针 二选一（与顶层目标画布同一个菜单） */
    onPlus:function(n,el){
      var real=n._real;
      if(!real||real.kind!=='probe')return false;
      govProbeAddMenu(real,el,renderMonthPage);
      return true;
    },
    canAbandon:function(n){return !_histMode&&!!(n._real&&!n._wrap&&!n._group&&!n._real.closed)},
    /* 未排日圆环：任务块/探针卡沿父链排不到具体某一天（与世界的红光同一个判定；超时的块只给感叹号） */
    mark:function(n){
      if(n._virtualRoot||n._vgroup||n._group)return null;
      return unschedTip(n._real);
    },
    /* 超时未改排：红色感叹号，悬停说明带层级（模块 14 / R128）；历史月只给标签不给感叹号 */
    alert:function(n){
      if(_histMode||n._virtualRoot||n._vgroup||n._group||n._wrap)return null;
      var r=n._real,lv=r?overdueLevels(r):[];
      return lv.length?('排到的周期已经过了（'+overdueLabel(lv)+'）· 拖到未过期的周即重新分配'):null;
    },
    colorOf:function(n){return n._virtualRoot?null:treeColorOf(n._real||n)},
    meta:function(n){
      if(n._virtualRoot)return n._multiTree?n.children.length+' 棵树':n.children.length+' 个分支';
      /* 目标组（多树）：本月条目数 + 工时 + 当前树标记 */
      if(n._group&&n._tree){
        var cnt=0,hrs=0;
        (function cw(x){(x.children||[]).forEach(function(c){
          if(c._real&&isSchedCard(c._real)&&(_histMode?origTimeline(c._real).month:c._real.assignM)===mk){
            cnt++;hrs+=c._real.hours||0;
          }
          cw(c);
        })})(n);
        return (String(n._real.id)===String(activeTree()&&activeTree().id)?
          '<span style="color:var(--lx-accent,#8B96F8)">当前</span> · ':'')+
          (cnt?cnt+' 项':'（本月无任务）')+(hrs?' · '+Math.round(hrs)+'h':'');
      }
      /* T3 版本组：N 项 + 当前目标标记 */
      if(n._vgroup)
        return (n.children.length?n.children.length+' 项':'（本月无 Wood）')+
          (n._vcur?' · <span style="color:var(--lx-accent,#8B96F8)">当前目标</span>':'');
      /* 超时标签（模块 14 / R128）：当前月给"周超时·日超时"等；历史月给"超时 / 已改排至 X"（R133） */
      var od=(!n._wrap&&n._real&&isSchedCard(n._real))?(_histMode?movedBadge(n._real):odBadge(n._real)):'';
      /* 分支组：卡数（本月条目）——历史月按原分配数 */
      if(n._wrap){
        var cards=0;
        (function cnt2(x){(x.children||[]).forEach(function(c){
          if(c._real&&(_histMode?origTimeline(c._real).month:c._real.assignM)===mk)cards++;cnt2(c);
        })})(n);
        return govBadge(n._real)+(cards?cards+' 项':'（空壳——去顶层分解）')+attachBadge(n._real&&n._real.id,true);
      }
      /* 探针卡：◇ 买向 · 落定态 · 子探针/Wood 计数（子树 inline 在卡后，点卡收起/展开） */
      if(n.kind==='probe'&&n._real){
        var pr=n._real.probe||{};
        var st=pr.settled?(pr.settled.outcome==='continue'?'已落定（继续）':'已落定（放弃）'):'探索中';
        var subs=0,woods=0;
        (n._real.children||[]).forEach(function(c){
          if(c.abandoned)return;
          if(c.kind==='probe')subs++;
          else woods++;
        });
        return '买'+(pr.buy==='goal'?'目标':'方法')+' · '+st+
          (subs?' · 子探针×'+subs:'')+
          (woods?' · Wood×'+woods:'')+
          dayInfo(n,mk)+od+attachBadge(n._real&&n._real.id,true);
      }
      /* Wood / 增量 / 任务卡 */
      var hrs=(n.hours||0)+'h';
      var badges=(n.kind==='increment'?'◆':'');
      if(n._vlabel)badges='<span style="color:var(--lx-accent,#8B96F8)">'+n._vlabel+'</span> · '+badges;
      var lockHtml='';
      if(n._real){
        var bs=completionBlockers(n._real);
        if(bs.length)lockHtml=' <span style="color:var(--lx-warn,#D9A13E);font-size:9px">🔒'+bs.length+'</span>';
      }
      return badges+hrs+dayInfo(n,mk)+lockHtml+od+attachBadge(n._real?n._real.id:n.id,true);
    },
    /* Ctrl/⌘ 多选（2026-12-04；2026-12-06 跟着拖拽放开到全部活树）：月页陈列全部活树，任何一棵树的卡都能入选
       （资格沿用 canDrag）。一步撤销只有一份快照，一批只能落在一棵树里——选区限同一棵树：点到了别的树的卡，
       选区从那张重新开始（decomposer 的 select.groupOf；撤销快照按被改的树拍，见 mutations.pushUndo）。 */
    select:{
      groupOf:function(n){var real=n._real;return real&&real.parent?q.treeOf(real).id:null}
    },
    drag:{
      /* 任何一级卡片都可拖（2026-11-06）：分支/版本组/探针/Wood——
         拖父级＝整包子树跟随（R130）：画布上这棵虚拟子树里未完成的排期叶都改到这一周并重置
         （原来的日作废，在新周重排）；已完成的、已经在这一周的不动。历史月只读。
         2026-12-06（用户：「不同的任务树上的任务都是等价的，因此月度任务中所有任务都应该能够被拖动」）：
         别的树的卡也能拖。月页陈列全部活树，原先别的树只展示、要先用树切换器切过去才能拖。
         落周走 reassignList——排期原语对任何活树开放，撤销快照按被改的树拍，不切当前树。
         仍然拖不了的只有规则本身拦下的：已完成（R127）、放弃 / 终态分支、历史月（R133）、目标组标题。 */
      canDrag:function(n){
        if(_histMode||n._virtualRoot||n._group||n.abandoned||(n.progress||0)>=1)return false;   /* R127 / R133 */
        var real=n._real;
        if(n._vgroup||n._temp)return true;       /* 版本组/日程池：整组落周 */
        return !!(real&&!real.abandoned&&!real.closed);
      },
      hitTest:function(px,py){
        var h=shipHitAt(px,py);
        return h?{dataset:{wk:h.wk},_ship:h.i}:null;
      },
      onHover:function(hit){setDropHover(hit&&hit._ship!=null?'ship':null,hit?hit._ship:0);},
      ghostText:function(n,el){
        return el?n.title+' → '+(el.dataset.wk||'')+'（未完成的跟随并重置）'
                 :n.title+' → 拖到周框=整包落周';
      },
      ghostListText:function(list,el){
        return el?(list.length+' 项 → 落周 '+(el.dataset.wk||'')):
          (list.length+' 项 → 拖到周框=批量落周');
      },
      onDrop:function(n,el){
        var wk=el.dataset.wk;
        if(!wk)return;
        if(!periodOpen('w',wk)){govToast('该周已过期，不能排入（R129）——改排到未过期的周');return}
        /* 只带走画布上这棵虚拟子树里的未完成排期叶（别的月的卡不在画布上，不动）。
           周分配以月未超时为前提、已完成不可改排、原分配冻结、下级重置——都在原语里（R127–R130）。 */
        var list=collectWeekLeaves([n],wk);
        if(!list.length){govToast('没有可改到该周的排期叶（已在该周 / 已完成 / 无工时）');return}
        var res={moved:0};
        if(!guardMut(function(){res=reassignList(list,'w',wk)}))return;
        govToast('已落周 '+weekLabel(mk,wk)+' · 共带动 '+res.moved+' 项（未完成的跟随并重置）');
        renderMonthPage();
      },
      onDropList:function(nodes,el){
        var wk=el.dataset.wk;
        if(!wk)return;
        if(!periodOpen('w',wk)){govToast('该周已过期，不能排入（R129）——改排到未过期的周');return}
        var list=collectWeekLeaves(nodes,wk);
        if(!list.length){govToast('选中的卡没有需要改到这一周的排期叶（已在这一周 / 已完成）');return}
        var res={moved:0};
        if(!guardMut(function(){res=reassignList(list,'w',wk)}))return;
        govToast('已落周 '+weekLabel(mk,wk)+' · '+nodes.length+' 张卡带动 '+res.moved+' 项（未完成的跟随并重置）');
        renderMonthPage();
      }
    }
    }
  });
  bindMonthInspector();
  if(locate)revealCard(_dc,document.getElementById('mpCanvas'),locate);
  if(_pendingEdit){
    var _pe=_pendingEdit;_pendingEdit=null;
    if(_dc&&_dc.editNode)_dc.editNode(_pe);           /* DOM 已建好，直接聚焦（不靠 rAF：后台标签页会节流） */
  }
}

/* P1 月卡点击 → 进 P2 */
export function enterMonthPage(mk){
  setMonth(mk);
  showView('month');
}``