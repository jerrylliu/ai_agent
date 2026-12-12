/**
 * fundamentals/turn/turn-resolver.ts
 *
 * 【解析层】把用户话语 + 会话作业状态解析成一个显式的 TurnAction。
 *
 * 设计原则：
 *   - 规则优先、纯函数、零 LLM 调用（不增加首 token 延迟）；
 *   - 只识别"高精度"的元指令（重试/继续/取消/确认/修改/澄清应答），
 *     不猜模糊语义——猜不准就落到 new_task，交给下游内容管线；
 *   - 指代解析依赖状态：只有存在可引用的作业时，"继续/重试"才有意义。
 *
 * 与"给每个入口加关键词判断"的区别：
 *   所有入口（聊天输入 / 飞书消息 / UI 按钮）都只调用这一个函数，
 *   新增口语表达 = 这里加一条同义词，不存在漏改某个入口的问题。
 */

import type { TurnAction, TurnActionKind } from './turn-contract.js';

/** 解析所需的会话状态（由作业存储查询得到） */
export interface TurnResolverState {
  /** 存在等待用户补充信息的作业（澄清追问已发出） */
  awaitingClarification?: { jobId: string; expectedSlot: string };
  /** 存在等待用户确认的作业（如深度研究计划） */
  awaitingConfirmation?: { jobId: string };
  /** 最近一个可重放的作业（有快照且未过期） */
  lastReplayableJob?: { jobId: string };
}

// ==================== 同义词表（新增表达只改这里） ====================

const RETRY_RE =
  /^(请|帮我|麻烦)?(重试|再试一次|再来一次|重新试|重新执行|再执行|重新跑)(一下|一次|吧)?[。.!！]?$/;

/** 注意："重新发送/再发一次"属于外发意图，不是重试，必须排除 */
const REGENERATE_RE =
  /^(请|帮我|麻烦)?(重新生成|重新回答|重新写|重写|换个答案|换一个答案|再答一次)(一下|一次|吧)?[。.!！]?$/;

const CONTINUE_RE =
  /^(请|帮我|麻烦)?(继续|接着|往下)(写|做|来)?(一下|吧)?[。.!！]?$/;

/**
 * 取消：包含"不用了/算了"这类放弃语义。
 * 在"等待确认"状态下它等价于拒绝，由服务层按作业状态处理。
 */
const CANCEL_RE =
  /^(请|帮我|麻烦)?(取消|停|停下|停止|别弄了|算了|不做了|不用了|不要了|中断|结束)(一下|吧)?[。.!！?？]?$/;

const CONFIRM_RE =
  /^(确认|确定|可以|没问题|好的?|行|是|对|同意|开始|开始吧|执行|执行吧|继续吧)[。.!！]?$/;

const DENY_RE = /^(不|不要|不用|不同意|否|不是|不确认|别)[。.!！]?$/;

/**
 * 修改类：在上一轮结果基础上调整，而不是开新话题。
 *
 * 这里刻意保守：只有"引导词 + 明确指向上一轮产出（指代/格式/篇幅）"才判为修改。
 * 原因：修改会复用上一轮快照，误判会把无关新任务嫁接到旧任务上
 * （与"重试被当研究主题"是同一类事故）；判不准时回落到 new_task 更安全。
 */
const MODIFY_VERB_RE =
  /^(请|帮我|麻烦)?(换个|换成|改成|改为|调整|缩短|扩写|精简|补充|删掉|加上|再加|换一种|换个角度|转成)/i;

/** 明确指向"上一轮产出"的指代、格式或篇幅诉求 */
const MODIFY_TARGET_RE =
  /(这个|那个|它|刚才|上面|前面|这版|这稿|这段|这句|这份|这篇|pdf|docx|word|excel|xlsx|html|markdown|md|表格|图表|排版|格式|标题|字数|篇幅|语气|风格)/i;

/** 天然依赖上一轮产出的动词（"缩短/扩写/换个角度"没有上文就无法成立） */
const MODIFY_INHERENT_VERB_RE =
  /^(请|帮我|麻烦)?(缩短|扩写|精简|润色|换一种|换个角度|换个说法|压缩)/;

function isModifyInstruction(text: string): boolean {
  if (!MODIFY_VERB_RE.test(text)) return false;
  if (MODIFY_INHERENT_VERB_RE.test(text)) return true;
  const compact = text.replace(/\s+/g, '');
  // 极短指令（"补充结论""加上图表"）默认就是在改上一轮
  if (compact.length <= 6) return true;
  return MODIFY_TARGET_RE.test(compact);
}

// ==================== 主函数 ====================

/**
 * 解析用户这一回合的动作。
 *
 * @param text 用户本轮原始话语
 * @param state 会话状态（待澄清/待确认/最近可重放作业）
 * @returns TurnAction
 */
export function resolveTurnAction(
  text: string,
  state: TurnResolverState = {},
): TurnAction {
  const trimmed = (text || '').trim();

  // 1) 取消优先级最高：无论处于什么状态，用户想停就停
  if (CANCEL_RE.test(trimmed)) {
    return {
      kind: 'cancel',
      source: 'rule',
      confidence: 0.95,
      reason: '命中取消指令',
    };
  }

  // 2) 重放类
  if (RETRY_RE.test(trimmed)) {
    return {
      kind: 'retry',
      source: 'rule',
      confidence: 0.95,
      reason: '命中重试指令',
    };
  }
  if (REGENERATE_RE.test(trimmed)) {
    return {
      kind: 'regenerate',
      source: 'rule',
      confidence: 0.9,
      reason: '命中重新生成指令',
    };
  }
  if (CONTINUE_RE.test(trimmed)) {
    return {
      kind: 'continue',
      source: 'rule',
      confidence: 0.9,
      reason: '命中继续指令',
    };
  }

  // 3) 澄清应答：存在待澄清作业时，本轮话语视为该槽位的答案。
  //    必须放在"修改类"与 confirm/deny 之前：
  //      - 用户回答澄清时常用"补充一下…/改成…"，若先匹配 MODIFY 会被误判成修改；
  //      - "确认/可以"作为澄清回答也不该被当成确认动作。
  if (state.awaitingClarification) {
    return {
      kind: 'clarify_response',
      targetJobId: state.awaitingClarification.jobId,
      source: 'state',
      confidence: 0.9,
      instruction: trimmed,
      reason: `待澄清槽位=${state.awaitingClarification.expectedSlot}`,
    };
  }

  // 4) 修改类：需要引用上一轮作业，服务层无作业时会回落为新任务
  if (isModifyInstruction(trimmed)) {
    return {
      kind: 'modify',
      source: 'rule',
      confidence: 0.85,
      instruction: trimmed,
      reason: '命中修改指令',
    };
  }

  // 5) 确认/拒绝：只有存在挂起确认项时才成立
  if (state.awaitingConfirmation) {
    if (CONFIRM_RE.test(trimmed)) {
      return {
        kind: 'confirm',
        targetJobId: state.awaitingConfirmation.jobId,
        source: 'state',
        confidence: 0.9,
        reason: '命中确认指令且存在挂起确认项',
      };
    }
    if (DENY_RE.test(trimmed)) {
      return {
        kind: 'deny',
        targetJobId: state.awaitingConfirmation.jobId,
        source: 'state',
        confidence: 0.9,
        reason: '命中拒绝指令且存在挂起确认项',
      };
    }
  }

  // 6) 其余都是新任务（包括没有挂起确认时的"可以/好的"，按普通话语处理）
  return {
    kind: 'new_task',
    source: 'rule',
    confidence: 0.5,
    instruction: trimmed,
    reason: '未命中元指令，按新任务处理',
  };
}

/** 客户端（UI 按钮）显式指定的动作，跳过文本解析 */
export function actionFromClient(
  kind: TurnActionKind,
  targetJobId?: string,
): TurnAction {
  return {
    kind,
    targetJobId,
    source: 'client',
    confidence: 1,
    reason: '客户端显式动作',
  };
}
