import { Avatar } from 'antd';
import { UserOutlined } from '@ant-design/icons';

/**
 * 头像：预设的 emoji（`preset:🐱`）或小的图片 data URL；都没有就显示默认图标。
 * 放在这里给顶栏和账号设置页共用，免得两处显示不一致。
 */
export function UserAvatar({ avatar, size = 30 }: { avatar: string | null | undefined; size?: number }) {
  if (avatar?.startsWith('data:image/')) return <Avatar size={size} src={avatar} />;
  if (avatar?.startsWith('preset:')) {
    return (
      <Avatar size={size} style={{ background: '#eef2ff', fontSize: Math.round(size * 0.55), lineHeight: 1 }}>
        {avatar.slice('preset:'.length)}
      </Avatar>
    );
  }
  return <Avatar size={size} icon={<UserOutlined />} style={{ background: '#3b6cf6' }} />;
}

/** 内置的预设头像，账号设置页里选。 */
export const PRESET_AVATARS = ['🐱', '🐶', '🦊', '🐼', '🐧', '🐸', '🦉', '🚀', '🛡️', '⚡', '🌙', '🍀'];
