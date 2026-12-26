/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - Board description 窄写（`PATCH /boards/:id/description`）：full 整段替换 /
 *     match 局部替换的双模式输入契约。
 *
 * [代码职责]
 *   - 只做**格式正确性**（铁律 #21 层 1）：类型/长度/条件必填；业务存在性、权限、
 *     hash、match 计数与幂等全部在 BoardService。
 *   - full 模式（description 出现）强制 expectedDescriptionHash；match 模式
 *     （description 缺席）强制 oldString + newString，hash 可选。
 *
 * [权威文档]
 *   - 线上 docs/api-definition.md §7（Board description 窄写）
 *   - 线上 docs/api-definition.md §7.11d（task description match 范式）
 *
 * [关键不变量]
 *   - **XOR 的 DTO 侧只覆盖“缺项”**：同时出现 full 与 match 字段由 service 400 拒绝
 *     （类级互斥无法用字段装饰器表达）；禁止把 service 的 XOR 守卫删掉。
 *   - `description` / `oldString` / `newString` 用 `@ValidateIf(!== undefined)` 而非
 *     `@IsOptional`：`@IsOptional` 会静默放过 `null`，把 null 透传到 PG text 列。
 *   - expectedDescriptionHash 在 full 模式必须出现；match 模式出现时仍校验长度。
 *
 * [关联代码]
 *   - ./board.service.ts — 唯一消费方（锁内权限 → 幂等 → hash → match → 写）
 *   - packages/shared/src/dto/board.dto.ts — PatchBoardDescriptionInput
 *
 * [铁律关联] #11(注释强制) #21(双层校验) #20(契约即设计)
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认双模式边界未被放宽
 *   □ 新增字段必须同步 shared 输入类型与 custom tool schema
 * =============================================================================
 */
import {
  IsString,
  Length,
  MaxLength,
  MinLength,
  Validate,
  ValidateIf,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { ApiHideProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  BOARD_DESCRIPTION_MAX_LENGTH,
  type PatchBoardDescriptionInput,
} from '@agent-chamber/shared';

/**
 * 类级 XOR 守卫：`description`（full）与 `oldString`/`newString`（match）同时出现 → 非法。
 *
 * class-validator 无类装饰器，故挂在被 `@ValidateIf` 条件触发的私有虚拟属性上；
 * 条件为 false 时该属性不参与校验。
 */
@ValidatorConstraint({ name: 'patchBoardDescriptionMode', async: false })
class PatchBoardDescriptionModeConstraint implements ValidatorConstraintInterface {
  validate(): boolean {
    return false;
  }

  defaultMessage(): string {
    return 'Provide either description (full mode) OR oldString + newString (match mode), never both';
  }
}

/**
 * `PATCH /boards/:id/description` 请求体。
 *
 * 两种模式互斥：
 * - full：`description` 出现 → `expectedDescriptionHash` 必填；
 * - match：`description` 缺席 → `oldString`（非空）+ `newString` 必填，hash 可选。
 *
 * 同时出现两种模式的字段由类级 XOR 守卫拒绝；service 保留同语义 400 作为纵深防御。
 */
export class PatchBoardDescriptionDto implements PatchBoardDescriptionInput {
  /** 仅用于类级 XOR 校验（不接收/不透出）；条件不成立时不参与校验 */
  @ApiHideProperty()
  @ValidateIf(
    (o: PatchBoardDescriptionDto) =>
      o.description !== undefined && (o.oldString !== undefined || o.newString !== undefined),
  )
  @Validate(PatchBoardDescriptionModeConstraint)
  private readonly __modeGuard?: never;

  @ValidateIf((o: PatchBoardDescriptionDto) => o.description !== undefined)
  @IsString()
  @MaxLength(BOARD_DESCRIPTION_MAX_LENGTH)
  @ApiPropertyOptional({
    description:
      'Full mode: replacement description (empty string clears it). ' +
      'Requires expectedDescriptionHash. Mutually exclusive with oldString/newString.',
    example: '# 项目图例\n\n…',
  })
  description?: string;

  @ValidateIf((o: PatchBoardDescriptionDto) => o.description === undefined)
  @IsString()
  @MinLength(1)
  @MaxLength(BOARD_DESCRIPTION_MAX_LENGTH)
  @ApiPropertyOptional({
    description:
      'Match mode: exact substring to replace (required, non-empty). ' +
      'Byte-exact including leading whitespace/indentation. 0 matches → 404; ' +
      '>1 matches → 409 with matchCount. Mutually exclusive with description.',
    example: '## 3. 信息入口',
  })
  oldString?: string;

  @ValidateIf((o: PatchBoardDescriptionDto) => o.description === undefined)
  @IsString()
  @MaxLength(BOARD_DESCRIPTION_MAX_LENGTH)
  @ApiPropertyOptional({
    description:
      'Match mode: replacement text (required; empty string deletes the fragment). ' +
      '$ patterns are treated literally. Mutually exclusive with description.',
    example: '## 3. 信息入口与证据',
  })
  newString?: string;

  @ValidateIf(
    (o: PatchBoardDescriptionDto) =>
      o.description !== undefined || o.expectedDescriptionHash !== undefined,
  )
  @IsString()
  @MinLength(1)
  @MaxLength(64)
  @ApiPropertyOptional({
    description:
      'Optimistic-lock precondition: descriptionHash from GET /boards/:id or digest. ' +
      'REQUIRED in full mode; optional in match mode. Mismatch → 409 with ' +
      'currentDescriptionHash.',
    example: '9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  })
  expectedDescriptionHash?: string;

  @ValidateIf((o: PatchBoardDescriptionDto) => o.clientRequestId !== undefined)
  @IsString()
  @Length(1, 64)
  @ApiPropertyOptional({
    description:
      'Idempotency key (optional, 1–64 chars). Same actor + same key retry returns the ' +
      'first response snapshot with idempotentReplay; same key with a different payload ' +
      'is rejected with 409. Revoked writers cannot replay a stored key.',
    example: 'pm-agent-20261104-001',
  })
  clientRequestId?: string;
}
