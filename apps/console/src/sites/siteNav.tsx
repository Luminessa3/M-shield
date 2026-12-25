import {
  ApiOutlined,
  AuditOutlined,
  BellOutlined,
  DashboardOutlined,
  EyeOutlined,
  CloudServerOutlined,
  SafetyCertificateOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type { ReactNode } from 'react';

export type SiteTabKey = 'overview' | 'setup' | 'events' | 'policy' | 'challenge' | 'origin' | 'realtime' | 'alerts' | 'settings';

export interface SiteTabDef {
  key: SiteTabKey;
  /** 相对站点根路径的后缀。概览是空串。 */
  path: string;
  /**
   * 中文原文，同时充当翻译 key（见 i18n/index.tsx）：渲染时统一过一遍 t()。
   * 不在这里直接放翻译结果，是因为这张表在模块加载时就固定了，那会儿还没有当前语言。
   */
  label: string;
  icon: ReactNode;
  /** false 表示这个页面还没开发，菜单里置灰并标出阶段。 */
  available: boolean;
  stage?: string;
}

/** 站点内部的页面。顺序就是菜单顺序。没开发的页面如实标注，不放空壳。 */
export const SITE_TABS: readonly SiteTabDef[] = [
  { key: 'overview', path: '', label: '概览', icon: <DashboardOutlined />, available: true },
  { key: 'setup', path: 'setup', label: '接入指引', icon: <ApiOutlined />, available: true },
  { key: 'events', path: 'events', label: '安全事件', icon: <AuditOutlined />, available: true },
  { key: 'policy', path: 'policy', label: '策略', icon: <SafetyCertificateOutlined />, available: true },
  { key: 'challenge', path: 'challenge', label: '挑战外观', icon: <EyeOutlined />, available: true },
  { key: 'realtime', path: 'realtime', label: '实时', icon: <ThunderboltOutlined />, available: true },
  { key: 'alerts', path: 'alerts', label: '告警', icon: <BellOutlined />, available: false, stage: 'P4' },
  { key: 'settings', path: 'settings', label: '设置', icon: <SettingOutlined />, available: true },
];

export function sitePath(siteId: string, tab: SiteTabKey = 'overview'): string {
  const def = SITE_TABS.find((t) => t.key === tab);
  return def?.path ? `/sites/${siteId}/${def.path}` : `/sites/${siteId}`;
}

/** 从地址里认出当前在哪个标签页。认不出来时返回 null。 */
export function siteTabFromPath(pathname: string): SiteTabKey | null {
  const match = /^\/sites\/[^/]+(?:\/([^/?#]+))?/.exec(pathname);
  const segment = match?.[1];
  if (!segment) return 'overview';
  return SITE_TABS.find((t) => t.path === segment)?.key ?? null;
}
