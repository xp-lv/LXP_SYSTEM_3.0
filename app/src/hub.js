/* 运行期回调登记处（P2 拆环）：
   tree/ui/selection/planet 等互相只在运行期（点击/悬停）调用的模块，
   由各自模块体注册实现、消费方晚绑定调用——消除相互 import 的环。 */
var fns={};
export function hubRegister(name,fn){fns[name]=fn}
export function hubCall(name,a,b,c){
  var f=fns[name];
  if(!f){try{console.warn('[hub] 未注册:'+name)}catch(e){}return}
  return f(a,b,c);
}
