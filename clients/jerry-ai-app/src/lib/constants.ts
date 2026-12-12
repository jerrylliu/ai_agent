export const API_BASE_URL =
  import.meta.env.VITE_API_BASE_URL || "http://localhost:3000";

export const API_ENDPOINTS = {
  BASE_URL: API_BASE_URL,
  PROMPT: `${API_BASE_URL}/chat/prompt`,
  CHAT_HISTORY: `${API_BASE_URL}/chat/history`,
  ORCHESTRATION_PLAN: `${API_BASE_URL}/chat/orchestration-plan`,
  ALL_CHAT_HISTORY: `${API_BASE_URL}/chat/all-history`,
  KNOWLEDGE_UPLOAD: `${API_BASE_URL}/knowledge/upload`,
  KNOWLEDGE_STATUS: `${API_BASE_URL}/knowledge/status`,
  KNOWLEDGE_SEARCH: `${API_BASE_URL}/knowledge/search`,
  MODELS: `${API_BASE_URL}/models`,
  MODELS_SWITCH: `${API_BASE_URL}/models/switch`,
  MODELS_APIKEY: `${API_BASE_URL}/models/apikey`,
  MODELS_PROBE: `${API_BASE_URL}/models/probe`,
  AUTH_REGISTER: `${API_BASE_URL}/auth/register`,
  AUTH_LOGIN: `${API_BASE_URL}/auth/login`,
  AUTH_PROFILE: `${API_BASE_URL}/auth/profile`,
  AUTH_VERIFY: `${API_BASE_URL}/auth/verify`,
  AUTH_CHANGE_PASSWORD: `${API_BASE_URL}/auth/password`,
  AUTH_RESET_PASSWORD: `${API_BASE_URL}/auth/reset-password`,
  AUTH_AVATAR: `${API_BASE_URL}/auth/avatar`,
  DOCUMENTS: `${API_BASE_URL}/documents`,
  MINERU_CONFIG: `${API_BASE_URL}/documents/mineru-config`,
  // 表格规则单条操作（更新/删除，后端路由无 documents 前缀）
  TABLE_RULES: `${API_BASE_URL}/table-rules`,
  KNOWLEDGE_SOURCES: `${API_BASE_URL}/knowledge-sources`,
  // 功能开关全局默认（服务端 runtime-config，AI 工具可改，未自定义设备跟随）
  SETTINGS_FEATURES: `${API_BASE_URL}/settings/features`,
  // 聊天直传解析上限（服务端 runtime-config，设置界面可调）
  SETTINGS_UPLOAD_EXTRACT: `${API_BASE_URL}/settings/upload-extract`,
  CACHE_STATS: `${API_BASE_URL}/cache/stats`,
  CACHE_CONFIG: `${API_BASE_URL}/cache/config`,
  CACHE_CLEAR: `${API_BASE_URL}/cache/clear`,
  RATE_LIMITER_STATUS: `${API_BASE_URL}/rate-limiter/status`,
  RATE_LIMITER_CONFIG: `${API_BASE_URL}/rate-limiter/config`,
  SPEECH_TRANSCRIBE: `${API_BASE_URL}/speech/transcribe`,
  // 嵌入模型双模式（本地 Ollama / 云端）配置与切换
  EMBEDDING_CONFIG: `${API_BASE_URL}/embedding/config`,
  EMBEDDING_TEST: `${API_BASE_URL}/embedding/test`,
  EMBEDDING_SWITCH: `${API_BASE_URL}/embedding/switch`,
  EMBEDDING_REBUILD: `${API_BASE_URL}/embedding/rebuild`,
  EMBEDDING_REBUILD_STATUS: `${API_BASE_URL}/embedding/rebuild/status`,
  // KG 知识图谱查询 + 人工提取触发（档位3 可视化面板）
  KG_GRAPH: `${API_BASE_URL}/api/kg/graph`,
  KG_STATS: `${API_BASE_URL}/api/kg/stats`,
  // 抽取已从自动调度改为人工触发：全量入队 / 单篇入队（单篇需再拼 `/${documentId}`）
  KG_EXTRACT_ALL: `${API_BASE_URL}/api/kg/extract/all`,
  KG_EXTRACT_DOCUMENT: `${API_BASE_URL}/api/kg/extract/document`,
  // 磁盘空间 AI 洞察（桌面端磁盘分析窗口：单块解释/整体报告/追问）
  DISK_INTERPRET: `${API_BASE_URL}/api/disk/interpret`,
  DISK_REPORT: `${API_BASE_URL}/api/disk/report`,
  DISK_FOLLOWUP: `${API_BASE_URL}/api/disk/followup`,
  // 目录对话：SSE 长连接（带客户端工具）+ 工具结果回传
  DISK_CHAT: `${API_BASE_URL}/api/disk/chat`,
  DISK_TOOL_RESULT: `${API_BASE_URL}/api/disk/tool-result`,
  // 报告交付任务：提交扫描摘要 → 后端生成报告/PDF 并发送（状态轮询）
  DISK_DELIVERY_TASKS: `${API_BASE_URL}/api/disk/delivery-tasks`,
} as const;

export const MAX_HISTORY_ITEMS = 10;

export const DEFAULT_MESSAGE = {
  id: "1",
  content: "你好！我是以太忆核，有什么可以帮助你的吗？",
  role: "assistant" as const,
  timestamp: new Date(),
};

export const ERROR_MESSAGE = "抱歉，发生了错误，请稍后重试。";

/** 默认用户头像 URL */
export const DEFAULT_USER_AVATAR_URL =
  import.meta.env.VITE_USER_AVATAR_URL ||
  "https://neeko-copilot.bytedance.net/api/text2image?prompt=user%20avatar&size=512x512";

/** 默认 AI 助手头像 URL */
export const DEFAULT_AI_AVATAR_URL =
  import.meta.env.VITE_AI_AVATAR_URL ||
  "https://neeko-copilot.bytedance.net/api/text2image?prompt=AI%20assistant%20avatar&size=512x512";
