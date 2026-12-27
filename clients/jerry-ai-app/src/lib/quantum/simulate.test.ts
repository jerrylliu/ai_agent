/**
 * simulate 确定性 mock 数据测试：确定性可复现、X 翻转峰值、H 摊平分布、shots 量化
 */
import { describe, expect, it } from 'vitest';
import type { GateInstance } from '@/types/quantum';
import { mulberry32, simulateCircuit } from './simulate';

function gate(
  id: string,
  type: GateInstance['type'],
  qubit: number,
  column: number,
): GateInstance {
  return { id, type, qubit, column };
}

const DEFAULT_PARAMS = { shots: 1024, seed: 42 };

function argmaxProbability(
  result: ReturnType<typeof simulateCircuit>,
): string {
  let best = result.probabilities[0];
  for (const p of result.probabilities) {
    if (p.probability > best.probability) best = p;
  }
  return best.state;
}

describe('mulberry32 确定性', () => {
  it('同 seed 产出完全相同的随机序列', () => {
    const a = mulberry32(123);
    const b = mulberry32(123);
    for (let i = 0; i < 100; i++) {
      expect(a()).toBe(b());
    }
  });
});

describe('simulateCircuit', () => {
  it('空线路：100% 集中于 |000⟩', () => {
    const r = simulateCircuit([], DEFAULT_PARAMS);
    const zero = r.probabilities.find((p) => p.state === '000')!;
    expect(zero.probability).toBe(1);
    expect(
      r.probabilities.filter((p) => p.state !== '000').every((p) => p.probability === 0),
    ).toBe(true);
  });

  it('确定性：同线路 + 同种子 → 结果完全一致；种子不同 → 抖动不同', () => {
    const gates = [gate('1', 'H', 0, 0), gate('2', 'CNOT', 0, 1)];
    const r1 = simulateCircuit(gates, DEFAULT_PARAMS);
    const r2 = simulateCircuit([...gates], DEFAULT_PARAMS);
    expect(JSON.stringify(r1)).toBe(JSON.stringify(r2));

    const r3 = simulateCircuit(gates, { shots: 1024, seed: 7 });
    expect(JSON.stringify(r1)).not.toBe(JSON.stringify(r3));
  });

  it('X 门翻转峰值基态：X(q0) 后峰值从 000 变 001', () => {
    const r = simulateCircuit([gate('1', 'X', 0, 0)], DEFAULT_PARAMS);
    expect(argmaxProbability(r)).toBe('001');
  });

  it('X 门作用于 q1：峰值变 010', () => {
    const r = simulateCircuit([gate('1', 'X', 1, 0)], DEFAULT_PARAMS);
    expect(argmaxProbability(r)).toBe('010');
  });

  it('H 门越多分布越平：3 个 H 的最大概率显著低于 1 个 H', () => {
    const oneH = simulateCircuit([gate('1', 'H', 0, 0)], DEFAULT_PARAMS);
    const threeH = simulateCircuit(
      [gate('1', 'H', 0, 0), gate('2', 'H', 1, 1), gate('3', 'H', 2, 2)],
      DEFAULT_PARAMS,
    );
    const maxOne = Math.max(...oneH.probabilities.map((p) => p.probability));
    const maxThree = Math.max(
      ...threeH.probabilities.map((p) => p.probability),
    );
    expect(maxThree).toBeLessThan(maxOne);
  });

  it('shots 量化：概率都是 1/shots 的整数倍', () => {
    const r = simulateCircuit(
      [gate('1', 'H', 0, 0)],
      { shots: 128, seed: 42 },
    );
    for (const p of r.probabilities) {
      expect(Math.abs(p.probability * 128 - Math.round(p.probability * 128)))
        .toBeLessThan(1e-9);
    }
  });

  it('贝尔态：H+CNOT 产生纠缠，|000⟩ 与 |011⟩ 各约 50%，其余恒为 0', () => {
    const r = simulateCircuit(
      [gate('1', 'H', 0, 0), gate('2', 'CNOT', 0, 1)],
      DEFAULT_PARAMS,
    );
    const p = (state: string) =>
      r.probabilities.find((x) => x.state === state)!.probability;
    expect(p('000')).toBeGreaterThan(0.4);
    expect(p('000')).toBeLessThan(0.6);
    expect(p('011')).toBeGreaterThan(0.4);
    expect(p('011')).toBeLessThan(0.6);
    // 不可能出现的基态采样计数为 0（纠缠约束）
    expect(
      r.probabilities.filter((x) => !['000', '011'].includes(x.state)).every(
        (x) => x.probability === 0,
      ),
    ).toBe(true);
  });

  it('Y 门：|000⟩ → i|001⟩，峰值移到 |001⟩，全局相位规范后峰值态为实正', () => {
    const r = simulateCircuit([gate('1', 'Y', 0, 0)], DEFAULT_PARAMS);
    expect(argmaxProbability(r)).toBe('001');
    const s001 = r.stateVector.find((s) => s.state === '001')!;
    // 峰值态被全局相位旋转规范为实正（全局相位不可观测，规范选择合法）
    expect(s001.real).toBe(1);
    expect(s001.imag).toBe(0);
  });

  it('三个视图数据自洽：态矢量幅值平方和 ≈ 1（复数模长平方 = 概率）', () => {
    const r = simulateCircuit(
      [gate('1', 'H', 0, 0), gate('2', 'X', 1, 1)],
      DEFAULT_PARAMS,
    );
    const norm = r.stateVector.reduce(
      (acc, s) => acc + s.real * s.real + s.imag * s.imag,
      0,
    );
    expect(norm).toBeCloseTo(1, 1);
    // 热力图 3 qubit × 8 基态 = 24 个点
    expect(r.heatmap).toHaveLength(24);
    expect(r.heatmap.every((h) => h.value >= 0 && h.value <= 1)).toBe(true);
  });

  it('热力图与概率分布同源：每个 (qubit,state) 点的概率成分一致', () => {
    const r = simulateCircuit([gate('1', 'H', 0, 0)], DEFAULT_PARAMS);
    for (let q = 0; q < 3; q++) {
      for (let s = 0; s < 8; s++) {
        const point = r.heatmap.find(
          (h) => h.qubit === q && h.stateIndex === s,
        )!;
        const bit = (s >> q) & 1;
        const expected =
          r.probabilities[s].probability * (bit ? 1 : 0.12);
        expect(point.value).toBeCloseTo(expected, 3);
      }
    }
  });
});
