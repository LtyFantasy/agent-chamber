/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 记忆星图：把 Hument MemoryBrowser 作为「观测台视口」嵌进 Chamber Memory 页。
 * [代码职责] 动态客户端装载；按当前主题解析星图调色板；
 *            提供加载/失败/无权限/无引擎的确定状态，项目切换整片星空重建。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md
 *           「Web Next Memory：Hument 星图嵌入」；Hument web/README.md 接线示例。
 * [关键不变量] 组件只在客户端加载（ssr:false），服务端不执行 vendor 运行时；
 *            vendor 自带 Shadow DOM 隔离（其样式表的 html/body/#root 规则不会泄漏到站点），
 *            因此这里不再套第二层 Shadow DOM，也不要移除组件自带的隔离；
 *            调色板只从 theme tokens 解析（style-guard 禁止 hex），星图始终是深空视口；
 *            assetBase 恒为 /hument-workbench/assets/（脚本同步的 Orbitron 与纹理）。
 * [关联代码] src/scenes/memory/hument-source.ts；src/lib/memory-graph-api.ts；
 *           Hument 发行包 scripts/sync-chamber.mjs；src/scenes/memory/MemoryWorkbench.tsx。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 移除/绕过 Shadow DOM 前先验证 vendor 样式的全局副作用
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 * =============================================================================
 */
'use client';

import { uiText } from '../../i18n/format';
import { useUiText } from '../../i18n/client';
import dynamic from 'next/dynamic';
import { Component, useEffect, useMemo, useState, type ErrorInfo, type ReactNode } from 'react';
import type { MemoryBrowserDataSource, ThemePalette } from '@hument/memory-browser';
import { useAuth } from '../../components/auth/AuthProvider';
import type { MemoryProject } from '../../lib/memory-api';
import { resolveColor } from '../../theme/resolve';
import { TOKENS } from '../../theme/tokens';
import { useTheme } from '../../theme/ThemeProvider';
import { EmptyState, ErrorState, Loading } from '../../ui';
import { createHumentSource } from './hument-source';

/** 与 Hument 发行包同步的 public/hument-workbench/assets 目录对应。 */
const HUMENT_ASSET_BASE = '/hument-workbench/assets/';
const STAR_MAP_HEIGHT = 'min(76vh, 860px)';

const HumentBrowser = dynamic(
  () => import('@hument/memory-browser').then((module) => module.MemoryBrowser),
  { ssr: false, loading: () => <StarMapLoading /> },
);

function StarMapLoading() {
  const tr = useUiText();
  return <div className="grid h-full place-items-center"><Loading label={tr('memory.loadingGraph')} /></div>;
}

/** rgba 解析结果转成 Hument 需要的空格分隔 RGB 通道（用于 rgb(var(--c-line) / alpha)）。 */
function rgbChannels(paint: string): string {
  const match = paint.match(/rgba?\(([^)]+)\)/i);
  if (!match) throw new Error(uiText('memory.unreadableThemeColor', { value: paint }));
  const [red, green, blue] = match[1].split(',').map((part) => Number(part.trim()));
  if (![red, green, blue].every((channel) => Number.isFinite(channel))) {
    throw new Error(uiText('memory.unreadableColorChannel', { value: paint }));
  }
  return `${Math.round(red)} ${Math.round(green)} ${Math.round(blue)}`;
}

/** 取颜色色相（0–360），用于把星云云气绑定到当前主题的强调色。 */
function hueOf(paint: string): number {
  const match = paint.match(/rgba?\(([^)]+)\)/i);
  if (!match) throw new Error(uiText('memory.unreadableThemeColor', { value: paint }));
  const [red, green, blue] = match[1].split(',').map((part) => Number(part.trim()) / 255);
  const max = Math.max(red, green, blue);
  const min = Math.min(red, green, blue);
  const delta = max - min;
  if (delta === 0) return 0;
  const raw = max === red ? ((green - blue) / delta) % 6 : max === green ? (blue - red) / delta + 2 : (red - green) / delta + 4;
  return Math.round(((raw * 60) % 360 + 360) % 360);
}

/**
 * 星图调色板：深空基底取观测台 tokens，强调色取当前主题的 teal/violet/amber。
 * 解析失败返回 null，让组件回落到 Hument 内置主题而不是整页报错。
 */
function resolveStarMapPalette(): ThemePalette | null {
  try {
    const accent = resolveColor(TOKENS.teal);
    const secondary = resolveColor(TOKENS.violet);
    const tertiary = resolveColor(TOKENS.amber);
    const rose = resolveColor(TOKENS.rose);
    const accentHue = hueOf(accent);
    const secondaryHue = hueOf(secondary);
    return {
      void: resolveColor(TOKENS.observatoryVoid),
      panel: rgbChannels(resolveColor(TOKENS.observatoryPanel)),
      ink: resolveColor(TOKENS.observatoryInk),
      dim: resolveColor(TOKENS.observatoryDim),
      dust: resolveColor(TOKENS.observatoryDust),
      line: rgbChannels(accent),
      a1: accent,
      a2: secondary,
      a3: tertiary,
      // 云气色相跟着主题走：否则默认青/粉星云会在暖色主题里显得像另一套配色。
      nebula: [
        { h: accentHue, s: 58, l: 62, a: 0.18 },
        { h: hueOf(tertiary), s: 62, l: 60, a: 0.1 },
        { h: secondaryHue, s: 55, l: 58, a: 0.08 },
      ],
      // Hument 的星核/粒子高光读 hues.ghost/deep/neural/quantum；不传就会落在它内置主题的固定色相。
      // 组色不走 hues（未分组固定 215，已知组按 id 查或哈希回退），这里只负责场景环境色与预留的组名色相。
      hues: {
        ghost: accentHue,
        deep: accentHue,
        neural: secondaryHue,
        quantum: (secondaryHue + 50) % 360,
        bio: (accentHue + 120) % 360,
        orbit: hueOf(tertiary),
        chrono: hueOf(rose),
      },
    };
  } catch {
    return null;
  }
}

interface BoundaryState { error: Error | null }
class StarMapBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null };
  static getDerivedStateFromError(error: Error): BoundaryState { return { error }; }
  componentDidCatch(error: Error, info: ErrorInfo) {
    // 星图是可选视图：把错误留在本视口，页面其余部分继续工作。
    console.error(uiText('memory.starMapFailed'), error, info.componentStack);
  }
  render() {
    if (!this.state.error) return this.props.children;
    return <div className="grid h-full place-items-center p-6"><ErrorState
      title={uiText('memory.graphRenderFailed')}
      description={this.state.error.message || uiText('memory.graphBrowserUnsupported')}
      onRetry={() => this.setState({ error: null })}
    /></div>;
  }
}

/** 无权限/无引擎时给出可执行解释，而不是空白画布。 */
function StarMapUnavailable({ project }: { project: MemoryProject }) {
  const tr = useUiText();
  const reason = !project.canReadContent
    ? tr('memory.graphAccessRestricted')
    : project.engine === 'none'
      ? tr('memory.localGraphUnavailable')
      : tr('memory.engineUnavailableReason', { value: project.engineAvailability.reason ? tr('common.colon') + project.engineAvailability.reason : tr('common.period') });
  return <EmptyState title={tr('memory.graphUnavailable')} description={reason} />;
}

export default function MemoryStarMap({ project }: { project: MemoryProject }) {
  const tr = useUiText();
  const { getAccessToken, refreshAccessToken } = useAuth();
  const { themeRevision } = useTheme();
  const [palette, setPalette] = useState<ThemePalette | null>(null);
  const access = useMemo(() => ({ getAccessToken, refreshAccessToken }), [getAccessToken, refreshAccessToken]);
  const source: MemoryBrowserDataSource = useMemo(() => createHumentSource(access), [access]);

  useEffect(() => {
    // ThemeProvider 先写 data-theme，再 bump revision；下一帧读 computed style 才能拿到新主题。
    const frame = requestAnimationFrame(() => setPalette(resolveStarMapPalette()));
    return () => cancelAnimationFrame(frame);
  }, [themeRevision]);

  if (!project.canReadContent || project.engine === 'none' || !project.engineAvailability.available) {
    return <StarMapUnavailable project={project} />;
  }

  // vendor 组件自己在内部 div 上 attachShadow 并注入样式，外部不需要再套一层 Shadow DOM。
  return <section aria-label={tr('memory.graphTitle', { value: project.name })} className="relative overflow-hidden border border-line">
    <div
      data-testid="memory-star-map-host"
      style={{ height: STAR_MAP_HEIGHT, minHeight: '30rem', background: 'var(--color-observatory-void)' }}
    >
      <StarMapBoundary key={project.id}>
        <HumentBrowser
          projectId={project.id}
          theme={palette ?? undefined}
          source={source}
          assetBase={HUMENT_ASSET_BASE}
        />
      </StarMapBoundary>
    </div>
  </section>;
}
