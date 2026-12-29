import test from 'node:test';
import assert from 'node:assert/strict';
import { buildSnapshot } from '../app/snapshot.js';

test('快照：未读到分值的卡片保持 null 而不是 0，打卡项按进度算出 done', () => {
  const snap = buildSnapshot(
    {
      url: 'https://rewards.bing.com/', signedIn: true, rawPoints: '1,234', points: 1234,
      streakCards: [
        { title: '必应 搜索: 1/1', progressText: '搜索: 1/1', now: '1', max: '1', points: 5 },
        { title: '移动应用', progressText: '签到: 0/1', now: '0', max: '1', points: undefined },
      ],
      tasks: [{ title: '已完成的活动卡', done: true, points: undefined, kind: 'visit' }],
    },
    null,
    {
      daily: { counter: '40/40', tasks: [{ title: '书法的艺术', points: null, done: true, kind: 'search' }] },
      quests: [{ title: '每周专属', points: null, progress: '0/8', done: false }],
    }
  );
  assert.equal(snap.points, 1234);
  assert.equal(snap.streaks[0].done, true);
  assert.equal(snap.streaks[1].done, false);
  assert.equal(snap.streaks[1].points, null);
  assert.equal(snap.tasks[0].points, null);
  assert.equal(snap.dailyTasks.tasks[0].points, null);
  assert.equal(snap.quests[0].points, null);
});
