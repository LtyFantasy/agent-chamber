'use client';

import { useUiText } from '../i18n/client';
import Link from 'next/link';
import { EmptyState, Icon, Panel, SectionTitle } from '../ui';

export interface ScenePlaceholderProps {
  title: string;
  sub: string;
  description: string;
  detail?: string;
}

/** Temporary second-stage boundary: no fixture records, fake API state or fabricated detail 404. */
export default function ScenePlaceholder({ title, sub, description, detail }: ScenePlaceholderProps) {
  const tr = useUiText();
  return (
    <div className="flex flex-col gap-6">
      <SectionTitle title={title} right={<span className="mono text-step-10-5 text-mute">{tr('sceneplaceholder.comingSoon')}</span>} />
      <Panel title={sub}>
        <EmptyState title={tr('sceneplaceholder.unavailable')} description={description} action={<Link href="/ui" className="chamfer inline-flex items-center justify-center gap-3 border border-line2 bg-paper px-6 py-2.5 font-display uppercase tracking-button text-label text-ink max-sm:min-h-11">{tr('sceneplaceholder.preview')}<Icon name="arrow" size={15} /></Link>} />
        {detail && <p className="mono text-code text-mute mt-5 break-all">{tr('sceneplaceholder.path', { value: detail })}</p>}
      </Panel>
    </div>
  );
}
