import test from 'node:test';
import assert from 'node:assert/strict';

import {
  stripLegacySearchKeys,
  decideStallAction,
  computeSearchTarget,
} from '../app/searchdecide.js';
import * as levels from '../app/levels.js';
import { normalizeApplication, normalizeAccount } from '../app/config.js';

test('stripLegacySearchKeys 剔除 maxSearches 且不污染原对象', () => {
  const src = { enabled: true, maxSearches: 40, minDelayMs: 8000 };
  const out = stripLegacySearchKeys(src);
  assert.deepEqual(out, { enabled: true, minDelayMs: 8000 });
  assert.equal('maxSearches' in out, false);
  assert.equal(src.maxSearches, 40);

  assert.equal(stripLegacySearchKeys(null), null);
  assert.equal(stripLegacySearchKeys(undefined), undefined);
  assert.equal(stripLegacySearchKeys('x'), 'x');
  const arr = [1, 2];
  assert.equal(stripLegacySearchKeys(arr), arr);
});

test('computeSearchTarget 按差额计算，不设 2 倍安全上限', () => {
  assert.equal(computeSearchTarget({ panelEarned: 12, panelCap: 15 }), 1);
  assert.equal(computeSearchTarget({ panelEarned: 57, panelCap: 60 }), 1);
  assert.equal(computeSearchTarget({ panelEarned: 60, panelCap: 60 }), 0);
  assert.equal(computeSearchTarget({ panelEarned: 0, panelCap: 15 }), 5);
  assert.equal(computeSearchTarget({ panelEarned: null, panelCap: null, fallbackCapPoints: 15, fallbackCapSearches: 5 }), 5);
  assert.equal(computeSearchTarget({ panelEarned: 0, panelCap: 60 }), 20);
  assert.equal(computeSearchTarget({ panelEarned: null, panelCap: null, targetCount: 7 }), 7);
});

test('decideStallAction 各分支返回正确且不原地等待', () => {
  assert.deepEqual(
    decideStallAction({ earned: 60, cap: 60, panelReadable: true }),
    { action: 'stop-full' },
  );
  assert.deepEqual(
    decideStallAction({ earned: 45, cap: 60, panelReadable: true, panelStall: 1 }),
    { action: 'defer-stall', lack: 15 },
  );
  assert.deepEqual(
    decideStallAction({ earned: 0, cap: 60, panelReadable: true, panelStall: 2 }),
    { action: 'defer-stall', lack: 60 },
  );
  assert.deepEqual(
    decideStallAction({ earned: null, cap: null, panelReadable: false }),
    { action: 'defer-stall', lack: null },
  );
  assert.deepEqual(
    decideStallAction({ earned: 60, cap: 60, panelReadable: true, idMismatch: true }),
    { action: 'abort-mismatch', reason: 'session-mismatch' },
  );
  assert.deepEqual(
    decideStallAction({ earned: 30, cap: 60, panelReadable: true, idMismatch: true }),
    { action: 'abort-mismatch', reason: 'session-mismatch' },
  );
});

test('levels.js 额度函数正常且不再导出 dailySearchLimitFor', () => {
  assert.equal(levels.searchCapFor('gold').points, 60);
  assert.equal(levels.searchCapFor('gold').searches, 20);
  assert.equal(levels.searchCapFor('金牌会员').points, 60);
  assert.equal(levels.searchCapFor('银牌会员').points, 30);
  assert.equal(levels.searchCapFor('会员').points, 15);
  assert.equal(levels.searchCapFor('会员').searches, 5);
  assert.equal(levels.POINTS_PER_SEARCH, 3);
  assert.equal('dailySearchLimitFor' in levels, false);
});

test('config 纯归一化函数剔除旧 maxSearches 及 refill/settle 残留', () => {
  const app = normalizeApplication({
    search: { maxSearches: 40, refillRounds: 2, refillSettleMs: 40000, settleMs: 45000, minDelayMs: 9000 },
  });
  assert.equal('maxSearches' in app.search, false);
  assert.equal('refillRounds' in app.search, false);
  assert.equal('refillSettleMs' in app.search, false);
  assert.equal('settleMs' in app.search, false);
  assert.equal(app.search.minDelayMs, 9000);
  assert.equal(app.autopilot.deadlineHour, 20);
  assert.equal('maxSearches' in app.search && app.search.maxSearches === 40, false);

  const acc = normalizeAccount({
    id: 'acc-x',
    overrides: { search: { enabled: true, maxSearches: 25, mobileMode: true } },
  });
  assert.deepEqual(acc.overrides.search, { enabled: true, mobileMode: true });
});
