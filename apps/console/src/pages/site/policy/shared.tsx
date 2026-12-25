import { App as AntdApp, Button, Popconfirm, Space, Spin, Typography } from 'antd';
import { useNavigate } from 'react-router';
import { SITE_MODE_LABELS, type SiteMode } from '@mshield/protocol';
import { ApiError, errorDetailText, errorMessage } from '../../../api/client';
import { useImpact, usePolicy, useSavePolicy } from '../../../api/queries';
import { fmtCompact, fmtInt } from '../../../components/fmt';
import { useT, type TFn } from '../../../i18n';
import { sitePath } from '../../../sites/siteNav';

/**
 * 保存策略失败时给人看的一句话。服务端自己带了说明的照它说；下面这两种它说不清楚（或者请求根本到不了它），在这里说。
 * 策略页、挑战外观页、切换处置模式都走这里，提示口径一致。
 * key 是错误码，值是中文原文（也就是 zh-CN 的翻译），其它语言按这条中文在 locale 文件里查。
 */
const SAVE_ERROR_KEY: Record<string, string> = {
  // 请求里的 base64 解不开。正常使用走不到这里，走到了说明页面状态不对，刷新一下就好。
  INVALID_DOCUMENT_BASE64: '策略文档的编码不对，没有保存成功。请刷新页面后再试。',
  // 没有响应体的 403：多半是平台边缘的防火墙把请求当成攻击拦掉了。请求体现在是 base64 的，按理不会再触发；
  // 真出现了要让人知道往哪儿查，而不是只看到一个 403。
  HTTP_403: '请求被拦下了（HTTP 403，服务端没有说明原因）。请刷新页面后再试；一直这样请联系平台管理员。',
};

export function policySaveErrorText(err: unknown, t?: TFn): string {
  const key = err instanceof ApiError ? SAVE_ERROR_KEY[err.code] : undefined;
  if (key) return t ? t(key) : key;
  return [errorMessage(err), err instanceof ApiError ? errorDetailText(err) : ''].filter(Boolean).join('：');
}

export interface SwitchModeOptions {
  /** 传了就是临时切换，这么多小时后自动回到切换前的模式。 */
  temporaryHours?: number;
  onDone?: () => void;
}

/** 切换处置模式。做法是拿当前生效的策略文档改 mode 再存一个新版本，所以历史里能看到每一次切换。 */
export function useSwitchMode(siteId: string) {
  const t = useT();
  const policy = usePolicy(siteId);
  const save = useSavePolicy(siteId);
  const { message } = AntdApp.useApp();

  const switchTo = (mode: SiteMode, options?: SwitchModeOptions) => {
    const current = policy.data;
    if (!current) return;
    const from = current.effective.mode;
    const temporary = Boolean(options?.temporaryHours);
    const note = temporary
      ? t('临时切换模式：{from} → {to}，{hours} 小时后恢复', { from: t(SITE_MODE_LABELS[from]), to: t(SITE_MODE_LABELS[mode]), hours: options?.temporaryHours ?? 0 })
      : t('切换模式：{from} → {to}', { from: t(SITE_MODE_LABELS[from]), to: t(SITE_MODE_LABELS[mode]) });
    save.mutate(
      {
        document: { ...current.effective, mode },
        note,
        ...(options?.temporaryHours ? { expiresAt: new Date(Date.now() + options.temporaryHours * 3_600_000).toISOString() } : {}),
      },
      {
        onSuccess: () => {
          const tail = temporary ? t('，{hours} 小时后自动恢复', { hours: options?.temporaryHours ?? 0 }) : '';
          message.success(`${t('已切换到「{mode}」模式', { mode: t(SITE_MODE_LABELS[mode]) })}${tail}`);
          options?.onDone?.();
        },
        onError: (err) => message.error(policySaveErrorText(err, t)),
      },
    );
  };

  return { policy, save, switchTo };
}

/** 观察模式的影响预览：如果现在开启防护，过去 24 小时的流量会被怎么处置。 */
export function ImpactPanel({ siteId, onProtect }: { siteId: string; onProtect?: () => void }) {
  const t = useT();
  const impact = useImpact(siteId, 24);
  const navigate = useNavigate();

  if (impact.isPending) {
    return (
      <Space style={{ padding: 12 }}>
        <Spin size="small" />
        <Typography.Text type="secondary">{t('正在估算开启防护的影响…')}</Typography.Text>
      </Space>
    );
  }
  if (impact.error || !impact.data) {
    return <Typography.Text type="danger">{errorMessage(impact.error)}</Typography.Text>;
  }
  const d = impact.data;
  if (d.totalRequests === 0) {
    return <Typography.Text type="secondary">{t('最近 24 小时没有流量，暂时估不出影响。等有真实访问后再来看。')}</Typography.Text>;
  }

  return (
    <div>
      <Typography.Paragraph style={{ marginBottom: 8 }}>
        {t('最近 24 小时共 {n} 个请求。如果开启防护：', { n: fmtInt(d.totalRequests) })}
      </Typography.Paragraph>
      <ul style={{ paddingInlineStart: 20, margin: 0, lineHeight: 1.9 }}>
        <li>{t('无感验证 {n} 次，访客基本无感', { n: fmtCompact(d.wouldSilent) })}</li>
        <li>{t('轻量挑战 {n} 次，需要 1–3 秒', { n: fmtCompact(d.wouldLight) })}</li>
        <li>{t('交互验证 {n} 次，需要滑块或点字', { n: fmtCompact(d.wouldInteractive) })}</li>
        <li>
          <Typography.Text type="danger">{t('直接拒绝 {n} 次', { n: fmtCompact(d.wouldBlock) })}</Typography.Text>
        </li>
        <li>{t('其中 {n} 个 IP 近期通过过人工验证，可能是被误伤的真人', { n: d.knownHumanAffected })}</li>
      </ul>
      <Space style={{ marginTop: 8 }} wrap>
        {onProtect ? (
          <Popconfirm
            title={t('开启防护？')}
            description={t('从现在起按策略分级处置：放行、挑战或拒绝。')}
            okText={t('开启')}
            cancelText={t('再想想')}
            onConfirm={onProtect}
          >
            <Button type="primary" size="small">
              {t('开启防护')}
            </Button>
          </Popconfirm>
        ) : null}
        <Button size="small" onClick={() => navigate(sitePath(siteId, 'policy'))}>
          {t('去策略页细调')}
        </Button>
      </Space>
    </div>
  );
}
