import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { TopicKind } from '@agent-chamber/shared';
import { mergeMap, Observable } from 'rxjs';
import { In, Repository } from 'typeorm';
import { Topic } from '../../database/entities/topic.entity';
import { isRoundtableEnabled } from '../roundtable-availability';

/**
 * AGENT-CODE-HOOK | docs/design-decisions.md §圆桌模式（Roundtable）
 * 只投影看板、任务及其事件的导航引用，不修改实体、外键或用户提供的自定义字段。
 * 关联话题不决定看板权限。整页一次查找，避免对每个任务重复查询。
 */
@Injectable()
export class TopicLinkInterceptor implements NestInterceptor {
  constructor(@InjectRepository(Topic) private readonly topics: Repository<Topic>) {}

  intercept(_context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (isRoundtableEnabled()) return next.handle();
    return next.handle().pipe(mergeMap((body: unknown) => this.project(body)));
  }

  private async project(body: unknown) {
    const ids = new Set<string>();
    // 仅走响应协议中的关系字段。不要遍历正文、JSON 配置或用户自定义内容。
    function mapLinks(value: unknown, hidden?: Set<string>): unknown {
      if (!value || typeof value !== 'object') return value;
      if (Array.isArray(value)) return value.map((item) => mapLinks(item, hidden));
      const row = value as Record<string, unknown>;
      let result = row;
      if (typeof row.topicId === 'string') {
        if (!hidden) ids.add(row.topicId);
        else if (hidden.has(row.topicId)) result = { ...row, topicId: null };
      }
      for (const key of [
        'events',
        'items',
        'lists',
        'tasks',
        'board',
        'list',
        'task',
        'dependencies',
        'dependents',
        'dependsOnTask',
      ]) {
        if (!row[key]) continue;
        const child = mapLinks(row[key], hidden);
        if (hidden && child !== row[key]) result = { ...result, [key]: child };
      }
      return result;
    }

    mapLinks(body);
    if (!ids.size) return body;
    const hidden = await this.topics.find({
      select: { id: true },
      where: { id: In([...ids]), kind: TopicKind.ROUNDTABLE },
      withDeleted: true,
    });
    return hidden.length ? mapLinks(body, new Set(hidden.map((topic) => topic.id))) : body;
  }
}
