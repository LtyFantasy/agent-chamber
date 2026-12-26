import MemoryDetailScene from '../../../scenes/memory/MemoryDetailScene';
import { normalizeMemoryRouteId, parseMemoryDetailVersion } from '../../../lib/memory-routes';

type Query = Record<string, string | string[] | undefined>;
export default async function Page({ params, searchParams }: { params: Promise<{ id: string }>; searchParams: Promise<Query> }) {
  const [{ id }, query] = await Promise.all([params, searchParams]);
  const project = Array.isArray(query.project) ? query.project[0] : query.project;
  const from = Array.isArray(query.from) ? query.from[0] : query.from;
  return <MemoryDetailScene id={normalizeMemoryRouteId(id) ?? id} urlProject={normalizeMemoryRouteId(project)} version={parseMemoryDetailVersion(query.v)} from={from?.trim() || null} />;
}
