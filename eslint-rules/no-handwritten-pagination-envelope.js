/**
 * 自定义 ESLint 规则：禁止业务模块手写分页信封（B0802 回潮拦截）
 *
 * 背景：7 键分页信封（items/total/page/pageSize/totalPages/hasNext/hasPrev）曾在 5 处业务
 * 代码里手抄字面量，形状漂移只能靠人工 review 发现。M48 把存量收口到
 * `apps/backend/src/common/utils/pagination.ts` 的 `buildPaginatedResponse` /
 * `emptyPaginatedResponse` 之后，本规则把「业务只塞数据、形状由 builder 保证」从约定变成强制。
 *
 * 判定口径：在作用域内的文件里，`ObjectExpression` 的**静态键**命中
 * `hasNext` / `hasPrev` / `totalPages` 任意一个即报；同一个对象只报一条（一封信封 3 个键
 * 一次列全，避免 3 条重复噪音）。
 *
 * 为什么不直接搜这几个标识符：
 * - 接口 / 类型字面量的字段签名是 `TSPropertySignature`（如
 *   `notifications/notify-delivery.repository.ts` 的 `NotificationDeliveryPage`），
 *   它表达"这个形状长什么样"，不是"我在手搓信封"——既不是 ObjectExpression，
 *   也不会进入本访问器，因此天然不误报；
 * - `buildPaginatedResponse(...)` / `emptyPaginatedResponse(...)` 调用点里没有这三个键
 *   的字面量键名，同样不误报；
 * - 解构读取（`const { hasNext } = envelope`）走 `ObjectPattern`，不在本规则口径内。
 *
 * 作用域为什么写在规则里、而不是只靠 .eslintrc 的 overrides：规则本体按路径只认
 * `src/modules/**`——业务信封所在的层。helper 自身（`src/common/utils/pagination.ts`）的
 * 实现里必然出现这三个键，它才是形状单源，不能自己拦自己；共享契约 / DTO 的类型声明同理
 * 不在本规则口径内。配置侧因此只需与 `rulesdir/no-magic-string-compare` 同位置注册为
 * 'error'，无需再写 overrides。
 *
 * 已知边界（**抓不到**的写法——本规则是回潮反馈，不是形状正确性的唯一保证）：
 * 1. 键名存变量或带插值后做计算属性：`const k = 'hasNext'; const o = { [k]: v }`、
 *    `` const o = { [`has${k}`]: v } `` ——键在 lint 期无法静态求值，**不报**。
 *    静态可判定的键一律**会报**：`{ hasNext: v }`、`{ 'hasNext': v }`、`{ ['hasNext']: v }`、
 *    `` { [`hasNext`]: v } ``（无插值模板字面量只有一个静态值，与 `['hasNext']` 同档——曾把
 *    它误判成"不可判定"，导致同一种写法两种行为，B0904 已修并加回归测试）；
 * 2. 先建对象再逐键写入：`o.hasNext = v`、`Reflect.set(o, 'hasNext', v)` 这类成员赋值 / 反射写入
 *    **不报**（本规则只审对象字面量，不审赋值语句与调用）；`Object.assign(o, { hasNext: v })`
 *    的第二参是对象字面量，**会报**；
 * 3. 信封来自外部：`JSON.parse(json)`、`Object.fromEntries(...)`、`{ ...otherObject }` 的展开
 *    来源、以及从 helper / 仓储取到对象后原样透传，都**不报**（键不在本文件的对象字面量里）；
 * 4. 类型层面：`interface` / `type` 中的字段声明**不报**（这是签名不是构造），因此"定义了一个
 *    8 键 Page 接口再用 `as` 断言绕开 builder"抓不到；
 * 5. 误报面（宁可多报的一侧）：Swagger 装饰器里内联的 schema 字面量
 *    （`@ApiProperty({ ... })` / `@ApiResponse({ schema: { properties: { hasNext: {...} } } })`）
 *    只要是对象字面量里的 `hasNext` / `totalPages` 键就会**被报**。当前仓内无此写法（全仓 lint 绿
 *    即证据）；真出现时把 schema 抽成单一常量或引用共享 `PaginatedResponse` 类型，**不要**为它
 *    给规则开洞——那会让真信封从同一个洞里溜走。
 * 兜底仍在既有的形状契约测试（`pagination.spec.ts` + e2e 对信封逐键断言）——lint 负责
 * 把回潮挡在提交前，不是替代测试。
 */
const path = require('path');

/** 分页信封的识别键：命中任意一个即视为手写信封（三者都是 builder 的产物，业务侧不该手填）。 */
const ENVELOPE_KEYS = ['hasNext', 'hasPrev', 'totalPages'];

/**
 * 规则生效的路径片段（POSIX / Windows 分隔符都认）。
 * 只覆盖 `apps/backend/src/modules/**`——业务模块层；helper 与共享契约不在其内。
 */
const SCOPE_PATTERN = /[\\/]src[\\/]modules[\\/]/;

/**
 * 取属性的静态键名。
 *
 * @param {import('estree').Property} property 对象字面量里的属性节点
 * @returns {string|null} 静态可判定的字符串键名；键是变量（计算属性非常量）或非字符串时返回 null
 */
function staticKeyName(property) {
  const { key, computed } = property;
  if (!computed && key.type === 'Identifier') {
    return key.name;
  }
  // 字面量键：`{ 'hasNext': v }`（非计算）与 `{ ['hasNext']: v }`（计算）都能静态判定
  if (key.type === 'Literal' && typeof key.value === 'string') {
    return key.value;
  }
  // 无插值模板字面量：`{ [`hasNext`]: v }` 只有一个 quasi、没有表达式，cooked 就是它的静态值，
  // 与 `['hasNext']` 等价。cooked 为 null 表示模板含非法转义序列，静态不可判，按不可判定处理。
  if (key.type === 'TemplateLiteral' && key.expressions.length === 0) {
    const [quasi] = key.quasis;
    return typeof quasi.value.cooked === 'string' ? quasi.value.cooked : null;
  }
  return null;
}

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Disallow handwritten pagination envelopes in business modules; use buildPaginatedResponse()/emptyPaginatedResponse()',
      category: 'Best Practices',
      recommended: true,
    },
    schema: [],
    messages: {
      handwrittenPaginationEnvelope:
        "Handwritten pagination envelope: object literal declares {{keys}}. Build the 7-key shape with buildPaginatedResponse() / emptyPaginatedResponse() (clamp page/pageSize with normalizePagination) from src/common/utils/pagination.ts — offending object at {{file}}:{{line}}.",
    },
  },

  create(context) {
    const filename = context.getFilename();
    // 作用域外（helper / DTO / 其它 workspace）不挂任何访问器，零开销
    if (!SCOPE_PATTERN.test(filename)) {
      return {};
    }
    // 相对 cwd（pnpm 在 apps/backend 下执行 lint）的可读路径，便于直接跳到出错文件
    const displayFile = path.relative(process.cwd(), filename) || filename;

    return {
      /**
       * 审对象字面量：命中任一信封键即报一条。
       *
       * 只报首个命中键所在属性（把错误定位到具体行，而不是 `{` 那一行），但文案里列出本对象
       * 命中的**全部**键——一封信封 3 个键只产生 1 条告警，信息不丢。
       *
       * @param {import('estree').ObjectExpression} node 对象字面量节点
       */
      ObjectExpression(node) {
        const hitKeys = [];
        /** @type {import('estree').Property|null} 首个命中键对应的属性节点，作为报错锚点 */
        let anchor = null;
        for (const property of node.properties) {
          // 展开元素（`...base`）的键来自别处；非 init 属性（get/set）与方法缩写（`hasNext() {}`）
          // 都不是分页字段，跳过以免误伤
          if (
            property.type !== 'Property' ||
            property.method ||
            property.kind !== 'init'
          ) {
            continue;
          }
          const name = staticKeyName(property);
          if (name !== null && ENVELOPE_KEYS.includes(name) && !hitKeys.includes(name)) {
            hitKeys.push(name);
            anchor = anchor || property;
          }
        }
        if (hitKeys.length === 0 || anchor === null) {
          return;
        }
        context.report({
          node: anchor,
          messageId: 'handwrittenPaginationEnvelope',
          data: {
            keys: hitKeys.map((key) => `'${key}'`).join(', '),
            file: displayFile,
            line: anchor.loc.start.line,
          },
        });
      },
    };
  },
};
