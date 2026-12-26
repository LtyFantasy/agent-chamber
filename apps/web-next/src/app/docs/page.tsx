import { parseDocPage } from '../../lib/docs-routes';
import DocsDirectory from '../../scenes/docs/DocsDirectory';

export default async function Page({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const query = await searchParams;
  return <DocsDirectory page={parseDocPage(query.page)} />;
}
