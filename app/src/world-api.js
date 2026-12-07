/* 世界域数据访问（P2 拆环；P4 收口派生遍历）：
   world.js 装配完把实现注入这里；被 world 依赖的模块（tree/week-vtree）
   从本模块取数，不再反向 import world。
   P4：全部树根 / 全树节点查找也收在这里——原先 weekview、week-vtree、
   today 各持一份同样的 getIslands→trees 遍历。 */
var api={};
export function setWorldApi(o){for(var k in o)api[k]=o[k];}
export function getTrees(){return api.getTrees?api.getTrees():[]}
export function getWorldIsland(){return api.getWorldIsland?api.getWorldIsland():null}
export function getIslands(){return api.getIslands?api.getIslands():[]}
export function treeColorOf(t){return api.treeColorOf?api.treeColorOf(t):null}
/* 按树 id 激活（撤销回放跨树时用）：返回是否成功 */
export function activateTreeById(id){return api.activateTreeById?api.activateTreeById(id):false}

/* —— 全部树根（原 weekview.allTreeRoots / week-vtree.treeRoots / today.treeRoots 三份合一） —— */
export function allTreeRoots(){
  var roots=[];
  getIslands().forEach(function(i){i.trees.forEach(function(r){roots.push(r)})});
  return roots;
}

/* —— 全树节点查找（原 weekview.nodeByIdGlobal / 各页私有遍历合一） ——
   id 命中即返回；不含临时任务（临时池在 data.temps，各页自有 tempAnyById）。 */
export function nodeInWorld(id){
  var hit=null;
  allTreeRoots().forEach(function(root){
    if(hit)return;
    (function w(n){
      if(hit)return;
      if(n.id===id){hit=n;return}
      n.children.forEach(w);
    })(root);
  });
  return hit;
}
