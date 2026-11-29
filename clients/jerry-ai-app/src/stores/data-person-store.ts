import { create } from 'zustand';
import { persist, createJSONStorage } from 'zustand/middleware';

/**
 * 数据人背景（方块面板）动画参数。
 *
 * 渲染循环每帧从 store 读取（getState，非订阅）——滑杆拖动即时生效，
 * 无需重建场景。persist 持久化到 localStorage，重启保留。
 */
export interface DataPersonAnimSettings {
  /** 3D 方块背景总开关：关闭后聊天页恢复普通背景（不渲染 WebGL 场景） */
  backgroundEnabled: boolean;
  /**
   * 浮动频率（基础角速度 rad/s）。
   * 数值 = 一个完整起伏周期约 2π/该值秒：0.7 ≈ 9 秒（明显），0.07 ≈ 90 秒（默认）。
   */
  waveSpeedBase: number;
  /**
   * 上下浮动幅度（0~2，世界单位）：块整体垂直升降的振幅。
   * 相机近正对墙面，Z 轴伸缩的屏幕位移只有几像素（被透视压缩），
   * 垂直升降才是肉眼可见的运动。默认 0.8（屏幕约 ±65px）。
   */
  bobAmp: number;
  /**
   * 深度浮动幅度（0~2）：矩形块 Z 向伸缩的振幅（次级纹理动效）。
   * 默认 1.9；0 = 前后静止。
   */
  depthAmp: number;
  /**
   * 截面缩放幅度（0~1.3）：矩形块变大变小的振幅（次级纹理动效）。
   * 默认 1.1；0 = 截面不变。
   */
  crossAmp: number;
  /**
   * 故障效果开关：随机选块瞬间位移 + 变青蓝（赛博朋克故障艺术点缀）。
   * 关闭时画面只有纯净的缓慢浮动。
   */
  glitchEnabled: boolean;
  /**
   * 故障触发间隔下限（秒）。每次 glitch 随机在 [下限, 上限] 秒后触发。
   * 默认 1.2 秒；调大则故障更稀疏。
   */
  glitchMinInterval: number;
  /**
   * 故障触发间隔上限（秒）。需 ≥ 下限。
   * 默认 2.0 秒。
   */
  glitchMaxInterval: number;
  /**
   * 故障参与比例（0~0.5）：每次 glitch 随机选中该比例的块做位移变色。
   * 默认 0.05（5% 的块）；0.5 = 半面墙抽搐（夸张演示）。
   */
  glitchRatio: number;
  /**
   * 故障位移幅度（0~1 世界单位）：被选中块瞬间横向跳动的距离。
   * 默认 0.28。
   */
  glitchShift: number;
  /**
   * 思考强光颜色（hex 字符串，如 '#ff5247'）：智能体思考时方块面板
   * 自发光的色相（着色器 mix 注入，思考越深入越趋近该色）。
   */
  thinkGlowColor: string;
  /**
   * 思考强光强度倍率（0~3）：1 = 默认亮度；0 = 思考时不额外发光；
   * 大于 1 越亮。影响面板/立柱的自发光强度增益。
   */
  thinkGlowStrength: number;
}

interface DataPersonState extends DataPersonAnimSettings {
  updateAnim: <K extends keyof DataPersonAnimSettings>(
    key: K,
    value: DataPersonAnimSettings[K],
  ) => void;
  resetAnim: () => void;
}

/** 默认值：上下幅度/深度幅度初始为 0（"静止"，用户要求）；
 *  滑杆范围见 SettingsDialog 的 DATA_PERSON_SLIDERS */
export const DATA_PERSON_DEFAULTS: DataPersonAnimSettings = {
  backgroundEnabled: true,
  waveSpeedBase: 0.07,
  bobAmp: 0,
  depthAmp: 0,
  crossAmp: 1.1,
  glitchEnabled: true,
  glitchMinInterval: 1.2,
  glitchMaxInterval: 2.0,
  glitchRatio: 0.05,
  glitchShift: 0.28,
  thinkGlowColor: '#ff5247',
  thinkGlowStrength: 1.0,
};

export const useDataPersonStore = create<DataPersonState>()(
  persist(
    (set) => ({
      ...DATA_PERSON_DEFAULTS,
      updateAnim: (key, value) => set({ [key]: value }),
      resetAnim: () => set({ ...DATA_PERSON_DEFAULTS }),
    }),
    {
      name: 'data-person-anim',
      storage: createJSONStorage(() => localStorage),
      version: 2,
      // v1：bobAmp/depthAmp 默认改为 0（静止）。迁移把存量用户已持久化的
      // 0.8/1.9 也归零，保证"初始静止"对所有用户生效；
      // v2：新增思考强光颜色/强度（未持久化时自动落默认值，无需特殊处理）
      migrate: (state) => ({ ...(state as object), bobAmp: 0, depthAmp: 0 }),
    }
  )
);
