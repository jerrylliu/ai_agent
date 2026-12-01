/**
 * components/DiskAnalyzer/IdentityCard.test.tsx
 *
 * 身份卡的展示规则：
 *   1. 第一行固定展示内容类型（来自客户端确定性分类）
 *   2. 内容类型不是软件/游戏时，即使模型给了名称也不展示——
 *      "使命召唤ol"里放视频的情况不能把文件夹名当成识别结论
 *   3. 软件/游戏类型下才展示名称与判定依据
 */

import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";

import { IdentityCard } from "./IdentityCard";
import type { DiskIdentity } from "@/types/disk";

/** 构造身份对象：除覆盖字段外均取"媒体目录"场景的默认值 */
function identity(overrides: Partial<DiskIdentity> = {}): DiskIdentity {
  return {
    title: null,
    publisher: null,
    platform: null,
    contentType: "media",
    confidence: "low",
    evidence: [],
    ...overrides,
  };
}

describe("IdentityCard", () => {
  it("媒体目录不展示名称，并说明与软件/游戏无关", () => {
    render(
      <IdentityCard
        identity={identity({
          // 防御性用例：后端已清空 title，这里模拟旧数据/异常数据仍带名称
          title: "使命召唤ol",
          contentType: "media",
          evidence: ["视频文件占比 96%"],
        })}
      />,
    );

    expect(screen.getByText(/内容类型：视频 \/ 音频 \/ 图片/)).toBeTruthy();
    expect(screen.getByText("不是软件或游戏目录")).toBeTruthy();
    expect(screen.queryByText("使命召唤ol")).toBeNull();
    expect(screen.getByText(/目录里的内容与软件\/游戏无关/)).toBeTruthy();
    expect(screen.getByText(/视频文件占比 96%/)).toBeTruthy();
  });

  it("游戏目录展示名称、平台与判定依据", () => {
    render(
      <IdentityCard
        identity={identity({
          title: "Grand Theft Auto V",
          publisher: "Rockstar Games",
          platform: "Steam",
          contentType: "game",
          confidence: "high",
          evidence: ["GTA5.exe", "steam_api64.dll"],
        })}
      />,
    );

    expect(screen.getByText(/内容类型：游戏/)).toBeTruthy();
    expect(screen.getByText("Grand Theft Auto V")).toBeTruthy();
    expect(screen.getByText("Steam")).toBeTruthy();
    expect(screen.getByText("GTA5.exe")).toBeTruthy();
    expect(screen.queryByText(/不是软件或游戏目录/)).toBeNull();
  });
});
