/**
 * 任务执行：每日活动、新手任务（开始使用 Rewards）、可领取积分、积分赚取页
 *
 * 关键教训：仪表盘上「开始使用 Rewards」区块**没有 id**，它的任务（设定奖励目标
 * +50、完成每日任务集 +50、浏览赚取页面 +10）也是 <a href> 而非搜索链接。
 * 早期只解析 #dailyset，导致这些任务被整体漏掉。
 */
import { log } from './logger.js';
import { safeGoto } from './net.js';
import { isCancelRequested } from './cancel.js';
import { titleKey } from './progress.js';
import { matchesSkip } from './taskmatch.js';
import { listSkips } from './skip.js';
import {
  inspect, analyzeQuota, fetchEarnTasks, collectTasks, fetchQuests, inspectQuest,
  fetchDailyTasks, readDailyset, judgeDailysetProgress, DASHBOARD, EARN,
} from './rewards.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (min, max) => Math.floor(min + Math.random() * (max - min + 1));

/**
 * 等当前页面（应当已经是仪表盘）渲染出可用积分与连续打卡区。
 *
 * 为什么需要它：以前每个读取函数都先 `safeGoto(DASHBOARD)` 再固定睡 4 秒。
 * 一个账号一次执行里有 4~5 个函数都要读仪表盘，于是同一个地址整页加载了
 * 四五遍，每遍 4~5 秒纯等待。现在改成「第一个函数负责导航，其余传
 * { reuse: true } 只等锚点」，省掉的是导航 + 固定等待两份开销。
 *
 * 用锚点而不是固定 sleep：渲染快时立刻返回，渲染慢时会等，比盲睡更准。
 */
async function waitDashboardReady(page, timeout = 15000) {
  await page.waitForFunction(() => {
    const hasPoints = !!document.querySelector('a[href*="/redeem"] p.text-pageHeader')
      || [...document.querySelectorAll('p')].some(
        (p) => /^[\d,]+$/.test((p.innerText || '').replace(/\s+/g, ' ').trim())
          && String(p.className).includes('pageHeader'),
      );
    return hasPoints || !!document.querySelector('#streaks') || !!document.querySelector('#dailyset');
  }, { timeout }).catch(() => {});
  await page.waitForTimeout(1200);
}

/**
 * 执行「日常任务」区块（/earn 页 #moreactivities）
 *
 * 这类任务**只存在于 /earn 页**（仪表盘看不到），每个任务卡是站外链接，
 * **必须点击卡片**才计分（实测：点击后计数 0/185 → 15/185、积分 +42）。
 *
 * 与拼图任务的区别：这是「一天内可做完」的清单，通常能一次跑完，
 * 积分 +5 ~ +100 即时到账。
 */
export async function doDailyTasks(page, cfg, opts = {}) {
  const result = { counter: null, total: 0, clicked: 0, skipped: [], userSkipped: [], items: [], remaining: null };
  /*
   * 断点续跑：今天已经回读确认完成过的任务不再点。
   * 页面偶尔会滞后显示「未完成」，重复点击既浪费时间也可能被判定为异常行为。
   */
  const skip = opts.skipTitles || new Set();
  /*
   * 用户点名「永不执行」的卡：直接跳过，不点击、也不进「待人工」。
   * 这类卡每个账号都会收到，所以清单是全局的（见 app/skip.js）。
   */
  const userSkips = listSkips();

  let data;
  try {
    data = await fetchDailyTasks(page);
  } catch (err) {
    log.warn('读取日常任务失败：', err.message);
    return result;
  }

  if (!data.found) {
    log.info('日常任务：未找到该区块（可能该账号不适用）。');
    return result;
  }

  result.counter = data.counter;
  const allPending = (data.tasks || []).filter((t) => !t.done);
  const alreadyDone = allPending.filter((t) => skip.has(titleKey(t.title)));
  const userSkip = allPending.filter((t) => matchesSkip(t.title, userSkips));
  const pending = allPending
    .filter((t) => !skip.has(titleKey(t.title)))
    .filter((t) => !matchesSkip(t.title, userSkips));
  result.userSkipped = userSkip.map((t) => ({ title: t.title, points: t.points, href: t.href }));
  result.total = pending.length;

  if (userSkip.length) {
    log.info(`日常任务：${userSkip.length} 项按「永不执行」清单跳过（${userSkip.map((t) => t.title).join('、')}）。`);
  }

  if (alreadyDone.length) {
    log.info(`日常任务：${alreadyDone.length} 项今天已确认完成过，本次跳过（断点续跑）。`);
  }

  if (!pending.length) {
    log.info(userSkip.length
      ? `日常任务：剩下 ${userSkip.length} 项都在「永不执行」清单里，本次不处理（${data.counter || '—'}）。`
      : `日常任务：全部已完成（${data.counter || '—'}）。`);
    return result;
  }

  log.info(`日常任务 ${data.counter || ''}：发现 ${pending.length} 项待完成。`);
  for (const t of pending) {
    log.info(`   · ${t.title}${t.points ? ` +${t.points}` : ''}  [${t.kind}]`);
  }

  for (const task of pending) {
    if (isCancelRequested()) {
      log.warn(`日常任务已中断（已处理 ${result.clicked}/${pending.length} 项）。`);
      break;
    }
    if (task.kind === 'referral') {
      result.skipped.push({ title: task.title, points: task.points, href: task.href, reason: '需你本人邀请好友' });
      log.info(`跳过「${task.title}」：邀请好友类，需你本人操作。`);
      continue;
    }

    /*
     * 协议型任务：href 不是网址，而是让 Edge 打开自己的界面，例如
     *   microsoft-edge://?ux=searchbar&pc=esb004  ←「使用搜索栏赚取 100 积分」
     *
     * 批量执行时是**后台无头窗口**，没有浏览器外壳，搜索栏浮层不存在，
     * 所以这里只能跳过；界面上这张卡有「一键完成」按钮，
     * 由 app/searchbar.js 开可见窗口 + 系统键盘代做（实测能搜出去）。
     */
    if (task.href && !/^https?:\/\//i.test(task.href)) {
      const short = String(task.href).slice(0, 40);
      result.skipped.push({
        title: task.title, points: task.points, href: task.href,
        reason: '点这张卡右侧的「一键完成」，软件会开窗口代做',
      });
      log.info(`跳过「${task.title}」：这是 Edge 界面里的任务（${short}…），批量执行时没有可见窗口，改由界面上的「一键完成」代做。`);
      continue;
    }

    log.step(`日常任务：「${task.title}」${task.points ? ` +${task.points}` : ''}`);
    try {
      // 每次点击前回到 /earn，保证元素是最新渲染状态
      await safeGoto(page, EARN, { timeout: 60000 });
      await sleep(rand(2000, 3500));

      /*
       * 定位目标卡片必须与采集侧使用**同一套标识**（href + 标题）。
       *
       * 实测：Rewards 会让两个不同任务共用同一个链接
       *   「您听说过这句箴言吗？」与「每日箴言」 → 同一个 Quote of the day
       *   「完成此拼图」与「周中拼图」       → 同一个 spotlight/imagepuzzle
       * 若只按 href 用 find() 定位，永远只会命中 DOM 里的第一张，
       * 另一个任务就会被反复"点空气"，永远无法完成。
       */
      const handle = await page.evaluateHandle((t) => {
        const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
        const box = document.querySelector('#moreactivities');
        if (!box) return null;

        // 与 fetchDailyTasks() 保持一致的卡片边界算法
        const cardOf = (a) => {
          let card = a;
          for (let k = 0; k < 8 && card.parentElement; k++) {
            const up = card.parentElement;
            if ([...up.querySelectorAll('a[href]')].filter((x) => x.href !== a.href).length > 0) break;
            card = up;
          }
          return card;
        };
        const titleOf = (a) => {
          const own = txt(a.querySelector('p, span, h3, h4'));
          if (own) return own;
          return (txt(cardOf(a)) || txt(a)).slice(0, 40);
        };

        const anchors = [...box.querySelectorAll('a[href]')];
        // 1) 优先：href 相同且标题完全相同
        let hit = anchors.find((a) => a.href === t.href && titleOf(a) === t.title);
        if (hit) return hit;
        // 2) 其次：href 相同且标题是前缀关系
        hit = anchors.find((a) => a.href === t.href && (
          titleOf(a).startsWith(t.title) || t.title.startsWith(titleOf(a))
        ));
        if (hit) return hit;
        // 3) 兜底：标题唯一匹配（防 href 因参数变化而不同）
        const byTitle = anchors.filter((a) => titleOf(a) === t.title);
        if (byTitle.length === 1) return byTitle[0];
        return null;
      }, { href: task.href, title: task.title });
      const el = handle.asElement();      if (!el) {
        log.info('    该卡片已不在页面上（可能已完成），跳过。');
        continue;
      }

      const popupPromise = page.context().waitForEvent('page', { timeout: 15000 }).catch(() => null);
      await el.click().catch(() => {});
      const popup = await popupPromise;

      if (popup) {
        await popup.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
        await sleep(rand(4000, 6500));
        await popup.mouse.wheel(0, rand(300, 900)).catch(() => {});
        await sleep(rand(1500, 3000));
        await popup.close().catch(() => {});
      } else {
        await sleep(rand(3500, 5500));
        await page.mouse.wheel(0, rand(300, 800)).catch(() => {});
      }

      result.clicked += 1;
      result.items.push({ title: task.title, points: task.points, kind: task.kind, ok: true });
    } catch (err) {
      log.warn(`    执行失败：${err.message}`);
      result.items.push({ title: task.title, points: task.points, kind: task.kind, ok: false, note: err.message });
    }
    await sleep(rand(1200, 2600));
  }

  // 复核计数
  try {
    await sleep(2500);
    const after = await fetchDailyTasks(page);
    result.counterAfter = after.counter;
    const stillPending = (after.tasks || []).filter((t) => !t.done && t.kind !== 'referral');
    result.remaining = stillPending.length;

    // 只有「点过且复核时确实不在待办里」才记成已完成——断点续跑依赖这个判断
    const stillKeys = new Set(stillPending.map((t) => titleKey(t.title)));
    for (const it of result.items) {
      if (it.ok && !stillKeys.has(titleKey(it.title))) opts.onDone?.(it.title);
    }

    /*
     * 复核时仍未完成的任务分两种，不能一律丢进「待人工」：
     *   A. 本次**点过**它，但没生效  -> 可能是入账延迟或该任务确实需要别的方式
     *   B. 本次**根本没轮到**它（例如共用链接导致点错、被误判已完成而跳过）
     * 只有 A 才适合提示用户；B 属于工具自身问题，应明确标为「未处理」而不是让用户以为要手动做。
     */
    const attemptedTitles = new Set((result.items || []).map((i) => i.title));
    for (const t of stillPending) {
      const wasAttempted = attemptedTitles.has(t.title);
      result.skipped.push({
        title: t.title,
        points: t.points,
        href: t.href,
        reason: wasAttempted ? '已点击但未生效（可能入账延迟）' : '本次未处理（检测到该任务但未执行）',
        attempted: wasAttempted,
      });
    }
    if (stillPending.length) {
      const missed = stillPending.filter((t) => !attemptedTitles.has(t.title)).length;
      if (missed) {
        log.warn(`复核：仍有 ${missed} 项未完成且本次未执行（非需人工任务，属工具未覆盖）。`);
      }
    }
    if (after.counter && after.counter !== data.counter) {
      log.success(`日常任务计数推进：${data.counter} → ${after.counter}`);
    } else if (result.clicked) {
      log.info(`已点击 ${result.clicked} 项，计数为 ${after.counter || '—'}（入账可能有延迟）。`);
    }
  } catch { /* 复核失败不影响主流程 */ }

  return result;
}

/**
 * 执行「拼图任务」（/earn 页 #quests 里的 punchcard）
 *
 * 这类任务的要点：
 *   1. 它们**只存在于 /earn 页**，仪表盘上看不到（早期漏掉的就是它们）
 *   2. 子活动带每日解锁门：完成一格后需等 24 小时才能推进下一格
 *   3. CTA **只在当前可推进的那一格上渲染** —— 找到 CTA 就等于找到了能做的事
 *   4. 部分拼图明确要求「必须在桌面奖励应用中完成」，网页端无法代劳
 */
export async function doQuests(page, cfg) {
  const result = { total: 0, attempted: 0, clicked: 0, needsApp: [], waiting: [], items: [], userSkipped: [] };

  let quests = [];
  try {
    quests = await fetchQuests(page);
  } catch (err) {
    log.warn('读取拼图任务失败：', err.message);
    return result;
  }

  result.total = quests.length;
  if (!quests.length) {
    log.info('拼图任务：没有发现任务。');
    return result;
  }

  /* 「永不执行」清单：整条拼图都可以整条跳过（例如需桌面奖励应用的那种） */
  const userSkips = listSkips();
  const skippedQuests = quests.filter((q) => !q.done && matchesSkip(q.title, userSkips));
  if (skippedQuests.length) {
    quests = quests.filter((q) => q.done || !matchesSkip(q.title, userSkips));
    result.userSkipped = skippedQuests.map((q) => ({ title: q.title, points: q.points, href: q.href }));
    log.info(`拼图任务：${skippedQuests.length} 项按「永不执行」清单跳过（${skippedQuests.map((q) => q.title).join('、')}）。`);
  }

  for (const q of quests) {
    if (isCancelRequested()) {
      log.warn('拼图任务已中断。');
      break;
    }
    if (q.done) {
      log.info(`拼图「${q.title}」已全部完成 ${q.progress}。`);
      result.items.push({ title: q.title, progress: q.progress, ok: true, note: '已完成' });
      continue;
    }

    let info;
    try {
      info = await inspectQuest(page, q.href);
    } catch (err) {
      log.warn(`拼图「${q.title}」解析失败：${err.message}`);
      continue;
    }

    const label = `拼图「${q.title}」${q.points ? ` +${q.points}` : ''} [${info.progress || q.progress || '?'}]`;

    // 必须在桌面 App 内完成
    if (info.requiresApp) {
      result.needsApp.push({ title: q.title, points: q.points, progress: info.progress || q.progress, href: q.href });
      log.warn(`${label} 需要「桌面奖励应用」内完成，网页端无法自动做（页面已明确说明）。`);
      result.items.push({ title: q.title, progress: info.progress, ok: false, note: '需桌面奖励应用' });
      continue;
    }

    // 当前没有可点击的 CTA -> 等待 24 小时门，或已无可推进项
    if (!info.ctas.length) {
      const reason = info.done && info.total != null && info.done >= info.total
        ? '已全部完成'
        : '当前无可执行动作（多为已完成上一格，需等 24 小时解锁下一格）';
      result.waiting.push({ title: q.title, points: q.points, progress: info.progress || q.progress, reason, href: q.href });
      log.info(`${label} 暂无可执行动作：${reason}`);
      result.items.push({ title: q.title, progress: info.progress, ok: false, note: reason });
      continue;
    }

    // 有 CTA -> 逐个点击（新标签页），点击后复核进度
    log.step(`${label} 发现 ${info.ctas.length} 个可执行动作。`);
    const before = info.progress;
    let clickedAny = false;

    for (const cta of info.ctas) {
      result.attempted += 1;
      const ctaDesc = cta.href ? cta.href.slice(0, 70) : `（按钮）${cta.text}`;
      log.step(`  执行 CTA「${cta.text}」 -> ${ctaDesc}`);
      try {
        // 每次点击前回到拼图页，保证元素是最新渲染状态
        await safeGoto(page, q.href, { timeout: 60000 });
        await sleep(rand(2500, 4000));

        /*
         * 定位方式：
         *   有 href 的按 href 精确匹配；
         *   无 href 的（<button> 类，如「试试吧」「下载壁纸」）按文本匹配。
         */
        const handle = await page.evaluateHandle((t) => {
          const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
          const all = [...document.querySelectorAll('a[href], button')];

          /*
           * 定位顺序：href + 文本双重要求 -> 纯 href -> 纯文本。
           *
           * 只按 href 找会有隐患：同一个链接可能被多个 CTA 复用
           * （拼图里多个子活动指向同一个搜索/拼图地址），
           * find() 永远命中第一个，导致点错目标。
           */
          if (t.href) {
            const sameHref = all.filter((e) => e.href === t.href);
            // ① href 一致 + 文本匹配（最可靠）
            const exact = sameHref.find((e) => txt(e) === t.text || txt(e).startsWith(t.text));
            if (exact) return exact;
            // ② href 一致且只有一个 -> 可以直接用
            if (sameHref.length === 1 && !t.text) return sameHref[0];
          }
          // ③ 纯文本匹配（取最短匹配，避免命中整块容器）
          const cands = all.filter((e) => {
            const s = txt(e);
            return s === t.text || (t.text && s.startsWith(t.text));
          });
          cands.sort((a, b) => txt(a).length - txt(b).length);
          return cands[0] || null;
        }, { href: cta.href, text: cta.text });
        const el = handle.asElement();
        if (!el) {
          log.info('    该 CTA 已不在页面上（可能已处理），跳过。');
          continue;
        }

        const popupPromise = page.context().waitForEvent('page', { timeout: 15000 }).catch(() => null);
        await el.click().catch(() => {});
        const popup = await popupPromise;

        if (popup) {
          await popup.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
          await sleep(rand(4000, 6500));
          await popup.mouse.wheel(0, rand(300, 900)).catch(() => {});
          await sleep(rand(1500, 3000));
          await popup.close().catch(() => {});
        } else {
          await sleep(rand(3500, 5500));
          await page.mouse.wheel(0, rand(300, 800)).catch(() => {});
        }
        clickedAny = true;
        result.clicked += 1;
      } catch (err) {
        log.warn(`    执行失败：${err.message}`);
      }
      await sleep(rand(1500, 3000));
    }

    // 复核进度
    try {
      await sleep(2500);
      const recheck = await inspectQuest(page, q.href);
      const after = recheck.progress;
      const advanced = before && after && before !== after;
      if (advanced) log.success(`${label} 进度推进：${before} → ${after}`);
      else if (clickedAny) log.info(`${label} 已执行动作，进度暂仍为 ${after}（入账可能有延迟）。`);
      result.items.push({
        title: q.title,
        progress: after,
        ok: clickedAny,
        note: advanced ? `进度 ${before} → ${after}` : '已执行动作',
      });
    } catch { /* 复核失败不影响主流程 */ }
  }

  return result;
}

/**
 * 通用「访问型」任务执行：打开链接、模拟浏览、必要时点一下页面主按钮
 * 适用于：浏览赚取页面、新手引导类任务、积分赚取页活动
 */
export async function visitTask(page, task) {
  const item = { title: task.title, points: task.points ?? null, ok: false, note: '' };
  try {
    await safeGoto(page, task.href, { timeout: 45000 });
    await sleep(rand(2500, 4500));

    // 有些任务需要一个「领取/开始」之类的点击（排除无障碍跳转与导航项）
    const clicked = await page.evaluate(() => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      const NOISE = /^(跳至内容|跳到主要内容|Skip to|跳转|上一页|下一页|返回|首页|登录)$/;
      const cands = [...document.querySelectorAll('button, a[role="button"]')]
        .filter((b) => {
          const t = txt(b);
          const r = b.getBoundingClientRect();
          return t && t.length < 24 && !NOISE.test(t) && r.width > 0 && r.height > 0
            && /^(领取|开始|立即|继续|查看|浏览|参与|签到|获取)$/.test(t);
        });
      if (cands.length) { cands[0].click(); return txt(cands[0]); }
      return null;
    }).catch(() => null);
    if (clicked) {
      log.info(`  已点击「${clicked}」`);
      await sleep(rand(1800, 3200));
    }

    await page.mouse.wheel(0, rand(300, 900)).catch(() => {});
    await sleep(rand(1200, 2400));
    item.ok = true;
    return item;
  } catch (err) {
    item.note = err.message;
    return item;
  }
}

/**
 * 执行仪表盘上所有可自动完成的任务
 * - kind=search        每日活动的搜索任务（顺带拿分）
 * - kind=visit         访问型（赚取页、新手引导等）
 * - kind=quiz          测验类
 * - kind=reward-goal   设定奖励目标（需要挑选礼品卡，无法自动完成 -> 跳过并提示）
 */
export async function doAllDashboardTasks(page, cfg, opts = {}) {
  const result = {
    attempted: 0,
    completed: 0,      // 已执行（含未回读校验的区块）
    verified: 0,       // 回读后确认真的完成
    failed: 0,         // 点了但确认未生效（需要补做）
    skipped: [],
    userSkipped: [],
    waiting: [],
    items: [],
    totalPending: 0,
    pending: [],
  };
  /** 断点续跑：今天已确认完成的任务不再重复点击 */
  const skip = opts.skipTitles || new Set();

  /** 在仪表盘上定位任务卡片（优先标题文本，其次 URL 前缀） */
  const locateTask = async (task) => {
    const handle = await page.evaluateHandle((t) => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      const links = [...document.querySelectorAll('a[href]')];
      // 1) 标题完全匹配
      let hit = links.find((a) => {
        const card = a.closest('div');
        const s = txt(a) || txt(card);
        return t.title && s.includes(t.title);
      });
      // 2) URL 前缀匹配
      if (!hit && t.href) {
        const base = t.href.split('?')[0];
        hit = links.find((a) => a.href.startsWith(base) && /search|earn|redeem/.test(a.href));
      }
      return hit || null;
    }, { title: task.title, href: task.href });
    return handle.asElement();
  };

  /** 点一次卡片，并等待可能弹出的新标签页；返回是否真的点下去了 */
  const clickOnce = async (el) => {
    /*
     * 这里以前直接 `el.click()`，用的是 context 默认超时（45 秒）。
     *
     * 而每日活动的卡片在轮播里，经常处于「存在但不可见 / inert」的状态：
     * 一旦不可见，Playwright 会一路重试到 45 秒才报错，六张卡就是四分半钟，
     * 日志里那句 "element is not visible" 就是这么来的。
     *
     * 现在改成：先滚动到可见 + 5 秒短超时试一次真点击；失败立刻退回 DOM click
     * （直接调节点的 click()，绕过可见性/inert 检查——锚点照样会开新标签页）。
     * 单张卡最多多花 5 秒，而不是 45 秒。
     */
    const popupPromise = page.context().waitForEvent('page', { timeout: 8000 }).catch(() => null);
    let clicked = false;
    try {
      await el.scrollIntoViewIfNeeded({ timeout: 2000 }).catch(() => {});
      await el.click({ timeout: 5000 });
      clicked = true;
    } catch (err) {
      log.debug(`  正常点击未成功（${String(err.message).split('\n')[0]}），改用 DOM click`);
      clicked = await el.evaluate((node) => {
        try { node.click(); return true; } catch { return false; }
      }).catch(() => false);
    }
    if (!clicked) {
      log.debug('  卡片无法点击（可能已被移出 DOM）');
      return false;
    }

    const popup = await popupPromise;
    if (popup) {
      // 新标签页：这就是真人的行为路径
      await popup.waitForLoadState('domcontentloaded', { timeout: 30000 }).catch(() => {});
      await sleep(rand(3500, 6000));
      await popup.mouse.wheel(0, rand(300, 900)).catch(() => {});
      await sleep(rand(1500, 3000));
      await popup.close().catch(() => {});
      return true;
    }

    // 没有开新标签页，说明是站内跳转
    await sleep(rand(3000, 5000));
    await page.mouse.wheel(0, rand(300, 900)).catch(() => {});
    await sleep(rand(1500, 2500));
    return true;
  };

  /**
   * 回读校验：只有仪表盘上真的变成「已完成」才算成功。
   *
   * 原实现点完立刻返回 ok —— 点击异常被 catch 吞掉、等不到新标签页也当成功、
   * 函数结尾无条件 ok:true。于是「点空了」也会写「已完成」，而任务还挂在页面上，
   * 用户只能自己再去手点一遍。这就是「软件跑了但还得手动补」的根因。
   */
  const verifyDailysetTask = async (task, baseline) => {
    const after = await readDailyset(page, { reload: true });
    return judgeDailysetProgress(after, task.title, baseline);
  };

  /**
   * 按「真人行为」执行任务：在仪表盘上点击卡片本身（target=_blank 会开新标签页）。
   * 直接 page.goto 到目标 URL 时，服务端的归属判定可能不认，导致任务不记积分。
   *
   * 每日活动（origin=dailyset）点击后会回读校验，失败重试一次，仍失败则如实返回失败，
   * 交由外层决定是否退回「直接访问」。
   */
  const clickOnDashboard = async (task, baseline) => {
    await safeGoto(page, DASHBOARD, { timeout: 60000 });
    await sleep(rand(2000, 3500));

    let el = await locateTask(task);
    if (!el) return { ok: false, note: '未在仪表盘上找到该任务卡片' };

    const clicked = await clickOnce(el);
    if (!clicked) return { ok: false, note: '点击卡片失败' };

    // 新手引导等区块暂不可靠回读，保持原行为，但明确标注「未校验」
    if (task.origin !== 'dailyset') {
      return { ok: true, note: '已点击卡片（该区块未做回读校验）', verified: false };
    }

    const first = await verifyDailysetTask(task, baseline);
    if (first.ok) return first;

    // 第一次可能是渲染竞态导致的空点击，重试一次
    log.warn(`  首次点击未确认生效（${first.note}），重试一次…`);
    await safeGoto(page, DASHBOARD, { timeout: 60000 }).catch(() => {});
    await sleep(rand(2000, 3200));

    el = await locateTask(task).catch(() => null);
    if (!el) {
      const again = await verifyDailysetTask(task, baseline);
      return again.ok ? again : { ok: false, note: '重试时卡片已消失，且未能确认完成' };
    }

    if (!(await clickOnce(el))) return { ok: false, note: '重试点击失败' };
    return verifyDailysetTask(task, baseline);
  };

  let info;
  try {
    info = await inspect(page);
  } catch (err) {
    log.warn('读取仪表盘任务失败：', err.message);
    return result;
  }

  const all = info.tasks || [];
  const rawPending = all.filter((t) => !t.done);
  const alreadyDone = rawPending.filter((t) => skip.has(titleKey(t.title)));
  const userSkips = listSkips();
  const userSkip = rawPending.filter((t) => matchesSkip(t.title || t.text, userSkips));
  const pending = rawPending
    .filter((t) => !skip.has(titleKey(t.title)))
    .filter((t) => !matchesSkip(t.title || t.text, userSkips));
  result.userSkipped = userSkip.map((t) => ({ title: t.title, points: t.points, href: t.href }));
  result.totalPending = pending.length;
  result.pending = pending.map((t) => ({ title: t.title, points: t.points, progress: t.progress, origin: t.origin, kind: t.kind }));

  if (userSkip.length) {
    log.info(`仪表盘任务：${userSkip.length} 项按「永不执行」清单跳过（${userSkip.map((t) => t.title).join('、')}）。`);
  }

  if (alreadyDone.length) {
    log.info(`仪表盘任务：${alreadyDone.length} 项今天已确认完成过，本次跳过（断点续跑）：${alreadyDone.map((t) => t.title).join('、')}`);
  }

  /*
   * 每日活动的校验基线。
   * 直接复用 inspect 的结果会有口径差异（inspect 会把多个区块合并去重），
   * 所以这里用**同一个函数**再读一次仪表盘，保证「判定完成」和「判失败」用的是同一把尺。
   * 此时页面就停在仪表盘上，reload=false，几乎不额外耗时。
   */
  let dailysetBaseline = null;
  if (pending.some((t) => t.origin === 'dailyset')) {
    const ds = await readDailyset(page, { reload: false }).catch(() => null);
    if (ds && ds.found) {
      dailysetBaseline = { total: ds.total, doneCount: ds.doneCount };
      log.debug(`每日活动基线：${ds.doneCount}/${ds.total} 已完成（${ds.counter || '—'}）`);
    }
  }

  // 全部待办任务一览（便于核对到底漏没漏）
  if (pending.length) {
    log.info(`发现 ${pending.length} 个待完成任务：`);
    for (const t of pending) {
      log.info(`   · [${t.origin}] ${t.title}${t.points ? ` +${t.points}` : ''}${t.progress ? ` (${t.progress})` : ''}`);
    }
  } else {
    log.info(userSkip.length
      ? `没有要做的任务（剩下 ${userSkip.length} 项在「永不执行」清单里）。`
      : '没有待完成的任务。');
    return result;
  }

  for (const task of pending) {
    if (isCancelRequested()) {
      log.warn(`仪表盘任务已中断（已处理 ${result.completed}/${pending.length} 项）。`);
      break;
    }
    // 设定奖励目标需要挑选礼品卡并确认，属于人工操作
    if (task.kind === 'reward-goal') {
      result.skipped.push(task);
      log.warn(`跳过「${task.title}」：需要你在积分商城中挑选并设定一个奖励目标（人工完成，+${task.points ?? '?'} 分）。`);
      log.info('  入口：https://rewards.bing.com/redeem/?section=shop');
      continue;
    }

    /*
     * 「搜索 N 天」连击任务：由**搜索步骤**驱动，不是独立的页面访问动作。
     *
     * 实测：如「开始使用 Rewards」里的「搜索 7 天 +500」，要求「每天在必应搜索
     * 至少一次、连续七天」。打开 bing.com 首页不会推进它，只有真正执行搜索才会
     * 被记录，而且服务端按天结算（当天一次即够，无法一次跑完）。
     * 所以这里不做冗余访问，只汇报状态并说明推进方式。
     */
    if (task.kind === 'search-streak') {
      const prog = task.progress || '?';
      result.waiting.push({
        title: task.title,
        points: task.points,
        progress: prog,
        reason: '连击任务：需每天在必应搜索至少一次，连续多天才能完成',
        href: task.href,
      });
      log.info(`连击任务「${task.title}」+${task.points ?? '?'} [${prog}]：由本次搜索步骤推进，`
        + '但需每天搜索一次、连续多天，无法在单次运行里跑完。');
      result.items.push({
        title: task.title, points: task.points, ok: false, kind: task.kind, note: '连击任务，由搜索步骤推进',
      });
      continue;
    }

    result.attempted += 1;

    if (task.kind === 'search') {
      /*
       * 每日活动任务：**点击仪表盘上的卡片**是最接近真人的路径
       * （卡片是 target=_blank，会开新标签页）。直接 goto 目标 URL 时服务端
       * 可能不认归属，导致任务不记积分——实测确实如此。
       * 若卡片点击失败，再退回直接访问 URL。
       */
      log.step(`执行每日任务：「${task.title}」${task.points ? ` +${task.points}` : ''}`);
      let verified = false;
      let note = '';
      try {
        const r = await clickOnDashboard(task, dailysetBaseline);
        note = r.note;
        if (r.ok) {
          log.info(`  ${r.note}`);
          verified = true;
        } else {
          log.info(`  ${r.note}，改用直接访问`);
        }
      } catch (err) {
        note = `卡片点击异常：${err.message}`;
        log.info(`  ${note}，改用直接访问`);
      }

      /*
       * 回退：直接访问目标 URL。
       * 服务端不一定认这种归属（所以才优先点卡片），因此访问后**仍要回读确认**，
       * 不能像以前那样只要 goto 成功就记「已完成」。
       */
      if (!verified) {
        try {
          await safeGoto(page, task.href, { timeout: 45000 });
          await sleep(rand(2500, 4500));
          await page.mouse.wheel(0, rand(300, 800)).catch(() => {});
          await sleep(rand(1200, 2200));

          if (task.origin === 'dailyset') {
            const v = await verifyDailysetTask(task, dailysetBaseline);
            verified = v.ok;
            note = v.ok ? '已确认完成（直接访问后回读）' : `直接访问后仍未生效：${v.note}`;
            log.info(`  ${note}`);
          } else {
            verified = true;
            note = '已直接访问（该区块未做回读校验）';
          }
        } catch (err) {
          log.warn(`  任务执行失败：${err.message}`);
          result.items.push({ title: task.title, ok: false, error: err.message, kind: task.kind });
          continue;
        }
      }

      if (verified) {
        result.completed += 1;
        result.verified += 1;
        result.items.push({ title: task.title, ok: true, points: task.points, kind: task.kind, note });
        opts.onDone?.(task.title);
      } else {
        // 如实记失败：以前这里无条件记成功，于是「点了没生效」被当成已完成
        result.failed += 1;
        result.items.push({ title: task.title, ok: false, points: task.points, kind: task.kind, note });
        log.warn(`  「${task.title}」未确认完成（${note}），需要补做。`);
      }
    } else {
      log.step(`执行任务：「${task.title}」${task.points ? ` +${task.points}` : ''}（${task.href.slice(0, 60)}）`);
      const r = await visitTask(page, task);
      if (r.ok) {
        result.completed += 1;
        opts.onDone?.(task.title);
      } else log.warn(`  任务执行失败：${r.note}`);
      result.items.push({ ...r, kind: task.kind, ok: r.ok });
    }

    await sleep(rand(1200, 2800));
  }

  /*
   * 收尾复核：给出「还剩哪些」的真实结论。
   * 每日活动的 +10 与新手任务入账有延迟，因此这里只做一次快速复核。
   *
   * 关键：每日活动的剩余项**必须以仪表盘 #dailyset 为准**。
   * /earn 的 #moreactivities 里根本没有这 3 项，拿它统计永远是 0 —— 看着全绿，
   * 实际上有没有做完根本没人核对（这正是「软件跑完还得自己手点」的另一半原因）。
   */
  try {
    await sleep(2500);
    const after = await inspect(page);
    const stillPending = (after.tasks || []).filter((t) => !t.done);
    result.pendingAfter = stillPending.map((t) => ({
      title: t.title, points: t.points, href: t.href, kind: t.kind, origin: t.origin, progress: t.progress,
    }));
    result.remaining = stillPending.length;
    result.completedVerified = (after.tasks || []).filter((t) => t.done).length;

    // 每日活动逐项回读（与点击校验用同一个函数，口径一致）
    const ds = await readDailyset(page, { reload: false }).catch(() => null);
    if (ds && ds.found) {
      result.dailysetAfter = ds.items.map((i) => ({ title: i.title, done: i.done, href: i.href }));
      result.dailysetCounter = ds.counter;
      const left = ds.items.filter((i) => !i.done);
      if (left.length) {
        log.warn(`每日活动复核（${ds.counter || '—'}）：仍有 ${left.length} 项未完成 —— ${left.map((i) => i.title).join('、')}`);
      } else if (ds.items.length) {
        log.success(`每日活动已全部完成（${ds.counter || `${ds.items.length}/${ds.items.length}`}）。`);
      }
    }

    // 更新需要人工处理的任务（含执行后仍未完成的）
    const manual = stillPending.filter((t) => t.kind === 'reward-goal' || !t.href);
    /*
     * 本次「点了但回读确认未生效」的每日活动项，必须单独列出来。
     * 以前它们被当成成功，用户只能自己发现并手点；现在明确告诉他要补哪几项。
     */
    for (const f of (result.items || [])) {
      if (f.ok !== false || f.kind !== 'search') continue;
      if (manual.some((m) => m.title === f.title)) continue;
      manual.push({
        title: f.title,
        points: f.points,
        href: f.href || null,
        kind: f.kind,
        reason: f.note || '已点击但确认未生效',
      });
    }
    result.skipped = manual;
  } catch { /* 复核失败不影响主流程 */ }

  return result;
}

/** 兼容旧调用：仅完成每日活动的搜索任务 */
export async function doDailySet(page, cfg) {
  const result = await doAllDashboardTasks(page, cfg);
  return {
    attempted: result.attempted,
    completed: result.completed,
    items: result.items.filter((i) => i.kind === 'search'),
  };
}

/** 尝试完成每日测验（实验性：进入测验链接并依次选择选项） */
export async function doQuizzes(page) {
  const result = { attempted: 0, completed: 0 };
  try {
    const tasks = await fetchEarnTasks(page);
    const quizzes = tasks.filter((t) => !t.done && /quiz|测验|问答|问答|小测/i.test(t.text));
    for (const q of quizzes.slice(0, 5)) {
      if (isCancelRequested()) break;
      result.attempted += 1;
      log.step(`尝试完成测验：${q.title || q.href.slice(0, 50)}`);
      await safeGoto(page, q.href, { timeout: 45000 }).catch(() => {});
      await sleep(rand(2500, 4500));
      // 依次点击问答选项
      for (let i = 0; i < 4; i++) {
        const ok = await page.evaluate(() => {
          const opts = [...document.querySelectorAll('a[href*="javascript"], button, div[role="button"]')]
            .filter((b) => {
              const t = (b.innerText || '').trim();
              const r = b.getBoundingClientRect();
              return t.length > 1 && t.length < 80 && r.width > 10 && r.height > 10;
            });
          if (!opts.length) return false;
          opts[Math.floor(Math.random() * opts.length)].click();
          return true;
        }).catch(() => false);
        if (!ok) break;
        await sleep(rand(2000, 4000));
      }
      result.completed += 1;
    }
  } catch (err) {
    log.warn('测验任务失败：', err.message);
  }
  return result;
}

/** 读取奖励仪表盘的可用积分（领取校验用） */
async function dashboardPoints(page, opts = {}) {
  try {
    if (opts.reuse === true) {
      await waitDashboardReady(page, 10000);
    } else {
      await safeGoto(page, DASHBOARD, { timeout: 60000 });
      await page.waitForTimeout(3500);
    }
    const v = await page.evaluate(() => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      const el = document.querySelector('a[href*="/redeem"] p.text-pageHeader');
      if (el) return txt(el);
      const cand = [...document.querySelectorAll('p')].find((p) => /^[\d,]+$/.test(txt(p)) && String(p.className).includes('pageHeader'));
      return cand ? txt(cand) : null;
    });
    const n = Number(String(v ?? '').replace(/[^\d]/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * 领取「可领取」积分
 * 校验：页面成功提示 或 可用积分增加 或 可领取卡片消失（任一成立即判定成功）
 */
export async function claimPoints(page, opts = {}) {
  const result = { claimed: false, amount: null, message: '', pointsBefore: null, pointsAfter: null };
  try {
    if (opts.reuse === true) {
      await waitDashboardReady(page);
    } else {
      await safeGoto(page, DASHBOARD, { timeout: 60000 });
      await page.waitForTimeout(4000);
    }

    const claimCard = await page.evaluate(() => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      const card = [...document.querySelectorAll('button')].find((b) => /可领取/.test(txt(b)) && /领取/.test(txt(b)));
      if (!card) return null;
      const t = txt(card);
      const amount = (t.match(/可领取\s*([\d,]+)/) || [])[1] || null;
      return { text: t, amount };
    });

    if (!claimCard) {
      result.message = '当前没有可领取的积分。';
      log.info(result.message);
      return result;
    }

    // 卡片可能是「可领取 0」，此时无需领取
    const amountNum = Number(String(claimCard.amount ?? '').replace(/[^\d]/g, ''));
    if (claimCard.amount != null && amountNum === 0) {
      result.message = '当前可领取积分为 0，无需领取。';
      log.info(result.message);
      return result;
    }

    result.amount = claimCard.amount;

    // 领取前积分
    result.pointsBefore = await page.evaluate(() => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      const el = document.querySelector('a[href*="/redeem"] p.text-pageHeader');
      return el ? txt(el) : null;
    }).then((v) => Number(String(v ?? '').replace(/[^\d]/g, '')) || null);

    log.info(`发现可领取积分：${claimCard.amount ?? '未知'}，尝试领取…`);

    // 打开领取面板
    await page.evaluate(() => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      const card = [...document.querySelectorAll('button')].find((b) => /可领取/.test(txt(b)) && /领取/.test(txt(b)));
      card?.click();
    });
    await page.waitForTimeout(2500);

    /*
     * 领取面板里可能同时有**多个**待领取项（实测 acc-2 就有两个：
     * 「积分上限 900 积分 必应 Star 奖励」与「90 积分 默认搜索奖励」）。
     * 早期只点 cands[0]，第二个永远领不到。
     *
     * 注意：点击后条目的文案不一定立刻变成「已领取」（有的会直接消失、
     * 有的要等积分入账），所以**不能只靠文案判断**，
     * 否则会对同一条目反复点击直到次数用尽。
     * 这里改为「记录已点击过的条目文案，且检测条目集合是否缩小」，
     * 一旦连续两次没有进展就立即停止。
     */
    const claimedItems = [];
    const clickedLabels = new Set();
    let noProgress = 0;
    const MAX_CLAIM_ROUNDS = 8;

    /** 读取当前面板里「待领取」条目的文案列表 */
    const readPendingLabels = () => page.evaluate(() => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      return [...document.querySelectorAll('button, a')]
        .map((b) => txt(b))
        .filter((t) => /待领取/.test(t) && !/可领取/.test(t))
        .map((t) => t.slice(0, 80));
    }).catch(() => []);

    for (let round = 0; round < MAX_CLAIM_ROUNDS; round++) {
      if (isCancelRequested()) break;
      const pendingBefore = await readPendingLabels();
      if (!pendingBefore.length) break;   // 没有待领取项了

      const clicked = await page.evaluate((seen) => {
        const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
        const cands = [...document.querySelectorAll('button, a')]
          .map((b) => ({ b, t: txt(b) }))
          .filter(({ b, t }) => {
            if (/可领取/.test(t)) return false;                     // 外层入口卡片
            if (!/待领取|领取积分|立即领取/.test(t)) return false;
            if (b.hasAttribute('disabled')) return false;
            if (seen.includes(t.slice(0, 80))) return false;        // 已点过的不再点
            return true;
          });
        // 优先带「待领取」的具体条目
        const pick = cands.find(({ t }) => /待领取/.test(t)) || cands[0];
        if (!pick) return null;
        pick.b.click();
        return pick.t.slice(0, 80);
      }, [...clickedLabels]);

      if (!clicked) break;   // 剩下的都点过了

      clickedLabels.add(clicked);
      claimedItems.push(clicked);
      log.step(`点击领取（第 ${round + 1} 项）：「${clicked}」`);
      await page.waitForTimeout(rand(3500, 5000));

      /*
       * 判断是否真有进展：待领取条目数减少，或者出现了成功提示。
       * 连续 2 次没进展就停止，避免无意义的重复点击。
       */
      const pendingAfter = await readPendingLabels();
      const progressed = pendingAfter.length < pendingBefore.length;
      if (!progressed) {
        noProgress += 1;
        if (noProgress >= 2) {
          log.info('    领取面板没有进一步变化，停止继续点击。');
          break;
        }
      } else {
        noProgress = 0;
      }

      // 面板关闭了就重新打开，以便继续领下一项
      if (!pendingAfter.length) {
        const reopened = await page.evaluate(() => {
          const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
          const card = [...document.querySelectorAll('button')].find((b) => /可领取/.test(txt(b)) && /领取/.test(txt(b)));
          if (!card) return false;
          card.click();
          return true;
        });
        if (!reopened) break;    // 入口卡片消失 = 全部领完
        await page.waitForTimeout(2500);
      }
    }

    if (!claimedItems.length) {
      result.message = '未找到「领取积分」按钮。';
      log.warn(result.message);
      return result;
    }

    // 校验一：页面是否提示领取成功
    const successHint = await page.evaluate(() => /已成功领取|领取成功/.test(document.body.innerText || '')).catch(() => false);

    // 校验二：可用积分是否增加
    result.pointsAfter = await dashboardPoints(page);
    const gained = (result.pointsBefore != null && result.pointsAfter != null)
      ? result.pointsAfter - result.pointsBefore : null;

    // 校验三：可领取卡片是否消失
    const stillThere = await page.evaluate(() => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      return [...document.querySelectorAll('button')].some((b) => /可领取/.test(txt(b)) && /领取/.test(txt(b)));
    }).catch(() => true);

    result.claimedItems = claimedItems;
    result.claimed = successHint || (gained != null && gained > 0) || !stillThere;
    if (result.claimed) {
      const n = claimedItems.length;
      result.message = gained > 0
        ? `已领取 ${n} 项积分 +${gained}（当前 ${result.pointsAfter}）`
        : `已领取 ${n} 项（${claimCard.amount ?? ''} 积分）`;
      log.success(result.message);
    } else {
      result.message = '已点击领取，但未检测到积分变化，可能稍后到账。';
      log.warn(result.message);
    }
    return result;
  } catch (err) {
    result.message = `领取积分出错：${err.message}`;
    log.warn(result.message);
    return result;
  }
}

/**
 * 「移动应用签到」检测
 *
 * 实测结论（2026-09）：
 *   该任务必须在手机上的必应 App 内签到才会被记录，网页端（含移动端 UA 模拟）
 *   只有一张「移动应用 签到: x/1」的状态卡片，页面内不存在任何可触发签到的端点，
 *   唯一的链接是 App 下载地址 https://bingapp.microsoft.com/bing。
 *   因此这里只做「准确检测 + 明确提示」，不伪造完成动作。
 */
export async function checkMobileApp(page, cfg, opts = {}) {
  const result = { applicable: true, done: null, total: null, remaining: null, canAutoDo: false, message: '' };
  try {
    if (opts.reuse === true) {
      await waitDashboardReady(page);
    } else {
      await safeGoto(page, DASHBOARD, { timeout: 60000 });
      await page.waitForTimeout(4000);
    }

    const card = await page.evaluate(() => {
      const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      const btn = [...document.querySelectorAll('#streaks button, button')]
        .find((b) => /移动应用|必应应用/.test(txt(b)) && /签到|已完成/.test(txt(b)));
      if (!btn) return null;
      const t = txt(btn);
      const m = t.match(/(\d+)\s*\/\s*(\d+)/);
      return { text: t, done: m ? Number(m[1]) : null, total: m ? Number(m[2]) : null };
    });

    if (!card) {
      result.applicable = false;
      result.message = '当前账号没有「移动应用签到」任务（或页面结构已变化）。';
      log.info('移动应用签到：未找到该任务，跳过。');
      return result;
    }

    result.done = card.done;
    result.total = card.total;
    result.remaining = card.done != null && card.total != null ? Math.max(0, card.total - card.done) : null;

    if (result.remaining === 0) {
      result.message = '今日移动应用签到已完成。';
      log.success(`移动应用签到：已完成（${card.done}/${card.total}）。`);
    } else {
      result.message =
        '今日移动应用签到未完成。该任务只能在手机上的「必应」App 内签到，网页端无法自动完成。' +
        '如需拿这 5 分，请用手机打开必应 App 完成一次签到；其余任务本工具已自动处理。';
      log.warn(`移动应用签到：未完成（${card.done}/${card.total}）—— 必须在手机必应 App 内签到，网页端无法自动完成。`);
      log.info('  下载/打开入口：https://bingapp.microsoft.com/bing');
    }
    return result;
  } catch (err) {
    result.message = '检查移动应用签到失败：' + err.message;
    log.warn(result.message);
    return result;
  }
}

/** 访问积分赚取页，触发服务端任务刷新（略带浏览行为） */
export async function visitEarn(page) {
  try {
    await safeGoto(page, EARN, { timeout: 60000 });
    await page.waitForTimeout(rand(2500, 5000));
    await page.mouse.wheel(0, rand(400, 1000)).catch(() => {});
    await page.waitForTimeout(rand(1000, 2500));
    log.success('已刷新积分赚取页。');
    return true;
  } catch (err) {
    log.warn('访问积分赚取页失败：', err.message);
    return false;
  }
}

export { analyzeQuota };
