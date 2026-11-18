/**
 * probe-win.js · 探针悬浮窗（2026-11-06）
 * 各视图共用：点探针卡弹出（再点同一探针＝关闭，✕ 也可关）。
 *
 * 结构（2026-11-06 重做）：
 *  - 顶部探针（在线）＝问题/落定态 · **探索 Wood**（找答案的确定工作：下数据/比数据/预实验；
 *    每条可展开看它的内部分解）· 子探针（问题链，点子探针＝进入它的窗口继续分解）·
 *    ＋探索 Wood / ◆落定。
 *  - 子探针也可内部分解 Wood、也可落定——但**子探针落定只是笔记**，不决定顶层探针完成。
 *  - 顶层落定后：子探针全部收束（画布上不再显示），窗口最下方出现**探针树**（只在顶层有）：
 *    每一级探针名末尾有「＋」，点开展开该探针的 Wood 记录（含其内部分解），作历史存档。
 * 宿主接入：① 探针卡 onClick → toggleProbeWin(real, hostId, refresh)；
 *           ② 渲染末尾调 renderProbeWin()（视图重建后自动复位）。
 */
import {data} from './state.js';
import {updateTask,removeNode} from './mutations.js';
import {escHtml} from './utils.js';
import {underT4} from './governance.js';
import {guardMut,govAddProbe,govWoodDialog,govSettle,govProbeDecisionDialog,inheritExecWoodMonth} from './gov-ui.js';
import {attachBadge} from './attachments.js';

var _node=null;        /* 当前聚焦探针（真实节点） */
var _hostId=null;      /* 挂载容器 id（每次渲染重查——宿主 innerHTML 会重建） */
var _refresh=null;     /* 宿主刷新回调（变更后整页重绘，窗口随之复位） */
var _cssDone=false;
var _openWood={};      /* Wood 分解展开态（按节点 id） */
var _openTree={};      /* 探针树里「＋」展开态（按探针 id） */

function injectCSS(){
  if(_cssDone)return;_cssDone=true;
  /* P5 样式收口：CSS 已迁 src/probe-win.css，无需运行时注入 */
}
function hostEl(){
  return _hostId?document.getElementById(_hostId):null;
}
function hide(){
  var h=hostEl();
  if(h){var old=h.querySelector('.probe-pwin');if(old)old.remove()}
}
function findNode(id){
  var r=null;
  if(data.root)(function w(n){if(n.id===id)r=n;(n.children||[]).forEach(w)})(data.root);
  return r;
}
/* 顶层探针＝沿 parent 上溯到最外层探针（其父不是探针） */
function topProbeOf(p){
  var x=p;
  while(x&&x.parent&&x.parent.kind==='probe')x=x.parent;
  return x||p;
}
function woodsOf(p){return (p.children||[]).filter(function(c){return c.kind!=='probe'})}
function childProbes(p){return (p.children||[]).filter(function(c){return c.kind==='probe'})}
function qOf(p){return p&&p.probe&&p.probe.question?p.probe.question:p&&p.title||''}
/** 悬浮窗是否开着（宿主切视图/重渲染时判断用）。 */
export function closeProbeWin(){window.__pwReason='closed';_node=null;hide()}
/** 点探针卡：开窗/再点同一探针＝关闭。hostId=挂载容器 id；refresh=宿主整页重绘回调。 */
export function toggleProbeWin(node,hostId,refresh){
  injectCSS();
  if(_node===node){closeProbeWin();return}
  _node=node;_hostId=hostId||_hostId;_refresh=refresh||_refresh;
  _openWood={};_openTree={};
  renderProbeWin();
}
/** 宿主渲染末尾调用：窗口开着则复位到新画布（探针被删/不在数据中→自动关闭）。 */
export function renderProbeWin(){
  if(!_node)return;
  injectCSS();
  var alive=false;
  if(data.root)(function w(x){if(x===_node)alive=true;(x.children||[]).forEach(w)})(data.root);
  if(!alive){window.__pwReason='not-alive';_node=null;hide();return}
  var p=_node;
  var host=hostEl();
  if(!host)return;
  /* 宿主视图隐藏（切到别的视图）时不挂残窗——回到该视图的下一次渲染会再挂上 */
  if(host.offsetParent===null){hide();return}
  var old=host.querySelector('.probe-pwin');
  if(old)old.remove();
  var top=topProbeOf(p);
  var isTop=(top===p);
  var settled=!!(p.probe&&p.probe.settled);
  var topSettled=!!(top.probe&&top.probe.settled);
  var t4=underT4(p);
  var readOnly=topSettled;                 /* 顶层落定＝探索结束：一切记录只读 */

  /* ---- 探索 Wood 行（含它自己的内部分解，可逐级展开） ---- */
  function woodRows(probe,mode,exploreOnly){   /* mode: 'edit' | 'record' */
    var out='';
    function rec(w,d){
      var done=(w.progress||0)>=1;
      var kids=(w.children||[]).filter(function(c){return !c.abandoned&&!c.closed});
      var has=!!kids.length;
      var open=!!_openWood[w.id];
      out+='<div class="pw-row'+(done?' done':'')+(mode==='record'?' rec':'')+'" style="margin-left:'+(d*12)+'px">'+
        (mode==='edit'
          ?(done?'<span class="pw-ok">✓</span>':'<span class="pw-box" data-wn="'+w.id+'" title="勾选=完成"></span>')
          :'<span class="pw-ic2">'+(done?'✓':'□')+'</span>')+
        '<span class="pw-t" title="'+escHtml(w.title)+'">'+escHtml(w.title)+'</span>'+
        '<span class="pw-h">'+Math.round(w.hours||0)+'h</span>'+
        attachBadge(w.id,true)+
        (has?'<span class="pw-tg" data-wt="'+w.id+'" title="'+(open?'收起':'展开')+'该 Wood 的内部分解">'+(open?'−':'＋')+'</span>':'')+
        (mode==='edit'?'<span class="pw-x" data-wn="'+w.id+'" title="删除">×</span>':'')+
        '</div>';
      if(open&&has)kids.forEach(function(c){rec(c,d+1)});
    }
    woodsOf(probe).filter(function(w){return !exploreOnly||w.wlane!=='exec'}).forEach(function(w){rec(w,0)});
    return out;
  }
  /* ---- 子探针行（在线问题链：点行＝进入该子探针窗口） ---- */
  function subProbeRows(probe){
    return childProbes(probe).map(function(c){
      var ps=!!(c.probe&&c.probe.settled);
      var sub=childProbes(c).length;
      return '<div class="pw-prow" data-focus="'+c.id+'" title="点＝进入该子探针（可继续分解 Wood / 落定＝笔记）">'+
        '<span class="pw-ic'+(ps?' ok':'')+'">◇</span>'+
        '<span class="pw-t">'+escHtml(qOf(c))+'</span>'+
        (ps?'<span class="pw-st2">✓</span>':'')+
        (sub?'<span class="pw-tag">'+sub+' 子</span>':'')+
        '</div>';
    }).join('');
  }
  /* ---- 探针树（仅在顶层落定后显示）：每级探针名末尾「＋」→ 展开该探针的 Wood 记录 ---- */
  function treeRows(probe,d,isRootRow){
    var ps=!!(probe.probe&&probe.probe.settled);
    var open=!!_openTree[probe.id];
    var out='<div class="pw-prow'+(isRootRow?' cur':'')+'"'+(ps?'':' data-focus="'+probe.id+'"')+' style="margin-left:'+(d*12)+'px">'+
      '<span class="pw-ic'+(ps?' ok':'')+'">◇</span>'+
      '<span class="pw-t" title="'+escHtml(qOf(probe))+'">'+escHtml(qOf(probe))+'</span>'+
      (isRootRow?'<span class="pw-tag">顶层</span>':'')+
      (ps?'<span class="pw-st2">✓</span>':'')+
      '<span class="pw-plus" data-pt="'+probe.id+'" title="'+(open?'收起':'展开')+'该探针的 Wood 记录">'+(open?'−':'＋')+'</span>'+
      '</div>';
    if(open){
      var wr=woodRows(probe,'record',true);
      out+='<div class="pw-kids">'+(wr||'<div class="pw-empty">（这条探针没有 Wood 记录）</div>')+'</div>';
    }
    childProbes(probe).forEach(function(c){out+=treeRows(c,d+1,false)});
    return out;
  }

  var h='<div class="pw-head"><span class="pw-q" title="'+escHtml(qOf(p))+'">◇ '+
      escHtml(qOf(p))+'</span>'+
      '<span class="pw-close" title="关闭">✕</span></div>'+
    '<div class="pw-sub">'+(settled?
      '<span style="color:var(--lx-ph-green,#4CC38A)">已落定（'+(p.probe.settled.outcome==='continue'?'继续':'放弃')+'）</span>':
      '<span style="color:var(--lx-warn,#D9A13E)">探索中 · 买'+(p.probe&&p.probe.buy==='goal'?'目标':'方法')+'</span>')+
      (isTop?'':' · 子探针')+'</div>';
  /* 子探针窗口：返回上级（只在有上级探针时） */
  if(!isTop&&p.parent&&p.parent.kind==='probe'){
    h+='<div class="pw-back" data-back="'+p.parent.id+'">↑ 上级探针：'+escHtml(qOf(p.parent))+'</div>';
  }
  if(!isTop){
    h+='<div class="pw-note">子探针的 Wood 与落定只作笔记——不决定顶层探针是否完成。</div>';
  }

  /* 决策记录（2026-11-18）：落定后的结论+理由全文。此前只在副标题里截 20 字，
     决策的具体内容没有地方看/改——探针窗是它唯一的家。 */
  if(settled){
    var sd=p.probe.settled;
    h+='<div class="pw-decision">'+
      '<div class="pw-dec-h">决策记录 · '+(sd.outcome==='continue'?'继续':'放弃')+
        (sd.at?' · '+new Date(sd.at).toLocaleString():'')+'</div>'+
      '<div class="pw-dec-c">'+escHtml(sd.conclusion||'（未填写结论）')+'</div>'+
      (sd.note?'<div class="pw-dec-n">'+escHtml(sd.note)+'</div>':
        '<div class="pw-dec-na">还没有记录决策理由/证据</div>')+
      '<button class="pw-add" data-act="decide">✎ 编辑决策记录</button>'+
      '</div>';
  }

  if(settled&&!isTop&&!t4){
    /* 子探针已落定：自身探索 Wood 只作记录 */
    h+='<div class="pw-divider">── 探针记录 ──</div>'+
      '<div class="pw-sec">探索 Wood（记录）</div>'+
      (woodRows(p,'record')||'<div class="pw-empty">（没有 Wood 记录）</div>');
  }else if(settled&&isTop&&t4){
    h+='<div class="pw-divider">── 收束 · 探索结束 ──</div>'+
      '<div class="pw-empty">T4 探针只做探索——落定后不长 Wood。<br>执行入口在顶层画布：对 T4 分支点右箭头 ➜ 转化为 T1/T2/T3。</div>';
  }else if(settled&&isTop){
    var execs=woodsOf(p).filter(function(w){return w.wlane==='exec'});
    h+='<div class="pw-divider">── 收束 · 以下是执行 Wood ──</div>'+
      (execs.length?execs.map(function(w){
        var done=(w.progress||0)>=1;
        return '<div class="pw-row'+(done?' done':'')+'">'+
          (done?'<span class="pw-ok">✓</span>':'<span class="pw-box" data-wn="'+w.id+'" title="勾选=完成"></span>')+
          '<span class="pw-t">'+escHtml(w.title)+'</span>'+
          '<span class="pw-h">'+Math.round(w.hours||0)+'h</span>'+
          attachBadge(w.id,true)+
          '<span class="pw-x" data-wn="'+w.id+'" title="删除">×</span></div>';
      }).join(''):'<div class="pw-empty">（落定后的正式执行，用 Wood 规划）</div>')+
      '<button class="pw-add" data-lane="exec">＋ 执行 Wood（三问定刀 · 自动继承月份）</button>';
  }else if(readOnly){
    h+='<div class="pw-sec">探索 Wood（收束记录）</div>'+
      (woodRows(p,'record')||'<div class="pw-empty">（没有 Wood 记录）</div>');
  }else{
    h+='<div class="pw-sec">探索 Wood（找答案的确定工作：下数据 / 比数据 / 预实验）</div>'+
      (woodsOf(p).length?woodRows(p,'edit'):'<div class="pw-empty">（还没有——做完一次看一次结果；点行尾＋看内部分解）</div>');
  }

  /* 在线子探针链（未落定、非只读时）：继续分解 */
  if(!settled&&!readOnly){
    var subs=subProbeRows(p);
    h+='<div class="pw-sec">子探针（问题链 · 点进继续分解）</div>'+
      (subs||'<div class="pw-empty">（还没有子探针）</div>');
  }

  /* 极简新建：一个＋，二选一（Wood / 子探针）；落定单独保留 */
  if(!settled&&!readOnly){
    h+='<div class="pw-foot">'+
      '<button class="pw-add pw-new" data-new="menu" title="新建 Wood 或子探针">＋ 新建</button>'+
      '<span class="pw-newmenu" data-newmenu style="display:none">'+
        '<button class="pw-add" data-new="wood">Wood</button>'+
        '<button class="pw-add" data-new="sub">子探针</button>'+
      '</span>'+
      '<button class="pw-add" data-act="settle">'+(isTop?'◆ 落定（结论+继续/放弃）':'◆ 落定（笔记 · 不影响顶层）')+'</button>'+
      '</div>';
  }

  /* 顶层落定：最下方＝探针树（只有顶层有；子探针已收束） */
  if(isTop&&settled){
    h+='<div class="pw-divider">── 探针树（探索记录 · 点＋看该探针的 Wood） ──</div>'+
      treeRows(top,0,true);
  }

  var win=document.createElement('div');
  win.className='probe-pwin';
  win.innerHTML=h;
  host.appendChild(win);
  win.addEventListener('click',function(e){
    var x=e.target.closest('.pw-close');
    if(x){closeProbeWin();return}
    var back=e.target.closest('[data-back]');
    if(back){
      var pv=findNode(+back.dataset.back);
      if(pv){_node=pv;_openWood={};_openTree={};renderProbeWin()}
      return;
    }
    var box=e.target.closest('.pw-box');
    if(box){
      var w1=findNode(+box.dataset.wn);
      if(w1)guardMut(function(){updateTask(w1,{progress:(w1.progress||0)>=1?0:1})});
      afterChange();
      return;
    }
    var rm=e.target.closest('.pw-x');
    if(rm){
      var w2=findNode(+rm.dataset.wn);
      if(w2){
        if(w2.children&&w2.children.length&&!confirm('删除「'+w2.title+'」及其子任务？'))return;
        guardMut(function(){removeNode(w2)});
        afterChange();
      }
      return;
    }
    var tg=e.target.closest('[data-wt]');      /* Wood 的内部分解展开 */
    if(tg){
      var wid=tg.getAttribute('data-wt');
      _openWood[wid]=!_openWood[wid];
      renderProbeWin();
      return;
    }
    var pt=e.target.closest('[data-pt]');      /* 探针树里的「＋」：看该探针 Wood 记录 */
    if(pt){
      var pid=pt.getAttribute('data-pt');
      _openTree[pid]=!_openTree[pid];
      renderProbeWin();
      return;
    }
    var fo=e.target.closest('[data-focus]');   /* 点进子探针 */
    if(fo){
      var pn=findNode(+fo.dataset.focus);
      if(pn){_node=pn;_openWood={};_openTree={};renderProbeWin()}
      return;
    }
    var nw=e.target.closest('[data-new="wood"],[data-new="sub"]');
    if(nw){
      var kind=nw.getAttribute('data-new');
      if(kind==='wood') govWoodDialog(p,afterChange,{lane:'try'});
      else govAddProbe(p,afterChange);
      return;
    }
    var nm=e.target.closest('[data-new="menu"]');
    if(nm){
      var menu=nm.parentElement.querySelector('[data-newmenu]');
      if(menu) menu.style.display=(menu.style.display==='none'?'inline-flex':'none');
      return;
    }
    var add=e.target.closest('.pw-add');
    if(add&&add.dataset.lane){
      govWoodDialog(p,function(){
        if(add.dataset.lane==='exec')inheritExecWoodMonth(p);   /* 执行 Wood＝真实任务：继承探针月份 */
        afterChange();
      },{lane:add.dataset.lane});
      return;
    }
    var act=e.target.closest('[data-act]');
    if(act&&act.dataset.act==='settle'){
      govSettle(p,afterChange);
      return;
    }
    if(act&&act.dataset.act==='decide'){
      govProbeDecisionDialog(p,afterChange);
      return;
    }
    if(act&&act.dataset.act==='sub'){
      govAddProbe(p,afterChange);
    }
  });
}
function afterChange(){
  if(_refresh)_refresh();     /* 宿主整页重绘（会重建画布与窗口挂载点） */
  renderProbeWin();           /* 窗口复位到新画布 */
}``