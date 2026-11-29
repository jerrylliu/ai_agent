/**
 * gltf-voxelizer.ts - glTF 人体模型体素化（针雕墙生成器）
 *
 * 流程：
 * 1. GLTFLoader 加载人体模型，蒙皮烘焙（bind pose → 静态世界空间几何），
 *    归一化（面向 +Z、身高统一、脚底贴地、水平居中）
 * 2. 软件光栅化：把所有三角形投影到 XY 柱体网格上，逐格记录正面最大 Z
 *    （取代 Raycaster——柱长只需要正面深度，无需 3D 实心体素；
 *    且 28k 三角形光栅化只需毫秒级，彻底消除射线扫描的卡顿）
 * 3. 每列柱长 = 正面深度 - 墙面 z → 五官深度差异直接表现为柱体凸出高度，
 *    人脸浮雕从墙面浮现；空位保持极短桩体构成底噪墙面
 *
 * 人脸特写（faceMode）：体素网格只覆盖头部区域，分辨率提升到 faceRows 行，
 * 网格坐标最后仿射映射到墙面（x/y 等比铺满、深度归一化）。
 *
 * 输出扁平数组供 InstancedMesh 逐实例驱动（柱体几何用单位深度 Box，
 * 实际 Z 长度由 instanceMatrix 的 scale.z 给出）。
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

// ==================== CONFIG（关键参数集中管理） ====================

export const VOXELIZER_CONFIG = {
  /** 全身模式网格步长（柱体排布间距，模型空间） */
  voxelSize: 0.1,
  /** 全身模式柱体截面渲染边长（小于 voxelSize，留缝更透气） */
  pillarCross: 0.072,
  /** 柱体截面占网格间距的比例（人脸模式据此自动计算截面） */
  pillarFill: 0.88,
  /** 人体归一化目标身高（世界单位） */
  targetHeight: 5.2,
  /** 针雕墙总宽/总高（世界单位） */
  wallWidth: 9.5,
  wallHeight: 7.2,
  /** 墙体网格底边 y（人体脚底为 y=0） */
  wallBottomY: -1.2,
  /** 墙面 z 位置 = 模型 bbox.min.z - wallPadding（全身模式） */
  wallPadding: 0.22,
  /** 空柱（无人体）长度 */
  stubLength: 0.07,
  /** 头部特写：只保留头部体素（y ∈ [headMinRatio, headMaxRatio] × 身高），
   *  并将头部区域放大铺满墙 → 人脸特写效果 */
  faceMode: true,
  /** 头部占全身高度的比例区间（头顶=1.0，脖子≈0.86，留缓冲含发型） */
  headMinRatio: 0.84,
  headMaxRatio: 1.02,
  /** 人脸模式墙面网格行数（决定柱体密度，132 行 ≈ 102×132 ≈ 13500 根柱） */
  faceRows: 132,
  /** 人脸模式浮雕深度：柱长归一化后的最大凸出量（世界单位） */
  faceReliefDepth: 1.35,
  /** 人脸模式浮雕深度：最浅凸出量（避免轮廓处柱体消失） */
  faceReliefMin: 0.15,
  /** 人脸模式墙面 z 位置（柱体从该处向 +Z 凸出） */
  faceZWall: -2.0,
  /** 基础红 #ff1f3d / 边缘暗红 / 边缘暗蓝 / 扫描青 / 空柱暗色 */
  baseColor: [1.0, 0.122, 0.239] as const,
  edgeRed: [0.45, 0.06, 0.11] as const,
  edgeBlue: [0.12, 0.15, 0.45] as const,
  scanColor: [0.25, 0.95, 1.0] as const,
  stubColor: [0.09, 0.03, 0.07] as const,
} as const;

// ==================== 程序化方块面板（faceMode 专用） ====================

/**
 * 方块面板参数——全部可调。
 * 用户最终方案：放弃人脸/面具造型，改为正方形面板（正视即正方体立面），
 * 由 rows × rows 个矩形块铺满，每个块在 Hook 中做极度缓慢的浮动 + 变大动画。
 */
export const CUBE_CONFIG = {
  /** 面板边长（正方形，世界单位）——桌面端 1.83（用户要求体积缩到 2.9 时代的
   *  1/4：2.9 / ∛4 ≈ 1.83）；移动端保持原样 5.8（isMobileCubeSize() 运行时选择） */
  size: 1.83,
  /** 面板中心 y（墙面世界坐标）——2.3→2.8：与欢迎文字组合后中点对齐屏幕垂直中心 */
  centerY: 2.8,
  /** 每边矩形块数量（rows × rows，48 → 约 2300 块） */
  rows: 48,
  /** 矩形块基础 Z 深度（世界单位，动画时在此基础上伸缩） */
  baseDepth: 1.1,
} as const;

/** 移动端（粗指针设备）面板边长：保持改造前原样 */
export const CUBE_CONFIG_MOBILE_SIZE = 5.8;

/** 运行时面板边长：手机端原样 5.8，桌面端缩小版 2.9 */
export function isMobileCubeSize(): number {
  if (
    typeof window !== 'undefined' &&
    window.matchMedia('(pointer: coarse)').matches
  ) {
    return CUBE_CONFIG_MOBILE_SIZE;
  }
  return CUBE_CONFIG.size;
}

/**
 * 程序化生成方块面板针雕墙（faceMode 专用，不依赖 glTF 模型）
 *
 * 在面板范围内铺满 rows × rows 网格，每格一根矩形块：
 * 块的 Z 深度统一为 baseDepth（动画由 Hook 逐实例驱动），
 * 颜色沿用中心亮/边缘暗的红色径向渐变。
 */
export function buildCubeWall(): VoxelWallData {
  const C = VOXELIZER_CONFIG;
  const K = CUBE_CONFIG;
  const nx = K.rows;
  const ny = K.rows;
  const count = nx * ny;
  const xs = new Float32Array(count);
  const ys = new Float32Array(count);
  const baseLengths = new Float32Array(count);
  const isSolid = new Uint8Array(count);
  const colors = new Float32Array(count * 3);
  // 面板边长按设备运行时选择（手机端保持原样 5.8，桌面端 2.9）
  const panelSize = isMobileCubeSize();
  const cell = panelSize / K.rows;
  const left = -panelSize / 2;
  const bottom = K.centerY - panelSize / 2;

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const idx = j * nx + i;
      const x = left + (i + 0.5) * cell;
      const y = bottom + (j + 0.5) * cell;
      xs[idx] = x;
      ys[idx] = y;
      isSolid[idx] = 1;
      baseLengths[idx] = K.baseDepth;
      pillarColor(x, y, panelSize / 2, colors, idx * 3);
    }
  }

  return {
    xs,
    ys,
    baseLengths,
    isSolid,
    colors,
    count,
    zWall: C.faceZWall,
    crossSize: cell * C.pillarFill,
    animStyle: 'block',
    disposeModel: () => {}, // 程序化生成，无模型资源
    panelSize,
  };
}

/** 柱体数组（供 InstancedMesh 逐实例驱动） */
export interface PillarArrays {
  /** 柱体中心 x（世界坐标） */
  xs: Float32Array;
  /** 柱体中心 y（世界坐标） */
  ys: Float32Array;
  /** 实心柱长度（正面深度 - 墙面）；空柱 = stubLength */
  baseLengths: Float32Array;
  /** 是否人体柱（1=实心 / 0=空桩） */
  isSolid: Uint8Array;
  /** 基础颜色（n*3，实心：中心亮红→边缘暗红/暗蓝；空柱：暗色） */
  colors: Float32Array;
  /** 柱体总数 */
  count: number;
}

/** 针雕墙数据（含墙面 z、柱体截面尺寸与模型资源释放句柄） */
export interface VoxelWallData extends PillarArrays {
  /** 墙面世界 z（所有柱体从该处向 +Z 凸出） */
  zWall: number;
  /** 柱体截面渲染边长（Hook 用它构建 BoxGeometry） */
  crossSize: number;
  /** 动画风格：block=方块面板（极度缓慢浮动+变大）/ relief=浮雕呼吸 */
  animStyle: 'block' | 'relief';
  /** 释放 glTF 模型的几何/材质/纹理 */
  disposeModel: () => void;
  /** 面板实际边长（运行时按设备选择，供立柱颜色映射等复用） */
  panelSize: number;
}

/** 加载进度回调（stage=loading 时 progress 为 0~1，voxelizing 时为 null） */
export type VoxelizerProgress = (
  stage: 'loading' | 'voxelizing' | 'done',
  progress: number | null,
  detail?: string,
) => void;

/** 柱体颜色：中心亮红 → 边缘暗红/暗蓝噪声混色（马赛克色斑）。
 *  导出供 Hook 给立柱环配色（与方块墙同一色系） */
export function pillarColor(
  x: number,
  y: number,
  halfWidth: number,
  out: Float32Array,
  idx: number,
): void {
  const C = VOXELIZER_CONFIG;
  const t = Math.min(1, Math.abs(x) / Math.max(halfWidth, 1e-4));
  const n = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  const noise = n - Math.floor(n);
  const er = C.edgeRed[0] + (C.edgeBlue[0] - C.edgeRed[0]) * noise;
  const eg = C.edgeRed[1] + (C.edgeBlue[1] - C.edgeRed[1]) * noise;
  const eb = C.edgeRed[2] + (C.edgeBlue[2] - C.edgeRed[2]) * noise;
  out[idx] = C.baseColor[0] + (er - C.baseColor[0]) * t;
  out[idx + 1] = C.baseColor[1] + (eg - C.baseColor[1]) * t;
  out[idx + 2] = C.baseColor[2] + (eb - C.baseColor[2]) * t;
}

/**
 * 从正面深度场推导柱体数组（纯函数，便于单测）
 *
 * @param colDepth 每列正面最大 z（nx*ny，0 = 该列无几何覆盖）
 * @param grid 网格二维尺寸
 * @param origin 网格世界原点（左/底）
 * @param zWall 墙面 z（柱长 = colDepth - zWall）
 * @param voxelSize 网格步长
 * @param halfWidth 色彩渐变归一化用的半宽
 */
export function derivePillarsFromDepth(
  colDepth: Float32Array,
  grid: { nx: number; ny: number },
  origin: { left: number; bottom: number },
  zWall: number,
  voxelSize: number,
  halfWidth: number,
): PillarArrays {
  const { nx, ny } = grid;
  const count = nx * ny;
  const xs = new Float32Array(count);
  const ys = new Float32Array(count);
  const baseLengths = new Float32Array(count);
  const isSolid = new Uint8Array(count);
  const colors = new Float32Array(count * 3);
  const C = VOXELIZER_CONFIG;

  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const idx = j * nx + i;
      const x = origin.left + (i + 0.5) * voxelSize;
      const y = origin.bottom + (j + 0.5) * voxelSize;
      xs[idx] = x;
      ys[idx] = y;

      const depth = colDepth[idx];
      if (depth > 0) {
        isSolid[idx] = 1;
        // 柱长 = 正面深度 - 墙面 → 五官/轮廓从墙凸出
        baseLengths[idx] = Math.max(depth - zWall, 0.02);
        pillarColor(x, y, halfWidth, colors, idx * 3);
      } else {
        // 空柱：极短桩体 + 暗色，构成墙面底噪
        baseLengths[idx] = C.stubLength;
        colors[idx * 3] = C.stubColor[0];
        colors[idx * 3 + 1] = C.stubColor[1];
        colors[idx * 3 + 2] = C.stubColor[2];
      }
    }
  }
  return { xs, ys, baseLengths, isSolid, colors, count };
}

/**
 * 加载 glTF 模型并体素化为针雕墙
 * @param modelUrl 模型 URL（Vite ?url 导入）
 * @param onProgress 进度回调（模型下载字节进度 / 光栅化阶段）
 */
export async function buildVoxelWall(
  modelUrl: string,
  onProgress?: VoxelizerProgress,
): Promise<VoxelWallData> {
  const C = VOXELIZER_CONFIG;

  // 方块面板模式：程序化生成（不加载 glTF 模型），毫秒级完成。
  if (C.faceMode) {
    const data = buildCubeWall();
    onProgress?.('done', 1, `${data.count} 个矩形块`);
    return data;
  }

  // 模型下载（GLTFLoader 的 onProgress 提供字节级进度）
  const loader = new GLTFLoader();
  const gltf = await new Promise<{ scene: THREE.Group }>((resolve, reject) => {
    loader.load(
      modelUrl,
      (result) => resolve(result),
      (xhr) => {
        const p = xhr.total > 0 ? xhr.loaded / xhr.total : null;
        onProgress?.('loading', p);
      },
      (err) => {
        const detail =
          err instanceof Error
            ? err.message
            : typeof err === 'object' && err && 'message' in err
              ? String((err as { message: unknown }).message)
              : '未知错误';
        reject(new Error(`模型加载失败: ${detail}`));
      },
    );
  });
  const root = gltf.scene;
  onProgress?.('voxelizing', null, '蒙皮烘焙');

  // ==================== 蒙皮烘焙（关键步骤） ====================

  // 蒙皮烘焙：此模型是 SkinnedMesh（真实形状来自骨骼变换），
  // 不能直接用 Box3.setFromObject（不应用蒙皮 → 包围盒≈0 → 归一化爆炸）。
  // 在 bind pose 下把蒙皮顶点烘焙为静态世界空间几何，
  // 后续归一化/包围盒/光栅化全部基于烘焙结果。
  root.updateMatrixWorld(true);
  const bakedGroup = new THREE.Group();
  const bakedMeshes: THREE.Mesh[] = [];
  const _v = new THREE.Vector3();
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    if (!m.isMesh || !m.geometry?.getAttribute('position')) return;
    const pos = m.geometry.getAttribute('position');
    const out = new Float32Array(pos.count * 3);

    const skinned = m as unknown as THREE.SkinnedMesh;
    if (skinned.isSkinnedMesh) {
      // GLTF 规范：蒙皮网格的节点变换必须被忽略（顶点 ∈ 骨骼全局空间）。
      // 实测（three 真实矩阵数学探针）：本模型骨骼静止姿态 = 绑定姿态，
      // raw 顶点即为标准 T-pose 人形（1.46 宽 × 1.66 高 × 0.39 深）；
      // 而网格节点 "Ch03" 自带 0.01 缩放 + 旋转矩阵，任何形式的
      // bindMatrix 共轭（Σ·M·p）都会把人形搅成退化碎片。
      // 因此蒙皮网格直接采用 raw 顶点作为世界空间 bind 几何。
      for (let i = 0; i < pos.count; i++) {
        out[i * 3] = pos.getX(i);
        out[i * 3 + 1] = pos.getY(i);
        out[i * 3 + 2] = pos.getZ(i);
      }
    } else {
      // 普通 mesh：直接变换到世界空间
      for (let i = 0; i < pos.count; i++) {
        _v.fromBufferAttribute(pos, i).applyMatrix4(m.matrixWorld);
        out[i * 3] = _v.x;
        out[i * 3 + 1] = _v.y;
        out[i * 3 + 2] = _v.z;
      }
    }

    const staticGeo = new THREE.BufferGeometry();
    staticGeo.setAttribute('position', new THREE.BufferAttribute(out, 3));
    if (m.geometry.index) staticGeo.setIndex(m.geometry.index.clone());
    const staticMesh = new THREE.Mesh(staticGeo);
    staticMesh.matrixAutoUpdate = false;
    bakedGroup.add(staticMesh);
    bakedMeshes.push(staticMesh);
  });

  // ==================== 归一化 ====================

  const applyBox = () => {
    bakedGroup.updateMatrixWorld(true);
    return new THREE.Box3().setFromObject(bakedGroup);
  };
  let box = applyBox();
  let size = box.getSize(new THREE.Vector3());
  // 模型侧对相机（深度 > 宽度）→ 转 90° 让正面朝 +Z（相机方向）
  if (size.z > size.x * 1.05) {
    bakedGroup.rotation.y = Math.PI / 2;
    box = applyBox();
    size = box.getSize(new THREE.Vector3());
  }
  bakedGroup.scale.setScalar(C.targetHeight / size.y);
  box = applyBox();
  const center = box.getCenter(new THREE.Vector3());
  bakedGroup.position.x += -center.x;
  bakedGroup.position.y += -box.min.y; // 脚底贴地 y=0
  bakedGroup.position.z += -center.z;  // 水平居中
  box = applyBox();
  size = box.getSize(new THREE.Vector3());

  // ==================== 人脸特写（faceMode） ====================

  // 不对几何做任何缩放变换。正确做法：
  // 扫描头部高度带内的顶点得到精确头部包围盒 →
  // 体素网格只覆盖头部区域（分辨率 faceRows 行）→
  // 最后把网格坐标仿射映射到墙面。
  let faceRemap: {
    cx: number; cy: number; s: number; halfW: number;
  } | null = null;
  let gridBox = box;
  let vGrid = C.voxelSize; // 模型空间网格步长
  if (C.faceMode) {
    const yLo = box.min.y + C.headMinRatio * size.y;
    const yHi = Math.min(box.min.y + C.headMaxRatio * size.y, box.max.y);
    const headBox = new THREE.Box3();
    const _hv = new THREE.Vector3();
    for (const sm of bakedMeshes) {
      const p = sm.geometry.getAttribute('position');
      for (let i = 0; i < p.count; i++) {
        _hv.fromBufferAttribute(p, i).applyMatrix4(sm.matrixWorld);
        if (_hv.y >= yLo && _hv.y <= yHi) headBox.expandByPoint(_hv);
      }
    }
    const headSize = headBox.getSize(new THREE.Vector3());
    if (headSize.x < 1e-3 || headSize.y < 1e-3) {
      throw new Error(
        `人脸特写: 头部区域为空（y 带 ${yLo.toFixed(2)}~${yHi.toFixed(2)}）`,
      );
    }
    // 头部区域 → 墙面：x/y 等比铺满墙（保持五官不变形）
    const s = Math.min(
      (C.wallWidth * 0.95) / headSize.x,
      (C.wallHeight * 0.95) / headSize.y,
    );
    // 模型空间网格步长 = 头高 / faceRows → 墙面间距 = wallHeight*0.95/faceRows
    vGrid = headSize.y / C.faceRows;
    faceRemap = {
      cx: (headBox.min.x + headBox.max.x) / 2,
      cy: (headBox.min.y + headBox.max.y) / 2,
      s,
      halfW: headSize.x / 2,
    };
    gridBox = headBox;
    console.info(
      `[DataPerson] 人脸特写: 头部 bbox ${headSize.x.toFixed(2)}/${headSize.y.toFixed(2)}/${headSize.z.toFixed(2)}，步长 ${vGrid.toFixed(4)}，映射 ${s.toFixed(1)}x`,
    );
  }

  // ==================== 柱体网格（二维） ====================

  // 人脸模式：网格覆盖头部区域外扩 1 格；全身模式：覆盖整面墙
  const margin = faceRemap ? vGrid : 0;
  const wallLeft = faceRemap ? gridBox.min.x - margin : -C.wallWidth / 2;
  const wallBottom = faceRemap ? gridBox.min.y - margin : C.wallBottomY;
  const gridW = faceRemap
    ? gridBox.max.x - gridBox.min.x + margin * 2
    : C.wallWidth;
  const gridH = faceRemap
    ? gridBox.max.y - gridBox.min.y + margin * 2
    : C.wallHeight;
  const nx = Math.max(2, Math.round(gridW / vGrid));
  const ny = Math.max(2, Math.round(gridH / vGrid));
  const zWall = gridBox.min.z - C.wallPadding;

  // ---- 软件光栅化：三角形投影到 XY 网格，逐格记录正面最大 z ----
  // 柱长只需要正面深度（面向 +Z 的正面轮廓），不需要 3D 实心体素；
  // 28k 三角形 × 平均数格覆盖 ≈ 毫秒级，无射线扫描的卡顿问题
  const colDepth = new Float32Array(nx * ny);
  {
    let triDone = 0;
    let triTotal = 0;
    for (const sm of bakedMeshes) {
      const idx = sm.geometry.getIndex();
      triTotal += idx ? idx.count / 3 : sm.geometry.getAttribute('position').count / 3;
    }
    const nextFrame = () =>
      new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));

    // 烘焙 mesh 的 position 是模型空间原始数据，网格是世界坐标（归一化后），
    // 投影前必须应用 matrixWorld 把顶点变换到世界空间，否则两套坐标系
    // 错位 → 三角形全部落在网格外 → 光栅化 0 命中
    const _a = new THREE.Vector3();
    const _b = new THREE.Vector3();
    const _c = new THREE.Vector3();

    // 分批执行：时间片预算 12ms/帧（光栅化总量小，通常 1~2 帧完成）
    for (const sm of bakedMeshes) {
      const geo = sm.geometry;
      const pos = geo.getAttribute('position');
      const index = geo.getIndex();
      const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);
      const batchStart = performance.now();
      for (let t = 0; t < triCount; t++) {
        const ia = index ? index.getX(t * 3) : t * 3;
        const ib = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const ic = index ? index.getX(t * 3 + 2) : t * 3 + 2;
        _a.fromBufferAttribute(pos, ia).applyMatrix4(sm.matrixWorld);
        _b.fromBufferAttribute(pos, ib).applyMatrix4(sm.matrixWorld);
        _c.fromBufferAttribute(pos, ic).applyMatrix4(sm.matrixWorld);
        const ax = _a.x, ay = _a.y, az = _a.z;
        const bx = _b.x, by = _b.y, bz = _b.z;
        const cx = _c.x, cy = _c.y, cz = _c.z;

        // 三角形 XY 包围盒 → 覆盖的网格单元范围
        const minX = Math.min(ax, bx, cx);
        const maxX = Math.max(ax, bx, cx);
        const minY = Math.min(ay, by, cy);
        const maxY = Math.max(ay, by, cy);
        const i0 = Math.max(0, Math.floor((minX - wallLeft) / vGrid));
        const i1 = Math.min(nx - 1, Math.floor((maxX - wallLeft) / vGrid));
        const j0 = Math.max(0, Math.floor((minY - wallBottom) / vGrid));
        const j1 = Math.min(ny - 1, Math.floor((maxY - wallBottom) / vGrid));
        if (i1 < i0 || j1 < j0) continue;

        // 重心坐标（带符号面积，兼容任意绕向）
        const area2 = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
        if (Math.abs(area2) < 1e-9) continue;

        for (let j = j0; j <= j1; j++) {
          const py = wallBottom + (j + 0.5) * vGrid;
          for (let i = i0; i <= i1; i++) {
            const px = wallLeft + (i + 0.5) * vGrid;
            // 点在三角形内测试（含轻微容差，避免边界缝隙漏格）
            const l1 = ((px - ax) * (cy - ay) - (py - ay) * (cx - ax)) / area2;
            const l2 = ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / area2;
            const l0 = 1 - l1 - l2;
            if (l0 < -0.02 || l1 < -0.02 || l2 < -0.02) continue;
            const z = l0 * az + l1 * bz + l2 * cz;
            const cell = j * nx + i;
            if (z > colDepth[cell]) colDepth[cell] = z;
          }
        }

        triDone++;
        if (performance.now() - batchStart >= 12) {
          onProgress?.('voxelizing', triDone / triTotal, '光栅化正面深度');
          await nextFrame();
        }
      }
    }
  }

  // ==================== 推导柱体 ====================

  const pillars = derivePillarsFromDepth(
    colDepth,
    { nx, ny },
    { left: wallLeft, bottom: wallBottom },
    zWall,
    vGrid,
    faceRemap ? faceRemap.halfW : Math.max(size.x / 2, 1e-4),
  );

  // 柱体截面：全身模式用配置值；人脸模式按墙面间距自动计算
  let crossSize = C.pillarCross;
  let renderZWall = zWall;

  // 人脸模式：把头部网格坐标仿射映射到墙面
  //（x/y 等比铺满、居中到墙中心；柱长归一化为固定浮雕深度，
  //  此前按缩放系数放大导致柱长 4+ 世界单位、透视下呈放射烟花状）
  if (faceRemap) {
    const { cx, cy, s } = faceRemap;
    const wallCenterY = C.wallBottomY + C.wallHeight / 2;
    // 面部深度区间归一化：head 总深度含后脑勺（占比大且无特征），
    // 直接全局归一化会把五官压进几个百分点的柱长差里（糊成圆块）。
    // 只取实心柱的 [minDepth, maxDepth]（正面轮廓的深度范围），
    // 鼻尖=1、鬓角边缘≈0，再用幂曲线拉大中间调对比 → 浮雕五官可读
    let minD = Infinity;
    let maxD = -Infinity;
    for (let i = 0; i < pillars.count; i++) {
      if (!pillars.isSolid[i]) continue;
      const d = pillars.baseLengths[i];
      if (d < minD) minD = d;
      if (d > maxD) maxD = d;
    }
    const span = Math.max(maxD - minD, 1e-4);
    for (let i = 0; i < pillars.count; i++) {
      pillars.xs[i] = (pillars.xs[i] - cx) * s;
      pillars.ys[i] = (pillars.ys[i] - cy) * s + wallCenterY;
      if (pillars.isSolid[i]) {
        const t = Math.min(
          1,
          Math.max(0, (pillars.baseLengths[i] - minD) / span),
        );
        // 幂曲线 <1 提亮中间调：眼窝/鼻翼的高度差被放大
        const shaped = Math.pow(t, 0.75);
        pillars.baseLengths[i] = C.faceReliefMin + shaped * C.faceReliefDepth;
      }
    }
    renderZWall = C.faceZWall;
    // 墙面间距（世界单位）× 填充率 → 柱体截面
    crossSize = (vGrid * s) * C.pillarFill;
  }

  // 诊断：光栅化覆盖数为 0 说明几何不在网格范围内（比例/朝向/烘焙问题），
  // 抛错让上层显示失败原因而不是静默渲染一面空墙
  const solidCount = pillars.isSolid.reduce((s, v) => s + v, 0);
  if (solidCount === 0) {
    const gSize = gridBox.getSize(new THREE.Vector3());
    throw new Error(
      `体素化未命中${C.faceMode ? '头部' : '人体'}（网格 ${nx}x${ny}，bbox ${gSize.x.toFixed(2)}/${gSize.y.toFixed(2)}/${gSize.z.toFixed(2)}）`,
    );
  }
  onProgress?.('done', 1, `${solidCount} 根柱体`);

  /** 释放模型资源（卸载时调用，避免 GPU 泄漏） */
  const disposeModel = () => {
    // 烘焙静态几何是新建的，必须单独释放
    for (const sm of bakedMeshes) sm.geometry.dispose();
    // 原始模型：几何 + 材质 + 纹理
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      m.geometry?.dispose();
      const mat = m.material as THREE.Material | THREE.Material[];
      const mats = Array.isArray(mat) ? mat : [mat];
      for (const mm of mats) {
        const anyMat = mm as unknown as Record<string, unknown>;
        for (const key of Object.keys(anyMat)) {
          const tex = anyMat[key] as THREE.Texture | undefined;
          if (tex && (tex as THREE.Texture).isTexture) tex.dispose();
        }
        mm?.dispose();
      }
    });
  };

  return { ...pillars, zWall: renderZWall, crossSize, animStyle: 'relief', disposeModel, panelSize: isMobileCubeSize() };
}
