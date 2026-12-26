/**
 * pagination.ts 契约单测：标准 7 键信封的边界矩阵 + 两条结构性不变量。
 *
 * 为什么钉这些：
 * - 27 处旧站点手工构造同一个信封，B0304 把无 extras 的站点迁移到本函数；
 *   迁移的合法性完全依赖「输出与旧字面量逐键相等」，所以边界矩阵必须覆盖
 *   total=0 / page>totalPages / pageSize=1 / 整除 / 不整除 / page=0 / pageSize=0。
 * - 两条不变量（不 clamp、不改回显）是替换正确性的前提：一旦函数内偷偷 clamp，
 *   旧站点 `skip((page-1)*pageSize)` 的分页窗口与信封回显会分叉，属于静默行为变更。
 */
import { MY_ACTIVITIES_MAX_PAGE } from '../../modules/agent/dto/my-activities-query.dto';
import {
  buildPaginatedResponse,
  emptyPaginatedResponse,
  normalizePagination,
  type PaginationBounds,
} from './pagination';

describe('buildPaginatedResponse', () => {
  it('total=0：totalPages 为 0（不是 1），items 原样透传，hasNext/hasPrev 全 false', () => {
    const result = buildPaginatedResponse<number>([], 0, 1, 20);
    expect(result).toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
      hasNext: false,
      hasPrev: false,
    });
  });

  it('page 超过末页：totalPages 只由 total/pageSize 决定，hasNext=false、hasPrev=true', () => {
    const result = buildPaginatedResponse(['a'], 21, 9, 10);
    expect(result.totalPages).toBe(3);
    expect(result.hasNext).toBe(false);
    expect(result.hasPrev).toBe(true);
    // 不 clamp：越界页码原样回显，函数不把 page 拉回末页
    expect(result.page).toBe(9);
  });

  it('pageSize=1：totalPages 等于 total，逐条翻页边界正确', () => {
    expect(buildPaginatedResponse(['a'], 3, 3, 1)).toMatchObject({
      totalPages: 3,
      hasNext: false,
      hasPrev: true,
    });
    expect(buildPaginatedResponse(['a'], 3, 2, 1)).toMatchObject({
      totalPages: 3,
      hasNext: true,
      hasPrev: true,
    });
  });

  it('能整除：末页 hasNext=false（不产生空尾页）', () => {
    const result = buildPaginatedResponse<number>([], 20, 2, 10);
    expect(result.totalPages).toBe(2);
    expect(result.hasNext).toBe(false);
  });

  it('不能整除：末页 hasNext=true 直到最后一页（Math.ceil 向上取整）', () => {
    expect(buildPaginatedResponse<number>([], 21, 2, 10).totalPages).toBe(3);
    expect(buildPaginatedResponse<number>([], 21, 2, 10).hasNext).toBe(true);
    expect(buildPaginatedResponse<number>([], 21, 3, 10).hasNext).toBe(false);
  });

  it('page=0：原样回显 0，hasPrev=false；hasNext 按 0<totalPages 计算（不 clamp 到 1）', () => {
    const result = buildPaginatedResponse<number>([], 20, 0, 10);
    expect(result.page).toBe(0);
    expect(result.hasPrev).toBe(false);
    expect(result.hasNext).toBe(true);
  });

  it('pageSize=0：totalPages=Infinity（不兜底成 0/1，也不改回显）', () => {
    const result = buildPaginatedResponse<number>([], 10, 1, 0);
    expect(result.totalPages).toBe(Infinity);
    expect(result.hasNext).toBe(true);
    expect(result.pageSize).toBe(0);
  });
});

describe('buildPaginatedResponse 不变量', () => {
  it('不 clamp：page=0 / 负数 / 超末页三种越界值全部原样回显', () => {
    expect(buildPaginatedResponse<number>([], 10, 0, 10).page).toBe(0);
    expect(buildPaginatedResponse<number>([], 10, -3, 10).page).toBe(-3);
    expect(buildPaginatedResponse<number>([], 10, 999, 10).page).toBe(999);
  });

  it('不做数值转换：运行时传入数字字符串时回显保持字符串（关系比较仍按 ToNumber 计算）', () => {
    // TS 类型是 number，这里用 cast 复现「调用点漏了 +page」的运行时退化输入。
    // 旧站点用 `+page < totalPages`，`<` 两侧同样走 ToNumber，故结果与旧实现一致。
    const result = buildPaginatedResponse<number>([], 21, '2' as unknown as number, 10);
    expect(result.page as unknown).toBe('2');
    expect(result.totalPages).toBe(3);
    expect(result.hasNext).toBe(true);
  });

  it('回显身份：page/pageSize 字段与入参严格同一值（===）', () => {
    const page = 4;
    const pageSize = 7;
    const result = buildPaginatedResponse<number>([], 100, page, pageSize);
    expect(result.page).toBe(page);
    expect(result.pageSize).toBe(pageSize);
  });
});

describe('emptyPaginatedResponse', () => {
  it('空页恒为 total=0/totalPages=0/hasNext=false/hasPrev=false，items 是空数组', () => {
    expect(emptyPaginatedResponse<unknown>(1, 20)).toEqual({
      items: [],
      total: 0,
      page: 1,
      pageSize: 20,
      totalPages: 0,
      hasNext: false,
      hasPrev: false,
    });
  });

  it('page/pageSize 原样回显（page=0 回显 0，调用点的 +page 语义不被改写）', () => {
    const result = emptyPaginatedResponse<unknown>(0, 0);
    expect(result.page).toBe(0);
    expect(result.pageSize).toBe(0);
  });

  it('page>1 时 hasPrev 仍为 false（空页旧语义，不与 buildPaginatedResponse 的 total=0 分支混同）', () => {
    const page = 3;
    const pageSize = 15;
    const empty = emptyPaginatedResponse<string>(page, pageSize);
    // 迁移前的空页字面量就硬编码 hasPrev:false；通用构造器则按 page>1 算出 true。
    // 这条差异是历史行为，B0304 本 phase 原样保留，故显式钉住（不是 bug 修复点）。
    expect(empty.hasPrev).toBe(false);
    expect(buildPaginatedResponse<string>([], 0, page, pageSize).hasPrev).toBe(true);
    // 除 hasPrev 外的 6 个键完全一致，保证空页工厂与通用构造器不会各自漂移
    expect({ ...empty, hasPrev: true }).toEqual(
      buildPaginatedResponse<string>([], 0, page, pageSize),
    );
  });
});

/**
 * ── B0601 M-b：normalizePagination 与四个旧夹逼站点的等价矩阵 ────────────────
 *
 * 做法：把**迁移前**的四段夹逼表达式逐字抄成 `legacy*` 函数，再对同一批输入与
 * 「迁移后」的写法（解构默认值 + 数值转换 + normalizePagination）逐值比较。
 * 「零行为变更」由断言承担而不是人工比对——任何一位差异（NaN、数字字符串、
 * 负值/0、小数、limit 别名回退、站点上界）都会让本轮变红。
 */

/** 站点边界：与各 service 迁移后传入的 bounds 一一对应（改一处必须同步另一处） */
const SITE_BOUNDS = {
  /** agent.findMyTopics */
  findMyTopics: { maxPageSize: 100 } satisfies PaginationBounds,
  /** agent.findMyActivities */
  findMyActivities: {
    maxPage: MY_ACTIVITIES_MAX_PAGE,
    maxPageSize: 100,
  } satisfies PaginationBounds,
  /** task.findAll */
  taskFindAll: { maxPageSize: 100 } satisfies PaginationBounds,
  /** doc.findOrphans */
  findOrphans: { maxPageSize: 100 } satisfies PaginationBounds,
} as const;

/** 直调方可能送进来的怪异入参（绕过 DTO 的 ValidationPipe 时就是这些形态） */
interface RawPageInput {
  page?: number;
  pageSize?: number;
  limit?: number;
}

const RAW_INPUTS: RawPageInput[] = [
  {}, // 全缺省
  { page: undefined, pageSize: undefined },
  { page: 1, pageSize: 20 },
  { page: 2, pageSize: 10 },
  { page: 4, pageSize: 5 }, // page === totalPages（total=20）
  { page: 999, pageSize: 10 }, // page > totalPages
  { page: 0, pageSize: 0 },
  { page: -3, pageSize: -5 },
  { page: 1.7, pageSize: 10.9 }, // 非整数
  { page: Number.NaN }, // NaN 不得被 helper 吞掉
  { page: Number.POSITIVE_INFINITY },
  { page: 1, pageSize: 100 }, // 站点上界
  { page: 1, pageSize: 101 }, // 越过站点上界
  { page: 5, pageSize: 999 },
  // 数字字符串：TS 类型是 number，用 cast 复现「调用点漏了 +page」的运行时退化输入
  { page: '2' as unknown as number, pageSize: '10' as unknown as number },
  { limit: 5 }, // limit 别名
  { pageSize: 10, limit: 3 }, // pageSize 优先于 limit
];

/** 逐值相等（`toBe` 走 Object.is，因此 NaN 与 NaN 判等——这正是要保持的行为） */
function expectSameEffectivePages(
  actual: { page: number; pageSize: number },
  expected: { page: number; pageSize: number },
): void {
  expect(actual.page).toBe(expected.page);
  expect(actual.pageSize).toBe(expected.pageSize);
}

describe('normalizePagination', () => {
  it('缺省 bounds = 下界 1、无上界：只兜底不封顶', () => {
    expect(normalizePagination(0, 0)).toEqual({ page: 1, pageSize: 1 });
    expect(normalizePagination(999, 999)).toEqual({ page: 999, pageSize: 999 });
  });

  it('NaN 原样透传（不兜底）：与旧站点 `Math.max(NaN, 1)` 的行为逐位一致', () => {
    expect(normalizePagination(Number.NaN, Number.NaN).page).toBeNaN();
    expect(normalizePagination(Number.NaN, Number.NaN).pageSize).toBeNaN();
  });

  it('上下界互不干扰：maxPage 不影响 pageSize，maxPageSize 不影响 page', () => {
    const both = normalizePagination(999, 999, { maxPage: 5, maxPageSize: 7 });
    expect(both).toEqual({ page: 5, pageSize: 7 });
    expect(normalizePagination(999, 10, { maxPageSize: 7 })).toEqual({ page: 999, pageSize: 7 });
    expect(normalizePagination(999, 10, { maxPage: 5 })).toEqual({ page: 5, pageSize: 10 });
  });

  it('minPage / minPageSize 可下探（站点把下界放成 0 时不被硬编码 1 顶回去）', () => {
    expect(normalizePagination(-2, -3, { minPage: 0, minPageSize: 0 })).toEqual({
      page: 0,
      pageSize: 0,
    });
  });

  describe('findMyTopics（agent.service）：Math.max(+page,1) / Math.min(Math.max(+pageSize,1),100)', () => {
    /** 迁移前 */
    function legacy(q: RawPageInput) {
      const { page = 1, pageSize = 20 } = q;
      return { page: Math.max(+page, 1), pageSize: Math.min(Math.max(+pageSize, 1), 100) };
    }
    /** 迁移后 */
    function migrated(q: RawPageInput) {
      const { page = 1, pageSize = 20 } = q;
      return normalizePagination(+page, +pageSize, SITE_BOUNDS.findMyTopics);
    }
    it.each(RAW_INPUTS)('输入 %j 迁移前后逐值相等', (q) => {
      expectSameEffectivePages(migrated(q), legacy(q));
    });
  });

  describe('findMyActivities（agent.service）：floor + `|| 1` 兜 NaN + 封顶 MY_ACTIVITIES_MAX_PAGE', () => {
    /** 迁移前（`query.pageSize ?? query.limit ?? 20` 的别名回退一并复刻） */
    function legacy(q: RawPageInput) {
      const requestedPage = Math.floor(q.page ?? 1) || 1;
      return {
        page: Math.min(Math.max(requestedPage, 1), MY_ACTIVITIES_MAX_PAGE),
        pageSize: Math.min(Math.max(Math.floor(q.pageSize ?? q.limit ?? 20), 1), 100),
      };
    }
    /** 迁移后：`|| 1` 仍在调用点，只把夹逼交给 helper */
    function migrated(q: RawPageInput) {
      const requestedPage = Math.floor(q.page ?? 1) || 1;
      return normalizePagination(
        requestedPage,
        Math.floor(q.pageSize ?? q.limit ?? 20),
        SITE_BOUNDS.findMyActivities,
      );
    }
    it.each(RAW_INPUTS)('输入 %j 迁移前后逐值相等', (q) => {
      expectSameEffectivePages(migrated(q), legacy(q));
    });

    it('page 上界真的是 MY_ACTIVITIES_MAX_PAGE（越过即夹回，防止内存放大）', () => {
      expect(migrated({ page: MY_ACTIVITIES_MAX_PAGE }).page).toBe(MY_ACTIVITIES_MAX_PAGE);
      expect(migrated({ page: MY_ACTIVITIES_MAX_PAGE + 1 }).page).toBe(MY_ACTIVITIES_MAX_PAGE);
      expect(migrated({ page: Number.POSITIVE_INFINITY }).page).toBe(MY_ACTIVITIES_MAX_PAGE);
    });
  });

  describe('task.findAll（task.service）：Math.max(1,+(...)) / Math.min(100,Math.max(1,+(...)))', () => {
    /** 迁移前 */
    function legacy(q: RawPageInput) {
      return {
        page: Math.max(1, +(q.page ?? 1)),
        pageSize: Math.min(100, Math.max(1, +(q.pageSize ?? q.limit ?? 20))),
      };
    }
    /** 迁移后 */
    function migrated(q: RawPageInput) {
      return normalizePagination(
        +(q.page ?? 1),
        +(q.pageSize ?? q.limit ?? 20),
        SITE_BOUNDS.taskFindAll,
      );
    }
    it.each(RAW_INPUTS)('输入 %j 迁移前后逐值相等', (q) => {
      expectSameEffectivePages(migrated(q), legacy(q));
    });

    it('Math.min(100, …) 与 Math.min(Math.max(…), 100) 的参数顺序差异不影响任何输入', () => {
      // 迁移前 task.findAll 写的是 Math.min(100, Math.max(1, x))，helper 是
      // Math.min(Math.max(x, 1), 100)。min/max 的交换律保证两者恒等，这里把
      // 「顺序无关」本身钉住，避免后来有人误以为搬家改了语义。
      const swap = (x: number) => Math.min(100, Math.max(1, x));
      const helper = (x: number) => Math.min(Math.max(x, 1), 100);
      for (const x of [Number.NaN, -1, 0, 1, 99, 100, 101, 1e9, Number.POSITIVE_INFINITY]) {
        expect(helper(x)).toBe(swap(x));
      }
    });
  });

  describe('doc.findOrphans（docspace.service）：Math.max(page,1) / Math.min(Math.max(pageSize,1),100)', () => {
    /** 迁移前（入参已是 number，解构默认值 1 / 20） */
    function legacy(q: RawPageInput) {
      const { page = 1, pageSize = 20 } = q;
      return { page: Math.max(page, 1), pageSize: Math.min(Math.max(pageSize, 1), 100) };
    }
    /** 迁移后 */
    function migrated(q: RawPageInput) {
      const { page = 1, pageSize = 20 } = q;
      return normalizePagination(page, pageSize, SITE_BOUNDS.findOrphans);
    }
    it.each(RAW_INPUTS)('输入 %j 迁移前后逐值相等', (q) => {
      expectSameEffectivePages(migrated(q), legacy(q));
    });
  });
});
