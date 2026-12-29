/**
 * 本地缓存（可清理数据）统计与清理
 *
 * 这三类东西只会越长越大，且删掉不影响功能：
 *   logs         按天写的运行日志（data/logs/*.log）
 *   screenshots  失败时的页面截图（data/accounts/<id>/screenshots）
 *   history      每个账号的逐次执行记录（state.json 里的 history 数组）
 *
 * 刻意不包含：登录态（删了要重新登录）、设置（删了配置全没）、备份 zip
 * （那是用户自己存的东西，不该被一键清掉）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { LOG_DIR, accountShotDir, accountStateFile } from './paths.js';
import { getAccounts } from './config.js';
import { loadState, saveState } from './store.js';
import { log, clearLogs as clearLoggerLogs } from './logger.js';

/** 清空全部账号的历史执行记录（保留 status === 'running' 的进行中记录），同步 store 内存缓存并原子落盘 */
export function clearHistory() {
  let removed = 0;
  let remaining = 0;
  for (const a of getAccounts()) {
    const st = loadState(a.id);
    const hist = Array.isArray(st.history) ? st.history : [];
    const keep = hist.filter((h) => h && h.status === 'running');
    if (keep.length !== hist.length) {
      removed += hist.length - keep.length;
      saveState(a.id, { history: keep });
    }
    remaining += keep.length;
  }
  return { removed, remaining, keptRunning: remaining };
}

function listFiles(dir, filter = null) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    if (e.isDirectory()) { out.push(...listFiles(abs, filter)); continue; }
    if (!e.isFile()) continue;
    if (filter && !filter(e.name)) continue;
    try { out.push({ abs, size: fs.statSync(abs).size }); } catch { /* 忽略 */ }
  }
  return out;
}

/** 今天的日志文件：清理时保留它（正在写） */
function todayLogFile() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.log`;
}

/** 统计可清理内容的体积与条数 */
export function scanStorage() {
  const accounts = getAccounts();
  const today = todayLogFile();

  const logFiles = listFiles(LOG_DIR, (n) => n.endsWith('.log'));
  const oldLogs = logFiles.filter((f) => path.basename(f.abs) !== today);

  const shots = [];
  for (const a of accounts) shots.push(...listFiles(accountShotDir(a.id)));

  let entries = 0;
  let historyBytes = 0;
  for (const a of accounts) {
    const st = loadState(a.id);
    const n = (st.history || []).length;
    entries += n;
    try { historyBytes += fs.statSync(accountStateFile(a.id)).size; } catch { /* 忽略 */ }
  }

  return {
    logs: {
      files: oldLogs.length,
      bytes: oldLogs.reduce((s, f) => s + f.size, 0),
      todayBytes: logFiles.filter((f) => path.basename(f.abs) === today).reduce((s, f) => s + f.size, 0),
      keep: today,
    },
    screenshots: { files: shots.length, bytes: shots.reduce((s, f) => s + f.size, 0) },
    history: { entries, accounts: accounts.length, bytes: historyBytes },
  };
}

/**
 * 清理
 * @param {string[]} targets logs | screenshots | history
 * @param {{includeToday?:boolean}} opts includeToday 时连今天的日志一起清
 * @returns {{logs:number, screenshots:number, history:number}}
 */
export function clearStorage(targets = [], opts = {}) {
  const want = new Set(targets);
  const done = { logs: 0, screenshots: 0, history: 0 };

  if (want.has('logs')) {
    done.logs = clearLoggerLogs({ includeToday: !!opts.includeToday }).deletedFiles;
  }

  if (want.has('screenshots')) {
    for (const a of getAccounts()) {
      for (const f of listFiles(accountShotDir(a.id))) {
        try { fs.unlinkSync(f.abs); done.screenshots += 1; } catch { /* 忽略 */ }
      }
    }
  }

  if (want.has('history')) {
    // 只清逐次记录，保留累计统计与进行中记录
    done.history = clearHistory().removed;
  }

  if (done.logs || done.screenshots || done.history) {
    log.info(`已清理本地缓存：日志 ${done.logs} 个文件、截图 ${done.screenshots} 张、运行记录 ${done.history} 条。`);
  }
  return done;
}
