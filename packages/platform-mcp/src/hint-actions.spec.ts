/**
 * =============================================================================
 * AGENT-HOOK | 修改本文件前必读
 * =============================================================================
 * [功能概念]
 *   - hint 可行动契约的**语义工具侧守卫**：`PLATFORM_HINT_ACTION_TOOLS`（shared 单源）
 *     里的每个名字，必须由真实工具面认领——custom 路径用
 *     `customTools - agent.json.excludeCustomTools`，atomic 路径用 worker profile
 *     （`apps/backend/config/mcp-profiles/agent.json` 的 include）。
 *   - **发行投影**：词表是跨发行契约，不随 OSS/内测删名字；本 spec 按 agent include
 *     是否存在 `memory_controller_` 面推导 Memory 发行门，再对词表做投影断言——OSS 下
 *     `memory_controller_list_nominations` 不要求被认领，内测下必须被认领。
 *   - 两条路径的**并集必须精确等于投影后的词表**：词表新增一个不存在的名字 → 本 spec
 *     红；某名字两边都不认领 → 本 spec 红；词表里的 custom 工具被 excludeCustomTools
 *     排除 → 本 spec 红。
 *
 * [代码职责]
 *   - 校验 custom 工具真实存在且未被 profile 排除、`inputSchema.properties` / `required`
 *     结构合法；
 *   - 对会产出 `suggestedParams` 的 custom 工具，用**样本参数**验证每个键都在
 *     `properties` 里、`required` 键齐备；board 五个 section limit 各自覆盖；
 *   - 校验 board / routes 的 schema `maximum` 与 shared 上限常量一致；
 *   - 原子工具的存在性与参数面由 `apps/backend/src/modules/hints/hint-action-tools.openapi.spec.ts`
 *     用真实 OpenAPI 验证——本 spec 只负责“认出它是 atomic 且确实在 worker 面”。
 *
 * [权威文档]
 *   - 线上 docs/modules/hint-system.md（hint 动作契约）
 *   - shared `packages/shared/src/dto/hint-action.dto.ts`（HintActionData 语义）
 *   - shared `packages/shared/src/constants/limits.ts`（board / routes 上限单源）
 *
 * [关键不变量]
 *   - **不手写第二份工具名单**：认领谓词只来自 `customTools`、真实 profile 与 shared
 *     词表；样本参数表的 tool 名受 `PlatformHintActionTool` 联合约束。
 *   - **Memory 投影不是删词表**：词表保留 memory 原子名，只在 OSS 投影时跳过认领要求。
 *   - **tool-only 不给参数**：样本表刻意不包含 `search_experiences` /
 *     `report_task_result` / `patch_doc_metadata` / `update_doc_route`——它们需要
 *     调用方补内容/判断。
 *   - 非法正则静默不匹配是 automcp 的既有语义（`matchesAnyPattern`），profile 写坏
 *     会表现为“原子名无人认领”，本 spec 会在并集断言上报红。
 *
 * [关联代码]
 *   - ../index.ts — `customTools`（语义工具真实面）
 *   - apps/backend/config/mcp-profiles/agent.json — worker 原子 include + 语义排除
 *   - apps/backend/src/modules/hints/hint-action-tools.openapi.spec.ts — 原子侧 OpenAPI 守卫
 * =============================================================================
 */
import { readFileSync } from 'fs';
import path from 'path';
import { matchesAnyPattern } from '@agent-chamber/automcp';
import {
  BOARD_DIGEST_MAX_SECTION_LIMIT,
  DOC_ROUTES_MAX_PAGE_SIZE,
  PLATFORM_HINT_ACTION_TOOLS,
  type PlatformHintActionTool,
} from '@agent-chamber/shared';
import { customTools } from './index';

interface AgentProfile {
  include: string[];
  excludeCustomTools: string[];
}

/** worker profile：include 面 + 语义工具排除面 */
function loadAgentProfile(): AgentProfile {
  const profilePath = path.resolve(
    __dirname,
    '../../../apps/backend/config/mcp-profiles/agent.json',
  );
  const profile = JSON.parse(readFileSync(profilePath, 'utf8')) as {
    include?: unknown;
    excludeCustomTools?: unknown;
  };
  if (!Array.isArray(profile.include)) {
    throw new Error('agent.json include 缺失或不是数组');
  }
  const excluded = profile.excludeCustomTools ?? [];
  if (!Array.isArray(excluded)) {
    throw new Error('agent.json excludeCustomTools 不是数组');
  }
  return { include: profile.include as string[], excludeCustomTools: excluded as string[] };
}

const AGENT_PROFILE = loadAgentProfile();
const EXCLUDED_CUSTOM = new Set(AGENT_PROFILE.excludeCustomTools);

/**
 * Memory 发行门：从 agent include 的 pattern 面推导（不直接读 shared 的发行 flag）。
 * OSS 投影下 include 不含 `memory_controller_` 面；内测含。
 */
const MEMORY_INCLUDED = AGENT_PROFILE.include.some((pattern) =>
  pattern.includes('memory_controller_'),
);

/** 词表按发行门投影：OSS 下不要求 memory 原子动作被认领（词表本身仍保留该名字）。 */
const EXPECTED_VOCABULARY = PLATFORM_HINT_ACTION_TOOLS.filter(
  (name) => MEMORY_INCLUDED || !name.startsWith('memory_controller_'),
);

/** 全部语义工具（真实面） */
const ALL_CUSTOM_BY_NAME = new Map(customTools.map((entry) => [entry.tool.name, entry.tool]));

/** 本发行实际可用的语义工具 = customTools - excludeCustomTools */
const AVAILABLE_CUSTOM_BY_NAME = new Map(
  customTools
    .filter((entry) => !EXCLUDED_CUSTOM.has(entry.tool.name))
    .map((entry) => [entry.tool.name, entry.tool]),
);

const UUID_A = '00000000-0000-4000-8000-000000000000';
const UUID_B = '00000000-0000-4000-8000-000000000001';
const UUID_C = '00000000-0000-4000-8000-000000000002';

/** board digest 五个可截断段的 limit 查询参数名 */
const BOARD_SECTION_LIMIT_KEYS = [
  'openLimit',
  'doneLimit',
  'riskLimit',
  'docsLimit',
  'versionLimit',
] as const;

/**
 * 会产出 `suggestedParams` 的 custom 工具样本（镜像生产构造器）。
 *
 * board 五个 section limit 逐一覆盖（不能只测 openLimit）；tool-only 的四条刻意缺席。
 */
const CUSTOM_PARAM_SAMPLES: Array<{
  label: string;
  toolName: PlatformHintActionTool;
  params: Record<string, unknown>;
}> = [
  {
    label: 'get_docs_overview（spaceId 定位）',
    toolName: 'get_docs_overview',
    params: { spaceId: UUID_A, catalog: true },
  },
  {
    label: 'list_doc_routes（spaceId 定位）',
    toolName: 'list_doc_routes',
    params: { spaceId: UUID_A, page: 1, pageSize: DOC_ROUTES_MAX_PAGE_SIZE },
  },
  ...BOARD_SECTION_LIMIT_KEYS.map((key) => ({
    label: `get_board_digest（${key}）`,
    toolName: 'get_board_digest' as const,
    params: { boardId: UUID_B, [key]: BOARD_DIGEST_MAX_SECTION_LIMIT },
  })),
  {
    label: 'read_doc（docId 定位）',
    toolName: 'read_doc',
    params: { docId: UUID_C },
  },
  {
    label: 'batch_get_tasks（ids）',
    toolName: 'batch_get_tasks',
    params: { ids: [UUID_C] },
  },
];

/** 样本参数键的 schema 校验（properties 存在 + required 齐备） */
function expectParamsFitSchema(
  params: Record<string, unknown>,
  schema: Record<string, unknown>,
): void {
  const properties = schema.properties as Record<string, unknown> | undefined;
  expect(typeof properties).toBe('object');
  const required = (schema.required as string[] | undefined) ?? [];

  for (const key of required) {
    expect(Object.prototype.hasOwnProperty.call(params, key)).toBe(true);
  }
  for (const key of Object.keys(params)) {
    expect(properties).toHaveProperty(key);
  }
}

/** 取 custom 工具的 inputSchema（不存在 → 用例失败） */
function customSchema(name: string): Record<string, unknown> {
  const tool = AVAILABLE_CUSTOM_BY_NAME.get(name);
  expect(tool).toBeDefined();
  return tool!.inputSchema as unknown as Record<string, unknown>;
}

describe('hint action vocabulary ↔ 真实工具面', () => {
  it('词表每个名字被 custom 或 atomic 路径认领，且两条路径不重叠（按发行投影）', () => {
    const vocabulary = [...EXPECTED_VOCABULARY];
    const customClaimed = vocabulary.filter((name) => AVAILABLE_CUSTOM_BY_NAME.has(name));
    const atomicClaimed = vocabulary.filter((name) =>
      matchesAnyPattern(name, AGENT_PROFILE.include),
    );
    const unclaimed = vocabulary.filter(
      (name) =>
        !AVAILABLE_CUSTOM_BY_NAME.has(name) && !matchesAnyPattern(name, AGENT_PROFILE.include),
    );
    const doubleClaimed = customClaimed.filter((name) =>
      matchesAnyPattern(name, AGENT_PROFILE.include),
    );

    // 并集覆盖：任何名字都不能两边都不报
    expect(unclaimed).toEqual([]);
    expect([...customClaimed, ...atomicClaimed].sort()).toEqual(vocabulary.sort());
    // 分类必须互斥：同名言辞工具不应同时出现在 worker 原子 include 里
    expect(doubleClaimed).toEqual([]);
  });

  it('Memory 发行门：OSS 投影不要求 memory 原子动作，内测投影必须认领（词表本身不删）', () => {
    const memoryAction = 'memory_controller_list_nominations';

    // 词表是跨发行契约：无论哪种发行都保留这个名字
    expect(PLATFORM_HINT_ACTION_TOOLS).toContain(memoryAction);
    if (MEMORY_INCLUDED) {
      expect(EXPECTED_VOCABULARY).toContain(memoryAction);
      expect(matchesAnyPattern(memoryAction, AGENT_PROFILE.include)).toBe(true);
    } else {
      expect(EXPECTED_VOCABULARY).not.toContain(memoryAction);
      expect(matchesAnyPattern(memoryAction, AGENT_PROFILE.include)).toBe(false);
    }
  });

  it('词表里的 custom 工具不得被 agent.json.excludeCustomTools 排除', () => {
    const excludedVocabCustom = PLATFORM_HINT_ACTION_TOOLS.filter(
      (name) => ALL_CUSTOM_BY_NAME.has(name) && EXCLUDED_CUSTOM.has(name),
    );

    // 词表承诺「可直接调用/候选」的工具一旦被 worker profile 排除，动作必然失败
    expect(excludedVocabCustom).toEqual([]);
  });

  it('custom 词表项都在真实可用 customTools 中且 inputSchema 结构合法', () => {
    for (const name of EXPECTED_VOCABULARY) {
      const tool = AVAILABLE_CUSTOM_BY_NAME.get(name);
      if (!tool) continue; // atomic 路径由 backend OpenAPI spec 验证

      expect(tool.inputSchema).toBeDefined();
      expect(tool.inputSchema.type).toBe('object');
      const properties = tool.inputSchema.properties as Record<string, unknown> | undefined;
      expect(typeof properties).toBe('object');
      const required = tool.inputSchema.required as string[] | undefined;
      if (required !== undefined) {
        expect(Array.isArray(required)).toBe(true);
        for (const key of required) {
          expect(properties).toHaveProperty(key);
        }
      }
    }
  });

  it('board 五个 section limit 的 schema maximum = shared 上限（不只 openLimit）', () => {
    const properties = customSchema('get_board_digest').properties as Record<
      string,
      { maximum?: unknown }
    >;

    for (const key of BOARD_SECTION_LIMIT_KEYS) {
      expect(properties).toHaveProperty(key);
      expect(properties[key].maximum).toBe(BOARD_DIGEST_MAX_SECTION_LIMIT);
    }
  });

  it('list_doc_routes pageSize 的 schema maximum = shared 上限', () => {
    const properties = customSchema('list_doc_routes').properties as Record<
      string,
      { maximum?: unknown }
    >;

    expect(properties.pageSize.maximum).toBe(DOC_ROUTES_MAX_PAGE_SIZE);
  });

  it.each(CUSTOM_PARAM_SAMPLES)(
    '$label 的 suggestedParams 样本满足真实 inputSchema（键合法 + 必填齐备）',
    ({ toolName, params }) => {
      expectParamsFitSchema(params, customSchema(toolName));
    },
  );

  it('双定位 schema：spaceId 优先、spaceName 可选、二者至少一个由运行时校验', () => {
    for (const name of ['get_docs_overview', 'list_doc_routes']) {
      const schema = customSchema(name);
      const properties = schema.properties as Record<string, unknown>;
      const required = (schema.required as string[] | undefined) ?? [];

      expect(properties).toHaveProperty('spaceId');
      expect(properties).toHaveProperty('spaceName');
      expect(required).not.toContain('spaceId');
      expect(required).not.toContain('spaceName');
    }
  });

  it('tool-only 四条不产出 suggestedParams（样本表刻意不含它们）', () => {
    for (const name of [
      'search_experiences',
      'report_task_result',
      'patch_doc_metadata',
      'update_doc_route',
    ]) {
      expect(PLATFORM_HINT_ACTION_TOOLS).toContain(name);
      expect(CUSTOM_PARAM_SAMPLES.some((sample) => sample.toolName === name)).toBe(false);
    }
  });
});
