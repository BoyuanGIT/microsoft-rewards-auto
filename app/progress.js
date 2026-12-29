/**
 * 每日进度（断点续跑 + 完成状态的唯一存储）
 *
 * 解决的问题：
 *   一次完整流程要跑五六分钟，中间被打断（关机、断网、手动停止、程序崩溃）后，
 *   以前只能整轮重来——搜索重搜、任务重点，既慢又容易触发风控。
 *
 * 这里把「今天已经确认做完的东西」持久化到 state.todayProgress。
 *
 * ⚠ 本模块是 todayProgress 的**唯一写入方**。以前四个地方（runner 收尾、
 * runner 失败收尾、lightVerify、服务器刷新）各自拼一个 setCompletion 参数，
 * 于是「完成」的语义被写了四遍，任一处漏掉 verified 就会出现
 * 「界面已完成、搜索其实没做」。现在判定交给 day.js（纯函数），
 * 这里只负责**存**与**取**：
 *
 *   写：applyDay()   —— 存一份 resolveDay() 的结论
 *       noteBlocker() —— 记一个「跑不下去」的原因（不擦掉已有成果）
 *   读：dayStatus()  —— 三态 + 各项读数，界面/后台/通知都用它
 *
 * 数据是 v2 结构（state/checks/evidence）。v1 的老状态在读取时自动迁移：
 *   旧 complete=true 且 verified.search=true  → done
 *   旧 complete=true 但没有搜索凭据            → unknown（后台会复核一次）
 *   旧 complete=false                          → pending
 */
import { loadState, saveState, todayKey } from './store.js';
import {
  DAY_STATE, CHECK_KEYS, resolveDay, searchSettled,
} from './day.js';
import { taskKey } from './taskmatch.js';

/** 迁移时认定「旧版已判过、且当时无 issues」的检查项，供 lightVerify 沿用 */
const LEGACY_SETTLED = { key: 'dailyset', status: 'ok', met: true, migrated: true };

function fresh() {
  return {
    v: 2,
    date: todayKey(),
    /** done / pending / unknown —— 唯一的完成状态表达，不再有 complete 布尔 */
    state: DAY_STATE.UNKNOWN,
    checks: {},
    issues: [],
    unverified: [],
    autoPending: 0,
    /** 最近一次判定的来源：run / refresh / light-verify / panel / search-stage */
    source: null,
    at: null,
    doneTasks: [],
    stages: {},
    tail: { pending: false, lack: 0, earned: null, cap: null, attempts: 0, dueAt: null, exhausted: false },
    searches: 0,
    attempts: 0,
    lastAttemptAt: null,
    completeAt: null,
    /** 最近若干次观测，回答「当时凭什么判它完成」 */
    evidence: [],
    signedIn: null,
    points: null,
    /** 手动点「停止」后暂时不要再自动拉起（时间戳，毫秒） */
    holdUntil: null,
    updatedAt: null,
  };
}

/**
 * v1 → v2 迁移。
 *
 * 关键是不要"顺手升级"：v1 里 complete=true 但没有 verified.search 的记录，
 * 恰恰是不可信的那批（旧版本读不到明细就静默当完成），必须迁成 unknown
 * 让后台复核一次，而不是迁成 done 继续糊弄下去。
 */
function migrate(p) {
  const base = fresh();
  if (!p) return base;
  if (p.v === 2) {
    return {
      ...base,
      ...p,
      checks: p.checks || {},
      issues: Array.isArray(p.issues) ? p.issues : [],
      evidence: Array.isArray(p.evidence) ? p.evidence : [],
    };
  }

  const verified = !!(p.verified && p.verified.search === true);
  const checks = {};
  if (p.complete) {
    checks.search = verified
      ? { key: 'search', status: 'ok', met: true, migrated: true }
      : {
        key: 'search',
        status: 'missing',
        met: false,
        detail: '旧版本的完成标记，搜索额度未核验',
        issues: [],
        migrated: true,
      };
    // v1 的 complete=true 来自 evaluateCompletion 无 issues，说明任务当时都判过
    checks.dailyset = { ...LEGACY_SETTLED };
    checks.daily = { ...LEGACY_SETTLED, key: 'daily' };
  } else {
    for (const key of CHECK_KEYS) {
      checks[key] = { key, status: 'missing', met: false, detail: '旧版本未记录', issues: [], migrated: true };
    }
  }

  const state = p.complete
    ? (verified ? DAY_STATE.DONE : DAY_STATE.UNKNOWN)
    : DAY_STATE.PENDING;

  return {
    ...base,
    ...p,
    v: 2,
    state,
    checks,
    issues: Array.isArray(p.issues) ? p.issues : [],
    unverified: verified ? [] : ['search'],
    source: p.completeSource || null,
    at: p.updatedAt || null,
    completeAt: p.completeAt || null,
    evidence: [],
  };
}

/** 读今天的进度（跨天自动清空，不写盘） */
export function readDay(accountId) {
  const st = loadState(accountId);
  const p = st.todayProgress;
  if (!p || p.date !== todayKey()) return fresh();
  return migrate(p);
}

/**
 * 迁移函数本身（v1 → v2）。
 * 单独导出只为单测能构造一段旧结构验证迁移口径，业务代码请用 readDay()。
 */
export function migrateProgress(p) {
  return migrate(p);
}

/** 内部写入口：只允许本模块调用 */
function write(accountId, patch) {
  const cur = readDay(accountId);
  const next = {
    ...cur,
    ...patch,
    v: 2,
    date: todayKey(),
    updatedAt: new Date().toISOString(),
  };
  saveState(accountId, { todayProgress: next });
  return next;
}

/* ---------------- 读：给界面/后台/通知的统一视图 ---------------- */

/**
 * 今天的状态
 * @param {string} accountId
 * @returns {{date:string, state:string, done:boolean, verify:boolean, pending:boolean,
 *   issues:string[], unverified:string[], checks:object, searchSettled:boolean,
 *   source:string|null, at:string|null, attempts:number, lastAttemptAt:string|null,
 *   holdUntil:number|null, signedIn:boolean|null, points:number|null,
 *   stages:object, doneTasks:string[], completeAt:string|null}}
 */
export function dayStatus(accountId) {
  const p = readDay(accountId);
  return {
    date: p.date,
    state: p.state,
    done: p.state === DAY_STATE.DONE,
    verify: p.state === DAY_STATE.UNKNOWN,
    pending: p.state === DAY_STATE.PENDING,
    issues: p.issues || [],
    unverified: p.unverified || [],
    checks: p.checks || {},
    /** 搜索额度是否被「积分明细」这类权威读数确认过（界面/通知都问这一个） */
    searchSettled: searchSettled(p.checks),
    source: p.source || null,
    at: p.at || null,
    attempts: p.attempts || 0,
    lastAttemptAt: p.lastAttemptAt || null,
    holdUntil: p.holdUntil || null,
    signedIn: p.signedIn ?? null,
    points: p.points ?? null,
    stages: p.stages || {},
    doneTasks: p.doneTasks || [],
    completeAt: p.completeAt || null,
    tail: p.tail || null,
    tailPending: !!p.tail?.pending,
  };
}

/* ---------------- 写 ---------------- */

/** 证据只留精简版，避免状态文件被观测历史撑爆 */
function compactChecks(checks) {
  const out = {};
  for (const key of CHECK_KEYS) {
    const c = checks && checks[key];
    if (!c) continue;
    out[key] = { status: c.status, met: !!c.met, detail: c.detail || null };
    if (c.earned != null) { out[key].earned = c.earned; out[key].cap = c.cap; }
  }
  return out;
}

/** 追加一条观测（保留最近 20 条） */
function pushEvidence(list, entry) {
  const arr = Array.isArray(list) ? list.slice(-19) : [];
  arr.push(entry);
  return arr;
}

/**
 * 存一份判定结论 —— 所有「今天做完了没有」的写入都必须走这里。
 *
 * @param {string} accountId
 * @param {object} p
 * @param {object} p.resolution resolveDay() 的返回值
 * @param {string} [p.source] 结论来源（run / refresh / light-verify …）
 * @param {boolean|null} [p.signedIn]
 * @param {number|null} [p.points]
 */
export function applyDay(accountId, { resolution, source = null, signedIn = null, points = null } = {}) {
  if (!resolution || !resolution.state) {
    throw new Error('applyDay 需要 resolveDay() 的结果（缺 state）');
  }
  const cur = readDay(accountId);
  const at = new Date().toISOString();
  return write(accountId, {
    state: resolution.state,
    checks: resolution.checks || {},
    issues: resolution.issues || [],
    unverified: resolution.unverified || [],
    autoPending: resolution.autoPending || 0,
    source: source || resolution.source || null,
    at,
    completeAt: resolution.state === DAY_STATE.DONE ? at : null,
    signedIn: signedIn == null ? cur.signedIn : signedIn,
    points: points == null ? cur.points : points,
    evidence: pushEvidence(cur.evidence, {
      at,
      source: source || resolution.source || null,
      state: resolution.state,
      checks: compactChecks(resolution.checks),
    }),
  });
}

/**
 * 记一个「跑不下去」的原因（未登录、断网、执行出错、被中断）。
 *
 * 刻意**不清空 checks**：搜索已经拿满 60 分，不应该因为后面某个任务点失败
 * 就把这份成果抹掉重来 —— 那既浪费又增加风控暴露。只把状态压回 pending，
 * 让后台按原因决定还要不要再跑。
 *
 * @param {string} accountId
 * @param {{reason:string, signedIn?:boolean|null}} p
 */
export function noteBlocker(accountId, { reason, signedIn = null } = {}) {
  const cur = readDay(accountId);
  const at = new Date().toISOString();
  const text = String(reason || '本次执行未完成');
  return write(accountId, {
    state: DAY_STATE.PENDING,
    issues: [text].slice(0, 8),
    completeAt: null,
    signedIn: signedIn == null ? cur.signedIn : signedIn,
    at,
    evidence: pushEvidence(cur.evidence, { at, source: 'blocked', state: DAY_STATE.PENDING, reason: text }),
  });
}

/* ---------------- 断点续跑用的零碎记录 ---------------- */

/**
 * 标题归一化：忽略空格/标点/大小写差异，避免同一张卡因文案微调对不上。
 * 实现在 taskmatch.js —— 「永不执行」清单也要用同一套口径，只保留一份。
 */
export const titleKey = taskKey;

/** 今天已确认完成的任务标题集合（归一化后的 key） */
export function doneKeySet(accountId) {
  return new Set((readDay(accountId).doneTasks || []).map(titleKey));
}

/** 记一项任务已完成（幂等，最多保留 80 条） */
export function markTaskDone(accountId, title) {
  const t = String(title || '').trim();
  if (!t) return;
  const p = readDay(accountId);
  if ((p.doneTasks || []).some((x) => titleKey(x) === titleKey(t))) return;
  write(accountId, { doneTasks: [...(p.doneTasks || []), t].slice(-80) });
}

/** 记阶段状态，例如 markStage(id, 'search', { done: true, performed: 36 }) */
export function markStage(accountId, stage, value) {
  const p = readDay(accountId);
  write(accountId, {
    stages: { ...(p.stages || {}), [stage]: { ...value, at: new Date().toISOString() } },
  });
}

/** 记一次自动尝试（用于限制每天重试次数） */
export function addAttempt(accountId) {
  const p = readDay(accountId);
  return write(accountId, {
    attempts: (p.attempts || 0) + 1,
    lastAttemptAt: new Date().toISOString(),
  });
}

/** 手动重置今天的进度（界面上「重新跑一遍」时用） */
export function resetToday(accountId) {
  saveState(accountId, { todayProgress: fresh() });
}

/**
 * 让某账号暂停自动补跑一段时间。
 *
 * 用户点「停止」是在明确表达「别再自己跑起来了」，如果后台自动完成
 * 过几分钟又把它拉起来，等于「停止」按钮从来没生效过。
 */
export function holdAccount(accountId, ms) {
  return write(accountId, { holdUntil: Date.now() + Math.max(0, ms) });
}

/* ---------------- 搜索收尾队列 ---------------- */

/** 标记搜索有差额，进入收尾队列（穿插其他任务或稍后补搜） */
export function setTailPending(accountId, { lack, earned = null, cap = null, dueAt = null, reason = '' } = {}) {
  const cur = readDay(accountId);
  const l = Math.max(0, Number(lack) || 0);
  return write(accountId, {
    tail: {
      pending: true,
      lack: l,
      earned,
      cap,
      attempts: Number(cur.tail?.attempts) || 0,
      dueAt: dueAt || Date.now() + 180000,
      exhausted: false,
      reason,
      updatedAt: new Date().toISOString(),
    },
    stages: {
      ...(cur.stages || {}),
      search: { ...(cur.stages?.search || {}), tailPending: true, lack: l },
    },
  });
}

/** 清除收尾标记（搜索已拿满或确认解决） */
export function clearTailPending(accountId) {
  const cur = readDay(accountId);
  return write(accountId, {
    tail: { ...(cur.tail || {}), pending: false, exhausted: false, lack: 0, updatedAt: new Date().toISOString() },
    stages: {
      ...(cur.stages || {}),
      search: { ...(cur.stages?.search || {}), tailPending: false },
    },
  });
}

/** 记录一次收尾结果：resolved 清除；断网不耗次数；其余累计收尾次数 */
export function noteTailOutcome(accountId, { networkInterrupted = false, resolved = false, delayMs = 180000, maxAttempts = 2 } = {}) {
  if (resolved) {
    clearTailPending(accountId);
    return readDay(accountId).tail;
  }
  const cur = readDay(accountId);
  if (networkInterrupted) {
    write(accountId, {
      tail: {
        ...(cur.tail || { lack: 0 }),
        pending: true,
        dueAt: Date.now() + delayMs,
        updatedAt: new Date().toISOString(),
      },
    });
    return readDay(accountId).tail;
  }
  const attempts = (cur.tail?.attempts || 0) + 1;
  const patch = {
    tail: {
      ...(cur.tail || { lack: 0 }),
      attempts,
      updatedAt: new Date().toISOString(),
    },
  };
  if (attempts >= maxAttempts) {
    patch.tail.pending = false;
    patch.tail.exhausted = true;
    patch.tail.dueAt = null;
    patch.stages = {
      ...(cur.stages || {}),
      search: { ...(cur.stages?.search || {}), tailPending: false },
    };
  } else {
    patch.tail.pending = true;
    patch.tail.dueAt = Date.now() + delayMs;
  }
  write(accountId, patch);
  return readDay(accountId).tail;
}

/** 退还一次自动尝试次数（例如实际未开跑就被打断） */
export function refundAttempt(accountId, prevLastAttemptAt = null) {
  const cur = readDay(accountId);
  return write(accountId, {
    attempts: Math.max(0, (cur.attempts || 0) - 1),
    lastAttemptAt: prevLastAttemptAt || null,
  });
}

export { resolveDay };
