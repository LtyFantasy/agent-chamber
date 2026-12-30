'use client';
import { uiText } from '../i18n/format';
import { useUiText } from '../i18n/client';
import { useEffect, useState, type ReactNode } from 'react';
import {
  Avatar, Bars, Button, ComparisonChart, Counter, Decrypt, Divider, Drawer, EmptyState, ErrorState,
  Field, FilterGroup, Icon, IconButton, Input, Kv, Loading, Logo, MeshScene, Modal, Panel, Progress,
  Ring, PageHeader, Select, Skeleton, Sparkline, StatusDot, Tabs, Tag, Textarea, Toggle, Wave,
  useToast,
} from '../ui';
import { COLOR_SWATCHES, TYPE_SPECIMENS, type TokenName } from '../theme/tokens';
import { resolveColor, resolveTokenValue } from '../theme/resolve';
import { cn } from '../utils/cn';
import { useTheme } from '../theme/ThemeProvider';
import { themeDefinition } from '../theme/themes';

const PUBLIC_COMPONENTS = [
  'Icon', 'Logo', 'Panel', 'PageHeader', 'Divider', 'Kv', 'Button', 'IconButton', 'Tag', 'StatusDot', 'Avatar',
  'FilterGroup', 'Tabs', 'Field', 'Input', 'Textarea', 'Select', 'Toggle', 'Loading', 'Skeleton', 'EmptyState',
  'ErrorState', 'ToastProvider', 'Modal', 'Drawer', 'Counter', 'Decrypt', 'Progress', 'Sparkline', 'Wave', 'Ring',
  'Bars', 'ComparisonChart', 'Background', 'MeshScene',
] as const;

const IDENTITIES = [
  { id: 'specimen-human', get name() { return uiText('uikit.sampleName'); }, kind: 'human' },
  { id: 'specimen-agent-a', name: 'Atlas', kind: 'agent' },
  { id: 'specimen-agent-b', name: 'Forge', kind: 'agent' },
] as const;
const STATUSES = ['online', 'busy', 'idle', 'offline', 'healthy', 'degraded', 'down'] as const;
const ICON_ACTIONS = ['search', 'settings', 'edit', 'pin', 'filter', 'history', 'terminal', 'paperclip', 'thumb-up', 'thumb-down', 'circleAlert'] as const;

function Block({ title, children, className }: { title: string; children: ReactNode; className?: string }) {
  return <Panel title={title} className={className} bodyClass="p-5 sm:p-6">{children}</Panel>;
}

/** Real interactive gallery for the public foundation; no mock store, API or business fixtures. */
export default function UIKit() {
  const tr = useUiText();
  const { toast } = useToast();
  const { theme, themeRevision } = useTheme();
  const currentTheme = themeDefinition(theme);
  const [values, setValues] = useState<Record<string, string>>({});
  const [copying, setCopying] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(true);
  const [confirm, setConfirm] = useState(false);
  const [tab, setTab] = useState('overview');
  const [filter, setFilter] = useState('all');
  const [text, setText] = useState('');
  const [notes, setNotes] = useState(tr('uikit.editable'));
  const [choice, setChoice] = useState('jost');
  const [modal, setModal] = useState(false);
  const [drawer, setDrawer] = useState(false);
  const [navigation, setNavigation] = useState(false);
  const [seed, setSeed] = useState(1);
  const [meshStatus, setMeshStatus] = useState(true);
  const [meshLayout, setMeshLayout] = useState<'single' | 'satellites' | 'interlock'>('single');
  const [avatarFailure, setAvatarFailure] = useState(false);
  const [loading, setLoading] = useState(false);
  useEffect(() => {
    const next: Record<string, string> = {};
    COLOR_SWATCHES.forEach(({ token }) => { next[token] = resolveColor(`var(${token})`); });
    TYPE_SPECIMENS.forEach(({ token }) => { next[token] = resolveTokenValue(token); });
    setValues(next);
  }, [themeRevision]);
  useEffect(() => {
    if (!loading) return;
    const timer = setTimeout(() => { setLoading(false); toast(tr('uikit.loaded'), 'success'); }, 800);
    return () => clearTimeout(timer);
  }, [loading, toast]);
  const copyToken = async (name: string, token: TokenName) => {
    setCopying(token);
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(resolveColor(`var(${token})`));
      toast(tr('uikit.tokenCopied', { value: name }), 'success');
    } catch {
      toast(tr('uikit.tokenCopyFailed', { value: name }), 'error');
    } finally {
      setCopying(null);
    }
  };
  return (
    <div className="flex flex-col gap-3">
      <PageHeader title={tr('uikit.previewTitle')} right={<div className="mono text-step-10-5 text-mute text-right">{tr('uikit.themeLabel')} {currentTheme.name} {currentTheme.mode === 'dark' ? tr('ui.darkMode') : tr('ui.lightMode')}<br />{PUBLIC_COMPONENTS.length} {tr('uikit.componentCount')}</div>} />

      <div className="grid grid-cols-12 gap-5">
        <Block title={tr('uikit.typography')} className="col-span-12 xl:col-span-7">
          <div className="space-y-5">
            {TYPE_SPECIMENS.map((specimen) => <div key={specimen.name} className="flex flex-col sm:flex-row sm:items-baseline gap-2 sm:gap-6"><span className="mono text-caption text-mute w-20 shrink-0">{specimen.name}</span><div className="min-w-0"><span className={cn(specimen.className, 'break-words')}>{specimen.name === 'DISPLAY' ? <Counter value={98.6} decimals={1} suffix="%" /> : specimen.name === 'H1' ? tr('uikit.reconstruction') : specimen.name === 'BODY' ? tr('uikit.typographyExample') : specimen.name === 'MONO' ? 'ID 07-2846 · ΔT +00:14:27' : `${specimen.name} · ${values[specimen.token] ?? specimen.token}`}</span><div className="mono text-step-9 text-mute mt-1">{specimen.token} · {values[specimen.token] ?? 'resolving'}</div></div></div>)}
            <div className="flex flex-wrap items-center gap-4"><span className="mono text-caption text-mute w-20">{tr('uikit.decrypt')}</span><span key={seed} className="font-display tracking-brand text-subtitle"><Decrypt text="AGENT CHAMBER" /></span><Button size="sm" variant="ghost" onClick={() => setSeed((value) => value + 1)}>{tr('uikit.replay')}</Button></div>
          </div>
        </Block>
        <Block title={tr('uikit.colors')} className="col-span-12 xl:col-span-5">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {COLOR_SWATCHES.map(({ name, token }) => <button key={token} type="button" disabled={copying === token} onClick={() => void copyToken(name, token)} className="group text-left cursor-pointer disabled:opacity-60" aria-label={tr('uikit.copyToken', { value: name })}><span className="block h-14 border border-line relative overflow-hidden transition-transform group-hover:-translate-y-1" style={{ background: `var(${token})` }}><span className="absolute inset-0 shimmer opacity-0 group-hover:opacity-100" /><span className="absolute right-1 bottom-1 p-1 bg-strong text-ink2 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"><Icon name="copy" size={14} /></span></span><span className="block text-step-11 mt-1.5">{copying === token ? tr('uikit.copying') : name}</span><span className="block mono text-step-9-5 text-mute break-all">{values[token] ?? 'resolving'}</span><span className="block mono text-step-9 text-mute/70 break-all">var({token})</span></button>)}
          </div>
        </Block>
      </div>

      <div className="grid grid-cols-12 gap-5">
        <Block title={tr('uikit.buttons')} className="col-span-12 xl:col-span-7">
          <div className="flex flex-wrap items-center gap-4">
            <Button size="lg" icon="arrow" onClick={() => toast(tr('uikit.lineLarge'), 'info')}>{tr('uikit.enter')}</Button>
            <Button variant="primary" icon="check" onClick={() => toast(tr('uikit.primaryConfirmed'), 'success')}>{tr('uikit.confirm')}</Button>
            <Button variant="dark" icon="plus" onClick={() => toast(tr('uikit.darkAction'), 'info')}>{tr('uikit.create')}</Button>
            <Button onClick={() => toast(tr('uikit.defaultAction'), 'info')}>{tr('uikit.default')}</Button>
            <Button variant="ghost" icon="arrow" onClick={() => toast(tr('uikit.ghostAction'), 'info')}>{tr('uikit.ghost')}</Button>
            <Button size="sm" variant="primary" onClick={() => toast(tr('uikit.smallPrimary'), 'success')}>{tr('uikit.small')}</Button>
            <Button size="sm" onClick={() => toast(tr('uikit.smallLine'), 'info')}>{tr('uikit.smallLineLabel')}</Button>
            <Button disabled>{tr('uikit.disabled')}</Button>
            <Button loading={loading} loadingLabel={tr('uikit.checking')} onClick={() => setLoading(true)}>{tr('uikit.loadingDemo')}</Button>
          </div>
          <Divider className="my-6" />
          <div className="flex flex-wrap items-center gap-3">{ICON_ACTIONS.map((name, index) => <IconButton key={name} name={name} aria-label={tr('uikit.example', { value: name })} active={index === 1} onClick={() => toast(tr('uikit.iconButton', { value: name }), 'info')} />)}<span className="ml-2 label text-step-9 text-mute">{tr('uikit.iconButtons')}</span></div>
        </Block>
        <Block title={tr('uikit.forms')} className="col-span-12 xl:col-span-5">
          <div className="space-y-4">
            <Field label={tr('uikit.searchComponents')} hint={tr('uikit.nativeInput')}><Input aria-label={tr('uikit.searchComponents')} value={text} onChange={(event) => setText(event.target.value)} icon="search" placeholder={tr('uikit.placeholder')} /></Field>
            <Field label={tr('uikit.errorExample')} error={tr('uikit.errorDescription')}><Input value="agent:atlas" readOnly icon="bot" /></Field>
            <Field label={tr('uikit.trailingAction')} hint={tr('uikit.trailingHint')}><Input aria-label={tr('uikit.passwordExample')} value="not-a-real-password" readOnly type="password" icon="lock" trailing={<IconButton name="eye" aria-label={tr('uikit.showExample')} />} /></Field>
            <Field label={tr('uikit.notes')}><Textarea value={notes} onChange={(event) => setNotes(event.target.value)} /></Field>
            <Field label={tr('uikit.fontRoles')}><Select value={choice} onChange={(event) => setChoice(event.target.value)}><option value="jost">{tr('uikit.displayFont')}</option><option value="jetbrains">{tr('uikit.codeFont')}</option><option value="noto">{tr('uikit.chineseTypeface')}</option></Select></Field>
            <div className="flex flex-wrap items-center justify-between gap-4"><Toggle label={tr('uikit.autoAssignAgents')} checked={enabled} onChange={setEnabled} /><Toggle label={tr('uikit.requireHuman')} checked={confirm} onChange={setConfirm} /></div>
            <p className="text-code text-mute">{tr('uikit.currentValues', { value: text || tr('uikit.noInput'), value2: choice, value3: enabled ? tr('uikit.automatic') : tr('uikit.manual') })}</p>
          </div>
        </Block>
      </div>

      <div className="grid grid-cols-12 gap-5">
        <Block title={tr('uikit.tags')} className="col-span-12 md:col-span-6 xl:col-span-4"><div className="flex flex-wrap gap-2"><Tag>{tr('uikit.default')}</Tag><Tag tone="teal">{tr('common.agent')} · API</Tag><Tag tone="amber">P1</Tag><Tag tone="rose">{tr('uikit.incident')}</Tag><Tag tone="violet">{tr('uikit.episodic')}</Tag><Tag tone="dark">{tr('uikit.human')}</Tag></div><div className="grid grid-cols-2 gap-3 mt-6">{STATUSES.map((status) => <StatusDot key={status} status={status} showLabel />)}</div></Block>
        <Block title={tr('uikit.avatars')} className="col-span-12 md:col-span-6 xl:col-span-4">
          <div className="label text-step-9 text-mute mb-3">{tr('uikit.fallback')}</div>
          <div className="flex gap-3 flex-wrap">{IDENTITIES.map((identity, index) => <Avatar key={identity.id} identity={identity} size={40} ring={index === 0} />)}</div>
          <div className="label text-step-9 text-mute mt-5 mb-3">{tr('uikit.imageUrl')}</div>
          <div className="flex flex-wrap items-center gap-3">
            <Avatar identity={{ id: 'specimen-image-human', name: tr('uikit.linPhoto'), kind: 'human', avatarUrl: avatarFailure ? '/specimens/avatar-missing.svg' : '/specimens/avatar-human.svg' }} size={40} ring />
            <Avatar identity={{ id: 'specimen-image-agent', name: tr('uikit.atlasPhoto'), kind: 'agent', avatarUrl: avatarFailure ? '/specimens/avatar-missing.svg' : '/specimens/avatar-agent.svg' }} size={40} />
            <Toggle label={tr('uikit.simulateError')} checked={avatarFailure} onChange={setAvatarFailure} />
          </div>
          <div className="mt-5"><FilterGroup label={tr('uikit.avatarFilter')} value={filter} onChange={setFilter} items={[{ id: 'all', label: tr('common.all'), count: 5 }, { id: 'human', label: tr('common.human'), count: 2 }, { id: 'agent', label: tr('common.agent'), count: 3 }]} /></div>
        </Block>
        <Block title="Tabs" className="col-span-12 xl:col-span-4"><Tabs label={tr('uikit.contentView')} value={tab} onChange={setTab} items={[{ id: 'overview', label: 'Overview', count: 3, keepMounted: true, content: <><Field label={tr('uikit.keepInput')}><Input placeholder={tr('uikit.keepHint')} /></Field><Kv k={tr('uikit.motion')} v={tr('uikit.reduced')} /><Kv k="SSR" v={tr('uikit.finalValue')} /></> }, { id: 'archive', label: 'Archive', count: 1, content: tr('uikit.archiveHint') }, { id: 'settings', label: 'Settings', content: tr('uikit.configHint') }]} /></Block>
      </div>

      <div className="grid grid-cols-12 gap-5">
        <Block title={tr('uikit.gauges')} className="col-span-12 xl:col-span-5"><div className="flex items-center gap-6 flex-wrap"><Ring value={98.6} size={130} label={<Counter value={98.6} decimals={1} />} sub="sync" /><Ring value={64} size={100} sub="load" color="var(--color-ink)" /><Ring value={32} size={80} sub="err" color="var(--color-rose)" /></div><div className="space-y-3 mt-6"><Progress value={86} /><Progress value={54} color="var(--color-ink)" label={tr('uikit.secondProgress')} /><Progress value={28} color="var(--color-amber)" label={tr('uikit.warningProgress')} thin /></div></Block>
        <Block title={tr('uikit.data')} className="col-span-12 xl:col-span-7"><div className="grid sm:grid-cols-2 gap-6"><div><div className="label text-step-9 text-mute mb-2">Sparkline</div><Sparkline data={[4, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13, 16]} h={60} /></div><div><div className="label text-step-9 text-mute mb-2">Bars</div><Bars data={[5, 8, 6, 9, 12, 7, 10, 14, 11, 9, 13, 15, 12, 16]} h={60} highlight={13} /></div><div><div className="label text-step-9 text-mute mb-2">{tr('uikit.stable')}</div><Wave h={50} /></div><div><div className="label text-step-9 text-mute mb-2">{tr('uikit.unstable')}</div><Wave h={50} freq={7} amp={0.42} speed={2.4} color="var(--color-amber)" /></div></div></Block>
      </div>

      <div className="grid grid-cols-12 gap-5">
        <Block title={tr('uikit.feedback')} className="col-span-12 xl:col-span-7"><div className="flex flex-wrap items-center gap-8 mb-6"><Loading /><Loading variant="dots" /><Loading variant="shimmer" /><span className="inline-flex items-center gap-2 text-ink"><Logo size={40} label={tr('uikit.staticMark')} /><span className="text-body-small text-ink2">{tr('uikit.logoHint')}</span></span></div><Skeleton lines={3} className="mb-6" /><EmptyState title={tr('uikit.noMatches')} description={tr('uikit.emptyExample')} action={<Button size="sm" onClick={() => toast(tr('uikit.filtersCleared'), 'info')}>{tr('common.clearFilters')}</Button>} /><div className="mt-5"><ErrorState description={tr('uikit.errorDemo')} onRetry={() => toast(tr('uikit.retried'), 'success')} /></div></Block>
        <Block title={tr('uikit.overlays')} className="col-span-12 xl:col-span-5"><div className="flex flex-wrap gap-3"><Button size="sm" variant="primary" onClick={() => toast(tr('uikit.synced'), 'success')}>{tr('uikit.successToast')}</Button><Button size="sm" onClick={() => toast(tr('uikit.warningDemo'), 'warning')}>{tr('uikit.warningToast')}</Button><Button size="sm" variant="dark" onClick={() => toast(tr('uikit.errorExample'), 'error')}>{tr('uikit.errorToast')}</Button><Button size="sm" variant="ghost" onClick={() => toast(tr('uikit.infoDemo'), 'info')}>{tr('uikit.infoToast')}</Button></div><Divider className="my-6" /><div className="flex flex-wrap gap-3"><Button onClick={() => setModal(true)}>{tr('uikit.openModal')}</Button><Button onClick={() => setDrawer(true)}>{tr('uikit.openDrawer')}</Button><Button size="sm" variant="ghost" icon="sidebar" onClick={() => setNavigation(true)}>{tr('uikit.leftDirectory')}</Button></div><p className="text-code text-mute mt-5">{tr('uikit.overlayHint')}</p></Block>
      </div>

      <Block title="ComparisonChart"><ComparisonChart
        points={[3, 5, 2, 4, 6, 4, 7].map((primary, i) => ({ primary, secondary: [4, 1, 2, 5, 4, 3, 5][i], tick: String(i + 1), label: tr('uikit.sampleDay', { value: i + 1 }) }))}
        primaryLabel={tr('uikit.seriesA')} secondaryLabel={tr('uikit.seriesB')} label={tr('uikit.viewDay')} /></Block>

      <Block title={tr('uikit.mesh')} className="relative"><div className="flex flex-wrap items-center gap-3 mb-2">{[1, 3, 5, 9].map((value) => <button key={value} type="button" onClick={() => setSeed(value)} className={cn('mono text-step-10-5 border px-3 py-2 max-sm:min-h-11 cursor-pointer', seed === value ? 'border-teal text-teal-d bg-teal/10' : 'border-line text-ink2')}>{tr('uikit.seed')} {String(value).padStart(2, '0')}</button>)}<Toggle checked={meshStatus} onChange={setMeshStatus} label={tr('uikit.meshLabels')} /><Toggle checked={meshLayout === 'satellites'} onChange={(on) => setMeshLayout(on ? 'satellites' : 'single')} label={tr('uikit.distributed')} /><Toggle checked={meshLayout === 'interlock'} onChange={(on) => setMeshLayout(on ? 'interlock' : 'single')} label={tr('uikit.interlocking')} /><span className="sm:ml-auto label text-step-9 text-mute flex items-center gap-2"><Icon name="arrow" size={12} />{tr('uikit.drag')}</span></div><MeshScene key={seed} seed={seed * 2.3} className="h-80" showStatus={meshStatus} layout={meshLayout} callouts={meshLayout === 'interlock' ? [] : [{ label: tr('uikit.node'), sub: tr('uikit.specimen', { value: seed }) }]} /><p className="text-code text-mute mt-3">{tr('uikit.meshHint')}</p></Block>

      <Modal open={modal} onClose={() => setModal(false)} title={tr('uikit.confirmDemo')}
        headerContent={<span aria-hidden className="flex items-center gap-2 text-body-small text-ink"><Icon name="info" size={16} className="text-teal-d" />{tr('uikit.confirmDemo')}</span>}><p className="text-step-13-5 text-ink2 leading-relaxed">{tr('uikit.modalIntro')}</p><div className="flex flex-wrap justify-end gap-3 mt-6"><Button size="sm" onClick={() => setModal(false)}>{tr('uikit.cancel')}</Button><Button size="sm" variant="primary" icon="arrow" onClick={() => { setModal(false); toast(tr('uikit.confirmed'), 'success'); }}>{tr('uikit.confirm')}</Button></div></Modal>
      <Drawer open={navigation} placement="left-navigation" onClose={() => setNavigation(false)} title={tr('uikit.leftDirectory')}><div className="p-4 text-body-small text-ink2">{tr('uikit.drawerHint')}</div></Drawer>
      <Drawer open={drawer} onClose={() => setDrawer(false)} title={tr('uikit.drawer')}><p className="text-body text-ink2">{tr('uikit.drawerDescription')}</p><div className="brackets p-4 mt-6"><Kv k={tr('uikit.portal')} v="document.body" /><Kv k={tr('uikit.focus')} v={tr('uikit.focusState')} /><Kv k="Escape" v={tr('uikit.topLayer')} /></div><Button className="mt-6" onClick={() => { setDrawer(false); toast(tr('uikit.drawerDone'), 'success'); }}>{tr('uikit.finish')}</Button></Drawer>
    </div>
  );
}
