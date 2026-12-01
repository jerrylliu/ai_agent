/**
 * 磁盘意图识别规则（共享）
 *
 * 为什么独立成模块：
 * 1. 主聊天的意图门控（prompt.ts）与 suggest_disk_cleanup 工具的执行守卫都需要判断
 *    "用户是不是真的要做磁盘清理/扫描"，两处各写一份正则必然漂移；
 * 2. 模型偶尔会对概念性提问（"C盘是什么"）误调用工具，仅靠提示词无法确定性拦截，
 *    工具入口必须有一道不依赖模型的守卫。
 *
 * 判定口径：
 * - 操作意图 = 命中"磁盘对象" + 命中"操作诉求"
 * - 概念提问 = 命中"磁盘对象" + 命中"定义类疑问" 且 没有操作诉求
 */

/** 磁盘对象：盘符只认 "C盘" 或 "C:\" 形式，英文语境的 "option c:" 不算 */
export const DISK_OBJECT_PATTERN =
  /磁盘|硬盘|存储空间|磁盘空间|硬盘空间|垃圾文件|缓存文件|[cdefg]盘|[cdefg]:[\\/]/i;

/** 操作诉求：清理/扫描/查看占用等明确动作 */
export const DISK_NEED_PATTERN =
  /清理|清空|清除|删除|删掉|腾出|释放|瘦身|腾空间|满了|占满|不够用|空间不足|空间不够|占用太大|太占|能删|扫描|检查|排查|分析|看一下|看看|查看|大文件/;

/** 定义类疑问：只问概念、不要求动手 */
const DISK_CONCEPT_PATTERN =
  /是什么|是什么意思|什么意思|是啥|啥意思|什么概念|概念|定义|原理|有什么用|有何用|怎么理解|科普|区别/;

/** 用户是否明确要求处理磁盘（清理/扫描/查看占用） */
export function matchesDiskIntent(text: string): boolean {
  return DISK_OBJECT_PATTERN.test(text) && DISK_NEED_PATTERN.test(text);
}

/**
 * 用户是否只是在问磁盘概念（"C盘是什么""磁盘和硬盘的区别"）。
 * 同时带操作诉求时（"C盘是什么盘，帮我清理"）不算概念提问，仍按操作处理。
 */
export function isDiskConceptQuestion(text: string): boolean {
  return (
    DISK_OBJECT_PATTERN.test(text) &&
    DISK_CONCEPT_PATTERN.test(text) &&
    !DISK_NEED_PATTERN.test(text)
  );
}

// ==================== 深度扫描（管理员提权）意图 ====================

/**
 * 深度扫描诉求：用户点名要"深度/彻底"扫描或要看系统保护目录。
 *
 * 为什么从原话解析而不是让模型传参：与发送渠道同理，"是否提权"是高风险
 * 动作（触发 UAC），确定性解析 + 前端保留一次按钮点击（用户手势）双层把关，
 * 避免模型误判导致程序自发弹 UAC。
 */
const DEEP_SCAN_PATTERN =
  /深度扫描|深度分析|彻底扫描|彻底分析|完整扫描|完整分析|深度检查|全盘扫描|扫描系统目录|系统保护目录|隐藏目录|管理员扫描|管理员权限扫描|提权扫描/;

export function matchesDeepScanIntent(text: string): boolean {
  return DEEP_SCAN_PATTERN.test(text);
}

// ==================== 报告发送渠道解析 ====================

/** 报告可发的通道 */
export type DeliveryChannel = 'feishu' | 'email';

/** 从用户原话里确定性地提取"发到哪里" */
export interface DeliveryIntent {
  /** 本轮是否要求把报告发出去（只要有渠道就算，产品决策：有渠道就自动发） */
  requested: boolean;
  /** 命中的通道（去重、顺序固定 feishu → email） */
  channels: DeliveryChannel[];
  /** 消息里显式写出的邮箱地址 */
  explicitEmails: string[];
  /** 消息里显式写出的飞书 open_id / chat_id */
  explicitFeishuIds: string[];
}

/**
 * 解析发送渠道与显式收件人。
 *
 * 为什么不让模型传参：收件人属于高风险参数，模型可能漏传/改写；
 * 从原话做确定性解析，配合"无收件人就不发"的兜底，避免误发。
 */
export function extractDeliveryIntent(text: string): DeliveryIntent {
  const emails = Array.from(
    new Set((text.match(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi) ?? []).map((v) => v.trim())),
  );
  const feishuIds = Array.from(
    new Set(text.match(/\b(?:ou|oc)_[A-Za-z0-9]+\b/g) ?? []),
  );

  // 否定语境（"不要发邮件"）不要误判成发送诉求
  const withoutEmail = /(不要|不用|别|无需).{0,6}(邮箱|邮件|email)/i.test(text);
  const withoutFeishu = /(不要|不用|别|无需).{0,6}(飞书|feishu|lark)/i.test(text);

  const channels: DeliveryChannel[] = [];
  if (!withoutFeishu && (/飞书|feishu|lark/i.test(text) || feishuIds.length > 0)) {
    channels.push('feishu');
  }
  if (!withoutEmail && (/邮箱|邮件|email|mail/i.test(text) || emails.length > 0)) {
    channels.push('email');
  }

  return {
    requested: channels.length > 0,
    channels,
    explicitEmails: emails,
    explicitFeishuIds: feishuIds,
  };
}
