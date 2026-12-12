/**
 * turn-resolver.spec.ts
 *
 * 覆盖"会话回合动作解析"：
 *   - 元指令同义词（重试/继续/取消/确认/修改）不能被当成任务内容
 *   - 指代型指令必须依赖会话状态（待澄清/待确认/可重放作业）
 *   - "重新发送"属于外发意图，不得被误判成 retry
 *   - 纯指代文本与"研究主题充分性"的判定
 *
 * 这是"重试被当成研究主题"事故的回归防线。
 */
import {
  isMetaOnlyText,
  isReferentialOnlyText,
  isResearchTopicSufficient,
} from './turn-contract.js';
import { resolveTurnAction } from './turn-resolver.js';

describe('resolveTurnAction', () => {
  it('重试同义词 → retry', () => {
    for (const text of ['重试', '再试一次', '再来一次', '重新跑一下', '帮我重试']) {
      expect(resolveTurnAction(text).kind).toBe('retry');
    }
  });

  it('"重新发送"是外发意图，不得当作 retry', () => {
    expect(resolveTurnAction('重新发送').kind).toBe('new_task');
    expect(resolveTurnAction('再发一次').kind).toBe('new_task');
  });

  it('重新生成 → regenerate（且不被 retry 抢先匹配）', () => {
    expect(resolveTurnAction('重新生成').kind).toBe('regenerate');
    expect(resolveTurnAction('换个答案').kind).toBe('regenerate');
  });

  it('继续 → continue', () => {
    expect(resolveTurnAction('继续').kind).toBe('continue');
    expect(resolveTurnAction('接着写').kind).toBe('continue');
  });

  it('取消 → cancel（优先级最高）', () => {
    expect(resolveTurnAction('取消').kind).toBe('cancel');
    expect(resolveTurnAction('算了').kind).toBe('cancel');
    expect(resolveTurnAction('不用了').kind).toBe('cancel');
  });

  it('修改类 → modify 并携带要求', () => {
    const action = resolveTurnAction('换个角度，缩短到 200 字');
    expect(action.kind).toBe('modify');
    expect(action.instruction).toContain('缩短');
    expect(resolveTurnAction('换成表格').kind).toBe('modify');
    expect(resolveTurnAction('补充结论').kind).toBe('modify');
  });

  it('看不出指向上一轮的"删掉…"回落为新任务，避免嫁接到无关旧任务', () => {
    expect(resolveTurnAction('删掉文档里的第三章').kind).toBe('new_task');
  });

  it('存在待澄清作业时，普通回答 → clarify_response', () => {
    const action = resolveTurnAction('chromaDB 和 milvus 的优劣对比', {
      awaitingClarification: { jobId: 'job-1', expectedSlot: 'topic' },
    });
    expect(action.kind).toBe('clarify_response');
    expect(action.targetJobId).toBe('job-1');
  });

  it('待澄清时"补充/改成…"是填槽，不能被误判成修改上一轮', () => {
    const state = {
      awaitingClarification: { jobId: 'job-1', expectedSlot: 'topic' },
    };
    expect(
      resolveTurnAction('补充一下：chromaDB 和 milvus', state).kind,
    ).toBe('clarify_response');
    expect(resolveTurnAction('改成研究向量数据库', state).kind).toBe(
      'clarify_response',
    );
  });

  it('存在挂起确认时，确认/拒绝分别 → confirm / deny', () => {
    const state = { awaitingConfirmation: { jobId: 'job-2' } };
    expect(resolveTurnAction('确认', state).kind).toBe('confirm');
    expect(resolveTurnAction('可以', state).kind).toBe('confirm');
    expect(resolveTurnAction('不用', state).kind).toBe('deny');
  });

  it('没有挂起确认时，"确认"不应变成 confirm', () => {
    expect(resolveTurnAction('确认').kind).toBe('new_task');
  });

  it('普通研究请求 → new_task', () => {
    expect(
      resolveTurnAction('在AI应用场景下，调研 chromaDB 和 milvus 的优劣')
        .kind,
    ).toBe('new_task');
  });
});

describe('isMetaOnlyText', () => {
  it('纯指令/指代判为 true', () => {
    for (const text of ['重试', '继续', '取消', '那个呢', '这个再改改', '']) {
      expect(isMetaOnlyText(text)).toBe(true);
    }
  });

  it('带实际内容的句子判为 false', () => {
    for (const text of [
      '调研 chromaDB 和 milvus',
      '这个方案的成本是多少',
      '把报告改成 PDF',
    ]) {
      expect(isMetaOnlyText(text)).toBe(false);
    }
  });
});

describe('isReferentialOnlyText', () => {
  it('只有指代、依赖上文的话语判为 true', () => {
    for (const text of ['那个呢', '这个', '它', '上面那个', '那些']) {
      expect(isReferentialOnlyText(text)).toBe(true);
    }
  });

  it('社交寒暄不触发澄清（不能把"谢谢"当成指代）', () => {
    for (const text of ['谢谢', '好的', '嗯嗯', '可以']) {
      expect(isReferentialOnlyText(text)).toBe(false);
    }
  });

  it('有实际内容或空文本判为 false', () => {
    for (const text of ['', '这个方案的成本是多少', '那个文档帮我总结一下']) {
      expect(isReferentialOnlyText(text)).toBe(false);
    }
  });
});

describe('isResearchTopicSufficient', () => {
  it('纯指令/过短的主题不充分', () => {
    expect(isResearchTopicSufficient('重试')).toBe(false);
    expect(isResearchTopicSufficient('帮我研究一下')).toBe(false);
    expect(isResearchTopicSufficient('调研一下')).toBe(false);
    expect(isResearchTopicSufficient('那个')).toBe(false);
  });

  it('具体主题充分', () => {
    expect(
      isResearchTopicSufficient('在AI应用场景下调研 chromaDB 和 milvus 的优劣'),
    ).toBe(true);
  });
});

// ==================== 对话级评测集（步骤 8） ====================

describe('对话级评测集：回合动作', () => {
  const cases: Array<{
    name: string;
    text: string;
    state?: Parameters<typeof resolveTurnAction>[1];
    expected: string;
  }> = [
    {
      name: '超时后用户说重试 → 重放上一轮，而不是研究"重试"',
      text: '重试',
      state: { lastReplayableJob: { jobId: 'job-a' } },
      expected: 'retry',
    },
    {
      name: '研究计划超时后说继续 → 继续原任务',
      text: '继续',
      state: { lastReplayableJob: { jobId: 'job-a' } },
      expected: 'continue',
    },
    {
      name: '等待澄清时补充主题 → 填槽',
      text: 'chromaDB 和 milvus',
      state: { awaitingClarification: { jobId: 'job-b', expectedSlot: 'topic' } },
      expected: 'clarify_response',
    },
    {
      name: '待确认时说取消 → 取消',
      text: '取消',
      state: { awaitingConfirmation: { jobId: 'job-c' } },
      expected: 'cancel',
    },
    {
      name: '基于上一轮改格式 → 修改',
      text: '改成 PDF 并发我邮箱',
      state: { lastReplayableJob: { jobId: 'job-a' } },
      expected: 'modify',
    },
    {
      name: '全新话题 → 新任务',
      text: '帮我分析这份财报的现金流',
      expected: 'new_task',
    },
  ];

  it.each(cases)('$name', ({ text, state, expected }) => {
    expect(resolveTurnAction(text, state).kind).toBe(expected);
  });
});
