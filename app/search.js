/**
 * 搜索执行：模拟真人节奏在必应进行搜索，并在积分停止增长时自动停止
 */
import { log } from './logger.js';
import { generateQueries, planQueries } from './queries.js';
import { fetchHotTitles } from './hotlist.js';
import {
  bingPoints, dashboardPoints, homeValueMismatch,
  bingHeaderIdentity, evaluateSessionMatch, dashboardAccountName,
  readPointsDetail,
} from './rewards.js';
import { NetworkGuard, safeGoto } from './net.js';
import { isCancelRequested, sleepCancelable } from './cancel.js';
import { POINTS_PER_SEARCH } from './levels.js';
import { decideStallAction, computeSearchTarget } from './searchdecide.js';

const HOME = 'https://cn.bing.com/';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

const IPHONE_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.5 Mobile/15E148 Safari/604.1 EdgiOS/125.0';

/** 把页面切换为移动端环境（UA + 视口 + 触摸） */
export async function applyMobileMode(page) {
  try {
    /*
     * 可见窗口（viewport 为 null）里调用 setViewportSize 会**真的把窗口缩成手机尺寸**，
     * 用户会看到窗口忽大忽小地跳。这种场景只通过 CDP 改渲染视口，不动真实窗口。
     */
    if (page.viewportSize() != null) {
      await page.setViewportSize({ width: 414, height: 896 });
    }
    await page.setExtraHTTPHeaders({ 'User-Agent': IPHONE_UA });
    const cdp = await page.context().newCDPSession(page).catch(() => null);
    if (cdp) {
      await cdp.send('Emulation.setUserAgentOverride', { userAgent: IPHONE_UA });
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: 414, height: 896, deviceScaleFactor: 3, mobile: true,
      });
    }
  } catch { /* 移动端模拟失败不影响主流程 */ }
}

/** 恢复桌面环境 */
export async function applyDesktopMode(page) {
  try {
    // 同上：可见窗口不要用 setViewportSize 拉窗口，靠 CDP 清掉设备模拟即可
    if (page.viewportSize() != null) {
      await page.setViewportSize({ width: 1440, height: 900 });
    }
    const cdp = await page.context().newCDPSession(page).catch(() => null);
    if (cdp) {
      await cdp.send('Emulation.clearDeviceMetricsOverride').catch(() => {});
      await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => {});
    }
  } catch { /* 忽略 */ }
}

/** 拟人化输入 */
async function humanType(page, selector, text) {
  await page.click(selector).catch(() => {});
  for (const ch of text) {
    await page.type(selector, ch, { delay: rand(40, 160) });
  }
}

/** 随机滚动，制造浏览行为 */
async function humanScroll(page, times = 2) {
  for (let i = 0; i < times; i++) {
    const delta = rand(300, 900);
    await page.mouse.wheel(0, delta).catch(() => {});
    await sleep(rand(400, 1200));
  }
}

/**
 * 清洗热榜标题。
 *
 * 必应热榜的链接文本常常带序号前缀（"2疑似…"、"4 老人…"、"· 3、xxx"），
 * 直接当搜索词就会出现「2疑似秦始皇儿子头骨复原图」这种不自然的长尾 ——
 * 搜索质量差，也不像真人输入。
 *
 * 两个必须避开的误伤：
 *   - "3D打印" / "5G手机"：数字后紧跟英文，不是序号
 *   - "1月1日起…" / "5个小时…"：数字后紧跟量词/时间单位，是正文的一部分
 */
export function cleanHeadline(raw) {
  let s = String(raw || '').replace(/\s+/g, ' ').trim();
  // 带分隔符的序号："2 疑似…" / "3、xxx" / "· 4 · xxx"
  s = s.replace(/^[\s·•\-–—|]*\d{1,2}[.、,，:：·•\-–—|\s]+/, '');
  // 无分隔符的序号：数字后紧跟中文、且不是量词/时间单位时才剥离
  s = s.replace(
    /^\d{1,2}(?![\u6708\u65e5\u5e74\u53f7\u70b9\u65f6\u4e2a\u540d\u5bb6\u5c81\u6b21\u5143\u4e07\u4ebf])(?=[\u4e00-\u9fa5])/,
    '',
  );
  return s.replace(/^[\s·•\-–—|]+/, '').replace(/\s+/g, ' ').trim();
}

/** 从必应首页热榜读取几条真实热点，作为更自然的搜索词 */
export async function readHeadlines(page, limit = 6) {
  try {
    await safeGoto(page, HOME, { timeout: 45000 });
    await page.waitForTimeout(rand(1500, 3000));
    // 多取一些：清洗后可能有重复项、过短项被过滤掉
    const raw = await page.evaluate((n) => {
      return [...document.querySelectorAll('#sp_requery a, .hilite_prop, #rich_news a, a[href*="/search?q="]')]
        .map((a) => (a.innerText || '').trim())
        .slice(0, n);
    }, limit * 3);

    const items = [...new Set(raw.map(cleanHeadline))]
      .filter((t) => t && t.length >= 4 && t.length <= 30 && !/^\d+$/.test(t))
      .slice(0, limit);

    if (items.length) log.info(`读取到 ${items.length} 条热榜话题`);
    return items;
  } catch (err) {
    log.debug('读取热榜失败（忽略）:', err.message);
    return [];
  }
}

/**
 * 设置搜索框内容并提交
 */
async function performSearch(page, query) {
  await safeGoto(page, HOME, { timeout: 45000 });
  await page.waitForSelector('#sb_form_q', { timeout: 20000 });
  await sleep(rand(600, 1800));
  await humanType(page, '#sb_form_q', query);
  await sleep(rand(200, 900));
  await page.keyboard.press('Enter');
  try {
    await page.waitForLoadState('domcontentloaded', { timeout: 30000 });
  } catch { /* 超时不致命 */ }
  await sleep(rand(1200, 2600));
  return page.url();
}

/**
 * 组装「真实热点」搜索词。
 *
 * 主来源是百度 / 今日头条 / 知乎的公开热榜（见 hotlist.js，纯 fetch，不占浏览器），
 * 每个来源几十条、每次运行都不一样，而且是**实时**的；抓不到时才退到必应首页那几条。
 */
export async function collectHotQueries(s, page) {
  if (s.querySource === 'custom') return [];
  if (s.readNews === false) return [];

  let list = [];
  try {
    list = await fetchHotTitles({ limit: 20, sources: s.hotSources });
  } catch (err) {
    log.debug('热榜聚合失败（忽略）：' + err.message);
  }

  if (list.length >= 8) {
    log.info(`读取到 ${list.length} 条实时热词（百度 / 头条 / 知乎）`);
    return list;
  }

  // 兜底：必应首页的几条热榜（数量少，但至少是当天真实的词）
  const fallback = await readHeadlines(page, 6).catch(() => []);
  const merged = [...new Set([...list, ...fallback])];
  if (merged.length) log.info(`热榜不足，已补充必应首页话题，共 ${merged.length} 条`);
  return merged;
}

/**
 * 批量自动搜索，直到：
 *   - 积分明细确认已满（stoppedBy='cap-reached'）
 *   - 达到本次目标次数（targetCount，或上层传入的本轮上限 opts.maxSearches）
 *   - 连续 stopAfterNoGain 次未涨分、或每 3 次明细复核未涨且明细未满（stoppedBy='stalled'）
 *   - 明确串号（stoppedBy='session-mismatch'）或断网（stoppedBy='network-offline'）
 *
 * 停滞时绝不原地等 25~45 秒，直接返回挂起信号交上层穿插任务与跨账号收尾。
 *
 * @param {import('playwright-core').Page} page
 * @param {object} cfg 完整配置
 * @param {object} opts {
 *   targetCount?: number, maxSearches?: number, reason?: string,
 *   skipInitialDashboard?: boolean,
 *   dailyCap?: { points:number, searches:number, level:string } 等级对应的每日搜索额度
 * }
 * @returns {Promise<object>} 执行结果
 */
export async function runSearches(page, cfg, opts = {}) {
  const s = cfg.search || {};
  // 仅取上层传的本轮差额次数上限；绝不读旧配置 s.maxSearches
  const optsMax = Number(opts.maxSearches);
  const stopAfterNoGain = Math.max(1, Number(s.stopAfterNoGain ?? 3));
  const minDelay = Math.max(500, Number(s.minDelayMs ?? 2500));
  const maxDelay = Math.max(minDelay, Number(s.maxDelayMs ?? 7000));

  // 等级额度：会员 15 / 银牌 30 / 金牌 60 分（每次 3 分）
  const capPoints = Number(opts.dailyCap?.points) > 0 ? Number(opts.dailyCap.points) : null;
  const capSearches = Number(opts.dailyCap?.searches) > 0 ? Number(opts.dailyCap.searches) : null;
  const capLabel = opts.dailyCap?.level || '当前等级';

  const summary = {
    performed: 0, queries: [], pointsBefore: null, pointsAfter: null, gained: 0,
    stoppedBy: 'unknown', failed: 0, consecutiveErrors: 0,
    dailyCap: capPoints ? { points: capPoints, searches: capSearches, level: capLabel } : null,
    /** 收尾时「积分明细」的读数：{earned, cap, verified, todayTotal}，上层据此判断是否真拿满 */
    panel: null,
    sessionMismatch: false,
    sessionMismatchReason: null,
    noCredit: false,
    networkInterrupted: false,
  };

  /*
   * 网络熔断：断网时不要傻跑满 target 次。
   * 每个失败都会喂给 guard，连续 N 次网络类错误即判定离线、中止本轮。
   */
  const guard = new NetworkGuard({ threshold: 3, name: '搜索' });

  // 移动端模式：切换 UA / 视口，用于覆盖移动端搜索额度
  if (s.mobileMode) {
    await applyMobileMode(page);
    log.info('已启用移动端模式（UA/视口已切换为手机）。');
  }

  // ---- 起始积分：默认读一次仪表盘做身份核对；opts.skipInitialDashboard 可跳过 ----
  let dashBefore = null;
  let dashName = null;
  if (!opts.skipInitialDashboard) {
    dashBefore = await dashboardPoints(page);
    dashName = await dashboardAccountName(page).catch(() => null);
  }
  await safeGoto(page, HOME, { timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(1500);
  const headerBefore = await bingPoints(page);
  const headerName = await bingHeaderIdentity(page);

  const matchResult = evaluateSessionMatch({
    headerPoints: headerBefore, headerName, dashPoints: dashBefore, dashName,
  });
  const mismatched = matchResult.mismatch;

  summary.pointsBefore = dashBefore ?? headerBefore;
  summary.headerBefore = headerBefore;
  summary.headerName = headerName;
  summary.sessionMismatch = mismatched;
  summary.sessionMismatchReason = matchResult.reason || null;

  // 起始身份就对不上：一次搜索也不要做，直接停止。
  if (mismatched) {
    log.error(`⚠ 必应搜索会话不是本账号：${matchResult.reason}`);
    log.error('  已停止搜索（0 次），避免把搜索计入另一个账号。请重置登录后重试。');
    summary.stoppedBy = 'session-mismatch';
    summary.noCredit = true;
    return summary;
  }

  /** 页头读数是否已漂移到其他账号而不可信 */
  let headerUnusable = false;
  const verifiable = s.verifyPoints !== false && summary.pointsBefore != null;
  summary.verifiable = verifiable;
  if (!verifiable) {
    log.warn('无法读取起始积分，本次将主要依赖「积分明细」与目标次数判断。');
  }
  log.info(`开始自动搜索，起始积分：${summary.pointsBefore ?? '未知'}（${dashBefore != null ? 'Rewards 仪表盘' : '页头'}）`);

  const applyPanelRead = (d) => {
    if (!d?.ok) return false;
    panelEarned = d.searchEarned;
    if (d.searchCap) panelCap = d.searchCap;
    if (d.todayTotal != null) panelTodayTotal = d.todayTotal;
    if (panelCap) {
      summary.dailyCap = {
        points: panelCap,
        searches: Math.round(panelCap / POINTS_PER_SEARCH),
        level: capLabel,
        fromPanel: true,
      };
    }
    summary.panel = {
      earned: panelEarned,
      cap: panelCap,
      verified: !!(panelCap && panelEarned != null && panelEarned >= panelCap),
      todayTotal: panelTodayTotal,
    };
    return true;
  };

  let panel = { ok: false };
  let panelEarned = null;
  let panelCap = null;
  let panelTodayTotal = null;
  try {
    panel = await readPointsDetail(page);
  } catch (err) {
    log.debug('读取积分明细失败（忽略）：' + err.message);
  }
  if (applyPanelRead(panel)) {
    log.info(
      `积分明细：今日必应搜索 ${panelEarned}/${panelCap} 分`
      + `${panelTodayTotal ? `（今日积分 ${panelTodayTotal}）` : ''}`,
    );
  } else {
    log.debug('未读到积分明细，本轮按目标次数 + 页头积分变化 + 定期明细探测执行。');
  }

  // 目标次数：按积分明细差额 / 剩余额度计算，不乘任何 2 倍安全上限
  const target = computeSearchTarget({
    panelEarned,
    panelCap: panelCap || capPoints,
    fallbackCapPoints: capPoints,
    fallbackCapSearches: capSearches,
    targetCount: opts.targetCount,
  });

  if (target <= 0) {
    summary.stoppedBy = panelEarned != null && panelCap && panelEarned >= panelCap
      ? 'cap-reached'
      : 'target-reached';
    summary.pointsAfter = summary.pointsBefore;
    if (summary.stoppedBy === 'cap-reached') {
      log.success(`今日搜索额度已满（${panelEarned}/${panelCap} 分），无需再搜。`);
    }
    return summary;
  }

  // 未传 opts.maxSearches 时用 target 本身作为循环上限
  const limit = optsMax > 0 && Number.isFinite(optsMax) ? Math.max(1, Math.floor(optsMax)) : target;
  const goalCount = Math.min(target, limit);
  log.info(`本次目标：${goalCount} 次搜索${optsMax > 0 ? '（按上层本轮上限）' : ''}`);

  // 组装搜索词
  const hot = await collectHotQueries(s, page);
  const generated = generateQueries(Math.max(goalCount * 3, 60), {
    querySource: s.querySource || 'mixed',
    customQueries: s.customQueries || [],
    accountId: cfg.account?.id || null,
  });
  const pool = planQueries({
    target: goalCount,
    hot,
    generated,
    accountId: cfg.account?.id || null,
    hotRatio: (s.querySource === 'hot') ? 1 : 0.35,
  });

  let lastPoints = summary.pointsBefore;
  let noGainStreak = 0;
  let panelStall = 0;
  const earnedPoints = () => Math.max(0, (lastPoints ?? 0) - (summary.pointsBefore ?? 0));

  // 在停滞复核时核对页头身份是否明确串号（不跳仪表盘，只在当前必应页读页头）
  const checkHeaderMismatch = async () => {
    const name = await bingHeaderIdentity(page).catch(() => null);
    const pts = await bingPoints(page).catch(() => null);
    return evaluateSessionMatch({
      headerPoints: pts, headerName: name, dashPoints: dashBefore, dashName,
    });
  };

  const applyStallDecision = (decision, mismatchReason = '') => {
    if (decision.action === 'abort-mismatch') {
      summary.stoppedBy = 'session-mismatch';
      summary.sessionMismatch = true;
      summary.sessionMismatchReason = mismatchReason || decision.reason || 'session-mismatch';
      log.error(`⚠ 确认必应会话串号（${summary.sessionMismatchReason}），立即停止搜索。`);
      return;
    }
    if (decision.action === 'stop-full') {
      summary.stoppedBy = 'cap-reached';
      log.success(`积分明细确认已满：今日搜索 ${panelEarned}/${panelCap} 分，停止搜索。`);
      return;
    }
    // defer-stall：不原地等、不盲目重置计数继续刷，交上层穿插任务与跨账号收尾
    summary.stoppedBy = 'stalled';
    summary.noCredit = false;
    log.warn(
      `搜索停滞且明细未满${decision.lack != null ? `（还差 ${decision.lack} 分）` : '（明细暂不可读）'}，`
      + '挂起本轮，交上层穿插任务与收尾复核。',
    );
  };

  const loopGuardMax = Math.max(goalCount * 3, goalCount + 15);
  for (let loopGuard = 0; loopGuard < loopGuardMax && summary.performed < goalCount; loopGuard++) {
    if (isCancelRequested()) {
      summary.stoppedBy = 'cancelled';
      log.warn(`搜索已中断（已完成 ${summary.performed}/${goalCount} 次）。`);
      break;
    }

    if (guard.isOffline()) {
      summary.stoppedBy = 'network-offline';
      summary.networkInterrupted = true;
      log.error(`网络不可用，搜索在第 ${summary.performed + 1}/${goalCount} 次前中止。`);
      break;
    }

    const query = pool.length ? pool[loopGuard % pool.length] : 'bing';
    log.step(`[${summary.performed + 1}/${goalCount}] 搜索：「${query}」`);

    try {
      await performSearch(page, query);
      guard.recordSuccess();
      summary.consecutiveErrors = 0;
    } catch (err) {
      // 失败不占用 performed 目标名额
      summary.failed += 1;
      const kind = guard.recordFailure(err);
      summary.consecutiveErrors = Math.floor(guard.consecutive);
      summary.lastErrorKind = kind;

      const brief = String(err.message || '').split('\n')[0].slice(0, 120);
      log.warn(kind === 'offline'
        ? `第 ${summary.performed + 1} 次搜索失败（网络）：${brief}`
        : `第 ${summary.performed + 1} 次搜索出错：${brief}`);

      if (guard.isOffline()) {
        summary.stoppedBy = 'network-offline';
        summary.networkInterrupted = true;
        log.error(`已连续 ${guard.totalOffline} 次网络失败，停止搜索并结束本轮搜索阶段。`);
        break;
      }
      continue;
    }
    summary.performed += 1;
    summary.queries.push(query);

    // 浏览行为
    await humanScroll(page, rand(1, 3));

    if (isCancelRequested()) {
      summary.stoppedBy = 'cancelled';
      log.warn(`搜索已中断（已完成 ${summary.performed}/${goalCount} 次）。`);
      break;
    }

    /*
     * 每 3 次读一次「积分明细」复核（开头没读到的也在这里补探）。
     * 明细没涨：核对身份，明确串号才 session-mismatch；否则明细满就停、未满就挂起（stalled）。
     */
    let panelGrewThisRound = false;
    let panelReadableThisRound = false;
    if (summary.performed % 3 === 0) {
      const prevPanelEarned = panelEarned;
      const d = await readPointsDetail(page).catch(() => null);
      panelReadableThisRound = applyPanelRead(d);
      if (panelReadableThisRound) {
        log.info(`积分明细复核：今日搜索 ${panelEarned}/${panelCap} 分`);
        if (panelCap && panelEarned != null && panelEarned >= panelCap) {
          summary.stoppedBy = 'cap-reached';
          log.success(`今日搜索额度已满（${panelEarned}/${panelCap} 分），停止搜索。`);
          break;
        }
        panelGrewThisRound = prevPanelEarned == null || panelEarned > prevPanelEarned;
        if (!panelGrewThisRound) {
          panelStall += 1;
          const m = await checkHeaderMismatch();
          const decision = decideStallAction({
            earned: panelEarned, cap: panelCap, panelReadable: true,
            idMismatch: m.mismatch, panelStall,
          });
          applyStallDecision(decision, m.reason);
          break;
        }
        panelStall = 0;
        noGainStreak = 0;
      } else if (headerUnusable) {
        // 页头不可信且明细读不到：计入不涨，避免一直空跑
        noGainStreak += 1;
      }
    }

    /*
     * 页头积分：正常读一次，最多再 sleepCancelable 一次 1500ms 重读；不跳仪表盘。
     */
    let now = null;
    if (!headerUnusable) {
      now = await bingPoints(page).catch(() => null);
      if (verifiable && (now === null || lastPoints === null || now <= lastPoints)) {
        if (!(await sleepCancelable(1500))) {
          summary.stoppedBy = 'cancelled';
          log.warn(`搜索已中断（已完成 ${summary.performed}/${goalCount} 次）。`);
          break;
        }
        now = await bingPoints(page).catch(() => null);
      }

      if (now != null && lastPoints != null && homeValueMismatch(now, lastPoints)) {
        headerUnusable = true;
        summary.sessionMismatch = true;
        log.warn(
          `⚠ 必应页头读数（${now}）与已知基准（${lastPoints}）差距过大，`
          + '判定页头漂移到其他账号，改用积分明细复核判断额度。',
        );
        now = null;
      }
    }

    if (!headerUnusable) {
      if (now !== null && lastPoints !== null && now > lastPoints) {
        const delta = now - lastPoints;
        if (delta > 50) {
          headerUnusable = true;
          summary.sessionMismatch = true;
          log.warn(`⚠ 页头积分异常增幅 +${delta}（${lastPoints} → ${now}），疑似漂移到其他账号，改用积分明细判断额度。`);
          now = null;
          if (!panelGrewThisRound) noGainStreak += 1;
        } else {
          log.success(`积分 +${delta}（当前 ${now}，来源：页头）`);
          lastPoints = now;
          summary.pointsAfter = lastPoints;
          noGainStreak = 0;
        }
      } else if (!verifiable || panelGrewThisRound || (headerUnusable && panelReadableThisRound)) {
        // 无法校验或明细已确认增长时不计「不涨」
      } else {
        noGainStreak += 1;
        log.info(`本次未检测到积分增长（连续 ${noGainStreak}/${stopAfterNoGain} 次）${now !== null ? `，当前 ${now}` : ''}`);
      }
    } else if (panelReadableThisRound) {
      // 页头不可用时，noGainStreak 由每 3 次一次的 readPointsDetail 是否增长决定
      noGainStreak = panelGrewThisRound ? 0 : noGainStreak + 1;
    }

    // 已知等级额度且差分达标时收工
    if (verifiable && capPoints && earnedPoints() >= capPoints) {
      summary.stoppedBy = 'cap-reached';
      log.success(`今日搜索额度已满：${capLabel}上限 ${capPoints} 分，本次共 +${earnedPoints()} 分。`);
      break;
    }

    // 连续 stopAfterNoGain 次没看到变化 → 立即读一次明细：满就停，未满就挂起
    if (s.autoFillToCap !== false && noGainStreak >= stopAfterNoGain) {
      const d = await readPointsDetail(page).catch(() => null);
      const readable = applyPanelRead(d);
      if (readable && panelCap && panelEarned != null && panelEarned >= panelCap) {
        applyStallDecision({ action: 'stop-full' });
        break;
      }
      const m = await checkHeaderMismatch();
      const decision = decideStallAction({
        earned: panelEarned,
        cap: panelCap,
        panelReadable: readable,
        idMismatch: m.mismatch,
        panelStall,
      });
      applyStallDecision(decision, m.reason);
      break;
    }

    // 搜索间隔：可被取消打断
    if (summary.performed < goalCount) {
      if (!(await sleepCancelable(rand(minDelay, maxDelay)))) {
        summary.stoppedBy = 'cancelled';
        log.warn(`搜索已中断（已完成 ${summary.performed}/${goalCount} 次）。`);
        break;
      }
    }
  }

  if (summary.stoppedBy === 'unknown') {
    summary.stoppedBy = summary.performed >= goalCount ? 'target-reached' : 'finished';
    if (summary.stoppedBy === 'target-reached') log.info('已达到本次搜索目标次数。');
  }

  summary.pointsAfter = lastPoints;
  summary.gained = lastPoints != null && summary.pointsBefore != null
    ? lastPoints - summary.pointsBefore
    : 0;

  /* 收尾复核：只立即读一次积分明细更新 summary.panel，不原地睡眠等待。 */
  if (summary.stoppedBy !== 'cancelled' && summary.stoppedBy !== 'network-offline') {
    const d = await readPointsDetail(page).catch(() => null);
    applyPanelRead(d);
  }

  if (summary.panel) {
    const { earned, cap, verified } = summary.panel;
    if (verified) {
      log.success(`搜索额度已确认拿满（${earned}/${cap} 分）。`);
    } else if (cap && earned != null && earned < cap) {
      if (summary.stoppedBy === 'no-gain' || summary.stoppedBy === 'no-credit') {
        summary.stoppedBy = 'stalled';
        summary.noCredit = false;
      }
      if (summary.stoppedBy !== 'network-offline' && summary.stoppedBy !== 'cancelled' && summary.stoppedBy !== 'session-mismatch') {
        log.warn(
          `搜索额度还差 ${cap - earned} 分（约 ${Math.ceil((cap - earned) / POINTS_PER_SEARCH)} 次），`
          + '交上层穿插任务与跨账号收尾处理。',
        );
      }
    }
  }

  return summary;
}
