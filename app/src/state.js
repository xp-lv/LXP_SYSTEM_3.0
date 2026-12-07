/* 跨模块共享的可变状态与注册表。
   基本类型一律挂在 state 对象上——模块导入的是绑定，原地修改才全局可见。 */
export const state={
  mode:'tree',                 // 'tree' | 'planet'
  view:'world',                // 应用视图：'world' | 'plan' | 'week' | 'today'
  renderPaused:false,          // plan/week 全屏时挂起 3D 渲染（省 GPU）
  hovered:null,selected:null,hoverLock:null,focus:null,
  /* 鼠标位置与“是否在 3D 画布上”（interact.js 写）：悬停卡跟着它走；不在画布上就不拾取 */
  pointer:{x:-1,y:-1,on:false},
  lockPt:null,                  // 点选落点：选中的那张卡固定在这里（selection.setHoverLock 写）
  planetRoot:null,planetT:1,planetViewR:520,savedPose:null,
  timeOverride:null,           // 昼夜预览时刻（null=跟随系统时间）
  demoEnv:false,demoPreset:'day'   // demo 环境层接管天光后，实时钟天光挂起
};
export const DAY={name:'',glyph:''};
export const data={root:null,taskLevels:4};   // main.js 装配时填充
/* 全局日程池（临时任务 lvl='temp'，不进任务树）：world.initWorld 载入时填充 */
data.temps=[];
/* 日容量设置（weekday 小时数 / weekend 小时数），周画布点改 */
data.caps=null;
/* 果园：已完成归档的树记录 {id,title,domainName,color,archivedAt,tree(plain)}（§四/§3.4） */
data.orchard=null;
/* 执行区状态（05.6 v10）：{items:[{nodeId,startedAt,decomposed,page}],collapsed}
   ——入档字段（随文档同步服务器，多设备一致）；world.initWorld 载入时填充 */
data.exec=null;


export const pickMeshes=[];
/* 果穗树的果（点云，不是网格）：{p:Vector3 世界坐标,node,r:世界半径,hit}。tree.js 建树时登记、
   disposeTree 清空；interact.pickBerry 按屏幕空间最近点判定，命中优先于枝条网格 */
export const berryPick=[];
export const planetPick=[],planetNodes=[];
