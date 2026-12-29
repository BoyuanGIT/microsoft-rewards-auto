/**
 * 后台自动完成（autopilot）
 *
 * 设计目标（对应实际使用场景：上班开机、热点不一定在、晚上回宿舍）：
 *   1. 不依赖固定时刻：软件在跑、有网、某账号今天没做完 —— 就自动接着做；
 *   2. 全程后台无窗口，也不自动弹控制台页面；
 *   3. 一轮全部结束时弹**一条**系统通知；有账号没做完/没登录，也弹一条说明原因；
 *   4. 已经做完的账号当天不再重跑（避免重复刷分），没做完的从断点继续；
 *   5. 「不能自动做的」不算未完成（设定奖励目标、手机 App 签到、邀请好友…），
 *      否则软件会整天反复启动却永远补不上。
 *
 * 自动执行只有这一条路径，没有固定时刻计划：只挑「今天确认还没做完」的账号。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, ensureDirs } from './paths.js';
import { log } from './logger.js';
import { loadSettings, getAccounts } from './config.js';
import { loadState, todayKey, saveState } from './store.js';
import { runOnce, isRunning, currentRunningAccount } from './runner.js';
import { isLoggingIn } from './locks.js';
import { dayStatus, readDay, setTailPending, noteTailOutcome } from './progress.js';
import { notify } from './notify.js';
import { lightVerify } from './verify.js';
import {
  createNetworkGate, decideTailAction, shouldSendSummaryNotification, shouldSendDeadlineSummary,
} from './autopilot-rules.js';

const TICK_MS = 20_000;
const FLAGS_FILE = path.join(DATA_DIR, 'autopilot.json');

let timer = null;
let started = false;
let sweeping = false;
let lastCheckAt = 0;
let lastStatus = { ran: 0, at: null, message: '' };

/* ---------------- 全局标记（跨重启保留） ---------------- */

function readFlags() {
  try {
    const j = JSON.parse(fs.readFileSync(FLAGS_FILE, 'utf8'));
    if (j && j.date === todayKey()) {
      return {
        date: j.date,
        allDoneSent: !!j.allDoneSent,
        lastKey: j.lastKey || '',
        lastNotifyAt: Number(j.lastNotifyAt) || 0,
        notifiedBlockedIds: Array.isArray(j.notifiedBlockedIds) ? j.notifiedBlockedIds : [],
        deadlineSent: j.deadlineSent || '',
        holdUntil: j.holdUntil || 0,
      };
    }
    // 跨天：只保留 holdUntil（用户可能晚上点了停止）
    return {
      date: todayKey(),
      allDoneSent: false,
      lastKey: '',
      lastNotifyAt: 0,
      notifiedBlockedIds: [],
      deadlineSent: '',
      holdUntil: (j && j.holdUntil) || 0,
    };
  } catch {
    return {
      date: todayKey(),
      allDoneSent: false,
      lastKey: '',
      lastNotifyAt: 0,
      notifiedBlockedIds: [],
      deadlineSent: '',
      holdUntil: 0,
    };
  }
}

function writeFlags(patch) {
  const cur = readFlags();
  const next = { ...cur, ...patch, date: todayKey() };
  try {
    ensureDirs();
    fs.writeFileSync(FLAGS_FILE, JSON.stringify(next, null, 2), 'utf8');
  } catch { /* 忽略 */ }
  return next;
}

/** 让后台自动完成整体暂停一段时间（用户点了「停止」） */
export function holdAll(ms) {
  writeFlags({ holdUntil: Date.now() + Math.max(0, ms) });
}

/* ---------------- 网络探测 ---------------- */

let netCache = { at: 0, ok: true };

/**
 * 开跑前先确认「现在有网」。
 *
 * 以前是启动浏览器之后才在页面里发现断网，白开一次 Edge、白等一轮超时。
 * 这里用两个轻量请求探一下，任何一次通就算有网（单个域名被墙/抽风不会误判）。
 */
export async function networkOnline(force = false) {
  if (!force && Date.now() - netCache.at < 20_000) return netCache.ok;
  const probe = async (url) => {
    const r = await fetch(url, {
      method: 'GET',
      redirect: 'follow',
      cache: 'no-store',
      signal: AbortSignal.timeout(6000),
    });
    return r.status < 500;
  };
  let ok = false;
  for (const url of ['https://rewards.bing.com/favicon.ico', 'https://www.bing.com/favicon.ico']) {
    try {
      if (await probe(url)) { ok = true; break; }
    } catch { /* 换下一个 */ }
  }
  netCache = { at: Date.now(), ok };
  return ok;
}

/* ---------------- 网络稳定闸门 ---------------- */

const netGate = createNetworkGate();
let gateTimer = null;
let gateBusy = false;
let justRecovered = false;

async function probeGate() {
  if (gateBusy) return;
  gateBusy = true;
  try {
    const wasOnline = netGate.state().online;
    const ok = await networkOnline(true).catch(() => false);
    netGate.onProbe(ok, Date.now());
    if (!wasOnline && netGate.state().online) justRecovered = true;
  } finally {
    gateBusy = false;
  }
}

export function networkGateState() {
  return netGate.state();
}

/* ---------------- 账号状态判定 ---------------- */

function apConfig() {
  const s = loadSettings().application;
  return s.autopilot || {};
}

/**
 * 单个账号当前该不该被自动执行
 *
 * 判定全部来自 progress.dayStatus()（三态），这里只做「排期」：
 *   done    → 今天不再动它
 *   unknown → 可能已完成、也可能没做：先做一次轻量复核（只读积分明细），
 *             复核不过再走完整流程；复核只对「搜索额度说不清」有意义，
 *             如果是任务项没读到，直接完整跑一遍更省事
 *   pending → 按 issues 里的原因补做
 *
 * @returns {{need:boolean, complete:boolean, blocked:boolean, waiting:boolean,
 *   verify:boolean, reason:string, issues:string[], attempts:number}}
 */
export function accountState(account, ap = apConfig(), opts = {}) {
  const manual = !!opts.manual;
  const day = dayStatus(account.id);
  const base = {
    id: account.id,
    label: account.label,
    attempts: day.attempts || 0,
    issues: day.issues || [],
    complete: day.done,
    need: false,
    blocked: false,
    waiting: false,
    /** true = 状态说不清且值得用轻量核验确认（只读明细，不做任何点击） */
    verify: false,
    reason: '',
    tailPending: false,
    tailLack: null,
  };

  if (day.done) return { ...base, reason: '今日完成' };

  /*
   * unknown 不等于「没做完」，也不等于「做完了」。
   * 只把「搜索额度没有权威读数」交给轻量核验；其它项说不清说明这次压根没读到
   * 任务清单，重开一次页面完整跑一遍才对。
   */
  if (day.verify) base.verify = !day.searchSettled;

  /*
   * 「未登录」要两个来源都为 false 才算：
   * progress 里记的是上次执行的结论，而用户可能在界面上点了「登录」，
   * 那只更新 state.account.signedIn。只看 progress 会一直卡在「需要你登录」，
   * 永远不会再自动重试。
   */
  const st = loadState(account.id);
  const accountSignedIn = st.account?.signedIn !== false;
  if (day.signedIn === false && !accountSignedIn) {
    return { ...base, blocked: true, reason: '未登录（需要你点一次「登录」）' };
  }
  /*
   * 手动「补跑未完成」是用户明确要求现在补：跳过暂停/重试间隔/每日尝试上限。
   * 仍然不碰今天已完成、未登录或正在登录窗口里的账号。
   */
  if (!manual) {
    const tail = day.tail;
    if (tail?.pending) {
      return {
        ...base,
        need: false,
        tailPending: true,
        tailLack: tail.lack,
        reason: (tail.attempts || 0) > 0
          ? `搜索还差 ${tail.lack} 分，第 ${tail.attempts + 1} 次收尾排队中`
          : `搜索还差 ${tail.lack} 分，穿插其他任务后自动收尾`,
      };
    }
    if (tail?.exhausted && !day.done) {
      return {
        ...base,
        need: false,
        blocked: true,
        tailLack: tail.lack,
        reason: `搜索收尾 2 次仍未拿满（差 ${tail.lack} 分），请手动重试或检查账号`,
      };
    }
    if (day.holdUntil && day.holdUntil > Date.now()) {
      const mins = Math.ceil((day.holdUntil - Date.now()) / 60000);
      return { ...base, blocked: true, reason: `已手动停止（约 ${mins} 分钟后恢复）` };
    }
    if ((day.attempts || 0) >= Math.max(1, Number(ap.maxAttemptsPerDay || 3))) {
      return { ...base, blocked: true, reason: `今天已尝试 ${day.attempts} 次，先不再重试` };
    }
    if (day.lastAttemptAt) {
      // 复核属于轻量补核对，间隔可以比整轮补跑短一些
      const gapMin = Math.max(1, Number((base.verify && ap.verifyMinutes) || ap.retryMinutes || 40));
      const passed = (Date.now() - new Date(day.lastAttemptAt).getTime()) / 60000;
      if (passed < gapMin) {
        return { ...base, waiting: true, reason: `刚跑过，${Math.ceil(gapMin - passed)} 分钟后继续` };
      }
    }
  }
  const reason = day.verify
    ? (base.verify
      ? '状态待核验（搜索额度没有权威读数），先读一次「积分明细」'
      : '状态待核验（任务清单没读到），需要完整跑一遍')
    : ((day.issues && day.issues.length)
      ? day.issues.slice(0, 3).join('、')
      : (day.lastAttemptAt ? '上次没跑完' : '今天还没跑过'));
  return { ...base, need: true, reason };
}

/* ---------------- 状态汇总（给界面/托盘） ---------------- */

export function autopilotStatus(opts = {}) {
  const ap = apConfig();
  const only = opts.only || null;
  const accounts = getAccounts().filter((a) => a.enabled !== false && (!only || a.id === only));
  const states = accounts.map((a) => accountState(a, ap, { manual: !!opts.manual }));
  const runningId = currentRunningAccount();
  const flags = readFlags();
  // 三态里只有 done 才算完成；unknown 一律不计入，宁可多跑一次复核
  const complete = states.filter((s) => s.complete).length;
  const need = states.filter((s) => s.need);
  const verifyCount = states.filter((s) => s.verify).length;
  const ns = netGate.state();
  const tailQueue = [];
  for (const a of getAccounts().filter((x) => x.enabled !== false)) {
    const t = readDay(a.id).tail;
    if (t?.pending) {
      tailQueue.push({
        accountId: a.id,
        label: a.label,
        lack: t.lack,
        earned: t.earned ?? null,
        cap: t.cap ?? null,
        attempts: t.attempts || 0,
        maxAttempts: 2,
        dueAt: t.dueAt ? new Date(t.dueAt).toISOString() : null,
        reason: t.reason || '',
      });
    }
  }
  return {
    enabled: ap.enabled !== false,
    quiet: ap.quiet !== false,
    checkMinutes: Number(ap.checkMinutes || 15),
    retryMinutes: Number(ap.retryMinutes || 40),
    maxAttemptsPerDay: Number(ap.maxAttemptsPerDay || 3),
    deadlineHour: Number(ap.deadlineHour ?? 20),
    notify: ap.notify !== false,
    running: sweeping || isRunning(),
    sweeping,
    paused: flags.holdUntil > Date.now(),
    holdUntil: flags.holdUntil || 0,
    holdMinutesLeft: flags.holdUntil > Date.now() ? Math.ceil((flags.holdUntil - Date.now()) / 60000) : 0,
    lastCheckAt: lastCheckAt ? new Date(lastCheckAt).toISOString() : null,
    lastResult: lastStatus,
    total: accounts.length,
    complete,
    verifyCount,
    needCount: need.length,
    allComplete: accounts.length > 0 && complete === accounts.length,
    network: {
      online: ns.online,
      recovering: ns.recovering,
      offlineSince: ns.offlineSince ? new Date(ns.offlineSince).toISOString() : null,
      message: ns.online ? '' : (ns.recovering ? '网络恢复中，正在确认连接稳定（暂不补跑）' : '网络已断开，自动补跑与收尾已挂起'),
    },
    tailQueue,
    accounts: states.map((s) => ({
      id: s.id,
      label: s.label,
      complete: s.complete,
      verify: !!s.verify,
      running: s.id === runningId,
      blocked: s.blocked,
      waiting: s.waiting,
      reason: s.id === runningId ? '正在执行…' : s.reason,
      issues: s.issues,
      attempts: s.attempts,
      tailPending: !!s.tailPending,
      tailLack: s.tailLack ?? null,
    })),
  };
}

/* ---------------- 通知 ---------------- */

/** 通知里每一行尽量短：气泡正文放不下太多字 */
function shortReason(day) {
  const list = (day.issues || []).map((s) => String(s).replace(/^每日活动：|^日常任务：/, ''));
  if (list.length) return list.slice(0, 2).join('、') + (list.length > 2 ? ` 等 ${list.length} 项` : '');
  return day.verify ? '状态待核验' : '未确认完成';
}

/** 真的没登录：进度里说没登录，且账号档案也没登录（避免用户刚登录就被判定未登录） */
function isSignedOut(account) {
  const day = dayStatus(account.id);
  if (day.signedIn !== false) return false;
  const st = loadState(account.id);
  return st.account?.signedIn === false;
}

function summarize(accounts) {
  // unknown 不计入 done：通知不能替它宣称全部完成
  const isDone = (a) => dayStatus(a.id).done;
  const done = accounts.filter(isDone);
  const left = accounts.filter((a) => !isDone(a));
  const gain = accounts.reduce((sum, a) => {
    const st = loadState(a.id);
    const h = (st.history || [])[0];
    if (!h || h.date !== todayKey()) return sum;
    return sum + Math.max(0, (h.pointsAfter ?? 0) - (h.pointsBefore ?? 0));
  }, 0);
  return { done, left, gain };
}

/**
 * 弹一条汇总通知（一批跑完只弹一次）
 * @param {Array} accounts 启用的账号列表
 * @param {{ran:number, force?:boolean}} opts
 */
function tailItemInfo(account) {
  const s = dayStatus(account.id);
  const t = s.tail;
  return {
    id: account.id,
    label: account.label,
    day: s,
    signedOut: isSignedOut(account),
    tailLack: (!s.done && t && (t.pending || (t.lack || 0) > 0)) ? t.lack : null,
    exhausted: !!(t?.exhausted && !s.done),
    issues: s.issues || [],
  };
}

function tailItemReason(it) {
  if (it.signedOut) return '未登录';
  if (it.exhausted) return `收尾多次未拿满${it.tailLack != null ? `（搜索差 ${it.tailLack} 分）` : ''}`;
  if (it.tailLack != null) return `搜索差 ${it.tailLack} 分`;
  return shortReason(it.day || { issues: it.issues });
}

function notifySummary(accounts, { ran = 0 } = {}) {
  const ap = apConfig();
  if (ap.notify === false) return;
  if (!accounts.length) return;
  void ran;

  const { done, left, gain } = summarize(accounts);
  const flags = readFlags();
  const leftItems = left.map(tailItemInfo);

  const decision = shouldSendSummaryNotification({
    flags,
    today: todayKey(),
    allDone: left.length === 0,
    allowAllDoneNotify: ap.notifyOnComplete !== false,
    leftItems,
  });
  if (!decision.send) return;
  writeFlags(decision.patch);

  if (decision.kind === 'all-done') {
    notify({
      title: 'Rewards 今日已全部完成',
      message: `${done.length} 个账号都跑完了${gain > 0 ? `，共 +${gain} 分` : ''}。`,
      level: 'info',
    });
    return;
  }

  const signedOutCount = leftItems.filter((i) => i.signedOut).length;
  const lines = leftItems.map((it) => `${it.label}：${tailItemReason(it)}`);
  notify({
    title: `Rewards ${done.length}/${accounts.length} 个账号已完成`,
    message: `${lines.join('；')}。${signedOutCount ? '未登录的账号需要你手动登录一次。' : ''}`,
    level: signedOutCount ? 'error' : 'warn',
  });
}

function checkDeadlineNotify() {
  try {
    const ap = apConfig();
    const today = todayKey();
    const deadlineHour = Number(ap.deadlineHour ?? 20);
    const accounts = getAccounts().filter((a) => a.enabled !== false);
    const left = accounts.filter((a) => !dayStatus(a.id).done);
    const decision = shouldSendDeadlineSummary({
      flags: readFlags(),
      today,
      deadlineHour,
      currentHour: new Date().getHours(),
      leftCount: left.length,
    });
    if (decision.send && ap.notify !== false) {
      const lines = left.map((a) => {
        const it = tailItemInfo(a);
        return `${a.label}：${tailItemReason(it)}`;
      });
      notify({
        title: `每日兜底提醒：${left.length} 个账号未完成`,
        message: `${lines.join('；')}。`,
        level: 'warn',
      });
      writeFlags(decision.patch);
    }
  } catch (e) {
    log.warn('每日兜底提醒检查失败：' + (e?.message || e));
  }
}

/* ---------------- 执行 ---------------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * 跑一轮：把「该补的账号」依次补完（串行，绝不并发）
 * @param {{manual?:boolean, only?:string}} opts manual=true 表示用户主动要求（忽略暂停/等待）
 */
export async function sweep({ manual = false, only = null } = {}) {
  const ap = apConfig();
  if (ap.enabled === false && !manual) return { ok: false, reason: 'disabled' };
  if (sweeping) return { ok: false, reason: 'busy' };
  if (isRunning()) return { ok: false, reason: 'running' };

  const flags = readFlags();
  // 用户点过「停止」：在 hold 窗口内绝不自己爬起来（手动要求除外）
  if (!manual && flags.holdUntil > Date.now()) {
    log.debug(`后台自动：已暂停（还剩 ${Math.ceil((flags.holdUntil - Date.now()) / 60000)} 分钟）`);
    return { ok: false, reason: 'held' };
  }
  if (!manual && (netGate.shouldPauseWork() || !(await networkOnline()))) {
    netGate.onProbe(false, Date.now());
    return { skipped: true, reason: 'network-offline' };
  }
  const accounts = getAccounts().filter((a) => a.enabled !== false);
  const targets = accounts
    .map((a) => ({ a, s: accountState(a, ap, { manual }) }))
    .filter((x) => (only ? x.a.id === only : true))
    .filter((x) => x.s.need);

  if (!targets.length) {
    lastCheckAt = Date.now();
    notifySummary(accounts, { ran: 0 });
    return { ok: true, ran: 0 };
  }

  if (!(await networkOnline(true))) {
    log.warn('后台自动：当前没有网络，等下一次检查再试。');
    netCache = { at: Date.now(), ok: false };
    netGate.onProbe(false, Date.now());
    lastStatus = { ran: 0, at: new Date().toISOString(), message: '当前没有网络' };
    return { ok: false, reason: 'offline' };
  }

  sweeping = true;
  lastCheckAt = Date.now();
  let ran = 0;
  let verifiedOnly = 0;
  log.info(`${manual ? '🛠 手动补跑' : '🤖 后台自动'}：${targets.length} 个账号需要补做（${targets.map((t) => `${t.a.label}：${t.s.reason}`).join('；')}）`);

  try {
    for (const { a, s } of targets) {
      if (readFlags().holdUntil > Date.now()) {
        log.warn('后台自动：收到停止请求，剩余账号不再执行。');
        break;
      }
      if (isLoggingIn(a.id)) {
        log.info(`后台自动：账号 [${a.label}] 正在登录窗口，跳过。`);
        continue;
      }

      /*
       * 「只差一次核验」的账号先走轻量核验：开浏览器 → 读一次明细 → 关掉。
       * 满了就直接确认完成，不再走 6 个阶段的完整流程 —— 实测这一条能省掉
       * 大半时间（2 分 15 秒 → 二十几秒），而且不做任何点击，接入风险为零。
       */
      if (s.verify) {
        const v = await lightVerify(a.id).catch((e) => {
          log.warn(`[${a.label}] 轻量核验异常：${e.message}`);
          return { ok: false, verified: false };
        });
        if (v.ok && v.verified) {
          verifiedOnly += 1;
          await sleep(800);
          continue;
        }
        log.info(`后台自动：[${a.label}] 核验没通过（${v.reason || '额度未满'}），改走完整流程补做。`);
      }

      log.info(`▶ ${manual ? '手动补跑' : '后台自动执行'} [${a.label}]（${a.id}）：${s.reason}`);
      await runOnce({ trigger: manual ? 'manual' : 'auto', accountId: a.id })
        .catch((e) => log.error(`[${a.label}] 后台执行异常：${e.message}`));
      ran += 1;
      await sleep(1500);
    }
  } finally {
    sweeping = false;
  }

  lastStatus = {
    ran,
    verified: verifiedOnly,
    at: new Date().toISOString(),
    message: verifiedOnly && !ran ? `核验 ${verifiedOnly} 个账号，无需补做` : '本轮结束',
  };
  notifySummary(accounts, { ran: ran + verifiedOnly });
  return { ok: true, ran, verified: verifiedOnly };
}

/* ---------------- 搜索收尾队列 ---------------- */

let tailBusy = false;

async function processTailQueue() {
  if (tailBusy || sweeping || isRunning()) return;
  if (readFlags().holdUntil > Date.now()) return;
  if (netGate.shouldPauseWork()) return;
  if (!(await networkOnline())) {
    netGate.onProbe(false, Date.now());
    return;
  }

  const accounts = getAccounts().filter((a) => a.enabled !== false);
  const target = accounts.find((a) => decideTailAction(readDay(a.id).tail).action === 'run');
  if (!target || tailBusy || sweeping || isRunning()) return;

  const id = target.id;
  const tail = readDay(id).tail || { lack: 0 };
  tailBusy = true;
  log.info(`搜索收尾：[${target.label}] 补搜索差额 ${tail.lack} 分（第 ${(tail.attempts || 0) + 1} 次收尾）`);
  try {
    const rec = await runOnce({ trigger: 'auto', accountId: id, tailOnly: true });
    if (rec?.networkOffline || rec?.networkInterrupted || rec?.tailPanelRead === false) {
      noteTailOutcome(id, { networkInterrupted: true });
    } else if (dayStatus(id).done || rec?.searchVerified) {
      noteTailOutcome(id, { resolved: true });
    } else if (rec?.status === 'cancelled') {
      setTailPending(id, {
        lack: tail.lack,
        earned: tail.earned ?? null,
        cap: tail.cap ?? null,
        dueAt: Date.now() + 300000,
        reason: tail.reason || '',
      });
    } else if (rec) {
      noteTailOutcome(id, {});
    }
  } catch (e) {
    log.error(`[${target.label}] 搜索收尾异常：` + (e?.message || e));
  } finally {
    tailBusy = false;
  }
}

/** 后台巡检（20 秒一次，内部按 checkMinutes 限流） */
export async function tick(force = false) {
  const ap = apConfig();
  if (ap.enabled !== false && !(readFlags().holdUntil > Date.now())) {
    void processTailQueue().catch((e) => log.error('收尾队列处理出错：' + (e?.message || e)));
    checkDeadlineNotify();
  }
  if (justRecovered) {
    justRecovered = false;
    if (!isRunning()) lastCheckAt = 0;
  }
  if (ap.enabled === false) return;
  if (sweeping || isRunning()) return;
  const gap = force ? 5000 : Math.max(1, Number(ap.checkMinutes || 15)) * 60_000;
  if (Date.now() - lastCheckAt < gap) return;
  lastCheckAt = Date.now();
  await sweep({ manual: false }).catch((e) => log.error('后台自动巡检出错：' + e.message));
}

export function startAutopilot() {
  if (timer) return;
  const ap = apConfig();
  started = true;
  if (ap.enabled === false) {
    log.info('后台自动完成：已在设置中关闭。');
    return;
  }
  log.info(`后台自动完成已启动：每 ${ap.checkMinutes || 15} 分钟检查一次，`
    + `软件运行期间有网、且账号今天没做完就会自动补（每账号每天最多 ${ap.maxAttemptsPerDay || 3} 次）。`);
  if (!gateTimer) {
    gateTimer = setInterval(() => void probeGate(), 18000);
    gateTimer.unref?.();
  }
  void probeGate().catch(() => {});
  // 启动后先看一眼：昨晚没做完的、今天还没跑的，都会在这里被接上
  setTimeout(() => { tick(true).catch(() => {}); }, 12_000);
  timer = setInterval(() => { tick().catch(() => {}); }, TICK_MS);
  if (timer.unref) timer.unref();
}

export function stopAutopilot() {
  if (timer) clearInterval(timer);
  timer = null;
  if (gateTimer) clearInterval(gateTimer);
  gateTimer = null;
  started = false;
}

/** 设置变更后重启（读新的间隔/开关） */
export function restartAutopilot() {
  stopAutopilot();
  startAutopilot();
}

export function autopilotStarted() {
  return started;
}
