/* ================= 日历分配核心 =================
   周期键：月 'YYYY-MM'；周 = 该周周三的日期串 'YYYY-MM-DD'（周归属=周三所在月，
   周区间=周日~周六——R21/R32 已定；单测 tests/run.mjs 钉死该语义）；日 'YYYY-MM-DD'。
   分配字段挂在任意级节点上：assignM/assignW/assignD，
   叶任务的有效分配 = 自身或最近分配祖先。
   （分配模式视觉状态机已随旧管线退役。） */
const WD=d=>d.getDay();                    // 周日=0（R21/R32：本周=周日起至周六止）
const p2=n=>String(n).padStart(2,'0');
/** @param {Date} d @returns {string} 'YYYY-MM-DD' */
export function dstr(d){return d.getFullYear()+'-'+p2(d.getMonth()+1)+'-'+p2(d.getDate())}
export function parse(s){const[y,m,d]=s.split('-').map(Number);return new Date(y,m-1,d)}
/** @param {Date} d @param {number} n @returns {Date} */
export function addDays(d,n){const x=new Date(d);x.setDate(x.getDate()+n);return x}
/** @param {Date} date @returns {string} 该周周三的 'YYYY-MM-DD' */
export function weekKeyOf(date){return dstr(addDays(date,3-WD(date)))}   // 该周周三（Sun=0 → +3；周区间=周日~周六）
/** @param {string} weekKey @returns {string} 'YYYY-MM' */
export function monthOf(weekKey){return weekKey.slice(0,7)}              // 周四所在月
/** @param {string} weekKey @returns {string[]} 7天日期串（周日起） */
export function weekDays(weekKey){const sun=addDays(parse(weekKey),-3);
  return Array.from({length:7},(_,i)=>dstr(addDays(sun,i)))}
/** @param {string} monthKey @returns {string[]} 该月全部周键 */
export function monthWeeks(monthKey){          // 该月的全部周（周三在本月）
  const[y,m]=monthKey.split('-').map(Number);
  const first=new Date(y,m-1,1),last=new Date(y,m,0);
  const seen=new Set(),out=[];
  for(let d=new Date(first);d<=last;d=addDays(d,1)){
    const k=weekKeyOf(d);
    if(monthOf(k)===monthKey&&!seen.has(k)){seen.add(k);out.push(k)}
  }
  return out.sort()
}
/** @param {string} monthKey @param {string} weekKey @returns {string} '第N周' */
export function weekLabel(monthKey,weekKey){
  return '第'+(monthWeeks(monthKey).indexOf(weekKey)+1)+'周';
}
const WD_ZH=['日','一','二','三','四','五','六'];
/** @param {string} dayKey @returns {string} '周X DD' */
export function dayLabel(dayKey){return '周'+WD_ZH[WD(parse(dayKey))]+' '+(+dayKey.slice(8,10))}
/** @returns {{m:string,w:string,d:string}} 当前月/周/日键 */
const DAY_SPLIT=5;              /* R21/R32 已定：凌晨 5 点分界（过了 5:00 才算新天/新周） */
function shift(n){const s=new Date(n);s.setHours(s.getHours()-DAY_SPLIT);return s}
/* 测试时钟：钉死"今天"（单测用；运行期为空＝真实时钟）。判定与守卫都只经 today() 取时间。
   m 是"当前月"按周归属取（R132：周三属于哪个月，这周就整周属于哪个月）——跨月周里的 1 月 1 日、2 日
   仍算 12 月，月界＝次月第一周的周日 05:00。 */
var _clock=null;
export function setClock(iso){_clock=/^\d{4}-\d{2}-\d{2}$/.test(String(iso||''))?String(iso):null}
export function today(){const n=_clock?parse(_clock):shift(new Date());
  const w=weekKeyOf(n);
  return{m:monthOf(w),w:w,d:dstr(n)}}
/** 把日键换算成完整的三级"现在"：{d, w: 该日所属周, m: 该周所属月}。
    只收 dayKey 的老接口（derive / leafPile / berryState…）用它取周与月，口径与 today() 一致。 */
export function timeOf(dayKey){const w=weekKeyOf(parse(dayKey));return{d:dayKey,w:w,m:monthOf(w)}}
/** 应用日的分界（毫秒时间戳）：时刻 now 所属的那一「天」从几点算起（那天凌晨 DAY_SPLIT 点）。
    凌晨 0–5 点还算前一天，所以 12-01 02:00 的分界是 11-30 05:00。执行区「隔天清」用（2026-12-01）。
    @param {number} now @returns {number} */
export function dayStartMs(now){
  const d=shift(now);
  return new Date(d.getFullYear(),d.getMonth(),d.getDate()).getTime()+DAY_SPLIT*3600000;
}
/** R28 撤回边界——与清算同界（05:00，模块 14）：只有"今天"完成的任务块可撤回，即 completedAt 不早于
 *  本应用日的起点。now 缺省取当前时刻（单测传入固定时刻）。 */
export function canWithdraw(completedAt,now){
  return completedAt!=null&&completedAt>=dayStartMs(now==null?Date.now():now)
}

/* —— 时间线（叶子唯一排期主体）：所有周/日/月视图都以 effTimeline 为准。
   统一时间线（当前分配）：
   day 优先级：自身 makeup → 自身 assignD → 最近祖先 makeup / assignD
   week：有 day 取 day 所属周；否则自身 / 最近祖先 assignW
   month：自身 / 最近祖先 assignM
   未完成的后代不穿过已完成的祖先取日期（完成父节点的旧日期属于已完成的工作）；
   已完成节点自身仍可取到祖先日。旧的 effD/effW/effM 已并入这里。
   一致性（R130 的前提，2026-12-01）：从祖先继承来的下级分配，只在它与自身更上级的分配一致时才算——
   自身落了周，就不再继承落在别的周的日；自身配了月，就不再继承别的月的周。否则"改周 / 改月"
   对继承来的分配无效（祖先的日会把块一直拉回原处）。自身字段之间不做检查（day 说了算）。
   origTimeline（原分配，R134）：不看 makeup；块被改排过（有 orig）就直接取 orig 快照。 */
function walkTimeline(n,useMakeup){
  let day=null,daySource=null;
  if(n){
    const ownM=n.assignM||null;
    const fits=d=>{const w=weekKeyOf(parse(d));
      return(!n.assignW||n.assignW===w)&&(!ownM||ownM===monthOf(w))};
    if(useMakeup&&n.makeup){day=n.makeup;daySource='makeup'}
    else if(n.assignD){day=n.assignD;daySource='assignD'}
    else{
      const incomplete=(n.progress||0)<1;
      for(let x=n.parent;x;x=x.parent){
        if(incomplete&&(x.progress||0)>=1)break;
        const mk=useMakeup&&x.makeup,d=mk||x.assignD;
        if(d){if(fits(d)){day=d;daySource=mk?'makeup':'assignD'}break}
      }
    }
  }
  let week=null,weekSource=null;
  if(day){week=weekKeyOf(parse(day));weekSource='day'}
  else if(n&&n.assignW){week=n.assignW;weekSource='assignW'}
  else if(n&&!n.assignM){
    for(let x=n.parent;x;x=x.parent){
      if(x.assignW){week=x.assignW;weekSource='assignW';break}
    }
  }
  let month=null,monthSource=null;
  for(let x=n;x;x=x.parent){
    if(x.assignM){month=x.assignM;monthSource='assignM';break}
  }
  return {day,week,month,daySource,weekSource,monthSource};
}
export function effTimeline(n){return walkTimeline(n,true)}
/** 原分配（R134）：改排前的月 / 周 / 日。有 orig 快照取快照，否则沿祖先链走 assignX（不含补点）。 */
export function origTimeline(n){
  if(n&&n.orig)return{day:n.orig.d||null,week:n.orig.w||null,month:n.orig.m||null};
  return walkTimeline(n,false)
}

/** 展示层逾期：有效落日（补点优先）早于 dayKey，且未完成/未放弃。
 *  n.overdue 是历史事实标志（R16/R17），不作为展示/统计口径。 */
export function isOverdue(n,dayKey){
  if(!n||!n.leaf||n.progress>=1||n.abandoned)return false;
  const d=effTimeline(n).day;
  return !!d&&d<(dayKey||today().d);
}

/** 日容量：按星期取 caps.weekend / caps.day（caps 缺省 6h/0h）——周泡泡与今日顶带共用口径
 * @param {{day?:number,weekend?:number}|null} caps
 * @param {string} dayKey 'YYYY-MM-DD'
 * @returns {number} */
export function dayCapOf(caps,dayKey){
  const wd=parse(dayKey).getDay();
  const c=caps||{};
  return (wd===0||wd===6)?(c.weekend!=null?c.weekend:0):(c.day!=null?c.day:6);
}
function leavesOf(n){const out=[];(function w(x){x.leaf?out.push(x):x.children.forEach(w)})(n);
    if(!out.length)out.push(n);return out}
