/** 一段可以整体复制的代码。 */
import { Typography } from 'antd';

export function CodeBlock({ code, title }: { code: string; title?: string }) {
  return (
    <div>
      {title ? <div style={{ fontSize: 13, marginBottom: 6 }}>{title}</div> : null}
      <Typography.Paragraph copyable={{ text: code }} style={{ marginBottom: 0 }}>
        <pre className="mshield-pre">{code}</pre>
      </Typography.Paragraph>
    </div>
  );
}
