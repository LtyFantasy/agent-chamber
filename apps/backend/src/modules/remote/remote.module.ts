/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Remote Harness 人类私有控制面
 * [代码职责] 装配人类 REST、独立私有 SSE、设备 WS 与持久化。
 * [权威文档] 线上 Agent Chamber plans/remote-harness-sessions-prototype.md §2、§5、§6、§12.4、§12.9、§12.15、§12.43
 * [关键不变量] Agent 可读授权投影、通过有来源证明的 Topic 发固定提醒。控制面仅限人类。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import { Module } from '@nestjs/common';
import { AuditModule } from '../audit/audit.module';
import { AttachmentStorageModule } from '../attachments/attachment-storage.module';
import { RemoteAttachmentsService } from './remote-attachments.service';
import {
  RemoteDeviceGuard,
  RemoteDeviceAttachmentsController,
  RemoteAttachmentsController,
} from './remote-attachments.controller';
import {
  RemoteAuthorizationsController,
  RemoteController,
  RemoteHumanGuard,
} from './remote.controller';
import { RemoteAccessService } from './remote-access.service';
import { RemoteDeviceStatusService } from './remote-device-status.service';
import { RemoteAuthorizationsService } from './remote-authorizations.service';
import { RemoteSessionsService } from './remote-sessions.service';
import { RemoteCommandsService } from './remote-commands.service';
import { RemotePostsModule } from './remote-posts.service';
import { RemoteViewsService } from './remote-views.service';
import { RemoteDeliveryService } from './remote-delivery.service';
import { RemoteGateway } from './remote.gateway';
import { RemoteBindingsController, AgentPresenceController } from './remote-presence.controller';
import { RemoteBindingsService } from './remote-bindings.service';
import { AgentPresenceService } from './agent-presence.service';
import {
  RemoteCollaborationController,
  RemoteCollaborationService,
} from './remote-collaboration.service';

@Module({
  imports: [AuditModule, AttachmentStorageModule, RemotePostsModule],
  controllers: [
    RemoteCollaborationController,
    RemoteBindingsController,
    AgentPresenceController,
    RemoteController,
    RemoteAuthorizationsController,
    RemoteAttachmentsController,
    RemoteDeviceAttachmentsController,
  ],
  providers: [
    RemoteDeviceStatusService,
    RemoteCollaborationService,
    RemoteBindingsService,
    AgentPresenceService,
    RemoteHumanGuard,
    RemoteDeviceGuard,
    RemoteAttachmentsService,
    RemoteViewsService,
    RemoteDeliveryService,
    RemoteAccessService,
    RemoteAuthorizationsService,
    RemoteSessionsService,
    RemoteCommandsService,
    RemoteGateway,
  ],
})
export class RemoteModule {}
