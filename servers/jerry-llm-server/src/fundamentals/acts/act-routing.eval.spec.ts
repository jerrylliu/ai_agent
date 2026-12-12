/**
 * P3：行为识别评测集（golden set）
 *
 * 把线上真实话术固化成回归用例：
 *   - 每个用例同时校验 acts 与最终决策，防止"解释变生成/发送"再次复发
 *   - 新增线上误判时，先在这里补一条用例，再改规则
 *
 * 说明：这里评测的是规则兜底 + 决策策略（确定性、可在 CI 跑）。
 * LLM 路由器的输出质量由影子模式在线上持续对比（actRouterShadow）。
 */
import {
  classifyActsWithRules,
  mergeRulesCreateActs,
} from './act-router.js';
import { decideRequest, isSideEffectDenied } from './decide.js';
import type { Act, ActClassificationResult } from './act-schema.js';

interface EvalCase {
  name: string;
  utterance: string;
  expect: {
    actTypes: string[];
    deliverableTools?: string[];
    allowedSideEffects?: string[];
    orchestrationEligible: boolean;
    expectsToolUse: boolean;
  };
}

const CASES: EvalCase[] = [
  {
    name: '生产事故：解释刚刚生成的图片和图表（不得生成、不得发送）',
    utterance: '把刚刚生成的图片和图表解释一下',
    expect: {
      actTypes: ['explain'],
      deliverableTools: [],
      allowedSideEffects: [],
      orchestrationEligible: true,
      expectsToolUse: false,
    },
  },
  {
    name: '生产事故变体：解释刚才生成的文档',
    utterance: '解释一下刚才生成的文档',
    expect: {
      actTypes: ['explain'],
      deliverableTools: [],
      allowedSideEffects: [],
      orchestrationEligible: true,
      expectsToolUse: false,
    },
  },
  {
    name: '口语指代：文档里做的图片是什么意思',
    utterance: '这个文档里做的图片是什么意思',
    expect: {
      actTypes: ['explain'],
      deliverableTools: [],
      allowedSideEffects: [],
      orchestrationEligible: true,
      expectsToolUse: false,
    },
  },
  {
    name: '事故变体：帮我解释刚刚生成的图片（帮我+生成 不等于新建）',
    utterance: '帮我把刚刚生成的图片解释一下',
    expect: {
      actTypes: ['explain'],
      deliverableTools: [],
      allowedSideEffects: [],
      orchestrationEligible: true,
      expectsToolUse: false,
    },
  },
  {
    name: '事故变体：已经生成了两张图片，解释一下（生成了=已完成，不是新建）',
    utterance: '刚刚生成了两张图片，帮我解释一下',
    expect: {
      actTypes: ['explain'],
      deliverableTools: [],
      allowedSideEffects: [],
      orchestrationEligible: true,
      expectsToolUse: false,
    },
  },
  {
    name: '双工具交付：星空图 + 西安天气图表',
    utterance: '生成一张关于星空的图片，再生成一张西安最近天气的图表',
    expect: {
      actTypes: ['create', 'search'],
      deliverableTools: ['generate_image', 'generate_chart'],
      allowedSideEffects: [],
      orchestrationEligible: false,
      expectsToolUse: true,
    },
  },
  {
    name: '单一图表：帮我做个柱状图',
    utterance: '帮我做一个西安最近天气的柱状图',
    expect: {
      actTypes: ['create', 'search'],
      deliverableTools: ['generate_chart'],
      allowedSideEffects: [],
      orchestrationEligible: false,
      expectsToolUse: true,
    },
  },
  {
    name: '文档交付：导出 Word',
    utterance: '帮我写一份周报并导出成 Word',
    expect: {
      actTypes: ['create'],
      deliverableTools: ['generate_document'],
      allowedSideEffects: [],
      orchestrationEligible: false,
      expectsToolUse: true,
    },
  },
  {
    name: '明确外发：发到邮箱',
    utterance: '把刚才的文档发到我的邮箱',
    expect: {
      actTypes: ['send'],
      deliverableTools: [],
      allowedSideEffects: ['send_notification'],
      orchestrationEligible: false,
      expectsToolUse: false,
    },
  },
  {
    name: '本机操作：扫描 C 盘',
    utterance: '帮我扫描一下 C 盘的磁盘占用',
    expect: {
      actTypes: ['operate'],
      deliverableTools: [],
      allowedSideEffects: ['suggest_disk_cleanup'],
      orchestrationEligible: false,
      expectsToolUse: false,
    },
  },
  {
    name: '普通分析问题：允许编排',
    utterance: '对比一下这两个架构方案的优缺点',
    expect: {
      actTypes: ['explain'],
      deliverableTools: [],
      allowedSideEffects: [],
      orchestrationEligible: true,
      expectsToolUse: false,
    },
  },
  {
    name: '寒暄：不触发任何工具',
    utterance: '你好',
    expect: {
      actTypes: ['chat'],
      deliverableTools: [],
      allowedSideEffects: [],
      orchestrationEligible: true,
      expectsToolUse: false,
    },
  },
  {
    name: '重新生成：明确要求覆盖回顾性引用',
    utterance: '把刚才那张图表重新生成一下',
    expect: {
      actTypes: ['create'],
      deliverableTools: ['generate_chart'],
      allowedSideEffects: [],
      orchestrationEligible: false,
      expectsToolUse: true,
    },
  },
];

function actTypeSet(acts: Act[]): Set<string> {
  return new Set(acts.map((a) => a.type));
}

describe('P3 行为识别评测集（回归）', () => {
  for (const testCase of CASES) {
    it(testCase.name, () => {
      const classification = classifyActsWithRules(testCase.utterance);
      const decision = decideRequest(classification);

      expect([...actTypeSet(decision.acts)].sort()).toEqual(
        [...testCase.expect.actTypes].sort(),
      );
      expect(decision.deliverableTools.sort()).toEqual(
        [...(testCase.expect.deliverableTools ?? [])].sort(),
      );
      expect([...decision.allowedSideEffectTools].sort()).toEqual(
        [...(testCase.expect.allowedSideEffects ?? [])].sort(),
      );
      expect(decision.orchestrationEligible).toBe(
        testCase.expect.orchestrationEligible,
      );
      expect(decision.expectsToolUse).toBe(testCase.expect.expectsToolUse);
    });
  }

  it('回归：同一句话里既有回顾引用又有明确发送，只允许发送，不重新生成', () => {
    const decision = decideRequest(
      classifyActsWithRules('把刚刚生成的图片和图表发到我的邮箱'),
    );
    expect(decision.deliverableTools).toEqual([]);
    expect([...decision.allowedSideEffectTools]).toEqual(['send_notification']);
    expect(decision.orchestrationEligible).toBe(false);
  });
});

describe('P1 副作用默认拒绝策略', () => {
  it('解释请求没有授权任何副作用：send_notification 必须被拒绝', () => {
    const decision = decideRequest(
      classifyActsWithRules('把刚刚生成的图片和图表解释一下'),
    );
    expect(isSideEffectDenied(decision, 'send_notification')).toBe(true);
    expect(isSideEffectDenied(decision, 'suggest_disk_cleanup')).toBe(true);
  });

  it('明确要求发送：send_notification 放行，但仍拒绝磁盘工具', () => {
    const decision = decideRequest(
      classifyActsWithRules('把刚才的文档发到我的邮箱'),
    );
    expect(isSideEffectDenied(decision, 'send_notification')).toBe(false);
    expect(isSideEffectDenied(decision, 'suggest_disk_cleanup')).toBe(true);
  });

  it('磁盘操作请求：suggest_disk_cleanup 放行', () => {
    const decision = decideRequest(
      classifyActsWithRules('帮我扫描一下 C 盘的磁盘占用'),
    );
    expect(isSideEffectDenied(decision, 'suggest_disk_cleanup')).toBe(false);
    expect(isSideEffectDenied(decision, 'send_notification')).toBe(true);
  });

  it('execute_workflow 是内部流水线组合（write），不应被副作用策略永久拒绝', () => {
    const decision = decideRequest(classifyActsWithRules('你好'));
    expect(isSideEffectDenied(decision, 'execute_workflow')).toBe(false);
  });

  it('非副作用工具永远不受策略影响', () => {
    const decision = decideRequest(
      classifyActsWithRules('把刚刚生成的图片和图表解释一下'),
    );
    expect(isSideEffectDenied(decision, 'generate_image')).toBe(false);
    expect(isSideEffectDenied(decision, 'search_web')).toBe(false);
  });
});

describe('交付物召回保护：LLM 漏判 create 时由规则补入', () => {
  const llmOnlySearch: ActClassificationResult = {
    acts: [{ type: 'search', target: { kind: 'data', ref: 'unspecified' }, confidence: 0.9 }],
    ambiguity: false,
    source: 'llm',
  };

  it('LLM 判成纯搜索，规则识别到 create:document → 补入', () => {
    const rules = classifyActsWithRules('生成一个12月科技新闻的pdf文档');
    const { result, additions } = mergeRulesCreateActs(llmOnlySearch, rules);
    expect(additions.map((a) => `${a.type}:${a.target?.kind}`)).toEqual([
      'create:document',
    ]);
    expect(result.acts.some((a) => a.type === 'create')).toBe(true);
    // 不删除 LLM 原有判断
    expect(result.acts.some((a) => a.type === 'search')).toBe(true);
    expect(decideRequest(result).deliverableTools).toEqual([
      'generate_document',
    ]);
  });

  it('LLM 已给出同一 create → 不重复补入', () => {
    const rules = classifyActsWithRules('生成一个12月科技新闻的pdf文档');
    const llmAlreadyCreate: ActClassificationResult = {
      acts: [
        {
          type: 'create',
          target: { kind: 'document', ref: 'current' },
          confidence: 0.95,
        },
        { type: 'search', target: { kind: 'data', ref: 'unspecified' }, confidence: 0.9 },
      ],
      ambiguity: false,
      source: 'llm',
    };
    const { additions } = mergeRulesCreateActs(llmAlreadyCreate, rules);
    expect(additions).toEqual([]);
  });

  it('只补 create，不把规则里的 send/operate 提升为能力', () => {
    const rules = classifyActsWithRules('扫描 C 盘并生成一份报告发到邮箱');
    const { result } = mergeRulesCreateActs(llmOnlySearch, rules);
    expect(result.acts.some((a) => a.type === 'send')).toBe(false);
    expect(result.acts.some((a) => a.type === 'operate')).toBe(false);
    expect(result.acts.some((a) => a.type === 'create')).toBe(true);
  });
});
