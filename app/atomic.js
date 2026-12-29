/**
 * 原子写：先写临时文件、fsync、再 rename 覆盖。
 *
 * 为什么需要：state.json 现在有 100~180 KB（含快照与历史），而一次执行里
 * 「记一项任务完成」「记一个阶段」都会整体重写一遍。直接 writeFileSync 覆盖时，
 * 如果正好掉电 / 进程被杀 / 磁盘写满，留下的就是半截 JSON —— 读的时候被 catch
 * 吞掉，回落成默认值，于是「今天已经做完」的标记凭空消失。
 * 对抽奖类站点这不是小事：重跑一次就是多余的风控暴露。
 *
 * rename 在同一分区上是原子的（Windows 上 Node 用 MoveFileEx + REPLACE_EXISTING），
 * 所以要么是旧文件、要么是新文件，不会出现第三种状态。
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string} file 目标文件
 * @param {string|object} data 字符串按原文写入，其它按 JSON 序列化
 * @returns {boolean} 是否写入成功
 */
export function writeJsonAtomic(file, data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true });

  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${Date.now().toString(36)}.tmp`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'w');
    fs.writeFileSync(fd, text, 'utf8');
    // fsync 之后 rename，保证 rename 完成时内容已经落盘（NTFS 上也更稳）
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, file);
    return true;
  } catch {
    if (fd != null) {
      try { fs.closeSync(fd); } catch { /* 忽略 */ }
    }
    try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
    return false;
  }
}
