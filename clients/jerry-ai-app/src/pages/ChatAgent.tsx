/**
 * ChatAgent.tsx - 以太忆核聊天主页面
 *
 * 本文件是整个AI聊天应用的核心页面组件，负责整合所有子模块和状态管理。
 * 状态管理已迁移到 Zustand stores：
 * - useUIStore: UI 开关、输入状态、面板状态
 * - useSettingsStore: 应用设置（persist 中间件自动同步 localStorage）
 * - useToastStore: Toast/反馈状态
 * - useConfirmStore: 确认弹窗状态
 *
 * 子组件已模块化到 components/Chat/ 目录下：
 * - HeaderContent: 聊天头部（AI信息、知识库状态、操作菜单）
 * - MessageList: 消息列表（虚拟滚动、消息渲染、AI输入动画）
 * - ChatBubble: 单条消息气泡（用户/AI消息、操作按钮、反馈按钮）
 * - ChatInput: 输入区域（文本输入、图片/文件上传、发送按钮）
 * - ModelPanel: 右侧模型设置面板（模型列表、API Key配置入口）
 * - ApiKeyDialog: API Key配置弹窗
 * - KbFeedbackToast: 知识库操作反馈提示
 * - MemorySummaryDialog: 记忆摘要弹窗
 * - TokenUsagePanel: Token用量面板
 * - EvaluationPanel: 准确率评估面板
 */

import { useEffect, useRef, useState } from "react";

import { Bot, Check } from "lucide-react";

import { useChat } from "../hooks/useChat";
import { useAppRecovery } from "../hooks/useAppRecovery";
import { useTheme } from "../hooks/useTheme";
import { useAuth } from "../hooks/useAuth";
import { useIsMobile } from "../hooks/useMediaQuery";
import { useUpdateCheck } from "../hooks/useUpdateCheck";

import { AuthDialog } from "../components/Auth";
import { UpdateDialog } from "../components/Update";
import { DataPersonBackground } from "../components/Background";
import { clearKnowledgeBase, respondToConfirmation, respondToResearchPlan } from "../lib/api";
import { DocumentManager } from "../components/Document";
import { KnowledgeSourceManager } from "../components/KnowledgeSource";
import { QuantumCircuitEditor } from "../components/Quantum";
import { ErrorBoundary } from "../components/ui/error-boundary";
import { SidebarHeader, SessionList, UserProfile, IconRail, type RailPanel } from "../components/Sidebar";
import { FavoriteDocumentsPanel } from "../components/Document";
import { FavoriteDocProvider } from "../contexts/FavoriteDocContext";
import { SettingsDialog } from "../components/Settings";
import { ConfirmDialog } from "../components/ui/confirm-dialog";

import {
  HeaderContent,
  MessageList,
  ChatInput,
  ModelPanel,
  ApiKeyDialog,
  KbFeedbackToast,
  MemorySummaryDialog,
  TokenUsagePanel,
  ToolUsagePanel,
  EvaluationPanel,
  KgGraphPanel,
  WelcomeChips,
  SystemStatsCard,
} from "../components/Chat";

import { useUIStore } from "../stores/ui-store";
import { useSettingsStore } from "../stores/settings-store";
import { useToastStore } from "../stores/toast-store";
import { useConfirmStore } from "../stores/confirm-store";
import { useDataPersonStore } from "../stores/data-person-store";
import { useShallow } from "zustand/react/shallow";

const ChatAgent: React.FC = () => {
  // ==================== Zustand 状态管理 ====================
  const {
    inputValue,
    setInputValue,
    searchKeyword,
    setSearchKeyword,
    showMoreMenu,
    setShowMoreMenu,
    showApiKeyDialog,
    setShowApiKeyDialog,
    apiKeyDialogProvider,
    setApiKeyDialogProvider,
    apiKeyInput,
    setApiKeyInput,
    showModelPanel,
    setShowModelPanel,
    showSidebar,
    setShowSidebar,
    showHistoryList,
    setShowHistoryList,
    showRecentQuestions,
    setShowRecentQuestions,
    showAuthDialog,
    setShowAuthDialog,
    showMemorySummary,
    setShowMemorySummary,
    showTokenUsage,
    setShowTokenUsage,
    showToolUsage,
    setShowToolUsage,
    showEvaluation,
    setShowEvaluation,
    showKgGraph,
    setShowKgGraph,
    showSettings,
    setShowSettings,
    showDocumentManager,
    setShowDocumentManager,
    showKnowledgeSourceManager,
    setShowKnowledgeSourceManager,
    showQuantumEditor,
    setShowQuantumEditor,
    avatarUploading,
    setAvatarUploading,
    inputMode,
    setInputMode,
  } = useUIStore(
    useShallow((state) => ({
      inputValue: state.inputValue,
      setInputValue: state.setInputValue,
      searchKeyword: state.searchKeyword,
      setSearchKeyword: state.setSearchKeyword,
      showMoreMenu: state.showMoreMenu,
      setShowMoreMenu: state.setShowMoreMenu,
      showApiKeyDialog: state.showApiKeyDialog,
      setShowApiKeyDialog: state.setShowApiKeyDialog,
      apiKeyDialogProvider: state.apiKeyDialogProvider,
      setApiKeyDialogProvider: state.setApiKeyDialogProvider,
      apiKeyInput: state.apiKeyInput,
      setApiKeyInput: state.setApiKeyInput,
      showModelPanel: state.showModelPanel,
      setShowModelPanel: state.setShowModelPanel,
      showSidebar: state.showSidebar,
      setShowSidebar: state.setShowSidebar,
      showHistoryList: state.showHistoryList,
      setShowHistoryList: state.setShowHistoryList,
      showRecentQuestions: state.showRecentQuestions,
      setShowRecentQuestions: state.setShowRecentQuestions,
      showAuthDialog: state.showAuthDialog,
      setShowAuthDialog: state.setShowAuthDialog,
      showMemorySummary: state.showMemorySummary,
      setShowMemorySummary: state.setShowMemorySummary,
      showTokenUsage: state.showTokenUsage,
      setShowTokenUsage: state.setShowTokenUsage,
      showToolUsage: state.showToolUsage,
      setShowToolUsage: state.setShowToolUsage,
      showEvaluation: state.showEvaluation,
      setShowEvaluation: state.setShowEvaluation,
      showKgGraph: state.showKgGraph,
      setShowKgGraph: state.setShowKgGraph,
      showSettings: state.showSettings,
      setShowSettings: state.setShowSettings,
      showDocumentManager: state.showDocumentManager,
      setShowDocumentManager: state.setShowDocumentManager,
      showKnowledgeSourceManager: state.showKnowledgeSourceManager,
      setShowKnowledgeSourceManager: state.setShowKnowledgeSourceManager,
      showQuantumEditor: state.showQuantumEditor,
      setShowQuantumEditor: state.setShowQuantumEditor,
      avatarUploading: state.avatarUploading,
      setAvatarUploading: state.setAvatarUploading,
      inputMode: state.inputMode,
      setInputMode: state.setInputMode,
    })),
  );

  const {
    memoryEnabled,
    summaryEnabled,
    injectMemoryOnNewSession,
    imageModel,
    autoCompleteEnabled,
    diskDeepIdentifyEnabled,
    autoOpenDiskEnabled,
    updateSettings,
  } = useSettingsStore();
  // 传递给 useChat 的 appSettings 对象
  const appSettings = {
    memoryEnabled,
    summaryEnabled,
    injectMemoryOnNewSession,
    imageModel,
    autoCompleteEnabled,
    diskDeepIdentifyEnabled,
    autoOpenDiskEnabled,
  };
  const toast = useToastStore();
  const confirm = useConfirmStore();

  // 侧边栏 Tab：会话列表 / 我的收藏
  const [showFavoritesTab, setShowFavoritesTab] = useState(false);

  // 桌面端窄轨浮出面板（新模板）：sessions=会话列表 / favorites=我的收藏 / null=关闭。
  // 移动端不使用（仍走 showSidebar 抽屉逻辑）
  const [railPanel, setRailPanel] = useState<RailPanel | null>(null);

  // DOM引用
  const avatarInputRef = useRef<HTMLInputElement>(null);

  // 自定义Hooks
  const {
    user,
    isLoading: authLoading,
    isAuthenticated,
    login,
    register,
    logout,
    uploadAvatar,
  } = useAuth();

  // 3D 方块背景总开关（选择器订阅：仅该值变化时才重渲染整页）
  // 3D 背景是否启用由 isMobile 判定后统一计算（见下方 isMobile 声明处）

  const {
    sessions,
    currentSessionId,
    messages,
    history,
    isTyping,
    isLoading,
    isMessagesLoading,
    toolStatuses,
    workflowStatus,
    agentStatus,
    agentNodes,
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
    retryLastTurn,
    sendFile,
    clearPendingImages,
    removePendingImage,
    clearPendingDocuments,
    removePendingDocument,
    stopGeneration,
    checkKnowledgeBaseStatus,
    updateMessage,
    deleteMessage,
    clearHistory,
    createNewSession,
    switchSession,
    deleteSession,
    toggleSessionPin,
    renameSession,
    duplicateSession,
    exportSession,
    currentModelId,
    availableModels,
    hasDeepseekApiKey,
    hasZhipuApiKey,
    supportsVision,
    switchModel,
    configureApiKey,
    probeCapabilities,
    refreshAppData,
  } = useChat(
    isAuthenticated,
    authLoading,
    appSettings,
    (event) => {
      // 收到工具确认请求时，加入确认队列
      confirm.showToolConfirmation(event);
    },
    (event) => {
      // 飞书侧已审批 → 关闭对应的 Web 弹窗
      confirm.removeToolConfirmationById(event.id);
      // 同步清掉 ref，避免 onOpenChange 误触发拒绝
      if (pendingToolConfirmIdRef.current === event.id) {
        pendingToolConfirmIdRef.current = null;
      }
    },
  );

  const recovery = useAppRecovery({
    enabled: !authLoading,
    triggerKey: `${isAuthenticated ? (user?.id ?? "authenticated") : "default"}`,
    refresh: refreshAppData,
  });

  // 工具调用确认处理函数 —— ref 必须在 useChat 上方声明，
  // 因为上面的 onConfirmationResolved 闭包里需要引用它（避免 TDZ 报错）
  const pendingToolConfirmIdRef = useRef<string | null>(null);

  // 虚拟滚动相关
  const isAtBottomRef = useRef(true);
  const isSessionSwitchRef = useRef(false);

  // 删除消息执行函数
  const executeDeleteMessage = async () => {
    const targetId = confirm.deleteMsgTargetId;
    if (!targetId) return;
    confirm.cancelDeleteMessage(); // 关闭弹窗并清空 targetId，防止竞态
    try {
      await deleteMessage(targetId);
    } catch (error: any) {
      confirm.showAlert("删除消息失败: " + (error.message || "未知错误"));
    }
  };

  // 工具调用确认处理函数
  // pendingToolConfirmIdRef 已在上方声明（onConfirmationResolved 闭包需要）

  // 标记是否由按钮触发的确认，防止 onOpenChange 重复调用
  // （声明在队列同步逻辑之前，避免下方渲染期引用触发 TDZ）
  const toolConfirmTriggeredRef = useRef(false);

  // 当队列头部变化时，同步更新 ref
  const currentConfirmation = confirm.currentToolConfirmation();
  if (
    currentConfirmation &&
    pendingToolConfirmIdRef.current !== currentConfirmation.id
  ) {
    pendingToolConfirmIdRef.current = currentConfirmation.id;
    // 队列头部切换到新确认时复位"已通过按钮触发"标记：
    // 确认第 1 个后弹窗保持打开（第 2 个顶上），onOpenChange(false) 不会触发，
    // 标记若不复位，第 2 个弹窗点"拒绝"会被误判为按钮触发而静默失效（需点两次）
    toolConfirmTriggeredRef.current = false;
  }

  const handleToolConfirmation = async (confirmed: boolean) => {
    const confirmId = pendingToolConfirmIdRef.current;
    if (!confirmId) return;
    pendingToolConfirmIdRef.current = null;
    confirm.closeToolConfirmation(); // 移除队列头部，下一个自动显示
    try {
      const result = await respondToConfirmation(confirmId, confirmed);
      if (!result.success) {
        confirm.showAlert("确认响应失败，该请求可能已超时，请重试");
      }
    } catch (error: any) {
      confirm.showAlert("确认响应失败: " + (error.message || "网络错误"));
    }
  };

  /**
   * 深度研究计划确认（方案第⑤项）：确认/取消后经 resume 端点回传，
   * 研究图从断点续跑，输出继续在原消息的 SSE 流上流出。
   * success=false 表示挂起已失效（超时自动取消/服务重启丢失），提示用户重新发起。
   */
  const researchPlanTriggeredRef = useRef(false);
  const handleResearchPlanDecision = async (confirmed: boolean) => {
    const plan = confirm.researchPlan;
    if (!plan) return;
    confirm.clearResearchPlan();
    try {
      const result = await respondToResearchPlan(plan.threadId, confirmed);
      if (!result.success) {
        // 确认超时后不再让用户自己猜怎么办：服务端支持把"重试"识别为回合动作，
        // 重放上一轮研究请求（不会把"重试"当成研究主题），这里直接给出可执行路径
        confirm.showAlert(
          "研究已失效（确认超时被自动取消）。请发送「重试」，或点击消息上的「重试」按钮重新发起研究。",
        );
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "网络错误";
      confirm.showAlert("研究确认响应失败: " + message);
    }
  };

  // 统一恢复层负责启动、focus、visible、online 时刷新页面核心数据。

  // 副作用: 点击外部关闭"更多操作"菜单
  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as HTMLElement;
      if (!target.closest(".more-menu")) {
        setShowMoreMenu(false);
      }
    };
    document.addEventListener("click", handleClickOutside);
    return () => {
      document.removeEventListener("click", handleClickOutside);
    };
  }, []);

  // 事件处理函数
  const handleAvatarUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      toast.setKbFeedback({
        show: true,
        success: false,
        message: "请选择图片文件（JPG/PNG/GIF/WebP）",
      });
      setTimeout(() => toast.hideKbFeedback(), 3000);
      return;
    }
    if (file.size > 20 * 1024 * 1024) {
      toast.setKbFeedback({
        show: true,
        success: false,
        message: "图片大小不能超过 20MB",
      });
      setTimeout(() => toast.hideKbFeedback(), 3000);
      return;
    }
    setAvatarUploading(true);
    try {
      await uploadAvatar(file);
      toast.setKbFeedback({
        show: true,
        success: true,
        message: "头像更新成功",
      });
      setTimeout(() => toast.hideKbFeedback(), 3000);
    } catch (err: any) {
      const msg = err?.message || "头像上传失败，请重试";
      toast.setKbFeedback({ show: true, success: false, message: msg });
      setTimeout(() => toast.hideKbFeedback(), 3000);
    } finally {
      setAvatarUploading(false);
      if (avatarInputRef.current) {
        avatarInputRef.current.value = "";
      }
    }
  };

  const handleSend = async () => {
    if (
      !inputValue.trim() &&
      pendingImages.length === 0 &&
      pendingDocuments.length === 0
    )
      return;
    const userInput = inputValue;
    setInputValue("");
    await sendMessage(userInput, pendingImages, pendingDocuments);
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  };

  const handleHistoryClick = (query: string) => {
    setInputValue(query);
  };

  const handleSwitchSession = (sessionId: string) => {
    isSessionSwitchRef.current = true;
    switchSession(sessionId);
  };

  const handleAlert = (message: string) => {
    confirm.showAlert(message);
  };

  const handleDeleteMessage = (messageId: string) => {
    confirm.confirmDeleteMessage(messageId);
  };

  const { theme, setTheme } = useTheme();

  // ==================== 移动端适配（P1） ====================
  const isMobile = useIsMobile();
  // 3D 背景开关：移动端强制关闭（不渲染组件、不加载 Three.js 场景）
  const bgEnabledDesktop = useDataPersonStore((s) => s.backgroundEnabled);
  const bgEnabled = !isMobile && bgEnabledDesktop;

  // ==================== 版本更新检测 ====================
  // 启动 3 秒后自动检测一次；发现新版本时弹出 UpdateDialog
  // （桌面静默下载重启安装，安卓跳浏览器下载 APK），失败静默不打扰
  const updateCheck = useUpdateCheck();
  useEffect(() => {
    updateCheck.autoCheck();
    // 仅挂载时触发一次，依赖 intentionally omitted
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 注：软键盘适配不在这里做——Android 11+ 原生侧已切 SOFT_INPUT_ADJUST_NOTHING，
  // 窗口不随键盘收缩，避让统一由 insets 桥注入的 --safe-keyboard 承担（各容器 calc 引用）；
  // Android 10- 仍走 manifest adjustResize 的窗口收缩（--safe-keyboard 恒 0，布局自然跟随）。
  // 此前用 visualViewport 写 CSS 变量的方案在「桌面加载后切设备模拟器」场景会残留过期高度，
  // 导致底部被裁出屏幕，已移除。

  // 移动端默认收起侧边栏（抽屉形态）；桌面端保持默认展开的行为不变
  useEffect(() => {
    if (isMobile) {
      setShowSidebar(false);
    }
    // 仅在断点切换时触发，避免用户手动开合后被重置
  }, [isMobile, setShowSidebar]);

  // 输入框位置模式：桌面端一律 bottom（新模板欢迎页：输入框吸底 + 上方欢迎语/chips）。
  // 移动端保持改造前的原样：空会话居中（center）→ 有消息后切 bottom（飞入过渡）。
  // isMessagesLoading 仍需等待，避免切换会话闪欢迎语
  useEffect(() => {
    if (isMobile) {
      // 原版逻辑：有内容或加载中 → bottom；空会话 → center
      if (sessionHasContent.has(currentSessionId) || isMessagesLoading) {
        setInputMode("bottom");
      } else {
        setInputMode("center");
      }
    } else {
      setInputMode("bottom");
    }
  }, [currentSessionId, sessionHasContent, isMessagesLoading, isMobile]);

  // 侧栏列表内容（移动端抽屉与桌面端浮出面板共用）：标题搜索 + Tab + 会话/收藏列表。
  // 关闭/新建/切换会话的回调由调用方注入（两种容器的行为不同）；
  // UserProfile 不在这里渲染——移动端抽屉单独追加，桌面端头像职责已移到顶栏右上角
  const renderSidebarContent = (opts: {
    onClose: () => void;
    createNew: () => void;
    onSwitchSession: (sessionId: string) => void;
  }) => (
    <>
      <SidebarHeader
        createNewSession={opts.createNew}
        searchKeyword={searchKeyword}
        setSearchKeyword={setSearchKeyword}
        onToggleSidebar={opts.onClose}
      />

      {/* Tab 切换栏：会话 / 我的收藏。
          桌面端 = 胶囊分段器（新模板）；移动端 = 原下划线 Tab（保持原样） */}
      {isMobile ? (
        <div className="flex border-b border-border mx-3">
          <button
            type="button"
            onClick={() => setShowFavoritesTab(false)}
            className={`flex-1 py-2 text-xs font-medium transition-colors text-center ${
              !showFavoritesTab
                ? "text-foreground border-b-2 border-primary"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            会话
          </button>
          <button
            type="button"
            onClick={() => setShowFavoritesTab(true)}
            className={`flex-1 py-2 text-xs font-medium transition-colors text-center ${
              showFavoritesTab
                ? "text-foreground border-b-2 border-primary"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            我的收藏
          </button>
        </div>
      ) : (
        <div className="mx-3 mb-3 p-1 rounded-full bg-muted/60 flex">
          <button
            type="button"
            onClick={() => setShowFavoritesTab(false)}
            className={`flex-1 py-1.5 text-xs font-medium rounded-full transition-all text-center ${
              !showFavoritesTab
                ? "bg-card shadow-sm text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            会话
          </button>
          <button
            type="button"
            onClick={() => setShowFavoritesTab(true)}
            className={`flex-1 py-1.5 text-xs font-medium rounded-full transition-all text-center ${
              showFavoritesTab
                ? "bg-card shadow-sm text-foreground"
                : "text-muted-foreground hover:text-foreground"
            }`}
          >
            我的收藏
          </button>
        </div>
      )}

      {/* 会话列表 / 收藏列表 */}
      {showFavoritesTab ? (
        <FavoriteDocumentsPanel />
      ) : (
        <SessionList
          sessions={sessions}
          currentSessionId={currentSessionId}
          searchKeyword={searchKeyword}
          isLoading={isLoading}
          history={history}
          showHistoryList={showHistoryList}
          showRecentQuestions={showRecentQuestions}
          onSwitchSession={opts.onSwitchSession}
          onDeleteSession={deleteSession}
          onTogglePin={toggleSessionPin}
          onHistoryClick={handleHistoryClick}
          onToggleHistoryList={() =>
            setShowHistoryList(!showHistoryList)
          }
          onToggleRecentQuestions={() =>
            setShowRecentQuestions(!showRecentQuestions)
          }
          onClearHistory={clearHistory}
          onClearSearch={() => setSearchKeyword("")}
          onCreateSession={opts.createNew}
          onRenameSession={renameSession}
          onDuplicateSession={duplicateSession}
          onExportSession={exportSession}
        />
      )}
    </>
  );

  // ==================== JSX 渲染区域 ====================
  return (
    <FavoriteDocProvider>
      <div className="flex h-full bg-background relative">
        {/* ==================== 3D 方块背景（铺满整个视口） ==================== */}
        {/* 总开关关闭时不渲染。fixed inset-0：连 #root 顶部 25px 标题栏留白条
            后方也是 3D（absolute 只能覆盖 padding 以内的内容区）。
            UI 层整体抬 z-10 浮于其上 */}
        {bgEnabled && (
          <div className="fixed inset-0 z-0">
            <DataPersonBackground
              phase={isTyping ? "active" : "idle"}
              pulseKey={messages.length}
              // 主题联动：白天浅色 / 夜间深色 / 赛博地面缝线更亮
              theme={theme}
            />
          </div>
        )}

        <div className="relative z-10 flex h-full w-full">
        {/* ==================== 桌面端窄轨侧栏（新模板） ==================== */}
        {/* 图标轨：新对话/会话/收藏/文档/记忆/图谱/头像/更多/设置；
            会话、收藏唤出浮出面板，文档/记忆/图谱直达对应全屏面板 */}
        <IconRail
          activePanel={railPanel}
          onTogglePanel={(p) => {
            // 会话/收藏：浮出面板 toggle；文档/记忆/图谱：直达全屏面板
            if (p === "documents") {
              setRailPanel(null);
              setShowDocumentManager(true);
            } else if (p === "memory") {
              setRailPanel(null);
              setShowMemorySummary(true);
            } else if (p === "kg") {
              setRailPanel(null);
              setShowKgGraph(true);
            } else {
              setRailPanel((cur) => (cur === p ? null : p));
            }
          }}
          onCreateSession={() => {
            createNewSession();
            setRailPanel(null);
          }}
          onOpenSettings={() => setShowSettings(true)}
          showMoreMenu={showMoreMenu}
          onToggleMoreMenu={() => setShowMoreMenu(!showMoreMenu)}
          onClearKnowledgeBase={clearKnowledgeBase}
          onCheckKnowledgeBaseStatus={() =>
            void checkKnowledgeBaseStatus().catch(() => {})
          }
          onKbFeedback={toast.setKbFeedback}
          onOpenMemorySummary={() => setShowMemorySummary(true)}
          onOpenDocumentManager={() => setShowDocumentManager(true)}
          onOpenKnowledgeSourceManager={() =>
            setShowKnowledgeSourceManager(true)
          }
          onOpenTokenUsage={() => setShowTokenUsage(true)}
          onOpenToolUsage={() => setShowToolUsage(true)}
          onOpenEvaluation={() => setShowEvaluation(true)}
          onOpenKgGraph={() => setShowKgGraph(true)}
          onRefreshAppData={() =>
            recovery.refreshNow("manual", { force: true })
          }
          isRecovering={recovery.isRecovering}
          knowledgeBaseStatus={knowledgeBaseStatus}
          isAuthenticated={isAuthenticated}
          user={user}
          avatarUploading={avatarUploading}
          avatarInputRef={avatarInputRef}
          onAvatarUpload={handleAvatarUpload}
          onLogout={logout}
          onShowAuthDialog={() => setShowAuthDialog(true)}
        />

        {/* ==================== 移动端抽屉侧栏（原逻辑不动） ==================== */}
        {/* 移动端遮罩：抽屉打开时覆盖聊天区，点击关闭 */}
        {isMobile && showSidebar && (
          <div
            className="fixed inset-0 z-40 bg-black/50"
            onClick={() => setShowSidebar(false)}
          />
        )}
        {isMobile && (
          <div
            className={`bg-card border-r border-gray-200 dark:border-slate-600 overflow-hidden shadow-lg cyberpunk-border-glow fixed inset-y-0 left-0 z-50 w-72 shadow-2xl transition-transform duration-300 ease-in-out ${
              showSidebar ? "translate-x-0" : "-translate-x-full"
            }`}
          >
            {showSidebar && (
              // env(safe-area-inset-*)：沉浸式下侧边栏背景全屏延伸，内容用安全区间距避让系统栏（桌面端为 0，行为不变）
              // pl-[var(--safe-left)]：平板横屏时系统导航栏在左侧，不给左内边距抽屉头部会被压住
              <div className="w-72 h-full flex flex-col pt-[var(--safe-top)] pb-[calc(var(--safe-bottom)+var(--safe-keyboard))] pl-[var(--safe-left)]">
                {renderSidebarContent({
                  onClose: () => setShowSidebar(false),
                  createNew: createNewSession,
                  onSwitchSession: handleSwitchSession,
                })}

                <UserProfile
                  isAuthenticated={isAuthenticated}
                  user={user}
                  avatarUploading={avatarUploading}
                  avatarInputRef={avatarInputRef}
                  onAvatarUpload={handleAvatarUpload}
                  onLogout={logout}
                  onOpenSettings={() => setShowSettings(true)}
                  onShowAuthDialog={() => setShowAuthDialog(true)}
                />
              </div>
            )}
          </div>
        )}

        {/* ==================== 桌面端浮出面板（窄轨图标唤出） ==================== */}
        {/* 圆角浮岛磨砂卡片：与窄轨观感一致；点击遮罩/切换会话后自动关闭 */}
        {!isMobile && railPanel && (
          <>
            <div
              className="absolute inset-0 z-30 bg-black/30"
              onClick={() => setRailPanel(null)}
            />
            {/* flex flex-col：让 SessionList 根节点（flex-1 min-h-0）真正
                受面板高度约束，滚动条按面板高度呈现、贯通到底 */}
            <div className="absolute inset-y-3 left-[68px] z-40 w-72 flex flex-col cyberpunk-frosted-panel rounded-2xl border border-gray-200/60 dark:border-slate-600/60 shadow-xl overflow-hidden cyberpunk-border-glow">
              {renderSidebarContent({
                onClose: () => setRailPanel(null),
                createNew: () => {
                  createNewSession();
                  setRailPanel(null);
                },
                onSwitchSession: (id) => {
                  handleSwitchSession(id);
                  setRailPanel(null);
                },
              })}
            </div>
          </>
        )}

        {/* ==================== 中间聊天区域 ==================== */}
        {/* 左右安全区：平板横屏时系统导航栏在侧边，头部操作按钮/消息列表需内缩避让（桌面与竖屏下为 0，行为不变） */}
        <div className="flex-1 flex flex-col min-w-0 pl-[var(--safe-left)] pr-[var(--safe-right)]">
          {/* 顶栏：仅移动端渲染（汉堡 + 知识库胶囊 + 更多菜单）。
              桌面端不再渲染顶栏——标题文字移除，功能入口全部在窄轨，3D 直接顶到窗口顶部 */}
          {isMobile && (
            <HeaderContent
              knowledgeBaseStatus={knowledgeBaseStatus}
              showMoreMenu={showMoreMenu}
              onToggleMoreMenu={() => setShowMoreMenu(!showMoreMenu)}
              onClearKnowledgeBase={clearKnowledgeBase}
              onCheckKnowledgeBaseStatus={() =>
                void checkKnowledgeBaseStatus().catch(() => {})
              }
              onKbFeedback={toast.setKbFeedback}
              onOpenMemorySummary={() => setShowMemorySummary(true)}
              onOpenDocumentManager={() => setShowDocumentManager(true)}
              onOpenKnowledgeSourceManager={() =>
                setShowKnowledgeSourceManager(true)
              }
              onOpenTokenUsage={() => setShowTokenUsage(true)}
              onOpenToolUsage={() => setShowToolUsage(true)}
              onOpenEvaluation={() => setShowEvaluation(true)}
              onOpenKgGraph={() => setShowKgGraph(true)}
              onRefreshAppData={() =>
                recovery.refreshNow("manual", { force: true })
              }
              isRecovering={recovery.isRecovering}
              onOpenSidebar={() => setShowSidebar(true)}
              isMobile={isMobile}
            />
          )}

          <KbFeedbackToast feedback={toast.kbFeedback} />

          {/* 输入框动画容器 */}
          <div className="flex-1 relative min-h-0">
            {/* 消息列表：容器不加磨砂（否则整片聊天区都是磨砂），
                磨砂玻璃只在消息气泡层（见 ChatBubble 的 cyberpunk-msg-frosted） */}
            {messages.length > 0 && (
              <div
                className="absolute inset-x-0 top-0 flex flex-col overflow-hidden"
                style={{
                  // 键盘避让：Android 11+ 原生侧已切 SOFT_INPUT_ADJUST_NOTHING，
                  // 窗口不随键盘收缩，列表底部需让出键盘高度；
                  // 桌面端 / Android 10-（窗口收缩路径）--safe-keyboard 恒为 0，行为不变
                  bottom: isMobile
                    ? "calc(104px + var(--safe-keyboard))"
                    : "calc(90px + var(--safe-keyboard))",
                }}
              >
                <MessageList
                  messages={messages}
                  isTyping={isTyping}
                  toolStatuses={toolStatuses}
                  workflowStatus={workflowStatus}
                  agentStatus={agentStatus}
                  agentNodes={agentNodes}
                  agentNodeEvents={agentNodeEvents}
                  orchestrationPlan={orchestrationPlan}
                  orchestrationStatusOverride={restoredOrchestrationStatus}
                  streamStalled={streamStalled}
                  streamFailed={streamFailed}
                  messagesEndRef={messagesEndRef}
                  currentSessionId={currentSessionId}
                  feedbackState={toast.feedbackState}
                  onFeedbackStateChange={toast.setFeedbackState}
                  onCopyToast={(t) =>
                    t.show
                      ? toast.showCopyToast(t.message, t.x, t.y)
                      : toast.hideCopyToast()
                  }
                  onFeedbackToast={(t) =>
                    t.show
                      ? toast.showFeedbackToast(t.message, t.x, t.y)
                      : toast.hideFeedbackToast()
                  }
                  onUpdateMessage={updateMessage}
                  onDeleteMessage={handleDeleteMessage}
                  onAlert={handleAlert}
                  onRetry={retryLastTurn}
                  isSessionSwitchRef={isSessionSwitchRef}
                  isAtBottomRef={isAtBottomRef}
                />
              </div>
            )}

            {/* 标题 + 输入框：同一个绝对定位容器。
                移动端 = 完全还原原版（居中 43% + Bot 图标欢迎语 + 飞入过渡）；
                桌面端 = 新模板（吸底 + 欢迎语/chips 固定上方） */}
            {isMobile ? (
              // ==================== 移动端：原版实现 ====================
              <div
                className="absolute left-1/2 max-w-[750px] transition-[top,bottom,width] duration-500 ease-in-out pointer-events-none"
                style={{
                  width: inputMode === "center" ? "80%" : "95%",
                  // 底部模式：用 bottom 吸附，让容器随预览区高度自适应向上撑开
                  // env(safe-area-inset-bottom)：手势导航手机上避免被系统条遮挡
                  // 居中模式：按「键盘上方的可用高度」的 43% 居中——Android 11+ 窗口
                  // 不随键盘收缩（SOFT_INPUT_ADJUST_NOTHING），若仍用全屏的 43%，
                  // 键盘弹出时输入框会被键盘遮住；键盘未弹出时 --safe-keyboard 为 0，
                  // 等价于原来的 top 43%
                  top: inputMode === "center" ? "calc((100% - var(--safe-keyboard)) * 0.43)" : "auto",
                  bottom:
                    inputMode === "center"
                      ? "auto"
                      : "calc(16px + var(--safe-bottom) + var(--safe-keyboard))",
                  transform:
                    inputMode === "center"
                      ? "translate(-50%, -50%)"
                      : "translate(-50%, 0)",
                }}
              >
                {/* 欢迎标题：底部时淡出 */}
                <div
                  className="flex items-center justify-center gap-1 mb-10 transition-opacity duration-500 ease-in-out"
                  style={{ opacity: inputMode === "center" ? 1 : 0 }}
                >
                  <Bot className="h-8 w-8 max-md:h-6 max-md:w-6 text-primary cyberpunk-header-title" />
                  <h2 className="text-2xl max-md:text-lg font-medium text-foreground whitespace-nowrap cyberpunk-useremail">
                    你好，我是以太忆核
                  </h2>
                </div>

                <div className="pointer-events-auto">
                  <ChatInput
                    inputValue={inputValue}
                    onInputChange={setInputValue}
                    onSend={handleSend}
                    onKeyDown={handleKeyDown}
                    isTyping={isTyping}
                    onStopGeneration={stopGeneration}
                    pendingImages={pendingImages}
                    onClearPendingImages={clearPendingImages}
                    onRemovePendingImage={removePendingImage}
                    pendingDocuments={pendingDocuments}
                    onClearPendingDocuments={clearPendingDocuments}
                    onRemovePendingDocument={removePendingDocument}
                    onSendFile={sendFile}
                    parsingFile={parsingFile}
                    supportsVision={supportsVision}
                    compact={inputMode === "bottom"}
                  />
                </div>
              </div>
            ) : (
              // ==================== 桌面端：新模板 ====================
              <>
                {/* 欢迎语 + chips + 系统状态卡片：独立于吸底输入框。
                    锚定方式 = 组顶部定位（top = 62% - 37px，37px 为"标题+chips"
                    原始组高的一半）：保证标题/chips 固定在原位不随组高变化，
                    新增卡片向下生长进 chips 与输入框之间的空隙。
                    首条消息后淡出 */}
                <div
                  className="absolute left-1/2 flex flex-col items-center transition-opacity duration-500 ease-in-out pointer-events-none"
                  style={{
                    // 矮视口（手机横屏）钳制：62% 锚点会把 chips 推进输入框下方，
                    // 用 min() 保证"标题+chips"组底边永远在输入框上方（高度 <463px 时生效）
                    top: "min(calc(62% - 37px), calc(100% - 213px))",
                    transform: "translate(-50%, 0)",
                    opacity: messages.length === 0 ? 1 : 0,
                    visibility: messages.length === 0 ? "visible" : "hidden",
                  }}
                >
                  <h2 className="text-xl font-medium text-foreground whitespace-nowrap cyberpunk-useremail mb-4">
                    你好，我是以太忆核，今天你想做什么？
                  </h2>
                  <div className="pointer-events-auto">
                    <WelcomeChips
                      onPick={(prompt) => void sendMessage(prompt, [], [])}
                    />
                  </div>
                  {/* 系统状态小卡片：chips 与输入框之间的空隙（chips 自带 mb-4）。
                      仅 Tauri 桌面端渲染（Hook 内判定），浏览器/App 端返回 null */}
                  <div className="mb-4">
                    <SystemStatsCard />
                  </div>
                </div>

                {/* 输入框：保持吸底 */}
                <div
                  className="absolute left-1/2 max-w-[750px] transition-[width] duration-500 ease-in-out pointer-events-none"
                  style={{
                    width: "95%",
                    bottom: "calc(16px + var(--safe-bottom) + var(--safe-keyboard))",
                    transform: "translate(-50%, 0)",
                  }}
                >
                  <div className="pointer-events-auto">
                    <ChatInput
                      inputValue={inputValue}
                      onInputChange={setInputValue}
                      onSend={handleSend}
                      onKeyDown={handleKeyDown}
                      isTyping={isTyping}
                      onStopGeneration={stopGeneration}
                      pendingImages={pendingImages}
                      onClearPendingImages={clearPendingImages}
                      onRemovePendingImage={removePendingImage}
                      pendingDocuments={pendingDocuments}
                      onClearPendingDocuments={clearPendingDocuments}
                      onRemovePendingDocument={removePendingDocument}
                      onSendFile={sendFile}
                      parsingFile={parsingFile}
                      supportsVision={supportsVision}
                      compact={false}
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        {/* ==================== 右侧模型设置面板 ==================== */}
        <ModelPanel
          showModelPanel={showModelPanel}
          onToggleModelPanel={() => setShowModelPanel(!showModelPanel)}
          isMobile={isMobile}
          currentModelId={currentModelId}
          availableModels={availableModels}
          hasDeepseekApiKey={hasDeepseekApiKey}
          hasZhipuApiKey={hasZhipuApiKey}
          onSwitchModel={switchModel}
          onOpenApiKeyDialog={(provider) => {
            setApiKeyDialogProvider(provider);
            setShowApiKeyDialog(true);
          }}
          onProbeCapabilities={probeCapabilities}
          onAlert={handleAlert}
        />

        {/* ==================== API Key配置弹窗 ==================== */}
        <ApiKeyDialog
          open={showApiKeyDialog}
          provider={apiKeyDialogProvider}
          apiKeyInput={apiKeyInput}
          onApiKeyInputChange={setApiKeyInput}
          onClose={() => setShowApiKeyDialog(false)}
          onConfigureApiKey={configureApiKey}
          onAlert={handleAlert}
        />
        </div>
      </div>

      {/* ==================== 弹窗组件 ==================== */}
      <AuthDialog
        isOpen={showAuthDialog}
        onClose={() => setShowAuthDialog(false)}
        onLogin={login}
        onRegister={register}
      />
      {/* 版本更新提示弹窗（force 更新时无关闭入口） */}
      {updateCheck.update && (
        <UpdateDialog
          update={updateCheck.update}
          installing={updateCheck.installing}
          onInstall={() => void updateCheck.installUpdate()}
          onClose={updateCheck.dismissUpdate}
        />
      )}
      <MemorySummaryDialog
        open={showMemorySummary}
        onClose={() => setShowMemorySummary(false)}
        currentSessionId={currentSessionId}
      />
      <TokenUsagePanel
        open={showTokenUsage}
        onClose={() => setShowTokenUsage(false)}
      />
      <ToolUsagePanel
        open={showToolUsage}
        onClose={() => setShowToolUsage(false)}
      />
      <EvaluationPanel
        open={showEvaluation}
        onClose={() => setShowEvaluation(false)}
      />
      <KgGraphPanel
        open={showKgGraph}
        onClose={() => setShowKgGraph(false)}
      />
      <SettingsDialog
        open={showSettings}
        onClose={() => setShowSettings(false)}
        theme={theme}
        onThemeChange={setTheme}
        settings={appSettings}
        onSettingsChange={updateSettings}
        updateCheck={updateCheck}
      />
      {showDocumentManager && (
        <div
          className="fixed inset-0 z-50 bg-black/50"
          style={{ top: isMobile ? 0 : "25px" }}
        >
          {/* 左右安全区：平板横屏时系统导航栏可能在左/右侧，全屏弹层内容需内缩避让。
              背景：桌面=磨砂面板；移动端=原 bg-card 实底（CSS 层 pointer:fine 已兜底，
              这里类名二选一保证语义清晰） */}
          <div className={`absolute inset-0 shadow-2xl pt-[var(--safe-top)] pb-[calc(var(--safe-bottom)+var(--safe-keyboard))] pl-[var(--safe-left)] pr-[var(--safe-right)] ${isMobile ? "bg-card" : "cyberpunk-frosted-panel"}`}>
            <ErrorBoundary>
              <DocumentManager
                onClose={() => setShowDocumentManager(false)}
                onRefreshKnowledgeBase={() =>
                  void checkKnowledgeBaseStatus().catch(() => {})
                }
              />
            </ErrorBoundary>
          </div>
        </div>
      )}
      {showKnowledgeSourceManager && (
        <div
          className="fixed inset-0 z-50 bg-black/50"
          style={{ top: isMobile ? 0 : "25px" }}
        >
          {/* 左右安全区：平板横屏时系统导航栏可能在左/右侧，全屏弹层内容需内缩避让。
              背景：桌面=磨砂面板；移动端=原 bg-card 实底 */}
          <div className={`absolute inset-0 shadow-2xl pt-[var(--safe-top)] pb-[calc(var(--safe-bottom)+var(--safe-keyboard))] pl-[var(--safe-left)] pr-[var(--safe-right)] ${isMobile ? "bg-card" : "cyberpunk-frosted-panel"}`}>
            <ErrorBoundary>
              <KnowledgeSourceManager
                onClose={() => setShowKnowledgeSourceManager(false)}
                onContentChange={() =>
                  void checkKnowledgeBaseStatus().catch(() => {})
                }
              />
            </ErrorBoundary>
          </div>
        </div>
      )}

      {showQuantumEditor && (
        <div
          className="fixed inset-0 z-50 bg-black/50"
          style={{ top: isMobile ? 0 : "25px" }}
        >
          {/* 量子线路编辑器：全屏弹层，与文档管理/知识源管理同构 */}
          <div className={`absolute inset-0 shadow-2xl pt-[var(--safe-top)] pb-[calc(var(--safe-bottom)+var(--safe-keyboard))] pl-[var(--safe-left)] pr-[var(--safe-right)] ${isMobile ? "bg-card" : "cyberpunk-frosted-panel"}`}>
            <ErrorBoundary>
              <QuantumCircuitEditor
                onClose={() => setShowQuantumEditor(false)}
              />
            </ErrorBoundary>
          </div>
        </div>
      )}

      {/* 复制成功提示 Toast */}
      {toast.copyToast.show && (
        <div
          className="fixed z-[100] animate-in fade-in slide-in-from-bottom-2 duration-300 pointer-events-none"
          style={{
            left: toast.copyToast.x,
            top: toast.copyToast.y,
            transform: "translate(-50%, -100%)",
          }}
        >
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg shadow-lg bg-green-600 text-white text-xs whitespace-nowrap">
            <Check className="h-3 w-3" />
            {toast.copyToast.message}
          </div>
        </div>
      )}
      {/* 反馈提示 Toast */}
      {toast.feedbackToast.show && (
        <div
          className="fixed z-[100] animate-in fade-in slide-in-from-bottom-2 duration-300 pointer-events-none"
          style={{
            left: toast.feedbackToast.x,
            top: toast.feedbackToast.y,
            transform: "translate(-50%, -100%)",
          }}
        >
          <div className="flex items-center gap-2 px-3 py-1.5 rounded-lg shadow-lg bg-blue-600 text-white text-xs whitespace-nowrap">
            {toast.feedbackToast.message}
          </div>
        </div>
      )}

      {/* 删除消息确认弹窗 */}
      <ConfirmDialog
        open={confirm.deleteMsgConfirmOpen}
        onOpenChange={(open) => {
          if (!open) confirm.closeDeleteConfirm();
        }}
        title="删除消息"
        description="确定要删除这条消息吗？将同时删除AI的回复。"
        confirmLabel="确认删除"
        variant="destructive"
        onConfirm={executeDeleteMessage}
      />

      {/* 错误提示弹窗 */}
      <ConfirmDialog
        open={confirm.alertOpen}
        onOpenChange={(open) => {
          if (!open) confirm.closeAlert();
        }}
        title="提示"
        description={confirm.alertMessage}
        confirmLabel="确定"
        cancelLabel=""
        onConfirm={() => confirm.closeAlert()}
      />

      {/* 工具调用确认弹窗（队列模式：逐个显示，处理完一个自动显示下一个）。
          key 绑定当前确认 id：每个确认强制重挂载弹窗，避免 React 复用同一个按钮 DOM
          导致移动端 WebView 上点击后的 active/focus 样式残留到下一个弹窗（用户误以为没点上） */}
      <ConfirmDialog
        key={currentConfirmation?.id ?? "none"}
        open={confirm.toolConfirmationQueue.length > 0}
        onOpenChange={(open) => {
          if (!open && !toolConfirmTriggeredRef.current) {
            handleToolConfirmation(false);
          }
          toolConfirmTriggeredRef.current = false;
        }}
        title={
          confirm.toolConfirmationQueue.length > 1
            ? `工具调用确认（还有 ${confirm.toolConfirmationQueue.length} 个待确认）`
            : "工具调用确认"
        }
        description={
          currentConfirmation
            ? `${currentConfirmation.message}\n\n工具：${currentConfirmation.toolName}\n操作：${currentConfirmation.paramsSummary}\n风险等级：${currentConfirmation.riskLevel === "high" ? "高" : currentConfirmation.riskLevel === "medium" ? "中" : "低"}`
            : ""
        }
        confirmLabel="确认执行"
        cancelLabel="拒绝"
        variant={
          currentConfirmation?.riskLevel === "high" ? "destructive" : undefined
        }
        onConfirm={() => {
          toolConfirmTriggeredRef.current = true;
          handleToolConfirmation(true);
        }}
      />

      {/* 深度研究计划确认弹窗（方案第⑤项）：展示拆解出的研究计划，用户确认后
          后端从 LangGraph interrupt 断点续跑（并行检索 → 核查 → 写报告） */}
      <ConfirmDialog
        key={confirm.researchPlan?.threadId ?? "research-none"}
        open={!!confirm.researchPlan}
        onOpenChange={(open) => {
          if (!open && !researchPlanTriggeredRef.current) {
            handleResearchPlanDecision(false);
          }
          researchPlanTriggeredRef.current = false;
        }}
        title="深度研究计划确认"
        description={
          confirm.researchPlan
            ? `研究问题：${confirm.researchPlan.question}\n\n研究计划（${confirm.researchPlan.steps.length} 个子问题）：\n${confirm.researchPlan.steps.map((s, i) => `${i + 1}. ${s.question}（${s.source === "kb" ? "知识库" : s.source === "web" ? "联网" : "知识库+联网"}）`).join("\n")}\n\n确认后将并行检索知识库与联网信息，核查证据后生成带引用的研究报告。`
            : ""
        }
        confirmLabel="开始研究"
        cancelLabel="取消"
        onConfirm={() => {
          researchPlanTriggeredRef.current = true;
          handleResearchPlanDecision(true);
        }}
      />
    </FavoriteDocProvider>
  );
};

export default ChatAgent;
