import {createDecomposer} from './modules/decomposer.js';
import {bindGovBadges,bindNodeCtx} from './gov-ui.js';
import {renderProbeWin} from './probe-win.js';

/* ================= 树画布页壳（月度/周度） =================
   这两个页面每次重渲染都会重建整页 DOM，因此把「保留滚动 → 销毁旧实例 →
   重建壳 → 建 decomposer → 还原滚动 → 绑治理」收口成一个入口。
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
  if(scroll&&host){
    var se=host.querySelector('.dc-scroll');
    if(se){se.scrollLeft=scroll.l;se.scrollTop=scroll.t}
  }
  bindGovBadges(host);
  renderProbeWin();
  bindNodeCtx(pageEl,function(){return inst},opts.render);
  return inst;
}
