'use client';

import { useUiText } from '../i18n/client';
import Link from 'next/link';
import { EmptyState } from '../ui';

const LINK_STYLE = 'chamfer inline-flex items-center justify-center border px-6 py-2.5 font-display uppercase tracking-button text-label max-sm:min-h-11';

/** Animus 404 for genuinely unknown application URLs, not fabricated dynamic-detail states. */
export default function NotFound() {
  const tr = useUiText();
  return <EmptyState title={tr('app.notFound')} description={tr('app.notFoundHelp')} action={<div className="flex flex-wrap justify-center gap-3"><Link href="/" className={`${LINK_STYLE} border-line2 bg-paper text-ink`}>{tr('app.backToOverview')}</Link><Link href="/ui" className={`${LINK_STYLE} border-teal bg-teal text-on-teal`}>{tr('common.componentPreview')}</Link></div>} />;
}
