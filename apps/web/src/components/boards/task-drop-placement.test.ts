import { taskDropPlacement } from './task-drop-placement';
it('uses stable neighbours from a 300-card partial preview instead of serializing the column', () => {
  const ids = Array.from({ length: 300 }, (_, index) => `task-${index}`);
  expect(taskDropPlacement('task-250', 'list', ids, false)).toEqual({
    listId: 'list',
    beforeTaskId: 'task-251',
  });
  expect(taskDropPlacement('task-299', 'list', ids, false)).toEqual({
    listId: 'list',
    afterTaskId: 'task-298',
  });
});
it('a blank-column drop explicitly appends beyond the loaded window', () => {
  expect(taskDropPlacement('task-0', 'list', ['task-0', 'task-1'], true)).toEqual({
    listId: 'list',
    appendToEnd: true,
  });
});
