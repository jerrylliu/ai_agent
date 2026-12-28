/**
 * 存量记忆结构化回填 CLI（一次性维护工具，记忆结构化方案·第一期任务 5）
 *
 * 背景：user_memory 新增结构化身份字段（kind/value/owner/label）后，存量记忆
 * 全部为 NULL——包括"我的qq邮箱是：2656...@qq.com"这类关键身份记忆。
 * 不回填则 send_notification 的结构化解析查不到邮箱，第一期等于没解决线上问题。
 *
 * 回填策略：纯规则匹配（不用 LLM），覆盖存量数据的三类已知形态：
 *   1. 本人邮箱/手机/飞书 ID：content 含"我的/本人的/自己"等自指词 + 合法地址
 *   2. 第三方联系人：content 含"XX的邮箱/电话"等归属短语（owner=XX, kind=contact）
 *   3. 其余记忆：保持 NULL（普通记忆，走瀑布通道）
 *
 * 为什么不用 LLM 批量判读：存量 27 条规模极小，规则可穷举且结果可审查；
 * LLM 判读反而引入不可控误判（方案评审结论：身份字段宁缺勿错）。
 * 规则未覆盖的漏网条目可由用户在前端手动编辑补齐（第二期任务 12 支持）。
 *
 * 用法（servers/jerry-llm-server 下，先 pnpm build 再执行）：
 *   预览（只读，展示每条判定结果）：
 *     node dist/scripts/backfill-memory-kind.js
 *   执行回填：
 *     node dist/scripts/backfill-memory-kind.js --apply
 */

import dotenv from 'dotenv';
dotenv.config();

import AppDataSource from '../src/typeorm-data-source.js';

// ==================== 规则定义（与 memory.service validateStructuredValue 同口径） ====================

/** 严格邮箱（与 EMAIL_FORMAT_RE/EMAIL_STRICT_RE 同口径，避免回填出守护拒绝的值） */
const EMAIL_RE = /^[a-z0-9._%+-]+@[a-z0-9-]+(\.[a-z0-9-]+)*\.[a-z]{2,}$/i;
const PHONE_RE = /(?:\+?86)?1[3-9]\d{9}/;
const FEISHU_ID_RE = /\b(?:ou|oc)_[A-Za-z0-9]{16,}\b/;

/** 从文本中提取第一个完整邮箱（先按分隔符切 token 精确匹配；失败后退化为全文无锚点扫描） */
function extractEmail(text: string): string | null {
  // 逐 token 匹配：把文本按空白/标点切分后逐段验证，避免贪婪匹配截断
  const tokens = text.split(/[\s，。；、：:,;:()（）\[\]""''！!?？]+/);
  for (const t of tokens) {
    if (EMAIL_RE.test(t.trim())) return t.trim();
  }
  // 兜底：地址与前后文字无分隔符（"兆恒的邮箱1104299813@qq.com"）时，
  // 无锚点扫描出候选片段，再过严格锚定校验保证干净
  const loose = text.match(
    /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/,
  );
  if (loose && EMAIL_RE.test(loose[0])) return loose[0];
  return null;
}

/** 自指词：命中才认定 owner=self（"用户邮箱"是提取惯例的第三人称本人表述） */
const SELF_MARKERS = ['我的', '本人的', '自己的', '我是', '我的qq', '我的邮箱', '用户邮箱'];

/** 第三方归属短语："XX的邮箱/电话/飞书"，捕获 XX 作为 owner */
const THIRD_PARTY_RE =
  /([\u4e00-\u9fa5A-Za-z0-9]{1,8})(?:的)(?:qq|QQ)?(?:邮箱|电话|手机号|手机|飞书)/;

interface BackfillDecision {
  id: number;
  userId: string;
  content: string;
  kind: 'my_email' | 'my_phone' | 'my_feishu_id' | 'contact' | null;
  value: string | null;
  owner: string | null;
  label: string | null;
  reason: string;
}

/** 对单条记忆做判定（纯函数，便于审查；导出供离线验证样本判定结果） */
export function decide(content: string): Omit<BackfillDecision, 'id' | 'userId' | 'content'> {
  // 群聊 ID 守卫：oc_ 前缀 + 群聊/chat_id 语境 = 飞书群 chat_id，不是个人联系 ID，
  // 也不属于本人 open_id——第一期 kind 体系不含群 ID，保持普通记忆
  if (/群聊|chat_id|飞书群|功能群/.test(content)) {
    return { kind: null, value: null, owner: null, label: null, reason: '飞书群 chat_id（不属于个人身份/联系人，保持普通记忆）' };
  }

  const thirdParty = content.match(THIRD_PARTY_RE);

  // 归属名后处理：剥掉"我的朋友/我朋友/我的/朋友"等前缀，剩余部分才是真实 owner
  let thirdPartyName: string | null = null;
  if (thirdParty) {
    thirdPartyName = thirdParty[1]
      .replace(/^(?:我的朋友|我朋友|我的同事|我的|朋友|同事|同学|领导|老板)+/, '')
      .trim();
    // 剥完为空或属于"本人指代"（提取惯例用"用户/自己/本人/我"指代对话主角）→ 非第三方
    if (
      !thirdPartyName ||
      thirdPartyName === '我' ||
      thirdPartyName === '用户' ||
      thirdPartyName.includes('用户') ||
      thirdPartyName.includes('自己') ||
      thirdPartyName.includes('本人')
    ) {
      thirdPartyName = null;
    }
  }

  // 第三方联系人优先：即使句首有"我的"（"我的朋友兆恒的邮箱"），归属名是真人即归 contact
  // 注意：contact 的 value 必须是邮箱或飞书 ID（与 validateStructuredValue 口径一致），
  // 第三方电话暂不结构化（kind 校验不允许，避免回填出守护规则拒绝的脏数据）
  if (thirdPartyName) {
    const email = extractEmail(content);
    const feishu = content.match(FEISHU_ID_RE)?.[0];
    if (email) {
      return { kind: 'contact', value: email, owner: thirdPartyName, label: '邮箱', reason: `第三方邮箱（owner=${thirdPartyName}）` };
    }
    if (feishu) {
      return { kind: 'contact', value: feishu, owner: thirdPartyName, label: '飞书', reason: `第三方飞书 ID（owner=${thirdPartyName}）` };
    }
    if (content.match(PHONE_RE)) {
      return { kind: null, value: null, owner: null, label: null, reason: '第三方电话（守护规则暂不支持 contact 电话，保持普通记忆）' };
    }
  }

  // 本人身份：自指词或"用户"指代（"用户的邮箱是…"是提取惯例的本人表述）+ 合法地址
  const hasSelfMarker =
    SELF_MARKERS.some((m) => content.includes(m)) ||
    (thirdParty !== null && thirdPartyName === null);
  if (hasSelfMarker) {
    const email = extractEmail(content);
    const phone = content.match(PHONE_RE)?.[0];
    const feishu = content.match(FEISHU_ID_RE)?.[0];
    if (email) {
      return { kind: 'my_email', value: email, owner: 'self', label: null, reason: '本人邮箱' };
    }
    if (feishu) {
      return { kind: 'my_feishu_id', value: feishu, owner: 'self', label: null, reason: '本人飞书 ID' };
    }
    if (phone) {
      return { kind: 'my_phone', value: phone, owner: 'self', label: null, reason: '本人手机' };
    }
  }

  return { kind: null, value: null, owner: null, label: null, reason: '未命中规则，保持普通记忆' };
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');

  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
  }

  try {
    const memories: Array<{
      id: number;
      userId: string;
      content: string;
      kind: string | null;
    }> = await AppDataSource.query(
      'SELECT id, userId, content, kind FROM `user_memory` WHERE kind IS NULL ORDER BY id ASC',
    );
    console.log(`待判定记忆 ${memories.length} 条\n`);

    const decisions: BackfillDecision[] = memories.map((m) => ({
      id: m.id,
      userId: m.userId,
      content: m.content,
      ...decide(m.content),
    }));

    // 审查表
    for (const d of decisions) {
      const masked = d.value ? `${d.value.slice(0, 4)}***` : '-';
      console.log(
        `[${d.kind ?? 'skip'}] id=${d.id} userId=${d.userId} value=${masked} owner=${d.owner ?? '-'} | ${d.content.slice(0, 50)} | ${d.reason}`,
      );
    }

    const hits = decisions.filter((d) => d.kind !== null);
    console.log(`\n命中 ${hits.length} 条，未命中 ${decisions.length - hits.length} 条`);

    if (!apply) {
      console.log('\n预览模式（未写入）。确认无误后加 --apply 执行。');
      return;
    }

    for (const d of hits) {
      await AppDataSource.query(
        'UPDATE `user_memory` SET kind = ?, value = ?, owner = ?, label = ? WHERE id = ?',
        [d.kind, d.value, d.owner, d.label, d.id],
      );
    }
    console.log(`\n已回填 ${hits.length} 条。`);
  } finally {
    if (AppDataSource.isInitialized) {
      await AppDataSource.destroy();
    }
  }
}

main().catch((err) => {
  console.error('回填失败:', err);
  process.exit(1);
});
