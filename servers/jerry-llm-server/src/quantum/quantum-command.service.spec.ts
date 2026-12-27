/**
 * QuantumCommandService 单测：Mock LLM 结构化输出，验证解析契约与错误边界
 */

import { InternalServerErrorException } from '@nestjs/common';
import { QuantumCommandService } from './quantum-command.service.js';
import type { QuantumCommandResult } from './quantum-command.schema.js';

jest.mock('../fundamentals/model-provider.js', () => ({
  buildModelConfig: jest.fn(() => ({ modelName: 'test-model' })),
  createRateLimitedLLM: jest.fn(),
  getCurrentModelId: jest.fn(() => 'test-model'),
}));

jest.mock('../fundamentals/logger.js', () => ({
  logger: {
    debug: jest.fn(),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

/** withStructuredOutput 的可编程 mock：由各用例注入返回值/异常 */
const invokeMock = jest.fn();

beforeEach(() => {
  invokeMock.mockReset();
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { createRateLimitedLLM } = require('../fundamentals/model-provider.js') as {
    createRateLimitedLLM: jest.Mock;
  };
  createRateLimitedLLM.mockReturnValue({
    withStructuredOutput: jest.fn(() => ({ invoke: invokeMock })),
  });
});

const BELL_STATE_RESULT: QuantumCommandResult = {
  isQuantumCommand: true,
  reply: '已为你搭建贝尔态：两个 qubit 处于最大纠缠，测量只会得到 000 或 011 各约 50%。',
  ops: [
    { op: 'addGate', gateType: 'H', qubit: 0, column: 0 },
    { op: 'addGate', gateType: 'CNOT', qubit: 0, column: 1 },
  ],
};

describe('QuantumCommandService', () => {
  let service: QuantumCommandService;

  beforeEach(() => {
    service = new QuantumCommandService();
  });

  it('量子指令：透传 LLM 结构化结果（贝尔态 ops）', async () => {
    invokeMock.mockResolvedValue({ parsed: BELL_STATE_RESULT });

    const result = await service.command({
      message: '帮我搭一个贝尔态',
      gates: [],
    });

    expect(result).toEqual(BELL_STATE_RESULT);
    expect(invokeMock).toHaveBeenCalledTimes(1);
  });

  it('非量子消息：isQuantumCommand=false 且 ops 为空，原样透传', async () => {
    const smallTalk: QuantumCommandResult = {
      isQuantumCommand: false,
      reply: '我是量子线路助手，试试说"搭一个贝尔态"。',
      ops: [],
    };
    invokeMock.mockResolvedValue({ parsed: smallTalk });

    const result = await service.command({
      message: '今天天气怎么样',
      gates: [{ id: 'g1', type: 'H', qubit: 0, column: 0 }],
    });

    expect(result.isQuantumCommand).toBe(false);
    expect(result.ops).toEqual([]);
  });

  it('LLM 调用失败：抛 InternalServerErrorException（可观察，不静默吞错）', async () => {
    invokeMock.mockRejectedValue(new Error('LLM timeout'));

    await expect(
      service.command({ message: '搭一个贝尔态', gates: [] }),
    ).rejects.toThrow(InternalServerErrorException);
  });

  it('LLM 返回非法结构（schema 校验失败）：同样抛 InternalServerErrorException', async () => {
    invokeMock.mockResolvedValue({ parsed: { isQuantumCommand: 'yes', reply: 42 } });

    await expect(
      service.command({ message: '搭一个贝尔态', gates: [] }),
    ).rejects.toThrow(InternalServerErrorException);
  });
});
