/**
 * services/disk-insight.service.spec.ts
 *
 * 覆盖 AI 洞察服务的核心逻辑：
 *   1. 结构化输出不可用时走"提示词抽取 + JSON 解析"兜底路径
 *   2. 进程内缓存命中后不再请求模型
 *   3. 模型输出无法解析时报出可读错误
 *   4. 追问拼装上下文/历史并返回文本
 *   5. 目录对话（streamChat）：工具循环 / 收尾工具 / 轮次上限 / 缓存 / 取消 / 模型不支持
 */

import { DiskInsightService, type DiskChatEvent } from './disk-insight.service';
import { getModelCapabilities } from '../fundamentals/model-provider';

const mockInvoke = jest.fn();
const mockStructuredInvoke = jest.fn();
/** bindTools 之后的 invoke（工具循环专用） */
const mockToolInvoke = jest.fn();

jest.mock('../fundamentals/logger', () => ({
  logger: { debug: jest.fn(), info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

jest.mock('../fundamentals/model-provider', () => ({
  buildModelConfig: jest.fn(() => ({ temperature: 0 })),
  createRateLimitedLLM: jest.fn(() => ({
    withStructuredOutput: jest.fn(() => ({ invoke: (...args: unknown[]) => mockStructuredInvoke(...args) })),
    invoke: (...args: unknown[]) => mockInvoke(...args),
    bindTools: jest.fn(() => ({ invoke: (...args: unknown[]) => mockToolInvoke(...args) })),
  })),
  getCurrentModelId: jest.fn(() => 'mock-model'),
  // supportsFC=true 让 streamChat 走工具循环；supportsToolChoice=false 让解释类接口走兜底解析
  getModelCapabilities: jest.fn(() => ({ supportsFC: true, supportsToolChoice: false })),
}));

const capsMock = getModelCapabilities as unknown as jest.Mock;

/** 收集异步生成器的全部事件 */
async function collect(gen: AsyncGenerator<DiskChatEvent>): Promise<DiskChatEvent[]> {
  const events: DiskChatEvent[] = [];
  for await (const ev of gen) events.push(ev);
  return events;
}

/** 构造一组合法的目录对话请求（frn 由各用例自行指定，避免共享缓存串场） */
function chatReq(
  frn: number,
  history: Array<{ role: 'user' | 'assistant'; content: string }> = [],
  scanToken = 'scan-chat-a',
) {
  return {
    sessionId: '11111111-1111-4111-8111-111111111111',
    clientId: 'client-cccccccc',
    context: {
      volume: 'C:',
      scanToken,
      frn,
      path: `C:\\Games\\g${frn}`,
      name: `g${frn}`,
      sizeBytes: 1024,
      isDir: true,
      breadcrumb: ['C:', 'Games', `g${frn}`],
    },
    history,
    question: '这是哪个游戏？',
  };
}

/** 模型要求调用工具的一轮响应 */
function toolCallRound(id: string, name: string, args: Record<string, unknown>) {
  return { content: '', tool_calls: [{ id, name, args }] };
}

/** disk_profile_dir 的模拟返回（默认 software；各用例按需覆盖） */
function profileResult(overrides: Record<string, unknown> = {}) {
  return {
    frn: 9000,
    name: '目录',
    totalBytes: 90 * 1024 * 1024,
    fileCount: 2,
    dirCount: 1,
    sampled: false,
    scannedEntries: 3,
    contentType: 'software',
    confidence: 'medium',
    basis: [
      '发现 1 个可执行文件（最大 GTA5.exe，90.0 MB）',
      '未发现游戏引擎/平台特征，需读取版本资源进一步确认',
    ],
    topExtensions: [{ ext: 'exe', count: 1, bytes: 90 * 1024 * 1024 }],
    categoryBytes: {
      video: 0,
      audio: 0,
      image: 0,
      archive: 0,
      executable: 90 * 1024 * 1024,
      library: 0,
      code: 0,
      document: 0,
      config: 0,
      other: 0,
    },
    executables: [{ frn: 9100, name: 'GTA5.exe', sizeBytes: 90 * 1024 * 1024 }],
    exeCount: 1,
    libraryCount: 0,
    markers: [],
    mediaRatio: 0,
    ...overrides,
  };
}

describe('DiskInsightService', () => {
  let service: DiskInsightService;

  const interpretReq = {
    path: 'C:\\Windows\\Temp',
    name: 'Temp',
    sizeBytes: 1024,
    isDir: true,
    childNames: ['a.tmp（1 KB）'],
    scanToken: 'scan-interpret-base',
  };

  beforeEach(() => {
    jest.clearAllMocks();
    capsMock.mockReturnValue({ supportsFC: true, supportsToolChoice: false });
    service = new DiskInsightService();
  });

  it('兜底路径解析 JSON，且二次调用命中缓存不再请求模型', async () => {
    mockInvoke.mockResolvedValue({
      content:
        '```json\n{"summary":"临时文件目录","purpose":"系统临时文件","riskLevel":"caution","advice":"可通过存储感知清理"}\n```',
    });

    const first = await service.interpretItem(interpretReq);
    expect(first).toEqual({
      summary: '临时文件目录',
      purpose: '系统临时文件',
      riskLevel: 'caution',
      advice: '可通过存储感知清理',
    });

    const second = await service.interpretItem(interpretReq);
    expect(second).toEqual(first);
    expect(mockInvoke).toHaveBeenCalledTimes(1);
  });

  it('解释缓存按用户隔离：不同作用域不共享同一路径的结论', async () => {
    mockInvoke.mockResolvedValue({
      content: JSON.stringify({
        summary: '测试目录',
        purpose: '用于验证缓存隔离',
        riskLevel: 'safe',
        advice: '无需处理',
      }),
    });
    const req = { ...interpretReq, path: 'C:\\ScopeTest', name: 'ScopeTest' };

    await service.interpretItem(req, 'user-a');
    await service.interpretItem(req, 'user-b');
    // 两个作用域各自请求一次模型，说明未复用他人缓存
    expect(mockInvoke).toHaveBeenCalledTimes(2);

    await service.interpretItem(req, 'user-a');
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it('清理建议超过 12 条时截断，而不是整份报告失败', async () => {
    const suggestions = Array.from({ length: 15 }, (_, i) => ({
      name: `item-${i}`,
      path: `C:\\item-${i}`,
      sizeBytes: 1024,
      reason: '缓存文件，可清理',
      riskLevel: 'safe',
    }));
    mockInvoke.mockResolvedValue({
      content: JSON.stringify({ report: '## 空间概况\n整体正常', cleanupSuggestions: suggestions }),
    });

    const res = await service.generateReport(
      {
        volume: 'C:',
        scanToken: 'scan-trunc-a',
        topItems: [{ name: 'Users', sizeBytes: 1024, isDir: true, path: 'C:\\Users' }],
      },
      'user-trunc',
    );

    expect(res.cleanupSuggestions).toHaveLength(12);
    expect(res.report).toContain('空间概况');
  });

  it('整体报告：目录内容类型进入模型入参，缓存按内容类型区分', async () => {
    mockInvoke.mockResolvedValue({
      content: JSON.stringify({ report: '## 空间概况\n整体正常', cleanupSuggestions: [] }),
    });
    const item = {
      name: '使命召唤ol',
      sizeBytes: 35.9 * 1024 ** 3,
      isDir: true,
      path: 'D:\\使命召唤ol',
    };

    await service.generateReport(
      {
        volume: 'D:',
        scanToken: 'scan-report-a',
        topItems: [
          { ...item, contentType: 'media', contentBasis: ['视频/音频/图片合计占 96%'] },
        ],
      },
      'user-report-media',
    );

    const messages = mockInvoke.mock.calls[0][0] as Array<{ content: unknown }>;
    const human = String(messages[1].content);
    // 名称仍然保留（帮助模型理解用户在说什么），但类型必须来自内容事实
    expect(human).toContain('使命召唤ol');
    expect(human).toContain('内容类型：media');
    expect(human).toContain('视频/音频/图片合计占 96%');

    // 同名同大小、内容类型不同 → 不能复用上一条缓存（旧结论只有名字+大小）
    await service.generateReport(
      { volume: 'D:', scanToken: 'scan-report-a', topItems: [{ ...item, contentType: 'game' }] },
      'user-report-media',
    );
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it('重新扫描后报告缓存必须失效（scanToken 是缓存边界）', async () => {
    mockInvoke.mockResolvedValue({
      content: JSON.stringify({ report: '## 空间概况\n整体正常', cleanupSuggestions: [] }),
    });
    const topItems = [{ name: 'Users', sizeBytes: 1024, isDir: true, path: 'C:\\Users' }];

    await service.generateReport({ volume: 'C:', scanToken: 'scan-1-aaaa', topItems }, 'user-scan');
    // 同一次扫描内重复点击：命中缓存，不再请求模型
    await service.generateReport({ volume: 'C:', scanToken: 'scan-1-aaaa', topItems }, 'user-scan');
    expect(mockInvoke).toHaveBeenCalledTimes(1);

    // 重新扫描（令牌变化）：即使路径/大小完全一样，也必须重新分析
    await service.generateReport({ volume: 'C:', scanToken: 'scan-2-bbbb', topItems }, 'user-scan');
    expect(mockInvoke).toHaveBeenCalledTimes(2);
  });

  it('单块解释：目录内容类型作为事实进入模型入参', async () => {
    mockInvoke.mockResolvedValue({
      content: JSON.stringify({
        summary: '视频素材目录',
        purpose: '存放录制的视频文件',
        riskLevel: 'safe',
        advice: '如无用途可自行备份后删除',
      }),
    });

    await service.interpretItem(
      {
        path: 'D:\\使命召唤ol',
        name: '使命召唤ol',
        sizeBytes: 35.9 * 1024 ** 3,
        isDir: true,
        contentType: 'media',
        contentBasis: ['视频/音频/图片合计占 96%'],
        scanToken: 'scan-interpret-a',
      },
      'user-interpret-media',
    );

    const messages = mockInvoke.mock.calls[0][0] as Array<{ content: unknown }>;
    const human = String(messages[1].content);
    expect(human).toContain('内容类型：media');
    expect(human).toContain('视频/音频/图片合计占 96%');
  });

  it('字段超长时截断而不是判定格式非法', async () => {
    mockInvoke.mockResolvedValue({
      content: JSON.stringify({
        summary: '目'.repeat(260),
        purpose: '说明'.repeat(400),
        riskLevel: '注意',
        advice: '建议'.repeat(300),
      }),
    });

    const res = await service.interpretItem(
      { ...interpretReq, path: 'C:\\OverflowTest', name: 'OverflowTest' },
      'user-overflow',
    );

    expect(res.summary).toHaveLength(200);
    expect(res.purpose).toHaveLength(600);
    expect(res.advice).toHaveLength(400);
    expect(res.riskLevel).toBe('caution');
  });

  it('模型用中文键 / 外层包装返回时，归一化后仍能通过校验', async () => {
    // 真实故障场景：兜底路径没给结构提示时，模型会用中文键并套一层 result
    mockInvoke.mockResolvedValue({
      content: JSON.stringify({
        result: {
          概括: '系统临时文件目录',
          用途: '存放安装程序与应用的临时文件，可安全清理',
          风险等级: '可清理',
          建议: '用磁盘清理工具删除即可',
        },
      }),
    });

    const res = await service.interpretItem({
      ...interpretReq,
      path: 'C:\\Windows\\Temp2',
      name: 'Temp2',
    });
    expect(res.summary).toBe('系统临时文件目录');
    expect(res.riskLevel).toBe('caution');
    expect(res.advice).toContain('磁盘清理');
  });

  it('模型输出无法解析时抛出可读错误', async () => {
    mockInvoke.mockResolvedValue({ content: '抱歉，我无法回答这个问题' });

    await expect(
      service.interpretItem({ ...interpretReq, path: 'C:\\Bad\\Path', name: 'Bad' }),
    ).rejects.toThrow(/重试/);
  });

  it('追问返回模型文本', async () => {
    mockInvoke.mockResolvedValue({ content: '建议保留这些文件。' });

    const { answer } = await service.followUp({
      context: {
        path: 'C:\\x.txt',
        name: 'x.txt',
        sizeBytes: 10,
        isDir: false,
        scanToken: 'scan-followup-a',
      },
      history: [
        { role: 'user', content: '这是什么' },
        { role: 'assistant', content: '一个文本文件' },
      ],
      question: '能删吗',
    });

    expect(answer).toBe('建议保留这些文件。');
    // 上下文 + 历史 + 本轮问题都应进入模型入参
    const messages = mockInvoke.mock.calls[0][0] as unknown[];
    expect(messages).toHaveLength(5);
  });

  describe('streamChat（目录对话 + 客户端工具）', () => {
    it('模型不支持工具调用时返回可读提示，且不调用模型', async () => {
      capsMock.mockReturnValue({ supportsFC: false, supportsToolChoice: false });
      const exec = jest.fn();

      const events = await collect(service.streamChat(chatReq(9001), exec));

      expect(events).toEqual([
        expect.objectContaining({
          type: 'error',
          code: 'model_unsupported',
          message: expect.stringContaining('不支持工具调用'),
        }),
      ]);
      expect(mockToolInvoke).not.toHaveBeenCalled();
      expect(exec).not.toHaveBeenCalled();
    });

    it('工具循环：内容指纹 → 读版本资源 → 收尾工具提交结论', async () => {
      mockToolInvoke
        .mockResolvedValueOnce(toolCallRound('c1', 'disk_profile_dir', { frn: 9002 }))
        .mockResolvedValueOnce(toolCallRound('c2', 'disk_read_version', { frn: 9100 }))
        .mockResolvedValueOnce(
          toolCallRound('c3', 'disk_submit_identity', {
            contentType: 'game',
            title: 'Grand Theft Auto V',
            publisher: 'Rockstar Games',
            platform: 'Steam',
            confidence: 'high',
            evidence: ['GTA5.exe', 'Grand Theft Auto V'],
            conclusion: '这是 Steam 版 GTA5',
          }),
        );
      const exec = jest
        .fn()
        .mockResolvedValueOnce(
          profileResult({
            contentType: 'game',
            markers: ['Steamworks SDK（steam_api*.dll）'],
          }),
        )
        .mockResolvedValueOnce({
          fileName: 'GTA5.exe',
          productName: 'Grand Theft Auto V',
          companyName: 'Rockstar Games',
          fileDescription: null,
          fileVersion: '1.0',
        });

      const events = await collect(service.streamChat(chatReq(9002), exec));

      expect(exec).toHaveBeenCalledTimes(2);
      // 桥接 id 必须是服务端新生成的全局唯一值，不能直接用模型给的 call.id
      expect(exec.mock.calls[0][0]).toEqual(
        expect.objectContaining({
          toolCallId: expect.stringMatching(/^tc_/),
          name: 'disk_profile_dir',
          args: { frn: 9002 },
        }),
      );
      expect(exec.mock.calls[0][0].toolCallId).not.toBe('c1');
      expect(events.some((e) => e.type === 'activity')).toBe(true);
      const final = events.find((e) => e.type === 'final') as Extract<
        DiskChatEvent,
        { type: 'final' }
      >;
      const identity = final.identity;
      if (!identity) throw new Error('final 事件缺少 identity');
      expect(identity.title).toBe('Grand Theft Auto V');
      expect(identity.contentType).toBe('game');
      expect(identity.platform).toBe('Steam');
      // 两条证据都能在工具返回中追溯
      expect(identity.evidence).toEqual(['GTA5.exe', 'Grand Theft Auto V']);
      expect(final.answer).toBe('这是 Steam 版 GTA5');
    });

    it('未做内容探测就提交结论会被驳回，补做 profile 后才接受', async () => {
      mockToolInvoke
        .mockResolvedValueOnce(
          toolCallRound('c1', 'disk_submit_identity', {
            contentType: 'game',
            title: 'X',
            confidence: 'high',
            evidence: ['x.exe'],
            conclusion: '这是 X',
          }),
        )
        .mockResolvedValueOnce(toolCallRound('c2', 'disk_profile_dir', { frn: 9012 }))
        .mockResolvedValueOnce(
          toolCallRound('c3', 'disk_submit_identity', {
            contentType: 'software',
            title: 'X',
            confidence: 'medium',
            evidence: ['GTA5.exe'],
            conclusion: '这是 X',
          }),
        );
      const exec = jest.fn().mockResolvedValue(profileResult());

      const events = await collect(service.streamChat(chatReq(9012), exec));

      expect(mockToolInvoke).toHaveBeenCalledTimes(3);
      expect(exec).toHaveBeenCalledTimes(1);
      // 驳回原因必须回给模型，让它知道"先看内容"
      const secondRoundMessages = mockToolInvoke.mock.calls[1]?.[0] as Array<{
        content: unknown;
      }>;
      expect(secondRoundMessages.map((m) => String(m.content)).join('\n')).toContain(
        'disk_profile_dir',
      );
      const final = events.find((e) => e.type === 'final') as Extract<
        DiskChatEvent,
        { type: 'final' }
      >;
      expect(final.identity?.title).toBe('X');
      expect(final.identity?.contentType).toBe('software');
    });

    it('媒体目录不能因文件夹名被判为游戏：驳回两次后采用内容事实', async () => {
      const mediaProfile = profileResult({
        contentType: 'media',
        confidence: 'high',
        exeCount: 0,
        executables: [],
        markers: [],
        mediaRatio: 0.99,
        topExtensions: [{ ext: 'mp4', count: 240, bytes: 100 * 1024 * 1024 }],
        basis: [
          '视频/音频/图片合计占 99%',
          '共 240 个媒体文件，可执行文件 0 个',
          '未发现任何可执行文件（.exe）',
        ],
      });
      mockToolInvoke
        .mockResolvedValueOnce(toolCallRound('c1', 'disk_profile_dir', { frn: 9010 }))
        .mockResolvedValueOnce(
          toolCallRound('c2', 'disk_submit_identity', {
            contentType: 'game',
            title: '使命召唤OL',
            confidence: 'high',
            // 文件夹名不能作为证据
            evidence: ['文件夹名是使命召唤ol'],
            conclusion: '这是使命召唤OL 的游戏目录',
          }),
        )
        .mockResolvedValueOnce(
          toolCallRound('c3', 'disk_submit_identity', {
            contentType: 'game',
            title: '使命召唤OL',
            confidence: 'high',
            evidence: ['视频/音频/图片合计占 99%'],
            conclusion: '这是使命召唤OL 的游戏目录',
          }),
        );
      const exec = jest.fn().mockResolvedValue(mediaProfile);

      const events = await collect(service.streamChat(chatReq(9010), exec));

      const final = events.find((e) => e.type === 'final') as Extract<
        DiskChatEvent,
        { type: 'final' }
      >;
      expect(final.identity?.contentType).toBe('media');
      expect(final.identity?.title).toBeNull();
      expect(final.identity?.confidence).toBe('low');
      expect(final.answer).toContain('分类');
      // 两次驳回后才落定，说明"改名当证据"的路径被彻底堵住
      expect(mockToolInvoke).toHaveBeenCalledTimes(3);
    });

    it('未知工具不转发给客户端，身份保持未确认', async () => {
      mockToolInvoke
        .mockResolvedValueOnce(toolCallRound('c1', 'delete_everything', { frn: 9003 }))
        .mockResolvedValueOnce({ content: '无法确定，需要更多信息。' });
      const exec = jest.fn();

      const events = await collect(service.streamChat(chatReq(9003), exec));

      expect(exec).not.toHaveBeenCalled();
      const final = events.find((e) => e.type === 'final') as Extract<
        DiskChatEvent,
        { type: 'final' }
      >;
      const identity = final.identity;
      if (!identity) throw new Error('final 事件缺少 identity');
      expect(final.answer).toContain('无法确定');
      expect(identity.title).toBeNull();
      expect(identity.contentType).toBe('mixed');
      expect(identity.confidence).toBe('low');
    });

    it('轮次上限：模型反复要求工具时最多调用 5 轮', async () => {
      mockToolInvoke.mockImplementation(() =>
        Promise.resolve(toolCallRound(`c${Math.random()}`, 'disk_list_dir', { frn: 9004 })),
      );
      const exec = jest.fn().mockResolvedValue({ entries: [] });

      const events = await collect(service.streamChat(chatReq(9004), exec));

      expect(mockToolInvoke).toHaveBeenCalledTimes(5);
      expect(events.some((e) => e.type === 'final')).toBe(true);
    });

    it('识别事实写入缓存：同一节点再次提问不再重复执行工具', async () => {
      mockToolInvoke
        .mockResolvedValueOnce(toolCallRound('c1', 'disk_profile_dir', { frn: 9005 }))
        .mockResolvedValueOnce(
          toolCallRound('c2', 'disk_submit_identity', {
            contentType: 'software',
            title: 'Steam 游戏库',
            publisher: null,
            platform: 'Steam',
            confidence: 'medium',
            evidence: ['steam_appid.txt'],
            conclusion: 'Steam 游戏目录',
          }),
        );
      const exec = jest
        .fn()
        .mockResolvedValue(profileResult({ markers: ['Steam AppID 文件（steam_appid.txt）'] }));

      const first = await collect(service.streamChat(chatReq(9005), exec));
      expect(first.some((e) => e.type === 'final')).toBe(true);
      const execCallsAfterFirst = exec.mock.calls.length;
      const callsAfterFirst = mockToolInvoke.mock.calls.length;

      // 第二次：缓存注入事实，模型仍作答一次，但不再要求执行工具
      mockToolInvoke.mockResolvedValueOnce({ content: 'Steam 游戏目录（依据已确认信息）' });
      const second = await collect(service.streamChat(chatReq(9005), exec));

      expect(mockToolInvoke.mock.calls.length).toBe(callsAfterFirst + 1);
      expect(exec.mock.calls.length).toBe(execCallsAfterFirst);
      const final = second.find((e) => e.type === 'final') as Extract<
        DiskChatEvent,
        { type: 'final' }
      >;
      // 模型没有重新提交身份，最终仍保留缓存里的识别结论
      expect(final.identity?.title).toBe('Steam 游戏库');
      expect(final.identity?.contentType).toBe('software');
      expect(final.answer).toContain('Steam 游戏目录');
    });

    it('缓存只复用识别事实，不复用上次的回答：换问题仍按新问题作答', async () => {
      mockToolInvoke
        .mockResolvedValueOnce(toolCallRound('c1', 'disk_profile_dir', { frn: 9007 }))
        .mockResolvedValueOnce(
          toolCallRound('c2', 'disk_submit_identity', {
            contentType: 'software',
            title: '某游戏',
            publisher: null,
            platform: 'Steam',
            confidence: 'medium',
            evidence: ['steam_appid.txt'],
            conclusion: '这是某游戏目录',
          }),
        );
      const exec = jest
        .fn()
        .mockResolvedValue(profileResult({ markers: ['Steam AppID 文件（steam_appid.txt）'] }));
      await collect(service.streamChat(chatReq(9007), exec, undefined, 'user-a:client-1'));
      const execCallsAfterWarm = exec.mock.calls.length;

      mockToolInvoke.mockResolvedValueOnce({ content: '这是游戏目录，不建议删除。' });
      const events = await collect(
        service.streamChat(
          { ...chatReq(9007), question: '能删吗？' },
          exec,
          undefined,
          'user-a:client-1',
        ),
      );

      // 事实必须被注入提示词，答案必须来自新问题而不是上次的结论
      const lastMessages = mockToolInvoke.mock.calls.at(-1)?.[0] as Array<{ content: unknown }>;
      const promptText = lastMessages.map((m) => String(m.content)).join('\n');
      expect(promptText).toContain('名称：某游戏');
      expect(exec.mock.calls.length).toBe(execCallsAfterWarm);
      const final = events.find((e) => e.type === 'final') as Extract<
        DiskChatEvent,
        { type: 'final' }
      >;
      expect(final.answer).toContain('不建议删除');
    });

    it('识别缓存按作用域隔离：用户或客户端不同都不共享', async () => {
      mockToolInvoke
        .mockResolvedValueOnce(toolCallRound('c1', 'disk_profile_dir', { frn: 9008 }))
        .mockResolvedValueOnce(
          toolCallRound('c2', 'disk_submit_identity', {
            contentType: 'software',
            title: '某游戏',
            publisher: null,
            platform: 'Steam',
            confidence: 'medium',
            evidence: ['steam_appid.txt'],
            conclusion: '这是某游戏目录',
          }),
        );
      const exec = jest
        .fn()
        .mockResolvedValue(profileResult({ markers: ['Steam AppID 文件（steam_appid.txt）'] }));
      await collect(service.streamChat(chatReq(9008), exec, undefined, 'user-a:client-1'));
      const callsAfterUserA = mockToolInvoke.mock.calls.length;

      // 另一台机器（换 clientId）的同一个 frn 可能是完全不同的文件，必须重新识别
      mockToolInvoke.mockResolvedValueOnce({ content: '这是用户 B 的目录' });
      await collect(service.streamChat(chatReq(9008), exec, undefined, 'user-a:client-2'));

      expect(mockToolInvoke.mock.calls.length).toBe(callsAfterUserA + 1);
      const lastMessages = mockToolInvoke.mock.calls.at(-1)?.[0] as Array<{ content: unknown }>;
      const promptText = lastMessages.map((m) => String(m.content)).join('\n');
      expect(promptText).not.toContain('名称：某游戏');
    });

    it('轮次耗尽的临时失败不写缓存：下次仍会重新识别', async () => {
      mockToolInvoke.mockImplementation(() =>
        Promise.resolve(toolCallRound(`c${Math.random()}`, 'disk_list_dir', { frn: 9009 })),
      );
      const exec = jest.fn().mockResolvedValue({ entries: [] });

      await collect(service.streamChat(chatReq(9009), exec));
      const callsAfterFirst = mockToolInvoke.mock.calls.length;
      expect(callsAfterFirst).toBe(5);

      // 没有确定结论 → 不缓存，第二次必须重新跑完整循环
      await collect(service.streamChat(chatReq(9009), exec));
      expect(mockToolInvoke.mock.calls.length).toBe(callsAfterFirst + 5);
    });

    it('取消信号生效：isCancelled 为真时不调用模型', async () => {
      const exec = jest.fn();

      const events = await collect(service.streamChat(chatReq(9006), exec, () => true));

      expect(events).toEqual([]);
      expect(mockToolInvoke).not.toHaveBeenCalled();
    });
  });
});
