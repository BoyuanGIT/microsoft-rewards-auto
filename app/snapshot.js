/**
 * 账户快照：把 inspect() 抓到的完整仪表盘信息压成可长期保存的结构
 *
 * 为什么要单独一个模块：
 *   1. inspect() 抓的东西很多（含每张卡的 200 字正文），直接塞进 state.json
 *      会让文件迅速膨胀，所以这里做裁剪与字段白名单；
 *   2. 独立出来便于单测，不必启动浏览器。
 */

/** 本地日期键 YYYY-MM-DD（Rewards 的「今日」按本机日期判断，和 history.date 同口径） */
export function localDateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/**
 * 「积分明细」里的今日积分 → 快照记录。
 * 读不到就是 null，不伪造 0，也不退回「本地运行差额累加」——那会混进
 * 任务奖励、异常跳变，且重新登录后仍显示历史累计，用户看到的就不是今日所得。
 */
export function makeTodayPoints(total) {
  const n = num(total);
  if (n == null) return null;
  return { date: localDateKey(), total: n, at: new Date().toISOString() };
}

/** 某账号快照里属于 dateKey 这一天的今日积分；不是今天或没读到返回 null */
export function earnedTodayFromSnapshot(snapshot, dateKey = localDateKey()) {
  const p = snapshot && snapshot.todayPoints;
  if (!p || p.date !== dateKey) return null;
  const n = num(p.total);
  return n == null ? null : n;
}

/** 截断数组，非数组返回空数组 */
function cut(arr, n) {
  return Array.isArray(arr) ? arr.slice(0, n) : [];
}

/** 转数字：容忍 "7,838" 这类带千分位的文本，非数字返回 null */
function num(v) {
  if (v == null || v === '') return null;
  const s = String(v).replace(/[^\d.-]/g, '');
  if (!/\d/.test(s)) return null; // "未知" 之类清洗后为空，不能当成 0
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

/** 从整卡文本里提取可读标题：砍掉进度/积分数值，避免标题变成 "10/12 1000" */
function titleFromText(s) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  if (!t) return '未命名打卡项';
  const idx = t.search(/\d+\s*\/\s*\d+|\d{2,}/);
  const head = (idx > 0 ? t.slice(0, idx) : t).trim();
  return (head || t).slice(0, 60);
}

/**
 * 标题清洗：仪表盘卡片常把「进度文字 + 尾部数字」混进标题，
 * 例如 "必应 搜索: 1/1 1"、"每日活动 活动: 3/3 1"，直接用会显示成冗长怪串。
 * 这里砍掉第一处 "N/M" 及其后面的所有内容。
 */
function cleanStreakTitle(s) {
  let t = String(s || '').replace(/\s+/g, ' ').trim();
  const i = t.search(/\d+\s*\/\s*\d+/);
  if (i > 0) t = t.slice(0, i);
  return t.replace(/[\s:：·]+$/, '').trim();
}

/**
 * 幽灵卡：仪表盘 #streaks 是轮播，克隆出来的副本卡只剩一个奖励徽标 "+5"，
 * 没有标题、没有进度条。识别不出就会渲染成一行「+5 …… —」的空卡片。
 */
function isGhostStreak(c) {
  const t = String(c?.title || '').trim();
  const hasBar = num(c?.max) != null || num(c?.now) != null || !!c?.progressText;
  if (hasBar) return false;
  // 纯 "+5" / "5 分" 这类没有文字的标题
  return !/[^\d\s+＋:：分]/.test(t);
}

/* ---------------- 今日完成判定 ----------------
 *
 * 判定逻辑已经搬到 app/day.js（纯函数、可单测），原因见那个文件开头：
 * 以前这里一套、后台一套、界面一套，同一个账号能显示出三种「今日状态」。
 * 本文件只负责**存**，不再负责**判**。
 */

/**
 * @param {object} info inspect(page) 的返回值
 * @param {object} [earn] readEarnStreaks(page) 的返回值（7 天连签 + 印章）
 * @param {object} [extra] 同一页上的另两块清单
 * @param {object} [extra.daily] fetchDailyTasks(page) 的返回值（日常任务）
 * @param {Array}  [extra.quests] fetchQuests(page) 的返回值（拼图任务）
 * @param {object} [extra.completion] resolveDay() 的返回值（app/day.js）
 * @returns {object} 可直接写入 state.snapshot 的快照
 */
export function buildSnapshot(info, earn, extra = {}) {
  const src = info || {};

  // 既无标题、又无进度、还没有进度条的条目直接丢弃（例如轮播箭头被误抓）
  const rawStreaks = cut(src.streakCards, 12)
    .filter((c) => (c.title && String(c.title).trim()) || c.progressText || num(c.max) != null)
    .filter((c) => !isGhostStreak(c))
    .map((c) => {
      const nowN = num(c.now);
      const maxN = num(c.max);
      return {
        // 标题优先用卡片自身标题（清洗掉混进来的进度文字），再回退到整卡正文
        title: cleanStreakTitle(c.title) || titleFromText(c.fullText),
        text: c.progressText || null,
        now: nowN,
        max: maxN,
        points: num(c.points),
        done: nowN != null && maxN != null && maxN > 0 ? nowN >= maxN : null,
      };
    })
    .filter((c) => c.title && c.title !== '未命名打卡项');

  const earnItems = Array.isArray(earn?.items) ? earn.items.slice(0, 6).map((i) => ({
    title: String(i.title || '').slice(0, 40),
    daysDone: num(i.daysDone),
    daysTotal: num(i.daysTotal),
    dailyLabel: i.dailyLabel || null,
    dailyDone: num(i.dailyDone),
    dailyTotal: num(i.dailyTotal),
    gain: num(i.gain),
    notActivated: !!i.notActivated,
  })) : [];

  return {
    at: new Date().toISOString(),
    url: src.url || null,
    signedIn: !!src.signedIn,
    points: num(src.rawPoints ?? src.points),
    claimable: src.claimable || null,
    level: src.level || null,
    /** 「今天该做的都做了吗」—— 三态，后台自动补跑与通知都用它，不再重复判断 */
    completion: extra.completion
      ? {
        state: extra.completion.state || null,
        complete: extra.completion.state === 'done',
        issues: (extra.completion.issues || []).slice(0, 8),
        unverified: (extra.completion.unverified || []).slice(0, 4),
        autoPending: extra.completion.autoPending || 0,
        at: new Date().toISOString(),
      }
      : null,
    stamps: earn?.stamps ? { now: num(earn.stamps.now), max: num(earn.stamps.max) } : null,
    /*
     * 「积分明细」里今天的必应搜索 x/y（微软自己算的）。
     * 有它就不需要任何推测：y 是本账号今日的搜索上限，x 是已经拿到的分。
     */
    searchProgress: extra.searchProgress && Number(extra.searchProgress.cap) > 0
      ? {
        earned: num(extra.searchProgress.earned) ?? 0,
        cap: num(extra.searchProgress.cap),
        at: new Date().toISOString(),
      }
      : null,
    /*
     * Microsoft Rewards「积分明细」里的「今日积分 N」——该账号今天实际获得的积分
     * （搜索 + 每日活动 + 奖励等全部入账），微软自己的读数，不是本地估算。
     */
    todayPoints: makeTodayPoints(extra.todayPoints),
    earnStreaks: earnItems,
    streaks: rawStreaks,
    tasks: cut(src.tasks, 40).map((t) => ({
      title: String(t.title || '').slice(0, 80),
      points: num(t.points),
      progress: t.progress || null,
      done: !!t.done,
      kind: t.kind || 'visit',
      origin: t.origin || null,
    })),
    offers: cut(src.offers, 12).map((o) => ({ title: String(o.title || '').slice(0, 80) })),

    /*
     * 日常任务与拼图任务：都只在 /earn 页，仪表盘上根本没有。
     * 早先刷新只读仪表盘，界面上就只剩 3~4 项任务，用户会以为"没任务"。
     * 这里把清单原样存下来（含已完成），前端才能按页面上的四类分组展示。
     */
    dailyTasks: {
      counter: (extra.daily && extra.daily.counter) || null,
      tasks: cut(extra.daily && extra.daily.tasks, 30).map((t) => ({
        title: String(t.title || '').slice(0, 80),
        points: num(t.points),
        done: !!t.done,
        progress: t.progress || null,
        kind: t.kind || 'action',
        href: t.href || null,
      })),
    },
    quests: cut(extra.quests, 12).map((q) => ({
      title: String(q.title || '').slice(0, 80),
      points: num(q.points),
      progress: q.progress || null,
      done: !!q.done,
      href: q.href || null,
    })),
  };
}
