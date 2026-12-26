/**
 * DocTransferService.items 分页信封单测（B0601 M-b）。
 *
 * 为什么单开一个文件：`items` 是唯一带分页的 transfer 端点，而 transfer 套件此前
 * 只有 codec/pipeline/runtime 级的单元（service 本身靠 controller spec 与 e2e 盖）。
 * 本批把它的「乘法式 hasNext + 手写 7 键字面量」换成
 * `normalizePagination` 之外的 `buildPaginatedResponse`，属于零行为变更重构，
 * 必须有逐字段断言兜住。
 *
 * 关键等价性：改前 `hasNext: page * pageSize < total`，改后
 * `page < ceil(total / pageSize)`。整数 page、pageSize > 0 下两者恒等——
 * 本文件用矩阵断言把这条数学等价钉住，而不是靠人工推导。
 */
import { DataSource, EntityManager } from 'typeorm';
import { ActorType } from '@agent-chamber/shared';
import { DocSpaceTransfer } from '../../../database/entities/doc-space-transfer.entity';
import { UnifiedActor } from '../../../common/types/actor.types';
import { QueryDocTransferItemsDto } from '../dto/doc-transfer.dto';
import { DocTransferService } from './doc-transfer.service';
import { DocTransferPersistenceService } from './transfer-persistence.service';
import { DocTransferRuntime } from './transfer-runtime.service';

describe('DocTransferService.items — 标准分页信封（B0601 M-b）', () => {
  const actor = { id: 'actor-1', type: ActorType.HUMAN } as UnifiedActor;

  let service: DocTransferService;
  let findAndCount: jest.Mock;
  let transaction: jest.Mock;

  /** 造一条 transfer item 行（只覆盖响应投影读到的字段） */
  function makeItem(index: number) {
    return {
      id: `item-${index}`,
      phase: 'body',
      sourceKey: `docs/doc-${index}.md`,
      status: 'pending',
      targetId: null,
      result: null,
      error: null,
      attempt: 0,
    };
  }

  beforeEach(() => {
    findAndCount = jest.fn();
    transaction = jest.fn((cb: (manager: EntityManager) => unknown) =>
      cb({ findAndCount } as unknown as EntityManager),
    );
    service = new DocTransferService(
      { transaction } as unknown as DataSource,
      {} as DocTransferPersistenceService,
      {} as DocTransferRuntime,
    );
    // items 只做「同一事务内重新授权 + 分页读」，权限本身由 authorized 单测/e2e 覆盖
    jest.spyOn(service, 'authorized').mockResolvedValue({} as DocSpaceTransfer);
  });

  it('投影字段封闭：只吐 id/phase/sourceKey/status/targetId/error/attempt（result 不外泄）', async () => {
    findAndCount.mockResolvedValue([
      [
        {
          ...makeItem(1),
          result: { id: 'target-doc-1', secret: 'must-not-leak' },
        },
      ],
      1,
    ]);

    const result = await service.items('space-1', 'job-1', actor, {
      page: 1,
      pageSize: 20,
    } as QueryDocTransferItemsDto);

    expect(result.items).toEqual([
      {
        id: 'item-1',
        phase: 'body',
        sourceKey: 'docs/doc-1.md',
        status: 'pending',
        targetId: 'target-doc-1', // targetId 回退链：targetId ?? result.id
        error: null,
        attempt: 0,
      },
    ]);
  });

  it.each([
    {
      name: 'total=0',
      page: 1,
      pageSize: 10,
      total: 0,
      totalPages: 0,
      hasNext: false,
      hasPrev: false,
      items: 0,
    },
    {
      name: 'page=1',
      page: 1,
      pageSize: 10,
      total: 25,
      totalPages: 3,
      hasNext: true,
      hasPrev: false,
      items: 10,
    },
    {
      name: 'page=totalPages',
      page: 3,
      pageSize: 10,
      total: 25,
      totalPages: 3,
      hasNext: false,
      hasPrev: true,
      items: 5,
    },
    {
      name: 'page>totalPages',
      page: 9,
      pageSize: 10,
      total: 25,
      totalPages: 3,
      hasNext: false,
      hasPrev: true,
      items: 0,
    },
  ])(
    '四态：$name → 整封信封逐字段等价（改前手写 7 键 vs 改后 builder）',
    async ({ page, pageSize, total, totalPages, hasNext, hasPrev, items: itemCount }) => {
      const rows = Array.from({ length: Math.min(itemCount, 1) }, (_, i) => makeItem(i + 1));
      findAndCount.mockResolvedValue([rows, total]);

      const result = await service.items('space-1', 'job-1', actor, {
        page,
        pageSize,
      } as QueryDocTransferItemsDto);

      // 分页窗口：skip/take 与回显同一对 page/pageSize
      // （manager.findAndCount(Entity, options) —— 选项在第二个实参）
      expect(findAndCount.mock.calls[0][1]).toMatchObject({
        where: { jobId: 'job-1' },
        order: { createdAt: 'ASC', id: 'ASC' },
        skip: (page - 1) * pageSize,
        take: pageSize,
      });
      expect(result).toEqual({
        items: expect.any(Array),
        total,
        page,
        pageSize,
        totalPages,
        hasNext,
        hasPrev,
      });
      expect(result.items).toHaveLength(rows.length);
    },
  );

  it('status 过滤透传 where（undefined 时不挂 status 键，与改前一致）', async () => {
    findAndCount.mockResolvedValue([[], 0]);

    await service.items('space-1', 'job-1', actor, {
      page: 1,
      pageSize: 20,
    } as QueryDocTransferItemsDto);
    await service.items('space-1', 'job-1', actor, {
      page: 1,
      pageSize: 20,
      status: 'failed',
    } as QueryDocTransferItemsDto);

    expect(findAndCount.mock.calls[0][1]).toMatchObject({ where: { jobId: 'job-1' } });
    expect(findAndCount.mock.calls[0][1].where).not.toHaveProperty('status');
    expect(findAndCount.mock.calls[1][1]).toMatchObject({
      where: { jobId: 'job-1', status: 'failed' },
    });
  });
});

/**
 * 乘法式 → 除法式 hasNext 的等价性矩阵。
 *
 * 改前：`hasNext: page * pageSize < total`（乘法式）
 * 改后：`hasNext: page < Math.ceil(total / pageSize)`（builder 口径）
 *
 * 对整数 page ≥ 1、整数 pageSize ≥ 1 恒等；这是把乘法式删掉之前必须先钉住的前提。
 */
describe('乘法式 hasNext 与 builder 口径等价（B0601 M-b 前置证明）', () => {
  it('在 total × pageSize × page 的笛卡尔积上逐点相等', () => {
    const totals = [0, 1, 4, 9, 10, 11, 19, 20, 21, 25, 99, 100];
    const pageSizes = [1, 2, 5, 10, 20, 50, 100];
    const pages = [1, 2, 3, 4, 9, 10, 11, 100];
    let checked = 0;
    for (const total of totals) {
      for (const pageSize of pageSizes) {
        for (const page of pages) {
          expect({ total, pageSize, page, next: page * pageSize < total }).toEqual({
            total,
            pageSize,
            page,
            next: page < Math.ceil(total / pageSize),
          });
          checked += 1;
        }
      }
    }
    // 矩阵规模自证：12 × 7 × 8 = 672 个组合全部覆盖（不是抽样）
    expect(checked).toBe(totals.length * pageSizes.length * pages.length);
  });
});
