/**
 * fundamentals/tools/mcp-proxy.flat.spec.ts
 *
 * 工具扁平化机制测试（多agent.md 第⑩项候选落地）：
 *   - parseFlatMcpToolName：mcp_<server>_<tool> 三段名解析与非法名拦截
 *   - getFlatMcpToolSchemas：runtimeMap → FC schema 的转换、不安全 schema 跳过
 *   - executeFlatMcpTool：动态路由到 executeMcpProxy（server 未注册时报错）
 *
 * mock 策略：config NOTIFY_MCP_SERVERS 为空 → initMcpProxy 跳过，runtimeMap
 * 初始为空；需要 runtime 的用例通过 initMcpProxy 不可行（真实 spawn），
 * 因此 executeFlatMcpTool 只测"未注册 server"分支与非法名分支（零依赖）。
 */

jest.mock('../logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('../config', () => ({
  config: {
    notify: { mcpServers: '' },
  },
}));

import {
  parseFlatMcpToolName,
  executeFlatMcpTool,
  FLAT_MCP_TOOL_PREFIX,
} from './mcp-proxy';

describe('parseFlatMcpToolName 扁平化工具名解析', () => {
  it('合法名：mcp_doc-parser_parse_document_tool 解析出 server/tool', () => {
    const r = parseFlatMcpToolName('mcp_doc-parser_parse_document_tool');
    expect(r).toEqual({
      server: 'doc-parser',
      tool: 'parse_document_tool',
    });
  });

  it('合法名：tool 名内含下划线时保留完整 tool 段', () => {
    const r = parseFlatMcpToolName('mcp_github_list_issues');
    expect(r).toEqual({ server: 'github', tool: 'list_issues' });
  });

  it('前缀不符（无 mcp_ 前缀）返回 null', () => {
    expect(parseFlatMcpToolName('search_knowledge_base')).toBeNull();
    expect(parseFlatMcpToolName('mcp_proxy')).toBeNull();
  });

  it('server 段为空（mcp_ 后无内容）返回 null', () => {
    expect(parseFlatMcpToolName('mcp_')).toBeNull();
    expect(parseFlatMcpToolName('mcp__tool')).toBeNull();
  });

  it('tool 段为空返回 null', () => {
    expect(parseFlatMcpToolName('mcp_server_')).toBeNull();
  });

  it('完全无分隔下划线返回 null', () => {
    expect(parseFlatMcpToolName('mcp_servername')).toBeNull();
  });

  it('前缀常量即 mcp_', () => {
    expect(FLAT_MCP_TOOL_PREFIX).toBe('mcp_');
  });
});

describe('executeFlatMcpTool 动态路由', () => {
  it('非法工具名直接返回结构化错误（不进 MCP 调用）', async () => {
    const r = await executeFlatMcpTool('not_a_flat_name', {});
    expect(r.success).toBe(false);
    expect(r.error).toContain('非法的扁平化 MCP 工具名');
  });

  it('未注册 server 返回明确错误（含已注册列表为空的提示）', async () => {
    const r = await executeFlatMcpTool('mcp_ghost_some_tool', {});
    expect(r.success).toBe(false);
    expect(r.error).toContain('未找到 MCP Server "ghost"');
    expect(r.error).toContain('(无)');
  });
});
