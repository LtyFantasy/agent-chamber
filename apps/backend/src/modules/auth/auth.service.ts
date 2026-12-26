/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 用户登录、刷新与登出
 * [代码职责] 校验用户状态，签发令牌并独立记录每个可撤销的会话。
 * [关键不变量] 每次签发的刷新令牌均有独立 ID，历史令牌仍按签名与落库记录校验。
 *   响应秒数和刷新记录到期点由本次签发的令牌决定，不能另按本地日历推算。
 * [权威文档]
 *   - 主文档: docs/architecture.md §3.2.1 (Account / Auth / Agent)
 *   - 补充: docs/api-definition.md §3. Auth
 *   - 活动日志插桩: plan shadowcat-sunspot-catwoman.md Phase 2（login/logout/register，
 *     actor=操作者语义决策 8，refresh 显式排除）
 *
 * [踩坑索引] LEFTJOIN-SOFTDEL(左连接空虚满足软删过滤——软删用户登录 fail-open)
 *
 * [铁律关联] #11(代理层透传) #23(ORM 语义须真 PG 覆盖)
 *
 * [详细踩坑]（最多 5 条）
 *   LEFTJOIN-SOFTDEL: 软删标记只在 actors 行上（Actor.deletedAt 是 @DeleteDateColumn），
 *         TypeORM 把软删条件塞进 JOIN 的 **ON 子句**。login 原用 leftJoinAndSelect(actor)，
 *         左连接下 ON 不匹配不丢行（actor 列全 NULL）→ user.actor=null → user.entity.ts
 *         `get status()` 回落 'active' → 停用/软删判据永不触发：**软删用户用原密码登录
 *         返回 200 + 签发 token + 写假 LOGIN 审计行**（卡 e6926d73）；refresh 同病且
 *         顺序错（先 revoke 旧 token 再查 user → 失败白烧用户 token）。
 *         修复：login 改 innerJoinAndSelect（ON 不命中丢行）+ 显式 `!user.actor` 二层；
 *         refresh 把 user 门前移到 revoke 之前，判据 `!user.actor || status !== ACTIVE`。
 *         ⚠️ 禁止用 `user.actor.deletedAt` / `user.deletedAt` 当判据——@DeleteDateColumn
 *         ({select:false}) 该列永不进 SELECT，恒 undefined 是死代码（A3-1b 先例
 *         api-key-auth.service.ts:16-21）。
 *         同族修复与真 PG 覆盖：user.service.ts `findAll`/`findAllLightweight`（同 join 形状）、
 *         test/soft-deleted-login.e2e-spec.ts、test/admin-user-delete.e2e-spec.ts
 *         （mock 单测桩掉 queryBuilder，证不了 SQL 语义——铁律 #23）。
 *
 * [修改检查]
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #12）
 *   □ 修复 Bug 见 change-checklists.md §8
 * =============================================================================
 */
import {
  Injectable,
  UnauthorizedException,
  ConflictException,
  ForbiddenException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import * as bcrypt from 'bcrypt';
import * as crypto from 'crypto';
import { User } from '../../database/entities/user.entity';
import { Actor } from '../../database/entities/actor.entity';
import { RefreshToken } from '../../database/entities/refresh-token.entity';
import { RegisterDto, LoginDto, RefreshTokenDto } from './dto';
import { UserRole, AgentStatus, ErrorCode, ActorType, AuditAction } from '@agent-chamber/shared';
import type { AuthResponse } from '@agent-chamber/shared';
import { AuditService } from '../audit/audit.service';
import { AUDIT_ENTITY_TYPE } from '../audit/audit-constants';

@Injectable()
export class AuthService {
  constructor(
    @InjectRepository(User)
    private userRepo: Repository<User>,
    @InjectRepository(RefreshToken)
    private refreshTokenRepo: Repository<RefreshToken>,
    private jwtService: JwtService,
    private configService: ConfigService,
    private readonly auditService: AuditService,
  ) {}

  /**
   * 注册新用户（admin-only，plan shadowcat-sunspot-catwoman 决策 8）
   *
   * @param dto 注册表单
   * @param operatorActorId 操作者（admin）actor id——审计 actorId=操作者而非新用户
   *                        （与 login 的 actor=实体主体语义区分）；缺省兜底新用户自身
   */
  async register(dto: RegisterDto, operatorActorId?: string): Promise<AuthResponse> {
    const existing = await this.userRepo.findOne({
      where: { email: dto.email },
      withDeleted: true,
    });
    if (existing) {
      throw new ConflictException({
        message: 'Email already registered',
        code: ErrorCode.RESOURCE_CONFLICT,
      });
    }

    const passwordHash = await bcrypt.hash(dto.password, 12);
    const actor = new Actor();
    actor.type = ActorType.HUMAN;
    actor.displayName = dto.name;
    actor.status = AgentStatus.ACTIVE;
    await this.userRepo.manager.save(actor);

    const user = this.userRepo.create({
      id: actor.id,
      actor,
      email: dto.email,
      username: dto.email.split('@')[0] + '_' + Math.random().toString(36).substring(2, 6),
      passwordHash,
      role: UserRole.EDITOR,
    });

    await this.userRepo.save(user);

    // 审计（决策 8）：actor=操作 admin（controller 传入）；实体=新用户
    // newData 白名单 {userId, username}（决策 6）——passwordHash/email 不入
    await this.auditService.log({
      action: AuditAction.CREATE,
      entityType: AUDIT_ENTITY_TYPE.USER,
      entityId: user.id,
      actorId: operatorActorId ?? user.id,
      newData: { userId: user.id, username: user.username },
      source: 'api',
    });

    return this.generateTokens(user);
  }

  async login(dto: LoginDto): Promise<AuthResponse> {
    // 软删用户 fail-open 修复（卡 e6926d73，LEFTJOIN-SOFTDEL 踩坑条）：
    // 软删标记只在 actors 行上（Actor.deletedAt 是 @DeleteDateColumn），TypeORM 把软删
    // 条件（actor.deleted_at IS NULL）注入 JOIN 的 **ON 子句**；旧写法 leftJoinAndSelect
    // 下 ON 不匹配**不丢行**（actor 列全 NULL）→ user.actor=null → user.entity.ts get
    // status() 回落 'active' → 下方 `status !== ACTIVE` 判据永不触发：软删用户用原密码
    // 仍能登录、拿到 token 并写出假审计行（生产实证失败模式）。
    // 改 innerJoinAndSelect：ON 不命中即丢行 → 落 `!user` → 401。
    const user = await this.userRepo
      .createQueryBuilder('user')
      .innerJoinAndSelect('user.actor', 'actor')
      .addSelect('user.passwordHash')
      .where('user.email = :email', { email: dto.email })
      .getOne();

    // `!user.actor` 是第二层（不因 innerJoin 而冗余）：Actor 行缺失只可能来自软删过滤
    // 被改回 leftJoin（回归哨兵，见 auth.service.spec「actor: null」负例），且它同时
    // 封掉 status getter 的 'active' 回落——判据不落在 getter 上，避免再度 fail-open。
    // 401 文案保持 'Invalid credentials'（不泄露"账号已删"，防账号枚举）；code 保持
    // TOKEN_INVALID，绝不回 AGENT_DISABLED。
    if (!user || !user.actor || !user.passwordHash) {
      throw new UnauthorizedException({
        message: 'Invalid credentials',
        code: ErrorCode.TOKEN_INVALID,
      });
    }

    const valid = await bcrypt.compare(dto.password, user.passwordHash);
    if (!valid) {
      throw new UnauthorizedException({
        message: 'Invalid credentials',
        code: ErrorCode.TOKEN_INVALID,
      });
    }

    if (user.status !== AgentStatus.ACTIVE) {
      throw new UnauthorizedException({
        message: 'Account is disabled',
        code: ErrorCode.AGENT_DISABLED,
      });
    }

    user.lastLoginAt = new Date();
    await this.userRepo.save(user);

    // 审计（决策 8）：LOGIN 行，actor=实体=登录用户自身；
    // newData 白名单 {userId, username}——失败 login 记不了（entity_id NOT NULL）
    await this.auditService.log({
      action: AuditAction.LOGIN,
      entityType: AUDIT_ENTITY_TYPE.USER,
      entityId: user.id,
      actorId: user.id,
      newData: { userId: user.id, username: user.username },
      source: 'api',
    });

    return this.generateTokens(user);
  }

  async refresh(dto: RefreshTokenDto): Promise<AuthResponse> {
    try {
      this.jwtService.verify(dto.refreshToken, {
        secret: this.configService.get('jwt.refreshSecret'),
      });
    } catch {
      throw new UnauthorizedException({
        message: 'Invalid refresh token',
        code: ErrorCode.TOKEN_INVALID,
      });
    }

    const tokenHash = crypto.createHash('sha256').update(dto.refreshToken).digest('hex');
    const refreshToken = await this.refreshTokenRepo.findOne({
      where: { tokenHash },
    });

    if (!refreshToken || refreshToken.revokedAt || refreshToken.expiresAt < new Date()) {
      throw new UnauthorizedException({
        message: 'Refresh token revoked or expired',
        code: ErrorCode.TOKEN_EXPIRED,
      });
    }

    // 顺序修正（卡 e6926d73，sec P2）：user 存在性/状态门**前移到吊销旧 token 之前**。
    // 旧实现先 revoke 旧 token（原 :191-193）再查 user（原 :195），任何后续失败
    // （用户已软删/已停用）都把用户 token 白烧掉——用户重试即 401，等于被静默登出。
    //
    // 软删判定由 eager 关系的 join 语义承担：`findOne` 走 FindOptionsUtils，对 eager
    // 关系（User.actor 为 eager:true）生成 leftJoin，TypeORM 把软删条件塞进 ON 子句，
    // 软删时 actor 列全 NULL → `!user.actor` 命中。（软删**不**改 actors.status，
    // 故 status 判据单独不足以拦下。）
    // ⚠️ 禁止把 `user.actor.deletedAt` 写成判据：Actor.deletedAt 是
    // @DeleteDateColumn({ select: false })，该列永不进 SELECT，取值恒 undefined =
    // 死代码（A3-1b 先例 api-key-auth.service.ts:16-21）。
    const user = await this.userRepo.findOne({ where: { id: refreshToken.userId } });
    if (!user || !user.actor || user.actor.status !== AgentStatus.ACTIVE) {
      throw new UnauthorizedException({
        message: 'User not found',
        code: ErrorCode.TOKEN_INVALID,
      });
    }

    // Revoke old token（仅在用户仍有效、且新 token 即将签发前执行）
    refreshToken.revokedAt = new Date();
    await this.refreshTokenRepo.save(refreshToken);

    return this.generateTokens(user);
  }

  async logout(userId: string, refreshToken?: string) {
    // B-57 兜底（铁律 #21 第二层：service 负责业务存在性）：userId 为空（如 agent
    // 身份调 logout——B-59 后 guard 只挂 request.agent，request.user 不存在）→
    // fail-closed 明确拒绝，禁止静默成功。旧实现 userId=undefined 时
    // refreshTokenRepo.update 的 criteria 绑定 SQL NULL 恒不命中（撤销 0 行），
    // 且审计 entityId=undefined 违反 NOT NULL 落库失败被 fail-open 吞掉——
    // logout 实际是空操作却返回成功。
    if (!userId) {
      throw new ForbiddenException({
        message: 'Logout requires a human (JWT) session',
        code: ErrorCode.FORBIDDEN,
      });
    }
    if (refreshToken) {
      const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
      await this.refreshTokenRepo.update({ tokenHash, userId }, { revokedAt: new Date() });
    }

    // 审计（决策 8）：LOGOUT 行，actor=实体=登出用户自身
    await this.auditService.log({
      action: AuditAction.LOGOUT,
      entityType: AUDIT_ENTITY_TYPE.USER,
      entityId: userId,
      actorId: userId,
      newData: { userId },
      source: 'api',
    });

    return true;
  }

  private async generateTokens(user: User) {
    const payload = { sub: user.id, email: user.email, role: user.role };

    const accessToken = this.jwtService.sign(payload, {
      secret: this.configService.get('jwt.secret'),
      expiresIn: this.configService.get('jwt.expiresIn') || '2h',
    });

    // iat 只有秒级精度。同秒注册、并发登录和轮换也必须各自占用独立的 token_hash。
    const refreshToken = this.jwtService.sign(payload, {
      jwtid: crypto.randomUUID(),
      secret: this.configService.get('jwt.refreshSecret'),
      expiresIn: this.configService.get('jwt.refreshExpiresIn') || '7d',
    });

    // 只读取本次本机签发的 JWT。外部传入的令牌仍须在 refresh 中验签。
    const access = this.jwtService.decode<{ iat: number; exp: number }>(accessToken);
    const refresh = this.jwtService.decode<{ iat: number; exp: number }>(refreshToken);
    if (access.exp <= access.iat || refresh.exp <= refresh.iat) {
      throw new Error('JWT_EXPIRES_IN and JWT_REFRESH_EXPIRES_IN must be at least one second');
    }
    const tokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const expiresAt = new Date(refresh.exp * 1000);

    await this.refreshTokenRepo.save(
      this.refreshTokenRepo.create({
        userId: user.id,
        tokenHash,
        expiresAt,
      }),
    );

    return {
      accessToken,
      refreshToken,
      tokenType: 'Bearer',
      expiresIn: access.exp - access.iat,
      user: {
        id: user.id,
        email: user.email,
        name: user.displayName || user.username,
        role: user.role,
        avatar: user.avatarUrl,
      },
    };
  }
}
