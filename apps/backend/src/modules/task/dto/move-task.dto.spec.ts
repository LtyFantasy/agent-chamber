/** Validate wire formats before TypeORM and preserve the historical numeric alias precedence. */
import { validate } from 'class-validator';
import { MoveTaskDto } from './move-task.dto';
import { taskPlacement } from '../task-position';
const listId = '11111111-1111-4111-8111-111111111111';
const anchor = '22222222-2222-4222-8222-222222222222';
it('accepts one mode and keeps position over order and the default zero', async () => {
  for (const input of [
    {},
    { position: 0, order: 2 },
    { beforeTaskId: anchor },
    { afterTaskId: anchor },
    { appendToEnd: true },
  ]) {
    expect(await validate(Object.assign(new MoveTaskDto(), { listId, ...input }))).toEqual([]);
  }
  expect(taskPlacement({ position: 0, order: 2 })).toEqual({ mode: 'index', index: 0 });
  expect(taskPlacement({})).toEqual({ mode: 'index', index: 0 });
});
it('rejects invalid numeric/UUID/bool inputs and mutually exclusive modes', async () => {
  for (const input of [
    { order: -1 },
    { position: 0.5 },
    { beforeTaskId: 'bad' },
    { beforeTaskId: null },
    { appendToEnd: null },
    { appendToEnd: 'true' },
  ]) {
    expect(
      (await validate(Object.assign(new MoveTaskDto(), { listId, ...input }))).length,
    ).toBeGreaterThan(0);
  }
  for (const input of [
    { beforeTaskId: anchor, position: 0 },
    { beforeTaskId: anchor, afterTaskId: anchor },
    { appendToEnd: true, order: 0 },
  ]) {
    expect(() => taskPlacement(input)).toThrow();
  }
});
