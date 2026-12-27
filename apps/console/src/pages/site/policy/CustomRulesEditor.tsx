import { Alert, Button, Checkbox, Drawer, Input, InputNumber, Popconfirm, Select, Space, Switch, Table, Tag, Typography } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { ArrowDownOutlined, ArrowUpOutlined, DeleteOutlined, EditOutlined, PlusOutlined } from '@ant-design/icons';
import { useState } from 'react';
import type { RuleAction, RuleMethods } from '@mshield/protocol';
import { useT } from '../../../i18n';
import {
  CUSTOM_RULE_ACTION_META,
  CUSTOM_RULE_LIMIT,
  HTTP_METHODS,
  conditionTexts,
  newCustomRule,
  ruleProblems,
  type CustomRule,
} from './customRules';

type RuleMethod = RuleMethods;

/**
 * 自定义规则表。每行一条规则，序号就是命中顺序：从上到下匹配，命中第一条就停。
 * 改动实时写进草稿，和页面其它策略一样，点「保存为新版本」才生效。
 */
export function CustomRulesEditor({ rules, onChange }: { rules: readonly CustomRule[]; onChange: (next: CustomRule[]) => void }) {
  const t = useT();
  const [editing, setEditing] = useState<CustomRule | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  // 抽屉里的表单是就地编辑的，换一条规则时要重新挂载，否则会带着上一条的内容。
  const [drawerKey, setDrawerKey] = useState(0);

  const open = (rule: CustomRule) => {
    setEditing(rule);
    setDrawerKey((k) => k + 1);
    setDrawerOpen(true);
  };

  const update = (index: number, patch: Partial<CustomRule>) => onChange(rules.map((r, i) => (i === index ? { ...r, ...patch } : r)));

  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= rules.length) return;
    const next = [...rules];
    const [item] = next.splice(index, 1);
    next.splice(target, 0, item!);
    onChange(next);
  };

  const save = (rule: CustomRule) => {
    const exists = rules.some((r) => r.id === rule.id);
    onChange(exists ? rules.map((r) => (r.id === rule.id ? rule : r)) : [...rules, rule]);
    setDrawerOpen(false);
  };

  const columns: ColumnsType<CustomRule> = [
    {
      title: '#',
      key: 'index',
      width: 48,
      render: (_, __, index) => <span className="mshield-mono">{index + 1}</span>,
    },
    {
      title: t('条件'),
      key: 'conditions',
      render: (_, rule) => {
        const texts = conditionTexts(rule, t);
        return (
          <Space direction="vertical" size={4} style={{ maxWidth: 460 }}>
            <Space size={4} wrap>
              {texts.map((text) => (
                <Tag key={text} bordered={false} className="mshield-mono" style={{ marginInlineEnd: 0 }}>
                  {text}
                </Tag>
              ))}
            </Space>
            {rule.note ? (
              <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                {rule.note}
              </Typography.Text>
            ) : null}
          </Space>
        );
      },
    },
    {
      title: t('动作'),
      dataIndex: 'action',
      width: 132,
      render: (_, rule) => (
        <Tag color={CUSTOM_RULE_ACTION_META[rule.action].color} bordered={false}>
          {t(CUSTOM_RULE_ACTION_META[rule.action].label)}
        </Tag>
      ),
    },
    {
      title: t('启用'),
      dataIndex: 'enabled',
      width: 72,
      render: (_, rule, index) => (
        <Switch size="small" checked={rule.enabled} onChange={(enabled) => update(index, { enabled })} aria-label={t('启用第 {n} 条规则', { n: index + 1 })} />
      ),
    },
    {
      title: '',
      key: 'ops',
      width: 152,
      render: (_, rule, index) => (
        <Space size={0}>
          <Button size="small" type="text" icon={<ArrowUpOutlined />} disabled={index === 0} onClick={() => move(index, -1)} aria-label={t('上移规则')} />
          <Button size="small" type="text" icon={<ArrowDownOutlined />} disabled={index === rules.length - 1} onClick={() => move(index, 1)} aria-label={t('下移规则')} />
          <Button size="small" type="text" icon={<EditOutlined />} onClick={() => open(rule)} aria-label={t('编辑规则')} />
          <Popconfirm title={t('删除这条规则？')} okText={t('删除')} cancelText={t('取消')} okButtonProps={{ danger: true }} onConfirm={() => onChange(rules.filter((r) => r.id !== rule.id))}>
            <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={t('删除规则')} />
          </Popconfirm>
        </Space>
      ),
    },
  ];

  return (
    <>
      <Table<CustomRule>
        rowKey="id"
        size="small"
        columns={columns}
        dataSource={[...rules]}
        pagination={false}
        scroll={{ x: 760 }}
        locale={{ emptyText: t('没有自定义规则。所有请求都按上面的阈值统一处置。') }}
      />
      <Space style={{ marginTop: 12 }} wrap>
        <Button size="small" icon={<PlusOutlined />} disabled={rules.length >= CUSTOM_RULE_LIMIT} onClick={() => open(newCustomRule())}>
          {t('添加规则')}
        </Button>
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          {t('最多 {limit} 条，已用 {used} 条。从上到下匹配，命中第一条就停。', { limit: CUSTOM_RULE_LIMIT, used: rules.length })}
        </Typography.Text>
      </Space>

      <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} width={520} title={rules.some((r) => r.id === editing?.id) ? t('编辑规则') : t('新增规则')}>
        {editing ? <RuleForm key={`form-${drawerKey}`} initial={editing} onSave={save} onCancel={() => setDrawerOpen(false)} /> : null}
      </Drawer>
    </>
  );
}

/**
 * 抽屉里的表单。内容是就地编辑的，所以「保存」按钮的状态要和表单放在同一个组件里，
 * 不能放到抽屉的 footer 上（footer 拿不到表单里的临时值）。
 */
function RuleForm({ initial, onSave, onCancel }: { initial: CustomRule; onSave: (rule: CustomRule) => void; onCancel: () => void }) {
  const t = useT();
  const initialConditions = initial.conditions;
  const [action, setAction] = useState<RuleAction>(initial.action);
  const [pathMode, setPathMode] = useState<'prefix' | 'regex'>(initialConditions.path?.type ?? 'prefix');
  const [pathValue, setPathValue] = useState(initialConditions.path?.value ?? '');
  const [methods, setMethods] = useState<string[]>(initialConditions.methods ?? []);
  const [uaMode, setUaMode] = useState<'include' | 'exclude'>(initialConditions.ua?.mode ?? 'include');
  const [uaValue, setUaValue] = useState(initialConditions.ua?.value ?? '');
  const [ip, setIp] = useState(initialConditions.ip ?? '');
  const [country, setCountry] = useState(initialConditions.country ?? '');
  const [asn, setAsn] = useState<number | null>(initialConditions.asn ?? null);
  const [note, setNote] = useState(initial.note ?? '');

  const draft: CustomRule = {
    id: initial.id,
    action,
    enabled: initial.enabled !== false,
    conditions: {
      ...(pathValue.trim() ? { path: pathMode === 'regex' ? { type: 'regex' as const, value: pathValue.trim() } : { type: 'prefix' as const, value: pathValue.trim() } } : {}),
      ...(methods.length > 0 ? { methods: methods as RuleMethod[] } : {}),
      ...(uaValue.trim() ? { ua: { mode: uaMode, value: uaValue.trim() } } : {}),
      ...(ip.trim() ? { ip: ip.trim() } : {}),
      ...(country.trim() ? { country: country.trim().toUpperCase() } : {}),
      ...(asn !== null ? { asn } : {}),
    },
    ...(note.trim() ? { note: note.trim() } : {}),
  };
  const problems = ruleProblems(draft, t);

  return (
    <Space direction="vertical" size={16} style={{ width: '100%' }}>
      <Field label={t('命中后')} hint={t(CUSTOM_RULE_ACTION_META[action].hint)}>
        <Select
          value={action}
          onChange={setAction}
          options={(Object.keys(CUSTOM_RULE_ACTION_META) as RuleAction[]).map((a) => ({ value: a, label: t(CUSTOM_RULE_ACTION_META[a].label) }))}
          style={{ width: '100%' }}
          aria-label={t('命中后的动作')}
        />
      </Field>

      <Field label={t('路径')} hint={t('前缀按开头比；正则按整条路径匹配，例如 ^/api/v[12]/。')}>
        <Space.Compact style={{ width: '100%' }}>
          <Select
            value={pathMode}
            onChange={setPathMode}
            options={[
              { value: 'prefix', label: t('前缀') },
              { value: 'regex', label: t('正则') },
            ]}
            style={{ width: 96 }}
            aria-label={t('路径匹配方式')}
          />
          <Input
            className="mshield-mono"
            value={pathValue}
            onChange={(e) => setPathValue(e.target.value)}
            placeholder={pathMode === 'prefix' ? '/admin' : '^/api/v[12]/'}
            maxLength={512}
            aria-label={t('路径条件')}
          />
        </Space.Compact>
      </Field>

      <Field label={t('方法')} hint={t('不选表示所有方法。')}>
        <Checkbox.Group value={methods} onChange={(values) => setMethods(values as string[])} style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }} aria-label={t('限制方法')}>
          {HTTP_METHODS.map((m) => (
            <Checkbox key={m} value={m} className="mshield-mono">
              {m}
            </Checkbox>
          ))}
        </Checkbox.Group>
      </Field>

      <Field label="User-Agent" hint={t('包含：UA 里带上这段就命中；不包含：没带才命中。')}>
        <Space.Compact style={{ width: '100%' }}>
          <Select
            value={uaMode}
            onChange={setUaMode}
            options={[
              { value: 'include', label: t('包含') },
              { value: 'exclude', label: t('不包含') },
            ]}
            style={{ width: 96 }}
            aria-label={t('UA 匹配方式')}
          />
          <Input value={uaValue} onChange={(e) => setUaValue(e.target.value)} placeholder="curl 或 python-requests" maxLength={200} aria-label={t('UA 条件')} />
        </Space.Compact>
      </Field>

      <Space wrap size={16} style={{ width: '100%' }}>
        <Field label={t('IP 或网段')} hint={t('单个地址或 CIDR，例如 203.0.113.7、203.0.113.0/24。')}>
          <Input className="mshield-mono" value={ip} onChange={(e) => setIp(e.target.value)} placeholder="203.0.113.0/24" maxLength={64} style={{ width: 200 }} aria-label={t('IP 条件')} />
        </Field>
        <Field label={t('国家')} hint={t('两位代码，例如 CN、US。按访客 IP 离线查出，不依赖访客自己报什么。')}>
          <Input
            className="mshield-mono"
            value={country}
            onChange={(e) => setCountry(e.target.value.toUpperCase())}
            placeholder="CN"
            maxLength={2}
            style={{ width: 96 }}
            aria-label={t('国家条件')}
          />
        </Field>
        <Field label="ASN" hint={t('自治系统号，例如 13335（Cloudflare）。访客的 ASN 会显示在事件详情里，可以直接抄。')}>
          <InputNumber value={asn} onChange={(v) => setAsn(v ?? null)} min={0} max={4294967295} placeholder="13335" style={{ width: 140 }} aria-label={t('ASN 条件')} />
        </Field>
      </Space>

      <Field label={t('备注')} hint={t('会记在列表里，方便以后想起来为什么加这条。')}>
        <Input value={note} onChange={(e) => setNote(e.target.value)} maxLength={200} placeholder={t('可选')} aria-label={t('规则备注')} />
      </Field>

      {problems.length > 0 ? (
        <Alert
          type="info"
          showIcon
          message={t('还不能保存')}
          description={
            <ul style={{ paddingInlineStart: 18, margin: 0 }}>
              {problems.map((p) => (
                <li key={p}>{p}</li>
              ))}
            </ul>
          }
        />
      ) : null}

      <Space>
        <Button type="primary" disabled={problems.length > 0} onClick={() => onSave(draft)}>
          {t('保存这条规则')}
        </Button>
        <Button onClick={onCancel}>{t('取消')}</Button>
      </Space>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {t('和上面的策略一样，点页面底部的「保存为新版本」才会真正生效。')}
      </Typography.Text>
    </Space>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div style={{ minWidth: 150, flex: 1 }}>
      <div style={{ fontSize: 13, marginBottom: 4 }}>{label}</div>
      {children}
      {hint ? <div style={{ fontSize: 12, opacity: 0.6, marginTop: 4 }}>{hint}</div> : null}
    </div>
  );
}
