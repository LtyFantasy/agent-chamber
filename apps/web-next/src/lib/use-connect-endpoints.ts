/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 接入端点（MCP / REST / install-skill.sh）在客户端的唯一取数出口。
 * [代码职责] 把 API_ROOT 与浏览器 origin 合成 ConnectEndpoints；只在 origin 就绪后补全绝对地址。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Settings：Agent 接入 §2。
 * [关键不变量] SSR 首帧不得读 window：origin 为 null 时返回相对路径形态（`/mcp`），
 *            就绪后一次替换为绝对地址；调用方不得自行拼 origin，否则两处口径会漂。
 * [关联代码] src/lib/agent-connect-api.ts — connectEndpoints 纯函数；
 *            src/components/AgentHandoffModal.tsx、src/scenes/settings/SettingsConnect.tsx — 消费方。
 * =============================================================================
 */
'use client';

import { useEffect, useMemo, useState } from 'react';
import { connectEndpoints, type ConnectEndpoints } from './agent-connect-api';
import { API_ROOT } from './http';

/**
 * 当前部署的接入端点。
 *
 * @returns `serverBase` 在 SSR 首帧为空串，此时各地址是相对路径形态。
 */
export function useConnectEndpoints(): ConnectEndpoints {
  const [origin, setOrigin] = useState<string | null>(null);
  useEffect(() => setOrigin(window.location.origin), []);
  return useMemo(() => connectEndpoints(API_ROOT, origin), [origin]);
}
