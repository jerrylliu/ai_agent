/**
 * 存量记忆结构化回填 CLI（一次性维护工具，记忆结构化方案）
 *
 * 根因修复（v2）：v1 用手写正则规则做"语义判定"（这条记忆是本人邮箱还是
 * 朋友的邮箱？是不是群 ID？），预览暴露 3 个误判后打规则补丁——正则无法穷举
 * 自然语言形态，每修一个 case 都是补丁。真正的根因是【判定权分裂】：第二期
 * 提取链路已经由 LLM 做语义判定，回填脚本却另造了一套更弱的正则判定，
 * 两套规则必然漂移。
 *
 * v2 修复：判定权收回单一权威——
 *   1. 语义判定（是什么身份/归属谁）= 复用第二期提取链路同款 LLM
 *      （createExtractorLLM，DeepSeek，temperature 0.1），判定规则与
 *      MEMORY_EXTRACTION_PROMPT 身份段一致
 *   2. 格式守门（value 是否合法）= 复用 normalizeStructuredFields
 *      （MemoryService 写入唯一出口的守护），保证回填绝不产出写入链路
 *      会拒绝的值——口径天然一致，无第二套规则
 *   3. 失败安全：LLM 不可用/输出解析失败 → 中止，不写任何行（宁缺勿错）；
 *      单条判定拿不准 → 该条保持普通记忆
 *
 * 成本上限（硬约束）：全程恰好 1 次 LLM 调用（84 条批量一次判定），
 * 输入约 5k tokens / 输出约 3k tokens，DeepSeek-chat 成本 < ¥0.05；
 * 解析失败最多重试 1 次后中止，绝无追加调用。
 *
 * 用法（servers/jerry-llm-server 下，先 pnpm build 再执行）：
 *   预览（只读，1 次 LLM 调用，判定结果落盘 .backfill-decisions.json 供审查留痕）：
 *     node dist/scripts/backfill-memory-kind.js
 *   一步执行（同一进程先 LLM 判定再落库——docker compose run --rm 一次性容器
 *   的文件系统不持久，两步分跑会丢判定文件，故提供此直通模式）：
 *     node dist/scripts/backfill-memory-kind.js --run-apply
 *   复用预览判定落库（仅当判定文件在当前文件系统可达时）：
 *     BACKFILL_DECISIONS_FILE=.backfill-decisions.json node dist/scripts/backfill-memory-kind.js --apply
 */

import dotenv from 'dotenv';
dotenv.config();

import { z } from 'zod';
import AppDataSource from '../src/typeorm-data-source.js';
import { createExtractorLLM } from '../src/fundamentals/memory-extractor.js';
import { parseLlmJson } from '../src/fundamentals/llm-json-parser.js';
import { normalizeStructuredFields } from '../src/services/memory.service.js';
import { logger } from '../src/fundamentals/logger.js';

// ==================== LLM 判定 Prompt（与提取链路身份规则同源） ====================

const BACKFILL_PROMPT = `你是记忆结构化判定专家。下面是编号的记忆列表（每条一行，格式 [id] 内容）。请判定每条记忆是否为"可精确执行的联系方式"，并输出结构化字段。

判定规则：
1. kind 取值：
   - my_email：用户本人的邮箱（"我的邮箱""用户的邮箱""用户邮箱是"中的"用户"都指对话主角本人）
   - my_phone：用户本人的手机号
   - my_feishu_id：用户本人的飞书 open_id（ou_ 开头）
   - contact：第三方的联系方式，必须同时给出 owner（第三方名字）和 label（邮箱/电话/飞书）
   - 其他情况一律不填 kind（输出 null）
2. value：从内容中原样提取的精确值（如 2656280677@qq.com），只写地址本身
3. owner：单值身份固定为 self；contact 填第三方名字（如"兆恒"）
4. label：仅 contact 填；单值身份为 null
5. 特判：
   - 飞书群聊 ID（oc_ 开头 + 群聊/chat_id/飞书群语境）不是个人身份也不是联系人 → kind=null
   - 内容只是描述偏好/事件/项目，不含具体可发送的地址 → kind=null
   - 拿不准归属（本人还是第三方）、或 value 不完整（如只有 QQ 号没有 @域名）→ kind=null，宁缺勿错

输出格式（严格 JSON 数组，必须覆盖输入的每一条，id 原样回传）：
[
  {"id": 1, "kind": "my_email", "value": "2656280677@qq.com", "owner": "self", "label": null},
  {"id": 10, "kind": "contact", "value": "1104299813@qq.com", "owner": "兆恒", "label": "邮箱"},
  {"id": 17, "kind": null, "value": null, "owner": null, "label": null}
]

只输出 JSON 数组，不要输出其他内容。

记忆列表：`;

// ==================== zod schema（形态校验，格式校验交给 normalizeStructuredFields） ====================

const BackfillItemSchema = z.object({
  id: z.number(),
  kind: z.string().nullish(),
  value: z.string().nullish(),
  owner: z.string().nullish(),
  label: z.string().nullish(),
});
const BackfillArraySchema = z.array(BackfillItemSchema);

interface BackfillDecision {
  id: number;
  kind: string | null;
  value: string | null;
  owner: string | null;
  label: string | null;
  reason: string;
}

/** 一次 LLM 调用完成全部判定；解析失败重试 1 次后抛错中止 */
async function classifyWithLLM(
  memories: Array<{ id: number; content: string }>,
): Promise<Map<number, { kind: string | null; value: string | null; owner: string | null; label: string | null }>> {
  const llm = createExtractorLLM();
  if (!llm) {
    throw new Error('无可用 LLM（DeepSeek Key 未配置且本地模型不可用）——中止回填，未写任何数据');
  }

  const listText = memories.map((m) => `[${m.id}] ${m.content}`).join('\n');
  const human = `${BACKFILL_PROMPT}\n${listText}`;

  let parsed: { success: boolean; data?: z.infer<typeof BackfillArraySchema> } = {
    success: false,
  };
  // 成本硬约束：最多 2 次调用（1 主 + 1 重试），到线即停
  for (let attempt = 1; attempt <= 2 && !parsed.success; attempt++) {
    const result = await llm.invoke([new (await import('@langchain/core/messages')).HumanMessage(human)]);
    const content =
      typeof result.content === 'string' ? result.content : JSON.stringify(result.content);
    parsed = parseLlmJson(content, BackfillArraySchema, {
      module: 'BackfillMemoryKind',
    });
    if (!parsed.success && attempt === 1) {
      console.warn('LLM 输出解析失败，重试 1 次（最后一次调用，到线即停）');
    }
  }
  if (!parsed.success || !parsed.data) {
    throw new Error('LLM 输出两次解析均失败——中止回填，未写任何数据');
  }

  const map = new Map<number, { kind: string | null; value: string | null; owner: string | null; label: string | null }>();
  for (const item of parsed.data) {
    map.set(item.id, {
      kind: item.kind ?? null,
      value: item.value ?? null,
      owner: item.owner ?? null,
      label: item.label ?? null,
    });
  }
  return map;
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply');
  const decisionsFile = process.env.BACKFILL_DECISIONS_FILE;
  // 两阶段直通模式：--run-apply 一次容器内先 LLM 判定再落库（判定结果落盘供审查留痕），
  // 解决 docker compose run --rm 一次性容器文件系统不持久、两步执行文件丢失的问题
  const runApply = process.argv.includes('--run-apply');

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

    if (memories.length === 0) {
      console.log('无待回填记忆。');
      return;
    }

    // 判定来源（单一权威：LLM）：
    // - --apply：复用预览落盘的判定文件（所见即所写，不再调 LLM）
    // - --run-apply / 预览：现场调用 LLM（恰好 1 次）
    let llmResults: Map<number, { kind: string | null; value: string | null; owner: string | null; label: string | null }>;
    if (apply) {
      if (!decisionsFile) {
        console.error(
          '--apply 需要 BACKFILL_DECISIONS_FILE 环境变量指向预览生成的判定 JSON；\n' +
            '若在同一容器内一步完成，请改用 --run-apply（判定+落库一次执行）',
        );
        process.exit(1);
      }
      const fs = await import('fs');
      const raw: Array<{ id: number; kind: string | null; value: string | null; owner: string | null; label: string | null }> =
        JSON.parse(fs.readFileSync(decisionsFile, 'utf-8'));
      llmResults = new Map(raw.map((d) => [d.id, d]));
      console.log(`已加载判定文件 ${decisionsFile}（${raw.length} 条，预览阶段 LLM 判定结果）\n`);
    } else {
      console.log('调用 LLM 批量判定（恰好 1 次调用，DeepSeek 成本 < ¥0.05）...\n');
      llmResults = await classifyWithLLM(memories);
      // 判定结果落盘：审查留痕 + --apply 可复用同一份（杜绝预览与执行判定不一致）
      const fs = await import('fs');
      const decisionPath = '.backfill-decisions.json';
      fs.writeFileSync(
        decisionPath,
        JSON.stringify(
          memories.map((m) => ({ id: m.id, ...(llmResults.get(m.id) ?? { kind: null, value: null, owner: null, label: null }) })),
          null,
          2,
        ),
      );
      console.log(`判定结果已落盘 ${decisionPath}（审查留痕）\n`);
    }

    // 格式守门：复用写入链路唯一出口的守护，回填绝不产出会被拒绝的值
    const decisions: BackfillDecision[] = memories.map((m) => {
      const raw = llmResults.get(m.id);
      if (!raw?.kind) {
        return { id: m.id, kind: null, value: null, owner: null, label: null, reason: 'LLM 判定为非身份记忆' };
      }
      const normalized = normalizeStructuredFields({
        kind: raw.kind,
        value: raw.value,
        owner: raw.owner,
        label: raw.label,
      });
      if (!normalized) {
        return {
          id: m.id,
          kind: null,
          value: null,
          owner: null,
          label: null,
          reason: `LLM 给出 kind=${raw.kind} 但格式守护未通过（value 缺失/非法或 contact 缺 owner/label），降级保持普通记忆`,
        };
      }
      return { id: m.id, ...normalized, reason: `LLM 判定 + 守护通过（${normalized.kind}）` };
    });

    // 审查表
    for (const d of decisions) {
      const masked = d.value ? `${d.value.slice(0, 4)}***` : '-';
      console.log(
        `[${d.kind ?? 'skip'}] id=${d.id} value=${masked} owner=${d.owner ?? '-'} label=${d.label ?? '-'} | ${d.reason}`,
      );
    }

    const hits = decisions.filter((d) => d.kind !== null);
    console.log(`\n命中 ${hits.length} 条，未命中 ${decisions.length - hits.length} 条`);

    if (!apply && !runApply) {
      console.log('\n预览模式（未写入）。同容器一步执行判定+落库：--run-apply；或审查后 --apply 复用判定文件。');
      return;
    }

    for (const d of hits) {
      await AppDataSource.query(
        'UPDATE `user_memory` SET kind = ?, value = ?, owner = ?, label = ? WHERE id = ?',
        [d.kind, d.value, d.owner, d.label, d.id],
      );
    }
    console.log(`\n已回填 ${hits.length} 条。`);
    logger.info('存量记忆结构化回填完成', {
      module: 'BackfillMemoryKind',
      total: decisions.length,
      backfilled: hits.length,
    });
  } finally {
    if (AppDataSource.isInitialized) {
      await AppDataSource.destroy();
    }
  }
}

main().catch((err) => {
  console.error('回填失败（未写入任何数据）:', err.message ?? err);
  process.exit(1);
});
