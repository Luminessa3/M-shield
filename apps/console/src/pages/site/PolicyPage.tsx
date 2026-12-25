import { Alert, App as AntdApp, Button, Card, Col, DatePicker, Divider, Input, InputNumber, Modal, Radio, Row, Select, Space, Switch, Tag, Typography } from 'antd';
import dayjs, { type Dayjs } from 'dayjs';
import { useState, type ReactNode } from 'react';
import { useOutletContext } from 'react-router';
import { SITE_MODES, SITE_MODE_HINTS, SITE_MODE_LABELS, type PolicyDocument, type SiteMode } from '@mshield/protocol';
import { errorMessage } from '../../api/client';
import { usePolicy, useSavePolicy } from '../../api/queries';
import { TRAFFIC_COLORS } from '../../components/TrafficChart';
import { CenteredLoading, ErrorState } from '../../components/Page';
import { useT, type TFn } from '../../i18n';
import { ListsSection } from './policy/ListsSection';
import { PathRulesEditor } from './policy/PathRulesEditor';
import { CustomRulesEditor } from './policy/CustomRulesEditor';
import { CUSTOM_RULE_LIMIT, readCustomRules, withCustomRules } from './policy/customRules';
import { VersionsSection } from './policy/VersionsSection';
import { ImpactPanel, policySaveErrorText } from './policy/shared';
import type { SiteOutletContext } from './SiteLayout';

function Field({ label, hint, children }: { label: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div style={{ minWidth: 150, flex: 1 }}>
      <div style={{ fontSize: 13, marginBottom: 4 }}>{label}</div>
      {children}
      {hint ? <div style={{ fontSize: 12, opacity: 0.6, marginTop: 4 }}>{hint}</div> : null}
    </div>
  );
}

/** 把四个阈值画成一条色带：一眼看出多大风险分会落到哪种处置。 */
function ThresholdBar({ t: thresholds }: { t: PolicyDocument['thresholds'] }) {
  const t = useT();
  // 色带上的短名：中文原文就是翻译 key（放行 / 无感 / 轻量 / 交互 / 拒绝）。
  const segments = [
    { from: 0, to: thresholds.silent, label: '放行', color: TRAFFIC_COLORS.pass },
    { from: thresholds.silent, to: thresholds.light, label: '无感', color: TRAFFIC_COLORS.silent },
    { from: thresholds.light, to: thresholds.interactive, label: '轻量', color: TRAFFIC_COLORS.light },
    { from: thresholds.interactive, to: thresholds.block, label: '交互', color: TRAFFIC_COLORS.interactive },
    { from: thresholds.block, to: 100, label: '拒绝', color: TRAFFIC_COLORS.block },
  ];
  return (
    <div style={{ margin: '4px 4px 16px' }}>
      <div className="mshield-threshold-bar">
        {segments.map((s) => (
          <span key={s.label} title={`${t(s.label)}：${s.from}–${s.to}`} style={{ width: `${Math.max(0, s.to - s.from)}%`, background: s.color, opacity: 0.85 }} />
        ))}
      </div>
      <div className="mshield-threshold-scale">
        <span style={{ left: 0, transform: 'none' }}>0</span>
        {(['silent', 'light', 'interactive', 'block'] as const).map((k) => (
          <span key={k} style={{ left: `${thresholds[k]}%` }}>
            {thresholds[k]}
          </span>
        ))}
        <span style={{ right: 0, transform: 'none' }}>100</span>
      </div>
    </div>
  );
}

/** 交互题型：label 是中文原文（翻译 key）。 */
const INTERACTIVE_TYPES: { value: PolicyDocument['challenge']['interactiveType']; label: string; stage?: string }[] = [
  { value: 'auto', label: '自动（滑块、点字、蓄力、接力、闪现随机）' },
  { value: 'slider', label: '滑块拼图' },
  { value: 'click-text', label: '点字' },
  { value: 'hold', label: '按住松手（蓄力）' },
  { value: 'chain', label: '三步接力（每步一个字）' },
  { value: 'flash', label: '闪现（提示只显示一小会儿）' },
];

/**
 * 策略页。左边改的是「草稿」，保存后才生成新版本并生效。
 * 没保存的修改会被明确标出来，避免以为改了其实没生效。
 */
export function PolicyPage() {
  const t = useT();
  const { site } = useOutletContext<SiteOutletContext>();
  const policy = usePolicy(site.id);
  const save = useSavePolicy(site.id);
  const { message } = AntdApp.useApp();

  const [draft, setDraft] = useState<PolicyDocument | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [note, setNote] = useState('');
  const [temporary, setTemporary] = useState(false);
  const [expiresAt, setExpiresAt] = useState<Dayjs | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  if (policy.isPending) return <CenteredLoading />;
  if (policy.error || !policy.data) return <ErrorState detail={errorMessage(policy.error)} onRetry={() => void policy.refetch()} />;

  const state = policy.data;
  const effective = state.effective;
  const doc = draft ?? effective;
  const dirty = draft !== null && JSON.stringify(draft) !== JSON.stringify(effective);
  const edit = (fn: (d: PolicyDocument) => PolicyDocument) => setDraft(fn(doc));
  const num = (value: number | null) => value ?? 0;

  const openSave = () => {
    setNote('');
    setTemporary(false);
    setExpiresAt(dayjs().add(1, 'hour'));
    setSaveError(null);
    setSaveOpen(true);
  };

  const confirmSave = () => {
    if (!draft) return;
    if (temporary && (!expiresAt || !expiresAt.isAfter(dayjs()))) {
      setSaveError(t('临时策略的到期时间必须晚于现在'));
      return;
    }
    save.mutate(
      { document: draft, note: note.trim() || undefined, expiresAt: temporary ? expiresAt?.toISOString() ?? null : null },
      {
        onSuccess: () => {
          message.success(temporary ? t('临时策略已生效，到期后自动恢复') : t('策略已保存并生效'));
          setDraft(null);
          setSaveOpen(false);
        },
        onError: (err) => setSaveError(policySaveErrorText(err, t)),
      },
    );
  };

  return (
    <>
      {state.expiresAt ? (
        <Alert
          type="warning"
          showIcon
          style={{ marginBottom: 12 }}
          message={t('当前生效的是临时策略（v{version}）', { version: state.activeVersion })}
          description={t('到期后会自动回到 v{version}。', { version: state.revertToVersion ?? '—' })}
        />
      ) : null}

      <Row gutter={[16, 16]} align="top">
        <Col xs={24} xl={15}>
          <Space direction="vertical" size={16} style={{ width: '100%' }}>
            <Card size="small" title={t('处置模式')} extra={dirty ? <Tag color="processing">{t('有未保存的修改')}</Tag> : null}>
              <Radio.Group
                value={doc.mode}
                onChange={(e) => edit((d) => ({ ...d, mode: e.target.value as SiteMode }))}
                optionType="button"
                buttonStyle="solid"
                options={SITE_MODES.map((m) => ({ value: m, label: t(SITE_MODE_LABELS[m]) }))}
                aria-label={t('处置模式')}
              />
              <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: doc.mode === 'observe' ? 12 : 0 }}>
                {t(SITE_MODE_HINTS[doc.mode])}
              </Typography.Paragraph>
              {doc.mode === 'observe' ? <ImpactPanel siteId={site.id} /> : null}
            </Card>

            <Card size="small" title={t('分级阈值')} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('风险分 0–100')}</Typography.Text>}>
              <ThresholdBar t={doc.thresholds} />
              <Space wrap size={[16, 16]} style={{ width: '100%' }}>
                <Field label={t('无感验证不低于')} hint={t('低于它直接放行')}>
                  <InputNumber min={0} max={100} value={doc.thresholds.silent} onChange={(v) => edit((d) => ({ ...d, thresholds: { ...d.thresholds, silent: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('轻量挑战不低于')}>
                  <InputNumber min={0} max={100} value={doc.thresholds.light} onChange={(v) => edit((d) => ({ ...d, thresholds: { ...d.thresholds, light: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('交互验证不低于')}>
                  <InputNumber min={0} max={100} value={doc.thresholds.interactive} onChange={(v) => edit((d) => ({ ...d, thresholds: { ...d.thresholds, interactive: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('拒绝不低于')}>
                  <InputNumber min={0} max={100} value={doc.thresholds.block} onChange={(v) => edit((d) => ({ ...d, thresholds: { ...d.thresholds, block: num(v) } }))} style={{ width: '100%' }} />
                </Field>
              </Space>
              <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
                {t('四个值要从小到大。想关掉某一级，把它和下一级设成一样即可。')}
              </Typography.Paragraph>
            </Card>

            <Card size="small" title={t('速率与预算')}>
              <Space wrap size={[16, 16]} style={{ width: '100%' }}>
                <Field label={t('单 IP 每分钟请求上限')} hint={t('超过就发起验证')}>
                  <InputNumber min={1} max={100000} value={doc.rateLimits.perIpPerMinute} onChange={(v) => edit((d) => ({ ...d, rateLimits: { ...d.rateLimits, perIpPerMinute: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('单令牌每分钟请求上限')} hint={t('防止「验证一次、刷一万次」')}>
                  <InputNumber min={1} max={100000} value={doc.rateLimits.perTokenPerMinute} onChange={(v) => edit((d) => ({ ...d, rateLimits: { ...d.rateLimits, perTokenPerMinute: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('单 IP 每分钟验证次数上限')} hint={t('防止靠反复索取验证码来烧流量')}>
                  <InputNumber min={1} max={1000} value={doc.rateLimits.challengePerIpPerMinute} onChange={(v) => edit((d) => ({ ...d, rateLimits: { ...d.rateLimits, challengePerIpPerMinute: num(v) } }))} style={{ width: '100%' }} />
                </Field>
              </Space>
            </Card>

            <Card size="small" title={t('令牌与工作量证明')}>
              <Space wrap size={[16, 16]} style={{ width: '100%' }}>
                <Field label={t('令牌有效期（分钟）')} hint={t('有活动会自动续期')}>
                  <InputNumber min={1} max={1440} value={doc.token.ttlMinutes} onChange={(v) => edit((d) => ({ ...d, token: { ...d.token, ttlMinutes: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('令牌最长（小时）')} hint={t('连续使用也不超过这个时长')}>
                  <InputNumber min={1} max={72} value={doc.token.maxHours} onChange={(v) => edit((d) => ({ ...d, token: { ...d.token, maxHours: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('基础难度（前导零位数）')} hint={t('越高越费算力，也越慢')}>
                  <InputNumber min={8} max={24} value={doc.pow.baseBits} onChange={(v) => edit((d) => ({ ...d, pow: { ...d.pow, baseBits: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('手机难度上限')}>
                  <InputNumber min={8} max={26} value={doc.pow.maxBitsMobile} onChange={(v) => edit((d) => ({ ...d, pow: { ...d.pow, maxBitsMobile: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('攻击时放大倍数上限')} hint={t('被攻击时难度自动上调的最大倍数')}>
                  <InputNumber min={1} max={16} value={doc.pow.attackMultiplier} onChange={(v) => edit((d) => ({ ...d, pow: { ...d.pow, attackMultiplier: num(v) } }))} style={{ width: '100%' }} />
                </Field>
              </Space>
            </Card>

            <Card size="small" title={t('验证设置')}>
              <Space wrap size={[16, 16]} style={{ width: '100%' }} align="start">
                <Field label={t('交互验证题型')} hint={t('高风险时用哪种题型')}>
                  <Select
                    value={doc.challenge.interactiveType}
                    onChange={(v) => edit((d) => ({ ...d, challenge: { ...d.challenge, interactiveType: v } }))}
                    options={INTERACTIVE_TYPES.map((o) => ({ value: o.value, label: o.stage ? t('{name}（{stage} 上线）', { name: t(o.label), stage: o.stage }) : t(o.label) }))}
                    style={{ width: '100%' }}
                    aria-label={t('交互验证题型')}
                  />
                </Field>
                <Field label={t('最多验证几次')} hint={t('用尽后暂时拒绝，避免死循环')}>
                  <InputNumber min={1} max={10} value={doc.challenge.maxAttempts} onChange={(v) => edit((d) => ({ ...d, challenge: { ...d.challenge, maxAttempts: num(v) } }))} style={{ width: '100%' }} />
                </Field>
                <Field label={t('连错后的限流时长（分钟）')} hint={t('连错到上限后，这个访客多少分钟内不能再验证。0 表示只拒到当前这一分钟结束。')}>
                  <InputNumber
                    min={0}
                    max={1440}
                    value={doc.challenge.failBlockMinutes}
                    onChange={(v) => edit((d) => ({ ...d, challenge: { ...d.challenge, failBlockMinutes: num(v) } }))}
                    style={{ width: '100%' }}
                    aria-label={t('连错后的限流时长')}
                  />
                </Field>
                <Field label={t('闪现提示时长（毫秒）')} hint={t('提示显示多久。放宽它不影响安全性：判定看的是「提示隐藏后再 6 秒」，不是这一段；看得清比看得快重要。')}>
                  <InputNumber
                    min={500}
                    max={3000}
                    step={100}
                    value={doc.challenge.flashHintMs}
                    onChange={(v) => edit((d) => ({ ...d, challenge: { ...d.challenge, flashHintMs: num(v) } }))}
                    style={{ width: '100%' }}
                    aria-label={t('闪现提示时长')}
                  />
                </Field>
                <Field label={t('搜索引擎蜘蛛')} hint={t('验证通过指反向 DNS 确认是搜索蜘蛛')}>
                  <Radio.Group
                    value={doc.searchEngineBots}
                    onChange={(e) => edit((d) => ({ ...d, searchEngineBots: e.target.value }))}
                    options={[
                      { value: 'allow-verified', label: t('验证通过就放行') },
                      { value: 'treat-as-normal', label: t('按普通流量处理') },
                    ]}
                  />
                </Field>
              </Space>
            </Card>
          </Space>
        </Col>

        <Col xs={24} xl={9}>
          <Card size="small" title={t('防护规则')}>
            <div style={{ marginBottom: 6 }}>{t('蜜罐路径')}</div>
            <Select
              mode="tags"
              value={doc.waf.honeypotPaths}
              onChange={(values: string[]) => edit((d) => ({ ...d, waf: { ...d.waf, honeypotPaths: values.map((v) => v.trim().toLowerCase()).filter(Boolean) } }))}
              tokenSeparators={[',', ' ', '\n']}
              open={false}
              suffixIcon={null}
              style={{ width: '100%' }}
              placeholder={t('以 / 开头，输入后回车添加')}
              aria-label={t('蜜罐路径')}
            />
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 8, marginBottom: 0 }}>
              {t('正常访客不会访问这些地址，访问了直接拒绝，并且把来源记下来。一行一个，不区分大小写。清单太短会误伤，别加')}{' '}
              <span className="mshield-mono">/a</span> {t('这种。')}
            </Typography.Paragraph>
            <Divider style={{ margin: '12px 0' }} />
            <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
              {t('带路径穿越、SQL 注入、跨站脚本这类扫描器特征的请求，不在这里配，防护盾一律直接拒绝。')}
            </Typography.Paragraph>
          </Card>
        </Col>
      </Row>

      <Card size="small" title={t('路径规则')} style={{ marginTop: 16 }} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('先于阈值生效')}</Typography.Text>}>
        <PathRulesEditor rules={doc.pathRules} onChange={(pathRules) => edit((d) => ({ ...d, pathRules }))} />
        <Divider style={{ margin: '12px 0' }} />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginBottom: 0 }}>
          {t('常见用法：给')} <span className="mshield-mono">/healthz</span> {t('设「完全跳过」；给')} <span className="mshield-mono">/login</span>、
          <span className="mshield-mono">/api/order</span> {t('设「至少交互验证」。')}
          {t('「每分钟每 IP 上限」留空表示不限；填了就只对命中的路径按这个更严的上限限速，用来单独收紧登录、下单这类接口。')}
        </Typography.Paragraph>
      </Card>

      <Card size="small" title={t('自定义规则')} style={{ marginTop: 16 }} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('先于阈值和路径规则生效')}</Typography.Text>}>
        <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
          {t('一条规则可以同时限定路径、方法、UA、IP、国家、ASN。从上到下逐条匹配，命中第一条就按它的动作处置，后面的不再看。最多 {n} 条。', { n: CUSTOM_RULE_LIMIT })}
        </Typography.Paragraph>
        <CustomRulesEditor rules={readCustomRules(doc)} onChange={(rules) => edit((d) => withCustomRules(d, rules))} />
        <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
          {t('想临时放开某条规则，把右边的开关关掉即可，不用删掉再重加。改完同样要「保存为新版本」。')}
        </Typography.Paragraph>
      </Card>

      <Card size="small" title={t('名单')} style={{ marginTop: 16 }}>
        <ListsSection siteId={site.id} />
      </Card>

      <Card size="small" title={t('版本历史')} style={{ marginTop: 16 }} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('当前生效 v{version}', { version: state.activeVersion })}</Typography.Text>}>
        <VersionsSection siteId={site.id} />
      </Card>

      {dirty ? (
        <div className="mshield-sticky-bar">
          <Typography.Text>
            {t('有未保存的修改。')}
            {doc.mode !== effective.mode ? (
              <Tag color="warning" style={{ marginInlineStart: 8 }}>
                {t('保存后模式从「{from}」变为「{to}」', { from: t(SITE_MODE_LABELS[effective.mode]), to: t(SITE_MODE_LABELS[doc.mode]) })}
              </Tag>
            ) : null}
          </Typography.Text>
          <Space>
            <Button onClick={() => setDraft(null)}>{t('放弃修改')}</Button>
            <Button type="primary" onClick={openSave}>
              {t('保存为新版本')}
            </Button>
          </Space>
        </div>
      ) : null}

      <Modal
        open={saveOpen}
        title={t('保存策略')}
        okText={t('保存并生效')}
        cancelText={t('再改改')}
        confirmLoading={save.isPending}
        onOk={confirmSave}
        onCancel={() => setSaveOpen(false)}
        destroyOnClose
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div>
            <div style={{ marginBottom: 4 }}>{t('变更说明')}</div>
            <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder={t('例如：放宽拒绝阈值到 85')} />
            <div style={{ fontSize: 12, opacity: 0.6, marginTop: 4 }}>{t('会记进版本历史，方便以后回溯。')}</div>
          </div>
          <div>
            <Space>
              <Switch checked={temporary} onChange={setTemporary} aria-label={t('临时生效')} />
              <span>{t('临时生效')}</span>
            </Space>
            <div style={{ fontSize: 12, opacity: 0.6, marginTop: 4 }}>{t('到期后自动回到现在生效的 v{version}。适合临时放宽或临时调严。', { version: state.activeVersion })}</div>
          </div>
          {temporary ? (
            <div>
              <div style={{ marginBottom: 4 }}>{t('到期时间')}</div>
              <DatePicker showTime value={expiresAt} onChange={setExpiresAt} minDate={dayjs()} disabledDate={(d) => d.isBefore(dayjs(), 'day')} style={{ width: '100%' }} />
            </div>
          ) : null}
          {saveError ? <Alert type="error" showIcon message={t('没有保存成功')} description={saveError} /> : null}
        </div>
      </Modal>
    </>
  );
}
