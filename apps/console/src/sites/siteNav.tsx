import {
  AuditOutlined,
  BellOutlined,
  DashboardOutlined,
  EyeOutlined,
  CloudServerOutlined,
  SafetyCertificateOutlined,
  SafetyOutlined,
  SettingOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type { ReactNode } from 'react';

export type SiteTabKey = 'overview' | 'events' | 'policy' | 'origin' | 'challenge' | 'captcha' | 'realtime' | 'alerts' | 'settings';

export interface SiteTabDef {
  key: SiteTabKey;
  /** 相对站点根路径的后缀。概览是空串。 */
  path: string;
  label: string;
  icon: ReactNode;
  /** false 表示这个页面还没开发，菜单里置灰并标出阶段。 */
  available: boolean;
  stage?: string;
}

/** 站点内部的页面。顺序就是菜单顺序。没开发的页面如实标注，不放空壳。 */
export const SITE_TABS: readonly SiteTabDef[] = [
  { key: 'overview', path: '', label: '概览', icon: <DashboardOutlined />, available: true },
  { key: 'events', path: 'events', label: '安全事件', icon: <AuditOutlined />, available: true },
  { key: 'policy', path: 'policy', label: '策略', icon: <SafetyCertificateOutlined />, available: true },
  { key: 'origin', path: 'origin', label: '源站', icon: <CloudServerOutlined />, available: true },
  { key: 'challenge', path: 'challenge', label: '挑战外观', icon: <EyeOutlined />, available: false, stage: 'P2' },
  { key: 'captcha', path: 'captcha', label: '人机验证', icon: <SafetyOutlined />, available: false, stage: 'P3' },
  { key: 'realtime', path: 'realtime', label: '实时', icon: <ThunderboltOutlined />, available: false, stage: 'P4' },
  { key: 'alerts', path: 'alerts', label: '告警', icon: <BellOutlined />, available: false, stage: 'P4' },
  { key: 'settings', path: 'settings', label: '设置', icon: <SettingOutlined />, available: false, stage: 'P4' },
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
