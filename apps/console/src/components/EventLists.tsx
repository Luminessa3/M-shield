import { Card, Empty, List, Spin, Tag, Typography } from 'antd';
import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import type { EventDto, TopDto, TopKind } from '@mshield/protocol';
import { errorMessage } from '../api/client';
import { useEvents, useTop } from '../api/queries';
import { EventDrawer } from './EventDrawer';
import { ActionTag, ReasonTags } from './tags';
import { fmtCompact, fmtInt, fmtRelative } from './fmt';
import { useT } from '../i18n';
import { sitePath } from '../sites/siteNav';

/** 最近被挑战或被拒绝的事件。点一条就打开判定详情。 */
export function RecentEvents({ siteId, from, count = 8, extra }: { siteId: string; from: string; count?: number; extra?: ReactNode }) {
  const t = useT();
  const navigate = useNavigate();
  const [opened, setOpened] = useState<EventDto | null>(null);
  const query = useEvents(siteId, { actions: ['block', 'silent', 'light', 'interactive'] }, from, null);
  const items = useMemo(() => (query.data?.items ?? []).slice(0, count), [query.data, count]);

  return (
    <Card
      size="small"
      title={t('最近的挑战与拒绝')}
      extra={extra ?? <a onClick={() => navigate(`${sitePath(siteId, 'events')}?range=24h`)}>{t('查看全部')}</a>}
      styles={{ body: { padding: 0 } }}
    >
      {query.isPending ? (
        <div style={{ padding: 24, textAlign: 'center' }}>
          <Spin />
        </div>
      ) : query.error ? (
        <div style={{ padding: 16, color: '#cf1322' }}>{errorMessage(query.error)}</div>
      ) : items.length === 0 ? (
        <Empty description={t('最近没有被挑战或拒绝的请求')} style={{ padding: 24 }} />
      ) : (
        <List
          size="small"
          dataSource={items}
          rowKey={(e) => e.id}
          renderItem={(e) => (
            <List.Item style={{ cursor: 'pointer', padding: '10px 16px', gap: 12 }} onClick={() => setOpened(e)}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, minWidth: 0, flexWrap: 'wrap', width: '100%' }}>
                <Typography.Text type="secondary" style={{ fontSize: 12, width: 64, flexShrink: 0 }}>
                  {fmtRelative(e.ts)}
                </Typography.Text>
                <ActionTag event={e} />
                <span className="mshield-mono" style={{ fontSize: 12 }}>
                  {e.ip || '—'}
                </span>
                <span className="mshield-mono" style={{ fontSize: 12, opacity: 0.7, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', flex: 1, minWidth: 80 }}>
                  {e.method} {e.path}
                </span>
                <ReasonTags reasons={e.reasons} max={1} />
              </div>
            </List.Item>
          )}
        />
      )}
      <EventDrawer siteId={siteId} event={opened} onClose={() => setOpened(null)} />
    </Card>
  );
}

/** 排行榜：IP、ASN、路径、国家。只统计被挑战和被拒绝的请求。 */
export function TopSourcesCard({ siteId, from }: { siteId: string; from: string }) {
  const t = useT();
  const navigate = useNavigate();
  const [kind, setKind] = useState<TopKind>('ip');
  const top = useTop(siteId, kind, from, { limit: 8 });

  const drill = (key: string) => {
    const param = kind === 'ip' ? `ip=${encodeURIComponent(key)}` : `q=${encodeURIComponent(key)}`;
    navigate(`${sitePath(siteId, 'events')}?range=24h&${param}`);
  };

  return (
    <Card
      size="small"
      title={t('攻击来源')}
      extra={
        <>
          {(['ip', 'asn', 'path', 'country'] as TopKind[]).map((k) => (
            <Tag.CheckableTag key={k} checked={kind === k} onChange={() => setKind(k)} style={{ marginInlineEnd: 4 }}>
              {{ ip: 'IP', asn: 'ASN', path: t('路径'), country: t('地区') }[k]}
            </Tag.CheckableTag>
          ))}
        </>
      }
      styles={{ body: { padding: 0 } }}
    >
      {top.isPending ? (
        <div style={{ padding: 24, textAlign: 'center' }}>
          <Spin />
        </div>
      ) : top.error ? (
        <div style={{ padding: 16, color: '#cf1322' }}>{errorMessage(top.error)}</div>
      ) : top.data?.items.length ? (
        <List
          size="small"
          dataSource={top.data.items}
          rowKey="key"
          renderItem={(item, index) => (
            <List.Item style={{ cursor: kind === 'ip' || kind === 'asn' || kind === 'path' ? 'pointer' : 'default', padding: '9px 16px', gap: 12 }} onClick={() => (kind === 'country' ? undefined : drill(item.key))}>
              <span style={{ width: 20, opacity: 0.5, fontSize: 12 }}>{index + 1}</span>
              <span className="mshield-mono" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={item.key}>
                {item.key}
              </span>
              <span style={{ fontSize: 12, opacity: 0.7, width: 72, textAlign: 'right' }}>{t('{n} 次', { n: fmtCompact(item.requests) })}</span>
              <span style={{ width: 64, textAlign: 'right' }}>
                {item.blocked > 0 ? <Tag color="error" style={{ marginInlineEnd: 0 }}>{t('拒绝 {n}', { n: fmtInt(item.blocked) })}</Tag> : null}
              </span>
            </List.Item>
          )}
        />
      ) : (
        <Empty description={t('这段时间没有被挑战或拒绝的请求')} style={{ padding: 24 }} />
      )}
    </Card>
  );
}
