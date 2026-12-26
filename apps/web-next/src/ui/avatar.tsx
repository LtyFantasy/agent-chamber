/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 头像：有真实图像时展示图像，无 URL 或加载失败时回落到确定性 Human 圆形 / Agent 六边形。
 * [代码职责] 只接收最小身份（id/name/kind/avatarUrl）与尺寸，不发请求、不解析业务来源、不读 store。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md §6 公共组件索引（Avatar 行）与 §7 /ui 可复现示例。
 * [关键不变量] ① `avatarUrl` 是**已解析**的最终地址：站内 API 短链由业务层经 lib/http.ts 的 resolveApiAssetUrl 处理，
 *              本组件不做请求层推断（`/ui` 的本地 specimen 与业务头像因此走同一契约）；
 *            ② 可访问名称只出现在外层 role="img" 上，内部 `<img>` 是 `alt=""` + aria-hidden，读屏不重复播报；
 *            ③ 加载失败按 URL 记账（failedUrl），换 URL 自动重试；失败后必须回到确定性图形，不能留空白；
 *            ④ Human 圆形、Agent 六边形的形态在「图像」与「回退」两条路径保持一致。
 * [关联代码] src/ui/types.ts — AvatarIdentity；src/scenes/entities/sections.tsx — 真实目录消费方；
 *            src/scenes/UIKit.tsx — /ui 可交互示例；tests/ui.test.tsx — URL 渲染与 onError 回退。
 * [修改检查]
 *   □ 是否仍只消费最小身份（没有引入完整 User/Agent 模型）
 *   □ 失败路径是否仍可访问且形态一致
 * =============================================================================
 */
'use client';
import { useUiText } from '../i18n/client';
import { useState } from 'react';
import { cn } from '../utils/cn';
import { avatarFontSize } from './geometry';
import type { AvatarIdentity } from './types';

/** Deterministic FNV-1a over the minimal identity: same actor always draws the same mark. */
function hashIdentity(value: string): number {
  let hash = 2166136261;
  for (const character of value) { hash ^= character.charCodeAt(0); hash = Math.imul(hash, 16777619); }
  return hash >>> 0;
}

/** Agent 图像裁切用的六边形（与回退 SVG 同一轮廓，只是按百分比表达）。 */
const AGENT_HEX_CLIP = 'polygon(50% 5%, 93% 27.5%, 93% 72.5%, 50% 95%, 7% 72.5%, 7% 27.5%)';
const AGENT_HEX_PATH = 'M20 2 36 11v18L20 38 4 29V11L20 2Z';

export interface AvatarProps {
  identity: AvatarIdentity;
  size?: number;
  ring?: boolean;
  className?: string;
}

/**
 * Avatar：有 `avatarUrl` 时展示真实图像，无 URL 或加载失败时回落到确定性图形。
 *
 * - Human 是圆形、Agent 是六边形，两种形态在「真实图像」与「生成回退」之间保持一致；
 * - 可访问名称只出现在外层 role=img 上，内部 `<img>` 用 `alt=""` + `aria-hidden`，
 *   避免读屏把同一个身份读两遍；
 * - 失败按 URL 记账（`failedUrl`），换一张 URL 自动重试，不需要 effect 复位。
 */
export function Avatar({ identity, size = 32, ring = false, className }: AvatarProps) {
  const tr = useUiText();
  const url = identity.avatarUrl?.trim() || null;
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const label = tr('common.actorName', { value: identity.name, value2: identity.kind === 'agent' ? tr('common.agent') : tr('common.human') });

  if (url && failedUrl !== url) {
    if (identity.kind === 'agent') {
      return (
        <span role="img" aria-label={label} className={cn('relative inline-block shrink-0', className)} style={{ width: size, height: size }}>
          <img src={url} alt="" aria-hidden="true" onError={() => setFailedUrl(url)} className="absolute inset-0 h-full w-full object-cover" style={{ clipPath: AGENT_HEX_CLIP }} />
          <svg viewBox="0 0 40 40" className="absolute inset-0 h-full w-full" aria-hidden="true">
            <path d={AGENT_HEX_PATH} fill="none" stroke={ring ? 'var(--color-teal)' : 'var(--color-bracket-strong)'} strokeWidth="1" />
          </svg>
        </span>
      );
    }
    return (
      <span
        role="img"
        aria-label={label}
        className={cn('shrink-0 overflow-hidden rounded-full border bg-paper-raised', ring ? 'border-teal' : 'border-ink/40', className)}
        style={{ width: size, height: size }}
      >
        <img src={url} alt="" aria-hidden="true" onError={() => setFailedUrl(url)} className="h-full w-full object-cover" />
      </span>
    );
  }

  const hash = hashIdentity(identity.id + identity.name);
  if (identity.kind === 'agent') {
    const cells = Array.from({ length: 6 }, (_, index) => (hash >> index) & 1);
    return (
      <svg width={size} height={size} viewBox="0 0 40 40" className={cn('shrink-0', className)} role="img" aria-label={label}>
        <path d={AGENT_HEX_PATH} fill="var(--color-paper-raised)" stroke={ring ? 'var(--color-teal)' : 'var(--color-bracket-strong)'} strokeWidth="1" />
        {cells.map((on, index) => {
          const a1 = Math.PI / 3 * index - Math.PI / 2;
          const a2 = a1 + Math.PI / 3;
          return <path key={index} d={`M20 20 L${20 + 12 * Math.cos(a1)} ${20 + 12 * Math.sin(a1)} L${20 + 12 * Math.cos(a2)} ${20 + 12 * Math.sin(a2)}Z`} fill={on ? 'var(--color-teal)' : 'transparent'} fillOpacity={on ? 0.25 + ((hash >> (index + 8)) & 3) * 0.15 : 0} stroke="var(--color-line2)" strokeWidth=".6" />;
        })}
        <circle cx="20" cy="20" r="1.6" fill="var(--color-ink)" />
      </svg>
    );
  }
  return (
    <div className={cn('shrink-0 rounded-full grid place-items-center border bg-paper-raised relative', ring ? 'border-teal' : 'border-ink/40', className)} style={{ width: size, height: size }} role="img" aria-label={label}>
      <span className="font-display text-ink" style={{ fontSize: avatarFontSize(size) }}>{identity.name.trim().slice(-1) || '?'}</span>
      <span className="absolute inset-1 rounded-full border border-dashed border-line" />
    </div>
  );
}
