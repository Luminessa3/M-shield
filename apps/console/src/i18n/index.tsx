/* eslint-disable react-refresh/only-export-components */
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { de } from './locales/de';
import { en } from './locales/en';
import { es } from './locales/es';
import { fr } from './locales/fr';
import { ja } from './locales/ja';
import { ko } from './locales/ko';
import { ptBR } from './locales/pt-BR';
import { ru } from './locales/ru';
import { zhTW } from './locales/zh-TW';

/**
 * 控制台的多语言。
 *
 * 为什么 key 直接用中文原文：这个控制台本来就是中文写的，文案有 800 多条，每条再起一个
 * `policy.thresholds.block.title` 这样的名字，改文案时就得同时改两个地方，而且改漏了没人发现。
 * 用中文原文当 key，zh-CN 这一份翻译就是「空表」——查不到时返回 key 本身，正好是原文，
 * 冒烟测试里那些中文断言（「连错后的限流时长」之类）一个字都不用改，也不会因为漏翻而变样。
 *
 * 回退顺序：当前语言 → zh-CN（也就是 key 本身）。缺 key 时开发环境会 console.warn 一次，
 * 生产环境不弹任何提示（只在控制台里留一行 warn，访客/站长看不到）。
 */
export const LOCALES = ['zh-CN', 'zh-TW', 'en', 'ja', 'ko', 'es', 'pt-BR', 'fr', 'de', 'ru'] as const;
export type Locale = (typeof LOCALES)[number];

/** 下拉里显示各语言的母语名（不翻译成用户当前的语言：找自己看得懂的那一行最快）。 */
export const LOCALE_NAMES: Record<Locale, string> = {
  'zh-CN': '简体中文',
  'zh-TW': '繁體中文',
  en: 'English',
  ja: '日本語',
  ko: '한국어',
  es: 'Español',
  'pt-BR': 'Português (BR)',
  fr: 'Français',
  de: 'Deutsch',
  ru: 'Русский',
};

/** antd 组件自己的文案（分页、日期面板、空表格……）也用对应语言的那一份。 */
export const ANTD_LOCALES: Record<Locale, string> = {
  'zh-CN': 'zh_CN',
  'zh-TW': 'zh_TW',
  en: 'en_US',
  ja: 'ja_JP',
  ko: 'ko_KR',
  es: 'es_ES',
  'pt-BR': 'pt_BR',
  fr: 'fr_FR',
  de: 'de_DE',
  ru: 'ru_RU',
};

export type Dict = Record<string, string>;

/** zh-CN 是源语言：原文就是 key，不需要另存一份（也就不会和代码里的文案对不上）。 */
const DICTS: Record<Locale, Dict> = {
  'zh-CN': {},
  'zh-TW': zhTW,
  en,
  ja,
  ko,
  es,
  'pt-BR': ptBR,
  fr,
  de,
  ru,
};

const isLocale = (value: string): value is Locale => (LOCALES as readonly string[]).includes(value);

/**
 * 把浏览器给的语言标签收敛到我们支持的 10 种。认不出返回 null（调用方退回 zh-CN）。
 * zh-HK / zh-TW / zh-MO → 繁体，其它 zh-* → 简体，pt-* → 巴西葡语，其余按主标签匹配。
 */
export function normalizeLocale(raw: string | null | undefined): Locale | null {
  if (!raw) return null;
  const tag = raw.trim().replace(/_/g, '-');
  if (!tag) return null;
  const exact = LOCALES.find((l) => l.toLowerCase() === tag.toLowerCase());
  if (exact) return exact;
  const [main, ...rest] = tag.toLowerCase().split('-');
  if (main === 'zh') {
    const sub = rest.join('-');
    return sub === 'tw' || sub === 'hk' || sub === 'mo' || sub === 'hant' ? 'zh-TW' : 'zh-CN';
  }
  if (main === 'pt') return 'pt-BR';
  return LOCALES.find((l) => l.split('-')[0] === main) ?? null;
}

const STORAGE_KEY = 'mshield-locale';

/** 记住的选择优先；没选过（或者存的值认不出）就按浏览器语言，认不出再退回 zh-CN。 */
function initialLocale(): Locale {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved && isLocale(saved)) return saved;
  } catch {
    // 隐私模式读不到 localStorage：按浏览器语言来，不影响使用。
  }
  return normalizeLocale(typeof navigator === 'undefined' ? null : navigator.language) ?? 'zh-CN';
}

const PLACEHOLDER = /\{(\w+)\}/g;
/** 已经警告过的 key：同一条缺翻译只提醒一次，免得刷满控制台。 */
const warned = new Set<string>();

function fill(template: string, vars?: Record<string, string | number>): string {
  if (!vars) return template;
  return template.replace(PLACEHOLDER, (whole, name: string) => {
    const value = vars[name];
    return value === undefined ? whole : String(value);
  });
}

export type TFn = (key: string, vars?: Record<string, string | number>) => string;

/**
 * 回退顺序：当前语言 → en → zh-CN（也就是 key 本身）。
 * 两个例外：
 *   - zh-CN 的字典是空的（原文就是 key），不能让它掉进英文里；
 *   - zh-TW 缺词条时退到简体中文而不是英文：繁体用户读简体，总比读英文强。
 */
function fallbackFor(locale: Locale, key: string): string | undefined {
  if (locale === 'zh-CN' || locale === 'zh-TW') return undefined;
  return en[key];
}

function lookup(locale: Locale, key: string, vars?: Record<string, string | number>): string {
  const hit = DICTS[locale][key] ?? fallbackFor(locale, key);
  return fill(hit === undefined ? key : hit, vars);
}

/**
 * 非 React 环境（格式化函数、图表配置）里取词用。不 warn、不回退提示，就是「查得到就用，查不到用中文原文」。
 * 组件里请用 useT()，那样语言切换会触发重渲染。
 */
export function translate(locale: Locale, key: string, vars?: Record<string, string | number>): string {
  return lookup(locale, key, vars);
}

function translatorFor(locale: Locale): TFn {
  const dict = DICTS[locale];
  // zh-CN 是源语言：字典空着，原样返回 key。
  if (locale === 'zh-CN') return (key, vars) => fill(key, vars);
  return (key, vars) => {
    const hit = dict[key] ?? fallbackFor(locale, key);
    if (hit === undefined && !warned.has(key)) {
      warned.add(key);
      // eslint-disable-next-line no-console
      console.warn(`[i18n] ${locale} 缺少翻译，回退中文：${key}`);
    }
    return fill(hit === undefined ? key : hit, vars);
  };
}

interface I18nValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: TFn;
}

const I18nContext = createContext<I18nValue | null>(null);

export function I18nProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(initialLocale);

  useEffect(() => {
    // 只是为了让 <html lang> 和翻译一起变（读屏、浏览器的断词和字体回退都看它）。
    document.documentElement.lang = locale;
    try {
      window.localStorage.setItem(STORAGE_KEY, locale);
    } catch {
      // 存不了就算了，下次启动按浏览器语言来。
    }
  }, [locale]);

  // 切换语言不刷新页面：所有用到 useT() 的组件会跟着重渲染，表单里已经填好的值不会丢
  // （它们存在 antd 的 Form 里，和 Provider 的 state 没关系）。
  const setLocale = useCallback((next: Locale) => setLocaleState(isLocale(next) ? next : 'zh-CN'), []);
  const t = useMemo(() => translatorFor(locale), [locale]);
  const value = useMemo(() => ({ locale, setLocale, t }), [locale, setLocale, t]);

  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
}

function useI18n(): I18nValue {
  const value = useContext(I18nContext);
  if (!value) throw new Error('useT() 必须放在 <I18nProvider> 里');
  return value;
}

/** 取词函数。用法：`const t = useT(); <span>{t('总览')}</span>`，带变量时 `t('共 {n} 人', { n })`。 */
export function useT(): TFn {
  return useI18n().t;
}

/** 当前语言和切换语言的函数（语言下拉、Intl 格式化用）。 */
export function useLocale(): { locale: Locale; setLocale: (next: Locale) => void } {
  const { locale, setLocale } = useI18n();
  return { locale, setLocale };
}

/**
 * 按当前语言格式化数字、日期、时间（不手拼）。
 * Intl 的好处是千分位、月/日顺序、24 小时制都由语言决定，不用为每种语言写一遍。
 */
export function useIntlFormatters(): {
  number: (n: number, options?: Intl.NumberFormatOptions) => string;
  dateTime: (value: Date | number | string, options?: Intl.DateTimeFormatOptions) => string;
} {
  const { locale } = useLocale();
  return useMemo(() => {
    const nf = new Intl.NumberFormat(locale);
    return {
      number: (n, options) => (options ? new Intl.NumberFormat(locale, options).format(n) : nf.format(n)),
      dateTime: (value, options) =>
        new Intl.DateTimeFormat(locale, options ?? { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }).format(
          value instanceof Date ? value : new Date(value),
        ),
    };
  }, [locale]);
}
