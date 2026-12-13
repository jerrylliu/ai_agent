# 统一任务图（Task Graph）设计文档

> 目标：把「Supervisor 专家路由 / 多轮编排 / FC 主链路」三条并行执行路径，收敛为「一次请求 = 一张任务计划（DAG）」。
> 定位：解决"复杂任务不出图、复合任务产不出文件、准入规则无法解释"三个结构性问题，而不是给某个用例打补丁。
> 状态：设计稿（待评审），未开始编码。

---

## 1. 背景

### 1.1 现象

用户在聊天框输入：

> 先查"企业级 AI 应用工程化实践指南"，再查"2026年12月科技新闻简报"，最后生成对比文档

期望：看到一张 DAG（检索 → 检索 → 对比 → 成文）。
实际：没有任何流程图，只有普通回答。

日志证据：

```
[SupervisorGraph] Supervisor 决策完成 {"next":"document", ...}
[ActRouter] 行为识别：LLM 分类完成 {"acts":["search:web:0.95","search:web:0.95","create:document:0.93"]}
[PromptService] 行为识别：请求决策 {"deliverableTools":["generate_document"],"orchestrationEligible":false}
```

### 1.2 根因：三条并行路径 + 两套可视化契约

| 执行路径 | 触发方式 | 是否发计划骨架 | 节点是否有工具 |
|---|---|---|---|
| 专家子图（research / doc-qa / eval-ops / kb-ops） | Supervisor 分派 | 否（只有 `agent_node`） | 有 |
| 多轮编排器 | acts 判定可编排 + Supervisor 未派专家 | 是（`orchestration_plan`） | 否 |
| FC 主链路 | 兜底 | 否 | 有 |

前端 DAG 组件依赖 `orchestration_plan` 才渲染图（`clients/jerry-ai-app/src/components/Chat/OrchestrationGraph.tsx`），因此只有"进了编排器"的请求才有图。

准入规则散落在三处条件里：

- `src/fundamentals/prompt.ts`：`orchestrationEligible = !routingRole || routingRole === 'general'`
- `src/fundamentals/acts/decide.ts`：`orchestrationEligible = deliverableTools.length === 0 && allowedSideEffectTools.size === 0`
- `src/fundamentals/fc-intent.ts`：`generate_document` 属于「只能由工具产出」，编排节点无工具绑定

三者叠加后，"查资料 + 生成文档"必然被挡在编排之外。同时 `prompt.ts` 中那条"跳过编排"日志的条件是 `toolOnlyDeliverable && orchestrationEligible`（即 `!x && x`），恒不成立——**不可达代码**，导致跳过原因无法观测。

### 1.3 为什么不能靠再改一个条件解决

- 规则是**隐式的**：没有一处能回答"这句话为什么没进编排"。
- 能力是**割裂的**：子图有工具无计划，编排有计划无工具，FC 有工具无计划。
- 组合是**不可能的**：需求同时要"检索 + 文档"时，系统只能二选一，而不是拆成两个节点。

企业主流做法（LangGraph / Dify / Bedrock Flows）是：**图是骨架，节点是能力，节点可绑定工具**。当前实现里"编排节点无工具"是为降低复杂度做的取舍，不是行业惯例，也是本方案要修正的地方。

---

## 2. 目标与非目标

### 2.1 目标

1. 任意请求都编译为一张 **TaskPlan**（1~6 个节点），单节点也发计划，保证可视化与可恢复一致。
2. 节点按**能力声明**绑定执行器：纯推理 / 检索 / 现有子图 / 工具 / 人工审批 / 汇总。
3. 行为识别（acts）从"闸门"降级为"约束"：要求文档就必须有工具节点，而不是整单拒绝编排。
4. Supervisor 从"硬路由"降级为"首选节点建议"：它选研究，计划首节点就是研究子图；还有文档需求就继续追加节点。
5. 统一事件契约：`task_plan`（骨架）+ `agent_node`（进度，新增 `nodeId`），旧事件名双发一个版本兼容。
6. 节点级治理：超时、重试、用量归集、失败可见、断点恢复。

### 2.2 非目标

- 不做通用工作流平台（拖拽编排、任意触发器）。范围限定"对话内任务"。
- 不把所有请求都塞进多节点：简单问答编译为单节点，**延迟与现在持平**。
- 不重写现有四个子图：用 `subgraph` 节点包装，内部实现不动。
- 不在本方案中引入新依赖（LangGraph 已在用）。

---

## 3. 领域模型

### 3.1 节点类型

| kind | 能力示例 | 执行器 | 说明 |
|---|---|---|---|
| `reason` | `llm.reason` | 模型直答（可带 persona） | 分析、对比、总结 |
| `retrieve` | `retrieve.web` / `retrieve.kb` | 现有检索工具 | 联网搜索、知识库召回 |
| `subgraph` | `subgraph.research` / `subgraph.doc_qa` / `subgraph.eval_ops` / `subgraph.kb_ops` | 现有 LangGraph 子图 | 长任务专家，原样包装 |
| `tool` | `tool.generate_document` / `tool.generate_chart` / `tool.generate_image` / `tool.create_mindmap` | 现有交付执行器（规划→执行→校验→交付） | 产出真实文件 |
| `approve` | `hitl.notify` | 现有 HITL（Web 卡片 + 飞书审批） | 外部副作用前必须过审 |
| `synthesize` | `llm.synthesize` | 汇总模型 | 合并各节点产物为最终回答 |

### 3.2 数据契约（zod）

新增 `src/fundamentals/task-graph/schema.ts`：

```ts
import { z } from 'zod';

export const TaskNodeKindSchema = z.enum([
  'reason', 'retrieve', 'subgraph', 'tool', 'approve', 'synthesize',
]);

export const TaskNodeSchema = z.object({
  nodeId: z.string(),                       // n1 / n2 …
  kind: TaskNodeKindSchema,
  title: z.string(),                        // 中文展示名（前端直接用）
  instruction: z.string().max(2000),        // 交给执行器的子任务
  capability: z.string(),                   // llm.reason / retrieve.web / subgraph.research / tool.generate_document
  dependsOn: z.array(z.string()).default([]),
  optional: z.boolean().default(false),     // 失败时允许跳过，不阻断汇总
  timeoutMs: z.number().int().positive().optional(),
  requiresApproval: z.boolean().default(false),
  policy: z.object({
    sideEffect: z.boolean().default(false),
    idempotencyKey: z.string().optional(),  // 副作用幂等键（重放/重试时去重）
  }).optional(),
});
export type TaskNode = z.infer<typeof TaskNodeSchema>;

export const TaskPlanSchema = z.object({
  runId: z.string(),
  mode: z.enum(['single', 'multi']),        // single = 1 节点直答（走快路径）
  nodes: z.array(TaskNodeSchema).min(1).max(6),
  budget: z.object({
    maxRounds: z.number().int().min(1).max(5).default(3),
    maxTokens: z.number().int().positive().optional(),
    deadlineMs: z.number().int().positive().default(240_000),
  }),
  source: z.enum(['fast_path', 'supervisor', 'planner', 'degraded']),
});
export type TaskPlan = z.infer<typeof TaskPlanSchema>;
```

设计要点：

- `mode=single` 时**不调用规划 LLM**，直接由 Supervisor/规则生成单节点计划，延迟不增加。
- `dependsOn` 表达 DAG；串行为主，`retrieve` 之间允许并行。
- 节点上限 6：覆盖"检索×2 + 分析 + 创作 + 成文 + 汇总"，防止计划失控。

### 3.3 事件契约

沿用现有两个事件，只做加法：

| 事件 | 现状 | 变更 |
|---|---|---|
| `orchestration_plan` | 编排器专用骨架 | **保留**，新增 `task_plan` 作为统一骨架（双发一个版本） |
| `agent_node` | 已含 `node` / `stepId` / `round` / `ok` | 新增可选 `nodeId`，与 `task_plan.nodes[].nodeId` 对齐 |
| `agent_status` | 分派/回落提示 | 不变 |
| `research_plan` | 研究图内部子问题计划 | 保留为节点内部细节（不提升为顶层计划） |

`task_plan` 载荷 = `TaskPlanSchema` 的序列化结果。前端渲染策略：

- `nodes.length === 1` → 渲染步骤条（不画大图）；
- `nodes.length > 1` → 渲染 DAG；
- 收到旧 `orchestration_plan` → 走旧组件（兼容期）。

---

## 4. 编译流程

输入：`acts`（约束）、`supervisor`（建议）、`history`、`documentContext`、`modelInfo`。

```
回合动作解析
   ↓
acts 分类（保留现状）
   ↓
Supervisor 单跳决策（保留现状）
   ↓
【新增】计划编译 compileTaskPlan()
   1) 生成候选节点：Supervisor 建议节点 + acts 约束节点
   2) 校验：CapabilityRegistry 能否解析每个 capability
   3) 判定模式：候选节点数 = 1 且无需规划 → single（快路径）
   4) 需要拆分时调用 planner LLM（复用现有 orchestrator planner）
   5) 预算裁剪：节点数 ≤6、轮次 ≤3、deadline
   ↓
【新增】任务执行引擎（逐节点）
   ↓
汇总节点输出最终回答
```

### 4.1 编译规则（替代现有散落 if）

| 输入信号 | 结果 |
|---|---|
| Supervisor 选 `research` / `eval-ops` / `doc-qa` / `kb-ops` | 首节点 = `subgraph.<role>` |
| Supervisor 选 `general` / 未命中 | 首节点 = `reason`，必要时升级为多节点 |
| acts 含 `create:document/chart/image/mindmap` | 追加 `tool.*` 节点，排在汇总之前 |
| acts 含 `send` / `operate(disk)` | 追加 `approve` 节点 + 对应 `tool` 节点 |
| 请求含 ≥2 个独立目标（"先…再…最后…"） | 允许 planner 拆分（≥2 节点） |
| 以上都没有 | `single` 快路径，1 节点直答 |

**关键变化**：`orchestrationEligible` 不再是"能不能进编排"的开关，而是"候选节点里是否含工具/副作用节点"。含就追加对应节点，不再整单拒绝。

### 4.2 能力注册表

新增 `src/fundamentals/task-graph/registry.ts`：

```ts
export interface CapabilityHandler {
  kind: TaskNodeKind;
  /** 该能力是否可用（模型支持 FC、子图开关是否开启等） */
  available(ctx: RuntimeContext): boolean;
  execute(node: TaskNode, ctx: RuntimeContext): Promise<NodeResult>;
}

// capability → handler
const REGISTRY: Record<string, CapabilityHandler> = {
  'llm.reason':      reasonHandler,
  'retrieve.web':    webRetrieveHandler,
  'retrieve.kb':     kbRetrieveHandler,
  'subgraph.research':   wrapSubgraph(runResearchAgent),
  'subgraph.doc_qa':     wrapSubgraph(runDocQaGraph),
  'subgraph.eval_ops':   wrapSubgraph(runEvalOpsGraph),
  'subgraph.kb_ops':     wrapSubgraph(runKbOpsGraph),
  'tool.generate_document': wrapDeliveryTool('generate_document'),
  'tool.generate_chart':    wrapDeliveryTool('generate_chart'),
  'tool.generate_image':    wrapDeliveryTool('generate_image'),
  'tool.create_mindmap':    wrapDeliveryTool('create_mindmap'),
  'hitl.notify':     approvalHandler,
  'llm.synthesize':  synthHandler,
};
```

`wrapSubgraph` 负责把现有子图适配为节点执行器：注入 `res`、把子图的 `agent_node` 重写为带 `nodeId` 的进度事件、收集最终产物写入共享工作区。

### 4.3 校验与降级

编译期校验（全部通过才可执行）：

1. 每个 `capability` 在注册表中存在；
2. 模型支持 FC（`tool` 节点必需）；
3. 节点依赖无环、数量 ≤6；
4. 预算可满足（deadline/token 上限）。

校验失败时：降级为 `source=degraded` 的单节点计划（`reason`，必要时移除工具节点），并输出**结构化日志说明缺哪项能力**——替换当前的不可达日志。

---

## 5. 执行引擎

### 5.1 逐节点执行

- 串行遵循 `dependsOn`；无依赖的 `retrieve` 节点并行。
- 每节点：`emit(agent_node start)` → 执行 → `emit(agent_node end, ok)`。
- 节点产物写入**共享工作区**（复用编排器现有 Blackboard 语义），汇总节点只读工作区。
- 节点级熔断：单节点失败不阻断其余节点（与现有编排器一致）；全部失败才判整体失败。

### 5.2 重试与恢复

| 场景 | 处理 |
|---|---|
| `reason` / `retrieve` 超时 | 重试 1 次（指数退避），仍失败标记 `ok=false` |
| `subgraph` 失败 | 不重试（子图内部已有自己的重试），标记失败，后续节点按 `optional` 决定是否继续 |
| `tool` 失败 | 复用交付执行器的"毒计划 2 次"策略，超限即失败并通知 |
| 整单失败 | 返回已完成节点的产物 + 明确失败原因，前端图保留 failed 状态 |

恢复：执行结束后写 `TaskPlan` 快照（扩展现有 `src/fundamentals/orchestrator/plan-store.ts`，仍按 sessionId 存、7 天 TTL、Redis 优先 + 内存 LRU 降级），前端刷新后还原真实状态。

### 5.3 预算与并发

- 单次运行：节点 ≤6、轮次 ≤3、deadline 240s、token 上限由配置注入。
- 整单单飞锁：复用 `agent-mutex`（`buildAgentLockKey('task_graph', userId, sessionId)`），防止同会话并发双跑。
- 副作用节点使用 `idempotencyKey`，重放不重复执行（邮件/飞书/写库）。

---

## 6. 前端改造

| 文件 | 改造 |
|---|---|
| `src/lib/sse-parser.ts` | 新增 `task_plan` 解析分支；`agent_node` 增加 `nodeId` 字段 |
| `src/components/Chat/OrchestrationGraph.tsx` | 改为通用 `TaskGraph`：输入 `TaskPlan`，单节点降级为步骤条；节点按 `kind` 显示图标（检索/推理/子图/工具/审批/汇总） |
| `src/components/Chat/MessageList.tsx` | 消息关联 `runId`，同时消费新旧事件（兼容期） |
| 快照恢复 | 打开会话时按 `sessionId` 拉快照，直接用 `task_plan` 重建图 |

---

## 7. 迁移计划

每个阶段独立可发布、可回滚；开关 `TASK_GRAPH_ENABLED` 默认 `false`。

### Phase 0：契约统一（行为不变）

- 新增 `task-graph/schema.ts`、`registry.ts` 骨架；
- 四个子图各写**静态节点骨架**（节点固定，无需 LLM）并双发 `task_plan`；
- 编排器在现有 `orchestration_plan` 之外双发 `task_plan`；
- 前端新增 `task_plan` 分支，单节点渲染步骤条。

验收：研究/文档问答/评测/知识库运维四类请求都能看到流程图；无新增 LLM 调用；现有 spec 全绿。
回滚：关闭 `TASK_GRAPH_ENABLED`，前端回落旧组件。

### Phase 1：编译校验 + 可观测

- `orchestrationEligible` / `toolOnlyDeliverable` 的判断迁入编译器；
- 删除不可达日志，改为「跳过/降级原因」结构化日志；
- 单节点快路径与旧链路逐字节一致（对比测试）。

验收：任意请求都能从日志回答"为什么是这张计划"。

### Phase 2：工具节点

- `wrapDeliveryTool` 接入交付执行器（生成→校验→交付→通知四步）；
- `tool.*` 节点可出现在计划中，失败走毒计划策略；
- 产物以文件卡片形式回传并写入工作区。

验收：复合任务能产出可下载 docx/pdf，且图上有对应节点状态。

### Phase 3：计划组合

- Supervisor 结果降级为"首选节点建议"，planner 可追加节点；
- 支持 `subgraph` + `retrieve` + `reason` + `tool` 混合计划；
- 目标用例：

```
retrieve(企业级AI应用工程化) → retrieve(2026年12月科技新闻)
  → reason(对比分析) → tool(generate_document) → synthesize(总结)
```

验收：该用例出 5 节点 DAG，产出对比文档，各节点状态实时变化。

### Phase 4：治理

- 节点级指标（耗时/token/失败率）写入 `agent-usage-ledger`（新增 `nodeId` 维度）；
- `approve` 节点接入 HITL（Web 卡片 + 飞书审批）；
- 断点续跑：从快照恢复到失败节点之前。

---

## 8. 场景走查

### 8.1 单步问答："RAG 是什么"

| 阶段 | 现状 | 新模型 |
|---|---|---|
| 路由 | Supervisor → general，FC 直答 | 编译为 1 节点 `reason` |
| 事件 | 无计划 | `task_plan`（1 节点）→ 步骤条 |
| 延迟 | 基线 | 持平（不调用 planner） |

### 8.2 复合任务（本次问题用例）

| 阶段 | 现状 | 新模型 |
|---|---|---|
| 路由 | Supervisor → document，acts → 文档交付物 | 编译为 5 节点混合计划 |
| 编排 | 被两道闸门拒绝，无图 | 正常执行并出 DAG |
| 产物 | FC 直接产 docx，过程不可见 | 中间节点可见，末端工具节点产 docx |

### 8.3 研究类请求："查一下 XX 最新进展"

| 阶段 | 现状 | 新模型 |
|---|---|---|
| 路由 | Supervisor → research 子图 | 编译为 1 节点 `subgraph.research` |
| 事件 | 只有 `agent_node`，无骨架 | `task_plan` + 子图内部节点进度（`nodeId` 挂载） |
| 产物 | 研究报告 | 不变 |

---

## 9. 风险与缓解

| 风险 | 影响 | 缓解 |
|---|---|---|
| 双事件契约并行期混乱 | 前端渲染错乱 | 双发一个版本；前端优先 `task_plan`，缺失回落 `orchestration_plan` |
| 多节点导致成本上升 | token 费用不可控 | 单节点快路径不调用 planner；节点/轮次/token 三道上限；台账按节点归因 |
| 动态图执行开销 | 延迟增加 | 图规模 ≤6 节点；编译与执行分离，plan 可缓存 |
| 子图适配漏事件 | 图卡在 running | `wrapSubgraph` 统一封装，单测覆盖 start/end 配对 |
| 迁移期行为漂移 | 回归 | Phase 1 提供"新旧链路逐字节对比"测试；开关灰度 |

---

## 10. 测试计划

**契约测试**：`TaskPlan` / `TaskNode` schema 的合法与非法样例；`task_plan` 帧格式。

**编译器单测**（表驱动，覆盖规则 4.1 全部组合）：

- 单步问答 → `mode=single`，1 节点；
- 研究类 → `subgraph.research` 单节点；
- 查资料 + 文档 → `retrieve×2 + reason + tool + synthesize`；
- 发邮件 → 含 `approve`；
- 模型不支持 FC → 降级并记录原因。

**执行器测试**：节点超时重试、单节点失败不影响其余、整单失败返回部分产物、快照写入与恢复。

**子图适配测试**：四个子图的 `agent_node` 均带 `nodeId`，start/end 配对。

**E2E**（Mock LLM）：复合任务全链路 → 断言事件序列、最终产物、图状态。

**回归**：现有 `orchestrator.spec.ts`、`doc-qa/graph.spec.ts`、`eval-ops/graph.spec.ts`、`research-agent` 相关 spec 保持通过。

---

## 11. 关键决策（已定）

1. **计划不缓存**：每次按请求重算。单节点计划不调用规划模型，成本可控；缓存相似计划会引入"旧计划套新问题"的错配风险。
2. **编译器规则化，不引入规划 LLM**：按"显式目标 + 对比意图 + 工具型交付物"拆分，结果确定、可复现、零额外 token。语义级细分（如"把第三步换个说法"）留待后续 planner。
3. **`task_plan` 与 `orchestration_plan` 双发**：旧事件不下线，前端把 `task_plan` 映射为旧结构复用现有 DAG 组件；双发一个版本后再评估下线。
4. **工具节点直接产文件**：`tool.*` 节点直接调用 `executeGenerateDocument` 并回传文件卡；汇总节点只做说明，不再生成第二轮文件。
5. **不实现独立的 `approve` 节点**：外部副作用（发邮件 / 写外部库）由 FC 工具循环内置的人工确认承担。任务图里造一个"等待态节点"需要跨请求挂起与恢复，成本高且与现有 HITL 重复，故编译期直接把带副作用的请求交回 FC（`source=degraded`）。
6. **`subgraph` 节点 = 静态骨架 + 原 runner**：四个长任务子图的流水线是固定的，骨架静态定义并随 runner 推送；执行仍由子图自身负责，不重复实现。

---

## 12. 实现落地状态

| 能力 | 状态 | 位置 |
|---|---|---|
| 数据契约（TaskPlan / TaskNode / 校验 / 拓扑排序） | 已实现 | `src/fundamentals/task-graph/schema.ts` |
| 规则化编译器（单步快路径 / 检索 / 对比 / 工具 / 汇总） | 已实现 | `src/fundamentals/task-graph/compiler.ts` |
| 子图静态骨架（研究 / 文档问答 / 评测运维 / 知识库运维） | 已实现 | `src/fundamentals/task-graph/frames.ts` |
| 执行引擎（节点超时、失败隔离、用量归集、快照、文件卡） | 已实现 | `src/fundamentals/task-graph/engine.ts` |
| `task_plan` 事件 | 已实现 | `src/fundamentals/sse-writer.ts` |
| 子图进度统一挂载（`kind/stepId` 默认补齐） | 已实现 | `src/fundamentals/sse-writer.ts` |
| 四个子图推送骨架 | 已实现 | 各子图 `runner.ts` |
| 主链路接入（多节点执行 / 单节点交回 FC / 失败回落） | 已实现 | `src/fundamentals/prompt.ts` |
| 旧编排保留为回滚开关 | 已实现 | `TASK_GRAPH_ENABLED=false` |
| 前端 `task_plan` 解析与 DAG 复用 | 已实现 | `clients/jerry-ai-app/src/lib/sse-parser.ts`、`orchestration-graph.ts` |
| 死日志修复（跳过原因可观测） | 已实现 | `src/fundamentals/prompt.ts` |
| 节点级指标（token/耗时/失败） | 部分实现：日志 + 运行级用量上报，未拆到台账维度 | `engine.ts` |
| 断点续跑 | 部分实现：快照可恢复展示，未实现"从失败节点继续执行" | `plan-store.ts` |

后续可继续的增量（不阻塞当前功能）：节点级台账维度、从失败节点续跑、`approve` 跨请求挂起、图片/图表/导图节点接入。

### 12.1 实际执行语义（以代码为准，与上文设计有出入之处）

| 主题 | 实际行为 |
|---|---|
| 检索节点 | 知识库 + 联网并行检索（`retrieve.mixed`），知识库结果在前；两者都无结果才算节点失败 |
| 并行 | 同一层节点并行（例如两个检索），层与层之间按依赖串行 |
| 节点失败 | 依赖它的下游节点跳过；与它无依赖关系的节点照常执行 |
| 汇总节点 | 上游部分失败时仍执行，并在回答末尾说明失败的步骤；共享工作区为空则整单失败 |
| 最终回答 | 汇总节点产物；汇总失败时退回**分析节点**产物；检索原文与文件回执不会成为回答 |
| 工具节点 | 只接入文档生成；图片 / 图表 / 导图类交付物整单交回 FC |

### 12.2 已知限制

1. 任务图中途失败回落 FC 后，已推送的 DAG 仍留在消息上，并按"流已结束"渲染为完成状态。
2. 前端 DAG 沿用编排器布局，固定的"反思"节点在任务图与子图中并不存在，但会显示为已完成。
3. 运行快照按旧结构保存（最多 4 步），超过 4 步的计划刷新页面后，尚未执行的第 5 步起不再显示；旧客户端同样最多看到 4 步。
4. 节点超时只是不再等待，底层模型 / 检索调用不会被中止。
5. 计划拆分依赖引号目标与关键词；没有引号的多步请求只会编译出单个检索节点，整单走 FC。

