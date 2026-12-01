/**
 * highlight.ts 单测
 *
 * 核心保证：
 *   1. 关键字被正确分类（路径/文件名/体积/风险措辞）
 *   2. 切片拼回去必须与原文完全一致（高亮绝不能改字）
 */

import { highlightParts } from "./highlight";

/** 把片段拼回字符串，用于校验"无损" */
function join(parts: ReturnType<typeof highlightParts>): string {
  return parts.map((p) => p.text).join("");
}

describe("highlightParts", () => {
  it("识别盘符路径与文件名", () => {
    const parts = highlightParts("建议清理 C:\\Windows\\Temp 下的 pagefile.sys");
    const kinds = parts.filter((p) => p.kind !== "text").map((p) => [p.text, p.kind]);

    expect(kinds).toContainEqual(["C:\\Windows\\Temp", "path"]);
    expect(kinds).toContainEqual(["pagefile.sys", "file"]);
  });

  it("识别体积数字", () => {
    const parts = highlightParts("它占用了 18 GB 空间");
    const size = parts.find((p) => p.kind === "size");
    expect(size?.text).toBe("18 GB");
  });

  it("区分危险、保留与可清理措辞", () => {
    const parts = highlightParts(
      "系统关键目录请勿删除；缓存可清理；个人资料建议保留",
    );
    const byKind = (kind: string) =>
      parts.filter((p) => p.kind === kind).map((p) => p.text);

    expect(byKind("danger")).toEqual(expect.arrayContaining(["系统关键", "请勿删除"]));
    expect(byKind("clean")).toEqual(expect.arrayContaining(["可清理"]));
    expect(byKind("safe")).toEqual(expect.arrayContaining(["建议保留"]));
  });

  it("【】包裹的操作指引单独高亮", () => {
    const parts = highlightParts("可用【设置】-【存储感知】清理");
    expect(parts.filter((p) => p.kind === "bracket").map((p) => p.text)).toEqual([
      "【设置】",
      "【存储感知】",
    ]);
  });

  it("任意文本切片后拼回与原文一致", () => {
    const text =
      "C:\\Users\\me\\AppData\\Local\\Temp 存放临时文件，约 3.2 GB，可安全删除；但 Pagefile.sys 请勿删除。";
    expect(join(highlightParts(text))).toBe(text);
  });

  it("无关键字时返回单个 text 片段", () => {
    const parts = highlightParts("这是一个普通目录");
    expect(parts).toEqual([{ text: "这是一个普通目录", kind: "text" }]);
  });

  it("空字符串返回空数组", () => {
    expect(highlightParts("")).toEqual([]);
  });
});
