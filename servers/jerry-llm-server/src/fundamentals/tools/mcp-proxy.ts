/**
 * mcp_proxy 工具 —— 接入 Anthropic MCP（Model Context Protocol）生态
 *
 * 设计目标：
 *   把任意符合 MCP 协议的 Server（GitHub、Filesystem、Slack、Notion 等）
 *   通过一个统一入口暴露给 Agent，实现"接一次客户端 = 白嫖一整个生态"。
 *
 * 实现方式：
 *   - 启动时根据 NOTIFY_MCP_SERVERS 环境变量初始化所有 MCP Server 客户端
 *     （配置格式：JSON 数组，每个 server 含 name + command + args）
 *   - 通过 stdio transport 与 MCP Server 通信（最常见的 MCP 部署方式）
 *   - 启动后调用 client.listTools() 拉取每个 server 暴露的工具
 *   - 对外暴露一个虚拟工具 mcp_proxy(server, tool, arguments)，
 *     由它路由到具体的 MCP Server.callTool()
 *
 * 安全考量：
 *   - 工具被注册到 HITL，每次调用前用户确认（MCP Server 可能执行写操作）
 *   - MCP Server 进程崩溃不影响主服务，调用失败返回明确错误信息
 *   - 启动初始化失败的 server 自动跳过，不阻塞服务启动
 *
 * 备注：
 *   实际生产可考虑给每个 MCP 工具单独注册一个 schema（更原生）；
 *   本实现采用"单一代理工具 + tool 名作为参数"的方式，规避动态 schema 注册的复杂度，
 *   适合个人项目快速落地。
 */

import { z } from 'zod';
import { logger } from '../logger';
import { config } from '../config';
import { safeParseToolParams } from './_helpers';

// ==================== 类型定义 ====================

/** 单个 MCP Server 配置项（来自 NOTIFY_MCP_SERVERS） */
interface McpServerConfig {
  /** Server 的逻辑名称（Agent 调用时使用） */
  name: string;
  /** 启动命令，例如 "npx" */
  command: string;
  /** 命令参数，例如 ["-y", "@modelcontextprotocol/server-filesystem", "/path"] */
  args: string[];
  /** 可选：传给子进程的环境变量 */
  env?: Record<string, string>;
}

/** MCP Server 运行时状态 */
interface McpServerRuntime {
  config: McpServerConfig;
  /** MCP SDK 的 Client 实例（any 类型避免对未安装包的强依赖） */
  client: any;
  /** 该 server 暴露的工具列表（缓存） */
  tools: Array<{ name: string; description?: string; inputSchema?: any }>;
}

// ==================== 模块状态 ====================

/** 全局运行时表：name -> McpServerRuntime */
const runtimeMap = new Map<string, McpServerRuntime>();

/** 是否完成初始化 */
let initialized = false;

/** MCP 初始化流程是否已完成 */
let initializationCompleted = false;

/** 工具是否可用：至少一个 MCP Server 通过健康检查 */
let mcpAvailable = false;

// ==================== 配置解析 ====================

/**
 * NOTIFY_MCP_SERVERS 环境变量的 zod schema
 *
 * 用 looseObject + 数组：每个 server 至少要有 name + command，args/env 可选
 */
const McpServerEntrySchema = z.looseObject({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
});

const McpServersConfigSchema = z.array(McpServerEntrySchema);

/**
 * 解析 NOTIFY_MCP_SERVERS 环境变量，必须是合法 JSON 数组
 * 失败时返回空数组，不抛异常（避免启动崩溃）
 */
function parseMcpServersConfig(): McpServerConfig[] {
  const raw = config.notify.mcpServers;
  if (!raw || !raw.trim()) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    logger.error('mcp_proxy：NOTIFY_MCP_SERVERS JSON 解析失败', {
      module: 'Tool:McpProxy',
      error: (e as Error).message,
    });
    return [];
  }

  const result = McpServersConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`)
      .join('; ');
    logger.warn('mcp_proxy：NOTIFY_MCP_SERVERS 结构不符合预期', {
      module: 'Tool:McpProxy',
      issues,
    });
    return [];
  }

  // schema 已经保证 name/command 不为空，args/env 可选；强转为内部类型
  return result.data.map((entry) => ({
    name: entry.name,
    command: entry.command,
    args: entry.args ?? [],
    env: entry.env,
  }));
}

function updateMcpAvailability(): void {
  mcpAvailable = runtimeMap.size > 0;
}

async function removeRuntime(server: string, reason: string): Promise<void> {
  const runtime = runtimeMap.get(server);
  if (!runtime) return;

  runtimeMap.delete(server);
  updateMcpAvailability();

  try {
    await runtime.client.close();
  } catch (e: any) {
    logger.warn('mcp_proxy：移除 Server 时关闭客户端失败', {
      module: 'Tool:McpProxy',
      server,
      error: e.message,
    });
  }

  logger.warn('mcp_health: Server 调用失败已自动摘除（探活摘除）', {
    module: 'Tool:McpProxy',
    server,
    reason,
    // 摘除后扁平化 schema / mcp_proxy enum / 可用工具名单随下次请求自动收缩
    remainingServers: Array.from(runtimeMap.keys()).join(',') || '(无)',
  });
}

// ==================== 初始化 ====================

/**
 * 初始化所有 MCP Server 客户端
 * - 动态 import @modelcontextprotocol/sdk 避免未安装时模块加载报错
 * - 单个 server 启动失败不影响其他 server
 * - 每个 server 启动成功后立即拉取一次 tools/list 缓存到 runtime
 */
export async function initMcpProxy(): Promise<void> {
  if (initialized) return;
  initialized = true;

  const servers = parseMcpServersConfig();
  if (servers.length === 0) {
    logger.info('mcp_proxy：未配置任何 MCP Server，跳过初始化', {
      module: 'Tool:McpProxy',
    });
    mcpAvailable = false;
    initializationCompleted = true;
    return;
  }

  // 动态 import：避免未安装包时 require 阶段报错
  let Client: any;
  let StdioClientTransport: any;
  try {
    // SDK 子路径采用 ESM 格式，注意保留 .js 后缀
    const clientMod = await import('@modelcontextprotocol/sdk/client/index.js');
    const transportMod =
      await import('@modelcontextprotocol/sdk/client/stdio.js');
    Client = clientMod.Client;
    StdioClientTransport = transportMod.StdioClientTransport;
  } catch (e: any) {
    logger.error(
      'mcp_proxy：@modelcontextprotocol/sdk 未安装或加载失败，工具不可用',
      {
        module: 'Tool:McpProxy',
        error: e.message,
      },
    );
    mcpAvailable = false;
    initializationCompleted = true;
    return;
  }

  // 串行初始化：MCP Server 子进程启动有 IO 开销，串行更稳定
  for (const cfg of servers) {
    try {
      // 通过 stdio 与子进程通信：transport 内部会 spawn 子进程
      const transport = new StdioClientTransport({
        command: cfg.command,
        args: cfg.args,
        env: cfg.env,
      });
      // Client 名字仅用于身份标识，对功能无影响
      const client = new Client(
        { name: 'jerry-llm-server', version: '1.0.0' },
        { capabilities: {} },
      );
      await client.connect(transport);

      // 拉取 tools/list 作为健康检查：连接成功但无法列出工具时视为不可用
      const listResp = await client.listTools();
      const tools = (listResp?.tools || []).map((t: any) => ({
        name: t.name,
        description: t.description,
        inputSchema: t.inputSchema,
      }));

      if (tools.length === 0) {
        await client.close();
        logger.warn('mcp_proxy：Server 未暴露任何工具，已跳过', {
          module: 'Tool:McpProxy',
          server: cfg.name,
        });
        continue;
      }

      runtimeMap.set(cfg.name, { config: cfg, client, tools });
      updateMcpAvailability();
      logger.info('mcp_proxy：Server 健康检查通过，初始化成功', {
        module: 'Tool:McpProxy',
        server: cfg.name,
        toolsCount: tools.length,
        toolNames: tools.map((t: any) => t.name).join(','),
      });
    } catch (e: any) {
      // 单个 server 失败不影响整体
      logger.error('mcp_proxy：Server 初始化失败，已跳过', {
        module: 'Tool:McpProxy',
        server: cfg.name,
        error: e.message,
      });
    }
  }

  updateMcpAvailability();
  initializationCompleted = true;
  logger.info('mcp_proxy：初始化完成', {
    module: 'Tool:McpProxy',
    activeServers: Array.from(runtimeMap.keys()).join(','),
    mcpAvailable,
  });
}

/**
 * 配置校验：本工具的"可用性"在 initMcpProxy 完成后才能确定
 * 这里仅做配置存在性检查，便于 buildToolsMap 阶段判断
 */
export function validateMcpProxyConfig(): boolean {
  const servers = parseMcpServersConfig();
  if (servers.length === 0) {
    logger.info('mcp_proxy 工具未配置：NOTIFY_MCP_SERVERS 为空', {
      module: 'Tool:McpProxy',
    });
    return false;
  }
  return true;
}

export function isMcpProxyAvailable(): boolean {
  if (!initializationCompleted) {
    return validateMcpProxyConfig();
  }
  return mcpAvailable;
}

// ==================== 工具扁平化（企业级实践，多agent.md 第⑩项候选落地） ====================

/**
 * 工具扁平化：把每个 MCP 工具直接注册成独立的 FC 工具。
 *
 * 为什么（审查后企业级对标结论）：
 *   mcp_proxy 这种"聚合转发工具"让模型面对一本又长又易过期的聚合手册，
 *   server/tool 两层间接是幻觉土壤（真实事故：模型看到描述里的"Filesystem"举例，
 *   幻觉出 server: filesystem 拒答本地文件解析）。扁平化后模型直接看到
 *   parse_document_tool(path, ocr) 这样的原生签名，间接层错误从结构上消失。
 *
 * 命名规则：`mcp_<server>_<tool>` 三段下划线，保证跨 server 全局唯一且可溯源。
 *
 * 兜底：mcp_proxy 聚合入口保留（schema 惰性求值 + enum 约束），
 * 承接无法安全转换 inputSchema 的工具（见 isSchemaSafeToFlatten）。
 */

/** 扁平化工具名前缀（与 mcp_proxy 的 executor 内路由逻辑共用） */
export const FLAT_MCP_TOOL_PREFIX = 'mcp_';

/**
 * 从扁平化工具名解析回 (server, tool)。
 *
 * 协议约束：server 名不得含下划线（getFlatMcpToolSchemas 会跳过此类 server），
 * 因此「第一个下划线」必然位于 server 与 tool 之间；tool 名可含下划线。
 * @returns null 表示不是合法的扁平化工具名
 */
export function parseFlatMcpToolName(
  flatName: string,
): { server: string; tool: string } | null {
  if (!flatName.startsWith(FLAT_MCP_TOOL_PREFIX)) return null;
  const rest = flatName.slice(FLAT_MCP_TOOL_PREFIX.length);
  // 至少要有 server_tool 两段（server 名和 tool 名都不允许为空段）
  const sep = rest.indexOf('_');
  if (sep <= 0 || sep === rest.length - 1) return null;
  return { server: rest.slice(0, sep), tool: rest.slice(sep + 1) };
}

/**
 * 判断 MCP 工具的 inputSchema 是否能安全转成 FC parameters：
 *   - 缺失/非 object 类型 → 不安全（FC schema 需要 object 形状的 parameters）
 *   - properties 非对象 → 不安全（部分 server 会给最简 schema）
 * 不安全的工具继续走 mcp_proxy 聚合入口兜底。
 */
function isSchemaSafeToFlatten(inputSchema: any): boolean {
  return (
    !!inputSchema &&
    inputSchema.type === 'object' &&
    typeof inputSchema.properties === 'object' &&
    inputSchema.properties !== null
  );
}

/**
 * 构建 mcp_proxy 的 schema
 * 把所有 MCP Server 的工具列表展示在 description 中，
 * 让 LLM 能感知到具体可调用的工具集合
 */
export function buildMcpProxySchema(): any {
  // 把所有 server 的工具汇总成 "server.tool: description" 列表
  const lines: string[] = [];
  const serverNames: string[] = [];
  const toolNames: string[] = [];
  for (const [serverName, runtime] of runtimeMap.entries()) {
    serverNames.push(serverName);
    for (const t of runtime.tools) {
      toolNames.push(t.name);
      lines.push(
        `- ${serverName}.${t.name}${t.description ? `：${t.description}` : ''}`,
      );
    }
  }
  const toolList =
    lines.length > 0
      ? lines.join('\n')
      : '（暂无可用工具，请检查 MCP Server 是否启动成功）';

  return {
    type: 'function' as const,
    function: {
      name: 'mcp_proxy',
      description: `调用已接入的 MCP 外部工具（由服务端执行，无需客户端具备对应能力）。
当前已接入的工具（下列 server/tool 即全部可用范围，不要假设存在其他 server）：
${toolList}
调用方式：传入 server（MCP Server 名称）+ tool（工具名）+ arguments（工具参数对象）。
注意：列表内的工具独立完成全部工作（例如文档解析工具由服务端直接读取传入的本地路径），不需要也不依赖任何未列出的其他 server。
优先使用以 mcp_ 开头的同名独立工具（签名更精确）；仅当独立工具不可用时才走本入口。`,
      parameters: {
        type: 'object',
        properties: {
          server: {
            type: 'string',
            description: 'MCP Server 名称，必须是已配置的 server 之一',
            // 治本约束（审查修正）：server 取值用 enum 锁死在已注册范围内，
            // 模型在 schema 层面就选不出未注册的 server（此前为自由字符串，
            // 只能靠运行时报错事后拦截，幻觉调用 filesystem 之类的名字会直接漏出去）
            ...(serverNames.length > 0 ? { enum: serverNames } : {}),
          },
          tool: {
            type: 'string',
            description: 'MCP Server 暴露的工具名',
            // 工具名跨 server 扁平枚举（同名工具由运行时 server.tool 配对校验兜底）
            ...(toolNames.length > 0 ? { enum: toolNames } : {}),
          },
          arguments: {
            type: 'object',
            description:
              '传给 MCP 工具的参数对象，结构由具体工具的 inputSchema 决定',
          },
        },
        required: ['server', 'tool'],
      },
    },
  };
}

/**
 * 构建所有扁平化的 MCP 工具 schema（每次调用现算，反映 runtimeMap 当前状态）。
 *
 * 返回 OpenAI function calling 格式：
 *   { type: 'function', function: { name, description, parameters } }
 * parameters 直接透传 MCP 工具自带的 inputSchema（JSON Schema 格式天然兼容），
 * 模型看到的是精确到每个参数的原生签名。
 */
export function getFlatMcpToolSchemas(): any[] {
  const schemas: any[] = [];
  for (const [serverName, runtime] of runtimeMap.entries()) {
    // server 名含下划线时无法用「第一个下划线」可靠切分 mcp_<server>_<tool>，
    // 且 server=a + tool=b_c 与 server=a_b + tool=c 会碰撞成同名工具。
    // 此类 server 不扁平化，统一走 mcp_proxy 聚合入口兜底。
    if (serverName.includes('_')) {
      logger.info('mcp_proxy：server 名含下划线，跳过扁平化以免工具名解析错位', {
        module: 'Tool:McpProxy',
        server: serverName,
      });
      continue;
    }
    for (const t of runtime.tools) {
      if (!isSchemaSafeToFlatten(t.inputSchema)) {
        // 不安全的 schema 留给 mcp_proxy 兜底，不生成扁平化工具
        logger.info('mcp_proxy：工具 inputSchema 不符合 object 形状，跳过扁平化', {
          module: 'Tool:McpProxy',
          server: serverName,
          tool: t.name,
        });
        continue;
      }
      schemas.push({
        type: 'function' as const,
        function: {
          name: `${FLAT_MCP_TOOL_PREFIX}${serverName}_${t.name}`,
          description:
            t.description ||
            `MCP 工具 ${serverName}.${t.name}（来自 MCP Server ${serverName}）`,
          parameters: t.inputSchema,
        },
      });
    }
  }
  return schemas;
}

/**
 * 扁平化 MCP 工具的执行入口（注册进 ToolRegistry 时使用）。
 * 内部复用 executeMcpProxy 的完整校验与错误处理链路（含探活摘除），
 * 入参即 MCP 工具的原生 arguments 对象。
 */
export async function executeFlatMcpTool(
  flatName: string,
  rawParams: unknown,
): Promise<McpProxyResult> {
  const parsed = parseFlatMcpToolName(flatName);
  if (!parsed) {
    return {
      success: false,
      error: `非法的扁平化 MCP 工具名: ${flatName}`,
    };
  }
  return executeMcpProxy({
    server: parsed.server,
    tool: parsed.tool,
    arguments: rawParams,
  });
}

// ==================== 类型 ====================

/**
 * mcp_proxy 入口形状的 zod schema
 *
 * 注意：这里只做"形状兜底校验"——
 *   - server / tool 的具体可选值由运行时 runtimeMap 决定，无法在静态 schema 中枚举
 *   - arguments 是任意 JSON 对象，由具体 MCP Tool 的 inputSchema 决定，本工具不做内部校验
 * 因此该 schema 不传递给 LLM（FC schema 仍由 buildMcpProxySchema() 动态生成），
 * 仅在 executor 入口防御 LLM 漏传字段或类型错误的情况。
 */
export const mcpProxyParamsSchema = z.object({
  server: z
    .string()
    .min(1)
    .describe('MCP Server 名称，必须是已配置的 server 之一'),
  tool: z.string().min(1).describe('MCP Server 暴露的工具名'),
  arguments: z
    .record(z.string(), z.unknown())
    .optional()
    .describe('传给 MCP 工具的参数对象，结构由具体工具的 inputSchema 决定'),
});

export type McpProxyParams = z.infer<typeof mcpProxyParamsSchema>;

export interface McpProxyResult {
  success: boolean;
  /** MCP 工具返回的内容数组（结构由 MCP 协议定义） */
  content?: any[];
  /** 是否被 MCP Server 标记为错误结果 */
  isError?: boolean;
  error?: string;
}

// ==================== 主入口 ====================

/**
 * 路由调用到具体的 MCP Server
 *   1. 找到 server runtime
 *   2. 校验 tool 是否存在（fail fast，避免把错误参数传给 MCP）
 *   3. 调用 client.callTool() 转发参数
 *   4. 包装返回值
 */
export async function executeMcpProxy(
  rawParams: unknown,
): Promise<McpProxyResult> {
  // 入口兜底：校验入参形状（server/tool 必填、arguments 必须为对象）
  // 不校验 server / tool 的具体值，因为这些是动态注册的，由 runtimeMap 在下方做检查
  const parsed = safeParseToolParams(mcpProxyParamsSchema, rawParams);
  if (!parsed.success) {
    logger.warn('mcp_proxy：入口参数形状校验失败', {
      module: 'Tool:McpProxy',
      error: parsed.error,
    });
    return {
      success: false,
      error: `参数校验失败: ${parsed.error}`,
    };
  }
  const params = parsed.data;

  // 兜底：未初始化时尝试懒加载（避免 onModuleInit 顺序问题）
  if (!initialized) {
    await initMcpProxy();
  }

  const runtime = runtimeMap.get(params.server);
  if (!runtime) {
    // 幻觉监控（企业级实践：结构化错误码 + 上下文，Loki 按 mcp_hallucination 聚合告警）
    logger.warn('mcp_hallucination: 模型调用了未注册的 MCP Server', {
      module: 'Tool:McpProxy',
      errorCode: 'MCP_SERVER_NOT_FOUND',
      requestedServer: params.server,
      requestedTool: params.tool,
      registeredServers: Array.from(runtimeMap.keys()).join(', ') || '(无)',
    });
    return {
      success: false,
      error: `未找到 MCP Server "${params.server}"，已注册：${Array.from(runtimeMap.keys()).join(', ') || '(无)'}`,
    };
  }

  const toolMeta = runtime.tools.find((t) => t.name === params.tool);
  if (!toolMeta) {
    // 幻觉监控：server 存在但 tool 名对不上（同为模型幻觉的常见形态）
    logger.warn('mcp_hallucination: 模型调用了未注册的 MCP 工具', {
      module: 'Tool:McpProxy',
      errorCode: 'MCP_TOOL_NOT_FOUND',
      requestedServer: params.server,
      requestedTool: params.tool,
      registeredTools:
        runtime.tools.map((t) => t.name).join(', ') || '(无)',
    });
    return {
      success: false,
      error: `Server "${params.server}" 不暴露工具 "${params.tool}"，可用工具：${runtime.tools.map((t) => t.name).join(', ')}`,
    };
  }

  logger.info('mcp_proxy：开始调用 MCP 工具', {
    module: 'Tool:McpProxy',
    server: params.server,
    tool: params.tool,
    argsPreview: JSON.stringify(params.arguments || {}).substring(0, 200),
  });

  try {
    // MCP SDK 的 callTool 返回 { content: [...], isError?: boolean }
    const resp = await runtime.client.callTool({
      name: params.tool,
      arguments: params.arguments || {},
    });

    const result: McpProxyResult = {
      success: !resp.isError,
      content: resp.content,
      isError: resp.isError,
    };
    logger.info('mcp_proxy：调用完成', {
      module: 'Tool:McpProxy',
      server: params.server,
      tool: params.tool,
      isError: !!resp.isError,
    });
    return result;
  } catch (e: any) {
    logger.error('mcp_proxy：调用失败', {
      module: 'Tool:McpProxy',
      server: params.server,
      tool: params.tool,
      error: e.message,
    });
    await removeRuntime(params.server, e.message || String(e));
    return { success: false, error: e.message || String(e) };
  }
}

/**
 * 关闭所有 MCP 客户端（用于服务优雅关闭）
 * 当前未在 main.ts 接入，留作扩展点
 */
export async function shutdownMcpProxy(): Promise<void> {
  for (const [name, runtime] of runtimeMap.entries()) {
    try {
      await runtime.client.close();
      logger.info('mcp_proxy：Server 已关闭', {
        module: 'Tool:McpProxy',
        server: name,
      });
    } catch (e: any) {
      logger.warn('mcp_proxy：Server 关闭失败', {
        module: 'Tool:McpProxy',
        server: name,
        error: e.message,
      });
    }
  }
  runtimeMap.clear();
  initialized = false;
  initializationCompleted = false;
  mcpAvailable = false;
}
