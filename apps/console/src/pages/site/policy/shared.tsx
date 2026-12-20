import { App as AntdApp, Button, Popconfirm, Space, Spin, Typography } from 'antd';
import { useNavigate } from 'react-router';
import { SITE_MODE_LABELS, type SiteMode } from '@mshield/protocol';
import { errorMessage } from '../../../api/client';
import { useImpact, usePolicy, useSavePolicy } from '../../../api/queries';
import { fmtCompact, fmtInt } from '../../../components/fmt';
import { sitePath } from '../../../sites/siteNav';

export interface SwitchModeOptions {
  /** 传了就是临时切换，这么多小时后自动回到切换前的模式。 */
  temporaryHours?: number;
  onDone?: () => void;
}

/** 切换处置模式。做法是拿当前生效的策略文档改 mode 再存一个新版本，所以历史里能看到每一次切换。 */
export function useSwitchMode(siteId: string) {
  const policy = usePolicy(siteId);
  const save = useSavePolicy(siteId);
  const { message } = AntdApp.useApp();

  const switchTo = (mode: SiteMode, options?: SwitchModeOptions) => {
    const current = policy.data;
    if (!current) return;
    const from = current.effective.mode;
    const temporary = Boolean(options?.temporaryHours);
    const note = temporary
      ? `临时切换模式：${SITE_MODE_LABELS[from]} → ${SITE_MODE_LABELS[mode]}，${options?.temporaryHours} 小时后恢复`
      : `切换模式：${SITE_MODE_LABELS[from]} → ${SITE_MODE_LABELS[mode]}`;
    save.mutate(
      {
        document: { ...current.effective, mode },
        note,
        ...(options?.temporaryHours ? { expiresAt: new Date(Date.now() + options.temporaryHours * 3_600_000).toISOString() } : {}),
      },
      {
        onSuccess: () => {
          message.success(`已切换到「${SITE_MODE_LABELS[mode]}」模式${temporary ? `，${options?.temporaryHours} 小时后自动恢复` : ''}`);
          options?.onDone?.();
        },
        onError: (err) => message.error(errorMessage(err)),
      },
    );
  };

  return { policy, save, switchTo };
}

/** 观察模式的影响预览：如果现在开启防护，过去 24 小时的流量会被怎么处置。 */
export function ImpactPanel({ siteId, onProtect }: { siteId: string; onProtect?: () => void }) {
  const impact = useImpact(siteId, 24);
  const navigate = useNavigate();

  if (impact.isPending) {
    return (
      <Space style={{ padding: 12 }}>
        <Spin size="small" />
        <Typography.Text type="secondary">正在估算开启防护的影响…</Typography.Text>
      </Space>
    );
  }
  if (impact.error || !impact.data) {
    return <Typography.Text type="danger">{errorMessage(impact.error)}</Typography.Text>;
  }
  const d = impact.data;
  if (d.totalRequests === 0) {
    return <Typography.Text type="secondary">最近 24 小时没有流量，暂时估不出影响。等有真实访问后再来看。</Typography.Text>;
  }

  return (
    <div>
      <Typography.Paragraph style={{ marginBottom: 8 }}>
        最近 24 小时共 {fmtInt(d.totalRequests)} 个请求。如果开启防护：
      </Typography.Paragraph>
      <ul style={{ paddingInlineStart: 20, margin: 0, lineHeight: 1.9 }}>
        <li>
          无感验证 {fmtCompact(d.wouldSilent)} 次，访客基本无感
        </li>
        <li>
          轻量挑战 {fmtCompact(d.wouldLight)} 次，需要 1–3 秒
        </li>
        <li>
          交互验证 {fmtCompact(d.wouldInteractive)} 次，需要滑块或点字
        </li>
        <li>
          <Typography.Text type="danger">直接拒绝 {fmtCompact(d.wouldBlock)} 次</Typography.Text>
        </li>
        <li>
          其中 <Typography.Text type="warning">{d.knownHumanAffected} 个 IP</Typography.Text> 近期通过过人工验证，可能是被误伤的真人
        </li>
      </ul>
      <Space style={{ marginTop: 8 }} wrap>
        {onProtect ? (
          <Popconfirm title="开启防护？" description="从现在起按策略分级处置：放行、挑战或拒绝。" okText="开启" cancelText="再想想" onConfirm={onProtect}>
            <Button type="primary" size="small">
              开启防护
            </Button>
          </Popconfirm>
        ) : null}
        <Button size="small" onClick={() => navigate(sitePath(siteId, 'policy'))}>
          去策略页细调
        </Button>
      </Space>
    </div>
  );
}
