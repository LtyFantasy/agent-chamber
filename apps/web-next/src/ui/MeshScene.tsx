'use client';
/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Three 主题热更新与静态降级。
 * [代码职责] 订阅 themeRevision，在保持渲染器与动画实例的前提下更新适配器颜色。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — DOM、SVG、Canvas、Three 与字体。
 * [关键不变量] 换色不得重挂载；动态导入完成后必须从最新 DOM 补一次 updateColors。
 * [关联代码] interlock-model.ts、mesh-satellites.ts — 共享静态剪影；src/ui/mesh-adapter.ts — 材质与逐帧色更新；tests/mesh.test.tsx — 单挂载与竞态回归。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { useUiText } from '../i18n/client';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { IconButton } from './buttons';
import { stillInterlock } from './interlock-model';
import { cn } from '../utils/cn';
import { TOKENS } from '../theme/tokens';
import { resolveTokenValue } from '../theme/resolve';
import { useReducedMotion } from './motion';
import { mountMeshScene, type MeshCleanup, type MeshColors } from './mesh-adapter';
import { satelliteFacets, satellites, restProjection, type Satellite } from './mesh-satellites';
import { useTheme } from '../theme/ThemeProvider';

/**
 * A callout either rides a real geometry vertex (`vertex` set) or sits at a fixed
 * decorative slot (legacy behaviour used by `/ui`). Only the anchored form is
 * projected every frame — the adapter owns that math, never the page.
 */
export interface MeshCallout {
  label: string;
  sub: string;
  /** Local-space direction resolved to the nearest vertex at mount; preferred over `vertex`. */
  anchor?: readonly [number, number, number];
  /** Vertex index on the specimen geometry this callout points at. */
  vertex?: number;
  /** Which side the elbow runs to; defaults to alternating sides. */
  side?: 'left' | 'right';
  /** Vertical offset in px applied after projection. */
  dy?: number;
  /** Rich content rendered inside the anchored block; falls back to label/sub. */
  content?: ReactNode;
}
export interface MeshSceneProps {
  callouts?: readonly MeshCallout[];
  seed?: number;
  stretch?: number;
  detail?: number;
  className?: string;
  interactive?: boolean;
  label?: string;
  /** Immersive backgrounds suppress the local renderer/debug status caption. */
  showStatus?: boolean;
  /** Overview uses interlock. The original shard and Login satellites stay independent. */
  layout?: 'single' | 'satellites' | 'interlock';
  /** Hover on an anchored block or its vertex marker; `null` means the pointer left. */
  onCalloutHover?: (index: number | null) => void;
  /** Index currently treated as active; only drives styling, never geometry. */
  activeCallout?: number | null;
}

/** Fallback shard for the single layout. */
function StaticShard({ transform }: { transform: string }) {
  return <g transform={transform} fill="var(--color-mesh-light)" fillOpacity=".2" stroke="var(--color-mesh-edge)" strokeWidth=".8">
    <path d="M0-110 190-35 150 85 0 125-180 55-170-55Z" />
    <path d="M0-110 0 125M-170-55 190-35M-180 55 150 85M0-110 150 85M190-35 0 125M0-110-180 55M-170-55 150 85" fill="none" />
    <path d="M-170-55 0 20 190-35M-180 55 0 20 150 85M0-110 0 20 0 125" fill="none" stroke="var(--color-teal)" strokeOpacity=".5" />
  </g>;
}

/** Match the translucent WebGL mesh without importing Three. Retain faint rear
 * grid lines, skipping hidden bevels to keep the static markup small. */
function staticFaces(piece: Satellite) {
  return satelliteFacets(piece.form).flatMap(({ points, normal, tint, layer, wire }, index) => {
    const front = restProjection(normal, piece)[2] > 0;
    if (!front && !wire) return [];
    const corners = points.map((point) => restProjection(point, piece));
    const depth = corners.reduce((sum, point) => sum + point[2], 0) / corners.length;
    const d = 'M' + corners.map(([px, py]) => Math.round(100 * px) + ' ' + Math.round(-100 * py)).join('L') + 'Z';
    // A fixed sample of lit triangles keeps server and hydration output identical.
    const lit = wire && (index * 13 + piece.period) % 23 < 4;
    const tone = lit ? 95 : Math.round(tint * 15);
    const fill = 'color-mix(in srgb, var(--color-teal) ' + tone + '%, var(--color-mesh-light))';
    const opacity = (lit ? 0.62 : 0.18) * (front ? 1 : 0.5);
    return [{ d, depth, layer, fill, opacity, stroke: wire ? (front ? 0.3 : 0.1) : 0 }];
  }).sort((a, b) => a.layer - b.layer || a.depth - b.depth);
}

function StaticSatellites({ label }: { label: string }) {
  return <div role="img" aria-label={label} className="absolute inset-0 [container-type:size]">
    {satellites.map((piece) => {
      const left = piece.x < 0.5;
      const gap = 'calc((50cqw - 14rem) * 0.65)';
      const position = piece.x * 100 + '%';
      return <svg key={piece.form} data-form={piece.form} viewBox="-125 -125 250 250"
        className={cn('absolute -translate-x-1/2 -translate-y-1/2 [--radius:min(8.2cqw,5.4cqh)]',
          'left-(--small-x)', piece.y < 0.5 ? 'top-[15%]' : 'top-[94.3%]',
          '@min-[740px]:left-(--anchor-x) @min-[740px]:top-(--anchor-y)',
          '@min-[740px]:[--radius:min(16cqh,10cqw,calc((50cqw_-_14rem)*0.33))]')}
        style={{
          '--small-x': piece.compactX * 100 + '%',
          '--anchor-x': left ? 'min(' + position + ', ' + gap + ')' : 'max(' + position + ', 100% - ' + gap + ')',
          '--anchor-y': piece.y * 100 + '%',
          width: 'calc(var(--radius) * ' + 2.5 * piece.size + ')',
        } as React.CSSProperties} stroke="var(--color-mesh-edge)" strokeWidth=".75" strokeLinejoin="round">
        {staticFaces(piece).map(({ d, fill, opacity, stroke }, index) =>
          <path key={index} d={d} fill={fill} fillOpacity={opacity} strokeOpacity={stroke} />)}
      </svg>;
    })}
  </div>;
}

/** Same mitered frame surfaces as WebGL, with rear faces drawn first. */
function StaticInterlock({ label }: { label: string }) {
  return <svg className="size-full" role="img" aria-label={label} viewBox="-125 -125 250 250"
    stroke="var(--color-mesh-point)" strokeWidth=".44" strokeLinejoin="round">
    {stillInterlock().map(({ path, tint, depth, shade }, i) => (
      <path key={i} d={path} fill={tint > 0.3 ? 'var(--color-mesh-shard)' : shade > 0.5 ? 'var(--color-mesh-light)' : 'var(--color-mesh-shard-neutral)'}
        fillOpacity={depth < 0 ? 0.38 : 0.75} strokeOpacity={depth < 0 ? 0.24 : 0.59} />
    ))}
  </svg>;
}

/** Static Animus mesh is the SSR, reduced-motion, loading and WebGL-failure contract. */
function StaticMesh({ label, layout }: { label: string; layout: 'single' | 'satellites' }) {
  if (layout === 'satellites') return <StaticSatellites label={label} />;
  return (
    <svg className="absolute inset-0 w-full h-full" viewBox="0 0 640 320" role="img" aria-label={label}>
      <StaticShard transform="translate(320 160)" />
      <g fill="var(--color-teal)" fillOpacity=".25" stroke="var(--color-mesh-line)"><path d="M90 80 110 45 125 90Z" /><path d="M510 230 545 190 550 245Z" /><path d="M510 65 535 45 545 80Z" /></g>
    </svg>
  );
}

/** Decorative slots for callouts with no geometry anchor (legacy `/ui` usage). */
function StaticCallouts({ callouts }: { callouts: readonly MeshCallout[] }) {
  const fixed = callouts.filter((callout) => callout.vertex === undefined && callout.anchor === undefined);
  if (fixed.length === 0) return null;
  return <svg className="pointer-events-none absolute inset-0 w-full h-full" viewBox="0 0 640 320" aria-hidden="true">
    {fixed.map((callout, index) => <g key={`${callout.label}-${index}`} transform={`translate(${index % 2 ? 90 : 440} ${80 + index * 70})`}><path d="M0 0h120" stroke="var(--color-header-line)" /><rect x="-5" y="-5" width="10" height="10" fill="var(--color-teal-wash)" stroke="var(--color-ink)" /><text x="0" y="-10" className="label text-step-9-5" fill="var(--color-ink)">{callout.label}</text><text x="0" y="20" className="mono text-caption" fill="var(--color-ink2)">{callout.sub}</text></g>)}
  </svg>;
}

function currentMeshColors(): MeshColors {
  return {
    accent: resolveTokenValue(TOKENS.teal), light: resolveTokenValue(TOKENS.meshLight), edge: resolveTokenValue(TOKENS.meshEdge),
    point: resolveTokenValue(TOKENS.meshPoint), shard: resolveTokenValue(TOKENS.meshShard), shardNeutral: resolveTokenValue(TOKENS.meshShardNeutral), line: resolveTokenValue(TOKENS.meshLine),
  };
}

/** Local Three adapter with stable static fallback and no app-wide ssr:false. */
export default function MeshScene({
  callouts = [], seed = 1, stretch = 2.6, detail = 1, className, interactive = true,
  label = uiText('ui.mesh'), showStatus = true, layout = 'single', onCalloutHover, activeCallout = null,
}: MeshSceneProps) {
  const tr = useUiText();
  const host = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'fallback'>('loading');
  const reduced = useReducedMotion();
  const { themeRevision } = useTheme();
  const cleanupRef = useRef<MeshCleanup | undefined>(undefined);
  const [paused, setPaused] = useState(false);
  const interlock = layout === 'interlock';
  useEffect(() => { cleanupRef.current?.setPaused?.(paused); }, [paused, state]);
  useEffect(() => { cleanupRef.current?.updateColors(currentMeshColors()); }, [themeRevision]);
  const labelRefs = useRef<(HTMLDivElement | null)[]>([]);
  const lineRefs = useRef<(SVGPolylineElement | null)[]>([]);
  const markRefs = useRef<(SVGRectElement | null)[]>([]);
  const anchored = callouts.filter((callout) => callout.vertex !== undefined || callout.anchor !== undefined);
  /** Geometry only: content changes must not tear down and remount the renderer. */
  const geometry = anchored.map((callout, index) => ({
    anchor: callout.anchor,
    vertex: callout.vertex,
    side: callout.side ?? (index % 2 === 0 ? 'left' : 'right'),
    dy: callout.dy ?? 0,
  }));
  const geometryRef = useRef(geometry);
  geometryRef.current = geometry;
  const signature = geometry.map((item) => `${item.anchor?.join(',') ?? item.vertex}:${item.side}:${item.dy}`).join('|');

  useEffect(() => {
    if (reduced || window.matchMedia('(prefers-reduced-motion: reduce)').matches || !host.current) { setState('fallback'); return; }
    let cancelled = false, failed = false;
    let cleanup: MeshCleanup | undefined;
    setState('loading');
    const colors = currentMeshColors();
    mountMeshScene({
      container: host.current, seed, stretch, detail, interactive, reducedMotion: reduced, colors, layout,
      onContextLost: () => { failed = true; if (!cancelled) setState('fallback'); },
      callouts: geometryRef.current.map((item, index) => ({
        anchor: item.anchor,
        vertex: item.vertex,
        side: item.side,
        dy: item.dy,
        label: labelRefs.current[index] ?? null,
        line: lineRefs.current[index] ?? null,
        mark: markRefs.current[index] ?? null,
      })),
    })
      .then((dispose) => {
        if (cancelled || failed) dispose();
        else {
          cleanup = dispose;
          cleanupRef.current = dispose;
          // Dynamic import may have crossed a theme switch; always repaint from the latest DOM.
          dispose.updateColors(currentMeshColors());
          setState('ready');
        }
      })
      .catch(() => { if (!cancelled) setState('fallback'); });
    return () => { cancelled = true; cleanup?.(); cleanupRef.current = undefined; };
  }, [seed, stretch, detail, interactive, reduced, layout, signature]);

  const anchoredLayout = state === 'ready';
  return (
    <div ref={host} className={cn('relative min-h-52 overflow-hidden', interactive && !reduced && 'cursor-grab active:cursor-grabbing', interlock && '@container touch-pan-y', className)} data-renderer={state} data-layout={layout}>
      {layout === 'interlock' ? (
        <div data-interlock-frame="" className={cn('pointer-events-none absolute', anchored.length
          ? 'inset-x-3 top-36 bottom-32 @min-[580px]:inset-x-40 @min-[580px]:top-16 @min-[580px]:bottom-9'
          : 'inset-3')}>
          {!anchoredLayout && <StaticInterlock label={label} />}
        </div>
      ) : state !== 'ready' && <StaticMesh label={label} layout={layout} />}
      {interlock && anchoredLayout && !reduced && (
        <IconButton name={paused ? 'play' : 'pause'} aria-label={paused ? tr('ui.resumeAnimation') : tr('ui.pauseAnimation')}
          title={paused ? tr('ui.resumeAnimation') : tr('ui.pauseAnimation')} className="absolute left-2 bottom-1 z-10 bg-paper/70"
          onClick={() => setPaused((value) => !value)} />
      )}
      {anchored.length > 0 && (
        <svg className={cn('pointer-events-none absolute inset-0 z-[1] w-full h-full', !anchoredLayout && 'invisible')} aria-hidden="true">
          {anchored.map((_, index) => (
            <g key={`leader-${index}`}>
              <polyline
                ref={(node) => { lineRefs.current[index] = node; }}
                fill="none"
                stroke={activeCallout === index ? 'var(--color-teal)' : 'var(--color-header-line)'}
                strokeWidth={activeCallout === index ? 1.6 : 1}
              />
              <rect
                ref={(node) => { markRefs.current[index] = node; }}
                width="10" height="10"
                fill="var(--color-teal-wash)"
                stroke={activeCallout === index ? 'var(--color-teal)' : 'var(--color-ink)'}
                strokeWidth="1"
                className={onCalloutHover ? 'pointer-events-auto cursor-crosshair' : undefined}
                onPointerEnter={onCalloutHover ? () => onCalloutHover(index) : undefined}
                onPointerLeave={onCalloutHover ? () => onCalloutHover(null) : undefined}
              />
            </g>
          ))}
        </svg>
      )}
      <StaticCallouts callouts={callouts} />
      {anchored.map((callout, index) => (
        <div
          key={`callout-${index}`}
          ref={(node) => { labelRefs.current[index] = node; }}
          className={cn(
            'absolute z-10 transition-[filter] duration-200',
            interlock ? [
              'w-36 max-w-[calc(50%_-_0.75rem)] @min-[720px]:w-40',
              callout.side === 'right' ? 'right-2' : 'left-2',
              (callout.anchor?.[1] ?? 1) > 0 ? 'top-16 @min-[580px]:top-[22%]' : 'bottom-12 @min-[580px]:bottom-[16%]',
            ] : ['w-max max-w-56 left-0', anchoredLayout && 'top-0'],
            onCalloutHover ? 'pointer-events-auto' : 'pointer-events-none',
          )}
          style={interlock || anchoredLayout ? undefined : { left: `${index % 2 === 0 ? 6 : 62}%`, top: `${16 + Math.floor(index / 2) * 32}%` }}
          onPointerEnter={onCalloutHover ? () => onCalloutHover(index) : undefined}
          onPointerLeave={onCalloutHover ? () => onCalloutHover(null) : undefined}
        >
          {callout.content ?? <div className={cn('border-l pl-3', activeCallout === index ? 'border-teal' : 'border-line')}>
            <div className="label text-step-9-5 text-ink">{callout.label}</div>
            <div className="mono text-caption text-ink2 tracking-code mt-0.5">{callout.sub}</div>
          </div>}
        </div>
      ))}
      {showStatus && <div className={cn('absolute bottom-2 z-10 label text-step-9 text-mute', interlock ? 'left-14' : 'left-2')} role="status">{reduced ? tr('ui.reducedMotion') : state === 'loading' ? tr('ui.loadingWebgl') : state === 'fallback' ? tr('ui.webglUnavailable') : interactive ? tr('ui.dragToRotate') : tr('ui.autoRotate')}</div>}
    </div>
  );
}
