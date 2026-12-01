import React, { useEffect, useState, useCallback, useRef } from 'react';
import { X, Moon, Sun, Zap, Brain, FileText, MessageSquare, Database, Gauge, Trash2, RefreshCw, PenLine, Cpu, Upload, HardDrive } from 'lucide-react';
import { Button } from '../ui/button';
import { Switch } from '../ui/switch';
import { Input } from '../ui/input';
import type { ThemeMode } from '../../hooks/useTheme';

import type { AppSettings } from '../../stores/settings-store';
import { useSettingsStore } from '../../stores/settings-store';
import {
  useDataPersonStore,
} from '../../stores/data-person-store';
import type { UseUpdateCheckResult } from '../../hooks/useUpdateCheck';
import { isMobileViewport } from '../../lib/window';
import {
  getCacheConfig,
  updateCacheConfig,
  getCacheStats,
  clearCache,
  getRateLimiterConfig,
  updateRateLimiterConfig,
  getRateLimiterStatus,
  getEmbeddingConfig,
  testEmbeddingConfig,
  saveEmbeddingConfig,
  toggleLocalEmbedding,
  rebuildEmbeddingIndex,
  getRebuildProgress,
  getMineruConfig,
  updateMineruConfig,
  fetchFeatureDefaults,
  fetchUploadExtractSettings,
  updateUploadExtractSettings,
} from '../../lib/api';
import type {
  CacheConfig,
  CacheStats,
  RateLimiterConfig,
  RateLimiterStatus,
  EmbeddingConfigResponse,
  EmbeddingMode,
  CloudEmbeddingProvider,
  SaveEmbeddingConfigPayload,
  ReindexProgress,
  MineruConfigResponse,
  FeatureDefaults,
  UploadExtractSettings,
} from '../../lib/api';

interface SettingsDialogProps {
  open: boolean;
  onClose: () => void;
  theme: ThemeMode;
  onThemeChange: (theme: ThemeMode) => void;
  settings: AppSettings;
  onSettingsChange: (settings: AppSettings) => void;
  /** 版本更新检测（由 ChatAgent 持有的同一实例传入，弹窗状态全局唯一） */
  updateCheck: UseUpdateCheckResult;
}

// 根据进度快照生成重建结束后的提示文案：源文件丢失需要单独强调，
// 否则用户会误以为是 ChromaDB / 嵌入服务的问题而排查错误方向。
// 定义为模块级函数，避免每次渲染新建引用污染 useCallback 依赖导致轮询重启
const buildReindexDoneStatus = (progress: ReindexProgress): { ok: boolean; text: string } => {
  if (progress.failed === 0) {
    return { ok: true, text: `重建完成：成功 ${progress.done} 个文档` };
  }
  const lost = progress.errors.filter((e) => e.reason === 'source-unavailable').length;
  const base = `重建完成：成功 ${progress.done} 个，失败 ${progress.failed} 个`;
  if (lost > 0) {
    return { ok: false, text: `${base}（其中 ${lost} 个因源文件丢失无法重建，需删除后重新上传）` };
  }
  return { ok: false, text: base };
};

// 跳转工信部备案系统：Tauri 环境用系统浏览器打开，浏览器环境新开标签页
const openBeianSite = async (): Promise<void> => {
  const url = 'https://beian.miit.gov.cn/';
  try {
    const { openUrl } = await import('@tauri-apps/plugin-opener');
    await openUrl(url);
  } catch {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
};

// ==================== 背景动画（数据人方块面板） ====================

/** 滑杆配置：key / 标签 / 说明 / 取值区间 / 步长 / 值显示格式 */
const DATA_PERSON_SLIDERS: {
  key: 'waveSpeedBase' | 'bobAmp' | 'depthAmp' | 'crossAmp';
  label: string;
  desc: string;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
}[] = [
  {
    key: 'waveSpeedBase',
    label: '浮动频率',
    desc: '每个块上下浮动的快慢（0.1 ≈ 63 秒一个来回，5 ≈ 1.3 秒）',
    min: 0.1,
    max: 5,
    step: 0.1,
    format: (v) => `${v.toFixed(1)} rad/s`,
  },
  {
    key: 'bobAmp',
    label: '上下幅度',
    desc: '块整体垂直升降的距离——肉眼可见的主体运动（0 = 上下静止）',
    min: 0,
    max: 2,
    step: 0.05,
    format: (v) => (v === 0 ? '静止' : `±${v.toFixed(2)}`),
  },
  {
    key: 'depthAmp',
    label: '深度幅度',
    desc: '矩形块前后伸缩（屏幕上变化细微的次级动效，0 = 静止）',
    min: 0,
    max: 2,
    step: 0.05,
    format: (v) => (v === 0 ? '静止' : `${v.toFixed(2)}×`),
  },
  {
    key: 'crossAmp',
    label: '缩放幅度',
    desc: '矩形块变大变小的次级动效（0 = 截面不变）',
    min: 0,
    max: 1.3,
    step: 0.05,
    format: (v) => (v === 0 ? '不变' : `${v.toFixed(2)}×`),
  },
];

/** 故障效果滑杆配置（glitchEnabled 开关单独渲染） */
const GLITCH_SLIDERS: {
  key: 'glitchMinInterval' | 'glitchMaxInterval' | 'glitchRatio' | 'glitchShift';
  label: string;
  desc: string;
  min: number;
  max: number;
  step: number;
  format: (v: number) => string;
}[] = [
  {
    key: 'glitchMinInterval',
    label: '触发间隔下限',
    desc: '两次故障之间的最小间隔（秒）',
    min: 0.2,
    max: 30,
    step: 0.1,
    format: (v) => `${v.toFixed(1)} 秒`,
  },
  {
    key: 'glitchMaxInterval',
    label: '触发间隔上限',
    desc: '两次故障之间的最大间隔（秒，需 ≥ 下限）',
    min: 0.5,
    max: 60,
    step: 0.1,
    format: (v) => `${v.toFixed(1)} 秒`,
  },
  {
    key: 'glitchRatio',
    label: '参与比例',
    desc: '每次故障抽动多少比例的块（0.05 = 5%）',
    min: 0.01,
    max: 0.5,
    step: 0.01,
    format: (v) => `${Math.round(v * 100)}%`,
  },
  {
    key: 'glitchShift',
    label: '跳动幅度',
    desc: '被选中块瞬间横向跳开的距离',
    min: 0.05,
    max: 1,
    step: 0.01,
    format: (v) => v.toFixed(2),
  },
];

/** 背景动画调节区块：滑杆拖动即时生效（渲染循环每帧读取 store） */
function DataPersonAnimSection() {
  const anim = useDataPersonStore();

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-2">
          <Gauge className="h-4 w-4 text-muted-foreground" />
          <div>
            <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">3D 方块背景</h3>
            <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
              关闭后恢复普通深色背景（设置自动保存）
            </p>
          </div>
        </div>
        <Switch
          checked={anim.backgroundEnabled}
          onCheckedChange={(v) => useDataPersonStore.getState().updateAnim('backgroundEnabled', v)}
        />
      </div>

      {anim.backgroundEnabled && (
        <>
          <div className="flex items-center justify-end">
            <Button
              variant="outline"
              size="sm"
              onClick={() => useDataPersonStore.getState().resetAnim()}
            >
              <RefreshCw className="h-3.5 w-3.5 mr-1" />
              重置参数
            </Button>
          </div>

          {DATA_PERSON_SLIDERS.map(({ key, label, desc, min, max, step, format }) => (
            <div key={key} className="space-y-1.5">
              <div className="flex items-center justify-between">
                <p className="text-sm text-foreground cyberpunk-ms-text">{label}</p>
                <span className="text-xs tabular-nums text-muted-foreground cyberpunk-ms-subtext">
                  {format(anim[key])}
                </span>
              </div>
              <input
                type="range"
                min={min}
                max={max}
                step={step}
                value={anim[key]}
                onChange={(e) =>
                  useDataPersonStore.getState().updateAnim(key, Number(e.target.value))
                }
                className="w-full h-1.5 cursor-pointer appearance-none rounded-full bg-muted accent-primary"
                aria-label={label}
              />
              <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">{desc}</p>
            </div>
          ))}

          {/* 思考强光：大模型思考时面板发光的颜色/强度（用户自调） */}
          <div className="flex items-center justify-between pt-2">
            <div>
              <p className="text-sm text-foreground cyberpunk-ms-text">思考强光颜色</p>
              <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
                智能体思考时面板发出的光色（默认 #ff5247）
              </p>
            </div>
            <input
              type="color"
              value={anim.thinkGlowColor}
              onChange={(e) =>
                useDataPersonStore.getState().updateAnim('thinkGlowColor', e.target.value)
              }
              className="h-7 w-10 cursor-pointer rounded border border-border bg-transparent p-0.5"
              aria-label="思考强光颜色"
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex items-center justify-between">
              <p className="text-sm text-foreground cyberpunk-ms-text">思考强光强度</p>
              <span className="text-xs tabular-nums text-muted-foreground cyberpunk-ms-subtext">
                {anim.thinkGlowStrength === 0 ? '关闭' : `${anim.thinkGlowStrength.toFixed(2)}×`}
              </span>
            </div>
            <input
              type="range"
              min={0}
              max={3}
              step={0.05}
              value={anim.thinkGlowStrength}
              onChange={(e) =>
                useDataPersonStore.getState().updateAnim('thinkGlowStrength', Number(e.target.value))
              }
              className="w-full h-1.5 cursor-pointer appearance-none rounded-full bg-muted accent-primary"
              aria-label="思考强光强度"
            />
            <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
              思考时面板发光的亮度倍率（0 = 不额外发光，1 = 默认）
            </p>
          </div>

          {/* 故障效果（glitch）：开关 + 参数滑杆 */}
          <div className="flex items-center justify-between pt-2">
            <div>
              <p className="text-sm text-foreground cyberpunk-ms-text">故障效果</p>
              <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
                随机块瞬间跳位变青蓝的赛博故障点缀
              </p>
            </div>
            <Switch
              checked={anim.glitchEnabled}
              onCheckedChange={(v) => useDataPersonStore.getState().updateAnim('glitchEnabled', v)}
            />
          </div>

          {anim.glitchEnabled &&
            GLITCH_SLIDERS.map(({ key, label, desc, min, max, step, format }) => (
              <div key={key} className="space-y-1.5">
                <div className="flex items-center justify-between">
                  <p className="text-sm text-foreground cyberpunk-ms-text">{label}</p>
                  <span className="text-xs tabular-nums text-muted-foreground cyberpunk-ms-subtext">
                    {format(anim[key])}
                  </span>
                </div>
                <input
                  type="range"
                  min={min}
                  max={max}
                  step={step}
                  value={anim[key]}
                  onChange={(e) =>
                    useDataPersonStore.getState().updateAnim(key, Number(e.target.value))
                  }
                  className="w-full h-1.5 cursor-pointer appearance-none rounded-full bg-muted accent-primary"
                  aria-label={label}
                />
                <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">{desc}</p>
              </div>
            ))}
        </>
      )}
    </div>
  );
}

// ==================== 聊天直传解析上限（功能 6） ====================

/**
 * 预设档位（value 为字符串便于与档位选择状态比较；'custom' 表示走自定义输入框）
 * 区间与后端 UploadExtractConfigUpdateSchema 对齐：0 ~ 2000 万整数，0 表示不人为限制
 */
const UPLOAD_EXTRACT_PRESETS: { value: string; label: string }[] = [
  { value: '50000', label: '5 万字' },
  { value: '200000', label: '20 万字' },
  { value: '500000', label: '50 万字' },
  { value: '0', label: '不限制' },
  { value: 'custom', label: '自定义' },
];

// ==================== 缓存 / 限流配置的输入校验 ====================

/**
 * 各数值字段的合法区间
 *
 * 与后端 CacheConfigUpdateSchema / RateLimiterConfigUpdateSchema 对齐，
 * 且比后端上界更严：本地校验通过就一定不会被后端 400 拒绝。
 */
const NUMERIC_FIELD_RULES: Record<string, { label: string; min: number; max: number }> = {
  maxEntries: { label: '最大条目数', min: 10, max: 1000 },
  maxItemSizeKB: { label: '单条大小上限', min: 10, max: 1024 },
  defaultTTLMinutes: { label: '过期时间', min: 1, max: 60 },
  maxTotalSizeMB: { label: '总字节预算', min: 8, max: 1024 },
  fastPoolMax: { label: '快速池并发数', min: 1, max: 50 },
  streamingPoolMax: { label: '流式池并发数', min: 1, max: 20 },
  tokenWaitTimeout: { label: '令牌等待超时', min: 1000, max: 60000 },
  queueWaitTimeout: { label: '排队等待超时', min: 1000, max: 600000 },
};

/**
 * 提交前本地预校验，返回第一条错误文案（全部合法时返回 null）
 *
 * 必须显式判 Number.isFinite / 整数：输入框被清空时 `Number('') === 0`，
 * 会伪装成合法数字提交上去，后端整单拒绝，用户只看到笼统的「校验失败」，
 * 定位不到是哪个字段的问题。
 */
const validateNumericFields = (edited: Record<string, number | undefined>): string | null => {
  for (const [key, value] of Object.entries(edited)) {
    if (value === undefined) continue;
    const rule = NUMERIC_FIELD_RULES[key];
    if (!rule) continue;
    if (!Number.isFinite(value)) return `${rule.label}必须是数字`;
    if (!Number.isInteger(value)) return `${rule.label}必须是整数`;
    if (value < rule.min || value > rule.max) {
      return `${rule.label}需在 ${rule.min} ~ ${rule.max} 之间`;
    }
  }
  return null;
};

const SettingsDialog: React.FC<SettingsDialogProps> = ({
  open,
  onClose,
  theme,
  onThemeChange,
  settings,
  onSettingsChange,
  updateCheck,
}) => {
  // 缓存配置状态
  const [cacheConfig, setCacheConfig] = useState<CacheConfig | null>(null);
  const [cacheStats, setCacheStats] = useState<CacheStats | null>(null);
  const [cacheLoading, setCacheLoading] = useState(false);

  // 限流配置状态
  const [rateLimiterConfig, setRateLimiterConfig] = useState<RateLimiterConfig | null>(null);
  const [rateLimiterStatus, setRateLimiterStatus] = useState<RateLimiterStatus | null>(null);
  const [rateLimiterLoading, setRateLimiterLoading] = useState(false);

  // 编辑中的缓存配置（本地暂存）
  const [editCache, setEditCache] = useState<Partial<CacheConfig>>({});
  // 编辑中的限流配置（本地暂存）
  const [editRateLimiter, setEditRateLimiter] = useState<Partial<RateLimiterConfig>>({});
  // 缓存 / 限流区块的局部提示条：加载失败、校验不通过、保存失败都在这里显式反馈，
  // 不再静默吞掉——否则用户以为保存成功了，实际后端根本没接受
  const [cacheNotice, setCacheNotice] = useState<{ ok: boolean; text: string } | null>(null);
  const [rateLimiterNotice, setRateLimiterNotice] = useState<{ ok: boolean; text: string } | null>(
    null,
  );

  // 知识库嵌入配置状态（本地优先总开关 + 云端兜底）
  const [embeddingCfg, setEmbeddingCfg] = useState<EmbeddingConfigResponse['config'] | null>(null);
  const [embeddingSwitching, setEmbeddingSwitching] = useState(false);
  const [embeddingTesting, setEmbeddingTesting] = useState<EmbeddingMode | null>(null);
  const [embeddingSaving, setEmbeddingSaving] = useState(false);
  const [embeddingRebuilding, setEmbeddingRebuilding] = useState(false);
  const [embeddingStatus, setEmbeddingStatus] = useState<{ ok: boolean; text: string } | null>(null);
  // 全量重建进度快照（后台执行，前端轮询更新）
  const [reindexProgress, setReindexProgress] = useState<ReindexProgress | null>(null);
  // 进度轮询定时器句柄（组件卸载 / 面板关闭时清理）
  const reindexPollRef = useRef<ReturnType<typeof setInterval> | null>(null);

  // 编辑中的嵌入配置字段（本地暂存，保存时提交）
  const [editOllama, setEditOllama] = useState({ baseUrl: '', model: '' });
  const [editCloud, setEditCloud] = useState({
    provider: 'siliconflow' as CloudEmbeddingProvider,
    baseUrl: '',
    model: '',
    apiKey: '',
  });

  // MinerU PDF 解析配置状态（Token 运行时可配，改配置无需改服务器 .env）
  const [mineruCfg, setMineruCfg] = useState<MineruConfigResponse | null>(null);
  // Token 输入框明文（后端不回显已存 Token，留空 = 保持不变）
  const [mineruToken, setMineruToken] = useState('');
  const [mineruModelVersion, setMineruModelVersion] = useState('vlm');
  const [mineruSaving, setMineruSaving] = useState(false);
  const [mineruNotice, setMineruNotice] = useState<{ ok: boolean; text: string } | null>(null);

  // 功能开关全局默认（服务端 runtime-config）：用于给未自定义的开关显示"跟随全局默认"
  const [globalDefaults, setGlobalDefaults] = useState<FeatureDefaults | null>(null);
  // 本设备手动改过的功能键（自定义过的开关保持本地值，不显示跟随标记）
  const customizedFeatures = useSettingsStore((s) => s.customizedFeatures);

  // ==================== 聊天直传解析上限（功能 6） ====================
  // 服务端 runtime-config 全局配置：拉取缓存 + 档位编辑状态
  const [uploadExtractCfg, setUploadExtractCfg] = useState<UploadExtractSettings | null>(null);
  const [uploadExtractSaving, setUploadExtractSaving] = useState(false);
  const [uploadExtractNotice, setUploadExtractNotice] = useState<{ ok: boolean; text: string } | null>(null);
  // 档位选择：预设值的字符串形式或 'custom'（自定义时用下方输入框）
  const [uploadExtractPreset, setUploadExtractPreset] = useState('50000');
  const [uploadExtractCustom, setUploadExtractCustom] = useState('');

  // 加载缓存和限流配置
  const loadConfig = useCallback(async () => {
    // 缓存与限流分开加载：一方失败不影响另一方，且失败必须显式告知用户。
    // 静默失败会让输入框回落到前端硬编码的兜底值（200/50/5/32、10/5/10000），
    // 用户误以为这就是当前生效配置，一旦点保存就会把真实配置覆盖掉。
    try {
      const [cc, cs] = await Promise.all([getCacheConfig(), getCacheStats()]);
      setCacheConfig(cc);
      setCacheStats(cs);
      setEditCache({});
      setCacheNotice(null);
    } catch (err) {
      setCacheConfig(null);
      setCacheStats(null);
      setCacheNotice({
        ok: false,
        text: `缓存配置加载失败：${(err as Error).message}（下方显示的是默认值，请勿直接保存）`,
      });
    }

    try {
      const [rc, rs] = await Promise.all([getRateLimiterConfig(), getRateLimiterStatus()]);
      setRateLimiterConfig(rc);
      setRateLimiterStatus(rs);
      setEditRateLimiter({});
      setRateLimiterNotice(null);
    } catch (err) {
      setRateLimiterConfig(null);
      setRateLimiterStatus(null);
      setRateLimiterNotice({
        ok: false,
        text: `限流配置加载失败：${(err as Error).message}（下方显示的是默认值，请勿直接保存）`,
      });
    }

    // 嵌入配置独立加载：失败只影响嵌入区块，不阻塞其他设置项
    try {
      const ec = await getEmbeddingConfig();
      setEmbeddingCfg(ec.config);
      setEditOllama({
        baseUrl: ec.config.ollama.baseUrl,
        model: ec.config.ollama.model,
      });
      // apiKey 不回显（后端不返回密文），留空表示沿用已保存的 Key
      setEditCloud({
        provider: ec.config.cloud.provider,
        baseUrl: ec.config.cloud.baseUrl,
        model: ec.config.cloud.model,
        apiKey: '',
      });
      setEmbeddingStatus(null);
    } catch {
      // 后端未启动或接口异常时保持空态
    }

    // MinerU 配置独立加载：失败只影响该区块，不阻塞其他设置项
    try {
      const mc = await getMineruConfig();
      setMineruCfg(mc);
      setMineruModelVersion(mc.modelVersion || 'vlm');
      // Token 不回显（后端不返回明文），输入框留空表示保持现有 Token
      setMineruToken('');
      setMineruNotice(null);
    } catch (err) {
      setMineruCfg(null);
      setMineruNotice({
        ok: false,
        text: `MinerU 配置加载失败：${(err as Error).message}`,
      });
    }
  }, []);

  useEffect(() => {
    if (open) {
      loadConfig();
    }
  }, [open, loadConfig]);

  // ==================== 全量重建进度轮询 ====================

  // 停止进度轮询并清理定时器
  const stopReindexPolling = useCallback(() => {
    if (reindexPollRef.current) {
      clearInterval(reindexPollRef.current);
      reindexPollRef.current = null;
    }
  }, []);

  // 轮询一次进度：后台完成（running=false）时停止轮询并给出完成/失败提示
  const pollReindexOnce = useCallback(async () => {
    try {
      const { progress } = await getRebuildProgress();
      setReindexProgress(progress);
      if (!progress) return;
      if (progress.running) {
        setEmbeddingRebuilding(true);
        return;
      }
      stopReindexPolling();
      setEmbeddingRebuilding(false);
      setEmbeddingStatus(buildReindexDoneStatus(progress));
    } catch {
      // 轮询失败（后端重启 / 网络抖动）静默跳过，等待下一次轮询
    }
  }, [stopReindexPolling]);

  // 启动进度轮询：立即拉一次，再每 1.5s 轮询，直到后台完成
  const startReindexPolling = useCallback(() => {
    stopReindexPolling();
    void pollReindexOnce();
    reindexPollRef.current = setInterval(() => {
      void pollReindexOnce();
    }, 1500);
  }, [pollReindexOnce, stopReindexPolling]);

  // 面板打开时：若后端仍有重建在进行（上次关闭面板后后台继续跑），恢复轮询；
  // 面板关闭 / 组件卸载时停止轮询，避免定时器泄漏
  useEffect(() => {
    if (!open) {
      stopReindexPolling();
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const { progress } = await getRebuildProgress();
        if (cancelled) return;
        setReindexProgress(progress);
        if (progress?.running) {
          setEmbeddingRebuilding(true);
          startReindexPolling();
        }
      } catch {
        // 后端未启动时静默
      }
    })();
    return () => {
      cancelled = true;
      stopReindexPolling();
    };
  }, [open, startReindexPolling, stopReindexPolling]);

  // 功能开关全局默认：面板打开时拉取一次；面板开着时若 AI/其他端改了全局默认
  // （SSE settings_changed 由 useChat 转发为 window 事件），重新拉取刷新跟随标记
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void fetchFeatureDefaults().then((defaults) => {
      if (!cancelled) setGlobalDefaults(defaults);
    });
    const onSettingsChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ section: 'model' | 'features' }>).detail;
      if (detail?.section === 'features') {
        void fetchFeatureDefaults().then((defaults) => {
          if (!cancelled) setGlobalDefaults(defaults);
        });
      }
    };
    window.addEventListener('jerryai:settings-changed', onSettingsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener('jerryai:settings-changed', onSettingsChanged);
    };
  }, [open]);

  // 聊天直传解析上限（功能 6）：面板打开时拉取一次；面板开着时若本端或其他端改了配置
  // （SSE settings_changed → window 事件），重新拉取并把档位选择对齐到服务端当前值
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    const loadUploadExtract = async () => {
      const cfg = await fetchUploadExtractSettings();
      if (cancelled || !cfg) return;
      setUploadExtractCfg(cfg);
      // 按服务端当前值初始化档位选择（不匹配任何预设时落到自定义并回填数值）
      const matched = UPLOAD_EXTRACT_PRESETS.find((p) => p.value === String(cfg.maxChars));
      if (matched) {
        setUploadExtractPreset(matched.value);
      } else {
        setUploadExtractPreset('custom');
        setUploadExtractCustom(String(cfg.maxChars));
      }
    };
    void loadUploadExtract().catch(() => { /* 后端未启动时静默 */ });
    const onSettingsChanged = (e: Event) => {
      const detail = (e as CustomEvent<{ section: string }>).detail;
      if (detail?.section === 'uploadExtract') {
        void loadUploadExtract().catch(() => { /* 后端未启动时静默 */ });
      }
    };
    window.addEventListener('jerryai:settings-changed', onSettingsChanged);
    return () => {
      cancelled = true;
      window.removeEventListener('jerryai:settings-changed', onSettingsChanged);
    };
  }, [open]);

  // 保存聊天直传解析上限：本地预校验（与后端 zod 区间一致）→ 写服务端 → 同步本地缓存
  const handleSaveUploadExtract = async () => {
    const raw = uploadExtractPreset === 'custom' ? uploadExtractCustom : uploadExtractPreset;
    const value = Number(raw);
    // 输入框被清空时 Number('') === 0，会伪装成"不限制"提交，必须显式判整数与区间
    if (!Number.isFinite(value) || !Number.isInteger(value) || value < 0 || value > 20_000_000) {
      setUploadExtractNotice({ ok: false, text: '请输入 0 ~ 2000 万之间的整数，0 表示不限制' });
      return;
    }
    setUploadExtractSaving(true);
    setUploadExtractNotice(null);
    try {
      const updated = await updateUploadExtractSettings(value);
      setUploadExtractCfg(updated);
      // 同步本地缓存：useChat 发送前预检读这份缓存，保存后必须立即生效
      useSettingsStore.getState().setUploadExtractCache(updated.maxChars, updated.modelWindowChars);
      // 档位选择对齐服务端回读值（自定义值被规范化后可能落到预设档位）
      const matched = UPLOAD_EXTRACT_PRESETS.find((p) => p.value === String(updated.maxChars));
      if (matched) {
        setUploadExtractPreset(matched.value);
      } else {
        setUploadExtractPreset('custom');
        setUploadExtractCustom(String(updated.maxChars));
      }
      setUploadExtractNotice({ ok: true, text: '已保存，所有在线设备将实时同步' });
    } catch (err) {
      setUploadExtractNotice({
        ok: false,
        text: err instanceof Error ? err.message : '保存失败，请稍后重试',
      });
    } finally {
      setUploadExtractSaving(false);
    }
  };

  if (!open) return null;

  const handleSettingChange = (key: keyof AppSettings, value: boolean) => {
    onSettingsChange({ ...settings, [key]: value });
  };

  // 功能开关行的跟随标记：未自定义的开关显示当前全局默认值（AI/其他端改动后实时刷新）；
  // 自定义过的开关显示"保持本地值"。globalDefaults 未拉到时（后端未启动）不显示
  const renderFollowTag = (
    key: 'memoryEnabled' | 'summaryEnabled' | 'injectMemoryOnNewSession',
  ) => {
    if (customizedFeatures.includes(key)) {
      return (
        <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
          本设备已自定义，保持当前值
        </p>
      );
    }
    if (globalDefaults) {
      return (
        <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
          跟随全局默认（{globalDefaults[key] ? '开' : '关'}）
        </p>
      );
    }
    return null;
  };

  // 保存缓存配置
  const handleSaveCacheConfig = async () => {
    if (Object.keys(editCache).length === 0) return;
    // 本地预校验：把非法值挡在提交前，用户立刻看到「哪个字段不合法」，
    // 不必等后端 400 再猜原因
    const invalid = validateNumericFields(editCache);
    if (invalid) {
      setCacheNotice({ ok: false, text: invalid });
      return;
    }
    setCacheLoading(true);
    setCacheNotice(null);
    try {
      await updateCacheConfig(editCache);
      await loadConfig();
      setCacheNotice({ ok: true, text: '缓存配置已保存并生效' });
    } catch (err) {
      setCacheNotice({ ok: false, text: `保存失败：${(err as Error).message}` });
    } finally {
      setCacheLoading(false);
    }
  };

  // 清空缓存
  const handleClearCache = async () => {
    setCacheLoading(true);
    setCacheNotice(null);
    try {
      const result = await clearCache();
      await loadConfig();
      setCacheNotice({ ok: true, text: result.message || '缓存已清空' });
    } catch (err) {
      setCacheNotice({ ok: false, text: `清空失败：${(err as Error).message}` });
    } finally {
      setCacheLoading(false);
    }
  };

  // 保存限流配置
  const handleSaveRateLimiterConfig = async () => {
    if (Object.keys(editRateLimiter).length === 0) return;
    const invalid = validateNumericFields(editRateLimiter);
    if (invalid) {
      setRateLimiterNotice({ ok: false, text: invalid });
      return;
    }
    setRateLimiterLoading(true);
    setRateLimiterNotice(null);
    try {
      await updateRateLimiterConfig(editRateLimiter);
      await loadConfig();
      setRateLimiterNotice({ ok: true, text: '限流配置已保存并生效' });
    } catch (err) {
      setRateLimiterNotice({ ok: false, text: `保存失败：${(err as Error).message}` });
    } finally {
      setRateLimiterLoading(false);
    }
  };

  // ==================== 知识库嵌入模型（本地优先总开关 + 云端兜底） ====================

  // 组装保存 / 验证用的配置（apiKey 为空时不提交，后端沿用已保存的 Key；localEnabled 由总开关单独管理）
  const buildEmbeddingPayload = (): SaveEmbeddingConfigPayload => ({
    ollama: {
      baseUrl: editOllama.baseUrl.trim(),
      model: editOllama.model.trim(),
    },
    cloud: {
      provider: editCloud.provider,
      baseUrl: editCloud.baseUrl.trim(),
      model: editCloud.model.trim(),
      ...(editCloud.apiKey ? { apiKey: editCloud.apiKey } : {}),
    },
  });

  // 本地总开关：开=本地优先（不可用自动降级云端），关=只用云端；后端验证后切换
  const handleToggleLocal = async (checked: boolean) => {
    if (!embeddingCfg || embeddingSwitching || checked === embeddingCfg.localEnabled) return;
    setEmbeddingSwitching(true);
    setEmbeddingStatus(null);
    try {
      const result = await toggleLocalEmbedding(checked);
      if (result.success && result.config) {
        setEmbeddingCfg(result.config);
        setEmbeddingStatus({ ok: true, text: result.message ?? (checked ? '已开启本地优先' : '已切换为仅云端') });
      } else {
        setEmbeddingStatus({ ok: false, text: result.message ?? '切换失败' });
      }
    } catch {
      setEmbeddingStatus({ ok: false, text: '切换失败，请检查后端服务是否运行' });
    } finally {
      setEmbeddingSwitching(false);
    }
  };

  // 选择供应商：内置供应商自动填充端点和默认模型，custom 保留手填值
  const handleProviderChange = (provider: CloudEmbeddingProvider) => {
    const preset = embeddingCfg?.presets?.[provider];
    setEditCloud((prev) => ({
      ...prev,
      provider,
      baseUrl: preset?.baseUrl ?? prev.baseUrl,
      model: preset?.defaultModel ?? prev.model,
    }));
  };

  // ==================== MinerU PDF 解析配置 ====================

  // 启用开关：显式 true/false 覆盖服务器 .env 的 MINERU_ENABLED，立即生效
  const handleToggleMineru = async (checked: boolean) => {
    if (!mineruCfg || mineruSaving) return;
    setMineruSaving(true);
    setMineruNotice(null);
    try {
      const result = await updateMineruConfig({ enabled: checked });
      setMineruCfg(result);
      setMineruNotice({
        ok: true,
        text: checked
          ? 'MinerU 已启用，配置 Token 后 PDF 将走智能解析'
          : 'MinerU 已关闭，PDF 将走本地解析（仅纯文本）',
      });
    } catch (err) {
      setMineruNotice({ ok: false, text: `切换失败：${(err as Error).message}` });
    } finally {
      setMineruSaving(false);
    }
  };

  // 保存：仅提交 Token（非空时）与模型版本。
  // 注意不能把空 Token 一起提交——apiToken 传空串是「清除」语义，会误清已存 Token
  const handleSaveMineru = async () => {
    if (!mineruCfg || mineruSaving) return;
    setMineruSaving(true);
    setMineruNotice(null);
    try {
      const token = mineruToken.trim();
      const payload: { apiToken?: string; modelVersion?: string } = {
        modelVersion: mineruModelVersion.trim(),
      };
      if (token) payload.apiToken = token;
      const result = await updateMineruConfig(payload);
      setMineruCfg(result);
      setMineruToken('');
      setMineruNotice({
        ok: true,
        text:
          result.enabled && result.hasToken
            ? 'MinerU 配置已保存并生效'
            : '已保存（未启用或未配置 Token 时，PDF 走本地解析）',
      });
    } catch (err) {
      setMineruNotice({ ok: false, text: `保存失败：${(err as Error).message}` });
    } finally {
      setMineruSaving(false);
    }
  };

  // 清除运行时 Token：回退服务器 .env 配置（仅当前端设置过 Token 时可见）
  const handleClearMineruToken = async () => {
    if (!mineruCfg || mineruSaving || mineruCfg.source !== 'runtime') return;
    setMineruSaving(true);
    setMineruNotice(null);
    try {
      const result = await updateMineruConfig({ apiToken: '' });
      setMineruCfg(result);
      setMineruToken('');
      setMineruNotice({ ok: true, text: '已清除运行时 Token，回退服务器 .env 配置' });
    } catch (err) {
      setMineruNotice({ ok: false, text: `清除失败：${(err as Error).message}` });
    } finally {
      setMineruSaving(false);
    }
  };

  // 连接测试：真实生成一次向量验证指定路径（ollama / cloud），不保存
  const handleTestEmbedding = async (mode: EmbeddingMode) => {
    if (embeddingTesting || embeddingSaving) return;
    setEmbeddingTesting(mode);
    setEmbeddingStatus(null);
    try {
      const payload = buildEmbeddingPayload();
      const result = await testEmbeddingConfig({ mode, ollama: payload.ollama, cloud: payload.cloud });
      if (result.success) {
        setEmbeddingStatus({
          ok: true,
          text: `连接成功（向量维度 ${result.dimensions ?? '-'}，耗时 ${result.latencyMs ?? '-'}ms）`,
        });
      } else {
        setEmbeddingStatus({ ok: false, text: `连接失败：${result.error ?? '未知错误'}` });
      }
    } catch {
      setEmbeddingStatus({ ok: false, text: '连接测试失败，请检查后端服务是否运行' });
    } finally {
      setEmbeddingTesting(null);
    }
  };

  // 保存配置：后端先按总开关语义验证可能生效的路径，全部不可用则拒绝保存
  const handleSaveEmbeddingConfig = async () => {
    if (embeddingSaving || embeddingTesting) return;
    setEmbeddingSaving(true);
    setEmbeddingStatus(null);
    try {
      const result = await saveEmbeddingConfig(buildEmbeddingPayload());
      if (result.success && result.config) {
        setEmbeddingCfg(result.config);
        // 保存成功后清空 Key 输入框（后端不回显，已配置状态由 hasApiKey 体现）
        setEditCloud((prev) => ({ ...prev, apiKey: '' }));
        setEmbeddingStatus({ ok: true, text: result.message ?? '配置已保存并生效' });
      } else {
        setEmbeddingStatus({ ok: false, text: result.message ?? '保存失败' });
      }
    } catch {
      setEmbeddingStatus({ ok: false, text: '保存失败，请检查后端服务是否运行' });
    } finally {
      setEmbeddingSaving(false);
    }
  };

  // 重建索引：把数据库文档按当前生效模型重新向量化（换模型后老数据必做）。
  // 后端 enqueue 后在后台异步执行，前端轮询进度快照展示进度条与完成/失败提示。
  const handleRebuildIndex = async () => {
    if (embeddingRebuilding) return;
    setEmbeddingRebuilding(true);
    setEmbeddingStatus(null);
    try {
      const result = await rebuildEmbeddingIndex();
      if (result.success) {
        // 无进度快照（后端旧版本 / 未启动执行器）时退回普通入队提示
        if (!result.progress) {
          setEmbeddingStatus({
            ok: true,
            text: result.message ?? `已加入重建队列（${result.enqueued ?? 0} 个文档）`,
          });
          setEmbeddingRebuilding(false);
          return;
        }
        setReindexProgress(result.progress);
        // running=false 表示后台已同步跑完（如无文档 total=0），无需轮询
        if (!result.progress.running) {
          setEmbeddingRebuilding(false);
          if (result.progress.failed > 0) {
            setEmbeddingStatus({
              ok: false,
              text: `重建完成：成功 ${result.progress.done} 个，失败 ${result.progress.failed} 个`,
            });
          } else {
            setEmbeddingStatus({
              ok: true,
              text: `重建完成：成功 ${result.progress.done} 个文档`,
            });
          }
          return;
        }
        // 后台仍在执行：启动轮询，完成时由 pollReindexOnce 给出提示
        setEmbeddingStatus({
          ok: true,
          text: result.message ?? `已开始重建（共 ${result.progress.total} 个文档）`,
        });
        startReindexPolling();
      } else {
        setEmbeddingStatus({ ok: false, text: result.message ?? '重建失败' });
        setEmbeddingRebuilding(false);
      }
    } catch {
      setEmbeddingStatus({ ok: false, text: '重建失败，请检查后端服务是否运行' });
      setEmbeddingRebuilding(false);
    }
  };

  const cloudProviderOptions: { value: CloudEmbeddingProvider; label: string }[] = [
    { value: 'siliconflow', label: embeddingCfg?.presets?.siliconflow?.label ?? '硅基流动' },
    { value: 'custom', label: '自定义端点' },
  ];

  // 云端模型下拉选项：内置供应商用预设列表，custom 为空（手填）；当前值不在列表中时补进去
  const cloudModelOptions: { value: string; label: string }[] = (() => {
    const models = embeddingCfg?.presets?.[editCloud.provider]?.models ?? [];
    if (models.length === 0) return [];
    const current = editCloud.model.trim();
    if (current && !models.some((m) => m.value === current)) {
      return [{ value: current, label: current }, ...models];
    }
    return models;
  })();

  const themeOptions: { mode: ThemeMode; icon: React.ReactNode; label: string }[] = [
    { mode: 'light', icon: <Sun className="h-4 w-4" />, label: '白天' },
    { mode: 'dark', icon: <Moon className="h-4 w-4" />, label: '黑夜' },
    { mode: 'cyberpunk', icon: <Zap className="h-4 w-4" />, label: '赛博朋克' },
  ];

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center">
      {/* 遮罩层 */}
      <div className="absolute inset-0 bg-black/50" onClick={onClose} />

      {/* 对话框主体 */}
      <div className="relative bg-card border border-border rounded-xl shadow-2xl w-[480px] max-h-[85vh] flex flex-col overflow-hidden cyberpunk-ms-dialog-card">
        {/* 头部 */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-border">
          <h2 className="text-lg font-semibold text-foreground cyberpunk-ms-title">设置</h2>
          <Button variant="ghost" size="icon" onClick={onClose} className="rounded-full">
            <X className="h-5 w-5" />
          </Button>
        </div>

        {/* 内容区 */}
        <div className="flex-1 overflow-y-auto px-6 py-4 space-y-6">
          {/* 主题切换 */}
          <div className="space-y-3">
            <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">主题模式</h3>
            <div className="flex gap-2">
              {themeOptions.map(({ mode, icon, label }) => (
                <Button
                  key={mode}
                  variant={theme === mode ? 'default' : 'outline'}
                  size="sm"
                  className="flex-1 flex items-center justify-center gap-1.5"
                  onClick={() => onThemeChange(mode)}
                >
                  {icon}
                  <span>{label}</span>
                </Button>
              ))}
            </div>
          </div>

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* 记忆与摘要设置 */}
          <div className="space-y-4">
            <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">记忆与摘要</h3>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Brain className="h-4 w-4 text-muted-foreground" />
                <div>
                  <p className="text-sm text-foreground cyberpunk-ms-text">启用记忆功能</p>
                  <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">AI 会从对话中提取关键信息存入记忆库</p>
                  {renderFollowTag('memoryEnabled')}
                </div>
              </div>
              <Switch
                checked={settings.memoryEnabled}
                onCheckedChange={(v) => handleSettingChange('memoryEnabled', v)}
              />
            </div>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-muted-foreground" />
                <div>
                  <p className="text-sm text-foreground cyberpunk-ms-text">启用摘要功能</p>
                  <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">AI 会自动为对话生成摘要总结</p>
                  {renderFollowTag('summaryEnabled')}
                </div>
              </div>
              <Switch
                checked={settings.summaryEnabled}
                onCheckedChange={(v) => handleSettingChange('summaryEnabled', v)}
              />
            </div>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <MessageSquare className="h-4 w-4 text-muted-foreground" />
                <div>
                  <p className="text-sm text-foreground cyberpunk-ms-text">新会话注入记忆</p>
                  <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">新建会话时自动将记忆库内容注入对话上下文</p>
                  {renderFollowTag('injectMemoryOnNewSession')}
                </div>
              </div>
              <Switch
                checked={settings.injectMemoryOnNewSession}
                onCheckedChange={(v) => handleSettingChange('injectMemoryOnNewSession', v)}
                disabled={!settings.memoryEnabled}
              />
            </div>
          </div>

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* 编辑器设置 */}
          <div className="space-y-4">
            <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">编辑器</h3>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <PenLine className="h-4 w-4 text-muted-foreground" />
                <div>
                  <p className="text-sm text-foreground cyberpunk-ms-text">AI 自动补全</p>
                  <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">编辑器中输入停顿后自动生成幽灵补全文字（关闭可节省 token）</p>
                </div>
              </div>
              <Switch
                checked={settings.autoCompleteEnabled}
                onCheckedChange={(v) => handleSettingChange('autoCompleteEnabled', v)}
              />
            </div>
          </div>

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* 磁盘空间分析（移动端隐藏：磁盘分析是桌面端专属，开关保持默认关闭） */}
          {!isMobileViewport() && (
          <div className="space-y-4">
            <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">磁盘空间分析</h3>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <HardDrive className="h-4 w-4 text-muted-foreground" />
                <div>
                  <p className="text-sm text-foreground cyberpunk-ms-text">AI 深度识别</p>
                  <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
                    读取文件名与版本资源识别具体软件/游戏（一次识别约 3~5 次模型调用，结果缓存 1 小时）；关闭后退回单次解释
                  </p>
                </div>
              </div>
              <Switch
                checked={settings.diskDeepIdentifyEnabled}
                onCheckedChange={(v) => handleSettingChange('diskDeepIdentifyEnabled', v)}
              />
            </div>

            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <HardDrive className="h-4 w-4 text-muted-foreground" />
                <div>
                  <p className="text-sm text-foreground cyberpunk-ms-text">自动打开分析窗口</p>
                  <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
                    主聊天识别到清理/扫描磁盘意图时自动打开并选中盘符；仅管理员权限下自动开始扫描，否则停在已选盘等你点击
                  </p>
                </div>
              </div>
              <Switch
                checked={settings.autoOpenDiskEnabled}
                onCheckedChange={(v) => handleSettingChange('autoOpenDiskEnabled', v)}
              />
            </div>
          </div>
          )}

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* 背景动画（数据人方块面板：幅度与频率实时调节） */}
          <DataPersonAnimSection />

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* 聊天直传解析上限（功能 6：服务端 runtime-config 全局配置，所有设备实时同步） */}
          <div className="space-y-4">
            <div className="flex items-center gap-2">
              <Upload className="h-4 w-4 text-muted-foreground" />
              <div>
                <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">聊天直传解析上限</h3>
                <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
                  直接发送给 AI 的文档最大字符数
                  {uploadExtractCfg
                    ? `，当前：${uploadExtractCfg.maxChars === 0 ? '不限制' : `${uploadExtractCfg.maxChars} 字`}（模型可读约 ${uploadExtractCfg.modelWindowChars > 0 ? `${uploadExtractCfg.modelWindowChars} 字` : '未知'}）`
                    : '（加载中...）'}
                </p>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              {UPLOAD_EXTRACT_PRESETS.map(({ value, label }) => (
                <Button
                  key={value}
                  variant={uploadExtractPreset === value ? 'default' : 'outline'}
                  size="sm"
                  onClick={() => setUploadExtractPreset(value)}
                >
                  {label}
                </Button>
              ))}
            </div>

            {uploadExtractPreset === 'custom' && (
              <div className="space-y-1">
                <Input
                  type="number"
                  min={0}
                  max={20000000}
                  value={uploadExtractCustom}
                  onChange={(e) => setUploadExtractCustom(e.target.value)}
                  placeholder="自定义字符数上限，0 表示不限制"
                />
                <p className="text-xs text-muted-foreground">范围 0 ~ 2000 万的整数，0 表示不人为限制（仍受模型窗口约束）</p>
              </div>
            )}

            <div className="flex items-center gap-3">
              <Button
                size="sm"
                disabled={uploadExtractSaving || !uploadExtractCfg}
                onClick={handleSaveUploadExtract}
              >
                {uploadExtractSaving ? '保存中...' : '保存'}
              </Button>
              {uploadExtractNotice && (
                <p
                  className={`text-xs ${uploadExtractNotice.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}
                >
                  {uploadExtractNotice.text}
                </p>
              )}
            </div>

            <p className="text-xs text-muted-foreground">
              超上限文档会在聊天里截断并在发送前提示；超过模型窗口的文档会被阻止发送。段数上限（当前 {uploadExtractCfg ? (uploadExtractCfg.maxParagraphs > 0 ? `${uploadExtractCfg.maxParagraphs} 段` : '不限制') : '—'}）仅影响编辑器预览，不影响 AI 读到的内容。
            </p>
          </div>

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* 知识库嵌入模型（本地优先总开关 + 云端兜底） */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Cpu className="h-4 w-4 text-muted-foreground" />
                <div>
                  <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">知识库嵌入模型</h3>
                  <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
                    生效：{embeddingCfg
                      ? `${embeddingCfg.mode === 'ollama' ? '本地 Ollama' : '云端嵌入'}（${embeddingCfg.activeModel}）`
                      : '加载中...'}
                  </p>
                </div>
              </div>
              {/* 本地总开关：开=本地优先（不可用自动降级云端），关=只用云端；切换时后端先验证 */}
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">仅云端</span>
                <Switch
                  checked={embeddingCfg?.localEnabled ?? false}
                  disabled={!embeddingCfg || embeddingSwitching || embeddingSaving}
                  onCheckedChange={handleToggleLocal}
                />
                <span className="text-xs text-muted-foreground">本地优先</span>
              </div>
            </div>

            {/* 本地已开启但探测不可用时的降级提示 */}
            {embeddingCfg && embeddingCfg.localEnabled && embeddingCfg.mode === 'cloud' && embeddingCfg.fallbackReason && (
              <p className="text-xs text-amber-600 dark:text-amber-400">
                本地嵌入暂不可用，已自动降级为云端：{embeddingCfg.fallbackReason}
              </p>
            )}

            {/* 本地 Ollama 配置：总开关关闭时禁用（只用云端） */}
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">本地 Ollama</p>
              <Input
                placeholder="服务地址，如 http://localhost:11434"
                className="h-8 text-sm"
                value={editOllama.baseUrl}
                disabled={!embeddingCfg?.localEnabled}
                onChange={(e) => setEditOllama((prev) => ({ ...prev, baseUrl: e.target.value }))}
              />
              <Input
                placeholder="嵌入模型名称，如 bge-m3"
                className="h-8 text-sm"
                value={editOllama.model}
                disabled={!embeddingCfg?.localEnabled}
                onChange={(e) => setEditOllama((prev) => ({ ...prev, model: e.target.value }))}
              />
            </div>

            {/* 云端嵌入配置：供应商预设自动填充地址与模型，模型可从预设下拉选择 */}
            <div className="space-y-2">
              <p className="text-xs font-medium text-muted-foreground">云端嵌入</p>
              <select
                className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm focus:outline-none focus:ring-1 focus:ring-ring"
                value={editCloud.provider}
                onChange={(e) => handleProviderChange(e.target.value as CloudEmbeddingProvider)}
              >
                {cloudProviderOptions.map(({ value, label }) => (
                  <option key={value} value={value}>
                    {label}
                  </option>
                ))}
              </select>
              <Input
                placeholder="端点地址，如 https://api.siliconflow.cn/v1"
                className="h-8 text-sm"
                value={editCloud.baseUrl}
                onChange={(e) => setEditCloud((prev) => ({ ...prev, baseUrl: e.target.value }))}
              />
              {cloudModelOptions.length > 0 ? (
                <select
                  className="h-8 w-full rounded-md border border-input bg-transparent px-2 text-sm focus:outline-none focus:ring-1 focus:ring-ring"
                  value={editCloud.model}
                  onChange={(e) => setEditCloud((prev) => ({ ...prev, model: e.target.value }))}
                >
                  {cloudModelOptions.map(({ value, label }) => (
                    <option key={value} value={value}>
                      {label}
                    </option>
                  ))}
                </select>
              ) : (
                <Input
                  placeholder="嵌入模型名称，如 BAAI/bge-m3"
                  className="h-8 text-sm"
                  value={editCloud.model}
                  onChange={(e) => setEditCloud((prev) => ({ ...prev, model: e.target.value }))}
                />
              )}
              <Input
                type="password"
                placeholder={embeddingCfg?.cloud.hasApiKey ? 'API Key 已配置（输入新值可替换）' : 'API Key'}
                className="h-8 text-sm"
                value={editCloud.apiKey}
                onChange={(e) => setEditCloud((prev) => ({ ...prev, apiKey: e.target.value }))}
              />
            </div>

            {/* 操作结果提示 */}
            {embeddingStatus && (
              <p className={`text-xs ${embeddingStatus.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}>
                {embeddingStatus.text}
              </p>
            )}

            {/* 连接测试（不保存）与保存按钮 */}
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                className="flex-1"
                onClick={() => handleTestEmbedding('ollama')}
                disabled={embeddingTesting !== null || embeddingSaving || !embeddingCfg?.localEnabled}
              >
                {embeddingTesting === 'ollama' ? '测试中...' : '测试本地'}
              </Button>
              <Button
                variant="outline"
                size="sm"
                className="flex-1"
                onClick={() => handleTestEmbedding('cloud')}
                disabled={embeddingTesting !== null || embeddingSaving}
              >
                {embeddingTesting === 'cloud' ? '测试中...' : '测试云端'}
              </Button>
              <Button
                size="sm"
                className="flex-1"
                onClick={handleSaveEmbeddingConfig}
                disabled={embeddingSaving || embeddingTesting !== null || !embeddingCfg}
              >
                {embeddingSaving ? '保存中...' : '保存配置'}
              </Button>
            </div>

            {/* 换模型后的老数据提示 + 重建索引入口（不自动触发，由用户手动执行） */}
            <div className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 space-y-2">
              <p className="text-xs text-amber-600 dark:text-amber-400">
                提示：本地 bge-m3 与云端 BAAI/bge-m3 向量空间一致，切换无需重建；但若知识库曾用其他模型（如
                bge-large-zh-v1.5）构建，需点击「重建索引」重新生成全部向量，否则检索质量会下降。
              </p>
              <Button
                variant="outline"
                size="sm"
                className="w-full"
                onClick={handleRebuildIndex}
                disabled={embeddingRebuilding || !embeddingCfg}
              >
                <RefreshCw className={`h-3.5 w-3.5 mr-1 ${embeddingRebuilding ? 'animate-spin' : ''}`} />
                {embeddingRebuilding ? '重建中...' : '重建索引'}
              </Button>

              {/* 全量重建进度条（后端后台执行，前端轮询进度快照更新） */}
              {reindexProgress && reindexProgress.total > 0 && (
                <div className="space-y-1.5 pt-1">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-muted-foreground">
                      {reindexProgress.running
                        ? `重建中（第 ${reindexProgress.round}/${reindexProgress.maxRound} 轮）`
                        : '重建结束'}
                      {' · 成功 '}
                      {reindexProgress.done}
                      {reindexProgress.failed > 0 ? ` · 失败 ${reindexProgress.failed}` : ''}
                    </span>
                    <span className="text-muted-foreground">
                      {Math.min(
                        100,
                        Math.round(
                          ((reindexProgress.done + reindexProgress.failed) / reindexProgress.total) * 100,
                        ),
                      )}
                      %
                    </span>
                  </div>
                  <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${
                        !reindexProgress.running && reindexProgress.failed === 0
                          ? 'bg-emerald-500'
                          : 'bg-amber-500'
                      }`}
                      style={{
                        width: `${Math.min(
                          100,
                          Math.round(
                            ((reindexProgress.done + reindexProgress.failed) / reindexProgress.total) * 100,
                          ),
                        )}%`,
                      }}
                    />
                  </div>
                  {/* 末轮重试后仍失败的条目详情（仅在重建结束且有失败时展示）。
                      按失败原因分组：源文件丢失是永久性失败，必须醒目提示用户删除后重新上传 */}
                  {!reindexProgress.running && reindexProgress.errors.length > 0 && (() => {
                    const lostErrors = reindexProgress.errors.filter(
                      (e) => e.reason === 'source-unavailable',
                    );
                    const otherErrors = reindexProgress.errors.filter(
                      (e) => e.reason !== 'source-unavailable',
                    );
                    return (
                      <div className="space-y-1 pt-1">
                        {lostErrors.length > 0 && (
                          <>
                            <p className="text-xs font-medium text-destructive">
                              以下 {lostErrors.length} 个文档因源文件丢失无法重建，请删除该文档后重新上传：
                            </p>
                            <ul className="max-h-24 space-y-0.5 overflow-y-auto">
                              {lostErrors.map((e) => (
                                <li key={e.opId} className="text-xs text-destructive">
                                  · {e.documentTitle || `文档 #${e.versionId}`}：{e.error}
                                </li>
                              ))}
                            </ul>
                          </>
                        )}
                        {otherErrors.length > 0 && (
                          <>
                            <p className="text-xs text-destructive">
                              以下 {otherErrors.length} 个文档重试 {reindexProgress.maxRound} 次后仍失败：
                            </p>
                            <ul className="max-h-24 space-y-0.5 overflow-y-auto">
                              {otherErrors.map((e) => (
                                <li key={e.opId} className="text-xs text-muted-foreground">
                                  · {e.documentTitle || `文档 #${e.versionId}`}：{e.error}
                                </li>
                              ))}
                            </ul>
                          </>
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>
          </div>

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* PDF 智能解析（MinerU）：Token 运行时可配，改配置无需改服务器 .env + 重建容器 */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <FileText className="h-4 w-4 text-muted-foreground" />
                <div>
                  <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">PDF 智能解析（MinerU）</h3>
                  <p className="text-xs text-muted-foreground cyberpunk-ms-subtext">
                    {mineruCfg
                      ? `Token：${
                          mineruCfg.source === 'runtime'
                            ? '已配置（本设置）'
                            : mineruCfg.source === 'env'
                              ? '已配置（服务器 .env）'
                              : '未配置'
                        } · 模型：${mineruCfg.modelVersion || '默认'}`
                      : '加载中...'}
                  </p>
                </div>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-xs text-muted-foreground">启用</span>
                <Switch
                  checked={mineruCfg?.enabled ?? false}
                  disabled={!mineruCfg || mineruSaving}
                  onCheckedChange={handleToggleMineru}
                />
              </div>
            </div>

            {/* 局部提示条：加载失败 / 保存结果都在这里显式反馈 */}
            {mineruNotice && (
              <p
                className={`text-xs ${mineruNotice.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}
              >
                {mineruNotice.text}
              </p>
            )}

            <div className="space-y-2">
              <Input
                type="password"
                placeholder={
                  mineruCfg?.hasToken
                    ? '已配置 Token（输入新值可覆盖，留空保持不变）'
                    : '粘贴 MinerU API Token（mineru.net 开放平台获取）'
                }
                className="h-8 text-sm"
                value={mineruToken}
                onChange={(e) => setMineruToken(e.target.value)}
              />
              <div className="flex items-center gap-2">
                <select
                  className="h-8 flex-1 rounded-md border border-input bg-transparent px-2 text-sm focus:outline-none focus:ring-1 focus:ring-ring"
                  value={mineruModelVersion}
                  onChange={(e) => setMineruModelVersion(e.target.value)}
                >
                  <option value="vlm">vlm（推荐：图片/表格/公式识别更好）</option>
                  <option value="pipeline">pipeline（更快，复杂版面稍弱）</option>
                </select>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleSaveMineru}
                  disabled={mineruSaving || !mineruCfg}
                  className="h-8 px-3"
                >
                  {mineruSaving ? '保存中...' : '保存'}
                </Button>
                {mineruCfg?.source === 'runtime' && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={handleClearMineruToken}
                    disabled={mineruSaving}
                    className="h-8 px-2 text-destructive hover:text-destructive"
                    title="清除本设置中保存的 Token，回退服务器 .env 配置"
                  >
                    清除
                  </Button>
                )}
              </div>
              <p className="text-xs text-muted-foreground">
                未开启或未配置 Token 时，PDF 自动降级为本地解析（仅提取纯文本，不提取图片）。修改立即生效，无需重启。
              </p>
            </div>
          </div>

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* 缓存配置 */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Database className="h-4 w-4 text-muted-foreground" />
                <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">缓存配置</h3>
              </div>
              <div className="flex gap-2">
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={loadConfig}
                  className="h-7 px-2"
                  title="刷新"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={handleClearCache}
                  disabled={cacheLoading}
                  className="h-7 px-2 text-destructive hover:text-destructive"
                  title="清空缓存"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>

            {/* 缓存区块提示条：加载失败 / 校验不通过 / 保存结果都在这里显式反馈 */}
            {cacheNotice && (
              <p
                className={`text-xs ${cacheNotice.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}
              >
                {cacheNotice.text}
              </p>
            )}

            {/* 缓存统计 */}
            {cacheStats && (
              <div className="space-y-2">
                <div className="grid grid-cols-3 gap-2 text-center">
                  <div className="rounded-md bg-muted/50 px-2 py-1.5" title="L1（进程内存）命中次数">
                    <p className="text-xs text-muted-foreground">L1 命中</p>
                    <p className="text-sm font-medium">{cacheStats.hits}</p>
                  </div>
                  <div
                    className="rounded-md bg-muted/50 px-2 py-1.5"
                    title="L2（Redis）命中次数，Redis 未启用时恒为 0"
                  >
                    <p className="text-xs text-muted-foreground">L2 命中</p>
                    <p className="text-sm font-medium">{cacheStats.l2Hits}</p>
                  </div>
                  <div className="rounded-md bg-muted/50 px-2 py-1.5" title="两层都未命中的次数">
                    <p className="text-xs text-muted-foreground">未命中</p>
                    <p className="text-sm font-medium">{cacheStats.misses}</p>
                  </div>
                  <div
                    className="rounded-md bg-muted/50 px-2 py-1.5"
                    title="综合命中率 =（L1 命中 + L2 命中）/（L1 命中 + L2 命中 + 未命中）"
                  >
                    <p className="text-xs text-muted-foreground">命中率</p>
                    <p className="text-sm font-medium">{(cacheStats.hitRate * 100).toFixed(1)}%</p>
                  </div>
                  <div className="rounded-md bg-muted/50 px-2 py-1.5" title="当前条目数 / 条目数上限">
                    <p className="text-xs text-muted-foreground">条目数</p>
                    <p className="text-sm font-medium">
                      {cacheStats.size}/{cacheStats.maxSize}
                    </p>
                  </div>
                  <div
                    className="rounded-md bg-muted/50 px-2 py-1.5"
                    title="当前条目序列化后的总字节数，不是进程真实驻留内存（真实占用约为其 1.5~3 倍）"
                  >
                    <p className="text-xs text-muted-foreground">缓存体积</p>
                    <p className="text-sm font-medium">{cacheStats.weightedSizeKB}KB</p>
                  </div>
                  <div className="rounded-md bg-muted/50 px-2 py-1.5" title="当前条目的平均大小">
                    <p className="text-xs text-muted-foreground">单条均值</p>
                    <p className="text-sm font-medium">{cacheStats.avgEntrySizeKB}KB</p>
                  </div>
                  <div
                    className="rounded-md bg-muted/50 px-2 py-1.5"
                    title="条目大小的 95 分位。均值会被大量小结果拉低，掩盖少数巨型条目；P95 × 条目数上限才接近真实峰值"
                  >
                    <p className="text-xs text-muted-foreground">单条 P95</p>
                    <p className="text-sm font-medium">{cacheStats.p95EntrySizeKB}KB</p>
                  </div>
                  <div
                    className="rounded-md bg-muted/50 px-2 py-1.5"
                    title="被单飞（single-flight）合并掉的并发回源次数，数值越高说明击穿压力越大"
                  >
                    <p className="text-xs text-muted-foreground">合并回源</p>
                    <p className="text-sm font-medium">{cacheStats.coalescedRequests}</p>
                  </div>
                </div>

                {/* 归因明细：上面的数字只说明「有多少」，这里才说明「为什么」 */}
                <div className="space-y-1 rounded-md border border-border bg-muted/30 px-2.5 py-2 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">体积 / 预算</span>
                    <span className="font-medium text-foreground">
                      {cacheStats.weightedSizeKB}KB / {cacheStats.maxTotalSizeKB}KB
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">淘汰归因</span>
                    <span className="font-medium text-foreground">
                      条数 {cacheStats.evictedBySize} · 预算 {cacheStats.evictedByBudget} · 过期{' '}
                      {cacheStats.evictedByTTL} · 改配 {cacheStats.evictedByConfig}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">写入拒绝</span>
                    <span className="font-medium text-foreground">
                      超单条上限 {cacheStats.rejectedOversize} · 超总预算{' '}
                      {cacheStats.rejectedBudget}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-muted-foreground">L2 (Redis)</span>
                    <span className="font-medium text-foreground">
                      {cacheStats.l2Enabled ? '已启用' : '未启用'} · 异常 {cacheStats.l2Errors}
                    </span>
                  </div>
                  {/* 回源超时是最该警惕的一项：非 0 说明 Embedding / 向量库出现过挂死，
                      比 L2 异常更早暴露上游劣化，因此用告警色而不是普通前景色 */}
                  <div
                    className="flex items-center justify-between gap-2"
                    title="单飞回源超时次数。超过 30 秒仍未拿到检索结果时计入，非 0 说明向量库或 Embedding 服务出现过挂死"
                  >
                    <span className="text-muted-foreground">回源超时</span>
                    <span
                      className={`font-medium ${cacheStats.dedupeTimeouts > 0 ? 'text-destructive' : 'text-foreground'}`}
                    >
                      {cacheStats.dedupeTimeouts}
                      {cacheStats.dedupeTimeouts > 0 ? ' · 上游异常' : ''}
                    </span>
                  </div>
                </div>
              </div>
            )}

            {/* 缓存参数 */}
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm text-foreground">最大条目数</p>
                  <p className="text-xs text-muted-foreground">缓存最多保存多少条检索结果</p>
                </div>
                <Input
                  type="number"
                  min={10}
                  max={1000}
                  className="w-24 h-8 text-sm"
                  value={editCache.maxEntries ?? cacheConfig?.maxEntries ?? 200}
                  onChange={(e) => setEditCache({ ...editCache, maxEntries: Number(e.target.value) })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm text-foreground">单条大小上限 (KB)</p>
                  <p className="text-xs text-muted-foreground">
                    超过此大小的结果不缓存，防止内存膨胀。调整只影响后续写入，已缓存的条目不会被追溯淘汰
                  </p>
                </div>
                <Input
                  type="number"
                  min={10}
                  max={1024}
                  className="w-24 h-8 text-sm"
                  value={editCache.maxItemSizeKB ?? cacheConfig?.maxItemSizeKB ?? 50}
                  onChange={(e) => setEditCache({ ...editCache, maxItemSizeKB: Number(e.target.value) })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm text-foreground">过期时间 (分钟)</p>
                  <p className="text-xs text-muted-foreground">
                    缓存条目的存活时间，过期自动失效。调整只影响后续写入，已有条目仍按写入时的 TTL 过期
                  </p>
                </div>
                <Input
                  type="number"
                  min={1}
                  max={60}
                  className="w-24 h-8 text-sm"
                  value={editCache.defaultTTLMinutes ?? cacheConfig?.defaultTTLMinutes ?? 5}
                  onChange={(e) => setEditCache({ ...editCache, defaultTTLMinutes: Number(e.target.value) })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm text-foreground">总字节预算 (MB)</p>
                  <p className="text-xs text-muted-foreground">
                    与最大条目数构成双约束：条数上限只约束「条数」，真实占用是条数 × 单条大小的乘积。
                    超出预算时按 LRU 淘汰，调小会立即追溯淘汰已有条目
                  </p>
                </div>
                <Input
                  type="number"
                  min={8}
                  max={1024}
                  className="w-24 h-8 text-sm"
                  value={editCache.maxTotalSizeMB ?? cacheConfig?.maxTotalSizeMB ?? 32}
                  onChange={(e) => setEditCache({ ...editCache, maxTotalSizeMB: Number(e.target.value) })}
                />
              </div>
            </div>

            {Object.keys(editCache).length > 0 && (
              <Button
                size="sm"
                className="w-full"
                onClick={handleSaveCacheConfig}
                disabled={cacheLoading}
              >
                {cacheLoading ? '保存中...' : '保存缓存配置'}
              </Button>
            )}
          </div>

          {/* 分隔线 */}
          <div className="border-t border-border" />

          {/* 限流配置 */}
          <div className="space-y-4">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Gauge className="h-4 w-4 text-muted-foreground" />
                <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">限流配置</h3>
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={loadConfig}
                className="h-7 px-2"
                title="刷新"
              >
                <RefreshCw className="h-3.5 w-3.5" />
              </Button>
            </div>

            {/* 限流区块提示条：加载失败 / 校验不通过 / 保存结果都在这里显式反馈 */}
            {rateLimiterNotice && (
              <p
                className={`text-xs ${rateLimiterNotice.ok ? 'text-emerald-600 dark:text-emerald-400' : 'text-destructive'}`}
              >
                {rateLimiterNotice.text}
              </p>
            )}

            {/* 限流状态 */}
            {rateLimiterStatus && (
              <div className="grid grid-cols-2 gap-2 text-center">
                <div className="rounded-md bg-muted/50 px-2 py-1.5">
                  <p className="text-xs text-muted-foreground">快速池</p>
                  <p className="text-sm font-medium">
                    {rateLimiterStatus.fastPool.running}/{rateLimiterStatus.fastPool.max}
                    {rateLimiterStatus.fastPool.queueLength > 0 && (
                      <span className="text-xs text-muted-foreground ml-1">
                        等待{rateLimiterStatus.fastPool.queueLength}
                      </span>
                    )}
                  </p>
                </div>
                <div className="rounded-md bg-muted/50 px-2 py-1.5">
                  <p className="text-xs text-muted-foreground">流式池</p>
                  <p className="text-sm font-medium">
                    {rateLimiterStatus.streamingPool.running}/{rateLimiterStatus.streamingPool.max}
                    {rateLimiterStatus.streamingPool.queueLength > 0 && (
                      <span className="text-xs text-muted-foreground ml-1">
                        等待{rateLimiterStatus.streamingPool.queueLength}
                      </span>
                    )}
                  </p>
                </div>
              </div>
            )}

            {/* 限流参数 */}
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm text-foreground">快速池并发数</p>
                  <p className="text-xs text-muted-foreground">查询改写、重排序等短时操作的最大并发</p>
                </div>
                <Input
                  type="number"
                  min={1}
                  max={50}
                  className="w-24 h-8 text-sm"
                  value={editRateLimiter.fastPoolMax ?? rateLimiterConfig?.fastPoolMax ?? 10}
                  onChange={(e) => setEditRateLimiter({ ...editRateLimiter, fastPoolMax: Number(e.target.value) })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm text-foreground">流式池并发数</p>
                  <p className="text-xs text-muted-foreground">主对话 SSE 流式生成的最大并发</p>
                </div>
                <Input
                  type="number"
                  min={1}
                  max={20}
                  className="w-24 h-8 text-sm"
                  value={editRateLimiter.streamingPoolMax ?? rateLimiterConfig?.streamingPoolMax ?? 5}
                  onChange={(e) => setEditRateLimiter({ ...editRateLimiter, streamingPoolMax: Number(e.target.value) })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm text-foreground">令牌等待超时 (毫秒)</p>
                  <p className="text-xs text-muted-foreground">
                    等待模型厂商 RPM 配额令牌的上限，超时则拒绝本次请求
                  </p>
                </div>
                <Input
                  type="number"
                  min={1000}
                  max={60000}
                  step={1000}
                  className="w-24 h-8 text-sm"
                  value={editRateLimiter.tokenWaitTimeout ?? rateLimiterConfig?.tokenWaitTimeout ?? 10000}
                  onChange={(e) => setEditRateLimiter({ ...editRateLimiter, tokenWaitTimeout: Number(e.target.value) })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="flex-1">
                  <p className="text-sm text-foreground">排队等待超时 (毫秒)</p>
                  <p className="text-xs text-muted-foreground">
                    并发池占满时排队等待槽位的上限，超时则拒绝。调大可减少拒绝，但请求会挂更久
                  </p>
                </div>
                <Input
                  type="number"
                  min={1000}
                  max={600000}
                  step={10000}
                  className="w-24 h-8 text-sm"
                  value={editRateLimiter.queueWaitTimeout ?? rateLimiterConfig?.queueWaitTimeout ?? 120000}
                  onChange={(e) => setEditRateLimiter({ ...editRateLimiter, queueWaitTimeout: Number(e.target.value) })}
                />
              </div>
            </div>

            {Object.keys(editRateLimiter).length > 0 && (
              <Button
                size="sm"
                className="w-full"
                onClick={handleSaveRateLimiterConfig}
                disabled={rateLimiterLoading}
              >
                {rateLimiterLoading ? '保存中...' : '保存限流配置'}
              </Button>
            )}
          </div>

          {/* ==================== 关于 ==================== */}
          <div className="space-y-3">
            <h3 className="text-sm font-medium text-foreground cyberpunk-ms-text">关于</h3>
            <div className="rounded-md bg-muted/50 px-3 py-2.5 flex items-center justify-between gap-3">
              <div>
                <p className="text-sm font-medium text-foreground">以太忆核</p>
                <p className="text-xs text-muted-foreground mt-0.5">
                  Aether Memory Core{updateCheck.currentVersion ? ` · v${updateCheck.currentVersion}` : ' · v0.1.2'}
                </p>
              </div>
              <Cpu className="h-4 w-4 text-muted-foreground shrink-0" />
            </div>
            {/* 检查更新：与主页共用同一检测状态，发现新版本时全局弹窗已由 ChatAgent 渲染 */}
            <button
              type="button"
              onClick={() => void updateCheck.checkForUpdate(true)}
              disabled={updateCheck.checking}
              className="text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed"
            >
              {updateCheck.checking ? '正在检查更新…' : '检查更新'}
            </button>
            {updateCheck.manualFeedback && (
              <p className="text-xs text-muted-foreground leading-relaxed">
                {updateCheck.manualFeedback}
              </p>
            )}
            <button
              type="button"
              onClick={openBeianSite}
              className="text-xs text-muted-foreground hover:text-foreground transition-colors cursor-pointer"
            >
              陕ICP备2026025350号-1
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default SettingsDialog;
