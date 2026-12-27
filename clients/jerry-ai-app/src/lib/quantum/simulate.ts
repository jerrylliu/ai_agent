/**
 * 模拟结果生成：真实态矢量模拟 + shots 统计采样
 *
 * 三视图数据管线（与物理语义一一对应）：
 * 1. 态矢量演化（state-vector.ts 的酉矩阵门序列）
 * 2. 概率 = 玻恩规则 |振幅|²
 * 3. 概率分布 = shots 次测量采样的统计直方图（带真实统计噪声，
 *    shots 越小噪声越大——与真机行为一致）
 * 4. 态矢量视图 = 采样前的振幅本身（全局相位旋转使峰值态为实正——
 *    全局相位不可观测，该旋转是合法的规范选择）
 * 5. 热力图 = 同一概率数据的第三种读法
 *
 * 确定性：采样随机数由 线路内容 hash ⊕ 用户种子 派生（mulberry32），
 * 同线路 + 同种子永远同一组结果，可复现、可 diff
 */

import {
  type GateInstance,
  type RunParams,
  type RunResult,
  NUM_QUBITS,
  NUM_STATES,
} from '@/types/quantum';
import { evolveStateVector } from './state-vector';

/** mulberry32 种子化伪随机数：同 seed 永远产出同一序列 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 线路内容 hash（FNV-1a）：门序列排序后签名 → 32bit 数字，作为种子成分 */
export function hashCircuit(gates: GateInstance[]): number {
  const sig = [...gates]
    .sort(
      (a, b) =>
        a.column - b.column || a.qubit - b.qubit || a.id.localeCompare(b.id),
    )
    .map((g) => `${g.type}:${g.qubit}:${g.column}`)
    .join('|');
  let h = 2166136261;
  for (let i = 0; i < sig.length; i++) {
    h ^= sig.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** 比特串：基态序号 → '000'~'111'（q0 为最右位） */
function toBitString(s: number): string {
  return s.toString(2).padStart(NUM_QUBITS, '0');
}

function round4(v: number): number {
  return Math.round(v * 10000) / 10000;
}

/**
 * 由当前线路生成 Run 结果：真实态矢量演化 + shots 采样。
 * 三个视图从同一份演化结果派生，保证数字自洽。
 */
export function simulateCircuit(
  gates: GateInstance[],
  params: RunParams,
): RunResult {
  // ===== 1. 态矢量演化（真实量子力学）=====
  const amps = evolveStateVector(gates);

  // ===== 2. 玻恩规则：概率 = |振幅|²（浮点安全归一化）=====
  const probs = amps.map((a) => a.re * a.re + a.im * a.im);
  const norm = probs.reduce((acc, p) => acc + p, 0) || 1;
  const idealProbs = probs.map((p) => p / norm);

  // ===== 3. shots 采样：逐次测量的多项式统计（shots 越小噪声越大）=====
  const rand = mulberry32(hashCircuit(gates) ^ Math.imul(params.seed, 2654435761));
  const shots = Math.max(1, Math.round(params.shots));
  const counts = new Array<number>(NUM_STATES).fill(0);
  const cumulative = idealProbs.reduce<number[]>((acc, p, i) => {
    acc.push((acc[i - 1] ?? 0) + p);
    return acc;
  }, []);
  cumulative[NUM_STATES - 1] = 1; // 浮点尾部修正，保证最后一档兜底
  for (let shot = 0; shot < shots; shot++) {
    const r = rand();
    let s = 0;
    while (s < NUM_STATES - 1 && r > cumulative[s]) s++;
    counts[s]++;
  }
  const probabilities = idealProbs.map((_p, s) => ({
    state: toBitString(s),
    probability: counts[s] / shots,
  }));

  // ===== 4. 态矢量视图：振幅本身，全局相位旋转使峰值态为实正 =====
  const peak = idealProbs.reduce(
    (best, p, s) => (p > idealProbs[best] ? s : best),
    0,
  );
  const phase = Math.atan2(amps[peak].im, amps[peak].re);
  const cos = Math.cos(phase);
  const sin = Math.sin(phase);
  const stateVector = amps.map((a, s) => ({
    state: toBitString(s),
    // 旋转 -phase：re' = re·cos + im·sin，im' = im·cos - re·sin
    real: round4(a.re * cos + a.im * sin),
    imag: round4(a.im * cos - a.re * sin),
  }));

  // ===== 5. 热力图：同一概率数据的第三种读法（qubit 行 × 基态列），
  // 值 = 该基态概率 ×（该 qubit 在此基态下为 1 ? 1 : 0.12） =====
  const heatmap: RunResult['heatmap'] = [];
  for (let q = 0; q < NUM_QUBITS; q++) {
    for (let s = 0; s < NUM_STATES; s++) {
      const bit = (s >> q) & 1;
      heatmap.push({
        qubit: q,
        stateIndex: s,
        value: round4(probabilities[s].probability * (bit ? 1 : 0.12)),
      });
    }
  }

  return { probabilities, stateVector, heatmap, params };
}
