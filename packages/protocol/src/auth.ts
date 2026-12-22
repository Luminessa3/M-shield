import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime } from './common';

export const LoginBody = Type.Object({
  /** 这里不校验邮箱格式，只限长度：粘贴时常见的首尾空格和大写由服务端规整。填错的邮箱只会登录失败。 */
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 1, maxLength: 200 }),
  /** 登录失败几次之后要过人机验证（M-Shield 自己保护自己的控制台）。没开启时不用传。 */
  captcha: Type.Optional(Type.String({ maxLength: 4000 })),
});
export type LoginBody = Static<typeof LoginBody>;

export const UserRole = Type.Union([
  Type.Literal('owner'),
  Type.Literal('admin'),
  Type.Literal('member'),
]);
export type UserRole = Static<typeof UserRole>;

/** 系统角色。admin 是系统管理员（能管理所有用户和站点），null 是普通用户。和账号内的角色（owner/admin/member）不是一回事。 */
export const SystemRole = Type.Union([Type.Literal('admin'), Type.Null()]);
export type SystemRole = Static<typeof SystemRole>;

export const UserDto = Type.Object({
  id: Type.String(),
  email: Type.String(),
  role: UserRole,
  systemRole: SystemRole,
  /** 头像：预设的 emoji（`preset:🐱`）或小的图片 data URL（≤150KB）。没设为 null。 */
  avatar: Type.Union([Type.String(), Type.Null()]),
  createdAt: IsoDateTime,
});
export type UserDto = Static<typeof UserDto>;

/** 改头像：传 null 清除；传 `preset:<emoji>` 用预设；传 `data:image/(png|jpeg|webp);base64,…` 用小图片（解码后 ≤150KB，由接口校验）。 */
export const UpdateAvatarBody = Type.Object({
  avatar: Type.Union([Type.String({ maxLength: 400_000 }), Type.Null()]),
});
export type UpdateAvatarBody = Static<typeof UpdateAvatarBody>;

export const AccountDto = Type.Object({
  id: Type.String(),
  name: Type.String(),
  createdAt: IsoDateTime,
});
export type AccountDto = Static<typeof AccountDto>;

export const SessionDto = Type.Object({
  user: UserDto,
  account: AccountDto,
});
export type SessionDto = Static<typeof SessionDto>;

// ---------- 注册（公开接口） ----------

/** 发邮箱验证码。purpose 是 register（注册）或 reset-password（找回密码）。 */
export const RequestEmailCodeBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  purpose: Type.Union([Type.Literal('register'), Type.Literal('reset-password')]),
  /** 注册时必填（平台要求邀请码的话）。先验邀请码再发信，免得给没资格注册的人发信。 */
  inviteCode: Type.Optional(Type.String({ maxLength: 64 })),
});
export type RequestEmailCodeBody = Static<typeof RequestEmailCodeBody>;

export const RequestEmailCodeDto = Type.Object({
  ok: Type.Literal(true),
  /** 邮件服务没有配置时为 false：这时注册不需要邮箱验证码（只凭邀请码），找回密码不可用。 */
  emailRequired: Type.Boolean(),
  /** 多少秒之后才能再发一次。 */
  resendAfterSec: Type.Integer({ minimum: 0 }),
});
export type RequestEmailCodeDto = Static<typeof RequestEmailCodeDto>;

export const RegisterBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 8, maxLength: 200 }),
  /** 账号（工作区）的名字。不传就用邮箱 @ 前面的部分。 */
  accountName: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  /** 平台要求邀请码时必填。 */
  inviteCode: Type.Optional(Type.String({ maxLength: 64 })),
  /** 邮件服务配置好之后必填：发到邮箱的验证码。 */
  code: Type.Optional(Type.String({ minLength: 4, maxLength: 12 })),
});
export type RegisterBody = Static<typeof RegisterBody>;

export const ForgotPasswordBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
});
export type ForgotPasswordBody = Static<typeof ForgotPasswordBody>;

export const ResetPasswordBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  code: Type.String({ minLength: 4, maxLength: 12 }),
  newPassword: Type.String({ minLength: 8, maxLength: 200 }),
});
export type ResetPasswordBody = Static<typeof ResetPasswordBody>;

/** 登录页据此决定要不要显示「注册」「忘记密码」和邀请码输入框。 */
export const AuthSettingsDto = Type.Object({
  registrationOpen: Type.Boolean(),
  inviteRequired: Type.Boolean(),
  /** 邮件服务是否已配置。配置了才能用邮箱验证码和找回密码。 */
  emailConfigured: Type.Boolean(),
  /** 控制台自己启用了「登录失败要过人机验证」时给出组件怎么渲染（siteKey 是公开的）。没启用就没有这个字段。 */
  selfCaptcha: Type.Optional(
    Type.Object({
      sitekey: Type.String(),
      script: Type.String(),
    }, { additionalProperties: false }),
  ),
});
export type AuthSettingsDto = Static<typeof AuthSettingsDto>;

// ---------- 账号设置（自己管理自己） ----------

export const UpdateAccountBody = Type.Object({
  name: Type.String({ minLength: 1, maxLength: 64 }),
});
export type UpdateAccountBody = Static<typeof UpdateAccountBody>;

export const ChangePasswordBody = Type.Object({
  currentPassword: Type.String({ minLength: 1, maxLength: 200 }),
  newPassword: Type.String({ minLength: 8, maxLength: 200 }),
});
export type ChangePasswordBody = Static<typeof ChangePasswordBody>;

export const OkDto = Type.Object({ ok: Type.Literal(true) });
export type OkDto = Static<typeof OkDto>;

export const SessionItemDto = Type.Object({
  id: Type.String(),
  createdAt: IsoDateTime,
  lastSeenAt: Type.Union([IsoDateTime, Type.Null()]),
  /** 是不是当前这个浏览器正在用的会话。 */
  current: Type.Boolean(),
  ip: Type.Union([Type.String(), Type.Null()]),
  userAgent: Type.Union([Type.String(), Type.Null()]),
});
export type SessionItemDto = Static<typeof SessionItemDto>;

export const LogoutOthersDto = Type.Object({ revoked: Type.Integer({ minimum: 0 }) });
export type LogoutOthersDto = Static<typeof LogoutOthersDto>;

/** 注销账号要输入邮箱确认。会删掉账号下的全部站点和数据，不可恢复。 */
export const DeleteAccountBody = Type.Object({
  confirmEmail: Type.String({ minLength: 3, maxLength: 254 }),
});
export type DeleteAccountBody = Static<typeof DeleteAccountBody>;

// ---------- 系统管理（只有系统管理员） ----------

export const AdminUserDto = Type.Object({
  id: Type.String(),
  email: Type.String(),
  systemRole: SystemRole,
  /** 被停用的时间。null 表示正常。 */
  disabledAt: Type.Union([IsoDateTime, Type.Null()]),
  createdAt: IsoDateTime,
  lastLoginAt: Type.Union([IsoDateTime, Type.Null()]),
  siteCount: Type.Integer({ minimum: 0 }),
  siteLimit: Type.Integer({ minimum: 0 }),
});
export type AdminUserDto = Static<typeof AdminUserDto>;

export const AdminUserPageDto = Type.Object({
  items: Type.Array(AdminUserDto),
  total: Type.Integer({ minimum: 0 }),
  page: Type.Integer({ minimum: 1 }),
  pageSize: Type.Integer({ minimum: 1 }),
});
export type AdminUserPageDto = Static<typeof AdminUserPageDto>;

export const AdminCreateUserBody = Type.Object({
  email: Type.String({ minLength: 3, maxLength: 254 }),
  /** 不传就由服务端生成一个临时密码，只在响应里出现一次。 */
  password: Type.Optional(Type.String({ minLength: 8, maxLength: 200 })),
  systemRole: Type.Optional(Type.Union([Type.Literal('admin'), Type.Null()])),
  siteLimit: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
});
export type AdminCreateUserBody = Static<typeof AdminCreateUserBody>;

export const AdminCreateUserDto = Type.Object({
  user: AdminUserDto,
  temporaryPassword: Type.Optional(Type.String()),
});
export type AdminCreateUserDto = Static<typeof AdminCreateUserDto>;

export const AdminUpdateUserBody = Type.Partial(
  Type.Object({
    systemRole: Type.Union([Type.Literal('admin'), Type.Null()]),
    disabled: Type.Boolean(),
    /** 传 null 表示恢复用平台默认上限。
     *  Null 必须排在 Integer 前面：Fastify 的 AJV 开着类型强制转换，整数分支先被尝试时会把 null 转成 0，
     *  「恢复默认」就变成了「上限设为 0」。null 在前面时先按 null 校验通过，不会被转换。 */
    siteLimit: Type.Union([Type.Null(), Type.Integer({ minimum: 0, maximum: 1000 })]),
  }),
);
export type AdminUpdateUserBody = Static<typeof AdminUpdateUserBody>;

export const AdminResetPasswordDto = Type.Object({ temporaryPassword: Type.String() });
export type AdminResetPasswordDto = Static<typeof AdminResetPasswordDto>;

/** 系统管理员看到的站点：不含任何密钥。 */
export const AdminSiteDto = Type.Object({
  id: Type.String(),
  name: Type.String(),
  slug: Type.String(),
  hostnames: Type.Array(Type.String()),
  mode: Type.String(),
  accountId: Type.String(),
  ownerEmail: Type.String(),
  createdAt: IsoDateTime,
  /** 被管理员暂停。暂停后这个站点的防护接口一律按「站点没有开启防护」处理。 */
  paused: Type.Boolean(),
});
export type AdminSiteDto = Static<typeof AdminSiteDto>;

export const AdminSitePageDto = Type.Object({
  items: Type.Array(AdminSiteDto),
  total: Type.Integer({ minimum: 0 }),
  page: Type.Integer({ minimum: 1 }),
  pageSize: Type.Integer({ minimum: 1 }),
});
export type AdminSitePageDto = Static<typeof AdminSitePageDto>;

export const AdminPauseSiteBody = Type.Object({ paused: Type.Boolean() });
export type AdminPauseSiteBody = Static<typeof AdminPauseSiteBody>;

export const AdminStatsDto = Type.Object({
  users: Type.Integer({ minimum: 0 }),
  disabledUsers: Type.Integer({ minimum: 0 }),
  adminUsers: Type.Integer({ minimum: 0 }),
  sites: Type.Integer({ minimum: 0 }),
  pausedSites: Type.Integer({ minimum: 0 }),
  events24h: Type.Integer({ minimum: 0 }),
  blocked24h: Type.Integer({ minimum: 0 }),
  challenged24h: Type.Integer({ minimum: 0 }),
});
export type AdminStatsDto = Static<typeof AdminStatsDto>;

export const AdminSettingsDto = Type.Object({
  registrationOpen: Type.Boolean(),
  inviteRequired: Type.Boolean(),
  inviteCode: Type.Union([Type.String(), Type.Null()]),
  defaultSiteLimit: Type.Integer({ minimum: 1, maximum: 1000 }),
});
export type AdminSettingsDto = Static<typeof AdminSettingsDto>;

export const AdminUpdateSettingsBody = Type.Object({
  registrationOpen: Type.Boolean(),
  inviteRequired: Type.Boolean(),
  defaultSiteLimit: Type.Integer({ minimum: 1, maximum: 1000 }),
  /** 生成一个新的邀请码（旧的作废）。 */
  rotateInviteCode: Type.Optional(Type.Boolean()),
});
export type AdminUpdateSettingsBody = Static<typeof AdminUpdateSettingsBody>;
