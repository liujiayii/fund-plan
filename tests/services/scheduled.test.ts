import type { MockInstance } from "vitest";
import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runScheduled } from "~/services/scheduled";

/** 调真实调度函数、只替换任务边界：防止两条 Cron 又被接回同一次 invocation。 */
function createTasks() {
  return {
    scanDcaPlans: vi.fn().mockResolvedValue({ triggered: 1, skipped: 0, failed: 0 }),
    syncNav: vi.fn().mockResolvedValue({ synced: 2, funds: 3, attempted: 2, empty: 0, deferred: 1, queries: 40 }),
    settlePendingOrders: vi.fn().mockResolvedValue({ confirmed: 2, skipped: 1, failed: 0, errors: 0, deferred: 4, remaining: 5, queries: 39 }),
    purgeExpiredSessions: vi.fn().mockResolvedValue(undefined),
  };
}

const NOW = new Date("2026-12-03T00:05:00Z");
let logSpy: MockInstance<typeof console.log>;
let warnSpy: MockInstance<typeof console.warn>;
let errorSpy: MockInstance<typeof console.error>;

beforeEach(() => {
  logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => vi.restoreAllMocks());

describe("Cron 独立调度", () => {
  it("净值 Cron 只同步净值，交给下一条错峰 invocation 撮合", async () => {
    const tasks = createTasks();
    await runScheduled({ cron: "*/10 0-15 * * *", scheduledTime: NOW.getTime() }, env, tasks);

    expect(tasks.syncNav).toHaveBeenCalledWith(expect.anything(), env, undefined, 240_000, { maxQueries: 40, now: NOW });
    expect(tasks.settlePendingOrders).not.toHaveBeenCalled();
    expect(tasks.scanDcaPlans).not.toHaveBeenCalled();
    expect(tasks.purgeExpiredSessions).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"event\":\"cron.nav\""));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"deferred\":1,\"queries\":40"));
  });

  it("本轮实际尝试的基金净值全部拉空时，保留汇总并令 invocation 失败", async () => {
    const tasks = createTasks();
    tasks.syncNav.mockResolvedValue({ synced: 0, funds: 5, attempted: 2, empty: 2, deferred: 3, queries: 4 });

    await expect(runScheduled({ cron: "*/10 0-15 * * *", scheduledTime: NOW.getTime() }, env, tasks)).rejects.toThrow("本轮尝试的基金净值全部拉空");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"attempted\":2,\"empty\":2"));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("\"event\":\"cron.error\""));
    expect(tasks.settlePendingOrders).not.toHaveBeenCalled();
  });

  it("只有部分基金拉空时保留正常续跑，不把已经获取的数据判为整轮失败", async () => {
    const tasks = createTasks();
    tasks.syncNav.mockResolvedValue({ synced: 1, funds: 2, attempted: 2, empty: 1, deferred: 0, queries: 4 });

    await expect(runScheduled({ cron: "*/10 0-15 * * *", scheduledTime: NOW.getTime() }, env, tasks)).resolves.toBeUndefined();
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it("撮合 Cron 不拉网络，查询预算内可用最后一次调用清理会话", async () => {
    const tasks = createTasks();
    await runScheduled({ cron: "5-59/10 0-15 * * *", scheduledTime: NOW.getTime() }, env, tasks);

    expect(tasks.settlePendingOrders).toHaveBeenCalledWith(expect.anything(), env, NOW, { maxQueries: 40, budgetMs: 240_000 });
    expect(tasks.syncNav).not.toHaveBeenCalled();
    expect(tasks.scanDcaPlans).not.toHaveBeenCalled();
    expect(tasks.purgeExpiredSessions).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"event\":\"cron.settle\""));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"remaining\":5,\"queries\":40,\"sessionsPurged\":true"));
  });

  it("达到查询预算即不再清理会话", async () => {
    const tasks = createTasks();
    tasks.settlePendingOrders.mockResolvedValue({ confirmed: 0, skipped: 0, failed: 0, errors: 0, deferred: 10, remaining: 10, queries: 40 });
    await runScheduled({ cron: "5-59/10 0-15 * * *", scheduledTime: NOW.getTime() }, env, tasks);

    expect(tasks.purgeExpiredSessions).not.toHaveBeenCalled();
  });

  it("达到时间预算即不再清理会话", async () => {
    const tasks = createTasks();
    vi.spyOn(Date, "now").mockReturnValueOnce(0).mockReturnValue(240_000);
    await runScheduled({ cron: "5-59/10 0-15 * * *", scheduledTime: NOW.getTime() }, env, tasks);

    expect(tasks.purgeExpiredSessions).not.toHaveBeenCalled();
  });

  it("次晨的独立撮合仍按真实 scheduledTime 继续处理晚发净值", async () => {
    const tasks = createTasks();
    const morning = new Date("2026-12-04T00:05:00Z");
    await runScheduled({ cron: "5-59/10 0-15 * * *", scheduledTime: morning.getTime() }, env, tasks);

    expect(tasks.settlePendingOrders).toHaveBeenCalledWith(expect.anything(), env, morning, expect.anything());
  });

  it("撮合逐单技术异常必须让 invocation 失败，并保留结构化汇总", async () => {
    const tasks = createTasks();
    tasks.settlePendingOrders.mockResolvedValue({ confirmed: 1, skipped: 0, failed: 0, errors: 1, deferred: 0, remaining: 1, queries: 12 });

    await expect(runScheduled({ cron: "5-59/10 0-15 * * *", scheduledTime: NOW.getTime() }, env, tasks)).rejects.toThrow("技术异常");
    expect(tasks.purgeExpiredSessions).toHaveBeenCalledOnce();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"queries\":13,\"sessionsPurged\":true"));
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"errors\":1"));
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("\"event\":\"cron.error\""));
  });

  it.each([
    ["*/10 0-15 * * *", "syncNav"],
    ["5-59/10 0-15 * * *", "settlePendingOrders"],
    ["0 2 * * *", "scanDcaPlans"],
  ] as const)("%s 任务抛错时记录原因后原样拒绝", async (cron, taskName) => {
    const tasks = createTasks();
    const error = new Error("D1 budget exhausted");
    tasks[taskName].mockRejectedValue(error);

    await expect(runScheduled({ cron, scheduledTime: NOW.getTime() }, env, tasks)).rejects.toBe(error);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("\"error\":\"Error: D1 budget exhausted\""));
  });

  it("会话清理异常不会吞掉已撮合汇总，也不会被记成成功", async () => {
    const tasks = createTasks();
    tasks.purgeExpiredSessions.mockRejectedValue(new Error("session delete failed"));

    await expect(runScheduled({ cron: "5-59/10 0-15 * * *", scheduledTime: NOW.getTime() }, env, tasks)).rejects.toThrow("session delete failed");
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"queries\":40,\"sessionsPurged\":false"));
  });

  it("定投只扫描一次，保留独立调度", async () => {
    const tasks = createTasks();
    await runScheduled({ cron: "0 2 * * *", scheduledTime: NOW.getTime() }, env, tasks);

    expect(tasks.scanDcaPlans).toHaveBeenCalledWith(expect.anything(), env, NOW);
    expect(tasks.syncNav).not.toHaveBeenCalled();
    expect(tasks.settlePendingOrders).not.toHaveBeenCalled();
    expect(logSpy).toHaveBeenCalledWith(expect.stringContaining("\"event\":\"cron.dca\""));
  });

  it("未知表达式只告警，不执行任何任务", async () => {
    const tasks = createTasks();
    await runScheduled({ cron: "30 12 * * *", scheduledTime: NOW.getTime() }, env, tasks);

    expect(tasks.scanDcaPlans).not.toHaveBeenCalled();
    expect(tasks.syncNav).not.toHaveBeenCalled();
    expect(tasks.settlePendingOrders).not.toHaveBeenCalled();
    expect(tasks.purgeExpiredSessions).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("\"event\":\"cron.unknown\""));
  });

  it("默认净值接线在真实 D1 空库也输出完整预算字段", async () => {
    await runScheduled({ cron: "*/10 0-15 * * *", scheduledTime: NOW.getTime() }, env);

    const summary = logSpy.mock.calls.map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
      .find(entry => entry.event === "cron.nav");
    expect(summary).toMatchObject({ synced: 0, funds: 0, attempted: 0, empty: 0, deferred: 0, queries: expect.any(Number) });
  });

  it("默认撮合接线在真实 D1 空库输出汇总并按余量清会话", async () => {
    await runScheduled({ cron: "5-59/10 0-15 * * *", scheduledTime: NOW.getTime() }, env);

    const summary = logSpy.mock.calls.map(call => JSON.parse(String(call[0])) as Record<string, unknown>)
      .find(entry => entry.event === "cron.settle");
    // 空库也要经过旧冻结关联补扫、待撮合统计与会话清理，各占一次真实 D1 调用。
    expect(summary).toMatchObject({ confirmed: 0, skipped: 0, failed: 0, errors: 0, deferred: 0, remaining: 0, queries: 3, sessionsPurged: true });
  });
});
