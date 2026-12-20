const RELOAD_KEY = 'mshield_reloads';
const MAX_RELOADS = 4;

/**
 * 防刷新死循环。验证通过后要自动刷新页面之前先记一笔：同一分钟内因为验证通过而自动刷新的次数有上限。
 * 返回 false 表示已经刷太多次了，不要再刷，改为给访客看提示。
 *
 * 到达上限只有两种原因：浏览器不允许本站使用 Cookie（验证结果存不下来，每次刷新又要重新验证），
 * 或者网站后端不认这个验证结果（刷新之后又被要求验证）。两种情况再刷下去都是死循环。
 * 挑战页和嵌入式防护盾共用这一份，别各写一套。
 *
 * 用不了 sessionStorage（被禁用、隐私模式）时不计数。
 */
export function noteReload(): boolean {
  try {
    const now = Date.now();
    const raw = JSON.parse(sessionStorage.getItem(RELOAD_KEY) || '[]') as number[];
    const recent = raw.filter((t) => now - t < 60_000);
    if (recent.length >= MAX_RELOADS) return false;
    recent.push(now);
    sessionStorage.setItem(RELOAD_KEY, JSON.stringify(recent));
  } catch {
    // 用不了 sessionStorage 就不计数。
  }
  return true;
}
