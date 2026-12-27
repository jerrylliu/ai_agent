/**
 * 3 比特态矢量模拟引擎（真实量子力学演化，非 mock）
 *
 * 物理模型：
 * - n 比特态 = 2^n 个复数振幅（本工程 n=3 → 8 个），初始 |000⟩
 * - 门 = 酉矩阵作用在振幅上，按列序（时间步）依次施加；
 *   同列不同 qubit 的门相互对易，列内按 qubit 序应用是物理等价的
 *   （且 UI 的占格约束已保证同列的 CNOT 与其覆盖行的门不会共存）
 * - 测量（M 门）不在此处塌缩振幅：测量发生在 Run 采样阶段（见 simulate.ts），
 *   线路视图保持非破坏性，便于反复 Run 对比
 *
 * 复杂度边界：2^n 指数增长——n≤10 实时可算（KB 级内存），
 * n≥26 需 GB 级内存与分钟级耗时，这正是真实量子云平台存在的意义。
 * 本工程 UI 固定 3 比特，计算量可忽略，无设备适配需求。
 */

import { type GateInstance, NUM_STATES } from '@/types/quantum';

export interface Amplitude {
  re: number;
  im: number;
}

/** 初始态 |000⟩：仅基态 0 的振幅为 1 */
export function initialState(): Amplitude[] {
  const amps: Amplitude[] = Array.from({ length: NUM_STATES }, () => ({
    re: 0,
    im: 0,
  }));
  amps[0] = { re: 1, im: 0 };
  return amps;
}

/** i·z */
function mulI(z: Amplitude): Amplitude {
  return { re: -z.im, im: z.re };
}

/** -i·z */
function mulNegI(z: Amplitude): Amplitude {
  return { re: z.im, im: -z.re };
}

/** X 门：交换 |0⟩/|1⟩ 振幅（比特翻转） */
function applyX(amps: Amplitude[], q: number): void {
  for (let s = 0; s < NUM_STATES; s++) {
    if (((s >> q) & 1) === 0) {
      const partner = s ^ (1 << q);
      [amps[s], amps[partner]] = [amps[partner], amps[s]];
    }
  }
}

/** Y 门：|0⟩ → i|1⟩，|1⟩ → -i|0⟩（绕 Y 轴翻转，引入虚部相位） */
function applyY(amps: Amplitude[], q: number): void {
  for (let s = 0; s < NUM_STATES; s++) {
    if (((s >> q) & 1) === 0) {
      const partner = s ^ (1 << q);
      const a0 = amps[s];
      const a1 = amps[partner];
      amps[s] = mulNegI(a1);
      amps[partner] = mulI(a0);
    }
  }
}

/** Z 门：给 |1⟩ 分量加 π 相位（取负） */
function applyZ(amps: Amplitude[], q: number): void {
  for (let s = 0; s < NUM_STATES; s++) {
    if (((s >> q) & 1) === 1) {
      amps[s] = { re: -amps[s].re, im: -amps[s].im };
    }
  }
}

/** H 门：½[[1,1],[1,-1]]，制造对半叠加 */
function applyH(amps: Amplitude[], q: number): void {
  const inv = Math.SQRT1_2;
  for (let s = 0; s < NUM_STATES; s++) {
    if (((s >> q) & 1) === 0) {
      const partner = s ^ (1 << q);
      const a0 = amps[s];
      const a1 = amps[partner];
      amps[s] = {
        re: (a0.re + a1.re) * inv,
        im: (a0.im + a1.im) * inv,
      };
      amps[partner] = {
        re: (a0.re - a1.re) * inv,
        im: (a0.im - a1.im) * inv,
      };
    }
  }
}

/**
 * CNOT 门：控制位为 1 时翻转目标位（产生纠缠的唯一途径）。
 * 实现：所有控制位=1 的基态对 (s, s^(1<<t)) 互换振幅，
 * s^(1<<t) > s 保证每对只交换一次
 */
function applyCnot(amps: Amplitude[], control: number, target: number): void {
  for (let s = 0; s < NUM_STATES; s++) {
    if (((s >> control) & 1) === 1 && (s ^ (1 << target)) > s) {
      const partner = s ^ (1 << target);
      [amps[s], amps[partner]] = [amps[partner], amps[s]];
    }
  }
}

/**
 * 态矢量演化：按 (column, qubit) 序施加全部门，返回最终振幅。
 * 振幅模方和恒为 1（酉性），浮点误差由上层归一化兜底
 */
export function evolveStateVector(gates: GateInstance[]): Amplitude[] {
  const amps = initialState();
  const ordered = [...gates].sort(
    (a, b) => a.column - b.column || a.qubit - b.qubit,
  );
  for (const g of ordered) {
    switch (g.type) {
      case 'X':
        applyX(amps, g.qubit);
        break;
      case 'Y':
        applyY(amps, g.qubit);
        break;
      case 'Z':
        applyZ(amps, g.qubit);
        break;
      case 'H':
        applyH(amps, g.qubit);
        break;
      case 'CNOT':
        applyCnot(amps, g.qubit, g.qubit + 1);
        break;
      case 'M':
        // 测量延迟到 Run 采样阶段（见 simulate.ts），此处不塌缩
        break;
    }
  }
  return amps;
}
