import { RouterProvider } from 'react-router';
import { App as AntdApp, ConfigProvider, theme as antdTheme } from 'antd';
import deDE from 'antd/locale/de_DE';
import enUS from 'antd/locale/en_US';
import esES from 'antd/locale/es_ES';
import frFR from 'antd/locale/fr_FR';
import jaJP from 'antd/locale/ja_JP';
import koKR from 'antd/locale/ko_KR';
import ptBR from 'antd/locale/pt_BR';
import ruRU from 'antd/locale/ru_RU';
import zhCN from 'antd/locale/zh_CN';
import zhTW from 'antd/locale/zh_TW';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import 'dayjs/locale/zh-tw';
import 'dayjs/locale/ja';
import 'dayjs/locale/ko';
import 'dayjs/locale/es';
import 'dayjs/locale/pt-br';
import 'dayjs/locale/fr';
import 'dayjs/locale/de';
import 'dayjs/locale/ru';import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { router } from './router';
import { UNAUTHORIZED_EVENT, isTransientError } from './api/client';
import { ThemeContext } from './theme';
import { I18nProvider, useLocale, type Locale } from './i18n';
import { setFmtLocale } from './components/fmt';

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

/** antd 自己的文案（分页器、日期面板、表格空态、上传提示……）也要跟着语言走。 */
const ANTD: Record<Locale, typeof zhCN> = {
  'zh-CN': zhCN,
  'zh-TW': zhTW,
  en: enUS,
  ja: jaJP,
  ko: koKR,
  es: esES,
  'pt-BR': ptBR,
  fr: frFR,
  de: deDE,
  ru: ruRU,
};

/** dayjs 的语言标识和我们的不一样（pt-BR → pt-br，zh-CN → zh-cn）。 */
const DAYJS: Record<Locale, string> = {
  'zh-CN': 'zh-cn',
  'zh-TW': 'zh-tw',
  en: 'en',
  ja: 'ja',
  ko: 'ko',
  es: 'es',
  'pt-BR': 'pt-br',
  fr: 'fr',
  de: 'de',
  ru: 'ru',
};

function ThemedApp() {
  const [mode, setMode] = useState<'light' | 'dark'>(readTheme);
  const { locale } = useLocale();
  // 格式化函数（fmt.ts）不是组件，拿不到 context：在渲染时把语言写进去，它和界面永远同步。
  setFmtLocale(locale);
  dayjs.locale(DAYJS[locale]);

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
      <ConfigProvider locale={ANTD[locale]} theme={themeConfig}>
        <AntdApp>
          <QueryClientProvider client={queryClient}>
            <RouterProvider router={router} />
          </QueryClientProvider>
        </AntdApp>
      </ConfigProvider>
    </ThemeContext.Provider>
  );
}

export function App() {
  return (
    <I18nProvider>
      <ThemedApp />
    </I18nProvider>
  );
}
