/** 任务图执行引擎单测：全部外部依赖 mock，只验证编排与失败处理逻辑 */

const board: Array<{ title: string; content: string }> = [];
const sendAgentNode = jest.fn();
const sendFileCard = jest.fn();
const sendDocumentFailed = jest.fn();
const saveSessionAssets = jest.fn().mockResolvedValue(undefined);
const saveOrchestrationSnapshot = jest.fn().mockResolvedValue(undefined);
const executeSearchWeb = jest.fn();
const executeSearchKnowledgeBase = jest.fn();
const executeGenerateDocument = jest.fn();

jest.mock('../blackboard.js', () => ({
  appendBlackboardEntry: jest.fn(async (_runId: string, entry: { title: string; content: string }) => {
    board.push(entry);
  }),
  getBlackboardEntries: jest.fn(async () => board.slice()),
  renderBlackboardForPrompt: jest.fn(
    (entries: Array<{ content: string }>, _limit?: number) =>
      entries.map((entry) => entry.content).join('\n\n'),
  ),
  clearBlackboard: jest.fn(async () => {
    board.length = 0;
  }),
}));

jest.mock('../sse-writer.js', () => ({
  sendAgentNode: (...args: unknown[]) => sendAgentNode(...args),
  sendContent: jest.fn(),
  sendFileCard: (...args: unknown[]) => sendFileCard(...args),
  sendDocumentFailed: (...args: unknown[]) => sendDocumentFailed(...args),
  sendOrchestrationPlan: jest.fn(),
  sendTaskPlan: jest.fn(),
  startHeartbeat: jest.fn().mockReturnValue({}),
  stopHeartbeat: jest.fn(),
}));

jest.mock('../session-assets.js', () => ({
  saveSessionAssets: (...args: unknown[]) => saveSessionAssets(...args),
}));

jest.mock('../tools/search-web.js', () => ({
  executeSearchWeb: (...args: unknown[]) => executeSearchWeb(...args),
}));
jest.mock('../tools/search-knowledge-base.js', () => ({
  executeSearchKnowledgeBase: (...args: unknown[]) => executeSearchKnowledgeBase(...args),
}));
jest.mock('../tools/generate-document.js', () => ({
  executeGenerateDocument: (...args: unknown[]) => executeGenerateDocument(...args),
}));
jest.mock('../orchestrator/plan-store.js', () => ({
  saveOrchestrationSnapshot: (...args: unknown[]) => saveOrchestrationSnapshot(...args),
}));

const mockInvoke = jest.fn();
jest.mock('../model-provider.js', () => ({
  createRateLimitedLLM: jest.fn(() => ({ invoke: (...args: unknown[]) => mockInvoke(...args) })),
  buildModelConfig: jest.fn(() => ({})),
  getCurrentModelId: jest.fn(() => 'test-model'),
}));

import { AIMessage } from '@langchain/core/messages';
import { TaskGraphError, runTaskGraph } from './engine.js';
import type { TaskPlan } from './schema.js';

const KB_HIT = {
  results: [{ content: '知识库片段', source: '企业级指南.md', score: 0.9, documentId: 'doc-1', versionId: 'v1' }],
  total: 1,
  query: '',
};
const WEB_HIT = {
  results: [{ title: '网页结果', url: 'https://example.com', snippet: '摘要' }],
  total: 1,
  query: '',
  engine: 'search_std',
};
const NO_HIT = { results: [], total: 0, query: '', engine: 'search_std' };

/** 检索×2 → 对比 → 文档 → 汇总（用户实际用例的计划形态） */
function buildPlan(): TaskPlan {
  return {
    runId: 'run-1',
    mode: 'multi',
    nodes: [
      { nodeId: 's1', kind: 'retrieve', title: '检索：A', instruction: '检索并整理以下主题的关键信息：A', capability: 'retrieve.mixed', dependsOn: [], optional: false },
      { nodeId: 's2', kind: 'retrieve', title: '检索：B', instruction: '检索并整理以下主题的关键信息：B', capability: 'retrieve.mixed', dependsOn: [], optional: false },
      { nodeId: 's3', kind: 'reason', title: '对比分析', instruction: '对比', capability: 'llm.reason', dependsOn: ['s1', 's2'], optional: false },
      { nodeId: 's4', kind: 'tool', title: '生成文档', instruction: '把上游分析结果整理成文档正文：T', capability: 'tool.generate_document', dependsOn: ['s3'], optional: false, format: 'docx' },
      { nodeId: 'synthesizer', kind: 'synthesize', title: '汇总', instruction: '汇总', capability: 'llm.synthesize', dependsOn: ['s4'], optional: false },
    ],
    budget: { maxRounds: 1, deadlineMs: 60_000 },
    source: 'compiler',
  };
}

function createRes() {
  return { writableEnded: false, write: jest.fn(), end: jest.fn() } as never;
}

/** 某个节点最近一次事件 */
function lastEvent(nodeId: string) {
  const calls = sendAgentNode.mock.calls.map((call) => call[1] as { node: string; phase: string; ok?: boolean; detail?: string });
  return calls.filter((event) => event.node === nodeId).at(-1);
}

describe('task-graph/engine', () => {
  beforeEach(() => {
    board.length = 0;
    jest.clearAllMocks();
    executeSearchWeb.mockResolvedValue({ ...WEB_HIT });
    executeSearchKnowledgeBase.mockResolvedValue({ ...KB_HIT });
    executeGenerateDocument.mockResolvedValue({
      success: true,
      key: 'k1',
      filename: '对比.docx',
      format: 'docx',
      sizeBytes: 10,
      downloadUrl: '/d',
      previewUrl: '/p',
      expiresAt: 1,
    });
    // 模型回复带上它看到的最后一段材料标题，便于断言"喂了什么"
    mockInvoke.mockImplementation(async (messages: Array<{ content: string }>) => ({
      content: `回答(${messages.at(-1)?.content.includes('知识库片段') ? '有材料' : '无材料'})`,
      usage_metadata: { input_tokens: 10, output_tokens: 5 },
    }));
  });

  it('成功路径：并行检索 → 分析 → 出文件 → 汇总文本作为最终回答', async () => {
    const res = createRes();
    const onUsageComplete = jest.fn();
    const result = await runTaskGraph({
      question: '先查A再查B最后生成对比文档',
      history: [],
      plan: buildPlan(),
      res,
      userId: 'u1',
      sessionId: 's-session',
      onUsageComplete,
    });

    expect(result).toBeInstanceOf(AIMessage);
    expect(String(result?.content)).toBe('回答(有材料)');
    // 两个检索节点同层并行：两个 start 都先于任意一个 end
    const order = sendAgentNode.mock.calls.map((call) => {
      const event = call[1] as { node: string; phase: string };
      return `${event.node}:${event.phase}`;
    });
    expect(order.slice(0, 2)).toEqual(['s1:start', 's2:start']);
    // 检索同时查了知识库与联网
    expect(executeSearchKnowledgeBase).toHaveBeenCalledWith(
      { query: 'A', top_k: 5 },
      { sessionId: 's-session' },
    );
    // 文档正文来自分析节点产物，而不是检索原文或用户原话
    const documentParams = executeGenerateDocument.mock.calls[0][0] as { content: string; format: string };
    expect(documentParams.content).toBe('回答(有材料)');
    expect(documentParams.format).toBe('docx');
    expect(sendFileCard).toHaveBeenCalledTimes(1);
    // 文件卡片随用量上抛，供服务端落库归属到本条 assistant 消息
    expect(onUsageComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        fileCards: [
          expect.objectContaining({ key: 'k1', filename: '对比.docx' }),
        ],
      }),
    );
    // 与 FC 路径一致：产物登记到会话资产缓存/资产注册表，供下一轮引用
    expect(saveSessionAssets).toHaveBeenCalledWith('s-session', [], [], [], [
      { key: 'k1', filename: '对比.docx', format: 'docx' },
    ]);
    // 用量口径：命中知识库即标记，并带上命中的文档
    expect(onUsageComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'task-graph',
        inputTokens: 20,
        usedKnowledgeBase: true,
        retrievedDocumentIds: ['doc-1'],
      }),
    );
    expect(saveOrchestrationSnapshot).toHaveBeenCalledWith(
      's-session',
      expect.objectContaining({ status: 'done' }),
    );
    expect(board).toHaveLength(0);
  });

  it('检索全部失败：下游分析与文档节点跳过，整单失败（不产出无依据的文档）', async () => {
    executeSearchWeb.mockResolvedValue({ ...NO_HIT });
    executeSearchKnowledgeBase.mockResolvedValue({ results: [], total: 0, query: '' });

    await expect(
      runTaskGraph({ question: 'q', history: [], plan: buildPlan(), res: createRes() }),
    ).rejects.toBeInstanceOf(TaskGraphError);

    expect(executeGenerateDocument).not.toHaveBeenCalled();
    expect(mockInvoke).not.toHaveBeenCalled();
    expect(lastEvent('s3')?.ok).toBe(false);
    expect(lastEvent('s3')?.detail).toContain('上游步骤未成功');
    expect(lastEvent('s4')?.ok).toBe(false);
    expect(lastEvent('synthesizer')?.detail).toBe('没有任何可汇总的产物');
    expect(sendFileCard).not.toHaveBeenCalled();
    expect(saveOrchestrationSnapshot).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ status: 'failed' }),
    );
  });

  it('一侧检索失败：对比与文档跳过，汇总如实说明缺口', async () => {
    executeSearchWeb.mockResolvedValue({ ...NO_HIT });
    executeSearchKnowledgeBase.mockResolvedValueOnce({ ...KB_HIT }).mockResolvedValueOnce({ results: [], total: 0, query: '' });

    const result = await runTaskGraph({ question: 'q', history: [], plan: buildPlan(), res: createRes() });

    expect(lastEvent('s1')?.ok).toBe(true);
    expect(lastEvent('s2')?.ok).toBe(false);
    expect(lastEvent('s3')?.ok).toBe(false);
    expect(executeGenerateDocument).not.toHaveBeenCalled();
    // 汇总节点容忍上游失败，但必须把失败情况告诉模型
    const synthesizePrompt = String((mockInvoke.mock.calls.at(-1)?.[0] as Array<{ content: string }>)[1].content);
    expect(synthesizePrompt).toContain('「检索：B」失败');
    expect(String(result?.content)).toBe('回答(有材料)');
  });

  it('文档生成失败：汇总仍执行，推送失败回执并随用量落库', async () => {
    executeGenerateDocument.mockResolvedValue({ success: false, message: '文档服务未初始化' });
    const onUsageComplete = jest.fn();

    const result = await runTaskGraph({
      question: 'q',
      history: [],
      plan: buildPlan(),
      res: createRes(),
      onUsageComplete,
    });

    expect(lastEvent('s4')?.ok).toBe(false);
    expect(lastEvent('s4')?.detail).toBe('文档服务未初始化');
    expect(sendFileCard).not.toHaveBeenCalled();
    expect(saveSessionAssets).not.toHaveBeenCalled();
    expect(sendDocumentFailed).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ format: 'docx', reason: '文档服务未初始化' }),
    );
    expect(onUsageComplete).toHaveBeenCalledWith(
      expect.objectContaining({
        documentFailures: [
          expect.objectContaining({ format: 'docx', reason: '文档服务未初始化' }),
        ],
      }),
    );
    expect(lastEvent('synthesizer')?.ok).toBe(true);
    expect(String(result?.content)).toBe('回答(有材料)');
  });

  it('汇总节点异常：退回分析节点的产物，而不是"已生成文件"回执', async () => {
    mockInvoke.mockImplementation(async (messages: Array<{ content: string }>) => {
      const isSynthesize = messages.at(-1)?.content.includes('汇总要求');
      if (isSynthesize) throw new Error('模型超时');
      return { content: '完整的对比分析正文', usage_metadata: { input_tokens: 10, output_tokens: 5 } };
    });

    const result = await runTaskGraph({ question: 'q', history: [], plan: buildPlan(), res: createRes() });

    expect(lastEvent('synthesizer')?.ok).toBe(false);
    expect(lastEvent('synthesizer')?.detail).toBe('模型超时');
    expect(String(result?.content)).toBe('完整的对比分析正文');
    expect(String(result?.content)).not.toContain('已生成文件');
    // 检索原文不是回答：回退时不能把搜索结果直接发给用户
    expect(String(result?.content)).not.toContain('知识库片段');
  });

  it('文档格式与标题：按节点 format 生成 PDF，标题取正文一级标题而非用户指令原话', async () => {
    mockInvoke.mockImplementation(async () => ({
      content: '# 2026年12月科技新闻热点\n\n正文内容',
      usage_metadata: { input_tokens: 10, output_tokens: 5 },
    }));
    const plan = buildPlan();
    plan.nodes[3].format = 'pdf';

    await runTaskGraph({
      question: '生成一个有关近期热点科技新闻的pdf文档',
      history: [],
      plan,
      res: createRes(),
      userId: 'u1',
      sessionId: 's-session',
    });

    const documentParams = executeGenerateDocument.mock.calls[0][0] as {
      title: string;
      format: string;
    };
    expect(documentParams.format).toBe('pdf');
    expect(documentParams.title).toBe('2026年12月科技新闻热点');
  });

  it('未注册的能力属于编程错误：直接抛出，不当成普通节点失败', async () => {
    const plan = buildPlan();
    plan.nodes[0].capability = 'retrieve.unknown';

    await expect(
      runTaskGraph({ question: 'q', history: [], plan, res: createRes() }),
    ).rejects.toThrow('未注册的能力');
  });
});
