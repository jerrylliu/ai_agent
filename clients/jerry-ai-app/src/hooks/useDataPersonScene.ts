/**
 * useDataPersonScene.ts - 针雕数字人背景场景 Hook
 *
 * 视觉方案：glTF 人体模型 → Raycaster 三方向体素化 → InstancedMesh
 * 细长柱体网格墙，只逐帧改变每根柱子的 Z 长度——三维针雕效果，
 * 人体轮廓从墙面凸出，配合呼吸波、循环扫描线、Bloom 与 RGB 分离故障。
 *
 * 交互与联动：
 * - 鼠标移动轻微影响呼吸波相位（window 级监听，容器不拦截聊天 UI）
 * - 对话阶段（idle/active）驱动波速/扫描速度/亮度，lerp 平滑过渡
 * - glitch 固定每 2~4 秒随机触发：5% 体素瞬间位移 + 变青蓝，0.1 秒恢复
 * - 消息数变化触发胸口汇聚脉冲（消息"流入"数据人体内）
 *
 * 资源管理：页面不可见暂停 rAF；卸载时完整 dispose；失败降级静态图。
 */

import { useEffect, useRef, useState } from 'react';
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import {
  buildVoxelWall,
  VOXELIZER_CONFIG,
  type VoxelWallData,
} from '../lib/data-person/gltf-voxelizer';
import {
  getDynamicParams,
  PERSON_STATIC,
  VISUAL_TUNING,
  type DataPersonPhase,
  type DataPersonDynamicParams,
} from '../lib/data-person/states';
import { useDataPersonStore } from '../stores/data-person-store';
import type { ThemeMode } from './useTheme';
import modelUrl from '../assets/human.glb?url';

/** Hook 入参 */
interface UseDataPersonSceneOptions {
  /** 对话阶段（idle / active），由聊天状态驱动 */
  phase: DataPersonPhase;
  /** 消息数变化键：每次新增消息触发一次胸口脉冲 */
  pulseKey: number;
  /**
   * 应用主题（light=白天 / dark=夜间 / cyberpunk=赛博），由聊天页实时传入。
   * 3D 场景跟随切换：白天整体浅色且无彩色点光；夜间深色房间；
   * 赛博深色 + 地面缝线发光。墙/顶已移除，所有模式只保留地面。
   */
  theme?: ThemeMode;
}

/** Hook 返回值 */
interface UseDataPersonSceneResult {
  /** 容器 ref：canvas 会挂载到该元素内 */
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** true = WebGL/模型加载失败，组件应降级为静态图 */
  fallback: boolean;
  /** 构建进度状态（loading: 模型下载 / building: 体素化），完成与失败均为 null */
  status: { stage: 'loading' | 'building'; percent: number | null; detail?: string } | null;
  /** 构建失败原因（界面可直接展示，null = 无错误） */
  error: string | null;
}

// ==================== 后处理：RGB 分离 + 扫描线 Shader ====================

/**
 * RGB 分离故障效果 Pass（纯色散，无扫描线纹理）
 * uAmount 为 uv 空间的错位量
 */
const RGBShiftScanShader = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    uAmount: { value: new THREE.Vector2(VISUAL_TUNING.rgbShift, 0.0) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform vec2 uAmount;
    varying vec2 vUv;

    void main() {
      // 红蓝通道错位（故障艺术色散）
      float r = texture2D(tDiffuse, vUv + uAmount).r;
      vec2 gb = texture2D(tDiffuse, vUv).gb;
      gl_FragColor = vec4(r, gb, 1.0);
    }
  `,
};

// ==================== glitch 常量（默认值） ====================
// 故障效果：随机选块瞬间位移 + 变青蓝，短暂持续后自动恢复（逐帧重写颜色）。
// 全部参数已接入设置面板「背景动画」区块（data-person-store），实时生效；
// 此处仅保留默认值兜底（store 持久化值优先）。

/** glitch 触发间隔下限（毫秒） */
const GLITCH_MIN_MS_DEFAULT = 1200;
/** glitch 触发间隔上限（毫秒） */
const GLITCH_MAX_MS_DEFAULT = 2000;
/** 单次 glitch 持续时长（毫秒） */
const GLITCH_DURATION_MS = 100;

export function useDataPersonScene(
  options: UseDataPersonSceneOptions,
): UseDataPersonSceneResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [fallback, setFallback] = useState(false);
  const [status, setStatus] = useState<UseDataPersonSceneResult['status']>(null);
  const [error, setError] = useState<string | null>(null);

  // 跨 render 读取最新 props 的 ref（场景只初始化一次）
  const phaseRef = useRef(options.phase);
  const themeRef = useRef<ThemeMode>(options.theme ?? 'dark'); // 主题 → 房间/地面样式
  const pulseRef = useRef(0); // 胸口脉冲强度 1→0 衰减

  // 消息数变化 → 触发胸口脉冲（发送消息 / 收到回复都会"流入"体内）
  useEffect(() => {
    if (options.pulseKey > 0) {
      pulseRef.current = 1;
    }
  }, [options.pulseKey]);

  useEffect(() => {
    phaseRef.current = options.phase;
  }, [options.phase]);

  useEffect(() => {
    themeRef.current = options.theme ?? 'dark';
  }, [options.theme]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let disposed = false;
    let renderer: THREE.WebGLRenderer;
    try {
      renderer = new THREE.WebGLRenderer({
        antialias: false,
        powerPreference: 'high-performance',
      });
    } catch {
      setFallback(true);
      return;
    }

    const dpr = Math.min(window.devicePixelRatio || 1, 1.5);
    renderer.setPixelRatio(dpr);
    const canvas = renderer.domElement;
    canvas.style.width = '100%';
    canvas.style.height = '100%';
    canvas.style.display = 'block';
    container.appendChild(canvas);
    // 僵尸画面防御：StrictMode 双挂载/快速重挂载时，前一个实例的 canvas 若因
    // 时序问题未及时 remove，会残留在 DOM 里定格最后一帧——新实例挂载前
    // 清空容器内所有旧 canvas，保证"画面 = 当前活实例"一一对应
    container.querySelectorAll('canvas').forEach((old) => {
      if (old !== canvas) old.remove();
    });

    // ==================== 场景基础 ====================

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x050810);
    scene.fog = new THREE.FogExp2(0x050810, 0.05);

    const { cameraFov, cameraPosition, cameraLookAt } = PERSON_STATIC;
    const camera = new THREE.PerspectiveCamera(cameraFov, 1, 0.1, 100);
    camera.position.set(...cameraPosition);
    camera.lookAt(...cameraLookAt);

    const updateSize = () => {
      const w = container.clientWidth;
      const h = Math.max(container.clientHeight, 1);
      renderer.setSize(w, h);
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      composer.setSize(w, h);
    };

    // ==================== 灯光 ====================

    // ---- 主题联动状态（light=白天 / dark=夜间 / cyberpunk=赛博） ----
    // 渲染循环检测主题变化后切换灯光/雾/Bloom；null = 首帧强制对齐。
    // 墙/顶已移除，场景只保留地面 + 中央面板
    let lastTheme: ThemeMode | null = null;
    let ambientRef: THREE.AmbientLight | null = null;
    let keyLightRef: THREE.PointLight | null = null; // 红点光（白天切白降亮）
    let rimLightRef: THREE.PointLight | null = null; // 左侧青点光（白天整体移除）
    // 面板辉光反射灯：位于面板正下方，颜色=思考强光色、强度随 thinkA——
    // 发光面板本身不是光源，金属圆盘靠这盏灯"照出"面板的倒影光斑
    let panelGlowLightRef: THREE.PointLight | null = null;

    const ambient = new THREE.AmbientLight(0x223044, 1.6);
    scene.add(ambient);
    ambientRef = ambient;
    const keyLight = new THREE.PointLight(0xff5a70, 30, 0, 2);
    keyLight.position.set(3, 5, 5);
    scene.add(keyLight);
    keyLightRef = keyLight;
    const rimLight = new THREE.PointLight(0x22d3ee, 25, 0, 2);
    rimLight.position.set(-4, 4, -3);
    scene.add(rimLight);
    rimLightRef = rimLight;
    const panelGlowLight = new THREE.PointLight(0xff5247, 0, 14, 2);
    // 面板中心（CUBE_CONFIG.centerY=2.8）略靠前，照亮面板前下方
    panelGlowLight.position.set(0, 2.1, VOXELIZER_CONFIG.faceZWall + 1.2);
    scene.add(panelGlowLight);
    panelGlowLightRef = panelGlowLight;

    // ==================== 金属托盘（面板正下方的凹槽反光底座） ====================
    // 托盘立体感三件套：顶缘高光金属环（外沿亮线）、内腔壁与下沉底面
    // （可见的内沿厚度）、径向渐变接触阴影（落地感）。
    // 当前需求：托盘整体隐藏（TRAY_VISIBLE=false），代码保留便于随时恢复。
    const roomObjects: THREE.Object3D[] = [];
    let discShadowTex: THREE.CanvasTexture | null = null;
    const IS_MOBILE_DEVICE =
      typeof window !== 'undefined' &&
      window.matchMedia('(pointer: coarse)').matches;
    const TRAY_VISIBLE = false;
    if (!IS_MOBILE_DEVICE && TRAY_VISIBLE) {
      const DISC_R = 1.7; // 托盘外半径（由 2.2 缩小）
      const DISC_H = 0.1; // 外沿高度
      const DISC_Z = -0.8; // 后移量：靠近面板（faceZWall=-2.0），恰好对齐 panelGlowLight
      const INNER_R = DISC_R - 0.16; // 内腔半径 → 外沿壁厚 0.16
      const FLOOR_Y = 0.045; // 下沉底面高度（沿顶 0.1 → 露出 0.055 的内沿厚度）

      // 镜面主体材质：高金属度 + 极低粗糙度；环/圆面朝上、外壁朝外，
      // 统一 DoubleSide（内壁背面也要渲染，成本可忽略）
      const discMat = new THREE.MeshStandardMaterial({
        color: 0x0a0c10,
        roughness: 0.08,
        metalness: 0.95,
        side: THREE.DoubleSide,
      });

      // 下沉托盘底面（镜面，光斑落在这里）
      const floorMesh = new THREE.Mesh(
        new THREE.CircleGeometry(INNER_R, 64),
        discMat,
      );
      floorMesh.rotation.x = -Math.PI / 2;
      floorMesh.position.set(0, FLOOR_Y, DISC_Z);
      scene.add(floorMesh);
      roomObjects.push(floorMesh);

      // 外沿顶面（环形）：封住内腔壁与外壁之间的缺口
      const rimTopMesh = new THREE.Mesh(
        new THREE.RingGeometry(INNER_R, DISC_R, 64),
        discMat,
      );
      rimTopMesh.rotation.x = -Math.PI / 2;
      rimTopMesh.position.set(0, DISC_H, DISC_Z);
      scene.add(rimTopMesh);
      roomObjects.push(rimTopMesh);

      // 外壁（开口圆筒侧面）
      const outerWallMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(DISC_R, DISC_R, DISC_H, 64, 1, true),
        discMat,
      );
      outerWallMesh.position.set(0, DISC_H / 2, DISC_Z);
      scene.add(outerWallMesh);
      roomObjects.push(outerWallMesh);

      // 内腔壁（内沿厚度的可见面）：比底面更暗更糙，明暗对比读出"壁厚"
      const innerWallMat = new THREE.MeshStandardMaterial({
        color: 0x05070a,
        roughness: 0.3,
        metalness: 0.85,
        side: THREE.DoubleSide, // 相机看到的是远侧内壁的背面
      });
      const innerWallMesh = new THREE.Mesh(
        new THREE.CylinderGeometry(INNER_R, INNER_R, DISC_H - FLOOR_Y, 64, 1, true),
        innerWallMat,
      );
      innerWallMesh.position.set(0, (DISC_H + FLOOR_Y) / 2, DISC_Z);
      scene.add(innerWallMesh);
      roomObjects.push(innerWallMesh);

      // 高光边：顶缘亮金属环，接住红/青点光与思考辉光 → 托盘边缘一圈亮线
      const rimGlowMesh = new THREE.Mesh(
        new THREE.TorusGeometry(DISC_R, 0.022, 12, 96),
        new THREE.MeshStandardMaterial({
          color: 0x9aa3b2,
          roughness: 0.12,
          metalness: 1.0,
          // 低强度自发光兜底：暗房里没人照时边缘也不会完全隐没
          emissive: 0x11161f,
          emissiveIntensity: 0.6,
        }),
      );
      rimGlowMesh.rotation.x = Math.PI / 2; // Torus 默认立在 XY 平面，放平成水平环
      rimGlowMesh.position.set(0, DISC_H, DISC_Z);
      scene.add(rimGlowMesh);
      roomObjects.push(rimGlowMesh);

      // 地面接触阴影：托盘正下方的径向渐变黑影（透明、不写深度）
      // 白天浅灰背景下接触阴影清晰可见；夜间深色下若隐若现，仍增加下坠感
      const shadowCanvas = document.createElement('canvas');
      shadowCanvas.width = 256;
      shadowCanvas.height = 256;
      const sctx = shadowCanvas.getContext('2d');
      if (sctx) {
        const grad = sctx.createRadialGradient(128, 128, 8, 128, 128, 128);
        grad.addColorStop(0, 'rgba(0,0,0,0.5)');
        grad.addColorStop(0.55, 'rgba(0,0,0,0.25)');
        grad.addColorStop(1, 'rgba(0,0,0,0)');
        sctx.fillStyle = grad;
        sctx.fillRect(0, 0, 256, 256);
      }
      discShadowTex = new THREE.CanvasTexture(shadowCanvas);
      const shadowMesh = new THREE.Mesh(
        new THREE.CircleGeometry(DISC_R * 1.35, 48),
        new THREE.MeshBasicMaterial({
          map: discShadowTex,
          transparent: true,
          depthWrite: false,
        }),
      );
      shadowMesh.rotation.x = -Math.PI / 2;
      shadowMesh.position.set(0, 0.001, DISC_Z);
      shadowMesh.renderOrder = -1; // 先于托盘绘制，避免透明排序抖动
      scene.add(shadowMesh);
      roomObjects.push(shadowMesh);
    }

    // ==================== 氛围元素 ====================
    // 用户要求：除面具柱体外其余全部隐形——无地面网格、无数字雨、
    // 空桩长度归零（渲染循环中处理），背景保持纯深色

    // ==================== 后处理链 ====================

    const composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    const bloomPass = new UnrealBloomPass(
      new THREE.Vector2(1, 1),
      VISUAL_TUNING.bloomStrength,
      VISUAL_TUNING.bloomRadius,
      VISUAL_TUNING.bloomThreshold,
    );
    composer.addPass(bloomPass);
    const rgbPass = new ShaderPass(RGBShiftScanShader);
    composer.addPass(rgbPass);
    updateSize();

    // ==================== 针雕墙（异步构建） ====================

    const C = VOXELIZER_CONFIG;
    let wall: VoxelWallData | null = null;
    let wallMesh: THREE.InstancedMesh | null = null;
    // ---- 思考强光（可调颜色/强度，设置面板驱动） ----
    // uGlowColor/uGlowMix 注入面板着色器：思考时面板自发光从本体色
    // 平滑过渡到设置色（默认 #ff5247）；同步驱动 panelGlowLight 照亮金属地面
    const glowUniforms = {
      uGlowColor: { value: new THREE.Color('#ff5247') },
      uGlowMix: { value: 0 },
    };
    // 设置色缓存：hex 变化才重新 parse，避免每帧 new Color
    let glowColorCache: { hex: string; color: THREE.Color } | null = null;
    const solidIndices: number[] = [];
    let alive = true;

    const buildWall = async () => {
      try {
        const data = await buildVoxelWall(modelUrl, (stage, progress, detail) => {
          if (stage === 'loading') {
            setStatus({ stage: 'loading', percent: progress });
          } else if (stage === 'voxelizing') {
            setStatus({
              stage: 'building',
              percent: progress === null ? null : Math.round(progress * 100),
              detail,
            });
          } else {
            setStatus(null); // done
          }
        });
        if (disposed || !alive) {
          data.disposeModel();
          return;
        }
        wall = data;

        for (let i = 0; i < data.count; i++) {
          if (data.isSolid[i]) solidIndices.push(i);
        }

        // 细长柱体：截面由体素化器按墙面间距给出，单位深度，
        // Z 长度由 instanceMatrix.scale.z 给出
        const geo = new THREE.BoxGeometry(data.crossSize, data.crossSize, 1);
        const mat = new THREE.MeshStandardMaterial({
          color: 0xffffff,
          emissive: 0xffffff,
          emissiveIntensity: 0.6,
          roughness: 0.4,
          metalness: 0.1,
        });
        // 注入：emissive 乘 vColor → 每实例自发光颜色跟随 instanceColor
        //（否则空柱也会泛红光，墙体失去明暗层次）；
        // 思考强光：按 uGlowMix 在本体色与设置发光色（uGlowColor）间插值
        // 注意：r160+ 中 vColor 是 vec4，必须取 .rgb（直接乘 vec3 会编译失败）
        mat.onBeforeCompile = (shader) => {
          shader.uniforms.uGlowColor = glowUniforms.uGlowColor;
          shader.uniforms.uGlowMix = glowUniforms.uGlowMix;
          shader.fragmentShader = shader.fragmentShader
            .replace(
              'void main() {',
              'uniform vec3 uGlowColor;\nuniform float uGlowMix;\nvoid main() {',
            )
            .replace(
              '#include <emissivemap_fragment>',
              '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance *= mix(vColor.rgb, uGlowColor, uGlowMix);',
            );
        };
        wallMesh = new THREE.InstancedMesh(geo, mat, data.count);
        wallMesh.frustumCulled = false;
        wallMesh.instanceColor = new THREE.InstancedBufferAttribute(
          new Float32Array(data.count * 3),
          3,
        );
        scene.add(wallMesh);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        console.error('[DataPerson] 模型加载/体素化失败，降级静态图:', err);
        if (alive) {
          setError(msg);
          setFallback(true);
          setStatus(null);
        }
      }
    };
    void buildWall();

    // ==================== 互动监听 ====================

    let mousePhaseTarget = 0;
    const onPointerMove = (e: PointerEvent) => {
      const nx = (e.clientX / window.innerWidth) * 2 - 1;
      const ny = 1 - (e.clientY / window.innerHeight) * 2;
      mousePhaseTarget = nx * 1.5 + ny * 1.0;
    };
    window.addEventListener('pointermove', onPointerMove, { passive: true });

    // ==================== 渲染循环 ====================

    // performance.now 计时（THREE.Clock 已废弃，避免控制台警告）
    let lastFrameMs = performance.now();
    let raf = 0;
    let running = true;
    let mousePhase = 0;
    let nextGlitchAt =
      performance.now() +
      GLITCH_MIN_MS_DEFAULT +
      Math.random() * (GLITCH_MAX_MS_DEFAULT - GLITCH_MIN_MS_DEFAULT);
    let glitchUntil = 0;
    // 思考强度因子：大模型运行中（phase=active）→ 1，空闲 → 0；
    // 面板三个动画参数在用户设置值与思考增强值之间按此因子插值
    let thinkA = 0;
    let glitchShifts = new Map<number, number>(); // 当前 glitch 的位移表（index → x 位移），结束时自动失效（逐帧重写颜色，恢复无需手工回滚）
    // 每柱随机浮动参数表（首帧按 count 惰性生成）
    let floatRand: Float32Array | null = null;
    const cur: DataPersonDynamicParams = { ...getDynamicParams('idle') };

    // 静态调试模式：URL 加 ?dpStatic=1 冻结全部动画（呼吸波/扫描线/glitch/数字雨），
    // 用于检查体素化的人形轮廓是否正确
    const STATIC_MODE = new URLSearchParams(window.location.search).has('dpStatic');
    const FROZEN_T = 1.234; // 冻结时间点的固定波相位
    const CHEST_Y = 2.9; // 墙面中心（脉冲作用于面板中心，跟随 centerY=2.8 +0.1）
    const glitchC = C.scanColor; // glitch 变色：青蓝

    const tick = () => {
      if (!running || disposed) return;
      raf = requestAnimationFrame(tick);
      const nowMs = performance.now();
      const dt = STATIC_MODE ? 0 : Math.min((nowMs - lastFrameMs) / 1000, 0.1);
      lastFrameMs = nowMs;
      const t = STATIC_MODE ? FROZEN_T : nowMs / 1000;
      const now = performance.now();

      // ---- 阶段参数 lerp 过渡 ----
      const target = getDynamicParams(phaseRef.current);
      cur.waveSpeed += (target.waveSpeed - cur.waveSpeed) * 0.05;
      cur.brightness += (target.brightness - cur.brightness) * 0.05;

      // ---- 思考强度因子：大模型运行（phase=active）→ 1，空闲 → 0 ----
      // 插值系数用较小的 0.04：思考开始/结束时参数渐变约 1~2 秒，不突兀
      const thinkTarget = STATIC_MODE ? 0 : phaseRef.current === 'active' ? 1 : 0;
      thinkA += (thinkTarget - thinkA) * 0.04;

      // ---- glitch 调度（参数来自设置面板，实时生效；开关关闭/静态模式禁用） ----
      const animG = useDataPersonStore.getState();
      const gMinMs = animG.glitchMinInterval * 1000;
      const gMaxMs = Math.max(animG.glitchMinInterval, animG.glitchMaxInterval) * 1000;
      if (
        !STATIC_MODE &&
        animG.glitchEnabled &&
        animG.glitchRatio > 0 &&
        now >= nextGlitchAt &&
        solidIndices.length > 0
      ) {
        glitchShifts = new Map();
        // 随机选取 glitchRatio 比例的块
        const nPick = Math.max(1, Math.round(solidIndices.length * animG.glitchRatio));
        for (let k = 0; k < nPick; k++) {
          const idx = solidIndices[Math.floor(Math.random() * solidIndices.length)];
          glitchShifts.set(idx, (Math.random() - 0.5) * 2 * animG.glitchShift);
        }
        glitchUntil = now + GLITCH_DURATION_MS;
        nextGlitchAt = now + gMinMs + Math.random() * (gMaxMs - gMinMs);
      }
      const glitchActive = now < glitchUntil;

      // ---- 鼠标相位 / 脉冲衰减 / 自发光 ----
      if (!STATIC_MODE) {
        mousePhase += (mousePhaseTarget - mousePhase) * 0.06;
      }
      pulseRef.current = Math.max(0, pulseRef.current - dt * 1.2);

      // ==================== 主题联动（light=白天 / dark=夜间 / cyberpunk=赛博） ====================
      // 白天：整体浅色 + 环境光白光柔和 + 红/青点光压暗且左侧青光整盏移除
      // + Bloom 压低 + 去雾；夜间/赛博：深色场景
      if (lastTheme !== themeRef.current) {
        lastTheme = themeRef.current;
        const mode = lastTheme;
        const isLight = mode === 'light';
        const isCyber = mode === 'cyberpunk';
        if (ambientRef) {
          ambientRef.color.setHex(isLight ? 0xf4f6fa : 0x223044);
          ambientRef.intensity = isLight ? 0.5 : 1.6;
        }
        // 红点光白天切中性白并大幅压暗（金属圆盘反照率高，防过曝）
        if (keyLightRef) {
          keyLightRef.color.setHex(isLight ? 0xffffff : 0xff5a70);
          keyLightRef.intensity = isLight ? 4 : 30;
        }
        // 左侧青点光白天整盏移除（用户要求：白天左侧光源很突兀）
        if (rimLightRef) rimLightRef.visible = !isLight;
        // Bloom：白天压低防浅色场景过曝；夜间/赛博也压低（0.55 → 0.35，
        // 发光面板叠 Bloom 曾把整块面板晕成红色光球）
        bloomPass.strength = isLight ? 0.18 : 0.35;
        // 场景背景同步：白天浅灰，夜间/赛博深色（canvas 全覆盖不露底）
        (scene.background as THREE.Color).setHex(isLight ? 0xbfc6cf : 0x050810);
        scene.fog = isLight ? null : new THREE.FogExp2(0x050810, 0.05);
        void isCyber;
      }

      // 思考中强光：颜色/强度由设置面板调节（data-person-store）。
      // 颜色经 uGlowMix 注入面板着色器（thinkA=1 时发光色=设置色）；
      // 强度倍率驱动面板 emissiveIntensity 增益，波动项带轻微脉动
      const dpGlow = useDataPersonStore.getState();
      if (!glowColorCache || glowColorCache.hex !== dpGlow.thinkGlowColor) {
        glowColorCache = {
          hex: dpGlow.thinkGlowColor,
          color: new THREE.Color(dpGlow.thinkGlowColor),
        };
      }
      glowUniforms.uGlowColor.value.copy(glowColorCache.color);
      glowUniforms.uGlowMix.value = thinkA;
      // 思考强光增益：默认强度 1.0 时峰值约 1.65（原 2.2 过曝成红团，压半）
      const thinkGlow =
        1 + thinkA * (dpGlow.thinkGlowStrength * 0.55 * (1.0 + Math.sin(t * 6.0) * 0.18));
      // 面板辉光反射灯：颜色随设置色、强度随思考强度脉动——金属圆盘靠它
      // 照出面板倒影光斑（26 → 9：原强度叠 Bloom 把整个下半屏染成红雾）
      if (panelGlowLightRef) {
        panelGlowLightRef.color.copy(glowColorCache.color);
        panelGlowLightRef.intensity =
          thinkA * dpGlow.thinkGlowStrength * 2 * (1 + Math.sin(t * 6.0) * 0.15);
      }

      if (wallMesh && wall) {
        const mat = wallMesh.material as THREE.MeshStandardMaterial;
        mat.emissiveIntensity =
          VISUAL_TUNING.emissiveIntensity * cur.brightness * thinkGlow;

        const { xs, ys, baseLengths, isSolid, colors, count, zWall } = wall;
        const matrixArray = wallMesh.instanceMatrix.array as Float32Array;
        const colorArray = wallMesh.instanceColor!.array as Float32Array;
        const pulse = pulseRef.current;

        // 呼吸波：wall 数据首次可用时预生成每柱随机参数表——
        // 每个矩形块独立随机相位/幅度（用户要求：块各自上下浮动，不是整片波浪）
        if (!floatRand || floatRand.length !== count * 4) {
          floatRand = new Float32Array(count * 4); // [相位1, 相位2, 相位3, 幅度系数]
          for (let i = 0; i < count; i++) {
            floatRand[i * 4] = Math.random() * Math.PI * 2;
            floatRand[i * 4 + 1] = Math.random() * Math.PI * 2;
            floatRand[i * 4 + 2] = Math.random() * Math.PI * 2;
            // 幅度系数 0.35~1.0：每块浮动幅度随机
            floatRand[i * 4 + 3] = 0.35 + Math.random() * 0.65;
          }
        }
        // 动画风格：block=方块面板；relief=浮雕呼吸
        const blockAnim = wall.animStyle === 'block';
        // 设置面板实时参数（每帧读一次 getState，开销极低，滑杆拖动即时生效）
        const anim = useDataPersonStore.getState();
        // ---- 思考中参数增强（大模型运行时体现"正在思考"） ----
        // 三个参数在用户设置值与增强值之间按 thinkA 插值，渐入渐出：
        // 浮动频率 → 5（滑杆最大）；深度幅度 → 2（滑杆最大）；
        // 上下幅度 → 0.05（用户指定；注意低于默认 0.8，思考中垂直升降变轻微，
        // 主体观感是高频浮动 + 深度伸缩）
        const waveEff = anim.waveSpeedBase + (5 - anim.waveSpeedBase) * thinkA;
        const depthEff = anim.depthAmp + (2 - anim.depthAmp) * thinkA;
        const bobEff = anim.bobAmp + (0.05 - anim.bobAmp) * thinkA;
        // 基础波速：方块用插值后的设置值 / 浮雕 0.85
        const waveBase = STATIC_MODE ? 0 : blockAnim ? waveEff : 0.85;
        // 互质频率比（约 0.7 : 1.0 : 1.53），叠加后近似非周期噪声
        const f1 = t * waveBase * cur.waveSpeed;
        const f2 = t * waveBase * cur.waveSpeed * 1.43;
        const f3 = t * waveBase * cur.waveSpeed * 0.68;
        // 波形驱动强度：静态模式下 offset 恒 0.5（柱体半伸出）
        const waveAmp = STATIC_MODE ? 0 : 1;

        for (let i = 0; i < count; i++) {
          const x = xs[i];
          const y = ys[i];
          const p4 = i * 4;

          // 每块独立浮动：三频叠加 × 各自随机相位（互不相干，块各自上下涨缩）
          const noise =
            Math.sin(f1 + floatRand[p4]) * 0.5 +
            Math.sin(f2 + floatRand[p4 + 1]) * 0.3 +
            Math.sin(f3 + floatRand[p4 + 2]) * 0.2;
          // 三路随机相位叠加经常互相抵消（noise 通常只有 ±0.3），
          // 放大回 [-1,1] 全区间（系数按权重和 1.0 归一）
          const offset = 0.5 + noise * 0.5 * waveAmp * floatRand[p4 + 3] * 2.2;
          // 垂直升降 = "上下浮动"的主体：相机近正对墙面，Z 伸缩的屏幕位移
          // 只有几像素（被透视压缩），快慢差异肉眼无法分辨；
          // 块沿 Y 整体升降 ±bobAmp（屏幕数十像素），浮动频率变化才可感知
          const bob =
            Math.sin(f1 + floatRand[p4]) *
            bobEff *
            waveAmp *
            floatRand[p4 + 3];

          // 柱体动画（两种风格）：
          // block（方块面板）——Z 深度伸缩 + 截面变大缩小（0.62~1.04 倍），
          //   波速 0.14 极度缓慢；相邻块相位不同，此起彼伏
          // relief（浮雕）——±6% 轻微呼吸；空桩长度归零（完全隐形）
          let len = 0;
          let sx = 1;
          let sy = 1;
          if (isSolid[i]) {
            if (blockAnim) {
              // Z 深度与截面在基准值 ± 幅度/2 区间涨缩（幅度来自设置面板，实时生效）
              // 深度基准 1.1：幅度 1.9 时块长在 0.15~2.05 倍伸缩（下限钳到 0.02 防负值/翻转）
              len = Math.max(
                baseLengths[i] * 0.02,
                baseLengths[i] * (1.1 - depthEff / 2 + offset * depthEff),
              );
              // 截面基准 0.8：幅度 1.1 时截面在 0.25~1.35 倍缩放（钳到 0.04 防消失/翻转）
              const sc = Math.max(0.04, 0.8 - anim.crossAmp / 2 + offset * anim.crossAmp);
              sx = sc;
              sy = sc;
            } else {
              len = baseLengths[i] * (0.94 + offset * 0.12);
            }
          }

          let r = colors[i * 3];
          let g = colors[i * 3 + 1];
          let b = colors[i * 3 + 2];
          let px = x;

          // glitch：瞬间位移 + 变青蓝（持续期内生效，过后随逐帧重写自动恢复）
          if (glitchActive) {
            const shift = glitchShifts.get(i);
            if (shift !== undefined) {
              px = x + shift;
              r = glitchC[0];
              g = glitchC[1];
              b = glitchC[2];
            }
          }

          // 胸口脉冲：消息"流入"时的膨胀波（只作用于人体柱）
          if (pulse > 0 && isSolid[i]) {
            const dx = x;
            const dy = y - CHEST_Y;
            len *= 1 + Math.exp(-(dx * dx + dy * dy) * 0.35) * pulse * 0.8;
          }

          // 直接写矩阵：单位深度几何 × scale.z = len（block 模式同时缩放截面 sx/sy），
          // 柱心在墙面 + len/2；y 位置叠加垂直升降偏移 bob（仅方块模式）
          const mi = i * 16;
          matrixArray[mi] = sx;
          matrixArray[mi + 5] = sy;
          matrixArray[mi + 10] = len;
          matrixArray[mi + 15] = 1;
          matrixArray[mi + 12] = px;
          matrixArray[mi + 13] = y + (blockAnim ? bob : 0);
          matrixArray[mi + 14] = zWall + len / 2;

          colorArray[i * 3] = r;
          colorArray[i * 3 + 1] = g;
          colorArray[i * 3 + 2] = b;
        }
        wallMesh.instanceMatrix.needsUpdate = true;
        wallMesh.instanceColor!.needsUpdate = true;
      }

      composer.render();
    };
    raf = requestAnimationFrame(tick);

    // ---- 页面不可见暂停 / 恢复 ----
    const onVisibilityChange = () => {
      if (document.hidden) {
        running = false;
        cancelAnimationFrame(raf);
      } else if (!running) {
        running = true;
        lastFrameMs = performance.now(); // 丢弃暂停累积的间隔
        raf = requestAnimationFrame(tick);
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);

    const resizeObserver = new ResizeObserver(() => updateSize());
    resizeObserver.observe(container);

    // ---- 卸载清理 ----
    return () => {
      disposed = true;
      alive = false;
      running = false;
      cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      document.removeEventListener('visibilitychange', onVisibilityChange);
      window.removeEventListener('pointermove', onPointerMove);
      if (wallMesh) {
        wallMesh.geometry.dispose();
        (wallMesh.material as THREE.Material).dispose();
        wallMesh.dispose();
      }
      // 金属托盘（geometry/材质各自 dispose）
      for (const obj of roomObjects) {
        if (obj instanceof THREE.Mesh) {
          obj.geometry.dispose();
          (obj.material as THREE.Material).dispose();
        }
      }
      // 接触阴影的渐变纹理（material.dispose 不释放 map，需单独释放）
      discShadowTex?.dispose();
      if (wall) wall.disposeModel();
      bloomPass.dispose();
      rgbPass.dispose();
      composer.dispose();
      renderer.dispose();
      canvas.remove();
    };
    // 场景只初始化一次；阶段/脉冲通过 ref 与独立 effect 传入
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return { containerRef, fallback, status, error };
}
