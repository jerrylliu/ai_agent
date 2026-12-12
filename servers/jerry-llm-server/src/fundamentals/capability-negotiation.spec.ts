/**
 * Agent 能力协商逻辑测试（P2）
 *
 * 验证修复后的逻辑：
 * 1. detectToolIntent 能正确识别图片/图表/思维导图生成意图
 * 2. 当用户意图工具不在路由 Agent 白名单时，应 fallback 到 general Agent
 * 3. fallback 后 general Agent 的 extraPrompt 不会产生矛盾指令
 * 4. applyAgentToolPriority 白名单排序（general 下原样，专家下白名单排前不过滤）
 *
 * 注意：prompt.ts import 了大量重型模块（数据库、Redis、LLM 等），
 *       此处用 jest.mock 全部 mock 掉，只测试 detectToolIntent 纯函数 + agent-router 组合行为。
 */

// ==================== Mock 重型依赖 ====================
// 必须在 import 之前执行 jest.mock

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('./config', () => ({
  config: {
    llm: { defaultModel: 'mock-model' },
    redis: { url: 'mock' },
  },
}));

jest.mock('./sse-writer', () => ({
  sendToolStatus: jest.fn(),
  startHeartbeat: jest.fn(() => ({})),
  stopHeartbeat: jest.fn(),
  sendMetadata: jest.fn(),
  sendSessionAction: jest.fn(),
  sendContent: jest.fn(),
  sendFileCard: jest.fn(),
}));

jest.mock('./rag-service', () => ({
  retrieveFromKnowledgeBase: jest.fn(),
}));

jest.mock('./vector-store', () => ({
  getKnowledgeBaseStats: jest.fn(),
}));

jest.mock('./model-provider', () => ({
  createLLM: jest.fn(),
  createRateLimitedLLM: jest.fn(),
  buildModelConfig: jest.fn(),
  getCurrentModelId: jest.fn(() => 'mock-model'),
  getModelInfo: jest.fn(() => ({
    supportsFunctionCalling: true,
    supportsVision: true,
  })),
  getModelCapabilities: jest.fn(() => ({
    supportsFC: true,
    supportsToolChoice: true,
    contextLength: 8000,
  })),
}));

jest.mock('./tools', () => ({
  getToolSchemasForModel: jest.fn(),
  executeTool: jest.fn(),
  hasTool: jest.fn(),
  getAvailableToolNames: jest.fn(() => []),
}));

jest.mock('./tools/plan-execute', () => ({
  resolveDataBindings: jest.fn(),
  getSessionPlan: jest.fn(),
  storeStepOutput: jest.fn(),
  findMatchingStep: jest.fn(),
}));

jest.mock('./tools/search-web', () => ({
  formatSearchResultAsSummary: jest.fn(),
  searchWebResultSchema: {},
}));

jest.mock('./tools/multimodal-output', () => ({
  generateImageResultSchema: {},
  createMindmapResultSchema: {},
  generateChartResultSchema: {},
  mindmapImageUrl: jest.fn(),
}));

jest.mock('./tools/generate-document', () => ({
  generateDocumentResultSchema: {},
}));

jest.mock('./llm-json-parser', () => ({
  parseLlmJson: jest.fn(),
  parseToolResultJson: jest.fn(),
}));

jest.mock('./multi-level-cache', () => ({
  MultiLevelCache: jest.fn().mockImplementation(() => ({
    get: jest.fn(),
    set: jest.fn(),
    touch: jest.fn(),
  })),
}));

jest.mock('./prompt-injection-guard.js', () => ({
  buildPromptInjectionSafetyInstruction: jest.fn(() => ''),
  inspectPromptInjection: jest.fn(() => ({ level: 'safe' })),
  UNTRUSTED_CONTEXT_INSTRUCTION: '',
}));

jest.mock('./feishu/feishu-markdown-image.js', () => ({
  stripMarkdownImages: jest.fn(),
}));

jest.mock('./prompt-message-cleaner', () => ({
  cleanMessagesForFinalSummary: jest.fn(),
}));

jest.mock('@langchain/core/messages', () => ({
  HumanMessage: jest.fn(),
  AIMessage: jest.fn(),
  SystemMessage: jest.fn(),
  ToolMessage: jest.fn(),
}));

// ==================== Import 被测模块 ====================

import {
  detectToolIntent,
  hasToolOnlyDeliverable,
  SAFE_LOCKABLE_TOOLS,
  ToolIntentDetection,
} from './fc-intent';
import {
  routeRequest,
  getAgent,
  applyAgentToolPriority,
  AgentConfig,
} from './router/agent-router';

// ==================== 测试用例 ====================

describe('Agent 能力协商逻辑（P2）', () => {
  // ==================== detectToolIntent 正则识别 ====================
  describe('detectToolIntent 图片生成意图识别', () => {
    it('"生成一张图片" → shouldForce=true, specificTool=generate_image', () => {
      const result = detectToolIntent('生成一张图片');
      expect(result.shouldForce).toBe(true);
      expect(result.specificTool).toBe('generate_image');
    });

    it('"画一张猫的图片" → shouldForce=true, specificTool=generate_image', () => {
      const result = detectToolIntent('画一张猫的图片');
      expect(result.shouldForce).toBe(true);
      expect(result.specificTool).toBe('generate_image');
    });

    it('"帮我生成一个星空海报" → shouldForce=true, specificTool=generate_image', () => {
      const result = detectToolIntent('帮我生成一个星空海报');
      expect(result.shouldForce).toBe(true);
      expect(result.specificTool).toBe('generate_image');
    });

    it('"你好" → shouldForce=false（纯寒暄不触发）', () => {
      const result = detectToolIntent('你好');
      expect(result.shouldForce).toBe(false);
      expect(result.specificTool).toBeUndefined();
    });

    it('空字符串 → shouldForce=false', () => {
      const result = detectToolIntent('');
      expect(result.shouldForce).toBe(false);
    });

    it('"帮我创建一个思维导图来整理思路" → shouldForce=true, specificTool=create_mindmap', () => {
      // 注意：不能用"生成思维导图"测试，因为 imagePattern 里有 `图$` 正则，
      // "生成思维导图"以"图"结尾会被误匹配为 generate_image（pre-existing bug，非本次改动引入）
      const result = detectToolIntent('帮我创建一个思维导图来整理思路');
      expect(result.shouldForce).toBe(true);
      expect(result.specificTool).toBe('create_mindmap');
    });

    it('"画一个柱状图表" → shouldForce=true, specificTool=generate_chart', () => {
      const result = detectToolIntent('画一个柱状图表');
      expect(result.shouldForce).toBe(true);
      expect(result.specificTool).toBe('generate_chart');
    });

    it('"我想清理C盘" → shouldForce=true, specificTool=suggest_disk_cleanup', () => {
      const result = detectToolIntent('我想清理C盘');
      expect(result.shouldForce).toBe(true);
      expect(result.specificTool).toBe('suggest_disk_cleanup');
    });

    it('"C盘空间不足，哪些能删" → shouldForce=true, specificTool=suggest_disk_cleanup', () => {
      const result = detectToolIntent('C盘空间不足，哪些能删');
      expect(result.shouldForce).toBe(true);
      expect(result.specificTool).toBe('suggest_disk_cleanup');
    });

    it('"清理聊天记录" → 不触发磁盘入口（只有清理没有磁盘对象）', () => {
      const result = detectToolIntent('清理聊天记录');
      expect(result.specificTool).toBeUndefined();
    });
  });

  // ==================== 编排准入拦截：工具型交付物 ====================
  describe('hasToolOnlyDeliverable 编排准入拦截', () => {
    it('图片 / 图表 / 思维导图请求应走 FC，不进多轮编排', () => {
      expect(hasToolOnlyDeliverable('生成一张关于星空的图片')).toBe(true);
      expect(hasToolOnlyDeliverable('再生成一张西安最近天气的图表')).toBe(true);
      expect(hasToolOnlyDeliverable('帮我创建一个思维导图来整理思路')).toBe(
        true,
      );
    });

    it('多交付物组合句同样命中（图片 + 图表）', () => {
      expect(
        hasToolOnlyDeliverable(
          '生成一张关于星空的图片，再生成一张西安最近天气的图表',
        ),
      ).toBe(true);
    });

    it('纯分析/检索问题不命中（仍允许多 Agent 编排）', () => {
      expect(
        hasToolOnlyDeliverable(
          '对比单 Agent 与多 Agent 编排的成本差异，并给出选型建议',
        ),
      ).toBe(false);
      expect(hasToolOnlyDeliverable('帮我总结这份文档的重点')).toBe(false);
    });

    it('磁盘类工具不属于工具型交付物（不拦截编排）', () => {
      expect(hasToolOnlyDeliverable('我想清理C盘')).toBe(false);
    });
  });

  // ==================== 多意图：全部收集、不互相遮蔽 ====================
  describe('detectToolIntent 多意图收集', () => {
    it('"扫描C盘并生成报告发送到飞书和QQ邮箱" → 磁盘 + 邮件都命中，且不锁单一工具', () => {
      const result = detectToolIntent(
        '帮我扫描或检查一下c盘，并生成报告发送到我的飞书和qq邮箱',
      );
      expect(result.shouldForce).toBe(true);
      expect(result.matchedTools).toEqual(
        expect.arrayContaining(['suggest_disk_cleanup', 'send_notification']),
      );
      // 多意图时不给 specificTool，避免首轮被其中一个工具锁死
      expect(result.specificTool).toBeUndefined();
    });

    it('"生成一张图片并发送到我的邮箱" → 图片 + 邮件都命中', () => {
      const result = detectToolIntent('生成一张图片并发送到我的邮箱');
      expect(result.matchedTools).toEqual(
        expect.arrayContaining(['generate_image', 'send_notification']),
      );
      expect(result.specificTool).toBeUndefined();
    });

    it('"帮我扫描一下C盘" → 新增"扫描"关键词也能命中磁盘', () => {
      const result = detectToolIntent('帮我扫描一下C盘');
      expect(result.shouldForce).toBe(true);
      expect(result.specificTool).toBe('suggest_disk_cleanup');
      expect(result.matchedTools).toEqual(['suggest_disk_cleanup']);
    });

    it('"检查一下C盘有没有大文件" → "检查 + 大文件"命中磁盘', () => {
      const result = detectToolIntent('检查一下C盘有没有大文件');
      expect(result.specificTool).toBe('suggest_disk_cleanup');
    });

    it('"C:\\Users 占用太大" → 路径形式的盘符仍能命中磁盘', () => {
      const result = detectToolIntent('C:\\Users 占用太大，帮我清理一下');
      expect(result.specificTool).toBe('suggest_disk_cleanup');
    });
  });

  // ==================== 否定用例：不应误触发 ====================
  describe('detectToolIntent 否定用例', () => {
    it.each([
      '清理聊天记录',
      '扫描二维码',
      '检查邮箱设置',
      '删除邮件',
      '分析这份报告',
      // 英文语境里的 "option c:" 不应被当成盘符（配合中文诉求词才能真正验证收紧）
      'option c: 删除这一行',
    ])('"%s" → 不命中任何强制意图', (input) => {
      const result = detectToolIntent(input);
      expect(result.matchedTools).toHaveLength(0);
      expect(result.specificTool).toBeUndefined();
    });
  });

  // ==================== 磁盘概念提问：不应触发入口 ====================
  describe('磁盘概念提问不触发磁盘意图', () => {
    it.each(['C盘是什么', '磁盘是什么', 'C盘和D盘有什么区别'])(
      '"%s" → 不命中 suggest_disk_cleanup',
      (input) => {
        const result = detectToolIntent(input);
        expect(result.matchedTools).not.toContain('suggest_disk_cleanup');
      },
    );

    it('"C盘是什么盘，帮我清理一下" → 仍按操作意图命中', () => {
      const result = detectToolIntent('C盘是什么盘，帮我清理一下');
      expect(result.specificTool).toBe('suggest_disk_cleanup');
    });
  });

  // ==================== 锁定白名单：副作用工具永不硬锁 ====================
  describe('SAFE_LOCKABLE_TOOLS 锁定策略', () => {
    it('无副作用、可重复执行的工具才在锁定白名单内', () => {
      expect(SAFE_LOCKABLE_TOOLS.has('generate_image')).toBe(true);
      expect(SAFE_LOCKABLE_TOOLS.has('create_mindmap')).toBe(true);
      expect(SAFE_LOCKABLE_TOOLS.has('generate_chart')).toBe(true);
      expect(SAFE_LOCKABLE_TOOLS.has('suggest_disk_cleanup')).toBe(true);
    });

    it('有副作用的工具不在锁定白名单内', () => {
      for (const tool of [
        'send_notification',
        'manage_session',
        'delete_document',
        'execute_workflow',
      ]) {
        expect(SAFE_LOCKABLE_TOOLS.has(tool)).toBe(false);
      }
    });

    it('"把结果发送到我的QQ邮箱" → 单意图可给出 specificTool，但不允许硬锁', () => {
      const result = detectToolIntent('把结果发送到我的QQ邮箱');
      expect(result.specificTool).toBe('send_notification');
      expect(SAFE_LOCKABLE_TOOLS.has(result.specificTool!)).toBe(false);
    });
  });

  // ==================== 能力协商核心逻辑：路由 + 白名单检查 ====================
  describe('能力协商：路由到含目标工具的 Agent 时不触发 fallback', () => {
    it('"帮我画一张猫的图片" → 路由到 creative → creative 白名单含 generate_image → 不需要 fallback', () => {
      const userInput = '帮我画一张猫的图片';
      const routing = routeRequest(userInput);
      const intent = detectToolIntent(userInput);

      expect(routing.agent.role).toBe('creative');
      expect(intent.shouldForce).toBe(true);
      expect(intent.specificTool).toBe('generate_image');

      // 验证 generate_image 在 creative 白名单内
      const whitelist = routing.agent.toolWhitelist;
      const toolAvailable =
        !whitelist || whitelist.includes(intent.specificTool!);
      expect(toolAvailable).toBe(true);
    });
  });

  describe('能力协商：路由到不含目标工具的 Agent 时应触发 fallback', () => {
    /**
     * 构造场景：用户意图是 generate_image，但路由到 search Agent（白名单不含 generate_image）
     * 这模拟了"路由误判"的场景
     */
    it('模拟路由到 search Agent + 意图 generate_image → 需要 fallback 到 general', () => {
      const intent: ToolIntentDetection = {
        shouldForce: true,
        specificTool: 'generate_image',
        matchedTools: ['generate_image'],
        reason: '匹配图片生成关键词',
      };

      // 模拟路由到 search Agent
      const searchAgent = getAgent('search');
      const whitelist = searchAgent.toolWhitelist;
      const toolAvailable =
        !whitelist || whitelist.includes(intent.specificTool!);

      expect(toolAvailable).toBe(false);

      // 验证 search Agent 的白名单确实不含 generate_image
      expect(whitelist).toBeDefined();
      expect(whitelist!.includes('generate_image')).toBe(false);

      // fallback 到 general
      const generalAgent = getAgent('general');
      expect(generalAgent.role).toBe('general');

      // general Agent 没有 toolWhitelist（不限制工具）
      expect(generalAgent.toolWhitelist).toBeUndefined();
    });

    it('模拟路由到 document Agent + 意图 generate_image → 需要 fallback', () => {
      const intent: ToolIntentDetection = {
        shouldForce: true,
        specificTool: 'generate_image',
        matchedTools: ['generate_image'],
        reason: '匹配图片生成关键词',
      };

      const documentAgent = getAgent('document');
      const whitelist = documentAgent.toolWhitelist;
      const toolAvailable =
        !whitelist || whitelist.includes(intent.specificTool!);

      expect(toolAvailable).toBe(false);
      expect(whitelist!.includes('generate_image')).toBe(false);
    });

    it('模拟路由到 analysis Agent + 意图 generate_image → 需要 fallback（analysis 不含 generate_image）', () => {
      const intent: ToolIntentDetection = {
        shouldForce: true,
        specificTool: 'generate_image',
        matchedTools: ['generate_image'],
        reason: '匹配图片生成关键词',
      };

      const analysisAgent = getAgent('analysis');
      const whitelist = analysisAgent.toolWhitelist;
      const toolAvailable =
        !whitelist || whitelist.includes(intent.specificTool!);

      expect(toolAvailable).toBe(false);
    });
  });

  // ==================== extraPrompt 不残留验证 ====================
  describe('能力协商：fallback 后 extraPrompt 不残留矛盾指令', () => {
    it('search Agent 的 extraPrompt 非空（如果不 fallback 会追加）', () => {
      const searchAgent = getAgent('search');
      expect(searchAgent.extraPrompt).toBeTruthy();
      expect(searchAgent.extraPrompt!.length).toBeGreaterThan(0);
    });

    it('general Agent 的 extraPrompt 为空字符串（fallback 后不会追加矛盾指令）', () => {
      const generalAgent = getAgent('general');
      expect(generalAgent.extraPrompt).toBe('');
    });

    it('模拟 fallback 后的 extraPrompt 追加逻辑：general 的 extraPrompt 不会被追加', () => {
      // 模拟 prompt.ts 里的逻辑：if (routing.agent.extraPrompt) { fcSystemPrompt += ... }
      const generalAgent = getAgent('general');
      let fcSystemPrompt = 'base prompt';
      if (generalAgent.extraPrompt) {
        fcSystemPrompt += generalAgent.extraPrompt;
      }
      // general 的 extraPrompt 是空字符串，if 条件为 false，不会追加
      expect(fcSystemPrompt).toBe('base prompt');
    });

    it('模拟未 fallback 时 search 的 extraPrompt 会被追加', () => {
      const searchAgent = getAgent('search');
      let fcSystemPrompt = 'base prompt';
      if (searchAgent.extraPrompt) {
        fcSystemPrompt += searchAgent.extraPrompt;
      }
      // search 的 extraPrompt 非空，会被追加
      expect(fcSystemPrompt).not.toBe('base prompt');
      expect(fcSystemPrompt).toContain('信息检索专家');
    });
  });

  // ==================== applyAgentToolPriority 行为验证 ====================
  // 设计变更（生产案例 2026-10-12 15:35）：白名单不再硬过滤工具（会饿死复合
  // 任务的跨域工具），改为优先级排序——白名单工具排前，其余保留排后
  describe('能力协商：applyAgentToolPriority 白名单排序不过滤工具', () => {
    const mockSchemas = [
      { function: { name: 'generate_image' } },
      { function: { name: 'search_knowledge_base' } },
      { function: { name: 'search_web' } },
      { function: { name: 'calculate' } },
    ];

    it('general Agent → 无白名单，原样返回', () => {
      const generalAgent = getAgent('general');
      const ordered = applyAgentToolPriority(mockSchemas, generalAgent);
      expect(ordered).toEqual(mockSchemas);
    });

    it('search Agent → 白名单工具排前，generate_image 仍保留（不再被过滤）', () => {
      const searchAgent = getAgent('search');
      const ordered = applyAgentToolPriority(mockSchemas, searchAgent);
      // 总数不变：工具只是排序，不丢弃
      expect(ordered.length).toBe(4);
      // 白名单工具全部在非白名单工具之前
      const names = ordered.map((s) => s.function.name);
      const firstNonWhitelistIdx = names.findIndex(
        (n) => !searchAgent.toolWhitelist!.includes(n),
      );
      const lastWhitelistIdx = names.reduce(
        (last, n, idx) => (searchAgent.toolWhitelist!.includes(n) ? idx : last),
        -1,
      );
      expect(lastWhitelistIdx).toBeLessThan(firstNonWhitelistIdx);
    });

    it('fallback 到 general 后，generate_image 保留在 filteredToolSchemas 中', () => {
      // 模拟完整链路：search Agent fallback 到 general → 工具原样可用
      const searchAgent = getAgent('search');
      const orderedBefore = applyAgentToolPriority(mockSchemas, searchAgent);
      // 修复后：即使不 fallback，generate_image 也只是排序靠后而非被删除
      expect(
        orderedBefore.some((s) => s.function.name === 'generate_image'),
      ).toBe(true);

      const generalAgent = getAgent('general');
      const orderedAfter = applyAgentToolPriority(mockSchemas, generalAgent);
      expect(
        orderedAfter.some((s) => s.function.name === 'generate_image'),
      ).toBe(true);
    });
  });

  // ==================== 完整链路集成测试 ====================
  describe('完整链路：用户输入 → detectToolIntent → 路由 → 能力协商', () => {
    /**
     * 场景 1：正常路径——用户要生成图片，路由到 creative Agent，工具可用，不触发 fallback
     */
    it('场景1："帮我画一张猫的图片" → creative Agent → 工具可用 → 不 fallback', () => {
      const userInput = '帮我画一张猫的图片';

      // Step 1: detectToolIntent
      const intent = detectToolIntent(userInput);
      expect(intent.shouldForce).toBe(true);
      expect(intent.specificTool).toBe('generate_image');

      // Step 2: routeRequest
      const routing = routeRequest(userInput);
      expect(routing.agent.role).toBe('creative');

      // Step 3: 能力协商检查
      const whitelist = routing.agent.toolWhitelist;
      const toolAvailable =
        !whitelist || whitelist.includes(intent.specificTool!);
      expect(toolAvailable).toBe(true);

      // Step 4: 不触发 fallback，extraPrompt 正常追加
      if (routing.agent.extraPrompt) {
        // creative 的 extraPrompt 会被追加（正常流程）
        expect(routing.agent.extraPrompt).toContain('创意助手');
      }
    });

    /**
     * 场景 2：路由误判——用户要生成图片，但被路由到 search Agent（模拟）
     * 这正是修复方案要解决的场景
     */
    it('场景2：路由误判到 search Agent + generate_image 意图 → fallback 到 general', () => {
      const userInput = '生成一张图片';

      // Step 1: detectToolIntent
      const intent = detectToolIntent(userInput);
      expect(intent.shouldForce).toBe(true);
      expect(intent.specificTool).toBe('generate_image');

      // Step 2: 模拟路由误判到 search Agent（实际 routeRequest 可能路由到 creative，
      //         这里模拟"路由误判"场景）
      const misroutedAgent = getAgent('search');
      const whitelist = misroutedAgent.toolWhitelist;
      const toolAvailable =
        !whitelist || whitelist.includes(intent.specificTool!);
      expect(toolAvailable).toBe(false);

      // Step 3: fallback 到 general
      const fallbackAgent = getAgent('general');
      expect(fallbackAgent.role).toBe('general');
      expect(fallbackAgent.toolWhitelist).toBeUndefined();

      // Step 4: 验证 fallback 后 general 的 extraPrompt 不会产生矛盾指令
      expect(fallbackAgent.extraPrompt).toBe('');

      // Step 5: 验证 applyAgentToolPriority 在 general 下原样返回 generate_image
      const mockSchemas = [
        { function: { name: 'generate_image' } },
        { function: { name: 'search_knowledge_base' } },
      ];
      const ordered = applyAgentToolPriority(mockSchemas, fallbackAgent);
      expect(ordered.some((s) => s.function.name === 'generate_image')).toBe(
        true,
      );
    });

    /**
     * 场景 3：纯寒暄——不触发能力协商
     */
    it('场景3："你好" → 不触发能力协商（无工具意图）', () => {
      const userInput = '你好';
      const intent = detectToolIntent(userInput);
      expect(intent.shouldForce).toBe(false);
      expect(intent.specificTool).toBeUndefined();

      // shouldForce=false → 能力协商的 if 条件不满足，不触发 fallback
      const routing = routeRequest(userInput);
      expect(routing.agent.role).toBe('general');
    });
  });
});
