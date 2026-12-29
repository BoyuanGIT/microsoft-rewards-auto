/**
 * 轻量核验：只回答一个问题 —— 「今天搜索额度到底拿满了没有」
 *
 * 为什么需要单独一条路径：
 *   账号处于「说不清」（state=unknown）时，为了确认那几次搜索，以前会走完整流程
 *   （启动浏览器 → 6 个阶段 → 收尾回读），实测耗时 2 分 15 秒，
 *   最后只得到一句「已满，无需再搜」。而真正需要的只是打开「积分赚取页」，
 *   点开「积分明细」读一眼「必应搜索 x/y」。
 *
 * 所以这里只做三件事：开浏览器 → 读明细 → 关浏览器。
 *   满了  → 把这一项补成权威读数，交给 day.js 重算状态；
 *   没满  → 记下差额，交给上层走完整流程补搜。
 *
 * 注意：本模块**不自己拼状态**，只提交观测（scope 仅 search），
 * 由 day.js + progress.applyDay 统一落库 —— 这是「判定只有一个入口」的约定。
 */
import { log } from './logger.js';
import { resolveAccountConfig, getAccount } from './config.js';
import { launchBrowser, getPage, closeBrowser } from './browser.js';
import { readPointsDetail } from './rewards.js';
import { applyDay, readDay } from './progress.js';
import { resolveDay } from './day.js';
import { runExclusive } from './serial.js';
import { loadState, saveState } from './store.js';
import { makeTodayPoints } from './snapshot.js';

/**
 * @param {string} accountId
 * @returns {Promise<{ok:boolean, verified:boolean, earned?:number, cap?:number,
 *   state?:string, reason?:string}>}
 *   verified=true 表示「今天该做的都做完了」已被权威读数确认；
 *   ok=false 表示这次没读到明细（页面没开出来/未登录/改版），调用方应走完整流程
 */
export async function lightVerify(accountId) {
  const acc = getAccount(accountId);
  if (!acc) return { ok: false, verified: false, reason: '账号不存在' };
  // 开浏览器属于「会打开浏览器」的动作，走该账号自己的串行通道（不影响别的账号）
  return runExclusive(() => verifyOnce(acc), `verify:${accountId}`, accountId);
}

async function verifyOnce(acc) {
  const accountId = acc.id;
  const prefix = `[${acc.label || accountId}]`;
  const cfg = resolveAccountConfig(accountId);
  let launched = false;

  log.info(`${prefix} 轻量核验：只读一次「积分明细」，确认今天的搜索额度是否已满…`);
  try {
    const { context } = await launchBrowser(cfg);
    launched = true;
    const page = await getPage(context);

    const detail = await readPointsDetail(page).catch((err) => {
      log.debug('轻量核验读取明细失败：' + err.message);
      return null;
    });

    if (!detail?.ok || !detail.searchCap) {
      log.warn(`${prefix} 轻量核验没读到积分明细（${detail?.reason || '未知原因'}），改走完整流程。`);
      return { ok: false, verified: false, reason: detail?.reason || '明细未读到' };
    }

    const { searchEarned: earned, searchCap: cap } = detail;
    log.info(`${prefix} 轻量核验结果：今日必应搜索 ${earned}/${cap} 分`
      + `${earned >= cap ? '（已满）' : `（还差 ${cap - earned} 分）`}`);

    /*
     * 只提交 search 这一项观测，其余检查项由 resolveDay 沿用上一次的结论：
     * 这次没读任务，不能因此把「任务已经做完了」判成「说不清」。
     */
    const resolution = resolveDay({
      cfg,
      prev: readDay(accountId),
      observation: { scope: ['search'], search: { earned, cap }, source: 'light-verify' },
    });

    const snap = loadState(accountId).snapshot || null;
    applyDay(accountId, {
      resolution,
      source: 'light-verify',
      signedIn: true,
      points: snap?.points ?? null,
    });
    // 快照里的读数一起更新，界面上的「额度 x/y 分」才不会停在旧值
    if (snap) {
      const next = { ...snap, searchProgress: { earned, cap } };
      // 核验同样读的是 Rewards「积分明细」，顺手把该账号的今日积分更新掉
      const todayPoints = makeTodayPoints(detail.todayTotal);
      if (todayPoints) next.todayPoints = todayPoints;
      saveState(accountId, { snapshot: next });
    }

    const settled = resolution.state === 'done';
    if (settled) {
      log.success(`${prefix} 已确认今天搜索额度拿满，今日状态核验通过（无需再整轮执行）。`);
    } else if (earned >= cap) {
      const left = (resolution.unverified || []).join('、') || '其它项';
      log.info(`${prefix} 搜索已满，但还有 ${left} 没有权威读数，改走完整流程确认。`);
    }

    return { ok: true, verified: settled, earned, cap, state: resolution.state };
  } catch (err) {
    log.warn(`${prefix} 轻量核验失败（已忽略，改走完整流程）：${err.message}`);
    return { ok: false, verified: false, reason: err.message };
  } finally {
    if (launched) await closeBrowser(accountId).catch(() => {});
  }
}
