/**
 * 浏览器端脚本也要用的几个常量。单独放一个不依赖任何东西的文件，
 * 这样脚本只引用这几个值时不会把整套接口定义（连同 TypeBox）一起打进包里。
 */

/** 取到通行令牌后跳回网站时带的参数名。 */
export const RETURN_TOKEN_PARAM = 'mshield_token';
/** 通行令牌的 Cookie 名。 */
export const CLEARANCE_COOKIE = '__mshield_clearance';
/** 跳回网站时把令牌放在地址的哪里：查询串（网站后端能读到）或 # 后面（只有页面脚本读得到）。 */
export const RETURN_TOKEN_MODES = ['query', 'hash'] as const;
