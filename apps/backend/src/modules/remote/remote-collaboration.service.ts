/** AGENT-CODE-HOOK | plans/remote-harness-sessions-prototype.md §12.30
 * Only the device owner edits inherited access. Old settings cannot silently
 * overwrite a concurrent revocation. No round trip to the native application.
 */
import {
  BadRequestException,
  Body,
  ConflictException,
  Controller,
  Get,
  Header,
  Injectable,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import {
  collaborationPolicySchema,
  collaborationProjectKey,
  type CollaborationPolicy,
} from '@agent-chamber/remote-protocol';
import { AuditAction } from '@agent-chamber/shared';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import { AuditService } from '../audit/audit.service';
import { RemoteStore } from './remote.store';
import { RemoteSignals } from './remote.signals';
import { parse, RemoteHumanGuard } from './remote.controller';
import { rotateScope } from './remote-collaboration.scope';

@Injectable()
export class RemoteCollaborationService {
  constructor(
    private readonly store: RemoteStore,
    private readonly signals: RemoteSignals,
    private readonly audit: AuditService,
  ) {}

  async policy(
    owner: string,
    endpoint: string,
    input?: CollaborationPolicy,
  ): Promise<CollaborationPolicy> {
    const result = await this.store.transaction(async (tx) => {
      await tx.lockOwner(owner);
      const device = await tx.lockEndpoint(owner, endpoint);
      const [row] = await tx.rows<{
        version: string;
        collaboration: Omit<CollaborationPolicy, 'version'>;
      }>(
        'SELECT collaboration_version AS version,collaboration FROM remote_endpoints WHERE id=$1',
        [endpoint],
      );
      if (!input) return { ...row.collaboration, version: row.version };
      if (input.version !== row.version)
        throw new ConflictException('Refresh collaboration settings');
      // Keep old exclusions even when a discovery filter temporarily hides their projects.
      const known = new Set(device.workspaces.map(collaborationProjectKey));
      const old = new Map(row.collaboration.projects.map((r) => [r.projectKey, r.access]));
      for (const r of input.projects) {
        if (known.has(r.projectKey)) continue;
        const prior = old.get(r.projectKey);
        if (
          !prior ||
          (r.access.directory && !prior.directory) ||
          (r.access.activity && !prior.activity) ||
          r.access.messageLimit > prior.messageLimit ||
          (r.access.wake && !prior.wake) ||
          (r.access.steer && !prior.steer)
        )
          throw new BadRequestException('Unknown collaboration project');
      }
      const { paused, defaults, projects } = input;
      const [changed] = await tx.rows<{ version: string }>(
        `
        UPDATE remote_endpoints SET collaboration=$2, collaboration_version=uuid_generate_v4()
        WHERE id=$1 RETURNING collaboration_version AS version`,
        [endpoint, { paused, defaults, projects }],
      );
      await rotateScope(tx, endpoint);
      return { paused, defaults, projects, version: changed.version };
    });
    if (input) {
      this.signals.refresh(owner, { endpointId: endpoint });
      await this.audit.log({
        actorId: owner,
        entityId: endpoint,
        entityType: 'remote_collaboration',
        action: AuditAction.UPDATE,
        newData: {
          paused: result.paused,
          defaults: result.defaults,
          projectCount: result.projects.length,
        },
      });
    }
    return result;
  }
}

@ApiExcludeController()
@UseGuards(RemoteHumanGuard)
@Controller('remote/endpoints/:id/collaboration')
export class RemoteCollaborationController {
  constructor(private readonly service: RemoteCollaborationService) {}
  @Get()
  @Header('Cache-Control', 'no-store')
  read(@CurrentUser('userId') owner: string, @Param('id', ParseUUIDPipe) id: string) {
    return this.service.policy(owner, id);
  }
  @Post()
  @Header('Cache-Control', 'no-store')
  save(
    @CurrentUser('userId') owner: string,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() body: unknown,
  ) {
    return this.service.policy(owner, id, parse(collaborationPolicySchema, body));
  }
}
