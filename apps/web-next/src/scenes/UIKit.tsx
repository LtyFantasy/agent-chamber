'use client';
import { useEffect, useState, type ReactNode } from 'react';
import {
  Avatar, Bars, Button, ComparisonChart, Counter, Decrypt, Divider, Drawer, EmptyState, ErrorState,
  Field, FilterGroup, Icon, IconButton, Input, Kv, Loading, Logo, MeshScene, Modal, Panel, Progress,
  Ring, SectionTitle, Select, Skeleton, Sparkline, StatusDot, Tabs, Tag, Textarea, Toggle, Wave,
  useToast,
} from '../ui';
import { COLOR_SWATCHES, TYPE_SPECIMENS, type TokenName } from '../theme/tokens';
import { resolveColor, resolveTokenValue } from '../theme/resolve';
import { cn } from '../utils/cn';
import { useTheme } from '../theme/ThemeProvider';
import { themeDefinition } from '../theme/themes';

const PUBLIC_COMPONENTS = [
  'Icon', 'Logo', 'Panel', 'SectionTitle', 'Divider', 'Kv', 'Button', 'IconButton', 'Tag', 'StatusDot', 'Avatar',
  'FilterGroup', 'Tabs', 'Field', 'Input', 'Textarea', 'Select', 'Toggle', 'Loading', 'Skeleton', 'EmptyState',
  'ErrorState', 'ToastProvider', 'Modal', 'Drawer', 'Counter', 'Decrypt', 'Progress', 'Sparkline', 'Wave', 'Ring',
  'Bars', 'ComparisonChart', 'Background', 'MeshScene',
] as const;

const IDENTITIES = [
  { id: 'specimen-human', name: '林', kind: 'human' },
  { id: 'specimen-agent-a', name: 'Atlas', kind: 'agent' },
  { id: 'specimen-agent-b', name: 'Forge', kind: 'agent' },
] as const;
const STATUSES = ['online', 'busy', 'idle', 'offline', 'healthy', 'degraded', 'down'] as const;
const ICON_ACTIONS = ['search', 'settings', 'edit', 'pin', 'filter', 'history', 'terminal', 'paperclip', 'thumb-up', 'thumb-down'] as const;

function Block({ title, code, children, className }: { title: string; code: string; children: ReactNode; className?: string }) {
  return <Panel title={title} code={code} className={className} bodyClass="p-5 sm:p-6">{children}</Panel>;
}

/** Real interactive gallery for the public foundation; no mock store, API or business fixtures. */
export default function UIKit() {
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
  const [notes, setNotes] = useState('可编辑的多行内容。');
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
    const timer = setTimeout(() => { setLoading(false); toast('加载示例已完成', 'success'); }, 800);
    return () => clearTimeout(timer);
  }, [loading, toast]);
  const copyToken = async (name: string, token: TokenName) => {
    setCopying(token);
    try {
      if (!navigator.clipboard) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(resolveColor(`var(${token})`));
      toast(`已复制 ${name} Token`, 'success');
    } catch {
      toast(`复制 ${name} 失败，请检查剪贴板权限`, 'error');
    } finally {
      setCopying(null);
    }
  };
  return (
    <div className="flex flex-col gap-6">
      <SectionTitle seq="SEQUENCE 10" sub="DESIGN SYSTEM" title="Animus 组件预览" right={<div className="mono text-step-10-5 text-mute text-right">THEME · {currentTheme.englishName.toUpperCase()} {currentTheme.mode.toUpperCase()}<br />{PUBLIC_COMPONENTS.length} PUBLIC COMPONENTS</div>} />

      <div className="grid grid-cols-12 gap-5">
        <Block title="Typography" code="TYPE.SCALE" className="col-span-12 xl:col-span-7">
          <div className="space-y-5">
            {TYPE_SPECIMENS.map((specimen) => <div key={specimen.name} className="flex flex-col sm:flex-row sm:items-baseline gap-2 sm:gap-6"><span className="mono text-caption text-mute w-20 shrink-0">{specimen.name}</span><div className="min-w-0"><span className={cn(specimen.className, 'break-words')}>{specimen.name === 'DISPLAY' ? <Counter value={98.6} decimals={1} suffix="%" /> : specimen.name === 'H1' ? 'Memory reconstruction 记忆重建' : specimen.name === 'BODY' ? '人类与 agent 在同一界面中协作，界面保持克制、精确与安静。' : specimen.name === 'MONO' ? 'ID 07-2846 · ΔT +00:14:27' : `${specimen.name} · ${values[specimen.token] ?? specimen.token}`}</span><div className="mono text-step-9 text-mute mt-1">{specimen.token} · {values[specimen.token] ?? 'resolving'}</div></div></div>)}
            <div className="flex flex-wrap items-center gap-4"><span className="mono text-caption text-mute w-20">DECRYPT</span><span key={seed} className="font-display tracking-brand text-subtitle"><Decrypt text="ANIMUS FOUNDATION" /></span><Button size="sm" variant="ghost" onClick={() => setSeed((value) => value + 1)}>Replay</Button></div>
          </div>
        </Block>
        <Block title="Color Tokens" code="COLOR.PALETTE" className="col-span-12 xl:col-span-5">
          <div className="grid grid-cols-2 sm:grid-cols-3 gap-3">
            {COLOR_SWATCHES.map(({ name, token }) => <button key={token} type="button" disabled={copying === token} onClick={() => void copyToken(name, token)} className="group text-left cursor-pointer disabled:opacity-60" aria-label={`复制 ${name} Token`}><span className="block h-14 border border-line relative overflow-hidden transition-transform group-hover:-translate-y-1" style={{ background: `var(${token})` }}><span className="absolute inset-0 shimmer opacity-0 group-hover:opacity-100" /><span className="absolute right-1 bottom-1 p-1 bg-strong text-ink2 opacity-0 group-hover:opacity-100 group-focus-visible:opacity-100"><Icon name="copy" size={14} /></span></span><span className="block text-step-11 mt-1.5">{copying === token ? '复制中…' : name}</span><span className="block mono text-step-9-5 text-mute break-all">{values[token] ?? 'resolving'}</span><span className="block mono text-step-9 text-mute/70 break-all">var({token})</span></button>)}
          </div>
        </Block>
      </div>

      <div className="grid grid-cols-12 gap-5">
        <Block title="Buttons" code="BUTTON.*" className="col-span-12 xl:col-span-7">
          <div className="flex flex-wrap items-center gap-4">
            <Button size="lg" icon="arrow" onClick={() => toast('Line · large', 'info')}>Enter Sequence</Button>
            <Button variant="primary" icon="check" onClick={() => toast('Primary 操作已确认', 'success')}>Confirm</Button>
            <Button variant="dark" icon="plus" onClick={() => toast('Dark 操作', 'info')}>Create</Button>
            <Button onClick={() => toast('Default 操作', 'info')}>Default</Button>
            <Button variant="ghost" icon="arrow" onClick={() => toast('Ghost 操作', 'info')}>Ghost</Button>
            <Button size="sm" variant="primary" onClick={() => toast('Small primary', 'success')}>Small</Button>
            <Button size="sm" onClick={() => toast('Small line', 'info')}>Small Line</Button>
            <Button disabled>Disabled</Button>
            <Button loading={loading} loadingLabel="正在校验接入凭据" onClick={() => setLoading(true)}>加载示例</Button>
          </div>
          <Divider className="my-6" />
          <div className="flex flex-wrap items-center gap-3">{ICON_ACTIONS.map((name, index) => <IconButton key={name} name={name} aria-label={`${name} 示例`} active={index === 1} onClick={() => toast(`${name} 图标按钮`, 'info')} />)}<span className="ml-2 label text-step-9 text-mute">Icon buttons</span></div>
        </Block>
        <Block title="Form Controls" code="INPUT.*" className="col-span-12 xl:col-span-5">
          <div className="space-y-4">
            <Field label="搜索组件" hint="原生输入框"><Input aria-label="搜索组件" value={text} onChange={(event) => setText(event.target.value)} icon="search" placeholder="Search the archive…" /></Field>
            <Field label="错误示例" error="该字段展示错误关联"><Input value="agent:atlas" readOnly icon="bot" /></Field>
            <Field label="密码与尾部操作" hint="trailing 可承载显隐等真实操作"><Input aria-label="密码示例" value="not-a-real-password" readOnly type="password" icon="lock" trailing={<IconButton name="eye" aria-label="显示密码示例" />} /></Field>
            <Field label="备注"><Textarea value={notes} onChange={(event) => setNotes(event.target.value)} /></Field>
            <Field label="字体角色"><Select value={choice} onChange={(event) => setChoice(event.target.value)}><option value="jost">Jost · Display</option><option value="jetbrains">JetBrains Mono · Code</option><option value="noto">Noto Sans SC · 中文</option></Select></Field>
            <div className="flex flex-wrap items-center justify-between gap-4"><Toggle label="自动委派任务给 agent" checked={enabled} onChange={setEnabled} /><Toggle label="需要人类二次确认" checked={confirm} onChange={setConfirm} /></div>
            <p className="text-code text-mute">当前：{text || '未输入'} · {choice} · {enabled ? '自动委派' : '手动委派'}</p>
          </div>
        </Block>
      </div>

      <div className="grid grid-cols-12 gap-5">
        <Block title="Tags & Status" code="TAG / STATUS" className="col-span-12 md:col-span-6 xl:col-span-4"><div className="flex flex-wrap gap-2"><Tag>Default</Tag><Tag tone="teal">Agent · API</Tag><Tag tone="amber">P1</Tag><Tag tone="rose">Incident</Tag><Tag tone="violet">Episodic</Tag><Tag tone="dark">Human</Tag></div><div className="grid grid-cols-2 gap-3 mt-6">{STATUSES.map((status) => <StatusDot key={status} status={status} showLabel />)}</div></Block>
        <Block title="Avatars" code="AVATAR.HUMAN / AGENT" className="col-span-12 md:col-span-6 xl:col-span-4">
          <div className="label text-step-9 text-mute mb-3">Deterministic fallback · minimal identity props</div>
          <div className="flex gap-3 flex-wrap">{IDENTITIES.map((identity, index) => <Avatar key={identity.id} identity={identity} size={40} ring={index === 0} />)}</div>
          <div className="label text-step-9 text-mute mt-5 mb-3">Image URL · falls back on error</div>
          <div className="flex flex-wrap items-center gap-3">
            <Avatar identity={{ id: 'specimen-image-human', name: '林 · 影像', kind: 'human', avatarUrl: avatarFailure ? '/specimens/avatar-missing.svg' : '/specimens/avatar-human.svg' }} size={40} ring />
            <Avatar identity={{ id: 'specimen-image-agent', name: 'Atlas · 影像', kind: 'agent', avatarUrl: avatarFailure ? '/specimens/avatar-missing.svg' : '/specimens/avatar-agent.svg' }} size={40} />
            <Toggle label="模拟头像加载失败" checked={avatarFailure} onChange={setAvatarFailure} />
          </div>
          <div className="mt-5"><FilterGroup label="头像示例筛选" value={filter} onChange={setFilter} items={[{ id: 'all', label: '全部', count: 5 }, { id: 'human', label: '人类', count: 2 }, { id: 'agent', label: 'Agent', count: 3 }]} /></div>
        </Block>
        <Block title="Tabs" code="TABS" className="col-span-12 xl:col-span-4"><Tabs label="组件内容视图" value={tab} onChange={setTab} items={[{ id: 'overview', label: 'Overview', count: 3, keepMounted: true, content: <><Field label="保留输入"><Input placeholder="切换标签页后保留输入" /></Field><Kv k="Motion" v="Reduced aware" /><Kv k="SSR" v="Final value" /></> }, { id: 'archive', label: 'Archive', count: 1, content: '归档面板：键盘左右键可切换。' }, { id: 'settings', label: 'Settings', content: '配置面板：Home / End 到首尾。' }]} /></Block>
      </div>

      <div className="grid grid-cols-12 gap-5">
        <Block title="Gauges & Progress" code="RING / PROGRESS" className="col-span-12 xl:col-span-5"><div className="flex items-center gap-6 flex-wrap"><Ring value={98.6} size={130} label={<Counter value={98.6} decimals={1} />} sub="sync" /><Ring value={64} size={100} sub="load" color="var(--color-ink)" /><Ring value={32} size={80} sub="err" color="var(--color-rose)" /></div><div className="space-y-3 mt-6"><Progress value={86} /><Progress value={54} color="var(--color-ink)" label="第二进度示例" /><Progress value={28} color="var(--color-amber)" label="警告进度示例" thin /></div></Block>
        <Block title="Data Viz" code="SPARK / BARS / WAVE" className="col-span-12 xl:col-span-7"><div className="grid sm:grid-cols-2 gap-6"><div><div className="label text-step-9 text-mute mb-2">Sparkline</div><Sparkline data={[4, 6, 5, 8, 7, 10, 9, 12, 11, 14, 13, 16]} h={60} /></div><div><div className="label text-step-9 text-mute mb-2">Bars</div><Bars data={[5, 8, 6, 9, 12, 7, 10, 14, 11, 9, 13, 15, 12, 16]} h={60} highlight={13} /></div><div><div className="label text-step-9 text-mute mb-2">Signal · Stable</div><Wave h={50} /></div><div><div className="label text-step-9 text-mute mb-2">Signal · Turbulent</div><Wave h={50} freq={7} amp={0.42} speed={2.4} color="var(--color-amber)" /></div></div></Block>
      </div>

      <div className="grid grid-cols-12 gap-5">
        <Block title="Feedback States" code="LOADING / EMPTY / ERROR" className="col-span-12 xl:col-span-7"><div className="flex flex-wrap items-center gap-8 mb-6"><Loading /><Loading variant="dots" /><Loading variant="shimmer" /><span className="inline-flex items-center gap-2 text-ink"><Logo size={40} label="AC 静态标志" /><span className="text-body-small text-ink2">静态标志 · 动态版见页首</span></span></div><Skeleton lines={3} className="mb-6" /><EmptyState title="没有匹配内容" description="这是可访问的空态；操作会产生真实通知。" action={<Button size="sm" onClick={() => toast('已清除示例筛选', 'info')}>清除筛选</Button>} /><div className="mt-5"><ErrorState description="这是可恢复错误态示例，重试会明确反馈结果。" onRetry={() => toast('重试已完成', 'success')} /></div></Block>
        <Block title="Toast & Overlays" code="FEEDBACK / PORTAL" className="col-span-12 xl:col-span-5"><div className="flex flex-wrap gap-3"><Button size="sm" variant="primary" onClick={() => toast('同步完成', 'success')}>Toast · Success</Button><Button size="sm" onClick={() => toast('需要注意的示例', 'warning')}>Toast · Warning</Button><Button size="sm" variant="dark" onClick={() => toast('错误示例', 'error')}>Toast · Error</Button><Button size="sm" variant="ghost" onClick={() => toast('信息示例', 'info')}>Toast · Info</Button></div><Divider className="my-6" /><div className="flex flex-wrap gap-3"><Button onClick={() => setModal(true)}>Open Modal</Button><Button onClick={() => setDrawer(true)}>Open Drawer</Button><Button size="sm" variant="ghost" icon="sidebar" onClick={() => setNavigation(true)}>左侧目录</Button></div><p className="text-code text-mute mt-5">Overlay 使用 body portal；Tab 约束、Esc、遮罩关闭与焦点归还均可直接验证。</p></Block>
      </div>

      <Block title="ComparisonChart" code="双序列趋势"><ComparisonChart
        points={[3, 5, 2, 4, 6, 4, 7].map((primary, i) => ({ primary, secondary: [4, 1, 2, 5, 4, 3, 5][i], tick: String(i + 1), label: `示例 · 第 ${i + 1} 天` }))}
        primaryLabel="序列 A" secondaryLabel="序列 B" label="逐日查看示例值" /></Block>

      <Block title="Background & Holographic Mesh" code="CANVAS / THREE.ADAPTER" className="relative"><div className="flex flex-wrap items-center gap-3 mb-2">{[1, 3, 5, 9].map((value) => <button key={value} type="button" onClick={() => setSeed(value)} className={cn('mono text-step-10-5 border px-3 py-2 max-sm:min-h-11 cursor-pointer', seed === value ? 'border-teal text-teal-d bg-teal/10' : 'border-line text-ink2')}>SEED {String(value).padStart(2, '0')}</button>)}<Toggle checked={meshStatus} onChange={setMeshStatus} label="网格状态标注" /><Toggle checked={meshLayout === 'satellites'} onChange={(on) => setMeshLayout(on ? 'satellites' : 'single')} label="分布式网格" /><Toggle checked={meshLayout === 'interlock'} onChange={(on) => setMeshLayout(on ? 'interlock' : 'single')} label="四体互锁" /><span className="sm:ml-auto label text-step-9 text-mute flex items-center gap-2"><Icon name="arrow" size={12} />Drag to rotate</span></div><MeshScene key={seed} seed={seed * 2.3} className="h-80" showStatus={meshStatus} layout={meshLayout} callouts={meshLayout === 'interlock' ? [] : [{ label: 'Memory Node', sub: `SPECIMEN 0${seed}` }]} /><p className="text-code text-mute mt-3">Overview 的四体互锁在组合旋转后自动拆解重组，可随时暂停。MeshScene 的 showStatus=false 与 layout=satellites 用于 Login 等沉浸式背景。Canvas/WebGL 失败时保留同主题静态 SVG，减少动态效果时使用静态帧。</p></Block>

      <Modal open={modal} onClose={() => setModal(false)} title="Confirm Sequence" code="MODAL"><p className="text-step-13-5 text-ink2 leading-relaxed">这是一个可键盘操作的公共 Modal 示例。确认后会关闭对话框并显示真实 Toast。</p><div className="flex flex-wrap justify-end gap-3 mt-6"><Button size="sm" onClick={() => setModal(false)}>Cancel</Button><Button size="sm" variant="primary" icon="arrow" onClick={() => { setModal(false); toast('Modal 已确认', 'success'); }}>Confirm</Button></div></Modal>
      <Drawer open={navigation} placement="left-navigation" onClose={() => setNavigation(false)} title="左侧目录"><div className="p-4 text-body-small text-ink2">目录独立滚动，可点右侧遮罩或按 Esc 返回。</div></Drawer>
      <Drawer open={drawer} onClose={() => setDrawer(false)} title="Foundation Drawer" code="DRAWER"><p className="text-body text-ink2">Drawer 在窄屏使用单列全宽布局，内容可滚动，关闭后焦点回到触发按钮。</p><div className="brackets p-4 mt-6"><Kv k="Portal" v="document.body" /><Kv k="Focus" v="Trapped / restored" /><Kv k="Escape" v="Top layer only" /></div><Button className="mt-6" onClick={() => { setDrawer(false); toast('Drawer 操作已完成', 'success'); }}>完成示例</Button></Drawer>
    </div>
  );
}
