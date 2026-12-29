/**
 * 配置管理：全局默认设置 + 账号列表 + 账号级覆盖
 *
 * data/settings.json
 * {
 *   application: { autopilot, browser, search, tasks, server, tray, advanced },
 *   accounts: [
 *     { id, label, emailHint, enabled, createdAt,
 *       overrides: { search: {...}, tasks: {...}, browser: {...} } }
 *   ]
 * }
 *
 * 新账号会继承当时的全局设置作为自身初始值，之后各自独立修改。
 */
import fs from 'node:fs';
import {
  DATA_DIR, SETTINGS_FILE, LEGACY_CONFIG_FILE, ACCOUNTS_DIR,
  ensureDirs, accountDir, sanitizeId,
} from './paths.js';

/* ---------------- 默认值 ---------------- */

export const DEFAULT_APPLICATION = {
  browser: {
    kind: 'msedge',             // msedge | chrome | chromium
    headless: true,             // 无窗口运行（推荐）
    executablePath: '',         // 留空自动探测
    locale: 'zh-CN',
    market: 'zh-CN',
    timeoutMs: 45000,
  },
  search: {
    enabled: true,
    autoFillToCap: true,        // 自动刷到积分不再增长为止
    maxSearches: 40,            // 安全上限
    /*
     * 搜索间隔：8~15 秒。
     *
     * 原来的 2.5~7 秒跑得太密：日志里常见「搜了 24 次只计入 54 分」，
     * 而隔几小时再搜一次立刻到账 —— 说明密集搜索会被限速，白搜还把
     * 单轮时间拖长。放慢到真人节奏后，同样的额度能一次拿满，反而更快结束。
     */
    minDelayMs: 8000,
    maxDelayMs: 15000,
    stopAfterNoGain: 3,         // 连续 N 次不增长即判定刷满
    /*
     * 以「积分明细」的差额为依据的补搜：
     *   跑完还差几分（常见于入账延迟）→ 等一下 → 差额还在就再补一轮。
     * 这比「积分不涨就停」可靠：明细是微软自己算的「今天已得 / 上限」。
     */
    refillRounds: 2,            // 一天内最多补搜几轮（含第一轮）
    refillSettleMs: 40000,      // 发现差额后等多久再补（给延迟入账留时间）
    settleMs: 45000,            // 收尾复核：差着时等多久再读一次明细
    verifyPoints: true,
    readNews: true,
    querySource: 'mixed',       // mixed | news | custom
    customQueries: [],
    mobileMode: false,          // 用移动端 UA 执行搜索（覆盖移动端搜索额度）
  },
  tasks: {
    enabled: true,
    doDailySet: true,           // 完成「每日活动」里的搜索类任务
    doDailyTasks: true,         // 完成积分赚取页的「日常任务」区（#moreactivities）
    doQuests: true,             // 完成积分赚取页的「拼图任务」（punchcard）
    claimPoints: true,          // 自动领取「可领取」积分
    visitEarnPage: true,        // 访问积分赚取页
    doQuizzes: false,           // 尝试每日测验（实验性）
    checkMobileApp: true,       // 检测「移动应用签到」状态并明确提示
  },
  server: { host: '127.0.0.1', port: 8787, openOnStart: true },
  tray: { enabled: true, autostart: true, minimizeToTray: true },
  /*
   * 自动补跑：不依赖固定时刻，只要软件在跑、有网、某账号今天没做完，
   * 就继续把它做完（能自动做的部分）。这是唯一的自动执行路径。
   */
  autopilot: {
    enabled: true,            // 总开关
    quiet: true,              // 静默：启动时不自动打开控制台页面
    checkMinutes: 15,         // 巡检间隔：多久看一次「有没有没做完的账号」
    retryMinutes: 40,         // 同一账号两次尝试之间至少隔多久（给微软侧入账留时间）
    verifyMinutes: 15,        // 「标为完成但搜索未核验」的账号，复核间隔（比整轮补跑短）
    maxAttemptsPerDay: 3,     // 每账号每天最多自动尝试次数，防止无限重跑
    requireNetwork: true,     // 开跑前先探一次网，没网就等下次
    notify: true,             // 结束时弹系统通知
    notifyOnComplete: true,   // 全部完成也提醒一次（只提醒一次/天）
  },
  advanced: {
    logRetentionDays: 14,
    keepBrowserOpen: false,
    screenshotOnError: true,
    debug: false,
  },
};

export const DEFAULT_ACCOUNT_OVERRIDES = {
  search: { enabled: true, maxSearches: 40, mobileMode: false, querySource: 'mixed', customQueries: [] },
  tasks: { enabled: true, doDailySet: true, doDailyTasks: true, doQuests: true, claimPoints: true, visitEarnPage: true, doQuizzes: false, checkMobileApp: true },
  browser: { kind: 'msedge', headless: true, executablePath: '' },
};

/* ---------------- 工具 ---------------- */

function deepMerge(base, override) {
  if (override === null || override === undefined) return base;
  if (Array.isArray(base) || Array.isArray(override)) return override;
  if (typeof base !== 'object' || typeof override !== 'object') return override;
  const out = { ...base };
  for (const [k, v] of Object.entries(override)) {
    out[k] = k in base ? deepMerge(base[k], v) : v;
  }
  return out;
}

/** 生成不重复的账号 id（同时避让磁盘上已存在的目录，避免相互覆盖） */
function newAccountId(existing = []) {
  const used = new Set(existing.map((a) => a.id));
  try {
    for (const d of fs.readdirSync(ACCOUNTS_DIR)) used.add(d);
  } catch { /* 目录不存在时忽略 */ }
  let i = 1;
  while (used.has(`acc-${i}`)) i += 1;
  return `acc-${i}`;
}

/* ---------------- 账号规范化 ---------------- */

export function normalizeAccount(a) {
  return {
    id: sanitizeId(a.id) || 'acc-1',
    label: a.label || a.emailHint || a.id || '未命名账号',
    emailHint: a.emailHint || '',
    enabled: a.enabled !== false,
    createdAt: a.createdAt || new Date().toISOString(),
    overrides: {
      search: { ...(a.overrides?.search && typeof a.overrides.search === 'object' ? a.overrides.search : {}) },
      tasks: { ...(a.overrides?.tasks && typeof a.overrides.tasks === 'object' ? a.overrides.tasks : {}) },
      // 缺省项继承全局 browser，不能在这里用写死的 msedge 兜底
      browser: { ...(a.overrides?.browser || {}) },
    },
  };
}

/* ---------------- 读写 ---------------- */

export function defaultSettings() {
  return { application: structuredClone(DEFAULT_APPLICATION), accounts: [] };
}

/** 只保留当前版本认识的全局设置项；旧版 settings.json 里的 schedule 等字段直接丢弃 */
export function normalizeApplication(source) {
  const app = deepMerge(DEFAULT_APPLICATION, source || {});
  for (const key of Object.keys(app)) {
    if (!(key in DEFAULT_APPLICATION)) delete app[key];
  }
  return app;
}

/**
 * 读取 settings.json；不存在但存在旧版 config.json 时自动迁移。
 */
export function loadSettings() {
  ensureDirs();
  try {
    if (fs.existsSync(SETTINGS_FILE)) {
      const raw = JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8'));
      return {
        application: normalizeApplication(raw.application),
        accounts: (Array.isArray(raw.accounts) ? raw.accounts : []).map(normalizeAccount),
      };
    }
  } catch (err) {
    console.error('[config] settings.json 读取失败：', err.message);
  }

  const migrated = defaultSettings();
  if (fs.existsSync(LEGACY_CONFIG_FILE)) {
    try {
      const legacy = JSON.parse(fs.readFileSync(LEGACY_CONFIG_FILE, 'utf8'));
      migrated.application = normalizeApplication(legacy);
      console.log('[config] 检测到旧版 config.json，已迁移为全局设置。');
    } catch { /* 忽略损坏的旧配置 */ }
  }
  migrated.accounts.push(
    normalizeAccount({
      id: 'acc-1',
      label: '主账号',
      overrides: {
        search: {
          enabled: migrated.application.search.enabled,
          maxSearches: migrated.application.search.maxSearches,
          mobileMode: migrated.application.search.mobileMode,
          querySource: migrated.application.search.querySource,
          customQueries: migrated.application.search.customQueries,
        },
        tasks: { ...migrated.application.tasks, doQuizzes: migrated.application.tasks.doQuizzes },
        browser: {
          kind: migrated.application.browser.kind,
          headless: migrated.application.browser.headless,
          executablePath: migrated.application.browser.executablePath,
        },
      },
    }),
  );
  return migrated;
}

export function saveSettings(settings) {
  const clean = {
    application: normalizeApplication(settings.application),
    accounts: (settings.accounts || []).map(normalizeAccount),
  };
  ensureDirs();
  fs.writeFileSync(SETTINGS_FILE, JSON.stringify(clean, null, 2), 'utf8');
  return clean;
}

/** 生成一个新账号对象（继承当前全局设置） */
export function createAccountObject(existingAccounts = [], extra = {}) {
  const app = loadSettings().application;
  return normalizeAccount({
    id: newAccountId(existingAccounts),
    label: extra.label || '新账号',
    emailHint: extra.emailHint || '',
    enabled: true,
    createdAt: new Date().toISOString(),
    overrides: {
      search: {
        enabled: app.search.enabled,
        maxSearches: app.search.maxSearches,
        mobileMode: app.search.mobileMode,
        querySource: app.search.querySource,
        customQueries: app.search.customQueries,
      },
      tasks: { ...app.tasks },
      browser: {
        kind: app.browser.kind,
        headless: app.browser.headless,
        executablePath: app.browser.executablePath,
      },
    },
  });
}

/* ---------------- 账号操作 ---------------- */

export function getAccounts() {
  return loadSettings().accounts;
}

export function getAccount(id) {
  const accounts = getAccounts();
  if (!id) return accounts.find((a) => a.enabled !== false) || accounts[0] || null;
  return accounts.find((a) => a.id === id) || null;
}

export function addAccount(extra = {}) {
  const settings = loadSettings();
  const acc = createAccountObject(settings.accounts, extra);
  settings.accounts.push(acc);
  saveSettings(settings);
  ensureDirs(acc.id);
  return acc;
}

export function updateAccount(id, patch, { replaceOverrides = false } = {}) {
  const settings = loadSettings();
  const idx = settings.accounts.findIndex((a) => a.id === id);
  if (idx < 0) return null;
  let merged = deepMerge(settings.accounts[idx], patch || {});
  if (replaceOverrides && patch && patch.overrides && typeof patch.overrides === 'object') {
    const cleanOverrides = {};
    for (const sec of ['search', 'tasks', 'browser']) {
      const sub = patch.overrides[sec];
      if (sub && typeof sub === 'object' && !Array.isArray(sub) && Object.keys(sub).length) {
        cleanOverrides[sec] = { ...sub };
      }
    }
    merged = { ...merged, overrides: cleanOverrides };
  }
  settings.accounts[idx] = normalizeAccount(merged);
  saveSettings(settings);
  return settings.accounts[idx];
}

/** 撤销软删除：仅当账号目录仍保留在磁盘上时把账号加回列表 */
export function restoreAccount(savedAcc) {
  if (!savedAcc || !savedAcc.id || !sanitizeId(savedAcc.id)) {
    throw new Error('缺少有效的账号信息，无法恢复');
  }
  const settings = loadSettings();
  const existing = settings.accounts.find((a) => a.id === savedAcc.id);
  if (existing) return existing;
  if (!fs.existsSync(accountDir(savedAcc.id))) {
    throw new Error('该账号的本地数据目录已被删除，无法直接恢复；请重新添加账号并登录');
  }
  settings.accounts.push(normalizeAccount(savedAcc));
  saveSettings(settings);
  return settings.accounts[settings.accounts.length - 1];
}

export function removeAccount(id, { deleteData = false } = {}) {
  const settings = loadSettings();
  settings.accounts = settings.accounts.filter((a) => a.id !== id);
  saveSettings(settings);
  if (deleteData) {
    try { fs.rmSync(accountDir(id), { recursive: true, force: true }); } catch { /* 忽略 */ }
  }
  return true;
}

/** 保存某账号的局部覆盖 */
export function saveAccountOverrides(accountId, patch) {
  const settings = loadSettings();
  const idx = settings.accounts.findIndex((a) => a.id === accountId);
  if (idx < 0) return null;
  const cur = settings.accounts[idx];
  const next = deepMerge(cur, patch || {});
  // 顶层字段（label/emailHint/enabled）直接生效
  if (patch && patch.label !== undefined) next.label = patch.label;
  if (patch && patch.emailHint !== undefined) next.emailHint = patch.emailHint;
  if (patch && patch.enabled !== undefined) next.enabled = patch.enabled;
  settings.accounts[idx] = normalizeAccount(next);
  saveSettings(settings);
  return settings.accounts[idx];
}

/** 全局默认设置的读写 */
export function saveApplication(patch) {
  const settings = loadSettings();
  const prevBrowser = deepMerge(DEFAULT_APPLICATION.browser, settings.application.browser || {});
  settings.application = normalizeApplication(deepMerge(settings.application, patch));
  if (patch && patch.browser) {
    // 账号级 browser 与旧全局一致 = 跟随全局的账号，随全局一起改；单独改过的账号保留
    const keys = ['kind', 'headless', 'executablePath'];
    const same = (a, b) => keys.every((k) => (a[k] ?? '') === (b[k] ?? ''));
    for (const acc of settings.accounts) {
      const ov = acc.overrides && acc.overrides.browser;
      if (ov && keys.some((k) => k in ov) && same(ov, prevBrowser)) {
        acc.overrides.browser = { ...settings.application.browser };
      }
    }
  }
  saveSettings(settings);
  return settings.application;
}

/* ---------------- 生效配置 ---------------- */

/**
 * 计算某账号的最终生效配置（全局 + 账号覆盖）
 * 返回扁平结构，便于现有代码直接使用 cfg.search / cfg.tasks ...
 */
export function resolveAccountConfig(accountId) {
  const settings = loadSettings();
  const acc = settings.accounts.find((a) => a.id === accountId) || settings.accounts[0] || null;
  const app = settings.application;
  const ov = acc?.overrides || {};

  return {
    account: acc,
    application: app,
    browser: deepMerge(app.browser, ov.browser || {}),
    search: deepMerge(app.search, ov.search || {}),
    tasks: deepMerge(app.tasks, ov.tasks || {}),
    server: { ...app.server },
    tray: { ...app.tray },
    advanced: { ...app.advanced },
  };
}

/** 当前默认账号（供无账号上下文的调用点使用） */
let currentAccountId = null;
export function setCurrentAccount(id) {
  currentAccountId = id;
}
export function getCurrentAccountId() {
  return currentAccountId;
}

/** 兼容旧调用：按账号解析配置 */
export function loadConfig(accountId = null) {
  const accounts = getAccounts();
  const id = accountId || currentAccountId || accounts.find((a) => a.enabled !== false)?.id || accounts[0]?.id;
  return resolveAccountConfig(id);
}

/** 兼容旧调用：保存全局应用设置 */
export function saveConfig(cfg) {
  const patch = {};
  for (const k of ['browser', 'search', 'tasks', 'server', 'tray', 'advanced', 'autopilot']) {
    if (cfg && cfg[k]) patch[k] = cfg[k];
  }
  return saveApplication(patch);
}

export function updateConfig(patch) {
  return saveApplication(patch);
}

export const DEFAULT_CONFIG = DEFAULT_APPLICATION;
export { DATA_DIR };
