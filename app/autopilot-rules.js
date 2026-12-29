/**
 * autopilot 的纯判定规则（零 I/O，供后台调度与单测共用）
 */

export const TAIL_MAX_ATTEMPTS = 2;
export const TAIL_DELAY_MS = 180000;

/**
 * 网络闸门：掉线即暂停补跑；恢复后需连续成功探测且间隔达到 stabilizeMs 才放行。
 */
export function createNetworkGate(opts = {}) {
  const stabilizeMs = Number(opts.stabilizeMs ?? 12000);
  const st = {
    online: true,
    recovering: false,
    offlineSince: null,
    okStreak: 0,
    lastOkAt: 0,
  };

  return {
    state() {
      return { ...st };
    },
    onProbe(ok, now = Date.now()) {
      if (!ok) {
        if (st.online) st.offlineSince = now;
        st.online = false;
        st.recovering = false;
        st.okStreak = 0;
        st.lastOkAt = 0;
        return { ...st };
      }
      if (!st.online) {
        st.recovering = true;
        st.okStreak += 1;
        if (st.okStreak >= 2 && now - st.lastOkAt >= stabilizeMs) {
          st.online = true;
          st.recovering = false;
          st.offlineSince = null;
        } else {
          st.lastOkAt = now;
        }
      }
      return { ...st };
    },
    shouldPauseWork() {
      return !st.online;
    },
  };
}

/**
 * 收尾队列当前该做什么
 */
export function decideTailAction(tail, now = Date.now(), maxAttempts = TAIL_MAX_ATTEMPTS) {
  if (!tail || !tail.pending) return { action: 'none' };
  if ((tail.attempts || 0) >= maxAttempts) return { action: 'exhausted' };
  if ((tail.dueAt || 0) > now) return { action: 'wait', remainMs: tail.dueAt - now };
  return { action: 'run' };
}

/**
 * 未完成账号的指纹 key：任一项原因/差额/登录状态变化都会改变 key
 */
export function buildIncompleteNotifyKey(items, dateStr) {
  const parts = (items || []).map((i) => {
    const tag = i.signedOut
      ? 'login'
      : i.exhausted
        ? 'exhausted'
        : (i.tailLack != null
          ? 'search:' + i.tailLack
          : (i.issues?.length ? 'task' : 'other'));
    return `${i.id}:${tag}`;
  });
  parts.sort();
  return `${dateStr}|${parts.join(',')}`;
}

/**
 * 汇总通知去重判定
 */
export function shouldSendSummaryNotification({
  flags = {},
  today,
  allDone,
  allowAllDoneNotify = true,
  leftItems = [],
  now = Date.now(),
  dedupeWindowMs = 7200000,
} = {}) {
  if (allDone) {
    if (allowAllDoneNotify && !flags.allDoneSent) {
      return { send: true, kind: 'all-done', patch: { allDoneSent: true, lastKey: today + '|all-done' } };
    }
    return { send: false, kind: '', patch: {} };
  }

  const notified = flags.notifiedBlockedIds || [];
  const blockedIds = (leftItems || []).filter((i) => i.signedOut || i.exhausted).map((i) => i.id);
  const newBlocked = blockedIds.filter((id) => !notified.includes(id));
  const key = buildIncompleteNotifyKey(leftItems, today);

  if (newBlocked.length) {
    return {
      send: true,
      kind: 'action-needed',
      patch: { lastKey: key, lastNotifyAt: now, notifiedBlockedIds: [...notified, ...newBlocked] },
    };
  }
  if (key !== flags.lastKey || now - (flags.lastNotifyAt || 0) >= dedupeWindowMs) {
    return { send: true, kind: 'incomplete', patch: { lastKey: key, lastNotifyAt: now } };
  }
  return { send: false, kind: '', patch: {} };
}

/**
 * 晚间兜底提醒：到点且仍有未完成账号时当天提醒一次
 */
export function shouldSendDeadlineSummary({
  flags = {},
  today,
  deadlineHour = 20,
  currentHour,
  leftCount = 0,
} = {}) {
  if (
    deadlineHour >= 1
    && deadlineHour <= 23
    && leftCount > 0
    && currentHour >= deadlineHour
    && flags.deadlineSent !== today
  ) {
    return { send: true, patch: { deadlineSent: today } };
  }
  return { send: false, patch: {} };
}
