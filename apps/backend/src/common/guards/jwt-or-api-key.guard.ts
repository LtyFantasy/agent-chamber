/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 双通道认证的单一所选主体。
 * [代码职责] 与全局 JwtAuthGuard 一样，非空 X-API-Key 优先；否则验证会话 JWT。
 * [权威文档] Agent Chamber / docs/api-definition.md §2.1；docs/architecture.md §7.2.1。
 * [关键不变量]
 *   - key 失败不回退 JWT；成功清理另一通道，actorTracker/CurrentActor/权限主体一致。
 *   - JWT 验签后、查用户前必须 hasSessionSubject；local 失败保留原 401/UNAUTHORIZED。
 *   - 不改变全局 guard/Scopes 顺序或 Public SVG/签名 URL 的独立认证合同。
 * [关联代码] common/guards/jwt-auth.guard.ts；common/utils/throttler-trackers.ts。
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../../database/entities/user.entity';
import { AgentStatus, ErrorCode } from '@agent-chamber/shared';
import { ApiKeyAuthService } from '../services/api-key-auth.service';
import { hasSessionSubject } from '../utils/session-token-shape';

/**
 * Key-first local authentication. A selected key's failure never falls back to Bearer;
 * this local-only guard keeps its existing coarse Authentication required error envelope.
 * ApiKeyAuthService owns key lifecycle checks and usage/active-time updates.
 */
@Injectable()
export class JwtOrApiKeyGuard implements CanActivate {
  constructor(
    private jwtService: JwtService,
    private configService: ConfigService,
    @InjectRepository(User)
    private userRepo: Repository<User>,
    private readonly apiKeyAuth: ApiKeyAuthService,
  ) {}

  /**
   * Authenticate exactly one channel and remove stale context from the other.
   * @param context HTTP request context.
   * @returns true after authentication; failures throw the existing local 401 envelope.
   */
  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest();
    const authHeader = request.headers.authorization as string;
    const apiKeyHeader = request.headers['x-api-key'] as string;

    if (apiKeyHeader) {
      try {
        // Match the global guard's raw truthiness: whitespace is a selected (invalid) key.
        const agent = await this.apiKeyAuth.authenticate(apiKeyHeader);
        delete request.user;
        request.agent = agent;
        return true;
      } catch {
        throw new UnauthorizedException({
          message: 'Authentication required',
          code: ErrorCode.UNAUTHORIZED,
        });
      }
    }

    if (authHeader?.startsWith('Bearer ')) {
      try {
        const token = authHeader.substring(7);
        const payload = this.jwtService.verify(token, {
          secret: this.configService.get('jwt.secret'),
        });
        // ── session 形状断言（P2 批 2 / security B1-A，**必须在 DB 查询前**）──────
        // 无 sub / 空 sub / 非字符串 sub 的 token（附件签名 token、refresh token、
        // 任意第三方 JWT）会让 `where: { id: undefined }` 被 TypeORM 静默丢条件，
        // 命中 users 表首条用户 = 认证绕过（评审实证）。断言不成立时**不查库**，
        // 本分支视为"JWT 未通过"，最终返回既有 local 401 信封。
        if (hasSessionSubject(payload)) {
          const user = await this.userRepo.findOne({
            where: { id: payload.sub },
            relations: { actor: true },
          });
          if (
            user &&
            user.actor?.status === AgentStatus.ACTIVE &&
            !user.actor?.deletedAt &&
            !user.deletedAt
          ) {
            delete request.agent;
            request.user = {
              userId: user.id,
              email: user.email,
              role: user.role,
              name: user.displayName || user.username,
            };
            return true;
          }
        }
      } catch {
        // The selected JWT failed; preserve the existing local 401 envelope.
      }
    }

    throw new UnauthorizedException({
      message: 'Authentication required',
      code: ErrorCode.UNAUTHORIZED,
    });
  }
}
