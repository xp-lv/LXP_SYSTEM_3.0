/* 跨页共享的查看状态（P1 拆环）：
   周度页查看的周 / 今日页的日视角 / 今日舞台挂载标记。
   放独立小模块——weekview 与 today 不再互相 import。 */
var _wk=null,_viewDay=null,_todayMounted=false,_wkSetter=null;
export function setWeek(k){if(k){_wk=k;if(_wkSetter)_wkSetter(k)}}
export function onWeek(fn){_wkSetter=fn}
export function setDay(dk){_viewDay=dk||null}
export function viewDay(){return _viewDay}
export function setTodayMounted(v){_todayMounted=!!v}
export function todayMounted(){return _todayMounted}
