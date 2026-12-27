/**
 * fundamentals/output-review-pipeline.spec.ts
 *
 * 输出自检管线与 citation-map 协议块协作的单元测试：
 * 1. 审核只针对可见正文，不把合法 citation-map 协议块误判为协议泄漏；
 * 2. 审核通过时原样返回（协议块保留给引用解析器）；
 * 3. 触发重写时协议块不丢失：重写正文回填原协议块，避免引用全部退化为不可定位；
 * 4. 重写模型自己产出协议块时以其为准，不重复追加。
 */
import type { Response } from 'express';

const reviewFinalAnswerMock = jest.fn();
const sendContentResetMock = jest.fn();
const sendContentMock = jest.fn();
const sendReviewResultMock = jest.fn();

jest.mock('./config', () => ({
  config: {
    outputReview: {
      enabled: true,
      model: 'deepseek:deepseek-v4-flash',
      timeoutMs: 15000,
    },
  },
}));

jest.mock('./logger', () => ({
  logger: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
    debug: jest.fn(),
  },
}));

jest.mock('./output-review', () => ({
  reviewFinalAnswer: (...args: unknown[]) =>
    reviewFinalAnswerMock(...args),
  buildRewriteInstruction: () => '请重写回答',
  extractPreservedAssetBlocks: () => '',
  dedupeSalvagedAssetBlocks: (_orig: string, salvaged: string) => salvaged,
  createVisualFenceSuppressor: () => ({
    push: (text: string) => text,
    flush: () => '',
  }),
  isProtocolResidueReason: () => false,
  isContentInvalidReason: () => false,
}));

jest.mock('./sse-writer', () => ({
  sendContentReset: (...args: unknown[]) => sendContentResetMock(...args),
  sendContent: (...args: unknown[]) => sendContentMock(...args),
  sendReviewResult: (...args: unknown[]) => sendReviewResultMock(...args),
}));

jest.mock('./dsml-tool-call', () => ({
  StreamingDsmlSuppressor: class {
    push(text: string): string {
      return text;
    }
    flush(): string {
      return '';
    }
  },
}));

jest.mock('./feishu/feishu-markdown-image', () => ({
  stripMarkdownImages: (text: string) => text,
}));

jest.mock('./stream-text-utils', () => ({
  filterThinkTags: (text: string) => ({ text, inThinkBlock: false }),
}));

type PipelineModule = typeof import('./output-review-pipeline');

interface FakeChunk {
  content: string;
  usage_metadata?: unknown;
}

function makeStreamLLM(chunks: string[]) {
  return {
    stream: jest.fn(async function* (): AsyncGenerator<FakeChunk> {
      for (const c of chunks) {
        yield { content: c };
      }
    }),
  };
}

describe('output-review-pipeline 与 citation-map 协议块', () => {
  const proto =
    '<citation-map>\n{"v":3,"citations":[{"ref":"E1","quote":"原句一"}]}\n</citation-map>';

  beforeEach(() => {
    jest.clearAllMocks();
  });

  function setup(): PipelineModule {
    jest.resetModules();
    return require('./output-review-pipeline') as PipelineModule;
  }

  it('审核入参剥离 citation-map 协议块；通过时原样返回含协议块的 answer', async () => {
    const mod = setup();
    reviewFinalAnswerMock.mockResolvedValue({
      pass: true,
      reason: '',
      reviewed: true,
      model: 'deepseek:deepseek-v4-flash',
    });
    const answer = `可见回答 [E1]。\n${proto}`;
    const llm = makeStreamLLM([]);

    const outcome = await mod.runOutputReviewPipeline({
      llm: llm as never,
      messages: [],
      res: { writableEnded: false } as unknown as Response,
      question: '问题',
      answer,
    });

    expect(reviewFinalAnswerMock).toHaveBeenCalledTimes(1);
    const reviewArg = reviewFinalAnswerMock.mock.calls[0][0] as {
      answer: string;
    };
    expect(reviewArg.answer).toBe('可见回答 [E1]。\n');
    expect(reviewArg.answer).not.toContain('<citation-map>');
    expect(outcome.finalText).toBe(answer);
    expect(llm.stream).not.toHaveBeenCalled();
  });

  it('触发重写后：最终文本回填原协议块供引用解析，SSE 只输出重写正文', async () => {
    const mod = setup();
    reviewFinalAnswerMock
      .mockResolvedValueOnce({
        pass: false,
        reason: '内容无效',
        reviewed: true,
        model: 'deepseek:deepseek-v4-flash',
      })
      .mockResolvedValueOnce({
        pass: true,
        reason: '',
        reviewed: true,
        model: 'deepseek:deepseek-v4-flash',
      });
    const answer = `有硬伤的回答 [E1]。\n${proto}`;
    const llm = makeStreamLLM(['修正后', '的可见正文 [E1]。']);

    const outcome = await mod.runOutputReviewPipeline({
      llm: llm as never,
      messages: [],
      res: { writableEnded: false } as unknown as Response,
      question: '问题',
      answer,
    });

    expect(sendContentResetMock).toHaveBeenCalledTimes(1);
    const streamed = sendContentMock.mock.calls
      .map((c) => String(c[1]))
      .join('');
    expect(streamed).toContain('修正后的可见正文 [E1]。');
    expect(streamed).not.toContain('<citation-map>');
    expect(outcome.finalText).toBe(
      `修正后的可见正文 [E1]。\n\n${proto}`,
    );
    expect(outcome.finalText.match(/<citation-map>/g)).toHaveLength(1);
  });

  it('重写模型自行输出完整协议块时以其为准，不重复追加原协议块', async () => {
    const mod = setup();
    reviewFinalAnswerMock
      .mockResolvedValueOnce({
        pass: false,
        reason: '内容无效',
        reviewed: true,
        model: 'deepseek:deepseek-v4-flash',
      })
      .mockResolvedValueOnce({
        pass: true,
        reason: '',
        reviewed: true,
        model: 'deepseek:deepseek-v4-flash',
      });
    const newProto =
      '<citation-map>\n{"v":3,"citations":[{"ref":"E1","quote":"重写后的摘录"}]}\n</citation-map>';
    const answer = `旧回答 [E1]。\n${proto}`;
    const llm = makeStreamLLM([`新回答 [E1]。\n${newProto}`]);

    const outcome = await mod.runOutputReviewPipeline({
      llm: llm as never,
      messages: [],
      res: { writableEnded: false } as unknown as Response,
      question: '问题',
      answer,
    });

    expect(outcome.finalText).toContain('重写后的摘录');
    expect(outcome.finalText).not.toContain('原句一');
    expect(outcome.finalText.match(/<citation-map>/g)).toHaveLength(1);
  });

  it('重写输出为空时恢复原答案（协议块随原答案自然保留）', async () => {
    const mod = setup();
    reviewFinalAnswerMock.mockResolvedValue({
      pass: false,
      reason: '内容无效',
      reviewed: true,
      model: 'deepseek:deepseek-v4-flash',
    });
    const answer = `原回答 [E1]。\n${proto}`;
    const llm = makeStreamLLM([]);

    const outcome = await mod.runOutputReviewPipeline({
      llm: llm as never,
      messages: [],
      res: { writableEnded: false } as unknown as Response,
      question: '问题',
      answer,
    });

    expect(outcome.finalText).toBe(answer);
    expect(outcome.finalText.match(/<citation-map>/g)).toHaveLength(1);
  });
});
