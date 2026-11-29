/**
 * ============================================================
 * SessionList.tsx - 会话列表组件
 * ============================================================
 * 本组件是左侧边栏的核心区域，负责展示和管理所有会话，
 * 包含以下子模块：
 * 1. 对话历史标题栏：展开/收起控制、清空历史
 * 2. 最近问题区域：展示用户最近提问，点击可重新填入输入框
 * 3. 会话卡片列表：会话标题、操作菜单（重命名/复制/导出/置顶/删除）、更新时间
 * 4. 空状态提示：无会话或无搜索结果时的占位显示
 *
 * 数据流向：
 *   父组件 ChatAgent → props（数据 + 回调）→ SessionList
 *   SessionList → props.onXxx() → 通知父组件执行操作
 * ============================================================
 */

import React from "react";
import { createPortal } from "react-dom";
import { History, ChevronUp, ChevronDown, ChevronRight, Trash2, X, Copy, Download, MoreVertical, Pencil, Pin, PinOff, Check, FileText, FileJson, FileType, FolderPlus, FolderPen, FolderMinus, Folder, Layers } from "lucide-react";
import { Button } from "../ui/button";
import { formatTime, formatDate } from "../../lib/utils";
import { ConfirmDialog } from "../ui/confirm-dialog";
import { Session, HistoryItem } from "../../types/session";
import { useSessionGroupStore } from "../../stores/session-group-store";

// ==================== Props 接口定义 ====================

/**
 * SessionList 组件的属性接口
 *
 * 设计原则：子组件不直接操作父组件状态，所有状态变更
 * 均通过回调函数通知父组件执行（单向数据流）
 */
interface SessionListProps {
  // ==================== 数据类 Props ====================

  /** 所有会话列表，来源于 useChat() hook */
  sessions: Session[];

  /** 当前选中的会话 ID，用于高亮显示当前会话 */
  currentSessionId: string | null;

  /** 最近问题历史列表，来源于 useChat() hook */
  history: HistoryItem[];

  // ==================== 搜索与状态类 Props ====================

  /** 会话搜索关键词，由父组件 SidebarHeader 中的搜索框控制 */
  searchKeyword: string;

  /** 是否正在加载会话列表，控制 loading 动画显示 */
  isLoading: boolean;

  /** 对话历史列表是否展开，由父组件的 useState 控制 */
  showHistoryList: boolean;

  /** 最近问题列表是否展开，由父组件的 useState 控制 */
  showRecentQuestions: boolean;

  // ==================== 回调类 Props ====================
  // 所有回调均由父组件提供实现，子组件只负责调用

  /** 切换到指定会话 → 对应父组件的 switchSession() */
  onSwitchSession: (sessionId: string) => void;

  /** 删除指定会话 → 对应父组件的 deleteSession() */
  onDeleteSession: (sessionId: string) => void;

  /** 置顶/取消置顶会话 → 对应父组件的 toggleSessionPin() */
  onTogglePin: (sessionId: string) => void;

  /** 点击历史问题时触发 → 对应父组件的 handleHistoryClick()，将问题填入输入框 */
  onHistoryClick: (query: string) => void;

  /** 展开/收起对话历史 → 对应父组件的 setShowHistoryList() */
  onToggleHistoryList: () => void;

  /** 展开/收起最近问题 → 对应父组件的 setShowRecentQuestions() */
  onToggleRecentQuestions: () => void;

  /** 清空历史记录 → 对应父组件的 clearHistory() */
  onClearHistory: () => void;

  /** 清除搜索关键词 → 对应父组件的 setSearchKeyword("") */
  onClearSearch: () => void;

  /** 创建新会话 → 对应父组件的 createNewSession() */
  onCreateSession: () => void;

  /** 重命名会话标题 → 对应父组件的 renameSession() */
  onRenameSession: (sessionId: string, newTitle: string) => void;

  /** 复制会话 → 对应父组件的 duplicateSession() */
  onDuplicateSession: (sessionId: string) => void;

  /** 导出会话 → 对应父组件的 exportSession() */
  onExportSession: (sessionId: string, format: 'json' | 'markdown' | 'text') => void;
}

// ==================== 组件主体 ====================

const SessionList: React.FC<SessionListProps> = ({
  sessions,
  currentSessionId,
  history,
  searchKeyword,
  isLoading,
  showHistoryList,
  showRecentQuestions,
  onSwitchSession,
  onDeleteSession,
  onTogglePin,
  onHistoryClick,
  onToggleHistoryList,
  onToggleRecentQuestions,
  onClearHistory,
  onClearSearch,
  onCreateSession,
  onRenameSession,
  onDuplicateSession,
  onExportSession,
}) => {
  // 操作菜单展开状态（值为 sessionId 时显示该会话的菜单）
  const [menuSessionId, setMenuSessionId] = React.useState<string | null>(null);

  // 菜单 Portal 位置：在省略号右侧弹出，底部与会话卡片底部对齐，不遮挡左侧栏内容
  const [menuPosition, setMenuPosition] = React.useState<{ bottom: number; left: number } | null>(null);

  // 删除会话确认弹窗状态
  const [deleteConfirmOpen, setDeleteConfirmOpen] = React.useState(false);
  const [deleteTargetSessionId, setDeleteTargetSessionId] = React.useState<string | null>(null);

  // 导出子菜单展开状态
  const [showExportSubmenu, setShowExportSubmenu] = React.useState(false);

  // "移入分组"子菜单展开状态（与会话菜单联动）
  const [showMoveSubmenu, setShowMoveSubmenu] = React.useState(false);

  // 会话分组 store（前端本地持久化，纯显示层聚合）
  const groups = useSessionGroupStore((s) => s.groups);
  const sessionGroupMap = useSessionGroupStore((s) => s.sessionGroupMap);
  const createGroup = useSessionGroupStore((s) => s.createGroup);
  const renameGroup = useSessionGroupStore((s) => s.renameGroup);
  const deleteGroup = useSessionGroupStore((s) => s.deleteGroup);
  const moveSessionToGroup = useSessionGroupStore((s) => s.moveSessionToGroup);
  const removeSessionFromGroup = useSessionGroupStore((s) => s.removeSessionFromGroup);

  // 分组聚合/胶囊分段器等新模板交互仅桌面端（精确指针设备）启用；
  // 移动端保持改造前原样（扁平列表 + 下划线 Tab）
  const [isDesktopPointer] = React.useState(() =>
    typeof window !== "undefined" &&
    window.matchMedia("(pointer: fine)").matches,
  );

  // 收起/展开的分组 id 集合（本地 UI 态，不持久化）
  const [collapsedGroups, setCollapsedGroups] = React.useState<Set<string>>(new Set());

  // 组头操作菜单：值为分组 id 时在该组头旁显示菜单
  const [groupMenuId, setGroupMenuId] = React.useState<string | null>(null);
  const [groupMenuPosition, setGroupMenuPosition] = React.useState<{ bottom: number; left: number } | null>(null);

  // Toast 提示状态
  const [toast, setToast] = React.useState<{ show: boolean; message: string; success: boolean }>({
    show: false, message: '', success: true,
  });

  // 点击外部区域关闭菜单（会话菜单 + 组头菜单）
  React.useEffect(() => {
    if (!menuSessionId && !groupMenuId) return;
    const handleClickOutside = () => {
      setMenuSessionId(null);
      setShowExportSubmenu(false);
      setShowMoveSubmenu(false);
      setGroupMenuId(null);
    };
    document.addEventListener('click', handleClickOutside);
    return () => document.removeEventListener('click', handleClickOutside);
  }, [menuSessionId, groupMenuId]);

  // Toast 自动消失
  React.useEffect(() => {
    if (!toast.show) return;
    const timer = setTimeout(() => setToast({ show: false, message: '', success: true }), 2000);
    return () => clearTimeout(timer);
  }, [toast.show]);

  const filteredSessions = sessions.filter((session) =>
    session.title.toLowerCase().includes(searchKeyword.toLowerCase())
  );

  const handleDeleteSession = async (sessionId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    setDeleteTargetSessionId(sessionId);
    setDeleteConfirmOpen(true);
  };

  const executeDeleteSession = async () => {
    if (!deleteTargetSessionId) return;
    setDeleteConfirmOpen(false);
    try {
      await onDeleteSession(deleteTargetSessionId);
    } catch (err: any) {
      console.error('删除会话失败:', err);
    }
  };

  const handleRenameSession = (sessionId: string, currentTitle: string) => {
    const newTitle = prompt("请输入新的会话标题:", currentTitle);
    if (newTitle && newTitle.trim()) {
      onRenameSession(sessionId, newTitle.trim());
    }
  };

  // 关闭菜单
  const closeMenu = () => {
    setMenuSessionId(null);
    setShowExportSubmenu(false);
    setShowMoveSubmenu(false);
    setMenuPosition(null);
    setGroupMenuId(null);
    setGroupMenuPosition(null);
  };

  // 打开菜单：在省略号右侧弹出，底部与会话卡片底部对齐
  const openMenu = (sessionId: string, buttonEl: HTMLButtonElement) => {
    const rect = buttonEl.getBoundingClientRect();
    // 找到会话卡片（按钮的祖先中带 cursor-pointer 的那个）
    const card = buttonEl.closest('[class*="cursor-pointer"]') as HTMLElement;
    const cardRect = card?.getBoundingClientRect() || rect;

    setMenuPosition({
      bottom: window.innerHeight - cardRect.bottom,
      left: rect.right + 4, // 紧贴省略号右侧，留 4px 间距
    });
    setMenuSessionId(sessionId);
  };

  // 导出会话处理（带 Toast 反馈）
  const handleExport = async (sessionId: string, format: 'json' | 'markdown' | 'text') => {
    const formatName = format === 'markdown' ? 'Markdown' : format === 'json' ? 'JSON' : '纯文本';
    try {
      await onExportSession(sessionId, format);
      setToast({ show: true, message: `已导出为 ${formatName}`, success: true });
    } catch (err: any) {
      const errMsg = err?.message || '未知错误';
      console.error('[导出] SessionList catch:', errMsg, err);
      setToast({ show: true, message: `导出失败: ${errMsg}`, success: false });
    }
    closeMenu();
  };

  // 会话卡片（分组聚合与搜索扁平列表共用；圆角 + 悬停/选中态）
  const renderSessionCard = (session: Session) => (
    <div
      key={session.sessionId}
      className={`p-3 rounded-xl cursor-pointer transition-all duration-200 relative cyberpunk-history ${
        session.sessionId === currentSessionId
          ? "bg-primary/10 dark:bg-primary/20 border border-primary/30 shadow-sm"
          : "border border-transparent hover:bg-gray-100 dark:hover:bg-slate-700/60"
      }`}
      onClick={() => onSwitchSession(session.sessionId)}
    >
      <div className="flex justify-between items-center min-w-0">
        {/* 会话标题 */}
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium text-gray-900 dark:text-white mb-1 truncate cyberpunk-history">
            {session.title}
          </p>
        </div>

        {/* 省略号菜单按钮 */}
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 text-gray-400 hover:text-gray-600 dark:hover:text-gray-200 shrink-0"
          onClick={(e) => {
            e.stopPropagation();
            setShowExportSubmenu(false);
            setShowMoveSubmenu(false);
            if (menuSessionId === session.sessionId) {
              closeMenu();
            } else {
              openMenu(session.sessionId, e.currentTarget);
            }
          }}
          title="更多操作"
        >
          <MoreVertical className="h-3.5 w-3.5" />
        </Button>
      </div>

      {/* 会话更新时间 */}
      <p className="text-xs text-gray-500 dark:text-gray-300 cyberpunk-history">
        {formatDate(new Date(session.updatedAt))}
      </p>
    </div>
  );

  // 新建分组（prompt 输入组名 → 建组）
  const handleCreateGroup = () => {
    const name = prompt("请输入分组名称:", "");
    if (name && name.trim()) {
      createGroup(name.trim());
    }
    closeMenu();
  };

  return (
    <div className="flex-1 min-h-0 overflow-y-auto p-4">
      {/* ==================== 对话历史标题栏 ==================== */}
      <div className="flex items-center justify-between mb-4 cyberpunk-history">
        <h4 className="font-medium text-gray-700 dark:text-gray-300 flex items-center">
          <History className="h-4 w-4 mr-2" />
          对话历史
        </h4>
        <div className="flex items-center space-x-1">
          <button
            onClick={onToggleHistoryList}
            className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors"
            title={showHistoryList ? "收起" : "展开"}
          >
            {showHistoryList ? (
              <ChevronUp className="h-4 w-4 text-gray-500" />
            ) : (
              <ChevronDown className="h-4 w-4 text-gray-500" />
            )}
          </button>
          {history.length > 0 && (
            <Button variant="ghost" size="sm" onClick={onClearHistory}>
              <Trash2 className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      {/* ==================== 可展开/收起的列表容器 ==================== */}
      {/* grid-rows 0fr→1fr 折叠动画：高度随内容自适应（不再写死 500px），
          滚动统一交给外层面板级容器（本组件根节点 overflow-y-auto），
          滚动条按面板实际高度呈现——此前内层 500px + overflow 是嵌套滚动，
          会话多时滑轮被内层裁断、划不到底 */}
      <div
        className="grid transition-all duration-300 ease-in-out"
        style={{
          gridTemplateRows: showHistoryList ? "1fr" : "0fr",
          opacity: showHistoryList ? 1 : 0,
        }}
      >
        <div className="min-h-0 overflow-hidden">
        {/* ==================== 最近问题区域 ==================== */}
        {history.length > 0 && (
          <div className="mb-6">
            <div className="flex items-center justify-between mb-2 cyberpunk-recent">
              <h5 className="text-sm font-medium text-gray-600 dark:text-gray-300 flex items-center">
                <History className="h-3 w-3 mr-1" />
                最近的问题
              </h5>
              <button
                onClick={onToggleRecentQuestions}
                className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors"
                title={showRecentQuestions ? "收起" : "展开"}
              >
                {showRecentQuestions ? (
                  <ChevronUp className="h-3 w-3 text-gray-400" />
                ) : (
                  <ChevronDown className="h-3 w-3 text-gray-400" />
                )}
              </button>
            </div>

            <div
              className="grid transition-all duration-300 ease-in-out"
              style={{
                gridTemplateRows: showRecentQuestions ? "1fr" : "0fr",
                opacity: showRecentQuestions ? 1 : 0,
              }}
            >
              <div className="min-h-0 overflow-hidden">
              <div className="space-y-2">
                {history.map((item) => (
                  <div
                    key={item.id}
                    className="p-2 rounded-md text-sm text-gray-700 dark:text-gray-300 hover:bg-gray-100 dark:hover:bg-slate-700 cursor-pointer transition-colors duration-200 cyberpunk-recent"
                    onClick={() => onHistoryClick(item.query)}
                  >
                    <div
                      className="line-clamp-1"
                      dangerouslySetInnerHTML={{
                        __html: searchKeyword
                          ? item.query.replace(
                              new RegExp(`(${searchKeyword})`, "gi"),
                              '<mark style="background-color: #fef3c7; color: #92400e;">$1</mark>'
                            )
                          : item.query,
                      }}
                    />
                    <div className="text-xs text-gray-500 dark:text-gray-300 mt-1 cyberpunk-recent">
                      {formatTime(item.timestamp)}
                    </div>
                  </div>
                ))}
              </div>
              </div>
            </div>
          </div>
        )}

        {/* ==================== 会话列表渲染 ====================
            桌面端（精确指针）：按分组聚合（置顶 → 自定义组 → 未分组）；
            移动端 / 搜索态：扁平列表（改造前原样） */}
        {isLoading ? (
          <div className="flex justify-center items-center py-8">
            <div className="animate-spin rounded-full h-8 w-8 border-b-2 border-primary"></div>
          </div>
        ) : filteredSessions.length > 0 ? (
          searchKeyword || !isDesktopPointer ? (
            // 移动端 / 搜索态：扁平列表
            <div className="space-y-2">
              {filteredSessions.map((session) => renderSessionCard(session))}
            </div>
          ) : (
            // 常态：分组聚合 —— 置顶区 → 各自定义组 → 未分组
            <div className="space-y-4">
              {/* 置顶会话（不受分组影响，永远置顶展示） */}
              {filteredSessions.some((s) => s.isPinned) && (
                <div className="space-y-2">
                  <p className="text-xs text-gray-400 dark:text-gray-500 flex items-center px-1">
                    <Pin className="h-3 w-3 mr-1" />置顶
                  </p>
                  {filteredSessions
                    .filter((s) => s.isPinned)
                    .map((session) => renderSessionCard(session))}
                </div>
              )}

              {/* 各自定义组（可展开/收起，组头带操作菜单） */}
              {groups.map((group) => {
                const groupSessions = filteredSessions.filter(
                  (s) => !s.isPinned && sessionGroupMap[s.sessionId] === group.id,
                );
                const collapsed = collapsedGroups.has(group.id);
                return (
                  <div key={group.id} className="space-y-2">
                    <button
                      type="button"
                      className="w-full flex items-center justify-between px-1 py-1 rounded-md hover:bg-gray-100 dark:hover:bg-slate-700/60 transition-colors group"
                      onClick={() =>
                        setCollapsedGroups((prev) => {
                          const next = new Set(prev);
                          if (next.has(group.id)) next.delete(group.id);
                          else next.add(group.id);
                          return next;
                        })
                      }
                    >
                      <span className="flex items-center text-xs font-medium text-gray-500 dark:text-gray-400 min-w-0">
                        {collapsed ? (
                          <ChevronRight className="h-3 w-3 mr-1 shrink-0" />
                        ) : (
                          <ChevronDown className="h-3 w-3 mr-1 shrink-0" />
                        )}
                        <span className="truncate">{group.name}</span>
                        <span className="ml-1 text-gray-400 shrink-0">({groupSessions.length})</span>
                      </span>
                      <MoreVertical
                        className="h-3.5 w-3.5 text-gray-400 opacity-0 group-hover:opacity-100 shrink-0"
                        onClick={(e) => {
                          e.stopPropagation();
                          const btn = e.currentTarget as unknown as HTMLElement;
                          const rect = btn.getBoundingClientRect();
                          setGroupMenuPosition({
                            bottom: window.innerHeight - rect.bottom,
                            left: rect.right + 4,
                          });
                          setGroupMenuId(group.id);
                        }}
                      />
                    </button>
                    {!collapsed &&
                      (groupSessions.length > 0 ? (
                        groupSessions.map((session) => renderSessionCard(session))
                      ) : (
                        <p className="text-xs text-gray-400 dark:text-gray-500 px-2 py-1">空分组</p>
                      ))}
                  </div>
                );
              })}

              {/* 未分组会话 */}
              {filteredSessions.some(
                (s) => !s.isPinned && !sessionGroupMap[s.sessionId],
              ) && (
                <div className="space-y-2">
                  <p className="text-xs text-gray-400 dark:text-gray-500 flex items-center px-1">
                    <Layers className="h-3 w-3 mr-1" />对话历史
                  </p>
                  {filteredSessions
                    .filter((s) => !s.isPinned && !sessionGroupMap[s.sessionId])
                    .map((session) => renderSessionCard(session))}
                </div>
              )}
            </div>
          )
        ) : (
          /* 空状态提示 */
          <div className="text-center py-12 text-gray-500 dark:text-gray-300 cyberpunk-history">
            {searchKeyword ? (
              <>
                <p>无匹配会话</p>
                <Button
                  onClick={onClearSearch}
                  className="mt-4 bg-primary hover:bg-primary/90 text-white"
                >
                  清除搜索
                </Button>
              </>
            ) : (
              <>
                <p>暂无对话历史</p>
                <Button
                  onClick={onCreateSession}
                  className="mt-4 bg-primary hover:bg-primary/90 text-white"
                >
                  开始新对话
                </Button>
              </>
            )}
          </div>
        )}
        </div>
      </div>

      {/* ==================== Portal 下拉菜单（渲染到 body，避免被父容器 overflow 裁切） ==================== */}
      {menuSessionId && menuPosition && createPortal(
        <div
          className="fixed z-[90] bg-white dark:bg-slate-700 border border-gray-200 dark:border-slate-600 rounded-lg shadow-xl py-1 min-w-[160px]"
          style={{ bottom: menuPosition.bottom, left: menuPosition.left }}
          onClick={(e) => e.stopPropagation()}
        >
          {(() => {
            const session = sessions.find(s => s.sessionId === menuSessionId);
            if (!session) return null;
            return (
              <>
                {/* 重命名 */}
                <button
                  className="w-full text-left px-3 py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                  onClick={() => {
                    handleRenameSession(session.sessionId, session.title);
                    closeMenu();
                  }}
                >
                  <Pencil className="h-3.5 w-3.5 flex-shrink-0" />
                  重命名
                </button>

                {/* 复制会话 */}
                <button
                  className="w-full text-left px-3 py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                  onClick={async () => {
                    try {
                      await onDuplicateSession(session.sessionId);
                      setToast({ show: true, message: '会话复制成功', success: true });
                    } catch {
                      setToast({ show: true, message: '复制失败，请重试', success: false });
                    }
                    closeMenu();
                  }}
                >
                  <Copy className="h-3.5 w-3.5 flex-shrink-0" />
                  复制会话
                </button>

                {/* 导出会话（内嵌展开子菜单） */}
                <button
                  className="w-full text-left px-3 py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center justify-between gap-2.5 transition-colors duration-150"
                  onClick={(e) => {
                    e.stopPropagation();
                    setShowExportSubmenu(!showExportSubmenu);
                  }}
                >
                  <span className="flex items-center gap-2.5">
                    <Download className="h-3.5 w-3.5 flex-shrink-0" />
                    导出会话
                  </span>
                  <ChevronDown className={`h-3 w-3 text-gray-400 transition-transform duration-150 ${showExportSubmenu ? 'rotate-180' : ''}`} />
                </button>

                {/* 导出格式子菜单（内嵌展开） */}
                {showExportSubmenu && (
                  <div className="bg-gray-50 dark:bg-slate-800/50 py-1">
                    <button
                      className="w-full text-left px-3 pl-8 py-1.5 text-sm text-gray-600 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                      onClick={() => handleExport(session.sessionId, 'markdown')}
                    >
                      <FileText className="h-3 w-3 flex-shrink-0 text-gray-400" />
                      Markdown
                    </button>
                    <button
                      className="w-full text-left px-3 pl-8 py-1.5 text-sm text-gray-600 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                      onClick={() => handleExport(session.sessionId, 'json')}
                    >
                      <FileJson className="h-3 w-3 flex-shrink-0 text-gray-400" />
                      JSON
                    </button>
                    <button
                      className="w-full text-left px-3 pl-8 py-1.5 text-sm text-gray-600 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                      onClick={() => handleExport(session.sessionId, 'text')}
                    >
                      <FileType className="h-3 w-3 flex-shrink-0 text-gray-400" />
                      纯文本
                    </button>
                  </div>
                )}

                {/* 置顶 */}
                <div className="border-t border-gray-100 dark:border-slate-600 my-1" />
                <button
                  className="w-full text-left px-3 py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                  onClick={() => {
                    onTogglePin(session.sessionId);
                    closeMenu();
                  }}
                >
                  {session.isPinned ? (
                    <>
                      <PinOff className="h-3.5 w-3.5 flex-shrink-0" />
                      取消置顶
                    </>
                  ) : (
                    <>
                      <Pin className="h-3.5 w-3.5 flex-shrink-0" />
                      置顶会话
                    </>
                  )}
                </button>

                {/* 移入分组（内嵌展开子菜单：各分组 + 移出分组；仅桌面端——移动端列表不分组） */}
                {isDesktopPointer && (
                  <>
                    <button
                      className="w-full text-left px-3 py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center justify-between gap-2.5 transition-colors duration-150"
                      onClick={(e) => {
                        e.stopPropagation();
                        setShowMoveSubmenu(!showMoveSubmenu);
                      }}
                    >
                      <span className="flex items-center gap-2.5">
                        <Folder className="h-3.5 w-3.5 flex-shrink-0" />
                        移入分组
                      </span>
                      <ChevronDown className={`h-3 w-3 text-gray-400 transition-transform duration-150 ${showMoveSubmenu ? 'rotate-180' : ''}`} />
                    </button>
                    {showMoveSubmenu && (
                      <div className="bg-gray-50 dark:bg-slate-800/50 py-1 max-h-48 overflow-y-auto">
                        {groups.length === 0 && (
                          <p className="px-3 pl-8 py-1.5 text-xs text-gray-400">暂无分组，请先新建</p>
                        )}
                        {groups
                          .filter((g) => sessionGroupMap[session.sessionId] !== g.id)
                          .map((group) => (
                            <button
                              key={group.id}
                              className="w-full text-left px-3 pl-8 py-1.5 text-sm text-gray-600 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                              onClick={() => {
                                moveSessionToGroup(session.sessionId, group.id);
                                closeMenu();
                              }}
                            >
                              <Folder className="h-3 w-3 flex-shrink-0 text-gray-400" />
                              {group.name}
                            </button>
                          ))}
                        {sessionGroupMap[session.sessionId] && (
                          <button
                            className="w-full text-left px-3 pl-8 py-1.5 text-sm text-gray-600 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                            onClick={() => {
                              removeSessionFromGroup(session.sessionId);
                              closeMenu();
                            }}
                          >
                            <FolderMinus className="h-3 w-3 flex-shrink-0 text-gray-400" />
                            移出当前分组
                          </button>
                        )}
                        <button
                          className="w-full text-left px-3 pl-8 py-1.5 text-sm text-primary hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                          onClick={handleCreateGroup}
                        >
                          <FolderPlus className="h-3 w-3 flex-shrink-0" />
                          新建分组并移入
                        </button>
                      </div>
                    )}
                  </>
                )}

                {/* 删除 */}
                <div className="border-t border-gray-100 dark:border-slate-600 my-1" />
                <button
                  className="w-full text-left px-3 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 flex items-center gap-2.5 transition-colors duration-150"
                  onClick={(e) => {
                    handleDeleteSession(session.sessionId, e);
                    closeMenu();
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5 flex-shrink-0" />
                  删除会话
                </button>
              </>
            );
          })()}
        </div>,
        document.body,
      )}

      {/* ==================== 组头操作菜单 Portal ==================== */}
      {groupMenuId && groupMenuPosition && createPortal(
        <div
          className="fixed z-[90] bg-white dark:bg-slate-700 border border-gray-200 dark:border-slate-600 rounded-lg shadow-xl py-1 min-w-[140px]"
          style={{ bottom: groupMenuPosition.bottom, left: groupMenuPosition.left }}
          onClick={(e) => e.stopPropagation()}
        >
          {(() => {
            const group = groups.find((g) => g.id === groupMenuId);
            if (!group) return null;
            return (
              <>
                <button
                  className="w-full text-left px-3 py-2 text-sm text-gray-700 dark:text-gray-300 hover:bg-primary/10 dark:hover:bg-primary/20 flex items-center gap-2.5 transition-colors duration-150"
                  onClick={() => {
                    const newName = prompt("请输入新的分组名称:", group.name);
                    if (newName && newName.trim()) renameGroup(group.id, newName.trim());
                    closeMenu();
                  }}
                >
                  <FolderPen className="h-3.5 w-3.5 flex-shrink-0" />
                  重命名分组
                </button>
                <button
                  className="w-full text-left px-3 py-2 text-sm text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/20 flex items-center gap-2.5 transition-colors duration-150"
                  onClick={() => {
                    if (confirm(`删除分组「${group.name}」？组内会话将回到未分组。`)) {
                      deleteGroup(group.id);
                    }
                    closeMenu();
                  }}
                >
                  <Trash2 className="h-3.5 w-3.5 flex-shrink-0" />
                  删除分组
                </button>
              </>
            );
          })()}
        </div>,
        document.body,
      )}

      {/* ==================== Toast 提示 ==================== */}
      {toast.show && (
        <div className="fixed bottom-6 left-1/2 -translate-x-1/2 z-[100] animate-in fade-in slide-in-from-bottom-2 duration-300">
          <div className={`flex items-center gap-2 px-4 py-2.5 rounded-lg shadow-lg text-white text-sm ${
            toast.success ? 'bg-green-600' : 'bg-red-500'
          }`}>
            {toast.success ? <Check className="h-4 w-4" /> : <X className="h-4 w-4" />}
            {toast.message}
          </div>
        </div>
      )}

      {/* 删除会话确认弹窗 */}
      <ConfirmDialog
        open={deleteConfirmOpen}
        onOpenChange={setDeleteConfirmOpen}
        title="删除会话"
        description="确定要删除这个会话吗？"
        confirmLabel="确认删除"
        variant="destructive"
        onConfirm={executeDeleteSession}
      />
    </div>
  );
};

export default SessionList;
