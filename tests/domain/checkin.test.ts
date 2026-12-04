import { describe, expect, it } from "vitest";
import {
  calcCheckinReward,
  calcStreak,
  CHECKIN_BASE_CENTS,
  CHECKIN_MAX_CENTS,
  CHECKIN_STEP_CENTS,
} from "~/domain/checkin";

/**
 * 每日登录领本金：1 万元起，连签每天递增 1 万元，最高 10 万元。
 */
describe("checkin 签到连签奖励", () => {
  it("基础、递增与封顶金额分别为 1 万、1 万、10 万元", () => {
    expect(CHECKIN_BASE_CENTS).toBe(1_000_000);
    expect(CHECKIN_STEP_CENTS).toBe(1_000_000);
    expect(CHECKIN_MAX_CENTS).toBe(10_000_000);
  });

  describe("calcCheckinReward 奖励金额", () => {
    it("第 1 天获得 1 万元", () => {
      expect(calcCheckinReward(1)).toBe(1_000_000);
    });

    it("第 2 天获得 2 万元", () => {
      expect(calcCheckinReward(2)).toBe(2_000_000);
    });

    it("第 3 天获得 3 万元", () => {
      expect(calcCheckinReward(3)).toBe(3_000_000);
    });

    it("第 10 天正好触及 10 万元封顶", () => {
      expect(calcCheckinReward(9)).toBe(9_000_000);
      expect(calcCheckinReward(10)).toBe(10_000_000);
    });

    it("第 11 天及以后保持 10 万元", () => {
      expect(calcCheckinReward(11)).toBe(10_000_000);
      expect(calcCheckinReward(100)).toBe(10_000_000);
    });

    it("streak 非正数时按第 1 天处理", () => {
      expect(calcCheckinReward(0)).toBe(1_000_000);
      expect(calcCheckinReward(-5)).toBe(1_000_000);
    });
  });

  describe("calcStreak 连签天数推进", () => {
    it("从未签到过 → 第 1 天", () => {
      expect(calcStreak(null, 0, "2026-08-24")).toBe(1);
    });

    it("昨天签过 → 连签 +1", () => {
      expect(calcStreak("2026-08-23", 5, "2026-08-24")).toBe(6);
      expect(calcStreak("2026-08-23", 1, "2026-08-24")).toBe(2);
    });

    it("断签（隔了一天以上）→ 归零重新从 1 开始", () => {
      expect(calcStreak("2026-08-22", 5, "2026-08-24")).toBe(1);
      expect(calcStreak("2026-01-01", 99, "2026-08-24")).toBe(1);
    });

    it("跨月连签正确", () => {
      expect(calcStreak("2026-08-31", 3, "2026-09-01")).toBe(4);
    });

    it("跨年连签正确", () => {
      expect(calcStreak("2026-12-31", 7, "2027-01-01")).toBe(8);
    });

    it("今天已经签过 → 抛错（防重复签到）", () => {
      expect(() => calcStreak("2026-08-24", 3, "2026-08-24")).toThrow();
    });

    it("最后签到日在未来 → 抛错（数据异常）", () => {
      expect(() => calcStreak("2026-08-25", 3, "2026-08-24")).toThrow();
    });
  });

  describe("连签场景串联", () => {
    it("连签 10 天的奖励序列递增到封顶", () => {
      const rewards: number[] = [];
      let streak = 0;
      let last: string | null = null;
      const dates = [
        "2026-08-01",
        "2026-08-02",
        "2026-08-03",
        "2026-08-04",
        "2026-08-05",
        "2026-08-06",
        "2026-08-07",
        "2026-08-08",
        "2026-08-09",
        "2026-08-10",
      ];
      for (const d of dates) {
        streak = calcStreak(last, streak, d);
        rewards.push(calcCheckinReward(streak));
        last = d;
      }
      expect(rewards).toEqual([
        1_000_000,
        2_000_000,
        3_000_000,
        4_000_000,
        5_000_000,
        6_000_000,
        7_000_000,
        8_000_000,
        9_000_000,
        10_000_000,
      ]);
    });

    it("断签后奖励回到 1 万元", () => {
      // 连签 5 天后断了，再签只能拿基础奖励
      const streak = calcStreak("2026-08-05", 5, "2026-08-10");
      expect(streak).toBe(1);
      expect(calcCheckinReward(streak)).toBe(1_000_000);
    });
  });
});
