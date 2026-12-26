import { parseDocBrowseQuery } from '../../../../lib/docs-routes';
import DocSpaceScene from '../../../../scenes/docs/DocSpaceScene';

interface PageProps {
  params: Promise<{ spaceId: string; docId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function Page({ params, searchParams }: PageProps) {
  const [{ spaceId, docId }, query] = await Promise.all([params, searchParams]);
  return <DocSpaceScene spaceId={spaceId.toLowerCase()} docId={docId.toLowerCase()} query={parseDocBrowseQuery(query)} />;
}
