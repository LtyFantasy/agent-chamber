/** Explicit reformation through the public controller, migrated owned PG and native loopback Hument HTTP.
 * Provider calls are impossible: this suite owns both HTTP endpoints and never reads production credentials.
 * PG absence fails rather than skipping. Authority: DocSpace API §19.12 / spec §3.2.32.
 */
import { createServer, type Server } from 'node:http';
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Test } from '@nestjs/testing';
import { ValidationPipe, type INestApplication } from '@nestjs/common';
import { getRepositoryToken } from '@nestjs/typeorm';
import {
  MEMORY_CONFIG,
  MEMORY_ENGINE_FALLBACK,
  type MemoryConfig,
} from '../src/config/memory.config';
import { MEMORY_ENGINE as ENGINE_TOKEN } from '../src/modules/memory/engines/memory-engine.interface';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';
import { DataSource, type DataSourceOptions } from 'typeorm';
import request from 'supertest';
import express from 'express';
import { ActorType } from '@agent-chamber/shared';
import { AppDataSource } from '../src/database/data-source';
import { MemoryProject } from '../src/database/entities/memory-project.entity';
import { MemoryNomination } from '../src/database/entities/memory-nomination.entity';
import { MemoryFormationEvent } from '../src/database/entities/memory-formation-event.entity';
import { MemoryRecallEvent } from '../src/database/entities/memory-recall-event.entity';
import { MemoryReformationExecution } from '../src/database/entities/memory-reformation-execution.entity';
import { Doc } from '../src/database/entities/doc.entity';
import { DocSpace } from '../src/database/entities/doc-space.entity';
import { DocSection } from '../src/database/entities/doc-section.entity';
import { Message } from '../src/database/entities/message.entity';
import { Task } from '../src/database/entities/task.entity';
import { TaskComment } from '../src/database/entities/task-comment.entity';
import { MemoryController } from '../src/modules/memory/memory.controller';
import { MemoryFormationService } from '../src/modules/memory/memory-formation.service';
import { MemoryReformationService } from '../src/modules/memory/memory-reformation.service';
import { MemoryProjectService } from '../src/modules/memory/memory-project.service';
import { MemoryProjectionCollector } from '../src/modules/memory/memory-projection-collector.service';
import { MEMORY_RECOVERY_SCAN_LIMIT } from '../src/modules/memory/memory.constants';
import { MemoryRecallService } from '../src/modules/memory/memory-recall.service';
import { MemoryCorrectionService } from '../src/modules/memory/memory-correction.service';
import { MemoryViewsService } from '../src/modules/memory/memory-views.service';
import { MemoryUsageService } from '../src/modules/memory/memory-usage.service';
import { MemoryLedgerRepository } from '../src/modules/memory/ledger.repository';
import { HumentEngine } from '../src/modules/memory/engines/hument.engine';
import { JwtOrApiKeyGuard } from '../src/common/guards/jwt-or-api-key.guard';
import { AddMemoryReformationExecutions1792700000000 } from '../src/database/migrations/1792700000000-AddMemoryReformationExecutions';
import { AddMemoryNominationIntent1794400000000 } from '../src/database/migrations/1794400000000-AddMemoryNominationIntent';
import { MemoryAccessService } from '../src/modules/memory/memory-access.service';
import { ActorProfileService } from '../src/common/services/actor-profile.service';
import { DB_CONFIG } from './db-config';

/**
 * automcp 从**源码**入口加载（`@agent-chamber/automcp` → `packages/automcp/src/index.ts`，
 * 由 `test/jest-e2e.json` 的 moduleNameMapper 转发），不再 require `packages/automcp/dist`。
 *
 * 为什么：dist 路径让**整个 suite 在收集期依赖构建顺序**——新 clone / worktree / CI 没先跑
 * `pnpm --filter @agent-chamber/automcp build` 时，Jest 报 `Cannot find module
 * '../../../packages/automcp/dist'`、`Tests: 0 total`，把"没构建"记成"suite 红"，业务对错
 * 与构建顺序混为一谈。映射到 src 后 dist 在不在都跑同一份实现（dist 只是 `main`/CLI 分发
 * 产物），本套件对构建顺序零依赖。
 *
 * 为什么不是"延迟 require + 可诊断报错"：那只改善报错文案，构建依赖与"整片不可用"照旧
 * 存在；而本 suite 的业务断言（automcp 发现 → tools/call → 真实 SDK 首准入）就是消费这
 * 四件真件，跳过即假绿。源码映射是唯一能让"无 dist"也给出真业务结论的选项。
 */
const AUTOMCP_SOURCE_ENTRY = join('packages', 'automcp', 'src', 'index.ts');
/**
 * 解析结果必须落在源码入口，否则当场抛可操作的错，而不是继续跑。两种失守方式都要在
 * 加载期暴露，不能变成一条静默的"绿"：
 * - 映射条目被删：`apps/backend` 不依赖 automcp，本套件从它的 node_modules 里解析不到
 *   该包（`require.resolve` 直接 MODULE_NOT_FOUND）——报错指向本行而非业务断言；
 * - 映射被改成 dist / backend 日后加了 workspace 依赖而回落到包 `main`：解析落到
 *   `packages/automcp/dist/index.js`，本套件就悄悄退回"依赖构建产物"，且 dist 过期也能通过。
 */
const automcpResolvedPath = require.resolve('@agent-chamber/automcp');
if (!automcpResolvedPath.endsWith(AUTOMCP_SOURCE_ENTRY)) {
  throw new Error(
    `[memory-reform e2e] @agent-chamber/automcp 解析到 "${automcpResolvedPath}"，` +
      `期望源码入口（以 "${AUTOMCP_SOURCE_ENTRY}" 结尾）。` +
      '修复：恢复 apps/backend/test/jest-e2e.json 的 "^@agent-chamber/automcp$" moduleNameMapper 条目；' +
      '缺少它时本套件会退回依赖 `pnpm --filter @agent-chamber/automcp build` 先跑完。',
  );
}
/** Real mapper/proxy/server consumed from automcp source; never a mirrored fake tool. */
const { OpenApiParser, ToolMapper, McpServer, HttpProxy } = require('@agent-chamber/automcp');
/** The suite creates/drops only this randomly named database. */
const DATABASE = `memory_reform_${process.pid}_${Date.now().toString(36)}`;
/** Synthetic actor exists only at the authentication boundary. */
const ACTOR = { id: '99999999-9999-4999-8999-999999999999', type: ActorType.AGENT };
/** Published Hument namespace pattern; never confused with configured engine name. */
const NAMESPACE = `ns-${'c'.repeat(64)}`;
/** Stable immutable source admission time across parent and its child. */
const SOURCE_TIME = '2026-11-08T00:00:00Z';
/** Complete body hash used only by the owned wire fixture, without copying opaque ID generation. */
function sha(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
/** Real migrations and an independent connection pool for multi-process races. */
function options(database: string): DataSourceOptions {
  return {
    ...AppDataSource.options,
    ...DB_CONFIG,
    database,
    synchronize: false,
    migrationsRun: false,
    logging: false,
    poolSize: 2,
    extra: { ...AppDataSource.options.extra, max: 2, connectionTimeoutMillis: 2000 },
  } as DataSourceOptions;
}
/** Deterministic interleaving; cleanup releases every outstanding HTTP wait. */
function gate() {
  let enter!: () => void;
  let release!: () => void;
  const entered = new Promise<void>((resolve) => {
    enter = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return {
    entered,
    release,
    pause: async () => {
      enter();
      await released;
    },
  };
}

describe('Explicit Memory reformation (public HTTP / migrated PG / native Hument wire)', () => {
  let admin: DataSource;
  let db: DataSource;
  let reader: DataSource;
  let app: INestApplication;
  let hub: Server;
  let created = false;
  let project: MemoryProject;
  let engine: HumentEngine;
  let formation: MemoryFormationService;
  let recall: MemoryRecallService;
  let readable = true;
  let writable = true;
  const denied = new Set<string>();
  const gates: ReturnType<typeof gate>[] = [];
  const pending: Promise<unknown>[] = [];
  const calls: Array<{
    path: string;
    body: Record<string, unknown>;
    headers: Record<string, unknown>;
  }> = [];
  let sourceLocators: Array<{ locator: string; state: string }> = [];
  let contentDigest = '';
  /** Original-key rows keep exact business payloads and original alias identity, independently of current projection. */
  const storedAdmissions = new Map<
    string,
    { payload: Record<string, unknown>; proof: Record<string, unknown> }
  >();
  let storedOverride: Record<string, unknown> = {};
  let storedMissing = false;
  let storedViewOverride: Record<string, unknown> = {};
  let lookupGate: ReturnType<typeof gate> | undefined;
  let parentKey = '';
  let childKey = '';
  let parentSubmits = 0;
  let parentState = 'provider_outcome_unknown';
  let childState = 'pending';
  let readMode = 'valid';
  let acknowledged = true;
  let missingDuplicate = false;
  let parentReceiptOmissions: string[] = [];
  let dropAdmission = false;
  let rejectProducer = false;
  let misdirectedProducer = false;
  let parentGate: ReturnType<typeof gate> | undefined;
  let parentInspectGate: ReturnType<typeof gate> | undefined;
  let parentProjection: Record<string, unknown> = {};
  let failureGate: ReturnType<typeof gate> | undefined;
  let admissionGate: ReturnType<typeof gate> | undefined;
  let nextFailure:
    | {
        path: string;
        status: number;
        code: string;
        cause?: string;
        nominationId?: string;
        retryable?: boolean;
      }
    | undefined;
  let inspectGate: ReturnType<typeof gate> | undefined;
  let formationGate: ReturnType<typeof gate> | undefined;
  let receiptOverride: Record<string, unknown> = {};
  /** Override only the owned formation inspection response to probe the actual public version boundary. */
  let formationInspectionOverride: Record<string, unknown> = {};
  jest.setTimeout(60_000);

  /** Complete published recovery receipt; producer and operational initiator are intentionally distinct. */
  function recoveryReceipt() {
    return {
      schema_version: 'hument-formation-recovery-v1',
      recovery_id: 'recovery-owned',
      job_id: 'job-parent',
      logical_call_id: 'logical-owned',
      stream_id: 'stream-owned',
      binding_id: 'owned-producer-binding',
      namespace_id: NAMESPACE,
      workspace_id: 'owned-workspace',
      actor_id: 'owned-actor',
      scope: 'actor_private',
      binary_version: 'owned-fixture',
      trigger: 'stop',
      action: 'acknowledge_unknown_and_skip',
      original_state: 'provider_outcome_unknown',
      membership_digest: 'b'.repeat(64),
      first_sequence: 1,
      last_sequence: 1,
      cursor_before: { stream_id: 'stream-owned', sequence: 0, event_id: '', turn_id: '' },
      cursor_after: {
        stream_id: 'stream-owned',
        sequence: 1,
        event_id: 'evt-parent',
        turn_id: '',
        terminal_job_id: 'job-parent',
      },
      initiator_kind: 'private_binding',
      initiator_binding_id: 'owned-ops-binding',
      created_at: '2026-11-08T00:00:01Z',
      reason: 'controlled operator acknowledgement',
    };
  }

  /** Optional private evidence output; normal CI neither needs an SDK installation nor writes outside the fixture. */
  function evidence(name: string, value: unknown) {
    const directory = process.env.MEMORY_REFORM_EVIDENCE_DIR;
    if (directory) writeFileSync(join(directory, name), JSON.stringify(value, null, 2) + '\n');
  }

  /** Only published native Handler fields; producer/binding identity is deliberately absent. */
  function receipt(child = false, duplicate = false): Record<string, unknown> {
    const state = child ? childState : parentState;
    const outcome =
      state === 'committed'
        ? 'memory_committed'
        : state === 'provider_outcome_unknown'
          ? 'unknown'
          : state === 'provider_rejected' || state === 'validation_rejected'
            ? 'rejected'
            : state === 'no_material'
              ? 'no_memory'
              : 'deferred';
    const result: Record<string, unknown> = {
      schema_version: 'hument-memory-nomination-response-v1',
      nomination_id: child ? 'nom-child' : 'nom-parent',
      event_id: child ? 'evt-child' : 'evt-parent',
      job_id: child ? 'job-child' : 'job-parent',
      boundary_id: 'boundary-owned',
      boundary_kind: 'explicit_flush',
      origin: 'agent_nomination',
      durable: true,
      accepted: true,
      replay: false,
      duplicate,
      deferred: outcome === 'deferred',
      source_locators: sourceLocators,
      source_state: 'unverified',
      content_digest: contentDigest,
      source_created_at: SOURCE_TIME,
      admitted_at: child ? '2026-11-08T00:00:01Z' : SOURCE_TIME,
      job_state: state,
      ...(child ? { retry_of_nomination_id: 'nom-parent' } : {}),
      ...(duplicate ? { canonical_nomination_id: 'nom-parent' } : {}),
      ...(state === 'committed' ? { memory_id: 'mem-child' } : {}),
      diagnostics: {
        outcome,
        reason_code: child
          ? 'child_diagnostic'
          : state === 'provider_rejected' || state === 'validation_rejected'
            ? state
            : 'provider_outcome_unknown',
        ...(outcome === 'unknown' || outcome === 'rejected'
          ? {
              failure: {
                error_detail: child
                  ? 'child_unknown'
                  : state === 'provider_rejected' || state === 'validation_rejected'
                    ? 'provider_response_choice_invalid'
                    : 'parent_unknown',
                failure_class: ['provider_rejected', 'validation_rejected'].includes(state)
                  ? 'terminal_rejection'
                  : 'transient',
              },
            }
          : {}),
        ...(state === 'committed' ? { mutation: { memory_ids: ['mem-child'] } } : {}),
      },
    };
    if (missingDuplicate && !child) delete result.duplicate;
    if (!child) for (const field of parentReceiptOmissions) delete result[field];
    return child ? { ...result, ...receiptOverride } : result;
  }

  /** The fixture gates only external ACL decisions; all frozen Source rows, ledger SQL and engine traffic are real. */
  const access = {
    assertProjectWrite: async () => {
      if (!writable) throw new Error('owned permission revoked');
    },
    assertProjectRead: async () => ({ readable }),
    assertProjectContentRead: async () => undefined,
    loadMemoryIdMapping: (projectId: string) =>
      MemoryAccessService.prototype.loadMemoryIdMapping.call(
        { nominations: db.getRepository(MemoryNomination) } as never,
        projectId,
      ),
    evaluateSourceRefs: async (_actor: unknown, refs: Array<{ id: string }>) =>
      refs.map((ref) => ({ visible: !denied.has(ref.id), currentVersionHash: sha(ref.id) })),
  };
  /** Rebuild services against another DataSource to exercise restart and independent-process semantics. */
  function harness(connection = db) {
    const projects = new MemoryProjectService(
      connection.getRepository(MemoryProject),
      connection.getRepository(MemoryNomination),
      access as unknown as MemoryAccessService,
      engine,
      null,
    );
    const reformation = new MemoryReformationService(
      connection.getRepository(MemoryNomination),
      access as unknown as MemoryAccessService,
      projects,
      engine,
    );
    const service = new MemoryFormationService(
      connection.getRepository(MemoryProject),
      connection.getRepository(MemoryNomination),
      connection.getRepository(MemoryFormationEvent),
      connection.getRepository(Doc),
      connection.getRepository(DocSection),
      connection.getRepository(Message),
      connection.getRepository(Task),
      connection.getRepository(TaskComment),
      access as unknown as MemoryAccessService,
      projects,
      new MemoryLedgerRepository(connection.getRepository(MemoryNomination)),
      { resolveProfiles: async () => new Map() } as unknown as ActorProfileService,
      engine,
      reformation,
    );
    const recalls = new MemoryRecallService(
      connection.getRepository(MemoryNomination),
      connection.getRepository(MemoryRecallEvent),
      access as unknown as MemoryAccessService,
      projects,
      service,
      engine,
    );
    const collector = new MemoryProjectionCollector(
      connection.getRepository(MemoryNomination),
      projects,
      reformation,
      engine,
    );
    return { service, projects, reformation, recalls, collector };
  }
  /** Start a real public HTTP controller, preserving its DTO, dynamic status and Swagger metadata. */
  async function application(
    configuration: MemoryConfig = MEMORY_ENGINE_FALLBACK,
    observeBootstrap?: (service: MemoryFormationService) => void,
  ) {
    const services = harness();
    formation = services.service;
    recall = services.recalls;
    const fixture = await Test.createTestingModule({
      controllers: [MemoryController],
      providers: [
        { provide: MemoryProjectService, useValue: services.projects },
        // Construct the actual service through Nest DI, including configuration, before lifecycle hooks fire.
        MemoryFormationService,
        ...[
          MemoryProject,
          MemoryNomination,
          MemoryFormationEvent,
          Doc,
          DocSection,
          Message,
          Task,
          TaskComment,
        ].map((entity) => ({
          provide: getRepositoryToken(entity),
          useValue: db.getRepository(entity),
        })),
        { provide: MemoryAccessService, useValue: access },
        {
          provide: MemoryLedgerRepository,
          useValue: new MemoryLedgerRepository(db.getRepository(MemoryNomination)),
        },
        { provide: ActorProfileService, useValue: { resolveProfiles: async () => new Map() } },
        { provide: MemoryReformationService, useValue: services.reformation },
        { provide: ENGINE_TOKEN, useValue: engine },
        { provide: MEMORY_CONFIG, useValue: configuration },
        { provide: MemoryRecallService, useValue: recall },
        {
          provide: MemoryCorrectionService,
          useValue: new MemoryCorrectionService(
            db.getRepository(MemoryNomination),
            services.projects,
            access as unknown as MemoryAccessService,
            formation,
            engine,
          ),
        },
        {
          provide: MemoryViewsService,
          useValue: {
            getGroupDirectory: async (_actor: unknown, id: string) => {
              expect(id).toBe(project.id);
              return { groupIds: ['test-group'] };
            },
            getGroupView: async (_actor: unknown, id: string, groupId: string) => {
              expect(id).toBe(project.id);
              return { groupId, members: [{ memoryId: 'test-member' }], visibleMemberCount: 1 };
            },
          },
        },
        { provide: MemoryUsageService, useValue: {} },
      ],
    })
      .overrideGuard(JwtOrApiKeyGuard)
      .useValue({
        canActivate: (context: {
          switchToHttp: () => { getRequest: () => { agent: unknown } };
        }) => {
          context.switchToHttp().getRequest().agent = {
            ...ACTOR,
            permissions: { scopes: ['read', 'write'] },
          };
          return true;
        },
      })
      .compile();
    formation = fixture.get(MemoryFormationService);
    observeBootstrap?.(formation);
    const result = fixture.createNestApplication();
    result.useGlobalPipes(
      new ValidationPipe({ transform: true, whitelist: true, forbidNonWhitelisted: true }),
    );
    const swagger = SwaggerModule.createDocument(
      result,
      new DocumentBuilder().setTitle('owned').setVersion('1').build(),
    );
    result
      .getHttpAdapter()
      .get('/openapi.json', (_req: unknown, res: { json: (value: unknown) => void }) =>
        res.json(swagger),
      );
    await result.listen(0, '127.0.0.1');
    return result;
  }

  beforeAll(async () => {
    admin = new DataSource({ ...options('postgres'), entities: [], migrations: [] });
    await admin.initialize();
    await admin.query(`CREATE DATABASE "${DATABASE}"`);
    created = true;
    db = new DataSource(options(DATABASE));
    await db.initialize();
    await db.runMigrations();
    reader = new DataSource({ ...options(DATABASE), migrations: [] });
    await reader.initialize();
    hub = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString() || '{}') as Record<string, unknown>;
      calls.push({ path: req.url!, body, headers: req.headers });
      res.setHeader('Content-Type', 'application/json');
      res.setHeader(
        'X-Request-ID',
        req.url?.includes('retry') || body.nomination_id === 'nom-child'
          ? 'child-request'
          : 'parent-request',
      );
      if (rejectProducer && req.headers['x-hument-credential-ref'] !== 'owned-producer') {
        res.statusCode = 403;
        res.end(JSON.stringify({ error: { code: 'scope_denied', retryable: false } }));
        return;
      }
      if (
        nextFailure &&
        req.url === nextFailure.path &&
        (!nextFailure.nominationId || nextFailure.nominationId === body.nomination_id)
      ) {
        const failure = nextFailure;
        nextFailure = undefined;
        if (failureGate) await failureGate.pause();
        if (failure.status === 0) {
          res.destroy();
          return;
        }
        res.statusCode = failure.status;
        res.setHeader('X-Request-ID', 'failure-request');
        res.end(
          JSON.stringify({
            error: {
              code: failure.code,
              ...(failure.retryable !== undefined ? { retryable: failure.retryable } : {}),
              request_id: 'failure-request',
              ...(failure.cause ? { details: { admission_cause: failure.cause } } : {}),
            },
          }),
        );
        return;
      }
      if (req.url === '/v1/memory/formation/recover') {
        if (req.headers['x-hument-credential-ref'] !== 'owned-ops') {
          res.statusCode = 403;
          res.end(JSON.stringify({ error: { code: 'scope_denied', retryable: false } }));
          return;
        }
        if (
          req.headers['idempotency-key'] ||
          Object.keys(body).some(
            (key) =>
              ![
                'job_id',
                'expected_state',
                'expected_membership_digest',
                'confirm_action',
                'reason',
              ].includes(key),
          ) ||
          body.job_id !== 'job-parent' ||
          body.expected_state !== 'provider_outcome_unknown' ||
          body.expected_membership_digest !== 'b'.repeat(64) ||
          body.confirm_action !== 'acknowledge_unknown_and_skip'
        ) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { code: 'invalid_argument', retryable: false } }));
          return;
        }
        acknowledged = true;
        res.end(JSON.stringify(recoveryReceipt()));
        return;
      }
      if (req.url === '/v1/memory/formation/inspect') {
        if (formationGate) await formationGate.pause();
        res.end(
          JSON.stringify({
            schema_version: 'hument-memory-formation-inspection-v1',
            job_id: 'job-parent',
            namespace_id: NAMESPACE,
            binding_id: 'owned-producer-binding',
            state: parentState,
            membership_digest: 'b'.repeat(64),
            recovery_eligible: parentState === 'provider_outcome_unknown' && !acknowledged,
            eligibility_reason:
              parentState !== 'provider_outcome_unknown'
                ? 'state_not_recoverable'
                : acknowledged
                  ? 'already_recovered'
                  : 'eligible',
            local_commit_state:
              parentState === 'provider_outcome_unknown' ? 'not_started' : 'unavailable',
            provider_outcome:
              parentState === 'provider_outcome_unknown' ? 'unknown' : 'unavailable',
            usage_status: parentState === 'provider_rejected' ? 'reported' : 'unknown',
            cost_status: 'unknown',
            attempt_count: 1,
            attempts: [],
            failure_log: [],
            ...(parentState === 'provider_outcome_unknown' && acknowledged
              ? {
                  recovery_receipt: recoveryReceipt(),
                }
              : {}),
            ...formationInspectionOverride,
          }),
        );
        return;
      }
      if (req.url === '/v1/memory/nominations') {
        parentSubmits += 1;
        if (body.content === 'old committed claim') {
          res.end(
            JSON.stringify({
              ...receipt(false),
              nomination_id: 'nom-old-target',
              job_id: 'job-old-target',
              event_id: 'evt-old-target',
              content_digest: sha(String(body.content)),
              source_locators: [],
              duplicate: false,
              deferred: false,
              job_state: 'committed',
              memory_id: 'mem-old-target',
              diagnostics: {
                outcome: 'memory_committed',
                mutation: { memory_ids: ['mem-old-target'] },
              },
            }),
          );
          return;
        }
        const duplicate = !!parentKey && req.headers['idempotency-key'] !== parentKey;
        if (!parentKey) {
          parentKey = String(req.headers['idempotency-key']);
          contentDigest = sha(String(body.content));
          sourceLocators = ((body.source_locators as string[]) ?? []).map((locator) => ({
            locator,
            state: 'unverified',
          }));
        }
        const key = String(req.headers['idempotency-key']);
        if (!storedAdmissions.has(key)) {
          const payload = Object.fromEntries(
            [
              'intent',
              'category',
              'content',
              'rationale',
              'source_locators',
              'temporal_context',
              'privacy',
            ]
              .filter((field) => field in body)
              .map((field) => [field, body[field]]),
          );
          storedAdmissions.set(key, {
            payload,
            proof: {
              schema_version: 'hument-memory-nomination-stored-admission-v1',
              nomination_id: duplicate ? `nom-alias-${storedAdmissions.size}` : 'nom-parent',
              canonical_nomination_id: 'nom-parent',
              admission_kind: duplicate ? 'alias' : 'canonical',
              // Synthetic opaque digests: equality tests compare saved payload, never reproduce Hub's algorithm.
              payload_digest: sha(JSON.stringify(payload)),
              content_digest: contentDigest,
              created_at: duplicate ? '2026-11-08T00:00:02Z' : SOURCE_TIME,
              payload_matches: true,
              producer: {
                binding_id: 'owned-producer-binding',
                namespace_id: NAMESPACE,
                workspace_id: 'owned-workspace',
                actor_id: 'owned-actor',
                scope: 'actor_private',
                adapter: 'owned-fixture',
                adapter_version: 'nomination-v1',
              },
            },
          });
        }
        const value = receipt(false, duplicate);
        if (parentGate) await parentGate.pause();
        res.end(JSON.stringify(value));
        return;
      }
      if (req.url === '/v1/memory/nominations/retry') {
        if (childKey && childKey !== req.headers['idempotency-key']) {
          res.statusCode = 409;
          res.end(JSON.stringify({ error: { code: 'conflict' } }));
          return;
        }
        childKey = String(req.headers['idempotency-key']);
        if (dropAdmission) {
          dropAdmission = false;
          res.destroy();
          return;
        }
        if (admissionGate) await admissionGate.pause();
        res.end(JSON.stringify(receipt(true)));
        return;
      }
      if (req.url === '/v1/memory/nominations/inspect') {
        if (
          body.schema_version !== 'hument-memory-nomination-inspect-v2' ||
          req.headers['idempotency-key']
        ) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { code: 'invalid_argument', retryable: false } }));
          return;
        }
        if (body.idempotency_key) {
          if (
            misdirectedProducer &&
            req.headers['x-hument-credential-ref'] === 'owned-wrong-binding'
          ) {
            // Fixed Runtime target constraints distinguish a wrong single binding from an authorized missing key.
            const constrained =
              body.workspace_id === 'owned-workspace' && body.actor_id === 'owned-actor';
            res.statusCode = constrained ? 403 : 404;
            res.end(
              JSON.stringify({
                error: {
                  code: constrained ? 'scope_denied' : 'resource_not_found',
                  retryable: false,
                },
              }),
            );
            return;
          }
          if (lookupGate) await lookupGate.pause();
          const stored = storedAdmissions.get(String(body.idempotency_key));
          if (!stored || storedMissing) {
            res.statusCode = 404;
            res.end(JSON.stringify({ error: { code: 'resource_not_found', retryable: false } }));
            return;
          }
          res.end(
            JSON.stringify({
              schema_version: 'hument-memory-nomination-inspect-response-v2',
              view: 'stored_admission',
              stored_admission: {
                ...stored.proof,
                payload_matches:
                  JSON.stringify(stored.payload) === JSON.stringify(body.expected_payload),
                ...storedOverride,
              },
              ...storedViewOverride,
            }),
          );
          return;
        }
        if (inspectGate && body.nomination_id === 'nom-child') await inspectGate.pause();
        if (parentInspectGate && body.nomination_id === 'nom-parent')
          await parentInspectGate.pause();
        res.end(
          JSON.stringify({
            ...receipt(body.nomination_id === 'nom-child'),
            ...(body.nomination_id === 'external-canonical'
              ? { nomination_id: 'external-canonical' }
              : {}),
            schema_version: 'hument-memory-nomination-inspect-response-v2',
            view: 'current_projection',
            redaction: 'nomination-inspect-v1',
            ...(body.nomination_id === 'nom-parent' ? parentProjection : {}),
          }),
        );
        return;
      }
      if (req.url === '/v1/memory/inspect') {
        if (
          readMode === 'unavailable' ||
          !['mem-child', 'mem-old-target'].includes(String(body.memory_id))
        ) {
          res.statusCode = 404;
          res.end(JSON.stringify({ error: { code: 'not_found' } }));
          return;
        }
        const memory: Record<string, unknown> = {
          memory_id:
            readMode === 'wrong_memory' ? 'mem-foreign' : String(body.memory_id ?? 'mem-child'),
          namespace_id: NAMESPACE,
          workspace_id: readMode === 'wrong_workspace' ? 'foreign-workspace' : 'owned-workspace',
          actor_id: 'owned-actor',
          scope: 'actor_private',
          kind: 'belief',
          status: 'active',
          available_resolution: 'R0',
          active_resolution: 'R0',
          provenance: {},
          evidence: [],
          contradiction: [],
          supersession: [],
          created_at: SOURCE_TIME,
        };
        if (readMode === 'missing_identity') delete memory.actor_id;
        const value: Record<string, unknown> = {
          memory,
          representations: [
            {
              representation_id: 'rep-owned',
              namespace_id: NAMESPACE,
              memory_id:
                readMode === 'cross_representation'
                  ? 'mem-foreign'
                  : String(body.memory_id ?? 'mem-child'),
              current: true,
              body: readMode === 'empty' ? '' : 'actual child representation',
              revision_id: 'rev-owned',
              mutation_id: 'mutation-owned',
              source_ref: 'owned',
              resolution: 'R0',
              digest: sha('actual child representation'),
              created_at: SOURCE_TIME,
            },
          ],
          anchors: [],
          partial: readMode === 'partial',
        };
        if (readMode === 'missing_partial') delete value.partial;
        if (readMode === 'malformed_representation' || readMode === 'mixed_invalid')
          value.representations = [null];
        if (readMode === 'mixed_invalid') memory.workspace_id = 'foreign-workspace';
        res.end(JSON.stringify(value));
        return;
      }
      if (req.url === '/v1/recalls') {
        res.end(
          JSON.stringify({
            recall_id: 'recall-owned',
            items: [
              {
                memory_id: 'mem-child',
                namespace_id: NAMESPACE,
                representation_id: 'rep-owned',
                kind: 'belief',
                scope: 'actor_private',
                resolution: 'R0',
                available_resolution: 'R0',
                active_resolution: 'R0',
                body: 'child',
                digest: sha('child'),
                score: 0,
                byte_estimate: 5,
                token_estimate: 2,
                anchor_state: 'none',
                current: true,
                memory_status: 'active',
                currentness_digest: sha('current'),
                anchor_projection_digest: sha('anchors'),
                memory_created_at: SOURCE_TIME,
              },
            ],
            trace: {
              policy_version: 'owned',
              query_digest: sha('query'),
              binding_id: 'owned',
              presentation_event_id: 'presentation-owned',
              source_scopes: [],
              home_cell_id: 'owned',
              coordinator_scope: 'owned',
              watermarks: [],
              candidates: [],
              suppressed_item_ids: [],
              selected_item_ids: ['mem-child'],
              budget: {},
              provider_calls: 0,
              presentation_pending: false,
            },
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((resolve) => hub.listen(0, '127.0.0.1', resolve));
    engine = new HumentEngine({
      baseUrl: `http://127.0.0.1:${(hub.address() as AddressInfo).port}`,
      timeoutMs: 2000,
    });
    app = await application();
  });
  beforeEach(async () => {
    await db.query(
      `TRUNCATE memory_reformation_executions, memory_formation_events, memory_recall_events, memory_engine_binding_claims, memory_nominations, memory_projects`,
    );
    calls.length = 0;
    storedAdmissions.clear();
    storedOverride = {};
    storedMissing = false;
    storedViewOverride = {};
    lookupGate = undefined;
    parentKey = '';
    childKey = '';
    parentSubmits = 0;
    contentDigest = '';
    sourceLocators = [];
    parentState = 'provider_outcome_unknown';
    childState = 'pending';
    readMode = 'valid';
    acknowledged = true;
    missingDuplicate = false;
    parentReceiptOmissions = [];
    dropAdmission = false;
    rejectProducer = false;
    misdirectedProducer = false;
    parentGate = undefined;
    parentInspectGate = undefined;
    parentProjection = {};
    inspectGate = undefined;
    formationGate = undefined;
    receiptOverride = {};
    formationInspectionOverride = {};
    failureGate = undefined;
    admissionGate = undefined;
    nextFailure = undefined;
    readable = true;
    writable = true;
    denied.clear();
    project = await db.getRepository(MemoryProject).save({
      slug: 'owned-reform',
      name: 'owned reformation',
      bindings: [],
      engine: 'hument',
      engineWorkspaceId: 'owned-workspace',
      engineActorId: 'owned-actor',
      engineCredentialRef: 'owned-producer',
      createdBy: ACTOR.id,
    });
  });
  afterEach(async () => {
    for (const latch of gates.splice(0)) latch.release();
    await Promise.allSettled(pending.splice(0));
    await db.query(`DROP TRIGGER IF EXISTS fail_owned_event ON memory_formation_events`);
    await db.query(`DROP TRIGGER IF EXISTS fail_owned_ledger ON memory_nominations`);
    await db.query(`DROP FUNCTION IF EXISTS fail_owned_write()`);
    jest.restoreAllMocks();
  });
  afterAll(async () => {
    if (app) await app.close();
    if (hub) await new Promise<void>((resolve) => hub.close(() => resolve()));
    if (reader?.isInitialized) await reader.destroy();
    if (db?.isInitialized) await db.destroy();
    if (created) await admin.query(`DROP DATABASE "${DATABASE}" WITH (FORCE)`);
    if (admin?.isInitialized) await admin.destroy();
  });
  /** First admission must come through the public input/freezing path, never through a fabricated proof row. */
  async function nominate(extra = {}) {
    const result = await request(app.getHttpServer())
      .post(`/memory/projects/${project.id}/nominations`)
      .send({
        category: 'ruling',
        subject: 'owned',
        scope: 'test',
        rationale: 'contract fixture',
        ...extra,
      })
      .expect(['provider_rejected', 'validation_rejected'].includes(parentState) ? 409 : 202);
    return (result.body.ledgerId ?? result.body.data?.ledgerId) as string;
  }
  /** All public explicit requests use the exact documented body. */
  function reform(id: string) {
    return request(app.getHttpServer())
      .post(`/memory/nominations/${id}/retry`)
      .send({ mode: 'reform', confirmPotentialProviderCost: true });
  }
  /** A rejected parent has a separate explicit cost-authorized action, never an unknown acknowledgement. */
  function retryRejected(id: string) {
    return request(app.getHttpServer())
      .post(`/memory/nominations/${id}/retry`)
      .send({ mode: 'retry_rejected', confirmPotentialProviderCost: true });
  }
  /** No-body must collect existing work rather than admitting new work. */
  function collect(id: string) {
    return request(app.getHttpServer()).post(`/memory/nominations/${id}/retry`).send({});
  }
  /** Inspection endpoints are reads despite HTTP POST; every other Hub endpoint is a mutation. */
  function hubWrites() {
    return calls.filter(
      (call) => !call.path.endsWith('/inspect') && !call.path.startsWith('/v1/memory/views/'),
    );
  }
  /** All public full projections must agree while remaining entirely local database reads. */
  async function expectReadHint(id: string, hintCode: string) {
    calls.length = 0;
    const detail = await request(app.getHttpServer()).get(`/memory/nominations/${id}`).expect(200);
    const list = await request(app.getHttpServer())
      .get(`/memory/projects/${project.id}/nominations`)
      .expect(200);
    expect(detail.body.hintCode).toBe(hintCode);
    expect(list.body.items.find((item: { id: string }) => item.id === id).hintCode).toBe(hintCode);
    expect(calls).toEqual([]);
    return detail.body;
  }
  /** Save a genuine Source row and section; permission revocation remains an independently controllable boundary. */
  async function source() {
    const suffix = `${Date.now()}-${Math.random()}`;
    const space = await db
      .getRepository(DocSpace)
      .save({ name: suffix, slug: suffix, creatorId: ACTOR.id });
    const doc = await db.getRepository(Doc).save({
      spaceId: space.id,
      path: 'owned.md',
      title: 'owned',
      createdBy: ACTOR.id,
      contentHash: sha(suffix),
    });
    await db
      .getRepository(DocSection)
      .save({ docId: doc.id, position: 0, content: 'frozen original source' });
    return { type: 'doc', id: doc.id };
  }
  /** Every raced promise has an immediate rejection handler and cleanup registration. */
  function capture<T>(value: Promise<T>) {
    const result = value.then(
      (result) => ({ result, error: undefined }),
      (error: unknown) => ({ result: undefined, error }),
    );
    pending.push(result);
    return result;
  }

  describe('author-preserving nominations', () => {
    const claim = {
      category: 'ruling',
      subject: 'owned',
      scope: 'test',
      rationale: 'contract fixture',
    };
    const contentOverride = '[ruling] 不是模板\r\n范围: 原文\n理由: e\u0301\t🧭';
    const preserve = { intent: 'preserve', contentOverride, clientRequestId: 'author-key' };
    const post = (fields: object) =>
      request(app.getHttpServer())
        .post(`/memory/projects/${project.id}/nominations`)
        .send({ ...claim, ...fields });

    it('freezes intent, original bytes and sources through resend and a single-ID deferred inspect', async () => {
      parentState = 'pending';
      const ref = await source();
      const body = { ...preserve, sourceRefs: [ref] };
      const id = await nominate(body);
      const first = calls[0];
      expect(first.body).toMatchObject({
        intent: 'preserve',
        content: contentOverride,
        source_locators: [expect.stringContaining(ref.id)],
      });
      expect((await post(body).expect(202)).body.replay).toBe(true);
      await post({ ...body, contentOverride: 'changed' }).expect(409);
      await post({ ...body, intent: 'remember' }).expect(409);
      await post({ ...body, intent: undefined }).expect(409);
      expect(calls).toHaveLength(1);
      await collect(id).expect(202);
      expect(calls[1].headers['idempotency-key']).toBe(first.headers['idempotency-key']);
      expect(calls[1].body).toEqual(first.body);
      parentState = 'committed';
      parentProjection = {
        diagnostics: {
          outcome: 'memory_committed',
          reason_code: 'memory_materialized',
          mutation: { memory_id: 'mem-child' },
        },
      };
      await harness(reader).collector.tick();
      expect(calls.map(({ path }) => path)).toEqual([
        '/v1/memory/nominations',
        '/v1/memory/nominations',
        '/v1/memory/nominations/inspect',
      ]);
      const read = () => request(app.getHttpServer()).get(`/memory/nominations/${id}`).expect(200);
      expect((await read()).body).toMatchObject({
        intent: 'preserve',
        content: contentOverride,
        contentExcerpt: contentOverride,
        contentTruncated: false,
        formationState: 'committed',
        engineMemoryIds: ['mem-child'],
        sourceRefs: [expect.objectContaining({ id: ref.id })],
      });
      const list = await request(app.getHttpServer())
        .get(`/memory/projects/${project.id}/nominations`)
        .expect(200);
      expect(list.body.items[0]).toMatchObject({
        intent: 'preserve',
        contentExcerpt: contentOverride,
      });
      expect(list.body.items[0]).not.toHaveProperty('content');
      denied.add(ref.id);
      const metadata = (await read()).body;
      expect(metadata.projection).toBe('metadata');
      for (const field of ['intent', 'content', 'contentExcerpt'])
        expect(metadata).not.toHaveProperty(field);
      expect(calls).toHaveLength(3);
    });

    it('checks the exact original preserve payload during stored admission lookup, without falling back', async () => {
      const id = await nominate(preserve);
      await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
      storedMissing = true;
      calls.length = 0;
      await reform(id).expect(409);
      expect(
        calls.find(({ body }) => body.idempotency_key === `chamber-${id}`)?.body.expected_payload,
      ).toEqual({
        intent: 'preserve',
        category: claim.category,
        content: contentOverride,
        rationale: claim.rationale,
      });
      expect(hubWrites()).toHaveLength(0);
    });

    it('keeps the previous remember digest through migration and refuses to drop a preserve history', async () => {
      const legacy = { clientRequestId: 'legacy', contentOverride };
      const id = await nominate(legacy);
      const migration = new AddMemoryNominationIntent1794400000000();
      await db.transaction(async (manager) => {
        await migration.down(manager.queryRunner!);
        await migration.up(manager.queryRunner!);
      });
      const [row] = await db.query(
        `SELECT intent, admission_proof #>> '{wireObserved,payloadDigest}' AS digest
           FROM memory_nominations WHERE id=$1`,
        [id],
      );
      expect(row).toEqual({
        intent: 'remember',
        digest: sha(
          JSON.stringify([
            'owned-workspace',
            'owned-actor',
            claim.category,
            contentOverride,
            claim.rationale,
            [],
          ]),
        ),
      });
      expect((await post({ ...legacy, intent: 'remember' }).expect(202)).body.replay).toBe(true);
      await post({ ...legacy, intent: 'preserve' }).expect(409);
      expect(calls).toHaveLength(1);
      parentKey = '';
      const preservedId = await nominate(preserve);
      // 新约束须在真实数据库拒绝损坏原文的写入，包括绕过 DTO 的历史写入端。
      for (const patch of [{ contentTruncated: true }, { correctionOf: id }]) {
        await expect(
          db.getRepository(MemoryNomination).update(preservedId, patch),
        ).rejects.toMatchObject({ code: '23514', constraint: 'chk_memory_nominations_intent' });
      }
      await expect(
        db.transaction((manager) => migration.down(manager.queryRunner!)),
      ).rejects.toThrow('refusing destructive down');
      expect(await db.getRepository(MemoryNomination).countBy({ intent: 'preserve' })).toBe(1);
    });

    it('rejects malformed input, inaccessible sources and intent injection before ledger or wire activity', async () => {
      for (const intent of [null, 'preserve_items', 'unknown'])
        await post({ ...preserve, intent }).expect(400);
      for (const text of [
        undefined,
        null,
        '',
        ' 甲',
        '甲\n',
        '甲\0乙',
        '甲\ud800',
        '界'.repeat(2731),
      ])
        await post({ ...preserve, contentOverride: text }).expect(400);
      const ref = await source();
      denied.add(ref.id);
      await post({ ...preserve, sourceRefs: [ref] }).expect(403);
      await request(app.getHttpServer())
        .post(`/memory/projects/${project.id}/corrections`)
        .send({ ...claim, ...preserve, correctionOf: randomUUID() })
        .expect(400);
      await request(app.getHttpServer())
        .post(`/memory/nominations/${randomUUID()}/retry`)
        .send({ intent: 'preserve' })
        .expect(400);
      expect(await db.getRepository(MemoryNomination).count()).toBe(0);
      expect(calls).toHaveLength(0);
    });

    it('still accepts an ordinary correction with its frozen default intent', async () => {
      const original = await post({ contentOverride: 'old committed claim' }).expect(201);
      parentState = 'pending';
      const corrected = await request(app.getHttpServer())
        .post(`/memory/projects/${project.id}/corrections`)
        .send({ ...claim, correctionOf: original.body.ledgerId, contentOverride })
        .expect(202);
      const replacement = await db
        .getRepository(MemoryNomination)
        .findOneByOrFail({ id: corrected.body.ledgerId });
      expect(replacement).toMatchObject({
        correctionOf: original.body.ledgerId,
        intent: 'remember',
      });
      expect(calls.at(-1)?.body).toMatchObject({ intent: 'remember', content: contentOverride });
    });

    it('exposes preserve only on nominate in Swagger-derived MCP and sends the exact 8192-byte author text', async () => {
      parentState = 'pending';
      const baseUrl = await app.getUrl();
      const mappings = new ToolMapper().mapAll(
        await new OpenApiParser(`${baseUrl}/openapi.json`).parse(),
      );
      const tool = (name: string) =>
        mappings.find(
          ({ tool }: { tool: { name: string } }) => tool.name === 'memory_controller_' + name,
        ).tool;
      expect(tool('nominate').inputSchema.properties.intent.enum).toEqual(['remember', 'preserve']);
      expect(tool('nominate').description).toContain('may be rewritten or split');
      expect(tool('nominate').description).toContain('without resubmitting');
      expect(tool('retry_nomination').description).toContain('Check the ledger first');
      expect(tool('correct').inputSchema.properties).not.toHaveProperty('intent');
      expect(tool('correct').inputSchema.properties).toHaveProperty('contentOverride');
      expect(tool('retry_nomination').inputSchema.properties).not.toHaveProperty('intent');
      const mcp = new McpServer(express().use(express.json()), 0, new HttpProxy(baseUrl));
      mcp.registerTools(mappings);
      const url = await mcp.start();
      try {
        const text = '🧭'.repeat(2048);
        const result = await request(url)
          .post('/mcp')
          .set('Mcp-Content-Format', 'structured')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: 'memory_controller_nominate',
              arguments: { id: project.id, ...claim, ...preserve, contentOverride: text },
            },
          })
          .expect(200);
        expect(result.body.result.isError).not.toBe(true);
        expect(calls).toHaveLength(1);
        expect(calls[0].body).toMatchObject({ intent: 'preserve', content: text });
      } finally {
        await mcp.stop();
      }
    });
  });

  describe('ordinary parent projection collector', () => {
    /** Real v2 current_projection omits canonical_nomination_id for the primary. */
    function completed(ids = ['mem-child', 'mem-second']) {
      parentState = 'committed';
      parentProjection = {
        memory_ids: ids,
        diagnostics: {
          outcome: 'memory_committed',
          reason_code: 'memory_materialized',
          mutation: { memory_ids: ids },
        },
      };
    }

    it('collects all IDs once, mirrors without IDs, preserves proof/GET/Source and spends no quota', async () => {
      parentState = 'pending';
      const ref = await source();
      const owner = await nominate({ sourceRefs: [ref] });
      const alias = await nominate({ sourceRefs: [await source()] });
      const evidence = () =>
        db.query(
          `SELECT id, admission_proof, source_refs, updated_at::text, engine_job_id,
            engine_nomination_id, engine_canonical_nomination_id FROM memory_nominations ORDER BY id`,
        );
      const before = await evidence();
      calls.length = 0;
      const { collector } = harness();
      completed();
      // Collection is an internal projection, not an impersonated actor or permission grant.
      writable = false;
      denied.add(ref.id);
      await collector.tick();
      await collector.tick(); // alias may precede owner in UUID order
      await collector.tick();
      expect(await evidence()).toEqual(before);
      expect(calls).toHaveLength(1);
      expect(calls[0].path).toBe('/v1/memory/nominations/inspect');
      expect(calls[0].body).toEqual({
        schema_version: 'hument-memory-nomination-inspect-v2',
        workspace_id: 'owned-workspace',
        actor_id: 'owned-actor',
        nomination_id: 'nom-parent',
      });
      expect(calls[0].headers['idempotency-key']).toBeUndefined();
      expect(calls[0].headers['x-hument-credential-ref']).toBe('owned-producer');
      expect(hubWrites()).toHaveLength(0);
      const events = await db.getRepository(MemoryFormationEvent).find();
      expect(events).toHaveLength(4);
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            ledgerId: owner,
            actionKind: 'parent_inspect',
            quotaConsumed: false,
            inputTokens: null,
            outputTokens: null,
          }),
          expect.objectContaining({
            ledgerId: alias,
            actionKind: 'parent_mirror',
            quotaConsumed: false,
          }),
        ]),
      );
      const mapping = await access.loadMemoryIdMapping(project.id);
      expect(mapping.byMemoryId.get('mem-child')?.id).toBe(owner);
      expect(mapping.byMemoryId.get('mem-second')?.id).toBe(owner);
      expect(mapping.hasInFlight).toBe(false);
      await expect(recall.getMemory(ACTOR, project.id, 'mem-child')).rejects.toMatchObject({
        status: 404,
      });
      calls.length = 0;
      const read = (id: string) =>
        request(app.getHttpServer()).get(`/memory/nominations/${id}`).expect(200);
      expect((await read(owner)).body).toMatchObject({ projection: 'metadata' });
      denied.clear();
      expect((await read(owner)).body).toMatchObject({
        formationState: 'committed',
        deferred: false,
        engineMemoryIds: ['mem-child', 'mem-second'],
      });
      expect((await read(alias)).body).toMatchObject({
        formationState: 'committed',
        engineMemoryIds: [],
      });
      await request(app.getHttpServer())
        .get(`/memory/projects/${project.id}/nominations`)
        .expect(200);
      expect(calls).toHaveLength(0);
    });

    it.each(['no_memory', 'provider_rejected', 'validation_rejected'])(
      'accepts only corroborated terminal %s without IDs',
      async (state) => {
        parentState = 'pending';
        const id = await nominate();
        const rejected = state !== 'no_memory';
        parentState = rejected ? state : 'committed';
        if (!rejected)
          parentProjection = {
            memory_id: undefined,
            diagnostics: { outcome: 'no_memory', reason_code: 'no_change_validated' },
          };
        calls.length = 0;
        await harness().collector.tick();
        const row = await db.getRepository(MemoryNomination).findOneByOrFail({ id });
        expect(row).toMatchObject({
          formationState: rejected ? 'rejected' : 'no_memory',
          deferred: false,
          engineMemoryIds: null,
        });
        const event = await db.getRepository(MemoryFormationEvent).findOneByOrFail({
          ledgerId: id,
          actionKind: 'parent_inspect',
        });
        expect(event.quotaConsumed).toBe(false);
        if (rejected) {
          expect(event.recoveryPath).toBe('hub_manual_required');
          expect(event.diagnostics?.engineReasonCode).toBe(state);
        }
        expect(hubWrites()).toHaveLength(0);
      },
    );

    it('leaves unknown, incomplete, contradictory, wrong-Source and transient observations untouched', async () => {
      parentState = 'pending';
      const id = await nominate();
      const snapshot = () => db.query('SELECT * FROM memory_nominations WHERE id=$1', [id]);
      const before = await snapshot();
      const { collector } = harness();
      calls.length = 0;
      await collector.tick();
      parentState = 'provider_outcome_unknown';
      await collector.tick();
      completed();
      nextFailure = { path: '/v1/memory/nominations/inspect', status: 503, code: 'overloaded' };
      await collector.tick();
      const good = parentProjection;
      for (const invalid of [
        { job_id: 'wrong-job' },
        { nomination_id: 'other-parent' },
        { event_id: 'foreign-event' },
        { duplicate: undefined },
        { accepted: false },
        { deferred: undefined },
        { retry_of_nomination_id: 'another-generation' },
        { source_locators: [{ locator: 'other', state: 'unverified' }] },
        { content_digest: sha('other') },
        { memory_ids: ['mem-child'] },
        {
          diagnostics: {
            outcome: 'memory_committed',
            reason_code: 'memory_materialized',
            mutation: { memory_id: 'unrelated', memory_ids: ['mem-child', 'mem-second'] },
          },
        },
        { diagnostics: { outcome: 'unknown', reason_code: 'stored_diagnostic_invalid' } },
      ]) {
        parentProjection = { ...good, ...invalid };
        await collector.tick();
      }
      expect(await snapshot()).toEqual(before);
      expect(await db.getRepository(MemoryFormationEvent).count()).toBe(1);
      expect(hubWrites()).toHaveLength(0);
      parentProjection = good;
      await collector.tick();
      expect(await db.getRepository(MemoryFormationEvent).count()).toBe(2);
    });

    it('skips old rows, mismatched payloads and unowned aliases without any HTTP', async () => {
      parentState = 'pending';
      const id = await nominate();
      await nominate();
      calls.length = 0;
      const { collector } = harness();
      await db.query("UPDATE memory_nominations SET content='drift' WHERE id=$1", [id]);
      await collector.tick();
      await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
      await collector.tick();
      expect(calls).toHaveLength(0);
    });

    it('leaves two competing original owner claims untouched', async () => {
      parentState = 'pending';
      await nominate();
      parentKey = '';
      await nominate();
      calls.length = 0;
      completed();
      await harness().collector.tick();
      expect(
        await db.getRepository(MemoryNomination).countBy({ formationState: 'submitted' }),
      ).toBe(2);
      expect(hubWrites()).toHaveLength(0);
    });

    it('never observes or continues an existing explicit operation', async () => {
      const explicit = await nominate();
      await reform(explicit).expect(202);
      calls.length = 0;
      await harness().collector.tick();
      expect(calls).toHaveLength(0);
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
    });

    it('rotates past a full batch of unprovable legacy rows', async () => {
      parentState = 'pending';
      const ids: string[] = [];
      for (let index = 0; index <= MEMORY_RECOVERY_SCAN_LIMIT; index++) {
        parentKey = '';
        ids.push(await nominate());
      }
      const tail = ids.sort().pop();
      await db.query("UPDATE memory_nominations SET engine_nomination_id='stale' WHERE id<>$1", [
        tail,
      ]);
      completed();
      calls.length = 0;
      const { collector } = harness();
      await collector.tick();
      expect(calls).toHaveLength(0);
      await collector.tick();
      expect(calls).toHaveLength(1);
      expect(hubWrites()).toHaveLength(0);
    });

    it.each(['concurrent', 'withdrawn', 'binding', 'proof'])(
      'rechecks %s while inspect is outside the transaction',
      async (change) => {
        parentState = 'pending';
        const id = await nominate();
        completed();
        calls.length = 0;
        const latch = gate();
        parentInspectGate = latch;
        gates.push(latch);
        const { collector } = harness(reader);
        const delayed = capture(collector.tick());
        await latch.entered;
        parentInspectGate = undefined;
        await collector.tick(); // no overlapping pages in the same process
        expect(calls).toHaveLength(1);
        if (change === 'concurrent') await harness().collector.tick();
        if (change === 'withdrawn')
          await db.query("UPDATE memory_nominations SET status='withdrawn' WHERE id=$1", [id]);
        if (change === 'binding')
          await db.query("UPDATE memory_projects SET engine_credential_ref='rotated' WHERE id=$1", [
            project.id,
          ]);
        if (change === 'proof')
          await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
        latch.release();
        expect((await delayed).error).toBeUndefined();
        const accepted = change === 'concurrent';
        expect(await db.getRepository(MemoryFormationEvent).count()).toBe(accepted ? 2 : 1);
        const row = await db.getRepository(MemoryNomination).findOneByOrFail({ id });
        expect(row.formationState).toBe(accepted ? 'committed' : 'submitted');
        expect(row.engineMemoryIds ?? []).toEqual(accepted ? ['mem-child', 'mem-second'] : []);
        expect(hubWrites()).toHaveLength(0);
      },
    );

    it.each(['submitted', 'conflict'])(
      'keeps a late resend from %s as history after terminal collection',
      async (start) => {
        parentState = 'pending';
        let id: string;
        if (start === 'conflict') {
          nextFailure = { path: '/v1/memory/nominations', status: 409, code: 'conflict' };
          const seed = await request(app.getHttpServer())
            .post(`/memory/projects/${project.id}/nominations`)
            .send({ category: 'ruling', subject: 'owned', scope: 'test', rationale: 'concurrent' })
            .expect(409);
          id = seed.body.data.ledgerId;
        } else {
          id = await nominate();
        }
        const late = gate();
        parentGate = late;
        gates.push(late);
        const delayed = capture(harness(reader).service.retry(ACTOR, id));
        await late.entered;
        parentGate = undefined;
        if (start === 'conflict') await harness().service.retry(ACTOR, id);
        completed();
        await harness().collector.tick();
        late.release();
        const result = await delayed;
        expect(result.error).toBeUndefined();
        expect(result.result?.body).toMatchObject({
          formationState: 'committed',
          deferred: false,
          engineMemoryIds: ['mem-child', 'mem-second'],
        });
        const current = await formation.latestRecoveryPaths([id]);
        expect(current.get(id)?.recoveryPath).toBe('inspect_backfill');
        expect(
          await db.getRepository(MemoryFormationEvent).countBy({ actionKind: 'parent_late' }),
        ).toBe(1);
      },
    );
  });

  it.each([false, true, undefined])(
    'startup recovery switch=%s uses a real eligible conflict seeded BEFORE bootstrap; disabled still permits engine read and explicit recover',
    async (enabled) => {
      await request(app.getHttpServer())
        .post(`/memory/projects/${project.id}/nominations`)
        .send({
          category: 'ruling',
          subject: 'readable',
          scope: 'owned',
          rationale: 'owned read',
          contentOverride: 'old committed claim',
        })
        .expect(201);
      nextFailure = {
        path: '/v1/memory/nominations',
        status: 409,
        code: 'conflict',
        retryable: false,
      };
      const seed = await request(app.getHttpServer())
        .post(`/memory/projects/${project.id}/nominations`)
        .send({
          category: 'ruling',
          subject: 'startup candidate',
          scope: 'owned',
          rationale: 'owned eligible conflict',
        })
        .expect(409);
      const id = seed.body.data.ledgerId as string;
      const snapshot = async () => ({
        rows: await db.query('SELECT * FROM memory_nominations WHERE project_id=$1 ORDER BY id', [
          project.id,
        ]),
        events: await db.query(
          'SELECT * FROM memory_formation_events WHERE project_id=$1 ORDER BY id',
          [project.id],
        ),
      });
      const before = await snapshot();
      expect(before.rows.find((row: { id: string }) => row.id === id).formation_state).toBe(
        'conflict',
      );
      expect(
        before.events.find((row: { ledger_id: string }) => row.ledger_id === id).recovery_path,
      ).toBeNull();
      await app.close();
      calls.length = 0;
      let actualScan: Promise<{ scanned: number; resumed: number }> | undefined;
      const settings = {
        ...MEMORY_ENGINE_FALLBACK,
        ...(enabled === undefined ? {} : { startupRecoveryEnabled: enabled }),
      } as MemoryConfig;
      app = await application(settings, (service) => {
        const scan = service.runStartupScan.bind(service);
        jest.spyOn(service, 'runStartupScan').mockImplementation(() => {
          actualScan = scan();
          return actualScan;
        });
      });
      // Bootstrap is nonblocking by contract; await the actual scan promise when the hook starts it.
      if (actualScan) await actualScan;
      const submits = () => calls.filter((call) => call.path === '/v1/memory/nominations');
      const afterBootstrap = await snapshot();
      const bootstrapSubmits = submits().length;
      if (enabled === false) {
        expect(submits()).toHaveLength(0);
        expect(await snapshot()).toEqual(before);
        expect(actualScan).toBeUndefined();
        await request(app.getHttpServer())
          .get(`/memory/projects/${project.id}/memories/mem-old-target`)
          .expect(200);
        expect(calls.filter((call) => call.path === '/v1/memory/inspect')).toHaveLength(1);
        expect(await snapshot()).toEqual(before);
        const explicit = await request(app.getHttpServer())
          .post(`/memory/projects/${project.id}/recover`)
          .send({})
          .expect(202);
        expect(explicit.body).toMatchObject({ scanned: 1, resumed: 1 });
        expect(submits()).toHaveLength(1);
        expect((await snapshot()).events).toHaveLength(before.events.length + 1);
        // The independent startup pause cannot disable separately confirmed child admission or same-child collection.
        const child = await reform(id).expect(202);
        expect(child.body.currentExecution.child.nominationId).toBe('nom-child');
        await collect(id).expect(202);
        expect(calls.filter((call) => call.path === '/v1/memory/nominations/retry')).toHaveLength(
          1,
        );
      } else {
        expect(actualScan).toBeDefined();
        expect(await actualScan).toEqual({ scanned: 1, resumed: 1 });
        expect(submits()).toHaveLength(1);
        expect((await snapshot()).events).toHaveLength(before.events.length + 1);
      }
      evidence(
        `startup-bootstrap-${enabled === undefined ? 'default' : String(enabled)}.safe.json`,
        {
          configured: enabled ?? 'default',
          seededEligibleConflictBeforeBootstrap: true,
          bootstrapSubmits,
          actualScan: actualScan ? await actualScan : null,
          ledgerAndEventsBeforeSha256: sha(JSON.stringify(before)),
          ledgerAndEventsAfterBootstrapSha256: sha(JSON.stringify(afterBootstrap)),
          unchangedDuringPause:
            enabled === false ? JSON.stringify(before) === JSON.stringify(afterBootstrap) : null,
          engineReadStatus: enabled === false ? 200 : null,
          explicitRecoverSubmitted: enabled === false ? true : null,
          explicitReformAdmissions:
            enabled === false
              ? calls.filter((call) => call.path === '/v1/memory/nominations/retry').length
              : null,
          providerCalls: 0,
          synchronize: false,
          migrations: (await db.query('SELECT count(*)::int AS count FROM migrations'))[0].count,
        },
      );
    },
  );

  it('explicit retry_rejected admits a child for a settled rejected parent without an unknown acknowledgement', async () => {
    parentState = 'provider_rejected';
    acknowledged = false;
    const id = await nominate();
    const oldEvents = await db
      .getRepository(MemoryFormationEvent)
      .find({ where: { ledgerId: id } });
    calls.length = 0;
    childState = 'committed';
    const result = await retryRejected(id).expect(201);
    expect(result.body.currentExecution.parent).toMatchObject({
      nominationId: 'nom-parent',
      jobId: 'job-parent',
      formationState: 'rejected',
      inputTokens: null,
      outputTokens: null,
      costStatus: 'unknown',
      diagnostics: {
        engineReasonCode: 'provider_rejected',
        errorDetail: 'provider_response_choice_invalid',
      },
    });
    expect(result.body.currentExecution.child).toMatchObject({
      nominationId: 'nom-child',
      retryOfNominationId: 'nom-parent',
      memoryIds: ['mem-child'],
    });
    expect(calls.filter((call) => call.path === '/v1/memory/nominations/retry')).toHaveLength(1);
    expect(
      calls.some(
        (call) =>
          call.path === '/v1/memory/formation/recover' || call.path === '/v1/memory/nominations',
      ),
    ).toBe(false);
    expect(
      await db.getRepository(MemoryFormationEvent).findOneByOrFail({ id: oldEvents[0].id }),
    ).toEqual(oldEvents[0]);
    expect(await db.getRepository(MemoryNomination).findOneByOrFail({ id })).toMatchObject({
      engineNominationId: 'nom-parent',
      engineJobId: 'job-parent',
      engineMemoryIds: ['mem-child'],
    });
  });

  it('original rejected action/full detail/full list give the explicit new mode without admitting on continue', async () => {
    parentState = 'provider_rejected';
    acknowledged = false;
    const id = await nominate();
    await expectReadHint(id, 'retry_rejected_confirmation_required');
    const result = await collect(id).expect(409);
    expect(result.body.data.hintCode).toBe('retry_rejected_confirmation_required');
    expect(hubWrites().map((call) => call.path)).toEqual(['/v1/memory/nominations']);
    expect(hubWrites()[0].headers['idempotency-key']).toBe(parentKey);
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
  });
  it.each([undefined, 'hument-memory-formation-inspection-v2'])(
    'rejected parent inspection schema %s is rejected before operation reservation',
    async (schema) => {
      parentState = 'provider_rejected';
      acknowledged = false;
      const id = await nominate();
      formationInspectionOverride = { schema_version: schema };
      calls.length = 0;
      const result = await retryRejected(id).expect(409);
      expect(result.body.data).toMatchObject({
        hintCode: 'reform_evidence_invalid',
        reformReason: 'rejected_parent_projection_mismatch',
      });
      expect(result.body.data.currentExecution).toBeUndefined();
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
      expect(hubWrites()).toEqual([]);
    },
  );
  it.each(
    (['reform', 'retry_rejected'] as const).flatMap((mode) =>
      [
        ['prefix_unresolved', 'conflict_prefix_unresolved', 'unsettled terminal'],
        ['quota_exceeded', 'conflict_quota_exceeded', 'Back off'],
        ['exact_content', 'conflict_exact_content', 'does not clear on its own'],
        [undefined, 'conflict_manual', 'Unclassified conflict'],
      ].map(([cause, code, explanation]) => ({ mode, cause, code, explanation })),
    ),
  )(
    'pending $mode preserves the reason and safe operation context for $code',
    async ({ mode, cause, code, explanation }) => {
      if (mode === 'retry_rejected') {
        parentState = 'provider_rejected';
        acknowledged = false;
      }
      const id = await nominate();
      nextFailure = {
        path: '/v1/memory/nominations/retry',
        status: 409,
        code: 'conflict',
        cause,
        retryable: false,
      };
      const result = await request(app.getHttpServer())
        .post(`/memory/nominations/${id}/retry`)
        .send({ mode, confirmPotentialProviderCost: true })
        .expect(409);
      const action = result.body.data;
      expect(action.hintCode).toBe(code);
      expect(action.hint).toContain(explanation);
      expect(action.hint).toContain(`mode=${mode}`);
      if (cause === 'exact_content' || cause === undefined) {
        expect(action.hint).toContain('does not authorize resubmission');
        expect(action.hint).not.toContain('Send {');
      } else expect(action.hint).toContain('confirmPotentialProviderCost');
      const detail = await expectReadHint(id, String(code));
      expect(detail.hint).toBe(action.hint);
      const replay = await collect(id).expect(409);
      expect(replay.body.data.hint).toBe(action.hint);
      expect(calls).toEqual([]);
    },
  );
  it.each(['prepare', 'child'] as const)(
    'unclassified conflict during %s retains stop guidance and truthful operation presence',
    async (stage) => {
      parentState = 'provider_rejected';
      const id = await nominate();
      if (stage === 'child') await retryRejected(id).expect(202);
      nextFailure = {
        path: '/v1/memory/nominations/inspect',
        nominationId: stage === 'prepare' ? 'nom-parent' : 'nom-child',
        status: 409,
        code: 'conflict',
        retryable: false,
      };
      calls.length = 0;
      const result = await retryRejected(id).expect(409);
      expect(result.body.data.hintCode).toBe('conflict_manual');
      expect(result.body.data.hint).toContain('Unclassified conflict');
      expect(result.body.data.hint).toContain('does not authorize resubmission');
      if (stage === 'prepare') {
        expect(result.body.data.currentExecution).toBeUndefined();
        expect(result.body.data.hint).toContain('No operation or child was reserved');
        expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
      } else expect(result.body.data.currentExecution.child.nominationId).toBe('nom-child');
      expect(hubWrites()).toEqual([]);
    },
  );
  it.each([
    ['provider_outcome_unknown', 'retry_rejected', 'reform'],
    ['provider_rejected', 'reform', 'retry_rejected'],
  ])(
    'opposite explicit mode for %s fails closed before every Hub mutation',
    async (state, mode, requiredMode) => {
      parentState = state;
      const id = await nominate();
      calls.length = 0;
      const result = await request(app.getHttpServer())
        .post(`/memory/nominations/${id}/retry`)
        .send({ mode, confirmPotentialProviderCost: true })
        .expect(409);
      expect(result.body.data).toMatchObject({
        hintCode: 'explicit_retry_mode_mismatch',
        requiredMode,
      });
      expect(hubWrites()).toEqual([]);
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
    },
  );
  it.each(['committed', 'no_material', 'validation_rejected'])(
    'retry_rejected refuses a now %s parent without legacy fallback',
    async (state) => {
      if (state === 'validation_rejected') parentState = state;
      const id = await nominate();
      parentState = state;
      calls.length = 0;
      const result = await retryRejected(id).expect(409);
      expect(result.body.data.hintCode).toBe('explicit_retry_parent_ineligible');
      expect(hubWrites()).toEqual([]);
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
    },
  );
  it.each(['correction', 'withdrawn', 'superseded'])(
    'retry_rejected never writes through a %s row',
    async (state) => {
      parentState = 'provider_rejected';
      const id = await nominate();
      if (state === 'correction') {
        const original = await nominate();
        await db.query('UPDATE memory_nominations SET correction_of=$2 WHERE id=$1', [
          id,
          original,
        ]);
      } else await db.query('UPDATE memory_nominations SET status=$2 WHERE id=$1', [id, state]);
      calls.length = 0;
      const result = await retryRejected(id).expect(409);
      if (state === 'correction')
        expect(result.body.data.hintCode).toBe('explicit_retry_parent_ineligible');
      expect(calls).toEqual([]);
    },
  );
  it('retry_rejected keeps Source authorization and permits an authorized actor other than the historical nominator', async () => {
    parentState = 'provider_rejected';
    acknowledged = false;
    const ref = await source();
    const id = await nominate({ sourceRefs: [ref] });
    await db.query('UPDATE memory_nominations SET nominator_id=$2 WHERE id=$1', [id, randomUUID()]);
    denied.add(ref.id);
    calls.length = 0;
    await retryRejected(id).expect(403);
    expect(calls).toEqual([]);
    denied.clear();
    await retryRejected(id).expect(202);
    expect(
      (
        await db
          .getRepository(MemoryReformationExecution)
          .findOneByOrFail({ projectId: project.id })
      ).confirmedBy,
    ).toBe(ACTOR.id);
    expect(calls.filter((call) => call.path.endsWith('/retry'))).toHaveLength(1);
  });
  it.each([
    [503, 'overloaded', 'explicit_retry_prepare_failed', true],
    [0, '', 'explicit_retry_prepare_failed', true],
    [403, 'scope_denied', 'config_invalid', false],
    [400, 'invalid_argument', 'param_invalid', false],
  ] as const)(
    'rejected pre-operation parent inspect %s has no imaginary durable key',
    async (status, code, hintCode, retryable) => {
      parentState = 'provider_rejected';
      const id = await nominate();
      calls.length = 0;
      nextFailure = {
        path: '/v1/memory/nominations/inspect',
        nominationId: 'nom-parent',
        status,
        code,
        retryable,
      };
      if (status === 0) {
        failureGate = gate();
        gates.push(failureGate);
      }
      const result = await retryRejected(id).expect(503);
      if (status === 0) {
        failureGate!.release();
        expect(result.body.data.reason).toBe('engine_timeout');
      }
      expect(result.body.data.hintCode).toBe(hintCode);
      expect(result.body.data.currentExecution).toBeUndefined();
      expect(result.body.data.hint).toMatch(/(?:no|before any) operation (?:or child|key)/i);
      if (retryable) expect(result.body.data.requestedMode).toBe('retry_rejected');
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
      expect(hubWrites()).toEqual([]);
      evidence(`rejected-prepare-${status}.json`, {
        status: result.status,
        data: result.body.data,
        operations: 0,
        hubWrites: 0,
        providerCalls: 0,
      });
    },
  );
  it('rejected lost response/restart keeps the frozen mode and key; empty/opposite mode cannot admit', async () => {
    parentState = 'provider_rejected';
    acknowledged = false;
    const id = await nominate();
    dropAdmission = true;
    const failed = await retryRejected(id).expect(503);
    expect(failed.body.data).toMatchObject({
      hintCode: 'retry_rejected_confirmation_required',
      currentExecution: { phase: 'admission_pending', child: null },
    });
    const key = childKey;
    await expectReadHint(id, 'retry_rejected_confirmation_required');
    await collect(id).expect(409);
    const opposite = await reform(id).expect(409);
    expect(opposite.body.data).toMatchObject({
      hintCode: 'explicit_retry_mode_mismatch',
      requiredMode: 'retry_rejected',
    });
    expect(calls).toEqual([]);
    const resumed = await harness(reader).service.retry(ACTOR, id, {
      mode: 'retry_rejected',
      confirmPotentialProviderCost: true,
    });
    expect(resumed.body.currentExecution?.child?.nominationId).toBe('nom-child');
    expect(childKey).toBe(key);
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
  });
  it('concurrent rejected requests share one reservation and the opposite mode cannot cross its pending boundary', async () => {
    parentState = 'provider_rejected';
    const id = await nominate();
    admissionGate = gate();
    gates.push(admissionGate);
    const first = capture(retryRejected(id).then((response) => response));
    await admissionGate.entered;
    const mismatch = await reform(id).expect(409);
    expect(mismatch.body.data.requiredMode).toBe('retry_rejected');
    const second = capture(
      harness(reader).service.retry(ACTOR, id, {
        mode: 'retry_rejected',
        confirmPotentialProviderCost: true,
      }),
    );
    admissionGate.release();
    expect((await first).result?.status).toBe(202);
    expect((await second).error).toBeUndefined();
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
    expect(
      new Set(
        calls
          .filter((call) => call.path.endsWith('/retry'))
          .map((call) => call.headers['idempotency-key']),
      ).size,
    ).toBe(1);
  });
  it.each([
    ['provider_rejected', 409, 'explicit_retry_child_rejected'],
    ['validation_rejected', 409, 'explicit_retry_child_rejected'],
    ['provider_outcome_unknown', 202, 'outcome_unknown'],
    ['no_material', 200, 'no_memory'],
  ] as const)(
    'rejected parent child %s stops across action/read/restart without a grandchild',
    async (state, status, hintCode) => {
      parentState = 'provider_rejected';
      const id = await nominate();
      childState = state;
      const result = await retryRejected(id).expect(status);
      const data = result.body.data ?? result.body;
      expect(data.currentExecution.parent.formationState).toBe('rejected');
      if (state !== 'no_material') expect(data.hintCode).toBe(hintCode);
      if (state !== 'no_material') await expectReadHint(id, hintCode);
      calls.length = 0;
      const restarted = await capture(
        harness(reader).service.retry(ACTOR, id, {
          mode: 'retry_rejected',
          confirmPotentialProviderCost: true,
        }),
      );
      if (status === 409)
        expect(restarted.error).toMatchObject({ response: { data: { hintCode } } });
      else expect(restarted.result?.httpStatus).toBe(status);
      expect(calls).toEqual([]);
    },
  );
  it.each(['partial', 'wrong_workspace'])(
    'rejected child body %s retains the existing verification boundary',
    async (mode) => {
      parentState = 'provider_rejected';
      const id = await nominate();
      await retryRejected(id).expect(202);
      childState = 'committed';
      readMode = mode;
      const result = await collect(id).expect(mode === 'partial' ? 202 : 409);
      expect((result.body.data ?? result.body).currentExecution.phase).toBe(
        mode === 'partial' ? 'verifying' : 'evidence_invalid',
      );
      expect(
        (await db.getRepository(MemoryNomination).findOneByOrFail({ id })).engineMemoryIds,
      ).toBeNull();
      expect(calls.filter((call) => call.path.endsWith('/retry'))).toHaveLength(1);
    },
  );
  it.each([undefined, 'invented'])(
    'invalid frozen parent outcome %s preserves pure GET/list but rejects actions',
    async (state) => {
      parentState = 'provider_rejected';
      const id = await nominate();
      const first = harness();
      jest
        .spyOn(
          first.reformation as unknown as { markPending: (...args: unknown[]) => Promise<never> },
          'markPending',
        )
        .mockRejectedValueOnce(new Error('owned pre-dispatch crash'));
      await expect(
        first.service.retry(ACTOR, id, {
          mode: 'retry_rejected',
          confirmPotentialProviderCost: true,
        }),
      ).rejects.toThrow('owned pre-dispatch crash');
      const repository = db.getRepository(MemoryReformationExecution);
      const original = await repository
        .createQueryBuilder('operation')
        .addSelect(['operation.credentialRef', 'operation.admissionProof'])
        .where('operation.project_id=:id', { id: project.id })
        .getOneOrFail();
      // Insert a malformed historical fixture directly; never disable or bypass the immutable UPDATE trigger.
      await repository.delete({ id: original.id });
      const malformed = { ...original.parentSnapshot, formationState: state };
      await repository.save({
        ...original,
        parentSnapshot: malformed as typeof original.parentSnapshot,
      });
      const detail = await expectReadHint(id, 'reform_evidence_invalid');
      expect(detail.currentExecution.phase).toBe('evidence_invalid');
      await retryRejected(id).expect(409);
      await collect(id).expect(409);
      expect(calls).toEqual([]);
      expect(childKey).toBe('');
    },
  );

  it('explicit confirmation admits a child through /nominations/retry, preserves parent and uses native headers/body', async () => {
    const id = await nominate();
    // Existing phase-A rows/snapshots use the unversioned wire object; no data rewrite or lookup is needed.
    await db.query(
      "UPDATE memory_nominations SET admission_proof=admission_proof->'wireObserved' WHERE id=$1",
      [id],
    );
    calls.length = 0;
    const result = await reform(id).expect(202);
    expect(calls.map((call) => call.path)).toEqual([
      '/v1/memory/nominations/inspect',
      '/v1/memory/formation/inspect',
      '/v1/memory/nominations/retry',
    ]);
    expect(calls[1].body).toEqual({ job_id: 'job-parent' });
    expect(calls[1].headers['idempotency-key']).toBeUndefined();
    expect(calls[2].body).toEqual({
      schema_version: 'hument-memory-nomination-retry-v1',
      nomination_id: 'nom-parent',
    });
    expect(calls[2].headers['x-hument-credential-ref']).toBe('owned-producer');
    expect(calls[2].headers['idempotency-key']).toBe(childKey);
    expect(childKey).not.toBe(parentKey);
    expect(result.body.currentExecution.child.retryOfNominationId).toBe('nom-parent');
    expect(result.body.currentExecution.parent).toMatchObject({
      nominationId: 'nom-parent',
      jobId: 'job-parent',
      formationState: 'unknown',
      inputTokens: null,
      outputTokens: null,
      costStatus: 'unknown',
      diagnostics: { engineReasonCode: 'provider_outcome_unknown' },
    });
    expect(result.body.engineNominationId).toBe('nom-parent');
    expect(result.body.engineJobId).toBe('job-parent');
    childState = 'committed';
    await collect(id).expect(201);
    const row = await db.getRepository(MemoryNomination).findOneByOrFail({ id });
    expect(row).toMatchObject({
      engineNominationId: 'nom-parent',
      engineJobId: 'job-parent',
      engineMemoryIds: ['mem-child'],
      formationState: 'committed',
    });
    expect(parentSubmits).toBe(1);
    expect(
      await db.query(
        `SELECT input_tokens,output_tokens FROM memory_formation_events WHERE outcome='unknown'`,
      ),
    ).toEqual([{ input_tokens: null, output_tokens: null }]);
  });
  it.each([{}, { mode: 'continue' }])(
    'empty/continue preserves legacy parent resubmission when no operation exists: %j',
    async (body) => {
      const id = await nominate();
      calls.length = 0;
      await request(app.getHttpServer())
        .post(`/memory/nominations/${id}/retry`)
        .send(body)
        .expect(202);
      expect(calls.map((call) => call.path)).toEqual(['/v1/memory/nominations']);
    },
  );
  it.each([
    { mode: 'retry_rejected' },
    { mode: 'retry_rejected', confirmPotentialProviderCost: false },
    { mode: 'retry_rejected', confirmPotentialProviderCost: true, sourceRefs: [] },
    { mode: 'retry_rejected', confirmPotentialProviderCost: true, operationKey: 'override' },
    { mode: 'retry_rejected', confirmPotentialProviderCost: true, content: 'override' },
    { mode: 'reform' },
    { mode: 'reform', confirmPotentialProviderCost: false },
    { mode: 'continue', confirmPotentialProviderCost: true },
    { confirmPotentialProviderCost: true },
    { mode: null },
    { mode: 'unknown' },
    { mode: 'reform', confirmPotentialProviderCost: true, content: 'override' },
    { mode: 'reform', confirmPotentialProviderCost: true, nominationId: 'foreign' },
  ])('rejects malformed/contradictory/override input before engine I/O: %j', async (body) => {
    const id = await nominate();
    calls.length = 0;
    await request(app.getHttpServer())
      .post(`/memory/nominations/${id}/retry`)
      .send(body)
      .expect(400);
    expect(calls).toEqual([]);
  });
  it('legacy canonical with all original engine IDs null is recovered by its original-key read-only proof', async () => {
    const id = await nominate();
    await db.query(
      'UPDATE memory_nominations SET admission_proof=NULL, engine_nomination_id=NULL, engine_canonical_nomination_id=NULL, engine_job_id=NULL WHERE id=$1',
      [id],
    );
    calls.length = 0;
    childState = 'committed';
    const response = await reform(id).expect(201);
    expect(response.body.currentExecution.parent.nominationId).toBe('nom-parent');
    expect(calls.filter((call) => call.path === '/v1/memory/nominations')).toHaveLength(0);
    expect(calls.filter((call) => call.body.idempotency_key === parentKey)).toHaveLength(1);
    const row = await db.getRepository(MemoryNomination).findOneByOrFail({ id });
    expect([row.engineNominationId, row.engineCanonicalNominationId, row.engineJobId]).toEqual([
      null,
      null,
      null,
    ]);
  });

  it('all-null alias and local canonical are separately proven, share one operation and preserve original IDs after restart GET/list', async () => {
    const ownerSource = await source();
    const aliasSource = await source();
    const owner = await nominate({
      sourceRefs: [ownerSource],
      contentOverride: 'identical canonical body',
    });
    const alias = await nominate({
      sourceRefs: [aliasSource],
      contentOverride: 'identical canonical body',
    });
    await db.query(
      'UPDATE memory_nominations SET admission_proof=NULL, engine_nomination_id=NULL, engine_canonical_nomination_id=NULL, engine_job_id=NULL WHERE id=ANY($1::uuid[])',
      [[owner, alias]],
    );
    calls.length = 0;
    childState = 'committed';
    const result = await reform(alias).expect(201);
    expect(result.body.currentExecution.canonicalLedgerId).toBe(owner);
    expect(result.body.engineMemoryIds).toEqual([]);
    expect(JSON.stringify(result.body)).not.toMatch(
      /admissionProof|storedAdmission|wireObserved|payload_digest|expected_payload|chamber-/,
    );
    expect(
      calls
        .filter((call) => !!call.body.idempotency_key)
        .map((call) => call.body.idempotency_key)
        .sort(),
    ).toEqual([`chamber-${owner}`, `chamber-${alias}`].sort());
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
    const saved = await db.getRepository(MemoryNomination).findBy({ projectId: project.id });
    expect(
      saved.map((row) => [
        row.engineNominationId,
        row.engineCanonicalNominationId,
        row.engineJobId,
      ]),
    ).toEqual([
      [null, null, null],
      [null, null, null],
    ]);
    expect(saved.find((row) => row.id === owner)!.engineMemoryIds).toEqual(['mem-child']);
    expect(saved.find((row) => row.id === alias)!.engineMemoryIds ?? []).toEqual([]);
    await app.close();
    app = await application();
    calls.length = 0;
    const detail = await request(app.getHttpServer())
      .get(`/memory/nominations/${alias}`)
      .expect(200);
    expect(detail.body.currentExecution.operationId).toBe(result.body.currentExecution.operationId);
    const list = await request(app.getHttpServer())
      .get(`/memory/projects/${project.id}/nominations`)
      .expect(200);
    expect(
      list.body.items.find((row: { id: string }) => row.id === alias).currentExecution.phase,
    ).toBe('committed');
    expect(calls).toHaveLength(0);
    for (const body of [detail.body, list.body])
      expect(JSON.stringify(body)).not.toMatch(
        /admissionProof|storedAdmission|wireObserved|payload_digest|expected_payload|chamber-/,
      );
  });

  it('a local alias whose canonical has no local ledger stays unproven without creating work', async () => {
    const id = await nominate();
    await db.query(
      'UPDATE memory_nominations SET admission_proof=NULL,engine_nomination_id=NULL WHERE id=$1',
      [id],
    );
    storedOverride = {
      nomination_id: 'original-alias',
      canonical_nomination_id: 'external-canonical',
      admission_kind: 'alias',
      created_at: '2026-11-08T00:00:02Z',
    };
    // Current projection really points outside this local ledger set.
    const old = storedAdmissions.get(parentKey)!;
    old.proof = { ...old.proof, ...storedOverride };
    calls.length = 0;
    const result = await reform(id).expect(409);
    expect(result.body.data.hintCode).toBe('reform_owner_unproven');
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
    expect(
      calls.some((call) => call.path.endsWith('/retry') || call.path === '/v1/memory/nominations'),
    ).toBe(false);
  });

  it.each([
    ['payload mismatch', { payload_matches: false }, 'reform_owner_unproven'],
    [
      'wrong workspace',
      {
        producer: {
          binding_id: 'owned',
          namespace_id: NAMESPACE,
          workspace_id: 'foreign',
          actor_id: 'owned-actor',
          scope: 'actor_private',
          adapter: 'owned-fixture',
          adapter_version: 'nomination-v1',
        },
      },
      'reform_evidence_invalid',
    ],
    ['missing producer', { producer: undefined }, 'reform_evidence_invalid'],
    ['null lineage', { retry_of_nomination_id: null }, 'reform_evidence_invalid'],
    ['child lineage', { retry_of_nomination_id: 'other-parent' }, 'reform_evidence_invalid'],
    [
      'canonical pointer contradiction',
      { canonical_nomination_id: 'other-parent' },
      'reform_evidence_invalid',
    ],
    ['source time drift', { created_at: '2026-11-08T00:00:03Z' }, 'reform_evidence_invalid'],
    ['missing schema', { schema_version: undefined }, 'reform_evidence_invalid'],
    ['array admission kind', { admission_kind: ['canonical'] }, 'reform_evidence_invalid'],
    ['object admission kind', { admission_kind: { toString: 'x' } }, 'reform_evidence_invalid'],
  ])(
    'stored lookup rejects %s with a stopping action and no operation',
    async (_name, override, hint) => {
      const id = await nominate();
      await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
      storedOverride = override as Record<string, unknown>;
      calls.length = 0;
      const result = await reform(id).expect(409);
      expect(result.body.data.hintCode).toBe(hint);
      expect(result.body.data).not.toHaveProperty('currentExecution');
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
      expect(
        calls.some(
          (call) => call.path.endsWith('/retry') || call.path === '/v1/memory/nominations',
        ),
      ).toBe(false);
      expect(
        (await db.getRepository(MemoryNomination).findOneByOrFail({ id })).formationState,
      ).toBe('unknown');
    },
  );

  it.each(['current_projection', undefined, 'unknown'])(
    'stored lookup rejects wrong/missing view %s',
    async (view) => {
      const id = await nominate();
      await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
      storedViewOverride = { view };
      const result = await reform(id).expect(409);
      expect(result.body.data.hintCode).toBe('reform_evidence_invalid');
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
    },
  );

  it.each([
    [401, 'unauthorized', false, 'config_invalid', false],
    [403, 'scope_denied', false, 'config_invalid', false],
    [400, 'invalid_argument', false, 'param_invalid', false],
    [404, 'resource_not_found', false, 'reform_owner_unproven', false],
    [0, 'unreachable', false, undefined, true],
    [429, 'overloaded', false, undefined, true],
    [503, 'overloaded', true, undefined, true],
    [503, 'overloaded', false, undefined, false],
    [500, 'internal_error', undefined, undefined, false],
    [409, 'conflict', false, undefined, false],
  ])(
    'lookup HTTP %s/%s retryable=%s has the correct durable-free action',
    async (status, code, retryable, hint, retry) => {
      const id = await nominate();
      await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
      nextFailure = {
        path: '/v1/memory/nominations/inspect',
        status: status as number,
        code: code as string,
        retryable: retryable as boolean | undefined,
      };
      calls.length = 0;
      const result = await reform(id).expect(status === 404 ? 409 : 503);
      expect(result.body.data.hintCode).toBe(hint);
      expect(result.body.data.hint).toMatch(retry ? /Retry only.*read-only/ : /Stop|stop/);
      expect(result.body.data).not.toHaveProperty('currentExecution');
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
      expect(calls).toHaveLength(1);
    },
  );

  it('Source ACL runs before private payload selection and original-key HTTP', async () => {
    const ref = await source();
    const id = await nominate({ sourceRefs: [ref] });
    await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
    denied.add(ref.id);
    calls.length = 0;
    await reform(id).expect(403);
    expect(calls).toHaveLength(0);
  });

  it.each(['wire_before_stored', 'wire_before_reserve', 'wire_after_reserve'])(
    'late ordinary wire fills its source slot without replacing stored/frozen proof: %s',
    async (order) => {
      const id = await nominate();
      await db.query(
        'UPDATE memory_nominations SET admission_proof=NULL,engine_nomination_id=NULL,engine_canonical_nomination_id=NULL,engine_job_id=NULL WHERE id=$1',
        [id],
      );
      const wireLatch = gate();
      gates.push(wireLatch);
      parentGate = wireLatch;
      const ordinary = capture(collect(id).then((result) => result));
      await wireLatch.entered;
      let lookup: ReturnType<typeof gate> | undefined;
      if (order === 'wire_before_stored') {
        lookup = gate();
        gates.push(lookup);
        lookupGate = lookup;
      }
      if (order === 'wire_before_reserve') {
        formationGate = gate();
        gates.push(formationGate);
      }
      const explicit = capture(reform(id).then((result) => result));
      if (lookup) {
        await lookup.entered;
        wireLatch.release();
        await ordinary;
        lookup.release();
      } else if (formationGate) {
        await formationGate.entered;
        wireLatch.release();
        await ordinary;
        formationGate.release();
      }
      const response = await explicit;
      expect(response.error).toBeUndefined();
      expect(response.result!.status).toBe(202);
      const operation = await db
        .getRepository(MemoryReformationExecution)
        .createQueryBuilder('entry')
        .addSelect('entry.admissionProof')
        .getOneOrFail();
      const frozen = JSON.stringify({
        proof: operation.admissionProof,
        parent: operation.parentSnapshot,
        key: operation.operationKey,
        child: operation.childNominationId,
      });
      if (order === 'wire_after_reserve') {
        wireLatch.release();
        await ordinary;
      }
      const proof = (
        await db
          .getRepository(MemoryNomination)
          .createQueryBuilder('entry')
          .addSelect('entry.admissionProof')
          .where('entry.id=:id', { id })
          .getOneOrFail()
      ).admissionProof!;
      expect(proof).toMatchObject({
        evidenceVersion: 2,
        wireObserved: { receipt: { nomination_id: 'nom-parent' } },
        storedAdmission: {
          source: 'engine-stored-admission',
          proof: { admission_kind: 'canonical' },
        },
      });
      const after = await db
        .getRepository(MemoryReformationExecution)
        .createQueryBuilder('entry')
        .addSelect('entry.admissionProof')
        .getOneOrFail();
      expect(
        JSON.stringify({
          proof: after.admissionProof,
          parent: after.parentSnapshot,
          key: after.operationKey,
          child: after.childNominationId,
        }),
      ).toBe(frozen);
      calls.length = 0;
      childState = 'committed';
      // A later ledger cache cannot replace the operation's frozen evidence or cause owner/key rediscovery.
      await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
      await collect(id).expect(201);
      expect(calls.some((call) => !!call.body.idempotency_key)).toBe(false);
      expect(
        calls.some(
          (call) => call.path === '/v1/memory/nominations' || call.path.endsWith('/retry'),
        ),
      ).toBe(false);
    },
  );

  it.each(['source', 'archive', 'credential', 'bindings'])(
    'lookup in flight followed by %s change saves no proof/operation and publishes no history',
    async (mutation) => {
      const ref = await source();
      const id = await nominate({ sourceRefs: [ref] });
      await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
      const latch = gate();
      gates.push(latch);
      lookupGate = latch;
      const inFlight = capture(reform(id).then((result) => result));
      await latch.entered;
      if (mutation === 'source') denied.add(ref.id);
      else if (mutation === 'archive')
        await db.query("UPDATE memory_projects SET status='archived' WHERE id=$1", [project.id]);
      else if (mutation === 'credential')
        await db.query("UPDATE memory_projects SET engine_credential_ref='changed' WHERE id=$1", [
          project.id,
        ]);
      else
        await db.query(
          'UPDATE memory_projects SET bindings=\'[{"type":"docSpace","id":"11111111-1111-4111-8111-111111111111"}]\'::jsonb WHERE id=$1',
          [project.id],
        );
      latch.release();
      const result = await inFlight;
      expect(result.error).toBeUndefined();
      expect([403, 409]).toContain(result.result!.status);
      expect(result.result!.body).not.toHaveProperty('data.currentExecution');
      expect(JSON.stringify(result.result!.body)).not.toMatch(
        /admissionProof|wireObserved|storedAdmission|payload_digest|expected_payload/,
      );
      const saved = await db
        .getRepository(MemoryNomination)
        .createQueryBuilder('entry')
        .addSelect('entry.admissionProof')
        .where('entry.id=:id', { id })
        .getOneOrFail();
      expect(saved.admissionProof).toBeNull();
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
      expect(calls.some((call) => call.path.endsWith('/retry'))).toBe(false);
    },
  );

  it.each([
    'body',
    'rationale',
    'locator_order',
    'locator_duplicate',
    'version_anchor',
    'omission',
  ])('native lookup detects frozen payload mismatch: %s', async (difference) => {
    const refs = [await source(), await source()];
    const id = await nominate(difference === 'omission' ? {} : { sourceRefs: refs });
    await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
    const original = storedAdmissions.get(parentKey)!;
    if (difference === 'body') original.payload.content = 'different original body';
    else if (difference === 'rationale')
      original.payload.rationale = 'different original rationale';
    else if (difference === 'omission') original.payload.source_locators = [];
    else {
      const values = [...(original.payload.source_locators as string[])];
      if (difference === 'locator_order') values.reverse();
      else if (difference === 'locator_duplicate') values.push(values[0]);
      else values[0] = values[0].replace(/#h[a-f0-9]+$/, '#h000000000000');
      original.payload.source_locators = values;
    }
    calls.length = 0;
    const response = await reform(id).expect(409);
    expect(response.body.data.hintCode).toBe('reform_owner_unproven');
    expect(response.body.data.hint).toMatch(/Stop/);
    expect(calls).toHaveLength(1);
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
  });

  it('a credential pointing at another producer preserves target constraints and returns config_invalid instead of missing-key owner_unproven', async () => {
    const id = await nominate();
    await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [id]);
    await db.query(
      "UPDATE memory_projects SET engine_credential_ref='owned-wrong-binding' WHERE id=$1",
      [project.id],
    );
    misdirectedProducer = true;
    calls.length = 0;
    const response = await reform(id).expect(503);
    expect(response.body.data).toMatchObject({
      hintCode: 'config_invalid',
      engineCode: 'scope_denied',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].body).toMatchObject({
      workspace_id: 'owned-workspace',
      actor_id: 'owned-actor',
      idempotency_key: parentKey,
    });
    expect(calls[0].headers['idempotency-key']).toBeUndefined();
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
  });

  it.each([{ fields: ['source_created_at'] }, { fields: ['source_locators', 'content_digest'] }])(
    'partial original wire is preserved while independent stored proof supplies complete Source evidence: %j',
    async ({ fields }) => {
      parentReceiptOmissions = fields;
      const id = await nominate();
      parentReceiptOmissions = [];
      const before = (
        await db
          .getRepository(MemoryNomination)
          .createQueryBuilder('entry')
          .addSelect('entry.admissionProof')
          .where('entry.id=:id', { id })
          .getOneOrFail()
      ).admissionProof!;
      const original = await db.getRepository(MemoryNomination).findOneByOrFail({ id });
      calls.length = 0;
      childState = 'committed';
      await reform(id).expect(201);
      const after = await db
        .getRepository(MemoryNomination)
        .createQueryBuilder('entry')
        .addSelect('entry.admissionProof')
        .where('entry.id=:id', { id })
        .getOneOrFail();
      expect(after.admissionProof).toMatchObject({
        evidenceVersion: 2,
        wireObserved: before.wireObserved,
        storedAdmission: { source: 'engine-stored-admission', proof: { payload_matches: true } },
      });
      for (const field of fields)
        expect(
          (after.admissionProof!.wireObserved as { receipt: object }).receipt,
        ).not.toHaveProperty(field);
      expect([
        after.engineNominationId,
        after.engineCanonicalNominationId,
        after.engineJobId,
      ]).toEqual([
        original.engineNominationId,
        original.engineCanonicalNominationId,
        original.engineJobId,
      ]);
      expect(calls.filter((call) => !!call.body.idempotency_key)).toHaveLength(1);
      expect(calls.some((call) => call.path === '/v1/memory/nominations')).toBe(false);
    },
  );

  it('foreign stored alias namespace cannot create work or borrow a subsequently established owner operation', async () => {
    const owner = await nominate({
      sourceRefs: [await source()],
      contentOverride: 'same namespace body',
    });
    const alias = await nominate({
      sourceRefs: [await source()],
      contentOverride: 'same namespace body',
    });
    await db.query('UPDATE memory_nominations SET admission_proof=NULL WHERE id=$1', [alias]);
    const original = storedAdmissions.get(`chamber-${alias}`)!;
    storedOverride = {
      producer: { ...(original.proof.producer as object), namespace_id: 'foreign-namespace' },
    };
    calls.length = 0;
    const rejected = await reform(alias).expect(409);
    expect(rejected.body.data.hintCode).toBe('reform_evidence_invalid');
    expect(rejected.body.data).not.toHaveProperty('currentExecution');
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
    expect(calls.some((call) => call.path.endsWith('/retry'))).toBe(false);
    storedOverride = {};
    await reform(owner).expect(202);
    calls.length = 0;
    const cached = await collect(alias).expect(409);
    expect(cached.body.data.hintCode).toBe('reform_evidence_invalid');
    expect(calls).toHaveLength(0);
  });

  it('legacy missing original key remains unproven; no nominate/admission is used to guess proof', async () => {
    storedMissing = true;
    missingDuplicate = true;
    const id = await nominate();
    calls.length = 0;
    const result = await reform(id).expect(409);
    expect(result.body.data).toMatchObject({
      hintCode: 'reform_owner_unproven',
      reformReason: 'original_admission_missing',
    });
    expect(calls.map((call) => call.path)).toEqual(['/v1/memory/nominations/inspect']);
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
  });
  it('exact acknowledgement is required and platform never calls formation/recover', async () => {
    const id = await nominate();
    acknowledged = false;
    calls.length = 0;
    const result = await reform(id).expect(409);
    expect(result.body.data.hintCode).toBe('reform_ack_required');
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
    expect(calls.some((call) => /recover|retry$/.test(call.path))).toBe(false);
    // Only this synthetic operator request can acknowledge; Chamber itself has no recover port.
    const operator = await fetch(
      `http://127.0.0.1:${(hub.address() as AddressInfo).port}/v1/memory/formation/recover`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Hument-Credential-Ref': 'owned-ops' },
        body: JSON.stringify({
          job_id: 'job-parent',
          expected_state: 'provider_outcome_unknown',
          expected_membership_digest: 'b'.repeat(64),
          confirm_action: 'acknowledge_unknown_and_skip',
          reason: 'controlled operator acknowledgement',
        }),
      },
    );
    expect(operator.status).toBe(200);
    expect((await operator.json()).original_state).toBe('provider_outcome_unknown');
    const admitted = await reform(id).expect(202);
    expect(admitted.body.currentExecution.parent).toMatchObject({
      formationState: 'unknown',
      costStatus: 'unknown',
      inputTokens: null,
      outputTokens: null,
    });
    expect(calls.filter((call) => call.path.endsWith('/recover'))).toHaveLength(1);
    expect(
      calls.find((call) => call.path.endsWith('/recover'))?.headers['idempotency-key'],
    ).toBeUndefined();
    expect(
      calls.find((call) => call.path.endsWith('/retry'))?.headers['x-hument-credential-ref'],
    ).toBe('owned-producer');
    evidence('operator-ack-wire.json', {
      providerCalls: 0,
      originalParentPreserved: true,
      operatorRecoverCount: 1,
      producerChildAdmission: true,
      recoveryReceipt: recoveryReceipt(),
    });
  });
  it('lost accepted response and service reconstruction recover the same key; empty pending request cannot admit', async () => {
    const id = await nominate();
    dropAdmission = true;
    const failed = await reform(id).expect(503);
    expect(failed.body.data.currentExecution).toMatchObject({
      phase: 'admission_pending',
      acceptedEventId: null,
      child: null,
    });
    const key = childKey;
    calls.length = 0;
    await collect(id)
      .expect(409)
      .expect((response) =>
        expect(response.body.data.hintCode).toBe('reform_confirmation_required'),
      );
    expect(calls).toEqual([]);
    const restarted = harness(reader);
    const result = await restarted.service.retry(ACTOR, id, {
      mode: 'reform',
      confirmPotentialProviderCost: true,
    });
    expect(result.body.currentExecution?.child?.nominationId).toBe('nom-child');
    expect(childKey).toBe(key);
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
    expect(parentSubmits).toBe(1);
  });
  it('prepared crash leaves no fabricated accepted event and same operation survives process reconstruction', async () => {
    const id = await nominate();
    const first = harness();
    jest
      .spyOn(
        first.reformation as unknown as { markPending: (...args: unknown[]) => Promise<never> },
        'markPending',
      )
      .mockRejectedValueOnce(new Error('owned crash before dispatch'));
    await expect(
      first.service.retry(ACTOR, id, { mode: 'reform', confirmPotentialProviderCost: true }),
    ).rejects.toThrow('owned crash');
    const operation = await db
      .getRepository(MemoryReformationExecution)
      .findOneByOrFail({ projectId: project.id });
    expect(operation.phase).toBe('prepared');
    expect(operation.acceptedEventId).toBeNull();
    expect(childKey).toBe('');
    const second = await harness(reader).service.retry(ACTOR, id, {
      mode: 'reform',
      confirmPotentialProviderCost: true,
    });
    expect(second.body.currentExecution?.operationId).toBe(operation.id);
    expect(childKey).toBe(operation.operationKey);
  });
  it.each(['reform', 'retry_rejected'] as const)(
    'canonical and different-Source alias on two DataSources share one operation/key; alias never receives IDs (%s)',
    async (mode) => {
      if (mode === 'retry_rejected') {
        parentState = 'provider_rejected';
        acknowledged = false;
      }
      const firstSource = await source();
      const otherSource = await source();
      const owner = await nominate({
        sourceRefs: [firstSource],
        contentOverride: 'same frozen body',
      });
      const alias = await nominate({
        sourceRefs: [otherSource],
        contentOverride: 'same frozen body',
      });
      await db.query(
        'UPDATE memory_nominations SET admission_proof=NULL,engine_nomination_id=NULL,engine_canonical_nomination_id=NULL,engine_job_id=NULL WHERE id=ANY($1::uuid[])',
        [[owner, alias]],
      );
      const originalAlias = await db.getRepository(MemoryNomination).findOneByOrFail({ id: alias });
      const results = await Promise.all([
        harness(db).service.retry(ACTOR, owner, {
          mode,
          confirmPotentialProviderCost: true,
        }),
        harness(reader).service.retry(ACTOR, alias, {
          mode,
          confirmPotentialProviderCost: true,
        }),
      ]);
      expect(new Set(results.map((result) => result.body.currentExecution?.operationId)).size).toBe(
        1,
      );
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
      expect(
        new Set(
          calls
            .filter((call) => call.path.endsWith('/retry'))
            .map((call) => call.headers['idempotency-key']),
        ).size,
      ).toBe(1);
      childState = 'committed';
      await collect(alias)
        .expect(201)
        .expect((response) => expect(response.body.engineMemoryIds).toEqual([]));
      const storedAlias = await db.getRepository(MemoryNomination).findOneByOrFail({ id: alias });
      expect(storedAlias.sourceRefs).toEqual(originalAlias.sourceRefs);
      expect(storedAlias.engineMemoryIds).toBeNull();
      const detail = await request(app.getHttpServer())
        .get(`/memory/nominations/${alias}`)
        .expect(200);
      expect(detail.body).toMatchObject({
        formationState: 'committed',
        engineMemoryIds: [],
        currentExecution: { phase: 'committed', child: { memoryIds: [] } },
      });
      const list = await request(app.getHttpServer())
        .get(`/memory/projects/${project.id}/nominations`)
        .expect(200);
      expect(list.body.items.find((item: { id: string }) => item.id === alias)).toMatchObject({
        formationState: 'committed',
        engineMemoryIds: [],
      });
      calls.length = 0;
      denied.add(firstSource.id);
      const hidden = await request(app.getHttpServer())
        .get(`/memory/nominations/${alias}`)
        .expect(200);
      expect(hidden.body.currentExecution).toBeUndefined();
      expect(hidden.body.engineDiagnostics?.engineReasonCode).not.toBe('child_diagnostic');
      const hiddenList = await request(app.getHttpServer())
        .get(`/memory/projects/${project.id}/nominations`)
        .expect(200);
      expect(
        hiddenList.body.items.find((item: { id: string }) => item.id === alias).engineDiagnostics
          ?.engineReasonCode,
      ).not.toBe('child_diagnostic');
      await collect(alias).expect(403);
      await db.query(`UPDATE memory_nominations SET correction_of=$2 WHERE id=$1`, [alias, owner]);
      const corrected = await reform(alias).expect(409);
      expect(corrected.body.data.currentExecution).toBeUndefined();
      expect(calls).toEqual([]);
    },
  );
  it.each([
    'unavailable',
    'partial',
    'missing_partial',
    'missing_identity',
    'empty',
    'malformed_representation',
  ])(
    'missing/incomplete body evidence stays verifying with no published candidate IDs: %s',
    async (mode) => {
      const id = await nominate();
      await reform(id).expect(202);
      childState = 'committed';
      readMode = mode;
      const pending = await collect(id).expect(202);
      expect(pending.body.currentExecution.phase).toBe('verifying');
      expect(pending.body.engineMemoryIds).toEqual([]);
      expect(pending.body.currentExecution.child.memoryIds).toEqual([]);
      readMode = 'valid';
      await collect(id).expect(201);
      expect(parentSubmits).toBe(1);
    },
  );
  it.each(['wrong_memory', 'wrong_workspace', 'cross_representation', 'mixed_invalid'])(
    'contradictory body identity stops with evidence_invalid and never publishes IDs: %s',
    async (mode) => {
      const id = await nominate();
      await reform(id).expect(202);
      childState = 'committed';
      readMode = mode;
      const result = await collect(id).expect(409);
      expect(result.body.data.hintCode).toBe('reform_evidence_invalid');
      calls.length = 0;
      await collect(id)
        .expect(409)
        .expect((response) => expect(response.body.data.hintCode).toBe('reform_evidence_invalid'));
      expect(calls).toEqual([]);
      expect(
        (await db.getRepository(MemoryNomination).findOneByOrFail({ id })).engineMemoryIds,
      ).toBeNull();
    },
  );
  it.each([
    { retry_of_nomination_id: 'foreign-parent' },
    { content_digest: 'f'.repeat(64) },
    { source_created_at: '2026-11-08T01:00:00Z' },
  ])(
    'invalid lineage/digest/timestamp is preserved as a stop without exposing foreign IDs: %j',
    async (override) => {
      const id = await nominate();
      receiptOverride = override;
      const result = await reform(id).expect(409);
      expect(result.body.data.hintCode).toBe('reform_evidence_invalid');
      expect(result.body.data.currentExecution.child).toBeNull();
      expect(result.body.data.currentExecution.acceptedEventId).toBeNull();
      calls.length = 0;
      await collect(id).expect(409);
      expect(calls).toEqual([]);
    },
  );
  it.each([
    ['provider_outcome_unknown', 202],
    ['provider_rejected', 409],
    ['no_material', 200],
  ] as const)('child terminal %s stops without a grandchild', async (state, status) => {
    const id = await nominate();
    childState = state;
    const result = await reform(id).expect(status);
    const data = result.body.data ?? result.body;
    expect(data.currentExecution.parent.formationState).toBe('unknown');
    calls.length = 0;
    await collect(id).expect(status);
    expect(calls).toEqual([]);
  });
  it.each(['unknown', 'deferred'])(
    'late ordinary parent %s cannot replace committed child or accepted diagnostics',
    async (late) => {
      const id = await nominate();
      parentState = late === 'deferred' ? 'pending' : 'provider_outcome_unknown';
      parentGate = gate();
      gates.push(parentGate);
      const old = capture(harness(reader).service.retry(ACTOR, id));
      await parentGate.entered;
      parentState = 'provider_outcome_unknown';
      await reform(id).expect(202);
      childState = 'committed';
      const committed = await collect(id).expect(201);
      parentGate.release();
      const lateResult = await old;
      expect(lateResult.error).toBeUndefined();
      expect(lateResult.result?.body.formationState).toBe('committed');
      expect(lateResult.result?.body.currentExecution?.acceptedEventId).toBe(
        committed.body.currentExecution.acceptedEventId,
      );
      const detail = await request(app.getHttpServer())
        .get(`/memory/nominations/${id}`)
        .expect(200);
      expect(detail.body).toMatchObject({
        formationState: 'committed',
        engineMemoryIds: ['mem-child'],
        engineDiagnostics: { engineReasonCode: 'child_diagnostic', requestId: 'child-request' },
      });
      expect(
        await db
          .getRepository(MemoryFormationEvent)
          .count({ where: { actionKind: 'parent_history' } }),
      ).toBe(1);
    },
  );
  it('late ordinary parent result is only history after a rejected-parent child commits', async () => {
    const id = await nominate();
    parentState = 'pending';
    parentGate = gate();
    gates.push(parentGate);
    const old = capture(harness(reader).service.retry(ACTOR, id));
    await parentGate.entered;
    parentState = 'provider_rejected';
    acknowledged = false;
    childState = 'committed';
    const committed = await retryRejected(id).expect(201);
    parentGate.release();
    const late = await old;
    expect(late.error).toBeUndefined();
    expect(late.result?.body.currentExecution?.acceptedEventId).toBe(
      committed.body.currentExecution.acceptedEventId,
    );
    expect(
      (await db.getRepository(MemoryNomination).findOneByOrFail({ id })).engineMemoryIds,
    ).toEqual(['mem-child']);
    expect(
      await db
        .getRepository(MemoryFormationEvent)
        .count({ where: { actionKind: 'parent_history' } }),
    ).toBe(1);
  });
  it('in-flight recovery scan parent cannot downgrade the accepted child', async () => {
    parentState = 'pending';
    const id = await nominate();
    parentGate = gate();
    gates.push(parentGate);
    const scan = capture(harness(reader).service.resumeProject(project, 10));
    await parentGate.entered;
    parentState = 'provider_outcome_unknown';
    await reform(id).expect(202);
    childState = 'committed';
    await collect(id).expect(201);
    parentGate.release();
    expect((await scan).error).toBeUndefined();
    expect((await db.getRepository(MemoryNomination).findOneByOrFail({ id })).formationState).toBe(
      'committed',
    );
    calls.length = 0;
    const next = await formation.resumeProject(project, 10);
    expect(next.scanned).toBe(0);
    expect(calls).toEqual([]);
  });
  it.each(['event', 'ledger'])(
    'a %s write fault atomically rolls back accepted pointer, candidate mapping and child event',
    async (fault) => {
      const id = await nominate();
      await reform(id).expect(202);
      childState = 'committed';
      const before = await db
        .getRepository(MemoryReformationExecution)
        .findOneByOrFail({ projectId: project.id });
      const eventCount = await db.getRepository(MemoryFormationEvent).count();
      await db.query(
        `CREATE FUNCTION fail_owned_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'owned injected fault'; END $$`,
      );
      await db.query(
        fault === 'event'
          ? `CREATE TRIGGER fail_owned_event BEFORE INSERT ON memory_formation_events FOR EACH ROW WHEN (NEW.action_kind='child_inspect') EXECUTE FUNCTION fail_owned_write()`
          : `CREATE TRIGGER fail_owned_ledger BEFORE UPDATE ON memory_nominations FOR EACH ROW WHEN (NEW.formation_state='committed') EXECUTE FUNCTION fail_owned_write()`,
      );
      await collect(id).expect(500);
      const after = await db
        .getRepository(MemoryReformationExecution)
        .findOneByOrFail({ id: before.id });
      expect(after.acceptedEventId).toBe(before.acceptedEventId);
      expect(after.version).toBe(before.version);
      expect(after.phase).toBe('observing');
      expect(await db.getRepository(MemoryFormationEvent).count()).toBe(eventCount);
      expect(
        (await db.getRepository(MemoryNomination).findOneByOrFail({ id })).engineMemoryIds,
      ).toBeNull();
    },
  );
  it('GET and metadata read only DB; canonical get_memory/recall enforce canonical Source after child acceptance', async () => {
    const sourceRef = await source();
    const id = await nominate({ sourceRefs: [sourceRef] });
    await reform(id).expect(202);
    childState = 'committed';
    await collect(id).expect(201);
    calls.length = 0;
    await request(app.getHttpServer()).get(`/memory/nominations/${id}`).expect(200);
    await request(app.getHttpServer())
      .get(`/memory/projects/${project.id}/nominations`)
      .expect(200);
    expect(calls).toEqual([]);
    readable = false;
    const metadata = await request(app.getHttpServer())
      .get(`/memory/nominations/${id}`)
      .expect(200);
    expect(metadata.body.projection).toBe('metadata');
    expect(
      Object.keys(metadata.body).some((key) => /engine|execution|source|content/i.test(key)),
    ).toBe(false);
    readable = true;
    expect((await recall.getMemory(ACTOR, project.id, 'mem-child')).ledgerId).toBe(id);
    const recalled = await recall.recall(ACTOR, project.id, {
      query: 'owned query',
      contextIdentity: 'owned-test',
      contextEpoch: 0,
    });
    expect(recalled.items).toHaveLength(1);
    denied.add(sourceRef.id);
    await expect(recall.getMemory(ACTOR, project.id, 'mem-child')).rejects.toMatchObject({
      status: 404,
    });
    const filtered = await recall.recall(ACTOR, project.id, {
      query: 'owned query',
      contextIdentity: 'owned-test',
      contextEpoch: 0,
    });
    expect(filtered.items).toEqual([]);
  });
  it('only original proof, durable operation or linked event prevents destructive migration down under lock', async () => {
    const id = await nominate();
    const runner = db.createQueryRunner();
    await runner.connect();
    try {
      await runner.startTransaction();
      await expect(new AddMemoryReformationExecutions1792700000000().down(runner)).rejects.toThrow(
        'refusing destructive down',
      );
      await runner.rollbackTransaction();
      await reform(id).expect(202);
      await runner.startTransaction();
      await expect(new AddMemoryReformationExecutions1792700000000().down(runner)).rejects.toThrow(
        'refusing destructive down',
      );
      await runner.rollbackTransaction();
    } finally {
      if (runner.isTransactionActive) await runner.rollbackTransaction();
      await runner.release();
    }
    const foreignKeys = await db.query(
      `SELECT conname FROM pg_constraint WHERE contype='f' AND conrelid IN ('memory_formation_events'::regclass,'memory_reformation_executions'::regclass)`,
    );
    expect(foreignKeys).toEqual([]);
  });
  it.each(['reform', 'retry_rejected'] as const)(
    'cross-project canonical collision never leaks the winning operation or creates another operation (%s)',
    async (mode) => {
      if (mode === 'retry_rejected') {
        parentState = 'provider_rejected';
        acknowledged = false;
      }
      const explicit = mode === 'reform' ? reform : retryRejected;
      const owner = await nominate();
      const first = await explicit(owner).expect(202);
      const { id: _originalId, ...otherConfiguration } = project;
      const other = await db.getRepository(MemoryProject).save({
        ...otherConfiguration,
        slug: 'other-project',
        engineCredentialRef: 'other-reference',
      });
      const nomination = await request(app.getHttpServer())
        .post(`/memory/projects/${other.id}/nominations`)
        .send({
          category: 'ruling',
          subject: 'owned',
          scope: 'test',
          rationale: 'contract fixture',
        })
        .expect(409);
      const alias = nomination.body.data.ledgerId;
      calls.length = 0;
      const result = await explicit(alias).expect(409);
      expect(result.body.data.hintCode).toBe('reform_owner_unproven');
      expect(JSON.stringify(result.body)).not.toContain(first.body.currentExecution.operationId);
      expect(result.body.data.currentExecution).toBeUndefined();
      expect(calls).toEqual([]);
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
    },
  );
  it.each(['reform', 'retry_rejected'] as const)(
    'credential rotation re-proves parent/child and reuses the original operation; a different producer is rejected without another operation (%s)',
    async (mode) => {
      if (mode === 'retry_rejected') {
        parentState = 'provider_rejected';
        acknowledged = false;
      }
      const explicit = mode === 'reform' ? reform : retryRejected;
      const id = await nominate();
      const first = await explicit(id).expect(202);
      await db.query(
        `UPDATE memory_projects SET engine_credential_ref='owned-producer-rotated' WHERE id=$1`,
        [project.id],
      );
      calls.length = 0;
      await collect(id).expect(202);
      expect(
        calls
          .filter((call) => call.path.includes('nominations/inspect'))
          .every((call) => call.headers['x-hument-credential-ref'] === 'owned-producer-rotated'),
      ).toBe(true);
      await db.query(
        `UPDATE memory_projects SET engine_credential_ref='foreign-producer' WHERE id=$1`,
        [project.id],
      );
      rejectProducer = true;
      const rejected = await collect(id).expect(503);
      expect(rejected.body.data.hintCode).toBe('config_invalid');
      expect(rejected.body.data.engineCode).toBe('scope_denied');
      expect(rejected.body.data.currentExecution.operationId).toBe(
        first.body.currentExecution.operationId,
      );
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
    },
  );
  it.each(['reform', 'retry_rejected'] as const)(
    'canonical Source mismatch and local-only external alias cannot establish an owner (%s)',
    async (mode) => {
      if (mode === 'retry_rejected') {
        parentState = 'provider_rejected';
        acknowledged = false;
      }
      const explicit = mode === 'reform' ? reform : retryRejected;
      const id = await nominate();
      sourceLocators = [{ locator: 'chamber://doc/foreign-source', state: 'unverified' }];
      const mismatch = await explicit(id).expect(409);
      expect(mismatch.body.data.reformReason).toBe('canonical_source_mismatch');
      await db.query(
        `UPDATE memory_nominations SET admission_proof=jsonb_set(admission_proof,'{wireObserved,receipt,duplicate}','true'::jsonb),engine_canonical_nomination_id=engine_nomination_id WHERE id=$1`,
        [id],
      );
      sourceLocators = [];
      const alias = await explicit(id).expect(409);
      expect(alias.body.data.reformReason).toBe('canonical_admission_unproven');
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
    },
  );
  it('committing plus memory_committed is not a committed child and does not read or publish candidates', async () => {
    const id = await nominate();
    receiptOverride = {
      job_state: 'committing',
      memory_id: 'mem-child',
      diagnostics: { outcome: 'memory_committed', mutation: { memory_ids: ['mem-child'] } },
    };
    calls.length = 0;
    const result = await reform(id).expect(202);
    expect(result.body.engineMemoryIds).toEqual([]);
    expect(result.body.currentExecution.phase).toBe('observing');
    expect(calls.some((call) => call.path === '/v1/memory/inspect')).toBe(false);
  });
  it.each([['archive'], ['credential'], ['source']] as const)(
    'valid admission receipt survives a %s change during HTTP, without publishing IDs or leaking the child',
    async (change) => {
      const ref = await source();
      const id = await nominate({ sourceRefs: [ref] });
      admissionGate = gate();
      gates.push(admissionGate);
      const waiting = capture(reform(id).then((response) => response));
      await admissionGate.entered;
      if (change === 'archive')
        await db.query(`UPDATE memory_projects SET status='archived' WHERE id=$1`, [project.id]);
      if (change === 'credential')
        await db.query(
          `UPDATE memory_projects SET engine_credential_ref='owned-producer-rotated' WHERE id=$1`,
          [project.id],
        );
      if (change === 'source') denied.add(ref.id);
      admissionGate.release();
      const returned = await waiting;
      expect(returned.result?.status).toBe(change === 'source' ? 403 : 409);
      expect(returned.result?.body.data?.currentExecution).toBeUndefined();
      const retained = await db
        .getRepository(MemoryReformationExecution)
        .findOneByOrFail({ projectId: project.id });
      expect(retained.childNominationId).toBe('nom-child');
      expect(retained.acceptedEventId).not.toBeNull();
      expect(
        (await db.getRepository(MemoryNomination).findOneByOrFail({ id })).engineMemoryIds,
      ).toBeNull();
      denied.clear();
      await db.query(`UPDATE memory_projects SET status='active' WHERE id=$1`, [project.id]);
      calls.length = 0;
      await collect(id).expect(202);
      expect(calls.some((call) => call.path === '/v1/memory/nominations/retry')).toBe(false);
    },
  );
  it.each([
    ['scope_denied', 403, undefined, 'config_invalid', 503],
    ['invalid_argument', 400, undefined, 'param_invalid', 503],
    ['conflict', 409, 'quota_exceeded', 'conflict_quota_exceeded', 409],
    ['conflict', 409, undefined, 'conflict_manual', 409],
  ] as const)(
    'Hub failure %s/%s retains safe evidence and precise action without changing the operation',
    async (code, status, cause, hint, http) => {
      const id = await nominate();
      nextFailure = { path: '/v1/memory/nominations/retry', status, code, cause, retryable: false };
      const result = await reform(id).expect(http);
      expect(result.body.data).toMatchObject({
        hintCode: hint,
        engineCode: code,
        engineDiagnostics: { requestId: 'failure-request' },
        currentExecution: { phase: 'admission_pending' },
      });
      expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
      const failure = await db.getRepository(MemoryFormationEvent).findOne({
        where: { executionId: result.body.data.currentExecution.operationId },
        order: { createdAt: 'DESC' },
      });
      expect(failure?.reasonCode).toBe(code);
      expect(failure?.diagnostics?.requestId).toBe('failure-request');
      const operation = await db
        .getRepository(MemoryReformationExecution)
        .findOneByOrFail({ projectId: project.id });
      expect(operation.acceptedEventId).toBeNull();
      expect(operation.latestAttemptEventId).toBe(failure!.id);
      calls.length = 0;
      const detail = await harness(reader).service.getNomination(ACTOR, id);
      expect(detail.hintCode).toBe(hint);
      const replay = await collect(id).expect(http);
      expect(replay.body.data.hintCode).toBe(hint);
      expect(calls).toEqual([]);
      const repaired = await reform(id).expect(202);
      expect(repaired.body.currentExecution.operationId).toBe(operation.id);
      expect(childKey).toBe(operation.operationKey);
      expect(
        (await db.getRepository(MemoryReformationExecution).findOneByOrFail({ id: operation.id }))
          .latestAttempt,
      ).toBeNull();
    },
  );
  it('known child inspection failure is not swallowed into 202', async () => {
    const id = await nominate();
    await reform(id).expect(202);
    nextFailure = {
      path: '/v1/memory/nominations/inspect',
      nominationId: 'nom-child',
      status: 409,
      code: 'conflict',
    };
    const result = await collect(id).expect(409);
    expect(result.body.data.hintCode).toBe('conflict_manual');
  });
  it('ACL revocation while child inspection is in flight preserves facts and forbids both success and error projections', async () => {
    const ref = await source();
    const id = await nominate({ sourceRefs: [ref] });
    await reform(id).expect(202);
    inspectGate = gate();
    gates.push(inspectGate);
    const waiting = capture(collect(id).then((response) => response));
    await inspectGate.entered;
    denied.add(ref.id);
    inspectGate.release();
    const returned = await waiting;
    expect(returned.result?.status).toBe(403);
    expect(returned.result?.body.data?.currentExecution).toBeUndefined();
    expect(
      await db
        .getRepository(MemoryFormationEvent)
        .count({ where: { actionKind: 'child_inspect' } }),
    ).toBe(1);
  });
  it.each(['parent_failure', 'child_failure', 'invalid_child'])(
    'post-network ACL gate also protects the %s exit',
    async (branch) => {
      const ref = await source();
      const id = await nominate({ sourceRefs: [ref] });
      await reform(id).expect(202);
      if (branch === 'invalid_child') {
        receiptOverride = { retry_of_nomination_id: 'foreign-parent' };
        inspectGate = gate();
        gates.push(inspectGate);
      } else {
        failureGate = gate();
        gates.push(failureGate);
        nextFailure = {
          path: '/v1/memory/nominations/inspect',
          nominationId: branch === 'parent_failure' ? 'nom-parent' : 'nom-child',
          status: 403,
          code: 'scope_denied',
        };
      }
      const waiting = capture(collect(id).then((response) => response));
      await (inspectGate ?? failureGate)!.entered;
      denied.add(ref.id);
      (inspectGate ?? failureGate)!.release();
      const response = (await waiting).result;
      expect(response?.status).toBe(403);
      expect(response?.body.data?.currentExecution).toBeUndefined();
    },
  );
  it('a real child inspect timeout returns same-child continue guidance, never a swallowed 202 or a new admission', async () => {
    const id = await nominate();
    await reform(id).expect(202);
    failureGate = gate();
    gates.push(failureGate);
    nextFailure = {
      path: '/v1/memory/nominations/inspect',
      nominationId: 'nom-child',
      status: 0,
      code: '',
    };
    const response = await collect(id).expect(503);
    expect(response.body.data).toMatchObject({
      reason: 'engine_timeout',
      hintCode: 'same_key_resend',
      currentExecution: { child: { nominationId: 'nom-child' } },
    });
    failureGate.release();
    expect(calls.filter((call) => call.path === '/v1/memory/nominations/retry')).toHaveLength(1);
  });
  it.each(['reform', 'retry_rejected'] as const)(
    'real PG enforces global parent/key/child uniqueness and immutable child identity (%s)',
    async (mode) => {
      if (mode === 'retry_rejected') {
        parentState = 'provider_rejected';
        acknowledged = false;
      }
      const id = await nominate();
      await request(app.getHttpServer())
        .post(`/memory/nominations/${id}/retry`)
        .send({ mode, confirmPotentialProviderCost: true })
        .expect(202);
      const repository = db.getRepository(MemoryReformationExecution);
      const operation = await repository
        .createQueryBuilder('operation')
        .addSelect(['operation.credentialRef', 'operation.admissionProof'])
        .where('operation.project_id=:project', { project: project.id })
        .getOneOrFail();
      await expect(
        repository.save({ ...operation, id: randomUUID(), operationKey: 'owned-other-key' }),
      ).rejects.toMatchObject({ code: '23505' });
      await expect(
        repository.save({
          ...operation,
          id: randomUUID(),
          canonicalParentId: 'owned-other-parent',
          operationKey: 'owned-other-key',
        }),
      ).rejects.toMatchObject({ code: '23505' });
      await expect(
        repository.save({
          ...operation,
          id: randomUUID(),
          canonicalParentId: 'owned-parent-equal-child',
          childNominationId: 'owned-parent-equal-child',
          operationKey: 'owned-third-key',
        }),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        repository.update({ id: operation.id }, { childNominationId: 'different-child' }),
      ).rejects.toMatchObject({ code: '23514' });
      await expect(
        repository.update(
          { id: operation.id },
          {
            parentSnapshot: {
              ...operation.parentSnapshot,
              formationState: mode === 'reform' ? 'rejected' : 'unknown',
            },
          },
        ),
      ).rejects.toMatchObject({ code: '23514' });
      expect(await repository.count()).toBe(1);
    },
  );
  it.each([{}, { mode: 'continue' }])(
    'public correction alias retains legacy no-body continuation even when its canonical owner has an operation: %j',
    async (body) => {
      const old = await request(app.getHttpServer())
        .post(`/memory/projects/${project.id}/nominations`)
        .send({
          category: 'ruling',
          subject: 'old',
          scope: 'test',
          rationale: 'old',
          contentOverride: 'old committed claim',
        })
        .expect(201);
      const owner = await nominate({ contentOverride: 'ordinary unknown parent' });
      await reform(owner).expect(202);
      const correction = await request(app.getHttpServer())
        .post(`/memory/projects/${project.id}/corrections`)
        .send({
          category: 'ruling',
          subject: 'replacement',
          scope: 'test',
          rationale: 'replacement',
          contentOverride: 'ordinary unknown parent',
          correctionOf: old.body.ledgerId,
        })
        .expect(202);
      calls.length = 0;
      const result = await request(app.getHttpServer())
        .post(`/memory/nominations/${correction.body.ledgerId}/retry`)
        .send(body)
        .expect(202);
      expect(result.body.currentExecution).toBeUndefined();
      expect(calls.map((call) => call.path)).toEqual(['/v1/memory/nominations']);
      calls.length = 0;
      const denied = await reform(correction.body.ledgerId).expect(409);
      expect(denied.body.data.currentExecution).toBeUndefined();
      expect(calls).toEqual([]);
    },
  );
  it('last failed child attempt remains actionable across GET/restart, while its accepted child snapshot stays intact', async () => {
    const id = await nominate();
    const first = await reform(id).expect(202);
    nextFailure = {
      path: '/v1/memory/nominations/inspect',
      nominationId: 'nom-child',
      status: 403,
      code: 'scope_denied',
    };
    await collect(id).expect(503);
    const current = await db
      .getRepository(MemoryReformationExecution)
      .findOneByOrFail({ projectId: project.id });
    expect(current.acceptedEventId).toBe(first.body.currentExecution.acceptedEventId);
    expect(current.latestAttemptEventId).not.toBe(current.acceptedEventId);
    const restarted = harness(reader);
    const detail = await restarted.service.getNomination(ACTOR, id);
    expect(detail.hintCode).toBe('config_invalid');
    expect(detail.currentExecution?.child?.nominationId).toBe('nom-child');
    const collected = await restarted.service.retry(ACTOR, id);
    expect(collected.body.hintCode).toBe('same_key_resend');
    expect(
      (await db.getRepository(MemoryReformationExecution).findOneByOrFail({ id: current.id }))
        .latestAttempt,
    ).toBeNull();
  });
  it('late failed child attempt cannot replace a newer accepted success or its durable guidance', async () => {
    const id = await nominate();
    await reform(id).expect(202);
    failureGate = gate();
    gates.push(failureGate);
    nextFailure = {
      path: '/v1/memory/nominations/inspect',
      nominationId: 'nom-child',
      status: 403,
      code: 'scope_denied',
    };
    const old = capture(collect(id).then((response) => response));
    await failureGate.entered;
    childState = 'committed';
    const accepted = await collect(id).expect(201);
    failureGate.release();
    const late = (await old).result;
    expect(late?.status).toBe(201);
    const operation = await db
      .getRepository(MemoryReformationExecution)
      .findOneByOrFail({ projectId: project.id });
    expect(operation.latestAttempt).toBeNull();
    expect(operation.latestAttemptEventId).toBe(accepted.body.currentExecution.acceptedEventId);
    expect((await harness(reader).service.getNomination(ACTOR, id)).hintCode).toBe('committed');
  });
  it('bad lineage after an accepted child keeps the original accepted-event pointer', async () => {
    const id = await nominate();
    const first = await reform(id).expect(202);
    receiptOverride = { retry_of_nomination_id: 'foreign-parent' };
    const invalid = await collect(id).expect(409);
    expect(invalid.body.data.currentExecution.acceptedEventId).toBe(
      first.body.currentExecution.acceptedEventId,
    );
    const operation = await db
      .getRepository(MemoryReformationExecution)
      .findOneByOrFail({ projectId: project.id });
    expect(operation.latestAttemptEventId).not.toBe(operation.acceptedEventId);
  });
  it.each(['reform', 'retry_rejected'] as const)(
    'a changed global Hub namespace keeps GET history but blocks empty/reform retry and scans with zero Hub calls (%s)',
    async (mode) => {
      if (mode === 'retry_rejected') {
        parentState = 'provider_rejected';
        acknowledged = false;
      }
      const explicit = mode === 'reform' ? reform : retryRejected;
      const id = await nominate();
      const original = await explicit(id).expect(202);
      const originalEngine = engine,
        originalFormation = formation,
        originalRecall = recall;
      let foreignCalls = 0;
      const foreignHub = createServer((_request, response) => {
        foreignCalls += 1;
        response.statusCode = 500;
        response.end('{}');
      });
      await new Promise<void>((resolve) => foreignHub.listen(0, '127.0.0.1', resolve));
      let changed: INestApplication | undefined;
      try {
        engine = new HumentEngine({
          baseUrl: `http://127.0.0.1:${(foreignHub.address() as AddressInfo).port}`,
          timeoutMs: 2000,
        });
        changed = await application();
        calls.length = 0;
        const read = await request(changed.getHttpServer())
          .get(`/memory/nominations/${id}`)
          .expect(200);
        expect(read.body.currentExecution.operationId).toBe(
          original.body.currentExecution.operationId,
        );
        for (const body of [{}, { mode, confirmPotentialProviderCost: true }]) {
          const blocked = await request(changed.getHttpServer())
            .post(`/memory/nominations/${id}/retry`)
            .send(body)
            .expect(503);
          expect(blocked.body.data.hintCode).toBe('config_invalid');
          expect(blocked.body.data.currentExecution.operationId).toBe(
            original.body.currentExecution.operationId,
          );
          expect(JSON.stringify(blocked.body)).not.toContain('owned-producer');
          expect(JSON.stringify(blocked.body)).not.toContain('http://');
        }
        const scan = await request(changed.getHttpServer())
          .post(`/memory/projects/${project.id}/recover`)
          .send({})
          .expect(202);
        expect(scan.body.scanned).toBe(0);
        expect(foreignCalls).toBe(0);
        expect(calls).toEqual([]);
        expect(await db.getRepository(MemoryReformationExecution).count()).toBe(1);
      } finally {
        if (changed) await changed.close();
        engine = originalEngine;
        formation = originalFormation;
        recall = originalRecall;
        await new Promise<void>((resolve) => foreignHub.close(() => resolve()));
      }
    },
  );
  it('missing durable operation during child collection returns typed 409 and never creates a replacement', async () => {
    const id = await nominate();
    const first = await reform(id).expect(202);
    inspectGate = gate();
    gates.push(inspectGate);
    const waiting = capture(collect(id).then((response) => response));
    await inspectGate.entered;
    await db
      .getRepository(MemoryReformationExecution)
      .delete({ id: first.body.currentExecution.operationId });
    inspectGate.release();
    const returned = (await waiting).result;
    expect(returned?.status).toBe(409);
    expect(returned?.body.data).toMatchObject({
      ledgerId: id,
      hintCode: 'reform_evidence_invalid',
      reformReason: 'operation_missing',
    });
    expect(returned?.body.data.currentExecution).toBeUndefined();
    expect(await db.getRepository(MemoryReformationExecution).count()).toBe(0);
    expect(calls.filter((call) => call.path.endsWith('/retry'))).toHaveLength(1);
  });

  it.each(['reform', 'retry_rejected'] as const)(
    'portable automcp discovery/tools-call and real SDK first admission (%s)',
    async (mode) => {
      if (mode === 'retry_rejected') {
        parentState = 'provider_rejected';
        acknowledged = false;
      }
      const id = await nominate();
      await db.query(
        'UPDATE memory_nominations SET admission_proof=NULL,engine_nomination_id=NULL,engine_canonical_nomination_id=NULL,engine_job_id=NULL WHERE id=$1',
        [id],
      );
      const baseUrl = await app.getUrl();
      const operations = await new OpenApiParser(`${baseUrl}/openapi.json`).parse();
      const mappings = new ToolMapper().mapAll(operations);
      const memory = mappings.filter((mapping: { tool: { name: string } }) =>
        mapping.tool.name.startsWith('memory_controller_'),
      );
      // Enumerate the portable OpenAPI surface independently of any publication profile.
      // A missing operation must not be masked by another operation taking its place.
      const expectedTools = [
        'create_project',
        'list_projects',
        'get_project',
        'update_project',
        'get_usage_summary',
        'get_usage_trace',
        'nominate',
        'list_nominations',
        'get_nomination',
        'retry_nomination',
        'recover_project',
        'recall',
        'correct',
        'get_memory',
        'get_graph_view',
        'get_group_directory',
        'get_group_view',
        'get_memory_view',
        'get_memory_view_history',
        'get_memory_view_representation',
        'get_memory_relations',
      ]
        .map((name) => 'memory_controller_' + name)
        .sort();
      expect(memory.map(({ tool }: { tool: { name: string } }) => tool.name).sort()).toEqual(
        expectedTools,
      );
      const retry = memory.find(
        (mapping: { tool: { name: string } }) =>
          mapping.tool.name === 'memory_controller_retry_nomination',
      );
      expect(retry.tool.inputSchema.properties.mode.enum).toEqual([
        'continue',
        'reform',
        'retry_rejected',
      ]);
      expect(retry.tool.inputSchema.properties).toHaveProperty('confirmPotentialProviderCost');
      const mcp = new McpServer(express().use(express.json()), 0, new HttpProxy(baseUrl));
      mcp.registerTools(memory);
      const url = await mcp.start();
      try {
        calls.length = 0;
        const listed = await request(url)
          .post('/mcp')
          .send({ jsonrpc: '2.0', id: 10, method: 'tools/list', params: {} })
          .expect(200);
        const names = listed.body.result.tools.map(({ name }: { name: string }) => name);
        expect(names.sort()).toEqual(expectedTools);
        // Exercise the group path parameters through the actual HTTP proxy. The
        // view-layer authorization and engine contract live in memory.e2e-spec.
        for (const [name, args, expected] of [
          ['get_group_directory', { id: project.id }, { groupIds: ['test-group'] }],
          [
            'get_group_view',
            { id: project.id, groupId: 'test-group' },
            { groupId: 'test-group', visibleMemberCount: 1 },
          ],
        ] as const) {
          const response = await request(url)
            .post('/mcp')
            .set('Mcp-Content-Format', 'structured')
            .send({
              jsonrpc: '2.0',
              id: 11,
              method: 'tools/call',
              params: { name: 'memory_controller_' + name, arguments: args },
            })
            .expect(200);
          expect(response.body.result.isError).not.toBe(true);
          expect(response.body.result.structuredContent).toMatchObject(expected);
        }
        let sdkProof: {
          sdkRan: boolean;
          version?: string;
          toolCount?: number;
          operationId?: string;
          child?: string;
          isError?: boolean;
        } = { sdkRan: false };
        const sdkRoot = process.env.MEMORY_REFORM_SDK_ROOT;
        if (sdkRoot) {
          // Explicit configuration is required; a configured but missing/incompatible SDK fails this gate.
          const sdkScript = `
          import {pathToFileURL} from 'node:url'; import {resolve} from 'node:path'; import {readFile} from 'node:fs/promises';
          const root=process.argv[3];
          const {Client}=await import(pathToFileURL(resolve(root,'client/index.js')).href);
          const {StreamableHTTPClientTransport}=await import(pathToFileURL(resolve(root,'client/streamableHttp.js')).href);
          const version=JSON.parse(await readFile(resolve(root,'../../package.json'),'utf8')).version;
          const client=new Client({name:'owned-reformation-fixture',version:'1'},{capabilities:{}});
          await client.connect(new StreamableHTTPClientTransport(new URL(process.argv[1]+'/mcp'),{requestInit:{headers:{'Mcp-Content-Format':'structured'}}}));
          const listed=await client.listTools();
          const result=await client.callTool({name:'memory_controller_retry_nomination',arguments:{id:process.argv[2],mode:process.argv[4],confirmPotentialProviderCost:true}});
          const body=result.structuredContent??JSON.parse(result.content.find(item=>item.type==='text').text);
          console.log(JSON.stringify({sdkRan:true,version,toolCount:listed.tools.length,isError:result.isError??false,child:body.currentExecution.child.nominationId,operationId:body.currentExecution.operationId}));
          await client.close();
        `;
          const sdk = await promisify(execFile)(process.execPath, [
            '--input-type=module',
            '-e',
            sdkScript,
            url,
            id,
            sdkRoot,
            mode,
          ]);
          sdkProof = JSON.parse(sdk.stdout);
          expect(sdkProof).toMatchObject({
            sdkRan: true,
            toolCount: expectedTools.length,
            isError: false,
            child: 'nom-child',
          });
          expect(calls.some((call) => call.path === '/v1/memory/nominations/retry')).toBe(true);
        }
        const result = await request(url)
          .post('/mcp')
          .set('Mcp-Content-Format', 'structured')
          .send({
            jsonrpc: '2.0',
            id: 1,
            method: 'tools/call',
            params: {
              name: retry.tool.name,
              arguments: { id, mode, confirmPotentialProviderCost: true },
            },
          })
          .expect(200);
        expect(result.body.result.isError).not.toBe(true);
        const current = result.body.result.structuredContent.currentExecution;
        expect(current.child.retryOfNominationId).toBe('nom-parent');
        expect(calls.filter((call) => call.path === '/v1/memory/nominations/retry')).toHaveLength(
          1,
        );
        if (sdkProof.sdkRan) expect(sdkProof.operationId).toBe(current.operationId);
        expect(calls.filter((call) => !!call.body.idempotency_key)).toHaveLength(1);
        const migrations = await db.query(`SELECT count(*)::int AS count FROM migrations`);
        evidence(mode === 'reform' ? 'mcp-sdk-wire.json' : 'mcp-sdk-retry-rejected-wire.json', {
          requestedMode: mode,
          modeEnum: retry.tool.inputSchema.properties.mode.enum,
          sdk: sdkProof,
          memoryToolCount: memory.length,
          legacyOriginalIdsNull: true,
          originalKeyLookupCount: calls.filter((call) => !!call.body.idempotency_key).length,
          providerCalls: 0,
          pg: { database: DATABASE, synchronize: false, migrations: migrations[0].count },
          currentExecution: current,
          wire: calls.map((call) => ({
            path: call.path,
            body: call.body.expected_payload
              ? Object.fromEntries(
                  Object.entries(call.body).filter(([key]) => key !== 'expected_payload'),
                )
              : call.body,
            ...(call.body.expected_payload
              ? {
                  expectedPayloadFields: Object.keys(call.body.expected_payload as object),
                  expectedPayloadMatchesFrozen: true,
                }
              : {}),
            idempotencyKey: call.headers['idempotency-key'] ?? null,
            producerRefMatchesExpected:
              call.headers['x-hument-credential-ref'] === 'owned-producer',
          })),
        });
      } finally {
        await mcp.stop();
      }
    },
  );
});
