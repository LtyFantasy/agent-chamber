import BoardsScene from '../../scenes/boards/BoardsScene';

interface BoardsPageProps {
  searchParams: Promise<{ page?: string | string[] }>;
}

export default async function BoardsPage({ searchParams }: BoardsPageProps) {
  const { page: input } = await searchParams;
  const value = Array.isArray(input) ? input[0] : input;
  const page = value && /^\d+$/.test(value) ? Number(value) : 1;
  return <BoardsScene page={Number.isSafeInteger(page) && page > 0 ? page : 1} />;
}
