import './debug.js';                           // 调试探针（副作用模块）
import {state,data} from './state.js';
import {fixAspect,renderer} from './scene.js';
import {resetCam,snapCam,sphGoal,cancelCamFly,homePose} from './camera.js';
import {animate} from './loop.js';
import {initWorld,onTreeChanged,exportDoc,getTrees} from './world.js';
import {rebuild} from './tree.js';
import {onRender} from './mutations.js';
import * as worldMod from './world.js';
import {setSelected,renderPlan} from './planner.js';
import {renderWeek} from './weekview.js';
import {setWeek} from './period.js';
import {initViews,refreshCurrentView,showView} from './views.js';
import {initAsciiSea} from './ascii-sea.js';
import {store} from './store.js';
import {notify} from './notify.js';
import * as persist from './persistence.js';
import {initDemoPanels,refreshOutline} from './demo/panels.js';
import {initTodayStage} from './today.js';
import {initScrollbars} from './scrollbars.js';
import {initArchiveButtons,refreshArchiveButtons} from './archive-button.js';
import {setIdSalt} from './data.js';
import {installReaderLinkDelegation} from './reader-window.js';
import {mountQuotaPanel} from './quota-panel.js';
import {initShellMenus,openConfirmDialog} from './shell-menus.js';
import {zoomStepRadius} from './shell-menu-model.js';
import {toast} from './toast.js';

/* ================= 启动装配（main.js） ================= */
/* 云端同步 v4：全量双向同步 + 三向合并 + 实时应用 */
let _pushOnChange = null;
let _syncMod = null;

/* 把合并后的完整文档应用回当前页面（不刷新页面）。
   sync.js 保证进入这里前已备份本地旧档；这里只做反序列化、导入和视图重绘。 */
function applySyncedDoc(doc) {
  const live = persist.importJSON(JSON.stringify(doc));
  if (!live) return false;
  worldMod.importDoc(live);
  try { persist.writeDoc(worldMod.exportDoc()); } catch (e) {
    console.warn('[sync:write]', e.message);
  }
  try { refreshCurrentView(); } catch (e) {
    console.warn('[sync:view]', e.message);
  }
  try { refreshArchiveButtons(); } catch (e) {}
  return true;
}

import('./sync.js')
  .then(function(sync) {
    _syncMod = sync;
    sync.setDocApplier(applySyncedDoc);
    return sync.pullOnBoot().then(function(r) {
      if (r && r.hasCloud) {
        console.log('[sync] 云端数据已' + (r.replaced ? '合并到本地' : '保留（本地更新）'));
      }
      _pushOnChange = sync.pushOnChange;
    });
  })
  .catch(function(e) {
    console.warn('[sync] 不可用（离线模式）：', e.message);
  })
  .finally(function() {
    boot();
    if (_syncMod) {
      _syncMod.setDocExporter(worldMod.exportDoc);
      _syncMod.startPeriodicPull();   /* boot 完成后再开始实时拉取 */
    }
  });

function boot(){
try{
  /* 多端同步：为本次会话分配独立 id 段（避免各端从同一存档续号撞 id，
     新任务的 id 因此远大于历史 id；seedIds 按段回播，不影响既有数据） */
  setIdSalt(1+Math.floor(Math.random()*65535));
  fixAspect();
  (function retryFix(k){
    setTimeout(function(){
      const ok=innerWidth>0&&innerHeight>0&&renderer.domElement.width>1;
      fixAspect();
      if(!ok&&k<12)retryFix(k+1);
    },Math.min(4000,60*Math.pow(1.6,k)));
  })(0);
  onRender(rebuild);                            // 变更链渲染回调（07.3：不直连渲染模块）
  initWorld();                                  // 单岛世界 + 领域数据 + 初始激活（内含 rebuild）
  initTodayStage();                             // 今日小岛：常驻同一片天空（世界视角也可见）
  onTreeChanged(function(){                     // 切树/种植/删树 → 清选中态并重渲染当前视图
    try{setSelected(null)}catch(e){}
    if(state.view==='plan')renderPlan();
    else if(state.view==='week')renderWeek();
  });
  resetCam();
  snapCam();                                    /* 首帧直接落位（2026-12-04）：不缓动，避免先近后远、越等越蒙 */
  initViews();                                  // 视图路由（世界/宏观/周/今日）
  initDemoPanels();                             // 信息面板：选择框/大纲/时段
  initScrollbars();                             // 统一自绘悬浮滚动条
  initArchiveButtons();                         // 树顶手动归档按钮
  initAsciiSea();                               // ASCII 海饰层（货船/码头 + 返回竞速艇）
  store.on('deco:back',function(){  // 竞速艇返回按钮：月度→宏观、周度→月度
    if(state.view==='month')showView('plan');
    else if(state.view==='week')showView('month');
  });
  store.on('deco:week',function(d){  // 月度货船＝周：点船进该周（与点周云团同义）
    var wk=d&&d.wk;
    if(!wk)return;
    setWeek(wk);
    showView('week');
  });
  /* 鲨鱼鱼塘（P1 背景，装饰件）：动态导入 + 失败仅告警，同 sync.js 的可选模块模式 */
  document.body.classList.add('ocean-on');
  import('./ocean.js')
    .then(function(o){o.initOcean()})
    .catch(function(e){console.warn('[ocean]',e.message)});
  store.on('data',function(){                   // 变更 → 自动存档（归档改为用户手动）
    const wr=persist.writeDoc(exportDoc());     // 存档失败（配额满）时返回 {ok:false,notice}：此前返回值被直接丢掉
    if(wr&&!wr.ok&&wr.notice)notify.banner(wr.notice);
    if(_pushOnChange)_pushOnChange(exportDoc);  // 云端同步（防抖；离线时跳过）。传的是导出函数本身，
  });                                           // 真正的导出发生在防抖结束时（sync.js），这里不再多导出一遍
  /* 全局逾期扫描：启动 + 凌晨 5 点跨天都跑（R16/R21/R32） */
  function scanOverdue(forceRefresh){
    Promise.all([import('./queries.js'),import('./calendar.js'),import('./mutations.js')])
      .then(function(m){
        var q=m[0],cal=m[1],mut=m[2];
        var pend=q.pendingOverdue(getTrees(),cal.today().d);
        if(pend.length>0){
          console.log('[scan] 全局扫描：',pend.length,'项逾期');
          mut.bulkOverdue(pend);
        }else if(forceRefresh){
          mut.refresh();                         /* 日期变化：重算展示层逾期/聚合 */
        }
      })
      .catch(function(e){console.warn('[scan]',e.message)});
  }
  scanOverdue(false);
  animate();
  var _lastDay=(function(){var s=new Date();s.setHours(s.getHours()-5);return s.getDate()})(); /* R21/R32：凌晨5点分界 */            // 跨天重派生（A5）
  setInterval(function(){
    var s2=new Date();s2.setHours(s2.getHours()-5);var d=s2.getDate(); /* R21/R32：凌晨5点分界 */
    if(d!==_lastDay){
      _lastDay=d;
      console.log('[auto] 日期变化 → 重新扫描逾期');
      scanOverdue(true);
    }
  },60000);
  /* 备份：导出=下载存档 JSON；导入=校验后整体应用（H2/W12）
     （修复：备份钮原先错绑成导入的文件选择，且导入钮从未绑定） */
  var bk=document.getElementById('btnBackup'),
      bi=document.getElementById('btnImport'),
      bkf=document.getElementById('bkFile');
  if(bk)bk.onclick=function(){
    try{
      var blob=new Blob([persist.exportJSON(worldMod.exportDoc())],{type:'application/json'});
      var a=document.createElement('a');
      a.href=URL.createObjectURL(blob);
      var d=new Date(),p2=function(n){return(n<10?'0':'')+n};
      a.download='lxp-backup-'+d.getFullYear()+p2(d.getMonth()+1)+p2(d.getDate())+'.json';
      document.body.appendChild(a);a.click();
      setTimeout(function(){URL.revokeObjectURL(a.href);a.remove()},800);
    }catch(e){toast('备份导出失败：'+e.message,'warn',3200)}
  };
  if(bi)bi.onclick=function(){bkf&&bkf.click()};
  if(bkf)bkf.onchange=function(){
    var f=bkf.files[0];if(!f)return;
    var rd=new FileReader();
    rd.onload=function(){
      var doc=null;
      try{doc=persist.importJSON(rd.result)}catch(_){doc=null}
      if(!doc){toast('备份文件校验失败（非本系统存档）','warn',3200);return}
      openConfirmDialog({
        title:'从备份恢复数据？',
        body:'文件「'+f.name+'」已通过校验。导入会整体替换当前任务树、排期与画布布局（建议先导出一份当前备份），确认后继续。',
        okText:'确认导入并覆盖',
        onOk:function(){
          try{
            worldMod.importDoc(doc);
            var wr=null;
            try{wr=persist.writeDoc(worldMod.exportDoc())}
            catch(e){wr={ok:false,notice:'存档写入失败：'+((e&&e.message)||e)}}
            try{refreshCurrentView()}catch(e){console.warn('[import:view]',e&&e.message)}
            try{refreshArchiveButtons()}catch(e){}
            if(wr&&wr.ok===false){
              if(wr.notice)notify.banner(wr.notice);
              toast('备份已导入，但存档写入失败（刷新后可能回退旧数据）','warn',3600);
              return;
            }
            toast('备份已导入','ok',2200);
          }catch(e){toast('备份导入失败：'+((e&&e.message)||e),'warn',3600)}
        }
      });
    };
    rd.readAsText(f);
    bkf.value='';
  };
  installReaderLinkDelegation(document);   /* /reader 链接统一按篇复用窗口（C-21） */
  var quotaCtl=null;
  try{quotaCtl=mountQuotaPanel();}catch(e){console.warn('[quota]',e&&e.message)}
  try{persist.setPref('help_open','0')}catch(_){}
  try{initShellMenus({
    quotaCtl:quotaCtl,
    getActiveTree:function(){return worldMod.getActiveTree()},
    refreshOutline:refreshOutline,
    zoomStep:function(dir){cancelCamFly();sphGoal.r=zoomStepRadius(sphGoal.r,dir)},
    resetPose:function(){resetCam()},
    getZoomRadius:function(){return sphGoal.r},
    getHomeRadius:function(){return homePose.ok?homePose.r:1900}
  });}catch(e){console.warn('[shell-menus]',e&&e.message)}
  window.__BOOT_OK=true;
}catch(err){
  document.body.insertAdjacentHTML('beforeend',
    '<pre style="color:#f88;padding:30px;white-space:pre-wrap">'+(err.stack||err)+'</pre>');}
} /* end boot() */
