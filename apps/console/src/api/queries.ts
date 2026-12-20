import { useMutation, useQuery, useQueryClient, type QueryFunctionContext } from '@tanstack/react-query';
import type {
  CreateSiteBody,
  CreateSiteResult,
  EventListQuery,
  EventPageDto,
  ImpactDto,
  IntegrationInfo,
  ListAction,
  ListEntriesDto,
  ListEntryDto,
  OriginCheckResult,
  OverviewDto,
  PolicyStateDto,
  PolicyVersionDto,
  ReasonCategory,
  RotateOriginKeyResult,
  RotateSiteKeyResult,
  SavePolicyBody,
  SelectorType,
  SeriesBucket,
  SeriesDto,
  SiteDto,
  SiteKeysDto,
  TopDto,
  TopKind,
  UpdateOriginBody,
  UpdateSiteBody,
  UserRole,
} from '@mshield/protocol';
import { api, type QueryValue } from './client';

export interface SessionDto {
  user: { id: string; email: string; role: UserRole };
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
    mutationFn: (input: { email: string; password: string }) => api.post<SessionDto>('/auth/login', input),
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

export function useTop(siteId: string, kind: TopKind, from: string, options: { flaggedOnly?: boolean; limit?: number } = {}) {
  return useQuery({
    queryKey: ['top', siteId, kind, from, options],
    queryFn: (ctx) => api.get<TopDto>(`/sites/${siteId}/top`, { kind, from, ...options } as Record<string, QueryValue>, ctx.signal),
    enabled: siteId.length > 0,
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

export function useSavePolicy(siteId: string) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (body: SavePolicyBody) => api.put<PolicyStateDto>(`/sites/${siteId}/policy`, body),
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
