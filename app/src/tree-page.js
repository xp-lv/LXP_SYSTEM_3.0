import {createDecomposer} from './modules/decomposer.js';
import {bindGovBadges,bindNodeCtx} from './gov-ui.js';

/* ================= 树画布页壳（月度/周度） =================
   这两个页面每次重渲染都会重建整页 DOM，因此把「保留滚动 → 销毁旧实例 →
   重建壳 → 建 decomposer → 绑治理」收口成一个入口。
   plan 的画布是常驻的（不重建）；today 是 3D 日树——两者不套用此壳。 */
export function renderTreePage(opts){
  var pageEl=opts.pageEl;
  var oldHost=opts.hostId?document.getElementById(opts.hostId):null;
  var se0=oldHost?oldHost.querySelector('.dc-scroll'):null;
  var scroll=opts.keepScroll&&se0?{l:se0.scrollLeft,t:se0.scrollTop}:null;
  if(opts.oldInst)opts.oldInst.destroy();
  pageEl.innerHTML=opts.shell();
  var host=document.getElementById(opts.hostId);
  var inst=createDecomposer(host,opts.options);
  /* 2026-12-04：右键手柄只在容器上绑一次，而实例（连同 rowMap）每次重渲染都新建——
     必须动态取当前实例。原先闭包住第一次的 inst，重渲染后深层/后出现的卡右键会查到旧 rowMap 的
     undefined（静默无菜单、原生菜单也被 preventDefault 吞掉）或错节点。 */
  pageEl.__dcInst=inst;
  if(scroll&&host){
    var se=host.querySelector('.dc-scroll');
    if(se){se.scrollLeft=scroll.l;se.scrollTop=scroll.t}
  }
  bindGovBadges(host);
  bindNodeCtx(pageEl,function(){return pageEl.__dcInst},opts.render,{canMenu:opts.canMenu,onReadOnly:opts.onReadOnly});
  return inst;
}
