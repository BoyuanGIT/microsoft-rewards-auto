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
 *
 * 为什么不再只用必应首页：那里固定只有 6 条，40 次搜索必然把同一批词循环 6 遍，
 * 7 个账号的词和顺序还完全一样——这是同一 IP 上最容易暴露的关联特征。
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
 *   - 积分连续 N 次不再增长（判定已刷满）
 *   - 达到 maxSearches 上限
 *   - 达到目标额度 targetCount
 *
 * @param {import('playwright-core').Page} page
 * @param {object} cfg 完整配置
 * @param {object} opts {
 *   targetCount?: number, reason?: string,
 *   dailyCap?: { points:number, searches:number, level:string } 等级对应的每日搜索额度
 * }
 * @returns {Promise<object>} 执行结果
 */
export async function runSearches(page, cfg, opts = {}) {
  const s = cfg.search || {};
  const maxSearches = Math.max(1, Number(opts.maxSearches ?? s.maxSearches ?? 60));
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
    /** 收尾时「积分明细」的读数：{earned, cap, verified}，上层据此判断是否真拿满 */
    panel: null,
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

  // ---- 起始积分：以 Rewards 仪表盘为账号权威值 ----
  const dashBefore = await dashboardPoints(page);
  const dashName = await dashboardAccountName(page).catch(() => null);
  await safeGoto(page, HOME, { timeout: 45000 }).catch(() => {});
  await page.waitForTimeout(2500);
  const headerBefore = await bingPoints(page);
  const headerName = await bingHeaderIdentity(page);

  /*
   * 页头会话与账号不一致时，页头数值完全不可用（会按别的账号判断额度）。
   * 优先用昵称判定：实测「本账号 个给/2234，页头却显示 生/5489」时，
   * 单看积分可能恰好接近而漏判，比昵称最可靠。
   */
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

  /**
   * 页头是否已不可信（运行期可变）。
   * 开头就错配 -> 直接禁用页头；否则在循环中每轮验算，发现漂移再禁用。
   */
  let headerUnusable = mismatched;

  // 起始积分已知才可做「刷满即停」判定
  const verifiable = s.verifyPoints !== false && summary.pointsBefore != null && summary.pointsBefore > 0;
  if (!verifiable) {
    log.warn('无法读取起始积分，本次将不做「刷满即停」判定，只按次数上限执行。');
  }
  summary.verifiable = verifiable;
  log.info(`开始自动搜索，起始积分：${summary.pointsBefore ?? '未知'}（来源：Rewards 仪表盘）`);

  // 读取账号权威积分（仪表盘），用于搜索过程中的真实校验
  let dashReads = 0;
  const readAuthoritative = async () => {
    dashReads += 1;
    const v = await dashboardPoints(page);
    if (v != null) summary.pointsAfter = v;
    return v;
  };

  /*
   * 首选数据源：积分赚取页的「积分明细」弹层。
   * 上面直接写着「必应搜索 45/60」＝今天已得 45 分、上限 60 分。
   * 有了它就不需要拿积分差去猜「是否刷满」——这是本文件里最可靠的一手数据。
   */
  let panel = { ok: false };
  try {
    panel = await readPointsDetail(page);
  } catch (err) {
    log.debug('读取积分明细失败（忽略）：' + err.message);
  }
  let panelEarned = panel.ok ? panel.searchEarned : null;
  let panelCap = panel.ok ? panel.searchCap : null;
  /** Rewards 面板里的「今日积分 N」（该账号今天实际获得的总积分） */
  let panelTodayTotal = panel.ok ? (panel.todayTotal ?? null) : null;
  if (panel.ok) {
    log.info(
      `积分明细：今日必应搜索 ${panelEarned}/${panelCap} 分`
      + `${panel.todayTotal ? `（今日积分 ${panel.todayTotal}）` : ''}`,
    );
    summary.dailyCap = { points: panelCap, searches: Math.round(panelCap / POINTS_PER_SEARCH), level: capLabel, fromPanel: true };
  } else {
    log.debug(`未读到积分明细（${panel.reason || '未知原因'}），本轮改用等级额度 + 积分增长判断。`);
  }
  const effCap = panelCap || capPoints;
  /** 连续几轮（每轮 3 次搜索）「积分明细」都没涨——说明搜索根本没被计入 */
  let panelStall = 0;

  // 目标次数：优先「积分明细」的剩余额度，其次显式额度，最后等级上限
  let target;
  if (panelEarned != null && effCap) {
    const remain = Math.max(0, Math.ceil((effCap - panelEarned) / POINTS_PER_SEARCH));
    if (remain <= 0) {
      log.success(`今日搜索额度已满（${panelEarned}/${effCap} 分），无需再搜。`);
      summary.stoppedBy = 'cap-reached';
      summary.pointsAfter = summary.pointsBefore;
      // 回填 panel：上层靠它判断「搜索是否已确认拿满」，缺了会被误判成没做完
      summary.panel = { earned: panelEarned, cap: effCap, verified: true, todayTotal: panelTodayTotal };
      return summary;
    }
    target = Math.min(remain, maxSearches);
    log.info(`本次目标：约 ${target} 次搜索（积分明细：还差 ${effCap - panelEarned} 分）`);
  } else {
    const fallback = capSearches && capSearches > 0 ? Math.min(capSearches, maxSearches) : maxSearches;
    target = opts.targetCount && opts.targetCount > 0 ? Math.min(opts.targetCount, maxSearches) : fallback;
    if (opts.targetCount > 0) log.info(`本次目标：约 ${target} 次搜索（依据当日剩余额度）`);
    else if (capSearches) log.info(`本次目标：最多 ${target} 次搜索（${capLabel}每日上限 ${capPoints} 分 / ${capSearches} 次）`);
  }

  // 组装搜索词
  const hot = await collectHotQueries(s, page);
  /*
   * 生成量按目标的三倍取：一是给「跨账号去重」留余量（别的账号今天用过的词会被跳过），
   * 二是原来只多生成 10 条，7 个账号一天下来必然大量重合。
   */
  const generated = generateQueries(Math.max(target * 3, 60), {
    querySource: s.querySource || 'mixed',
    customQueries: s.customQueries || [],
    accountId: cfg.account?.id || null,
  });
  const pool = planQueries({
    target,
    hot,
    generated,
    accountId: cfg.account?.id || null,
    hotRatio: (s.querySource === 'hot') ? 1 : 0.35,
  });

  let lastPoints = summary.pointsBefore;
  let noGainStreak = 0;
  /** 起始基准被判定为过期、已按仪表盘重置过一次（只允许一次，避免真串号时反复重置） */
  let baselineReset = false;
  /** 本次搜索到目前为止累计确认到账的积分 */
  const earnedPoints = () => Math.max(0, (lastPoints ?? 0) - (summary.pointsBefore ?? 0));

  for (let i = 0; i < target; i++) {
    // 用户点了「停止」：立刻退出搜索循环，不再跑满剩余次数
    if (isCancelRequested()) {
      summary.stoppedBy = 'cancelled';
      log.warn(`搜索已中断（已完成 ${summary.performed}/${target} 次）。`);
      break;
    }

    // 已判定离线则立刻中止，不再做无意义的重试
    if (guard.isOffline()) {
      summary.stoppedBy = 'network-offline';
      log.error(`网络不可用，搜索在第 ${i + 1}/${target} 次前中止。`);
      break;
    }

    const query = pool[i];
    log.step(`[${i + 1}/${target}] 搜索：「${query}」`);

    let url = '';
    try {
      url = await performSearch(page, query);
      guard.recordSuccess();
      summary.consecutiveErrors = 0;
    } catch (err) {
      summary.failed += 1;
      const kind = guard.recordFailure(err);
      summary.consecutiveErrors = Math.floor(guard.consecutive);
      summary.lastErrorKind = kind;

      // 断网类错误：只记一行精简日志，不打印完整 Call log 噪声
      const brief = String(err.message || '').split('\n')[0].slice(0, 120);
      if (kind === 'offline') {
        log.warn(`第 ${i + 1} 次搜索失败（网络）：${brief}`);
      } else {
        log.warn(`第 ${i + 1} 次搜索出错：${brief}`);
      }

      // 记录连续失败，用于最终判定
      if (guard.isOffline()) {
        summary.stoppedBy = 'network-offline';
        log.error(`已连续 ${guard.totalOffline} 次网络失败，停止搜索并结束本轮搜索阶段。`);
        break;
      }
      continue;
    }
    summary.performed += 1;
    summary.queries.push(query);

    // 浏览行为
    await humanScroll(page, rand(1, 3));

    // 滚动期间可能已经点了「停止」，这里再查一次，避免还去做积分校验
    if (isCancelRequested()) {
      summary.stoppedBy = 'cancelled';
      log.warn(`搜索已中断（已完成 ${summary.performed}/${target} 次）。`);
      break;
    }

    /*
     * 每 3 次回读一次「积分明细」。
     * 这是唯一能**直接**回答「今天搜索额度还剩多少」的地方，
     * 比页头/仪表盘的积分差靠谱：不用等入账，也不怕读数串账号。
     */
    /*
     * 开头没读到「积分明细」（面板没展开、页面慢、弹层被挡），
     * 跑几次后再试一次：一旦读到，就能按「还差几分」精确收工，
     * 不用退回「积分不涨就停」那种靠猜的判定。
     */
    if (!panel.ok && (i + 1) % 3 === 0) {
      const probe = await readPointsDetail(page).catch(() => null);
      if (probe?.ok) {
        panel = probe;
        panelEarned = probe.searchEarned;
        panelCap = probe.searchCap;
        if (probe.todayTotal != null) panelTodayTotal = probe.todayTotal;
        if (panelCap) {
          summary.dailyCap = {
            points: panelCap,
            searches: Math.round(panelCap / POINTS_PER_SEARCH),
            level: capLabel,
            fromPanel: true,
          };
        }
        log.info(`补读到积分明细：今日必应搜索 ${panelEarned}/${panelCap} 分`);
      }
    }

    if (panel.ok && (i + 1) % 3 === 0) {
      const d = await readPointsDetail(page).catch(() => null);
      if (d?.ok) {
        const grew = panelEarned == null ? true : d.searchEarned > panelEarned;
        panelEarned = d.searchEarned;
        if (d.searchCap) panelCap = d.searchCap;
        if (d.todayTotal != null) panelTodayTotal = d.todayTotal;
        log.info(`积分明细复核：今日搜索 ${panelEarned}/${panelCap} 分`);
        if (panelCap && panelEarned >= panelCap) {
          summary.stoppedBy = 'cap-reached';
          log.success(`今日搜索额度已满（${panelEarned}/${panelCap} 分），停止搜索。`);
          break;
        }
        /*
         * 搜了 3 次、明细一点没动 —— 这不是「额度满了」，而是这次搜索压根没被计入。
         * 实测 acc-7/8/9：跑满 40 次，明细始终 0/60、积分一分没涨，
         * 根因是这些浏览器配置里的必应会话登录的是**另一个账号**。
         *
         * 第一轮没涨就顺手核对一次身份：页头昵称/积分和本账号一致 → 大概率只是
         * 入账延迟，再等一轮（6 次）；明显是另一个账号 → 立刻停，不再白搜。
         * 以前一律等两轮，等于每个串号账号白跑 6 次。
         */
        if (!grew) {
          panelStall += 1;
          log.warn(`最近 3 次搜索没有计入（明细仍是 ${panelEarned}/${panelCap} 分）。`);
          let idMismatch = false;
          if (panelStall === 1 && !headerUnusable) {
            const name = await bingHeaderIdentity(page).catch(() => null);
            const pts = await bingPoints(page).catch(() => null);
            const match = evaluateSessionMatch({
              headerPoints: pts, headerName: name, dashPoints: dashName, dashName,
            });
            idMismatch = match.mismatch;
            if (idMismatch) {
              log.error(`⚠ 必应页头属于另一个账号：${match.reason}`);
            } else {
              log.info('页头身份与本账号一致，判定为入账延迟，再观察一轮…');
            }
          }
          if (idMismatch || panelStall >= 2) {
            summary.stoppedBy = 'no-credit';
            summary.noCredit = true;
            log.error(
              (idMismatch ? '必应会话登的是另一个账号' : '连续两轮搜索都没被计入')
              + '，已停止本轮搜索。'
              + '请在控制台对该账号点「登录本账号」，确认必应首页右上角显示的是本账号。',
            );
            break;
          }
        } else {
          panelStall = 0;
        }
      }
    }

    /*
     * 积分校验策略：
     *   优先用页头（廉价、实时），但**每次都验算它是否属于本账号**。
     *
     * 为什么必须每轮验证：必应页头的会话可能在运行过程中"漂移"到别的账号
     * （实测同一浏览器配置里，页头一会儿是本账号、一会儿是另一个账号的积分），
     * 只在开头判断一次会让后续判定全部错乱 —— 出现「积分 +3210」这种跨账号读数，
     * 并让「刷满即停」逻辑失效。
     */
    let useHeader = !headerUnusable;
    let now = null;
    let gainSource = '';

    if (useHeader) {
      now = await bingPoints(page);
      if (verifiable) {
        // 积分入账有延迟，轮询几次
        for (let w = 0; w < 4 && (now === null || lastPoints === null || now <= lastPoints); w++) {
          // 可取消的等待：点了停止就不用再等满这几次轮询
          if (!(await sleepCancelable(2500))) break;
          const retry = await bingPoints(page);
          if (retry !== null && lastPoints !== null && retry > lastPoints) { now = retry; break; }
          if (retry !== null) now = retry;
        }
      }
      gainSource = '页头';

      /*
       * 立即合理性检查（**不等后面的校准轮次**）：
       * 单次搜索的积分增幅是个位数级别，页头读数若与已知基准相差过大，
       * 几乎必然是页头会话已漂移到别的账号。此时立刻丢弃页头并改读仪表盘，
       * 否则会算出「积分 +3210」这类跨账号读数并污染后续判定。
       */
      if (now != null && lastPoints != null && homeValueMismatch(now, lastPoints)) {
        headerUnusable = true;
        summary.sessionMismatch = true;
        log.warn(
          `⚠ 必应页头读数（${now}）与已知基准（${lastPoints}）差距过大，`
          + '判定页头会话已漂移到其他账号，立即改用仪表盘判断额度。',
        );
        log.warn('  建议对本账号重新「登录」，并确认必应首页显示的是本账号。');
        now = null;            // 丢弃页头读数
        gainSource = '';
        useHeader = false;
      }
    }

    /*
     * 每 3 次搜索（或页头读数可疑时）用仪表盘做权威校验：
     * 若页头与仪表盘差距过大 -> 判定页头属于别的账号，之后本轮永久改用仪表盘。
     */
    const needAuthorityCheck = useHeader && (
      now === null
      || (verifiable && lastPoints != null && now <= lastPoints)
      || (i + 1) % 3 === 0
    );

    if (!useHeader || needAuthorityCheck) {
      await sleepCancelable(1800);
      const dashNow = await readAuthoritative();
      if (dashNow != null) {
        if (useHeader && now != null && homeValueMismatch(now, dashNow)) {
          headerUnusable = true;
          summary.sessionMismatch = true;
          log.warn(
            `⚠ 检测到必应页头读数（${now}）与本账号仪表盘（${dashNow}）不一致，`
            + '判定页头会话已漂移到其他账号，本轮起改用仪表盘判断额度。',
          );
          log.warn('  建议对本账号重新「登录」，并确认必应首页显示的是本账号。');
        }
        now = dashNow;
        gainSource = useHeader && !headerUnusable ? '仪表盘(校准)' : '仪表盘';
      }
    }

    /*
     * 更新基准值。
     * 注意：lastPoints 必须始终保持「本账号的真实分数」语义。
     * 只有当读数来源可信（仪表盘，或页头已通过合理性检查）时才更新基准，
     * 否则会把外来账号的分数固化进基准，导致后续所有比较失真。
     */
    if (now !== null && lastPoints !== null && now > lastPoints) {
      /*
       * 单次搜索的合理增幅上限：正常为个位数。
       * 涨了几百上千分只有两种可能：
       *   a) 页头串到了别的账号 → 丢弃读数，改用仪表盘；
       *   b) **起始基准本身取到了过期缓存** → 仪表盘才对，必须重置基准。
       *
       * (b) 是实测出来的坑：acc-7 起始读 840，之后每轮仪表盘都是 2000+、
       * 每次 +3 正常入账，旧代码把每一笔真实入账都当「异常」丢掉，
       * 基准永远停在 840 → 「连续不涨」永不触发 → 白跑满 40 次还记 0 分。
       */
      const delta = now - lastPoints;
      const implausible = delta > 50;

      if (implausible) {
        if (gainSource.includes('仪表盘') && !baselineReset) {
          baselineReset = true;
          log.warn(
            `⚠ 起始积分 ${summary.pointsBefore} 与仪表盘现读数 ${now} 相差 ${delta}，`
            + '判定起始值取到了过期缓存，已按仪表盘重置基准（不计为本次收益）。',
          );
          summary.baselineResetFrom = summary.pointsBefore;
          summary.pointsBefore = now;
          summary.pointsAfter = now;
          lastPoints = now;
          noGainStreak = 0;
        } else {
          log.warn(
            `⚠ 检测到异常积分增幅 +${delta}（${lastPoints} → ${now}，来源：${gainSource}），`
            + '不符合单次搜索的合理范围，已丢弃该读数（疑似读数串到其他账号）。',
          );
          headerUnusable = true;
          summary.sessionMismatch = true;
          if (gainSource === '页头') {
            // 拿权威值重新校准基准
            const auth = await dashboardPoints(page);
            if (auth != null) lastPoints = auth;
          }
          /*
           * 关键：异常读数也要计入「不涨」。
           * 否则读数一直串号时，不涨计数永远为 0，会一路跑满上限。
           */
          noGainStreak += 1;
        }
      } else {
        log.success(`积分 +${delta}（当前 ${now}，来源：${gainSource}）`);
        lastPoints = now;
        noGainStreak = 0;
        summary.pointsAfter = lastPoints;
      }
    } else if (!verifiable) {
      // 无法校验时只记录，不判定刷满
      noGainStreak = 0;
    } else {
      noGainStreak += 1;
      log.info(`本次未检测到积分增长（连续 ${noGainStreak}/${stopAfterNoGain} 次）${now !== null ? `，当前 ${now}` : ''}`);
    }

    /* 已知等级额度时，拿到上限就直接收工，不用等「连续不涨」 */
    if (verifiable && capPoints && earnedPoints() >= capPoints) {
      summary.stoppedBy = 'cap-reached';
      log.success(`今日搜索额度已满：${capLabel}上限 ${capPoints} 分，本次共 +${earnedPoints()} 分。`);
      break;
    }

    if (verifiable && s.autoFillToCap && noGainStreak >= stopAfterNoGain) {
      /*
       * 连续不涨 ≠ 已刷满（积分入账可滞后几十秒）。
       * 有「积分明细」时以它为准：它写的是今天已得/上限，不涉及入账延迟。
       */
      if (panel.ok) {
        const d = await readPointsDetail(page).catch(() => null);
        if (d?.ok) {
          panelEarned = d.searchEarned;
          if (d.searchCap) panelCap = d.searchCap;
          if (d.todayTotal != null) panelTodayTotal = d.todayTotal;
          if (panelCap && panelEarned >= panelCap) {
            summary.stoppedBy = 'cap-reached';
            log.success(`积分明细确认已满：今日搜索 ${panelEarned}/${panelCap} 分，停止搜索。`);
            break;
          }
          log.info(`积分明细显示还差 ${panelCap - panelEarned} 分，继续搜索。`);
          noGainStreak = 0;
          continue;
        }
      }

      if (capPoints && earnedPoints() >= capPoints - POINTS_PER_SEARCH) {
        summary.stoppedBy = 'cap-reached';
        log.success(`今日搜索额度已满（${earnedPoints()}/${capPoints} 分，${capLabel}），停止搜索。`);
        break;
      }

      log.info(`连续 ${noGainStreak} 次未涨分，等 30 秒后复核（积分入账通常有延迟）…`);
      if (!(await sleepCancelable(25000 + rand(0, 10000)))) {
        summary.stoppedBy = 'cancelled';
        log.warn(`搜索已中断（已完成 ${summary.performed}/${target} 次）。`);
        break;
      }

      const first = await dashboardPoints(page);
      if (first != null && first > lastPoints) {
        log.success(`复核确认延迟入账：积分 +${first - lastPoints}（当前 ${first}），继续搜索。`);
        lastPoints = first;
        summary.pointsAfter = first;
        noGainStreak = 0;
        continue;
      }

      if (!(await sleepCancelable(12000))) {
        summary.stoppedBy = 'cancelled';
        log.warn(`搜索已中断（已完成 ${summary.performed}/${target} 次）。`);
        break;
      }
      const second = await dashboardPoints(page);
      if (second != null && second > lastPoints) {
        log.success(`复核确认延迟入账：积分 +${second - lastPoints}（当前 ${second}），继续搜索。`);
        lastPoints = second;
        summary.pointsAfter = second;
        noGainStreak = 0;
        continue;
      }

      summary.stoppedBy = 'no-gain';
      log.success(`已复核确认：搜索积分不再增长，判定今日搜索已刷满（本次 +${earnedPoints()} 分）。`);
      if (capPoints && earnedPoints() < capPoints - POINTS_PER_SEARCH) {
        log.warn(
          `注意：本次只拿到 ${earnedPoints()} 分，低于${capLabel}的每日上限 ${capPoints} 分。`
          + '可能是今天此前已在别处搜过（额度共用），或微软侧延迟入账超过 1 分钟。',
        );
      }
      break;
    }

    // 搜索间隔：可被取消打断（最长 7 秒，点停止不会干等）
    if (i < target - 1) {
      if (!(await sleepCancelable(rand(minDelay, maxDelay)))) {
        summary.stoppedBy = 'cancelled';
        log.warn(`搜索已中断（已完成 ${summary.performed}/${target} 次）。`);
        break;
      }
    }
  }

  if (summary.stoppedBy === 'unknown') {
    summary.stoppedBy = summary.performed >= target ? 'target-reached' : 'finished';
    if (summary.stoppedBy === 'target-reached') log.info('已达到本次搜索次数上限。');
  }

  summary.pointsAfter = lastPoints;
  summary.gained = (lastPoints ?? 0) - (summary.pointsBefore ?? 0);

  /* 收尾复核：积分明细是「今天到底拿满了没有」的唯一权威答复。
   *
   * 但微软入账会滞后几十秒，刚跑完立刻判「还差 N 次」会冤枉它 ——
   * 差额很常见地只是还没到账。所以差着的时候先安静等一轮再看：
   * 这一轮涨了，说明确实在延迟入账，就再等一轮；两轮过去仍不动，
   * 才认定是「真差」，把差额留给上层补搜（它才是补搜的依据）。 */
  if (panel.ok && summary.stoppedBy !== 'cancelled') {
    const settle = Math.max(0, Number(s.settleMs ?? 45000));
    let d = await readPointsDetail(page).catch(() => null);
    if (d?.ok) {
      panelEarned = d.searchEarned;
      panelCap = d.searchCap || panelCap;
      if (d.todayTotal != null) panelTodayTotal = d.todayTotal;
    }
    let waited = 0;
    while (
      panelCap && panelEarned != null && panelEarned < panelCap
      && waited < 2 && settle > 0 && summary.stoppedBy !== 'network-offline'
    ) {
      const lack = panelCap - panelEarned;
      log.info(`积分明细还差 ${lack} 分，等 ${Math.round(settle / 1000)} 秒确认是否只是入账延迟…`);
      if (!(await sleepCancelable(settle + rand(0, 5000)))) {
        summary.stoppedBy = 'cancelled';
        break;
      }
      const d2 = await readPointsDetail(page).catch(() => null);
      if (!d2?.ok) break;
      const grew = d2.searchEarned > panelEarned;
      panelEarned = d2.searchEarned;
      panelCap = d2.searchCap || panelCap;
      if (d2.todayTotal != null) panelTodayTotal = d2.todayTotal;
      waited += 1;
      if (!grew) break; // 等了没动：不是延迟，是真差
    }

    summary.panel = {
      earned: panelEarned,
      cap: panelCap,
      verified: !!(panelCap && panelEarned != null && panelEarned >= panelCap),
      todayTotal: panelTodayTotal,
    };

    if (panelCap && panelEarned != null) {
      const pct = Math.round((panelEarned / panelCap) * 100);
      log.info(`积分明细复核：今日必应搜索 ${panelEarned}/${panelCap} 分（${pct}%）`);
      if (summary.panel.verified) {
        log.success(`搜索额度已确认拿满（${panelEarned}/${panelCap} 分）。`);
      } else if (summary.stoppedBy !== 'network-offline') {
        log.warn(
          `搜索额度还差 ${panelCap - panelEarned} 分（约 ${Math.ceil((panelCap - panelEarned) / POINTS_PER_SEARCH)} 次），`
          + '将按这个差额继续补搜。',
        );
      }
    }
  } else if (capPoints && summary.stoppedBy !== 'cancelled' && summary.gained < capPoints - POINTS_PER_SEARCH) {
    log.warn(
      `本次搜索 ${summary.performed} 次，只记录到 +${summary.gained} 分（${capLabel}每日上限 ${capPoints} 分）。`
      + '没能读到积分明细，本次无法确认是否拿满。',
    );
  }
  return summary;
}
