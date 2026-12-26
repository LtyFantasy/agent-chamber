/**
 * =============================================================================
 * AGENT-CODE-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念] 不可信 JSON 载荷的字段级校验原语（非空字符串 / 非负整数 / 可空 ISO 时间 / 字符串数组）。
 * [代码职责] 只提供带字段定位的取值与失败出口；不理解任何业务实体，也不补默认值。
 * [权威文档] DocSpace Agent Chamber / docs/frontend/frontend-architecture.md — Web Next Entities §1 数据层分层与归属；
 *           apps/web-next/src/lib/http.ts 是 `invalid-response` 的唯一错误类型来源。
 * [关键不变量] ① 缺字段/类型不符一律 `HttpError('invalid-response')`，绝不回落默认值把缺失伪装成空；
 *            ② 失败说明必须能定位到 `items[3].role` 这样的具体位置；
 *            ③ 空字符串是「没有值」而不是「值为空」：字符串字段要求非空，可空字段把空串归一成 null。
 * [关联代码] src/lib/admin-users-api.ts、src/lib/entities-api.ts — 两个消费方；
 *            tests/admin-users-api.test.ts、tests/entities-api.test.ts — 字段矩阵。
 * [修改检查]
 *   □ 新增原语是否仍拒绝缺失而不是补默认值
 *   □ 是否仍只在 HttpError 里产生 invalid-response（没有第二套错误类型）
 * =============================================================================
 */
import { uiText } from '../i18n/format';
import { HttpError, isRecord } from './http';

/** 载荷不可信的统一出口；`subject` 是业务对象名（如「用户」「实体目录」），用于定位来源。 */
function invalidPayload(subject: string, detail: string): HttpError {
  return new HttpError('invalid-response', uiText('api.untrustedResponse', { value: subject, value2: detail }));
}

/** 一组绑定到同一业务对象的字段校验器；`path` 用于把失败定位到具体条目字段。 */
export interface PayloadFields {
  invalid(detail: string): HttpError;
  /** 非空字符串；空串无法区分「没有」与「空」，一律视为契约漂移。 */
  string(raw: Record<string, unknown>, key: string, path?: string): string;
  /** 可空字符串；null/undefined/空串归一成 null，其余必须是字符串。 */
  nullableString(raw: Record<string, unknown>, key: string, path?: string): string | null;
  /** 非负整数；计数与页码出现负数或小数说明契约漂移，在边界处显式失败。 */
  count(raw: Record<string, unknown>, key: string, path?: string): number;
  /** 可空 ISO 时间；`undefined`（getter 无兜底）与 `null`（从未发生）都归一成 null，字符串必须可解析。 */
  nullableIso(raw: Record<string, unknown>, key: string, path?: string): string | null;
  /** 布尔字段；分页信封的 hasNext/hasPrev 必须是真布尔，不接受 0/1。 */
  boolean(raw: Record<string, unknown>, key: string, path?: string): boolean;
  /** 字符串数组；元素必须是非空字符串（不静默丢弃脏元素）。 */
  stringArray(raw: Record<string, unknown>, key: string, path?: string): string[];
}

/** 绑定业务对象的校验器工厂；调用方只写一次 subject，各字段共用同一错误前缀。 */
export function fieldsFor(subject: () => string): PayloadFields {
  const invalid = (detail: string) => invalidPayload(subject(), detail);
  return {
    invalid,
    string(raw, key, path = key) {
      const value = raw[key];
      if (typeof value !== 'string' || !value) throw invalid(uiText('common.expectedText', { value: path }));
      return value;
    },
    nullableString(raw, key, path = key) {
      const value = raw[key];
      if (value === null || value === undefined || value === '') return null;
      if (typeof value !== 'string') throw invalid(uiText('api.expectedOptionalString', { value: path }));
      return value;
    },
    count(raw, key, path = key) {
      const value = raw[key];
      if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
        throw invalid(uiText('common.expectedCount', { value: path }));
      }
      return value;
    },
    nullableIso(raw, key, path = key) {
      const value = raw[key];
      if (value === null || value === undefined) return null;
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        throw invalid(uiText('api.expectedOptionalTime', { value: path }));
      }
      return value;
    },
    boolean(raw, key, path = key) {
      const value = raw[key];
      if (typeof value !== 'boolean') throw invalid(uiText('common.expectedBoolean', { value: path }));
      return value;
    },
    stringArray(raw, key, path = key) {
      const value = raw[key];
      if (!Array.isArray(value)) throw invalid(uiText('common.expectedArray', { value: path }));
      return value.map((item, index) => {
        if (typeof item !== 'string' || !item) throw invalid(uiText('common.invalidListString', { value: path, value2: index }));
        return item;
      });
    },
  };
}

/** 载荷根必须是普通对象；数组与 null 都不是合法信封。 */
export function requireRecord(value: unknown, subject: string, label = uiText('api.payload')): Record<string, unknown> {
  if (!isRecord(value)) throw invalidPayload(subject, uiText('api.notObject', { value: label }));
  return value;
}
