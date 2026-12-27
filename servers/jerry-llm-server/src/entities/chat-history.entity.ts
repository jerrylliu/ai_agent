import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
  Index,
} from 'typeorm';

@Entity()
// 幂等键唯一约束：(sessionId, messageKey)。
// MySQL 唯一索引允许多个 NULL，存量数据 messageKey 全为 NULL 不受影响；
// 同一会话下同一条逻辑消息在重试 / 多副本下复用同一个 key，只会落一行。
@Index('uk_chat_history_session_message_key', ['sessionId', 'messageKey'], {
  unique: true,
})
export class ChatHistory {
  @PrimaryGeneratedColumn()
  id: number;

  @Column()
  userId: string; // 可用于用户标识

  @Column()
  sessionId: string; // 会话标识

  @Column()
  role: string; // user 或 assistant

  @Column('text')
  content: string;

  /**
   * 用户消息携带的文档卡片（JSON 数组）
   * 用户在聊天里上传文档时附加，UI 渲染为卡片
   * 仅 role=user 的消息会有此字段
   *
   * 用 longtext：contentJson 是 Tiptap 文档结构，
   * 大文档序列化可能超过 text 的 64KB 限制
   */
  @Column({ type: 'longtext', nullable: true })
  documentCards: string | null;

  /**
   * 助手消息携带的工作流进度卡片（JSON 数组）
   * execute_workflow 执行完成后由前端随消息保存，UI 渲染为可回看的步骤进度卡片
   * 仅 role=assistant 的消息会有此字段
   */
  @Column({ type: 'longtext', nullable: true })
  workflowCards: string | null;

  /**
   * 助手消息携带的引用来源（JSON 数组，可验证生成）
   * 服务端从回答中的（【文档 X】）标注解析得出（SSE citations 事件推给前端），
   * 前端随消息保存，历史加载后"参考来源"卡片可恢复
   * 仅 role=assistant 的消息会有此字段
   */
  @Column({ type: 'longtext', nullable: true })
  citations: string | null;

  /**
   * 助手消息生成失败的文档记录（JSON 数组）
   * generate_document 延迟落盘失败时后端经 document_failed SSE 事件推给前端，
   * 前端随消息富化保存，历史加载后失败提示卡片可回看
   * 仅 role=assistant 的消息会有此字段
   */
  @Column({ type: 'longtext', nullable: true })
  documentFailures: string | null;

  /**
   * 助手消息携带的磁盘分析入口卡片（JSON 数组）
   * suggest_disk_cleanup 工具经 disk_action_card SSE 事件推给前端，
   * 前端随消息富化保存，历史加载后入口卡片可回看（否则刷新会话即丢失）
   * 仅 role=assistant 的消息会有此字段
   */
  @Column({ type: 'longtext', nullable: true })
  diskActions: string | null;

  /**
   * 助手消息本轮生成的文件卡片（JSON 数组，元素为 { key }）。
   * 新链路由服务端随回复落库写入，getSessionHistory 据此把文档精确归属到消息；
   * 显式 "[]" 表示本轮确认没有文档，NULL 仅代表存量/旧链路（走时间兜底）。
   * 仅 role=assistant 的消息会有此字段
   */
  @Column({ type: 'longtext', nullable: true })
  fileCards: string | null;

  /**
   * 幂等键：同一条逻辑消息在重试 / 多副本下复用同一个值。
   * 由客户端生成（assistant 消息用助手消息稳定 id，user 消息用用户消息 id），
   * 服务端配合 (sessionId, messageKey) 唯一索引做最终去重，不再依赖
   * "查最后一条消息"的易穿透窗口。旧客户端不传时为 NULL，走原有兼容逻辑。
   */
  @Column({
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '幂等键：同一条逻辑消息在重试/多副本下复用同一个值',
  })
  messageKey: string | null;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;
}
