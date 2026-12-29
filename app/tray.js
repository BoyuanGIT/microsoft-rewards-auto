/**
 * 系统托盘：通过 PowerShell 的 NotifyIcon 在任务栏托盘常驻
 * 提供：打开控制台 / 立即执行 / 开关自动补跑 / 退出程序
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFile } from 'node:child_process';
import { APP_DIR, ROOT, ensureDirs, DATA_DIR } from './paths.js';
import { log } from './logger.js';
import { loadSettings, saveApplication } from './config.js';

const PS_SCRIPT = path.join(APP_DIR, 'tray.ps1');
const PID_FILE = path.join(DATA_DIR, 'tray.pid');
const STATUS_FILE = path.join(DATA_DIR, 'tray-status.json');

/** 读取托盘自报的状态（图标是否真的显示出来了） */
function readTrayStatus() {
  try {
    const j = JSON.parse(fs.readFileSync(STATUS_FILE, 'utf8'));
    return j && typeof j.ok === 'boolean' ? j : null;
  } catch {
    return null;
  }
}

/** 托盘相关设置为全局设置（不区分账号） */
function traySettings() {
  const s = loadSettings().application;
  return { tray: s.tray || {}, port: s.server?.port || 8787 };
}

function pwshPath() {
  const cand = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
    'pwsh.exe',
    'powershell.exe',
  ];
  for (const c of cand) {
    try { if (c.includes('\\') && fs.existsSync(c)) return c; } catch { /* 忽略 */ }
  }
  return 'powershell.exe';
}

/**
 * 读取托盘 pid 并校验它确实还是托盘进程。
 *
 * 只看 process.kill(pid, 0) 是不够的：托盘被结束后，同一个 pid 会被 Windows
 * 分配给别的进程，探活依然「成功」，于是永远显示已启动、也永远不会重启。
 * 所以再查一次该 pid 的命令行，确认里面跑的是 tray.ps1。
 */
async function readTrayPid() {
  let pid = 0;
  try {
    pid = Number(fs.readFileSync(PID_FILE, 'utf8').trim());
  } catch {
    return null;
  }
  if (!Number.isFinite(pid) || pid <= 0) return null;
  try {
    process.kill(pid, 0);
  } catch {
    return null;
  }
  // 命令行核对（按 pid 精确查，不会误伤自己）
  const ok = await new Promise((resolve) => {
    const ps = `$c = (Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine;`
      + ` if ($c -and $c -match 'tray[.]ps1') { 'yes' } else { 'no' }`;
    execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true, timeout: 15000 }, (err, stdout) => {
        if (err) return resolve(false);
        resolve(/yes/i.test(String(stdout)));
      });
  });
  return ok ? pid : null;
}

export async function checkTrayHealth() {
  const { tray } = traySettings();
  const pid = await readTrayPid();
  const st = readTrayStatus();
  return {
    wanted: tray.enabled !== false,
    alive: !!pid,
    pid,
    // 进程活着但图标没显示出来（NotifyIcon 创建失败）时，把原因带回去
    iconError: (pid && st && st.ok === false) ? st.message : null,
  };
}

export async function startTray() {
  const { tray, port } = traySettings();
  if (tray.enabled === false) {
    log.info('系统托盘已在设置中关闭，跳过。');
    return { ok: false, reason: 'disabled' };
  }
  // 已有一个「校验通过」的托盘就直接复用，否则会堆出好几个任务栏图标
  const existing = await readTrayPid();
  if (existing) {
    log.debug('托盘进程已在运行。');
    return { ok: true, reused: true, pid: existing };
  }

  ensureDirs();
  const shell = pwshPath();

  /*
   * 启动方式：写一个 VBS，再用 wscript 拉起来。
   *
   * 试过的两种写法都不行：
   *   - `cmd /c start /b`：PowerShell 留在 cmd 的进程组里，cmd 一退出就被带走，
   *     表现是「设置里显示已启动，任务栏里始终没图标」；
   *   - Node 的 { detached: true }：Windows 下等于 DETACHED_PROCESS（没有控制台），
   *     此时 PowerShell 里 [Windows.Forms.Application]::Run() 会立刻返回，
   *     进程瞬间退出（exit code 0），所以 pid 文件都来不及写。
   * WScript.Shell.Run 的第二个参数 0 = 隐藏窗口但不脱离控制台，第三个参数 False =
   * 不等待，wscript 立刻退出，PowerShell 被重新挂到一个隐藏控制台上，能正常常驻。
   */
  try {
    const vbs = path.join(DATA_DIR, 'tray-launch.vbs');
    const q = (s) => '"' + String(s).replace(/"/g, '""') + '"';
    const cmd = [
      q(shell), '-NoProfile', '-STA', '-ExecutionPolicy', 'Bypass',
      '-File', q(PS_SCRIPT), '-Port', String(port), '-Root', q(ROOT),
    ].join(' ');
    fs.writeFileSync(vbs, `Set sh = CreateObject("WScript.Shell")\r\nsh.Run ${q(cmd)}, 0, False\r\n`, 'utf8');

    const child = spawn('wscript.exe', ['//nologo', vbs], { stdio: 'ignore', windowsHide: true });
    child.unref();

    // 等一下再核对：pid 文件写了、进程也在，才算真的起来了
    await new Promise((r) => setTimeout(r, 3000));
    const pid = await readTrayPid();
    if (pid) {
      const st = readTrayStatus();
      if (st && st.ok === false) {
        log.warn('托盘进程在运行，但图标没显示出来：' + st.message);
        return { ok: false, error: st.message, pid };
      }
      log.success('系统托盘已启动。关闭控制台页面后，软件仍会在后台自动补跑未完成账号。');
      return { ok: true, pid };
    }
    log.warn('托盘进程未能存活，请查看 data/logs 下的日志。');
    return { ok: false, error: 'tray process exited' };
  } catch (err) {
    log.error('启动系统托盘失败：' + err.message);
    return { ok: false, error: err.message };
  }
}

export async function stopTray() {
  const pid = await readTrayPid();
  if (pid) {
    try {
      process.kill(pid);
      log.info('系统托盘已关闭。');
    } catch { /* 忽略 */ }
  }
  try { fs.unlinkSync(PID_FILE); } catch { /* 忽略 */ }
  return { ok: true };
}

/** 设置面板里切换托盘开关 */
export async function setTrayEnabled(enabled) {
  saveApplication({ tray: { enabled: !!enabled } });
  if (enabled) {
    const r = await startTray();
    return { enabled: true, ...r };
  }
  await stopTray();
  return { enabled: false };
}

/* ---------------- 开机自启 ---------------- */

const STARTUP_DIR = path.join(
  process.env.APPDATA || path.join(process.env.USERPROFILE || '', 'AppData', 'Roaming'),
  'Microsoft', 'Windows', 'Start Menu', 'Programs', 'Startup',
);
const LNK_PATH = path.join(STARTUP_DIR, 'Microsoft Rewards 自动签到.lnk');
/** 快捷方式写不进去时的兜底：启动项文件夹里直接放一个 .vbs，系统登录时照样会执行 */
const FALLBACK_VBS = path.join(STARTUP_DIR, 'Microsoft Rewards 自动签到.vbs');
/**
 * 唯一启动入口：就是用户双击的那个「启动.vbs」。
 *
 * 之前自启走的是 app/startup-boot.vbs → boot.bat → node 这一串，多一层就多一个
 * 失败点：bat 里曾把路径写成 app\app\main.js、裸 `node` 在没有 PATH 的登录会话里
 * 也找不到，而且全程隐藏窗口，出错时用户只会看到「开机什么都没发生」。
 * 复用同一个脚本，等于把「手动启动能用」和「开机启动」绑成一条路。
 */
const LAUNCHER = path.join(ROOT, '启动.vbs');
const WSCRIPT_EXE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'wscript.exe');

/** .lnk 里的目标与参数都以 UTF-16LE 存放，直接在字节流里找最稳 */
function bufHasUtf16(buf, needle) {
  return buf.indexOf(Buffer.from(needle, 'utf16le')) >= 0;
}

/**
 * 开机自启的真实状态（不是「文件在不在」那么简单）。
 *
 * 旧版本把快捷方式的目标写成 node.exe、把 .vbs 当参数传——文件确实存在、
 * 注册也确实「成功」，但 node 执行不了 VBScript，开机必然起不来。
 * 所以这里连目标、参数一起核对，对不上就算没注册，交给上层重建。
 */
export function autostartInfo() {
  if (!fs.existsSync(STARTUP_DIR)) {
    return { registered: false, ok: false, method: null, reason: '找不到开机启动项文件夹' };
  }
  const base = {
    registered: false,
    ok: false,
    method: null,
    reason: null,
    lnkExists: fs.existsSync(LNK_PATH),
    vbsExists: fs.existsSync(FALLBACK_VBS),
  };
  if (base.lnkExists) {
    try {
      const buf = fs.readFileSync(LNK_PATH);
      const targetOk = bufHasUtf16(buf, path.basename(WSCRIPT_EXE));
      const argOk = bufHasUtf16(buf, path.basename(LAUNCHER));
      if (targetOk && argOk) return { ...base, registered: true, ok: true, method: 'lnk' };
      base.reason = targetOk
        ? '快捷方式的参数不对（没指向「启动.vbs」）'
        : '快捷方式的目标不对（不是 wscript）';
    } catch {
      base.reason = '快捷方式文件读不出来';
    }
  }
  if (base.vbsExists) return { ...base, registered: true, ok: true, method: 'vbs' };
  return base;
}

/** PowerShell 的报错是 GBK，Node 按 UTF-8 解会变成乱码，这里只挑能说的原因 */
function tidyPsError(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  if (/UnauthorizedAccessException/i.test(s)) return '写入启动项文件夹被拒绝（权限不足，或文件正被占用/被安全软件拦截）';
  if (/EPERM|Access is denied|拒绝访问/i.test(s)) return '启动项文件夹拒绝访问（权限不足，或文件正被占用/被安全软件拦截）';
  return s.slice(0, 180) || '未知原因';
}

function saveShortcut() {
  const q = (s) => String(s).replace(/'/g, "''");
  const ps = [
    '$ws = New-Object -ComObject WScript.Shell',
    `$sc = $ws.CreateShortcut('${q(LNK_PATH)}')`,
    `$sc.TargetPath = '${q(WSCRIPT_EXE)}'`,
    `$sc.Arguments = '"${q(LAUNCHER)}"'`,
    `$sc.WorkingDirectory = '${q(ROOT)}'`,
    '$sc.WindowStyle = 7',
    "$sc.Description = 'Microsoft Rewards 自动签到（后台托盘）'",
    '$sc.Save()',
  ].join('; ');
  return new Promise((resolve, reject) => {
    execFile(pwshPath(), ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', ps],
      { windowsHide: true, timeout: 20000 }, (err, _stdout, stderr) => {
        if (err) reject(new Error(tidyPsError(stderr || err.message)));
        else resolve(true);
      });
  });
}

/** 注册 / 注销开机自启（写入用户启动项文件夹） */
export async function setAutostart(enabled) {
  if (!fs.existsSync(STARTUP_DIR)) {
    return { ok: false, error: '找不到开机启动项文件夹：' + STARTUP_DIR };
  }
  if (!enabled) {
    for (const f of [LNK_PATH, FALLBACK_VBS]) {
      try { fs.unlinkSync(f); } catch { /* 本来就不在 */ }
    }
    log.info('已取消开机自启。');
    return { ok: true, enabled: false };
  }
  if (!fs.existsSync(LAUNCHER)) {
    return { ok: false, error: '启动脚本不存在：' + LAUNCHER };
  }

  /*
   * 先删旧的再写。杀毒软件（火绒）和资源管理器都可能短暂占用这个 .lnk，
   * 直接覆盖会抛 UnauthorizedAccessException —— 这正是一会儿成功一会儿失败的原因。
   */
  for (const f of [LNK_PATH, FALLBACK_VBS]) {
    try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch { /* 忽略 */ }
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      await saveShortcut();
    } catch (err) {
      lastErr = err;
    }
    // 不看 PowerShell 的退出码，直接回读文件确认——它报错但文件其实写成功过
    if (autostartInfo().method === 'lnk') {
      log.success('已设置开机自启（登录时静默启动到托盘）。');
      return { ok: true, enabled: true, method: 'lnk', lnk: LNK_PATH };
    }
    await new Promise((r) => setTimeout(r, 400 * attempt));
  }

  // 兜底：快捷方式写不进去，就往启动项文件夹放一个 vbs，登录时一样会被执行
  try {
    const body = 'Set sh = CreateObject("WScript.Shell")\r\n'
      + `sh.Run "${WSCRIPT_EXE} ""${LAUNCHER}""", 0, False\r\n`;
    // 必须带 BOM：无 BOM 的 UTF-16 会被 WSH 当成 ANSI 读，中文路径直接乱码
    fs.writeFileSync(FALLBACK_VBS, '\uFEFF' + body, 'utf16le');
    if (fs.existsSync(FALLBACK_VBS)) {
      log.warn('快捷方式写不进去（' + (lastErr?.message || '未知原因') + '），已改用启动项脚本注册开机自启。');
      return { ok: true, enabled: true, method: 'vbs', lnk: FALLBACK_VBS };
    }
  } catch (err) {
    lastErr = err;
  }

  log.error('注册开机自启失败：' + (lastErr?.message || '未知原因'));
  return { ok: false, error: lastErr?.message || '未知原因' };
}

export async function quitApp() {
  await stopTray();
}
