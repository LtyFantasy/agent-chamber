import TopicsScene from '../../scenes/topics/TopicsScene';
import { parseTopicDirectoryQuery } from '../../lib/topic-routes';

interface TopicsPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function TopicsPage({ searchParams }: TopicsPageProps) {
  return <TopicsScene query={parseTopicDirectoryQuery(await searchParams)} />;
}
