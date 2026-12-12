/**
 * 知识库 MCP Server（独立入口，方案 A）
 *
 * 把 TS 侧只读工具暴露为标准 MCP Server（stdio transport），
 * 让 Cursor / Claude Desktop / mcp_proxy 等任意 MCP 客户端
 * 能发现并调用知识库检索能力。
 *
 * 设计要点：
 *   - 业务逻辑零重写：直接复用 TOOLS 注册表里的 executor 与 zod 参数 schema，
 *     MCP 层只做协议转换（zod raw shape → registerTool，结果 → content blocks）
 *   - 只读安全边界：仅暴露不产生写副作用、不需要 HITL 确认的工具；
 *     create_document / delete_document 等写操作工具一律不注册
 *     ——外部 MCP 客户端没有 human-in-the-loop 机制
 *   - 不依赖 NestJS 容器：本入口不走 AppModule，
 *     需要的模块级依赖（evaluation-ops 的 service 注入）按工具实际需要跳过
 *   - stdio transport：由客户端（Cursor / mcp_proxy）spawn 本进程，
 *     生命周期归客户端管理，服务自身不监听端口
 *
 * 启动（一般不由人手动跑，而是配置进 MCP 客户端）：
 *   pnpm --filter jerry-llm-server mcp:start
 *
 * Cursor / Claude Desktop 配置示例：
 *   {
 *     "mcpServers": {
 *       "jerry-kb": {
 *         "command": "pnpm",
 *         "args": ["--dir", "E:/miaoma-ai-app/servers/jerry-llm-server", "mcp:start"]
 *       }
 *     }
 *   }
 */

import 'dotenv/config';

// ==================== 协议纯净守卫（必须先于一切模块加载） ====================
/**
 * stdio 模式下 stdout 是 JSON-RPC 协议通道：CryptoUtil/RuntimeConfig 等模块
 * 在 import 阶段就有旁路日志输出，静态 import 工具模块来不及拦截。
 * 因此这里先设门控标志（logger.ts 据此不创建 Console transport），
 * 再用动态 import 加载所有带副作用的模块。
 */
process.env.JERRY_MCP_STDIO = '1';

type LoggerModule = typeof import('./fundamentals/logger.js');
type SearchToolModule = typeof import('./fundamentals/tools/search-knowledge-base.js');
type ListToolModule = typeof import('./fundamentals/tools/list-knowledge-base.js');
type EvalToolModule = typeof import('./fundamentals/tools/evaluation-ops.js');

/** MCP content block 类型（与运行时 import 双包解耦，仅结构引用） */
type CallToolResult = {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
};

/** 动态加载的模块句柄（main() 里赋值，工具回调闭包引用） */
let loggerMod: LoggerModule;
let searchTool: SearchToolModule;
let listTool: ListToolModule;
let evalTool: EvalToolModule;

// ==================== 工具白名单（只读安全边界） ====================

/**
 * MCP 暴露的只读工具清单（声明式，第④项 Supervisor 的 AgentCard 可复用同一模式）。
 * 新增工具必须满足：① 只读无副作用；② 不需要 ToolContext（或可用 default 身份）；
 * ③ executor 入口自带 safeParseToolParams 校验。
 */
const READONLY_TOOLS = ['search_knowledge_base', 'list_knowledge_base', 'query_evaluation_stats'] as const;

// ==================== 工具结果 → MCP content blocks ====================

/**
 * 把工具结果对象序列化为 MCP content。
 * 统一输出单个 text block（JSON 字符串）：MCP 客户端（LLM）对结构化 JSON 的
 * 消费一致性最好；富文本多 block 形态对各客户端渲染不可控，不采用。
 */
function toJsonContent(result: unknown): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
  };
}

/** 把执行异常转为 MCP 错误结果（不抛出，避免 stdio 通道崩溃） */
function toErrorContent(err: unknown): CallToolResult {
  const message = err instanceof Error ? err.message : String(err);
  if (typeof loggerMod !== 'undefined') {
    loggerMod.logger.error('MCP 工具执行失败', { module: 'McpServer', error: message });
  }
  return { isError: true, content: [{ type: 'text', text: `工具执行失败: ${message}` }] };
}

// ==================== 服务构建 ====================

async function buildServer() {
  const { McpServer } = await import('@modelcontextprotocol/sdk/server/mcp.js');
  const server = new McpServer(
    { name: 'jerry-kb', version: '0.1.0' },
    {
      // ServerOptions 无 description 字段：能力说明通过每个 registerTool 的
      // title + description 进入客户端的 tools/list 响应
      capabilities: { tools: {} },
    },
  );

  if (READONLY_TOOLS.includes('search_knowledge_base')) {
    server.registerTool(
      'search_knowledge_base',
      {
        title: '知识库语义检索',
        description:
          '搜索知识库中与查询相关的文档内容。当问题可能涉及已上传文档、知识库信息时使用；不要对通用问题使用。',
        inputSchema: searchTool.searchKnowledgeBaseParamsSchema.shape,
      },
      async (params) => {
        try {
          const result = await searchTool.executeSearchKnowledgeBase(params);
          return toJsonContent(result);
        } catch (err) {
          return toErrorContent(err);
        }
      },
    );
  }

  if (READONLY_TOOLS.includes('list_knowledge_base')) {
    server.registerTool(
      'list_knowledge_base',
      {
        title: '知识库文档概览',
        description:
          '列出知识库所有文档概览。用户询问知识库有什么内容、有哪些文档时使用；具体内容查找请用 search_knowledge_base。',
        inputSchema: listTool.listKnowledgeBaseParamsSchema.shape,
      },
      async (params) => {
        try {
          const result = await listTool.executeListKnowledgeBase(params);
          return toJsonContent(result);
        } catch (err) {
          return toErrorContent(err);
        }
      },
    );
  }

  if (READONLY_TOOLS.includes('query_evaluation_stats')) {
    server.registerTool(
      'query_evaluation_stats',
      {
        title: '回答质量评估统计',
        description:
          '查询回答质量评估统计：点赞点踩分布、自动评估平均分、AI 质量判分（忠实率/相关率）与编造内容明细。按 default 用户身份查询。',
        inputSchema: evalTool.queryEvaluationStatsParamsSchema.shape,
      },
      async (params) => {
        try {
          // 外部 MCP 客户端没有会话身份，固定走 default 用户（与未登录 FC 口径一致）
          const result = await evalTool.executeQueryEvaluationStats(params, {
            userId: 'default',
          });
          return toJsonContent(result);
        } catch (err) {
          return toErrorContent(err);
        }
      },
    );
  }

  return server;
}

// ==================== 启动 ====================

async function main(): Promise<void> {
  // 门控标志已设（模块顶部），此处动态加载全部带副作用的模块
  loggerMod = await import('./fundamentals/logger.js');
  [searchTool, listTool, evalTool] = await Promise.all([
    import('./fundamentals/tools/search-knowledge-base.js'),
    import('./fundamentals/tools/list-knowledge-base.js'),
    import('./fundamentals/tools/evaluation-ops.js'),
  ]);
  const { StdioServerTransport } = await import(
    '@modelcontextprotocol/sdk/server/stdio.js'
  );
  const server = await buildServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  loggerMod.logger.info('知识库 MCP Server 已启动（stdio）', {
    module: 'McpServer',
    tools: READONLY_TOOLS.join(', '),
  });

  // 优雅退出：stdio 断开（客户端关闭）或进程信号时落盘日志
  const shutdown = async (reason: string): Promise<void> => {
    loggerMod.logger.info('知识库 MCP Server 退出', { module: 'McpServer', reason });
    await server.close().catch(() => undefined);
    await loggerMod.closeLogger();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  // stdin 关闭 = 客户端断开，stdio 模式的标准退出信号
  process.stdin.on('end', () => void shutdown('client disconnected'));
}

main().catch(async (err) => {
  if (typeof loggerMod !== 'undefined') {
    loggerMod.logger.error('MCP Server 启动失败', {
      module: 'McpServer',
      error: err instanceof Error ? err.message : String(err),
      stack: err instanceof Error ? err.stack?.substring(0, 500) : undefined,
    });
    await loggerMod.closeLogger();
  } else {
    // logger 未加载成功的极端场景：走 stderr（不影响 stdout 协议通道）
    console.error('MCP Server 启动失败:', err);
  }
  process.exit(1);
});
