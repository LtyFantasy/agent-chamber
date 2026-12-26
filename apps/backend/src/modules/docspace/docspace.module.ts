/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] DocSpace 模块与持久传输基础服务装配。
 * [代码职责] 注册现有文档服务、持久传输存储/租约、pipeline、轮询worker和HTTP控制面。
 * [权威文档] 线上 docs/api-definition.md §16.4、§16.8（DocSpace 图例窄写与概览 hash）。
 * [传输文档] 线上 Agent Chamber docs/modules/docspace-transfer.md；plans/docspace-unified-zip.md v1.1。
 * [关键不变量] transfer 不注入 raw attachment storage；不另建外部队列或执行编排引擎。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { DocTransferPersistenceService } from './transfer/transfer-persistence.service';
import { DocTransferRuntime } from './transfer/transfer-runtime.service';
import { DocTransferService } from './transfer/doc-transfer.service';
import { DocTransferPipeline } from './transfer/transfer-pipeline.service';
import { DocTransferWorker } from './transfer/transfer-worker.service';
import { DocTransferController } from './doc-transfer.controller';
import { Module, forwardRef } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { DocSpaceService } from './docspace.service';
import { DocSpaceDescriptionService } from './docspace-description.service';
import { DocService } from './doc.service';
import { DocMoveService } from './doc-move.service';
import { DocRenameService } from './doc-rename.service';
import { DocLinksService } from './doc-links.service';
import { DocBundleService } from './doc-bundle.service';
import { DocSpaceController } from './docspace.controller';
import { DocController } from './doc.controller';
import { DocCategoryController } from './doc-category.controller';
import { DocSpace } from '../../database/entities/doc-space.entity';
import { DocSpaceMember } from '../../database/entities/doc-space-member.entity';
import { DocCategory } from '../../database/entities/doc-category.entity';
import { Doc } from '../../database/entities/doc.entity';
import { DocSection } from '../../database/entities/doc-section.entity';
import { DocVersion } from '../../database/entities/doc-version.entity';
import { IdempotencyRecord } from '../../database/entities/idempotency-record.entity';
import { TaskDocLink } from '../../database/entities/task-doc-link.entity';
import { Agent } from '../../database/entities/agent.entity';
import { User } from '../../database/entities/user.entity';
// JwtOrApiKeyGuard 的 ApiKeyRepository 依赖要求模块内注册 ApiKey 实体（BoardModule 同款先例）
import { ApiKey } from '../../database/entities/api-key.entity';
import { Actor } from '../../database/entities/actor.entity';
import { Board } from '../../database/entities/board.entity';
import { Topic } from '../../database/entities/topic.entity';
import { AuditLog } from '../../database/entities/audit-log.entity';
import { Event } from '../../database/entities/event.entity';
import { BoardModule } from '../board/board.module';
import { EventModule } from '../event/event.module';
import { AuditModule } from '../audit/audit.module';
import { DocSearchService } from './doc-search.service';
import { DocRouteService } from './doc-route.service';
import { DocRouteController } from './doc-route.controller';
import { RouteHealthService } from './route-health.service';
// hint 去重窗口 / 信封接线 / 埋点已抽到 modules/hints/（阶段一抽核）：
// HintDedupService 由 @Global 的 HintsModule 提供（**单例**），本模块不再本地注册
import { DocRoute } from '../../database/entities/doc-route.entity';
// Diagram IR v1（plan diagram-ir-v1-plan.md §4/§7 Phase 1）
import { DiagramService } from './diagram.service';
import { DiagramRendererService } from './diagram-renderer.service';
import { DiagramController } from './diagram.controller';
import { AttachmentModule } from '../attachments/attachment.module';
import { JudgmentModule } from '../judgment/judgment.module';

/**
 * DocSpace 模块。
 *
 * ⚠️ **双向 forwardRef（P2 批 5，plan §0 arch M1）**：本模块 `imports: [forwardRef(() => AttachmentModule)]`
 * 只为 bundle 的媒体段（DocBundleService 注入 AttachmentService 门面），而
 * AttachmentModule 早已 forwardRef 引用本模块（doc 绑定写校验）。
 * 代价 = 模块图不再是单向 DAG，Nest 需靠 forwardRef 解环——收益 = bundle 归属不动
 * （导出/导入编排留在 docspace，媒体实现留在 attachments，不为了"无环"把 bundle 挪走）。
 * gitnexus 复核：除本对外无其他环；构造器侧无 provider 互依，故无需 @Inject(forwardRef)。
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([
      DocSpace,
      DocSpaceMember,
      DocCategory,
      Doc,
      DocSection,
      DocVersion,
      // v1.63.0：DocSpace 写族幂等记录（doc.service / doc-move.service 注入）
      IdempotencyRecord,
      TaskDocLink,
      DocRoute,
      Agent,
      User,
      ApiKey,
      Actor,
      Board,
      Topic,
      AuditLog,
      Event,
    ]),
    BoardModule,
    EventModule,
    AuditModule,
    // 判别内核（v1.85.0 批次 3）：搜索重排的闸门/调用/日志行都走内核的通用编排
    // （`JudgmentRunnerService`）。方向是单向的：内核不认识 docspace。
    JudgmentModule,
    // bundle formatVersion 2 媒体段（P2 批 5）：媒体读写全在 attachments 模块内聚，
    // 本模块只消费门面——双向 forwardRef 的代价说明见类注释
    forwardRef(() => AttachmentModule),
  ],
  providers: [
    // One PG-backed polling worker; disk identity and leases arbitrate other processes.
    DocTransferPersistenceService,
    DocTransferRuntime,
    DocTransferService,
    DocTransferPipeline,
    DocTransferWorker,
    DocSpaceService,
    DocSpaceDescriptionService,
    DocService,
    DocMoveService,
    // 存量治理写服务（3 期，v1.92.0-dev）：tag rename/merge + category merge 的唯一写通道
    // （docs 批量改写 + 词表 alias 声明 + 软引用修正 + 汇总审计）
    DocRenameService,
    // 全空间入链反扫内核（v1.90.0-dev backlinks 批次）：DocMoveService 与
    // DocController(/docs/:id/backlinks) 共用；漏注册 → 启动即抛未解析依赖
    DocLinksService,
    DocSearchService,
    DocRouteService,
    RouteHealthService,
    DocBundleService,
    // 注：hint 去重窗口（HintDedupService）已迁至 @Global 的 HintsModule 提供——
    // 五个消费方（doc / doc-move / doc-search / doc-route / docspace）仍共享**同一份**
    // 进程单例，注入代码不变；**禁止**在本模块再注册一次（会得到第二份窗口 = 去重静默失效）
    // Diagram IR v1：渲染门（DocService upsertCore diagram 分支依赖）+ 端点业务服务
    DiagramRendererService,
    DiagramService,
  ],
  controllers: [
    DocTransferController,
    DocSpaceController,
    DocController,
    DocCategoryController,
    DocRouteController,
    DiagramController,
  ],
  exports: [DocSpaceService, DocService, DocSearchService, RouteHealthService],
})
export class DocSpaceModule {}
