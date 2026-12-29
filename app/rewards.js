/**
 * Microsoft Rewards 页面解析：账户信息、积分、额度、每日任务
 *
 * 页面结构（2026-09 实测，rewards.bing.com/dashboard）：
 *   a[href*="/redeem"] p.text-pageHeader   -> 可用积分
 *   #dailyset                              -> 每日活动（卡片内含 bing.com/search 链接）
 *   #streaks                               -> 连续打卡进度（[role=progressbar] aria-label/valuenow/valuemax）
 *   #offers                                -> 福利/月度奖励
 *   cn.bing.com 页头 #id_rh_w / #rh_rwm    -> 实时积分（旧版为 #id_rc）
 */
import { log } from './logger.js';
import { safeGoto, waitForContent } from './net.js';

const DASHBOARD = 'https://rewards.bing.com/dashboard';
const EARN = 'https://rewards.bing.com/earn';

/**
 * 当前页面是否停在 Rewards 仪表盘上（用于 decide 能否复用已加载的页面）。
 *
 * 为什么不只看 host：/earn 与 /dashboard 同在 rewards.bing.com 上，
 * 但 DOM 完全不同 —— 在 /earn 上读仪表盘元素只会读到 null。
 */
function isDashboardUrl(url) {
  return /^https:\/\/rewards\.bing\.com\/dashboard(?:[/?#]|$)/.test(url || '');
}

function toNumSafe(v) {
  const n = Number(String(v ?? '').replace(/[^\d.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

/**
 * 读取 Rewards 仪表盘上的「可用积分」——这是**账号权威值**。
 *
 * 为什么不以必应页头为准：实测发现同一个浏览器配置里，必应页头的登录会话
 * 可能与 Rewards 的账号不一致（页头会停在另一个账号上）。Rewards 侧才是按
 * 账号隔离、可用于判断额度的数据源。
 *
 * @returns {Promise<number|null>}
 */
export async function dashboardPoints(page) {
  try {
    await safeGoto(page, DASHBOARD, { timeout: 60000 });
    await page.waitForTimeout(3500);
    const txt = await page.evaluate(() => {
      const clean = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
      const el = document.querySelector('a[href*="/redeem"] p.text-pageHeader');
      if (el) return clean(el);
      const cand = [...document.querySelectorAll('p')]
        .find((p) => /^[\d,]+$/.test(clean(p)) && String(p.className).includes('pageHeader'));
      return cand ? clean(cand) : null;
    });
    if (txt == null) return null;
    const n = Number(String(txt).replace(/[^\d]/g, ''));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** 读取 Rewards 页面上显示的账号名 */
export async function dashboardAccountName(page) {
  try {
    return await page.evaluate(() => {
      const el = document.querySelector('p.pii, p[class*="pii"]');
      const t = (el?.textContent || '').replace(/\s+/g, ' ').trim();
      return t || null;
    });
  } catch {
    return null;
  }
}

/**
 * 读取必应页头当前显示的**账号身份标识**（用于判断页头是否属于本账号）
 *
 * 为什么需要它：实测发现同一个浏览器配置里，必应页头可能显示**另一个账号**的
 * 昵称与积分（本账号「个 给 / 2234」，页头却显示「生 / 5489」）。
 * 只比积分数值可能恰好接近而误判，直接比昵称更可靠。
 *
 * @returns {Promise<string|null>} 页头昵称，读不到返回 null
 */
export async function bingHeaderIdentity(page) {
  try {
    return await page.evaluate(() => {
      const sels = ['#id_h [aria-label]', '#id_rh_w [aria-label]', '#id_n', '.id_avatar [aria-label]'];
      for (const sel of sels) {
        const el = document.querySelector(sel);
        const v = (el?.getAttribute?.('aria-label') || el?.textContent || '').trim();
        if (v && v.length <= 30 && !/^(登录|Sign in|查看个人资料|账户|Account|设置和快速链接)$/i.test(v)) return v;
      }
      return null;
    });
  } catch {
    return null;
  }
}

/**
 * 判定页头是否属于本账号。
 * 优先比昵称（最可靠），积分数值仅作兜底。
 *
 * @param {{headerPoints?:number|null, headerName?:string|null, dashPoints?:number|null, dashName?:string|null}} v
 * @returns {{mismatch:boolean, reason:string}}
 */
export function evaluateSessionMatch(v) {
  const { headerPoints, headerName, dashPoints, dashName } = v;

  // 1) 昵称对比（取较短者做包含判断：页头常只显示名，Rewards 显示「名 姓」）
  if (headerName && dashName) {
    const norm = (s) => String(s).replace(/\s+/g, '').toLowerCase();
    const hn = norm(headerName);
    const dn = norm(dashName);
    const a = hn.length <= dn.length ? hn : dn;
    const b = a === hn ? dn : hn;
    if (a && b && !b.includes(a)) {
      return { mismatch: true, reason: `昵称不一致（页头「${headerName}」vs 账号「${dashName}」）` };
    }
    // 两边都读到了昵称且匹配，就以昵称为准；不要再拿积分兜底，
    // 否则同一账号两边的积分同步有延迟时会被误判成“另一个账号”。
    if (a && b) return { mismatch: false, reason: '' };
  }

  // 2) 积分对比兜底
  if (homeValueMismatch(headerPoints, dashPoints)) {
    return { mismatch: true, reason: `积分差距过大（页头 ${headerPoints} vs 账号 ${dashPoints}）` };
  }

  return { mismatch: false, reason: '' };
}

/**
 * 真正打开必应首页，核对页头登录的账号是不是 Rewards 这边的本账号。
 * Rewards 页面本身正常不代表必应首页的会话正确；两边分别在浏览器里打开核对。
 * 对不上或读不到身份信息时，调用方必须停止搜索，不能拿错误会话去搜。
 */
export async function verifyBingSession(page, { rewardsSignedIn = true, rewardsName, rewardsPoints } = {}) {
  let dashName = rewardsName === undefined ? null : rewardsName;
  if (!rewardsSignedIn) {
    return {
      status: 'signed-out', mismatch: false, confidence: 'none', reason: 'Rewards 未登录',
      dashName, dashPoints: rewardsPoints ?? null, bingName: null, bingPoints: null,
      at: new Date().toISOString(),
    };
  }
  try {
    if (rewardsName === undefined) dashName = await dashboardAccountName(page).catch(() => null);
    await safeGoto(page, 'https://cn.bing.com/', { timeout: 45000 });
    await page.waitForTimeout(2500);
    let host = '';
    try { host = new URL(page.url()).hostname.toLowerCase(); } catch {}
    if (!['cn.bing.com', 'www.bing.com', 'bing.com'].includes(host)) {
      return {
        status: 'unknown', mismatch: false, confidence: 'none', reason: '没能打开必应首页',
        dashName, dashPoints: rewardsPoints ?? null, bingName: null, bingPoints: null,
        at: new Date().toISOString(),
      };
    }
    const bingName = await bingHeaderIdentity(page).catch(() => null);
    const bingPts = await bingPoints(page).catch(() => null);
    const m = evaluateSessionMatch({
      headerName: bingName, headerPoints: bingPts, dashName, dashPoints: rewardsPoints ?? null,
    });
    const base = {
      mismatch: !!m.mismatch, dashName, dashPoints: rewardsPoints ?? null, bingName, bingPoints: bingPts,
      at: new Date().toISOString(),
    };
    if (m.mismatch) return { ...base, status: 'mismatch', confidence: 'name', reason: m.reason };
    if (bingName && dashName) {
      return { ...base, status: 'ok', confidence: 'name', reason: '必应页头与 Rewards 账号昵称一致' };
    }
    if (bingPts != null && rewardsPoints != null) {
      return { ...base, status: 'ok', confidence: 'points', reason: '昵称未读到，按积分接近判定一致' };
    }
    return { ...base, status: 'unknown', confidence: 'none', reason: '未能读取必应页头和 Rewards 的账号昵称或积分' };
  } catch (e) {
    return {
      status: 'unknown', mismatch: false, confidence: 'none', reason: '核验失败：' + (e?.message || e),
      dashName, dashPoints: rewardsPoints ?? null, bingName: null, bingPoints: null,
      at: new Date().toISOString(),
    };
  }
}

/**
 * 校验必应页头会话是否与 Rewards 账号一致。
 * 不一致意味着「必应会话还停在别的账号上」，此时按页头积分判断会完全跑偏。
 */
export async function checkSessionMatch(page, dashboardValue, dashboardName = null) {
  const headerValue = await bingPoints(page);
  const headerName = await bingHeaderIdentity(page);
  const r = evaluateSessionMatch({
    headerPoints: headerValue, headerName, dashPoints: dashboardValue, dashName: dashboardName,
  });
  return { headerValue, headerName, dashboardValue, dashboardName, match: !r.mismatch, reason: r.reason };
}

/**
 * 两个积分读数是否互相矛盾（据此判断「必应会话停在别的账号」）。
 *
 * 阈值不能太小：同账号的两个界面入账有几分钟延迟，积分不同步是常态
 * （实测曾出现页头 152 / 仪表盘 155）。因此采用「绝对 + 相对」双阈值。
 */
export function homeValueMismatch(headerValue, dashboardValue) {
  if (headerValue == null || dashboardValue == null) return false;
  const diff = Math.abs(headerValue - dashboardValue);
  const base = Math.max(headerValue, dashboardValue);
  // 差 15 分以内且相对差 < 20% 视为同账号
  if (diff <= 15) return false;
  if (base > 0 && diff / base < 0.2) return false;
  return true;
}

/**
 * 读取 Bing 页头积分。
 * 注意：该值反映的是**必应会话**账号，可能与 Rewards 账号不同，
 * 因此只用于「同一次运行内的相对变化」，绝对值必须以仪表盘为准。
 */
export async function bingPoints(page) {
  try {
    const raw = await page.evaluate(() => {
      const parse = (s) => {
        const m = String(s || '').replace(/[\s,]/g, '').match(/\d{2,7}/);
        return m ? Number(m[0]) : null;
      };
      const sels = ['#id_rh_w', '#rh_rwm', '.points-container', '#id_rc', '[class*="points-container"]'];
      const found = [];
      for (const s of sels) {
        const el = document.querySelector(s);
        if (!el) continue;
        const v = parse(el.textContent);
        if (v != null) found.push(v);
      }
      if (found.length) return Math.max(...found);
      // 兜底：在页头区域内找纯数字文本
      const header = document.querySelector('#id_h, #rh_rwm, header');
      if (header) {
        const cand = [...header.querySelectorAll('a, span, div')]
          .map((e) => ({ t: (e.textContent || '').trim(), n: e.children.length }))
          .filter((x) => x.n === 0 && /^\d{3,7}$/.test(x.t.replace(/[,\s]/g, '')));
        if (cand.length) return Number(cand[0].t.replace(/[,\s]/g, ''));
      }
      return null;
    });
    return raw;
  } catch {
    return null;
  }
}

/**
 * 当前页面是不是「登录墙」（未登录被重定向到登录页）。
 *
 * 用途：未登录时 Rewards 会跳到 login.live.com，那里既没有 #streaks 也没有 #dailyset，
 * 后面的等待逻辑会一直等到超时；先识别出来就能立刻给出「请先登录」，而不是让用户干等。
 */
export async function isLoginWall(page) {
  let url = '';
  try { url = page.url() || ''; } catch { /* 忽略 */ }
  if (/login\.live\.com|login\.microsoftonline\.com|login\.microsoft\.com|\/login\b/i.test(url)) return true;
  try {
    return await page.evaluate(() => {
      if (document.querySelector('#i0116, #loginHeader, #tilesHolder, input[type="email"]')) return true;
      const body = document.body ? document.body.innerText || '' : '';
      return /登录以赚取奖励|Sign in to earn|使用 Microsoft 帐户登录/.test(body);
    });
  } catch {
    return false;
  }
}

/**
 * 抓取 Rewards 仪表盘全量信息
 *
 * @param {import('playwright-core').Page} page
 * @param {{reuse?:boolean}} [opts]
 *   reuse=true：页面**已经停在仪表盘上**（典型场景：checkNetwork 刚打开它），
 *   直接读现有 DOM，不再整页刷新一遍。
 *   实测重复 goto 同一个地址要多花 3~5 秒，而且 React 会重新渲染、
 *   后面两个 waitForFunction 又得从头等一遍 —— 一次执行里这样白等 4 次。
 *   只有「页面确定已在仪表盘」时才可传 true；不确定就保持默认。
 * @returns {Promise<object>}
 */
export async function inspect(page, opts = {}) {
  /*
   * reuse 只在「页面确实停在仪表盘」时才成立。这里再核对一次实际 URL：
   * 调用方以为页面在仪表盘、实际却停在 /earn 或站外时，直接读 DOM 会把
   * 仪表盘上的元素全读成 null，然后 30 秒 + 12 秒两个 waitForFunction
   * 依次等满 —— 比老老实实导航一次还慢得多。宁可在这里多花一次判断。
   */
  const reuseOk = opts.reuse === true && isDashboardUrl(page.url());
  if (!reuseOk) await safeGoto(page, DASHBOARD, { timeout: 60000 });
  /*
   * 落在登录页就直接返回「未登录」。
   * 否则下面两个 waitForFunction 会等满 30 秒 + 12 秒，再睡 2.5 秒，加上导航时间，
   * 一个未登录账号要耗掉 100 秒左右（实测 acc-5 就是 20:29:50 → 20:31:30），
   * 批量执行时这些时间全是白等。
   */
  if (await isLoginWall(page)) {
    return {
      url: '',
      signedIn: false,
      points: null,
      rawPoints: null,
      claimable: null,
      level: null,
      streakCards: [],
      tasks: [],
      dailyTasks: [],
      offers: [],
      claimCta: [],
      loginWall: true,
      fetchedAt: new Date().toISOString(),
    };
  }
  // 新版是 React 流式渲染，需要等卡片挂载完成
  await page.waitForFunction(
    () => !!document.querySelector('#streaks') || !!document.querySelector('#dailyset'),
    { timeout: 30000 },
  ).catch(() => {});
  /*
   * #streaks 的卡片是流式渲染的：容器先出现，卡片文字后填。
   * 只等容器会出现「读到了区块但内容为空」的情况（额度显示暂无数据就是这个原因），
   * 所以这里再等到「至少一张卡有文字或进度条」为止。
   */
  await page.waitForFunction(() => {
    const btns = [...document.querySelectorAll('#streaks button')];
    return btns.some((b) => (b.textContent || '').trim().length > 0 || b.querySelector('[role="progressbar"]'));
  }, { timeout: 12000 }).catch(() => {});
  await page.waitForTimeout(2500);

  const data = await page.evaluate(() => {
    const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');

    /*
     * 带分隔符的文本提取。
     *
     * 为什么需要它：React Aria 的 DisclosurePanel 会放一个隐藏的测量层，
     * 导致这些节点的 innerText 直接返回空字符串，而 textContent 是完整的。
     * 直接拼接又会把相邻元素粘在一起（「活动精彩的体育」），所以逐节点插入空格。
     */
    const textWithSpaces = (root) => {
      if (!root) return '';
      const buf = [];
      const walk = (node) => {
        if (node.nodeType === Node.TEXT_NODE) {
          const t = (node.nodeValue || '').trim();
          if (t) buf.push(t);
          return;
        }
        if (node.nodeType !== Node.ELEMENT_NODE) return;
        // 跳过脚本/样式等
        const tag = node.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'NOSCRIPT') return;
        for (const child of node.childNodes) walk(child);
        buf.push(' ');
      };
      walk(root);
      return buf.join('').replace(/\s+/g, ' ').trim();
    };

    /** 取元素的可见文本，innerText 为空时回退到 textContent（带分隔） */
    const textOf = (el) => {
      const t = txt(el);
      if (t) return t;
      return textWithSpaces(el);
    };

    // ---- 可用积分 ----
    let points = null;
    const redeemLink = document.querySelector('a[href*="/redeem"] p.text-pageHeader');
    if (redeemLink) points = txt(redeemLink);
    if (!points) {
      const cand = [...document.querySelectorAll('p')].find((p) => /^[\d,]+$/.test(txt(p)) && p.className.includes('pageHeader'));
      if (cand) points = txt(cand);
    }

    // ---- 可领取积分 ----
    let claimable = null;
    const claimCard = [...document.querySelectorAll('button')].find((b) => /可领取/.test(txt(b)) && /领取/.test(txt(b)));
    if (claimCard) claimable = txt(claimCard);

    // ---- 连续打卡 / 额度 ----
    // 注意：#streaks 里的 button 还包含轮播的左右箭头（内部只有一个 svg，无文字、无进度条），
    // 必须过滤掉，否则会多出几项空标题的假卡片。判据取「有文字 OR 有进度条」，避免误伤
    // 尚未渲染出文字的真空卡。
    const streakCards = [...document.querySelectorAll('#streaks button')]
      .filter((b) => (b.textContent || '').trim().length > 0 || b.querySelector('[role="progressbar"]'))
      .map((b) => {
        const bar = b.querySelector('[role="progressbar"]');
        const spans = [...b.querySelectorAll('span')].map(txt).filter(Boolean);
        const progressText = spans.find((s) => /\d+\s*\/\s*\d+/.test(s)) || null;

        /*
         * 标题回退：新版有些卡片标题不在 <p> 里（或 <p> 为空，被 React Aria 的
         * 隐藏测量层吞掉），直接取 <p> 会得到空字符串，界面上就成了无名卡片。
         * 依次回退到「第一个不含数字的 span」→「整卡文本的第一段」。
         */
        const streakTitle = (() => {
          const own = txt(b.querySelector('p'));
          if (own) return own;
          const spanTitle = spans.find((s) => !/\d/.test(s) && s.length >= 2);
          if (spanTitle) return spanTitle;
          const whole = textOf(b);
          const first = whole.split(/\s{2,}|\n/).map((s) => s.trim())
            .find((s) => s && !/^\d+$/.test(s));
          return first ? first.slice(0, 40) : null;
        })();

        return {
          title: streakTitle,
          progressText,
          now: bar?.getAttribute('aria-valuenow') ?? null,
          max: bar?.getAttribute('aria-valuemax') ?? null,
          points: (() => {
            const plus = spans.find((s) => /\+\s*\d+/.test(s)) || (b.getAttribute('aria-label') || '').match(/\+\s*(\d+)/)?.[0];
            if (plus) return num(plus);
            const cand = [...b.querySelectorAll('span')]
              .filter((el) => !el.closest('[role="progressbar"]'))
              .filter((el) => /^\d+$/.test(txt(el)) && !/\d\s*\/\s*\d/.test(txt(el.parentElement || el)))
              .map(txt);
            return cand.length ? num(cand[cand.length - 1]) : null;
          })(),
          fullText: txt(b) || textOf(b),
        };
      });

    function num(v) {
      if (v == null || String(v).trim() === '') return null;
      const s = String(v).replace(/[^\d.-]/g, '');
      if (!/\d/.test(s)) return null;
      const n = Number(s);
      return Number.isFinite(n) ? n : null;
    }

    // ---- 任务采集（通用）：每日活动 + 新手引导「开始使用 Rewards」等 ----
    const PENDING_RE = /待领取|未完成|去完成|开始|进行中|未领取/;

    /** 根据标题/来源推断任务类型 */
    const categoryOf = (title, origin) => {
      if (/设定奖励目标|奖励目标/.test(title)) return 'reward-goal';
      // 「搜索 N 天」这类连击任务：由搜索步骤驱动、需连续多天，不能当普通访问处理
      if (/搜索\s*\d+\s*天|连续\s*\d+\s*天搜索|搜索连续|搜索.*连续\s*\d+\s*天/.test(title)) return 'search-streak';
      if (origin === 'dailyset') return 'search';
      if (/测验|问答|小测|quiz/i.test(title)) return 'quiz';
      if (/浏览|查看|访问|赚取页面|了解/.test(title)) return 'visit';
      return 'visit';
    };

    /**
     * 从一段容器里提取任务卡。
     *
     * 注意：新版卡片里 `<a>` 自身的 innerText 可能是**空的**（文字与徽标在同级的
     * 外层 div 中），因此文本要取「最近的、有实质文字」的祖先节点。
     */
    /** 从候选段落里挑出「任务标题」：优先含标题样式的，其次第一个非数字段落 */
    const titleOf = (el) => {
      const cands = [...el.querySelectorAll('p, h3, h4, span')]
        .map((p) => ({ t: textOf(p), cls: String(p.className || '') }))
        .filter((x) => x.t && x.t.length >= 3 && !/^[\d,+\s\/]+$/.test(x.t));
      if (!cands.length) return '';
      const strong = cands.find((x) => /Strong|strong|itemHeader|sectionHeader/.test(x.cls));
      return (strong || cands[0]).t.slice(0, 60);
    };

    const cardsFrom = (root, origin) => {
      const out = [];
      for (const el of root.querySelectorAll('a[href], button')) {
        // 承载卡片文字的最小祖先：从元素自身向上，直到文本足够长
        let card = el;
        let t = textOf(el);
        for (let i = 0; i < 4 && t.length < 12 && card.parentElement; i++) {
          card = card.parentElement;
          t = textOf(card);
        }
        if (!t || t.length < 4) continue;

        const hasPoints = /\+\s*\d+/.test(t);
        const hasDone = /已完成|已领取/.test(t);
        const hasPending = PENDING_RE.test(t);
        const pm = t.match(/(\d+)\s*\/\s*(\d+)/);
        const progressComplete = pm ? Number(pm[1]) >= Number(pm[2]) : false;

        /*
         * 排除「区块标题行」：
         * 标题行没有 href、没有点数，且整段只有名称+进度（如「开始使用 Rewards … 2/7 个任务」）
         */
        if (!el.href && !hasPoints && !hasDone && !hasPending) continue;

        const title = titleOf(card) || titleOf(el);
        // 标题太短或就是区块名本身 -> 视为标题行，跳过
        if (!title || /^开始使用 Rewards$/.test(title) || /^到期日期/.test(title) || title.length < 3) continue;

        const ariaTxt = el.getAttribute('aria-label') || card.getAttribute('aria-label') || '';
        const ptsMatch = t.match(/\+\s*(\d+)/) || ariaTxt.match(/\+\s*(\d+)|(\d+)\s*积分/);
        out.push({
          origin,
          title,
          text: t.slice(0, 200),
          href: el.href || null,
          tag: el.tagName,
          points: ptsMatch ? num(ptsMatch[1] || ptsMatch[2]) : null,
          progress: pm ? `${pm[1]}/${pm[2]}` : null,
          progressDone: pm ? Number(pm[1]) : null,
          progressTotal: pm ? Number(pm[2]) : null,
          done: hasDone || progressComplete,
          kind: categoryOf(title, origin),
        });
      }
      return out;
    };

    const taskMap = new Map();
    const pushTasks = (list) => {
      for (const t of list) {
        const key = `${t.origin}|${t.title}|${t.href || ''}`;
        if (!taskMap.has(key)) taskMap.set(key, t);
      }
    };

    // 1) 每日活动
    const dailyset = document.querySelector('#dailyset');
    if (dailyset) pushTasks(cardsFrom(dailyset, 'dailyset'));

    // 2) 新手引导「开始使用 Rewards」——该区块没有 id，靠标题定位
    const onboardingHeading = [...document.querySelectorAll('h1,h2,h3,h4,p,span')]
      .find((el) => /^开始使用 Rewards$/.test(txt(el)));
    if (onboardingHeading) {
      let box = onboardingHeading;
      for (let i = 0; i < 8 && box.parentElement; i++) {
        box = box.parentElement;
        if (/个任务/.test(textOf(box))) break;
      }
      pushTasks(cardsFrom(box, 'onboarding'));
    }

    // 3) 积分赚取页可能嵌在仪表盘里的其他活动区块（有 id 的更稳）
    for (const sel of ['#moreactivities', '#quests']) {
      const el = document.querySelector(sel);
      if (el) pushTasks(cardsFrom(el, 'earn'));
    }

    const tasks = [...taskMap.values()];
    // 保持兼容：dailyTasks 仍指每日活动的搜索任务
    const dailyTasks = tasks.filter((t) => t.origin === 'dailyset');

    // ---- 福利区（可点击的 Offer 卡） ----
    const offers = [...document.querySelectorAll('#offers a')].map((a) => ({
      title: txt(a).slice(0, 80),
      href: a.href || null,
    })).slice(0, 12);

    // ---- 等级 ----
    const levelBadge = txt(document.querySelector('p[class*="rewardsSilverBadgeBg"], p[class*="BadgeBg"]'));
    const continueBtn = [...document.querySelectorAll('button, a')].find((b) => /继续|领取积分/.test(txt(b)));
    const claimCta = [...document.querySelectorAll('a, button')]
      .map((e) => ({ text: txt(e), href: e.href || null, tag: e.tagName }))
      .filter((e) => /领取积分|领取$|立即领取|claim/i.test(e.text))
      .slice(0, 5);

    return {
      url: location.href,
      signedIn: !!(points || levelBadge) && !/登录以赚取奖励/.test(document.body.innerText),
      points,
      claimable,
      level: levelBadge || null,
      streakCards,
      tasks,
      dailyTasks,
      offers,
      claimCta,
      rawPoints: num(points),
    };
  });

  data.fetchedAt = new Date().toISOString();
  return data;
}

/**
 * 只采集任务（不重复抓其他信息时可用）
 * @returns {Promise<Array>} [{origin,title,href,points,progress,done,kind}]
 */
export async function collectTasks(page) {
  const info = await inspect(page);
  return info.tasks || [];
}

/**
 * 分析：得出今天还需搜索多少次
 * 依据：
 *   1) 打卡卡片的 "搜索: x/y"（y>1 时即为搜索额度）
 *   2) 无明确额度时返回 null，交由「积分不再增长即停」逻辑处理
 */
export function analyzeQuota(info) {
  const result = { searchNeed: null, searchTotal: null, searchDone: null, items: [] };
  for (const c of info.streakCards || []) {
    const m = String(c.progressText || '').match(/(\d+)\s*\/\s*(\d+)/);
    if (!m) continue;
    const done = Number(m[1]);
    const total = Number(m[2]);
    const label = /搜索/.test(c.progressText || '') ? 'search'
      : /活动/.test(c.progressText || '') ? 'activity'
        : /签到/.test(c.progressText || '') ? 'checkin'
          : /分钟/.test(c.progressText || '') ? 'minutes' : 'other';
    const item = { kind: label, label: c.title, done, total, remaining: Math.max(0, total - done), text: c.progressText };
    result.items.push(item);
    if (label === 'search' && result.searchNeed === null) {
      result.searchTotal = total;
      result.searchDone = done;
      result.searchNeed = Math.max(0, total - done);
    }
  }
  return result;
}

/**
 * 读取「积分明细」弹层里**今天的活动**明细（积分赚取页右上角的「积分明细」按钮）。
 *
 * 为什么这是最好的数据源：面板上直接写着
 *     今天的活动      积分
 *     必应搜索        45/60
 *     优惠           1,135
 * 也就是「今天靠搜索已经拿到 45 分，今日上限 60 分」——还剩几次一算就知道。
 * 对比之前「拿积分差反推」的做法：不用等入账、不用比基准、不受页头串账号影响、
 * 也不存在「连续 3 次不涨就判定刷满」的误判。
 *
 * @param {import('playwright-core').Page} page
 * @param {{reuse?:boolean}} [opts] reuse=true 表示当前已在 /earn 页，不重新导航
 * @returns {Promise<{ok:boolean, searchEarned:number|null, searchCap:number|null,
 *   todayTotal:number|null, text:string, reason?:string}>}
 */
export async function readPointsDetail(page, opts = {}) {
  const out = { ok: false, searchEarned: null, searchCap: null, todayTotal: null, text: '' };
  try {
    if (!opts.reuse) {
      await safeGoto(page, EARN, { timeout: 60000 });
      await page.waitForTimeout(1500);
    }

    const btn = page.locator('button:has-text("积分明细"), a:has-text("积分明细")').first();
    // 页面是流式渲染，按钮出现的时间不固定（实测有的账号 6 秒后才挂上）
    await btn.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});

    const readGrid = () => page.evaluate(() => {
      const all = [...document.querySelectorAll('*')];
      // 「今天的活动」这个标题往上两层就是整块表格
      const head = all.find((e) => /^今天的活动$/.test((e.textContent || '').trim()));
      const grid = head?.parentElement?.parentElement || null;
      const text = (grid?.innerText || '').replace(/\s+/g, ' ').trim();
      const body = document.body.innerText || '';
      const total = (body.match(/今日积分\s*([\d,]+)/) || [])[1] || null;
      return { text, total, hasRow: /必应搜索/.test(text) };
    });

    /* 面板点开才挂载；已经开着就不要再点（再点会关掉）。最多试两次。 */
    let data = await readGrid();
    for (let attempt = 0; attempt < 2 && !/必应搜索\s*[\d,]+\s*\/\s*[\d,]+/.test(data.text); attempt++) {
      if (await btn.count().catch(() => 0)) {
        await btn.click({ timeout: 8000 }).catch(() => {});
      }
      /*
       * 点开之后等「必应搜索 x/y」这一行真的出现，而不是固定睡 2.6 秒。
       * 面板通常 0.3~0.8 秒就挂好了，固定睡等于每次都白等两秒多；
       * 反过来如果渲染慢，等到 4 秒再放弃也比瞎睡准。
       */
      await page.waitForFunction(() => {
        const all = [...document.querySelectorAll('*')];
        const head = all.find((e) => /^今天的活动$/.test((e.textContent || '').trim()));
        const grid = head?.parentElement?.parentElement;
        return /必应搜索\s*[\d,]+\s*\/\s*[\d,]+/.test((grid?.innerText || '').replace(/\s+/g, ' '));
      }, { timeout: 4000 }).catch(() => {});
      data = await readGrid();
    }

    out.text = data.text || '';
    out.todayTotal = data.total ? Number(String(data.total).replace(/[^\d]/g, '')) : null;

    const m = out.text.match(/必应搜索\s*([\d,]+)\s*\/\s*([\d,]+)/);
    if (m) {
      out.searchEarned = Number(m[1].replace(/[^\d]/g, ''));
      out.searchCap = Number(m[2].replace(/[^\d]/g, ''));
      out.ok = true;
    } else {
      out.reason = data.hasRow ? '面板里有「必应搜索」但没读到 x/y' : '面板未展开或没有「今天的活动」区块';
    }

    // 关掉面板，避免影响后续点击
    if (out.ok) await page.keyboard.press('Escape').catch(() => {});
    return out;
  } catch (err) {
    out.reason = err.message;
    return out;
  }
}

/**
 * 连签卡片的标题是稳定的，用它当锚点从整段文本里切分
 * （/earn 的卡片没有固定 id，但有固定的中文标题）
 */const EARN_STREAK_TITLES = ['必应搜索连续打卡', '每日连续打卡活动', '必应应用连续打卡', 'Edge 浏览连续打卡'];

/**
 * 从「连续打卡任务」区块文本里解析 7 天连签进度。
 *
 * 为什么解析文本而不是读 DOM 属性：这几张卡片没有 progressbar，
 * 7 天进度只以「已完成连续打卡 1 天，共 7 天」这种文案存在。
 * @param {string} text 区块 textContent（空白已压缩）
 */
export function parseEarnStreaks(text) {
  const src = String(text || '').replace(/\s+/g, ' ');
  const out = [];
  for (const title of EARN_STREAK_TITLES) {
    const i = src.indexOf(title);
    if (i < 0) continue;
    // 只截到下一个标题之前，避免串到下一张卡
    const nextIdx = EARN_STREAK_TITLES
      .map((t) => src.indexOf(t, i + title.length))
      .filter((n) => n > i)
      .sort((a, b) => a - b)[0];
    const seg = src.slice(i + title.length, nextIdx || i + title.length + 180);

    const days = seg.match(/连续打卡\s*(\d+)\s*天，共\s*(\d+)\s*天/);
    const daily = seg.match(/(搜索|活动|签到):\s*(\d+)\s*\/\s*(\d+)/);
    const gain = seg.match(/赚取\s*(\d+)\s*积分/);
    out.push({
      title,
      daysDone: days ? Number(days[1]) : null,
      daysTotal: days ? Number(days[2]) : null,
      dailyDone: daily ? Number(daily[2]) : null,
      dailyTotal: daily ? Number(daily[3]) : null,
      dailyLabel: daily ? daily[1] : null,
      gain: gain ? Number(gain[1]) : null,
      notActivated: /如何激活|激活连续打卡/.test(seg),
    });
  }
  return out;
}

/**
 * 打开 /earn 一次，并等到页面骨架渲染出来。
 *
 * 刷新账户、一轮执行收尾都要把这一页上的四块东西读一遍：
 * 连签（readEarnStreaks）、日常任务（fetchDailyTasks）、拼图（fetchQuests）、
 * 积分明细（readPointsDetail）。这四个函数各自都会 `safeGoto(EARN)` ——
 * 也就是**同一个地址整页加载四次**，每次 5~10 秒，光导航就十几二十秒。
 *
 * 现在改成：这里加载一次，之后四个函数都传 `{ reuse: true }` 跳过导航。
 * 它们是纯读 DOM 的，页面不换就不需要重新加载。
 */
export async function openEarn(page, opts = {}) {
  const timeout = Math.max(10000, Number(opts.timeout || 45000));
  await safeGoto(page, EARN, { timeout });
  /*
   * 页面是 React 流式渲染：先出来的是空壳。等任一区块出现即可，
   * 具体内容由各读取函数自己确认（日常任务/拼图本来就有「读不到就再等」的循环）。
   */
  await page.waitForFunction(() => {
    const body = document.body ? document.body.innerText || '' : '';
    return !!document.querySelector('#moreactivities')
      || !!document.querySelector('#quests')
      || /日常任务/.test(body);
  }, { timeout: 15000 }).catch(() => {});
}

/**
 * 读取 /earn 页「连续打卡任务」区块：印章进度 + 各卡 7 天连签进度。
 * 只用于「刷新账户」（dashboard 上没有这些信息），不进入每日执行流程。
 * @param {object} [opts] { reuse: true } 表示页面已经在 /earn 上，跳过导航
 * @returns {Promise<{stamps: {now:number,max:number}|null, items: Array}>}
 */
export async function readEarnStreaks(page, opts = {}) {
  if (opts.reuse) {
    /*
     * 复用已经打开的 /earn：不再整页加载（那是 5~10 秒），改为等「印章进度条」
     * 这个真正的锚点出现。比固定睡 4 秒更快，也更准 —— 页面渲染慢时会等，
     * 渲染快时立刻读。
     */
    await page.waitForFunction(
      () => document.querySelector('[role="progressbar"][aria-label="收集的印章"]')
        || /必应搜索连续打卡|每日连续打卡活动/.test(document.body.innerText || ''),
      { timeout: 8000 },
    ).catch(() => {});
  } else {
    await safeGoto(page, EARN, { timeout: 60000 });
    await page.waitForTimeout(4000);
  }

  const raw = await page.evaluate(() => {
    const clean = (s) => (s || '').replace(/\s+/g, ' ').trim();
    const stampBar = document.querySelector('[role="progressbar"][aria-label="收集的印章"]');

    // 以印章进度条为锚点向上找到同时包含连签卡片的容器，缩小文本范围
    let scope = stampBar;
    for (let i = 0; i < 10 && scope?.parentElement; i++) {
      scope = scope.parentElement;
      if (/必应搜索连续打卡|每日连续打卡活动|必应应用连续打卡|Edge 浏览连续打卡/.test(scope.textContent || '')) break;
    }

    return {
      stamps: stampBar ? {
        now: Number(stampBar.getAttribute('aria-valuenow')),
        max: Number(stampBar.getAttribute('aria-valuemax')),
      } : null,
      text: clean((scope || document.body).textContent).slice(0, 4000),
    };
  });

  return {
    stamps: raw.stamps && Number.isFinite(raw.stamps.max) ? raw.stamps : null,
    items: parseEarnStreaks(raw.text),
  };
}

/** 打开积分赚取页，触发任务列表刷新，并返回未完成的搜索类任务 */
export async function fetchEarnTasks(page) {
  await safeGoto(page, EARN, { timeout: 60000 });
  await page.waitForTimeout(4000);
  const tasks = await page.evaluate(() => {
    const txt = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
    const out = [];
    for (const a of document.querySelectorAll('a[href]')) {
      const href = a.href || '';
      if (!/bing\.com\/search/i.test(href)) continue;
      const t = txt(a);
      if (!t) continue;
      out.push({ title: txt(a.querySelector('p, span')), href, done: /已完成|已领取/.test(t), text: t.slice(0, 160) });
    }
    // 同一个链接可能重复出现，去重
    const seen = new Set();
    return out.filter((t) => (seen.has(t.href) ? false : (seen.add(t.href), true)));
  });
  return tasks;
}

/** 带分隔的文本提取（应对 React Aria 隐藏测量层导致 innerText 为空） */
const TEXT_HELPER = `
  const textWithSpaces = (root) => {
    if (!root) return '';
    const buf = [];
    const walk = (n) => {
      if (n.nodeType === 3) { const t = (n.nodeValue || '').trim(); if (t) buf.push(t); return; }
      if (n.nodeType !== 1) return;
      if (['SCRIPT','STYLE','NOSCRIPT'].includes(n.tagName)) return;
      for (const c of n.childNodes) walk(c);
      buf.push(' ');
    };
    walk(root);
    return buf.join('').replace(/\\s+/g, ' ').trim();
  };
  const txt = (el) => {
    const t = el ? (el.innerText || '').replace(/\\s+/g, ' ').trim() : '';
    return t || textWithSpaces(el);
  };
`;

/**
 * 采集积分赚取页（/earn）上的「拼图任务」（#quests）
 *
 * 这类任务与仪表盘任务不同：**只存在于 /earn 页**，形如
 *   「探索九月流行的时尚… +50  2/4 个任务」 → /earn/quest/<offerId>
 * 且带每日解锁门（完成一格后需等 24 小时才能推进下一格）。
 */
export async function fetchQuests(page, opts = {}) {
  if (!opts.reuse) await safeGoto(page, EARN, { timeout: 60000 });

  /*
   * 采集拼图。
   *
   * 与日常任务同样的坑：该页面会二次渲染，读到空列表可能是撞上了重渲染，
   * 而不是真的没有拼图（实测同一时刻页面上有 4 个拼图链接，采集却返回 0）。
   * 因此「读到空就再等再读」，最多重试若干次。
   */
  let quests = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    quests = await page.evaluate(new Function(`
      ${TEXT_HELPER}
    const box = document.querySelector('#quests');
    if (!box) return [];

    /*
     * 标题定位：每张拼图卡在 DOM 里是一个 h3（标题）+ 状态行。
     * 不能用 closest('div') —— 会抓到包含多张卡的外层容器，导致所有卡标题相同。
     * 改为「在包含该链接的容器内找 h3/h4，取与本卡文本匹配的那个」。
     */
    const out = [];
    for (const a of box.querySelectorAll('a[href*="/earn/quest/"]')) {
      /*
       * 向上找到「只包含这一张卡」的容器：
       * 从链接本身开始逐级上溯，一旦某个祖先里出现了**别的**拼图链接，
       * 就说明上一层已经是列表容器，此时退回上一层作为卡片边界。
       */
      let card = a;
      let t = txt(a);
      for (let i = 0; i < 6 && card.parentElement; i++) {
        const up = card.parentElement;
        const links = [...up.querySelectorAll('a[href*="/earn/quest/"]')];
        const others = links.filter((x) => x.href !== a.href);
        if (others.length > 0) break; // 越界，保留 card 为准
        card = up;
        t = txt(up);
      }
      const pm = t.match(/(\\d+)\\s*\\/\\s*(\\d+)\\s*个任务/);
      const done = pm ? Number(pm[1]) : null;
      const total = pm ? Number(pm[2]) : null;

      // 标题：优先容器内的 h3/h4
      let title = '';
      const hd = card.querySelector('h3, h4');
      if (hd) title = txt(hd);
      if (!title) {
        const ps = [...card.querySelectorAll('p')].map((p) => txt(p))
          .filter((x) => x && x.length >= 4 && !/^[\\d,+\\/\\s]+$/.test(x) && !/个任务|到期日期|状态/.test(x));
        title = ps[0] || '';
      }

      out.push({
        origin: 'quest',
        href: a.href,
        title: String(title).slice(0, 60),
        text: t.slice(0, 200),
        points: (() => {
          const m = t.match(/\\+\\s*([\\d,]+)/) || (a.getAttribute('aria-label') || '').match(/\\+\\s*([\\d,]+)|([\\d,]+)\\s*积分/);
          const raw = m ? (m[1] || m[2] || m[3]) : null;
          return raw != null ? Number(String(raw).replace(/,/g, '')) : null;
        })(),
        progress: pm ? pm[1] + '/' + pm[2] : null,
        progressDone: done,
        progressTotal: total,
        done: done != null && total != null ? done >= total : false,
        kind: 'quest',
      });
    }
    const seen = new Set();
    return out.filter((q) => (seen.has(q.href) ? false : (seen.add(q.href), true)));
  `));

    if (Array.isArray(quests) && quests.length) return quests;
    // 读到空 -> 很可能是二次渲染中，等一会儿再读
    await page.waitForTimeout(2500);
  }

  return quests || [];
}

/**
 * 采集积分赚取页（/earn）上的「日常任务」区块（#moreactivities）
 *
 * 这个区块**只存在于 /earn 页**，仪表盘上完全没有，因此早期只抓仪表盘时被整体漏掉。
 * 实测每个任务卡都是指向站外的普通链接（bing.com/search、spotlight 拼图、Edge 欢迎页等），
 * **必须点击卡片**才会被计入（实测：点击后计数 0/185 → 15/185、积分 +42）。
 *
 * 任务分两类：
 *   search  搜索/问答类（bing.com/search?q=…）—— 点击打开即计分
 *   action  交互类（拼图 imagepuzzle、Edge 欢迎页等）—— 点击打开即计分
 *   referral 邀请好友 —— 不可自动完成，跳过
 */
export async function fetchDailyTasks(page, opts = {}) {
  if (!opts.reuse) await safeGoto(page, EARN, { timeout: 60000 });

  /*
   * 采集「日常任务」区块。
   *
   * 为什么要在循环里重试：实测该页面会**二次渲染** ——
   * 先出现空的 `#moreactivities`（只有「日常任务」4 个字），
   * 过一会儿才填充任务卡；而且外部等待通过后，读取瞬间仍可能撞上重渲染，
   * 拿到的就是空列表。这正是「有时只完成一部分」的来源之一。
   * 因此这里改为「读到空就再等再读」，最多重试若干次。
   */
  let data = null;
  for (let attempt = 1; attempt <= 6; attempt++) {
    data = await page.evaluate(new Function(`
      ${TEXT_HELPER}
    const box = document.querySelector('#moreactivities');
    if (!box) return { found: false, tasks: [], counter: null };

    const head = txt(box);
    const cm = head.match(/日常任务\\s*([\\d,]+)\\s*\\/\\s*([\\d,]+)/);

    const seen = new Set();
    const tasks = [];
    for (const a of box.querySelectorAll('a[href]')) {
      const href = a.href || '';
      if (!href) continue;

      /*
       * 卡片边界：**逐级上溯直到出现「别的」任务链接为止**。
       *
       * 早期用的是「文本够长就停」，这会把卡片撑成整行，
       * 于是相邻任务的「已完成」被算进本卡，导致**未完成的任务被误判为已完成而跳过**
       * （实测：素食汉堡 / 化石精选 显示 +15 未做，却因同行邻居的「已完成」被判 done）。
       */
      let card = a;
      for (let i = 0; i < 8 && card.parentElement; i++) {
        const up = card.parentElement;
        const others = [...up.querySelectorAll('a[href]')].filter((x) => x.href !== href);
        // 出现了别的任务链接 -> 上一层已是列表容器，card 即本卡边界
        if (others.length > 0) break;
        card = up;
      }

      const cardText = txt(card) || txt(a);

      /*
       * 去重键不能只用 href：实测「完成此拼图」与「周中拼图」共用同一个
       * spotlight/imagepuzzle 链接，按 href 去重会直接丢掉一个任务。
       * 改为「href + 标题」联合键，仅对同一张卡的重复渲染去重。
       */
      let title = txt(a.querySelector('p, span, h3, h4'));
      if (!title) title = cardText.slice(0, 40);
      const dedupKey = href + '||' + title;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);

      // 邀请好友类无法自动完成
      const isReferral = /referandearn|邀请好友|将推荐转化为奖励|分享邀请/i.test(href) || /真正的朋友|邀请好友/.test(title);

      let kind = 'action';
      if (isReferral) kind = 'referral';
      else if (/bing\\.com\\/search/i.test(href)) kind = 'search';
      else if (/spotlight\\/imagepuzzle/i.test(href)) kind = 'puzzle';
      else if (/microsoftedgewelcome|microsoft\\.com\\/edge/i.test(href)) kind = 'edge';

      /*
       * 「使用搜索栏赚取 100 积分」这类多天卡的文案是
       *   「第 2 天完成！继续使用搜索栏 1 天即可赚取 100 积分。」
       * 它**不写「已完成」**。注意：「第 N 天完成」只说明前面 N 天已经记上了，
       * **当天这件事仍然要自己做一次才算数**（每天点一遍，点满 3 天才拿 100 分）。
       * 所以绝对不能凭「第 N 天完成」判为已完成 —— 那样当天不会再给按钮，
       * 用户就会白白漏掉一天，最后拿不到这 100 分。
       * 只有两种情形才判完成：卡上真的写了「已完成」，或者天数已经走满（N/N）。
       */
      const dayDone = cardText.match(/第\\s*(\\d+)\\s*天完成/);
      const dayLeft = cardText.match(/继续[^0-9]{0,8}(\\d+)\\s*天/);
      const dayTotal = dayDone ? Number(dayDone[1]) + (dayLeft ? Number(dayLeft[1]) : 0) : 0;
      const dayFull = !!(dayDone && dayTotal > 0 && Number(dayDone[1]) >= dayTotal && !dayLeft);

      tasks.push({
        origin: 'daily',
        href,
        title: String(title).slice(0, 60),
        text: cardText.slice(0, 180),
        points: (() => {
          const m = cardText.match(/\\+\\s*([\\d,]+)/) || (a.getAttribute('aria-label') || '').match(/\\+\\s*([\\d,]+)|([\\d,]+)\\s*积分/);
          const raw = m ? (m[1] || m[2] || m[3]) : null;
          return raw != null ? Number(String(raw).replace(/,/g, '')) : null;
        })(),
        // 「已完成」只在本卡范围内查找，避免被邻居污染
        done: /已完成/.test(cardText) || dayFull,
        // 注意：这里是拼给 new Function 的源码字符串，别用模板字符串，会被外层插值
        progress: dayDone ? (dayDone[1] + '/' + dayTotal + ' 天') : null,
        cardText: cardText.slice(0, 120),
        kind,
      });
    }
    return { found: true, counter: cm ? cm[1] + '/' + cm[2] : null, tasks };
  `));

    // 读到了任务卡 -> 完成；读到空 -> 说明撞上二次渲染，等一会儿再读
    if (data && data.found && ((data.tasks && data.tasks.length > 0) || data.counter)) {
      return data;
    }
    await page.waitForTimeout(2500);
  }

  return data || { found: false, tasks: [], counter: null };
}

/**
 * 解析拼图任务详情页：
 *   - 当前进度（状态: X/Y 个任务）
 *   - 可点击的 CTA（**只在当前可推进的那一格上渲染**）
 *   - 是否属于必须用桌面 App 才能完成的任务
 */
export async function inspectQuest(page, questUrl) {
  await safeGoto(page, questUrl, { timeout: 60000 });
  await page.waitForTimeout(6000);

  return await page.evaluate(new Function(`
    ${TEXT_HELPER}
    const body = txt(document.body);
    const pm = body.match(/状态[:：]\\s*(\\d+)\\s*\\/\\s*(\\d+)/);
    const done = pm ? Number(pm[1]) : null;
    const total = pm ? Number(pm[2]) : null;

    // 需要桌面 App 的任务：页面会明确写出
    const requiresApp = /必须在桌面奖励应用中完成|必须在.{0,10}应用中完成|desktop rewards app/i.test(body);

    /*
     * 逐个子活动卡片解析。
     *
     * 关键特性：CTA **只在「当前可推进的那一格」上渲染**——
     * 已完成的格子、以及还在等 24 小时门（未解锁）的格子都不会有 CTA。
     * 实测：锁定项里连 <a> 都不存在，所以「卡片内有站外链接」等价于「现在可以做这件事」。
     *
     * 因此**不依赖按钮文案**：Rewards 会改文案（早期是「开始规划」，后来变成
     * 「选购同款」），用固定动词白名单会导致 CTA 被整体漏掉、拼图永远不推进。
     */
    const NAV_RE = /^(首页|积分赚取|兑换|关于|邀请好友赚积分|更多活动|必应|Xbox|反馈|简体中文|帮助|常见问题解答|最佳做法|网站地图|隐私声明|使用条款|关于 Microsoft|公司资讯|隐私与 Cookie|关于我们的广告|管理 Cookie|接受|拒绝)$/;
    // 全站页脚链接：即便落在卡片内也要排除
    const FOOTER_URL_RE = /support\\.microsoft|microsoft\\.com\\/about|news\\.microsoft|choice\\.microsoft|go\\.microsoft|account\\/general|xbox\\.com/i;

    const activities = [];
    for (const h of document.querySelectorAll('h3')) {
      // 只处理拼图详情页里的子活动（标题位于活动卡片区域内）
      let card = h;
      let t = txt(h);
      for (let i = 0; i < 4 && card.parentElement; i++) {
        const up = card.parentElement;
        // 越界判定：容器里出现了另一个 h3，说明上层是整块列表
        if (up.querySelectorAll('h3').length > 1) break;
        card = up;
        t = txt(card);
      }

      const heading = txt(h);

      /*
       * 卡片内的行动入口。
       *
       * 关键：「激活任务」这个 CTA 的 href 指向 **rewards.bing.com/dashboard**（站内），
       * 早期为了挡掉全站导航而排除了所有 rewards.bing.com 链接，
       * 结果把唯一能激活拼图的按钮也排除了 —— 未激活的拼图永远停在 0/N。
       * 现在改为：站内链接只放行「激活/开启任务」这类明确动作。
       *
       * 注意：本段处于 new Function 的模板字符串中，正则里的反斜杠必须写成 \\\\。
       */
      const ACT_RE = /激活任务|开启任务|立即激活|启用任务|Activate/i;
      const links = [...card.querySelectorAll('a[href]')]
        .map((a) => ({ text: txt(a).slice(0, 30), href: a.href }))
        .filter((l) => {
          if (!l.text || NAV_RE.test(l.text)) return false;
          if (FOOTER_URL_RE.test(l.href)) return false;
          // 站内链接：仅放行激活类动作，其余（导航/页脚）一律排除
          if (/rewards\\.bing\\.com\\//i.test(l.href)) return ACT_RE.test(l.text);
          return /bing\\.com|microsoft\\.com/i.test(l.href);
        });

      // 有些子活动的动作是 <button>（无 href），也要纳入
      const buttons = [...card.querySelectorAll('button')]
        .map((b) => ({ text: txt(b).slice(0, 30), href: null, isButton: true, disabled: b.hasAttribute('disabled') }))
        .filter((b) => b.text && !NAV_RE.test(b.text) && !b.disabled && /激活|开启|开始|参与|领取|试试|浏览|查看|下载/.test(b.text));

      links.push(...buttons);

      const waiting = /等待\\s*24\\s*小时|完成后等待|天后等待|第二天/i.test(t);
      const doneMark = /已完成|已打卡/.test(t);

      activities.push({
        title: heading.slice(0, 50),
        text: t.slice(0, 220),
        waiting,
        done: doneMark,
        ctas: links,
      });
    }

    return {
      url: location.href,
      title: document.title,
      done, total,
      progress: pm ? pm[1] + '/' + pm[2] : null,
      requiresApp,
      activities,
      // 所有可用 CTA 汇总（供执行器使用）
      ctas: activities.flatMap((a) => a.ctas),
      bodyStart: body.slice(0, 260),
    };
  `));
}

/**
 * 读取仪表盘「每日活动」区块（#dailyset）的逐项完成状态。
 *
 * 为什么需要单独一个函数，而不是复用 fetchDailyTasks()：
 *   1. 每日活动**只存在于仪表盘**，/earn 的 #moreactivities 里没有它们。
 *      拿后者去复核这 3 项，永远 3/3 全部 NOT FOUND —— 于是「剩余」永远是 0，
 *      看起来全好了，实际上是不是真完成根本没人验证过。
 *   2. 点击卡片后必须**回读**才知道有没有真的生效。原实现点完直接返回成功
 *      （click 异常被 catch 吞掉、等不到新标签页也当成功），点空了照样报
 *      「已完成」，用户看到任务还在只能自己再手点一遍。
 *
 * @param {import('playwright-core').Page} page
 * @param {{reload?: boolean}} [opts] reload=false 表示假定当前已在仪表盘，省一次导航
 * @returns {Promise<{found:boolean, items:Array, counter:string|null, doneCount:number, total:number}>}
 */
export async function readDailyset(page, opts = {}) {
  if (opts.reload !== false) {
    await safeGoto(page, DASHBOARD, { timeout: 60000 }).catch(() => {});
  }

  const read = () => page.evaluate(new Function(`
    ${TEXT_HELPER}
    const box = document.querySelector('#dailyset');
    if (!box) return { found: false, items: [], counter: null, doneCount: 0, total: 0 };

    const head = txt(box);
    // 计数形如「活动: 3/3」，个别版式只写「3/3」
    const cm = head.match(/活动\\s*[：:]?\\s*(\\d+)\\s*\\/\\s*(\\d+)/)
      || head.match(/(\\d+)\\s*\\/\\s*(\\d+)/);

    const seen = new Set();
    const items = [];
    for (const a of box.querySelectorAll('a[href]')) {
      const href = a.href || '';
      if (!href) continue;

      // 卡片边界：逐级上溯直到出现「别的」任务链接为止（与 fetchDailyTasks 一致，
      // 否则相邻卡片的「已完成」会污染本卡判断）
      let card = a;
      for (let i = 0; i < 8 && card.parentElement; i++) {
        const up = card.parentElement;
        if ([...up.querySelectorAll('a[href]')].filter((x) => x.href !== href).length > 0) break;
        card = up;
      }

      const cardText = txt(card) || txt(a);
      let title = txt(a.querySelector('p, span, h3, h4')) || cardText.slice(0, 40);
      title = String(title).slice(0, 60);

      const key = href + '||' + title;
      if (seen.has(key)) continue;
      seen.add(key);

      items.push({
        title,
        href,
        done: /已完成/.test(cardText),
        cardText: cardText.slice(0, 120),
      });
    }

    const doneCount = items.filter((i) => i.done).length;
    return {
      found: true,
      items,
      // 区块内的「活动: X/Y」在新版仪表盘上可能被移出容器，兜底用已完成/总数
      counter: cm ? cm[1] + '/' + cm[2] : (items.length ? doneCount + '/' + items.length : null),
      doneCount,
      total: items.length,
    };
  `));

  // #dailyset 同样是流式渲染：容器先出现、卡片后填，读到「空壳」就再等再读
  for (let attempt = 1; attempt <= 4; attempt++) {
    const data = await read().catch(() => null);
    if (data && data.found && (data.items.length > 0 || data.counter)) return data;
    await page.waitForTimeout(1500);
  }
  return (await read().catch(() => null)) || {
    found: false, items: [], counter: null, doneCount: 0, total: 0,
  };
}

/**
 * 判定某个每日活动任务在回读结果里是否真的完成了。
 *
 * 抽成纯函数是为了能单测 —— 这段逻辑一旦判错，就会把「没做成」报成「已完成」，
 * 用户又得自己回去手点一遍（这正是原来的毛病）。
 *
 * @param {{found:boolean, items:Array, total:number, doneCount:number}} after readDailyset() 的结果
 * @param {string} title 任务标题
 * @param {{total:number, doneCount:number}|null} baseline 执行前基线
 */
export function judgeDailysetProgress(after, title, baseline) {
  if (!after || !after.found) return { ok: false, note: '复核失败：仪表盘未读到每日活动区块' };

  const norm = (s) => String(s || '').replace(/\s+/g, '');
  const target = norm(title);
  // 空标题无法核对：不判空就匹配，否则 `t.includes('')` 会命中第一张卡，把任意任务都判成已完成
  if (!target) return { ok: false, note: '任务标题为空，无法核对完成状态' };

  const items = after.items || [];
  const same = items.find((i) => norm(i.title) === target)
    || items.find((i) => {
      const t = norm(i.title);
      return t && (target.includes(t) || t.includes(target));
    });

  if (same && same.done) {
    return { ok: true, note: '已确认完成（回读仪表盘：已完成）', verified: true };
  }
  if (!same) {
    /*
     * 卡片从区块里消失也可能是已完成（Rewards 完成后会重排列表）。
     *
     * 判据只认「卡片总数真的减少了」：
     * 不能用「已完成数变多」兜底 —— 本次点了多项时，别的任务完成也会让这个数字变多，
     * 于是「标题没匹配上/点空了」的项会被顺带判成成功，等于永久漏掉一次。
     * 宁可判「未确认」让人补点（代价小），也不能误报完成（代价是这次白做）。
     */
    const shrunk = baseline && after.total < baseline.total;
    if (shrunk) return { ok: true, note: '已确认完成（卡片已移出列表）', verified: true };
    return { ok: false, note: '卡片已不在页面上，且列表数量没有减少' };
  }
  return { ok: false, note: '卡片仍存在且未标记「已完成」' };
}

export { DASHBOARD, EARN };
