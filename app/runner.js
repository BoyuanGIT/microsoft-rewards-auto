/**
 * 运行编排：串联一次完整的「自动签到」流程（针对单个账号）
 */
import { log } from './logger.js';
import {
  loadConfig, resolveAccountConfig, getAccount, saveAccountOverrides, setCurrentAccount,
} from './config.js';
import { launchBrowser, closeBrowser, getPage, readAccountName, screenshot } from './browser.js';
import {
  inspect, analyzeQuota, bingPoints, DASHBOARD,
  readEarnStreaks, fetchDailyTasks, fetchQuests, readPointsDetail, openEarn,
} from './rewards.js';
import { runSearches } from './search.js';
import { searchCapFor, dailySearchLimitFor } from './levels.js';
import { doAllDashboardTasks, doDailyTasks, doQuests, doQuizzes, claimPoints, checkMobileApp } from './tasks.js';
import { buildSnapshot } from './snapshot.js';
import {
  readDay, applyDay, noteBlocker, doneKeySet, markTaskDone, markStage, addAttempt,
} from './progress.js';
import { resolveDay } from './day.js';
import { runExclusive } from './serial.js';
import { loadState, saveState, rollDay, addHistory, todayKey } from './store.js';
import { checkNetwork } from './net.js';
import { requestCancel, resetCancel, isCancelRequested, sleepCancelable } from './cancel.js';
import { isLoggingIn } from './locks.js';

let running = false;
let runningAccountId = null;

export function isRunning() {
  return running;
}
export function currentRunningAccount() {
  return runningAccountId;
}

export function cancelRun() {
  if (!running) return false;
  if (isCancelRequested()) {
    log.warn('已在取消中，正在中断当前步骤（最多 1 秒内生效）…');
    return true;
  }
  requestCancel();
  log.warn('收到取消请求，正在中断当前步骤…');
  return true;
}

/** 已排队但还没开始执行的轮数（防止同一 tick 内两次触发都挤进队列） */
let queuedRuns = 0;

/**
 * 执行一次完整流程（对外入口）
 *
 * 会打开浏览器的动作全部经过 app/serial.js 的串行闸门：同一时刻只有一个
 * Edge 在跑。7 个账号串行完全够用，换来的是「绝不并发」这个硬保证 ——
 * 不再依赖每个调用点各自判断 isRunning()，也就不会出现两个进程抢同一个
 * browser-profile 目录、或同一账号短时间冒两个会话的情况。
 *
 * @param {object} [opts] { trigger, accountId, cfg }
 */
export async function runOnce(opts = {}) {
  if (running || queuedRuns > 0) {
    log.warn('已有任务正在执行或排队中，忽略本次触发。');
    return { ok: false, reason: 'already-running', accountId: opts.accountId || runningAccountId };
  }
  queuedRuns += 1;
  try {
    /*
     * 通道按账号分：同一账号严格串行（不抢 profile），不同账号可以并行。
     * 执行本身仍然是全局一次一个（上面那条 running 判断），所以这条 key
     * 只影响「别的账号正在刷新时，本账号能不能开始跑」—— 答案是能。
     */
    const key = opts.accountId || 'auto';
    return await runExclusive(
      () => runOnceInner(opts),
      `run:${opts.accountId || 'auto'}:${opts.trigger || 'manual'}`,
      key,
    );
  } finally {
    queuedRuns -= 1;
  }
}

async function runOnceInner(opts = {}) {
  if (running) {
    log.warn('已有任务正在执行，忽略本次触发。');
    return { ok: false, reason: 'already-running', accountId: opts.accountId || runningAccountId };
  }

  // 账号上下文：所有 store 操作都会落到该账号
  const account = getAccount(opts.accountId);
  if (!account) {
    log.error('未找到可执行的账号，请先在控制台添加账号。');
    return { ok: false, reason: 'no-account' };
  }
  const accountId = account.id;
  setCurrentAccount(accountId);

  const cfg = opts.cfg || resolveAccountConfig(accountId);
  const trigger = opts.trigger || 'manual';

  /*
   * 登录窗口开着时不要抢同一个浏览器上下文。
   * 否则定时任务会在用户眼前把登录页面导航走、甚至结束后关掉窗口。
   */
  if (isLoggingIn(accountId)) {
    log.warn(`账号 [${account.label}] 的浏览器正开着登录/手动窗口，跳过本次${trigger === 'manual' ? '手动' : '定时'}执行（关掉那个窗口即可恢复）。`);
    return { ok: false, reason: 'logging-in', accountId };
  }

  running = true;
  runningAccountId = accountId;
  resetCancel();

  const startedAt = new Date();
  rollDay(accountId);

  /*
   * 断点续跑：把「今天已经回读确认完成的任务」读出来，本次直接跳过。
   * 中途关机/断网/被停止后再跑，不会从零开始重搜重按一遍。
   */
  const resumeEnabled = opts.resume !== false;
  const skipTitles = resumeEnabled ? doneKeySet(accountId) : new Set();
  const prevProgress = readDay(accountId);
  // 手动执行不占用「后台自动执行」的当日重试预算
  if (trigger !== 'manual') addAttempt(accountId);

  const prefix = `[${account.label || accountId}]`;
  log.info('════════════════════════════════════════');
  log.info(`${prefix} 开始执行自动签到（触发方式：${triggerLabel(trigger)}）`);
  if (skipTitles.size) {
    log.info(`${prefix} 断点续跑：今天已确认完成 ${skipTitles.size} 项，本次跳过它们，其余继续`);
  } else if (prevProgress.attempts > 1) {
    log.info(`${prefix} 今天已自动尝试 ${prevProgress.attempts - 1} 次，本次继续未完成的部分`);
  }
  log.info('════════════════════════════════════════');

  saveState(accountId, { lastResult: 'running', lastRun: startedAt.toISOString() });

  const record = {
    accountId,
    accountLabel: account.label || accountId,
    trigger,
    startedAt: startedAt.toISOString(),
    endedAt: null,
    date: todayKey(startedAt),
    status: 'running',
    pointsBefore: null,
    pointsAfter: null,
    searches: 0,
    claimed: null,
    dailySet: null,
    mobileApp: null,
    message: '',
    signedIn: false,
  };

  let step = 'launch';
  try {
    // ---------- 1. 启动浏览器 ----------
    step = 'launch';
    const { context } = await launchBrowser(cfg);
    const page = await getPage(context);

    // ---------- 2. 登录检测（以 Rewards 页面为准） ----------
    step = 'login-check';
    log.step(`${prefix} [1/6] 检查登录状态…`);
    /*
     * 网络预检：先确认能打开 Rewards 页面。
     * 断网时后续每一步都会各自超时 60 秒，并产生 chrome-error://chromewebdata
     * 这类连锁报错——这里提前识别，直接给出明确原因，而不是让用户面对一堆超时。
     */
    const preflight = await checkNetwork(page);
    if (!preflight.ok) {
      const msg = `网络不可用：${preflight.reason}。请检查网络连接/代理后重新执行（本次未做任何操作）。`;
      log.error(`${prefix} ${msg}`);
      log.warn(`${prefix}   诊断：打开 https://rewards.bing.com/dashboard 失败 —— ${preflight.detail || preflight.reason}`);
      record.status = 'failed';
      record.message = msg;
      record.networkOffline = true;
      return finalize(record, accountId);
    }

    /*
     * 登录判定必须基于 Rewards 页面，而不是必应页头：
     * 实测同一个浏览器配置里，必应页头可能停在**另一个账号**的会话上，
     * 只看页头会误判为已登录，随后就用错误的会话去搜索。
     */
    /*
     * reuse: checkNetwork 刚把页面导航到同一个仪表盘并等到正文渲染出来，
     * 这里再 goto 一次纯属重复（多花 3~5 秒，还要重新等 React 渲染）。
     * 这是单账号一次执行里第一次、也是最明显的一次重复加载。
     */
    const loginInfo = await inspect(page, { reuse: true });
    const rewardsSignedIn = !!loginInfo.signedIn && !!(loginInfo.rawPoints != null || loginInfo.level);
    record.signedIn = rewardsSignedIn;
    if (!rewardsSignedIn) {
      const msg = '未检测到该账号已登录 Rewards。请在控制台该账号上点击「登录」，在弹出的浏览器窗口中用**本账号**完成登录（只需一次）。';
      log.error(`${prefix} ${msg}`);
      record.status = 'failed';
      record.message = msg;
      const cur = loadState(accountId);
      saveState(accountId, { account: { ...cur.account, signedIn: false } });
      /*
       * 未登录是「需要人来处理」的状态：写进进度后，后台自动补跑不会再一遍遍
       * 开浏览器白跑，只会在通知里提醒你去登录。
       */
      noteBlocker(accountId, {
        reason: '未登录（点该账号的「登录」即可）',
        signedIn: false,
      });
      return finalize(record, accountId);
    }
    log.success(`${prefix} 登录状态正常（Rewards 账号：${loginInfo.level || '已登录'}）。`);

    // 未标注时读取账号显示名（Rewards 页面上的名字）
    if (!account.emailHint) {
      const name = await readAccountName(page);
      if (name) saveAccountOverrides(accountId, { emailHint: name });
    }

    if (isCancelRequested()) throw new Error('cancelled');

    // ---------- 3. 读取账户信息与额度 ----------
    step = 'inspect';
    log.step(`${prefix} [2/6] 读取账户信息与今日任务…`);
    const info = loginInfo;
    const pointsBefore = info.rawPoints;
    record.pointsBefore = pointsBefore;
    const quota = analyzeQuota(info);
    record.quotaItems = quota.items;
    saveState(accountId, {
      account: {
        signedIn: true,
        points: pointsBefore,
        level: info.level,
        updatedAt: new Date().toISOString(),
      },
    });

    if (pointsBefore != null) log.success(`${prefix} 当前可用积分：${pointsBefore}`);
    for (const it of quota.items) {
      log.info(`  · ${it.label || it.kind}：${it.done}/${it.total}（剩余 ${it.remaining}）`);
    }
    if (!quota.items.length) log.info('  未读取到明确的额度信息，将依据积分增长情况自动判断。');
    const pendingTasks = (info.dailyTasks || []).filter((t) => !t.done).length;
    if (pendingTasks) log.info(`  每日活动待完成：${pendingTasks} 项`);

    if (isCancelRequested()) throw new Error('cancelled');

    // ---------- 4. 执行搜索 ----------
    const searchCfg = cfg.search || {};
    // 搜索阶段若判定断网，后续任务阶段不再尝试（否则每个阶段都要白等一次超时）
    let networkOffline = false;
    if (searchCfg.enabled !== false) {
      step = 'search';
      log.step(`${prefix} [3/6] 开始自动搜索赚取积分…`);

      /*
       * 额度判定全部交给 runSearches：它会先打开「积分明细」读
       * 「必应搜索 x/y」（今天已得 / 今日上限），按真实剩余额度决定搜几次。
       * 这里的等级额度只作为拿不到明细时的兜底和日志参考。
       */
      const cap = searchCapFor(info.level);
      /** 发现差额后先等一会儿再补：给延迟入账留时间，避免白搜 */
      const settleMs = Math.max(0, Number(searchCfg.refillSettleMs ?? 40000));
      log.info(
        `${prefix} 搜索额度参考：${cap.level} ${cap.points} 分/天（约 ${cap.searches} 次）`
        + '，实际以「积分明细」为准',
      );

      {
        const prevSearch = readDay(accountId).stages?.search || null;
        const alreadyGained = Number(prevSearch?.gained) > 0 ? Number(prevSearch.gained) : 0;
        /*
         * 今天已经搜过多少次（跨多次运行累加）。
         * 只有 gained 累加、performed 不累加时，界面上会出现「今天 +60 分、搜索 0 次」
         * 这种自相矛盾的读数，全天次数上限也就没有依据。
         */
        const performedBefore = Math.max(0, Number(prevSearch?.performed) || 0);
        const dailyLimit = dailySearchLimitFor(info.level);
        const budget = Math.max(0, dailyLimit - performedBefore);
        if (performedBefore > 0) {
          log.info(`${prefix} 今天已搜索 ${performedBefore} 次，全天安全上限 ${dailyLimit} 次，本次最多再搜 ${budget} 次`);
        }
        const explicitTarget = quota.searchNeed && quota.searchTotal > 1 ? quota.searchNeed : 0;

        /*
         * 搜索阶段：按「积分明细」的差额补，而不是一轮了事。
         *
         * 为什么需要补轮：明细会滞后入账，一轮跑完常常只差 3~6 分（1~2 次）。
         * 以前这种「差一点点」会直接收尾，如果收尾时又没读明细，就被判成
         * 「已完成」——于是概览显示完成、实际还差几次，只能靠手动补。
         * 现在把明细当补搜依据：还差就再补一轮，最多 refillRounds 轮。
         */
        const maxRounds = Math.max(1, Number(searchCfg.refillRounds ?? 2));
        let performed = 0;
        let gained = 0;
        let panel = null;
        let lastRes = null;
        let stoppedBy = 'unknown';

        for (let round = 1; round <= maxRounds; round++) {
          if (isCancelRequested()) throw new Error('cancelled');

          /*
           * 全天次数上限：额度满了再搜没有任何收益，只会让账号看起来「一整天都在搜」。
           * 上限按等级算（金牌 40 次），留足了「没被计入 / 延迟入账」的余量。
           */
          if (performed >= budget) {
            log.warn(
              `${prefix} 今天的搜索次数已达全天安全上限（${performedBefore + performed}/${dailyLimit} 次），跳过搜索。`
              + (budget === 0 ? '' : ' 若额度还没满，明天会自动接着补。'),
            );
            stoppedBy = 'daily-limit';
            break;
          }

          // 上一轮已经确认拿满，不必再开一轮
          if (panel && panel.cap && panel.earned >= panel.cap) break;

          const sres = await runSearches(page, cfg, {
            // 只有第一轮用显式的额度卡片数字；补轮由 runSearches 内部按明细算
            targetCount: round === 1 ? explicitTarget : 0,
            dailyCap: cap,
            // 硬性预算：本轮最多还能搜几次
            maxSearches: Math.max(1, budget - performed),
          });
          performed += sres.performed;
          gained += Math.max(0, Number(sres.gained) || 0);
          lastRes = sres;
          stoppedBy = sres.stoppedBy;
          if (sres.panel) panel = sres.panel;
          if (sres.sessionMismatch) {
            /*
             * 运行中才发现的串号（起始验证通过、随后页头变了，或积分读数显示是别的账号）：
             * 立刻记成不一致并停止，不打“完成”标签，也不继续后面用错会话。
             */
            record.searches = performed;
            record.sessionMismatch = true;
            record.sessionMismatchReason = sres.sessionMismatchReason || '搜索过程中检测到必应会话与本账号不一致';
            saveState(accountId, {
              sessionCheck: {
                status: 'mismatch', mismatch: true, reason: record.sessionMismatchReason,
                at: new Date().toISOString(),
              },
            });
            throw new Error(`搜索过程中检测到必应会话与本账号不一致（${record.sessionMismatchReason}）。已停止，不再继续搜索或执行后续任务；请点「重置登录」→「登录」，用本账号重新登录后再试。`);
          }

          if (sres.stoppedBy === 'cancelled') {
            log.warn(`${prefix} 搜索已按请求中断（完成 ${performed} 次），后续任务阶段不再执行。`);
            throw new Error('cancelled');
          }
          if (sres.stoppedBy === 'network-offline') {
            networkOffline = true;
            record.networkOffline = true;
            log.error(`${prefix} 搜索因网络中断提前结束（成功 ${performed} 次，失败 ${sres.failed || 0} 次）。`);
            break;
          }
          if (sres.noCredit) {
            record.searchNotCredited = true;
            log.warn(`${prefix} ⚠ 搜索没有被计入（积分明细没涨）：这个浏览器配置里的必应会话可能登录的是另一个账号。`);
            log.warn(`${prefix}   请在控制台对该账号点「登录本账号」，确认必应首页右上角显示的是本账号，再重跑。`);
            break;
          }

          const full = !!(panel && panel.cap && panel.earned != null && panel.earned >= panel.cap);
          if (full) {
            log.success(
              round > 1
                ? `${prefix} 补搜后搜索额度已拿满（${panel.earned}/${panel.cap} 分）。`
                : `${prefix} 搜索完成并确认拿满（${panel.earned}/${panel.cap} 分，共 ${performed} 次）。`,
            );
            break;
          }

          if (!panel || !panel.cap) {
            log.warn(`${prefix} 没读到「积分明细」，无法确认搜索是否拿满（等级额度 ${cap.points} 分仅作参考）。`);
            break;
          }

          const lack = panel.cap - panel.earned;
          if (round >= maxRounds) {
            log.warn(
              `${prefix} 已补搜 ${round} 轮，明细仍差 ${lack} 分（${panel.earned}/${panel.cap}）。`
              + '先收尾，下一轮自动补跑会接着补。',
            );
            break;
          }

          log.info(
            `${prefix} 搜索明细 ${panel.earned}/${panel.cap} 分，还差 ${lack} 分`
            + `（约 ${Math.ceil(lack / 3)} 次），${Math.round(settleMs / 1000)} 秒后补搜…`,
          );
          if (!(await sleepCancelable(settleMs))) throw new Error('cancelled');
        }

        record.searches = performed;
        record.searchDetail = {
          queries: (lastRes?.queries || []).slice(0, 100),
          stoppedBy,
          gained,
          pointsBefore: lastRes?.pointsBefore ?? null,
          pointsAfter: lastRes?.pointsAfter ?? null,
          failed: lastRes?.failed || 0,
          panel,
          rounds: maxRounds,
          cap,
        };

        const searchFull = !!(panel && panel.cap && panel.earned != null && panel.earned >= panel.cap);
        markStage(accountId, 'search', {
          // 「完成」只认明细确认拿满；读不到明细就不算完成（不再静默当成做完了）
          done: !networkOffline && searchFull,
          verified: searchFull,
          panel,
          // 次数与积分都按天累加，否则「今天 +60 分、搜索 0 次」自相矛盾
          performed: performedBefore + performed,
          gained: Math.max(0, alreadyGained) + Math.max(0, gained),
          cap,
        });
        record.searchVerified = searchFull;
      }
    } else {
      log.info(`${prefix} [3/6] 搜索功能已关闭，跳过。`);
    }

    if (isCancelRequested()) throw new Error('cancelled');

    if (networkOffline) {
      /*
       * 已确认断网：跳过全部后续任务阶段。
       * 否则每个阶段都会各自等一次 60 秒超时，并产生 "chrome-error://chromewebdata"
       * 这类连锁报错（实测曾因此白耗十几分钟）。
       */
      log.warn(`${prefix} ⏭ 因网络不可用，跳过后续任务处理（仪表盘/日常任务/拼图/领取积分）。`);
      log.warn(`${prefix}   请恢复网络后重新执行；本次不视为代码故障。`);
      record.skippedDueToNetwork = true;
      record.message = `网络不可用：搜索尝试 ${record.searches} 次后中止，任务阶段已跳过`;
      record.status = 'failed';
      return finalize(record, accountId);
    }

    // ---------- 5. 仪表盘任务（每日活动 + 新手引导等） ----------
    const taskCfg = cfg.tasks || {};
    if (taskCfg.enabled !== false && taskCfg.doDailySet !== false) {
      step = 'daily-set';
      log.step(`${prefix} [4/6] 执行仪表盘任务（每日活动 / 新手引导）…`);
      record.dailySet = await doAllDashboardTasks(page, cfg, {
        skipTitles,
        onDone: (title) => markTaskDone(accountId, title),
      });
      markStage(accountId, 'dailySet', {
        done: !(record.dailySet.remaining > 0),
        completed: record.dailySet.completed,
        remaining: record.dailySet.remaining ?? null,
      });
      if (record.dailySet.skipped?.length) {
        record.manualTasks = record.dailySet.skipped.map((t) => ({
          title: t.title, points: t.points, href: t.href, reason: t.reason || null,
        }));
      }

      if (isCancelRequested()) throw new Error('cancelled');

      // 日常任务（只存在于 /earn 页的 #moreactivities 区块）
      if (taskCfg.doDailyTasks !== false) {
        step = 'daily-tasks';
        log.step(`${prefix} 执行日常任务（积分赚取页的日常任务区）…`);
        record.dailyTasks = await doDailyTasks(page, cfg, {
          skipTitles,
          onDone: (title) => markTaskDone(accountId, title),
        });
        for (const t of record.dailyTasks.skipped || []) {
          /*
           * 「本次未处理」属于工具未覆盖，不是用户该手动做的事，
           * 单列到 unfinished 里如实说明，避免误导成「待人工」。
           */
          if (t.attempted === false) {
            record.unfinishedTasks = record.unfinishedTasks || [];
            record.unfinishedTasks.push({ title: t.title, points: t.points, href: t.href, reason: t.reason });
            continue;
          }
          record.manualTasks = record.manualTasks || [];
          record.manualTasks.push({ title: t.title, points: t.points, href: t.href });
        }
      }

      // 拼图任务（只存在于 /earn 页，仪表盘看不到）
      if (taskCfg.doQuests !== false) {
        if (isCancelRequested()) throw new Error('cancelled');
        step = 'quests';
        log.step(`${prefix} 执行拼图任务（积分赚取页的任务区）…`);
        record.quests = await doQuests(page, cfg);
        // 需要桌面 App 的拼图也归入「待人工」
        for (const q of record.quests.needsApp || []) {
          record.manualTasks = record.manualTasks || [];
          record.manualTasks.push({
            title: `${q.title}（需桌面奖励应用）`,
            points: q.points,
            href: q.href,
          });
        }
      }
    } else {
      log.info(`${prefix} [4/6] 任务处理已关闭，跳过。`);
    }

    /*
     * 「永不执行」清单命中项汇总一行。
     *
     * 这些卡不是失败、也不需要人补，只是用户自己决定不做（每张卡 8 个账号都会收到）。
     * 汇总成一行而不是逐条报「待人工」，否则任务清单里天天挂着几条永远不动的项。
     */
    const userSkipped = [
      ...(record.dailySet?.userSkipped || []),
      ...(record.dailyTasks?.userSkipped || []),
      ...(record.quests?.userSkipped || []),
    ];
    if (userSkipped.length) {
      record.userSkipped = userSkipped;
      log.info(`${prefix} 按「永不执行」清单跳过 ${userSkipped.length} 项：${userSkipped.map((t) => t.title).join('、')}`);
    }

    if (isCancelRequested()) throw new Error('cancelled');

    // ---------- 6. 移动应用签到检测 / 领取积分 / 刷新任务页 ----------
    /*
     * 移动签到检测与「领取积分」都要读仪表盘。以前两个函数各自 safeGoto 一次，
     * 同一个地址整页加载两遍（导航 + 4 秒固定等待，白花约 8 秒/账号）。
     * 现在第一个负责导航，第二个传 { reuse: true } 只等锚点。
     */
    let dashReady = false;
    let browseEarn = false;   // 由收尾在 /earn 上顺手完成，不再单独导航一次
    if (taskCfg.enabled !== false) {
      if (taskCfg.checkMobileApp !== false) {
        step = 'mobile-app';
        log.step(`${prefix} [5/6] 检查「移动应用签到」…`);
        record.mobileApp = await checkMobileApp(page, cfg, { reuse: dashReady });
        dashReady = true;
      }
      if (taskCfg.claimPoints !== false) {
        step = 'claim';
        log.step(`${prefix} 处理可领取积分…`);
        record.claimed = await claimPoints(page, { reuse: dashReady });
        dashReady = true;
      }
      if (taskCfg.visitEarnPage !== false) {
        /*
         * 不在这里单独打开 /earn：收尾的 captureAfterRun 本来就要打开它一次
         * （连签、日常任务、拼图、积分明细四块都在那一页上）。
         * 这里只把「逛一逛」的动作标记交下去，由收尾在同一个页面里完成。
         */
        log.step(`${prefix} [6/6] 刷新积分赚取页…`);
        browseEarn = true;
      }
      if (taskCfg.doQuizzes) {
        log.step(`${prefix} 尝试完成每日测验…`);
        await doQuizzes(page);
        dashReady = false;   // 测验会点站外链接，页面位置不再可控
      }
    } else {
      log.info(`${prefix} [5/6] 任务处理已关闭，跳过。`);
    }

    // ---------- 收尾：回读页面真实状态，顺手刷新任务清单 ----------
    step = 'finalize';
    const captured = await captureAfterRun(
      page, accountId, cfg, prefix, record.searchDetail?.panel || null, browseEarn, dashReady,
    ).catch((e) => {
      log.warn(`${prefix} 收尾回读失败（已忽略，不影响本次结果）：${e.message}`);
      return null;
    });
    const pointsAfter = captured?.snap?.points
      ?? (await bingPoints(page).catch(() => null));
    record.pointsAfter = pointsAfter;
    if (captured?.completion) record.completion = captured.completion;
    if (pointsAfter != null) {
      const cur = loadState(accountId);
      saveState(accountId, { account: { ...cur.account, points: pointsAfter, updatedAt: new Date().toISOString() } });
    }

    record.status = 'ok';
    record.message = buildMessage(record);
    log.info('════════════════════════════════════════');
    log.success(`${prefix} 本次执行完成：${record.message}`);
    if (record.pointsBefore != null && record.pointsAfter != null) {
      const g = record.pointsAfter - record.pointsBefore;
      log.info(`${prefix} 积分：${record.pointsBefore} → ${record.pointsAfter}（${g >= 0 ? '+' : ''}${g}）`);
    }
    // 明确列出仍需人工处理的任务，避免"以为都做完了"
    if (record.manualTasks?.length) {
      log.info(`${prefix} 仍需你手动完成的任务（共 ${record.manualTasks.length} 项）：`);
      for (const t of record.manualTasks) {
        log.info(`   · ${t.title}${t.points ? ` +${t.points}` : ''}  ${t.href || ''}`);
      }
    }
    if (record.dailySet?.totalPending > 0) {
      const ds = record.dailySet;
      const tail = ds.verified != null ? `，回读确认完成 ${ds.verified} 项` : '';
      log.info(`${prefix} 本次发现待办任务 ${ds.totalPending} 项，已处理 ${ds.completed} 项${tail}。`);
      if (ds.failed) {
        log.warn(`${prefix} 有 ${ds.failed} 项点击后确认未生效，需要补做（见上方「仍需你手动完成」列表）。`);
      }
      if (ds.remaining != null) {
        log.info(`${prefix} 处理后再查：还剩 ${ds.remaining} 项未完成（部分任务积分入账有延迟）。`);
      }
    }
    log.info('════════════════════════════════════════');
    return finalize(record, accountId);
  } catch (err) {
    const cancelled = err.message === 'cancelled' || isCancelRequested();
    record.status = cancelled ? 'cancelled' : 'failed';
    record.message = cancelled ? '任务已被手动取消' : `执行失败（步骤：${step}）：${err.message}`;
    if (cancelled) log.warn(`${prefix} ${record.message}`);
    else log.error(`${prefix} ${record.message}`);
    if (cfg.advanced?.screenshotOnError && !cancelled) {
      const file = await screenshot(`error-${accountId}-${Date.now()}`).catch(() => null);
      if (file) {
        record.screenshot = file;
        log.info('失败页面截图已保存:', file);
      }
    }
    return finalize(record, accountId);
  } finally {
    try {
      // 只关本账号的窗口：无参调用会把用户正在使用的登录窗口一起关掉
      if (!cfg.advanced?.keepBrowserOpen) await closeBrowser(accountId);
    } catch { /* 忽略 */ }
    running = false;
    runningAccountId = null;
    resetCancel();
  }
}

/**
 * 收尾回读：把页面此刻的真实状态写回快照，并判定「今天是否做完」。
 *
 * 为什么必须做：以前只有「刷新账户」按钮才会更新任务清单，
 * 所以刚跑完一轮，概览页还停在上一次刷新的数据（积分、任务状态都是旧的），
 * 用户看到的就是「跑完了但界面没变」。现在跑完就在同一个浏览器里顺手读一遍，
 * 既省掉再开一次浏览器，也保证界面与页面一致。
 *
 * @returns {Promise<{snap:object|null, completion:object|null}>}
 */
async function captureAfterRun(page, accountId, cfg, prefix, fallbackPanel = null, browseEarn = false, dashReady = false) {
  /*
   * 前面的「移动应用签到 / 领取积分」已经把页面停在仪表盘上，
   * 此时再 inspect 一次等于把同一页重新加载一遍。
   */
  const info = await inspect(page, { reuse: dashReady === true });
  if (!info || info.loginWall || !info.signedIn) return { snap: null, completion: null };

  const quota = analyzeQuota(info);
  /*
   * 这四块内容都在 /earn 上。以前四个函数各自 safeGoto 一次 —— 同一个地址
   * 整页加载四遍，每遍 5~10 秒，一轮执行光收尾就多花二十秒。
   * 现在只加载一次，其余传 { reuse: true } 读现有 DOM。
   */
  await openEarn(page);
  /*
   * 「刷新积分赚取页」这个开关原本在任务阶段单独打开一次 /earn、滚两下再走，
   * 紧接着收尾又把同一页打开一次。现在把「逛一逛」的动作并到这一次加载里，
   * 页面停留与滚轮照旧，但少一次完整导航（5~10 秒）。
   */
  if (browseEarn) {
    await page.mouse.wheel(0, 400 + Math.floor(Math.random() * 600)).catch(() => {});
    await page.waitForTimeout(1000 + Math.floor(Math.random() * 1500));
    log.success(`${prefix} 已刷新积分赚取页。`);
  }
  const earn = await readEarnStreaks(page, { reuse: true }).catch(() => null);
  const daily = await fetchDailyTasks(page, { reuse: true }).catch(() => null);
  const quests = await fetchQuests(page, { reuse: true }).catch(() => []);

  /*
   * 收尾时读一次「积分明细」：今天搜索到底拿了多少分，以这个为准。
   * 之前只看额度卡片（现在很多账号压根没有搜索卡），判定必然失真。
   *
   * 如果差着几分，先等 30 秒再读一次 —— 刚搜完就判「还差几次」常常冤枉它，
   * 入账滞后几十秒是常态。这一等能消掉大部分「明明搜了却显示没满」的误判。
   */
  let detail = await readPointsDetail(page, { reuse: true }).catch(() => null);
  const searchOn = !(cfg && cfg.search && cfg.search.enabled === false);
  if (searchOn && detail?.ok && detail.searchCap && detail.searchEarned < detail.searchCap) {
    const lack = detail.searchCap - detail.searchEarned;
    log.info(`${prefix} 积分明细还差 ${lack} 分，等 30 秒确认是否只是延迟入账…`);
    if (await sleepCancelable(30000)) {
      const d2 = await readPointsDetail(page, { reuse: true }).catch(() => null);
      if (d2?.ok) {
        if (d2.searchEarned > detail.searchEarned) {
          log.success(`${prefix} 延迟入账已到：搜索 ${detail.searchEarned} → ${d2.searchEarned} 分（上限 ${d2.searchCap}）`);
        }
        detail = d2;
      }
    }
  }
  let searchProgress = detail?.ok ? { earned: detail.searchEarned, cap: detail.searchCap } : null;

  /*
   * 收尾没读到明细，但搜索阶段刚在同一页读过：沿用那次读数。
   * 不这么做的话，一次「面板没展开」就会把已经搜满的账号判成「未确认」，
   * 后台再白跑一遍 —— 这正是以前反复补搜的一个来源。
   */
  if (searchOn && !detail?.ok && fallbackPanel?.cap) {
    const fb = {
      earned: Number(fallbackPanel.earned) || 0,
      cap: Number(fallbackPanel.cap) || 0,
    };
    if (fb.cap > 0) {
      log.info(`${prefix} 收尾未读到积分明细，沿用搜索阶段的读数：${fb.earned}/${fb.cap} 分`);
      // 判定层只看 searchProgress，这里必须一起补上，否则会被当成「未确认」
      searchProgress = fb;
    }
  }
  /*
   * 「今日获得」用 Rewards 面板里的「今日积分 N」，不是本地差额累加。
   * 收尾没读到就用搜索阶段最后一次读数；都没有就 null（旧读数按日期失效）。
   */
  const todayPoints = detail?.todayTotal ?? fallbackPanel?.todayTotal ?? null;

  /*
   * 判定交给 day.js：把「这次到底读到了什么」原样交过去，由它统一算三态。
   * scope 只包含真正读到的项 —— 例如 fetchDailyTasks 失败时不要把 daily
   * 塞进去，否则会被判成「说不清」，白跑一次复核。
   */
  const scope = ['search'];
  const observation = {
    scope,
    search: searchProgress,
    quota: quota.items,
    at: new Date().toISOString(),
    source: 'run',
  };
  if (Array.isArray(info.tasks)) { scope.push('dailyset'); observation.dailysetTasks = info.tasks; }
  if (Array.isArray(daily?.tasks)) { scope.push('daily'); observation.dailyTasks = daily.tasks; }

  const completion = resolveDay({ cfg, observation, prev: readDay(accountId) });
  const snap = buildSnapshot(info, earn, { daily, quests, completion, searchProgress, todayPoints });

  const cur = loadState(accountId);
  // 本轮没读到但今天此前读到过：沿用当天最后一次有效读数，避免界面闪回「—」
  if (!snap.todayPoints && cur.snapshot?.todayPoints?.date === todayKey()) {
    snap.todayPoints = cur.snapshot.todayPoints;
  }
  saveState(accountId, {
    snapshot: snap,
    account: {
      ...cur.account,
      signedIn: true,
      points: snap.points,
      level: snap.level || cur.account?.level || null,
      updatedAt: snap.at,
    },
  });
  applyDay(accountId, {
    resolution: completion,
    source: detail?.ok ? 'panel' : (searchProgress ? 'search-stage' : 'run'),
    signedIn: true,
    points: snap.points,
  });

  log.info(`${prefix} 已回读页面：任务 ${snap.dailyTasks.tasks.length} 项 · 拼图 ${snap.quests.length} 项 · `
    + (completion.state === 'done'
      ? '今天该做的都做完了'
      : (completion.state === 'unknown'
        ? `状态待核验（${completion.unverified.join('、')} 没有权威读数）`
        : `还剩 ${completion.issues.length} 项（${completion.issues.slice(0, 3).join('、')}${completion.issues.length > 3 ? ' 等' : ''}）`)));

  return { snap, completion };
}

function finalize(record, accountId) {
  record.endedAt = new Date().toISOString();
  const st = loadState(accountId);
  saveState(accountId, {
    lastRun: record.endedAt,
    lastRunDate: record.date,
    lastResult: record.status,
    todayRuns: (st.todayRuns || 0) + (record.trigger === 'manual' ? 0 : 1),
    todayDate: record.date,
  });
  addHistory(accountId, record);

  /*
   * 非成功收尾也要写一次进度：后台自动补跑靠它判断「这个账号今天还没做完」。
   * 失败/中断时把原因写清楚，比留一个「完成」的假状态安全得多。
   */
  if (record.status !== 'ok') {
    noteBlocker(accountId, {
      reason: record.status === 'cancelled' ? '上次执行被中断' : (record.message || '执行失败'),
      /*
       * 只有确实查到「未登录」才写 false。默认值是 null（不改），但断网/超时这类
       * 失败根本没走到登录判定——写成 false 会让后台自动补跑误判成「需要人去登录」，
       * 之后就再也不自动重试了。
       */
      signedIn: record.signedIn ? true : null,
    });
  }

  const prefix = `[${record.accountLabel}]`;
  if (record.status !== 'ok') {
    log.info('════════════════════════════════════════');
    log.info(`${prefix} 本次执行结果：${record.status} · ${record.message}`);
    if (record.pointsBefore != null && record.pointsAfter != null) {
      const g = record.pointsAfter - record.pointsBefore;
      log.info(`${prefix} 积分：${record.pointsBefore} → ${record.pointsAfter}（${g >= 0 ? '+' : ''}${g}）`);
    }
    log.info('════════════════════════════════════════');
  }
  return { ok: record.status === 'ok', status: record.status, record, message: record.message, accountId };
}

function buildMessage(record) {
  const parts = [];
  if (record.searches) parts.push(`搜索 ${record.searches} 次`);
  if (record.dailySet?.completed) parts.push(`每日活动 ${record.dailySet.completed} 项`);
  if (record.dailySet?.failed) parts.push(`每日活动未生效 ${record.dailySet.failed} 项`);
  if (record.dailyTasks?.clicked) parts.push(`日常任务 ${record.dailyTasks.clicked} 项`);
  if (record.quests?.clicked) parts.push(`拼图动作 ${record.quests.clicked} 个`);
  if (record.claimed?.claimed) parts.push(`领取积分 ${record.claimed.amount ?? ''}`);
  const gain = (record.pointsAfter ?? 0) - (record.pointsBefore ?? 0);
  if (record.pointsBefore != null && record.pointsAfter != null) parts.push(`积分 +${gain}`);
  return parts.length ? parts.join('，') : '流程执行完毕';
}

function triggerLabel(t) {
  return {
    manual: '手动', schedule: '旧版定时', startup: '启动补跑', cli: '命令行', catchup: '自动补跑',
  }[t] || t;
}

export { loadConfig, DASHBOARD };
