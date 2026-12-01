import { describe, expect, it } from "vitest";

import { formatBytes, sizePercent } from "./format";

describe("formatBytes", () => {
  it("小于 1KB 显示整数 B", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(1023)).toBe("1023 B");
  });

  it("KB/MB/GB 阶梯换算（一位小数）", () => {
    expect(formatBytes(1024)).toBe("1.0 KB");
    expect(formatBytes(1024 * 1024)).toBe("1.0 MB");
    expect(formatBytes(5 * 1024 * 1024 * 1024)).toBe("5.0 GB");
    expect(formatBytes(1536)).toBe("1.5 KB");
  });

  it("非法输入返回 -", () => {
    expect(formatBytes(-1)).toBe("-");
    expect(formatBytes(NaN)).toBe("-");
    expect(formatBytes(Infinity)).toBe("-");
  });
});

describe("sizePercent", () => {
  it("正常占比计算", () => {
    expect(sizePercent(25, 100)).toBe(25);
  });

  it("超出或除零钳制在 0~100", () => {
    expect(sizePercent(200, 100)).toBe(100);
    expect(sizePercent(10, 0)).toBe(0);
  });
});
