/**
 * 本地 Web 控制台：HTTP 服务 + JSON API + SSE 实时日志（多账号）
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { WEB_DIR, accountShotDir } from './paths.js';
import {
  loadSettings, saveApplication, resolveAccountConfig, getAccounts, getAccount,
  addAccount, updateAccount, removeAccount, restoreAccount, saveAccountOverrides,
  DEFAULT_APPLICATION, DEFAULT_ACCOUNT_OVERRIDES,
} from './config.js';
import { loadState, saveState, todayKey, dropStateCache } from './store.js';
import { log, subscribe, recentLogs, clearLogs as clearLoggerLogs } from './logger.js';
import { runOnce, isRunning, cancelRun, currentRunningAccount } from './runner.js';
import { listBrowsers, guideLogin, closeBrowser, isBrowserOpen, signOut, openForAccount } from './browser.js';
import { markLoggingIn, isLoggingIn } from './locks.js';
import {
  requestBatchStop, resetBatchStop, isBatchStopped, isCancelRequested,
} from './cancel.js';
import {
  inspect, analyzeQuota, readEarnStreaks, fetchDailyTasks, fetchQuests, readPointsDetail, openEarn,
  verifyBingSession, dashboardAccountName,
} from './rewards.js';
import { buildSnapshot, earnedTodayFromSnapshot } from './snapshot.js';
import {
  dayStatus, readDay, applyDay,
} from './progress.js';
import { resolveDay } from './day.js';
import { runExclusive, serialState, channelState } from './serial.js';
import { searchCapFor } from './levels.js';
import { autopilotStatus, sweep, holdAll, restartAutopilot } from './autopilot.js';
import { launchBrowser, getPage } from './browser.js';
import { completeSearchBarTask } from './searchbar.js';
import {
  scanBackup, exportBackup, inspectBackup, importBackup, backupDir,
} from './backup.js';
import { scanStorage, clearStorage, clearHistory } from './storage.js';
import { listSkips, addSkip, removeSkip, clearSkips } from './skip.js';

/** 备份文件名安全化：只允许字母数字、点、横线、下划线、中文 */
function sanitizeBackupName(name) {
  const s = String(name || '').trim();
  if (!s) return null;
  // 直接拒绝任何路径成分（而不是净化后接受），语义更明确
  if (/[\\/]/.test(s)) return null;
  if (s.includes('..')) return null;
  if (!/^[\w\u4e00-\u9fa5.\-]+$/.test(s)) return null;
  if (!s.toLowerCase().endsWith('.zip')) return null;
  if (s.length > 120) return null;
  return s;
}

function defaultBackupName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `rewards-backup-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.zip`;
}

function defaultUploadName() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `uploaded-${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}.zip`;
}

const sseClients = new Set();
/** 备份导出任务表（大备份异步执行，避免请求超时） */
const backupTasks = new Map();

/**
 * 正在刷新账户信息的账号（accountId -> 开始时间戳）。
 *
 * 存在的意义：刷新是异步 fire-and-forget，`isRunning()` 只反映任务执行，
 * 覆盖不到刷新。没有这张表时，连点两次「刷新」会并发启动两个浏览器去抢
 * 同一个 browser-profile 目录；刷新的十几秒内点「执行」也会撞车。
 */
const refreshTasks = new Map();
/** 已经真正开始的刷新（区别于还在串行闸门里排队的） */
const refreshStarted = new Set();

/**
 * 把串行闸门的标签翻译成人话：`run:acc-1:auto` → `执行 主账号`。
 * 只在给用户的提示/日志里用，解析失败就原样返回。
 */
function serialName(label) {
  const m = /^(run|refresh|verify):([^:]+)/.exec(String(label || ''));
  if (!m) return String(label || '其他任务');
  const acc = getAccount(m[2]);
  const verb = { run: '执行', refresh: '刷新', verify: '核验' }[m[1]] || '处理';
  return `${verb} ${acc ? acc.label : m[2]}`;
}

function broadcast(event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of sseClients) {
    try { res.write(payload); } catch { sseClients.delete(res); }
  }
}

subscribe((entry) => broadcast('log', entry));

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  });
  res.end(body);
}

async function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 2_000_000) reject(new Error('请求体过大'));
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try { resolve(JSON.parse(data)); } catch { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

/**
 * 读取原始请求体（二进制），用于备份文件上传
 * @param {import('node:http').IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<Buffer>}
 */
function readRawBody(req, maxBytes = 512 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > maxBytes) {
        reject(new Error(`文件过大（超过 ${Math.round(maxBytes / 1048576)} MB）`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function serveStatic(res, file, type) {
  try {
    if (!fs.existsSync(file)) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('404 Not Found');
    }
    const body = fs.readFileSync(file);
    res.writeHead(200, { 'Content-Type': `${type}; charset=utf-8`, 'Cache-Control': 'no-cache' });
    res.end(body);
  } catch (err) {
    res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('读取失败: ' + err.message);
  }
}

/** 单个账号的状态快照 */
export function buildAccountStatus(accountId) {
  const acc = getAccount(accountId);
  if (!acc) return null;
  const st = loadState(acc.id);
  const cfg = resolveAccountConfig(acc.id);
  const today = todayKey();
  const todayHistory = (st.history || []).filter((h) => h.date === today);
  const tp = dayStatus(acc.id);
  /*
   * 等级对应的每日搜索额度（会员 15 / 银牌 30 / 金牌 60 分，每次 3 分）。
   * 页面上直接给出「今天搜索 9/10 次」，用户一眼能看出是不是被漏搜了。
   */
  const level = st.account?.level || tp.stages?.search?.cap?.level || null;
  const searchCap = level ? searchCapFor(level) : null;
  const sc = st.sessionCheck || null;
  const latest = (st.history || [])[0] || null;

  return {
    id: acc.id,
    label: acc.label,
    emailHint: acc.emailHint,
    enabled: acc.enabled !== false,
    createdAt: acc.createdAt,
    account: st.account || {},
    /**
     * 会员等级档位：gold / silver / member。
     * 前端用它给「可用积分」配金色 / 亮银 / 蓝色徽章，不必自己再解析中文文案。
     */
    levelTier: level ? searchCapFor(level).tier : null,
    levelLabel: level || null,
    snapshot: st.snapshot || null,
    last: (st.history || [])[0] || null,
    /** 「使用搜索栏」这类按天推进的任务：本地记录的「今天点过几次」 */
    searchBar: st.searchBar || null,
    /** 最近一次执行是否检测到「必应会话与 Rewards 账号不一致」 */
    sessionMismatch: sc ? sc.status === 'mismatch' : !!latest?.sessionMismatch,
    sessionMismatchReason: sc ? (sc.reason || null) : (latest?.sessionMismatchReason || null),
    /** 最近一次「必应页头 vs Rewards 账号」核验结果（含手动验证、运行前核验） */
    sessionCheck: sc,
    /** 正在检查/登录中：前端据此禁用「登录」按钮，避免连点又开第二个窗口 */
    loggingIn: isLoggingIn(acc.id),
    today: {
      date: today,
      runs: todayHistory.filter((h) => h.trigger !== 'manual').length,
      searches: todayHistory.reduce((a, h) => a + (h.searches || 0), 0),
      /**
       * 今日获得：只认 Microsoft Rewards「积分明细」里该账号自己的「今日积分 N」
       * （最近一次刷新/执行/核验读到的，按本地日期失效）。读不到就是 null，
       * 界面显示「—」；不再用本地 history 的 pointsAfter - pointsBefore 累加，
       * 那不是微软的今日积分口径。
       */
      gain: earnedTodayFromSnapshot(st.snapshot, today),
      /** 等级搜索额度，前端用来显示「搜索 9/10 次」 */
      searchCap: searchCap ? { level: searchCap.level, points: searchCap.points, searches: searchCap.searches } : null,
      /** 今天搜索阶段累计确认到的积分（跨多次运行累加） */
      searchGain: Math.max(0, Number(tp.stages?.search?.gained) || 0),
      /** 今天累计搜索次数（跨多次运行累加） */
      searchesToday: Math.max(0, Number(tp.stages?.search?.performed) || 0),
      /** 「积分明细」里的今日搜索 x/y（最近一次运行/刷新时读到的） */
      searchProgress: st.snapshot?.searchProgress || null,
      /**
       * 三态：done / pending / unknown。
       * 以前这里用布尔 complete + 字符串凭据拼出来，于是「已完成」和
       * 「搜索还差几次」可以同时为真。现在只有一个来源：progress.dayStatus()。
       */
      state: tp.state,
      /** 搜索额度是否被「积分明细」这类权威读数确认拿满 */
      searchVerified: cfg.search?.enabled === false ? true : tp.searchSettled,
      /** 状态说不清（可能已完成、也可能没做），后台还会做一次轻量复核 */
      verifyNeeded: tp.verify,
      /** 今天是否「该做的都做了」（不含只能人工的项目），后台自动补跑与通知都用它 */
      complete: tp.done,
      markedComplete: tp.done,
      completeSource: tp.source,
      issues: tp.issues || [],
      unverified: tp.unverified || [],
      attempts: tp.attempts || 0,
      completeAt: tp.completeAt || null,
    },
    totals: { runs: st.totalRuns || 0, earned: st.totalPointsEarned || 0 },
    config: cfg,
    overrides: acc.overrides,
  };
}

/**
 * 托盘 / 开机自启的当前状态。
 *
 * 为什么要暴露给前端：托盘是 PowerShell 进程，图标在 Win11 默认被收进任务栏的
 * 「^」溢出区，用户看不到图标就以为「没启动」。把「进程在不在」「自启注册没注册」
 * 直接摆在设置页，比让用户猜靠谱。
 *
 * 探活要跑一次 PowerShell（约 1 秒），而 /api/status 每 5 秒被轮询一次，
 * 所以加 15 秒缓存，否则会把 CPU 拖起来。
 */
let trayStatusCache = { at: 0, data: null };

async function buildTrayStatus() {
  const { checkTrayHealth, autostartInfo } = await import('./tray.js');
  const health = await checkTrayHealth().catch(() => ({ wanted: true, alive: false, pid: null }));
  // 不只看 .lnk 在不在：旧版写坏的快捷方式会让「已注册」变成一句空话
  const auto = autostartInfo();
  return {
    wanted: health.wanted !== false,
    alive: !!health.alive,
    pid: health.pid || null,
    iconError: health.iconError || null,
    autostartReg: auto.registered,
    autostartMethod: auto.method || null,
    autostartReason: auto.reason || null,
  };
}

async function trayStatus() {
  if (trayStatusCache.data && Date.now() - trayStatusCache.at < 15000) return trayStatusCache.data;
  const data = await buildTrayStatus();
  trayStatusCache = { at: Date.now(), data };
  return data;
}

/* ---------------- 批量执行：收尾时交棒给「后台自动完成」 ---------------- */

/**
 * 批量执行结束后，把没跑满的账号交给后台自动完成（autopilot）去补。
 *
 * 这里**不再就地重跑**。原因（踩过的坑）：
 *   1. 以前用「#streaks 里那张必应任务卡」判未完成，而积分明细已经 60/60 的账号
 *      卡片仍显示 0/1，于是每轮都有人被判未跑满，补跑永远停不下来；
 *   2. 补跑固定等 5 分钟，这段时间正好撞上 autopilot 的巡检，两边抢同一个账号，
 *      撞上 runner 的全局互斥后被静默丢弃，最后还打印一句「仍有 N 个账号没跑满」——
 *      整轮空转却生成了失败报告。
 *
 * 现在判定统一走 dayStatus（与界面、通知、autopilot 同一口径），补跑的时机和次数
 * 也统一由 autopilot 按 retryMinutes / maxAttemptsPerDay 控制，一个账号一天只补
 * 有限的几次，不会重复搜。
 */
function handOffUnfinished(list) {
  if (isBatchStopped()) return;
  const pending = [];
  for (const a of list) {
    const day = dayStatus(a.id);
    if (day.done) continue;
    // unknown = 可能做完了但没读到凭据；pending = 确实还差东西
    const why = day.pending
      ? ((day.issues || []).slice(0, 2).join('、') || '仍有未完成项')
      : ((day.unverified || []).slice(0, 2).join('、') || '状态待核验');
    pending.push({ a, why });
  }
  if (!pending.length) {
    log.success('✓ 本轮所有账号今日均已完成，无需补跑。');
    return;
  }

  const ap = loadSettings().application.autopilot || {};
  const detail = pending.map((x) => `${x.a.label}（${x.why}）`).join('、');
  if (ap.enabled === false) {
    log.warn(`本轮有 ${pending.length} 个账号没跑完，但「后台自动完成」已关闭：${detail}。`
      + '需要的话请手动点「本账号执行」。');
    return;
  }
  const retry = Number(ap.retryMinutes || 40);
  const cap = Number(ap.maxAttemptsPerDay || 3);
  log.info(`↻ 本轮有 ${pending.length} 个账号没跑完，交给后台自动完成（约 ${retry} 分钟内重试，`
    + `每账号每天最多 ${cap} 次）：${detail}`);
}

/**
 * 用户点「补跑未完成」/「立即补齐」：只挑今天尚未确认完成的账号，立刻串行补做。
 *
 * 手动补跑不受重试间隔、每日自动尝试次数上限或「停止」留下的暂停限制；
 * 也不计入后台尝试次数。仍由 sweep 的全局 checking/sweeping 防并发。
 */
function startManualRefill(only = null) {
  if (isRunning()) return { ok: false, error: '已有任务正在执行，等它跑完再补跑' };
  const st = autopilotStatus({ manual: true, only });
  if (st.sweeping) return { ok: false, error: '已有补跑任务正在执行，等它跑完' };
  // 用户主动要求继续：清掉「停止」留下的全局暂停
  holdAll(0);
  if (!st.needCount) {
    const message = st.allComplete
      ? '所有启用的账号今天都已完成，不需要补跑'
      : '没有可自动补跑的账号（其余需要登录或手动处理）';
    log.info('手动补跑：' + message);
    return { ok: true, message, data: st };
  }
  log.info(`手动补跑：开始补做 ${st.needCount} 个尚未完成的账号`);
  // 不阻塞请求：一个账号要跑几分钟，HTTP 会先超时
  sweep({ manual: true, only }).catch((e) => log.error('手动补跑失败：' + e.message));
  return {
    ok: true,
    message: `已开始补做 ${st.needCount} 个尚未完成的账号（后台无窗口运行）`,
    data: st,
  };
}

/** 全局 + 全部账号快照（导出只为让离线脚本能直接核对状态结构，业务请走 HTTP） */
export function buildStatus() {
  const settings = loadSettings();
  const accounts = settings.accounts.map((a) => buildAccountStatus(a.id)).filter(Boolean);
  return {
    now: new Date().toISOString(),
    accounts,
    running: isRunning(),
    runningAccount: currentRunningAccount(),
    /** 后台自动完成：开关、进度、每个账号今天做完没有 */
    autopilot: autopilotStatus(),
    /** 正在刷新账户信息的账号 id（前端据此禁用重复点击） */
    refreshing: [...refreshStarted],
    /** 已点刷新、但还排在串行闸门里等前一个任务做完的账号 id */
    refreshQueued: [...refreshTasks.keys()].filter((id) => !refreshStarted.has(id)),
    /** 串行闸门当前在做什么（前端可据此显示「排队中」） */
    serial: serialState(),
    /**
     * 「永不执行」的任务清单（全局，对所有账号生效）。
     * 放在状态里而不是单独接口，是为了让任务清单渲染一次就能标出哪些行已被跳过。
     */
    taskSkips: listSkips(),
    browserOpen: isBrowserOpen(),
    browsers: listBrowsers(),
    application: settings.application,
    defaults: { application: DEFAULT_APPLICATION, overrides: DEFAULT_ACCOUNT_OVERRIDES },
  };
}

export function createServer() {
  const settings = loadSettings();
  const host = settings.application.server?.host || '127.0.0.1';
  const port = Number(settings.application.server?.port || 8787);

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const p = url.pathname;

    const remote = req.socket.remoteAddress || '';
    if (!/^(127\.|::1|::ffff:127\.|localhost)/.test(remote)) {
      return json(res, 403, { ok: false, error: '仅允许本机访问' });
    }

    try {
      /* ---------------- 静态资源 ---------------- */
      if (req.method === 'GET' && (p === '/' || p === '/index.html')) {
        return serveStatic(res, path.join(WEB_DIR, 'index.html'), 'text/html');
      }
      if (req.method === 'GET' && p === '/app.css') {
        return serveStatic(res, path.join(WEB_DIR, 'app.css'), 'text/css');
      }
      if (req.method === 'GET' && p === '/app.js') {
        return serveStatic(res, path.join(WEB_DIR, 'app.js'), 'application/javascript');
      }
      if (req.method === 'GET' && p === '/favicon.ico') {
        const ico = path.join(WEB_DIR, 'favicon.ico');
        if (fs.existsSync(ico)) {
          const buf = fs.readFileSync(ico);
          res.writeHead(200, { 'Content-Type': 'image/x-icon', 'Content-Length': buf.length, 'Cache-Control': 'max-age=86400' });
          return res.end(buf);
        }
        res.writeHead(204);
        return res.end();
      }

      /* ---------------- SSE ---------------- */
      if (req.method === 'GET' && p === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        res.write('retry: 3000\n\n');
        res.write(`event: hello\ndata: ${JSON.stringify({ ok: true })}\n\n`);
        for (const e of recentLogs()) res.write(`event: log\ndata: ${JSON.stringify(e)}\n\n`);
        sseClients.add(res);
        const ping = setInterval(() => {
          try { res.write(': ping\n\n'); } catch { /* 忽略 */ }
        }, 20000);
        req.on('close', () => {
          clearInterval(ping);
          sseClients.delete(res);
        });
        return;
      }

      /* ---------------- 状态与配置 ---------------- */
      if (p === '/api/status' && req.method === 'GET') {
        const data = buildStatus();
        data.tray = await trayStatus();
        return json(res, 200, { ok: true, data });
      }

      if (p === '/api/logs' && req.method === 'GET') {
        return json(res, 200, { ok: true, data: recentLogs() });
      }

      if (p === '/api/history' && req.method === 'GET') {
        const id = url.searchParams.get('account');
        const acc = getAccount(id);
        if (!acc) return json(res, 200, { ok: true, data: [] });
        return json(res, 200, { ok: true, data: (loadState(acc.id).history || []).slice(0, 100) });
      }

      if (p === '/api/history/clear' && req.method === 'POST') {
        const r = clearHistory();
        return json(res, 200, { ok: true, data: r });
      }

      if (p === '/api/logs/clear' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const r = clearLoggerLogs({ includeToday: body.includeToday !== false });
        return json(res, 200, { ok: true, data: r });
      }

      /* ---------------- 本地缓存（可清理） ---------------- */
      if (p === '/api/storage' && req.method === 'GET') {
        return json(res, 200, { ok: true, data: scanStorage() });
      }

      if (p === '/api/storage/clear' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const targets = Array.isArray(body.targets) ? body.targets.filter((t) => ['logs', 'screenshots', 'history'].includes(t)) : [];
        if (!targets.length) return json(res, 400, { ok: false, error: '请选择要清理的内容' });
        if (isRunning()) {
          return json(res, 200, { ok: false, error: '正在执行任务，等这一轮跑完再清理（否则日志会一边删一边写）' });
        }
        const done = clearStorage(targets, { includeToday: !!body.includeToday });
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true, data: { ...done, after: scanStorage() } });
      }

      /* ---------------- 「永不执行」的任务（全局清单） ---------------- */

      /*
       * 为什么单独一组接口、而不并进 /api/settings：
       * 设置页的保存是「整表单提交」，而这个是任务清单里逐条点出来的动作 ——
       * 点一下就该立刻生效并落盘（下一轮执行就不会再碰这张卡），
       * 不需要（也不该）逼用户再回设置页点一次「保存设置」。
       */
      if (p === '/api/tasks/skip' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const r = addSkip({ title: body.title, points: body.points });
        if (!r.ok) return json(res, 400, { ok: false, error: '缺少任务名称' });
        log.info(r.added
          ? `已加入「永不执行」清单：${r.item.title}（所有账号都不再做这一项）`
          : `「${body.title}」已在「永不执行」清单里，无需重复添加`);
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true, data: { added: r.added, item: r.item, list: r.list } });
      }

      if (p === '/api/tasks/unskip' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const r = removeSkip(body.key || body.title);
        log.info(r.removed ? `已从「永不执行」清单移除：${body.key || body.title}` : '清单里没有这一项');
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true, data: { removed: r.removed, list: r.list } });
      }

      if (p === '/api/tasks/skip-clear' && req.method === 'POST') {
        const r = clearSkips();
        log.info('已清空「永不执行」清单');
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true, data: { list: r.list } });
      }

      // 全局默认设置
      if (p === '/api/settings' && req.method === 'POST') {
        const patch = await readBody(req);
        const saved = saveApplication(patch);
        restartAutopilot();
        log.info('全局设置已更新。');
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true, data: saved });
      }

      // 兼容旧接口
      if (p === '/api/config' && req.method === 'POST') {
        const patch = await readBody(req);
        const saved = saveApplication(patch);
        restartAutopilot();
        log.info('配置已更新。');
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true, data: saved });
      }

      /* ---------------- 账号管理 ---------------- */
      if (p === '/api/accounts' && req.method === 'GET') {
        return json(res, 200, { ok: true, data: getAccounts() });
      }

      if (p === '/api/accounts' && req.method === 'POST') {
        const body = await readBody(req);
        const acc = addAccount({ label: body.label || '新账号', emailHint: body.emailHint || '' });
        log.success(`已添加账号 [${acc.label}]（${acc.id}）。请点击「登录」完成该账号的授权。`);
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true, data: acc });
      }

      if (p === '/api/accounts/update' && req.method === 'POST') {
        const body = await readBody(req);
        if (!body.id) return json(res, 400, { ok: false, error: '缺少账号 id' });
        const acc = updateAccount(body.id, body.patch || {}, { replaceOverrides: !!body.replaceOverrides });
        if (!acc) return json(res, 404, { ok: false, error: '账号不存在' });
        log.info(`账号 [${acc.label}] 设置已更新。`);
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true, data: acc });
      }

      if (p === '/api/accounts/remove' && req.method === 'POST') {
        const body = await readBody(req);
        const accounts = getAccounts();
        if (accounts.length <= 1) {
          return json(res, 400, { ok: false, error: '至少需要保留一个账号。' });
        }
        if (!getAccount(body.id)) return json(res, 404, { ok: false, error: '账号不存在' });
        removeAccount(body.id, { deleteData: !!body.deleteData });
        dropStateCache(body.id);
        log.warn(`已删除账号 ${body.id}${body.deleteData ? '（含其登录数据）' : ''}。`);
        broadcast('status', buildStatus());
        return json(res, 200, { ok: true });
      }

      if (p === '/api/accounts/restore' && req.method === 'POST') {
        const body = await readBody(req);
        try {
          const acc = restoreAccount(body.account);
          log.info(`已恢复账号 [${acc.label}]（${acc.id}）。`);
          broadcast('status', buildStatus());
          return json(res, 200, { ok: true, data: acc });
        } catch (err) {
          return json(res, 400, { ok: false, error: err.message });
        }
      }

      /* ---------------- 失败截图查看 ---------------- */
      if (p === '/api/screenshot' && req.method === 'GET') {
        const accId = String(url.searchParams.get('account') || '');
        const rawFile = String(url.searchParams.get('file') || '');
        if (!accId || !/^[a-zA-Z0-9_-]+$/.test(accId)) {
          return json(res, 400, { ok: false, error: '账号参数不合法' });
        }
        const baseDir = path.resolve(accountShotDir(accId));
        const baseName = path.basename(rawFile);
        if (!baseName || baseName !== path.basename(path.basename(rawFile)) || !baseName.toLowerCase().endsWith('.png')) {
          return json(res, 400, { ok: false, error: '截图文件名不合法' });
        }
        const file = path.resolve(baseDir, baseName);
        if (path.dirname(file) !== baseDir) {
          return json(res, 400, { ok: false, error: '截图路径不合法' });
        }
        if (!fs.existsSync(file)) {
          return json(res, 404, { ok: false, error: '截图文件不存在（可能已被清理）' });
        }
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Content-Length': fs.statSync(file).size,
          'Cache-Control': 'no-store',
        });
        return res.end(fs.readFileSync(file));
      }

      /* ---------------- 执行控制 ---------------- */
      if (p === '/api/run' && req.method === 'POST') {
        if (isRunning()) return json(res, 200, { ok: false, error: '已有任务正在执行' });
        const body = await readBody(req).catch(() => ({}));
        const acc = getAccount(body.account || url.searchParams.get('account'));
        if (!acc) return json(res, 400, { ok: false, error: '账号不存在' });
        if (refreshTasks.has(acc.id)) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在刷新账户信息，请稍候再执行` });
        }
        if (isLoggingIn(acc.id)) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在登录窗口中，完成登录后再执行` });
        }
        runOnce({ trigger: 'manual', accountId: acc.id }).catch((e) => log.error('手动执行失败:', e.message));
        return json(res, 200, { ok: true, message: `已开始执行账号 [${acc.label}]` });
      }

      if (p === '/api/run-all' && req.method === 'POST') {
        if (isRunning()) return json(res, 200, { ok: false, error: '已有任务正在执行' });
        if (refreshTasks.size) return json(res, 200, { ok: false, error: '正在刷新账户信息，请稍候再执行' });
        const enabled = getAccounts().filter((a) => a.enabled !== false && !isLoggingIn(a.id));
        // 全部账号执行 = 今天还没完成的账号；已确认完成的当天不再重跑
        const list = enabled.filter((a) => !dayStatus(a.id).done);
        const skippedDone = enabled.length - list.length;
        if (!list.length) {
          if (skippedDone > 0) {
            return json(res, 200, {
              ok: true,
              message: `启用的 ${enabled.length} 个账号今天都已完成，没有需要执行的账号`,
            });
          }
          return json(res, 200, { ok: false, error: '账号都在登录窗口中，请先完成登录' });
        }
        resetBatchStop();
        (async () => {
          for (const a of list) {
            if (isBatchStopped()) {
              log.warn('已按请求停止批量执行，剩余账号不再执行。');
              return;
            }
            // 排队期间可能已被后台补跑完成，逐个再确认一次
            if (dayStatus(a.id).done) {
              log.info(`⏭ 跳过 [${a.label}]：今天已完成`);
              continue;
            }
            log.info(`▶ 依次执行账号 [${a.label}]（${a.id}）`);
            await runOnce({ trigger: 'manual', accountId: a.id })
              .catch((e) => log.error(`账号 [${a.label}] 执行异常：${e.message}`));
          }
          handOffUnfinished(list);
        })().catch((e) => log.error('批量执行失败:', e.message));
        return json(res, 200, {
          ok: true,
          message: `已开始依次执行 ${list.length} 个未完成账号`
            + (skippedDone ? `（跳过 ${skippedDone} 个今日已完成的账号）` : ''),
        });
      }

      if (p === '/api/cancel' && req.method === 'POST') {
        const wasRunning = isRunning();
        const acc = currentRunningAccount();
        const ok = cancelRun();
        // 关键：同时叫停整批。否则当前账号一停，循环里的下一个账号就接着开跑了
        requestBatchStop();
        if (wasRunning && acc) {
          /*
           * 有些步骤天生没法中途打断（Playwright 的 click / waitForFunction 一进去
           * 就是几秒到几十秒，没有钩子）。3 秒后还没退出就直接关掉这个账号的浏览器，
           * 挂起的等待会立刻抛错，体感才是「点了就停」。
           */
          setTimeout(() => {
            if (!isRunning()) return;
            log.warn('取消后仍有步骤未退出，直接关闭该账号的浏览器以强制中断。');
            closeBrowser(acc).catch(() => {});
          }, 3000);
        }
        return json(res, 200, {
          ok: ok || wasRunning,
          message: wasRunning
            ? '已请求停止本轮任务及排队批次，后续正常巡检仍会继续'
            : '已请求停止本次排队批次（当前没有正在执行的任务），后续正常巡检仍会继续',
        });
      }

      /* ---------------- 用指定账号的登录态打开某个页面 ---------------- */
      if (p === '/api/open' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const acc = getAccount(body.account || url.searchParams.get('account'));
        if (!acc) return json(res, 400, { ok: false, error: '账号不存在' });
        const target = String(body.url || '').trim() || 'https://rewards.bing.com/dashboard';
        if (!/^https?:\/\//i.test(target)) {
          return json(res, 400, { ok: false, error: '只支持 http / https 链接' });
        }
        if (isRunning() && currentRunningAccount() === acc.id) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在执行任务，等它跑完再打开` });
        }
        try {
          const r = await openForAccount(acc.id, target);
          return json(res, 200, {
            ok: true,
            message: `已用账号 [${acc.label}] 自己的登录态打开窗口，用完关掉它即可`,
            data: r,
          });
        } catch (err) {
          return json(res, 500, { ok: false, error: err.message });
        }
      }

      /* ---------------- 「使用搜索栏」任务：打开窗口代点卡片并代打键盘 ---------------- */
      if (p === '/api/searchbar' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const acc = getAccount(body.account || url.searchParams.get('account'));
        if (!acc) return json(res, 400, { ok: false, error: '账号不存在' });
        if (isRunning() && currentRunningAccount() === acc.id) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在执行任务，等它跑完再做这一项` });
        }
        try {
          const r = await completeSearchBarTask(acc.id);
          if (r.ok) log.success(`[${acc.label}] ${r.message}`);
          else log.warn(`[${acc.label}] 搜索栏任务未完成：${r.message}`);
          return json(res, 200, { ok: r.ok, message: r.message, data: r });
        } catch (err) {
          log.warn(`[${acc.label}] 搜索栏任务出错：` + err.message);
          return json(res, 500, { ok: false, error: err.message });
        }
      }

      /* ---------------- 关闭某账号的窗口（手动打开过、忘了关时用） ---------------- */
      if (p === '/api/close' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const acc = getAccount(body.account || url.searchParams.get('account'));
        if (!acc) return json(res, 400, { ok: false, error: '账号不存在' });
        if (isRunning() && currentRunningAccount() === acc.id) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在执行任务，要中断请点「停止」` });
        }
        await closeBrowser(acc.id).catch(() => {});
        markLoggingIn(acc.id, false);
        return json(res, 200, { ok: true, message: `已关闭账号 [${acc.label}] 的浏览器窗口` });
      }

      /* ---------------- 补跑未完成（按本地记录挑出今天没做完的账号） ---------------- */
      if (p === '/api/check-now' && req.method === 'POST') {
        return json(res, 200, startManualRefill());
      }

      /* ---------------- 后台自动完成 ---------------- */
      if (p === '/api/autopilot' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));

        if (body.enabled !== undefined) {
          saveApplication({ autopilot: { enabled: !!body.enabled } });
          if (body.enabled) {
            holdAll(0);
          }
          restartAutopilot();
          log.info(`后台自动完成已${body.enabled ? '开启' : '关闭'}。`);
          broadcast('status', buildStatus());
          return json(res, 200, { ok: true, enabled: !!body.enabled });
        }

        if (body.action === 'sweep') {
          return json(res, 200, startManualRefill(body.account || null));
        }

        return json(res, 400, { ok: false, error: '未知操作' });
      }

      /* ---------------- 登录 ---------------- */
      if (p === '/api/login' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const acc = getAccount(body.account || url.searchParams.get('account'));
        if (!acc) return json(res, 400, { ok: false, error: '账号不存在' });
        /*
         * 只挡「这个账号自己」正在跑的情况：各账号用的是各自的 browser-profile，
         * 批量执行到第 3 个号时，完全可以给第 1 个号单独登录，互不干扰。
         */
        if (isRunning() && currentRunningAccount() === acc.id) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在执行任务，等这一轮跑完再登录` });
        }
        if (refreshTasks.has(acc.id)) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在刷新账户信息，请稍候` });
        }
        /*
         * 重复点击防护：每点一次都会再开一个同一个 profile 的浏览器，
         * 前一个窗口被抢走 / 报 profile 占用，看起来就是「窗口自己跳来跳去」。
         */
        if (isLoggingIn(acc.id)) {
          return json(res, 200, {
            ok: false,
            error: `[${acc.label}] 正在检查登录状态 / 等待你完成登录，请稍候（不要重复点，重复开窗口会互相抢）`,
          });
        }

        const cfg = resolveAccountConfig(acc.id);
        markLoggingIn(acc.id, true);
        log.info(`检查账号 [${acc.label}] 的登录状态…`);
        guideLogin(cfg, (msg) => {
          log.info(msg);
          broadcast('notice', { message: msg });
        }).then((r) => {
          if (r.ok && r.alreadySignedIn) {
            /*
             * 本来就已经登录着：什么都不开、也不关，只把结论说清楚。
             * 以前这种情况会开一个窗口 -> 立刻判定「登录成功」-> 1.2 秒后关掉，
             * 用户看到的就是「点了登录，窗口闪一下就没了」。
             */
            markLoggingIn(acc.id, false);
            if (r.identity === 'different') {
              log.warn(r.message);
              broadcast('notice', { message: r.message, level: 'error' });
            } else {
              const cur = loadState(acc.id);
              saveState(acc.id, {
                account: { ...cur.account, signedIn: true, name: r.name || cur.account?.name || null, updatedAt: new Date().toISOString() },
              });
              log.success(r.message);
              broadcast('notice', { message: r.message, level: 'success' });
            }
            broadcast('status', buildStatus());
            return;
          }
          if (r.ok) {
            if (r.name) saveAccountOverrides(acc.id, { emailHint: r.name });
            log.success(`账号 [${acc.label}] 登录成功，登录状态已保存。`);
            broadcast('notice', { message: `[${acc.label}] 登录成功`, level: 'success' });
            const cur = loadState(acc.id);
            saveState(acc.id, { account: { ...cur.account, signedIn: true, name: r.name || null, updatedAt: new Date().toISOString() } });
            saveState(acc.id, {
              sessionCheck: {
                status: 'unknown', mismatch: false, reason: '刚刚重新登录，尚未验证必应会话',
                at: new Date().toISOString(),
              },
            });
            // 只关这个账号的窗口；留 2 秒让用户看清「登录成功」，然后释放 profile 供任务使用
            markLoggingIn(acc.id, false);
            log.info('登录窗口将在 2 秒后自动关闭（需要手工做任务时，用任务行右侧的「打开」按钮）。');
            setTimeout(() => { closeBrowser(acc.id).catch(() => {}); }, 2000);
            broadcast('status', buildStatus());
          } else {
            log.error(`账号 [${acc.label}] 登录未完成：` + (r.message || ''));
            broadcast('notice', { message: r.message || '登录未完成', level: 'error' });
            markLoggingIn(acc.id, false);
          }
        }).catch((e) => {
          markLoggingIn(acc.id, false);
          log.error('登录过程出错：' + e.message);
          broadcast('notice', { message: '登录过程出错：' + e.message, level: 'error' });
        });
        return json(res, 200, { ok: true, message: `正在检查 [${acc.label}] 的登录状态…` });
      }

      /* ---------------- 重置登录（清除该账号身份 Cookie） ---------------- */
      if (p === '/api/signout' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const acc = getAccount(body.account || url.searchParams.get('account'));
        if (!acc) return json(res, 400, { ok: false, error: '账号不存在' });
        if (isLoggingIn(acc.id)) {
          return json(res, 200, { ok: false, error: `[${acc.label}] 的登录窗口还开着，请先关掉它再重置登录` });
        }
        (async () => {
          try {
            const cfg = resolveAccountConfig(acc.id);
            const r = await signOut(cfg, (msg) => {
              log.info(`[${acc.label}] ${msg}`);
              broadcast('notice', { message: `[${acc.label}] ${msg}` });
            });
            await closeBrowser(acc.id);
            const cur = loadState(acc.id);
            saveState(acc.id, {
              account: { ...cur.account, signedIn: false, updatedAt: new Date().toISOString() },
              sessionCheck: {
                status: 'unknown', mismatch: false, reason: '已重置登录，重新登录后请点「验证」',
                at: new Date().toISOString(),
              },
            });
            if (r.ok) {
              log.info(`账号 [${acc.label}] 已重置登录，请重新点「登录」并确认用的是本账号。`);
              broadcast('notice', { message: `[${acc.label}] 已重置登录，请重新登录`, level: 'success' });
            } else {
              broadcast('notice', { message: `[${acc.label}] 注销可能未完全生效，请在浏览器窗口中手动注销`, level: 'error' });
            }
            broadcast('status', buildStatus());
          } catch (e) {
            log.error(`[${acc.label}] 重置登录失败：` + e.message);
          }
        })();
        return json(res, 200, { ok: true, message: `正在重置 [${acc.label}] 的登录状态` });
      }

      /* ---------------- 验证必应搜索会话是否属于本账号 ---------------- */
      if (p === '/api/verify-session' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const acc = getAccount(body.account || url.searchParams.get('account'));
        if (!acc) return json(res, 400, { ok: false, error: '账号不存在' });
        if (isRunning() && currentRunningAccount() === acc.id) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在执行任务，等它跑完再验证` });
        }
        if (isLoggingIn(acc.id)) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在登录/手动打开窗口中，先关掉窗口再验证` });
        }
        if (refreshTasks.has(acc.id)) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在刷新中，请稍候` });
        }
        try {
          log.info(`账号 [${acc.label}] 开始验证必应搜索会话…`);
          const result = await runExclusive(async () => {
            const cfg = resolveAccountConfig(acc.id);
            const { context } = await launchBrowser(cfg);
            const page = await getPage(context);
            try {
              const info = await inspect(page);
              if (!info.signedIn) {
                return {
                  status: 'signed-out', mismatch: false, confidence: 'none', reason: 'Rewards 未登录',
                  dashName: null, dashPoints: info.rawPoints ?? null, bingName: null, bingPoints: null,
                  at: new Date().toISOString(),
                };
              }
              const dashName = await dashboardAccountName(page).catch(() => null);
              return await verifyBingSession(page, { rewardsName: dashName, rewardsPoints: info.rawPoints });
            } finally {
              await closeBrowser(acc.id).catch(() => {});
            }
          }, `verify:${acc.id}`, acc.id);
          const cur = loadState(acc.id);
          const patch = { sessionCheck: result };
          if (result.status === 'signed-out') {
            patch.account = { ...cur.account, signedIn: false, updatedAt: new Date().toISOString() };
          }
          saveState(acc.id, patch);
          if (result.status === 'ok') {
            log.success(`[${acc.label}] 验证通过：必应页头「${result.bingName || '—'}」与 Rewards 账号「${result.dashName || '—'}」一致${result.confidence === 'points' ? '（按积分核对）' : ''}`);
          } else if (result.status === 'mismatch') {
            log.warn(`[${acc.label}] 验证未通过：${result.reason}。请点「重置登录」→「登录」，用本账号重新登录。`);
          } else {
            log.info(`[${acc.label}] 会话无法确认：${result.reason}`);
          }
          broadcast('status', buildStatus());
          return json(res, 200, { ok: true, data: result });
        } catch (e) {
          log.error(`[${acc.label}] 验证会话出错：` + e.message);
          return json(res, 200, { ok: false, error: '验证失败：' + e.message });
        }
      }

      /* ---------------- 刷新账户信息 ---------------- */
      if (p === '/api/refresh' && req.method === 'POST') {
        const body = await readBody(req).catch(() => ({}));
        const acc = getAccount(body.account || url.searchParams.get('account'));
        if (!acc) return json(res, 400, { ok: false, error: '账号不存在' });
        /*
         * 只有「正在跑的就是这个账号」才拒绝。
         * 以前是 isRunning() 一刀切：批量跑到第 2 个账号时，想刷新第 1 个账号的信息
         * 都会被挡回来，用户只能干等整批跑完。不同账号用的是各自的 profile 目录，
         * 互不冲突，完全可以同时开。
         */
        if (isRunning() && currentRunningAccount() === acc.id) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在执行任务，等它跑完再刷新` });
        }
        if (isLoggingIn(acc.id)) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在登录窗口中，完成登录后再刷新` });
        }
        if (refreshTasks.has(acc.id)) {
          return json(res, 200, { ok: false, error: `账号 [${acc.label}] 正在刷新中，请稍候` });
        }
        refreshTasks.set(acc.id, Date.now());
        /*
         * 排队要说清楚。
         *
         * 串行闸门让刷新可能排在某个账号的整轮执行之后（一轮 5~9 分钟），
         * 而界面上的「刷新中…」从点下去那一刻就开始转 —— 用户看到的是
         * 「点了没反应」，会以为按钮坏了。所以这里把「排在谁后面」直接回给前端，
         * 日志里也留一行。
         */
        const gate = channelState(acc.id);
        const busyWith = gate.active ? serialName(gate.active) : null;
        // 只有本账号这条通道被占时才真的排队；别的账号在跑不影响本次刷新
        const queuedMsg = busyWith
          ? `已排队：等本账号的 [${busyWith}] 做完就自动刷新，可以先去干别的`
          : null;
        if (queuedMsg) {
          log.info(`${acc.label} 的刷新请求已排队：等本账号的 [${busyWith}] 做完再开始。`);
        }
        log.info(`正在刷新账号 [${acc.label}] 的信息…`);
        const queuedAt = Date.now();
        /*
         * 刷新同样会开一个真实浏览器，所以也要走串行闸门：以前在执行任务期间点
         * 「刷新」，会同时出现两个 Edge 抢同一个 browser-profile 目录
         * （报 user data directory is already in use，或者把正在跑的页面拽走）。
         * 现在改成排队 —— 先来的先做，后来的等它做完，既不并发也不丢请求。
         *
         * 通道按账号分（第三个参数是 acc.id）：只有**同一个账号**才需要排队。
         * 以前是全局单通道，于是「批量跑到第 3 个账号时刷新第 1 个账号」要等
         * 整批跑完 —— 这就是上面 `ahead` 会显示「等 [执行 xxx] 做完」的来源。
         * 现在 acc-1 在跑任务时刷新 acc-4 可以立刻开始（各用各的 profile）。
         */
        runExclusive(async () => {
          const waited = Math.round((Date.now() - queuedAt) / 1000);
          if (waited >= 5) log.info(`[${acc.label}] 排到队了，开始刷新（等了 ${waited} 秒）。`);
          refreshStarted.add(acc.id);
          refreshTasks.set(acc.id, Date.now());
          /*
           * 排队意味着「点下去」和「真的开始」可以隔好几分钟，这中间情况会变：
           * 用户可能自己点了「用本账号打开页面」在那个账号里操作。此时刷新再去开
           * 同一个 browser-profile，要么抢目录报错，要么把用户正在看的页面导航走，
           * 收尾还会顺手把那个窗口关掉。所以轮到队首时再核一次占用状态。
           */
          if (isLoggingIn(acc.id)) {
            log.warn(`[${acc.label}] 轮到刷新时该账号正开着登录/手动窗口，本次刷新跳过（关掉窗口后再点一次即可）。`);
            refreshTasks.delete(acc.id);
            refreshStarted.delete(acc.id);
            broadcast('status', buildStatus());
            return;
          }
          try {
            const cfg = resolveAccountConfig(acc.id);
            /*
             * 刷新要读两个页面、五块内容，全程几十秒。以前这段时间日志一个字都不打，
             * 界面上的「刷新中…」就这么空转，用户无法判断是在干活还是卡死了。
             * 现在每读完一块打一行，并带上累计秒数 —— 慢在哪一步一眼能看出来。
             */
            const t0 = Date.now();
            const el = () => `${((Date.now() - t0) / 1000).toFixed(1)}s`;
            log.info(`[${acc.label}] ① 开浏览器…`);
            const { context } = await launchBrowser(cfg);
            const page = await getPage(context);
            const info = await inspect(page);
            log.info(`[${acc.label}] ② 仪表盘已读（任务 ${(info.tasks || []).length} 项，积分 ${info.rawPoints ?? '未知'}）· ${el()}`);
            if (info.loginWall) {
              log.warn(`[${acc.label}] 该账号未登录（Rewards 页面被重定向到登录页），请先点「登录」；本次没有读到任务。`);
            }
            /*
             * /earn 页上有三块仪表盘没有的东西，刷新时必须一起读：
             *   readEarnStreaks → 7 天连签 + 印章
             *   fetchDailyTasks → 「日常任务」清单（使用搜索栏、每日箴言、拼图…）
             *   fetchQuests     → 多天拼图任务
             * 以前只读第一项，所以界面上任务列表只剩仪表盘那 3~4 项，
             * 看着像"没什么任务"，而真实清单有十几项。
             * 未登录时这几页都会跳登录页，直接跳过省掉几轮导航。
             */
            let earn = null;
            let daily = null;
            let quests = [];
            let searchProgress = null;
            let todayPoints = null;
            if (!info.loginWall) {
              /*
               * 这四块内容都在同一个 /earn 页上。以前每个读取函数自己 safeGoto 一次，
               * 等于把同一个地址整页加载四遍（每遍 5~10 秒）—— 刷新慢的主因就是这个。
               * 现在只加载一次，后面三个传 { reuse: true } 直接读现有 DOM。
               */
              await openEarn(page);
              log.info(`[${acc.label}] ③ /earn 已加载 · ${el()}`);
              earn = await readEarnStreaks(page, { reuse: true }).catch((e) => {
                log.warn(`[${acc.label}] 连签进度读取失败（已忽略）：` + e.message);
                return null;
              });
              daily = await fetchDailyTasks(page, { reuse: true }).catch((e) => {
                log.warn(`[${acc.label}] 日常任务读取失败（已忽略）：` + e.message);
                return null;
              });
              quests = await fetchQuests(page, { reuse: true }).catch((e) => {
                log.warn(`[${acc.label}] 拼图任务读取失败（已忽略）：` + e.message);
                return [];
              });
              log.info(`[${acc.label}] ④ 连签 ${earn ? '✓' : '×'} · 日常任务 ${(daily?.tasks || []).length} 项 · 拼图 ${quests.length} 项 · ${el()}`);
              // 「积分明细」的必应搜索 x/y：判定今天搜索有没做满的唯一直接依据
              let detail = await readPointsDetail(page, { reuse: true }).catch(() => null);
              log.info(`[${acc.label}] ⑤ 积分明细：${detail?.ok
                ? `搜索 ${detail.searchEarned}/${detail.searchCap} 分`
                : '没读到（搜索进度会标为待核验）'} · ${el()}`);
              /*
               * 差着几分时等一轮再看：入账有延迟，刚搜完就判「还差几次」会把它
               * 错记成没做完，进而让后台白跑一遍。
               *
               * 但「一分没得」（0/60）不用等 —— 没有任何搜索在途，等 20 秒也变不出分，
               * 那 20 秒纯粹是让用户干等。只有真的搜过一部分时，才值得等这一轮。
               */
              if (detail?.ok && detail.searchCap && detail.searchEarned > 0 && detail.searchEarned < detail.searchCap) {
                log.info(`[${acc.label}] 还差 ${detail.searchCap - detail.searchEarned} 分，等 20 秒再读一次（积分入账有延迟）…`);
                await new Promise((r) => setTimeout(r, 20000));
                const d2 = await readPointsDetail(page, { reuse: true }).catch(() => null);
                if (d2?.ok) detail = d2;
              }
              if (detail?.ok) searchProgress = { earned: detail.searchEarned, cap: detail.searchCap };
              todayPoints = detail?.todayTotal ?? null;
            }
            const scope = [];
            const observation = {
              scope,
              search: searchProgress,
              quota: analyzeQuota(info).items,
              at: new Date().toISOString(),
              source: 'refresh',
            };
            /*
             * 只有**真读到了**才把这一项算进 scope。
             * 明细没展开、任务没读到时就留空 —— resolveDay 会沿用上次结论，
             * 不会因为「这次没读到」把昨天已确认做满的搜索降级成待核验。
             */
            if (searchProgress) scope.push('search');
            if (!info.loginWall) {
              if (Array.isArray(info.tasks)) { scope.push('dailyset'); observation.dailysetTasks = info.tasks; }
              if (Array.isArray(daily?.tasks)) { scope.push('daily'); observation.dailyTasks = daily.tasks; }
            }
            const completion = resolveDay({ cfg, observation, prev: readDay(acc.id) });
            const snapshot = buildSnapshot(info, earn, { daily, quests, completion, searchProgress, todayPoints });
            const cur = loadState(acc.id);
            // 这次没读到「今日积分」但今天已经读到过：沿用当天最后一次有效读数
            if (!snapshot.todayPoints && cur.snapshot?.todayPoints?.date === today) {
              snapshot.todayPoints = cur.snapshot.todayPoints;
            }
            saveState(acc.id, {
              account: {
                ...cur.account,
                signedIn: info.signedIn,
                points: info.rawPoints,
                level: info.level,
                updatedAt: snapshot.at,
              },
              snapshot,
            });
            /*
             * 刷新也要更新「今天做完没有」：否则手动刷新后，界面显示任务都已完成，
             * 后台却还认为没做完，又去跑一遍。
             */
            applyDay(acc.id, {
              resolution: completion,
              source: searchProgress ? 'panel' : 'refresh',
              signedIn: info.signedIn,
              points: info.rawPoints ?? null,
            });
            log.success(`[${acc.label}] 账户信息已刷新，可用积分：${info.rawPoints ?? '未知'}`
              + `（任务 ${snapshot.tasks.length} 项 · 打卡 ${snapshot.streaks.length} 项`
              + ` · 连签 ${snapshot.earnStreaks.length} 项`
              + ` · 日常任务 ${snapshot.dailyTasks.tasks.length} 项`
              + ` · 拼图 ${snapshot.quests.length} 项）· 总耗时 ${el()}`);
            log.info(`[${acc.label}] 今日状态：${completion.state === 'done'
              ? '该做的都做完了'
              : (completion.state === 'unknown'
                ? `待核验（${(completion.unverified || []).join('、')} 没有权威读数）`
                : `还剩 ${completion.issues.length} 项（${completion.issues.slice(0, 3).join('、')}）`)}`);
            if (!cfg.advanced?.keepBrowserOpen) await closeBrowser(acc.id);
          } catch (e) {
            log.error(`[${acc.label}] 刷新失败：` + e.message);
            if (/已经打开|profile|user data directory|being used/i.test(e.message)) {
              log.warn('该账号的浏览器配置目录可能正被占用，请关闭遗留的浏览器窗口后重试。');
            }
          } finally {
            // 先解锁再广播：否则前端会一直显示「刷新中…」直到下一次 5 秒轮询
            refreshTasks.delete(acc.id);
            refreshStarted.delete(acc.id);
            broadcast('status', buildStatus());
          }
        }, `refresh:${acc.id}`, acc.id).catch((e) => log.error('刷新任务异常：' + e.message));
        return json(res, 200, {
          ok: true,
          message: queuedMsg || '正在刷新账户信息',
          queued: !!queuedMsg,
        });
      }

      /* ---------------- 备份与恢复 ---------------- */
      if (p === '/api/backup/scan' && req.method === 'GET') {
        const cats = (url.searchParams.get('cats') || '').split(',').map((s) => s.trim()).filter(Boolean);
        const data = scanBackup(cats.length ? cats : null);
        return json(res, 200, { ok: true, data });
      }

      // 导出备份（服务器侧打包，完成后返回下载地址）
      if (p === '/api/backup/export' && req.method === 'POST') {
        const body = await readBody(req);
        const cats = Array.isArray(body.cats) ? body.cats : [];
        if (!cats.length) return json(res, 400, { ok: false, error: '请至少选择一项备份内容' });
        try {
          const name = sanitizeBackupName(body.name) || defaultBackupName();
          const file = path.join(backupDir(), name);

          // 异步执行，立刻返回任务 id，避免大备份（可达数百 MB）把请求拖超时
          const taskId = `bk-${Date.now()}`;
          backupTasks.set(taskId, { id: taskId, state: 'running', stage: 'starting', done: 0, total: 0, startedAt: new Date().toISOString() });
          broadcast('backup-progress', backupTasks.get(taskId));

          (async () => {
            const t = backupTasks.get(taskId);
            try {
              const r = await exportBackup(file, cats, (prog) => {
                Object.assign(t, {
                  stage: prog.stage,
                  done: prog.done || 0,
                  total: prog.total || 0,
                  current: prog.current || '',
                });
                broadcast('backup-progress', { ...t });
              });
              Object.assign(t, {
                state: 'done',
                stage: 'done',
                name: path.basename(r.file),
                size: r.size,
                manifest: r.manifest,
                finishedAt: new Date().toISOString(),
              });
            } catch (err) {
              Object.assign(t, { state: 'failed', error: err.message, finishedAt: new Date().toISOString() });
              log.error('导出备份失败：' + err.message);
            }
            broadcast('backup-progress', { ...t });
            // 5 分钟后清理任务记录
            setTimeout(() => backupTasks.delete(taskId), 5 * 60_000);
          })();

          return json(res, 200, { ok: true, data: { taskId, name } });
        } catch (err) {
          log.error('导出备份失败：' + err.message);
          return json(res, 500, { ok: false, error: err.message });
        }
      }

      // 查询导出进度
      if (p === '/api/backup/progress' && req.method === 'GET') {
        const id = url.searchParams.get('task');
        const t = backupTasks.get(id);
        if (!t) return json(res, 404, { ok: false, error: '任务不存在或已过期' });
        return json(res, 200, { ok: true, data: t });
      }

      // 下载已生成的备份
      if (p === '/api/backup/download' && req.method === 'GET') {
        const name = sanitizeBackupName(url.searchParams.get('name'));
        if (!name) return json(res, 400, { ok: false, error: '文件名非法' });
        const file = path.join(backupDir(), name);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '文件不存在' });
        const buf = fs.readFileSync(file);
        res.writeHead(200, {
          'Content-Type': 'application/zip',
          'Content-Disposition': `attachment; filename="${encodeURIComponent(name)}"`,
          'Content-Length': buf.length,
          'Cache-Control': 'no-store',
        });
        return res.end(buf);
      }

      // 列出已有备份
      if (p === '/api/backup/list' && req.method === 'GET') {
        const dir = backupDir();
        const list = fs.readdirSync(dir)
          .filter((f) => f.endsWith('.zip'))
          .map((f) => {
            const full = path.join(dir, f);
            const st = fs.statSync(full);
            return { name: f, size: st.size, mtime: st.mtime.toISOString() };
          })
          .sort((a, b) => new Date(b.mtime) - new Date(a.mtime));
        return json(res, 200, { ok: true, data: { dir, list } });
      }

      // 删除某个备份
      if (p === '/api/backup/delete' && req.method === 'POST') {
        const body = await readBody(req);
        const name = sanitizeBackupName(body.name);
        if (!name) return json(res, 400, { ok: false, error: '文件名非法' });
        const file = path.join(backupDir(), name);
        if (fs.existsSync(file)) {
          fs.unlinkSync(file);
          log.info(`已删除备份 ${name}`);
        }
        return json(res, 200, { ok: true });
      }

      // 预览已有备份文件（不重新上传）
      if (p === '/api/backup/inspect' && req.method === 'GET') {
        const name = sanitizeBackupName(url.searchParams.get('name'));
        if (!name) return json(res, 400, { ok: false, error: '文件名非法' });
        const file = path.join(backupDir(), name);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '备份文件不存在' });
        try {
          const prev = await inspectBackup(file);
          return json(res, 200, { ok: true, data: { name, preview: prev } });
        } catch (err) {
          return json(res, 400, { ok: false, error: err.message });
        }
      }

      // 上传备份文件（二进制），校验后返回预览
      if (p === '/api/backup/upload' && req.method === 'POST') {
        const name = sanitizeBackupName(url.searchParams.get('name')) || defaultUploadName();
        const buf = await readRawBody(req);
        if (!buf.length) return json(res, 400, { ok: false, error: '上传内容为空' });
        if (!(buf[0] === 0x50 && buf[1] === 0x4b)) {
          return json(res, 400, { ok: false, error: '不是有效的 ZIP 文件' });
        }
        const file = path.join(backupDir(), name);
        fs.writeFileSync(file, buf);
        try {
          const prev = await inspectBackup(file);
          log.info(`已接收备份文件 ${name}（${(buf.length / 1024).toFixed(1)} KB）`);
          return json(res, 200, { ok: true, data: { name, size: buf.length, preview: prev } });
        } catch (err) {
          fs.rmSync(file, { force: true });
          log.warn('上传的备份文件校验失败：' + err.message);
          return json(res, 400, { ok: false, error: err.message });
        }
      }

      // 从备份恢复
      if (p === '/api/backup/restore' && req.method === 'POST') {
        if (isRunning()) return json(res, 200, { ok: false, error: '任务执行中，请稍后再恢复' });
        const body = await readBody(req);
        const name = sanitizeBackupName(body.name);
        if (!name) return json(res, 400, { ok: false, error: '请指定备份文件' });
        const file = path.join(backupDir(), name);
        if (!fs.existsSync(file)) return json(res, 404, { ok: false, error: '备份文件不存在' });

        try {
          const r = await importBackup(file, {
            mode: body.mode === 'overwrite' ? 'overwrite' : 'merge',
            cats: Array.isArray(body.cats) ? body.cats : undefined,
          });
          broadcast('status', buildStatus());
          return json(res, 200, { ok: true, data: r });
        } catch (err) {
          log.error('恢复备份失败：' + err.message);
          return json(res, 500, { ok: false, error: err.message });
        }
      }

      /* ---------------- 托盘 ---------------- */
      if (p === '/api/tray' && req.method === 'POST') {
        const body = await readBody(req);
        const { setTrayEnabled, quitApp, startTray, stopTray, setAutostart } = await import('./tray.js');
        if (body.action === 'quit') {
          log.info('收到退出指令，正在关闭…');
          json(res, 200, { ok: true, message: '正在退出' });
          setTimeout(async () => {
            await closeBrowser();
            await quitApp();
            process.exit(0);
          }, 300);
          return;
        }
        // 手动修复入口：重启托盘 / 重新注册自启
        if (body.action === 'restart') {
          await stopTray();
          const r = await startTray();
          await new Promise((res2) => setTimeout(res2, 2500));
          trayStatusCache = { at: 0, data: null };
          const st = await trayStatus();
          return json(res, 200, { ok: r.ok !== false, data: st });
        }
        if (body.action === 'autostart') {
          const r = await setAutostart(body.enabled !== false);
          trayStatusCache = { at: 0, data: null };
          return json(res, 200, { ok: r.ok !== false, data: r, error: r.error });
        }
        const r = await setTrayEnabled(!!body.enabled);
        trayStatusCache = { at: 0, data: null };
        return json(res, 200, { ok: true, data: r });
      }

      if (p === '/api/browsers' && req.method === 'GET') {
        return json(res, 200, { ok: true, data: listBrowsers() });
      }

      return json(res, 404, { ok: false, error: 'not found' });
    } catch (err) {
      log.error(`请求处理失败 ${p}: ${err.message}`);
      return json(res, 500, { ok: false, error: err.message });
    }
  });

  return {
    server,
    listen: () => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        log.info(`控制台已就绪：http://${host}:${port}`);
        resolve({ host, port, url: `http://${host}:${port}` });
      });
    }),
    broadcast,
  };
}
