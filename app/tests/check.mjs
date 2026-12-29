/* 架构规则可执行化（7号 §D 基础设施）——node tests/check.mjs
   规则来源：README 原则 + 各机制红线。失败即架构已漂移。 */
import {readFileSync,readdirSync,statSync,existsSync} from 'node:fs';
import {spawnSync} from 'node:child_process';
import {join,dirname} from 'node:path';
import {fileURLToPath} from 'node:url';

const ROOT=join(dirname(fileURLToPath(import.meta.url)),'..','src');
let fails=0;
const fail=m=>{console.error('  ✗ '+m);fails++};
const ok=m=>console.log('  ✓ '+m);

function walk(d,out=[]){
  for(const f of readdirSync(d)){
    const p=join(d,f);
    if(statSync(p).isDirectory())walk(p,out);
    else if(f.endsWith('.js'))out.push(p);
  }
  return out;
}
const files=walk(ROOT);
const src=Object.fromEntries(files.map(p=>[p,readFileSync(p,'utf-8')]));
const all=Object.values(src).join('\n');

console.log('[机制 A] id 单口分配：构造器禁止局部 uid 计数');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    if(/let uid\s*=\s*\d+/.test(s))bad.push(p);
  }
  bad.length?fail('局部 uid 计数残留: '+bad):ok('无局部 uid');
}
console.log('[机制 A] id 唯一性在写档边界断言');
all.includes('assertUniqueIds')?ok('persistence 写边界断言存在'):fail('writeDoc 缺 assertUniqueIds');

console.log('[机制 B] world 单口提交：world.js 内 touch() 只允许出现在 commit() 内');
{
  const s=code3(src[join(ROOT,'world.js')]);
  const lines=s.split('\n');const bad=[];
  let inCommit=false;
  lines.forEach((l,i)=>{
    if(/function commit\(/.test(l))inCommit=true;
    if(inCommit&&/^}/.test(l))inCommit=false;
    if(!inCommit&&/\btouch\(\)/.test(l))bad.push(i+1);
  });
  bad.length?fail('world.js 行外 touch(): '+bad):ok('touch 仅在 commit()');
}

console.log('[机制 C] 存储单拥有者：localStorage 只许 persistence.js 触碰（sync.js 豁免：存令牌/云数据桥接）');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    if(p.endsWith('persistence.js')||p.endsWith('sync.js'))continue;
    /* 切片 2（D-41，2026-12-24）：`paper-local-recovery.js` 是本地恢复快照与编辑草稿的唯一拥有者，
       按 D-41 给它具名豁免；内部全 try/catch 降级，其它前端模块仍不得直接读写 localStorage。 */
    if(p.endsWith('paper-local-recovery.js'))continue;
    /* 切片 5（D-52 / E-14 / T-99 / T-117 / X-20）：
       - paper-live-channel.js：storage 兜底只读写 'lxp.plr.live.' 前缀临时键（写后即删）；
       - reader-page.js：只读 'lxp_token' 令牌键（与 sync.js getToken 同键，用于远程 Bearer），不写 localStorage。 */
    if(p.endsWith('paper-live-channel.js'))continue;
    if(p.endsWith('reader-page.js'))continue;
    if(/localStorage/.test(code3(s)))bad.push(p.split(/[\\/]/).pop());
  }
  bad.length?fail('越权 localStorage: '+bad):ok('存储单拥有者');
}

console.log('[机制 E] chrome 单拥有者：display 写权只在 views.js 的 applyChrome');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    if(p.endsWith('views.js'))continue;
    const code=code3(s);
    if(/getElementById\('(treeSel|outlineD|dctrl|hoverCard|minimap|legend|hint|crumb)'\)[\s\S]{0,80}\.style\.display/.test(code))
      bad.push(p.split(/[\\/]/).pop());
    if(/mm\.style\.display/.test(code))bad.push(p.split(/[\\/]/).pop()+'(mm)');
  }
  bad.length?fail('越权 display: '+bad):ok('chrome 单拥有者');
}

console.log('[机制 D] 拾取契约：pickMeshes.push 的网格必须带 pick 标（静态抽查 push 点）');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    let idx=0;
    while((idx=s.indexOf('pickMeshes.push(',idx))>=0){
      const seg=s.slice(Math.max(0,idx-320),idx+700);
      if(!seg.includes('userData.pick')){bad.push(p.split(/[\\/]/).pop()+':'+s.slice(0,idx).split('\n').length);break}
      idx+=10;
    }
  }
  bad.length?fail('无 pick 契约的注册: '+bad):ok('拾取契约完整');
}

function code3(s){return s.split('\n').filter(l=>!l.trim().startsWith('//')&&!l.trim().startsWith('*')&&!l.trim().startsWith('/*')).join('\n')}
console.log('[机制 F] 选中单口：state.focus/selected/hoverLock 的赋值只许 selection.js 与 state 定义');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    if(p.endsWith('selection.js'))continue;
    const hits=[...code3(s).matchAll(/state\.(focus|selected|hoverLock)\s*=(?!=)/g)];
    if(hits.length)bad.push(p.split(/[\\/]/).pop()+'×'+hits.length);
  }
  bad.length?fail('越权选中写: '+bad):ok('选中单口');
}

console.log('[机制] 死导出检查：导出符号至少被引用一次（跨文件）');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    for(const m of s.matchAll(/export (?:function|const|var|let) ([A-Za-z_$][\w$]*)/g)){
      const name=m[1];
      const pat=new RegExp('\\b'+name+'\\b');
      const others=files.filter(f=>f!==p).some(f=>pat.test(src[f]))
        ||existsSync(join(ROOT,'..','tests'))&&
          readdirSync(join(ROOT,'..','tests')).some(tf=>tf.endsWith('.mjs')&&
            pat.test(readFileSync(join(ROOT,'..','tests',tf),'utf-8')));
      const selfUses=(s.match(new RegExp('\\b'+name+'\\b','g'))||[]).length>1;
      if(!others&&!selfUses)bad.push(name+'@'+p.split(/[\\/]/).pop());
    }
  }
  bad.length?fail('死导出: '+bad):ok('无死导出');
}

console.log('[机制] 退役物黑名单：旧物候/退役状态不得复活');
{
  const bad=[];
  const bans=[
    ['data.js',/phenoKeyOf|n\.ph\s*=|branchStage/,'旧物候派生'],
    ['state.js',/corridorHide|elNodes|labelNodes|branchMeshList|flowLines|tintMats|sharedGeom/,'退役状态字段'],
    ['config.js',/abandoned/,'废弃态色键'],
    ['calendar.js',/allocStateOf|monthTint|effMonthOf/,'分配模式残件'],
    /* 封锁 / 方法冻结（R62–R65、R102）已于 2026-11 整体删除：不得以任何形式复活 */
    ['governance.js',/\beffLock\b|\blockDesc\b|\bzoneFrozen\b/,'封锁判定函数'],
    ['mutations.js',/\bsetLock\b|\bfreezeMethod\w*\b|\bunlockZones\b|\b\w+\.lock\s*=/,'封锁/冻结原语'],
    ['persistence.js',/\bfrozen\b|\bo\.lock\b|\bn\.lock\b/,'封锁/冻结存档字段'],
    ['gov-ui.js',/\blockGate\b|\beffLock\b|\blockDesc\b/,'封锁界面'],
    /* 「断梢」概念已于 2026-11-24 作废（拍板）：未排到日的卡片用空心红环标记，
       判定只在 governance.isDayUnscheduled；旧的文字标记、残桩形态、派生字段、读数不得复活 */
    ['weekview.js',/断梢|brokenTip/,'断梢文字/残桩'],
    ['modules/decomposer.js',/broken-tip|brokenTip|n-dot|\bo\.badge\b/,'断梢残桩 / 闲置红点插槽'],
    ['ui.js',/断梢|\.bare\b/,'断梢文案'],
    ['demo/panels.js',/断梢|isBareLeaf/,'断梢读数'],
    ['data.js',/\bbare\b/,'断梢派生字段'],
    /* 果穗树（2026-11-24 拍板）：树上的状态只问 tree-layout.berryState（红光 = isDayUnscheduled + 逾期），
       建造器不得再自己沿父链找 assignD / assignW */
    ['demo/eztree.js',/effField|isOverdue\(|clearEzBeacons|ezBeacons/,'树上状态私自判定 / 旧红光登记表'],
    /* 木质蒙皮（2026-11-24 拍板）在 app 自己的 demo/wood.js：两头开口的管子、豁口、套筒感都出在库的蒙皮上，
       建造器只向库要骨架（buildSkeleton），不得再回头用它的蒙皮或 Tree 类 */
    ['demo/eztree.js',/createBranchGeometries|createGeometry\(|new Tree\(|lib\/tree\.js|lib\/options\.js/,'库的蒙皮与 Tree 类'],
    ['interact.js',/m\.radius|\.radius\|\|8/,'从未赋值的 node.radius（改用 _r）'],
    /* 背景换成二维油画（2026-11-25 拍板）：env.js 里原来的渐变天穹、星点、太阳贴片撤了，
       画里的星月日由 demo/backdrop.js 那张画自己带。别再在天上挂一套。 */
    ['demo/env.js',/sunSprite|starGeo|starUni|starMat|SphereGeometry\(7200|sunGlowO?/,'旧天穹件（渐变天穹 / 星点 / 太阳贴片）'],
  ];
  for(const[f,pat,label]of bans){
    const s2=code3(src[join(ROOT,f)]||'');
    if(pat.test(s2))bad.push(label+'@'+f);
  }
  bad.length?fail('退役物复活: '+bad):ok('退役物清零');
}

console.log('[机制] HTML 转义单一实现：只有 utils.js 的 escHtml（零依赖的 decomposer 自带一份同规则的）');
{
  /* 按实现特征识别（"replace(...) 里把 & 换成 &amp;"），不按函数名——名字里带 esc 的还有 escStep 之类 */
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    const name=p.split(/[\\/]/).pop();
    if(name==='utils.js'||p.endsWith(join('modules','decomposer.js')))continue;
    if(/replace\([^\n]*&(amp|lt|gt|quot|#39);/.test(code3(s)))bad.push(name);
  }
  bad.length?fail('私设转义函数: '+bad):ok('转义只有 escHtml 一处实现');
}

console.log('[机制] 右下角提示条单一实现：消息按纯文本写入，toast-wrap 只在 toast.js 里创建');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    const name=p.split(/[\\/]/).pop();
    if(name==='toast.js')continue;
    if(/['"]toast-wrap['"]/.test(code3(s)))bad.push(name);
  }
  bad.length?fail('重复的提示条实现: '+bad):ok('提示条只有 toast.js 一处实现');
}

console.log('[机制] 写收口：touch() 只许出现在 mutations.js 与 world.js——界面一律走写原语');
  /* 界面直接改字段再调 touch() 的写法：不进撤销栈（Ctrl+Z 会撤掉更早的别的操作），也不过终态只读。
     此前 today / weekview / planner / gov-ui 共 16 处这样写。 */
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    const name=p.split(/[\\/]/).pop();
    if(name==='mutations.js'||name==='world.js')continue;
    if(/\btouch\(\)/.test(code3(s)))bad.push(name);
    else if(/import\s*\{[^}]*\btouch\b[^}]*\}\s*from\s*'\.\/mutations\.js'/.test(code3(s)))bad.push(name+'(import)');
  }
  bad.length?fail('界面旁路写数据: '+bad):ok('写入全部经变更服务');
}

console.log('[机制] 导入图闭合：所有相对导入存在');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    for(const m of s.matchAll(/from '(\.[^']+)'/g)){
      const t=join(dirname(p),m[1]);
      if(!existsSync(t))bad.push(m[1]+'@'+p.split(/[\\/]/).pop());
    }
  }
  bad.length?fail('断链: '+bad):ok('导入图闭合');
}

console.log('[机制] 跨页共享的查看状态 period.js：哪个文件调了它的导出，那个文件的 import 里就得有（2026-12-01）');
{
  /* 今日页日条上点别的日子：today.js 调了 setDay(dk)，import 里却没有——一点就 ReferenceError，
     「日视角切换」整个功能坏了没人发现：单测不导入这些只浏览器用的文件，node --check 也只查语法。
     这里把 period.js 的每个导出逐个查一遍：调用处（不是属性访问、本文件也没定义同名函数）必须在 import 里 */
  const names=[...(src[join(ROOT,'period.js')]||'').matchAll(/export function (\w+)/g)].map(m=>m[1]);
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    if(p===join(ROOT,'period.js'))continue;
    const code=s.replace(/\/\*[\s\S]*?\*\//g,'').replace(/(^|[^:])\/\/.*$/gm,'$1');
    const imp=[...code.matchAll(/import\s*\{([^}]*)\}\s*from\s*'[^']*period\.js'/g)]
      .flatMap(m=>m[1].split(',').map(x=>x.trim().split(/\s+as\s+/).pop()).filter(Boolean));
    for(const n of names){
      if(!new RegExp('(?<![\\.\\w$])'+n+'\\(').test(code))continue;
      if(imp.includes(n)||new RegExp('function\\s+'+n+'\\s*\\(').test(code))continue;
      bad.push(n+'@'+p.split(/[\\/]/).pop());
    }
  }
  bad.length?fail('用了没导入: '+bad):ok(names.length+' 个导出，用到的都导入了');
}

console.log('[机制] 模块间通信用 store 事件：不用字符串注册表，也不拿 window 上的自定义事件当总线');
{
  const bad=[];
  for(const[p,s]of Object.entries(src)){
    const name=p.split(/[\\/]/).pop();
    if(/\bhub(Call|Register)\b|from\s*'\.\.?\/hub\.js'/.test(code3(s)))bad.push(name+'(hub)');
    if(/new CustomEvent\(/.test(code3(s)))bad.push(name+'(CustomEvent)');
    if(/addEventListener\(\s*['"](deco-|lxp-)/.test(code3(s)))bad.push(name+'(dom event bus)');
  }
  bad.length?fail('隐式事件通道: '+bad):ok('事件只走 store');
}

console.log('[机制] 每个源文件都能被解析（语法检查）');
{
  /* 单测只导入纯逻辑模块：只浏览器用到的文件（router / loop / today …）出了语法错误，单测照样全绿，
     而页面已经起不来了。这里对每个文件跑一次 node --check。 */
  /* 一个子进程里解析全部文件（逐文件起 node --check 要 66 次进程启动，7 秒多）。 */
  const bad=[];
  {
    const program =
      "const vm=require('node:vm'),fs=require('node:fs');let bad=0;" +
      "for(const f of process.argv.slice(1)){try{new vm.SourceTextModule(fs.readFileSync(f,'utf8'),{identifier:f})}" +
      "catch(e){bad++;console.log(f+' :: '+String(e&&e.message).split('\\n')[0])}}" +
      "process.exit(bad?1:0);";
    const r = spawnSync(process.execPath, ['--experimental-vm-modules', '--no-warnings', '-e', program, '--', ...files], { encoding: 'utf8' });
    if (r.status !== 0) for (const line of String(r.stdout || '').split('\n').filter(Boolean))
      bad.push(line.replace(/^.*[\\/]/, ''));
    if (r.error || (r.status !== 0 && !bad.length)) bad.push('语法检查进程失败: ' + String(r.stderr || r.error || '').split('\n')[0]);
  }
  bad.length?fail('语法错误: '+bad):ok(files.length+' 个文件全部可解析');
}

console.log('[机制] 外壳入口常驻：样式表不得再把视图导航 / 工具菜单整块藏死（2026-11-24 第一批修正）');
{
  /* 原先 #dockZone,#dock{display:none!important} 把备份 / 导入 / 帮助·图例 / 视角回正 / 撤销重做
     一起藏没了，#brandNav 平时 opacity:0——入口只剩"悬停左上角胶囊"一条路。
     现在导航常驻在胶囊右侧，工具收进右上 ⋯ 下拉（#dock.show 才展开），底部一条提示。
     导航的悬停回落只许写在窄窗口的 @media 里。 */
  let css='',html='';
  try{
    css=readFileSync(join(ROOT,'chrome.css'),'utf8').replace(/\r\n/g,'\n');
    html=readFileSync(join(ROOT,'..','index.html'),'utf8');
  }catch(e){}
  const bad=[],parts=css.split('@media (max-width:760px)');
  if(/#dock[^{]*\{[^}]*display\s*:\s*none\s*!important/i.test(css))bad.push('#dock 被 !important 藏死');
  if(parts.length!==2)bad.push('缺少窄窗口的导航悬停回落 @media (max-width:760px)');
  else if(/#brandNav\{[^}]*opacity\s*:\s*0/.test(parts[0]))bad.push('#brandNav 平时不可见');
  if(!/#dock\.show\{display:flex\}/.test(css))bad.push('#dock.show 展开规则缺失');
  const router=code3(src[join(ROOT,'router.js')]||'');
  for(const id of ['toolToggle','dock','hintBar']){
    if(!new RegExp('id="'+id+'"').test(html))bad.push('index.html 缺 #'+id);
    else if(!new RegExp('\\b'+id+':\\[').test(router))bad.push('#'+id+' 没进 applyChrome 注册表');
  }
  if(/id="dockZone"/.test(html))bad.push('#dockZone 残留');
  bad.length?fail('外壳入口: '+bad):ok('导航常驻 · 工具菜单 / 提示条在注册表里');
}

console.log('[机制] 岛与背景的造景可复现：造景模块不许用 Math.random（2026-11-25）');
{
  /* 岛上的散布全部走各自的种子（mulberry32，或建造器里那条顺序固定的随机序列）：
     同一份数据每次建出来的岛一模一样，截图对比和回归取样才有意义。
     2026-11-25 给岛加的几块（水、小生命、岛体补完、公用效果件）各自带种子，列在这里一并看住。
       同日背景换成油画：三张画的全盘随机数都在 backdrop-model 里按种子取完（笔触的位置沿用 demo 那张的序列，画法是厚涂），
      env.js 原先唯一的 Math.random 是星点，已经删掉——一并看住。
      2026-11-26 下缘那条二维水面层整个去掉了（用户：最底部的水面不需要），画布的云海自己铺到屏底。
      2026-11-27 世界页的云换成二维云团（demo/clouds-model.js 摆位、clouds-paint.js 落笔、clouds.js 贴到屏幕上），一并看住。
      2026-11-28 岛的调色板 demo/island-palette.js（只放颜色，也看住）。
      2026-11-29 岛底老根的布局 demo/roots-model.js（纯计算，随机数按每一遍的种子取）。
      2026-12-01 今日页 today.js：小岛上的落果和落叶堆是带含义的造景（哪条任务超时、欠了多少）——
      落果原先用 Math.random 现算，清单每重渲染一次整组果子重新随机一遍，勾一个子项果子就挪一下。现在按任务 id 做种子；
         同日落叶堆的布局抽成 demo/leaf-pile-model.js（纯计算，随机数由调用方按欠账清单做种子传进来）。
      2026-12-06 落果的摆位抽成 demo/fruit-layout.js（纯计算，每颗果的随机数按任务 id 做种子）。 */
  const scope=['island.js','demo/floatingIsland.js','demo/island-fx.js','demo/island-life.js','demo/island-life-model.js','demo/island-water.js','demo/island-body.js',
    'demo/env.js','demo/backdrop-model.js','demo/backdrop-paint.js','demo/backdrop-ink.js','demo/backdrop-worker.js','demo/backdrop.js',
    'demo/clouds-model.js','demo/clouds-paint.js','demo/clouds.js','demo/island-palette.js','demo/roots-model.js','demo/leaf-pile-model.js','demo/stream-model.js',
    'demo/fruit-layout.js','today.js'];
  const bad=[];
  for(const f of scope){
    const s=src[join(ROOT,f)];
    if(s===undefined){bad.push(f+'（找不到）');continue}
    if(/Math\.random\s*\(/.test(s))bad.push(f);
  }
  bad.length?fail("岛与背景的造景用了 Math.random: "+bad):ok(scope.length+" 个造景模块都按种子走");
}

console.log(fails?`\n✗ ${fails} 项架构规则失败`:'\n✓ 架构规则全部通过');
process.exit(fails?1:0);
