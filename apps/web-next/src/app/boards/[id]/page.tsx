import {
  parseBoardDirectoryPage,
  parseBoardTaskFilter,
  parseBoardTaskId,
} from '../../../lib/board-workspace-api';
import BoardScene from '../../../scenes/boards/BoardScene';

interface BoardPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

function first(value: string | string[] | undefined) {
  return Array.isArray(value) ? value[0] : value;
}

export default async function BoardPage({ params, searchParams }: BoardPageProps) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const rawTaskId = first(query.taskId);
  return (
    <BoardScene
      key={id}
      boardId={id}
      directoryPage={parseBoardDirectoryPage(first(query.page))}
      initialFilter={parseBoardTaskFilter(
        first(query.q),
        first(query.status),
        first(query.milestone),
        first(query.label),
      )}
      initialTaskId={parseBoardTaskId(rawTaskId) ?? (rawTaskId || null)}
    />
  );
}
