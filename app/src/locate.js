/* ================= 跟着果实走（世界 → 规划页的定位上下文）=================
   离开世界时若锁定着某颗果实（悬停锁定的叶子，或双击聚焦的子树），router 把它交到这里；
   目标页渲染时取走：先展开路径上收起的卡，再把它对应的卡片滚到眼前并高亮。
   这里只放三个页面共用的部分——待定位节点的交接、按真实节点找画布上的卡、高亮。
   翻到哪个月、哪一周，以及怎么展开分支，仍由各页自己决定。
   它只读界面状态、只滚动画布，不写任何任务数据。 */
import {nodeInWorld} from './world-api.js';

var _pending=null,_located=null;

/** router 在离开世界时调用。只记 id：离开世界到页面渲染之间，文档可能被整体替换
 *  （同步合并、备份导入）——节点对象会换新，id 不变。 */
export function setPendingLocate(node){_pending=node&&node.id!=null?node.id:null}
/** 页面渲染时取走（只能取一次），返回**当前文档里**的那个节点；没有待定位的、或节点已经不在了，返回 null。 */
export function takePendingLocate(){
  var id=_pending;_pending=null;
  return id==null?null:(nodeInWorld(id)||null);
}
/** 换页换到别处去了：交接作废。 */
export function clearPendingLocate(){_pending=null;_located=null}
/** 刚定位到的那张卡（router 取走后交给"果实飞成卡片"的动画）。 */
export function takeLocated(){var el=_located;_located=null;return el}

/* 画布上的卡（虚壳）→ 真实节点：三个页面的虚壳都把真身放在 _real 上；没有 _real 的本来就是真节点 */
function realOf(v){return v&&v._real?v._real:v}

/* 真实节点在画布上对应的卡：自身没被画出来（超出呈现深度等）时，退到最近的画出来的祖先 */
export function findRendered(host,real){
  var map=host&&host._rowMap;
  if(!map||!real)return null;
  for(var x=real;x;x=x.parent){
    for(var i=0;i<map.length;i++)if(realOf(map[i])===x)return map[i];
  }
  return null;
}

/* 展开从 stop（不含）到 real（不含）路径上收起的卡；返回是否有改动。
   折叠态（_p1fold / _p2fold）是运行期的界面状态，不入档。 */
export function unfoldPath(real,stop){
  var changed=false;
  for(var x=real&&real.parent;x&&x!==stop&&x.parent;x=x.parent){
    if(x._p1fold){x._p1fold=false;changed=true}
    if(x._p2fold){x._p2fold=false;changed=true}
  }
  return changed;
}

/* 高亮：目标卡亮一下（定位到时、以及果实落定的一刻） */
export function flashCard(el){
  if(!el)return;
  el.classList.remove('dc-flash');
  void el.offsetWidth;
  el.classList.add('dc-flash');
}

/* 滚到眼前并高亮；返回卡片 DOM。卡片没画出来（或画布还没建好）返回 null。 */
export function revealCard(inst,host,real){
  if(!inst||!host)return null;
  var v=findRendered(host,real);
  if(!v)return null;
  var el=inst.reveal?inst.reveal(v):inst.elOfNode(v);
  if(!el)return null;
  _located=el;
  flashCard(el);
  return el;
}
