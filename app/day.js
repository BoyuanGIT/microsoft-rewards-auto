/**
 * 「今天做完了没有」—— 本项目唯一的判定入口（领域层，纯函数，不碰 IO）
 *
 * 为什么要把判定单独抽出来：
 *   以前这个判断分散在四个写入口（runner 收尾、runner 失败收尾、lightVerify、
 *   服务器刷新）和三个读入口（server.buildStatus、autopilot.accountState、
 *   通知汇总）里，每一处都自己写一遍 `tp.verified && tp.verified.search === true`。
 *   结果是：同一个账号在不同页面上显示的「今日状态」可以不一样，而且每加一个
 *   要核验的维度（比如每日活动也要回读确认），就得改七处 —— 漏一处就是 bug。
 *
 * 核心设计：把「完成」从一个布尔值升级成**三态**。
 *
 *     done     所有该做的项都有权威读数，且都做完了
 *     pending  有明确证据表明还没做完（读数可信，确实差东西）
 *     unknown  读不到权威读数 —— 既不能说做完了，也不能说没做完
 *
 * 用户投诉的「界面显示已完成、其实搜索没做完」，根因就是以前只有布尔值：
 * 「没读到明细」被硬塞进 true 里，因为 false 会触发无穷重跑。三态把这个
 * 说不清的情况单独表达出来，后台据此做**一次轻量复核**，而不是直接信以为真。
 *
 * 每个检查项自身的状态也用状态机表达，而不是布尔：
 *
 *     ok       拿到了权威读数（积分明细 / 任务清单本身），met 可信
 *     weak     只有弱读数（仪表盘的额度卡片），能提示「看起来满了」，但不足以判定完成
 *     missing  这次没读到
 *     off      用户在设置里关掉了这项
 *     skip     当前不适用（未登录等）
 *
 * 于是 `state` 的推导规则只有一句：有 pending → pending；否则有说不清的 → unknown；
 * 否则 done。没有任何地方再需要特判「标了完成但没核验」这种自相矛盾的状态。
 */
import { POINTS_PER_SEARCH } from './levels.js';
import { matchesSkip } from './taskmatch.js';

/** 三态取值（字符串常量，便于日志与状态文件里直接看） */
export const DAY_STATE = { DONE: 'done', PENDING: 'pending', UNKNOWN: 'unknown' };

/** 参与判定的检查项，顺序即界面/通知里的展示顺序 */
export const CHECK_KEYS = ['search', 'dailyset', 'daily'];

/** 仪表盘任务里天生无法当天自动完成的类型（算进未完成会让软件整天白跑） */
const NON_AUTO_TASK_KINDS = new Set(['reward-goal', 'search-streak', 'mobile-app']);

/** 「需在桌面/手机/移动应用内完成」这类文案，网页端做不了 */
const APP_ONLY = /需.*(桌面|手机|移动).*应用/;

/**
 * 日常任务（/earn 页的「更多活动」）里能否在网页端自动完成
 * @param {object} t
 */
function isAutoDailyTask(t) {
  if (!t || t.done) return false;
  if (t.kind === 'referral' || t.kind === 'edge' || t.kind === 'app') return false;
  const href = String(t.href || '');
  // microsoft-edge:// 这类协议链接需要浏览器外壳里的浮层，后台跑不了
  if (href && !/^https?:\/\//i.test(href)) return false;
  if (APP_ONLY.test(String(t.title || ''))) return false;
  return true;
}

/* ---------------- 各检查项 ---------------- */

/**
 * 搜索额度。
 *
 * 权威来源只有一个：「积分赚取」页 → 点「积分明细」→ 右栏「今天的活动」里的
 * 「必应搜索 x/y」。x 是今天已得的分，y 是本账号今日上限，微软自己算好的。
 * 读不到时退回仪表盘额度卡片（很多账号现在压根没有那张卡），但卡片只是弱证据。
 */
function searchCheck(obs, cfg) {
  if (cfg?.search?.enabled === false) return { key: 'search', status: 'off', met: true };

  const panel = obs.search;
  const cap = Number(panel?.cap);
  if (panel && Number.isFinite(cap) && cap > 0) {
    const earned = Math.max(0, Number(panel.earned) || 0);
    const met = earned >= cap;
    return {
      key: 'search',
      status: 'ok',
      met,
      earned,
      cap,
      remain: met ? 0 : Math.ceil((cap - earned) / POINTS_PER_SEARCH),
      detail: `${earned}/${cap} 分`,
      issues: met ? [] : [`搜索还剩 ${Math.ceil((cap - earned) / POINTS_PER_SEARCH)} 次（${earned}/${cap} 分）`],
    };
  }

  const card = (obs.quota || []).find((it) => it && it.kind === 'search');
  if (card && Number(card.total) > 0) {
    const done = Math.max(0, Number(card.done) || 0);
    const total = Number(card.total) || 0;
    const met = Number(card.remaining) <= 0;
    return {
      key: 'search',
      status: 'weak',
      met,
      done,
      total,
      detail: `${done}/${total} 次（额度卡片）`,
      issues: met ? [] : [`搜索还剩 ${Math.max(0, total - done)} 次（${done}/${total}）`],
    };
  }

  return {
    key: 'search',
    status: 'missing',
    met: false,
    detail: '没读到「积分明细」',
    issues: ['搜索进度未确认（没读到「积分明细」）'],
  };
}

/** 「永不执行」清单（全局，存在 settings.tasks.skipTasks） */
function skipList(cfg) {
  const list = cfg && cfg.tasks && cfg.tasks.skipTasks;
  return Array.isArray(list) ? list : [];
}

/** 每日活动：仪表盘 #dailyset + 新手引导 */
function dailysetCheck(obs, cfg) {
  if (cfg?.tasks?.enabled === false) return { key: 'dailyset', status: 'off', met: true };

  const list = obs.dailysetTasks;
  if (!Array.isArray(list)) {
    return { key: 'dailyset', status: 'missing', met: false, detail: '本次没读今日任务', issues: [] };
  }

  const skips = skipList(cfg);
  const pending = list
    .filter((t) => t && !t.done)
    .filter((t) => !NON_AUTO_TASK_KINDS.has(t.kind))
    .filter((t) => !APP_ONLY.test(String(t.text || t.title || '')))
    /* 用户明确「永不执行」的卡不参与判定：否则它会永远挂在未完成里，软件整天补跑 */
    .filter((t) => !matchesSkip(t.title || t.text, skips));

  const issues = pending.map((t) => `每日活动：${t.title}`);

  /*
   * 额度卡片上的「活动 x/y」是另一把尺：卡片解析漏掉某项时，这里还能兜住。
   * 只有活动任务本身没报出待办时才补这一条，避免重复计数。
   */
  if (!pending.length) {
    for (const it of obs.quota || []) {
      if (it && it.kind === 'activity' && Number(it.remaining) > 0) {
        issues.push(`每日活动 ${it.done}/${it.total}`);
      }
    }
  }

  return {
    key: 'dailyset',
    status: 'ok',
    met: issues.length === 0,
    pending: pending.map((t) => String(t.title || '')).slice(0, 8),
    detail: issues.length ? `还有 ${issues.length} 项` : '已完成',
    issues,
  };
}

/** 日常任务：/earn 页的清单（使用搜索栏、每日箴言、拼图…） */
function dailyCheck(obs, cfg) {
  if (cfg?.tasks?.enabled === false) return { key: 'daily', status: 'off', met: true };

  const list = obs.dailyTasks;
  if (!Array.isArray(list)) {
    return { key: 'daily', status: 'missing', met: false, detail: '本次没读日常任务', issues: [] };
  }

  const skips = skipList(cfg);
  const pending = list
    .filter((t) => t && isAutoDailyTask(t))
    .filter((t) => !matchesSkip(t.title, skips));
  return {
    key: 'daily',
    status: 'ok',
    met: pending.length === 0,
    pending: pending.map((t) => String(t.title || '')).slice(0, 8),
    detail: pending.length ? `还有 ${pending.length} 项` : '已完成',
    issues: pending.map((t) => `日常任务：${t.title}`),
  };
}

const EVALUATORS = { search: searchCheck, dailyset: dailysetCheck, daily: dailyCheck };

/**
 * 判定「今天该做的都做了吗」。
 *
 * @param {object} p
 * @param {object} [p.cfg] 生效配置（判断某项是否被用户关闭）
 * @param {object} p.observation 本次观测到的原始读数：
 *   { scope?: string[], search?: {earned,cap}|null, quota?: Array,
 *     dailysetTasks?: Array, dailyTasks?: Array, at?: string, source?: string }
 *   scope 表示本次**真的读了**哪几项。不在 scope 里的项沿用 prev 的结论 ——
 *   轻量核验只读明细，不能因为「没读任务」就把昨天已经确认的任务判成未确认。
 *   **空数组表示这次什么都没读到**（例如刷新时明细没展开、未登录），
 *   此时全部沿用上次结论：只读动作不产出「否证」，不能靠一次读失败就把
 *   已经确认做满的搜索降级成「待核验」。
 * @param {object} [p.prev] 上一次的判定结果（{checks}），用于合并未覆盖的项
 * @returns {{state:string, checks:object, issues:string[], unverified:string[],
 *   autoPending:number, at:string, source:string|null}}
 */
export function resolveDay({ cfg, observation, prev } = {}) {
  const obs = observation || {};
  const scope = Array.isArray(obs.scope) ? obs.scope : CHECK_KEYS.slice();
  const prevChecks = (prev && prev.checks) || {};

  const checks = {};
  for (const key of CHECK_KEYS) {
    if (scope.includes(key)) {
      checks[key] = EVALUATORS[key](obs, cfg);
      continue;
    }
    // 本次没读这一项：沿用上次结论；没有上次结论就是「说不清」
    checks[key] = prevChecks[key]
      ? { ...prevChecks[key], carried: true }
      : { key, status: 'missing', met: false, detail: '本次未读取', issues: [], carried: true };
  }

  const issues = [];
  const unverified = [];
  let hasPending = false;
  let autoPending = 0;

  for (const key of CHECK_KEYS) {
    const c = checks[key];
    if (!c || c.status === 'off' || c.status === 'skip') continue;

    if (c.status === 'ok') {
      if (!c.met) {
        hasPending = true;
        issues.push(...(c.issues || []));
        if (key !== 'search') autoPending += c.pending ? c.pending.length : 1;
      }
      continue;
    }

    if (c.status === 'weak') {
      if (!c.met) {
        hasPending = true;
        issues.push(...(c.issues || []));
        continue;
      }
      // 弱读数说「满了」，但没有权威读数背书 —— 只能算说不清，不能算完成
      unverified.push(key);
      continue;
    }

    // missing
    unverified.push(key);
    // 本次确实去读了却读不到，才报未确认；沿用来的缺失不重复刷屏
    if (!c.carried && c.issues && c.issues.length) issues.push(...c.issues);
  }

  const state = hasPending
    ? DAY_STATE.PENDING
    : (unverified.length ? DAY_STATE.UNKNOWN : DAY_STATE.DONE);

  return {
    state,
    checks,
    issues: issues.slice(0, 8),
    unverified: unverified.slice(0, 4),
    autoPending,
    at: obs.at || new Date().toISOString(),
    source: obs.source || null,
  };
}

/**
 * 当日状态里「搜索额度是否被权威读数确认拿满」。
 * 界面与通知都问这一个问题，不要再各自解析 verified.search。
 */
export function searchSettled(checks) {
  const c = checks && checks.search;
  if (!c) return false;
  if (c.status === 'off') return true;
  return c.status === 'ok' && c.met === true;
}

/**
 * 把判定结果压成一行中文，用于日志/托盘提示
 * @param {{state:string, issues?:string[], unverified?:string[]}} r
 */
export function describeDay(r) {
  if (!r) return '今日状态未知';
  if (r.state === DAY_STATE.DONE) return '今日已完成';
  if (r.state === DAY_STATE.UNKNOWN) {
    const what = (r.unverified || []).map((k) => ({ search: '搜索额度', dailyset: '每日活动', daily: '日常任务' }[k] || k));
    return `待核验：${what.join('、') || '状态'}`;
  }
  const list = (r.issues || []).slice(0, 2).join('、');
  return list || '今日未完成';
}
