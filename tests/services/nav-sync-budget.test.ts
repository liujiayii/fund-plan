import { env } from "cloudflare:test";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getDb } from "~/db/client";
import { cronState, fundNav, holding, orders, user } from "~/db/schema";
import { syncNav } from "~/services/nav-sync";

const NOW = new Date("2026-12-03T12:30:00Z");
const CODES = Array.from({ length: 18 }, (_, i) => String(i + 1).padStart(6, "0"));

/** 测试用真实 D1，加上线上调用数和单语句参数上限，避免本地宽松配额掩盖回归。 */
function limitedDb(limit: number) {
  let calls = 0;
  let navChanges = 0;
  const native = new WeakMap<D1PreparedStatement, { statement: D1PreparedStatement; sql: string }>();
  const count = () => {
    if (++calls > limit)
      throw new Error("D1 query budget exceeded");
  };
  function wrap(statement: D1PreparedStatement, query: string): D1PreparedStatement {
    const proxy = new Proxy(statement, {
      get(target, key) {
        if (key === "bind") {
          return (...values: unknown[]) => {
            if (values.length > 100)
              throw new Error(`too many SQL variables: ${values.length}`);
            return wrap(target.bind(...values), query);
          };
        }
        const value: unknown = Reflect.get(target, key);
        if (typeof value !== "function")
          return value;
        return (...args: unknown[]) => {
          if (["all", "first", "run", "raw"].includes(String(key)))
            count();
          return Reflect.apply(value, target, args);
        };
      },
    });
    native.set(proxy, { statement, sql: query });
    return proxy;
  }
  const binding = new Proxy(env.DB, {
    get(target, key) {
      if (key === "prepare")
        return (query: string) => wrap(target.prepare(query), query);
      if (key === "batch") {
        return async (statements: D1PreparedStatement[]) => {
          count();
          const results = await target.batch(statements.map(s => native.get(s)?.statement ?? s));
          for (let i = 0; i < statements.length; i++) {
            if (/insert into ["`]?fund_nav/i.test(native.get(statements[i])?.sql ?? ""))
              navChanges += results[i].meta.changes;
          }
          return results;
        };
      }
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: getDb(binding), metrics: () => ({ calls, navChanges }) };
}

function navResponse(rows: number, startDate?: string) {
  return Array.from({ length: rows }, (_, i) => ({
    FSRQ: startDate ?? new Date(NOW.getTime() - i * 86400000).toISOString().slice(0, 10),
    DWJZ: "1.2500",
    LJJZ: "1.5000",
    JZZZL: "0.25",
  }));
}

function stubNav(emptyCodes: string[] = [], onFirstPage?: () => void) {
  const fetched: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string) => {
    const url = new URL(String(input));
    const code = url.searchParams.get("fundCode")!;
    const page = Number(url.searchParams.get("pageIndex"));
    if (page === 1) {
      fetched.push(code);
      onFirstPage?.();
    }
    const date = url.searchParams.get("startDate");
    const allRows = emptyCodes.includes(code) ? [] : date ? navResponse(1, date) : navResponse(30);
    return new Response(JSON.stringify({
      TotalCount: allRows.length,
      Data: { LSJZList: allRows.slice((page - 1) * 20, page * 20) },
    }));
  }));
  return fetched;
}

beforeEach(async () => {
  const db = getDb(env.DB);
  await db.delete(orders);
  await db.delete(holding);
  await db.delete(fundNav);
  await db.delete(user);
  await db.delete(cronState);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("syncNav 查询预算与续跑", () => {
  it("18 只基金各 30 行，在 40 次 D1 调用及每语句 100 参数内完整入库", async () => {
    stubNav();
    const { db, metrics } = limitedDb(40);
    const result = await syncNav(db, env, CODES);
    expect(result.synced).toBe(540);
    expect(metrics().calls).toBeLessThanOrEqual(40);
    expect(await getDb(env.DB).select().from(fundNav)).toHaveLength(540);
  });

  it("查询预算不足时持久化剩余清单，连续触发不会反复同步头两只", async () => {
    const fetched = stubNav();
    const codes = CODES.slice(0, 5);
    for (let i = 0; i < 3; i++) {
      const { db, metrics } = limitedDb(4);
      await syncNav(db, env, codes, undefined, { maxQueries: 4, now: NOW });
      expect(metrics().calls).toBeLessThanOrEqual(4);
    }
    expect(fetched).toEqual(codes);
    expect(await getDb(env.DB).select().from(fundNav)).toHaveLength(150);
  });

  it("调用方传入超大查询预算时仍限制到 40，并报告真实调用与延期数量", async () => {
    stubNav();
    const codes = Array.from({ length: 43 }, (_, i) => String(i + 1).padStart(6, "0"));
    const { db, metrics } = limitedDb(40);
    const result = await syncNav(db, env, codes, undefined, { maxQueries: 1000 });
    expect(result.queries).toBe(metrics().calls);
    expect(result.queries).toBe(40);
    expect(result.deferred).toBe(5);
  });

  it("剩余候选全部消失时清空游标，后来新增的持仓下一轮能立即同步", async () => {
    const db = getDb(env.DB);
    const [person] = await db.insert(user).values({ username: "cursor-test", passwordHash: "x", salt: "x", createdAt: 0 }).returning();
    await db.insert(holding).values(CODES.slice(0, 2).map(code => ({ userId: person.id, fundCode: code })));
    const fetched = stubNav();
    await syncNav(db, env, undefined, undefined, { maxQueries: 3, now: NOW });
    await db.delete(holding);
    const { db: measured, metrics } = limitedDb(40);
    const empty = await syncNav(measured, env);
    expect(empty.queries).toBe(metrics().calls);
    const checkpoint = (await db.query.cronState.findFirst({ where: eq(cronState.job, "nav") }))?.cursor;
    expect(JSON.parse(checkpoint!)).toMatchObject({ scope: "*", remaining: [] });
    await db.insert(holding).values({ userId: person.id, fundCode: CODES[2] });
    await syncNav(db, env, undefined, undefined, { maxQueries: 3, now: NOW });
    expect(fetched).toEqual([CODES[0], CODES[2]]);
  });

  it("时间预算不足时下一次从后续基金继续", async () => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    // 只让上游首屏推进墙钟；D1 在共享 pool 中再慢，也不应改变测试的预算边界。
    const fetched = stubNav([], () => {
      clock += 41;
    });
    const codes = CODES.slice(0, 3);
    for (let i = 0; i < 3; i++)
      await syncNav(getDb(env.DB), env, codes, 40, { now: NOW });
    expect(fetched).toEqual(codes);
  });

  it("接近墙钟预算时预留在途拉取与原子提交余量，不再发起下一只基金", async () => {
    let clock = 0;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const fetched = stubNav([], () => {
      clock += 226_000;
    });
    const result = await syncNav(getDb(env.DB), env, CODES.slice(0, 2), 240_000, { now: NOW });
    expect(fetched).toEqual([CODES[0]]);
    expect(result).toMatchObject({ synced: 30, deferred: 1 });
  });

  it("拉空基金也推进游标，下一完整轮仍会重试", async () => {
    const fetched = stubNav([CODES[0]]);
    const codes = CODES.slice(0, 3);
    for (let i = 0; i < 3; i++)
      await syncNav(limitedDb(4).db, env, codes, undefined, { maxQueries: 4, now: NOW });
    expect(fetched).toEqual([...codes, CODES[0], CODES[1]]);
  });

  it("相同净值重复同步不写 fund_nav，修订净值仍会覆盖", async () => {
    stubNav();
    await syncNav(getDb(env.DB), env, [CODES[0]]);
    const { db, metrics } = limitedDb(40);
    const second = await syncNav(db, env, [CODES[0]]);
    expect(second.synced).toBe(0);
    expect(metrics().navChanges).toBe(0);
    await getDb(env.DB).update(fundNav).set({ unitNav: 12345 }).where(eq(fundNav.fundCode, CODES[0]));
    expect((await syncNav(db, env, [CODES[0]])).synced).toBe(30);
  });

  it.each([1, 2])("并发同步 %i 只基金时，迟到旧响应不能覆写已提交净值或回退游标", async (fundCount) => {
    let releaseOldResponse!: () => void;
    let notifyOldRequest!: () => void;
    const oldRequestStarted = new Promise<void>((resolve) => {
      notifyOldRequest = resolve;
    });
    const oldResponseReady = new Promise<void>((resolve) => {
      releaseOldResponse = resolve;
    });
    let requests = 0;
    vi.stubGlobal("fetch", vi.fn(async () => {
      const isOld = requests++ === 0;
      if (isOld) {
        notifyOldRequest();
        await oldResponseReady;
      }
      return new Response(JSON.stringify({
        TotalCount: 1,
        Data: { LSJZList: [{ ...navResponse(1)[0], DWJZ: isOld ? "1.2500" : "2.5000" }] },
      }));
    }));
    const db = getDb(env.DB);
    const codes = CODES.slice(0, fundCount);
    const oldRound = syncNav(db, env, codes, undefined, { maxQueries: 3, now: NOW });
    await oldRequestStarted;
    const newer = await syncNav(db, env, codes, undefined, { maxQueries: 3, now: NOW });
    const newCursor = (await db.query.cronState.findFirst({ where: eq(cronState.job, "nav") }))?.cursor;
    releaseOldResponse();
    const stale = await oldRound;

    expect(newer.synced).toBe(1);
    expect((await db.query.fundNav.findFirst({ where: eq(fundNav.fundCode, CODES[0]) }))?.unitNav).toBe(25000);
    expect((await db.query.cronState.findFirst({ where: eq(cronState.job, "nav") }))?.cursor).toBe(newCursor);
    // 争用输家只知道自己的批次未提交，不能把旧清单当作全站剩余量。
    expect(stale).toMatchObject({ synced: 0, deferred: null, contended: true, queries: 3 });
    if (fundCount === 2) {
      const continuation = await syncNav(db, env, codes, undefined, { maxQueries: 3, now: NOW });
      expect(continuation).toMatchObject({ synced: 1, deferred: 0, contended: false });
    }
  });

  it("旧 pending 确认日超过最近 30 行时，定向按日期补齐净值", async () => {
    const db = getDb(env.DB);
    const [person] = await db.insert(user).values({ username: "nav-test", passwordHash: "x", salt: "x", createdAt: 0 }).returning();
    await db.insert(orders).values({
      userId: person.id,
      fundCode: CODES[0],
      side: "buy",
      amount: 10000,
      placeDate: "2026-07-01",
      confirmDate: "2026-07-01",
      createdAt: 0,
    });
    stubNav();
    await syncNav(db, env, undefined, undefined, { now: NOW });
    const datedRequests = vi.mocked(fetch).mock.calls.map(([input]) => new URL(String(input))).filter(url => url.searchParams.has("startDate"));
    expect(datedRequests.length).toBeGreaterThan(0);
    for (const url of datedRequests) {
      expect(url.searchParams.get("startDate")).toBe("2026-07-01");
      expect(url.searchParams.get("endDate")).toBe("2026-07-01");
    }
    const oldNav = await db.query.fundNav.findFirst({ where: eq(fundNav.navDate, "2026-07-01") });
    expect(oldNav?.unitNav).toBe(12500);
  });

  it("首只基金有很多旧确认日缺口时，其他候选仍先拿到最新净值", async () => {
    const db = getDb(env.DB);
    const [person] = await db.insert(user).values({ username: "latest-first", passwordHash: "x", salt: "x", createdAt: 0 }).returning();
    await db.insert(orders).values(CODES.slice(0, 2).flatMap((code, index) =>
      Array.from({ length: index ? 1 : 8 }, (_, day) => ({
        userId: person.id,
        fundCode: code,
        side: "buy" as const,
        amount: 10000,
        placeDate: "2026-07-01",
        confirmDate: `2026-07-${String(day + 1).padStart(2, "0")}`,
        createdAt: 0,
      })),
    ));
    const fetched = stubNav();
    await syncNav(limitedDb(4).db, env, undefined, undefined, { maxQueries: 4, now: NOW });
    expect(fetched).toEqual(CODES.slice(0, 2));
    expect(await db.query.fundNav.findFirst({ where: eq(fundNav.fundCode, CODES[1]) })).toBeDefined();
  });

  it("最新净值同步后旧确认日按基金轮转，首只的历史缺口不会占完后续小轮", async () => {
    const db = getDb(env.DB);
    const [person] = await db.insert(user).values({ username: "old-date-fairness", passwordHash: "x", salt: "x", createdAt: 0 }).returning();
    await db.insert(orders).values(CODES.slice(0, 2).flatMap(code =>
      ["2026-07-01", "2026-07-02", "2026-07-03"].map(date => ({
        userId: person.id,
        fundCode: code,
        side: "buy" as const,
        amount: 10000,
        placeDate: date,
        confirmDate: date,
        createdAt: 0,
      })),
    ));
    const fetched = stubNav();
    await syncNav(limitedDb(5).db, env, undefined, undefined, { maxQueries: 5, now: NOW });
    await syncNav(limitedDb(4).db, env, undefined, undefined, { maxQueries: 4, now: NOW });
    expect(fetched).toEqual([CODES[0], CODES[1], CODES[0], CODES[1], CODES[0]]);
  });
});
