/**
 * Rewards 等级 → 每日网页搜索额度
 *
 * 数据来源：https://rewards.bing.com/welcome 的官方等级对照表
 *   「Bing search: Daily points limit (3 points per search)」
 *     会员（Member）      15 分 / 天  → 5 次
 *     银牌会员（Silver）  30 分 / 天  → 10 次
 *     金牌会员（Gold）    60 分 / 天  → 20 次
 *   FAQ 原文：「Gold members can earn points for up to 20 searches per day.
 *             Silver members … up to 10 searches per day, and regular members
 *             … up to 5 searches per day.」
 *
 * 注意：这是**新版三级徽章**（会员 / 银牌 / 金牌）的额度。
 * 旧的中国区「1 级 / 2 级」页面写的是电脑端 30 / 90 分 + 移动端 60 分，
 * 那是分级改版前的口径；账号上显示的是新版徽章，所以按上面这张表算。
 * 每次有效搜索固定 3 分，电脑端和手机端**共用同一个每日上限**。
 */

/** 每次有效搜索的积分 */
export const POINTS_PER_SEARCH = 3;

/**
 * @param {string|null|undefined} level 徽章文案，例如「金牌会员」「银牌会员」「会员」「Gold」
 * @returns {{level:string, points:number, searches:number, tier:'gold'|'silver'|'member'}}
 */
export function searchCapFor(level) {
  const raw = String(level || '').trim();
  const s = raw.toLowerCase();

  if (/金牌|gold/.test(s)) {
    return { level: raw || '金牌会员', points: 60, searches: 20, tier: 'gold' };
  }
  if (/银牌|silver/.test(s)) {
    return { level: raw || '银牌会员', points: 30, searches: 10, tier: 'silver' };
  }
  return { level: raw || '会员', points: 15, searches: 5, tier: 'member' };
}

/**
 * 全天的搜索次数安全上限。
 *
 * 为什么需要它：`search.maxSearches` 只限制**单次运行**，而后台自动补跑一天最多
 * 会把一个账号拉起 3 次 —— 理论上一整天可以对同一个账号搜 120 次。
 * 那既没有意义（额度早就满了），也是不必要的风控暴露。
 *
 * 取值：额度的 2 倍（留出「搜索没被计入 / 延迟入账」的余量），金牌 40 次、
 * 银牌 20 次、会员 10 次；下限 12 次，避免低等级账号被卡得太死。
 *
 * @param {string} level 徽章文案
 * @returns {number} 全天允许的最大搜索次数
 */
export function dailySearchLimitFor(level) {
  const cap = searchCapFor(level);
  return Math.max(12, cap.searches * 2);
}

/**
 * 依据「今天已经靠搜索拿到多少分」推算还要搜几次
 * @param {string} level
 * @param {number} gained 今天搜索阶段已确认的积分（可为 0）
 * @returns {{cap:object, earned:number, remain:number}} remain=还需搜索次数（可能为 0）
 */
export function planSearch(level, gained = 0) {
  const cap = searchCapFor(level);
  const earned = Math.max(0, Number(gained) || 0);
  const remain = Math.max(0, Math.ceil((cap.points - earned) / POINTS_PER_SEARCH));
  return { cap, earned, remain };
}
