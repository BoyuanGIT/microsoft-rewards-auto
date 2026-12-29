/**
 * 完成判定的回归测试（纯函数，不需要浏览器）
 *
 * 这些用例对应的是**真实踩过的坑**，不是凑覆盖率：
 *   - 「界面说已完成、搜索其实没做」      → 明细读不到时必须 unknown，不能 done
 *   - 「额度卡片说满了就当真」            → 卡片只是弱证据，必须仍待核验
 *   - 「轻量核验把已做完的任务判成未完成」 → scope 之外的检查项要沿用上次结论
 *   - 「旧版本的完成标记被无脑升级」      → v1 里没有搜索凭据的 complete 必须迁成 unknown
 *
 * 运行：npm test
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveDay, searchSettled, DAY_STATE } from '../app/day.js';
import { migrateProgress } from '../app/progress.js';

const CFG = { search: { enabled: true }, tasks: { enabled: true } };
const ALL = ['search', 'dailyset', 'daily'];

/** 一次「全都读到了、也都做完了」的观测 */
function observed(patch = {}) {
  return {
    scope: ALL,
    search: { earned: 60, cap: 60 },
    quota: [],
    dailysetTasks: [{ title: '每日箴言', done: true, kind: 'visit' }],
    dailyTasks: [{ title: '使用搜索栏', done: true, kind: 'action' }],
    ...patch,
  };
}

/* ---------------- 三态推导 ---------------- */

test('明细确认拿满 + 任务全部完成 → done', () => {
  const r = resolveDay({ cfg: CFG, observation: observed() });
  assert.equal(r.state, DAY_STATE.DONE);
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.unverified, []);
  assert.equal(r.checks.search.status, 'ok');
  assert.equal(r.checks.search.earned, 60);
});

test('明细差 15 分 → pending，并算出还差 5 次', () => {
  const r = resolveDay({ cfg: CFG, observation: observed({ search: { earned: 45, cap: 60 } }) });
  assert.equal(r.state, DAY_STATE.PENDING);
  assert.match(r.issues[0], /搜索还剩 5 次（45\/60 分）/);
  assert.deepEqual(r.unverified, []);
});

test('明细读不到、也没有额度卡片 → unknown（既不许说完成，也不许说没做）', () => {
  const r = resolveDay({ cfg: CFG, observation: observed({ search: null }) });
  assert.equal(r.state, DAY_STATE.UNKNOWN);
  assert.deepEqual(r.unverified, ['search']);
  assert.match(r.issues[0], /搜索进度未确认/);
});

test('只有额度卡片且显示已满 → 仍是 unknown（弱证据不足以判定完成）', () => {
  const r = resolveDay({
    cfg: CFG,
    observation: observed({
      search: null,
      quota: [{ kind: 'search', done: 1, total: 1, remaining: 0 }],
    }),
  });
  assert.equal(r.checks.search.status, 'weak');
  assert.equal(r.state, DAY_STATE.UNKNOWN);
  assert.deepEqual(r.unverified, ['search']);
  assert.equal(r.issues.length, 0, '弱证据不该报「还差几次」，只该说待核验');
});

test('额度卡片显示还差 → pending（有具体证据就不算说不清）', () => {
  const r = resolveDay({
    cfg: CFG,
    observation: observed({
      search: null,
      quota: [{ kind: 'search', done: 0, total: 1, remaining: 1 }],
    }),
  });
  assert.equal(r.state, DAY_STATE.PENDING);
  assert.match(r.issues[0], /搜索还剩 1 次（0\/1）/);
});

test('搜索被用户关闭 → 不计入判定', () => {
  const cfg = { ...CFG, search: { enabled: false } };
  const r = resolveDay({ cfg, observation: observed({ search: null }) });
  assert.equal(r.checks.search.status, 'off');
  assert.equal(r.state, DAY_STATE.DONE);
});

/* ---------------- 任务项 ---------------- */

test('每日活动没做完 → pending，并计入 autoPending', () => {
  const r = resolveDay({
    cfg: CFG,
    observation: observed({
      dailysetTasks: [
        { title: '每日箴言', done: true, kind: 'visit' },
        { title: '看新闻', done: false, kind: 'visit' },
      ],
    }),
  });
  assert.equal(r.state, DAY_STATE.PENDING);
  assert.equal(r.issues[0], '每日活动：看新闻');
  assert.equal(r.autoPending, 1);
});

test('无法当天自动完成的类型不算未完成（否则软件整天白跑）', () => {
  const r = resolveDay({
    cfg: CFG,
    observation: observed({
      dailysetTasks: [
        { title: '设定奖励目标', done: false, kind: 'reward-goal' },
        { title: '连续搜索 7 天', done: false, kind: 'search-streak' },
        { title: '签到 5 天', done: false, kind: 'mobile-app' },
      ],
      dailyTasks: [
        { title: '邀请好友', done: false, kind: 'referral' },
        { title: '在 App 内完成', done: false, kind: 'edge', href: 'microsoft-edge://x' },
      ],
    }),
  });
  assert.equal(r.state, DAY_STATE.DONE);
  assert.equal(r.autoPending, 0);
});

test('日常任务未完成 → pending', () => {
  const r = resolveDay({
    cfg: CFG,
    observation: observed({ dailyTasks: [{ title: '每日箴言', done: false, kind: 'action' }] }),
  });
  assert.equal(r.state, DAY_STATE.PENDING);
  assert.equal(r.issues[0], '日常任务：每日箴言');
});

test('活动任务都做完但额度卡片说活动 2/3 → 仍判未完成（兜底那把尺）', () => {
  const r = resolveDay({
    cfg: CFG,
    observation: observed({
      dailysetTasks: [{ title: '每日箴言', done: true, kind: 'visit' }],
      quota: [{ kind: 'activity', done: 2, total: 3, remaining: 1 }],
    }),
  });
  assert.equal(r.state, DAY_STATE.PENDING);
  assert.equal(r.issues[0], '每日活动 2/3');
});

/* ---------------- scope：只读了其中一项时，不能推翻其它项 ---------------- */

test('轻量核验只读明细：已确认完成的任务要沿用上次结论', () => {
  const prev = {
    checks: {
      search: { key: 'search', status: 'missing', met: false },
      dailyset: { key: 'dailyset', status: 'ok', met: true },
      daily: { key: 'daily', status: 'ok', met: true },
    },
  };
  const r = resolveDay({
    cfg: CFG,
    prev,
    observation: { scope: ['search'], search: { earned: 60, cap: 60 }, source: 'light-verify' },
  });
  assert.equal(r.state, DAY_STATE.DONE);
  assert.equal(r.checks.dailyset.carried, true);
  assert.equal(r.checks.search.migrated, undefined);
});

test('轻量核验读到了明细，但任务项从来没读过 → 仍是 unknown', () => {
  const r = resolveDay({
    cfg: CFG,
    prev: { checks: { search: { key: 'search', status: 'missing', met: false } } },
    observation: { scope: ['search'], search: { earned: 60, cap: 60 } },
  });
  assert.equal(r.state, DAY_STATE.UNKNOWN);
  assert.deepEqual(r.unverified.sort(), ['daily', 'dailyset']);
});

test('搜索没满时，轻量核验也要如实记成 pending', () => {
  const r = resolveDay({
    cfg: CFG,
    prev: { checks: { dailyset: { key: 'dailyset', status: 'ok', met: true }, daily: { key: 'daily', status: 'ok', met: true } } },
    observation: { scope: ['search'], search: { earned: 51, cap: 60 } },
  });
  assert.equal(r.state, DAY_STATE.PENDING);
  assert.match(r.issues[0], /还差|还剩/);
});

/*
 * 刷新（只读）读不到明细时，不能把早上已经由明细确认的「60/60」降级。
 * 这是「刷新一次就把已完成变成待核验、后台又白跑一轮」的根因。
 */
test('刷新时明细没读到：不降级，沿用上次已确认的完成', () => {
  const done = resolveDay({ cfg: CFG, observation: observed() });
  assert.equal(done.state, DAY_STATE.DONE);

  const r = resolveDay({
    cfg: CFG,
    prev: { checks: done.checks },
    // 刷新时的真实情况：scope 里没有 search（因为明细没展开）
    observation: {
      scope: [],
      search: null,
      quota: [],
      source: 'refresh',
    },
  });
  assert.equal(r.state, DAY_STATE.DONE);
  assert.equal(r.checks.search.carried, true);
  assert.equal(r.checks.search.met, true);
});

test('scope 为空数组 = 这次什么都没读，全部沿用（不等于「全都没做」）', () => {
  const prev = {
    checks: {
      search: { key: 'search', status: 'ok', met: true, earned: 60, cap: 60 },
      dailyset: { key: 'dailyset', status: 'ok', met: true },
      daily: { key: 'daily', status: 'missing', met: false },
    },
  };
  const r = resolveDay({ cfg: CFG, observation: { scope: [] }, prev });
  // daily 上次就说不清，沿用之后仍然是说不清 → unknown（而不是 done）
  assert.equal(r.state, DAY_STATE.UNKNOWN);
  assert.deepEqual(r.unverified, ['daily']);
  assert.equal(r.checks.search.met, true);
});

/* ---------------- 旧数据迁移 ---------------- */

test('v1 complete + 搜索有凭据 → 迁成 done', () => {
  const v2 = migrateProgress({
    date: '2026-11-15',
    complete: true,
    verified: { search: true },
    completeSource: 'panel',
    attempts: 2,
  });
  assert.equal(v2.v, 2);
  assert.equal(v2.state, DAY_STATE.DONE);
  assert.equal(v2.checks.search.status, 'ok');
  assert.equal(v2.attempts, 2);
});

test('v1 complete 但没有搜索凭据 → 迁成 unknown（不能被无脑升级成已完成）', () => {
  const v2 = migrateProgress({ date: '2026-11-15', complete: true, verified: { search: false } });
  assert.equal(v2.state, DAY_STATE.UNKNOWN);
  assert.deepEqual(v2.unverified, ['search']);
  assert.equal(v2.checks.search.met, false);
});

test('v1 没完成 → 迁成 pending', () => {
  const v2 = migrateProgress({
    date: '2026-11-15',
    complete: false,
    issues: ['搜索还剩 3 次'],
  });
  assert.equal(v2.state, DAY_STATE.PENDING);
  assert.deepEqual(v2.issues, ['搜索还剩 3 次']);
});

/* ---------------- 便利函数 ---------------- */

test('searchSettled 只认权威读数', () => {
  const ok = resolveDay({ cfg: CFG, observation: observed() });
  assert.equal(searchSettled(ok.checks), true);

  const weak = resolveDay({
    cfg: CFG,
    observation: observed({ search: null, quota: [{ kind: 'search', done: 1, total: 1, remaining: 0 }] }),
  });
  assert.equal(searchSettled(weak.checks), false);

  const off = resolveDay({ cfg: { ...CFG, search: { enabled: false } }, observation: observed() });
  assert.equal(searchSettled(off.checks), true);
});

/* ---------------- 「永不执行」清单 ----------------
 *
 * 场景（真实发生）：同一张卡「使用搜索栏赚取 100 积分」在 8 个账号上都出现，
 * 用户明确要求永久不做它。如果清单只影响执行、不影响判定，那么这一项会
 * 永远挂在「今日未完成」里，后台每隔 15 分钟白跑一次、通知也一直在催。
 */

import { taskKey, sameTask, matchesSkip } from '../app/taskmatch.js';

const SKIP = [{ key: taskKey('使用搜索栏赚取 100 积分'), title: '使用搜索栏赚取 100 积分', points: 100 }];

test('清单命中：完全一致、标点差异、带后缀括号都算同一项', () => {
  assert.equal(matchesSkip('使用搜索栏赚取 100 积分', SKIP), true);
  assert.equal(matchesSkip('使用搜索栏赚取100积分', SKIP), true);
  assert.equal(matchesSkip('使用搜索栏赚取 100 积分（需桌面奖励应用）', SKIP), true);
  assert.equal(matchesSkip('邀请好友加入', SKIP), false);
});

test('短标题不靠「包含」误命中', () => {
  // 「搜索」只有 2 字，不能因为出现在长标题里就命中整条
  assert.equal(sameTask('搜索', '使用搜索栏赚取 100 积分'), false);
  assert.equal(matchesSkip('搜索', SKIP), false);
});

test('清单里的任务不再参与「今天做完没有」的判定', () => {
  const cfg = { ...CFG, tasks: { enabled: true, skipTasks: SKIP } };
  const r = resolveDay({
    cfg,
    observation: observed({
      search: { earned: 60, cap: 60 },
      dailysetTasks: [{ title: '每日箴言', done: true, kind: 'visit' }],
      dailyTasks: [
        { title: '使用搜索栏赚取 100 积分', done: false, kind: 'action' },
        { title: '每日箴言阅读', done: true, kind: 'action' },
      ],
    }),
  });
  assert.equal(r.state, DAY_STATE.DONE);
  assert.deepEqual(r.issues, []);
});

test('没有清单时同一批任务仍是未完成（对照）', () => {
  const r = resolveDay({
    cfg: CFG,
    observation: observed({
      dailyTasks: [{ title: '使用搜索栏赚取 100 积分', done: false, kind: 'action' }],
    }),
  });
  assert.equal(r.state, DAY_STATE.PENDING);
  assert.match(r.issues.join(' '), /使用搜索栏/);
});
