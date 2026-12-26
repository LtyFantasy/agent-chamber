'use client';
/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 全页 Animus 碎片连接场与静态降级。
 * [代码职责] 提供 Canvas 环境层；SSR/reduced-motion/失败时使用同主题 SVG。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/web-next-foundation.md — DOM、SVG、Canvas、Three 与字体。
 * [关键不变量] 开放 SVG 连接线必须显式 fill=none；背景不承载业务指标，不拦截页面输入。
 * [关键不变量] themeRevision 只失效 resolver 缓存；不得重建 Canvas 或重启 RAF。
 * [关联代码] scenes/login/LoginSpaceScene.tsx — Login 空间组合；tests/motion-canvas.test.tsx — 静态填充与 RAF 治理。
 * [持久踩坑] SVG-OPEN-PATH-FILL：开放 path 默认 fill=black 会形成巨大暗色闭合面，线组必须 fill=none。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { useUiText } from '../i18n/client';
import { useEffect, useRef, useState } from 'react';
import { TOKENS } from '../theme/tokens';
import { createPaintResolver, type PaintResolver } from '../theme/resolve';
import { useTheme } from '../theme/ThemeProvider';
import { useReducedMotion } from './motion';

function seededRandom(seed: number): () => number {
  let value = seed >>> 0;
  return () => { value = (value * 1664525 + 1013904223) >>> 0; return value / 4294967296; };
}

/** Static same-theme geometry remains visible before/without Canvas and on context failure. */
function BackgroundFallback() {
  const tr = useUiText();
  return (
    <svg className="absolute inset-0 w-full h-full" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice" role="img" aria-label={tr('ui.staticBackground')}>
      <path d="M140 160 410 90 350 350Z" fill="var(--color-teal-wash)" stroke="var(--color-grid)" />
      <path d="M1040 120 1320 260 1120 430Z" fill="var(--color-track)" stroke="var(--color-grid)" />
      <path d="M650 580 900 470 980 760Z" fill="var(--color-teal-wash)" stroke="var(--color-grid)" />
      <g fill="none" stroke="var(--color-grid)"><path d="M80 600 340 480 570 590 820 410 1100 520 1360 370" /><path d="M200 260 460 420 760 220 1060 340" /></g>
      <g fill="var(--color-mute)">{[[80, 600], [340, 480], [570, 590], [820, 410], [1100, 520], [1360, 370], [200, 260], [460, 420], [760, 220], [1060, 340]].map(([x, y]) => <rect key={`${x}-${y}`} x={x - 2} y={y - 2} width="4" height="4" />)}</g>
    </svg>
  );
}

/** Full-screen drifting shards/plexus with DPR limits, deterministic seed and full cleanup. */
export default function Background() {
  const ref = useRef<HTMLCanvasElement>(null);
  const paintRef = useRef<PaintResolver | null>(null);
  const [failed, setFailed] = useState(false);
  const reduced = useReducedMotion();
  const { themeRevision } = useTheme();
  useEffect(() => { paintRef.current?.invalidate(); }, [themeRevision]);
  useEffect(() => {
    if (reduced) return;
    const canvas = ref.current;
    if (!canvas) return;
    let context: CanvasRenderingContext2D | null = null;
    try { context = canvas.getContext('2d'); } catch { setFailed(true); return; }
    if (!context) { setFailed(true); return; }
    const ctx = context;
    const paint = createPaintResolver();
    paintRef.current = paint;
    let width = 0;
    let height = 0;
    let raf = 0;
    const mobile = window.innerWidth < 768;
    const dpr = Math.min(mobile ? 1.5 : 2, window.devicePixelRatio || 1);
    const mouse = { x: -999, y: -999, tx: 0, ty: 0 };
    const random = seededRandom(42);
    const shards = Array.from({ length: mobile ? 7 : 14 }, () => ({ x: random() * window.innerWidth, y: random() * window.innerHeight, r: 60 + random() * 220, a: random() * Math.PI * 2, va: (random() - 0.5) * 0.0006, vx: (random() - 0.5) * 0.08, vy: (random() - 0.5) * 0.06, z: 0.2 + random() * 0.8, teal: random() < 0.18 }));
    const points = Array.from({ length: mobile ? 32 : 70 }, () => ({ x: random() * window.innerWidth, y: random() * window.innerHeight, vx: (random() - 0.5) * 0.15, vy: (random() - 0.5) * 0.15 }));
    const resize = () => {
      width = window.innerWidth;
      height = window.innerHeight;
      canvas.width = Math.round(width * dpr);
      canvas.height = Math.round(height * dpr);
      canvas.style.width = `${width}px`;
      canvas.style.height = `${height}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    const move = (event: MouseEvent) => { mouse.x = event.clientX; mouse.y = event.clientY; };
    const lost = (event: Event) => { event.preventDefault(); setFailed(true); cancelAnimationFrame(raf); };
    const draw = (time: number) => {
      ctx.clearRect(0, 0, width, height);
      const glow = ctx.createRadialGradient(width * 0.55, height * 0.45, 0, width * 0.55, height * 0.45, Math.max(width, height) * 0.7);
      glow.addColorStop(0, paint(TOKENS.backgroundGlow, 0.9));
      glow.addColorStop(1, paint(TOKENS.vignette, 0));
      ctx.fillStyle = glow;
      ctx.fillRect(0, 0, width, height);
      mouse.tx += ((mouse.x - width / 2) / width - mouse.tx) * 0.04;
      mouse.ty += ((mouse.y - height / 2) / height - mouse.ty) * 0.04;
      for (const shard of shards) {
        shard.x += shard.vx; shard.y += shard.vy; shard.a += shard.va;
        if (shard.x < -300) shard.x = width + 300;
        if (shard.x > width + 300) shard.x = -300;
        if (shard.y < -300) shard.y = height + 300;
        if (shard.y > height + 300) shard.y = -300;
        const ox = shard.x - mouse.tx * 40 * shard.z;
        const oy = shard.y - mouse.ty * 40 * shard.z;
        ctx.beginPath();
        for (let index = 0; index < 3; index += 1) {
          const angle = shard.a + index * 2.094 + (index === 1 ? 0.4 : 0);
          const radius = shard.r * (index === 2 ? 0.7 : 1);
          const x = ox + Math.cos(angle) * radius;
          const y = oy + Math.sin(angle) * radius;
          if (index) ctx.lineTo(x, y); else ctx.moveTo(x, y);
        }
        ctx.closePath();
        const gradient = ctx.createLinearGradient(ox - shard.r, oy - shard.r, ox + shard.r, oy + shard.r);
        gradient.addColorStop(0, paint(shard.teal ? TOKENS.teal : TOKENS.ink, shard.teal ? 0.05 : 0.025));
        gradient.addColorStop(1, paint(TOKENS.backgroundGlow, 0));
        ctx.fillStyle = gradient; ctx.fill();
        ctx.strokeStyle = paint(TOKENS.ink, 0.035); ctx.lineWidth = 1; ctx.stroke();
      }
      for (const point of points) {
        point.x += point.vx; point.y += point.vy;
        if (point.x < 0 || point.x > width) point.vx *= -1;
        if (point.y < 0 || point.y > height) point.vy *= -1;
        const dx = point.x - mouse.x; const dy = point.y - mouse.y; const distance = Math.hypot(dx, dy);
        if (distance > 0 && distance < 140) { point.x += dx / distance * 0.6; point.y += dy / distance * 0.6; }
      }
      points.forEach((point, index) => {
        for (let other = index + 1; other < points.length; other += 1) {
          const target = points[other];
          const distance = Math.hypot(point.x - target.x, point.y - target.y);
          if (distance < 130) {
            const midpointDistance = Math.hypot((point.x + target.x) / 2 - mouse.x, (point.y + target.y) / 2 - mouse.y);
            const near = midpointDistance < 220 ? 1 - midpointDistance / 220 : 0;
            ctx.strokeStyle = paint(near > 0 ? TOKENS.teal : TOKENS.ink, near > 0 ? (1 - distance / 130) * 0.35 * near + 0.03 : (1 - distance / 130) * 0.06);
            ctx.beginPath(); ctx.moveTo(point.x, point.y); ctx.lineTo(target.x, target.y); ctx.stroke();
          }
        }
        ctx.fillStyle = paint(TOKENS.ink, 0.18);
        ctx.fillRect(point.x - 0.75, point.y - 0.75, 1.5, 1.5);
      });
      if (mouse.x > 0) { ctx.strokeStyle = paint(TOKENS.teal, 0.25); ctx.beginPath(); ctx.arc(mouse.x, mouse.y, 18 + Math.sin(time / 300) * 2, 0, Math.PI * 2); ctx.stroke(); }
      if (!document.hidden) raf = requestAnimationFrame(draw);
    };
    const visibility = () => { cancelAnimationFrame(raf); if (!document.hidden) raf = requestAnimationFrame(draw); };
    resize();
    window.addEventListener('resize', resize);
    window.addEventListener('mousemove', move);
    document.addEventListener('visibilitychange', visibility);
    canvas.addEventListener('contextlost', lost);
    raf = requestAnimationFrame(draw);
    return () => { paintRef.current = null; cancelAnimationFrame(raf); window.removeEventListener('resize', resize); window.removeEventListener('mousemove', move); document.removeEventListener('visibilitychange', visibility); canvas.removeEventListener('contextlost', lost); };
  }, [reduced]);
  return <div className="fixed inset-0 pointer-events-none z-0" aria-hidden="false"><BackgroundFallback /><canvas ref={ref} className={failed || reduced ? 'hidden' : 'absolute inset-0'} aria-hidden="true" /></div>;
}
