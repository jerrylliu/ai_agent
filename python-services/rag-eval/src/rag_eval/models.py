"""接口数据模型（Pydantic v2）。

字段命名与 README 中的接口契约保持一致，TS 侧可直接按 JSON 结构消费。
"""

from __future__ import annotations

from typing import Optional

from pydantic import BaseModel, Field

# 支持的 RAGAS 指标白名单，避免调用方传入拼写错误的指标名后静默得到空结果
SUPPORTED_METRICS: tuple[str, ...] = (
    "faithfulness",
    "answer_relevancy",
    "context_precision",
    "context_recall",
)

# 对比判定阈值：任一指标退化超过该值即判定为回退（与自研检索门闩同口径）。
# 定义在 models 层避免 evaluator → models 的循环导入
DEFAULT_REGRESSION_THRESHOLD: float = 0.02


class EvalRequest(BaseModel):
    """POST /evaluate 的请求体。"""

    questions_path: str = Field(description="questions.jsonl 的绝对/相对路径")
    answers_path: str = Field(description="answers.jsonl 的绝对/相对路径")
    metrics: list[str] = Field(
        default_factory=lambda: list(SUPPORTED_METRICS),
        description="要计算的 RAGAS 指标，默认全部四项",
    )
    output_dir: Optional[str] = Field(
        default=None, description="报告输出目录，缺省使用 OUTPUT_DIR"
    )


class MetricScores(BaseModel):
    """整体（aggregate）指标分数；未请求或全部失败的指标为 None。"""

    faithfulness: Optional[float] = None
    answer_relevancy: Optional[float] = None
    context_precision: Optional[float] = None
    context_recall: Optional[float] = None


class CaseScore(BaseModel):
    """单题评测结果。

    error 非空表示该题评测失败（例如缺失参考答案、LLM 调用异常），
    但不会影响其他题目。
    """

    id: str
    scores: dict[str, Optional[float]] = Field(default_factory=dict)
    error: Optional[str] = None


class EvalResponse(BaseModel):
    """POST /evaluate 的响应体。"""

    success: bool
    aggregate: MetricScores = Field(default_factory=MetricScores)
    per_case: list[CaseScore] = Field(default_factory=list)
    report_path: Optional[str] = None
    error: Optional[str] = None


class CompareRequest(BaseModel):
    """POST /eval/compare 的请求体：对比两份已落盘的评测报告。"""

    baseline_report: str = Field(
        description="基线报告 JSON 路径（/evaluate 落盘的 report-*.json）"
    )
    experiment_report: str = Field(description="实验报告 JSON 路径")
    threshold: float = Field(
        default=DEFAULT_REGRESSION_THRESHOLD,
        description="退化判定阈值（绝对值），任一共同指标退化超过该值即判定回退",
    )
