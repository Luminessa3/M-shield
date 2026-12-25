import { Card, Dropdown, Tooltip, theme as antdTheme, type MenuProps } from 'antd';
import { QuestionCircleOutlined } from '@ant-design/icons';
import type { ReactNode } from 'react';
import { useT } from '../i18n';

interface Props {
  title: ReactNode;
  /** 主数值，已经格式化好的字符串或节点。 */
  value: ReactNode;
  /** 数值下面的一行补充。 */
  sub?: ReactNode;
  /** 悬停标题旁的问号时显示的说明。 */
  tip?: ReactNode;
  tone?: 'normal' | 'warning' | 'danger';
  /** 点击卡片跳转。 */
  onClick?: () => void;
  /** 或者点开一个菜单再选去向（比如先选站点，再去它的安全事件）。 */
  menu?: MenuProps;
  loading?: boolean;
}

/**
 * 指标卡片。能点击的卡片用真正的 button 元素包起来，键盘和读屏才用得了。
 * 两种去向：onClick 直接跳转；menu 先弹菜单再选。两个都不传就是纯展示。
 */
export function KpiCard({ title, value, sub, tip, tone = 'normal', onClick, menu, loading }: Props) {
  const t = useT();
  const { token } = antdTheme.useToken();
  const color = tone === 'danger' ? token.colorError : tone === 'warning' ? token.colorWarning : undefined;
  const interactive = Boolean(onClick || menu);

  const card = (
    <Card size="small" loading={loading} styles={{ body: { padding: '14px 16px' } }}>
      <div style={{ fontSize: 13, color: token.colorTextSecondary, display: 'flex', alignItems: 'center', gap: 6 }}>
        <span>{title}</span>
        {tip ? (
          <Tooltip title={tip}>
            <span style={{ cursor: 'help', opacity: 0.55 }}>
              <QuestionCircleOutlined aria-label={t('说明')} />
            </span>
          </Tooltip>
        ) : null}
      </div>
      <div className="mshield-kpi-value" style={{ color }}>
        {value}
      </div>
      <div className="mshield-kpi-sub">{sub ?? ''}</div>
    </Card>
  );

  if (!interactive) return card;

  const button = (
    <button
      type="button"
      onClick={onClick}
      className="mshield-clickable"
      style={{ display: 'block', width: '100%', padding: 0, border: 0, background: 'transparent', textAlign: 'left', cursor: 'pointer', borderRadius: token.borderRadiusLG, color: 'inherit', font: 'inherit' }}
    >
      {card}
    </button>
  );

  return menu ? <Dropdown menu={menu} trigger={['click']}>{button}</Dropdown> : button;
}
