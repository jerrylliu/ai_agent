/**
 * 量子线路编辑器领域类型与常量
 *
 * 定位：UI prototype with mock data, not a quantum simulator。
 * 核心设计：逻辑坐标 (qubit, column) 是唯一真相源，React Flow 的像素坐标
 * 只是它的派生投影（见 lib/quantum/layout.ts）——撤销/重做因此可以退化为
 * 纯数据快照替换，不涉及任何坐标运算回放。
 */

/** qubit 线数量（q0/q1/q2） */
export const NUM_QUBITS = 3;
/** 基态数量 = 2^NUM_QUBITS（|000⟩ ~ |111⟩） */
export const NUM_STATES = 8;
/** 线路最大列数（时间步），挤开级联超出此列的门会被移除 */
export const MAX_COLUMNS = 16;
/** 历史栈上限（past 段），防止长时间编辑内存无限增长 */
export const MAX_HISTORY = 50;

/** 支持的量子门类型；CNOT 为双比特门（控制位 + 目标位），其余为单比特门 */
export type GateType = 'H' | 'X' | 'Y' | 'Z' | 'CNOT' | 'M';

/** 面板门配置：渲染 GatePanel 瓦片与 GateNode 样式的单一来源 */
export interface GateMeta {
  type: GateType;
  /** 面板/节点上显示的符号 */
  symbol: string;
  /** 中文名称 */
  label: string;
  /** 是否双比特门（占两条 qubit 线） */
  isTwoQubit: boolean;
  /** 一句话物理含义（大白话，面试讲解用） */
  description: string;
}

export const GATE_META_LIST: GateMeta[] = [
  { type: 'H', symbol: 'H', label: 'Hadamard', isTwoQubit: false, description: '把确定的 0/1 变成对半叠加态' },
  { type: 'X', symbol: 'X', label: 'NOT', isTwoQubit: false, description: '取反：0 变 1，1 变 0' },
  { type: 'Y', symbol: 'Y', label: 'Pauli-Y', isTwoQubit: false, description: '另一种绕 Y 轴的翻转操作' },
  { type: 'Z', symbol: 'Z', label: 'Pauli-Z', isTwoQubit: false, description: '绕 Z 轴的相位翻转' },
  { type: 'CNOT', symbol: '●⊕', label: 'CNOT', isTwoQubit: true, description: '控制位为 1 时翻转目标位' },
  { type: 'M', symbol: 'M', label: 'Measure', isTwoQubit: false, description: '测量：叠加态坍缩为确定值' },
];

export const GATE_TYPES: GateType[] = GATE_META_LIST.map((g) => g.type);

/** 自定义 MIME 类型：标识"来自门面板的拖拽数据"（面板与画布共享） */
export const GATE_DND_MIME = 'application/x-quantum-gate';

/** 单个门实例：CNOT 的 qubit 字段指控制位行，目标位 = qubit + 1 */
export interface GateInstance {
  id: string;
  type: GateType;
  /** 所在 qubit 行（0 起） */
  qubit: number;
  /** 所在列（时间步，0 起） */
  column: number;
}

/** 线路快照：撤销/重做历史栈的最小单元（纯数据，可整体替换） */
export interface CircuitSnapshot {
  gates: GateInstance[];
}

/** Run 参数（由 JSON schema 配置驱动渲染的动态表单产出） */
export interface RunParams {
  /** 测量次数：影响概率分布的量化精度 */
  shots: number;
  /** 随机种子：同线路 + 同种子 → 同一组结果（确定性可复现） */
  seed: number;
}

/** 概率分布项：state 为 '000'~'111' 比特串（低位在前：q0 是最右位） */
export interface ProbabilityItem {
  state: string;
  probability: number;
}

/** 态矢量项：幅值 ∝ sqrt(概率)，相位由种子确定性生成 */
export interface StateVectorItem {
  state: string;
  real: number;
  imag: number;
}

/** 热力图数据点：qubit 行 × 基态列，值为该基态下该 qubit 的概率贡献 */
export interface HeatmapPoint {
  qubit: number;
  stateIndex: number;
  value: number;
}

/** 一次 Run 的完整结果：三个可视化视图共用同一份确定性数据 */
export interface RunResult {
  probabilities: ProbabilityItem[];
  stateVector: StateVectorItem[];
  heatmap: HeatmapPoint[];
  params: RunParams;
}

// ==================== AI 量子指令（与后端 quantum-command.schema.ts 对应） ====================

/** 清空线路操作 */
export interface QuantumClearOp {
  op: 'clear';
}

/** 添加单个门：CNOT 的 qubit 字段指控制位行，目标位 = qubit + 1 */
export interface QuantumAddGateOp {
  op: 'addGate';
  gateType: GateType;
  qubit: number;
  column: number;
}

/** 画布操作序列单元（前端按序应用到 quantum-circuit-store） */
export type QuantumOp = QuantumClearOp | QuantumAddGateOp;

/** POST /quantum/command 响应：AI 解析结果（操作序列 + 物理解读） */
export interface QuantumCommandResultDto {
  /** false = 普通消息，前端应回落普通聊天链路 */
  isQuantumCommand: boolean;
  /** 给用户的中文回复（含物理解读） */
  reply: string;
  /** 按序执行的画布操作 */
  ops: QuantumOp[];
}
