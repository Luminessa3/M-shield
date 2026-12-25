import { Select } from 'antd';
import { GlobalOutlined } from '@ant-design/icons';
import { LOCALE_NAMES, LOCALES, useLocale, useT, type Locale } from '../i18n';

/**
 * 语言切换。顶栏右上角一个，登录/注册/找回密码页各自右上角一个（那三个页面还没有顶栏）。
 *
 * 用 Select 而不是一组按钮：10 种语言排开会把顶栏撑爆，而且窄屏下没法折叠。
 * 选项上显示各语言的母语名（「日本語」而不是「日语」）：用户在列表里找的是自己看得懂的那一行。
 */
export function LocaleSelect({ size = 'small', style }: { size?: 'small' | 'middle' | 'large'; style?: React.CSSProperties }) {
  const t = useT();
  const { locale, setLocale } = useLocale();
  return (
    <Select<Locale>
      size={size}
      value={locale}
      onChange={setLocale}
      aria-label={t('切换语言')}
      popupMatchSelectWidth={false}
      style={{ width: 128, ...style }}
      suffixIcon={<GlobalOutlined />}
      // 只显示两字母/地区代码会把「简体中文」和「繁體中文」缩成一样，所以一律用母语全名。
      options={LOCALES.map((value) => ({ value, label: LOCALE_NAMES[value] }))}
    />
  );
}

/** 登录页那几个页面还没有顶栏，语言开关单独飘在右上角。 */
export function LocaleSelectFloat() {
  return (
    <div style={{ position: 'fixed', top: 16, right: 16, zIndex: 10 }}>
      <LocaleSelect />
    </div>
  );
}
