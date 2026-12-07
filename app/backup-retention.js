/**
 * backup-retention.js · 滚动备份的分级保留（纯函数；server.js 与 attachments-store.js 共用）
 * ------------------------------------------------------------
 * 此前是"只留最近 20 份"。备份是按次产生的，所以保留窗口的长短与编辑频率成反比：
 * 一次密集编辑会话就能把几天的历史全部挤掉——而真正需要回溯的恰恰是"几个小时 / 几天前误删了什么"。
 *
 * 现在按时间分级（文件名里的 ISO 时间戳就是排序键）：
 *   · 最近 keepRecent 份：全留（缺省 20）
 *   · 更早的：每天只留当天最后一份，保留 keepDays 天（缺省 30）
 *   · 再更早的：每周只留当周最后一份，保留 keepWeeks 周（缺省 12）
 *
 * pruneBackups(names, opts) → 返回应当删除的文件名。names 须按时间升序（ISO 戳的字典序即时间序）。
 * 名字里认不出时间戳的文件一律不动（ conservative：那不是本策略产生的文件）。
 */

/** 该日期所在周的周一（UTC），作为"周"的键；不受年边界影响 */
function weekStartOf(day) {
  const t = Date.parse(day + 'T00:00:00Z');
  if (!isFinite(t)) return null;
  const dow = (new Date(t).getUTCDay() + 6) % 7;          // 周一=0 … 周日=6
  return new Date(t - dow * 86400000).toISOString().slice(0, 10);
}
function dayOf(name) {
  const m = /(\d{4}-\d{2}-\d{2})T\d{2}-\d{2}-\d{2}/.exec(String(name));
  return m ? m[1] : null;
}

/**
 * @param {string[]} names 按时间升序的备份文件名
 * @param {{keepRecent?:number, keepDays?:number, keepWeeks?:number}} [opts]
 * @returns {string[]} 应删除的文件名（保持升序）
 */
export function pruneBackups(names, opts) {
  const o = opts || {};
  const keepRecent = Math.max(0, o.keepRecent != null ? o.keepRecent : 20);
  const keepDays = Math.max(0, o.keepDays != null ? o.keepDays : 30);
  const keepWeeks = Math.max(0, o.keepWeeks != null ? o.keepWeeks : 12);
  const keep = new Set();
  const daysKept = new Set(), weeksKept = new Set();
  let lastDay = null, lastWeek = null;
  /* 从新到旧走：每个"日 / 周"最先遇到的文件就是那一天 / 那一周的最后一份 */
  for (let i = names.length - 1; i >= 0; i--) {
    const name = names[i];
    const rank = names.length - 1 - i;                    // 0 = 最新
    const day = dayOf(name);
    if (day == null) { keep.add(name); continue; }        // 认不出时间：不动
    if (rank < keepRecent) { keep.add(name); }
    else {
      const week = weekStartOf(day);
      const firstOfDay = day !== lastDay, firstOfWeek = week !== lastWeek;
      if (firstOfDay && daysKept.size < keepDays) { daysKept.add(day); keep.add(name); }
      else if (firstOfWeek && weeksKept.size < keepWeeks) { weeksKept.add(week); keep.add(name); }
    }
    lastDay = day; lastWeek = weekStartOf(day);
  }
  return names.filter(function (n) { return !keep.has(n); });
}
