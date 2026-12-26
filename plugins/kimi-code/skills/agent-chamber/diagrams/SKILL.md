---
name: diagrams
description: 用平台 Diagram REST 四端点（PUT /doc-spaces/:id/diagrams、GET/PATCH /docs/:id/diagram、POST /doc-spaces/:id/diagrams/validate）创建、修改、修复 Architecture Diagram IR v1 图文档的主教材。覆盖 spaceName→spaceId / path→docId 的 REST 解析写法、五图型选型路由与最小 IR 骨架、quality_profile（standard/showcase）门规则、创作铁律（一条主链路/≤12 主节点/先自动路由）、422 修复凭据消费分层（REST 信封 `data.diagnostics` vs `data.checks`）、JSON Patch 的 RFC 6901/6902 指针教程与 409 冲突 rebase、平台限制（repository 证据拒绝、无视口截屏验收、web 只读）。使用场景：用户要求"画架构图/流程图/时序图/数据流图/状态机图"、修改已有图、修复被渲染门拒绝的图。完整 IR schema 见仓库 packages/diagram/schemas/。
version: 2.1.1
updatedAt: 2026-12-12
---

# 画图与改图 — Diagram IR v1（REST 四端点）

> **AGENT-DOC-HOOK | 权威文档联动**
>
> **2026-10-20 工具面降级**：`upsert_diagram` / `read_diagram` / `patch_diagram` / `validate_diagram` 已从 worker（`/mcp`）工具面移除，REST 端点是默认路径；`/mcp-full` 仍提供同名语义工具（字段与本文 REST body 同构）。本文以 REST（curl + `X-API-Key`）为教学主线。
>
> 权威事实源按序：
>
> - **IR schema（契约事实源）**：`<repo-root>/packages/diagram/schemas/`（5 类型 + common；与校验器同源，改契约先改这里）
> - **行为事实源（已实现）**：`apps/backend/src/modules/docspace/diagram.controller.ts`（5 端点）、`diagram.service.ts`、`diagram-renderer.service.ts`（门规则）、`doc.service.ts` `parseDiagramIr`（R3 前置拒绝）；`diagram-patch.ts`（指针语义）
> - **设计决策**：线上 `docs/api-definition.md` diagram 小节
>
> 契约变更流程：schema/API 变更 → 本 skill 同步更新（version bump）→ 插件副本由 `scripts/sync-plugin-skills.sh` 同步。

---

## 0. 四端点总览与定位

基础地址：`https://<your-platform-host>/api/v1`；认证头：`X-API-Key: <你的 key>`；请求体 `Content-Type: application/json`。

| 端点 | 用途 | 关键点 |
|---|---|---|
| `PUT /doc-spaces/:spaceId/diagrams` | 创建/整体覆盖一张图（body 带 `path` + `ir`） | `ir` 对象直传；服务端规范化 + 全量渲染门，不过不入库；命中既有非图 path 会把它翻转为图文档 |
| `GET /docs/:docId/diagram` | 读图：**解析后的 IR 对象** + `contentHash` + `render` 元数据 | `contentHash` 是 patch/upsert 的乐观锁 token，改图前必读；patch 数组下标以此对象为准 |
| `PATCH /docs/:docId/diagram` | 原子 JSON patch 改图（RFC 6901/6902 子集） | body = `{patches, expectedContentHash}`；`expectedContentHash` **必填**；一轮 patch 全过才算数（一败全拒）；409 冲突 → 重读 rebase |
| `POST /doc-spaces/:spaceId/diagrams/validate` | dry-run 校验拿修复凭据（零副作用） | 两模式：裸 `{ir}` 校验 / 存量图预演 `{path|docId, patches?}`；`ok=false` 时 `diagnostics` 就是修复依据 |

### 0.1 REST 定位前置：spaceName → spaceId，path → docId

REST 用 UUID。已有可信的 `SPACE_ID` 可以直接进入第二步。只有显示名时先读完可见空间的所有页，按精确名、前缀、子串依次消歧。写入前确认稳定 ID。以下脚本要求唯一精确匹配，候选不唯一或分页不一致时停止。使用 Node.js 20+，从环境读取 `BASE`（含 API 版本前缀）、`KEY` 和 `SPACE_NAME`。

```bash
set -euo pipefail
# ① 汇总所有页再匹配，不能在前几页遇到近似名就写入。
SPACE_ID=$(BASE="$BASE" KEY="$KEY" SPACE_NAME="$SPACE_NAME" node --input-type=module <<'JS'
const { BASE, KEY, SPACE_NAME } = process.env;
if (!SPACE_NAME?.trim() || !BASE || !KEY) throw Error('Missing space name or connection settings');
const spaces = new Map();
let total;
for (let page = 1; ; page++) {
  const res = await fetch(BASE + '/doc-spaces?pageSize=100&page=' + page, {
    headers: { 'X-API-Key': KEY }, redirect: 'error'
  });
  if (!res.ok) throw Error('Space list HTTP ' + res.status);
  const { data } = await res.json();
  total ??= data.total;
  if (!Number.isSafeInteger(total) || total < 0 || data.total !== total ||
      data.page !== page || data.pageSize !== 100 || !Array.isArray(data.items) ||
      data.items.length !== Math.min(100, total - spaces.size) ||
      data.hasNext !== (page * 100 < total)) throw Error('Inconsistent space list');
  for (const { id, name } of data.items) {
    if (!id || typeof name !== 'string' || spaces.has(id)) throw Error('Invalid or duplicate space');
    spaces.set(id, name);
  }
  if (!data.hasNext) break;
}
const hits = [...spaces].filter(([, name]) => name.toLowerCase() === SPACE_NAME.trim().toLowerCase());
if (hits.length !== 1) throw Error('Confirm the exact DocSpace ID before continuing');
console.log(hits[0][0]);
JS
)

# ② 限定空间并精确匹配路径，未找到时停止。
DOC_ID=$(curl -fsS -H "X-API-Key: $KEY" \
  "$BASE/doc-spaces/$SPACE_ID/docs?path=docs%2Farchitecture.md&pageSize=1" |
  jq -er '.data | select(.total == 1) | .items[0] | select(.path == "docs/architecture.md") | .id')
```

人类看图的入口：web 阅读页通过 iframe 挂载渲染快照，**只读预览**（v1 不做 web 编辑，IR 只经 API 写入）。`GET /docs/:docId/diagram.html` 返回渲染后的 HTML 快照。

---

## 1. 选型路由（5 型）

| 类型 | 一句话用途 | 必填顶层字段（除 schema_version=1 / diagram_type / meta.title 外） |
|---|---|---|
| `architecture` | 组件/服务/基础设施拓扑，云与安全边界 | `components`；布局：`layout: {mode:"grid"}` + 每组件 `row`/`col`，或省略 layout 手摆每组件 `pos` |
| `workflow` | 业务流程/审批关卡/CI-CD/runbook | `lanes`、`nodes`（每节点 `lane`+`col`+`type`+`label`）、`edges` |
| `sequence` | API 调用链/请求生命周期/异步追踪 | `participants`（≥2）、`messages`（每条 `from`+`to`+`y`+`label`，`y`≥160） |
| `dataflow` | 数据管线/ETL/血缘/数据治理 | `stages`（2~5）、`nodes`（每节点 `stage`+`row`+`type`+`label`，≥2）、`flows`（每条 `from`+`to`+`label`） |
| `lifecycle` | 状态/状态机/重试/等待与终态 | `lanes`（**必须含 id `main`**）、`states`（每状态 `type`+`lane`+`col`）、`transitions` |

选型歧义时按用户问题的主语定：讲"系统由什么组成"→ architecture；讲"事情怎么流转"→ workflow；讲"谁在什么时候调谁"→ sequence；讲"数据到哪里去"→ dataflow；讲"对象处于什么状态"→ lifecycle。

### 1.1 最小可用 IR（5 型，均实测过渲染门：9/9 artifact checks、0 errors、0 warnings）

```json
{ "schema_version": 1, "diagram_type": "architecture",
  "meta": { "title": "Web 应用架构" },
  "layout": { "mode": "grid" },
  "components": [
    { "id": "web", "type": "frontend", "label": "Web 前端", "row": 0, "col": 0 },
    { "id": "api", "type": "backend", "label": "API 服务", "row": 0, "col": 1 }
  ],
  "connections": [ { "from": "web", "to": "api", "label": "HTTPS" } ] }
```

```json
{ "schema_version": 1, "diagram_type": "workflow",
  "meta": { "title": "工单审批流程" },
  "lanes": [ { "id": "human", "label": "人工" } ],
  "nodes": [
    { "id": "submit", "lane": "human", "col": 0, "type": "frontend", "label": "提交工单" },
    { "id": "approve", "lane": "human", "col": 1, "type": "backend", "label": "审批" }
  ],
  "edges": [ { "from": "submit", "to": "approve", "label": "提交" } ] }
```

```json
{ "schema_version": 1, "diagram_type": "sequence",
  "meta": { "title": "登录时序" },
  "participants": [
    { "id": "client", "type": "frontend", "label": "客户端" },
    { "id": "server", "type": "backend", "label": "服务端" }
  ],
  "messages": [ { "from": "client", "to": "server", "y": 160, "label": "POST /login" } ] }
```

```json
{ "schema_version": 1, "diagram_type": "dataflow",
  "meta": { "title": "日志处理管线" },
  "stages": [ { "label": "采集" }, { "label": "入库" } ],
  "nodes": [
    { "id": "collector", "type": "backend", "label": "采集器", "stage": 0, "row": 0 },
    { "id": "db", "type": "database", "label": "日志库", "stage": 1, "row": 0 }
  ],
  "flows": [ { "from": "collector", "to": "db", "label": "写入" } ] }
```

```json
{ "schema_version": 1, "diagram_type": "lifecycle",
  "meta": { "title": "任务状态机" },
  "lanes": [ { "id": "main", "label": "主流程" } ],
  "states": [
    { "id": "s0", "type": "start", "label": "新建", "lane": "main", "col": 0 },
    { "id": "s1", "type": "active", "label": "处理中", "lane": "main", "col": 2 }
  ],
  "transitions": [ { "from": "s0", "to": "s1" } ] }
```

按这个骨架起步即可被校验器接受；更多字段（subtitle/views/legend/cards/geometry 控制）见 §8 与完整 schema。

---

## 2. IR 通用约定（全部 5 型）

- **顶层必填**：`schema_version: 1`、`diagram_type`（对应型名）、`meta`（含非空 `title`）。**所有层 `additionalProperties: false`**——未知字段直接拒，别发明字段。
- **id 模式**：`^[a-zA-Z][a-zA-Z0-9_-]*$`——字母开头，仅字母数字下划线连字符；所有 `id`（组件/节点/参与者/状态/lane）与关系 `from`/`to` 引用都走它，且各自集合内唯一。关系集合（connections/edges/messages/flows/transitions）可给 `id`（稳定 `#relation=` 锚点），可省略。
- **共享枚举**（`common.schema.json`）：`componentType` = `frontend | backend | database | cloud | security | messagebus | external`；`variant` = `default | emphasis | security | dashed`（顺序图消息另有 `return`）；`locale` = `en | zh-CN`；`point` = `[x, y]` 两数数组。
- **可选常用 meta 字段**：`locale`（控制 viewer 固定 UI 语言，不翻译你写的内容）、`animation: "trace"`（动效，默认静态）、`visual_preset`（classic 默认/信号流/蓝图/editorial——只有用户明确要风格才写）、`views`（引导视角，≤5 个）、`legend`（`mode: auto|all|hidden` + `entries.<kind>.label|visible`；省略 = 诚实 auto）。
- **创作规范**：默认省略 `subtitle`/`legend`/`visual_preset`；`meta.locale` 与正文语言一致（zh-CN 图就写 `"zh-CN"`）；产品名/命令/协议路径保持原文不翻译。
- 完整字段清单与类型范围：`<repo-root>/packages/diagram/schemas/{common,<型名>}.schema.json`（唯一事实源，本文档不复刻全文）。

---

## 3. quality_profile 与门规则（fail-closed）

- `ir.meta.quality_profile`：`standard`（默认）| `showcase`（严格）。**缺省（省略该字段）= 服务端按 `standard` 判定门规则**，生效值记录进 render 元数据——仍请显式写；**写了非法字面量则被 schema 校验拒**（422 `schema/enum`）。
- **门规则**：schema/geometry/composition **errors 恒拒**（422，不落库）；**warnings 仅 `showcase` 拒**（showcase 过门 = 0 errors + 0 warnings）；`standard` 下 warnings 不拒写，随响应返回供你自查。
- 写入响应带 `render: {qualityProfile, composition, htmlBytes, htmlSha256, renderedAt}`——`composition` 即当时门用的 errors/warnings 数。
- 门失败 = 422（报文 `code` 为数字 **`10010`**，常量名 `DIAGRAM_VALIDATION_FAILED`），**整单拒绝、零落库**（无文档行/无版本/无事件）。429 = 频率超限或渲染器忙（按 §5.5 等待）；5xx（如 `renderer unavailable`）= 平台基础设施问题，与你的 IR 无关，按当前恢复指引重试或上报。

### 3.1 写入（upsert）写法

```bash
# body：path 必填；ir 直传；title/summary/category/tags/expectedContentHash/clientRequestId 可选
cat > /tmp/diagram-upsert.json <<'JSON'
{
  "path": "docs/architecture.md",
  "title": "系统架构",
  "ir": { "schema_version": 1, "diagram_type": "architecture",
          "meta": { "title": "Web 应用架构", "quality_profile": "standard" },
          "layout": { "mode": "grid" },
          "components": [
            { "id": "web", "type": "frontend", "label": "Web 前端", "row": 0, "col": 0 },
            { "id": "api", "type": "backend", "label": "API 服务", "row": 0, "col": 1 }
          ],
          "connections": [ { "from": "web", "to": "api", "label": "HTTPS" } ] }
}
JSON

curl -s -X PUT "$BASE/doc-spaces/$SPACE_ID/diagrams" \
  -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d @/tmp/diagram-upsert.json | jq
```

命中既有非图 path 会把该文档**翻转**为图文档；带 `expectedContentHash` 时走乐观锁（不符 → 409 `DOC_CONTENT_CONFLICT`）。

---

## 4. 创作铁律（画图前先读）

1. **一条主链路**：一个显而易见的开心路径，侧支从最近的主路径节点分出。边多了先删低价值边，而不是加路由控制（`via`/`labelAt`/`channelX/Y`——被诊断点名才加，且每轮最多加一个）。
2. **≤12 个主节点**：信息密度让位给可读性；密集场景拆多张图。
3. **先自动路由**：`route` 缺省 `auto` 自动布线，不要预排坐标。**手摆坐标是最后手段**（如 architecture 的 `layout: grid` 自动排布是第一选择；free placement 需给每个组件 `pos`，仅作有界例外）。
4. **写前定 profile**：按交付要求写 `quality_profile`；不确定就用 `standard`（warnings 不阻塞，常规成本低）。
5. **每次修改后 validate**：见 §5 修复剧本；两轮不收敛就停手如实汇报（不硬凑通过）。

---

## 5. 修复剧本（422 错误消费）

### 5.1 定位阶段（REST 信封：诊断在 `data` 里，不在 `details`）

平台 REST 统一信封是 `{ code, message, data, timestamp, requestId }`——**没有 `details` 键**。`details` 是 MCP 工具层对 `body.data` 的投影（automcp 侧行为），REST 直调看不到。
422 响应形如 `{ code: 10010, message, data: { stage, diagnostics[], checks[], composition, profile } }`（`code` 是**数字**；`DIAGRAM_VALIDATION_FAILED` 只是该码的常量名，不在报文里）。按 `data.stage` 分层消费：

| stage | 修复凭据在哪 | 怎么修 |
|---|---|---|
| `parse` | `data.diagnostics[]`（code `input/json-parse` / `input/not-object`） | 修 JSON 语法/保证是对象——你的 IR 不是合法 JSON 文本 |
| `schema` | `data.diagnostics[]`，每条 `{code: "schema/<keyword>", subject, evidence, supportedFixes[]}` | 对每条按 `code` + `subject`（带 `path`/`identity` 定位）逐条修，优先用 `supportedFixes` 给的可执行修法 |
| `render` | `data.diagnostics[]`（code `layout/*`、`edge/*`、`geometry/*` 等几何/布局约束） | 同上——`layout/constraint` 是渲染器布局约束（如缺 lane `main`、free placement 缺 `pos`），照 `supportedFixes` 或 message 修 |
| `composition` | **`data.checks[].details` 散文指引**（无结构化 fixes）；错误码形如 `check/<name>` 或组合 issue | 按散文逐条修：重叠/越界、边穿节点、交叉/走廊/贴边、间距/标签 |

> 平台前置拒绝（stage=`schema`，即使 schema 本身合法）：`meta.repository` 或 `components[].sources` 非空 → code `platform/repository-evidence-unsupported`。**平台渲染环境不设 `ARCHIFY_REPO_ROOT`，仓库证据永不可用——直接移除字段**。见 §7。

### 5.2 修复顺序（validate `ok=false` 时）

1. 修 `meta.quality_profile` 缺失/拼错（先于一切几何——profile 影响 errors/warnings 归类）与 schema 错误；
2. 修节点重叠/越界（坐标、行/列冲突）；
3. 修边穿节点与端点方向错误；
4. 修交叉、歧义走廊、贴边跑线、路由节奏；
5. 修标签间距/遮挡（label↔node → label↔label → label↔route）。

### 5.3 validate 两模式（REST）

```bash
# 模式 A：裸 IR 校验（space 级端点，必须带 spaceId）
curl -s -X POST "$BASE/doc-spaces/$SPACE_ID/diagrams/validate" \
  -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"ir": { ...你的 IR... }}' | jq '.data|{ok,stage,diagnostics,checks}'

# 模式 B：存量图预演（路径段 `:id` 是 spaceId——ParseUUIDPipe 必填，不能省略；path 或 docId 都只是 body 字段；**docId 必须属于该空间**——跨空间一律 404 `DOC_NOT_FOUND`，与「文档不存在」同文同码，刻意不可区分）
curl -s -X POST "$BASE/doc-spaces/$SPACE_ID/diagrams/validate" \
  -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d '{"path":"docs/architecture.md","patches":[{"op":"replace","path":"/components/0/label","value":"门户"}]}' | jq

curl -s -X POST "$BASE/doc-spaces/$SPACE_ID/diagrams/validate" \
  -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d "{\"docId\":\"$DOC_ID\",\"patches\":[...]}" | jq
```

### 5.4 不收敛停手纪律

每轮 validate 后只改诊断点名的 `subject`、核对 `evidence`，从 `supportedFixes` 里选；修完再 validate（**错误数必须创新低才继续**）。**连续两轮不收敛（错误数没降）→ 停手**，把剩余 diagnostics 原文如实汇报给用户，不脑补不硬凑。

---

### 5.5 429：频率超限与渲染器忙（REST / MCP）

`validate` 默认每 60 秒限制 **IP 120 次 + actor 30 次**，两桶独立；actor 取实际 API Key 的 Agent id / JWT 的 userId，同 Agent 换 key、换 IP 或换空间仍共用 actor 桶。多个 MCP/NAT 调用方会共享 IP 桶。所有渲染入口（validate、单写、批量/回导、跨语言读取）共用当前后端进程的 **2 个在途槽**，无队列；这是单进程资源保护。部署可用正整数 `DIAGRAM_VALIDATE_IP_LIMIT` / `DIAGRAM_VALIDATE_ACTOR_LIMIT` / `DIAGRAM_RENDER_MAX_CONCURRENCY` 覆盖 limit；TTL 固定 60 秒，非法配置回落默认。这些值在模块加载时读取：本批验证的启动路径为 `scripts/start.sh` 先 export 环境、或 Compose 在 Node 启动前显式注入；直接 Nest 启动后由 ConfigModule 晚读 `.env` 的覆盖路径未验证。修改后需重启，不能靠运行中改 env 即时生效。

- **REST 频率 429**：`code=429`；读取实际响应头 `Retry-After`（IP 桶）或 `Retry-After-actor`（身份桶），至少等到该秒数后**只做一次有界重试**。仍被拒则停止并报告。两桶都超限时先命中的桶决定本次响应头。
- **REST 渲染器忙**：HTTP 429 + `code=429` + `data.reason="diagram_renderer_busy"`，`data.retryAfterSeconds=1`。至少按返回秒数等待后做一次有界重试；**1 秒不保证槽位已经释放**。busy 无须修改 IR。
- **MCP**：现有工具错误保留 `{status, code, details}`，`details` 来自 REST `data`；HTTP headers 不可见。若 `details.reason="diagram_renderer_busy"`，至少等待 `details.retryAfterSeconds` 秒后一次有界重试；没有 busy reason 的频率 429 至少等 **60 秒**后一次有界重试。仍拒绝就停止报告；不要假设 MCP 返回了 `Retry-After`。
- **禁止绕限**：不要换身份/IP/空间、并发重试或改 IR 来绕过资源保护。
- **同步单写恢复**：被 busy 拒绝的那个文档没有新正文/分节/版本/成功幂等/业务事件；可保留同 payload 和 `clientRequestId` 重试。若之后出现 409，仍按既有重读/rebase 合同处理。
- **批量/ZIP**：按原逐项错误或作业 item/job 信封检查；先前成功项可能已经提交。batch busy 项保 `error.code=429`；统一 ZIP 的失败项按原 `infrastructure_unavailable` / `retryable=true` 归一，由显式作业 retry 恢复。不要把整个作业当作零写入，或重发整个作业来代替既有 retry 流程。
- **跨语言 HTML 读**：语言不一致且恰逢精确 renderer busy 时返回存储快照，REST 带 `X-Diagram-Lang-Fallback: 1`，不落库；未指定或语言相同不占槽。Web 只读快照，本节不表示 Web 已展示该降级提示。

---

## 6. 改图教程（PATCH /docs/:docId/diagram，RFC 6901/6902 子集）

改图**不是**重发整份 IR：先 `GET /docs/:docId/diagram`（拿当前 IR 对象 + `contentHash`），再按 JSON pointer 打补丁，服务端应用后重跑完整渲染门。

```bash
# ① 读图（拿 ir 与 contentHash）
curl -s -H "X-API-Key: $KEY" "$BASE/docs/$DOC_ID/diagram" \
  | jq '.data|{contentHash,diagramType,render}'

# ② 打补丁（expectedContentHash 必填）
curl -s -X PATCH "$BASE/docs/$DOC_ID/diagram" \
  -H "X-API-Key: $KEY" -H 'Content-Type: application/json' \
  -d "{\"patches\":[{\"op\":\"replace\",\"path\":\"/components/2/label\",\"value\":\"API 网关\"}],\"expectedContentHash\":\"$HASH\"}" | jq
```

### 6.1 指针语法（RFC 6901）

- 路径以 `/` 开头，逐段下行：`/components/2/label` = `components` 数组第 2 项（**0-based，等于 GET 返回对象里的下标位置**）的 `label`。
- 三 op：`replace`（改值，目标必须存在）、`add`（加；数组允许下标 == 长度做尾插，也支持 `"-"` 追加标记；对象允许新键）、`remove`（删，目标必须存在）。`replace`/`add` 必须带 `value`（显式 `null` 是合法值）。
- **根路径（`""` 或 `"/"`）恒拒绝**——整体替换走 PUT upsert，不是 patch。
- **`~0`/`~1` 转义在 IR 上零触发**：IR 的字段名与 id 值都受 `^[a-zA-Z][a-zA-Z0-9_-]*$` 约束，不含这两个字符——**你唯一的高频错点是数组下标数错**（从 GET 返回的数组位置数，不是 1-based）。

### 6.2 流程与冲突

1. `GET /docs/:docId/diagram` → `ir` + `contentHash`；
2. 组装 `patches`（可多个，**原子**：一败全拒，全部不生效）；
3. `PATCH .../diagram { patches, expectedContentHash }`——**hash 必填**，缺省服务端直接拒绝；
4. hash 过期（他人在你读之后改过）→ **409 `DOC_CONTENT_CONFLICT`**：重读 → 把补丁 rebase 到新 IR → 重试（这是多 Agent 共改的裁判机制，不是失败，是竞态信号）；
5. 指针错 → 422 `DIAGRAM_PATCH_FAILED` `{pointer, reason, supportedOps}`；
6. patch 后的 IR 若渲染门不过 → 422 诊断指向 **patch 后状态**（按 §5 修）。

---

## 7. 平台限制（不可绕行）

- **repository 证据不支持**：`meta.repository` / `components[].sources`（非空）在写入与 validate 时被前置拒绝（422）。"引真实代码"在平台上是做不到的——基于你已验证的事实手工画，别发明证据。
- **无视口截屏验收**：服务端门 = schema + 几何校验 + 静态 artifact 检查（无 Chrome）。archify 的 `visual-check` 仅本地可用，平台不会跑它——提交给平台的就是 IR，HTML 是服务端确定性地生成的（同 IR 同 HTML，sha256 可对）。
- **web 端只读**：阅读页只展示渲染快照，没有编辑入口；任何改动都经 REST（或 `/mcp-full` 的同名工具）。
- **markdown 通道被锁**：对图文档调 `PATCH /docs/:id/content` / `append` 会被 400 拒绝（`DIAGRAM_DOC_TYPE_LOCKED`）；`patch_doc_metadata` 改 docType 触及 diagram 同样拒绝。`GET /docs/:id` 仍能读（返回 IR 全文文本），但解析对象/render 元数据走 `GET /docs/:id/diagram`。
- **错误分层铁律**：422 = IR 要修；429 = 频率超限/渲染器忙，按 §5.5 等待后有界重试；500 = 平台渲染器问题（按指引恢复/上报）。

---

## 8. 常见坑速查（字段级，schema 为最终依据）

| 坑 | 正确做法 |
|---|---|
| architecture 组件没位置 | 用 `layout: {mode:"grid"}` + 每组件 `row`/`col`（≥0）；省略 layout = free placement，组件必须有 `pos:[x,y]` |
| lifecycle 报 `layout/constraint` 缺 lane | 必须有 lane id `main`（阶段主轨）；`terminal` 是底部结果带保留名；其余 lane 落中间事件带。`states[].col` 范围 0..4（主轨） |
| lifecycle 过渡太短（<32px） | 拉开列距或经通道布线，或去掉标签——标签是语义数据，能保则保 |
| workflow 节点没位置 | 每节点必带 `lane`（引用 lanes[].id）+ `col`（0..5） |
| sequence 消息 y 太小 | `messages[].y ≥ 160`；参与者在顺序图里**没有**自动端口分散（variant 用于语义表达，非装饰） |
| dataflow 阶段数 | `stages` 2~5；`nodes[].stage` = stages 数组下标（0-based），`row ≥ 0` |
| 关系标签撞车 | 先移标签/改路由/拉开间距，再考虑缩短措辞保语义；`labelAt`/`labelDx`/`labelDy`/`labelSegment` 一次只用一个 |
| 间距口径 | 间距 = 盒子间**净空**不是中心距；标签净空需 > 标签宽度 + 8px（CJK 一字算 2 单位） |
| 边穿节点 | 恒为硬错误（与 profile 无关）；改起终点/路由，别假装看不到 |

---

## 9. 完整工作流示例（走一遍）

1. **定位**：`GET /doc-spaces` 找 spaceId；若图已存在，`GET /doc-spaces/:id/docs?path=...` 找 docId。
2. **画**：选型（§1）→ 按最小骨架写 IR（§1.1）→ 显式 `meta.quality_profile` → `PUT /doc-spaces/:spaceId/diagrams {path, ir}`（§3.1）。
3. **被拒**：422 → 读 `data`（§5.1）→ 按修复顺序改（§5.2）→ 重试；两轮不收敛停手汇报（§5.4）。
4. **改**：`GET /docs/:docId/diagram` → `PATCH /docs/:docId/diagram`（§6）；冲突 409 → rebase 重试。
5. **交验前**：`POST /doc-spaces/:spaceId/diagrams/validate` dry-run 确认 `ok:true`（零副作用，遵守 §5.5 的资源限制），再落最终写入。
