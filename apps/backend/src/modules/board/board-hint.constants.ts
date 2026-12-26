/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - board **digest 运行期 hint 的文案与元数据单源**（阶段三，决策 9 + B1101 扩码）：
 *     两条码的**唯一真源** + 各自的零 IO 候选构造器：
 *     ① `board_digest_truncated`——digest 某段被 limit 截断时的分页教学；
 *     ② `board_task_stale`——按优先级分层的「超期未处理」汇总提醒（B1101）。
 *   - 形态 = board digest 响应的**运行期附挂** hints（`BoardDigest` DTO **不声明**
 *     hints 键，形状与 `DocHint` 同构）——与 memory 侧、task 侧同款先例。
 *
 * [代码职责]
 *   - `BOARD_HINT` / `BOARD_HINT_CODES` / `BoardHintCode`：机器码（与
 *     `hints/hint-registry.ts` 的 `BOARD_DIGEST_DEFINITIONS` 同源，由
 *     `board-hint.constants.spec.ts` 双向守卫——注册表侧是**字面量内联**，因为它不能
 *     import 领域模块）。
 *   - `BOARD_HINT_MESSAGES`：code → 文案（**禁在 service 手写字面量**）。
 *   - `buildBoardDigestTruncatedHint`：**纯函数**构造器（零 IO、永不抛），把
 *     `{boardId, section, returnedCount, totalCount}` 落成领域声明键 + `capped` /
 *     `remaining` 事实 + 可选动作键（`suggestedTool` / `suggestedParams`）。
 *   - `buildBoardStaleHint`：**纯函数**构造器（零 IO、永不抛），把按优先级分层的
 *     `BoardStaleStats` 原样落成 `{ boardId, p0, p1, p2 }`（每档 `count` / `oldestDays`）。
 *   - `BOARD_HINT_PROFILE` / `BOARD_HINT_SURFACE`：交给 `hint-emit.emitHints` 的领域侧
 *     配置与埋点面（内核不认识任何 code）。
 *
 * [权威文档]
 *   - 主文档: 线上 docs/modules/hint-system.md §4.4（截断续读：**教学定位**，不是每次提醒）
 *   - 补充: 线上 docs/api-definition.md §2.7（hints 信封消费契约）、§7（digest 各段 limit）
 *
 * [关键不变量]
 *   - **教学定位**（decision 9）：截断码是「分页姿势教一次」，**不是**每次截断都提醒。
 *     故：文案必须含「已够用可忽略」+ 最便宜下一步；`ttlMs` = **24h**（注册表侧声明）；
 *     且触发判据要求**调用方未显式传该段 limit**（显式传 = 调用方自己管预算，无需教学）。
 *   - **stale 码不是教学，是行为提醒**（B1101）：文案必须说清「哪个优先级几张、最老多少天」
 *     + 一个可执行动作（关闭 / 降级 / 归档），**不得**复用截断码那套「已知道可忽略」的
 *     通用免责（那会把「该动手了」读成「知道了就行」）。`ttlMs` 同为 **24h**（一天提醒
 *     一次足够，不追着喊）。
 *   - **stale 与 truncated 是两个维度**：stale 只产 hint、**不参与 digest 的 `truncated`
 *     布尔**（后者严格表示「某段被 limit 截断」）。两者可能同响应同时命中，各自独立送达
 *     （code 不同 ⇒ 内核的「同响应同 code 同键只取首条」不会互相挤掉）。
 *   - **`limit=0` 不参与截断判定**：`0` 是「显式要求空段」（board.service 既有惯例），
 *     不是截断——判定由调用方（service）在做，本文件只负责「已判定为截断」后的构造。
 *   - **`suggestedParams` 给的是「该段自己的 limit」**：取 `min(totalCount, 50)`——50 是
 *     接口上限（shared `BOARD_DIGEST_MAX_SECTION_LIMIT`），本端点**没有 offset 分页**；
 *     `capped=true` 时超出上限的部分取不到，文案与参数都不承诺「拉全」。
 *   - **分层阈值单源 = shared `BOARD_STALE_SLA_DAYS`**：文案里的 1/3/14 天由它插值生成，
 *     本文件与 service 的 cutoff 都不得另写数字。
 *   - **改码名 = 观测断裂**：code 是稳定标识（日志按 code 聚合）；改名同步注册表 + 本文件
 *     + 两侧守卫 spec。
 *
 * [关联代码]
 *   - ./board.service.ts — 唯一生产消费者（getDigest 内判定截断段 / 统计 stale 后调用构造器）
 *   - ./board.controller.ts — actorId 透传（否则去重键落 'system' 全局共享）
 *   - ../hints/hint-registry.ts — `BOARD_DIGEST_DEFINITIONS`（元数据登记，字面量内联）
 *   - ../hints/hint-emit.ts — `HintEmitProfile`（本文件装配的接口来源）
 *   - packages/shared/src/constants/limits.ts — `BOARD_STALE_SLA_DAYS`（分层阈值单源）
 *
 * [铁律关联] #11(注释强制) #17(测试契约) #20(契约即设计) #25(类型前置)
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 新增码 ⇒ 本文件四件套 + 注册表 + 守卫 spec 齐步
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
import {
  BOARD_DIGEST_MAX_SECTION_LIMIT,
  BOARD_STALE_SLA_DAYS,
  type BoardStalePriority,
  type HintActionData,
} from '@agent-chamber/shared';
import { makeHintCandidate, type HintCandidate } from '../hints/hint-core';
import type { HintEmitProfile } from '../hints/hint-emit';
// 去重窗口长度 / 族归属的单源 = 注册表（`HintDefinition.ttlMs` / `family`）——profile
// 只做委托，不写死数字（P1-1：缺 `ttlOf` 钩子会让 `hint-emit` 落 6h 缺省，声明窗口静默失效）
import { hintFamilyOf, hintTtlOf } from '../hints/hint-registry';

/** board digest 机器码（命名 = 领域前缀 + snake_case；**稳定标识，禁改名**） */
export const BOARD_HINT = {
  /** digest 某段被 limit 截断（且调用方未显式传该段 limit）→ 分页教学 */
  DIGEST_TRUNCATED: 'board_digest_truncated',
  /** 按优先级分层的「超期未处理」汇总（B1101；只产 hint，不进数据段、不影响 truncated） */
  TASK_STALE: 'board_task_stale',
} as const;

/** 码值联合（`BOARD_HINT` 派生——不手写第二份字面量） */
export type BoardHintCode = (typeof BOARD_HINT)[keyof typeof BOARD_HINT];

/** 全部码（数组序 = 注册表同源守卫的比较基准） */
export const BOARD_HINT_CODES: readonly BoardHintCode[] = Object.values(BOARD_HINT);

/** 埋点产出面（开放词表值；注册表 `ownerSurface` 同值） */
export const BOARD_HINT_SURFACE = 'board_digest';

/**
 * 单档 stale 统计（`buildBoardStaleHint` 的入参 / `data` 的单档形状）。
 *
 * @property count 该优先级下「超期未处理」的任务数（**0 也输出**——形状可预测，消费方
 *   不需要判键存在性）
 * @property oldestDays 其中**最老一张的「创建至今」天数**（向下取整；`count=0` 时为 0，
 *   二者不会混淆——一旦命中就必然 ≥ 该档 SLA 天数）。**口径是 `created_at`，不是最近
 *   更新**：长任务（in_progress 超过 SLA）同样会计入，消费方不得读成「这张卡没人动」
 */
export interface BoardStalePriorityStat {
  count: number;
  oldestDays: number;
}

/**
 * 按优先级分层的超期统计（p0/p1/p2 三档恒在；p3 不参与——它的语义就是「不急」）。
 *
 * 与 `BOARD_STALE_SLA_DAYS` 的键集合同源（`BoardStalePriority` 派生自那张表），
 * 漏一档即编译期报错。
 */
export type BoardStaleStats = Record<BoardStalePriority, BoardStalePriorityStat>;

/**
 * digest 段 → 该段自己的 limit 查询参数名（`BoardDigestQueryDto`）。
 *
 * 键集合 = digest 全部**可截断**段（`versions` 的 limit 是 `versionLimit`）。
 * 与 `board.service.getDigest` 的段顺序一致，服务层按本表反查「哪一段截断了」。
 */
export const BOARD_DIGEST_SECTION_LIMIT_PARAM = {
  nextUp: 'openLimit',
  risks: 'riskLimit',
  recentDone: 'doneLimit',
  docs: 'docsLimit',
  versions: 'versionLimit',
} as const;

/** digest 可截断段（`BOARD_DIGEST_SECTION_LIMIT_PARAM` 的键联合） */
export type BoardDigestTruncatedSection = keyof typeof BOARD_DIGEST_SECTION_LIMIT_PARAM;

/** code → 文案（**单源**，禁在 service 里手写） */
export const BOARD_HINT_MESSAGES: Record<BoardHintCode, string> = {
  [BOARD_HINT.DIGEST_TRUNCATED]:
    'board digest 有一段被 limit 截断（已够用可忽略）。单段单次最多返回 ' +
    `${BOARD_DIGEST_MAX_SECTION_LIMIT} 条：全量条数与本次返回数见 data.totalCount / ` +
    'data.returnedCount；要取到允许的上限，带上该段自己的 limit 参数重调本端点' +
    '（limit=0 表示不要该段），参数见 data.suggestedParams。本端点没有 offset 分页，' +
    '超过该上限的部分取不到。',
  // 分层天数由 shared 常量插值生成（**不在文案里另写 1/3/14 字面量**——改阈值时
  // 文案与查询 cutoff 必须同时生效，否则提示说的数和筛出来的集合互相打脸）
  [BOARD_HINT.TASK_STALE]:
    'board 有按优先级超期未处理的任务：' +
    `P0 超过 ${BOARD_STALE_SLA_DAYS.p0} 天、P1 超过 ${BOARD_STALE_SLA_DAYS.p1} 天、` +
    `P2 超过 ${BOARD_STALE_SLA_DAYS.p2} 天仍停在「未开始 / 进行中 / 待评审」。` +
    '各优先级的张数与最老一张的「创建至今」天数见 data.p0 / data.p1 / data.p2' +
    '（count / oldestDays；count=0 的优先级也列出）。' +
    'oldestDays 从创建时刻起算，不代表最近无人更新——进行中的长任务也会命中。' +
    '下一步：确认这些卡是否还需要，再看是否有可关闭、可降级（调整优先级）或可归档的；' +
    '可用 task_controller_find_all（按 boardId + status 分批拉取）后按 created_at 自行' +
    '筛出超期卡；无权改动就把结论写进卡评论或上报。' +
    'blocked 状态的卡不在本提醒范围内——那是有人在等，不属于「久悬未决」。',
};

/**
 * board 侧给通用内核的**领域侧配置**（与 docspace `DOC_HINT_PROFILE` 同款角色）。
 *
 * `familyOf` 委托注册表（`hintFamilyOf`）：族归属的单源是 `BOARD_DIGEST_DEFINITIONS`
 * ——截断码 `'read'`（读侧「这段被截断了怎么拿全」）、超期码 `'board'`（看板任务纪律），
 * 本文件不写死任何族名（两处同值由守卫 spec 钉）。
 *
 * ⚠️ **`ttlOf` 必须挂**（P1-1）：`hint-emit` 取 `profile.ttlOf?.(code)`，缺钩子 ⇒ 传
 * undefined ⇒ dedup 落 **6h 缺省**，注册表声明的 **24h**（两条码同为教学/低频窗口）静默失效。
 * 单源仍是注册表——provider/in-service 侧一律委托 `hintTtlOf`，不在 profile 里写死数字。
 */
export const BOARD_HINT_PROFILE: HintEmitProfile<BoardHintCode> = {
  resolveMessage: (candidate: HintCandidate<BoardHintCode>) =>
    candidate.message ?? BOARD_HINT_MESSAGES[candidate.code],
  // 族归属单源 = 注册表（逐 code 解析；不在此写死 'read'）
  familyOf: (code) => hintFamilyOf(code),
  // 去重窗口长度单源 = 注册表（两条 code 都声明 24h）；缺本钩子 ⇒ 静默落 6h 缺省
  ttlOf: (code) => hintTtlOf(code),
};

/**
 * 构造 digest 截断候选（**纯函数**，零 IO、永不抛）。
 *
 * `data` 是消费方的结构化出口（**不要解析 message**）：
 * - 领域声明键：`{ boardId, section, returnedCount, totalCount, capped, remaining }`；
 * - 可选动作键：`{ suggestedTool, suggestedParams }`。
 *
 * `suggestedParams[limitParam] = min(totalCount, 50)`：`limit` 的接口上限是 50（见
 * {@link BOARD_DIGEST_MAX_SECTION_LIMIT}），本端点**没有 offset 分页**——`capped=true`
 * 时剩余条目无法经本端点取到，`suggestedParams` 不得伪装成能拉全。
 *
 * @param boardId 看板 ID（**去重资源键** = boardId：同一看板 24h 内提醒一次；
 *   也是为什么 controller 必须把 actorId 透传下 service——否则去重键退化成全局 'system'）
 * @param section 被截断的段
 * @param returnedCount 该段**实际返回**的条目数
 * @param totalCount 该段**全量**条目数
 */
export function buildBoardDigestTruncatedHint(
  boardId: string,
  section: BoardDigestTruncatedSection,
  returnedCount: number,
  totalCount: number,
): HintCandidate<BoardHintCode> {
  const limitParam = BOARD_DIGEST_SECTION_LIMIT_PARAM[section];
  const suggestedLimit = Math.min(totalCount, BOARD_DIGEST_MAX_SECTION_LIMIT);
  const action: HintActionData = {
    suggestedTool: 'get_board_digest',
    suggestedParams: { boardId, [limitParam]: suggestedLimit },
  };
  return makeHintCandidate(BOARD_HINT.DIGEST_TRUNCATED, 'suggestion', boardId, {
    boardId,
    section,
    returnedCount,
    totalCount,
    // capped = 即使给到单段上限也拿不全（本端点无 offset 分页）
    capped: totalCount > BOARD_DIGEST_MAX_SECTION_LIMIT,
    // remaining = 本次响应未返回的条目数（结构化口径，消费方不该自己减）
    remaining: totalCount - returnedCount,
    ...action,
  });
}

/**
 * 构造「超期未处理」汇总候选（**纯函数**，零 IO、永不抛）。
 *
 * `data` 形状固定为 `{ boardId, p0, p1, p2 }`——每档 `{ count, oldestDays }`，
 * **count=0 的档也保留**（消费方按固定键读，不需要判键存在性）。p3 不出现：
 * p3 的语义就是「不急」，提醒它等于把「不急」当成违约。
 *
 * 汇总一条而不是每张卡一条：hint 是「该看一眼了」的信号，不是待办清单；按卡产出会
 * 在拥堵的看板上把 ≤3 名额吃光，还会让 Agent 逐条追问每张卡。
 *
 * `oldestDays` 由调用方按 `MIN(created_at)` 与当前时刻算出（向下取整），本构造器只做
 * 形状组装——不取时间、不查库，因此可在任何时刻被单测直接调用。
 *
 * @param boardId 看板 ID（**去重资源键** = boardId：同一看板 24h 内提醒一次）
 * @param stats 分层统计（p0/p1/p2 三档齐备，见 {@link BoardStaleStats}）
 */
export function buildBoardStaleHint(
  boardId: string,
  stats: BoardStaleStats,
): HintCandidate<BoardHintCode> {
  return makeHintCandidate(BOARD_HINT.TASK_STALE, 'suggestion', boardId, {
    boardId,
    // 逐档显式拷贝（不展开 stats）：data 的键集合是消费契约，必须钉死在三个已知档位上，
    // 让未来往 stats 里加字段的人不会顺手把它泄进响应形状
    p0: { count: stats.p0.count, oldestDays: stats.p0.oldestDays },
    p1: { count: stats.p1.count, oldestDays: stats.p1.oldestDays },
    p2: { count: stats.p2.count, oldestDays: stats.p2.oldestDays },
  });
}
