'use client';
/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Login 的全屏 Animus 记忆空间。
 * [代码职责] 组合全屏碎片连接场、四个形态互不相同的 Three 重建体与非交互轨道标尺。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Login：真实认证与空间接入。
 * [关键不变量] 场景只做装饰，不拦截表单输入；四种形态各自持有几何，禁止 clone 同一剪影；无 WebGL/reduced-motion 保留同主题的四种静态剪影。
 * [关联代码] ui/mesh-adapter.ts — Three 生命周期与四形态构建；ui/Background.tsx — 全屏碎片连接场。
 * [修改检查]
 *   □ 已读权威文档，确认修改符合设计意图
 *   □ 已核对关键不变量与关联代码的影响面
 *   □ 行为、合同、不变量或归属变化时，同步文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */
import { useUiText } from '../../i18n/client';
import { Background, Logo, MeshScene } from '../../ui';
import { LoginOrbit } from './LoginSuccess';

/** Full-viewport visual field; all semantic login content lives in the DOM above it. */
export default function LoginSpaceScene({ celebrate = false }: { celebrate?: boolean }) {
  const tr = useUiText();
  return (
    <div className="fixed inset-0 overflow-hidden" aria-hidden="true" data-scene="animus-memory-space">
      <div className="login-ambient absolute inset-0"><Background /></div>
      {celebrate && <LoginOrbit />}
      <MeshScene seed={7} stretch={2.6} detail={1} layout="satellites" interactive={false} showStatus={false} className="absolute inset-0 min-h-0 opacity-90" label={tr('login.background')} />

      {celebrate && <>
        <div data-login-static-mark="" className="absolute text-ink [&_svg]:size-full [&_span]:size-full">
          <Logo size={120} />
        </div>
        <LoginOrbit front />
      </>}

      <div className="login-ambient">
        <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox="0 0 1440 900" preserveAspectRatio="xMidYMid slice">
          <g fill="none" stroke="var(--color-guide)" strokeWidth="1">
            <circle cx="720" cy="450" r="310" strokeDasharray="2 9" />
            <g className="login-orbit">
              <path d="M720 112 A338 338 0 0 1 1031 340" />
              <path d="M720 788 A338 338 0 0 1 409 560" />
            </g>
            <g className="login-orbit-reverse" stroke="var(--color-teal)" strokeOpacity=".45">
              <path d="M476 274 A282 282 0 0 1 582 190" />
              <path d="M964 626 A282 282 0 0 1 858 710" />
            </g>
            <path d="M720 91v18M711 100h18M720 791v18M711 800h18M361 450h18M370 441v18M1061 450h18M1070 441v18" />
          </g>
          <g fill="var(--color-teal)">
            <rect x="474" y="272" width="5" height="5" />
            <rect x="961" y="623" width="5" height="5" />
          </g>
        </svg>

        <div className="absolute left-8 top-1/2 hidden -translate-y-1/2 xl:block">
          <div className="label text-step-9 text-mute [writing-mode:vertical-rl]">MEMORY RECONSTRUCTION</div>
          <div className="ml-3 mt-5 h-24 w-px bg-line2" />
        </div>
        <div className="absolute right-8 top-1/2 hidden -translate-y-1/2 text-right xl:block">
          <div className="label text-step-9 text-mute [writing-mode:vertical-rl]">HUMAN · AGENT · SHARED MEMORY</div>
          <div className="mr-3 mt-5 ml-auto h-24 w-px bg-line2" />
        </div>
        <div className="absolute bottom-20 left-1/2 hidden -translate-x-1/2 items-center gap-3 md:flex">
          <span className="h-px w-10 bg-teal" />
          <span className="label text-step-9 text-mute">AGENT CHAMBER</span>
          <span className="h-px w-10 bg-teal" />
        </div>
      </div>
    </div>
  );
}
