/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有附件
 * [代码职责] 人类会话附件与已连接设备的独立上传下载入口。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §3.6、§5.2、§12.4
 * [关键不变量] 拒绝 Agent 和混合凭证。设备在解析上传前认证。二进制响应禁公共缓存、禁 MIME 嗅探。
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
  Get,
  Header,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UnauthorizedException,
  UploadedFile,
  UseGuards,
  UseInterceptors,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { ApiExcludeController } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import {
  attachmentSchema,
  MAX_ATTACHMENT_BYTES,
  targetSchema,
} from '@agent-chamber/remote-protocol';
import type { Request, Response } from 'express';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { Public } from '../../common/decorators/public.decorator';
import { SkipTransform } from '../../common/decorators/skip-transform.decorator';
import { ATTACHMENT_FALLBACK_MIME, isInlineImageMime } from '../attachments/attachment.constants';
import { buildThumbnailFilename, encodeFilenameStar } from '../attachments/filename-sanitize';
import { RemoteAccessService } from './remote-access.service';
import { RemoteAttachmentsService, type RemoteUpload } from './remote-attachments.service';
import { parse, RemoteHumanGuard, secureTransport } from './remote.controller';
import { MulterLimitErrorInterceptor } from '../attachments/multer-error.interceptor';
import type { Lease } from './remote.store';

type DeviceRequest = Request & { remoteDevice: Lease };
const fileUpload = FileInterceptor('file', {
  // Busboy raises the limit event on equality. The protocol accepts exactly 10 MiB.
  limits: { fileSize: MAX_ATTACHMENT_BYTES + 1, files: 1, fields: 2, fieldSize: 8192 },
});

@Injectable()
export class RemoteDeviceGuard implements CanActivate {
  constructor(private readonly access: RemoteAccessService) {}
  async canActivate(context: ExecutionContext) {
    const req = context.switchToHttp().getRequest<DeviceRequest>();
    const token = /^Bearer (rh1_[A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '')?.[1];
    if (!token || !secureTransport(req) || req.headers.origin || req.headers['x-api-key'])
      throw new UnauthorizedException('Device credential required');
    req.remoteDevice = await this.access.authenticate(token, true);
    return true;
  }
}

function binary(
  res: Response,
  { descriptor, stream }: Awaited<ReturnType<RemoteAttachmentsService['read']>>,
  thumbnail = false,
) {
  const mime = thumbnail ? 'image/webp' : (descriptor.mime ?? ATTACHMENT_FALLBACK_MIME);
  const inline = isInlineImageMime(mime);
  const name = thumbnail ? buildThumbnailFilename(descriptor.name) : descriptor.name;
  res.setHeader('Cache-Control', 'private, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'sandbox');
  res.setHeader(
    'Content-Disposition',
    `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeFilenameStar(name)}`,
  );
  return new StreamableFile(stream, {
    type: inline ? mime : ATTACHMENT_FALLBACK_MIME,
    length: thumbnail ? undefined : descriptor.size,
  });
}

@ApiExcludeController()
@UseGuards(RemoteHumanGuard)
@Controller('remote/sessions/:id/attachments')
export class RemoteAttachmentsController {
  constructor(private readonly media: RemoteAttachmentsService) {}

  @Post()
  @Throttle({ default: { limit: 60, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(MulterLimitErrorInterceptor, fileUpload)
  upload(
    @CurrentUser('userId') ownerId: string,
    @Param('id', ParseUUIDPipe) sessionId: string,
    @Body() body: unknown,
    @UploadedFile() file: RemoteUpload,
  ) {
    if (body && Object.keys(body).length) throw new BadRequestException('Unexpected form field');
    return this.media.upload({ ownerId, sessionId }, file);
  }

  @Get(':attachmentId/content')
  @SkipTransform()
  async content(
    @CurrentUser('userId') ownerId: string,
    @Param('id', ParseUUIDPipe) sessionId: string,
    @Param('attachmentId', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return binary(res, await this.media.read({ ownerId, sessionId }, id));
  }

  @Get(':attachmentId/thumbnail')
  @SkipTransform()
  async thumbnail(
    @CurrentUser('userId') ownerId: string,
    @Param('id', ParseUUIDPipe) sessionId: string,
    @Param('attachmentId', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return binary(res, await this.media.read({ ownerId, sessionId }, id, true), true);
  }
}

/** Bypass only the platform JWT/API-key guard. Dedicated device credentials are mandatory. */
@ApiExcludeController()
@UseGuards(RemoteDeviceGuard)
@Controller('remote/device/attachments')
export class RemoteDeviceAttachmentsController {
  constructor(private readonly media: RemoteAttachmentsService) {}

  @Public()
  @Post()
  @Throttle({ default: { limit: 120, ttl: 60_000 } })
  @Header('Cache-Control', 'no-store')
  @UseInterceptors(MulterLimitErrorInterceptor, fileUpload)
  upload(
    @Req() req: DeviceRequest,
    @Body() body: { target?: unknown; attachmentId?: unknown },
    @UploadedFile() file: RemoteUpload,
  ) {
    if (!body || typeof body.target !== 'string' || Object.keys(body).length !== 2)
      throw new BadRequestException('Invalid remote upload');
    let raw: unknown;
    try {
      raw = JSON.parse(body.target);
    } catch {
      throw new BadRequestException('Invalid remote target');
    }
    const target = parse(targetSchema, raw);
    const attachmentId = parse(attachmentSchema.shape.id, body.attachmentId);
    return this.media.upload({ ...req.remoteDevice, target, attachmentId }, file);
  }

  @Public()
  @Get(':attachmentId/content')
  @SkipTransform()
  async content(
    @Req() req: DeviceRequest,
    @Param('attachmentId', ParseUUIDPipe) id: string,
    @Query('commandId', ParseUUIDPipe) commandId: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return binary(res, await this.media.read({ ...req.remoteDevice, commandId }, id));
  }
}
