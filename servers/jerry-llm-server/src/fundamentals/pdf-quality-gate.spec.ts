/**
 * PDF 解析质量门禁单元测试
 * 覆盖：三档分级判定 / 乱码率拒绝 / 页数未知兜底 / 空文本边界 / reasons 可读性
 */
import { assessPdfTextQuality } from './pdf-quality-gate';
import { config } from './config';

// 基线 1500 字/页（config 默认值，测试以此推算占比）
const BASELINE = config.pdfQualityGate.charsPerPageBaseline;

describe('pdf-quality-gate assessPdfTextQuality', () => {
  describe('三档分级（页数已知）', () => {
    it('占比 ≥ passRatio 判 pass（10 页 8000 字 ≈ 0.53）', () => {
      const text = 'a'.repeat(Math.floor(BASELINE * 10 * 0.53));
      const report = assessPdfTextQuality(text, 10);
      expect(report.verdict).toBe('pass');
      expect(report.extractableRatio).not.toBeNull();
      expect(report.reasons).toHaveLength(0);
    });

    it('占比介于 lowRatio~passRatio 判 low（10 页 0.35）', () => {
      const text = 'a'.repeat(Math.floor(BASELINE * 10 * 0.35));
      const report = assessPdfTextQuality(text, 10);
      expect(report.verdict).toBe('low');
      expect(report.reasons[0]).toContain('介于');
    });

    it('占比 < lowRatio 判 reject（10 页 0.1，扫描件特征）', () => {
      const text = 'a'.repeat(Math.floor(BASELINE * 10 * 0.1));
      const report = assessPdfTextQuality(text, 10);
      expect(report.verdict).toBe('reject');
      expect(report.reasons[0]).toContain('低于拒绝线');
    });
  });

  describe('乱码率（U+FFFD / 控制字符）', () => {
    it('乱码率超过上限直接 reject，即使占比达标', () => {
      // 占比 0.8 达标，但塞入 15% 的 U+FFFD
      const good = 'a'.repeat(Math.floor(BASELINE * 10 * 0.68));
      const garbage = '\ufffd'.repeat(Math.floor(BASELINE * 10 * 0.12));
      const report = assessPdfTextQuality(good + garbage, 10);
      expect(report.verdict).toBe('reject');
      expect(report.reasons.some((r) => r.includes('乱码率'))).toBe(true);
    });

    it('控制字符（排除 \\n \\r \\t）计入乱码率', () => {
      // 占比 0.8 达标，塞入超限控制字符 \x01
      const good = 'a'.repeat(Math.floor(BASELINE * 10 * 0.68));
      const ctrl = '\x01'.repeat(Math.floor(BASELINE * 10 * 0.12));
      const report = assessPdfTextQuality(good + ctrl, 10);
      expect(report.verdict).toBe('reject');
    });

    it('\\n 与 \\t 不计入乱码', () => {
      const text = `${'a'.repeat(1000)}\n\r\t`;
      const report = assessPdfTextQuality(text, 1);
      expect(report.mojibakeRate).toBe(0);
    });
  });

  describe('页数未知（MinerU 路径）', () => {
    it('字符数充足且无乱码 → pass（不判占比）', () => {
      const report = assessPdfTextQuality('a'.repeat(1000), null);
      expect(report.verdict).toBe('pass');
      expect(report.extractableRatio).toBeNull();
      expect(report.baselineChars).toBeNull();
    });

    it('字符数低于绝对下限 → reject（OCR 全失败的兜底）', () => {
      const report = assessPdfTextQuality('a'.repeat(50), null);
      expect(report.verdict).toBe('reject');
      expect(report.reasons[0]).toContain('低于下限');
    });
  });

  describe('边界', () => {
    it('空文本 + 页数已知 → 占比 0 判 reject', () => {
      const report = assessPdfTextQuality('', 5);
      expect(report.verdict).toBe('reject');
      expect(report.extractableRatio).toBe(0);
    });

    it('空文本 + 页数未知 → reject（绝对下限）', () => {
      const report = assessPdfTextQuality('', null);
      expect(report.verdict).toBe('reject');
    });

    it('报告字段完整（textChars / baselineChars 可审计）', () => {
      const text = 'a'.repeat(Math.floor(BASELINE * 2));
      const report = assessPdfTextQuality(text, 2);
      expect(report.textChars).toBe(text.length);
      expect(report.baselineChars).toBe(BASELINE * 2);
    });
  });
});
