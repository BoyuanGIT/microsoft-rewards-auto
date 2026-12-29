/**
 * 任务标题匹配（纯函数，无 IO）
 *
 * 为什么单独一个模块：判定层（day.js）要保持是纯函数，而「永不执行」这份清单
 * 存在 settings.json 里。纯函数只接收数组、不读文件，所以匹配逻辑必须能独立引用。
 * 归一化规则与 progress.titleKey 完全一致 —— 只写一份，避免两边漂移
 * （一边去标点一边不去，就会出现「界面上点了永不执行、执行时没跳过」）。
 */

/** 标题归一化：忽略空格/标点/大小写差异 */
export function taskKey(title) {
  return String(title || '')
    .replace(/[\s\u3000]+/g, '')
    .replace(/[·:：,，。.、!！?？'"“”‘’()（）\[\]【】<>《》+\-—_/\\|]/g, '')
    .toLowerCase()
    .slice(0, 80);
}

/** 两个标题是否指同一张卡（完全一致，或长标题包含短标题） */
export function sameTask(a, b) {
  const ka = taskKey(a);
  const kb = taskKey(b);
  if (!ka || !kb) return false;
  if (ka === kb) return true;
  if (ka.length < 6 || kb.length < 6) return false;
  return ka.includes(kb) || kb.includes(ka);
}

/**
 * 标题是否命中「永不执行」清单
 * @param {string} title 任务标题
 * @param {Array<{key?:string,title?:string}>|string[]} skips 清单项（存的是归一化 key）
 */
export function matchesSkip(title, skips) {
  if (!title || !Array.isArray(skips) || !skips.length) return false;
  const k = taskKey(title);
  if (!k) return false;
  for (const s of skips) {
    const raw = typeof s === 'string' ? s : (s && (s.key || s.title));
    const sk = taskKey(raw);
    if (!sk) continue;
    if (sk === k) return true;
    if (k.length >= 6 && sk.length >= 6 && (k.includes(sk) || sk.includes(k))) return true;
  }
  return false;
}

/** 从清单里找命中项（用于界面显示「已跳过」并给出撤销用的 key） */
export function findSkip(title, skips) {
  if (!Array.isArray(skips)) return null;
  for (const s of skips) {
    const item = typeof s === 'string' ? { key: s, title: s } : s;
    if (matchesSkip(title, [item])) return item;
  }
  return null;
}
