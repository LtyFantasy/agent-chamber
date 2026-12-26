import TopicRoom from '../../../scenes/topics/TopicRoom';
import { parseTopicDirectoryQuery, parseTopicMessageId } from '../../../lib/topic-routes';

interface TopicPageProps {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function TopicPage({ params, searchParams }: TopicPageProps) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  return <TopicRoom topicId={id} directoryQuery={parseTopicDirectoryQuery(query)} initialMessageId={parseTopicMessageId(query.message)} />;
}
