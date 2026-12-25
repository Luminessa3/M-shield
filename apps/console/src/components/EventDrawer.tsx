import { App as AntdApp, Button, Descriptions, Divider, Drawer, Dropdown, Empty, Progress, Table, Tag, Timeline, Tooltip, Typography } from 'antd';
import { StopOutlined, MoreOutlined, PlusCircleOutlined } from '@ant-design/icons';
import { useMemo } from 'react';
import type { ColumnsType } from 'antd/es/table';
import type { EventDto } from '@mshield/protocol';
import { errorMessage } from '../api/client';
import { useCreateListEntry, type CreateListEntryInput } from '../api/queries';
import { ActionTag, ReasonTag, reasonSummary } from './tags';
import { VERDICT_LABEL, parseTrace, type TraceSignal } from './trace';
import { ellipsis, fmtBytes, fmtFullDateTime, fmtMs } from './fmt';
import { useT, type TFn } from '../i18n';

interface Props {
  siteId: string;
  /** 传 null 时抽屉关闭。 */
  event: EventDto | null;
  onClose: () => void;
}

/** 下拉里那几档时长。label 是中文原文（翻译 key），key 用它拼，所以换了语言也不会串。 */
const DURATIONS: { key: string; label: string; minutes: number | null }[] = [
  { key: '10m', label: '10 分钟', minutes: 10 },
  { key: '1h', label: '1 小时', minutes: 60 },
  { key: '1d', label: '1 天', minutes: 1_440 },
  { key: 'forever', label: '永久', minutes: null },
];

/** 「封禁 / 加白」按钮。下拉里选时长，选完立即生效。 */
export function ListActions({ siteId, event, size = 'small' }: { siteId: string; event: EventDto; size?: 'small' | 'middle' }) {
  const t = useT();
  const create = useCreateListEntry(siteId);
  const { message } = AntdApp.useApp();
  const apply = (input: CreateListEntryInput, done: string) => {
    create.mutate(input, {
      onSuccess: () => message.success(done),
      onError: (err) => message.error(errorMessage(err)),
    });
  };
  const disabled = !event.ip;

  return (
    <Dropdown
      disabled={disabled}
      menu={{
        items: [
          {
            key: 'block',
            label: t('封禁此 IP'),
            icon: <StopOutlined />,
            children: DURATIONS.map((d) => ({
              key: `block-${d.key}`,
              label: t(d.label),
              onClick: () =>
                apply(
                  { action: 'block', selectorType: 'ip', selectorValue: event.ip, ttlMinutes: d.minutes, note: t('来自安全事件 {id}', { id: event.id }) },
                  d.minutes === null ? t('已封禁 {ip}，长期有效', { ip: event.ip }) : t('已封禁 {ip}，{ttl}后到期', { ip: event.ip, ttl: t(d.label) }),
                ),
            })),
          },
          {
            key: 'allow',
            label: t('加白此 IP'),
            icon: <PlusCircleOutlined />,
            children: DURATIONS.map((d) => ({
              key: `allow-${d.key}`,
              label: t(d.label),
              onClick: () => apply({ action: 'allow', selectorType: 'ip', selectorValue: event.ip, ttlMinutes: d.minutes, note: t('来自安全事件 {id}', { id: event.id }) }, t('已加白 {ip}', { ip: event.ip })),
            })),
          },
        ],
      }}
      trigger={['click']}
    >
      <Button size={size} icon={<MoreOutlined />} loading={create.isPending}>
        {t('封禁 / 加白')}
      </Button>
    </Dropdown>
  );
}

/** 判定过程里那张信号表的列。写成函数是因为列标题要跟着语言走。 */
function signalColumns(t: TFn): ColumnsType<TraceSignal> {
  return [
    { title: t('信号'), dataIndex: 'label', key: 'label', render: (label: string) => t(label) },
    {
      title: t('结果'),
      key: 'hit',
      width: 80,
      render: (_, s) =>
        s.hit === undefined ? (
          <span style={{ opacity: 0.45 }}>—</span>
        ) : (
          <Tag color={s.hit ? 'warning' : 'success'} style={{ marginInlineEnd: 0 }}>
            {s.hit ? t('命中') : t('未命中')}
          </Tag>
        ),
    },
    {
      title: t('权重'),
      dataIndex: 'weight',
      key: 'weight',
      width: 90,
      align: 'right',
      render: (w: number | undefined) => (w === undefined ? <span style={{ opacity: 0.45 }}>—</span> : <span style={{ color: w > 0 ? '#cf1322' : '#389e0d', fontWeight: 600 }}>{w > 0 ? '+' : ''}{w}</span>),
    },
    { title: t('说明'), dataIndex: 'detail', key: 'detail', render: (d?: string) => d ?? <span style={{ opacity: 0.45 }}>—</span> },
  ];
}

/** 单条事件的判定详情：请求信息、处置原因、判定过程、原始记录。 */
export function EventDrawer({ siteId, event, onClose }: Props) {
  const t = useT();
  const trace = useMemo(() => parseTrace(event?.trace), [event?.trace]);
  const columns = useMemo(() => signalColumns(t), [t]);

  return (
    <Drawer open={event !== null} onClose={onClose} width={600} destroyOnClose title={event ? (event.kind === 'challenge' ? t('验证记录') : t('请求记录')) : ''} extra={event ? <ListActions siteId={siteId} event={event} /> : null}>
      {event ? (
        <>
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {t('事件 #{id} · {at}', { id: event.id, at: fmtFullDateTime(event.ts) })}
          </Typography.Text>
          <Descriptions column={1} size="small" bordered style={{ marginTop: 12 }} items={[
            { key: 'ip', label: t('访客 IP'), children: <span className="mshield-mono">{event.ip || '—'}{event.country ? ` · ${event.country}` : ''}{event.asn ? ` · ${event.asn}` : ''}</span> },
            { key: 'req', label: t('请求'), children: <span className="mshield-mono">{event.method ?? '—'} {event.path ?? '—'}{event.status ? ` → ${event.status}` : ''}</span> },
            { key: 'ua', label: 'User-Agent', children: <Tooltip title={event.ua ?? undefined}><span style={{ wordBreak: 'break-all' }}>{event.ua ? ellipsis(event.ua, 90) : '—'}</span></Tooltip> },
            { key: 'token', label: t('持有效令牌'), children: event.hasToken ? t('是') : t('否') },
            { key: 'device', label: t('设备指纹'), children: event.device ? <span className="mshield-mono">{event.device}</span> : '—' },
            ...(event.kind === 'request' ? [{ key: 'bytes', label: t('发出字节'), children: fmtBytes(event.bytes) }] : []),
            ...(event.challenge ? [{ key: 'challenge', label: t('验证'), children: `${event.challenge.type} · ${event.challenge.outcome}${event.challenge.ms != null ? ` · ${fmtMs(event.challenge.ms)}` : ''}${event.challenge.attempts != null ? ` · ${t('第 {n} 次', { n: event.challenge.attempts })}` : ''}` }] : []),
            ...(event.mode === 'observe' && event.wouldAction ? [{ key: 'would', label: t('开启防护后本来会'), children: <ActionTag event={{ action: event.wouldAction, challenge: null }} /> }] : []),
          ]} />

          <Divider orientation="left" plain>
            {t('处置与原因')}
          </Divider>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12, marginBottom: 12 }}>
            <ActionTag event={event} />
            <span style={{ fontSize: 13 }}>{reasonSummary(event.reasons, t)}</span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
            <span style={{ fontSize: 13, width: 56 }}>{t('风险分')}</span>
            <Progress percent={event.score} size="small" status={event.score >= 65 ? 'exception' : 'normal'} style={{ flex: 1, margin: 0 }} />
            <span className="mshield-mono" style={{ width: 28, textAlign: 'right' }}>{event.score}</span>
          </div>
          <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap', marginTop: 10 }}>
            {event.reasons.map((code) => (
              <ReasonTag key={code} code={code} />
            ))}
          </div>

          <Divider orientation="left" plain>
            {t('判定过程')}
          </Divider>
          {trace.stages.length === 0 ? (
            <Typography.Text type="secondary">{t('这条事件没有附带判定过程。网关上报时带上 trace，这里会显示每一步的结论。')}</Typography.Text>
          ) : (
            <Timeline
              items={trace.stages.map((s) => {
                const verdict = s.verdict ? VERDICT_LABEL[s.verdict] : undefined;
                return {
                  color: verdict?.tone === 'success' ? 'green' : verdict?.tone === 'error' ? 'red' : verdict?.tone === 'warning' ? 'orange' : 'gray',
                  children: (
                    <div>
                      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
                        <span style={{ fontWeight: 600 }}>{t(s.title)}</span>
                        {verdict ? (
                          <Tag color={verdict.tone} style={{ marginInlineEnd: 0 }}>
                            {t(verdict.label)}
                          </Tag>
                        ) : null}
                      </div>
                      {s.summary ? (
                        <div style={{ fontSize: 12, opacity: 0.7 }}>{s.summary}</div>
                      ) : null}
                    </div>
                  ),
                };
              })}
            />
          )}
          {trace.signals.length > 0 ? <Table<TraceSignal> rowKey="key" size="small" pagination={false} columns={columns} dataSource={trace.signals} style={{ marginTop: 8 }} /> : null}

          {event.trace ? (
            <>
              <Divider orientation="left" plain>
                {t('原始记录')}
              </Divider>
              <pre className="mshield-pre">{JSON.stringify(event.trace, null, 2)}</pre>
            </>
          ) : null}
        </>
      ) : (
        <Empty />
      )}
    </Drawer>
  );
}
