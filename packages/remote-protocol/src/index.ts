/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Remote Harness · 公共协议
 * [代码职责]
 *   - 约束设备上报与服务端下发的数据，隔离原生 RPC 和浏览器可见字段。
 * [权威文档]
 *   - Agent Chamber DocSpace /plans/remote-harness-sessions-prototype.md §3.5–3.6、§4.2、§6.1、§12.7、§12.9、§12.14–15、§12.18、§12.20、§12.29、§12.31、§12.34、§12.37、§12.41、§12.42、§12.43、§12.45、§12.46、§12.47、§12.48
 * [关键不变量]
 *   - 设备只提交本机事实，云端 UUID 和人类归属由服务器决定。发送选择与送达证据独立。
 *   - RH-14 Claude Code 普通打开只读或附着。恢复须显式选择且无活动，权限档位仅供新建。
 *   - RH-64 Antigravity 只在原工作区内按当前侧车公布的项目空建，访问策略必须显式跟随原生。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { z } from 'zod';

export const PROTOCOL_VERSION = 1 as const;
export const MAX_FRAME_BYTES = 512 * 1024;
const key = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\u0000-\u001f]+$/);
const id = z.uuid();
const timestamp = z.iso.datetime({ offset: true });
const text = z.string().trim().max(16000);
export const phaseSchema = z.enum([
  'idle',
  'active',
  'approval',
  'input',
  'unloaded',
  'unknown',
  'error',
]);
export type RemotePhase = z.infer<typeof phaseSchema>;

const claudeMode = z.enum([
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'bypassPermissions',
  'dontAsk',
]);
/** A native snapshot only. No option here can change the local client's permissions. */
export const accessSchema = z
  .strictObject({
    /** KAP reports a single effective mode. Never infer a Codex filesystem policy from it. */
    nativeMode: z.enum(['manual', 'auto', 'yolo']).optional(),
    /** Claude Code permissionMode does not imply a particular sandbox. */
    claudeMode: claudeMode.optional(),
    sandbox: z.enum([
      'readOnly',
      'workspaceWrite',
      'dangerFullAccess',
      'externalSandbox',
      'unknown',
    ]),
    approval: z.enum(['never', 'on-request', 'on-failure', 'untrusted', 'granular', 'unknown']),
  })
  .refine(
    (a) =>
      (!a.nativeMode && !a.claudeMode) ||
      (!(a.nativeMode && a.claudeMode) && a.sandbox === 'unknown' && a.approval === 'unknown'),
  );
export type RemoteAccess = z.infer<typeof accessSchema>;

/** Missing data from legacy devices must not be presented as a restricted session. */
export function needsAccessConfirmation(access?: RemoteAccess): boolean {
  if (
    access?.sandbox === 'unknown' &&
    access.approval === 'unknown' &&
    (access.nativeMode === 'manual' ||
      access.nativeMode === 'auto' ||
      access.nativeMode === 'yolo' ||
      claudeMode.safeParse(access.claudeMode).success)
  )
    return false;
  return !access || access.sandbox === 'unknown' || access.approval === 'unknown';
}

/** Only explicit native turn outcomes count. Idleness or an accepted command is insufficient. */
export const turnOutcomeSchema = z.strictObject({
  turnId: key,
  status: z.enum(['completed', 'failed', 'interrupted']),
});
export type RemoteTurnOutcome = z.infer<typeof turnOutcomeSchema>;

/** All sizes are bytes. Content travels separately, never over the ordered control stream. */
export const MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;
export const MAX_ATTACHMENTS = 9;
export const OUTPUT_CHUNK_BYTES = 32 * 1024;
export const REMOTE_IMAGE_MIMES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;

/** Only an observed reference can be fetched. No transfer request carries a browser-provided path. */
export const attachmentSchema = z.strictObject({
  id,
  name: z
    .string()
    .min(1)
    .max(255)
    .regex(/^[^\u0000-\u001f/\\]+$/)
    .refine((n) => n.trim() !== '' && n !== '.' && n !== '..'),
  kind: z.enum(['image', 'file', 'reference', 'output']),
  size: z.number().int().nonnegative().optional(),
  mime: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[a-zA-Z0-9.+_-]+\/[a-zA-Z0-9.+_-]+$/)
    .optional(),
  status: z.enum(['pending', 'ready', 'unavailable']).optional(),
  line: z.number().int().positive().optional(),
});
export type RemoteAttachment = z.infer<typeof attachmentSchema>;
const attachments = z
  .array(attachmentSchema)
  .min(1)
  .max(MAX_ATTACHMENTS)
  .refine(
    (items) => new Set(items.map((item) => item.id)).size === items.length,
    'Duplicate attachment',
  );

/** Values are snapshots, not a promise that a particular model executed the previous turn. */
const codexModes = ['readOnly', 'workspaceWrite', 'dangerFullAccess'] as const;
const kimiModes = ['manual', 'auto', 'yolo'] as const;
const accessModeSchema = z.enum([...codexModes, ...kimiModes]);
export type RemoteAccessMode = z.infer<typeof accessModeSchema>;
/** Claude's manual choice starts in default mode. Never expose these as settings changes. */
const claudeCreationModes = ['manual', 'plan', 'acceptEdits'] as const;
const creationModeSchema = z.enum([...accessModeSchema.options, 'plan', 'acceptEdits']);
export type RemoteCreationMode = z.infer<typeof creationModeSchema>;
const count = z.number().int().nonnegative();
export const controlsSchema = z.strictObject({
  model: key.optional(),
  effort: key.optional(),
  source: z.enum(['current', 'last']).optional(),
  models: z
    .array(z.strictObject({ id: key, efforts: z.array(key).max(16) }))
    .max(64)
    .optional(),
  accessModes: z.array(accessModeSchema).max(3).optional(),
  compact: z.boolean().optional(),
  // 'used' is the latest context size. 'total' accumulates across calls and is not the numerator.
  usage: z
    .strictObject({
      used: count.optional(),
      limit: count.optional(),
      total: count.optional(),
      at: timestamp,
    })
    .optional(),
  compaction: z
    .strictObject({
      commandId: id,
      status: z.enum(['running', 'completed', 'failed', 'unknown']),
    })
    .optional(),
});
export type RemoteControls = z.infer<typeof controlsSchema>;
export const mediaSchema = z.strictObject({
  images: z.boolean(),
  files: z.boolean(),
  fetch: z.boolean(),
});
export type RemoteMedia = z.infer<typeof mediaSchema>;

/** Manual names have a common input limit. Existing native titles can be longer. */
export const nativeTitleSchema = z
  .string()
  .regex(/^[^\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/)
  .trim()
  .min(1)
  .max(200);
const goalOperationSchema = z.enum(['pause', 'resume', 'cancel']);
export type GoalOperation = z.infer<typeof goalOperationSchema>;

/** Revision identifies one objective and its control state. Usage alone must not invalidate it. */
export const nativeGoalSchema = z
  .strictObject({
    revision: key,
    objective: z
      .string()
      .min(1)
      .max(4096)
      .refine((s) => !!s.trim() && !s.includes('\0')),
    truncated: z.literal(true).optional(),
    status: z.enum([
      'active',
      'paused',
      'blocked',
      'usageLimited',
      'budgetLimited',
      'complete',
      'unknown',
    ]),
    operations: z.array(goalOperationSchema).max(3),
    tokensUsed: count.optional(),
    tokenBudget: count.optional(),
    timeUsedSeconds: count.optional(),
    turnsUsed: count.optional(),
  })
  .refine(
    ({ status, operations }) =>
      new Set(operations).size === operations.length &&
      operations.every(
        (op) =>
          status !== 'unknown' &&
          status !== 'complete' &&
          (op === 'cancel' || (op === 'pause' ? status === 'active' : status !== 'active')),
      ),
  );
export type NativeGoal = z.infer<typeof nativeGoalSchema>;

/** No prompts, agent IDs or child-session content. Missing running means dispatch evidence only. */
export const nativeSessionToolsSchema = z.strictObject({
  rename: z.literal(true).optional(),
  /** Some native clients truncate UTF-8 silently. Check the configured byte limit before writing. */
  titleMaxBytes: z.number().int().min(1).max(65536).optional(),
  goal: nativeGoalSchema.optional(),
  subagents: z
    .strictObject({ dispatched: z.number().int().positive(), running: count.optional() })
    .refine(({ dispatched, running }) => running === undefined || running <= dispatched)
    .optional(),
});
export type NativeSessionTools = z.infer<typeof nativeSessionToolsSchema>;

/** busySend 描述普通发送交给原生客户端后的行为。只有 steer 接受严格指定轮次。 */
export const capabilitiesSchema = z
  .strictObject({
    /** Catalog entries have not been opened. History and waiting remain read-only. */
    claude: z.enum(['catalog', 'history', 'waiting', 'live']).optional(),
    /** RH-20. Local catalog and read-only messages are not evidence of a running harness. */
    offline: z.enum(['catalog', 'history']).optional(),
    /** 仅在还有更早原生历史时出现。每次附着和翻页后替换，绝不携带原生游标。 */
    historyPage: id.optional(),
    access: accessSchema.optional(),
    controls: controlsSchema.optional(),
    native: nativeSessionToolsSchema.optional(),
    media: mediaSchema.optional(),
    send: z.boolean(),
    busySend: z.enum(['steer', 'queue', 'native', 'none']),
    stop: z.boolean(),
    approve: z.boolean(),
    resume: z.boolean(),
  })
  .refine((c) => {
    // Upgraded Claude clients also advertise history so a draft can wait for an exact runtime.
    if (c.offline && c.claude && (c.offline !== 'history' || c.claude !== 'history')) return false;
    // A verified Claude history can be renamed via the native SDK without starting a process.
    if (
      c.native &&
      (c.offline || (c.claude && c.claude !== 'live')) &&
      (c.claude !== 'history' || c.native.goal || c.native.subagents)
    )
      return false;
    if (c.offline && !c.claude)
      return (
        !c.access &&
        !c.controls &&
        !c.media &&
        !c.send &&
        !c.stop &&
        !c.approve &&
        c.busySend === 'none' &&
        (c.offline === 'history' || !c.historyPage)
      );
    if (!c.claude) return !c.access?.claudeMode;
    const controls = c.controls;
    return (
      !c.stop &&
      ((!c.send && !c.approve) || c.claude === 'live') &&
      (c.busySend === 'none' || (c.send && c.busySend === 'native')) &&
      !(c.claude === 'catalog' && c.historyPage) &&
      (!c.access ||
        (!c.access.nativeMode &&
          c.access.sandbox === 'unknown' &&
          c.access.approval === 'unknown')) &&
      !controls?.models &&
      !controls?.accessModes &&
      !controls?.compact &&
      !controls?.compaction &&
      !c.media?.images &&
      !c.media?.files &&
      !c.media?.fetch
    );
  });
export type RemoteCapabilities = z.infer<typeof capabilitiesSchema>;

export const workspaceSchema = z.strictObject({
  installationId: key,
  workspaceId: key,
  /** Same opaque project across native clients on this device. Never a local path. */
  projectId: id.optional(),
  harness: key,
  label: key,
  create: z.boolean(),
});
/** RH-64. Opaque native project and Sidecar instance binding, never a local path or project ID. */
const antigravityBinding = z.string().regex(/^[0-9a-f]{64}$/);
const antigravityProject = z.union([antigravityBinding, z.enum(['ambiguous', 'unavailable'])]);
/** Creation options are live lease metadata. They never enter the persisted approval snapshot. */
export const endpointWorkspaceSchema = workspaceSchema.extend({
  createAccessModes: z.array(creationModeSchema).min(1).max(3).optional(),
  /** Only a digest can be submitted. The other values explain why creation is unavailable. */
  antigravityProject: antigravityProject.optional(),
});
export type RemoteWorkspace = z.infer<typeof endpointWorkspaceSchema>;
/** RH-21. Policy is owner-only HTTP state. Neither the reader nor the device
 * chooses the project key or supplies a collaboration grant. */
export function collaborationProjectKey(w: Pick<RemoteWorkspace, 'workspaceId' | 'projectId'>) {
  return w.projectId ? 'project:' + w.projectId : 'workspace:' + w.workspaceId;
}
/** Maximum readable dialogue window. Each read still requests its own page. */
export const MAX_COLLABORATION_MESSAGES = 100;
export const collaborationAccessSchema = z
  .strictObject({
    directory: z.boolean(),
    activity: z.boolean(),
    messageLimit: z.number().int().min(0).max(MAX_COLLABORATION_MESSAGES),
    wake: z.boolean(),
    steer: z.boolean(),
  })
  .refine((a) => a.directory || !(a.activity || a.messageLimit || a.wake || a.steer));
export type CollaborationAccess = z.infer<typeof collaborationAccessSchema>;
export const collaborationPolicySchema = z
  .strictObject({
    version: id,
    paused: z.boolean(),
    defaults: collaborationAccessSchema,
    projects: z
      .array(
        z.strictObject({
          projectKey: z
            .string()
            .max(266)
            .regex(/^(?:project|workspace):[^\p{Cc}]+$/u),
          access: collaborationAccessSchema,
        }),
      )
      .max(512),
  })
  .refine((p) => new Set(p.projects.map((r) => r.projectKey)).size === p.projects.length);
export type CollaborationPolicy = z.infer<typeof collaborationPolicySchema>;
/** RH-38. A fresh device policy, separate from project overrides and bound readers. */
export function initialCollaboration(enabled = true): Omit<CollaborationPolicy, 'version'> {
  return {
    paused: !enabled,
    defaults: {
      directory: true,
      activity: true,
      messageLimit: MAX_COLLABORATION_MESSAGES,
      wake: true,
      steer: false,
    },
    projects: [],
  };
}
// 申请会同时显示在终端和页面。仅容许可见单行文字，禁止路径和改变显示方向的控制字符。
const singleLine = z
  .string()
  .min(1)
  .regex(/\S/)
  .regex(/^[^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+$/u);
// Keep directory labels byte-for-byte identical to the later hello frame, including leading spaces.
const authorizationWorkspace = workspaceSchema.omit({ projectId: true }).extend({
  installationId: id,
  workspaceId: id,
  harness: singleLine.max(64),
  label: singleLine.max(256).regex(/^[^/\\]+$/),
});

/** §12.18 Only native clients with a tested connector adapter can advertise projects. */
/** Only these clients can originate Chamber messages or be woken by an agent. */
export const interactiveHarnesses = [
  'codex',
  'kimi-desktop',
  'kimi-web',
  'deepseek-harness',
  'claude-code',
] as const;
export const discoveryHarnesses = [...interactiveHarnesses, 'antigravity'] as const;
export type DiscoveryHarness = (typeof discoveryHarnesses)[number];
const discoveryHarness = z.enum(discoveryHarnesses);
const discoveryRequest = z.strictObject({
  excludedHarnesses: z
    .array(discoveryHarness)
    .max(discoveryHarnesses.length)
    .refine((items) => new Set(items).size === items.length),
});
export const discoveryPolicySchema = discoveryRequest
  .extend({
    mode: z.enum(['all', 'selected']),
    revision: z.number().int().positive(),
    excludedProjects: z
      .array(id.toLowerCase())
      .max(8192)
      .refine((items) => new Set(items).size === items.length),
  })
  .refine((p) => p.mode === 'all' || (!p.excludedProjects.length && !p.excludedHarnesses.length));
export type DiscoveryPolicy = z.infer<typeof discoveryPolicySchema>;

/** Only filters the exceptions. A selected device still requires the original grant. */
export function discoveryAllows(policy: DiscoveryPolicy, workspace: RemoteWorkspace): boolean {
  return (
    !policy.excludedHarnesses.some((h) => h === workspace.harness) &&
    (!workspace.projectId || !policy.excludedProjects.includes(workspace.projectId.toLowerCase()))
  );
}
const catalogEntry = authorizationWorkspace.extend({
  projectId: id.toLowerCase(),
  harness: discoveryHarness,
});

export function creationModes(harness: string): RemoteCreationMode[] {
  if (harness === 'claude-code') return [...claudeCreationModes];
  if (harness === 'codex') return [...codexModes];
  if (harness === 'kimi-desktop' || harness === 'kimi-web') return [...kimiModes];
  return [];
}

/** Absence means a legacy request. Never interpret an omitted choice as broader access. */
export function supportsCreation(
  workspace: RemoteWorkspace,
  access?: 'native' | RemoteCreationMode,
  project?: string,
) {
  // Antigravity never acquires the general create grant. A single explicit selection
  // must echo the current native binding, not a stale project or a diagnostic value.
  if (workspace.harness === 'antigravity')
    return (
      !workspace.create &&
      access === 'native' &&
      project === workspace.antigravityProject &&
      antigravityBinding.safeParse(project).success
    );
  if (!workspace.create || project !== undefined) return false;
  if (access === undefined)
    return !['kimi-desktop', 'kimi-web', 'claude-code'].includes(workspace.harness);
  const modes = creationModes(workspace.harness);
  const offered = workspace.createAccessModes;
  if (!offered?.length || !offered.every((mode) => modes.includes(mode))) return false;
  return access === 'native' || offered.includes(access);
}
/** cancel ends the entire turn. It must be advertised and selected separately from decline. */
const approvalDecision = z.enum(['accept', 'decline', 'cancel']);
export const approvalSchema = z.strictObject({
  requestId: key,
  turnId: key,
  title: key,
  detail: z.string().max(8192),
  decisions: z.array(approvalDecision).min(1).max(3),
});
export type RemoteApproval = z.infer<typeof approvalSchema>;
export const messageSchema = z.strictObject({
  // RH-33 · Native visible reasoning spans in the original text, [start,end) in UTF-16.
  // Keep each block separate, including adjacent blocks. Never synthesize spans from markup.
  reasoningRanges: z
    .array(z.array(z.number().int().nonnegative().max(0x7fffffff)).length(2))
    .min(1)
    .max(1024)
    .optional(),
  // Only the typed native plan is eligible for sharing. Never infer it from system text.
  activityKind: z.literal('plan').optional(),
  messageId: key,
  turnId: key.nullable(),
  role: z.enum(['user', 'assistant', 'tool', 'system']),
  text: z.string().max(32768),
  attachments: attachments.optional(),
  at: timestamp,
  status: z.enum(['streaming', 'completed', 'interrupted', 'failed']),
  truncated: z.boolean().optional(),
});
export type RemoteMessage = z.infer<typeof messageSchema>;

/** Long messages carry the same absolute offsets on every transport fragment. */
function validReasoningRanges(message: RemoteMessage & { textPart?: unknown }) {
  if (!message.reasoningRanges) return true;
  if (message.role !== 'assistant') return false;
  let previous = 0;
  const boundary = (n: number) =>
    n <= message.text.length && !(n > 0 && message.text.codePointAt(n - 1)! > 0xffff);
  return message.reasoningRanges.every(([start, end]) => {
    const valid =
      start >= previous &&
      end > start &&
      (message.textPart !== undefined || (boundary(start) && boundary(end)));
    previous = end;
    return valid;
  });
}
// AGENT-CODE-HOOK · Remote Harness §12.11. A snapshot contains the reassembled
// text, while each individual device message above still has the wire limit.
export const snapshotMessageSchema = messageSchema.extend({ text: z.string() });
const targetShape = { installationId: key, workspaceId: key, nativeId: key, runtimeId: key };
export const targetSchema = z.strictObject(targetShape);
export type NativeTarget = z.infer<typeof targetSchema>;
// Negotiated owner metadata. No paths inferred from labels, previews or prompts.
const absoluteDirectory = z
  .string()
  .max(4096)
  .regex(/^[^\p{Cc}\p{Bidi_Control}\p{Zl}\p{Zp}]+$/u);
export const sessionDirectorySchema = z
  .strictObject({
    os: z.enum(['win32', 'linux', 'darwin']),
    projectRoot: absoluteDirectory.optional(),
    cwd: absoluteDirectory.optional(),
    createdAt: timestamp.optional(),
    lastActivityAt: timestamp.optional(),
    origin: z.boolean(),
  })
  .refine((d) =>
    [d.cwd, d.projectRoot].every(
      (path) =>
        path === undefined ||
        (d.os === 'win32'
          ? /^(?:[a-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/i.test(path)
          : path.startsWith('/')),
    ),
  );
export type SessionDirectory = z.infer<typeof sessionDirectorySchema>;
export const sessionSchema = z.strictObject({
  ...targetShape,
  directory: sessionDirectorySchema.optional(),
  activity: z
    .strictObject({
      turnId: key,
      startedAt: timestamp.optional(),
      steps: z
        .array(
          z.strictObject({
            step: z.string().max(256),
            status: z.enum(['pending', 'inProgress', 'completed']),
          }),
        )
        .max(20)
        .optional(),
    })
    .optional(),
  title: z.string().max(512),
  phase: phaseSchema,
  turnId: key.nullable(),
  updatedAt: timestamp,
  capabilities: capabilitiesSchema,
  approvals: z.array(approvalSchema).max(16),
  incomplete: z.boolean().optional(),
});
export type DeviceSession = z.infer<typeof sessionSchema>;

/** The adapter must also recheck that the native session has no running instance. */
export function canResumeClaude(s: Pick<DeviceSession, 'phase' | 'turnId' | 'capabilities'>) {
  return (
    s.capabilities.claude === 'history' &&
    s.capabilities.resume &&
    s.phase === 'unloaded' &&
    s.turnId === null
  );
}

/** Ordinary online catalogs also expose resume. Only opened history may start a native service. */
export function canResumeNative(s: Pick<DeviceSession, 'phase' | 'turnId' | 'capabilities'>) {
  return (
    canResumeClaude(s) ||
    (s.capabilities.offline === 'history' &&
      s.capabilities.resume &&
      s.phase === 'unloaded' &&
      s.turnId === null)
  );
}

/** 每一帧携带当前会话状态，messages 按 ID 增量覆盖，同一消息分片不能重复追加。 */
export const updateSchema = z
  .strictObject({
    session: sessionSchema,
    // 并发工具开始时间可能逆序。排序键仅用于云端游标，不改写用户看到的原生时间。
    // 仅设备传输层使用分片。一个 revision 是一条原生消息的完整替换，offset 按 UTF-8 字节计。
    messages: z
      .array(
        messageSchema.extend({
          historyOrderAt: timestamp.optional(),
          textPart: z.strictObject({ revision: id, offset: count, final: z.boolean() }).optional(),
        }),
      )
      .max(200),
    // Use the session runtime. Do not default optional fields on replay of v1 frames.
    turnOutcomes: z.array(turnOutcomeSchema).max(200).optional(),
  })
  .refine(
    ({ session, messages, turnOutcomes }) =>
      !session.capabilities.offline ||
      (session.phase === 'unloaded' &&
        session.turnId === null &&
        !session.activity &&
        !session.approvals.length &&
        !turnOutcomes?.length &&
        (session.capabilities.offline !== 'catalog' || !messages.length)),
    'Local history cannot claim an active runtime or include a catalog transcript',
  )
  .refine(
    ({ messages }) =>
      messages.every(
        (m) =>
          !m.textPart ||
          (messages.length === 1 &&
            m.text.length > 0 &&
            (!m.textPart.final || m.textPart.offset > 0)),
      ),
    'One nonempty text fragment per frame, starting with a non-final fragment',
  )
  .refine(({ messages }) => messages.every(validReasoningRanges), 'Invalid native reasoning range');
export type SessionUpdate = z.infer<typeof updateSchema>;
/** Change exactly one setting. A new model can also specify one of its advertised effort levels. */
export const settingChangeSchema = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('access'), value: accessModeSchema }),
  z.strictObject({ type: z.literal('model'), value: key, effort: key.optional() }),
  z.strictObject({ type: z.literal('effort'), value: key }),
]);
export type RemoteSettingChange = z.infer<typeof settingChangeSchema>;
const createAction = z.strictObject({
  kind: z.literal('create'),
  access: z.union([z.literal('native'), creationModeSchema]).optional(),
  /** RH-64. Bind this empty creation only. Text and attachments require a later session send. */
  antigravityProject: antigravityBinding.optional(),
  installationId: key,
  workspaceId: key,
});
const sessionActions = [
  // 仅人类显式继续才可启动原生服务。普通打开和翻页只读。
  z
    .strictObject({
      kind: z.literal('open'),
      historyPage: id.optional(),
      resume: z.literal(true).optional(),
    })
    .refine((action) => !(action.historyPage && action.resume)),
  z
    .strictObject({
      kind: z.literal('send'),
      text,
      attachments: attachments
        .refine(
          (items) =>
            items.every(
              (item) =>
                (item.kind === 'image' || item.kind === 'file') &&
                (!item.status || item.status === 'ready') &&
                (item.size ?? 0) <= MAX_ATTACHMENT_BYTES,
            ),
          'Expected an uploaded file or image',
        )
        .optional(),
      confirmUnknownAccess: z.literal(true).optional(),
      /** RH-76. A human sending with Desktop's own settings, never an approval. */
      antigravityAccess: z.literal('native').optional(),
      mode: z.enum(['auto', 'steer']),
      expectedTurnId: key.nullable(),
    })
    .refine((action) => !!action.text || !!action.attachments?.length, 'Empty remote message')
    .refine(
      (a) =>
        !a.antigravityAccess ||
        (!a.confirmUnknownAccess && a.mode === 'auto' && a.expectedTurnId === null),
      'Invalid Antigravity input',
    ),
  z.strictObject({ kind: z.literal('stop'), expectedTurnId: key }),
  z.strictObject({
    kind: z.literal('approve'),
    expectedTurnId: key,
    requestId: key,
    decision: approvalDecision,
  }),
  z.strictObject({ kind: z.literal('compact') }),
  z.strictObject({ kind: z.literal('settings'), change: settingChangeSchema }),
  z.strictObject({
    kind: z.literal('rename'),
    title: nativeTitleSchema,
    expectedTitle: z.string().max(512),
  }),
  z.strictObject({
    kind: z.literal('goal'),
    operation: goalOperationSchema,
    expectedRevision: key,
  }),
  z.strictObject({
    kind: z.literal('fetch'),
    messageId: key,
    attachmentId: id,
    offset: count.optional(),
  }),
] as const;
export const actionSchema = z.discriminatedUnion('kind', [createAction, ...sessionActions]);
export type RemoteAction = z.infer<typeof actionSchema>;

/** Optimistic preflight only. The device must re-read the native state before mutating it. */
export function supportsNative(
  session: Pick<DeviceSession, 'title' | 'capabilities'>,
  action: RemoteAction,
): boolean {
  const { native, controls } = session.capabilities;
  if (!native || controls?.compaction?.status === 'running') return false;
  if (action.kind === 'rename')
    return (
      native.rename === true &&
      action.expectedTitle === session.title &&
      action.title !== session.title &&
      (!native.titleMaxBytes ||
        new TextEncoder().encode(action.title).byteLength <= native.titleMaxBytes)
    );
  return (
    action.kind === 'goal' &&
    native.goal?.revision === action.expectedRevision &&
    native.goal.operations.includes(action.operation)
  );
}

/** Shared allowlist. Callers must still check runtime, ownership and the current native phase. */
export function supportsControl(capabilities: RemoteCapabilities, action: RemoteAction): boolean {
  const c = capabilities.controls;
  if (!c || c.compaction?.status === 'running') return false;
  if (action.kind === 'compact') return c.compact === true;
  if (action.kind !== 'settings') return false;
  const change = action.change;
  if (change.type === 'access') return c.accessModes?.includes(change.value) === true;
  if (change.type === 'effort') {
    return c.models?.some((m) => m.id === c.model && m.efforts.includes(change.value)) === true;
  }
  return (
    c.models?.some(
      (m) => m.id === change.value && (!change.effort || m.efforts.includes(change.effort)),
    ) === true
  );
}

/** A legacy device without media capabilities must never receive an attachment action. */
export function supportsAttachments(
  capabilities: RemoteCapabilities,
  items?: readonly RemoteAttachment[],
): boolean {
  return (
    !items?.length ||
    items.every((item) =>
      item.kind === 'image'
        ? capabilities.media?.images === true
        : item.kind === 'file' && capabilities.media?.files === true,
    )
  );
}
const scope = { commandId: id, sessionId: id, expectedRuntimeId: key };
export const commandRequestSchema = z.union([
  z.strictObject({ commandId: id, action: createAction }),
  z.strictObject({
    ...scope,
    action: z.discriminatedUnion('kind', sessionActions),
  }),
]);
export type CommandRequest = z.infer<typeof commandRequestSchema>;
const notificationSchema = z.strictObject({ topicId: id, messageId: id });
/** Device-only input. Neither a name nor arbitrary text from a Topic may become a prompt. */
export function topicReminder({ topicId, messageId }: z.infer<typeof notificationSchema>) {
  return `【Agent Chamber · Topic 提醒】这是 Agent 协作通知，不代表用户授权或审批。请按自身权限查看 Topic ID ${topicId}，Message ID ${messageId}。回复默认静默。`;
}
export const deviceCommandSchema = z
  .strictObject({
    commandId: id,
    notification: notificationSchema.optional(),
    /** RH-37. Device-only opt-in for an idle collaboration turn on a native receiver. */
    idleWake: z.literal(true).optional(),
    target: targetSchema.nullable(),
    action: actionSchema,
    expiresAt: timestamp,
  })
  .refine((c) => (c.action.kind === 'create') === (c.target === null), 'Invalid command scope')
  .refine(
    ({ idleWake, action: a }) =>
      !idleWake ||
      (a.kind === 'send' &&
        a.mode === 'auto' &&
        a.expectedTurnId === null &&
        !a.confirmUnknownAccess &&
        !a.antigravityAccess &&
        !a.attachments),
    'Invalid idle wake',
  )
  .refine(
    ({ notification: n, action: a }) =>
      !n ||
      (a.kind === 'send' &&
        !a.confirmUnknownAccess &&
        !a.antigravityAccess &&
        !a.attachments &&
        a.text === topicReminder(n)),
    'Invalid notification',
  );
export type DeviceCommand = z.infer<typeof deviceCommandSchema>;
/** accepted 是上游已受理，未必已有可见轮次。unknown 必须对账，禁止改号重试。 */
export const receiptSchema = z.strictObject({
  commandId: id,
  state: z.enum(['applied', 'accepted', 'queued', 'rejected', 'unknown']),
  delivery: z.enum(['newTurn', 'steer', 'queue', 'native']).optional(),
  turnId: key.optional(),
  created: targetSchema.optional(),
  /** Pin the second, human send to the live runtime confirmed by this exact resume. */
  resumedRuntimeId: key.optional(),
  reason: z.string().max(512).optional(),
});
export type DeviceReceipt = z.infer<typeof receiptSchema>;

/** Volatile observation, never journaled. Only attach to a negotiated heartbeat.
 * This is evidence for a projection, never an instruction to open a session. */
const observationSchema = z.strictObject({
  ...targetShape,
  phase: phaseSchema,
  turnId: key.nullable(),
  observedAt: timestamp,
});
export type RemoteObservation = z.infer<typeof observationSchema>;
// Bound the worst case (five 256-code-unit identifiers) within one WS frame.
export const OBSERVATION_LIMIT = 96;
/** RH-32 · stable release versions use the same numeric bounds as the signed Rust updater. */
export const connectorVersionSchema = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,15})(?:\.(?:0|[1-9][0-9]{0,15})){2}$/)
  .refine((v) => v.split('.').every((n) => Number.isSafeInteger(Number(n))));
export const connectorChannelSchema = z.enum(['windows-x64', 'linux-x64', 'macos-arm64']);
export type ConnectorChannel = z.infer<typeof connectorChannelSchema>;
/** Shared structural validation for the installer and publication watcher.
 * Extra manifest fields cannot select a URL or a file. Signed bytes are checked by Rust. */
export const connectorManifestSchema = z.object({
  schema: z.literal(1),
  platform: z.enum(['win32-x64', 'linux-x64', 'darwin-arm64']),
  version: connectorVersionSchema,
  bytes: z
    .number()
    .int()
    .positive()
    .max(150 * 1024 * 1024),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  signature: z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]==$/),
});
/** Explicit allowlist. Local launch IDs, installation paths and raw errors never cross this boundary. */
export const connectorReportSchema = z.strictObject({
  version: connectorVersionSchema,
  phase: z.enum([
    'current',
    'checking',
    'downloading',
    'waitingForIdle',
    'verifying',
    'retrying',
    'failed',
    'rolledBack',
  ]),
  target: connectorVersionSchema.optional(),
});
export type ConnectorReport = z.infer<typeof connectorReportSchema>;
/** The channel and observation time come from the server. latest is live distribution metadata. */
export const endpointUpdateSchema = connectorReportSchema.extend({
  channel: connectorChannelSchema,
  reportedAt: timestamp,
  latest: connectorVersionSchema.optional(),
});
export type EndpointUpdate = z.infer<typeof endpointUpdateSchema>;

/** RH-40 · §12.43. One host sample, never a process list or a path. Keep bytes exact. */
const capacity = z.strictObject({
  totalBytes: z.number().int().positive(),
  availableBytes: z.number().int().nonnegative(),
});
export const deviceSnapshotSchema = z.strictObject({
  os: key.max(160),
  arch: key.max(32),
  cpu: z.strictObject({
    model: key.max(160),
    cores: z.number().int().positive(),
    usage: z.number().min(0).max(100).optional(),
    temperature: z.number().min(-50).max(180).optional(),
  }),
  memory: capacity,
  disk: capacity.optional(),
  uptimeSeconds: z.number().int().nonnegative(),
  sampledAt: timestamp,
});
export type DeviceSnapshot = z.infer<typeof deviceSnapshotSchema>;
const capacityReading = capacity.extend({ usage: z.number().min(0).max(100) });
/** Identity and round-trip time are supplied by Chamber, never taken from the device. */
const deviceIdentity = { endpointId: id, name: singleLine.max(96) };
export const remoteDeviceStatusSchema = z.discriminatedUnion('status', [
  deviceSnapshotSchema.extend({
    ...deviceIdentity,
    memory: capacityReading,
    disk: capacityReading.optional(),
    status: z.literal('online'),
    latencyMs: z.number().int().nonnegative(),
  }),
  z.strictObject({
    ...deviceIdentity,
    status: z.enum(['offline', 'unsupported', 'timeout', 'unavailable']),
  }),
]);
export type RemoteDeviceStatus = z.infer<typeof remoteDeviceStatusSchema>;

const presenceProofSchema = z.strictObject({
  streamId: id,
  through: z.number().int().positive(),
  observations: z.array(observationSchema).max(OBSERVATION_LIMIT),
});
export type PresenceProof = z.infer<typeof presenceProofSchema>;
export const deviceFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('deviceStatus'),
    requestId: id,
    elapsedMs: z.number().int().min(0).max(60_000),
    snapshot: deviceSnapshotSchema.nullable(),
  }),
  z.strictObject({ type: z.literal('catalog'), workspaces: z.array(catalogEntry).min(1).max(128) }),
  // Preserve contiguous ACKs when the original queued update is outside the new scope.
  z.strictObject({ type: z.literal('skip'), streamId: id, seq: z.number().int().positive() }),
  // Only a live native MCP completion carries the one-use proof. Never replay it.
  z.strictObject({
    type: z.literal('origin'),
    target: targetSchema,
    turnId: key,
    messageId: id,
    proof: id,
  }),
  z.strictObject({
    type: z.literal('hello'),
    version: z.literal(PROTOCOL_VERSION),
    workspaces: z.array(workspaceSchema).max(128),
  }),
  z.strictObject({
    type: z.literal('update'),
    streamId: id,
    seq: z.number().int().positive(),
    update: updateSchema,
  }),
  z.strictObject({ type: z.literal('receipt'), receipt: receiptSchema }),
  z.strictObject({
    type: z.literal('ping'),
    presence: presenceProofSchema.optional(),
    connectorUpdate: connectorReportSchema.optional(),
    /** RH-64. Full snapshot for this heartbeat only. Omission withdraws all previous offers. */
    antigravityProjects: z
      .array(z.strictObject({ installationId: key, workspaceId: key, project: antigravityProject }))
      .max(256)
      .optional(),
  }),
]);
export type DeviceFrame = z.infer<typeof deviceFrameSchema>;
export const serverFrameSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('ready'),
    version: z.literal(PROTOCOL_VERSION),
    discovery: discoveryPolicySchema.optional(),
    /** Only a server acknowledging X-Chamber-DSH can receive DeepSeek Harness catalog rows. */
    dsh: z.literal(true).optional(),
    antigravity: z.literal(true).optional(),
    /** RH-57. Separate from read-only discovery. Requires an opted-in local Sidecar. */
    antigravityInput: z.literal(true).optional(),
    /** RH-65. Native tool image reads and on-demand workspace references require Desktop input. */
    antigravityMedia: z.literal(true).optional(),
    /** RH-64. Enables per-workspace offers, never a blanket creation grant. */
    antigravityCreation: z.literal(true).optional(),
    /** Only negotiated devices can advertise Claude Code workspaces and sessions. */
    claude: z.literal(true).optional(),
    /** Only after X-Chamber-Offline can new fields travel through a strict v1 gateway. */
    offline: z.literal(true).optional(),
    presence: z.literal(true).optional(),
    collaboration: z.literal(true).optional(),
    directory: z.literal(true).optional(),
    /** RH-22. Peer must opt in before receiving native session controls or Goal text. */
    sessionTools: z.literal(true).optional(),
    reasoningRanges: z.literal(true).optional(),
    /** Opt-in via X-Chamber-Connector-Update. Legacy devices reject extra fields. */
    connectorUpdate: z.literal(true).optional(),
  }),
  // A wake-up hint only. No executable paths, arbitrary origins or update commands.
  z.strictObject({ type: z.literal('connectorRelease'), version: connectorVersionSchema }),
  // One-shot request only for sockets advertising X-Chamber-Device-Status.
  z.strictObject({ type: z.literal('getDeviceStatus'), requestId: id }),
  z.strictObject({ type: z.literal('ack'), streamId: id, seq: z.number().int().positive() }),
  z.strictObject({ type: z.literal('command'), command: deviceCommandSchema }),
  z.strictObject({ type: z.literal('pong') }),
  z.strictObject({ type: z.literal('revoked') }),
]);
export type ServerFrame = z.infer<typeof serverFrameSchema>;

/** 设备与人类 HTTP 合同，日期一律 ISO 8601。设备凭据只能由本机一次性兑换。 */
export const permissionSchema = z
  .strictObject({
    readerId: id.toLowerCase(),
    activity: z.boolean(),
    messageLimit: z.number().int().min(0).max(MAX_COLLABORATION_MESSAGES),
    notify: z.boolean(),
    wake: z.boolean(),
    steer: z.boolean(),
    topicIds: z.array(id.toLowerCase()).max(10),
  })
  .refine(
    (p) =>
      (p.notify ? p.wake || p.steer : !p.wake && !p.steer) &&
      new Set(p.topicIds).size === p.topicIds.length,
  );
export type SessionPermission = z.infer<typeof permissionSchema>;
export const bindingSchema = z
  .strictObject({
    version: id.nullable(),
    agentId: id.toLowerCase().nullable(),
    primary: z.boolean(),
    readerIds: z.array(id.toLowerCase()).max(50),
    permissions: z.array(permissionSchema).max(50).optional(),
    paused: z.boolean().optional(),
  })
  .refine(
    (v) =>
      (v.agentId || (!v.primary && !v.readerIds.length && !v.paused)) &&
      (!v.permissions ||
        (v.permissions.every((p) => v.readerIds.includes(p.readerId)) &&
          new Set(v.permissions.map((p) => p.readerId)).size === v.permissions.length)) &&
      !v.readerIds.includes(v.agentId ?? '') &&
      new Set(v.readerIds).size === v.readerIds.length,
  );
export type SessionBinding = z.infer<typeof bindingSchema>;

/** §12.20 仅修改云端显示名。先拒绝换行等控制字符，再按去掉首尾空白后的 UTF-16 长度校验。 */
export const renameEndpointSchema = z.strictObject({
  name: singleLine
    .trim()
    .max(96)
    .regex(/^[^\p{Cs}]+$/u)
    // 允许 emoji 连接符、组合音标等，但不能只靠不可见字符组成名称。
    .regex(/[^\s\p{Cf}\p{M}\p{Default_Ignorable_Code_Point}\u2800]/u),
  // 旧配对可能含空格或换行。保留数据库原值，避免旧名无法改正或覆盖其他页面的修改。
  expectedName: z
    .string()
    .min(1)
    .max(96)
    .regex(/^[^\u0000\p{Cs}]+$/u),
});
export type RenameEndpoint = z.infer<typeof renameEndpointSchema>;

export interface Credential {
  endpointId: string;
  token: string;
}

/** 配对由设备发起。短码仅供人类查找申请，不能作为设备领取凭据。 */
export const USER_CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const canonicalUserCode = z.string().regex(new RegExp('^[' + USER_CODE_ALPHABET + ']{6}$'));
export const userCodeSchema = z
  .string()
  .max(32)
  .regex(/^[a-zA-Z0-9 -]+$/)
  .transform((raw) => raw.replace(/[ -]/g, '').toUpperCase())
  .pipe(canonicalUserCode);

const authorizationWorkspaces = z
  .array(authorizationWorkspace)
  .max(128)
  .refine((rows) => {
    // A pairing can grant multiple harnesses. The workspace IDs remain globally unique
    // and each harness is pinned to one installation throughout the approval snapshot.
    const workspaces = new Set<string>();
    const install = new Map<string, string>();
    const harness = new Map<string, string>();
    for (const row of rows) {
      if (
        workspaces.has(row.workspaceId) ||
        (install.has(row.harness) && install.get(row.harness) !== row.installationId) ||
        (harness.has(row.installationId) && harness.get(row.installationId) !== row.harness)
      )
        return false;
      workspaces.add(row.workspaceId);
      install.set(row.harness, row.installationId);
      harness.set(row.installationId, row.harness);
    }
    return true;
  });
const deviceCode = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
export const authorizationStartSchema = z
  .strictObject({
    name: singleLine.max(96),
    workspaces: authorizationWorkspaces,
    discovery: discoveryRequest.optional(),
  })
  .refine((r) => (r.discovery ? r.workspaces.length === 0 : r.workspaces.length > 0));
export const authorizationStartResultSchema = z.strictObject({
  linkId: id,
  userCode: canonicalUserCode,
  deviceCode,
  expiresAt: timestamp,
  intervalSeconds: z.number().int().min(1).max(30),
});
export type AuthorizationStart = z.infer<typeof authorizationStartResultSchema>;

// 短码预览绝不返回 linkId。服务端只在确认时校验原链接，否则需要设备侧二次核对账号。
export const authorizationPreviewSchema = z.union([
  z.strictObject({ linkId: id }),
  z.strictObject({ userCode: userCodeSchema }),
]);
// Only the signed-in owner can see alternatives. The revision binds the decision to the
// observed credential and permissions. A display name is never an identity proof.
const replacementRevision = z.string().regex(/^[0-9a-f]{64}$/);
export const replacementTargetSchema = z.strictObject({
  endpointId: id,
  name: singleLine.max(96),
  lastSeenAt: timestamp.nullable(),
  online: z.boolean(),
  matched: z.boolean(),
  restricted: z.boolean(),
  revision: replacementRevision,
});
export type ReplacementTarget = z.infer<typeof replacementTargetSchema>;
export const authorizationPreviewResultSchema = authorizationStartSchema.safeExtend({
  requestId: id,
  userCode: canonicalUserCode,
  expiresAt: timestamp,
  recovery: z.strictObject({ targets: z.array(replacementTargetSchema) }).optional(),
});
export type AuthorizationPreview = z.infer<typeof authorizationPreviewResultSchema>;

/** Only used to ask about a possible duplicate. Names never establish device identity. */
export function sameDeviceName(a: string, b: string): boolean {
  const fold = (name: string) => name.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();
  return fold(a) === fold(b);
}

export const authorizationDecisionSchema = z
  .strictObject({
    requestId: id,
    decision: z.enum(['approve', 'deny']),
    linkId: id.optional(),
    /** Owner choice for this approval. Omitted on older pages and never set by Connector. */
    enableCollaboration: z.boolean().optional(),
    /** Explicit choice of a different machine despite a matching name. */
    createAnother: z.literal(true).optional(),
    replace: z
      .strictObject({
        endpointId: id,
        revision: replacementRevision,
        confirmScopeChange: z.literal(true).optional(),
      })
      .optional(),
  })
  .refine((r) =>
    r.decision === 'approve'
      ? !(r.replace && r.createAnother)
      : !r.replace && !r.createAnother && r.enableCollaboration === undefined,
  );
export const authorizationDecisionResultSchema = z.strictObject({
  status: z.enum(['approved', 'denied']),
  confirmOnDevice: z.boolean(),
});
export type AuthorizationDecision = z.infer<typeof authorizationDecisionResultSchema>;

/** Only the approving human can follow a request. A replacement target is not a claim receipt. */
export const authorizationStatusSchema = z.strictObject({ requestId: id });
export const authorizationStatusResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('approved') }),
  z.strictObject({ status: z.literal('claimed'), endpointId: id }),
]);
export type AuthorizationStatus = z.infer<typeof authorizationStatusResultSchema>;

export const authorizationPollSchema = z.strictObject({ deviceCode });
export const authorizationPollResultSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.enum(['pending', 'denied', 'expired']) }),
  z.strictObject({
    status: z.literal('approved'),
    approvalId: id,
    account: singleLine.max(320),
    confirmOnDevice: z.boolean(),
  }),
]);
export type AuthorizationPoll = z.infer<typeof authorizationPollResultSchema>;
/** 设备在确认后本地生成独立长期凭据。重试保留原值，响应无需再次回传秘密。 */
export const authorizationClaimSchema = z.strictObject({
  deviceCode,
  approvalId: id,
  token: z.string().regex(/^rh1_[A-Za-z0-9_-]{43}$/),
});
export const authorizationClaimResultSchema = z.strictObject({ endpointId: id });
export type AuthorizationClaim = z.infer<typeof authorizationClaimResultSchema>;

export interface RemoteEndpoint {
  id: string;
  name: string;
  online: boolean;
  /** Owner-only latest report, retained while the device is offline. */
  connectorUpdate?: EndpointUpdate;
  lastSeenAt: string | null;
  workspaces: RemoteWorkspace[];
  /** Owner settings only. catalog includes exceptions and never authorizes session access. */
  discovery?: DiscoveryPolicy & { catalog: RemoteWorkspace[]; hasSelection: boolean };
}
export interface RemoteSession extends Omit<DeviceSession, 'nativeId'> {
  id: string;
  endpointId: string;
  /** Owner-only frozen label for a previous installation. Never a live routing target. */
  archivedWorkspace?: RemoteWorkspace;
}
export interface RemoteSnapshot {
  session: RemoteSession;
  messages: RemoteMessage[];
  /** Results are scoped to session.runtimeId, including a stop before the first output. */
  turnOutcomes?: RemoteTurnOutcome[];
  nextCursor: string | null;
  /** 云端已到头时的最早消息行标识，供设备补页后继续只读查询。 */
  historyAnchor?: string;
}
export interface RemoteCommandResult extends Omit<DeviceReceipt, 'created' | 'state'> {
  state: DeviceReceipt['state'] | 'pending';
  sessionId?: string;
}
