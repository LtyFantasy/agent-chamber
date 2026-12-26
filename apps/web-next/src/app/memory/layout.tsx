import { MEMORY_FEATURE_ENABLED } from '@agent-chamber/shared';
import { notFound } from 'next/navigation';
import type { ReactNode } from 'react';

/** The distribution gate covers deep links before any client workbench can mount. */
export default function MemoryLayout({ children }: { children: ReactNode }) {
  if (!MEMORY_FEATURE_ENABLED) notFound();
  return children;
}
