/**
 * 实时热榜聚合：百度 / 今日头条 / 知乎。
 *
 * 为什么需要它：
 *   原来搜索词只有两个来源——内置的 51 个话题（配 12 个后缀）+ 必应首页那 6 条热榜。
 *   于是同一天里 7 个账号不但词库一样，连「第 0、2、4 条都搜那 6 个热榜词、顺序都一样」。
 *   多个账号在同一 IP 上、同一秒附近、搜同样的词，是风控最容易看到的关联特征。
 *
 *   这里改成每次执行时从几家公开热榜现抓一批真实热词（纯 Node fetch，不占浏览器），
 *   再按账号打乱、撒在靠前的位置——词更真实，账号之间也不再重合。
 *
 * 设计取舍：
 *   - 只取标题，不进页面，失败就少一个来源，不重试、不阻塞任务；
 *   - 结果缓存 10 分钟，同一轮里多个账号共用一次抓取，但**每个账号的打乱顺序不同**；
 *   - 命中「负面/敏感」词的条目直接丢弃，避免账号去搜灾难、色情、时政一类内容。
 */
import { log } from './logger.js';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
  + '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const CACHE_MS = 10 * 60 * 1000;

/** 换掉这些词：搜灾难/色情/时政既不像正常人，也容易把账号搞脏 */
const BLOCKLIST = new RegExp([
  // 灾难、案件、伤亡
  '死|身亡|遇难|尸体|遗体|枪击|凶杀|命案|火灾|爆炸|车祸|溺亡|坠亡|强奸|性侵|色情|裸|自杀|跳楼|虐',
  // 时政、军事、外交（这类词搜出来对账号没有任何好处）
  '习近平|总书记|政治局|中央委员|纪委|巡视组|军委|解放军|军演|国防部|外交部|台独|港独|六四|法轮|达赖|涉台|台海|制裁|落马|双规|反腐',
  '治党|党建|党内|党委|党中央|党员|歼|导弹|航母|军区|部队|上将|少将|中方回应|特朗普|白宫|美方',
  // 八卦与灰色产业
  '婚外情|出轨|绯闻|嫖|毒品|传销|赌博|博彩',
].join('|'));

/** 抓取结果缓存（内存，进程级） */
let cache = { at: 0, list: [] };

function normalize(t) {
  return String(t || '')
    .replace(/\s+/g, ' ')
    // 各种书名号/引号/直角引号都去掉：真人搜索不会敲这些
    .replace(/[《》"“”'‘’「」『』【】〔〕]/g, '')
    .trim();
}

/**
 * 把热榜标题变成「像人会在搜索框里敲的词」。
 * 热榜标题常带序号前缀、话题井号、超长疑问句，直接当搜索词很别扭。
 */
function toQuery(raw) {
  let t = normalize(raw);
  t = t.replace(/^[#＃·•\-—\d．.、\s]+/, '');   // 序号 / 井号 / 圆点
  t = t.replace(/[#＃]/g, '');
  t = t.replace(/[?？!！,，。.、~～|｜:：;；]+$/g, '');
  if (!t) return null;

  // 太长的话题（知乎常见）取第一个完整分句，再截断，避免出现「半句话」当搜索词
  if (t.length > 28) {
    const parts = t.split(/[，。？！,?!；;]/).map((s) => s.trim()).filter((s) => s.length >= 6);
    if (!parts.length) return null;
    t = parts[0].slice(0, 28);
  }
  if (t.length < 6 || t.length > 32) return null;
  if (!/[\u4e00-\u9fa5]/.test(t)) return null;  // 纯英文/纯数字不要
  if (BLOCKLIST.test(t)) return null;
  return t;
}

async function getText(url, signal) {
  const r = await fetch(url, {
    signal,
    headers: {
      'user-agent': UA,
      'accept-language': 'zh-CN,zh;q=0.9',
      accept: 'text/html,application/json;q=0.9,*/*;q=0.8',
    },
  });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.text();
}

const SOURCES = {
  baidu: {
    label: '百度',
    async fetch(signal) {
      const html = await getText('https://top.baidu.com/board?tab=realtime', signal);
      return [...html.matchAll(/class="c-single-text-ellipsis"[^>]*>([^<]{4,60})</g)].map((m) => m[1]);
    },
  },
  toutiao: {
    label: '头条',
    async fetch(signal) {
      const txt = await getText('https://www.toutiao.com/hot-event/hot-board/?origin=toutiao_pc', signal);
      const j = JSON.parse(txt);
      return (j.data || []).map((x) => x.Title);
    },
  },
  zhihu: {
    label: '知乎',
    async fetch(signal) {
      const txt = await getText('https://api.zhihu.com/topstory/hot-list?limit=50', signal);
      const j = JSON.parse(txt);
      return (j.data || []).map((x) => (x.target && x.target.title) || '');
    },
  },
};

const DEFAULT_SOURCES = ['baidu', 'toutiao', 'zhihu'];

/**
 * 抓一批实时热词。
 * @param {{ limit?: number, sources?: string[], timeout?: number, force?: boolean }} opts
 * @returns {Promise<string[]>} 已清洗、已去重的搜索词
 */
export async function fetchHotTitles(opts = {}) {
  const limit = opts.limit || 40;
  const timeout = opts.timeout || 7000;
  const want = (Array.isArray(opts.sources) && opts.sources.length ? opts.sources : DEFAULT_SOURCES)
    .filter((k) => SOURCES[k]);

  if (!opts.force && cache.list.length && Date.now() - cache.at < CACHE_MS) {
    return cache.list.slice(0, limit);
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeout);

  const settled = await Promise.allSettled(want.map((k) => SOURCES[k].fetch(ctrl.signal)));
  clearTimeout(timer);

  // 逐源清洗，再轮转合并：保证每家都有机会进入前面的位置，而不是被第一家占满
  const perSource = [];
  const stats = [];
  settled.forEach((r, i) => {
    const key = want[i];
    if (r.status !== 'fulfilled') {
      stats.push(`${SOURCES[key].label} 失败`);
      perSource.push([]);
      return;
    }
    const cleaned = [...new Set((r.value || []).map(toQuery).filter(Boolean))];
    stats.push(`${SOURCES[key].label} ${cleaned.length}`);
    perSource.push(cleaned);
  });

  const merged = [];
  const seen = new Set();
  let added = true;
  for (let round = 0; added && merged.length < limit * 2; round++) {
    added = false;
    for (const list of perSource) {
      const q = list[round];
      if (!q) continue;
      added = true;
      if (seen.has(q)) continue;
      seen.add(q);
      merged.push(q);
    }
  }

  if (merged.length) {
    cache = { at: Date.now(), list: merged };
    log.debug(`热榜抓取：${stats.join(' / ')} -> 可用 ${merged.length} 条`);
  } else {
    log.warn(`热榜抓取全部失败（${stats.join(' / ')}），本次改用内置词库`);
  }
  return merged.slice(0, limit);
}

/** 测试用：清掉缓存 */
export function clearHotCache() {
  cache = { at: 0, list: [] };
}
