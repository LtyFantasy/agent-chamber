/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 看板及任务计数
 * [代码职责] 看板持久化。两个统计值由 PostgreSQL 维护，禁止旧实体的 save 覆盖。
 * [权威文档] Agent Chamber DocSpace docs/database.md §4.8、§7.2.8，docs/api-definition.md §10.1
 * [关键不变量] 仅有效列、未删除任务计数。done 计入完成数。
 * [关联代码] 1793000000000-ReconcileBoardTaskCounts.ts、BoardService、DashboardService
 * [修改检查] 检查实体和迁移一致性，执行 test/board-task-counts.e2e-spec.ts 与 migration-drift。
 * =============================================================================
 */
import {
  Entity,
  PrimaryGeneratedColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  DeleteDateColumn,
  ManyToOne,
  JoinColumn,
  OneToMany,
  Index,
} from 'typeorm';
import { ActorType } from '@agent-chamber/shared';
import { Topic } from './topic.entity';
import { BoardList } from './board-list.entity';

@Entity('boards')
@Index(['topicId'])
@Index(['creatorId'])
export class Board {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'uuid', nullable: true, name: 'topic_id' })
  topicId: string | null;

  @Column({ type: 'varchar', length: 100, nullable: false })
  name: string;

  @Column({ type: 'text', nullable: true })
  description: string | null;

  @Column({ type: 'varchar', length: 7, default: '#6366f1' })
  color: string;

  @Column({ type: 'uuid', nullable: false, name: 'creator_id' })
  creatorId: string;

  /** 创建者类型，已从数据库列转为内存字段，由 Service 在需要时填充 */
  creatorType: ActorType;

  @Column({ type: 'jsonb', default: { archived_lists_visible: false, allow_wip_limit: true } })
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  settings: Record<string, any>;

  @Column({ type: 'int', default: 0, update: false, name: 'task_count' })
  taskCount: number;

  @Column({ type: 'int', default: 0, update: false, name: 'completed_task_count' })
  completedTaskCount: number;

  @CreateDateColumn({ type: 'timestamptz', name: 'created_at' })
  createdAt: Date;

  @UpdateDateColumn({ type: 'timestamptz', name: 'updated_at' })
  updatedAt: Date;

  @DeleteDateColumn({ type: 'timestamptz', nullable: true, name: 'deleted_at', select: false })
  deletedAt: Date | null;

  @ManyToOne(() => Topic, (topic) => topic.boards, { onDelete: 'SET NULL', nullable: true })
  @JoinColumn({ name: 'topic_id' })
  topic: Topic | null;

  @OneToMany(() => BoardList, (list) => list.board)
  lists: BoardList[];
}
