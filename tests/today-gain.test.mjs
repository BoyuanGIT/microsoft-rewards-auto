import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSnapshot, makeTodayPoints, earnedTodayFromSnapshot, localDateKey,
} from '../app/snapshot.js';

const today = localDateKey();

test('今日获得取 Rewards「积分明细」的今日积分，而不是本地差额累加', () => {
  const snap = buildSnapshot({ signedIn: true, rawPoints: 14232 }, null, { todayPoints: 95 });
  assert.deepEqual(
    { date: snap.todayPoints.date, total: snap.todayPoints.total },
    { date: today, total: 95 },
  );
  assert.equal(earnedTodayFromSnapshot(snap), 95);
});

test('两个账号各自保存自己的今日积分', () => {
  const a = buildSnapshot({}, null, { todayPoints: 95 });
  const b = buildSnapshot({}, null, { todayPoints: 35 });
  assert.equal(earnedTodayFromSnapshot(a), 95);
  assert.equal(earnedTodayFromSnapshot(b), 35);
});

test('今日积分是 0 就显示 0，不当成没读到', () => {
  const snap = buildSnapshot({}, null, { todayPoints: 0 });
  assert.equal(snap.todayPoints.total, 0);
  assert.equal(earnedTodayFromSnapshot(snap), 0);
});

test('没读到今日积分就是 null，不伪造 0', () => {
  const snap = buildSnapshot({}, null, {});
  assert.equal(snap.todayPoints, null);
  assert.equal(earnedTodayFromSnapshot(snap), null);
  assert.equal(makeTodayPoints(null), null);
  assert.equal(makeTodayPoints(undefined), null);
  assert.equal(makeTodayPoints(''), null);
});

test('昨天的读数不算今天', () => {
  const snap = buildSnapshot({}, null, { todayPoints: 95 });
  snap.todayPoints.date = '2000-01-01';
  assert.equal(earnedTodayFromSnapshot(snap), null);
});

test('带千分位的读数能解析', () => {
  const snap = buildSnapshot({}, null, { todayPoints: '1,234' });
  assert.equal(snap.todayPoints.total, 1234);
  assert.equal(earnedTodayFromSnapshot(snap), 1234);
});
