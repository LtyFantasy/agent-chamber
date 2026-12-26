import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import { UserService } from './user.service';
import { UserController } from './user.controller';
import { AdminUserController } from './admin-user.controller';
import { AdminEntityController } from './admin-entity.controller';
import { AdminEntityService } from './admin-entity.service';
import { User } from '../../database/entities/user.entity';
import { Actor } from '../../database/entities/actor.entity';
import { AuditModule } from '../audit/audit.module';
import { AgentModule } from '../agent/agent.module';

@Module({
  // Actor：AdminEntityService 的分页根（GET /admin/entities）。
  // AgentModule：该目录的 Agent 侧取数复用 AgentService 的批量方法。
  // 无循环依赖：全仓除 AppModule 外没有任何模块 import UserModule（agent.module.ts 同款注记）。
  imports: [TypeOrmModule.forFeature([User, Actor]), AuditModule, AgentModule],
  providers: [UserService, AdminEntityService],
  controllers: [UserController, AdminUserController, AdminEntityController],
  exports: [UserService],
})
export class UserModule {}
