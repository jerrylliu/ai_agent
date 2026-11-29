/**
 * states.ts - 数据人背景板的状态机参数表
 *
 * 对话阶段驱动针雕墙的动态参数，所有过渡由 Hook 内 lerp 平滑完成，
 * 本文件只声明每个阶段的"目标参数"，不包含任何渲染逻辑。
 *
 * 阶段语义：
 * - idle   ：空闲——呼吸波正常速度、扫描线慢速巡检
 * - active ：AI 生成中——呼吸波加速、扫描线快速扫描、亮度提升
 *            （正在"思考/重建"的机器感）
 *
 * glitch 行为与阶段解耦：固定每 2~4 秒随机触发一次（由 Hook 实现）。
 */

/** 对话阶段 */
export type DataPersonPhase = 'idle' | 'active';

/** 各阶段的动态渲染参数 */
export interface DataPersonDynamicParams {
  /** 呼吸波速度倍率 */
  waveSpeed: number;
  /** 扫描线速度倍率 */
  scanSpeed: number;
  /** 自发光强度倍率（联动 Bloom 亮度） */
  brightness: number;
}

const PARAMS: Record<DataPersonPhase, DataPersonDynamicParams> = {
  idle: {
    // 倍率必须 > 0：设置面板的"浮动频率"与此相乘得实际波速，
    // 若为 0 则滑杆拖任何值都不生效（曾因误设 0 导致调节无效）
    waveSpeed: 1.0,
    scanSpeed: 0.5,
    brightness: 1.0,
  },
  active: {
    waveSpeed: 1.4,
    scanSpeed: 1.6,
    brightness: 1.4,
  },
};

/** 获取指定阶段的动态参数（返回共享常量，调用方不得修改） */
export function getDynamicParams(phase: DataPersonPhase): DataPersonDynamicParams {
  return PARAMS[phase];
}

/** 相机静态布局（世界单位） */
export const PERSON_STATIC = {
  cameraFov: 42,
  cameraPosition: [0, 2.4, 9.2] as const,
  cameraLookAt: [0, 2.15, 0] as const,
} as const;

/** 后处理与光效参数（用户反馈"光太强"后整体调低） */
export const VISUAL_TUNING = {
  /** Bloom 强度（原 1.2） */
  bloomStrength: 0.55,
  /** Bloom 半径 */
  bloomRadius: 0.5,
  /** Bloom 亮度阈值（原 0.2，抬高让暗部不被辉光放大） */
  bloomThreshold: 0.35,
  /** 墙体自发光基础强度（原 0.6） */
  emissiveIntensity: 0.32,
  /** RGB 分离幅度（uv 空间） */
  rgbShift: 0.0011,
} as const;
