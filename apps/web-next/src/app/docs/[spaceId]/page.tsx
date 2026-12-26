import { getLegacyDocId, parseDocBrowseQuery } from '../../../lib/docs-routes';
import DocSpaceScene from '../../../scenes/docs/DocSpaceScene';

interface PageProps {
  params: Promise<{ spaceId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function Page({ params, searchParams }: PageProps) {
  const [{ spaceId }, query] = await Promise.all([params, searchParams]);
  return <DocSpaceScene spaceId={spaceId.toLowerCase()} docId={getLegacyDocId(query)} query={parseDocBrowseQuery(query)} />;
}
