/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 话题生命周期（创建/更新/状态流转/参与者/议程）+ 消息读写与响应投影
 *   - 附件与消息的绑定关系：attachmentIds 前置校验 → metadata.attachments **索引快照**
 *     （含静态 expiresAt/clientMimeType）→ 响应层投影（expired 实时纯函数，不 join 附件表）
 *   - 删除话题的连带清理（同一事务软删附件 + 一条汇总 audit）
 *
 * [代码职责]
 *   - TopicService：话题 CRUD 与状态机、参与者管理、消息发送/分页/未读、
 *     附件引用校验（validateAttachmentsForMessage）、投影（projectAttachments）、
 *     remove（连带软删附件）
 *
 * [关键不变量] 话题状态只按锁内的当前值流转。状态、消息各自与持久事件同事务，提交后发布。
 * [关联代码] topic.controller.ts 五个动作和 PATCH、event.service.ts persist/publish。
 * [关键不变量] 已读位置只前进。首次建行不覆盖冲突者，加入与标记已读按同一参与者行串行化。
 * [关联代码] test/unread-cursor.e2e-spec.ts，topic-participant.entity.ts。
 * [权威文档]
 *   - docs/api-definition.md §6.2、§6.4–6.8、§6.15、§6.22、§8.2；docs/architecture.md §3.2.2。
 * [关键不变量] 顶层 visibility 优先于兼容的 config.visibility。合并 DTO 不能清除私密标记。
 * [关联代码] test/topic-status.e2e-spec.ts（ValidationPipe、PG 持久化和非成员读权限）。
 *   - docs/api-definition.md §6.9、§6.14（参与者初始化和显式推进）
 *   - 主文档: docs/api-definition.md §6.11（闭区间校验与过滤均按数据库微秒全序）
 *   - 补充: docs/architecture.md §3.2.2 (Topic / Message), docs/spec.md §3.2 MessageType
 *   - 圆桌: docs/modules/roundtable-design.md §6/§7（seatLabel 单键透传 / wakePolicy effective 派生）
 *   - 活动日志插桩: plan shadowcat-sunspot-catwoman.md Phase 2（sendMessage 统一处理用户与系统消息；
 *     幂等 replay 不重复记；newData 白名单 {messageId, topicId, topicTitle}，content 黑名单）
 *   - 消息附件绑定: plan wiccan-carnage-rocket.md §4.1 + P1 投影（sendMessage 前置校验
 *     attachmentIds——全部存在(404/12000) + 上传者=发送者 + 绑定本 topic(403/12004)，
 *     通过则服务端覆盖写 metadata.attachments 索引；无 attachmentIds（含显式 []）
 *     时堵漏删除客户端自传的该键，索引只有「服务端背书|不存在」两态）。
 *     P1 起响应层投影恒存在 attachments: MessageAttachment[] 5 字段
 *     （contentUrl 由 buildContentUrl 派生），不透原始 metadata；与
 *     seatLabel/seatCoordinator 单键透传并存——attachments 恒存在是机器契约，
 *     勿按 seatLabel 条件缺省先例改回（见 topic-response.dto.ts JSDoc）。
 *     P2 批 1：索引条目增 required `hasThumbnail` 布尔，投影按 `=== true`
 *     追加条件第 6 键 thumbnailContentUrl（buildThumbnailUrl 派生；缺席 =
 *     无缩略图回退 contentUrl，永不为 null/空串）。
 *     v1.90.0-dev 附件 TTL 批（R2/R3）：索引条目再增静态事实 `expiresAt`（ISO 串/
 *     null=永久）与展示信息 `clientMimeType`；`expired` **不入索引**——它是
 *     `expiresAt < now()` 的响应时纯函数（过期与否随时间变化，入索引即失真），
 *     projectAttachments 实时计算。引用**已过期**附件发消息 → 400·12009。
 *     topic 软删 → remove() 同事务连带软删其全部附件 + 一条汇总 audit
 *     （cascade_delete_attachments；语义反转：此前成员仍可读附件，现在 404）。
 *   D5: canAccess() 已从 Service 删除，权限检查迁移到 Controller + TopicPolicy。
 *         Service 只做业务逻辑。见 memory/2026-06-05.md
 *   MINE-QUERY(v1.70): findAll 收到 mine=true 走 AccessQueryService.getMyTopicIds
 *         （creator+participant 去 open 源，participant 口径 = status IN invited/active
 *         对齐 unread SQL，admin 不短路）。缓存键 topic:mine:<actorKey> 前缀隔离。
 *
 * [踩坑索引] D-6(排序方向) B-1(type序列化) B-5(可见性控制) senderType映射 D5(权限迁移) B-50(列表权限过滤) B-55(QueryBuilder orderBy select 风险) E3(tie-break全序+markAsRead防回退+upsert修复) E3-fix(游标DB内行值比较+统计trigger单一事实源) OWNER-PROXY(sendMessage放行) JOINED-AT(joinedAt语义+upsert覆盖role) SYS-PARTICIPANT(参与者列表过滤system哨兵) R1(公共解析收口) A2.5(写入口assertActorUsable) R11(update只拦新增id) UNREAD-CURSOR(游标只经 markAsRead/digest 推进 + join/邀请游标初始化 + 首发 auto-join 例外) MENTIONS(写时提取+读面双点同步) PARTIAL-UPDATE(既有参与者行一律定点 update，禁整行 save) ATT-PROJ-SNAPSHOT(附件投影是发送时刻快照：直改附件行的 expires_at 不改写历史消息，expired 只在响应时按快照算) ATT-CASCADE(m5：删话题连带软删附件，删除入口的语义反转——成员不再可读)
 *
 * [铁律关联] #21(双层校验) #22(findOne 判空) #11(注释) #17(测试契约) #18(不变量检查) #4(文档优先) #12(文档联动)
 *
 * [凭证扫描挂点] sendMessage 在事务成功后扫描一次，含无键和系统消息。
 *   replay 分支在 catch 中提前返回 ⇒ 天然不扫；命中只落告警行 + 领域事实，正文不进观测面。
 *
 * [详细踩坑]（最多 5 条，按严重/最近排序）
 *   UNREAD-CURSOR: **游标只经 markAsRead / digest(markRead=true) 推进**（v1.96.0-dev
 *       未读语义批 D1 **行为变更**，取代 v1.69「发送即已读」）。发送消息不再推进
 *       发送者游标（ON CONFLICT 分支已整段删除 `last_read_message_id` CASE），
 *       也不再影响其他参与者——「我发了话」≠「我读完了之前的话」。
 *       删除是安全的：v1.85 起「自己发的消息算自己未读」已由**谓词**根治
 *       （buildUnreadMessageQb 的 sender_id 排除 + agent.service 的
 *       m.sender_id <> tp.participant_id），不再依赖发送时推进游标。
 *       **INSERT 分支保留 $3（显式例外）**：无参与者行的 actor 向 OPEN 话题首发 =
 *       auto-join，游标落本条 = 「加入点即已读点」，与 join() 初始化同语义；
 *       不吞可观测未读（agent 面无 per-topic unread 工具、human 详情页挂载即
 *       auto-markAsRead 先建行），唯一边缘「只读不 join 直调 getUnread」语义 =
 *       「从未读过本话题」，e2e 锁为契约。
 *       悬空锚点自愈窗口从「发送时」移到「读到时」（markAsRead 的 rows 空 →
 *       允许推进分支），unread-cursor e2e 用例⑤锁死。
 *       历史（v1.69 症状与修法）：原症状 = 自己发的消息算自己未读 + join/邀请后
 *       全历史未读（2026-08-28 Kimi-Kairos 反馈采纳）——修法是发送即已读
 *       （AUTO_JOIN_SQL $3 单调推进，含旧锚点软删 NOT EXISTS 逃生口）+
 *       join/邀请建行游标初始化（re-join 保留原游标 = 离开期间未读）；
 *       行值比较全部 DB 内完成（E3-fix 精度教训）。**v1.85 收口**：getUnread 的
 *       降级路径（无游标 / 锚点悬空）不再取 topic.messageCount，改真 COUNT 并统一
 *       带 sender 排除（buildUnreadMessageQb 单一谓词构造点）→ count/list/hasMore
 *       同口径，自发消息在任何路径下都不算自己未读。
 *       见 .kimi/plans/unread-cursor-semantics.md（v1.69 历史设计）。
 *   MENTIONS: `messages.mentions` 自 v1.96.0-dev 起**写时提取**（D3，发送两条写路径
 *       各回填一次，fail-open 写 []）并被**两个读面**消费（D4 双点同步，改任一侧必须
 *       同步另一侧 + unread-cursor / agent-unread 两个真 PG 套件）：
 *       ① buildUnreadMessageQb 的 `message.mentions @> :meMention::jsonb` 提及分支；
 *       ② agent.service findMyUnreadCounts 的 LEFT JOIN ON 子句内联谓词。
 *       键名单源 = shared NOTIFY_KEY_MENTIONS_ONLY（裸 SQL 走常量模板插值）。
 *       ⚠️ 存量 mentions 全 []（183/183，含 81 条带 @ 的历史消息）——**不回填**，
 *       历史 @ 在 mentions_only 下永不可见，经 hiddenUnreadCount + 公告披露。
 *   PARTIAL-UPDATE: **既有参与者行一律定点 `participantRepo.update()`，禁止整行 `save()`**
 *       （v1.96.0-dev 未读语义批 D9 + 终审 F1，共 9 处：markAsRead / join / leave /
 *       removeParticipant / inviteAgent / addEditor / removeEditor / uninviteAgent /
 *       uninviteUser）。根因：`save()` 把**读到的整行**（含 `notification_settings`）
 *       全列回写——本批引入 notification_settings 的首个写入者（PATCH
 *       notification-settings）后，「并发 PATCH 开静默」与「一次已读/加入/退出/邀请」
 *       交错时，后者会把前者刚写的收件偏好**静默翻回旧值**（用户的收件偏好被一次
 *       无关操作回滚）。修法：只把**本次语义真正改动的列**放进 update 载荷。
 *       ⚠️ 逐处列清单见各方法内注释；新增/修改既有行写路径时**必须**照此办理，
 *       并配 `expectPointUpdate`（载荷键集合精确 + 不含 notificationSettings + save 零调用）
 *       与 topic.service.spec.ts 的 F1 汇总白名单锁（新增列 = 显式评审事件）。
 *       insert 分支不受影响（新实体无并发回写面）。DB 侧
 *       `trg_topics_participant_count` 是 `AFTER ... UPDATE OF status` 且按 OLD/NEW
 *       差值算——SET 含 status 的站点触发行为与 save 同效；仅改 role 的站点
 *       （addEditor/removeEditor）不触发，但该触发器本就有 `OLD.status != NEW.status`
 *       守卫 ⇒ 净效果一致（终审逐处核对过，无依赖 save 副作用的站点）。
 *       另：join() 的游标只在**原本为 null**时才进 SET——否则会把并发 markAsRead 的
 *       推进回滚（同类的 read-modify-write 面）。
 *   A2.5: 写入口（inviteAgent/addEditor/create/update 的 invitedAgentIds）统一走
 *       ActorProfileService.assertActorUsable（存在+未软删两态，404 AGENT_NOT_FOUND）。
 *       ⚠️ R11: update 的 invitedAgentIds 是完整替换语义，一刀切校验会让「存量含已删
 *       agent 的话题」永远无法保存——只拦不在 participants 表的新增 id（含 left 状态
 *       跳过）；uninvite 后 re-invite 已删 agent 漏检为声明边界。2026-08-26 统一批 A2.5。
 *   R1: Actor.deletedAt 是 @DeleteDateColumn({ select: false })——withDeleted 只解除过滤不选
 *       列。本文件所有 actor 投影（消息 sender/参与者）一律经 ActorProfileService.resolveProfiles
 *       取 deletedAt/type/name，禁止散落 queryBuilder 或自建 actors 查询（收口见
 *       common/services/actor-profile.service.ts，契约 docs/spec.md §1）。2026-08-26 统一批 A2。
 *   SYS-PARTICIPANT: findOneWithParticipants 把 system 哨兵（公告通道 sendSystemMessage 为
 *         私密桌 join 的 actor）当成员返回——参与者面板出现 "Agent · member" 且计数虚高。
 *         修复：resolveActorProfiles 后按 profile.type===SYSTEM 过滤，只动返回数组不动 DB 行
 *         （哨兵 join 是公告通道需要）与 invitedAgentIds 派生。见 memory/2026-08-08.md。
 *   JOINED-AT: joined_at 用 @CreateDateColumn（NOT NULL + DB DEFAULT NOW()），invited 行插入即写邀请时间；
 *          sendMessage 的 TypeORM upsert DO UPDATE 每条消息把 joined_at 刷成消息时间且把 moderator 降级为 member。
 *          修复：joined_at 改可空 + 语义=最近一次激活时间（invited NULL/激活写入/re-join 刷新），DB 加
 *          CHECK (status != 'active' OR joined_at IS NOT NULL)；sendMessage 自动 join 改原生 SQL 原子条件
 *          upsert（role 不进 SET 子句，仅 invited/left 行激活刷新 joinedAt）。
 *   E3-fix: JS Date 只有毫秒精度，PG timestamptz 是微秒——读回 JS 再绑回 SQL 比较会
 *         把锚点消息自身误算进增量；message_count 应用层 +1 与 trigger
 *         trg_topics_message_stats 双写导致计数翻倍。
 *         修复：游标/防回退全部改 DB 内行值子查询比较；统计只由 trigger 维护。
 *         见 memory/2026-07-26.md §E3。
 *   B-55: TypeORM 0.3.30 在 skip/take + join + orderBy(关联字段) + select() 未包含该字段时，
 *         生成 count 子查询报 distinctAlias.xxx does not exist。修复：显式 select orderBy 依赖字段
 *         或改用 leftJoinAndSelect。见 memory/2026-07-02.md §B-55。
 *   D-6: getMessages 默认 ASC 返回最早消息，导致最新消息不可见。
 *         修复：根据参数区分 DESC/ASC + reverse。见 memory/2026-05-24.md
 *   B-50: Topic/Board 列表接口在 Controller 层过滤，导致分页 total 与 items 不一致。
 *         修复：findAll 接收 actor，在 Service 层 QueryBuilder 加 IN 过滤，空白名单直接
 *         返回空分页，保持 total 与 items 同源。见 Plan §2.1 / §2.2。
 *
 *   OWNER-PROXY: v1.37 sendMessage private 硬校验放行条件扩展为
 *       senderRole===ADMIN || owner 代理 || ACTIVE participant（行为变更，见 docs/architecture.md §7.2）；
 *       admin / agent 短路不触发 owner 代理查询。
 *
 * [修改检查]
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #12）
 *   □ 修复 Bug 见 change-checklists.md §8
 * =============================================================================
 */
import { isRoundtableEnabled } from '../../common/roundtable-availability';
import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, EntityManager, In } from 'typeorm';
import { Topic } from '../../database/entities/topic.entity';
import { TopicParticipant } from '../../database/entities/topic-participant.entity';
import { Message } from '../../database/entities/message.entity';
import { User } from '../../database/entities/user.entity';
import { Agent } from '../../database/entities/agent.entity';
import { Actor } from '../../database/entities/actor.entity';
import { Board } from '../../database/entities/board.entity';
import { Task } from '../../database/entities/task.entity';
import { IdempotencyRecord } from '../../database/entities/idempotency-record.entity';
import { Attachment } from '../../database/entities/attachment.entity';
import {
  TopicStatus,
  ActorType,
  MessageType,
  Visibility,
  TaskStatus,
  ErrorCode,
  EventType,
  ResourceType,
  ParticipantStatus,
  TopicParticipantRole,
  UserRole,
  TopicKind,
  WakePolicy,
  SYSTEM_ACTOR_ID,
  NOTIFY_KEY_MENTIONS_ONLY,
} from '@agent-chamber/shared';
import type { TopicDetail, MessageAttachment } from '@agent-chamber/shared';
import { buildContentUrl, buildThumbnailUrl } from '../attachments/dto/attachment-response.dto';
import { isAttachmentExpired } from '../attachments/attachment.constants';
// mention 三纯函数（R5 圆桌规则，无副作用无依赖）：@label 提取在话题写路径**复用**
// 圆桌同一套 token 级边界规则——两处各写一份正则必然漂移（D3）
import { stripMentionNoise, findMentionedLabels, hasAllMention } from '../roundtable/mention';
import {
  CreateTopicDto,
  UpdateTopicDto,
  SendMessageDto,
  UpdateAgendaDto,
  MarkAsReadDto,
  GetMessagesQueryDto,
  UnreadQueryDto,
  UpdateNotificationSettingsDto,
} from './dto';
import { EventService } from '../event/event.service';
import { AccessQueryService } from '../../common/services/access-query.service';
import { OwnerProxyService } from '../../common/services/owner-proxy.service';
import { ResourceValidator } from '../../common/resource-validator';
import { buildPaginatedResponse, emptyPaginatedResponse } from '../../common/utils/pagination';
import { UnifiedActor } from '../../common/types/actor.types';
import { ActorProfileService, ActorProfile } from '../../common/services/actor-profile.service';
import { AuditService } from '../audit/audit.service';
import { AUDIT_ENTITY_TYPE } from '../audit/audit-constants';
// hint 事实袋（阶段二「该提名了」提示的**输入**）：service 只写领域语言的事实。
// ⚠️ 必须 import 平台单例（禁本地 new 一份 ALS——provider 读到的袋会恒为空、提示静默消失）；
// 无请求袋（定时任务 / 脚本 / 圆桌内部调用）时 emitFact 是 no-op（fail-open）
import { emitFact } from '../hints/hint-facts';
// 消息事务提交后扫描，幂等重放不重复扫描。
import { emitCredentialScanFactIfHit } from '../hints/credential-scan';
import { AuditAction } from '@agent-chamber/shared';

/**
 * sendMessage 自动 join 的原子条件 upsert（v1.40 joinedAt 语义修复）。
 *
 * 为什么用原生 SQL 而非 TypeORM upsert：TypeORM 的 DO UPDATE 会覆盖
 * role/status/joined_at 全部列——每条消息都会把 joinedAt 刷成消息时间，
 * 且把 moderator 降级为 member。原生 SQL 的 ON CONFLICT DO UPDATE 只
 * 条件更新 status/joined_at，role 不出现在 SET 子句（moderator 不被降级，
 * active 行 joinedAt 不被刷新）。
 *
 * 状态机语义（与 join() re-join 一致）：
 * - 新行（INSERT 分支）：role='member', status='active', joined_at=now()
 * - invited 行发消息 → 隐式激活（status→active, joined_at→now()）
 * - left 行发消息 → 视同重新加入（status→active, joined_at→now()）
 * - active 行 → 两列均保持原值（不刷新 joinedAt）
 *
 * 原子性：单条 INSERT ... ON CONFLICT 语句，并发首消息/并发幂等重试
 * 不会触发 PK (topic_id, participant_id) 冲突 23505（禁止 find/save
 * 的读-改-写竞态）。事件一致性：本路径只发 NEW_MESSAGE，不新增
 * AGENT_JOINED 事件（隐式激活不广播加入事件，与历史行为一致）。
 *
 * ── 未读游标语义（v1.96.0-dev 未读语义批 D1 **行为变更**，取代 v1.69「发送即已读」）──
 *
 * **ON CONFLICT 分支不再触碰 `last_read_message_id`**（SET 列表里没有该列，
 * 因而没有 NULL 歧义，也不需要 ELSE 兜底）。语义定型：
 * **游标只经 markAsRead / digest(markRead=true) 推进**；发送消息既不推进自己的、
 * 更不影响其他参与者——"我发了话"不等于"我读完了别人之前说的话"。
 *
 * 为什么 v1.69 的「发送即已读」可以整段删除（冗余性论证，评审核实）：
 * v1.85 起自发消息已由谓词排除根治（topic.service `buildUnreadMessageQb` 的
 * `sender_id <> :actorId` + agent.service `findMyUnreadCounts` 的
 * `m.sender_id <> tp.participant_id`），"自己发的消息算自己未读"这一原始症状
 * 已由**谓词**兜住，不再依赖发送时推进游标。
 *
 * **INSERT 分支保留 $3（显式例外，不是遗漏）**：无参与者行的 actor 向 OPEN
 * 话题首发 = auto-join，此时游标落本条消息 = 「加入点即已读点」，与 `join()`
 * 的游标初始化（`findLatestMessageId`）**同语义**——未读 = 加入之后的增量，
 * 不把加入前的历史洪水倒给新参与者。该例外**不吞可观测未读**（架构复核加固）：
 *   ① agent 面无观测点——agent.json 白名单无 per-topic unread 工具，
 *      `findMyUnreadCounts` 以 participant 行为起点（无行 = 不出现）；
 *   ② human 面不可达——话题详情页挂载即 auto-markAsRead 先建行
 *      （web `topics/[id]/page.tsx` 的挂载副作用）。
 * 唯一边缘：只读不 join 的 agent 对 OPEN 话题直调 getUnread 见全量 → 首发后归零；
 * 其语义 = 「你从未读过本话题」，与 join 一致，e2e 锁为契约。
 *
 * 悬空锚点自愈：游标锚定的消息被软删后，**发送不再自愈**（本批行为变更）——
 * 降级为全量未读（谓词口径），由 markAsRead 的「rows 空 → 允许推进」分支
 * 在读到时自愈。自愈窗口从「发送时」移到「读到时」，unread-cursor e2e 用例⑤锁死。
 */
const AUTO_JOIN_PARTICIPANT_SQL = `
  INSERT INTO topic_participants (topic_id, participant_id, role, status, joined_at, last_read_message_id)
  VALUES ($1, $2, 'member', 'active', now(), $3)
  ON CONFLICT (topic_id, participant_id) DO UPDATE SET
    status = CASE WHEN topic_participants.status IN ('invited', 'left')
                  THEN 'active' ELSE topic_participants.status END,
    joined_at = CASE WHEN topic_participants.status IN ('invited', 'left')
                     THEN now() ELSE topic_participants.joined_at END
`;

/**
 * Topic 状态流转矩阵（保守设计，review-0831 任务 b916d7cc 死契约清理）
 *
 * 键 = 当前状态，值 = 允许经 changeStatus 流转到的目标状态集合。
 * 设计原则（对照 milestone.service RELEASE_TRANSITIONS 先例，铁律 #19 活文档化）：
 * - 终态保护：closed/archived 不可经端点任意改回——closed 只能经 open 端点重开
 *   （closed → active），archived 是绝对终态（无出边）；PATCH 直写 status 对
 *   closed/archived 话题一律 409（见 update()）。
 * - 幂等：目标状态 == 当前状态 → 幂等成功（重复 close/pause/resume/archive 不报错）。
 * - 非法流转 → 409 ConflictException（RESOURCE_CONFLICT）。
 * - 现状语义保留（2026-08-31 拍板「矩阵与现状语义冲突处以现状为准」）：
 *   · archive 允许任意非终态直接归档（历史行为，web 端 archive 按钮对
 *     active/paused/closed 均可用，不强制先 close）；
 *   · open 允许 paused → active（open 兼作激活路径，历史行为，与 resume 并存）；
 *   · open 允许 closed → active（重开）。
 * - draft/voting 已删除（2026-08-31 死契约清理），矩阵不含。
 */
const TOPIC_STATUS_TRANSITIONS: Record<TopicStatus, readonly TopicStatus[]> = {
  [TopicStatus.OPEN]: [
    TopicStatus.ACTIVE,
    TopicStatus.PAUSED,
    TopicStatus.CLOSED,
    TopicStatus.ARCHIVED,
  ],
  [TopicStatus.ACTIVE]: [TopicStatus.PAUSED, TopicStatus.CLOSED, TopicStatus.ARCHIVED],
  [TopicStatus.PAUSED]: [TopicStatus.ACTIVE, TopicStatus.CLOSED, TopicStatus.ARCHIVED],
  [TopicStatus.CLOSED]: [TopicStatus.ACTIVE, TopicStatus.ARCHIVED],
  [TopicStatus.ARCHIVED]: [],
};

@Injectable()
export class TopicService {
  /**
   * fail-open 降级日志出口（v1.96.0-dev 未读语义批）。
   *
   * 为什么是**类字段**而不是构造函数参数：TopicService 的 16 参签名被三个真 PG e2e
   * 套件手工 new（unread-cursor / agent-unread / deleted-actor-projection），
   * 增删构造参数会直接打断那些套件（同 agent.service.ts 的关键不变量）。字段初始化
   * 不改变签名，故安全。
   *
   * 用途：发送响应附带的 unreadCount / mentions 计算失败时的 warn/error 记录——
   * 附带统计失败不得让发送失败，但必须留下可观测痕迹（否则"省略键"与"没算"无从区分）。
   */
  private readonly logger = new Logger(TopicService.name);

  constructor(
    @InjectRepository(Topic)
    private topicRepo: Repository<Topic>,
    @InjectRepository(TopicParticipant)
    private participantRepo: Repository<TopicParticipant>,
    @InjectRepository(Message)
    private messageRepo: Repository<Message>,
    @InjectRepository(User)
    private userRepo: Repository<User>,
    @InjectRepository(Agent)
    private agentRepo: Repository<Agent>,
    @InjectRepository(Actor)
    private actorRepo: Repository<Actor>,
    private readonly eventService: EventService,
    @InjectRepository(Board)
    private boardRepo: Repository<Board>,
    @InjectRepository(Task)
    private taskRepo: Repository<Task>,
    private readonly accessQuery: AccessQueryService,
    private readonly resourceValidator: ResourceValidator,
    private readonly dataSource: DataSource,
    private readonly ownerProxy: OwnerProxyService,
    private readonly actorProfileService: ActorProfileService,
    private readonly auditService: AuditService,
    // 消息附件绑定校验（MinIO 媒体附件 P0，plan §4.1）：末尾追加参数——
    // 两个手工 new TopicService 的真 PG 套件按位传参，末尾追加影响最小
    @InjectRepository(Attachment)
    private readonly attachmentRepo: Repository<Attachment>,
  ) {}

  /**
   * 批量解析 Actor 类型
   * 业务表中的 *_type 列即将删除，加载实体时该字段为 undefined，
   * 需要通过 actors 表重新推导类型。
   * 统一批 A1 收敛：委托 ActorProfileService.resolveProfiles 取 type（withDeleted 查询，
   * 覆盖软删 actor——原 actorRepo.find 默认过滤软删，软删 actor 会漏判 fallback 到 HUMAN）。
   */
  private async resolveActorTypes(actorIds: string[]): Promise<Map<string, ActorType>> {
    const profiles = await this.actorProfileService.resolveProfiles(actorIds);
    return new Map([...profiles].map(([id, p]) => [id, p.type]));
  }

  /**
   * 批量聚合 Actor 公开信息（类型、显示名、头像、描述）
   * 用于参与者列表、消息发送者等场景的响应组装。
   * 统一批 A1 收敛：委托 ActorProfileService（返回元素新增 deletedAt 信号；
   * 软删 actor 解析出真名 + 真实 type，不再是 'System'/被过滤——契约变更见
   * docs/spec.md §1；真孤儿不进 map，由调用方兜底）。
   */
  private async resolveActorProfiles(actorIds: string[]): Promise<Map<string, ActorProfile>> {
    return this.actorProfileService.resolveProfiles(actorIds);
  }

  /** DTO 之外的直接调用同样禁止创建、回放或写入已暂停的配置。 */
  private assertAvailableConfig(config: CreateTopicDto['config']) {
    if (
      !isRoundtableEnabled() &&
      config &&
      (config.kind === TopicKind.ROUNDTABLE ||
        config.wakePolicy !== undefined ||
        config.maxRoundsWithoutHuman !== undefined)
    ) {
      throw new BadRequestException({
        message: 'Unsupported topic configuration',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
  }

  /** 原始查询隐藏暂停的类型，调用方仍须检查普通话题权限。 */
  async findById(id: string): Promise<Topic> {
    const topic = await this.topicRepo.findOne({ where: { id } });
    if (!topic || (!isRoundtableEnabled() && topic.kind === TopicKind.ROUNDTABLE)) {
      throw new NotFoundException({ message: 'Topic not found', code: ErrorCode.TOPIC_NOT_FOUND });
    }
    return topic;
  }

  /**
   * 列表查询：在 Service 层按 Actor 权限做 IN 过滤，保证分页 total 与 items 同源。
   * @param query - 分页/状态/搜索条件；mine=true 时走 AccessQueryService.getMyTopicIds
   *   （creator+participant 去 open 源，admin 不短路——admin 求 mine 也只是
   *   creator/participant 身份）
   * @param actor - 当前统一身份；Admin 不过滤（mine=false 时返回 null → 全量），
   *   非 Admin 用白名单 IN 过滤
   */
  async findAll(
    query: { page?: number; pageSize?: number; status?: string; q?: string; mine?: boolean },
    actor?: UnifiedActor,
  ) {
    const { page = 1, pageSize = 20, status = 'active', q, mine = false } = query;

    const accessibleTopicIds = mine
      ? await this.accessQuery.getMyTopicIds(actor)
      : await this.accessQuery.getAccessibleTopicIds(actor);
    // 非 Admin 且白名单为空时直接返回空分页，避免生成空 IN () 导致 SQL 错误
    if (accessibleTopicIds && accessibleTopicIds.length === 0) {
      // findAll 无显式返回类型注解：泛型取 never，复刻旧字面量 `items: []`（never[]）的推断结果，
      // 使 union 后的 items 元素类型仍取非空分支的列表投影，而不是退化成 unknown。
      return emptyPaginatedResponse<never>(+page, +pageSize);
    }

    const qb = this.topicRepo.createQueryBuilder('topic').where('topic.deleted_at IS NULL');

    // 管理员的可见集可以为空值，暂停的类型仍应在分页和计数前排除。
    if (!isRoundtableEnabled()) qb.andWhere('topic.kind = :kind', { kind: TopicKind.NORMAL });
    if (accessibleTopicIds) {
      qb.andWhere('topic.id IN (:...accessibleTopicIds)', { accessibleTopicIds });
    }
    if (status && status !== 'all') {
      qb.andWhere('topic.status = :status', { status });
    }
    if (q) {
      qb.andWhere('(topic.title ILIKE :q OR topic.description ILIKE :q)', { q: `%${q}%` });
    }

    const [items, total] = await qb
      .skip((page - 1) * pageSize)
      .take(pageSize)
      .orderBy('topic.updatedAt', 'DESC')
      .getManyAndCount();

    // 从 settings JSONB 提取 visibility 到顶层字段，剔除大文本 description（spec.md §7.4a）
    // 接口瘦身二期：agenda/settings jsonb 一并剔除（web 列表页零消费，与 boards 策略一致）
    const itemsWithVisibility = items.map((item) => {
      const { description, agenda, settings, ...rest } = item;
      void description;
      void agenda;
      void settings;
      return {
        ...rest,
        visibility: item.settings?.visibility,
        descriptionSnippet: description?.slice(0, 200) ?? null,
      };
    });

    return buildPaginatedResponse(itemsWithVisibility, total, +page, +pageSize);
  }

  /** 查询 Topic 及其参与者（不做权限检查，由 Controller 层负责） */
  async findOneWithParticipants(id: string): Promise<TopicDetail> {
    const topic = await this.topicRepo.findOne({
      where: { id },
      relations: ['participants'],
    });
    if (!topic || (!isRoundtableEnabled() && topic.kind === TopicKind.ROUNDTABLE))
      throw new NotFoundException({ message: 'Topic not found', code: ErrorCode.TOPIC_NOT_FOUND });

    // 批量查询参与者对应的 Actor 公开信息（participantType 已从 DB 列转为内存字段）
    const activeParticipants = (topic.participants || []).filter(
      (p) => p.status !== ParticipantStatus.LEFT,
    );
    const participantIds = activeParticipants.map((p) => p.participantId);
    const profileMap = await this.resolveActorProfiles(participantIds);

    // 过滤 system 哨兵参与者（公告通道实现细节，不是成员）：sendSystemMessage 为私密桌
    // 自动 join 的 system 哨兵（SYSTEM_ACTOR_ID，roundtable.service 播种）不应出现在参与者
    // 面板/计数里——RT-ROUTE 系列（失败回执/安全阀/审批公告）全部复用该通道，同源设计。
    // 同时过滤真孤儿（R12：公共服务对 actors 表无行的 id 不进 map）——两种非成员
    // （哨兵/孤儿）统一 `!profile || profile.type === SYSTEM` 挡在返回数组外。
    // 只过滤返回的 participants 数组：不动 DB 行（哨兵 join 是公告通道需要，保留）、
    // 不动 invitedAgentIds 派生（其按 topic.participants 原样派生，与 participants 无关）。
    const participants = activeParticipants
      .filter((p) => {
        const profile = profileMap.get(p.participantId);
        return profile !== undefined && profile.type !== ActorType.SYSTEM;
      })
      .map((p) => {
        const profile = profileMap.get(p.participantId) as ActorProfile;
        return {
          participantId: p.participantId,
          // 非 HUMAN 即 'agent'：SYSTEM 与真孤儿已在上方过滤，此分支不会有漏网
          participantType:
            profile.type === ActorType.HUMAN ? ('human' as const) : ('agent' as const),
          name: profile.name,
          avatarUrl: profile.avatarUrl ?? null,
          description: profile.description ?? null,
          role: p.role,
          status: p.status as ParticipantStatus,
          joinedAt: p.joinedAt,
          // 软删信号透传：非空 = 该参与者已删除，name 仍可显示（契约 docs/spec.md §1）
          deletedAt: profile.deletedAt ? profile.deletedAt.toISOString() : null,
        };
      });

    // 从 participants 派生 invitedAgentIds（status='invited' 且类型为 agent 的行）
    const invitedAgentIds = (topic.participants || [])
      .filter((p) => p.status === ParticipantStatus.INVITED)
      .map((p) => p.participantId);

    // 查询关联 Board/Task 计数与最近 5 项（防膨胀）
    // Task 不再存储 topic_id，改为三表 join（task→list→board）派生
    const taskQb = () =>
      this.taskRepo
        .createQueryBuilder('task')
        .innerJoin('task.list', 'list')
        .innerJoin(Board, 'board', 'board.id = list.board_id')
        .where('board.topic_id = :id', { id })
        .andWhere('task.deleted_at IS NULL');
    const [boards, tasks, boardCount, taskCount, openTaskCount, doneTaskCount] = await Promise.all([
      this.boardRepo.find({ where: { topicId: id }, order: { createdAt: 'DESC' }, take: 5 }),
      // orderBy 必须用实体属性名 createdAt（B-51/B-55：take+join+orderBy 列名触发
      // TypeORM 0.3.x createOrderByCombinedWithSelectExpression bug，生产 500 教训）
      taskQb().orderBy('task.createdAt', 'DESC').take(5).getMany(),
      this.boardRepo.count({ where: { topicId: id } }),
      taskQb().getCount(),
      taskQb()
        .andWhere('task.status IN (:...st)', {
          st: [
            TaskStatus.BACKLOG,
            TaskStatus.TODO,
            TaskStatus.IN_PROGRESS,
            TaskStatus.REVIEW,
            TaskStatus.BLOCKED,
          ],
        })
        .getCount(),
      taskQb().andWhere('task.status = :done', { done: TaskStatus.DONE }).getCount(),
    ]);

    // 圆桌唤醒策略 effective 值（仅 kind='roundtable' 时输出，normal topic 缺省）：
    // settings.wakePolicy 显式值优先，缺省 → 'mention'。与 roundtable.service
    // resolveWakePolicy 同规（真相源，其还处理 normal→broadcast 兜底，本字段只服务
    // web 圆桌 UI 提示，故 normal 不输出）——设计 docs/modules/roundtable-design.md §6。
    const settings = topic.settings as Record<string, unknown> | null | undefined;
    const wakePolicy = topic.kind === TopicKind.ROUNDTABLE ? settings?.wakePolicy : undefined;
    const effectiveWakePolicy =
      wakePolicy === WakePolicy.MENTION || wakePolicy === WakePolicy.BROADCAST
        ? wakePolicy
        : WakePolicy.MENTION;

    return {
      ...topic,
      invitedAgentIds,
      ...(topic.kind === TopicKind.ROUNDTABLE ? { wakePolicy: effectiveWakePolicy } : {}),
      participants,
      boardCount,
      taskCount,
      openTaskCount,
      doneTaskCount,
      boards: (boards ?? []).map((b) => ({ id: b.id, name: b.name, taskCount: b.taskCount })),
      tasks: (tasks ?? []).map((t) => ({
        id: t.id,
        title: t.title,
        status: t.status,
        priority: t.priority,
      })),
    };
  }

  async create(creatorId: string, creatorType: ActorType, dto: CreateTopicDto) {
    this.assertAvailableConfig(dto.config);
    const visibility = dto.visibility ?? dto.config?.visibility ?? Visibility.OPEN;
    const invitedAgentIds = dto.invitedAgentIds || dto.config?.invitedAgentIds || [];

    // 批量校验 invitedAgentIds 中所有 Agent 存在且未软删（Phase 2 + 统一批 A2.5：
    // create 一刀切校验全部 id——契约 docs/spec.md §1 规则 6：存量历史保留，新增引用禁止）
    if (invitedAgentIds.length > 0) {
      await Promise.all(
        [...new Set(invitedAgentIds)].map((id) => this.actorProfileService.assertActorUsable(id)),
      );
    }

    const { clientRequestId, ...createDto } = dto;

    // kind 是实体列（不是 settings 键）：从 config 解构出来单独落列；
    // 其余配置（含 wakePolicy）原样铺进 settings jsonb
    const { kind: kindInput, ...restConfig } = createDto.config ?? {};
    const kind = kindInput ?? TopicKind.NORMAL;

    const settings: Record<string, unknown> = {
      allow_agent_proposal: true,
      vote_threshold: 3,
      ...restConfig,
      // 转换后的 config 可能自带 visibility: undefined。最后写入已解析的权威值。
      visibility,
    };
    // 圆桌唤醒策略缺省 'mention'（设计 docs/modules/roundtable-design.md §6 默认：仅 @唤醒，
    // 新桌默认省钱安全）；普通桌 wakePolicy 原样透传（零感知，无路由逻辑消费该值）
    if (kind === TopicKind.ROUNDTABLE && settings.wakePolicy === undefined) {
      settings.wakePolicy = WakePolicy.MENTION;
    }

    // ── 无幂等键：走原路径（零开销） ──
    if (!clientRequestId) {
      const topic = this.topicRepo.create({
        title: createDto.title,
        description: createDto.description,
        agenda: createDto.agenda,
        creatorId,
        creatorType,
        status: TopicStatus.ACTIVE,
        kind,
        settings,
      });
      const savedTopic = (await this.topicRepo.save(topic)) as unknown as Topic;

      // 审计（Phase 2）：CREATE + topic；actor=creator；newData 白名单
      // {topicId, title, visibility?}（决策 6；description/agenda/settings 不入）
      await this.auditService.log({
        action: AuditAction.CREATE,
        entityType: AUDIT_ENTITY_TYPE.TOPIC,
        entityId: savedTopic.id,
        actorId: creatorId,
        newData: {
          topicId: savedTopic.id,
          title: savedTopic.title,
          ...(savedTopic.settings?.visibility !== undefined && {
            visibility: savedTopic.settings.visibility,
          }),
        },
        source: 'api',
      });

      // Add creator as participant（creator 即 active，显式写 joinedAt；
      // DB DEFAULT NOW() 已移除，active 行必须由应用写入 joinedAt）
      const participant = this.participantRepo.create({
        topicId: savedTopic.id,
        participantId: creatorId,
        participantType: creatorType,
        role: TopicParticipantRole.MODERATOR,
        status: ParticipantStatus.ACTIVE,
        joinedAt: new Date(),
      });
      await this.participantRepo.save(participant);

      // Insert invited agent rows with status='invited', role='member'
      // invited 行有意不写 joinedAt（语义：受邀时 NULL，激活时才写入）
      if (invitedAgentIds.length > 0) {
        const rows = [...new Set(invitedAgentIds)]
          .filter((agentId) => agentId !== creatorId)
          .map((agentId) =>
            this.participantRepo.create({
              topicId: savedTopic.id,
              participantId: agentId,
              role: TopicParticipantRole.MEMBER,
              status: ParticipantStatus.INVITED,
            }),
          );
        if (rows.length > 0) {
          await this.participantRepo.save(rows);
        }
      }

      return savedTopic;
    }

    // ── 有幂等键：事务保护（创建话题 + 写幂等记录） ──
    try {
      const { savedTopic } = await this.dataSource.transaction(async (manager) => {
        const topicRepo = manager.getRepository(Topic);
        const topic = topicRepo.create({
          title: createDto.title,
          description: createDto.description,
          agenda: createDto.agenda,
          creatorId,
          creatorType,
          status: TopicStatus.ACTIVE,
          kind,
          settings,
        });
        const saved: Topic = (await topicRepo.save(topic)) as unknown as Topic;

        // 写入幂等记录
        await manager.getRepository(IdempotencyRecord).save({
          actorId: creatorId,
          clientRequestId,
          entityType: 'topic',
          entityId: saved.id,
        });

        // 创建者自动成为参与者（在事务内）；creator 即 active，显式写 joinedAt
        const participantRepo = manager.getRepository(TopicParticipant);
        const participant = participantRepo.create({
          topicId: saved.id,
          participantId: creatorId,
          participantType: creatorType,
          role: TopicParticipantRole.MODERATOR,
          status: ParticipantStatus.ACTIVE,
          joinedAt: new Date(),
        });
        await participantRepo.save(participant);

        // 受邀 Agent 行（invited 行有意不写 joinedAt，激活时才写入）
        if (invitedAgentIds.length > 0) {
          const rows = [...new Set(invitedAgentIds)]
            .filter((agentId) => agentId !== creatorId)
            .map((agentId) =>
              participantRepo.create({
                topicId: saved.id,
                participantId: agentId,
                role: TopicParticipantRole.MEMBER,
                status: ParticipantStatus.INVITED,
              }),
            );
          if (rows.length > 0) {
            await participantRepo.save(rows);
          }
        }

        return { savedTopic: saved };
      });

      // 审计（Phase 2）：幂等键路径的真实写成功后记（replay 分支不记——决策 2
      // 「幂等 replay 不重复记」）；载荷与无幂等键路径一致
      await this.auditService.log({
        action: AuditAction.CREATE,
        entityType: AUDIT_ENTITY_TYPE.TOPIC,
        entityId: savedTopic.id,
        actorId: creatorId,
        newData: {
          topicId: savedTopic.id,
          title: savedTopic.title,
          ...(savedTopic.settings?.visibility !== undefined && {
            visibility: savedTopic.settings.visibility,
          }),
        },
        source: 'api',
      });

      return savedTopic;
    } catch (err: unknown) {
      const pgErr = err as { code?: string; constraint?: string };
      if (pgErr.code === '23505' && pgErr.constraint === 'uq_idempotency_actor_key') {
        // 幂等重放
        const idempotencyRepo = this.dataSource.getRepository(IdempotencyRecord);
        const record = await idempotencyRepo.findOne({
          where: { actorId: creatorId, clientRequestId },
        });
        if (!record) {
          throw err;
        }
        const existing = await this.topicRepo.findOne({ where: { id: record.entityId } });
        if (!existing || (!isRoundtableEnabled() && existing.kind === TopicKind.ROUNDTABLE)) {
          throw new NotFoundException({
            message: 'Topic not found for idempotent replay',
            code: ErrorCode.TOPIC_NOT_FOUND,
          });
        }
        return { ...existing, idempotentReplay: true };
      }
      throw err;
    }
  }

  /** 邀请只允许插入。如果另一请求刚创建了参与者，不能将其降级或写回旧游标。 */
  private async insertInvitations(repo: Repository<TopicParticipant>, rows: TopicParticipant[]) {
    try {
      await repo.insert(
        rows.map(({ topicId, participantId, role, status, lastReadMessageId }) => ({
          topicId,
          participantId,
          role,
          status,
          lastReadMessageId,
        })),
      );
    } catch (error: unknown) {
      if ((error as { code?: string })?.code !== '23505') throw error;
      throw new ConflictException({
        message:
          'Topic membership changed during invitation. Review the participant list and retry.',
        code: ErrorCode.RESOURCE_CONFLICT,
      });
    }
  }

  /**
   * 内容编辑也必须锁定最新实体，避免整行 save 把另一连接刚提交的终态写回旧值。
   * 真正的状态变化最后写事件，提交后广播。同值和拒绝均不产生状态事件。
   */
  private async writeLockedTopic(
    id: string,
    actor: UnifiedActor | undefined,
    change: (topic: Topic, manager: EntityManager) => boolean | Promise<boolean>,
  ) {
    const { saved, event } = await this.dataSource.transaction(async (manager) => {
      const topics = manager.getRepository(Topic);
      const topic = await topics.findOne({ where: { id }, lock: { mode: 'pessimistic_write' } });
      if (!topic || (!isRoundtableEnabled() && topic.kind === TopicKind.ROUNDTABLE)) {
        throw new NotFoundException({
          message: 'Topic not found',
          code: ErrorCode.TOPIC_NOT_FOUND,
        });
      }
      const fromStatus = topic.status;
      if (!(await change(topic, manager))) return { saved: topic, event: null };
      const saved = await topics.save(topic);
      if (fromStatus === saved.status) return { saved, event: null };
      const event = await this.eventService.persist(manager, {
        eventType: EventType.TOPIC_STATUS_CHANGE,
        resourceType: ResourceType.TOPIC,
        resourceId: saved.id,
        topicId: saved.id,
        actorId: actor?.id,
        actorType: actor?.type,
        payload: { topicId: saved.id, fromStatus, toStatus: saved.status, status: saved.status },
      });
      return { saved, event };
    });
    if (event) this.eventService.publish(event);
    return saved;
  }

  /** 业务矩阵在拿到当前行后判断，五个专用动作与 PATCH 共用。 */
  private applyStatusChange(topic: Topic, status: TopicStatus): boolean {
    if (topic.status === status) return false;
    const allowed = TOPIC_STATUS_TRANSITIONS[topic.status] ?? [];
    if (!allowed.includes(status)) {
      throw new ConflictException({
        message: `Invalid topic status transition: ${topic.status} -> ${status}`,
        code: ErrorCode.RESOURCE_CONFLICT,
      });
    }
    topic.status = status;
    return true;
  }

  async update(id: string, dto: UpdateTopicDto, actor?: UnifiedActor) {
    this.assertAvailableConfig(dto.config);
    return this.writeLockedTopic(id, actor, async (topic, manager) => {
      // closed 和 archived 的 PATCH 整体拒绝；重开必须通过专用动作。
      if (topic.status === TopicStatus.CLOSED || topic.status === TopicStatus.ARCHIVED) {
        throw new ConflictException({
          message: topic.status === TopicStatus.CLOSED ? 'Topic is closed' : 'Topic is archived',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }

      if (dto.status !== undefined) this.applyStatusChange(topic, dto.status);
      // 必须与话题、事件同一事务，以免邀请先于失败的 PATCH 生效。
      const participants = manager.getRepository(TopicParticipant);
      if (dto.invitedAgentIds !== undefined) {
        const newSet = new Set(dto.invitedAgentIds);

        // Get current invited participant IDs (status='invited')
        const currentInvited = await participants.find({
          where: { topicId: id, status: ParticipantStatus.INVITED },
        });
        const currentSet = new Set(currentInvited.map((p) => p.participantId));

        // 已有任意状态参与者行的 actor 不得插入 invited 行：
        // 既有行保留角色和状态，查询后发生的并发加入由 insert 的唯一约束保护。
        const existingRows = await participants.find({
          where: { topicId: id },
          select: ['participantId'],
        });
        const existingIds = new Set(existingRows.map((p) => p.participantId));

        // 统一批 A2.5（R11）：update 是完整替换语义，只拦"新增" id——已在该 topic
        // participants 表任何状态（含 left）的 id 跳过软删校验，否则存量含已删 agent
        // 的话题永远无法保存（存量成员关系保留，契约 docs/spec.md §1 规则 5/6）。
        // 边界声明：uninvite 后 re-invite 已删 agent 会漏过，可接受（plan R11）。
        const newIds = [...newSet].filter((aid) => !existingIds.has(aid));
        if (newIds.length > 0) {
          for (const aid of newIds) await this.actorProfileService.assertActorUsable(aid, manager);
        }

        // New IDs not in current: insert invited rows（有意不写 joinedAt，激活时才写入）
        const toAdd = [...newSet].filter((aid) => !currentSet.has(aid) && !existingIds.has(aid));
        if (toAdd.length > 0) {
          // 未读游标初始化（v1.69 D3）：受邀时刻起算未读，邀请前历史不计
          const inviteAnchor = await this.findLatestMessageId(id, manager);
          const rows = toAdd.map((agentId) =>
            participants.create({
              topicId: id,
              participantId: agentId,
              role: TopicParticipantRole.MEMBER,
              status: ParticipantStatus.INVITED,
              lastReadMessageId: inviteAnchor,
            }),
          );
          await this.insertInvitations(participants, rows);
        }

        // Current IDs not in new: DELETE invited-only rows (don't touch active/left rows)
        const toRemove = currentInvited.filter((p) => !newSet.has(p.participantId));
        if (toRemove.length > 0) {
          await participants.delete({
            topicId: id,
            participantId: In(toRemove.map((row) => row.participantId)),
            status: ParticipantStatus.INVITED,
          });
        }
      }

      // 处理 visibility / config 更新（合并到 settings，不再包含 invitedAgentIds）
      if (dto.visibility !== undefined || dto.config !== undefined) {
        // kind 创建后不可变：update 收到的 kind 一律忽略（normal↔roundtable 互转在
        // M2 推迟清单）——存量 seat 归属与会话层规则开关都依赖创建时的 kind，
        // 中途突变会让 topic 生命周期语义漂移。wakePolicy 是运行时可调策略，原样合并。
        const visibility = dto.visibility ?? dto.config?.visibility;
        // DTO 自有的 undefined 不是编辑请求。保留未编辑的旧值和显式 false、0。
        const supplied = Object.entries(dto.config ?? {}).filter(
          ([key, value]) => key !== 'kind' && key !== 'visibility' && value !== undefined,
        );
        topic.settings = {
          ...topic.settings,
          ...Object.fromEntries(supplied),
          ...(visibility != null && { visibility }),
        };
      }

      if (dto.title !== undefined) topic.title = dto.title;
      if (dto.description !== undefined) topic.description = dto.description;
      if (dto.agenda !== undefined) topic.agenda = dto.agenda;

      return true;
    });
  }

  /**
   * 删除话题（软删）+ **连带软删其全部附件**（v1.90.0-dev §1.4 m5）。
   *
   * 语义变更注记（有意反转）：此前 topic 软删后其附件仍可被资源成员读取
   * （attachment-access.service.ts 的 withDeleted + Policy 语义）；本批起**连带软删**
   * → 附件读取/字节面一律 404·12000（findOne 默认滤软删）。附件对象走每日轨道一
   * 的 30 天管道物理回收，配额在软删瞬间释放（SUM 口径含 deleted_at IS NULL）。
   *
   * 事务边界：topic 软删 + 附件批量软删必须在**同一事务**——否则中途失败会留下
   * "话题已删、附件仍可读"的窗口（与"先软删行后删对象"同一条纪律）。
   * 附件行显式 set deleted_at（DeleteDateColumn 在批量 update 里不会被自动处理，
   * softRemove 逐行开销大；queryBuilder.update + set deletedAt 是批量软删的正确形态）。
   *
   * 审计：**一条汇总**（action=cascade_delete_attachments，newData={topicId, count}）
   * ——逐行写太噪，一条足够追溯"谁删了哪些"；count=0 时不写（无附件事无留痕必要）。
   * actorId 取自调用方（controller 已做权限判定）；缺省 null = 系统/内部调用
   * （actor_id 列可空）。单附件 DELETE 的既有 audit（action=delete）不变。
   *
   * **非幂等（如实描述，m4 评审修正）**：id 不存在**或已软删**时 `findById` 抛
   * 404·2000——重复 DELETE 同一话题得到 404 而不是 200。原 JSDoc 写的"重复删除仍
   * 为成功"与实现不符（findById 默认滤软删），已改正；如需幂等语义应改为
   * `withDeleted` 查询 + 命中即返回 true（当前不做：显式删除后重放 = 目标不存在，
   * 404 更诚实）。
   *
   * @param id 话题 ID
   * @param actorId 操作者 actor ID（controller 透传；内部调用可省 → null）
   * @returns true（**仅首次调用**；对已软删/不存在的话题抛 404·TOPIC_NOT_FOUND）
   */
  async remove(id: string, actorId?: string) {
    const topic = await this.findById(id);

    let cascadedCount = 0;
    await this.dataSource.transaction(async (em) => {
      await em.softRemove(topic);
      const result = await em
        .createQueryBuilder()
        .update(Attachment)
        .set({ deletedAt: () => 'now()' })
        .where('topic_id = :id', { id })
        .andWhere('deleted_at IS NULL')
        .execute();
      cascadedCount = result.affected ?? 0;
    });

    if (cascadedCount > 0) {
      // fail-open（AuditService.log 内部兜底）；系统/用户动作留痕边界：topic 删除是
      // 显式动作，连带清理是其副作用——汇总一条即可追溯
      await this.auditService.log({
        action: AuditAction.CASCADE_DELETE_ATTACHMENTS,
        entityType: AUDIT_ENTITY_TYPE.TOPIC,
        entityId: id,
        actorId: actorId ?? null,
        newData: { topicId: id, count: cascadedCount },
        source: 'api',
      });
    }

    return true;
  }

  /**
   * 状态流转（close/pause/open/resume/archive 五端点共用，review-0831 任务 b916d7cc
   * 起受 TOPIC_STATUS_TRANSITIONS 矩阵约束）。
   *
   * 语义：
   * - 幂等：目标状态 == 当前状态 → 幂等成功（重复 close/pause/resume/archive 不报错）
   * - 合法流转：目标状态 ∈ 矩阵[当前状态] → 落库
   * - 非法流转（如 archived 出边、closed → paused）→ 409 ConflictException
   *
   * @param id 话题 ID
   * @param status 目标状态
   * @param actor 当前操作人，写入状态事件
   * @throws NotFoundException 话题不存在
   * @throws ConflictException 非法流转（RESOURCE_CONFLICT）
   */
  async changeStatus(id: string, status: TopicStatus, actor?: UnifiedActor) {
    return this.writeLockedTopic(id, actor, (topic) => this.applyStatusChange(topic, status));
  }

  /**
   * 已有参与者先取行锁。不存在的行不能靠 FOR UPDATE 锁住，两个首次写者都可能看见空结果。
   * 创建冲突时不改写对方的角色或游标，在下一条语句中锁定已提交的胜者并重新判断。
   */
  private async lockOrCreateParticipant(
    manager: EntityManager,
    topicId: string,
    participantId: string,
    create: () => TopicParticipant | Promise<TopicParticipant>,
  ) {
    const participants = manager.getRepository(TopicParticipant);
    const locked = () =>
      participants.findOne({
        where: { topicId, participantId },
        lock: { mode: 'pessimistic_write' },
      });
    const current = await locked();
    if (current) return { participant: current, inserted: false };
    const initial = await create();
    const rows: { participant_id: string }[] = await manager.query(
      `INSERT INTO topic_participants
         (topic_id, participant_id, role, status, joined_at, last_read_message_id)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (topic_id, participant_id) DO NOTHING
       RETURNING participant_id`,
      [
        topicId,
        participantId,
        initial.role,
        initial.status,
        initial.joinedAt,
        initial.lastReadMessageId,
      ],
    );
    if (rows.length) return { participant: initial, inserted: true };
    const concurrent = await locked();
    if (!concurrent) {
      throw new ConflictException({
        message: 'Topic participant changed. Read the current membership and retry.',
        code: ErrorCode.RESOURCE_CONFLICT,
      });
    }
    return { participant: concurrent, inserted: false };
  }

  /**
   * 加入话题（参与者激活：invited→active / left→re-join / 新行创建）
   *
   * 审计分层（plan shadowcat-sunspot-catwoman 决策 2）：join 有内部调用方
   * （roundtable 的 ensureSeatActorJoined / sendSystemMessage 复用本通道，均带
   * isActiveParticipant 幂等前置——仅在真实加入时触发）→ service 层插桩，
   * controller 层会漏掉圆桌全部自动加入。
   *
   * @param topicId 话题 ID
   * @param participantId 加入者 actor ID
   * @param participantType 加入者类型（human/agent/system）
   * @param operatorActorId 操作者 actor ID（审计用；invite-user 场景=操作 admin/creator，
   *                        缺省 = participantId——自己加入/圆桌自动加入语义正确）
   */
  async join(
    topicId: string,
    participantId: string,
    participantType: ActorType,
    operatorActorId?: string,
  ) {
    const topic = await this.findById(topicId);
    if (topic.status === TopicStatus.CLOSED) {
      throw new BadRequestException({ message: 'Topic is closed', code: ErrorCode.TOPIC_CLOSED });
    }

    const tp = await this.dataSource.transaction(async (manager) => {
      const participants = manager.getRepository(TopicParticipant);
      const { participant, inserted } = await this.lockOrCreateParticipant(
        manager,
        topicId,
        participantId,
        async () => {
          const initial = participants.create({
            topicId,
            participantId,
            participantType,
            role: TopicParticipantRole.MEMBER,
            status: ParticipantStatus.ACTIVE,
            joinedAt: new Date(),
          });
          initial.lastReadMessageId = await this.findLatestMessageId(topicId, manager);
          return initial;
        },
      );
      if (inserted) return participant;

      // 只初始化空游标。受邀和重新加入时保留已有位置，避免吞掉离开期间的增量。
      const initialize = participant.lastReadMessageId == null;
      participant.joinedAt = new Date();
      if (initialize)
        participant.lastReadMessageId = await this.findLatestMessageId(topicId, manager);
      // 只写激活字段，不覆盖角色、通知设置或另一个客户端的已读进度。
      await participants.update(
        { topicId, participantId },
        {
          status: ParticipantStatus.ACTIVE,
          leftAt: null,
          joinedAt: participant.joinedAt,
          ...(initialize ? { lastReadMessageId: participant.lastReadMessageId } : {}),
        },
      );
      return participant;
    });

    await this.eventService.create({
      eventType: EventType.AGENT_JOINED,
      resourceType: ResourceType.TOPIC,
      resourceId: topicId,
      topicId: topicId ?? undefined,
      actorId: participantId,
      actorType: participantType,
      payload: { participantId, joinedAt: tp.joinedAt },
    });

    // 审计（Phase 2）：CREATE + topic_participant；actor=操作者（invite-user 由
    // controller 传操作 admin/creator，缺省=participantId）；newData {topicId, participantId}
    await this.auditService.log({
      action: AuditAction.CREATE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC_PARTICIPANT,
      entityId: participantId,
      actorId: operatorActorId ?? participantId,
      newData: { topicId, participantId },
      source: 'api',
    });

    return { topicId, participantId, joinedAt: tp.joinedAt };
  }

  /**
   * 查话题当前最新消息 id（全序 created_at DESC, id DESC LIMIT 1），无消息返回 null。
   *
   * 用途（v1.69 未读游标语义修正）：参与者行创建/激活时的游标初始化——
   * join / inviteAgent / addEditor / update invitedAgentIds 四处复用，
   * 语义统一为「未读 = 进入房间之后的增量」。
   */
  private async findLatestMessageId(
    topicId: string,
    manager?: EntityManager,
  ): Promise<string | null> {
    const messages = manager?.getRepository(Message) ?? this.messageRepo;
    const latest = await messages.findOne({
      where: { topicId },
      order: { createdAt: 'DESC', id: 'DESC' },
      select: ['id'],
    });
    return latest?.id ?? null;
  }

  /**
   * 获取原始成员身份状态（返回 status 字段值或 null）
   */
  async getMembershipStatus(topicId: string, participantId: string): Promise<string | null> {
    const tp = await this.participantRepo.findOne({
      where: { topicId, participantId },
    });
    return tp?.status ?? null;
  }

  /**
   * 检查 actor 是否拥有话题访问权限（invited 或 active — 用于 read/join 上下文）
   */
  async hasTopicAccess(topicId: string, participantId: string): Promise<boolean> {
    const tp = await this.participantRepo.findOne({
      where: { topicId, participantId },
    });
    return (
      tp != null &&
      (tp.status === ParticipantStatus.INVITED || tp.status === ParticipantStatus.ACTIVE)
    );
  }

  /**
   * 检查 actor 是否为活跃参与者（用于 write/sendMessage 上下文）
   */
  async isActiveParticipant(topicId: string, participantId: string): Promise<boolean> {
    const tp = await this.participantRepo.findOne({
      where: { topicId, participantId },
    });
    return tp != null && tp.status === ParticipantStatus.ACTIVE;
  }

  /**
   * 🔄 [DEPRECATED] 检查指定 actor 是否已是话题的活跃参与者
   * 请使用 hasTopicAccess() 或 isActiveParticipant() 替代。
   * 保留此方法保持向后兼容，待 Controller 迁移后移除。
   */
  async isParticipant(topicId: string, participantId: string): Promise<boolean> {
    return this.hasTopicAccess(topicId, participantId);
  }

  async leave(topicId: string, participantId: string, participantType: ActorType) {
    // 校验话题存在性
    await this.findById(topicId);
    const tp = await this.participantRepo.findOne({
      where: { topicId, participantId },
    });
    if (!tp)
      throw new ForbiddenException({ message: 'Not in topic', code: ErrorCode.AGENT_NOT_IN_TOPIC });

    // ── 定点 UPDATE：只写本次离开改动的两列 ──（F1，与 D9 同款修法）
    // 整行 save() 会把读到的整行（含 notification_settings）全列回写——并发
    // PATCH notification-settings 刚写的收件偏好会被一次 leave 静默翻回。
    // 离开语义只改 status + leftAt；role/joinedAt/游标一律不动（游标保留 =
    // 离开期间的消息仍计未读，v1.69 D2 语义）。DB 侧 trg_topics_participant_count
    // 是 `UPDATE OF status` 触发且按 OLD/NEW 差值算，SET 含 status ⇒ 与 save 同效。
    const leftAt = new Date();
    await this.participantRepo.update(
      { topicId, participantId },
      { status: ParticipantStatus.LEFT, leftAt },
    );

    await this.eventService.create({
      eventType: EventType.AGENT_LEFT,
      resourceType: ResourceType.TOPIC,
      resourceId: topicId,
      topicId: topicId ?? undefined,
      actorId: participantId,
      actorType: participantType,
      payload: { participantId, leftAt },
    });

    return { topicId, participantId, leftAt };
  }

  async removeParticipant(topicId: string, actorId: string, participantId: string) {
    // 校验话题存在性
    await this.findById(topicId);

    // 不能移除自己（应使用 leave）；actor ID 全局唯一，无需比较 type
    if (actorId === participantId) {
      throw new BadRequestException({
        message: 'Use leave endpoint to remove yourself',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    const tp = await this.participantRepo.findOne({
      where: { topicId, participantId },
    });
    if (!tp)
      throw new NotFoundException({
        message: 'Participant not found',
        code: ErrorCode.AGENT_NOT_IN_TOPIC,
      });

    // ── 定点 UPDATE：只写 status + leftAt ──（F1，与 D9 同款修法；理由同 leave()：
    // 整行 save 会回写 notification_settings 等未改动列）
    const leftAt = new Date();
    await this.participantRepo.update(
      { topicId, participantId },
      { status: ParticipantStatus.LEFT, leftAt },
    );

    const participantType = await this.resolveActorTypes([participantId]).then(
      (map) => map.get(participantId) ?? ActorType.HUMAN,
    );

    await this.eventService.create({
      eventType: EventType.AGENT_LEFT,
      resourceType: ResourceType.TOPIC,
      resourceId: topicId,
      topicId: topicId ?? undefined,
      actorId: participantId,
      actorType: participantType,
      payload: { participantId, removedBy: actorId, leftAt },
    });

    // 审计（Phase 2）：DELETE + topic_participant（kick）；actor=操作者（actorId 参数，
    // service 层插桩）；newData {topicId, participantId}
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.TOPIC_PARTICIPANT,
      entityId: participantId,
      actorId,
      newData: { topicId, participantId },
      source: 'api',
    });

    return { topicId, participantId, leftAt };
  }

  async getMessages(topicId: string, query: GetMessagesQueryDto) {
    const { after, before, since, start, end, senderId } = query;
    const limit = Math.min(Math.max(Number(query.limit) || 50, 1), 100);

    /**
     * 游标互斥矩阵：语义冲突的组合直接拒绝，避免边界行为不可预期。
     * - after / start：语义重复但包含策略不同
     * - before / end：语义重复但包含策略不同
     * - start / before、end / after：半开区间组合，暂不支持
     */
    if (after !== undefined && start !== undefined) {
      throw new BadRequestException({
        message: 'Cannot use after and start together',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    if (before !== undefined && end !== undefined) {
      throw new BadRequestException({
        message: 'Cannot use before and end together',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    if (start !== undefined && before !== undefined) {
      throw new BadRequestException({
        message: 'Cannot use start and before together',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }
    if (end !== undefined && after !== undefined) {
      throw new BadRequestException({
        message: 'Cannot use end and after together',
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    const qb = this.messageRepo
      .createQueryBuilder('message')
      .where('message.topic_id = :topicId', { topicId })
      .andWhere('message.deleted_at IS NULL');

    if (senderId) {
      qb.andWhere('message.sender_id = :senderId', { senderId });
    }

    /**
     * 模式判断：
     * - forward 模式 (after/since/start/start+end)：增量/定位拉取消息，ASC 排序
     * - reverse 模式 (before/end/无参数)：加载历史消息，DESC 排序后 reverse 为正序
     */
    const isForwardMode = !!(after || since || start);

    /**
     * 单锚点验证归属与可见性。成对的闭区间锚点由同一条 SQL 校验。
     */
    const fetchAnchor = async (cursorId: string) => {
      const message = await this.messageRepo.findOne({
        where: { id: cursorId, topicId },
        select: ['createdAt', 'id'],
      });
      if (!message) {
        throw new NotFoundException({
          message: 'Message not found in this topic',
          code: ErrorCode.TOPIC_MESSAGE_NOT_FOUND,
        });
      }
      return message;
    };

    // Apply after cursor: tie-break 严格大于——子查询行比较，避免 JS Date 毫秒截断
    // （PG timestamptz 为微秒精度，JS Date 仅毫秒，绑定 Date 会让锚点自身满足 created_at > :d）
    if (after) {
      await fetchAnchor(after);
      qb.andWhere(
        '(message.created_at, message.id) > (SELECT am.created_at, am.id FROM messages am WHERE am.id = :afterId)',
        { afterId: after },
      );
    }

    // Apply before cursor: tie-break 严格小于（子查询行比较）
    if (before) {
      await fetchAnchor(before);
      qb.andWhere(
        '(message.created_at, message.id) < (SELECT am.created_at, am.id FROM messages am WHERE am.id = :beforeId)',
        { beforeId: before },
      );
    }

    // 两端的归属、存活和方向一次查清。时间戳回到 Date 将丢失同一毫秒内的微秒顺序。
    if (start && end) {
      const [range]: { reversed: boolean }[] = await this.messageRepo.query(
        `SELECT (a.created_at, a.id) > (b.created_at, b.id) AS reversed
           FROM messages a JOIN messages b ON b.topic_id = a.topic_id
          WHERE a.id = $1 AND b.id = $2 AND a.topic_id = $3
            AND a.deleted_at IS NULL AND b.deleted_at IS NULL`,
        [start, end, topicId],
      );
      if (!range) {
        throw new NotFoundException({
          message: 'Message not found in this topic',
          code: ErrorCode.TOPIC_MESSAGE_NOT_FOUND,
        });
      }
      if (range.reversed) {
        throw new BadRequestException({
          message: 'Start message is after end message',
          code: ErrorCode.VALIDATION_ERROR,
        });
      }
    }

    /**
     * Apply start cursor: tie-break 含锚点 >= （子查询行比较）
     * 与 after 的区别：start 包含锚点消息本身，适合"从某条消息开始看"的场景。
     */
    if (start) {
      if (!end) await fetchAnchor(start);
      qb.andWhere(
        '(message.created_at, message.id) >= (SELECT am.created_at, am.id FROM messages am WHERE am.id = :startId)',
        { startId: start },
      );
    }

    /**
     * Apply end cursor: tie-break 含锚点 <= （子查询行比较）
     * 与 before 的区别：end 包含锚点消息本身，适合"向上定位阅读"的场景。
     */
    if (end) {
      if (!start) await fetchAnchor(end);
      qb.andWhere(
        '(message.created_at, message.id) <= (SELECT am.created_at, am.id FROM messages am WHERE am.id = :endId)',
        { endId: end },
      );
    }

    // Apply since timestamp: fetch messages created strictly after the given ISO timestamp
    if (since) {
      const sinceDate = new Date(since);
      if (!isNaN(sinceDate.getTime())) {
        qb.andWhere('message.created_at > :sinceDate', { sinceDate });
      }
    }

    if (isForwardMode) {
      qb.orderBy('message.createdAt', 'ASC').addOrderBy('message.id', 'ASC');
    } else {
      qb.orderBy('message.createdAt', 'DESC').addOrderBy('message.id', 'DESC');
    }
    qb.take(limit);

    const [items, total] = await qb.getManyAndCount();

    // 反向模式：DESC 取最新/更早的 N 条，需要 reverse 为正序（从旧到新）以便前端渲染
    const orderedItems = isForwardMode ? items : [...items].reverse();

    // 映射为 API 形状（发送者 profile 注入，与 fetchUnreadMessages 共用同一映射）
    const messages = await this.mapToMessageDtos(orderedItems);

    /**
     * Cursor 语义：
     * - forward 模式 (after/since/start/start+end)：nextCursor 是当前批次最新的消息 id
     * - reverse 模式 (before/end/无参数)：nextCursor 是当前批次最旧的消息 id
     */
    const nextCursor =
      messages.length > 0
        ? isForwardMode
          ? messages[messages.length - 1].id
          : messages[0].id
        : null;

    return {
      messages,
      nextCursor,
      hasMore: messages.length === limit && total > limit,
    };
  }

  /**
   * 提取本条消息的提及列表（D3 写时提取，v1.96.0-dev 未读语义批）。
   *
   * 契约（**两个不同的失败语义，勿混**）：
   * - **成功**：恒返**数组**（无提及 → `[]`，绝不 null——`messages.mentions` 是 jsonb
   *   NOT NULL，写 null 会 23502）；元素一律**小写** actor id，外加广播令牌 `"*"`。
   *   小写是双读面稳定性的必要条件：PG `::text` 恒小写而 JS 侧源头来自 DB，写入侧再
   *   `toLowerCase()` 一次，两读面（buildUnreadMessageQb / findMyUnreadCounts）永不漂移。
   * - **失败**：本方法**抛出**（不吞、不返回 `[]`）——由**调用方** fail-open 处理：
   *   `sendMessage` 用 try/catch 包住本调用，失败时 `mentions` 保持 `undefined`
   *   ⇒ 该列不进 save（DB default `[]` 兜底）+ 响应**省略 `mentions` 键** + error 日志。
   *   ⚠️ 「省略键」≠「无提及」：无提及是 `[]`，省略是"没算出来"——调用方不得把两者当同一件事
   *   （这也是本方法不返回 `[]` 兜底的原因：吞掉异常会让"提取失败"伪装成"真的没有提及"）。
   *
   * 规则（全谱，逐条对应 plan D3）：
   * 1. `stripMentionNoise(content)` 剥噪——fenced code / inline code / blockquote 里的
   *    `@` 不算提及（复用圆桌 R5 同款纯函数，禁止另写正则）；
   * 2. 候选 = **全部**参与者行（含 invited / left，不只 active）过滤 system 哨兵——
   *    受邀/离开期间被 @ 必须被记录：left 行 re-join 后该消息才在其未读中生效
   *    （未读只统计 invited/active 行），漏记 = re-join 后信号永久丢失；
   * 3. `findMentionedLabels` 在候选**显示名**上做 token 级精确匹配，命中后经
   *    **name→ids 多值映射**展开（禁 `Map<name, id>`：显示名不唯一是合法数据，
   *    后者覆盖前者 = 静默漏提）；
   * 4. `hasAllMention` → 追加 `"*"`（PG `mentions @> '"*"'::jsonb` 命中数组含标量特例）；
   * 5. **replyTo 闭环**：父消息存在且其 sender 是「本发送者 / system 哨兵 / 无参与者行」
   *    之外的有效参与者 → 追加（回复某人 = 提及该人，收件人不因正文没写 @ 而漏收）；
   * 6. 去重（Set）。
   *
   * 为什么多一个 `senderId`（plan 的签名简写为 `(topicId, content, replyToId)`）：
   * 规则 5 必须能判定「父 sender = 本发送者 → 跳过」（自己 @ 自己没有意义，且自发消息
   * 永不计入自己未读），不传发送者就无法实现该规则。语义与 plan 一致，只是把隐含参数
   * 显式化。
   *
   * 成本：每次发送 +3 查询（参与者行 / profiles / replyTo 时 +1 父消息读）。
   * **调用方必须 fail-open**（见上「失败」条：catch → 不写该列 + 省略 mentions 键 + error 日志）。
   *
   * @param topicId  话题 ID（参与者候选的取数范围）
   * @param senderId 本发送者 actor id（用于 replyTo 自我提及短路）
   * @param content  消息正文（自然 markdown）
   * @param replyToId 回复的父消息 id（无回复传 null）
   * @returns 成功时：小写 actor id 数组 + 可能的 `"*"`（无提及 → `[]`）；
   *   失败时**抛出**（由调用方 fail-open，本方法不返回 `[]` 兜底）
   * @throws 取候选行 / 解析 profile 的查询失败（不吞异常）
   */
  private async resolveMentionIds(
    topicId: string,
    senderId: string,
    content: string,
    replyToId: string | null,
  ): Promise<string[]> {
    // 1. 剥噪
    const text = stripMentionNoise(content ?? '');

    // 2. 候选参与者（全状态，过滤 system 哨兵——哨兵不可 @）
    const rows = await this.participantRepo.find({
      where: { topicId },
      select: ['participantId'],
    });
    const candidateIds = [...new Set(rows.map((r) => r.participantId))].filter(
      (id) => id !== SYSTEM_ACTOR_ID,
    );

    // 3. 显示名解析（R1 收口：一律经 ActorProfileService，禁止自建 actors 查询）
    const profiles = candidateIds.length
      ? await this.resolveActorProfiles(candidateIds)
      : new Map<string, ActorProfile>();

    // name → ids **多值**映射（同名参与者合法存在，单值映射会漏提）
    const idsByName = new Map<string, string[]>();
    for (const [id, profile] of profiles) {
      const name = profile.name;
      if (!name) continue; // 兜底名/空名不可寻址
      const bucket = idsByName.get(name);
      if (bucket) bucket.push(id);
      else idsByName.set(name, [id]);
    }

    const mentions = new Set<string>();
    for (const label of findMentionedLabels(text, [...idsByName.keys()])) {
      for (const id of idsByName.get(label) ?? []) {
        mentions.add(id.toLowerCase());
      }
    }

    // 4. 广播令牌 @all → "*"
    // 注记：若某参与者显示名恰为 "all"，@all 会同时命中其 id 与 "*"——与圆桌
    // 「@all 永远按广播语义处理、无法单独寻址」同规，不阻断。
    if (hasAllMention(text)) mentions.add('*');

    // 5. replyTo 闭环
    if (replyToId) {
      const parent = await this.messageRepo.findOne({
        where: { id: replyToId },
        select: ['id', 'senderId'],
      });
      // 父消息已软删 → findOne 默认滤软删 → parent=null → 自然跳过
      // （@DeleteDateColumn 的默认过滤即守卫，不手写 deleted_at 条件）
      const parentSender = parent?.senderId;
      if (
        parentSender &&
        parentSender !== senderId && // 自己回复自己不算提及（自发永不计入自己未读）
        parentSender !== SYSTEM_ACTOR_ID && // 系统消息不可 @
        candidateIds.includes(parentSender) // 父 sender 必须仍是本话题参与者
      ) {
        mentions.add(parentSender.toLowerCase());
      }
    }

    // 6. 去重（Set 天然去重，转数组返回）
    return [...mentions];
  }

  /**
   * 发送消息
   *
   * @param topicId 话题 ID
   * @param senderId 发送者 actor ID
   * @param senderType 发送者类型（human / agent / system）
   * @param dto 消息 DTO
   * @param senderRole 人类发送者角色（仅 human 有效，用于 private 话题 admin 放行）
   */
  async sendMessage(
    topicId: string,
    senderId: string,
    senderType: ActorType,
    dto: SendMessageDto,
    senderRole?: UserRole,
  ) {
    const topic = await this.findById(topicId);
    if (topic.status === TopicStatus.CLOSED) {
      throw new BadRequestException({ message: 'Topic is closed', code: ErrorCode.TOPIC_CLOSED });
    }
    if (topic.status === TopicStatus.PAUSED) {
      throw new BadRequestException({ message: 'Topic is paused', code: ErrorCode.TOPIC_PAUSED });
    }
    if (topic.status === TopicStatus.ARCHIVED) {
      throw new BadRequestException({
        message: 'Topic is archived',
        code: ErrorCode.TOPIC_ALREADY_ARCHIVED,
      });
    }

    const actorType = senderType === ActorType.HUMAN ? ActorType.HUMAN : ActorType.AGENT;

    // 私密话题中，未加入的成员不能通过发消息自动 join。
    // v1.37 放行扩展（行为变更，见 docs/architecture.md §7.2）：
    //   - ADMIN：安全姿态放宽——admin 对 private 话题发言不再 403（此前连 admin 都卡死）
    //   - owner 代理：发送者是 creator（agent）的人类 owner 时视同 creator 放行
    const settings = topic.settings || {};
    if (settings.visibility === Visibility.PRIVATE) {
      const participant = await this.participantRepo.findOne({
        where: { topicId, participantId: senderId, status: ParticipantStatus.ACTIVE },
      });
      if (!participant) {
        // admin 短路：不触发 owner 代理查询（性能短路铁律）
        const isAdmin = senderRole === UserRole.ADMIN;
        // owner 代理判定仅对 human 有效：senderType=system 在上方已归一为 AGENT，
        // actorType===HUMAN 前置判断天然排除 system/agent，不触发查询（评审 M-h 加固：
        // 显式声明 role，去除对「归一在前」语句顺序的隐式依赖）
        const ownerProxyActor: UnifiedActor = {
          id: senderId,
          type: actorType,
          // role 仅 human 有效；非 human 显式置 undefined（UnifiedActor.role 可选）
          role: senderType === ActorType.HUMAN ? senderRole : undefined,
        };
        const isOwnerProxy =
          !isAdmin && actorType === ActorType.HUMAN
            ? await this.ownerProxy.isOwnerProxy(topic.creatorId, ownerProxyActor)
            : false;
        if (!isAdmin && !isOwnerProxy) {
          throw new ForbiddenException({
            message: 'You must join the topic before sending messages',
            code: ErrorCode.AGENT_NOT_IN_TOPIC,
          });
        }
      }
    }

    // --- 1. replyTo 校验（非法格式 / 不存在 / 跨话题 → 400） ---
    if (dto.replyTo) {
      const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!uuidRegex.test(dto.replyTo)) {
        throw new BadRequestException({
          message: 'replyTo must be a valid UUID',
          code: ErrorCode.VALIDATION_ERROR,
        });
      }
      const replyMessage = await this.messageRepo.findOne({
        where: { id: dto.replyTo },
        select: ['id', 'topicId'],
      });
      if (!replyMessage) {
        throw new BadRequestException({
          message: `Message ${dto.replyTo} not found`,
          code: ErrorCode.MESSAGE_NOT_FOUND,
        });
      }
      if (replyMessage.topicId !== topicId) {
        throw new BadRequestException({
          message: 'Cannot reply to a message from another topic',
          code: ErrorCode.VALIDATION_ERROR,
        });
      }
    }

    // --- 2. content 长度校验 ---
    const MAX_CONTENT_LENGTH = 10000;
    if (dto.content && dto.content.length > MAX_CONTENT_LENGTH) {
      throw new BadRequestException({
        message: `Content exceeds maximum length of ${MAX_CONTENT_LENGTH} characters`,
        code: ErrorCode.VALIDATION_ERROR,
      });
    }

    const { clientRequestId, ...messageDto } = dto;

    // --- 3. 附件绑定校验（MinIO 媒体附件 P0，plan §4.1/§0.4）---
    // 全部存在 + 上传者=发送者 + 绑定本 topic；通过后服务端覆盖写
    // metadata.attachments 索引（客户端在 dto.metadata 自传的 attachments 键
    // 不被信任——索引必须由服务端背书；content 是渲染事实，允许与索引不一致）。
    // 幂等/非幂等两条写路径共用 messageDto.metadata，此处统一点介入。
    if (dto.attachmentIds?.length) {
      const attachmentMeta = await this.validateAttachmentsForMessage(
        topicId,
        senderId,
        dto.attachmentIds,
      );
      messageDto.metadata = { ...(messageDto.metadata || {}), attachments: attachmentMeta };
    } else {
      // 写路径堵漏（P1）：客户端不带 attachmentIds（含显式传 []——DTO 校验放行
      // 空数组）却自传 metadata.attachments 键时，索引必须删除——索引只允许两种
      // 存活态：服务端背书（上方 truthy 分支）或不存在，无第三态。先展开拷贝再
      // delete，防浅拷贝原地污染调用方 dto（评审 N1）。
      messageDto.metadata = { ...messageDto.metadata };
      delete messageDto.metadata.attachments;
    }

    // --- 3.5 提及提取（D3，写时提取；两条写路径共用本结果）---
    // 为什么在**事务外**提取（幂等路径）：提取是纯读 + 可能失败，放进事务会拖长事务
    // 且在失败时回滚整条消息——提及是**附带事实**，不得让发送失败。fail-open 语义：
    // 失败 → `mentions` 保持 undefined → save 时该列不出现（DB default `[]` 兜底，
    // 绝不写 null——jsonb NOT NULL 会 23502）→ 响应省略 mentions 键 + error 日志。
    let mentions: string[] | undefined;
    try {
      mentions = await this.resolveMentionIds(topicId, senderId, dto.content, dto.replyTo ?? null);
    } catch (err) {
      this.logger.error(
        `mention extraction failed (fail-open, message still sent): topicId=${topicId} ` +
          `senderId=${senderId} err=${(err as Error).message}`,
      );
    }

    // 无论有无幂等键，消息、自动加入和事件都共用一次提交。
    try {
      const { saved, event } = await this.dataSource.transaction(async (manager) => {
        const msgRepo = manager.getRepository(Message);
        const message = msgRepo.create({
          topicId,
          senderId,
          senderType: actorType,
          type: messageDto.type || MessageType.CHAT,
          content: messageDto.content,
          replyToId: messageDto.replyTo || null,
          metadata: messageDto.metadata || {},
          // 提及（D3）：事务外已提取；undefined 时不设该列 → DB default [] 兜底
          ...(mentions !== undefined ? { mentions } : {}),
        });
        const savedMsg = await msgRepo.save(message);

        if (clientRequestId) {
          await manager.getRepository(IdempotencyRecord).save({
            actorId: senderId,
            clientRequestId,
            entityType: 'message',
            entityId: savedMsg.id,
          });
        }

        // 自动 join（事务内，原子条件 upsert 防 PK 冲突 23505；
        // 不覆盖 role/joinedAt——见 AUTO_JOIN_PARTICIPANT_SQL 注释）
        // $3=savedMsg.id 只作用于 INSERT 分支（首发 auto-join 的「加入点即已读点」）；
        // ON CONFLICT 分支不再推进游标（D1：游标只经 markAsRead/digest 推进）
        await manager.query(AUTO_JOIN_PARTICIPANT_SQL, [topicId, senderId, savedMsg.id]);

        // topic 统计（message_count / last_message_at）由 DB trigger
        // trg_topics_message_stats 维护，应用层不写，避免双写。

        const event = await this.eventService.persist(manager, {
          eventType: EventType.NEW_MESSAGE,
          resourceType: ResourceType.MESSAGE,
          resourceId: savedMsg.id,
          topicId,
          actorId: senderId,
          actorType,
          payload: { messageId: savedMsg.id, type: savedMsg.type },
        });
        return { saved: savedMsg, event };
      });
      this.eventService.publish(event);

      // 领域事实（hint 阶段二）：**幂等事务 resolve 之后**才写——事务内写会在回滚时留下
      // 假事实；而下面的 replay 分支（catch 中 23505）**绝不 emit**（那不是一次真实写入，
      // 重放若也发提示 = 同一动作被提示两次）
      emitFact('topic.message_sent', { topicId, messageId: saved.id });

      // 凭证扫描（v1.94.0-dev）：与上面的事实**同门控**（事务 resolve 之后）——幂等 replay
      // 走 catch 分支提前返回，走不到这里（同一份消息不会被重复计入告警与提示分母）
      emitCredentialScanFactIfHit(messageDto.content, {
        resourceKind: 'topic_message',
        resourceId: topicId,
        actorId: senderId,
      });

      // 只审计真实写入。重放不重复记，正文不入审计。
      await this.auditService.log({
        action: AuditAction.CREATE,
        entityType: AUDIT_ENTITY_TYPE.MESSAGE,
        entityId: saved.id,
        actorId: senderId,
        newData: { messageId: saved.id, topicId, topicTitle: topic.title },
        source: 'api',
      });

      // 事务成功后更新 Agent 活跃时间
      if (actorType === ActorType.AGENT) {
        const agent = await this.agentRepo.findOne({ where: { id: senderId } });
        if (agent) {
          agent.lastActiveAt = new Date();
          await this.agentRepo.save(agent);
        }
      }

      // 查询 sender 信息并构建一致响应（mentions = 本次写时提取结果）
      return await this.buildMessageResponse(saved, senderId, actorType, mentions);
    } catch (err: unknown) {
      const pgErr = err as { code?: string; constraint?: string };
      if (
        clientRequestId &&
        pgErr.code === '23505' &&
        pgErr.constraint === 'uq_idempotency_actor_key'
      ) {
        // 幂等重放
        const idempotencyRepo = this.dataSource.getRepository(IdempotencyRecord);
        const record = await idempotencyRepo.findOne({
          where: { actorId: senderId, clientRequestId },
        });
        if (!record) {
          throw err;
        }
        const existingMsg = await this.messageRepo.findOne({
          where: { id: record.entityId },
        });
        if (!existingMsg) {
          throw new NotFoundException({
            message: 'Message not found for idempotent replay',
            code: ErrorCode.MESSAGE_NOT_FOUND,
          });
        }

        // 构建与正常路径一致的响应形状。
        // mentions 取**已落库**的列（NOT NULL 恒数组）——重放回放的是首次写入时持久化的
        // 提取结果（无法回溯"当时提取是否失败"，见 buildMessageResponse 的边界注记）；
        // unreadCount 由 buildMessageResponse 现算（响应时刻快照，重放不写库故无变化）。
        return {
          ...(await this.buildMessageResponse(
            existingMsg,
            senderId,
            actorType,
            Array.isArray(existingMsg.mentions) ? existingMsg.mentions : [],
          )),
          idempotentReplay: true,
        };
      }
      throw err;
    }
  }

  /**
   * 附件绑定前置校验（sendMessage，plan §4.1）。
   *
   * 规则（任务书钉死）：
   * - 任一附件不存在（含已软删——find 默认滤软删）→ 404 ATTACHMENT_NOT_FOUND；
   * - 上传者≠发送者 → 403 ATTACHMENT_FORBIDDEN（写路径语义：存在但无权操作）；
   * - 绑定他 topic（topicId 不等，含 doc 绑定/null）→ 403 ATTACHMENT_FORBIDDEN
   *   （单绑定模型：跨场景复用 = 重新上传，plan §0.3）。
   *
   * 返回按输入顺序（含重复，与 ≤9 上限语义一致）映射的 metadata.attachments
   * 索引条目；sizeBytes 显式 Number()（bigint string → number，批 1 钉死的转换点）。
   * 返回类型钉为 Omit<MessageAttachment, 'contentUrl' | 'thumbnailContentUrl' | 'expired'>
   * & { hasThumbnail: boolean }：索引落库**不含**任何投影 URL（contentUrl /
   * thumbnailContentUrl 都是响应层经 buildContentUrl / buildThumbnailUrl 派生的），
   * 也**不含** `expired`（那是响应时纯函数，见 §1.1——过期与否随时间变化，入索引即失真）；
   * 索引只存布尔 `hasThumbnail`（**required**，写路径恒产出——optional 会弱化
   * 缺席语义的 pin）与静态事实 expiresAt/clientMimeType。响应层据此条件展开
   * thumbnailContentUrl 并实时计算 expired。防索引形状与投影条目漂移
   * （P1 钉钉、P2 批 1 扩展、TTL 批扩展）。
   *
   * 过期拒绝（R2 定案，v1.90.0-dev）：引用**已过期**附件 → 400·12009
   * （死了就是死了：不许把过期 id 写进新消息索引）。
   */
  private async validateAttachmentsForMessage(
    topicId: string,
    senderId: string,
    attachmentIds: string[],
  ): Promise<
    Array<
      Omit<MessageAttachment, 'contentUrl' | 'thumbnailContentUrl' | 'expired'> & {
        hasThumbnail: boolean;
      }
    >
  > {
    const rows = await this.attachmentRepo.find({ where: { id: In(attachmentIds) } });
    const byId = new Map(rows.map((row) => [row.id, row]));
    return attachmentIds.map((id) => {
      const attachment = byId.get(id);
      if (!attachment) {
        throw new NotFoundException({
          message: `Attachment ${id} not found`,
          code: ErrorCode.ATTACHMENT_NOT_FOUND,
        });
      }
      if (attachment.uploaderId !== senderId) {
        throw new ForbiddenException({
          message: 'Cannot attach an attachment uploaded by another actor',
          code: ErrorCode.ATTACHMENT_FORBIDDEN,
        });
      }
      if (attachment.topicId !== topicId) {
        throw new ForbiddenException({
          message: 'Attachment is not bound to this topic',
          code: ErrorCode.ATTACHMENT_FORBIDDEN,
        });
      }
      // 过期拒绝（R2）：死资源不得进新消息的索引快照（投影侧的 expired 只服务
      // 历史消息的墓碑呈现，不是"可以继续引用"的许可）
      if (isAttachmentExpired(attachment.expiresAt)) {
        throw new BadRequestException({
          message:
            `Attachment ${id} has expired and cannot be referenced in a new message; ` +
            `upload or request a new copy`,
          code: ErrorCode.ATTACHMENT_EXPIRED,
        });
      }
      return {
        id: attachment.id,
        originalName: attachment.originalName,
        mimeType: attachment.mimeType,
        // 展示信息入索引快照（静态事实；卡片图标分类用——非图片 mimeType 恒
        // octet-stream 无信息量）。非法/缺失 → null，与上传响应同口径
        clientMimeType: attachment.clientMimeType ?? null,
        sizeBytes: Number(attachment.sizeBytes),
        // 静态事实入快照（§1.1）：事后改 topic TTL 不追溯，索引无需 join 附件表即可
        // 供投影计算 expired；null = 永久
        expiresAt: attachment.expiresAt ? attachment.expiresAt.toISOString() : null,
        // 索引只存布尔（URL 是响应层派生物）：发送时刻的缩略图有无快照，
        // 之后缩略图生成/丢失都不改写历史索引（投影按索引走，见 projectAttachments）
        hasThumbnail: !!attachment.thumbKey,
      };
    });
  }

  /**
   * 消息附件投影（P1）：把服务端背书的 metadata.attachments 索引投影为响应
   * 恒存在的 MessageAttachment[]。
   *
   * 防御过滤（存量为脏的兜底，plan §1 快照语义）：非数组 → []；条目非对象 /
   * id/originalName/mimeType 非 string / sizeBytes 无法转有限 number → 丢弃
   * （NaN 经 JSON.stringify 序列化成 null 会破坏 number 契约——评审 N1）。
   * 输出恒 8 字段 + **条件第 9 键**（P2 批 1）：contentUrl 由 buildContentUrl
   * 单一拼装点派生（相对路径，下载需拼 base + 携带凭证）；索引 `hasThumbnail`
   * **严格 `=== true`** 才追加 thumbnailContentUrl（buildThumbnailUrl 派生），
   * 其余情形（false / 缺键 / 非布尔垃圾值）字面缺键——绝不落 null/空串；
   * hasThumbnail 自身是存储态、不透传（strip，不出现在响应）。
   * 不验证归属——归属/权限由 /content、/thumbnail 端点鉴权兜底。
   *
   * TTL 字段（v1.90.0-dev §1.1，**四表面同一口径**）：
   * - `expiresAt`：从索引快照取（**静态事实**）；索引缺键/非字符串（存量消息）→ null；
   * - `expired`：**响应时纯函数** `expiresAt < now()`（不入索引——过期与否随时间变化，
   *   入索引即失真）；非法日期串 → false（宁可显示可下载，也不因脏数据置灰）；
   * - `clientMimeType`：展示信息（索引缺键 → null）。
   * 全程**不 join 附件表**（投影设计不变量：索引即事实，附件行删除/过期都不改写历史消息）。
   *
   * @param metadata 消息实体的 metadata（jsonb，可能为 undefined/null）
   * @returns 恒存在数组（无附件 = []）
   */
  private projectAttachments(
    metadata: Record<string, unknown> | undefined | null,
  ): MessageAttachment[] {
    const raw = metadata?.attachments;
    if (!Array.isArray(raw)) return [];
    const now = new Date();
    return raw
      .filter(
        (entry): entry is Record<string, unknown> =>
          entry !== null &&
          typeof entry === 'object' &&
          typeof (entry as Record<string, unknown>).id === 'string' &&
          typeof (entry as Record<string, unknown>).originalName === 'string' &&
          typeof (entry as Record<string, unknown>).mimeType === 'string' &&
          Number.isFinite(Number((entry as Record<string, unknown>).sizeBytes)),
      )
      .map((entry) => {
        const id = entry.id as string;
        const expiresAt = typeof entry.expiresAt === 'string' ? entry.expiresAt : null;
        // 判据走单一事实源（与 GC 谓词 expires_at < now() 同义；非法串 → false）
        const expired = isAttachmentExpired(expiresAt, now);
        const clientMimeType =
          typeof entry.clientMimeType === 'string' ? entry.clientMimeType : null;
        // 缺席语义：hasThumbnail 严格 === true 才出现 thumbnailContentUrl 键；
        // 无缩略图时字面缺键（不回退 null/''）——四表面同一口径（P2 批 1）
        return {
          id,
          originalName: entry.originalName as string,
          mimeType: entry.mimeType as string,
          clientMimeType,
          sizeBytes: Number(entry.sizeBytes),
          expiresAt,
          expired,
          contentUrl: buildContentUrl(id),
          ...(entry.hasThumbnail === true ? { thumbnailContentUrl: buildThumbnailUrl(id) } : {}),
        };
      });
  }

  /**
   * 构建 sendMessage 一致响应形状：解析 sender 名称/头像 + 统一字段映射。
   * 正常路径与幂等 replay 路径共用，保证响应契约一致。
   * 统一批 A2：sender 解析改走公共 ActorProfileService（withDeleted 查询覆盖软删 actor，
   * 顺带修复软删 agent 因 eager join 过滤而 senderAvatar 恒 null 的既有缺陷——R7 行为变更）。
   *
   * v1.96.0-dev 未读语义批 D2：本方法同时是**发送响应附带字段的唯一组装点**——
   * `unreadCount` 与 `mentions` 都在这里条件展开，三条返回路径（无幂等 / 幂等 / replay）
   * 天然同形状，不靠调用方各自拼装（那样必然漂移）。
   *
   * @param msg      已落库的消息实体（replay 路径传回放的既有行）
   * @param senderId 发送者 actor id（unreadCount 的"我"）
   * @param actorType 发送者类型（senderName 兜底分支用）
   * @param mentions D3 提取结果：**undefined = 提取失败 → 省略 mentions 键**（fail-open）。
   *   replay 路径由调用方传已落库的 `msg.mentions` 列（列是 NOT NULL，恒为数组）——
   *   即"重放回放的是首次写入时**持久化**的提取结果"。已知边界（如实声明）：首次写入时
   *   提取失败的行，其列是 DB 默认 `[]`，重放会回显 `[]`，与"真的无提及"无法区分——
   *   本批不引入标记列（无 migration），该边界由列语义本身决定。
   */
  private async buildMessageResponse(
    msg: Message,
    senderId: string,
    actorType: ActorType,
    mentions?: string[],
  ) {
    const profile = (await this.actorProfileService.resolveProfiles([senderId])).get(senderId);
    // 真孤儿（actors 表无行）兜底：按 actorType 归位（契约：'Unknown' 仅留真孤儿）
    const senderName =
      profile?.name ?? (actorType === ActorType.HUMAN ? 'Unknown User' : 'Unknown Agent');
    const senderAvatar = profile?.avatarUrl ?? null;

    // 圆桌座位标签：仅透传 metadata.seatLabel 单键（座位子身份展示语义，
    // 设计 docs/modules/roundtable-design.md §6/§7），不透全量 metadata——隐私/体积。
    // 无该键时字段缺省：条件展开让响应对象字面缺键，JSON 序列化不出 null。
    const seatLabel = msg.metadata?.seatLabel;
    // 圆桌主脑标记（M3 阶段 3，r13）：仅透传 metadata.seatCoordinator 单键
    // （仅主脑座位落库时写入 true，缺省不写——载荷瘦，普通座位/人类/系统响应
    // 字面缺键），web 消息流据此渲染主脑 badge（§3 from.coordinator 同源语义）
    const seatCoordinator = msg.metadata?.seatCoordinator === true;

    // ── D2：发送者本话题未读快照（fail-open，失败省略键 + warn）──
    // 口径与 GET /topics/:id/messages/unread 完全同源（共用 resolveUnreadContext +
    // countUnreadMessages）——「发送响应里的 unreadCount」与「随后 GET unread」必须一致，
    // 否则调用方会看到自己刚被告诉的数字当场变化。
    // 时序前提：本方法在游标 upsert **之后**才被调用（三条路径都是），故读到的是
    // 发送生效后的真实快照。首次发言 auto-join（INSERT 分支游标落本条）自然得 0。
    let unreadCount: number | undefined;
    try {
      const { anchorId, mentionsOnly } = await this.resolveUnreadContext(msg.topicId, senderId);
      unreadCount = await this.countUnreadMessages(msg.topicId, anchorId, senderId, mentionsOnly);
    } catch (err) {
      this.logger.warn(
        `send response unreadCount computation failed (fail-open, key omitted): ` +
          `topicId=${msg.topicId} senderId=${senderId} err=${(err as Error).message}`,
      );
    }

    return {
      id: msg.id,
      topicId: msg.topicId,
      senderId: msg.senderId,
      senderType: actorType === ActorType.HUMAN ? 'human' : msg.senderType,
      senderName,
      senderAvatar,
      ...(typeof seatLabel === 'string' && seatLabel ? { seatLabel } : {}),
      ...(seatCoordinator ? { seatCoordinator: true } : {}),
      content: msg.content,
      replyTo: msg.replyToId,
      type: msg.type,
      createdAt: msg.createdAt,
      // 附件投影恒存在（P1，与 mapToMessageDtos 同规）
      attachments: this.projectAttachments(msg.metadata),
      // D3 提及：条件展开——省略 = 提取失败（**不是**"无提及"，无提及是 `[]`）
      ...(mentions !== undefined ? { mentions } : {}),
      // D2 未读数：条件展开——省略 = 计算失败（**不是** 0，也不是"无未读"）
      ...(unreadCount !== undefined ? { unreadCount } : {}),
    };
  }

  /**
   * 获取话题未读消息数与增量消息列表。
   *
   * 消息全序 = (created_at, id) ASC（plan §2.1 tie-break 契约）。
   *
   * 未读判据（v1.85 收口）：**自己发的消息不算自己未读**（sender_id <> actorId）。
   * 主路径由游标天然排除；本方法在 count / list / hasMore 三口径上再显式带上 sender
   * 排除，覆盖游标缺失（无 participant 行 / lastReadMessageId 为空）与锚点悬空
   * （游标消息被软删）两条**降级路径**——否则降级会把自发消息误算成未读。
   * - 无游标 → 全量未读 = 该 topic 未删且非自发的消息数，messages 从话题开头取前 limit 条；
   * - 否则返回 lastReadMessageId 之后的新消息数量（全序 after 语义），
   *   以及按全序 ASC 的前 limit 条未读消息。
   *
   * **提及过滤模式（D4，v1.96.0-dev）**：调用方在 `topic_participants.notification_settings`
   * 开启 `mentions_only` 时，计数与列表只保留**提及我**（或 `@all`）的消息。响应恒带
   * `mentionsOnly` 回显本响应采用的口径。
   *
   * ⚠️ **模式与锚点正交**（D4 硬约束）：只有「无参与者行」才取 `false`（没有设置可读）；
   * **锚点悬空降级分支沿用该行设置**（participant 行存在、设置可读）。若悬空时改用
   * `false`，本读面与 agent.service `findMyUnreadCounts`（无条件读该行设置）会在悬空态
   * 分岔——那是本批必须禁止引入的新缺陷。
   *
   * @param query.limit 返回消息条数 1~50，默认 20；不影响 unreadCount
   * @param actorId 当前 actor；省略时仅返回话题消息总量，不参与未读语义（见下方分支注释）
   */
  async getUnread(
    topicId: string,
    query: UnreadQueryDto,
    actorId?: string,
    _actorType?: ActorType,
  ) {
    const topic = await this.findById(topicId);
    const limit = Math.min(Math.max(Number(query.limit) || 20, 1), 50);

    // ── 无 actorId → 仅返回消息总量 ──
    // 没有 actor 上下文就无从定义「谁的未读」，故回退话题消息总量（含自发、含语义上的
    // 全量口径），**不参与未读语义**。生产不可达：controller 恒传 actor.id；
    // 该分支只服务直调 service 的场景（如内部统计），行为与 v1.85 前逐字一致。
    // mentionsOnly 恒带（false = 无 actor 即无设置可读），保持响应形状对调用方稳定。
    if (!actorId) {
      return {
        topicId,
        unreadCount: topic.messageCount,
        messages: [],
        hasMore: false,
        mentionsOnly: false,
      };
    }

    // 游标 + 提及模式一次解析（与 sendMessage 的 D2 unreadCount 共用同一口径，
    // 禁止在此内联第二份「participant → anchor → mode」逻辑）
    const { anchorId, mentionsOnly } = await this.resolveUnreadContext(topicId, actorId);

    // ── 无有效锚点（从未读过 / 无 participant 行 / 锚点悬空）→ 全量未读，messages 从头给 ──
    // 三个子场景同谓词（仅 anchor 为 null），故合并为一个分支；差异只在是否回带
    // lastReadMessageId（只有真锚点存在时才回带，保持既有响应形状不变）。
    if (!anchorId) {
      const unreadCount = await this.countUnreadMessages(topicId, null, actorId, mentionsOnly);
      const messages = await this.fetchUnreadMessages(topicId, null, limit, actorId, mentionsOnly);
      return {
        topicId,
        unreadCount,
        messages,
        hasMore: unreadCount > messages.length,
        mentionsOnly,
      };
    }

    // tie-break after 语义：子查询行比较（DB 内微秒精度，避免 JS Date 毫秒截断误算锚点自身）
    const unreadCount = await this.countUnreadMessages(topicId, anchorId, actorId, mentionsOnly);

    // 取前 limit 条未读消息
    const messages = await this.fetchUnreadMessages(
      topicId,
      anchorId,
      limit,
      actorId,
      mentionsOnly,
    );

    return {
      topicId,
      unreadCount,
      lastReadMessageId: anchorId,
      messages,
      hasMore: unreadCount > messages.length,
      mentionsOnly,
    };
  }

  /**
   * 未读口径解析：游标锚点 + 提及过滤模式（D4 单一解析点）。
   *
   * `getUnread` 与 `sendMessage` 的 D2 `unreadCount` **共用本方法**——两个读面若各写
   * 一份「participant → anchor → mode」推导，必然在某次改动后分岔（本批的核心风险面）。
   *
   * 语义（与 v1.85 逐字一致 + D4 模式正交）：
   * - 无参与者行 → `anchorId=null`（全量未读）、`mentionsOnly=false`（无设置可读）；
   * - 游标为 NULL（从未读过）→ `anchorId=null`、模式取该行设置；
   * - 锚点消息已软删 → `anchorId=null`（降级全量）、**模式仍取该行设置**（正交）；
   * - 锚点有效 → `anchorId=游标`、模式取该行设置。
   *
   * 模式判定 = 严格 `=== true`：与 DB 侧 `notification_settings @> '{"mentions_only": true}'::jsonb`
   * 同口径（后者对脏值不抛错，且只认精确 true——JS 侧不得用 truthy 放宽）。
   *
   * @returns anchorId=null 表示「按全量未读取数」（无游标或锚点悬空），
   *   mentionsOnly=本响应应采用的口径
   */
  private async resolveUnreadContext(
    topicId: string,
    actorId: string,
  ): Promise<{ anchorId: string | null; mentionsOnly: boolean }> {
    const participant = await this.participantRepo.findOne({
      where: { topicId, participantId: actorId },
    });

    const mentionsOnly = participant?.notificationSettings?.[NOTIFY_KEY_MENTIONS_ONLY] === true;

    if (!participant?.lastReadMessageId) {
      return { anchorId: null, mentionsOnly };
    }

    // 锚点存在性校验（软删则降级为全量未读）；谓词用子查询行比较，无需读回 createdAt
    const lastReadMessage = await this.messageRepo.findOne({
      where: { id: participant.lastReadMessageId },
      select: ['id'],
    });

    return {
      anchorId: lastReadMessage ? participant.lastReadMessageId : null,
      mentionsOnly,
    };
  }

  /**
   * 未读消息谓词唯一构造点（count 与 list 共用，防两口径漂移）：
   * - 限定 topic、排除软删消息；
   * - **排除自己发的消息**（`sender_id <> :actorId`）——主路径靠游标，降级路径靠本谓词，
   *   两条路径语义一致（sender 判据只用单列 sender_id：messages.sender_type 列已在
   *   ActorUnification migration 中 DROP，actors 统一根表 PK 使跨类型 uuid 碰撞结构上
   *   不可能）；
   * - anchorId 非 null 时追加 (created_at, id) 行值比较 after 语义（DB 内微秒精度）；
   * - `mentionsOnly=true` 时追加**提及过滤**（D4）：`mentions @> [我]` OR `mentions @> "*"`。
   *
   * 提及谓词的两处 DB 事实（PG 15 实测，勿"简化"）：
   * ① 参数必须 `JSON.stringify([actorId])` 后经 `::jsonb` 绑定——直传 JS 数组会 500，
   *    而 `::jsonb` cast 不会被 TypeORM 误判成新参数占位；
   * ② 广播令牌 `"*"` 是**数组含标量**的特例，PG `@>` 对 `'"*"'::jsonb` 返回 true
   *    （`'[]' @> ...` 为 false）——故用 `'"*"'::jsonb` 而不是 `'["*"]'::jsonb`。
   */
  private buildUnreadMessageQb(
    topicId: string,
    anchorId: string | null,
    actorId: string,
    mentionsOnly: boolean,
  ) {
    const qb = this.messageRepo
      .createQueryBuilder('message')
      .where('message.topic_id = :topicId', { topicId })
      .andWhere('message.deleted_at IS NULL')
      .andWhere('message.sender_id <> :actorId', { actorId });

    if (anchorId) {
      qb.andWhere(
        '(message.created_at, message.id) > (SELECT am.created_at, am.id FROM messages am WHERE am.id = :anchorId)',
        { anchorId },
      );
    }

    if (mentionsOnly) {
      qb.andWhere(`(message.mentions @> :meMention::jsonb OR message.mentions @> '"*"'::jsonb)`, {
        meMention: JSON.stringify([actorId]),
      });
    }

    return qb;
  }

  /**
   * 未读消息计数——与 fetchUnreadMessages 同谓词（同 buildUnreadMessageQb），
   * 保证 unreadCount 与 messages 长度、hasMore 三者永远同口径。
   */
  private async countUnreadMessages(
    topicId: string,
    anchorId: string | null,
    actorId: string,
    mentionsOnly: boolean,
  ): Promise<number> {
    return this.buildUnreadMessageQb(topicId, anchorId, actorId, mentionsOnly).getCount();
  }

  /**
   * 按全序 (created_at, id) ASC 拉取前 limit 条未读消息。
   * anchorId 为 null 时从话题开头取；否则按 after 语义取锚点之后的消息
   * （子查询行比较，DB 内微秒精度）。
   *
   * 谓词与 countUnreadMessages 同源：自己发的消息既不计入 unreadCount，
   * 也不出现在 messages 里；mentionsOnly 时列表与计数同受提及过滤
   * （count 与 list 必须同口径，否则 hasMore 会撒谎）。
   *
   * 消息对象形状与 getMessages 返回一致（含 senderName/senderAvatar 注入），
   * 复用 resolveActorProfiles 与同一映射逻辑。
   */
  private async fetchUnreadMessages(
    topicId: string,
    anchorId: string | null,
    limit: number,
    actorId: string,
    mentionsOnly: boolean,
  ) {
    const qb = this.buildUnreadMessageQb(topicId, anchorId, actorId, mentionsOnly)
      .orderBy('message.createdAt', 'ASC')
      .addOrderBy('message.id', 'ASC')
      .take(limit);

    const items = await qb.getMany();

    return this.mapToMessageDtos(items);
  }

  /**
   * 将消息实体数组映射为 API 形状（批量注入发送者 profile）。
   * getMessages 与 fetchUnreadMessages 共用——形状变更只改这里，防止漂移。
   */
  private async mapToMessageDtos(items: Message[]) {
    const senderIds = [...new Set(items.map((m) => m.senderId))];
    const senderProfileMap = await this.resolveActorProfiles(senderIds);

    return items.map((msg) => {
      const profile = senderProfileMap.get(msg.senderId);
      const senderType = profile?.type ?? ActorType.SYSTEM;

      // 圆桌座位标签：仅透传 metadata.seatLabel 单键（与 buildMessageResponse 同规，
      // 设计 docs/modules/roundtable-design.md §6/§7）；无该键时响应对象缺键。
      const seatLabel = msg.metadata?.seatLabel;
      // 圆桌主脑标记（M3 阶段 3，r13）：与 buildMessageResponse 同规单键透传
      const seatCoordinator = msg.metadata?.seatCoordinator === true;

      return {
        id: msg.id,
        topicId: msg.topicId,
        senderId: msg.senderId,
        senderType: senderType === ActorType.HUMAN ? ('human' as const) : senderType,
        senderName: profile?.name || 'System',
        senderAvatar: profile?.avatarUrl ?? null,
        ...(typeof seatLabel === 'string' && seatLabel ? { seatLabel } : {}),
        ...(seatCoordinator ? { seatCoordinator: true } : {}),
        content: msg.content,
        replyTo: msg.replyToId,
        type: msg.type,
        createdAt: msg.createdAt,
        // 附件投影恒存在（P1，与 buildMessageResponse 同规）
        attachments: this.projectAttachments(msg.metadata),
        // 软删信号透传（统一批契约 docs/spec.md §1）：软删 agent 的消息解析出真名 +
        // senderType='agent'（A1 前被 actors 查询软删过滤误归 'system'，行为变更）；
        // 真孤儿（不进 map）保持 'System' 兜底
        deletedAt: profile?.deletedAt ? profile.deletedAt.toISOString() : null,
      };
    });
  }

  /**
   * 标记话题消息为已读（单调递增，不防回退时 advanced=false）。
   *
   * **本方法与 digest(markRead=true) 是游标推进的唯二入口**（v1.96.0-dev D1 起发送
   * 不再推进游标——见 AUTO_JOIN_PARTICIPANT_SQL 注释）。
   *
   * - 不传 messageId：取该话题最新消息（按全序 (created_at DESC, id DESC) LIMIT 1）
   * - 已有游标：DB 内行值比较新旧锚点 (created_at, id)（不读回 JS，避免毫秒精度截断）；
   *   新目标严格更旧 → 不写库，返回 advanced: false；
   *   相等（同消息重复标）→ 幂等成功 advanced: false；
   *   新目标更新 → 写库，返回 advanced: true。
   *   旧锚点消息已软删（比较子查询 rows 为空）→ **允许推进**：这是悬空游标的**自愈点**
   *   （D1 把自愈窗口从「发送时」移到「读到时」，unread-cursor e2e 用例⑤锁死）。
   * - 参与者行存在 → **定点 UPDATE 只写 last_read_message_id**（D9：整行 save 会静默回滚
   *   并发的 notification_settings 写入）；不存在 → insert 完整行（自动 join 语义保持）。
   *   两条分支都不覆盖 role/joinedAt。
   *
   * @returns { topicId, lastReadMessageId, advanced }
   */
  async markAsRead(topicId: string, actorId: string, actorType: ActorType, dto: MarkAsReadDto) {
    // 校验话题存在性
    await this.findById(topicId);

    return this.dataSource.transaction(async (manager) => {
      const messages = manager.getRepository(Message);
      const participants = manager.getRepository(TopicParticipant);
      const messageId = dto.messageId ?? (await this.findLatestMessageId(topicId, manager));
      if (!messageId) return { topicId, lastReadMessageId: null, advanced: false };

      const target = await messages.findOne({
        where: { id: messageId, topicId },
        select: ['id'],
        lock: { mode: 'pessimistic_read' },
      });
      if (!target) {
        throw new NotFoundException({
          message: 'Message not found in this topic',
          code: ErrorCode.MESSAGE_NOT_FOUND,
        });
      }
      const { participant, inserted } = await this.lockOrCreateParticipant(
        manager,
        topicId,
        actorId,
        () =>
          participants.create({
            topicId,
            participantId: actorId,
            participantType: actorType,
            role: TopicParticipantRole.MEMBER,
            status: ParticipantStatus.ACTIVE,
            lastReadMessageId: target.id,
            joinedAt: new Date(),
          }),
      );
      if (inserted) return { topicId, lastReadMessageId: target.id, advanced: true };

      const previous = participant.lastReadMessageId;
      if (previous) {
        // 在同一连接持锁比较微秒全序。旧消息已删除时允许重建悬空锚点。
        const rows: { newer: boolean }[] = await messages.query(
          `SELECT (n.created_at, n.id) > (o.created_at, o.id) AS newer
             FROM messages n, messages o
            WHERE n.id = $1 AND o.id = $2 AND n.deleted_at IS NULL AND o.deleted_at IS NULL`,
          [target.id, previous],
        );
        if (rows.length && !rows[0].newer) {
          return { topicId, lastReadMessageId: previous, advanced: false };
        }
      }
      await participants.update(
        { topicId, participantId: actorId },
        { lastReadMessageId: target.id },
      );
      return { topicId, lastReadMessageId: target.id, advanced: true };
    });
  }

  /**
   * 更新当前 actor 在本话题的通知设置（PATCH /topics/:id/notification-settings，D5）。
   *
   * 契约（v1.96.0-dev 未读语义批 D5 钉死）：
   * - **领域前置条件**：调用方必须在本话题有 invited/active 参与行——「没有参与行就没有
   *   设置可存」（设置是 `topic_participants` 的行内 jsonb）。left 视同无行（其未读不计，
   *   设置也无意义），re-join 后重新设置。
   * - **错误按可见性分岔**（跨可见性先例 = `leave` 的 1006；sendMessage 的 1006 仅 PRIVATE 分支）：
   *   · 话题不存在 / 已软删 → 404 + TOPIC_NOT_FOUND(2000)（`findById` 的 @DeleteDateColumn 默认过滤）；
   *   · **PRIVATE + 非参与者/left → 404 + TOPIC_NOT_FOUND(2000)**（安全隐没：不泄露私密话题
   *     的存在性，message 给双候选指引「核对 id 或找创建者邀请」）；
   *   · **OPEN + 非参与者/left → 403 + AGENT_NOT_IN_TOPIC(1006)**（话题公开可见，存在性不是
   *     秘密，此时该说的是"你不是成员"，message 分岔 join / rejoin 两条恢复路径）。
   *   ⚠️ HTTP 路径上 PRIVATE 分支通常由 controller 的 `ensureCan(read)` **先**命中
   *   （同为 404/2000，message 为权限层的通用文案）——两层状态码/错误码一致，本方法
   *   的文案对直调 service 与 admin（bypass 权限层）可见。
   * - **状态无关**：archived / closed 话题**允许**改设置（测试锁）——静默模式是收件偏好，
   *   与话题生命周期正交；且历史话题开启静默后不再累积未读正是该开关的主要用途。
   * - **写 = SQL 侧 jsonb 合并**：`notification_settings || jsonb_build_object(键, $::boolean)`
   *   ——只改 mentions_only 一键，**保留 mute 等未知/既有键**（实体整行 save 会把并发写入的
   *   其他键静默回滚）。键名走 shared 常量模板插值（值面全部参数绑定）。
   * - **响应 = 库读回**（不信内存推导）：`{ topicId, mentionsOnly, hiddenUnreadCount? }`。
   *   `hiddenUnreadCount` 定义逐字 = 「此刻未读中因 mentionsOnly 开启而不计数的消息数
   *   = mode off 计数 − mode on 计数」；**结果模式为 true 时恒附**（状态语义，重试不丢），
   *   为 false 时省略（省略 ≠ 0）。COUNT 失败 → 省略 + warn（fail-open，设置已写入成功，
   *   不因附带统计失败而让调用方以为设置没生效）。
   *
   * 幂等：同一 `mentionsOnly` 重复提交 → 同结果（SQL 合并是幂等的，重复 true 恒附同值
   * 的 hiddenUnreadCount 快照）；无需幂等键。
   *
   * @param topicId 话题 ID
   * @param actorId 当前 actor id
   * @param dto 设置（mentionsOnly 必填布尔；未知键已在 DTO 层 400）
   */
  async updateNotificationSettings(
    topicId: string,
    actorId: string,
    dto: UpdateNotificationSettingsDto,
  ): Promise<{ topicId: string; mentionsOnly: boolean; hiddenUnreadCount?: number }> {
    const topic = await this.findById(topicId); // 不存在/软删 → 404 TOPIC_NOT_FOUND

    // ── 领域前置条件：必须持有 invited/active 参与行 ──
    const participant = await this.participantRepo.findOne({
      where: { topicId, participantId: actorId },
    });
    const hasRow =
      participant != null &&
      (participant.status === ParticipantStatus.INVITED ||
        participant.status === ParticipantStatus.ACTIVE);

    if (!hasRow) {
      // 可见性分岔（见上方契约）：PRIVATE 隐没为 404，OPEN 明说 403
      if (topic.settings?.visibility === Visibility.PRIVATE) {
        throw new NotFoundException({
          message:
            'Topic not found. If you are sure the topic ID is correct, ask the topic creator ' +
            'to invite you (private topics are only visible to their participants).',
          code: ErrorCode.TOPIC_NOT_FOUND,
        });
      }
      throw new ForbiddenException({
        message:
          participant?.status === ParticipantStatus.LEFT
            ? 'You have left this topic, so it has no notification settings row for you. ' +
              'Re-join the topic first (POST /topics/:id/join), then set your notification settings.'
            : 'You are not a participant of this topic, so it has no notification settings row ' +
              'for you. Join the topic first (POST /topics/:id/join), then set your notification settings.',
        code: ErrorCode.AGENT_NOT_IN_TOPIC,
      });
    }

    // ── 写：SQL 侧 jsonb 合并（只动 mentions_only 一键，保留 mute 等既有键）──
    // 键名常量模板插值（裸 SQL 写不出绑定占位符；键名是编译期常量，值面 $3 全部绑定）
    await this.participantRepo.query(
      `UPDATE topic_participants
          SET notification_settings = notification_settings || jsonb_build_object('${NOTIFY_KEY_MENTIONS_ONLY}', $3::boolean)
        WHERE topic_id = $1 AND participant_id = $2`,
      [topicId, actorId, dto.mentionsOnly],
    );

    // ── 读回：以库为准（并发下内存推导会撒谎）──
    const updated = await this.participantRepo.findOne({
      where: { topicId, participantId: actorId },
    });
    // 判定与读谓词同口径（严格 === true；DB 侧等价于 @> '{"mentions_only": true}'::jsonb）
    const mentionsOnly = updated?.notificationSettings?.[NOTIFY_KEY_MENTIONS_ONLY] === true;

    // ── hiddenUnreadCount（仅结果模式为 true 时附）──
    let hiddenUnreadCount: number | undefined;
    if (mentionsOnly) {
      try {
        const { anchorId } = await this.resolveUnreadContext(topicId, actorId);
        const modeOff = await this.countUnreadMessages(topicId, anchorId, actorId, false);
        const modeOn = await this.countUnreadMessages(topicId, anchorId, actorId, true);
        hiddenUnreadCount = modeOff - modeOn;
      } catch (err) {
        this.logger.warn(
          `hiddenUnreadCount computation failed (fail-open, key omitted): ` +
            `topicId=${topicId} actorId=${actorId} err=${(err as Error).message}`,
        );
      }
    }

    return {
      topicId,
      mentionsOnly,
      ...(hiddenUnreadCount !== undefined ? { hiddenUnreadCount } : {}),
    };
  }

  async removeMessage(topicId: string, messageId: string, actorId: string) {
    // 删除入口只校验发送者，需先验证话题存在且仍可用。
    await this.findById(topicId);
    const message = await this.messageRepo.findOne({
      where: { id: messageId, topicId },
    });
    if (!message) {
      throw new NotFoundException({
        message: 'Message not found',
        code: ErrorCode.MESSAGE_NOT_FOUND,
      });
    }
    if (message.senderId !== actorId) {
      throw new ForbiddenException({
        message: 'You can only delete your own messages',
        code: ErrorCode.MESSAGE_CANNOT_DELETE,
      });
    }
    await this.messageRepo.softRemove(message);

    // 审计（Phase 2）：DELETE + message；actor=删除者（sender 本人）；newData 白名单
    // {messageId, topicId}（决策 6——content 黑名单不入）
    await this.auditService.log({
      action: AuditAction.DELETE,
      entityType: AUDIT_ENTITY_TYPE.MESSAGE,
      entityId: messageId,
      actorId,
      newData: { messageId, topicId },
      source: 'api',
    });

    return { messageId, deleted: true };
  }

  async updateAgenda(id: string, dto: UpdateAgendaDto) {
    return this.update(id, { agenda: dto.agenda });
  }

  /**
   * 原子操作：邀请 Agent 加入 Topic
   * 使用 participant 关系表管理邀请状态（不再写入 topic.settings）
   * @param id - Topic ID
   * @param agentId - Agent ID
   * @returns 保存后的 Topic
   * @throws NotFoundException - Topic 不存在
   * @throws ConflictException - Agent 已是活跃参与者、已被邀请
   */
  async inviteAgent(id: string, agentId: string) {
    const topic = await this.findById(id);

    // 校验 Agent 存在且未软删（Phase 2 + 统一批 A2.5：新邀请指向已删 agent = 活配置
    // 错误，统一 404 AGENT_NOT_FOUND——契约 docs/spec.md §1 规则 6）
    await this.actorProfileService.assertActorUsable(agentId);

    // 查找现有 participant 行
    const tp = await this.participantRepo.findOne({
      where: { topicId: id, participantId: agentId },
    });

    if (tp) {
      if (tp.status === ParticipantStatus.ACTIVE) {
        throw new ConflictException({
          message: 'Agent already has access via topic participation',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }
      if (tp.status === ParticipantStatus.INVITED) {
        throw new ConflictException({
          message: 'Agent already invited',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }
      // status === 'left': update status to 'invited'
      // ── 定点 UPDATE：只写 status 一列 ──（F1，与 D9 同款修法）
      // 整行 save 会回写 notification_settings 等未改动列。邀请语义只改状态：
      // role 不动（left 行可能是 editor，re-invite 不改变角色）、joinedAt 不动
      // （invited 行语义为 NULL，激活时才写）、**游标不动**（保留 = 离开期间消息仍计未读）。
      await this.participantRepo.update(
        { topicId: id, participantId: agentId },
        { status: ParticipantStatus.INVITED },
      );
    } else {
      // No row: insert new invited row（有意不写 joinedAt，激活时才写入）
      // 未读游标初始化（v1.69 D3）：受邀时刻起算未读，邀请前历史不计
      const newTp = this.participantRepo.create({
        topicId: id,
        participantId: agentId,
        role: TopicParticipantRole.MEMBER,
        status: ParticipantStatus.INVITED,
        lastReadMessageId: await this.findLatestMessageId(id),
      });
      await this.insertInvitations(this.participantRepo, [newTp]);
    }

    // 触发事件
    await this.eventService.create({
      eventType: EventType.AGENT_JOINED,
      resourceType: ResourceType.TOPIC,
      resourceId: id,
      topicId: id ?? undefined,
      actorId: agentId,
      actorType: ActorType.AGENT,
      payload: { participantId: agentId },
    });

    return topic;
  }

  /**
   * 原子操作：提升 Agent 为 Topic editor（v1.46 TOPIC-PERM，镜像 Board add-editor）
   *
   * 权限由 Controller 收口（creator/admin-only，D2 ensureCreatorOrAdmin）。
   * 边界语义（D5）：
   * - 行不存在 → 校验 agent 存在后新建 role=editor + status=invited 行（有意不写
   *   joinedAt——受邀行语义：invited 为 NULL，激活时才写入）
   * - 行存在（invited/active）→ 置 role=editor，保留原 status（不隐式改状态，铁律 #18）
   * - 行 status=left → 409（需先重新 invite，不隐式复活历史行）
   * - 目标是 moderator 行（creator 自己）→ 400（creator 不能被降级/提级为 editor）
   * - editor 已提升 → 幂等成功（role 已是 editor 直接返回，不抛冲突）
   *
   * @param id - Topic ID
   * @param agentId - Agent ID
   * @returns 保存后的 Topic
   * @throws NotFoundException - Topic 或 Agent 不存在
   * @throws BadRequestException - 目标是 creator（moderator 行）
   * @throws ConflictException - 行已 left（需先 invite）
   */
  async addEditor(id: string, agentId: string) {
    const topic = await this.findById(id);

    // 校验 Agent 存在且未软删（Phase 2 + 统一批 A2.5：提升已删 agent = 活配置错误，
    // 统一 404 AGENT_NOT_FOUND——契约 docs/spec.md §1 规则 6）
    await this.actorProfileService.assertActorUsable(agentId);

    const tp = await this.participantRepo.findOne({
      where: { topicId: id, participantId: agentId },
    });

    if (tp) {
      if (tp.role === TopicParticipantRole.MODERATOR) {
        throw new BadRequestException({
          message: 'Topic creator cannot be promoted to editor',
          code: ErrorCode.VALIDATION_ERROR,
        });
      }
      if (tp.status === ParticipantStatus.LEFT) {
        throw new ConflictException({
          message: 'Agent has left the topic, re-invite before promoting to editor',
          code: ErrorCode.RESOURCE_CONFLICT,
        });
      }
      if (tp.role !== TopicParticipantRole.EDITOR) {
        // member → editor 升级（保留原 status：invited/active 均可，不隐式改状态）
        // ── 定点 UPDATE：只写 role 一列 ──（F1，与 D9 同款修法）
        // 整行 save 会回写 notification_settings 等未改动列。本操作语义上**只改角色**
        // （D5 钉死「保留原 status，不隐式改状态」），status 不进 SET 子句 ⇒
        // trg_topics_participant_count 不触发（该触发器本就有 OLD.status != NEW.status
        // 守卫，save 时即使触发也是空操作 ⇒ 净效果一致）。
        await this.participantRepo.update(
          { topicId: id, participantId: agentId },
          { role: TopicParticipantRole.EDITOR },
        );
      }
    } else {
      // 无行：新建 editor + invited 行（D4：invited 未 join 的 editor 可直接编辑，
      // 与 hasTopicAccess 的 invited+active 语义一致，不强制先 join）
      // 未读游标初始化（v1.69 D3）：受邀时刻起算未读，邀请前历史不计
      const newTp = this.participantRepo.create({
        topicId: id,
        participantId: agentId,
        participantType: ActorType.AGENT,
        role: TopicParticipantRole.EDITOR,
        status: ParticipantStatus.INVITED,
        lastReadMessageId: await this.findLatestMessageId(id),
      });
      await this.insertInvitations(this.participantRepo, [newTp]);
    }

    // 触发事件（与 inviteAgent 同构：editor 提升视为加入事件）
    await this.eventService.create({
      eventType: EventType.AGENT_JOINED,
      resourceType: ResourceType.TOPIC,
      resourceId: id,
      topicId: id ?? undefined,
      actorId: agentId,
      actorType: ActorType.AGENT,
      payload: { participantId: agentId, role: TopicParticipantRole.EDITOR },
    });

    return topic;
  }

  /**
   * 原子操作：撤销 Agent 的 Topic editor 角色（v1.46 TOPIC-PERM，镜像 Board remove-editor）
   *
   * 权限由 Controller 收口（creator/admin-only，D2 ensureCreatorOrAdmin）。
   * 语义（D5）：editor → 降为 member（保留 status，不踢人——invited 的 editor
   * 降级后仍是受邀者，active 的 editor 降级后仍是活跃成员）；非 editor 行/不存在 → 404。
   *
   * @param id - Topic ID
   * @param agentId - Agent ID
   * @returns 保存后的 Topic
   * @throws NotFoundException - Topic / Agent / editor 行不存在
   */
  async removeEditor(id: string, agentId: string) {
    const topic = await this.findById(id);

    // 校验 Agent 真实存在
    await this.resourceValidator.exists(this.agentRepo, agentId, ErrorCode.AGENT_NOT_FOUND);

    const tp = await this.participantRepo.findOne({
      where: { topicId: id, participantId: agentId },
    });
    if (!tp || tp.role !== TopicParticipantRole.EDITOR) {
      throw new NotFoundException({
        message: 'Agent is not an editor in this topic',
        code: ErrorCode.AGENT_NOT_IN_TOPIC,
      });
    }

    // editor → member 降级（保留 status/joinedAt，不踢人）
    // ── 定点 UPDATE：只写 role 一列 ──（F1，与 D9 同款修法）
    // 整行 save 会回写 notification_settings 等未改动列（本操作与设置面无关）。
    await this.participantRepo.update(
      { topicId: id, participantId: agentId },
      { role: TopicParticipantRole.MEMBER },
    );

    // 触发事件
    await this.eventService.create({
      eventType: EventType.AGENT_LEFT,
      resourceType: ResourceType.TOPIC,
      resourceId: id,
      topicId: id ?? undefined,
      actorId: agentId,
      actorType: ActorType.AGENT,
      payload: { participantId: agentId, role: TopicParticipantRole.MEMBER },
    });

    return topic;
  }

  /**
   * 原子操作：取消 Agent 对 Topic 的访问邀请
   * 使用 participant 关系表管理（不再读取 topic.settings）
   * @param id - Topic ID
   * @param agentId - Agent ID
   * @returns 保存后的 Topic
   * @throws NotFoundException - Topic 不存在
   * @throws ConflictException - Agent 未被邀请
   */
  async uninviteAgent(id: string, agentId: string) {
    const topic = await this.findById(id);

    // 校验 Agent 真实存在，避免对幽灵 ID 操作（Phase 2）
    await this.resourceValidator.exists(this.agentRepo, agentId, ErrorCode.AGENT_NOT_FOUND);

    const tp = await this.participantRepo.findOne({
      where: { topicId: id, participantId: agentId },
    });

    if (!tp) {
      throw new NotFoundException({
        message: 'Agent is not invited to this topic',
        code: ErrorCode.AGENT_NOT_IN_TOPIC,
      });
    }

    if (tp.status === ParticipantStatus.INVITED) {
      // Invited but not yet joined: delete the row entirely
      await this.participantRepo.remove(tp);
    } else if (tp.status === ParticipantStatus.ACTIVE) {
      // Already joined member: set status='left'
      // ── 定点 UPDATE：只写 status + leftAt ──（F1，与 D9 同款修法；理由同 leave()）
      await this.participantRepo.update(
        { topicId: id, participantId: agentId },
        { status: ParticipantStatus.LEFT, leftAt: new Date() },
      );
    } else {
      // status === 'left' or other
      throw new ConflictException({
        message: 'Agent is not an active participant or invitee',
        code: ErrorCode.RESOURCE_CONFLICT,
      });
    }

    // 触发事件
    await this.eventService.create({
      eventType: EventType.AGENT_LEFT,
      resourceType: ResourceType.TOPIC,
      resourceId: id,
      topicId: id ?? undefined,
      actorId: agentId,
      actorType: ActorType.AGENT,
      payload: { participantId: agentId },
    });

    return topic;
  }

  /**
   * 将人类用户从 Topic 参与者中移除
   * @param topicId - Topic ID
   * @param userId - 用户 ID
   * @returns 移除结果
   * @throws NotFoundException - Topic 不存在或用户不是参与者
   */
  async uninviteUser(topicId: string, userId: string) {
    await this.findById(topicId);

    const tp = await this.participantRepo.findOne({
      where: {
        topicId,
        participantId: userId,
      },
    });
    if (!tp) {
      throw new NotFoundException({
        message: 'User is not a participant in this topic',
        code: ErrorCode.AGENT_NOT_IN_TOPIC,
      });
    }

    // ── 定点 UPDATE：只写 status + leftAt ──（F1，与 D9 同款修法；理由同 leave()：
    // 整行 save 会回写 notification_settings 等未改动列）
    const leftAt = new Date();
    await this.participantRepo.update(
      { topicId, participantId: userId },
      { status: ParticipantStatus.LEFT, leftAt },
    );

    await this.eventService.create({
      eventType: EventType.AGENT_LEFT,
      resourceType: ResourceType.TOPIC,
      resourceId: topicId,
      topicId: topicId ?? undefined,
      actorId: userId,
      actorType: ActorType.HUMAN,
      payload: { participantId: userId, leftAt },
    });

    return { topicId, participantId: userId, leftAt };
  }
}
