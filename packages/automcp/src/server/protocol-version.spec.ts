/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - 协议协商与应用内容格式独立矩阵
 *
 * [代码职责]
 *   - 验证 initialize 协商、协议解析与显式内容 token 的保守默认
 *
 * [权威文档]
 *   - 主文档: docs/integrations/automcp.md §5.2 — 内容格式与协议协商
 *
 * [关键不变量]
 *   - 协议版本不代表应用消费能力；缺省完整 text、显式 structured、错误可读且不丢数据
 *
 * [关联代码]
 *   - server/protocol-version.ts / server/mcp-server.spec.ts
 *
 * [修改检查]
 *   □ 已读 [权威文档]，确认修改符合设计意图
 *   □ 已核对 [关键不变量] 与 [关联代码] 的影响面
 *   □ 行为、合同、不变量或归属变化时，同步更新文档侧 AGENT-DOC-HOOK
 *   □ 如需修复缺陷，先完成根因分析、影响面评估、风险匹配测试与验证
 * =============================================================================
 */

import {
  ASSUMED_DEFAULT_PROTOCOL_VERSION,
  LATEST_PROTOCOL_VERSION,
  PROTOCOL_VERSION_HEADER,
  STRUCTURED_CONTENT_MIN_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
  negotiateProtocolVersion,
  parseProtocolVersionHeader,
  resolveToolResultMode,
} from './protocol-version';

describe('protocol-version', () => {
  describe('常量', () => {
    it('最高版本 = 受支持列表末项，协议历史元数据保持一致', () => {
      expect(LATEST_PROTOCOL_VERSION).toBe('2025-06-18');
      expect(SUPPORTED_PROTOCOL_VERSIONS[SUPPORTED_PROTOCOL_VERSIONS.length - 1]).toBe(
        LATEST_PROTOCOL_VERSION,
      );
      expect(SUPPORTED_PROTOCOL_VERSIONS).toContain(STRUCTURED_CONTENT_MIN_VERSION);
      expect(PROTOCOL_VERSION_HEADER).toBe('MCP-Protocol-Version');
      /** 此处仅校验协议历史；这些日期不参与内容格式选择。 */
      expect(ASSUMED_DEFAULT_PROTOCOL_VERSION < STRUCTURED_CONTENT_MIN_VERSION).toBe(true);
    });
  });

  describe('negotiateProtocolVersion（initialize 协商）', () => {
    it('受支持版本原样回（逐项）', () => {
      for (const version of SUPPORTED_PROTOCOL_VERSIONS) {
        expect(negotiateProtocolVersion(version)).toBe(version);
      }
    });

    it('2024-11-05 客户端 → 回 2024-11-05（不得硬编码最新版）', () => {
      expect(negotiateProtocolVersion('2024-11-05')).toBe('2024-11-05');
    });

    it('首尾空白 → 去掉后按协商处理', () => {
      expect(negotiateProtocolVersion(' 2025-03-26 ')).toBe('2025-03-26');
    });

    it('本端不认识的新版本 → 回本端最高版本', () => {
      expect(negotiateProtocolVersion('2099-01-01')).toBe(LATEST_PROTOCOL_VERSION);
    });

    it('畸形版本号 → 回本端最高版本', () => {
      expect(negotiateProtocolVersion('2025-6-18')).toBe(LATEST_PROTOCOL_VERSION);
      expect(negotiateProtocolVersion('v1')).toBe(LATEST_PROTOCOL_VERSION);
      expect(negotiateProtocolVersion('')).toBe(LATEST_PROTOCOL_VERSION);
    });

    it('缺失/非字符串 → 回本端最高版本', () => {
      expect(negotiateProtocolVersion(undefined)).toBe(LATEST_PROTOCOL_VERSION);
      expect(negotiateProtocolVersion(null)).toBe(LATEST_PROTOCOL_VERSION);
      expect(negotiateProtocolVersion(20250618)).toBe(LATEST_PROTOCOL_VERSION);
      expect(negotiateProtocolVersion({ version: '2025-06-18' })).toBe(LATEST_PROTOCOL_VERSION);
    });
  });

  describe('parseProtocolVersionHeader', () => {
    it('合法日期串 → 返回去空白后的版本', () => {
      expect(parseProtocolVersionHeader('2024-11-05')).toBe('2024-11-05');
      expect(parseProtocolVersionHeader(' 2025-06-18 ')).toBe('2025-06-18');
    });

    it('缺失/非字符串/畸形 → undefined（按未声明处理）', () => {
      expect(parseProtocolVersionHeader(undefined)).toBeUndefined();
      expect(parseProtocolVersionHeader(['2025-06-18'])).toBeUndefined();
      expect(parseProtocolVersionHeader('2025-06')).toBeUndefined();
      expect(parseProtocolVersionHeader('')).toBeUndefined();
      expect(parseProtocolVersionHeader('latest')).toBeUndefined();
    });
  });

  describe('resolveToolResultMode（显式内容格式，独立于协议）', () => {
    it.each(['structured', 'STRUCTURED', ' StRuCtUrEd '])('完整 token %j → structured', (value) => {
      expect(resolveToolResultMode(value)).toBe('structured');
    });

    it.each([
      undefined,
      null,
      42,
      {},
      ['structured'],
      ['structured', 'structured'],
      '',
      ' ',
      'text',
      ' TEXT ',
      'json',
      'structured,text',
      'structured, structured',
      'text,structured',
      'structured; q=1',
      '2024-11-05',
      '2025-06-18',
      '2099-01-01',
    ])('缺失/无效/协议值 %j → text', (value) => {
      /** HTTP 解析边界接受 unknown，只有明确单 token 才能 opt-in。 */
      expect(resolveToolResultMode(value)).toBe('text');
    });
  });
});
