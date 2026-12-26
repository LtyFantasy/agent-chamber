import type { DashboardMessageTrend, MessageTrendWindow } from '@agent-chamber/shared';
import { httpRequest } from './http';
import { fieldsFor, requireRecord } from './payload-fields';

const fields = fieldsFor('话题发言趋势');

function timestamp(row: Record<string, unknown>, key: string): string {
  const value = fields.nullableIso(row, key);
  if (!value) throw fields.invalid(`缺少日期 ${key}`);
  return value;
}

/** 每一个零都是后端显式提供的桶；漏桶、重复桶和其他查询的结果均不可画成有效趋势。 */
export function parseMessageTrend(
  value: unknown,
  window: MessageTrendWindow,
  offset: number,
): DashboardMessageTrend {
  const row = requireRecord(value, '话题发言趋势');
  const size = window === '7d' ? 7 : 24;
  const step = window === '7d' ? 86_400_000 : 3_600_000;
  const from = timestamp(row, 'from');
  const to = timestamp(row, 'to');
  const asOf = timestamp(row, 'asOf');
  const startMs = Date.parse(from);
  if (
    row.window !== window ||
    row.offset !== offset ||
    !Array.isArray(row.buckets) ||
    row.buckets.length !== size ||
    startMs % step !== 0 ||
    Date.parse(to) - startMs !== size * step
  ) {
    throw fields.invalid('窗口或桶数与请求不符');
  }
  const buckets = row.buckets.map((item, index) => {
    const bucket = requireRecord(item, '话题发言趋势', `buckets[${index}]`);
    const start = timestamp(bucket, 'start');
    if (Date.parse(start) !== startMs + step * index)
      throw fields.invalid(`buckets[${index}] 日期不连续`);
    return { start, human: fields.count(bucket, 'human'), agent: fields.count(bucket, 'agent') };
  });
  return {
    window,
    offset,
    from,
    to,
    asOf,
    mixedTopicCount: fields.count(row, 'mixedTopicCount'),
    buckets,
  };
}

export async function fetchMessageTrend(
  window: MessageTrendWindow,
  offset: number,
  accessToken: string,
  signal: AbortSignal,
) {
  const path = `/dashboard/message-trend?window=${window}&offset=${offset}`;
  return parseMessageTrend(
    await httpRequest({ method: 'GET', path, accessToken, signal }),
    window,
    offset,
  );
}
