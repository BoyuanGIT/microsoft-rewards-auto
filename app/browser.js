/**
 * 浏览器管理：启动持久化上下文（保留登录 Cookie）、登录检测、登录引导
 *
 * 每个账号使用各自独立的配置目录，因此登录态彼此隔离、互不影响。
 */
import fs from 'node:fs';
import { chromium } from 'playwright-core';
import {
  ensureDirs, accountProfileDir, accountShotDir, sanitizeId,
} from './paths.js';
import { log } from './logger.js';
import { getCurrentAccountId, getAccount, resolveAccountConfig } from './config.js';
import { isLoggingIn, markLoggingIn } from './locks.js';

const WIN_CANDIDATES = {
  msedge: [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
  chrome: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    process.env.LOCALAPPDATA ? `${process.env.LOCALAPPDATA}\\Google\\Chrome\\Application\\chrome.exe` : '',
  ],
};

/** 探测本机是否安装了指定浏览器 */
export function detectBrowser(kind) {
  if (kind === 'chromium') {
    return { kind, execPath: null, available: true, label: 'Playwright Chromium（自动下载）' };
  }
  for (const p of WIN_CANDIDATES[kind] || []) {
    if (p && fs.existsSync(p)) {
      return { kind, execPath: p, available: true, label: kind === 'msedge' ? 'Microsoft Edge' : 'Google Chrome' };
    }
  }
  return { kind, execPath: null, available: false, label: kind === 'msedge' ? 'Microsoft Edge（未安装）' : 'Google Chrome（未安装）' };
}

export function listBrowsers() {
  return ['msedge', 'chrome', 'chromium'].map((k) => detectBrowser(k));
}

/* ---------------- 上下文管理 ---------------- */

/**
 * 按账号维护已打开的浏览器上下文。
 *
 * 关键：必须按账号隔离。早期实现只保存「一个活动上下文」，导致第二个账号
 * 复用了第一个账号的浏览器配置目录 —— 于是读的是别的账号的积分、搜的是
 * 别的账号的会话，任务自然完成不了。
 */
const contexts = new Map(); // accountId -> { context, kind }

export function isBrowserOpen() {
  for (const [, v] of contexts) {
    try { if (!v.context.pages().every((p) => p.isClosed())) return true; } catch { /* 忽略 */ }
  }
  return contexts.size > 0;
}

export function currentBrowserAccount() {
  return [...contexts.keys()][0] || null;
}

/** 已打开浏览器的账号 id 列表 */
export function openBrowserAccounts() {
  return [...contexts.keys()];
}

function resolveAccount(accountId) {
  return sanitizeId(accountId || getCurrentAccountId() || 'acc-1');
}

/**
 * 启动（或复用）**指定账号**的浏览器上下文
 * @param {object} cfg 该账号的生效配置
 * @param {{ forceHeaded?: boolean }} [opts]
 */
export async function launchBrowser(cfg, opts = {}) {
  const accountId = resolveAccount(cfg?.account?.id);

  // 该账号已有打开的上下文 -> 复用
  const existing = contexts.get(accountId);
  if (existing) {
    /*
     * 登录引导必须用可见窗口。如果这个账号的上下文是后台（headless）模式
     * ——比如刚刷新过账户还没关——直接复用会让用户「点了登录却什么窗口都没有」，
     * 然后等四分钟超时。这里先关掉后台实例，再开可见窗口。
     */
    if (opts.forceHeaded && existing.headless) {
      log.info(`账号 ${accountId} 当前是后台浏览器，切换为可见窗口以便登录…`);
      contexts.delete(accountId);
      await existing.context.close().catch(() => {});
    } else {
      log.debug(`复用账号 ${accountId} 已打开的浏览器`);
      return { context: existing.context, kind: existing.kind, accountId, reused: true };
    }
  }

  ensureDirs(accountId);
  const bcfg = cfg.browser || {};
  const kind = bcfg.kind || 'msedge';
  const info = detectBrowser(kind);
  const headless = opts.forceHeaded ? false : bcfg.headless !== false;

  if (kind !== 'chromium' && !info.available) {
    throw new Error(`未检测到 ${info.label}，请在设置里改用 Chrome 或 Playwright Chromium。`);
  }

  const headlessArgs = headless
    ? ['--headless=new', '--disable-gpu', '--hide-scrollbars', '--mute-audio', '--window-size=1440,900']
    : ['--start-maximized'];

  const options = {
    headless: false, // 由 args 控制，避免新版无头模式被 playwright 调整
    args: [
      ...headlessArgs,
      '--no-first-run',
      '--no-default-browser-check',
      // 上次窗口被强杀时会弹「恢复页面」气泡，看起来像窗口自己在跳，直接抑制
      '--disable-session-crashed-bubble',
      '--hide-crash-restore-bubble',
      '--disable-blink-features=AutomationControlled',
      '--disable-features=Translate,OptimizationHints,msForceBrowserSignIn,msEdgeUpdateLaunchServicesPreferredVersion',
      `--lang=${bcfg.locale || 'zh-CN'}`,
    ],
    viewport: headless ? { width: 1440, height: 900 } : null,
    locale: bcfg.locale || 'zh-CN',
    timezoneId: 'Asia/Shanghai',
    ignoreDefaultArgs: ['--enable-automation'],
    acceptDownloads: false,
  };

  options.channel = kind === 'chromium' ? 'chromium' : kind;
  const execPath = bcfg.executablePath || info.execPath;
  if (execPath && kind !== 'chromium') options.executablePath = execPath;

  const profileDir = accountProfileDir(accountId);
  log.info(`启动浏览器：${info.label}${headless ? '（后台无窗口）' : '（可见窗口）'} · 账号 ${accountId}`);
  log.debug(`该账号配置目录：${profileDir}`);

  const context = await chromium.launchPersistentContext(profileDir, options);
  contexts.set(accountId, { context, kind, headless });

  context.setDefaultTimeout(bcfg.timeoutMs || 45000);
  context.setDefaultNavigationTimeout(bcfg.timeoutMs || 45000);

  await context.addInitScript(() => {
    try {
      Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
    } catch { /* 忽略 */ }
  });

  context.on('close', () => {
    contexts.delete(accountId);
    log.debug(`账号 ${accountId} 的浏览器已关闭`);
  });

  return { context, kind, accountId, reused: false };
}

/**
 * 关闭浏览器
 * @param {string} [accountId] 指定账号；不传则关闭所有**空闲**账号的浏览器
 *
 * 注意：不传 accountId 时不会动「正在登录」的账号。以前只要有一个任务或一次刷新
 * 结束就 closeBrowser() 全关，会把用户正在操作的登录窗口一起关掉——表现就是
 * 「窗口突然没了」或「页面跑到一半被掐断」。
 */
export async function closeBrowser(accountId) {
  const ids = accountId ? [resolveAccount(accountId)] : [...contexts.keys()];
  for (const id of ids) {
    if (!accountId && isLoggingIn(id)) {
      log.debug(`账号 ${id} 正在登录，跳过关闭浏览器`);
      continue;
    }
    const entry = contexts.get(id);
    if (!entry) continue;
    contexts.delete(id);
    try {
      // 关闭成功的日志由 context 的 'close' 事件统一打（这里再打一条会重复）
      await entry.context.close();
    } catch (err) {
      log.warn(`关闭账号 ${id} 的浏览器出错:`, err.message);
    }
  }
}

/** 取一个工作页面 */
export async function getPage(ctx) {
  const pages = ctx.pages().filter((p) => !p.isClosed());
  return pages[0] || (await ctx.newPage());
}

/** 出错时截图，便于排查页面改版 */
export async function screenshot(name = 'shot', accountId = null) {
  const id = resolveAccount(accountId || getCurrentAccountId());
  const entry = contexts.get(id);
  if (!entry) return null;
  try {
    const path = await import('node:path');
    ensureDirs(id);
    const page = await getPage(entry.context);
    const file = path.join(accountShotDir(id), `${name}.png`);
    await page.screenshot({ path: file, fullPage: false });
    return file;
  } catch {
    return null;
  }
}

/**
 * 用**某个账号自己的配置目录**打开可见窗口并跳到指定页面。
 *
 * 为什么需要它：评论、邀请好友、绑定桌面 App 这类任务只能本人点，但直接用系统
 * Chrome 打开时用的是 Chrome 默认配置里的登录态——永远是同一个账号，于是出现
 * 「点开的是 A 的页面，却要给 B 做任务」。这里走的是该账号专属的 browser-profile，
 * 打开的页面天然就是这个账号的身份，不会再串号。
 *
 * 窗口开着期间把该账号标记为「手动占用」，调度器与手动执行都不会来抢这个窗口
 * （否则一轮定时任务会把用户正在操作的页面导航走）。关掉窗口即自动解除。
 */
export async function openForAccount(accountId, targetUrl) {
  const id = resolveAccount(accountId);
  const acc = getAccount(id);
  if (!acc) throw new Error('账号不存在：' + id);
  const url = String(targetUrl || '').trim() || 'https://rewards.bing.com/dashboard';
  if (!/^https?:\/\//i.test(url)) throw new Error('只支持 http / https 链接');

  const cfg = resolveAccountConfig(id);
  const { context, reused } = await launchBrowser(
    { ...cfg, browser: { ...(cfg.browser || {}), headless: false } },
    { forceHeaded: true },
  );
  const page = await getPage(context);
  log.info(`用账号 [${acc.label}] 自己的登录态打开：${url}`);
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 })
    .catch((e) => log.warn('页面打开较慢（已忽略）：' + String(e.message).split('\n')[0]));

  markLoggingIn(id, true);
  /*
   * 窗口开着期间标记为「手动占用」，调度器不会来抢。
   * 但用户很可能开完就忘了关——那样这个账号会永远排在调度之外，而且毫无提示。
   * 所以再加一道保险：30 分钟后自动解除占用（关窗口会立刻解除）。
   */
  const autoRelease = setTimeout(() => {
    if (isLoggingIn(id)) {
      markLoggingIn(id, false);
      log.info(`账号 ${id} 的手动窗口已开了 30 分钟，自动解除占用（窗口不会被关掉，可继续用）。`);
    }
  }, 30 * 60 * 1000);
  if (autoRelease.unref) autoRelease.unref();

  context.once('close', () => {
    clearTimeout(autoRelease);
    markLoggingIn(id, false);
    log.debug(`账号 ${id} 的手动窗口已关闭`);
  });
  return { ok: true, accountId: id, url: page.url(), reused };
}

/* ---------------- 登录态 ---------------- */

/** 页头是否出现积分余额（已登录的最可靠标志） */
async function headerPoints(page) {
  try {
    return await page.evaluate(() => {
      for (const s of ['#id_rh_w', '#rh_rwm', '.points-container', '#id_rc']) {
        const el = document.querySelector(s);
        const v = (el?.textContent || '').replace(/[,\s]/g, '');
        if (el && /^\d{2,7}$/.test(v)) return v;
      }
      return null;
    });
  } catch {
    return null;
  }
}

/**
 * 检测是否已登录 Microsoft
 * 判定标准：必应页头出现积分余额，且页面上没有「登录以赚取奖励」提示。
 * 后者是权威的未登录标志（未登录时 Bing 会渲染示例数据，不能只看有没有积分元素）。
 */
export async function isSignedIn(page) {
  try {
    await page.goto('https://cn.bing.com/', { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(2500);
    const body = await page.evaluate(() => document.body?.innerText || '').catch(() => '');
    if (/登录以赚取奖励|Sign in to earn|登录以赚取积分/i.test(body)) return false;
    const pts = await headerPoints(page);
    return !!pts;
  } catch {
    return false;
  }
}

/** 读取当前登录账号的显示名（用于自动标注账号） */
export async function readAccountName(page) {
  try {
    await page.goto('https://rewards.bing.com/dashboard', { waitUntil: 'domcontentloaded', timeout: 45000 });
    await page.waitForTimeout(3500);
    return await page.evaluate(() => {
      // 未登录时 Rewards 会渲染示例数据并带「登录」字样，此时不取名字
      const body = document.body?.innerText || '';
      if (/登录以赚取奖励|登录后|Sign in/i.test(body) && !/可用积分|可用積分/.test(body)) return null;
      const el = document.querySelector('p.pii, p[class*="pii"]');
      const t = (el?.textContent || '').replace(/\s+/g, ' ').trim();
      return t || null;
    });
  } catch {
    return null;
  }
}

/**
 * 退出登录：彻底清除**该账号自己**配置目录里的 Microsoft / 必应身份。
 *
 * 为什么必须彻底：Microsoft 的 SSO（ESTSAUTH 等）若残留，下次打开 Rewards 会
 * 自动回落到上一个账号，于是出现「选了账号二、跑的却是账号一」。
 *
 * 流程：可见窗口走一次真实注销 -> 清空全部 Cookie -> 验证确实已登出。
 * 只影响传入账号的配置目录，其他账号不受影响。
 */
export async function signOut(cfg, onProgress = () => {}) {
  const accountId = resolveAccount(cfg?.account?.id);
  ensureDirs(accountId);
  log.info(`正在重置账号 ${accountId} 的登录状态…`);

  // 用可见窗口，确保注销脚本与重定向都能正常完成
  const { context } = await launchBrowser(
    { ...cfg, browser: { ...(cfg.browser || {}), headless: false } },
    { forceHeaded: true },
  );
  const page = await getPage(context);

  const isSignedOut = async () => {
    try {
      return await page.evaluate(() => {
        const body = document.body?.innerText || '';
        // Rewards 未登录时会显示登录入口
        const hasLoginCta = /登录后|登录以赚取奖励|Sign in to earn|使用 Microsoft 帐户登录|立即登录/.test(body);
        const avail = document.querySelector('a[href*="/redeem"] p.text-pageHeader');
        const points = avail ? Number((avail.innerText || '').replace(/[^\d]/g, '')) : null;
        return hasLoginCta || points == null;
      });
    } catch {
      return false;
    }
  };

  // 1) 真实注销（依次尝试多个注销端点，忽略单个失败）
  onProgress('正在注销当前会话…');
  for (const url of [
    'https://login.live.com/logout.srf',
    'https://login.microsoftonline.com/common/oauth2/v2.0/logout',
    'https://rewards.bing.com/',
  ]) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    await page.waitForTimeout(2000);
  }

  // 2) 无条件清空该配置目录的全部 Cookie（最可靠）
  let cleared = 0;
  try {
    const all = await context.cookies();
    cleared = all.length;
    await context.clearCookies();
    // 再补一轮：有些 Cookie 会在清理过程中被重新种下
    await page.waitForTimeout(1200);
    await context.clearCookies();
  } catch (err) {
    log.warn('清空 Cookie 时出错：' + err.message);
  }
  onProgress(`已清除 ${cleared} 项 Cookie`);

  // 3) 验证是否真的登出（最多重试 3 次）
  let signedOut = false;
  for (let i = 0; i < 3 && !signedOut; i++) {
    await page.goto('https://rewards.bing.com/dashboard', { waitUntil: 'domcontentloaded', timeout: 30000 }).catch(() => {});
    await page.waitForTimeout(3000);
    if (await isSignedOut()) {
      signedOut = true;
      break;
    }
    // 仍显示已登录 -> 再清一次并重走注销
    await context.clearCookies().catch(() => {});
    await page.goto('https://login.live.com/logout.srf', { waitUntil: 'domcontentloaded', timeout: 25000 }).catch(() => {});
    await page.waitForTimeout(2000);
  }

  if (signedOut) {
    log.success(`账号 ${accountId} 已登出（清除 ${cleared} 项 Cookie）。请重新点「登录」并用本账号登录。`);
  } else {
    log.warn(`账号 ${accountId} 的注销可能未完全生效：页面仍显示已登录。`);
    log.warn('  请在刚打开的浏览器窗口中手动访问 https://login.live.com/logout.srf 完成注销，再点「登录」。');
  }
  return { ok: signedOut, cleared };
}

/** 读一次 Rewards 仪表盘：积分 / 是否出现登录入口 / 页面上的身份名 */
async function readRewardsDashboard(page, timeout = 45000) {
  await page.goto('https://rewards.bing.com/dashboard', { waitUntil: 'domcontentloaded', timeout }).catch(() => {});
  await page.waitForTimeout(3000);
  return await page.evaluate(() => {
    const body = document.body?.innerText || '';
    const clean = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
    const avail = document.querySelector('a[href*="/redeem"] p.text-pageHeader');
    const points = avail ? Number(clean(avail).replace(/[^\d]/g, '')) : null;
    const signInHint = /登录后|登录以赚取奖励|Sign in to earn|使用 Microsoft 帐户登录|立即登录/.test(body);
    const name = clean(document.querySelector('p.pii, p[class*="pii"]'));
    return { points, signInHint, name, host: location.host };
  }).catch(() => null);
}

/**
 * 静默探测某账号当前是否已登录、页面上是谁。
 * 用**无窗口**上下文，屏幕上不会弹出任何东西；查完立刻关掉。
 */
export async function probeSignedIn(cfg) {
  const accountId = resolveAccount(cfg?.account?.id);
  let launched = false;
  try {
    const { context } = await launchBrowser({ ...cfg, browser: { ...(cfg.browser || {}), headless: true } });
    launched = true;
    const page = await getPage(context);
    const st = await readRewardsDashboard(page, 40000);
    const signedIn = !!(st && !st.signInHint && st.points != null);
    return { signedIn, name: st?.name || null, points: st?.points ?? null };
  } catch (err) {
    return { signedIn: false, error: err.message };
  } finally {
    if (launched) await closeBrowser(accountId).catch(() => {});
  }
}

/**
 * 判断「页面上的身份」与「这个账号应有的邮箱」是不是同一个。
 * 返回 same / different / unknown —— unknown 时不打扰用户（名字可能是昵称，不能硬判）。
 */
function identityVerdict(expectedEmail, name) {
  const e = String(expectedEmail || '').trim().toLowerCase();
  const n = String(name || '').trim().toLowerCase();
  if (!e || !n) return 'unknown';
  if (n.includes(e)) return 'same';
  const local = e.split('@')[0];
  if (local && (n.includes(local) || local.includes(n))) return 'same';
  // 页面上明摆着是另一个邮箱，才算「确定是别的账号」
  if (n.includes('@')) return 'different';
  return 'unknown';
}

/**
 * 引导用户手动登录：打开可见窗口，等待登录完成
 */
export async function guideLogin(cfg, onProgress = () => {}, timeoutMs = 4 * 60 * 1000) {
  const accountId = resolveAccount(cfg?.account?.id);
  const label = cfg?.account?.label || accountId;
  const expected = cfg?.account?.emailHint || '';

  /*
   * 这个账号已经有窗口开着，就绝不再开第二个。
   * 用同一个 browser-profile 开第二次，Chromium 会把新窗口挂到已有实例上，
   * 或者直接报 profile 占用 —— 用户看到的就是「窗口乱跳 / 开一半没了」。
   */
  const existing = contexts.get(accountId);
  if (existing) {
    return {
      ok: false,
      message: `账号 [${label}] 已经有一个${existing.headless ? '后台' : ''}窗口开着。`
        + '要重新登录，请先关掉它（或点「重置登录」）。',
    };
  }

  /*
   * 先**静默**查一次：这个配置目录其实是不是已经登录了？
   *
   * 以前直接开可见窗口再去页面里轮询「是否登录成功」，可这个账号早就登录着，
   * 第一轮（3 秒后）就判定成功 -> 顺手开个 cn.bing.com 后台标签核对积分 -> 1.2 秒后
   * closeBrowser() 把整个窗口关掉。用户看到的就是「点了登录，立马弹出一个别的必应
   * 页面，然后整个 Edge 自己关了」。
   *
   * 现在改成：无窗口探一下。已登录就什么都不开，直接告诉你「本来就已经登录了」；
   * 没登录才开可见窗口。
   */
  onProgress('正在检查该账号当前的登录状态…');
  const probe = await probeSignedIn(cfg).catch(() => null);

  if (probe && probe.signedIn) {
    const verdict = identityVerdict(expected, probe.name);
    const who = probe.name ? `页面显示：${probe.name}` : '页面上没显示账号名';
    const pts = probe.points != null ? `，当前 ${probe.points} 分` : '';
    return {
      ok: true,
      alreadySignedIn: true,
      name: probe.name || null,
      points: probe.points ?? null,
      identity: verdict,
      message: verdict === 'different'
        ? `[${label}] 的浏览器里现在登的是「${probe.name}」，不是 ${expected}${pts}。`
          + '要换成这个账号，请先点「重置登录」再点「登录」。'
        : `[${label}] 本来就已经登录着（${who}${pts}），不需要重复登录。`,
    };
  }

  onProgress('正在打开浏览器窗口，请在弹出的窗口中登录你的 Microsoft 账号…');
  /*
   * 刚才那个无窗口探测会关掉自己的上下文；Chromium 释放 profile 锁偶尔慢半拍，
   * 紧接着开可见窗口可能报「profile 正在使用」。这里重试一次，避免用户莫名其妙点第二次。
   */
  let context;
  try {
    ({ context } = await launchBrowser(cfg, { forceHeaded: true }));
  } catch (err) {
    log.warn('打开登录窗口失败，1 秒后重试：' + String(err.message).split('\n')[0]);
    await new Promise((r) => setTimeout(r, 1000));
    ({ context } = await launchBrowser(cfg, { forceHeaded: true }));
  }
  const page = await getPage(context);

  // login.live.com 在自动化环境下可能返回 HTTP/2 协议错误，故用 Rewards 页作入口
  await page.goto('https://rewards.bing.com/dashboard', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.waitForTimeout(4000);
  onProgress('浏览器已打开。若页面出现已保存的账号，请点选它；否则输入邮箱与密码，并完成验证码/手机验证。');

  const deadline = Date.now() + timeoutMs;
  let lastNotice = 0;
  let autoClicked = false;
  const safeHost = () => { try { return new URL(page.url()).host; } catch { return ''; } };

  try {
    while (Date.now() < deadline) {
      if (page.isClosed()) return { ok: false, message: '浏览器窗口被关闭，登录已取消。' };
      await page.waitForTimeout(3000);

      const host = safeHost();

      /*
       * 这里**故意不自动点选**「已保存的账号」磁贴。
       *
       * 以前会帮用户点第一个磁贴，结果有两个问题：
       *   1. 页面上明明有几个账号，软件替你选了第一个——选的往往不是你想登的那个，
       *      而且登进去之后一切看起来都正常，只是积分全算到别人头上；
       *   2. 那次点击会让页面立刻跳走，用户看到的就是「窗口自己跳来跳去」。
       * 现在只提示，由你自己点选要登录的账号。
       */
      if (!autoClicked && /login\.live\.com|login\.microsoftonline\.com|login\.microsoft\.com/.test(host)) {
        autoClicked = true;
        onProgress('请在弹出的窗口里点选**本账号**（别选错成其它已保存账号），然后输入密码/完成验证。');
      }

      /*
       * 已登录判定：**以 Rewards 页面为准**。
       * 不能只看必应页头 —— 页头可能停在另一个账号上，会误判为登录成功，
       * 之后便用错误的会话去搜索（这正是「选了账号二却按账号一跑」的成因）。
       */
      const rewardsState = await page.evaluate(() => {
        const body = document.body?.innerText || '';
        const clean = (el) => (el ? (el.innerText || '').replace(/\s+/g, ' ').trim() : '');
        const avail = document.querySelector('a[href*="/redeem"] p.text-pageHeader');
        const points = avail ? Number(clean(avail).replace(/[^\d]/g, '')) : null;
        const signInHint = /登录后|登录以赚取奖励|Sign in to earn|使用 Microsoft 帐户登录/.test(body);
        const name = clean(document.querySelector('p.pii, p[class*="pii"]'));
        return { points, signInHint, name, host: location.host };
      }).catch(() => null);

      const onRewards = /rewards\.bing\.com|microsoft\.com/.test(host);
      const loggedIn = !!(rewardsState && onRewards && !rewardsState.signInHint
        && rewardsState.points != null);

      if (loggedIn) {
        onProgress('检测到登录成功，正在保存登录状态…');
        /*
         * 这里原本还会开一个 cn.bing.com 的后台标签去核对页头积分。
         * 但在持久化上下文里 newPage() 会在**用户眼前的这个窗口**里弹出一个新标签，
         * 用户看到的就是「点了登录，又冒出来一个必应页面」。而这层核对能提供的信息
         * 非常有限（只会得到一个「可能不是同一账号」的提示），却要用一次页面弹出来换，
         * 不值得，直接去掉。身份核对交给下面的名字比对。
         */
        const verdict = identityVerdict(expected, rewardsState.name);
        if (verdict === 'different') {
          onProgress(`注意：刚登录的页面显示身份为「${rewardsState.name}」，与这个账号的邮箱 ${expected} 不一致，`
            + '请确认没有登成别的账号。');
        }
        return {
          ok: true,
          name: rewardsState.name || null,
          rewardsPoints: rewardsState.points,
          identity: verdict,
        };
      }

      if (Date.now() - lastNotice > 20000) {
        lastNotice = Date.now();
        const remain = Math.ceil((deadline - Date.now()) / 1000);
        onProgress(`等待登录中…（剩余 ${remain} 秒）`);
      }
    }
  } catch (err) {
    return { ok: false, message: '登录过程中浏览器被关闭或出错：' + err.message };
  }
  return { ok: false, message: '登录等待超时，请重试。' };
}
