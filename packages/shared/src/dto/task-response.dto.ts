import { MilestoneStatus } from '../enums';
import type { TaskDocLinkItem } from './docspace-response.dto';

/**
 * 任务列表 q= 检索的零命中/弱命中引导原文（`GET /tasks?q=` 信封 `hint` 字段单源；
 * 形态对齐 `EXPERIENCE_ZERO_HIT_HINT`——消费方 Agent 的行为指令，必须逐字稳定；
 * 检索中文根治批次 1-b，计划 v1.5 §2.6 + 主脑裁决 #1「task q= 信封加性 hint? 键」）。
 */
export const TASK_SEARCH_ZERO_HIT_HINT =
  'No tasks matched. Try a shorter 2-4 character keyword from the task title, or anchor ' +
  'on an exact identifier (file/symbol name). Paraphrase mismatches (same concept, ' +
  'different wording) are a known v1 boundary — they need v3 semantic retrieval.';

/**
 * 任务检索弱命中线（本页最高 rank 低于本值时附带 `TASK_SEARCH_ZERO_HIT_HINT`）。
 *
 * 取值 = `DOC_SEARCH_STRONG_HIT_SCORE`（0.3）的**基准尺度直用**，不做 W1 换算——task
 * q= 的 rank 通道是裸 `ts_rank_cd`（未乘 `SEARCH_TS_W1`，见 task.service.ts 的
 * `addSelect(searchGroup.scoreExpr, 'rank')`），尺度自始至终没变。
 *
 * 为什么单独立名（2026-09-26 批次 1-d2，主脑裁决 R4）：doc-search 侧活阈值已改为
 * `基准 × SEARCH_TS_W1`，两侧尺度分家；继续复用 `DOC_SEARCH_*` 会让"改一边静默影响
 * 另一边"（1-b 现场决定 #5 跨域复用坑），故两侧各持具名常量。
 */
export const TASK_SEARCH_WEAK_HIT_SCORE = 0.3;

/**
 * 任务摘要
 */
export interface TaskSummary {
  /** 任务 ID */
  id: string;
  /** 任务标题 */
  title: string;
  /** 任务状态 */
  status: string;
  /** 优先级 */
  priority: string;
  /** 分配对象 ID */
  assigneeId?: string | null;
  /** 分配对象类型 */
  assigneeType?: string | null;
  /** 分配对象名称 */
  assigneeName?: string | null;
  /** 软删时间；非空 = 该 assignee 已删除，assigneeName 仍可显示（历史归因保留） */
  assigneeDeletedAt?: string | null;
  /** 排序位置 */
  position?: number;
  /** 截止日期 */
  dueDate?: string | Date | null;
  /** 标签列表（数据库存储为 TEXT[]） */
  labels?: string[] | null;
  /** 里程碑 ID */
  milestoneId?: string | null;
  /** 所属看板 ID（由 list.boardId 推断，非数据库直接字段） */
  boardId?: string | null;
  /** 所属列 ID（Task 实体直接列；findAll 白名单显式输出，消除类型↔运行时漂移） */
  listId?: string | null;
  /** 所属看板名称（由 list→board join 部分水合派生） */
  boardName?: string | null;
  /** 所属列名称（由 list join 部分水合派生） */
  listName?: string | null;
  /** 关联话题 ID */
  topicId?: string | null;
  /** 是否有阻塞项 */
  hasBlockers?: boolean;
  /** 评论数量 */
  commentCount?: number;
  /** 活动数量 */
  activityCount?: number;
  /** 创建时间 */
  createdAt?: string | Date;
  /** 更新时间 */
  updatedAt?: string | Date;
}

/**
 * 任务依赖项
 * findOne 响应中 dependsOnTask / task 仅包含 {id, title, status} 摘要（非完整 Task 实体）。
 */
export interface TaskDependencyItem {
  /** 依赖 ID */
  id: string;
  /** 任务 ID */
  taskId: string;
  /** 被依赖的任务 ID */
  dependsOnTaskId: string;
  /** 依赖类型 */
  type: 'blocks' | 'relates_to' | 'duplicates';
  /** 创建时间 */
  createdAt: string | Date;
  /** 被依赖的任务 */
  dependsOnTask?: TaskSummary;
  /** 当前任务 */
  task?: TaskSummary;
}

/**
 * 任务详情（聚合视图）
 * 包含 Task + dependencies + blockers。评论/活动按需通过 GET /tasks/:id/comments、/activities 独立获取。
 */
export interface TaskDetail extends TaskSummary {
  /** 当前 actor 的任务写权限，仅 GET /tasks/:id?includeEditPermission=true 返回。 */
  canEdit?: boolean;
  /** 所属看板 ID（由 listId 推断，非数据库直接字段） */
  boardId?: string;
  /** 所属列 ID */
  listId: string;
  /** 关联话题 ID */
  topicId?: string | null;
  /** 创建者 ID */
  createdBy?: string;
  /** 检查清单 */
  checklist?: ChecklistItem[];
  /** 附件列表 */
  attachments?: Attachment[];
  /** 依赖列表 */
  dependencies?: TaskDependencyItem[];
  /** 被依赖列表 */
  dependents?: TaskDependencyItem[];
  /** 阻塞项列表 */
  blockers?: TaskDependencyItem[];
  /** 里程碑 */
  milestone?: Milestone;
  /** 关联文档列表（join 时过滤已删除文档和空间） */
  docs?: TaskDocLinkItem[];
  /** 任务描述（详情视图显式保留） */
  description: string | null;
  /**
   * 描述内容 SHA-256（sha256(description ?? '')，乐观锁 token；计算字段，无 DB 列）。
   * 供 PATCH /tasks/:id/description 的 expectedDescriptionHash 前提捕获。
   */
  descriptionHash?: string;
}

/**
 * 标签
 */
export interface Label {
  /** 标签 ID */
  id: string;
  /** 标签名称 */
  name: string;
  /** 标签颜色 */
  color: string;
}

/**
 * 检查清单项
 */
export interface ChecklistItem {
  /** 项 ID */
  id: string;
  /** 文本内容 */
  text: string;
  /** 是否已完成 */
  checked: boolean;
  /** 排序顺序 */
  order: number;
}

/**
 * 附件
 */
export interface Attachment {
  /** 附件名称 */
  name: string;
  /** 附件 URL */
  url: string;
  /** 文件大小 */
  size: number;
  /** MIME 类型 */
  mimeType: string;
}

/**
 * 评论
 */
export interface Comment {
  /** 评论 ID */
  id: string;
  /** 作者 ID */
  authorId: string;
  /** 作者名称 */
  authorName: string;
  /** 作者类型 */
  authorType: 'human' | 'agent' | 'system';
  /** 评论内容 */
  content: string;
  /** 创建时间 */
  createdAt: string | Date;
}

/**
 * 活动记录
 */
export interface Activity {
  /** 记录 ID */
  id: string;
  /** 动作类型 */
  action: string;
  /** 执行者 ID */
  actorId: string;
  /** 执行者名称 */
  actorName: string;
  /** 软删时间；非空 = 执行者已删除，actorName 仍可显示（历史归因保留） */
  actorDeletedAt?: string | null;
  /** 详情 */
  details?: Record<string, unknown>;
  /** 创建时间 */
  createdAt: string | Date;
}

/**
 * 里程碑（v1.42 起可承载 Release 信息）
 * 列表投影（findAll）：body → bodySnippet(300 字符)，不返回 deployMeta；
 * 详情（findOne / deployed 端点响应）：body 与 deployMeta 全量返回。
 */
export interface Milestone {
  /** 里程碑 ID */
  id: string;
  /** 里程碑名称 */
  name: string;
  /** 里程碑描述 */
  description?: string | null;
  /** 关联看板 ID */
  boardId?: string | null;
  /** 里程碑状态 */
  status: MilestoneStatus;
  /** 开始日期 */
  startDate?: string | Date | null;
  /** 目标日期 */
  targetDate?: string | Date | null;
  /** 创建者 Actor ID（human/agent 通用；历史数据为 null） */
  creatorId?: string | null;
  /** Release 版本号（null = 普通里程碑） */
  version?: string | null;
  /** Release 变更说明全量（仅详情返回） */
  body?: string | null;
  /** Release 变更说明摘要（仅列表投影：body 前 300 字符） */
  bodySnippet?: string | null;
  /** 部署元数据（anchors/backup/migrations，仅详情返回；写入只经 deployed 端点合并） */
  deployMeta?: Record<string, unknown> | null;
  /** 最近一次部署时间（deployed 端点写入） */
  deployedAt?: string | Date | null;
  /** 验收时间（PATCH status=verified 时写入） */
  verifiedAt?: string | Date | null;
  /** 统计信息 */
  stats?: {
    total: number;
    done: number;
    inProgress: number;
    open: number;
  };
  /** 创建时间 */
  createdAt?: string | Date;
  /** 更新时间 */
  updatedAt?: string | Date;
}

/**
 * 任务及其依赖关系（Service 层 plain object）
 * 由 toPlain() 从 TypeORM Task 实体展开得到
 */
export interface TaskWithDependencies extends TaskSummary {
  /** 所属看板 ID */
  boardId?: string;
  /** 所属列 ID */
  listId?: string;
  /** 关联话题 ID */
  topicId?: string | null;
  /** 创建者 ID */
  createdBy?: string;
  /** 依赖列表 */
  dependencies?: TaskDependencyItem[];
  /** 被依赖列表 */
  dependents?: TaskDependencyItem[];
  /** 阻塞项列表 */
  blockers?: TaskDependencyItem[];
}
