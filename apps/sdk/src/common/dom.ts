/** 一点 DOM 工具。所有样式都带 ms- 前缀，选择器只用 class，不碰宿主页面的元素。 */

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string | boolean | undefined> = {}, ...children: Array<Node | string | null | undefined>): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === false) continue;
    if (k === 'class') el.className = String(v);
    else if (k === 'style') el.setAttribute('style', String(v));
    else if (k === 'text') el.textContent = String(v);
    else el.setAttribute(k, String(v));
  }
  for (const child of children) {
    if (child === null || child === undefined) continue;
    el.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return el;
}

/**
 * 内联 SVG 图标。markup 是写死的常量，里面没有任何来自页面或服务端的数据（没有插值），
 * 所以拼进 DOM 不引入 XSS 面。用 <template> 解析能保证元素落在 SVG 命名空间里，直接 innerHTML 到 div 则不行。
 */
export function svgIcon(markup: string): SVGElement {
  const template = document.createElement('template');
  template.innerHTML = markup.trim();
  const el = template.content.firstElementChild;
  if (!(el instanceof SVGElement)) throw new Error('不是一段 SVG');
  return el;
}

/**
 * 引本脚本的那个 <script>。脚本执行期间问 document.currentScript；页面稍后自己调 render() 时它已经是 null，
 * 这时按地址找页面上引本脚本的标签。都找不到就是 null。
 */
export function scriptTag(): HTMLScriptElement | null {
  const current = document.currentScript as HTMLScriptElement | null;
  if (current?.src) return current;
  return document.querySelector<HTMLScriptElement>('script[src*="/shield/cdn/"]');
}

let styleInjected = false;

/** 把组件样式放进页面一次。 */
export function injectStyles(): void {
  if (styleInjected || typeof document === 'undefined') return;
  styleInjected = true;
  const style = document.createElement('style');
  style.setAttribute('data-mshield', 'styles');
  style.textContent = CSS;
  (document.head ?? document.documentElement).append(style);
}

export const BRAND = '#3b6cf6';

export const CSS = `
/* 宿主页面常有 button{width:100%}、img{max-width:100%} 这类全局样式，会渗进组件。这里把组件用到的元素逐个还原成浏览器默认值，再套组件自己的样式。 */
.ms-captcha button,.ms-overlay button,.ms-puzzle button{all:revert;flex:0 0 auto;width:auto;height:auto;min-width:0;margin:0;padding:2px 4px;border:0;background:none;border-radius:0;color:${BRAND};cursor:pointer;font:13px/1.4 inherit;font-family:inherit;text-align:left;letter-spacing:normal;text-transform:none;box-shadow:none;float:none;position:static;opacity:1;visibility:visible}
.ms-captcha b,.ms-overlay b,.ms-puzzle b{all:revert;font-weight:600;font-size:inherit;color:inherit;line-height:1.4;flex:0 0 auto;white-space:nowrap}
.ms-captcha img,.ms-overlay img,.ms-puzzle img{max-width:none;min-width:0;margin:0;padding:0;border:0;border-radius:0;float:none;background:none;box-shadow:none;filter:none;opacity:1}
.ms-captcha div,.ms-captcha span,.ms-overlay div,.ms-overlay span,.ms-puzzle div,.ms-puzzle span{line-height:normal}
.ms-captcha input{all:revert}
.ms-captcha{position:relative;display:block;width:100%;max-width:400px;min-height:78px;background:#fff;border:1px solid #e0e0e0;border-radius:6px;box-shadow:0 0 4px rgba(0,0,0,.06);font:14px/1.4 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",Roboto,sans-serif;color:#232323;box-sizing:border-box;user-select:none}
.ms-captcha *{box-sizing:border-box}
.ms-captcha-row{display:flex;align-items:center;gap:14px;padding:0 16px;min-height:78px;cursor:pointer}
.ms-captcha-box{width:26px;height:26px;border:2px solid #c7c7c7;border-radius:3px;background:#fafafa;display:flex;align-items:center;justify-content:center;flex:none;transition:border-color .15s}
.ms-captcha-row:hover .ms-captcha-box{border-color:#9a9a9a}
.ms-captcha.is-running .ms-captcha-box{border-color:${BRAND}}
.ms-captcha.is-done .ms-captcha-box{border-color:#16a34a;background:#16a34a}
.ms-captcha-text{flex:1;font-size:15px}
.ms-captcha-sub{font-size:12px;color:#767676;margin-top:2px}
.ms-captcha-logo{flex:none;display:grid;justify-items:end;gap:2px;line-height:1.3;text-align:right}
/* 宿主页面常有 a{color:#06c;text-decoration:underline} 这类全局样式，链接逐个还原成组件自己的样子。 */
.ms-captcha-logo a{all:unset;display:inline-block;cursor:pointer;color:#555;font:600 12px/1.3 inherit;font-family:inherit;letter-spacing:normal;white-space:nowrap;background:none;border:0;text-decoration:none;box-shadow:none;float:none;position:static;opacity:1;visibility:visible}
.ms-captcha-logo a:hover{color:${BRAND};text-decoration:underline}
.ms-captcha-logo a:focus-visible{outline:2px solid ${BRAND};outline-offset:2px;border-radius:3px}
.ms-captcha-logo a.ms-captcha-brand{display:inline-flex;align-items:center;gap:6px}
.ms-captcha-mark{display:block;width:24px;height:24px;flex:none}
.ms-captcha-logo b{display:block;font-size:12px;color:#555;line-height:1.2}
.ms-captcha-links{font-size:11px;color:#9a9a9a;white-space:nowrap;line-height:1.3}
.ms-captcha-links a{color:#9a9a9a;font-size:11px;font-weight:400}
/* 窄屏（手机上组件只有 300 出头）：缩写间距、缩小品牌字，别让右边这块把文字挤到换行错位。 */
@media (max-width:420px){.ms-captcha-row{gap:10px;padding:0 12px}.ms-captcha-logo{gap:1px}.ms-captcha-logo a{font-size:11px}.ms-captcha-logo b{font-size:11px}.ms-captcha-links a{font-size:10px}}
.ms-check{width:14px;height:8px;border-left:3px solid #fff;border-bottom:3px solid #fff;transform:rotate(-45deg) translate(1px,-1px)}
.ms-spin{width:18px;height:18px;border-radius:50%;border:2px solid #e57373;border-top-color:transparent;animation:ms-spin .8s linear infinite}
@keyframes ms-spin{to{transform:rotate(360deg)}}
.ms-pop{position:absolute;left:0;right:0;top:calc(100% + 8px);z-index:2147483645;background:#fff;border:1px solid #e0e0e0;border-radius:8px;box-shadow:0 8px 24px rgba(0,0,0,.18);padding:12px;font-size:14px}
.ms-pop-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;color:#333}
.ms-pop-head b{font-weight:600}
.ms-pop-head button{border:0;background:none;color:${BRAND};cursor:pointer;font-size:13px;padding:2px 4px}
.ms-shake{animation:ms-shake .4s}
@keyframes ms-shake{0%,100%{transform:translateX(0)}20%,60%{transform:translateX(-6px)}40%,80%{transform:translateX(6px)}}
.ms-slider{position:relative;border-radius:6px;overflow:hidden;touch-action:none;background:#eee}
.ms-slider img{display:block;width:100%;height:auto;pointer-events:none;-webkit-user-drag:none}
.ms-piece{position:absolute;top:0;left:0;cursor:grab;-webkit-user-drag:none;filter:drop-shadow(0 2px 3px rgba(0,0,0,.45));background-repeat:no-repeat}
.ms-piece:active{cursor:grabbing}
.ms-track{position:relative;height:36px;margin-top:10px;border-radius:18px;background:#e9edf3}
.ms-thumb{position:absolute;top:0;left:0;width:36px;height:36px;border-radius:50%;background:#fff;border:1px solid #d9d9d9;box-shadow:0 1px 3px rgba(0,0,0,.2);display:flex;align-items:center;justify-content:center;cursor:grab;color:#888;font-size:12px;user-select:none;touch-action:none}
.ms-thumb:active{cursor:grabbing}
.ms-track.is-done .ms-thumb{background:#16a34a;border-color:#16a34a;color:#fff}
.ms-track.is-busy .ms-thumb{cursor:default}
.ms-hint{margin-top:6px;font-size:12px;color:#767676;text-align:center}
.ms-canvas{display:block;max-width:100%;border-radius:6px;cursor:crosshair;outline:none;background:#e9edf3;touch-action:manipulation;-webkit-user-select:none;user-select:none}
.ms-canvas:focus-visible{box-shadow:0 0 0 3px ${BRAND}}
.ms-captcha.is-blocked .ms-captcha-box{border-color:#b91c1c;background:#b91c1c}
.ms-cross{position:relative;width:16px;height:16px}
.ms-cross::before,.ms-cross::after{content:'';position:absolute;left:7px;top:0;width:3px;height:16px;background:#fff;border-radius:2px}
.ms-cross::before{transform:rotate(45deg)}
.ms-cross::after{transform:rotate(-45deg)}
.ms-pop-head button:disabled{opacity:.5;cursor:default}
.ms-prompt{display:flex;align-items:center;gap:6px;margin-bottom:10px;flex-wrap:wrap}
.ms-prompt span{display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:28px;padding:0 6px;border-radius:6px;background:#eef2ff;color:#3730a3;font-weight:600;font-size:15px}
.ms-click-body{max-width:100%;margin:0 auto}
.ms-click-foot{display:flex;align-items:center;justify-content:space-between;gap:8px;min-height:24px}
.ms-click-foot .ms-hint{flex:1;margin-top:4px;text-align:left}
.ms-click-foot button:disabled{opacity:.45;cursor:default}
/* 「再看一次」：底栏里一个小小的带框按钮，和「撤销」那种纯文字按钮分开，访客一眼能看见。 */
.ms-click-foot .ms-reveal{padding:2px 8px;border:1px solid #d9d9d9;border-radius:6px;background:#fff;color:${BRAND};font-size:12px;white-space:nowrap}
.ms-overlay{position:fixed;inset:0;z-index:2147483646;background:rgba(10,12,16,.55);display:flex;align-items:center;justify-content:center;padding:16px}
.ms-overlay-card{width:100%;max-width:400px;background:#fff;color:#1a1d23;border-radius:16px;padding:24px 20px 16px;box-shadow:0 20px 50px rgba(0,0,0,.3);font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei","Segoe UI",Roboto,sans-serif}
.ms-overlay-card h2{font-size:18px;margin:0 0 6px}
.ms-overlay-card p{margin:0 0 12px;color:#666}
.ms-overlay-card .ms-hint{text-align:left}
.ms-msg{padding:10px 12px;border-radius:8px;background:#fef2f2;color:#b91c1c;font-size:13px}
.ms-msg.is-ok{background:#ecfdf5;color:#047857}
.ms-btn{display:inline-block;margin-top:10px;padding:7px 14px;border-radius:8px;border:0;background:${BRAND};color:#fff;font-size:14px;cursor:pointer}
.ms-btn:disabled{opacity:.6;cursor:default}
/* 蓄力题：轨道 + 高亮区 + 指针 + 一个大的按住按钮。按钮在轨道下方，手指按住时不会遮住指针。 */
.ms-hold{display:flex;flex-direction:column;gap:10px;align-items:center;user-select:none}
.ms-hold-track{position:relative;height:34px;border-radius:8px;background:#eef2f7;overflow:hidden;touch-action:none;box-sizing:border-box}
.ms-hold-zone{position:absolute;top:0;bottom:0;background:#bfe3c3;border-left:2px solid #16a34a;border-right:2px solid #16a34a;box-sizing:border-box}
.ms-hold-pointer{position:absolute;top:3px;bottom:3px;width:6px;margin-left:-3px;left:0;border-radius:3px;background:${BRAND};box-shadow:0 0 6px rgba(59,108,246,.55)}
.ms-pop .ms-hold-btn,.ms-overlay .ms-hold-btn,.ms-puzzle .ms-hold-btn{all:unset;display:block;width:100%;padding:14px 0;border-radius:10px;background:${BRAND};color:#fff;font:600 16px/1.4 inherit;text-align:center;cursor:pointer;touch-action:none;-webkit-user-select:none;user-select:none;-webkit-touch-callout:none;box-sizing:border-box}
.ms-pop .ms-hold-btn.is-down,.ms-overlay .ms-hold-btn.is-down,.ms-puzzle .ms-hold-btn.is-down{background:#1d4ed8;transform:scale(.99)}
.ms-pop .ms-hold-btn.is-armed,.ms-overlay .ms-hold-btn.is-armed,.ms-puzzle .ms-hold-btn.is-armed{background:#16a34a}
.ms-pop .ms-hold-btn:focus-visible,.ms-overlay .ms-hold-btn:focus-visible,.ms-puzzle .ms-hold-btn:focus-visible{outline:3px solid #93c5fd;outline-offset:2px}
`;
