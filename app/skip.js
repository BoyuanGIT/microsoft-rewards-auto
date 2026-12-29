/**
 * 「永不执行的任务」清单（全局，对所有账号生效）
 *
 * 为什么是全局而不是按账号：
 *   这类任务（「使用搜索栏赚取 100 积分」「邀请好友」「需桌面奖励应用」）是微软
 *   按活动批量发给一批账号的，同一张卡在 8 个账号上都会出现。按账号各配一遍，
 *   用户得点 8 次、忘一个就漏一个。所以清单只存一份，存在
 *   settings.json → application.tasks.skipTasks，所有账号共用。
 *
 * 存的是归一化 key（不是原始标题）：标题里的标点/空格/积分数字会随活动微调，
 * 归一化后同一张卡换一个字面写法仍然能命中。原始标题留着给界面显示。
 */
import { loadSettings, saveApplication } from './config.js';
import { taskKey, matchesSkip, findSkip } from './taskmatch.js';

const MAX_ITEMS = 200;

/** 读清单（数组，可能为空） */
export function listSkips() {
  const t = loadSettings().application.tasks || {};
  const list = Array.isArray(t.skipTasks) ? t.skipTasks : [];
  return list
    .map((x) => (typeof x === 'string' ? { key: taskKey(x), title: x } : x))
    .filter((x) => x && x.key);
}

/** 写清单（内部用，做一次去重 + 上限裁剪） */
function writeSkips(list) {
  const seen = new Set();
  const out = [];
  for (const x of list) {
    if (!x || !x.key || seen.has(x.key)) continue;
    seen.add(x.key);
    out.push({
      key: x.key,
      title: String(x.title || x.key).slice(0, 120),
      points: Number.isFinite(Number(x.points)) && Number(x.points) > 0 ? Number(x.points) : null,
      at: x.at || new Date().toISOString(),
    });
  }
  saveApplication({ tasks: { skipTasks: out.slice(-MAX_ITEMS) } });
  return out;
}

/**
 * 加入清单。已存在（含近似同名）则不重复添加。
 * @returns {{ok:boolean, added:boolean, item:object|null, list:Array}}
 */
export function addSkip({ title, points } = {}) {
  const raw = String(title || '').trim();
  if (!raw) return { ok: false, added: false, item: null, list: listSkips() };
  const list = listSkips();
  const hit = findSkip(raw, list);
  if (hit) return { ok: true, added: false, item: hit, list };
  const item = { key: taskKey(raw), title: raw.slice(0, 120), points: points ?? null, at: new Date().toISOString() };
  return { ok: true, added: true, item, list: writeSkips([...list, item]) };
}

/** 按 key 移除 */
export function removeSkip(key) {
  const k = taskKey(key);
  const list = listSkips();
  const next = list.filter((x) => x.key !== k && taskKey(x.title) !== k);
  const removed = next.length !== list.length;
  return { ok: true, removed, list: removed ? writeSkips(next) : list };
}

/** 清空 */
export function clearSkips() {
  return { ok: true, list: writeSkips([]) };
}

/** 某个标题是否在清单里 */
export function isSkipped(title) {
  return matchesSkip(title, listSkips());
}

/** 给 day.js 的判定用：直接传 cfg.tasks.skipTasks 即可，这里只是取当前值 */
export function skipTitles() {
  return listSkips();
}
