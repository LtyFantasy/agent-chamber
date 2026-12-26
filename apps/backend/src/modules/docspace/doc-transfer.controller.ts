/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 统一 ZIP 的 REST 作业控制与文件传输。
 * [代码职责] JWT/API key鉴权；导出read精确豁免；原始分片和授权ZIP流。
 * [权威文档] 线上 Agent Chamber plans/docspace-unified-zip.md §3；docs/api-definition.md §2.1/§16。
 * [关键不变量] 原始二进制不进入MCP文本；import重试永不获read豁免；每次service重验当前权限。
 *   P0 21a36d68：与附件共用 StreamableFile 管线，断流不可二次写头。见 docs/spec.md §4.1。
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
  HttpCode,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import { ApiConsumes, ApiExcludeEndpoint, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Request, Response } from 'express';
import { SkipTransform } from '../../common/decorators/skip-transform.decorator';
import { CurrentActor } from '../../common/decorators/current-actor.decorator';
import { AgentScope } from '../../common/decorators/agent-scope.decorator';
import { UnifiedActor } from '../../common/types/actor.types';
import { JwtOrApiKeyGuard } from '../../common/guards/jwt-or-api-key.guard';
import {
  CreateDocExportDto,
  CreateDocImportDto,
  ConfirmDocTransferDto,
  QueryDocTransferItemsDto,
} from './dto/doc-transfer.dto';
import { DocTransferService } from './transfer/doc-transfer.service';

@ApiTags('DocSpaceTransfers')
@Controller('doc-spaces/:spaceId/transfers')
@UseGuards(JwtOrApiKeyGuard)
export class DocTransferController {
  constructor(private readonly transfers: DocTransferService) {}

  /** Start a durable read delivery; no source business resources are mutated. */
  @Post('exports')
  @HttpCode(202)
  @ApiOperation({
    summary:
      'Create/replay a ZIP export job; poll status and download via authenticated REST to a file',
  })
  @AgentScope('read')
  async createExport(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Body() dto: CreateDocExportDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.createExport(spaceId, actor, dto.clientRequestId);
  }

  /** Allocate an upload without target resource writes. */
  @Post('imports')
  @HttpCode(202)
  @ApiOperation({
    summary: 'Create/replay ZIP or legacy JSON upload; send sequential raw parts using REST',
  })
  async createImport(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Body() dto: CreateDocImportDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.createImport(spaceId, actor, dto);
  }

  /** Real IncomingMessage Readable; deliberately omitted from generated text-only MCP tools. */
  @Put(':jobId/parts/:partIndex')
  @ApiExcludeEndpoint()
  @ApiConsumes('application/octet-stream')
  async uploadPart(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('jobId', ParseUUIDPipe) id: string,
    @Param('partIndex', ParseIntPipe) index: number,
    @Req() request: Request,
    @CurrentActor() actor: UnifiedActor,
  ) {
    if (
      index < 0 ||
      request.headers['content-type']?.split(';')[0].trim().toLowerCase() !==
        'application/octet-stream'
    )
      throw new BadRequestException(
        'Use a nonnegative sequential partIndex and application/octet-stream',
      );
    return this.transfers.uploadPart(spaceId, id, index, actor, request);
  }

  /** Worker assembles only registered parts and computes the authoritative preview. */
  @Post(':jobId/upload-complete')
  @HttpCode(202)
  async completeUpload(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('jobId', ParseUUIDPipe) id: string,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.completeUpload(spaceId, id, actor);
  }

  /** Recent own jobs restore progress after dialog close/reload. */
  @Get()
  async recent(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.recent(spaceId, actor);
  }

  /** Only bounded status metadata is returned. */
  @Get(':jobId')
  async status(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('jobId', ParseUUIDPipe) id: string,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.status(spaceId, id, actor);
  }

  /** Per-item outcomes are paginated, with no file handles/bodies. */
  @Get(':jobId/items')
  async items(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('jobId', ParseUUIDPipe) id: string,
    @Query() query: QueryDocTransferItemsDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.items(spaceId, id, actor, query);
  }

  /** Freeze overwrite false by default, with independent creator-equivalent gate for true. */
  @Post(':jobId/confirm')
  @HttpCode(202)
  async confirm(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('jobId', ParseUUIDPipe) id: string,
    @Body() dto: ConfirmDocTransferDto,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.confirm(spaceId, id, actor, dto.overwriteSpaceMeta ?? false);
  }

  /** Import recovery retains write scope and successful receipts. */
  @Post('imports/:jobId/retry')
  @HttpCode(202)
  async retryImport(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('jobId', ParseUUIDPipe) id: string,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.retry(spaceId, id, 'import', actor);
  }

  /** Separate read delivery recovery; never share this exemption with import retry. */
  @Post('exports/:jobId/retry')
  @HttpCode(202)
  @AgentScope('read')
  async retryExport(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('jobId', ParseUUIDPipe) id: string,
    @CurrentActor() actor: UnifiedActor,
  ) {
    return this.transfers.retry(spaceId, id, 'export', actor);
  }

  /** Authenticated streaming download, excluded from OpenAPI→text MCP generation like attachment content. */
  @Get(':jobId/content')
  @SkipTransform()
  @ApiExcludeEndpoint()
  async content(
    @Param('spaceId', ParseUUIDPipe) spaceId: string,
    @Param('jobId', ParseUUIDPipe) id: string,
    @CurrentActor() actor: UnifiedActor,
    @Res({ passthrough: true }) response: Response,
  ) {
    const file = await this.transfers.content(spaceId, id, actor);
    response.setHeader('Cache-Control', 'private, no-store');
    return new StreamableFile(file.stream, {
      type: 'application/zip',
      length: file.sizeBytes,
      disposition: `attachment; filename="${file.fileName}"`,
    });
  }
}
