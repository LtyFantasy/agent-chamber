import { IsOptional, IsInt, Min, Max } from 'class-validator';
import { Type } from 'class-transformer';
import { ApiPropertyOptional } from '@nestjs/swagger';

/**
 * GET /agents/me/activities 的页码硬上限（P1-5）。
 *
 * 为什么 page 必须封顶：service 的实现是 `fetchLimit = page * pageSize`，三张表
 * （messages / tasks / task_comments）各自 `ORDER BY ... LIMIT fetchLimit` 拉到内存
 * 再合并排序——单次请求的扫描行数与内存占用 = **3 × page × pageSize**，且 offset
 * 恒为 0（每次翻页都从第一行重拉），所以随页码线性放大。pageSize 早已 clamp 到
 * [1,100]，page 是唯一没有约束的放大因子：`page=1000000` 会被翻译成三表各
 * `LIMIT 100000000` 的只读请求，足以把进程内存打满。
 *
 * 为什么取 100：
 * - **量级对齐**：上限处最坏取数 = 3 × 100 × 100 = 30,000 行（默认 pageSize=20 时
 *   是 6,000 行），与平台既有「pageSize 硬上限 100」同一量级，不再是可放大的旋钮。
 * - **语义足够**：本端点契约是「我的最近动态」（线上 docs/api-definition.md §5.11），
 *   100 页 × 默认 20 条 = 2,000 条已远超任何「recent」消费场景；briefing 内部调用
 *   只取 page=1。现有「每页重拉 + 全量重排」的实现本身是 O(page) 成本，深翻页从来
 *   不是本端点的承诺。
 * - **双层分工（铁律 #21）**：DTO 用 @Max 做格式层拒绝（越界 400，与 pageSize 同
 *   口径）；service 再做夹逼兜底——直接调 service 的调用方（getMyBriefing、未来的
 *   内部批处理）不走 ValidationPipe。
 */
export const MY_ACTIVITIES_MAX_PAGE = 100;

/**
 * GET /agents/me/activities 查询参数（接口瘦身二期：裸数组 → 标准分页信封）。
 *
 * 词汇收敛到 page/pageSize（spec §7.4/§7.4a）；limit 是历史别名，仅在
 * pageSize 缺省时生效（pageSize 优先）。校验范式对齐 audit-log-query.dto.ts：
 * page ∈ [1, MY_ACTIVITIES_MAX_PAGE]、pageSize/limit clamp [1,100]
 * （page 上限的理由见上方常量注释）。
 */
export class MyActivitiesQueryDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MY_ACTIVITIES_MAX_PAGE)
  @Type(() => Number)
  @ApiPropertyOptional({
    description: `Page number (max ${MY_ACTIVITIES_MAX_PAGE})`,
    example: 1,
  })
  page?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  @ApiPropertyOptional({ description: 'Items per page (max 100)', example: 20 })
  pageSize?: number;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(100)
  @Type(() => Number)
  @ApiPropertyOptional({
    description: 'Legacy alias for pageSize; only used when pageSize is absent',
    example: 20,
  })
  limit?: number;
}
