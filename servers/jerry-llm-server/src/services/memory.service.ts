import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, In } from 'typeorm';
import { ChatHistory } from '../entities/chat-history.entity';
import { UserMemory } from '../entities/user-memory.entity';
import {
  extractMemories,
  mergeMemories,
  shouldExtractMemory,
  guardCategory,
} from '../fundamentals/memory-extractor';
import { logger } from '../fundamentals/logger';
import { config } from '../fundamentals/config';
import {
  searchMemoryVectors,
  countMemoryVectorsForUser,
  upsertMemoryVector,
  deleteMemoryVector,
  deleteAllMemoryVectorsForUser,
  rebuildMemoryVectorsForUser,
} from '../fundamentals/vector-store/memory-collection';

// ==================== 三级瀑布注入（memory-vector-retrieval-plan.md §5） ====================

/** 注入条目的最小形态（供 System Prompt 拼接） */
export interface MemoryInjectItem {
  id: number;
  content: string;
}

/**
 * 粗估 token 数：中文场景经验值 字符数/1.5（方案 §9 预算口径）
 */
function estimateTokens(text: string): number {
  return Math.ceil(text.length / 1.5);
}

// ==================== 结构化身份字段（记忆结构化方案·第一期） ====================

/** 单值身份 kind：同一用户下只允许一条生效（新写覆盖旧值） */
export const SINGLE_VALUE_MEMORY_KINDS = [
  'my_email',
  'my_phone',
  'my_feishu_id',
] as const;

export type SingleValueMemoryKind = (typeof SINGLE_VALUE_MEMORY_KINDS)[number];

/** 全部合法 kind（含多值 contact） */
export const MEMORY_KINDS = [...SINGLE_VALUE_MEMORY_KINDS, 'contact'] as const;

/** 飞书 ID 格式：ou_/oc_ 前缀 + ≥16 位随机串（与磁盘报告链路 FEISHU_ID_RE 口径一致） */
const FEISHU_ID_FORMAT_RE = /^(?:ou|oc)_[A-Za-z0-9]{16,}$/;

/** 手机号格式（宽松：11 位数字，容忍 +86 前缀） */
const PHONE_FORMAT_RE = /^(?:\+?86)?1[3-9]\d{9}$/;

/** 邮箱格式：严格校验（与 send-notification EMAIL_STRICT_RE 同口径） */
const EMAIL_FORMAT_RE =
  /^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}$/;

/**
 * 按 kind 校验 value 格式
 *
 * @returns 合法返回归一化后的值；非法返回 null（调用方不落结构化字段，只留 content）
 */
export function validateStructuredValue(
  kind: string,
  value: string,
): string | null {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 255) return null;
  switch (kind) {
    case 'my_email':
    case 'contact':
      // contact 的 value 也应是邮箱或飞书 ID（联系人必须有可发送地址）
      return EMAIL_FORMAT_RE.test(trimmed) || FEISHU_ID_FORMAT_RE.test(trimmed)
        ? trimmed
        : null;
    case 'my_phone':
      return PHONE_FORMAT_RE.test(trimmed) ? trimmed : null;
    case 'my_feishu_id':
      return FEISHU_ID_FORMAT_RE.test(trimmed) ? trimmed : null;
    default:
      return null;
  }
}

/**
 * 按 kind 从自由文本中确定性提取候选值（提取/合并/编辑三条更新路径共用）
 *
 * 存在理由：LLM 产出的结构化字段可能因"合并转述/用户改写 content"而与最终
 * content 失联（value 说旧邮箱、content 说新邮箱）。根因修复规则：
 * 【value 的真相 = 从最终 content 确定性重取，LLM 字段只是优先来源】。
 * 候选值必须再过 validateStructuredValue 同一防线才返回，绝不产出守护拒绝的值
 *
 * @returns 校验通过的值；文本中没有该 kind 的合法值时返回 null（调用方保留旧值）
 */
export function extractStructuredValueFromText(
  kind: string,
  text: string,
): string | null {
  if (!text) return null;
  const candidates: string[] = [];
  if (kind === 'my_email' || kind === 'contact') {
    const m = text.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/);
    if (m) candidates.push(m[0]);
  }
  if (kind === 'my_phone') {
    const m = text.match(/(?:\+?86)?1[3-9]\d{9}/);
    if (m) candidates.push(m[0]);
  }
  if (kind === 'my_feishu_id' || kind === 'contact') {
    const m = text.match(/\b(?:ou|oc)_[A-Za-z0-9]{16,}\b/);
    if (m) candidates.push(m[0]);
  }
  for (const c of candidates) {
    const valid = validateStructuredValue(kind, c);
    if (valid) return valid;
  }
  return null;
}

/**
 * 校验并归一化一组结构化字段
 *
 * 守护规则（写入唯一出口，所有写路径经此）：
 * 1. kind 不合法 → 整组视为普通记忆（返回 null）
 * 2. owner 缺省时：单值身份默认 self，contact 必须显式给 owner
 * 3. value 格式按 kind 校验，非法 → 返回 null（宁可降级为普通记忆，不留脏数据）
 * 4. contact 必须有 label；单值身份忽略 label（固定 null）
 */
export function normalizeStructuredFields(fields: {
  kind?: string | null;
  value?: string | null;
  owner?: string | null;
  label?: string | null;
}): { kind: string; value: string; owner: string | null; label: string | null } | null {
  const kind = fields.kind?.trim().toLowerCase();
  if (!kind || !(MEMORY_KINDS as readonly string[]).includes(kind)) return null;

  const value = validateStructuredValue(kind, fields.value ?? '');
  if (!value) return null;

  const owner = fields.owner?.trim();
  const label = fields.label?.trim();

  if (kind === 'contact') {
    // 多值联系人：必须知道"是谁的"（owner）和"怎么称呼"（label），缺一降级
    if (!owner || !label) return null;
    return { kind, value, owner, label };
  }
  // 单值身份：owner 固定 self（用户自己的邮箱/手机/飞书），label 不适用
  return { kind, value, owner: 'self', label: null };
}

/**
 * 三路结果按记忆 id 去重合并（①核心 → ②检索 → ③兜底 优先级递减），
 * 超出 Token 预算时按优先级截断（预算内条数不固定——企业级通行做法）
 */
export function mergeWithBudget(
  layers: MemoryInjectItem[][],
  budgetTokens: number,
): MemoryInjectItem[] {
  const seen = new Set<number>();
  const result: MemoryInjectItem[] = [];
  let used = 0;
  for (const layer of layers) {
    for (const item of layer) {
      if (seen.has(item.id)) continue;
      const cost = estimateTokens(item.content);
      if (used + cost > budgetTokens) continue; // 该层超预算：跳过剩余（同层不混搭，保优先级语义）
      seen.add(item.id);
      result.push(item);
      used += cost;
    }
  }
  return result;
}

@Injectable()
export class MemoryService {
  constructor(
    @InjectRepository(ChatHistory)
    private chatHistoryRepository: Repository<ChatHistory>,
    @InjectRepository(UserMemory)
    private userMemoryRepository: Repository<UserMemory>,
  ) {}

  // ==================== 查询（UI / 控制器） ====================

  /**
   * 获取用户的所有记忆
   */
  async getUserMemories(userId: string): Promise<UserMemory[]> {
    return this.userMemoryRepository.find({
      where: { userId },
      order: { importance: 'DESC', updatedAt: 'DESC' },
    });
  }

  /**
   * 获取用户记忆的文本内容（用于注入 System Prompt）
   */
  async getUserMemoryTexts(
    userId: string,
    limit: number = 20,
  ): Promise<string[]> {
    const memories = await this.userMemoryRepository.find({
      where: { userId },
      order: { importance: 'DESC', updatedAt: 'DESC' },
      take: limit,
    });
    return memories.map((m) => m.content);
  }

  // ==================== 结构化身份读取（记忆结构化方案·第一期） ====================

  /**
   * 按 kind 精确查询用户的结构化身份值（如"用户本人的邮箱"）
   *
   * 确定性查表：无正则猜测、无向量检索、无 LLM 参与。
   * 排序规则 importance DESC, updatedAt DESC：重要性高的优先
   * （用户手动标记的邮箱优先于随口一提的），同级取最新的。
   *
   * @param kind 结构化类型（my_email / my_phone / my_feishu_id）
   * @param label 可选，仅 kind=contact 时使用（按联系人标签精确匹配）
   * @param owner 可选，contact 场景按归属人过滤；单值身份由内部固定 self
   * @returns 归一化 value；用户没有该类结构化记忆时返回 null
   */
  async getStructuredValue(
    userId: string,
    kind: string,
    label?: string,
    owner?: string,
  ): Promise<string | null> {
    // 用 Record 构造 where：contact 的 owner/label 可能为 null（TypeORM FindOptionsWhere
    // 不接受 string|null 联合类型直接赋值），实体列本身 nullable，null 等值匹配语义正确
    const where: Record<string, unknown> = { userId, kind };
    if (label !== undefined) {
      where.label = label;
      if (owner !== undefined) where.owner = owner;
    } else {
      // 单值身份查询不限定 owner：写入口已保证单值 kind 的 owner 固定 self
      where.owner = 'self';
    }
    const memory = await this.userMemoryRepository.findOne({
      where,
      order: { importance: 'DESC', updatedAt: 'DESC' },
    });
    return memory?.value ?? null;
  }

  /**
   * 结构化写入唯一出口：单值身份 UPSERT（同 kind 覆盖旧值），多值 contact 新建
   *
   * 为什么收口在这里：单值 kind（如 my_email）在同一用户下只能有一条生效，
   * 直接 create+save 会积累历史邮箱导致查询歧义。所有写路径（提取/手动添加/
   * 编辑）涉及结构化字段时必须走本方法。
   *
   * @returns 落库后的记忆；fields 守护失败返回 null（调用方按普通记忆处理）
   */
  async upsertStructuredMemory(
    userId: string,
    fields: {
      content: string;
      kind?: string | null;
      value?: string | null;
      owner?: string | null;
      label?: string | null;
      importance?: number;
      sourceSessionId?: string;
    },
  ): Promise<UserMemory | null> {
    const normalized = normalizeStructuredFields(fields);
    if (!normalized) return null;

    if (normalized.kind === 'contact') {
      // 多值联系人：同 (userId, kind, owner, label) 覆盖（改电话号码场景）
      // Record 构造规避 FindOptionsWhere 对 nullable 列的联合类型限制
      const where: Record<string, unknown> = {
        userId,
        kind: 'contact',
        owner: normalized.owner,
        label: normalized.label,
      };
      const existing = await this.userMemoryRepository.findOne({ where });
      if (existing) {
        const contentChanged = existing.content !== fields.content;
        existing.content = fields.content;
        existing.value = normalized.value;
        // 与单值身份同一语义：手动标记的重要性不被后续提取覆盖回去
        existing.importance = Math.max(existing.importance, fields.importance ?? 3);
        const saved = await this.userMemoryRepository.save(existing);
        await this.syncVectorAfterWrite(saved, contentChanged);
        return saved;
      }
    } else {
      // 单值身份：同 (userId, kind, owner='self') 只保留一条，覆盖旧值
      const where: Record<string, unknown> = {
        userId,
        kind: normalized.kind,
        owner: 'self',
      };
      const existing = await this.userMemoryRepository.findOne({ where });
      if (existing) {
        const contentChanged = existing.content !== fields.content;
        existing.content = fields.content;
        existing.value = normalized.value;
        // 单值身份用 max(importance)：用户手动标记 5 的邮箱不被后续提取的 3 覆盖回去
        existing.importance = Math.max(existing.importance, fields.importance ?? 3);
        const saved = await this.userMemoryRepository.save(existing);
        await this.syncVectorAfterWrite(saved, contentChanged);
        return saved;
      }
    }

    const memory = this.userMemoryRepository.create({
      content: fields.content,
      category: 'fact',
      importance: fields.importance ?? 3,
      userId,
      sourceSessionId: fields.sourceSessionId,
      kind: normalized.kind,
      value: normalized.value,
      owner: normalized.owner,
      label: normalized.label,
    });
    const saved = await this.userMemoryRepository.save(memory);
    await this.syncVectorAfterWrite(saved, true);
    return saved;
  }

  // ==================== 注入链路：三级瀑布 ====================

  /**
   * 为本轮对话注入用户记忆（三级瀑布，方案 §5）
   *
   * ① 核心层：importance=5 直查 MySQL，永远注入（与向量库零耦合的保险丝）
   * ② 检索层：向量语义检索 top-K（query=当前消息+最近2轮；超时/异常落③）
   * ③ 兜底层：MySQL LIKE 关键词命中 + importance+时间 top-20（现状行为）
   *
   * 降级保证：向量层任何故障 → 自动落③，最差等于改造前 top-20 行为；
   * 降级是"吵闹"的：warn 日志留痕（Loki 可观测），不沉默吞掉
   *
   * @param userId 用户 ID（多用户隔离：所有查询强制限定）
   * @param retrievalQuery 检索查询文本（当前消息+最近 1~2 轮；纯图片/空文本传空串→跳过②）
   * @returns 注入 System Prompt 的记忆文本数组
   */
  async getMemoriesForInjection(
    userId: string,
    retrievalQuery: string = '',
  ): Promise<{ memoryTexts: string[]; injectedIds: number[] }> {
    // 开关关闭：完全回到现状 top-20 行为（回滚开关）
    if (!config.memoryVectorEnabled) {
      return this.top20Fallback(userId);
    }

    // ---------- ① 核心层：importance=5，直查 MySQL ----------
    const coreMemories = await this.userMemoryRepository.find({
      where: { userId, importance: 5 },
      order: { updatedAt: 'DESC' },
      take: config.memoryCoreLayerLimit,
    });
    const coreItems: MemoryInjectItem[] = coreMemories.map((m) => ({
      id: m.id,
      content: m.content,
    }));

    // ---------- ③ 兜底层：LIKE 关键词 + top-20（现状行为，永远可用） ----------
    const fallbackMemories = await this.getFallbackMemories(userId);

    // ---------- ② 检索层：向量检索（故障自动降级） ----------
    let vectorItems: MemoryInjectItem[] = [];
    let vectorHealthy = true;
    const query = retrievalQuery.trim();
    if (query.length === 0) {
      // 边界规则：query 无文本（纯图片/空消息）跳过②——无意义 embedding 只产生噪声召回
      vectorHealthy = false;
    } else {
      try {
        const hits = await this.searchWithTimeout({
          query,
          userId,
          topK: config.memoryRetrievalTopK,
        });
        vectorItems = hits.map((h) => ({
          id: h.memoryId,
          content: h.content,
        }));
      } catch (e: any) {
        vectorHealthy = false;
        logger.warn('记忆向量检索失败，降级到兜底层', {
          module: 'MemoryService',
          userId,
          error: e.message,
        });
      }
    }

    // 真假空判定：仅在检索层确实空手而归时才值得查（命中了 8 条说明向量层健康，
    // 每轮都跑 count 是白浪费两次查询）
    if (vectorHealthy && query.length > 0 && vectorItems.length === 0) {
      void this.detectAndHealFalseEmpty(userId).catch(() => {
        /* 自愈内部已记日志，这里保证不阻塞注入 */
      });
    }

    // ---------- 合并（①→②→③ 优先级）+ Token 预算 ----------
    // 兜底条目带真实 id：mergeWithBudget 的 seen 去重会自动跳过核心层/检索层
    // 已命中的记忆——否则 importance=5 的记忆会从核心层和兜底层各注入一次
    const fallbackItems: MemoryInjectItem[] = fallbackMemories.map((m) => ({
      id: m.id,
      content: m.content,
    }));
    const merged = mergeWithBudget(
      [coreItems, vectorItems, fallbackItems],
      config.memoryInjectTokenBudget,
    );

    // ---------- 访问计数：所有真实被注入的记忆统一递增（供后续衰减/统计） ----------
    const injectedIds = Array.from(
      new Set(merged.map((m) => m.id).filter((id) => id > 0)),
    );
    if (injectedIds.length > 0) {
      try {
        await this.userMemoryRepository.increment(
          { id: In(injectedIds) },
          'accessCount',
          1,
        );
      } catch (e: any) {
        // 计数失败不影响注入主流程
        logger.debug('记忆访问计数递增失败', {
          module: 'MemoryService',
          error: e.message,
        });
      }
    }

    logger.info('三级瀑布记忆注入完成', {
      module: 'MemoryService',
      userId,
      coreCount: coreItems.length,
      vectorCount: vectorItems.length,
      vectorHealthy,
      finalCount: merged.length,
    });

    return { memoryTexts: merged.map((m) => m.content), injectedIds };
  }

  /**
   * 兜底注入候选（现状 top-20 行为，方案 §5.1 ③层）
   *
   * 返回记忆对象（含 id）：供合并层按真实 id 去重——importance=5 的记忆
   * 同时存在于核心层与 top-20 时，只注入核心层那一份
   */
  private async getFallbackMemories(userId: string): Promise<UserMemory[]> {
    return this.userMemoryRepository.find({
      where: { userId },
      order: { importance: 'DESC', updatedAt: 'DESC' },
      take: 20,
    });
  }

  /**
   * 开关关闭路径：与改造前逐字节一致的 top-20 注入 + 访问计数
   */
  private async top20Fallback(
    userId: string,
  ): Promise<{ memoryTexts: string[]; injectedIds: number[] }> {
    const userMemories = await this.userMemoryRepository.find({
      where: { userId },
      order: { importance: 'DESC', updatedAt: 'DESC' },
      take: 20,
    });

    const memoryTexts = userMemories.map((m) => m.content);
    const injectedIds = userMemories.map((m) => m.id);

    if (injectedIds.length > 0) {
      await this.userMemoryRepository.increment(
        { id: In(injectedIds) },
        'accessCount',
        1,
      );
    }

    return { memoryTexts, injectedIds };
  }

  /**
   * 带超时的向量检索（方案 §5.4-2：故障最常见形态是吊着不响应而非抛错）
   */
  private async searchWithTimeout(params: {
    query: string;
    userId: string;
    topK: number;
  }) {
    return Promise.race([
      searchMemoryVectors(params),
      new Promise<never>((_, reject) =>
        setTimeout(
          () =>
            reject(
              new Error(`记忆向量检索超时(${config.memoryVectorTimeoutMs}ms)`),
            ),
          config.memoryVectorTimeoutMs,
        ),
      ),
    ]);
  }

  /**
   * 真假空判定 + 假空自愈（方案 §5.4-3）
   *
   * MySQL 有记忆但向量库查不到该用户任何向量 = 异常信号（collection 被删/
   * 重建失败/同步全挂）→ warn 告警 + 异步全量重建（真相重抄目录，秒级）
   */
  private async detectAndHealFalseEmpty(userId: string): Promise<void> {
    try {
      const [mysqlCount, vectorCount] = await Promise.all([
        this.userMemoryRepository.count({ where: { userId } }),
        countMemoryVectorsForUser(userId),
      ]);
      if (mysqlCount > 0 && vectorCount === 0) {
        logger.warn(
          '记忆假空检测命中：MySQL 有记忆但向量库为空，触发自愈重建',
          {
            module: 'MemoryService',
            userId,
            mysqlCount,
          },
        );
        await this.rebuildVectorsForUser(userId);
      }
    } catch (e: any) {
      // 判定本身依赖向量库，失败静默（此时②层大概率也已降级到③）
      logger.debug('记忆真假空判定失败', {
        module: 'MemoryService',
        error: e.message,
      });
    }
  }

  // ==================== 写穿同步（方案 §6） ====================

  /**
   * 写穿辅助：MySQL 已落库成功后同步向量库
   *
   * 收口所有写路径的唯一出口——新增写入口必须走这里，天然不漏同步。
   * 失败不抛出（真相已落库，目录错得起）：记"待同步"标记 + error 日志，
   * 修复手段 = 前端补传按钮 / 全量重建
   */
  private async syncVectorAfterWrite(
    memory: UserMemory,
    contentChanged: boolean,
  ): Promise<void> {
    try {
      await upsertMemoryVector({
        memoryId: memory.id,
        userId: memory.userId,
        // contentChanged=false（仅属性编辑）传 null → 只更新 metadata 不重新 embed
        content: contentChanged ? memory.content : null,
        category: memory.category,
        importance: memory.importance,
        updatedAt: memory.updatedAt,
      });
    } catch (e: any) {
      // 边界自愈：存量数据从未同步过向量（vectorSynced=false），此时仅改属性
      // 会命中"仅 metadata 更新但向量不存在"——自动降级全量重试一次，
      // 避免用户看到"待同步"还得手动补传
      if (!contentChanged && e.message?.includes('向量不存在')) {
        try {
          await upsertMemoryVector({
            memoryId: memory.id,
            userId: memory.userId,
            content: memory.content,
            category: memory.category,
            importance: memory.importance,
            updatedAt: memory.updatedAt,
          });
        } catch (retryError: any) {
          this.markVectorUnsynced(memory, retryError);
          return;
        }
      } else {
        this.markVectorUnsynced(memory, e);
        return;
      }
    }
    if (!memory.vectorSynced) {
      await this.userMemoryRepository
        .update({ id: memory.id }, { vectorSynced: true })
        .catch(() => {
          /* 标记失败不影响主流程 */
        });
    }
  }

  /**
   * 标记"待同步"（真相优先：不回滚 MySQL，error 日志留痕供 UI 展示徽标）
   */
  private markVectorUnsynced(memory: UserMemory, e: Error): void {
    logger.error('记忆向量同步失败，已标记待同步', {
      module: 'MemoryService',
      memoryId: memory.id,
      userId: memory.userId,
      error: e.message,
    });
    void this.userMemoryRepository
      .update({ id: memory.id }, { vectorSynced: false })
      .catch(() => {
        /* 标记失败不影响主流程 */
      });
  }

  /**
   * 单条补传：强制全量同步指定记忆到向量库（前端"待同步"补传按钮）
   *
   * 与 updateUserMemory 的分档不同：补传场景无论内容是否变化都要确保
   * 向量存在（可能历史上同步失败过），因此强制走全量 re-embed 路径
   *
   * @throws 记忆不存在/不属于该用户时抛错（防止跨用户操作他人记忆）
   */
  async syncSingleMemoryVector(
    memoryId: number,
    userId: string,
  ): Promise<void> {
    const memory = await this.userMemoryRepository.findOne({
      where: { id: memoryId, userId },
    });
    if (!memory) {
      throw new Error('记忆不存在');
    }
    await upsertMemoryVector({
      memoryId: memory.id,
      userId: memory.userId,
      content: memory.content,
      category: memory.category,
      importance: memory.importance,
      updatedAt: memory.updatedAt,
    });
    await this.userMemoryRepository.update(
      { id: memory.id },
      { vectorSynced: true },
    );
    logger.info('记忆向量单条补传完成', {
      module: 'MemoryService',
      memoryId,
      userId: memory.userId,
    });
  }

  /**
   * 全量重建某用户的记忆向量（迁移 / 手动对账 / 假空自愈 三合一，方案 §8）
   *
   * 重建成功后全部记忆标记为已同步；失败保持原状态并向上抛（控制器转 500）
   *
   * @returns 重建条数
   */
  async rebuildVectorsForUser(userId: string): Promise<number> {
    const memories = await this.userMemoryRepository.find({
      where: { userId },
    });
    const written = await rebuildMemoryVectorsForUser({
      userId,
      memories: memories.map((m) => ({
        id: m.id,
        content: m.content,
        category: m.category,
        importance: m.importance,
        updatedAt: m.updatedAt,
      })),
    });
    await this.userMemoryRepository.update({ userId }, { vectorSynced: true });
    return written;
  }

  // ==================== CRUD（写穿收口） ====================

  /**
   * 检查并提取用户记忆（异步调用，不阻塞聊天主流程）
   */
  async checkAndExtractMemories(
    sessionId: string,
    userId: string = 'default',
  ): Promise<void> {
    try {
      const messageCount = await this.chatHistoryRepository.count({
        where: { sessionId },
      });

      const sessionMemories = await this.userMemoryRepository.find({
        where: { sourceSessionId: sessionId },
      });
      const lastExtractionCount = sessionMemories.length > 0 ? messageCount : 0;

      if (!shouldExtractMemory(lastExtractionCount, messageCount)) {
        return;
      }

      logger.info('会话需要提取记忆', {
        module: 'MemoryService',
        sessionId,
        messageCount,
      });

      const messages = await this.chatHistoryRepository.find({
        where: { sessionId },
        order: { createdAt: 'ASC' },
      });

      if (messages.length === 0) {
        return;
      }

      const newMemories = await extractMemories(
        messages.map((msg) => ({
          role: msg.role,
          content: msg.content,
        })),
      );

      if (newMemories.length === 0) {
        logger.info('会话未提取到新记忆', {
          module: 'MemoryService',
          sessionId,
        });
        return;
      }

      const existingMemories = await this.getUserMemories(userId);
      const existingContents = existingMemories.map((m) => m.content);

      const mergeActions = await mergeMemories(newMemories, existingContents);

      let addedCount = 0;
      let updatedCount = 0;
      let skippedCount = 0;

      for (const action of mergeActions) {
        if (action.action === 'new') {
          const src = newMemories.find((m) => m.content === action.newMemory);
          // 结构化身份（第二期）：guard 校验通过的字段走 UPSERT 出口（单值覆盖/多值按 key）；
          // 单值身份 UPSERT 后仍需落一条普通 content 记忆吗？不需要——UPSERT 覆盖的
          // 行本身携带 content（已更新为本次提取文本），向量同步在出口内完成
          if (action.structured?.kind) {
            const upserted = await this.upsertStructuredMemory(userId, {
              content: action.newMemory,
              kind: action.structured.kind,
              value: action.structured.value,
              owner: action.structured.owner,
              label: action.structured.label,
              importance: src?.importance,
              sourceSessionId: sessionId,
            });
            if (upserted) {
              addedCount++;
              continue;
            }
            // UPSERT 失败（极端：guard 与 normalize 口径漂移）→ 降级为普通记忆，不留脏数据
            logger.warn('结构化记忆 UPSERT 失败，降级为普通记忆', {
              module: 'MemoryService',
              kind: action.structured.kind,
              content: action.newMemory.slice(0, 50),
            });
          }
          const memory = this.userMemoryRepository.create({
            content: action.newMemory,
            category: src?.category || 'fact',
            importance: src?.importance || 3,
            sourceSessionId: sessionId,
            userId,
          });
          await this.userMemoryRepository.save(memory);
          addedCount++;
          // 写穿：新记忆异步同步向量库（失败仅标记，不影响提取流程）
          await this.syncVectorAfterWrite(memory, true);
        } else if (
          action.action === 'update' &&
          action.existingMemoryIndex >= 0
        ) {
          const existing = existingMemories[action.existingMemoryIndex];
          if (existing) {
            // 结构化 update：已存在行本身是结构化行（或新内容带结构化字段）→ 走 UPSERT
            // 保证单值语义（覆盖 value 而非新增一行）
            if (action.structured?.kind || existing.kind) {
              // value 真相规则：LLM 字段优先；缺失/失联（merge 转述导致 content 键匹配
              // 失败）时从最终文本确定性重取——否则 content 说新邮箱、value 留旧邮箱
              const kind = action.structured?.kind ?? existing.kind;
              const value =
                action.structured?.value ??
                (kind ? extractStructuredValueFromText(kind, action.newMemory) : null) ??
                (existing.kind === kind ? existing.value : null);
              const upserted = await this.upsertStructuredMemory(userId, {
                content: action.newMemory,
                kind,
                value,
                owner: action.structured?.owner ?? existing.owner,
                label: action.structured?.label ?? existing.label,
                importance: Math.max(
                  existing.importance,
                  newMemories.find((m) => m.content === action.newMemory)
                    ?.importance || 3,
                ),
              });
              if (upserted) {
                updatedCount++;
                continue;
              }
              // UPSERT 失败 → 降级走普通 update（下方原逻辑），不中断
              logger.warn('结构化记忆 update UPSERT 失败，降级为普通更新', {
                module: 'MemoryService',
                memoryId: existing.id,
                kind: action.structured?.kind ?? existing.kind,
              });
            }
            await this.userMemoryRepository.update(
              { id: existing.id },
              {
                content: action.newMemory,
                importance: Math.max(
                  existing.importance,
                  newMemories.find((m) => m.content === action.newMemory)
                    ?.importance || 3,
                ),
              },
            );
            updatedCount++;
            // 写穿：更新后的记忆重新 embed（内容变更）
            const fresh = await this.userMemoryRepository.findOne({
              where: { id: existing.id },
            });
            if (fresh) {
              await this.syncVectorAfterWrite(fresh, true);
            }
          }
        } else {
          skippedCount++;
        }
      }

      logger.info('记忆提取完成', {
        module: 'MemoryService',
        added: addedCount,
        updated: updatedCount,
        skipped: skippedCount,
      });
    } catch (error: any) {
      logger.error('提取用户记忆失败', {
        module: 'MemoryService',
        error: error.message,
      });
    }
  }

  /**
   * 手动添加一条用户记忆（写穿：MySQL 落库 → 向量同步）
   *
   * 第二期：可选结构化字段。kind/value 通过守护时走结构化出口
   * （单值 UPSERT / contact 按 key 覆盖）；守护失败按普通记忆落库（content 保留）
   */
  async addUserMemory(
    content: string,
    category: string,
    importance: number,
    userId: string = 'default',
    structured?: {
      kind?: string | null;
      value?: string | null;
      owner?: string | null;
      label?: string | null;
    },
  ): Promise<UserMemory> {
    // 尝试结构化：成功 = 单值 UPSERT 或 contact 覆盖/新建（返回值必非 null）
    if (structured?.kind) {
      const upserted = await this.upsertStructuredMemory(userId, {
        content,
        ...structured,
        importance,
      });
      if (upserted) return upserted;
      // 守护失败（value 格式非法等）→ 降级为普通记忆，content 不丢
      logger.warn('手动添加记忆：结构化字段校验失败，降级为普通记忆', {
        module: 'MemoryService',
        kind: structured.kind,
      });
    }
    const memory = this.userMemoryRepository.create({
      content,
      category: guardCategory(category) ?? 'fact',
      importance,
      userId,
    });
    const saved = await this.userMemoryRepository.save(memory);
    await this.syncVectorAfterWrite(saved, true);
    return saved;
  }

  /**
   * 删除一条用户记忆（写穿：MySQL 删除 → 按 ID 精确删向量）
   *
   * @throws 记忆不存在/不属于该用户时抛错（防止跨用户删除他人记忆）
   */
  async deleteUserMemory(id: number, userId: string): Promise<void> {
    const memory = await this.userMemoryRepository.findOne({
      where: { id, userId },
    });
    if (!memory) {
      throw new Error('记忆不存在');
    }
    await this.userMemoryRepository.delete({ id });
    try {
      await deleteMemoryVector(memory.id);
    } catch (e: any) {
      // 目录删除失败：真相已删，向量成为孤儿——全量重建可清掉
      logger.error('记忆向量删除失败（孤儿向量，待全量重建清理）', {
        module: 'MemoryService',
        memoryId: memory.id,
        error: e.message,
      });
    }
  }

  /**
   * 更新一条用户记忆（写穿分档：内容变更 re-embed；仅属性变更只更新 metadata）
   *
   * 第二期：可选结构化字段。传 kind 时：守护通过 → 走 upsertStructuredMemory
   * （保持单值语义，value 变更触发 re-embed）；守护失败 → 抛错回传用户
   * （编辑是用户显式操作，静默降级会让用户误以为邮箱已改成功——这里必须吵闹）
   *
   * @throws 记忆不存在/不属于该用户时抛错（防止跨用户修改他人记忆）
   * @throws 结构化字段守护失败时抛错（value 格式非法等）
   */
  async updateUserMemory(
    id: number,
    userId: string,
    content?: string,
    category?: string,
    importance?: number,
    structured?: {
      kind?: string | null;
      value?: string | null;
      owner?: string | null;
      label?: string | null;
    },
  ): Promise<UserMemory> {
    const memory = await this.userMemoryRepository.findOne({
      where: { id, userId },
    });
    if (!memory) {
      throw new Error('记忆不存在');
    }

    // 用户显式编辑结构化字段：校验失败必须抛错而不是静默降级（与提取链路
    // "降级为普通记忆"不同的原因：提取是低置信自动行为，编辑是高置信显式操作）
    if (structured?.kind) {
      const finalContent = content ?? memory.content;
      const upserted = await this.upsertStructuredMemory(userId, {
        content: finalContent,
        ...structured,
        importance: importance ?? memory.importance,
      });
      if (upserted) {
        // UPSERT 覆盖到别的行（同 kind 已存在另一条）→ 删除当前旧行避免双邮箱
        if (upserted.id !== memory.id) {
          await this.userMemoryRepository.delete({ id: memory.id });
          try {
            await deleteMemoryVector(memory.id);
          } catch (e: any) {
            logger.error('结构化合并后删除旧记忆向量失败（孤儿，待重建清理）', {
              module: 'MemoryService',
              memoryId: memory.id,
              error: e.message,
            });
          }
        }
        return upserted;
      }
      throw new Error(
        '结构化字段校验失败：kind 必须是 my_email/my_phone/my_feishu_id/contact，' +
          'value 必须是符合该类型的完整值（如邮箱需含域名），contact 需要 owner 和 label',
      );
    }

    const contentChanged = content !== undefined && content !== memory.content;
    const categoryChanged =
      category !== undefined &&
      (guardCategory(category) ?? memory.category) !== memory.category;
    const importanceChanged =
      importance !== undefined && importance !== memory.importance;
    const attrsChanged = categoryChanged || importanceChanged;

    if (content !== undefined) memory.content = content;
    if (category !== undefined) {
      memory.category = guardCategory(category) ?? memory.category;
    }
    if (importance !== undefined) memory.importance = importance;
    // value 真相规则（与提取链路同源）：结构化行的 content 被改写时，从新文本
    // 确定性重取 value——用户把"邮箱是 a@qq.com"改成 b@qq.com，value 必须跟
    // 着变；新文本没有合法值（如改成了不含地址的描述）则保留旧值不猜
    let valueChanged = false;
    if (memory.kind && contentChanged) {
      const recovered = extractStructuredValueFromText(memory.kind, memory.content);
      if (recovered && recovered !== memory.value) {
        memory.value = recovered;
        valueChanged = true;
      }
    }
    const saved = await this.userMemoryRepository.save(memory);

    if (contentChanged) {
      // 内容变 = "意思"变 = 重新 embed（value 跟变时 metadata 同步在写穿内完成）
      await this.syncVectorAfterWrite(saved, true);
    } else if (attrsChanged || valueChanged) {
      // 仅属性变：换标签不重算指纹（零嵌入成本，方案 §4.4）
      await this.syncVectorAfterWrite(saved, false);
    }
    // 两者都没变：不同步（保存操作本身幂等）
    return saved;
  }

  /**
   * 清空用户所有记忆（写穿：MySQL 清空 → 按 userId 批量删向量）
   */
  async clearUserMemories(userId: string = 'default'): Promise<void> {
    await this.userMemoryRepository.delete({ userId });
    try {
      await deleteAllMemoryVectorsForUser(userId);
    } catch (e: any) {
      // 向量批量删除失败：全量重建/假空自愈兜底
      logger.error('清空记忆向量失败（待假空自愈清理）', {
        module: 'MemoryService',
        userId,
        error: e.message,
      });
    }
  }
}
