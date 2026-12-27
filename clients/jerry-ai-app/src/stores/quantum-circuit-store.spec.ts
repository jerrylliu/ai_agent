/**
 * quantum-circuit-store 核心动作单测（zustand store 直接调用）
 * 聚焦 AI 指令链路新增的 clearCircuit：清空进历史、可 undo 整体还原
 */

import { beforeEach, describe, expect, it } from 'vitest';
import { useQuantumCircuitStore } from './quantum-circuit-store';

describe('quantum-circuit-store clearCircuit', () => {
  beforeEach(() => {
    // 直接重置到空线路 + 空历史（zustand setState），保证用例起点干净
    useQuantumCircuitStore.setState({
      present: { gates: [] },
      past: [],
      future: [],
      selectedGateId: null,
      lastRun: null,
    });
  });

  it('清空非空线路：present 为空且进入历史栈', () => {
    const s = useQuantumCircuitStore.getState();
    s.addGate('H', 0, 0);
    s.addGate('CNOT', 0, 1);
    expect(useQuantumCircuitStore.getState().present.gates).toHaveLength(2);

    useQuantumCircuitStore.getState().clearCircuit();

    const after = useQuantumCircuitStore.getState();
    expect(after.present.gates).toHaveLength(0);
    expect(after.selectedGateId).toBeNull();
    // clear 本身提交了一个快照（addGate 两次 + clear 一次）
    expect(after.past.length).toBeGreaterThanOrEqual(1);
  });

  it('清空后 undo 一次整体还原（AI 指令重搭场景）', () => {
    const s = useQuantumCircuitStore.getState();
    s.addGate('H', 0, 0);
    useQuantumCircuitStore.getState().clearCircuit();
    expect(useQuantumCircuitStore.getState().present.gates).toHaveLength(0);

    useQuantumCircuitStore.getState().undo();
    expect(useQuantumCircuitStore.getState().present.gates).toHaveLength(1);
    expect(useQuantumCircuitStore.getState().present.gates[0].type).toBe('H');
  });

  it('空线路调用 clear：无操作、不产生历史', () => {
    const pastBefore = useQuantumCircuitStore.getState().past.length;
    useQuantumCircuitStore.getState().clearCircuit();
    const after = useQuantumCircuitStore.getState();
    expect(after.present.gates).toHaveLength(0);
    expect(after.past.length).toBe(pastBefore);
  });
});
