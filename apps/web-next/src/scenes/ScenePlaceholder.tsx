import Link from 'next/link';
import { EmptyState, Icon, Panel, SectionTitle } from '../ui';

export interface ScenePlaceholderProps {
  seq: string;
  title: string;
  sub: string;
  description: string;
  detail?: string;
}

/** Temporary second-stage boundary: no fixture records, fake API state or fabricated detail 404. */
export default function ScenePlaceholder({ seq, title, sub, description, detail }: ScenePlaceholderProps) {
  return (
    <div className="flex flex-col gap-6">
      <SectionTitle seq={seq} sub="FOUNDATION PLACEHOLDER" title={title} right={<span className="mono text-step-10-5 text-mute">真实场景将在后续阶段交付</span>} />
      <Panel title={sub} code="SCENE.PENDING">
        <EmptyState title="场景尚未接入" description={description} action={<Link href="/ui" className="chamfer inline-flex items-center justify-center gap-3 border border-line2 bg-paper px-6 py-2.5 font-display uppercase tracking-button text-label text-ink max-sm:min-h-11">打开 Animus 组件预览<Icon name="arrow" size={15} /></Link>} />
        {detail && <p className="mono text-code text-mute mt-5 break-all">当前路径参数：{detail}。本阶段仅保留路由占位，不生成业务详情或伪造 404。</p>}
      </Panel>
    </div>
  );
}
