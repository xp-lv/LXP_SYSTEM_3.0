# ascii-sharks vendored 补丁说明

上游：github.com/stackedlol/ascii-sharks（MIT，commit a0074c1）
产物：`../ascii-sharks.esm.js`（esbuild --bundle --format=esm --minify 自 src/index.ts）

本目录保存打完补丁的源文件（相对上游 vanilla 的全部改动，重建时以此为基准）。
注意 `index.ts / math.ts / react.tsx` 未改动，不在本目录；重建时用上游原文件 +
替换本目录四个文件即可。

## 补丁清单（按引入时间）

### 初始配色/交互补丁（会话早前）
- `species.ts / world.ts / engine.ts`：海雾灰蓝单色调色板（DOT_RGB/ACCENTS/tint）、
  指针监听收窄到画布
- `renderer.ts`：
  - 网格列密度宿主可调 `__sharkCols`（默认 240，cw clamp 5..12）
  - 鲨鱼皮闪光宿主可关 `__sharkShimmer`（应用侧固定 false）
  - 热雾颜色改海沫蓝/灰蓝（原为橙红）
  - 鱼群按 40% 格高渲染

### 重建注意（2026-11-10 教训）
- renderer.ts 的四处「初始配色/交互补丁」必须全部在场（尤其 __sharkCols 细网格：默认 240、clamp 5..12；
  漏掉会让字形放大一倍、鲨鱼字符数剩 1/4——曾被误判为「无损」）。
- 重建后必须对照 git 中上一版 bundle 的公式/常量做 grep 校验，并跑 assets/ocean-ab.html 逐像素 A/B。

### 性能补丁（2026-11-10，无损）
- `renderer.ts` **差分渲染**：原实现每帧全屏 `drawImage(bg)` 回贴静态底图——
  把整张纹理标脏（每帧多 MB 上传 + 全屏重合成），实测在应用页占 ~32ms/帧。
  改为：先算本帧会绘制哪些格（鲨鱼/尾流/热雾/鱼），仅对上一帧画过的格
  （外扩 1 格防字形溢出）按行段合并回贴底图，再跑原有绘制通道。
  画面逐帧逐像素与全量重绘一致（assets/ocean-ab.html 260+60 帧字节级比对零差异）。
  实测：宏观页 18fps→55fps，月度→50fps，周度→56fps。
- 宿主开关：`__sharkDiff=false` 可退回全屏回贴路径（A/B 与回归用）。
- 首帧/resize 时自动全刷（diffReady 标记）。

### 可见带渲染（2026-11-12，严格无损）
- renderer.ts 新增 `setBand(y0,y1)`：只渲染画布可见行带（两屏池塘静止时只有一屏可见）；
  带变化时整带重刷，平移期间宿主置全量——屏幕像素严格不变。
- 实测：全量 50.2ms/帧 → 可见带 21.6ms/帧（−57%）；A/B 三场景（船域带/码头域带/全量）
  可见区逐像素零差异（assets/ocean-band-ab.html）。
- 宿主：ocean.js 每帧由 `__oceanAnim`/`__oceanTy` 计算带；router.moveOceanCamera 盖章平移窗口。

### 段级空间索引（2026-11-12，严格无损）
- sampleShark 的最近段搜索：先用上一采样的获胜段作 hint 求出紧下界，再按组 AABB
  （5 组×4 段）与单段 AABB 双重剪枝；剪枝条件用严格 `>`（保留平局候选），
  平局按原索引序裁决——结果与原左→右全扫描逐位一致。
- 实测（基准页）：可见带模式 35.5 → 21.1ms/帧（−41%）；全量 43.8 → 39.4ms/帧。
- A/B：新旧 bundle 同世界同帧序 40 帧逐帧全画布零差异（assets/ocean-spatial-ab.html）。

## 相关文件
- `app/src/ocean.js`：装配（World 阵容、IntersectionObserver 暂停、饿死兜底）
- `app/assets/ocean-bench.html`：渲染成本基准页
- `app/assets/ocean-ab.html`：新旧路径逐像素 A/B 验证页
