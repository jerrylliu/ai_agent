import React, { useRef, useEffect } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { Avatar, AvatarFallback, AvatarImage } from "../ui/avatar";
import ChatBubble from "./ChatBubble";
import type { Message } from "../../types/session";
import type { WorkflowProgress } from "../../hooks/useChat";
import type {
  AgentNodeEvent,
  AgentStatusEvent,
  OrchestrationPlanEvent,
} from "../../lib/sse-parser";
import type { OrchestrationStreamStatus } from "../../lib/orchestration-graph";
// P4 优化：编排 DAG 依赖 @xyflow/react（体积较大），改为按需加载，
// 未触发多轮编排的普通聊天不下载该 chunk。
const OrchestrationGraph = React.lazy(() => import("./OrchestrationGraph"));
import { DEFAULT_AI_AVATAR_URL } from "../../lib/constants";

/** 编排分派/回落文案：DAG 状态条与文本进度面板共用，避免两处各写一份 */
function AgentStatusLabel({
  status,
  running = true,
}: {
  status?: AgentStatusEvent | null;
  /** 流是否仍在执行：结束后不再转圈，改成静态完成标记 */
  running?: boolean;
}) {
  if (status?.phase === "fallback") {
    return (
      <span className="text-amber-500">
        ⚠ {status.agentName} 执行异常，已回落主链路
      </span>
    );
  }
  return (
    <>
      {running ? (
        <svg
          className="animate-spin h-3 w-3 flex-shrink-0"
          xmlns="http://www.w3.org/2000/svg"
          fill="none"
          viewBox="0 0 24 24"
        >
          <circle
            className="opacity-25"
            cx="12"
            cy="12"
            r="10"
            stroke="currentColor"
            strokeWidth="4"
          ></circle>
          <path
            className="opacity-75"
            fill="currentColor"
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
          ></path>
        </svg>
      ) : null}
      {/* min-w-0 + break-words：窄屏（手机）下长文案折行，不撑破气泡 */}
      <span className="min-w-0 break-words">
        {status?.agentName
          ? running
            ? status.phase === "dispatch"
              ? `已分派给 ${status.agentName}`
              : `${status.agentName} 执行中`
            : `由 ${status.agentName} 处理`
          : "Agent 编排执行中"}
      </span>
    </>
  );
}

/**
 * 分派状态条（挂在 DAG 上方）
 *
 * DAG 只表达流水线，不体现"这次派给了哪个专家"；此前有 DAG 时整块状态面板被
 * 替换掉，分派对象与回落告警就都看不到了。状态条只保留一行，节点进度交给 DAG，
 * 不重复渲染节点列表。
 */
function AgentStatusBar({
  status,
  running = true,
}: {
  status: AgentStatusEvent;
  running?: boolean;
}) {
  const fallback = status.phase === "fallback";
  return (
    <div
      className={`flex items-center gap-1.5 rounded-md border px-2 py-1 text-xs font-medium ${
        fallback
          ? "border-amber-500/40 bg-amber-500/10"
          : "border-border bg-muted/40"
      }`}
    >
      <AgentStatusLabel status={status} running={running} />
    </div>
  );
}

interface MessageListProps {
  messages: Message[];
  isTyping: boolean;
  toolStatuses: { status: string; label: string }[];
  workflowStatus: WorkflowProgress | null;
  /** Agent 编排进度：分派状态（agent_status 事件） */
  agentStatus: AgentStatusEvent | null;
  /** Agent 编排进度：已到达的节点序列（agent_node 事件） */
  agentNodes: AgentNodeEvent[];
  /** 多轮编排原始节点事件（含多轮重复 stepId，供 DAG 还原轮次） */
  agentNodeEvents?: AgentNodeEvent[];
  /** 多轮编排计划（orchestration_plan 事件）；存在时用 DAG 替换文本进度面板 */
  orchestrationPlan?: OrchestrationPlanEvent | null;
  /** 刷新/切换会话恢复的运行状态（快照 status），非流式时用于渲染失败节点 */
  orchestrationStatusOverride?: OrchestrationStreamStatus | null;
  /** 审查 P1-#3：流空闲超时（60s 无任何 SSE 事件含心跳）提示态 */
  streamStalled: boolean;
  /** 流是否以异常结束（非用户取消）：用于把未完成的编排节点标红，避免误显示为 done */
  streamFailed?: boolean;
  messagesEndRef: React.RefObject<HTMLDivElement | null>;
  currentSessionId: string | null;
  feedbackState: Record<string, "positive" | "negative" | null>;
  onFeedbackStateChange: (state: Record<string, "positive" | "negative" | null>) => void;
  onCopyToast: (toast: { show: boolean; message: string; x: number; y: number }) => void;
  onFeedbackToast: (toast: { show: boolean; message: string; x: number; y: number }) => void;
  onUpdateMessage: (id: string, content: string) => Promise<void>;
  onDeleteMessage: (id: string) => void;
  onAlert: (message: string) => void;
  /** 重试上一轮（错误态助手消息上的按钮）：重放会话作业快照，不重复副作用 */
  onRetry?: () => void;
  isSessionSwitchRef: React.MutableRefObject<boolean>;
  isAtBottomRef: React.MutableRefObject<boolean>;
}

const MessageList: React.FC<MessageListProps> = ({
  messages,
  isTyping,
  toolStatuses,
  workflowStatus,
  agentStatus,
  agentNodes,
  agentNodeEvents = [],
  orchestrationPlan,
  orchestrationStatusOverride,
  streamStalled,
  streamFailed = false,
  messagesEndRef,
  currentSessionId,
  feedbackState,
  onFeedbackStateChange,
  onCopyToast,
  onFeedbackToast,
  onUpdateMessage,
  onDeleteMessage,
  onAlert,
  onRetry,
  isSessionSwitchRef,
  isAtBottomRef,
}) => {
  const chatListRef = useRef<HTMLDivElement>(null);

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => chatListRef.current,
    estimateSize: (index) => {
      const msg = messages[index];
      if (!msg) return 100;
      if (msg.role === 'user') {
        const len = msg.content?.length || 0;
        if (len < 50) return 80;
        if (len < 200) return 120;
        return 180;
      }
      const len = msg.content?.length || 0;
      if (len < 50) return 120;
      if (len < 200) return 200;
      if (len < 500) return 350;
      if (len < 1000) return 500;
      if (len < 2000) return 700;
      if (len < 4000) return 1000;
      return 1400;
    },
    overscan: 15,
    // 按消息 id 建立测量缓存：生成结束后消息数组会被服务端数据原位替换
    // （临时 id → 落库 id），默认按 index 缓存会把旧尺寸套在新消息上，
    // 造成总高度计算漂移；按 key 缓存则新 id 触发重新测量，位置保持稳定
    getItemKey: (index) => messages[index]?.id ?? `idx-${index}`,
  });

  // 自动滚动：
  //   1) 新消息加入时滚到底部（保持原有行为）
  //   2) 流式生成时最新消息内容增长也跟随滚动（仅当用户停留在底部附近），
  //      否则长回答会一直长在视口外，用户必须手动下翻才能看到新内容
  const prevMessageCountRef = useRef(messages.length);
  const prevLastContentLenRef = useRef(
    messages[messages.length - 1]?.content?.length ?? 0,
  );
  useEffect(() => {
    const countIncreased =
      messages.length > 0 && messages.length > prevMessageCountRef.current;
    const lastContentLen =
      messages[messages.length - 1]?.content?.length ?? 0;
    const contentGrew =
      !countIncreased && lastContentLen > prevLastContentLenRef.current;

    if ((countIncreased || contentGrew) && isAtBottomRef.current) {
      requestAnimationFrame(() => {
        // 新消息用 smooth 提示有新内容；流式增长用 instant，避免平滑动画
        // 被高频内容更新反复打断反而跟不上底部
        virtualizer.scrollToIndex(messages.length - 1, {
          align: 'end',
          behavior: countIncreased ? 'smooth' : 'instant',
        });
      });
    }
    prevMessageCountRef.current = messages.length;
    prevLastContentLenRef.current = lastContentLen;
  }, [messages, virtualizer]);

  // 会话切换时滚动到底部
  useEffect(() => {
    if (isSessionSwitchRef.current && messages.length > 0) {
      isSessionSwitchRef.current = false;
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          virtualizer.scrollToIndex(messages.length - 1, { align: 'end', behavior: 'instant' });
          isAtBottomRef.current = true;
        });
      });
    }
  }, [messages]);

  // 监听滚动位置，判断用户是否在底部附近
  useEffect(() => {
    const scrollEl = chatListRef.current;
    if (!scrollEl) return;

    const handleScroll = () => {
      const { scrollTop, scrollHeight, clientHeight } = scrollEl;
      isAtBottomRef.current = scrollHeight - scrollTop - clientHeight < 150;
    };

    scrollEl.addEventListener('scroll', handleScroll, { passive: true });
    return () => scrollEl.removeEventListener('scroll', handleScroll);
  }, []);

  // 多轮编排流状态（不新增后端事件，用现有 loading/agentStatus/review_result 派生）：
  // - Agent fallback 或流异常结束 → failed
  // - AI 仍在输入且自检结果未落地 → running
  // - 收到 review_result（草稿态解除）或流正常结束 → done
  const lastMessage = messages[messages.length - 1];
  const reviewSettled =
    lastMessage?.role === 'assistant' &&
    !!lastMessage.reviewStatus &&
    lastMessage.reviewStatus !== 'draft';
  const orchestrationStreamStatus: OrchestrationStreamStatus =
    agentStatus?.phase === 'fallback' || streamFailed
      ? 'failed'
      : isTyping && !reviewSettled
        ? 'running'
        : // 非流式场景（刷新/切换会话恢复快照）沿用快照记录的结局，
          // 避免把失败运行的未执行节点误渲染为"已完成"
          (orchestrationStatusOverride ?? 'done');

  return (
    <div ref={chatListRef} className="flex-1 overflow-y-auto p-6 min-w-0" style={{ overflowX: 'hidden' }}>
      {/* 内容列限宽：AI 消息改为全宽卡片后，超宽窗口下需限制内容列（约 900px 居中）
          保证行长可读；移动端/窄窗口列宽 < 900px，w-full 不产生任何影响 */}
      <div className="mx-auto w-full max-w-[900px]">
      <div
        style={{
          height: virtualizer.getTotalSize(),
          width: '100%',
          position: 'relative',
        }}
      >
        {virtualizer.getVirtualItems().map((virtualItem) => {
          const message = messages[virtualItem.index];
          const prevMessage = virtualItem.index > 0 ? messages[virtualItem.index - 1] : undefined;
          return (
            <div
              key={message.id}
              data-index={virtualItem.index}
              ref={virtualizer.measureElement}
              className={`flex ${message.role === "user" ? "justify-end" : "justify-start"} min-w-0`}
              style={{
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                transform: `translateY(${virtualItem.start}px)`,
                paddingBottom: '16px',
              }}
            >
              <ChatBubble
                message={message}
                prevMessage={prevMessage}
                currentSessionId={currentSessionId}
                feedbackState={feedbackState}
                onFeedbackStateChange={onFeedbackStateChange}
                onCopyToast={onCopyToast}
                onFeedbackToast={onFeedbackToast}
                onUpdateMessage={onUpdateMessage}
                onDeleteMessage={onDeleteMessage}
                onAlert={onAlert}
                onRetry={
                  // 仅在最后一条错误态助手消息上提供重试，避免历史错误反复可点
                  message.role === 'assistant' &&
                  message.status === 'error' &&
                  virtualItem.index === messages.length - 1
                    ? onRetry
                    : undefined
                }
                orchestrationSlot={
                  // 多轮编排 DAG 挂在本次回答（最后一条 assistant 消息）气泡内部，
                  // 跟随消息滚动/落定，而不是悬浮在消息列表末尾；
                  // 发送新消息时 useChat 会清空 orchestrationPlan，因此不会串到下一轮
                  !isTyping &&
                  orchestrationPlan &&
                  message.role === 'assistant' &&
                  virtualItem.index === messages.length - 1 ? (
                    <div className="space-y-2">
                      {/* 分派状态与 DAG 并存：DAG 不能表达"派给了谁 / 是否回落" */}
                      {agentStatus && (
                        <AgentStatusBar status={agentStatus} running={false} />
                      )}
                      <React.Suspense fallback={null}>
                        <OrchestrationGraph
                          plan={orchestrationPlan}
                          nodeEvents={agentNodeEvents}
                          streamStatus={orchestrationStreamStatus}
                          collapsible
                          defaultCollapsed
                        />
                      </React.Suspense>
                    </div>
                  ) : undefined
                }
              />
            </div>
          );
        })}
      </div>
      {/* AI正在输入动画 */}
      {isTyping && (
        <div className="flex justify-start">
          <div className="flex max-w-full flex-row space-x-3">
            <Avatar className="h-8 w-8 flex-shrink-0">
              <AvatarImage src={DEFAULT_AI_AVATAR_URL} />
              <AvatarFallback>AI</AvatarFallback>
            </Avatar>
            <div className="bg-card border border-gray-200 dark:border-slate-600 rounded-lg p-3 cyberpunk-ai-msg">
              {/* 多轮编排：有计划时用 DAG 替换节点列表，分派状态保留在 DAG 上方一行 */}
              {orchestrationPlan ? (
                <div className="mb-2 space-y-2">
                  {agentStatus && <AgentStatusBar status={agentStatus} />}
                  <React.Suspense fallback={null}>
                    <OrchestrationGraph
                      plan={orchestrationPlan}
                      nodeEvents={agentNodeEvents}
                      streamStatus={orchestrationStreamStatus}
                    />
                  </React.Suspense>
                </div>
              ) : (
                (agentStatus || agentNodes.length > 0) && (
                <div className="mb-2 rounded-md border border-border bg-muted/40 p-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    <AgentStatusLabel status={agentStatus} running={isTyping} />
                  </div>
                  <div className="mt-1 flex flex-col space-y-1">
                    {agentNodes.map((node) => (
                      <div key={`${node.node}-${node.phase}`} className="flex items-center space-x-2 text-xs text-muted-foreground">
                        {node.phase === 'start' ? (
                          <svg className="animate-spin h-3 w-3 flex-shrink-0" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                          </svg>
                        ) : (
                          <span className="text-green-500">✓</span>
                        )}
                        <span title={node.detail}>
                          {node.label}
                          {node.detail ? `（${node.detail}）` : ''}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
                )
              )}
              {workflowStatus && (
                <div className="mb-2 rounded-md border border-border bg-muted/40 p-2">
                  <div className="flex items-center gap-1.5 text-xs font-medium">
                    <span>{workflowStatus.name}</span>
                    <span className="text-muted-foreground">
                      {workflowStatus.steps.filter(s => s.status !== 'running').length}/{workflowStatus.totalSteps}
                    </span>
                    {workflowStatus.status !== 'running' && (
                      <span className="text-muted-foreground">
                        （{workflowStatus.status === 'completed' ? '已完成' : workflowStatus.status === 'partial' ? '部分成功' : '已失败'}）
                      </span>
                    )}
                  </div>
                  <div className="mt-1 flex flex-col space-y-1">
                    {workflowStatus.steps.map((step) => (
                      <div key={step.stepId} className="flex items-center space-x-2 text-xs text-muted-foreground">
                        {step.status === 'running' ? (
                          <svg className="animate-spin h-3 w-3 flex-shrink-0" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                            <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                            <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                          </svg>
                        ) : (
                          <span className={step.status === 'success' ? 'text-green-500' : 'text-red-500'}>
                            {step.status === 'success' ? '✓' : '✗'}
                          </span>
                        )}
                        <span title={step.error}>
                          {step.description || step.tool || step.stepId}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
              {/* 审查 P1-#3：流空闲超时提示——Agent 长任务期间 60s 无任何 SSE 事件（含心跳）
                  时告知用户连接疑似中断，而不是面对"永远转圈" */}
              {streamStalled && (
                <div className="mb-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs text-amber-600 dark:text-amber-400">
                  ⚠ 已超过 60 秒未收到服务端任何响应（含心跳），连接可能已中断。
                  可点击输入框旁的停止按钮后重试。
                </div>
              )}
              {toolStatuses.length > 0 && toolStatuses.some(s => s.status !== 'done') ? (
                <div className="flex flex-col space-y-1 text-sm text-muted-foreground">
                  {toolStatuses.filter(s => s.status !== 'done').map((ts, idx) => (
                    <div key={idx} className="flex items-center space-x-2">
                      <svg className="animate-spin h-4 w-4" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                      </svg>
                      <span>{ts.label}{ts.status === 'executing' ? '中...' : '...'}</span>
                    </div>
                  ))}
                </div>
              ) : (
                <div className="flex space-x-1">
                  <div className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: "0ms" }}></div>
                  <div className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: "150ms" }}></div>
                  <div className="w-2 h-2 bg-gray-400 rounded-full animate-bounce" style={{ animationDelay: "300ms" }}></div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
      {/* 消息列表底部锚点 */}
      <div ref={messagesEndRef} />
      </div>
    </div>
  );
};

export default MessageList;
