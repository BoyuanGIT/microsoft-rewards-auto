import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateSessionMatch, verifyBingSession } from '../app/rewards.js';

test('必应页头昵称与 Rewards 账号不一致：判为不一致', () => {
  const r = evaluateSessionMatch({
    headerName: 'TestNick', headerPoints: 15000, dashName: 'OtherUser', dashPoints: 11213,
  });
  assert.equal(r.mismatch, true);
  assert.match(r.reason, /昵称不一致/);
});

test('昵称一致时不再用积分兜底：两边积分同步延迟不算账号不一致', () => {
  const r = evaluateSessionMatch({
    headerName: 'TestNick', headerPoints: 100, dashName: 'TestNick Full', dashPoints: 5000,
  });
  assert.equal(r.mismatch, false);
});

test('昵称是较短者包含于 Rewards 全名：判为一致', () => {
  const r = evaluateSessionMatch({
    headerName: 'Nick', headerPoints: 15003, dashName: 'TestNick Full', dashPoints: 15003,
  });
  assert.equal(r.mismatch, false);
});

test('两边都没读到昵称时，积分接近才算一致、差距大则判不一致', () => {
  assert.equal(evaluateSessionMatch({ headerPoints: 15003, dashPoints: 15000 }).mismatch, false);
  assert.equal(evaluateSessionMatch({ headerPoints: 15003, dashPoints: 2000 }).mismatch, true);
});

test('Rewards 未登录：核验直接返回 signed-out，不打开必应', async () => {
  const r = await verifyBingSession(null, { rewardsSignedIn: false });
  assert.equal(r.status, 'signed-out');
  assert.equal(r.mismatch, false);
});

function fakeBingPage(headerName, headerPoints) {
  let url = 'https://rewards.bing.com/dashboard';
  return {
    url: () => url,
    goto: async (u) => { url = u; return null; },
    waitForTimeout: async () => {},
    waitForLoadState: async () => {},
    evaluate: async (fn) => {
      const src = String(fn);
      if (src.includes('#id_h [aria-label]')) return headerName;
      if (src.includes('#id_rh_w')) return headerPoints;
      return null;
    },
  };
}

test('真实流程：打开必应首页读页头，昵称一致判为通过', async () => {
  const page = fakeBingPage('TestNick', 15293);
  const r = await verifyBingSession(page, { rewardsName: 'TestNick Full', rewardsPoints: 15293 });
  assert.equal(r.status, 'ok');
  assert.equal(r.confidence, 'name');
  assert.equal(r.bingName, 'TestNick');
  assert.equal(r.bingPoints, 15293);
  assert.equal(r.dashName, 'TestNick Full');
  assert.equal(page.url(), 'https://cn.bing.com/');
});

test('真实流程：页头停在别的账号判为 mismatch', async () => {
  const page = fakeBingPage('TestNick', 15000);
  const r = await verifyBingSession(page, { rewardsName: 'OtherUser', rewardsPoints: 11213 });
  assert.equal(r.status, 'mismatch');
  assert.equal(r.mismatch, true);
  assert.match(r.reason, /昵称不一致/);
});
