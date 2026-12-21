import { RouterProvider } from 'react-router';
import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd';
import zhCN from 'antd/locale/zh_CN';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import { router } from './router';
import { UNAUTHORIZED_EVENT, isTransientError } from './api/client';
import { ThemeContext } from './theme';

dayjs.locale('zh-cn');

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // 只对「网络抖动、服务端临时错误、被限速」重试（最多两次）：托管平台冷启动时会偶发 502/503，重试一下就好了。
      // 4xx 是请求本身的问题，重试没用，直接报出来。
      retry: (failureCount, err) => failureCount < 2 && isTransientError(err),
      retryDelay: (attempt) => (attempt === 0 ? 800 : 2500),
      refetchOnWindowFocus: false,
      staleTime: 10_000,
    },
  },
});

const THEME_KEY = 'mshield-theme';

function readTheme(): 'light' | 'dark' {
  try {
    const saved = window.localStorage.getItem(THEME_KEY);
    if (saved === 'light' || saved === 'dark') return saved;
  } catch {
    // 隐私模式下读不到 localStorage，用系统偏好。
  }
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

export function App() {
  const [mode, setMode] = useState<'light' | 'dark'>(readTheme);

  useEffect(() => {
    document.documentElement.dataset.theme = mode;
    try {
      window.localStorage.setItem(THEME_KEY, mode);
    } catch {
      // 存不了就算了，下次启动按系统偏好来。
    }
  }, [mode]);

  const toggle = useCallback(() => setMode((m) => (m === 'light' ? 'dark' : 'light')), []);

  // 任何接口返回 401（会话过期、被吊销）都回到登录页。
  useEffect(() => {
    const handler = () => {
      queryClient.clear();
      void queryClient.invalidateQueries();
    };
    window.addEventListener(UNAUTHORIZED_EVENT, handler);
    return () => window.removeEventListener(UNAUTHORIZED_EVENT, handler);
  }, []);

  const themeConfig = useMemo(
    () => ({
      algorithm: mode === 'dark' ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
      token: { colorPrimary: '#3b6cf6', borderRadius: 8, fontSize: 14 },
    }),
    [mode],
  );

  return (
    <ThemeContext.Provider value={useMemo(() => ({ mode, toggle }), [mode, toggle])}>
      <ConfigProvider locale={zhCN} theme={themeConfig}>
        <AntdApp>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </AntdApp>
      </ConfigProvider>
    </ThemeContext.Provider>
  );
}
