import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { QueryTaskDto } from './query-task.dto';
import { FindListTasksQueryDto } from '../../board/dto/find-list-tasks.dto';

/** Query strings must preserve false and reject ambiguous non-boolean values on both read surfaces. */
describe.each([QueryTaskDto, FindListTasksQueryDto])('task query filters: %p', (Dto) => {
  it.each([
    ['true', true],
    ['false', false],
  ])('parses withoutMilestone=%s', async (input, expected) => {
    const query = plainToInstance(Dto, { withoutMilestone: input });
    expect(query.withoutMilestone).toBe(expected);
    expect(await validate(query)).toEqual([]);
  });

  it('rejects unsupported booleans and a non-UUID milestone without passing them to PG', async () => {
    const query = plainToInstance(Dto, { withoutMilestone: 'yes', milestoneId: 'none' });
    const errors = await validate(query);
    expect(errors.map((error) => error.property)).toEqual(
      expect.arrayContaining(['withoutMilestone', 'milestoneId']),
    );
  });
});
