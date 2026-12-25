import { App as AntdApp, Alert, Button, Card, Col, ColorPicker, Form, Input, Popconfirm, Row, Space, Typography } from 'antd';
import { useState } from 'react';
import { useOutletContext } from 'react-router';
import type { ChallengeAppearance, PolicyDocument } from '@mshield/protocol';
import { errorMessage } from '../../api/client';
import { useIntegration, usePolicy, useSavePolicy } from '../../api/queries';
import { CenteredLoading, ErrorState } from '../../components/Page';
import { useT } from '../../i18n';
import { sitePath } from '../../sites/siteNav';
import type { SiteOutletContext } from './SiteLayout';
import { policySaveErrorText } from './policy/shared';

/**
 * 默认外观是**内容**（会存进策略、访客看到的就是这几句话），不跟着控制台语言变：
 * 站长切成英文只是自己看英文界面，不该顺手把线上验证页的文案改成英文。
 * 想改就自己填——字段下面的说明会告诉他在改什么。
 */
const DEFAULTS: ChallengeAppearance = { title: '正在验证您的访问', description: '为了保护网站安全，请稍等片刻，完成验证后自动进入。', brandColor: '#3b6cf6' };

/**
 * 挑战页的外观：标题、说明、主题色。左边改，右边实时预览，保存后生成新的策略版本。
 * 这几项存在策略文档里，所以也跟着策略的版本历史走，能回退。
 */
export function ChallengeAppearancePage() {
  const t = useT();
  const { site } = useOutletContext<SiteOutletContext>();
  const policy = usePolicy(site.id);
  const integration = useIntegration();
  const save = useSavePolicy(site.id);
  const { message } = AntdApp.useApp();
  const [form] = Form.useForm<{ appearance: ChallengeAppearance }>();
  const [error, setError] = useState<string | null>(null);
  // 钩子必须写在提前返回之前。数据加载中时先返回「加载中」，这时下面的钩子一个都不能少调用：
  // 否则加载完的前后两次渲染钩子数量不一样，React 内部的状态会错位，表现为无限渲染（React error #310）。
  const watched = Form.useWatch('appearance', form);

  if (policy.isPending || integration.isPending) return <CenteredLoading />;
  if (policy.error || !policy.data) return <ErrorState detail={errorMessage(policy.error)} onRetry={() => void policy.refetch()} />;

  const effective = policy.data.effective;
  const current = effective.challenge.appearance;
  const values = watched ?? current;
  const dirty = JSON.stringify(values) !== JSON.stringify(current);

  const submit = (appearance: ChallengeAppearance) => {
    const document: PolicyDocument = { ...effective, challenge: { ...effective.challenge, appearance } };
    // 版本说明也会进版本历史，所以跟着界面语言走。
    save.mutate(
      { document, note: t('调整挑战外观') },
      {
        onSuccess: () => {
          message.success(t('外观已保存并生效'));
          setError(null);
        },
        onError: (err) => setError(policySaveErrorText(err, t)),
      },
    );
  };

  return (
    <Row gutter={[16, 16]} align="top">
      <Col xs={24} xl={10}>
        <Form<{ appearance: ChallengeAppearance }>
          form={form}
          layout="vertical"
          requiredMark={false}
          initialValues={{ appearance: { ...DEFAULTS, ...current } }}
          onFinish={(v) => submit(v.appearance)}
        >
          <Card size="small" title={t('文案与颜色')}>
            <Form.Item name={['appearance', 'title']} label={t('标题')} rules={[{ required: true, whitespace: true, message: t('请填写标题') }, { max: 60, message: t('最多 60 个字符') }]}>
              <Input maxLength={60} showCount />
            </Form.Item>
            <Form.Item
              name={['appearance', 'description']}
              label={t('说明')}
              rules={[{ max: 160, message: t('最多 160 个字符') }]}
              extra={t('一句话就够。访客只想尽快进去，不想读长篇说明。')}
            >
              <Input.TextArea rows={3} maxLength={160} showCount />
            </Form.Item>
            <Form.Item
              name={['appearance', 'brandColor']}
              label={t('主题色')}
              rules={[{ required: true, message: t('请选择颜色') }]}
              extra={t('用在左上角的标识上。选一个和你网站接近的颜色，访客会更安心。')}
            >
              <ColorPicker format="hex" showText allowClear={false} disabledAlpha onChangeComplete={(c) => form.setFieldValue(['appearance', 'brandColor'], c.toHexString())} />
            </Form.Item>
            <Space wrap>
              <Button type="primary" htmlType="submit" loading={save.isPending} disabled={!dirty}>
                {t('保存并生效')}
              </Button>
              <Button disabled={!dirty} onClick={() => form.setFieldsValue({ appearance: current })}>
                {t('放弃修改')}
              </Button>
              <Popconfirm title={t('恢复成默认文案和颜色？')} okText={t('恢复默认')} cancelText={t('取消')} onConfirm={() => form.setFieldsValue({ appearance: DEFAULTS })}>
                <Button>{t('恢复默认')}</Button>
              </Popconfirm>
            </Space>
            {error ? <Alert type="error" showIcon style={{ marginTop: 12 }} message={t('没有保存成功')} description={error} /> : null}
          </Card>
          <Typography.Paragraph type="secondary" style={{ fontSize: 12, marginTop: 12, marginBottom: 0 }}>
            {t('外观是策略的一部分，会进版本历史。想回到之前的样式，到「')}
            <a href={sitePath(site.id, 'policy')}>{t('策略')}</a>
            {t('」页回退版本即可。')}
          </Typography.Paragraph>
        </Form>
      </Col>
      <Col xs={24} xl={14}>
        <Card size="small" title={t('预览')} extra={<Typography.Text type="secondary" style={{ fontSize: 12 }}>{t('访客看到的就是这个样子')}</Typography.Text>}>
          <ChallengePreview appearance={{ ...DEFAULTS, ...values }} sampleBackground={integration.data?.sampleBackground ?? null} />
        </Card>
      </Col>
    </Row>
  );
}

/** 挑战页的静态预览。样式和真正的挑战页（api/src/shield/page.ts）保持一致。 */
function ChallengePreview({ appearance, sampleBackground }: { appearance: ChallengeAppearance; sampleBackground: string | null }) {
  const t = useT();
  const color = /^#[0-9a-fA-F]{6}$/.test(appearance.brandColor) ? appearance.brandColor : DEFAULTS.brandColor;
  return (
    <div
      style={{
        background: '#eef1f6',
        borderRadius: 12,
        padding: '28px 16px',
        display: 'flex',
        justifyContent: 'center',
        colorScheme: 'light',
        fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", "Segoe UI", Roboto, sans-serif',
      }}
    >
      <div style={{ width: '100%', maxWidth: 400, background: '#fff', color: '#1a1d23', border: '1px solid #e5e7eb', borderRadius: 16, padding: '28px 24px 20px', boxShadow: '0 10px 30px rgba(0,0,0,.06)', fontSize: 15, lineHeight: 1.6 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 600, fontSize: 13, color: '#6b7280', marginBottom: 18 }}>
          <span style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center', width: 24, height: 24, borderRadius: 7, background: color, color: '#fff', fontSize: 13, fontWeight: 700 }}>M</span>
          <span>M-Shield</span>
        </div>
        <h1 style={{ fontSize: 20, lineHeight: 1.3, margin: '0 0 8px', fontWeight: 600 }}>{appearance.title || t('（标题）')}</h1>
        <p style={{ margin: 0, color: '#6b7280', fontSize: 14, minHeight: 22 }}>{appearance.description}</p>
        <div style={{ position: 'relative', marginTop: 16, borderRadius: 6, overflow: 'hidden', background: '#e5e7eb', aspectRatio: '2 / 1' }}>
          {sampleBackground ? <img src={sampleBackground} alt="" style={{ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }} /> : null}
        </div>
        <div style={{ position: 'relative', height: 36, marginTop: 10, borderRadius: 18, background: '#e9edf3' }}>
          <div style={{ position: 'absolute', top: 0, left: 0, width: 36, height: 36, borderRadius: '50%', background: '#fff', border: '1px solid #d9d9d9', boxShadow: '0 1px 3px rgba(0,0,0,.2)', display: 'flex', alignItems: 'center', justifyContent: 'center', color: '#888', fontSize: 12 }}>⟨⟩</div>
        </div>
        <div style={{ marginTop: 6, fontSize: 12, color: '#6b7280', textAlign: 'center' }}>{t('拖动滑块，把拼块移到缺口处')}</div>
        <div style={{ marginTop: 22, fontSize: 12, color: '#6b7280' }}>{t('由 M-Shield 提供安全防护 · 为什么会出现这个页面？')}</div>
      </div>
    </div>
  );
}
