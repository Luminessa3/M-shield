import { useMutation, useQuery, useQueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import type {
  AccountDto,
  AdminCreateUserBody,
  AdminCreateUserDto,
  AdminPauseSiteBody,
  AdminResetPasswordDto,
  AdminSettingsDto,
  AdminSiteDto,
  AdminSitePageDto,
  AdminStatsDto,
  AdminUpdateSettingsBody,
  AdminUpdateUserBody,
  AdminUserDto,
  AdminUserPageDto,
  AuthSettingsDto,
  ChangePasswordBody,
  CreateSiteBody,
  CreateSiteResult,
  DeleteAccountBody,
  EventListQuery,
  EventPageDto,
  ForgotPasswordBody,
  ImpactDto,
  IntegrationInfo,
  ListAction,
  ListEntriesDto,
  ListEntryDto,
  LogoutOthersDto,
  OkDto,
  OriginCheckResult,
  OverviewDto,
  PolicyDocument,
  PolicyStateDto,
  PolicyVersionDto,
  ReasonCategory,
  RegisterBody,
  RequestEmailCodeBody,
  RequestEmailCodeDto,
  ResetPasswordBody,
  RotateOriginKeyResult,
  RotateSiteKeyResult,
  SavePolicyBody,
  SelectorType,
  SeriesBucket,
  SeriesDto,
  SessionItemDto,
  SiteDto,
  SiteKeysDto,
  SystemRole,
  TopDto,
  TopKind,
  UpdateAccountBody,
  UpdateOriginBody,
  UpdateSiteBody,
  UserRole,
} from '@mshield/protocol';
import { api, type QueryValue } from './client';

export interface SessionDto {
  user: {
    id: string;
    email: string;
    /** 账号内的角色（所有者 / 管理员 / 成员）。 */
    role: UserRole;
    /** 系统角色。admin 是系统管理员，能进「系统管理」；null 是普通用户。和 role 不是一回事。 */
    systemRole: SystemRole;
    /** 头像：`preset:🐱` 或图片 data URL；没设为 null。 */
    avatar: string | null;
    createdAt: string;
  };
  account: { id: string; name: string; createdAt: string };
}

export interface ReasonCodeDto {
  code: string;
  category: ReasonCategory;
  title: string;
  explanation: string;
}

export interface OriginUpdateResult {
  site: SiteDto;
  /** 只在第一次给站点配置源站时返回。密钥明文只出现这一次。 */
  originSecret?: { keyId: string; secret: string };
}

/** 站点的任何改动之后，这几份缓存都要刷新。 */
function invalidateSite(qc: ReturnType<typeof useQueryClient>, siteId: string) {
  void qc.invalidateQueries({ queryKey: ['sites'] });
  void qc.invalidateQueries({ queryKey: ['site', siteId] });
  void qc.invalidateQueries({ queryKey: ['overview'] });
}

// ---------- 会话 ----------

export function useSession() {
  return useQuery({
    queryKey: ['session'],
    queryFn: (ctx) => api.get<SessionDto>('/auth/me', undefined, ctx.signal),
    retry: false,
    staleTime: 60_000,
  });
}

export function useLogin() {
  const qc = useQueryClient();
  return useMutation({
    // captcha：控制台配置了人机验证时，登录要一直带着组件给的凭证（控制台保护自己）。
    mutationFn: (input: { email: string; password: string; captcha?: string }) => api.post<SessionDto>('/auth/login', input),
    onSuccess: (session) => {
      qc.clear();
      qc.setQueryData(['session'], session);
    },
  });
}

export function useLogout() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: () => api.post<{ ok: true }>('/auth/logout'), onSuccess: () => qc.clear() });
}

/** 改头像。接口返回更新后的会话，直接写回缓存，顶栏立刻变。 */
export function useUpdateAvatar() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (avatar: string | null) => api.put<SessionDto>('/account/avatar', { avatar }),
    onSuccess: (session) => qc.setQueryData(['session'], session),
  });
}

// ---------- 注册、找回密码（公开接口，不用登录） ----------

/** 登录、注册、找回密码三个页面共用的开关：开没开放注册、要不要邀请码、能不能发邮箱验证码。 */
export function useAuthSettings() {
  return useQuery({
    queryKey: ['auth-settings'],
    queryFn: (ctx) => api.get<AuthSettingsDto>('/auth/settings', undefined, ctx.signal),
    staleTime: 60_000,
  });
}

/** 发邮箱验证码。purpose 是 register（注册）或 reset-password（找回密码）。注册页用它。 */
export function useRequestEmailCode() {
  return useMutation({ mutationFn: (body: RequestEmailCodeBody) => api.post<RequestEmailCodeDto>('/auth/email-code', body) });
}

/**
 * 找回密码页发的验证码走单独的接口：不管邮箱有没有注册、信有没有发出去，对外都回 ok（只有限速照常回 429），
 * 免得被拿来一个个试哪些邮箱注册过。响应里不带重发间隔，所以倒计时按 60 秒算。
 */
export function useForgotPassword() {
  return useMutation({ mutationFn: (body: ForgotPasswordBody) => api.post<OkDto>('/auth/forgot-password', body) });
}

/** 注册成功就等于登录了：服务端种下会话 Cookie，并把会话原样返回。 */
export function useRegister() {
  const qc = useQueryClient();
  return useMutation({
    // captcha：控制台配置了人机验证时，注册也必须带着组件给的凭证（RegisterBody 里还没加这个字段，先按可选字段传）。
    mutationFn: (body: RegisterBody & { captcha?: string }) => api.post<SessionDto>('/auth/register', body),
    onSuccess: (session) => {
      qc.clear();
      qc.setQueryData(['session'], session);
    },
  });
}

export function useResetPassword() {
  return useMutation({ mutationFn: (body: ResetPasswordBody) => api.post<OkDto>('/auth/reset-password', body) });
}

// ---------- 账号设置（登录后管理自己） ----------

export function useUpdateAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateAccountBody) => api.put<AccountDto>('/account', body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['session'] }),
  });
}

export function useChangePassword() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: ChangePasswordBody) => api.put<OkDto>('/account/password', body),
    // 改密码会让其它设备退出，登录设备列表要重新拉。当前会话按约定保持登录，刷新一下会话以防服务端换了会话编号。
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['session'] });
      void qc.invalidateQueries({ queryKey: ['account', 'sessions'] });
    },
  });
}

export function useAccountSessions() {
  return useQuery({ queryKey: ['account', 'sessions'], queryFn: (ctx) => api.get<SessionItemDto[]>('/account/sessions', undefined, ctx.signal) });
}

export function useRevokeSession() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete<OkDto>(`/account/sessions/${encodeURIComponent(id)}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['account', 'sessions'] }),
  });
}

export function useLogoutOthers() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<LogoutOthersDto>('/account/logout-others'),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['account', 'sessions'] }),
  });
}

export function useDeleteAccount() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: DeleteAccountBody) => api.delete<void>('/account', body),
    // 账号没了，缓存里的站点、事件都不再属于任何人：全部清掉再回登录页，别让下一个登录的人看到。
    onSuccess: () => qc.clear(),
  });
}

// ---------- 系统管理（只有系统管理员能调） ----------

/**
 * 系统管理的接口地址。和 apps/api/src/routes/admin.routes.ts 一一对应：
 * 列表的搜索词参数名是 query（不是 q），分页是 page 和 pageSize（默认 20，最大 100）。
 * 后端改了路径的话只改这里。
 */
const ADMIN = {
  stats: '/admin/stats',
  users: '/admin/users',
  user: (id: string) => `/admin/users/${encodeURIComponent(id)}`,
  resetPassword: (id: string) => `/admin/users/${encodeURIComponent(id)}/reset-password`,
  sites: '/admin/sites',
  pauseSite: (id: string) => `/admin/sites/${encodeURIComponent(id)}/pause`,
  settings: '/admin/settings',
} as const;

/** 概览数字的刷新间隔。全平台的统计，10 秒看一次足够。 */
export const ADMIN_STATS_REFRESH_MS = 10_000;

/** 管理页的列表查询：搜索词加页码。 */
export interface AdminListQuery {
  query: string;
  page: number;
  pageSize: number;
}

export function useAdminStats(options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: ['admin', 'stats'],
    queryFn: (ctx) => api.get<AdminStatsDto>(ADMIN.stats, undefined, ctx.signal),
    // 切到别的标签页时停掉定时刷新，回来再接着刷。
    enabled: options.enabled ?? true,
    refetchInterval: options.enabled === false ? false : ADMIN_STATS_REFRESH_MS,
  });
}

export function useAdminUsers(query: AdminListQuery) {
  return useQuery({
    queryKey: ['admin', 'users', query],
    queryFn: (ctx) => api.get<AdminUserPageDto>(ADMIN.users, { ...query }, ctx.signal),
    enabled: query.page > 0,
  });
}

export function useAdminSites(query: AdminListQuery) {
  return useQuery({
    queryKey: ['admin', 'sites', query],
    queryFn: (ctx) => api.get<AdminSitePageDto>(ADMIN.sites, { ...query }, ctx.signal),
    enabled: query.page > 0,
  });
}

/**
 * 只刷新受影响的那几份缓存。平台设置的表单里可能有没保存的修改，用户的操作不应该把它冲掉，
 * 所以用户相关的操作不碰 settings，设置保存也不碰用户列表。
 */
const invalidateUsers = (qc: ReturnType<typeof useQueryClient>) => {
  void qc.invalidateQueries({ queryKey: ['admin', 'users'] });
  void qc.invalidateQueries({ queryKey: ['admin', 'stats'] });
};

const invalidateSites = (qc: ReturnType<typeof useQueryClient>) => {
  void qc.invalidateQueries({ queryKey: ['admin', 'sites'] });
  void qc.invalidateQueries({ queryKey: ['admin', 'stats'] });
};

export function useAdminCreateUser() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (body: AdminCreateUserBody) => api.post<AdminCreateUserDto>(ADMIN.users, body), onSuccess: () => invalidateUsers(qc) });
}

export function useAdminUpdateUser() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; body: AdminUpdateUserBody }) => api.patch<AdminUserDto>(ADMIN.user(input.id), input.body),
    onSuccess: () => invalidateUsers(qc),
  });
}

export function useAdminResetPassword() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (id: string) => api.post<AdminResetPasswordDto>(ADMIN.resetPassword(id)), onSuccess: () => invalidateUsers(qc) });
}

export function useAdminDeleteUser() {
  const qc = useQueryClient();
  // 删除成功服务端回 204，没有内容。
  return useMutation({ mutationFn: (id: string) => api.delete<void>(ADMIN.user(id)), onSuccess: () => invalidateUsers(qc) });
}

export function useAdminPauseSite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { id: string; body: AdminPauseSiteBody }) => api.post<AdminSiteDto>(ADMIN.pauseSite(input.id), input.body),
    onSuccess: () => invalidateSites(qc),
  });
}

export function useAdminSettings() {
  return useQuery({ queryKey: ['admin', 'settings'], queryFn: (ctx) => api.get<AdminSettingsDto>(ADMIN.settings, undefined, ctx.signal) });
}

export function useAdminUpdateSettings() {
  const qc = useQueryClient();
  return useMutation({ mutationFn: (body: AdminUpdateSettingsBody) => api.put<AdminSettingsDto>(ADMIN.settings, body), onSuccess: () => void qc.invalidateQueries({ queryKey: ['admin', 'settings'] }) });
}

export function useReasonCodes() {
  return useQuery({
    queryKey: ['reason-codes'],
    queryFn: (ctx) => api.get<ReasonCodeDto[]>('/reason-codes', undefined, ctx.signal),
    staleTime: Infinity,
  });
}

// ---------- 站点 ----------

export function useSites() {
  return useQuery({ queryKey: ['sites'], queryFn: (ctx) => api.get<SiteDto[]>('/sites', undefined, ctx.signal) });
}

export function useSite(siteId: string) {
  return useQuery({
    queryKey: ['site', siteId],
    queryFn: (ctx) => api.get<SiteDto>(`/sites/${siteId}`, undefined, ctx.signal),
    enabled: siteId.length > 0,
  });
}

export function useCreateSite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: CreateSiteBody) => api.post<CreateSiteResult>('/sites', body),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['sites'] }),
  });
}

export function useUpdateSite(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateSiteBody) => api.patch<SiteDto>(`/sites/${siteId}`, body),
    onSuccess: () => invalidateSite(qc, siteId),
  });
}

/**
 * 设置页的「告警接收邮箱」。它是站点上的一个字段（alertEmail，空串表示不发），
 * 和改名、改主机名不是一个表单：单独一个请求，改邮箱不该顺手把别的表单也提交一遍。
 * 协议包还没声明这个字段，所以 body 用宽松类型。
 */
export function useUpdateSiteAlertEmail(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (alertEmail: string) => api.patch<SiteDto>(`/sites/${siteId}`, { alertEmail }),
    onSuccess: () => invalidateSite(qc, siteId),
  });
}

export function useDeleteSite() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (siteId: string) => api.delete<void>(`/sites/${siteId}`),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ['sites'] });
      void qc.invalidateQueries({ queryKey: ['overview'] });
    },
  });
}

// ---------- 站点密钥（人机验证组件、嵌入式防护盾用） ----------

export function useSiteKeys(siteId: string) {
  return useQuery({
    queryKey: ['site', siteId, 'keys'],
    queryFn: (ctx) => api.get<SiteKeysDto>(`/sites/${siteId}/keys`, undefined, ctx.signal),
    enabled: siteId.length > 0,
  });
}

export function useRotateSiteKey(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<RotateSiteKeyResult>(`/sites/${siteId}/keys/rotate`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['site', siteId, 'keys'] }),
  });
}

// ---------- 接入信息 ----------

export function useIntegration() {
  return useQuery({ queryKey: ['integration'], queryFn: (ctx) => api.get<IntegrationInfo>('/integration', undefined, ctx.signal), staleTime: 60_000 });
}

// ---------- IP 查询 ----------

export interface IpLookupResult {
  ip: string;
  prefix: string | null;
  reputation: { score: number; failed: number; passed: number; blocked: number; updatedAt: string } | null;
  events24h: number;
  blocked24h: number;
}

export function useIpLookup(ip: string) {
  const clean = ip.trim();
  return useQuery({
    queryKey: ['ip-lookup', clean],
    queryFn: (ctx) => api.get<IpLookupResult>(`/ips/${encodeURIComponent(clean)}`, undefined, ctx.signal),
    enabled: clean.length > 0,
    retry: false,
    staleTime: 30_000,
  });
}

// ---------- 指标 ----------

export function useOverview(from: string) {
  return useQuery({ queryKey: ['overview', from], queryFn: (ctx) => api.get<OverviewDto>('/overview', { from }, ctx.signal) });
}

export function seriesQueryOptions(siteId: string, from: string, bucket: SeriesBucket) {
  return {
    queryKey: ['series', siteId, from, bucket] as const,
    queryFn: (ctx: QueryFunctionContext) => api.get<SeriesDto>(`/sites/${siteId}/series`, { from, bucket }, ctx.signal),
    enabled: siteId.length > 0,
  };
}

export function useSeries(siteId: string, from: string, bucket: SeriesBucket) {
  return useQuery(seriesQueryOptions(siteId, from, bucket));
}

export interface TopOptions {
  /** 只统计被挑战或被拒绝的请求。不传时服务端按 true 处理。 */
  flaggedOnly?: boolean;
  limit?: number;
  /** 自动刷新间隔（毫秒）。不传不刷新。 */
  refetchInterval?: number | false;
}

export function useTop(siteId: string, kind: TopKind, from: string, options: TopOptions = {}) {
  // 刷新间隔不参与缓存键：同一份数据隔多久刷新一次，不该决定它是不是同一条缓存。
  const { refetchInterval = false, ...query } = options;
  return useQuery({
    queryKey: ['top', siteId, kind, from, query],
    queryFn: (ctx) => api.get<TopDto>(`/sites/${siteId}/top`, { kind, from, ...query } as Record<string, QueryValue>, ctx.signal),
    enabled: siteId.length > 0,
    refetchInterval,
  });
}

// ---------- 安全事件 ----------

export type EventFilters = Omit<EventListQuery, 'from' | 'to' | 'cursor' | 'limit'>;

export function eventQueryParams(filters: EventFilters, from: string, cursor: string | null | undefined): Record<string, QueryValue> {
  return { ...filters, from, cursor: cursor ?? undefined, limit: 50 } as Record<string, QueryValue>;
}

export interface EventsOptions {
  /** 自动刷新间隔（毫秒）。不传不刷新。 */
  refetchInterval?: number | false;
}

export function useEvents(siteId: string, filters: EventFilters, from: string, cursor: string | null, options: EventsOptions = {}) {
  return useQuery({
    queryKey: ['events', siteId, filters, from, cursor],
    queryFn: (ctx) => api.get<EventPageDto>(`/sites/${siteId}/events`, eventQueryParams(filters, from, cursor), ctx.signal),
    enabled: siteId.length > 0,
    refetchInterval: options.refetchInterval ?? false,
  });
}

// ---------- 策略 ----------

export function usePolicy(siteId: string) {
  return useQuery({
    queryKey: ['policy', siteId],
    queryFn: (ctx) => api.get<PolicyStateDto>(`/sites/${siteId}/policy`, undefined, ctx.signal),
    enabled: siteId.length > 0,
  });
}

function invalidatePolicy(qc: ReturnType<typeof useQueryClient>, siteId: string) {
  void qc.invalidateQueries({ queryKey: ['policy', siteId] });
  invalidateSite(qc, siteId);
}

/**
 * 保存策略时实际发出去的请求体：不放 document，放它的 base64（两者只能给一个）。
 * 为什么要绕一下：托管平台边缘的防火墙会检查请求体，里面有「敏感路径」就当成攻击直接拦掉（空响应体的 403），
 * 而策略里的蜜罐路径（/.env 这些）正是这类字符串，线上因此一直存不了策略。编码之后边缘看不到内容，
 * 服务端解开再照常校验（解不开回 400 INVALID_DOCUMENT_BASE64）。
 */
interface SavePolicyRequest {
  documentBase64: string;
  note?: SavePolicyBody['note'];
  expiresAt?: SavePolicyBody['expiresAt'];
}

/**
 * 策略文档 → UTF-8 字节 → base64。不能直接 btoa(JSON.stringify(…))：btoa 只认 latin1，
 * 文档里有中文（挑战页的标题和说明）时会抛错。分段转是为了不一次给 fromCharCode 传太多参数（参数个数有上限）。
 */
function encodePolicyDocument(document: PolicyDocument): string {
  const bytes = new TextEncoder().encode(JSON.stringify(document));
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function useSavePolicy(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    // 调用方照旧给 { document, note, expiresAt }；只有发出去的这一份把 document 换成 base64。
    mutationFn: (body: SavePolicyBody) => {
      const { document, ...rest } = body;
      const request: SavePolicyRequest = { documentBase64: encodePolicyDocument(document), ...rest };
      return api.put<PolicyStateDto>(`/sites/${siteId}/policy`, request);
    },
    onSuccess: () => invalidatePolicy(qc, siteId),
  });
}

export function useRollbackPolicy(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: { version: number; note?: string }) => api.post<PolicyStateDto>(`/sites/${siteId}/policy/rollback`, input),
    onSuccess: () => invalidatePolicy(qc, siteId),
  });
}

export function usePolicyVersions(siteId: string) {
  return useQuery({
    queryKey: ['policy', siteId, 'versions'],
    queryFn: (ctx) => api.get<PolicyVersionDto[]>(`/sites/${siteId}/policy/versions`, undefined, ctx.signal),
    enabled: siteId.length > 0,
  });
}

export function useImpact(siteId: string, hours = 24) {
  return useQuery({
    queryKey: ['policy', siteId, 'impact', hours],
    queryFn: (ctx) => api.get<ImpactDto>(`/sites/${siteId}/policy/impact`, { hours }, ctx.signal),
    enabled: siteId.length > 0,
  });
}

// ---------- 名单 ----------

export function useLists(siteId: string) {
  return useQuery({
    queryKey: ['lists', siteId],
    queryFn: (ctx) => api.get<ListEntriesDto>(`/sites/${siteId}/lists`, undefined, ctx.signal),
    enabled: siteId.length > 0,
  });
}

export interface CreateListEntryInput {
  action: ListAction;
  selectorType: SelectorType;
  selectorValue: string;
  ttlMinutes?: number | null;
  note?: string;
}

export function useCreateListEntry(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (input: CreateListEntryInput) => api.post<ListEntryDto>(`/sites/${siteId}/lists`, input),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['lists', siteId] }),
  });
}

export function useRevokeListEntry(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (id: string) => api.delete<ListEntryDto>(`/sites/${siteId}/lists/${id}`),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ['lists', siteId] }),
  });
}

// ---------- 源站 ----------

export function useUpdateOrigin(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: UpdateOriginBody) => api.put<OriginUpdateResult>(`/sites/${siteId}/origin`, body),
    onSuccess: () => invalidateSite(qc, siteId),
  });
}

export function useRotateOriginKey(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => api.post<RotateOriginKeyResult>(`/sites/${siteId}/origin/rotate-key`),
    onSuccess: () => invalidateSite(qc, siteId),
  });
}

export function useOriginCheck(siteId: string) {
  return useMutation({ mutationFn: () => api.post<OriginCheckResult>(`/sites/${siteId}/origin/check`) });
}

export type { EventPageDto };
