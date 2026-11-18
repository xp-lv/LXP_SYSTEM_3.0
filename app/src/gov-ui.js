/**
 * @file 治理 UI（模块 12 一期）——浮层与徽标组件库
 * 全部写入经 mutations 收口（R80：不是第二写通道）。
 * 组件：定型表单(GV1)/开关表卡(GV3)/建探针卡(GV6)/落定(GV7)/依赖选择(GV8)/
 *       终点(GV10)/目标版本(GV11)/治理记录/右键对象菜单/
 *       Wood 三问定刀三选一（部件清单/协调连边/动态滚动，2026-11-05）。
 */
import {data} from './state.js';
import * as M from './mutations.js';
import {judgeType,lockDesc,probeNeedsJudgment,effLock,isProbe,effTypeOf,underT4} from './governance.js';
import {today} from './calendar.js';
import {allocId} from './data.js';   /* 出版本对话框建卡/建版本号用 */
import {attachmentsFor,formatSize} from './attachments.js';

/* ================= 样式（幂等注入） ================= */
var _cssIn=false;
function injectCSS(){
  if(_cssIn)return;_cssIn=true;
  /* P5 样式收口：CSS 已迁 src/gov-ui.css，无需运行时注入 */
}

/* ================= 基础件 ================= */
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,function(c){
  return{'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]})}
function overlay(title,bodyHTML,onOK,okLabel,closeLabel){
  injectCSS();
  var ov=document.createElement('div');ov.className='gv-ov';
  ov.innerHTML='<div class="gv-card"><h4>'+esc(title)+'</h4>'+bodyHTML+
    '<div class="gv-btns"><button class="no">'+esc(closeLabel||'取消')+'</button>'+
    (onOK?'<button class="ok">'+esc(okLabel||'确定')+'</button>':'')+'</div></div>';
  document.body.appendChild(ov);
  function close(){ov.remove()}
  ov.querySelector('.no').onclick=close;
  ov.addEventListener('pointerdown',function(e){if(e.target===ov)close()});
  var okBtn=ov.querySelector('.ok');
  if(okBtn)okBtn.onclick=function(){if(onOK(ov)!==false)close()};
  return{ov:ov,close:close};
}
export function govToast(msg){
  var w=document.querySelector('.toast-wrap');
  if(!w){w=document.createElement('div');w.className='toast-wrap';
    w.style.cssText='position:fixed;bottom:22px;right:22px;z-index:130;display:flex;flex-direction:column;gap:8px;pointer-events:none';
    document.body.appendChild(w)}
  var t=document.createElement('div');
  t.style.cssText='display:flex;align-items:center;gap:10px;min-width:200px;padding:10px 14px;border-radius:8px;'+
    'background:var(--lx-bg-2,#0E1119);border:1px solid var(--lx-line-2);box-shadow:0 12px 40px rgba(0,0,0,.55);'+
    'font-size:11.5px;color:var(--lx-text-1,#EDEFF7)';
  t.innerHTML='<i style="width:7px;height:7px;border-radius:50%;background:var(--lx-warn,#D9A13E)"></i>'+msg;
  w.appendChild(t);setTimeout(function(){t.style.opacity='0';t.style.transition='opacity .24s';
    setTimeout(function(){t.remove()},260)},2600);
}
/** 变更守卫：封锁拒绝 → toast；可选 override 双确认后重试（GV5，留痕）。 */
export function guardMut(fn){
  injectCSS();
  try{fn()}
  catch(e){
    if(/封锁/.test(String(e.message))&&
       confirm(e.message+'\n\n是否「解锁越过」？（将记录 override 事件）')){
      try{fn({override:true})}catch(e2){govToast(esc(e2.message))}
    }else govToast(esc(e.message));
  }
}
/** 封锁预检门（多步操作前用，防半改状态）：未锁/越过确认 → {ok:true, override}；取消 → {ok:false}。 */
export function lockGate(node,action){
  injectCSS();
  if(isProbe(node))return{ok:true,override:false};
  var L=effLock(node);
  if(!L)return{ok:true,override:false};
  if(confirm('封锁区内「'+action+'」将被拒——「'+L.by.title+'」'+lockDesc(L.lock)+
    '。\n是否「解锁越过」？（将记录 override 事件）'))
    return{ok:true,override:true};
  govToast('已取消（封锁区内 '+esc(action)+'）');
  return{ok:false};
}
var TYPE_META={T1:{cls:'gv-t1',label:'T1'},T2:{cls:'gv-t2',label:'T2'},
               T3:{cls:'gv-t3',label:'T3'},T4:{cls:'gv-t4',label:'T4'}};
/** 徽标 HTML：型徽标（点击开开关表卡）+ 锁 + 探针 + 终态。 */
export function govBadge(n){
  if(!n||n._virtual||n._virtualRoot)return'';
  injectCSS();
  var h='';
  if(n.gov&&TYPE_META[n.gov.type]){
    var tm=TYPE_META[n.gov.type];
    var label=n.gov.retypedFrom?(n.gov.retypedFrom+'→'+tm.label):tm.label;
    h+='<span class="gv-badge '+tm.cls+'" title="'+
      (n.gov.retypedFrom?'探索完成回转型：'+n.gov.retypedFrom+'→'+n.gov.type:'定型 '+n.gov.type)+
      (n.gov.due?'（待重定型）':'')+'">'+label+(n.gov.due?'⟳':'')+'</span>';
  }
  if(n.lock&&!n.frozen)h+='<span class="gv-badge gv-lock" title="'+esc(lockDesc(n.lock))+'">🔒</span>';
  if(n.kind==='probe')h+='<span class="gv-badge gv-probe" title="探针卡（投入上限 '+
    (n.hours||0)+'h'+((n.probe&&n.probe.rolls)?'·已滚动'+n.probe.rolls+'次':'')+'）">◇探针</span>';
  if(n.zone==='explore')h+='<span class="gv-badge gv-probe" title="T2 探索区（两区契约）——只许探针卡；探针全部落定后冻结解锁">◇探索区</span>';
  if(n.zone==='execute')h+='<span class="gv-badge gv-t1" title="T2 执行区（两区契约）——只许交付卡（Wood），照 T1 排期">▣执行区</span>';
  if(n.extWait){
    var eTip='外部等待——最早触发是唯一解（R70）';
    if(n.extWaitState!=='resolved'){
      if(n.extWaitAt)eTip+='；已等 '+Math.max(0,Math.floor((Date.now()-n.extWaitAt)/86400000))+' 天';
      if(n.extWaitDue)eTip+=((String(n.extWaitDue)<today().d)?'；已超预计返回 '+n.extWaitDue:'；预计 '+n.extWaitDue+' 返回');
    }
    var eLate=(n.extWaitState!=='resolved'&&n.extWaitDue&&String(n.extWaitDue)<today().d);
    h+='<span class="gv-badge gv-lock" title="'+esc(eTip)+'">'+(eLate?'⏳外等逾期':'⏳外等')+'</span>';
  }
  if(n.suspendedAt)h+='<span class="gv-badge gv-lock" title="分支挂起——不催办、不进周/今日；右键可恢复">⏸挂起</span>';
  if(n.closed)h+='<span class="gv-badge gv-closed" title="'+esc(n.closed.note||'')+'">'+
    (n.closed.kind==='satisfied'?'满意即止':'放弃关闭')+'</span>';
  return h;
}

/* ================= GV1 定型表单（选 C 简化 2026-11-05） =================
   目标轴三问（纯判型证据，契约已搁置）＋方法轴一问；
   判为 T2/T4 时加答"已知未知清单"（探针种子）；无重定型（型定即定）。 */
var GOAL_Q=['① 一句话说出完成时世界多了什么（可观察终态）','② 期限知道吗','③ 非目标列得出来吗'];
var METHOD_Q=['① 第一个具体下一步行动现在写得下来吗'];
/** 勾选行 HTML（定型/建分支两表单共用）。 */
function qRows(qs,arr,pre){
  return qs.map(function(q,i){
    return '<label class="gv-q'+(arr[i]?' on':'')+'" data-k="'+pre+'" data-i="'+i+'">'+
      '<input type="checkbox"'+(arr[i]?' checked':'')+'><span>'+esc(q)+'</span></label>';
  }).join('');
}
/** 判型行＋未知清单＋change 联动（两表单共用；返回绑定后的清理无需——随 overlay 销毁）。 */
function bindTypeForm(ui,cur,unknowns){
  ui.ov.addEventListener('change',function(e){
    if(e.target.type==='checkbox'){
      var lab=e.target.closest('.gv-q');
      if(lab)lab.classList.toggle('on',e.target.checked);
      rejudgeTypeForm(ui.ov);
    }
  });
  ui.ov.querySelectorAll('#gvType span').forEach(function(s){
    s.onclick=function(){
      ui.ov.querySelectorAll('#gvType span').forEach(function(x){x.classList.remove('on')});
      s.classList.add('on');
      var t=s.dataset.t;
      ui.ov.querySelector('#gvUnkWrap').style.display=(t==='T2'||t==='T4')?'':'none';
    };
  });
  if(cur==='T2'||cur==='T4')ui.ov.querySelector('#gvUnkWrap').style.display='';
  if(unknowns)ui.ov.querySelector('#gvUnk').value=unknowns;
}
function rejudgeTypeForm(ov){
  var gs=[0,1,2].map(function(i){
    var el=ov.querySelector('[data-k="g"][data-i="'+i+'"] input');
    return el&&el.checked?1:0;});
  var mel=ov.querySelector('[data-k="m"][data-i="0"] input');
  var m0=mel&&mel.checked?1:0;
  var gg=gs[0]&&gs[1]&&gs[2];
  var t=gg&&m0?'T1':gg?'T2':m0?'T3':'T4';
  ov.querySelectorAll('#gvType span').forEach(function(s){
    s.classList.toggle('on',s.dataset.t===t);
  });
  ov.querySelector('#gvUnkWrap').style.display=(t==='T2'||t==='T4')?'':'none';
}
function typeFormHTML(cur){
  return '<div class="gv-sec">判定（自动，可改判）</div><div class="gv-type" id="gvType">'+
    ['T1','T2','T3','T4'].map(function(t){
      return '<span data-t="'+t+'" class="'+(cur===t?'on':'')+'">'+TYPE_META[t].label+'</span>';
    }).join('')+'</div>'+
    '<div id="gvUnkWrap" style="display:none">'+
      '<div class="gv-sec">已知未知清单（判为 T2/T4 时填写——探针的种子）</div>'+
      '<textarea id="gvUnk" rows="3" placeholder="还不知道的东西，每行一条（真 T4 连不知道什么都不知道——列不出来本身就是信号）"></textarea></div>';
}
function readTypeForm(ov){
  return {
    goal:[0,1,2].map(function(i){
      var el=ov.querySelector('[data-k="g"][data-i="'+i+'"] input');
      return el&&el.checked?1:0;}),
    method:(function(){
      var el=ov.querySelector('[data-k="m"][data-i="0"] input');
      return [el&&el.checked?1:0];})(),
    unknowns:ov.querySelector('#gvUnk').value.split('\n')
      .map(function(s){return s.trim()}).filter(Boolean)
  };
}
export function govTypeDialog(node,after){
  injectCSS();
  var g=(node.gov&&node.gov.goal)||[0,0,0];
  var m=(node.gov&&node.gov.method)||[0];
  var unknowns=(node.gov&&node.gov.unknowns||[]).join('\n');
  var cur=(node.gov&&node.gov.type)||null;
  var body='<div class="gv-sec">目标清晰三问</div>'+qRows(GOAL_Q,g,'g')+
    '<div class="gv-sec">方法清晰（一问）</div>'+qRows(METHOD_Q,m,'m')+
    typeFormHTML(cur)+
    '<div class="gv-note">判定=证据组合：目标三问全勾＋方法一问勾=T1；只目标清=T2；只方法清=T3；双糊=T4。'+
    '型定即定（重定型已取消）；T2 自动建探索区/执行区，T4 只许探针（探索完成后回转型）。</div>';
  var ui=overlay('定型：'+node.title,body,function(ov){
    var pick=ov.querySelector('#gvType span.on');
    if(!pick){govToast('请选择型别');return false}
    var f=readTypeForm(ov);
    if((pick.dataset.t==='T2'||pick.dataset.t==='T4')&&!f.unknowns.length){
      govToast('判为 '+pick.dataset.t+' 需列出「还不知道什么」（探针种子）');return false}
    M.setGov(node,{type:pick.dataset.t,goal:f.goal,method:f.method,unknowns:f.unknowns});
    govToast('已定型 '+pick.dataset.t+'（一步可撤销）');
    if(after)after();
  },'落型');
  bindTypeForm(ui,cur,unknowns);
}
/* GV1.1 已知未知清单单独编辑（2026-11-18）：定型后仍可补齐/修订——它是活的探针种子，
   不该被锁在定型表单里；只写 gov.unknowns（型别与判型证据不动）。 */
export function govUnknownsDialog(node,after){
  injectCSS();
  var cur=((node.gov&&node.gov.unknowns)||[]).join('\n');
  var body='<div class="gv-sec">已知未知清单 · 每行一条</div>'+
    '<textarea id="gvUnkEdit" rows="6" placeholder="还不知道的东西，每行一条（如：哪条实验路线可行）">'+esc(cur)+'</textarea>'+
    '<div class="gv-note">T2/T4 的探针种子：能列出来本身就是方法较清晰的信号。保存后可随时回来修订。</div>';
  overlay('已知未知 · '+node.title,body,function(ov){
    var list=ov.querySelector('#gvUnkEdit').value.split('\n')
      .map(function(s){return s.trim()}).filter(Boolean);
    var saved=null;
    try{saved=M.setUnknowns(node,list)}
    catch(e){govToast(esc(e.message));return false}
    var n=saved&&saved.gov&&saved.gov.unknowns?saved.gov.unknowns.length:list.length;
    govToast(n?'已保存 '+n+' 条已知未知（一步可撤销）':'已清空已知未知');
    if(after)after();
    return true;
  },'保存');
}
/* ================= 建分支 · 定型合一（2026-11-05：与 Wood 同口径——先选后建） =================
   P1 根「＋」不再"先出内联框命名→再补定型弹窗"，一个表单一次完成：
   分支名＋两问（选 C）＋判型 → 落型即建分支（一步撤销），建完自动选中出详情。 */
export function govBranchDialog(root,after){
  injectCSS();
  var body='<div class="gv-sec">分支名称</div>'+
    '<input type="text" id="nbT" placeholder="分支名（如：论文实验 / 搭环境）">'+
    '<div class="gv-sec">目标清晰三问</div>'+qRows(GOAL_Q,[0,0,0],'g')+
    '<div class="gv-sec">方法清晰（一问）</div>'+qRows(METHOD_Q,[0],'m')+
    typeFormHTML(null)+
    '<div class="gv-note">先定型再推进（R84）：判定=证据组合（两清=T1/目标清=T2/方法清=T3/双糊=T4）。</div>';
  var ui=overlay('建分支 · '+root.title,body,function(ov){
    var title=ov.querySelector('#nbT').value.trim();
    if(!title){govToast('分支名必填');return false}
    var pick=ov.querySelector('#gvType span.on');
    if(!pick){govToast('请选择型别');return false}
    var f=readTypeForm(ov);
    if((pick.dataset.t==='T2'||pick.dataset.t==='T4')&&!f.unknowns.length){
      govToast('判为 '+pick.dataset.t+' 需列出「还不知道什么」（探针种子）');return false}
    try{
      M.snapshot();                                   /* 建分支＋定型=一步撤销 */
      var node=M.addSubtask(root,{title:title,hours:0,lvl:'top'},{noUndo:true});
      M.setGov(node,{type:pick.dataset.t,goal:f.goal,method:f.method,unknowns:f.unknowns},{noUndo:true});
      govToast('分支「'+title+'」已建 · '+pick.dataset.t+'（一步可撤销）');
      if(after)after(node);
      return true;
    }catch(e){govToast(esc(e.message));return false}
  },'建分支');
  bindTypeForm(ui,null,'');
  setTimeout(function(){
    var el=ui.ov.querySelector('#nbT');
    if(el){el.focus();}
  },30);
}

/* ================= GV3 开关表摘要卡 ================= */
var SWITCH=[
  ['契约写法','规格式：终态+期限+非目标','终态写死；方法区标"未冻结"','不写终态；假设目标 vN+验证点','探针契约：问题+继续/放弃条件'],
  ['分解时机','唯一允许一次拆到底','清楚部分现在拆；方法区不许拆','方法即分解，每步交付增量','禁止结构分解，只拆探针'],
  ['树的形状','满树（一次到位）','半满+冻结标记的空区','浅树+迭代','空壳，只有探针'],
  ['里程碑语义','交付型关卡','学习型关卡（方法冻结）','每轮交付即检查点','无里程碑，只有探针序列'],
  ['排期密度','完整排到每一周','只排当前波；下游封锁','短周期迭代，每轮回问目标','无日程，只批探针投入'],
  ['目标写法','绩效目标可以','探索区用学习目标','版本化目标','只有问题，没有指标'],
  ['风险动作','监控偏差，不重规划','每探针预设放弃条件+预验尸','非目标约束；每轮出版本号','探针便宜、快、可失败'],
  ['终点','规格符合','目标达成','满意度','学到什么+续不继续'],
  ['迁移信号','外部冲击使方法失效→T2','方法冻结→T1（主通道）','目标版本被接受→T1/T2 收尾','清方法→T2；清目标→T3；失败→关闭']
];
export function switchCard(node){
  injectCSS();
  var t=(node.gov&&node.gov.type)||'T1';
  var col={T1:1,T2:2,T3:3,T4:4}[t];
  var body='<table class="gv-tbl"><tr><th>机制</th><th>'+TYPE_META[t].label+'</th></tr>'+
    SWITCH.map(function(r){return'<tr><td>'+r[0]+'</td><td>'+r[col]+'</td></tr>'}).join('')+'</table>'+
    '<div class="gv-note">'+(node.gov&&node.gov.typedAt
      ?'定型于 '+new Date(node.gov.typedAt).toLocaleString()+(node.gov.due?' · 待重定型':'')
      :'')+'</div>';
  overlay('开关表 · '+node.title+'〔'+TYPE_META[t].label+'〕',body,null);
}

/* ================= GV4 冻结 / 封锁设置 ================= */
export function govFreeze(node,after){
  injectCSS();
  overlay('冻结方法区：'+node.title,
    '<div class="gv-note">冻结=一次性收敛事件：写 freeze 事件，该分支下游封锁整体解除，'+
    '学习型里程碑点亮依据即此。一步可撤销。</div>',function(){
      M.freezeMethod(node);
      govToast('方法已冻结——下游解锁（一步可撤销）');
      if(after)after();
    },'确认冻结');
}
export function govLockDialog(node){
  injectCSS();
  var cur=node.lock||{scope:'down',mode:'transient',reason:''};
  var body='<div class="gv-type" id="gvLk">'+
    '<span data-v="down" class="'+(cur.scope==='down'?'on':'')+'">锁下游（T2 暂态）</span>'+
    '<span data-v="self" class="'+(cur.scope==='self'?'on':'')+'">锁自身（T4 常态）</span>'+
    '<span data-v="off">解除封锁</span></div>'+
    '<input type="text" id="gvRs" placeholder="原因（选填）" value="'+esc(cur.reason||'')+'">';
  var ui=overlay('封锁设置：'+node.title,body,function(ov){
    var v=ov.querySelector('#gvLk span.on');
    if(!v){govToast('请选择');return false}
    if(v.dataset.v==='off'){M.setLock(node,null);govToast('已解除封锁')}
    else M.setLock(node,{scope:v.dataset.v,
      mode:v.dataset.v==='self'?'standing':'transient',
      reason:ov.querySelector('#gvRs').value.trim()});
  });
  ui.ov.querySelectorAll('#gvLk span').forEach(function(s){
    s.onclick=function(){
      ui.ov.querySelectorAll('#gvLk span').forEach(function(x){x.classList.remove('on')});
      s.classList.add('on');
    };
  });
}

/* ================= GV6 建探针卡 ================= */
/* ================= GV18 增量卡（T3·✅F/R85/R90） ================= */
export function govAddIncrement(parent,after){
  injectCSS();
  const body='<input type="text" id="ivT" placeholder="增量标题（本轮交付的半成品）">'+
    '<textarea id="ivV" rows="2" placeholder="本轮验证点（必填，R85）：这个增量交付后要验证什么假设"></textarea>'+
    '<input type="text" id="ivH" placeholder="工时（默认 2h）">'+
    '<div class="gv-note">T3 流程切：每轮 2–3 张增量、远期不预切；完成时回问→出目标版本（R90）。</div>';
  overlay('建增量卡：'+parent.title,body,function(ov){
    const verify=ov.querySelector('#ivV').value;
    if(!verify.trim()){govToast('本轮验证点必填（R85）——这个增量交付后要验证什么假设');return false}
    guardMut(function(){
      M.addIncrement(parent,{
        title:ov.querySelector('#ivT').value,
        verify:verify,
        hours:+ov.querySelector('#ivH').value||2});
    });
    govToast('增量卡已建——完成时将提示回问出目标版本');
    if(after)after();
    return true;
  },'建卡');
}

/** GV18 按 effType 分流建卡：返回该分支当前的「＋」应建卡型（或 null=拦截提示）。 */
export function nextCardKind(branch){
  if(!branch)return{kind:'task'};
  const t=(branch.gov&&branch.gov.type)||effTypeOfChain(branch);
  if(!t)return{kind:null,reason:'未定型（R84）——先定型再分解'};
  if(t==='T3')return{kind:'increment'};
  if(t==='T4')return{kind:'probe'};
  if(t==='T2')return{kind:'task'};   /* 已清楚区交付卡；方法区走探针入口（分支详情） */
  return{kind:'task'};               /* T1 交付卡 */
}
function effTypeOfChain(n){for(var x=n;x;x=x.parent){if(x.gov&&x.gov.type)return x.gov.type}return null}

export function govAddProbe(parent,after){
  injectCSS();
  /* buy 锁定规则：层随域定——T2 探针只买方法；T4 双域（方法域/目标域）各自锁定；
     子探针继承根探针不可改。T4 分支本体直接建（无域时）可二选一。 */
  var t=effTypeOf(parent);
  var parentBuy=isProbe(parent)?(parent.probe&&parent.probe.buy):null;
  var buyFixed=parentBuy||
    (t==='T2'?'method':
    (parent.zone==='method'?'method':
    (parent.zone==='goal'?'goal':null)));
  var buyNote=parentBuy?'（继承根探针，不可改——R85）'
    :(parent.zone==='method'?'（方法域——本域探针只买方法）'
    :(parent.zone==='goal'?'（目标域——本域探针只买目标）'
    :'（T2 目标已清——<b>只探方法</b>；要探目标请用 T4）'));
  var buyHTML=buyFixed
    ?'<div class="gv-note">买'+(buyFixed==='goal'?'目标':'方法')+buyNote+'</div>'
    :'<div class="gv-type" id="pvBuy"><span data-v="method" class="on">买方法</span>'+
     '<span data-v="goal">买目标</span></div>'+
     '<div class="gv-note">T4 双糊——可买方法也可买目标（决策节点，探针落定后按结论原地回转型）。</div>';
  var body='<input type="text" id="pvQ" placeholder="问题（学习目标写法：跑通/搞清/确认，不写指标）">'+
    buyHTML+
    '<input type="text" id="pvGo" placeholder="继续条件（选填，如：误差<Z → 提议冻结）">'+
    '<input type="text" id="pvStop" placeholder="放弃条件（必填，如：两周环境仍不通）">'+
    '<input type="text" id="pvCap" placeholder="工时参考（默认 2）">'+
    '<div class="gv-note">每分支同时只批一个探针（R86 名额）；可落周/日占容量；放弃是预设合法出口。</div>';
  var ui=overlay('建探针卡：'+parent.title,body,function(ov){
    var sel=ov.querySelector('#pvBuy span.on');
    var bv=buyFixed||(sel&&sel.dataset.v)||'method';
    /* T4 双域归位（2026-11-06）：探针建在 T4 分支本体上时，按 buy 落进对应域分支
       ——「方法探针」域只收买方法的，「目标探针」域只收买目标的（层随域定）。 */
    var host=parent;
    if(t==='T4'&&!parent.zone&&!isProbe(parent)){
      var dom=(parent.children||[]).find(function(c){
        return c.zone===(bv==='goal'?'goal':'method')});
      if(dom)host=dom;
    }
    var made=null;
    guardMut(function(){
      made=M.addProbe(host,{
        question:ov.querySelector('#pvQ').value,
        buy:bv,
        goCond:ov.querySelector('#pvGo').value,
        stopCond:ov.querySelector('#pvStop').value,
        cap:+ov.querySelector('#pvCap').value||2});
    });
    govToast('探针卡已建（买'+(bv==='goal'?'目标':'方法')+'）——可拖入周/日作投入预留');
    if(after)after(made);   /* 回调带回新建探针（宿主可接着落月/落周，P2 用） */
    return true;
  },'建卡');
  ui.ov.querySelectorAll('#pvBuy span').forEach(function(s){
    s.onclick=function(){
      ui.ov.querySelectorAll('#pvBuy span').forEach(function(x){x.classList.remove('on')});
      s.classList.add('on');
    };
  });
}

/* ================= GV7 落定 ================= */
export function govSettle(node,after){
  injectCSS();
  var p=node.probe||{};
  var judge=probeNeedsJudgment(node,today().d);
  var body='<div class="gv-note">问题：'+esc(p.question||node.title)+
    ' ｜ 上限 '+(node.hours||0)+'h'+((p.rolls)?' · 已滚动 '+p.rolls+' 次':'')+
    (judge?'<br><b style="color:var(--lx-warn,#D9A13E)">投入上限已耗尽/超期——本次必须做出判定</b>':'')+'</div>'+
    '<div class="gv-sec">结论（必填 · 答案交割 / 冻结提案的原料）</div>'+
    '<textarea id="svC" rows="3" placeholder="一句话答案：这个探针问出了什么？"></textarea>'+
    '<div class="gv-type" id="svOut"><span data-v="continue" class="on">继续（信息支持推进）</span>'+
    '<span data-v="abandon">放弃（预设合法出口）</span></div>'+
    '<div class="gv-sec">决策记录（选填 · 为什么这样判断 / 证据 / 下一步）</div>'+
    '<textarea id="svN" rows="3" placeholder="例如：路线A在两组数据上稳定复现；放弃原因 / 取舍 / 后续动作"></textarea>';
  var ui=overlay('落定探针：'+node.title,body,function(ov){
    var v=ov.querySelector('#svOut span.on');
    guardMut(function(){
      M.settleProbe(node,{outcome:v.dataset.v,
        conclusion:ov.querySelector('#svC').value,
        note:ov.querySelector('#svN').value});
    });
    govToast(v.dataset.v==='continue'?'已落定（继续）':'已落定（放弃·合法出口）');
    if(after)after();
    return true;
  },'落定');
  ui.ov.querySelectorAll('#svOut span').forEach(function(s){
    s.onclick=function(){
      ui.ov.querySelectorAll('#svOut span').forEach(function(x){x.classList.remove('on')});
      s.classList.add('on');
    };
  });
}
/* GV7.1 已落定探针的决策记录（2026-11-18）：结论/理由可补可改，判定结果不变。
   落定后探针窗只显示 20 字摘要——决策的具体内容必须有地方看/改。 */
export function govProbeDecisionDialog(node,after){
  injectCSS();
  var s=node&&node.probe&&node.probe.settled;
  if(!s){govToast('这个探针还没有落定');return}
  var body='<div class="gv-note">问题：'+esc(node.probe.question||node.title)+
    ' ｜ '+(s.outcome==='continue'?'落定：继续':'落定：放弃')+
    (s.at?' · '+new Date(s.at).toLocaleString():'')+'</div>'+
    '<div class="gv-sec">结论（答案交割 · 必填）</div>'+
    '<textarea id="pdC" rows="3" placeholder="这个探针问出了什么？">'+esc(s.conclusion||'')+'</textarea>'+
    '<div class="gv-sec">决策记录（为什么这样判断 / 证据 / 下一步）</div>'+
    '<textarea id="pdN" rows="4" placeholder="例如：两组数据都指向路线A；放弃原因 / 取舍 / 后续动作">'+esc(s.note||'')+'</textarea>'+
    '<div class="gv-note">落定后的补充：结论与理由可修订，继续/放弃的判定不变；每次修订记入治理事件。</div>';
  overlay('决策记录 · '+node.title,body,function(ov){
    var c=ov.querySelector('#pdC').value;
    if(!c.trim()){govToast('结论必填');return false}
    try{M.updateProbeSettled(node,{conclusion:c,note:ov.querySelector('#pdN').value})}
    catch(e){govToast(esc(e.message));return false}
    govToast('决策记录已更新');
    if(after)after();
    return true;
  },'保存');
}

/* ================= GV8 依赖选择 ================= */
export function govDeps(node,after){
  injectCSS();
  var cur=(node.dependsOn||[]).slice();
  var items=[];
  (function w(n){
    if(n!==node&&n!==data.root&&n.id!==data.root.id)items.push(n);
    n.children.forEach(w);
  })(data.root);
  var listHTML=items.map(function(n){
    var depth='';for(var x=n.parent;x&&x.parent;x=x.parent)depth+='· ';
    return '<div class="gv-item'+(cur.indexOf(n.id)>=0?' on':'')+'" data-id="'+n.id+'">'+
      depth+esc(n.title)+(n.extWait?' ⏳外部等待':'')+'</div>';
  }).join('');
  var ui=overlay('依赖：'+node.title+'（可多选，B 依赖 A = B 要等 A）',
    '<input type="text" id="dpS" placeholder="搜索…">'+
    '<div class="gv-list" id="dpL">'+listHTML+'</div>'+
    '<div class="gv-note">限同一棵树；成环会被拒绝（R69）；外部等待请在任务详情标 ⏳。</div>',
    function(ov){
      var ids=[].map.call(ov.querySelectorAll('.gv-item.on'),function(el){return +el.dataset.id});
      guardMut(function(){M.setDeps(node,ids)});
      govToast('依赖已更新');
      if(after)after();
    },'保存');
  ui.ov.querySelector('#dpS').addEventListener('input',function(e){
    var q=e.target.value.trim();
    ui.ov.querySelectorAll('.gv-item').forEach(function(el){
      el.style.display=!q||el.textContent.indexOf(q)>=0?'':'none';
    });
  });
  ui.ov.querySelector('#dpL').addEventListener('click',function(e){
    var it=e.target.closest('.gv-item');
    if(it)it.classList.toggle('on');
  });
}
export function govExtWait(node){
  if(node.extWait){
    M.toggleExtWait(node,false);
    govToast('已取消外部等待');
    return;
  }
  /* 时间维度（2026-11-17）：可选填写预计返回日——用于已等天数与超期提示 */
  var d=prompt('预计返回日期（可留空）\n格式 YYYY-MM-DD，例如 2027-03-15','');
  if(d===null)return;                       /* 取消 */
  d=(d||'').trim();
  if(d&&!/^\d{4}-\d{2}-\d{2}$/.test(d)){govToast('日期格式应为 YYYY-MM-DD');return}
  M.toggleExtWait(node,true,d||undefined);
  govToast('已标外部等待'+(d?'（预计 '+d+' 返回）':'')+'——不催办，到货后点「外部已到货」');
}

/* ================= GV10 终点 ================= */
export function govClose(node,after){
  injectCSS();
  var body='<div class="gv-type" id="clK"><span data-v="satisfied" class="on">满意即止（T3 合法终点）</span>'+
    '<span data-v="abandoned">放弃关闭（T4 预设出口）</span></div>'+
    '<input type="text" id="clN" placeholder="一句话小结/原因（选填，将留痕）">'+
    '<div class="gv-note">子树全部视为终态（派生，不改写子叶）；从负载/欠账/逾期统计剔除；一步可撤销。</div>';
  var ui=overlay('终点：'+node.title,body,function(ov){
    var v=ov.querySelector('#clK span.on');
    M.closeBranch(node,{kind:v.dataset.v,note:ov.querySelector('#clN').value});
    govToast(v.dataset.v==='satisfied'?'已满意即止':'已放弃关闭（留痕）');
    if(after)after();
  });
  ui.ov.querySelectorAll('#clK span').forEach(function(s){
    s.onclick=function(){
      ui.ov.querySelectorAll('#clK span').forEach(function(x){x.classList.remove('on')});
      s.classList.add('on');
    };
  });
}

/* ================= GV11 目标版本 + 治理记录 ================= */
export function govGoalVersion(){
  injectCSS();
  var body='<input type="text" id="gvG2" placeholder="假设目标一句话（本轮版）">'+
    '<input type="text" id="gvV2" placeholder="下一轮验证点">';
  overlay('出目标版本（T3·R75）：'+data.root.title,body,function(ov){
    guardMut(function(){M.addGoalVersion(data.root,{
      goal:ov.querySelector('#gvG2').value,verify:ov.querySelector('#gvV2').value})});
    govToast('目标版本已追加（v 单调递增）');
  },'追加');
}
var EV_ZH={retype:'定型',freeze:'冻结',goalv:'目标版本',close:'终点',
  override:'解锁越过','probe-set':'建探针','probe-settle':'探针落定',
  'probe-decide':'决策记录'};
export function govRecords(){
  injectCSS();
  var root=data.root;
  var gv=(root.goalVersions||[]).slice().reverse().map(function(v){
    return '<tr><td>v'+v.v+'</td><td>'+esc(v.goal)+'</td><td>'+esc(v.verify||'')+'</td><td>'+
      new Date(v.at).toLocaleDateString()+'</td></tr>';
  }).join('');
  var ev=(root.events||[]).slice().reverse().slice(0,60).map(function(e){
    var n=e.nid!=null?nodeOf(e.nid):null;
    return '<tr><td>'+new Date(e.at).toLocaleString().slice(0,-3)+'</td><td>'+
      (EV_ZH[e.type]||e.type)+'</td><td>'+esc(n?n.title:'')+'</td><td>'+esc(e.note||'')+'</td></tr>';
  }).join('');
  overlay('治理记录：'+root.title,
    (gv?'<div class="gv-sec">目标版本（R75）</div><table class="gv-tbl"><tr><th>v</th><th>假设目标</th><th>验证点</th><th>日期</th></tr>'+gv+'</table>':'')+
    '<div class="gv-sec">事件流（R76·最近 60 条）</div>'+
    '<table class="gv-tbl"><tr><th>时间</th><th>事件</th><th>对象</th><th>说明</th></tr>'+
    (ev||'<tr><td colspan="4">暂无</td></tr>')+'</table>',null);
}

/* ================= Wood 三问定刀（拆通用「＋」，2026-11-05） =================
   Wood 域点「＋」不再直接建任务：先三问选刀（顺序不可乱——做了才知道→动态；
   顺序纠缠→协调；东西多→部件），三刀各用各的建卡形态：
   部件=清单一次建全（100% 规则）；协调=建卡即连前置边；动态=单张滚动限本轮。
   入口形态即方法论，不存 knife 标注（即用即弃）。 */
export function govWoodDialog(parent,after,opts){
  injectCSS();
  const openN=(parent.children||[]).filter(function(c){
    return !c.closed&&(c.progress||0)<1&&!c.abandoned;}).length;
  const KNIVES=[
    {k:'dyn',label:'🌊 动态刀',q:'做了才知道下一步？',
      hint:'只切当前轮 2–3 张，做完看结果再切下一轮；远期不预切。'},
    {k:'coord',label:'🔗 协调刀',q:'顺序纠缠（谁等谁）？',
      hint:'先列动作再连边——顺序即结构：建卡时直接选它的前置。'},
    {k:'part',label:'🧩 部件刀',q:'东西多、能穷举？',
      hint:'一次切全：每行一张卡（MECE）；合计必须=父任务的 100%。'}];
  const sibs=(parent.children||[]).filter(function(c){
    return c.kind!=='probe'&&!c.zone;});
  const body='<div class="gv-type" id="wkK">'+KNIVES.map(function(n,i){
      return '<span data-k="'+n.k+'" class="'+(i===0?'on':'')+'" title="'+esc(n.q)+'">'+
        n.label+'<br><small>'+esc(n.q)+'</small></span>';}).join('')+'</div>'+
    '<div id="wkPaneDyn"><input type="text" id="wkDynT" placeholder="本轮要做的下一步（做完看结果再切）">'+
      '<div class="gv-note">本分支当前未完成 '+openN+' 张'+(openN>=3?'——已到本轮建议上限，先做完再切下一轮（提示不拦截）':'（建议一轮 2–3 张）')+'</div></div>'+
    '<div id="wkPaneCoord" style="display:none"><input type="text" id="wkCoT" placeholder="动作标题">'+
      '<div class="gv-sec">这张卡等谁？（前置，可多选——顺序即结构）</div>'+
      '<div class="gv-list" id="wkCoD">'+(sibs.length?sibs.map(function(c){
        return '<div class="gv-item" data-id="'+c.id+'">'+esc(c.title)+'</div>';}).join(''):
        '<div class="gv-item none" style="color:var(--lx-text-3)">（本分支还没有卡——第一张不需要前置）</div>')+'</div></div>'+
    '<div id="wkPanePart" style="display:none"><textarea id="wkPt" rows="5" placeholder="每行一张交付卡（MECE 穷举）\n例如：\n装数据库\n配后端依赖\n写种子数据"></textarea>'+
      '<div class="gv-note">查漏检查单：采购 / 依赖 / 学习成本 / 评审返工 / 外部等待 / 数据 —— 列出的卡合计=100% 才算切完。</div></div>';
  const ui=overlay('Wood 三问定刀：'+parent.title,body,function(ov){
    const k=ov.querySelector('#wkK span.on').dataset.k;
    const lane=opts&&opts.lane;                       /* 探针下：'try'探索期 / 'exec'落定后执行 */
    const extra=opts&&opts.extra||{};                 /* 透传字段（T3 goalRef 等） */
    const lf=function(e2){var f={title:'',hours:2,lvl:parent.lvl||'top'};
      if(lane)f.wlane=lane;return Object.assign(Object.assign({},extra),f,e2||{})};
    try{
      if(k==='part'){
        const lines=ov.querySelector('#wkPt').value.split('\n')
          .map(function(s){return s.trim()}).filter(Boolean);
        if(!lines.length){govToast('部件刀：至少一行=一张卡');return false}
        M.snapshot();                                  /* 清单=一步撤销 */
        let made=0,warns=[];
        lines.forEach(function(t){
          if(t===parent.title)warns.push('与父级同名：'+t);
          try{M.addSubtask(parent,lf({title:t}),{noUndo:true});made++}
          catch(e){warns.push(t+'：'+e.message)}});
        govToast('部件刀：已建 '+made+' 张——合计=100% 了吗？'+(warns.length?'（'+warns[0]+'）':''));
      }else if(k==='coord'){
        const t=ov.querySelector('#wkCoT').value.trim();
        if(!t){govToast('协调刀：动作标题必填');return false}
        M.snapshot();
        const c=M.addSubtask(parent,lf({title:t}),{noUndo:true});
        const ids=[].map.call(ov.querySelectorAll('#wkCoD .gv-item.on'),function(el){return +el.dataset.id});
        if(ids.length){try{M.setDeps(c,ids,{noUndo:true})}catch(e){govToast(esc(e.message))}}
        govToast('协调刀：已建「'+t+'」'+(ids.length?'＋'+ids.length+' 条前置边':'——下一张建议连上前一张'));
      }else{
        const t=ov.querySelector('#wkDynT').value.trim();
        if(!t){govToast('动态刀：先写下本轮这一步');return false}
        M.addSubtask(parent,lf({title:t}));
        govToast(openN>=3?'动态刀：已建（未完成 '+(openN+1)+' 张——建议先做完本轮再切）':'动态刀：已建——做完看结果再切下一步');
      }
    }catch(e){govToast(esc(e.message))}
    if(after)after();
    return true;
  },'定刀建卡');
  ui.ov.querySelectorAll('#wkK span').forEach(function(s){
    s.onclick=function(){
      ui.ov.querySelectorAll('#wkK span').forEach(function(x){x.classList.remove('on')});
      s.classList.add('on');
      const k=s.dataset.k;
      ui.ov.querySelector('#wkPaneDyn').style.display=k==='dyn'?'':'none';
      ui.ov.querySelector('#wkPaneCoord').style.display=k==='coord'?'':'none';
      ui.ov.querySelector('#wkPanePart').style.display=k==='part'?'':'none';
    };
  });
  ui.ov.querySelector('#wkCoD').addEventListener('click',function(e){
    const it=e.target.closest('.gv-item');
    if(it&&it.dataset.id)it.classList.toggle('on');
  });
}

/* ================= GV11·T3 出下一版（内化进树，2026-11-14 拍板） =================
   T3 分支卡的＋＝出下一版：
   - 新版本自动成为当前版本（当前版本只能靠新增推进——不再手动切换）
   - 起点二选一：从零开始 / 从某个已有版本继承（复制该版任务的标题·工时·结构，
     排期与进度清零——新版本是新的一轮执行）
   - 出新版时：旧版本里已排期（assignM/W/D）的任务标记「T3已放弃」——
     脱离排期、脱离今日清单，旧版本整体转为只读历史档案 */
export function govGoalVersionDialog(br,refresh){
  injectCSS();
  var gt=br.goalTree||{goals:{},sel:null};
  var vers=Object.keys(gt.goals||{}).map(function(k){return {_id:k,v:gt.goals[k].v,goal:gt.goals[k].goal}})
    .sort(function(a,b){return (a.v||0)-(b.v||0)});
  var body=
    '<div class="gv-sec">新一轮的目标一句话</div>'+
    '<input type="text" id="gvgGoal" placeholder="完成时世界多了什么（可观察终态）">'+
    '<div class="gv-sec">验证点（可选）</div>'+
    '<input type="text" id="gvgVerify" placeholder="怎么算验证达成">'+
    '<div class="gv-sec">起点</div>'+
    '<div class="gv-type" id="gvgStart">'+
      '<span data-k="blank" class="on">从零开始<br><small>空版本，重新规划此目标</small></span>'+
      '<span data-k="inherit">继承已有版本<br><small>复制该版任务（排期清零）</small></span></div>'+
    '<div id="gvgFromWrap" style="display:none">'+
      '<div class="gv-sec">继承自哪个版本</div>'+
      '<div class="gv-list" id="gvgFrom">'+(vers.length?vers.map(function(g,i){
        return '<div class="gv-item'+(i===vers.length-1?' on':'')+'" data-id="'+g._id+'">v'+(g.v||'?')+' · '+esc(g.goal||'')+'</div>'}).join(''):
        '<div class="gv-item none">（还没有版本可继承）</div>')+'</div></div>';
  var ui=overlay('出下一版：'+br.title,body,function(ov){
    var goal=ov.querySelector('#gvgGoal').value.trim();
    if(!goal){govToast('目标一句话必填');return false}
    var verify=ov.querySelector('#gvgVerify').value.trim();
    var inherit=ov.querySelector('#gvgStart span.on').dataset.k==='inherit';
    var fromEl=ov.querySelector('#gvgFrom .gv-item.on');
    var fromId=inherit&&fromEl?String(fromEl.dataset.id):null;
    if(inherit&&!fromId){govToast('请选择要继承的版本');return false}
    guardMut(function(){
      M.snapshot();
      var g=br.goalTree||(br.goalTree={goals:{},sel:null});
      var maxV=0;Object.keys(g.goals).forEach(function(k){maxV=Math.max(maxV,g.goals[k].v||0)});
      var nid=String(allocId());
      g.goals[nid]={v:maxV+1,goal:goal,verify:verify||'',parents:g.sel?[g.sel]:[]};
      g.sel=nid;                          /* 当前版本推进（只能靠新增推进） */
      var made=fromId?copyVersionTasks(br,fromId,nid):0;
      /* 旧版本里已排期的任务 → T3已放弃（脱离排期，留档只读） */
      var dropped=0;
      Object.keys(g.goals).forEach(function(ref){
        if(ref===nid)return;
        (br.children||[]).forEach(function(c){
          if(String(c.goalRef||'')!==ref)return;
          (function w(x){
            if((x.assignM||x.assignW||x.assignD)&&!x.abandoned&&!x.closed){x.abandoned=true;x.t3drop=true;dropped++}
            (x.children||[]).forEach(w);
          })(c);
        });
      });
      br._t3view=nid;                     /* 新版本展开 */
      M.touch();
      govToast('已出 v'+(maxV+1)+'（当前版本）'+
        (fromId?' · 继承复制 '+made+' 张':'')+
        (dropped?' · 旧版 '+dropped+' 张已排期任务标为 T3已放弃':''));
      refresh&&refresh();
    });
  },'出下一版');
  var st=ui.ov.querySelector('#gvgStart');
  st.querySelectorAll('span').forEach(function(sp){
    sp.onclick=function(){
      st.querySelectorAll('span').forEach(function(x){x.classList.remove('on')});
      sp.classList.add('on');
      ui.ov.querySelector('#gvgFromWrap').style.display=sp.dataset.k==='inherit'?'':'none';
    };
  });
  var fl=ui.ov.querySelector('#gvgFrom');
  fl.querySelectorAll('.gv-item[data-id]').forEach(function(it){
    it.onclick=function(){
      fl.querySelectorAll('.gv-item').forEach(function(x){x.classList.remove('on')});
      it.classList.add('on');
    };
  });
}
/* 版本继承：复制 fromRef 版本的任务树（标题/工时/结构/依赖边；排期·进度清零，
   探针不随版本复制——探索过程留在旧版档案里）。经 addSubtask 走写管线。 */
function copyVersionTasks(br,fromRef,newRef){
  var idMap={},pairs=[];
  function cp(src,parent){
    var n=M.addSubtask(parent,{title:src.title,hours:src.hours||0,
      lvl:src.lvl||'top',
      kind:src.kind==='increment'?'increment':'task',
      wlane:src.wlane||undefined,
      extWait:src.extWait?true:undefined,
      goalRef:src.goalRef?newRef:undefined},{noUndo:true});
    /* 排期清零：addSubtask 的「分配继承」会把兄弟/祖先的 assignM/W/D 带上新卡——
       版本继承只复制结构（标题/工时/依赖），新版本是新的一轮执行（2026-11-14 拍板） */
    delete n.assignM;delete n.assignW;delete n.assignD;delete n.makeup;
    idMap[src.id]=n;pairs.push({src:src,node:n});
    (src.children||[]).forEach(function(ch){
      if(ch.abandoned||ch.closed)return;
      if(ch.kind==='probe')return;
      cp(ch,n);
    });
    return n;
  }
  var made=0;
  (br.children||[]).slice().forEach(function(c){    /* slice：边遍历边追加新卡 */
    if(c.abandoned||c.closed)return;
    if(String(c.goalRef||'')!==String(fromRef))return;
    cp(c,br);made++;
  });
  /* 依赖边按 idMap 重挂（指向复制集之外的依赖丢弃） */
  pairs.forEach(function(p){
    if(!p.src.dependsOn||!p.src.dependsOn.length)return;
    var ids=p.src.dependsOn.map(function(id){return idMap[id]}).filter(function(x){return !!x});
    if(ids.length){try{M.setDeps(p.node,ids,{noUndo:true})}catch(e){}}
  });
  return made;
}
/* ================= 探针执行面（2026-11-05） =================
   探针下引出 Wood 动作不是"分解"——不走三问定刀：轻表单一个个引出（滚动），
   做完看结果再引下一个（✅K 尝试动作=普通交付卡，完成=勾选，为落定提供证据）。
   正式 Wood 分解（三选一）只在探针落定后出现（落定即长 Wood）。 */
export function govTryDialog(parent,after){
  injectCSS();
  var body='<input type="text" id="tyT" placeholder="尝试动作（做完看结果，再决定下一个）">'+
    '<div class="gv-note">探针的执行面——不是正式分解：滚动式一个个引出；完成=勾选（仅"该次已做"），探针的结束仍唯一走落定。</div>';
  overlay('引出尝试动作 ◇ '+parent.title,body,function(ov){
    var t=ov.querySelector('#tyT').value.trim();
    if(!t){govToast('动作名必填');return false}
    try{M.addSubtask(parent,{title:t,hours:2,lvl:parent.lvl||'top'});}
    catch(e){govToast(esc(e.message));return false}
    govToast('尝试动作已引出——做完看结果，再引下一个');
    if(after)after();
    return true;
  },'引出');
}

/* 落定探针的执行 Wood＝真实任务（2026-11-06）：探针已落月的，新 Wood 自动继承月份——
   否则它在月度全任务视图里没有着落（P1 右键/侧窗两条创建路径都走这里）。 */
export function inheritExecWoodMonth(probe){
  var mk=probe.assignM;
  if(!mk)return;
  (probe.children||[]).forEach(function(c){
    if(c.kind!=='probe'&&c.wlane==='exec'&&!c.abandoned&&!c.assignM){
      try{M.assignPeriod(c,'m',mk,{noUndo:true})}catch(e){}
    }
  });
}

/* ================= 右键对象菜单（操作与对象绑定，2026-11-05） =================
   P1 无固定操作条：新建内联选择 + 右键卡片出菜单；菜单项按对象型过滤。
   已取消机制不出现：重定型 / 冻结 / 封锁设置。 */
var _ctxMenu=null;
/* 菜单底纹：与卡片同一套 5px 像素海面（极简定稿） */
function paintCtxMos(m){
  var cv=m.querySelector('.gv-mos');if(!cv)return;
  var w=m.clientWidth,h=m.clientHeight;if(!w||!h)return;
  var d2=Math.min(window.devicePixelRatio||1,2);
  cv.width=Math.round(w*d2);cv.height=Math.round(h*d2);
  var ctx=cv.getContext('2d');ctx.setTransform(d2,0,0,d2,0,0);
  var rgb='159,180,232',maxA=.16,cell=5;
  for(var y=0;y<h;y+=cell){
    for(var x=0;x<w;x+=cell){
      var v=.5+.32*Math.sin(x*.11+y*.06)+.18*Math.sin(y*.27-x*.04);
      var a=.04+maxA*Math.max(0,v);
      ctx.fillStyle='rgba('+rgb+','+a.toFixed(3)+')';
      ctx.fillRect(x+.5,y+.5,cell-1,cell-1);
    }
  }
}
/* ================= 论文面板（LXP 附件库 · 只读） =================
   数据来自 LXP /api/attachments（ZCODE 通过附件 API 写入）。
   Zotero 仍是文献库；这里显示任务↔论文链接与元数据快照。 */
export async function govPapersDialog(node) {
  injectCSS();
  /* 连点不同任务块的 📄/📎：替换上一个附件对话框，不叠层 */
  document.querySelectorAll('.gv-ov').forEach(function (o) {
    var h = o.querySelector('h4');
    if (h && h.textContent.indexOf('附件 ·') === 0) o.remove();
  });
  let d = null;
  try { d = await attachmentsFor(node.id); }
  catch (e) { govToast('读取附件失败：' + esc(e.message)); return; }
  const papers = (d && d.papers) || [];
  const files = (d && d.files) || [];
  const links = (d && d.links) || [];
  if (!papers.length && !files.length && !links.length) {
    const code = (String(node.title || '').match(/^([A-Z]\d+(?:-W\d+)?)\b/) || [])[1] || '—';
    const ui = overlay('附件 · ' + (node.title || ''), '<div class="gv-note">这个任务还没有附件。<br>' +
      'ZCODE 通过 LXP 附件 API 关联论文/交付物（Zotero 维护书目/PDF）。</div>' +
      '<div class="gv-note">任务代码：<b>' + esc(code) + '</b> · 任务 id：<b>' + esc(node.id) + '</b>' +
      ' <button class="gv-copy" data-copy-id>复制 id</button></div>',
      null, null, '关闭');
    const cp = ui.ov.querySelector('[data-copy-id]');
    if (cp) cp.onclick = function () {
      const raw = String(node.id || '');
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(raw);
      } catch (e) {}
      cp.textContent = '已复制';
      setTimeout(function () { cp.textContent = '复制 id'; }, 1200);
    };
    return;
  }
  const read = papers.filter(p => p.status === 'read').length;
  const paperRows = papers.map(p => {
    const st = p.status === 'read' ? '✅' : p.status === 'reading' ? '🟠' : p.status === 'skipped' ? '⛔' : '⚪';
    const openLabel = p.attachmentKey ? '打开 PDF' : '在 Zotero 中打开';
    const doi = p.doi ? ' · <a href="https://doi.org/' + esc(p.doi) + '" target="_blank" rel="noopener">DOI</a>' : '';
    return '<div style="padding:9px 0;border-bottom:1px solid var(--lx-line-1,#1A1F2E)">' +
      '<div style="font-size:12px;line-height:1.45">' + st + ' <b>' + esc(p.title || '(未命名论文)') + '</b></div>' +
      '<div style="font-size:10.5px;color:var(--lx-text-3,#6E7689);margin:3px 0">' +
      esc(p.authors || '') + ' · ' + esc(p.year || '') + ' · ' + esc(p.venue || '') + '</div>' +
      '<div style="font-size:11px"><a href="' + esc(p.zoteroOpen) + '">' + openLabel + '</a>' + doi + '</div>' +
      (p.note ? '<div style="font-size:10px;color:var(--lx-text-3,#6E7689);margin-top:3px">' + esc(p.note) + '</div>' : '') +
      '</div>';
  }).join('');
  const fileRows = files.map(f => {
    const meta = [f.isDir ? '目录' : formatSize(f.size), f.storage === 'link' ? '链接' : 'copy'].join(' · ');
    return '<div style="padding:7px 0;border-bottom:1px solid var(--lx-line-1,#1A1F2E)">' +
      '<div style="font-size:11.5px">' +
      (f.downloadUrl ? '<a href="' + esc(f.downloadUrl) + '" target="_blank" rel="noopener">' + esc(f.name) + '</a>'
        : esc(f.name)) + '</div>' +
      '<div style="font-size:10px;color:var(--lx-text-3,#6E7689);margin-top:2px">' + esc(meta) +
      (f.note ? ' · ' + esc(f.note) : '') + '</div>' +
      (f.storage === 'link' && f.path ? '<div style="font-size:9.5px;color:var(--lx-text-3,#6E7689);margin-top:2px">' + esc(f.path) + '</div>' : '') +
      '</div>';
  }).join('');
  const linkRows = links.map(l => {
    return '<div style="padding:7px 0;border-bottom:1px solid var(--lx-line-1,#1A1F2E)">' +
      '<div style="font-size:11.5px"><a href="' + esc(l.url) + '" target="_blank" rel="noopener">' +
      esc(l.title || l.url) + '</a></div>' +
      (l.note ? '<div style="font-size:10px;color:var(--lx-text-3,#6E7689);margin-top:2px">' + esc(l.note) + '</div>' : '') +
      '</div>';
  }).join('');
  const body = '<div class="gv-note">来自 LXP 附件库（ZCODE 写入）；论文 PDF 由 Zotero 打开。</div>' +
    (papers.length ? '<div class="gv-sec">论文 ' + papers.length + '（已读 ' + read + '）</div>' + paperRows : '') +
    ((files.length || links.length) ? '<div class="gv-sec">交付物 ' + (files.length + links.length) + '</div>' + fileRows + linkRows : '');
  overlay('附件 · ' + (node.title || ''), body, null, null, '关闭');
}

/* 探针卡「＋」的二选一菜单：Wood / 子探针（极简，不弹探针窗口）。
   顶层目标画布与月度画布共用（2026-11-18 从 planner 收口到这）。 */
export function govProbeAddMenu(probe,anchorEl,refresh){
  injectCSS();
  var old=document.querySelector('.pl-probe-add');if(old)old.remove();
  var canWood=!(probe.probe&&probe.probe.settled&&underT4(probe));
  var m=document.createElement('div');m.className='pl-probe-add';
  m.innerHTML=(canWood?'<button type="button" data-k="wood">Wood</button>':'')+
    '<button type="button" data-k="sub">子探针</button>';
  document.body.appendChild(m);
  var r=anchorEl.getBoundingClientRect();
  m.style.left=Math.round(r.left+r.width/2)+'px';
  m.style.top=Math.round(r.bottom+6)+'px';
  function close(){m.remove();document.removeEventListener('pointerdown',outside,true)}
  function outside(e){if(!m.contains(e.target))close()}
  document.addEventListener('pointerdown',outside,true);
  var w=m.querySelector('[data-k="wood"]');
  if(w)w.onclick=function(){
    close();
    var lane=(probe.probe&&probe.probe.settled)?'exec':'try';
    govWoodDialog(probe,refresh,{lane:lane});
  };
  m.querySelector('[data-k="sub"]').onclick=function(){close();govAddProbe(probe,refresh)};
}

export function govContextMenu(node,x,y,refreshFn){
  injectCSS();
  closeCtxMenu();
  var rf=refreshFn||function(){};
  var t=(node.gov&&node.gov.type)||effTypeOfChain(node);
  var items=[];
  function it(label,fn,hint){items.push({label:label,fn:fn,hint:hint||''})}
  /* —— 未定型：只有定型 —— */
  if(node.parent&&!t&&!node.zone&&!isProbe(node))
    it('定型（两问）',function(){govTypeDialog(node,rf)});
  /* —— T4：建探针 / 创建执行分支（spawn） —— */
  if(t==='T4'&&node.parent){
    it('◇ 建探针卡',function(){govAddProbe(node,rf)});
    it('➜ 回转型（T4→T1/T2/T3）',function(){govT4Spawn(node,rf)},'探索完成：本分支原地转为执行分支（2026-11-06 修订）');
  }
  /* —— T2 探索区：建探针 —— */
  if(node.zone==='explore')
    it('◇ 建探针卡',function(){govAddProbe(node,rf)});
  /* —— 附件（任务↔论文/交付物，LXP 附件库；任何节点都能挂，含无代码的分支） —— */
  if(!node.zone)
    it('📎 附件…',function(){govPapersDialog(node)},'论文 / 交付物（LXP 附件库）');
  /* —— T3：建增量卡（一级） —— */
  if(t==='T3'&&!node.zone&&node.parent&&node.kind!=='increment')
    it('◆ 建增量卡',function(){govAddIncrement(node,rf)},'T3 流程切：本轮交付的半成品');
  /* —— 已知未知清单（T2/T4 探针种子）单独修订 —— */
  if(node.gov&&(node.gov.type==='T2'||node.gov.type==='T4')&&!node.zone&&!isProbe(node))
    it('◇ 已知未知…',function(){govUnknownsDialog(node,rf)},'探针的种子（每行一条）');
  /* —— 探针：「＋」只分解子探针；Wood 执行面=点卡片展开（巷道）；落定入口 —— */
  if(isProbe(node)&&!(node.probe&&node.probe.settled)){
    it('◇ 建子探针',function(){govAddProbe(node,rf)},'细化问题——buy 继承本探针（R85）；Wood 执行面=点击探针卡片展开');
    it('◆ 落定（结论+继续/放弃）',function(){govSettle(node,rf)});
  }
  /* 落定探针之下长 Wood（T2 探索区：落定即长 Wood）。
     T4 探针只做探索——落定后不长 Wood：执行走顶层画布的 ➜ 转化为 T1/T2/T3 子分支（R118 spawn）。 */
  if(isProbe(node)&&node.probe&&node.probe.settled&&!underT4(node))
    it('🪓 执行 Wood（三问定刀）',function(){
      govWoodDialog(node,function(){inheritExecWoodMonth(node);rf()},{lane:'exec'});
    },'落定即长 Wood——收束线之后的执行（自动继承探针的月份）');
  /* —— 通用治理（分支/区容器；探针也可依赖） —— */
  if(node.parent&&!isProbe(node)){
    it(node.closed?'↩ 撤销终点':'⏹ 终点',function(){
      if(node.closed){M.reopenBranch(node);govToast('已撤销终点');rf();return}
      govClose(node,rf);},'满意即止 / 放弃关闭');
  }
  if(node.parent){
    /* 卡片上的 ×/⊘ 已收进菜单（2026-11-06）：删除、改名、放弃/恢复都从这里走 */
    var canAb=!node.zone&&!node.closed&&(!(node.children&&node.children.length)||isProbe(node));
    if(canAb)it(node.abandoned?'↺ 恢复任务':'⊘ 放弃任务（保留在树中）',function(){
      M.updateTask(node,{abandoned:!node.abandoned});
      govToast(node.abandoned?'已恢复':'已放弃（任务保留在树中，可随时恢复）');
      rf();
    });
    it('⟐ 依赖…',function(){govDeps(node,rf)});
    it(node.extWait?'⏳ 取消外部等待':'⏳ 标外部等待',function(){govExtWait(node);rf()});
    if(node.children&&node.children.length)
      it(node.suspendedAt?'▶ 恢复分支':'⏸ 挂起分支（暂停催办/周与今日不显示）',function(){
        M.setSuspended(node,!node.suspendedAt);
        govToast(node.suspendedAt?'已挂起：不催办、不进周/今日；右键可恢复':'已恢复分支');
        rf();
      });
    if(node.extWait&&node.extWaitState!=='resolved')
      it('✓ 外部已到货',function(){M.resolveExtWait(node);govToast('外部前置已触发');rf()});
    it('✎ 改名',function(){
      var v=prompt('改名：',node.title);
      if(v&&v.trim()){M.renameNode(node,v.trim());rf()}});
    it('🗑 删除',function(){
      if(node.children&&node.children.length&&!confirm('删除「'+node.title+'」及其全部子任务？'))return;
      M.removeNode(node);rf();});
  }
  if(!items.length){govToast('该对象暂无可用操作');return}
  var m=document.createElement('div');m.className='gv-ctx';
  m.innerHTML='<canvas class="gv-mos"></canvas>'+items.map(function(it2,i){
    return '<div class="gv-ctx-i" data-i="'+i+'">'+esc(it2.label)+
      (it2.hint?'<small>'+esc(it2.hint)+'</small>':'')+'</div>';
  }).join('');
  document.body.appendChild(m);_ctxMenu=m;
  paintCtxMos(m);
  m.style.left=Math.min(x,innerWidth-230)+'px';
  m.style.top=Math.min(y,innerHeight-items.length*38-20)+'px';
  m.querySelectorAll('.gv-ctx-i').forEach(function(el){
    el.onclick=function(){
      var it3=items[+el.dataset.i];
      closeCtxMenu();
      try{it3.fn()}catch(e){govToast(esc(e.message))}
    };
  });
  setTimeout(function(){document.addEventListener('pointerdown',ctxOutside,true)},0);
}
function ctxOutside(ev){
  if(_ctxMenu&&!_ctxMenu.contains(ev.target))closeCtxMenu();
}
export function closeCtxMenu(){
  if(_ctxMenu){_ctxMenu.remove();_ctxMenu=null}
  document.removeEventListener('pointerdown',ctxOutside,true);
}

/* ================= 治理操作条（详情面板/卡片挂载） ================= */
/** 兼容占位（2026-11-06）：型徽标改为纯展示、不再开开关表；各视图调用安全无副作用。 */
export function bindGovBadges(){}

/** 卡片的右键菜单（P2/P3 等视图共用）：容器上绑定一次；虚拟节点还原到真实节点。 */
export function bindNodeCtx(container,getInst,refresh){
  if(!container)return;
  if(container.dataset.gvCtx2)return;
  container.dataset.gvCtx2='1';
  container.addEventListener('contextmenu',function(e){
    var nd=e.target.closest?e.target.closest('.dc-node'):null;
    if(!nd)return;
    var inst=getInst&&getInst();
    if(!inst||!inst.nodeOfEl)return;
    var n=inst.nodeOfEl(e.target);
    if(!n||n._vgroup||n._zoneNode||n.__v)return;
    var real=n._real||n;
    if(!real||real===data.root||real.zone)return;
    e.preventDefault();e.stopPropagation();
    govContextMenu(real,e.clientX,e.clientY,refresh);
  },true);
}

/* ================= GV23 T4 spawn 按钮组（R118–R122） ================= */
export function govT4Spawn(t4,after){
  injectCSS();
  /* 按探针 buy 类型给建议高亮 */
  var sug=null;
  var probes=[];
  (function w(n){if(n.kind==='probe'&&n.probe&&n.probe.settled)probes.push(n);n.children.forEach(w)})(t4);
  var hasGoal=probes.some(function(p){return p.probe.buy==='goal'});
  var hasMethod=probes.some(function(p){return p.probe.buy==='method'});
  if(hasGoal&&hasMethod)sug='T1';else if(hasMethod)sug='T2';else if(hasGoal)sug='T3';
  var body='<div class="gv-note">探索完成 → 本分支<b>原地回转型</b>（T4→T1/T2/T3，不再新建执行子分支）：</div>'+
    (probes.length?'':'<div class="gv-note" style="color:var(--lx-warn,#D9A13E)">还没有落定的探针——T4 只做探索，通常等探针拿到结论后再回转型（也可直接转）。</div>')+
    '<div class="gv-type" id="spT">'+
    ['T1','T2','T3'].map(function(t){
      var hint=t==='T1'?'双清·直接执行':t==='T2'?'方法清·两段式':'目标清·迭代式';
      return '<span data-t="'+t+'" class="'+(sug===t?'on':'')+'">'+t+'<br><small>'+hint+'</small></span>';
    }).join('')+'</div>'+
    (sug?'<div class="gv-note">建议：'+sug+'（基于已落定探针的 buy 类型）</div>':'')+
    '<div class="gv-note">回转型后本分支即可分解 Wood 与配月；已建的执行子分支内容会并入本分支。</div>';
  var ui=overlay('T4 → 回转型（原地）',body,function(ov){
    var pick=ov.querySelector('#spT span.on');
    if(!pick){govToast('请选型');return false}
    M.convertT4(t4,pick.dataset.t);
    govToast('已回转型 T4→'+pick.dataset.t+'（本分支即为执行分支）');
    if(after)after();
  },'回转型');
  ui.ov.querySelectorAll('#spT span').forEach(function(s){
    s.onclick=function(){
      ui.ov.querySelectorAll('#spT span').forEach(function(x){x.classList.remove('on')});
      s.classList.add('on');
    };
  });
}

/* ================= GV28 T3 回问三出口（R114–R117） ================= */
export function govT3Exit(root,after){
  injectCSS();
  var v=(root.goalVersions||[]).length;
  var body='<div class="gv-note">这个增量改变了什么假设？（R116：纯人判定）</div>'+
    '<div style="margin:8px 0">'+
    '<label class="gv-q on"><input type="radio" name="ex" value="next" checked><span><b>出下一版 v'+(v+1)+'</b>——假设目标变了，继续探索</span></label>'+
    '<input type="text" id="exG" placeholder="新假设目标一句话" style="margin:4px 0">'+
    '<input type="text" id="exV" placeholder="下一轮验证点">'+
    '</div><div style="margin:8px 0">'+
    '<label class="gv-q"><input type="radio" name="ex" value="accept"><span><b>版本接受</b>——目标清楚，转 T1/T2 收尾</span></label>'+
    '</div><div style="margin:8px 0">'+
    '<label class="gv-q"><input type="radio" name="ex" value="satisfied"><span><b>满意即止</b>——够了，关闭分支</span></label>'+
    '<input type="text" id="exN" placeholder="一句小结（满意即止时填）">'+
    '</div>';
  overlay('回问：目标构建到哪了？',body,function(ov){
    var c=ov.querySelector('input[name="ex"]:checked');
    if(!c)return false;
    if(c.value==='next'){
      var g=ov.querySelector('#exG').value;
      if(!g.trim()){govToast('假设目标必填');return false}
      M.goalVersionExit(root,{choice:'next',goal:g,verify:ov.querySelector('#exV').value});
      govToast('v'+(v+1)+' 已出版——下一轮流程切');
    }else if(c.value==='accept'){
      M.goalVersionExit(root,{choice:'accept'});
      govToast('版本接受 → 转 T1 收尾');
    }else{
      M.goalVersionExit(root,{choice:'satisfied',note:ov.querySelector('#exN').value});
      govToast('满意即止——分支关闭');
    }
    if(after)after();
  },'确认');
}

export function govActionBar(node,refreshFn){
  injectCSS();
  var bar=document.createElement('div');bar.className='gv-bar';
  var rf=refreshFn||null;
  function act(label,fn,title){
    var b=document.createElement('button');b.className='gv-act';
    b.textContent=label;if(title)b.title=title;
    b.onclick=function(){try{fn()}catch(e){govToast(esc(e.message))}};
    bar.appendChild(b);
  }
  var isBranch=!!node.parent&&node.kind!=='probe';   /* 一级分支（含空壳）与更深容器 */
  var isZone=!!node.zone;                            /* T2 两区（治理容器） */
  if(isBranch){
    /* 2026-11-05 拍板：重定型/冻结/封锁设置已取消，不再出现在操作条 */
    if(!node.gov)act('定型',function(){govTypeDialog(node,rf)});
    if(isZone&&node.zone==='explore')
      act('◇建探针卡',function(){govAddProbe(node,rf)});
    if(node.gov&&(node.gov.type==='T2'||node.gov.type==='T4')&&!isZone)
      act('◇建探针卡',function(){govAddProbe(node,rf)});   /* T4 分支（无区） */
    if(node.gov&&node.gov.type==='T3')
      act('◆建增量卡',function(){govAddIncrement(node,rf)},'T3 流程切（✅F）');
    if(node.closed)act('↩撤销终点',function(){M.reopenBranch(node);if(rf)rf()});
    else act('终点',function(){govClose(node,rf)});
  }
  if(node.parent&&node.kind!=='probe'){        /* 探针/根不设依赖（避免自环噪音） */
    act('依赖',function(){govDeps(node,rf)});
    act(node.extWait?'⏳取消外等':'⏳外部等待',function(){govExtWait(node);if(rf)rf()});
    if(node.children&&node.children.length)
      act(node.suspendedAt?'▶恢复分支':'⏸挂起分支',function(){
        M.setSuspended(node,!node.suspendedAt);
        govToast(node.suspendedAt?'已挂起：不催办、不进周/今日':'已恢复分支');
        if(rf)rf();
      });
    /* R110 外部前置已标记且未触发 → 触发按钮 */
    if(node.extWait&&node.extWaitState!=='resolved')
      act('✓外部已到货',function(){M.resolveExtWait(node);govToast('外部前置已触发——解锁');if(rf)rf()});
  }
  /* R118 T4 spawn 入口：T4 分支详情卡出现创建子分支按钮组 */
  if(isBranch&&node.gov&&node.gov.type==='T4')
    act('➕创建执行分支',function(){govT4Spawn(node,rf)},'R118 spawn：基于探针结论新建 T1/T2/T3（T4 保留）');
  /* R116 T3 回问三出口 */
  if(node===data.root&&node.gov&&node.gov.type==='T3')
    act('⟳回问·三出口',function(){govT3Exit(node,rf)},'R114-117：出下一版/接受/满意即止');
  if(node.kind==='probe'&&!node.probe.settled)
    act('◆落定',function(){govSettle(node,rf)},'结论必填+继续/放弃');
  return bar;
}
/** 树级入口（目标版本/治理记录）——挂在规划页头部。 */
export function govTreeBar(refreshFn){
  injectCSS();
  var bar=document.createElement('div');bar.className='gv-bar';
  function act(label,fn){
    var b=document.createElement('button');b.className='gv-act';b.textContent=label;
    b.onclick=function(){try{fn()}catch(e){govToast(esc(e.message))}if(refreshFn)refreshFn()};
    bar.appendChild(b);
  }
  act('目标版本',govGoalVersion);
  act('治理记录',govRecords);
  return bar;
}``