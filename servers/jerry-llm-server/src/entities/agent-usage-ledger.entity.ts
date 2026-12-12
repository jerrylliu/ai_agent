import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  Index,
} from 'typeorm';

/**
 * Agent 成本台账（P0-4）
 *
 * 每次请求完成时落一行，按 agentId 归因本次消耗的 token 与估算成本，
 * 用于"哪个 Agent 在烧钱"的按 Agent 分账分析。
 *
 * 与 llm-usage 表的关系：
 *   - llm_usage 记录请求级明细（面向用量统计/自动评估）
 *   - agent_usage_ledger 记录请求级"成本+归属"（面向多 Agent 成本分摊）
 *   两者同一时机写入，互不影响，便于后续把辅助 LLM 调用（查询改写/重排）
 *   也纳入台账而不污染原有用量口径。
 */
@Entity('agent_usage_ledger')
@Index('IDX_agent_usage_ledger_agent_created', ['agentId', 'createdAt'])
@Index('IDX_agent_usage_ledger_user_created', ['userId', 'createdAt'])
export class AgentUsageLedger {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ default: 'default', length: 64 })
  userId: string;

  // 注意：可空列必须显式声明 type。TypeScript 联合类型（string | null）
  // 经 emitDecoratorMetadata 反射为 Object，TypeORM 无法映射到 MySQL。
  @Column({ type: 'varchar', length: 64, nullable: true })
  sessionId: string | null;

  /** Agent 归属：general / search / analysis / creative / document / research / eval-ops / doc-qa / kb-ops */
  @Column({ default: 'general', length: 64 })
  agentId: string;

  /** Agent 展示名（冗余存一份，避免查询时依赖进程内注册表） */
  @Column({ type: 'varchar', length: 100, nullable: true })
  agentName: string | null;

  @Column({ length: 120 })
  modelId: string;

  @Column({ default: 0 })
  inputTokens: number;

  @Column({ default: 0 })
  outputTokens: number;

  /** input + output，便于直接 SUM 排序 */
  @Column({ default: 0 })
  totalTokens: number;

  /**
   * 估算成本（人民币，元）。单价表见 fundamentals/pricing.ts。
   * decimal 在 TypeORM 中以字符串返回，写入时用 toFixed(6) 保证精度。
   */
  @Column({ type: 'decimal', precision: 12, scale: 6, default: 0 })
  estimatedCostCny: string;

  @Column({ type: 'int', nullable: true })
  responseTimeMs: number | null;

  @CreateDateColumn()
  createdAt: Date;
}
