/**
 * quantum-circuit-store 测试：历史栈（撤销/重做/上限）、挤开整体还原、
 * 选中态同步、moveGate 幂等、run 确定性
 *
 * 测试间通过 zustand setState 直接重置，不依赖文件内执行顺序
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { useQuantumCircuitStore } from './quantum-circuit-store';

const store = () => useQuantumCircuitStore.getState();

beforeEach(() => {
  useQuantumCircuitStore.setState({
    present: { gates: [] },
    past: [],
    future: [],
    selectedGateId: null,
    lastRun: null,
  });
});

describe('addGate', () => {
  it('添加门并选中之', () => {
    store().addGate('H', 0, 0);
    const s = store();
    expect(s.present.gates).toHaveLength(1);
    expect(s.selectedGateId).toBe(s.present.gates[0].id);
    expect(s.past).toHaveLength(1);
    expect(s.future).toHaveLength(0);
  });

  it('非法放置被忽略（CNOT 落最后一条线）', () => {
    store().addGate('CNOT', 2, 0);
    expect(store().present.gates).toHaveLength(0);
    expect(store().past).toHaveLength(0);
  });

  it('同格冲突自动挤开：一个动作一次快照', () => {
    store().addGate('H', 0, 0);
    store().addGate('X', 0, 0);
    const s = store();
    expect(s.present.gates).toHaveLength(2);
    expect(s.present.gates[0].column).toBe(1); // 既有门被挤开
    expect(s.present.gates[1].column).toBe(0); // 新门落位
    expect(s.past).toHaveLength(2); // 两次 add，两次快照（每次动作一个）
  });
});

describe('undo / redo', () => {
  it('undo 完整还原（含挤开结果），redo 恢复', () => {
    store().addGate('H', 0, 2);
    store().addGate('X', 0, 2); // 挤开 H 到列 3
    expect(store().present.gates.map((g) => g.column)).toEqual([3, 2]);

    store().undo(); // 撤销 X 的添加：H 回到列 2
    expect(store().present.gates.map((g) => g.column)).toEqual([2]);
    expect(store().future).toHaveLength(1);

    store().redo(); // 重做：挤开整体还原（H 在 3、X 在 2）
    expect(store().present.gates.map((g) => g.column)).toEqual([3, 2]);
    expect(store().future).toHaveLength(0);
  });

  it('空栈时 undo / redo 静默无操作', () => {
    store().undo();
    store().redo();
    expect(store().past).toHaveLength(0);
    expect(store().future).toHaveLength(0);
    expect(store().present.gates).toHaveLength(0);
  });

  it('undo/redo 后新提交清空 future（分叉）', () => {
    store().addGate('H', 0, 0);
    store().undo();
    expect(store().future).toHaveLength(1);
    store().addGate('X', 1, 0);
    expect(store().future).toHaveLength(0);
  });

  it('删除后 undo 恢复门，悬空选中被清理', () => {
    store().addGate('H', 0, 0);
    const id = store().present.gates[0].id;
    store().deleteGate(id);
    expect(store().selectedGateId).toBeNull();
    store().undo();
    expect(store().present.gates).toHaveLength(1);
    expect(store().present.gates[0].id).toBe(id);
  });

  it('撤销重做不残留选中态悬空引用：undo 后选中门不存在则清空', () => {
    store().addGate('H', 0, 0);
    store().addGate('X', 1, 1);
    const xId = store().present.gates[1].id;
    store().selectGate(xId);
    store().undo();
    expect(store().selectedGateId).toBeNull();
  });

  it('历史栈上限 50：FIFO 淘汰最早的快照', () => {
    for (let i = 0; i < 60; i++) {
      store().addGate('H', 0, Math.min(i, 15));
    }
    expect(store().past).toHaveLength(50);
    // 最早 10 步无法撤销
    for (let i = 0; i < 50; i++) {
      store().undo();
    }
    expect(store().past).toHaveLength(0);
    store().undo(); // 第 51 次无效
    expect(store().present.gates).toHaveLength(10);
  });
});

describe('moveGate', () => {
  it('移动到空格：提交历史', () => {
    store().addGate('H', 0, 0);
    const id = store().present.gates[0].id;
    store().moveGate(id, 1, 3);
    const s = store();
    expect(s.present.gates[0]).toMatchObject({ qubit: 1, column: 3 });
    expect(s.past).toHaveLength(2);
  });

  it('原地放下不产生历史', () => {
    store().addGate('H', 0, 0);
    const id = store().present.gates[0].id;
    store().moveGate(id, 0, 0);
    expect(store().past).toHaveLength(1);
  });

  it('移动到被占格：挤开而非覆盖', () => {
    store().addGate('H', 0, 0);
    store().addGate('X', 0, 2);
    const hId = store().present.gates.find((g) => g.type === 'H')!.id;
    store().moveGate(hId, 0, 2);
    const gates = store().present.gates;
    expect(gates.find((g) => g.id === hId)!.column).toBe(2);
    expect(gates.find((g) => g.type === 'X')!.column).toBe(3);
  });

  it('CNOT 移动到无目标位的行：忽略并保持原位', () => {
    store().addGate('CNOT', 0, 0);
    const id = store().present.gates[0].id;
    store().moveGate(id, 2, 3);
    expect(store().present.gates[0]).toMatchObject({ qubit: 0, column: 0 });
    expect(store().past).toHaveLength(1);
  });
});

describe('deleteGate', () => {
  it('删除选中的门清空选中态', () => {
    store().addGate('H', 0, 0);
    const id = store().present.gates[0].id;
    store().deleteGate(id);
    const s = store();
    expect(s.present.gates).toHaveLength(0);
    expect(s.selectedGateId).toBeNull();
  });

  it('删除不存在的门静默无操作', () => {
    store().deleteGate('nonexistent');
    expect(store().past).toHaveLength(0);
  });
});

describe('run', () => {
  it('生成结果且不进入历史栈', () => {
    store().addGate('H', 0, 0);
    store().run({ shots: 512, seed: 42 });
    const s = store();
    expect(s.lastRun).not.toBeNull();
    expect(s.lastRun!.result.probabilities).toHaveLength(8);
    expect(s.lastRun!.params).toEqual({ shots: 512, seed: 42 });
    expect(s.past).toHaveLength(1);
  });

  it('同线路 + 同参数 → 结果确定性可复现', () => {
    store().addGate('H', 0, 0);
    store().run({ shots: 1024, seed: 7 });
    const first = JSON.stringify(store().lastRun);
    store().run({ shots: 1024, seed: 7 });
    expect(JSON.stringify(store().lastRun)).toBe(first);
  });
});
