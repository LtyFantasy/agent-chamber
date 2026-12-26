import { ExecutionContext } from '@nestjs/common';
import { firstValueFrom, of } from 'rxjs';
import { Repository } from 'typeorm';
import { Topic } from '../../database/entities/topic.entity';
import { TopicLinkInterceptor } from './topic-link.interceptor';

describe('TopicLinkInterceptor', () => {
  const find = jest.fn();
  const links = new TopicLinkInterceptor({ find } as unknown as Repository<Topic>);
  const project = (value: unknown) =>
    firstValueFrom(links.intercept({} as ExecutionContext, { handle: () => of(value) }));

  beforeEach(() => find.mockReset());

  it('omits hidden navigation in one pass without changing stored references or user fields', async () => {
    find.mockResolvedValue([{ id: 'paused' }]);
    const customFields = { topicId: 'paused' };
    const board = { topicId: 'paused', customFields };
    const input = { items: [board, { topicId: 'regular' }, { list: { board } }], total: 3 };
    const hidden = { topicId: null, customFields };
    expect(await project(input)).toEqual({
      items: [hidden, { topicId: 'regular' }, { list: { board: hidden } }],
      total: 3,
    });
    expect(find).toHaveBeenCalledTimes(1);
    expect(board.topicId).toBe('paused');
  });

  it('retains an independent board event while suppressing its disabled topic link', async () => {
    find.mockResolvedValue([{ id: 'paused' }]);
    expect(await project({ events: [{ boardId: 'b', topicId: 'paused' }] })).toEqual({
      events: [{ boardId: 'b', topicId: null }],
    });
  });

  it('leaves unrelated payloads alone and does not query their embedded content', async () => {
    const row = { payload: { topicId: 'unrelated' }, customFields: { topicId: 'unrelated' } };
    expect(await project(row)).toBe(row);
    expect(find).not.toHaveBeenCalled();
  });
});
