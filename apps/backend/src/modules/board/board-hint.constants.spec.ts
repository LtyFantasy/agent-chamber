/**
 * board digest 运行期 hint 常量 ↔ 平台 hint 注册表 **同源守卫** + 零 IO 构造器单测
 * （阶段三决策 12 / 决策 9；B1101 扩码：`board_task_stale`）
 *
 * 覆盖：码表与 `BOARD_DIGEST_DEFINITIONS` 双向同源；两条码的元数据（截断码 family 'read'、
 * 超期码 family 'board'，同 ownerSurface 'board_digest' / 24h / 不参与 docspace 排序 /
 * 文案指针）；构造器领域键 + 动作键与「段 → 该段自己的 limit 参数」映射；
 * stale 的分层阈值取自 shared `BOARD_STALE_SLA_DAYS`；resourceKey = boardId（去重键语义）。
 *
 * 注册表侧 board 元数据是**字面量内联**的（依赖方向纪律：`modules/hints` 不能 import
 * `modules/board`）⇒ 码值漂移会让查表静默失败且无报错，故必须有本守卫（方向 board → hints）。
 */
import { BOARD_DIGEST_MAX_SECTION_LIMIT, BOARD_STALE_SLA_DAYS } from '@agent-chamber/shared';
import { getHintDefinition, listHintDefinitions } from '../hints/hint-registry';
import {
  BOARD_DIGEST_SECTION_LIMIT_PARAM,
  BOARD_HINT,
  BOARD_HINT_CODES,
  BOARD_HINT_MESSAGES,
  BOARD_HINT_PROFILE,
  BOARD_HINT_SURFACE,
  buildBoardDigestTruncatedHint,
  buildBoardStaleHint,
} from './board-hint.constants';

describe('BOARD_HINT ↔ hint-registry 同源守卫', () => {
  it('BOARD_HINT 的每个码值都在注册表登记', () => {
    for (const code of BOARD_HINT_CODES) {
      expect(getHintDefinition(code)).toBeDefined();
    }
  });

  it("注册表 ownerSurface='board_digest' = 本文件码表之并（无幽灵码、无遗漏）", () => {
    const declared = new Set<string>(BOARD_HINT_CODES);
    const registryCodes = listHintDefinitions({ ownerSurface: BOARD_HINT_SURFACE }).map(
      (d) => d.code,
    );

    expect(registryCodes.length).toBe(declared.size);
    for (const code of registryCodes) expect(declared.has(code)).toBe(true);
  });

  it('注册表元数据：族 read / 产出面 board_digest / 24h（教学定位）/ 不参与 docspace 排序', () => {
    const definition = getHintDefinition(BOARD_HINT.DIGEST_TRUNCATED);
    expect(definition).toMatchObject({
      family: 'read',
      priorityRank: null,
      // 24h：教学定位（分页姿势学一次就够），不是每次提醒
      ttlMs: 24 * 60 * 60 * 1000,
      ownerSurface: BOARD_HINT_SURFACE,
      messageSource: 'modules/board/board-hint.constants.ts BOARD_HINT_MESSAGES[code]',
    });
  });

  it('文案齐备且含「已够用可忽略」出口（教学而非报警）', () => {
    const message = BOARD_HINT_MESSAGES[BOARD_HINT.DIGEST_TRUNCATED];
    expect(message.length).toBeGreaterThan(0);
    expect(message).toContain('忽略');
    expect(BOARD_HINT_PROFILE.familyOf?.(BOARD_HINT.DIGEST_TRUNCATED)).toBe('read');
    expect(
      BOARD_HINT_PROFILE.resolveMessage({
        code: BOARD_HINT.DIGEST_TRUNCATED,
        status: 'suggestion',
        resourceKey: 'board-1',
      }),
    ).toBe(message);
  });
});

// ─── B1101：超期未处理码（board_task_stale）────────────────────────────
describe('board_task_stale 元数据与文案', () => {
  it('注册表元数据：族 board / 产出面 board_digest / 24h / 不参与 docspace 排序', () => {
    expect(getHintDefinition(BOARD_HINT.TASK_STALE)).toMatchObject({
      code: 'board_task_stale',
      // 与截断码的 'read' 不同：它讲的是「创建至今仍停在未完成状态的卡」，属看板任务纪律
      family: 'board',
      priorityRank: null,
      ttlMs: 24 * 60 * 60 * 1000,
      ownerSurface: BOARD_HINT_SURFACE,
      messageSource: 'modules/board/board-hint.constants.ts BOARD_HINT_MESSAGES[code]',
    });
  });

  it('profile 逐 code 解析族归属（单源 = 注册表；两条不同族不得写死同一值）', () => {
    expect(BOARD_HINT_PROFILE.familyOf?.(BOARD_HINT.TASK_STALE)).toBe('board');
    expect(BOARD_HINT_PROFILE.familyOf?.(BOARD_HINT.DIGEST_TRUNCATED)).toBe('read');
  });

  it('文案：三档天数来自 shared 单源 + 给具体动作 + **不复用**截断码的「可忽略」免责', () => {
    const message = BOARD_HINT_MESSAGES[BOARD_HINT.TASK_STALE];
    // 分层天数由 BOARD_STALE_SLA_DAYS 插值——改阈值时文案跟着变（不写死字面量）
    expect(message).toContain(`P0 超过 ${BOARD_STALE_SLA_DAYS.p0} 天`);
    expect(message).toContain(`P1 超过 ${BOARD_STALE_SLA_DAYS.p1} 天`);
    expect(message).toContain(`P2 超过 ${BOARD_STALE_SLA_DAYS.p2} 天`);
    // 结构化出口指引（消费方读 data 而不是解析文案）
    expect(message).toContain('data.p0');
    expect(message).toContain('oldestDays');
    // 具体动作，而不是「知道就好」
    expect(message).toContain('关闭');
    expect(message).toContain('归档');
    // 关键否定断言：这不是教学码，不能给「已够用可忽略」的通用免责
    expect(message).not.toContain('可忽略');
    // blocked 排除的语义要写在文案里（否则读的人会问「为什么被卡住的不算」）
    expect(message).toContain('blocked');
  });

  it('构造器：data 形状固定为 { boardId, p0, p1, p2 }（0 档也保留），resourceKey = boardId', () => {
    const candidate = buildBoardStaleHint('board-1', {
      p0: { count: 2, oldestDays: 3 },
      p1: { count: 0, oldestDays: 0 },
      p2: { count: 7, oldestDays: 21 },
    });

    expect(candidate).toMatchObject({
      code: BOARD_HINT.TASK_STALE,
      status: 'suggestion',
      // 去重键 = boardId（同一看板 24h 内提醒一次）
      resourceKey: 'board-1',
    });
    expect(candidate.data).toEqual({
      boardId: 'board-1',
      p0: { count: 2, oldestDays: 3 },
      p1: { count: 0, oldestDays: 0 },
      p2: { count: 7, oldestDays: 21 },
    });
    // 键集合是消费契约：p3 不得出现（它的语义就是「不急」，不提醒）
    expect(Object.keys(candidate.data ?? {}).sort()).toEqual(['boardId', 'p0', 'p1', 'p2']);
  });

  it('构造器是纯函数拷贝：外部改 stats 不会回写候选（data 已被冻结成快照）', () => {
    const stats = {
      p0: { count: 1, oldestDays: 2 },
      p1: { count: 0, oldestDays: 0 },
      p2: { count: 0, oldestDays: 0 },
    };
    const candidate = buildBoardStaleHint('board-1', stats);
    stats.p0.count = 99;
    expect((candidate.data as { p0: { count: number } }).p0.count).toBe(1);
  });
});

/** 独立字面量期望：故意不从生产映射生成，避免键名误写时测试自证。 */
const EXPECTED_SECTION_LIMIT_PARAMS: Record<keyof typeof BOARD_DIGEST_SECTION_LIMIT_PARAM, string> =
  {
    nextUp: 'openLimit',
    risks: 'riskLimit',
    recentDone: 'doneLimit',
    docs: 'docsLimit',
    versions: 'versionLimit',
  };

describe('buildBoardDigestTruncatedHint（纯函数构造器）', () => {
  it.each(Object.entries(EXPECTED_SECTION_LIMIT_PARAMS))(
    '段 %s → 领域键 + 动作键；suggestedParams 用该段自己的 limit 参数',
    (section, limitParam) => {
      const candidate = buildBoardDigestTruncatedHint(
        'board-1',
        section as keyof typeof BOARD_DIGEST_SECTION_LIMIT_PARAM,
        3,
        25,
      );

      // resourceKey = boardId（去重键 ⇒ 同一看板 24h 内提醒一次）
      expect(candidate.resourceKey).toBe('board-1');
      expect(candidate.code).toBe(BOARD_HINT.DIGEST_TRUNCATED);
      expect(candidate.status).toBe('suggestion');
      expect(candidate.data).toEqual({
        boardId: 'board-1',
        section,
        returnedCount: 3,
        totalCount: 25,
        capped: false,
        remaining: 22,
        suggestedTool: 'get_board_digest',
        suggestedParams: { boardId: 'board-1', [limitParam]: 25 },
      });
    },
  );

  it.each(Object.entries(EXPECTED_SECTION_LIMIT_PARAMS))(
    '段 %s：totalCount > 上限 → limit 封顶 / capped=true / remaining=未返回数（不造假分页）',
    (section, limitParam) => {
      const candidate = buildBoardDigestTruncatedHint(
        'board-1',
        section as keyof typeof BOARD_DIGEST_SECTION_LIMIT_PARAM,
        10,
        120,
      );

      expect(candidate.data).toMatchObject({
        boardId: 'board-1',
        section,
        totalCount: 120,
        returnedCount: 10,
        capped: true,
        remaining: 110,
        // 五段各自的 limit 参数名都必须按映射生效，且值受 shared 上限约束
        suggestedParams: { boardId: 'board-1', [limitParam]: BOARD_DIGEST_MAX_SECTION_LIMIT },
      });
    },
  );

  it('totalCount > 上限：文案说明单段上限与总数量口径，且不承诺「拉全」', () => {
    // 文案说明单段上限与总数量口径，且不承诺「拉全」
    const message = BOARD_HINT_MESSAGES[BOARD_HINT.DIGEST_TRUNCATED];
    expect(message).toContain(String(BOARD_DIGEST_MAX_SECTION_LIMIT));
    expect(message).toContain('data.totalCount');
    expect(message).toContain('没有 offset 分页');
    expect(message).not.toContain('拉全');
  });

  it('不承诺、不解析：data 是结构化出口，文案里不出现具体数字', () => {
    const candidate = buildBoardDigestTruncatedHint('board-1', 'nextUp', 10, 99);
    expect(JSON.stringify(candidate.data)).toContain('99');
    expect(BOARD_HINT_MESSAGES[BOARD_HINT.DIGEST_TRUNCATED]).not.toContain('99');
  });
});
