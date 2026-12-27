import { useState, useRef, useEffect } from "react";
import {
  saveChatHistory,
  getAIResponse,
  callQuantumCommand,
  getSessions,
  createSession,
  deleteSession,
  getSessionMessages,
  updateSessionTitle,
  toggleSessionPin,
  duplicateSession as duplicateSessionApi,
  exportSession as exportSessionApi,
  updateMessage as updateMessageApi,
  deleteMessage as deleteMessageApi,
  uploadFile,
  uploadToKnowledgeBase,
  extractDocument,
  getKnowledgeBaseStatus,
  getModelInfo,
  switchModel as switchModelApi,
  setModelApiKey,
  probeModelCapabilities as probeModelCapabilitiesApi,
  subscribeChatEvents,
  fetchFeatureDefaults,
  fetchUploadExtractSettings,
  getOrchestrationSnapshot,
} from "../lib/api";
import type {
  AvailableModel,
  ClientTurnAction,
  ToolStatusEvent,
  ConfirmationRequestEvent,
  WorkflowEvent,
  AgentNodeEvent,
  AgentStatusEvent,
  OrchestrationPlanEvent,
  OrchestrationSnapshot,
} from "../lib/api";
import type { AppSettings } from "../stores/settings-store";
import { useSettingsStore } from "../stores/settings-store";
import { useConfirmStore } from "../stores/confirm-store";
import { generateId, generateSessionId } from "../lib/utils";
import { useQuantumCircuitStore } from "../stores/quantum-circuit-store";
import { useUIStore } from "../stores/ui-store";
import { taskPlanToOrchestrationPlan } from "../lib/sse-parser";
import { ERROR_MESSAGE } from "../lib/constants";
import { isTauri, isMobileViewport } from "../lib/window";

/**
 * 量子线路指令关键词：命中才调用 POST /quantum/command 结构化解析。
 * 前置关键词门避免每条普通聊天都多一次 LLM 结构化调用；
 * 解析失败或判定非量子指令时回落普通聊天链路
 */
const QUANTUM_INTENT_PATTERN =
  /量子|贝尔|纠缠|GHZ|CNOT|量子门|量子线路|线路编辑器|叠加态|量子叠加|量子模拟/;
import {
  DEFAULT_DISK_VOLUME,
  openDiskAnalyzerWithIntent,
} from "../lib/disk-intent";
import { Session, Message, HistoryItem, WorkflowProgress } from "../types/session";

// 类型来源已迁移到 types/session（Message.workflowCards 需引用），此处 re-export 保持兼容
export type { WorkflowProgress };

/** 审查 P1-#3：流空闲判定阈值（毫秒）——服务端心跳间隔为 15s（sse-writer.ts），
 *  连续 60s 无任何 SSE 事件（含心跳）视为连接疑似中断 */
const STREAM_STALL_TIMEOUT_MS = 60_000;
/** 流空闲检测的轮询间隔 */
const STREAM_STALL_CHECK_INTERVAL_MS = 15_000;

/**
 * 保存聊天记录（带一次重试）
 *
 * 为什么需要重试：助手回复保存发生在 SSE 流刚结束的时点，弱网/丢包环境下
 * 该请求可能瞬时失败（浏览器常误报为 CORS 预检失败或 fetch failed）。
 * 若不重试，回复气泡会因未入库而被会话刷新抹掉，用户看到"回复闪现后消失"。
 */
async function saveChatHistoryWithRetry(
  data: Parameters<typeof saveChatHistory>[0],
): Promise<{ id: number }> {
  try {
    return await saveChatHistory(data);
  } catch (error) {
    console.warn("保存聊天记录失败，2 秒后重试一次:", error);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    // 重试仍失败则抛出，由调用方兜底
    return saveChatHistory(data);
  }
}

/**
 * 将 workflow_* SSE 事件归并为下一个进度状态（纯函数，便于测试）
 * @param prev 当前快照（可能为 null）
 * @returns null 表示无进行中的工作流（complete 后由调用方清空）
 */
function applyWorkflowEvent(
  prev: WorkflowProgress | null,
  event: WorkflowEvent,
): WorkflowProgress | null {
  switch (event.type) {
    case "workflow_start":
      return {
        workflowId: event.workflowId,
        name: event.name,
        totalSteps: event.totalSteps,
        steps: [],
        status: "running",
      };
    case "workflow_step_start": {
      // 兜底：未收到 start 事件时先初始化骨架
      const base: WorkflowProgress = prev ?? {
        workflowId: event.workflowId,
        name: "工作流",
        totalSteps: event.totalSteps,
        steps: [],
        status: "running",
      };
      return {
        ...base,
        steps: [
          ...base.steps,
          {
            stepId: event.stepId,
            stepIndex: event.stepIndex,
            description: event.description,
            tool: event.tool,
            status: "running",
          },
        ],
      };
    }
    case "workflow_step_done": {
      if (!prev) return prev;
      return {
        ...prev,
        steps: prev.steps.map((s) =>
          s.stepId === event.stepId
            ? {
                ...s,
                status: event.status,
                durationMs: event.durationMs,
                error: event.error,
              }
            : s,
        ),
      };
    }
    case "workflow_complete": {
      if (!prev) return prev;
      return {
        ...prev,
        status: event.status,
        totalDurationMs: event.totalDurationMs,
      };
    }
  }
}

/**
 * 待发送文档：上传后未实际发出的文档
 * 输入框上方显示预览卡片，用户可移除或点【发送】触发实际发送
 */
export interface PendingDocument {
  /** 唯一 ID（用于列表 key 和移除） */
  id: string;
  /** 文件名 */
  fileName: string;
  /** 文件大小（字节） */
  sizeBytes: number;
  /** 提取出的纯文本（用于发送给 AI） */
  text: string;
  /** Tiptap JSONContent（用于"在编辑器中打开"） */
  contentJson: unknown;
  /** 文件下载 URL */
  fileUrl: string;
  /** 是否被截断 */
  truncated: boolean;
  /** 文档原始总字符数（截断前） */
  totalChars?: number;
  /** 提取时服务端生效的解析上限（0=不限制），发送前预检用它对比当前上限 */
  limit?: number;
  /** 提取时服务端按当前模型估的窗口字符数（0=未知），发送前预检用它拦截超窗口文档 */
  modelWindowChars?: number;
  /** 后端文档记录 ID */
  documentId?: number;
  /** 来源格式标记：'xlsx' 时编辑器把 sheet 文本转为网格表格 */
  sourceFormat?: string;
}

export function useChat(
  isAuthenticated?: boolean,
  authLoading = false,
  appSettings?: AppSettings,
  onConfirmationRequest?: (event: ConfirmationRequestEvent) => void,
  onConfirmationResolved?: (event: {
    id: string;
    confirmed: boolean;
    source: "web" | "feishu" | "timeout";
  }) => void,
) {
  const [sessions, setSessions] = useState<Session[]>([]);
  const [currentSessionId, setCurrentSessionId] = useState<string>(() =>
    generateSessionId(),
  );
  const [messages, setMessages] = useState<Message[]>([]);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [isTyping, setIsTyping] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [pendingImages, setPendingImages] = useState<string[]>([]);
  /**
   * 待发送的文档列表
   * 用户上传文档后先放进这里，输入框上方显示预览卡片
   * 用户点【发送】按钮时才把内容拼接到消息里实际发出
   */
  const [pendingDocuments, setPendingDocuments] = useState<PendingDocument[]>(
    [],
  );
  /**
   * 正在解析的文档信息（用于显示进度条）
   * 非图片文档上传解析期间设为 { fileName }，解析完成后置 null
   */
  const [parsingFile, setParsingFile] = useState<{ fileName: string } | null>(
    null,
  );
  const [knowledgeBaseStatus, setKnowledgeBaseStatus] = useState<{
    status: "ready" | "empty" | "error" | "unknown";
    message: string;
    stats?: {
      documentCount: number;
      uploadedDocumentCount: number;
      knowledgeSourcePageCount: number;
      collectionName: string;
    };
    hasContentUpdate?: boolean;
  }>({ status: "unknown", message: "未检查知识库状态" });
  const [currentModelId, setCurrentModelId] =
    useState<string>("ollama:minicpm");
  const [availableModels, setAvailableModels] = useState<AvailableModel[]>([]);
  const [hasDeepseekApiKey, setHasDeepseekApiKey] = useState(false);
  const [hasZhipuApiKey, setHasZhipuApiKey] = useState(false);
  const [supportsVision, setSupportsVision] = useState(true);
  const [toolStatuses, setToolStatuses] = useState<ToolStatusEvent[]>([]);
  // 当前活跃的 Agent 状态（agent_status SSE 事件：Supervisor 分派/fallback，审查 P0-1 修正）
  const [agentStatus, setAgentStatus] = useState<AgentStatusEvent | null>(null);
  // 当前正在执行的 Agent 图节点进度（agent_node SSE 事件归并，NodeProgress 同构 toolStatuses）
  const [agentNodes, setAgentNodes] = useState<AgentNodeEvent[]>([]);
  // agent_node 原始事件序列（含多轮重复 stepId，供多轮编排 DAG 还原每个 step 最近轮次）
  // 与 agentNodes 并行维护：agentNodes 保持"每个节点一条最新状态"的文本面板语义，
  // 这里保留完整事件流，避免多轮事件互相覆盖
  const [agentNodeEvents, setAgentNodeEvents] = useState<AgentNodeEvent[]>([]);
  // 当前流式请求的多轮编排计划（orchestration_plan SSE 事件）。
  // 发送新消息时重置；流结束后保留到下一次发送前，便于用户回看本次编排结果
  const [orchestrationPlan, setOrchestrationPlan] =
    useState<OrchestrationPlanEvent | null>(null);
  // 刷新/切换会话恢复的运行状态：快照记录上次运行是成功还是失败，
  // 非流式场景据此把失败运行的未完成节点标红，而不是一律渲染为"已完成"。
  const [restoredOrchestrationStatus, setRestoredOrchestrationStatus] =
    useState<OrchestrationSnapshot['status'] | null>(null);

  // 会话切换时清空编排可视化状态：
  // orchestrationPlan / agentNodeEvents 是"当前流式请求"的 UI 状态，不随会话切换自动失效，
  // 若不清空会把上一个会话的 DAG 渲染到新会话底部（P4 实测缺陷）。
  useEffect(() => {
    setAgentStatus(null);
    setAgentNodes([]);
    setAgentNodeEvents([]);
    setOrchestrationPlan(null);
    setRestoredOrchestrationStatus(null);

    // 刷新/切换会话后恢复最近一次编排运行快照（P4）：
    // plan 还原 DAG 骨架，events 还原节点真实进度，status 还原成功/失败结局。
    // 优先用完整 taskPlan（旧 plan 最多 4 步，长计划刷新后会缺步骤）。
    // 用函数式更新避免"请求返回晚于新一次 SSE 事件"时覆盖实时数据。
    if (!currentSessionId) return;
    let cancelled = false;
    getOrchestrationSnapshot(currentSessionId)
      .then((snapshot) => {
        if (cancelled || !snapshot) return;
        const restoredPlan = snapshot.taskPlan
          ? taskPlanToOrchestrationPlan(snapshot.taskPlan)
          : snapshot.plan;
        setOrchestrationPlan((prev) => prev ?? restoredPlan);
        setAgentNodeEvents((prev) =>
          prev.length > 0 ? prev : snapshot.events,
        );
        setRestoredOrchestrationStatus((prev) => prev ?? snapshot.status);
      })
      .catch((error) => {
        // 恢复失败不影响聊天主流程，仅 DAG 不显示
        console.warn("恢复编排快照失败:", error);
      });
    return () => {
      cancelled = true;
    };
  }, [currentSessionId]);
  // 审查 P1-#3 修正：流空闲超时提示——Agent 长任务（研究/评测最长 15 分钟）期间
  // 服务端靠 heartbeat 保活，若超过 STREAM_STALL_TIMEOUT_MS 无任何 SSE 事件（含心跳），
  // 判定连接疑似中断，在输入气泡展示提示而不是让用户面对"永远转圈"
  const [streamStalled, setStreamStalled] = useState(false);
  // 流式请求是否以异常结束（用户主动取消不算）。
  // 编排 DAG 在异常断流后 agentStatus 会被清空，若只看 isTyping 会误判为全部完成，
  // 因此单独暴露该标记，让 DAG 把未结束节点标为 failed。
  const [streamFailed, setStreamFailed] = useState(false);
  const lastSseActivityRef = useRef(0);
  const streamStallTimerRef = useRef<number | null>(null);
  // 当前正在执行的工作流进度（workflow_* SSE 事件归并结果，无工作流时为 null）
  const [workflowStatus, setWorkflowStatus] =
    useState<WorkflowProgress | null>(null);
  // 与 workflowStatus 同步的 ref：SSE 回调里同步读取/重置，避免依赖异步 updater
  const workflowStatusRef = useRef<WorkflowProgress | null>(null);
  const [isMessagesLoading, setIsMessagesLoading] = useState(false);
  // 记录哪些会话曾经有过内容（卸载所有消息后也不回欢迎页）
  const [sessionHasContent, setSessionHasContent] = useState<Set<string>>(
    () => {
      try {
        const saved = localStorage.getItem("session-has-content");
        return saved ? new Set(JSON.parse(saved)) : new Set();
      } catch {
        return new Set();
      }
    },
  );
  const messagesEndRef = useRef<HTMLDivElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const currentSessionIdRef = useRef(currentSessionId);
  // 消息加载的 AbortController，切换会话时取消旧请求
  const messageLoadAbortRef = useRef<AbortController | null>(null);
  // 消息内存缓存：sessionId → Message[]，切换会话时先读缓存避免空白页
  const messagesCacheRef = useRef<Map<string, Message[]>>(new Map());
  // 会话更新时间快照：用于识别飞书/工作流等外部入口写入的新消息
  const sessionUpdatedAtRef = useRef<Map<string, string>>(new Map());
  const lastPollingAtRef = useRef(0);
  const isRefreshingRef = useRef(false);
  const sseConnectedRef = useRef(false);
  const isTypingRef = useRef(false);
  const activeGeneratingSessionIdRef = useRef<string | null>(null);
  const knowledgeRetryTimerRef = useRef<number | null>(null);
  // 文档变更事件挂起标记：流式生成期间到达的 document_changed 延后到生成结束补发
  const pendingDocRefreshRef = useRef(false);
  // 知识源变更事件挂起标记：同上，生成结束后补发，避免流式期间界面闪动
  const pendingKsRefreshRef = useRef(false);
  // 自动打开磁盘分析窗口的限流：每轮对话最多一次，避免同一轮里工具重复触发反复弹窗。
  // 不加时间冷却：跨轮打开必然由用户再发一次消息触发（明确意图），冷却反而会吞掉快速追问
  const autoOpenedDiskThisRoundRef = useRef(false);

  // 辅助: 标记会话有内容 + 持久化
  const markSessionHasContent = (sessionId: string) => {
    setSessionHasContent((prev: Set<string>) => {
      if (prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.add(sessionId);
      localStorage.setItem("session-has-content", JSON.stringify([...next]));
      return next;
    });
  };

  // 辅助: 移除会话的内容标记
  const unmarkSessionContent = (sessionId: string) => {
    setSessionHasContent((prev: Set<string>) => {
      if (!prev.has(sessionId)) return prev;
      const next = new Set(prev);
      next.delete(sessionId);
      localStorage.setItem("session-has-content", JSON.stringify([...next]));
      return next;
    });
  };

  // 流式生成结束后补发挂起的面板刷新（文档/知识源，见 SSE 回调中的挂起逻辑）
  useEffect(() => {
    if (!isTyping) {
      if (pendingDocRefreshRef.current) {
        pendingDocRefreshRef.current = false;
        window.dispatchEvent(
          new CustomEvent('jerryai:document-changed', {
            detail: { action: 'updated', at: Date.now() },
          }),
        );
      }
      if (pendingKsRefreshRef.current) {
        pendingKsRefreshRef.current = false;
        window.dispatchEvent(
          new CustomEvent('jerryai:knowledge-source-changed', {
            detail: { action: 'updated', at: Date.now() },
          }),
        );
      }
    }
  }, [isTyping]);

  // 同步功能开关全局默认：拉取服务端默认值，覆盖本设备未自定义的开关。
  // 失败静默（后端未启动/网络异常时维持本地值）。挂 ref 供 SSE 回调复用
  const syncFeatureDefaults = async () => {
    try {
      const defaults = await fetchFeatureDefaults();
      if (defaults) useSettingsStore.getState().applyServerDefaults(defaults);
    } catch {
      /* 拿不到就维持本地值 */
    }
  };
  const syncFeatureDefaultsRef = useRef(syncFeatureDefaults);
  syncFeatureDefaultsRef.current = syncFeatureDefaults;

  // 同步聊天直传解析上限的本地缓存（功能 6）：启动 / SSE settings_changed 时刷新，
  // 发送消息前据此预检。失败静默（维持本地缓存值）
  const syncUploadExtractSettings = async () => {
    try {
      const settings = await fetchUploadExtractSettings();
      if (settings) {
        useSettingsStore
          .getState()
          .setUploadExtractCache(settings.maxChars, settings.modelWindowChars);
      }
    } catch {
      /* 拿不到就维持本地缓存 */
    }
  };
  const syncUploadExtractSettingsRef = useRef(syncUploadExtractSettings);
  syncUploadExtractSettingsRef.current = syncUploadExtractSettings;

  useEffect(() => {
    void loadModelInfo().catch(() => {});
  }, []);

  const loadModelInfo = async () => {
    try {
      const info = await getModelInfo();
      if (info.success) {
        setCurrentModelId(info.currentModelId);
        setAvailableModels(info.availableModels);
        setHasDeepseekApiKey(info.hasDeepseekApiKey);
        setHasZhipuApiKey(info.hasZhipuApiKey);
        setSupportsVision(info.supportsVision);
      }
      return info;
    } catch (error) {
      console.error("加载模型信息失败:", error);
      throw error;
    }
  };

  const switchModel = async (modelId: string) => {
    try {
      const result = await switchModelApi(modelId);
      if (result.success) {
        setCurrentModelId(modelId);
        // 从 availableModels 中查找当前模型的 supportsVision
        const model = availableModels.find((m) => m.id === modelId);
        if (model) {
          setSupportsVision(model.supportsVision);
        }
        console.log(`✅ 已切换模型: ${modelId}`);
      } else {
        console.error("切换模型失败:", result.message);
      }
      return result;
    } catch (error) {
      console.error("切换模型失败:", error);
      return { success: false, message: "切换模型失败" };
    }
  };

  const configureApiKey = async (provider: string, apiKey: string) => {
    try {
      const result = await setModelApiKey(provider, apiKey);
      if (result.success && provider === "deepseek") {
        setHasDeepseekApiKey(true);
      }
      if (result.success && provider === "zhipu") {
        setHasZhipuApiKey(true);
      }
      return result;
    } catch (error) {
      console.error("设置 API Key 失败:", error);
      return { success: false, message: "设置 API Key 失败" };
    }
  };

  /**
   * 探测模型能力（vision / function calling / tool_choice）
   *
   * 使用应用内存中的 API Key 探测，探测完成后刷新模型信息
   * （capabilities.json 已更新，getModelInfo 会返回新的能力值）
   */
  const probeCapabilities = async (): Promise<{
    success: boolean;
    message: string;
  }> => {
    try {
      const result = await probeModelCapabilitiesApi();
      if (result.success) {
        // 探测成功后刷新模型信息，刷新失败不影响探测成功状态
        try {
          await loadModelInfo();
        } catch {
          // 刷新失败不改变探测结果，用户下次操作时会重新加载
        }
      }
      return { success: result.success, message: result.message };
    } catch (error) {
      console.error("探测模型能力失败:", error);
      const detail = error instanceof Error ? error.message : String(error);
      return { success: false, message: `探测失败: ${detail}` };
    }
  };

  // 认证状态变化时重新加载会话：
  // - authLoading=true 时先等待 token 校验结束，避免启动时先取 default 数据再切换到登录用户
  // - 未登录：后端 OptionalAuthGuard 使用 default 用户，仍应展示 default 会话
  // - 已登录：后端使用 JWT 中的真实 userId，展示该用户会话
  useEffect(() => {
    if (authLoading) return;
    messagesCacheRef.current.clear();
    sessionUpdatedAtRef.current.clear();
    setMessages([]);
    setHistory([]);
    setSessionHasContent(new Set());
    localStorage.removeItem("session-has-content");
    loadSessions();
  }, [authLoading, isAuthenticated]);

  // 同步 currentSessionId 到 ref，供异步回调中读取最新值
  useEffect(() => {
    currentSessionIdRef.current = currentSessionId;
  }, [currentSessionId]);

  useEffect(() => {
    isTypingRef.current = isTyping;
  }, [isTyping]);

  // 切换会话时加载消息
  useEffect(() => {
    if (authLoading) return;
    if (currentSessionId) {
      loadSessionMessages(currentSessionId);
    }
  }, [authLoading, currentSessionId]);

  const loadSessions = async (skipAutoSwitch = false) => {
    try {
      setIsLoading(true);
      const sessionsData = await getSessions();
      setSessions(sessionsData);
      sessionUpdatedAtRef.current = new Map(
        sessionsData.map((session) => [session.sessionId, session.updatedAt]),
      );

      if (!skipAutoSwitch && sessionsData.length > 0) {
        setCurrentSessionId(sessionsData[0].sessionId);
      }
      return sessionsData;
    } catch (error) {
      console.error("加载会话失败:", error);
      return [];
    } finally {
      setIsLoading(false);
    }
  };

  const loadSessionMessages = async (
    sessionId: string,
    options?: { force?: boolean },
  ) => {
    if (options?.force) {
      messagesCacheRef.current.delete(sessionId);
    }

    // 先读缓存，有则直接使用，不发请求
    const cached = messagesCacheRef.current.get(sessionId);
    if (cached && !options?.force) {
      setMessages(cached);
      setIsMessagesLoading(false);
      return;
    }

    // 无缓存，从服务器加载
    messageLoadAbortRef.current?.abort();
    const controller = new AbortController();
    messageLoadAbortRef.current = controller;

    // 强制刷新（force=true，仅用于当前会话的数据同步）时不清空旧消息：
    // 清空会让虚拟列表 totalSize 归零、scrollTop 被浏览器钳到 0，
    // 表现为"生成结束后滚动条自动跳到最上面"；改为新数据到达后原位替换
    if (!options?.force) {
      setMessages([]);
      setIsMessagesLoading(true);
    }

    try {
      const messagesData = await getSessionMessages(sessionId);
      if (controller.signal.aborted) return;
      if (currentSessionIdRef.current !== sessionId) return;
      if (messagesData.length > 0) {
        const formattedMessages: Message[] = messagesData.map((msg: any) => ({
          id: msg.id.toString(),
          content: msg.content,
          role: msg.role as "user" | "assistant",
          timestamp: new Date(msg.createdAt),
          attachments: Array.isArray(msg.attachments) ? msg.attachments : [],
          // 还原持久化的文档卡片（后端以 JSON 字符串存储，已由 service 反序列化为数组）
          documentCards: Array.isArray(msg.documentCards)
            ? msg.documentCards
            : undefined,
          // 还原持久化的工作流进度卡片（后端已反序列化为数组）
          workflowCards: Array.isArray(msg.workflowCards)
            ? msg.workflowCards
            : undefined,
          // 还原持久化的引用来源（可验证生成，后端已反序列化为数组）
          citations: Array.isArray(msg.citations) ? msg.citations : undefined,
          // 还原持久化的文档生成失败回执（后端已反序列化为数组）
          documentFailures: Array.isArray(msg.documentFailures)
            ? msg.documentFailures
            : undefined,
          // 还原持久化的磁盘分析入口卡片（后端已反序列化为数组）
          diskActions: Array.isArray(msg.diskActions)
            ? msg.diskActions
            : undefined,
        }));
        setMessages(formattedMessages);
        messagesCacheRef.current.set(sessionId, formattedMessages);
        markSessionHasContent(sessionId);
      } else {
        setMessages([]);
        messagesCacheRef.current.set(sessionId, []);
      }
    } catch (error: any) {
      if (error?.name === "AbortError") return;
      console.error("加载会话消息失败:", error);
      if (currentSessionIdRef.current !== sessionId) return;
      // 出错时不清空消息，保留当前显示状态
    } finally {
      if (currentSessionIdRef.current === sessionId) {
        setIsMessagesLoading(false);
      }
    }
  };

  const refreshSessionsAndCurrentMessages = async (options?: {
    forceCurrentMessages?: boolean;
  }) => {
    if (authLoading || isRefreshingRef.current) return;
    isRefreshingRef.current = true;
    try {
      const previousUpdatedAt = new Map(sessionUpdatedAtRef.current);
      const sessionsData = await getSessions();
      setSessions(sessionsData);
      sessionUpdatedAtRef.current = new Map(
        sessionsData.map((session) => [session.sessionId, session.updatedAt]),
      );

      const currentId = currentSessionIdRef.current;
      const currentSession = sessionsData.find(
        (session) => session.sessionId === currentId,
      );
      if (currentSession) {
        if (
          isTypingRef.current &&
          activeGeneratingSessionIdRef.current === currentId
        ) {
          return;
        }
        const previous = previousUpdatedAt.get(currentId);
        if (
          options?.forceCurrentMessages ||
          !previous ||
          previous !== currentSession.updatedAt
        ) {
          await loadSessionMessages(currentId, { force: true });
        }
        return;
      }

      if (sessionsData.length > 0) {
        setCurrentSessionId(sessionsData[0].sessionId);
      }
    } catch (error) {
      console.error("刷新会话失败:", error);
      throw error;
    } finally {
      isRefreshingRef.current = false;
    }
  };

  useEffect(() => {
    if (authLoading) return;

    const refreshIfVisible = () => {
      if (document.hidden) return;
      if (isTyping) return;
      const now = Date.now();
      // SSE 已连通时，轮询退为兜底（间隔放大），减少无谓请求；断线时回到 5s 主动轮询
      const minInterval = sseConnectedRef.current ? 18000 : 4500;
      if (now - lastPollingAtRef.current < minInterval) return;
      lastPollingAtRef.current = now;
      void refreshSessionsAndCurrentMessages().catch(() => {});
    };

    const handleVisibilityChange = () => {
      if (!document.hidden) {
        lastPollingAtRef.current = 0;
        refreshIfVisible();
      }
    };

    const timer = window.setInterval(refreshIfVisible, 5000);
    window.addEventListener("focus", refreshIfVisible);
    document.addEventListener("visibilitychange", handleVisibilityChange);

    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refreshIfVisible);
      document.removeEventListener("visibilitychange", handleVisibilityChange);
    };
  }, [authLoading, isTyping]);

  // 实时同步：订阅后端 chat_history 事件，任意来源写库后立即刷新（轮询保留为兜底）
  // 同时接收 HITL 多端广播（confirmation_request/resolved）：工具确认请求原本
  // 只走触发它的那条聊天流，换设备（如手机端空闲）收不到提示；后端现在会广播
  // 到该用户的所有 /chat/events 连接，任何在线端都能弹确认框。回调走 ref 避免
  // effect 依赖变化导致反复断连重连
  const onConfirmationRequestRef = useRef(onConfirmationRequest);
  onConfirmationRequestRef.current = onConfirmationRequest;
  const onConfirmationResolvedRef = useRef(onConfirmationResolved);
  onConfirmationResolvedRef.current = onConfirmationResolved;

  useEffect(() => {
    if (authLoading) return;

    const unsubscribe = subscribeChatEvents(
      (event) => {
        // 正在本地流式生成时不打断（避免覆盖临时气泡），其余情况立即刷新
        if (
          isTypingRef.current &&
          activeGeneratingSessionIdRef.current === event.sessionId
        ) {
          return;
        }
        // 当前正打开的会话被外部更新时，强制重新拉取消息绕过缓存
        const forceCurrent = event.sessionId === currentSessionIdRef.current;
        void refreshSessionsAndCurrentMessages({
          forceCurrentMessages: forceCurrent,
        }).catch(() => {});
      },
      (connected) => {
        sseConnectedRef.current = connected;
      },
      {
        onConfirmationRequest: (event) =>
          onConfirmationRequestRef.current?.(event),
        onConfirmationResolved: (event) =>
          onConfirmationResolvedRef.current?.(event),
        onDocumentChanged: (event) => {
          // 文档域变更 → 通知文档面板刷新。正在生成回复时先挂起，
          // 生成结束的 effect 里补发，避免流式期间界面闪动（设计文档"不打断对话"）
          if (isTypingRef.current) {
            pendingDocRefreshRef.current = true;
            return;
          }
          window.dispatchEvent(
            new CustomEvent('jerryai:document-changed', { detail: event }),
          );
        },
        onKnowledgeSourceChanged: (event) => {
          // 知识源变更（AI 增删/同步知识源）→ 通知知识源面板刷新，挂起策略同上
          if (isTypingRef.current) {
            pendingKsRefreshRef.current = true;
            return;
          }
          window.dispatchEvent(
            new CustomEvent('jerryai:knowledge-source-changed', {
              detail: event,
            }),
          );
        },
        onSettingsChanged: (event) => {
          if (event.section === 'model') {
            // AI 在任意端切换了全局模型 → 刷新本端模型显示
            void loadModelInfo().catch(() => {});
            // 模型窗口估算随模型变化 → 同步刷新本地缓存
            void syncUploadExtractSettingsRef.current();
          } else if (event.section === 'features') {
            // 功能开关全局默认变更 → 重新拉取并覆盖未自定义的本地开关
            void syncFeatureDefaultsRef.current();
          } else if (event.section === 'uploadExtract') {
            // 聊天直传解析上限变更 → 刷新本地缓存（发送前预检用）
            void syncUploadExtractSettingsRef.current();
          }
          // 转发给其他组件（如设置面板的"跟随全局默认"标记）
          window.dispatchEvent(
            new CustomEvent('jerryai:settings-changed', { detail: event }),
          );
        },
      },
    );

    // 连接建立后同步一次全局默认（设备刚上线时对齐服务端状态）
    void syncFeatureDefaultsRef.current();
    void syncUploadExtractSettingsRef.current();

    return () => {
      sseConnectedRef.current = false;
      unsubscribe();
    };
  }, [authLoading, isAuthenticated]);

  useEffect(() => {
    return () => {
      if (knowledgeRetryTimerRef.current !== null) {
        window.clearTimeout(knowledgeRetryTimerRef.current);
      }
    };
  }, []);

  // 审查 P1-#7 修正：组件卸载时中止进行中的聊天流。
  // 否则 SSE 连接泄漏（服务端心跳继续写死连接），且流回调会向已卸载组件 setState。
  // StrictMode 双挂载场景下首次卸载时尚无进行中的流（ref 为 null），abort 为空操作，安全。
  useEffect(() => {
    return () => {
      abortControllerRef.current?.abort();
      abortControllerRef.current = null;
    };
  }, []);

  // 注意：自动滚动已移至 ChatAgent.tsx 中通过虚拟滚动 virtualizer 处理

  const createNewSession = async () => {
    const newSessionId = generateSessionId();
    const sessionTitle = "新对话";

    try {
      await createSession(newSessionId, sessionTitle);
      await loadSessions(true);
      setCurrentSessionId(newSessionId);
      setMessages([]);
      setHistory([]);
      // 新会话缓存空消息
      messagesCacheRef.current.set(newSessionId, []);
    } catch (error) {
      console.error("创建新会话失败:", error);
    }
  };

  const switchSession = (sessionId: string) => {
    if (sessionId === currentSessionId) return;
    // 先从缓存读取，避免切换瞬间空白
    const cached = messagesCacheRef.current.get(sessionId);
    if (cached) {
      setMessages(cached);
      setIsMessagesLoading(false);
    } else {
      setMessages([]);
      setIsMessagesLoading(true);
    }
    setHistory([]);
    setCurrentSessionId(sessionId);
  };

  const deleteSessionById = async (sessionId: string) => {
    try {
      await deleteSession(sessionId);
      // 清理该会话的内容标记和缓存
      unmarkSessionContent(sessionId);
      messagesCacheRef.current.delete(sessionId);
      const sessionsData = await loadSessions(true);

      // 如果删除的是当前会话，切换到第一个剩余会话或创建新会话
      if (sessionId === currentSessionId) {
        if (sessionsData.length > 0) {
          setCurrentSessionId(sessionsData[0].sessionId);
        } else {
          createNewSession();
        }
      }
    } catch (error) {
      console.error("删除会话失败:", error);
    }
  };

  const sendMessage = async (
    userInput: string,
    images: string[] = [],
    documents: PendingDocument[] = [],
    /**
     * 内部/UI 动作入口：
     *   turnAction=显式回合动作（重试等），由服务端按作业快照重放；
     *   skipUserTurn=true 时不追加用户气泡、不重复持久化用户消息与历史记录。
     */
    turnOptions?: {
      turnAction?: ClientTurnAction;
      skipUserTurn?: boolean;
    },
  ) => {
    if (!userInput.trim() && images.length === 0 && documents.length === 0)
      return;

    // 发消息即标记该会话有内容
    markSessionHasContent(currentSessionId);

    if (images.length > 0 && !supportsVision) {
      const errorMessage: Message = {
        id: generateId(),
        content: `⚠️ 当前模型不支持图片输入，请切换到支持图片的模型（如 MiniCPM）后再试。`,
        role: "assistant",
        timestamp: new Date(),
      };
      setMessages((prev) => [...prev, errorMessage]);
      return;
    }

    // 发送前预检（功能 6）：拦截两种"失效发送"——
    // 1) 文档是在更高上限时上传的，当前上限已调低，继续发送会撑爆上下文；
    // 2) 文档内容超出当前模型的上下文窗口估算。
    // 比较对象用 doc.text.length（已截取内容）而非 totalChars：
    // 已按当前配置合法截断的文档不应被拦截（警告条已提示截断，见 ChatInput）。
    const settingsState = useSettingsStore.getState();
    const currentLimit = settingsState.uploadExtractMaxChars;
    const defaultWindow = settingsState.uploadExtractModelWindowChars;
    for (const doc of documents) {
      if (!doc.text) continue;
      const contentChars = doc.text.length;
      if (currentLimit > 0 && contentChars > currentLimit) {
        const errorMessage: Message = {
          id: generateId(),
          content: `⚠️ 文档「${doc.fileName}」上传时解析上限更高（${doc.limit ?? "未知"} 字），当前上限已调整为 ${currentLimit} 字，已截取的 ${contentChars} 字超出限制，已阻止发送。\n请删除该文档重新上传，或在设置中调高「聊天直传解析上限」。`,
          role: "assistant",
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, errorMessage]);
        return;
      }
      // 模型窗口：优先用文档提取时的快照，无快照（旧文档/失败兜底）时退回当前缓存值
      const windowChars = doc.modelWindowChars ?? defaultWindow;
      if (windowChars > 0 && contentChars > windowChars) {
        const errorMessage: Message = {
          id: generateId(),
          content: `⚠️ 文档「${doc.fileName}」内容约 ${contentChars} 字，超出当前模型可读范围（约 ${windowChars} 字），已阻止发送。\n请缩小文件，或切换到长上下文模型后再试。`,
          role: "assistant",
          timestamp: new Date(),
        };
        setMessages((prev) => [...prev, errorMessage]);
        return;
      }
    }

    // 指令-数据分离：AI 实际看到的用户话语（不含文档全文）。
    // 文档全文改走 documentBlocks 结构化字段传输，服务端意图检测/路由/注入检测
    // 只看话语，避免文档里的词（如架构文档中的"磁盘""分析"）误触发工具意图
    const aiInputContent = userInput.trim();
    // 文档块：发给服务端后在 prompt 组装阶段才拼回上下文（保持【文档：xx】格式）
    const documentBlocks = documents.length > 0
      ? documents.map((doc) => {
          const truncationNote = doc.truncated
            ? `\n[注：文档过长，原文共 ${doc.totalChars ?? "?"} 字符，已截取前 ${doc.text.length} 字符。如需回答后半部分内容，请将文档上传到文档管理并发布到知识库]`
            : "";
          return {
            fileName: doc.fileName,
            text: doc.text ? `${doc.text}${truncationNote}` : "",
            truncated: doc.truncated,
            fileUrl: doc.fileUrl,
          };
        })
      : undefined;

    // "展示给用户"的内容：只放用户输入的文字（不含文档全文）
    // 文档以卡片形式渲染在气泡里，不污染聊天界面
    const displayContent = userInput.trim();

    const userMessage: Message = {
      id: generateId(),
      content: displayContent,
      images: images.length > 0 ? images : undefined,
      role: "user",
      timestamp: new Date(),
      // 把所有文档的轻量元信息附加到消息上，供 ChatBubble 渲染卡片
      documentCards:
        documents.length > 0
          ? documents.map((d) => ({
              id: d.id,
              fileName: d.fileName,
              sizeBytes: d.sizeBytes,
              charCount: d.text.length,
              truncated: d.truncated,
              totalChars: d.totalChars,
              limit: d.limit,
              fileUrl: d.fileUrl,
              contentJson: d.contentJson,
              documentId: d.documentId,
              sourceFormat: d.sourceFormat,
            }))
          : undefined,
    };

    // 重试/重新生成：不重复追加用户气泡（原消息已在列表里），只追加助手回复
    if (!turnOptions?.skipUserTurn) {
      setMessages((prev) => [...prev, userMessage]);
    }
    setIsTyping(true);
    isTypingRef.current = true;
    // 新一轮对话：清空上一轮的多轮编排图，等待本次 orchestration_plan 事件重建。
    // agentStatus 同样重置：上一轮的分派/回落文案不能挂在新一轮的 DAG 上方
    setOrchestrationPlan(null);
    setAgentNodeEvents([]);
    setAgentStatus(null);
    setRestoredOrchestrationStatus(null);
    // 新一轮对话：重置"自动打开"的本轮额度（每轮最多自动打开一次窗口）
    autoOpenedDiskThisRoundRef.current = false;
    activeGeneratingSessionIdRef.current = currentSessionId;
    setPendingImages([]);
    setPendingDocuments([]);

    // 创建 AbortController 用于取消请求
    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    try {
      // 重试类动作复用已有用户消息：不重复落库、不重复写历史、不重置会话标题
      if (!turnOptions?.skipUserTurn) {
        const savedUserMsg = await saveChatHistoryWithRetry({
          sessionId: currentSessionId,
          role: "user",
          content: displayContent,
          images,
          // 文档卡片随消息一起持久化，重启后仍可显示
          documentCards: userMessage.documentCards,
          // 幂等键：用本条用户消息的稳定 id。saveChatHistoryWithRetry 重试复用同一份
          // data，因此重试也带同一个 key，服务端唯一索引保证只落一行
          clientMessageId: userMessage.id,
        });

        // 用数据库返回的 ID 更新前端消息 ID，确保删除时能匹配
        if (savedUserMsg?.id) {
          setMessages((prev) =>
            prev.map((msg) =>
              msg.id === userMessage.id
                ? { ...msg, id: savedUserMsg.id.toString() }
                : msg,
            ),
          );
        }

        // 检查是否是第一条消息
        const isFirstMessage = messages.length === 0;
        if (isFirstMessage) {
          // 更新会话标题为第一条消息内容
          const newTitle = userInput.substring(0, 50); // 限制标题长度
          await updateSessionTitle(currentSessionId, newTitle);
        }

        const newHistoryItem: HistoryItem = {
          id: generateId(),
          query: userInput,
          timestamp: new Date(),
        };
        setHistory((prev) => [newHistoryItem, ...prev].slice(0, 10));
      }

      // ===== 量子线路 AI 指令（AI Copilot 第一层）=====
      // 关键词命中才走结构化解析：后端 LLM 生成画布操作序列 + 物理解读，
      // 前端按序应用到量子 store 并自动打开编辑器。解析失败或判定为
      // 普通消息（isQuantumCommand=false）时静默回落普通聊天链路
      if (QUANTUM_INTENT_PATTERN.test(userInput)) {
        try {
          const commandResult = await callQuantumCommand(
            userInput,
            useQuantumCircuitStore.getState().present.gates,
          );
          if (commandResult.isQuantumCommand) {
            // 按序应用操作：clear → addGate 逐个落子
            // （addGate 自带合法性校验、挤开与历史提交，非法操作被静默忽略）
            const circuit = useQuantumCircuitStore.getState();
            for (const op of commandResult.ops) {
              if (op.op === "clear") {
                circuit.clearCircuit();
              } else {
                circuit.addGate(op.gateType, op.qubit, op.column);
              }
            }
            // 自动打开编辑器，让用户立即看到画布变化
            useUIStore.getState().setShowQuantumEditor(true);

            // 回复必须先入库再追加：会话轮询检测到 updatedAt 变化会强制从
            // 服务端重载消息，本地追加若不落库会在数秒内被冲掉（E2E 实测复现）
            const savedAssistant = await saveChatHistoryWithRetry({
              sessionId: currentSessionId,
              role: "assistant",
              content: commandResult.reply,
              // 幂等键与主链路同构：用户消息 id + 用途后缀
              clientMessageId: `${userMessage.id}:quantum`,
            });
            setMessages((prev) => [
              ...prev,
              {
                id: savedAssistant?.id?.toString() ?? generateId(),
                content: commandResult.reply,
                role: "assistant",
                timestamp: new Date(),
                fromKnowledgeBase: false,
                attachments: [],
              },
            ]);
            // 量子指令不走流式链路，这里手动复位本轮生成状态
            // （与主链路 finally 的复位清单对齐；流空闲定时器此时尚未启动）
            setIsTyping(false);
            isTypingRef.current = false;
            activeGeneratingSessionIdRef.current = null;
            abortControllerRef.current = null;
            return;
          }
        } catch {
          // 量子指令服务异常：回落普通聊天链路，用户仍能得到 AI 回复
        }
      }

      // 准备历史消息（排除默认消息与本地错误气泡：
      // 错误气泡只是前端提示，不应作为 assistant 历史发给模型）
      const chatHistory = messages.filter((msg) => msg.status !== "error");

      // 创建一个临时的助手消息 ID
      const assistantMessageId = generateId();
      const tempAssistantMessage: Message = {
        id: assistantMessageId,
        content: "",
        role: "assistant",
        timestamp: new Date(),
        fromKnowledgeBase: false,
        attachments: [],
        // AI 输出自检：流式输出期间以草稿态展示（半透明+"校验中"），审核结果到达后转正/修正
        reviewStatus: "draft" as const,
      };
      setMessages((prev) => [...prev, tempAssistantMessage]);

      // 累计流式文本。必须声明在 getAIResponse 之前：onContentReset 回调要在
      // content_reset 事件到达时清空它（重写热替换），避免旧文本拼在重写文本前
      let fullResponse = "";

      // 审查 P1-#3 修正：流空闲超时检测（Agent 长任务期间服务端靠心跳保活，
      // 心跳停了 = 连接疑似中断）。定时器在 finally 统一清理
      lastSseActivityRef.current = Date.now();
      setStreamStalled(false);
      setStreamFailed(false);
      streamStallTimerRef.current = window.setInterval(() => {
        if (Date.now() - lastSseActivityRef.current > STREAM_STALL_TIMEOUT_MS) {
          setStreamStalled(true);
        }
      }, STREAM_STALL_CHECK_INTERVAL_MS);

      // 处理流式响应（传入图片和 signal）
      const aiResponse = await getAIResponse(
        aiInputContent,
        images,
        chatHistory,
        currentSessionId,
        abortController.signal,
        {
          memoryEnabled: appSettings?.memoryEnabled ?? true,
          summaryEnabled: appSettings?.summaryEnabled ?? true,
          injectMemory: appSettings?.injectMemoryOnNewSession ?? true,
          imageModel: appSettings?.imageModel ?? "wan2.7-image-pro",
          // 仅桌面端 + 开关开启时，工具回复才用"已为你打开窗口"的措辞（移动端恒关）
          autoOpenDisk:
            (appSettings?.autoOpenDiskEnabled ?? false) &&
            isTauri() &&
            !isMobileViewport(),
          // 助手消息幂等键：基于本条用户消息 id 派生（`${userMessage.id}:assistant`）。
          // 为什么不用助手消息 id：generateId() 是时间戳，用户/助手 id 存在同毫秒碰撞
          // 的可能，一旦相同会与这一轮用户消息的 (sessionId, messageKey) 撞唯一索引，
          // 助手回复被当成重复吞掉。加上 :assistant 后缀保证与用户消息键天然隔离，
          // 且同一用户消息的重试复用同一键（getAIResponse 无网络层自动重试）。
          clientMessageId: `${userMessage.id}:assistant`,
          // 文档全文走结构化字段：与用户话语分离，服务端判定类逻辑只看话语
          documentBlocks,
          // 显式回合动作（重试等）：服务端按白名单校验后重放作业快照，不把指令词当内容
          turnAction: turnOptions?.turnAction,
          onToolStatus: (event) => {
            setToolStatuses((prev) => {
              // 更新同名工具的状态，或追加新工具
              const idx = prev.findIndex((e) => e.toolName === event.toolName);
              if (idx >= 0) {
                const updated = [...prev];
                updated[idx] = event;
                return updated;
              }
              return [...prev, event];
            });
          },
          onWorkflowEvent: (event: WorkflowEvent) => {
            // 以 ref 为当前值同步计算下一个状态，再写入 state（updater 保持纯净）
            const next = applyWorkflowEvent(workflowStatusRef.current, event);
            workflowStatusRef.current = next;
            setWorkflowStatus(next);

            // 工作流执行完成：把最终快照挂到正在生成的 AI 消息上（实时 UI 展示），
            // 清空实时进度面板（由消息卡片接管展示）。
            // 持久化由服务端完成（execute_workflow 登记 → 随助手回复落库），前端不再补写。
            if (event.type === "workflow_complete" && next) {
              setMessages((prev) =>
                prev.map((msg) =>
                  msg.id === assistantMessageId
                    ? {
                        ...msg,
                        workflowCards: [...(msg.workflowCards || []), next],
                      }
                    : msg,
                ),
              );
              workflowStatusRef.current = null;
              setWorkflowStatus(null);
            }
          },
          onConfirmationRequest: onConfirmationRequest || undefined,
          onConfirmationResolved: onConfirmationResolved || undefined,
          onResearchPlan: (event) => {
            // 深度研究计划确认（方案第⑤项）：research_plan SSE 事件 →
            // 全局确认 store 弹计划对话框。不走 useChat 参数链的原因：
            // 计划确认是"全局弹窗"语义（与工具确认多端广播一致），直接进 store
            // 免去多一层透传；决策回传由 ChatAgent 的弹窗回调调用 respondToResearchPlan
            useConfirmStore.getState().showResearchPlan(event);
          },
          onAgentStatus: (event) => {
            // 审查 P0-1 修正：Agent 分派/回落状态透传到 UI——
            // fallback 时清空节点进度并标记失败，让用户感知"Agent 失败已回落"
            setAgentStatus(event);
            if (event.phase === 'dispatch' || event.phase === 'start') {
              setAgentNodes([]); // 新 Agent 开始：清空上一轮"文本进度"面板
              // 注意：不能清空 agentNodeEvents。多轮编排的每一步都会发
              // agent_status start，清空会让 React Flow DAG 丢失此前步骤的
              // 完成状态（只剩最后一个节点）。原始事件流只在"新发送"或
              // "切换会话"时重置。
            }
            if (event.phase === 'fallback') {
              setAgentNodes([]);
              // 同样保留 agentNodeEvents：DAG 需要靠它们标记哪些节点已执行、
              // 哪个节点在失败时仍处于 running（由 streamStatus=failed 渲染）。
            }
          },
          onOrchestrationPlan: (event) => {
            // 多轮编排计划先于节点事件到达，前端据此先画出完整流水线骨架
            setOrchestrationPlan(event);
          },
          onAgentNode: (event) => {
            // 审查 P0-2 修正：研究图节点进度接通（此前 api.ts 已支持但 useChat 未传）
            setAgentNodes((prev) => {
              const idx = prev.findIndex((n) => n.node === event.node);
              if (idx >= 0) {
                const updated = [...prev];
                updated[idx] = event;
                return updated;
              }
              return [...prev, event];
            });
            // 原始事件全量追加：多轮编排中同一 stepId 会在不同 round 反复出现，
            // 覆盖式合并会丢失"最近轮次"，这里保留完整序列供 DAG 适配器解析
            setAgentNodeEvents((prev) => [...prev, event]);
          },
          onHeartbeat: () => {
            // 审查 P1-#3 修正：心跳刷新活跃时间并解除疑似中断提示
            lastSseActivityRef.current = Date.now();
            setStreamStalled(false);
          },
          onFileCard: (event) => {
            // 实时把文件卡片挂到正在生成的 AI 消息上
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMessageId
                  ? {
                      ...msg,
                      attachments: [
                        ...(msg.attachments || []),
                        {
                          key: event.key,
                          filename: event.filename,
                          format: event.format,
                          sizeBytes: event.sizeBytes,
                          downloadUrl: event.downloadUrl,
                          previewUrl: event.previewUrl,
                          expiresAt: event.expiresAt,
                          favorited: event.favorited,
                        },
                      ],
                    }
                  : msg,
              ),
            );
          },
          onDiskActionCard: (event) => {
            // 实时把磁盘分析入口卡片挂到正在生成的 AI 消息上（ChatBubble 渲染卡片）。
            // 持久化由服务端完成：卡片在工具执行时已登记，随助手回复一并落库，
            // 会话刷新重建消息时从 chat_history.diskActions 还原，无需前端补写
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMessageId
                  ? {
                      ...msg,
                      diskActions: [...(msg.diskActions || []), event],
                    }
                  : msg,
              ),
            );

            // 自动打开：普通清理请求看开关；报告/深度扫描诉求无视开关
            //（报告要真实数据，深度扫描要点按钮提权，都值得直接把窗口带到用户面前）
            // 移动端（安卓）不展示/不触发任何磁盘功能：磁盘分析是桌面端专属
            const settingsState = useSettingsStore.getState();
            const report = event.report?.requested ? event.report : undefined;
            const shouldOpen = !!report || event.deepScan || settingsState.autoOpenDiskEnabled;
            if (!shouldOpen || !isTauri() || isMobileViewport()) return;
            if (autoOpenedDiskThisRoundRef.current) return;
            // 先置位防并发双开，失败时回滚：额度不应被一次失败的 invoke 消耗掉
            autoOpenedDiskThisRoundRef.current = true;
            void openDiskAnalyzerWithIntent({
              // 用户没提盘符时按共享约定默认 C 盘；窗口侧会再校验该盘是否存在
              volume: event.volume ?? DEFAULT_DISK_VOLUME,
              autoScan: true,
              deepScan: event.deepScan === true,
              report: report
                ? {
                    channels: report.channels,
                    explicitEmails: report.explicitEmails,
                    explicitFeishuIds: report.explicitFeishuIds,
                  }
                : undefined,
            }).catch((err) => {
              autoOpenedDiskThisRoundRef.current = false;
              console.warn("[useChat] 自动打开磁盘分析窗口失败", err);
            });
          },
          onDocumentFailed: (event) => {
            // 实时把生成失败记录挂到正在生成的 AI 消息上（ChatBubble 渲染失败提示）
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMessageId
                  ? {
                      ...msg,
                      documentFailures: [
                        ...(msg.documentFailures || []),
                        {
                          filename: event.filename,
                          format: event.format,
                          reason: event.reason,
                        },
                      ],
                    }
                  : msg,
              ),
            );
          },
          onDeliveryReceipt: (receipt) => {
            // 交付回执独立挂到 AI 消息上：不依赖回答正文，
            // 输出自检重写正文时也不会丢失（P2 状态与文本解耦）
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMessageId
                  ? {
                      ...msg,
                      deliveryReceipts: [
                        ...(msg.deliveryReceipts || []),
                        receipt,
                      ],
                    }
                  : msg,
              ),
            );
          },
          onMetadata: (metadata) => {
            // 实时挂载知识库来源标记：metadata SSE 事件在流式内容前到达，
            // 若等 getAIResponse 返回后再读其返回值，会因返回时机早于事件处理而恒为 false/0
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMessageId
                  ? {
                      ...msg,
                      fromKnowledgeBase: metadata.usedKnowledgeBase,
                      contextCount: metadata.contextCount,
                    }
                  : msg,
              ),
            );
          },
          onContentReset: () => {
            // 重写热替换（AI 输出自检不通过）：清空已累计的旧文本，
            // 重写文本从零开始累计（同 chunk 场景由 api.ts pendingText 缓冲兜底）
            fullResponse = "";
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMessageId ? { ...msg, content: "" } : msg,
              ),
            );
          },
          onReviewResult: (event) => {
            // 输出自检状态映射：revising 保持草稿态（重写文本稍后经 content_reset 热替换）；
            // review_error = 审核流程自身失败（服务端 fail-open 放行），按通过处理转正；
            // revised 时按二审结果区分"已自动修正"与"自检未通过仅供参考"
            const nextReviewStatus =
              event.status === "passed"
                ? "passed"
                : event.status === "revised"
                  ? event.reviewPassed === false
                    ? "warning"
                    : "revised"
                  : event.status === "review_error"
                    ? "passed"
                    : "draft";
            if (nextReviewStatus === "draft") return; // revising：草稿态不变，等待重写
            setMessages((prev) =>
              prev.map((msg) =>
                msg.id === assistantMessageId
                  ? { ...msg, reviewStatus: nextReviewStatus }
                  : msg,
              ),
            );
          },
        },
      );

      const reader = aiResponse.stream.getReader();

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        fullResponse += value;
        // 有内容即视为连接活跃（审查 P1-#3：内容事件同样刷新空闲计时）
        lastSseActivityRef.current = Date.now();
        // 审查 P1-#4 修正：会话切换竞态防护。
        // 用户在流式期间切走会话后，setMessages 的 prev 已是目标会话的消息列表：
        // 不设防会把正在生成的回复追加进别人的会话视图（exists===false 分支），
        // 且把污染后的列表写回源会话缓存（messagesCacheRef）。
        // 切回源会话时 updatedAt 变化会触发服务端强制加载，流式内容不丢。
        if (currentSessionIdRef.current !== currentSessionId) continue;
        setMessages((prev) => {
          const exists = prev.some((msg) => msg.id === assistantMessageId);
          if (!exists) {
            const restoredAssistantMessage: Message = {
              ...tempAssistantMessage,
              content: fullResponse,
            };
            const next = [...prev, restoredAssistantMessage];
            messagesCacheRef.current.set(currentSessionId, next);
            return next;
          }
          const next = prev.map((msg) =>
            msg.id === assistantMessageId
              ? { ...msg, content: fullResponse }
              : msg,
          );
          messagesCacheRef.current.set(currentSessionId, next);
          return next;
        });
      }

      // 流式响应完成，清除工具状态与工作流进度
      setToolStatuses([]);
      setWorkflowStatus(null);
      // agentStatus 保留到下一轮：落定的 DAG 上方要显示"由 XX 专家处理 /
      // 已回落主链路"（清空会导致分派信息在回答结束时消失）；节点列表仍清空，
      // 落定 DAG 的节点状态由 agentNodeEvents 还原
      setAgentNodes([]);

      // 审查 P1-#4 修正（续）：流结束后的 UI 写回同样受会话身份守卫约束。
      // 会话已切走时跳过 setMessages（prev 是目标会话列表，写缓存会互相污染）
      const sessionStillActive = currentSessionIdRef.current === currentSessionId;

      // 流结束仍是草稿态 = 审核流程未执行（开关关闭/审核被跳过等，review_result 事件未到达），
      // 清除草稿态避免消息永久停留在"校验中"
      if (sessionStillActive) {
        setMessages((prev) => {
          const next = prev.map((msg) =>
            msg.id === assistantMessageId && msg.reviewStatus === "draft"
              ? { ...msg, reviewStatus: undefined }
              : msg,
          );
          messagesCacheRef.current.set(currentSessionId, next);
          return next;
        });
      }

      // 挂引用来源：citations 事件在流关闭前已全部到达（服务端在 res.end() 前发送），
      // getAIResponse 收集完毕，这里直接取用；空值防护兼容异常路径下的 undefined
      const streamCitations = aiResponse.citations;
      if (sessionStillActive && streamCitations && streamCitations.length > 0) {
        setMessages((prev) => {
          const next = prev.map((msg) =>
            msg.id === assistantMessageId
              ? { ...msg, citations: streamCitations }
              : msg,
          );
          messagesCacheRef.current.set(currentSessionId, next);
          return next;
        });
      }

      // 助手回复不再由前端落库：服务端在 SSE 流结束时已作为 assistant 消息的
      // 唯一写入方，落库内容包含 citations / workflowCards / documentFailures /
      // diskActions。前端在此再补写一次会与服务端并发插入同内容消息（实测 8ms 内
      // 两行），这里保持只做 UI 写回，不做任何 assistant 历史保存。
      // 用户消息仍由上方 saveChatHistoryWithRetry(role:'user') 负责持久化。

      isTypingRef.current = false;
      activeGeneratingSessionIdRef.current = null;

      // 数据库侧的真实消息 ID 由服务端落库后通过实时事件/周期刷新同步回前端，
      // 删除/反馈操作在刷新完成前对临时 ID 的操作由既有刷新机制自愈

      // 重新加载会话列表以更新会话标题和时间
      await loadSessions(true);

      // 处理 manage_session 工具返回的前端操作指令
      if (aiResponse.sessionAction) {
        handleSessionAction(aiResponse.sessionAction);
      }
    } catch (error: any) {
      // 用户主动取消，不显示错误
      if (error.name === "AbortError") {
        console.log("🛑 用户停止了生成");
      } else {
        console.error("发送消息失败:", error);
        // 非用户取消的异常：标记流失败，供编排 DAG 把未完成节点标红
        setStreamFailed(true);
        const errorMessage: Message = {
          id: generateId(),
          content: ERROR_MESSAGE,
          role: "assistant",
          timestamp: new Date(),
          // 标记为错误态：气泡提供「重试」入口，重试时会把该气泡移除后重放上一轮
          status: "error",
        };
        setMessages((prev) => [...prev, errorMessage]);
      }
    } finally {
      // 审查 P1-#3 修正：清理流空闲检测定时器与提示态
      if (streamStallTimerRef.current !== null) {
        window.clearInterval(streamStallTimerRef.current);
        streamStallTimerRef.current = null;
      }
      setStreamStalled(false);
      setIsTyping(false);
      isTypingRef.current = false;
      activeGeneratingSessionIdRef.current = null;
      setToolStatuses([]);
      setWorkflowStatus(null);
      workflowStatusRef.current = null;
      // 节点列表清理；agentStatus 保留到下一轮：落定的 DAG 上方要显示
      // "由 XX 专家处理 / 已回落主链路"，下一轮发送与会话切换时会重置
      setAgentNodes([]);
      abortControllerRef.current = null;

      // 清理空的 AI 回复（连接断开或取消时，AI 可能没有输出任何内容）
      setMessages((prev) => {
        const lastMsg = prev[prev.length - 1];
        const cleaned =
          lastMsg && lastMsg.role === "assistant" && !lastMsg.content.trim()
            ? prev.slice(0, -1)
            : prev;
        // 更新缓存（使用 ref 确保即使会话已切换也能写入正确的会话）
        messagesCacheRef.current.set(currentSessionIdRef.current, cleaned);
        return cleaned;
      });
    }
  };

  /**
   * 处理文件上传的核心函数
   * @param file 用户选择的文件（可以是图片或其他文件）
   *
   * 处理流程：
   * 1. 上传文件到服务器
   * 2. 如果是图片，加入待发送图片列表
   * 3. 如果是非图片文件，将其作为链接文本消息发送
   */
  const sendFile = async (file: File) => {
    try {
      // 图片仍走原 uploadFile 接口（只需 URL），加到 pendingImages
      if (file.type.startsWith("image/")) {
        const uploadResult = await uploadFile(file);
        setPendingImages((prev) => [...prev, uploadResult.url]);
        return;
      }

      // 非图片文档：走 extractDocument 提取内容，加到 pendingDocuments
      // 用户点【发送】时才实际拼接到消息里发送给 AI
      setParsingFile({ fileName: file.name });
      try {
        const result = await extractDocument(file);
        const pending: PendingDocument = {
          id: generateId(),
          fileName: result.fileName,
          sizeBytes: result.sizeBytes,
          text: result.text,
          contentJson: result.contentJson,
          fileUrl: result.fileUrl,
          truncated: result.truncated,
          totalChars: result.totalChars,
          limit: result.limit,
          modelWindowChars: result.modelWindowChars,
          documentId: result.documentId,
          sourceFormat: result.sourceFormat,
        };
        setPendingDocuments((prev) => [...prev, pending]);
      } catch (err) {
        // 提取失败：用旧逻辑兜底（上传得到 URL，加到 pendingDocuments 仅作链接用）
        console.warn("文档内容提取失败，作为链接附件附加", err);
        const uploadResult = await uploadFile(file);
        const pending: PendingDocument = {
          id: generateId(),
          fileName: file.name,
          sizeBytes: file.size,
          text: "",
          contentJson: null,
          fileUrl: uploadResult.url,
          truncated: false,
        };
        setPendingDocuments((prev) => [...prev, pending]);
      } finally {
        setParsingFile(null);
      }
    } catch (error) {
      console.error("上传文件失败:", error);
      const errorMessage: Message = {
        id: generateId(),
        content: "文件上传失败，请重试",
        role: "assistant",
        timestamp: new Date(),
      };
      setMessages((prev) => [...prev, errorMessage]);
    }
  };

  const clearPendingImages = () => {
    setPendingImages([]);
  };

  const removePendingImage = (index: number) => {
    setPendingImages((prev) => prev.filter((_, i) => i !== index));
  };

  const clearPendingDocuments = () => {
    setPendingDocuments([]);
  };

  const removePendingDocument = (id: string) => {
    setPendingDocuments((prev) => prev.filter((d) => d.id !== id));
  };

  const stopGeneration = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
  };

  /**
   * 重试上一轮：把最近一条用户消息交给服务端按会话作业快照重放。
   *
   * 为什么显式带 turnAction='retry'：服务端据此走"回合动作"分支重放上一轮快照，
   * 而不是把"重试"当成新的用户内容（历史上会被当成研究主题生成《重试机制研究报告》）；
   * 重放默认禁止外部副作用，不会重复发邮件/飞书。
   */
  const retryLastTurn = async () => {
    if (isTypingRef.current) return;
    const lastUserMessage = [...messages]
      .reverse()
      .find((msg) => msg.role === "user");
    if (!lastUserMessage) return;

    // 移除末尾的错误气泡：重试后由新的助手回复接管，避免新旧提示并存
    setMessages((prev) => {
      const last = prev[prev.length - 1];
      if (last?.role === "assistant" && last.status === "error") {
        const next = prev.slice(0, -1);
        messagesCacheRef.current.set(currentSessionIdRef.current, next);
        return next;
      }
      return prev;
    });

    await sendMessage(
      lastUserMessage.content,
      lastUserMessage.images ?? [],
      [],
      { turnAction: { kind: "retry" }, skipUserTurn: true },
    );
  };

  const updateMessage = async (messageId: string, content: string) => {
    try {
      await updateMessageApi(messageId, content);
      // 更新本地消息列表
      setMessages((prev) => {
        const updated = prev.map((msg) =>
          msg.id === messageId ? { ...msg, content } : msg,
        );
        // 同步更新缓存，防止切换会话后修改丢失
        messagesCacheRef.current.set(currentSessionId, updated);
        return updated;
      });
    } catch (error) {
      console.error("更新消息失败:", error);
      throw error;
    }
  };

  const deleteMessage = async (messageId: string) => {
    try {
      await deleteMessageApi(messageId);

      setMessages((prev) => {
        const index = prev.findIndex((msg) => msg.id === messageId);
        const idsToRemove = [messageId];

        // 关联的 AI 回复由服务端在同一事务内级联删除（见 SessionService.deleteMessage），
        // 这里只同步移除本地状态。不再单独发请求：助手消息在刷新前是临时时间戳 ID，
        // 客户端凭它删不到数据库行，会导致刷新后 AI 回复"复活"。
        if (
          index !== -1 &&
          index + 1 < prev.length &&
          prev[index + 1].role === "assistant"
        ) {
          idsToRemove.push(prev[index + 1].id);
        }

        const updated = prev.filter((msg) => !idsToRemove.includes(msg.id));
        // 同步更新缓存，防止切换会话后已删除消息从旧缓存恢复
        messagesCacheRef.current.set(currentSessionId, updated);
        return updated;
      });
    } catch (error) {
      console.error("删除消息失败:", error);
      throw error;
    }
  };

  const clearHistory = () => {
    setHistory([]);
  };

  const toggleSessionPinById = async (sessionId: string) => {
    try {
      await toggleSessionPin(sessionId);
      await loadSessions(true);
    } catch (error) {
      console.error("切换会话置顶状态失败:", error);
    }
  };

  const handleSessionAction = (action: { type: string; payload: any }) => {
    switch (action.type) {
      case "switch_session":
        if (action.payload?.sessionId) {
          switchSession(action.payload.sessionId);
        }
        break;
      case "create_session":
        // 创建会话已在后端完成，刷新列表并切换
        loadSessions(true);
        if (action.payload?.sessionId) {
          switchSession(action.payload.sessionId);
        }
        break;
      case "delete_session":
        // 删除已在后端完成，刷新列表
        loadSessions(true);
        break;
      case "refresh_sessions":
        loadSessions(true);
        break;
    }
  };

  const renameSession = async (sessionId: string, newTitle: string) => {
    // 乐观更新：先更新本地状态
    const prevSessions = sessions;
    setSessions((prev) =>
      prev.map((s) =>
        s.sessionId === sessionId ? { ...s, title: newTitle } : s,
      ),
    );
    try {
      await updateSessionTitle(sessionId, newTitle);
    } catch (error) {
      // 失败则回滚
      console.error("更新会话标题失败:", error);
      setSessions(prevSessions);
    }
  };

  const duplicateSessionById = async (sessionId: string) => {
    try {
      await duplicateSessionApi(sessionId);
      await loadSessions(true);
    } catch (error) {
      console.error("复制会话失败:", error);
      throw error;
    }
  };

  const exportSessionById = async (
    sessionId: string,
    format: "json" | "markdown" | "text" = "markdown",
  ) => {
    console.log("[导出] 开始导出会话:", sessionId, format);
    try {
      const result = await exportSessionApi(sessionId, format);
      console.log("[导出] API 返回成功:", result.filename);

      let content: string;
      let mimeType: string;
      const ext =
        format === "markdown" ? "md" : format === "text" ? "txt" : "json";
      const filename = result.filename || `session_export.${ext}`;

      if (format === "json") {
        content = JSON.stringify(
          {
            session: result.session,
            messages: result.messages,
            exportedAt: result.exportedAt,
          },
          null,
          2,
        );
        mimeType = "application/json";
      } else {
        content = result.content || "";
        mimeType = format === "markdown" ? "text/markdown" : "text/plain";
      }

      // 尝试使用 Tauri 原生文件保存对话框
      let saved = false;
      try {
        const isTauri = !!(window as any).__TAURI_INTERNALS__;
        if (isTauri) {
          const { save } = await import("@tauri-apps/plugin-dialog");
          const { writeTextFile } = await import("@tauri-apps/plugin-fs");
          const filePath = await save({
            defaultPath: filename,
            filters: [
              {
                name:
                  format === "markdown"
                    ? "Markdown"
                    : format === "json"
                      ? "JSON"
                      : "Text",
                extensions: [ext],
              },
            ],
          });
          if (filePath) {
            console.log("[导出] Tauri 保存路径:", filePath);
            await writeTextFile(filePath, content);
            saved = true;
          }
        }
      } catch (e) {
        console.warn("[导出] Tauri 保存失败，降级为浏览器下载:", e);
      }

      if (!saved) {
        // 浏览器 / Tauri WebView 通用下载方式
        const blob = new Blob([content], { type: `${mimeType};charset=utf-8` });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = filename;
        a.style.display = "none";
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
      }
    } catch (error) {
      console.error("[导出] 导出会话失败:", error);
      throw error;
    }
  };

  const checkKnowledgeBaseStatus = async (options?: { retry?: boolean }) => {
    try {
      const status = await getKnowledgeBaseStatus();
      setKnowledgeBaseStatus(status);
      return status;
    } catch (error: any) {
      const errorStatus = {
        status: "error" as const,
        message: `获取知识库状态失败: ${error.message}`,
      };
      setKnowledgeBaseStatus((prev) =>
        prev.status === "ready" || prev.status === "empty"
          ? { ...prev, message: errorStatus.message }
          : errorStatus,
      );

      if (options?.retry !== false && knowledgeRetryTimerRef.current === null) {
        knowledgeRetryTimerRef.current = window.setTimeout(() => {
          knowledgeRetryTimerRef.current = null;
          void checkKnowledgeBaseStatus({ retry: false }).catch(() => {});
        }, 2000);
      }

      throw error;
    }
  };

  const uploadToKnowledgeBaseFromChat = async (
    file: File,
  ): Promise<{
    success: boolean;
    message: string;
    documentCount?: number;
  }> => {
    setIsTyping(true);
    try {
      const result = await uploadToKnowledgeBase(file);
      await checkKnowledgeBaseStatus().catch(() => {});
      return result;
    } catch (error: any) {
      const errorResult = {
        success: false,
        message: `上传到知识库失败: ${error.message}`,
      };
      return errorResult;
    } finally {
      setIsTyping(false);
    }
  };

  const refreshAppData = async (reason: string = "manual") => {
    const shouldForceCurrentMessages =
      reason === "manual" && !isTypingRef.current;
    const tasks: { name: string; run: () => Promise<unknown> }[] = [
      { name: "模型信息", run: () => loadModelInfo() },
      { name: "知识库状态", run: () => checkKnowledgeBaseStatus({ retry: false }) },
      {
        name: "会话与消息",
        run: () =>
          refreshSessionsAndCurrentMessages({
            forceCurrentMessages: shouldForceCurrentMessages,
          }),
      },
    ];

    const results = await Promise.allSettled(tasks.map((task) => task.run()));

    // 各任务失败互相隔离：单个接口挂掉（429 / 500）只应影响它自己那块 UI，
    // 不能把整批刷新判为失败——否则 useAppRecovery 会把三个接口一起重试三轮，
    // 反而把限流配额打光，出现「模型配置页与知识库同时空白」的连带故障。
    const failures = results
      .map((result, index) => ({ name: tasks[index].name, result }))
      .filter(
        (item): item is { name: string; result: PromiseRejectedResult } =>
          item.result.status === "rejected",
      );

    failures.forEach(({ name, result }) => {
      console.warn(`[refreshAppData] ${name} 刷新失败:`, result.reason);
    });

    // 三个全失败才说明后端整体不可达，此时向上抛，交给恢复机制整批重试
    if (failures.length === tasks.length) {
      throw failures[0].result.reason;
    }
  };

  return {
    sessions,
    currentSessionId,
    messages,
    history,
    isTyping,
    isLoading,
    isMessagesLoading,
    toolStatuses,
    workflowStatus,
    // Agent 编排可视化状态（审查 P0-1/P0-2 修正：Supervisor 分派/节点进度对 UI 可见）
    agentStatus,
    agentNodes,
    // 多轮编排 DAG：原始节点事件 + 编排计划（流结束后保留至下一次发送）
    agentNodeEvents,
    orchestrationPlan,
    restoredOrchestrationStatus,
    streamStalled,
    streamFailed,
    messagesEndRef,
    knowledgeBaseStatus,
    pendingImages,
    pendingDocuments,
    parsingFile,
    sessionHasContent,
    sendMessage,
    sendFile,
    retryLastTurn,
    clearPendingImages,
    removePendingImage,
    clearPendingDocuments,
    removePendingDocument,
    stopGeneration,
    uploadToKnowledgeBase: uploadToKnowledgeBaseFromChat,
    checkKnowledgeBaseStatus,
    refreshAppData,
    updateMessage,
    deleteMessage,
    clearHistory,
    createNewSession,
    switchSession,
    deleteSession: deleteSessionById,
    toggleSessionPin: toggleSessionPinById,
    renameSession,
    duplicateSession: duplicateSessionById,
    exportSession: exportSessionById,
    currentModelId,
    availableModels,
    hasDeepseekApiKey,
    hasZhipuApiKey,
    supportsVision,
    switchModel,
    configureApiKey,
    probeCapabilities,
  };
}
