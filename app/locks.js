/**
 * 账号级互斥标记。
 *
 * 背景：登录引导、执行任务、刷新账户三者都会去拿**同一个账号**的浏览器上下文
 * （同一个 profile 目录）。三件事同时跑就会出现：
 *   - 登录窗口里的页面被任务拽着到处跳；
 *   - 任务结束时调用 closeBrowser() 把正在使用的登录窗口一起关掉；
 *   - 同一 profile 被两个进程打开，报 "user data directory is already in use"。
 *
 * 这里用一个进程内的集合标记「该账号正在登录」，任务与刷新在开始前检查，
 * 关闭浏览器时也跳过正在登录的账号。
 */
const loginAccounts = new Set();

export function markLoggingIn(accountId, on) {
  const id = String(accountId || '');
  if (!id) return;
  if (on) loginAccounts.add(id);
  else loginAccounts.delete(id);
}

export function isLoggingIn(accountId) {
  return loginAccounts.has(String(accountId || ''));
}

export function loggingInAccounts() {
  return [...loginAccounts];
}
