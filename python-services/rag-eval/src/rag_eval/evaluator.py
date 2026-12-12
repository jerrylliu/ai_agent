"""RAGAS 评测封装。

注意：ragas 版本 API 变动较频繁，本文件以「安装的 ragas 版本为准」。
当前实现基于以下相对稳定的入口：
    from ragas import evaluate
    from ragas.metrics import faithfulness, answer_relevancy, context_precision, context_recall
    Dataset.from_dict(...)
若安装版本中 ragas.metrics 的导出名称或 evaluate 参数发生变化，需要在此适配。
"""

from __future__ import annotations

import json
import math
import os
import time
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

from ragas import evaluate
from ragas.metrics import (
    answer_relevancy,
    context_precision,
    context_recall,
    faithfulness,
)

from .config import ConfigError, Settings, get_settings
from .data_loader import DataLoadError, EvalCase, load_cases
from .models import (
    DEFAULT_REGRESSION_THRESHOLD,
    SUPPORTED_METRICS,
    CaseScore,
    EvalResponse,
    MetricScores,
)

try:  # ragas 部分版本 re-export Dataset，其余版本来自 datasets
    from ragas import Dataset  # type: ignore[attr-defined]
except Exception:  # noqa: BLE001 - 取决于安装的 ragas 版本
    from datasets import Dataset  # type: ignore[no-redef]

# 跨协议共享的最近一次报告，供 MCP 的 get_last_report 使用
_LAST_REPORT: Optional[dict[str, Any]] = None

_METRIC_FACTORIES = {
    "faithfulness": faithfulness,
    "answer_relevancy": answer_relevancy,
    "context_precision": context_precision,
    "context_recall": context_recall,
}


def _build_metrics(metric_names: list[str]) -> list[Any]:
    """按名称实例化指标对象。

    每次调用都新建实例，避免 RAGAS 内部状态在多次评测间串扰。
    """
    metrics: list[Any] = []
    for name in metric_names:
        factory = _METRIC_FACTORIES[name]
        metrics.append(factory() if callable(factory) else factory)
    return metrics


def _build_ragas_components(settings: Settings) -> tuple[Any, Any]:
    """构造 RAGAS 使用的 judge LLM 与 embeddings。

    为什么要显式构造：默认 RAGAS 会读取 OPENAI_API_KEY 并请求 OpenAI，
    而本项目使用 DeepSeek 做 judge、独立的嵌入服务做 embedding。
    构造失败时返回 (None, None)，让 RAGAS 走默认逻辑；具体错误会在逐题结果中体现。
    """
    llm: Any = None
    embeddings: Any = None

    try:
        from openai import AsyncOpenAI
        from ragas.llms import llm_factory

        llm_client = AsyncOpenAI(
            api_key=settings.deepseek_api_key,
            base_url=settings.deepseek_base_url,
        )
        llm = llm_factory(settings.eval_model, client=llm_client)
    except Exception:  # noqa: BLE001 - 版本差异多，失败后回退默认配置
        llm = None

    try:
        from openai import AsyncOpenAI
        from ragas.embeddings import embedding_factory

        # 嵌入服务可能使用独立网关，API Key 缺省复用 DEEPSEEK_API_KEY
        embedding_key = os.environ.get("EMBEDDING_API_KEY") or settings.deepseek_api_key
        embedding_client = AsyncOpenAI(
            api_key=embedding_key,
            base_url=settings.embedding_base_url,
        )
        try:
            embeddings = embedding_factory(
                model=settings.embedding_model, client=embedding_client
            )
        except TypeError:
            # 旧/新版本的签名差异，回退到显式 provider 形式
            embeddings = embedding_factory(
                "openai", model=settings.embedding_model, client=embedding_client
            )
    except Exception:  # noqa: BLE001 - 同上
        embeddings = None

    return llm, embeddings


def _to_float(value: Any) -> Optional[float]:
    """把 RAGAS 返回的分数归一化为 float；NaN / 非数值返回 None。"""
    if value is None:
        return None
    try:
        number = float(value)
    except (TypeError, ValueError):
        return None
    if math.isnan(number) or math.isinf(number):
        return None
    return number


def _extract_scores(result: Any, metric_names: list[str]) -> dict[str, Optional[float]]:
    """从 evaluate 返回值中提取单题分数。

    优先读 result.scores（list[dict]），其次读 to_pandas()。
    指标键可能大小写不一致，这里做小写匹配。
    """
    raw_row: dict[str, Any] = {}

    scores_attr = getattr(result, "scores", None)
    if isinstance(scores_attr, list) and scores_attr and isinstance(scores_attr[0], dict):
        raw_row = scores_attr[0]
    else:
        try:
            frame = result.to_pandas()
            if len(frame) > 0:
                raw_row = frame.iloc[0].to_dict()
        except Exception:  # noqa: BLE001 - pandas 不可用或结构变化时忽略
            raw_row = {}

    lowered = {str(key).lower(): value for key, value in raw_row.items()}
    return {name: _to_float(lowered.get(name)) for name in metric_names}


def _evaluate_case(
    case: EvalCase,
    metric_names: list[str],
    llm: Any,
    embeddings: Any,
) -> CaseScore:
    """评测单题；任何异常都收敛到 CaseScore.error，不向上抛出。"""
    if case.missing_answer:
        return CaseScore(id=case.id, error="answers.jsonl 中缺少该题答案，无法评测")
    if not case.question.strip():
        return CaseScore(id=case.id, error="question 为空，无法评测")

    dataset = Dataset.from_dict(
        {
            "question": [case.question],
            "answer": [case.answer],
            "contexts": [case.contexts],
            "ground_truth": [case.ground_truth],
        }
    )

    kwargs: dict[str, Any] = {
        "dataset": dataset,
        "metrics": _build_metrics(metric_names),
        "raise_exceptions": False,
    }
    if llm is not None:
        kwargs["llm"] = llm
    if embeddings is not None:
        kwargs["embeddings"] = embeddings

    try:
        result = evaluate(**kwargs)
        scores = _extract_scores(result, metric_names)
    except Exception as exc:  # noqa: BLE001 - 单题失败不应中断整体评测
        return CaseScore(id=case.id, error=f"{type(exc).__name__}: {exc}")

    # 全部指标都拿不到分数时，视作该题评测失败
    if all(value is None for value in scores.values()):
        return CaseScore(
            id=case.id,
            scores=scores,
            error="该题未得到任何有效指标分数（可能是参考答案缺失或模型调用失败）",
        )
    return CaseScore(id=case.id, scores=scores)


def _aggregate(cases: list[CaseScore], metric_names: list[str]) -> MetricScores:
    """按指标对成功题目的分数求均值，失败/None 不计入分母。"""
    aggregate: dict[str, Optional[float]] = {}
    for name in metric_names:
        values = [
            score.scores[name]
            for score in cases
            if score.scores.get(name) is not None
        ]
        aggregate[name] = sum(values) / len(values) if values else None
    return MetricScores(**aggregate)


def _write_report(payload: dict[str, Any], output_dir: str) -> str:
    """把报告落盘为 report-<timestamp>.json，返回绝对路径。"""
    directory = Path(output_dir)
    directory.mkdir(parents=True, exist_ok=True)
    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    report_path = directory / f"report-{timestamp}.json"
    report_path.write_text(
        json.dumps(payload, ensure_ascii=False, indent=2), encoding="utf-8"
    )
    return str(report_path.resolve())


def run_evaluation(
    questions_path: str,
    answers_path: str,
    metrics: Optional[list[str]] = None,
    output_dir: Optional[str] = None,
) -> EvalResponse:
    """执行完整评测流程，返回结构化结果（永不向调用方抛异常）。

    :param questions_path: questions.jsonl 路径
    :param answers_path: answers.jsonl 路径
    :param metrics: 指标名列表，缺省为全部四项
    :param output_dir: 报告输出目录，缺省读取配置
    """
    global _LAST_REPORT

    started_at = time.time()
    requested = [name.strip().lower() for name in (metrics or SUPPORTED_METRICS)]
    unknown = [name for name in requested if name not in SUPPORTED_METRICS]
    if unknown:
        return EvalResponse(
            success=False,
            error=f"不支持的指标：{', '.join(unknown)}；可选值：{', '.join(SUPPORTED_METRICS)}",
        )
    # 去重但保持调用方顺序
    metric_names = list(dict.fromkeys(requested))

    try:
        settings = get_settings()
        cases = load_cases(questions_path, answers_path)
    except (ConfigError, DataLoadError) as exc:
        return EvalResponse(success=False, error=str(exc))
    except Exception as exc:  # noqa: BLE001 - 接口层只消费结构化错误
        return EvalResponse(success=False, error=f"{type(exc).__name__}: {exc}")

    if not cases:
        return EvalResponse(success=False, error="questions.jsonl 中没有可评测数据")

    llm, embeddings = _build_ragas_components(settings)
    per_case: list[CaseScore] = []
    for case in cases:
        per_case.append(_evaluate_case(case, metric_names, llm, embeddings))

    aggregate = _aggregate(per_case, metric_names)
    payload: dict[str, Any] = {
        "success": True,
        "generated_at": datetime.now().isoformat(timespec="seconds"),
        "duration_seconds": round(time.time() - started_at, 2),
        "eval_model": settings.eval_model,
        "embedding_model": settings.embedding_model,
        "metrics": metric_names,
        "aggregate": aggregate.model_dump(),
        "per_case": [case.model_dump() for case in per_case],
    }

    try:
        report_path = _write_report(payload, output_dir or settings.output_dir)
    except Exception as exc:  # noqa: BLE001 - 落盘失败仍返回评测结果
        _LAST_REPORT = payload
        return EvalResponse(
            success=False,
            aggregate=aggregate,
            per_case=per_case,
            error=f"评测完成但报告落盘失败：{type(exc).__name__}: {exc}",
        )

    payload["report_path"] = report_path
    _LAST_REPORT = payload
    return EvalResponse(
        success=True,
        aggregate=aggregate,
        per_case=per_case,
        report_path=report_path,
    )


def get_last_report() -> Optional[dict[str, Any]]:
    """返回进程内最近一次评测报告，未评测过时返回 None。"""
    return _LAST_REPORT


# ==================== 报告读取与对比 ====================


def load_report(path: str) -> dict[str, Any]:
    """读取已落盘的评测报告（/evaluate 产出的 report-*.json）。

    报告不是本服务产出（缺少 metrics/aggregate 字段）时抛 ValueError，
    由 HTTP 层转换为 400、MCP 层直接透传。
    """
    file_path = Path(path)
    if not file_path.exists():
        raise FileNotFoundError(f"报告文件不存在: {path}")
    raw = json.loads(file_path.read_text(encoding="utf-8"))
    if not isinstance(raw, dict) or "metrics" not in raw or "aggregate" not in raw:
        raise ValueError(f"报告格式不合法（缺少 metrics/aggregate 字段）: {path}")
    return raw


def compare_reports(
    baseline: dict[str, Any],
    experiment: dict[str, Any],
    threshold: float = DEFAULT_REGRESSION_THRESHOLD,
) -> dict[str, Any]:
    """对比两份报告：任一共同指标退化超过阈值即判定回退（与检索门闩同口径）。

    :param baseline: load_report 读出的基线报告 payload
    :param experiment: load_report 读出的实验报告 payload
    :param threshold: 退化判定阈值（绝对值）
    """
    baseline_aggregate = baseline.get("aggregate") or {}
    experiment_aggregate = experiment.get("aggregate") or {}
    common = [
        metric
        for metric in baseline.get("metrics") or []
        if metric in experiment_aggregate
    ]
    if not common:
        raise ValueError("两份报告没有可对比的共同指标")

    deltas: dict[str, dict[str, float]] = {}
    regressions: list[str] = []
    for metric in common:
        # aggregate 中 None 表示该指标本次未得到分数，对比时按 0 处理
        base_value = baseline_aggregate.get(metric) or 0.0
        exp_value = experiment_aggregate.get(metric) or 0.0
        delta = round(exp_value - base_value, 6)
        deltas[metric] = {
            "baseline": base_value,
            "experiment": exp_value,
            "delta": delta,
        }
        if delta < -abs(threshold):
            regressions.append(metric)

    return {
        "metrics": deltas,
        "regressions": regressions,
        "threshold": threshold,
        "verdict": "regress" if regressions else "pass",
    }
