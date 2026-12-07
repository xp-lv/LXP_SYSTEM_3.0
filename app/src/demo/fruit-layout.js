/* ================= 落果的摆位（2026-12-06，纯计算、有单测）==================
   今日页小岛上的落果 = 本周超时的任务。这里只算「每颗果放在哪」，today.js 拿着结果去建网格。
   不依赖 three、不碰 DOM；坐标是世界单位（卫星岛 1 个岛单位约 41）。每颗果的随机数按任务 id 做种子
   （2026-12-01：同一条任务每次都落在同一处）。

   原先：离树轴 10–26 的一圈里按 id 撒开，果子之间不做避让。周树有大有小——树干贴地的外扩加根趾，
   树高 160 时伸到离树轴 19、树高 320（今日页的上限）时到 49：小树的果贴在根上，大树的 40 颗果整颗埋在树根里
   （用户 2026-12-06：落果会卡进树根）；果与果之间也不让，40 颗里有 189 对互相插进去。
   现在用槽位表：
   · 槽位：绕树轴铺一张固定的六角格子，只留石圈内壁以内的点。格子只跟岛的大小有关——不随果子增减、不随树变
   · 认槽：每颗果按自己的 id 取一个偏好的槽，按 id 从小到大放；这个槽放不下（离树根太近、被先来的果占了、
     压着落叶堆或花丛）就顺着格子往后找下一个能放的。先来的先挑、后来的让：别的果子增减，只要自己那个槽
     没被占就不挪
   · 能放：离树轴不小于「树根脚印 + 果半径 + 余量」，离石圈内壁不小于「果半径 + 余量」，不在要让开的圆地里
   · 果与果：相邻两个槽的中心距是 pitch，各在自己槽里随机挪一点（不超过抖动半径）；间距按两颗最大的果留足
   一颗都放不下（树根把草坪占满；现实中到不了）就退一步：只要求这个槽空着；再不行就硬放在偏好的槽上——
   果子叠在一起，也比一颗超时的任务在岛上找不到强 */
import { mulberry32 } from '../utils.js';

const R_MIN = 6, R_MAX = 9;          /* 果的半径：6 + 随机 3（原先的大小，照旧） */
const PITCH = 25;                    /* 槽位间距：两颗最大的果（半径和 18）之间还留 3 以上 */
const JITTER = 2;                    /* 在槽里随机挪的半径上限：25 − 2×2 − 18 = 3 */
const ROOT_GAP = 4, WALL_GAP = 6;    /* 离树根脚印、石圈内壁另外再留的余量 */

/* 槽位表：六角格子（行距 pitch·√3/2，隔行错开半格），绕原点转一个固定的角度（别和心形田的对称轴对齐），
   只留半径 lim 以内的点。按行排：下标相邻的点在地上也相邻，顺着往后找就是挪到隔壁 */
function fruitSlots(lim) {
  const out = [], ROT = 0.412, c = Math.cos(ROT), s = Math.sin(ROT), row = PITCH * Math.sqrt(3) / 2;
  const nj = Math.ceil(lim / row) + 1, ni = Math.ceil(lim / PITCH) + 1;
  for (let j = -nj; j <= nj; j++) for (let i = -ni; i <= ni; i++) {
    const u = (i + (j & 1 ? 0.5 : 0)) * PITCH, v = j * row;
    const x = u * c - v * s, z = u * s + v * c, d = Math.hypot(x, z);
    if (d <= lim) out.push({ x, z, d });
  }
  return out;
}

/**
 * @param {Array<{id:number}>} list 落果对应的任务
 * @param {object} o
 *   axis:{x,z}      树轴（世界坐标）
 *   rootR:number    树干贴地的脚印半径（世界单位）；0 = 岛上没有树
 *   innerR:number   石圈内壁离树轴多远（按圆算）
 *   avoid:[{x,z,r}] 要让开的圆地（落叶堆、源头潭、花丛……），世界坐标，r 不含果半径
 *   seedOf(id)      这颗果的随机数种子
 * @returns {Array<{id:number,x:number,z:number,r:number}>} 与 list 同序；r = 果的半径
 */
export function planFruits(list, o) {
  const axis = o.axis, rootR = o.rootR || 0, innerR = o.innerR || 0, avoid = o.avoid || [];
  const slots = fruitSlots(innerR - R_MIN - WALL_GAP), n = slots.length;
  const taken = new Array(n).fill(false), placed = new Map();
  list.map(f => f.id).sort((a, b) => a - b).forEach(id => {
    const rnd = mulberry32(o.seedOf(id)), r = R_MIN + rnd() * (R_MAX - R_MIN);
    let s = -1;
    if (n) {
      const pref = Math.floor(rnd() * n);
      const fits = q => q.d >= rootR + r + ROOT_GAP && q.d + r + WALL_GAP <= innerR &&
        !avoid.some(a => Math.hypot(axis.x + q.x - a.x, axis.z + q.z - a.z) < a.r + r);
      for (let k = 0; k < n && s < 0; k++) { const q = (pref + k) % n; if (!taken[q] && fits(slots[q])) s = q; }
      for (let k = 0; k < n && s < 0; k++) { const q = (pref + k) % n; if (!taken[q]) s = q; }
      if (s < 0) s = pref;
      taken[s] = true;
    }
    const q = slots[s] || { x: 0, z: 0 }, ja = rnd() * Math.PI * 2, jr = JITTER * Math.sqrt(rnd());
    placed.set(id, { id, x: axis.x + q.x + Math.cos(ja) * jr, z: axis.z + q.z + Math.sin(ja) * jr, r });
  });
  return list.map(f => placed.get(f.id));
}
