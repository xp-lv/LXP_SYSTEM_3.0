/**
 * inspector.js · 任务块属性检视栏（2026-11-18）
 * ------------------------------------------------------------
 * 通用版：planner（目标画布）/ monthpage（月度）/ weekview（周度）共用。
 * 交互：卡片悬停 → 右上角「?」；悬停/点击「?」→ 右侧档案纸检视栏；
 *       高度随内容、底部渐隐、点栏外/×/Esc 收起。
 * 内容：分支=判型证据+已知未知+编排+排期；任务/探针=执行属性。
 * 写入：已知未知/探针决策记录仍经 gov-ui 的对话框 → mutations；
 *       不在活树里的节点（临时任务等）只读，不显示编辑入口；历史月由月页传 canEdit 关掉编辑入口。
 *       （2026-12-06 前：非当前树只读——现在周 / 月页上任何一棵活树的卡权限相同。）
 */
import {data} from './state.js';
import {escHtml} from './utils.js';
import * as q from './queries.js';
import {effTimeline,weekLabel,today,origTimeline} from './calendar.js';
import {isProbe,probeUnsettled,branchMonths,effTypeOf,effZone,overdueLevels,overdueLabel} from './governance.js';
import {govUnknownsDialog,govProbeDecisionDialog} from './gov-ui.js';
import {nodeInWorld,treeColorOf,getTrees} from './world-api.js';
import {attachmentsFor,formatSize,paperStatus,ensureSummary,attachmentOpenTarget} from './attachments.js';
import {createNoteFlow,readNote,renderMarkdown,copyText,openNoteViewer} from './notes.js';
import {numberOf} from './numbering.js';

var railEl=null, openNode=null, currentOpts=null;
/* 新建笔记后，附件清单刷新会触发整页重绘、检视栏重建；用一个小时间窗让重建后的
   <details> 仍然自动展开，而不是刚打开就被重绘收起来。 */
var noteAutoOpen=null;

function realOf(v){return v&&v._real?v._real:v}
function treeRootOf(n){for(var x=n;x;x=x.parent)if(!x.parent)return x;return n}
function isTreeRoot(real){return !!real&&real.lvl!=='temp'&&!real.parent}
function mLabel(mk){return (+String(mk).slice(5))+'月'}
function findNode(id){
  var hit=null;
  try{hit=nodeInWorld(id)}catch(e){}
  if(hit)return hit;
  if(data.root)(function w(n){if(n.id===id)hit=n;(n.children||[]).forEach(w)})(data.root);
  return hit;
}
function defaultColor(real){
  try{var c=treeColorOf(treeRootOf(real));if(c)return c}catch(e){}
  return 'var(--lx-accent,#8B96F8)';
}
/* 可编辑＝节点在一棵活树里（当前树，或别的活树）。2026-12-06：周 / 月页画的是全部活树，不同树上的任务
   权限相同——原先只有当前树能编辑，别的树只读。临时任务 / 已归档的树只读。 */
function canEditDefault(real){
  if(!real)return false;
  var tr=q.treeOf(real);
  if(tr===data.root)return true;
  try{return (getTrees()||[]).indexOf(tr)>=0}catch(e){return false}
}

/* 哪些卡出「?」：真实节点；版本框/版本组/历史只读卡/虚拟分隔卡/无 real 的组不出。 */
export function helpOf(n){
  if(!n||n.__v||n._virtualRoot)return false;
  if(n._vzone||n._vgroup||n._vro||n._inlineHint)return false;
  if((n._group||n._temp)&&!n._real)return false;
  var real=realOf(n);
  if(!real||real._virtual||real._virtualRoot)return false;
  return true;
}

/* ================= 栏壳与开关 ================= */
function ensureRail(host){
  if(!railEl){
    railEl=document.createElement('aside');
    railEl.id='plInspector';
    railEl.className='pl-inspector';
    railEl.hidden=true;
    railEl.setAttribute('aria-label','任务属性');
    railEl.addEventListener('click',function(e){
      var t=e.target;
      if(t.closest&&t.closest('.pi-close')){closeInspector();return}
      var cp=t.closest&&t.closest('[data-pi-copy]');
      if(cp){
        var raw=cp.getAttribute('data-pi-copy')||'';
        try{
          if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(raw);
        }catch(err){}
        cp.textContent='已复制';
        setTimeout(function(){cp.textContent='复制'},1200);
        return;
      }
      if(t.closest&&t.closest('[data-pi-edit="unknowns"]')&&openNode){
        govUnknownsDialog(openNode,refreshOpen);
        return;
      }
      if(t.closest&&t.closest('[data-pi-edit="decision"]')&&openNode){
        govProbeDecisionDialog(openNode,refreshOpen);
        return;
      }
      if(t.closest&&t.closest('[data-pi-attach="refresh"]')&&openNode){
        ensureSummary(true);
        hydrateAttachments(openNode,railEl,currentOpts);
        return;
      }
      var ncp=t.closest&&t.closest('[data-note-copy]');
      if(ncp&&openNode){
        var nwrap=ncp.closest('[data-note-for]');
        var npath=(nwrap&&nwrap.__notePath)||'';
        if(!npath)return;
        copyText(npath).then(function(ok){
          ncp.textContent=ok?'已复制':'复制失败';
          setTimeout(function(){if(ncp.isConnected)ncp.textContent='复制路径'},1200);
        });
        return;
      }
      var nvw=t.closest&&t.closest('[data-note-view]');
      if(nvw&&openNode){
        openNoteViewer(openNode);
        return;
      }
      var nb=t.closest&&t.closest('[data-note-new]');
      if(nb&&openNode){
        if(nb.disabled)return;
        var node=openNode;
        nb.disabled=true;
        nb.textContent='创建中…';
        noteAutoOpen={id:String(node.id),until:Date.now()+5000};
        createNoteFlow(node,{
          onDone:function(){
            if(openNode!==node)return;
            return hydrateAttachments(node,railEl,currentOpts);
          },
          onFail:function(){
            if(openNode===node){nb.disabled=false;nb.textContent='＋ 新建笔记'}
          },
        });
        return;
      }
    });
  }
  if(host&&railEl.parentNode!==host)host.appendChild(railEl);
  return railEl;
}
function refreshOpen(){
  if(currentOpts&&currentOpts.refresh)currentOpts.refresh();
}
export function closeInspector(){
  openNode=null;
  if(railEl){railEl.hidden=true;railEl.innerHTML=''}
  document.querySelectorAll('.dc-node.rail-on').forEach(function(x){x.classList.remove('rail-on')});
}
function markCard(cardEl){
  document.querySelectorAll('.dc-node.rail-on').forEach(function(x){x.classList.remove('rail-on')});
  if(cardEl)cardEl.classList.add('rail-on');
}
function setColor(real,opts){
  if(!railEl)return;
  var c=opts&&opts.colorOf?opts.colorOf(real):defaultColor(real);
  try{railEl.style.setProperty('--pi-c',c||'var(--lx-accent,#8B96F8)')}catch(e){}
}
function openInspector(real,cardEl,opts){
  if(!real)return;
  var host=opts&&opts.host?opts.host():null;
  if(!host)return;
  openNode=real;
  currentOpts=opts;
  var el=ensureRail(host);
  el.hidden=false;
  setColor(real,opts);
  el.innerHTML=inspectorHTML(real,opts);
  hydrateAttachments(real,el,opts);
  markCard(cardEl);
}
function openFromHelp(h,opts){
  var inst=opts&&opts.getInst?opts.getInst():null;
  var n=inst&&inst.nodeOfEl?inst.nodeOfEl(h):null;
  var real=realOf(n);
  if(real)openInspector(real,h.closest('.dc-node'),opts);
}

/**
 * 每个视图在每次 decomposer 渲染后调用：
 * opts = {getInst, host, refresh, colorOf?}
 *  - getInst: live getter → decomposer 实例
 *  - host:    live getter → 栏的挂载容器（不会被 decomposer.innerHTML 清掉）
 *  - refresh: 编辑保存后整页重绘（plan/month/week 各自的 render）
 */
export function bindInspector(container,opts){
  if(!container||!opts)return;
  currentOpts=opts;
  container.querySelectorAll('.n-help').forEach(function(h){
    if(h.__piBound)return;
    h.__piBound=true;
    h.addEventListener('pointerenter',function(e){e.stopPropagation();openFromHelp(h,opts)});
    h.addEventListener('pointerdown',function(e){e.stopPropagation()});
    h.addEventListener('click',function(e){e.stopPropagation();openFromHelp(h,opts)});
  });
  if(!openNode)return;
  var inst=opts.getInst?opts.getInst():null;
  if(!inst)return;                         /* 初次 create 时实例尚未回填；after-return 的 bind 再判 */
  var found=null;
  container.querySelectorAll('.n-help').forEach(function(h){
    var n=inst.nodeOfEl?inst.nodeOfEl(h):null;
    if(n&&realOf(n)===openNode)found=h.closest('.dc-node');
  });
  if(!found){closeInspector();return}
  var host=opts.host?opts.host():null;
  if(host)ensureRail(host);
  markCard(found);
  if(railEl){
    setColor(openNode,opts);
    railEl.innerHTML=inspectorHTML(openNode,opts);
    hydrateAttachments(openNode,railEl,opts);
  }
}

/* 点栏外收起（? 触发器、编辑弹窗、右键菜单除外）；Esc 关闭 */
document.addEventListener('pointerdown',function(e){
  if(!openNode||!railEl||railEl.hidden)return;
  var t=e.target;
  if(!t||!t.closest)return;
  if(railEl.contains(t))return;
  if(t.closest('.n-help,.gv-ov,.gv-ctx'))return;
  closeInspector();
},true);
document.addEventListener('keydown',function(e){
  if(e.key!=='Escape'||!openNode)return;
  if(document.querySelector('.gv-ov'))return;
  closeInspector();
},true);

/* ================= 内容 ================= */
function piDate(ts){
  if(!ts)return'';
  var d=new Date(ts);
  if(isNaN(d.getTime()))return'';
  return (d.getMonth()+1)+'-'+String(d.getDate()).padStart(2,'0');
}
function piTick(on){return on?'<em class="ok">✓</em>':'<em class="dim">○</em>'}
function piKV(k,v){return '<div class="pi-kv"><span>'+k+'</span><div>'+v+'</div></div>'}
function piGoalTicks(real){
  var g=(real.gov&&real.gov.goal)||[];
  return '<span class="pi-evi"><b>目标</b>'+[0,1,2].map(function(i){
    return '<span class="pi-gq">'+['①','②','③'][i]+'</span>'+piTick(g[i]);
  }).join('')+'</span>';
}
function piMethodTick(real){
  var m=(real.gov&&real.gov.method)||[];
  return '<span class="pi-evi"><b>方法</b><span class="pi-gq">①</span>'+piTick(m[0])+'</span>';
}
function piPath(real){
  var a=[],x=real.parent;
  while(x){a.unshift(x.title);x=x.parent}
  return a.join(' › ');
}
function piTypeTag(real){
  if(isTreeRoot(real))return '<span class="pi-tag root">目标树</span>';
  if(real.lvl==='temp')return '<span class="pi-tag">临时任务</span>';
  if(real.zone)return '<span class="pi-tag">'+
    (real.zone==='explore'?'探索区':real.zone==='execute'?'执行区':
     real.zone==='goal'?'目标探针域':'方法探针域')+'</span>';
  if(isProbe(real))return '<span class="pi-tag probe">◇ 探针</span>';
  if(real.gov&&real.gov.type)
    return '<span class="gv-badge gv-'+real.gov.type.toLowerCase()+'">'+real.gov.type+'</span>';
  if(real.parent&&real.parent===treeRootOf(real))
    return '<span class="pi-tag warn">未定型分支</span>';
  return '<span class="pi-tag">任务</span>';
}
function countProbes(n){
  var c=0;
  (function w(x){(x.children||[]).forEach(function(ch){if(ch.kind==='probe')c++;w(ch)})})(n);
  return c;
}
function piStructure(real,t){
  if(isProbe(real)){
    var p=real.probe||{},o='';
    o+=piKV('问题',escHtml(p.question||real.title));
    o+=piKV('买',p.buy==='goal'?'目标':'方法');
    if(p.goCond)o+=piKV('继续条件',escHtml(p.goCond));
    if(p.stopCond)o+=piKV('放弃条件',escHtml(p.stopCond));
    if(p.rolls)o+=piKV('滚动',p.rolls+' 次');
    o+=piKV('落定',p.settled?(p.settled.outcome==='continue'?'已落定（继续）':'已落定（放弃）')+
      (p.settled&&p.settled.at?' · '+piDate(p.settled.at):''):'探索中');
    if(p.settled){
      if(p.settled.conclusion)o+=piKV('结论',escHtml(p.settled.conclusion));
      o+=piKV('决策记录',p.settled.note?escHtml(p.settled.note):
        '<span class="pi-na">未填写 · 点下方按钮补充</span>');
    }
    return o;
  }
  if(real.zone){
    var pn=0,tn=0;
    (real.children||[]).forEach(function(c){if(c.kind==='probe')pn++;else tn++});
    return piKV('区域',real.zone==='explore'?'探索区':real.zone==='execute'?'执行区':
      real.zone==='goal'?'目标探针域':'方法探针域')+
      piKV('内容',pn+' 探针 · '+tn+' 卡');
  }
  if(real.gov&&t==='T2'){
    var ex=null,ec=null;
    (real.children||[]).forEach(function(c){if(c.zone==='explore')ex=c;if(c.zone==='execute')ec=c});
    if(!ex&&!ec)return piKV('两区','未建');
    return piKV('两区',(ex?'探索区 '+countProbes(ex)+' 探针':'探索区 —')+
      ' · '+(ec?'执行区 '+(ec.children||[]).length+' 卡':'执行区 —'));
  }
  if(real.gov&&t==='T3'){
    var gt=real.goalTree||{goals:{}};
    var refs=Object.keys(gt.goals||{});
    var cur=q.t3CurrentGoal(real);
    var cv=cur&&gt.goals[cur]?gt.goals[cur].v:'?';
    var cards=cur?(real.children||[]).filter(function(c){
      return !c.closed&&!c.abandoned&&String(c.goalRef||'')===String(cur);
    }):[];
    var all=(real.children||[]).filter(function(c){return !c.closed&&!c.abandoned});
    return piKV('当前版本','v'+cv)+
      (cur&&gt.goals[cur]&&gt.goals[cur].goal?piKV('当前目标',escHtml(gt.goals[cur].goal)):'')+
      piKV('版本',refs.length+' 版 · 本版 '+cards.length+' 卡 · 全部 '+all.length+' 卡');
  }
  if(real.gov&&t==='T4'){
    var pr=0,un=0;
    (function w(n){(n.children||[]).forEach(function(c){
      if(c.kind==='probe'){pr++;if(probeUnsettled(c))un++}
      w(c);
    })})(real);
    return piKV('探针',pr+' 个 · 未落定 '+un);
  }
  var leaves=q.leavesUnder(real);
  var selfLeaf=leaves.length===1&&leaves[0]===real;
  var firstLevel=!!real.parent&&real.parent===treeRootOf(real);
  if(real.gov||firstLevel){
    if(selfLeaf)return piKV('状态',(real.gov?'空壳 · 尚未分解':'未定型 · 尚未分解'));
    var done=leaves.filter(function(l){return l.progress>=1||l.abandoned}).length;
    return piKV('结构','子级 '+(real.children||[]).length+' · 叶 '+leaves.length+' · 完成 '+done);
  }
  if(!selfLeaf){
    var done2=leaves.filter(function(l){return l.progress>=1||l.abandoned}).length;
    var hrs=leaves.reduce(function(s,l){return s+(+l.hours||0)},0);
    return piKV('结构','子级 '+(real.children||[]).length+' · 叶 '+leaves.length+' · 完成 '+done2)+
      piKV('工时合计',hrs+'h');
  }
  return piKV('工时',(+real.hours||0)+'h')+
    piKV('进度',Math.round((+real.progress||0)*100)+'%');
}
function piSchedule(real){
  var isRoot=isTreeRoot(real);
  var isContainer=!!(real.children&&real.children.length)||!!real.zone||!!real.gov||isRoot;
  if(isContainer){
    var ms=branchMonths(real);
    var out=piKV('配月',ms.length?ms.map(mLabel).join('、'):'<span class="warn">未配月</span>');
    var ls=q.leavesUnder(real).filter(function(l){return l!==real});
    if(ls.length){
      var wm=ls.filter(function(l){return !!effTimeline(l).month}).length;
      var wk=ls.filter(function(l){return !!effTimeline(l).week}).length;
      out+=piKV('叶排期',wm+' 排月 · '+wk+' 排周 / 共 '+ls.length+' 叶');
    }
    if(real.redCount)out+=piKV('超时','<span class="warn">'+real.redCount+' 个任务块</span>（日 / 周 / 月超时，R128）');
    return out;
  }
  var tl=effTimeline(real);
  var txt='未排期';
  if(tl.month||tl.week||tl.day){
    txt=tl.month?mLabel(tl.month):'';
    if(tl.week){
      var wm=tl.month||tl.week.slice(0,7);
      txt+=(txt?' · ':'')+weekLabel(wm,tl.week);
    }
    if(tl.day)txt+=' · '+String(tl.day).slice(5);
  }
  var out=piKV('安排',txt);
  /* 超时（模块 14 / R128）与原分配（R134）：改排过的块在这里能看到它原本排在哪 */
  var lv=overdueLevels(real);
  if(lv.length)out+=piKV('超时','<span class="warn">'+overdueLabel(lv)+'</span> · 拖到未过期的周期即重新分配');
  var o=origTimeline(real);
  if(real.orig&&(o.month!==tl.month||o.week!==tl.week||o.day!==tl.day))
    out+=piKV('原分配',(o.month?mLabel(o.month):'')+(o.week?' · '+weekLabel(o.month||o.week.slice(0,7),o.week):'')+
      (o.day?' · '+o.day.slice(5):''));
  return out;
}
function piStatus(real){
  var out='';
  if(real.extWait){
    var w='外部等待';
    if(real.extWaitState==='resolved')w+=' · 已到货';
    else{
      if(real.extWaitAt)w+=' · 已等 '+Math.max(0,Math.floor((Date.now()-real.extWaitAt)/86400000))+' 天';
      if(real.extWaitDue)w+=(String(real.extWaitDue)<today().d?' · 已超预计 ':' · 预计 ')+real.extWaitDue;
    }
    out+=piKV('外部等待',escHtml(w));
  }
  if(real.suspendedAt)out+=piKV('挂起','已挂起（不催办、不进周/今日）');
  if(real.closed)out+=piKV('终点',(real.closed.kind==='satisfied'?'满意即止':'放弃关闭')+
    (real.closed.note?' · '+escHtml(real.closed.note):''));
  if(real.abandoned)out+=piKV('状态','已放弃');
  if(real.dependsOn&&real.dependsOn.length){
    var names=real.dependsOn.map(function(id){var n=findNode(id);return n?n.title:'#'+id});
    out+=piKV('依赖',escHtml(names.join('、')));
  }
  if(real.goalRef){
    var gb=null,x=real;
    while(x){if(x.goalTree&&x.goalTree.goals&&x.goalTree.goals[real.goalRef]){gb=x.goalTree.goals[real.goalRef];break}x=x.parent}
    if(gb)out+=piKV('版本归属','v'+gb.v+(gb.goal?' · '+escHtml(gb.goal):''));
  }
  if(real.inc&&real.inc.verify)out+=piKV('验证点',escHtml(real.inc.verify));
  return out;
}
function inspectorHTML(real,opts){
  var t=(real.gov&&real.gov.type)||effTypeOf(real)||null;
  var editable=opts&&opts.canEdit?!!opts.canEdit(real):canEditDefault(real);
  var sub=[];
  if(real.gov&&real.gov.typedAt)sub.push('定型 '+piDate(real.gov.typedAt));
  if(real.gov&&real.gov.due)sub.push('待重定型');
  if(real.gov&&real.gov.retypedFrom)sub.push(real.gov.retypedFrom+'→'+real.gov.type);
  var path=piPath(real);
  var num=numberOf(real);
  var h='<div class="pi-head">'+
    '<span class="pi-kicker">属性档案 · DOSSIER</span>'+
    '<div class="pi-hrow">'+piTypeTag(real)+
    '<span class="pi-name" title="'+escHtml(real.title)+'">'+escHtml(real.title)+'</span>'+
    '<button class="pi-close" type="button" aria-label="关闭">×</button></div>'+
    (sub.length?'<div class="pi-sub">'+sub.join(' · ')+'</div>':'')+
    (num?'<div class="pi-numrow"><span class="pi-numlabel">编号</span>'+
      '<span class="pi-num" title="任务树编号 · 点击复制">'+escHtml(num)+'</span>'+
      '<button class="pi-copy" type="button" data-pi-copy="'+escHtml(num)+'">复制</button></div>':'')+
    (path?'<div class="pi-path" title="'+escHtml(path)+'">'+escHtml(path)+'</div>':'')+
    '</div>';
  h+='<div class="pi-scroll">';
  if(real.gov){
    h+='<div class="pi-sec">判型证据</div><div class="pi-ev">'+
      piGoalTicks(real)+piMethodTick(real)+'</div>';
  }
  var unk=(real.gov&&real.gov.unknowns)||[];
  var isT2T4=!!real.gov&&(t==='T2'||t==='T4');
  var canEditUnk=editable&&isT2T4;
  if(isT2T4||unk.length){
    h+='<div class="pi-sec pi-sec-row">已知未知'+(unk.length?'<span class="pi-count">'+unk.length+'</span>':'')+
      (canEditUnk?'<button class="pi-edit" type="button" data-pi-edit="unknowns">'+
        (unk.length?'编辑':'补齐')+'</button>':'<span class="pi-na">只读</span>')+'</div>';
    if(unk.length)h+='<ol class="pi-list">'+unk.map(function(s){return '<li>'+escHtml(s)+'</li>'}).join('')+'</ol>';
    else h+='<div class="pi-empty">未填写 · 这是探针的种子；列不出来本身就是信号。</div>';
  }else if(real.gov){
    h+='<div class="pi-sec">已知未知</div><div class="pi-na">不适用 · '+
      (t==='T3'?'T3 用版本验证目标':'该型不要求未知清单')+'</div>';
  }
  var secTitle=isProbe(real)?'探针':(real.zone?'区域':
    (real.gov||isTreeRoot(real)||(real.parent&&real.parent===treeRootOf(real)))?'编排':'任务属性');
  h+='<div class="pi-sec">'+secTitle+'</div>'+piStructure(real,t);
  if(editable&&isProbe(real)&&real.probe&&real.probe.settled){
    h+='<div class="pi-actions"><button class="pi-edit" type="button" data-pi-edit="decision">✎ 编辑决策记录</button></div>';
  }
  h+='<div class="pi-sec pi-attach-head">附件<span class="pi-attach-count"></span>'+
    '<button class="pi-attach-refresh" type="button" data-pi-attach="refresh" title="刷新附件">↻</button></div>'+
    '<div class="pi-attach" data-attach-for="'+escHtml(real.id)+'"><div class="pi-na">加载中…</div></div>';
  h+='<div class="pi-sec">排期</div>'+piSchedule(real);
  var st=piStatus(real);
  if(st)h+='<div class="pi-sec">依赖与状态</div>'+st;
  var foot=real.lvl==='temp'
    ?'临时任务 · 右键卡片 = 对象菜单 · Esc 关闭'
    :(editable?'右键卡片 = 对象菜单 · Esc 关闭':'非当前树 · 只读 · Esc 关闭');
  h+='<div class="pi-foot">'+foot+'</div>';
  h+='</div>';
  return h;
}

/* ================= 附件区（只读；ZCODE 通过 LXP API 写入） ================= */
function isExecWood(real){
  if(!real||real.zone||isProbe(real))return false;
  if(real.wlane==='exec')return true;
  try{return effZone(real)==='execute'}catch(e){return false}
}
export function attachmentsHTML(real,d){
  var papers=(d&&d.papers)||[],files=(d&&d.files)||[],links=(d&&d.links)||[];
  var noteFile=null,deliverables=[];
  files.forEach(function(f){if(f.isNote)noteFile=f;else deliverables.push(f)});
  var h='';
  if(!papers.length&&!files.length&&!links.length){
    h+='<div class="pi-attach-empty">还没有附件。ZCODE 可以挂论文或交付物；笔记点下面新建。</div>';
  }else{
    if(papers.length){
      h+='<div class="pi-attach-sub">论文 '+papers.length+'</div>';
      h+=papers.map(function(p){
        var st=paperStatus(p);
        var meta=[p.authors,p.year,p.venue].filter(Boolean).map(escHtml).join(' · ');
        var open=attachmentOpenTarget(p,'paper');
        var titleText=escHtml(p.title||'(未命名论文)');
        var titleHtml=open
          ?'<a class="pi-ptitle" href="'+escHtml(open.href)+'" target="_blank" rel="noopener" title="'+escHtml(open.title)+'">'+titleText+'</a>'+
            '<span class="pi-popen">'+escHtml(open.label)+'</span>'
          :'<span class="pi-ptitle">'+titleText+'</span>';
        return '<div class="pi-paper">'+
          '<span class="pi-pst '+st.cls+'" title="'+st.label+'"></span>'+
          '<div class="pi-pbody">'+
            titleHtml+
            '<div class="pi-pmeta">'+meta+
              (p.doi?' · <a href="https://doi.org/'+escHtml(p.doi)+'" target="_blank" rel="noopener">DOI</a>':'')+
            '</div>'+
            (p.note?'<div class="pi-pnote">'+escHtml(p.note)+'</div>':'')+
          '</div></div>';
      }).join('');
    }
    if(deliverables.length||links.length){
      h+='<div class="pi-attach-sub">交付物 '+(deliverables.length+links.length)+'</div>';
      h+=deliverables.map(function(f){
        var meta=[];
        meta.push(f.isDir?'目录':formatSize(f.size));
        if(f.storage==='link')meta.push('链接');
        var open=attachmentOpenTarget(f,'file');
        var nameHtml=open
          ?'<a href="'+escHtml(open.href)+'" target="_blank" rel="noopener" title="'+escHtml(open.title)+'">'+escHtml(f.name)+'</a>'+
            '<span class="pi-popen">'+escHtml(open.label)+'</span>'
          :'<span>'+escHtml(f.name)+'</span>';
        return '<div class="pi-file">'+
          '<span class="pi-fico">'+(f.isDir?'▣':'▤')+'</span>'+
          '<div class="pi-fbody">'+
            nameHtml+
            '<div class="pi-fmeta">'+meta.map(escHtml).join(' · ')+
              (f.note?' · '+escHtml(f.note):'')+'</div>'+
            (f.storage==='link'&&f.path?'<div class="pi-pmeta">'+escHtml(f.path)+'</div>':'')+
          '</div></div>';
      }).join('');
      h+=links.map(function(l){
        var open=attachmentOpenTarget(l,'link');
        return '<div class="pi-link">'+
          (open?'<a href="'+escHtml(open.href)+'" target="_blank" rel="noopener" title="'+escHtml(open.title)+'">':'<span>')+
          escHtml(l.title||l.url)+(open?'</a>':'</span>')+
          (l.note?'<div class="pi-pnote">'+escHtml(l.note)+'</div>':'')+'</div>';
      }).join('');
    }
  }
  if(noteFile){
    h+='<div class="pi-note" data-note-for="'+escHtml(real.id)+'">'+
      '<div class="pi-note-head">'+
        '<span class="pi-note-label">笔记 <span class="pi-note-meta">'+escHtml(noteFile.name||'')+'</span></span>'+
        '<button class="pi-note-btn" type="button" data-note-copy="'+escHtml(real.id)+'" disabled>复制路径</button>'+
        '<button class="pi-note-btn" type="button" data-note-view="'+escHtml(real.id)+'">查看</button>'+
      '</div>'+
      '<div class="pi-note-path" data-note-path>路径读取中…</div>'+
      '<details class="pi-note-det"><summary>内容预览</summary>'+
        '<div class="pi-note-body"><div class="pi-na">加载中…</div></div></details>'+
      '</div>';
  }else{
    h+='<div class="pi-note-new">'+
      '<button class="pi-note-btn" type="button" data-note-new="'+escHtml(real.id)+'">＋ 新建笔记</button>'+
      '<span class="pi-na">固定路径 · 存到笔记库</span></div>';
  }
  if(isExecWood(real)&&!deliverables.length&&!links.length)
    h+='<div class="pi-attach-warn">未附交付物</div>';
  return h;
}
function hydrateNote(real,box){
  var wrap=box.querySelector('.pi-note[data-note-for]');
  if(!wrap)return;
  var pathEl=wrap.querySelector('[data-note-path]');
  var copyBtn=wrap.querySelector('[data-note-copy]');
  var body=wrap.querySelector('.pi-note-body');
  readNote(real.id).then(function(n){
    if(!wrap.isConnected)return;
    if(!n){
      if(pathEl)pathEl.textContent='笔记文件不存在';
      if(body)body.innerHTML='<div class="pi-na">笔记文件不存在</div>';
      return;
    }
    wrap.__notePath=n.absPath||n.relPath||'';
    if(pathEl){
      pathEl.textContent=wrap.__notePath;
      pathEl.title=wrap.__notePath;
    }
    if(copyBtn)copyBtn.disabled=!wrap.__notePath;
    if(body)body.innerHTML=renderMarkdown(n.text)||'<div class="pi-na">（笔记为空）</div>';
  }).catch(function(e){
    if(pathEl)pathEl.textContent='读取失败';
    if(body)body.innerHTML='<div class="pi-na">笔记读取失败：'+escHtml(e.message)+'</div>';
  });
}
function hydrateAttachments(real,root,opts){
  if(!real||!root)return;
  var box=root.querySelector('.pi-attach');
  if(!box)return;
  var count=root.querySelector('.pi-attach-count');
  var seq=(box.__seq||0)+1;
  box.__seq=seq;
  box.innerHTML='<div class="pi-na">加载中…</div>';
  return attachmentsFor(real.id).then(function(d){
    if(box.__seq!==seq)return;
    box.innerHTML=attachmentsHTML(real,d);
    hydrateNote(real,box);
    if(noteAutoOpen){
      if(Date.now()>noteAutoOpen.until)noteAutoOpen=null;
      else if(String(real.id)===noteAutoOpen.id){
        var det=box.querySelector('.pi-note details');
        if(det)det.open=true;
      }
    }
    if(count){
      var c=(d&&d.counts)||{};
      var p=+c.papers||0,f=(+c.files||0)+(+c.links||0);
      count.textContent=(p?'📄'+p:'')+((p&&f)?' · ':'')+(f?'📎'+f:'');
    }
  }).catch(function(e){
    if(box.__seq!==seq)return;
    box.innerHTML='<div class="pi-na">附件读取失败：'+escHtml(e.message)+'</div>';
  });
}
