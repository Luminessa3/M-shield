import { Button, Input, InputNumber, Popconfirm, Select, Space, Table, Tag, Tooltip } from 'antd';
import type { ColumnsType } from 'antd/es/table';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import type { PathMatch, PathRule, PathRuleAction } from '@mshield/protocol';
import { useT } from '../../../i18n';

/** 这条规则的「每分钟每 IP 上限」。留空（rate 不存在）表示不限。 */
export function pathRuleLimit(rule: PathRule): number | undefined {
  const limit = rule.rate?.limit;
  return typeof limit === 'number' && Number.isFinite(limit) ? limit : undefined;
}

/** 设置上限：留空时把整个 rate 去掉，别留下一个没有 limit 的空对象。 */
function withLimit(rule: PathRule, limit: number | undefined): PathRule {
  if (limit === undefined) {
    const { rate: _drop, ...rest } = rule;
    return rest;
  }
  // rate 里还有可选的 action（超出后按什么处置，界面没做），改上限时保留它。
  return { ...rule, rate: { ...rule.rate, limit } };
}

/** 匹配方式：label 是中文原文（翻译 key），placeholder 是示例，不翻。 */
const MATCH_TYPES: { value: PathMatch['type']; label: string; placeholder: string }[] = [
  { value: 'prefix', label: '前缀', placeholder: '/api/' },
  { value: 'exact', label: '完全等于', placeholder: '/healthz' },
  { value: 'regex', label: '正则', placeholder: '^/admin/.*$' },
];

/** 处置动作：label 和 hint 都是中文原文（翻译 key）。 */
const ACTION_META: Record<PathRuleAction, { label: string; color: string; hint: string }> = {
  allow: { label: '不挑战', color: 'success', hint: '不挑战也不拒绝，但仍计入速率。' },
  light: { label: '至少轻量挑战', color: 'warning', hint: '至少要做轻量挑战，风险更高时升级。' },
  interactive: { label: '至少交互验证', color: 'purple', hint: '至少要做滑块或点字。适合登录、下单这类接口。' },
  block: { label: '拒绝', color: 'error', hint: '命中就直接拒绝。' },
  bypass: { label: '完全跳过', color: 'default', hint: '跳过识别、限速和记录。用于健康检查、回调地址。' },
};

/** 路径规则表。每行直接改，改动实时反映到草稿里。 */
export function PathRulesEditor({ rules, onChange }: { rules: readonly PathRule[]; onChange: (next: PathRule[]) => void }) {
  const t = useT();
  const update = (index: number, patch: Partial<PathRule>) => onChange(rules.map((r, i) => (i === index ? { ...r, ...patch } : r)));

  const columns: ColumnsType<PathRule> = [
    {
      title: t('匹配方式'),
      dataIndex: ['match', 'type'],
      width: 132,
      render: (_, r, index) => (
        <Select
          size="small"
          value={r.match.type}
          options={MATCH_TYPES.map((m) => ({ value: m.value, label: t(m.label) }))}
          onChange={(type: PathMatch['type']) =>
            update(index, { match: { type, value: type === 'prefix' && !r.match.value.startsWith('/') ? `/${r.match.value}` : r.match.value } })
          }
          style={{ width: '100%' }}
          aria-label={t('匹配方式')}
        />
      ),
    },
    {
      title: t('路径'),
      dataIndex: ['match', 'value'],
      render: (_, r, index) => (
        <Input
          size="small"
          className="mshield-mono"
          value={r.match.value}
          placeholder={MATCH_TYPES.find((m) => m.value === r.match.type)?.placeholder}
          onChange={(e) => update(index, { match: { type: r.match.type, value: e.target.value } })}
          status={r.match.value.trim() === '' ? 'error' : undefined}
          aria-label={t('路径')}
        />
      ),
    },
    {
      title: t('动作'),
      dataIndex: 'action',
      width: 156,
      render: (_, r, index) => (
        <Select
          size="small"
          value={r.action}
          options={(Object.keys(ACTION_META) as PathRuleAction[]).map((a) => ({
            value: a,
            label: <Tooltip title={t(ACTION_META[a].hint)}>{t(ACTION_META[a].label)}</Tooltip>,
          }))}
          onChange={(action: PathRuleAction) => update(index, { action })}
          style={{ width: '100%' }}
          aria-label={t('动作')}
        />
      ),
    },
    {
      title: t('每分钟每 IP 上限'),
      key: 'rate',
      width: 156,
      render: (_, r, index) => (
        <InputNumber
          size="small"
          min={1}
          max={10000}
          value={pathRuleLimit(r) ?? null}
          onChange={(value) => onChange(rules.map((rule, i) => (i === index ? withLimit(rule, typeof value === 'number' ? value : undefined) : rule)))}
          placeholder={t('不限')}
          style={{ width: '100%' }}
          aria-label={t('每分钟每 IP 上限')}
        />
      ),
    },
    {
      title: t('备注'),
      dataIndex: 'note',
      width: 200,
      render: (_, r, index) => <Input size="small" value={r.note ?? ''} maxLength={200} placeholder={t('可选')} onChange={(e) => update(index, { note: e.target.value })} aria-label={t('备注')} />,
    },
    {
      title: '',
      key: 'delete',
      width: 48,
      render: (_, __, index) => (
        <Popconfirm title={t('删除这条规则？')} okText={t('删除')} cancelText={t('取消')} okButtonProps={{ danger: true }} onConfirm={() => onChange(rules.filter((_, i) => i !== index))}>
          <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={t('删除规则')} />
        </Popconfirm>
      ),
    },
  ];

  return (
    <>
      <Table<PathRule> rowKey="id" size="small" columns={columns} dataSource={[...rules]} pagination={false} scroll={{ x: 780 }} locale={{ emptyText: t('没有路径规则。所有路径按阈值统一处置。') }} />
      <Space style={{ marginTop: 12 }} wrap>
        <Button
          size="small"
          icon={<PlusOutlined />}
          onClick={() => onChange([...rules, { id: `r_${Date.now().toString(36)}`, match: { type: 'prefix', value: '/' }, action: 'bypass' }])}
        >
          {t('添加规则')}
        </Button>
        <Space size={4} wrap>
          {(Object.keys(ACTION_META) as PathRuleAction[]).map((a) => (
            <Tag key={a} color={ACTION_META[a].color} bordered={false} style={{ marginInlineEnd: 0 }}>
              {t(ACTION_META[a].label)}
            </Tag>
          ))}
        </Space>
      </Space>
    </>
  );
}
