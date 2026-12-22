import { App as AntdApp, Button, Card, Select, Space, Typography } from 'antd';
import { CopyOutlined } from '@ant-design/icons';
import { useMemo, useRef, useState } from 'react';
import { PROMPT_SCENARIOS, buildPrompt, type PromptFacts, type PromptScenario } from './aiPrompts';

/**
 * 「把提示词发给 AI」：选一个场景，下面是发给 AI 的提示词，一键复制。
 * 提示词由这个页面正在用的接入代码生成（见 aiPrompts.ts），所以和下面各页签里的片段永远一致。
 */
export function AiPromptCard({ facts }: { facts: PromptFacts }) {
  const [scenario, setScenario] = useState<PromptScenario>('shield-page');
  const prompt = useMemo(() => buildPrompt(scenario, facts), [scenario, facts]);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const { message } = AntdApp.useApp();
  const current = PROMPT_SCENARIOS.find((s) => s.value === scenario);

  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(prompt);
      message.success('提示词已复制');
    } catch {
      // 剪贴板接口用不了（不是安全上下文、权限被拒、窗口没焦点）时退一步：全选文本框，让用户自己按复制键。
      textarea.current?.focus();
      textarea.current?.select();
      message.info('没能自动复制：已经全选，请按 Ctrl+C 复制');
    }
  };

  return (
    <Card
      size="small"
      title="把提示词发给 AI"
      extra={
        <Button type="primary" icon={<CopyOutlined />} onClick={() => void copy()}>
          复制提示词
        </Button>
      }
    >
      <Typography.Paragraph type="secondary" style={{ marginBottom: 12 }}>
        自己不会做？把这段提示词发给 AI，让它帮你接入。
      </Typography.Paragraph>
      <Space direction="vertical" size={12} style={{ width: '100%' }}>
        <Space wrap size={[8, 8]}>
          <span>场景</span>
          <Select value={scenario} onChange={setScenario} options={PROMPT_SCENARIOS.map((s) => ({ value: s.value, label: s.label }))} style={{ minWidth: 300 }} popupMatchSelectWidth={false} aria-label="选择场景" />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            {current?.hint}
          </Typography.Text>
        </Space>
        {/* 用原生 textarea：只读、可选中、能整段全选，样式对齐代码片段。 */}
        <textarea ref={textarea} className="mshield-prompt" value={prompt} readOnly rows={20} spellCheck={false} aria-label="提示词" />
        <Typography.Text type="secondary" style={{ fontSize: 12 }}>
          提示词里只有公开信息（siteKey、脚本地址）。密钥不在里面，也不要发给任何人。
        </Typography.Text>
      </Space>
    </Card>
  );
}
