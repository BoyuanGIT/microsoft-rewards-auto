import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_APPLICATION, normalizeApplication } from '../app/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8');

test('默认全局设置只有自动补跑，不再有固定定时计划', () => {
  assert.equal('schedule' in DEFAULT_APPLICATION, false);
  assert.equal(DEFAULT_APPLICATION.autopilot.enabled, true);
});

test('旧 settings.json 里的 schedule 不会重新进入生效配置', () => {
  const app = normalizeApplication({
    schedule: { enabled: true, mode: 'daily', dailyTimes: ['09:10'] },
    autopilot: { checkMinutes: 25 },
    deprecatedOption: true,
  });
  assert.equal('schedule' in app, false);
  assert.equal('deprecatedOption' in app, false);
  assert.equal(app.autopilot.checkMinutes, 25);
  assert.equal(app.autopilot.retryMinutes, DEFAULT_APPLICATION.autopilot.retryMinutes);
});

test('调度器源码已删除，运行入口不再引用它', () => {
  assert.equal(fs.existsSync(path.join(root, 'app/scheduler.js')), false);
  for (const file of ['app/main.js', 'app/server.js', 'app/autopilot.js', 'app/cancel.js', 'app/tray.js', 'app/config.js']) {
    assert.doesNotMatch(read(file), /startScheduler|stopScheduler|refreshNextRun|computeNextRun|pauseScheduler|resumeScheduler/, file);
  }
});

test('设置页、总览、状态和托盘脚本不再暴露定时计划', () => {
  for (const file of ['app/web/index.html', 'app/web/app.js', 'app/tray.ps1', 'app/tray.js']) {
    assert.doesNotMatch(read(file), /sched_enabled|schedWarn|timesList|nextRunAt|暂停定时|定时执行/, file);
  }
});
