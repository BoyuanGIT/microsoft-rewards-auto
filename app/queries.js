/**
 * 搜索关键词生成：模拟真人搜索习惯
 * 使用「主题 + 修饰词」组合，并带时效性词面
 */
import fs from 'node:fs';
import { accountQueriesFile } from './paths.js';

const TOPICS = [
  '人工智能', '新能源汽车', '量子计算', '航天发射', '芯片制造', '机器学习', '大语言模型',
  'Python 编程', '前端开发', '数据库优化', '云计算', '网络安全', '开源项目', '算法面试',
  '健康饮食', '减脂食谱', '居家健身', '睡眠质量', '颈椎保养', '马拉松训练',
  '天气预报', '旅行攻略', '露营装备', '自驾路线', '民宿推荐', '签证办理',
  '电影推荐', '纪录片', '古典音乐', '摄影技巧', '咖啡豆', '家常菜做法',
  '股票基金', '个人理财', '房贷利率', '税务申报', '副业推荐',
  '考研复习', '英语口语', '编程入门', '在线课程', '读书笔记',
  '新能源汽车保养', '手机选购', '笔记本推荐', '智能家居', '耳机对比',
];

const PATTERNS = [
  '{t}',
  '{t} 是什么',
  '{t} 怎么入门',
  '{t} 最新进展',
  '{t} 2026',
  '{t} 对比 推荐',
  '{t} 常见问题',
  '{t} 教程',
  '{t} 排行榜',
  '{t} 值得买吗',
  '{t} 原理 详解',
  '{t} 有什么好处',
];

const NEWS_FALLBACK = [
  '今日热点新闻', '国内新闻头条', '科技新闻', '财经要闻', '体育赛事结果',
  '国际时事', '天气预报一周', '股市行情', '电影票房排行', '新车上市',
];

function pick(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/** 读取账号自定义词库文件（data/accounts/<id>/queries.txt），回退到全局 data/queries.txt */
function loadCustomFile(accountId) {
  const candidates = [];
  if (accountId) candidates.push(accountQueriesFile(accountId));
  candidates.push(new URL('../data/queries.txt', import.meta.url));

  for (const file of candidates) {
    try {
      if (fs.existsSync(file)) {
        const lines = fs.readFileSync(file, 'utf8')
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter((l) => l && !l.startsWith('#'));
        if (lines.length) return lines;
      }
    } catch { /* 继续尝试下一个 */ }
  }
  return null;
}

/**
 * 生成 n 个不重复的搜索词
 * @param {number} n
 * @param {object} opts { querySource, customQueries, accountId }
 */
export function generateQueries(n, opts = {}) {
  const { querySource = 'mixed', customQueries = [], accountId = null } = opts;
  const out = [];
  const seen = new Set();

  if (querySource === 'custom') {
    const pool = customQueries.length ? customQueries : (loadCustomFile(accountId) || []);
    for (let i = 0; i < n; i++) {
      const base = pool.length ? pool[i % pool.length] : `搜索 ${i + 1}`;
      let q = base;
      let guard = 0;
      while (seen.has(q) && guard++ < 20) q = `${base} ${pick(['教程', '推荐', '2026', '最新', '方法'])}`;
      seen.add(q);
      out.push(q);
    }
    return out;
  }

  if (querySource === 'news') {
    for (let i = 0; i < n; i++) out.push(pick(NEWS_FALLBACK));
    return [...new Set(out)].slice(0, n);
  }

  let guard = 0;
  while (out.length < n && guard++ < n * 30) {
    const topic = pick(TOPICS);
    let q = pick(PATTERNS).replace('{t}', topic);
    if (seen.has(q)) continue;
    seen.add(q);
    out.push(q);
  }
  // 兜底补足
  let i = 0;
  while (out.length < n) out.push(`热门话题 ${++i}`);
  return out;
}

/* ---------------- 打乱 / 跨账号去重 ---------------- */

export function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** 记录「今天各账号搜过哪些词」，用于跨账号去重 */
const RECENT_FILE = new URL('../data/query-recent.json', import.meta.url);

function dateKey(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function readRecent() {
  try {
    const j = JSON.parse(fs.readFileSync(RECENT_FILE, 'utf8'));
    return j && typeof j === 'object' ? j : {};
  } catch {
    return {};
  }
}

function writeRecent(obj) {
  try {
    const keep = new Set([dateKey(), dateKey(new Date(Date.now() - 86400000))]);
    for (const k of Object.keys(obj)) if (!keep.has(k)) delete obj[k];
    fs.writeFileSync(RECENT_FILE, JSON.stringify(obj), 'utf8');
  } catch { /* 记录失败不影响搜索 */ }
}

/** 同一天内、其它账号已经用过的词 */
function usedByOthers(accountId) {
  const all = readRecent()[dateKey()] || {};
  const set = new Set();
  for (const [id, list] of Object.entries(all)) {
    if (id === (accountId || '_')) continue;
    for (const q of list || []) set.add(q);
  }
  return set;
}

export function recordQueries(accountId, list) {
  if (!list || !list.length) return;
  const obj = readRecent();
  const key = dateKey();
  obj[key] = obj[key] || {};
  const mine = new Set(obj[key][accountId || '_'] || []);
  for (const q of list) mine.add(q);
  obj[key][accountId || '_'] = [...mine].slice(-400);
  writeRecent(obj);
}

/**
 * 生成一次执行的完整搜索顺序。
 *
 * 三个要解决的问题：
 *   1. 原来热榜词在固定位置（第 0、2、4…）循环，每个账号一模一样 -> 现在按账号打乱、
 *      随机撒在靠前的位置；
 *   2. 同一个词在一次执行里被重复搜（`i % pool.length` 循环取）-> 现在不重复；
 *   3. 多账号同一天搜同一批词 -> 现在避开其它账号今天用过的词（词不够时才回退复用）。
 *
 * @param {{ target:number, hot?:string[], generated?:string[], accountId?:string|null }} o
 */
export function planQueries(o) {
  const target = Math.max(0, Number(o.target) || 0);
  const accountId = o.accountId || null;
  const others = usedByOthers(accountId);

  const taken = new Set();
  const pickFresh = (pool) => {
    const used = [];
    const rest = [];
    for (const q of shuffle(pool)) {
      if (!q || taken.has(q)) continue;
      (others.has(q) ? rest : used).push(q);
    }
    return { fresh: used, reused: rest };
  };

  // 热榜词：默认最多用三成多，且优先挑别人没用过的（words 全用热榜时传 hotRatio: 1）
  const ratio = typeof o.hotRatio === 'number' ? o.hotRatio : 0.35;
  const hotPick = pickFresh(o.hot || []);
  const hotWanted = Math.min(hotPick.fresh.length + hotPick.reused.length,
    Math.max(3, Math.round(target * ratio)));
  const hotList = [...hotPick.fresh, ...hotPick.reused].slice(0, hotWanted);

  // 词库词：先挑别人没用过的，不够再复用
  const genPick = pickFresh(o.generated || []);
  const genPool = [...genPick.fresh, ...genPick.reused];

  // 把热榜词撒在随机位置（偏靠前，像真人先看热点再慢慢搜）
  const slots = new Set();
  const hotVecinity = Math.max(1, Math.min(target, Math.ceil(target * 0.6)));
  let guard = 0;
  while (slots.size < hotList.length && guard++ < 500) {
    const span = Math.min(target, hotVecinity + 3);
    slots.add(Math.floor(Math.random() * span));
  }

  const plan = [];
  let hi = 0;
  let gi = 0;
  for (let i = 0; i < target; i++) {
    if (slots.has(i) && hi < hotList.length) {
      const q = hotList[hi++];
      if (!taken.has(q)) { taken.add(q); plan.push(q); continue; }
    }
    while (gi < genPool.length && taken.has(genPool[gi])) gi++;
    if (gi < genPool.length) {
      const q = genPool[gi++];
      taken.add(q);
      plan.push(q);
    } else if (hi < hotList.length) {
      const q = hotList[hi++];
      if (!taken.has(q)) { taken.add(q); plan.push(q); }
    }
  }

  // 还是不够（词库太小）：用带后缀的变体补齐，仍保证不重样
  let n = 1;
  while (plan.length < target) {
    const base = (o.generated || [])[plan.length % Math.max(1, (o.generated || []).length)] || '今日热点';
    const q = `${base} ${pick(['最新', '2026', '相关消息', '怎么样', '推荐'])}`.trim();
    if (!taken.has(q)) { taken.add(q); plan.push(q); }
    else plan.push(`${q} ${n++}`);
  }

  recordQueries(accountId, plan);
  return plan;
}

/** 中文数字转阿拉伯，用于解析 "搜索: 3/5" 这类文本（本地化容错） */
export function parseProgress(text) {
  const m = String(text || '').match(/(\d+)\s*\/\s*(\d+)/);
  if (!m) return null;
  return { current: Number(m[1]), total: Number(m[2]) };
}
