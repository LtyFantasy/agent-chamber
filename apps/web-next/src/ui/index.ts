/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Animus 公共 UI 唯一出口。
 * [代码职责] 汇总基础、表单、反馈、Overlay、动效、图表和场景组件的公共 API。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — 公共组件索引与交互合同。
 * [关键不变量] 页面从本出口复用组件；基础 UI 不依赖 mock store/data；不在页面另造同义组件。
 * [关联代码] src/scenes/UIKit.tsx — 可交互示例；tests/controls.test.tsx、overlay.test.tsx、motion-canvas.test.tsx — 行为门禁。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
export { Icon } from './icons';
export { Logo } from './Logo';
export { Panel, PageHeader, Divider, Kv, Tag, StatusDot } from './primitives';
export type { PageHeaderProps, TagTone } from './primitives';
export { Avatar } from './avatar';
export { Button, IconButton, iconButtonClassName } from './buttons';
export { Field, Input, Textarea, Select, Toggle } from './forms';
export { Tabs, FilterGroup } from './tabs';
export { Loading, Skeleton, EmptyState, ErrorState } from './feedback';
export { Modal, Drawer } from './overlay';
export { ToastProvider, useToast, TOAST_DURATION_MS } from './toast-provider';
export { Counter, Decrypt, useReducedMotion, useAnimationFrame } from './motion';
export { ComparisonChart, type ComparisonChartProps, type ComparisonPoint } from './comparison-chart';
export { Progress, Sparkline, Wave, Ring, Bars } from './charts';
export { SvgTitle } from './svg-title';
export { default as Background } from './Background';
export { default as MeshScene } from './MeshScene';
export { mountMeshScene } from './mesh-adapter';
export type { IconName, AvatarIdentity, StatusKind, PaintProps } from './types';
export type { ButtonProps, ButtonVariant, ButtonSize, IconButtonProps } from './buttons';
export type { FieldProps, InputProps, TextareaProps, SelectProps, ToggleProps } from './forms';
export type { TabsProps, TabItem, FilterGroupProps, FilterItem } from './tabs';
export type { ModalProps } from './overlay';
export type { ToastKind, ChamberToast } from './toast-provider';
export type { CounterProps, DecryptProps } from './motion';
export type { ProgressProps, SparklineProps, WaveProps, RingProps, BarsProps } from './charts';
export type { MeshSceneProps, MeshCallout } from './MeshScene';
export type { MeshAdapterOptions, MeshCleanup, MeshColors } from './mesh-adapter';
