/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] Agent 交接框：创建 Agent 或新建 API Key 后，唯一一次展示明文与接入信息的对话框。
 * [代码职责] 只渲染 handoff 数据并提供两种复制（仅 Key / 交接全文）；不复用场景状态、不发请求。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings：Agent 接入 §3。
 * [关键不变量]
 *   ① 明文只在本组件存活期内显示：`handoff` 置 null 即彻底丢弃，组件不缓存、不写 storage；
 *   ② 「交接全文」= 端点 + 明文 + Skill 命令的自举文本，必须与页面上展示的内容逐项一致；
 *   ③ 关闭只能通过 onClose，组件自身不保留"已读"状态——否则会出现"看起来还能再取"的假象。
 * [关联代码] src/lib/agent-connect-api.ts — agentHandoffText / skillInstallCommand；
 *            src/lib/use-connect-endpoints.ts — 端点来源；
 *            src/scenes/entities/EntitiesScene.tsx、src/scenes/settings/SettingsConnect.tsx — 两个触发方。
 * =============================================================================
 */
'use client';

import { useUiText } from '../i18n/client';
import { Divider, Kv, Modal } from '../ui';
import { Button, useToast } from '../ui';
import {
  agentHandoffText,
  skillInstallCommand,
  type ConnectEndpoints,
} from '../lib/agent-connect-api';

/** 一次交接所需的最小数据：谁的钥匙、钥匙是什么。其余信息由端点推导得到。 */
export interface AgentHandoff {
  agentName: string;
  apiKey: string;
}

export interface AgentHandoffModalProps {
  /** null = 关闭；非 null 时以它为唯一数据源渲染。 */
  handoff: AgentHandoff | null;
  endpoints: ConnectEndpoints;
  onClose: () => void;
}

export default function AgentHandoffModal({ handoff, endpoints, onClose }: AgentHandoffModalProps) {
  const tr = useUiText();
  const { toast } = useToast();

  async function copy(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      toast(tr('common.copiedValue', { value: label }));
    } catch {
      toast(tr('common.clipboardDenied'), 'error');
    }
  }

  return (
    <Modal open={handoff !== null} onClose={onClose} title={tr('components.handoff')}>
      {handoff && (
        <>
          <div className="border border-teal/50 bg-teal/5 px-3 py-3">
            <div className="label text-step-9 text-teal-d">{tr('components.shownOnce')}</div>
            <p className="mt-1.5 text-body-small text-ink2">
              {tr('components.keyWarning', { value: handoff.agentName })}
            </p>
          </div>

          <div className="mt-4 flex flex-wrap gap-2">
            <Button variant="primary" size="sm" onClick={() => void copy(handoff.apiKey, 'API Key')}>
              {tr('components.copyKey')}
            </Button>
            <Button
              variant="line"
              size="sm"
              onClick={() => void copy(agentHandoffText(handoff.agentName, handoff.apiKey, endpoints), tr('components.setupText'))}
            >
              {tr('components.copySetup')}
            </Button>
          </div>
          <p className="mt-2 text-step-11 text-mute">
            {tr('components.setupHelp')}
          </p>

          <Divider className="my-4" />

          <div className="label text-step-9 text-mute-strong">{tr('common.apiKey')}</div>
          <p className="mt-1 mono text-step-11 text-ink break-all">{handoff.apiKey}</p>

          <div className="mt-4 label text-step-9 text-mute-strong">{tr('components.endpoints')}</div>
          <div className="mt-1">
            <Kv k="MCP" v={endpoints.mcp} />
            <Kv k="MCP-FULL" v={endpoints.mcpFull} />
            <Kv k="REST" v={endpoints.apiBase} />
          </div>

          <div className="mt-4 label text-step-9 text-mute-strong">{tr('components.installSkill')}</div>
          <pre className="mt-1 border border-line bg-paper-raised/50 px-3 py-2 mono text-step-11 text-ink2 whitespace-pre-wrap break-all">
            {skillInstallCommand(endpoints)}
          </pre>

          <p className="mt-4 text-step-11 text-mute">
            {tr('components.pasteToAgent')}
          </p>
        </>
      )}
    </Modal>
  );
}
