import test from 'node:test';
import assert from 'node:assert/strict';
import {
  TAIL_MAX_ATTEMPTS,
  TAIL_DELAY_MS,
  createNetworkGate,
  decideTailAction,
  buildIncompleteNotifyKey,
  shouldSendSummaryNotification,
  shouldSendDeadlineSummary,
} from '../app/autopilot-rules.js';

test('常量导出符合约定', () => {
  assert.equal(TAIL_MAX_ATTEMPTS, 2);
  assert.equal(TAIL_DELAY_MS, 180000);
});

test('网络闸门：掉线暂停→首次 ok 仍暂停→隔 5s ok 仍暂停→再隔 15s ok 放行', () => {
  const gate = createNetworkGate();
  assert.equal(gate.state().online, true);
  assert.equal(gate.shouldPauseWork(), false);

  // state() 返回浅拷贝，外部改不动内部状态
  const snap = gate.state();
  snap.online = false;
  assert.equal(gate.state().online, true);

  gate.onProbe(false, 1000);
  assert.equal(gate.shouldPauseWork(), true);
  assert.deepEqual(gate.state(), {
    online: false, recovering: false, offlineSince: 1000, okStreak: 0, lastOkAt: 0,
  });

  // 持续掉线不重置首次掉线时间
  gate.onProbe(false, 5000);
  assert.equal(gate.state().offlineSince, 1000);

  // 首次 ok：进入恢复中，但仍暂停
  gate.onProbe(true, 10000);
  assert.equal(gate.state().online, false);
  assert.equal(gate.state().recovering, true);
  assert.equal(gate.shouldPauseWork(), true);

  // 隔 5s 再 ok：虽满 2 次但间隔 < 12s，仍暂停
  gate.onProbe(true, 15000);
  assert.equal(gate.state().online, false);
  assert.equal(gate.state().okStreak, 2);
  assert.equal(gate.state().lastOkAt, 15000);
  assert.equal(gate.shouldPauseWork(), true);

  // 再隔 15s ok：距上次 ok 15s >= 12s，放行
  gate.onProbe(true, 30000);
  assert.deepEqual(gate.state(), {
    online: true, recovering: false, offlineSince: null, okStreak: 3, lastOkAt: 15000,
  });
  assert.equal(gate.shouldPauseWork(), false);
});

test('网络闸门：中途 false 重新计时，自定义 stabilizeMs 生效', () => {
  const gate = createNetworkGate({ stabilizeMs: 10000 });
  gate.onProbe(false, 1000);
  gate.onProbe(true, 2000); // streak 1
  gate.onProbe(false, 8000); // 中途又断，清空连胜与计时
  let s = gate.state();
  assert.equal(s.okStreak, 0);
  assert.equal(s.lastOkAt, 0);
  assert.equal(s.recovering, false);

  gate.onProbe(true, 20000); // 重新第 1 次 ok
  assert.equal(gate.shouldPauseWork(), true);
  gate.onProbe(true, 28000); // streak 2 但仅隔 8s
  assert.equal(gate.shouldPauseWork(), true);
  gate.onProbe(true, 38000); // 距上次 ok 满 10s
  assert.equal(gate.shouldPauseWork(), false);

  const fast = createNetworkGate({ stabilizeMs: 3000 });
  fast.onProbe(false, 0);
  fast.onProbe(true, 1000);
  fast.onProbe(true, 4000);
  assert.equal(fast.shouldPauseWork(), false);
});

test('decideTailAction 各分支', () => {
  assert.deepEqual(decideTailAction(null, 1000), { action: 'none' });
  assert.deepEqual(decideTailAction(undefined, 1000), { action: 'none' });
  assert.deepEqual(decideTailAction({}, 1000), { action: 'none' });
  assert.deepEqual(decideTailAction({ pending: false, attempts: 5 }, 1000), { action: 'none' });

  assert.deepEqual(decideTailAction({ pending: true, attempts: 2, dueAt: 0 }, 1000), { action: 'exhausted' });
  assert.deepEqual(
    decideTailAction({ pending: true, attempts: 4, dueAt: 0 }, 1000, 3),
    { action: 'exhausted' },
  );
  assert.deepEqual(
    decideTailAction({ pending: true, attempts: 2, dueAt: 5000 }, 1000),
    { action: 'exhausted' },
  );

  assert.deepEqual(
    decideTailAction({ pending: true, attempts: 0, dueAt: 10500 }, 10000),
    { action: 'wait', remainMs: 500 },
  );
  assert.deepEqual(decideTailAction({ pending: true, attempts: 1, dueAt: 10000 }, 10000), { action: 'run' });
  assert.deepEqual(decideTailAction({ pending: true, attempts: 0, dueAt: null }, 10000), { action: 'run' });
});

test('buildIncompleteNotifyKey：按 id/状态映射、排序并加日期前缀', () => {
  const key = buildIncompleteNotifyKey([
    { id: 'b', tailLack: 9 },
    { id: 'a', signedOut: true, tailLack: 3 },
    { id: 'c', exhausted: true },
    { id: 'd', issues: ['任务没完成'] },
    { id: 'e' },
  ], '2026-12-29');
  assert.equal(key, '2026-12-29|a:login,b:search:9,c:exhausted,d:task,e:other');
});

test('通知去重：tailLack 3→9 指纹变化即使 ranCount=0 也发，同 key 2h 内不发', () => {
  const today = '2026-12-29';
  const t0 = 1_700_000_000_000;
  const items3 = [{ id: 'a', tailLack: 3, issues: [] }];
  const items9 = [{ id: 'a', tailLack: 9, issues: [] }];

  const r1 = shouldSendSummaryNotification({
    flags: {}, today, allDone: false, leftItems: items3, now: t0,
  });
  assert.equal(r1.send, true);
  assert.equal(r1.kind, 'incomplete');
  assert.deepEqual(r1.patch, { lastKey: `${today}|a:search:3`, lastNotifyAt: t0 });

  // 模拟写完 flags 后，紧接着又巡检（ranCount=0）：同 key 2h 内不发
  const flags1 = { ...r1.patch };
  const same1h = shouldSendSummaryNotification({
    flags: flags1, today, allDone: false, leftItems: items3, now: t0 + 3600_000,
  });
  assert.deepEqual(same1h, { send: false, kind: '', patch: {} });

  // tailLack 3→9：key 变了，即使刚发过（ranCount=0）也发
  const changed = shouldSendSummaryNotification({
    flags: flags1, today, allDone: false, leftItems: items9, now: t0 + 60_000,
  });
  assert.equal(changed.send, true);
  assert.equal(changed.kind, 'incomplete');
  assert.equal(changed.patch.lastKey, `${today}|a:search:9`);
  assert.equal(changed.patch.lastNotifyAt, t0 + 60_000);

  // 超过 2h 即使 key 未变也会再发
  const after2h = shouldSendSummaryNotification({
    flags: flags1, today, allDone: false, leftItems: items3, now: t0 + 7200_000,
  });
  assert.equal(after2h.send, true);
});

test('通知去重：新 signedOut / exhausted 立即发 action-needed，已通知过的 2h 内不重复发', () => {
  const today = '2026-12-29';
  const t0 = 1_700_000_000_000;
  const items = [{ id: 'a', tailLack: 3, issues: [] }];
  const r1 = shouldSendSummaryNotification({ flags: {}, today, allDone: false, leftItems: items, now: t0 });
  const flags1 = { ...r1.patch };

  // 新增未登录账号：立即发 action-needed
  const withSignedOut = [...items, { id: 'b', signedOut: true }];
  const r2 = shouldSendSummaryNotification({ flags: flags1, today, allDone: false, leftItems: withSignedOut, now: t0 + 10_000 });
  assert.equal(r2.send, true);
  assert.equal(r2.kind, 'action-needed');
  assert.deepEqual(r2.patch.notifiedBlockedIds, ['b']);

  // 同一批未登录，2h 内同 key 不再发
  const r3 = shouldSendSummaryNotification({
    flags: { ...flags1, ...r2.patch }, today, allDone: false, leftItems: withSignedOut, now: t0 + 20_000,
  });
  assert.equal(r3.send, false);

  // 另一个新 exhausted 账号：再次立即发
  const withExhausted = [...withSignedOut, { id: 'c', exhausted: true, tailLack: 5 }];
  const r4 = shouldSendSummaryNotification({
    flags: { ...flags1, ...r2.patch }, today, allDone: false, leftItems: withExhausted, now: t0 + 30_000,
  });
  assert.equal(r4.send, true);
  assert.equal(r4.kind, 'action-needed');
  assert.deepEqual(r4.patch.notifiedBlockedIds, ['b', 'c']);
});

test('通知去重：allDone 只发一次，关闭 allowAllDoneNotify 不发', () => {
  const today = '2026-12-29';
  const d1 = shouldSendSummaryNotification({ flags: {}, today, allDone: true });
  assert.deepEqual(d1, {
    send: true, kind: 'all-done', patch: { allDoneSent: true, lastKey: `${today}|all-done` },
  });
  const d2 = shouldSendSummaryNotification({ flags: { ...d1.patch }, today, allDone: true });
  assert.deepEqual(d2, { send: false, kind: '', patch: {} });
  const off = shouldSendSummaryNotification({ flags: {}, today, allDone: true, allowAllDoneNotify: false });
  assert.deepEqual(off, { send: false, kind: '', patch: {} });
});

test('每日兜底提醒：19/20 点、跨天、0 点关闭与 leftCount=0', () => {
  const today = '2026-12-29';
  assert.deepEqual(
    shouldSendDeadlineSummary({ flags: {}, today, deadlineHour: 20, currentHour: 19, leftCount: 2 }),
    { send: false, patch: {} },
  );
  const at20 = shouldSendDeadlineSummary({ flags: {}, today, deadlineHour: 20, currentHour: 20, leftCount: 2 });
  assert.deepEqual(at20, { send: true, patch: { deadlineSent: today } });
  assert.deepEqual(
    shouldSendDeadlineSummary({ flags: at20.patch, today, deadlineHour: 20, currentHour: 21, leftCount: 2 }),
    { send: false, patch: {} },
  );
  // 第二天 flags.deadlineSent 是昨天 → 可以再发
  assert.equal(
    shouldSendDeadlineSummary({ flags: { deadlineSent: '2026-12-28' }, today, currentHour: 20, leftCount: 1 }).send,
    true,
  );
  assert.equal(shouldSendDeadlineSummary({ flags: {}, today, deadlineHour: 0, currentHour: 10, leftCount: 2 }).send, false);
  assert.equal(shouldSendDeadlineSummary({ flags: {}, today, deadlineHour: 24, currentHour: 23, leftCount: 2 }).send, false);
  assert.equal(shouldSendDeadlineSummary({ flags: {}, today, deadlineHour: 20, currentHour: 20, leftCount: 0 }).send, false);
});
