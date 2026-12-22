import { useEffect, useState } from 'react';

/**
 * 倒计时（秒）。start(n) 开始，到点自动归零。
 * 「发送验证码」这类按钮用它来禁用一段时间，防止连点把配额用光。
 */
export function useCountdown() {
  const [deadline, setDeadline] = useState(0);
  const [left, setLeft] = useState(0);

  useEffect(() => {
    if (deadline <= 0) return;
    // 按「截止时间」算剩余量，而不是每秒减一：标签页切到后台时定时器会被浏览器放慢，那样会越走越慢。
    const tick = (): void => setLeft(Math.max(0, Math.ceil((deadline - Date.now()) / 1000)));
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [deadline]);

  const start = (seconds: number): void => {
    const safe = Math.max(0, Math.floor(seconds));
    setDeadline(Date.now() + safe * 1000);
    setLeft(safe);
  };

  return { left, start };
}
