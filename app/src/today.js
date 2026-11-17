import THREE from './three.js';
import {clamp,escHtml} from './utils.js';
import {markRendered as viewsMark,showView} from './router.js';
import {pickMeshes} from './state.js';
import {scene} from './scene.js';
import {data} from './state.js';
import {updateTask,updateTemp,touch,addTemp,removeTemp,bulkMakeup,setCloseNote,completeOf,resolveExtWait} from './mutations.js';
import {govSettle,govBadge,bindGovBadges} from './gov-ui.js';
import {probeNeedsJudgment,probeUnsettled,completionBlockers,isDue} from './governance.js';
import {notify} from './notify.js';
import {today,dayLabel,weekKeyOf,weekDays,addDays,parse,dstr,dayCapOf,effTimeline} from './calendar.js';
import {setWeek,viewDay,setTodayMounted,todayMounted} from './period.js';
import {buildWeekVTree} from './week-vtree.js';
import {flyWeekBubbles} from './transition.js';
import {frameToday} from './camera.js';
import {getIslands,getWorldIsland,treeColorOf} from './world.js';
import {allTreeRoots,nodeInWorld} from './world-api.js';
import {islandRadiusOf} from './slots.js';
import {derive} from './data.js';
import {rebuild} from './tree.js';
import {store} from './store.js';
import {STAGE} from './demo/stage.js';
import {setEnvFocus} from './demo/env.js';
import * as q from './queries.js';
import {projectWeek} from './week-projection.js';

/* ================= 今日视角 v2 =================
   左：3D 周计划树舞台（落果=本周超时 / 落叶堆=本周前欠账 → 点击选补点）
   右：模块拼接式事项清单（环 / 排序 / 草稿分解 / 总进度环）＋ 执行区（05.6） */

var _cssDone=false;
var _doneOpen=false;    /* 已完成组展开态（默认折叠） */
var _histRO=false;      /* 历史日视角只读（R28/R33） */

/* ===== 执行区（05.6 v10）：入档"正在执行"状态（data.exec，多设备同步） ===== */
var _exec=[];             /* [{nodeId, startedAt, decomposed, editing, page}] */
var _execTimer=null;
var _zoneCollapsed=false;
var _execRestored=false;   /* 只恢复一次（避免每次 enterToday 都覆盖） */

/* ── 持久化 v10（05.6）：执行区状态入档 data.exec——随文档写 localStorage +
   推服务器 data.json（多设备同步），不再走 pref 本地暂存 ── */
function execSave(){
  try{
    data.exec={items:_exec.map(function(e){return{
      nodeId:e.nodeId,startedAt:e.startedAt,decomposed:e.decomposed,page:e.page||0
      /* editing 不持久化——重载后输入框关闭 */}}),
      collapsed:_zoneCollapsed};
    touch();          /* 变更广播单通道（07.3）→ main 存档 + 云同步（防抖推送） */
  }catch(e){}
}
function execRestore(){
  try{
    var st=data.exec;
    if(!st||!Array.isArray(st.items))return;
    _zoneCollapsed=!!st.collapsed;
    /* 只恢复仍然存在的未完成任务 */
    _exec=st.items.filter(function(e){
      var n=nodeAnyById(e.nodeId);
      return n&&!n.abandoned&&n.progress<1;
    }).map(function(e){
      return{nodeId:e.nodeId,startedAt:e.startedAt||Date.now(),
        decomposed:!!e.decomposed,editing:false,page:e.page||0};
    });
  }catch(e){}
}
function execFind(nodeId){return _exec.find(function(e){return e.nodeId===nodeId})}
/* 执行标记就地更新（交互优化）：只改目标卡片，不重建整张清单（保留滚动/悬停态） */
function execMark(nodeId,on){
  var card=document.querySelector('#viewToday .td-task[data-nid="'+nodeId+'"]');
  if(!card)return;
  card.classList.toggle('executing',on);
  var sub=card.querySelector('.td-sub');
  if(!sub)return;
  var flag=sub.querySelector('.exec-flag');
  if(on&&!flag){
    sub.appendChild(document.createTextNode(' '));
    var s=document.createElement('span');s.className='exec-flag';s.textContent='⚡ 执行中';
    sub.appendChild(s);
  }else if(!on&&flag){
    var prev=flag.previousSibling;
    if(prev&&prev.nodeType===3)prev.remove();
    flag.remove();
  }
}
function execAdd(nodeId){
  if(_histRO)return;
  if(execFind(nodeId))return;
  _exec.push({nodeId:nodeId,startedAt:Date.now(),decomposed:false,editing:false,page:0});
  execSave();
  execRender();
  execMark(nodeId,true);          /* 清单侧"⚡ 执行中"就地打标（不重建列表） */
  execTick();
}
function execRemove(nodeId){
  _exec=_exec.filter(function(e){return e.nodeId!==nodeId});
  execSave();
  execRender();
  execMark(nodeId,false);
}
/* mm:ss（≥1h 为 H:MM:SS）——tabular-nums 下字宽不抖（05.6 v5 /《4》T19） */
function execFmt(ms){
  var s=Math.floor(ms/1000),h=Math.floor(s/3600),m=Math.floor(s%3600/60),ss=s%60;
  var p2=function(n){return(n<10?'0':'')+n};
  return h>0?h+':'+p2(m)+':'+p2(ss):p2(m)+':'+p2(ss);
}
function execRender(){
  var zone=document.getElementById('execZone');
  if(!zone)return;
  viewsMark();   /* 执行区显式渲染过——吞掉 50ms 内的 data 兜底重渲染（防输入框被重建） */
  /* 清理失效执行项：已放弃/已完成/节点已不存在 */
  var _before=_exec.length;
  _exec=_exec.filter(function(e){
    var n=nodeAnyById(e.nodeId);
    return n&&!n.abandoned&&n.progress<1;
  });
  if(_exec.length!==_before)execSave();
  zone.classList.remove('collapsed');
  if(!_exec.length){
    execTickStop();
    zone.innerHTML='<div class="ez-pill">⚡ 点击右侧清单任务开始执行</div>';   /* 空态药丸（05.6 v5） */
    return;
  }
  var h='<div class="ez-title">⚡ 正在执行'+
    '<span class="ez-toggle" id="ezToggle" title="折叠/展开执行区">'+(_zoneCollapsed?'▸':'–')+'</span></div>';
  /* v11：多任务逐组竖向平铺；每组=主卡+右侧两排卫星 */
  if(!_zoneCollapsed)
  _exec.forEach(function(e){
    var n=nodeAnyById(e.nodeId);
    if(!n)return;
    var subs=n.checklist||[];
    var sn=subs.length;
    var doneS=subs.filter(function(x){return x.done}).length;
    var full=sn>0&&doneS===sn;
    var wait=sn>0&&!full;
    h+='<div class="ez-pair" data-grp="'+e.nodeId+'">';
    /* ── 主卡 ── */
    h+='<div class="ez-main">';
    h+='<div class="ez-main-top">';
    h+='<span class="ez-time num" data-exec-t="'+e.nodeId+'">'+execFmt(Date.now()-e.startedAt)+'</span>';
    h+='<span class="ez-name" title="'+escHtml(n.title)+'">'+escHtml(n.title)+'</span>';
    h+='<span class="ez-close" data-exec-x="'+e.nodeId+'" title="停止执行">×</span>';
    h+='</div>';
    h+='<div class="ez-prog-line"><span class="ez-bar">';
    for(var k=0;k<Math.max(sn,1);k++)h+='<i class="ez-seg'+(k<(sn?doneS:0)?' on':'')+'"></i>';
    h+='</span><span class="ez-prog">'+(sn?doneS:0)+'/'+Math.max(sn,1)+'</span></div>';
    h+='<div class="ez-mfoot">'+
      '<button class="ez-okbtn'+(wait?' wait':'')+'" data-exec-ok="'+e.nodeId+'">✓ 完成'+(sn?' · '+doneS+'/'+sn:'')+'</button>'+
      '<button class="ez-dcbtn" data-exec-decomp="'+e.nodeId+'" title="添加子任务">＋</button></div>'+
      '<span class="ez-hint" data-hint="'+e.nodeId+'">还差 '+(sn-doneS)+' 项</span>';
    h+='</div>';
    /* ── 右侧两排卫星 ── */
    if(sn>0||e.editing){
      h+='<div class="ez-rail"><div class="ez-trail" data-trail="'+e.nodeId+'">';
      subs.forEach(function(sub,si){
        h+='<div class="ez-sat'+(sub.done?' done':'')+'">'+
          '<span class="ez-sat-name" title="'+escHtml(sub.t)+'">'+escHtml(sub.t)+'</span>'+
          '<span class="ez-sat-row"><button class="ez-ck'+(sub.done?' on':'')+'" data-st="'+e.nodeId+'-'+si+'" title="'+(sub.done?'取消':'完成')+'">✓</button>'+
          '<span class="ez-sub-del" data-sd="'+e.nodeId+'-'+si+'" title="删除">×</span></span></div>';
      });
      if(e.editing)h+='<div class="ez-addsat"><input data-add="'+e.nodeId+'" placeholder="子项名…"></div>';
      h+='</div>'+
        '<span class="ez-tnav prev" data-nav="'+e.nodeId+'|-1" title="向左翻看">‹</span>'+
        '<span class="ez-tnav next" data-nav="'+e.nodeId+'|1" title="向右翻看">›</span></div>';
    }
    h+='</div>';
  });
  zone.innerHTML=h;
  zone.classList.toggle('collapsed',_zoneCollapsed);

  /* ── 绑定：面板折叠（T9j）／‹ › 翻看（v11） ── */
  var tg=document.getElementById('ezToggle');
  if(tg)tg.onclick=function(){_zoneCollapsed=!_zoneCollapsed;execSave();execRender()};
  zone.querySelectorAll('[data-nav]').forEach(function(b){
    b.onclick=function(ev){ev.stopPropagation();
      var q2=b.dataset.nav.split('|');
      var tr=zone.querySelector('[data-trail="'+q2[0]+'"]');
      if(tr)tr.scrollLeft+=(+q2[1])*100};
  });
  /* ── 绑定：完成钮（恒定，wait 态抖动+提示；全勾或无子项→完成→粒子→移出 T9c） ── */
  zone.querySelectorAll('[data-exec-ok]').forEach(function(btn){
    btn.onclick=function(ev){ev.stopPropagation();
      var n=nodeAnyById(+btn.dataset.execOk);
      if(!n||n.progress>=1)return;
      var subs=n.checklist||[];
      var doneS=subs.filter(function(s){return s.done}).length;
      if(subs.length===0||doneS===subs.length){
        if(writeDone(n,true))completeWithRitual(btn.closest('.ez-main'),n.id);
        return;
      }
      btn.classList.remove('shake');void btn.offsetWidth;btn.classList.add('shake');
      var hint=zone.querySelector('[data-hint="'+n.id+'"]');
      if(hint){hint.classList.add('show');setTimeout(function(){hint.classList.remove('show')},1600)};
    };
  });
  /* ── 绑定：停止执行（不改进度）── */
  zone.querySelectorAll('[data-exec-x]').forEach(function(x){
    x.onclick=function(ev){ev.stopPropagation();execRemove(+x.dataset.execX);enterToday()}; /* enterToday 同步清单执行标记 */
  });
  /* ── 绑定：子项完成/取消（全勾 → 父自动完成 → 粒子先于移出 T9g）── */
  zone.querySelectorAll('[data-st]').forEach(function(t){
    t.onclick=function(ev){ev.stopPropagation();
      var p=t.dataset.st.split('-');
      var n=nodeAnyById(+p[0]);
      if(n&&n.checklist&&n.checklist[+p[1]]){
        n.checklist[+p[1]].done=!n.checklist[+p[1]].done;
        var allDone=n.checklist.every(function(x){return x.done});
        if(allDone&&n.progress<1){
          if(writeDone(n,true))
            completeWithRitual(t.closest('.ez-pair').querySelector('.ez-main'),n.id);
        }else{
          touch();enterToday();
        }
      }
    };
  });
  /* ── 绑定：子项删除（hover ×，T9h）── */
  zone.querySelectorAll('[data-sd]').forEach(function(d){
    d.onclick=function(ev){ev.stopPropagation();
      var p=d.dataset.sd.split('-');
      var n=nodeAnyById(+p[0]);
      if(n&&n.checklist)n.checklist.splice(+p[1],1);
      touch();enterToday();
    };
  });
  /* ── 绑定：[＋ 分解]（05.6 v6：子面板尾部直接新增编辑态子块，主卡无输入行）── */
  zone.querySelectorAll('[data-exec-decomp]').forEach(function(btn){
    btn.onclick=function(ev){ev.stopPropagation();
      var e2=execFind(+btn.dataset.execDecomp);
      if(e2){e2.decomposed=true;e2.editing=true;execRender();execSave()}
    };
  });
  /* ── 绑定：编辑态子块（T9e：Enter=落名并追加下一块；Esc/空值失焦=收回空块）── */
  zone.querySelectorAll('.ez-addsat input').forEach(function(inp){
    inp.onkeydown=function(ev){ev.stopPropagation();
      var e2=execFind(+inp.dataset.add);
      if(ev.key==='Enter'){
        var v=inp.value.trim();
        if(v){
          var n=nodeAnyById(+inp.dataset.add);
          if(n){
            n.checklist=n.checklist||[];
            n.checklist.push({t:v,done:false});    /* 《6》§B：{t,done} */
            touch();enterToday();                  /* editing 保持 → 落名转成品卡并追加空块 */
          }
        }else if(e2){e2.editing=false;execRender()} /* 空 Enter = 收回 */
      }
      if(ev.key==='Escape'&&e2){e2.editing=false;execRender()}
    };
    inp.onblur=function(){                          /* 空值失焦收回；有值保留待录 */
      if(!inp.value.trim()){
        var e2=execFind(+inp.dataset.add);
        if(e2){e2.editing=false;setTimeout(execRender,0)}
      }
    };
    inp.onclick=function(ev){ev.stopPropagation()};
  });
  /* editing 态重渲染后回焦编辑块（连续录入；rAF 等布局落定再聚焦） */
  _exec.forEach(function(e){
    if(!e.editing)return;
    var nid=e.nodeId;
    requestAnimationFrame(function(){
      var inp=zone.querySelector('.ez-addsat input[data-add="'+nid+'"]');
      if(inp){inp.focus();try{inp.setSelectionRange(inp.value.length,inp.value.length)}catch(err){}}
    });
  });
  updateTrailNav();
  execTick();                                  /* 恢复/重渲染后重启计时（否则重载后计时停在首帧） */
}
function execTick(){
  if(_execTimer)return;
  _execTimer=setInterval(function(){
    if(!_exec.length)return;
    _exec.forEach(function(e){
      var el=document.querySelector('[data-exec-t="'+e.nodeId+'"]');
      if(el){
        el.textContent=execFmt(Date.now()-e.startedAt);
        el.classList.remove('pulse');void el.offsetWidth;el.classList.add('pulse');
      }
    });
  },1000);
}
function execTickStop(){
  if(_execTimer){clearInterval(_execTimer);_execTimer=null}
}
/* trail ‹ › 可用态校准（v11）：溢出才亮箭头；输入态自动贴最右 */
function updateTrailNav(){
  var zone=document.getElementById('execZone');
  if(!zone)return;
  zone.querySelectorAll('.ez-trail').forEach(function(tr){
    var up=function(){
      var prev=tr.parentElement.querySelector('.prev'),next=tr.parentElement.querySelector('.next');
      if(prev)prev.classList.toggle('off',tr.scrollLeft<8);
      if(next)next.classList.toggle('off',tr.scrollLeft+tr.clientWidth>tr.scrollWidth-8)};
    if(tr.querySelector('.ez-addsat'))tr.scrollLeft=tr.scrollWidth;
    up();tr.addEventListener('scroll',up,{passive:true});
    setTimeout(up,220);
  });
}

/* ---------- 日视角（05.4：周泡泡点击进入，导航入口永远回真今天） ---------- */

function allLeaves(){
  return q.allLeaves(allTreeRoots());
}
function treeName(n){
  var isles=getIslands();
  for(var i=0;i<isles.length;i++)
    for(var j=0;j<isles[i].trees.length;j++)
      if(isles[i].trees[j]===q.treeOf(n))return isles[i].name+' · '+isles[i].trees[j].title;
  return '';
}
function treeColorCss(n){
  var tr=q.treeOf(n);
  return tr?treeColorOf(tr):'#5E667C';
}
/* 今日周树高度：节点越多，树越大，给枝/叶更多空间。
   计数包含目标组/任务/容器，排除虚拟根；H 由 tree.js buildVirtualTree 读取。 */
function countTreeNodes(n){
  var c=1;
  (n.children||[]).forEach(function(k){c+=countTreeNodes(k)});
  return c;
}
function weekTreeHeight(vr){
  var n=Math.max(0,countTreeNodes(vr)-1);
  return Math.round(clamp(120+n*2.6,160,320));
}

function injectCSS(){
  if(_cssDone)return;_cssDone=true;
  /* P5 样式收口：CSS 已迁 src/today.css，无需运行时注入 */
  /* 补点选择器 DOM（05.3） */
  var ov=document.createElement('div');ov.className='mkp-overlay';ov.id='mkpOverlay';
  ov.innerHTML='<div class="mkp"><div class="mk-t"><i></i>补点到哪天？</div>'+
    '<div class="mk-s" id="mkpSub"></div><div class="mk-grid" id="mkpGrid"></div>'+
    '<div class="mk-acts" id="mkpActs"></div></div>';
  document.body.appendChild(ov);
  ov.addEventListener('click',function(e){if(e.target===ov)ov.classList.remove('open')});
}

/* ---------- 补点选择器（05.3/R18：覆盖更新、清除；R33 历史日只读） ---------- */
var mkpNode=null;
/* 当前全部逾期/欠账（本周落果 + 历史落叶堆），去重——「全部补到今天」的作用集合 */
function debtItems(t0,vw){
  var list=q.fallenFruits(allTreeRoots(),data.temps,vw,t0.d)
    .concat(q.leafPile(allTreeRoots(),data.temps,weekDays(t0.w)[0],t0.d));
  var seen={},out=[];
  list.forEach(function(n){
    if(!n||seen[n.id])return;
    seen[n.id]=1;out.push(n);
  });
  return out;
}
function openMkp(node){
  mkpNode=node;
  var ov=document.getElementById('mkpOverlay');
  if(!ov)return;
  var isTemp=node.lvl==='temp';
  document.getElementById('mkpSub').textContent=node.title+' · '+
    (node.hours||0)+'h · '+(_histRO?'历史日视角只读（R33）':
      ('可选一天补做、直接完成'+(isTemp?'或删除':'或放弃')));
  var WD=['日','一','二','三','四','五','六'];
  var t0=today();
  var vw=weekKeyOf(parse(t0.d));
  var h='';
  for(var w=0;w<2;w++)for(var d=0;d<7;d++){          /* 未来 14 天网格 */
    var dt=addDays(parse(t0.d),w*7+d);
    var iso=dstr(dt);
    /* 满日灰显：与周泡泡/顶带同口径（R24） */
    var cap=dayCapOf(data.caps,iso);
    var ld=q.dayHours(allTreeRoots(),iso,data.temps);
    var full=cap>0?ld>=cap:ld>0;
    var isTd=iso===t0.d;
    h+='<div class="mk-d'+(isTd?' today':'')+(full?' full':'')+'" data-iso="'+iso+'">'+
      '<span>'+WD[dt.getDay()]+'</span><b>'+dt.getDate()+'</b></div>';
    if(d===6&&w===0)h+='<div style="grid-column:1/-1;height:5px"></div>';
  }
  h+=(mkpNode.makeup?'<div class="mk-clear" id="mkClear" title="清除补点，回到无补点状态">✕ 清除补点</div>':'');
  document.getElementById('mkpGrid').innerHTML=h;
  ov.querySelectorAll('.mk-d').forEach(function(el){
    el.onclick=function(){
      if(_histRO){notify.toast('历史日视角只读（R33）');return}
      /* R17：原排期冻结为历史锚点，新排期写 makeup（经变更服务） */
      writeMakeup(el.dataset.iso);
      ov.classList.remove('open');
      enterToday();
    };
  });
  var mc=document.getElementById('mkClear');
  if(mc)mc.onclick=function(){
    if(_histRO){notify.toast('历史日视角只读（R33）');return}
    writeMakeup(null);
    ov.classList.remove('open');
    enterToday();
  };
  /* 底部动作：完成 / 放弃（临时=删除）/ 全部补到今天 */
  var acts='';
  if(!_histRO){
    var allN=debtItems(t0,vw).length;
    acts='<button class="mk-act ok" id="mkDone">✓ 完成</button>'+
      '<button class="mk-act '+(isTemp?'del':'abandon')+'" id="mkAbandon">'+(isTemp?'删除':'⊘ 放弃')+'</button>'+
      '<button class="mk-act all" id="mkAllToday">全部补到今天'+(allN?'（'+allN+'）':'')+'</button>';
  }
  document.getElementById('mkpActs').innerHTML=acts;
  var dn=document.getElementById('mkDone');
  if(dn)dn.onclick=function(){
    if(_histRO)return;
    if(writeDone(mkpNode,true)){
      ov.classList.remove('open');
      enterToday();
    }
  };
  var ab=document.getElementById('mkAbandon');
  if(ab)ab.onclick=function(){
    if(_histRO)return;
    if(mkpNode.lvl==='temp'){
      if(!confirm('删除此临时任务？'))return;
      removeTemp(mkpNode.id);
    }else{
      if(!confirm('放弃「'+mkpNode.title+'」？\n将从今日清单、落果/落叶堆和逾期统计中移除；任务保留在树中，可随时恢复。'))return;
      updateTask(mkpNode,{abandoned:true});
      /* 放弃原因留痕（R73：放弃是预设合法出口，不是失败）——选填 */
      var note=prompt('放弃原因（选填，将留痕）：');
      if(note&&note.trim())setCloseNote(mkpNode,note.trim());
    }
    ov.classList.remove('open');
    enterToday();
  };
  var all=document.getElementById('mkAllToday');
  if(all)all.onclick=function(){
    if(_histRO)return;
    var t1=today();
    var items=debtItems(t1,weekKeyOf(parse(t1.d)));
    if(!items.length){ov.classList.remove('open');return}
    if(!confirm('把当前所有逾期/欠账任务（'+items.length+' 项）全部补到今天？'))return;
    bulkMakeup(items,t1.d);
    ov.classList.remove('open');
    enterToday();
  };
  ov.classList.add('open');
}
function writeMakeup(iso){
  if(!mkpNode)return;
  if(mkpNode.lvl==='temp')updateTemp(mkpNode.id,{makeup:iso});
  else updateTask(mkpNode,{makeup:iso});
}
/* 落果点击 → 补点选择器（interact 'fallen' 路由，T5） */
export function openFallenMkp(node){openMkp(node)}

/* ---------- 落叶堆点击 → 历史欠账清单（interact 'pile' 路由） ---------- */
var _backlog=null;
function backlogAnchor(n){
  var tl=effTimeline(n);
  if(tl.day)return tl.day.slice(5);
  if(!tl.week)return '—';
  var d=weekDays(tl.week)[0];
  return '周'+d.slice(5);
}
export function openBacklogPanel(){
  closeBacklogPanel();
  var t0=today();
  var vw=weekKeyOf(parse(t0.d));               /* 落叶堆按真实今天常驻 */
  var ls=q.leafPile(allTreeRoots(),data.temps,weekDays(vw)[0],t0.d);
  /* 探索投入·待落定（M3/M10：探针豁免债务口径，单独归类呈现） */
  var probes=[];
  allTreeRoots().forEach(function(r){
    (function w(n){
      if(probeUnsettled(n)&&probeNeedsJudgment(n,t0.d))probes.push(n);
      n.children.forEach(w);
    })(r);
  });
  var el=document.createElement('div');el.id='backlogPanel';
  el.innerHTML='<div class="bl-head">落叶堆 \u00b7 本周前的欠账 '+ls.length+' 项 \u00b7 点击选补点</div>'+
    (ls.length?ls.map(function(l){
      return '<div class="bl-it" data-nid="'+l.id+'"><span class="num">'+escHtml(backlogAnchor(l))+'</span>'+
        '<span class="n">'+escHtml(l.title)+'</span><span class="h num">'+Math.round(l.hours||0)+'h</span></div>';
    }).join(''):'<div class="bl-empty">没有历史欠账 🍃</div>')+
    (probes.length?'<div class="bl-head" style="margin-top:6px">◇ 探索投入 \u00b7 待落定 '+probes.length+
      ' 项 \u00b7 点击落定（R68）</div>'+probes.map(function(p){
      return '<div class="bl-it" data-probe="'+p.id+'"><span class="num" style="color:#C9A0E8">◇</span>'+
        '<span class="n">'+escHtml(p.title)+'</span><span class="h num">≤'+Math.round(p.hours||0)+'h'+
        ((p.probe&&p.probe.rolls)?'\u00b7滚'+p.probe.rolls:'')+'</span></div>';
    }).join(''):'');
  document.body.appendChild(el);_backlog=el;
  el.style.left='24px';el.style.top='84px';
  el.querySelectorAll('.bl-it').forEach(function(it){
    it.onclick=function(){
      if(it.dataset.probe){                     /* 探索投入 → 落定（结论+出口） */
        var p=nodeAnyById(+it.dataset.probe);
        closeBacklogPanel();
        if(p)govSettle(p);
        return;
      }
      var n=nodeAnyById(+it.dataset.nid);
      closeBacklogPanel();
      if(n)openMkp(n);
    };
  });
  setTimeout(function(){
    document.addEventListener('pointerdown',backlogOutside,true);
  },0);
}
function backlogOutside(ev){
  if(ev.target&&ev.target.closest&&ev.target.closest('.lx-sb'))return; /* 自绘滚动条 */
  if(_backlog&&!_backlog.contains(ev.target))closeBacklogPanel();
}
function closeBacklogPanel(){
  if(_backlog){_backlog.remove();_backlog=null}
  document.removeEventListener('pointerdown',backlogOutside,true);
}

/* ---------- 今日页挂载/卸载/渲染 ---------- */
var _savedRoot=null,_fruitGroup=null,_pileGroup=null;
var _fruitGeo=null,_fruitStemGeo=null,_fruitLeafGeo=null,_fruitRingGeo=null,_fruitGlowTex=null;
var _lastListDay=null;   /* 交互优化：同日重渲染保持清单滚动位置 */

/* ===== 今日小岛 = 世界岛右下方那座带石环/心形耕地的卫星岛（同一座，不另建） ===== */
var _stageGroup=null,_stageBody=null,_stageHeightAt=null;
function stageGround(x,z){
  if(!_stageBody)return STAGE.y;
  const s=_stageBody.scale;
  const lx=(x-STAGE.x)/s, lz=(z-STAGE.z)/s;
  const h=_stageBody.heightAt(lx,lz);
  return h==null?STAGE.y:(_stageBody.position.y+h)*s;
}
/* 舞台落点约束：小岛是有限的，落果/落叶不能沿树继续扇到岛外 */
function stageClamp(x,z,maxR){
  var dx=x-STAGE.x,dz=z-STAGE.z,d=Math.hypot(dx,dz);
  if(d>maxR){x=STAGE.x+dx/d*maxR;z=STAGE.z+dz/d*maxR}
  return{x:x,z:z};
}
function stageY(x,z){
  var y=_stageHeightAt?_stageHeightAt(x,z):STAGE.groundY;
  return y==null?STAGE.groundY:y;
}
function ensureStageRock(){
  const isl=getWorldIsland();
  const mini=isl&&isl._body&&isl._body.mini;
  if(!mini)return;
  _stageGroup=mini.group;
  _stageBody=mini;
  _stageHeightAt=stageGround;
  STAGE.x=mini.center.x;
  STAGE.y=mini.center.y;
  STAGE.z=mini.center.z;
  STAGE.groundY=mini.center.y;
  STAGE.R0=mini.radius;
  STAGE.t=0;
  STAGE.tipX=mini.center.x;
  STAGE.tipY=mini.center.y+0.04*mini.scale;
  STAGE.tipZ=mini.center.z+2.25*mini.scale;
  STAGE.treeX=mini.center.x;             /* 周度树落在心形土壤中心 */
  STAGE.treeZ=mini.center.z;
  STAGE.ready=true;
}
/* 启动即定位到世界岛上的卫星岛（不新增岛体） */
export function initTodayStage(){ensureStageRock();rebuild();refreshLeafPile(true)}

/* ---------- 落果 3D（05.3：心形土壤上的秋果，点击开补点） ---------- */
function buildFallenFruits(list){
  removeFallenFruits();
  if(!list||!list.length)return;
  var g=new THREE.Group();
  var n=Math.min(list.length,40);
  var s=_stageBody?_stageBody.scale:1;
  var maxR=(STAGE.R0||300)*.88;
  var tx=STAGE.treeX!=null?STAGE.treeX:STAGE.x;
  var tz=STAGE.treeZ!=null?STAGE.treeZ:STAGE.z;
  _fruitGeo=new THREE.SphereGeometry(1,12,9);
  _fruitStemGeo=new THREE.CylinderGeometry(1,1,1,5);
  _fruitLeafGeo=makeLeafGeometry();
  _fruitRingGeo=new THREE.RingGeometry(.9,1.25,20);
  var palette=[0xd94b2b,0xe08a25,0xc23a2b,0xd9a13e,0xb84a1e];
  var mats=palette.map(function(c){
    return new THREE.MeshStandardMaterial({
      color:new THREE.Color(c).convertSRGBToLinear(),roughness:.62,metalness:0,
      flatShading:true,emissive:new THREE.Color(0x2a0d05).convertSRGBToLinear(),
      emissiveIntensity:.12
    });
  });
  var stemMat=new THREE.MeshStandardMaterial({
    color:new THREE.Color(0x5a3a1c).convertSRGBToLinear(),roughness:.95,flatShading:true
  });
  var leafMats=[0x8a8a32,0xc9a24a,0x6f7f2f].map(function(c){
    return new THREE.MeshStandardMaterial({
      color:new THREE.Color(c).convertSRGBToLinear(),roughness:.9,
      side:THREE.DoubleSide,emissive:new THREE.Color(0x1a0d05).convertSRGBToLinear(),
      emissiveIntensity:.08
    });
  });
  var ringMat=new THREE.MeshBasicMaterial({
    color:0xff7a3a,transparent:true,opacity:.14,depthWrite:false,side:THREE.DoubleSide
  });
  var glowCv=document.createElement('canvas');
  glowCv.width=glowCv.height=64;
  var gx=glowCv.getContext('2d');
  var gr=gx.createRadialGradient(32,32,2,32,32,30);
  gr.addColorStop(0,'rgba(255,150,70,.9)');
  gr.addColorStop(.45,'rgba(255,100,45,.38)');
  gr.addColorStop(1,'rgba(255,80,35,0)');
  gx.fillStyle=gr;gx.beginPath();gx.arc(32,32,30,0,7);gx.fill();
  _fruitGlowTex=new THREE.CanvasTexture(glowCv);
  var glowMat=new THREE.SpriteMaterial({
    map:_fruitGlowTex,color:0xff8a4a,transparent:true,opacity:.16,
    blending:THREE.AdditiveBlending,depthWrite:false
  });
  for(var i=0;i<n;i++){
    var r=6.0+Math.random()*3.0;
    var fg=new THREE.Group();
    var a=i*2.399963+Math.random()*.3;
    var rr=Math.min(.80*s,10+Math.sqrt(i+1)*3.8+Math.random()*4);
    var p=stageClamp(tx+Math.cos(a)*rr,tz+Math.sin(a)*rr*.85,maxR);
    fg.position.set(p.x,stageY(p.x,p.z),p.z);
    var fruit=new THREE.Mesh(_fruitGeo,mats[i%mats.length]);
    fruit.scale.set(r,r*.92,r);
    fruit.position.y=r*.88;
    fruit.castShadow=true;fruit.receiveShadow=true;
    fruit.userData.pick={kind:'fallen',node:list[i]};   /* 真实任务节点：补点写真数据（R17） */
    pickMeshes.push(fruit);fg.add(fruit);
    var stem=new THREE.Mesh(_fruitStemGeo,stemMat);
    stem.scale.set(r*.06,r*.45,r*.06);
    stem.position.y=r*1.72+r*.22;
    stem.rotation.z=(Math.random()-.5)*.35;
    stem.castShadow=true;fg.add(stem);
    var leaf=new THREE.Mesh(_fruitLeafGeo,leafMats[i%leafMats.length]);
    leaf.scale.setScalar(r*.30);
    leaf.position.set(r*.18,r*2.02,0);
    leaf.rotation.set(-Math.PI/2+(Math.random()-.5)*.35,Math.random()*Math.PI*2,0);
    leaf.castShadow=true;fg.add(leaf);
    var ring=new THREE.Mesh(_fruitRingGeo,ringMat);
    ring.rotation.x=-Math.PI/2;
    ring.position.y=.18;
    ring.scale.setScalar(r*1.55);
    fg.add(ring);
    var glow=new THREE.Sprite(glowMat);
    glow.position.y=r*.9;
    glow.scale.set(r*3.0,r*3.0,1);
    fg.add(glow);
    g.add(fg);
  }
  scene.add(g);_fruitGroup=g;
}
function removeFallenFruits(){
  if(!_fruitGroup)return;
  var mats=new Set();
  _fruitGroup.traverse(function(o){
    if(o.userData&&o.userData.pick){
      var i=pickMeshes.indexOf(o);
      if(i>=0)pickMeshes.splice(i,1);
    }
    if(o.material&&!mats.has(o.material)){mats.add(o.material);o.material.dispose()}
  });
  scene.remove(_fruitGroup);_fruitGroup=null;
  if(_fruitGeo){_fruitGeo.dispose();_fruitGeo=null}
  if(_fruitStemGeo){_fruitStemGeo.dispose();_fruitStemGeo=null}
  if(_fruitLeafGeo){_fruitLeafGeo.dispose();_fruitLeafGeo=null}
  if(_fruitRingGeo){_fruitRingGeo.dispose();_fruitRingGeo=null}
  if(_fruitGlowTex){_fruitGlowTex.dispose();_fruitGlowTex=null}
}
/* ---------- 落叶堆 3D（05.3：石环内左前侧草坪，点击回看欠账） ---------- */
var _pileLeafGeo=null,_pileMoundGeo=null;
/* 枫叶轮廓：五裂 + 叶柄；顶点沿叶面轻微弯曲，避免纯平面纸片感 */
function makeLeafGeometry(){
  var sh=new THREE.Shape();
  var pts=[
    [0,-1.05],[.04,-1.05],[.04,-.66],[.17,-.56],
    [.50,-.62],[.41,-.39],[.73,-.31],
    [.58,-.10],[.96,-.01],[.71,.18],[.58,.48],
    [.33,.37],[.21,.79],[0,.60],
    [-.21,.79],[-.33,.37],[-.58,.48],[-.71,.18],[-.96,-.01],
    [-.58,-.10],[-.73,-.31],[-.41,-.39],[-.50,-.62],[-.17,-.56],
    [-.04,-.66],[-.04,-1.05]
  ];
  sh.moveTo(pts[0][0],pts[0][1]);
  for(var i=1;i<pts.length;i++)sh.lineTo(pts[i][0],pts[i][1]);
  sh.closePath();
  var geo=new THREE.ShapeGeometry(sh);
  var pos=geo.attributes.position;
  for(var j=0;j<pos.count;j++){
    var x=pos.getX(j),y=pos.getY(j);
    pos.setZ(j,.10*(x*x+.32*y*y)+.035*Math.sin(y*4));
  }
  geo.computeVertexNormals();
  return geo;
}
function buildLeafPile(list){
  removeLeafPile();
  if(!list||!list.length)return;
  var g=new THREE.Group();
  var s=_stageBody?_stageBody.scale:1;
  var maxR=(STAGE.R0||300)*.90;
  var size=Math.min(1,.55+list.length*.06);
  var pileR=Math.min(.75*s*size,maxR*.16);
  var pileH=.46*s*size;
  /* 石环内部左前侧草坪：以岛心为基准，不再沿树向围栏外扇出 */
  var px=STAGE.x-.50*(STAGE.R0||300);
  var pz=STAGE.z+.12*(STAGE.R0||300);
  var py=stageY(px,pz);
  /* 深色丘体只负责填缝和承托，表层由真实叶片覆盖 */
  _pileMoundGeo=new THREE.SphereGeometry(1,16,10);
  var mound=new THREE.Mesh(_pileMoundGeo,new THREE.MeshStandardMaterial({
    color:new THREE.Color(0x3b2514).convertSRGBToLinear(),roughness:1,
    flatShading:true,side:THREE.DoubleSide}));
  mound.position.set(px,py+pileH*.16,pz);
  mound.scale.set(pileR*.98,pileH*.60,pileR*.90);
  mound.rotation.y=Math.random()*Math.PI*2;
  mound.castShadow=true;mound.receiveShadow=true;
  mound.userData.pick={kind:'pile'};
  pickMeshes.push(mound);g.add(mound);
  /* 秋色叶盘：橙/黄/红/褐/少量青绿，按实例上色 */
  var cols=[0x8e2b1f,0xb43b1e,0xd35a1f,0xe08a25,0xe6b23a,0xc9a24a,0x8a8a32,0x6f7f2f,0x7a4a24];
  var n=Math.min(280,Math.max(80,list.length*7+60));
  _pileLeafGeo=makeLeafGeometry();
  var leafMat=new THREE.MeshStandardMaterial({
    color:0xffffff,roughness:.88,metalness:0,side:THREE.DoubleSide,
    emissive:new THREE.Color(0x1a0d05).convertSRGBToLinear(),emissiveIntensity:.06
  });
  var leaves=new THREE.InstancedMesh(_pileLeafGeo,leafMat,n);
  leaves.frustumCulled=false;                  /* 实例分布远大于单片叶的包围球 */
  leaves.castShadow=false;leaves.receiveShadow=true;   /* 丘体投影即可，避免单片叶投出孤立大黑影 */
  var dummy=new THREE.Object3D();
  var zAxis=new THREE.Vector3(0,0,1),nrm=new THREE.Vector3();
  var quat=new THREE.Quaternion(),spin=new THREE.Quaternion(),col=new THREE.Color();
  for(var i=0;i<n;i++){
    var a=Math.random()*Math.PI*2,mode=Math.random();
    var x,z,y,sc,rr,p;
    if(mode<.82){                               /* 丘面：沿穹顶分层铺叶 */
      var u=Math.sqrt(Math.random());
      var dome=Math.pow(1-u*u,.65);
      rr=pileR*u*.98;
      p=stageClamp(px+Math.cos(a)*rr,pz+Math.sin(a)*rr*.92,maxR);
      y=stageY(p.x,p.z)+pileH*(.12+.82*dome)+(Math.random()-.5)*1.6;
      nrm.set(Math.cos(a)*u*.55,1,Math.sin(a)*u*.55);
      sc=2.8+Math.random()*3.0;
    }else if(mode<.96){                         /* 堆脚：散落在草坪上 */
      rr=pileR*(.95+Math.random()*.85);
      p=stageClamp(px+Math.cos(a)*rr,pz+Math.sin(a)*rr*.92,maxR);
      y=stageY(p.x,p.z)+.8+Math.random()*1.8;
      nrm.set((Math.random()-.5)*.25,1,(Math.random()-.5)*.25);
      sc=3.0+Math.random()*3.0;
    }else{                                      /* 少量斜插叶：补足轮廓 */
      rr=pileR*(.55+Math.random()*.55);
      p=stageClamp(px+Math.cos(a)*rr,pz+Math.sin(a)*rr*.92,maxR);
      y=stageY(p.x,p.z)+pileH*(.16+Math.random()*.55);
      nrm.set(Math.cos(a)*.5,.8,Math.sin(a)*.5);
      sc=2.4+Math.random()*2.0;
    }
    nrm.normalize();
    quat.setFromUnitVectors(zAxis,nrm);
    spin.setFromAxisAngle(zAxis,Math.random()*Math.PI*2);
    quat.multiply(spin);
    dummy.position.set(p.x,y,p.z);
    dummy.quaternion.copy(quat);
    dummy.scale.setScalar(sc);
    dummy.updateMatrix();
    leaves.setMatrixAt(i,dummy.matrix);
    col.set(cols[Math.floor(Math.random()*cols.length)]).convertSRGBToLinear();
    leaves.setColorAt(i,col);
  }
  leaves.instanceMatrix.needsUpdate=true;
  if(leaves.instanceColor)leaves.instanceColor.needsUpdate=true;
  leaves.userData.pick={kind:'pile'};
  pickMeshes.push(leaves);g.add(leaves);
  /* 几片悬在堆上方的落叶：对应参考图里正在飘落的叶子 */
  var airMat=leafMat.clone();
  airMat.emissive=new THREE.Color(0x3a1c08).convertSRGBToLinear();
  airMat.emissiveIntensity=.45;
  var air=new THREE.InstancedMesh(_pileLeafGeo,airMat,4);
  air.frustumCulled=false;
  air.castShadow=false;air.receiveShadow=false;
  for(var k=0;k<4;k++){
    var aa=Math.random()*Math.PI*2;
    var ar=pileR*(.75+Math.random()*.8);
    nrm.set((Math.random()-.5)*1.2,.25+Math.random()*.75,(Math.random()-.5)*1.2).normalize();
    quat.setFromUnitVectors(zAxis,nrm);
    spin.setFromAxisAngle(zAxis,Math.random()*Math.PI*2);
    quat.multiply(spin);
    dummy.position.set(px+Math.cos(aa)*ar,py+pileH*(1.15+Math.random()*.75),pz+Math.sin(aa)*ar*.9);
    dummy.quaternion.copy(quat);
    dummy.scale.setScalar(2.0+Math.random()*1.4);
    dummy.updateMatrix();
    air.setMatrixAt(k,dummy.matrix);
    col.set(cols[Math.floor(Math.random()*6)]).convertSRGBToLinear();
    air.setColorAt(k,col);
  }
  air.instanceMatrix.needsUpdate=true;
  if(air.instanceColor)air.instanceColor.needsUpdate=true;
  air.userData.pick={kind:'pile'};
  pickMeshes.push(air);g.add(air);
  scene.add(g);_pileGroup=g;
}
function removeLeafPile(){
  if(!_pileGroup)return;
  var mats=new Set();
  _pileGroup.traverse(function(o){
    var i=pickMeshes.indexOf(o);
    if(i>=0)pickMeshes.splice(i,1);
    if(o.material&&!mats.has(o.material)){mats.add(o.material);o.material.dispose()}
  });
  scene.remove(_pileGroup);_pileGroup=null;
  if(_pileLeafGeo){_pileLeafGeo.dispose();_pileLeafGeo=null}
  if(_pileMoundGeo){_pileMoundGeo.dispose();_pileMoundGeo=null}
}

/* ---------- 落叶堆常驻：按真实今天的历史欠账构建，离开今日不销毁 ---------- */
var _pileSig='',_pileTimer=null;
function leafPileList(){
  var t0=today();
  var vw=weekKeyOf(parse(t0.d));
  return q.leafPile(allTreeRoots(),data.temps,weekDays(vw)[0],t0.d);
}
function leafPileSig(list){
  return list.map(function(n){return n.id}).sort(function(a,b){return a-b}).join('|');
}
function registerPilePicks(){
  if(!_pileGroup)return;
  _pileGroup.traverse(function(o){
    if(o.userData&&o.userData.pick&&pickMeshes.indexOf(o)<0)pickMeshes.push(o);
  });
}
function refreshLeafPile(force){
  if(!_stageBody)return;
  registerPilePicks();
  var list=leafPileList();
  var sig=leafPileSig(list);
  if(!force&&sig===_pileSig&&(sig===''||_pileGroup))return;
  _pileSig=sig;
  buildLeafPile(list);
}
function scheduleLeafPileRefresh(){
  if(_pileTimer)clearTimeout(_pileTimer);
  _pileTimer=setTimeout(function(){_pileTimer=null;refreshLeafPile()},220);
}
store.on('data',function(){registerPilePicks();scheduleLeafPileRefresh()});

export function enterToday(){
  var el=document.getElementById('viewToday');
  if(!el)return;
  viewsMark();
  injectCSS();
  if(!_execRestored){execRestore();_execRestored=true}  /* 首次进今日页恢复执行状态 */
  var t0=today();
  var vd=viewDay()||t0.d;               /* 日视角：默认真今天（05.4） */
  /* 交互优化：同一日重渲染（完成/台账变更）保持清单滚动位置；切日则回顶 */
  var _scrollKeep=0;
  if(_lastListDay===vd){
    var _oldBody=el.querySelector('.tp-body');
    if(_oldBody)_scrollKeep=_oldBody.scrollTop;
  }
  _lastListDay=vd;
  var vw=weekKeyOf(parse(vd));         /* 周树/落果/落叶堆按该日所属周呈现 */
  var isTd=vd===t0.d;
  _histRO=vd<t0.d;                     /* 历史日视角：只读（R28/R33）；执行区不渲染但状态保留（05.6 v10） */
  ensureStageRock();                    /* 小岛常驻：世界岛不再隐藏，两岛同处一片天空 */
  if(!todayMounted()){_savedRoot=data.root;setTodayMounted(true)}
  var vroot=buildWeekVTree(t0,vw);
  data.root=vroot;
  var treeH=weekTreeHeight(vroot);
  vroot._treeH=treeH;
  STAGE.treeH=treeH;
  var _treeX=STAGE.treeX!=null?STAGE.treeX:STAGE.x;
  var _treeZ=STAGE.treeZ!=null?STAGE.treeZ:STAGE.z;
  vroot._gx=_treeX;vroot._gz=_treeZ;
  vroot._groundY=_stageHeightAt?_stageHeightAt(_treeX,_treeZ):STAGE.groundY;
  rebuild();
  buildFallenFruits(q.fallenFruits(allTreeRoots(),data.temps,vw,t0.d));
  refreshLeafPile();
  try{setEnvFocus(STAGE.x,STAGE.groundY+20,STAGE.z,STAGE.R0*1.7)}catch(e){}
  frameToday(treeH);                   /* 只改取景：焦点从大岛移到小岛 */
  /* 渲染 DOM */
  var todayLs=q.dayItems(allTreeRoots(),vd,data.temps);
  var maxOrder=0;
  todayLs.forEach(function(l){if(l.order!=null&&l.order>maxOrder)maxOrder=l.order});
  todayLs.forEach(function(l){if(l.order==null)l.order=++maxOrder});
  todayLs.sort(function(a,b){return(a.order||0)-(b.order||0)});
  var undone=todayLs.filter(function(l){return l.progress<1});
  var done=todayLs.filter(function(l){return l.progress>=1});
  var totalH=todayLs.reduce(function(s,l){return s+(l.hours||0)},0);
  var doneH=todayLs.reduce(function(s,l){return s+(l.progress>=1?(l.hours||0):0)},0);
  var pct=totalH>0?Math.round(doneH/totalH*100):0;      /* 工时加权（05.5） */
  var dayCap=dayCapOf(data.caps,vd);
  var h='<div class="tp">';
  h+='<div class="tp-head"><div>';
  h+='<div class="tp-date">'+dayLabel(vd).split(' ')[0]+' '+(+vd.slice(8))+
    (isTd?'<span class="tp-chip-today">今天</span>':'<span class="tp-chip-m">'+(+vd.slice(5,7))+'月</span>')+'</div>';
  var loadPct=dayCap>0?totalH/dayCap:(totalH>0?1:0);            /* 与泡泡水位同口径（R24） */
  var loadCls=loadPct>=1?'over':loadPct>=.8?'warn':'ok';
  h+='<div class="tp-sub num"><b style="color:var(--lx-text-1)">'+undone.length+'</b> 项待完成 · 负载 <b style="color:var(--lx-text-1)">'+Math.round(totalH)+'/'+dayCap+'h</b>'+
    '<span class="load-bar '+loadCls+'"><i style="width:'+Math.min(loadPct,1)*100+'%"></i></span></div>';
  h+='</div><div class="ring-big" style="--p:'+pct+'%"><span class="rt num">'+pct+'%</span></div>';
  if(!_histRO)h+='<div class="tp-temp" id="tpTemp" title="新增临时任务并落到'+(isTd?'今天':'该日')+'">＋ 临时</div>';
  h+='</div>';
  h+='<div class="tp-body'+(_histRO?' hist':'')+'">';
  h+='<div class="tp-sec">☀ '+(_histRO?'历史 · ':'')+dayLabel(vd).split(' ')[0]+' \u00b7 任务</div>';
  _cardSeq=0;
  if(!todayLs.length){
    h+='<div class="tp-empty"><div class="te-ico">◌</div>'+
      '<div class="te-t">'+(isTd?'今天':'这一天')+'还没有排程</div>'+
      '<div class="te-s">到周规划把任务拖进日泡泡，或点右上「＋临时」快速添加</div>'+
      (!_histRO?'<button class="te-btn" id="teGoWeek">去周规划</button>':'')+'</div>';
  }
  undone.forEach(function(l){h+=taskCard(l)});
  if(done.length){
    h+='<div class="tp-sec done-hdr" data-act="donetoggle"><span class="dh-arrow">'+(_doneOpen?'▾':'▸')+
      '</span> 已完成 · '+done.length+'</div>';
    h+='<div class="done-wrap'+(_doneOpen?' open':'')+'"><div class="done-inner">';
    done.forEach(function(l){h+=taskCard(l)});
    h+='</div></div>';
  }
  h+='</div></div>';
  h+='<div class="tp-days" id="tpDays"></div>';
  if(!_histRO)h+='<div id="execZone"></div>';   /* 05.6/R33：仅非历史日渲染执行区 */
  el.innerHTML=h;
  if(_scrollKeep){var _nb=el.querySelector('.tp-body');if(_nb)_nb.scrollTop=_scrollKeep}
  bindGovBadges(el);
  bindToday();
  execRender();
  renderDayStrip(vd,vw,t0);
}
export function leaveToday(){
  /* 执行区状态保留（05.6 v10）——切视图不清空，计时以 startedAt 续算。
     小岛常驻场景：离开今日只把取景与环境焦点交还世界岛。 */
  removeFallenFruits();
  var wi2=getWorldIsland();
  if(todayMounted()){
    setTodayMounted(false);
    data.root=_savedRoot;
    _savedRoot=null;
    rebuild();
    refreshLeafPile();
    if(wi2&&wi2.boundingBox){
      /* 恢复世界取景（自适应岛幅，瞄准岛盘中心） */
      var R=wi2._R||islandRadiusOf(wi2);
      import('./camera.js').then(function(c){
        c.tgtGoal.set(wi2.boundingBox.cx,180,wi2.boundingBox.cz);
        c.sphGoal.r=clamp(R*2.05,700,2600);
        c.startCamEase(2200);
      });
      try{setEnvFocus(wi2.boundingBox.cx,120,wi2.boundingBox.cz,R*1.25)}catch(e){}
    }
  }
}

/* ---------- 底部日条（05.4：与周规划 7 泡泡同源同款） ----------
   点当前日回周规划（回到该日所属周，泡泡收拢飞回 T15）；点其他日切换日视角 */
function renderDayStrip(vd,vw,t0){
  var wrap=document.getElementById('tpDays');
  if(!wrap)return;
  var h='';
  weekDays(vw).forEach(function(dk,i){
    var ld=q.dayHours(allTreeRoots(),dk,data.temps),cap=dayCapOf(data.caps,dk);
    var pct=cap>0?ld/cap:(ld>0?1:0);
    var cls=pct>=1?'over':pct>=.8?'warn':'ok';
    var isTd=dk===t0.d;
    h+='<div class="bubble '+cls+(isTd?' today':'')+(dk===vd?' sel':'')+'" data-dk="'+dk+'"'+
      ' data-rise style="--i:'+i+';--rise-base:110ms"'+
      ' title="'+(dk===vd?'再点回周规划 · ':'切换到这一天 · ')+dayLabel(dk).split(' ')[0]+' '+dk.slice(8)+'">'+
      '<div class="wave" style="height:'+Math.min(pct,1)*82+'%"></div>'+
      '<span class="dw">'+dayLabel(dk).split(' ')[0]+(isTd?' \u00b7 今天':'')+'</span>'+
      '<span class="dd num">'+dk.slice(8)+'</span>'+
      '<span class="hh num"><b>'+Math.round(ld)+'</b>/'+cap+'h</span>'+
      '</div>';
  });
  wrap.innerHTML=h;
  wrap.querySelectorAll('.bubble').forEach(function(b){
    b.onclick=function(){
      var dk=b.dataset.dk;
      if(dk===vd)backToWeek(vw);        /* 再点当前日 = 回周规划（该日所属周） */
      else{setDay(dk);enterToday()}     /* 点其他日：切换日视角 */
    };
  });
}
/* 回周规划：日泡泡飞回周规划的日期列（T15，与月↔周反向同构）。 */
function makeWeekDayAnchors(){
  var map={};
  document.querySelectorAll('#wkDayRail .wk-day').forEach(function(day){
    var dw=day.querySelector('.wk-dw'),dd=day.querySelector('.wk-dd');
    var r=(dw||day).getBoundingClientRect();
    var a=document.createElement('div');
    a.textContent=(dw?dw.textContent:'')+' '+(dd?dd.textContent:'');
    a.style.cssText='position:fixed;z-index:130;pointer-events:none;box-sizing:border-box;'+
      'left:'+Math.round(r.left-6)+'px;top:'+Math.round(r.top-4)+'px;'+
      'width:'+Math.round(Math.max(48,r.width+12))+'px;height:24px;'+
      'display:flex;align-items:center;justify-content:center;white-space:nowrap;'+
      'background:var(--bd-surface-2,#1A1F2A);border:1px solid var(--bd-line,rgba(255,255,255,.10));'+
      'border-radius:999px;font:600 9.5px sans-serif;color:var(--bd-text-2,#A7AEC0)';
    document.body.appendChild(a);
    map[day.dataset.dk]=a;
  });
  return map;
}
function backToWeek(vw){
  var clicked=document.querySelector('#tpDays .bubble.sel');
  if(clicked)clicked.style.opacity='.55';
  setTimeout(function(){
    /* 起点矩形在切换视图前捕获 */
    var caps=[];
    document.querySelectorAll('#tpDays .bubble').forEach(function(el){
      caps.push({el:el,rect:el.getBoundingClientRect()})});
    setWeek(vw);                        /* 回到该日所属周（T6） */
    showView('week');
    var dest=makeWeekDayAnchors();
    flyWeekBubbles(caps.filter(function(c){return dest[c.el.dataset.dk]})
      .map(function(c){return {fromEl:c.el,fromRect:c.rect,toEl:dest[c.el.dataset.dk]}}));
    setTimeout(function(){
      Object.keys(dest).forEach(function(k){try{dest[k].remove()}catch(e){}});
    },1000);
  },50);
}

/* ---------- 清单卡 ---------- */
var _cardSeq=0;
function taskCard(l){
  var done=l.progress>=1;
  var subs=l.checklist||[];
  var doneSubs=subs.filter(function(s){return s.done}).length;
  var p=done?100:(subs.length?Math.round(doneSubs/subs.length*100):0);
  var hasSubs=subs.length>0;
  var executing=!!execFind(l.id);
  /* R109/R110 硬锁状态：依赖/外部前置未满足 → 灰化+状态列 */
  var blockers=done?[]:completionBlockers(l);
  var locked=blockers.length>0;
  var lockHtml=locked?' <span class="lock-flag" style="color:var(--lx-warn,#D9A13E);font-size:10px">🔒 '+
    blockers.map(function(b){return escHtml(b.message)}).join('；')+'</span>':'';
  var sub;
  if(l.lvl==='temp'){
    sub='<span class="temp-tag" title="临时任务（全局日程池）">程</span>';
  }else{
    var tn=treeName(l),short=tn?tn.split(' · ').pop():'';
    sub=short?'<i class="tree-dot" style="background:'+treeColorCss(l)+'" title="'+escHtml(tn)+'"></i>'+escHtml(short):'';
  }
  if(hasSubs)sub+=' · '+doneSubs+'/'+subs.length;
  if(executing)sub+=' <span class="exec-flag">⚡ 执行中</span>';
  /* R111 期限角标 */
  var t0=today();
  var dueBadge=(!done&&isDue(l,t0.d))?'<span class="mk-tag" style="background:rgba(255,80,60,.18);color:#FF6A5A" title="已超期 '+l.due+'">⏰超期</span>':'';
  var pb=l.kind==='probe'?govBadge(l):'';
  /* R110 外部前置触发按钮 */
  var extTip='外部等待'
    +(l.extWaitAt?' · 已等 '+Math.max(0,Math.floor((Date.now()-l.extWaitAt)/86400000))+' 天':'')
    +(l.extWaitDue?(String(l.extWaitDue)<t0.d?' · 已超预计返回 '+l.extWaitDue:' · 预计 '+l.extWaitDue+' 返回'):'');
  var extBtn=(!done&&l.extWait&&l.extWaitState!=='resolved')?
    '<span class="ext-resolve" data-ext="'+l.id+'" title="'+extTip+'" style="cursor:default;font-size:10px;color:var(--lx-ok,#4CC38A);padding:2px 6px;border:1px solid var(--lx-ok,#4CC38A);border-radius:5px">✓已到货</span>':'';
  return '<div class="td-task'+(done?' done':'')+(executing?' executing':'')+(locked?' dep-locked':'')+'" data-nid="'+l.id+'"'+
    (done?'':' data-rise style="--i:'+(_cardSeq++)+';--rise-base:60ms"')+
    (locked?' style="opacity:.55"':'')+'>'+
    '<span class="ring'+(done?' done':(locked?' zero':(p===0?' zero':'')))+'" style="--p:'+(locked?0:p)+'%" data-act="done"'+(locked?' data-locked="1"':'')+'></span>'+
    '<div style="flex:1;min-width:0"><span class="td-name" title="'+escHtml(l.title)+'">'+escHtml(l.title)+'</span>'+
    pb+dueBadge+extBtn+'<span class="td-sub">'+sub+lockHtml+'</span></div>'+
    (l.makeup?'<span class="mk-tag" title="补点 '+l.makeup+'">补 '+l.makeup.slice(5)+'</span>':'')+
    '<span class="hrs num">'+Math.round(l.hours||0)+'h</span>'+
    (!_histRO&&!done?'<span class="td-del" data-del="'+l.id+'" data-temp="'+(l.lvl==='temp'?1:0)+'" title="'+(l.lvl==='temp'?'删除临时任务':'移出今日排期')+'">×</span>':'')+
    '</div>'+
    (hasSubs||!done&&!_histRO?'<div class="sub-chips">'+
      subs.map(function(s,i){
        return '<span class="sub-chip'+(s.done?' done':'')+'" data-si="'+i+'" data-nid="'+l.id+'">'+
          '<button class="sub-ck'+(s.done?' on':'')+'" data-sub="'+l.id+'|'+i+'" title="'+(s.done?'取消':'完成')+'">\u2713</button>'+
          '<span class="sub-cn" title="'+escHtml(s.t)+'" data-edit="'+l.id+'|'+i+'">'+escHtml(s.t)+'</span>'+
          (!_histRO?'<span class="sub-dl" data-sd="'+l.id+'|'+i+'" title="删除">×</span>':'')+
          '</span>';
      }).join('')+
      (!_histRO&&!done?'<span class="sub-plus" data-nid="'+l.id+'" title="添加子项">\uff0b</span>':'')+
      '</div>':'');
}

/* ---------- 交互 ---------- */
/* 树节点 + 日程池（临时任务）通用查找（§8.2：清单含临时任务；
   临时任务支持子级，需递归查找——与 weekview.tempById 同口径） */
function tempAnyById(list,id){
  for(var i=0;i<(list||[]).length;i++){
    var t=list[i];
    if(t.id===id)return t;
    var c=tempAnyById(t.children,id);
    if(c)return c;
  }
  return null;
}
function nodeAnyById(id){
  var n=nodeInWorld(id);
  if(n)return n;
  return tempAnyById(data.temps,id);
}
/* 完成/撤回写入（R28+R98 完成动词路由）：探针→落定；增量/交付→勾选；撤回=仅"今天完成的"可撤 */
function writeDone(n,val){
  /* R98 completeOf 路由——视图零 kind 特判的例外：探针需开表单，先行拦截 */
  if(val&&n.kind==='probe'&&!(n.probe&&n.probe.settled)){govSettle(n);return false}
  if(n.kind==='increment'&&val&&!n.progress){
    /* R90 回问提示（提示级，不拦截完成） */
    setTimeout(function(){
      notify.toast('⟳ 回问（R90）：这个增量改变了什么假设？——出目标版本 v'+((data.root.goalVersions||[]).length+1));
    },600);
  }
  if(!val){
    var todayStart=new Date();todayStart.setHours(0,0,0,0);
    if(!n.completedAt||n.completedAt<todayStart.getTime()){
      notify.toast('仅限今天完成的任务可点环撤回（R28）');
      return false;
    }
  }
  completeOf(n,val);   /* R98：task/increment=勾选；probe 走落定；milestone 拒绝 */
  return true;
}
/* 完成编排（T16/T9c/T9g）：金色粒子 → 移出执行区 → 重渲染（顺序不可倒） */
function completeWithRitual(ritualHost,nodeId){
  viewsMark();                                /* 仪式期间挡住订阅重渲染 */
  if(ritualHost)ripeRitual(ritualHost);
  setTimeout(function(){
    execRemove(nodeId);
    enterToday();
  },460);
}
var sortDrag=null;
function bindToday(){
  var goW=document.getElementById('teGoWeek');       /* 空态行动按钮：跳周规划 */
  if(goW)goW.onclick=function(){
    var b=document.querySelector('#navSeg [data-nav="week"]');
    if(b)b.click();
  };
  var tmpBtn=document.getElementById('tpTemp');
  if(tmpBtn)tmpBtn.onclick=function(){
    var vd=viewDay()||today().d;                 /* 落到当前查看的日（05.4） */
    tmpPrompt('新临时任务（落到'+(vd===today().d?'今天':dayLabel(vd).split(' ')[0]+' '+vd.slice(8))+'）',function(nm,hh){
      if(!nm)return;
      data.temps=data.temps||[];
      /* 置顶：order 取当日清单最小值-1（列表按 order 升序——无 order 的补位项
         会在渲染时拿 maxOrder+1 排尾，故 min-1 必在其上；修复"新增落最底"） */
      var minO=1;
      q.dayItems(allTreeRoots(),vd,data.temps).forEach(function(l){
        if(l.order!=null&&l.order<minO)minO=l.order});
      addTemp({title:nm,hours:hh,assignD:vd,assignW:weekKeyOf(parse(vd)),order:minO-1});   /* 可撤销（R34） */
      if(!(hh>0))notify.toast('临时任务未填工时——按 0h 计（R26）');
      enterToday();
    });
  };
  var el=document.getElementById('viewToday');
  /* 已完成组展开/收起（默认折叠） */
  /* 已完成组：就地展开/收起（200ms 高度过渡，不整页重渲染） */
  el.querySelectorAll('[data-act="donetoggle"]').forEach(function(t){
    t.onclick=function(){
      _doneOpen=!_doneOpen;
      var a=t.querySelector('.dh-arrow');if(a)a.textContent=_doneOpen?'▾':'▸';
      var w=el.querySelector('.done-wrap');if(w)w.classList.toggle('open',_doneOpen);
    };
  });
  /* 完成/取消：完成走「熟柿仪式」（环充能+果粒迸发）后延迟重渲染；
     取消即时重渲染；历史日一律只读（R28/R33） */
  el.querySelectorAll('[data-act="done"]').forEach(function(ck){
    ck.onclick=function(e){
      e.stopPropagation();
      /* R109/R110 硬锁：locked 环点击 → toast 拦截，不开完成 */
      if(ck.dataset.locked){
        var lc=ck.closest('.td-task');
        var ln=lc?nodeAnyById(+lc.dataset.nid):null;
        if(ln){
          var bs=completionBlockers(ln);
          notify.toast(bs.length?bs[0].message:'🔒 等前置完成');
        }
        return;
      }
      var card=ck.closest('.td-task');
      var n=nodeAnyById(+card.dataset.nid);
      if(!n)return;
      if(_histRO){notify.toast('历史日视角只读（R33）');return}
      var toDone=n.progress<1;
      if(!writeDone(n,toDone))return;
      if(toDone)completeWithRitual(card,n.id);
      else enterToday();
    };
  });
  /* R110 外部前置触发按钮 */
  el.querySelectorAll('[data-ext]').forEach(function(btn){
    btn.onclick=function(e){
      e.stopPropagation();
      var n=nodeAnyById(+btn.dataset.ext);
      if(!n)return;
      resolveExtWait(n);
      notify.toast('✓ 外部前置已触发——依赖链解锁');
      enterToday();
    };
  });
  /* 执行区：点击任务卡主体（非环非按钮）= 开始执行（05.6 T9a） */
  el.querySelectorAll('.td-task').forEach(function(card){
    card.addEventListener('click',function(e){
      if(_histRO)return;
      if(e.target.closest('[data-act],.sub-plus,.sub-ck,.sub-chip,.sub-dl,.sub-edit'))return;
      var n=nodeAnyById(+card.dataset.nid);
      if(!n||n.progress>=1)return;
      execAdd(n.id);
    });
  });
  /* ＋ 子项按钮（卡内行内，点击添加占位子项） */
  el.querySelectorAll('.sub-plus').forEach(function(sp){
    sp.onclick=function(e){
      e.stopPropagation();
      var n=nodeAnyById(+sp.dataset.nid);
      if(n){
        n.checklist=n.checklist||[];
        n.checklist.push({t:'新子项',done:false});
        touch();
      }
      enterToday();
    };
  });
  /* ── 任务卡删除（临时=直接删 / 树任务=移出排期）── */
  el.querySelectorAll('.td-del').forEach(function(dl){
    dl.onclick=function(e){
      e.stopPropagation();
      var id=+dl.dataset.del;
      var isTemp=dl.dataset.temp==='1';
      if(isTemp){
        if(!confirm('删除此临时任务？'))return;
        removeTemp(id);                     /* 可撤销（R34） */
        execRemove(id);
      }else{
        var n=nodeAnyById(id);
        if(!n)return;
        if(!confirm('将「'+n.title+'」移出今日排期？（任务保留在树中，可在周规划重新排期）'))return;
        updateTask(n,{assignD:null});
        execRemove(id);
      }
      enterToday();
    };
  });
  /* ── 子项删除（hover ×，直接删）── */
  el.querySelectorAll('.sub-dl').forEach(function(sd){
    sd.onclick=function(e){
      e.stopPropagation();
      var p=sd.dataset.sd.split('|');
      var n=nodeAnyById(+p[0]);
      if(n&&n.checklist)n.checklist.splice(+p[1],1);
      touch();enterToday();
    };
  });
  /* ── 子项双击改名（原位输入框）── */
  el.querySelectorAll('.sub-cn[data-edit]').forEach(function(cn){
    cn.ondblclick=function(e){
      e.stopPropagation();
      if(_histRO)return;
      var p=cn.dataset.edit.split('|');
      var n=nodeAnyById(+p[0]);
      if(!n||!n.checklist||!n.checklist[+p[1]])return;
      /* 原位替换为输入框 */
      var old=cn.textContent;
      var inp=document.createElement('input');
      inp.className='sub-edit';
      inp.value=old;
      cn.style.display='none';
      cn.parentElement.insertBefore(inp,cn);
      inp.focus();inp.select();
      function fin(v){
        inp.remove();cn.style.display='';
        if(v&&v!==old){
          n.checklist[+p[1]].t=v;
          touch();
        }
        enterToday();
      }
      inp.onkeydown=function(ev){ev.stopPropagation();
        if(ev.key==='Enter')fin(inp.value.trim()||old);
        if(ev.key==='Escape')fin(null);
      };
      inp.onblur=function(){fin(inp.value.trim()||old)};
      inp.onclick=function(ev){ev.stopPropagation()};
    };
  });
  /* 勾选子项 → 全勾后自动完成（R28；粒子先于移出）；完成=正式 ✓ 钮（05.2） */
  el.querySelectorAll('.sub-ck').forEach(function(mr){
    mr.onclick=function(e){
      e.stopPropagation();
      if(_histRO)return;
      var p=mr.dataset.sub.split('|');
      var nid=+p[0],si=+p[1];
      var n=nodeAnyById(nid);
      if(!n||!n.checklist||!n.checklist[si])return;
      n.checklist[si].done=!n.checklist[si].done;
      var all=n.checklist.every(function(s){return s.done});
      if(all&&n.progress<1){
        if(writeDone(n,true))completeWithRitual(mr.closest('.td-task'),n.id);
      }else touch();
      enterToday();
    };
  });
  /* 拖动排序（order 持久化——含临时任务） */
  el.querySelectorAll('.td-task').forEach(function(card){
    card.addEventListener('pointerdown',function(e){
      if(e.button!==0)return;
      if(_histRO)return;
      if(e.target.closest('[data-act],.sub-plus,.sub-ck,.sub-chip,.sub-dl,.sub-edit,.td-del'))return;
      sortDrag={card:card,moved:false,px0:e.clientX,py0:e.clientY};
      window.addEventListener('pointermove',sortMove);
      window.addEventListener('pointerup',sortUp);
    });
  });
}
function sortMove(e){
  if(!sortDrag)return;
  if(!sortDrag.moved&&Math.abs(e.clientX-sortDrag.px0)+Math.abs(e.clientY-sortDrag.py0)>5){
    sortDrag.moved=true;
    /* 基准快照（未位移时的卡序与中点）——此后落点按基准计算，避免位移反馈抖动 */
    sortDrag.cards=[...document.querySelectorAll('#viewToday .tp-body .td-task')];
    sortDrag.mids=sortDrag.cards.map(function(c){
      var r=c.getBoundingClientRect();return r.top+r.height/2});
    sortDrag.h=sortDrag.card.getBoundingClientRect().height+6;
    sortDrag.cards.forEach(function(c){
      if(c!==sortDrag.card)c.style.transition='transform .08s ease'});
  }
  if(!sortDrag.moved)return;
  sortDrag.card.style.opacity=.4;
  /* 落点（与 sortUp 同口径：首个基准中点在指针之下的卡） */
  var ti=sortDrag.cards.length;
  for(var i=0;i<sortDrag.cards.length;i++){
    if(sortDrag.cards[i]===sortDrag.card)continue;
    if(e.clientY<sortDrag.mids[i]){ti=i;break}
  }
  var di=sortDrag.cards.indexOf(sortDrag.card);
  sortDrag.cards.forEach(function(c,i){
    if(c===sortDrag.card)return;
    var y=0;
    if(di<ti&&i>di&&i<ti)y=-sortDrag.h;
    else if(di>ti&&i>=ti&&i<di)y=sortDrag.h;
    c.style.transform=y?'translateY('+y+'px)':'';
  });
  /* 插入位间隙线 */
  var body=document.querySelector('#viewToday .tp-body');
  if(body){
    var line=document.getElementById('dropLine');
    if(!line){line=document.createElement('div');line.id='dropLine';body.appendChild(line)}
    var ref=(ti<sortDrag.cards.length)?sortDrag.cards[ti]:sortDrag.cards[sortDrag.cards.length-1];
    var rr=ref.getBoundingClientRect(),br=body.getBoundingClientRect();
    var topPx=(ti<sortDrag.cards.length?rr.top-3:rr.bottom+3)-br.top+body.scrollTop;
    line.style.top=topPx+'px';
  }
}

/* ---------- 熟柿仪式（T16：≈460ms 编排） ----------
   环充能至 100%（--p 过渡）→ 任务名划线扫过 → 熟柿金脉冲 →
   数粒柿色果粒自环心迸发；随后整体重渲染沉入已完成组 */
function ripeRitual(card){
  card.classList.add('completing');
  var ring=card.querySelector('.ring');
  if(ring)ring.style.setProperty('--p','100%');
  /* 果粒迸发（柿色系：熟柿/黄柿/半熟） */
  var COLORS=['#D97618','#E8A44C','#D9C46A','#C25A2B'];
  var host=ring||card;
  var hr=host.getBoundingClientRect(),cr=card.getBoundingClientRect();
  var cx=hr.left-cr.left+hr.width/2,cy=hr.top-cr.top+hr.height/2;
  if(!card.style.position||card.style.position==='static')card.style.position='relative';
  for(var i=0;i<7;i++){
    var p=document.createElement('span');
    var ang=Math.PI*2*(i/7)+Math.random()*.6;
    var dist=26+Math.random()*20;
    p.style.cssText='position:absolute;left:'+cx+'px;top:'+cy+'px;width:5px;height:5px;'+
      'border-radius:50%;background:'+COLORS[i%COLORS.length]+';'+
      'pointer-events:none;z-index:5;box-shadow:0 0 6px rgba(217,118,24,.5)';
    card.appendChild(p);
    try{
      p.animate([
        {transform:'translate(-50%,-50%) scale(1)',opacity:1},
        {transform:'translate(calc(-50% + '+Math.cos(ang)*dist+'px),calc(-50% + '+Math.sin(ang)*dist+'px)) scale(.25)',opacity:0}
      ],{duration:380+Math.random()*140,easing:'cubic-bezier(.22,1,.36,1)',fill:'forwards'});
    }catch(e){}
    setTimeout(function(){p.remove()},560);
  }
  setTimeout(function(){card.classList.remove('completing')},620);
}
function sortUp(e){
  if(!sortDrag)return;
  var d=sortDrag;sortDrag=null;
  window.removeEventListener('pointermove',sortMove);
  window.removeEventListener('pointerup',sortUp);
  d.card.style.opacity='';
  /* 清让位与间隙线 */
  if(d.cards)d.cards.forEach(function(c){
    if(c!==d.card){c.style.transform='';c.style.transition=''}});
  var ln=document.getElementById('dropLine');if(ln)ln.remove();
  if(!d.moved)return;
  /* 找落点：插到哪个 .td-task 之前（优先用基准中点，与让位反馈一致） */
  var cards=d.cards||[...document.querySelectorAll('.td-task')];
  var target=null;
  if(d.mids){
    for(var i=0;i<cards.length;i++){
      if(cards[i]===d.card)continue;
      if(e.clientY<d.mids[i]){target=cards[i];break}
    }
  }else{
    for(var k=0;k<cards.length;k++){
      var r=cards[k].getBoundingClientRect();
      if(e.clientY<r.top+r.height/2){target=cards[k];break}
    }
  }
  if(target&&target!==d.card){
    target.parentElement.insertBefore(d.card,target);
  }else if(!target){
    d.card.parentElement.appendChild(d.card);
  }
  /* 更新 order（树任务 + 临时任务） */
  var ids=[...document.querySelectorAll('.td-task')].map(function(c){return +c.dataset.nid});
  ids.forEach(function(nid,idx){
    var n=nodeAnyById(nid);
    if(n)n.order=idx;
  });
  touch();
}

/* ＋临时：命名+工时小浮层（R26：工时可空/0，快速记录优先） */
function tmpPrompt(title,done){
  var ov=document.createElement('div');ov.className='pt-np-ov';
  ov.innerHTML='<div class="pt-np"><div class="t">'+title+'</div>'+
    '<input class="a" type="text" placeholder="名称…"><input class="b" type="text" placeholder="工时 h（可空）">'+
    '<div class="btns"><button class="no">取消</button><button class="ok">确定</button></div></div>';
  document.body.appendChild(ov);
  var a=ov.querySelector('.a'),b=ov.querySelector('.b');a.focus();
  function fin(v){ov.remove();if(v)done(v[0],v[1])}
  function tryOk(){var nm=a.value.trim(),hv=parseFloat(b.value)||0;fin(nm?[nm,hv]:null)}
  ov.querySelector('.no').onclick=function(){fin(null)};
  ov.querySelector('.ok').onclick=tryOk;
  ov.addEventListener('pointerdown',function(e){if(e.target===ov)fin(null)});
  ov.addEventListener('keydown',function(e){
    if(e.key==='Enter')tryOk();
    if(e.key==='Escape')fin(null);
    e.stopPropagation()});
}
/* 补点选择器 Esc 关闭（capture 阶段先于 interact 的相机复位） */
document.addEventListener('keydown',function(e){
  if(e.key!=='Escape')return;
  var ov=document.getElementById('mkpOverlay');
  if(ov&&ov.classList.contains('open')){
    ov.classList.remove('open');
    e.stopPropagation();
  }
},true);
