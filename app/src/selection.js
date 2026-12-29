import {state} from './state.js';
import {renderCrumb,updateCard} from './ui.js';
import {store} from './store.js';
/* 晚绑定改走 store 事件：planet.js 退出星球模式时经事件清选中态，不再互相 import */
import {resetCam} from './camera.js';

/* ================= 选中/聚焦生命周期（机制 F） =================
   focus/selected/hoverLock 的唯一写口：任何变更自动同步面包屑与卡片。
   Esc 退出链=数据驱动（星球→聚焦→选中→回正，G3 逐层）。 */

export function setFocus(n){state.focus=n||null;_sync()}
export function setSelected(n){state.selected=n||null;_sync()}
export function setHoverLock(n,pt){
  state.hoverLock=n||null;
  state.lockPt=n?{x:(pt||state.pointer).x,y:(pt||state.pointer).y}:null;   /* 卡片固定在点选处 */
  _sync()}
store.on('selection:set',function(n){setSelected(n)});
store.on('hoverLock:set',function(n){setHoverLock(n)});
store.on('focus:set-node',function(n){setFocus(n)});

/* 逐层退出：返回本层名称；到底返回 null */
export function escStep(){
  if(state.mode==='planet'){store.emit('planet:exitRequested');return 'planet'}
  if(state.focus){state.focus=null;_sync();return 'focus'}
  if(state.selected){state.selected=null;_sync();return 'selected'}
  if(state.hoverLock){state.hoverLock=null;_sync();return 'lock'}
  resetCam();return 'home'
}
export function clearAll(){
  state.focus=null;state.selected=null;state.hoverLock=null;_sync();
  resetCam();
}
var _focusSeen=undefined;       /* 上次广播出去的聚焦节点：只有变了才发 focus:set（tree.js 据此做聚焦淡化） */
function _sync(){
  try{renderCrumb()}catch(e){}
  try{updateCard()}catch(e){}
  if(state.focus!==_focusSeen){
    _focusSeen=state.focus;
    try{store.emit('focus:set',state.focus)}catch(e){console.error('[store] focus:set',e)}
  }
}
