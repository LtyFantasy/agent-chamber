import Link from 'next/link';
import { EmptyState } from '../ui';

const LINK_STYLE = 'chamfer inline-flex items-center justify-center border px-6 py-2.5 font-display uppercase tracking-button text-label max-sm:min-h-11';

/** Animus 404 for genuinely unknown application URLs, not fabricated dynamic-detail states. */
export default function NotFound() {
  return <EmptyState title="404 · 页面不存在" description="当前地址不属于已注册的 Agent Chamber 路由。可以返回总览或检查 Animus 公共组件。" action={<div className="flex flex-wrap justify-center gap-3"><Link href="/" className={`${LINK_STYLE} border-line2 bg-paper text-ink`}>返回总览</Link><Link href="/ui" className={`${LINK_STYLE} border-teal bg-teal text-on-teal`}>组件预览</Link></div>} />;
}
