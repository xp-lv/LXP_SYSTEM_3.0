/**
 * monthpage.js · P2 月度全任务视图（AI-DOC/3 §三）
 * 本月全部任务的全局视角：按分支分组、≤2 级呈现、底部周框轨道。
 * 进入：P1 点月卡 / 返回：月头「回顶层」。
 */
import {state,data} from './state.js';
import {markRendered as viewsMark,showView} from './router.js';
import {addSubtask,updateTask,removeNode,renameNode,assignPeriod,assignProbePackage,touch} from './mutations.js';
import {weekLabel,today} from './calendar.js';
import * as q from './queries.js';
import {effTypeOf,effZone,isBranch,isSched,isProbe,completionBlockers,underT4} from './governance.js';
import {renderTreePage} from './tree-page.js';
import {bindInspector,helpOf} from './inspector.js';
import {attachBadge} from './attachments.js';
import {govBadge, guardMut, lockGate, govToast, govAddProbe, govWoodDialog, govProbeAddMenu} from './gov-ui.js';
import {escHtml} from './utils.js';
import {getActiveIsland} from './world.js';
import {treeColorOf} from './world.js';
import {shipHitAt,setDropHover} from './ascii-sea.js';

var _mk=null;           /* 当前查看的月键 */
var _dc=null;           /* decomposer 实例 */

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
function buildMonthTree(mk){
  var root={id:-1,title:(+mk.slice(5))+'月',depth:0,parent:null,children:[],
    leaf:false,lvl:'top',_virtualRoot:true};
  if(!data.root)return root;
  /* 本月条目/探针后代的虚卡片：携带画布需要的全部字段（_real 为写口） */
  function cardOf(real,depth,parent){
    return {id:real.id,title:real.title,depth:depth,parent:parent,
      children:[],leaf:!real.children||!real.children.length,
      lvl:real.lvl||'month',
      hours:real.hours||0,progress:real.progress||0,
      kind:real.kind,inc:real.inc,probe:real.probe,zone:real.zone,
      assignW:real.assignW,assignD:real.assignD,makeup:real.makeup,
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
  q.monthPlanTree(data.root,mk).forEach(function(g){
    var br=g.branch;
    var wrap={id:br.id,title:br.title,depth:1,parent:root,children:[],
      leaf:true,lvl:br.lvl||'top',_real:br,_wrap:true,
      gov:br.gov,frozen:br.frozen,closed:br.closed,zone:br.zone};
    root.children.push(wrap);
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
          if(!byRef[ref]){byRef[ref]=[];order.push(ref)}
          byRef[ref].push(c);
        }else legacy.push(c);                   /* 早期未标版本的 Wood */
      });
      order.sort(function(a,b){return ((gTree.goals[a].v||0)-(gTree.goals[b].v||0))});
      order.forEach(function(ref){
        var gd=gTree.goals[ref];
        var vg={id:-ref,title:'v'+(gd.v||'?')+(gd.goal?' · '+gd.goal:''),
          depth:2,parent:wrap,children:[],leaf:false,lvl:br.lvl||'top',
          _vgroup:true,_vcur:(String(ref)===curGoal),_v:'v'+(gd.v||'?'),_real:br};
        wrap.children.push(vg);wrap.leaf=false;
        byRef[ref].forEach(function(c){
          var vc=cardOf(c,3,vg);
          vc._vlabel='v'+(gd.v||'?');
          vc._collapsed=!!vc._real._p2fold;
          vg.children.push(vc);vg.leaf=false;
          addWoodTree(vc);
        });
      });
      if(legacy.length){
        var lg={id:-(br.id||1)-777777,title:'早期 Wood（未标版本）',
          depth:2,parent:wrap,children:[],leaf:false,lvl:br.lvl||'top',
          _vgroup:true,_vold:true,_real:br};
        wrap.children.push(lg);wrap.leaf=false;
        legacy.forEach(function(c){
          var vc=cardOf(c,3,lg);
          vc._collapsed=!!vc._real._p2fold;
          lg.children.push(vc);lg.leaf=false;
          addWoodTree(vc);
        });
      }
    }else{
      (g.cards||[]).forEach(function(c){
        var vc=cardOf(c,2,wrap);
        vc._collapsed=!!vc._real._p2fold;
        wrap.children.push(vc);wrap.leaf=false;
        if(c.kind==='probe')addProbeTree(vc);
        else addWoodTree(vc);
      });
    }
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
function bindMonthInspector(){
  if(document.body.dataset.view!=='month')return;
  var host=document.querySelector('#viewMonth .mp-body');
  var c=document.getElementById('mpCanvas');
  if(!host||!c)return;
  bindInspector(c,{
    getInst:function(){return _dc},
    host:function(){return document.querySelector('#viewMonth .mp-body')},
    refresh:renderMonthPage
  });
  /* 右键对象菜单由 tree-page.js 统一绑定（bindNodeCtx），这里不重复挂 */
}

export function renderMonthPage(){
  viewsMark();
  css();
  var el=document.getElementById('viewMonth');
  var t0=today();
  if(!_mk)_mk=t0.m;
  var mk=_mk;
  var vroot=buildMonthTree(mk);
  /* 计数口径=本月条目（assignM 命中的卡；探针子树/分解子卡不计入标题数） */
  /* 顶栏整条删除（2026-11-06）：页面直接从画布开始（翻月/回顶层入口不再提供） */
  /* 底部文字整条删除（2026-11-07）：周度标题/提示/周云团不再显示；
     底边只留一条「海面」给货船，画布不与船重叠。 */
  _dc=renderTreePage({
    pageEl:el, hostId:'mpCanvas', oldInst:_dc, keepScroll:true, render:renderMonthPage,
    shell:function(){return '<div class="mp-body">'+
      '<div class="mp-canvas" id="mpCanvas"></div>'+
      '<div class="mp-seastrip"></div>'+
      '</div>';},
    options:{
    data:vroot,height:'100%',compact:true,
    helpOf:helpOf,
    afterRender:function(){requestAnimationFrame(bindMonthInspector)},
    hint:'三要素：分支名＋型 · Wood（可操作/点卡折叠） · ◇探针（点卡=展开/收起内联子树 · 拖入周框=落周） · 深层卡尾▸展开',
    hoursEditable:true,padBottom:12,
    depthLimit:8,                              /* 探针树往复迭代：Wood+1 列 / 子探针+2 列 */
    flowColumns:true,flowGap:52,               /* 流式列：子卡按父卡实际宽度退距——长卡不贴子卡 */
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
      if(n._virtualRoot||n.abandoned||n._wrap&&n.depth>1)return false;
      if(n._vgroup)return false;               /* 版本组＝呈现容器，不直接加卡 */
      if(n.kind==='probe')return true;         /* 探针＋=子探针／落定 Wood */
      if(n._wrap)return !!(n._real&&isBranch(n._real));   /* 分支＋=本月任务 */
      return !!n._real;                        /* Wood＋=深拆（三问定刀） */
    },
    ops:{
      divide:function(parent,f){
        var real=parent._real;
        if(!real||parent._vgroup)return null;  /* 版本组＝呈现容器，不直接加卡 */
        /* —— 探针卡＋：未落定=子探针；落定 T2=执行 Wood（自动落月）；落定 T4=拦（R124）。
              探针是封锁的合法例外（R63）——不走 lockGate 预检（会误弹"解锁越过"）。 —— */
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
        /* —— 分支＋：本月任务（结构卡——走封锁预检） —— */
        var gate=lockGate(real,'月度分解');
        if(!gate.ok)return null;
        var out=null;
        guardMut(function(opts){
          out=addSubtask(real,{title:f.title,hours:f.hours!=null?f.hours:2,
            lvl:'month'},opts);
        });
        if(out)assignPeriod(out,'m',mk,{noUndo:true});
        return out;
      },
      remove:function(node){
        if(node._vgroup)return false;          /* 版本组不可删（呈现容器） */
        if(node._real)removeNode(node._real);
        return true;
      },
      rename:function(node,t){
        if(node._vgroup)return;                /* 版本组名＝版本+目标，不可改 */
        if(node._real)renameNode(node._real,t);
      },
      setHours:function(node,h){if(node._real)updateTask(node._real,{hours:h})},
      abandon:function(node,on){
        if(node._real)updateTask(node._real,{abandoned:!!on});
      }
    },
    /* 点卡：探针＝展开/收起内联子树（与顶层目标画布一致，2026-11-18 起不再弹悬浮窗）；
       Wood＝展开/收起子级。折叠态记在真实节点上——重构虚拟树不丢。
       探针子树用 _p1fold（与顶层目标共享开关），分支 Wood 用 _p2fold。 */
    onClick:function(n){
      if(n._virtualRoot||n._wrap)return;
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
    canAbandon:function(n){return !!(n._real&&!n._wrap&&n.depth>=2&&!n._real.closed)},
    colorOf:function(n){return n._virtualRoot?null:treeColorOf(n._real||n)},
    meta:function(n){
      if(n._virtualRoot)return n.children.length+' 个分支';
      /* T3 版本组：N 项 + 当前目标标记 */
      if(n._vgroup)
        return (n.children.length?n.children.length+' 项':'（本月无 Wood）')+
          (n._vcur?' · <span style="color:var(--lx-accent,#8B96F8)">当前目标</span>':'');
      /* 分支组：卡数（本月条目） */
      if(n._wrap&&n.depth===1){
        var cards=0;
        (function cnt2(x){(x.children||[]).forEach(function(c){
          if(c._real&&c._real.assignM===mk)cards++;cnt2(c);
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
          dayInfo(n,mk)+attachBadge(n._real&&n._real.id,true);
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
      return badges+hrs+dayInfo(n,mk)+lockHtml+attachBadge(n._real?n._real.id:n.id,true);
    },
    drag:{
      /* 任何一级卡片都可拖（2026-11-06）：分支/版本组/探针/Wood——
         拖父级＝整包子树落周（组内所有可排期卡继承同一周；已落日的保留其日） */
      canDrag:function(n){
        if(n._virtualRoot||n.abandoned)return false;
        if(n._vgroup||n._temp)return true;       /* 版本组/日程池：整组落周 */
        return !!(n._real&&!n._real.abandoned&&!n._real.closed);
      },
      hitTest:function(px,py){
        var h=shipHitAt(px,py);
        return h?{dataset:{wk:h.wk},_ship:h.i}:null;
      },
      onHover:function(hit){setDropHover(hit&&hit._ship!=null?'ship':null,hit?hit._ship:0);},
      ghostText:function(n,el){
        return el?n.title+' → '+(el.dataset.wk||'')+'（整包落周·含子级）'
                 :n.title+' → 拖到周框=整包落周';
      },
      onDrop:function(n,el){
        var wk=el.dataset.wk;
        if(!wk)return;
        var moved=0;
        guardMut(function(opts){
          /* 遍历拖动卡（虚拟节点）的整棵子树：所有可排期卡继承同一周
             ——assignPeriod(w) 不清 assignD，已落日的卡保留其具体日期 */
          (function w(v){
            var real=v._real;
            if(real&&isSched(real)&&!real.abandoned&&!real.closed){
              try{assignPeriod(real,'w',wk,{noUndo:true});moved++}catch(e){}
            }
            /* 路径上的探针卡：内部未排期试探按 WOOD 包语义跟随（与拖探针卡一致） */
            if(real&&real.kind==='probe'&&v!==n)moved+=assignProbePackage(real,'w',wk,{noUndo:true});
            (v.children||[]).forEach(w);
          })(n);
          /* 探针＝WOOD 分解包：画布上不显示的内部试探也跟随落周（未排期的） */
          if(n.kind==='probe'&&n._real)moved+=assignProbePackage(n._real,'w',wk,{noUndo:true});
        });
        govToast('已落周 '+weekLabel(mk,wk)+' · 共带动 '+moved+' 项（含子级）');
        renderMonthPage();
      }
    }
    }
  });
  bindMonthInspector();
}

/* P1 月卡点击 → 进 P2 */
export function enterMonthPage(mk){
  setMonth(mk);
  showView('month');
}``