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

/** 从文本中提取第一个完整邮箱（全文匹配 EMAIL_RE 的片段） */
function extractEmail(text: string): string | null {
  // 逐 token 匹配：把文本按空白/标点切分后逐段验证，避免贪婪匹配截断
  const tokens = text.split(/[\s，。；、：:,;:()（）\[\]""''！!?？]+/);
  for (const t of tokens) {
    if (EMAIL_RE.test(t.trim())) return t.trim();
  }
  return null;
}

/** 自指词：命中才认定 owner=self */
const SELF_MARKERS = ['我的', '本人的', '自己的', '我是', '我的qq', '我的邮箱'];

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

/** 对单条记忆做判定（纯函数，便于审查） */
function decide(content: string): Omit<BackfillDecision, 'id' | 'userId' | 'content'> {
  const thirdParty = content.match(THIRD_PARTY_RE);
  const hasSelfMarker = SELF_MARKERS.some((m) => content.includes(m));

  // 第三方归属优先："朋友兆恒的邮箱"即使含"我的"也归 contact（"我的朋友兆恒的邮箱"）
  // 注意：contact 的 value 必须是邮箱或飞书 ID（与 validateStructuredValue 口径一致），
  // 第三方电话暂不结构化（kind 校验不允许，避免回填出守护规则拒绝的脏数据）
  if (thirdParty && !hasSelfMarker) {
    const name = thirdParty[1];
    const email = extractEmail(content);
    const feishu = content.match(FEISHU_ID_RE)?.[0];
    if (email) {
      return { kind: 'contact', value: email, owner: name, label: '邮箱', reason: `第三方邮箱（owner=${name}）` };
    }
    if (feishu) {
      return { kind: 'contact', value: feishu, owner: name, label: '飞书', reason: `第三方飞书 ID（owner=${name}）` };
    }
    if (content.match(PHONE_RE)) {
      return { kind: null, value: null, owner: null, label: null, reason: '第三方电话（守护规则暂不支持 contact 电话，保持普通记忆）' };
    }
  }

  // 本人身份：自指词 + 合法地址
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
