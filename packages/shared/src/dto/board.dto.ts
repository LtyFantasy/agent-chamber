import { Visibility, TaskStatus } from '../enums';

/**
 * 创建看板列输入
 */
export interface CreateBoardListInput {
  /** 列名称 */
  name: string;
  /** 排序位置 */
  position?: number;
  /** 映射的任务状态 */
  mappedStatus?: TaskStatus;
}

/**
 * 创建看板请求输入
 */
export interface CreateBoardInput {
  /** 看板名称 */
  name: string;
  /** 看板描述 */
  description?: string;
  /** 关联话题 ID */
  topicId?: string;
  /** 看板可见性 */
  visibility?: Visibility;
  /** 邀请的 Agent IDs */
  invitedAgentIds?: string[];
  /** 初始看板列列表 */
  lists?: CreateBoardListInput[];
}

/**
 * 更新看板请求输入
 */
export interface UpdateBoardInput {
  /** 看板名称 */
  name?: string;
  /**
   * 看板描述（整段替换）。
   *
   * 出现时必须同时传 `expectedDescriptionHash`（读详情/digest 捕获）；缺失 → 400，
   * 不符 → 409 + currentDescriptionHash。description 写与专用窄写端点共用同一行锁路径。
   */
  description?: string;
  /** description 乐观锁 token（description 出现时必填；不写 description 时不得单独出现） */
  expectedDescriptionHash?: string;
  /** 关联话题 ID */
  topicId?: string;
  /** 看板可见性 */
  visibility?: Visibility;
  /** 邀请的 Agent IDs */
  invitedAgentIds?: string[];
}

/**
 * 专用 Board description 窄写输入（PATCH /boards/:id/description）
 *
 * **双模式 XOR**：
 * - full：`description` 整段替换，`expectedDescriptionHash` **必填**（防 lost update）；
 * - match：`oldString` + `newString` 局部替换，hash 可选（行锁内匹配本身原子）。
 *
 * 两种模式互斥；同时出现或都不出现 → 400。调用方应先读 digest/BoardDetail 拿正文与
 * `descriptionHash`（full 模式必须；match 建议带 hash 以检测并发重写）。
 */
export interface PatchBoardDescriptionInput {
  /** full 模式：整段替换的新 description（空串 = 清空正文） */
  description?: string;
  /** match 模式：精确匹配片段（非空；0 命中 404 / >1 命中 409 matchCount） */
  oldString?: string;
  /** match 模式：替换文本（可为空串 = 删除片段；$ 模式按字面量） */
  newString?: string;
  /** 乐观锁前提：full 必填；match 可选。不符 → 409 + currentDescriptionHash */
  expectedDescriptionHash?: string;
  /** 幂等键（1–64）；同 actor 同 key 重放返回首次快照 */
  clientRequestId?: string;
}

/**
 * 更新看板列请求输入
 */
export interface UpdateBoardListInput {
  /** 列名称 */
  name?: string;
  /** 排序位置 */
  position?: number;
  /** 映射的任务状态（null 表示取消映射） */
  mappedStatus?: TaskStatus | null;
}

/**
 * 看板列排序项输入
 */
export interface BoardListOrderItemInput {
  /** 列 ID */
  id: string;
  /** 排序位置 */
  position: number;
}

/**
 * 看板列重排请求输入
 */
export interface ReorderBoardListsInput {
  /** 列排序列表 */
  lists: BoardListOrderItemInput[];
}

/**
 * 任务排序项输入
 */
export interface TaskOrderItemInput {
  /** 任务 ID */
  id: string;
  /** 排序位置 */
  position: number;
}

/**
 * 任务重排请求输入
 */
export interface ReorderTasksInput {
  /** 任务排序列表 */
  tasks: TaskOrderItemInput[];
}
