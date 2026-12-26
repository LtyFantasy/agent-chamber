'use client';

/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 页面级「返回上一层级」箭头：详情页 Header 的统一导航入口。
 * [代码职责] 只渲染一个带可访问名称的方形返回链接；目标由调用方按层级决定。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — 页面 Header 约定。
 * [关键不变量] ① 始终提供 aria-label 与 title，图标本身不承担语义；② 尺寸 44px（窄屏）/32px（sm 起）；
 *            ③ 返回语义 = 上一层，不是浏览器历史；目标层级由页面计算。
 * [关联代码] DocSpaceScene.tsx、BoardScene.tsx、TopicRoom.tsx、ExperienceDetailScene.tsx、MemoryDetailScene.tsx。
 * [修改检查]
 *   □ 新增详情页时优先复用本组件，不再手写返回链接样式
 *   □ 返回目标仍指向层级父节点，不退化成 history.back()
 * =============================================================================
 */

import Link from 'next/link';
import { cn } from '../utils/cn';
import { Icon } from '../ui';

export interface PageBackProps {
  /** 上一层级的站内地址。 */
  href: string;
  /** 可访问名称，例如「返回空间」；同时作为 title。 */
  label: string;
  className?: string;
}

/** Square navigation control used by every page that has a parent level. */
export function PageBack({ href, label, className }: PageBackProps) {
  return (
    <Link
      href={href}
      aria-label={label}
      title={label}
      prefetch={false}
      className={cn(
        'grid size-11 shrink-0 place-items-center border border-line2 bg-input text-ink2 transition-colors hover:border-teal hover:text-teal-d sm:size-8',
        className,
      )}
    >
      <Icon name="back" size={16} />
    </Link>
  );
}
