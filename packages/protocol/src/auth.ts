import { Type, type Static } from '@sinclair/typebox';
import { IsoDateTime } from './common';

export const LoginBody = Type.Object({
  /** 这里不校验邮箱格式，只限长度：粘贴时常见的首尾空格和大写由服务端规整。填错的邮箱只会登录失败。 */
  email: Type.String({ minLength: 3, maxLength: 254 }),
  password: Type.String({ minLength: 1, maxLength: 200 }),
});
export type LoginBody = Static<typeof LoginBody>;

export const UserRole = Type.Union([
  Type.Literal('owner'),
  Type.Literal('admin'),
  Type.Literal('member'),
]);
export type UserRole = Static<typeof UserRole>;

export const UserDto = Type.Object({
  id: Type.String(),
  email: Type.String(),
  role: UserRole,
});
export type UserDto = Static<typeof UserDto>;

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
