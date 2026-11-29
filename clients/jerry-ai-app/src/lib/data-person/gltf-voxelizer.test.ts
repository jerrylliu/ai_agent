import { describe, it, expect } from "vitest";

import { derivePillarsFromDepth, VOXELIZER_CONFIG } from "./gltf-voxelizer";

/**
 * 构造 3x2 正面深度场（zWall = -0.2）：
 * - 列 (i=1, j=0)：深度 0.3 → 柱长 = 0.3 - (-0.2) = 0.5
 * - 列 (i=0, j=1)：深度 0.1 → 柱长 = 0.3
 * - 其余列：0（空）→ 短桩
 */
function makeDepth(): Float32Array {
  const nx = 3, ny = 2;
  const d = new Float32Array(nx * ny);
  d[0 * nx + 1] = 0.3; // (i=1, j=0)
  d[1 * nx + 0] = 0.1; // (i=0, j=1)
  return d;
}

describe("derivePillarsFromDepth", () => {
  const v = 0.1;
  const grid = { nx: 3, ny: 2 };
  const origin = { left: -0.15, bottom: 0 };
  const zWall = -0.2;
  const pillars = derivePillarsFromDepth(makeDepth(), grid, origin, zWall, v, 0.5);

  it("柱体总数 = nx * ny", () => {
    expect(pillars.count).toBe(6);
  });

  it("实心柱长 = 正面深度 - 墙面 z", () => {
    const idxOf = (i: number, j: number) => j * grid.nx + i;
    expect(pillars.isSolid[idxOf(1, 0)]).toBe(1);
    expect(pillars.baseLengths[idxOf(1, 0)]).toBeCloseTo(0.5);
    expect(pillars.isSolid[idxOf(0, 1)]).toBe(1);
    expect(pillars.baseLengths[idxOf(0, 1)]).toBeCloseTo(0.3);
  });

  it("空柱为短桩且不标记实心", () => {
    const idxOf = (i: number, j: number) => j * grid.nx + i;
    expect(pillars.isSolid[idxOf(2, 1)]).toBe(0);
    expect(pillars.baseLengths[idxOf(2, 1)]).toBeCloseTo(
      VOXELIZER_CONFIG.stubLength,
    );
  });

  it("柱体坐标按网格步长排列（列中心）", () => {
    const idxOf = (i: number, j: number) => j * grid.nx + i;
    expect(pillars.xs[idxOf(0, 0)]).toBeCloseTo(origin.left + 0.5 * v);
    expect(pillars.xs[idxOf(2, 0)]).toBeCloseTo(origin.left + 2.5 * v);
    expect(pillars.ys[idxOf(1, 1)]).toBeCloseTo(origin.bottom + 1.5 * v);
  });

  it("所有颜色分量在 [0,1]", () => {
    for (let c = 0; c < pillars.colors.length; c++) {
      expect(pillars.colors[c]).toBeGreaterThanOrEqual(0);
      expect(pillars.colors[c]).toBeLessThanOrEqual(1);
    }
  });
});
