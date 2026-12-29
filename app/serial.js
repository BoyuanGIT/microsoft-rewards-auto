/**
 * 串行闸门：同一个账号，同一时刻只允许一个「会打开浏览器」的动作在跑。
 *
 * 为什么需要它：
 *   每个动作（执行任务、刷新账户、轻量核验）都要打开一个真实的 Edge，
 *   用的是该账号自己的 browser-profile。同一个账号同时跑两个动作会：
 *     1. 抢同一个 profile 目录，直接报 "user data directory is already in use"；
 *     2. 同一账号短时间内出现两个浏览器会话，是明显的自动化特征。
 *
 * 为什么按账号排队、而不是全局只留一条通道：
 *   「执行任务」和「刷新账户」是两种性质的事。执行要连点十几个页面、改写账号
 *   状态，必须独占；刷新只读取四个页面，不点任何任务，改不了任何东西。
 *   以前用一条全局通道，于是「批量跑到第 3 个账号时想刷新第 1 个账号」要排在
 *   整批（7 个账号 × 5~9 分钟）后面 —— 用户点了按钮三分钟没动静，以为坏了。
 *   现在按账号分通道：不同账号可以并行（各用各的 profile 目录，互不干扰），
 *   同一账号仍然严格串行。任务执行本身依旧是全局一次一个（runOnce 里那条
 *   running 判断），并发没有被放开。
 *
 * 为什么需要排队而不是"忙就拒绝"：
 *   以前每个入口各自判断 isRunning()，忙的时候直接返回「已有任务正在执行」，
 *   这次触发就丢了 —— 定时任务与后台补跑撞上时，要等下一轮（15 分钟）。
 *   现在统一进队列，先来的先做，后来的等它做完，既不并发也不丢任务。
 *
 * 用法：runExclusive(fn, label, key)。fn 里不要再对同一个 key 调用 runExclusive
 * （会自己等自己）。
 */
import { log } from './logger.js';

/** key → 该通道的队尾指针（永远指向「最后一个任务的完成时刻」） */
const tails = new Map();
/** key → 正在进行的任务标签 */
const activeByKey = new Map();
/** key → 开始时刻 */
const sinceByKey = new Map();
/** 排队中的任务数（不含正在跑的） */
let waiting = 0;

/**
 * 串行执行一个异步任务
 * @template T
 * @param {() => Promise<T>} fn
 * @param {string} [label] 仅用于日志
 * @param {string} [key] 通道名。同一个 key 串行；不同 key 互不影响（默认全局单通道）
 * @returns {Promise<T>}
 */
export function runExclusive(fn, label = 'task', key = 'global') {
  /*
   * 在**入队这一刻**记下前面排了几个。
   *
   * 以前是在 start() 里判断 `if (active)`，但 start 要等上一个任务清空 active
   * 之后才跑 —— 那时 active 一定是 null，所以「排队等待」这行日志一次都没打印过，
   * 用户只能看到界面卡着不动。而且同一个 tick 里连续入队两次时，active 也还是 null，
   * 所以除了 active 还要数一下排队数。
   */
  const blockedBy = activeByKey.get(key) || null;
  const aheadCount = waiting;
  const queuedAt = Date.now();
  waiting += 1;

  const start = async () => {
    waiting -= 1;
    if (blockedBy || aheadCount) {
      const who = blockedBy ? `，正在跑 ${blockedBy}` : '';
      log.debug(`串行闸门：${label} 排队 ${Math.round((Date.now() - queuedAt) / 1000)} 秒后开始（前面 ${aheadCount} 个${who}）`);
    }
    activeByKey.set(key, label);
    sinceByKey.set(key, Date.now());
    try {
      return await fn();
    } finally {
      const cost = Date.now() - sinceByKey.get(key);
      activeByKey.delete(key);
      sinceByKey.delete(key);
      if (cost > 3000) log.debug(`串行闸门：${label} 结束，用时 ${Math.round(cost / 1000)} 秒`);
    }
  };

  // 无论上一个任务成功还是失败，都要接着往下走
  const prev = tails.get(key) || Promise.resolve();
  const result = prev.then(start, start);
  tails.set(key, result.then(() => {}, () => {}));
  return result;
}

/**
 * 单条通道的状态。判断「我这次会不会排队」必须看**本账号**这条通道，
 * 不能看全局的 active —— 全局 active 反映的是「现在整台机器在干什么」，
 * 拿它给用户提示会把「acc-1 在跑、acc-4 立刻可刷新」误报成「acc-4 已排队」。
 * @param {string} key
 * @returns {{active:string|null, seconds:number, waiting:number}}
 */
export function channelState(key) {
  const since = sinceByKey.get(key) || 0;
  return {
    active: activeByKey.get(key) || null,
    seconds: since ? Math.round((Date.now() - since) / 1000) : 0,
    /*
     * 排队数无法按通道精确统计（只记了全局计数）。
     * 同通道已有任务在跑，说明再来一个一定得等 —— 这对「要不要提示用户」已经够了。
     */
    waiting: activeByKey.has(key) ? 1 : 0,
  };
}

/**
 * 当前闸门状态（给界面/日志用）。
 * active 取任意一条通道里最近开始的那个 —— 界面上只需要「现在在干什么」。
 */
export function serialState() {
  let active = null;
  let seconds = 0;
  for (const [key, label] of activeByKey) {
    const since = sinceByKey.get(key) || 0;
    const cost = since ? Math.round((Date.now() - since) / 1000) : 0;
    if (!active || cost > seconds) {
      active = label;
      seconds = cost;
    }
  }
  return {
    active,
    waiting,
    seconds,
    /** 正在跑的所有通道（便于排查「为什么同时有两个 Edge」） */
    running: [...activeByKey.values()],
  };
}
