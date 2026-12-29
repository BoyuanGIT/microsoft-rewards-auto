/**
 * 跨模块共享的「取消请求」标志
 *
 * 为什么不放在 runner.js：
 *   runner.js 会 import search.js / tasks.js，如果这些模块反过来 import runner.js
 *   取取消标志，就形成 ESM 循环依赖（初始化顺序不确定，容易拿到 undefined）。
 *   这个模块零依赖，谁都能安全引用。
 */

let requested = false;
/**
 * 「停止整批」标志。
 *
 * 只有 requested 是不够的：批量执行是 `for (账号) await runOnce()` 的循环，
 * 取消掉当前账号后，下一轮 runOnce 一开头就 resetCancel() 把标志清了，
 * 于是"点了停止，过两秒它自己又开始跑下一个账号"——用户必须连点 N 次才能停。
 * 这个标志只由 run-all 的循环检查，且只在开始新一轮批量时清除。
 */
let batchStopped = false;

/** 请求取消 */
export function requestCancel() {
  requested = true;
}

/** 清除取消标志（每轮任务开始 / 结束时调用） */
export function resetCancel() {
  requested = false;
}

/** 是否已请求取消 */
export function isCancelRequested() {
  return requested;
}

/** 请求停止整批（同时取消当前账号） */
export function requestBatchStop() {
  batchStopped = true;
  requested = true;
}

/** 开始新一轮批量执行时调用，把「停止整批」清掉 */
export function resetBatchStop() {
  batchStopped = false;
}

/** 批量执行是否已被叫停 */
export function isBatchStopped() {
  return batchStopped;
}

/**
 * 让「不可中断的等待」也能被取消。
 *
 * Playwright 的 click / waitForFunction 一进去就是几秒到几十秒，中途没有任何钩子。
 * 点「停止」后要等它自己超时才停，用户体感就是「点了没反应」。
 * 这里用 race：取消标志一置位就立刻 reject('cancelled')，把控制权还给上层；
 * 原来那个 Promise 仍会自己跑完，但它的结果被丢弃（两侧都接了回调，不会成为未处理拒绝）。
 */
export function raceCancel(promise, stepMs = 200) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setInterval(() => {
      if (!settled && requested) {
        settled = true;
        clearInterval(timer);
        reject(new Error('cancelled'));
      }
    }, stepMs);
    promise.then(
      (v) => { if (!settled) { settled = true; clearInterval(timer); resolve(v); } },
      (e) => { if (!settled) { settled = true; clearInterval(timer); reject(e); } },
    );
  });
}

/**
 * 可被取消打断的等待。
 * 分段轮询（默认 200ms 粒度），而不是一次 setTimeout 睡到底 ——
 * 否则用户点了「停止」还要等完最长 7 秒的搜索间隔才有反应。
 * @param {number} ms 总等待时长
 * @param {number} [stepMs] 轮询粒度
 * @returns {Promise<boolean>} true = 正常睡完；false = 被取消提前唤醒
 */
export async function sleepCancelable(ms, stepMs = 200) {
  const end = Date.now() + Math.max(0, ms);
  while (Date.now() < end) {
    if (requested) return false;
    const slice = Math.min(stepMs, end - Date.now());
    await new Promise((r) => setTimeout(r, slice));
  }
  return !requested;
}
