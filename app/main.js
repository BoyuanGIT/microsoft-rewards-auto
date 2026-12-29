/**
 * 主入口
 *   node app/main.js                    启动控制台（默认，按未完成状态自动补跑）
 *   node app/main.js --once             立即执行一次后退出
 *   node app/main.js --once --all       依次执行全部启用的账号
 *   node app/main.js --account=acc-2 ... 指定账号（配合 --once / --login）
 *   node app/main.js --login            打开浏览器引导登录
 *   node app/main.js --add-account [名称] 新增账号
 *   node app/main.js --list-accounts    列出所有账号
 *   node app/main.js --tray             仅后台托盘常驻（不打开控制台）
 *   node app/main.js --install-tray     注册开机自启
 *   node app/main.js --uninstall-tray   取消开机自启
 *   node app/main.js --status           打印当前状态
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ROOT, DATA_DIR, LOCK_FILE, ensureDirs } from './paths.js';
import { log, pruneLogs } from './logger.js';
import {
  getAccounts, getAccount, addAccount, resolveAccountConfig, loadSettings, saveAccountOverrides,
} from './config.js';
import { loadState, saveState } from './store.js';
import { runOnce } from './runner.js';
import { startAutopilot, stopAutopilot } from './autopilot.js';
import { createServer } from './server.js';
import {
  startTray, stopTray, setTrayEnabled, setAutostart, checkTrayHealth, autostartInfo,
} from './tray.js';
import { guideLogin, closeBrowser } from './browser.js';

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const argValue = (name) => {
  const hit = args.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.slice(name.length + 3) : null;
};

const STARTUP_FLAG = path.join(DATA_DIR, '.booting');

/* ---------------- 单实例保护 ---------------- */
function readLock() {
  try {
    if (!fs.existsSync(LOCK_FILE)) return null;
    const data = JSON.parse(fs.readFileSync(LOCK_FILE, 'utf8'));
    if (data.pid) {
      try { process.kill(data.pid, 0); return data; } catch { /* 进程已退出 */ }
    }
  } catch { /* 忽略 */ }
  return null;
}

function writeLock() {
  ensureDirs();
  fs.writeFileSync(LOCK_FILE, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }), 'utf8');
}

function clearLock() {
  try { fs.unlinkSync(LOCK_FILE); } catch { /* 忽略 */ }
}

function openUrl(url) {
  if (process.platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } else {
    spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
  }
}

async function consoleAlreadyRunning(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/status`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

/** 选择目标账号：--account= 指定，否则取第一个启用的账号 */
function pickAccount() {
  const id = argValue('account');
  if (id) {
    const acc = getAccount(id);
    if (!acc) {
      log.error(`未找到账号 ${id}。可用 --list-accounts 查看。`);
      process.exit(1);
    }
    return acc;
  }
  const accounts = getAccounts();
  const acc = accounts.find((a) => a.enabled !== false) || accounts[0];
  if (!acc) {
    log.error('还没有任何账号，请先执行：node app/main.js --add-account 名称');
    process.exit(1);
  }
  return acc;
}

/* ---------------- 各模式实现 ---------------- */
async function modeOnce() {
  if (has('--all')) {
    const list = getAccounts().filter((a) => a.enabled !== false);
    log.info(`依次执行 ${list.length} 个账号`);
    let failed = 0;
    for (const a of list) {
      const res = await runOnce({ trigger: 'cli', accountId: a.id });
      if (!res.ok) failed += 1;
    }
    await closeBrowser();
    process.exit(failed ? 1 : 0);
  }
  const acc = pickAccount();
  log.info(`单次执行模式 · 账号 [${acc.label}]`);
  const res = await runOnce({ trigger: 'cli', accountId: acc.id });
  await closeBrowser();
  process.exit(res.ok ? 0 : 1);
}

async function modeLogin() {
  const acc = pickAccount();
  const cfg = resolveAccountConfig(acc.id);
  log.info(`登录引导 · 账号 [${acc.label}]：请在弹出的浏览器窗口中登录 Microsoft 账号。`);
  const r = await guideLogin(cfg, (m) => log.info(m));
  if (r.ok) {
    if (r.name) saveAccountOverrides(acc.id, { emailHint: r.name });
    const cur = loadState(acc.id);
    saveState(acc.id, {
      account: { ...cur.account, signedIn: true, name: r.name || null, updatedAt: new Date().toISOString() },
    });
    log.success(`账号 [${acc.label}] 登录完成，登录状态已保存。`);
    console.log('\n✅ 登录成功！现在可以启动自动签到：npm start\n');
  } else {
    log.error('登录未完成：' + (r.message || '未知原因'));
  }
  await closeBrowser();
  process.exit(r.ok ? 0 : 1);
}

async function modeAddAccount() {
  const nameArg = args.find((a) => !a.startsWith('--') && a !== process.argv[1]);
  const acc = addAccount({ label: nameArg || `账号 ${getAccounts().length + 1}` });
  ensureDirs(acc.id);
  log.success(`已新增账号 [${acc.label}]（${acc.id}）`);
  console.log(`\n下一步：为该账号登录\n  node app/main.js --login --account=${acc.id}\n`);
  process.exit(0);
}

async function modeListAccounts() {
  const accounts = getAccounts();
  const settings = loadSettings();
  console.log('账号列表：');
  for (const a of accounts) {
    const st = loadState(a.id);
    const cfg = resolveAccountConfig(a.id);
    console.log(`  ${a.id}  ${a.label}${a.emailHint ? ` <${a.emailHint}>` : ''}`
      + `  ${a.enabled === false ? '[已停用]' : '[启用]'}`
      + `  登录:${st.account?.signedIn ? '是' : '否'}`
      + `  积分:${st.account?.points ?? '—'}`
      + `  自动补跑:${settings.application.autopilot?.enabled === false ? '关闭' : '开启'}`
      + `  搜索上限:${cfg.search.maxSearches}${cfg.search.mobileMode ? ' 移动端' : ''}`);
  }
  process.exit(0);
}

async function modeInstallTray() {
  const settings = loadSettings();
  settings.application.tray = { ...settings.application.tray, enabled: true, autostart: true };
  const { saveApplication } = await import('./config.js');
  saveApplication({ tray: settings.application.tray });
  await setAutostart(true);
  log.info('已注册开机自启。托盘需要主程序运行时才能启动，请在主程序运行后保持托盘开启。');
  process.exit(0);
}

async function modeUninstallTray() {
  await setAutostart(false);
  await stopTray();
  process.exit(0);
}

async function modeStatus() {
  const settings = loadSettings();
  const accounts = getAccounts().map((a) => {
    const st = loadState(a.id);
    return {
      id: a.id,
      label: a.label,
      enabled: a.enabled !== false,
      signedIn: st.account?.signedIn || false,
      points: st.account?.points ?? null,
      lastRun: st.lastRun || null,
      lastResult: st.lastResult || null,
      todayRuns: st.todayRuns || 0,
      totalRuns: st.totalRuns || 0,
      totalPointsEarned: st.totalPointsEarned || 0,
    };
  });
  console.log(JSON.stringify({ autopilot: settings.application.autopilot || {}, accounts }, null, 2));
  process.exit(0);
}

/** 后台托盘模式（不启动控制台 UI） */
async function modeTrayOnly() {
  const lock = readLock();
  if (lock) {
    log.info('主程序已在运行（PID ' + lock.pid + '），本进程退出。');
    process.exit(0);
  }
  writeLock();
  startAutopilot();
  await startTray();
  log.info('后台托盘模式已启动。');
  setInterval(() => { /* 守护 */ }, 1 << 30);
}

/** 默认模式：控制台 + 自动补跑 + 托盘 */
async function modeConsole() {
  ensureDirs();
  const settings = loadSettings();
  const port = Number(settings.application.server?.port || 8787);

  const lock = readLock();
  if (lock) {
    if (await consoleAlreadyRunning(port)) {
      log.warn(`检测到程序已在运行（PID ${lock.pid}）。`);
      log.info('正在打开已运行的控制台页面…');
      openUrl(`http://127.0.0.1:${port}`);
      process.exit(0);
    }
    /*
     * 锁里的 pid 还活着、端口却没起来——多半是上次异常关机（或强制结束进程）
     * 留下的残留锁，pid 被系统分配给了别的进程，process.kill(pid, 0) 依然成功。
     * 以前这种情况会直接「已在运行，本进程退出」，用户看到的就是开机后什么都没发生。
     * 端口不通就当残留锁处理，继续正常启动。
     */
    log.warn(`锁文件指向的进程（PID ${lock.pid}）仍在，但端口 ${port} 无响应，按残留锁处理。`);
  }

  if (await consoleAlreadyRunning(port)) {
    log.error(`端口 ${port} 已被其他程序占用。请修改 data/settings.json 中 server.port 后重试。`);
    process.exit(1);
  }

  writeLock();
  pruneLogs(settings.application.advanced?.logRetentionDays || 14);

  const { listen } = createServer();
  let url;
  try {
    ({ url } = await listen());
  } catch (err) {
    log.error('控制台启动失败：' + err.message);
    clearLock();
    process.exit(1);
  }

  startAutopilot();

  /*
   * 静默启动：后台自动完成开启时，开机后不再自动弹出控制台网页。
   * 用户要看的只是「跑完了没有」，那由系统通知负责；控制台需要时自己打开。
   */
  const quietStart = settings.application.autopilot?.enabled !== false
    && settings.application.autopilot?.quiet !== false;
  if (settings.application.server?.openOnStart !== false && !quietStart) {
    setTimeout(() => openUrl(url), 600);
  } else if (quietStart) {
    log.info('静默模式（后台自动完成已开启）：启动时不打开控制台页面，需要时手动访问上面的地址。');
  }

  // 旧版 boot.bat 会留一个 data\.booting 标记，这里顺手清掉，避免老用户目录里越积越脏
  if (fs.existsSync(STARTUP_FLAG)) { try { fs.unlinkSync(STARTUP_FLAG); } catch { /* 忽略 */ } }

  if (settings.application.tray?.enabled !== false) {
    setTimeout(() => {
      startTray().then(async () => {
        setTimeout(async () => {
          const h = await checkTrayHealth();
          if (!h.alive) log.warn('托盘未成功启动，可在「设置 → 系统托盘」点「重启托盘」再试。');
          else log.debug('托盘进程探活正常，PID=' + h.pid);
        }, 3000);
      });
    }, 1500);

    /*
     * 托盘自愈：PowerShell 托盘有可能被杀软、系统更新或用户误关结束掉，
     * 之后再也没人管，任务栏里就一直没图标。每分钟探一次，掉了就拉起来。
     */
    setInterval(async () => {
      const cfg = loadSettings().application?.tray;
      if (cfg?.enabled === false) return;
      const h = await checkTrayHealth().catch(() => ({ alive: true }));
      if (!h.alive) {
        log.warn('检测到系统托盘已退出，正在重新启动…');
        await startTray().catch(() => {});
      }
    }, 60 * 1000).unref();
  }

  /*
   * 每次启动核对一次开机自启。
   *
   * 以前是「文件不存在才补」，于是旧版本写坏的快捷方式（目标写成 node.exe）
   * 一直躺在那儿，界面显示「已注册」，开机却永远起不来。现在由 autostartInfo()
   * 连目标/参数一起核对，对不上就重建；重建失败的原因会进日志，设置页也会显示。
   */
  if (settings.application.tray?.autostart !== false) {
    const info = autostartInfo();
    if (!info.ok) {
      log.info('正在注册开机自启（' + (info.reason || '尚未注册') + '）…');
      const r = await setAutostart(true).catch((err) => ({ ok: false, error: err.message }));
      if (!r.ok) {
        log.warn('开机自启注册失败：' + (r.error || '未知原因') + '，可在设置页点「注册开机自启」重试。');
      }
    }
  }

  const accounts = getAccounts();
  const enabled = accounts.filter((a) => a.enabled !== false);
  const notLoggedIn = accounts.filter((a) => !loadState(a.id).account?.signedIn);

  log.info('──────────────────────────────────────────');
  log.info(`已加载 ${accounts.length} 个账号（启用 ${enabled.length} 个）`);
  if (notLoggedIn.length) {
    log.warn(`以下账号尚未登录，请在控制台点击「登录」：${notLoggedIn.map((a) => a.label).join('、')}`);
  }
  log.info('保持本进程运行即可自动补跑未完成账号；可关闭控制台页面，程序会继续在托盘后台运行。');
  log.info(`控制台地址：${url}`);
  log.info('──────────────────────────────────────────');
}

/* ---------------- 参数分发 ---------------- */
(async () => {
  try {
    if (has('--help') || has('-h')) {
      console.log(`Microsoft Rewards 自动签到（支持多账号）

用法：
  node app/main.js                       启动控制台（默认）
  node app/main.js --once                立即执行一次后退出
  node app/main.js --once --all          依次执行全部启用的账号
  node app/main.js --once --account=acc-2 只执行指定账号
  node app/main.js --login               引导登录（配合 --account= 指定账号）
  node app/main.js --add-account [名称]   新增账号
  node app/main.js --list-accounts       列出所有账号
  node app/main.js --tray                仅后台托盘常驻
  node app/main.js --install-tray        注册开机自启
  node app/main.js --uninstall-tray      取消开机自启
  node app/main.js --status              打印当前状态
`);
      process.exit(0);
    }

    if (has('--add-account')) return modeAddAccount();
    if (has('--list-accounts')) return modeListAccounts();
    if (has('--once')) return modeOnce();
    if (has('--login')) return modeLogin();
    if (has('--install-tray')) return modeInstallTray();
    if (has('--uninstall-tray')) return modeUninstallTray();
    if (has('--status')) return modeStatus();
    if (has('--tray')) return modeTrayOnly();
    return modeConsole();
  } catch (err) {
    log.error('程序启动失败：' + (err.stack || err.message));
    clearLock();
    process.exit(1);
  }
})();

/* ---------------- 优雅退出 ---------------- */
let exiting = false;
async function shutdown(signal) {
  if (exiting) return;
  exiting = true;
  log.info(`收到 ${signal}，正在退出…`);
  stopAutopilot();
  await closeBrowser().catch(() => {});
  clearLock();
  process.exit(0);
}
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('uncaughtException', (err) => {
  log.error('未捕获异常：' + (err.stack || err.message));
});
process.on('unhandledRejection', (err) => {
  log.error('未处理的 Promise 拒绝：' + (err?.stack || err));
});
