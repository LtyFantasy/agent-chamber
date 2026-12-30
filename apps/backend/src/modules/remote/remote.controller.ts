/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 仅人类 JWT 的 Remote REST、私有 SSE，以及独立设备授权入口。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4、§12.9、§12.18、§12.20、§12.29、§12.31、§12.34、§12.40、§12.43、§12.45、§12.46、§12.47
 * [关键不变量] 拒绝 Agent 及混合凭据，禁止令牌出现在 URL，设备 API 不进入公开 OpenAPI/MCP。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import {
  BadRequestException,
  Body,
  Controller,
  ForbiddenException,
  Get,
  Header,
  Headers,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UseGuards,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  authorizationClaimSchema,
  authorizationDecisionSchema,
  authorizationPollSchema,
  authorizationPreviewSchema,
  authorizationStartSchema,
  authorizationStatusSchema,
  commandRequestSchema,
  discoveryPolicySchema,
  renameEndpointSchema,
} from '@agent-chamber/remote-protocol';
import type { Request, Response } from 'express';
import { deviceProof, enrollmentKey } from './remote-identity';
import { readFileSync } from 'node:fs';
import type { IncomingMessage } from 'node:http';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { SkipTransform } from '../../common/decorators/skip-transform.decorator';
import { actorTracker } from '../../common/utils/throttler-trackers';
import { RemoteAuthorizationsService } from './remote-authorizations.service';
import { RemoteAccessService } from './remote-access.service';
import { RemoteDeviceStatusService } from './remote-device-status.service';
import { RemoteSignals } from './remote.signals';
import { RemoteCommandsService } from './remote-commands.service';
import { RemoteSessionsService } from './remote-sessions.service';

/** Linux Docker DNAT presents the host as the bridge gateway. Only the stock
 * loopback publication opts in. Refuse missing, ambiguous or non-bridge routes. */
export function composeGateway(bind: string | undefined, table: () => string): string | undefined {
  if (bind !== '127.0.0.1') return;
  try {
    // /proc/net/route stores IPv4 octets in little-endian order on supported hosts.
    const defaults = table()
      .trim()
      .split('\n')
      .map((line) => line.trim().split(/\s+/))
      .filter((fields) => fields[1] === '00000000' && fields[7] === '00000000');
    if (defaults.length !== 1) return;
    const [iface, , hex, flags] = defaults[0];
    if (
      !/^eth\d+$/.test(iface) ||
      !/^[\da-f]{8}$/i.test(hex) ||
      (Number.parseInt(flags, 16) & 3) !== 3
    )
      return;
    const [a, b, c, d] = Buffer.from(hex, 'hex').reverse();
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))
      return [a, b, c, d].join('.');
  } catch {
    // An unavailable routing table must not expand the trusted set.
  }
}

const dockerHost =
  process.platform === 'linux'
    ? composeGateway(process.env.CHAMBER_REMOTE_COMPOSE_BIND, () =>
        readFileSync('/proc/net/route', 'utf8'),
      )
    : undefined;

/** TLS, native loopback or a single local Docker hop. Both HTTP and WS use this check. */
export function secureTransport(req: IncomingMessage, gateway = dockerHost): boolean {
  if ('encrypted' in req.socket && req.socket.encrypted) return true;
  const address = req.socket.remoteAddress?.replace(/^::ffff:/, '');
  const scheme = req.headers['x-forwarded-proto'];
  if (address === '127.0.0.1' || address === '::1') return !scheme || scheme === 'https';
  if (!gateway || address !== gateway) return false;
  // The host's TLS proxy must overwrite the scheme. Plain HTTP is local development only.
  if (scheme === 'https') return true;
  return (
    scheme === undefined &&
    req.headers.forwarded === undefined &&
    req.headers['x-forwarded-for'] === undefined &&
    req.headers['x-forwarded-host'] === undefined &&
    /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d{1,5})?$/i.test(req.headers.host ?? '')
  );
}

@Injectable()
export class RemoteHumanGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest<Request & { user?: { userId: string } }>();
    if (
      !secureTransport(req) ||
      req.headers['x-api-key'] ||
      !req.user?.userId ||
      !/^Bearer /i.test(req.headers.authorization ?? '')
    ) {
      throw new ForbiddenException('Human login required');
    }
    return true;
  }
}

/** PostgreSQL JSONB/text rejects escaped NULs and unpaired surrogate code points. */
export function validText(value: unknown): boolean {
  if (typeof value === 'string') return !/[\u0000\ud800-\udfff]/u.test(value);
  return !value || typeof value !== 'object' || Object.values(value).every(validText);
}

/** Reuse the shared strict schemas without reflecting input (including secrets) in errors. */
export function parse<T>(
  schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } },
  value: unknown,
): T {
  const result = schema.safeParse(value);
  if (!result.success || !validText(result.data))
    throw new BadRequestException('Invalid remote request');
  return result.data;
}

// v1 browsers strictly parse exclusions. Only filter the response, never the persisted grant.
function legacyDiscovery(discovery: { excludedHarnesses: string[] } | undefined, aware?: string) {
  if (discovery && aware !== '1')
    discovery.excludedHarnesses = discovery.excludedHarnesses.filter((h) => h !== 'antigravity');
}

function emptyBody(body: unknown): void {
  if (
    body !== undefined &&
    (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length)
  ) {
    throw new BadRequestException('Expected an empty request');
  }
}

/** Enrollment uses body secrets and optional proof of the proposed key. Never accept an
 * ambient browser session, an Agent key or an existing device bearer as approval. */
function requireUnpairedDevice(req: Request): void {
  if (
    !secureTransport(req) ||
    req.headers.origin !== undefined ||
    req.headers['x-api-key'] !== undefined ||
    req.headers.authorization !== undefined ||
    req.url.includes('?')
  ) {
    throw new ForbiddenException('Use device authorization only');
  }
}

@ApiExcludeController()
@Controller('remote/authorizations')
export class RemoteAuthorizationsController {
  constructor(private readonly authorizations: RemoteAuthorizationsService) {}

  @Public()
  @Post('start')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  start(@Req() req: Request, @Body() body: unknown) {
    requireUnpairedDevice(req);
    return this.authorizations.start(
      parse(authorizationStartSchema, body),
      req.headers['x-chamber-dsh'] === '1',
      req.headers['x-chamber-claude'] === '1',
      enrollmentKey(req.headers['x-chamber-identity']),
      req.headers['x-chamber-antigravity'] === '1',
    );
  }

  @Post('preview')
  @UseGuards(RemoteHumanGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({
    default: { limit: 30, ttl: 60_000 },
    actor: { limit: 10, ttl: 60_000, getTracker: actorTracker },
  })
  async preview(
    @Body() body: unknown,
    @CurrentUser('userId') ownerId: string,
    @Query('recovery') recovery?: string,
    @Headers('x-chamber-antigravity') antigravity?: string,
  ) {
    const locator = parse(authorizationPreviewSchema, body);
    const preview =
      recovery === '1'
        ? await this.authorizations.preview(locator, ownerId)
        : await this.authorizations.preview(locator);
    legacyDiscovery(preview.discovery, antigravity);
    return preview;
  }

  @Post('decide')
  @UseGuards(RemoteHumanGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({
    default: { limit: 30, ttl: 60_000 },
    actor: { limit: 10, ttl: 60_000, getTracker: actorTracker },
  })
  decide(@CurrentUser('userId') ownerId: string, @Body() body: unknown, @Req() req: Request) {
    return this.authorizations.decide(
      ownerId,
      parse(authorizationDecisionSchema, body),
      req.query.claude === '1' || req.headers['x-chamber-claude'] === '1',
      req.headers['x-chamber-antigravity'] === '1',
    );
  }

  // The owner may follow a pending claim every three seconds without using the short-code budget.
  @Post('status')
  @UseGuards(RemoteHumanGuard)
  @Header('Cache-Control', 'no-store')
  @Throttle({
    default: { limit: 240, ttl: 60_000 },
    actor: { limit: 60, ttl: 60_000, getTracker: actorTracker },
  })
  status(@CurrentUser('userId') ownerId: string, @Body() body: unknown) {
    return this.authorizations.status(ownerId, parse(authorizationStatusSchema, body).requestId);
  }

  // One polling Connector sends ~20 requests/minute. Allow multiple devices on one network.
  @Public()
  @Post('poll')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 240, ttl: 60_000 } })
  poll(@Req() req: Request, @Body() body: unknown) {
    requireUnpairedDevice(req);
    return this.authorizations.poll(parse(authorizationPollSchema, body).deviceCode);
  }

  @Public()
  @Post('claim')
  @Header('Cache-Control', 'no-store')
  @Throttle({ default: { limit: 30, ttl: 60_000 } })
  claim(@Req() req: Request, @Body() body: unknown) {
    requireUnpairedDevice(req);
    return this.authorizations.claim(
      parse(authorizationClaimSchema, body),
      deviceProof(req.headers),
    );
  }
}

@ApiExcludeController()
@UseGuards(RemoteHumanGuard)
@Controller('remote')
export class RemoteController {
  constructor(
    private readonly devices: RemoteDeviceStatusService,
    private readonly access: RemoteAccessService,
    private readonly signals: RemoteSignals,
    private readonly sessions: RemoteSessionsService,
    private readonly commands: RemoteCommandsService,
  ) {}

  @Get('endpoints')
  @Header('Cache-Control', 'no-store')
  async endpoints(
    @CurrentUser('userId') userId: string,
    @Headers('x-chamber-antigravity') antigravity?: string,
    @Headers('x-chamber-antigravity-input') input?: string,
    @Headers('x-chamber-antigravity-creation') creation?: string,
  ) {
    const endpoints = await this.access.endpoints(
      userId,
      antigravity === '1' && input === '1' && creation === '1',
    );
    for (const endpoint of endpoints) legacyDiscovery(endpoint.discovery, antigravity);
    return endpoints;
  }

  @Get('endpoints/:id/status')
  @Header('Cache-Control', 'no-store')
  deviceStatus(@CurrentUser('userId') ownerId: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.devices.read({ ownerId }, id.toLowerCase());
  }

  @Put('endpoints/:id/name')
  rename(
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.access.rename(userId, id.toLowerCase(), parse(renameEndpointSchema, body));
  }

  @Put('endpoints/:id/discovery')
  configure(
    @Req() req: Request,
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.access.configure(
      userId,
      id.toLowerCase(),
      parse(discoveryPolicySchema, body),
      req.query.claude === '1' || req.headers['x-chamber-claude'] === '1',
      req.headers['x-chamber-antigravity'] === '1',
    );
  }

  @Post('endpoints/:id/revoke')
  revoke(
    @CurrentUser('userId') userId: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    emptyBody(body);
    return this.access.revoke(userId, id.toLowerCase());
  }

  @Post('revoke-all')
  revokeAll(@CurrentUser('userId') userId: string, @Body() body: unknown) {
    emptyBody(body);
    return this.access.revoke(userId);
  }

  @Get('events')
  @SkipTransform()
  events(
    @CurrentUser('userId') userId: string,
    @Headers('authorization') authorization: string,
    @Res() res: Response,
  ) {
    this.signals.subscribe(userId, authorization, res);
  }

  @Get('sessions')
  @Header('Cache-Control', 'no-store')
  list(
    @CurrentUser('userId') owner: string,
    @Headers('x-chamber-offline') offline?: string,
    @Headers('x-chamber-session-tools') tools?: string,
    @Headers('x-chamber-antigravity-input') input?: string,
    @Query('recovery') recovery?: string,
  ) {
    return this.sessions.list(
      owner,
      offline === '1',
      tools === '1',
      recovery === '1',
      input === '1',
    );
  }

  @Get('sessions/:id/snapshot')
  @Header('Cache-Control', 'no-store')
  snapshot(
    @CurrentUser('userId') owner: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Query('cursor', new ParseUUIDPipe({ optional: true })) cursor?: string,
    @Headers('x-chamber-offline') offline?: string,
    @Headers('x-chamber-session-tools') tools?: string,
    @Headers('x-chamber-antigravity-input') input?: string,
    @Query('recovery') recovery?: string,
  ) {
    return this.sessions.snapshot(
      owner,
      id,
      cursor,
      offline === '1',
      tools === '1',
      recovery === '1',
      input === '1',
    );
  }

  @Post('sessions/:id/clear')
  clear(
    @CurrentUser('userId') owner: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    emptyBody(body);
    return this.sessions.clear(owner, id);
  }

  @Post('endpoints/:id/commands')
  @Header('Cache-Control', 'no-store')
  submit(
    @CurrentUser('userId') owner: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
    @Headers('x-chamber-offline') offline?: string,
    @Headers('x-chamber-session-tools') tools?: string,
    @Headers('x-chamber-antigravity-input') input?: string,
    @Headers('x-chamber-antigravity-creation') creation?: string,
    @Headers('x-chamber-antigravity') antigravity?: string,
  ) {
    const request = parse(commandRequestSchema, body);
    if ((request.action.kind === 'rename' || request.action.kind === 'goal') && tools !== '1')
      throw new BadRequestException('Native session tools not negotiated');
    return this.commands.submit(
      owner,
      id.toLowerCase(),
      request,
      offline === '1',
      input === '1',
      antigravity === '1' && creation === '1',
    );
  }

  @Get('commands/:id')
  @Header('Cache-Control', 'no-store')
  result(
    @CurrentUser('userId') owner: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Headers('x-chamber-offline') offline?: string,
  ) {
    return this.commands.result(owner, id, offline === '1');
  }
}
