import EntitiesScene from '../../scenes/entities/EntitiesScene';
import { parseEntityLink } from '../../lib/entity-routes';

/**
 * `/users` 是真实实体目录：`GET /admin/entities`（人类 + Agent，服务端 kind/q/分页）读取，
 * 写操作仍走 `/admin/users` 的创建/编辑/软删（admin-only）。页面本身是服务端薄壳，
 * 数据与交互全部在客户端场景里。
 *
 * 可选 `?entity=<uuid>` 是实体深链：这里只解析，是否存在/有无权限由场景内的单实体读取回答。
 */
interface UsersPageProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function Page({ searchParams }: UsersPageProps) {
  return <EntitiesScene entityLink={parseEntityLink(await searchParams)} />;
}
