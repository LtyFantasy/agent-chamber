/**
 * AGENT-CODE-HOOK | Remote Sessions 的人类 HTTP 边界
 * DocSpace Agent Chamber / plans/remote-harness-sessions-prototype.md §6、§12.3–12.4、§12.9、§12.18、§12.20、RH-21、RH-25、§12.40、§12.43、§12.45、§12.46、RH-64
 * 设备凭据与原生 RPC 不进入 Web。私有流仅使查询失效，绝不从提示合成状态或重放命令。
 * 变更时同步文档与 tests/remote.test.tsx，核对权限、断线、轮次和结果未知。
 */
import { uiText } from '../i18n/format';
import {
  attachmentSchema,
  bindingSchema,
  type SessionBinding,
  collaborationPolicySchema,
  type CollaborationPolicy,
  authorizationDecisionResultSchema,
  authorizationDecisionSchema,
  authorizationPreviewResultSchema,
  authorizationPreviewSchema,
  authorizationStatusResultSchema,
  authorizationStatusSchema,
  commandRequestSchema,
  discoveryPolicySchema,
  renameEndpointSchema,
  type RenameEndpoint,
  endpointWorkspaceSchema,
  endpointUpdateSchema,
  remoteDeviceStatusSchema,
  type DiscoveryPolicy,
  snapshotMessageSchema,
  receiptSchema,
  sessionSchema,
  workspaceSchema,
  turnOutcomeSchema,
  type CommandRequest,
  type RemoteCommandResult,
  type RemoteEndpoint,
  type RemoteSession,
  type RemoteSnapshot,
} from '@agent-chamber/remote-protocol';
import { withAuthRetry, type AuthRetryAccess } from './auth-retry';
import { parseAgentPage } from './agent-connect-api';
import { httpReadBlob, httpReadEvents, httpRequest, HttpError, isRecord } from './http';

const uuid = commandRequestSchema.options[1].shape.sessionId;
const session = sessionSchema
  .omit({ nativeId: true })
  .extend({
    id: uuid,
    endpointId: uuid,
    // 仅人类云端历史有此投影，旧工作区不能成为新设备的创建或写入目标。
    archivedWorkspace: workspaceSchema.optional(),
  })
  .refine((s) => {
    const w = s.archivedWorkspace;
    return (
      !w ||
      (!w.create &&
        w.workspaceId === s.workspaceId &&
        w.installationId === s.installationId &&
        s.phase === 'unknown' &&
        !s.turnId &&
        !s.approvals.length &&
        !s.capabilities.send &&
        !s.capabilities.stop &&
        !s.capabilities.approve &&
        !s.capabilities.resume)
    );
  });
const receipt = receiptSchema
  .omit({ created: true, state: true })
  .extend({ sessionId: uuid.optional() });

function invalid(): never {
  throw new HttpError('invalid-response', uiText('remote.invalidSessionData'));
}

function sessions(data: unknown): RemoteSession[] {
  const result = session.array().safeParse(data);
  return result.success ? result.data : invalid();
}

/** 目录中的 catalog 仅供设置例外，不能作为会话可见或新建权限的依据。 */
function parseDiscovery(data: unknown): RemoteEndpoint['discovery'] {
  if (data === undefined) return;
  if (!isRecord(data)) invalid();
  const { catalog, hasSelection, ...fields } = data;
  const policy = discoveryPolicySchema.safeParse(fields);
  const projects = endpointWorkspaceSchema.array().safeParse(catalog);
  if (!policy.success || !projects.success || typeof hasSelection !== 'boolean') invalid();
  return { ...policy.data, catalog: projects.data, hasSelection };
}

/** 读写都使用当前登录会话。401 轮换时保留同一命令编号和载荷。 */
export function remoteApi(access: AuthRetryAccess) {
  const call = (
    path: string,
    signal: AbortSignal,
    body?: unknown,
    method: 'GET' | 'POST' | 'PUT' = body ? 'POST' : 'GET',
    feature?: 'input' | 'creation',
  ) =>
    withAuthRetry(
      access,
      (accessToken) =>
        httpRequest({
          path: '/remote' + path,
          // 旧版严格解析会话。离线和原生工具分别协商，目录、详情和回执能力一致。
          featureHeaders: {
            'X-Chamber-Antigravity': '1',
            'X-Chamber-Offline': '1',
            'X-Chamber-Session-Tools': '1',
            ...(feature && { 'X-Chamber-Antigravity-Input': '1' as const }),
            ...(feature === 'creation' && { 'X-Chamber-Antigravity-Creation': '1' as const }),
          },
          accessToken,
          signal,
          method,
          timeoutMs: body instanceof FormData ? 120000 : undefined,
          body,
        }),
      signal,
    );
  // RH-64 · 仅在线工作区列表及命令协商新建。配对与授权范围仍沿用发现协议。
  const sessionCall = (path: string, signal: AbortSignal, request?: CommandRequest) =>
    call(path, signal, request, request ? 'POST' : 'GET', request ? 'creation' : 'input');
  const result = (id: string, data: unknown): RemoteCommandResult => {
    if (!isRecord(data)) invalid();
    const { state, ...fields } = data;
    const parsed = receipt.safeParse(fields);
    if (!parsed.success || parsed.data.commandId !== id) invalid();
    if (state === 'pending') return { ...parsed.data, state };
    const final = receiptSchema.shape.state.safeParse(state);
    if (!final.success) invalid();
    return { ...parsed.data, state: final.data };
  };
  return {
    async deviceStatus(id: string, signal: AbortSignal) {
      const data = await call('/endpoints/' + uuid.parse(id) + '/status', signal);
      const checked = remoteDeviceStatusSchema.safeParse(data);
      if (!checked.success || checked.data.endpointId !== id) invalid();
      return checked.data;
    },
    async collaboration(id: string, signal: AbortSignal, policy?: CollaborationPolicy) {
      const body = policy && collaborationPolicySchema.parse(policy);
      const data = await call('/endpoints/' + uuid.parse(id) + '/collaboration', signal, body);
      const checked = collaborationPolicySchema.safeParse(data);
      // 保存必换版。旧回执不能当成已经收紧授权的凭据。
      if (!checked.success || checked.data.version === body?.version) invalid();
      return checked.data;
    },
    async binding(id: string, signal: AbortSignal, change?: SessionBinding) {
      const data = await call('/sessions/' + id + '/binding', signal, change);
      const checked = bindingSchema.safeParse(data);
      return checked.success ? checked.data : invalid();
    },
    async ownedAgents(ownerId: string, signal: AbortSignal) {
      const mine = new Map<string, string>();
      for (let page = 1; ; page++) {
        const data = await withAuthRetry(
          access,
          (accessToken) =>
            httpRequest({
              path:
                '/agents?status=active&ownerId=' +
                encodeURIComponent(ownerId) +
                '&pageSize=100&page=' +
                page,
              method: 'GET',
              accessToken,
              signal,
            }),
          signal,
        );
        const result = parseAgentPage(data);
        for (const agent of result.items)
          if (agent.ownerId === ownerId && agent.status === 'active')
            mine.set(agent.id, agent.name);
        if (!result.items.length || page * 100 >= result.total) return mine;
      }
    },
    async directory(signal: AbortSignal) {
      const [devices, list] = await Promise.all([
        call('/endpoints', signal, undefined, 'GET', 'creation'),
        sessionCall('/sessions?recovery=1', signal),
      ]);
      if (!Array.isArray(devices)) invalid();
      const endpoints = devices.map((d): RemoteEndpoint => {
        if (
          !isRecord(d) ||
          !uuid.safeParse(d.id).success ||
          typeof d.name !== 'string' ||
          typeof d.online !== 'boolean' ||
          !(d.lastSeenAt === null || typeof d.lastSeenAt === 'string')
        )
          invalid();
        // 新建权限是连接器在线能力，只能从目录读取，配对预览仍按授权快照解析。
        const workspaces = endpointWorkspaceSchema.array().safeParse(d.workspaces);
        if (!workspaces.success) invalid();
        const update = endpointUpdateSchema.optional().safeParse(d.connectorUpdate);
        if (!update.success) invalid();
        return {
          id: d.id as string,
          name: d.name,
          online: d.online,
          lastSeenAt: d.lastSeenAt,
          ...(update.data && { connectorUpdate: update.data }),
          workspaces: workspaces.data,
          discovery: parseDiscovery(d.discovery),
        };
      });
      // 两个并行 GET 可能跨越一次范围收缩。用有效授权的三元组取交集，绝不按目录名匹配。
      const key = (endpointId: string, w: { installationId: string; workspaceId: string }) =>
        JSON.stringify([endpointId, w.installationId, w.workspaceId]);
      const visible = new Set(endpoints.map((e) => e.id));
      const allowed = new Set(endpoints.flatMap((e) => e.workspaces.map((w) => key(e.id, w))));
      return {
        endpoints,
        sessions: sessions(list).filter((s) =>
          s.archivedWorkspace ? visible.has(s.endpointId) : allowed.has(key(s.endpointId, s)),
        ),
      };
    },
    async renameEndpoint(id: string, change: RenameEndpoint, signal: AbortSignal) {
      const body = renameEndpointSchema.parse(change);
      const data = await call('/endpoints/' + uuid.parse(id) + '/name', signal, body, 'PUT');
      if (!isRecord(data) || data.id !== id || data.name !== body.name) invalid();
      return body.name;
    },
    async updateDiscovery(endpointId: string, policy: DiscoveryPolicy, signal: AbortSignal) {
      const body = discoveryPolicySchema.parse(policy);
      const data = await call(
        // Unlike previous Web versions, this editor always includes the Claude Code switch.
        '/endpoints/' + uuid.parse(endpointId) + '/discovery?claude=1',
        signal,
        body,
        'PUT',
      );
      if (!isRecord(data) || data.revision !== body.revision + 1) invalid();
    },
    async snapshot(id: string, signal: AbortSignal, cursor?: string): Promise<RemoteSnapshot> {
      const data = await sessionCall(
        '/sessions/' +
          id +
          '/snapshot?recovery=1' +
          (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''),
        signal,
      );
      if (!isRecord(data) || !(data.nextCursor === null || typeof data.nextCursor === 'string'))
        invalid();
      const [current] = sessions([data.session]);
      const anchor = uuid.optional().safeParse(data.historyAnchor);
      if (
        !anchor.success ||
        (anchor.data && (data.nextCursor || !current.capabilities.historyPage))
      )
        invalid();
      const messages = snapshotMessageSchema.array().safeParse(data.messages);
      const outcomes = turnOutcomeSchema.array().optional().safeParse(data.turnOutcomes);
      if (!messages.success || !outcomes.success || current.id !== id) invalid();
      const turnOutcomes = outcomes.data;
      // A snapshot cannot give conflicting evidence for a single runtime and turn.
      if (turnOutcomes && new Set(turnOutcomes.map((o) => o.turnId)).size !== turnOutcomes.length)
        invalid();
      return {
        session: current,
        messages: messages.data,
        nextCursor: data.nextCursor,
        ...(anchor.data && { historyAnchor: anchor.data }),
        turnOutcomes,
      };
    },
    async upload(sessionId: string, file: File, signal: AbortSignal) {
      const data = new FormData();
      data.append('file', file);
      const parsed = attachmentSchema.safeParse(
        await call('/sessions/' + sessionId + '/attachments', signal, data),
      );
      if (
        !parsed.success ||
        !['image', 'file'].includes(parsed.data.kind) ||
        (parsed.data.status && parsed.data.status !== 'ready')
      )
        invalid();
      return parsed.data;
    },
    // 私有副本与临时文件只用认证请求获取，绝不将凭据拼入图片或下载链接。
    content(
      sessionId: string,
      attachmentId: string,
      part: 'thumbnail' | 'content',
      signal: AbortSignal,
    ) {
      return withAuthRetry(
        access,
        (accessToken) =>
          httpReadBlob({
            path: '/remote/sessions/' + sessionId + '/attachments/' + attachmentId + '/' + part,
            accessToken,
            signal,
            timeoutMs: 120000,
          }),
        signal,
      );
    },
    async previewAuthorization(
      input: ReturnType<typeof authorizationPreviewSchema.parse>,
      signal: AbortSignal,
    ) {
      const query = authorizationPreviewSchema.safeParse(input);
      if (!query.success) throw new HttpError('http', uiText('remote.invalidPairing'), 400);
      const result = authorizationPreviewResultSchema.safeParse(
        await call('/authorizations/preview?recovery=1', signal, query.data),
      );
      if (
        !result.success ||
        ('userCode' in query.data && result.data.userCode !== query.data.userCode)
      )
        invalid();
      // 自动呈现的恢复目标必须唯一，同一设备也不能以两种状态同时出现。
      const targets = result.data.recovery?.targets ?? [];
      if (
        targets.filter((target) => target.matched).length > 1 ||
        new Set(targets.map((target) => target.endpointId)).size !== targets.length
      )
        invalid();
      return result.data;
    },
    async decideAuthorization(
      input: ReturnType<typeof authorizationDecisionSchema.parse>,
      signal: AbortSignal,
    ) {
      const body = authorizationDecisionSchema.parse(input);
      const result = authorizationDecisionResultSchema.safeParse(
        await call('/authorizations/decide?claude=1', signal, body),
      );
      if (
        !result.success ||
        result.data.status !== (body.decision === 'approve' ? 'approved' : 'denied')
      )
        invalid();
      return result.data;
    },
    async authorizationStatus(requestId: string, signal: AbortSignal) {
      const body = authorizationStatusSchema.parse({ requestId });
      const result = authorizationStatusResultSchema.safeParse(
        await call('/authorizations/status', signal, body),
      );
      if (!result.success) invalid();
      return result.data;
    },
    async revoke(signal: AbortSignal, endpointId?: string) {
      const data = await call(
        endpointId ? '/endpoints/' + endpointId + '/revoke' : '/revoke-all',
        signal,
        {},
      );
      if (!isRecord(data) || data.revoked !== true) invalid();
    },
    async clear(signal: AbortSignal, id: string) {
      const data = await call('/sessions/' + id + '/clear', signal, {});
      if (!isRecord(data) || data.cleared !== true) invalid();
    },
    async command(endpointId: string, request: CommandRequest, signal: AbortSignal) {
      return result(
        request.commandId,
        await sessionCall('/endpoints/' + endpointId + '/commands', signal, request),
      );
    },
    async receipt(id: string, signal: AbortSignal) {
      return result(id, await call('/commands/' + id, signal));
    },
    events(
      signal: AbortSignal,
      refresh: () => void,
      revoked: (endpointId?: string) => void,
      scopeChanged?: (endpointId: string) => void,
    ) {
      return withAuthRetry(
        access,
        (accessToken) =>
          httpReadEvents({ path: '/remote/events', accessToken, signal }, (frame) => {
            let event: unknown;
            try {
              event = JSON.parse(frame);
            } catch {
              refresh();
              return;
            }
            if (isRecord(event) && event.type === 'revoked')
              revoked(typeof event.endpointId === 'string' ? event.endpointId : undefined);
            else if (
              isRecord(event) &&
              event.scopeChanged === true &&
              typeof event.endpointId === 'string'
            )
              scopeChanged?.(event.endpointId);
            refresh();
          }),
        signal,
      );
    },
  };
}

export type RemoteApi = ReturnType<typeof remoteApi>;
