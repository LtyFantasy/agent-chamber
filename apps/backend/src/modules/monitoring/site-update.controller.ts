/**
 * AGENT-CODE-HOOK | docs/api-definition.md §17.3，docs/integrations/oss-dual-repo.md §7
 * 仅供管理员在 Web 确认升级。禁止经公开探针、Agent API Key 或自动生成的 MCP 暴露。
 */
import { Body, Controller, Get, HttpCode, HttpStatus, Post, UseGuards } from '@nestjs/common';
import { ApiExcludeController, ApiProperty } from '@nestjs/swagger';
import { IsString, Matches, MaxLength } from 'class-validator';
import { SITE_RELEASE_VERSION, UserRole } from '@agent-chamber/shared';
import { Roles } from '../../common/decorators/roles.decorator';
import { JwtAuthGuard } from '../../common/guards/jwt-auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SiteUpdateService } from './site-update.service';

/** 只收弹窗确认的版本。镜像、目录、命令和 URL 都不能由请求指定。 */
class ConfirmUpdateDto {
  @ApiProperty({ example: '2.0.3' })
  @IsString()
  @MaxLength(50)
  @Matches(SITE_RELEASE_VERSION)
  version!: string;
}

@ApiExcludeController()
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(UserRole.ADMIN)
@Controller('system/update')
export class SiteUpdateController {
  constructor(private readonly updates: SiteUpdateService) {}

  @Get()
  status() {
    return this.updates.status();
  }

  @Post('check')
  @HttpCode(HttpStatus.OK)
  check() {
    return this.updates.status(true);
  }

  @Post()
  @HttpCode(HttpStatus.ACCEPTED)
  upgrade(@Body() body: ConfirmUpdateDto) {
    return this.updates.upgrade(body.version);
  }
}
