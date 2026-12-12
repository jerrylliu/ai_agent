import React, { useEffect, useState } from "react";
import {
  X,
  CheckCircle,
  Cpu,
  Cloud,
  Key,
  Settings,
  ChevronRight,
  ChevronLeft,
  Radar,
} from "lucide-react";

interface Model {
  id: string;
  name: string;
  provider: string;
  description: string;
}

interface ModelPanelProps {
  showModelPanel: boolean;
  onToggleModelPanel: () => void;
  currentModelId: string;
  availableModels: Model[];
  hasDeepseekApiKey: boolean;
  hasZhipuApiKey: boolean;
  onSwitchModel: (
    modelId: string,
  ) => Promise<{ success: boolean; message: string }>;
  onOpenApiKeyDialog: (provider: "deepseek" | "zhipu") => void;
  onProbeCapabilities: () => Promise<{ success: boolean; message: string }>;
  onAlert: (message: string) => void;
  /** 移动端保持原贴边按钮 + 滑出面板；桌面端使用浮岛窄轨 + 自动收起 */
  isMobile: boolean;
}

/** 桌面端窄轨布局常量：与左侧 IconRail 的热区/收起阈值对称 */
/** 左/右缘热区宽度：鼠标靠近窗口边缘该距离内时唤出触发器 */
const EDGE_HOTSPOT = 16;
/** 触发器收起阈值：鼠标距右缘超过该距离且面板未展开时收起（窄轨 68px + 热区 16px） */
const COLLAPSE_THRESHOLD = 84;

const ModelPanel: React.FC<ModelPanelProps> = ({
  showModelPanel,
  onToggleModelPanel,
  currentModelId,
  availableModels,
  hasDeepseekApiKey,
  hasZhipuApiKey,
  onSwitchModel,
  onOpenApiKeyDialog,
  onProbeCapabilities,
  onAlert,
  isMobile,
}) => {
  const [probing, setProbing] = useState(false);

  // ==================== 桌面端窄轨自动收起 ====================
  // 默认展开（首次进入可见）；鼠标离开右缘区域后向右滑出隐藏，
  // 靠近窗口右边缘热区时重新出现。面板展开期间强制保持可见。
  const [railVisible, setRailVisible] = useState(true);
  const keepVisible = showModelPanel;

  useEffect(() => {
    if (isMobile) return;
    const onMouseMove = (e: MouseEvent) => {
      const fromRight = window.innerWidth - e.clientX;
      if (fromRight <= EDGE_HOTSPOT) {
        // 鼠标靠近右缘：唤出触发器
        setRailVisible(true);
      } else if (!keepVisible && fromRight > COLLAPSE_THRESHOLD) {
        // 鼠标超出触发器区域且面板未展开：收起
        setRailVisible(false);
      }
    };
    window.addEventListener("mousemove", onMouseMove);
    return () => window.removeEventListener("mousemove", onMouseMove);
  }, [keepVisible, isMobile]);

  // ==================== 面板内容（移动端外壳 / 桌面端浮岛共用） ====================
  const renderPanelContent = () => (
    <>
      {/* 面板头部 */}
      <div className="px-4 py-3 border-b border-gray-200 dark:border-slate-600 flex items-center justify-between">
        <div className="flex items-center space-x-2">
          <Settings className="h-4 w-4 text-gray-600 dark:text-gray-300" />
          <h3 className="text-sm font-semibold text-gray-900 dark:text-white">
            模型设置
          </h3>
        </div>
        <button
          className="p-1 rounded hover:bg-gray-100 dark:hover:bg-slate-700 transition-colors"
          onClick={() => onToggleModelPanel()}
        >
          <X className="h-3.5 w-3.5 text-gray-400" />
        </button>
      </div>

      {/* 当前模型信息卡片 */}
      <div className="px-4 py-3 border-b border-gray-100 dark:border-slate-600 bg-blue-50/50 dark:bg-blue-900/20">
        <p className="text-xs text-gray-500 dark:text-gray-300 mb-1 cyberpunk-model-current-label">
          当前模型
        </p>
        <div className="flex items-center space-x-2">
          {currentModelId.startsWith("ollama") ? (
            <Cpu className="h-4 w-4 text-blue-600 dark:text-blue-400 flex-shrink-0 cyberpunk-model-current-icon" />
          ) : (
            <Cloud className="h-4 w-4 text-blue-600 dark:text-blue-400 flex-shrink-0 cyberpunk-model-current-icon" />
          )}
          <span className="text-sm font-medium text-gray-900 dark:text-white truncate cyberpunk-model-current-name">
            {availableModels.find((m) => m.id === currentModelId)?.name ||
              currentModelId}
          </span>
        </div>
      </div>

      {/* 模型列表滚动区域（min-h-0：允许 flex 子项收缩，内容超高时内部滚动而不是把底部 footer 顶出面板） */}
      <div className="flex-1 min-h-0 overflow-y-auto">
        {/* 本地模型列表（Ollama） */}
        {availableModels.filter((m) => m.provider === "ollama").length > 0 && (
          <div className="px-3 py-2">
            <p className="text-xs font-medium text-gray-400 dark:text-gray-400 px-1 mb-1 flex items-center cyberpunk-model-group-label">
              <Cpu className="h-3 w-3 mr-1" /> 本地模型
            </p>
            {availableModels
              .filter((m) => m.provider === "ollama")
              .map((model) => (
                <button
                  key={model.id}
                  className={`w-full px-3 py-2.5 text-left rounded-lg mb-1 transition-colors ${
                    currentModelId === model.id
                      ? "bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-800"
                      : "hover:bg-gray-50 dark:hover:bg-slate-700 border border-transparent"
                  }`}
                  onClick={async () => {
                    const result = await onSwitchModel(model.id);
                    if (!result.success) {
                      onAlert(result.message);
                    }
                  }}
                >
                  <div className="flex items-center justify-between">
                    <p className="text-sm text-gray-900 dark:text-white cyberpunk-model-item-name">
                      {model.name}
                    </p>
                    {currentModelId === model.id && (
                      <CheckCircle className="h-4 w-4 text-blue-500 flex-shrink-0 cyberpunk-model-item-check" />
                    )}
                  </div>
                  <p className="text-xs text-gray-500 dark:text-gray-300 mt-0.5 cyberpunk-model-item-desc">
                    {model.description}
                  </p>
                </button>
              ))}
          </div>
        )}

        {/* DeepSeek 线上模型列表 */}
        {availableModels.filter((m) => m.provider === "deepseek").length >
          0 && (
          <div className="px-3 py-2 border-t border-gray-100 dark:border-slate-600">
            <p className="text-xs font-medium text-gray-400 dark:text-gray-400 px-1 mb-1 flex items-center cyberpunk-model-group-label">
              <Cloud className="h-3 w-3 mr-1" /> DeepSeek 线上模型
            </p>
            {availableModels
              .filter((m) => m.provider === "deepseek")
              .map((model) => (
                <button
                  key={model.id}
                  className={`w-full px-3 py-2.5 text-left rounded-lg mb-1 transition-colors ${
                    currentModelId === model.id
                      ? "bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-800"
                      : "hover:bg-gray-50 dark:hover:bg-slate-700 border border-transparent"
                  }`}
                  onClick={async () => {
                    if (!hasDeepseekApiKey) {
                      onOpenApiKeyDialog("deepseek");
                      return;
                    }
                    const result = await onSwitchModel(model.id);
                    if (!result.success) {
                      onAlert(result.message);
                    }
                  }}
                >
                  <div className="flex items-center justify-between">
                    <p className="text-sm text-gray-900 dark:text-white flex items-center cyberpunk-model-item-name">
                      {model.name}
                      {!hasDeepseekApiKey && (
                        <Key className="h-3 w-3 ml-1 text-yellow-500" />
                      )}
                    </p>
                    {currentModelId === model.id && (
                      <CheckCircle className="h-4 w-4 text-blue-500 flex-shrink-0 cyberpunk-model-item-check" />
                    )}
                  </div>
                  <p className="text-xs text-gray-500 dark:text-gray-300 mt-0.5 cyberpunk-model-item-desc">
                    {model.description}
                  </p>
                </button>
              ))}
          </div>
        )}

        {/* 智谱线上模型列表 */}
        {availableModels.filter((m) => m.provider === "zhipu").length > 0 && (
          <div className="px-3 py-2 border-t border-gray-100 dark:border-slate-600">
            <p className="text-xs font-medium text-gray-400 dark:text-gray-400 px-1 mb-1 flex items-center cyberpunk-model-group-label">
              <Cloud className="h-3 w-3 mr-1" /> 智谱线上模型
            </p>
            {availableModels
              .filter((m) => m.provider === "zhipu")
              .map((model) => (
                <button
                  key={model.id}
                  className={`w-full px-3 py-2.5 text-left rounded-lg mb-1 transition-colors ${
                    currentModelId === model.id
                      ? "bg-blue-50 dark:bg-blue-900/30 border border-blue-200 dark:border-blue-800"
                      : "hover:bg-gray-50 dark:hover:bg-slate-700 border border-transparent"
                  }`}
                  onClick={async () => {
                    if (!hasZhipuApiKey) {
                      onOpenApiKeyDialog("zhipu");
                      return;
                    }
                    const result = await onSwitchModel(model.id);
                    if (!result.success) {
                      onAlert(result.message);
                    }
                  }}
                >
                  <div className="flex items-center justify-between">
                    <p className="text-sm text-gray-900 dark:text-white flex items-center cyberpunk-model-item-name">
                      {model.name}
                      {!hasZhipuApiKey && (
                        <Key className="h-3 w-3 ml-1 text-yellow-500" />
                      )}
                    </p>
                    {currentModelId === model.id && (
                      <CheckCircle className="h-4 w-4 text-blue-500 flex-shrink-0 cyberpunk-model-item-check" />
                    )}
                  </div>
                  <p className="text-xs text-gray-500 dark:text-gray-300 mt-0.5 cyberpunk-model-item-desc">
                    {model.description}
                  </p>
                </button>
              ))}
          </div>
        )}
      </div>

      {/* API Key配置入口 */}
      {(!hasDeepseekApiKey || !hasZhipuApiKey) && (
        <div className="px-3 py-2 border-t border-gray-100 dark:border-slate-600">
          {!hasDeepseekApiKey && (
            <button
              className="w-full px-3 py-2 text-left text-sm text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded-lg flex items-center transition-colors cyberpunk-model-apikey-btn"
              onClick={() => onOpenApiKeyDialog("deepseek")}
            >
              <Key className="h-4 w-4 mr-2" />
              配置 DeepSeek API Key
            </button>
          )}
          {!hasZhipuApiKey && (
            <button
              className="w-full px-3 py-2 text-left text-sm text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded-lg flex items-center transition-colors cyberpunk-model-apikey-btn"
              onClick={() => onOpenApiKeyDialog("zhipu")}
            >
              <Key className="h-4 w-4 mr-2" />
              配置智谱 API Key
            </button>
          )}
        </div>
      )}

      {/* 模型能力探测 */}
      <div className="px-3 py-2 border-t border-gray-100 dark:border-slate-600">
        <button
          className="w-full px-3 py-2 text-left text-sm text-blue-600 dark:text-blue-400 hover:bg-blue-50 dark:hover:bg-blue-900/30 rounded-lg flex items-center transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
          disabled={probing}
          onClick={async () => {
            setProbing(true);
            const result = await onProbeCapabilities();
            setProbing(false);
            onAlert(result.message);
          }}
        >
          <Radar className="h-4 w-4 mr-2" />
          {probing ? "探测中..." : "探测模型能力"}
        </button>
      </div>
    </>
  );

  // ==================== 移动端：原实现（贴边按钮 + 通顶滑出面板），保持不动 ====================
  if (isMobile) {
    return (
      <div className="absolute right-0 top-0 h-full z-20">
        {/* 右侧面板展开/收起按钮 */}
        <button
          className="absolute left-0 top-1/2 -translate-y-1/2 -translate-x-full z-20 w-7 h-14 flex items-center justify-center bg-card border border-r-0 border-gray-200 dark:border-slate-600 rounded-l-lg cursor-pointer hover:bg-gray-50 dark:hover:bg-slate-700 transition-colors shadow-sm"
          onClick={onToggleModelPanel}
          title={showModelPanel ? "收起面板" : "展开模型设置"}
        >
          {showModelPanel ? (
            <ChevronRight className="h-4 w-4 text-gray-500 dark:text-gray-300" />
          ) : (
            <ChevronLeft className="h-4 w-4 text-gray-500 dark:text-gray-300" />
          )}
        </button>

        {/* 模型面板主体：bg-card 为移动端实底兜底；桌面端磨砂类 !important 压过它 */}
        <div
          className={`h-full bg-card cyberpunk-frosted-panel border-l border-gray-200 dark:border-slate-600 transition-all duration-300 ease-in-out overflow-hidden shadow-lg cyberpunk-border-glow ${
            showModelPanel ? "w-64" : "w-0"
          }`}
        >
          {/* env(safe-area-inset-*)：沉浸式下面板背景全屏延伸，内容用安全区间距避让系统栏 */}
          {/* pr-[var(--safe-right)]：平板横屏时系统导航栏在右侧，面板紧贴右边缘会被压住 */}
          <div className="w-64 h-full flex flex-col pt-[var(--safe-top)] pb-[calc(var(--safe-bottom)+var(--safe-keyboard))] pr-[var(--safe-right)]">
            {renderPanelContent()}
          </div>
        </div>
      </div>
    );
  }

  // ==================== 桌面端：浮岛窄轨（与左侧 IconRail 观感一致） ====================
  return (
    <>
      {/* 右缘窄轨触发器：右缘 12px 边距的悬浮小卡片，鼠标靠近右缘出现、离开收起。
          根容器 pointer-events-none：不拦截聊天区右缘点击；
          触发器自身 pointer-events-auto 恢复命中。
          relative z-50：压过展开面板（z-40），面板展开时仍可点击收起。
          注意：唤出检测完全依赖上方 window mousemove 监听（EDGE_HOTSPOT 同为 16px），
          不能用全高热区 div 实现——那会覆盖聊天区滚动条（thumb 轨道恰在右缘 6~17px），
          pointer-events-auto 吞掉 mousedown 后滚动条无法拖动（2026-12-12 用户实测），
          滚轮落在右缘 16px 内也会因祖先链无可滚动容器而失效 */}
      <div className="absolute inset-y-0 right-0 z-50 w-[68px] pointer-events-none">
        {/* 收起时向右滑出窗口（130% 略超出确保阴影也不可见） */}
        <div
          className={`absolute right-3 top-1/2 -translate-y-1/2 pointer-events-auto transition-transform duration-300 ease-out ${
            railVisible ? "translate-x-0" : "translate-x-[130%]"
          }`}
        >
          <button
            className="flex items-center justify-center w-10 h-14 rounded-2xl bg-card cyberpunk-frosted border border-gray-200 dark:border-slate-600/60 shadow-lg cyberpunk-border-glow hover:bg-gray-50 dark:hover:bg-slate-700 transition-colors"
            onClick={onToggleModelPanel}
            title={showModelPanel ? "收起面板" : "展开模型设置"}
            aria-label={showModelPanel ? "收起面板" : "展开模型设置"}
          >
            {showModelPanel ? (
              <ChevronRight className="h-4 w-4 text-gray-500 dark:text-gray-300" />
            ) : (
              <ChevronLeft className="h-4 w-4 text-gray-500 dark:text-gray-300" />
            )}
          </button>
        </div>
      </div>

      {/* 展开面板：右侧浮岛卡片（与左侧浮出面板对称），条件渲染 + 滑入过渡 */}
      {showModelPanel && (
        <div className="absolute inset-y-3 right-[68px] z-40 w-64 flex flex-col cyberpunk-frosted-panel rounded-2xl border border-gray-200/60 dark:border-slate-600/60 shadow-xl overflow-hidden cyberpunk-border-glow animate-in slide-in-from-right-4 fade-in duration-200">
          {renderPanelContent()}
        </div>
      )}
    </>
  );
};

export default ModelPanel;
