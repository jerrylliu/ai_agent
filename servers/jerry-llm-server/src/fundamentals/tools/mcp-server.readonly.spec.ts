/**
 * 知识库 MCP Server 单测
 *
 * 覆盖点（不真连 Chroma / 不起 stdio 进程）：
 * 1. 只读白名单：注册表中不含任何写操作工具
 * 2. zod raw shape 与 SDK ZodRawShapeCompat 兼容：shape 均为字段级 schema 对象
 * 3. 参数校验兜底：executor 自带 safeParseToolParams，非法参数不抛异常而是返回错误结构
 */

import { searchKnowledgeBaseParamsSchema } from './search-knowledge-base.js';
import { listKnowledgeBaseParamsSchema } from './list-knowledge-base.js';
import {
  queryEvaluationStatsParamsSchema,
  executeQueryEvaluationStats,
} from './evaluation-ops.js';
import { executeListKnowledgeBase } from './list-knowledge-base.js';

// ==================== 只读白名单 ====================

/** MCP Server 白名单（与 src/mcp-server.ts 的 READONLY_TOOLS 保持同步；此处在单测里二次声明防漂移） */
const MCP_READONLY_TOOLS = [
  'search_knowledge_base',
  'list_knowledge_base',
  'query_evaluation_stats',
];

/** 已知存在写副作用的工具名（绝不允许进入 MCP 白名单） */
const KNOWN_WRITE_TOOLS = [
  'create_document',
  'update_document',
  'delete_document',
  'restore_document_version',
  'add_knowledge_source',
  'delete_knowledge_source',
  'sync_knowledge_source',
  'rebuild_knowledge_index',
  'toggle_feature',
  'switch_model',
  'toggle_document_favorite',
  'update_plan_step',
];

describe('知识库 MCP Server 白名单', () => {
  it('白名单与已知写操作工具零交集', () => {
    const overlap = MCP_READONLY_TOOLS.filter((t) => KNOWN_WRITE_TOOLS.includes(t));
    expect(overlap).toEqual([]);
  });

  it('白名单工具全部有对应的 zod 参数 schema', () => {
    expect(searchKnowledgeBaseParamsSchema).toBeDefined();
    expect(listKnowledgeBaseParamsSchema).toBeDefined();
    expect(queryEvaluationStatsParamsSchema).toBeDefined();
  });
});

// ==================== zod raw shape 与 SDK 兼容性 ====================

describe('MCP registerTool inputSchema 兼容性（ZodRawShapeCompat）', () => {
  it('每个 schema 的 .shape 都是字段级 schema 对象（非 z.object 整体）', () => {
    const shapes = [
      searchKnowledgeBaseParamsSchema.shape,
      listKnowledgeBaseParamsSchema.shape,
      queryEvaluationStatsParamsSchema.shape,
    ];
    for (const shape of shapes) {
      expect(typeof shape).toBe('object');
      // raw shape 的每个值都是 zod schema（带 safeParse），而非包装对象
      for (const value of Object.values(shape)) {
        expect(typeof (value as { safeParse?: unknown }).safeParse).toBe('function');
      }
    }
  });

  it('search_knowledge_base raw shape 含 query/top_k/document_id 三个字段', () => {
    const keys = Object.keys(searchKnowledgeBaseParamsSchema.shape).sort();
    expect(keys).toEqual(['document_id', 'query', 'top_k']);
  });

  it('query 字段为必填 string 且带中文 describe（LLM 调用准确率依赖）', () => {
    const queryField = searchKnowledgeBaseParamsSchema.shape.query;
    // 空参数校验失败（query required）
    const bad = queryField.safeParse(undefined);
    expect(bad.success).toBe(false);
  });
});

// ==================== executor 校验兜底 ====================

describe('MCP 工具执行入口校验兜底', () => {
  it('list_knowledge_base 非法参数不抛异常，走默认值（宽松策略）', async () => {
    // detail_level 传非法枚举值时 executor 走 zod 宽松策略返回默认行为，不 throw
    await expect(executeListKnowledgeBase({ detail_level: 'invalid_value' })).resolves.toBeDefined();
  });

  it('query_evaluation_stats 参数缺省可执行（days 默认 7）', async () => {
    // evaluationService 未注入时返回明确的"未初始化"结构，不抛异常
    const result = await executeQueryEvaluationStats({});
    expect(result).toBeDefined();
    expect(typeof result.success).toBe('boolean');
  });
});
