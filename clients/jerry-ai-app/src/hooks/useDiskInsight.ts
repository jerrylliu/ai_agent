/**
 * useDiskInsight - 磁盘 AI 洞察逻辑（单块解释 / 整体报告）
 *
 * 组件只负责渲染，API 调用、加载态与竞态控制集中在这里：
 * 每个请求带自增序号，切换目录/节点（reset）后在途响应直接丢弃，避免旧结果覆盖新面板。
 *
 * 注：节点对话（带客户端工具）已迁到 useDiskChat，本 Hook 不再维护对话状态。
 */

import { useCallback, useRef, useState } from "react";

import { analyzeDiskReport, interpretDiskItem } from "@/lib/api";
import type {
  DiskInterpretRequest,
  DiskInterpretResult,
  DiskReportRequest,
  DiskReportResult,
} from "@/types/disk";

export interface UseDiskInsightResult {
  interpret: DiskInterpretResult | null;
  interpretLoading: boolean;
  report: DiskReportResult | null;
  reportLoading: boolean;
  /** 解释错误 */
  error: string | null;
  /** 报告错误 */
  reportError: string | null;
  /** 清空全部状态并丢弃在途请求（切换目录/节点时调用） */
  reset: () => void;
  /** 单块解释 */
  explain: (req: DiskInterpretRequest) => Promise<void>;
  /** 整体报告 */
  generateReport: (req: DiskReportRequest) => Promise<void>;
}

export function useDiskInsight(): UseDiskInsightResult {
  const [interpret, setInterpret] = useState<DiskInterpretResult | null>(null);
  const [interpretLoading, setInterpretLoading] = useState(false);
  const [report, setReport] = useState<DiskReportResult | null>(null);
  const [reportLoading, setReportLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reportError, setReportError] = useState<string | null>(null);

  // 两类请求各自独立序号，reset 统一推进（在途响应序号不一致即丢弃）
  const interpretSeqRef = useRef(0);
  const reportSeqRef = useRef(0);

  const reset = useCallback(() => {
    interpretSeqRef.current += 1;
    reportSeqRef.current += 1;
    setInterpret(null);
    setInterpretLoading(false);
    setReport(null);
    setReportLoading(false);
    setError(null);
    setReportError(null);
  }, []);

  const explain = useCallback(async (req: DiskInterpretRequest) => {
    const seq = ++interpretSeqRef.current;
    setInterpretLoading(true);
    setError(null);
    setInterpret(null);
    try {
      const result = await interpretDiskItem(req);
      if (seq !== interpretSeqRef.current) return;
      setInterpret(result);
    } catch (e) {
      if (seq !== interpretSeqRef.current) return;
      setError(e instanceof Error ? e.message : "AI 解释失败，请重试");
    } finally {
      if (seq === interpretSeqRef.current) setInterpretLoading(false);
    }
  }, []);

  const generateReport = useCallback(async (req: DiskReportRequest) => {
    const seq = ++reportSeqRef.current;
    setReportLoading(true);
    setReportError(null);
    try {
      const result = await analyzeDiskReport(req);
      if (seq !== reportSeqRef.current) return;
      setReport(result);
    } catch (e) {
      if (seq !== reportSeqRef.current) return;
      setReportError(e instanceof Error ? e.message : "整体分析失败，请重试");
    } finally {
      if (seq === reportSeqRef.current) setReportLoading(false);
    }
  }, []);

  return {
    interpret,
    interpretLoading,
    report,
    reportLoading,
    error,
    reportError,
    reset,
    explain,
    generateReport,
  };
}
