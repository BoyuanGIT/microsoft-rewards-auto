/**
 * 「使用搜索栏赚取 N 积分」这类任务的自动化。
 *
 * 卡片 href 不是网址，而是协议调用：
 *   microsoft-edge://?ux=searchbar&pc=esb004
 *
 * 2026-11-09 在 acc-9 上实测（可见窗口）：
 *   1. 用**真实鼠标**点卡片 → Edge 弹出它自己的「搜索栏」浮层
 *      （浮层属于浏览器外壳，不在网页 DOM 里，所以 querySelector 找不到、
 *        Playwright 的 keyboard 也送不进去）
 *   2. 用**系统键盘**打字 → 回车。注意中文输入法会把字母先收进组字框，
 *      **第一下回车只是上屏，第二下才提交搜索**，所以这里固定准备两次回车。
 *   3. 新标签页打开：
 *      https://cn.bing.com/search?q=testsearch&...&FORM=ANWSB4&PC=esb004
 *      ↑ 末尾 PC=esb004 就是「搜索栏搜索」的归属参数，说明这次搜索被认了
 *
 * 所以这条路能自动化，但有三个硬约束，缺一不可：
 *   · 必须**可见窗口**：无头模式没有浏览器外壳，浮层根本不存在
 *   · 必须**系统级键盘**：浮层不接收页面级键盘事件
 *   · 系统键盘打给**当前前台窗口**：执行那十几秒不能切换窗口
 *
 * 上一版之所以判定「做不到」，是因为把「打字」和「回车」塞进同一次 SendKeys
 * 立刻发出，浮层还没拿到焦点，回车被丢掉，于是既没跳转也没搜索请求 —— 
 * 看起来就像点了没反应。
 */
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { log } from './logger.js';
import { safeGoto } from './net.js';
import { EARN } from './rewards.js';
import { loadConfig } from './config.js';
import { accountProfileDir } from './paths.js';
import { launchBrowser, getPage, closeBrowser } from './browser.js';
import { loadState, saveState, todayKey } from './store.js';

const SLEEP = (ms) => new Promise((r) => setTimeout(r, ms));
const KEY_SCRIPT = fileURLToPath(new URL('./keys.ps1', import.meta.url));

/**
 * 搜索词：只用**单个 ASCII 单词**。
 *
 * 两个原因：
 *   1. 中文输入法（微软拼音）在这些字母上会进入组字状态，空格键会被拿去选候选词
 *      —— 实测「cheap flights」最后搜成了「cheapflights」，空格被吃掉了；
 *   2. SendKeys 对非 ASCII 不可靠。
 */
const TERMS = [
  'weather', 'coffee', 'headphones', 'bicycle', 'sunrise', 'volcano',
  'stadium', 'library', 'camera', 'puzzle', 'keyboard', 'airport',
];

function pickTerm(input) {
  const t = String(input || '').trim();
  // 手动指定的词也过滤掉 SendKeys 的保留字符（+ ^ % ~ ( ) { } [ ]）
  if (t && !/[+^%~(){}[\]]/.test(t)) return t.slice(0, 40);
  return TERMS[Math.floor(Math.random() * TERMS.length)];
}

/**
 * 往**当前前台窗口**发送键盘输入
 * @param {string} text 要打的字；空字符串表示只敲回车
 * @param {number} delay 打完字后等多久再敲回车
 */
function sendKeys(text, delay = 1200, profileDir = '') {
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', KEY_SCRIPT, '-Text', text, '-Delay', String(delay)];
  if (profileDir) args.push('-Profile', profileDir);
  try {
    const out = execFileSync('powershell', args, { encoding: 'utf8', timeout: 40000 }).trim();
    return out || 'ok';
  } catch (err) {
    throw new Error('系统键盘发送失败：' + err.message);
  }
}

/** 定位「使用搜索栏」那张卡（返回可点击坐标与卡面文案） */
async function locateSearchCard(page) {
  await safeGoto(page, EARN, { timeout: 60000 });
  await page.waitForTimeout(3500);

  // /earn 页会二次渲染，读到空就再等等
  for (let attempt = 0; attempt < 6; attempt++) {
    const hit = await page.evaluate(() => {
      const box = document.querySelector('#moreactivities');
      if (!box) return null;
      const a = [...box.querySelectorAll('a[href]')].find((x) => /searchbar/i.test(x.href || ''));
      if (!a) return null;
      let card = a;
      for (let i = 0; i < 8 && card.parentElement; i++) {
        const up = card.parentElement;
        if ([...up.querySelectorAll('a[href]')].filter((x) => x.href !== a.href).length > 0) break;
        card = up;
      }
      a.scrollIntoView({ block: 'center' });
      const r = a.getBoundingClientRect();
      const cardText = card.innerText || '';
      // 「第 2 天完成！继续使用搜索栏 1 天」→ 2/3 天
      const dd = cardText.match(/第\s*(\d+)\s*天完成/);
      const dl = cardText.match(/继续[^0-9]{0,8}(\d+)\s*天/);
      const total = dd ? Number(dd[1]) + (dl ? Number(dl[1]) : 0) : 0;
      return {
        href: a.href,
        text: (cardText || '').replace(/\s+/g, ' ').slice(0, 140),
        done: /已完成/.test(cardText),
        progress: dd ? `${dd[1]}/${total || '?'} 天` : null,
        x: r.x + r.width / 2,
        y: r.y + r.height / 2,
        w: r.width,
        h: r.height,
      };
    });
    if (hit) return hit;
    await page.waitForTimeout(2500);
  }
  return null;
}

/**
 * 完成「使用搜索栏」任务
 * @param {string} accountId
 * @param {{term?: string}} [opts]
 * @returns {Promise<{ok:boolean, term:string, url?:string, cardText?:string, message:string, alreadyDone?:boolean}>}
 */
export async function completeSearchBarTask(accountId, opts = {}) {
  const cfg = loadConfig(accountId);
  const term = pickTerm(opts.term);

  const { context } = await launchBrowser(cfg, { forceHeaded: true });
  let closed = false;
  const finish = async () => {
    if (!closed) { closed = true; await closeBrowser(accountId).catch(() => {}); }
  };

  const opened = [];
  const onPage = (p) => opened.push(p);
  context.on('page', onPage);

  try {
    const page = await getPage(context);
    const profileDir = accountProfileDir(accountId);
    let card = await locateSearchCard(page);
    if (!card) {
      await finish();
      return { ok: false, term, message: '没找到「使用搜索栏」这张卡：可能该账号没有此任务，或页面还在渲染，稍后重试' };
    }

    /*
     * 为什么要两轮：这个窗口是后台进程拉起来的，Windows 不会把前台交给它
     * （实测第一次就是这样：字打进去了，但打给了别的窗口）。
     * 第一轮失败时用 keys.ps1 的 -Profile 把 Edge 窗口强制切到前台再试一次。
     */
    let hit = null;
    for (let attempt = 1; attempt <= 2 && !hit; attempt++) {
      if (attempt > 1) {
        log.info('搜索栏任务：没出结果，重新点一次卡片再试（这次会先把窗口切到前台）');
        card = await locateSearchCard(page);
        if (!card) break;
        await page.waitForTimeout(500);
      }

      log.step(`搜索栏任务：点击卡片（当前状态：${card.done ? '页面显示已完成' : '未完成'}）`);
      await page.bringToFront();
      await page.waitForTimeout(400);
      await page.mouse.move(card.x, card.y);
      await page.mouse.down();
      await page.waitForTimeout(90);
      await page.mouse.up();
      await page.waitForTimeout(2200);   // 等 Edge 的搜索栏浮层弹出

      log.info(`搜索栏任务：把 Edge 切到前台，输入「${term}」后回车`);
      sendKeys(term, 1400, profileDir);

      /*
       * 为什么准备好敲两次回车：中文输入法（微软拼音）会把输入的字母先收进组字框，
       * **第一次回车只是把字母上屏，第二次回车才真正提交搜索**。
       * 所以先等 3 秒，没出结果就补一次回车，而不是傻等 14 秒。
       */
      hit = await waitSearchPage(context, opened, 3000);
      if (!hit) {
        log.info('搜索栏任务：第一次回车被输入法拿去上屏了，补一次回车提交');
        sendKeys('', 0, profileDir);
        hit = await waitSearchPage(context, opened, 8000);
      }
    }

    if (!hit) {
      await finish();
      return {
        ok: false, term,
        message: '已点开搜索栏并输入了词，但没等到搜索结果页。点「一键完成」后请不要切换窗口，稍后重试',
      };
    }

    const url = hit.url();
    log.success(`搜索栏任务：搜索已发出 → ${url.slice(0, 120)}`);
    const attributed = /[?&]pc=esb004/i.test(url) || /pc=esb004/i.test(url);
    await hit.close().catch(() => {});

    /*
     * 记下「今天已经点过」。
     * 这张卡要求**每天点一次、点满 3 天**，但页面文案只写「第 N 天完成」，
     * 光看页面分不清「今天点过了」还是「今天还没点、只是显示到第 N 天」。
     * 所以本地留一条记录，界面上就能直接告诉你今天点没点过，
     * 也避免同一小时内连点好几次。
     */
    const today = todayKey();
    const prev = loadState(accountId).searchBar || null;
    const sameDay = prev && prev.date === today;
    saveState(accountId, {
      searchBar: {
        date: today,
        at: new Date().toISOString(),
        term,
        count: (sameDay ? (prev.count || 0) : 0) + 1,
        progress: card.progress || null,
      },
    });

    await finish();
    return {
      ok: true,
      term,
      url,
      cardText: card.text,
      alreadyDone: card.done,
      message: card.done
        ? `已在搜索栏搜索「${term}」，搜索已发出。这张卡已经完成，不用再点`
        : `已在搜索栏搜索「${term}」，搜索已发出${attributed ? '（带 PC=esb004 归属参数）' : ''}`
          + `${card.progress ? `，当前 ${card.progress}` : ''}。每天点一次，点满天数即可，明天记得再点`,
    };
  } catch (err) {
    await finish();
    throw err;
  } finally {
    context.off('page', onPage);
  }
}

/** 轮询等待一个新的必应搜索结果页 */
async function waitSearchPage(context, opened, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const hit = opened.find((p) => !p.isClosed() && /bing\.com\/search/i.test(p.url()));
    if (hit) return hit;
    const existing = context.pages().find((p) => !p.isClosed() && /bing\.com\/search/i.test(p.url()));
    if (existing) return existing;
    await SLEEP(800);
  }
  return null;
}
