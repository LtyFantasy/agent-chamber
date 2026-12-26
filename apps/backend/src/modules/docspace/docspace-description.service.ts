/**
 * AGENT-CODE-HOOK | 修改本文件前必读
 * [功能概念] PATCH /doc-spaces/:id/description，Agent 仅写空间图例。
 * [代码职责] 同事务锁空间、复核 write、回放、比对、保存与记录快照。
 * [权威文档] 线上 docs/api-definition.md §16.4、§16.8
 * [关键不变量] 撤权后不得回放，全文含清空必带 hash，片段逐字且唯一，未暴露结构字段。
 * [关联代码] docspace.controller.ts、docspace.service.ts、common/policies/doc-space.policy.ts
 * [铁律关联] #17 #20 #21 #22 #23
 * [修改检查] □ 复验真实 PG 下的并发、幂等与权限边界，更新工具与接口说明
 */
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { DataSource, EntityManager } from 'typeorm';
import {
  DOC_SPACE_DESCRIPTION_MAX_LENGTH,
  ErrorCode,
  type DocSpaceDescriptionPatchResult,
} from '@agent-chamber/shared';
import { PermissionService } from '../../common/services/permission.service';
import {
  buildIdempotencyContext,
  insertIdempotencyInTx,
  tryIdempotentReplay,
} from '../../common/services/idempotency.helper';
import { UnifiedActor } from '../../common/types/actor.types';
import { computeDescriptionHash } from '../../common/utils/description-hash';
import { DocSpace } from '../../database/entities/doc-space.entity';
import { IdempotencyRecord } from '../../database/entities/idempotency-record.entity';
import { PatchDocSpaceDescriptionDto } from './dto/patch-doc-space-description.dto';

@Injectable()
export class DocSpaceDescriptionService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly permissions: PermissionService,
  ) {}

  /** 先校验操作模式，禁止把结构字段或任意请求字段合并进实体。 */
  async patch(
    id: string,
    dto: PatchDocSpaceDescriptionDto,
    actor: UnifiedActor,
  ): Promise<DocSpaceDescriptionPatchResult> {
    const { description, oldString, newString, expectedDescriptionHash } = dto;
    if (
      description !== undefined
        ? !expectedDescriptionHash || oldString !== undefined || newString !== undefined
        : !oldString || typeof newString !== 'string'
    ) {
      throw new BadRequestException({
        message: 'Provide either description + expectedDescriptionHash or oldString + newString',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    // entity_type 限 20 字符；明确指纹字段顺序，避免重试时 JSON 键顺序影响结果。
    const idem = buildIdempotencyContext('docspace_description', actor, dto.clientRequestId, {
      spaceId: id,
      description,
      oldString,
      newString,
      expectedDescriptionHash,
    });
    const replay = async (manager: EntityManager) =>
      idem
        ? tryIdempotentReplay<DocSpaceDescriptionPatchResult>(
            manager.getRepository(IdempotencyRecord),
            idem,
          )
        : null;
    try {
      return await this.dataSource.transaction(async (manager) => {
        const space = await this.lockWritableSpace(manager, id, actor);
        const snapshot = await replay(manager);
        if (snapshot) return { ...snapshot, idempotentReplay: true as const };

        const currentDescriptionHash = computeDescriptionHash(space.description);
        if (
          expectedDescriptionHash !== undefined &&
          expectedDescriptionHash !== currentDescriptionHash
        ) {
          throw new ConflictException({
            message: 'Space description changed. Re-read get_docs_overview before retrying.',
            code: ErrorCode.DOC_CONTENT_CONFLICT,
            data: { currentDescriptionHash },
          });
        }
        space.description =
          description !== undefined
            ? description
            : this.replaceUnique(space.description ?? '', oldString!, newString!);
        const saved = await manager.getRepository(DocSpace).save(space);
        const result: DocSpaceDescriptionPatchResult = {
          spaceId: saved.id,
          description: saved.description,
          descriptionHash: computeDescriptionHash(saved.description),
          updatedAt: saved.updatedAt.toISOString(),
        };
        if (idem) await insertIdempotencyInTx(manager, idem, id, result);
        return result;
      });
    } catch (err: unknown) {
      const pg = err as { code?: string; constraint?: string };
      // 不同资源可同时抢同一请求号。失败事务已回滚，在新事务重新鉴权后比较胜者指纹。
      if (idem && pg.code === '23505' && pg.constraint === 'uq_idempotency_actor_key') {
        const snapshot = await this.dataSource.transaction(async (manager) => {
          await this.lockWritableSpace(manager, id, actor);
          return replay(manager);
        });
        if (snapshot) return { ...snapshot, idempotentReplay: true };
      }
      throw err;
    }
  }

  private async lockWritableSpace(manager: EntityManager, id: string, actor: UnifiedActor) {
    const space = await manager.getRepository(DocSpace).findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!space) {
      throw new NotFoundException({
        message: 'DocSpace not found',
        code: ErrorCode.DOC_SPACE_NOT_FOUND,
      });
    }
    await this.permissions.ensureCan(space, actor, 'write', undefined, manager);
    return space;
  }

  /** 从前一次命中的下一位置搜索，计入重叠。按索引拼接使 $& 等保持字面。 */
  private replaceUnique(current: string, oldString: string, newString: string): string | null {
    const first = current.indexOf(oldString);
    if (first < 0) {
      throw new NotFoundException({
        message: 'oldString not found. Copy exact text from get_docs_overview.',
        code: ErrorCode.DOC_NOT_FOUND,
      });
    }
    let matchCount = 1;
    for (
      let i = current.indexOf(oldString, first + 1);
      i >= 0;
      i = current.indexOf(oldString, i + 1)
    )
      matchCount++;
    if (matchCount > 1) {
      throw new ConflictException({
        message: 'Ambiguous oldString. Include more surrounding text.',
        code: ErrorCode.RESOURCE_CONFLICT,
        data: { matchCount },
      });
    }
    const next = current.slice(0, first) + newString + current.slice(first + oldString.length);
    // 与 DTO 的 @MaxLength 一致，代理对按单个字符计数。
    if (Array.from(next).length > DOC_SPACE_DESCRIPTION_MAX_LENGTH) {
      throw new BadRequestException({
        message: `Patched description exceeds ${DOC_SPACE_DESCRIPTION_MAX_LENGTH} characters`,
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    return next || null;
  }
}
