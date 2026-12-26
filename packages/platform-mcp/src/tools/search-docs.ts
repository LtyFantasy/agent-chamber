/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [设计文档]
 *   - 主文档: plan §5 W5 (search_docs 契约)
 *   - 补充: docs/api-definition.md §16.10（搜索信封 + hintFormat v1/v2）、
 *     docs/integrations/platform-mcp.md §2.11（工具参数契约）、plan §4.5
 *     (双路检索 + snippet), plan §1.1-13 (position 定位), plan §4-C3
 *     (意图融合检索：boosts 可解释性透出)
 *
 * [踩坑索引]
 *   - HINTFORMAT-LOCAL-ONLY(hint 迁移): `hintFormat` 是 MCP 本地投影参数，**绝不能**塞进
 *     REST params——旧服务端 whitelist 会 400。v2 只在同码已进 hints[] 时删 legacy；
 *     zero_hit 可无损合成，weak/positional 缺结构化字段一律 fail-open。
 *
 * [铁律关联] #9(代理层透传) #11(注释强制)
 *
 * [详细踩坑]（最多 5 条最近/最严重的，LRU 淘汰）
 *   -
 *
 * [修改检查]（固定模板，不逐文件定制）
 *   □ 已读 [设计文档] 确认修改符合设计意图
 *   □ 如果设计文档已过时，同步更新文档（铁律 #11）
 *   □ 如需修复 bug，先执行完整的根因分析流程（影响面评估 → 测试覆盖 → 验证）
 * =============================================================================
 */

import type { CustomTool, CustomToolContext, ToolCallResult } from '@agent-chamber/automcp';
import { PlatformApiClient } from '../platform-client';
import { handlePlatformError } from './get-my-briefing';
import { resolveSpaceId } from './_resolve-space';
import { projectDocHits } from './project';
import {
  DOC_SEARCH_HINT_FORMATS,
  DOC_SEARCH_POSITIONAL_ORDER_HINT,
  DOC_SEARCH_SORT_VALUES,
  DOC_SEARCH_WEAK_HIT_HINT,
  DOC_SEARCH_ZERO_HIT_HINT,
} from '@agent-chamber/shared';
import type { DocHint, DocSearchHintCode, DocSearchHintFormat } from '@agent-chamber/shared';

/** `search_docs` 本地 legacy hint 投影结果（缺省键 = 不输出该键） */
interface HintEnvelopeProjection {
  hint?: string;
  hintCode?: DocSearchHintCode;
  hints?: unknown[];
}

/**
 * legacy hint 投影（v1.102.0-dev）——**只做本地投影，hintFormat 永不上送 REST**。
 *
 * 旧服务端不识别 `hintFormat`（whitelist 会 400），因此 MCP 必须在拿到上游信封后自行
 * 决定是否省略 `hint` / `hintCode`：
 * - `v1` / 缺省：原样透传（与历史响应逐字节一致）；
 * - `v2`：仅当同码条目**已存在于上游 `hints[]`** 时省两键；
 * - 同码缺席时，只有 `zero_hit` 能**无损重建**（`{code,status:'suggestion',message:hint,
 *   data:{q}}`，q 为本次调用参数，与后端双写形状一致）——且合成后仍 ≤3 条才补；
 *   `weak_hit`（缺 topScore/threshold）、`positional_order`（缺 mode）、缺 code/message
 *   或合成会超 3 条时**一律 fail-open 保留 legacy**，不删、不截断、不编造 data。
 *
 * 不修改上游 `hints[]` 内容/顺序，也不改写 `hits`。
 */
function projectHintEnvelope(
  body: { hint?: string; hintCode?: DocSearchHintCode; hints?: unknown[] },
  q: string,
  hintFormat: DocSearchHintFormat,
): HintEnvelopeProjection {
  const hints = Array.isArray(body.hints) && body.hints.length > 0 ? body.hints : undefined;
  const hint = typeof body.hint === 'string' ? body.hint : undefined;
  const hintCode = typeof body.hintCode === 'string' ? body.hintCode : undefined;

  if (hintFormat !== 'v2') return { hint, hintCode, hints };
  if (hint === undefined || hintCode === undefined) return { hint, hintCode, hints };

  const mirrored =
    hints?.some(
      (entry) =>
        typeof entry === 'object' &&
        entry !== null &&
        (entry as { code?: unknown }).code === hintCode,
    ) === true;
  if (mirrored) return { hints };

  // 唯一可无损合成的旧三态：zero_hit 的 data 只有 q，且 q 就是本次调用参数。
  // 空 message 视为「缺 message」（不可无损重建），走下方 fail-open。
  if (hintCode === 'zero_hit' && hint.length > 0 && (hints?.length ?? 0) < 3) {
    const synthesized: DocHint = {
      code: 'zero_hit',
      status: 'suggestion',
      message: hint,
      data: { q },
    };
    return { hints: [...(hints ?? []), synthesized] };
  }

  // fail-open：同码未镜像且无法无损合成 → 保留 legacy，绝不截断 hints 或伪造 data。
  return { hint, hintCode, hints };
}

// ---------------------------------------------------------------------------
// 工具定义
// ---------------------------------------------------------------------------

/**
 * search_docs — 文档语义搜索
 *
 * 解析 spaceName → 调用双路检索（v1.86 中文根治：q 先经编译器——CJK 逐字 bigram ts 腿
 * OR 融合 trgm 兜底腿，英文/标识符走 ts 词位腿；融合分 = `ts_rank_cd × 3.0` +
 * `similarity(heading_path) × 0.5` + `similarity(content) × 0.6`，地板 0.08；活弱命中线
 * 当前 0.9，随 `SEARCH_TS_W1` 漂移）→ 投影 hits 为紧凑摘要。
 * 响应为信封 `{hits, hint?, hintCode?}`——三态（零命中 / 弱命中 / 降级位置序）各带一条
 * 指引；**消费方按 `hintCode` 分支**（hint 文案逐字稳定但为人类可读面，见 shared
 * `DOC_SEARCH_HINT_CODES`）。文案单源 = shared `DOC_SEARCH_*_HINT`，description 按
 * search_experiences 先例内联引用原文（禁手抄，防漂移）。
 * 返回 top-k hits：{docId, docPath, docTitle, headingPath, position, snippet, score, boosts?}。
 * boosts 为三路融合加权来源（plan §4-C3）：route = 策展路由命中（primary ×1.5 / secondary ×1.2）、
 * taskLinks = 关联任务数（×1+min(c,5)×0.05 封顶 ×1.25）；无 boost 的命中省略该键。
 * docId + position 保留供 read_doc 接续定位。
 */
export const searchDocsTool: CustomTool = {
  tool: {
    name: 'search_docs',
    description:
      'Search documents in a DocSpace. Query semantics (v1.86 CJK fix): q is compiled before ' +
      'scoring — CJK is tokenized per character into bigram ts arms OR-fused with a pg_trgm ' +
      'fallback arm, while English/identifiers use the ts term arm. Composite score = ' +
      'ts_rank_cd × 3.0 + similarity(heading_path) × 0.5 + similarity(content) × 0.6, floored ' +
      'at 0.08; the live weak-hit line is currently 0.9. Short CJK terms (2+ chars) now match; a K-gate keeps ' +
      'only rows sharing ≥K distinct bigrams (K=1 for ≤4 CJK chars, K=2 for longer), so a ' +
      'paraphrase sharing no bigram is not recalled. A single CJK ' +
      'character is searchable but scores a constant 0.1 and is ordered by section position, ' +
      'not relevance. Intent fusion boosts follow (curated routes ×1.5/×1.2 and task-link count ' +
      '×1..×1.25). ' +
      'Resolves spaceName via three-layer match. ' +
      'Returns top-k hits projected to {docId, docPath, docTitle, headingPath, position, snippet, score, boosts?}. ' +
      'boosts: {route: "primary"|"secondary", taskLinks} explains why a hit ranked high. ' +
      'Hits are SECTION-level: multiple sections of the same doc occupy separate hit rows — ' +
      'when you need "which docs are relevant" or page exhaustively, dedupe by docId (consumer\'s job). ' +
      'docId + position are preserved for read_doc follow-up. ' +
      'Pagination: offset (skip N hits) pairs with limit for exhaustive retrieval. ' +
      'Time window: createdAfter/createdBefore (ISO 8601, inclusive) filter docs.created_at; ' +
      'combine with sort="createdAt_desc"/"createdAt_asc" to order by creation time ' +
      '(time sort takes over ranking — boost fusion is skipped, score stays raw composite). ' +
      'Example "read diaries of the last 7 days": q="日记", type="memory", ' +
      'sort="createdAt_desc", createdAfter=<now minus 7 days ISO>, limit=20. ' +
      'q is capped at 200 characters (longer input is rejected with 400). ' +
      'The response is an envelope {hits, hint?, hintCode?}: hint appears on zero hits, weak ' +
      'hits (top score below the live weak-hit line, currently 0.9), or degraded ' +
      'positional-order results. hintCode is its machine-readable twin — branch on hintCode, ' +
      'not on the wording. ' +
      `hintCode="zero_hit" ⇒ the hint reads: "${DOC_SEARCH_ZERO_HIT_HINT}" — rephrase the ` +
      'query (never retry the same wording). ' +
      `hintCode="weak_hit" ⇒ the hint reads: "${DOC_SEARCH_WEAK_HIT_HINT}" — USE the returned ` +
      'hits first: they may be the answer; only rephrase if they look unrelated, and never ' +
      'discard the page just because this hint is present. ' +
      `hintCode="positional_order" ⇒ the hint reads: "${DOC_SEARCH_POSITIONAL_ORDER_HINT}" ` +
      '— use a LONGER query (the opposite direction from zero_hit). ' +
      'The same response may also carry hints[] — the unified hint envelope (v1.92.0-dev): ' +
      '{code, status, message, data?} with status one of suggestion | normalized | check_skipped | ' +
      'check_failed, at most 3 entries, only present when the space enabled the relevant hint family ' +
      '(settings.hintToggles, default off). Branch on code, never parse message; check_skipped means ' +
      'the check did NOT run (never read it as healthy). The legacy hint/hintCode keys are kept for ' +
      'one migration cycle and carry the same trigger as the corresponding hints[] entry. ' +
      'hintFormat="v2" (default "v1") is a LOCAL projection: it omits hint/hintCode only when the ' +
      'same code is already in hints[] (zero_hit can be synthesized losslessly; other legacy ' +
      'states fail open and keep both keys). It is never forwarded to the REST API. ' +
      'Ranking may be model-assisted by the operator ("rerank"): for agent searches with ' +
      'sort="relevance" the page can be reordered by the configured judgment provider, which ' +
      'sends the query text and a byte-bounded excerpt (≈240B) of up to 50 candidate rows ' +
      '(no docId / docPath / position) off-network. Affected hits carry reranked:true; hits ' +
      'without it are in SQL order. Paging window: rerank applies only when offset is a ' +
      'multiple of limit AND offset+limit ≤ min(limit+10, 50) — limit=5 covers offset 0/5/10, ' +
      'limit=20 covers only offset=0. Outside that window page ordering is NOT comparable ' +
      'across pages — re-sort by score yourself if you need a global order. Rerank can also ' +
      'pull up to 3 candidates from just outside the page into its last 3 slots.',
    inputSchema: {
      type: 'object',
      properties: {
        spaceName: {
          type: 'string',
          description: 'DocSpace name (resolved via three-layer match)',
        },
        q: {
          type: 'string',
          description: 'Search query string (required)',
        },
        type: {
          type: 'string',
          description: 'Optional: filter by document type',
        },
        tag: {
          type: 'string',
          description: 'Optional: filter by tag',
        },
        category: {
          type: 'string',
          description: 'Optional: filter by category slug',
        },
        limit: {
          type: 'integer',
          description: 'Max hits (1-20, default 5)',
        },
        offset: {
          type: 'integer',
          description:
            'Optional: pagination offset — number of hits to skip (default 0). ' +
            'Pages over SECTION hits, not docs (same doc may appear on multiple rows — dedupe by docId). ' +
            'Pair with limit to page through all matches exhaustively.',
        },
        sort: {
          type: 'string',
          // 枚举值从 shared DOC_SEARCH_SORT_VALUES 单源取值（防 backend DTO 加值后此处漂移）
          enum: [...DOC_SEARCH_SORT_VALUES],
          description:
            'Optional: sort mode (default "relevance" = composite score + boost fusion). ' +
            '"createdAt_desc"/"createdAt_asc" order by doc creation time and skip boost fusion. ' +
            'Use with createdAfter/createdBefore for time-window queries (e.g. recent diaries).',
        },
        createdAfter: {
          type: 'string',
          description:
            'Optional: only docs created at/after this ISO 8601 time (inclusive), e.g. "2026-08-08T00:00:00.000Z"',
        },
        createdBefore: {
          type: 'string',
          description: 'Optional: only docs created at/before this ISO 8601 time (inclusive)',
        },
        hintFormat: {
          type: 'string',
          // 单源词表（shared DOC_SEARCH_HINT_FORMATS）。`enum` 只是广告面：automcp 运行时
          // 不做参数校验，非法值由 handler 显式守卫为 400 validate_args（不得静默当 v1）。
          enum: [...DOC_SEARCH_HINT_FORMATS],
          description:
            'Optional: legacy hint projection format (default "v1"). "v1" keeps the historical ' +
            'dual-write (hint + hintCode + hints[]). "v2" omits hint/hintCode ONLY when the same ' +
            'code is already present in hints[]; otherwise it fails open and keeps them. ' +
            'Exception: against an older server with no same-code hints[], zero_hit can be ' +
            'synthesized losslessly from hint + q (one suggestion entry, still ≤3); weak_hit / ' +
            'positional_order cannot and fail open. This is a LOCAL projection only — hintFormat ' +
            'is never forwarded to the REST API (old servers would reject it). hints[] ' +
            'content/order/dedup/≤3 cap are unchanged.',
        },
      },
      required: ['spaceName', 'q'],
    },
  },

  async handler(args: Record<string, unknown>, ctx: CustomToolContext): Promise<ToolCallResult> {
    // `hintFormat` 显式守卫（先于任何 HTTP）：automcp 运行时不校验 inputSchema，`enum`
    // 只是广告面——非法值必须返回与同包 validate_args 一致的结构化参数错误，不能静默当 v1。
    const rawHintFormat = args.hintFormat;
    if (rawHintFormat !== undefined && rawHintFormat !== 'v1' && rawHintFormat !== 'v2') {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              error: true,
              status: 400,
              failedStep: 'validate_args',
              message:
                "'hintFormat' must be 'v1' or 'v2' (omit for the default 'v1'); " +
                `received ${JSON.stringify(rawHintFormat)}`,
            }),
          },
        ],
        isError: true,
      };
    }

    const spaceName = args.spaceName as string;
    const q = args.q as string;
    const docType = args.type as string | undefined;
    const tag = args.tag as string | undefined;
    const category = args.category as string | undefined;
    const limit = (args.limit as number) ?? 5;
    // v1.55 翻页/时间序参数：仅在调用方显式传入时透传（缺省保持后端默认行为）
    const offset = args.offset as number | undefined;
    const sort = args.sort as string | undefined;
    const createdAfter = args.createdAfter as string | undefined;
    const createdBefore = args.createdBefore as string | undefined;
    // legacy hint 投影格式（缺省 v1）。**只在本地投影**：绝不能进下方 params——
    // 旧服务端 whitelist 不认该参数会直接 400。
    const hintFormat = (rawHintFormat as DocSearchHintFormat | undefined) ?? 'v1';
    const client = new PlatformApiClient(ctx.baseUrl, ctx.auth);

    // 步骤 1：解析 spaceName
    const resolution = await resolveSpaceId(client, spaceName);
    if (!resolution.ok) return resolution.result;
    const { spaceId } = resolution;

    // 步骤 2：搜索
    const params: Record<string, unknown> = { q, limit };
    if (docType) params.type = docType;
    if (tag) params.tag = tag;
    if (category) params.category = category;
    if (offset !== undefined) params.offset = offset;
    if (sort !== undefined) params.sort = sort;
    if (createdAfter !== undefined) params.createdAfter = createdAfter;
    if (createdBefore !== undefined) params.createdBefore = createdBefore;

    try {
      // v1.86 起上游为信封 `{ hits, hint?, hintCode? }`（主脑裁决 #1）：取 body.hits 投影，
      // hint / hintCode 原样透传（三态引导文案 + 机器判别码——消费方 Agent 按 hintCode
      // 分支，勿匹配文案；两个键同生命周期：无 hint 时 hintCode 也不出现）。
      // 2 期（v1.92.0-dev）新增 `hints[]` 统一信封（四态/≤3）——同样**原样透传**：
      // 旧两键保留一个迁移周期，消费方可先按 `hints[].code` 分支。
      // v1.102.0-dev：`hintFormat=v2` 时由 `projectHintEnvelope` 在本地做 legacy 投影
      // （hintFormat 绝不上送；同码已镜像才删，zero_hit 可无损合成，其余 fail-open）。
      const body = await client.request<{
        hits?: unknown[];
        hint?: string;
        hintCode?: DocSearchHintCode;
        hints?: unknown[];
      }>('GET', `/doc-spaces/${spaceId}/search`, { params });
      const projected = projectDocHits(body.hits ?? []);
      // 旧两键与 hints[] 的取舍在本地完成（v2 只删已镜像的 legacy，无法无损转换时 fail-open）
      const envelope = projectHintEnvelope(body, q, hintFormat);

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              hits: projected,
              ...(envelope.hint !== undefined ? { hint: envelope.hint } : {}),
              ...(envelope.hintCode !== undefined ? { hintCode: envelope.hintCode } : {}),
              ...(envelope.hints && envelope.hints.length > 0 ? { hints: envelope.hints } : {}),
            }),
          },
        ],
      };
    } catch (err: unknown) {
      return handlePlatformError(err, 'search_docs');
    }
  },
};
