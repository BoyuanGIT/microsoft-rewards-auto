/**
 * 搜索阶段纯决策函数：零浏览器 / 网络依赖，便于单测与上层复用。
 */
import { POINTS_PER_SEARCH } from './levels.js';

/**
 * 非破坏式剔除旧配置里残留的 maxSearches 字段；非普通对象原样返回。
 */
export function stripLegacySearchKeys(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj;
  const out = { ...obj };
  delete out.maxSearches;
  return out;
}

/**
 * 搜索停滞时的决策（绝不原地长等）：
 *   - 明确串号 -> abort-mismatch
 *   - 明细已满 -> stop-full
 *   - 明细未满或明细不可读 -> defer-stall（交上层穿插任务与跨账号收尾）
 */
export function decideStallAction({
  earned, cap, panelReadable, idMismatch = false, panelStall = 0,
}) {
  void panelStall;
  if (idMismatch) return { action: 'abort-mismatch', reason: 'session-mismatch' };
  if (panelReadable && cap > 0 && earned != null && earned >= cap) {
    return { action: 'stop-full' };
  }
  if (panelReadable && cap > 0 && earned != null && earned < cap) {
    return { action: 'defer-stall', lack: cap - earned };
  }
  return { action: 'defer-stall', lack: null };
}

/**
 * 按差额计算目标搜索次数：Math.ceil((cap - earned) / 3)，不设 2 倍安全上限。
 */
export function computeSearchTarget({
  panelEarned, panelCap, fallbackCapPoints, fallbackCapSearches, targetCount,
}) {
  if (panelEarned != null && Number(panelCap) > 0) {
    return Math.max(0, Math.ceil((Number(panelCap) - Number(panelEarned)) / POINTS_PER_SEARCH));
  }
  if (Number(targetCount) > 0) return Math.floor(Number(targetCount));
  if (Number(fallbackCapSearches) > 0) return Math.floor(Number(fallbackCapSearches));
  if (Number(fallbackCapPoints) > 0) return Math.ceil(Number(fallbackCapPoints) / POINTS_PER_SEARCH);
  return 0;
}
