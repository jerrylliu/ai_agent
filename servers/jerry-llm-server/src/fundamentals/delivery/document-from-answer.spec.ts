/**
 * delivery/document-from-answer.spec.ts
 *
 * 交付契约（RAG 路径）的核心不变量：
 *   1. 只有决策明确要求 generate_document 才落盘（澄清/短文/短追问一律不产出）；
 *   2. 正文取 <!--doc-body--> 标记区间后仍要过 buildDocumentBody 清洗
 *      （标记区内的 echarts/mermaid 围栏是服务端资产，绝不能写进文件）；
 *   3. 落盘失败/抛异常只推失败回执，不影响主回答流程。
 */
import {
  shouldDeliverDocument,
  deliverDocumentFromAnswer,
} from './document-from-answer.js';
import type { RequestDecision } from '../acts/decide.js';
import { persistDocument } from '../tools/generate-document.js';

jest.mock('../tools/generate-document.js', () => ({
  persistDocument: jest.fn(),
}));

const mockedPersist = persistDocument as jest.MockedFunction<
  typeof persistDocument
>;

/** 构造一个最小可用的请求决策 */
function makeDecision(
  deliverableTools: string[],
  needsClarification = false,
): RequestDecision {
  return {
    acts: [],
    source: 'rules',
    deliverableTools,
    allowedSideEffectTools: new Set<string>(),
    orchestrationEligible: deliverableTools.length === 0,
    expectsToolUse: deliverableTools.length > 0,
    needsClarification,
    reason: 'spec',
  };
}

/** 构造 persistDocument 成功返回值 */
function makeSuccessResult(): Awaited<ReturnType<typeof persistDocument>> {
  return {
    success: true,
    type: 'document',
    fileUrl: 'fc://document/spec-key',
    downloadUrl: '/api/documents/spec-key/download?token=t',
    previewUrl: '/api/documents/spec-key/preview?token=t',
    key: 'spec-key',
    filename: '12月科技新闻.pdf',
    format: 'pdf',
    sizeBytes: 1024,
    expiresAt: Date.now() + 60_000,
    message: 'ok',
  };
}

const LONG_BODY = '这是一段足够长的正文内容，用于校验交付契约的正文长度门槛，包含多个分节与说明文字。';

describe('交付契约：shouldDeliverDocument', () => {
  it('决策未要求 generate_document 时不落盘', () => {
    expect(shouldDeliverDocument(makeDecision([]), LONG_BODY)).toBe(false);
    expect(
      shouldDeliverDocument(makeDecision(['generate_image']), LONG_BODY),
    ).toBe(false);
  });

  it('澄清状态不落盘', () => {
    expect(
      shouldDeliverDocument(
        makeDecision(['generate_document'], true),
        LONG_BODY,
      ),
    ).toBe(false);
  });

  it('正文过短（<40 字）不落盘', () => {
    expect(
      shouldDeliverDocument(makeDecision(['generate_document']), '好的，这就做。'),
    ).toBe(false);
  });

  it('较短且以问号结尾视为追问，不落盘', () => {
    expect(
      shouldDeliverDocument(
        makeDecision(['generate_document']),
        '请问这份文档要包含哪些章节？需要中文还是英文？',
      ),
    ).toBe(false);
  });

  it('较长的 FAQ 类正文以问号结尾仍落盘', () => {
    const faq = `${LONG_BODY}${'常见问题解答与说明。'.repeat(12)}这样够长了吧？`;
    expect(faq.trim().length).toBeGreaterThanOrEqual(120);
    expect(
      shouldDeliverDocument(makeDecision(['generate_document']), faq),
    ).toBe(true);
  });
});

describe('交付契约：deliverDocumentFromAnswer', () => {
  beforeEach(() => {
    mockedPersist.mockReset();
  });

  it('取标记区间正文并清洗围栏资产，格式按用户原话推导', async () => {
    mockedPersist.mockResolvedValue(makeSuccessResult());
    const answer = [
      '好的，这是为你整理的文档：',
      '',
      '<!--doc-body-->',
      '# 12月科技新闻',
      '',
      '本月科技领域发生了许多重要事件。',
      '',
      '```echarts',
      '{"series":[{"type":"bar","data":[1,2,3]}]}',
      '```',
      '<!--/doc-body-->',
      '',
      '希望对你有帮助！',
    ].join('\n');

    const result = await deliverDocumentFromAnswer({
      decision: makeDecision(['generate_document']),
      userText: '生成一个12月科技新闻的pdf文档',
      answerText: answer,
    });

    expect(result.produced).toBe(true);
    expect(mockedPersist).toHaveBeenCalledTimes(1);
    const params = mockedPersist.mock.calls[0][0];
    expect(params.format).toBe('pdf');
    expect(params.title).toBe('12月科技新闻');
    // 标记区内的 echarts 围栏必须被剥离，绝不能写进文件
    expect(params.content).not.toContain('```echarts');
    expect(params.content).not.toContain('series');
    expect(params.content).toContain('本月科技领域发生了许多重要事件');
  });

  it('落盘返回失败时只标记未产出，不抛异常', async () => {
    mockedPersist.mockResolvedValue({
      success: false,
      message: 'PDF 渲染依赖的浏览器不可用',
    });

    const result = await deliverDocumentFromAnswer({
      decision: makeDecision(['generate_document']),
      userText: '生成一份pdf',
      answerText: LONG_BODY,
    });

    expect(result.produced).toBe(false);
    expect(result.failureReason).toBe('PDF 渲染依赖的浏览器不可用');
    expect(result.format).toBe('pdf');
  });

  it('成功时返回文件卡片，且按 systemImageUrls 剔除服务端注入图片', async () => {
    mockedPersist.mockResolvedValue(makeSuccessResult());
    const systemUrl = 'https://api.example.com/generated/a.png';
    const answer = [
      '# 科技新闻',
      '',
      LONG_BODY,
      '',
      `![生成的图片](${systemUrl})`,
    ].join('\n');

    const result = await deliverDocumentFromAnswer({
      decision: makeDecision(['generate_document']),
      userText: '生成一个科技新闻pdf',
      answerText: answer,
      systemImageUrls: new Set([systemUrl]),
    });

    expect(result.produced).toBe(true);
    expect(result.card?.key).toBe('spec-key');
    const params = mockedPersist.mock.calls[0][0];
    expect(params.content).not.toContain(systemUrl);
    expect(params.content).toContain('科技新闻');
  });

  it('落盘抛异常时被吞掉（不影响主回答流程）', async () => {
    mockedPersist.mockRejectedValue(new Error('boom'));

    const result = await deliverDocumentFromAnswer({
      decision: makeDecision(['generate_document']),
      userText: '生成一份pdf',
      answerText: LONG_BODY,
    });

    expect(result.produced).toBe(false);
  });
});
