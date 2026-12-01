/**
 * 磁盘分析入口卡片
 *
 * 主聊天识别到"清理磁盘 / 空间不足"诉求时，后端推送 disk_action_card 事件，
 * 由 useChat 挂到助手消息上，这里渲染成一张入口卡片。
 *
 * 设计约束（方案 A：意图 + 确认卡片）：
 *   - 卡片只是入口，点击才打开磁盘分析窗口
 *   - 点击后预选模型识别到的盘符；仅管理员权限下窗口才会自动开始扫描
 *   - 不删除任何文件；真正的删除动作只存在于磁盘分析窗口内的只读分析结论中
 */
import { useState } from 'react';
import { AlertTriangle, ExternalLink, HardDrive, Loader2 } from 'lucide-react';
import { Button } from '../ui/button';
import { openDiskAnalyzerWithIntent } from '../../lib/disk-intent';
import { DEFAULT_DISK_VOLUME } from '../../lib/disk-intent';
import type { DiskActionCardEvent } from '../../lib/sse-parser';

interface DiskActionCardProps {
  card: DiskActionCardEvent;
}

export function DiskActionCard({ card }: DiskActionCardProps) {
  const [opening, setOpening] = useState(false);
  // 打开失败的可见反馈：只 console 会让用户以为点击无效
  const [openError, setOpenError] = useState<string | null>(null);
  // 报告诉求：扫描完成后自动生成报告并发送，卡片需把诉求一起带进窗口
  const report = card.report?.requested ? card.report : undefined;

  const handleOpen = async (): Promise<void> => {
    setOpening(true);
    setOpenError(null);
    try {
      await openDiskAnalyzerWithIntent({
        // 与主聊天自动打开共用同一默认盘约定（未提盘符时预选 C 盘）
        volume: card.volume ?? DEFAULT_DISK_VOLUME,
        autoScan: true,
        deepScan: card.deepScan === true,
        report: report
          ? {
              channels: report.channels,
              explicitEmails: report.explicitEmails,
              explicitFeishuIds: report.explicitFeishuIds,
            }
          : undefined,
      });
    } catch (err) {
      console.error('[DiskActionCard] 打开磁盘分析窗口失败', err);
      setOpenError('打开磁盘分析窗口失败，请重试');
    } finally {
      setOpening(false);
    }
  };

  return (
    <div className="my-2 rounded-xl border border-blue-200 dark:border-blue-900/50 bg-blue-50/50 dark:bg-blue-950/30 text-card-foreground shadow-sm overflow-hidden">
      <div className="flex items-stretch">
        {/* 图标块 */}
        <div className="flex shrink-0 items-center justify-center px-4 bg-blue-100 dark:bg-blue-900/40">
          <HardDrive className="h-8 w-8 text-blue-600 dark:text-blue-400" aria-hidden="true" />
        </div>
        {/* 元信息 + 按钮 */}
        <div className="flex-1 min-w-0 px-4 py-3">
          <div className="font-medium text-sm text-blue-700 dark:text-blue-300">
            磁盘分析{card.volume ? `（${card.volume}）` : ''}
          </div>
          <div className="mt-1 text-xs text-muted-foreground break-words">
            {card.reason}
          </div>
          <div className="mt-2 flex items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              className="h-7 text-xs gap-1"
              disabled={opening}
              onClick={() => void handleOpen()}
            >
              {opening ? (
                <Loader2 className="h-3 w-3 animate-spin" />
              ) : (
                <ExternalLink className="h-3 w-3" />
              )}
              打开磁盘分析
            </Button>
            <span className="text-[11px] text-muted-foreground">
              {report
                ? `扫描完成后自动生成报告并发送到${report.channels
                    .map((c) => (c === 'feishu' ? '飞书' : '邮箱'))
                    .join('、')}`
                : card.deepScan
                  ? '将预选盘符并引导你启动深度扫描（需确认管理员授权窗口）'
                  : '仅只读分析；会预选盘符，管理员权限下自动开始扫描'}
            </span>
          </div>
          {openError && (
            <div className="mt-2 flex items-center gap-1 text-xs text-destructive">
              <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
              <span>{openError}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
