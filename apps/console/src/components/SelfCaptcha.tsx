import { Typography } from 'antd';
import { useEffect, useRef, useState } from 'react';

/** 人机验证组件暴露到 window 上的接口（apps/sdk 的 captcha.js）。 */
interface MsCaptchaSdk {
  render(el: HTMLElement, options: { sitekey: string; callback?: (token: string) => void; 'error-callback'?: (code: string) => void }): string | null;
  getResponse(id: string): string | undefined;
  reset(id: string): void;
}
declare global {
  interface Window {
    mshieldCaptcha?: MsCaptchaSdk;
  }
}

const SCRIPT_ID = 'mshield-self-captcha';

/** 组件配置：/api/v1/auth/settings 下发的 siteKey 和脚本地址（都是公开信息）。 */
export interface SelfCaptchaConfig {
  sitekey: string;
  script: string;
}

/** 动态加载组件脚本（只加载一次）。 */
function loadCaptchaScript(src: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const existing = document.getElementById(SCRIPT_ID) as HTMLScriptElement | null;
    if (existing) {
      if (window.mshieldCaptcha) resolve();
      else existing.addEventListener('load', () => resolve(), { once: true });
      return;
    }
    const script = document.createElement('script');
    script.id = SCRIPT_ID;
    script.src = src;
    script.async = true;
    script.onload = () => resolve();
    script.onerror = () => reject(new Error('人机验证脚本没有加载出来'));
    document.head.append(script);
  });
}

/**
 * 控制台自己的人机验证组件：登录页和注册页共用。
 *
 * 一进页面就渲染（由 settings 里有没有 selfCaptcha 决定）。拿到的凭证通过 onToken 交回给页面，页面提交时带上。
 * 脚本加载不出来时只提示一句、不拦着提交：服务端对我们的配置是 fail-open 的，控制台自己出毛病时不能把人锁在门外。
 */
export function SelfCaptcha({ config, resetKey = 0, onToken }: { config: SelfCaptchaConfig; resetKey?: number; onToken: (token: string) => void }) {
  const host = useRef<HTMLDivElement | null>(null);
  const widget = useRef<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  // 回调放进 ref：parent 每次渲染都会传一个新的函数，放进依赖里会让组件被反复重建。
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;

  useEffect(() => {
    let cancelled = false;
    setFailed(false);
    loadCaptchaScript(config.script)
      .then(() => {
        if (cancelled || !host.current || !window.mshieldCaptcha) return;
        widget.current = window.mshieldCaptcha.render(host.current, {
          sitekey: config.sitekey,
          callback: (token) => {
            setHint(null);
            onTokenRef.current(token);
          },
          'error-callback': () => setHint('验证没有通过，请重新验证'),
        });
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => {
      cancelled = true;
    };
  }, [config.sitekey, config.script]);

  // 服务端说这个凭证不能用（CAPTCHA_INVALID：过期、已经用过）时，页面把 resetKey 加一：清掉勾，重新过一次。
  useEffect(() => {
    if (resetKey === 0) return;
    if (widget.current) window.mshieldCaptcha?.reset(widget.current);
    onTokenRef.current('');
    setHint(null);
  }, [resetKey]);

  if (failed) {
    return (
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        人机验证加载失败，可以直接登录/注册
      </Typography.Text>
    );
  }
  return (
    <div>
      <div ref={host} />
      {hint ? (
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {hint}
        </Typography.Text>
      ) : null}
    </div>
  );
}
