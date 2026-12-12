"""评测数据加载与对齐。

自研门闩（ERB）产出的 questions.jsonl / answers.jsonl 字段并非完全固定，
这里做一层兼容映射，并统一转成 RAGAS 需要的结构。
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

# 各字段的候选键名，按优先级从前往后取第一个非空值
_ID_KEYS = ("id", "question_id")
_QUESTION_KEYS = ("question", "query")
_ANSWER_KEYS = ("answer", "output")
_GROUND_TRUTH_KEYS = ("ground_truth", "expected_answer", "reference")
_CONTEXT_KEYS = ("contexts", "retrieved_chunks", "retrieved_contexts")


class DataLoadError(RuntimeError):
    """数据文件不存在、格式非法或无法对齐时抛出。"""


@dataclass
class EvalCase:
    """一题评测样本，字段已归一化。"""

    id: str
    question: str
    answer: str
    ground_truth: str
    contexts: list[str] = field(default_factory=list)
    # answers.jsonl 中没有对应记录时为 True，评测层据此做单题失败隔离
    missing_answer: bool = False


def _pick(record: dict[str, Any], keys: tuple[str, ...]) -> Any:
    """按候选键顺序取第一个“存在且非空”的值。"""
    for key in keys:
        value = record.get(key)
        if value not in (None, "", []):
            return value
    return None


def _as_text(value: Any) -> str:
    """把任意标量/结构安全转成字符串；None 视为空串。"""
    if value is None:
        return ""
    if isinstance(value, str):
        return value
    return json.dumps(value, ensure_ascii=False) if isinstance(value, (dict, list)) else str(value)


def _as_contexts(value: Any) -> list[str]:
    """把 contexts / retrieved_chunks 归一化为字符串列表。

    兼容三种常见形态：字符串、字符串列表、带 text/content 字段的对象列表。
    """
    if value is None:
        return []
    if isinstance(value, str):
        return [value]
    if not isinstance(value, list):
        return [str(value)]
    contexts: list[str] = []
    for item in value:
        if item is None:
            continue
        if isinstance(item, str):
            contexts.append(item)
        elif isinstance(item, dict):
            text = item.get("text") or item.get("content") or item.get("page_content")
            contexts.append(_as_text(text if text is not None else item))
        else:
            contexts.append(str(item))
    return contexts


def load_jsonl(path: str | Path) -> list[dict[str, Any]]:
    """读取 JSONL 文件为字典列表。

    为什么逐行解析：评测数据可能被人工编辑，报错时带上行号能快速定位脏数据。
    """
    file_path = Path(path)
    if not file_path.is_file():
        raise DataLoadError(f"文件不存在：{file_path}")

    records: list[dict[str, Any]] = []
    with file_path.open("r", encoding="utf-8") as handle:
        for line_no, raw in enumerate(handle, start=1):
            line = raw.strip()
            if not line:
                continue
            try:
                record = json.loads(line)
            except json.JSONDecodeError as exc:
                raise DataLoadError(
                    f"{file_path} 第 {line_no} 行不是合法 JSON：{exc.msg}"
                ) from exc
            if not isinstance(record, dict):
                raise DataLoadError(f"{file_path} 第 {line_no} 行不是 JSON 对象")
            records.append(record)
    return records


def _record_id(record: dict[str, Any], index: int) -> str:
    """取记录 id；缺失时回退为行号，保证对齐键稳定。"""
    value = _pick(record, _ID_KEYS)
    return _as_text(value) if value is not None else f"q{index}"


def load_cases(questions_path: str | Path, answers_path: str | Path) -> list[EvalCase]:
    """读取两个 JSONL 并按 question id 对齐。

    对齐规则：
    - 以 questions.jsonl 为主表顺序；
    - answers.jsonl 中找不到同 id 的记录时标记 missing_answer，交由评测层报错；
    - 重复 id 直接报错，避免静默取到错误答案。
    """
    question_records = load_jsonl(questions_path)
    answer_records = load_jsonl(answers_path)

    answers_by_id: dict[str, dict[str, Any]] = {}
    for index, record in enumerate(answer_records):
        answer_id = _record_id(record, index)
        if answer_id in answers_by_id:
            raise DataLoadError(f"answers 中存在重复 id：{answer_id}")
        answers_by_id[answer_id] = record

    cases: list[EvalCase] = []
    seen_ids: set[str] = set()
    for index, record in enumerate(question_records):
        question_id = _record_id(record, index)
        if question_id in seen_ids:
            raise DataLoadError(f"questions 中存在重复 id：{question_id}")
        seen_ids.add(question_id)

        answer_record = answers_by_id.get(question_id) or {}

        # 参考答案与上下文在 questions / answers 任一侧出现都接受，
        # 因为自研门闩不同版本的导出位置不一致
        question = _as_text(_pick(record, _QUESTION_KEYS) or _pick(answer_record, _QUESTION_KEYS))
        ground_truth = _as_text(
            _pick(record, _GROUND_TRUTH_KEYS) or _pick(answer_record, _GROUND_TRUTH_KEYS)
        )
        contexts = _as_contexts(
            _pick(record, _CONTEXT_KEYS) or _pick(answer_record, _CONTEXT_KEYS)
        )

        missing_answer = question_id not in answers_by_id
        answer = "" if missing_answer else _as_text(_pick(answer_record, _ANSWER_KEYS))

        cases.append(
            EvalCase(
                id=question_id,
                question=question,
                answer=answer,
                ground_truth=ground_truth,
                contexts=contexts,
                missing_answer=missing_answer,
            )
        )
    return cases
