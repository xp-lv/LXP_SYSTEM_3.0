import THREE from './three.js';
import {clamp,escHtml,mulberry32} from './utils.js';
import {markRendered as viewsMark,showView} from './router.js';
import {pickMeshes,state} from './state.js';
import {scene} from './scene.js';
import {data} from './state.js';
import {updateTask,updateTemp,addTemp,removeTemp,bulkMakeup,setCloseNote,completeOf,resolveExtWait,
        toggleChecklistItem,addChecklistItem,removeChecklistItem,renameChecklistItem,renameNode,
        setOrder,ensureOrder,setExec} from './mutations.js';
import {govSettle,govBadge,bindGovBadges,govMenuAt,bindModalEsc} from './gov-ui.js';
import {createNoteFlow,openNoteViewer} from './notes.js';
import {inlineEdit} from './inline-edit.js';
import {completionBlockers,isDue,overdueLevels,overdueLabel} from './governance.js';
import {notify} from './notify.js';
import {today,dayLabel,weekKeyOf,weekDays,addDays,parse,dstr,dayCapOf,effTimeline,dayStartMs,canWithdraw} from './calendar.js';
import {setWeek,setDay,viewDay,setTodayMounted,todayMounted} from './period.js';   /* setDay：日条上点别的日子（2026-12-01 补——原先漏了它，一点就 ReferenceError） */
import {buildWeekVTree} from './week-vtree.js';
import {flyWeekBubbles} from './transition.js';
import {frameToday} from './camera.js';
import {getIslands,getWorldIsland,treeColorOf,resolveActive,focusWorldEnv} from './world.js';
import {allTreeRoots,nodeInWorld,getTrees} from './world-api.js';
import {getPref,setPref} from './persistence.js';
import {islandRadiusOf} from './slots.js';

import {rebuild,treeGroup} from './tree.js';
import {store} from './store.js';
import {STAGE} from './demo/stage.js';
import {setEnvFocus} from './demo/env.js';
import {addIslandTicker} from './demo/floatingIsland.js';   /* 落叶堆的飘叶要每帧更新（2026-12-01） */
import {planLeafPile,airLeafPose} from './demo/leaf-pile-model.js';   /* 落叶堆的布局（纯计算，有单测） */
import {planFruits} from './demo/fruit-layout.js';                    /* 落果的摆位（纯计算，有单测） */
import * as q from './queries.js';


/* ================= 今日视角 v2 =================
   左：3D 周计划树舞台（落果=本周超时 / 落叶堆=本周前欠账 → 点击选补点）
   右：模块拼接式事项清单（环 / 排序 / 草稿分解 / 总进度环）＋ 执行区（05.6） */

var _cssDone=false;
var _doneOpen=false;    /* 已完成组展开态（默认折叠） */
var _histRO=false;      /* 历史日视角只读（R28/R33） */
var _tpUserRatio=null;  /* 竖屏抽屉：用户拖手柄定下的高度（占屏高的比例）；null = 没拖过，用样式表的定高 */
var _tpDrag=null;       /* 手柄拖动中：{id:指针,offY:按下点离抽屉上沿的距离} */

/* ===== 执行区（05.6 v10）：入档"正在执行"状态（data.exec，多设备同步） ===== */
/* 每一项 {nodeId, startedAt, pausedMs, pauseStart, touchedAt, decomposed, editing, page}
   计时（2026-12-01）：走了多久 = now − startedAt − pausedMs；pauseStart 有值就是暂停中。
   touchedAt = 最近一次开始 / 暂停 / 继续 的时刻，「隔天清」按它判 */
var _exec=[];
var _execTimer=null;
var _zoneCollapsed=false;
var _execRestored=false;   /* 只恢复一次（避免每次 enterToday 都覆盖） */

/* ── 持久化 v10（05.6）：执行区状态入档 data.exec——随文档写 localStorage +
   推服务器 data.json（多设备同步），不再走 pref 本地暂存 ── */
function execSave(){
  try{
    data.exec={items:_exec.map(function(e){return{
      nodeId:e.nodeId,startedAt:e.startedAt,decomposed:e.decomposed,page:e.page||0,
      pausedMs:e.pausedMs||0,pauseStart:e.pauseStart||0,touchedAt:e.touchedAt||e.startedAt
      /* editing 不持久化——重载后输入框关闭 */}}),
      collapsed:_zoneCollapsed};
    setExec(data.exec);   /* 经变更服务广播（07.3）→ main 存档 + 云同步（防抖推送） */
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
        pausedMs:e.pausedMs||0,pauseStart:e.pauseStart||0,touchedAt:e.touchedAt||e.startedAt||Date.now(),
        decomposed:!!e.decomposed,editing:false,page:e.page||0};
    });
  }catch(e){}
}
function execFind(nodeId){return _exec.find(function(e){return e.nodeId===nodeId})}
/* 走了多少毫秒：扣掉暂停的那几段 */
function execElapsed(e,now){return Math.max(0,(e.pauseStart||now)-e.startedAt-(e.pausedMs||0))}
/* 暂停 / 继续：原先计时是挂钟时间，点了一下就一直走，离开、睡觉都在算（2026-12-01） */
function execTogglePause(nodeId){
  var e=execFind(nodeId);if(!e)return;
  var now=Date.now();
  if(e.pauseStart){e.pausedMs=(e.pausedMs||0)+now-e.pauseStart;e.pauseStart=0}
  else e.pauseStart=now;
  e.touchedAt=now;
  execSave();execRender();
}
function execIsStale(e,now){return (e.touchedAt||e.startedAt)<dayStartMs(now)}
/* 隔天清（2026-12-01）：上一次开始 / 暂停 / 继续在今天分界（凌晨 5 点）之前的，不再算「正在执行」。
   原先状态跨天照留、挂钟一路计下去——昨晚忘了关，今早就显示「执行中 15 小时」 */
function execDropStale(){
  var now=Date.now(),before=_exec.length;
  _exec=_exec.filter(function(e){return !execIsStale(e,now)});
  if(_exec.length===before)return false;
  execSave();
  notify.toast('已清掉之前留下的 '+(before-_exec.length)+' 条执行记录（计时隔天不续算）');
  return true;
}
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
  var now=Date.now();
  _exec.push({nodeId:nodeId,startedAt:now,pausedMs:0,pauseStart:0,touchedAt:now,decomposed:false,editing:false,page:0});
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
/* 竖屏执行区限高：按「整张卡的行」取整，避免最后一张卡被截在半腰（用户：卡片会被切割，切割位置不是屏幕边缘）。
   横屏清掉内联高度，回到 CSS 的浮层规则。 */
function fitExecZoneHeight(zone){
  zone=zone||document.getElementById('execZone');
  if(!zone)return;
  if(!isPortrait()){zone.style.maxHeight='';return}
  var pairs=zone.querySelectorAll('.ez-pair');
  if(!pairs.length){zone.style.maxHeight='';return}
  var ph=Math.max(1,Math.round(pairs[0].getBoundingClientRect().height));
  var gap=10;
  var title=zone.querySelector('.ez-title');
  var th=0;
  if(title){th=Math.round(title.getBoundingClientRect().height+
    (parseFloat(getComputedStyle(title).marginBottom)||0))}
  /* 竖屏抽屉定高（2026-12-04，用户：加执行卡/加任务卡都不要改变抽屉尺寸）：执行区最多占
     「抽屉去掉标题栏」的一半，清单至少留另一半、在列表里滚；再叠一层屏幕上限 min(30vh,420px) */
  var tp=zone.closest('.tp'),hd=tp?tp.querySelector('.tp-head'):null;
  var avail=tp?tp.clientHeight-(hd?hd.offsetHeight:0):innerHeight*0.44;
  var cap=Math.min(innerHeight*0.30,420,avail*0.5);
  /* 标题行和卡片行之间也有一个行距（flex-wrap 的 row-gap）：整行高＝标题 + N×(卡高+行距)。
     原先漏算标题下面那个行距，满 3 行时差 10px、最后一行卡底被裁掉一截（2026-12-04） */
  var rows=Math.max(1,Math.floor((cap-th)/(ph+gap)));
  zone.style.maxHeight=Math.ceil(th+rows*(ph+gap))+'px';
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
    zone.innerHTML='<div class="ez-pill">⚡ 点击清单里的任务开始执行</div>';   /* 空态药丸（05.6 v5） */
    zone.style.maxHeight='';
    dockExec();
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
    /* 头槽 / 中槽（05.6 v10 的槽位，2026-12-01 按它摆）：没分解时计时器占中槽、任务名占满头槽（最多两行）；
       已分解时计时器缩成小字放在名字前，中槽让给分段进度条。
       原先计时器一直挤在名字前面，名字只剩 81px 宽、还不换行——「P4-W2 提炼 …」。
       计时器可以点：暂停 / 继续（2026-12-01）。原先是挂钟时间，开了就一直走 */
    var paused=!!e.pauseStart,decomposed=sn>0;
    var tmHtml='<span class="ez-time num'+(paused?' paused':'')+(decomposed?' small':'')+'" data-exec-t="'+e.nodeId+'" title="'+(paused?'已暂停 · 点击继续计时':'点击暂停计时')+'">'+execFmt(execElapsed(e,Date.now()))+'</span>';
    h+='<div class="ez-main-top">';
    if(decomposed)h+=tmHtml;
    h+='<span class="ez-name" title="'+escHtml(n.title)+'">'+escHtml(n.title)+'</span>';
    h+='<span class="ez-close" data-exec-x="'+e.nodeId+'" title="停止执行">×</span>';
    h+='</div>';
    if(decomposed){
      h+='<div class="ez-prog-line"><span class="ez-bar">';
      for(var k=0;k<sn;k++)h+='<i class="ez-seg'+(k<doneS?' on':'')+'"></i>';
      h+='</span><span class="ez-prog">'+doneS+'/'+sn+'</span></div>';
    }else h+='<div class="ez-mid">'+tmHtml+'</div>';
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

  /* ── 右键执行中的倒计时任务块（2026-12-07，用户：正在执行的倒计时任务块也要能右键）：
     新建笔记（与清单卡同一个入口）＋ 改名。临时任务不挂笔记，但仍可改名。 ── */
  zone.querySelectorAll('.ez-main').forEach(function(main){
    main.addEventListener('contextmenu',function(ev){
      ev.preventDefault();ev.stopPropagation();
      var pair=main.closest('.ez-pair');
      var n=pair?nodeAnyById(+pair.dataset.grp):null;
      if(!n)return;
      var items=[];
      if(n.lvl!=='temp'){
        items.push({label:'📝 新建笔记',hint:'固定路径 notes/<任务id>.md',fn:function(){createNoteFlow(n)}});
        items.push({label:'📖 查看笔记',hint:'正文 · 路径 · 复制',fn:function(){openNoteViewer(n)}});
      }
      items.push({label:'✎ 改名',hint:'',fn:function(){
        var v=prompt('改名：',n.title);
        if(v&&v.trim()){
          tryWrite(function(){if(n.lvl==='temp')updateTemp(n.id,{title:v.trim()});else renameNode(n,v.trim())});
          enterToday();
        }
      }});
      govMenuAt(ev.clientX,ev.clientY,items,n.title);
    });
  });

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
        requestDone(n,btn.closest('.ez-main'));     /* 前置没满足的先确认（R109/R110 提示不拦截） */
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
  /* ── 绑定：点计时器 = 暂停 / 继续（2026-12-01）── */
  zone.querySelectorAll('[data-exec-t]').forEach(function(tm){
    tm.onclick=function(ev){ev.stopPropagation();execTogglePause(+tm.dataset.execT)};
  });
  /* ── 绑定：子项完成/取消（全勾 → 父自动完成 → 粒子先于移出 T9g）── */
  zone.querySelectorAll('[data-st]').forEach(function(t){
    t.onclick=function(ev){ev.stopPropagation();
      var p=t.dataset.st.split('-');
      var n=nodeAnyById(+p[0]);
      if(n&&n.checklist&&n.checklist[+p[1]]){
        if(!tryWrite(function(){toggleChecklistItem(n,+p[1])}))return;
        var allDone=n.checklist.every(function(x){return x.done});
        if(allDone&&n.progress<1)requestDone(n,t.closest('.ez-pair').querySelector('.ez-main'));
        enterToday();
      }
    };
  });
  /* ── 绑定：子项删除（hover ×，T9h）── */
  zone.querySelectorAll('[data-sd]').forEach(function(d){
    d.onclick=function(ev){ev.stopPropagation();
      var p=d.dataset.sd.split('-');
      var n=nodeAnyById(+p[0]);
      if(n)tryWrite(function(){removeChecklistItem(n,+p[1])});
      enterToday();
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
            tryWrite(function(){addChecklistItem(n,v)});   /* 《6》§B：{t,done}；editing 保持 → 落名转成品卡并追加空块 */
            enterToday();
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
  dockExec();
  fitExecZoneHeight(zone);
}
/* ---------- 竖屏（2026-12-01）：抽屉的高度、执行区的去处 ----------
   竖屏下面板是底部抽屉（today.css），高度随清单长短变——日条、toast 和 3D 取景都要跟着它走：
   ResizeObserver 量抽屉的实际高度，写成 :root 上的 --tp-h（CSS 用）和 state.tpSheetH（loop.js 的取景用）。
   横屏下面板是定高的右栏，不用量 */
var _tpRO=null;
function isPortrait(){return !!window.matchMedia&&matchMedia('(orientation: portrait)').matches}
/* 量一次抽屉的实际高度，写进 --tp-h 和 state.tpSheetH（tpWatch / 手柄拖动共用）。
   横屏时另写 state.tpSideW：面板在右边（today.css 的 .tp），从它的左沿到屏幕右沿这一竖条是面板——loop.js 的取景让开它（2026-12-06） */
function tpPushH(tp){
  if(!tp)return;
  var rect=tp.getBoundingClientRect();
  var h=Math.round(rect.height);
  document.documentElement.style.setProperty('--tp-h',h+'px');
  state.tpSheetH=h;
  var side=isPortrait()||rect.left<innerWidth*.3?0:Math.round(innerWidth-rect.left),hadSide=!!state.tpSideW;
  state.tpSideW=side;
  /* 横屏下第一次量到右边的面板（进今日页时面板的 DOM 在取景之后才画出来）：岛要落在面板左边那一段的正中、镜头要退远一点，
     按新布局把取景重来一次。之后清单重渲染、拖窗口都不再触发（面板在右边时 side 一直大于 0） */
  if(!hadSide&&side&&state.view==='today')frameToday(STAGE.treeH);
}
function tpWatch(el){
  var tp=el&&el.querySelector('.tp');
  if(!tp)return;
  tpPushH(tp);
  if(!isPortrait()||typeof ResizeObserver==='undefined')return;
  if(_tpRO)_tpRO.disconnect();
  /* 每次重渲染都换一个新的：回调闭包里抓着的是这一次的 tp，复用旧的会一直去量已经换掉的那块（高度 0） */
  _tpRO=new ResizeObserver(function(){tpPushH(tp)});
  _tpRO.observe(tp);
}
/* ---------- 竖屏抽屉的手柄（2026-12-04，用户：任务区最上方放一根可拖动的横杠，拖它改任务区占屏的范围）----------
   抽屉默认定高 48vh（today.css）。拖手柄时把高度写成 .tp 的内联 height（盖过样式表的 clamp），
   松手后按「占屏高的比例」记进偏好（persistence 的 prefs），下次进今日页、转屏、改窗口都按比例还原；
   双击手柄恢复默认。范围：最小放手柄 + 标题栏 + 几行清单；最大给日条和顶栏留出位置（抽屉上沿不低于 64px）。
   日条、toast（--tp-h）和取景（state.tpSheetH）跟着抽屉的实际高度走：拖动中每一步同步量一次（tpPushH），
   不等 ResizeObserver——它的回调要等到下一帧才来，拖得快时日条会慢半拍；tpWatch 的 ResizeObserver 仍留着兜底。
   拖动的 move / up 挂在 window 上而不是靠指针捕获：重渲染会换掉手柄元素，捕获会跟着丢，拖到一半就断 */
var TP_RATIO_KEY='tpSheetRatio';
function tpSheetRange(){
  var lo=Math.max(200,Math.round(innerHeight*.16));
  var hi=Math.max(lo,innerHeight-198);        /* 12 底边距 + 日条 96（含上沿小字）+ 间距 26 + 顶栏 64：再高日条就钻到顶栏下面 */
  return [lo,hi];
}
function applyTpSheetH(tp){
  tp=tp||document.querySelector('#viewToday .tp');
  if(!tp)return;
  if(!isPortrait()){tp.style.height='';tpPushH(tp);return}   /* 横屏是定高的右栏（top/bottom 撑开），不留内联高度 */
  var r=_tpUserRatio!=null?_tpUserRatio:getPref(TP_RATIO_KEY);
  if(typeof r!=='number'||!isFinite(r)||r<=0){tp.style.height='';tpPushH(tp);return}
  r=Math.min(.95,Math.max(.1,r));
  var rg=tpSheetRange();
  tp.style.height=Math.round(Math.min(rg[1],Math.max(rg[0],r*innerHeight)))+'px';
  tpPushH(tp);
}
function tpGripDown(e){
  if(e.button!==undefined&&e.button!==0)return;
  var tp=e.currentTarget.closest('.tp'),r=tp?tp.getBoundingClientRect():null;
  if(!r)return;
  _tpDrag={id:e.pointerId,offY:e.clientY-r.top};
  e.currentTarget.classList.add('on');
  e.preventDefault();e.stopPropagation();
  addEventListener('pointermove',tpGripMove);
  addEventListener('pointerup',tpGripUp);
  addEventListener('pointercancel',tpGripUp);
}
function tpGripMove(e){
  if(!_tpDrag||e.pointerId!==_tpDrag.id)return;
  var tp=document.querySelector('#viewToday .tp');
  if(!tp||!isPortrait()){tpGripUp();return}
  var rg=tpSheetRange();
  var h=Math.min(rg[1],Math.max(rg[0],(innerHeight-12)-e.clientY+_tpDrag.offY));   /* 抽屉底边固定在 innerHeight-12 */
  tp.style.height=Math.round(h)+'px';
  tpPushH(tp);                            /* 日条 / 取景即时跟上，不等下一帧 */
  _tpUserRatio=Math.min(.95,Math.max(.1,h/innerHeight));
  fitExecZoneHeight(document.getElementById('execZone'));
  e.preventDefault();
}
function tpGripUp(e){
  if(_tpDrag&&e&&e.pointerId!==_tpDrag.id)return;
  _tpDrag=null;
  removeEventListener('pointermove',tpGripMove);
  removeEventListener('pointerup',tpGripUp);
  removeEventListener('pointercancel',tpGripUp);
  var g=document.getElementById('tpGrip');
  if(g)g.classList.remove('on');
  if(_tpUserRatio!=null)setPref(TP_RATIO_KEY,_tpUserRatio);
}
function tpGripDbl(){
  _tpUserRatio=null;setPref(TP_RATIO_KEY,null);
  applyTpSheetH();
  fitExecZoneHeight(document.getElementById('execZone'));
}
/* 竖屏把执行区并进抽屉（排在清单上面）：原先钉在左上角，压在世界岛的树枝和崖壁上，
   深色玻璃卡在深色石头上看不见。每次重渲染 #execZone 都重新建在 #viewToday 下，所以每次 execRender 归一次位；
   回到横屏再挪回去 */
function dockExec(){
  var zone=document.getElementById('execZone');
  if(!zone||!zone.parentElement)return;
  var host=zone.parentElement;
  if(isPortrait()){
    var tp=host.classList.contains('tp')?host:host.querySelector('.tp');
    if(tp&&zone.parentElement!==tp)tp.insertBefore(zone,tp.querySelector('.tp-body'));
  }else if(host.classList.contains('tp')){
    host.parentElement.appendChild(zone);       /* 横屏：回到 #viewToday 的末尾（.tp-days 后面） */
  }
}
/* 窗口尺寸 / 方向变了（2026-12-01）：执行区按新方向归位，抽屉重量一次——不刷新页面也会切过来。
   resize 去抖一下（事件来的时候方向可能还没切完）；方向媒体查询的 change 也接上，两个里哪个先到都行 */
var _rszT=null;
function onOrientChange(){
  clearTimeout(_rszT);
  _rszT=setTimeout(function(){
    var el=document.getElementById('viewToday');
    if(!el||!el.querySelector('.tp'))return;
    tpGripUp();applyTpSheetH(el.querySelector('.tp'));              /* 比例不变，按新的屏高重算 */
    tpWatch(el);dockExec();fitExecZoneHeight(document.getElementById('execZone'));
  },120);
}
addEventListener('resize',onOrientChange,{passive:true});
try{
  var _mq=matchMedia('(orientation: portrait)');
  if(_mq.addEventListener)_mq.addEventListener('change',onOrientChange);else _mq.addListener(onOrientChange);
}catch(e){}
function execTick(){
  if(_execTimer)return;
  _execTimer=setInterval(function(){
    if(!_exec.length)return;
    if(execDropStale()){execRender();return}     /* 页面开着跨过了凌晨 5 点：隔天清 */
    var now=Date.now();
    _exec.forEach(function(e){
      var el=document.querySelector('[data-exec-t="'+e.nodeId+'"]');
      if(el){
        el.textContent=execFmt(execElapsed(e,now));
        if(!e.pauseStart){el.classList.remove('pulse');void el.offsetWidth;el.classList.add('pulse')}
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
    ov.classList.remove('open');
    requestDone(mkpNode,null);   /* 没有前置拦着就直接完成；有就弹确认（R109/R110 提示不拦截） */
  };
  var ab=document.getElementById('mkAbandon');
  if(ab)ab.onclick=function(){
    if(_histRO)return;
    var node=mkpNode,isTemp=node.lvl==='temp';
    ov.classList.remove('open');
    /* 页面自己的确认框（2026-12-01）：原先是浏览器原生的 confirm，放弃原因再跟一个原生 prompt */
    if(isTemp)askConfirm({title:'删除这个临时任务？',body:'「'+node.title+'」会从日程池里删掉。',ok:'删除',
      onOk:function(){removeTemp(node.id);execRemove(node.id);enterToday()}});
    else askConfirm({title:'放弃「'+node.title+'」？',ok:'放弃',
      body:'将从今日清单、落果/落叶堆和逾期统计中移除；任务保留在树中，可随时恢复。',
      input:'放弃原因（选填，将留痕）',
      onOk:function(reason){
        if(!tryWrite(function(){updateTask(node,{abandoned:true})}))return;
        /* 放弃原因留痕（R73：放弃是预设合法出口，不是失败）——选填 */
        if(reason)tryWrite(function(){setCloseNote(node,reason)});
        execRemove(node.id);
        enterToday();
      }});
  };
  var all=document.getElementById('mkAllToday');
  if(all)all.onclick=function(){
    if(_histRO)return;
    var t1=today();
    var items=debtItems(t1,weekKeyOf(parse(t1.d)));
    ov.classList.remove('open');
    if(!items.length)return;
    askConfirm({title:'全部补到今天？',ok:'全部补到今天',
      body:'把当前的 '+items.length+' 项逾期 / 欠账任务都补到今天（'+t1.d+'）。',
      onOk:function(){bulkMakeup(items,t1.d);enterToday()}});
  };
  ov.classList.add('open');
}
function writeMakeup(iso){
  if(!mkpNode)return;
  tryWrite(function(){
    if(mkpNode.lvl==='temp')updateTemp(mkpNode.id,{makeup:iso});
    else updateTask(mkpNode,{makeup:iso});
  });
}
/* 落果点击 → 补点选择器（interact 'fallen' 路由，T5） */
export function openFallenMkp(node){openMkp(node)}

/* ---------- 落叶堆点击 → 历史欠账清单（interact 'pile' 路由） ---------- */
var _backlog=null;
function backlogAnchor(n){
  var tl=effTimeline(n);
  if(tl.day)return tl.day.slice(5);
  if(tl.week)return '周'+weekDays(tl.week)[0].slice(5);
  return tl.month?'月'+(+tl.month.slice(5)):'—';      /* 月超时：只配了月（模块 14 / R128） */
}
export function openBacklogPanel(){
  closeBacklogPanel();
  var t0=today();
  var vw=weekKeyOf(parse(t0.d));               /* 落叶堆按真实今天常驻 */
  var ls=q.leafPile(allTreeRoots(),data.temps,weekDays(vw)[0],t0.d);
  /* 每行标出超时层级（R128）。探针与任务块同一套清算，不再单列"探索投入·待落定"（2026-12-01 拍板）。 */
  var el=document.createElement('div');el.id='backlogPanel';
  el.innerHTML='<div class="bl-head">落叶堆 \u00b7 本周前的欠账 '+ls.length+' 项 \u00b7 点击选补点</div>'+
    (ls.length?ls.map(function(l){
      var lv=overdueLevels(l,t0);
      return '<div class="bl-it" data-nid="'+l.id+'"><span class="num">'+escHtml(backlogAnchor(l))+'</span>'+
        '<span class="n">'+escHtml(l.title)+'</span><span class="od-tag od-'+(lv[lv.length-1]||'x')+'">'+
        escHtml(overdueLabel(lv))+'</span><span class="h num">'+Math.round(l.hours||0)+'h</span></div>';
    }).join(''):'<div class="bl-empty">没有历史欠账 🍃</div>');
  document.body.appendChild(el);_backlog=el;
  /* 摆位（2026-12-01）：原先钉死在左上角 (24, 84)——执行区也在那儿，有任务在执行时整块盖住执行中的卡片。
     改成排在执行区下面（执行区只有空态药丸时就在它下面一点），底下给日条留出位置 */
  var zone=document.getElementById('execZone'),zr=zone?zone.getBoundingClientRect():null;
  if(isPortrait()&&zr){
    /* 竖屏：执行区在抽屉里，欠账面板从它往上开（往下开会伸出屏幕底） */
    el.style.left='16px';el.style.bottom=Math.round(innerHeight-zr.top+12)+'px';
    el.style.maxHeight=Math.max(160,zr.top-100)+'px';
  }else{
    var top=zr?Math.round(Math.min(Math.max(84,zr.bottom+12),innerHeight-300)):84;
    el.style.left='16px';el.style.top=top+'px';
    el.style.maxHeight=Math.max(160,Math.min(innerHeight*0.6,innerHeight-top-140))+'px';
  }
  el.querySelectorAll('.bl-it').forEach(function(it){
    it.onclick=function(){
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
/* 今日页挂载期间 data.root 被换成周虚拟树；这里记住"原来激活的是哪棵树"——只记树 id，
   不记对象引用。停留期间只要有一次远端同步/备份导入，world.importDoc 就会把 trees 换成
   一批新对象：按引用装回去的话，离开今日页后 data.root 指向的是一棵不在 trees 里的
   孤儿树，规划页上的编辑存不下来也同步不出去，撤销也失效。 */
var _savedRootId=null,_fruitGroup=null,_pileGroup=null;
var _fruitGeo=null,_fruitStemGeo=null,_fruitLeafGeo=null,_fruitGlowTex=null,_fruitRingGeos=[];   /* 光环一片一个几何（贴着地表），_fruitRingGeos 收着销毁 */
var _lastListDay=null;   /* 交互优化：同日重渲染保持清单滚动位置 */
var _scrollTopNext=false;   /* 下一次渲染完滚回顶部（新建的临时任务排在最上面，原先保持滚动位置，新卡在可视区外看不见） */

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
  /* 屏幕上的地面高度（2026-12-06）：按小岛建好的网格插值——心形田里是田面（比地形高 1 个多单位），田外是地形网格。
     落在地上的东西都按它放。原先只问按公式算的地形高度 stageGround：落果沉在田面底下，脚下的光环整个藏在田里 */
  var y=null;
  if(_stageBody){
    var s=_stageBody.scale,h=(_stageBody.meshHeightAt||_stageBody.heightAt)((x-STAGE.x)/s,(z-STAGE.z)/s);
    if(h!=null)y=(_stageBody.position.y+h)*s;
  }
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

/* ---------- 落果 3D（05.3：心形土壤上的秋果，点击开补点） ----------
   摆位在 demo/fruit-layout.js（槽位表，2026-12-06）：让开周树贴地的树根、果与果不互相插进去、让开落叶堆 / 源头潭 / 花。
   原先离树轴 10–26 的一圈里按 id 撒开：周树的树根在树高 160 时伸到 19、320 时到 49，果子贴在根上、大树时整颗埋进去。
   这里只管建网格：果的大小、果柄和小叶的朝向、材质都还是按任务 id 做种子（2026-12-01：原先是 Math.random，
   清单每重渲染一次整组果子重新随机一遍，勾一个子项果子都挪一下，看着像在抖） */
function fruitSeed(id){return(((id%2147483647)*48271+11)|0)>>>0}
/* 落果要让开的圆地（世界坐标）：落叶堆（最大时半径 33，再留一点）、石圈缺口里的源头潭、石圈里和石圈边的花 */
function fruitAvoid(){
  var R=STAGE.R0||300,s=_stageBody?_stageBody.scale:1,m=_stageBody,out=[{x:STAGE.x-PILE_X*R,z:STAGE.z+PILE_Z*R,r:45}];
  if(!m)return out;
  if(m.pool)out.push({x:STAGE.x+m.pool.x*s,z:STAGE.z+m.pool.z*s,r:m.pool.r*s});
  (m.flowers||[]).forEach(function(f){out.push({x:STAGE.x+f.x*s,z:STAGE.z+f.z*s,r:6})});
  return out;
}
/* 落果脚下的光环：顶点按当地地表高度铺（田面有起伏、草坪有坡）。
   原先是平的一张圆片，钉在地形上方 0.18——心形田的田面比地形高 1 个多单位，落在田里的果光环整个在田面底下，看不见 */
function groundRingGeo(cx,cz,y0,rIn,rOut){
  var SEG=32,rows=[rIn,(rIn+rOut)*.5,rOut],pos=[],idx=[],k,j,a,x,z;
  for(k=0;k<rows.length;k++)for(j=0;j<=SEG;j++){
    a=j/SEG*Math.PI*2;x=cx+Math.cos(a)*rows[k];z=cz+Math.sin(a)*rows[k];
    pos.push(x-cx,stageY(x,z)+.25-y0,z-cz);
  }
  for(k=0;k<rows.length-1;k++)for(j=0;j<SEG;j++){
    var p=k*(SEG+1)+j,q=p+1,u=p+SEG+1,v=u+1;idx.push(p,q,u,q,v,u);
  }
  var geo=new THREE.BufferGeometry();
  geo.setAttribute('position',new THREE.Float32BufferAttribute(pos,3));
  geo.setIndex(idx);geo.computeVertexNormals();
  return geo;
}
function buildFallenFruits(list){
  removeFallenFruits();
  if(!list||!list.length)return;
  var g=new THREE.Group();
  var n=Math.min(list.length,40),shown=list.slice(0,n);
  var tx=STAGE.treeX!=null?STAGE.treeX:STAGE.x;
  var tz=STAGE.treeZ!=null?STAGE.treeZ:STAGE.z;
  _fruitGeo=new THREE.SphereGeometry(1,12,9);
  _fruitStemGeo=new THREE.CylinderGeometry(1,1,1,5);
  _fruitLeafGeo=makeLeafGeometry();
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
  var plan=planFruits(shown,{axis:{x:tx,z:tz},rootR:STAGE.rootR||0,
    innerR:_stageBody&&_stageBody.lawnRadius||STAGE.R0*.6,avoid:fruitAvoid(),seedOf:fruitSeed});
  for(var i=0;i<n;i++){
    var f=plan[i],fid=shown[i].id,r=f.r;
    var rnd=mulberry32((fruitSeed(fid)^0x9E3779B9)>>>0);   /* 果柄、小叶的朝向：另一条种子，不和摆位抢数 */
    var fg=new THREE.Group();
    fg.position.set(f.x,stageY(f.x,f.z),f.z);
    var fruit=new THREE.Mesh(_fruitGeo,mats[((fid%5)+5)%5]);
    fruit.scale.set(r,r*.92,r);
    fruit.position.y=r*.88;
    fruit.castShadow=true;fruit.receiveShadow=true;
    fruit.userData.pick={kind:'fallen',node:shown[i]};   /* 真实任务节点：补点写真数据（R17） */
    pickMeshes.push(fruit);fg.add(fruit);
    var stem=new THREE.Mesh(_fruitStemGeo,stemMat);
    stem.scale.set(r*.06,r*.45,r*.06);
    stem.position.y=r*1.72+r*.22;
    stem.rotation.z=(rnd()-.5)*.35;
    stem.castShadow=true;fg.add(stem);
    var leaf=new THREE.Mesh(_fruitLeafGeo,leafMats[((fid%3)+3)%3]);
    leaf.scale.setScalar(r*.30);
    leaf.position.set(r*.18,r*2.02,0);
    leaf.rotation.set(-Math.PI/2+(rnd()-.5)*.35,rnd()*Math.PI*2,0);
    leaf.castShadow=true;fg.add(leaf);
    var ring=new THREE.Mesh(groundRingGeo(f.x,f.z,fg.position.y,r*1.55*.9,r*1.55*1.25),ringMat);
    _fruitRingGeos.push(ring.geometry);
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
  _fruitRingGeos.forEach(function(geo){geo.dispose()});_fruitRingGeos=[];
  if(_fruitGlowTex){_fruitGlowTex.dispose();_fruitGlowTex=null}
}
/* 枫叶轮廓（落果上那一片小叶用；落叶堆 2026-12-01 起改用下面自己的两头尖叶形）：五裂 + 叶柄；顶点沿叶面轻微弯曲，避免纯平面纸片感 */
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
/* ---------- 落叶堆 3D（05.3：石环内左前侧草坪，点击回看欠账；2026-12-01 重做） ----------
   原先：一个光滑的深棕穹顶，上头撒一把带尖角的枫叶星（大小一样、朝向乱转），四周均匀撒一圈，再有几片一动不动悬在半空——
   远看像撒了糖针的巧克力蛋糕。现在按「一堆叶子是怎么堆起来的」做：
   · 轮廓：三个鼓包摞成一堆，外沿随方位角带一点起伏，不是正圆的穹顶
   · 铺法：叶子像瓦片，顺着堆面躺、叶尖朝坡下，叶柄那头微微翘起搭在上一层上；只在小范围里歪
   · 颜色：按埋的深浅分——底下和窝里是深褐 / 赭红，中段橙，顶上金黄；每片再带一点差别。整组往画里的暖褐靠，不用糖果色
   · 散尾：下风一侧的草地上叶子由密到稀拖出去一小段
   · 落地：堆底顺着草面压一圈淡影；几片叶子从堆的上空往下飘，落进堆里缩没，循环（island-life 的飘叶一个路数；
     2026-12-06 起落点在堆里、起点就在落点旁边——原先从周树的树冠里起落，一路穿过枝干）
   叶片是两头尖的简单形状，中脉折一道。随机数按欠账清单做种子（同一批欠账每次堆出来一个样） */
var _pileLeafGeo=null,_pileLeafGeo2=null,_pileMoundGeo=null,_pileShadowGeo=null,_pileShadowTex=null,_pileAir=null,_pileUnstep=null;
/* 落叶堆的堆心（岛心的 −x、+z 方向，比例乘岛半径）：石圈内、离心形田远一点的下风处。
   2026-12-06 从 0.54 挪到 0.40：堆最大时从堆心伸出去 45（鼓包 1.22 倍的底半径 33，加半片叶子）。原先堆心在 157、
   外沿到了 202，早过了石圈内壁的约束 0.585R（167）——靠石圈那一侧的叶子全被压在约束圆上，成了一面贴墙的平面。
   现在 118 + 45 = 163，离墙还有 4。落果也让开这一块地（fruitAvoid） */
var PILE_X=.40,PILE_Z=.10;

/* 一片叶子：长 1，沿 +z（叶柄在原点、叶尖在 z=1），宽 slim ? 0.34 : 0.56，两边顺着中脉往上折 16°——
   平躺时边沿微翘；平涂着色时两个半边一亮一暗，才有体积 */
function makePileLeafGeometry(slim){
  var w=slim?0.17:0.28,lift=Math.tan(0.28);
  var edge=[[0.45,0.10],[1,0.34],[0.90,0.62],[0.52,0.85]];      /* 半边叶缘：[宽度的比例, 长度的比例] */
  var pos=[],idx=[];
  for(var side=-1;side<=1;side+=2){
    var b=pos.length/3;
    pos.push(0,0,0, 0,0,1);                                     /* 中脉：柄、尖 */
    for(var j=0;j<edge.length;j++)pos.push(side*edge[j][0]*w,lift*edge[j][0]*w,edge[j][1]);
    for(var k=0;k<edge.length-1;k++)idx.push(b,b+2+k,b+3+k);
    idx.push(b,b+2+edge.length-1,b+1);
  }
  var geo=new THREE.BufferGeometry();
  geo.setAttribute('position',new THREE.Float32BufferAttribute(pos,3));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  return geo;
}

/* 堆的上空最低的枝干离地多高（世界单位；2026-12-06）：周树的树冠盖到堆的上空时，飘叶从枝干底下开始落，不从枝干里穿出来。
   只看小岛上的那棵周树的木质网格；没有枝干盖着（小树的冠不到堆）返回 null——飘叶照旧从树冠的高度落 */
function pileCanopyY(cx,cz,r){
  var isl=getWorldIsland(),mini=isl&&isl._body&&isl._body.mini;
  if(!mini||STAGE.treeX==null)return null;
  var gy=(mini.position.y+mini.heightAt((cx-STAGE.x)/mini.scale,(cz-STAGE.z)/mini.scale))*mini.scale;
  var best=Infinity,v=new THREE.Vector3();
  treeGroup.children.forEach(function(grp){
    var inner=grp.children[0];
    if(!inner||!inner.isGroup||Math.hypot(inner.position.x-STAGE.treeX,inner.position.z-STAGE.treeZ)>1)return;
    inner.updateWorldMatrix(true,true);
    inner.children.forEach(function(m){
      if(!m.isMesh||m.isInstancedMesh||!m.geometry||!m.geometry.attributes||!m.geometry.attributes.position)return;
      var p=m.geometry.attributes.position;
      for(var i=0;i<p.count;i++){
        v.fromBufferAttribute(p,i).applyMatrix4(m.matrixWorld);
        if(v.y>gy+45&&v.y<best&&Math.hypot(v.x-cx,v.z-cz)<r)best=v.y;   /* +45：堆顶（最高 19）以上才算枝干；比这还低的枝干脆不管 */
      }
    });
  });
  return best<Infinity?best-14:null;                 /* −14：叶子长 7–9，从枝干底下一点起落，不从枝干里出来 */
}
function buildLeafPile(list){
  removeLeafPile();
  if(!list||!list.length)return;
  var g=new THREE.Group();
  var s=_stageBody?_stageBody.scale:1;
  var maxR=(STAGE.R0||300)*.585;                /* 石圈内壁在 0.6R：兜底，叶子不钻进石头（堆心离墙够远，平时用不上） */
  var seed=20261201;list.forEach(function(x){seed=(seed+(x.id%1000003))|0});
  var pc=[STAGE.x-PILE_X*(STAGE.R0||300),STAGE.z+PILE_Z*(STAGE.R0||300)];
  var plan=planLeafPile({
    count:list.length,rnd:mulberry32(seed),ground:stageY,
    clamp:function(x,z){var p=stageClamp(x,z,maxR);return[p.x,p.z]},
    centre:pc,                                      /* 石圈内左前侧：离心形田远一点（见 PILE_X） */
    heart:{x:STAGE.x,z:STAGE.z,hw:2.6*s,hh:2.4*s},                    /* 心形田：散尾不拖上去 */
    treeH:STAGE.treeH||170,airTop:pileCanopyY(pc[0],pc[1],48)
  });
  var lin=function(c){return new THREE.Color(c).convertSRGBToLinear()};
  var groundY=stageY(plan.shadow.x,plan.shadow.z);

  /* —— 芯：只为填叶子之间的缝。比叶子壳缩进去一成，不露出来 —— */
  _pileMoundGeo=new THREE.SphereGeometry(1,14,10);
  var moundMat=new THREE.MeshStandardMaterial({color:lin(0x4a2818),roughness:1,metalness:0,flatShading:true});
  plan.lobes.forEach(function(L){
    var m=new THREE.Mesh(_pileMoundGeo,moundMat);
    m.position.set(L.x,L.y,L.z);m.scale.set(L.rx,L.ry,L.rz);
    m.castShadow=true;m.receiveShadow=true;
    m.userData.pick={kind:'pile'};
    pickMeshes.push(m);g.add(m);
  });

  /* —— 落地影：顺着草面的一圈淡影（顶点贴着地面高度走，草面有起伏也不会被埋），堆才不像浮在草上 —— */
  var cv=document.createElement('canvas');cv.width=cv.height=128;
  var cx=cv.getContext('2d'),gr=cx.createRadialGradient(64,64,6,64,64,62);
  gr.addColorStop(0,'rgba(0,0,0,.5)');gr.addColorStop(.55,'rgba(0,0,0,.26)');gr.addColorStop(1,'rgba(0,0,0,0)');
  cx.fillStyle=gr;cx.fillRect(0,0,128,128);
  _pileShadowTex=new THREE.CanvasTexture(cv);
  _pileShadowGeo=new THREE.PlaneGeometry(1,1,10,10);
  _pileShadowGeo.rotateX(-Math.PI/2);
  var sp=_pileShadowGeo.attributes.position,sh0=plan.shadow;
  for(var vi=0;vi<sp.count;vi++){
    var wx=sh0.x+sp.getX(vi)*sh0.w,wz=sh0.z+sp.getZ(vi)*sh0.d;
    sp.setXYZ(vi,wx,stageY(wx,wz)+0.7,wz);
  }
  _pileShadowGeo.computeVertexNormals();
  var shadow=new THREE.Mesh(_pileShadowGeo,new THREE.MeshBasicMaterial({map:_pileShadowTex,transparent:true,depthWrite:false,opacity:.8}));
  shadow.renderOrder=1;g.add(shadow);

  /* —— 叶子：两种叶形各一个实例网格 —— */
  _pileLeafGeo=makePileLeafGeometry(false);
  _pileLeafGeo2=makePileLeafGeometry(true);
  var leafMat=new THREE.MeshStandardMaterial({color:0xffffff,roughness:.9,metalness:0,side:THREE.DoubleSide,flatShading:true,
    emissive:lin(0x1a0d05),emissiveIntensity:.05});
  var dm=new THREE.Object3D(),m4=new THREE.Matrix4(),col=new THREE.Color();
  plan.leaves.forEach(function(arr,k){
    var mesh=new THREE.InstancedMesh(k?_pileLeafGeo2:_pileLeafGeo,leafMat,Math.max(1,arr.length));
    arr.forEach(function(it,i){
      /* m 是列主序的 3×3（x = 叶子的右，y = 上，z = 叶尖） */
      m4.set(it.m[0],it.m[3],it.m[6],0, it.m[1],it.m[4],it.m[7],0, it.m[2],it.m[5],it.m[8],0, 0,0,0,1);
      dm.position.set(it.x,it.y,it.z);dm.quaternion.setFromRotationMatrix(m4);dm.scale.setScalar(it.s);dm.updateMatrix();
      mesh.setMatrixAt(i,dm.matrix);
      mesh.setColorAt(i,col.setHex(it.col).convertSRGBToLinear().multiplyScalar(it.b));
    });
    mesh.count=arr.length;
    mesh.instanceMatrix.needsUpdate=true;
    if(mesh.instanceColor)mesh.instanceColor.needsUpdate=true;
    mesh.frustumCulled=false;                 /* 实例摊得比单片叶的包围球大得多 */
    mesh.castShadow=false;mesh.receiveShadow=true;   /* 芯投影就够了：单片叶投出去是一片片孤立的黑影 */
    mesh.userData.pick={kind:'pile'};
    pickMeshes.push(mesh);g.add(mesh);
  });

  /* —— 飘叶：从周树的树冠上转着、晃着落下来，落进堆里缩没；歇一会儿再落（每帧由岛体的 loop 带着走） —— */
  var air=plan.air,AIR=air.length;
  _pileAir=new THREE.InstancedMesh(_pileLeafGeo2,leafMat,Math.max(1,AIR));
  _pileAir.frustumCulled=false;
  air.forEach(function(L,i){_pileAir.setColorAt(i,lin(L.col))});
  if(_pileAir.instanceColor)_pileAir.instanceColor.needsUpdate=true;
  _pileAir.userData.pick={kind:'pile'};
  pickMeshes.push(_pileAir);g.add(_pileAir);
  var stepAir=function(t){
    for(var i=0;i<AIR;i++){
      var P=airLeafPose(air[i],t,groundY,plan.H);
      dm.position.set(P.p[0],P.p[1],P.p[2]);dm.rotation.set(P.r[0],P.r[1],P.r[2]);dm.scale.setScalar(P.s);
      dm.updateMatrix();_pileAir.setMatrixAt(i,dm.matrix);
    }
    _pileAir.instanceMatrix.needsUpdate=true;
  };
  stepAir(0);
  _pileUnstep=addIslandTicker(stepAir);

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
  if(_pileLeafGeo2){_pileLeafGeo2.dispose();_pileLeafGeo2=null}
  if(_pileMoundGeo){_pileMoundGeo.dispose();_pileMoundGeo=null}
  if(_pileShadowGeo){_pileShadowGeo.dispose();_pileShadowGeo=null}
  if(_pileShadowTex){_pileShadowTex.dispose();_pileShadowTex=null}
  if(_pileUnstep){_pileUnstep();_pileUnstep=null}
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

/* 今日卡原地改名（2026-12-04）：状态记在模块里，页面因执行区/计时/同步重渲染时
   按草稿把输入框重开——原先输入框被重渲染拆掉，改名就丢了（用户：成功率不高）。 */
var _renameSt=null;   /* {id,draft} */
function todayRenameEditor(card,n,resume){
  var nameEl=card.querySelector('.td-name');
  if(!nameEl)return false;
  if(nameEl.querySelector('input'))return true;
  var draft=_renameSt?_renameSt.draft:n.title;
  nameEl.classList.add('editing');
  inlineEdit(nameEl,draft,function(v){
    var t=(v||'').trim();
    _renameSt=null;
    if(t&&t!==n.title){
      tryWrite(function(){
        if(n.lvl==='temp')updateTemp(n.id,{title:t});
        else renameNode(n,t);
      });
    }
    enterToday();
  },{className:'td-name-edit',caretEnd:!!resume,
    onInput:function(v){if(_renameSt)_renameSt.draft=v},
    onClose:function(){_renameSt=null}});
  return true;
}
function beginTodayRename(card,n){
  _renameSt={id:n.id,draft:n.title};
  todayRenameEditor(card,n,false);
}
function resumeTodayRename(){
  if(!_renameSt)return;
  var card=document.querySelector('#viewToday .td-task[data-nid="'+_renameSt.id+'"]');
  if(!card)return;
  var n=nodeAnyById(_renameSt.id);
  if(!n)return;
  todayRenameEditor(card,n,true);
}
/* 今日页右键「新建笔记 / 查看笔记」：与检视栏共用 notes.js 的流程与查看器。 */
export function enterToday(){
  var el=document.getElementById('viewToday');
  if(!el)return;
  viewsMark();
  injectCSS();
  if(!_execRestored){execRestore();_execRestored=true}  /* 首次进今日页恢复执行状态 */
  execDropStale();                                    /* 隔天清：之前留下的执行记录不续算（2026-12-01） */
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
  if(!todayMounted()){
    var cur=data.root;
    _savedRootId=(cur&&cur.id!=null&&!(cur._virtual||cur._virtualRoot))?cur.id:null;
    setTodayMounted(true);
  }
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
  ensureOrder(todayLs.filter(function(l){return l.order==null}).map(function(l){return [l,++maxOrder]}));
  todayLs.sort(function(a,b){return(a.order||0)-(b.order||0)});
  var undone=todayLs.filter(function(l){return l.progress<1});
  var done=todayLs.filter(function(l){return l.progress>=1});
  var totalH=todayLs.reduce(function(s,l){return s+(l.hours||0)},0);
  var doneH=todayLs.reduce(function(s,l){return s+(l.progress>=1?(l.hours||0):0)},0);
  var pct=totalH>0?Math.round(doneH/totalH*100):0;      /* 工时加权（05.5） */
  var dayCap=dayCapOf(data.caps,vd);
  var h='<div class="tp">';
  h+='<div class="tp-grip" id="tpGrip" title="拖动调整任务区高度 · 双击恢复默认"><i></i></div>';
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
  applyTpSheetH(el.querySelector('.tp'));
  var _gg=el.querySelector('.tp-grip');
  if(_gg){_gg.addEventListener('pointerdown',tpGripDown);_gg.addEventListener('dblclick',tpGripDbl)}
  var _nb=el.querySelector('.tp-body');
  if(_scrollTopNext){_scrollTopNext=false;if(_nb)_nb.scrollTop=0}
  else if(_scrollKeep&&_nb)_nb.scrollTop=_scrollKeep;
  bindGovBadges(el);
  bindToday();
  tpWatch(el);
  execRender();
  renderDayStrip(vd,vw,t0);
  resumeTodayRename();
}
export function leaveToday(){
  /* 执行区状态保留（05.6 v10）——切视图不清空，计时以 startedAt 续算。
     小岛常驻场景：离开今日只把取景与环境焦点交还世界岛。 */
  removeFallenFruits();
  var wi2=getWorldIsland();
  if(todayMounted()){
    setTodayMounted(false);
    data.root=restoreRealRoot(_savedRootId);
    _savedRootId=null;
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
      try{focusWorldEnv()}catch(e){}
    }
  }
}

/* 离开今日页：按 id 找回那棵树的**现**对象（同步/导入会换对象，id 不变）。
   找不到（树在停留期间被删除或归档）就退回当前仍然有效的 data.root，
   再不行交给 world 重新解析激活树。返回的一定是 trees 里的活树，或者 null。 */
function restoreRealRoot(id){
  var trees=getTrees();
  var t=id!=null?trees.find(function(x){return x.id===id}):null;
  if(t)return t;
  if(data.root&&trees.indexOf(data.root)>=0)return data.root;
  resolveActive();
  return data.root;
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
  var canEdit=!_histRO&&!done;
  /* 前置提示（R109/R110/R112，提示不拦截——2026-12-01 对齐规则书）：卡上写明还差几项，悬停看全，
     点环时弹确认，确认后仍可完成。原先是硬锁：卡整张压暗到 55%，一行提示又长又截断，点环只报第一条 */
  var blockers=done?[]:completionBlockers(l);
  var locked=blockers.length>0;
  var nDep=blockers.filter(function(b){return b.kind==='dep'}).length,nExt=blockers.length-nDep;
  var lockTxt=(nDep?'等 '+nDep+' 项前置':'')+(nDep&&nExt?' · ':'')+(nExt?'等外部前置':'');
  var lockHtml=locked?' <span class="lock-flag" title="'+escHtml(blockers.map(function(b){return b.message}).join('\n'))+'">🔒 '+lockTxt+'</span>':'';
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
  var plus='<span class="sub-plus" data-nid="'+l.id+'" title="添加子项">\uff0b</span>';
  /* 子项行（卡内第二行）：有子项才有。原先没有子项的卡也出一行、里面只有一个「＋」——
     而且卡片的 </div> 早关了一行，这一行掉在卡片外面（2026-12-01 修） */
  var chips=hasSubs?'<div class="sub-chips">'+
      subs.map(function(s,i){
        return '<span class="sub-chip'+(s.done?' done':'')+'" data-si="'+i+'" data-nid="'+l.id+'">'+
          '<button class="sub-ck'+(s.done?' on':'')+'" data-sub="'+l.id+'|'+i+'" title="'+(s.done?'取消':'完成')+'">\u2713</button>'+
          '<span class="sub-cn" title="'+escHtml(s.t)+'" data-edit="'+l.id+'|'+i+'">'+escHtml(s.t)+'</span>'+
          (!_histRO?'<span class="sub-dl" data-sd="'+l.id+'|'+i+'" title="删除">×</span>':'')+
          '</span>';
      }).join('')+(canEdit?plus:'')+'</div>':'';
  /* 主行：环 · 标题和角标 / 副标题 · 补点角标 · 工时 · ＋（没有子项行时放这儿）· × */
  return '<div class="td-task'+(done?' done':'')+(executing?' executing':'')+(locked?' dep-locked':'')+'" data-nid="'+l.id+'"'+
    (done?'':' data-rise style="--i:'+(_cardSeq++)+';--rise-base:60ms"')+'>'+
    '<span class="ring'+(done?' done':(p===0?' zero':''))+'" style="--p:'+p+'%" data-act="done"'+(locked?' data-locked="1"':'')+'></span>'+
    '<div class="td-main"><div class="td-line"><span class="td-name" title="'+escHtml(l.title)+'">'+escHtml(l.title)+'</span>'+
      pb+dueBadge+extBtn+'</div><span class="td-sub">'+sub+lockHtml+'</span></div>'+
    (l.makeup?'<span class="mk-tag" title="补点 '+l.makeup+'">补 '+l.makeup.slice(5)+'</span>':'')+
    '<span class="hrs num">'+Math.round(l.hours||0)+'h</span>'+
    (canEdit&&!hasSubs?plus:'')+
    (canEdit?'<span class="td-del" data-del="'+l.id+'" data-temp="'+(l.lvl==='temp'?1:0)+'" title="'+(l.lvl==='temp'?'删除临时任务':'移出今日排期')+'">×</span>':'')+
    chips+
    '</div>';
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
/* 完成/撤回写入（R28+R98 完成动词路由）：探针→落定；增量/交付→勾选；撤回=仅"今天完成的"可撤。
   force：前置没满足、用户已在确认框里点了「仍然完成」——带它放行（R109/R110 提示不拦截） */
function writeDone(n,val,force){
  /* R98 completeOf 路由——视图零 kind 特判的例外：探针需开表单，先行拦截 */
  if(val&&n.kind==='probe'&&!(n.probe&&n.probe.settled)){govSettle(n);return false}
  if(n.kind==='increment'&&val&&!n.progress){
    /* R90 回问提示（提示级，不拦截完成） */
    setTimeout(function(){
      notify.toast('⟳ 回问（R90）：这个增量改变了什么假设？——出目标版本 v'+((data.root.goalVersions||[]).length+1));
    },600);
  }
  if(!val){
    /* R28 撤回边界与清算同界（05:00，模块 14）："今天"＝本应用日，不再按 00:00 算 */
    if(!canWithdraw(n.completedAt)){
      notify.toast('仅限今天完成的任务可点环撤回（R28）');
      return false;
    }
  }
  /* 规则拒绝的写操作要变成提示，而不是让异常从点击处理器里飞出去：
     终态分支只读（R106）等走这里。前置没满足的不再走到这儿——requestDone 先看过一遍 */
  return tryWrite(function(){completeOf(n,val,force?{force:true}:undefined)});   /* R98：task/increment=勾选；probe 走落定；milestone 拒绝 */
}
/* 规则拒绝的写操作统一提示并返回 false；成功返回 true。 */
function tryWrite(fn){
  try{fn();return true}
  catch(e){notify.toast((e&&e.message)||String(e));return false}
}
/* 完成（R98 + R109/R110 提示不拦截，2026-12-01）：前置没满足的先弹确认、把还差什么列全，确认以后带 force 放行。
   原先是硬锁：点环只报第一条前置，任务怎么都勾不了——和规则书对不上（AI-DOC/2 的 A1 待对齐项） */
function requestDone(n,host){
  var blockers=completionBlockers(n);
  if(!blockers.length){if(writeDone(n,true))completeWithRitual(host,n.id);return}
  askConfirm({title:'前置还没完成',ok:'仍然完成',cancel:'先不做',
    body:'「'+n.title+'」还等着：\n· '+blockers.map(function(b){return b.message}).join('\n· ')+
      '\n\n确认后仍可完成，前置照旧记着。',
    onOk:function(){if(writeDone(n,true,true))completeWithRitual(host,n.id)}});
}
/* 完成编排（T16/T9c/T9g）：金色粒子 → 移出执行区 → 重渲染（顺序不可倒）。
   完成后的 toast 带「撤销」（2026-12-01）：原先卡片直接沉进默认折叠的已完成组，Ctrl+Z 又不响应，
   点错了要展开组、找到卡、再点环才撤得回 */
function completeWithRitual(ritualHost,nodeId){
  viewsMark();                                /* 仪式期间挡住订阅重渲染 */
  if(ritualHost)ripeRitual(ritualHost);
  setTimeout(function(){
    execRemove(nodeId);
    enterToday();
  },460);
  var n=nodeAnyById(nodeId);
  if(n)notify.toast('✓ 已完成「'+(n.title.length>22?n.title.slice(0,22)+'…':n.title)+'」',6500,{label:'撤销',onClick:function(){
    var cur=nodeAnyById(nodeId);
    if(cur&&writeDone(cur,false))enterToday();            /* R28：只限今天完成的可撤 */
  }});
}
var sortDrag=null;
var sortDragEndAt=0;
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
      _scrollTopNext=true;                      /* 新卡排在最上面：滚过去让它看得见（2026-12-01） */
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
  /* 完成/撤回：完成走「熟柿仪式」（环充能+果粒迸发）后延迟重渲染；
     取消即时重渲染；历史日一律只读（R28/R33）。
     前置没满足的（data-locked）：弹确认，确认后仍可完成（R109/R110 提示不拦截，2026-12-01；原先是 toast 拦死） */
  el.querySelectorAll('[data-act="done"]').forEach(function(ck){
    ck.onclick=function(e){
      e.stopPropagation();
      var card=ck.closest('.td-task');
      var n=nodeAnyById(+card.dataset.nid);
      if(!n)return;
      if(_histRO){notify.toast('历史日视角只读（R33）');return}
      if(n.progress>=1){                       /* 已完成的：点环 = 撤回（R28 只限今天完成的） */
        if(writeDone(n,false))enterToday();
        return;
      }
      requestDone(n,card);
    };
  });
  /* R110 外部前置触发按钮 */
  el.querySelectorAll('[data-ext]').forEach(function(btn){
    btn.onclick=function(e){
      e.stopPropagation();
      var n=nodeAnyById(+btn.dataset.ext);
      if(!n)return;
      if(!tryWrite(function(){resolveExtWait(n)}))return;
      notify.toast('✓ 外部前置已触发——依赖链解锁');
      enterToday();
    };
  });
  /* 右键任务卡：改名（2026-12-04，用户：今日页面右键任务块也要能够改名）。
     历史日只读；改名走 renameNode（树任务）/ updateTemp（临时任务），失败（R106 终态）由 tryWrite 提示 */
  el.querySelectorAll('.td-task').forEach(function(card){
    card.addEventListener('contextmenu',function(e){
      if(_histRO){e.preventDefault();notify.toast('历史日视角只读（R33）');return}
      var n=nodeAnyById(+card.dataset.nid);
      if(!n)return;
      e.preventDefault();e.stopPropagation();
      var items=[];
      if(n.lvl!=='temp'){
        items.push({label:'📝 新建笔记',hint:'固定路径 notes/<任务id>.md',fn:function(){createNoteFlow(n)}});
        items.push({label:'📖 查看笔记',hint:'正文 · 路径 · 复制',fn:function(){openNoteViewer(n)}});
      }
      items.push({label:'✎ 改名',hint:'',fn:function(){beginTodayRename(card,n)}});
      govMenuAt(e.clientX,e.clientY,items,n.title);
    });
  });
  /* 执行区：点击任务卡主体（非环非按钮）= 开始执行（05.6 T9a） */
  el.querySelectorAll('.td-task').forEach(function(card){
    card.addEventListener('click',function(e){
      if(_histRO)return;
      if(Date.now()-sortDragEndAt<350)return;   /* 刚拖动排序松手：浏览器补发的 click 不误触开始执行 */
      if(e.target.closest('[data-act],.sub-plus,.sub-ck,.sub-chip,.sub-dl,.sub-edit,.td-name-edit'))return;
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
        tryWrite(function(){addChecklistItem(n,'新子项')});
      }
      enterToday();
    };
  });
  /* ── 任务卡删除（临时=直接删 / 树任务=移出排期）：页面自己的确认框，原先是浏览器原生 confirm（2026-12-01）── */
  el.querySelectorAll('.td-del').forEach(function(dl){
    dl.onclick=function(e){
      e.stopPropagation();
      var id=+dl.dataset.del;
      var isTemp=dl.dataset.temp==='1';
      var n=nodeAnyById(id);
      if(!n)return;
      if(isTemp)askConfirm({title:'删除这个临时任务？',body:'「'+n.title+'」会从日程池里删掉。',ok:'删除',
        onOk:function(){removeTemp(id);execRemove(id);enterToday()}});         /* 可撤销（R34） */
      else askConfirm({title:'移出今日排期？',body:'「'+n.title+'」保留在树中，可以在周规划里重新排期。',ok:'移出',
        onOk:function(){
          if(!tryWrite(function(){updateTask(n,{assignD:null})}))return;
          execRemove(id);
          enterToday();
        }});
    };
  });
  /* ── 子项删除（hover ×，直接删）── */
  el.querySelectorAll('.sub-dl').forEach(function(sd){
    sd.onclick=function(e){
      e.stopPropagation();
      var p=sd.dataset.sd.split('|');
      var n=nodeAnyById(+p[0]);
      if(n)tryWrite(function(){removeChecklistItem(n,+p[1])});
      enterToday();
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
          tryWrite(function(){renameChecklistItem(n,+p[1],v)});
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
      if(!tryWrite(function(){toggleChecklistItem(n,si)}))return;
      var all=n.checklist.every(function(s){return s.done});
      if(all&&n.progress<1)requestDone(n,mr.closest('.td-task'));   /* 粒子先于移出；前置没满足的先确认 */
      enterToday();
    };
  });
  /* 拖动排序（order 持久化——含临时任务） */
  el.querySelectorAll('.td-task').forEach(function(card){
    card.addEventListener('pointerdown',function(e){
      if(e.button!==0)return;
      if(_histRO)return;
      if(e.target.closest('[data-act],.sub-plus,.sub-ck,.sub-chip,.sub-dl,.sub-edit,.td-del,.td-name-edit'))return;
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
    /* 两列（竖屏、抽屉够宽）：落点要看指针在这一行里左半还是右半，反馈也改成竖线 */
    sortDrag.twoCol=isPortrait()&&matchMedia('(min-width: 900px)').matches;
    sortDrag.xs=sortDrag.cards.map(function(c){
      var r=c.getBoundingClientRect();return r.left+r.width/2});
    sortDrag.cards.forEach(function(c){
      if(c!==sortDrag.card)c.style.transition='transform .08s ease'});
  }
  if(!sortDrag.moved)return;
  sortDrag.card.style.opacity=.4;
  /* 落点（与 sortUp 同口径） */
  var ti=sortDropIdx(sortDrag,e.clientX,e.clientY);
  var di=sortDrag.cards.indexOf(sortDrag.card);
  if(!sortDrag.twoCol)sortDrag.cards.forEach(function(c,i){     /* 两列时卡片让不动位，只画竖线 */
    if(c===sortDrag.card)return;
    var y=0;
    if(di<ti&&i>di&&i<ti)y=-sortDrag.h;
    else if(di>ti&&i>=ti&&i<di)y=sortDrag.h;
    c.style.transform=y?'translateY('+y+'px)':'';
  });
  /* 插入位间隙线：单列是横线；两列是在目标卡左沿（末尾时是末卡右沿）的一根竖线 */
  var body=document.querySelector('#viewToday .tp-body');
  if(body){
    var line=document.getElementById('dropLine');
    if(!line){line=document.createElement('div');line.id='dropLine';body.appendChild(line)}
    var ref=(ti<sortDrag.cards.length)?sortDrag.cards[ti]:sortDrag.cards[sortDrag.cards.length-1];
    var rr=ref.getBoundingClientRect(),br=body.getBoundingClientRect();
    if(sortDrag.twoCol){
      line.classList.add('v');
      line.style.left=((ti<sortDrag.cards.length?rr.left-6:rr.right+4)-br.left+body.scrollLeft)+'px';
      line.style.top=(rr.top-br.top+body.scrollTop)+'px';
      line.style.height=rr.height+'px';
    }else{
      line.classList.remove('v');
      line.style.height='';
      var topPx=(ti<sortDrag.cards.length?rr.top-3:rr.bottom+3)-br.top+body.scrollTop;
      line.style.top=topPx+'px';
    }
  }
}
/* 落点索引（让位反馈和落点同一口径）：首个基准中点在指针之下的卡；两列时再按指针横坐标定在这一行的哪张卡前 */
function sortDropIdx(d,x,y){
  var n=d.cards.length,ti=n;
  for(var i=0;i<n;i++){
    if(d.cards[i]===d.card)continue;
    if(y<d.mids[i]){ti=i;break}
  }
  if(d.twoCol&&ti<n){
    var j=ti;                                   /* 这一行里指针左边最后一张卡（下一张中点相同才算同一行；被拖的那张跳过） */
    for(var k=ti+1;k<n&&Math.abs(d.mids[k]-d.mids[ti])<2;k++){
      if(d.cards[k]===d.card)continue;
      if(x>d.xs[k])j=k;else break;
    }
    ti=(x>d.xs[j])?j+1:j;
  }
  return ti;
}

/* ---------- 熟柿仪式（T16：≈460ms 编排） ----------
   环充能至 100%（--p 过渡）→ 任务名划线扫过 → 熟柿金脉冲 →
   数粒柿色果粒自环心迸发；随后整体重渲染沉入已完成组 */
var _ritualSeq=0;
function ripeRitual(card){
  card.classList.add('completing');
  var ring=card.querySelector('.ring');
  if(ring)ring.style.setProperty('--p','100%');
  /* 果粒迸发（柿色系：熟柿/黄柿/半熟）。随机数走自己的种子序列（本模块不再用 Math.random，check.mjs 看着） */
  var rnd=mulberry32(20261202+(++_ritualSeq));
  var COLORS=['#D97618','#E8A44C','#D9C46A','#C25A2B'];
  var host=ring||card;
  var hr=host.getBoundingClientRect(),cr=card.getBoundingClientRect();
  var cx=hr.left-cr.left+hr.width/2,cy=hr.top-cr.top+hr.height/2;
  if(!card.style.position||card.style.position==='static')card.style.position='relative';
  for(var i=0;i<7;i++){
    var p=document.createElement('span');
    var ang=Math.PI*2*(i/7)+rnd()*.6;
    var dist=26+rnd()*20;
    p.style.cssText='position:absolute;left:'+cx+'px;top:'+cy+'px;width:5px;height:5px;'+
      'border-radius:50%;background:'+COLORS[i%COLORS.length]+';'+
      'pointer-events:none;z-index:5;box-shadow:0 0 6px rgba(217,118,24,.5)';
    card.appendChild(p);
    try{
      p.animate([
        {transform:'translate(-50%,-50%) scale(1)',opacity:1},
        {transform:'translate(calc(-50% + '+Math.cos(ang)*dist+'px),calc(-50% + '+Math.sin(ang)*dist+'px)) scale(.25)',opacity:0}
      ],{duration:380+rnd()*140,easing:'cubic-bezier(.22,1,.36,1)',fill:'forwards'});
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
  sortDragEndAt=Date.now();
  /* 找落点：插到哪个 .td-task 之前（优先用基准中点，与让位反馈一致） */
  var cards=d.cards||[...document.querySelectorAll('.td-task')];
  var target=null;
  if(d.mids){
    var ti=sortDropIdx(d,e.clientX,e.clientY);  /* 与让位反馈同一口径（两列也算）；落在自己原位上 = 不动 */
    if(ti<cards.length)target=cards[ti];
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
  setOrder(ids.map(function(nid,idx){return [nodeAnyById(nid),idx]}));   /* 树任务 + 临时任务，一次写入 = 一步撤销 */
}

/* ＋临时：命名+工时小浮层（R26：工时可空/0，快速记录优先）。
   名称栏里按回车 = 跳到工时栏（2026-12-01）：原先直接确定，任务以 0h 建好才提示没填工时，
   而工时在今日页又改不了——顺手一回车就留下一个不计负载的任务 */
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
    if(e.key==='Enter'&&!e.isComposing){       /* 输入法组字中的回车不算 */
      if(e.target===a){if(!a.value.trim())return;b.focus();b.select();return}
      tryOk();
    }
    if(e.key==='Escape')fin(null);
    e.stopPropagation()});
}
/* 页面自己的确认框（2026-12-01）：同「＋临时」一个组件（.pt-np）。
   原先删除 / 移出 / 放弃用的是浏览器原生的 confirm，放弃原因再跟一个原生 prompt，和页面的 toast、浮层不是一路。
   o = {title, body, ok, cancel, input（占位文字，给了就带一个输入框）, onOk(输入框的值)} */
function askConfirm(o){
  var ov=document.createElement('div');ov.className='pt-np-ov';
  ov.innerHTML='<div class="pt-np ask" role="dialog" aria-modal="true" aria-label="'+escHtml(o.title)+'"><div class="t">'+escHtml(o.title)+'</div>'+
    (o.body?'<div class="ask-body">'+escHtml(o.body).replace(/\n/g,'<br>')+'</div>':'')+
    (o.input?'<input class="a" type="text" placeholder="'+escHtml(o.input)+'">':'')+
    '<div class="btns"><button class="no">'+escHtml(o.cancel||'取消')+'</button><button class="ok">'+escHtml(o.ok||'确定')+'</button></div></div>';
  document.body.appendChild(ov);
  var inp=ov.querySelector('input');
  try{
    if(inp)inp.focus();
    else{var okBtn0=ov.querySelector('.ok');if(okBtn0&&typeof okBtn0.focus==='function')okBtn0.focus();}
  }catch(_){}
  var closed=false;
  var offEsc=bindModalEsc(ov,function(){fin(false)});
  function fin(v){
    if(closed)return;closed=true;
    try{offEsc()}catch(_){}
    ov.remove();
    if(v)o.onOk(inp?inp.value.trim():undefined);
  }
  ov.querySelector('.no').onclick=function(){fin(false)};
  ov.querySelector('.ok').onclick=function(){fin(true)};
  ov.addEventListener('pointerdown',function(e){if(e.target===ov)fin(false)});
  ov.addEventListener('keydown',function(e){
    if(e.key==='Enter'&&!e.isComposing){
      if(e.target&&e.target.closest&&e.target.closest('.no')){e.stopPropagation();return}
      fin(true);
    }
    e.stopPropagation();
  });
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
