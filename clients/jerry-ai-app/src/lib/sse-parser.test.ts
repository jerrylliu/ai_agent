/**
 * SSE 帧解析器单元测试
 *
 * 测试 sse-parser.ts 中的 parseSSEFrames 和 handleSSEEvents
 */

import { describe, it, expect, vi } from 'vitest';
import {
  parseSSEFrames,
  handleSSEEvents,
  taskPlanToOrchestrationPlan,
} from './sse-parser';
import type { TaskPlanEvent } from './sse-parser';

describe('sse-parser', () => {
  describe('parseSSEFrames', () => {
    it('应解析单个完整的 SSE 帧', () => {
      const input = 'event: metadata\ndata: {"usedKnowledgeBase":true,"contextCount":2}\n\n';
      const { events, remainingBuffer } = parseSSEFrames(input);

      expect(events).toHaveLength(1);
      expect(events[0].eventType).toBe('metadata');
      expect(events[0].eventData).toBe('{"usedKnowledgeBase":true,"contextCount":2}');
      expect(remainingBuffer).toBe('');
    });

    it('应解析多个连续 SSE 帧', () => {
      const input =
        'event: metadata\ndata: {"usedKnowledgeBase":true}\n\n' +
        'event: session_action\ndata: {"type":"switch_session"}\n\n' +
        'event: content\ndata: "你好"\n\n';

      const { events } = parseSSEFrames(input);
      expect(events).toHaveLength(3);
      expect(events[0].eventType).toBe('metadata');
      expect(events[1].eventType).toBe('session_action');
      expect(events[2].eventType).toBe('content');
    });

    it('不完整的帧应保留在 remainingBuffer 中', () => {
      const input = 'event: content\ndata: "你好"\n\nevent: metadata\ndata: {';
      const { events, remainingBuffer } = parseSSEFrames(input);

      expect(events).toHaveLength(1);
      expect(events[0].eventType).toBe('content');
      expect(remainingBuffer).toBe('event: metadata\ndata: {');
    });

    it('完全没有帧分隔符时应全部保留', () => {
      const input = 'event: content';
      const { events, remainingBuffer } = parseSSEFrames(input);

      expect(events).toHaveLength(0);
      expect(remainingBuffer).toBe('event: content');
    });

    it('应跳过空帧', () => {
      const input = '\n\nevent: content\ndata: "test"\n\n\n\n';
      const { events } = parseSSEFrames(input);
      expect(events).toHaveLength(1);
      expect(events[0].eventType).toBe('content');
    });

    it('应跳过无 event 字段的帧', () => {
      const input = 'data: something\n\n';
      const { events } = parseSSEFrames(input);
      expect(events).toHaveLength(0);
    });

    it('应正确处理 content 事件中 JSON 编码的中文', () => {
      const input = 'event: content\ndata: "你好世界"\n\n';
      const { events } = parseSSEFrames(input);
      expect(events[0].eventData).toBe('"你好世界"');
    });

    it('应正确处理含换行的 content', () => {
      // JSON.stringify("第一行\n第二行") => "第一行\n第二行"
      // 在 SSE data 行中，换行需要用 \n 转义（因为 data: 行以 \n 结尾）
      // 但 JSON.stringify 已经将 \n 转为 \\n，所以 data 行不会真的换行
      const encoded = JSON.stringify('第一行\n第二行');
      const input = `event: content\ndata: ${encoded}\n\n`;
      const { events } = parseSSEFrames(input);
      expect(events[0].eventData).toBe(encoded);
    });

    it('应正确处理 tool_status 事件', () => {
      const data = JSON.stringify({ toolName: 'search_web', label: '搜索网页', status: 'calling' });
      const input = `event: tool_status\ndata: ${data}\n\n`;
      const { events } = parseSSEFrames(input);
      expect(events[0].eventType).toBe('tool_status');
      expect(events[0].eventData).toBe(data);
    });

    it('应正确处理 heartbeat 事件', () => {
      const input = 'event: heartbeat\ndata: {}\n\n';
      const { events } = parseSSEFrames(input);
      expect(events[0].eventType).toBe('heartbeat');
      expect(events[0].eventData).toBe('{}');
    });

    it('应正确处理嵌套 JSON 的 metadata', () => {
      const data = JSON.stringify({
        usedKnowledgeBase: true,
        contextCount: 3,
        toolCalls: ['search_web', 'get_weather'],
        nested: { key: 'value' },
      });
      const input = `event: metadata\ndata: ${data}\n\n`;
      const { events } = parseSSEFrames(input);
      expect(events[0].eventData).toBe(data);
    });

    it('应正确处理空字符串输入', () => {
      const { events, remainingBuffer } = parseSSEFrames('');
      expect(events).toHaveLength(0);
      expect(remainingBuffer).toBe('');
    });

    it('未知事件类型应被解析但不会在 handleSSEEvents 中触发回调', () => {
      const input = 'event: unknown_type\ndata: "test"\n\n';
      const { events } = parseSSEFrames(input);
      expect(events).toHaveLength(1);
      expect(events[0].eventType).toBe('unknown_type');
    });
  });

  describe('handleSSEEvents', () => {
    it('应调用 onMetadata 回调', () => {
      const onMetadata = vi.fn();
      const events = [{ eventType: 'metadata', eventData: '{"usedKnowledgeBase":true,"contextCount":2}' }];

      handleSSEEvents(events, { onMetadata });

      expect(onMetadata).toHaveBeenCalledWith({ usedKnowledgeBase: true, contextCount: 2 });
    });

    it('应调用 onSessionAction 回调', () => {
      const onSessionAction = vi.fn();
      const events = [{ eventType: 'session_action', eventData: '{"type":"switch_session","payload":{"sessionId":"abc"}}' }];

      handleSSEEvents(events, { onSessionAction });

      expect(onSessionAction).toHaveBeenCalledWith({
        type: 'switch_session',
        payload: { sessionId: 'abc' },
      });
    });

    it('应调用 onToolStatus 回调', () => {
      const onToolStatus = vi.fn();
      const events = [{ eventType: 'tool_status', eventData: '{"toolName":"search_web","label":"搜索网页","status":"calling"}' }];

      handleSSEEvents(events, { onToolStatus });

      expect(onToolStatus).toHaveBeenCalledWith({
        toolName: 'search_web',
        label: '搜索网页',
        status: 'calling',
      });
    });

    it('应调用 onContent 回调', () => {
      const onContent = vi.fn();
      const events = [{ eventType: 'content', eventData: '"你好世界"' }];

      handleSSEEvents(events, { onContent });

      expect(onContent).toHaveBeenCalledWith('你好世界');
    });

    it('应调用 onDiskActionCard 回调（磁盘分析入口卡片）', () => {
      const onDiskActionCard = vi.fn();
      const events = [
        { eventType: 'disk_action_card', eventData: '{"volume":"C:","reason":"清理 C 盘空间"}' },
      ];

      handleSSEEvents(events, { onDiskActionCard });

      expect(onDiskActionCard).toHaveBeenCalledWith({ volume: 'C:', reason: '清理 C 盘空间' });
    });

    it('disk_action_card 缺少 volume 字段时也应正常解析', () => {
      const onDiskActionCard = vi.fn();
      const events = [{ eventType: 'disk_action_card', eventData: '{"reason":"释放磁盘空间"}' }];

      handleSSEEvents(events, { onDiskActionCard });

      expect(onDiskActionCard).toHaveBeenCalledWith({ reason: '释放磁盘空间' });
    });

    it('应调用 onHeartbeat 回调', () => {
      const onHeartbeat = vi.fn();
      const events = [{ eventType: 'heartbeat', eventData: '{}' }];

      handleSSEEvents(events, { onHeartbeat });

      expect(onHeartbeat).toHaveBeenCalled();
    });

    it('content 事件 JSON 解析失败时应使用原始 data', () => {
      const onContent = vi.fn();
      const events = [{ eventType: 'content', eventData: '{invalid json' }];

      handleSSEEvents(events, { onContent });

      expect(onContent).toHaveBeenCalledWith('{invalid json');
    });

    it('metadata 事件 JSON 解析失败时不应崩溃', () => {
      const onMetadata = vi.fn();
      const events = [{ eventType: 'metadata', eventData: '{invalid' }];

      // 不应抛错
      expect(() => handleSSEEvents(events, { onMetadata })).not.toThrow();
      expect(onMetadata).not.toHaveBeenCalled();
    });

    it('未提供回调时不应崩溃', () => {
      const events = [
        { eventType: 'metadata', eventData: '{"usedKnowledgeBase":true}' },
        { eventType: 'content', eventData: '"test"' },
        { eventType: 'heartbeat', eventData: '{}' },
      ];

      expect(() => handleSSEEvents(events, {})).not.toThrow();
    });

    it('应按顺序处理多个事件', () => {
      const order: string[] = [];
      const events = [
        { eventType: 'metadata', eventData: '{"usedKnowledgeBase":true}' },
        { eventType: 'content', eventData: '"你好"' },
        { eventType: 'content', eventData: '"世界"' },
      ];

      handleSSEEvents(events, {
        onMetadata: () => order.push('metadata'),
        onContent: (text) => order.push(`content:${text}`),
      });

      expect(order).toEqual(['metadata', 'content:你好', 'content:世界']);
    });

    it('session_action JSON 解析失败时不应崩溃', () => {
      const onSessionAction = vi.fn();
      const events = [{ eventType: 'session_action', eventData: '{invalid' }];

      expect(() => handleSSEEvents(events, { onSessionAction })).not.toThrow();
      expect(onSessionAction).not.toHaveBeenCalled();
    });

    it('tool_status JSON 解析失败时不应崩溃', () => {
      const onToolStatus = vi.fn();
      const events = [{ eventType: 'tool_status', eventData: '{invalid' }];

      expect(() => handleSSEEvents(events, { onToolStatus })).not.toThrow();
      expect(onToolStatus).not.toHaveBeenCalled();
    });

    it('应调用 onWorkflowEvent 回调（workflow_start）', () => {
      const onWorkflowEvent = vi.fn();
      const data = JSON.stringify({ workflowId: 'wf1', name: '搜索流水线', totalSteps: 2 });
      const events = [{ eventType: 'workflow_start', eventData: data }];

      handleSSEEvents(events, { onWorkflowEvent });

      expect(onWorkflowEvent).toHaveBeenCalledWith({
        type: 'workflow_start',
        workflowId: 'wf1',
        name: '搜索流水线',
        totalSteps: 2,
      });
    });

    it('应调用 onWorkflowEvent 回调（workflow_step_start）', () => {
      const onWorkflowEvent = vi.fn();
      const data = JSON.stringify({
        workflowId: 'wf1',
        stepId: 's1',
        stepIndex: 1,
        totalSteps: 2,
        description: '搜索资料',
        tool: 'search_web',
      });
      const events = [{ eventType: 'workflow_step_start', eventData: data }];

      handleSSEEvents(events, { onWorkflowEvent });

      expect(onWorkflowEvent).toHaveBeenCalledWith({
        type: 'workflow_step_start',
        workflowId: 'wf1',
        stepId: 's1',
        stepIndex: 1,
        totalSteps: 2,
        description: '搜索资料',
        tool: 'search_web',
      });
    });

    it('应调用 onWorkflowEvent 回调（workflow_step_done）', () => {
      const onWorkflowEvent = vi.fn();
      const data = JSON.stringify({
        workflowId: 'wf1',
        stepId: 's1',
        status: 'success',
        durationMs: 1200,
      });
      const events = [{ eventType: 'workflow_step_done', eventData: data }];

      handleSSEEvents(events, { onWorkflowEvent });

      expect(onWorkflowEvent).toHaveBeenCalledWith({
        type: 'workflow_step_done',
        workflowId: 'wf1',
        stepId: 's1',
        status: 'success',
        durationMs: 1200,
      });
    });

    it('应调用 onWorkflowEvent 回调（workflow_complete）', () => {
      const onWorkflowEvent = vi.fn();
      const data = JSON.stringify({
        workflowId: 'wf1',
        status: 'partial',
        totalSteps: 3,
        successCount: 2,
        failedCount: 1,
        totalDurationMs: 5400,
      });
      const events = [{ eventType: 'workflow_complete', eventData: data }];

      handleSSEEvents(events, { onWorkflowEvent });

      expect(onWorkflowEvent).toHaveBeenCalledWith({
        type: 'workflow_complete',
        workflowId: 'wf1',
        status: 'partial',
        totalSteps: 3,
        successCount: 2,
        failedCount: 1,
        totalDurationMs: 5400,
      });
    });

    it('workflow 事件 JSON 解析失败时不应崩溃', () => {
      const onWorkflowEvent = vi.fn();
      const events = [{ eventType: 'workflow_start', eventData: '{invalid' }];

      expect(() => handleSSEEvents(events, { onWorkflowEvent })).not.toThrow();
      expect(onWorkflowEvent).not.toHaveBeenCalled();
    });

    it('应调用 onCitations 回调（RAG 引用列表）', () => {
      const onCitations = vi.fn();
      const data = JSON.stringify({
        citations: [
          { ref: 1, documentId: 'doc-1', title: '测试文档一', snippet: '这是第一份文档的片段' },
          { ref: 2, documentId: 'doc-2', title: '测试文档二', snippet: '这是第二份文档的片段' },
        ],
      });
      const events = [{ eventType: 'citations', eventData: data }];

      handleSSEEvents(events, { onCitations });

      expect(onCitations).toHaveBeenCalledWith({
        citations: [
          { ref: 1, documentId: 'doc-1', title: '测试文档一', snippet: '这是第一份文档的片段' },
          { ref: 2, documentId: 'doc-2', title: '测试文档二', snippet: '这是第二份文档的片段' },
        ],
      });
    });

    it('citations 帧 应能通过 parseSSEFrames 正确解析', () => {
      const data = JSON.stringify({
        citations: [{ ref: 1, documentId: 'doc-1', title: '测试文档一', snippet: '片段' }],
      });
      const input = `event: citations\ndata: ${data}\n\n`;
      const { events } = parseSSEFrames(input);

      expect(events).toHaveLength(1);
      expect(events[0].eventType).toBe('citations');
      expect(events[0].eventData).toBe(data);
    });

    it('citations JSON 解析失败时不应崩溃', () => {
      const onCitations = vi.fn();
      const events = [{ eventType: 'citations', eventData: '{invalid' }];

      expect(() => handleSSEEvents(events, { onCitations })).not.toThrow();
      expect(onCitations).not.toHaveBeenCalled();
    });

    it('应调用 onContentReset 回调（重写热替换）', () => {
      const onContentReset = vi.fn();
      const events = [{ eventType: 'content_reset', eventData: '{}' }];

      handleSSEEvents(events, { onContentReset });

      expect(onContentReset).toHaveBeenCalledTimes(1);
    });

    it('应调用 onReviewResult 回调（review_result）', () => {
      const onReviewResult = vi.fn();
      const data = JSON.stringify({ status: 'revised', reason: '残留标记', reviewPassed: true });
      const events = [{ eventType: 'review_result', eventData: data }];

      handleSSEEvents(events, { onReviewResult });

      expect(onReviewResult).toHaveBeenCalledWith({
        status: 'revised',
        reason: '残留标记',
        reviewPassed: true,
      });
    });

    it('review_result JSON 解析失败时不应崩溃', () => {
      const onReviewResult = vi.fn();
      const events = [{ eventType: 'review_result', eventData: '{invalid' }];

      expect(() => handleSSEEvents(events, { onReviewResult })).not.toThrow();
      expect(onReviewResult).not.toHaveBeenCalled();
    });

    it('未知事件类型应被忽略', () => {
      const onContent = vi.fn();
      const events = [{ eventType: 'unknown_event', eventData: '"test"' }];

      handleSSEEvents(events, { onContent });
      expect(onContent).not.toHaveBeenCalled();
    });

    it('空事件数组不应触发任何回调', () => {
      const onMetadata = vi.fn();
      const onContent = vi.fn();

      handleSSEEvents([], { onMetadata, onContent });

      expect(onMetadata).not.toHaveBeenCalled();
      expect(onContent).not.toHaveBeenCalled();
    });
  });

  describe('taskPlanToOrchestrationPlan', () => {
    const taskPlan: TaskPlanEvent = {
      runId: 'run-1',
      mode: 'multi',
      nodes: [
        {
          nodeId: 's1',
          kind: 'retrieve',
          title: '检索：AI 应用平台建设',
          instruction: '检索：AI 应用平台建设',
          capability: 'retrieve.mixed',
          dependsOn: [],
        },
        {
          nodeId: 's2',
          kind: 'reason',
          title: '对比分析',
          instruction: '对比分析',
          capability: 'llm.reason',
          dependsOn: ['s1'],
        },
        {
          nodeId: 'synthesizer',
          kind: 'synthesize',
          title: '汇总',
          instruction: '汇总',
          capability: 'llm.synthesize',
          dependsOn: ['s2'],
        },
      ],
      budget: { maxRounds: 1, deadlineMs: 240_000 },
      source: 'compiler',
    };

    it('保留全部节点（含汇总节点），不做 4 步截断', () => {
      const plan = taskPlanToOrchestrationPlan(taskPlan);

      expect(plan.kind).toBe('task_graph');
      expect(plan.steps.map((step) => step.stepId)).toEqual([
        's1',
        's2',
        'synthesizer',
      ]);
    });

    it('超过 4 个节点时仍完整映射', () => {
      const longPlan: TaskPlanEvent = {
        ...taskPlan,
        nodes: Array.from({ length: 7 }, (_, index) => ({
          nodeId: `n${index + 1}`,
          kind: 'reason' as const,
          title: `步骤 ${index + 1}`,
          instruction: `步骤 ${index + 1}`,
          capability: 'llm.reason',
          dependsOn: [],
        })),
      };

      expect(taskPlanToOrchestrationPlan(longPlan).steps).toHaveLength(7);
    });
  });
});
