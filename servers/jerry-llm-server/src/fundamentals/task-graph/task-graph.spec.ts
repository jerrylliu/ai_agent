import { compileTaskPlan } from './compiler.js';
import {
  buildDocQaFramePlan,
  buildEvalOpsFramePlan,
  buildKbOpsFramePlan,
  buildResearchFramePlan,
} from './frames.js';
import { TaskPlanSchema, topoOrder, validateTaskPlan } from './schema.js';
import type { TaskPlan } from './schema.js';

describe('task-graph/compiler', () => {
  const base = {
    routingRole: 'general',
    hasSearchAct: false,
    hasSideEffect: false,
    deliverableTools: [] as string[],
  };

  it('简单问答编译为单节点快路径（不画图、不起引擎）', () => {
    const plan = compileTaskPlan({ ...base, question: 'RAG 是什么？' });
    expect(plan.mode).toBe('single');
    expect(plan.nodes).toHaveLength(1);
    expect(plan.nodes[0].kind).toBe('reason');
    expect(plan.source).toBe('fast_path');
  });

  it('外部副作用不走任务图（交给 FC 内置人工确认）', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '把这份周报发邮件给张三',
      hasSideEffect: true,
    });
    expect(plan.mode).toBe('single');
    expect(plan.source).toBe('degraded');
  });

  it('两个目标 + 对比 + 文档交付：编译为 4 步 + 汇总', () => {
    const plan = compileTaskPlan({
      ...base,
      question:
        '先查“企业级 AI 应用工程化实践指南”，，再查“2026年12月科技新闻简报”这个资料，最后生成对比文档',
      deliverableTools: ['generate_document'],
    });

    expect(plan.mode).toBe('multi');
    expect(plan.nodes.map((node) => node.kind)).toEqual([
      'retrieve',
      'retrieve',
      'reason',
      'tool',
      'synthesize',
    ]);
    const [first, second, compare, tool, synth] = plan.nodes;
    expect(first.instruction).toContain('企业级 AI 应用工程化实践指南');
    expect(second.instruction).toContain('2026年12月科技新闻简报');
    // 对比节点依赖两次检索，工具节点依赖对比，汇总依赖工具
    expect(compare.dependsOn).toEqual([first.nodeId, second.nodeId]);
    expect(tool.dependsOn).toEqual([compare.nodeId]);
    expect(tool.capability).toBe('tool.generate_document');
    expect(tool.format).toBe('docx');
    expect(synth.nodeId).toBe('synthesizer');
    expect(synth.dependsOn).toEqual([tool.nodeId]);
    // 计划必须自洽（依赖存在、无环、≤6 节点）
    expect(validateTaskPlan(plan)).toBeNull();
    expect(plan.nodes.length).toBeLessThanOrEqual(6);
  });

  it('单次检索 + 文档：仍为多节点（检索→整理→成文→汇总）', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '查一下 RAG 的最新进展并生成文档',
      deliverableTools: ['generate_document'],
    });
    expect(plan.mode).toBe('multi');
    expect(plan.nodes.map((node) => node.kind)).toEqual([
      'retrieve',
      'reason',
      'tool',
      'synthesize',
    ]);
  });

  it('含任务图未接入的交付物（图片/图表）时整单交回 FC', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '查一下 RAG 的最新进展，生成一张配图',
      deliverableTools: ['generate_image'],
    });
    expect(plan.mode).toBe('single');
    expect(plan.source).toBe('degraded');
  });

  it('行为识别判定为检索时，即使话语没有检索关键词也生成检索节点', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '“混合检索”与“重排序”各自的优劣，最后生成对比文档',
      hasSearchAct: true,
      deliverableTools: ['generate_document'],
    });
    expect(plan.mode).toBe('multi');
    expect(plan.nodes.filter((node) => node.kind === 'retrieve')).toHaveLength(
      2,
    );
  });

  it('只看用户话语本身抽目标：重复交付物只编译一个工具节点', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '查“A资料”和“B资料”，生成对比文档',
      deliverableTools: ['generate_document', 'generate_document'],
    });
    expect(plan.nodes.filter((node) => node.kind === 'tool')).toHaveLength(1);
    expect(plan.nodes).toHaveLength(5);
  });

  it('目标数量过多时裁剪到节点上限内', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '查“A资料”，“B资料”，“C资料”，“D资料”，最后生成对比文档',
      deliverableTools: ['generate_document'],
    });
    expect(plan.nodes.length).toBeLessThanOrEqual(6);
    expect(validateTaskPlan(plan)).toBeNull();
  });

  it('文档格式按用户原话识别：明确要求 PDF 时工具节点 format=pdf', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '生成一个有关近期热点科技新闻的pdf文档',
      deliverableTools: ['generate_document'],
    });
    expect(plan.mode).toBe('multi');
    const tool = plan.nodes.find((node) => node.kind === 'tool');
    expect(tool?.capability).toBe('tool.generate_document');
    expect(tool?.format).toBe('pdf');
    // 兜底检索词不能把整句指令（含"生成""pdf 文档"）丢给搜索引擎
    const retrieve = plan.nodes.find((node) => node.kind === 'retrieve');
    expect(retrieve?.instruction).toContain('近期热点科技新闻');
    expect(retrieve?.instruction).not.toContain('生成一个');
    expect(retrieve?.instruction).not.toContain('pdf');
  });

  it('无连接词的"查…并生成文档"：检索目标不带"并生成"尾巴', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '查一下 RAG 的最新进展并生成文档',
      deliverableTools: ['generate_document'],
    });
    const retrieve = plan.nodes.find((node) => node.kind === 'retrieve');
    expect(retrieve?.instruction).toContain('RAG 的最新进展');
    expect(retrieve?.instruction).not.toContain('并生成');
  });

  it('要求 Excel 时在写正文的分析节点注入 Sheet 结构协议', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '查一下 2026 年科技新闻并生成 excel 表格',
      deliverableTools: ['generate_document'],
    });
    const tool = plan.nodes.find((node) => node.kind === 'tool');
    expect(tool?.format).toBe('xlsx');
    const reason = plan.nodes.find((node) => node.kind === 'reason');
    expect(reason?.instruction).toContain('Sheet:');
  });

  it('未明确要求格式时文档节点默认 docx', () => {
    const plan = compileTaskPlan({
      ...base,
      question: '查一下 RAG 的最新进展并生成文档',
      deliverableTools: ['generate_document'],
    });
    const tool = plan.nodes.find((node) => node.kind === 'tool');
    expect(tool?.format).toBe('docx');
  });

  it('没有引号但带顺序连接词的多步请求也能拆出多个检索节点', () => {
    const plan = compileTaskPlan({
      ...base,
      question:
        '先查企业级 AI 应用工程化实践指南，然后查 2026 年 12 月科技新闻简报，最后生成对比文档',
      hasSearchAct: true,
      deliverableTools: ['generate_document'],
    });
    expect(plan.mode).toBe('multi');
    const retrieve = plan.nodes.filter((node) => node.kind === 'retrieve');
    expect(retrieve).toHaveLength(2);
    expect(retrieve[0].instruction).toContain('企业级 AI 应用工程化实践指南');
    expect(retrieve[0].instruction).not.toContain('先查');
    expect(retrieve[1].instruction).toContain('科技新闻简报');
    // 产出动作分句（最后生成对比文档）不能变成检索目标
    expect(
      retrieve.some((node) => node.instruction.includes('生成对比文档')),
    ).toBe(false);
    expect(validateTaskPlan(plan)).toBeNull();
  });
});

describe('task-graph/schema', () => {
  it('拓扑排序按依赖输出，且保持同层编译顺序', () => {
    const plan: TaskPlan = {
      runId: 'r1',
      mode: 'multi',
      nodes: [
        {
          nodeId: 's1',
          kind: 'retrieve',
          title: '检索A',
          instruction: 'a',
          capability: 'retrieve.web',
          dependsOn: [],
          optional: false,
        },
        {
          nodeId: 's2',
          kind: 'retrieve',
          title: '检索B',
          instruction: 'b',
          capability: 'retrieve.web',
          dependsOn: [],
          optional: false,
        },
        {
          nodeId: 'synthesizer',
          kind: 'synthesize',
          title: '汇总',
          instruction: 'c',
          capability: 'llm.synthesize',
          dependsOn: ['s1', 's2'],
          optional: false,
        },
      ],
      budget: { maxRounds: 1, deadlineMs: 60_000 },
      source: 'compiler',
    };
    expect(topoOrder(plan).map((node) => node.nodeId)).toEqual([
      's1',
      's2',
      'synthesizer',
    ]);
    expect(validateTaskPlan(plan)).toBeNull();
  });

  it('检测环与悬空依赖', () => {
    const cyclic: TaskPlan = {
      runId: 'r2',
      mode: 'multi',
      nodes: [
        {
          nodeId: 's1',
          kind: 'reason',
          title: 'A',
          instruction: 'a',
          capability: 'llm.reason',
          dependsOn: ['s2'],
          optional: false,
        },
        {
          nodeId: 's2',
          kind: 'reason',
          title: 'B',
          instruction: 'b',
          capability: 'llm.reason',
          dependsOn: ['s1'],
          optional: false,
        },
      ],
      budget: { maxRounds: 1, deadlineMs: 60_000 },
      source: 'compiler',
    };
    expect(validateTaskPlan(cyclic)).toBe('节点依赖存在环');

    const dangling: TaskPlan = {
      ...cyclic,
      nodes: [
        {
          nodeId: 's1',
          kind: 'reason',
          title: 'A',
          instruction: 'a',
          capability: 'llm.reason',
          dependsOn: ['missing'],
          optional: false,
        },
      ],
    };
    expect(validateTaskPlan(dangling)).toContain('依赖不存在的节点');
  });
});

describe('task-graph/frames', () => {
  it('子图骨架节点 id 与子图内部节点名一致（前端才能挂进度）', () => {
    expect(buildResearchFramePlan('r').nodes.map((n) => n.nodeId)).toEqual([
      'searcher',
      'merger',
      'fact_checker',
      'writer',
    ]);
    expect(buildDocQaFramePlan('r').nodes.map((n) => n.nodeId)).toContain(
      'advisor_node',
    );
    expect(buildEvalOpsFramePlan('r').nodes.map((n) => n.nodeId)).toEqual([
      'change_detector',
      'case_selector',
      'runner',
      'analyzer',
      'reporter',
    ]);
    expect(buildKbOpsFramePlan('r').nodes.map((n) => n.nodeId)).toEqual([
      'collector',
      'assessor',
      'fixer',
      'reporter',
    ]);
  });

  it('骨架均为多节点且计划自洽', () => {
    const frames = [
      buildResearchFramePlan('r1'),
      buildDocQaFramePlan('r2'),
      buildEvalOpsFramePlan('r3'),
      buildKbOpsFramePlan('r4'),
    ];
    for (const plan of frames) {
      expect(plan.mode).toBe('multi');
      expect(validateTaskPlan(plan)).toBeNull();
      // 推送事件时会用 TaskPlanSchema 校验，不过校验的骨架前端永远收不到
      expect(TaskPlanSchema.safeParse(plan).success).toBe(true);
    }
  });
});
