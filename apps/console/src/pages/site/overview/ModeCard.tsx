import { Alert, Button, Card, Checkbox, Divider, List, Modal, Radio, Space, Tag, Typography } from 'antd';
import dayjs from 'dayjs';
import { useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router';
import { SITE_MODES, SITE_MODE_HINTS, SITE_MODE_LABELS, type SiteDto, type SiteMode } from '@mshield/protocol';
import { fmtExpiry } from '../../../components/fmt';
import { ModeTag } from '../../../components/tags';
import { useT, type TFn } from '../../../i18n';
import { sitePath } from '../../../sites/siteNav';
import { ImpactPanel, useSwitchMode } from '../policy/shared';

interface Todo {
  level: 'info' | 'warning' | 'error';
  text: ReactNode;
  action?: { label: string; to: string };
}

/** 根据站点现状列出的待办。每条都能一键跳到对应的页面。 */
function useTodos(site: SiteDto, underAttack: boolean | undefined, t: TFn): Todo[] {
  const todos: Todo[] = [];
  if (underAttack) {
    todos.push({ level: 'error', text: t('最近 5 分钟有攻击迹象。'), action: { label: t('查看安全事件'), to: `${sitePath(site.id, 'events')}?range=15m` } });
  }
  if (site.mode === 'observe') {
    const days = Math.max(1, dayjs().diff(dayjs(site.createdAt), 'day') + 1);
    todos.push({
      level: 'info',
      text: days >= 3 ? t('观察模式已运行 {n} 天。看看影响预览，误伤可以接受就开启防护。', { n: days }) : t('观察模式第 {n} 天。建议观察 3–7 天再开启防护。', { n: days }),
      action: { label: t('查看影响预览'), to: sitePath(site.id, 'policy') },
    });
  }
  if (site.policyExpiresAt) {
    todos.push({ level: 'warning', text: t('当前是临时策略，{when}。', { when: fmtExpiry(site.policyExpiresAt).text }), action: { label: t('查看策略'), to: sitePath(site.id, 'policy') } });
  }
  return todos;
}

const LEVEL_COLOR: Record<Todo['level'], string> = { info: 'processing', warning: 'warning', error: 'error' };

/** 切换模式的确认文案：标题和正文都是中文原文（翻译 key）。 */
const CONFIRM_TEXT: Record<SiteMode, { title: string; body: string }> = {
  emergency: { title: '进入紧急模式？', body: '所有访客都要先通过验证，网关发出的响应也会压到最小。只在正在被攻击时使用。' },
  protect: { title: '退出紧急模式？', body: '回到正常的分级处置：低风险放行，高风险才验证。' },
  observe: { title: '切回观察模式？', body: '从现在起不再拦截任何人，只记录本来会怎么处置。' },
  off: { title: '关闭防护？', body: '网关只转发流量，不识别也不记录。' },
};

/** 处置模式卡片：当前模式、切换、影响预览、待办。切换有确认，紧急模式默认 1 小时后自动恢复。 */
export function ModeCard({ site, underAttack }: { site: SiteDto; underAttack: boolean | undefined }) {
  const t = useT();
  const navigate = useNavigate();
  const { save, switchTo } = useSwitchMode(site.id);
  const [pending, setPending] = useState<{ mode: SiteMode; asksTemporary: boolean } | null>(null);
  const [temporary, setTemporary] = useState(true);
  const todos = useTodos(site, underAttack, t);

  const request = (next: SiteMode) => {
    if (next === site.mode || save.isPending) return;
    if (next === 'emergency') {
      setTemporary(true);
      setPending({ mode: next, asksTemporary: true });
    } else if (site.mode === 'emergency' || next === 'off' || next === 'observe') {
      setPending({ mode: next, asksTemporary: false });
    } else {
      switchTo('protect');
    }
  };

  const confirm = () => {
    if (!pending) return;
    const { mode, asksTemporary } = pending;
    setPending(null);
    switchTo(mode, asksTemporary && temporary ? { temporaryHours: 1 } : undefined);
  };

  const isLeavingEmergency = pending?.mode === 'protect' && site.mode === 'emergency';
  const confirmKey: SiteMode = isLeavingEmergency ? 'protect' : (pending?.mode ?? 'protect');

  return (
    <Card size="small" title={t('处置模式')} extra={<ModeTag mode={site.mode} />}>
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        {t(SITE_MODE_HINTS[site.mode])}
      </Typography.Paragraph>
      {site.policyExpiresAt ? <Alert type="warning" showIcon style={{ marginBottom: 12 }} message={t('当前是临时策略，{when}', { when: fmtExpiry(site.policyExpiresAt).text })} /> : null}
      <Radio.Group
        value={site.mode}
        optionType="button"
        buttonStyle="solid"
        disabled={save.isPending}
        options={SITE_MODES.map((m) => ({ value: m, label: t(SITE_MODE_LABELS[m]) }))}
        onChange={(e) => request(e.target.value as SiteMode)}
        aria-label={t('切换处置模式')}
      />

      {site.mode === 'observe' ? (
        <>
          <Divider style={{ margin: '16px 0 12px' }} orientation="left" plain>
            {t('如果开启防护')}
          </Divider>
          <ImpactPanel siteId={site.id} onProtect={() => switchTo('protect')} />
        </>
      ) : null}

      {todos.length > 0 ? (
        <>
          <Divider style={{ margin: '16px 0 12px' }} orientation="left" plain>
            {t('待办')}
          </Divider>
          <List
            size="small"
            dataSource={todos}
            rowKey={(_: Todo, index?: number) => String(index)}
            renderItem={(todo) => (
              <List.Item
                style={{ padding: '8px 0', gap: 12, alignItems: 'flex-start' }}
                actions={
                  todo.action
                    ? [
                        <Button key="go" type="link" size="small" style={{ padding: 0 }} onClick={() => navigate(todo.action?.to ?? '/')}>
                          {todo.action.label} →
                        </Button>,
                      ]
                    : undefined
                }
              >
                <Space align="start" size={8}>
                  <Tag color={LEVEL_COLOR[todo.level]} style={{ marginInlineEnd: 0, flexShrink: 0 }}>
                    {todo.level === 'error' ? t('注意') : todo.level === 'warning' ? t('建议') : t('提示')}
                  </Tag>
                  <span style={{ fontSize: 13 }}>{todo.text}</span>
                </Space>
              </List.Item>
            )}
          />
        </>
      ) : null}

      <Modal
        open={pending !== null}
        title={t(CONFIRM_TEXT[confirmKey].title)}
        okText={confirmKey === 'emergency' ? t('进入紧急模式') : confirmKey === 'off' ? t('关闭防护') : t('确认切换')}
        okButtonProps={{ danger: confirmKey === 'emergency' || confirmKey === 'off' }}
        cancelText={t('取消')}
        onOk={confirm}
        onCancel={() => setPending(null)}
      >
        <Typography.Paragraph>{t(CONFIRM_TEXT[confirmKey].body)}</Typography.Paragraph>
        {pending?.asksTemporary ? (
          <Checkbox checked={temporary} onChange={(e) => setTemporary(e.target.checked)}>
            {t('1 小时后自动恢复当前模式')}
          </Checkbox>
        ) : null}
      </Modal>
    </Card>
  );
}
