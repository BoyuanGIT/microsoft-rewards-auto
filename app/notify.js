/**
 * Windows 桌面通知（气泡 / 通知中心）
 *
 * 为什么不用第三方库：Windows 的 toast 需要 AppUserModelID + 开始菜单快捷方式，
 * 在「绿色解压即用」的场景里注册不进去，经常静默失败。NotifyIcon 气泡走的是
 * 老接口，只要有桌面会话就一定能弹，代价是样式朴素——对「跑完了告诉我一声」够用。
 *
 * 脚本本身保持 ASCII（见 notify.ps1），中文标题/正文通过 UTF-8 json 文件传入，
 * 避免 PowerShell 5.1 把无 BOM 的 .ps1 当 ANSI 读、中文变乱码。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { APP_DIR, DATA_DIR, ensureDirs } from './paths.js';
import { log } from './logger.js';

const SCRIPT = path.join(APP_DIR, 'notify.ps1');

function pwshPath() {
  const cand = [
    path.join(process.env.SystemRoot || 'C:\\Windows', 'System32\\WindowsPowerShell\\v1.0\\powershell.exe'),
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    'powershell.exe',
  ];
  for (const c of cand) {
    try { if (c.includes('\\') && fs.existsSync(c)) return c; } catch { /* 忽略 */ }
  }
  return 'powershell.exe';
}

/** 去掉换行、压掉多余空白：气泡正文超过约 250 字会被截断 */
function tidy(text, max = 220) {
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
}

/**
 * 弹一条系统通知（不阻塞调用方）
 * @param {{title?:string, message:string, level?:'info'|'warn'|'error'}} opts
 */
export function notify({ title = 'Rewards 自动签到', message = '', level = 'info' } = {}) {
  const msg = tidy(message);
  if (!msg) return false;
  try {
    ensureDirs();
    const file = path.join(DATA_DIR, `.notify-${process.pid}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify({ title: tidy(title, 60), message: msg, level }), 'utf8');
    execFile(
      pwshPath(),
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Data', file],
      { windowsHide: true, timeout: 30000 },
      (err) => {
        if (err) log.warn('系统通知发送失败：' + String(err.message).split('\n')[0]);
        try { fs.unlinkSync(file); } catch { /* 忽略 */ }
      },
    );
    log.info(`📢 ${title}：${msg}`);
    return true;
  } catch (err) {
    log.warn('系统通知发送失败：' + err.message);
    return false;
  }
}
